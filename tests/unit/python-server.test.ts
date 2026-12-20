// The `host` executor's server (docs/plans/archive/nonneural-3d-modeler.md R7, B6; A7's launch half, A8): the launch argument by
// argument — the bundle's Python, `-I -B`, the key file, one `--model` per entry — an environment of exactly the
// three variables and no `ASHA_*` or secret, a new key file written 0600 before every start, the verification failing
// the start `module_unavailable`, a `/health` without `sandboxed: true` killing the server, the 60,000 ms wait, the fourth
// restart in 10 minutes refused, the idle stop after 600,000 ms; and the call path — one request over the socket
// carrying the key, the result read back, a server that exits mid-call failing it and being started again; the
// production socket client against a real Unix-socket server, bounded to its answer's end; one start at a time per
// environment; the health poll going on only for a server not yet listening; the ps sampler bounded; and every
// recovered failure logged at warn (code review 20261103T112351Z round 1); and every timer a stop armed cancelled, one
// idle check per server, and stopAll waiting for each start under way and refusing what it overtook (round 2); and a
// server's exit watched from its launch — a start failing at the exit, an exit or a failed process nobody asked for
// dropped and logged, one the stops caused not, and no exit's rejection left unhandled (round 4); and a link or FIFO
// the sandboxed server left as its key file removed, never followed or opened (round 5, R5-SECURITY-001).

import { execFileSync } from 'node:child_process';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  HEALTH_POLL_MS,
  IDLE_STOP_MS,
  MAX_STARTS,
  START_TIMEOUT_MS,
  START_WINDOW_MS,
  STOP_GRACE_MS,
  MEMORY_SAMPLE_TIMEOUT_MS,
  PythonServer,
  PythonServerFailed,
  PythonServerRefused,
  SocketTimedOut,
  psMemorySampler,
  socketRequest,
  type HostEnvironment,
  type PythonServerProps,
  type ServerAnswer,
} from '../../src/daemon/python/server.js';
import { sandboxSocketPath } from '../../src/daemon/python/bundle.js';
import type { LaunchedProcess, ProcessLauncher } from '../../src/daemon/process/index.js';
import { present } from '../../src/shared/assert-present.js';
import type { HolderHandle } from '../../src/daemon/resources/scheduler.js';
import { RecordingLogger } from '../helpers/fakes.js';

const ENV: HostEnvironment = {
  pack: 'modeler_3d',
  env: 'mesh',
  venv: '/models/python-0123456789abcdef',
  bundle: '/models/python-0123456789abcdef/Python-6f86e1882dc8.app',
  entry: '/asha-home/modules/modeler_3d/python/mesh/serve.py',
  bundleId: 'ai.simplyautonomous.asha.python.6f86e1882dc8',
  memoryGiB: 4,
  models: [{ id: 'triposplat', folder: '/models/sha256-abcdef0123456789' }],
};

/** A scheduler that admits, or refuses with `refusal`, recording each request and each call on a holder (R6). */
class FakeAdmission {
  readonly calls: string[] = [];
  refusal: string | undefined;
  /** A laddered call's resize (R11) refused with this, when set. */
  resizeRefusal: string | undefined;
  readonly scheduler: PythonServerProps['scheduler'] = {
    admit: (request) => {
      this.calls.push(`admit ${request.kind} ${request.name} ${String(request.needGiB)}`);
      if (this.refusal !== undefined)
        return Promise.resolve({ ok: false, reason: 'insufficient_resources', detail: this.refusal });
      const calls = this.calls;
      const holder: HolderHandle = {
        setProcess: (pid, at) => {
          calls.push(`setProcess ${String(pid)} ${at}`);
        },
        resize: (needGiB) => {
          calls.push(`resize ${String(needGiB)}`);
          const refused = this.resizeRefusal;
          return Promise.resolve(
            refused === undefined
              ? {
                  ok: true,
                  done: (completed: boolean) => {
                    calls.push(`done ${String(needGiB)} ${String(completed)}`);
                  },
                }
              : { ok: false, reason: 'insufficient_resources', detail: refused },
          );
        },
        inUse: (busy) => {
          calls.push(`inUse ${String(busy)}`);
        },
        touch: () => {
          calls.push('touch');
        },
        stopping: () => {
          calls.push('stopping');
        },
        release: () => {
          calls.push('release');
        },
      };
      return Promise.resolve({ ok: true, holder });
    },
  };
}

/**
 * A controllable launched process: its exit settles when the test settles it; its kills are recorded. Its pid is
 * undefined for one that could not be started, as the launcher's is (launcher.ts' LaunchedProcess).
 */
class FakeProcess implements LaunchedProcess {
  readonly pid: number | undefined;
  readonly kills: NodeJS.Signals[] = [];
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  private settle: (exit: { code: number | null; signal: NodeJS.Signals | null }) => void = () => undefined;
  private reject: (error: Error) => void = () => undefined;

  constructor(pid: number | undefined) {
    this.pid = pid;
    this.exited = new Promise((resolve, reject) => {
      this.settle = resolve;
      this.reject = reject;
    });
  }

  /** Rejects `exited`, as the launcher does for a handle that failed once started (launcher.ts' LaunchedProcess). */
  fail(error: Error): void {
    this.reject(error);
  }

  kill(signal: NodeJS.Signals): void {
    this.kills.push(signal);
    if (signal === 'SIGKILL') this.settle({ code: null, signal });
  }

  exit(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.settle({ code, signal });
  }
}

interface Launch {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string | undefined;
  readonly logFile: string | null;
  readonly dieWithParent: boolean | undefined;
  readonly process: FakeProcess;
  /** The launch's line handler: what the tests call to play a line of the server's stderr. */
  readonly onLine: ((line: string) => void) | undefined;
}

/** One request the server made of its socket, every argument of it, the body parsed. */
interface Request {
  readonly socketPath: string;
  readonly method: string;
  readonly path: string;
  readonly key: string;
  readonly body: unknown;
  readonly timeoutMs: number;
}

/** A clock and scheduler the tests drive: `setTimer` runs its callback when the test advances the clock. */
class Clock {
  time = 0;
  private readonly timers: { at: number; callback: () => void }[] = [];
  readonly now = (): number => this.time;
  private readonly waiting: (() => void)[] = [];
  readonly setTimer = (callback: () => void, ms: number): (() => void) => {
    const timer = { at: this.time + ms, callback };
    this.timers.push(timer);
    for (const wake of this.waiting.splice(0)) wake();
    return () => {
      const at = this.timers.indexOf(timer);
      if (at >= 0) this.timers.splice(at, 1);
    };
  };
  /** How many timers are pending: 0 once every bound a settled request armed has been cancelled. */
  get size(): number {
    return this.timers.length;
  }
  /** Resolves once a timer is pending: at once when one is, else when the next is set. */
  pending(): Promise<void> {
    if (this.timers.length > 0) return Promise.resolve();
    return new Promise((resolve) => this.waiting.push(resolve));
  }
  /** Runs every timer due at or before `to`, in order. */
  advance(to: number): void {
    this.time = Math.max(this.time, to);
    for (;;) {
      const due = this.timers.filter((t) => t.at <= to).toSorted((a, b) => a.at - b.at)[0];
      if (due === undefined) return;
      this.time = Math.max(this.time, due.at);
      this.timers.splice(this.timers.indexOf(due), 1);
      due.callback();
    }
  }
}

/** What the tests' socket answers; an Error rejects the request. */
type Answers = (method: string, path: string, body: unknown) => Promise<ServerAnswer | Error>;

const health = (sandboxed = true): ServerAnswer => ({ status: 200, body: { ok: true, sandboxed } });
const result = (exitCode = 0): ServerAnswer => ({
  status: 200,
  body: { exit_code: exitCode, stdout: 'out', stderr: 'err' },
});

/**
 * The server under test, with a fake launcher, an injectable socket and the tests' clock, in `home` (a fresh one, from
 * {@link freshHome}), the user's home beside it in the same temporary folder unless given. `processOf` makes the
 * launch's process (given the launch's index), else a FakeProcess of pid 1000 + the index. Every launch, request and
 * entitlements render is recorded whole.
 */
function makeServer(
  home: string,
  answers: Answers,
  overrides: Partial<Pick<PythonServerProps, 'verify' | 'sampleMemory' | 'userHome'>> & {
    readonly processOf?: (index: number) => FakeProcess;
    readonly admission?: FakeAdmission;
  } = {},
): {
  server: PythonServer;
  launches: Launch[];
  requests: Request[];
  rendered: HostEnvironment[];
  logger: RecordingLogger;
  clock: Clock;
  userHome: string;
} {
  const clock = new Clock();
  const launches: Launch[] = [];
  const requests: Request[] = [];
  const rendered: HostEnvironment[] = [];
  const userHome = overrides.userHome ?? join(dirname(home), 'user');
  const launcher: ProcessLauncher = {
    launch: (command, args, options) => {
      const process = overrides.processOf?.(launches.length) ?? new FakeProcess(1000 + launches.length);
      launches.push({
        command,
        args,
        env: options.env,
        cwd: options.cwd,
        logFile: options.logFile,
        dieWithParent: options.dieWithParent,
        process,
        onLine: options.onLine,
      });
      return process;
    },
  };
  const logger = new RecordingLogger();
  const server = new PythonServer({
    launcher,
    logger,
    ashaHome: home,
    userHome,
    now: clock.now,
    setTimer: clock.setTimer,
    request: (socketPath, method, path, key, body, timeoutMs) => {
      const parsed = body === undefined ? undefined : (JSON.parse(body) as unknown);
      requests.push({ socketPath, method, path, key, body: parsed, timeoutMs });
      return answers(method, path, parsed).then((a) => (a instanceof Error ? Promise.reject(a) : a));
    },
    renderEntitlements: (env) => {
      rendered.push(env);
      return Promise.resolve('ENTITLEMENTS');
    },
    verify: overrides.verify ?? (() => Promise.resolve()),
    sampleMemory: overrides.sampleMemory ?? (() => Promise.resolve(2048)),
    scheduler: (overrides.admission ?? new FakeAdmission()).scheduler,
    startedAtOf: () => Promise.resolve('Wed Nov 25 17:06:02 2026'),
  });
  return { server, launches, requests, rendered, logger, clock, userHome };
}

/** A failure of a start or call: whether it is a PythonServerFailed, its reason and its whole detail. */
function failureOf(error: unknown): [boolean, string, string] {
  const failed = error as PythonServerFailed;
  return [error instanceof PythonServerFailed, failed.reason, failed.message];
}
/** The failure of a start or call refused because the daemon's stop has begun: its type, reason and detail. */
const stoppingOf = failureOf;
const STOPPING: [boolean, string, string] = [true, 'module_unavailable', 'the server of modeler_3d/mesh is stopping'];

/** The records a failure leaves: every warn and error, its level, event and fields. */
function failuresOf(logger: RecordingLogger): [string, string, unknown][] {
  return logger.entries.filter((e) => e.level !== 'info').map((e) => [e.level, e.event, e.fields]);
}

