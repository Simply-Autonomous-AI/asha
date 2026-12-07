// `npm run reviews:owed` (AGENTS.md §5, sdlc/README.md, debt D167), its pure half: which commits still owe a long
// `sdlc/` review loop. A commit owes one when it touches a code path AGENTS.md §5 names and comes after the marker of
// sdlc/long-reviews.json, the commit from which the long loops were deferred (the owner, 2026-11-06): the code review
// always, the unit-test review when it changed tests/unit/. A run recorded in that file as converged or capped pays
// the loop it ran for the commits it names. The commits are those of `<marker>..HEAD` without merges, so a merge is
// never listed and the commits it brought in are; the marker itself is never listed. Git is injected (run.mts runs it
// bounded); every failure throws.

import type { SpawnSyncOptionsWithStringEncoding, SpawnSyncReturns } from 'node:child_process';

import { byCodeUnit } from '../../src/shared/order.js';

/** Runs `git args` in the repository and returns its standard output; throws on any failure. */
export type GitRunner = (args: readonly string[]) => string;

/** A long loop: the code review (`sdlc/code-review/code-review-update.md`) or the unit-test review. */
type Loop = 'code' | 'unit-tests';

/** One recorded run of a long loop, as sdlc/long-reviews.json holds it. */
interface Run {
  /** Which workflow ran: `code-review-update.md` or `unit-tests-update.md`. */
  readonly loop: 'code-review' | 'unit-tests';
  /** The commits its scope covered, by sha; or {@link range}, never both. */
  readonly commits?: readonly string[];
  /** `<from>..<to>`: the commits git lists for that range, merges' commits included. */
  readonly range?: string;
  readonly date: string;
  /** `converged` and `capped` pay the loop (sdlc/README.md); `not converged` does not. */
  readonly result: 'converged' | 'capped' | 'not converged';
  /** The run's folder under `.qa/`. */
  readonly report: string;
  /** The debt entry its deferred findings opened, if any. */
  readonly debt?: string;
}

/** sdlc/long-reviews.json. */
export interface LongReviews {
  readonly marker: { readonly sha: string; readonly reason: string };
  readonly runs: readonly Run[];
}

/** A commit that owes a long loop. */
interface OwedCommit {
  readonly sha: string;
  readonly short: string;
  /** The committer's date, YYYY-MM-DD. */
  readonly date: string;
  readonly subject: string;
  /** The code paths it touched, sorted. */
  readonly paths: readonly string[];
  readonly groups: readonly PathGroup[];
  /** The loops still owed, in the order code, unit-tests. */
  readonly loops: readonly Loop[];
}

interface PathGroup {
  readonly group: string;
  readonly files: number;
}

export interface Owed {
  readonly marker: { readonly sha: string; readonly short: string; readonly date: string };
  /** Newest first, in git log's order. */
  readonly commits: readonly OwedCommit[];
}

/** The folders and root files AGENTS.md §5 names as code. */
const CODE_FOLDERS = [
  'src/',
  'images/',
  'harness-images/',
  'modules/',
  'portal/',
  'decider/',
  'tools/',
  'tests/',
  'evals/',
];
const CODE_FILES = new Set(['asha', 'package.json']);
// A root tsconfig: "tsconfig.json" and "tsconfig.apps.json" match; "docs/tsconfig.json" and "tsconfig.json.bak" do not.
// https://regex101.com/?regex=%5Etsconfig%5B%5E%2F%5D*%5C.json%24&testString=tsconfig.apps.json
const TSCONFIG = /^tsconfig[^/]*\.json$/;
// A root vitest config: "vitest.config.mts" matches; "vitest.config.ts" and "tests/vitest.x.mts" do not.
// https://regex101.com/?regex=%5Evitest%5B%5E%2F%5D*%5C.mts%24&testString=vitest.agents.config.mts
const VITEST = /^vitest[^/]*\.mts$/;

/** Whether a repository path is code as AGENTS.md §5 names it. */
export function isCodePath(path: string): boolean {
  return (
    CODE_FOLDERS.some((folder) => path.startsWith(folder)) ||
    CODE_FILES.has(path) ||
    TSCONFIG.test(path) ||
    VITEST.test(path)
  );
}

/** The loops a commit's code paths owe: none for no path, the code review for any, the unit-test review for tests/unit/. */
export function codeLoops(paths: readonly string[]): Loop[] {
  if (paths.length === 0) return [];
  return paths.some((path) => path.startsWith('tests/unit/')) ? ['code', 'unit-tests'] : ['code'];
}

