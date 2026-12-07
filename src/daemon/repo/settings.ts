// The folder setting (docs/plans/archive/coding-agent.md R10): the one git repository a folder member works on, set on the
// machine with `asha --set-folder recipe=<id>|team=<id> path=<path>`, never in the prompt, and stored in
// ASHA_HOME/folders.json, mode 0600. A path is refused, naming the rule, unless its real path lies inside the user's
// home folder (or is a test folder `asha-coding-test-*` directly inside the real os.tmpdir()) and is none of the places
// R10 lists; a path that is not the top of a git work tree is a security violation (R11's checks 1 and 2a). The same
// checks run at each launch, with R11 in full, and one launch at a time holds a folder. Every writer of folders.json
// holds `folders.json.lock` around its read-modify-write, bounded, and re-checks the overlaps inside it; every overlap
// compares real paths, resolved at the check on both sides.

import { lstat, mkdir, readFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

import { hasErrno } from '../../shared/errno.js';
import type { Logger } from '../log.js';
import { rootRefusal } from '../modules/paths.js';
import { writePrivateFile } from '../private-file/index.js';
import { LockHeld, acquirePidLock } from '../process/index.js';
import type { RepoWhere } from './git.js';
import type { PreflightRefusal } from './preflight.js';

/** The file R10 stores the settings in, under ASHA_HOME. */
const FOLDERS_FILE = 'folders.json';
/** The lock every writer of folders.json holds around its read-modify-write, under ASHA_HOME. */
const FOLDERS_LOCK = 'folders.json.lock';
/** How often a writer looks at the lock again while another live writer holds it. */
const LOCK_POLL_MS = 25;
/** How long a writer waits for the lock before it is refused: a holder's read and write take milliseconds. */
export const FOLDERS_LOCK_WAIT_MS = 10_000;
/** The name a test folder directly inside the real os.tmpdir() begins with (R17, R18). */
const TEST_FOLDER_PREFIX = 'asha-coding-test-';

/**
 * folders.json: each recipe's and team's folder, by its real path; and, when the file has the key, each team's data
 * folder (model-training-team R21's `asha --set-data-folder`), which this reader keeps unchanged on every write and
 * which no coding folder may overlap (R10; coding-agent Answered 14, the owner's answer to
 * `model-training-data-folder-overlap`).
 */
export interface Folders {
  readonly recipes: Readonly<Record<string, string>>;
  readonly teams: Readonly<Record<string, string>>;
  readonly dataFolders?: Readonly<Record<string, string>>;
}

/**
 * What may have a folder, as the definitions describe it: a recipe, whether its image's image.json says
 * `"folder": true` and whether its model, or every rung of its ladder, is a catalogue chat model served locally; or a
 * team, with the members whose images say `"folder": true`.
 */
export type FolderTarget =
  | { readonly kind: 'recipe'; readonly id: string; readonly folderImage: boolean; readonly localChatModels: boolean }
  | { readonly kind: 'team'; readonly id: string; readonly folderMembers: readonly string[] };

/** A folder asha's definitions live in, which no folder may be, contain or lie inside: a recipe's or a team's root. */
interface DefinitionRoot {
  readonly name: string;
  readonly path: string;
}

/** Where the checks look: the user's home, ASHA_HOME, the folder asha runs from, the real os.tmpdir(), the roots. */
export interface FolderPlaces {
  readonly home: string;
  readonly ashaHome: string;
  readonly ashaRoot: string;
  readonly tmpdir: string;
  readonly definitionRoots: readonly DefinitionRoot[];
}

const EMPTY: Folders = { recipes: {}, teams: {} };

/** What a writer of folders.json takes its lock with: its pid, the liveness probe, the logger, and its bound. */
export interface FoldersLock {
  readonly pid: number;
  readonly isAlive: (pid: number) => boolean;
  readonly logger: Logger;
  /** How long to wait for another writer to let go: FOLDERS_LOCK_WAIT_MS, or a test's. */
  readonly waitMs: number;
  /** The clock the wait is measured by, and the pause between tries (the CLI's own; a test's fake). */
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
}

/** Another live writer held folders.json's lock for the whole wait: the lock, its holder and the wait, named. */
export class FoldersLocked extends Error {
  constructor(
    readonly file: string,
    readonly holderPid: number,
    readonly waitedMs: number,
  ) {
    super(`${file} is held by live process ${String(holderPid)}; waited ${String(waitedMs)} ms for it`);
    this.name = 'FoldersLocked';
  }
}

/**
 * A stored folder whose real path cannot be read now (EACCES, ELOOP and the like): named, so the CLI prints it as one
 * line (the evening review's R1-RELIABILITY-004).
 */
export class StoredFolderUnreadable extends Error {
  constructor(
    readonly path: string,
    cause: unknown,
  ) {
    super(`the stored folder ${path} cannot be resolved: ${(cause as Error).message}`, { cause });
    this.name = 'StoredFolderUnreadable';
  }
}

/** The key a target is stored under, and its name in a refusal (`recipe coding`). */
function slot(target: { readonly kind: 'recipe' | 'team'; readonly id: string }): 'recipes' | 'teams' {
  return target.kind === 'recipe' ? 'recipes' : 'teams';
}

function named(target: { readonly kind: 'recipe' | 'team'; readonly id: string }): string {
  return `${target.kind} ${target.id}`;
}

/** Whether `a` is `b` or lies inside it. */
function within(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`);
}

/** Whether either of two paths lies inside the other, or they are one. */
function overlapping(path: string, other: string): boolean {
  return within(path, other) || within(other, path);
}

/** Whether `value` is an object of string values. */
function stringRecord(value: unknown): value is Record<string, string> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every((v) => typeof v === 'string')
  );
}

/** folders.json is not JSON, or not exactly R10's shape: the file named, with what is wrong. */
export class FoldersFileInvalid extends Error {
  constructor(file: string, problem: string) {
    super(`${file} ${problem}`);
    this.name = 'FoldersFileInvalid';
  }
}

/** `parsed` as R10's shape: exactly `recipes` and `teams`, with `dataFolders` beside them or not, each of paths. */
function foldersOf(parsed: unknown): Folders | undefined {
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
  const { recipes, teams, dataFolders, ...rest } = parsed as Record<string, unknown>;
  if (Object.keys(rest).length > 0 || !stringRecord(recipes) || !stringRecord(teams)) return undefined;
  if (!('dataFolders' in parsed)) return { recipes, teams };
  return stringRecord(dataFolders) ? { recipes, teams, dataFolders } : undefined;
}

/** folders.json read; none yet is no folder set. A file that is not exactly R10's shape throws FoldersFileInvalid. */
export async function readFolders(ashaHome: string): Promise<Folders> {
  const file = join(ashaHome, FOLDERS_FILE);
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (hasErrno(error, 'ENOENT')) return EMPTY;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new FoldersFileInvalid(file, `is not JSON: ${error.message}`);
  }
  const folders = foldersOf(parsed);
  if (folders === undefined)
    throw new FoldersFileInvalid(file, 'is not {"recipes": {...}, "teams": {...}, "dataFolders"?: {...}} of paths');
  const relative = Object.entries(folders.dataFolders ?? {}).find(([, path]) => !isAbsolute(path));
  if (relative !== undefined)
    throw new FoldersFileInvalid(
      file,
      `has the data folder of team ${relative[0]} as ${JSON.stringify(relative[1])}, not an absolute path`,
    );
  return folders;
}

/**
 * Runs `change` on folders.json as it is under its lock, and writes what it returns: the lock taken, waiting up to
 * `lock.waitMs` for a live holder (FoldersLocked after it), the file re-read inside it, written whole through a
 * temporary renamed over it, then let go.
 */
async function updateFolders<T>(
  ashaHome: string,
  lock: FoldersLock,
  change: (folders: Folders) => Promise<{ readonly write?: Folders; readonly result: T }>,
): Promise<T> {
  const file = join(ashaHome, FOLDERS_LOCK);
  const started = lock.now();
  let release: () => Promise<void>;
  for (;;) {
    try {
      release = await acquirePidLock({ file, pid: lock.pid, isAlive: lock.isAlive, logger: lock.logger });
      break;
    } catch (error) {
      if (!(error instanceof LockHeld)) throw error;
      const waited = lock.now() - started;
      if (waited >= lock.waitMs) throw new FoldersLocked(file, error.holderPid, waited);
      await lock.sleep(LOCK_POLL_MS);
    }
  }
  try {
    const changed = await change(await readFolders(ashaHome));
    if (changed.write !== undefined) await writeFolders(ashaHome, changed.write);
    return changed.result;
  } finally {
    await release();
  }
}

/** Writes folders.json whole, mode 0600, through a temporary renamed over it. */
async function writeFolders(ashaHome: string, folders: Folders): Promise<void> {
  await writePrivateFile(join(ashaHome, FOLDERS_FILE), `${JSON.stringify(folders, null, 2)}\n`);
}

/** Why a target may not have a folder, or undefined. */
function targetRefusal(target: FolderTarget): string | undefined {
  if (target.kind === 'team') {
    const n = target.folderMembers.length;
    return n === 1
      ? undefined
      : `team ${target.id} has ${String(n)} members whose images say "folder": true; exactly one may have its folder`;
  }
  if (!target.folderImage) return `recipe ${target.id}'s image does not say "folder": true, so it may have no folder`;
  if (!target.localChatModels)
    return `recipe ${target.id} names a model that is not a catalogue chat model served locally, so it may have no folder`;
  return undefined;
}

/** Why the path's parent folders are refused: one of them reached through a symbolic link. */
async function linkRefusal(given: string): Promise<string | undefined> {
  const parent = dirname(given);
  const real = await realpath(parent);
  return real === parent ? undefined : `${given} is reached through a symbolic link (${parent} is ${real})`;
}

/** Why a real path is refused for where it lies: R10's places, in its order. */
function placeRefusal(real: string, places: FolderPlaces): string | undefined {
  const { home, ashaHome, ashaRoot, tmpdir } = places;
  const testFolder = dirname(real) === tmpdir && basename(real).startsWith(TEST_FOLDER_PREFIX);
  if (!testFolder && !within(real, home))
    return `${real} is not inside the home folder ${home}, nor a folder ${TEST_FOLDER_PREFIX}* directly inside ${tmpdir}`;
  if (real === home) return `${real} is the home folder itself`;
  const top = real.slice(home.length + 1).split('/')[0] ?? '';
  if (!testFolder && top.startsWith('.'))
    return `${real} lies inside ${join(home, top)}, a folder whose name begins with "."`;
  if (!testFolder && within(real.toLowerCase(), join(home, 'Library').toLowerCase()))
    return `${real} lies inside ~/Library`;
  const root = rootRefusal({ name: 'folder', path: real, mode: 'read-write' }, { home, ashaHome });
  if (root !== undefined) return `${real}: ${root}`;
  if (overlapping(real, ashaRoot)) return `${real} is, contains or lies inside the folder asha runs from (${ashaRoot})`;
  if (overlapping(real, ashaHome)) return `${real} is, contains or lies inside ASHA_HOME (${ashaHome})`;
  return undefined;
}

/**
 * A stored path as it is now on disk: made absolute without a trailing slash, its deepest existing folder resolved
 * to its real path (links followed; on a case-insensitive filesystem, the case it is stored in), and the rest that is
 * not there yet appended as written.
 */
async function realNow(path: string): Promise<string> {
  let head = resolve(path);
  const rest: string[] = [];
  for (;;) {
    try {
      return join(await realpath(head), ...rest);
    } catch (error) {
      // `/` is always there, so the walk ends; a missing folder is looked for in its parent.
      if (!hasErrno(error, 'ENOENT', 'ENOTDIR')) throw new StoredFolderUnreadable(path, error);
      rest.unshift(basename(head));
      head = dirname(head);
    }
  }
}

/** The first stored path, resolved now, that `real` overlaps: its id and the path as stored; or undefined. */
async function overlapIn(
  real: string,
  stored: readonly (readonly [string, string])[],
): Promise<[string, string] | undefined> {
  for (const [id, path] of stored) if (overlapping(real, await realNow(path))) return [id, path];
  return undefined;
}

/** Why a real path is refused as one that is, contains or lies inside a team's data folder (model-training-team R21). */
async function dataFolderRefusal(real: string, folders: Folders): Promise<string | undefined> {
  const data = await overlapIn(real, Object.entries(folders.dataFolders ?? {}));
  return data === undefined
    ? undefined
    : `${real} is, contains or lies inside the data folder of team ${data[0]} (${data[1]})`;
}

/** Why a real path is refused as another target's folder, or any target's root. */
async function otherRefusal(
  real: string,
  target: FolderTarget,
  folders: Folders,
  roots: readonly DefinitionRoot[],
): Promise<string | undefined> {
  for (const kind of ['recipes', 'teams'] as const) {
    const others = Object.entries(folders[kind]).filter(([id]) => !(kind === slot(target) && id === target.id));
    const other = await overlapIn(real, others);
    if (other !== undefined)
      return `${real} is, contains or lies inside the folder of ${kind === 'recipes' ? 'recipe' : 'team'} ${other[0]} (${other[1]})`;
  }
  const root = roots.find((r) => overlapping(real, r.path));
  return (
    (await dataFolderRefusal(real, folders)) ??
    (root === undefined ? undefined : `${real} is, contains or lies inside the root of ${root.name} (${root.path})`)
  );
}

export interface FolderCheckProps {
  readonly target: FolderTarget;
  /** The path as the user gave it, made absolute by the caller. */
  readonly path: string;
  readonly places: FolderPlaces;
  readonly folders: Folders;
  /** R11's checks 1 and 2a on the real path (preflight.ts checkRepositoryTop), which log a refusal themselves. */
  readonly checkTop: (
    folder: string,
  ) => Promise<{ readonly ok: true; readonly folder: string } | Pick<PreflightRefusal, 'ok' | 'reason'>>;
}

/** R10's checks, in order: the target, the path's parents, its place, the others' folders and roots, then git's. */
export async function checkFolder(
  props: FolderCheckProps,
): Promise<{ readonly ok: true; readonly folder: string } | { readonly ok: false; readonly reason: string }> {
  const refused = (reason: string) => ({ ok: false as const, reason });
  const target = targetRefusal(props.target);
  if (target !== undefined) return refused(target);
  const given = resolve(props.path);
  let real: string;
  try {
    const link = await linkRefusal(given);
    if (link !== undefined) return refused(link);
    real = await realpath(given);
  } catch (error) {
    if (hasErrno(error, 'ENOENT', 'ENOTDIR')) return refused(`${given} is not there`);
    throw error;
  }
  const place =
    placeRefusal(real, props.places) ??
    (await otherRefusal(real, props.target, props.folders, props.places.definitionRoots));
  if (place !== undefined) return refused(place);
  const top = await props.checkTop(real);
  return top.ok ? top : refused(top.reason);
}

/** A set's outcome: the real path stored, or the refusal naming its rule. */
type SetResult = { readonly ok: true; readonly folder: string } | { readonly ok: false; readonly reason: string };

/**
 * `asha --set-folder`: R10's checks, git's among them, on the file as read; then, under folders.json's lock, the
 * overlaps checked again on the file as it is now (another writer may have set a folder or a data folder since), and
 * the real path stored beside everything else the file holds.
 */
export async function setFolder(
  props: Omit<FolderCheckProps, 'folders'> & { readonly lock: FoldersLock },
): Promise<SetResult> {
  const checked = await checkFolder({ ...props, folders: await readFolders(props.places.ashaHome) });
  if (!checked.ok) return checked;
  const key = slot(props.target);
  return updateFolders<SetResult>(props.places.ashaHome, props.lock, async (folders) => {
    const again = await otherRefusal(checked.folder, props.target, folders, props.places.definitionRoots);
    if (again !== undefined) return { result: { ok: false as const, reason: again } };
    return { write: { ...folders, [key]: { ...folders[key], [props.target.id]: checked.folder } }, result: checked };
  });
}

/** `asha --unset-folder`: the target's folder removed from folders.json, under its lock; whether it had one. */
export async function unsetFolder(
  ashaHome: string,
  target: { readonly kind: 'recipe' | 'team'; readonly id: string },
  lock: FoldersLock,
): Promise<boolean> {
  const key = slot(target);
  return updateFolders(ashaHome, lock, (folders) => {
    if (!(target.id in folders[key])) return Promise.resolve({ result: false });
    const rest = Object.fromEntries(Object.entries(folders[key]).filter(([id]) => id !== target.id));
    return Promise.resolve({ write: { ...folders, [key]: rest }, result: true });
  });
}

/** Why a real path is refused as one that is, contains or lies inside any coding folder (model-training-team R21). */
async function codingFolderRefusal(real: string, folders: Folders): Promise<string | undefined> {
  for (const kind of ['recipes', 'teams'] as const) {
    const other = await overlapIn(real, Object.entries(folders[kind]));
    if (other !== undefined)
      return `${real} is, contains or lies inside the folder of ${kind === 'recipes' ? 'recipe' : 'team'} ${other[0]} (${other[1]})`;
  }
  return undefined;
}

/**
 * R21's checks on a data folder, at its set and again at each launch: the path's real path, refused when it is not
 * there, by the rules a `roots` folder is (modules/paths.ts rootRefusal), when a link is anywhere in it, and when it
 * is, contains or lies inside any coding folder of `folders`, each naming its rule.
 */
async function checkDataFolder(
  given: string,
  places: Pick<FolderPlaces, 'home' | 'ashaHome'>,
  folders: Folders,
): Promise<{ readonly ok: true; readonly folder: string } | { readonly ok: false; readonly reason: string }> {
  const refused = (reason: string) => ({ ok: false, reason }) as const;
  let real: string;
  try {
    real = await realpath(given);
  } catch (error) {
    if (hasErrno(error, 'ENOENT', 'ENOTDIR')) return refused(`${given} is not there`);
    throw error;
  }
  const root = rootRefusal({ name: 'job', path: real, mode: 'read' }, places);
  if (root !== undefined) return refused(`${real}: ${root}`);
  if (real !== given) return refused(`${given} is reached through a symbolic link (it is ${real})`);
  if (!(await stat(real)).isDirectory()) return refused(`${real} is not a folder`);
  const coding = await codingFolderRefusal(real, folders);
  if (coding !== undefined) return refused(coding);
  return { ok: true, folder: real };
}

/**
 * `asha --set-data-folder team=<id> path=<path>` (model-training-team R21, Answered 31 and 35): the path refused by the
 * rules a `roots` folder is (modules/paths.ts rootRefusal: `/`, the home folder or one holding it, ASHA_HOME or anything
 * in or around it, ~/Library, a deny-listed component), or for a link anywhere in it, or for being, containing or
 * lying inside any coding folder of folders.json, naming it; no git command runs. Then, under folders.json's lock, the
 * overlap checked again on the file as it is now, and the real path stored under `dataFolders` beside everything else
 * the file holds. Which teams take a data folder is the caller's check (the team's `"dataFolder": true`).
 */
export async function setDataFolder(props: {
  readonly team: string;
  /** The path as the user gave it, made absolute by the caller. */
  readonly path: string;
  readonly places: Pick<FolderPlaces, 'home' | 'ashaHome'>;
  readonly lock: FoldersLock;
}): Promise<SetResult> {
  const refused = (reason: string): SetResult => ({ ok: false, reason });
  const { ashaHome } = props.places;
  const checked = await checkDataFolder(resolve(props.path), props.places, await readFolders(ashaHome));
  if (!checked.ok) return refused(checked.reason);
  const real = checked.folder;
  return updateFolders<SetResult>(ashaHome, props.lock, async (folders) => {
    const again = await codingFolderRefusal(real, folders);
    if (again !== undefined) return { result: refused(again) };
    return {
      write: { ...folders, dataFolders: { ...folders.dataFolders, [props.team]: real } },
      result: { ok: true, folder: real },
    };
  });
}

/** `asha --unset-data-folder team=<id>`: the team's data folder removed from folders.json, under its lock; whether it had one. */
export async function unsetDataFolder(ashaHome: string, team: string, lock: FoldersLock): Promise<boolean> {
  return updateFolders(ashaHome, lock, (folders) => {
    const data = folders.dataFolders ?? {};
    if (!(team in data)) return Promise.resolve({ result: false });
    const rest = Object.fromEntries(Object.entries(data).filter(([id]) => id !== team));
    return Promise.resolve({ write: { ...folders, dataFolders: rest }, result: true });
  });
}

export interface DataFolderGateProps {
  readonly ashaHome: string;
  /** The user's home folder, as the roots rules read it. */
  readonly home: string;
  /** The launch lock, its own: one data folder holds one run at a time. */
  readonly locks: FolderLocks;
}

/**
 * A data folder team's launch (model-training-team R21, Answered 34 and 35), before any container starts: its data
 * folder set, the set's checks again on it as folders.json holds it now (the roots rules, a link, an overlap with any
 * coding folder), no other launch holding it, and `run/` made in it for the daemon's own staging (R20). The folder is
 * then held for the launch until its release: a second launch on it is refused naming the first.
 */
export class DataFolderGate {
  constructor(private readonly props: DataFolderGateProps) {}

  async hold(
    team: string,
    launch: string,
  ): Promise<
    | { readonly ok: true; readonly folder: string; readonly release: () => void }
    | { readonly ok: false; readonly reason: string }
  > {
    const folders = await readFolders(this.props.ashaHome);
    const stored = folders.dataFolders?.[team];
    if (stored === undefined)
      return {
        ok: false,
        reason: `team ${team} has no data folder: set one with asha --set-data-folder team=${team} path=<path>`,
      };
    const places = { home: await realpath(this.props.home), ashaHome: await realpath(this.props.ashaHome) };
    const checked = await checkDataFolder(stored, places, folders);
    if (!checked.ok) return checked;
    const held = this.props.locks.hold(checked.folder, launch);
    if (!held.ok) return held;
    const run = join(checked.folder, 'run');
    try {
      await mkdir(run, { recursive: true });
      if (!(await lstat(run)).isDirectory()) {
        held.release();
        return { ok: false, reason: `${run} is not a folder (a link?): the daemon stages into the data folder alone` };
      }
    } catch (error) {
      held.release();
      throw error;
    }
    return { ok: true, folder: checked.folder, release: held.release };
  }
}

/** The launch's folder (R10): the target's stored path, or the refusal naming `--set-folder`. */
export function launchFolder(
  folders: Folders,
  target: { readonly kind: 'recipe' | 'team'; readonly id: string },
): { readonly ok: true; readonly folder: string } | { readonly ok: false; readonly reason: string } {
  const folder = folders[slot(target)][target.id];
  if (folder !== undefined) return { ok: true, folder };
  return {
    ok: false,
    reason: `${named(target)} has no folder: set one with asha --set-folder ${target.kind}=${target.id} path=<path>`,
  };
}

/** R10's refusal of a second launch, naming the first. */
function heldBy(folder: string, holder: string): string {
  return `the folder ${folder} is held by the launch ${holder}`;
}

/** The launch lock (R10): while a launch holds a folder, a second launch naming it is refused naming the first. */
export class FolderLocks {
  private readonly held = new Map<string, string>();

  /** Holds `folder` for `launch`; the release, or the refusal naming the launch that holds it. */
  hold(
    folder: string,
    launch: string,
  ): { readonly ok: true; readonly release: () => void } | { readonly ok: false; readonly reason: string } {
    const holder = this.held.get(folder);
    if (holder !== undefined) return { ok: false, reason: heldBy(folder, holder) };
    this.held.set(folder, launch);
    return {
      ok: true,
      release: () => {
        if (this.held.get(folder) === launch) this.held.delete(folder);
      },
    };
  }
  /** The launch that holds `folder`, or undefined. */
  holder(folder: string): string | undefined {
    return this.held.get(folder);
  }
}

/** What a launch's folder refusal reads, or its folder: a target's own, from folders.json. */
type LaunchFolderResult =
  { readonly ok: true; readonly folder: string } | { readonly ok: false; readonly reason: string };

export interface FolderGateProps {
  readonly ashaHome: string;
  readonly locks: FolderLocks;
  /** What R10 asks of a recipe or team, read from the definitions as they are at this launch (folder-target.ts). */
  readonly target: (owner: { readonly kind: 'recipe' | 'team'; readonly id: string }) => Promise<FolderTarget>;
  /** Where R10's checks look, as at the set (folder-target.ts folderPlaces). */
  readonly places: () => Promise<FolderPlaces>;
  /** R11 in full on a folder (preflight.ts preflight), which logs its own refusal. */
  readonly preflight: (
    folder: string,
    where: RepoWhere,
  ) => Promise<{ readonly ok: true } | Pick<PreflightRefusal, 'ok' | 'reason'>>;
  /** Settles once no repository route's work on the folder is in hand (routes.ts RepoRoutes.settled); never rejects. */
  readonly settled: (folder: string) => Promise<void>;
}

/**
 * A folder member's launch (R10, R11): before any container starts, its folder set, R10's checks on it as at the set
 * (so a recipe changed since its folder was set is refused by R10's rule), R11 in full on it, and no other launch
 * holding it (`check`); then, as the agent starts, the folder held until it is gone and no copy-out of it is still
 * writing (`hold`), refused again if another launch took it since.
 */
export class FolderGate {
  constructor(private readonly props: FolderGateProps) {}

  /** The launch's check before any container starts: the folder, or the first refusal, naming its rule. */
  async check(target: { readonly kind: 'recipe' | 'team'; readonly id: string }): Promise<LaunchFolderResult> {
    const folders = await readFolders(this.props.ashaHome);
    const found = launchFolder(folders, target);
    if (!found.ok) return found;
    const where: RepoWhere = target.kind === 'recipe' ? { recipe: target.id } : { team: target.id };
    const checked = await checkFolder({
      target: await this.props.target(target),
      path: found.folder,
      places: await this.props.places(),
      folders,
      checkTop: async (folder) => {
        const r11 = await this.props.preflight(folder, where);
        return r11.ok ? { ok: true, folder } : r11;
      },
    });
    if (!checked.ok) return checked;
    const holder = this.props.locks.holder(found.folder);
    if (holder !== undefined) return { ok: false, reason: heldBy(found.folder, holder) };
    return found;
  }

  /**
   * The folder held for `launch` as its agent starts, with its release; or the refusal naming the launch that holds
   * it. The release gives the folder back once the repository routes' work on it has settled.
   */
  async hold(
    target: { readonly kind: 'recipe' | 'team'; readonly id: string },
    launch: string,
  ): Promise<
    | { readonly ok: true; readonly folder: string; readonly release: () => void }
    | { readonly ok: false; readonly reason: string }
  > {
    const found = launchFolder(await readFolders(this.props.ashaHome), target);
    if (!found.ok) return found;
    const held = this.props.locks.hold(found.folder, launch);
    if (!held.ok) return held;
    const release = (): void => {
      void this.props.settled(found.folder).then(held.release);
    };
    return { ok: true, folder: found.folder, release };
  }
}
