// The decisions of tools/engines/verify.mts (docs/plans/archive/model-builds.md R5), as functions of what its git commands and
// GitHub's API answered: whether an engine still matches upstream as it is now, the first thing that differs if not,
// and the record header `--write` gives it. verify.mts runs the commands; these decide, so that a unit test can feed
// them scripted answers (tests/unit/engines-verify.test.ts). Node built-ins only, as verify.mts is, so that it runs
// under `node --experimental-strip-types` with no loader.

/** A release of ggml-org/llama.cpp as the API lists it. */
export interface Release {
  readonly tag: string;
  readonly draft: boolean;
  readonly prerelease: boolean;
  /** ISO time; null for a draft, which has never been published. */
  readonly publishedAt: string | null;
}

/** An `upstream-release` engine's analysis, as verify.mts reads it. */
interface UpstreamToVerify {
  readonly basis: 'upstream-release';
  readonly tag: string;
  readonly tagObject: string | null;
}

/** A `diff-review` engine's analysis, as verify.mts reads it. */
interface DiffReviewToVerify {
  readonly basis: 'diff-review';
  readonly base: { readonly tag: string; readonly commit: string };
  readonly diffSha256: string;
  readonly files: number;
}

/** What verify.mts needs of an engine file; the whole file is parseEngine's to check (tests/unit/engines.test.ts). */
export interface EngineToVerify {
  readonly id: string;
  readonly repo: string;
  readonly commit: string;
  readonly licenseSha256: string;
  readonly tools: readonly string[];
  readonly record: string;
  readonly analysis: UpstreamToVerify | DiffReviewToVerify;
}

/**
 * The answers both bases share: what `git cat-file -t <commit>` printed, the sha256 of `LICENSE` at it, and the
 * releases the API was asked for by their tags (for an upstream release, its one tag's, or none when it has none).
 */
interface CommonAnswers {
  readonly commitType: string;
  readonly licenseSha256: string;
  readonly releases: readonly Release[];
}

/** An upstream release's answers: the tag's object and peeled commit, and the default branch and its ancestry. */
export interface UpstreamAnswers extends CommonAnswers {
  /** `git rev-parse refs/tags/<tag>`; undefined when upstream has no such tag. */
  readonly tagObject: string | undefined;
  /** `git rev-parse 'refs/tags/<tag>^{commit}'`. */
  readonly tagCommit: string | undefined;
  readonly defaultBranch: string;
  /** Whether `git merge-base --is-ancestor <commit> refs/remotes/up/<default branch>` exited 0. */
  readonly ancestorOfDefaultBranch: boolean;
}

/** A published release's tag, its peeled commit, and whether that commit is an ancestor of the engine's commit. */
export interface BaseCandidate {
  readonly tag: string;
  readonly commit: string;
  readonly ancestor: boolean;
}

/**
 * A diff review's answers: each published release looked up, newest tag first, up to the first that is an ancestor of
 * the commit or {@link BASE_LOOKUPS_MAX} lookups; whether the lookups stopped at that bound; and the diff's sha256 and
 * name-status lines.
 */
export interface DiffAnswers extends CommonAnswers {
  readonly candidates: readonly BaseCandidate[];
  readonly lookupsCapped: boolean;
  readonly diffSha256: string;
  /** `git diff --name-status <base.commit> <commit>`, verbatim. */
  readonly nameStatus: string;
}

/** The repository upstream releases come from (R4). */
export const UPSTREAM_REPO = 'ggml-org/llama.cpp';

/** How old an engine's `verified` may be, in days, before the unit test of R5 fails. */
const VERIFIED_MAX_DAYS = 90;

const COMMIT = /^[0-9a-f]{40}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;

/** A failure of the engine file's shape, naming the file and the key. */
function shapeError(file: string, key: string): Error {
  return new Error(`${file}: ${key} is missing or not what an engine file holds (parseEngine checks the whole file)`);
}

function field(object: unknown, key: string, file: string, path: string): unknown {
  if (typeof object !== 'object' || object === null || !(key in object)) throw shapeError(file, path);
  return (object as Record<string, unknown>)[key];
}