/** A connection refused, as Node's net module reports it: an Error with `code` ECONNREFUSED. */
function refused(): Error {
  return Object.assign(new Error('connect ECONNREFUSED /sock'), { code: 'ECONNREFUSED' });
}

/** Whether `promise` has settled by the next macrotask: what a fake timer's callback settled synchronously has. */
async function stateOf(promise: Promise<unknown>): Promise<'pending' | 'resolved' | 'rejected'> {
  const state: { now: 'pending' | 'resolved' | 'rejected' } = { now: 'pending' };
  void promise.then(
    () => {
      state.now = 'resolved';
    },
    () => {
      state.now = 'rejected';
    },
  );
  await new Promise((resolve) => setImmediate(resolve));
  return state.now;
}

/** A fresh folder with a short path: a Unix socket's path is at most 104 bytes on macOS. */
async function shortDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

const dirs: string[] = [];

/** A fresh ASHA home, `home` in its own temporary folder, removed after the test with everything the server wrote. */
async function freshHome(): Promise<string> {
  return join(await shortDir('asha-pys-'), 'home');
}
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

/**
 * Drives the clock while `promise` is pending, one poll interval a round, until it settles; at most `rounds`, else a
 * throw. Each round first waits until a timer is pending, so the bound counts poll rounds, not event-loop turns: the
 * start does real file I/O before its first timer, which a loaded machine stretched past a bound of 200 turns (the
 * 60,000 ms case failed under load, code review cr3 round 6). A round does not wait for real I/O begun once a timer
 * is pending — a stop's removal of the socket file — so a promise that settles only after such I/O is given an `until`
 * (past which it is awaited unbounded), or is awaited directly when no timer need fire (R1-REL-004).
 */
async function settle(promise: Promise<unknown>, clock: Clock, rounds: number, until = Infinity): Promise<unknown> {
  // A plain object property, not a `let`: the `.then` callbacks mutate it, which TypeScript does not see a bare
  // local's closures doing (see host.ts's `send()` for the same shape).
  const state = { done: false };
  const tracked = promise.then(
    (value) => {
      state.done = true;
      return value;
    },
    (error: unknown) => {
      state.done = true;
      return error;
    },
  );
  for (let round = 0; ; round += 1) {
    await Promise.race([tracked, clock.pending()]);
    // A turn of the event loop, so what the last timer started (a poll's answer, a rejection) runs to its end.
    await new Promise((resolve) => setImmediate(resolve));
    if (state.done) return tracked;
    if (round === rounds) throw new Error(`the promise never settled in ${String(rounds)} poll rounds`);
    // Never past `until`: once the clock is there, what settles the promise has fired, and moving on would fire the
    // timers it set after — the start's SIGKILL grace fired before its SIGTERM was asserted, 1 run in 16 under load.
    if (clock.time >= until) return tracked;
    clock.advance(Math.min(clock.time + HEALTH_POLL_MS, until));
  }
}

describe('the host server: the launch (R7, B7; A7)', () => {
  it("verifies and launches this home's bundle, never the venv's shared one, with its rendered entitlements (host-pack-auto-install R10)", async () => {
    const home = await freshHome();
    const verified: [string, string][] = [];
    const { server, launches } = makeServer(home, () => Promise.resolve(health()), {
      verify: (bundle, entitlements) => {
        verified.push([bundle, entitlements]);
        return Promise.resolve();
      },
    });
    await server.ensureStarted({ ...ENV });
    expect(verified).toEqual([['/models/python-0123456789abcdef/Python-6f86e1882dc8.app', 'ENTITLEMENTS']]);
    expect(launches.map((l) => l.command)).toEqual(['/models/python-0123456789abcdef/Python-6f86e1882dc8.app/Python']);
  });

  it('no server: refuses to start an environment that runs jobs alone, launching and verifying nothing (resource-scheduler R14, Answered 15, A30)', async () => {
    const home = await freshHome();
    const verified: string[] = [];
    const { server, launches } = makeServer(home, () => Promise.resolve(health()), {
      verify: (bundle) => {
        verified.push(bundle);
        return Promise.resolve();
      },
    });
    const jobOnly = Object.fromEntries(Object.entries(ENV).filter(([key]) => key !== 'entry')) as HostEnvironment;
    await expect(server.ensureStarted(jobOnly)).rejects.toEqual(
      new Error('environment modeler_3d/mesh runs jobs alone: it has no server to start (resource-scheduler R14)'),
    );
    expect([verified, launches]).toEqual([[], []]);
  });

  it('launches the bundle Python -I -B with the key file and one --model per entry, in the work folder, with exactly the three variables', async () => {
    const home = await freshHome();
    const { server, launches } = makeServer(home, () => Promise.resolve(health()));
    await server.ensureStarted({ ...ENV });
    // Every option of the launch: no log file, and the server dies with the daemon.
    expect(
      launches.map((l) => ({
        command: l.command,
        args: l.args,
        env: l.env,
        cwd: l.cwd,
        logFile: l.logFile,
        dieWithParent: l.dieWithParent,
      })),
    ).toEqual([
      {
        command: join(ENV.bundle, 'Python'),
        args: [
          '-I',
          '-B',
          ENV.entry,
          '--key-file',
          join(join(home, 'python-work', 'modeler_3d', 'mesh'), 'server.key'),
          '--model triposplat=/models/sha256-abcdef0123456789',
        ],
        env: {
          PATH: `${join(ENV.venv, 'bin')}:/usr/bin:/bin`,
          TMPDIR: join(home, 'python-work', 'modeler_3d', 'mesh'),
          PYTHONNOUSERSITE: '1',
        },
        cwd: join(home, 'python-work', 'modeler_3d', 'mesh'),
        logFile: null,
        dieWithParent: true,
      },
    ]);
    expect(Object.keys(launches[0]?.env ?? {})).toEqual(['PATH', 'TMPDIR', 'PYTHONNOUSERSITE']);
  });

  it("two packs' host environments of one id each get their own work folder and key: python-work/<pack>/<env>/", async () => {
    const home = await freshHome();
    const { server, launches } = makeServer(home, () => Promise.resolve(health()));
    const other: HostEnvironment = {
      ...ENV,
      pack: 'other_pack',
      entry: '/asha-home/modules/other_pack/python/mesh/serve.py',
      bundleId: 'ai.simplyautonomous.asha.python.2030986c8a79',
    };
    await server.ensureStarted({ ...ENV });
    await server.ensureStarted(other);
    const works = [join(home, 'python-work', 'modeler_3d', 'mesh'), join(home, 'python-work', 'other_pack', 'mesh')];
    expect(launches.map((l) => [l.cwd, l.env['TMPDIR'], l.args[4]])).toEqual(
      works.map((work) => [work, work, join(work, 'server.key')]),
    );
    const keys = await Promise.all(works.map((work) => readFile(join(work, 'server.key'), 'utf8')));
    expect(keys[0]).not.toBe(keys[1]);
  });

  it('the key file is written 0600 before the start', async () => {
    const home = await freshHome();
    const { server, launches } = makeServer(home, () => Promise.resolve(health()));
    await server.ensureStarted({ ...ENV });
    expect(await readFile(join(join(home, 'python-work', 'modeler_3d', 'mesh'), 'server.key'), 'utf8')).toMatch(
      /^[0-9a-f]{64}$/,
    );
    expect((await stat(join(join(home, 'python-work', 'modeler_3d', 'mesh'), 'server.key'))).mode & 0o777).toBe(0o600);
    expect(launches).toHaveLength(1);
  });

  it('the bundle failing verification fails the start module_unavailable, naming the bundle, starting nothing', async () => {
    const home = await freshHome();
    const { server, launches, rendered } = makeServer(home, () => Promise.resolve(health()), {
      verify: () => Promise.reject(new Error("the bundle's entitlements are not the rendered ones")),
    });
    expect(failureOf(await server.ensureStarted({ ...ENV }).catch((e: unknown) => e))).toEqual([
      true,
      'module_unavailable',
      "the bundle of environment mesh of pack modeler_3d does not verify: the bundle's entitlements are not the rendered ones",
    ]);
    expect(rendered).toEqual([ENV]);
    expect(launches).toHaveLength(0);
  });

  it('a /health without sandboxed: true kills the server and fails not_sandboxed', async () => {
    const home = await freshHome();
    const { server, launches } = makeServer(home, () => Promise.resolve(health(false)));
    expect(failureOf(await server.ensureStarted({ ...ENV }).catch((e: unknown) => e))).toEqual([
      true,
      'module_unavailable',
      'the server of modeler_3d/mesh reported {"ok":true,"sandboxed":false}: not_sandboxed',
    ]);
    expect(launches[0]?.process.kills).toEqual(['SIGTERM']);
  });

  it('no sandboxed answer within 60,000 ms kills the server and fails the start', async () => {
    const home = await freshHome();
    const { server, launches, clock, requests, logger, userHome } = makeServer(home, () => Promise.reject(refused()));
    // The bound is the 60,000 ms this test names, polled every 500 ms (the R26 unit-test review's R1-SEM-008).
    expect([START_TIMEOUT_MS, HEALTH_POLL_MS]).toEqual([60_000, 500]);
    const pending = server.ensureStarted({ ...ENV }).then(
      () => undefined,
      (e: unknown) => e,
    );
    // Poll by poll up to the bound — each round waits for the next poll's timer, so it counts polls, not loop turns.
    while (clock.time < 60_000) {
      await clock.pending();
      await new Promise((resolve) => setImmediate(resolve));
      clock.advance(clock.time + HEALTH_POLL_MS);
    }
    await clock.pending();
    await new Promise((resolve) => setImmediate(resolve));
    // At 60,000 ms the poll that failed is not past the bound: the start waits on, its server not stopped. One poll
    // a round, at 0, 500, …, 60,000 ms: 121 (the R26 unit-test review's R2-MCK-004).
    expect([clock.time, launches[0]?.process.kills, requests.length]).toEqual([60_000, [], 121]);
    const error = (await settle(
      pending,
      clock,
      200,
      // The start fails at its first poll past the bound (server.ts: `now() - started > START_TIMEOUT_MS`).
      START_TIMEOUT_MS + HEALTH_POLL_MS,
    )) as PythonServerFailed;
    expect(error.reason).toBe('module_unavailable');
    // The detail names the last poll's failure, so a start that times out says why (R1-DESIGN-001).
    expect(error.message).toBe(
      'the server of modeler_3d/mesh did not answer a sandboxed /health within 60000 ms; its last poll failed: connect ECONNREFUSED /sock',
    );
    expect(launches[0]?.process.kills).toEqual(['SIGTERM']);
    clock.advance(clock.time + STOP_GRACE_MS);
    expect(launches[0]?.process.kills).toEqual(['SIGTERM', 'SIGKILL']);
    // One server launched, and every poll — the 122nd at 60,500 ms, the first past the bound — the same /health over
    // its socket with this start's key, each within its own 500 ms.
    expect(launches).toHaveLength(1);
    const key = await readFile(join(home, 'python-work', 'modeler_3d', 'mesh', 'server.key'), 'utf8');
    const poll = {
      socketPath: sandboxSocketPath(ENV.bundleId, userHome),
      method: 'GET',
      path: '/health',
      key,
      body: undefined,
      timeoutMs: HEALTH_POLL_MS,
    };
    expect(requests).toEqual(Array.from({ length: 122 }, () => poll));
    // A failed start is thrown, not logged, and the stop's own kill is no exit to report.
    expect(failuresOf(logger)).toEqual([]);
  });

  it('the fourth start in 10 minutes is refused; one past the window is allowed again', async () => {
    const home = await freshHome();
    const { server, clock, launches, rendered } = makeServer(home, () => Promise.resolve(health()));
    for (let i = 0; i < MAX_STARTS; i += 1) {
      const started = await server.ensureStarted({ ...ENV });
      (started.process as FakeProcess).exit(0);
      // The exited server is dropped the way an idle stop drops it, so the next call starts it again; the clock
      // does not move, so every start stays inside the 10-minute window.
      expect(server.stopIdle(clock.time + IDLE_STOP_MS + 1)).toEqual(['modeler_3d/mesh']);
    }
    expect(failureOf(await server.ensureStarted({ ...ENV }).catch((e: unknown) => e))).toEqual([
      true,
      'module_unavailable',
      'the server of modeler_3d/mesh was started 3 times in 600 s: the fourth start is refused',
    ]);
    // Refused before anything of a start: nothing launched, and the entitlements not rendered for it.
    expect(launches).toHaveLength(MAX_STARTS);
    expect(rendered).toEqual([ENV, ENV, ENV]);
    clock.advance(START_WINDOW_MS + 1);
    const again = await server.ensureStarted({ ...ENV });
    expect((again.process as FakeProcess).kills).toEqual([]);
    // Re-rendered before every start (R7): once for each of the four.
    expect(launches).toHaveLength(MAX_STARTS + 1);
    expect(rendered).toEqual([ENV, ENV, ENV, ENV]);
  });
});

