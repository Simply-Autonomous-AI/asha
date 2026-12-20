// A public dataset's stage (docs/plans/archive/model-training-team.md R20, Answered 29, 30 and 36): `POST
// /agent/v1/datasets/stage` `{repo, measure}`, from a scripted member whose recipe says `datasets: true`, resolves the
// repository's current revision on the dataset host, refuses it unless every file is a plain data file or its
// licence file and the whole is within a call's read set (1 GiB, 10,000 files), downloads it to a staging folder,
// verifies each file against the host's own listing at that revision, and promotes it by one rename to
// `<data folder>/run/datasets/<owner>--<name>@<12 of the revision>/`, with an entry file recording the repository,
// revision, files and digests. A member names a dataset and never downloads one; no dataset's loading code is fetched.
// `POST /agent/v1/datasets/search` `{query}`, from the same members, answers at most 10 of the host's repositories —
// id, licences, size and downloads — from one request bounded at 30,000 ms.

import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { lstat, mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';

import { hasErrno } from '../../shared/errno.js';
import { byCodeUnit, byKey } from '../../shared/order.js';
import type { Logger } from '../log.js';

/** A stage's bound, whole: its requests, downloads and promotion (the plan's touch-points: 3,600,000 ms). */
export const STAGE_TIMEOUT_MS = 3_600_000;
/** A search's bound: its one request (the plan's touch-points: 30,000 ms). */
export const SEARCH_TIMEOUT_MS = 30_000;
/** The most repositories a search answers (R20). */
const SEARCH_MAX_RESULTS = 10;
/** The longest query a search takes, in UTF-16 code units (the lead's call, 2026-11-26). */
const SEARCH_MAX_QUERY = 256;
/** The query's rule, as a refusal says it. */
const QUERY_RULE = `query must be a string of 1 to ${String(SEARCH_MAX_QUERY)} characters, not white space alone`;
/** The host's tag that carries a licence identifier. */
const LICENCE_TAG = 'license:';
/** A call's read set (R20, R21): the most bytes and files a staged dataset may hold. */
export const STAGE_MAX_BYTES = 1024 ** 3;
const STAGE_MAX_FILES = 10_000;
/** The plain data files R20 lets through, by extension. */
const DATA_EXTENSIONS = ['.parquet', '.jsonl', '.json', '.csv', '.txt', '.md'] as const;
/** A licence file: a top-level LICENSE, LICENCE or COPYING with no extension (one with `.md` or `.txt` is data). */
const LICENCE_FILE = /^(LICEN[CS]E|COPYING)$/i;
/** git's own attributes file, which every repository of the host holds: left out of a stage (the lead's call). */
const GIT_ATTRIBUTES = '.gitattributes';
const REVISION = /^[0-9a-f]{40}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const GIT_OID = /^[0-9a-f]{40}$/;
/** The errors of a staged file's own write, which are the disk's and never the host's. */
const WRITE_ERRNOS = ['EEXIST', 'ENOSPC', 'EIO', 'EACCES', 'EROFS', 'ENOTDIR', 'EISDIR'] as const;
/** A part of a repository id: 1 to 96 of the host's characters, beginning and ending with a letter, digit or `_`. */
const REPO_PART = /^\w(?:[\w.-]{0,94}\w)?$/;
const REQUEST_KEYS = ['repo', 'measure'] as const;
/**
 * The pack command whose `measure` enum lists the measures a stage takes (Answered 30): the plan's `adapt-dataset`,
 * spelt as a manifest's command names must be, `[a-z][a-z0-9_]` (the lead's call, 2026-11-26).
 */
export const ADAPT_DATASET_COMMAND = 'adapt_dataset';
/** The revision's characters a staged dataset's folder name carries (Answered 29). */
const ENTRY_REVISION_CHARS = 12;
/** The host's answer to a GET that found what it asked for. */
const HTTP_OK = 200;

/** The host's rule for a repository id, as a refusal says it (Answered 36). */
export const REPO_RULE =
  'repo must be two parts joined by one "/", each 1 to 96 of ASCII letters, digits, "_", "-" and ".", each beginning and ending with a letter, digit or "_", with no "--" or ".." anywhere and no ending ".git" (the dataset host\'s rule for a repository id)';

/**
 * Whether `repo` breaks the dataset host's rule for a repository id, both parts required (Answered 36): the rule of
 * `huggingface_hub`'s `validate_repo_id` (src/huggingface_hub/utils/_validators.py, its main branch, read 2026-11-26).
 */
export function repoIdBreaksRule(repo: string): boolean {
  const parts = repo.split('/');
  if (parts.length !== 2) return true;
  if (!parts.every((part) => REPO_PART.test(part))) return true;
  return repo.includes('--') || repo.includes('..') || repo.endsWith('.git');
}

/** A staged dataset's folder name (Answered 29): `<owner>--<name>@<the revision's first 12 characters>`. */
export function datasetEntryId(repo: string, revision: string): string {
  const [owner, name] = repo.split('/');
  return `${owner ?? ''}--${name ?? ''}@${revision.slice(0, ENTRY_REVISION_CHARS)}`;
}

/** The agent a stage is asked by, as the supervisor names it from its token. */
export interface DatasetCaller {
  /** Whether its recipe says `datasets: true`, which only a scripted image's may. */
  readonly granted: boolean;
  /** Its team's id; null for an agent of no team. */
  readonly team: string | null;
  /** The values of its team's pack's `adapt_dataset` command's `measure` enum (Answered 30); [] for none. */
  readonly measures: readonly string[];
  /**
   * The real path of the data folder its team's launch holds (R21), fixed at that launch: a stage writes there and
   * nowhere else, whatever folders.json names since; undefined for an agent whose launch holds none.
   */
  readonly dataFolder: string | undefined;
}

export interface StagedFile {
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
}

export type StageAnswer =
  | {
      readonly ok: true;
      readonly entry: string;
      readonly repo: string;
      readonly revision: string;
      readonly files: readonly StagedFile[];
    }
  | {
      readonly ok: false;
      /**
       * `invalid_arguments`, the request's fault, naming `field`; `upstream_error`, the host's answer or the network;
       * `digest_mismatch`, a file not the listing's; `timeout`, the stage's bound.
       */
      readonly reason: 'invalid_arguments' | 'upstream_error' | 'digest_mismatch' | 'timeout';
      readonly field?: string;
      readonly detail: string;
    };

/** One repository a search answers: its id, its licence tags' identifiers, its size in bytes and its downloads. */
interface FoundDataset {
  readonly id: string;
  /** Every `license:` tag's identifier, in the host's order; [] for none. */
  readonly licences: readonly string[];
  /** The host's `mainSize`, in bytes; null when the host gives none. */
  readonly size: number | null;
  readonly downloads: number;
}

export type SearchAnswer =
  | { readonly ok: true; readonly results: readonly FoundDataset[] }
  | {
      readonly ok: false;
      readonly reason: 'invalid_arguments' | 'upstream_error' | 'timeout';
      readonly field?: string;
      readonly detail: string;
    };

export interface DatasetStagerProps {
  /** The dataset host, e.g. https://huggingface.co. */
  readonly baseUrl: string;
  readonly fetch: typeof fetch;
  readonly logger: Logger;
  /** STAGE_TIMEOUT_MS, or a test's. */
  readonly timeoutMs: number;
  /** SEARCH_TIMEOUT_MS, or a test's. */
  readonly searchTimeoutMs: number;
  /** A staging folder's unique part. */
  readonly unique: () => string;
}

/** A file of the host's listing at one revision. */
interface ListedFile {
  readonly path: string;
  readonly size: number;
  /** The file's sha256, which the host lists only for a file it keeps in large-file storage. */
  readonly sha256?: string;
}

/** A stage ended with its answer, thrown to the top of `stage`. */
class StageEnded extends Error {
  constructor(readonly answer: Extract<StageAnswer, { ok: false }>) {
    super(answer.detail);
    this.name = 'StageEnded';
  }
}

function refuse(field: string, detail: string): StageEnded {
  return new StageEnded({ ok: false, reason: 'invalid_arguments', field, detail });
}

function upstream(detail: string): StageEnded {
  return new StageEnded({ ok: false, reason: 'upstream_error', detail });
}

/** The request's two fields, exactly; or the refusal naming the field. */
function parseStageRequest(raw: unknown): { readonly repo: string; readonly measure: string } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    throw refuse('body', 'the body must be an object {repo, measure}');
  const o = raw as Record<string, unknown>;
  const extra = Object.keys(o).find((k) => !(REQUEST_KEYS as readonly string[]).includes(k));
  if (extra !== undefined) throw refuse(extra, `${extra} is not a field of a stage request`);
  const { repo, measure } = o;
  if (typeof repo !== 'string') throw refuse('repo', 'repo must be a string');
  if (typeof measure !== 'string') throw refuse('measure', 'measure must be a string');
  return { repo, measure };
}

