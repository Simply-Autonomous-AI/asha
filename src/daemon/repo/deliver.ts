// The copy-out route's work end to end (docs/plans/archive/coding-agent.md R20, R24, R25's daemon half): the result taken and
// checked (copy-out.ts), the acceptance decided, then the fast-forward of the user's branch or the result kept outside
// the repository, with its reason and the next step the user runs. asha creates, moves or deletes no ref in the user's
// repository but the user's own branch, and only when the result is accepted, nothing is flagged, HEAD is still the
// base on its branch, R11's checks 8 and 4 still pass (in that order) and no path the tip adds exists in the folder.
// A fetch or merge that has begun is never stopped; work that has not reached the fetch is abandoned at its next step.
// The 20 newest tasks' folders per recipe or team are kept.

import { lstat, readdir, readFile, rm, rmdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { isAcceptedResult } from '../../shared/coding-team-result.js';
import { RECORD_LAYOUT } from '../../shared/coding-team-record.js';
import { hasErrno } from '../../shared/errno.js';
import { byCodeUnit } from '../../shared/order.js';
import {
  BUNDLE_MAX_BYTES,
  type CopyOutAnswer,
  type CopyOutRequest,
  type FlaggedPath,
  type OpencodeEnd,
  type Outcome,
  type RepoRefusal,
  type TeamCopyOutRequest,
} from '../../shared/repo.js';
import type { Logger } from '../log.js';
import { BASE_BUNDLE, RESULT_BUNDLE, where, type RepoTask, type RepoTasks } from './copy-in.js';
import { checkResult, CopyOutRefused, takeResult, type CheckedResult } from './copy-out.js';
import { GitTimedOut, type HostGit } from './git.js';
import { recheckSettingsAndClean } from './preflight.js';
import { pruneRecords, RecordRefused, takeRecord } from './record.js';
import { changedPaths, manifestDigests, profileFlags, refuseInstalledFiles, teamFlagged } from './team.js';

/** How many tasks' folders are kept per recipe or team (R24). */
export const RESULTS_KEPT = 20;
/** R24's reasons, in its words, for the cases its table names by a fixed phrase. */
const FLAGGED = 'a flagged path';
const MOVED_ON = 'the branch has moved on since the task began';
const OTHER_BRANCH = 'another branch is checked out';
const FF_FAILED = 'the fast-forward failed';
const FF_INTERRUPTED = 'the fast-forward was interrupted';
const PAST_BOUND = 'the copy-out ran past its bound';

/** Check 4's words before the paths it names. */
const DIRTY = 'the folder has changed or untracked files: ';

/** R25: why a task's result is not accepted, from how opencode ended, or undefined when it is. */
export function notAccepted(opencode: OpencodeEnd): string | undefined {
  if (opencode.pastBound) return 'not accepted: opencode ran past its bound';
  if (opencode.exit === 0) return undefined;
  return `not accepted: opencode exited ${opencode.exit === null ? String(opencode.signal) : String(opencode.exit)}`;
}

/** A team's result that is no `not accepted:` line and none of R17's accepted forms (coding-team R5), in the builder's words. */
export const NOT_A_RESULT = "not accepted: the result is none of R17's accepted lines";

/**
 * Coding-team R5: why a team's result is not accepted, or undefined when it is exactly one of R17's three accepted
 * forms. A `not accepted:` line is its own reason; any other text is NOT_A_RESULT.
 */
function teamNotAccepted(result: string): string | undefined {
  if (isAcceptedResult(result)) return undefined;
  return result.startsWith('not accepted: ') ? result : NOT_A_RESULT;
}

/** R24's table: the next step for a kept result, which the user runs and asha never does. */
function nextStep(reason: string, bundle: string, branch: string): string {
  const pull = `git pull --ff-only ${bundle} ${branch}`;
  if (reason === MOVED_ON) return `git pull --no-rebase ${bundle} ${branch}, which merges`;
  if (reason === OTHER_BRANCH) return `git switch ${branch}, then ${pull}`;
  if (reason.startsWith(FF_INTERRUPTED))
    return `git status, then git stash push --include-untracked to set the partly written files aside, losing nothing; then ${pull}`;
  const files = /^(?:changed or untracked files in the folder|a file where the task adds one): (.*)$/.exec(reason);
  if (files !== null) return `commit or move away ${String(files[1])} first; then ${pull}`;
  const setting = /^a setting R11's check 8 refuses was added meanwhile: (.*)$/.exec(reason);
  if (setting !== null) return `remove the setting ${String(setting[1])} first; then ${pull}`;
  return pull;
}

export interface CopyOutProps {
  readonly git: HostGit;
  readonly tasks: RepoTasks;
  readonly delivery: string;
  /** A single agent's body, or a workspace team's (coding-team R5), whose task's folder is its run's. */
  readonly request: CopyOutRequest | TeamCopyOutRequest;
  /** The result's tar stream, out of the agent's container through the runtime's copyOut. */
  readonly archive: () => AsyncIterable<Uint8Array>;
  /** A team's record's tar stream, out of the director's container at RECORD_ARCHIVE (coding-team R21); a team's only. */
  readonly record?: () => AsyncIterable<Uint8Array>;
  /** A folder under ASHA_HOME for the temporary repository. */
  readonly tempRoot: string;
  /** The user's global ignore file's lookup, for R24's re-check of check 4. */
  readonly lookupExcludes: () => Promise<string | undefined>;
  readonly logger: Logger;
  /** Aborted when the agent stops or the daemon stops: work before the fetch is abandoned at its next step. */
  readonly stop: AbortSignal;
  /** Aborted at COPY_OUT_BOUND_MS from the route's start. */
  readonly deadline: AbortSignal;
  readonly bundleMaxBytes?: number;
  readonly fetchedMaxBytes?: number;
}

/** The stop, at a step before the fetch. */
class Abandoned extends Error {
  constructor(readonly step: string) {
    super(`abandoned at ${step}`);
    this.name = 'Abandoned';
  }
}

/** The stop's check at a step before the fetch. */
function abandonIfStopped(props: CopyOutProps, step: string): void {
  if (props.stop.aborted) throw new Abandoned(step);
}

/** The reason of an abort, in words. */
function reasonOf(signal: AbortSignal): string {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason.message : String(reason);
}

/** Whether a path exists in the folder, not following a final link; a file where a folder must be counts. */
async function occupied(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (hasErrno(error, 'ENOENT')) return false;
    if (hasErrno(error, 'ENOTDIR')) return true;
    throw error;
  }
}