function text(object: unknown, key: string, file: string, path = key): string {
  const value = field(object, key, file, path);
  if (typeof value !== 'string') throw shapeError(file, path);
  return value;
}

function upstreamOf(analysis: unknown, file: string): UpstreamToVerify {
  const tagObject = field(analysis, 'tagObject', file, 'analysis.tagObject');
  if (tagObject !== null && typeof tagObject !== 'string') throw shapeError(file, 'analysis.tagObject');
  return { basis: 'upstream-release', tag: text(analysis, 'tag', file, 'analysis.tag'), tagObject };
}

function diffReviewOf(analysis: unknown, file: string): DiffReviewToVerify {
  const base = field(analysis, 'base', file, 'analysis.base');
  const files = field(analysis, 'files', file, 'analysis.files');
  if (typeof files !== 'number') throw shapeError(file, 'analysis.files');
  return {
    basis: 'diff-review',
    base: {
      tag: text(base, 'tag', file, 'analysis.base.tag'),
      commit: text(base, 'commit', file, 'analysis.base.commit'),
    },
    diffSha256: text(analysis, 'diffSha256', file, 'analysis.diffSha256'),
    files,
  };
}

/** What verify.mts needs of the parsed `engines/<id>.json`, read loudly: a missing or mistyped key is thrown, named. */
export function engineToVerify(raw: unknown, file: string): EngineToVerify {
  const analysis = field(raw, 'analysis', file, 'analysis');
  const basis = text(analysis, 'basis', file, 'analysis.basis');
  const tools = typeof raw === 'object' && raw !== null && 'tools' in raw ? field(raw, 'tools', file, 'tools') : [];
  if (!Array.isArray(tools) || !tools.every((tool): tool is string => typeof tool === 'string'))
    throw shapeError(file, 'tools');
  const common = {
    id: text(raw, 'id', file),
    repo: text(raw, 'repo', file),
    commit: text(raw, 'commit', file),
    licenseSha256: text(field(raw, 'license', file, 'license'), 'sha256', file, 'license.sha256'),
    tools,
    record: text(analysis, 'record', file, 'analysis.record'),
  };
  if (basis === 'upstream-release') return { ...common, analysis: upstreamOf(analysis, file) };
  if (basis === 'diff-review') return { ...common, analysis: diffReviewOf(analysis, file) };
  throw shapeError(file, 'analysis.basis');
}

/** The API's `/repos/<repo>` answer's `default_branch`, thrown when absent. */
export function defaultBranchOf(raw: unknown): string {
  return text(raw, 'default_branch', 'the API answer for the repository');
}

/**
 * The API's answer for `/releases/tags/<tag>` (the lead's implementation call, 2026-11-26: the release list's first
 * page cannot reach a release published before its hundred newest); verify.mts reads a 404 as no release of that tag.
 */
export function releaseOf(raw: unknown): Release {
  const where = 'the API answer for the release';
  const draft = field(raw, 'draft', where, 'draft');
  const prerelease = field(raw, 'prerelease', where, 'prerelease');
  const publishedAt = field(raw, 'published_at', where, 'published_at');
  if (typeof draft !== 'boolean' || typeof prerelease !== 'boolean') throw shapeError(where, 'draft, prerelease');
  if (publishedAt !== null && typeof publishedAt !== 'string') throw shapeError(where, 'published_at');
  return { tag: text(raw, 'tag_name', where, 'tag_name'), draft, prerelease, publishedAt };
}

/** Whether a release may be an upstream release or a base: published, neither a draft nor a pre-release. */
export function isPublished(release: Release): boolean {
  return !release.draft && !release.prerelease && release.publishedAt !== null;
}

/**
 * The most `v*` tags a diff review's base is looked up among, newest first, one API call each (the lead's
 * implementation call, 2026-11-26, the plan giving no count of its own).
 */
export const BASE_LOOKUPS_MAX = 60;

/** The first difference of what both bases check, else undefined. */
function commonDifference(engine: EngineToVerify, answers: CommonAnswers): string | undefined {
  if (answers.commitType !== 'commit')
    return `commit: ${engine.commit} is a ${answers.commitType === '' ? 'nothing' : answers.commitType} upstream, not a commit`;
  if (answers.licenseSha256 !== engine.licenseSha256)
    return `license.sha256: LICENSE at ${engine.commit} has sha256 ${answers.licenseSha256}, not ${engine.licenseSha256}`;
  return undefined;
}