/** The request's one field, a query by its rule; or the refusal naming the field. */
function parseSearchRequest(raw: unknown): string {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    throw refuse('body', 'the body must be an object {query}');
  const o = raw as Record<string, unknown>;
  const extra = Object.keys(o).find((k) => k !== 'query');
  if (extra !== undefined) throw refuse(extra, `${extra} is not a field of a search request`);
  const { query } = o;
  if (typeof query !== 'string' || query.length > SEARCH_MAX_QUERY || query.trim() === '')
    throw refuse('query', QUERY_RULE);
  return query;
}

/** One repository of the host's search answer, as a search answers it; an entry the host broke throws. */
function foundDataset(raw: unknown): FoundDataset {
  if (typeof raw !== 'object' || raw === null) throw upstream('the host answered a repository that is not an object');
  const e = raw as Record<string, unknown>;
  const { id, downloads, tags, mainSize } = e;
  if (typeof id !== 'string') throw upstream(`the host answered a repository with no id: ${JSON.stringify(raw)}`);
  if (typeof downloads !== 'number' || !Number.isSafeInteger(downloads) || downloads < 0)
    throw upstream(`the host answered ${id} with no downloads count`);
  if (!Array.isArray(tags) || !tags.every((t) => typeof t === 'string'))
    throw upstream(`the host answered ${id} with no tags`);
  if (mainSize !== undefined && (typeof mainSize !== 'number' || !Number.isSafeInteger(mainSize) || mainSize < 0))
    throw upstream(`the host answered ${id} with a size that is not a byte count`);
  return {
    id,
    licences: tags.filter((t) => t.startsWith(LICENCE_TAG)).map((t) => t.slice(LICENCE_TAG.length)),
    size: mainSize ?? null,
    downloads,
  };
}

