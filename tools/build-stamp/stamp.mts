// The build stamp: how `./asha` knows, in a git checkout, that dist/ was built from the source it now sits beside
// (leftover 74, owner policy R282: a dist built 12 days before its source met a newer module.json and crashed with
// `ManifestInvalid: module app_chat: application.api: unknown field`). `npm run build` runs `begin` right after it clears
// dist/ and `finish` as its last step; the `asha` script runs `check` whenever its cheap test (a find over the inputs for
// a file newer than the stamp) cannot rule staleness out.
//
//   begin   writes dist/build-stamp.json: a digest of the build's inputs as they are now, in the working tree.
//   finish  writes dist/build-done: the build ran to its end. A dist with a stamp and no mark was cut short.
//   check   recomputes the digest and compares: exit 0 when dist/ is current (or cannot be judged: said on stderr), 1 when
//           it was built from other source, a line on stderr saying so and what to run.
//
// Why a digest of the inputs' content, taken when the build BEGINS, and not a timestamp or HEAD alone:
//   - Never refuse a correct build. A `touch`, a `git checkout` there and back, a commit that changes only docs/ or tests/,
//     a version-control round trip: none changes what the build read, so none changes the digest. Only content does.
//   - The digest is of the working tree, not of a commit: a build made from uncommitted work is current while that work
//     stands, and stale the moment it changes; a build of a clean tree stays current after the same content is committed.
//   - Taken at the start, so a file edited while the build runs makes it stale, never current: what the compiler read of it
//     is not known, and `npm run build` again is the fix.
//   - It costs git's own index: one `git ls-files -s` for the tracked files' blob ids, one for the modified files and one for
//     the untracked ones, and a hash only of those last two (their content, as `git add` would hash it). A clean tree is hashed
//     by reading ids git already holds, never a file.
// A cheaper test runs first, in the script (see `asha`): a file of the inputs newer than dist/build-stamp.json. It only ever
// rules staleness OUT (nothing newer than the begin of the build cannot have changed), so a wrong answer costs this
// script's run, never a refusal.
//
// Inputs are exactly what `npm run build` reads and `./asha` runs from, by name and by type, so that a file the build never
// reads (a vim swap file, a note left in src/, an eval, a test, a doc) can never make a correct build stale: the `.ts` files
// the three compiler projects include (src/, the images' src/, the applications' pages), each application's static files and
// module.json, the bundler, the agent packages' builder and the loader the build scripts run under, the lockfile and the
// compiler's settings. Not the evals (compiled into dist/evals for the eval tools, never run by ./asha), the tests, the docs
// or the data the daemon reads from the tree at run time (recipes, teams, catalogue, ...): a change there needs no build.
// Files git ignores are not source and are not looked at (tests/unit/build-stamp.test.ts holds the list to package.json's `build`
// and to the compiler projects' own `include`).
//
// Never fails a build: where git cannot run when the build begins (git missing, `dubious ownership`), `begin` says so on stderr
// in one line and stamps the build as one nobody can judge (`inputs: null`); `check` then says that it cannot tell, in one line,
// and the script goes on. A build is never refused on a guess.
//
// Run from anywhere: node --experimental-strip-types tools/build-stamp/stamp.mts begin|finish|check

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * What the build reads (git pathspecs, from the repository root). tests/unit/build-stamp.test.ts holds this list to the
 * compiler projects' own `include` lists and to the scripts `npm run build` runs, so a file the build starts to read cannot
 * be left out of it, and holds the evals and tests out.
 */
export const BUILD_INPUTS: readonly string[] = [
  ':(glob)src/**/*.ts',
  ':(glob)images/*/src/**/*.ts',
  ':(glob)modules/app_*/src/**/*.ts',
  ':(glob)modules/app_*/static/**',
  ':(glob)modules/app_*/module.json',
  'tools/apps/bundle.mts',
  'tools/agent-packages/build.mts',
  'tools/demos/register.mjs',
  'tools/demos/ts-hooks-register.mjs',
  'tools/demos/ts-hooks.mjs',
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'tsconfig.build.json',
  'tsconfig.portal.json',
  'tsconfig.apps.json',
];