/** One git call on the user's folder (R24's re-checks, fetch and merge). */
async function inFolder(git: HostGit, task: RepoTask, args: readonly string[], fileProtocol = false) {
  const result = await git.run(task.folder, { args, fileProtocol });
  return { code: result.code, out: result.stdout.toString('utf8').trim(), stderr: result.stderr.trim() };
}

/** R24's re-checks before the fetch, in order; the first reason that keeps the result, or undefined. */
async function recheck(props: CopyOutProps, task: RepoTask, checked: CheckedResult): Promise<string | undefined> {
  const step = (name: string): void => {
    if (props.stop.aborted) throw new Abandoned(name);
    if (props.deadline.aborted) throw new CopyOutRefused(PAST_BOUND);
  };
  step('the re-check of HEAD');
  const head = await inFolder(props.git, task, ['rev-parse', '--symbolic-full-name', 'HEAD']);
  if (head.out !== `refs/heads/${task.branch}`) return OTHER_BRANCH;
  const tip = await inFolder(props.git, task, ['rev-parse', 'HEAD']);
  if (tip.out !== task.base) return MOVED_ON;
  step('the re-check of checks 8 and 4');
  const again = await recheckSettingsAndClean({
    git: props.git,
    folder: task.folder,
    lookupExcludes: props.lookupExcludes,
    logger: props.logger,
    where: where(task.owner, task.delivery),
  });
  if (!again.ok && again.check === '8') {
    const key = /^the repository's setting (\S+) may run a program/.exec(again.reason)?.[1] ?? again.reason;
    return `a setting R11's check 8 refuses was added meanwhile: ${key}`;
  }
  // "the folder has changed or untracked files: a.txt, b.txt" gives "a.txt, b.txt"; any other check 4 reason is whole.
  if (!again.ok) return `changed or untracked files in the folder: ${again.reason.replace(DIRTY, '')}`;
  step('the re-check of the added paths');
  const there: string[] = [];
  for (const path of checked.added) if (await occupied(join(task.folder, path))) there.push(path);
  if (there.length > 0) return `a file where the task adds one: ${there.join(', ')}`;
  step('the fetch');
  return undefined;
}