/** Whether a listed path is a plain path below the dataset's folder: no empty, `.` or `..` part, no `\` or NUL. */
function plainPath(path: string): boolean {
  if (path.includes('\\') || path.includes('\0')) return false;
  return path.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

/** Why a listed file may not be staged, or undefined: R20's plain data files and licence file alone. */
function fileRefusal(path: string): string | undefined {
  const lower = path.toLowerCase();
  if (DATA_EXTENSIONS.some((ext) => lower.endsWith(ext))) return undefined;
  if (!path.includes('/') && LICENCE_FILE.test(path)) return undefined;
  return `${path} is not a plain data file (${DATA_EXTENSIONS.join(', ')}) or the licence file`;
}

/** One entry of the host's tree listing, as a file; undefined for a folder; a listing the host broke throws. */
function listedFile(raw: unknown): ListedFile | undefined {
  if (typeof raw !== 'object' || raw === null) throw upstream('the host listed an entry that is not an object');
  const e = raw as Record<string, unknown>;
  if (e['type'] === 'directory') return undefined;
  const { path, size, oid, lfs } = e;
  if (e['type'] !== 'file' || typeof path !== 'string' || typeof oid !== 'string' || !GIT_OID.test(oid))
    throw upstream(`the host listed an entry with no file type, path or blob id: ${JSON.stringify(raw)}`);
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0)
    throw upstream(`the host listed ${path} with no size`);
  if (!plainPath(path)) throw upstream(`the host listed a path that is not plain: ${JSON.stringify(path)}`);
  if (lfs === undefined) return { path, size };
  const sha256: unknown = typeof lfs === 'object' && lfs !== null ? (lfs as Record<string, unknown>)['oid'] : undefined;
  if (typeof sha256 !== 'string' || !SHA256.test(sha256))
    throw upstream(`the host listed ${path} in large-file storage with no sha256`);
  return { path, size, sha256 };
}

