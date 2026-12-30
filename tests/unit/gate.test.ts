// The gate runner (docs/plans/archive/gate-modes.md): the step list, the runner with fake processes, clock, timers and files, the
// digest, the page, the history and the reporter's state changes (A1–A6).

import { readdirSync, readFileSync } from 'node:fs';
import { matchesGlob } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { configDefaults } from 'vitest/config';
import {
  buildDigest,
  cleanLines,
  computeProgress,
  foldersToDelete,
  formatDuration,
  formatRunId,
  lastPassing,
  parseArgs,
  parseHistory,
  parseProgress,
  plainDigest,
  renderPage,
  runGate,
  timesTable,
  vitestDigest,
  type GateDeps,
  type GateSignal,
  type KillSignal,
  type StepSpawn,
  type StepView,
} from '../../tools/gate/gate.mjs';
import {
  ProgressReporter,
  errorText,
  moduleEnded,
  moduleStarted,
  runEnded,
  startProgress,
  testResult,
  writeProgress,
  type GateProgress,
} from '../../tools/gate/reporter.mjs';
import GateReporter from '../../tools/gate/reporter.mjs';
import { QUICK_STEPS, STEPS, type GateStep } from '../../tools/gate/steps.mjs';
import { FILM_CREW_TEAM_SUITES } from '../agents/film-crew-team-suites.js';
import { buildingExcluded, readBuilding } from '../agents/patterns/building.js';
import { HOOK_MS, TEST_MS } from '../agents/suite-bounds.js';
import filmCrewTeamConfig from '../../vitest.film-crew-team.config.mjs';
import { present } from '../../src/shared/assert-present.js';
import { ALL_APPS_ENV, type ParkedApps } from '../../tools/parked-apps.mjs';
import { byCodeUnit } from '../../src/shared/order.js';
import studioConfig from '../../vitest.studio.config.mjs';

// ---------------------------------------------------------------------------------------------------------------------
// A1 — the step list

const REPORTERS = '--reporter=default --reporter=./tools/gate/reporter.mts';
const MINUTE = 60_000;

/** The agent config as vitest loads it with ASHA_ALL_APPS unset, whatever the test runner's own environment has. */
async function agentsConfigWithoutAllApps() {
  vi.stubEnv(ALL_APPS_ENV, undefined);
  vi.resetModules();
  try {
    return (await import('../../vitest.agents.config.mjs')).default;
  } finally {
    vi.unstubAllEnvs();
    vi.resetModules();
  }
}