/** The fetch of the tip's objects and the fast-forward (R24): undefined when the branch moved to the tip, else why not. */
async function fastForward(props: CopyOutProps, task: RepoTask, checked: CheckedResult): Promise<string | undefined> {
  try {
    const fetched = await inFolder(
      props.git,
      task,
      ['fetch', '-q', '--no-tags', '--no-write-fetch-head', checked.temp, `refs/heads/${task.branch}`],
      true,
    );
    if (fetched.code !== 0) return FF_FAILED;
    const merged = await inFolder(props.git, task, ['merge', '-q', '--ff-only', '--no-overwrite-ignore', checked.tip]);
    if (merged.code !== 0) return FF_FAILED;
  } catch (error) {
    if (!(error instanceof GitTimedOut)) throw error;
    const lock = join(task.folder, '.git', 'index.lock');
    return (await occupied(lock)) ? `${FF_INTERRUPTED} (git left ${lock}, which asha does not remove)` : FF_INTERRUPTED;
  }
  const now = await inFolder(props.git, task, ['rev-parse', 'HEAD']);
  return now.out === checked.tip ? undefined : FF_FAILED;
}

/** Removes a file if it is there; whether it was. */
async function remove(path: string): Promise<boolean> {
  const had = await stat(path).then(
    () => true,
    (error: unknown) => {
      if (hasErrno(error, 'ENOENT')) return false;
      throw error;
    },
  );
  await rm(path, { force: true });
  return had;
}

/** The task's folder removed when nothing is left in it. */
async function removeIfEmpty(dir: string): Promise<void> {
  await rmdir(dir).catch((error: unknown) => {
    if (!hasErrno(error, 'ENOTEMPTY', 'ENOENT')) throw error;
  });
}

/**
 * The 20 newest tasks' folders per recipe or team are kept (R24): every finished folder (no base.bundle) of the owner
 * past the 20 newest, by modification time and then name, is removed. A folder with a base.bundle is a running task's
 * only while this daemon's book of tasks has its delivery in flight (`inFlight`): one it does not is a dead task's, left
 * by a daemon killed between its copy-in and its copy-out, and is removed whole. A running task's folder is never
 * touched.
 */
export async function pruneResults(
  ownerDir: string,
  inFlight: (delivery: string) => boolean,
  kept = RESULTS_KEPT,
): Promise<readonly string[]> {
  const names = await readdir(ownerDir);
  const finished: { name: string; mtime: number }[] = [];
  const dead: string[] = [];
  for (const name of names) {
    const dir = join(ownerDir, name);
    const info = await lstat(dir);
    if (!info.isDirectory()) continue;
    if (await occupied(join(dir, BASE_BUNDLE))) {
      if (!inFlight(name)) dead.push(dir);
      continue;
    }
    finished.push({ name, mtime: info.mtimeMs });
  }
  finished.sort((a, b) => b.mtime - a.mtime || byCodeUnit(b.name, a.name));
  const removed = [...dead.toSorted(byCodeUnit), ...finished.slice(kept).map((f) => join(ownerDir, f.name))];
  for (const dir of removed) await rm(dir, { recursive: true, force: true });
  return removed;
}

/** A kept result (R24): logged, base.bundle deleted, older folders pruned, the answer with its next step. */
async function keep(
  props: CopyOutProps,
  task: RepoTask,
  reason: string,
  flagged: readonly FlaggedPath[],
): Promise<CopyOutAnswer> {
  const bundle = join(task.dir, RESULT_BUNDLE);
  await remove(join(task.dir, BASE_BUNDLE));
  props.logger.info('repo.kept_in_record', { ...where(task.owner, task.delivery), reason, bundle });
  // A team's runs are kept by R21's rule, at the copy-out's end (copyOutRepository); a single agent's by R24's here.
  if (task.owner.run === undefined)
    await pruneResults(join(task.dir, '..'), (delivery) => props.tasks.inFlight(delivery));
  const outcome: Outcome = { kind: 'kept', reason, bundle, nextStep: nextStep(reason, bundle, task.branch), flagged };
  return answered(task, outcome);
}

/** The answer of an outcome: a team's carries its record's folder (coding-team R21). */
function answered(task: RepoTask, outcome: Outcome): CopyOutAnswer {
  return task.owner.run === undefined ? { ok: true, outcome } : { ok: true, outcome, record: join(task.dir, 'record') };
}