/** How many folders deep a path's group goes. */
const GROUP_DEPTH = 3;

/** The paths counted by folder, at most {@link GROUP_DEPTH} deep; a root file is its own group. */
export function groupPaths(paths: readonly string[]): PathGroup[] {
  const counts = new Map<string, number>();
  for (const path of paths) {
    const parts = path.split('/');
    const group = parts.length === 1 ? path : parts.slice(0, Math.min(parts.length - 1, GROUP_DEPTH)).join('/');
    counts.set(group, (counts.get(group) ?? 0) + 1);
  }
  return [...counts.keys()].sort(byCodeUnit).map((group) => ({ group, files: counts.get(group) ?? 0 }));
}

/** sdlc/long-reviews.json is not what this file reads. */
export class RecordInvalid extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RecordInvalid';
  }
}

// A sha, whole or abbreviated: "b4a94a9b4" matches; "B4A94A9" and "b4a94a" (six digits) do not.
// https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B7%2C40%7D%24&testString=b4a94a9b4
const SHA = /^[0-9a-f]{7,40}$/;
// A range of two shas: "abcdef1..abcdef2" matches; "abcdef1...abcdef2" does not.
// https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B7%2C40%7D%5C.%5C.%5B0-9a-f%5D%7B7%2C40%7D%24&testString=abcdef1..abcdef2
const RANGE = /^[0-9a-f]{7,40}\.\.[0-9a-f]{7,40}$/;
// A date: "2026-11-20" matches; "20 Nov" does not.
// https://regex101.com/?regex=%5E%5Cd%7B4%7D-%5Cd%7B2%7D-%5Cd%7B2%7D%24&testString=2026-11-20
const DATE = /^\d{4}-\d{2}-\d{2}$/;
// A debt id: "D400" matches; "d1" does not.
// https://regex101.com/?regex=%5ED%5Cd%2B%24&testString=D400
const DEBT = /^D\d+$/;
const RESULTS = new Set(['converged', 'capped', 'not converged']);
const RUN_KEYS = new Set(['loop', 'commits', 'range', 'date', 'result', 'report', 'debt']);

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function unknownKey(value: Record<string, unknown>, keys: ReadonlySet<string>): string | undefined {
  return Object.keys(value).find((key) => !keys.has(key));
}

function parseMarker(value: unknown): LongReviews['marker'] {
  if (!isObject(value)) throw new RecordInvalid('the record has no marker');
  const extra = unknownKey(value, new Set(['sha', 'reason']));
  if (extra !== undefined) throw new RecordInvalid(`the marker has an unknown key "${extra}"`);
  const { sha, reason } = value;
  if (typeof sha !== 'string' || !SHA.test(sha))
    throw new RecordInvalid(`the marker's sha ${JSON.stringify(sha)} is not 7 to 40 lowercase hex digits`);
  if (typeof reason !== 'string' || reason === '') throw new RecordInvalid('the marker has no reason');
  return { sha, reason };
}

function parseScope(value: Record<string, unknown>, at: string): Pick<Run, 'commits' | 'range'> {
  const { commits, range } = value;
  if (commits !== undefined && range !== undefined) throw new RecordInvalid(`${at}: names both commits and a range`);
  if (commits === undefined && range === undefined) throw new RecordInvalid(`${at}: names neither commits nor a range`);
  if (range !== undefined) {
    if (typeof range !== 'string' || !RANGE.test(range))
      throw new RecordInvalid(`${at}: range ${JSON.stringify(range)} is not <sha>..<sha>`);
    return { range };
  }
  if (!Array.isArray(commits) || commits.length === 0 || !commits.every((c) => typeof c === 'string' && SHA.test(c)))
    throw new RecordInvalid(`${at}: commits is not a non-empty list of 7 to 40 lowercase hex digits`);
  return { commits: commits as string[] };
}

