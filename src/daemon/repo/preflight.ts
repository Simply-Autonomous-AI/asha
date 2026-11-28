// The preflight (docs/plans/coding-agent.md R11): before each copy-in, and at each launch before any container starts,
// the host's git, under the invocation shape alone (git.ts), must find the folder a clean, plain, inert repository on a
// branch, or the folder is refused naming the first rule that fails. The checks run in the order 1, 2, 3, 8, 9, 5, 6,
// 7, 4: `status` (check 4) runs the clean filters a repository's `.git/config` defines (the probes' host-git.sh), so
// nothing but `--version`, `rev-parse`, check 8's config read, `ls-files`, `ls-tree`, `check-attr` and `cat-file` runs
// on the folder before check 8 has passed. A folder that is not the top of a git work tree (check 2a) is a security
// violation (R10), logged at error.

import { lstat, readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';

import { hasErrno } from '../../shared/errno.js';
import type { Logger } from '../log.js';
import { CONFIG_READ, GitTimedOut, type HostGit, type RepoWhere } from './git.js';

/** R10's words for a folder that is not the top of a git work tree. */
export const NOT_A_REPOSITORY = 'not a git repository: access denied';
/** The most entries HEAD's tree, and a tip's, may have (R11 check 7, R20). */
export const TREE_MAX_ENTRIES = 10_000;
/** The oldest git that reads GIT_CONFIG_GLOBAL (R11 check 1). */
const LEAST_GIT: readonly [number, number] = [2, 32];
/** env's exit when the program it was asked to start is not on PATH. */
const ENV_NOT_FOUND = 127;
/** Check 8's inert keys (the build notes), case-folded; `<n>` stands for any subsection. */
export const INERT_KEYS: readonly string[] = [
  'core.repositoryformatversion',
  'core.filemode',
  'core.bare',
  'core.logallrefupdates',
  'core.ignorecase',
  'core.precomposeunicode',
  'core.symlinks',
  'core.autocrlf',
  'core.eol',
  'core.safecrlf',
  'core.quotepath',
  'remote.<n>.url',
  'remote.<n>.pushurl',
  'remote.<n>.fetch',
  'remote.<n>.tagopt',
  'remote.<n>.prune',
  'remote.<n>.gh-resolved',
  'branch.<n>.remote',
  'branch.<n>.pushremote',
  'branch.<n>.merge',
  'branch.<n>.rebase',
  'branch.<n>.description',
  'branch.<n>.vscode-merge-base',
  'user.name',
  'user.email',
  'init.defaultbranch',
  'pull.rebase',
  'pull.ff',
  'push.default',
  'push.autosetupremote',
  'fetch.prune',
];
/** Check 8's overridden keys (the build notes), case-folded: the shape's `-c` wins over the repository's value. */
const OVERRIDDEN_KEYS: readonly string[] = [
  'core.hookspath',
  'core.fsmonitor',
  'core.pager',
  'protocol.allow',
  'fetch.fsckobjects',
  'transfer.fsckobjects',
  'merge.verifysignatures',
  'commit.gpgsign',
  'diff.external',
  'gc.auto',
  'maintenance.auto',
];
const ALLOWED_KEYS = new Set([...INERT_KEYS, ...OVERRIDDEN_KEYS]);
/** Check 5's state files, each located with `rev-parse --git-path`, and what each says is in progress. */
const IN_PROGRESS: readonly (readonly [string, string])[] = [
  ['MERGE_HEAD', 'a merge'],
  ['CHERRY_PICK_HEAD', 'a cherry-pick'],
  ['REVERT_HEAD', 'a revert'],
  ['BISECT_LOG', 'a bisect'],
  ['rebase-merge', 'a rebase'],
  ['rebase-apply', 'a rebase'],
  ['sequencer', 'a sequence'],
];
/** Check 9's names: opencode's configuration, at any depth. */
const OPENCODE_FOLDER = '.opencode';
const OPENCODE_FILES = new Set(['opencode.json', 'opencode.jsonc']);

/** A rule that failed: its check (`1`, `2a`, `2b`, … `9`), the reason in the requirement's words, and git's answer. */
export interface PreflightRefusal {
  readonly ok: false;
  readonly check: string;
  readonly reason: string;
  readonly detail: string;
}

/** A folder that passed: its real path, its branch and HEAD's sha (the base), and the global ignore file found. */
interface PreflightPassed {
  readonly ok: true;
  readonly folder: string;
  readonly branch: string;
  readonly base: string;
  readonly excludesFile: string | undefined;
}

export type PreflightResult = PreflightPassed | PreflightRefusal;

export interface PreflightProps {
  readonly git: HostGit;
  /** The folder as it is set (folders.json holds its real path). */
  readonly folder: string;
  /** The user's global ignore file's lookup (git.ts lookupExcludesFile), run once, just before check 4. */
  readonly lookupExcludes: () => Promise<string | undefined>;
  readonly logger: Logger;
  readonly where: RepoWhere;
  /** Aborting it kills the call that runs (a route's whole bound); the abort's reason is thrown. */
  readonly signal?: AbortSignal;
}

/** A refusal, thrown inside the checks and caught once by `preflight`. */
class Refused extends Error {
  constructor(
    readonly check: string,
    readonly reason: string,
    readonly detail = '',
  ) {
    super(reason);
    this.name = 'Refused';
  }
}

/** One check's git call on the folder: a timeout is that check's refusal naming the bound. */
async function gitIn(
  props: PreflightProps,
  folder: string,
  check: string,
  args: readonly string[],
  extra: { readonly excludesFile?: string; readonly stdin?: AsyncIterable<Uint8Array> } = {},
): Promise<{ readonly code: number; readonly out: string; readonly stderr: string }> {
  try {
    const result = await props.git.run(folder, {
      args,
      ...extra,
      ...(props.signal === undefined ? {} : { signal: props.signal }),
    });
    return { code: result.code, out: result.stdout.toString('utf8'), stderr: result.stderr.trim() };
  } catch (error) {
    if (error instanceof GitTimedOut) throw new Refused(check, error.message);
    throw error;
  }
}

/** `out`'s lines without the newline that ends the last. */
function lines(out: string): readonly string[] {
  return out === '' ? [] : out.replace(/\n$/, '').split('\n');
}

/** Whether `path` exists, not following a final link. */
async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (hasErrno(error, 'ENOENT', 'ENOTDIR')) return false;
    throw error;
  }
}

