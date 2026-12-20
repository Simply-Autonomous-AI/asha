// What each unit test reads of the repository's tree at run time, the record `npm run test:affected` selects the guards
// from (select.mts). A test that reads a file, lists a folder or runs git in the checkout depends on paths no import
// shows, so vitest related never chooses it: the gate at 0501a43 failed on ten such guards, and the short review of
// 2026-12-06 (R1-DESIGN-001, R1-DESIGN-002) found more than 40 a reading of the tests' text missed. The unit config's
// setup file (tests/helpers/tree-reads.setup.ts) watches every read a test makes and fails the test when it reads a
// path its line in the record does not hold, so the record cannot fall behind a test that ran; `npm run tree-reads`
// rewrites the lines of the tests it runs (tests/helpers/tree-reads.reporter.ts). This file is the pure half: what a
// read names, what a child process reads, and which tests a changed path selects.

import { isAbsolute, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { byCodeUnit } from '../../src/shared/order.js';

/** The record, from the repository's root. */
export const TREE_READS_FILE = 'tests/unit/tree-reads.json';

/** The entry for the whole tree: a test that runs git in the checkout, or a program that names a path in it. */
export const WHOLE_TREE = '.';

/** Each unit test that reads the tree, from the root, and what it reads: files and folders, compacted. */
export type TreeReads = Readonly<Record<string, readonly string[]>>;

/**
 * A line a unit test carries when it reads the tree in a way the setup file cannot see (a worker thread, a native
 * reader): the test then counts as reading the whole tree.
 */
export const WHOLE_TREE_MARKER = '// whole-tree guard:';

/** The folder no test's reads are kept for: the installed packages, which no changed path names. */
const PACKAGES = 'node_modules';

/** A path under `entry`, a folder, or `entry` itself; the whole tree holds every path. */
export function within(path: string, entry: string): boolean {
  return entry === WHOLE_TREE || path === entry || path.startsWith(`${entry}/`);
}

/** A path as git names it: `/` between its parts, whatever the platform's separator. */
function slashed(path: string): string {
  return path.split(sep).join(posix.sep);
}

/**
 * The path a read names, from the repository's root, or undefined for one outside it, under node_modules, or not a
 * path at all (a file descriptor). `target` is what the read was given: a string, relative to `cwd` when relative, a
 * `file:` URL or a Buffer.
 */
export function repoPath(root: string, cwd: string, target: unknown): string | undefined {
  let text: string;
  if (typeof target === 'string') text = target;
  else if (target instanceof URL) {
    if (target.protocol !== 'file:') return undefined;
    text = fileURLToPath(target);
  } else if (Buffer.isBuffer(target)) text = target.toString('utf8');
  else return undefined;
  const from = relative(root, isAbsolute(text) ? text : resolve(cwd, text));
  if (from === '') return WHOLE_TREE;
  if (from === '..' || from.startsWith(`..${sep}`) || isAbsolute(from)) return undefined;
  const path = slashed(from);
  return path === PACKAGES || path.startsWith(`${PACKAGES}/`) ? undefined : path;
}

/** Whether a text names a path in the repository by its absolute path: `<root>/src/a.ts`, `file://<root>/x`, `<root>`. */
function namesRepoPath(root: string, text: string): boolean {
  let at = text.indexOf(root);
  while (at >= 0) {
    const rest = text.slice(at + root.length);
    if (rest === '' || /^[\s'"`:;)]/.test(rest)) return true;
    if (rest.startsWith('/') && !rest.startsWith(`/${PACKAGES}/`) && rest !== `/${PACKAGES}`) return true;
    at = text.indexOf(root, at + 1);
  }
  return false;
}

/** What a child process was started with: its program, its arguments, and the options it was given. */
export interface ChildStart {
  readonly command: string;
  readonly args: readonly string[];
  /** The `cwd` option, if any (a string or a `file:` URL). */
  readonly cwd?: unknown;
  /** The `env` option, if any: only the values that differ from the parent's are read. */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/** `env`'s own arguments, skipped to find the program it runs: `-i`, `-u NAME`, `NAME=value`. */
function afterEnv(args: readonly string[]): readonly string[] {
  let i = 0;
  while (i < args.length) {
    const arg = args[i] ?? '';
    if (arg === '-u' || arg === '-S') i += 2;
    else if (arg.startsWith('-') || arg.includes('=')) i += 1;
    else break;
  }
  return args.slice(i);
}

/** A child's words, its program first (past `env` and its own arguments), and the folder it works in. */
interface ChildRun {
  readonly program: readonly string[];
  readonly git: boolean;
  /** git's -C folder, each -C from the one before, else its cwd. Relative paths it is given are read from there. */
  readonly dir: string;
}

/** Where git's command is among its words: past its own options, -C's and -c's value with them. */
function commandAt(program: readonly string[]): number {
  let i = 1;
  while (program[i]?.startsWith('-') === true) i += program[i] === '-C' || program[i] === '-c' ? 2 : 1;
  return i;
}

function childRun(parentCwd: string, start: ChildStart): ChildRun {
  const cwdPath = start.cwd === undefined ? parentCwd : repoPathOrAbsolute(start.cwd);
  const words = [start.command, ...start.args];
  const program = words[0]?.split('/').pop() === 'env' ? afterEnv(words.slice(1)) : words;
  const git = program[0]?.split('/').pop() === 'git';
  const folders = git ? program.slice(1, commandAt(program)).filter((_, i, words) => words[i - 1] === '-C') : [];
  return { program, git, dir: resolve(cwdPath, ...folders) };
}

/**
 * The command a child's git runs on the checkout's own index (`ls-files`), or undefined: not git, or git told of another
 * repository or index, by where it works, `--git-dir` or its environment.
 */
export function checkoutGit(root: string, parentCwd: string, start: ChildStart): string | undefined {
  const { program, git, dir } = childRun(parentCwd, start);
  const at = commandAt(program);
  const elsewhere =
    program.slice(1, at).some((word) => word.startsWith('--git-dir')) ||
    start.env?.['GIT_DIR'] !== undefined ||
    start.env?.['GIT_INDEX_FILE'] !== undefined;
  if (!git || elsewhere || repoPath(root, dir, dir) === undefined) return undefined;
  return program[at];
}

/**
 * What a child process reads of the tree, as far as its start shows: the whole tree when it is git run in the checkout
 * (its `-C` folder, else its cwd, else the parent's), or when its program, an argument or an environment value it was
 * given names a path in the repository; else nothing. A child's own reads are not watched, so a program given a path in
 * the tree is taken to read all of it (an interpreter given a script reads that script's imports, wherever they are).
 */
export function childReads(
  root: string,
  parentCwd: string,
  parentEnv: Readonly<Record<string, string | undefined>>,
  start: ChildStart,
  exists: (path: string) => boolean,
): readonly string[] {
  const words = [start.command, ...start.args];
  const { git, dir } = childRun(parentCwd, start);
  if (git && repoPath(root, dir, dir) !== undefined) return [WHOLE_TREE];
  if (words.some((word) => namesRepoPath(root, word))) return [WHOLE_TREE];
  const named = words.some(
    (word) =>
      word !== '' &&
      !/\s/.test(word) &&
      !word.startsWith('-') &&
      repoPath(root, dir, word) !== undefined &&
      exists(resolve(dir, word)),
  );
  if (named) return [WHOLE_TREE];
  const env = Object.entries(start.env ?? {}).filter(([key, value]) => value !== parentEnv[key]);
  if (env.some(([, value]) => value !== undefined && namesRepoPath(root, value))) return [WHOLE_TREE];
  return [];
}

/** A `cwd` option as an absolute path: a string as given (resolved), a Buffer as its text, a `file:` URL as its path. */
function repoPathOrAbsolute(cwd: unknown): string {
  if (typeof cwd === 'string') return resolve(cwd);
  if (Buffer.isBuffer(cwd)) return resolve(cwd.toString('utf8'));
  if (cwd instanceof URL) return fileURLToPath(cwd);
  throw new TypeError(`tree reads: a child's cwd is neither a string, a Buffer nor a URL: ${String(cwd)}`);
}

/**
 * A test file's own snapshot file, where vitest looks for it (`<folder>/__snapshots__/<name>.snap`): every test file
 * reads it, so it is left out of the record, and a change to it selects its test ({@link snapshotOwner}).
 */
export function ownSnapshot(test: string): string {
  const slash = test.lastIndexOf('/');
  return `${test.slice(0, slash)}/__snapshots__/${test.slice(slash + 1)}.snap`;
}

/**
 * The unit test a snapshot file belongs to: `tests/unit/a.test.ts` for `tests/unit/__snapshots__/a.test.ts.snap`;
 * undefined for any other path.
 * https://regex101.com/?regex=%5E%28tests%5C%2Funit%5C%2F%28%3F%3A%5B%5E%2F%5D%2B%5C%2F%29*%29__snapshots__%5C%2F%28%5B%5E%2F%5D%2B%5C.test%5C.ts%29%5C.snap%24&testString=tests%2Funit%2F__snapshots__%2Fa.test.ts.snap
 */
export function snapshotOwner(path: string): string | undefined {
  const match = /^(tests\/unit\/(?:[^/]+\/)*)__snapshots__\/([^/]+\.test\.ts)\.snap$/.exec(path);
  return match === null ? undefined : `${match[1] ?? ''}${match[2] ?? ''}`;
}

/** The entries sorted by code unit, duplicates and every entry within another dropped. */
export function compact(entries: Iterable<string>): readonly string[] {
  const all = [...new Set(entries)].sort(byCodeUnit);
  return all.filter((entry) => !all.some((other) => other !== entry && within(entry, other)));
}

/** The observed reads the recorded entries do not hold, compacted. */
export function uncovered(recorded: readonly string[] | undefined, observed: Iterable<string>): readonly string[] {
  return compact(observed).filter((path) => !(recorded ?? []).some((entry) => within(path, entry)));
}

/** The tests whose recorded reads hold any of the paths, sorted. */
export function readersOf(record: TreeReads, paths: readonly string[]): readonly string[] {
  return Object.keys(record)
    .filter((test) => (record[test] ?? []).some((entry) => paths.some((path) => within(path, entry))))
    .sort(byCodeUnit);
}

/** A unit test file's path from the root: `tests/unit/<name>.test.ts`, in a folder or not. */
const UNIT_TEST = /^tests\/unit\/(?:[^/]+\/)*[^/]+\.test\.ts$/;

/**
 * The record read from its text: an object of unit test paths, sorted, each to a non-empty list of compacted entries.
 * Anything else fails loudly, naming what is wrong.
 */
export function parseTreeReads(text: string): TreeReads {
  const value: unknown = JSON.parse(text);
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error(`tree reads: ${TREE_READS_FILE} is not an object`);
  const record = value as Record<string, unknown>;
  const tests = Object.keys(record);
  if (tests.join('\n') !== [...tests].sort(byCodeUnit).join('\n'))
    throw new Error(`tree reads: ${TREE_READS_FILE}'s tests are not sorted`);
  for (const test of tests) {
    if (!UNIT_TEST.test(test)) throw new Error(`tree reads: ${test} is not a unit test file`);
    const entries = record[test];
    if (!Array.isArray(entries) || entries.length === 0 || !entries.every((e) => typeof e === 'string'))
      throw new Error(`tree reads: ${test}'s entry is not a non-empty list of paths`);
    if (entries.join('\n') !== compact(entries).join('\n'))
      throw new Error(`tree reads: ${test}'s paths are not sorted and compact`);
  }
  return record as TreeReads;
}

/**
 * The record with each observed test's line replaced by what it read (and dropped when it read nothing), and every test
 * no longer on disk dropped.
 */
export function mergeTreeReads(
  record: TreeReads,
  observed: ReadonlyMap<string, readonly string[]>,
  onDisk: (test: string) => boolean,
): TreeReads {
  const merged: Record<string, readonly string[]> = {};
  const tests = new Set([...Object.keys(record), ...observed.keys()]);
  for (const test of [...tests].sort(byCodeUnit)) {
    const entries = observed.has(test) ? compact(observed.get(test) ?? []) : (record[test] ?? []);
    if (entries.length > 0 && onDisk(test)) merged[test] = entries;
  }
  return merged;
}

/** The record as JSON, before Prettier lays it out (tests/helpers/tree-reads.reporter.ts formats it as the gate checks). */
export function formatTreeReads(record: TreeReads): string {
  return `${JSON.stringify(record, null, 2)}\n`;
}

/** The unit tests that carry {@link WHOLE_TREE_MARKER} at a line's start, among those given, sorted. */
export function markedWholeTree(files: readonly { readonly path: string; readonly text: string }[]): readonly string[] {
  return files
    .filter((file) => file.text.split('\n').some((line) => line.startsWith(WHOLE_TREE_MARKER)))
    .map((file) => file.path)
    .sort(byCodeUnit);
}
