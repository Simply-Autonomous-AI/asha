// The copy-in (docs/plans/coding-agent.md R12): after the preflight, a `git bundle` of the checked-out branch alone,
// at most 1 GiB, refused when any commit of the branch holds a path on the credential deny list or any object reachable
// from it holds a stored secret value (blobs, and commit and tag messages, read with `rev-list --objects` and
// `cat-file --batch`, which applies no filter). The bundle is kept as `base.bundle` in the task's folder,
// `ASHA_HOME/folder-results/<recipe or team>/<delivery id>/`, until the copy-out ends, and copied into the asking
// agent's container as `/bundle/base.bundle` by the container runtime (a one-entry root 0444 archive through
// `docker cp -a -`), within 120,000 ms. The route's whole work ends within COPY_IN_BOUND_MS; a request that closes, or
// an agent that stops, ends it at its next step, its bundle deleted and `repo.abandoned` logged.

import { mkdir, rm, rmdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { deniedBy } from '../../shared/credentials.js';
import { hasErrno } from '../../shared/errno.js';
import { BUNDLE_MAX_BYTES, COPY_IN_BOUND_MS, type CopyInAnswer, type RepoRefusal } from '../../shared/repo.js';
import type { Logger } from '../log.js';
import { GitTimedOut, type HostGit, type RepoWhere } from './git.js';
import type { PreflightResult } from './preflight.js';

/** The copy into the container's bound (R12). */
export const COPY_BOUND_MS = 120_000;
/** Each path component of a task's folder (R24). */
const RESULT_COMPONENT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
/** The task folder's file names. */
export const BASE_BUNDLE = 'base.bundle';
export const RESULT_BUNDLE = 'result.bundle';

/** Under ASHA_HOME, a team's runs' folders: `coding-team-runs/<run id>/` for each run of a workspace team (coding-team R3, R7). */
export const TEAM_RUNS_FOLDER = 'coding-team-runs';

/** A recipe or a team, whose folder it is. */
export interface RepoOwner {
  readonly kind: 'recipe' | 'team';
  readonly id: string;
  /**
   * A workspace team's run (coding-team R3, Answered 29): its task's folder is `coding-team-runs/<run>/` in place of
   * `folder-results/<team>/<delivery>/`, and its copy-out is the team's (R5, R7, R21). Absent for any other owner.
   */
  readonly run?: string;
}

/** One delivery's task, from its copy-in to the end of its copy-out. */
export interface RepoTask {
  readonly owner: RepoOwner;
  readonly delivery: string;
  /** The folder's real path. */
  readonly folder: string;
  readonly branch: string;
  readonly base: string;
  /** `folder-results/<owner>/<delivery>/`, or a workspace team's `coding-team-runs/<run>/`. */
  readonly dir: string;
}

/** A secret scan of one object, as the daemon's SecretScanner (modules/plugins.ts) does it: chunks in, found or not. */
export interface SecretScan {
  push(chunk: Buffer): void;
  readonly found: boolean;
}

/** The container runtime's half (R12): base.bundle into the agent's container at /bundle/base.bundle. */
export interface BundleCopier {
  copyBundleIn(bundle: string, options: { readonly timeoutMs: number; readonly signal: AbortSignal }): Promise<void>;
}

/** The copy-in's and copy-out's book of tasks (R12, R20): one copy-in and one copy-out per delivery, in that order. */
export class RepoTasks {
  private readonly tasks = new Map<string, { task?: RepoTask; stage: 'copying-in' | 'copied-in' | 'copying-out' }>();

  /** Starts a delivery's copy-in, or why not: one per delivery. */
  beginCopyIn(delivery: string): string | undefined {
    if (this.tasks.has(delivery)) return 'the copy-in was already asked for in this delivery';
    this.tasks.set(delivery, { stage: 'copying-in' });
    return undefined;
  }

  /** The copy-in's end: its task, or none when it was refused. */
  endCopyIn(delivery: string, task: RepoTask | undefined): void {
    if (task === undefined) this.tasks.delete(delivery);
    else this.tasks.set(delivery, { task, stage: 'copied-in' });
  }

  /** Starts a delivery's copy-out: its task, or why not: only after its copy-in, and once. */
  beginCopyOut(delivery: string): { readonly task: RepoTask } | { readonly refused: string } {
    const entry = this.tasks.get(delivery);
    if (entry?.task === undefined) return { refused: 'no copy-in was made in this delivery' };
    if (entry.stage === 'copying-out') return { refused: 'the copy-out was already asked for in this delivery' };
    entry.stage = 'copying-out';
    return { task: entry.task };
  }

  /** The copy-out's end, or the task's abandonment: the delivery forgotten. */
  end(delivery: string): void {
    this.tasks.delete(delivery);
  }

  /** Whether a delivery's copy-in or copy-out is in flight in this daemon: begun, and neither refused nor ended. */
  inFlight(delivery: string): boolean {
    return this.tasks.has(delivery);
  }

  /** The task a delivery has copied in and not yet copied out, if any (the agent's container stopped). */
  pending(delivery: string): RepoTask | undefined {
    const entry = this.tasks.get(delivery);
    return entry?.stage === 'copied-in' ? entry.task : undefined;
  }
}

export interface CopyInProps {
  readonly git: HostGit;
  readonly owner: RepoOwner;
  readonly delivery: string;
  /** ASHA_HOME/folder-results. */
  readonly resultsRoot: string;
  /** The resolved ASHA_HOME, which the deny list names. */
  readonly ashaHome: string;
  /** R11 in full on the folder (preflight.ts preflight), which logs its own refusal. */
  readonly preflight: () => Promise<PreflightResult>;
  /** The stored secret values; a scan of one object for them (the daemon's SecretScanner). */
  readonly secrets: readonly string[];
  readonly scanner: (secrets: readonly string[]) => SecretScan;
  readonly copier: BundleCopier;
  readonly tasks: RepoTasks;
  readonly logger: Logger;
  /** Milliseconds, for the copy's bound. */
  readonly now: () => number;
  /** Aborted when the agent's request closes or the agent stops: the work ends at its next step. */
  readonly stop: AbortSignal;
  /** Aborted at COPY_IN_BOUND_MS from the route's start: the call that runs is killed. */
  readonly deadline: AbortSignal;
  /** The bundle's most bytes; BUNDLE_MAX_BYTES unless a test names another. */
  readonly bundleMaxBytes?: number;
}

/** A refusal inside the copy-in, caught once. */
class CopyInRefused extends Error {
  constructor(
    readonly reason: string,
    readonly detail = '',
  ) {
    super(reason);
    this.name = 'CopyInRefused';
  }
}

/** The stop, at a step: the work abandoned there. */
class Abandoned extends Error {
  constructor(readonly step: string) {
    super(`abandoned at ${step}`);
    this.name = 'Abandoned';
  }
}

/** The route's whole bound's refusal. */
const PAST_BOUND = `the copy-in ran past its bound (${COPY_IN_BOUND_MS.toLocaleString('en-US')} ms)`;

/** Why the stop came, in R16's words, from its reason. */
function stopReason(signal: AbortSignal): string {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason.message : String(reason);
}

/** Removes base.bundle and the task's folder when nothing else is in it; returns what was deleted. */
async function removeBase(dir: string): Promise<readonly string[]> {
  const base = join(dir, BASE_BUNDLE);
  const had = await stat(base).then(
    () => true,
    (error: unknown) => {
      if (hasErrno(error, 'ENOENT')) return false;
      throw error;
    },
  );
  await rm(base, { force: true });
  await rmdir(dir).catch((error: unknown) => {
    if (!hasErrno(error, 'ENOTEMPTY', 'ENOENT')) throw error;
  });
  return had ? [base] : [];
}

/**
 * A task abandoned before its copy-out (R12, R16): the agent's request closed, the agent stopped, its container gone
 * after a copy-in with no copy-out, or the daemon stopping. Deletes base.bundle and logs `repo.abandoned` at warn.
 */
export async function abandonCopyIn(
  task: Pick<RepoTask, 'owner' | 'delivery' | 'dir'>,
  step: string,
  reason: string,
  logger: Logger,
): Promise<void> {
  const deleted = await removeBase(task.dir);
  logger.warn('repo.abandoned', {
    ...where(task.owner, task.delivery),
    step,
    reason,
    deleted,
    kept: [],
  });
}

/** R16's fields naming the recipe or team and the delivery. */
export function where(owner: RepoOwner, delivery: string): RepoWhere {
  if (owner.kind === 'recipe') return { recipe: owner.id, delivery };
  // A workspace team's run named in each of its records (coding-team R32).
  return owner.run === undefined ? { team: owner.id, delivery } : { team: owner.id, run: owner.run, delivery };
}

/**
 * The task's folder, made with exclusive create, each component checked (R24): `folder-results/<owner>/<delivery>/`,
 * or a workspace team's `coding-team-runs/<run>/` (coding-team R3).
 */
async function taskFolder(props: CopyInProps): Promise<string> {
  const { owner, delivery } = props;
  const [root, parts] =
    owner.run === undefined
      ? [props.resultsRoot, [owner.id, delivery]]
      : [join(props.ashaHome, TEAM_RUNS_FOLDER), [owner.run]];
  for (const part of parts)
    if (!RESULT_COMPONENT.test(part))
      throw new CopyInRefused(`the name ${JSON.stringify(part)} does not match ${String(RESULT_COMPONENT)}`);
  const dir = join(root, ...parts);
  await mkdir(join(dir, '..'), { recursive: true });
  await mkdir(dir);
  return dir;
}

/** One git call of the copy-in on the folder, under the route's deadline; its failure a refusal naming the step. */
async function step(
  props: CopyInProps,
  folder: string,
  what: string,
  args: readonly string[],
  extra: {
    readonly stdin?: AsyncIterable<Uint8Array>;
    readonly onStdout?: (chunk: Buffer) => Promise<'more' | 'stop'>;
  } = {},
): Promise<Buffer> {
  if (props.stop.aborted) throw new Abandoned(what);
  try {
    const result = await props.git.run(folder, { args, ...extra, signal: props.deadline });
    if (result.code !== 0 && !result.stopped) throw new CopyInRefused(`git could not ${what}`, result.stderr.trim());
    return result.stdout;
  } catch (error) {
    if (error instanceof GitTimedOut) throw new CopyInRefused(error.message);
    if (props.deadline.aborted) throw new CopyInRefused(PAST_BOUND);
    throw error;
  }
}

/** Splits `log -z --name-status --format=%H` into each commit and its paths; a status token's path follows it. */
function commitPaths(out: string): readonly { readonly commit: string; readonly path: string }[] {
  const tokens = out.split('\0');
  const found: { commit: string; path: string }[] = [];
  let commit = '';
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i] ?? '';
    const status = token.startsWith('\n') ? token.slice(1) : token;
    // A status is one capital letter (no renames): "M", "\nA". Anything else is a commit's sha, or the end.
    if (/^[A-Z]$/.test(status)) {
      found.push({ commit, path: tokens[i + 1] ?? '' });
      i += 1;
    } else if (token !== '') commit = token;
  }
  return found;
}