describe('the step list (gate-modes R1, R7, R8, R12; A1)', () => {
  it('is the fourteen steps, in order, each with its exact command, vitest flag, group and bound', () => {
    expect(STEPS).toEqual([
      { name: 'lint', command: 'npm run lint', vitest: false, group: true, boundMs: 10 * MINUTE },
      { name: 'lint:unused', command: 'npm run lint:unused', vitest: false, group: true, boundMs: 10 * MINUTE },
      { name: 'format:check', command: 'npm run format:check', vitest: false, group: true, boundMs: 10 * MINUTE },
      { name: 'typecheck', command: 'npm run typecheck', vitest: false, group: true, boundMs: 10 * MINUTE },
      { name: 'scan:secrets', command: 'npm run scan:secrets', vitest: false, group: true, boundMs: 10 * MINUTE },
      { name: 'api:check', command: 'npm run api:check', vitest: false, group: false, boundMs: 10 * MINUTE },
      { name: 'test', command: `npm test -- ${REPORTERS}`, vitest: true, group: false, boundMs: 15 * MINUTE },
      {
        name: 'test:integration',
        command: `npm run test:integration -- ${REPORTERS}`,
        vitest: true,
        group: false,
        boundMs: 15 * MINUTE,
      },
      { name: 'build', command: 'npm run build', vitest: false, group: false, boundMs: 10 * MINUTE },
      { name: 'demos:select', command: 'npm run demos:select', vitest: false, group: false, boundMs: 10 * MINUTE },
      {
        name: 'test:agents',
        command: `node_modules/.bin/vitest run --config vitest.agents.config.mts ${REPORTERS}`,
        vitest: true,
        group: false,
        boundMs: 120 * MINUTE,
      },
      // The film crew team's two suites, their own step at three times their 103 min in studio run 24 (the owner's
      // answer to `crew-suites-gate-bound`, 2026-11-26; gate-modes R7).
      {
        name: 'test:film-crew-team',
        command: `node_modules/.bin/vitest run --config vitest.film-crew-team.config.mts ${REPORTERS}`,
        vitest: true,
        group: false,
        boundMs: 310 * MINUTE,
        suites: ['tests/agents/film-crew-fixture.test.ts', 'tests/agents/video-generation-fixture.test.ts'],
      },
      {
        name: 'eval',
        command: `node_modules/.bin/vitest run --config vitest.eval.config.mts ${REPORTERS}`,
        vitest: true,
        group: false,
        boundMs: 45 * MINUTE,
      },
      {
        name: 'eval:routing:gate',
        command: 'npm run eval:routing:gate',
        vitest: false,
        group: false,
        boundMs: 30 * MINUTE,
      },
    ]);
  });

  it('names the film crew’s check:quick as lanes 1 and 2, each bound sized from measured times (film-crew-v2 R3, A3)', () => {
    expect(QUICK_STEPS.map((step) => step.name)).toEqual([
      'lint',
      'lint:unused',
      'format:check',
      'typecheck',
      'scan:secrets',
      'test',
      'test:integration',
    ]);
    // The static five run at once, so the worst case is their bound plus each later step's, in order. R3's 20 minutes
    // is a run's finish (6 m 40 s to 8 m 02 s on 2026-11-27), not this sum: each bound guards a hang and is 2–3 times
    // the slowest time seen (tools/gate/steps.mts), so a change to one is a change to this figure.
    const grouped = Math.max(...QUICK_STEPS.filter((step) => step.group).map((step) => step.boundMs));
    const later = QUICK_STEPS.filter((step) => !step.group).reduce((sum, step) => sum + step.boundMs, 0);
    expect((grouped + later) / MINUTE).toBe(34);
    const bounds = Object.fromEntries(QUICK_STEPS.map((step) => [step.name, step.boundMs]));
    expect(bounds).toEqual({
      lint: 20 * MINUTE,
      'lint:unused': 5 * MINUTE,
      'format:check': 5 * MINUTE,
      typecheck: 5 * MINUTE,
      'scan:secrets': 5 * MINUTE,
      test: 8 * MINUTE,
      'test:integration': 6 * MINUTE,
    });
    // lint alone under the suite lock took 209, 260 and 499 s on the dev Mac (2026-11-27), 366 s for a builder: its
    // bound is at least twice the slowest, which the 5 minutes it had until then was not (300 s < 2 x 499 s).
    expect(bounds['lint']).toBeGreaterThanOrEqual(2 * 499_000);
    expect(bounds['lint']).toBeLessThanOrEqual(3 * 499_000);
    expect(QUICK_STEPS.every((step) => STEPS.some((whole) => whole.name === step.name))).toBe(true);
    const { scripts } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
      scripts: Record<string, string>;
    };
    expect(scripts['check:quick']).toBe(
      'node --experimental-strip-types --disable-warning=ExperimentalWarning --import ./tools/demos/register.mjs tools/gate/quick.mts',
    );
  });

  it('has the scripts check, check:quiet and check:report of R12', () => {
    const { scripts } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
      scripts: Record<string, string>;
    };
    const run =
      'node --experimental-strip-types --disable-warning=ExperimentalWarning --import ./tools/demos/register.mjs tools/gate/run.mts';
    expect([scripts['check'], scripts['check:quiet'], scripts['check:report']]).toEqual([
      run,
      `${run} --quiet`,
      `${run} --open`,
    ]);
    // `test:agents`, `test:film-crew-team` and `eval` keep their own build for a run by hand (R1).
    expect([scripts['test:agents'], scripts['test:film-crew-team'], scripts['eval']]).toEqual([
      'npm run build && vitest run --config vitest.agents.config.mts',
      'npm run build && vitest run --config vitest.film-crew-team.config.mts',
      'npm run build && vitest run --config vitest.eval.config.mts',
    ]);
  });

  it('runs no file of tests/studio/ in any of its vitest steps: only vitest.studio.config.mts does, on the studio', async () => {
    // The lead's call of 2026-11-29 (model-training-team A40), for the owner to overrule: a studio test lives in
    // tests/studio/, which the gate never runs. Each vitest step's config, by the `--config` its command or its npm
    // script names; every file of tests/studio/ matched against each config's include and exclude, as vitest reads them.
    const { scripts } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
      scripts: Record<string, string>;
    };
    const configOf = (command: string): string => {
      const script = /^npm (?:run )?(\S+) --/u.exec(command)?.[1];
      const line = script === undefined ? command : (scripts[script] ?? '');
      return present(/--config (\S+)/u.exec(line)?.[1], `the config of ${command}`);
    };
    const configs = [...new Set(STEPS.filter((step) => step.vitest).map((step) => configOf(step.command)))].sort(
      byCodeUnit,
    );
    expect(configs).toEqual([
      'vitest.agents.config.mts',
      'vitest.config.mts',
      'vitest.eval.config.mts',
      'vitest.film-crew-team.config.mts',
      'vitest.integration.config.mts',
    ]);
    const studio = readdirSync(new URL('../../tests/studio', import.meta.url))
      .filter((f) => f.endsWith('.test.ts'))
      .map((f) => `tests/studio/${f}`);
    expect(studio.length).toBeGreaterThan(0);
    const run = await Promise.all(
      configs.map(async (name) => {
        const loaded = (await import(`../../${name.replace(/\.mts$/u, '.mjs')}`)) as {
          readonly default: { readonly test?: { readonly include?: string[]; readonly exclude?: string[] } };
        };
        const test = loaded.default.test;
        const matches = (file: string, globs: readonly string[] | undefined): boolean =>
          (globs ?? []).some((glob) => matchesGlob(file, glob));
        return [name, studio.filter((f) => matches(f, test?.include) && !matches(f, test?.exclude))];
      }),
    );
    expect(run).toEqual(configs.map((name) => [name, []]));
    expect(studio.filter((f) => matchesGlob(f, 'tests/studio/**/*.test.ts'))).toEqual(studio);
    expect(studioConfig.test?.include).toContain('tests/studio/**/*.test.ts');
  });

  it('runs the film crew team’s two suites in their own step and leaves them out of `test:agents` (gate-modes R7)', async () => {
    expect(FILM_CREW_TEAM_SUITES).toEqual([
      'tests/agents/film-crew-fixture.test.ts',
      'tests/agents/video-generation-fixture.test.ts',
    ]);
    // That each suite file exists is tests/unit/gate-tree.test.ts's: both are the film crew's, which the public export
    // leaves out (docs/plans/archive/oss-release.md R12, the owner's answer to oss-0-2-8-film-crew).
    const agents = (await agentsConfigWithoutAllApps()).test;
    const filmCrew = filmCrewTeamConfig.test;
    expect([agents?.include, agents?.exclude]).toEqual([
      ['tests/agents/**/*.test.ts'],
      [
        ...configDefaults.exclude,
        ...buildingExcluded(readBuilding(fileURLToPath(new URL('../..', import.meta.url))), process.env),
        'tests/agents/film-crew-fixture.test.ts',
        'tests/agents/video-generation-fixture.test.ts',
        // The parked applications' suites (tools/parked-apps.json), the film crew's two above already left out.
        'tests/agents/video-generation-workflow.test.ts',
        'tests/agents/model-training-twin.test.ts',
        'tests/agents/coding-team.test.ts',
        'tests/agents/coding-team-images.test.ts',
        // A studio test outside tests/studio/ (the owner's answer (b) to resource-scheduler-sandbox-test-location):
        // vitest.studio.config.mts runs it, this step never.
        'tests/agents/**/*.studio.test.ts',
      ],
    ]);
    expect(studioConfig.test?.include).toEqual(['tests/studio/**/*.test.ts', 'tests/agents/**/*.studio.test.ts']);
    expect([filmCrew?.include, filmCrew?.exclude]).toEqual([
      ['tests/agents/film-crew-fixture.test.ts', 'tests/agents/video-generation-fixture.test.ts'],
      undefined,
    ]);
    // The same setup as the agent suite's: its run folder, the machine-wide lock, the host cache, one file at a time and
    // the same bounds.
    const shared = {
      globalSetup: [
        'tests/helpers/run-temp.global.ts',
        'tests/helpers/take-agent-suite-lock.global.ts',
        'tests/helpers/warm-host-cache.global.ts',
      ],
      fileParallelism: false,
      testTimeout: TEST_MS,
      hookTimeout: HOOK_MS,
    };
    expect(agents).toEqual({
      include: agents?.include,
      exclude: agents?.exclude,
      ...shared,
      globalSetup: [...shared.globalSetup, 'tools/parked-apps.mts'],
    });
    expect(filmCrew).toEqual({ include: filmCrew?.include, ...shared });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The fake world: processes, clock, timers, files, output, signals, open and git

const START = Date.UTC(2026, 9, 24, 12, 0, 0);
const RUN_ID = '20261024T120000Z-4242';
const RUN_DIR = `.tmp/gate/runs/${RUN_ID}`;
const ABS_RUN_DIR = `/repo/${RUN_DIR}`;
const START_LINE = `gate: run ${RUN_DIR}, page ${RUN_DIR}/index.html`;

function step(name: string, extra: Partial<GateStep> = {}): GateStep {
  return { name, command: `run ${name} --flag`, vitest: false, group: false, boundMs: 10 * MINUTE, ...extra };
}

// Two steps in the static group, a vitest step, and a plain one with a short bound.
const FAKE_STEPS: readonly GateStep[] = [
  step('a', { group: true }),
  step('b', { group: true }),
  step('c:v', { vitest: true, command: 'vt c' }),
  step('d', { boundMs: MINUTE }),
];

interface FakeProc {
  readonly spec: StepSpawn;
  readonly kills: KillSignal[];
  emit: (text: string) => void;
  exit: (code: number) => void;
}

interface WorldOptions {
  readonly argv?: readonly string[];
  readonly platform?: string;
  readonly steps?: readonly GateStep[];
  readonly files?: Readonly<Record<string, string>>;
  readonly runs?: readonly string[];
  readonly gitFails?: boolean;
  readonly nodeVersion?: string;
  readonly nvmrc?: string | null;
  readonly parked?: ParkedApps;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

// Microtasks the runner awaits between a process's end and the next step's start.
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

function world(options: WorldOptions = {}) {
  let clock = START;
  let nextTimer = 1;
  const timers = new Map<number, { at: number; fn: () => void; every: number | null }>();
  const procs: FakeProc[] = [];
  const stdout: string[] = [];
  const stderr: string[] = [];
  const files = new Map(Object.entries(options.files ?? {}));
  const ops: string[] = [];
  const removed: string[] = [];
  const made: string[] = [];
  const opened: string[] = [];
  const atOpen: { ops: string[]; page: string | null }[] = [];
  const gitCalls: string[][] = [];
  const handlers: ((signal: GateSignal) => void)[] = [];
  let unsubscribed = 0;

  const addTimer = (fn: () => void, ms: number, every: number | null): number => {
    const id = nextTimer;
    nextTimer += 1;
    timers.set(id, { at: clock + ms, fn, every });
    return id;
  };

  const deps: GateDeps = {
    argv: options.argv ?? ['--quiet'],
    platform: options.platform ?? 'darwin',
    nodeVersion: options.nodeVersion ?? 'v24.22.3',
    nvmrc: options.nvmrc === undefined ? '24\n' : options.nvmrc,
    pid: 4242,
    root: '/repo',
    steps: options.steps ?? FAKE_STEPS,
    parked: options.parked ?? { rulings: [], apps: [] },
    env: options.env ?? {},
    now: () => clock,
    setTimeout: (fn, ms) => addTimer(fn, ms, null),
    clearTimeout: (handle) => timers.delete(handle as number),
    setInterval: (fn, ms) => addTimer(fn, ms, ms),
    clearInterval: (handle) => timers.delete(handle as number),
    spawn: (spec, onOutput) => {
      const { promise: done, resolve } = Promise.withResolvers<number>();
      const kills: KillSignal[] = [];
      procs.push({ spec, kills, emit: onOutput, exit: resolve });
      return {
        done,
        kill: (signal) => {
          kills.push(signal);
        },
      };
    },
    files: {
      mkdir: (path) => made.push(path),
      writeFile: (path, text) => {
        ops.push(`write ${path}`);
        files.set(path, text);
      },
      appendFile: (path, text) => {
        files.set(path, (files.get(path) ?? '') + text);
      },
      rename: (from, to) => {
        ops.push(`rename ${from} ${to}`);
        files.set(to, files.get(from) ?? '');
        files.delete(from);
      },
      readFile: (path) => files.get(path) ?? null,
      readdir: () => [...(options.runs ?? [])],
      rm: (path) => removed.push(path),
    },
    stdout: (text) => stdout.push(text),
    stderr: (text) => stderr.push(text),
    onSignal: (handler) => {
      handlers.push(handler);
      return () => {
        unsubscribed += 1;
      };
    },
    open: (path) => {
      opened.push(path);
      atOpen.push({ ops: [...ops], page: files.get(path) ?? null });
      return Promise.resolve();
    },
    git: (args) => {
      gitCalls.push([...args]);
      if (options.gitFails === true) return Promise.reject(new Error('fatal: not a git repository'));
      return Promise.resolve(args[0] === 'rev-parse' ? 'abc123\n' : '');
    },
  };

  // Moves the clock, running the timers that fall due on the way, in order.
  const advance = (ms: number): void => {
    const target = clock + ms;
    for (;;) {
      const due = [...timers.entries()].filter(([, t]) => t.at <= target).sort((x, y) => x[1].at - y[1].at)[0];
      if (due === undefined) break;
      const [id, timer] = due;
      clock = timer.at;
      if (timer.every === null) timers.delete(id);
      else timer.at += timer.every;
      timer.fn();
    }
    clock = target;
  };

  return {
    deps,
    procs,
    stdout,
    stderr,
    files,
    ops,
    removed,
    made,
    opened,
    atOpen,
    gitCalls,
    handlers,
    advance,
    unsubscribed: () => unsubscribed,
    out: () => stdout.join('').split('\n').slice(0, -1),
    timerCount: () => timers.size,
  };
}

type World = ReturnType<typeof world>;

function proc(w: World, index: number): FakeProc {
  const p = w.procs[index];
  if (p === undefined) throw new Error(`process ${String(index)} was not started`);
  return p;
}

async function end(w: World, index: number, code: number, afterMs: number): Promise<void> {
  w.advance(afterMs);
  proc(w, index).exit(code);
  await settle();
}

function historyOf(w: World): unknown[] {
  const text = w.files.get('/repo/.tmp/gate/history.jsonl') ?? '';
  return text
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as unknown);
}

const PROGRESS_FILE = `${RUN_DIR}/c-v.progress.json`;
const ABS_PROGRESS_FILE = `/repo/${PROGRESS_FILE}`;

const passingProgress: GateProgress = {
  ...startProgress(['x.test.ts', 'y.test.ts']),
  filesDone: 2,
  passed: 3,
};

// ---------------------------------------------------------------------------------------------------------------------
// A2 — the runner

describe('the runner (gate-modes R1–R4, R6, R7, R10, R12; A2)', () => {
  it('prints in quiet mode only the start line, a line per step in the list order and the last line, for a passing run', async () => {
    const w = world();
    const done = runGate(w.deps);
    await settle();
    // The static group starts at once, in one batch, before any ends (R10).
    expect(w.procs.map((p) => p.spec)).toEqual([
      { file: 'run', args: ['a', '--flag'], progressPath: null },
      { file: 'run', args: ['b', '--flag'], progressPath: null },
    ]);
    // b ends first: nothing prints until a has printed (R2, R3).
    proc(w, 1).emit('b out\n');
    await end(w, 1, 0, 1500);
    expect(w.out()).toEqual([START_LINE]);
    proc(w, 0).emit('a out\n');
    await end(w, 0, 0, 500);
    expect(w.out()).toEqual([START_LINE, '✓ a 2.0s', '✓ b 1.5s']);
    expect(w.procs).toHaveLength(3);
    expect(w.procs[2]?.spec).toEqual({ file: 'vt', args: ['c'], progressPath: PROGRESS_FILE });
    proc(w, 2).emit('c out\n');
    await end(w, 2, 0, 2000);
    expect(w.procs[3]?.spec).toEqual({ file: 'run', args: ['d', '--flag'], progressPath: null });
    await end(w, 3, 0, 1000);
    expect(await done).toBe(0);
    expect(w.out()).toEqual([START_LINE, '✓ a 2.0s', '✓ b 1.5s', '✓ c:v 2.0s', '✓ d 1.0s', 'gate: passed in 5.0s']);
    expect(w.stderr).toEqual([]);
    // Each log holds its step's whole output (R4), `:` written `-`.
    expect(w.files.get(`${ABS_RUN_DIR}/a.log`)).toBe('a out\n');
    expect(w.files.get(`${ABS_RUN_DIR}/b.log`)).toBe('b out\n');
    expect(w.files.get(`${ABS_RUN_DIR}/c-v.log`)).toBe('c out\n');
    expect(historyOf(w)).toEqual([
      {
        id: RUN_ID,
        commit: 'abc123',
        dirty: false,
        mode: 'quiet',
        result: 'passed',
        ms: 5000,
        steps: [
          { name: 'a', outcome: 'passed', ms: 2000 },
          { name: 'b', outcome: 'passed', ms: 1500 },
          { name: 'c:v', outcome: 'passed', ms: 2000 },
          { name: 'd', outcome: 'passed', ms: 1000 },
        ],
      },
    ]);
    expect(w.gitCalls).toEqual([
      ['rev-parse', 'HEAD'],
      ['status', '--porcelain', '--untracked-files=no'],
    ]);
    // The signal subscription and the page's interval end with the run.
    expect(w.unsubscribed()).toBe(1);
    expect(w.timerCount()).toBe(0);
  });

  it('streams each step in normal mode, prints the static group whole in list order, and ends with the times table beside the last passing times', async () => {
    const history = JSON.stringify({
      id: 'old',
      commit: 'x',
      dirty: false,
      mode: 'quiet',
      result: 'passed',
      ms: 1,
      steps: [
        { name: 'a', outcome: 'passed', ms: 1800 },
        { name: 'd', outcome: 'passed', ms: 900 },
      ],
    });
    const w = world({ argv: [], files: { '/repo/.tmp/gate/history.jsonl': `${history}\n` } });
    const done = runGate(w.deps);
    await settle();
    proc(w, 1).emit('b one\nb two');
    await end(w, 1, 0, 1500);
    proc(w, 0).emit('a out\n');
    await end(w, 0, 0, 500);
    proc(w, 2).emit('c out\n');
    expect(w.out()).toEqual([
      START_LINE,
      '[1/4] a',
      'a out',
      '✓ a 2.0s',
      '[2/4] b',
      'b one',
      'b two',
      '✓ b 1.5s',
      '[3/4] c:v',
      'c out',
    ]);
    await end(w, 2, 0, 2000);
    await end(w, 3, 0, 1000);
    expect(await done).toBe(0);
    expect(w.out().slice(10)).toEqual([
      '✓ c:v 2.0s',
      '[4/4] d',
      '✓ d 1.0s',
      'step      time  last passing',
      'a         2.0s          1.8s',
      'b         1.5s             -',
      'c:v       2.0s             -',
      'd         1.0s          0.9s',
      'total     5.0s',
      'gate: passed in 5.0s',
    ]);
  });

  it('prints a plain step failure with its digest, starts no later step, and exits 1 with the rest not run', async () => {
    const w = world();
    const done = runGate(w.deps);
    await settle();
    await end(w, 0, 0, 1000);
    proc(w, 1).emit('\u001B[31mboom\u001B[0m\n> asha@1.0.0 b\n> run b\nsecond\n');
    await end(w, 1, 2, 1000);
    expect(await done).toBe(1);
    expect(w.procs).toHaveLength(2);
    expect(w.out()).toEqual([
      START_LINE,
      '✓ a 1.0s',
      '✗ b 2.0s',
      'boom',
      'second',
      `log: ${RUN_DIR}/b.log`,
      'gate: failed at b after 2.0s',
    ]);
    expect(historyOf(w)).toEqual([
      {
        id: RUN_ID,
        commit: 'abc123',
        dirty: false,
        mode: 'quiet',
        result: 'failed',
        ms: 2000,
        steps: [
          { name: 'a', outcome: 'passed', ms: 1000 },
          { name: 'b', outcome: 'failed', ms: 2000 },
          { name: 'c:v', outcome: 'not-run', ms: null },
          { name: 'd', outcome: 'not-run', ms: null },
        ],
      },
    ]);
  });

  it('prints both digests, in the list order, when two steps of the static group fail', async () => {
    const w = world();
    const done = runGate(w.deps);
    await settle();
    proc(w, 1).emit('b failed\n');
    await end(w, 1, 1, 1000);
    proc(w, 0).emit('a failed\n');
    await end(w, 0, 1, 500);
    expect(await done).toBe(1);
    expect(w.out()).toEqual([
      START_LINE,
      '✗ a 1.5s',
      'a failed',
      `log: ${RUN_DIR}/a.log`,
      '✗ b 1.0s',
      'b failed',
      `log: ${RUN_DIR}/b.log`,
      'gate: failed at a after 1.5s',
    ]);
    expect(w.procs).toHaveLength(2);
  });

  it("prints a vitest step's failures from its progress file, and the plain digest when it recorded nothing", async () => {
    const recorded: GateProgress = {
      ...startProgress(['x.test.ts']),
      filesDone: 1,
      failed: 1,
      failures: [{ file: 'x.test.ts', name: 'suite > works', message: 'expected 1 to be 2\n- 2\n+ 1' }],
      errors: ['collection failed'],
    };
    const w = world({ argv: ['--quiet'] });
    const done = runGate(w.deps);
    await settle();
    await end(w, 0, 0, 1000);
    await end(w, 1, 0, 0);
    proc(w, 2).emit('noise\n');
    w.files.set(ABS_PROGRESS_FILE, JSON.stringify(recorded));
    await end(w, 2, 1, 1000);
    expect(await done).toBe(1);
    expect(w.out().slice(3)).toEqual([
      '✗ c:v 1.0s',
      'FAIL x.test.ts > suite > works',
      'expected 1 to be 2',
      '- 2',
      '+ 1',
      'collection failed',
      `log: ${RUN_DIR}/c-v.log`,
      'gate: failed at c:v after 2.0s',
    ]);

    const nothing = world();
    const doneNothing = runGate(nothing.deps);
    await settle();
    await end(nothing, 0, 0, 1000);
    await end(nothing, 1, 0, 0);
    nothing.files.set(ABS_PROGRESS_FILE, JSON.stringify(passingProgress));
    nothing.procs[2]?.emit('suite lock refused\n');
    await end(nothing, 2, 1, 1000);
    expect(await doneNothing).toBe(1);
    expect(nothing.out().slice(3)).toEqual([
      '✗ c:v 1.0s',
      'suite lock refused',
      `log: ${RUN_DIR}/c-v.log`,
      'gate: failed at c:v after 2.0s',
    ]);
  });

  it('sends a step past its bound SIGTERM, then SIGKILL 10 s later, and records the outcome bound', async () => {
    const w = world({ steps: [step('slow', { boundMs: 5000 })] });
    const done = runGate(w.deps);
    await settle();
    w.advance(4999);
    expect(proc(w, 0).kills).toEqual([]);
    w.advance(1);
    expect(proc(w, 0).kills).toEqual(['SIGTERM']);
    w.advance(9999);
    expect(proc(w, 0).kills).toEqual(['SIGTERM']);
    w.advance(1);
    expect(proc(w, 0).kills).toEqual(['SIGTERM', 'SIGKILL']);
    proc(w, 0).emit('hung\n');
    proc(w, 0).exit(137);
    expect(await done).toBe(1);
    expect(w.out()).toEqual([
      START_LINE,
      '✗ slow 15.0s bound 5s reached',
      'hung',
      `log: ${RUN_DIR}/slow.log`,
      'gate: failed at slow after 15.0s',
    ]);
    expect(historyOf(w)).toEqual([
      expect.objectContaining({ result: 'failed', steps: [{ name: 'slow', outcome: 'bound', ms: 15_000 }] }),
    ]);
  });

  it('does not send SIGKILL to a step that has exited after its SIGTERM', async () => {
    const w = world({ steps: [step('slow', { boundMs: 5000 })] });
    const done = runGate(w.deps);
    await settle();
    w.advance(5000);
    proc(w, 0).exit(143);
    await done;
    w.advance(20_000);
    expect(proc(w, 0).kills).toEqual(['SIGTERM']);
  });

  it.each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
    ['SIGHUP', 129],
  ] as const)(
    'forwards %s to every running group, SIGKILL on a second, and ends with exit code %i',
    async (signal, code) => {
      const w = world();
      const done = runGate(w.deps);
      await settle();
      await end(w, 0, 0, 1000);
      expect(w.procs).toHaveLength(2);
      w.handlers[0]?.(signal);
      // a has ended and is not signalled; b is.
      expect(proc(w, 0).kills).toEqual([]);
      expect(proc(w, 1).kills).toEqual([signal]);
      w.handlers[0]?.('SIGINT');
      expect(proc(w, 1).kills).toEqual([signal, 'SIGKILL']);
      await end(w, 1, 1, 500);
      expect(await done).toBe(code);
      expect(w.procs).toHaveLength(2);
      expect(w.out()).toEqual([
        START_LINE,
        '✓ a 1.0s',
        '✗ b 1.5s interrupted',
        `log: ${RUN_DIR}/b.log`,
        'gate: failed at b after 1.5s',
      ]);
      expect(historyOf(w)).toEqual([
        expect.objectContaining({
          result: 'interrupted',
          steps: [
            { name: 'a', outcome: 'passed', ms: 1000 },
            { name: 'b', outcome: 'interrupted', ms: 1500 },
            { name: 'c:v', outcome: 'not-run', ms: null },
            { name: 'd', outcome: 'not-run', ms: null },
          ],
        }),
      ]);
    },
  );

  // Normal mode (R2, R3): a header before each step, its output as it arrives (a static step's whole at its end), the
  // step's line and digest, then the times table beside the last passing times (none here) and the last line.
  it('prints a plain step failure in normal mode: the header, the output, the line, the digest, then the times table', async () => {
    const w = world({ argv: [] });
    const done = runGate(w.deps);
    await settle();
    await end(w, 0, 0, 1000);
    proc(w, 1).emit('\u001B[31mboom\u001B[0m\n> asha@1.0.0 b\n> run b\nsecond\n');
    await end(w, 1, 2, 1000);
    expect(await done).toBe(1);
    expect(w.procs).toHaveLength(2);
    expect(w.out()).toEqual([
      START_LINE,
      '[1/4] a',
      '✓ a 1.0s',
      '[2/4] b',
      '\u001B[31mboom\u001B[0m',
      '> asha@1.0.0 b',
      '> run b',
      'second',
      '✗ b 2.0s',
      'boom',
      'second',
      `log: ${RUN_DIR}/b.log`,
      'step      time  last passing',
      'a         1.0s             -',
      'b         2.0s             -',
      'c:v          -             -',
      'd            -             -',
      'total     2.0s',
      'gate: failed at b after 2.0s',
    ]);
    expect(historyOf(w)).toEqual([
      {
        id: RUN_ID,
        commit: 'abc123',
        dirty: false,
        mode: 'normal',
        result: 'failed',
        ms: 2000,
        steps: [
          { name: 'a', outcome: 'passed', ms: 1000 },
          { name: 'b', outcome: 'failed', ms: 2000 },
          { name: 'c:v', outcome: 'not-run', ms: null },
          { name: 'd', outcome: 'not-run', ms: null },
        ],
      },
    ]);
  });

  it("prints a vitest step's failure in normal mode: the streamed output, the line, the recorded failures, then the times table", async () => {
    const recorded: GateProgress = {
      ...startProgress(['x.test.ts']),
      filesDone: 1,
      failed: 1,
      failures: [{ file: 'x.test.ts', name: 'suite > works', message: 'expected 1 to be 2\n- 2\n+ 1' }],
      errors: ['collection failed'],
    };
    const w = world({ argv: [] });
    const done = runGate(w.deps);
    await settle();
    await end(w, 0, 0, 1000);
    await end(w, 1, 0, 0);
    proc(w, 2).emit('noise\n');
    w.files.set(ABS_PROGRESS_FILE, JSON.stringify(recorded));
    await end(w, 2, 1, 1000);
    expect(await done).toBe(1);
    expect(w.procs).toHaveLength(3);
    expect(w.out()).toEqual([
      START_LINE,
      '[1/4] a',
      '✓ a 1.0s',
      '[2/4] b',
      '✓ b 1.0s',
      '[3/4] c:v',
      'noise',
      '✗ c:v 1.0s',
      'FAIL x.test.ts > suite > works',
      'expected 1 to be 2',
      '- 2',
      '+ 1',
      'collection failed',
      `log: ${RUN_DIR}/c-v.log`,
      'step      time  last passing',
      'a         1.0s             -',
      'b         1.0s             -',
      'c:v       1.0s             -',
      'd            -             -',
      'total     2.0s',
      'gate: failed at c:v after 2.0s',
    ]);
    expect(historyOf(w)).toEqual([
      expect.objectContaining({
        mode: 'normal',
        result: 'failed',
        ms: 2000,
        steps: [
          { name: 'a', outcome: 'passed', ms: 1000 },
          { name: 'b', outcome: 'passed', ms: 1000 },
          { name: 'c:v', outcome: 'failed', ms: 1000 },
          { name: 'd', outcome: 'not-run', ms: null },
        ],
      }),
    ]);
  });

  it('sends a step past its bound SIGTERM, then SIGKILL 10 s later, in normal mode, and prints the bound line and the times table', async () => {
    const w = world({ argv: [], steps: [step('slow', { boundMs: 5000 })] });
    const done = runGate(w.deps);
    await settle();
    w.advance(5000);
    expect(proc(w, 0).kills).toEqual(['SIGTERM']);
    w.advance(10_000);
    expect(proc(w, 0).kills).toEqual(['SIGTERM', 'SIGKILL']);
    proc(w, 0).emit('hung\n');
    proc(w, 0).exit(137);
    expect(await done).toBe(1);
    expect(w.out()).toEqual([
      START_LINE,
      '[1/1] slow',
      'hung',
      '✗ slow 15.0s bound 5s reached',
      'hung',
      `log: ${RUN_DIR}/slow.log`,
      'step      time  last passing',
      'slow     15.0s             -',
      'total    15.0s',
      'gate: failed at slow after 15.0s',
    ]);
    expect(historyOf(w)).toEqual([
      expect.objectContaining({
        mode: 'normal',
        result: 'failed',
        steps: [{ name: 'slow', outcome: 'bound', ms: 15_000 }],
      }),
    ]);
  });

  it.each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
    ['SIGHUP', 129],
  ] as const)(
    'forwards %s in normal mode, SIGKILL on a second, and prints the interrupted line and the times table with exit code %i',
    async (signal, code) => {
      const w = world({ argv: [] });
      const done = runGate(w.deps);
      await settle();
      await end(w, 0, 0, 1000);
      w.handlers[0]?.(signal);
      expect(proc(w, 0).kills).toEqual([]);
      expect(proc(w, 1).kills).toEqual([signal]);
      w.handlers[0]?.('SIGINT');
      expect(proc(w, 1).kills).toEqual([signal, 'SIGKILL']);
      proc(w, 1).emit('partial\n');
      await end(w, 1, 1, 500);
      expect(await done).toBe(code);
      expect(w.procs).toHaveLength(2);
      expect(w.out()).toEqual([
        START_LINE,
        '[1/4] a',
        '✓ a 1.0s',
        '[2/4] b',
        'partial',
        '✗ b 1.5s interrupted',
        'partial',
        `log: ${RUN_DIR}/b.log`,
        'step      time  last passing',
        'a         1.0s             -',
        'b         1.5s             -',
        'c:v          -             -',
        'd            -             -',
        'total     1.5s',
        'gate: failed at b after 1.5s',
      ]);
      expect(historyOf(w)).toEqual([
        expect.objectContaining({
          mode: 'normal',
          result: 'interrupted',
          steps: [
            { name: 'a', outcome: 'passed', ms: 1000 },
            { name: 'b', outcome: 'interrupted', ms: 1500 },
            { name: 'c:v', outcome: 'not-run', ms: null },
            { name: 'd', outcome: 'not-run', ms: null },
          ],
        }),
      ]);
    },
  );

  it('starts no later step when a signal arrives during a step', async () => {
    const w = world({ steps: [step('one'), step('two')] });
    const done = runGate(w.deps);
    await settle();
    w.handlers[0]?.('SIGTERM');
    expect(proc(w, 0).kills).toEqual(['SIGTERM']);
    await end(w, 0, 0, 100);
    expect(await done).toBe(143);
    expect(w.procs).toHaveLength(1);
  });

  it('starts no step when a signal arrives between steps', async () => {
    const w = world({ steps: [step('one'), step('two')] });
    // The signal arrives as step one's result line is printed: step one has ended and passed, step two has not started.
    const print = w.deps.stdout;
    const deps: GateDeps = {
      ...w.deps,
      stdout: (text) => {
        print(text);
        if (text === '✓ one 0.1s\n') w.handlers[0]?.('SIGTERM');
      },
    };
    const done = runGate(deps);
    await settle();
    await end(w, 0, 0, 100);
    expect(await done).toBe(143);
    expect(proc(w, 0).kills).toEqual([]);
    expect(w.procs).toHaveLength(1);
    expect(w.out()).toEqual([START_LINE, '✓ one 0.1s', 'gate: failed at two after 0.1s']);
    expect(historyOf(w)).toEqual([
      expect.objectContaining({
        result: 'interrupted',
        steps: [
          { name: 'one', outcome: 'passed', ms: 100 },
          { name: 'two', outcome: 'not-run', ms: null },
        ],
      }),
    ]);
  });

  const PARKED_SAMPLE: ParkedApps = {
    rulings: [
      { ruling: 'R297', date: '2026-12-19', words: 'w1' },
      { ruling: 'owner', date: '2026-12-29', words: 'w2' },
    ],
    apps: [{ name: 'film crew', returns: 'when live', files: ['tests/agents/film-crew-fixture.test.ts'] }],
  };
  const PARKED_LINE =
    "parked by the owner's rulings R297 (2026-12-19) and the owner's ruling of 2026-12-29: 1 suite file left out (film crew: tests/agents/film-crew-fixture.test.ts); listed in tools/parked-apps.json; ASHA_ALL_APPS=1 runs everything";
  const PARKED_STEP =
    "⊘ crew parked by the owner's rulings R297 (2026-12-19) and the owner's ruling of 2026-12-29: all 1 of its suite files are listed in tools/parked-apps.json; ASHA_ALL_APPS=1 runs them";

  it('shows a step whose every suite is parked as parked with the ruling, starts nothing for it, is not called passed, and runs on', async () => {
    const steps = [step('a'), step('crew', { suites: ['tests/agents/film-crew-fixture.test.ts'] }), step('d')];
    const w = world({ steps, parked: PARKED_SAMPLE });
    const done = runGate(w.deps);
    await settle();
    // Only a started: the parked step starts no process.
    expect(w.procs.map((p) => p.spec)).toEqual([{ file: 'run', args: ['a', '--flag'], progressPath: null }]);
    expect(w.out()).toEqual([START_LINE, PARKED_LINE]);
    await end(w, 0, 0, 1000);
    expect(w.out()).toEqual([START_LINE, PARKED_LINE, '✓ a 1.0s', PARKED_STEP]);
    expect(w.procs).toHaveLength(2);
    expect(w.procs[1]?.spec).toEqual({ file: 'run', args: ['d', '--flag'], progressPath: null });
    await end(w, 1, 0, 500);
    expect(await done).toBe(0);
    expect(w.out()).toEqual([START_LINE, PARKED_LINE, '✓ a 1.0s', PARKED_STEP, '✓ d 0.5s', 'gate: passed in 1.5s']);
    expect(historyOf(w)).toEqual([
      {
        id: RUN_ID,
        commit: 'abc123',
        dirty: false,
        mode: 'quiet',
        result: 'passed',
        ms: 1500,
        steps: [
          { name: 'a', outcome: 'passed', ms: 1000 },
          { name: 'crew', outcome: 'parked', ms: null },
          { name: 'd', outcome: 'passed', ms: 500 },
        ],
      },
    ]);
  });

  it('runs the parked step when ASHA_ALL_APPS=1 and prints that every agent suite runs', async () => {
    const steps = [step('a'), step('crew', { suites: ['tests/agents/film-crew-fixture.test.ts'] })];
    const w = world({ steps, parked: PARKED_SAMPLE, env: { ASHA_ALL_APPS: '1' } });
    const done = runGate(w.deps);
    await settle();
    expect(w.out()).toEqual([
      START_LINE,
      "every application's agent suites run (ASHA_ALL_APPS=1): the 1 suite file the owner's rulings R297 (2026-12-19) and the owner's ruling of 2026-12-29 park are in",
    ]);
    await end(w, 0, 0, 1000);
    expect(w.procs).toHaveLength(2);
    expect(w.procs[1]?.spec).toEqual({ file: 'run', args: ['crew', '--flag'], progressPath: null });
    await end(w, 1, 0, 500);
    expect(await done).toBe(0);
    expect(w.out().slice(-2)).toEqual(['✓ crew 0.5s', 'gate: passed in 1.5s']);
    expect(historyOf(w)).toEqual([
      expect.objectContaining({
        result: 'passed',
        steps: [
          { name: 'a', outcome: 'passed', ms: 1000 },
          { name: 'crew', outcome: 'passed', ms: 500 },
        ],
      }),
    ]);
  });

  it('runs a step with any suite not parked, and a composed record of no parked files adds no line', async () => {
    const steps = [
      step('crew', {
        suites: ['tests/agents/film-crew-fixture.test.ts', 'tests/agents/coding-isolation.test.ts'],
      }),
    ];
    const w = world({ steps, parked: PARKED_SAMPLE });
    const done = runGate(w.deps);
    await settle();
    expect(w.procs).toHaveLength(1);
    await end(w, 0, 0, 100);
    expect(await done).toBe(0);
    expect(w.out()).toEqual([START_LINE, PARKED_LINE, '✓ crew 0.1s', 'gate: passed in 0.1s']);
  });

  it('ends before any step, naming the call, when a git call fails', async () => {
    const w = world({ gitFails: true });
    expect(await runGate(w.deps)).toBe(1);
    expect(w.stderr).toEqual(['gate: git rev-parse HEAD failed: fatal: not a git repository\n']);
    expect(w.procs).toEqual([]);
    expect(w.stdout).toEqual([]);
    expect(w.files.size).toBe(0);
  });

  it('records dirty when git status prints anything', async () => {
    const w = world({ steps: [step('one')] });
    const git = w.deps.git;
    const dirty: GateDeps = {
      ...w.deps,
      git: (args) => (args[0] === 'status' ? Promise.resolve(' M file\n') : git(args)),
    };
    const done = runGate(dirty);
    await settle();
    await end(w, 0, 0, 100);
    await done;
    expect(historyOf(w)).toEqual([expect.objectContaining({ dirty: true })]);
  });

  it('ends before any step, naming the file and line, when the history has a line that is not valid JSON', async () => {
    const valid = JSON.stringify({ steps: [] });
    const w = world({ files: { '/repo/.tmp/gate/history.jsonl': `${valid}\n{nope\n` } });
    expect(await runGate(w.deps)).toBe(1);
    expect(w.stderr).toHaveLength(1);
    expect(w.stderr[0]).toMatch(/^gate: \.tmp\/gate\/history\.jsonl line 2 is not valid JSON: /);
    expect(w.procs).toEqual([]);
    expect(w.stdout).toEqual([]);
  });

  it("refuses, before git or any step, a Node whose major is not .nvmrc's, and a missing .nvmrc (node-24-upgrade F3)", async () => {
    const old = world({ nodeVersion: 'v22.13.1' });
    expect(await runGate(old.deps)).toBe(1);
    expect(old.stderr).toEqual(["gate: Node v22.13.1 is running, not .nvmrc's 24: put Node 24 first on PATH\n"]);
    expect(old.gitCalls).toEqual([]);
    expect(old.procs).toEqual([]);

    const newer = world({ nodeVersion: 'v26.5.0' });
    expect(await runGate(newer.deps)).toBe(1);
    expect(newer.stderr).toEqual(["gate: Node v26.5.0 is running, not .nvmrc's 24: put Node 24 first on PATH\n"]);

    const missing = world({ nvmrc: null });
    expect(await runGate(missing.deps)).toBe(1);
    expect(missing.stderr).toEqual(['gate: .nvmrc is missing: it names the one Node major the gate runs on\n']);
    expect(missing.gitCalls).toEqual([]);
  });

  it('refuses an unknown argument naming it, and --open off macOS naming the reason', async () => {
    const unknown = world({ argv: ['--loud'] });
    expect(await runGate(unknown.deps)).toBe(1);
    expect(unknown.stderr).toEqual(['gate: unknown argument --loud: only --quiet and --open are accepted\n']);
    expect(unknown.procs).toEqual([]);
    expect(unknown.gitCalls).toEqual([]);

    const linux = world({ argv: ['--open'], platform: 'linux' });
    expect(await runGate(linux.deps)).toBe(1);
    expect(linux.stderr).toEqual(["gate: --open is refused on linux: it opens the page with macOS's open\n"]);
    expect(linux.procs).toEqual([]);
  });

  it('keeps only the 19 newest matching run folders at the start', async () => {
    const names = Array.from({ length: 22 }, (_, i) => `202610${String(i + 1).padStart(2, '0')}T000000Z-1`);
    const w = world({
      runs: [...names.toReversed(), 'notes', '20261001T000000Z', 'x-20261001T000000Z-1'],
      steps: [step('one')],
    });
    const done = runGate(w.deps);
    await settle();
    await end(w, 0, 0, 100);
    await done;
    expect(w.removed).toEqual(names.slice(0, 3).map((n) => `/repo/.tmp/gate/runs/${n}`));
    expect(w.made).toEqual(['/repo/.tmp/gate/runs', `/repo/${RUN_DIR}`]);
  });

  it('chooses the folders to delete by age, a lower pid first within a second', () => {
    expect(foldersToDelete(['20261001T000000Z-9'])).toEqual([]);
    const same = Array.from({ length: 20 }, (_, i) => `20261001T000000Z-${String(100 - i)}`);
    expect(foldersToDelete(same)).toEqual(['20261001T000000Z-81']);
    expect(formatRunId(START, 4242)).toBe(RUN_ID);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Arguments and durations

describe('arguments and durations (gate-modes R2, R12)', () => {
  it('accepts --quiet and --open, alone or together', () => {
    expect(parseArgs([], 'linux')).toEqual({ mode: 'normal', open: false });
    expect(parseArgs(['--quiet'], 'linux')).toEqual({ mode: 'quiet', open: false });
    expect(parseArgs(['--open'], 'darwin')).toEqual({ mode: 'normal', open: true });
    expect(parseArgs(['--quiet', '--open'], 'darwin')).toEqual({ mode: 'quiet', open: true });
  });

  it('writes a time in seconds below a minute, then minutes, then hours', () => {
    expect([0, 1500, 59_949, 60_000, 185_000, 3_599_000, 3_725_000].map(formatDuration)).toEqual([
      '0.0s',
      '1.5s',
      '59.9s',
      '1m00s',
      '3m05s',
      '59m59s',
      '1h02m05s',
    ]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// A3 — the digest

function numbered(count: number): string {
  return Array.from({ length: count }, (_, i) => `line ${String(i + 1)}`).join('\n') + '\n';
}

describe("a step's digest (gate-modes R3; A3)", () => {
  const LOG = '.tmp/gate/runs/x/s.log';

  it('is all of 120 lines of plain output, without ANSI escapes and npm banners, then the log line', () => {
    const output = `\u001B[1mbold\u001B[0m\n> asha@0.1.0 lint\n> eslint .\n${numbered(119)}`;
    const digest = plainDigest(output, LOG);
    expect(digest).toHaveLength(121);
    expect(digest[0]).toBe('bold');
    expect(digest[1]).toBe('line 1');
    expect(digest.at(-2)).toBe('line 119');
    expect(digest.at(-1)).toBe(`log: ${LOG}`);
  });

  it('is the first 20 and last 100 of 121 lines around a line saying how many were left out', () => {
    const output = `\u001B[1mbold\u001B[0m\n> @scope/pkg@0.1.0 lint\n> eslint .\n${numbered(120)}`;
    const digest = plainDigest(output, LOG);
    expect(digest).toHaveLength(122);
    expect(digest.slice(0, 21)).toEqual([
      'bold',
      ...Array.from({ length: 19 }, (_, i) => `line ${String(i + 1)}`),
      '… 1 lines left out …',
    ]);
    expect(digest[21]).toBe('line 21');
    expect(digest[120]).toBe('line 120');
    expect(digest.at(-1)).toBe(`log: ${LOG}`);
    expect(cleanLines('a\r\nb\n\n')).toEqual(['a', 'b', '']);
  });

  it('lists a vitest failure cut at 20 lines with the 20th replaced by …', () => {
    const progress: GateProgress = {
      ...startProgress(['f.test.ts']),
      failed: 1,
      failures: [{ file: 'f.test.ts', name: 'a > b', message: numbered(30).trimEnd() }],
    };
    const digest = vitestDigest(progress, LOG);
    expect(digest).toEqual([
      'FAIL f.test.ts > a > b',
      ...Array.from({ length: 18 }, (_, i) => `line ${String(i + 1)}`),
      '…',
      `log: ${LOG}`,
    ]);
    expect(digest).toHaveLength(21);
  });

  it('stops before a failure that would pass 148 lines and counts the failures left', () => {
    // Each failure is 1 + 9 = 10 lines: fourteen fit in 148 lines (140), the fifteenth would make 150.
    const failures = Array.from({ length: 16 }, (_, i) => ({
      file: 'f.test.ts',
      name: `t${String(i)}`,
      message: numbered(9).trimEnd(),
    }));
    const digest = vitestDigest({ ...startProgress(['f.test.ts']), failed: 16, failures }, LOG);
    expect(digest).toHaveLength(142);
    expect(digest[0]).toBe('FAIL f.test.ts > t0');
    expect(digest[130]).toBe('FAIL f.test.ts > t13');
    expect(digest.slice(140)).toEqual(['… 2 more failures (see the log)', `log: ${LOG}`]);
  });

  it('lists the errors outside tests after the failures, each at most 20 lines', () => {
    const progress: GateProgress = {
      ...startProgress(['f.test.ts']),
      failed: 1,
      failures: [{ file: 'f.test.ts', name: 'a', message: 'bad' }],
      errors: ['Unhandled\nsecond', numbered(25).trimEnd()],
    };
    const digest = vitestDigest(progress, LOG);
    expect(digest).toEqual([
      'FAIL f.test.ts > a',
      'bad',
      'Unhandled',
      'second',
      ...Array.from({ length: 19 }, (_, i) => `line ${String(i + 1)}`),
      '…',
      `log: ${LOG}`,
    ]);
  });

  it('is the plain digest for a vitest step that recorded nothing, or no progress file', () => {
    expect(buildDigest('oops\n', passingProgress, LOG)).toEqual(['oops', `log: ${LOG}`]);
    expect(buildDigest('oops\n', null, LOG)).toEqual(['oops', `log: ${LOG}`]);
    expect(buildDigest('oops\n', { ...passingProgress, errors: ['e'] }, LOG)).toEqual(['e', `log: ${LOG}`]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// A4 — the page

function view(name: string, status: StepView['status'], ms: number | null, lastPassMs: number | null): StepView {
  return { name, status, ms, lastPassMs };
}

describe('the progress of the run (gate-modes R5; A4)', () => {
  it('counts the static group as its largest and a running phase by its elapsed time', () => {
    const phases = [
      [view('a', 'passed', 10_000, 20_000), view('b', 'running', 30_000, 40_000)],
      [view('c', 'not-run', null, 60_000)],
    ];
    // The group is unfinished: 30 s of 40 s; the next phase has not started: 0 of 60 s.
    expect(computeProgress(phases)).toEqual({ fraction: 0.3, leftMs: 70_000 });
    const second = [
      [view('a', 'passed', 10_000, 20_000), view('b', 'passed', 38_000, 40_000)],
      [view('c', 'running', 15_000, 60_000)],
    ];
    expect(computeProgress(second)).toEqual({ fraction: 0.55, leftMs: 45_000 });
  });

  it('is the finished steps over all steps, with no time left, when a step has no last passing time', () => {
    const phases = [
      [view('a', 'passed', 10_000, 20_000), view('b', 'passed', 38_000, null)],
      [view('c', 'running', 15_000, 60_000)],
      [view('d', 'not-run', null, null)],
    ];
    expect(computeProgress(phases)).toEqual({ fraction: 0.5, leftMs: null });
  });

  it('caps a phase over its expected time at its expected time', () => {
    const phases = [[view('a', 'running', 90_000, 60_000)], [view('b', 'not-run', null, 40_000)]];
    expect(computeProgress(phases)).toEqual({ fraction: 0.6, leftMs: 40_000 });
  });
});

const HISTORY_ALL = JSON.stringify({
  id: 'old',
  commit: 'x',
  dirty: false,
  mode: 'normal',
  result: 'passed',
  ms: 1,
  steps: [
    { name: 'a', outcome: 'passed', ms: 20_000 },
    { name: 'b', outcome: 'passed', ms: 40_000 },
    { name: 'c:v', outcome: 'passed', ms: 100_000 },
    { name: 'd', outcome: 'passed', ms: 40_000 },
  ],
});

describe("the run's page (gate-modes R5; A4)", () => {
  const PAGE = `${ABS_RUN_DIR}/index.html`;

  it('shows the progress and time left of a run in progress, refreshes while running, and has no refresh tag at the end', async () => {
    const w = world({ files: { '/repo/.tmp/gate/history.jsonl': `${HISTORY_ALL}\n` } });
    const done = runGate(w.deps);
    await settle();
    // The group's expected time is 40 s of 180 s; 10 s in.
    w.advance(10_000);
    const running = w.files.get(PAGE) ?? '';
    expect(running).toContain('<meta http-equiv="refresh" content="2">');
    expect(running).toContain('<p data-state="running">running: progress 6%, time left 2m50s, elapsed 10.0s</p>');
    expect(running).toContain(
      '<tr class="running"><td>a</td><td>running</td><td>10.0s</td><td>20.0s</td><td></td></tr>',
    );
    expect(running).toContain('<tr class="not-run"><td>d</td><td>not-run</td><td></td><td>40.0s</td><td></td></tr>');
    await end(w, 0, 0, 10_000);
    await end(w, 1, 0, 10_000);
    // The group has taken 20 s; the vitest step has run 30 s of its 100 s.
    proc(w, 2).emit('<script>alert(1)</script>\nsome output\n');
    w.files.set(
      ABS_PROGRESS_FILE,
      JSON.stringify({ ...passingProgress, running: ['y.test.ts'], filesDone: 1, passed: 2 }),
    );
    w.advance(30_000);
    const midway = w.files.get(PAGE) ?? '';
    // Done: 40 s of the group + 30 s; left 110 s.
    expect(midway).toContain('<p data-state="running">running: progress 39%, time left 1m50s, elapsed 1m00s</p>');
    expect(midway).toContain(
      '<tr class="running"><td>c:v</td><td>running</td><td>30.0s</td><td>1m40s</td><td>files 1/2, passed 2, failed 0, skipped 0, running y.test.ts</td></tr>',
    );
    expect(midway).toContain('<pre>&lt;script&gt;alert(1)&lt;/script&gt;\nsome output</pre>');
    expect(midway).not.toContain('<script>');
    await end(w, 2, 0, 0);
    await end(w, 3, 0, 5000);
    await done;
    const last = w.files.get(PAGE) ?? '';
    expect(last).not.toContain('http-equiv');
    expect(last).toContain('<p data-state="passed">passed: progress 100%, time left 0.0s, elapsed 1m05s</p>');
    expect(last.match(/class="passed"/g)).toHaveLength(4);
  });

  it('shows the finished steps over all steps and no time left when a step has no last passing time', async () => {
    const w = world();
    const done = runGate(w.deps);
    await settle();
    await end(w, 0, 0, 1000);
    await end(w, 1, 0, 1000);
    w.advance(500);
    expect(w.files.get(PAGE)).toContain('<p data-state="running">running: progress 50%, elapsed 2.0s</p>');
    await end(w, 2, 1, 500);
    await done;
    const failed = w.files.get(PAGE) ?? '';
    expect(failed).toContain('<p data-state="failed">failed: progress 75%, elapsed 3.0s</p>');
    expect(failed).toContain('<h2>c:v failed</h2>');
    expect(failed).toContain(`<pre>log: ${RUN_DIR}/c-v.log</pre>`);
    expect(failed).not.toContain('http-equiv');
  });

  it('writes the page to a temporary file renamed over it, at each step start and end and every 2 s', async () => {
    const w = world({ steps: [step('one')] });
    const done = runGate(w.deps);
    await settle();
    const write = `write ${PAGE}.tmp`;
    const rename = `rename ${PAGE}.tmp ${PAGE}`;
    // At the run's start, and at the step's start.
    expect(w.ops).toEqual([write, rename, write, rename]);
    w.advance(5000);
    expect(w.ops).toHaveLength(8);
    await end(w, 0, 0, 0);
    await done;
    // At the step's end, and at the run's end.
    expect(w.ops).toHaveLength(12);
    expect(w.ops.every((op, i) => op === (i % 2 === 0 ? write : rename))).toBe(true);
    expect(w.files.has(`${PAGE}.tmp`)).toBe(false);
  });

  it('opens the page once, with its path, after the first write, under --open', async () => {
    const w = world({ argv: ['--open'], steps: [step('one')] });
    const done = runGate(w.deps);
    await settle();
    expect(w.opened).toEqual([PAGE]);
    expect(w.files.has(PAGE)).toBe(true);
    expect(w.atOpen).toHaveLength(1);
    expect(w.atOpen[0]?.ops).toEqual([`write ${PAGE}.tmp`, `rename ${PAGE}.tmp ${PAGE}`]);
    expect(w.atOpen[0]?.page).not.toBeNull();
    expect(w.atOpen[0]?.page).toContain('<tr class="not-run"><td>one</td><td>not-run</td>');
    await end(w, 0, 0, 100);
    await done;
    expect(w.opened).toEqual([PAGE]);
    expect(w.stderr).toEqual([]);
    const without = world({ steps: [step('one')] });
    const doneWithout = runGate(without.deps);
    await settle();
    expect(without.opened).toEqual([]);
    await end(without, 0, 0, 100);
    await doneWithout;
  });

  it('names the page and the reason when open fails, and goes on', async () => {
    const w = world({ argv: ['--open'], steps: [step('one')] });
    const failing: GateDeps = { ...w.deps, open: () => Promise.reject(new Error('open timed out')) };
    const done = runGate(failing);
    await settle();
    await end(w, 0, 0, 100);
    expect(await done).toBe(0);
    expect(w.stderr).toEqual([`gate: could not open the page ${PAGE}: open timed out\n`]);
  });

  it("shows a progress file that is not the reporter's as an error beside the step", () => {
    const html = renderPage({
      id: 'x',
      state: 'running',
      elapsedMs: 0,
      steps: [{ ...view('c', 'running', 0, null), progress: { error: 'bad <file>' }, tail: [], digest: null }],
      phases: [[{ ...view('c', 'running', 0, null), progress: null, tail: [], digest: null }]],
    });
    expect(html).toContain('<td>progress unreadable: bad &lt;file&gt;</td>');
  });

  // R5: all output on the page is HTML-escaped and ANSI-stripped, in every place it reaches the page.
  it.each([
    ['&', '&amp;'],
    ['<', '&lt;'],
    ['>', '&gt;'],
    ['"', '&quot;'],
  ])('escapes %s as %s in the run id, a step name, the output, the digest and the vitest cell', (raw, escaped) => {
    const esc = String.fromCodePoint(27);
    const text = (where: string): string => `${esc}[31m${where}${raw}x${esc}[0m`;
    const clean = (where: string): string => `${where}${escaped}x`;
    const running: StepView = view(text('run'), 'running', 0, null);
    const failed: StepView = view(text('bad'), 'failed', 1, null);
    const broken: StepView = view(text('err'), 'running', 0, null);
    const steps = [
      {
        ...running,
        progress: { progress: { ...passingProgress, running: [text('t1'), text('t2')] } },
        tail: [text('tail1'), text('tail2')],
        digest: null,
      },
      { ...failed, progress: null, tail: [], digest: [text('dig1'), text('dig2')] },
      { ...broken, progress: { error: text('perr') }, tail: [], digest: null },
    ];
    const html = renderPage({ id: text('id'), state: 'running', elapsedMs: 0, steps, phases: [steps] });
    for (const where of ['id', 'run', 'bad', 'err', 't1', 't2', 'tail1', 'tail2', 'dig1', 'dig2', 'perr']) {
      expect(html).not.toContain(`${where}${raw}x`);
    }
    expect(html).toContain(`<title>gate ${clean('id')}</title>`);
    expect(html).toContain(`<h1>gate ${clean('id')}</h1>`);
    expect(html).toContain(`<tr class="running"><td>${clean('run')}</td>`);
    expect(html).toContain(`running ${clean('t1')}, ${clean('t2')}</td></tr>`);
    expect(html).toContain(`<h2>${clean('run')} output</h2>`);
    expect(html).toContain(`<pre>${clean('tail1')}\n${clean('tail2')}</pre>`);
    expect(html).toContain(`<tr class="failed"><td>${clean('bad')}</td>`);
    expect(html).toContain(`<h2>${clean('bad')} failed</h2>`);
    expect(html).toContain(`<pre>${clean('dig1')}\n${clean('dig2')}</pre>`);
    expect(html).toContain(`<td>${clean('err')}</td><td>running</td>`);
    expect(html).toContain(`<td>progress unreadable: ${clean('perr')}</td>`);
    expect(html).not.toContain(esc);
  });

  it("parses a progress file and refuses one that is not the reporter's, naming its path", () => {
    expect(parseProgress(JSON.stringify(passingProgress), 'p.json')).toEqual(passingProgress);
    expect(() => parseProgress('{"files":[]}', 'p.json')).toThrow(
      'p.json is not a progress file of tools/gate/reporter.mts',
    );
    expect(() => parseProgress('[]', 'p.json')).toThrow('p.json is not a progress file of tools/gate/reporter.mts');
  });
});

describe('the times table (gate-modes R2)', () => {
  it('lines up the times and last passing times, with - where there is none', () => {
    expect(
      timesTable(
        [
          { name: 'lint', ms: 12_300, lastPassMs: 11_000 },
          { name: 'test:agents', ms: null, lastPassMs: null },
        ],
        12_300,
      ),
    ).toEqual([
      'step            time  last passing',
      'lint           12.3s         11.0s',
      'test:agents        -             -',
      'total          12.3s',
    ]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// A5 — the last passing times

describe('the history (gate-modes R5, R6; A5)', () => {
  const entry = (steps: { name: string; outcome: string; ms: number | null }[]): string =>
    JSON.stringify({ id: 'x', commit: 'c', dirty: false, mode: 'quiet', result: 'failed', ms: 1, steps });

  it("takes a step's last passing time from the newest line where it passed, not a later failure", () => {
    const text = [
      entry([
        { name: 'lint', outcome: 'passed', ms: 100 },
        { name: 'test', outcome: 'passed', ms: 5000 },
      ]),
      entry([
        { name: 'lint', outcome: 'passed', ms: 300 },
        { name: 'test', outcome: 'failed', ms: 9000 },
      ]),
      entry([
        { name: 'lint', outcome: 'passed', ms: 200 },
        { name: 'test', outcome: 'bound', ms: 900_000 },
        { name: 'build', outcome: 'not-run', ms: null },
      ]),
    ].join('\n');
    expect([...lastPassing(parseHistory(`${text}\n`, 'h.jsonl'))]).toEqual([
      ['lint', 200],
      ['test', 5000],
    ]);
  });

  it('refuses a line that is not an entry, naming the file and line', () => {
    expect(() => parseHistory('{"id":"x"}\n', 'h.jsonl')).toThrow('h.jsonl line 1 is not a history entry');
    expect(() => parseHistory('\n[]\n', 'h.jsonl')).toThrow('h.jsonl line 2 is not a history entry');
    expect(parseHistory('', 'h.jsonl')).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// A6 — the reporter's state changes

describe("the reporter's progress file (gate-modes R11; A6)", () => {
  it('changes by plain functions: a file starts, a test fails, a file ends, the run ends', () => {
    let p = startProgress(['a.test.ts', 'b.test.ts']);
    expect(p).toEqual({
      files: ['a.test.ts', 'b.test.ts'],
      filesDone: 0,
      running: [],
      passed: 0,
      failed: 0,
      skipped: 0,
      failures: [],
      errors: [],
    });
    p = moduleStarted(p, 'a.test.ts');
    p = moduleStarted(p, 'b.test.ts');
    expect(p.running).toEqual(['a.test.ts', 'b.test.ts']);
    p = testResult(p, { file: 'a.test.ts', name: 'x', state: 'passed', firstError: undefined });
    p = testResult(p, { file: 'a.test.ts', name: 'y', state: 'skipped', firstError: undefined });
    p = testResult(p, { file: 'a.test.ts', name: 'p', state: 'pending', firstError: undefined });
    p = testResult(p, {
      file: 'b.test.ts',
      name: 's > z',
      state: 'failed',
      firstError: { message: 'no', diff: '- 1\n+ 2' },
    });
    p = testResult(p, { file: 'b.test.ts', name: 'w', state: 'failed', firstError: undefined });
    p = moduleEnded(p, 'a.test.ts', ['hook failed']);
    expect(p).toEqual({
      files: ['a.test.ts', 'b.test.ts'],
      filesDone: 1,
      running: ['b.test.ts'],
      passed: 1,
      failed: 2,
      skipped: 1,
      failures: [
        { file: 'b.test.ts', name: 's > z', message: 'no\n- 1\n+ 2' },
        { file: 'b.test.ts', name: 'w', message: 'failed with no error recorded' },
      ],
      errors: ['hook failed'],
    });
    p = runEnded(p, [{ message: 'Unhandled Rejection', diff: '' }]);
    expect(p.running).toEqual([]);
    expect(p.errors).toEqual(['hook failed', 'Unhandled Rejection']);
    expect(errorText({ message: 'm', diff: '' })).toBe('m');
    expect(errorText({ message: 'm' })).toBe('m');
  });

  it('writes the exact JSON to a temporary file renamed over the progress file', () => {
    const calls: string[] = [];
    writeProgress('/p/c.progress.json', passingProgress, {
      writeFileSync: (path, text) => calls.push(`write ${path} ${text}`),
      renameSync: (from, to) => calls.push(`rename ${from} ${to}`),
    });
    expect(calls).toEqual([
      `write /p/c.progress.json.tmp ${JSON.stringify(passingProgress)}\n`,
      'rename /p/c.progress.json.tmp /p/c.progress.json',
    ]);
  });

  it('writes the progress at the run start, each file start and end, each test result and the run end', () => {
    const written: GateProgress[] = [];
    const reporter = new ProgressReporter('/p.json', (path, progress) => {
      expect(path).toBe('/p.json');
      written.push(progress);
    });
    const testModule = (suiteErrors: string[]) =>
      ({
        relativeModuleId: 'tests/a.test.ts',
        errors: () => [{ message: 'collect failed' }],
        children: { allSuites: () => suiteErrors.map((message) => ({ errors: () => [{ message }] })) },
      }) as never;
    const specification = (id: string) =>
      ({ moduleId: `/root/${id}`, project: { config: { root: '/root' } } }) as never;
    reporter.onTestRunStart([specification('tests/b.test.ts'), specification('tests/a.test.ts')]);
    reporter.onTestModuleStart(testModule([]));
    reporter.onTestCaseResult({
      module: { relativeModuleId: 'tests/a.test.ts' },
      fullName: 'works',
      result: () => ({ state: 'passed' }),
    } as never);
    reporter.onTestCaseResult({
      module: { relativeModuleId: 'tests/a.test.ts' },
      fullName: 'a > fails',
      result: () => ({ state: 'failed', errors: [{ message: 'expected 1 to be 2', diff: '- 2\n+ 1' }] }),
    } as never);
    reporter.onTestModuleEnd(testModule(['afterAll failed']));
    reporter.onTestRunEnd([], [{ message: 'Unhandled' }]);
    expect(written).toEqual([
      {
        files: ['tests/a.test.ts', 'tests/b.test.ts'],
        filesDone: 0,
        running: [],
        passed: 0,
        failed: 0,
        skipped: 0,
        failures: [],
        errors: [],
      },
      {
        files: ['tests/a.test.ts', 'tests/b.test.ts'],
        filesDone: 0,
        running: ['tests/a.test.ts'],
        passed: 0,
        failed: 0,
        skipped: 0,
        failures: [],
        errors: [],
      },
      {
        files: ['tests/a.test.ts', 'tests/b.test.ts'],
        filesDone: 0,
        running: ['tests/a.test.ts'],
        passed: 1,
        failed: 0,
        skipped: 0,
        failures: [],
        errors: [],
      },
      {
        files: ['tests/a.test.ts', 'tests/b.test.ts'],
        filesDone: 0,
        running: ['tests/a.test.ts'],
        passed: 1,
        failed: 1,
        skipped: 0,
        failures: [{ file: 'tests/a.test.ts', name: 'a > fails', message: 'expected 1 to be 2\n- 2\n+ 1' }],
        errors: [],
      },
      {
        files: ['tests/a.test.ts', 'tests/b.test.ts'],
        filesDone: 1,
        running: [],
        passed: 1,
        failed: 1,
        skipped: 0,
        failures: [{ file: 'tests/a.test.ts', name: 'a > fails', message: 'expected 1 to be 2\n- 2\n+ 1' }],
        errors: ['collect failed', 'afterAll failed'],
      },
      {
        files: ['tests/a.test.ts', 'tests/b.test.ts'],
        filesDone: 1,
        running: [],
        passed: 1,
        failed: 1,
        skipped: 0,
        failures: [{ file: 'tests/a.test.ts', name: 'a > fails', message: 'expected 1 to be 2\n- 2\n+ 1' }],
        errors: ['collect failed', 'afterAll failed', 'Unhandled'],
      },
    ]);
  });

  it('refuses to start, naming the variable, when ASHA_GATE_PROGRESS is unset', () => {
    const before = process.env['ASHA_GATE_PROGRESS'];
    delete process.env['ASHA_GATE_PROGRESS'];
    try {
      expect(() => new GateReporter()).toThrow(
        "ASHA_GATE_PROGRESS is not set: tools/gate/reporter.mts is the gate runner's reporter",
      );
    } finally {
      if (before !== undefined) process.env['ASHA_GATE_PROGRESS'] = before;
    }
  });
});