describe('the host server: the call (R7, B6; A8)', () => {
  it('posts one /call over the socket carrying the key, and reads the result back', async () => {
    const home = await freshHome();
    const { server, launches, requests, userHome } = makeServer(home, (method) =>
      Promise.resolve(method === 'GET' ? health() : result(0)),
    );
    const outcome = await server.call(
      { ...ENV },
      'mesh_gen_splat',
      { image: '/in/image.png', out: '/out' },
      '/dir',
      480_000,
    );
    expect(outcome).toEqual({ exit_code: 0, stdout: 'out', stderr: 'err' });
    expect(launches).toHaveLength(1);
    // Both requests over this bundle's socket, with the key written for this start, each within its own bound.
    const key = await readFile(join(home, 'python-work', 'modeler_3d', 'mesh', 'server.key'), 'utf8');
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    const socketPath = sandboxSocketPath(ENV.bundleId, userHome);
    expect(requests).toEqual([
      { socketPath, method: 'GET', path: '/health', key, body: undefined, timeoutMs: HEALTH_POLL_MS },
      {
        socketPath,
        method: 'POST',
        path: '/call',
        key,
        body: { command: 'mesh_gen_splat', args: { image: '/in/image.png', out: '/out' }, dir: '/dir' },
        timeoutMs: 480_000,
      },
    ]);
    launches[0]?.process.exit(0);
  });

  it('an unparseable answer fails the call module_unavailable', async () => {
    const home = await freshHome();
    const { server, launches } = makeServer(home, (method) =>
      method === 'GET' ? Promise.resolve(health()) : Promise.resolve({ status: 200, body: 'not json' }),
    );
    expect(failureOf(await server.call({ ...ENV }, 'c', {}, '/dir', 1000).catch((e: unknown) => e))).toEqual([
      true,
      'module_unavailable',
      'the answer of modeler_3d/mesh to /call does not read as a result: "not json"',
    ]);
    launches[0]?.process.exit(0);
  });

  it('a server that exits mid-call fails the call module_unavailable, its exit logged', async () => {
    const home = await freshHome();
    // The health check answers at once; the server exits once the call is posted, and the call's request rejects at
    // that exit: the exit is mid-call, whatever the start's real I/O took.
    const servers: FakeProcess[] = [];
    const { server, logger } = makeServer(
      home,
      (method, path) => {
        if (method === 'GET' && path === '/health') return Promise.resolve(health());
        const process = present(servers[0], 'the launched server');
        process.exit(1);
        return process.exited.then(() => new Error('the socket is gone'));
      },
      {
        processOf: (index) => {
          const process = new FakeProcess(1000 + index);
          servers.push(process);
          return process;
        },
      },
    );
    expect(failureOf(await server.call({ ...ENV }, 'c', {}, '/dir', 1000).catch((e: unknown) => e))).toEqual([
      true,
      'module_unavailable',
      'the call to modeler_3d/mesh failed: the socket is gone',
    ]);
    expect(failuresOf(logger)).toEqual([
      ['warn', 'module.server_exited', { server: 'modeler_3d/mesh', pid: 1000, code: 1, signal: null }],
    ]);
  });

  it("the server's memory is sampled at each call's end and logged", async () => {
    const home = await freshHome();
    const { server, launches, logger } = makeServer(home, (method) =>
      method === 'GET' ? Promise.resolve(health()) : Promise.resolve(result(0)),
    );
    await server.call({ ...ENV }, 'c', {}, '/dir', 1000);
    expect(logger.entries).toEqual([
      {
        level: 'info',
        event: 'python_server.memory',
        fields: { module: 'modeler_3d', env: 'mesh', pid: 1000, rssKb: 2048 },
      },
    ]);
    launches[0]?.process.exit(0);
  });

  it('a server with no call for 600,000 ms is stopped by its own idle check, and stopIdle stops one past it', async () => {
    const home = await freshHome();
    const { server, clock, logger } = makeServer(home, () => Promise.resolve(health()));
    const running = await server.ensureStarted({ ...ENV });
    clock.advance(IDLE_STOP_MS - 1);
    expect(server.stopIdle(clock.time)).toEqual([]);
    // The server's own idle check, armed at its start, fires at 600,000 ms.
    clock.advance(clock.time + 2);
    expect((running.process as FakeProcess).kills).toEqual(['SIGTERM']);
    expect(logger.entries).toEqual([
      { level: 'info', event: 'module.server_idle_stopped', fields: { server: 'modeler_3d/mesh' } },
    ]);
    expect(server.stopIdle(clock.time)).toEqual([]);
    clock.advance(clock.time + STOP_GRACE_MS);
    expect((running.process as FakeProcess).kills).toEqual(['SIGTERM', 'SIGKILL']);
  });

  it('a call re-arms the idle check: a server called again is kept', async () => {
    const home = await freshHome();
    const { server, clock, launches } = makeServer(home, (method) =>
      method === 'GET' ? Promise.resolve(health()) : Promise.resolve(result(0)),
    );
    await server.call({ ...ENV }, 'c', {}, '/dir', 1000);
    clock.advance(IDLE_STOP_MS - 1);
    await server.call({ ...ENV }, 'c', {}, '/dir', 1000);
    clock.advance(clock.time + 2);
    expect(launches[0]?.process.kills).toEqual([]);
    launches[0]?.process.exit(0);
  });

  it('a call in flight past the idle bound is not stopped, and the idle stop fires 600,000 ms after it ends (text-to-image R6)', async () => {
    const home = await freshHome();
    const answer: { finish?: (a: ServerAnswer) => void } = {};
    const { server, clock, launches, logger } = makeServer(home, (method) =>
      method === 'GET'
        ? Promise.resolve(health())
        : new Promise<ServerAnswer>((resolve) => {
            answer.finish = resolve;
          }),
    );
    await server.ensureStarted({ ...ENV });
    const started = clock.time;
    const call = server.call({ ...ENV }, 'c', {}, '/dir', 1_800_000);
    while (answer.finish === undefined) await new Promise((resolve) => setImmediate(resolve));
    // The call has run IDLE_STOP_MS + 1 ms from the server's first millisecond: its idle check fired and re-armed.
    clock.advance(started + IDLE_STOP_MS + 1);
    expect(launches[0]?.process.kills).toEqual([]);
    expect(server.stopIdle(clock.time)).toEqual([]);
    answer.finish(result(0));
    await call;
    const ended = clock.time;
    clock.advance(ended + IDLE_STOP_MS - 1);
    expect(launches[0]?.process.kills).toEqual([]);
    clock.advance(ended + IDLE_STOP_MS);
    expect(launches[0]?.process.kills).toEqual(['SIGTERM']);
    expect(logger.events('info').filter((e) => e === 'module.server_idle_stopped')).toHaveLength(1);
  });

  it('each step line goes to the call its tag names — never a later call, when one that timed out is still sampling — and an untagged or unknown-tag line is logged and dropped (image-generation R25)', async () => {
    const home = await freshHome();
    const finish: { resolve: (a: ServerAnswer) => void; reject: (e: Error) => void }[] = [];
    const { server, launches, logger } = makeServer(home, (method) =>
      method === 'GET'
        ? Promise.resolve(health())
        : new Promise<ServerAnswer>((resolve, reject) => {
            finish.push({ resolve, reject });
          }),
    );
    await server.ensureStarted({ ...ENV });
    const seen: string[] = [];
    const onStep = (who: string) => (p: { step: number; total: number }) => {
      seen.push(`${who} ${String(p.step)}/${String(p.total)}`);
    };
    const first = server.call({ ...ENV }, 'c', {}, '/work/4f1c2a9e0b7d', 1_800_000, onStep('first'));
    while (finish.length < 1) await new Promise((resolve) => setImmediate(resolve));
    const second = server.call({ ...ENV }, 'c', {}, '/work/9a8b7c6d5e4f', 1_800_000, onStep('second'));
    while (finish.length < 2) await new Promise((resolve) => setImmediate(resolve));
    const play = present(launches[0]?.onLine, "the server's line handler");
    const lines = [
      'mesh server: step 1/4 call 4f1c2a9e0b7d',
      // The second call's line, while the first is still the oldest in flight: the tag decides, not the order.
      'mesh server: step 1/2 call 9a8b7c6d5e4f',
      // diffusers' progress bar, after a carriage return with no newline, ends up before the next step line.
      'Generating:  25%|##5       | 1/4 [00:01<00:03,  1.00s/it]mesh server: step 2/4 call 4f1c2a9e0b7d',
      // Not step lines: another environment's, a step past its total, the server's other lines.
      'other server: step 3/4 call 4f1c2a9e0b7d',
      'mesh server: step 5/4 call 4f1c2a9e0b7d',
      'mesh server: ru_maxrss 1024',
    ];
    for (const line of lines) play(line);
    // The first call times out; the server, one thread, is still sampling it.
    present(finish[0], "the first call's answer").reject(new Error('timed out after 1800000 ms'));
    await expect(first).rejects.toThrow('the call to modeler_3d/mesh failed: timed out after 1800000 ms');
    const late = [
      'mesh server: step 3/4 call 4f1c2a9e0b7d',
      'mesh server: step 2/2',
      'mesh server: step 2/2 call 9a8b7c6d5e4f',
    ];
    for (const line of late) play(line);
    present(finish[1], "the second call's answer").resolve(result(0));
    await second;
    play('mesh server: step 2/2 call 9a8b7c6d5e4f');
    expect(seen).toEqual(['first 1/4', 'second 1/2', 'first 2/4', 'second 2/2']);
    // The timed-out call's late line, the untagged line and the settled call's line: each logged, none credited.
    expect(logger.entries.filter((e) => e.event === 'module.step_unmatched')).toEqual([
      {
        level: 'warn',
        event: 'module.step_unmatched',
        fields: {
          module: 'modeler_3d',
          env: 'mesh',
          call: '4f1c2a9e0b7d',
          line: 'mesh server: step 3/4 call 4f1c2a9e0b7d',
        },
      },
      {
        level: 'warn',
        event: 'module.step_unmatched',
        fields: { module: 'modeler_3d', env: 'mesh', call: null, line: 'mesh server: step 2/2' },
      },
      {
        level: 'warn',
        event: 'module.step_unmatched',
        fields: {
          module: 'modeler_3d',
          env: 'mesh',
          call: '9a8b7c6d5e4f',
          line: 'mesh server: step 2/2 call 9a8b7c6d5e4f',
        },
      },
    ]);
    // Every line is still logged as the server's stderr, as before.
    expect(
      logger.entries.filter((e) => e.event === 'module.stderr').map((e) => (e.fields as { line: string }).line),
    ).toEqual([...lines, ...late, 'mesh server: step 2/2 call 9a8b7c6d5e4f']);
    launches[0]?.process.exit(0);
  });

  it('stopAll stops every server and nothing starts after it', async () => {
    const home = await freshHome();
    const { server, launches, clock } = makeServer(home, () => Promise.resolve(health()));
    const running = await server.ensureStarted({ ...ENV });
    const stopping = server.stopAll();
    clock.advance(clock.time + STOP_GRACE_MS);
    await stopping;
    expect((running.process as FakeProcess).kills).toEqual(['SIGTERM', 'SIGKILL']);
    expect(stoppingOf(await server.ensureStarted({ ...ENV }).catch((e: unknown) => e))).toEqual(STOPPING);
    expect(launches).toHaveLength(1);
  });
});