function parseRun(value: unknown, index: number): Run {
  const at = `run ${String(index + 1)}`;
  if (!isObject(value)) throw new RecordInvalid(`${at}: is not an object`);
  const extra = unknownKey(value, RUN_KEYS);
  if (extra !== undefined) throw new RecordInvalid(`${at}: has an unknown key "${extra}"`);
  const { loop, date, result, report, debt } = value;
  if (loop !== 'code-review' && loop !== 'unit-tests')
    throw new RecordInvalid(`${at}: loop ${JSON.stringify(loop)} is not code-review or unit-tests`);
  const scope = parseScope(value, at);
  if (typeof date !== 'string' || !DATE.test(date))
    throw new RecordInvalid(`${at}: date ${JSON.stringify(date)} is not YYYY-MM-DD`);
  if (typeof result !== 'string' || !RESULTS.has(result))
    throw new RecordInvalid(`${at}: result ${JSON.stringify(result)} is not converged, capped or not converged`);
  if (typeof report !== 'string' || report === '') throw new RecordInvalid(`${at}: has no report path`);
  if (debt !== undefined && (typeof debt !== 'string' || !DEBT.test(debt)))
    throw new RecordInvalid(`${at}: debt ${JSON.stringify(debt)} is not D<number>`);
  return {
    loop,
    ...scope,
    date,
    result: result as Run['result'],
    report,
    ...(debt === undefined ? {} : { debt }),
  };
}

