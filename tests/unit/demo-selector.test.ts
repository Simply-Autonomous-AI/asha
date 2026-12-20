// The gate's demo selector (docs/plans/archive/demo-selector.md; orchestration-patterns
// R11(b)–(e), A8), run for real against temporary git repositories: which demos a
// change touches, when the last green gate is a base and when it is not, the
// selection record and its reading by repeats 2 and 3, the environment
// fingerprint, and the `demos:select` entry. Every git command is real, in one
// pinned environment; the fingerprint is faked except in its own tests, which
// fake the runner. A test whose subject is gate.json's contents, not git, reads
// one repository prepared once and shared read-only, git answering the record it
// gives; a fixture of its own is made only where the test changes the tree.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { ManifestInvalid, type Demo } from '../../evals/patterns/manifest.js';
import { main } from '../../evals/patterns/select.js';
import {
  COMMAND_TIMEOUT_MS,
  GIT_OVERRIDES,
  RESULTS_PATHS,
  SELECTION,
  SelectionFailed,
  SelectionUnusable,
  computeSelection,
  environmentFingerprint,
  nodeFileOps,
  parseSelection,
  select,
  suitesForRepeat,
  type FileOps,
  type Fingerprint,
  type SelectionRecord,
} from '../../evals/patterns/selection.js';
import { treeDigest } from '../../src/daemon/model-store/index.js';
import { parseCatalogueEntry } from '../../src/daemon/definitions/index.js';
import {
  CommandNotFound,
  CommandTimedOut,
  ExecCommandRunner,
  type CommandResult,
  type CommandRunner,
  type RunOptions,
  type StreamResult,
} from '../../src/daemon/process/index.js';
import { present } from '../../src/shared/assert-present.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { FakeRunner, fail, ok } from '../helpers/fakes.js';
import { writeLadderedDemoTree } from '../helpers/ladders.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

const FAKE: Fingerprint = {
  node: 'v22.13.1',
  llamaServer: 'version: 0.5.0 (build 11146, commit 7fe450e19)',
  colima: 'colima version 0.10.3',
  docker: 'Server: Docker Engine - Community',
  npmInstall: 'a'.repeat(64),
  models: { 'qwen3-8b-q4_k_m': 'sha256-abc' },
};

const DEMOS = [
  { pattern: 'P1', team: 'alpha', page: 'docs/patterns/p01-alpha.md', suite: 'tests/agents/p01-alpha.test.ts' },
  { pattern: 'P2', team: 'beta', page: 'docs/patterns/p02-beta.md', suite: 'tests/agents/p02-beta.test.ts' },
  { pattern: 'P3', team: 'gamma', page: 'docs/patterns/p03-gamma.md', suite: 'tests/agents/p03-gamma.test.ts' },
];

const GATE = 'tests/agents/results/gate.json';
const P01_RESULTS = 'tests/agents/results/p01-alpha.json';
const P01_TEXT = '{"suite":"p01-alpha"}\n';
const THROUGH_A_LINK = "a change reached through a link is reported under its target's path";

/** Fixtures one test owns, removed after it; and those prepared once for the file, removed after it. */
const roots: string[] = [];
const lasting: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function write(root: string, path: string, text: string): void {
  mkdirSync(join(root, path, '..'), { recursive: true });
  writeFileSync(join(root, path), text);
}

function sh(root: string, ...args: string[]): string {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/** The fixture's HEAD commit, as git reads it. */
const headOf = (root: string): string => sh(root, 'rev-parse', 'HEAD').trim();

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/** The message JSON.parse gives this text: the platform's own, which the selector passes on. */
function syntaxError(text: string): string {
  try {
    JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return error.message;
    throw error;
  }
  throw new Error(`${text} parses`);
}

/**
 * Asserts `promise` rejects with an error of exactly `expected`'s class, its name and whole message, and its cause when
 * `expected` has one.
 */
async function expectRejection(promise: Promise<unknown>, expected: Error): Promise<void> {
  const error: unknown = await promise.then(
    (value: unknown) => {
      throw new Error(`expected a rejection with ${expected.message}, but it resolved to ${JSON.stringify(value)}`);
    },
    (e: unknown) => e,
  );
  expect(Object.getPrototypeOf(error)).toBe(Object.getPrototypeOf(expected));
  expect(error).toEqual(expected);
}

interface Fixture {
  readonly root: string;
  /** The commit the green gate ran at: gate.json's `commit`. */
  readonly base: string;
}

/**
 * A repository with three demos A, B, C (alpha, beta, gamma), their pages, renders, diagrams, suites and teams, an
 * unlisted team, a catalogue page, shared files and results files, committed as the base. Built once for this file, in
 * the first beforeAll, and copied: a fixture costs a copy, not a dozen git commands.
 */
let template: Fixture | undefined;

function baseRepository(): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'asha-selector-template-')));
  lasting.push(root);
  sh(root, 'init', '-q', '-b', 'main');
  sh(root, 'config', 'user.email', 'selector@example.invalid');
  sh(root, 'config', 'user.name', 'selector');
  sh(root, 'config', 'commit.gpgsign', 'false');
  write(root, 'tests/agents/patterns/demos.json', `${JSON.stringify(DEMOS, null, 2)}\n`);
  for (const d of DEMOS) {
    write(root, d.page, `# ${d.pattern}\n`);
    write(root, d.page.replace(/\.md$/, '.html'), '<p>render</p>\n');
    write(root, d.suite, '// suite\n');
    write(root, `teams/${d.team}/team.json`, '{}\n');
    write(root, `teams/${d.team}/guide.md`, 'guide\n');
  }
  write(root, 'docs/patterns/p02-beta.svg', '<svg/>\n');
  write(root, 'docs/patterns/p02-beta-flow.svg', '<svg/>\n');
  write(root, 'docs/patterns/index.md', '# Patterns\n');
  write(root, 'docs/other/page.md', '# Other\n');
  write(root, 'teams/unlisted/team.json', '{}\n');
  write(root, 'src/x.ts', 'export {};\n');
  write(root, 'images/hello/image.json', '{}\n');
  write(root, P01_RESULTS, P01_TEXT);
  write(root, 'evals/routing/results/q.json', '{}\n');
  write(root, '.gitignore', 'ignored/\n');
  sh(root, 'add', '-A');
  sh(root, 'commit', '-qm', 'base');
  return { root, base: headOf(root) };
}

/** A copy of `from` in a temporary folder of its own, removed after the test (or after the file, for `lasting`). */
function copyOf(from: Fixture, owner: string[] = roots): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'asha-selector-')));
  owner.push(root);
  cpSync(from.root, root, { recursive: true });
  return { root, base: from.base };
}

/** The green gate's record naming `base`, with the test's fake fingerprint and the sha256 of the results file it checked; `over` overrides its fields. */
const gateRecord = (base: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  commit: base,
  dirty: false,
  mode: 'check',
  environment: FAKE,
  results: { [P01_RESULTS]: sha256(P01_TEXT) },
  ...over,
});

/**
 * The base repository, then a commit holding the green gate's record (`gateRecord`, `gate` overriding its fields), as
 * the agent suite commits it; `null` leaves the record out and commits nothing.
 */
function fixture(gate: Record<string, unknown> | null = {}, owner: string[] = roots): Fixture {
  const copy = copyOf(present(template, 'the base repository, built in beforeAll'), owner);
  if (gate !== null) {
    write(copy.root, GATE, `${JSON.stringify(gateRecord(copy.base, gate), null, 2)}\n`);
    sh(copy.root, 'add', '-A');
    sh(copy.root, 'commit', '-qm', 'gate results');
  }
  return copy;
}

/** The fixture shared read-only by the tests that only replace what git reads: its HEAD, and a commit off its history. */
interface Shared extends Fixture {
  readonly head: string;
  /** A commit git holds that is not an ancestor of HEAD: the base's tree, committed with no parent. */
  readonly orphan: string;
}
let shared: Shared | undefined;

function sharedRepository(): Shared {
  const { root, base } = fixture({}, lasting);
  const orphan = sh(root, 'commit-tree', `${base}^{tree}`, '-m', 'orphan').trim();
  return { root, base, head: headOf(root), orphan };
}

const theShared = (): Shared => present(shared, 'the shared repository, built in beforeAll');

/**
 * Every git this file starts — the fixtures' own, and the selector's through ExecCommandRunner, which hands the
 * process's environment on — runs in one pinned environment (the unit-test review, R1-REL-004): the C locale, so git's
 * messages, which the selector copies into baseDetail, are the same bytes on every machine; no system or global git
 * config, no XDG config and a HOME of its own, so no user's hooks, excludes file or templates change what a fixture
 * commits or a listing shows; and no inherited GIT_* variable, so no GIT_DIR or GIT_INDEX_FILE points a command at
 * another repository. The base repository is built here too, so no test's duration carries it.
 */
