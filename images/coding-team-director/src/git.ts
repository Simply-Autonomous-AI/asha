// The coding team director's git (docs/plans/archive/coding-team.md R4 and its build notes' "director's git list"). One
// function builds every git call the director makes: coding-agent's host list with three submodule overrides added and
// --git-dir/--work-tree in place of -C, --no-ext-diff --no-textconv on every diff and --ignore-submodules=all on every
// status and diff. --work-tree is left out of exactly two calls, `init --bare` and `config core.bare false`;
// `-c protocol.file.allow=always` follows `protocol.allow=never` on exactly one, the fetch of the bundle. Before every
// git call the director finds by lstat, never by git, no entry named .git of any type at any depth under /repo: a
// nested repository's own filter would otherwise run as root at the next status. Wired into nothing yet: the director's
// image and its protocol are this plan's steps 6 and 7.

import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { byCodeUnit } from '../../../src/shared/order.js';

/** The folders the director's git reads and writes; the defaults are the image's (R4), a test's its own. */
export interface DirectorPaths {
  /** The director's git directory, root's at 0700: uid 1001 cannot list or read it. */
  readonly gitDir: string;
  /** The work tree every member sees, the workspace volume. */
  readonly workTree: string;
  /** git's HOME, empty. */
  readonly home: string;
  /** core.hooksPath, an empty folder: no hook runs. */
  readonly noHooks: string;
  /** coding-agent R12's copy target, the base's bundle. */
  readonly bundle: string;
}

export const DIRECTOR_PATHS: DirectorPaths = {
  gitDir: '/director/git',
  workTree: '/repo',
  home: '/director/home',
  noHooks: '/director/no-hooks',
  bundle: '/bundle/base.bundle',
};

/** The owner every file of /repo is given after a clone or a restore, so uid 1001 can write what git wrote (Q11). */
const MEMBER_OWNER = '1001:1001';

/** The commit identity (R4). */
const IDENTITY = ['-c', 'user.name=asha coding team', '-c', 'user.email=coding-team@asha.invalid'] as const;

/** The list's overrides, in its order; the fetch's file transport goes after the fourth. */
function overrides(paths: DirectorPaths): readonly string[] {
  return [
    `core.hooksPath=${paths.noHooks}`,
    'core.fsmonitor=false',
    'core.pager=cat',
    'protocol.allow=never',
    'fetch.fsckObjects=true',
    'transfer.fsckObjects=true',
    'merge.verifySignatures=false',
    'commit.gpgSign=false',
    'diff.external=',
    'gc.auto=0',
    'maintenance.auto=false',
    'submodule.recurse=false',
    'diff.ignoreSubmodules=all',
    'status.submoduleSummary=false',
  ].flatMap((o) => ['-c', o]);
}

/** The index in overrides()'s output after which `protocol.file.allow=always` goes: after `protocol.allow=never`. */
const AFTER_PROTOCOL = 8;

/** The environment of every git call: these and no other GIT_* variable (R4). */
export function gitEnvironment(paths: DirectorPaths = DIRECTOR_PATHS): Readonly<Record<string, string>> {
  return {
    PATH: '/usr/bin:/bin',
    HOME: paths.home,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
  };
}

/**
 * What a subcommand gains (R4): every diff and every status ignores submodules, and a diff, a show and a log, which
 * can print a patch, run no external diff or text conversion program.
 */
const ADDED: Readonly<Record<string, readonly string[]>> = {
  diff: ['--no-ext-diff', '--no-textconv', '--ignore-submodules=all'],
  show: ['--no-ext-diff', '--no-textconv'],
  log: ['--no-ext-diff', '--no-textconv'],
  status: ['--ignore-submodules=all'],
};

export interface GitCallOptions {
  /** False for the two calls the list makes with --git-dir alone. */
  readonly workTree?: boolean;
  /** True for the one call, the bundle's fetch, that allows the file transport. */
  readonly fileProtocol?: boolean;
}

/**
 * One git call's argument list, `git` first (R4): `command` is the subcommand and its arguments. A diff gains
 * --no-ext-diff --no-textconv and --ignore-submodules=all, a show and a log --no-ext-diff --no-textconv, a status
 * --ignore-submodules=all, a commit the identity.
 */