/** A Unix-socket HTTP server in a short temporary folder, answering with `handle`; each request's parts recorded. */
async function listen(handle: (req: IncomingMessage, res: ServerResponse) => void): Promise<{
  readonly path: string;
  readonly server: Server;
  readonly requests: {
    method: string | undefined;
    url: string | undefined;
    key: unknown;
    type: unknown;
    body: string;
  }[];
  /** Resolves when the first request's body has been read. */
  readonly received: Promise<undefined>;
}> {
  const path = join(await shortDir('asha-sock-'), 's');
  const requests: { method: string | undefined; url: string | undefined; key: unknown; type: unknown; body: string }[] =
    [];
  const { promise: received, resolve: receivedOne } = Promise.withResolvers<undefined>();
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      requests.push({
        method: req.method,
        url: req.url,
        key: req.headers['x-asha-key'],
        type: req.headers['content-type'],
        body: Buffer.concat(chunks).toString('utf8'),
      });
      receivedOne(undefined);
      handle(req, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  return { path, server, requests, received };
}

/** Closes a test server, its open connections first: one that never answered holds its connection open. */
async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
}

describe("what a server holds of its last call's rung (docs/plans/archive/film-crew.md R33)", () => {
  const EDIT = {
    env: 'modeler_3d/mesh',
    rung: 'joyai-image-edit',
    peakGiB: 95.9,
    floorGiB: 27,
    command: 'edit',
    name: 'JoyAI-Image-Edit',
  };
  const FAST = {
    env: 'modeler_3d/mesh',
    rung: 'lightning',
    peakGiB: 82.6,
    floorGiB: 27,
    command: 'edit',
    name: 'Lightning',
  };

  it('is recorded only while the server runs, replaced by its next call, and cleared when its process exits', async () => {
    const home = await freshHome();
    const { server, launches } = makeServer(home, (method) =>
      method === 'GET' ? Promise.resolve(health()) : Promise.resolve(result(0)),
    );
    // No server yet: a call that could start none records nothing, since no exit would clear it.
    server.completed(EDIT);
    expect(server.held()).toEqual([]);
    await server.call({ ...ENV }, 'c', {}, '/dir', 1000);
    server.completed(EDIT);
    expect(server.held()).toEqual([EDIT]);
    // A call the server never answered — refused before it was posted — records nothing: it loaded no rung.
    server.completed(FAST);
    expect(server.held()).toEqual([EDIT]);
    await server.call({ ...ENV }, 'c', {}, '/dir', 1000);
    server.completed(FAST);
    expect(server.held()).toEqual([FAST]);
    // Another environment's server is not running: nothing of it is held.
    server.completed({ ...EDIT, env: 'other/env' });
    expect(server.held()).toEqual([FAST]);
    present(launches[0], 'the launched server').process.exit(0);
    await new Promise((resolve) => setImmediate(resolve));
    expect(server.held()).toEqual([]);
  });

  it("is kept through an idle stop until the stopped process has exited, and a new server's record is not cleared by the old one's exit", async () => {
    const home = await freshHome();
    const { server, launches, clock } = makeServer(home, (method) =>
      method === 'GET' ? Promise.resolve(health()) : Promise.resolve(result(0)),
    );
    await server.call({ ...ENV }, 'c', {}, '/dir', 1000);
    server.completed(EDIT);
    // Stopped for idleness: out of the map, its process not yet gone, so what it holds is still held.
    clock.advance(IDLE_STOP_MS + 1);
    expect(server.stopIdle(clock.time)).toEqual([]);
    const old = present(launches[0], 'the first server').process;
    expect(old.kills).toEqual(['SIGTERM']);
    expect(server.held()).toEqual([EDIT]);
    // A new server of the same environment starts and completes a call before the old process is gone.
    await server.call({ ...ENV }, 'c', {}, '/dir', 1000);
    server.completed(FAST);
    expect(launches).toHaveLength(2);
    expect(server.held()).toEqual([FAST]);
    old.exit(0);
    await new Promise((resolve) => setImmediate(resolve));
    expect(server.held()).toEqual([FAST]);
    present(launches[1], 'the second server').process.exit(0);
    await new Promise((resolve) => setImmediate(resolve));
    expect(server.held()).toEqual([]);
  });
});

describe('the socket client: one request over the Unix socket, bounded until its answer ends (R1-RELIABILITY-001)', () => {
  it('answers with the status and the parsed JSON body, sends the key and the body, and cancels its bound', async () => {
    const clock = new Clock();
    const { path, server, requests } = await listen((_req, res) => {
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end('{"exit_code":0,"stdout":"out","stderr":""}');
    });
    try {
      const answer = await socketRequest(clock.setTimer)(path, 'POST', '/call', 'KEY', '{"command":"c"}', 1000);
      expect(answer).toEqual({ status: 201, body: { exit_code: 0, stdout: 'out', stderr: '' } });
      expect(requests).toEqual([
        { method: 'POST', url: '/call', key: 'KEY', type: 'application/json', body: '{"command":"c"}' },
      ]);
      expect(clock.size).toBe(0);
    } finally {
      await close(server);
    }
  });

  it("a body that does not parse as JSON is the answer's raw text, with its status", async () => {
    const clock = new Clock();
    const { path, server, requests } = await listen((_req, res) => {
      res.writeHead(503);
      res.end('not json');
    });
    try {
      const answer = await socketRequest(clock.setTimer)(path, 'GET', '/health', 'KEY', undefined, 500);
      expect(answer).toEqual({ status: 503, body: 'not json' });
      expect(requests).toEqual([{ method: 'GET', url: '/health', key: 'KEY', type: 'application/json', body: '' }]);
      expect(clock.size).toBe(0);
    } finally {
      await close(server);
    }
  });

  it('a socket nobody listens on rejects with ENOENT, and its bound is cancelled', async () => {
    const clock = new Clock();
    const path = join(await shortDir('asha-sock-'), 'absent');
    const error = (await socketRequest(clock.setTimer)(path, 'GET', '/health', 'KEY', undefined, 500).catch(
      (e: unknown) => e,
    )) as NodeJS.ErrnoException;
    expect(error.code).toBe('ENOENT');
    expect(clock.size).toBe(0);
  });

  it('a server that accepts the request and never answers is rejected at the bound, SocketTimedOut, not before', async () => {
    const clock = new Clock();
    const closed = Promise.withResolvers<undefined>();
    const { path, server, received } = await listen((req) => {
      req.socket.on('close', () => {
        closed.resolve(undefined);
      });
    });
    try {
      const answer = socketRequest(clock.setTimer)(path, 'POST', '/call', 'KEY', '{}', 1000);
      const caught = answer.catch((e: unknown) => e);
      await received;
      clock.advance(999);
      expect(await stateOf(answer)).toBe('pending');
      clock.advance(1000);
      expect(await stateOf(answer)).toBe('rejected');
      const error = (await caught) as SocketTimedOut;
      expect(error).toBeInstanceOf(SocketTimedOut);
      expect(error.message).toBe("the server's answer to POST /call passed its bound of 1000 ms");
      expect([error.method, error.path, error.timeoutMs]).toEqual(['POST', '/call', 1000]);
      // The request is destroyed: the server sees its connection close.
      await closed.promise;
    } finally {
      await close(server);
    }
  });
});

describe('the start is single-flight per environment (R1-RELIABILITY-002)', () => {
  it('two first calls to one environment with no key file yet launch one server, and both are answered', async () => {
    const home = await freshHome();
    const { server, launches } = makeServer(home, (method) =>
      method === 'GET' ? Promise.resolve(health()) : Promise.resolve(result(0)),
    );
    const outcomes = await Promise.allSettled([
      server.call({ ...ENV }, 'c', {}, '/dir', 1000),
      server.call({ ...ENV }, 'c', {}, '/dir', 1000),
    ]);
    expect(outcomes).toEqual([
      { status: 'fulfilled', value: { exit_code: 0, stdout: 'out', stderr: 'err' } },
      { status: 'fulfilled', value: { exit_code: 0, stdout: 'out', stderr: 'err' } },
    ]);
    expect(launches).toHaveLength(1);
  });

  it('two first calls with a key file left by an earlier start launch one server, with a new key, not the left one', async () => {
    const home = await freshHome();
    const work = join(home, 'python-work', 'modeler_3d', 'mesh');
    await mkdir(work, { recursive: true });
    await writeFile(join(work, 'server.key'), 'a'.repeat(64), { mode: 0o600 });
    const { server, launches } = makeServer(home, () => Promise.resolve(health()));
    const [first, second] = await Promise.all([server.ensureStarted({ ...ENV }), server.ensureStarted({ ...ENV })]);
    expect(launches).toHaveLength(1);
    expect(second).toBe(first);
    expect(first.key).toMatch(/^[0-9a-f]{64}$/);
    expect(first.key).not.toBe('a'.repeat(64));
    expect(await readFile(join(work, 'server.key'), 'utf8')).toBe(first.key);
  });

  it('a failed start is forgotten: the next call starts the server again', async () => {
    const home = await freshHome();
    const polls = { count: 0 };
    const { server, launches } = makeServer(home, () => {
      polls.count += 1;
      return Promise.resolve(health(polls.count > 1));
    });
    const error = (await server.ensureStarted({ ...ENV }).catch((e: unknown) => e)) as PythonServerFailed;
    expect(error.message).toContain('not_sandboxed');
    const running = await server.ensureStarted({ ...ENV });
    expect(launches).toHaveLength(2);
    expect(running.process).toBe(launches[1]?.process);
  });
});