/** Check: no path in any commit of the branch is on the credential deny list. */
async function checkPaths(props: CopyInProps, folder: string, branch: string): Promise<void> {
  const out = await step(props, folder, 'list the paths of every commit', [
    'log',
    '-z',
    '--name-status',
    '--no-renames',
    '-m',
    '--format=%H',
    `refs/heads/${branch}`,
  ]);
  for (const { commit, path } of commitPaths(out.toString('utf8'))) {
    const denied = deniedBy(`/${path}`, { ashaHome: props.ashaHome });
    if (denied !== undefined)
      throw new CopyInRefused(`the branch holds ${path}, on the credential deny list (${denied}), in commit ${commit}`);
  }
}

/** A cat-file --batch stream, read object by object: each `<sha> <type> <size>\n<content>\n`, its content scanned. */
class BatchReader {
  private buffered = Buffer.alloc(0);
  private object: { sha: string; type: string; left: number; scan: SecretScan } | undefined;
  hit: { readonly sha: string; readonly type: string } | undefined;

  constructor(private readonly scanner: () => SecretScan) {}

  push(chunk: Buffer): 'more' | 'stop' {
    this.buffered = Buffer.concat([this.buffered, chunk]);
    for (;;) {
      if (this.object === undefined) {
        const end = this.buffered.indexOf(0x0a);
        if (end < 0) return 'more';
        const [sha = '', type = '', size = '0'] = this.buffered.subarray(0, end).toString('utf8').split(' ');
        this.buffered = this.buffered.subarray(end + 1);
        // Content, then its newline.
        this.object = { sha, type, left: Number(size) + 1, scan: this.scanner() };
      }
      const take = Math.min(this.object.left, this.buffered.length);
      if (take === 0) return 'more';
      const content = this.buffered.subarray(0, Math.min(take, this.object.left - 1));
      if (this.object.type !== 'tree' && content.length > 0) this.object.scan.push(content);
      this.object.left -= take;
      this.buffered = this.buffered.subarray(take);
      if (this.object.left > 0) return 'more';
      if (this.object.scan.found) {
        this.hit = { sha: this.object.sha, type: this.object.type };
        return 'stop';
      }
      this.object = undefined;
    }
  }
}