/** Check 1: git 2.32 or newer answers `--version`. */
async function checkVersion(props: PreflightProps, folder: string): Promise<void> {
  const { code, out, stderr } = await gitIn(props, folder, '1', ['--version']);
  if (code === ENV_NOT_FOUND) throw new Refused('1', 'git is not installed on this machine', stderr);
  // "git version 2.50.1 (Apple Git-155)" gives 2 and 50; "git version 2.31.0" gives 2 and 31; "hello" gives nothing.
  const match = /^git version (\d+)\.(\d+)/.exec(out);
  const [major, minor] = [Number(match?.[1] ?? 0), Number(match?.[2] ?? 0)];
  if (code !== 0 || major < LEAST_GIT[0] || (major === LEAST_GIT[0] && minor < LEAST_GIT[1]))
    throw new Refused('1', 'git 2.32 or newer is needed', `${out.trim()}${stderr}`);
}

/** Check 2: the folder is the top of a work tree (2a), not bare, with its own real `.git`, one worktree and no alternates (2b). */
async function checkTop(props: PreflightProps, folder: string): Promise<void> {
  const bare = await gitIn(props, folder, '2a', ['rev-parse', '--is-bare-repository']);
  if (bare.code !== 0) throw new Refused('2a', NOT_A_REPOSITORY, bare.stderr);
  if (bare.out.trim() === 'true') throw new Refused('2b', 'the repository is bare');
  const top = await gitIn(props, folder, '2a', ['rev-parse', '--show-toplevel']);
  if (top.code !== 0 || (await realpath(top.out.trim())) !== folder)
    throw new Refused('2a', NOT_A_REPOSITORY, `${top.out.trim()}${top.stderr}`);
  const dirs = await gitIn(props, folder, '2b', [
    'rev-parse',
    '--path-format=absolute',
    '--git-dir',
    '--git-common-dir',
  ]);
  const gitDir = join(folder, '.git');
  const info = await lstat(gitDir);
  if (dirs.code !== 0 || !info.isDirectory() || lines(dirs.out).some((d) => d !== gitDir))
    throw new Refused(
      '2b',
      'the repository does not keep its git directory as the real folder .git inside it',
      dirs.out,
    );
  const worktrees = await readdir(join(gitDir, 'worktrees')).catch((error: unknown) => {
    if (hasErrno(error, 'ENOENT')) return [];
    throw error;
  });
  if (worktrees.length > 0)
    throw new Refused('2b', `the repository has a second linked worktree (${worktrees.join(', ')})`);
  if (await exists(join(gitDir, 'objects', 'info', 'alternates')))
    throw new Refused('2b', 'the repository borrows objects from another (objects/info/alternates)');
}