describe('the health poll continues only on the failures a start expects (R1-DESIGN-001)', () => {
  it('an unexpected poll failure stops the server and is rethrown as it is', async () => {
    const home = await freshHome();
    const denied = Object.assign(new Error('connect EACCES /sock'), { code: 'EACCES' });
    const { server, launches, clock } = makeServer(home, () => Promise.reject(denied));
    // Awaited, never driven by the clock: the first poll fails it, and what follows — the stop's removal of the socket
    // file — is real I/O, which no count of poll rounds bounds (it outlasted 3 under load, R1-REL-004). Nothing waits on
    // a timer, so the clock does not move: the SIGKILL's grace is still pending, never fired.
    expect(await server.ensureStarted({ ...ENV }).catch((e: unknown) => e)).toBe(denied);
    expect(launches[0]?.process.kills).toEqual(['SIGTERM']);
    expect([clock.time, clock.size]).toEqual([0, 1]);
  });

  it.each([
    ['no socket file yet (ENOENT)', () => Object.assign(new Error('connect ENOENT /sock'), { code: 'ENOENT' })],
    ['nobody accepting on it (ECONNREFUSED)', refused],
    [
      "no answer within the poll's own bound (SocketTimedOut)",
      () => new SocketTimedOut('GET', '/health', HEALTH_POLL_MS),
    ],
  ])(
    'a poll that fails as a server not yet listening does — %s — is expected: the poll goes on',
    async (_name, failure) => {
      const home = await freshHome();
      const polls = { count: 0 };
      const { server, launches, clock, userHome } = makeServer(home, () => {
        polls.count += 1;
        return Promise.resolve(polls.count === 1 ? failure() : health());
      });
      const started = await settle(server.ensureStarted({ ...ENV }), clock, 3);
      expect(started).toEqual({
        process: launches[0]?.process,
        pid: 1000,
        key: await readFile(join(home, 'python-work', 'modeler_3d', 'mesh', 'server.key'), 'utf8'),
        socketPath: sandboxSocketPath(ENV.bundleId, userHome),
        lastUsed: 0,
        answered: 0,
        inFlight: 0,
        calls: [],
        cancelIdle: expect.any(Function) as unknown,
        stopAsked: false,
        ended: undefined,
        holder: expect.any(Object) as unknown,
      });
      expect(polls.count).toBe(2);
      expect(launches[0]?.process.kills).toEqual([]);
    },
  );
});

describe("a stop's failures are logged, never dropped (R1-DESIGN-001)", () => {
  it('a socket file the stop cannot remove is logged module.socket_remove_failed', async () => {
    const home = await freshHome();
    const userHome = await shortDir('asha-user-');
    const socketPath = sandboxSocketPath(ENV.bundleId, userHome);
    // A folder where the socket file should be: rm without `recursive` refuses it (ERR_FS_EISDIR).
    await mkdir(socketPath, { recursive: true });
    const { server, logger } = makeServer(home, () => Promise.resolve(health(false)), { userHome });
    await expect(server.ensureStarted({ ...ENV })).rejects.toThrow('not_sandboxed');
    const warned = logger.entries.filter((e) => e.event === 'module.socket_remove_failed');
    expect(warned.map((e) => [e.level, e.fields['server'], e.fields['path']])).toEqual([
      ['warn', 'modeler_3d/mesh', socketPath],
    ]);
    expect((warned[0]?.fields['error'] as NodeJS.ErrnoException).code).toBe('ERR_FS_EISDIR');
  });

  it('stopAll logs a socket file it cannot remove, and a server whose exit rejects, and still drops both', async () => {
    const home = await freshHome();
    const userHome = await shortDir('asha-user-');
    const socketPath = sandboxSocketPath(ENV.bundleId, userHome);
    await mkdir(socketPath, { recursive: true });
    const { server, logger, launches } = makeServer(home, () => Promise.resolve(health()), { userHome });
    await server.ensureStarted({ ...ENV });
    const broken = new Error('the watch failed: kill EPERM');
    launches[0]?.process.fail(broken);
    await server.stopAll();
    expect(logger.entries.filter((e) => e.level === 'warn').map((e) => [e.event, e.fields['server']])).toEqual([
      ['module.server_exit_failed', 'modeler_3d/mesh'],
      ['module.socket_remove_failed', 'modeler_3d/mesh'],
    ]);
    expect(logger.entries.find((e) => e.event === 'module.server_exit_failed')?.fields['error']).toBe(broken);
    expect(launches[0]?.process.kills).toEqual(['SIGTERM']);
    expect(server.stopIdle(Number.MAX_SAFE_INTEGER)).toEqual([]);
  });
});