/**
 * Two listed paths that cannot both be written into one folder (the short review's R1-DOCS-001), or undefined: two
 * that differ only by case, as a case-insensitive disk folds them, or a file whose path is a folder of another's.
 */
function collidingPaths(paths: readonly string[]): readonly [string, string] | undefined {
  const seen = new Map<string, string>();
  for (const path of [...paths].sort(byCodeUnit)) {
    const folded = path.toLowerCase();
    const other = seen.get(folded);
    if (other !== undefined) return [other, path];
    seen.set(folded, path);
  }
  for (const path of paths) {
    const parts = path.toLowerCase().split('/');
    for (let i = 1; i < parts.length; i += 1) {
      const folder = seen.get(parts.slice(0, i).join('/'));
      if (folder !== undefined) return [folder, path];
    }
  }
  return undefined;
}

/** The `rel="next"` address of a `Link` header, or undefined. */
function nextPage(link: string | null): string | undefined {
  if (link === null) return undefined;
  for (const part of link.split(',')) {
    const m = /^\s*<([^>]+)>\s*;\s*rel="next"\s*$/.exec(part);
    if (m?.[1] !== undefined) return m[1];
  }
  return undefined;
}

/** A path of the listing as one URL path, each part encoded. */
function encodedPath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

/** Whether a folder is there and holds anything. */
async function holdsFiles(folder: string): Promise<boolean> {
  try {
    return (await readdir(folder)).length > 0;
  } catch (error) {
    if (hasErrno(error, 'ENOENT')) return false;
    throw error;
  }
}

/** `run/` and `run/datasets/` in the data folder, made when missing, each refused when it is a link. */
async function datasetsFolder(dataFolder: string): Promise<string> {
  let folder = dataFolder;
  for (const part of ['run', 'datasets']) {
    folder = join(folder, part);
    await mkdir(folder, { recursive: true });
    if (!(await lstat(folder)).isDirectory())
      throw refuse('caller', `${folder} is not a folder (a link?): the stage writes nowhere but the data folder`);
  }
  return folder;
}

/**
 * The dataset stage (R20). Every answer is data: a refusal names its field before any request it can be made
 * without; a failure of the host or the network is `upstream_error`; a file not the listing's `digest_mismatch`,
 * nothing promoted; and the whole stage is bound by `timeoutMs`. Each file is verified by the sha256 the host's listing
 * gives, which it gives only for a file it keeps in large-file storage: a file it gives none for is refused before any
 * download, naming it, since R20's check cannot be made on it (a stop for the owner: the listing gives such a file git's
 * blob id alone, a sha1, which the lint's sonarjs/hashing refuses without the owner's exemption).
 */
export class DatasetStager {
  constructor(private readonly props: DatasetStagerProps) {}