export function directorGit(
  command: readonly string[],
  paths: DirectorPaths = DIRECTOR_PATHS,
  options: GitCallOptions = {},
): readonly string[] {
  const [sub = '', ...rest] = command;
  const list = [...overrides(paths)];
  if (options.fileProtocol === true) list.splice(AFTER_PROTOCOL, 0, '-c', 'protocol.file.allow=always');
  const added = ADDED[sub] ?? [];
  return [
    'git',
    `--git-dir=${paths.gitDir}`,
    ...(options.workTree === false ? [] : [`--work-tree=${paths.workTree}`]),
    ...list,
    ...(sub === 'commit' ? IDENTITY : []),
    sub,
    ...added,
    ...rest,
  ];
}

/**
 * Each git call's bound, and chown's: the host's own git bound (coding-agent R11's GIT_BOUND_MS), the builder's call
 * for the director's calls, which the plan does not bound (2026-11-26).
 */
export const DIRECTOR_GIT_BOUND_MS = 120_000;

/** One program the director starts, as its argument list, its whole environment and its bound. */
export interface RunCall {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  /** The process layer ends the program and fails the call when it runs longer (PRINCIPLES §11). */
  readonly timeoutMs: number;
}

interface RunResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Starts a program and waits for it: the director's process layer, injected. */
export type Run = (call: RunCall) => Promise<RunResult>;

/** /repo holds an entry named .git: no git call is made, and the session that left it is restored (R4, R14). */
export class NestedRepository extends Error {
  constructor(readonly entries: readonly string[]) {
    super(`/repo holds ${entries.map((e) => JSON.stringify(e)).join(', ')}: no git call is made while it does`);
    this.name = 'NestedRepository';
  }
}

/**
 * Every entry named `.git`, of any type, at any depth under `root`, as paths relative to it, sorted: found by lstat
 * alone, descending only into real folders, so no symbolic link is followed and git is never asked (R4).
 */
export function findNestedGit(root: string): readonly string[] {
  const found: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.name === '.git') found.push(relative);
      else if (lstatSync(join(dir, entry.name)).isDirectory()) walk(join(dir, entry.name), relative);
    }
  };
  walk(root, '');
  return found.sort(byCodeUnit);
}

/** The paths of the mode-160000 entries (gitlinks) in `git ls-files --stage -z`'s output (R4). */
export function gitlinks(lsFilesStage: string): readonly string[] {
  return lsFilesStage
    .split('\0')
    .filter((line) => line.startsWith('160000 '))
    .map((line) => line.slice(line.indexOf('\t') + 1));
}

/** Runs one git call of the list, after the nested repository search; a non-zero exit fails loudly, naming the call. */
export async function runGit(
  run: Run,
  paths: DirectorPaths,
  command: readonly string[],
  options: GitCallOptions = {},
): Promise<RunResult> {
  const nested = findNestedGit(paths.workTree);
  if (nested.length > 0) throw new NestedRepository(nested);
  const result = await run({
    argv: directorGit(command, paths, options),
    env: gitEnvironment(paths),
    timeoutMs: DIRECTOR_GIT_BOUND_MS,
  });
  if (result.code !== 0)
    throw new Error(`git ${command.join(' ')} exited ${String(result.code)}: ${result.stderr.trim()}`);
  return result;
}

/** A branch name the clone takes, one a refspec cannot mistake for a mapping: "main" and "feature/x-1", not "a:b". */
const BRANCH = /^[A-Za-z0-9._/-]+$/;

/**
 * The clone (R4): `init --bare` and the fetch of the bundle's branch into the director's git directory, `config
 * core.bare false`, the checkout of that branch into /repo with no other branch and no /repo/.git, then /repo given to
 * uid 1001. `branch` is the base's, as the copy-in recorded it.
 */
export async function clone(run: Run, branch: string, paths: DirectorPaths = DIRECTOR_PATHS): Promise<void> {
  if (!BRANCH.test(branch) || branch.startsWith('-'))
    throw new Error(`the branch ${JSON.stringify(branch)} is not a name the clone takes`);
  await runGit(run, paths, ['init', '--bare'], { workTree: false });
  await runGit(run, paths, ['fetch', '--no-tags', paths.bundle, `refs/heads/${branch}:refs/heads/${branch}`], {
    fileProtocol: true,
  });
  await runGit(run, paths, ['config', 'core.bare', 'false'], { workTree: false });
  await runGit(run, paths, ['checkout', '-f', branch]);
  const chown = await run({
    argv: ['chown', '-R', MEMBER_OWNER, paths.workTree],
    env: gitEnvironment(paths),
    timeoutMs: DIRECTOR_GIT_BOUND_MS,
  });
  if (chown.code !== 0)
    throw new Error(`chown -R ${MEMBER_OWNER} ${paths.workTree} exited ${String(chown.code)}: ${chown.stderr.trim()}`);
}