describe('the memory sampler: ps -o rss=, bounded, every failure logged (R1-DESIGN-001, R1-COVERAGE-001)', () => {
  /** A stand-in for ps: a shell script in a fresh folder, `body` its commands. */
  async function script(body: string): Promise<string> {
    const file = join(await shortDir('asha-ps-'), 'ps');
    await writeFile(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return file;
  }

  it("reads ps's rss in KiB for the pid, its arguments exactly -o rss= -p <pid>", async () => {
    const clock = new Clock();
    const logger = new RecordingLogger();
    const dir = await shortDir('asha-ps-args-');
    const command = await script(`printf '%s\\n' "$@" > '${dir}/args'\necho '  2048'`);
    expect(await psMemorySampler({ logger, setTimer: clock.setTimer, command })(4242)).toBe(2048);
    expect(await readFile(join(dir, 'args'), 'utf8')).toBe('-o\nrss=\n-p\n4242\n');
    expect(logger.entries).toEqual([]);
    expect(clock.size).toBe(0);
  });

  it("the real ps reads this process's own rss, a whole number of KiB above 0", async () => {
    const clock = new Clock();
    const logger = new RecordingLogger();
    const rss = await psMemorySampler({ logger, setTimer: clock.setTimer })(process.pid);
    expect(Number.isInteger(rss)).toBe(true);
    expect(rss).toBeGreaterThan(0);
    expect(logger.entries).toEqual([]);
  });

  it('output that is no number reads undefined and is logged python_server.memory_sample_failed', async () => {
    const clock = new Clock();
    const logger = new RecordingLogger();
    const command = await script('echo nope\necho why >&2\nexit 1');
    expect(await psMemorySampler({ logger, setTimer: clock.setTimer, command })(4242)).toBeUndefined();
    expect(logger.entries).toEqual([
      {
        level: 'warn',
        event: 'python_server.memory_sample_failed',
        fields: { pid: 4242, command, code: 1, signal: null, stdout: 'nope', stderr: 'why' },
      },
    ]);
    expect(clock.size).toBe(0);
  });

  it('a ps that cannot start reads undefined and is logged, with its error', async () => {
    const clock = new Clock();
    const logger = new RecordingLogger();
    const command = join(await shortDir('asha-ps-'), 'absent');
    expect(await psMemorySampler({ logger, setTimer: clock.setTimer, command })(4242)).toBeUndefined();
    expect(logger.entries.map((e) => [e.level, e.event, e.fields['pid'], e.fields['command']])).toEqual([
      ['warn', 'python_server.memory_sample_failed', 4242, command],
    ]);
    expect((logger.entries[0]?.fields['error'] as NodeJS.ErrnoException).code).toBe('ENOENT');
    expect(clock.size).toBe(0);
  });

  it(`a ps that has not finished within ${String(MEMORY_SAMPLE_TIMEOUT_MS)} ms is killed, reads undefined and is logged`, async () => {
    const clock = new Clock();
    const logger = new RecordingLogger();
    const command = await script('exec /bin/sleep 30');
    const sample = psMemorySampler({ logger, setTimer: clock.setTimer, command })(4242);
    clock.advance(MEMORY_SAMPLE_TIMEOUT_MS - 1);
    expect(await stateOf(sample)).toBe('pending');
    clock.advance(MEMORY_SAMPLE_TIMEOUT_MS);
    expect(await stateOf(sample)).toBe('resolved');
    expect(await sample).toBeUndefined();
    expect(logger.entries).toEqual([
      {
        level: 'warn',
        event: 'python_server.memory_sample_failed',
        fields: { pid: 4242, command, timeoutMs: MEMORY_SAMPLE_TIMEOUT_MS },
      },
    ]);
  });
});

describe("the launch's lines, the key read and the production defaults (R1-COVERAGE-001)", () => {
  it("the watch's pid line names the pid sampled after a call, and every line is logged module.stderr", async () => {
    const home = await freshHome();
    const sampled: number[] = [];
    const { server, launches, logger } = makeServer(
      home,
      (method) => (method === 'GET' ? Promise.resolve(health()) : Promise.resolve(result(0))),
      {
        sampleMemory: (pid) => {
          sampled.push(pid);
          return Promise.resolve(2048);
        },
      },
    );
    await server.ensureStarted({ ...ENV });
    launches[0]?.onLine?.('asha-watch: pid 4242');
    launches[0]?.onLine?.('loading the model');
    await server.call({ ...ENV }, 'c', {}, '/dir', 1000);
    expect(sampled).toEqual([4242]);
    expect(logger.entries.filter((e) => e.event === 'module.stderr').map((e) => e.fields)).toEqual([
      { module: 'modeler_3d', env: 'mesh', line: 'asha-watch: pid 4242' },
      { module: 'modeler_3d', env: 'mesh', line: 'loading the model' },
    ]);
    expect(logger.entries.find((e) => e.event === 'python_server.memory')?.fields['pid']).toBe(4242);
  });

  it('a pid line after its server has stopped changes nothing, and is still logged', async () => {
    const home = await freshHome();
    const { server, launches, logger, clock } = makeServer(home, () => Promise.resolve(health()));
    const running = await server.ensureStarted({ ...ENV });
    expect(server.stopIdle(clock.time + IDLE_STOP_MS + 1)).toEqual(['modeler_3d/mesh']);
    launches[0]?.onLine?.('asha-watch: pid 4242');
    expect(running.pid).toBe(1000);
    expect(logger.entries.filter((e) => e.event === 'module.stderr').map((e) => e.fields['line'])).toEqual([
      'asha-watch: pid 4242',
    ]);
  });

  it("a directory where the key file goes fails the start with the removal's error, launching nothing", async () => {
    const home = await freshHome();
    await mkdir(join(home, 'python-work', 'modeler_3d', 'mesh', 'server.key'), { recursive: true });
    const { server, launches } = makeServer(home, () => Promise.resolve(health()));
    const error = (await server.ensureStarted({ ...ENV }).catch((e: unknown) => e)) as NodeJS.ErrnoException;
    expect(error.code).toBe('ERR_FS_EISDIR');
    expect(launches).toHaveLength(0);
  });

  it('a link the server left as its key file is removed, never followed: its target is neither read nor written (R5-SECURITY-001)', async () => {
    const home = await freshHome();
    const work = join(home, 'python-work', 'modeler_3d', 'mesh');
    await mkdir(work, { recursive: true });
    const secret = join(home, 'secret');
    await writeFile(secret, 'b'.repeat(64), { mode: 0o644 });
    await symlink(secret, join(work, 'server.key'));
    const { server, launches } = makeServer(home, () => Promise.resolve(health()));
    const running = await server.ensureStarted({ ...ENV });
    expect(running.key).toMatch(/^[0-9a-f]{64}$/);
    expect(running.key).not.toBe('b'.repeat(64));
    const left = await lstat(join(work, 'server.key'));
    expect([left.isFile(), left.isSymbolicLink(), left.mode & 0o777]).toEqual([true, false, 0o600]);
    expect(await readFile(join(work, 'server.key'), 'utf8')).toBe(running.key);
    expect(await readFile(secret, 'utf8')).toBe('b'.repeat(64));
    expect((await stat(secret)).mode & 0o777).toBe(0o644);
    expect(launches).toHaveLength(1);
  });

  it('a FIFO the server left as its key file is removed, never opened: the start does not wait on it (R5-SECURITY-001)', async () => {
    const home = await freshHome();
    const work = join(home, 'python-work', 'modeler_3d', 'mesh');
    await mkdir(work, { recursive: true });
    execFileSync('mkfifo', ['-m', '600', join(work, 'server.key')]);
    const { server, launches } = makeServer(home, () => Promise.resolve(health()));
    const running = await server.ensureStarted({ ...ENV });
    expect((await lstat(join(work, 'server.key'))).isFile()).toBe(true);
    expect(await readFile(join(work, 'server.key'), 'utf8')).toBe(running.key);
    expect(launches).toHaveLength(1);
  });

  it('a call whose server stopAll has already dropped fails module_unavailable, its server not looked for again', async () => {
    const home = await freshHome();
    const pending: { fail?: (error: Error) => void } = {};
    const { server, launches, logger, clock } = makeServer(home, (method) =>
      method === 'GET'
        ? Promise.resolve(health())
        : new Promise<ServerAnswer | Error>((resolve) => {
            pending.fail = resolve;
          }),
    );
    const call = server.call({ ...ENV }, 'c', {}, '/dir', 1000).catch((e: unknown) => e);
    while (pending.fail === undefined) await new Promise((resolve) => setImmediate(resolve));
    const stopping = server.stopAll();
    clock.advance(clock.time + STOP_GRACE_MS);
    await stopping;
    expect(launches[0]?.process.kills).toEqual(['SIGTERM', 'SIGKILL']);
    pending.fail(new Error('the socket is gone'));
    const error = (await call) as PythonServerFailed;
    expect(error).toBeInstanceOf(PythonServerFailed);
    expect(error.message).toBe('the call to modeler_3d/mesh failed: the socket is gone');
    expect(logger.events('warn')).toEqual([]);
  });

  it('with no verify injected, the real codesign refuses a home with no bundle: the start fails module_unavailable', async () => {
    const home = await freshHome();
    const venv = await shortDir('asha-venv-');
    const clock = new Clock();
    const server = new PythonServer({
      launcher: {
        launch: () => {
          throw new Error('nothing is launched when the bundle does not verify');
        },
      },
      logger: new RecordingLogger(),
      ashaHome: home,
      userHome: join(dirname(home), 'user'),
      now: clock.now,
      setTimer: clock.setTimer,
      request: () => Promise.resolve(health()),
      renderEntitlements: () => Promise.resolve('ENTITLEMENTS'),
      scheduler: new FakeAdmission().scheduler,
      startedAtOf: () => Promise.resolve('Wed Nov 25 17:06:02 2026'),
    });
    const bundle = join(venv, 'Python-6f86e1882dc8.app');
    const error = (await server.ensureStarted({ ...ENV, venv, bundle }).catch((e: unknown) => e)) as PythonServerFailed;
    expect(error).toBeInstanceOf(PythonServerFailed);
    expect(error.reason).toBe('module_unavailable');
    expect(error.message).toBe(
      `the bundle of environment mesh of pack modeler_3d does not verify: the bundle ${bundle} does not verify: codesign exited 1`,
    );
  });

  it("with no sampler injected, the real ps samples the server's pid after a call", async () => {
    const home = await freshHome();
    const clock = new Clock();
    const logger = new RecordingLogger();
    const launched: { onLine?: (line: string) => void } = {};
    const server = new PythonServer({
      launcher: {
        launch: (_command, _args, options) => {
          launched.onLine = options.onLine;
          return new FakeProcess(1000);
        },
      },
      logger,
      ashaHome: home,
      userHome: join(dirname(home), 'user'),
      now: clock.now,
      setTimer: clock.setTimer,
      request: (_socketPath, method) => Promise.resolve(method === 'GET' ? health() : result(0)),
      renderEntitlements: () => Promise.resolve('ENTITLEMENTS'),
      scheduler: new FakeAdmission().scheduler,
      startedAtOf: () => Promise.resolve('Wed Nov 25 17:06:02 2026'),
      verify: () => Promise.resolve(),
    });
    await server.ensureStarted({ ...ENV });
    // The watch's pid line names this test's own process: a pid the real ps can read.
    launched.onLine?.(`asha-watch: pid ${String(process.pid)}`);
    await server.call({ ...ENV }, 'c', {}, '/dir', 1000);
    const memory = logger.entries.find((e) => e.event === 'python_server.memory');
    expect(memory?.fields['pid']).toBe(process.pid);
    expect(Number.isInteger(memory?.fields['rssKb'])).toBe(true);
    expect(memory?.fields['rssKb']).toBeGreaterThan(0);
    expect(logger.events('warn')).toEqual([]);
  });
});

/** Resolves on the next macrotask: what the microtasks before it started has run to its next real wait. */
function turn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe('a stop cancels every timer it armed, and stopAll leaves no timer pending (R2-RELIABILITY-001)', () => {
  it('one live idle check per server: a start arms one, each call re-arms it, a second server arms its own', async () => {
    const home = await freshHome();
    const { server, clock } = makeServer(home, (method) =>
      method === 'GET' ? Promise.resolve(health()) : Promise.resolve(result(0)),
    );
    await server.ensureStarted({ ...ENV });
    expect(clock.size).toBe(1);
    await server.call({ ...ENV }, 'c', {}, '/dir', 1000);
    expect(clock.size).toBe(1);
    await server.call({ ...ENV }, 'c', {}, '/dir', 1000);
    expect(clock.size).toBe(1);
    await server.call(
      { ...ENV, pack: 'other_pack', bundleId: 'ai.simplyautonomous.asha.python.2030986c8a79' },
      'c',
      {},
      '/dir',
      1000,
    );
    expect(clock.size).toBe(2);
  });

  it('after a call that finished just before, stopAll cancels the idle check, and the SIGKILL at the exit: 0 pending', async () => {
    const home = await freshHome();
    const { server, clock, launches } = makeServer(home, (method) =>
      method === 'GET' ? Promise.resolve(health()) : Promise.resolve(result(0)),
    );
    await server.call({ ...ENV }, 'c', {}, '/dir', 1000);
    expect(clock.size).toBe(1);
    const stopping = server.stopAll();
    expect(launches[0]?.process.kills).toEqual(['SIGTERM']);
    launches[0]?.process.exit(0);
    await stopping;
    expect(clock.size).toBe(0);
    expect(launches[0]?.process.kills).toEqual(['SIGTERM']);
  });

  it('a call in flight when stopAll runs arms nothing when it settles after: 0 pending', async () => {
    const home = await freshHome();
    const pending: { fail?: (error: Error) => void } = {};
    const { server, clock, launches } = makeServer(home, (method) =>
      method === 'GET'
        ? Promise.resolve(health())
        : new Promise<ServerAnswer | Error>((resolve) => {
            pending.fail = resolve;
          }),
    );
    const call = server.call({ ...ENV }, 'c', {}, '/dir', 1000).catch((e: unknown) => e);
    while (pending.fail === undefined) await turn();
    const stopping = server.stopAll();
    launches[0]?.process.exit(null, 'SIGTERM');
    await stopping;
    expect(clock.size).toBe(0);
    pending.fail(new Error('the socket is gone'));
    expect(failureOf(await call)).toEqual([
      true,
      'module_unavailable',
      'the call to modeler_3d/mesh failed: the socket is gone',
    ]);
    expect(clock.size).toBe(0);
  });

  it('an idle stop cancels its SIGKILL once the server exits, and stopAll after it: 0 pending', async () => {
    const home = await freshHome();
    const { server, clock, launches } = makeServer(home, () => Promise.resolve(health()));
    await server.ensureStarted({ ...ENV });
    clock.advance(IDLE_STOP_MS);
    expect(launches[0]?.process.kills).toEqual(['SIGTERM']);
    expect(clock.size).toBe(1);
    launches[0]?.process.exit(0);
    await turn();
    expect(clock.size).toBe(0);
    await server.stopAll();
    expect(clock.size).toBe(0);
    expect(launches[0]?.process.kills).toEqual(['SIGTERM']);
  });

  it('stopAll waits for the exit of a server an idle stop is still stopping, its SIGKILL at the grace: 0 pending', async () => {
    const home = await freshHome();
    const { server, clock, launches } = makeServer(home, () => Promise.resolve(health()));
    await server.ensureStarted({ ...ENV });
    clock.advance(IDLE_STOP_MS);
    const stopping = server.stopAll();
    expect(await stateOf(stopping)).toBe('pending');
    clock.advance(IDLE_STOP_MS + STOP_GRACE_MS);
    expect(launches[0]?.process.kills).toEqual(['SIGTERM', 'SIGKILL']);
    expect(await stateOf(stopping)).toBe('resolved');
    expect(clock.size).toBe(0);
  });

  it('a start whose /health fails stops its server with the SIGKILL alone pending, cancelled at the exit', async () => {
    const home = await freshHome();
    const { server, clock, launches } = makeServer(home, () => Promise.resolve(health(false)));
    await expect(server.ensureStarted({ ...ENV })).rejects.toThrow('not_sandboxed');
    expect(clock.size).toBe(1);
    launches[0]?.process.exit(0);
    await turn();
    expect(clock.size).toBe(0);
  });

  it('a server that exits mid-call is dropped with its idle check cancelled: 0 pending', async () => {
    const home = await freshHome();
    const pending: { fail?: (error: Error) => void } = {};
    const { server, clock, launches } = makeServer(home, (method) =>
      method === 'GET'
        ? Promise.resolve(health())
        : new Promise<ServerAnswer | Error>((resolve) => {
            pending.fail = resolve;
          }),
    );
    const call = server.call({ ...ENV }, 'c', {}, '/dir', 1000).catch((e: unknown) => e);
    while (pending.fail === undefined) await turn();
    launches[0]?.process.exit(1);
    pending.fail(new Error('the socket is gone'));
    expect(failureOf(await call)).toEqual([
      true,
      'module_unavailable',
      'the call to modeler_3d/mesh failed: the socket is gone',
    ]);
    expect(clock.size).toBe(0);
  });

  it('a stop whose exit rejects logs module.server_exit_failed and still cancels its SIGKILL', async () => {
    const home = await freshHome();
    const { server, clock, launches, logger } = makeServer(home, () => Promise.resolve(health()));
    await server.ensureStarted({ ...ENV });
    const broken = new Error('the watch failed: kill EPERM');
    expect(server.stopIdle(clock.time + IDLE_STOP_MS + 1)).toEqual(['modeler_3d/mesh']);
    launches[0]?.process.fail(broken);
    await turn();
    expect(logger.entries.filter((e) => e.level === 'warn').map((e) => [e.event, e.fields])).toEqual([
      ['module.server_exit_failed', { server: 'modeler_3d/mesh', error: broken }],
    ]);
    expect(clock.size).toBe(0);
  });
});

describe('stopAll waits for the starts in progress, and nothing it began stopping is launched or served (R2-RELIABILITY-002)', () => {
  it('a stopAll as the start begins: no verification, no launch, the call fails stopping', async () => {
    const home = await freshHome();
    const verified: string[] = [];
    const { server, clock, launches } = makeServer(home, () => Promise.resolve(health()), {
      verify: (bundle) => {
        verified.push(bundle);
        return Promise.resolve();
      },
    });
    const call = server.call({ ...ENV }, 'c', {}, '/dir', 1000).catch((e: unknown) => e);
    await server.stopAll();
    expect(stoppingOf(await call)).toEqual(STOPPING);
    expect(verified).toEqual([]);
    expect(launches).toHaveLength(0);
    expect(clock.size).toBe(0);
  });

  it('a start held at its verification: no key file, no launch, the call fails stopping, and stopAll settles only after', async () => {
    const home = await freshHome();
    const began = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const { server, clock, launches } = makeServer(home, () => Promise.resolve(health()), {
      verify: () => {
        began.resolve(undefined);
        return release.promise.then(() => undefined);
      },
    });
    const call = server.call({ ...ENV }, 'c', {}, '/dir', 1000).catch((e: unknown) => e);
    await began.promise;
    const stopping = server.stopAll();
    expect(await stateOf(stopping)).toBe('pending');
    release.resolve(undefined);
    expect(stoppingOf(await call)).toEqual(STOPPING);
    expect(await stateOf(stopping)).toBe('resolved');
    expect(launches).toHaveLength(0);
    const key = (await stat(join(home, 'python-work', 'modeler_3d', 'mesh', 'server.key')).catch(
      (e: unknown) => e,
    )) as NodeJS.ErrnoException;
    expect(key.code).toBe('ENOENT');
    expect(clock.size).toBe(0);
  });

  it('a start awaiting its /health: its server is stopped, the call fails stopping, stopAll settles at its exit', async () => {
    const home = await freshHome();
    const polled = Promise.withResolvers<undefined>();
    const answer = Promise.withResolvers<ServerAnswer>();
    const posted: string[] = [];
    const { server, clock, launches } = makeServer(home, (method, path) => {
      if (method === 'GET') {
        polled.resolve(undefined);
        return answer.promise;
      }
      posted.push(path);
      return Promise.resolve(result(0));
    });
    const call = server.call({ ...ENV }, 'c', {}, '/dir', 1000).catch((e: unknown) => e);
    await polled.promise;
    const stopping = server.stopAll();
    expect(launches[0]?.process.kills).toEqual(['SIGTERM']);
    answer.resolve(health());
    expect(stoppingOf(await call)).toEqual([
      true,
      'module_unavailable',
      'the server of modeler_3d/mesh was stopped while starting',
    ]);
    expect(await stateOf(stopping)).toBe('pending');
    clock.advance(clock.time + STOP_GRACE_MS);
    // Settled after the SIGKILL's exit and the socket file's removal, real I/O: awaited, not probed at one turn.
    await stopping;
    expect(launches[0]?.process.kills).toEqual(['SIGTERM', 'SIGKILL']);
    expect(posted).toEqual([]);
    expect(launches).toHaveLength(1);
    expect(clock.size).toBe(0);
  });

  it('a start whose /health poll fails after stopAll stopped its server fails at once, polling no more', async () => {
    const home = await freshHome();
    const polled = Promise.withResolvers<undefined>();
    const answer = Promise.withResolvers<ServerAnswer | Error>();
    const polls = { count: 0 };
    const { server, clock, launches } = makeServer(home, () => {
      polls.count += 1;
      polled.resolve(undefined);
      return polls.count === 1 ? answer.promise : Promise.resolve(health());
    });
    const call = server.call({ ...ENV }, 'c', {}, '/dir', 1000).catch((e: unknown) => e);
    await polled.promise;
    const stopping = server.stopAll();
    // The failure a server not yet listening gives: the poll would go on, were its server not stopped.
    answer.resolve(refused());
    const error = await settle(call, clock, 3, clock.time + HEALTH_POLL_MS);
    expect(stoppingOf(error)).toEqual([
      true,
      'module_unavailable',
      'the server of modeler_3d/mesh was stopped while starting',
    ]);
    expect(polls.count).toBe(1);
    launches[0]?.process.exit(null, 'SIGTERM');
    await stopping;
    expect(clock.size).toBe(0);
  });

  it('a call to a running server once stopAll has begun fails stopping and posts nothing', async () => {
    const home = await freshHome();
    const posted: string[] = [];
    const { server, clock, launches } = makeServer(home, (method, path) => {
      if (method === 'GET') return Promise.resolve(health());
      posted.push(path);
      return Promise.resolve(result(0));
    });
    await server.ensureStarted({ ...ENV });
    const stopping = server.stopAll();
    expect(stoppingOf(await server.call({ ...ENV }, 'c', {}, '/dir', 1000).catch((e: unknown) => e))).toEqual(STOPPING);
    launches[0]?.process.exit(0);
    await stopping;
    expect(posted).toEqual([]);
    expect(clock.size).toBe(0);
  });
});

/** Runs `body` with every unhandled rejection counted into the array it is given; the listener removed after. */
async function countingUnhandled(body: (unhandled: unknown[]) => Promise<void>): Promise<void> {
  const unhandled: unknown[] = [];
  const listener = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', listener);
  try {
    await body(unhandled);
  } finally {
    process.off('unhandledRejection', listener);
  }
}

describe("a server's exit is watched from its launch (R4-RELIABILITY-001)", () => {
  it('a server that exits while its start polls /health fails the start at that moment, naming the exit, not at 60,000 ms', async () => {
    const home = await freshHome();
    const polled = Promise.withResolvers<undefined>();
    const polls = { count: 0 };
    const { server, clock, launches, logger } = makeServer(home, () => {
      polls.count += 1;
      polled.resolve(undefined);
      return Promise.resolve(refused());
    });
    const start = server.ensureStarted({ ...ENV });
    const caught = start.catch((e: unknown) => e);
    await polled.promise;
    await turn();
    // In its poll's wait: the first poll was refused, as a server not yet listening is.
    expect(await stateOf(start)).toBe('pending');
    launches[0]?.process.exit(3);
    expect(await stateOf(start)).toBe('rejected');
    const error = (await caught) as PythonServerFailed;
    expect(error).toBeInstanceOf(PythonServerFailed);
    expect([error.reason, error.message]).toEqual([
      'module_unavailable',
      'the server of modeler_3d/mesh ended before it answered a sandboxed /health: exited (code 3, signal null)',
    ]);
    expect(clock.time).toBe(0);
    expect(polls.count).toBe(1);
    expect(failuresOf(logger)).toEqual([
      ['warn', 'module.server_exited', { server: 'modeler_3d/mesh', pid: 1000, code: 3, signal: null }],
    ]);
    expect(launches[0]?.process.kills).toEqual([]);
    expect(clock.size).toBe(0);
  });

  it('a server that exits while idle is dropped and logged at once, its idle check cancelled, and the next call launches a new server', async () => {
    const home = await freshHome();
    const { server, clock, launches, logger } = makeServer(home, (method) =>
      method === 'GET' ? Promise.resolve(health()) : Promise.resolve(result(0)),
    );
    await server.ensureStarted({ ...ENV });
    expect(clock.size).toBe(1);
    launches[0]?.process.exit(null, 'SIGSEGV');
    await turn();
    expect(failuresOf(logger)).toEqual([
      ['warn', 'module.server_exited', { server: 'modeler_3d/mesh', pid: 1000, code: null, signal: 'SIGSEGV' }],
    ]);
    expect(clock.size).toBe(0);
    expect(await server.call({ ...ENV }, 'c', {}, '/dir', 1000)).toEqual({
      exit_code: 0,
      stdout: 'out',
      stderr: 'err',
    });
    expect(launches).toHaveLength(2);
    expect((await server.ensureStarted({ ...ENV })).process).toBe(launches[1]?.process);
    expect(launches[0]?.process.kills).toEqual([]);
    expect(clock.size).toBe(1);
    expect(failuresOf(logger)).toHaveLength(1);
  });

  it.each<[string, (s: { server: PythonServer; clock: Clock; exit: () => void }) => Promise<void>]>([
    [
      'its own idle check',
      async ({ clock, exit }) => {
        clock.advance(IDLE_STOP_MS);
        exit();
        await turn();
      },
    ],
    [
      'stopIdle',
      async ({ server, clock, exit }) => {
        expect(server.stopIdle(clock.time + IDLE_STOP_MS + 1)).toEqual(['modeler_3d/mesh']);
        exit();
        await turn();
      },
    ],
    [
      'stopAll',
      async ({ server, exit }) => {
        const stopping = server.stopAll();
        exit();
        await stopping;
      },
    ],
  ])('an exit a stop caused — %s — is no unexpected exit: nothing warned, 0 pending', async (_name, stop) => {
    const home = await freshHome();
    const { server, clock, launches, logger } = makeServer(home, () => Promise.resolve(health()));
    await server.ensureStarted({ ...ENV });
    await stop({
      server,
      clock,
      exit: () => {
        launches[0]?.process.exit(null, 'SIGTERM');
      },
    });
    expect(launches[0]?.process.kills).toEqual(['SIGTERM']);
    expect(failuresOf(logger)).toEqual([]);
    expect(clock.size).toBe(0);
  });

  it("an exit a failed start's stop caused is no unexpected exit: only the start's failure, nothing warned", async () => {
    const home = await freshHome();
    const { server, clock, launches, logger } = makeServer(home, () => Promise.resolve(health(false)));
    await expect(server.ensureStarted({ ...ENV })).rejects.toThrow('not_sandboxed');
    launches[0]?.process.exit(null, 'SIGTERM');
    await turn();
    expect(launches[0]?.process.kills).toEqual(['SIGTERM']);
    expect(failuresOf(logger)).toEqual([]);
    expect(clock.size).toBe(0);
  });

  it("an exit that rejects after a stop asked for it is the stop's to log: module.server_exit_failed alone, no server_failed", async () => {
    const home = await freshHome();
    const { server, clock, launches, logger } = makeServer(home, () => Promise.resolve(health()));
    await server.ensureStarted({ ...ENV });
    expect(server.stopIdle(clock.time + IDLE_STOP_MS + 1)).toEqual(['modeler_3d/mesh']);
    const broken = new Error('/models/python-0123456789abcdef/Python.app/Python failed: kill EPERM');
    launches[0]?.process.fail(broken);
    await turn();
    expect(failuresOf(logger)).toEqual([
      ['warn', 'module.server_exit_failed', { server: 'modeler_3d/mesh', error: broken }],
    ]);
    expect(clock.size).toBe(0);
  });

  it('a process whose exit rejects while idle is no unhandled rejection: dropped, logged with its error, its idle check cancelled', async () => {
    const home = await freshHome();
    await countingUnhandled(async (unhandled) => {
      const { server, clock, launches, logger } = makeServer(home, () => Promise.resolve(health()));
      await server.ensureStarted({ ...ENV });
      const broken = new Error('/models/python-0123456789abcdef/Python.app/Python failed: kill EPERM');
      launches[0]?.process.fail(broken);
      await turn();
      await turn();
      expect(unhandled).toEqual([]);
      expect(failuresOf(logger)).toEqual([
        ['error', 'module.server_failed', { server: 'modeler_3d/mesh', pid: 1000, error: broken }],
      ]);
      expect(clock.size).toBe(0);
      await server.ensureStarted({ ...ENV });
      expect(launches).toHaveLength(2);
    });
  });

  it('a launch whose spawn failed (EMFILE) fails its start at once, naming the failure, logged with its error, no unhandled rejection', async () => {
    const home = await freshHome();
    await countingUnhandled(async (unhandled) => {
      const launched = Promise.withResolvers<undefined>();
      // As the launcher rejects a watch it could not spawn: its 'error' on the next tick (launcher.ts' notStarted).
      const spawnFailure = new Error('/bin/sh failed to start: spawn EMFILE', {
        cause: Object.assign(new Error('spawn EMFILE'), { code: 'EMFILE' }),
      });
      const { server, clock, launches, logger } = makeServer(
        home,
        () => Promise.resolve(Object.assign(new Error('connect ENOENT /sock'), { code: 'ENOENT' })),
        {
          processOf: () => {
            const failed = new FakeProcess(undefined);
            process.nextTick(() => {
              failed.fail(spawnFailure);
            });
            launched.resolve(undefined);
            return failed;
          },
        },
      );
      const start = server.ensureStarted({ ...ENV });
      const caught = start.catch((e: unknown) => e);
      await launched.promise;
      await turn();
      await turn();
      expect(unhandled).toEqual([]);
      expect(await stateOf(start)).toBe('rejected');
      const error = (await caught) as PythonServerFailed;
      expect(error).toBeInstanceOf(PythonServerFailed);
      expect([error.reason, error.message]).toEqual([
        'module_unavailable',
        'the server of modeler_3d/mesh ended before it answered a sandboxed /health: /bin/sh failed to start: spawn EMFILE',
      ]);
      expect(clock.time).toBe(0);
      expect(failuresOf(logger)).toEqual([
        ['error', 'module.server_failed', { server: 'modeler_3d/mesh', pid: undefined, error: spawnFailure }],
      ]);
      expect(((logger.entries[0]?.fields['error'] as Error).cause as NodeJS.ErrnoException).code).toBe('EMFILE');
      expect(launches).toHaveLength(1);
      expect(clock.size).toBe(0);
    });
  });
});

describe('admission and eviction (resource-scheduler R6, R8, R37; A6, A8)', () => {
  it("admit: a refused start launches nothing and posts no call, failing module_unavailable with R7's detail", async () => {
    const admission = new FakeAdmission();
    admission.refusal = 'insufficient resources: modeler_3d/mesh needs 4 GiB and 1.0 GiB is free (…)';
    const { server, launches, requests } = makeServer(await freshHome(), () => Promise.resolve(result()), {
      admission,
    });
    const failure = await server.call({ ...ENV }, 'c', {}, '/dir', 1000).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(PythonServerRefused);
    expect(failureOf(failure)).toEqual([true, 'module_unavailable', admission.refusal]);
    // The server's own start was refused, not a rung (the rs4 review R1-DESIGN-003), even for a laddered call.
    expect((failure as PythonServerRefused).of).toBe('start');
    const laddered = await server.call({ ...ENV }, 'c', {}, '/dir', 1000, undefined, 60).catch((e: unknown) => e);
    expect([(laddered as PythonServerRefused).of, (laddered as PythonServerRefused).detail]).toEqual([
      'start',
      admission.refusal,
    ]);
    expect(launches).toEqual([]);
    expect(requests).toEqual([]);
    expect(admission.calls).toEqual(['admit environment modeler_3d/mesh 4', 'admit environment modeler_3d/mesh 4']);
  });

  it('admit: the holder is in use from its admission and while a call is in flight, idle after, released at its exit', async () => {
    const admission = new FakeAdmission();
    const { server, launches } = makeServer(
      await freshHome(),
      (method) => Promise.resolve(method === 'GET' ? health() : result()),
      { admission },
    );
    const running = await server.ensureStarted({ ...ENV });
    present(launches[0], 'launch').onLine?.('asha-watch: pid 41234');
    await new Promise((resolve) => setImmediate(resolve));
    await server.call({ ...ENV }, 'c', {}, '/dir', 1000);
    (running.process as FakeProcess).exit(0);
    await new Promise((resolve) => setImmediate(resolve));
    expect(admission.calls).toEqual([
      'admit environment modeler_3d/mesh 4',
      'inUse false',
      'setProcess 41234 Wed Nov 25 17:06:02 2026',
      'inUse true',
      'inUse false',
      'release',
    ]);
  });

  it("free now: a laddered call resizes its environment's holder to its rung's peak before it is posted, which stays after (R11, A11)", async () => {
    const admission = new FakeAdmission();
    const { server, requests } = makeServer(
      await freshHome(),
      (method) => Promise.resolve(method === 'GET' ? health() : result()),
      { admission },
    );
    await server.ensureStarted({ ...ENV });
    admission.calls.length = 0;
    const posted = requests.length;
    await server.call({ ...ENV }, 'c', {}, '/dir', 1000, undefined, 60);
    // In use, then the resize, then the call posted; its rung ended as completed, so the holder keeps it (R6's last
    // completed rung); idle after.
    expect(admission.calls).toEqual(['inUse true', 'resize 60', 'done 60 true', 'inUse false']);
    expect(requests).toHaveLength(posted + 1);
    await server.call({ ...ENV }, 'c', {}, '/dir', 1000);
    expect(admission.calls).toEqual([
      'inUse true',
      'resize 60',
      'done 60 true',
      'inUse false',
      'inUse true',
      'inUse false',
    ]);
  });

  it('free now: a laddered call its server never answered ends its rung as not completed, so the holder lets it go (R6)', async () => {
    const admission = new FakeAdmission();
    const { server } = makeServer(
      await freshHome(),
      (method) => (method === 'GET' ? Promise.resolve(health()) : Promise.reject(new Error('socket hang up'))),
      { admission },
    );
    await server.ensureStarted({ ...ENV });
    admission.calls.length = 0;
    const failure = await server.call({ ...ENV }, 'c', {}, '/dir', 1000, undefined, 60).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(PythonServerFailed);
    expect(admission.calls).toEqual(['inUse true', 'resize 60', 'done 60 false', 'inUse false']);
  });

  it("free now: a laddered call whose resize is refused (admit) is not posted, refused with R7's detail, its holder idle again", async () => {
    const admission = new FakeAdmission();
    const { server, requests } = makeServer(
      await freshHome(),
      (method) => Promise.resolve(method === 'GET' ? health() : result()),
      { admission },
    );
    await server.ensureStarted({ ...ENV });
    admission.resizeRefusal = 'insufficient resources: modeler_3d/mesh needs 56 GiB and 20.0 GiB is free (…)';
    admission.calls.length = 0;
    const posted = requests.length;
    const failure = await server.call({ ...ENV }, 'c', {}, '/dir', 1000, undefined, 60).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(PythonServerRefused);
    expect([(failure as PythonServerRefused).detail, (failure as PythonServerRefused).of]).toEqual([
      admission.resizeRefusal,
      'rung',
    ]);
    expect(requests).toHaveLength(posted);
    expect(admission.calls).toEqual(['inUse true', 'resize 60', 'inUse false']);
  });

  it('evict: stopIdleNow stops an idle server and answers true once its exit is seen; one with a call in flight false', async () => {
    const admission = new FakeAdmission();
    let answer: ((a: ServerAnswer) => void) | undefined;
    const { server, clock } = makeServer(
      await freshHome(),
      (method) =>
        method === 'GET' ? Promise.resolve(health()) : new Promise<ServerAnswer>((resolve) => (answer = resolve)),
      { admission },
    );
    await expect(server.stopIdleNow('modeler_3d/mesh')).resolves.toBe(false);
    const running = await server.ensureStarted({ ...ENV });
    const calling = server.call({ ...ENV }, 'c', {}, '/dir', 1000);
    await new Promise((resolve) => setImmediate(resolve));
    await expect(server.stopIdleNow('modeler_3d/mesh')).resolves.toBe(false);
    answer?.(result());
    await calling;
    const stopping = server.stopIdleNow('modeler_3d/mesh');
    await new Promise((resolve) => setImmediate(resolve));
    expect((running.process as FakeProcess).kills).toEqual(['SIGTERM']);
    (running.process as FakeProcess).exit(null, 'SIGTERM');
    await expect(stopping).resolves.toBe(true);
    expect(admission.calls.slice(-2)).toEqual(['stopping', 'release']);
    expect(clock.size).toBe(0);
  });

  it('evict: a stop whose exit is never seen answers false 10,000 ms after its SIGTERM, the holder kept stopping', async () => {
    const admission = new FakeAdmission();
    const never = new FakeProcess(1000);
    never.kill = (signal) => {
      never.kills.push(signal);
    };
    const { server, clock } = makeServer(await freshHome(), () => Promise.resolve(health()), {
      admission,
      processOf: () => never,
    });
    await server.ensureStarted({ ...ENV });
    let answered: boolean | undefined;
    const stopping = server.stopIdleNow('modeler_3d/mesh').then((b) => (answered = b));
    await clock.pending();
    clock.advance(clock.time + 9_999);
    await new Promise((resolve) => setImmediate(resolve));
    expect([never.kills, answered]).toEqual([['SIGTERM', 'SIGKILL'], undefined]);
    clock.advance(clock.time + 1);
    await stopping;
    expect(answered).toBe(false);
    expect(admission.calls.at(-1)).toBe('stopping');
  });

  it('evict: a start after an eviction is not counted toward MAX_STARTS', async () => {
    const { server, launches } = makeServer(await freshHome(), () => Promise.resolve(health()));
    for (let i = 0; i < MAX_STARTS + 2; i += 1) {
      const running = await server.ensureStarted({ ...ENV });
      const stopping = server.stopIdleNow('modeler_3d/mesh');
      await new Promise((resolve) => setImmediate(resolve));
      (running.process as FakeProcess).exit(null, 'SIGTERM');
      await expect(stopping).resolves.toBe(true);
    }
    expect(launches).toHaveLength(MAX_STARTS + 2);
  });
});