/** A record file the director may not have written (a run that ended before its profile or install): null when absent. */
async function recordJson(dir: string, name: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(join(dir, name), 'utf8');
  } catch (error) {
    if (hasErrno(error, 'ENOENT')) return null;
    throw error;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new CopyOutRefused(`the record's ${name} is not JSON`);
  }
}

/** What a team's copy-out reads of its record (coding-team R5, R6), the record taken first; undefined for a single agent. */
interface TeamRecord {
  readonly request: TeamCopyOutRequest;
  /** The record's folder on the host, `<run>/record/`, which every answer after it names (R21). */
  readonly dir: string;
  /** The install manifest's file digests (R5), none when the record holds no manifest. */
  readonly manifest: ReadonlySet<string>;
  /** The profile's flagged files with their reasons (R6), none when the record holds no profile. */
  readonly profile: ReadonlyMap<string, string>;
}

/** A refusal of a team's copy-out (coding-team R5): R20's words, naming the record's folder once it was kept (R21). */
function teamRefusal(reason: string, detail: string, record: string | undefined): RepoRefusal {
  const refusal = { ok: false, reason: `not accepted: copy-out refused: ${reason}`, detail } as const;
  return record === undefined ? refusal : { ...refusal, record };
}

/**
 * A team's record, taken first into its run's folder (coding-team R5, R21), its manifest and profile then read as
 * hostile (R5, R6); undefined for a single agent. A refusal of the record keeps nothing and names no folder; a refusal
 * of its manifest or profile names the record's folder, which stays for the user to read.
 */
async function recordOf(props: CopyOutProps, task: RepoTask): Promise<TeamRecord | RepoRefusal | undefined> {
  const { request } = props;
  if (!('result' in request)) return undefined;
  if (props.record === undefined) throw new Error("a team's copy-out with no record stream: the route must give one");
  abandonIfStopped(props, 'the copy of the record');
  // A team's body is parsed only for a workspace team's run (routes.ts copyOut), so its run is always named.
  const run = task.owner.run;
  if (run === undefined) throw new Error("a team's copy-out names no run: the route must give one");
  let dir: string;
  try {
    dir = await takeRecord({
      archive: props.record(),
      runDir: task.dir,
      logger: props.logger,
      team: task.owner.id,
      run,
      delivery: task.delivery,
    });
  } catch (error) {
    // takeRecord logged its own refusal; the copy's own failure (docker cp's, or its bound) is logged here.
    if (error instanceof RecordRefused) return teamRefusal(error.reason, error.detail, undefined);
    if (!(error instanceof CopyOutRefused)) throw error;
    props.logger.warn('repo.copy_out_refused', {
      ...where(task.owner, task.delivery),
      reason: error.reason,
      detail: error.detail,
    });
    return teamRefusal(error.reason, error.detail, undefined);
  }
  try {
    const manifest = await recordJson(dir, RECORD_LAYOUT.manifest);
    const profile = await recordJson(dir, RECORD_LAYOUT.profile);
    return {
      request,
      dir,
      manifest: manifest === null ? new Set() : manifestDigests(manifest),
      profile: profile === null ? new Map() : profileFlags(profile),
    };
  } catch (error) {
    if (!(error instanceof CopyOutRefused)) throw error;
    props.logger.warn('repo.copy_out_refused', {
      ...where(task.owner, task.delivery),
      reason: error.reason,
      detail: error.detail,
    });
    return teamRefusal(error.reason, error.detail, dir);
  }
}

/** R20's checks on the taken result, and a team's R5 and R6 (coding-team) in its temporary repository. */
async function checked(props: CopyOutProps, task: RepoTask, team: TeamRecord | undefined): Promise<CheckedResult> {
  abandonIfStopped(props, 'the copy');
  await takeResult(props.archive(), join(task.dir, RESULT_BUNDLE), props.bundleMaxBytes ?? BUNDLE_MAX_BYTES);
  abandonIfStopped(props, 'the checks');
  const result = await checkResult({
    git: props.git,
    task,
    tempRoot: props.tempRoot,
    deadline: props.deadline,
    ...(props.fetchedMaxBytes === undefined ? {} : { fetchedMaxBytes: props.fetchedMaxBytes }),
  });
  if (team === undefined) return result;
  const at = { git: props.git, temp: result.temp, deadline: props.deadline };
  try {
    await refuseInstalledFiles({ ...at, tip: result.tip, added: result.added, manifest: team.manifest });
    const changed = await changedPaths({ ...at, base: task.base, tip: result.tip });
    return { ...result, flagged: teamFlagged(result.flagged, changed, team.profile) };
  } catch (error) {
    await rm(result.temp, { recursive: true, force: true });
    throw error;
  }
}