/** The stamp `begin` writes, and the mark `finish` writes, under the repository root. */
export const STAMP_FILE = 'dist/build-stamp.json';
export const DONE_FILE = 'dist/build-done';
const STAMP_FORMAT = 1;
/**
 * The whole time git has for one run of the script's `check`, ms, in as many calls as it takes: a launcher that waits is a
 * launcher nobody can use, so past it the check says it could not tell and the script goes on. A build has longer.
 */
export const CHECK_BOUND_MS = 5_000;
export const BEGIN_BOUND_MS = 120_000;
/** Files hashed per `git hash-object` call: well under the argument limit. */
const HASH_BATCH = 200;
const GIT_OUTPUT_BYTES = 256 * 1024 * 1024;

/** What `begin` records. `inputs` is null for a build that nobody can judge, and `unjudged` says why. */
export interface BuildStamp {
  readonly format: typeof STAMP_FORMAT;
  readonly inputs: string | null;
  readonly commit: string | null;
  readonly startedAt: string;
  readonly unjudged?: string;
}

/** Runs git in the repository, returning its standard output: injected so a test can plant a failure. */
export type Git = (args: readonly string[]) => string;

/** What `gitIn` is given: the whole time git has, ms, and the environment it runs in (the process's own unless a test gives one). */
export interface GitOptions {
  readonly totalMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}

/**
 * git, in `root`, bound and loud: every call shares one budget of `totalMs`, and a failure or an exhausted budget throws,
 * naming the command and what git said. `--no-optional-locks`: nothing this reads may take the index's lock from a
 * `git status` or a commit someone else is running.
 */
export function gitIn(root: string, { totalMs = CHECK_BOUND_MS, env }: GitOptions = {}): Git {
  const deadline = Date.now() + totalMs;
  return (args) => {
    const left = deadline - Date.now();
    if (left <= 0) throw new Error(`git did not answer within ${String(totalMs)} ms`);
    try {
      return execFileSync('git', ['--no-optional-locks', '-c', 'core.quotepath=off', ...args], {
        cwd: root,
        encoding: 'utf8',
        timeout: left,
        maxBuffer: GIT_OUTPUT_BYTES,
        stdio: ['ignore', 'pipe', 'pipe'],
        ...(env === undefined ? {} : { env }),
      });
    } catch (error) {
      const { code, stderr } = error as { code?: unknown; stderr?: unknown };
      if (code === 'ETIMEDOUT')
        throw new Error(`git ${args[0] ?? ''} did not answer within ${String(totalMs)} ms`, {
          cause: error,
        });
      const said = typeof stderr === 'string' && stderr.trim() !== '' ? `: ${stderr.trim()}` : '';
      throw new Error(`git ${args[0] ?? ''} failed${said}`, { cause: error });
    }
  };
}

const names = (output: string): string[] => output.split('\0').filter((name) => name !== '');

/** `git ls-files -s -z` entries as path → blob id: `<mode> <blob> <stage>\t<path>`. */
function indexedBlobs(output: string): Map<string, string> {
  const blobs = new Map<string, string>();
  for (const entry of names(output)) {
    const tab = entry.indexOf('\t');
    const blob = entry.slice(0, tab).split(' ')[1];
    if (tab < 0 || blob === undefined) throw new Error(`git ls-files -s printed an entry of no known shape: ${entry}`);
    blobs.set(entry.slice(tab + 1), blob);
  }
  return blobs;
}

/** The blob id git would give each of these working-tree files, as `git add` would store it. */
function hashed(git: Git, paths: readonly string[]): Map<string, string> {
  const ids = new Map<string, string>();
  for (let i = 0; i < paths.length; i += HASH_BATCH) {
    const batch = paths.slice(i, i + HASH_BATCH);
    const printed = git(['hash-object', '--', ...batch]).split('\n');
    batch.forEach((path, at) => ids.set(path, printed[at] ?? ''));
  }
  return ids;
}

/**
 * The digest of the inputs as the working tree holds them: every file of BUILD_INPUTS that git tracks, as its content
 * (the index's blob id where the file is unchanged, else the id of what is on disk) and every file git does not track and
 * does not ignore, sorted by path. A tracked file deleted from disk is not in it.
 */
