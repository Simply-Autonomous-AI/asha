// `asha --start` (docs/plans/archive/idle-shutdown.md R8) against a fake daemon and a fake spawn: a daemon already
// running named in one line, exit 0, nothing spawned; none running started in the background as the auto-start starts
// it, waited for, then the same line; a start that fails (the daemon exits, or never answers within its bound) the
// auto-start's ✗ line naming the log, exit 1, nothing on stdout; a stopping daemon waited out first; a malformed
// daemon.json refused without a start; the tree's modules installed before the spawn, as the auto-start installs them;
// anything after --start a usage error that touches nothing. Every test asserts the whole recording of its fakes.

import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { EXIT, USAGE, runCli, type CliContext } from '../../src/cli/commands.js';
import { FakeFetch, NOT_INTERACTIVE, NO_PORTAL, RecordingLogger, json } from '../helpers/fakes.js';
import { FakeRuntime } from '../helpers/daemon-fakes.js';
import { toolModuleManifest, writeModuleDir } from '../helpers/modules.js';

const CREDENTIAL = 'c'.repeat(64);
const HEALTH = {
  ok: true,
  pid: 222,
  version: '9.9.9',
  build: 'cli-build-01',
  startedAt: '2026-12-06T00:00:00.000Z',
  agents: [],
};
const RUNNING_LINE = 'asha is running (pid 222, version 9.9.9)\n';

/** Every test's temporary home, removed after it. */
const homes: string[] = [];
afterEach(async () => {
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});

async function writeDaemonFile(home: string, content: unknown): Promise<void> {
  await mkdir(home, { recursive: true });
  await writeFile(join(home, 'daemon.json'), typeof content === 'string' ? content : JSON.stringify(content));
}

interface Options {
  /** The health the daemon answers, once its daemon.json is written; none: every connection refused. */
  readonly health?: unknown;
  /** Whether the spawned daemon writes its daemon.json at once (else it never answers). */
  readonly spawnWrites?: boolean;
  /** isAlive's answer for each pid it is asked about, in order; recorded. */
  readonly isAlive?: (pid: number, call: number) => boolean;
  readonly processCommand?: (pid: number) => Promise<string | null>;
  readonly serverStartMs?: number;
  /** The daemon's dependencies, which only a tree module's install asks for. */
  readonly dependencies?: CliContext['dependencies'];
}

/**
 * A context on a clock that moves only when the CLI sleeps. The daemon answers its health on port 6000 once its
 * daemon.json exists; the spawn is recorded and, with `spawnWrites`, writes that file as a real daemon would.
 */