async function work(props: CopyOutProps, task: RepoTask, temps: string[]): Promise<CopyOutAnswer | RepoRefusal> {
  const here = where(task.owner, task.delivery);
  // A single agent's work reaches its first step at once, as before a team's record was taken (no await between).
  const team = 'result' in props.request ? await recordOf(props, task) : undefined;
  if (team !== undefined && 'ok' in team) return team;
  if (!props.request.bundle) {
    props.logger.info('repo.nothing_to_deliver', here);
    return answered(task, { kind: 'nothing-to-deliver' });
  }
  let result: CheckedResult;
  try {
    result = await checked(props, task, team);
  } catch (error) {
    if (!(error instanceof CopyOutRefused)) throw error;
    await remove(join(task.dir, RESULT_BUNDLE));
    props.logger.warn('repo.copy_out_refused', { ...here, reason: error.reason, detail: error.detail });
    return teamRefusal(error.reason, error.detail, team?.dir);
  }
  temps.push(result.temp);
  const { tip, commits, flagged } = result;
  props.logger.info('repo.copied_out', { ...here, tip, commits, flagged });
  const refusedBy =
    'opencode' in props.request ? notAccepted(props.request.opencode) : teamNotAccepted(props.request.result);
  const refused = refusedBy ?? (flagged.length > 0 ? FLAGGED : undefined);
  if (refused !== undefined) return keep(props, task, refused, flagged);
  let why: string | undefined;
  try {
    why = await recheck(props, task, result);
  } catch (error) {
    if (error instanceof CopyOutRefused) return keep(props, task, PAST_BOUND, flagged);
    throw error;
  }
  if (why !== undefined) return keep(props, task, why, flagged);
  const failed = await fastForward(props, task, result);
  if (failed !== undefined) return keep(props, task, failed, flagged);
  await remove(join(task.dir, RESULT_BUNDLE));
  props.logger.info('repo.fast_forwarded', { ...here, base: task.base, tip });
  return answered(task, { kind: 'fast-forwarded', base: task.base, tip, commits });
}

/**
 * The copy-out route's work (R20, R24, R25): once per delivery, after its copy-in. Its answer is the outcome, or a
 * refusal: not accepted when the copy-out is refused. The temporary repository and base.bundle are gone at its end,
 * and the task's folder too unless a result is kept in it.
 */
export async function copyOutRepository(props: CopyOutProps): Promise<CopyOutAnswer | RepoRefusal> {
  const begun = props.tasks.beginCopyOut(props.delivery);
  if ('refused' in begun) return { ok: false, reason: `not accepted: copy-out refused: ${begun.refused}`, detail: '' };
  const { task } = begun;
  const temps: string[] = [];
  try {
    return await work(props, task, temps);
  } catch (error) {
    if (!(error instanceof Abandoned)) throw error;
    const kept =
      (await occupied(join(task.dir, RESULT_BUNDLE))) && temps.length > 0 ? [join(task.dir, RESULT_BUNDLE)] : [];
    if (kept.length === 0) await remove(join(task.dir, RESULT_BUNDLE));
    const deleted = (await remove(join(task.dir, BASE_BUNDLE))) ? [join(task.dir, BASE_BUNDLE)] : [];
    props.logger.warn('repo.abandoned', {
      ...where(task.owner, task.delivery),
      step: error.step,
      reason: reasonOf(props.stop),
      deleted,
      kept,
    });
    return { ok: false, reason: `the copy-out was abandoned: ${reasonOf(props.stop)}`, detail: '' };
  } finally {
    for (const temp of temps) await rm(temp, { recursive: true, force: true });
    await remove(join(task.dir, BASE_BUNDLE));
    await removeIfEmpty(task.dir);
    props.tasks.end(props.delivery);
    // A team's runs: the 20 newest with no result.bundle kept, every one holding it (coding-team R21).
    if (task.owner.run !== undefined) await pruneRecords(join(task.dir, '..'));
  }
}