/** An `upstream-release` engine against upstream (R5): the first thing that differs, else undefined. */
export function upstreamDifference(
  engine: EngineToVerify,
  analysis: UpstreamToVerify,
  answers: UpstreamAnswers,
): string | undefined {
  const common = commonDifference(engine, answers);
  if (common !== undefined) return common;
  const { tag } = analysis;
  if (answers.tagObject === undefined) return `analysis.tag: upstream has no tag ${tag}`;
  const expected = analysis.tagObject ?? engine.commit;
  if (answers.tagObject !== expected)
    return `analysis.tagObject: upstream's tag ${tag} is the object ${answers.tagObject}, not ${expected}`;
  if (answers.tagCommit !== engine.commit)
    return `commit: upstream's tag ${tag} peels to ${answers.tagCommit ?? 'nothing'}, not ${engine.commit}`;
  if (!answers.ancestorOfDefaultBranch)
    return `commit: ${engine.commit} is not an ancestor of upstream's default branch ${answers.defaultBranch}`;
  const release = answers.releases.find((candidate) => candidate.tag === tag);
  if (release === undefined) return `analysis.tag: upstream's release list holds no release of ${tag}`;
  if (release.draft) return `analysis.tag: upstream's release of ${tag} is a draft`;
  if (release.prerelease) return `analysis.tag: upstream's release of ${tag} is a pre-release`;
  if (!isPublished(release)) return `analysis.tag: upstream's release of ${tag} is not published`;
  return undefined;
}

/** The newest published release whose commit is an ancestor of the engine's, from candidates newest first. */
function baseOf(candidates: readonly BaseCandidate[]): BaseCandidate | undefined {
  return candidates.find((candidate) => candidate.ancestor);
}

/** The files a diff touches: the lines of its `--name-status`. */
export function diffFiles(nameStatus: string): number {
  return nameStatus.split('\n').filter((line) => line !== '').length;
}

/** A `diff-review` engine against upstream (R5): the first thing that differs, else undefined. */
export function diffReviewDifference(
  engine: EngineToVerify,
  analysis: DiffReviewToVerify,
  answers: DiffAnswers,
): string | undefined {
  const common = commonDifference(engine, answers);
  if (common !== undefined) return common;
  const base = baseOf(answers.candidates);
  if (base === undefined)
    return answers.lookupsCapped
      ? `analysis.base: none of the newest ${String(BASE_LOOKUPS_MAX)} v* tags is a published release that is an ancestor of ${engine.commit} (the bound on its lookups)`
      : `analysis.base: no published upstream release is an ancestor of ${engine.commit}`;
  if (base.tag !== analysis.base.tag)
    return `analysis.base.tag: the newest published release that is an ancestor of ${engine.commit} is ${base.tag}, not ${analysis.base.tag}`;
  if (base.commit !== analysis.base.commit)
    return `analysis.base.commit: ${base.tag} peels to ${base.commit}, not ${analysis.base.commit}`;
  if (answers.diffSha256 !== analysis.diffSha256)
    return `analysis.diffSha256: the diff from ${base.commit} has sha256 ${answers.diffSha256}, not ${analysis.diffSha256}`;
  const files = diffFiles(answers.nameStatus);
  if (files !== analysis.files)
    return `analysis.files: the diff touches ${String(files)} files, not ${String(analysis.files)}`;
  return undefined;
}

/** A header block's text: its fenced `key: value` lines (the build notes' "A record's header block"). */
function block(lines: readonly (readonly [string, string])[]): string {
  return ['```', ...lines.map(([key, value]) => `${key}: ${value}`), '```'].join('\n');
}

/** The release line of an upstream record's header. */
function releaseLine(tag: string, releases: readonly Release[]): string {
  const release = releases.find((candidate) => candidate.tag === tag);
  if (release?.publishedAt == null) throw new Error(`no published release of ${tag} to record`);
  return `${tag} published ${release.publishedAt}, not a draft, not a pre-release`;
}