export function inputsDigest(root: string, git: Git = gitIn(root)): string {
  const blobs = indexedBlobs(git(['ls-files', '-z', '-s', '--', ...BUILD_INPUTS]));
  const changed = names(git(['ls-files', '-z', '-m', '--', ...BUILD_INPUTS]));
  const untracked = names(git(['ls-files', '-z', '-o', '--exclude-standard', '--', ...BUILD_INPUTS]));
  const onDisk = [...changed, ...untracked].filter((path) => existsSync(join(root, path)));
  for (const path of changed) blobs.delete(path);
  for (const [path, id] of hashed(git, onDisk)) blobs.set(path, id);
  const lines = [...blobs].toSorted(([a], [b]) => codeUnits(a, b)).map(([path, id]) => `${path}\0${id}\n`);
  return createHash('sha256').update(lines.join('')).digest('hex');
}

/** Strings by code unit, as the digest's paths are ordered on every machine. */
function codeUnits(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/** HEAD's commit, or null in a repository with none yet: `git rev-parse --verify --quiet` then exits 1, saying nothing. */
function headCommit(git: Git): string | null {
  try {
    return git(['rev-parse', '--verify', '--quiet', 'HEAD']).trim();
  } catch (error) {
    if ((error as { cause?: { status?: number } }).cause?.status === 1) return null;
    throw error;
  }
}

/** A checkout is a folder with a `.git` (a folder, or a file in a worktree); a release's tarball and a zip have none. */
export function isCheckout(root: string): boolean {
  return existsSync(join(root, '.git'));
}

/** What `begin` records for `root` now. */
export function takeStamp(root: string, now: Date, git: Git = gitIn(root)): BuildStamp {
  if (!isCheckout(root))
    return {
      format: STAMP_FORMAT,
      inputs: null,
      commit: null,
      startedAt: now.toISOString(),
      unjudged: 'it was built where there is no git checkout',
    };
  return {
    format: STAMP_FORMAT,
    inputs: inputsDigest(root, git),
    commit: headCommit(git),
    startedAt: now.toISOString(),
  };
}

/**
 * `begin`: the stamp, written where `npm run build` has just emptied dist/. It never fails the build for want of git: where
 * git cannot read the source (missing, `dubious ownership`, too slow), it says so in one line to `warn` and writes the stamp
 * of a build nobody can judge, which `check` says it cannot tell and goes on.
 */
export function begin(
  root: string,
  now: Date,
  git: Git = gitIn(root, { totalMs: BEGIN_BOUND_MS }),
  warn: (text: string) => void = () => undefined,
): void {
  let stamp: BuildStamp;
  try {
    stamp = takeStamp(root, now, git);
  } catch (error) {
    const why = `git could not read the source when it was built: ${(error as Error).message}`;
    warn(`asha: could not stamp this build (${why}); ./asha will not be able to tell whether it is current\n`);
    stamp = { format: STAMP_FORMAT, inputs: null, commit: null, startedAt: now.toISOString(), unjudged: why };
  }
  mkdirSync(join(root, 'dist'), { recursive: true });
  rmSync(join(root, DONE_FILE), { force: true });
  writeFileSync(join(root, STAMP_FILE), `${JSON.stringify(stamp)}\n`);
}

/** `finish`: the mark that the build ran to its end. A build with no stamp to finish is a defect of the script. */
export function finish(root: string, now: Date): void {
  if (!existsSync(join(root, STAMP_FILE)))
    throw new Error(`${STAMP_FILE} is missing: \`begin\` runs before \`finish\``);
  writeFileSync(join(root, DONE_FILE), `${now.toISOString()}\n`);
}

/** Whether dist/ answers to the source beside it. */
export type Verdict =
  | { readonly kind: 'current' }
  /** The build was made with no git to read the inputs with: it cannot be judged, and is not refused. `why` says so. */
  | { readonly kind: 'unjudged'; readonly why: string }
  | {
      readonly kind: 'stale';
      readonly why: 'unstamped' | 'unfinished' | 'other-format' | 'changed';
      readonly stamp?: BuildStamp;
    };

/** The stamp file's content, or why it is not one this script reads. */
type ReadStamp = { readonly stamp: BuildStamp } | { readonly problem: 'unstamped' | 'other-format' };

function readStamp(root: string): ReadStamp {
  const file = join(root, STAMP_FILE);
  if (!existsSync(file)) return { problem: 'unstamped' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    // A file that is not JSON was not written by `begin`: another build's, or a cut one.
    return { problem: 'other-format' };
  }
  const stamp = parsed as Partial<BuildStamp> | null;
  const inputs = stamp?.inputs;
  const sound =
    stamp?.format === STAMP_FORMAT &&
    (typeof inputs === 'string' || inputs === null) &&
    typeof stamp.startedAt === 'string' &&
    (typeof stamp.commit === 'string' || stamp.commit === null) &&
    (stamp.unjudged === undefined || typeof stamp.unjudged === 'string');
  return sound ? { stamp: stamp as BuildStamp } : { problem: 'other-format' };
}

/** Judges `root`'s dist/: the one question `check` and the tests ask. */
export function verdict(root: string, git: Git = gitIn(root)): Verdict {
  const read = readStamp(root);
  if ('problem' in read) return { kind: 'stale', why: read.problem };
  const { stamp } = read;
  if (!existsSync(join(root, DONE_FILE))) return { kind: 'stale', why: 'unfinished', stamp };
  if (stamp.inputs === null) return { kind: 'unjudged', why: stamp.unjudged ?? 'its build recorded no digest' };
  return inputsDigest(root, git) === stamp.inputs ? { kind: 'current' } : { kind: 'stale', why: 'changed', stamp };
}

/** The command that makes a stale dist current. */
export const REBUILD = 'npm install && npm run build';

/** The line `check` prints for a stale dist: what it is, and what to run, and where. */
export function staleLine(root: string, why: Extract<Verdict, { kind: 'stale' }>['why'], now: string): string {
  const fix = `run \`${REBUILD}\` in ${root}`;
  switch (why) {
    case 'unstamped':
      return `asha: this asha was built from older source (this build predates the build stamp): ${fix}\n`;
    case 'other-format':
      return `asha: this asha was built from older source (its build stamp is not one this checkout reads): ${fix}\n`;
    case 'unfinished':
      return `asha: this asha's build did not finish (it has no end mark): ${fix}\n`;
    case 'changed':
      return `asha: this asha was built from older source (${now}): ${fix}\n`;
  }
}

/** How the change reads: the commit the build began at, where the checkout is now, and whether it has uncommitted edits. */
function changeNote(stamp: BuildStamp | undefined, git: Git): string {
  const built = stamp?.commit?.slice(0, 7) ?? 'no commit';
  const here = headCommit(git)?.slice(0, 7) ?? 'no commit';
  const edited = git(['status', '--porcelain', '--untracked-files=no', '--', ...BUILD_INPUTS]).trim() !== '';
  if (built === here) return `built at ${built}; the source has been edited since`;
  return `built at ${built}; the source is now at ${here}${edited ? ', with uncommitted changes' : ''}`;
}

/**
 * `check`: 0 when dist/ is current, and also when it cannot be judged (git failed or took too long, or the build was made
 * where nobody could judge it: said in one line on stderr, and the run goes on, since an unreadable answer is no reason to
 * refuse a build); 1 when it is stale.
 */
export function check(root: string, write: (text: string) => void, git: Git = gitIn(root)): number {
  let judged: Verdict;
  try {
    judged = verdict(root, git);
  } catch (error) {
    write(`asha: could not check that this build is current, going on (${(error as Error).message})\n`);
    return 0;
  }
  if (judged.kind === 'unjudged') {
    write(
      `asha: cannot tell whether this build is current (${judged.why}), going on; run \`${REBUILD}\` where git works to stamp it\n`,
    );
    return 0;
  }
  if (judged.kind === 'current') return 0;
  write(staleLine(root, judged.why, judged.why === 'changed' ? changeNoteOrWhy(judged.stamp, git) : ''));
  return 1;
}

/** changeNote, or the reason it could not be read: the line says the build is stale either way. */
function changeNoteOrWhy(stamp: BuildStamp | undefined, git: Git): string {
  try {
    return changeNote(stamp, git);
  } catch (error) {
    return `the commits could not be read: ${(error as Error).message}`;
  }
}

/** Where this file's command line is read: only when it is the script node was started with, never on an import. */
function isMain(): boolean {
  const entry = process.argv[1];
  return entry !== undefined && realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
}

if (isMain()) {
  const root = resolve(import.meta.dirname, '..', '..');
  const command = process.argv[2];
  if (command === 'begin') begin(root, new Date(), undefined, (text) => process.stderr.write(text));
  else if (command === 'finish') finish(root, new Date());
  else if (command === 'check') process.exitCode = check(root, (text) => process.stderr.write(text));
  else {
    process.stderr.write('usage: stamp.mts begin|finish|check\n');
    process.exitCode = 2;
  }
}