/** Check 3: HEAD is a branch that resolves to a commit. Returns the branch and the base. */
async function checkHead(
  props: PreflightProps,
  folder: string,
): Promise<{ readonly branch: string; readonly base: string }> {
  const base = await gitIn(props, folder, '3', ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  if (base.code !== 0) throw new Refused('3', 'HEAD is a branch with no commit yet (unborn)');
  const name = await gitIn(props, folder, '3', ['rev-parse', '--symbolic-full-name', 'HEAD']);
  const ref = name.out.trim();
  if (name.code !== 0 || !ref.startsWith('refs/heads/'))
    throw new Refused('3', 'HEAD is detached, not a branch', `${ref}${name.stderr}`);
  return { branch: ref.slice('refs/heads/'.length), base: base.out.trim() };
}

/** A `.git/config` key's case-folded pattern: `section.name`, or `section.<n>.name` for one with a subsection. */
function keyPattern(key: string): string {
  const first = key.indexOf('.');
  const last = key.lastIndexOf('.');
  const section = key.slice(0, first).toLowerCase();
  const name = key.slice(last + 1).toLowerCase();
  return first === last ? `${section}.${name}` : `${section}.<n>.${name}`;
}

/** Check 8's refusal naming a key. */
function settingRefused(key: string): Refused {
  return new Refused('8', `the repository's setting ${key} may run a program; remove it to give asha this folder`);
}

/** `config --list --null`'s entries: each `key\nvalue`, or `key` alone for a key with no value. */
function configEntries(out: string): readonly (readonly [string, string | undefined])[] {
  return out
    .split('\0')
    .filter((e) => e !== '')
    .map((entry) => {
      const at = entry.indexOf('\n');
      return at < 0 ? [entry, undefined] : [entry.slice(0, at), entry.slice(at + 1)];
    });
}

/**
 * Check 8: `.git/config`, read with no include followed, holds only inert or overridden keys, with
 * core.repositoryformatversion 0 and core.bare false (absent, git reads both so); and `.git/config.worktree` does not
 * exist. R24 re-checks it.
 */
async function checkSettings(props: PreflightProps, folder: string): Promise<void> {
  const { code, out, stderr } = await gitIn(props, folder, '8', CONFIG_READ);
  if (code !== 0) throw new Refused('8', "the repository's .git/config cannot be read", stderr);
  for (const [key, value] of configEntries(out)) {
    if (!ALLOWED_KEYS.has(keyPattern(key))) throw settingRefused(key);
    const folded = key.toLowerCase();
    if (folded === 'core.repositoryformatversion' && value !== '0') throw settingRefused(key);
    if (folded === 'core.bare' && value?.toLowerCase() !== 'false') throw settingRefused(key);
  }
  if (await exists(join(folder, '.git', 'config.worktree'))) throw settingRefused('.git/config.worktree');
}

/** HEAD's tree, every blob and gitlink at any depth: mode and path. */
async function headTree(
  props: PreflightProps,
  folder: string,
): Promise<readonly { readonly mode: string; readonly path: string }[]> {
  const { code, out, stderr } = await gitIn(props, folder, '9', ['ls-tree', '-r', '-z', '--full-tree', 'HEAD']);
  if (code !== 0) throw new Refused('9', "HEAD's tree cannot be listed", stderr);
  return out
    .split('\0')
    .filter((e) => e !== '')
    .map((entry) => {
      const tab = entry.indexOf('\t');
      return { mode: entry.slice(0, entry.indexOf(' ')), path: entry.slice(tab + 1) };
    });
}

/**
 * Check 9: no `.opencode/` folder, `opencode.json` or `opencode.jsonc` at any depth of HEAD's tree. A tracked entry of
 * one of those names is refused whatever its mode: a `.opencode` that is a symbolic link (120000) or a gitlink
 * (160000) is a leaf of the listing, and a clone recreates the link, through which opencode would load the plugins.
 */
function checkOpencode(paths: readonly string[]): void {
  for (const path of paths) {
    const parts = path.split('/');
    if (parts.includes(OPENCODE_FOLDER) || OPENCODE_FILES.has(parts.at(-1) ?? ''))
      throw new Refused('9', `the repository holds opencode configuration (${path}), which would run in the agent`);
  }
}

/** Check 5: no merge, rebase, cherry-pick, revert, bisect or sequence in progress. */
async function checkInProgress(props: PreflightProps, folder: string): Promise<void> {
  const args = ['rev-parse', ...IN_PROGRESS.flatMap(([name]) => ['--git-path', name])];
  const { code, out, stderr } = await gitIn(props, folder, '5', args);
  const paths = lines(out);
  if (code !== 0 || paths.length !== IN_PROGRESS.length)
    throw new Refused('5', "the repository's state files cannot be located", stderr);
  for (const [i, [name, what]] of IN_PROGRESS.entries()) {
    const path = paths[i] ?? '';
    if (await exists(path.startsWith('/') ? path : join(folder, path)))
      throw new Refused('5', `${what} is in progress (${name})`);
  }
}

/** The NUL-terminated list of `paths`, as check-attr's `--stdin -z` reads it. */
async function* nulList(paths: readonly string[]): AsyncIterable<Uint8Array> {
  await Promise.resolve();
  yield Buffer.from(paths.map((p) => `${p}\0`).join(''), 'utf8');
}

/** Check 6: not shallow; no `.gitmodules` in HEAD's tree; no path of it with the attribute `filter=lfs`. */
async function checkShape(props: PreflightProps, folder: string, paths: readonly string[]): Promise<void> {
  const shallow = await gitIn(props, folder, '6', ['rev-parse', '--is-shallow-repository']);
  if (shallow.code !== 0 || shallow.out.trim() !== 'false')
    throw new Refused('6', 'the repository is shallow', `${shallow.out.trim()}${shallow.stderr}`);
  if (paths.includes('.gitmodules')) throw new Refused('6', "HEAD's tree has a .gitmodules");
  if (paths.length === 0) return;
  const attrs = await gitIn(props, folder, '6', ['check-attr', '--cached', '--stdin', '-z', 'filter'], {
    stdin: nulList(paths),
  });
  if (attrs.code !== 0) throw new Refused('6', "the attributes of HEAD's tree cannot be read", attrs.stderr);
  // check-attr -z answers `path NUL attribute NUL value NUL` for each path.
  const fields = attrs.out.split('\0');
  for (let i = 0; i + 2 < fields.length; i += 3) {
    if (fields[i + 2] === 'lfs')
      throw new Refused('6', `HEAD's tree has a filter=lfs attribute (${String(fields[i])})`);
  }
}

/**
 * Check 4: `status`, with the user's global ignore file, prints nothing; no skip-worktree or assume-unchanged entry.
 * R24 re-checks it.
 */
async function checkClean(props: PreflightProps, folder: string, excludesFile: string | undefined): Promise<void> {
  const status = await gitIn(
    props,
    folder,
    '4',
    ['status', '--porcelain=v2', '--untracked-files=all', '-z'],
    excludesFile === undefined ? {} : { excludesFile },
  );
  if (status.code !== 0) throw new Refused('4', 'git status failed in the folder', status.stderr);
  if (status.out !== '') {
    // porcelain v2 -z: each entry's path is its last space-separated field ("1 .M N... 100644 100644 100644 h h a.txt").
    const paths = status.out
      .split('\0')
      .filter((e) => e !== '')
      .map((e) => (e.startsWith('? ') || e.startsWith('! ') ? e.slice(2) : e.split(' ').at(-1)));
    throw new Refused('4', `the folder has changed or untracked files: ${paths.join(', ')}`);
  }
  const listed = await gitIn(props, folder, '4', ['ls-files', '-v', '-z']);
  if (listed.code !== 0) throw new Refused('4', 'git ls-files failed in the folder', listed.stderr);
  for (const entry of listed.out.split('\0').filter((e) => e !== '')) {
    const tag = entry.slice(0, 1);
    const path = entry.slice(2);
    if (tag === 'S' || tag === 's') throw new Refused('4', `the folder has a skip-worktree entry (${path})`);
    if (tag !== tag.toUpperCase()) throw new Refused('4', `the folder has an assume-unchanged entry (${path})`);
  }
}

/** The refusal as data, logged as R16 says: at error, as a security violation, for check 2a; else at warn. */
function refusedResult(props: PreflightProps, refused: Refused): PreflightRefusal {
  const fields = { ...props.where, check: refused.check, rule: refused.reason, detail: refused.detail };
  if (refused.check === '2a')
    props.logger.error('repo.preflight_refused', {
      ...fields,
      violation: 'not-a-repository',
      error: new Error(refused.reason),
    });
  else props.logger.warn('repo.preflight_refused', fields);
  return { ok: false, check: refused.check, reason: refused.reason, detail: refused.detail };
}

/** The folder's real path, or the refusal: a folder that is not there is not a git repository. */
async function realFolder(folder: string): Promise<string> {
  try {
    return await realpath(folder);
  } catch (error) {
    if (hasErrno(error, 'ENOENT', 'ENOTDIR')) throw new Refused('2a', NOT_A_REPOSITORY, `${folder} is not there`);
    throw error;
  }
}

/** Runs `checks` on the folder's real path, turning a refusal into data. */
async function refusing<T>(
  props: PreflightProps,
  checks: (folder: string) => Promise<T>,
): Promise<T | PreflightRefusal> {
  try {
    return await checks(await realFolder(props.folder));
  } catch (error) {
    if (error instanceof Refused) return refusedResult(props, error);
    throw error;
  }
}

/** R10's check at the set: R11's checks 1 and 2a alone. */
export async function checkRepositoryTop(
  props: PreflightProps,
): Promise<{ readonly ok: true; readonly folder: string } | PreflightRefusal> {
  return refusing(props, async (folder) => {
    await checkVersion(props, folder);
    const bare = await gitIn(props, folder, '2a', ['rev-parse', '--is-bare-repository']);
    if (bare.code !== 0) throw new Refused('2a', NOT_A_REPOSITORY, bare.stderr);
    const top = await gitIn(props, folder, '2a', ['rev-parse', '--show-toplevel']);
    if (top.code !== 0 || (await realpath(top.out.trim())) !== folder)
      throw new Refused('2a', NOT_A_REPOSITORY, `${top.out.trim()}${top.stderr}`);
    return { ok: true as const, folder };
  });
}

/** R11 in full, in the order 1, 2, 3, 8, 9, 5, 6, 7, 4. */
export async function preflight(props: PreflightProps): Promise<PreflightResult> {
  return refusing(props, async (folder) => {
    await checkVersion(props, folder);
    await checkTop(props, folder);
    const head = await checkHead(props, folder);
    await checkSettings(props, folder);
    const tree = await headTree(props, folder);
    const paths = tree.map((t) => t.path);
    checkOpencode(paths);
    await checkInProgress(props, folder);
    await checkShape(props, folder, paths);
    if (tree.length > TREE_MAX_ENTRIES)
      throw new Refused('7', `HEAD's tree has more than 10,000 entries (${String(tree.length)})`);
    const excludesFile = await props.lookupExcludes();
    await checkClean(props, folder, excludesFile);
    return { ok: true as const, folder, ...head, excludesFile };
  });
}

/** R24's re-check of checks 8 and 4, in that order, on the folder's real path; a refusal as data. */
export async function recheckSettingsAndClean(
  props: PreflightProps,
): Promise<{ readonly ok: true } | PreflightRefusal> {
  return refusing(props, async (folder) => {
    await checkSettings(props, folder);
    await checkClean(props, folder, await props.lookupExcludes());
    return { ok: true as const };
  });
}