/** The sha list cat-file reads, as one chunk. */
async function* shaList(shas: readonly string[]): AsyncIterable<Uint8Array> {
  await Promise.resolve();
  yield Buffer.from(shas.map((s) => `${s}\n`).join(''), 'utf8');
}

/** Check: no object reachable from the branch holds a stored secret value. */
async function checkSecrets(props: CopyInProps, folder: string, branch: string): Promise<void> {
  if (props.secrets.length === 0) return;
  const listed = await step(props, folder, 'list the objects of the branch', [
    'rev-list',
    '--objects',
    `refs/heads/${branch}`,
  ]);
  const objects = listed
    .toString('utf8')
    .split('\n')
    .filter((l) => l !== '')
    .map((line) => {
      const space = line.indexOf(' ');
      return space < 0 ? { sha: line, path: '' } : { sha: line.slice(0, space), path: line.slice(space + 1) };
    });
  const reader = new BatchReader(() => props.scanner(props.secrets));
  await step(props, folder, 'read the objects of the branch', ['cat-file', '--batch'], {
    stdin: shaList(objects.map((o) => o.sha)),
    onStdout: (chunk) => Promise.resolve(reader.push(chunk)),
  });
  const { hit } = reader;
  if (hit === undefined) return;
  if (hit.type === 'commit' || hit.type === 'tag')
    throw new CopyInRefused(`the ${hit.type} ${hit.sha}'s message holds a stored secret value`);
  const path = objects.find((o) => o.sha === hit.sha)?.path ?? '';
  const found = await step(props, folder, 'find the commit that holds an object', [
    'log',
    '--format=%H',
    '-m',
    '-1',
    '--diff-filter=AMT',
    `--find-object=${hit.sha}`,
    `refs/heads/${branch}`,
  ]);
  throw new CopyInRefused(
    `the object ${hit.sha} (${path}) holds a stored secret value, in commit ${found.toString('utf8').trim()}`,
  );
}