  async stage(caller: DatasetCaller, raw: unknown): Promise<StageAnswer> {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, this.props.timeoutMs);
    try {
      return await this.staged(caller, raw, controller.signal);
    } catch (error) {
      if (error instanceof StageEnded) return this.ended(error.answer);
      if (controller.signal.aborted)
        return this.ended({
          ok: false,
          reason: 'timeout',
          detail: `the stage took longer than its bound of ${String(this.props.timeoutMs)} ms`,
        });
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The dataset search (R20): the caller's grant and the query checked before any request, then one GET of the host's
   * search, at most 10 repositories, bound by `searchTimeoutMs`. A host answering more than 10, or an entry it broke,
   * is `upstream_error`, never cut.
   */
  async search(caller: DatasetCaller, raw: unknown): Promise<SearchAnswer> {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, this.props.searchTimeoutMs);
    try {
      return await this.searched(caller, raw, controller.signal);
    } catch (error) {
      if (error instanceof StageEnded) return this.searchEnded(error.answer);
      if (controller.signal.aborted)
        return this.searchEnded({
          ok: false,
          reason: 'timeout',
          detail: `the search took longer than its bound of ${String(this.props.searchTimeoutMs)} ms`,
        });
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private async searched(caller: DatasetCaller, raw: unknown, signal: AbortSignal): Promise<SearchAnswer> {
    if (!caller.granted)
      throw refuse('caller', 'the dataset routes are granted to a scripted member whose recipe says datasets: true');
    const query = parseSearchRequest(raw);
    const params = new URLSearchParams([
      ['search', query],
      ['limit', String(SEARCH_MAX_RESULTS)],
      ['expand[]', 'downloads'],
      ['expand[]', 'tags'],
      ['expand[]', 'mainSize'],
    ]);
    const { body } = await this.json(`${this.props.baseUrl}/api/datasets?${params.toString()}`, signal);
    if (!Array.isArray(body)) throw upstream("the host's search answer is not a list");
    if (body.length > SEARCH_MAX_RESULTS)
      throw upstream(
        `the host answered ${String(body.length)} repositories to a search asking at most ${String(SEARCH_MAX_RESULTS)}`,
      );
    const results = body.map(foundDataset);
    this.props.logger.info('dataset.searched', { query, results: results.length });
    return { ok: true, results };
  }

  private searchEnded(answer: Extract<StageAnswer, { ok: false }>): SearchAnswer {
    if (answer.reason === 'digest_mismatch') throw new Error(`a search ended as a stage: ${answer.detail}`);
    if (answer.reason === 'invalid_arguments')
      this.props.logger.warn('dataset.search_refused', { field: answer.field ?? null, detail: answer.detail });
    else this.props.logger.error('dataset.search_failed', { reason: answer.reason, error: new Error(answer.detail) });
    return { ...answer, reason: answer.reason };
  }

  private ended(answer: Extract<StageAnswer, { ok: false }>): StageAnswer {
    if (answer.reason === 'invalid_arguments')
      this.props.logger.warn('dataset.stage_refused', { field: answer.field ?? null, detail: answer.detail });
    else
      this.props.logger.error('dataset.stage_failed', {
        reason: answer.reason,
        error: new Error(answer.detail),
      });
    return answer;
  }

  private async staged(caller: DatasetCaller, raw: unknown, signal: AbortSignal): Promise<StageAnswer> {
    if (!caller.granted || caller.team === null)
      throw refuse('caller', 'the dataset routes are granted to a scripted member whose recipe says datasets: true');
    const { repo, measure } = parseStageRequest(raw);
    if (repoIdBreaksRule(repo)) throw refuse('repo', REPO_RULE);
    if (!caller.measures.includes(measure))
      throw refuse(
        'measure',
        `measure ${measure} is not one the pack's ${ADAPT_DATASET_COMMAND} command adapts (${JSON.stringify(caller.measures)})`,
      );
    // The folder the caller's launch holds (R21), never folders.json read again: a --set-data-folder since the launch
    // cannot send a run's stages into a folder it does not hold (the short review's R1-DESIGN-001).
    const { dataFolder } = caller;
    if (dataFolder === undefined)
      throw refuse(
        'caller',
        `team ${caller.team}'s launch holds no data folder: a stage writes only into the one its team's launch holds, a team that says "dataFolder": true, its folder set with asha --set-data-folder team=${caller.team} path=<path>`,
      );
    const revision = await this.revision(repo, signal);
    const entry = datasetEntryId(repo, revision);
    const datasets = await datasetsFolder(dataFolder);
    const target = join(datasets, entry);
    if (await holdsFiles(target)) throw refuse('repo', `dataset ${entry} is staged already`);
    const listed = await this.listing(repo, revision, signal);
    const files = this.admitted(listed);
    const staging = join(datasets, `.staging-${entry}-${this.props.unique()}`);
    try {
      const staged: StagedFile[] = [];
      for (const file of files) staged.push(await this.download(repo, revision, file, staging, signal));
      await writeFile(join(staging, 'entry.json'), `${JSON.stringify({ repo, revision, files: staged }, null, 2)}\n`);
      try {
        await rename(staging, target);
      } catch (error) {
        if (hasErrno(error, 'ENOTEMPTY', 'EEXIST')) throw refuse('repo', `dataset ${entry} is staged already`);
        throw error;
      }
      this.props.logger.info('dataset.staged', { entry, files: staged.length });
      return { ok: true, entry, repo, revision, files: staged };
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }

  /** A GET of the host's API, its JSON; a status other than 200, or a body that is not JSON, is `upstream_error`. */
  private async json(
    url: string,
    signal: AbortSignal,
  ): Promise<{ readonly body: unknown; readonly link: string | null }> {
    let response: Response;
    try {
      response = await this.props.fetch(url, { signal });
    } catch (error) {
      if (signal.aborted) throw error;
      throw upstream(`GET ${url} failed: ${(error as Error).message}`);
    }
    if (response.status !== HTTP_OK) throw upstream(`GET ${url} answered HTTP ${String(response.status)}`);
    try {
      return { body: await response.json(), link: response.headers.get('link') };
    } catch (error) {
      if (signal.aborted) throw error;
      throw upstream(`GET ${url} answered a body that is not JSON`);
    }
  }

  /** The repository's current revision: the 40-character commit its default branch is at. */
  private async revision(repo: string, signal: AbortSignal): Promise<string> {
    const { body } = await this.json(`${this.props.baseUrl}/api/datasets/${repo}`, signal);
    const sha = (body as { sha?: unknown } | null)?.sha;
    if (typeof sha !== 'string' || !REVISION.test(sha))
      throw upstream(`the host gave no 40-character revision for ${repo}`);
    return sha;
  }

  /** The host's listing of every file at `revision`, page by page, past the file bound refused. */
  private async listing(repo: string, revision: string, signal: AbortSignal): Promise<ListedFile[]> {
    const files: ListedFile[] = [];
    let url: string | undefined = `${this.props.baseUrl}/api/datasets/${repo}/tree/${revision}?recursive=true`;
    const origin = new URL(this.props.baseUrl).origin;
    while (url !== undefined) {
      if (new URL(url).origin !== origin) throw upstream(`the host's next page ${url} is not on ${origin}`);
      const { body, link } = await this.json(url, signal);
      if (!Array.isArray(body)) throw upstream(`the host's listing of ${repo} is not a list`);
      for (const raw of body) {
        const file = listedFile(raw);
        if (file !== undefined) files.push(file);
      }
      if (files.length > STAGE_MAX_FILES + 1)
        throw refuse('repo', `${repo} holds more than ${String(STAGE_MAX_FILES)} files, a call's read set`);
      url = nextPage(link);
    }
    return files;
  }

  /** The listing's files a stage takes, in path order: each a plain data file or the licence, the whole within bound. */
  private admitted(listed: readonly ListedFile[]): Required<ListedFile>[] {
    const files = listed.filter((f) => f.path.split('/').at(-1) !== GIT_ATTRIBUTES);
    for (const f of files) {
      const refusal = fileRefusal(f.path);
      if (refusal !== undefined) throw refuse('repo', refusal);
    }
    if (files.length > STAGE_MAX_FILES)
      throw refuse(
        'repo',
        `the dataset holds ${String(files.length)} files, over a call's read set of ${String(STAGE_MAX_FILES)}`,
      );
    const bytes = files.reduce((sum, f) => sum + f.size, 0);
    if (bytes > STAGE_MAX_BYTES)
      throw refuse(
        'repo',
        `the dataset holds ${String(bytes)} bytes, over a call's read set of ${String(STAGE_MAX_BYTES)}`,
      );
    const collision = collidingPaths(files.map((f) => f.path));
    if (collision !== undefined)
      throw upstream(
        `the host listed paths that cannot both be files of one folder: ${collision[0]} and ${collision[1]}`,
      );
    const verifiable: Required<ListedFile>[] = [];
    for (const f of files) {
      if (f.sha256 === undefined)
        throw refuse(
          'repo',
          `${f.path} has no sha256 in the host's listing (it is not in large-file storage), so it cannot be verified`,
        );
      verifiable.push({ path: f.path, size: f.size, sha256: f.sha256 });
    }
    return verifiable.sort(byKey('path'));
  }

  /** One file downloaded into the staging folder and verified against the listing; its path, size and sha256. */
  private async download(
    repo: string,
    revision: string,
    file: Required<ListedFile>,
    staging: string,
    signal: AbortSignal,
  ): Promise<StagedFile> {
    const url = `${this.props.baseUrl}/datasets/${repo}/resolve/${revision}/${encodedPath(file.path)}`;
    let response: Response;
    try {
      response = await this.props.fetch(url, { signal });
    } catch (error) {
      if (signal.aborted) throw error;
      throw upstream(`GET ${url} failed: ${(error as Error).message}`);
    }
    if (response.status !== HTTP_OK || response.body === null)
      throw upstream(`GET ${url} answered HTTP ${String(response.status)}`);
    const target = join(staging, 'files', file.path);
    await mkdir(dirname(target), { recursive: true });
    const sha256 = createHash('sha256');
    const mismatch = (what: string): StageEnded =>
      new StageEnded({
        ok: false,
        reason: 'digest_mismatch',
        detail: `${file.path} ${what} the host's listing at ${revision}`,
      });
    let received = 0;
    // One pipeline, body to file: a failure of either end — the body's read, the file's write, the stage's bound —
    // ends both and settles it, so no write waits for a drain that cannot come (the short review's R1-RELIABILITY-001).
    const counted = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        received += chunk.byteLength;
        if (received > file.size) {
          done(mismatch('is more bytes than'));
          return;
        }
        sha256.update(chunk);
        done(null, chunk);
      },
    });
    try {
      await pipeline(
        Readable.fromWeb(response.body as WebReadableStream<Uint8Array>),
        counted,
        createWriteStream(target, { flags: 'wx', flush: true }),
        { signal },
      );
    } catch (error) {
      if (error instanceof StageEnded || signal.aborted) throw error;
      // A file's write failing is the disk's, not the host's: it is the stage's error (logged, a 500).
      if (hasErrno(error, ...WRITE_ERRNOS)) throw error;
      throw upstream(`GET ${url} failed while its body was read: ${(error as Error).message}`);
    }
    const digest = sha256.digest('hex');
    if (received !== file.size) throw mismatch('is fewer bytes than');
    if (digest !== file.sha256) throw mismatch('does not match');
    return { path: file.path, size: file.size, sha256: digest };
  }
}