/**
 * The whole record `--write` gives an `upstream-release` engine: its header block, and a paragraph saying what it is.
 * Called only once {@link upstreamDifference} has found nothing.
 */
export function upstreamRecord(
  engine: EngineToVerify,
  analysis: UpstreamToVerify,
  answers: UpstreamAnswers,
  date: string,
): string {
  const header = block([
    ['engine', engine.id],
    ['basis', 'upstream-release'],
    ['repo', engine.repo],
    ['commit', engine.commit],
    ['tag', analysis.tag],
    ['tagObject', analysis.tagObject ?? 'null'],
    ['defaultBranch', answers.defaultBranch],
    ['ancestorOfDefaultBranch', 'yes'],
    ['release', releaseLine(analysis.tag, answers.releases)],
    ['licenseSha256', engine.licenseSha256],
    ['verified', date],
  ]);
  return `${header}

The record of an upstream release (docs/plans/archive/model-builds.md R4, R5), written by \`tools/engines/verify.mts ${engine.id} --write\`: upstream's tag \`${analysis.tag}\` is the object above and peels to \`${engine.commit}\`, that commit is an ancestor of upstream's default branch, the release of that tag is published and is neither a draft nor a pre-release, and \`LICENSE\` at that commit has the sha256 above. No one has read this commit's code for asha: it is trusted as upstream's released code, as Homebrew's stock llama.cpp is.
`;
}

/** One row of a `diff-review` record's `## Files` table: a path, its status letter, and its content's sha256 or `-`. */
export interface FileRow {
  readonly path: string;
  readonly status: string;
  readonly sha256: string;
}

/** The path and status letter of each `--name-status` line; a rename or copy is named by its new path. */
export function nameStatusRows(nameStatus: string): { readonly path: string; readonly status: string }[] {
  return nameStatus
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => {
      const parts = line.split('\t');
      const letter = (parts[0] ?? '').charAt(0);
      const path = parts.at(-1);
      if (!['A', 'M', 'D', 'R', 'C', 'T'].includes(letter) || path === undefined || parts.length < 2)
        throw new Error(`a --name-status line verify.mts cannot read: ${JSON.stringify(line)}`);
      return { path, status: letter };
    });
}

/**
 * A `diff-review` record with its header block and `## Files` table as `--write` gives them, and the rest — the nine
 * headings the reviewing agent writes — kept as `existing` has it. `existing` is the record now on disk, or undefined
 * when there is none yet. Called only once {@link diffReviewDifference} has found nothing.
 */
export function diffReviewRecord(
  engine: EngineToVerify,
  analysis: DiffReviewToVerify,
  answers: DiffAnswers,
  rows: readonly FileRow[],
  date: string,
  existing: string | undefined,
): string {
  const header = block([
    ['engine', engine.id],
    ['basis', 'diff-review'],
    ['repo', engine.repo],
    ['commit', engine.commit],
    ['baseTag', analysis.base.tag],
    ['baseCommit', analysis.base.commit],
    ['diffSha256', answers.diffSha256],
    ['files', String(rows.length)],
    ['tools', engine.tools.length === 0 ? 'none' : engine.tools.join(',')],
    ['licenseSha256', engine.licenseSha256],
    ['verified', date],
  ]);
  const table = [
    '## Files',
    '',
    '| Path | Status | sha256 |',
    '|---|---|---|',
    ...rows.map((row) => `| ${row.path} | ${row.status} | ${row.sha256} |`),
  ].join('\n');
  return `${header}\n\n${table}\n${reviewOf(existing)}`;
}

/** What follows the `## Files` table of an existing record — the reviewing agent's sections — or nothing. */
function reviewOf(existing: string | undefined): string {
  if (existing === undefined) return '';
  const lines = existing.split('\n');
  const files = lines.indexOf('## Files');
  if (files === -1) throw new Error('the existing record has no ## Files section to replace');
  const next = lines.findIndex((line, index) => index > files && line.startsWith('## '));
  return next === -1 ? '' : `\n${lines.slice(next).join('\n')}`;
}