/** Reads sdlc/long-reviews.json's text; throws {@link RecordInvalid} naming the first thing wrong. */
export function parseRecord(text: string): LongReviews {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new RecordInvalid(`the record is not JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isObject(value)) throw new RecordInvalid('the record is not an object');
  const extra = unknownKey(value, new Set(['marker', 'runs']));
  if (extra !== undefined) throw new RecordInvalid(`the record has an unknown key "${extra}"`);
  const marker = parseMarker(value['marker']);
  const runs = value['runs'];
  if (!Array.isArray(runs)) throw new RecordInvalid('the record has no runs list');
  return { marker, runs: runs.map((run, index) => parseRun(run, index)) };
}

/** The digits git abbreviates a listed sha to. */
const ABBREV = 9;
const RECORD = '\x1e';
const FIELD = '\x1f';

/** The full shas of the commits a run names, each resolved by git, which throws on one it cannot find. */
function runShas(git: GitRunner, run: Run): string[] {
  if (run.range !== undefined)
    return git(['rev-list', run.range])
      .split('\n')
      .filter((line) => line !== '');
  return (run.commits ?? []).map((sha) => git(['rev-parse', '--verify', '--end-of-options', `${sha}^{commit}`]).trim());
}

/** The loops each commit's recorded runs have paid, by full sha. */
function paidLoops(git: GitRunner, runs: readonly Run[]): Map<string, Set<Loop>> {
  const paid = new Map<string, Set<Loop>>();
  for (const run of runs) {
    if (run.result === 'not converged') continue;
    const loop: Loop = run.loop === 'code-review' ? 'code' : 'unit-tests';
    for (const sha of runShas(git, run)) paid.set(sha, (paid.get(sha) ?? new Set<Loop>()).add(loop));
  }
  return paid;
}

/** One commit of `git log`'s output in the format {@link owedReviews} asks for. */
function parseCommit(text: string): Omit<OwedCommit, 'groups' | 'loops'> {
  const [head = '', ...names] = text.split('\n');
  const [sha, short, date, subject] = head.split(FIELD);
  if (sha === undefined || short === undefined || date === undefined || subject === undefined)
    throw new Error(`git log gave a commit header this tool cannot read: ${JSON.stringify(head)}`);
  const quoted = names.find((name) => name.startsWith('"'));
  if (quoted !== undefined) throw new Error(`git log quoted the path ${quoted} of ${sha}, which this tool cannot read`);
  const paths = names.filter((name) => name !== '' && isCodePath(name)).sort(byCodeUnit);
  return { sha, short, date, subject, paths };
}

/** Every commit after the record's marker that owes a long loop, newest first. */
export function owedReviews(git: GitRunner, record: LongReviews): Owed {
  const shown = git([
    'show',
    '-s',
    `--abbrev=${String(ABBREV)}`,
    `--format=%H${FIELD}%h${FIELD}%cs`,
    '--end-of-options',
    `${record.marker.sha}^{commit}`,
  ]);
  const [sha = '', short = '', date = ''] = shown.trim().split(FIELD);
  if (git(['merge-base', sha, 'HEAD']).trim() !== sha) throw new Error(`the marker ${sha} is not an ancestor of HEAD`);
  const paid = paidLoops(git, record.runs);
  const log = git([
    '-c',
    'core.quotePath=false',
    'log',
    '--no-merges',
    '--no-renames',
    '--name-only',
    `--abbrev=${String(ABBREV)}`,
    `--format=${RECORD}%H${FIELD}%h${FIELD}%cs${FIELD}%s`,
    `${sha}..HEAD`,
  ]);
  const commits = log
    .split(RECORD)
    .slice(1)
    .map(parseCommit)
    .map((commit) => {
      const done = paid.get(commit.sha);
      const loops = codeLoops(commit.paths).filter((loop) => done?.has(loop) !== true);
      return { ...commit, groups: groupPaths(commit.paths), loops };
    })
    .filter((commit) => commit.loops.length > 0);
  return { marker: { sha, short, date }, commits };
}

/** The longest subject shown in the text form; a longer one is cut and ends in an ellipsis. */
const SUBJECT_MAX = 72;
const LOOPS_WIDTH = 10;

const LOOP_LABEL: Readonly<Record<string, string>> = {
  code: 'code',
  'unit-tests': 'unit',
  'code,unit-tests': 'code+unit',
};

/** The text form: a summary line, then one line per commit — sha, date, loops owed, subject, then its groups. */
export function formatText(owed: Owed): string {
  const since = `${owed.marker.short} (${owed.marker.date})`;
  if (owed.commits.length === 0) return `reviews:owed: no commit since ${since} owes a long loop\n`;
  const code = owed.commits.filter((c) => c.loops.includes('code')).length;
  const unit = owed.commits.filter((c) => c.loops.includes('unit-tests')).length;
  const lines = owed.commits.map((c) => {
    const subject = c.subject.length > SUBJECT_MAX ? `${c.subject.slice(0, SUBJECT_MAX - 1)}…` : c.subject;
    const groups = c.groups.map((g) => `${g.group} ${String(g.files)}`).join(', ');
    return `${c.short} ${c.date} ${(LOOP_LABEL[c.loops.join(',')] ?? '').padEnd(LOOPS_WIDTH)} ${subject} | ${groups}`;
  });
  const many = owed.commits.length !== 1;
  const counted = `${String(owed.commits.length)} ${many ? 'commits' : 'commit'} since ${since} ${many ? 'owe' : 'owes'}`;
  return [
    `reviews:owed: ${counted} a long loop: ${String(code)} code review, ${String(unit)} unit-test review`,
    ...lines,
    '',
  ].join('\n');
}

/** What the command reads and writes: the list, read only once the arguments are good, and its two streams. */
export interface CommandIo {
  readonly owed: () => Owed;
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
}

/**
 * The command line (`npm run reviews:owed [-- --json]`): the list as text, or with `--json` as indented JSON, and exit
 * 0; any other argument is named on standard error, nothing is read, and the exit is 2. A failure to read throws.
 */
export function runCommand(args: readonly string[], io: CommandIo): number {
  const unknown = args.filter((arg) => arg !== '--json');
  if (unknown.length > 0) {
    io.err(`reviews:owed: unknown argument ${unknown.join(' ')}; the only one is --json`);
    return 2;
  }
  const owed = io.owed();
  io.out(args.includes('--json') ? `${JSON.stringify(owed, null, 2)}\n` : formatText(owed));
  return 0;
}

/**
 * The handler of the command's standard output failing. A reader that closed the pipe early (`reviews:owed | head`)
 * is no failure of the command: it exits 0. Any other error is thrown as it is.
 */
export function outputFailed(error: Error, exit: (code: number) => void): void {
  if ('code' in error && error.code === 'EPIPE') {
    exit(0);
    return;
  }
  throw error;
}

/** The output git may print for the longest log this reads: half a gigabyte. */
const MAX_BUFFER = 536_870_912;

type Spawn = (
  file: string,
  args: readonly string[],
  options: SpawnSyncOptionsWithStringEncoding,
) => SpawnSyncReturns<string>;

/** A {@link GitRunner} for the repository at `root`: each call bounded by `boundMs`, killed past it, and loud. */
export function gitRunner(root: string, boundMs: number, spawn: Spawn): GitRunner {
  return (args) => {
    const command = `git ${args.join(' ')}`;
    const result = spawn('git', args, {
      cwd: root,
      encoding: 'utf8',
      timeout: boundMs,
      killSignal: 'SIGKILL',
      maxBuffer: MAX_BUFFER,
    });
    if (result.error !== undefined) {
      if ('code' in result.error && result.error.code === 'ETIMEDOUT')
        throw new Error(`${command} ran past its ${String(boundMs)} ms bound and was killed`, { cause: result.error });
      throw new Error(`${command} failed: ${result.error.message}`, { cause: result.error });
    }
    if (result.signal !== null) throw new Error(`${command} was killed by ${result.signal}`);
    if (result.status !== 0) throw new Error(`${command} exited ${String(result.status)}: ${result.stderr.trim()}`);
    return result.stdout;
  };
}