async function context(options: Options = {}) {
  const home = await mkdtemp(join(tmpdir(), 'asha-cli-start-'));
  homes.push(home);
  const commands: number[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const spawned: { home: string; env: NodeJS.ProcessEnv }[] = [];
  const alive: number[] = [];
  const slept: number[] = [];
  const killed: [number, string][] = [];
  let now = 0;
  const fetches = new FakeFetch((url) => {
    if (options.health === undefined || !url.startsWith('http://127.0.0.1:6000/'))
      throw new TypeError('connect ECONNREFUSED');
    if (url.endsWith('/v1/health')) return json(200, options.health);
    throw new Error(`--start asked for ${url}`);
  });
  const ctx: CliContext = {
    env: { ASHA_HOME: home },
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    fetch: fetches.fetch,
    // An empty tree in the test's own folder: the start's module ensure finds no module.
    root: join(home, 'tree'),
    version: '9.9.9',
    build: 'cli-build-01',
    pid: 111,
    startDaemon: () => Promise.reject(new Error('startDaemon not expected: --start runs no daemon in this process')),
    createLogger: () => new RecordingLogger(),
    dependencies:
      options.dependencies ??
      (() => {
        throw new Error('dependencies not expected');
      }),
    shutdownSignals: () => () => undefined,
    exitWhenHeld: () => {
      throw new Error('exitWhenHeld not expected');
    },
    spawnServer: async (paths, env) => {
      spawned.push({ home: paths.home, env });
      if (options.spawnWrites === true)
        await writeDaemonFile(paths.home, { pid: 222, port: 6000, credential: CREDENTIAL });
      return 222;
    },
    kill: (pid, signal) => killed.push([pid, signal]),
    isAlive: (pid) => {
      alive.push(pid);
      return options.isAlive === undefined ? true : options.isAlive(pid, alive.length);
    },
    processRunning: () => {
      throw new Error('processRunning not expected');
    },
    now: () => now,
    sleep: (ms) => {
      slept.push(ms);
      now += ms;
      return Promise.resolve();
    },
    processCommand: (pid) => {
      commands.push(pid);
      return options.processCommand === undefined ? Promise.resolve(null) : options.processCommand(pid);
    },
    timing: {
      serverStartMs: options.serverStartMs ?? 200,
      serverStopMs: 200,
      streamIdleMs: 200,
      pollMs: 1,
      uploadAnswerMs: 260_000,
      downloadIdleMs: 30_000,
    },
    ...NOT_INTERACTIVE,
    ...NO_PORTAL,
    loginName: () => 'olga',
    cwd: () => home,
    homeDir: () => home,
  };
  /** Everything the fakes recorded, asserted whole by every test. */
  const recorded = () => ({
    out,
    err,
    spawned,
    alive,
    slept,
    killed,
    commands,
    urls: fetches.requests.map((r) => r.url),
  });
  return { ctx, home, fetches, recorded };
}

const HEALTH_6000 = 'http://127.0.0.1:6000/v1/health';

/** What a test expects of the fakes: nothing at all, but what it names. */
const nothing = { out: [], err: [], spawned: [], alive: [], slept: [], killed: [], commands: [], urls: [] };

describe('asha --start (idle-shutdown R8)', () => {
  it('a daemon already running: its line on stdout, exit 0, nothing spawned, killed or opened', async () => {
    const t = await context({ health: HEALTH });
    await writeDaemonFile(t.home, { pid: 222, port: 6000, credential: CREDENTIAL });
    expect(await runCli(['--start'], t.ctx)).toBe(EXIT.ok);
    expect(t.recorded()).toEqual({ ...nothing, out: [RUNNING_LINE], urls: [HEALTH_6000] });
    // The credential from daemon.json was sent.
    expect(new Headers(t.fetches.requests[0]?.init?.headers).get('authorization')).toBe(`Bearer ${CREDENTIAL}`);
  });

  it('none running: spawned in the background with this environment, polled until up, its line, exit 0', async () => {
    const t = await context({ health: HEALTH, spawnWrites: true });
    expect(await runCli(['--start'], t.ctx)).toBe(EXIT.ok);
    expect(t.recorded()).toEqual({
      ...nothing,
      out: [RUNNING_LINE],
      // Quiet by default: the start is said only with --verbose.
      spawned: [{ home: t.home, env: { ASHA_HOME: t.home } }],
      // One poll, which found the daemon it wrote, so the spawned pid was never checked.
      slept: [1],
      urls: [HEALTH_6000],
    });
  });

  it("the tree's modules installed before the spawn, as the auto-start installs them", async () => {
    const t = await context({
      health: HEALTH,
      spawnWrites: true,
      dependencies: () =>
        ({ runtime: new FakeRuntime('127.0.0.1') }) as unknown as ReturnType<CliContext['dependencies']>,
    });
    await writeModuleDir(
      toolModuleManifest(),
      {
        'index.mjs': 'export async function call() {}\n',
        'package-lock.json': '{"lockfileVersion":3,"packages":{"":{}}}\n',
      },
      join(t.home, 'tree', 'modules'),
    );
    expect(await runCli(['--start'], t.ctx)).toBe(EXIT.ok);
    expect((await stat(join(t.home, 'modules', 'fixture_tool', 'module.json'))).isFile()).toBe(true);
    expect(t.recorded()).toEqual({
      ...nothing,
      out: [RUNNING_LINE],
      spawned: [{ home: t.home, env: { ASHA_HOME: t.home } }],
      slept: [1],
      urls: [HEALTH_6000],
    });
  });

  it("a tree module that cannot be installed: the ensure's refusal, nothing spawned", async () => {
    const t = await context({ health: HEALTH, spawnWrites: true });
    const tool = await writeModuleDir(
      toolModuleManifest(),
      { 'index.mjs': 'export async function call() {}\n' },
      join(t.home, 'tree', 'modules'),
    );
    // Changed after its manifest was written: the install refuses it.
    await writeFile(join(tool, 'index.mjs'), 'tampered\n');
    const error = await runCli(['--start'], t.ctx).catch((e: unknown) => e);
    expect((error as Error).message).toMatch(
      /^the repository's modules could not all be installed:\n {2}fixture_tool: /,
    );
    expect(t.recorded()).toEqual(nothing);
  });

  it('with --verbose, the start is said on stderr, the log named; stdout the same line', async () => {
    const t = await context({ health: HEALTH, spawnWrites: true });
    expect(await runCli(['--start', '--verbose'], t.ctx)).toBe(EXIT.ok);
    expect(t.recorded()).toEqual({
      ...nothing,
      out: [RUNNING_LINE],
      err: [`› started the asha daemon (pid 222); log: ${join(t.home, 'logs', 'server.log')}\n`],
      spawned: [{ home: t.home, env: { ASHA_HOME: t.home } }],
      slept: [1],
      urls: [HEALTH_6000],
    });
  });

  it('a daemon of another build: the build warning, then its line with its own pid and version, exit 0', async () => {
    const t = await context({ health: { ...HEALTH, pid: 333, version: '9.9.8', build: 'old-build' } });
    await writeDaemonFile(t.home, { pid: 333, port: 6000, credential: CREDENTIAL });
    expect(await runCli(['--start'], t.ctx)).toBe(EXIT.ok);
    expect(t.recorded()).toEqual({
      ...nothing,
      out: ['asha is running (pid 333, version 9.9.8)\n'],
      err: [
        '⚠ the running daemon (pid 333, started 2026-12-06T00:00:00.000Z) runs a different build (old-build) than this asha (cli-build-01), and so do its agents. Run asha --stop to use this build.\n',
      ],
      urls: [HEALTH_6000],
    });
  });

  it('a daemon that exits during its start: the ✗ line naming the log, exit 1, nothing on stdout', async () => {
    const t = await context({ isAlive: () => false });
    expect(await runCli(['--start'], t.ctx)).toBe(EXIT.failed);
    expect(t.recorded()).toEqual({
      ...nothing,
      err: [`✗ the daemon exited during startup; see ${join(t.home, 'logs', 'server.log')}\n`],
      spawned: [{ home: t.home, env: { ASHA_HOME: t.home } }],
      alive: [222],
      slept: [1],
    });
  });

  it('a daemon that never answers: polled to the bound, then the ✗ line naming the log, exit 1', async () => {
    const t = await context({ serverStartMs: 20 });
    expect(await runCli(['--start'], t.ctx)).toBe(EXIT.failed);
    // 20 polls of pollMs on the CLI's clock, each finding no file and the spawned pid alive.
    expect(t.recorded()).toEqual({
      ...nothing,
      err: [`✗ the daemon did not answer within 20 ms; see ${join(t.home, 'logs', 'server.log')}\n`],
      spawned: [{ home: t.home, env: { ASHA_HOME: t.home } }],
      alive: Array.from({ length: 20 }, () => 222),
      slept: Array.from({ length: 20 }, () => 1),
    });
  });

  it('a stopping daemon: waited for, said on stderr, then a new one started and named, exit 0', async () => {
    // pid 444 is the stopping daemon: alive for the lookup and the first wait check, gone at the second.
    const t = await context({
      health: HEALTH,
      spawnWrites: true,
      isAlive: (pid, call) => pid !== 444 || call < 3,
      processCommand: (pid) =>
        Promise.resolve(pid === 444 ? '/usr/local/bin/node /opt/asha/dist/src/cli/main.js --server' : null),
    });
    await writeDaemonFile(t.home, { pid: 444, port: 5000, credential: CREDENTIAL, stopping: true });
    expect(await runCli(['--start'], t.ctx)).toBe(EXIT.ok);
    expect(t.recorded()).toEqual({
      ...nothing,
      out: [RUNNING_LINE],
      err: ['⚠ the asha daemon (pid 444) is stopping; waiting for it to stop\n'],
      spawned: [{ home: t.home, env: { ASHA_HOME: t.home } }],
      // The lookup's check, the wait's two; then the new daemon found on its first poll.
      alive: [444, 444, 444],
      // One wait between the wait's two checks, one start poll.
      slept: [1, 1],
      // Its command read once, by the lookup, to know it for an asha daemon.
      commands: [444],
      urls: [HEALTH_6000],
    });
  });

  it('a daemon still stopping past its bound: the ✗ line naming the log and the file, exit 1, nothing started', async () => {
    const t = await context({
      isAlive: () => true,
      processCommand: () => Promise.resolve('/usr/local/bin/node /opt/asha/dist/src/cli/main.js --server'),
    });
    await writeDaemonFile(t.home, { pid: 444, port: 5000, credential: CREDENTIAL, stopping: true });
    expect(await runCli(['--start'], t.ctx)).toBe(EXIT.failed);
    const recorded = t.recorded();
    expect({ ...recorded, alive: recorded.alive.length, slept: recorded.slept.length }).toEqual({
      ...nothing,
      err: [
        '⚠ the asha daemon (pid 444) is stopping; waiting for it to stop\n',
        `✗ the asha daemon (pid 444) was still stopping after 200 ms; see ${join(t.home, 'logs', 'daemon.jsonl')}, and if no asha daemon runs for this home, remove ${join(t.home, 'daemon.json')}\n`,
      ],
      // The lookup's check, then one each 1 ms poll of the 200 ms bound, and the last after it.
      alive: 202,
      slept: 200,
      commands: [444],
    });
  });

  it('a daemon.json that cannot be read: its ✗ line, exit 1, no daemon started', async () => {
    const t = await context();
    await writeDaemonFile(t.home, 'not json');
    expect(await runCli(['--start'], t.ctx)).toBe(EXIT.failed);
    expect(t.recorded()).toEqual({
      ...nothing,
      err: [
        `✗ ${join(t.home, 'daemon.json')} cannot be read as a daemon file: it is not JSON. If no asha daemon is running for this home, remove it.\n`,
      ],
    });
  });

  it.each([[['--start', 'now']], [['--start', '--status']], [['--start', 'user=bob']]])(
    '%j is a usage error: nothing read, spawned or sent, exit 2',
    async (argv) => {
      const t = await context({ health: HEALTH });
      // A daemon that answers: a lookup before the refusal would show as its health request.
      await writeDaemonFile(t.home, { pid: 222, port: 6000, credential: CREDENTIAL });
      expect(await runCli(argv, t.ctx)).toBe(EXIT.usage);
      expect(t.recorded()).toEqual({ ...nothing, err: [`--start takes nothing\n\n${USAGE}`] });
    },
  );

  it('--interactive refuses it as another mode', async () => {
    const t = await context({ health: HEALTH });
    await writeDaemonFile(t.home, { pid: 222, port: 6000, credential: CREDENTIAL });
    expect(await runCli(['--interactive', '--start'], t.ctx)).toBe(EXIT.usage);
    expect(t.recorded()).toEqual({ ...nothing, err: [`--interactive cannot be combined with --start\n\n${USAGE}`] });
  });

  it('the usage names it once, between --app and --server', () => {
    const block =
      '  asha --start     start the daemon in the background if it is not running,\n' +
      '                   and print its pid and version; opens nothing (after an\n' +
      '                   update: asha --stop, update, then asha --start)\n';
    expect(USAGE.split(block)).toHaveLength(2);
    const [before, after] = USAGE.split(block) as [string, string];
    expect([
      before.lastIndexOf('  asha --app ') > before.lastIndexOf('  asha --portal '),
      after.startsWith('  asha --server '),
    ]).toEqual([true, true]);
  });
});