beforeAll(() => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'asha-selector-home-')));
  lasting.push(home);
  for (const name of Object.keys(process.env)) if (name.startsWith('GIT_')) vi.stubEnv(name, undefined);
  vi.stubEnv('LC_ALL', 'C');
  vi.stubEnv('LANG', 'C');
  vi.stubEnv('LANGUAGE', undefined);
  vi.stubEnv('HOME', home);
  vi.stubEnv('XDG_CONFIG_HOME', undefined);
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
  template = baseRepository();
  shared = sharedRepository();
});
afterAll(() => {
  vi.unstubAllEnvs();
  for (const dir of lasting.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A call's replaced result, given its arguments: a result, an error to throw, or `undefined` to run it for real. */
type Answer = (args: readonly string[]) => CommandResult | Error | undefined;

/** A runner that runs every command for real and records each call; `answer` may replace a call's result. */
class RecordingRunner implements CommandRunner {
  readonly calls: { command: string; args: readonly string[]; options: RunOptions }[] = [];
  constructor(private readonly answer: Answer = () => undefined) {}
  async run(command: string, args: readonly string[], options: RunOptions): Promise<CommandResult> {
    this.calls.push({ command, args, options });
    const replaced = this.answer(args);
    if (replaced instanceof Error) throw replaced;
    if (replaced !== undefined) return replaced;
    return new ExecCommandRunner().run(command, args, options);
  }

  /** The selector never streams a command; a call here is a defect the test should see. */
  stream(command: string): Promise<StreamResult> {
    return Promise.reject(new Error(`RecordingRunner: the selector streamed ${command}`));
  }

  /** Each git call's own arguments, after `-C <root>` and the selector's config overrides. */
  git(): (readonly string[])[] {
    return this.calls.map((c) => gitArgs(c.args));
  }
}

/** A git call's own arguments, after `-C <root>` and the selector's config overrides. */
const gitArgs = (args: readonly string[]): readonly string[] => args.slice(2 + GIT_OVERRIDES.length);

interface Run {
  readonly record: SelectionRecord;
  /** The demos of each call of the fingerprint, in order. */
  readonly fingerprinted: readonly (readonly Demo[])[];
}

async function selectIn(
  root: string,
  options: { mode?: 'check' | 'full'; fingerprint?: Fingerprint; runner?: CommandRunner; files?: FileOps } = {},
): Promise<Run> {
  const fingerprinted: (readonly Demo[])[] = [];
  const record = await select({
    root,
    mode: options.mode ?? 'check',
    runner: options.runner ?? new ExecCommandRunner(),
    fingerprint: (demos) => {
      fingerprinted.push(demos);
      return Promise.resolve(options.fingerprint ?? FAKE);
    },
    files: options.files ?? nodeFileOps,
  });
  return { record, fingerprinted };
}

/** A runner in the shared repository: git answers its read of gate.json at HEAD with `gate` (unless null), and any call `answer` replaces (given git's own arguments); every other call is real. */
function sharedRunner(gate: string | null, answer: Answer = () => undefined): RecordingRunner {
  return new RecordingRunner(
    (args) =>
      answer(gitArgs(args)) ??
      (gate !== null && gitArgs(args).join(' ') === `cat-file blob HEAD:${GATE}` ? ok(gate) : undefined),
  );
}

/** The selection computed — nothing written — in the shared repository, through `runner`. */
async function computeIn(runner: CommandRunner, fingerprint: Fingerprint = FAKE): Promise<Run> {
  const fingerprinted: (readonly Demo[])[] = [];
  const record = await computeSelection({
    root: theShared().root,
    mode: 'check',
    runner,
    fingerprint: (demos) => {
      fingerprinted.push(demos);
      return Promise.resolve(fingerprint);
    },
    files: nodeFileOps,
  });
  return { record, fingerprinted };
}

/** `computeIn` through `sharedRunner(gate, options.answer)`, with the runner, to read its calls. */
async function computeShared(
  gate: string | null,
  options: { fingerprint?: Fingerprint; answer?: Answer } = {},
): Promise<Run & { readonly runner: RecordingRunner }> {
  const runner = sharedRunner(gate, options.answer);
  return { ...(await computeIn(runner, options.fingerprint)), runner };
}

/** gate.json's text naming the shared repository's base, `over` overriding its fields. */
const gateText = (over: Record<string, unknown> = {}): string => JSON.stringify(gateRecord(theShared().base, over));

/** The git calls before the base's results are read: the work tree, HEAD, and gate.json listed and read at HEAD. */
const READ_GATE: readonly (readonly string[])[] = [
  ['rev-parse', '--show-toplevel'],
  ['rev-parse', '--verify', 'HEAD'],
  ['ls-tree', '-z', 'HEAD', '--', GATE],
  ['cat-file', 'blob', `HEAD:${GATE}`],
];

/**
 * Every git call of a check against `base`, in order (R6, R2): READ_GATE, the base's results read, its ancestry, then
 * the listings. A failing call is the last one run, so a case asserts the prefix ending at it (the fail-closed contract,
 * selection.ts: a git command that fails stops the step).
 */
const checkCalls = (base: string): (readonly string[])[] => [
  ...READ_GATE,
  ['cat-file', 'blob', `HEAD:${P01_RESULTS}`],
  ['merge-base', '--is-ancestor', base, 'HEAD'],
  ['diff', '--name-only', '--no-renames', '-z', base],
  ['diff', '--name-only', '--no-renames', '-z', 'HEAD'],
  ['ls-files', '--others', '--exclude-per-directory=.gitignore', '-z'],
  ['ls-files', '--others', '-z', '--', ':(glob)**/.gitignore', 'teams/', 'docs/patterns/', 'tests/agents/'],
  ['ls-files', '-v', '-z'],
];

/** `checkCalls(base)` up to and including the first call whose arguments are `last`. */
function callsThrough(base: string, last: readonly string[]): (readonly string[])[] {
  const calls = checkCalls(base);
  const at = calls.findIndex((c) => c.join(' ') === last.join(' '));
  if (at < 0) throw new Error(`git ${last.join(' ')} is not a call of the check`);
  return calls.slice(0, at + 1);
}

/** One demo's line of a selection: `[repeats, reason]`. */
type Line = readonly [1 | 3, string];

/** Each of A, B and C with the same line. */
const all = (line: Line): Line[] => [line, line, line];
const untouched: Line = [1, 'untouched'];

/** The whole record of a check against `base`: A's, B's and C's lines, each `[repeats, reason]`. */
function againstBase(root: string, base: string, changed: readonly string[], lines: readonly Line[]): SelectionRecord {
  return {
    commit: headOf(root),
    mode: 'check',
    base,
    baseReason: 'last green gate',
    baseDetail: null,
    changed,
    demos: lines.map(([repeats, reason], i) => {
      const demo = present(DEMOS[i], `DEMOS[${String(i)}]`);
      return { pattern: demo.pattern, suite: demo.suite, repeats, reason };
    }),
  };
}

/** The whole record of a check with no base: every demo three times, for `why`, with `detail`. */
const noBaseRecord = (commit: string, why: string, detail: string): SelectionRecord => ({
  commit,
  mode: 'check',
  base: null,
  baseReason: `no-base: ${why}`,
  baseDetail: detail,
  changed: null,
  demos: DEMOS.map((d) => ({ pattern: d.pattern, suite: d.suite, repeats: 3, reason: `no-base: ${why}` })),
});

describe('which demos a change touches (orchestration-patterns A8 cases 1–8, 15)', () => {
  it('(1) a file in teams/alpha/ repeats only A, own', async () => {
    const { root, base } = fixture();
    write(root, 'teams/alpha/guide.md', 'changed\n');
    expect((await selectIn(root)).record).toEqual(
      againstBase(root, base, ['teams/alpha/guide.md', GATE], [[3, 'own: teams/alpha/guide.md'], untouched, untouched]),
    );
  });

  it.each([
    'docs/patterns/p02-beta.md',
    'docs/patterns/p02-beta.html',
    'docs/patterns/p02-beta.svg',
    'docs/patterns/p02-beta-flow.svg',
  ])("(2) B's page, its render, or a diagram, %s, repeats only B", async (path) => {
    const { root, base } = fixture();
    write(root, path, 'changed\n');
    expect((await selectIn(root)).record, path).toEqual(
      againstBase(root, base, [path, GATE], [untouched, [3, `own: ${path}`], untouched]),
    );
  });

  it('(3) a file under src/ repeats every demo, shared', async () => {
    const { root, base } = fixture();
    write(root, 'src/x.ts', 'export const x = 1;\n');
    expect((await selectIn(root)).record).toEqual(
      againstBase(root, base, ['src/x.ts', GATE], all([3, 'shared: src/x.ts'])),
    );
  });

  it.each([
    ['docs/other/page.md', ['docs/other/page.md', GATE]],
    [P01_RESULTS, [GATE, P01_RESULTS]],
    ['evals/routing/results/q.json', ['evals/routing/results/q.json', GATE]],
    ['docs/patterns/videos/p02-beta.webm', ['docs/patterns/videos/p02-beta.webm', GATE]],
    ['docs/patterns/videos/p02-beta.json', ['docs/patterns/videos/p02-beta.json', GATE]],
  ])(
    '(4) %s, outside docs/patterns/, under a results path, or a video or its sidecar (demo-videos R11), touches no demo',
    async (path, changed) => {
      const { root, base } = fixture();
      write(root, path, 'changed\n');
      expect((await selectIn(root)).record, path).toEqual(againstBase(root, base, changed, all(untouched)));
    },
  );

  it('(5) an untracked new file under images/ repeats every demo', async () => {
    const { root, base } = fixture();
    write(root, 'images/hello/new.txt', 'new\n');
    expect((await selectIn(root)).record).toEqual(
      againstBase(root, base, ['images/hello/new.txt', GATE], all([3, 'shared: images/hello/new.txt'])),
    );
  });

  it.each([
    ['committed', true],
    ['staged', false],
  ] as const)("(6) a move from A's folder to B's, %s, repeats both, own", async (_, commit) => {
    const { root, base } = fixture();
    sh(root, 'mv', 'teams/alpha/guide.md', 'teams/beta/moved.md');
    if (commit) sh(root, 'commit', '-qm', 'move');
    expect((await selectIn(root)).record).toEqual(
      againstBase(
        root,
        base,
        ['teams/alpha/guide.md', 'teams/beta/moved.md', GATE],
        [[3, 'own: teams/alpha/guide.md'], [3, 'own: teams/beta/moved.md'], untouched],
      ),
    );
  });

  it('(6) a committed move from A to B undone by a staged move back repeats both: only the diff against HEAD sees it', async () => {
    const { root, base } = fixture();
    sh(root, 'mv', 'teams/alpha/guide.md', 'teams/beta/moved.md');
    sh(root, 'commit', '-qm', 'move');
    sh(root, 'mv', 'teams/beta/moved.md', 'teams/alpha/guide.md');
    expect((await selectIn(root)).record).toEqual(
      againstBase(
        root,
        base,
        ['teams/alpha/guide.md', 'teams/beta/moved.md', GATE],
        [[3, 'own: teams/alpha/guide.md'], [3, 'own: teams/beta/moved.md'], untouched],
      ),
    );
  });

  it("(7) a file deleted from A's folder repeats A", async () => {
    const { root, base } = fixture();
    rmSync(join(root, 'teams/alpha/guide.md'));
    expect((await selectIn(root)).record).toEqual(
      againstBase(root, base, ['teams/alpha/guide.md', GATE], [[3, 'own: teams/alpha/guide.md'], untouched, untouched]),
    );
  });

  it.each(['teams/unlisted/team.json', 'docs/patterns/index.md'])(
    '(8) %s, a team folder no demo lists or the catalogue page, repeats every demo, shared',
    async (path) => {
      const { root, base } = fixture();
      write(root, path, 'changed\n');
      expect((await selectIn(root)).record, path).toEqual(
        againstBase(root, base, [path, GATE], all([3, `shared: ${path}`])),
      );
    },
  );

  it("(15) a sibling folder sharing team A's name as a prefix is shared, not A's", async () => {
    const { root, base } = fixture();
    write(root, 'teams/alphax/team.json', '{}\n');
    expect((await selectIn(root)).record).toEqual(
      againstBase(root, base, ['teams/alphax/team.json', GATE], all([3, 'shared: teams/alphax/team.json'])),
    );
  });

  it('a demo touched by an own path and a shared path gives own', async () => {
    const { root, base } = fixture();
    write(root, 'teams/gamma/guide.md', 'changed\n');
    write(root, 'src/x.ts', 'changed\n');
    expect((await selectIn(root)).record).toEqual(
      againstBase(
        root,
        base,
        ['src/x.ts', 'teams/gamma/guide.md', GATE],
        [
          [3, 'shared: src/x.ts'],
          [3, 'shared: src/x.ts'],
          [3, 'own: teams/gamma/guide.md'],
        ],
      ),
    );
  });

  it("nothing changed since the base but the gate's own results: every demo once", async () => {
    const { root, base } = fixture();
    const { record, fingerprinted } = await selectIn(root);
    expect(record).toEqual(
      againstBase(
        root,
        base,
        [GATE],
        [
          [1, 'untouched'],
          [1, 'untouched'],
          [1, 'untouched'],
        ],
      ),
    );
    // R7: the fingerprint is of the manifest's demos, exactly.
    expect(fingerprinted).toEqual([DEMOS]);
  });
});

describe('the base (orchestration-patterns A8 case 9; demo-selector R6)', () => {
  it('no gate.json at HEAD gives 3, 3, 3 and no-base: no-record, computing no fingerprint', async () => {
    const { root } = fixture(null);
    const { record, fingerprinted } = await selectIn(root);
    expect(record).toEqual(noBaseRecord(headOf(root), 'no-record', `HEAD holds no ${GATE}`));
    expect(fingerprinted).toEqual([]);
  });

  it('reads gate.json from HEAD, never from the working tree', async () => {
    const { root, base } = fixture(null);
    write(root, GATE, JSON.stringify(gateRecord(base)));
    const { record } = await selectIn(root);
    expect(record).toEqual(noBaseRecord(headOf(root), 'no-record', `HEAD holds no ${GATE}`));
  });

  // R6 check 2, then 3 and 4, in that order: each refusal's reason and whole detail (A2(f)), with the git calls made —
  // a commit that is not 40 hex is never passed to git, and a dirty record is refused before its results are read.
  it.each([
    {
      name: 'a commit that is not 40 hex (HEAD~1)',
      text: () => gateText({ commit: 'HEAD~1' }),
      why: 'unreadable',
      detail: () => `${GATE}: commit is not 40 lowercase hex characters`,
      reads: [],
    },
    {
      name: 'a commit naming HEAD itself',
      text: () => gateText({ commit: theShared().head }),
      why: 'unreadable',
      detail: () => `${GATE}: commit is HEAD itself, which cannot hold a record of itself`,
      reads: [],
    },
    {
      name: 'a record that does not parse',
      text: () => '{ not json',
      why: 'unreadable',
      detail: () => `${GATE} is not JSON: ${syntaxError('{ not json')}`,
      reads: [],
    },
    {
      name: 'a record that is a list',
      text: () => '[]',
      why: 'unreadable',
      detail: () => `${GATE} is not an object`,
      reads: [],
    },
    {
      name: 'a string dirty',
      text: () => gateText({ dirty: 'false' }),
      why: 'unreadable',
      detail: () => `${GATE}: dirty is not a boolean`,
      reads: [],
    },
    {
      name: 'an environment that is a list',
      text: () => gateText({ environment: [] }),
      why: 'unreadable',
      detail: () => `${GATE}: environment is not an object`,
      reads: [],
    },
    {
      name: 'an empty results map',
      text: () => gateText({ results: {} }),
      why: 'unreadable',
      detail: () => `${GATE}: results is not a non-empty object of results files and their sha256`,
      reads: [],
    },
    {
      name: 'a results hash that is not a sha256',
      text: () => gateText({ results: { [P01_RESULTS]: 'x' } }),
      why: 'unreadable',
      detail: () => `${GATE}: results["${P01_RESULTS}"] is not a sha256`,
      reads: [],
    },
    {
      name: 'a results path outside the results paths',
      text: () => gateText({ results: { 'src/x.ts': 'b'.repeat(64) } }),
      why: 'unreadable',
      detail: () => `${GATE}: results names src/x.ts, outside the results paths`,
      reads: [],
    },
    {
      name: 'a results path climbing out with ..',
      text: () => gateText({ results: { 'tests/agents/results/../../../src/x.ts': 'b'.repeat(64) } }),
      why: 'unreadable',
      detail: () => `${GATE}: results names tests/agents/results/../../../src/x.ts, outside the results paths`,
      reads: [],
    },
    {
      name: 'a dirty record',
      text: () => gateText({ dirty: true }),
      why: 'dirty',
      detail: () => `${GATE} records a dirty tree at ${theShared().base}`,
      reads: [],
    },
    {
      name: 'dirty, a hash not a sha256: that first',
      text: () => gateText({ dirty: true, results: { [P01_RESULTS]: 'x' } }),
      why: 'unreadable',
      detail: () => `${GATE}: results["${P01_RESULTS}"] is not a sha256`,
      reads: [],
    },
    {
      name: 'dirty, results differing: dirty first',
      text: () => gateText({ dirty: true, results: { [P01_RESULTS]: 'b'.repeat(64) } }),
      why: 'dirty',
      detail: () => `${GATE} records a dirty tree at ${theShared().base}`,
      reads: [],
    },
    {
      name: 'a results file HEAD does not hold',
      text: () => gateText({ results: { 'tests/agents/results/gone.json': 'b'.repeat(64) } }),
      why: 'unreadable',
      detail: () => `tests/agents/results/gone.json, which ${GATE} checked, is not at HEAD`,
      reads: ['tests/agents/results/gone.json'],
    },
    {
      name: 'a results file that differs at HEAD',
      text: () => gateText({ results: { [P01_RESULTS]: 'b'.repeat(64) } }),
      why: 'unreadable',
      detail: () => `${P01_RESULTS} at HEAD is not the file ${GATE} checked (sha256 differs)`,
      reads: [P01_RESULTS],
    },
  ])('(d) $name gives 3, 3, 3 and no-base, computing no fingerprint', async ({ text, why, detail, reads }) => {
    const { record, fingerprinted, runner } = await computeShared(text());
    expect(record).toEqual(noBaseRecord(theShared().head, why, detail()));
    expect(fingerprinted).toEqual([]);
    expect(runner.git()).toEqual([...READ_GATE, ...reads.map((path) => ['cat-file', 'blob', `HEAD:${path}`])]);
  });

  it('a recorded environment equal but for its key order, its models too, is the same: canonical JSON (R6 check 5)', async () => {
    const { root, base } = theShared();
    const current = { ...FAKE, models: { 'pico-v2-q8_0': 'absent', 'qwen3-8b-q4_k_m': 'sha256-abc' } };
    // The same values, every object's keys in the opposite order, as another writer might record them.
    const recorded = {
      models: { 'qwen3-8b-q4_k_m': 'sha256-abc', 'pico-v2-q8_0': 'absent' },
      npmInstall: FAKE.npmInstall,
      docker: FAKE.docker,
      colima: FAKE.colima,
      llamaServer: FAKE.llamaServer,
      node: FAKE.node,
    };
    const { record, runner } = await computeShared(gateText({ environment: recorded }), { fingerprint: current });
    expect(record).toEqual(againstBase(root, base, [GATE], all(untouched)));
    // The base used: past the fingerprint to the ancestry check and the listings.
    expect(runner.git()).toEqual([
      ...READ_GATE,
      ['cat-file', 'blob', `HEAD:${P01_RESULTS}`],
      ['merge-base', '--is-ancestor', base, 'HEAD'],
      ['diff', '--name-only', '--no-renames', '-z', base],
      ['diff', '--name-only', '--no-renames', '-z', 'HEAD'],
      ['ls-files', '--others', '--exclude-per-directory=.gitignore', '-z'],
      ['ls-files', '--others', '-z', '--', ':(glob)**/.gitignore', 'teams/', 'docs/patterns/', 'tests/agents/'],
      ['ls-files', '-v', '-z'],
    ]);
  });

  it('an environment that differs gives no-base: environment changed, naming the keys', async () => {
    const { record, fingerprinted, runner } = await computeShared(gateText(), {
      fingerprint: { ...FAKE, node: 'v24.0.0', models: {} },
    });
    expect(record).toEqual(noBaseRecord(theShared().head, 'environment changed', 'differs: models, node'));
    expect(fingerprinted).toEqual([DEMOS]);
    // Checks 1–4 read, then the environment refuses: no ancestry check, no listing.
    expect(runner.git()).toEqual([...READ_GATE, ['cat-file', 'blob', `HEAD:${P01_RESULTS}`]]);
  });

  it('an environment that differs, naming a commit off this history, gives environment changed: check 5 before 6', async () => {
    const { orphan, head } = theShared();
    const { record, fingerprinted, runner } = await computeShared(gateText({ commit: orphan }), {
      fingerprint: { ...FAKE, node: 'v24.0.0' },
    });
    expect(record).toEqual(noBaseRecord(head, 'environment changed', 'differs: node'));
    expect(fingerprinted).toEqual([DEMOS]);
    expect(runner.git()).toEqual([...READ_GATE, ['cat-file', 'blob', `HEAD:${P01_RESULTS}`]]);
  });

  it('(f) an unavailable fingerprint entry refuses the base, even beside an identical record', async () => {
    const unavailable = { ...FAKE, docker: 'unavailable: colima status --profile default --json: exit 1: not running' };
    const { record, fingerprinted, runner } = await computeShared(gateText({ environment: unavailable }), {
      fingerprint: unavailable,
    });
    expect(record).toEqual(
      noBaseRecord(
        theShared().head,
        'environment changed',
        'unavailable: docker (colima status --profile default --json: exit 1: not running)',
      ),
    );
    expect(fingerprinted).toEqual([DEMOS]);
    expect(runner.git()).toEqual([...READ_GATE, ['cat-file', 'blob', `HEAD:${P01_RESULTS}`]]);
  });

  it('a commit that is not an ancestor of HEAD', async () => {
    const { orphan, head } = theShared();
    const { record, runner } = await computeShared(gateText({ commit: orphan }));
    expect(record).toEqual(noBaseRecord(head, 'not-ancestor', `${orphan} is not an ancestor of HEAD`));
    // The base refused at its ancestry: no listing ran.
    expect(runner.git()).toEqual(callsThrough(orphan, ['merge-base', '--is-ancestor', orphan, 'HEAD']));
  });

  it("a commit git does not hold: the detail is git's own line, in the C locale", async () => {
    const unknown = '0123456789abcdef0123456789abcdef01234567';
    const { record, runner } = await computeShared(gateText({ commit: unknown }));
    expect(record).toEqual(
      noBaseRecord(theShared().head, 'unknown-commit', `fatal: Not a valid commit name ${unknown}`),
    );
    expect(runner.git()).toEqual(callsThrough(unknown, ['merge-base', '--is-ancestor', unknown, 'HEAD']));
  });

  it.each([
    {
      name: 'no record',
      run: () => computeShared(null, { answer: (args) => (args[0] === 'ls-tree' ? ok('') : undefined) }),
      calls: [],
    },
    { name: 'a dirty record', run: () => computeShared(gateText({ dirty: true })), calls: [] },
    { name: 'a record passing checks 1–4', run: () => computeShared(gateText()), calls: [DEMOS] },
  ])("(e) $name: the fingerprint is computed only past checks 1–4, of the manifest's demos", async ({ run, calls }) => {
    expect((await run()).fingerprinted).toEqual(calls);
  });

  it('(10) full mode gives every demo 3, full, with no base and no changed files, and writes exactly that', async () => {
    const { root } = fixture();
    write(root, 'src/x.ts', 'changed\n');
    const { record, fingerprinted } = await selectIn(root, { mode: 'full' });
    const expected = {
      commit: headOf(root),
      mode: 'full',
      base: null,
      baseReason: 'full',
      baseDetail: null,
      changed: null,
      demos: DEMOS.map((d) => ({ pattern: d.pattern, suite: d.suite, repeats: 3, reason: 'full' })),
    };
    expect(record).toEqual(expected);
    // A4: the written file's bytes, in full mode too.
    expect(readFileSync(join(root, SELECTION), 'utf8')).toBe(`${JSON.stringify(expected, null, 2)}\n`);
    expect(fingerprinted).toEqual([]);
  });
});

describe("what git hides (demo-selector R2's additions)", () => {
  it('(a) an untracked file under images/ listed in .git/info/exclude is still changed', async () => {
    const { root, base } = fixture();
    write(root, 'images/hello/hidden.txt', 'hidden\n');
    writeFileSync(join(root, '.git/info/exclude'), 'images/hello/hidden.txt\n', { flag: 'a' });
    expect((await selectIn(root)).record).toEqual(
      againstBase(root, base, ['images/hello/hidden.txt', GATE], all([3, 'shared: images/hello/hidden.txt'])),
    );
  });

  it('an untracked file the committed .gitignore ignores is not', async () => {
    const { root, base } = fixture();
    write(root, 'ignored/x.txt', 'x\n');
    expect((await selectIn(root)).record).toEqual(
      againstBase(
        root,
        base,
        [GATE],
        [
          [1, 'untouched'],
          [1, 'untouched'],
          [1, 'untouched'],
        ],
      ),
    );
  });

  it.each([['--skip-worktree'], ['--assume-unchanged']])(
    "(b) a file in A's folder flagged %s and edited repeats A",
    async (flag) => {
      const { root, base } = fixture();
      sh(root, 'update-index', flag, 'teams/alpha/guide.md');
      write(root, 'teams/alpha/guide.md', 'edited behind the flag\n');
      expect(sh(root, 'diff', '--name-only', 'HEAD')).toBe('');
      expect((await selectIn(root)).record).toEqual(
        againstBase(
          root,
          base,
          ['teams/alpha/guide.md', GATE],
          [
            [3, 'own: teams/alpha/guide.md'],
            [1, 'untouched'],
            [1, 'untouched'],
          ],
        ),
      );
    },
  );

  it.each([
    ['diff', '--name-only', '--no-renames', '-z', 'BASE'],
    ['diff', '--name-only', '--no-renames', '-z', 'HEAD'],
    ['ls-files', '--others', '--exclude-per-directory=.gitignore', '-z'],
    ['ls-files', '--others', '-z', '--', ':(glob)**/.gitignore', 'teams/', 'docs/patterns/', 'tests/agents/'],
    ['ls-files', '-v', '-z'],
    ['rev-parse', '--show-toplevel'],
    ['ls-tree', '-z', 'HEAD', '--', GATE],
    ['cat-file', 'blob', `HEAD:${GATE}`],
    ['rev-parse', '--verify', 'HEAD'],
  ])('(c) git %s exiting 128 fails the step naming it, and writes nothing', async (...command) => {
    const { root, base } = fixture();
    const target = command.map((a) => (a === 'BASE' ? base : a));
    const runner = new RecordingRunner((args) =>
      gitArgs(args).join(' ') === target.join(' ') ? fail(128, 'fatal: bad object') : undefined,
    );
    await expectRejection(
      selectIn(root, { runner }),
      new SelectionFailed(`git ${target.join(' ')} exited 128: fatal: bad object`),
    );
    // The calls before the target, then the target, then nothing.
    expect(runner.git()).toEqual(callsThrough(base, target));
    expect(existsSync(join(root, SELECTION))).toBe(false);
  });

  it('(c) an is-ancestor status other than 0, 1 and 128 fails naming it', async () => {
    const { base } = theShared();
    const runner = sharedRunner(gateText(), (args) => (args[0] === 'merge-base' ? fail(129, 'usage') : undefined));
    await expectRejection(
      computeIn(runner),
      new SelectionFailed(`git merge-base --is-ancestor ${base} HEAD exited 129: usage`),
    );
    expect(runner.git()).toEqual(callsThrough(base, ['merge-base', '--is-ancestor', base, 'HEAD']));
  });

  it("(c) a git not found fails with the runner's own error, having run nothing further", async () => {
    const missing = new CommandNotFound('git');
    const runner = sharedRunner(null, () => missing);
    await expect(computeIn(runner)).rejects.toBe(missing);
    expect(runner.git()).toEqual([['rev-parse', '--show-toplevel']]);
  });

  it("(c) a git timing out fails with the runner's own error", async () => {
    const late = new CommandTimedOut('git', ['ls-files'], COMMAND_TIMEOUT_MS);
    const { base } = theShared();
    const runner = sharedRunner(gateText(), (args) => (args[0] === 'ls-files' ? late : undefined));
    await expect(computeIn(runner)).rejects.toBe(late);
    // The first listing timed out; nothing ran after it.
    expect(runner.git()).toEqual(
      callsThrough(base, ['ls-files', '--others', '--exclude-per-directory=.gitignore', '-z']),
    );
  });

  it('(c) runs exactly the git commands of R6 and R2, in order, each in the root, overridden and bounded', async () => {
    const { root, base } = theShared();
    const { runner } = await computeShared(null);
    // Each machine-local setting that could hide a change is overridden on every call, by name (the completion review,
    // finding 2: only core.fileMode's effect is reproducible in a test, so each override is asserted here).
    const git = (...args: string[]): string[] => [
      'git',
      '-C',
      root,
      '-c',
      'core.fileMode=true',
      '-c',
      'core.fsmonitor=false',
      '-c',
      'diff.ignoreSubmodules=none',
      ...args,
    ];
    expect(runner.calls.map((c) => [c.command, ...c.args])).toEqual([
      git('rev-parse', '--show-toplevel'),
      git('rev-parse', '--verify', 'HEAD'),
      git('ls-tree', '-z', 'HEAD', '--', GATE),
      git('cat-file', 'blob', `HEAD:${GATE}`),
      git('cat-file', 'blob', `HEAD:${P01_RESULTS}`),
      git('merge-base', '--is-ancestor', base, 'HEAD'),
      git('diff', '--name-only', '--no-renames', '-z', base),
      git('diff', '--name-only', '--no-renames', '-z', 'HEAD'),
      git('ls-files', '--others', '--exclude-per-directory=.gitignore', '-z'),
      git('ls-files', '--others', '-z', '--', ':(glob)**/.gitignore', 'teams/', 'docs/patterns/', 'tests/agents/'),
      git('ls-files', '-v', '-z'),
    ]);
    expect(runner.calls.map((c) => c.options)).toEqual(Array.from({ length: 11 }, () => ({ timeoutMs: 30_000 })));
  });

  it('a HEAD git prints as other than a commit fails the step', async () => {
    const runner = sharedRunner(null, (args) =>
      args.join(' ') === 'rev-parse --verify HEAD' ? ok('abc\n') : undefined,
    );
    await expectRejection(
      computeIn(runner),
      new SelectionFailed('git rev-parse --verify HEAD printed "abc", not a commit'),
    );
    expect(runner.git()).toEqual([
      ['rev-parse', '--show-toplevel'],
      ['rev-parse', '--verify', 'HEAD'],
    ]);
  });

  it.each([
    {
      name: "a demo's team folder that is a link",
      make: (root: string) => {
        rmSync(join(root, 'teams/alpha'), { recursive: true });
        symlinkSync(join(root, 'docs/other'), join(root, 'teams/alpha'));
        write(root, 'docs/other/team.json', '{}\n');
      },
      what: 'P1: teams/alpha is not a real directory',
    },
    {
      name: 'an untracked link in a team folder',
      make: (root: string) => {
        symlinkSync('../../docs/other/page.md', join(root, 'teams/beta/borrowed.md'));
      },
      what: 'P2: teams/beta/borrowed.md is a symlink',
    },
    {
      name: 'a committed link in a team folder',
      make: (root: string) => {
        symlinkSync('../../docs/other/page.md', join(root, 'teams/beta/borrowed.md'));
        sh(root, 'add', 'teams/beta/borrowed.md');
        sh(root, 'commit', '-qm', 'tracked link');
      },
      what: 'P2: teams/beta/borrowed.md is a symlink',
    },
    {
      name: 'a suite that is a link',
      make: (root: string) => {
        rmSync(join(root, 'tests/agents/p03-gamma.test.ts'));
        symlinkSync(join(root, 'src/x.ts'), join(root, 'tests/agents/p03-gamma.test.ts'));
      },
      what: 'P3: tests/agents/p03-gamma.test.ts is reached through a symlink',
    },
    {
      name: 'a page that is a link',
      make: (root: string) => {
        rmSync(join(root, 'docs/patterns/p02-beta.md'));
        symlinkSync(join(root, 'docs/other/page.md'), join(root, 'docs/patterns/p02-beta.md'));
      },
      what: 'P2: docs/patterns/p02-beta.md is reached through a symlink',
    },
    // A folder above a demo's own paths that is a link (the code review, finding 2).
    ...(
      [
        ['teams', 'P1: teams/alpha is reached through a symlink'],
        ['docs/patterns', 'P1: docs/patterns/p01-alpha.md is reached through a symlink'],
      ] as const
    ).map(([dir, what]) => ({
      name: `${dir}/, above its paths, a link`,
      make: (root: string) => {
        cpSync(join(root, dir), join(root, 'elsewhere'), { recursive: true });
        rmSync(join(root, dir), { recursive: true });
        symlinkSync(join(root, 'elsewhere'), join(root, dir));
      },
      what,
    })),
  ])('(g) $name fails the step naming it', async ({ make, what }) => {
    const { root } = fixture(null);
    make(root);
    await expectRejection(selectIn(root), new SelectionFailed(`${what}; ${THROUGH_A_LINK}`));
  });

  it('a team name that is not a plain folder name fails the step', async () => {
    const { root } = fixture(null);
    write(root, 'teams/_alpha/team.json', '{}\n');
    write(root, 'tests/agents/patterns/demos.json', JSON.stringify([{ ...DEMOS[0], team: '_alpha' }]));
    await expectRejection(selectIn(root), new SelectionFailed('P1: team "_alpha" is not a plain folder name'));
  });

  it('a git work tree other than the root (an inherited GIT_DIR) fails the step', async () => {
    const { root } = theShared();
    const runner = sharedRunner(null, (args) =>
      args.join(' ') === 'rev-parse --show-toplevel' ? ok(`${tmpdir()}\n`) : undefined,
    );
    await expectRejection(
      computeIn(runner),
      new SelectionFailed(`git's work tree is ${tmpdir()}, not ${root} (is GIT_DIR or GIT_WORK_TREE set?)`),
    );
    expect(runner.git()).toEqual([['rev-parse', '--show-toplevel']]);
  });

  it.each([
    {
      name: 'in a team folder',
      files: ['teams/alpha/.gitignore', 'teams/alpha/new-doc.md'],
      changed: ['teams/alpha/.gitignore', 'teams/alpha/new-doc.md', GATE],
      lines: [
        [3, 'own: teams/alpha/.gitignore'],
        [1, 'untouched'],
        [1, 'untouched'],
      ],
    },
    {
      name: 'in a shared folder',
      files: ['images/.gitignore', 'images/hello/new.txt'],
      changed: ['images/.gitignore', GATE],
      lines: [
        [3, 'shared: images/.gitignore'],
        [3, 'shared: images/.gitignore'],
        [3, 'shared: images/.gitignore'],
      ],
    },
  ] as const)(
    'an untracked .gitignore that hides itself and a new file beside it, $name, repeats the demo (the code review, finding 1)',
    async ({ files, changed, lines }) => {
      const { root, base } = fixture();
      const [ignore, beside] = files;
      write(root, ignore, '*\n');
      write(root, beside, 'new\n');
      expect((await selectIn(root)).record).toEqual(againstBase(root, base, changed, lines));
    },
  );

  it('a file in a team folder that the committed .gitignore ignores repeats the demo (finding 12)', async () => {
    const { root, base } = fixture();
    write(root, 'teams/beta/ignored/notes.md', 'notes\n');
    expect((await selectIn(root)).record).toEqual(
      againstBase(
        root,
        base,
        ['teams/beta/ignored/notes.md', GATE],
        [
          [1, 'untouched'],
          [3, 'own: teams/beta/ignored/notes.md'],
          [1, 'untouched'],
        ],
      ),
    );
  });

  it('a mode change hidden by core.fileMode=false repeats the demo (finding 4)', async () => {
    const { root, base } = fixture();
    sh(root, 'config', 'core.fileMode', 'false');
    chmodSync(join(root, 'teams/alpha/guide.md'), 0o755);
    expect(sh(root, 'diff', '--name-only', 'HEAD')).toBe('');
    expect((await selectIn(root)).record).toEqual(
      againstBase(
        root,
        base,
        ['teams/alpha/guide.md', GATE],
        [
          [3, 'own: teams/alpha/guide.md'],
          [1, 'untouched'],
          [1, 'untouched'],
        ],
      ),
    );
  });

  it('a path starting docs but not docs/ is not docs-only', async () => {
    const { root, base } = fixture();
    write(root, 'docsx/a.md', 'x\n');
    expect((await selectIn(root)).record).toEqual(
      againstBase(root, base, ['docsx/a.md', GATE], all([3, 'shared: docsx/a.md'])),
    );
  });
});

describe('the selection record (A8 cases 11, 12, 14; demo-selector R8, R9)', () => {
  it("(11) holds the base, the changed files and each demo's line exactly, and removes the .r2 and .r3 files of the demos selected once", async () => {
    const { root, base } = fixture();
    for (const stem of ['p01-alpha', 'p02-beta', 'p03-gamma'])
      for (const n of [1, 2, 3]) write(root, `tests/agents/results/${stem}.r${String(n)}.json`, '{}\n');
    sh(root, 'add', '-A');
    sh(root, 'commit', '-qm', 'earlier repeats');
    write(root, 'teams/beta/guide.md', 'changed\n');
    await selectIn(root);
    const head = headOf(root);
    const expected = {
      commit: head,
      mode: 'check',
      base,
      baseReason: 'last green gate',
      baseDetail: null,
      changed: [
        'teams/beta/guide.md',
        'tests/agents/results/gate.json',
        'tests/agents/results/p01-alpha.r1.json',
        'tests/agents/results/p01-alpha.r2.json',
        'tests/agents/results/p01-alpha.r3.json',
        'tests/agents/results/p02-beta.r1.json',
        'tests/agents/results/p02-beta.r2.json',
        'tests/agents/results/p02-beta.r3.json',
        'tests/agents/results/p03-gamma.r1.json',
        'tests/agents/results/p03-gamma.r2.json',
        'tests/agents/results/p03-gamma.r3.json',
      ],
      demos: [
        { pattern: 'P1', suite: 'tests/agents/p01-alpha.test.ts', repeats: 1, reason: 'untouched' },
        { pattern: 'P2', suite: 'tests/agents/p02-beta.test.ts', repeats: 3, reason: 'own: teams/beta/guide.md' },
        { pattern: 'P3', suite: 'tests/agents/p03-gamma.test.ts', repeats: 1, reason: 'untouched' },
      ],
    };
    expect(readFileSync(join(root, SELECTION), 'utf8')).toBe(`${JSON.stringify(expected, null, 2)}\n`);
    const left = readdirSync(join(root, 'tests/agents/results')).sort(byCodeUnit);
    expect(left).toEqual([
      'gate.json',
      'p01-alpha.json',
      'p01-alpha.r1.json',
      'p02-beta.r1.json',
      'p02-beta.r2.json',
      'p02-beta.r3.json',
      'p03-gamma.r1.json',
      'selection.json',
    ]);
  });

  it('writes with no base as R8 gives it, and leaves no temporary file', async () => {
    const { root } = fixture(null);
    await selectIn(root);
    const expected = noBaseRecord(headOf(root), 'no-record', `HEAD holds no ${GATE}`);
    // A4: the written bytes, keys in R8's order, in check mode without a base.
    expect(readFileSync(join(root, SELECTION), 'utf8')).toBe(`${JSON.stringify(expected, null, 2)}\n`);
    expect(Object.keys(expected)).toEqual(['commit', 'mode', 'base', 'baseReason', 'baseDetail', 'changed', 'demos']);
    expect(readdirSync(join(root, 'tests/agents/results')).filter((f) => f.startsWith('.'))).toEqual([]);
  });

  /** nodeFileOps with each call recorded in `seen` as `<op> <path…>`; the `failing` op throws `failure` (a write after writing part of its text). */
  function recordedFiles(seen: string[], failing: 'write' | 'rename' | 'remove', failure: Error): FileOps {
    return {
      remove: (path) => {
        seen.push(`remove ${path}`);
        if (failing === 'remove') throw failure;
        nodeFileOps.remove(path);
      },
      write: (path, text) => {
        seen.push(`write ${path}`);
        if (failing !== 'write') {
          nodeFileOps.write(path, text);
          return;
        }
        nodeFileOps.write(path, text.slice(0, 20));
        throw failure;
      },
      rename: (from, to) => {
        seen.push(`rename ${from} ${to}`);
        if (failing === 'rename') throw failure;
        nodeFileOps.rename(from, to);
      },
    };
  }

  it.each([
    ['the write, part written,', 'write', 'ENOSPC: no space left on device'],
    ['the rename', 'rename', 'EXDEV: cross-device link'],
  ] as const)(
    'writes through a rename; when %s fails, the temporary file is removed, no selection written, and the step fails',
    async (_, failing, message) => {
      const { root } = fixture(null);
      const seen: string[] = [];
      const failure = new Error(message);
      await expectRejection(
        selectIn(root, { files: recordedFiles(seen, failing, failure) }),
        new SelectionFailed(`writing ${SELECTION} failed: ${message}`, { cause: failure }),
      );
      const temporary = present(seen[0], 'seen[0]').slice('write '.length);
      // R8: .selection-<pid>-<12 hex>.json beside the record.
      expect(temporary).toMatch(
        new RegExp(`^${join(root, 'tests/agents/results')}/\\.selection-${String(process.pid)}-[0-9a-f]{12}\\.json$`),
      );
      // Every demo three times (no base): nothing to delete before the write; the temporary file removed after it fails.
      expect(seen).toEqual([
        `write ${temporary}`,
        ...(failing === 'rename' ? [`rename ${temporary} ${join(root, SELECTION)}`] : []),
        `remove ${temporary}`,
      ]);
      expect(existsSync(join(root, SELECTION))).toBe(false);
      expect(readdirSync(join(root, 'tests/agents/results')).filter((f) => f.startsWith('.'))).toEqual([]);
    },
  );

  it('a failed rename whose cleanup fails too names both, the cleanup never hiding the cause (R3-RELIABILITY-008)', async () => {
    const { root } = fixture(null);
    const seen: string[] = [];
    const renameError = new Error('EXDEV: cross-device link');
    const removeError = new Error('EACCES: permission denied');
    const files: FileOps = {
      ...nodeFileOps,
      write: (path, text) => {
        seen.push(`write ${path}`);
        nodeFileOps.write(path, text);
      },
      rename: (from, to) => {
        seen.push(`rename ${from} ${to}`);
        throw renameError;
      },
      remove: (path) => {
        seen.push(`remove ${path}`);
        if (path.includes('/.selection-')) throw removeError;
        nodeFileOps.remove(path);
      },
    };
    const failure = await selectIn(root, { files }).then(
      () => undefined,
      (error: unknown) => error,
    );
    const temporary = present(seen[0], 'seen[0]').slice('write '.length);
    // R8: .selection-<pid>-<12 hex>.json beside the record; only the 12 hex are random.
    expect(temporary).toMatch(
      new RegExp(`^${join(root, 'tests/agents/results')}/\\.selection-${String(process.pid)}-[0-9a-f]{12}\\.json$`),
    );
    // No base: nothing deleted before the write; the rename fails, and the temporary file's removal is tried once.
    expect(seen).toEqual([`write ${temporary}`, `rename ${temporary} ${join(root, SELECTION)}`, `remove ${temporary}`]);
    expect(Object.getPrototypeOf(failure)).toBe(SelectionFailed.prototype);
    expect(failure).toEqual(
      new SelectionFailed(
        `writing ${SELECTION} failed: EXDEV: cross-device link; removing its temporary file ${temporary} failed too: EACCES: permission denied`,
        { cause: new AggregateError([renameError, removeError]) },
      ),
    );
    // The cause holds the very two errors thrown, the rename's first, in an AggregateError.
    const cause = (failure as Error).cause;
    expect(cause).toBeInstanceOf(AggregateError);
    const errors = (cause as AggregateError).errors as unknown[];
    expect(errors).toHaveLength(2);
    expect(errors[0]).toBe(renameError);
    expect(errors[1]).toBe(removeError);
    expect(existsSync(join(root, SELECTION))).toBe(false);
  });

  it('a deletion that fails with other than a missing file fails the step with that error, writing nothing', async () => {
    const { root } = fixture();
    const seen: string[] = [];
    const denied = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    await expect(selectIn(root, { files: recordedFiles(seen, 'remove', denied) })).rejects.toBe(denied);
    // Every demo once: the first deletion, P1's .r2, fails, and nothing after it runs.
    expect(seen).toEqual([`remove ${join(root, 'tests/agents/results/p01-alpha.r2.json')}`]);
    expect(existsSync(join(root, SELECTION))).toBe(false);
  });

  it('the repository ignores the temporary files', () => {
    expect(
      execFileSync('git', ['-C', REPO, 'check-ignore', 'tests/agents/results/.selection-1-abcdef012345.json'], {
        encoding: 'utf8',
      }).trim(),
    ).toBe('tests/agents/results/.selection-1-abcdef012345.json');
  });

  it('(12) repeats 2 and 3 read the three-repeat suites; no file, a malformed one, or one at another commit fails naming it', async () => {
    const { root } = fixture();
    const runner = new ExecCommandRunner();
    // The read's own ENOENT is kept as the cause.
    const path = join(root, SELECTION);
    await expectRejection(
      suitesForRepeat({ runner, root, repeat: 2 }),
      new SelectionUnusable('missing: run npm run demos:select before the agent suite', {
        cause: Object.assign(new Error(`ENOENT: no such file or directory, open '${path}'`), {
          errno: -2,
          code: 'ENOENT',
          syscall: 'open',
          path,
        }),
      }),
    );
    write(root, 'teams/beta/guide.md', 'changed\n');
    await selectIn(root);
    expect(await suitesForRepeat({ runner, root, repeat: 2 })).toEqual(['tests/agents/p02-beta.test.ts']);
    expect(await suitesForRepeat({ runner, root, repeat: 3 })).toEqual(['tests/agents/p02-beta.test.ts']);
    for (const repeat of [1, 4])
      await expectRejection(
        suitesForRepeat({ runner, root, repeat }),
        new SelectionUnusable(
          `repeat ${String(repeat)} does not read the selection: repeat 1 runs every demo, and there are three repeats`,
        ),
      );
    const selected = headOf(root);
    sh(root, 'commit', '-qam', 'a later commit');
    await expectRejection(
      suitesForRepeat({ runner, root, repeat: 2 }),
      new SelectionUnusable(`computed at ${selected}, not at HEAD ${headOf(root)}: run npm run demos:select again`),
    );
    write(root, SELECTION, '{"commit":"x"}');
    await expectRejection(
      suitesForRepeat({ runner, root, repeat: 2 }),
      new SelectionUnusable(
        'must be an object with exactly commit, mode, base, baseReason, baseDetail, changed, demos, in that order',
      ),
    );
  });

  // R9: a selection.json that does not parse as R8's record throws naming the file.
  const RECORD = {
    commit: 'c'.repeat(40),
    mode: 'check',
    base: null,
    baseReason: 'no-base: no-record',
    baseDetail: 'HEAD holds no tests/agents/results/gate.json',
    changed: null,
    demos: [{ pattern: 'P1', suite: 'tests/agents/p01-alpha.test.ts', repeats: 3, reason: 'no-base: no-record' }],
  };

  it("parseSelection reads R8's record as written", () => {
    expect(parseSelection(JSON.stringify(RECORD))).toEqual(RECORD);
  });

  it('parseSelection refuses text that is not JSON, naming the file, its cause the parse error', () => {
    let thrown: unknown;
    try {
      parseSelection('{');
    } catch (error) {
      thrown = error;
    }
    expect(Object.getPrototypeOf(thrown)).toBe(SelectionUnusable.prototype);
    expect(thrown).toEqual(
      new SelectionUnusable(`not valid JSON: ${syntaxError('{')}`, { cause: new SyntaxError(syntaxError('{')) }),
    );
  });

  it.each([
    ['a commit that is not 40 hex', { ...RECORD, commit: 'x' }],
    ['a mode outside check and full', { ...RECORD, mode: 'quick' }],
    ['a base that is not 40 hex', { ...RECORD, base: 'HEAD~1' }],
    ['a repeats of 2', { ...RECORD, demos: [{ ...RECORD.demos[0], repeats: 2 }] }],
    [
      'a demo line with a field out of order',
      { ...RECORD, demos: [{ suite: 'x', pattern: 'P1', repeats: 3, reason: 'r' }] },
    ],
    ['changed that is not a list of paths', { ...RECORD, changed: [1] }],
  ])('parseSelection refuses %s, in the right key order, as a field of the wrong type', (_, record) => {
    expect(() => parseSelection(JSON.stringify(record))).toThrow(
      new SelectionUnusable('a field does not have the type the selection record gives it'),
    );
  });

  it('(14) the same selection twice, the clock moved a day between, is byte-identical', async () => {
    const { root } = fixture();
    write(root, 'teams/alpha/guide.md', 'changed\n');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-09-29T12:00:00Z'));
    await selectIn(root);
    const first = readFileSync(join(root, SELECTION), 'utf8');
    vi.setSystemTime(new Date('2026-09-30T12:00:00Z'));
    await selectIn(root);
    expect(readFileSync(join(root, SELECTION), 'utf8')).toBe(first);
  });
});

describe('the manifest (A8 case 13, first half)', () => {
  it('a manifest naming one pattern twice fails the step naming it', async () => {
    const { root } = fixture(null);
    write(root, 'tests/agents/patterns/demos.json', JSON.stringify([DEMOS[0], DEMOS[0]]));
    await expectRejection(selectIn(root), new ManifestInvalid('P1 is listed twice'));
  });
});

/** D1, a product-team demo with two suites, its team a pack under modules/ (docs/plans/archive/nonneural-3d-modeler.md R21). */
const PRODUCT = {
  pattern: 'D1',
  team: 'maker_pack',
  page: 'docs/patterns/d01-maker.md',
  suite: 'tests/agents/d01-maker.test.ts',
  extraSuites: ['tests/agents/d01-maker-cap.test.ts'],
};

/**
 * Paths R21 gave the real D1 beside its pack, page and suites until its demo left (docs/plans/archive/nonneural-3d-modeler-removal.md
 * R8): with no own-path row, each is shared, as is every path outside a demo's pack, page and suites.
 */
const FORMERLY_OWN = ['harness-images/python-base-3.14/Dockerfile', 'src/daemon/python/server.ts'];
/** A sibling of the pack, and of each formerly own path: shared. */
const PRODUCT_SIBLINGS = [
  `modules/${PRODUCT.team}x/team.json`,
  'modules/other/team.json',
  'src/daemon/pythonx.ts',
  'harness-images/python-base.txt',
  'harness-images/module-base/Dockerfile',
  'tests/agents/support.ts',
];

/**
 * The three demos' fixture with D1 added to its base — its page, render and diagram, its two suites, its pack, the
 * formerly own paths and the siblings, and `extra` — then, with `gate`, the green gate's record naming that base, as
 * `fixture` writes it.
 */
function buildProduct(gate: boolean, extra: Readonly<Record<string, string>>, owner: string[] = roots): Fixture {
  const { root } = fixture(null, owner);
  write(root, 'tests/agents/patterns/demos.json', `${JSON.stringify([...DEMOS, PRODUCT], null, 2)}\n`);
  for (const [path, text] of Object.entries(extra)) write(root, path, text);
  for (const path of [
    PRODUCT.page,
    'docs/patterns/d01-maker.html',
    'docs/patterns/d01-maker.svg',
    PRODUCT.suite,
    ...PRODUCT.extraSuites,
    `modules/${PRODUCT.team}/team.json`,
    `modules/${PRODUCT.team}/guide.md`,
    ...FORMERLY_OWN,
    ...PRODUCT_SIBLINGS,
  ])
    write(root, path, 'x\n');
  sh(root, 'add', '-A');
  sh(root, 'commit', '-qm', 'D1');
  const base = headOf(root);
  if (gate) {
    write(root, GATE, `${JSON.stringify(gateRecord(base), null, 2)}\n`);
    sh(root, 'add', '-A');
    sh(root, 'commit', '-qm', 'gate results');
  }
  return { root, base };
}

/**
 * The whole record over the three pattern demos and D1: `fields` (all but the demos), A's, B's and C's lines
 * `patterns`, then D1's line `d1` for each of its two suites, the same but for the suite.
 */
function productRecord(fields: Omit<SelectionRecord, 'demos'>, patterns: readonly Line[], d1: Line): SelectionRecord {
  const line = (pattern: string, suite: string, [repeats, reason]: Line) => ({ pattern, suite, repeats, reason });
  return {
    ...fields,
    demos: [
      ...patterns.map((l, i) => {
        const demo = present(DEMOS[i], `DEMOS[${String(i)}]`);
        return line(demo.pattern, demo.suite, l);
      }),
      line('D1', 'tests/agents/d01-maker.test.ts', d1),
      line('D1', 'tests/agents/d01-maker-cap.test.ts', d1),
    ],
  };
}

/** A check's fields against `base`, the last green gate, with `changed`. */
const checked = (root: string, base: string, changed: readonly string[]): Omit<SelectionRecord, 'demos'> => ({
  commit: headOf(root),
  mode: 'check',
  base,
  baseReason: 'last green gate',
  baseDetail: null,
  changed,
});

describe('a product-team demo (docs/plans/archive/nonneural-3d-modeler.md R21)', () => {
  /** D1's repository with the green gate's record, built once for this block and copied. */
  let productTemplate: Fixture | undefined;
  beforeAll(() => {
    productTemplate = buildProduct(true, {}, lasting);
  });
  const productFixture = (): Fixture => copyOf(present(productTemplate, "D1's repository, built in beforeAll"));

  it.each([
    `modules/${PRODUCT.team}/guide.md`,
    PRODUCT.page,
    'docs/patterns/d01-maker.svg',
    PRODUCT.suite,
    'tests/agents/d01-maker-cap.test.ts',
  ])('%s repeats only D1 — a line for each of its suites — own', async (path) => {
    const { root, base } = productFixture();
    write(root, path, 'changed\n');
    expect((await selectIn(root)).record, path).toEqual(
      productRecord(checked(root, base, [path, GATE]), all(untouched), [3, `own: ${path}`]),
    );
  });

  it.each([
    ...[...FORMERLY_OWN, ...PRODUCT_SIBLINGS.filter((path) => path !== 'tests/agents/support.ts')].map(
      (path) => [path, [path, GATE]] as const,
    ),
    ['tests/agents/support.ts', [GATE, 'tests/agents/support.ts']] as const,
  ])('%s, beside its paths, is shared: every demo', async (path, changed) => {
    const { root, base } = productFixture();
    write(root, path, 'changed\n');
    expect((await selectIn(root)).record, path).toEqual(
      productRecord(checked(root, base, changed), all([3, `shared: ${path}`]), [3, `shared: ${path}`]),
    );
  });

  it('untouched, it has a line for each suite, the same but for the suite; its fingerprint is of all four demos', async () => {
    const { root, base } = productFixture();
    const { record, fingerprinted } = await selectIn(root);
    expect(record).toEqual(productRecord(checked(root, base, [GATE]), all(untouched), untouched));
    expect(fingerprinted).toEqual([[...DEMOS, PRODUCT]]);
  });

  it('in full mode, it has a line for each suite, full', async () => {
    const { root } = productFixture();
    const fields = {
      commit: headOf(root),
      mode: 'full',
      base: null,
      baseReason: 'full',
      baseDetail: null,
      changed: null,
    } as const;
    expect((await selectIn(root, { mode: 'full' })).record).toEqual(
      productRecord(fields, all([3, 'full']), [3, 'full']),
    );
  });

  it('with no base, it has a line for each suite, no-base', async () => {
    const { root } = buildProduct(false, {});
    const fields = {
      commit: headOf(root),
      mode: 'check',
      base: null,
      baseReason: 'no-base: no-record',
      baseDetail: `HEAD holds no ${GATE}`,
      changed: null,
    } as const;
    expect((await selectIn(root)).record).toEqual(
      productRecord(fields, all([3, 'no-base: no-record']), [3, 'no-base: no-record']),
    );
  });

  it("repeats 2 and 3 run both its suites; selected once, each suite's .r2 and .r3 are removed", async () => {
    const { root, base } = productFixture();
    for (const stem of ['d01-maker', 'd01-maker-cap'])
      for (const n of [1, 2, 3]) write(root, `tests/agents/results/${stem}.r${String(n)}.json`, '{}\n');
    sh(root, 'add', '-A');
    sh(root, 'commit', '-qm', 'earlier repeats');
    write(root, 'teams/beta/guide.md', 'changed\n');
    await selectIn(root);
    expect(readdirSync(join(root, 'tests/agents/results')).filter((f) => f.startsWith('d01-'))).toEqual([
      'd01-maker-cap.r1.json',
      'd01-maker.r1.json',
    ]);
    write(root, `modules/${PRODUCT.team}/guide.md`, 'changed\n');
    // The selection repeats 2 and 3 read: P2 and D1 three times, D1 a line for each suite.
    expect((await selectIn(root)).record).toEqual(
      productRecord(
        checked(root, base, [
          `modules/${PRODUCT.team}/guide.md`,
          'teams/beta/guide.md',
          'tests/agents/results/d01-maker-cap.r1.json',
          'tests/agents/results/d01-maker-cap.r2.json',
          'tests/agents/results/d01-maker-cap.r3.json',
          'tests/agents/results/d01-maker.r1.json',
          'tests/agents/results/d01-maker.r2.json',
          'tests/agents/results/d01-maker.r3.json',
          GATE,
        ]),
        [untouched, [3, 'own: teams/beta/guide.md'], untouched],
        [3, `own: modules/${PRODUCT.team}/guide.md`],
      ),
    );
    const runner = new ExecCommandRunner();
    for (const repeat of [2, 3])
      expect(await suitesForRepeat({ runner, root, repeat }), `repeat ${String(repeat)}`).toEqual([
        'tests/agents/p02-beta.test.ts',
        'tests/agents/d01-maker.test.ts',
        'tests/agents/d01-maker-cap.test.ts',
      ]);
  });

  it('a new file a committed .gitignore hides in its pack still repeats it', async () => {
    const folder = `modules/${PRODUCT.team}`;
    const { root, base } = buildProduct(true, { [`${folder}/.gitignore`]: '*.gen\n' });
    write(root, `${folder}/hidden.gen`, 'hidden\n');
    expect(sh(root, 'status', '--porcelain'), 'git status sees nothing').toBe('');
    const hidden = `${folder}/hidden.gen`;
    expect((await selectIn(root)).record).toEqual(
      productRecord(checked(root, base, [hidden, GATE]), all(untouched), [3, `own: ${hidden}`]),
    );
  });

  it("lists every untracked file where its paths live, the pattern demos' listing unchanged before them", async () => {
    const { root } = productFixture();
    const runner = new RecordingRunner();
    await selectIn(root, { runner });
    const listing = runner.git().filter((a) => a.join(' ').startsWith('ls-files --others -z'));
    expect(listing).toEqual([
      [
        'ls-files',
        '--others',
        '-z',
        '--',
        ':(glob)**/.gitignore',
        'teams/',
        'docs/patterns/',
        'tests/agents/',
        `modules/${PRODUCT.team}/`,
      ],
    ]);
  });

  it.each([
    {
      name: 'a link in its pack',
      make: (root: string) => {
        symlinkSync('../../docs/other/page.md', join(root, `modules/${PRODUCT.team}/borrowed.md`));
      },
      what: `D1: modules/${PRODUCT.team}/borrowed.md is a symlink`,
    },
    {
      name: 'its pack that is a link',
      make: (root: string) => {
        rmSync(join(root, `modules/${PRODUCT.team}`), { recursive: true });
        symlinkSync(join(root, 'modules/other'), join(root, `modules/${PRODUCT.team}`));
      },
      what: `D1: modules/${PRODUCT.team} is not a real directory`,
    },
    {
      name: 'its second suite reached through a link',
      make: (root: string) => {
        rmSync(join(root, 'tests/agents/d01-maker-cap.test.ts'));
        symlinkSync(join(root, 'src/x.ts'), join(root, 'tests/agents/d01-maker-cap.test.ts'));
      },
      what: 'D1: tests/agents/d01-maker-cap.test.ts is reached through a symlink',
    },
  ])('$name fails the step naming it', async ({ make, what }) => {
    const { root } = productFixture();
    make(root);
    await expectRejection(selectIn(root), new SelectionFailed(`${what}; ${THROUGH_A_LINK}`));
  });
});

describe('the one results-paths constant (A8)', () => {
  it("is the two results paths, and support.ts's dirty check builds its pathspecs from it, spelling none", () => {
    expect(RESULTS_PATHS).toEqual(['tests/agents/results/', 'evals/routing/results/']);
    const support = readFileSync(join(REPO, 'tests/agents/support.ts'), 'utf8');
    expect(support).toContain("import { RESULTS_PATHS } from '../../evals/patterns/selection.js';");
    expect(support).toContain('RESULTS_PATHS.map((path) => `:!${path}`)');
    // A string literal or pathspec spelling either path, with or without its slash and `:!` (R1-SEM-005): matches
    // "':!tests/agents/results/'" and "`evals/routing/results`", not the comments' tests/agents/results/<suite>.json.
    const spelt = /['"`](:!)?(tests\/agents\/results|evals\/routing\/results)\/?['"`]/;
    expect(
      [
        "':!tests/agents/results/'",
        "'tests/agents/results'",
        '"tests/agents/results/"',
        '`:!evals/routing/results/`',
        "'evals/routing/results'",
        '// writes tests/agents/results/<suite>.json',
      ].map((line) => spelt.test(line)),
    ).toEqual([true, true, true, true, true, false]);
    expect(support).not.toMatch(spelt);
  });

  it('and support.ts reads its model cache from harnessPaths, as the fingerprint does (R7)', () => {
    const support = readFileSync(join(REPO, 'tests/agents/support.ts'), 'utf8');
    expect(support).toContain(
      "ASHA_MODELS_DIR: harnessPaths({ ASHA_MODELS_DIR: process.env['ASHA_MODELS_DIR'] }).modelsDir,",
    );
    expect(support).not.toContain('.simplyautonomous');
    expect(readFileSync(join(REPO, 'evals/patterns/select.ts'), 'utf8')).toContain(
      "harnessPaths({ ASHA_MODELS_DIR: process.env['ASHA_MODELS_DIR'] }).modelsDir",
    );
  });
});

describe('the environment fingerprint (demo-selector R7, A3)', () => {
  const SOCKET = 'unix:///Users/someone/.colima/default/docker.sock';
  const STATUS = JSON.stringify({ runtime: 'docker', docker_socket: SOCKET });
  const LLAMA = {
    code: 0,
    stdout: '',
    stderr:
      '0.00.000.062 I srv  llama_server: initializing ...\nversion: 0.5.0 (build 11146, commit 7fe450e19)\nbuilt with AppleClang 21.0.0.21000334 for Darwin arm64\n',
  };
  /** The five commands, in order, and each one's options: bounded, docker against colima's socket. */
  const FIVE = [
    'node --version',
    'llama-server --version',
    'colima version',
    'colima status --profile default --json',
    'docker version',
  ];
  const FIVE_OPTIONS = [
    { timeoutMs: 30_000 },
    { timeoutMs: 30_000 },
    { timeoutMs: 30_000 },
    { timeoutMs: 30_000 },
    { timeoutMs: 30_000, env: { DOCKER_HOST: SOCKET } },
  ];

  /** A root holding two demos' teams (one with an embedding model), the catalogue, and a lockfile; a models directory with one model cached. */
  function fingerprintRoot(): {
    root: string;
    modelsDir: string;
    demos: typeof DEMOS;
    cached: string;
    embedding: string;
  } {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'asha-fingerprint-')));
    roots.push(root);
    cpSync(join(REPO, 'teams/delegation'), join(root, 'teams/delegation'), { recursive: true });
    cpSync(join(REPO, 'teams/suite-memory-pair'), join(root, 'teams/suite-memory-pair'), { recursive: true });
    cpSync(join(REPO, 'catalogue'), join(root, 'catalogue'), { recursive: true });
    write(root, 'node_modules/.package-lock.json', '{"lockfileVersion":3}\n');
    const digest = (id: string): string => {
      const file = join(REPO, 'catalogue', `${id}.json`);
      return `sha256-${treeDigest(parseCatalogueEntry(JSON.parse(readFileSync(file, 'utf8')), file).files)}`;
    };
    const modelsDir = join(root, 'models');
    const cached = digest('qwen3-8b-q4_k_m');
    mkdirSync(join(modelsDir, cached), { recursive: true });
    const demos = [
      {
        pattern: 'P1',
        team: 'delegation',
        page: 'docs/patterns/p01-delegation.md',
        suite: 'tests/agents/p01-delegation.test.ts',
      },
      {
        pattern: 'P2',
        team: 'suite-memory-pair',
        page: 'docs/patterns/p02-pair.md',
        suite: 'tests/agents/p02-pair.test.ts',
      },
    ];
    return { root, modelsDir, demos, cached, embedding: digest('qwen3-embedding-0.6b-q8_0') };
  }

  /** The fingerprint of `fingerprintRoot`'s demos with every command answering as the scripted defaults below do. */
  const defaults = (f: ReturnType<typeof fingerprintRoot>): Fingerprint => ({
    node: 'v22',
    llamaServer:
      'version: 0.5.0 (build 11146, commit 7fe450e19)\nbuilt with AppleClang 21.0.0.21000334 for Darwin arm64',
    colima: 'c',
    docker: 'd',
    npmInstall: sha256('{"lockfileVersion":3}\n'),
    // The delegation team's greeter names pico-v2-q8_0 since demo-model-pico R3 (2026-10-10), absent from this cache.
    models: { 'pico-v2-q8_0': 'absent', 'qwen3-8b-q4_k_m': f.cached, 'qwen3-embedding-0.6b-q8_0': 'absent' },
  });

  /** The fingerprint of `fingerprintRoot`'s demos as `answering()`'s commands give it. */
  const answered = (f: ReturnType<typeof fingerprintRoot>): Fingerprint => ({
    ...defaults(f),
    node: 'v22.13.1',
    colima: 'colima version 0.10.3\nruntime: docker',
    docker: 'Client: 29.8.1\nServer: 29.2.1',
  });

  const answering = (): FakeRunner =>
    new FakeRunner()
      .on('node --version', ok('v22.13.1\n'))
      .on('llama-server --version', LLAMA)
      .on('colima version', ok('colima version 0.10.3\nruntime: docker\n'))
      .on('colima status --profile default --json', ok(STATUS))
      .on('docker version', ok('Client: 29.8.1\nServer: 29.2.1\n'));

  it("reads every value, runs exactly the five commands bounded, docker against colima's socket", async () => {
    const f = fingerprintRoot();
    const runner = answering();
    expect(await environmentFingerprint({ runner, root: f.root, modelsDir: f.modelsDir, demos: f.demos })).toEqual(
      answered(f),
    );
    expect(runner.lines()).toEqual(FIVE);
    expect(runner.calls.map((c) => c.options)).toEqual(FIVE_OPTIONS);
    expect(f.embedding).toMatch(/^sha256-[0-9a-f]{64}$/);
  });

  it("names every rung of a member's model ladder, each absent from an empty cache (model-ladder R12; A12)", async () => {
    const f = fingerprintRoot();
    const demo = await writeLadderedDemoTree(f.root);
    const runner = answering();
    const fingerprint = await environmentFingerprint({ runner, root: f.root, modelsDir: f.modelsDir, demos: [demo] });
    expect(fingerprint.models).toEqual({ 'big-model': 'absent', 'mid-model': 'absent', 'small-model': 'absent' });
  });

  it("reads a product-team demo's models from its pack under modules/ (3d-modeler R21)", async () => {
    const f = fingerprintRoot();
    // The pack's definitions only — its team and recipes, the JSON the fingerprint reads — never its checks' fixtures.
    cpSync(join(REPO, 'modules/suite_image_generation'), join(f.root, 'modules/suite_image_generation'), {
      recursive: true,
      filter: (src) => statSync(src).isDirectory() || src.endsWith('.json'),
    });
    // The team's two models (image-generation R33, and the critic on the 27B since R48 (j)): the instruct model cached,
    // so the fingerprint names its digest, and the 27B not, so absent.
    const file = join(REPO, 'catalogue', 'qwen3-vl-8b-instruct-q4_k_m.json');
    const cachedVl = `sha256-${treeDigest(parseCatalogueEntry(JSON.parse(readFileSync(file, 'utf8')), file).files)}`;
    mkdirSync(join(f.modelsDir, cachedVl), { recursive: true });
    // A synthetic entry: D2 is studio only, with no manifest entry (text-to-image R9).
    const d2 = {
      pattern: 'D2',
      team: 'suite_image_generation',
      page: 'docs/patterns/d02-image-generation.md',
      suite: 'tests/agents/image-generation-fixture.test.ts',
    };
    const runner = answering();
    const fingerprint = await environmentFingerprint({ runner, root: f.root, modelsDir: f.modelsDir, demos: [d2] });
    expect(fingerprint).toEqual({
      ...answered(f),
      models: { 'qwen3-vl-8b-instruct-q4_k_m': cachedVl, 'qwen3.8-27b-q8_0': 'absent' },
    });
    expect(runner.lines()).toEqual(FIVE);
    expect(runner.calls.map((c) => c.options)).toEqual(FIVE_OPTIONS);
  });

  it('keeps llama-server\'s version and "built with" lines only, so its log line\'s elapsed time never changes the fingerprint (R7, amended 2026-09-29)', async () => {
    const f = fingerprintRoot();
    // FakeRunner answers the first matching prefix, so the scripted llama-server line comes first. Every runner made
    // is kept, to show each ran exactly the five commands, bounded.
    const runners: FakeRunner[] = [];
    const script = (elapsed: string, built: string): FakeRunner => {
      const r = new FakeRunner().on('llama-server --version', {
        code: 0,
        stdout: '',
        stderr: `${elapsed} I srv  llama_server: initializing ...\nversion: 0.5.0 (build 11146, commit 7fe450e19)\nbuilt with ${built}\n`,
      });
      runners.push(r);
      return r
        .on('node --version', ok('v22.13.1\n'))
        .on('colima version', ok('c\n'))
        .on('colima status --profile default --json', ok(STATUS))
        .on('docker version', ok('d\n'));
    };
    const one = await environmentFingerprint({
      runner: script('0.00.000.062', 'AppleClang 21'),
      root: f.root,
      modelsDir: f.modelsDir,
      demos: f.demos,
    });
    const two = await environmentFingerprint({
      runner: script('0.00.000.080', 'AppleClang 21'),
      root: f.root,
      modelsDir: f.modelsDir,
      demos: f.demos,
    });
    expect(one).toEqual({
      ...defaults(f),
      node: 'v22.13.1',
      llamaServer: 'version: 0.5.0 (build 11146, commit 7fe450e19)\nbuilt with AppleClang 21',
    });
    expect(two).toEqual(one);
    const rebuilt = await environmentFingerprint({
      runner: script('0.00.000.062', 'AppleClang 22'),
      root: f.root,
      modelsDir: f.modelsDir,
      demos: f.demos,
    });
    expect(rebuilt).toEqual({
      ...one,
      llamaServer: 'version: 0.5.0 (build 11146, commit 7fe450e19)\nbuilt with AppleClang 22',
    });
    // Lines separated by a bare carriage return, or indented, are still the build's lines (the bounded review, finding 7).
    const crOnly = new FakeRunner()
      .on('llama-server --version', {
        code: 0,
        stdout: '',
        stderr: '0.1 I log\r  version: 8130 (ed4837891)\r  built with cc for x\r',
      })
      .on('node --version', ok('v\n'))
      .on('colima version', ok('c\n'))
      .on('colima status --profile default --json', ok(STATUS))
      .on('docker version', ok('d\n'));
    expect(
      await environmentFingerprint({ runner: crOnly, root: f.root, modelsDir: f.modelsDir, demos: f.demos }),
    ).toEqual({ ...defaults(f), node: 'v', llamaServer: 'version: 8130 (ed4837891)\nbuilt with cc for x' });
    expect([...runners, crOnly].map((r) => [r.lines(), r.calls.map((c) => c.options)])).toEqual(
      Array.from({ length: 4 }, () => [FIVE, FIVE_OPTIONS]),
    );
  });

  it.each([
    [
      'llama-server exiting 1',
      (r: FakeRunner) => r.on('llama-server --version', fail(1, 'dyld: missing')),
      'llamaServer',
      'unavailable: llama-server --version: exit 1: dyld: missing',
    ],
    [
      'llama-server not found',
      (r: FakeRunner) => r.on('llama-server --version', 'not-found'),
      'llamaServer',
      'unavailable: llama-server --version: not found',
    ],
    [
      'llama-server timing out',
      (r: FakeRunner) => r.on('llama-server --version', new CommandTimedOut('llama-server', ['--version'], 30_000)),
      'llamaServer',
      'unavailable: llama-server --version: timed out after 30000 ms',
    ],
    [
      'llama-server with no version line',
      (r: FakeRunner) => r.on('llama-server --version', ok('something else')),
      'llamaServer',
      'unavailable: llama-server --version: no version line',
    ],
    [
      'docker not found',
      (r: FakeRunner) => r.on('docker version', 'not-found'),
      'docker',
      'unavailable: docker version: not found',
    ],
    [
      'node timing out',
      (r: FakeRunner) => r.on('node --version', new CommandTimedOut('node', ['--version'], 30_000)),
      'node',
      'unavailable: node --version: timed out after 30000 ms',
    ],
  ])('%s gives that key unavailable, the other four commands still run', async (_, script, key, value) => {
    const f = fingerprintRoot();
    const runner = script(new FakeRunner());
    for (const [prefix, result] of [
      ['node --version', ok('v22\n')],
      ['llama-server --version', LLAMA],
      ['colima version', ok('c\n')],
      ['colima status', ok(STATUS)],
      ['docker version', ok('d\n')],
    ] as const)
      runner.on(prefix, result);
    const print = await environmentFingerprint({ runner, root: f.root, modelsDir: f.modelsDir, demos: f.demos });
    expect(print).toEqual({ ...defaults(f), [key]: value });
    expect(runner.lines()).toEqual(FIVE);
    expect(runner.calls.map((c) => c.options)).toEqual(FIVE_OPTIONS);
  });

  it.each([
    [
      'failing',
      fail(1, 'colima is not running'),
      'unavailable: colima status --profile default --json: exit 1: colima is not running',
    ],
    [
      'naming no docker socket',
      ok('{"runtime":"containerd"}'),
      'unavailable: colima status --profile default --json: colima status --json has no docker_socket (is the runtime docker?): {"runtime":"containerd"}',
    ],
  ] as const)('colima status %s leaves docker unavailable and unrun', async (_, status, value) => {
    const f = fingerprintRoot();
    const runner = new FakeRunner()
      .on('node --version', ok('v22\n'))
      .on('llama-server --version', LLAMA)
      .on('colima version', ok('c\n'))
      .on('colima status', status);
    const print = await environmentFingerprint({ runner, root: f.root, modelsDir: f.modelsDir, demos: f.demos });
    expect(print).toEqual({ ...defaults(f), docker: value });
    // A3: in both, no docker call.
    expect(runner.lines()).toEqual(FIVE.slice(0, 4));
    expect(runner.calls.map((c) => c.options)).toEqual(FIVE_OPTIONS.slice(0, 4));
  });

  it('a missing lockfile is unavailable', async () => {
    const f = fingerprintRoot();
    rmSync(join(f.root, 'node_modules'), { recursive: true });
    const runner = answering();
    expect(await environmentFingerprint({ runner, root: f.root, modelsDir: f.modelsDir, demos: f.demos })).toEqual({
      ...answered(f),
      npmInstall: 'unavailable: node_modules/.package-lock.json: no such file',
    });
    expect(runner.lines()).toEqual(FIVE);
    expect(runner.calls.map((c) => c.options)).toEqual(FIVE_OPTIONS);
  });

  it('an unexpected error from a command throws that very error, running nothing after it', async () => {
    const f = fingerprintRoot();
    const eperm = new Error('spawn EPERM');
    const broken = new FakeRunner().on('node --version', eperm);
    await expect(
      environmentFingerprint({ runner: broken, root: f.root, modelsDir: f.modelsDir, demos: f.demos }),
    ).rejects.toBe(eperm);
    expect(broken.lines()).toEqual(['node --version']);
  });
});

describe('the demos:select entry (demo-selector R10, A5)', () => {
  function io(): { out: string[]; err: string[]; stdout: (l: string) => void; stderr: (l: string) => void } {
    const out: string[] = [];
    const err: string[] = [];
    return { out, err, stdout: (l) => out.push(l), stderr: (l) => err.push(l) };
  }
  /** main's props in `root`; each fingerprint call's demos are pushed onto `fingerprinted`. */
  const props = (
    root: string,
    argv: string[],
    streams: ReturnType<typeof io>,
    fingerprinted: (readonly Demo[])[] = [],
  ) => ({
    argv,
    root,
    runner: new ExecCommandRunner(),
    fingerprint: (demos: readonly Demo[]) => {
      fingerprinted.push(demos);
      return Promise.resolve(FAKE);
    },
    files: nodeFileOps,
    stdout: streams.stdout,
    stderr: streams.stderr,
  });

  it('selects, prints one line per demo and the file, and exits 0', async () => {
    const { root } = fixture();
    write(root, 'teams/alpha/guide.md', 'changed\n');
    const streams = io();
    const fingerprinted: (readonly Demo[])[] = [];
    expect(await main(props(root, [], streams, fingerprinted))).toBe(0);
    expect(streams.out).toEqual([
      'P1 tests/agents/p01-alpha.test.ts: 3 repeats (own: teams/alpha/guide.md)',
      'P2 tests/agents/p02-beta.test.ts: 1 repeat (untouched)',
      'P3 tests/agents/p03-gamma.test.ts: 1 repeat (untouched)',
      'wrote tests/agents/results/selection.json',
    ]);
    expect(streams.err).toEqual([]);
    expect(fingerprinted).toEqual([DEMOS]);
  });

  it("prints a product-team demo's line for each of its suites (3d-modeler R21)", async () => {
    const { root } = buildProduct(true, {});
    write(root, `modules/${PRODUCT.team}/guide.md`, 'changed\n');
    const streams = io();
    const fingerprinted: (readonly Demo[])[] = [];
    expect(await main(props(root, [], streams, fingerprinted))).toBe(0);
    expect(streams.out).toEqual([
      'P1 tests/agents/p01-alpha.test.ts: 1 repeat (untouched)',
      'P2 tests/agents/p02-beta.test.ts: 1 repeat (untouched)',
      'P3 tests/agents/p03-gamma.test.ts: 1 repeat (untouched)',
      `D1 tests/agents/d01-maker.test.ts: 3 repeats (own: modules/${PRODUCT.team}/guide.md)`,
      `D1 tests/agents/d01-maker-cap.test.ts: 3 repeats (own: modules/${PRODUCT.team}/guide.md)`,
      'wrote tests/agents/results/selection.json',
    ]);
    expect(streams.err).toEqual([]);
    expect(fingerprinted).toEqual([[...DEMOS, PRODUCT]]);
  });

  it('--full selects every demo three times, computing no fingerprint', async () => {
    const streams = io();
    const fingerprinted: (readonly Demo[])[] = [];
    expect(await main(props(fixture().root, ['--full'], streams, fingerprinted))).toBe(0);
    expect(streams.out).toEqual([
      'P1 tests/agents/p01-alpha.test.ts: 3 repeats (full)',
      'P2 tests/agents/p02-beta.test.ts: 3 repeats (full)',
      'P3 tests/agents/p03-gamma.test.ts: 3 repeats (full)',
      'wrote tests/agents/results/selection.json',
    ]);
    expect(streams.err).toEqual([]);
    expect(fingerprinted).toEqual([]);
  });

  it.each([
    [['--full', 'x'], 'usage: demos:select [--full]; got ["--full","x"]'],
    [['--bogus'], 'usage: demos:select [--full]; got ["--bogus"]'],
  ])('refuses %j with one JSON line on stderr, exiting 1 and writing nothing', async (argv, error) => {
    const { root } = fixture(null);
    const streams = io();
    const fingerprinted: (readonly Demo[])[] = [];
    expect(await main(props(root, argv, streams, fingerprinted))).toBe(1);
    expect(streams.err).toEqual([JSON.stringify({ level: 'error', event: 'demos.select_failed', error })]);
    expect(streams.out).toEqual([]);
    expect(existsSync(join(root, SELECTION))).toBe(false);
    expect(fingerprinted).toEqual([]);
  });

  it('refuses a failure with one JSON line on stderr, exiting 1 and writing nothing', async () => {
    const { root } = fixture(null);
    write(root, 'tests/agents/patterns/demos.json', JSON.stringify([DEMOS[0], DEMOS[0]]));
    const streams = io();
    expect(await main(props(root, [], streams))).toBe(1);
    expect(streams.err).toEqual([
      JSON.stringify({
        level: 'error',
        event: 'demos.select_failed',
        error: 'tests/agents/patterns/demos.json: P1 is listed twice',
      }),
    ]);
    expect(streams.out).toEqual([]);
    expect(existsSync(join(root, SELECTION))).toBe(false);
  });
});