/** The bundle made, at most the limit, in the task's folder. */
async function makeBundle(props: CopyInProps, folder: string, branch: string, dir: string): Promise<number> {
  const bundle = join(dir, BASE_BUNDLE);
  await step(props, folder, 'bundle the branch', ['bundle', 'create', '-q', bundle, `refs/heads/${branch}`]);
  const { size } = await stat(bundle);
  const limit = props.bundleMaxBytes ?? BUNDLE_MAX_BYTES;
  if (size > limit)
    throw new CopyInRefused(`the bundle is larger than 1 GiB (${String(size)} bytes, the limit ${String(limit)})`);
  return size;
}

/** The copy into the container, within COPY_BOUND_MS on the injected clock. */
async function copyIn(props: CopyInProps, dir: string): Promise<void> {
  if (props.stop.aborted) throw new Abandoned('copy the bundle into the container');
  const start = props.now();
  try {
    await props.copier.copyBundleIn(join(dir, BASE_BUNDLE), { timeoutMs: COPY_BOUND_MS, signal: props.deadline });
  } catch (error) {
    if (props.deadline.aborted) throw new CopyInRefused(PAST_BOUND);
    throw new CopyInRefused(
      'the copy into the container failed',
      error instanceof Error ? error.message : String(error),
    );
  }
  if (props.now() - start > COPY_BOUND_MS)
    throw new CopyInRefused(
      `the copy into the container ran past its bound (${COPY_BOUND_MS.toLocaleString('en-US')} ms)`,
    );
}

/** The copy-in route's work (R12): the answer, and the task the copy-out takes, when it succeeded. */
export async function copyInRepository(props: CopyInProps): Promise<CopyInAnswer | RepoRefusal> {
  const here = where(props.owner, props.delivery);
  const twice = props.tasks.beginCopyIn(props.delivery);
  if (twice !== undefined) return { ok: false, reason: twice, detail: '' };
  let dir: string | undefined;
  try {
    if (props.stop.aborted) throw new Abandoned('preflight');
    const checked = await props.preflight();
    if (!checked.ok) {
      props.tasks.endCopyIn(props.delivery, undefined);
      return { ok: false, reason: checked.reason, detail: checked.detail };
    }
    dir = await taskFolder(props);
    const bytes = await makeBundle(props, checked.folder, checked.branch, dir);
    await checkPaths(props, checked.folder, checked.branch);
    await checkSecrets(props, checked.folder, checked.branch);
    await copyIn(props, dir);
    const task: RepoTask = {
      owner: props.owner,
      delivery: props.delivery,
      folder: checked.folder,
      branch: checked.branch,
      base: checked.base,
      dir,
    };
    props.tasks.endCopyIn(props.delivery, task);
    props.logger.info('repo.copied_in', { ...here, base: checked.base, branch: checked.branch, bytes });
    return { ok: true, base: checked.base, branch: checked.branch };
  } catch (error) {
    props.tasks.endCopyIn(props.delivery, undefined);
    if (error instanceof Abandoned) {
      if (dir === undefined)
        props.logger.warn('repo.abandoned', {
          ...here,
          step: error.step,
          reason: stopReason(props.stop),
          deleted: [],
          kept: [],
        });
      else
        await abandonCopyIn(
          { owner: props.owner, delivery: props.delivery, dir },
          error.step,
          stopReason(props.stop),
          props.logger,
        );
      return { ok: false, reason: `the copy-in was abandoned: ${stopReason(props.stop)}`, detail: '' };
    }
    if (dir !== undefined) await removeBase(dir);
    if (error instanceof CopyInRefused) {
      props.logger.warn('repo.copy_in_refused', { ...here, reason: error.reason, detail: error.detail });
      return { ok: false, reason: error.reason, detail: error.detail };
    }
    throw error;
  }
}