/**
 * The engine file's text with `analysis.verified` set to `date`, and nothing else changed: the text is edited where
 * the key stands, not printed again, so the file keeps its formatting.
 */
export function withVerified(engineText: string, date: string): string {
  if (!DATE.test(date)) throw new Error(`${date} is not a date`);
  const analysis = engineText.indexOf('"analysis"');
  if (analysis === -1) throw new Error('the engine file has no "analysis"');
  const key = /"verified":\s*"[^"]*"/g;
  key.lastIndex = analysis;
  const found = key.exec(engineText);
  if (found === null) throw new Error('the engine file\'s analysis has no "verified"');
  return `${engineText.slice(0, found.index)}"verified": "${date}"${engineText.slice(found.index + found[0].length)}`;
}

/** Each engine whose `verified` is more than {@link VERIFIED_MAX_DAYS} days before `today` (R5), by id. */
export function staleEngines(
  engines: readonly { readonly id: string; readonly verified: string }[],
  today: string,
): string[] {
  const now = Date.parse(`${today}T00:00:00Z`);
  if (!DATE.test(today) || Number.isNaN(now)) throw new Error(`${today} is not a date`);
  return engines
    .filter(({ id, verified }) => {
      const at = Date.parse(`${verified}T00:00:00Z`);
      if (!DATE.test(verified) || Number.isNaN(at)) throw new Error(`${id}: its verified, ${verified}, is not a date`);
      return (now - at) / DAY_MS > VERIFIED_MAX_DAYS;
    })
    .map(({ id }) => id);
}

/** Whether `value` is a full commit id or sha256 as git and sha256 print them. */
export function isCommit(value: string): boolean {
  return COMMIT.test(value);
}

/**
 * What verify.mts has running: each git command's process group and its scratch folder, so that a stop ends them
 * (the short review's R1-RELIABILITY-002: the release's 600 s bound sent SIGTERM to node alone, and its detached git
 * groups ran on and its scratch folder stayed). `kill` and `remove` are the process's own in verify.mts.
 */
export class LiveRuns {
  private readonly groups = new Set<number>();
  private readonly dirs = new Set<string>();
  private readonly kill: (pid: number, signal: NodeJS.Signals) => void;
  private readonly remove: (dir: string) => void;

  constructor(kill: (pid: number, signal: NodeJS.Signals) => void, remove: (dir: string) => void) {
    this.kill = kill;
    this.remove = remove;
  }

  addGroup(pid: number): void {
    this.groups.add(pid);
  }

  dropGroup(pid: number): void {
    this.groups.delete(pid);
  }

  addDir(dir: string): void {
    this.dirs.add(dir);
  }

  dropDir(dir: string): void {
    this.dirs.delete(dir);
  }

  /**
   * Sends SIGKILL to every live group and removes every scratch folder. A group already gone is nothing to kill:
   * ESRCH, or EPERM on macOS for a group of unreaped zombies (src/daemon/process/launcher.ts); any other error is
   * thrown once every group and folder has been tried.
   */
  stop(): void {
    const errors: unknown[] = [];
    for (const pid of this.groups)
      try {
        this.kill(-pid, 'SIGKILL');
      } catch (error) {
        const { code } = error as NodeJS.ErrnoException;
        if (code !== 'ESRCH' && code !== 'EPERM') errors.push(error);
      }
    this.groups.clear();
    for (const dir of this.dirs)
      try {
        this.remove(dir);
      } catch (error) {
        errors.push(error);
      }
    this.dirs.clear();
    if (errors.length > 0) throw new AggregateError(errors, 'verify.mts could not end every run it started');
  }
}

/** The signals that stop verify.mts: the release's bound sends SIGTERM (spawnSync's default kill signal). */
const STOP_SIGNALS: readonly NodeJS.Signals[] = ['SIGTERM', 'SIGINT', 'SIGHUP'];

/** On SIGTERM, SIGINT or SIGHUP: `live` stopped, then `stopped` told which signal came (it exits the process). */
export function stopOnSignals(live: LiveRuns, stopped: (signal: NodeJS.Signals) => void): void {
  for (const signal of STOP_SIGNALS)
    process.once(signal, () => {
      live.stop();
      stopped(signal);
    });
}
