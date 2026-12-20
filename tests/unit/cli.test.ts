// `parseConversationArgs`, `ConversationTracker`, `formatWatchEvent`, `runCli` with `--watch` and the rest; model
// deltas on stderr with `--verbose` for a message, `--watch` and `/watch on`, stdout unchanged, and an older daemon's
// NDJSON refused (model-streaming A5); quiet by default, `--verbose` and the refused `--quiet` for every command;
// control characters on a terminal; `--interactive` (lines, commands, the prompt, Ctrl-C, `/watch on` and `off`,
// `readLines`); the login name as the default user ID; the control credential on every request, a `401`, a daemon from
// before credentials, a malformed `daemon.json`; `--stop channel=` (`docs/plans/archive/portal-demo-stop.md` R4); a
// stale `daemon.json`'s note said once in a command or a session, whichever of its two notes

import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  ConversationTracker,
  DeltaPrinter,
  EXIT,
  LifetimeEnvInvalid,
  PORTAL_OPEN_MS,
  USAGE,
  formatWatchEvent,
  lifetimeFrom,
  parseConversationArgs,
  parseDaemonFile,
  parseInteractiveArgs,
  runCli,
  scrubControl,
  type CliContext,
} from '../../src/cli/commands.js';
import type { RunningDaemon, StartDaemonProps } from '../../src/daemon/compose.js';
import {
  DaemonLifetime,
  LIFETIME_CHECK_MS,
  type LifetimeOptions,
  type LifetimeStop,
} from '../../src/daemon/lifetime.js';
import type { Logger } from '../../src/daemon/log.js';
import { InstallRefused } from '../../src/daemon/modules/install.js';
import { timerSchedule } from '../../src/daemon/refusal-log/index.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { harnessPaths, type HarnessPaths } from '../../src/shared/paths.js';
import { PROMPT, pathExists, readAnswer, readLines } from '../../src/cli/interactive.js';
import {
  AGENT_FAILURE_STATUS,
  Routes,
  USER_ID_REASONS,
  isHarnessStatus,
  launchFailedStatus,
  launchingStatus,
  resentStatus,
  restartFailedStatus,
  restartingStatus,
  restartLimitStatus,
  AGENT_CHAT_TIMEOUT_MS,
} from '../../src/shared/protocol.js';
import type {
  ConversationEvent,
  ConversationMessage,
  ConversationRequest,
  LaunchEvent,
  PresenceMessage,
  WatchEvent,
} from '../../src/shared/protocol.js';
import type { ShutdownSignal } from '../../src/cli/signals.js';
import { writePrivateFile } from '../../src/daemon/private-file/index.js';
import { present } from '../../src/shared/assert-present.js';
import {
  FakeFetch,
  ManualSchedule,
  NOT_INTERACTIVE,
  NO_PORTAL,
  RecordingLogger,
  hangUntilAborted,
  json,
} from '../helpers/fakes.js';
import {
  pythonEnv,
  pythonPackFiles,
  pythonPackManifest,
  toolModuleManifest,
  writeModuleDir,
} from '../helpers/modules.js';
import { FakeRuntime } from '../helpers/daemon-fakes.js';
import { SSE_HEARTBEAT, SseProtocolError, sseEvent } from '../../src/shared/sse.js';

/**
 * The file system's stat as the CLI's line-attachment rule (src/cli/attach.ts) calls it: the real one, unless a test
 * that names paths outside its own folder sets a fake for its run — no word of a line is then looked up on the machine
 * (the unit-test review of licence-agreement step 3, round 2, R2-REL-002).
 */
const statFake = vi.hoisted(() => ({
  current: undefined as ((path: string) => Promise<import('node:fs').Stats>) | undefined,
}));
vi.mock(import('node:fs/promises'), async (importOriginal) => {
  const real = await importOriginal();
  const faked = (path: import('node:fs').PathLike, options?: import('node:fs').StatOptions) =>
    statFake.current === undefined ? real.stat(path, options) : statFake.current(String(path));
  const fakedStat = faked as typeof real.stat;
  return { ...real, stat: fakedStat, default: { ...real.default, stat: fakedStat } };
});
// Each test's fakes undone whether it passed or not: the stat fake, and every vi.spyOn — a test whose awaited request
// never comes fails on its timeout without reaching its own finally, and must not leave AbortSignal.timeout mocked for
// the rest of the file (the unit-test review of licence-agreement step 3, round 2, R2-REL-004).
afterEach(() => {
  statFake.current = undefined;
  vi.restoreAllMocks();
});

const msg = (over: Partial<ConversationMessage>): ConversationMessage => ({
  id: 'm1',
  channel: 'main',
  conversation: 'm1',
  user: 'user-1',
  from: 'user-1',
  to: null,
  kind: 'input',
  text: 'hi',
  at: '2026-09-26T00:00:00.000Z',
  ...over,
});

const presence = (from: string, text: string, over: Partial<PresenceMessage> = {}): PresenceMessage => ({
  id: 'p1',
  channel: 'main',
  conversation: null,
  from,
  to: null,
  kind: 'status',
  text,
  at: '2026-09-26T00:00:00.000Z',
  ...over,
});

/** A daemon of this CLI's own build. */
const SAME_BUILD = { sameBuild: true, deltas: null } as const;

/** How the daemon writes an event on a control stream (model-streaming R5): the old `heartbeat` event is the comment. */
function wire(event: unknown): string {
  return (event as { type?: unknown }).type === 'heartbeat' ? SSE_HEARTBEAT : sseEvent(event as { type: string });
}

/** A 200 event stream, as every streaming control route answers. */
const SSE_OK = { status: 200, headers: { 'content-type': 'text/event-stream' } } as const;

function output() {
  const out: string[] = [];
  const err: string[] = [];
  const waits: { readonly holds: () => boolean; readonly settle: () => void }[] = [];
  /** Settles each wait the write just made true. */
  const wrote = () => {
    for (const wait of [...waits])
      if (wait.holds()) {
        waits.splice(waits.indexOf(wait), 1);
        wait.settle();
      }
  };
  return {
    out,
    err,
    stdout: (t: string) => {
      out.push(t);
      wrote();
    },
    stderr: (t: string) => {
      err.push(t);
      wrote();
    },
    progress: (t: string) => {
      err.push(t);
      wrote();
    },
    /**
     * Settles once `holds` is true of what was written: at once if it is now, else at the write that makes it so. A wait
     * on the CLI's output, on no clock; one that never comes true ends at the test's own timeout.
     */
    written: (holds: () => boolean): Promise<void> =>
      holds()
        ? Promise.resolve()
        : new Promise<void>((settle) => {
            waits.push({ holds, settle });
          }),
  };
}

/**
 * The CLI's clock for a test (CliContext.now and sleep): time moves only when the CLI sleeps, by exactly what it asked,
 * so a bound it polls to ends after exactly bound / pollMs sleeps, at no wall time. Each sleep is recorded.
 */
function fakeClock() {
  let now = 0;
  const slept: number[] = [];
  return {
    slept,
    now: () => now,
    sleep: (ms: number): Promise<void> => {
      slept.push(ms);
      now += ms;
      return Promise.resolve();
    },
  };
}

/** A logger that records nothing: the auto-start's module ensure logs through the real one alone. */
const silentLogger: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

/** `count` copies of `value`: a poll's expected record, `count` checks or sleeps long. */
const times = <T>(count: number, value: T): T[] => Array.from({ length: count }, () => value);

/** An isAlive for pid 222 alone, alive for its first `checks` calls and gone after; each pid it is asked about recorded. */
function livesFor(checks: number) {
  const checked: number[] = [];
  return {
    checked,
    isAlive: (pid: number) => {
      checked.push(pid);
      return pid === 222 && checked.length <= checks;
    },
  };
}

async function context(over: Partial<CliContext> = {}) {
  const home = await mkdtemp(join(tmpdir(), 'asha-cli-'));
  const io = output();
  const spawned: { home: string; env: NodeJS.ProcessEnv }[] = [];
  const killed: [number, string][] = [];
  const clock = fakeClock();
  const pathsChecked: string[] = [];
  // No daemon answers: every connection is refused, and each request recorded.
  const noDaemon = new FakeFetch(() => {
    throw new TypeError('connect ECONNREFUSED');
  });
  // Every pid isAlive is asked about, when a test does not answer it itself.
  const aliveChecked: number[] = [];
  const ctx: CliContext = {
    env: { ASHA_HOME: home },
    stdout: io.stdout,
    stderr: io.stderr,
    fetch: noDaemon.fetch,
    // The tree, inside this test's own temporary folder and empty: an auto-start's module ensure reads its modules/,
    // and finds none whatever the machine holds (the unit-test review of licence-agreement step 3, round 2, R2-REL-001).
    root: join(home, 'tree'),
    version: '9.9.9',
    build: 'cli-build-01',
    pid: 111,
    startDaemon: () => Promise.reject(new Error('startDaemon not expected')),
    // The auto-start's module ensure logs through it (extension-modules R4 as amended); silent here.
    createLogger: () => silentLogger,
    dependencies: () => {
      throw new Error('dependencies not expected');
    },
    shutdownSignals: () => () => undefined,
    exitWhenHeld: () => {
      throw new Error('exitWhenHeld not expected');
    },
    spawnServer: (paths, env) => {
      spawned.push({ home: paths.home, env });
      return Promise.resolve(222);
    },
    kill: (pid, signal) => killed.push([pid, signal]),
    isAlive: (pid) => {
      aliveChecked.push(pid);
      return true;
    },
    // Only --server given ASHA_EXIT_WITH_PID asks this (idle-shutdown R6); its tests answer it.
    processRunning: () => {
      throw new Error('processRunning not expected');
    },
    now: clock.now,
    sleep: clock.sleep,
    // No process holds any pid a test names: a stopping lookup finds no asha daemon (debt-paydown R15).
    processCommand: () => Promise.resolve(null),
    timing: {
      serverStartMs: 200,
      serverStopMs: 200,
      streamIdleMs: 200,
      pollMs: 1,
      uploadAnswerMs: 260_000,
      downloadIdleMs: 30_000,
    },
    ...NOT_INTERACTIVE,
    ...NO_PORTAL,
    // A login name the conversion leaves unchanged: no ID line (cli-interactive R16).
    loginName: () => 'olga',
    // The folder asha runs in, and the home ~/ names: the test's temporary home (agent-files R1, R12a).
    cwd: () => home,
    homeDir: () => home,
    // No path a session's command word names exists: every `/word` is a command (cli-interactive R5).
    pathExists: (path) => {
      pathsChecked.push(path);
      return Promise.resolve(false);
    },
    ...over,
  };
  return { ctx, home, io, spawned, killed, clock, pathsChecked, noDaemon, aliveChecked };
}

/** The environment the auto-start gives the daemon it spawns for `home`: this command's, as it is (idle-shutdown R3 as amended 2026-12-05). */
const autoStarted = (home: string) => ({ home, env: { ASHA_HOME: home } });

/**
 * Fakes of what --server starts the daemon with (commands.ts server()), each recording: every logger and dependencies
 * made, and for what; every startDaemon's props; each request to the daemon's one stop trigger, which settles its
 * `stopped` at once (docs/plans/archive/portal.md R14: --server awaits it).
 */
function serverFakes() {
  const loggers: { home: string; logger: Logger }[] = [];
  const dependencies: { paths: HarnessPaths; logger: Logger }[] = [];
  const daemons: StartDaemonProps[] = [];
  const stops: Parameters<RunningDaemon['requestStop']>[0][] = [];
  /** The logger each exit guard was armed with, and how many stops had been asked for by then. */
  const held: { logger: Logger; stops: number }[] = [];
  const over = {
    exitWhenHeld: (logger: Logger) => {
      held.push({ logger, stops: stops.length });
    },
    createLogger: (paths: HarnessPaths): Logger => {
      const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
      loggers.push({ home: paths.home, logger });
      return logger;
    },
    dependencies: (paths: HarnessPaths, logger: Logger) => {
      dependencies.push({ paths, logger });
      return { madeFor: paths.home } as never;
    },
    startDaemon: (props: StartDaemonProps): Promise<RunningDaemon> => {
      daemons.push(props);
      let settle!: () => void;
      const stopped = new Promise<void>((resolve) => (settle = resolve));
      return Promise.resolve({
        port: 7777,
        requestStop: (source) => {
          stops.push(source);
          settle();
        },
        stopped,
        stop: () => Promise.resolve(),
        bootEnsured: Promise.resolve(),
      });
    },
  } satisfies Partial<CliContext>;
  return { loggers, dependencies, daemons, stops, held, over };
}

/**
 * The props --server hands startDaemon for `home`, whole: this context's installation (its root `<home>/tree`, version, build, pid),
 * the logger it made and the dependencies serverFakes made, the daemon's heartbeat and chat bound, the production
 * timer, the portal's folders under the root, and `lifetime`.
 */
function daemonProps(home: string, logger: Logger, lifetime: LifetimeOptions) {
  return {
    paths: harnessPaths({ ASHA_HOME: home }),
    root: join(home, 'tree'),
    version: '9.9.9',
    build: 'cli-build-01',
    pid: 111,
    logger,
    dependencies: { madeFor: home },
    heartbeatMs: 10_000,
    chatTimeoutMs: AGENT_CHAT_TIMEOUT_MS,
    schedule: timerSchedule,
    portal: { staticDir: join(home, 'tree', 'portal'), modulesDir: join(home, 'tree', 'dist', 'portal-build', 'src') },
    lifetime,
  };
}

/** Input lines for --interactive, keeping CliInput's contract (return() ends a pending read); records every read. */
function fromLines(lines: readonly string[]) {
  let index = 0;
  const record = { reads: 0, returned: false };
  const iterable = {
    record,
    [Symbol.asyncIterator]: (): AsyncIterator<string> => ({
      next: () => {
        record.reads += 1;
        if (record.returned || index >= lines.length) return Promise.resolve({ done: true, value: undefined });
        const i = index;
        index += 1;
        return Promise.resolve({ done: false, value: present(lines[i], `lines[${String(i)}]`) });
      },
      return: () => {
        record.returned = true;
        return Promise.resolve({ done: true, value: undefined });
      },
    }),
  };
  return iterable;
}

/** The control credential the test daemon.json carries. */
const CREDENTIAL = 'c'.repeat(64);

async function writeDaemonFile(
  home: string,
  port: number,
  content: unknown = { pid: 222, port, credential: CREDENTIAL },
) {
  await mkdir(home, { recursive: true });
  await writeFile(join(home, 'daemon.json'), typeof content === 'string' ? content : JSON.stringify(content));
}

/** The Authorization header a recorded request carried, or null. */
const authorization = (request: { init: RequestInit | undefined }) =>
  new Headers(request.init?.headers).get('authorization');

/** A recorded request's body text, as fetch's `init.body` always carries it in these tests: JSON, as a string. */
function bodyOf(request: { init: RequestInit | undefined }): string {
  return present(request.init, 'request.init').body as string;
}

/**
 * Each request the CLI sent, whole: its method, URL, content type, credential, body (parsed, when it is JSON text) and
 * whether it carries an abort signal, by which the CLI bounds it or hangs it up (the health check's own 3 s bound is
 * checked by "bounds the health check at 3,000 ms"). What the CLI asks of the daemon is its contract with it
 * (control-api-auth R4).
 */
function sent(requests: readonly { url: string; init: RequestInit | undefined }[]) {
  return requests.map((r) => ({
    method: r.init?.method ?? 'GET',
    url: r.url,
    type: new Headers(r.init?.headers).get('content-type'),
    authorization: authorization(r),
    body: typeof r.init?.body === 'string' ? (JSON.parse(r.init.body) as unknown) : r.init?.body,
    withSignal: r.init?.signal instanceof AbortSignal,
  }));
}

/** The health check that finds a daemon, as `sent` shows it: with the file's credential, or none (a file from before them). */
const healthCheck = (port = 5555, credential: string | null = CREDENTIAL) => ({
  method: 'GET',
  url: `http://127.0.0.1:${String(port)}/v1/health`,
  type: null,
  authorization: credential === null ? null : `Bearer ${credential}`,
  body: undefined,
  withSignal: true,
});

/** A JSON body POSTed to the daemon (a message, a launch, a channel's stop), as `sent` shows it. */
const postOf = (path: string, body: unknown, port = 5555, credential = CREDENTIAL) => ({
  method: 'POST',
  url: `http://127.0.0.1:${String(port)}${path}`,
  type: 'application/json',
  authorization: `Bearer ${credential}`,
  body,
  withSignal: true,
});

/** The channel stream --watch and /watch on open, as `sent` shows it. */
const channelWatch = (name = 'main', port = 5555) => ({
  method: 'GET',
  url: `http://127.0.0.1:${String(port)}/v1/channel?name=${name}`,
  type: null,
  authorization: `Bearer ${CREDENTIAL}`,
  body: undefined,
  withSignal: true,
});

/** A 200 stream that sends one line, then fails as fetch does when the daemon's socket closes mid-body. */
function cutStream(line: string): Response {
  const socketError = Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' });
  let sent = false;
  return new Response(
    new ReadableStream({
      pull(controller) {
        if (!sent) {
          sent = true;
          controller.enqueue(new TextEncoder().encode(line));
        } else controller.error(new TypeError('terminated', { cause: socketError }));
      },
    }),
    SSE_OK,
  );
}

/** A fake daemon's conversation stream, as server-sent events (model-streaming R5). */
function ndjson(events: ConversationEvent[]): Response {
  return new Response(events.map((e) => wire(e)).join(''), SSE_OK);
}

/** A daemon of the same build as the test CLI context (build 'cli-build-01'). */
const health = {
  ok: true,
  pid: 222,
  version: '9.9.9',
  build: 'cli-build-01',
  startedAt: '2026-09-27T01:47:24.000Z',
  agents: [{ handle: 'hewo-1', channel: 'main', recipe: 'hello-world', image: 'default-image' }],
};

describe('parseConversationArgs', () => {
  it('reads recipe= and message= on the default channel, keeping = and spaces inside the message', () => {
    expect(parseConversationArgs(['recipe=hello-world', 'message=a = b, c'])).toEqual({
      channel: 'main',
      recipe: 'hello-world',
      message: 'a = b, c',
    });
  });

  it('reads user= when given', () => {
    expect(parseConversationArgs(['user=alice', 'message=x'])).toEqual({
      user: 'alice',
      channel: 'main',
      message: 'x',
    });
  });

  it('reads channel= and to=, and needs no recipe', () => {
    expect(parseConversationArgs(['to=hewo-1', 'channel=lab', 'message=x'])).toEqual({
      channel: 'lab',
      to: 'hewo-1',
      message: 'x',
    });
    expect(parseConversationArgs(['message=x'])).toEqual({ channel: 'main', message: 'x' });
  });

  it.each([
    [[], 'nothing to do'],
    [['recipe=r'], 'missing message='],
    [['to=', 'message=m'], 'to= is empty'],
    [['recipe=r', 'recipe=s', 'message=m'], 'recipe= given twice'],
    [['recipe=', 'message=m'], 'recipe= is empty'],
    [['image=x', 'recipe=r', 'message=m'], 'unrecognized argument: image=x'],
    [['--serve'], 'unrecognized argument: --serve'],
    [['=x'], 'unrecognized argument: =x'],
  ])('rejects %j', (argv, error) => {
    expect(parseConversationArgs(argv)).toBe(error);
  });
});

describe("a message's budget: posts= and tokens= (patterns-phase-3 R15, A10)", () => {
  it("reads posts= and tokens= into the request's budget, each at its extremes", () => {
    expect(parseConversationArgs(['to=ping-1', 'posts=8', 'message=Start.'])).toEqual({
      channel: 'main',
      to: 'ping-1',
      message: 'Start.',
      budget: { posts: 8 },
    });
    expect(parseConversationArgs(['tokens=6000', 'message=x'])).toEqual({
      channel: 'main',
      message: 'x',
      budget: { tokens: 6000 },
    });
    expect(parseConversationArgs(['posts=1', 'tokens=1', 'message=x'])).toEqual({
      channel: 'main',
      message: 'x',
      budget: { posts: 1, tokens: 1 },
    });
    expect(parseConversationArgs(['posts=32', 'tokens=1000000', 'message=x'])).toEqual({
      channel: 'main',
      message: 'x',
      budget: { posts: 32, tokens: 1_000_000 },
    });
    expect(parseConversationArgs(['message=x'])).toEqual({ channel: 'main', message: 'x' });
  });

  it.each([
    [['posts=0', 'message=x'], 'posts= is a whole number from 1 to 32, not 0'],
    [['posts=33', 'message=x'], 'posts= is a whole number from 1 to 32, not 33'],
    [['tokens=0', 'message=x'], 'tokens= is a whole number from 1 to 1,000,000, not 0'],
    [['tokens=1000001', 'message=x'], 'tokens= is a whole number from 1 to 1,000,000, not 1000001'],
    [['posts=1.5', 'message=x'], 'posts= is a whole number from 1 to 32, not 1.5'],
    [['posts=08', 'message=x'], 'posts= is a whole number from 1 to 32, not 08'],
    [['tokens=6e3', 'message=x'], 'tokens= is a whole number from 1 to 1,000,000, not 6e3'],
    [['posts=8', 'posts=9', 'message=x'], 'posts= given twice'],
  ])('refuses %j', (argv, error) => {
    expect(parseConversationArgs(argv)).toBe(error);
  });

  it('a refused budget is a usage error, exit 2, contacting no daemon', async () => {
    const f = new FakeFetch(() => {
      throw new Error('fetch not expected');
    });
    const { ctx, io } = await context({ fetch: f.fetch });
    expect(await runCli(['user=alice', 'posts=0', 'message=x'], ctx)).toBe(EXIT.usage);
    expect(io.err).toEqual([`posts= is a whole number from 1 to 32, not 0\n\n${USAGE}`]);
    expect(f.requests).toEqual([]);
  });

  it.each([
    [
      ['--interactive', 'posts=8'],
      `--interactive takes no posts=: a budget is one message's (asha posts=<n> message=…)`,
    ],
    [
      ['--interactive', 'tokens=6000'],
      `--interactive takes no tokens=: a budget is one message's (asha tokens=<n> message=…)`,
    ],
    [
      ['--launch', 'team=budget', 'posts=8'],
      '--launch takes recipe=<recipe> or team=<team>, and optionally channel=<name>',
    ],
  ])('%j is a usage error, exit 2', async (argv, error) => {
    const f = new FakeFetch(() => {
      throw new Error('fetch not expected');
    });
    const { ctx, io } = await context({ fetch: f.fetch });
    expect(await runCli(argv, ctx)).toBe(EXIT.usage);
    expect(io.err).toEqual([`${error}\n\n${USAGE}`]);
    expect(f.requests).toEqual([]);
  });
});

describe('ConversationTracker', () => {
  it('settles with success once a reply arrived and nobody is working', () => {
    const io = output();
    const t = new ConversationTracker(io, SAME_BUILD);
    expect(t.handle({ type: 'phase', phase: 'agent', detail: 'hewo-1 online' })).toBeUndefined();
    expect(
      t.handle({ type: 'posted', message: msg({ text: 'Please say: Hello World.' }), working: ['hewo-1'] }),
    ).toBeUndefined();
    const reply = msg({ id: 'm2', from: 'hewo-1', to: 'user-1', kind: 'output', text: 'Hello World!' });
    expect(t.handle({ type: 'message', message: reply, working: ['hewo-1'] })).toBeUndefined();
    expect(t.handle({ type: 'status', conversation: 'c1', working: [] })).toBe(EXIT.ok);

    expect(io.out).toEqual(['Hello World!\n']);
    expect(io.err).toEqual([
      '› agent: hewo-1 online\n',
      '› user-1 → main: Please say: Hello World.\n',
      '› output hewo-1 → user-1:\n',
    ]);
  });

  it("prints an agent's announcement and its status messages as the agent speaking", () => {
    const io = output();
    const t = new ConversationTracker(io, SAME_BUILD);
    const online = presence('hewo-1', 'Hi');
    expect(t.handle({ type: 'announced', message: online })).toBeUndefined();
    t.handle({ type: 'posted', message: msg({}), working: ['hewo-1'] });
    expect(
      t.handle({
        type: 'message',
        message: msg({ id: 'm2', from: 'hewo-1', kind: 'status', text: 'ok' }),
        working: ['hewo-1'],
      }),
    ).toBeUndefined();
    expect(io.err).toEqual(['› hewo-1: Hi\n', '› user-1 → main: hi\n', '› hewo-1: ok\n']);
    expect(io.out).toEqual([]);
  });

  it('shows an addressed input with its recipient', () => {
    const io = output();
    new ConversationTracker(io, SAME_BUILD).handle({
      type: 'posted',
      message: msg({ to: 'hewo-2', text: 'a\nb' }),
      working: ['hewo-2'],
    });
    expect(io.err).toEqual(['› user-1 → hewo-2 on main: a\n    b\n']);
  });

  it("prints the harness's no-reply answer like a reply, but it is not one: the command fails", () => {
    const io = output();
    const t = new ConversationTracker(io, SAME_BUILD);
    t.handle({ type: 'posted', message: msg({ text: 'translate this' }), working: ['hewo-1'] });
    t.handle({
      type: 'message',
      message: msg({ id: 'm2', from: 'hewo-1', kind: 'status', text: 'pass: not my role' }),
      working: ['hewo-1'],
    });
    const answer = msg({
      id: 'm3',
      from: 'asha',
      to: 'user-1',
      kind: 'output',
      text: 'No agent could answer this:\n- hewo-1 passed: not my role',
    });
    expect(t.handle({ type: 'message', message: answer, working: [] })).toBe(EXIT.failed);

    expect(io.out).toEqual(['No agent could answer this:\n- hewo-1 passed: not my role\n']);
    expect(io.err).toEqual([
      '› user-1 → main: translate this\n',
      '› hewo-1: pass: not my role\n',
      '› output asha → user-1:\n',
    ]);
  });

  it('waits while any agent still works, even after a reply', () => {
    const io = output();
    const t = new ConversationTracker(io, SAME_BUILD);
    expect(t.handle({ type: 'posted', message: msg({}), working: ['a', 'b'] })).toBeUndefined();
    expect(
      t.handle({
        type: 'message',
        message: msg({ id: 'm2', from: 'a', to: 'user-1', kind: 'output' }),
        working: ['a', 'b'],
      }),
    ).toBeUndefined();
    expect(t.handle({ type: 'status', conversation: 'c1', working: ['b'] })).toBeUndefined();
    // The reply was printed when it came; waiting on b printed nothing more.
    expect([io.out, io.err]).toEqual([['hi\n'], ['› user-1 → main: hi\n', '› output a → user-1:\n']]);
    expect(t.handle({ type: 'status', conversation: 'c1', working: [] })).toBe(EXIT.ok);
    expect([io.out, io.err]).toEqual([['hi\n'], ['› user-1 → main: hi\n', '› output a → user-1:\n']]);
  });

  it('prints internal messages as progress, not as replies', () => {
    const io = output();
    const t = new ConversationTracker(io, SAME_BUILD);
    t.handle({ type: 'posted', message: msg({}), working: ['a'] });
    t.handle({
      type: 'message',
      message: msg({ id: 'm2', from: 'a', kind: 'internal', text: 'b, take half' }),
      working: ['a', 'b'],
    });
    expect([io.out, io.err]).toEqual([[], ['› user-1 → main: hi\n', '› internal a → all agents: b, take half\n']]);
    t.handle({
      type: 'message',
      message: msg({ id: 'm3', from: 'a', to: 'b', kind: 'internal', text: 'only you' }),
      working: ['b'],
    });
    expect([io.out, io.err]).toEqual([
      [],
      ['› user-1 → main: hi\n', '› internal a → all agents: b, take half\n', '› internal a → b: only you\n'],
    ]);
  });

  // A conversation that ends with no reply at all has three causes the stream can tell apart. Before 2026-09-27
  // every one was reported as "the daemon is likely an older build" — including a message sent after the
  // channel's only agent had crashed, the commonest of the three.
  it("blames the daemon's build for a conversation that ends with no reply at all only when the daemon runs another build", () => {
    const io = output();
    const t = new ConversationTracker(io, { sameBuild: false, deltas: null });
    t.handle({ type: 'posted', message: msg({}), working: ['a'] });
    expect(t.handle({ type: 'status', conversation: 'c1', working: [] })).toBe(EXIT.failed);
    expect([io.out, io.err]).toEqual([
      [],
      [
        '› user-1 → main: hi\n',
        "✗ the conversation ended with no reply at all, not even the harness's: the daemon runs a different build than this asha (see asha --status)\n",
      ],
    ]);
  });

  it('calls a conversation that ends with no reply at all from a daemon of this build a daemon defect', () => {
    const io = output();
    const t = new ConversationTracker(io, SAME_BUILD);
    t.handle({ type: 'posted', message: msg({}), working: ['a'] });
    expect(t.handle({ type: 'status', conversation: 'c1', working: [] })).toBe(EXIT.failed);
    expect([io.out, io.err]).toEqual([
      [],
      [
        '› user-1 → main: hi\n',
        "✗ the conversation ended with no reply at all, not even the harness's: a defect in the daemon; see its log\n",
      ],
    ]);
  });

  it('names the agent that left, and why, when the conversation ends with no reply after it left', () => {
    const io = output();
    const t = new ConversationTracker(io, { sameBuild: false, deltas: null });
    t.handle({ type: 'posted', message: msg({}), working: ['a', 'b'] });
    t.handle({
      type: 'agent_left',
      conversation: 'c1',
      agent: 'a',
      detail: 'container exited with code 1',
      working: ['b'],
    });
    expect(t.handle({ type: 'agent_left', conversation: 'c1', agent: 'b', detail: 'stopped', working: [] })).toBe(
      EXIT.failed,
    );
    expect([io.out, io.err]).toEqual([
      [],
      [
        '› user-1 → main: hi\n',
        '› a left the channel: container exited with code 1\n',
        '› b left the channel: stopped\n',
        "✗ the conversation ended with no reply at all, not even the harness's: a left the channel (container exited with code 1); b left the channel (stopped); the daemon runs a different build than this asha (see asha --status)\n",
      ],
    ]);
  });

  // The owner's decision, 2026-09-26 (docs/architecture/channel.md#no-reply): the harness's reply is printed as a
  // reply and the command exits 1 with no extra ✗ line. That holds for a message no agent received, too.
  it("waits for the harness's reply when no agent received the message, prints it, and exits 1 with no ✗ line", () => {
    const io = output();
    const t = new ConversationTracker(io, { sameBuild: false, deltas: null });
    expect(t.handle({ type: 'posted', message: msg({ channel: 'solo' }), working: [] })).toBeUndefined();
    const answer = msg({
      id: 'm2',
      channel: 'solo',
      from: 'asha',
      to: 'user-1',
      kind: 'output',
      text: 'No agent on channel "solo" received this, so nobody could answer it.',
    });
    expect(t.handle({ type: 'message', message: answer, working: [] })).toBe(EXIT.failed);
    expect(io.out).toEqual(['No agent on channel "solo" received this, so nobody could answer it.\n']);
    expect(io.err).toEqual(['› user-1 → solo: hi\n', '› output asha → user-1:\n']);
  });

  it('reports an agent leaving and settles on the working set it carries', () => {
    const io = output();
    const t = new ConversationTracker(io, SAME_BUILD);
    t.handle({ type: 'posted', message: msg({}), working: ['a'] });
    expect(
      t.handle({
        type: 'agent_left',
        conversation: 'c1',
        agent: 'a',
        detail: 'container exited with code 1',
        working: [],
      }),
    ).toBe(EXIT.failed);
    expect([io.out, io.err]).toEqual([
      [],
      [
        '› user-1 → main: hi\n',
        '› a left the channel: container exited with code 1\n',
        "✗ the conversation ended with no reply at all, not even the harness's: a left the channel (container exited with code 1); a defect in the daemon; see its log\n",
      ],
    ]);
  });

  it('fails on an error event', () => {
    const io = output();
    expect(
      new ConversationTracker(io, SAME_BUILD).handle({
        type: 'error',
        reason: 'unknown_recipe',
        detail: 'no recipe named "x"',
      }),
    ).toBe(EXIT.failed);
    expect(io.err).toEqual(['✗ unknown_recipe: no recipe named "x"\n']);
  });
});

describe('formatWatchEvent', () => {
  it('prints a message with its UTC time, sender, kind and conversation, indenting extra lines', () => {
    const m = msg({
      id: 'm2',
      conversation: '2e3673d76fd7f3a2',
      from: 'hewo-1',
      to: 'user-1',
      kind: 'output',
      text: 'line one\nline two',
      at: '2026-09-26T23:30:01.123Z',
    });
    expect(formatWatchEvent({ type: 'message', message: m })).toBe(
      '23:30:01Z [2e3673d7] output hewo-1 → user-1: line one\n    line two\n',
    );
  });
  it('prints status messages, with dashes for a status that belongs to no conversation', () => {
    const working = msg({
      conversation: '2e3673d76fd7f3a2',
      from: 'hewo-1',
      kind: 'status',
      text: 'ok',
      at: '2026-09-26T23:30:01.123Z',
    });
    expect(formatWatchEvent({ type: 'message', message: working })).toBe('23:30:01Z [2e3673d7] status hewo-1: ok\n');
    const online = presence('hewo-2', 'Hi', { at: '2026-09-26T23:30:01.123Z' });
    expect(formatWatchEvent({ type: 'message', message: online })).toBe('23:30:01Z [--------] status hewo-2: Hi\n');
  });

  it("prints the harness's failure status for an agent as its status, and the launcher's (demo-scene-refresh R7, R14)", () => {
    const failed = presence('worker-1', AGENT_FAILURE_STATUS, { at: '2026-10-16T12:00:01.123Z', failure: true });
    expect(formatWatchEvent({ type: 'message', message: failed })).toBe(
      '12:00:01Z [--------] status worker-1: system failure — offline\n',
    );
    const launching = presence('lead-1', launchingStatus('helper'), { at: '2026-10-16T12:00:02.000Z' });
    expect(formatWatchEvent({ type: 'message', message: launching })).toBe(
      '12:00:02Z [--------] status lead-1: launching a new helper agent\n',
    );
    expect(launchFailedStatus('helper', 'launch_failed')).toBe('could not launch a helper agent: launch_failed');
  });

  it("reserves every status the harness's builders make, and no status an agent's SDK posts (the code review's round 2)", () => {
    for (const text of [
      AGENT_FAILURE_STATUS,
      launchingStatus('helper'),
      launchFailedStatus('helper', 'abandoned'),
      restartingStatus(1, 2, 60_000),
      restartFailedStatus(2, 'it did not come online in time'),
      restartLimitStatus(2, 60_000),
      resentStatus(1),
      resentStatus(3),
    ])
      expect(isHarnessStatus(text), text).toBe(true);
    for (const text of ['Hi', 'ok', 'pass: not my role', 'consult refused: post_budget', 'restarted it myself'])
      expect(isHarnessStatus(text), text).toBe(false);
    expect([restartingStatus(1, 2, 60_000), resentStatus(1), resentStatus(3)]).toEqual([
      'restarting (1 of 2 within 60 s)',
      'sent again the message it held',
      'sent again the 3 messages it held',
    ]);
  });

  it('shows who an addressed message went to', () => {
    const m = msg({ to: 'hewo-1', at: '2026-09-26T23:30:01.123Z' });
    expect(formatWatchEvent({ type: 'message', message: m })).toBe('23:30:01Z [m1] input user-1 → hewo-1: hi\n');
    const broadcast = msg({ from: 'hewo-1', kind: 'internal', at: '2026-09-26T23:30:01.123Z' });
    expect(formatWatchEvent({ type: 'message', message: broadcast })).toBe(
      '23:30:01Z [m1] internal hewo-1 → all agents: hi\n',
    );
  });
  it("prints joins and leaves, and nothing on stdout for a model's output (model-streaming R7)", () => {
    expect(formatWatchEvent({ type: 'agent_joined', agent: 'a' })).toBe('+ a joined the channel\n');
    expect(formatWatchEvent({ type: 'agent_left', agent: 'a', detail: 'bye' })).toBe('- a left the channel: bye\n');
    expect(
      formatWatchEvent({
        type: 'model_delta',
        handle: 'hewo-1',
        conversation: 'c1',
        call: 's1',
        seq: 0,
        part: 'text',
        text: 'x',
      }),
    ).toBeUndefined();
    expect(
      formatWatchEvent({
        type: 'model_done',
        handle: 'hewo-1',
        conversation: 'c1',
        call: 's1',
        outcome: 'ok',
        model: 'chat-model',
      }),
    ).toBeUndefined();
  });
});

describe('runCli --watch', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('prints channel events until Ctrl-C, then exits 0', async () => {
    let interrupt: ((signal: ShutdownSignal) => void) | undefined;
    const f = new FakeFetch((url, init) => {
      if (url.endsWith('/v1/health')) return json(200, health);
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          const enc = new TextEncoder();
          controller.enqueue(enc.encode(wire({ type: 'watching', channel: 'lab', agents: ['hewo-1'] })));
          controller.enqueue(enc.encode(wire({ type: 'heartbeat' })));
          controller.enqueue(enc.encode(wire({ type: 'agent_joined', agent: 'a' })));
          controller.enqueue(enc.encode(wire({ type: 'message', message: msg({ at: '2026-09-26T01:02:03.000Z' }) })));
          init?.signal?.addEventListener('abort', () => {
            controller.error(present(init.signal, 'init.signal').reason);
          });
        },
      });
      return new Response(body, SSE_OK);
    });
    const out: string[] = [];
    let unsubscribed = 0;
    const { ctx, home, io } = await context({
      fetch: f.fetch,
      // Ctrl-C comes once the last event is printed: delivered after that write returns, as a signal is.
      stdout: (text) => {
        out.push(text);
        if (out.length === 2)
          queueMicrotask(() => {
            interrupt?.('SIGINT');
          });
      },
      shutdownSignals: (listener) => {
        interrupt = listener;
        return () => {
          unsubscribed += 1;
        };
      },
      timing: {
        serverStartMs: 100,
        serverStopMs: 100,
        streamIdleMs: 5_000,
        pollMs: 1,
        uploadAnswerMs: 260_000,
        downloadIdleMs: 30_000,
      },
    });
    await writeDaemonFile(home, 5555);

    expect(await runCli(['--watch', 'channel=lab', '--verbose'], ctx)).toBe(EXIT.ok);

    expect(sent(f.requests)).toEqual([healthCheck(), channelWatch('lab')]);
    expect(out).toEqual(['+ a joined the channel\n', '01:02:03Z [m1] input user-1 → all agents: hi\n']);
    expect(io.err).toEqual(['› watching channel "lab" (agents: hewo-1); Ctrl-C to stop\n']);
    // Its signal handlers are removed once the watch has ended.
    expect(unsubscribed).toBe(1);
  });

  it('rejects anything but channel= after --watch', async () => {
    const { ctx, io, spawned, noDaemon } = await context();
    expect(await runCli(['--watch', 'recipe=x'], ctx)).toBe(EXIT.usage);
    expect([io.out, io.err, noDaemon.requests, spawned]).toEqual([
      [],
      [`--watch takes only channel=<name>\n\n${USAGE}`],
      [],
      [],
    ]);
  });

  it('fails when the daemon closes the channel stream', async () => {
    const f = new FakeFetch((url) => (url.endsWith('/v1/health') ? json(200, health) : new Response('', SSE_OK)));
    const { ctx, home, io } = await context({ fetch: f.fetch });
    await writeDaemonFile(home, 5555);
    expect(await runCli(['--watch'], ctx)).toBe(EXIT.failed);
    expect([io.out, io.err, sent(f.requests)]).toEqual([
      [],
      ['✗ the daemon closed the channel stream\n'],
      [healthCheck(), channelWatch()],
    ]);
  });

  it('fails, naming the status and body, when the daemon refuses the watch (docs/cli/index.md, --watch)', async () => {
    const f = new FakeFetch((url) =>
      url.endsWith('/v1/health') ? json(200, health) : json(400, { error: 'no channel named "Lab"' }),
    );
    const { ctx, home, io } = await context({ fetch: f.fetch });
    await writeDaemonFile(home, 5555);
    expect(await runCli(['--watch', 'channel=Lab'], ctx)).toBe(EXIT.failed);
    expect([io.out, io.err, sent(f.requests)]).toEqual([
      [],
      ['✗ the daemon refused the watch: HTTP 400: {"error":"no channel named \\"Lab\\""}\n'],
      [healthCheck(), channelWatch('Lab')],
    ]);
  });

  it('fails with the silence line when the channel stream is silent past its bound (docs/cli/index.md, --watch)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const f = new FakeFetch((url, init) => {
      if (url.endsWith('/v1/health')) return json(200, health);
      // The channel is watched, then nothing more: from here on the CLI waits on promises and its silence bound.
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(wire({ type: 'watching', channel: 'main', agents: [] })));
          init?.signal?.addEventListener('abort', () => {
            controller.error(present(init.signal, 'init.signal').reason);
          });
        },
      });
      return new Response(body, SSE_OK);
    });
    const { ctx, home, io } = await context({
      fetch: f.fetch,
      timing: {
        serverStartMs: 20,
        serverStopMs: 20,
        streamIdleMs: 30,
        pollMs: 1,
        uploadAnswerMs: 260_000,
        downloadIdleMs: 30_000,
      },
    });
    await writeDaemonFile(home, 5555);
    let code: number | undefined;
    const run = runCli(['--watch', '--verbose'], ctx).then((exit) => (code = exit));
    // The one event read, its bound restarted, then its banner printed (--verbose shows it).
    await io.written(() => io.err.length === 1);
    await vi.advanceTimersByTimeAsync(29);
    expect([code, io.out, io.err]).toEqual([
      undefined,
      [],
      ['› watching channel "main" (no agents yet); Ctrl-C to stop\n'],
    ]);
    await vi.advanceTimersByTimeAsync(1);
    await run;
    expect([code, io.out, io.err, sent(f.requests)]).toEqual([
      EXIT.failed,
      [],
      [
        '› watching channel "main" (no agents yet); Ctrl-C to stop\n',
        '✗ no word from the daemon for 30 ms; see its log\n',
      ],
      [healthCheck(), channelWatch()],
    ]);
  });

  // Completion review of control-api-auth: a daemon stopped mid-watch crashed the CLI with a TypeError stack.
  it.each([
    [
      ['--watch'],
      wire({ type: 'watching', channel: 'main', agents: [] }),
      '✗ the daemon closed the channel stream (other side closed)\n',
      channelWatch(),
    ],
    [
      ['to=everyone', 'message=hi'],
      wire({ type: 'heartbeat' }),
      '✗ the daemon closed the conversation before it settled; see its log (other side closed)\n',
      postOf('/v1/conversations', { user: 'olga', channel: 'main', message: 'hi' }),
    ],
    [
      ['--launch', 'recipe=r'],
      wire({ type: 'heartbeat' }),
      '✗ the daemon closed the launch before it finished; see its log (other side closed)\n',
      postOf('/v1/agents', { recipe: 'r', channel: 'main', followResent: true }),
    ],
  ])('%j reports a stream the daemon cut mid-body, exit 1, with no stack', async (argv, line, message, request) => {
    const f = new FakeFetch((url) => (url.endsWith('/v1/health') ? json(200, health) : cutStream(line)));
    const { ctx, home, io } = await context({ fetch: f.fetch });
    await writeDaemonFile(home, 5555);
    expect(await runCli(argv, ctx)).toBe(EXIT.failed);
    expect([io.out, io.err, sent(f.requests)]).toEqual([[], [message], [healthCheck(), request]]);
  });

  it('starts the daemon when none answers', async () => {
    const alive = livesFor(0);
    const { ctx, home, io, spawned, clock, noDaemon } = await context({ isAlive: alive.isAlive });
    expect(await runCli(['--watch'], ctx)).toBe(EXIT.failed);
    // One spawn, with the auto-start's environment; its first poll finds the spawned pid gone.
    expect([spawned, alive.checked, clock.slept, noDaemon.requests]).toEqual([[autoStarted(home)], [222], [1], []]);
    expect([io.out, io.err]).toEqual([
      [],
      [`✗ the daemon exited during startup; see ${join(home, 'logs', 'server.log')}\n`],
    ]);
  });
});

describe('quiet by default; --verbose for progress (R10–R13)', () => {
  const conversationStream = (events: unknown[]) => new Response(events.map((e) => wire(e)).join(''), SSE_OK);

  it('prints only the reply, nothing on stderr, and still exits 0', async () => {
    const f = new FakeFetch((url) =>
      url.endsWith('/v1/health')
        ? json(200, health)
        : conversationStream([
            { type: 'phase', phase: 'image', detail: 'asha-image-default-image current' },
            { type: 'posted', message: msg({}), working: ['hewo-1'] },
            {
              type: 'message',
              message: msg({ id: 'm2', from: 'hewo-1', kind: 'status', text: 'ok' }),
              working: ['hewo-1'],
            },
            {
              type: 'message',
              message: msg({ id: 'm3', from: 'hewo-1', to: 'user-1', kind: 'output', text: 'Hello World.' }),
              working: ['hewo-1'],
            },
            { type: 'status', conversation: 'c1', working: [] },
          ]),
    );
    const { ctx, home, io } = await context({ fetch: f.fetch });
    await writeDaemonFile(home, 5555);

    expect(await runCli(['recipe=hello-world', 'message=Please say: Hello World.'], ctx)).toBe(EXIT.ok);

    expect(io.out).toEqual(['Hello World.\n']);
    expect(io.err).toEqual([]);
    expect(sent(f.requests)).toEqual([
      healthCheck(),
      postOf('/v1/conversations', {
        user: 'olga',
        channel: 'main',
        recipe: 'hello-world',
        message: 'Please say: Hello World.',
      }),
    ]);
  });

  it('--verbose adds the progress on stderr, is not part of the request, and changes nothing on stdout', async () => {
    const f = new FakeFetch((url) =>
      url.endsWith('/v1/health')
        ? json(200, health)
        : conversationStream([
            { type: 'posted', message: msg({ text: 'Please say: Hello World.' }), working: ['hewo-1'] },
            {
              type: 'message',
              message: msg({ id: 'm3', from: 'hewo-1', to: 'user-1', kind: 'output', text: 'Hello World.' }),
              working: [],
            },
          ]),
    );
    const { ctx, home, io } = await context({ fetch: f.fetch });
    await writeDaemonFile(home, 5555);
    expect(await runCli(['to=everyone', 'message=Please say: Hello World.', '--verbose'], ctx)).toBe(EXIT.ok);
    expect(io.out).toEqual(['Hello World.\n']);
    expect(io.err).toEqual(['› user-1 → main: Please say: Hello World.\n', '› output hewo-1 → user-1:\n']);
    expect(sent(f.requests)).toEqual([
      healthCheck(),
      postOf('/v1/conversations', { user: 'olga', channel: 'main', message: 'Please say: Hello World.' }),
    ]);
  });

  it('still reports a failure on stderr, with a non-zero exit', async () => {
    const f = new FakeFetch((url) =>
      url.endsWith('/v1/health')
        ? json(200, health)
        : conversationStream([{ type: 'error', reason: 'unknown_recipe', detail: 'no recipe named "x"' }]),
    );
    const { ctx, home, io } = await context({ fetch: f.fetch });
    await writeDaemonFile(home, 5555);
    expect(await runCli(['recipe=x', 'message=m'], ctx)).toBe(EXIT.failed);
    expect(io.out).toEqual([]);
    expect(io.err).toEqual(['✗ unknown_recipe: no recipe named "x"\n']);
    expect(sent(f.requests)).toEqual([
      healthCheck(),
      postOf('/v1/conversations', { user: 'olga', channel: 'main', recipe: 'x', message: 'm' }),
    ]);
  });

  it('with --launch prints only the new handle', async () => {
    const f = new FakeFetch((url) =>
      url.endsWith('/v1/health')
        ? json(200, health)
        : conversationStream([
            { type: 'phase', phase: 'image', detail: 'x' },
            { type: 'announced', message: presence('hewo-2', 'Hi') },
            {
              type: 'launched',
              agent: { handle: 'hewo-2', channel: 'main', recipe: 'hello-world', image: 'default-image' },
            },
          ]),
    );
    const { ctx, home, io } = await context({ fetch: f.fetch });
    await writeDaemonFile(home, 5555);
    expect(await runCli(['--launch', 'recipe=hello-world'], ctx)).toBe(EXIT.ok);
    expect(io.out).toEqual(['hewo-2\n']);
    expect(io.err).toEqual([]);
    expect(sent(f.requests)).toEqual([
      healthCheck(),
      postOf('/v1/agents', { recipe: 'hello-world', channel: 'main', followResent: true }),
    ]);
  });

  it('fails the auto-start, spawning nothing, when a tree module cannot be installed, naming it; a host pack is never looked at (host-pack-auto-install R1, R2)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'asha-cli-root-'));
    const tool = await writeModuleDir(
      toolModuleManifest(),
      { 'index.mjs': 'export async function call() {}\n' },
      join(root, 'modules'),
    );
    // Changed after its manifest was written: its listed sha256 no longer matches, and the install refuses it.
    await writeFile(join(tool, 'index.mjs'), 'tampered\n');
    await writeModuleDir(
      pythonPackManifest('pack_h', [pythonEnv('h', 'host')]),
      pythonPackFiles(['h']),
      join(root, 'modules'),
    );
    const run = await context({
      root,
      dependencies: () =>
        ({ runtime: new FakeRuntime('127.0.0.1') }) as unknown as ReturnType<CliContext['dependencies']>,
    });
    const error = await runCli(['to=everyone', 'message=m'], run.ctx).catch((e: unknown) => e);
    // The install's refusal, whole: the tampered file's sha256 against the one its manifest lists.
    const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
    const refusal = new InstallRefused(
      `✗ module fixture_tool: index.mjs has sha256 ${sha256('tampered\n')}, and its manifest says ${sha256('export async function call() {}\n')}`,
    );
    expect(error).toStrictEqual(
      new Error(`the repository's modules could not all be installed:\n  fixture_tool: ${refusal.message}`, {
        cause: refusal,
      }),
    );
    expect((error as Error).cause).toStrictEqual(refusal);
    // Nothing printed, nothing asked of a daemon (the ensure runs before the health check), nothing spawned.
    expect([run.io.out, run.io.err, run.noDaemon.requests, run.spawned]).toEqual([[], [], [], []]);
    await expect(stat(join(run.home, 'modules', 'pack_h'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // The owner's answer to question 2 (record auto-start-announcement): only with --verbose.
  it('announces starting the daemon only with --verbose', async () => {
    const quietAlive = livesFor(0);
    const quiet = await context({ isAlive: quietAlive.isAlive });
    expect(await runCli(['to=everyone', 'message=m'], quiet.ctx)).toBe(EXIT.failed);
    expect(quiet.io.err).toEqual([
      `✗ the daemon exited during startup; see ${join(quiet.home, 'logs', 'server.log')}\n`,
    ]);

    const verboseAlive = livesFor(0);
    const verbose = await context({ isAlive: verboseAlive.isAlive });
    expect(await runCli(['to=everyone', '--verbose', 'message=m'], verbose.ctx)).toBe(EXIT.failed);
    expect(verbose.io.err).toEqual([
      `› started the asha daemon (pid 222); log: ${join(verbose.home, 'logs', 'server.log')}\n`,
      `✗ the daemon exited during startup; see ${join(verbose.home, 'logs', 'server.log')}\n`,
    ]);
    // Either way one daemon spawned, its pid checked once, the first poll finding it gone, and nothing sent.
    for (const [run, alive] of [
      [quiet, quietAlive],
      [verbose, verboseAlive],
    ] as const)
      expect([run.io.out, run.spawned, alive.checked, run.noDaemon.requests]).toEqual([
        [],
        [autoStarted(run.home)],
        [222],
        [],
      ]);
  });

  // A9: --quiet is refused wherever it appears, before any daemon is found or started.
  it.each([
    [['--quiet', 'message=x']],
    [['--interactive', '--quiet']],
    [['--server', '--quiet']],
    [['message=x', '--verbose', '--quiet']],
  ])('%j is a usage error naming the change, and touches nothing', async (argv) => {
    const f = new FakeFetch(() => {
      throw new Error('fetch not expected');
    });
    let started = 0;
    const { ctx, io, spawned } = await context({
      fetch: f.fetch,
      startDaemon: () => {
        started += 1;
        return Promise.reject(new Error('startDaemon not expected'));
      },
    });
    expect(await runCli(argv, ctx)).toBe(EXIT.usage);
    expect(io.err).toEqual([`--quiet is gone: asha is quiet by default; add --verbose for progress\n\n${USAGE}`]);
    expect(io.out).toEqual([]);
    expect([f.requests, spawned, started]).toEqual([[], [], 0]);
  });

  it.each([[['--status', '--verbose']], [['--verbose', '--status']]])('%j runs --status', async (argv) => {
    const f = new FakeFetch(() => json(200, health));
    const { ctx, home, io } = await context({ fetch: f.fetch });
    await writeDaemonFile(home, 5555);
    expect(await runCli(argv, ctx)).toBe(EXIT.ok);
    expect([io.out, io.err, sent(f.requests)]).toEqual([
      [
        'running: pid 222, port 5555, version 9.9.9, build cli-build-01, started 2026-09-27T01:47:24.000Z\n',
        '  hewo-1  channel=main recipe=hello-world image=default-image\n',
      ],
      [],
      [healthCheck()],
    ]);
  });

  it.each([[[]], [['--verbose']]])('exit codes are the same with and without --verbose: %j', async (flags) => {
    const f = new FakeFetch((url) =>
      url.endsWith('/v1/health')
        ? json(200, health)
        : conversationStream([{ type: 'error', reason: 'unknown_recipe', detail: 'no recipe named "x"' }]),
    );
    const { ctx, home } = await context({ fetch: f.fetch });
    await writeDaemonFile(home, 5555);
    expect(await runCli([...flags, 'recipe=x', 'message=m'], ctx)).toBe(EXIT.failed);
    expect(await runCli([...flags, 'recipe=x'], ctx)).toBe(EXIT.usage);
    expect(await runCli([...flags, 'recipe=x', 'message=m', 'bogus'], ctx)).toBe(EXIT.usage);
    // Only the first reached the daemon; the two usage errors sent nothing.
    expect(sent(f.requests)).toEqual([
      healthCheck(),
      postOf('/v1/conversations', { user: 'olga', channel: 'main', recipe: 'x', message: 'm' }),
    ]);
  });

  /**
   * A8: every command, run without and with --verbose, against a daemon of another build that the command first
   * has to start (the commands that start one) or that is already running (--status, --stop).
   */
  describe('every command, without and with --verbose (A8)', () => {
    const other = { ...health, build: 'old-build-00' };
    const STALE = `⚠ the running daemon (pid 222, started 2026-09-27T01:47:24.000Z) runs a different build (old-build-00) than this asha (cli-build-01), and so do its agents. Run asha --stop to use this build.\n`;

    /** A daemon of another build answering every route, started by the command unless `running`. */
    async function run(argv: readonly string[], running: boolean, lines: readonly string[] = []) {
      let started = running;
      const f = new FakeFetch((url) => {
        if (!started) throw new TypeError('connect ECONNREFUSED');
        if (url.endsWith('/v1/health')) return json(200, other);
        if (url.endsWith('/v1/conversations')) {
          return ndjson([
            { type: 'phase', phase: 'agent', detail: 'hewo-1 online' },
            { type: 'announced', message: presence('hewo-1', 'Hi') },
            { type: 'posted', message: msg({ from: 'bob', user: 'bob' }), working: ['hewo-1'] },
            {
              type: 'message',
              message: msg({ id: 'm2', from: 'hewo-1', kind: 'status', text: 'ok' }),
              working: ['hewo-1'],
            },
            {
              type: 'message',
              message: msg({ id: 'm3', from: 'hewo-1', to: 'hewo-2', kind: 'internal', text: 'Say: hi' }),
              working: ['hewo-1'],
            },
            { type: 'agent_left', conversation: 'c1', agent: 'hewo-2', detail: 'stopped', working: ['hewo-1'] },
            {
              type: 'message',
              message: msg({ id: 'm4', from: 'hewo-1', to: 'bob', kind: 'output', text: 'Hello World.' }),
              working: [],
            },
          ]);
        }
        if (url.endsWith('/v1/agents')) {
          const events: LaunchEvent[] = [
            { type: 'phase', phase: 'image', detail: 'x' },
            { type: 'announced', message: presence('hewo-2', 'Hi') },
            {
              type: 'launched',
              agent: { handle: 'hewo-2', channel: 'main', recipe: 'hello-world', image: 'default-image' },
            },
          ];
          return new Response(events.map((e) => wire(e)).join(''), SSE_OK);
        }
        const watched: WatchEvent[] = [
          { type: 'watching', channel: 'main', agents: [] },
          { type: 'agent_joined', agent: 'hewo-1' },
        ];
        return new Response(watched.map((e) => wire(e)).join(''), SSE_OK);
      });
      // Alive for --stop's first check after its SIGTERM, gone at the second; every pid asked about recorded.
      const alive = livesFor(1);
      const spawned: { home: string; env: NodeJS.ProcessEnv }[] = [];
      const server = serverFakes();
      let unsubscribed = 0;
      const t = await context({
        fetch: f.fetch,
        spawnServer: async (paths, env) => {
          spawned.push({ home: paths.home, env });
          await writeDaemonFile(paths.home, 5555);
          started = true;
          return 222;
        },
        isAlive: alive.isAlive,
        ...server.over,
        // Only --server waits for a signal, sent once it has subscribed; --watch ends when the fake closes its stream.
        shutdownSignals: (listener) => {
          if (argv.includes('--server'))
            queueMicrotask(() => {
              listener('SIGTERM');
            });
          return () => {
            unsubscribed += 1;
          };
        },
        input: { lines: fromLines(lines), isTerminal: false },
      });
      if (running) await writeDaemonFile(t.home, 5555);
      const code = await runCli(argv, t.ctx);
      return {
        code,
        out: t.io.out.join(''),
        err: t.io.err,
        home: t.home,
        loggers: server.loggers.map((made) => made.home),
        server,
        // What the command did to the daemon and its process: each kept whole, compared per command below.
        doubles: {
          requests: sent(f.requests),
          spawned,
          killed: t.killed,
          checked: alive.checked,
          slept: t.clock.slept,
          unsubscribed,
          // The exit guards armed: --server's alone arms one (src/daemon/exit-hold.ts).
          armed: server.held.length,
        },
      };
    }

    /** What each command does to the daemon and its process, run in `home` (the same with and without --verbose). */
    const doubles = (name: string, home: string) => {
      const none = { requests: [], spawned: [], killed: [], checked: [], slept: [], unsubscribed: 0, armed: 0 };
      const conversation = (user: string, message: string) =>
        postOf('/v1/conversations', { user, channel: 'main', message });
      // A command that starts the daemon: one spawn, one poll finding it up.
      const started = { ...none, spawned: [autoStarted(home)], slept: [1] };
      switch (name) {
        case 'a message':
          return { ...started, requests: [healthCheck(), conversation('olga', 'hi')] };
        case '--launch':
          // A daemon of another build is not asked to follow re-sent messages.
          return {
            ...started,
            requests: [healthCheck(), postOf('/v1/agents', { recipe: 'hello-world', channel: 'main' })],
          };
        case '--watch':
          return { ...started, requests: [healthCheck(), channelWatch()], unsubscribed: 1 };
        case '--status':
          return { ...none, requests: [healthCheck()] };
        case '--stop':
          // One SIGTERM to the health's pid, checked until gone, one poll interval between.
          return { ...none, requests: [healthCheck()], killed: [[222, 'SIGTERM']], checked: [222, 222], slept: [1] };
        case 'an interactive session':
          // Each message finds the daemon; only the first starts it.
          return {
            ...started,
            requests: [healthCheck(), conversation('bob', 'hi'), healthCheck(), conversation('bob', 'hi again')],
          };
        case '--server':
          // The daemon (its own test checks what it starts): once stopped, its process's exit guard armed.
          return { ...none, armed: 1 };
        default:
          // --help touches nothing.
          return none;
      }
    };

    const commands: [string, readonly string[], boolean, readonly string[]][] = [
      ['a message', ['to=everyone', 'message=hi'], false, []],
      ['--launch', ['--launch', 'recipe=hello-world'], false, []],
      ['--watch', ['--watch'], false, []],
      ['--status', ['--status'], true, []],
      ['--stop', ['--stop'], true, []],
      ['--server', ['--server'], false, []],
      ['--help', ['--help'], false, []],
      ['an interactive session', ['to=everyone', '--interactive', 'user=bob'], false, ['hi', 'hi again']],
    ];

    it.each(commands)(
      '%s: stderr holds no › line without --verbose, the same stdout with it',
      async (name, argv, running, lines) => {
        const quiet = await run(argv, running, lines);
        const verbose = await run([...argv, '--verbose'], running, lines);
        expect([quiet.doubles, verbose.doubles]).toEqual([doubles(name, quiet.home), doubles(name, verbose.home)]);

        // Without --verbose, stderr is only the classes R10 and R11 list: here the ⚠ and ✗ lines.
        expect(
          quiet.err.filter((line) => line.startsWith('›')),
          'progress printed without --verbose',
        ).toEqual([]);
        expect(
          quiet.err.filter((line) => !line.startsWith('⚠') && !line.startsWith('✗')),
          'stderr beyond ⚠ and ✗',
        ).toEqual([]);
        expect(verbose.code).toBe(quiet.code);
        expect(verbose.out).toBe(quiet.out.replace(quiet.home, verbose.home));
        // With it, the ⚠ and ✗ lines are unchanged and in the same order; progress is added around them.
        expect(verbose.err.filter((line) => line.startsWith('⚠') || line.startsWith('✗'))).toEqual(quiet.err);
      },
    );

    /** A message's progress, as the fake daemon's conversation streams it (its posted line from bob, with text hi). */
    const CONVERSATION_PROGRESS = [
      '› agent: hewo-1 online\n',
      '› hewo-1: Hi\n',
      '› bob → main: hi\n',
      '› hewo-1: ok\n',
      '› internal hewo-1 → hewo-2: Say: hi\n',
      '› hewo-2 left the channel: stopped\n',
      '› output hewo-1 → bob:\n',
    ];
    const progressAfterStart: Record<string, readonly string[]> = {
      'a message': CONVERSATION_PROGRESS,
      '--launch': ['› image: x\n', '› hewo-2: Hi\n'],
      '--watch': ['› watching channel "main" (no agents yet); Ctrl-C to stop\n'],
      // Two messages, each streamed the same conversation; the daemon started once, for the first.
      'an interactive session': [...CONVERSATION_PROGRESS, ...CONVERSATION_PROGRESS],
    };

    it.each(commands.filter(([name]) => !['--help', '--server', '--status', '--stop'].includes(name)))(
      '%s: with --verbose, progress follows the announced start of the daemon',
      async (name, argv, running, lines) => {
        const verbose = await run([...argv, '--verbose'], running, lines);
        expect(verbose.err.filter((line) => line.startsWith('›'))).toEqual([
          `› started the asha daemon (pid 222); log: ${join(verbose.home, 'logs', 'server.log')}\n`,
          ...present(progressAfterStart[name], `progressAfterStart[${name}]`),
        ]);
      },
    );

    it('each command that finds the daemon warns once about the other build, with or without --verbose', async () => {
      for (const [, argv, running, lines] of commands.filter(
        ([name]) => !['--help', '--server', '--stop'].includes(name),
      )) {
        for (const flags of [[], ['--verbose']]) {
          const result = await run([...argv, ...flags], running, lines);
          expect(
            result.err.filter((line) => line === STALE),
            `${argv.join(' ')} ${flags.join(' ')}`,
          ).toHaveLength(1);
        }
      }
    });

    it('a single message and a session print exactly the replies and the warning, without --verbose', async () => {
      const single = await run(['to=everyone', 'message=hi'], false);
      expect([single.code, single.out, single.err]).toEqual([EXIT.ok, 'Hello World.\n', [STALE]]);
      const watch = await run(['--watch'], false);
      expect([watch.code, watch.out, watch.err]).toEqual([
        EXIT.failed,
        '+ hewo-1 joined the channel\n',
        [STALE, '✗ the daemon closed the channel stream\n'],
      ]);
      const session = await run(['to=everyone', '--interactive', 'user=bob'], false, ['hi', 'hi again']);
      expect([session.code, session.out, session.err]).toEqual([EXIT.ok, 'Hello World.\nHello World.\n', [STALE]]);
    });

    it('--server prints its line on stdout and creates its logger the same way with and without --verbose', async () => {
      const quiet = await run(['--server'], false);
      const verbose = await run(['--server', '--verbose'], false);
      expect([quiet.code, quiet.out, quiet.err]).toEqual([
        EXIT.ok,
        `asha 9.9.9 serving on 127.0.0.1:7777 (pid 111); home ${quiet.home}\n`,
        [],
      ]);
      expect([verbose.code, verbose.out.replace(verbose.home, quiet.home), verbose.err]).toEqual([
        quiet.code,
        quiet.out,
        quiet.err,
      ]);
      // The log echo is the logger's (main.ts): created once, for its home, either way.
      expect([quiet.loggers, verbose.loggers]).toEqual([[quiet.home], [verbose.home]]);
      // One daemon started, with this installation's facts, the logger and dependencies made for its home and the
      // default lifetime; the SIGTERM handed to its one stop trigger, naming the signal.
      for (const result of [quiet, verbose]) {
        const { logger } = present(result.server.loggers[0], 'the logger --server made');
        expect([result.server.dependencies, result.server.daemons, result.server.stops]).toEqual([
          [{ paths: harnessPaths({ ASHA_HOME: result.home }), logger }],
          [daemonProps(result.home, logger, { modelIdleMs: 900_000 })],
          [{ source: 'signal', signal: 'SIGTERM' }],
        ]);
      }
    });

    /**
     * A8's re-sent-message run (R11; agent-persistence R9 (h), (i)): a `--launch` that the command's own daemon —
     * started by the command, of this CLI's build, since only such a daemon is asked to follow — answers with one
     * `resending` shows `› resuming your message from <savedAt>` and no other › line without --verbose; with it, the
     * progress too; stdout and the exit code are the same in both runs.
     */
    it('--launch with one re-sent message: only the resuming line without --verbose, the progress too with it, the same stdout', async () => {
      const SAVED_AT = '2026-09-28T10:00:00.000Z';
      async function relaunch(flags: readonly string[]) {
        let started = false;
        const f = new FakeFetch((url) => {
          if (!started) throw new TypeError('connect ECONNREFUSED');
          if (url.endsWith('/v1/health')) return json(200, health);
          if (!url.endsWith('/v1/agents')) throw new Error(`unexpected request to ${url}`);
          const events: LaunchEvent[] = [
            { type: 'phase', phase: 'image', detail: 'x' },
            {
              type: 'announced',
              message: presence('keep-1', 'Hi'),
              resumed: { savedAt: '2026-09-28T09:59:00.000Z', previousHandle: 'keep-1' },
            },
            { type: 'launched', agent: { handle: 'keep-1', channel: 'main', recipe: 'keeper', image: 'keeper' } },
            { type: 'resending', conversation: 'c1', savedAt: SAVED_AT },
            {
              type: 'message',
              message: msg({
                id: 'm2',
                conversation: 'c1',
                user: 'bob',
                from: 'keep-1',
                to: 'keep-2',
                kind: 'internal',
                text: 'Say: hi',
              }),
              working: ['keep-1'],
            },
            { type: 'agent_left', conversation: 'c1', agent: 'keep-2', detail: 'stopped', working: ['keep-1'] },
            {
              type: 'message',
              message: msg({
                id: 'm3',
                conversation: 'c1',
                user: 'bob',
                from: 'keep-1',
                to: 'bob',
                kind: 'output',
                text: 'Done: task 3.',
              }),
              working: [],
            },
            { type: 'status', conversation: 'c1', working: [] },
            { type: 'settled', conversation: 'c1' },
          ];
          return new Response(events.map((e) => wire(e)).join(''), SSE_OK);
        });
        const spawned: { home: string; env: NodeJS.ProcessEnv }[] = [];
        const t = await context({
          fetch: f.fetch,
          spawnServer: async (paths, env) => {
            spawned.push({ home: paths.home, env });
            await writeDaemonFile(paths.home, 5555);
            started = true;
            return 222;
          },
        });
        const code = await runCli(['--launch', 'recipe=keeper', ...flags], t.ctx);
        return { code, out: t.io.out.join(''), err: t.io.err, home: t.home, spawned, requests: sent(f.requests) };
      }
      const RESUMING = `› resuming your message from ${SAVED_AT}\n`;

      const quiet = await relaunch([]);
      const verbose = await relaunch(['--verbose']);
      // Each started one daemon, then asked it to follow the re-sent conversations, so both read the resending event.
      for (const run of [quiet, verbose])
        expect([run.spawned, run.requests]).toEqual([
          [autoStarted(run.home)],
          [healthCheck(), postOf('/v1/agents', { recipe: 'keeper', channel: 'main', followResent: true })],
        ]);
      expect(
        quiet.err.filter((line) => line.startsWith('›') && line !== RESUMING),
        'progress printed without --verbose',
      ).toEqual([]);
      expect(quiet.err, 'stderr without --verbose').toEqual([RESUMING]);
      expect([quiet.code, quiet.out]).toEqual([EXIT.ok, 'keep-1\nDone: task 3.\n']);
      expect([verbose.code, verbose.out]).toEqual([quiet.code, quiet.out]);
      // With it, the progress around the one always-shown line, which is printed once, in its place.
      expect(verbose.err).toEqual([
        `› started the asha daemon (pid 222); log: ${join(verbose.home, 'logs', 'server.log')}\n`,
        '› image: x\n',
        '› keep-1: Hi\n',
        '› keep-1 resumed from state saved 2026-09-28T09:59:00.000Z\n',
        RESUMING,
        '› internal keep-1 → keep-2: Say: hi\n',
        '› keep-2 left the channel: stopped\n',
        '› output keep-1 → bob:\n',
      ]);
    });
  });
});

describe('control characters on a terminal (R14, A13)', () => {
  const HOSTILE = 'a\x1b]52;c;aGk=\x07b\x9bc\rd\ne\tf';
  const SCRUBBED = 'a�]52;c;aGk=�b�c�d\ne\tf';
  // Written as a character set, not a regular expression: a raw ESC, BEL, 0x9b or CR anywhere is the terminal escape
  // the scrubber must have removed (sonarjs/no-control-regex: a regex naming these would itself be flagged).
  const UNSCRUBBED = ['\x1b', '\x07', '\x9b', '\r'];

  it('scrubControl replaces every C0 and C1 control character and DEL, but not line feed and tab', () => {
    const codes = Array.from({ length: 0xa1 }, (_, i) => i);
    const scrubbed = Array.from(scrubControl(String.fromCharCode(...codes)));
    const replaced = codes.filter((_code, i) => scrubbed[i] === '�');
    const control = codes.filter(
      (code) => (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) && code !== 0x0a && code !== 0x09,
    );
    expect(replaced).toEqual(control);
    expect(codes.filter((code, i) => scrubbed[i] === String.fromCharCode(code))).toEqual(
      codes.filter((code) => !control.includes(code)),
    );
    expect(scrubControl(HOSTILE)).toBe(SCRUBBED);
  });

  async function reply(terminal: { stdout: boolean; stderr: boolean }) {
    const f = new FakeFetch((url) =>
      url.endsWith('/v1/health')
        ? json(200, health)
        : ndjson([
            { type: 'posted', message: msg({}), working: ['hewo-1'] },
            {
              type: 'message',
              message: msg({ id: 'm2', from: 'hewo-1', to: 'hewo-2', kind: 'internal', text: HOSTILE }),
              working: ['hewo-1'],
            },
            {
              type: 'message',
              message: msg({ id: 'm3', from: 'hewo-1', to: 'user-1', kind: 'output', text: HOSTILE }),
              working: [],
            },
          ]),
    );
    const { ctx, home, io } = await context({ fetch: f.fetch, terminal });
    await writeDaemonFile(home, 5555);
    expect(await runCli(['to=everyone', '--verbose', 'message=hi'], ctx)).toBe(EXIT.ok);
    expect(sent(f.requests)).toEqual([
      healthCheck(),
      postOf('/v1/conversations', { user: 'olga', channel: 'main', message: 'hi' }),
    ]);
    return { out: io.out.join(''), err: io.err.join('') };
  }

  /** The whole of stderr with --verbose, its internal message's text `text` (its second line indented). */
  const progress = (text: string) =>
    `› user-1 → main: hi\n› internal hewo-1 → hewo-2: ${text.replace('\n', '\n    ')}\n› output hewo-1 → user-1:\n`;

  it('a reply on a terminal stdout and an internal message on a terminal stderr are scrubbed', async () => {
    const { out, err } = await reply({ stdout: true, stderr: true });
    expect([out, err]).toEqual([`${SCRUBBED}\n`, progress(SCRUBBED)]);
    for (const bad of UNSCRUBBED) expect(err).not.toContain(bad);
  });

  it('piped output is byte for byte', async () => {
    const { out, err } = await reply({ stdout: false, stderr: false });
    expect([out, err]).toEqual([`${HOSTILE}\n`, progress(HOSTILE)]);
  });

  it('each stream is judged on its own', async () => {
    const { out, err } = await reply({ stdout: false, stderr: true });
    expect([out, err]).toEqual([`${HOSTILE}\n`, progress(SCRUBBED)]);
    for (const bad of UNSCRUBBED) expect(err).not.toContain(bad);
  });
});

describe('runCli --launch', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const launchStream = (events: unknown[]) => new Response(events.map((e) => wire(e)).join(''), SSE_OK);

  it('starts an agent, shows its phases, and prints its handle on stdout', async () => {
    const f = new FakeFetch((url) =>
      url.endsWith('/v1/health')
        ? json(200, health)
        : launchStream([
            { type: 'phase', phase: 'image', detail: 'asha-image-default-image current' },
            { type: 'announced', message: presence('hewo-2', 'Hi', { channel: 'lab' }) },
            {
              type: 'launched',
              agent: { handle: 'hewo-2', channel: 'lab', recipe: 'hello-world', image: 'default-image' },
            },
          ]),
    );
    const { ctx, home, io } = await context({ fetch: f.fetch });
    await writeDaemonFile(home, 5555);

    expect(await runCli(['--launch', 'recipe=hello-world', 'channel=lab', '--verbose'], ctx)).toBe(EXIT.ok);

    expect(sent(f.requests)).toEqual([
      healthCheck(),
      postOf('/v1/agents', { recipe: 'hello-world', channel: 'lab', followResent: true }),
    ]);
    expect(io.out).toEqual(['hewo-2\n']);
    expect(io.err).toEqual(['› image: asha-image-default-image current\n', '› hewo-2: Hi\n']);
  });

  it('prints the model_ladder phase on stderr with no --verbose, and no other phase line (model-ladder R7, A7)', async () => {
    const detail = 'coding: mid-model (rung 2 of 3, 41 GiB of 83 GiB); skipped big-model (needs 340 GiB)';
    const f = new FakeFetch((url) =>
      url.endsWith('/v1/health')
        ? json(200, health)
        : launchStream([
            { type: 'phase', phase: 'model_ladder', detail },
            { type: 'phase', phase: 'model', detail: 'mid-model cached' },
            { type: 'phase', phase: 'image', detail: 'asha-image-default-image current' },
            { type: 'announced', message: presence('hewo-2', 'Hi', { channel: 'lab' }) },
            {
              type: 'launched',
              agent: { handle: 'hewo-2', channel: 'lab', recipe: 'hello-world', image: 'default-image' },
            },
          ]),
    );
    const { ctx, home, io } = await context({ fetch: f.fetch });
    await writeDaemonFile(home, 5555);

    expect(await runCli(['--launch', 'recipe=hello-world', 'channel=lab'], ctx)).toBe(EXIT.ok);

    expect(io.out).toEqual(['hewo-2\n']);
    expect(io.err).toEqual([`› model_ladder: ${detail}\n`]);
  });

  it('uses channel main by default and fails on an error event', async () => {
    const f = new FakeFetch((url) =>
      url.endsWith('/v1/health')
        ? json(200, health)
        : launchStream([{ type: 'error', reason: 'unknown_recipe', detail: 'no recipe named "x"' }]),
    );
    const { ctx, home, io } = await context({ fetch: f.fetch });
    await writeDaemonFile(home, 5555);
    expect(await runCli(['--launch', 'recipe=x'], ctx)).toBe(EXIT.failed);
    expect(sent(f.requests)).toEqual([
      healthCheck(),
      postOf('/v1/agents', { recipe: 'x', channel: 'main', followResent: true }),
    ]);
    expect([io.out, io.err]).toEqual([[], ['✗ unknown_recipe: no recipe named "x"\n']]);
  });

  it('fails, naming the status and body, when the daemon refuses the launch (docs/cli/index.md, --launch)', async () => {
    const f = new FakeFetch((url) =>
      url.endsWith('/v1/health') ? json(200, health) : json(500, { error: 'the image did not build' }),
    );
    const { ctx, home, io } = await context({ fetch: f.fetch });
    await writeDaemonFile(home, 5555);
    expect(await runCli(['--launch', 'recipe=x'], ctx)).toBe(EXIT.failed);
    expect([io.out, io.err, sent(f.requests)]).toEqual([
      [],
      ['✗ the daemon refused the launch: HTTP 500: {"error":"the image did not build"}\n'],
      [healthCheck(), postOf('/v1/agents', { recipe: 'x', channel: 'main', followResent: true })],
    ]);
  });

  it('fails with the silence line when the launch stream is silent past its bound (docs/cli/index.md, --launch)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const asked = Promise.withResolvers<undefined>();
    const f = new FakeFetch((url, init) => {
      if (url.endsWith('/v1/health')) return json(200, health);
      // The launch is asked for, its bound already running: from here on the CLI waits on promises and that timer.
      asked.resolve(undefined);
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener('abort', () => {
            controller.error(present(init.signal, 'init.signal').reason);
          });
        },
      });
      return new Response(body, SSE_OK);
    });
    const { ctx, home, io } = await context({
      fetch: f.fetch,
      timing: {
        serverStartMs: 20,
        serverStopMs: 20,
        streamIdleMs: 30,
        pollMs: 1,
        uploadAnswerMs: 260_000,
        downloadIdleMs: 30_000,
      },
    });
    await writeDaemonFile(home, 5555);
    let code: number | undefined;
    const run = runCli(['--launch', 'recipe=x'], ctx).then((exit) => (code = exit));
    await asked.promise;
    await vi.advanceTimersByTimeAsync(29);
    expect([code, io.out, io.err]).toEqual([undefined, [], []]);
    await vi.advanceTimersByTimeAsync(1);
    await run;
    expect([code, io.out, io.err, sent(f.requests)]).toEqual([
      EXIT.failed,
      [],
      ['✗ no word from the daemon for 30 ms; see its log\n'],
      [healthCheck(), postOf('/v1/agents', { recipe: 'x', channel: 'main', followResent: true })],
    ]);
  });

  it.each([
    [['--launch']],
    [['--launch', 'channel=lab']],
    [['--launch', 'recipe=x', 'to=y']],
    [['--launch', 'recipe=x', 'team=t']],
  ])('rejects %j as usage', async (argv) => {
    const { ctx, io, spawned, noDaemon } = await context();
    expect(await runCli(argv, ctx)).toBe(EXIT.usage);
    expect([io.out, io.err, noDaemon.requests, spawned]).toEqual([
      [],
      [`--launch takes recipe=<recipe> or team=<team>, and optionally channel=<name>\n\n${USAGE}`],
      [],
      [],
    ]);
  });

  const agent = (handle: string, recipe: string) => ({ handle, channel: 'main', recipe, image: 'default-image' });

  it.each([[[] as string[]], [['--verbose']]])(
    "launches a team: posts {team, channel}, prints each member's handle as it comes online, and exits 0 on team_launched; progress only with --verbose (collaborating-agents R5): %j",
    async (flags) => {
      const f = new FakeFetch((url) =>
        url.endsWith('/v1/health')
          ? json(200, health)
          : launchStream([
              { type: 'member', name: 'lead', recipe: 'lead' },
              { type: 'phase', phase: 'image', detail: 'asha-image-default-image current' },
              { type: 'announced', message: presence('lead-1', 'Hi') },
              { type: 'launched', agent: agent('lead-1', 'lead') },
              { type: 'member', name: 'greeter', recipe: 'greeter' },
              { type: 'announced', message: presence('greeter-1', 'Hi') },
              { type: 'launched', agent: agent('greeter-1', 'greeter') },
              {
                type: 'team_launched',
                team: 'delegation',
                agents: [agent('lead-1', 'lead'), agent('greeter-1', 'greeter')],
              },
            ]),
      );
      const { ctx, home, io } = await context({ fetch: f.fetch });
      await writeDaemonFile(home, 5555);
      expect(await runCli(['--launch', 'team=delegation', ...flags], ctx)).toBe(EXIT.ok);
      expect(sent(f.requests)).toEqual([
        healthCheck(),
        postOf('/v1/agents', { team: 'delegation', channel: 'main', followResent: true }),
      ]);
      expect(io.out).toEqual(['lead-1\n', 'greeter-1\n']);
      expect(io.err).toEqual(
        flags.length === 0
          ? []
          : [
              '› member lead (recipe lead)\n',
              '› image: asha-image-default-image current\n',
              '› lead-1: Hi\n',
              '› member greeter (recipe greeter)\n',
              '› greeter-1: Hi\n',
            ],
      );
    },
  );

  it("a team's launch that ends before team_launched fails, having printed the members that came online", async () => {
    const f = new FakeFetch((url) =>
      url.endsWith('/v1/health')
        ? json(200, health)
        : launchStream([
            { type: 'member', name: 'lead', recipe: 'lead' },
            { type: 'launched', agent: agent('lead-1', 'lead') },
          ]),
    );
    const { ctx, home, io } = await context({ fetch: f.fetch });
    await writeDaemonFile(home, 5555);
    expect(await runCli(['--launch', 'team=delegation'], ctx)).toBe(EXIT.failed);
    expect([io.out, io.err, sent(f.requests)]).toEqual([
      ['lead-1\n'],
      ['✗ the daemon closed the launch before it finished; see its log\n'],
      [healthCheck(), postOf('/v1/agents', { team: 'delegation', channel: 'main', followResent: true })],
    ]);
  });

  it("a team's error names the member, and exits 1", async () => {
    const detail =
      'team delegation: member "greeter" did not start: agent asha-main-greeter-abc123 did not come online: not online within 60000 ms';
    const f = new FakeFetch((url) =>
      url.endsWith('/v1/health')
        ? json(200, health)
        : launchStream([
            { type: 'member', name: 'lead', recipe: 'lead' },
            { type: 'launched', agent: agent('lead-1', 'lead') },
            { type: 'error', reason: 'agent_start', detail },
          ]),
    );
    const { ctx, home, io } = await context({ fetch: f.fetch });
    await writeDaemonFile(home, 5555);
    expect(await runCli(['--launch', 'team=delegation'], ctx)).toBe(EXIT.failed);
    expect([io.out, io.err, sent(f.requests)]).toEqual([
      ['lead-1\n'],
      [`✗ agent_start: ${detail}\n`],
      [healthCheck(), postOf('/v1/agents', { team: 'delegation', channel: 'main', followResent: true })],
    ]);
  });

  it.each([
    ['member', { type: 'member', name: 'lead', recipe: 'lead' }],
    ['team_launched', { type: 'team_launched', team: 't', agents: [] }],
  ])("a recipe's launch that streams a team's %s event is a defect, and throws", async (_, event) => {
    const f = new FakeFetch((url) => (url.endsWith('/v1/health') ? json(200, health) : launchStream([event])));
    const { ctx, home, io } = await context({ fetch: f.fetch });
    await writeDaemonFile(home, 5555);
    // An Error, its message exactly this: toThrow with an instance compares the class and the whole message.
    await expect(runCli(['--launch', 'recipe=hello-world'], ctx)).rejects.toThrow(
      new Error(`a recipe's launch streamed a team's event: ${JSON.stringify(event)}`),
    );
    expect([io.out, io.err, sent(f.requests)]).toEqual([
      [],
      [],
      [healthCheck(), postOf('/v1/agents', { recipe: 'hello-world', channel: 'main', followResent: true })],
    ]);
  });
});

describe('runCli', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('prints usage for --help and exits 0', async () => {
    const { ctx, io, noDaemon, spawned } = await context();
    expect(await runCli(['--help'], ctx)).toBe(EXIT.ok);
    expect([io.out, io.err, noDaemon.requests, spawned]).toEqual([[USAGE], [], [], []]);
  });

  it('prints the problem and usage for bad arguments, exiting 2', async () => {
    const { ctx, io, noDaemon, spawned } = await context();
    expect(await runCli(['recipe=x'], ctx)).toBe(EXIT.usage);
    expect([io.out, io.err, noDaemon.requests, spawned]).toEqual([[], [`missing message=\n\n${USAGE}`], [], []]);
  });

  it('--status reports "not running" without starting anything', async () => {
    const { ctx, io, spawned, noDaemon } = await context();
    expect(await runCli(['--status'], ctx)).toBe(EXIT.failed);
    // No daemon.json: no request is made, and nothing spawned.
    expect([io.out, io.err, sent(noDaemon.requests), spawned]).toEqual([['not running\n'], [], [], []]);
  });

  it('--status lists the daemon and its agents', async () => {
    const f = new FakeFetch(() => json(200, health));
    const { ctx, home, io } = await context({ fetch: f.fetch });
    await writeDaemonFile(home, 5555);
    expect(await runCli(['--status'], ctx)).toBe(EXIT.ok);
    expect([io.out, io.err, sent(f.requests)]).toEqual([
      [
        'running: pid 222, port 5555, version 9.9.9, build cli-build-01, started 2026-09-27T01:47:24.000Z\n',
        '  hewo-1  channel=main recipe=hello-world image=default-image\n',
      ],
      [],
      [healthCheck()],
    ]);
  });

  it('warns, on stderr and without --verbose, when the running daemon is from another build', async () => {
    const old = { ...health, build: 'old-build-00' };
    const stream = [
      { type: 'posted', message: msg({}), working: ['hewo-1'] },
      {
        type: 'message',
        message: msg({ id: 'm3', from: 'hewo-1', to: 'user-1', kind: 'output', text: 'Hello World.' }),
        working: [],
      },
    ];
    const f = new FakeFetch((url) =>
      url.endsWith('/v1/health') ? json(200, old) : new Response(stream.map((e) => wire(e)).join(''), SSE_OK),
    );
    const { ctx, home, io } = await context({ fetch: f.fetch });
    await writeDaemonFile(home, 5555);

    expect(await runCli(['to=everyone', 'message=hi'], ctx)).toBe(EXIT.ok);

    expect(io.out).toEqual(['Hello World.\n']);
    expect(io.err).toEqual([
      '⚠ the running daemon (pid 222, started 2026-09-27T01:47:24.000Z) runs a different build (old-build-00) than this asha (cli-build-01), and so do its agents. Run asha --stop to use this build.\n',
    ]);
    expect(sent(f.requests)).toEqual([
      healthCheck(),
      postOf('/v1/conversations', { user: 'olga', channel: 'main', message: 'hi' }),
    ]);
  });

  it.each([
    [
      'another build',
      'old-build-00',
      'the daemon runs a different build than this asha (see asha --status)',
      // Warned about once, first.
      [
        '⚠ the running daemon (pid 222, started 2026-09-27T01:47:24.000Z) runs a different build (old-build-00) than this asha (cli-build-01), and so do its agents. Run asha --stop to use this build.\n',
      ],
    ],
    ['this build', 'cli-build-01', 'a defect in the daemon; see its log', []],
  ])(
    'judges a conversation with no reply at all by the build the daemon reports: %s',
    async (_, build, cause, warned) => {
      const stream = [
        { type: 'posted', message: msg({}), working: ['hewo-1'] },
        { type: 'status', conversation: 'c1', working: [] },
      ];
      const f = new FakeFetch((url) =>
        url.endsWith('/v1/health')
          ? json(200, { ...health, build })
          : new Response(stream.map((e) => wire(e)).join(''), SSE_OK),
      );
      const { ctx, home, io } = await context({ fetch: f.fetch });
      await writeDaemonFile(home, 5555);

      expect(await runCli(['to=everyone', 'message=hi'], ctx)).toBe(EXIT.failed);
      expect([io.out, io.err, sent(f.requests)]).toEqual([
        [],
        [...warned, `✗ the conversation ended with no reply at all, not even the harness's: ${cause}\n`],
        [healthCheck(), postOf('/v1/conversations', { user: 'olga', channel: 'main', message: 'hi' })],
      ]);
    },
  );

  it('warns about a daemon from before builds were tracked, which reports no build', async () => {
    const older: Partial<typeof health> = { ...health };
    delete older.build;
    delete older.startedAt;
    const f = new FakeFetch(() => json(200, older));
    const { ctx, home, io } = await context({ fetch: f.fetch });
    await writeDaemonFile(home, 5555);
    expect(await runCli(['--status'], ctx)).toBe(EXIT.ok);
    expect(io.err).toEqual([
      '⚠ the running daemon (pid 222, started at an unknown time) runs a different build (unknown, from before builds were tracked) than this asha (cli-build-01), and so do its agents. Run asha --stop to use this build.\n',
    ]);
    expect([io.out, sent(f.requests)]).toEqual([
      [
        'running: pid 222, port 5555, version 9.9.9, build unknown, from before builds were tracked, started at an unknown time\n',
        '  hewo-1  channel=main recipe=hello-world image=default-image\n',
      ],
      [healthCheck()],
    ]);
  });

  it('--status shows the other build and warns', async () => {
    const f = new FakeFetch(() => json(200, { ...health, build: 'old-build-00' }));
    const { ctx, home, io } = await context({ fetch: f.fetch });
    await writeDaemonFile(home, 5555);
    expect(await runCli(['--status'], ctx)).toBe(EXIT.ok);
    expect([io.out, io.err, sent(f.requests)]).toEqual([
      [
        'running: pid 222, port 5555, version 9.9.9, build old-build-00, started 2026-09-27T01:47:24.000Z\n',
        '  hewo-1  channel=main recipe=hello-world image=default-image\n',
      ],
      [
        '⚠ the running daemon (pid 222, started 2026-09-27T01:47:24.000Z) runs a different build (old-build-00) than this asha (cli-build-01), and so do its agents. Run asha --stop to use this build.\n',
      ],
      [healthCheck()],
    ]);
  });

  it('--stop does not warn about an old daemon: stopping it is the fix', async () => {
    const f = new FakeFetch(() => json(200, { ...health, build: 'old-build-00' }));
    // Alive for one check after the signal, gone at the second.
    const alive = livesFor(1);
    const { ctx, home, io, killed, clock } = await context({ fetch: f.fetch, isAlive: alive.isAlive });
    await writeDaemonFile(home, 5555);
    expect(await runCli(['--stop'], ctx)).toBe(EXIT.ok);
    expect([io.out, io.err, killed, alive.checked, clock.slept, sent(f.requests)]).toEqual([
      ['stopped (pid 222)\n'],
      [],
      [[222, 'SIGTERM']],
      [222, 222],
      [1],
      [healthCheck()],
    ]);
  });

  it('--stop sends SIGTERM and waits for the daemon to exit', async () => {
    const f = new FakeFetch(() => json(200, health));
    // Alive for two checks after the signal, gone at the third.
    const alive = livesFor(2);
    const { ctx, home, io, killed, clock } = await context({ fetch: f.fetch, isAlive: alive.isAlive });
    await writeDaemonFile(home, 5555);
    expect(await runCli(['--stop'], ctx)).toBe(EXIT.ok);
    expect(killed).toEqual([[222, 'SIGTERM']]);
    expect([io.out, io.err, sent(f.requests)]).toEqual([['stopped (pid 222)\n'], [], [healthCheck()]]);
    // It waited: the health's pid checked until gone, with one poll interval between two checks.
    expect([alive.checked, clock.slept]).toEqual([
      [222, 222, 222],
      [1, 1],
    ]);
  });

  it('--stop fails if the daemon outlives its bound', async () => {
    const f = new FakeFetch(() => json(200, health));
    const { ctx, home, io, clock, killed, aliveChecked } = await context({
      fetch: f.fetch,
      timing: {
        serverStartMs: 10,
        serverStopMs: 20,
        streamIdleMs: 10,
        pollMs: 1,
        uploadAnswerMs: 260_000,
        downloadIdleMs: 30_000,
      },
    });
    await writeDaemonFile(home, 5555);
    expect(await runCli(['--stop'], ctx)).toBe(EXIT.failed);
    // One SIGTERM, to the health's pid, which outlived it: that line names the signal the stop sent.
    expect([io.out, io.err, killed, sent(f.requests)]).toEqual([
      [],
      ['✗ daemon pid 222 is still running 20 ms after SIGTERM\n'],
      [[222, 'SIGTERM']],
      [healthCheck()],
    ]);
    // The bound is serverStopMs on the CLI's clock: 20 polls of pollMs, the health's pid checked before each.
    expect([aliveChecked, clock.slept]).toEqual([times(20, 222), times(20, 1)]);
  });

  describe('--stop channel=<name> (docs/plans/archive/portal-demo-stop.md R4)', () => {
    const stopStream = (events: unknown[]) => new Response(events.map(wire).join(''), SSE_OK);
    const answering = (stop: () => Response) =>
      new FakeFetch((url) => (url.endsWith(Routes.health) ? json(200, health) : stop()));
    const STOPPED = [
      { type: 'stopping', channel: 'p05-1', handles: ['lead-1', 'worker-a-1'] },
      { type: 'agent_stopped', handle: 'lead-1' },
      { type: 'agent_stopped', handle: 'worker-a-1' },
      { type: 'model_server_stopped', model: 'tiny-model' },
      { type: 'stopped', channel: 'p05-1', handles: ['lead-1', 'worker-a-1'], modelServers: ['tiny-model'] },
    ];
    /** What a channel's stop sends: the health check, then the stop with the channel and its source. */
    const stopAsked = (channel: string) => [healthCheck(), postOf(Routes.channelStop, { channel, source: 'cli' })];

    it('prints each agent and each model server stopped and exits 0; sends the channel and source cli with the credential; sends no signal', async () => {
      const f = answering(() => stopStream(STOPPED));
      const { ctx, home, io, killed, spawned } = await context({ fetch: f.fetch });
      await writeDaemonFile(home, 5555);

      expect(await runCli(['--stop', 'channel=p05-1'], ctx)).toBe(EXIT.ok);

      expect(io.out).toEqual(['stopped lead-1\n', 'stopped worker-a-1\n', 'stopped the model server for tiny-model\n']);
      expect(io.err).toEqual([]);
      expect(sent(f.requests)).toEqual(stopAsked('p05-1'));
      expect(killed).toEqual([]);
      expect(spawned).toEqual([]);
    });

    it('with --verbose, says which agents it is stopping first', async () => {
      // stdout and stderr in the one order they were written.
      const written: [string, string][] = [];
      const f = answering(() => stopStream(STOPPED));
      const { ctx, home, killed } = await context({
        fetch: f.fetch,
        stdout: (text) => written.push(['out', text]),
        stderr: (text) => written.push(['err', text]),
      });
      await writeDaemonFile(home, 5555);

      expect(await runCli(['--verbose', '--stop', 'channel=p05-1'], ctx)).toBe(EXIT.ok);

      expect(written).toEqual([
        ['err', '› stopping lead-1, worker-a-1 on channel p05-1\n'],
        ['out', 'stopped lead-1\n'],
        ['out', 'stopped worker-a-1\n'],
        ['out', 'stopped the model server for tiny-model\n'],
      ]);
      expect([sent(f.requests), killed]).toEqual([stopAsked('p05-1'), []]);
    });

    it('a channel with no agent: its line, exit 1', async () => {
      const f = answering(() => json(404, { error: 'no agent is on channel "quiet"', reason: 'unknown_channel' }));
      const { ctx, home, io, killed } = await context({ fetch: f.fetch });
      await writeDaemonFile(home, 5555);

      expect(await runCli(['--stop', 'channel=quiet'], ctx)).toBe(EXIT.failed);

      expect(io.out).toEqual([]);
      expect(io.err).toEqual(['✗ no agent is on channel "quiet"\n']);
      expect([sent(f.requests), killed]).toEqual([stopAsked('quiet'), []]);
    });

    it('no daemon running: its line, exit 1, and none is started', async () => {
      const { ctx, io, spawned, killed, noDaemon } = await context();

      expect(await runCli(['--stop', 'channel=p05-1'], ctx)).toBe(EXIT.failed);

      expect([io.out, io.err]).toEqual([[], ['✗ no daemon is running\n']]);
      expect([spawned, killed, noDaemon.requests]).toEqual([[], [], []]);
    });

    it("a failed stop: the error's detail, exit 1, after the agents it did stop", async () => {
      const failed = [
        STOPPED[0],
        STOPPED[1],
        {
          type: 'error',
          reason: 'channel_stop_failed',
          detail: 'the stop of channel p05-1 failed: worker-a-1 still running after the stop',
        },
      ];
      const f = answering(() => stopStream(failed));
      const { ctx, home, io, killed } = await context({ fetch: f.fetch });
      await writeDaemonFile(home, 5555);

      expect(await runCli(['--stop', 'channel=p05-1'], ctx)).toBe(EXIT.failed);

      expect(io.out).toEqual(['stopped lead-1\n']);
      expect(io.err).toEqual(['✗ the stop of channel p05-1 failed: worker-a-1 still running after the stop\n']);
      expect([sent(f.requests), killed]).toEqual([stopAsked('p05-1'), []]);
    });

    it('a stream that ends before stopped: the closed line, exit 1', async () => {
      const f = answering(() => stopStream(STOPPED.slice(0, 2)));
      const { ctx, home, io, killed } = await context({ fetch: f.fetch });
      await writeDaemonFile(home, 5555);

      expect(await runCli(['--stop', 'channel=p05-1'], ctx)).toBe(EXIT.failed);

      expect([io.out, io.err]).toEqual([
        ['stopped lead-1\n'],
        ['✗ the daemon closed the stop of channel p05-1 before it was done\n'],
      ]);
      expect([sent(f.requests), killed]).toEqual([stopAsked('p05-1'), []]);
    });

    it('a stream the daemon cuts mid-body: its line, exit 1, with no stack', async () => {
      const f = answering(() => cutStream(wire(STOPPED[0])));
      const { ctx, home, io, killed } = await context({ fetch: f.fetch });
      await writeDaemonFile(home, 5555);

      expect(await runCli(['--stop', 'channel=p05-1'], ctx)).toBe(EXIT.failed);

      expect([io.out, io.err]).toEqual([
        [],
        ['✗ the daemon closed the stop of channel p05-1 before it was done (other side closed)\n'],
      ]);
      expect([sent(f.requests), killed]).toEqual([stopAsked('p05-1'), []]);
    });

    it('a stream silent past its bound: the silence line, exit 1', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const asked = Promise.withResolvers<undefined>();
      const silent = new FakeFetch((url, init) => {
        if (url.endsWith(Routes.health)) return json(200, health);
        // The stop is asked for, its bound already running: from here on the CLI waits on promises and that timer.
        asked.resolve(undefined);
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            init?.signal?.addEventListener('abort', () => {
              controller.error(present(init.signal, 'init.signal').reason);
            });
          },
        });
        return new Response(body, SSE_OK);
      });
      const { ctx, home, io, killed } = await context({
        fetch: silent.fetch,
        timing: {
          serverStartMs: 20,
          serverStopMs: 20,
          streamIdleMs: 30,
          pollMs: 1,
          uploadAnswerMs: 260_000,
          downloadIdleMs: 30_000,
        },
      });
      await writeDaemonFile(home, 5555);

      let code: number | undefined;
      const run = runCli(['--stop', 'channel=p05-1'], ctx).then((exit) => (code = exit));
      await asked.promise;
      await vi.advanceTimersByTimeAsync(29);
      expect([code, io.out, io.err]).toEqual([undefined, [], []]);
      await vi.advanceTimersByTimeAsync(1);
      await run;

      expect([code, io.out, io.err]).toEqual([EXIT.failed, [], ['✗ no word from the daemon for 30 ms; see its log\n']]);
      expect([sent(silent.requests), killed]).toEqual([stopAsked('p05-1'), []]);
    });

    it.each([
      [['--stop', 'channel=']],
      [['--stop', 'channel=Bad Name']],
      [['--stop', 'name=p05-1']],
      [['--stop', 'p05-1']],
    ])('%j is a usage error, exit 2, contacting no daemon', async (argv) => {
      const f = answering(() => stopStream(STOPPED));
      const { ctx, io, killed, spawned } = await context({ fetch: f.fetch });

      expect(await runCli(argv, ctx)).toBe(EXIT.usage);

      // The line names the channel-name rule (NAME_PATTERN) as the regular expression it is.
      expect([io.out, io.err]).toEqual([
        [],
        [`--stop takes nothing, or channel=<name> (/^[a-z][a-z0-9-]{0,31}$/)\n\n${USAGE}`],
      ]);
      expect([f.requests, killed, spawned]).toEqual([[], [], []]);
    });
  });

  it('starts the daemon when none answers, then holds the conversation until it settles', async () => {
    let started = false;
    const f = new FakeFetch((url) => {
      if (!started) throw new TypeError('connect ECONNREFUSED');
      if (url.endsWith('/v1/health')) return json(200, health);
      return ndjson([
        { type: 'phase', phase: 'agent', detail: 'hewo-1 online' },
        { type: 'posted', message: msg({ text: 'Please say: Hello World.' }), working: ['hewo-1'] },
        {
          type: 'message',
          message: msg({ id: 'm2', from: 'hewo-1', to: 'user-1', kind: 'output', text: 'Hello World!' }),
          working: ['hewo-1'],
        },
        { type: 'status', conversation: 'c1', working: [] },
      ]);
    });
    const spawned: { home: string; env: NodeJS.ProcessEnv }[] = [];
    const t = await context({
      fetch: f.fetch,
      spawnServer: async (paths, env) => {
        spawned.push({ home: paths.home, env });
        await writeDaemonFile(paths.home, 6000);
        started = true;
        return 222;
      },
    });

    const code = await runCli(['--verbose', 'recipe=hello-world', 'message=Please say: Hello World.'], t.ctx);

    expect(code).toBe(EXIT.ok);
    expect(t.io.out).toEqual(['Hello World!\n']);
    expect(t.io.err).toEqual([
      `› started the asha daemon (pid 222); log: ${join(t.home, 'logs', 'server.log')}\n`,
      '› agent: hewo-1 online\n',
      '› user-1 → main: Please say: Hello World.\n',
      '› output hewo-1 → user-1:\n',
    ]);
    // One spawn; its first poll found the daemon it wrote, on its port, so its pid was never checked.
    expect([spawned, t.clock.slept, t.aliveChecked]).toEqual([[autoStarted(t.home)], [1], []]);
    // No daemon.json before the start, so nothing was asked of a daemon until the started one answered.
    expect(sent(f.requests)).toEqual([
      healthCheck(6000),
      postOf(
        '/v1/conversations',
        { user: 'olga', channel: 'main', recipe: 'hello-world', message: 'Please say: Hello World.' },
        6000,
      ),
    ]);
  });

  it("notes a dead daemon's file once, however many times the start polls it (found by agent-persistence's p20-b)", async () => {
    // The file of a SIGKILLed daemon names a port nobody answers; the new daemon rewrites it on its fourth poll.
    let polls = 0;
    const spawned: { home: string; env: NodeJS.ProcessEnv }[] = [];
    const f = new FakeFetch((url) => {
      if (url.startsWith('http://127.0.0.1:5000/')) throw new TypeError('fetch failed');
      if (url.endsWith('/v1/health')) return json(200, health);
      // The launch itself is refused: this test is about finding the daemon, which comes first.
      return json(500, { error: 'not this test' });
    });
    const t = await context({
      fetch: f.fetch,
      // The CLI's clock moves on each sleep, so the start's bound counts these polls, not the time they take.
      sleep: async (ms) => {
        await t.clock.sleep(ms);
        polls += 1;
        if (polls === 4) await writeDaemonFile(t.home, 6000);
      },
      spawnServer: (paths, env) => {
        spawned.push({ home: paths.home, env });
        return Promise.resolve(222);
      },
    });
    await writeDaemonFile(t.home, 5000);
    expect(await runCli(['--launch', 'recipe=r'], t.ctx)).toBe(EXIT.failed);
    // The note once, though the dead daemon's file was read four times; then the refusal of the launch it reached.
    expect(t.io.err).toEqual([
      '(daemon file names port 5000, which did not answer: fetch failed)\n',
      '✗ the daemon refused the launch: HTTP 500: {"error":"not this test"}\n',
    ]);
    // Three polls found the dead daemon's file, the spawned pid alive each time; the fourth, the new daemon's.
    expect([polls, t.clock.slept, spawned, t.aliveChecked]).toEqual([
      4,
      [1, 1, 1, 1],
      [autoStarted(t.home)],
      [222, 222, 222],
    ]);
    expect(sent(f.requests)).toEqual([
      ...times(4, healthCheck(5000)),
      healthCheck(6000),
      postOf('/v1/agents', { recipe: 'r', channel: 'main', followResent: true }, 6000),
    ]);
  });

  it('fails when a started daemon dies during startup', async () => {
    const alive = livesFor(0);
    const { ctx, home, io, spawned, clock, noDaemon } = await context({ isAlive: alive.isAlive });
    expect(await runCli(['recipe=r', 'message=m'], ctx)).toBe(EXIT.failed);
    expect([io.out, io.err]).toEqual([
      [],
      [`✗ the daemon exited during startup; see ${join(home, 'logs', 'server.log')}\n`],
    ]);
    // One spawn; its first poll found its pid gone. No daemon.json was ever written, so nothing was sent.
    expect([spawned, alive.checked, clock.slept, noDaemon.requests]).toEqual([[autoStarted(home)], [222], [1], []]);
  });

  it('fails when a started daemon never answers within its bound', async () => {
    const { ctx, home, io, clock, spawned, aliveChecked, noDaemon } = await context({
      timing: {
        serverStartMs: 20,
        serverStopMs: 20,
        streamIdleMs: 20,
        pollMs: 1,
        uploadAnswerMs: 260_000,
        downloadIdleMs: 30_000,
      },
    });
    expect(await runCli(['recipe=r', 'message=m'], ctx)).toBe(EXIT.failed);
    expect([io.out, io.err]).toEqual([
      [],
      [`✗ the daemon did not answer within 20 ms; see ${join(home, 'logs', 'server.log')}\n`],
    ]);
    // The bound is serverStartMs on the CLI's clock: 20 polls of pollMs, each finding no file and the spawned pid alive.
    expect([clock.slept, aliveChecked, spawned, noDaemon.requests]).toEqual([
      times(20, 1),
      times(20, 222),
      [autoStarted(home)],
      [],
    ]);
  });

  it('fails when the conversation stream goes silent past its bound', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const posted = Promise.withResolvers<undefined>();
    const f = new FakeFetch((url, init) => {
      if (url.endsWith('/v1/health')) return json(200, health);
      // The message is posted, its bound already running: from here on the CLI waits on promises and that timer.
      posted.resolve(undefined);
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener('abort', () => {
            controller.error(present(init.signal, 'init.signal').reason);
          });
        },
      });
      return new Response(body, SSE_OK);
    });
    const { ctx, home, io } = await context({
      fetch: f.fetch,
      timing: {
        serverStartMs: 20,
        serverStopMs: 20,
        streamIdleMs: 30,
        pollMs: 1,
        uploadAnswerMs: 260_000,
        downloadIdleMs: 30_000,
      },
    });
    await writeDaemonFile(home, 5555);
    let code: number | undefined;
    const run = runCli(['recipe=r', 'message=m'], ctx).then((exit) => (code = exit));
    await posted.promise;
    await vi.advanceTimersByTimeAsync(29);
    expect([code, io.err]).toEqual([undefined, []]);
    await vi.advanceTimersByTimeAsync(1);
    await run;
    expect([code, io.out, io.err, sent(f.requests)]).toEqual([
      EXIT.failed,
      [],
      ['✗ no word from the daemon for 30 ms; see its log\n'],
      [healthCheck(), postOf('/v1/conversations', { user: 'olga', channel: 'main', recipe: 'r', message: 'm' })],
    ]);
  });

  it('fails when the daemon closes the stream before the conversation settles', async () => {
    const f = new FakeFetch((url) =>
      url.endsWith('/v1/health') ? json(200, health) : ndjson([{ type: 'posted', message: msg({}), working: ['a'] }]),
    );
    const { ctx, home, io } = await context({ fetch: f.fetch });
    await writeDaemonFile(home, 5555);
    expect(await runCli(['recipe=r', 'message=m'], ctx)).toBe(EXIT.failed);
    expect([io.out, io.err, sent(f.requests)]).toEqual([
      [],
      ['✗ the daemon closed the conversation before it settled; see its log\n'],
      [healthCheck(), postOf('/v1/conversations', { user: 'olga', channel: 'main', recipe: 'r', message: 'm' })],
    ]);
  });

  // docs/cli/index.md, --stop: nothing to stop is `not running`, exit 0 — unlike --status, whose exit is 1.
  it('--stop with no daemon.json prints not running and exits 0, sending nothing and starting nothing', async () => {
    const { ctx, io, killed, spawned, noDaemon, aliveChecked } = await context();
    expect(await runCli(['--stop'], ctx)).toBe(EXIT.ok);
    expect([io.out, io.err, killed, spawned, noDaemon.requests, aliveChecked]).toEqual([
      ['not running\n'],
      [],
      [],
      [],
      [],
      [],
    ]);
  });

  // docs/cli/index.md, finding the daemon: its health check is bounded at 3 s (PRINCIPLES §11). The bound is
  // AbortSignal.timeout's (withTimeout), which a fake clock cannot move, so the test holds the timeout signal itself.
  it('bounds the health check at 3,000 ms: a daemon that never answers it is not running once the bound passes', async () => {
    const bound = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => bound.signal);
    try {
      const asked = Promise.withResolvers<undefined>();
      const f = new FakeFetch((_url, init) => {
        asked.resolve(undefined);
        return hangUntilAborted(init);
      });
      const { ctx, home, io } = await context({ fetch: f.fetch });
      await writeDaemonFile(home, 5555);
      let code: number | undefined;
      const run = runCli(['--status'], ctx).then((exit) => (code = exit));
      await asked.promise;
      // Asked once, for 3,000 ms; nothing settles until it passes.
      expect([timeout.mock.calls, code, io.out, io.err]).toEqual([[[3_000]], undefined, [], []]);
      bound.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
      await run;
      expect([code, io.out, io.err, sent(f.requests)]).toEqual([
        EXIT.failed,
        ['not running\n'],
        ['(daemon file names port 5555, which did not answer: The operation was aborted due to timeout)\n'],
        [healthCheck()],
      ]);
    } finally {
      timeout.mockRestore();
    }
  });
});

describe('runCli and the control credential (R4, A12)', () => {
  /** A daemon that answers every route: health, a settled conversation, a launch, a watch that ends. */
  const daemon = () =>
    new FakeFetch((url) => {
      if (url.endsWith('/v1/health')) return json(200, health);
      if (url.endsWith('/v1/conversations')) {
        return ndjson([
          { type: 'posted', message: msg({}), working: ['hewo-1'] },
          {
            type: 'message',
            message: msg({ id: 'm2', from: 'hewo-1', to: 'user-1', kind: 'output', text: 'Hi.' }),
            working: [],
          },
        ]);
      }
      if (url.endsWith('/v1/agents')) {
        const launched: LaunchEvent = {
          type: 'launched',
          agent: { handle: 'hewo-2', channel: 'main', recipe: 'hello-world', image: 'default-image' },
        };
        return new Response(wire(launched), SSE_OK);
      }
      const watching: WatchEvent = { type: 'watching', channel: 'main', agents: [] };
      return new Response(wire(watching), SSE_OK);
    });

  // Every command keeps its output and exit code (control-api-auth R4); --stop alone signals, the pid its health names.
  it.each([
    {
      argv: ['to=everyone', 'message=hi'],
      requests: [healthCheck(), postOf('/v1/conversations', { user: 'olga', channel: 'main', message: 'hi' })],
      result: [EXIT.ok, ['Hi.\n'], []],
      signalled: [[], []],
    },
    {
      argv: ['--launch', 'recipe=hello-world'],
      requests: [healthCheck(), postOf('/v1/agents', { recipe: 'hello-world', channel: 'main', followResent: true })],
      result: [EXIT.ok, ['hewo-2\n'], []],
      signalled: [[], []],
    },
    {
      argv: ['--watch'],
      requests: [healthCheck(), channelWatch()],
      result: [EXIT.failed, [], ['✗ the daemon closed the channel stream\n']],
      signalled: [[], []],
    },
    {
      argv: ['--status'],
      requests: [healthCheck()],
      result: [
        EXIT.ok,
        [
          'running: pid 222, port 5555, version 9.9.9, build cli-build-01, started 2026-09-27T01:47:24.000Z\n',
          '  hewo-1  channel=main recipe=hello-world image=default-image\n',
        ],
        [],
      ],
      signalled: [[], []],
    },
    {
      argv: ['--stop'],
      requests: [healthCheck()],
      result: [EXIT.ok, ['stopped (pid 222)\n'], []],
      signalled: [[[222, 'SIGTERM']], [222, 222]],
    },
  ])('$argv sends the credential from daemon.json on every request', async ({ argv, requests, result, signalled }) => {
    const f = daemon();
    // Alive for --stop's first check after its SIGTERM, gone at the second.
    const alive = livesFor(1);
    const { ctx, home, io, spawned, killed } = await context({ fetch: f.fetch, isAlive: alive.isAlive });
    await writeDaemonFile(home, 5555);

    expect([await runCli(argv, ctx), io.out, io.err]).toEqual(result);

    expect(sent(f.requests)).toEqual(requests);
    expect([killed, alive.checked]).toEqual(signalled);
    expect(spawned).toEqual([]);
  });

  it.each([[['message=hi']], [['--status']], [['--stop']], [['--launch', 'recipe=r']], [['--watch']]])(
    '%j reports a 401 naming daemon.json, fails, and never starts a second daemon',
    async (argv) => {
      const f = new FakeFetch(() => json(401, { error: 'invalid control credential' }));
      const { ctx, home, io, spawned, killed } = await context({ fetch: f.fetch });
      await writeDaemonFile(home, 5555);

      expect(await runCli(argv, ctx)).toBe(EXIT.failed);

      expect(io.err).toEqual([
        `✗ the daemon on port 5555 refused the credential in ${join(home, 'daemon.json')} (HTTP 401), so that file is not this daemon's. ` +
          'If no asha daemon is running for this home, remove the file.\n',
      ]);
      expect(io.out).toEqual([]);
      expect(sent(f.requests)).toEqual([healthCheck()]);
      expect(spawned).toEqual([]);
      expect(killed).toEqual([]);
    },
  );

  // Completion review F1: the file's daemon crashed and another server that answers 401 took its port.
  it('treats a daemon file whose pid is dead as stale when its port answers 401: --status says not running', async () => {
    const f = new FakeFetch(() => json(401, { error: 'invalid control credential' }));
    const alive = livesFor(0);
    const { ctx, home, io, spawned, killed } = await context({ fetch: f.fetch, isAlive: alive.isAlive });
    await writeDaemonFile(home, 5555);

    expect(await runCli(['--status'], ctx)).toBe(EXIT.failed);

    expect(io.err).toEqual([
      '(daemon file names pid 222, which is not running; port 5555 now belongs to another server)\n',
    ]);
    expect(io.out).toEqual(['not running\n']);
    expect(sent(f.requests)).toEqual([healthCheck()]);
    // The file's pid is what was checked.
    expect(alive.checked).toEqual([222]);
    expect(spawned).toEqual([]);
    expect(killed).toEqual([]);
  });

  it("starts a new daemon for a message when the dead daemon's port answers 401", async () => {
    const f = new FakeFetch(() => json(401, { error: 'invalid control credential' }));
    const alive = livesFor(0);
    const { ctx, home, io, spawned, clock } = await context({ fetch: f.fetch, isAlive: alive.isAlive });
    await writeDaemonFile(home, 5555);

    expect(await runCli(['to=everyone', 'message=hi'], ctx)).toBe(EXIT.failed);

    // The file is never rewritten (the stub's daemon never runs), so each look at it finds the 401 and the dead pid:
    // before the start, at the start's one poll, and at the poll's second look once the spawned pid is found gone. The
    // note is said once, at the first, as the no-answer note is (notedStalePorts; cleanup review round 2, R2-SEM-056).
    expect([io.out, io.err]).toEqual([
      [],
      [
        '(daemon file names pid 222, which is not running; port 5555 now belongs to another server)\n',
        `✗ the daemon exited during startup; see ${join(home, 'logs', 'server.log')}\n`,
      ],
    ]);
    // One spawn; the file's pid and the spawned one are both 222, checked at each look and once by the poll.
    expect([spawned, clock.slept, alive.checked, sent(f.requests)]).toEqual([
      [autoStarted(home)],
      [1],
      [222, 222, 222, 222],
      times(3, healthCheck()),
    ]);
  });

  // docs/cli/index.md, finding the daemon, item 3: notedStalePorts is by the file's port, so a stale file is noted once,
  // whichever note it earns first.
  it('notes a stale file once when its port first does not answer, then answers 401 with the pid dead', async () => {
    let asked = 0;
    const f = new FakeFetch(() => {
      asked += 1;
      if (asked === 1) throw new TypeError('connect ECONNREFUSED');
      return json(401, { error: 'invalid control credential' });
    });
    const alive = livesFor(0);
    const { ctx, home, io, spawned, clock } = await context({ fetch: f.fetch, isAlive: alive.isAlive });
    await writeDaemonFile(home, 5555);

    expect(await runCli(['to=everyone', 'message=hi'], ctx)).toBe(EXIT.failed);

    expect([io.out, io.err]).toEqual([
      [],
      [
        '(daemon file names port 5555, which did not answer: connect ECONNREFUSED)\n',
        `✗ the daemon exited during startup; see ${join(home, 'logs', 'server.log')}\n`,
      ],
    ]);
    // The first look's refused connection checks no pid; the two 401s check the file's, and the poll the spawned one.
    expect([spawned, clock.slept, alive.checked, sent(f.requests)]).toEqual([
      [autoStarted(home)],
      [1],
      [222, 222, 222],
      times(3, healthCheck()),
    ]);
  });

  it('a daemon from before credentials: a message fails saying so and that asha --stop replaces it', async () => {
    const f = new FakeFetch(() => json(200, health));
    const { ctx, home, io, spawned } = await context({ fetch: f.fetch });
    await writeDaemonFile(home, 5555, { pid: 222, port: 5555 });

    expect(await runCli(['to=everyone', 'message=hi'], ctx)).toBe(EXIT.failed);

    expect(io.err).toEqual([
      '✗ the running daemon (pid 222, port 5555) predates credentials: it serves its API to any local process. Run asha --stop to replace it with this build.\n',
    ]);
    // The old daemon's health was asked without a credential, and nothing else was sent to it.
    expect(f.requests.map((r) => [r.url, authorization(r)])).toEqual([['http://127.0.0.1:5555/v1/health', null]]);
    expect(spawned).toEqual([]);
  });

  it('a daemon from before credentials: --stop stops it as before', async () => {
    const f = new FakeFetch(() => json(200, health));
    const alive = livesFor(1);
    const { ctx, home, io, killed, clock } = await context({ fetch: f.fetch, isAlive: alive.isAlive });
    await writeDaemonFile(home, 5555, { pid: 222, port: 5555 });

    expect(await runCli(['--stop'], ctx)).toBe(EXIT.ok);

    expect(killed).toEqual([[222, 'SIGTERM']]);
    expect(io.out).toEqual(['stopped (pid 222)\n']);
    expect(io.err).toEqual([]);
    expect(f.requests.map(authorization)).toEqual([null]);
    // As before: polled every pollMs until its pid is gone (docs/cli/index.md, --stop).
    expect([alive.checked, clock.slept]).toEqual([[222, 222], [1]]);
  });

  it('a daemon file from before credentials whose daemon is gone is not running, as before', async () => {
    const { ctx, home, io, noDaemon } = await context();
    await writeDaemonFile(home, 5555, { pid: 222, port: 5555 });
    expect(await runCli(['--status'], ctx)).toBe(EXIT.failed);
    expect([io.out, io.err, sent(noDaemon.requests)]).toEqual([
      ['not running\n'],
      ['(daemon file names port 5555, which did not answer: connect ECONNREFUSED)\n'],
      // Its health asked without a credential, which the file does not hold.
      [healthCheck(5555, null)],
    ]);
  });

  it.each([
    ['not json', 'it is not JSON'],
    [{ pid: 'x', port: 1, credential: CREDENTIAL }, 'pid is not a process id ("x")'],
    [{ pid: 222, credential: CREDENTIAL }, 'port is not a TCP port (missing)'],
    [{ pid: 222, port: 70_000, credential: CREDENTIAL }, 'port is not a TCP port (70000)'],
    [{ pid: 222, port: 5555, credential: 7 }, 'credential is not a non-empty string of printable characters'],
    [{ pid: 222, port: 5555, credential: '' }, 'credential is not a non-empty string of printable characters'],
    [[1, 2], 'it is not a JSON object'],
  ])('a daemon.json of %j fails naming the file and what is wrong, and starts nothing', async (content, problem) => {
    const f = daemon();
    const { ctx, home, io, spawned, killed } = await context({ fetch: f.fetch });
    await writeDaemonFile(home, 5555, content);

    for (const argv of [['to=everyone', 'message=hi'], ['--status'], ['--stop']]) {
      io.err.length = 0;
      expect(await runCli(argv, ctx)).toBe(EXIT.failed);
      expect(io.err).toEqual([
        `✗ ${join(home, 'daemon.json')} cannot be read as a daemon file: ${problem}. If no asha daemon is running for this home, remove it.\n`,
      ]);
    }
    expect(f.requests).toEqual([]);
    expect(spawned).toEqual([]);
    // --stop signalled nothing.
    expect(killed).toEqual([]);
    expect(io.out).toEqual([]);
  });

  it('a daemon the CLI started is found through the daemon.json it writes, and its credential is sent', async () => {
    let started = false;
    const f = new FakeFetch((url) => {
      if (!started) throw new TypeError('connect ECONNREFUSED');
      if (url.endsWith('/v1/health')) return json(200, health);
      return ndjson([
        { type: 'posted', message: msg({}), working: ['hewo-1'] },
        {
          type: 'message',
          message: msg({ id: 'm2', from: 'hewo-1', to: 'user-1', kind: 'output', text: 'Hi.' }),
          working: [],
        },
      ]);
    });
    const spawned: { home: string; env: NodeJS.ProcessEnv }[] = [];
    const t = await context({
      fetch: f.fetch,
      spawnServer: async (paths, env) => {
        spawned.push({ home: paths.home, env });
        await writeDaemonFile(paths.home, 6000, { pid: 222, port: 6000, credential: 'started-credential' });
        started = true;
        return 222;
      },
    });
    expect(await runCli(['to=everyone', 'message=hi'], t.ctx)).toBe(EXIT.ok);
    expect([t.io.out, t.io.err, spawned]).toEqual([['Hi.\n'], [], [autoStarted(t.home)]]);
    // No file before the start: the started daemon's health, then the message, each with the credential it wrote.
    expect(sent(f.requests)).toEqual([
      healthCheck(6000, 'started-credential'),
      postOf('/v1/conversations', { user: 'olga', channel: 'main', message: 'hi' }, 6000, 'started-credential'),
    ]);
  });

  it('a 401 while waiting for a daemon it started fails at once instead of waiting out the bound', async () => {
    let started = false;
    const f = new FakeFetch(() => {
      if (!started) throw new TypeError('connect ECONNREFUSED');
      return json(401, { error: 'invalid control credential' });
    });
    const spawned: { home: string; env: NodeJS.ProcessEnv }[] = [];
    const t = await context({
      fetch: f.fetch,
      spawnServer: async (paths, env) => {
        spawned.push({ home: paths.home, env });
        await writeDaemonFile(paths.home, 6000);
        started = true;
        return 222;
      },
    });
    expect(await runCli(['to=everyone', 'message=hi'], t.ctx)).toBe(EXIT.failed);
    expect([t.io.out, t.io.err]).toEqual([
      [],
      [
        `✗ the daemon on port 6000 refused the credential in ${join(t.home, 'daemon.json')} (HTTP 401), so that file is not this daemon's. ` +
          'If no asha daemon is running for this home, remove the file.\n',
      ],
    ]);
    // At once: the first poll's one health check, its pid alive, and no second poll.
    expect([spawned, t.clock.slept, t.aliveChecked, sent(f.requests)]).toEqual([
      [autoStarted(t.home)],
      [1],
      [222],
      [healthCheck(6000)],
    ]);
  });
});

describe('--interactive (docs/plans/archive/cli-interactive.md R1–R9)', () => {
  const socketCut = () =>
    new TypeError('terminated', { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) });

  /** What each message's conversation answers: the reply text, a failure, or a stream the test holds open. */
  type Answer = string | Response | ((init: RequestInit | undefined) => Response | Promise<Response>);

  /** A conversation stream for a request, echoing its user and text, whose reply is `text` from hewo-1. */
  function answered(body: ConversationRequest, text: string): Response {
    const user = body.user ?? 'user-9';
    return ndjson([
      {
        type: 'posted',
        message: msg({ user, from: user, text: body.message, to: body.to ?? null }),
        working: ['hewo-1'],
      },
      {
        type: 'message',
        message: msg({ id: 'm2', user, from: 'hewo-1', kind: 'status', text: 'ok' }),
        working: ['hewo-1'],
      },
      {
        type: 'message',
        message: msg({ id: 'm3', user, from: 'hewo-1', to: user, kind: 'output', text }),
        working: [],
      },
    ]);
  }

  /**
   * A daemon on port 5555 (and 6000, once daemon.json names it) of this CLI's build, unless `builds` says otherwise.
   * Each message is answered by the next of `answers`, or echoed back when they run out.
   */
  function daemon(
    answers: Answer[] = [],
    builds: Record<number, string> = {},
    channel?: (init: RequestInit | undefined) => Response,
  ) {
    const posted: {
      body: ConversationRequest;
      url: string;
      authorization: string | null;
      signal: AbortSignal | null | undefined;
    }[] = [];
    /** The n-th post's arrival, settled as it is recorded (by index: the first post settles arrivals[0]). */
    const arrivals: PromiseWithResolvers<undefined>[] = [];
    const arrival = (n: number) => (arrivals[n - 1] ??= Promise.withResolvers<undefined>());
    const f = new FakeFetch(async (url, init) => {
      const port = Number(new URL(url).port);
      if (url.endsWith('/v1/health')) return json(200, { ...health, build: builds[port] ?? health.build });
      if (url.endsWith('/v1/conversations')) {
        const body = JSON.parse(present(init, 'init').body as string) as ConversationRequest;
        posted.push({
          body,
          url,
          authorization: new Headers(init?.headers).get('authorization'),
          signal: init?.signal,
        });
        arrival(posted.length).resolve(undefined);
        const answer = answers.shift() ?? `echo: ${body.message}`;
        if (typeof answer === 'string') return answered(body, answer);
        if (answer instanceof Response) return answer;
        return answer(init);
      }
      if (url.includes('/v1/channel') && channel !== undefined) return channel(init);
      throw new Error(`unexpected request ${url}`);
    });
    return {
      f,
      posted,
      messages: () => posted.map((p) => p.body.message),
      /** Settles once `n` messages have been posted: a wait on the session, on no clock. */
      posts: (n: number): Promise<undefined> => arrival(n).promise,
    };
  }

  /** A stream the test ends: its body stays open until `end()`, and errors when the request is aborted. */
  function held() {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let signal: AbortSignal | null | undefined;
    const opened = Promise.withResolvers<undefined>();
    const response = (init: RequestInit | undefined, first: readonly (ConversationEvent | WatchEvent)[] = []) => {
      signal = init?.signal;
      opened.resolve(undefined);
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          controller = c;
          for (const event of first) c.enqueue(new TextEncoder().encode(wire(event)));
          init?.signal?.addEventListener('abort', () => {
            c.error(present(init.signal, 'init.signal').reason);
          });
        },
      });
      return new Response(body, SSE_OK);
    };
    return {
      response,
      push: (events: readonly unknown[]) => {
        for (const event of events) controller.enqueue(new TextEncoder().encode(wire(event)));
      },
      end: () => {
        controller.close();
      },
      cut: () => {
        controller.error(socketCut());
      },
      signal: () => signal,
      /** Settles once the stream is opened: its request made, its response created. */
      opened: opened.promise,
    };
  }

  // The session runs on the event loop beside the test, reading the daemon file with real I/O, so no count of turns
  // or of milliseconds says when it has got somewhere (a count of turns failed the full suite on 2026-09-29). A test
  // waits instead on the event itself: a post (daemon().posts), a stream opened (held().opened), a write
  // (output().written), the interrupt taken. A wait whose event never comes ends at the test's timeout.

  /** Lines where a function runs (and is awaited) before the next line is read: the test acting at the prompt. */
  function scripted(steps: readonly (string | (() => Promise<void> | void))[], log?: string[]) {
    const record = { reads: 0, returned: false };
    let index = 0;
    return {
      record,
      [Symbol.asyncIterator]: (): AsyncIterator<string> => ({
        next: async () => {
          record.reads += 1;
          log?.push('read');
          while (index < steps.length && typeof steps[index] === 'function')
            await (steps[index++] as () => Promise<void>)();
          if (record.returned || index >= steps.length) return { done: true, value: undefined };
          return { done: false, value: steps[index++] as string };
        },
        return: () => {
          record.returned = true;
          return Promise.resolve({ done: true, value: undefined });
        },
      }),
    };
  }

  /** Streams here stay open while the test acts; the idle bound is far past anything a test waits. */
  const TIMING = {
    serverStartMs: 200,
    serverStopMs: 200,
    streamIdleMs: 60_000,
    pollMs: 1,
    uploadAnswerMs: 260_000,
    downloadIdleMs: 30_000,
  };

  /** A session's requests, as `sent` shows them: each message finds the daemon (its health), then is posted. */
  const messaged = (bodies: readonly unknown[], port = 5555, credential = CREDENTIAL) =>
    bodies.flatMap((body) => [healthCheck(port, credential), postOf('/v1/conversations', body, port, credential)]);
  /** The body of a message `user` posts on main. */
  const said = (user: string, message: string) => ({ user, channel: 'main', message });

  async function session(
    argv: readonly string[],
    lines: AsyncIterable<string>,
    over: Partial<CliContext> = {},
    port = 5555,
  ) {
    const t = await context({ input: { lines, isTerminal: false }, timing: TIMING, ...over });
    await writeDaemonFile(t.home, port);
    // A session that names no to= is to everyone, said: these tests are not about the team's entry
    // (team-default-recipient R3), which would add the channel's agents' lookup to every message.
    const addressed = argv.some((a) => a.startsWith('to=')) ? argv : ['to=everyone', ...argv];
    const code = await runCli(['--interactive', ...addressed], t.ctx);
    return { code, out: t.io.out, err: t.io.err, home: t.home, ctx: t.ctx, pathsChecked: t.pathsChecked };
  }

  describe('arguments (R1, A1)', () => {
    it.each([
      [['--interactive', 'message=x'], '--interactive takes no message=: type each message after it starts'],
      [['--interactive', '--launch', 'recipe=r'], '--interactive cannot be combined with --launch'],
      [['--watch', '--interactive'], '--interactive cannot be combined with --watch'],
      [['--interactive', '--status'], '--interactive cannot be combined with --status'],
      [['--interactive', '--stop'], '--interactive cannot be combined with --stop'],
      [['--interactive', '--server'], '--interactive cannot be combined with --server'],
      [['--interactive', '--help'], '--interactive cannot be combined with --help'],
      [['--interactive', 'user=bob', 'user=eve'], 'user= given twice'],
      [['--interactive', 'to='], 'to= is empty'],
      [['--interactive', 'hello'], 'unrecognized argument: hello'],
    ])('%j is a usage error naming the conflict, reading and sending nothing', async (argv, problem) => {
      const f = new FakeFetch(() => {
        throw new Error('fetch not expected');
      });
      // NOT_INTERACTIVE's input fails the test if it is read.
      const { ctx, io, spawned } = await context({ fetch: f.fetch });
      expect(await runCli(argv, ctx)).toBe(EXIT.usage);
      expect(io.err).toEqual([`${problem}\n\n${USAGE}`]);
      expect([io.out, f.requests, spawned]).toEqual([[], [], []]);
    });

    it('parseInteractiveArgs reads the session, defaulting the channel', () => {
      expect(parseInteractiveArgs(['user=bob', 'recipe=hello-world', 'to=hewo-1', 'channel=lab'])).toEqual({
        user: 'bob',
        recipe: 'hello-world',
        to: 'hewo-1',
        channel: 'lab',
      });
      expect(parseInteractiveArgs([])).toEqual({ channel: 'main' });
    });

    it('sends recipe= with every message, so each may bring the agent online, and never launches one', async () => {
      const d = daemon();
      const s = await session(['user=bob', 'recipe=hello-world'], fromLines(['one', 'two']), { fetch: d.f.fetch });
      expect([s.code, s.out, s.err]).toEqual([EXIT.ok, ['echo: one\n', 'echo: two\n'], []]);
      // Each message finds the daemon and is posted with the recipe: no launch is asked for.
      expect(sent(d.f.requests)).toEqual([
        healthCheck(),
        postOf('/v1/conversations', { user: 'bob', channel: 'main', recipe: 'hello-world', message: 'one' }),
        healthCheck(),
        postOf('/v1/conversations', { user: 'bob', channel: 'main', recipe: 'hello-world', message: 'two' }),
      ]);
    });

    it('to= and channel= go with every message', async () => {
      const d = daemon();
      const s = await session(['user=bob', 'to=hewo-2', 'channel=lab'], fromLines(['one', 'two']), {
        fetch: d.f.fetch,
      });
      expect([s.code, s.out, s.err]).toEqual([EXIT.ok, ['echo: one\n', 'echo: two\n'], []]);
      expect(sent(d.f.requests)).toEqual(
        messaged([
          { user: 'bob', channel: 'lab', to: 'hewo-2', message: 'one' },
          { user: 'bob', channel: 'lab', to: 'hewo-2', message: 'two' },
        ]),
      );
    });

    // R16 (A15 (d), A2): without user=, the session speaks as the converted login name.
    it('without user= speaks as the login name, every message, reading loginName once', async () => {
      const d = daemon();
      let reads = 0;
      const s = await session([], fromLines(['one', 'two']), {
        fetch: d.f.fetch,
        loginName: () => {
          reads += 1;
          return 'olga';
        },
      });
      expect(s.code).toBe(EXIT.ok);
      expect(sent(d.f.requests)).toEqual(messaged([said('olga', 'one'), said('olga', 'two')]));
      expect([reads, s.out, s.err]).toEqual([1, ['echo: one\n', 'echo: two\n'], []]);
    });

    it('a login name the conversion changes is announced once, before the first prompt, with and without --verbose', async () => {
      for (const flags of [[], ['--verbose']]) {
        const d = daemon();
        const log: string[] = [];
        const lines = scripted(['one', 'two'], log);
        const t = await context({
          fetch: d.f.fetch,
          input: { lines, isTerminal: true },
          loginName: () => 'Olga',
          stderr: (text) => log.push(text),
        });
        await writeDaemonFile(t.home, 5555);
        expect(await runCli(['to=everyone', '--interactive', ...flags], t.ctx)).toBe(EXIT.ok);
        expect(sent(d.f.requests), flags.join(' ')).toEqual(messaged([said('olga', 'one'), said('olga', 'two')]));
        // The ID line first, once; then each prompt and read, with each message's progress only with --verbose.
        const posted = (text: string) =>
          flags.length === 0 ? [] : [`› olga → main: ${text}\n`, '› hewo-1: ok\n', '› output hewo-1 → olga:\n'];
        expect([log, t.io.out], flags.join(' ')).toEqual([
          [
            '› your login name "Olga" is sent as user ID "olga"\n',
            PROMPT,
            'read',
            ...posted('one'),
            PROMPT,
            'read',
            ...posted('two'),
            PROMPT,
            'read',
          ],
          ['echo: one\n', 'echo: two\n'],
        ]);
      }
    });

    // Review finding 5: pinned to the converted name, not a literal that happens to equal it.
    it('a session speaks as the converted login name on every message: John.Smith as john-smith', async () => {
      const d = daemon();
      const s = await session([], fromLines(['one', 'two']), { fetch: d.f.fetch, loginName: () => 'John.Smith' });
      expect(s.code).toBe(EXIT.ok);
      expect(sent(d.f.requests)).toEqual(messaged([said('john-smith', 'one'), said('john-smith', 'two')]));
      expect([s.out, s.err]).toEqual([
        ['echo: one\n', 'echo: two\n'],
        ['› your login name "John.Smith" is sent as user ID "john-smith"\n'],
      ]);
    });

    it('a first message that fails before it is posted leaves the next still as the login name', async () => {
      const d = daemon([ndjson([{ type: 'error', reason: 'unknown_recipe', detail: 'no recipe named "x"' }])]);
      const s = await session([], fromLines(['one', 'two']), { fetch: d.f.fetch });
      expect(sent(d.f.requests)).toEqual(messaged([said('olga', 'one'), said('olga', 'two')]));
      expect([s.code, s.out, s.err]).toEqual([
        EXIT.failed,
        ['echo: two\n'],
        ['✗ unknown_recipe: no recipe named "x"\n'],
      ]);
    });

    it('a login name that still breaks the rule ends the session before the prompt, reading and sending nothing', async () => {
      const f = new FakeFetch(() => {
        throw new Error('fetch not expected');
      });
      const { ctx, io, spawned } = await context({
        fetch: f.fetch,
        loginName: () => '_admin',
        input: { ...NOT_INTERACTIVE.input, isTerminal: true },
      });
      expect(await runCli(['--interactive', 'recipe=hello-world'], ctx)).toBe(EXIT.failed);
      expect(io.err).toEqual([
        '✗ your login name "_admin" converts to "-admin", which cannot be a user ID: a user ID is 1 to 32 characters: a lowercase letter, then lowercase letters, digits or hyphens; type user=<id> to choose one\n',
      ]);
      expect([io.out, f.requests, spawned]).toEqual([[], [], []]);
    });

    it('with user= the login name is never read', async () => {
      const d = daemon();
      const s = await session(['user=bob'], fromLines(['one']), {
        fetch: d.f.fetch,
        loginName: () => {
          throw new Error('loginName not expected');
        },
      });
      expect([s.code, sent(d.f.requests), s.out, s.err]).toEqual([
        EXIT.ok,
        messaged([said('bob', 'one')]),
        ['echo: one\n'],
        [],
      ]);
    });
  });

  describe('lines and the user (R2, R3, R8, A2)', () => {
    it('posts each non-blank line as typed, key=value and all, as one user', async () => {
      const d = daemon();
      const s = await session(['user=bob'], fromLines(['hello', '', '   \t', 'a key=v', '  padded  ']), {
        fetch: d.f.fetch,
      });
      expect(s.code).toBe(EXIT.ok);
      expect(sent(d.f.requests)).toEqual(
        messaged([said('bob', 'hello'), said('bob', 'a key=v'), said('bob', '  padded  ')]),
      );
      expect([s.out, s.err]).toEqual([['echo: hello\n', 'echo: a key=v\n', 'echo:   padded  \n'], []]);
    });

    it('names the user on each posted line only with --verbose', async () => {
      const quietDaemon = daemon();
      const quiet = await session(['user=bob'], fromLines(['hello', 'again']), { fetch: quietDaemon.f.fetch });
      expect([quiet.out, quiet.err]).toEqual([['echo: hello\n', 'echo: again\n'], []]);
      const verboseDaemon = daemon();
      const verbose = await session(['user=bob', '--verbose'], fromLines(['hello', 'again']), {
        fetch: verboseDaemon.f.fetch,
      });
      // Either way the same two messages, each finding the daemon first.
      const asked = messaged([said('bob', 'hello'), said('bob', 'again')]);
      expect([sent(quietDaemon.f.requests), sent(verboseDaemon.f.requests)]).toEqual([asked, asked]);
      expect([verbose.out, verbose.err]).toEqual([
        ['echo: hello\n', 'echo: again\n'],
        [
          '› bob → main: hello\n',
          '› hewo-1: ok\n',
          '› output hewo-1 → bob:\n',
          '› bob → main: again\n',
          '› hewo-1: ok\n',
          '› output hewo-1 → bob:\n',
        ],
      ]);
    });

    it('a message that fails before it is posted, or is refused, is reported; the session goes on as the same user and exits 1', async () => {
      const d = daemon([
        ndjson([{ type: 'error', reason: 'unknown_recipe', detail: 'no recipe named "x"' }]),
        json(400, { error: 'request body over 1048576 bytes' }),
      ]);
      // The 400 is the fake's scripted answer, so a short line takes the same path: the CLI applies no size rule of its
      // own (the unit-test review of licence-agreement step 3, round 2, R2-LAT-003: a 1.1 MB line cost ~100 ms).
      const s = await session(['user=bob'], fromLines(['first', 'too long', 'third']), { fetch: d.f.fetch });
      expect(s.code).toBe(EXIT.failed);
      expect(sent(d.f.requests)).toEqual(
        messaged([said('bob', 'first'), said('bob', 'too long'), said('bob', 'third')]),
      );
      expect(s.err).toEqual([
        '✗ unknown_recipe: no recipe named "x"\n',
        '✗ the daemon rejected the message: HTTP 400: {"error":"request body over 1048576 bytes"}\n',
      ]);
      expect(s.out).toEqual(['echo: third\n']);
    });

    it('readLines keeps a character split across two chunks whole, and drops each line ending', async () => {
      const bytes = Buffer.from('héllo wörld 👋\r\nsecond\nlast without newline');
      const input = new PassThrough();
      const d = daemon();
      const running = session(['user=bob'], readLines(input), { fetch: d.f.fetch });
      // é is 2 bytes at offset 1; 👋 is 4 bytes: split both.
      const wave = bytes.indexOf(Buffer.from('👋'));
      for (const [from, to] of [
        [0, 2],
        [2, wave + 2],
        [wave + 2, bytes.length],
      ] as const)
        input.write(bytes.subarray(from, to));
      input.end();
      const s = await running;
      expect([s.code, s.err]).toEqual([EXIT.ok, []]);
      expect(sent(d.f.requests)).toEqual(
        messaged([said('bob', 'héllo wörld 👋'), said('bob', 'second'), said('bob', 'last without newline')]),
      );
      expect(s.out).toEqual(['echo: héllo wörld 👋\n', 'echo: second\n', 'echo: last without newline\n']);
    });
  });

  // Review finding 3: the reader's bound on lines held unread, and its error path.
  describe('readLines', () => {
    it('pauses its input at 64 unread lines and resumes once the session has read them down to 32', async () => {
      const input = new PassThrough();
      const lines = readLines(input)[Symbol.asyncIterator]();
      // Each write is one chunk, handed to the reader before this test's own listener (added after the reader's) runs.
      const written = async (from: number, count: number) => {
        const handled = once(input, 'data');
        input.write(Array.from({ length: count }, (_, i) => `line ${String(from + i)}\n`).join(''));
        await handled;
      };
      await written(0, 63);
      // 63 lines held: still flowing.
      expect(input.isPaused(), 'with 63 lines held').toBe(false);
      await written(63, 1);
      expect(input.isPaused(), 'with 64 lines held').toBe(true);
      const read: string[] = [];
      for (let i = 0; i < 31; i += 1) {
        read.push((await lines.next()).value as string);
        // Paused while more than 32 lines are held.
        expect(input.isPaused(), `after ${String(i + 1)} reads`).toBe(true);
      }
      // The 32nd read leaves 32 held: it resumes.
      read.push((await lines.next()).value as string);
      expect(input.isPaused()).toBe(false);
      expect(read).toEqual(Array.from({ length: 32 }, (_, i) => `line ${String(i)}`));
      if (lines.return === undefined)
        throw new Error("lines.return is missing (received undefined); the caller's invariant does not hold");
      await lines.return();
      expect({ data: input.listenerCount('data'), paused: input.isPaused(), destroyed: input.destroyed }).toEqual({
        data: 0,
        paused: true,
        destroyed: false,
      });
    });

    // The round-1 code review of 2026-11-05 (R1-RELIABILITY-001, -002): a question closes its input whatever the answer,
    // the end of input too, so nothing is left listening on stdin once its command is done.
    it('return() after the end of input detaches from the input too, leaves it paused, and reads nothing more of what it held', async () => {
      const input = new PassThrough();
      const lines = readLines(input)[Symbol.asyncIterator]();
      input.end('one\ntwo\n');
      expect(await lines.next()).toEqual({ done: false, value: 'one' });
      expect(await lines.next()).toEqual({ done: false, value: 'two' });
      expect(await lines.next()).toEqual({ done: true, value: undefined });
      const held = readLines(Readable.from([Buffer.from('three\nfour\n')]))[Symbol.asyncIterator]();
      expect(await held.next()).toEqual({ done: false, value: 'three' });
      if (lines.return === undefined || held.return === undefined)
        throw new Error("readLines' return is missing (received undefined); CliInput's contract does not hold");
      await lines.return();
      await held.return();
      expect({
        listeners: ['data', 'end', 'error'].map((event) => input.listenerCount(event)),
        paused: input.isPaused(),
        next: await held.next(),
      }).toEqual({ listeners: [0, 0, 0], paused: true, next: { done: true, value: undefined } });
    });

    // The owner's run of `--cloud channels on` on the studio, 2026-12-01: the first question's read destroyed stdin, so
    // the second question (the account's Enter) read nothing, the event loop emptied, and Node ended the CLI with its
    // top-level await unsettled. A finished read releases the input (no listener, paused) and leaves it readable.
    it.each([
      ['both typed before the first question', true],
      ['the second typed after the first is read', false],
    ])('two readAnswer calls in a row each read their answer, %s, and leave the input released', async (_, early) => {
      const input = new PassThrough();
      const lines = readLines(input);
      const signal = new AbortController().signal;
      input.write(early ? 'agree\nyes\n' : 'agree\n');
      const first = await readAnswer({ lines, isTerminal: true }, signal);
      const between = { data: input.listenerCount('data'), paused: input.isPaused(), destroyed: input.destroyed };
      if (!early) input.write('yes\n');
      const second = await readAnswer({ lines, isTerminal: true }, signal);
      expect({
        answers: [first, second],
        between,
        after: {
          listeners: ['data', 'end', 'error'].map((event) => input.listenerCount(event)),
          paused: input.isPaused(),
          destroyed: input.destroyed,
        },
      }).toEqual({
        answers: ['agree', 'yes'],
        between: { data: 0, paused: true, destroyed: false },
        after: { listeners: [0, 0, 0], paused: true, destroyed: false },
      });
    });

    it('a question after the input ended at the one before reads the end at once, never waiting', async () => {
      const input = new PassThrough();
      const lines = readLines(input);
      const signal = new AbortController().signal;
      input.end('agree\n');
      const first = await readAnswer({ lines, isTerminal: true }, signal);
      const second = await readAnswer({ lines, isTerminal: true }, signal);
      const third = await readAnswer({ lines, isTerminal: true }, signal);
      expect([first, second, third]).toEqual(['agree', undefined, undefined]);
    });

    it('a reader after one that left 64 lines held reads them on, the input paused until it has read down to 32', async () => {
      const input = new PassThrough();
      const lines = readLines(input);
      const signal = new AbortController().signal;
      const handled = once(input, 'data');
      const first = readAnswer({ lines, isTerminal: true }, signal);
      input.write(Array.from({ length: 65 }, (_, i) => `line ${String(i)}\n`).join(''));
      await handled;
      expect(await first).toBe('line 0');
      const reader = lines[Symbol.asyncIterator]();
      // 64 held: the new reader leaves the input paused.
      const paused = [input.isPaused()];
      const read: unknown[] = [];
      for (let i = 0; i < 32; i += 1) read.push((await reader.next()).value);
      paused.push(input.isPaused());
      await reader.return?.();
      expect({ read, paused }).toEqual({
        read: Array.from({ length: 32 }, (_, i) => `line ${String(i + 1)}`),
        paused: [true, false],
      });
    });

    it('a second reader while the first is still reading is refused, naming the input', () => {
      const lines = readLines(new PassThrough());
      lines[Symbol.asyncIterator]();
      expect(() => lines[Symbol.asyncIterator]()).toThrow(
        'standard input already has a reader; a second would split its lines between them',
      );
    });

    it("rejects a pending read with the input's error", async () => {
      const input = new PassThrough();
      const lines = readLines(input)[Symbol.asyncIterator]();
      const pending = lines.next();
      const failure = new Error('read EIO');
      input.destroy(failure);
      // The input's own error, not a copy or a wrapper of it.
      await expect(pending).rejects.toBe(failure);
    });

    // Review finding 5: the input failing is an expected external failure, reported, not a stack.
    it('a session whose input fails reports it and exits 1', async () => {
      const input = new PassThrough();
      const d = daemon();
      const running = session(['user=bob'], readLines(input), { fetch: d.f.fetch });
      input.write('hello\n');
      await d.posts(1);
      await new Promise((resolve) => setImmediate(resolve));
      input.destroy(new Error('read EIO'));
      const s = await running;
      expect(s.code).toBe(EXIT.failed);
      expect(s.out).toEqual(['echo: hello\n']);
      expect(s.err).toEqual(['✗ reading your input failed: read EIO\n']);
    });
  });

  describe('one message at a time, each finding the daemon (R4, R11, A3)', () => {
    it('prints the replies in order, and posts a line typed early only after the message before it settles', async () => {
      const first = held();
      const order: string[] = [];
      const d = daemon([
        (init) =>
          first.response(init, [{ type: 'posted', message: msg({ user: 'bob', from: 'bob' }), working: ['hewo-1'] }]),
        'two',
      ]);
      const input = new PassThrough();
      const wrapped = new FakeFetch((url, init) => {
        if (url.endsWith('/v1/conversations'))
          order.push(`post ${(JSON.parse(present(init, 'init').body as string) as ConversationRequest).message}`);
        return d.f.fetch(url, init);
      });
      const running = session(['user=bob'], readLines(input), { fetch: wrapped.fetch });
      input.write('one\ntwo\n');
      await d.posts(1);
      // Both lines are typed; the second waits while the first is worked on.
      await new Promise((resolve) => setImmediate(resolve));
      expect(d.posted).toHaveLength(1);
      order.push('first settles');
      first.push([
        {
          type: 'message',
          message: msg({ id: 'm3', user: 'bob', from: 'hewo-1', to: 'bob', kind: 'output', text: 'one' }),
          working: [],
        },
      ]);
      first.end();
      await d.posts(2);
      input.end();
      const s = await running;
      expect(s.code).toBe(EXIT.ok);
      expect(order).toEqual(['post one', 'first settles', 'post two']);
      expect([s.out, s.err]).toEqual([['one\n', 'two\n'], []]);
      expect(sent(d.f.requests)).toEqual(messaged([said('bob', 'one'), said('bob', 'two')]));
    });

    it('reads daemon.json for every message: a restarted daemon on a new port with a new credential is used', async () => {
      const d = daemon();
      let home = '';
      const lines = scripted([
        'one',
        async () => writeDaemonFile(home, 6000, { pid: 333, port: 6000, credential: 'second-credential' }),
        'two',
      ]);
      const t = await context({ fetch: d.f.fetch, input: { lines, isTerminal: false }, timing: TIMING });
      home = t.home;
      await writeDaemonFile(home, 5555);
      expect(await runCli(['to=everyone', '--interactive', 'user=bob'], t.ctx)).toBe(EXIT.ok);
      expect(sent(d.f.requests)).toEqual([
        ...messaged([said('bob', 'one')]),
        ...messaged([said('bob', 'two')], 6000, 'second-credential'),
      ]);
      expect([t.io.out, t.io.err]).toEqual([['echo: one\n', 'echo: two\n'], []]);
    });

    it('warns about a daemon of another build once per build in a session, and again for a third build', async () => {
      const d = daemon([], { 5555: 'old-build-a', 6000: 'old-build-b' });
      let home = '';
      const lines = scripted(['one', 'two', async () => writeDaemonFile(home, 6000), 'three']);
      const t = await context({ fetch: d.f.fetch, input: { lines, isTerminal: false }, timing: TIMING });
      home = t.home;
      await writeDaemonFile(home, 5555);
      expect(await runCli(['to=everyone', '--interactive', 'user=bob'], t.ctx)).toBe(EXIT.ok);
      // The health's pid and start time, the build it reports, and this asha's, in each.
      const warning = (build: string) =>
        `⚠ the running daemon (pid 222, started 2026-09-27T01:47:24.000Z) runs a different build (${build}) than this asha (cli-build-01), and so do its agents. Run asha --stop to use this build.\n`;
      expect(t.io.err).toEqual([warning('old-build-a'), warning('old-build-b')]);
      expect(sent(d.f.requests)).toEqual([
        ...messaged([said('bob', 'one'), said('bob', 'two')]),
        ...messaged([said('bob', 'three')], 6000),
      ]);
      expect(t.io.out).toEqual(['echo: one\n', 'echo: two\n', 'echo: three\n']);
    });

    // docs/cli/index.md, finding the daemon, items 3 and 4: a stale file's note is said once in a session, as in a
    // command (notedStalePorts; cleanup review round 2, R2-SEM-056).
    it.each([
      [
        'its port answers 401 and its pid is dead',
        () => json(401, { error: 'invalid control credential' }),
        '(daemon file names pid 222, which is not running; port 5555 now belongs to another server)\n',
        // Each message's three looks at the file check its pid, and its poll checks the spawned one: four a message.
        times(8, 222),
      ],
      [
        'its port does not answer',
        () => {
          throw new TypeError('connect ECONNREFUSED');
        },
        '(daemon file names port 5555, which did not answer: connect ECONNREFUSED)\n',
        // Only each message's poll checks a pid, the spawned one.
        times(2, 222),
      ],
    ])(
      'notes a stale daemon file once in a session, though each of its messages finds it three times: %s',
      async (_, answer, note, checked) => {
        const f = new FakeFetch(answer);
        const alive = livesFor(0);
        const lines = fromLines(['one', 'two']);
        const t = await context({
          fetch: f.fetch,
          isAlive: alive.isAlive,
          input: { lines, isTerminal: false },
          timing: TIMING,
        });
        await writeDaemonFile(t.home, 5555);
        expect(await runCli(['to=everyone', '--interactive', 'user=bob'], t.ctx)).toBe(EXIT.failed);
        // The file is never rewritten (the stub's daemon never runs): each message starts a daemon that exits.
        const exited = `✗ the daemon exited during startup; see ${join(t.home, 'logs', 'server.log')}\n`;
        expect([t.io.out, t.io.err, lines.record]).toEqual([[], [note, exited, exited], { reads: 3, returned: true }]);
        expect([t.spawned, t.clock.slept, alive.checked, sent(f.requests)]).toEqual([
          times(2, autoStarted(t.home)),
          [1, 1],
          checked,
          times(6, healthCheck()),
        ]);
      },
    );
  });

  describe('commands and the end of a session (R5, A4, A10)', () => {
    it('/quit ends the session with 0, sending nothing', async () => {
      const d = daemon();
      const s = await session(['user=bob'], fromLines(['/quit']), { fetch: d.f.fetch });
      expect([s.code, d.posted, s.out, s.err]).toEqual([EXIT.ok, [], [], []]);
    });

    it('lines after /quit are neither read nor posted', async () => {
      const d = daemon();
      const lines = fromLines(['a', '/quit', 'b']);
      const s = await session(['user=bob'], lines, { fetch: d.f.fetch });
      expect([s.code, s.out, s.err]).toEqual([EXIT.ok, ['echo: a\n'], []]);
      expect(sent(d.f.requests)).toEqual(messaged([said('bob', 'a')]));
      expect(lines.record).toEqual({ reads: 2, returned: true });
    });

    it('the end of input ends the session once every queued line was posted and settled, in order', async () => {
      const first = held();
      const d = daemon([
        (init) =>
          first.response(init, [{ type: 'posted', message: msg({ user: 'bob', from: 'bob' }), working: ['hewo-1'] }]),
      ]);
      const input = new PassThrough();
      const running = session(['user=bob'], readLines(input), { fetch: d.f.fetch });
      input.end('one\ntwo\nthree\n');
      await d.posts(1);
      first.push([
        {
          type: 'message',
          message: msg({ id: 'm3', user: 'bob', from: 'hewo-1', to: 'bob', kind: 'output', text: 'one' }),
          working: [],
        },
      ]);
      first.end();
      const s = await running;
      expect(s.code).toBe(EXIT.ok);
      expect(sent(d.f.requests)).toEqual(messaged([said('bob', 'one'), said('bob', 'two'), said('bob', 'three')]));
      expect([s.out, s.err]).toEqual([['one\n', 'echo: two\n', 'echo: three\n'], []]);
    });

    it.each([
      [['/help'], 'unknown command /help; type /quit to leave\n', '/help'],
      [['/watch'], 'unknown command /watch; type /quit to leave\n', '/watch'],
      [['/quit now'], 'unknown command /quit; type /quit to leave\n', '/quit'],
      [['  /Nosuchword  '], 'unknown command /Nosuchword; type /quit to leave\n', '/Nosuchword'],
    ])('%j is an unknown command: printed, not posted, and the session exits 1', async (lines, line, word) => {
      const d = daemon();
      // context()'s file system holds no path a command word names: the word is looked up, and is a command.
      const s = await session(['user=bob'], fromLines(lines), { fetch: d.f.fetch });
      expect([s.code, d.posted, s.out, s.err, s.pathsChecked]).toEqual([EXIT.failed, [], [], [line], [word]]);
    });

    it('pathExists, what a command word is checked against: lstat finds a folder, a file and a dangling link; ENOENT is false; any other failure throws', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'asha-path-'));
      await writeFile(join(dir, 'file'), '');
      await symlink(join(dir, 'gone'), join(dir, 'link'));
      expect(
        await Promise.all(
          [dir, join(dir, 'file'), join(dir, 'link'), join(dir, 'gone')].map((path) => pathExists(path)),
        ),
      ).toEqual([true, true, true, false]);
      const below = join(dir, 'file', 'below');
      const failure = (await pathExists(below).then(
        () => undefined,
        (error: unknown) => error,
      )) as NodeJS.ErrnoException;
      expect([failure instanceof Error, failure.code, failure.syscall, failure.path]).toEqual([
        true,
        'ENOTDIR',
        'lstat',
        below,
      ]);
    });

    it('a failed message followed by /quit exits 1', async () => {
      const d = daemon([ndjson([{ type: 'error', reason: 'unknown_handle', detail: 'no agent "x"' }])]);
      const s = await session(['user=bob'], fromLines(['hi', '/quit']), { fetch: d.f.fetch });
      expect([s.code, sent(d.f.requests), s.out, s.err]).toEqual([
        EXIT.failed,
        messaged([said('bob', 'hi')]),
        [],
        ['✗ unknown_handle: no agent "x"\n'],
      ]);
    });

    it('a line that starts with an existing path is a message; /nosuchword is a command', async () => {
      const d = daemon();
      // The file system both rules ask, faked: /tmp and /Users exist, as folders, nothing else does — the command-word
      // check through pathExists, the line-attachment rule through stat (R2-REL-002), so no word is looked up on the
      // machine running the test.
      const folder = await stat(await mkdtemp(join(tmpdir(), 'asha-cli-folder-')));
      const statted: string[] = [];
      statFake.current = (path) => {
        statted.push(path);
        if (path === '/tmp' || path === '/Users') return Promise.resolve(folder);
        return Promise.reject(
          Object.assign(new Error(`ENOENT: no such file or directory, stat '${path}'`), { code: 'ENOENT' }),
        );
      };
      const checked: string[] = [];
      const s = await session(
        ['user=bob'],
        fromLines(['/tmp', '/Users', '/Users/me/report.pdf please', '/nosuchword']),
        {
          fetch: d.f.fetch,
          pathExists: (path) => {
            checked.push(path);
            return Promise.resolve(path === '/tmp' || path === '/Users');
          },
        },
      );
      expect(sent(d.f.requests)).toEqual(
        messaged([said('bob', '/tmp'), said('bob', '/Users'), said('bob', '/Users/me/report.pdf please')]),
      );
      expect(s.err).toEqual(['unknown command /nosuchword; type /quit to leave\n']);
      expect(s.out).toEqual(['echo: /tmp\n', 'echo: /Users\n', 'echo: /Users/me/report.pdf please\n']);
      expect(s.code).toBe(EXIT.failed);
      // Only a command-shaped first word is looked up; `/Users/me/report.pdf` is a path by its shape alone.
      expect(checked).toEqual(['/tmp', '/Users', '/nosuchword']);
      // Each word naming a path, asked of the fake alone: the two folders stay text, the missing file names nothing.
      expect(statted).toEqual(['/tmp', '/Users', '/Users/me/report.pdf']);
    });
  });

  describe('the prompt and Ctrl-C (R6, R7, A5)', () => {
    it('shows "asha> " on stderr before each line is read from a terminal', async () => {
      const log: string[] = [];
      const lines = scripted(['one', '/quit'], log);
      const d = daemon();
      const t = await context({
        fetch: d.f.fetch,
        input: { lines, isTerminal: true },
        stderr: (text) => log.push(text),
      });
      await writeDaemonFile(t.home, 5555);
      expect(await runCli(['to=everyone', '--interactive', 'user=bob'], t.ctx)).toBe(EXIT.ok);
      expect(log).toEqual([PROMPT, 'read', PROMPT, 'read']);
      expect([t.io.out, sent(d.f.requests)]).toEqual([['echo: one\n'], messaged([said('bob', 'one')])]);
    });

    it('shows no prompt when input is piped', async () => {
      const d = daemon();
      const s = await session(['user=bob'], fromLines(['one', 'two']), { fetch: d.f.fetch });
      expect([s.code, s.out, s.err]).toEqual([EXIT.ok, ['echo: one\n', 'echo: two\n'], []]);
      expect(sent(d.f.requests)).toEqual(messaged([said('bob', 'one'), said('bob', 'two')]));
    });

    it('Ctrl-C while a message is in flight exits 130 at once, hangs up its request, and posts nothing queued', async () => {
      const inflight = held();
      let interrupt!: () => void;
      const d = daemon([
        (init) => {
          setImmediate(() => {
            interrupt();
          });
          return inflight.response(init, [
            { type: 'posted', message: msg({ user: 'bob', from: 'bob' }), working: ['hewo-1'] },
          ]);
        },
      ]);
      const lines = fromLines(['a', 'b']);
      const s = await session(['user=bob'], lines, {
        fetch: d.f.fetch,
        interrupt: () => new Promise<void>((resolve) => (interrupt = resolve)),
      });
      expect(s.code).toBe(EXIT.interrupted);
      expect(inflight.signal()?.aborted).toBe(true);
      expect(sent(d.f.requests)).toEqual(messaged([said('bob', 'a')]));
      expect(lines.record).toEqual({ reads: 1, returned: true });
      expect([s.out, s.err]).toEqual([[], []]);
    });

    it('Ctrl-C at the prompt exits 130 and closes the input', async () => {
      const input = new PassThrough();
      let interrupt: (() => void) | undefined;
      const listening = Promise.withResolvers<undefined>();
      const running = session(['user=bob'], readLines(input), {
        fetch: daemon().f.fetch,
        interrupt: () =>
          new Promise<void>((resolve) => {
            interrupt = resolve;
            listening.resolve(undefined);
          }),
      });
      await listening.promise;
      await new Promise((resolve) => setImmediate(resolve));
      present(interrupt, 'interrupt')();
      const s = await running;
      expect([s.code, s.out, s.err]).toEqual([EXIT.interrupted, [], []]);
      expect({ data: input.listenerCount('data'), paused: input.isPaused(), destroyed: input.destroyed }).toEqual({
        data: 0,
        paused: true,
        destroyed: false,
      });
    });

    // Review finding 13: the terminal shows `asha> ^C`; what follows starts on a line of its own.
    it('Ctrl-C at a terminal prompt ends the prompt line', async () => {
      const input = new PassThrough();
      let interrupt!: () => void;
      const t = await context({
        fetch: daemon().f.fetch,
        input: { lines: readLines(input), isTerminal: true },
        interrupt: () => new Promise<void>((resolve) => (interrupt = resolve)),
      });
      await writeDaemonFile(t.home, 5555);
      const running = runCli(['to=everyone', '--interactive', 'user=bob'], t.ctx);
      await t.io.written(() => t.io.err.length === 1);
      interrupt();
      expect(await running).toBe(EXIT.interrupted);
      expect(t.io.err).toEqual([PROMPT, '\n']);
    });

    // Completion review, finding 4: /watch on waits for the daemon to watch the channel; Ctrl-C must end that wait.
    it('Ctrl-C while /watch on waits for the channel exits 130 at once and hangs up the view', async () => {
      const channel = held();
      let interrupt!: () => void;
      const f = new FakeFetch((url, init) => {
        if (url.endsWith('/v1/health')) return json(200, health);
        // The daemon never says it watches the channel; Ctrl-C arrives while the session waits for it.
        setImmediate(() => {
          interrupt();
        });
        return channel.response(init);
      });
      const lines = fromLines(['/watch on', 'never sent']);
      const s = await session(['user=bob'], lines, {
        fetch: f.fetch,
        interrupt: () => new Promise<void>((resolve) => (interrupt = resolve)),
      });
      expect(s.code).toBe(EXIT.interrupted);
      expect(channel.signal()?.aborted).toBe(true);
      expect(lines.record).toEqual({ reads: 1, returned: true });
      // The view was asked for, and nothing was posted; only the command's own line was printed.
      expect([s.out, s.err, sent(f.requests)]).toEqual([
        [],
        ['watching the channel\n'],
        [healthCheck(), channelWatch()],
      ]);
    });

    it('Ctrl-C while the daemon is being started stops waiting for it at once', async () => {
      let interrupt!: () => void;
      const f = new FakeFetch(() => {
        throw new TypeError('connect ECONNREFUSED');
      });
      const t = await context({
        fetch: f.fetch,
        input: { lines: fromLines(['a']), isTerminal: false },
        interrupt: () => new Promise<void>((resolve) => (interrupt = resolve)),
        // The daemon never answers; the first poll is where Ctrl-C arrives.
        sleep: (ms) => {
          interrupt();
          return t.clock.sleep(ms);
        },
        timing: {
          serverStartMs: 60_000,
          serverStopMs: 200,
          streamIdleMs: 200,
          pollMs: 1,
          uploadAnswerMs: 260_000,
          downloadIdleMs: 30_000,
        },
      });
      expect(await runCli(['to=everyone', '--interactive', 'user=bob'], t.ctx)).toBe(EXIT.interrupted);
      // One daemon spawned, with the auto-start's environment (idle-shutdown R3).
      expect(t.spawned).toEqual([{ home: t.home, env: { ASHA_HOME: t.home } }]);
      expect([t.io.out, t.io.err]).toEqual([[], []]);
    });
  });

  describe('/watch on and /watch off (R9, A7)', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('switches between the replies and the whole channel, and survives a cut channel stream', async () => {
      const channels: ReturnType<typeof held>[] = [];
      const say = (text: string, body: ConversationRequest): Response =>
        ndjson([
          {
            type: 'posted',
            message: msg({ user: 'bob', from: 'bob', text: body.message, to: 'hewo-1' }),
            working: ['hewo-1'],
          },
          {
            type: 'message',
            message: msg({ id: 'm2', user: 'bob', from: 'hewo-1', to: 'hewo-2', kind: 'internal', text: 'Say: hi' }),
            working: ['hewo-2'],
          },
          {
            type: 'message',
            message: msg({ id: 'm3', user: 'bob', from: 'hewo-2', to: 'bob', kind: 'output', text }),
            working: [],
          },
        ]);
      const at = '2026-09-28T10:00:00.000Z';
      const watched = {
        input: msg({
          id: 'w1',
          conversation: 'c0000001aaaa',
          user: 'bob',
          from: 'bob',
          to: 'hewo-1',
          text: 'Please ask hewo-2 to say hi',
          at,
        }),
        internal: msg({
          id: 'w2',
          conversation: 'c0000001aaaa',
          user: 'bob',
          from: 'hewo-1',
          to: 'hewo-2',
          kind: 'internal',
          text: 'Say: hi',
          at,
        }),
        reply: msg({
          id: 'w3',
          conversation: 'c0000001aaaa',
          user: 'bob',
          from: 'hewo-2',
          to: 'bob',
          kind: 'output',
          text: 'hi',
          at,
        }),
        other: msg({ id: 'w4', conversation: 'c0000002bbbb', user: 'carol', from: 'carol', text: 'anyone there?', at }),
      };
      let conversations = 0;
      const secondView = Promise.withResolvers<undefined>();
      const f = new FakeFetch((url, init) => {
        if (url.endsWith('/v1/health')) return json(200, health);
        if (url.includes('/v1/channel')) {
          const channel = held();
          channels.push(channel);
          if (channels.length === 2) secondView.resolve(undefined);
          return channel.response(init, [{ type: 'watching', channel: 'main', agents: ['hewo-1', 'hewo-2'] }]);
        }
        conversations += 1;
        const body = JSON.parse(present(init, 'init').body as string) as ConversationRequest;
        // The second message is sent with the channel view on: the channel carries it too.
        if (conversations === 2)
          present(channels[0], 'channels[0]').push(
            [watched.input, watched.internal, watched.reply].map((message) => ({ type: 'message', message })),
          );
        return say('hi', body);
      });
      let out: string[] = [];
      let err: string[] = [];
      const printed = (line: string) => out.includes(line);
      const lines = scripted([
        'Please ask hewo-2 to say hi',
        '/watch on',
        'Please ask hewo-2 to say hi',
        async () => {
          // The reply on the channel view.
          await t.io.written(() => printed('10:00:00Z [c0000001] output hewo-2 → bob: hi\n'));
          // Another user speaks while the prompt waits.
          present(channels[0], 'channels[0]').push([{ type: 'message', message: watched.other }]);
          await t.io.written(() => printed('10:00:00Z [c0000002] input carol → all agents: anyone there?\n'));
        },
        '/watch on',
        '/watch off',
        '/watch off',
        'Please ask hewo-2 to say hi',
        '/watch sideways',
        '/watch on',
        async () => {
          await secondView.promise;
          present(channels[1], 'channels[1]').cut();
          // The cut reported.
          await t.io.written(() => err.some((line) => line.startsWith('✗')));
        },
        'Please ask hewo-2 to say hi',
      ]);
      const t = await context({ fetch: f.fetch, input: { lines, isTerminal: false }, timing: TIMING });
      out = t.io.out;
      err = t.io.err;
      await writeDaemonFile(t.home, 5555);

      expect(await runCli(['to=everyone', '--interactive', 'user=bob'], t.ctx)).toBe(EXIT.failed);

      expect(out).toEqual([
        'hi\n',
        '10:00:00Z [c0000001] input bob → hewo-1: Please ask hewo-2 to say hi\n',
        '10:00:00Z [c0000001] internal hewo-1 → hewo-2: Say: hi\n',
        '» reply from hewo-2:\n',
        '10:00:00Z [c0000001] output hewo-2 → bob: hi\n',
        '10:00:00Z [c0000002] input carol → all agents: anyone there?\n',
        'hi\n',
        'hi\n',
      ]);
      expect(err).toEqual([
        'watching the channel\n',
        'watching the channel\n',
        'replies only\n',
        'replies only\n',
        'unknown command /watch; type /quit to leave\n',
        'watching the channel\n',
        '✗ the daemon closed the channel stream (other side closed)\n',
      ]);
      // Each message, and each /watch on that opened a view, found the daemon first: the four messages were posted,
      // as typed, and two views opened (a second /watch on while one is on opens none).
      const message = postOf('/v1/conversations', {
        user: 'bob',
        channel: 'main',
        message: 'Please ask hewo-2 to say hi',
      });
      expect(sent(f.requests)).toEqual([
        healthCheck(),
        message,
        healthCheck(),
        channelWatch(),
        healthCheck(),
        message,
        healthCheck(),
        message,
        healthCheck(),
        channelWatch(),
        healthCheck(),
        message,
      ]);
      // The first channel stream was hung up by /watch off; the second, cut by the daemon, needed no hanging up.
      expect(channels.map((c) => c.signal()?.aborted)).toEqual([true, false]);
    });

    // Else a message right after /watch on could reach the channel before the view is subscribed, and its reply,
    // which the conversation then does not print, would be printed nowhere.
    it('/watch on returns only once the daemon says the channel is watched', async () => {
      const order: string[] = [];
      let channel!: ReturnType<typeof held>;
      const f = new FakeFetch((url, init) => {
        if (url.endsWith('/v1/health')) return json(200, health);
        if (url.includes('/v1/channel')) {
          channel = held();
          const response = channel.response(init);
          // The daemon is slow to say so: a thousand turns of the event loop, or until a message arrives first.
          void (async () => {
            for (let i = 0; i < 1_000 && !order.includes('message posted'); i += 1)
              await new Promise((resolve) => setImmediate(resolve));
            order.push('channel watched');
            channel.push([{ type: 'watching', channel: 'main', agents: [] }]);
          })();
          return response;
        }
        order.push('message posted');
        // As the daemon does, the channel carries the reply too.
        channel.push([
          { type: 'message', message: msg({ id: 'w1', from: 'hewo-1', to: 'bob', kind: 'output', text: 'hi' }) },
        ]);
        return answered(JSON.parse(present(init, 'init').body as string) as ConversationRequest, 'hi');
      });
      const s = await session(['user=bob'], fromLines(['/watch on', 'hello']), { fetch: f.fetch });
      expect(s.code).toBe(EXIT.ok);
      expect(order).toEqual(['channel watched', 'message posted']);
      // The reply printed once, by the view.
      expect([s.out, s.err]).toEqual([
        ['» reply from hewo-1:\n', '00:00:00Z [m1] output hewo-1 → bob: hi\n'],
        ['watching the channel\n'],
      ]);
      // The view's stream opened, then the message posted, each finding the daemon first.
      expect(sent(f.requests)).toEqual([healthCheck(), channelWatch(), ...messaged([said('bob', 'hello')])]);
    });

    // The two streams are separate connections: the conversation can settle before the channel view has printed
    // its reply, and at the end of input the session would otherwise leave with the reply printed nowhere.
    it('with the view on, a message is done only once the view has printed its replies', async () => {
      const channel = held();
      const reply = msg({
        id: 'w3',
        conversation: 'c0000001aaaa',
        user: 'bob',
        from: 'hewo-1',
        to: 'bob',
        kind: 'output',
        text: 'late hi',
        at: '2026-09-28T10:00:00.000Z',
      });
      const d = daemon(
        [
          () => {
            void (async () => {
              for (let i = 0; i < 1_000; i += 1) await new Promise((resolve) => setImmediate(resolve));
              channel.push([{ type: 'message', message: reply }]);
            })();
            return answered({ user: 'bob', channel: 'main', message: 'hello' }, 'late hi');
          },
        ],
        {},
        (init) => channel.response(init, [{ type: 'watching', channel: 'main', agents: ['hewo-1'] }]),
      );
      const s = await session(['user=bob'], fromLines(['/watch on', 'hello']), { fetch: d.f.fetch });
      expect(s.code).toBe(EXIT.ok);
      expect(s.out).toEqual(['» reply from hewo-1:\n', '10:00:00Z [c0000001] output hewo-1 → bob: late hi\n']);
      expect(s.err).toEqual(['watching the channel\n']);
      expect(sent(d.f.requests)).toEqual([healthCheck(), channelWatch(), ...messaged([said('bob', 'hello')])]);
    });

    // Review finding 1: a healthy view (heartbeats) that never carries the reply must not hold the session forever.
    it('a reply the view never shows is printed from the conversation after the stream-silence bound, with a warning', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const channel = held();
      const d = daemon([], {}, (init) =>
        channel.response(init, [{ type: 'watching', channel: 'main', agents: ['hewo-1'] }]),
      );
      const t = await context({
        fetch: d.f.fetch,
        input: { lines: fromLines(['/watch on', 'hello']), isTerminal: false },
        timing: { ...TIMING, streamIdleMs: 100 },
      });
      await writeDaemonFile(t.home, 5555);
      let code: number | undefined;
      const run = runCli(['to=everyone', '--interactive', 'user=bob'], t.ctx).then((exit) => (code = exit));
      // The message is posted; from here to the view's wait for its reply the session runs on promises alone, so the
      // view's silence bound and the wait's both start at this moment of the fake clock.
      await d.posts(1);
      await vi.advanceTimersByTimeAsync(50);
      // A healthy view: its heartbeat puts its own silence bound back to 150, past the wait's 100.
      channel.push([{ type: 'heartbeat' }]);
      await vi.advanceTimersByTimeAsync(49);
      expect([code, t.io.out, t.io.err]).toEqual([undefined, [], ['watching the channel\n']]);
      await vi.advanceTimersByTimeAsync(1);
      await run;
      expect(code).toBe(EXIT.ok);
      expect(t.io.out).toEqual(['echo: hello\n']);
      expect(t.io.err).toEqual([
        'watching the channel\n',
        '⚠ the channel view did not show this reply within 100 ms; printed from the conversation:\n',
      ]);
    });

    // Review finding 2: a view cut while a message is in flight must not lose that message's reply.
    it('a view cut while a message is in flight: its reply is printed from the conversation, and the cut is a failure', async () => {
      const channel = held();
      const d = daemon(
        [
          () => {
            channel.cut();
            return answered({ user: 'bob', channel: 'main', message: 'hello' }, 'the reply');
          },
        ],
        {},
        (init) => channel.response(init, [{ type: 'watching', channel: 'main', agents: ['hewo-1'] }]),
      );
      const s = await session(['user=bob'], fromLines(['/watch on', 'hello']), { fetch: d.f.fetch });
      expect(s.code).toBe(EXIT.failed);
      expect(s.out).toEqual(['the reply\n']);
      expect(s.err).toEqual(['watching the channel\n', '✗ the daemon closed the channel stream (other side closed)\n']);
      expect(sent(d.f.requests)).toEqual([healthCheck(), channelWatch(), ...messaged([said('bob', 'hello')])]);
    });

    // Review finding 10: replies to this user from elsewhere must not satisfy a later message's wait.
    it("a reply to the same user from another conversation, shown earlier, does not stand in for this message's reply", async () => {
      const channel = held();
      const at = '2026-09-28T10:00:00.000Z';
      const early = msg({
        id: 'x1',
        conversation: 'c0000009zzzz',
        from: 'hewo-1',
        to: 'bob',
        kind: 'output',
        text: 'echo: hello',
        at,
      });
      const late = msg({
        id: 'x2',
        conversation: 'c0000001aaaa',
        from: 'hewo-1',
        to: 'bob',
        kind: 'output',
        text: 'echo: hello',
        at,
      });
      let out: string[] = [];
      const d = daemon(
        [
          () => {
            void (async () => {
              for (let i = 0; i < 1_000; i += 1) await new Promise((resolve) => setImmediate(resolve));
              channel.push([{ type: 'message', message: late }]);
            })();
            return answered({ user: 'bob', channel: 'main', message: 'hello' }, 'echo: hello');
          },
        ],
        {},
        (init) => channel.response(init, [{ type: 'watching', channel: 'main', agents: ['hewo-1'] }]),
      );
      const lines = scripted([
        '/watch on',
        async () => {
          channel.push([{ type: 'message', message: early }]);
          // The earlier reply shown.
          await t.io.written(() => out.length === 2);
        },
        'hello',
      ]);
      const t = await context({ fetch: d.f.fetch, input: { lines, isTerminal: false }, timing: TIMING });
      out = t.io.out;
      await writeDaemonFile(t.home, 5555);
      expect(await runCli(['to=everyone', '--interactive', 'user=bob'], t.ctx)).toBe(EXIT.ok);
      // The session waited for this message's own copy: both are printed, the later one last, and nothing from the
      // conversation, whose reply the view showed.
      expect([out, t.io.err]).toEqual([
        [
          '» reply from hewo-1:\n',
          '10:00:00Z [c0000009] output hewo-1 → bob: echo: hello\n',
          '» reply from hewo-1:\n',
          '10:00:00Z [c0000001] output hewo-1 → bob: echo: hello\n',
        ],
        ['watching the channel\n'],
      ]);
      expect(sent(d.f.requests)).toEqual([healthCheck(), channelWatch(), ...messaged([said('bob', 'hello')])]);
    });

    it('a channel stream cut with nothing else wrong still fails the session, and does not reconnect', async () => {
      const channel = held();
      const d = daemon([], {}, (init) => channel.response(init, [{ type: 'watching', channel: 'main', agents: [] }]));
      let err: string[] = [];
      const lines = scripted([
        '/watch on',
        async () => {
          await channel.opened;
          channel.cut();
          // The cut reported.
          await t.io.written(() => err.length === 2);
        },
        'hi',
      ]);
      const t = await context({ fetch: d.f.fetch, input: { lines, isTerminal: false }, timing: TIMING });
      err = t.io.err;
      await writeDaemonFile(t.home, 5555);
      expect(await runCli(['to=everyone', '--interactive', 'user=bob'], t.ctx)).toBe(EXIT.failed);
      expect(err).toEqual(['watching the channel\n', '✗ the daemon closed the channel stream (other side closed)\n']);
      // The view is off: the reply comes from the conversation, and no second channel stream was opened.
      expect(t.io.out).toEqual(['echo: hi\n']);
      expect(sent(d.f.requests)).toEqual([healthCheck(), channelWatch(), ...messaged([said('bob', 'hi')])]);
    });

    // R9: a channel stream silent for streamIdleMs is reported, the watch turned off, a failure counted; the session goes on.
    it('a view silent past the stream bound is reported and turned off, and the session goes on and exits 1', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const channel = held();
      const d = daemon([], {}, (init) => channel.response(init, [{ type: 'watching', channel: 'main', agents: [] }]));
      let err: string[] = [];
      const lines = scripted([
        '/watch on',
        async () => {
          // /watch on has returned: the view has read its one event, which restarted its silence bound.
          await vi.advanceTimersByTimeAsync(99);
          expect(err).toEqual(['watching the channel\n']);
          await vi.advanceTimersByTimeAsync(1);
          // The silence reported.
          await t.io.written(() => err.length === 2);
        },
        'hi',
      ]);
      const t = await context({
        fetch: d.f.fetch,
        input: { lines, isTerminal: false },
        timing: { ...TIMING, streamIdleMs: 100 },
      });
      err = t.io.err;
      await writeDaemonFile(t.home, 5555);
      expect(await runCli(['to=everyone', '--interactive', 'user=bob'], t.ctx)).toBe(EXIT.failed);
      // The view off, the reply came from the conversation.
      expect([t.io.out, err]).toEqual([
        ['echo: hi\n'],
        ['watching the channel\n', '✗ no word from the daemon for 100 ms; see its log\n'],
      ]);
      // The view's request ended by its own bound; one view, then the message.
      expect([channel.signal()?.aborted, sent(d.f.requests)]).toEqual([
        true,
        [
          healthCheck(),
          channelWatch(),
          healthCheck(),
          postOf('/v1/conversations', { user: 'bob', channel: 'main', message: 'hi' }),
        ],
      ]);
    });

    it('a view the daemon refuses is reported with its status and body, and the session goes on and exits 1', async () => {
      const d = daemon([], {}, () => json(403, { error: 'not your channel' }));
      const s = await session(['user=bob'], fromLines(['/watch on', 'hi']), { fetch: d.f.fetch });
      expect([s.code, s.out, s.err]).toEqual([
        EXIT.failed,
        ['echo: hi\n'],
        ['watching the channel\n', '✗ the daemon refused the watch: HTTP 403: {"error":"not your channel"}\n'],
      ]);
      expect(sent(d.f.requests)).toEqual([
        healthCheck(),
        channelWatch(),
        healthCheck(),
        postOf('/v1/conversations', { user: 'bob', channel: 'main', message: 'hi' }),
      ]);
    });

    // R6: Ctrl-C ends the session at once, here while it waits for the view to show a settled message's reply.
    it('Ctrl-C while the session waits for the view to show a reply exits 130 at once, hanging up the view and reading nothing more', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const channel = held();
      const d = daemon([], {}, (init) =>
        channel.response(init, [{ type: 'watching', channel: 'main', agents: ['hewo-1'] }]),
      );
      let interrupt!: () => void;
      const lines = fromLines(['/watch on', 'hello', 'never read']);
      const t = await context({
        fetch: d.f.fetch,
        input: { lines, isTerminal: false },
        timing: { ...TIMING, streamIdleMs: 100 },
        interrupt: () => new Promise<void>((resolve) => (interrupt = resolve)),
      });
      await writeDaemonFile(t.home, 5555);
      let code: number | undefined;
      const run = runCli(['to=everyone', '--interactive', 'user=bob'], t.ctx).then((exit) => (code = exit));
      // The message is posted and its conversation settles on promises alone; the view never shows its reply, so at
      // 50 ms of the fake clock, half the wait's bound, the session is waiting for it.
      await d.posts(1);
      await vi.advanceTimersByTimeAsync(50);
      expect([code, t.io.out, t.io.err]).toEqual([undefined, [], ['watching the channel\n']]);
      interrupt();
      await run;
      // Nothing more printed (not the reply, not the warning) and no line read past the message's.
      expect([code, t.io.out, t.io.err, lines.record]).toEqual([
        EXIT.interrupted,
        [],
        ['watching the channel\n'],
        { reads: 2, returned: true },
      ]);
      // The view hung up; the conversation, settled before Ctrl-C, was never hung up.
      expect([channel.signal()?.aborted, present(d.posted[0], 'the message posted').signal?.aborted]).toEqual([
        true,
        false,
      ]);
    });

    // The view failing with a defect rejects the session (interactive.ts): never reported as an expected failure.
    it("a view sent a line that is not the daemon's event format rejects the session with that defect, its stream hung up", async () => {
      // The stream is held open, as a live daemon's is: only the CLI hanging it up ends the request.
      const cancels: unknown[] = [];
      const d = daemon(
        [],
        {},
        () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(c) {
                c.enqueue(new TextEncoder().encode('{"type":"watching"}\n'));
              },
              cancel(reason) {
                cancels.push(reason);
              },
            }),
            SSE_OK,
          ),
      );
      const lines = fromLines(['/watch on', 'never sent']);
      const t = await context({ fetch: d.f.fetch, input: { lines, isTerminal: false }, timing: TIMING });
      await writeDaemonFile(t.home, 5555);
      await expect(runCli(['to=everyone', '--interactive', 'user=bob'], t.ctx)).rejects.toThrow(
        new SseProtocolError('an unexpected line in the daemon\'s event stream: {"type":"watching"}'),
      );
      // Nothing posted (the line read after /watch on was not sent), the input closed, and only the command's own line
      // printed; the view was asked for once.
      expect([d.posted, lines.record, t.io.out, t.io.err]).toEqual([
        [],
        { reads: 2, returned: true },
        [],
        ['watching the channel\n'],
      ]);
      expect(sent(d.f.requests)).toEqual([healthCheck(), channelWatch()]);
      // Hung up once, by cancelling its body (sseEvents' finally), which closes the request though its signal is never
      // aborted: followChannel's own controller carries the request, and it has let go of the view's by the time the
      // defect reaches the session (cleanup review round 2, U18).
      expect(cancels).toEqual([undefined]);
    });

    // model-streaming R7, amendment 3: the conversation and the view both carry the deltas; only the view prints them.
    it('with --verbose and /watch on, each model delta is printed once, by the view; with the view off, by the conversation', async () => {
      const delta = (text: string, seq: number) => ({
        type: 'model_delta',
        handle: 'hewo-1',
        conversation: 'c0000001aaaa',
        call: 's1',
        seq,
        part: 'tool_args',
        index: 0,
        name: 'reply',
        text,
      });
      const DELTAS = [
        delta('{"text":', 0),
        delta('"hi"}', 1),
        {
          type: 'model_done',
          handle: 'hewo-1',
          conversation: 'c0000001aaaa',
          call: 's1',
          outcome: 'ok',
          model: 'chat-model',
        },
      ];
      const at = '2026-09-28T10:00:00.000Z';
      const reply = msg({
        id: 'w3',
        conversation: 'c0000001aaaa',
        user: 'bob',
        from: 'hewo-1',
        to: 'bob',
        kind: 'output',
        text: 'hi',
        at,
      });
      let channel: ReturnType<typeof held> | undefined;
      let conversations = 0;
      const f = new FakeFetch((url, init) => {
        if (url.endsWith('/v1/health')) return json(200, health);
        if (url.includes('/v1/channel')) {
          channel = held();
          return channel.response(init, [{ type: 'watching', channel: 'main', agents: ['hewo-1'] }]);
        }
        conversations += 1;
        const body = JSON.parse(present(init, 'init').body as string) as ConversationRequest;
        // With the view on (the first message), the channel carries the deltas and the reply too.
        if (conversations === 1) present(channel, 'channel').push([...DELTAS, { type: 'message', message: reply }]);
        return ndjson([
          { type: 'posted', message: msg({ user: 'bob', from: 'bob', text: body.message }), working: ['hewo-1'] },
          ...(DELTAS as ConversationEvent[]),
          {
            type: 'message',
            message: msg({ id: 'm3', user: 'bob', from: 'hewo-1', to: 'bob', kind: 'output', text: 'hi' }),
            working: [],
          },
        ]);
      });
      let out: string[] = [];
      const lines = scripted([
        '/watch on',
        'hello',
        // The reply on the view.
        async () => t.io.written(() => out.length >= 2),
        '/watch off',
        'hello',
      ]);
      const t = await context({ fetch: f.fetch, input: { lines, isTerminal: false }, timing: TIMING });
      out = t.io.out;
      await writeDaemonFile(t.home, 5555);
      expect(await runCli(['to=everyone', '--interactive', 'user=bob', '--verbose'], t.ctx)).toBe(EXIT.ok);
      const err = t.io.err.join('').split('\n');
      const deltaLines = err.filter((l) => l.startsWith('› hewo-1 reply: '));
      // Each fragment exactly once: while the view was on (printed by the view), and after /watch off (printed by the
      // conversation). A line the session prints between two fragments ends the delta line, and the next fragment
      // opens a new one under its header: nothing is ever printed inside a delta line.
      expect(deltaLines.map((l) => l.slice('› hewo-1 reply: '.length)).join('')).toBe('{"text":"hi"}{"text":"hi"}');
      expect(deltaLines.every((l) => !l.slice(1).includes('›'))).toBe(true);
      expect(err.filter((l) => l.includes('› bob → main: hello'))).toEqual([
        '› bob → main: hello',
        '› bob → main: hello',
      ]);
      expect(t.io.out).toEqual(['» reply from hewo-1:\n', '10:00:00Z [c0000001] output hewo-1 → bob: hi\n', 'hi\n']);
      // The view opened, a message posted, then (the view off, which asks the daemon nothing) the second.
      expect(sent(f.requests)).toEqual([
        healthCheck(),
        channelWatch(),
        ...messaged([said('bob', 'hello'), said('bob', 'hello')]),
      ]);
    });

    it('with --verbose, /watch on shows the channel it watches as progress', async () => {
      const channel = held();
      const f = new FakeFetch((url, init) => {
        if (url.endsWith('/v1/health')) return json(200, health);
        return channel.response(init, [{ type: 'watching', channel: 'lab', agents: [] }]);
      });
      let err: string[] = [];
      // Ends once the watch banner is printed.
      const lines = scripted(['/watch on', async () => t.io.written(() => err.length === 2)]);
      const t = await context({ fetch: f.fetch, input: { lines, isTerminal: false }, timing: TIMING });
      err = t.io.err;
      await writeDaemonFile(t.home, 5555);
      expect(await runCli(['to=everyone', '--interactive', 'user=bob', 'channel=lab', '--verbose'], t.ctx)).toBe(
        EXIT.ok,
      );
      expect(err).toEqual(['watching the channel\n', '› watching channel "lab" (no agents yet)\n']);
      expect(channel.signal()?.aborted).toBe(true);
      expect(sent(f.requests)).toEqual([healthCheck(), channelWatch('lab')]);
    });
  });
});

describe('the login name as the default user ID (R16, A15)', () => {
  const FULL = (name: string, converted: string, reason: string) =>
    `✗ your login name "${name}" converts to "${converted}", which cannot be a user ID: ${reason}; type user=<id> to choose one\n`;

  /** A message sent with `argv` and an injected `loginName`; the order of what happened, and what was sent. */
  async function send(argv: readonly string[], loginName: () => string) {
    const order: string[] = [];
    const f = new FakeFetch((url, init) => {
      if (url.endsWith('/v1/health')) return json(200, health);
      order.push('conversation request');
      const body = JSON.parse(present(init, 'init').body as string) as ConversationRequest;
      const user = present(body.user, 'body.user');
      return ndjson([
        { type: 'posted', message: msg({ user, from: user }), working: ['hewo-1'] },
        {
          type: 'message',
          message: msg({ id: 'm2', from: 'hewo-1', to: user, kind: 'output', text: 'hi' }),
          working: [],
        },
      ]);
    });
    const t = await context({ fetch: f.fetch, loginName, stderr: (text) => order.push(text) });
    await writeDaemonFile(t.home, 5555);
    const code = await runCli(argv, t.ctx);
    const bodies = f.requests
      .filter((r) => r.url.endsWith('/v1/conversations'))
      .map((r) => JSON.parse(bodyOf(r)) as ConversationRequest);
    return { code, order, bodies, spawned: t.spawned, requests: f.requests, out: t.io.out };
  }

  /** The ID line a changed login name prints (R16). */
  const idLine = (name: string, id: string) => `› your login name "${name}" is sent as user ID "${id}"\n`;

  it.each([
    ['olga', 'olga'],
    ['John.Smith', 'john-smith'],
    ['Olga', 'olga'],
    ['olga.k', 'olga-k'],
    ['o_k', 'o-k'],
  ])('a message without user= carries the login name %j as %j', async (name, id) => {
    const { code, bodies, order, out } = await send(['to=everyone', 'message=hi'], () => name);
    expect(code).toBe(EXIT.ok);
    expect(bodies).toEqual([{ user: id, channel: 'main', message: 'hi' }]);
    // A changed name says so first; the reply is printed either way.
    expect([order, out]).toEqual([[...(name === id ? [] : [idLine(name, id)]), 'conversation request'], ['hi\n']]);
  });

  it('parseConversationArgs stays pure: no user unless typed', () => {
    expect(parseConversationArgs(['message=x'])).toEqual({ channel: 'main', message: 'x' });
  });

  /** What --verbose adds after the request: the posted line and the reply's header, for `user`. */
  const progressFor = (flags: readonly string[], user: string) =>
    flags.length === 0 ? [] : [`› ${user} → main: hi\n`, `› output hewo-1 → ${user}:\n`];

  it('a changed name prints the ID line once, before the request, with and without --verbose', async () => {
    for (const flags of [[], ['--verbose']]) {
      const { order } = await send(['to=everyone', ...flags, 'message=hi'], () => 'John.Smith');
      expect(order, flags.join(' ')).toEqual([
        idLine('John.Smith', 'john-smith'),
        'conversation request',
        ...progressFor(flags, 'john-smith'),
      ]);
    }
  });

  it('an unchanged name, and a typed user=, print no ID line; a typed user= never reads the login name', async () => {
    for (const flags of [[], ['--verbose']]) {
      const unchanged = await send(['to=everyone', ...flags, 'message=hi'], () => 'olga');
      expect(unchanged.order, flags.join(' ')).toEqual(['conversation request', ...progressFor(flags, 'olga')]);
      const typed = await send(['to=everyone', ...flags, 'user=bob', 'message=hi'], () => {
        throw new Error('loginName not expected');
      });
      expect(typed.bodies).toEqual([{ user: 'bob', channel: 'main', message: 'hi' }]);
      expect(typed.order, flags.join(' ')).toEqual(['conversation request', ...progressFor(flags, 'bob')]);
    }
  });

  it.each([
    ['_admin', '-admin', USER_ID_REASONS.pattern],
    ['Émile', 'Émile', USER_ID_REASONS.pattern],
    ['a'.repeat(33), 'a'.repeat(33), USER_ID_REASONS.pattern],
    ['user-3', 'user-3', USER_ID_REASONS.issued],
    ['User.3', 'user-3', USER_ID_REASONS.issued],
    ['bob-2', 'bob-2', USER_ID_REASONS.number],
    ['j_smith_2', 'j-smith-2', USER_ID_REASONS.number],
    ['asha', 'asha', USER_ID_REASONS.harness],
    ['Asha', 'asha', USER_ID_REASONS.harness],
  ])(
    'a login name %j (→ %j) that still breaks the rule exits 1, sending and starting nothing',
    async (name, converted, reason) => {
      const { code, order, requests, spawned } = await send(['to=everyone', 'message=hi'], () => name);
      expect(code).toBe(EXIT.failed);
      expect(order).toEqual([FULL(name, converted, reason)]);
      expect([requests, spawned]).toEqual([[], []]);
    },
  );

  it('the reasons are written out in full', () => {
    expect(FULL('User.3', 'user-3', USER_ID_REASONS.issued)).toBe(
      '✗ your login name "User.3" converts to "user-3", which cannot be a user ID: user-<n> is the form the harness issues; type user=<id> to choose one\n',
    );
    expect(FULL('bob-2', 'bob-2', USER_ID_REASONS.number)).toBe(
      '✗ your login name "bob-2" converts to "bob-2", which cannot be a user ID: only an issued ID (user-<n>) may end in -<number>; type user=<id> to choose one\n',
    );
    expect(FULL('Asha', 'asha', USER_ID_REASONS.harness)).toBe(
      '✗ your login name "Asha" converts to "asha", which cannot be a user ID: "asha" is the harness\'s own name; type user=<id> to choose one\n',
    );
  });

  it('a login name that cannot be read exits 1 naming the error', async () => {
    const { code, order, requests, spawned } = await send(['to=everyone', 'message=hi'], () => {
      throw new Error('boom');
    });
    expect(code).toBe(EXIT.failed);
    expect(order).toEqual(['✗ cannot read your login name: boom; type user=<id> to choose one\n']);
    expect([requests, spawned]).toEqual([[], []]);
  });

  // A15 (a): a typed user= is the daemon's to check.
  it("a typed user=Bob is sent unchecked, and the daemon's 400 fails the command", async () => {
    const f = new FakeFetch((url) =>
      url.endsWith('/v1/health')
        ? json(200, health)
        : json(400, { error: `"Bob" cannot be a user ID: ${USER_ID_REASONS.pattern}` }),
    );
    const t = await context({
      fetch: f.fetch,
      loginName: () => {
        throw new Error('loginName not expected');
      },
    });
    await writeDaemonFile(t.home, 5555);
    expect(await runCli(['to=everyone', 'user=Bob', 'message=hi'], t.ctx)).toBe(EXIT.failed);
    expect(sent(f.requests)).toEqual([
      healthCheck(),
      postOf('/v1/conversations', { user: 'Bob', channel: 'main', message: 'hi' }),
    ]);
    expect([t.io.out, t.io.err]).toEqual([
      [],
      [
        `✗ the daemon rejected the message: HTTP 400: {"error":"\\"Bob\\" cannot be a user ID: ${USER_ID_REASONS.pattern}"}\n`,
      ],
    ]);
  });

  // A8's login-name run: the two commands that send a message show the ID line and no other › line without --verbose.
  it.each([[['to=everyone', 'message=hi']], [['--interactive', 'to=everyone']]])(
    '%j with a login name the conversion changes shows only the ID line',
    async (argv) => {
      const f = new FakeFetch((url) =>
        url.endsWith('/v1/health')
          ? json(200, health)
          : ndjson([
              { type: 'phase', phase: 'agent', detail: 'hewo-1 online' },
              { type: 'posted', message: msg({ user: 'olga', from: 'olga' }), working: ['hewo-1'] },
              {
                type: 'message',
                message: msg({ id: 'm2', from: 'hewo-1', to: 'olga', kind: 'output', text: 'hi' }),
                working: [],
              },
            ]),
      );
      const t = await context({
        fetch: f.fetch,
        loginName: () => 'Olga',
        input: { lines: fromLines(['hello']), isTerminal: false },
      });
      await writeDaemonFile(t.home, 5555);
      expect(await runCli(argv, t.ctx)).toBe(EXIT.ok);
      expect(t.io.err).toEqual(['› your login name "Olga" is sent as user ID "olga"\n']);
      expect(t.io.out).toEqual(['hi\n']);
      // Sent as the converted name, olga: the one message (typed, or the session's one line) after its health check.
      const message = argv[0] === '--interactive' ? 'hello' : 'hi';
      expect(sent(f.requests)).toEqual([
        healthCheck(),
        postOf('/v1/conversations', { user: 'olga', channel: 'main', message }),
      ]);
    },
  );
});

describe('model deltas on stderr with --verbose; stdout unchanged (model-streaming R7, A5)', () => {
  const delta = (seq: number, text: string, over: Record<string, unknown> = {}) =>
    ({
      type: 'model_delta',
      handle: 'hewo-1',
      conversation: 'm1',
      call: 'span-a',
      seq,
      part: 'thinking',
      text,
      ...over,
    }) as ConversationEvent;
  const reply = (seq: number, text: string, call = 'span-a') =>
    delta(seq, text, { part: 'tool_args', index: 0, name: 'reply', call });
  const done = (call = 'span-a') =>
    ({
      type: 'model_done',
      handle: 'hewo-1',
      conversation: 'm1',
      call,
      outcome: 'ok',
      model: 'chat-model',
    }) as ConversationEvent;
  /** One call: two fragments of thinking, then the reply tool's arguments in two fragments. */
  const CALL: ConversationEvent[] = [
    delta(0, 'The user'),
    delta(1, ' wants a greeting.'),
    reply(2, '{"text":"Hello'),
    reply(3, ' World."}'),
    done(),
  ];
  const conversation = (deltas: readonly ConversationEvent[]): ConversationEvent[] => [
    { type: 'posted', message: msg({ text: 'Please say: Hello World.' }), working: ['hewo-1'] },
    ...deltas,
    {
      type: 'message',
      message: msg({ id: 'm3', from: 'hewo-1', to: 'user-1', kind: 'output', text: 'Hello World.' }),
      working: ['hewo-1'],
    },
    { type: 'status', conversation: 'c1', working: [] },
  ];

  async function converse(argv: readonly string[], events: readonly ConversationEvent[]) {
    const f = new FakeFetch((url) => (url.endsWith('/v1/health') ? json(200, health) : ndjson([...events])));
    const { ctx, home, io } = await context({ fetch: f.fetch });
    await writeDaemonFile(home, 5555);
    const code = await runCli(['to=everyone', ...argv, 'message=Please say: Hello World.'], ctx);
    // Whatever the flags, the one message, as the login name olga, after its health check.
    expect(sent(f.requests)).toEqual([
      healthCheck(),
      postOf('/v1/conversations', { user: 'olga', channel: 'main', message: 'Please say: Hello World.' }),
    ]);
    return { code, out: io.out, err: io.err };
  }

  it('prints a › line naming the handle and thinking, then one naming the handle and reply, each followed by its fragments', async () => {
    const run = await converse(['--verbose'], conversation(CALL));
    expect(run.code).toBe(EXIT.ok);
    expect(run.err).toEqual([
      '› user-1 → main: Please say: Hello World.\n',
      '› hewo-1 thinking: ',
      'The user',
      ' wants a greeting.',
      '\n',
      '› hewo-1 reply: ',
      '{"text":"Hello',
      ' World."}',
      '\n',
      '› output hewo-1 → user-1:\n',
    ]);
    expect(run.out).toEqual(['Hello World.\n']);
  });

  it('prints no delta without --verbose, and stdout is byte-identical to --verbose and to a stream with no deltas', async () => {
    const quiet = await converse([], conversation(CALL));
    const verbose = await converse(['--verbose'], conversation(CALL));
    const none = await converse([], conversation([]));
    expect(quiet.err).toEqual([]);
    expect(quiet.out.join('')).toBe('Hello World.\n');
    expect(verbose.out.join('')).toBe(quiet.out.join(''));
    expect(none.out.join('')).toBe(quiet.out.join(''));
    expect([quiet.code, verbose.code, none.code]).toEqual([EXIT.ok, EXIT.ok, EXIT.ok]);
  });

  it('starts a new line when the call changes, and ends an open line before any other line is printed', async () => {
    const run = await converse(
      ['--verbose'],
      conversation([
        reply(0, '{"text":"a', 'span-a'),
        reply(0, '{"text":"b', 'span-b'),
        reply(1, '"}', 'span-a'),
        // A message while a delta line is open: the line is ended first.
        {
          type: 'message',
          message: msg({ id: 'm2', from: 'hewo-1', kind: 'status', text: 'ok' }),
          working: ['hewo-1'],
        },
        done('span-b'),
        done('span-a'),
      ]),
    );
    expect([run.code, run.out]).toEqual([EXIT.ok, ['Hello World.\n']]);
    expect(run.err).toEqual([
      '› user-1 → main: Please say: Hello World.\n',
      '› hewo-1 reply: ',
      '{"text":"a',
      '\n',
      '› hewo-1 reply: ',
      '{"text":"b',
      '\n',
      '› hewo-1 reply: ',
      '"}',
      '\n',
      '› hewo-1: ok\n',
      '› output hewo-1 → user-1:\n',
    ]);
  });

  it('--watch prints the deltas of every call on stderr with --verbose, and the same stdout as with none', async () => {
    const watchRun = async (argv: readonly string[], deltas: readonly ConversationEvent[]) => {
      let interrupt: ((signal: ShutdownSignal) => void) | undefined;
      const f = new FakeFetch((url, init) => {
        if (url.endsWith('/v1/health')) return json(200, health);
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            const enc = new TextEncoder();
            controller.enqueue(enc.encode(wire({ type: 'watching', channel: 'main', agents: ['hewo-1'] })));
            for (const event of deltas) controller.enqueue(enc.encode(wire(event)));
            controller.enqueue(
              enc.encode(
                wire({
                  type: 'message',
                  message: msg({
                    from: 'hewo-1',
                    to: 'user-1',
                    kind: 'output',
                    text: 'Hello World.',
                    at: '2026-09-26T01:02:03.000Z',
                  }),
                }),
              ),
            );
            init?.signal?.addEventListener('abort', () => {
              controller.error(present(init.signal, 'init.signal').reason);
            });
          },
        });
        return new Response(body, SSE_OK);
      });
      const out: string[] = [];
      const { ctx, home, io } = await context({
        fetch: f.fetch,
        // Ctrl-C comes once stdout is written — only the reply, the last event, is — delivered after the write returns.
        stdout: (text) => {
          out.push(text);
          queueMicrotask(() => {
            interrupt?.('SIGINT');
          });
        },
        shutdownSignals: (listener) => {
          interrupt = listener;
          return () => undefined;
        },
      });
      await writeDaemonFile(home, 5555);
      const code = await runCli(['--watch', ...argv], ctx);
      return { code, out, err: io.err };
    };
    const verbose = await watchRun(['--verbose'], CALL);
    const quiet = await watchRun([], CALL);
    const none = await watchRun([], []);
    expect(verbose.err).toEqual([
      '› watching channel "main" (agents: hewo-1); Ctrl-C to stop\n',
      '› hewo-1 thinking: ',
      'The user',
      ' wants a greeting.',
      '\n',
      '› hewo-1 reply: ',
      '{"text":"Hello',
      ' World."}',
      '\n',
    ]);
    expect(quiet.err).toEqual([]);
    expect(verbose.out).toEqual(['01:02:03Z [m1] output hewo-1 → user-1: Hello World.\n']);
    expect(quiet.out).toEqual(verbose.out);
    expect(none.out).toEqual(verbose.out);
    expect([verbose.code, quiet.code, none.code]).toEqual([EXIT.ok, EXIT.ok, EXIT.ok]);
  });

  it("--watch ends with exit 1 on the daemon's error event, printing it (slow_reader, R6)", async () => {
    const f = new FakeFetch((url) =>
      url.endsWith('/v1/health')
        ? json(200, health)
        : new Response(
            [
              wire({ type: 'watching', channel: 'main', agents: [] }),
              wire({ type: 'error', reason: 'slow_reader', detail: 'the stream fell behind' }),
            ].join(''),
            SSE_OK,
          ),
    );
    const { ctx, home, io } = await context({ fetch: f.fetch });
    await writeDaemonFile(home, 5555);
    expect(await runCli(['--watch'], ctx)).toBe(EXIT.failed);
    expect(io.err).toEqual(['✗ slow_reader: the stream fell behind\n']);
    expect(io.out).toEqual([]);
    expect(sent(f.requests)).toEqual([healthCheck(), channelWatch()]);
  });

  it.each([
    [
      ['to=everyone', 'message=hi'],
      'message',
      postOf('/v1/conversations', { user: 'olga', channel: 'main', message: 'hi' }),
    ],
    [['--launch', 'recipe=r'], 'launch', postOf('/v1/agents', { recipe: 'r', channel: 'main', followResent: true })],
    [['--watch'], 'watch', channelWatch()],
  ])(
    '%j fails loudly on a daemon that streams NDJSON (an older build), naming the type and asha --stop',
    async (argv, what, request) => {
      const f = new FakeFetch((url) =>
        url.endsWith('/v1/health')
          ? json(200, health)
          : new Response(`${JSON.stringify({ type: 'heartbeat' })}\n`, {
              status: 200,
              headers: { 'content-type': 'application/x-ndjson' },
            }),
      );
      const { ctx, home, io } = await context({ fetch: f.fetch });
      await writeDaemonFile(home, 5555);
      expect(await runCli(argv, ctx)).toBe(EXIT.failed);
      expect(io.err).toEqual([
        `✗ the daemon answered the ${what} with application/x-ndjson, not text/event-stream: it runs a different build than this asha. Run asha --stop to use this build.\n`,
      ]);
      expect(io.out).toEqual([]);
      // The one request, after its health check: nothing retried or sent after the refusal.
      expect(sent(f.requests)).toEqual([healthCheck(), request]);
    },
  );

  it("throws, naming the line, on a stream that is not the daemon's event format (a defect, not data)", async () => {
    const f = new FakeFetch((url) =>
      url.endsWith('/v1/health') ? json(200, health) : new Response('{"type":"posted"}\n', SSE_OK),
    );
    const { ctx, home, io } = await context({ fetch: f.fetch });
    await writeDaemonFile(home, 5555);
    // An SseProtocolError, its message exactly this: toThrow with an instance compares the class and the whole message.
    await expect(runCli(['to=everyone', 'message=hi'], ctx)).rejects.toThrow(
      new SseProtocolError('an unexpected line in the daemon\'s event stream: {"type":"posted"}'),
    );
    expect([io.out, io.err, sent(f.requests)]).toEqual([
      [],
      [],
      [healthCheck(), postOf('/v1/conversations', { user: 'olga', channel: 'main', message: 'hi' })],
    ]);
  });
});

describe('DeltaPrinter (model-streaming R7)', () => {
  it("opens a line per call and part, ends it on the call's model_done, and not on another call's", () => {
    const written: string[] = [];
    const printer = new DeltaPrinter((t) => written.push(t));
    const base = { type: 'model_delta', handle: 'memo-1', conversation: 'c', seq: 0 } as const;
    printer.delta({ ...base, call: 'a', part: 'text', text: 'x' });
    printer.delta({ ...base, call: 'a', part: 'text', text: 'y' });
    printer.done({
      type: 'model_done',
      handle: 'memo-1',
      conversation: 'c',
      call: 'b',
      outcome: 'timeout',
      model: 'chat-model',
    });
    printer.delta({ ...base, call: 'a', part: 'tool_args', index: 0, name: 'remember', text: '{' });
    printer.delta({ ...base, call: 'a', part: 'tool_args', index: 1, name: 'remember', text: '[' });
    // Its own call's model_done ends the line, with nothing else printed after it.
    printer.done({
      type: 'model_done',
      handle: 'memo-1',
      conversation: 'c',
      call: 'a',
      outcome: 'ok',
      model: 'chat-model',
    });
    expect(written).toEqual([
      '› memo-1 text: ',
      'x',
      'y',
      '\n',
      '› memo-1 remember: ',
      '{',
      '\n',
      '› memo-1 remember: ',
      '[',
      '\n',
    ]);
    printer.end();
    expect(written).toHaveLength(10);
  });

  it('around() ends an open line before anything else is written, on any of the three streams', () => {
    const written: string[] = [];
    const printer = new DeltaPrinter((t) => written.push(`err:${t}`));
    const ctx = printer.around({
      stdout: (t) => written.push(`out:${t}`),
      stderr: (t) => written.push(`err:${t}`),
      // Progress is told apart from stderr here, to show which stream the line was ended for.
      progress: (t) => written.push(`progress:${t}`),
    });
    // A delta line opened before each write: each stream's write must end it first.
    const opened = () => {
      printer.delta({
        type: 'model_delta',
        handle: 'h-1',
        conversation: 'c',
        call: 'a',
        seq: 0,
        part: 'thinking',
        text: 'hm',
      });
    };
    opened();
    ctx.stdout('reply\n');
    opened();
    ctx.stderr('✗ x\n');
    opened();
    ctx.progress('› p\n');
    // A write with no line open adds no line ending.
    ctx.stderr('⚠ y\n');
    expect(written).toEqual([
      'err:› h-1 thinking: ',
      'err:hm',
      'err:\n',
      'out:reply\n',
      'err:› h-1 thinking: ',
      'err:hm',
      'err:\n',
      'err:✗ x\n',
      'err:› h-1 thinking: ',
      'err:hm',
      'err:\n',
      'progress:› p\n',
      'err:⚠ y\n',
    ]);
  });
});

describe('asha --portal (docs/plans/archive/portal.md R1, A1)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /**
   * A daemon on port 5555 answering health — started by the command unless `running` — the forwarding file written
   * by the real writePrivateFile, and an opener whose exit the test scripts.
   */
  async function portal(
    argv: readonly string[],
    options: {
      running?: boolean;
      login?: string;
      open?: () => Promise<number | NodeJS.Signals>;
      spawnFails?: boolean;
    } = {},
  ) {
    let started = options.running === true;
    const f = new FakeFetch((url) => {
      if (!started) throw new TypeError('connect ECONNREFUSED');
      if (url.endsWith('/v1/health')) return json(200, health);
      throw new Error(`--portal requested ${url}`);
    });
    const opened: string[][] = [];
    const killed: string[] = [];
    const written: string[] = [];
    const spawned: { home: string; env: NodeJS.ProcessEnv }[] = [];
    const t = await context({
      fetch: f.fetch,
      loginName: () => options.login ?? 'olga',
      spawnServer: async (paths, env) => {
        spawned.push({ home: paths.home, env });
        await writeDaemonFile(paths.home, 5555);
        started = true;
        return 222;
      },
      portal: {
        writeFile: async (path, content) => {
          written.push(path);
          await writePrivateFile(path, content);
        },
        open: (...args) => {
          opened.push(args);
          if (options.spawnFails === true) throw Object.assign(new Error('spawn open ENOENT'), { code: 'ENOENT' });
          return { exited: options.open?.() ?? Promise.resolve(0), kill: () => killed.push(args[0]) };
        },
      },
    });
    if (options.running === true) await writeDaemonFile(t.home, 5555);
    const run = runCli(argv, t.ctx);
    return { run, t, opened, killed, written, spawned, requests: f.requests };
  }

  const file = (home: string) => join(home, 'portal.html');
  const page = (user: string) =>
    `<!doctype html>\n<meta charset="utf-8">\n<title>asha portal</title>\n<script>location.replace("http://127.0.0.1:5555/#c=${CREDENTIAL}&u=${user}");</script>\n`;

  it('with no daemon answering: starts one, writes the 0600 forwarding file, opens it once, prints the address only', async () => {
    const { run, t, opened, killed, written, spawned, requests } = await portal(['--portal']);
    expect(await run).toBe(EXIT.ok);
    // No daemon.json before the start: the one health check is the started daemon's.
    expect(sent(requests)).toEqual([healthCheck()]);
    // Started as a message starts one: with the auto-start's environment (idle-shutdown R3).
    expect(spawned).toEqual([{ home: t.home, env: { ASHA_HOME: t.home } }]);
    expect(written).toEqual([file(t.home)]);
    expect(await readFile(file(t.home), 'utf8')).toBe(page('olga'));
    expect(((await stat(file(t.home))).mode & 0o777).toString(8)).toBe('600');
    // Opened once, and the opener, which exited 0, never killed.
    expect([opened, killed]).toEqual([[[file(t.home)]], []]);
    expect(t.io.out).toEqual(['portal: http://127.0.0.1:5555/\n']);
    expect(t.io.err).toEqual([]);
  });

  it('with one running, twice: starts none, and the second file replaces the first', async () => {
    const first = await portal(['--portal'], { running: true });
    expect(await first.run).toBe(EXIT.ok);
    const second = await portal(['--portal', 'user=bob'], { running: true });
    // The same home: the second run's context writes into its own home, so run it again in the first's.
    expect(await second.run).toBe(EXIT.ok);
    expect([first.spawned, second.spawned]).toEqual([[], []]);
    const again = await runCli(['--portal', 'user=bob'], { ...first.t.ctx });
    expect(again).toBe(EXIT.ok);
    expect(await readFile(file(first.t.home), 'utf8')).toBe(page('bob'));
    expect(first.opened).toEqual([[file(first.t.home)], [file(first.t.home)]]);
    // The one file written twice, the address printed by each run, and nothing on stderr.
    expect([first.written, first.t.io.out, first.t.io.err]).toEqual([
      [file(first.t.home), file(first.t.home)],
      ['portal: http://127.0.0.1:5555/\n', 'portal: http://127.0.0.1:5555/\n'],
      [],
    ]);
    expect([second.written, second.opened, second.t.io.out, second.t.io.err]).toEqual([
      [file(second.t.home)],
      [[file(second.t.home)]],
      ['portal: http://127.0.0.1:5555/\n'],
      [],
    ]);
    // Each opener exited 0: none was killed.
    expect([first.killed, second.killed]).toEqual([[], []]);
    // Each run found the daemon by its health, and asked nothing else of it.
    expect([sent(first.requests), sent(second.requests)]).toEqual([[healthCheck(), healthCheck()], [healthCheck()]]);
  });

  it('--portal user= naming no valid user ID is a usage error, exit 2, writing nothing and opening nothing', async () => {
    const { run, t, opened, written, requests } = await portal(['--portal', 'user=Bob Smith'], { running: true });
    expect(await run).toBe(EXIT.usage);
    expect(t.io.err.join('')).toBe(`✗ ${USER_ID_REASONS.pattern}\n`);
    expect([opened, written, t.io.out, requests]).toEqual([[], [], [], []]);
  });

  it('--portal user=bob puts bob in the fragment', async () => {
    const { run, t, requests } = await portal(['--portal', 'user=bob'], { running: true });
    expect(await run).toBe(EXIT.ok);
    expect(await readFile(file(t.home), 'utf8')).toBe(page('bob'));
    expect([t.io.out, t.io.err, sent(requests)]).toEqual([['portal: http://127.0.0.1:5555/\n'], [], [healthCheck()]]);
  });

  it('--portal channel=x is a usage error, exit 2, writing nothing and opening nothing', async () => {
    const { run, t, opened, written, requests } = await portal(['--portal', 'channel=x'], { running: true });
    expect(await run).toBe(EXIT.usage);
    expect(t.io.err.join('')).toBe(`--portal takes only user=<id>\n\n${USAGE}`);
    expect([opened, written, t.io.out, requests]).toEqual([[], [], [], []]);
  });

  it('a login name that cannot be a user ID: its ✗ line and exit 1, writing nothing; with user=bob, exit 0', async () => {
    const bad = await portal(['--portal'], { running: true, login: '_admin' });
    expect(await bad.run).toBe(EXIT.failed);
    expect(bad.t.io.err.join('')).toBe(
      '✗ your login name "_admin" converts to "-admin", which cannot be a user ID: a user ID is 1 to 32 characters: a lowercase letter, then lowercase letters, digits or hyphens; type user=<id> to choose one\n',
    );
    expect([bad.opened, bad.written, bad.requests]).toEqual([[], [], []]);
    const named = await portal(['--portal', 'user=bob'], { running: true, login: '_admin' });
    expect(await named.run).toBe(EXIT.ok);
    // A typed user= is used, the login name never converted: no ✗ line, the page written and opened.
    expect([named.t.io.out, named.t.io.err, named.written, named.opened]).toEqual([
      ['portal: http://127.0.0.1:5555/\n'],
      [],
      [file(named.t.home)],
      [[file(named.t.home)]],
    ]);
    expect(await readFile(file(named.t.home), 'utf8')).toBe(page('bob'));
    expect(sent(named.requests)).toEqual([healthCheck()]);
  });

  it('an opener that exits 1, and one that cannot be spawned: the ✗ line naming the file, exit 1', async () => {
    const failed = await portal(['--portal'], { running: true, open: () => Promise.resolve(1) });
    expect(await failed.run).toBe(EXIT.failed);
    expect(failed.t.io.err).toEqual([
      `✗ could not open a browser (open exited 1); open ${file(failed.t.home)} in one\n`,
    ]);
    expect(failed.t.io.out).toEqual([]);
    const missing = await portal(['--portal'], { running: true, spawnFails: true });
    expect(await missing.run).toBe(EXIT.failed);
    expect(missing.t.io.err).toEqual([
      `✗ could not open a browser (open could not be started: spawn open ENOENT); open ${file(missing.t.home)} in one\n`,
    ]);
    expect(missing.t.io.out).toEqual([]);
    // Each wrote the page, then tried its opener once.
    expect([failed.written, failed.opened, missing.written, missing.opened]).toEqual([
      [file(failed.t.home)],
      [[file(failed.t.home)]],
      [file(missing.t.home)],
      [[file(missing.t.home)]],
    ]);
    // An opener that exited, or never started, is not killed.
    expect([failed.killed, missing.killed]).toEqual([[], []]);
    expect([sent(failed.requests), sent(missing.requests)]).toEqual([[healthCheck()], [healthCheck()]]);
  });

  it('an opener that never exits is killed at 10,000 ms (manual clock), and the ✗ line says so', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const hung = await portal(['--portal'], { running: true, open: () => new Promise(() => undefined) });
    let settled = false;
    void hung.run.then(() => (settled = true));
    while (hung.opened.length === 0) await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(PORTAL_OPEN_MS - 1);
    expect([settled, hung.killed]).toEqual([false, []]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await hung.run).toBe(EXIT.failed);
    expect(hung.killed).toEqual([file(hung.t.home)]);
    expect(hung.t.io.err).toEqual([
      `✗ could not open a browser (open did not exit within 10000 ms, and was killed); open ${file(hung.t.home)} in one\n`,
    ]);
    expect(sent(hung.requests)).toEqual([healthCheck()]);
  });

  it('puts the credential in no output and no argument of the opener', async () => {
    const { run, t, opened, requests } = await portal(['--portal'], { running: true });
    expect(await run).toBe(EXIT.ok);
    expect(JSON.stringify([t.io.out, t.io.err, opened])).not.toContain(CREDENTIAL);
    // Only the health check carries it, as its Bearer credential.
    expect(sent(requests)).toEqual([healthCheck()]);
  });
});

describe('asha --app (docs/plans/archive/applications.md R57, A42)', () => {
  /** The daemon's applications listing: one application, ready. */
  const APPS = {
    contract: { major: 1, minor: 0 },
    capabilities: ['channels.say', 'channels.watch', 'files.attach', 'files.view', 'licences.agree', 'run.launch'],
    version: '0.0.0-test',
    build: 'b',
    apps: [
      {
        slug: 'image-generation',
        title: 'Image Generation',
        summary: 's',
        version: '0.1.0',
        bundle: 'f'.repeat(64),
        contract: { major: 1, minMinor: 0 },
        teams: ['image_generation'],
        state: 'ready',
      },
    ],
  };
  const appsRequest = {
    method: 'GET',
    url: 'http://127.0.0.1:5555/v1/apps',
    type: null,
    authorization: `Bearer ${CREDENTIAL}`,
    body: undefined,
    withSignal: true,
  };
  /** The one-time code the daemon gives (docs/plans/chat.md R3): what the page holds in place of the credential. */
  const OPENING_CODE = 'a1'.repeat(32);
  const openingRequest = (body: unknown) => postOf('/v1/apps/open', body);

  /** A daemon on port 5555 already running, answering health, the listing and an opening code; the real 0600 writer; an opener exiting 0. */
  async function app(argv: readonly string[]) {
    const f = new FakeFetch((url) => {
      if (url.endsWith('/v1/health')) return json(200, health);
      if (url.endsWith('/v1/apps')) return json(200, APPS);
      if (url.endsWith('/v1/apps/open')) return json(200, { code: OPENING_CODE });
      throw new Error(`--app requested ${url}`);
    });
    const opened: string[][] = [];
    const written: string[] = [];
    const t = await context({
      fetch: f.fetch,
      loginName: () => 'olga',
      portal: {
        writeFile: async (path, content) => {
          written.push(path);
          await writePrivateFile(path, content);
        },
        open: (...args) => {
          opened.push(args);
          return { exited: Promise.resolve(0), kill: () => undefined };
        },
      },
    });
    await writeDaemonFile(t.home, 5555);
    return { code: await runCli(argv, t.ctx), t, opened, written, requests: f.requests };
  }

  it('--app image-generation user=bob writes the 0600 forwarding file to the application and prints its address', async () => {
    const { code, t, opened, written, requests } = await app(['--app', 'image-generation', 'user=bob']);
    expect(code).toBe(EXIT.ok);
    const file = join(t.home, 'portal.html');
    expect(await readFile(file, 'utf8')).toBe(
      `<!doctype html>\n<meta charset="utf-8">\n<title>asha app</title>\n<script>location.replace("http://127.0.0.1:5555/apps/image-generation/#o=${OPENING_CODE}");</script>\n`,
    );
    expect(((await stat(file)).mode & 0o777).toString(8)).toBe('600');
    expect([written, opened]).toEqual([[file], [[file]]]);
    expect([t.io.out, t.io.err]).toEqual([['app: http://127.0.0.1:5555/apps/image-generation/\n'], []]);
    // The page is given a code the daemon made for bob, never the daemon's key (chat step 4).
    expect(await readFile(file, 'utf8')).not.toContain(CREDENTIAL);
    expect(sent(requests)).toEqual([
      healthCheck(),
      appsRequest,
      openingRequest({ app: 'image-generation', user: 'bob' }),
    ]);
  });

  it('--app image-generation with no user= asks for a code for the login name', async () => {
    const { code, t, requests } = await app(['--app', 'image-generation']);
    expect(code).toBe(EXIT.ok);
    expect(await readFile(join(t.home, 'portal.html'), 'utf8')).toContain(
      `/apps/image-generation/#o=${OPENING_CODE}");`,
    );
    expect(sent(requests).at(-1)).toEqual(openingRequest({ app: 'image-generation', user: 'olga' }));
  });

  it('--app nope exits 1 naming the applications the daemon serves, writing and opening nothing', async () => {
    const { code, t, opened, written, requests } = await app(['--app', 'nope']);
    expect(code).toBe(EXIT.failed);
    expect([t.io.out, t.io.err]).toEqual([[], ['✗ no application named nope: the daemon serves image-generation\n']]);
    expect([opened, written]).toEqual([[], []]);
    expect(sent(requests)).toEqual([healthCheck(), appsRequest]);
  });

  it('--app with no name, a name off the pattern, or another key is a usage error, exit 2, asking nothing', async () => {
    for (const argv of [['--app'], ['--app', 'Image'], ['--app', 'image-generation', 'channel=x']]) {
      const { code, t, opened, requests } = await app(argv);
      expect({ argv, code, err: t.io.err.join(''), opened, requests }).toEqual({
        argv,
        code: EXIT.usage,
        err: `--app takes an application's name (/^[a-z][a-z0-9-]{0,27}$/), then only user=<id>\n\n${USAGE}`,
        opened: [],
        requests: [],
      });
    }
  });
});

describe('a stopping daemon (docs/plans/archive/debt-paydown.md R15, R16, A12; D21)', () => {
  const DAEMON = '/Users/u/.nvm/versions/node/v22.13.1/bin/node /repo/dist/src/cli/main.js --server';
  const STOPPING = { pid: 222, port: 5555, credential: CREDENTIAL, stopping: true };
  const WARN = '⚠ the asha daemon (pid 222) is stopping; waiting for it to stop\n';
  /** A process table whose every pid runs `command`: each pid it is asked about recorded. */
  const commandOf = (command: string | null) => {
    const asked: number[] = [];
    return {
      asked,
      processCommand: (pid: number) => {
        asked.push(pid);
        return Promise.resolve(command);
      },
    };
  };

  it('parseDaemonFile accepts stopping: true and refuses any other value of it', () => {
    expect(parseDaemonFile(JSON.stringify(STOPPING))).toEqual(STOPPING);
    expect(parseDaemonFile(JSON.stringify({ pid: 222, port: 5555, credential: CREDENTIAL }))).toEqual({
      pid: 222,
      port: 5555,
      credential: CREDENTIAL,
    });
    for (const value of ['yes', false, 1])
      expect(parseDaemonFile(JSON.stringify({ ...STOPPING, stopping: value }))).toBe(
        `stopping is not true (${JSON.stringify(value)})`,
      );
  });

  it('--status prints stopping (pid) and exits 1 for a live asha daemon whose file says stopping, asking it nothing', async () => {
    const f = new FakeFetch(() => json(200, health));
    const asked: number[] = [];
    const { ctx, home, io } = await context({
      fetch: f.fetch,
      processCommand: (pid) => {
        asked.push(pid);
        return Promise.resolve(DAEMON);
      },
    });
    await writeDaemonFile(home, 5555, STOPPING);
    expect(await runCli(['--status'], ctx)).toBe(EXIT.failed);
    expect([io.out, io.err, f.requests, asked]).toEqual([['stopping (pid 222)\n'], [], [], [222]]);
  });

  it('--status finds it stopping by a 503 with reason stopping, and not by a 503 without one', async () => {
    for (const [body, out, looked] of [
      // The 503 says stopping: its pid is checked alive, and an asha daemon.
      [{ error: 'the daemon is stopping', reason: 'stopping' }, 'stopping (pid 222)\n', [222]],
      // It does not: no process is asked about.
      [{ error: 'the daemon is stopping' }, 'not running\n', []],
    ] as const) {
      const alive = livesFor(Number.POSITIVE_INFINITY);
      const table = commandOf(DAEMON);
      const { ctx, home, io } = await context({
        fetch: new FakeFetch(() => json(503, body)).fetch,
        isAlive: alive.isAlive,
        processCommand: table.processCommand,
      });
      await writeDaemonFile(home, 5555);
      expect(await runCli(['--status'], ctx)).toBe(EXIT.failed);
      expect([io.out, io.err, alive.checked, table.asked]).toEqual([[out], [], looked, looked]);
    }
  });

  it('a file saying stopping whose pid is dead, or is not an asha daemon, is absent: not running', async () => {
    // A dead pid is not asked its command; a live one is, and is no asha daemon.
    for (const [lives, command, asked] of [
      [0, DAEMON, []],
      [Number.POSITIVE_INFINITY, '/usr/bin/vim notes.txt', [222]],
      [Number.POSITIVE_INFINITY, null, [222]],
    ] as const) {
      const alive = livesFor(lives);
      const table = commandOf(command);
      const { ctx, home, io } = await context({ isAlive: alive.isAlive, processCommand: table.processCommand });
      await writeDaemonFile(home, 5555, STOPPING);
      expect(await runCli(['--status'], ctx)).toBe(EXIT.failed);
      expect([io.out, io.err, alive.checked, table.asked]).toEqual([['not running\n'], [], [222], asked]);
    }
  });

  it('--stop sends a stopping daemon no signal, waits for its pid, and prints stopped (pid)', async () => {
    const alive = livesFor(3);
    const table = commandOf(DAEMON);
    const { ctx, home, io, killed, clock } = await context({
      isAlive: alive.isAlive,
      processCommand: table.processCommand,
    });
    await writeDaemonFile(home, 5555, STOPPING);
    expect(await runCli(['--stop'], ctx)).toBe(EXIT.ok);
    expect([io.out, io.err, killed]).toEqual([['stopped (pid 222)\n'], [], []]);
    // Found stopping (one check, one command), then polled every pollMs until its pid was gone (debt-paydown R16).
    expect([alive.checked, table.asked, clock.slept]).toEqual([[222, 222, 222, 222], [222], [1, 1]]);
  });

  it('--stop gives up after serverStopMs with the still-running line, exit 1, still sending no signal', async () => {
    const alive = livesFor(Number.POSITIVE_INFINITY);
    const table = commandOf(DAEMON);
    const { ctx, home, io, killed, clock } = await context({
      isAlive: alive.isAlive,
      processCommand: table.processCommand,
    });
    await writeDaemonFile(home, 5555, STOPPING);
    expect(await runCli(['--stop'], ctx)).toBe(EXIT.failed);
    expect([io.out, io.err, killed]).toEqual([
      [],
      ['✗ daemon pid 222 is still running 200 ms after this --stop began waiting for its stop\n'],
      [],
    ]);
    // serverStopMs of the CLI's clock waited, in 200 polls of pollMs: the check that found it stopping, one before
    // each sleep, and one at the bound.
    expect([alive.checked, table.asked, clock.slept]).toEqual([times(202, 222), [222], times(200, 1)]);
  });

  it('a message command says the daemon is stopping (without --verbose), waits, then starts one as if none ran', async () => {
    const log: string[] = [];
    const alive = livesFor(2);
    const t = await context({
      isAlive: (pid) => {
        log.push(`isAlive ${String(pid)}`);
        return alive.isAlive(pid);
      },
      processCommand: (pid) => {
        log.push(`processCommand ${String(pid)}`);
        return Promise.resolve(DAEMON);
      },
      sleep: (ms) => {
        log.push(`sleep ${String(ms)}`);
        return t.clock.sleep(ms);
      },
      stderr: (text) => log.push(`stderr ${text}`),
      spawnServer: (paths, env) => {
        log.push(`spawnServer ${paths.home} ${JSON.stringify(env)}`);
        return Promise.resolve(222);
      },
    });
    await writeDaemonFile(t.home, 5555, STOPPING);
    expect(await runCli(['to=everyone', 'message=hi'], t.ctx)).toBe(EXIT.failed);
    // The warning, then the wait: polled every pollMs until the pid is gone; then the start, as if none ran. The
    // spawned daemon (the stub's pid 222, dead) never rewrites the file, so the start's first poll finds it gone.
    expect(log).toEqual([
      'isAlive 222',
      'processCommand 222',
      `stderr ${WARN}`,
      'isAlive 222',
      'sleep 1',
      'isAlive 222',
      `spawnServer ${t.home} ${JSON.stringify({ ASHA_HOME: t.home })}`,
      'sleep 1',
      'isAlive 222',
      'isAlive 222',
      'isAlive 222',
      `stderr ✗ the daemon exited during startup; see ${join(t.home, 'logs', 'server.log')}\n`,
    ]);
    expect(t.killed).toEqual([]);
  });

  it('past serverStopMs every other command fails naming the log and the file, starting nothing', async () => {
    for (const argv of [
      ['to=everyone', 'message=hi'],
      ['--launch', 'recipe=r'],
      ['--watch'],
      ['--list-state'],
      ['--reset-state', 'channel=c', 'name=r'],
      ['--approve', 'id=0123456789abcdef', '--yes'],
      ['--enable-module', 'id=m', 'conversation=1', 'day=1', 'month=1'],
      ['--uninstall-module', 'id=m', '--yes'],
    ]) {
      const alive = livesFor(Number.POSITIVE_INFINITY);
      const table = commandOf(DAEMON);
      const { ctx, home, io, spawned, killed, clock } = await context({
        isAlive: alive.isAlive,
        processCommand: table.processCommand,
      });
      await writeDaemonFile(home, 5555, STOPPING);
      expect(await runCli(argv, ctx), argv.join(' ')).toBe(EXIT.failed);
      expect(io.out, argv.join(' ')).toEqual([]);
      expect(io.err, argv.join(' ')).toEqual([
        WARN,
        `✗ the asha daemon (pid 222) was still stopping after 200 ms; see ${join(home, 'logs', 'daemon.jsonl')}, and if no asha daemon runs for this home, remove ${join(home, 'daemon.json')}\n`,
      ]);
      // It waited serverStopMs of the CLI's clock, polling the pid every pollMs (the check that found it stopping, one
      // before each sleep, one at the bound), and sent the stopping daemon nothing.
      expect([spawned, killed, alive.checked, table.asked, clock.slept], argv.join(' ')).toEqual([
        [],
        [],
        times(202, 222),
        [222],
        times(200, 1),
      ]);
    }
  });

  it("a start's poll treats a stopping daemon as not yet up, and returns the daemon that then answers", async () => {
    const f = new FakeFetch(() => json(200, { ...health, pid: 333 }));
    const { ctx, home, io, spawned, killed, clock } = await context({
      fetch: f.fetch,
      isAlive: (pid) => pid === 222 || pid === 333,
      processCommand: () => Promise.resolve(DAEMON),
      spawnServer: async (paths, env) => {
        spawned.push({ home: paths.home, env });
        // The file a stopping daemon of this home still holds, then the new daemon's after a few polls.
        await writeDaemonFile(paths.home, 5555, STOPPING);
        return 333;
      },
      // The CLI's clock moves on each sleep; the third writes the new daemon's file.
      sleep: async (ms) => {
        await clock.sleep(ms);
        if (clock.slept.length === 3)
          await writeDaemonFile(home, 6666, { pid: 333, port: 6666, credential: CREDENTIAL });
      },
      timing: {
        serverStartMs: 5_000,
        serverStopMs: 200,
        streamIdleMs: 200,
        pollMs: 1,
        uploadAnswerMs: 260_000,
        downloadIdleMs: 30_000,
      },
    });
    expect(await runCli(['--status'], ctx)).toBe(EXIT.failed);
    // No daemon file yet: --status finds none, and starts nothing.
    expect([io.out, io.err, spawned]).toEqual([['not running\n'], [], []]);
    // A message command starts one and waits through the stopping file.
    const code = await runCli(['--launch', 'recipe=r'], ctx);
    expect(spawned).toEqual([{ home, env: { ASHA_HOME: home } }]);
    // Two polls found the stopping file (not yet up, and no signal sent it); the third, the new daemon.
    expect([clock.slept, killed]).toEqual([[1, 1, 1], []]);
    // It reached the new daemon: its health, then the launch (which this fake answers as JSON, so the launch fails).
    expect(code).toBe(EXIT.failed);
    expect(sent(f.requests)).toEqual([
      healthCheck(6666),
      postOf('/v1/agents', { recipe: 'r', channel: 'main', followResent: true }, 6666),
    ]);
    // Neither the start's bound nor a death during startup: the one line is the launch's JSON answer, no ⚠ for the
    // stopping file a start's poll waits through.
    expect([io.out, io.err]).toEqual([
      ['not running\n'],
      [
        '✗ the daemon answered the launch with application/json, not text/event-stream: it runs a different build than this asha. Run asha --stop to use this build.\n',
      ],
    ]);
  });
});

describe("the daemon's lifetime from its environment (docs/plans/archive/idle-shutdown.md R3, R4, R6; A4, A6)", () => {
  it('the daemon the auto-start spawns never stops for idleness: thirty idle days on a fake clock, no stop (R3 as amended 2026-12-05)', async () => {
    const { ctx, home, io, spawned, clock } = await context({ isAlive: () => false });
    expect(await runCli(['--watch'], ctx)).toBe(EXIT.failed);
    // The lifetime the spawned daemon's environment gives it, run idle on a manual schedule and a clock moved by hand.
    const env = present(spawned[0], 'the spawn').env;
    const schedule = new ManualSchedule();
    let now = 1_000_000;
    const stops: LifetimeStop[] = [];
    const lifetime = new DaemonLifetime({
      options: lifetimeFrom(env, () => true),
      schedule: schedule.schedule,
      now: () => now,
      busy: () => false,
      unloadIdle: () => Promise.resolve([]),
      running: () => true,
      requestStop: (stop) => stops.push(stop),
      logger: new RecordingLogger(),
    });
    lifetime.start();
    const days = 30;
    for (let i = 0; i < (days * 86_400_000) / LIFETIME_CHECK_MS; i += 1) {
      now += LIFETIME_CHECK_MS;
      schedule.fire();
    }
    expect([stops, schedule.pending(), now - 1_000_000]).toEqual([[], [LIFETIME_CHECK_MS], 2_592_000_000]);
    // One spawn, for this home, with this command's environment as it is; the start's first poll finds it dead.
    expect([spawned, clock.slept]).toEqual([[{ home, env: { ASHA_HOME: home } }], [1]]);
    expect([io.out, io.err]).toEqual([
      [],
      [`✗ the daemon exited during startup; see ${join(home, 'logs', 'server.log')}\n`],
    ]);
  });

  /**
   * `asha --server` under `env`, on a process table where pid 4242 alone is a process of this user: its exit code,
   * stderr, the lifetime it gave startDaemon if it got that far, and each pid it asked the process table about.
   */
  async function serve(env: NodeJS.ProcessEnv) {
    const asked: number[] = [];
    const server = serverFakes();
    const t = await context({
      processRunning: (pid) => {
        asked.push(pid);
        return pid === 4242;
      },
      ...server.over,
      // SIGTERM, sent once --server has subscribed.
      shutdownSignals: (listener) => {
        queueMicrotask(() => {
          listener('SIGTERM');
        });
        return () => undefined;
      },
    });
    const code = await runCli(['--server'], { ...t.ctx, env: { ...t.ctx.env, ...env } });
    return {
      code,
      out: t.io.out,
      err: t.io.err,
      home: t.home,
      lifetimes: server.daemons.map((props) => props.lifetime),
      loggers: server.loggers.map((made) => made.home),
      asked,
      server,
    };
  }

  /**
   * A --server run that started its daemon: its one line, one logger and one dependencies made for its home, the
   * whole props it handed startDaemon with `lifetime`, and the SIGTERM handed to the stop trigger.
   */
  function expectServed(run: Awaited<ReturnType<typeof serve>>, lifetime: LifetimeOptions) {
    const { logger } = present(run.server.loggers[0], 'the logger --server made');
    expect([run.code, run.out, run.err, run.loggers]).toEqual([
      EXIT.ok,
      [`asha 9.9.9 serving on 127.0.0.1:7777 (pid 111); home ${run.home}\n`],
      [],
      [run.home],
    ]);
    expect([run.server.dependencies, run.server.daemons, run.server.stops]).toEqual([
      [{ paths: harnessPaths({ ASHA_HOME: run.home }), logger }],
      [daemonProps(run.home, logger, lifetime)],
      [{ source: 'signal', signal: 'SIGTERM' }],
    ]);
    // The exit guard, armed once, with the daemon's logger, after the stop (src/daemon/exit-hold.ts).
    expect(run.server.held).toEqual([{ logger, stops: 1 }]);
  }

  it("--server arms the exit guard when its daemon's stop fails too, and the stop's failure is still thrown", async () => {
    const server = serverFakes();
    const failure = new Error('the reclaim failed');
    const t = await context({
      ...server.over,
      startDaemon: (props) => {
        server.daemons.push(props);
        let fail!: (error: Error) => void;
        const stopped = new Promise<void>((_resolve, reject) => (fail = reject));
        return Promise.resolve({
          port: 7777,
          // The stop fails once asked for: the guard must be armed after that, not before.
          requestStop: (source) => {
            server.stops.push(source);
            fail(failure);
          },
          stopped,
          stop: () => Promise.resolve(),
          bootEnsured: Promise.resolve(),
        });
      },
      shutdownSignals: (listener) => {
        queueMicrotask(() => {
          listener('SIGTERM');
        });
        return () => undefined;
      },
    });
    await expect(runCli(['--server'], t.ctx)).rejects.toBe(failure);
    const { logger } = present(server.loggers[0], 'the logger --server made');
    expect(server.held).toEqual([{ logger, stops: 1 }]);
  });

  it('without the variables --server never stops for idleness, and unloads models after 15 idle minutes (R4)', async () => {
    const run = await serve({});
    expectServed(run, { modelIdleMs: 900_000 });
    expect(run.asked).toEqual([]);
  });

  it('--server takes each variable it is given', async () => {
    const run = await serve({
      ASHA_MODEL_IDLE_MS: '86400000',
      ASHA_EXIT_WITH_PID: '4242',
    });
    expectServed(run, { modelIdleMs: 86_400_000, exitWithPid: 4242 });
    expect(run.asked).toEqual([4242]);
  });

  it.each([
    // Removed with the idle stop (R4 as amended 2026-12-05): refused whatever its value, valid ones included.
    [
      { ASHA_IDLE_EXIT_MS: '1800000' },
      'ASHA_IDLE_EXIT_MS is removed: the daemon never stops itself for idleness; unset it (it is set to "1800000")',
      [],
    ],
    [
      { ASHA_IDLE_EXIT_MS: '', ASHA_EXIT_WITH_PID: '4242' },
      'ASHA_IDLE_EXIT_MS is removed: the daemon never stops itself for idleness; unset it (it is set to "")',
      [],
    ],
    [{ ASHA_MODEL_IDLE_MS: 'soon' }, 'ASHA_MODEL_IDLE_MS="soon" is not a positive whole number', []],
    [{ ASHA_EXIT_WITH_PID: '12.5' }, 'ASHA_EXIT_WITH_PID="12.5" is not a positive whole number', []],
    // A whole number the process table says is no process of this user: asked once, and refused.
    [{ ASHA_EXIT_WITH_PID: '1' }, 'ASHA_EXIT_WITH_PID=1 names no running process of this user', [1]],
  ])('--server refuses %j before anything starts, naming it, and exits 1', async (env, message, asked) => {
    const run = await serve(env);
    expect([run.code, run.err, run.lifetimes, run.loggers, run.asked, run.server.held]).toEqual([
      EXIT.failed,
      [`✗ ${message}\n`],
      [],
      [],
      asked,
      // No daemon started: no guard is armed.
      [],
    ]);
  });

  // Which pids no process holds (ESRCH) is processRunning's to tell (tests/unit/lifetime.test.ts); this is lifetimeFrom's
  // own part: asking its running check about the pid, and refusing it by name when the check says no.
  it('lifetimeFrom refuses a pid its running check says is gone, naming it, having asked about that pid alone', () => {
    const asked: number[] = [];
    const running = (pid: number) => {
      asked.push(pid);
      return false;
    };
    expect(() => lifetimeFrom({ ASHA_EXIT_WITH_PID: '4242' }, running)).toThrow(
      new LifetimeEnvInvalid('ASHA_EXIT_WITH_PID=4242 names no running process of this user'),
    );
    expect(asked).toEqual([4242]);
  });
});

// docs/plans/archive/persistent-macos.md R12, R13, R19 (A12, A13): launchd starts a job again after any exit but 0.
describe('asha --server started by launchd', () => {
  const LABEL = 'launchd:ai.simplyautonomous.asha.0a1b2c3d';
  /** `asha --server` as launchd runs it, or as a person does, `signals` sent to it once it listens, its stop failing or not. */
  async function serve(options: {
    readonly signals: readonly string[];
    readonly supervisor?: string;
    readonly stopFails?: boolean;
    readonly startFails?: boolean;
    readonly starts?: number;
    /** SIGTERM comes while the daemon starts, its daemon.json written, rather than once it has. */
    readonly early?: boolean;
  }) {
    const server = serverFakes();
    const logger = new RecordingLogger();
    const failure = new Error('the reclaim failed');
    /** The server's own handler, once it listens: without one a SIGTERM ends the process, which launchd starts again. */
    const handler: { sigterm?: () => void } = {};
    const t = await context({
      ...server.over,
      createLogger: () => logger,
      now: () => 1_796_979_600_000,
      startDaemon: (props) => {
        server.daemons.push(props);
        if (options.startFails === true) return Promise.reject(failure);
        if (options.early === true) present(handler.sigterm, 'a SIGTERM handler while the daemon starts')();
        let end!: () => void;
        const stopped = new Promise<void>((resolve, reject) => {
          end = () => {
            if (options.stopFails === true) reject(failure);
            else resolve();
          };
        });
        return Promise.resolve({
          port: 7777,
          requestStop: (source) => {
            server.stops.push(source);
            // The stop settles once every signal has come.
            if (server.stops.length === options.signals.length) end();
          },
          stopped,
          stop: () => Promise.resolve(),
          bootEnsured: Promise.resolve(),
        });
      },
      shutdownSignals: (listener) => {
        handler.sigterm = () => {
          listener('SIGTERM');
        };
        if (options.early !== true)
          setImmediate(() => {
            if (options.signals[0] === 'SIGTERM') listener('SIGTERM');
          });
        return () => undefined;
      },
    });
    const ctx: CliContext = {
      ...t.ctx,
      env: { ...t.ctx.env, ...(options.supervisor === undefined ? {} : { ASHA_SUPERVISOR: options.supervisor }) },
      service: {
        ...t.ctx.service,
        restartSignal: (listener) => {
          setImmediate(() => {
            if (options.signals.includes('SIGUSR2')) listener();
          });
          return () => undefined;
        },
      },
    };
    const paths = harnessPaths({ ASHA_HOME: t.home });
    if (options.starts !== undefined) await writeFile(paths.serviceStarts, '1796979600\n'.repeat(options.starts));
    await writeFile(paths.serviceGaveUp, '');
    const code = await runCli(['--server'], ctx).catch((error: unknown) => error);
    const left = (await readdir(t.home)).filter((name) => name.startsWith('service-')).sort(byCodeUnit);
    return { code, left, failure, logger, server };
  }

  it.each([
    ['a stop', ['SIGTERM'], false, 0],
    ['a stop whose clean-up fails, which launchd must not undo', ['SIGTERM'], true, 0],
    ['a restart', ['SIGUSR2'], false, 75],
    ['a restart whose clean-up fails', ['SIGUSR2'], true, 75],
    ['a restart asked of a server already stopping, which does not bring it back', ['SIGTERM', 'SIGUSR2'], false, 0],
  ])('%s', async (_, signals, stopFails, code) => {
    const run = await serve({ signals, stopFails, supervisor: LABEL, starts: 3 });
    expect(run.code).toBe(code);
    expect(run.server.stops).toEqual(signals.map((signal) => ({ source: 'signal', signal })));
    // The daemon is told who started it; the count of starts is over, and the mark of an earlier loop with it.
    expect(run.server.daemons.map((props) => props.startedBy)).toEqual([LABEL]);
    expect(run.left).toEqual([]);
    expect(run.server.held).toHaveLength(1);
  });

  it('a stop that comes while it starts is kept until it can stop, and is a stop', async () => {
    const run = await serve({ signals: ['SIGTERM'], early: true, supervisor: LABEL, starts: 3 });
    expect([run.code, run.server.stops, run.left]).toEqual([0, [{ source: 'signal', signal: 'SIGTERM' }], []]);
  });

  it('a start that fails is a failure, counted, whatever an earlier loop left', async () => {
    const run = await serve({ signals: [], startFails: true, supervisor: LABEL, starts: 3 });
    expect(run.code).toBe(run.failure);
    expect(run.left).toEqual(['service-gave-up', 'service-starts']);
  });

  it('the sixth start in 300 s starts nothing and exits 0, which ends the loop', async () => {
    const run = await serve({ signals: [], supervisor: LABEL, starts: 6 });
    expect([run.code, run.server.daemons, run.left]).toEqual([0, [], ['service-gave-up']]);
    expect(run.logger.events('error')).toEqual(['daemon.restart_intensity_exceeded']);
  });

  it('started by a person: the failure of a stop is thrown as ever, nothing counted, SIGUSR2 not listened to', async () => {
    const run = await serve({ signals: ['SIGTERM'], stopFails: true, starts: 6 });
    expect(run.code).toBe(run.failure);
    expect(run.server.daemons.map((props) => 'startedBy' in props)).toEqual([false]);
    expect(run.left).toEqual(['service-gave-up', 'service-starts']);
  });
});

describe('asha --run-workflow (docs/plans/archive/workflows.md R3; A3)', () => {
  const WORKFLOW = {
    name: 'mug',
    title: 'A mug',
    team: 'image_generation',
    to: 'director-1',
    prompt: 'a blue mug',
    end: 'stop',
  } as const;
  const listing = (workflows: unknown[]) => json(200, { shipped: true, workflows });
  const stream = (events: unknown[]) => new Response(events.map((e) => wire(e)).join(''), SSE_OK);
  const launched = (channel: string) => [
    { type: 'member', name: 'director', recipe: 'director' },
    { type: 'launched', agent: { handle: 'director-1', channel, recipe: 'director', image: 'i' } },
    { type: 'team_launched', team: 'image_generation', agents: [] },
  ];
  const replied = (channel: string, asks = false) => [
    { type: 'posted', message: msg({ channel, to: 'director-1', text: 'a blue mug' }), working: ['director-1'] },
    {
      type: 'message',
      message: msg({
        id: 'm2',
        channel,
        conversation: 'm1',
        user: 'olga',
        from: 'director-1',
        to: 'olga',
        kind: 'output',
        text: asks ? 'Which blue?' : 'Here is your mug.',
        ...(asks ? { asks: true } : {}),
      }),
      working: [],
    },
  ];
  const stopped = (channel: string) => [
    { type: 'stopping', channel, handles: ['director-1'] },
    { type: 'agent_stopped', handle: 'director-1' },
    { type: 'stopped', channel, handles: ['director-1'], modelServers: [] },
  ];
  /** A daemon answering the listing, the launch, the message and the stop from the scripts given; the channel kept. */
  function daemon(
    props: {
      workflows?: unknown[];
      launch?: (channel: string, init: RequestInit | undefined) => Response | Promise<Response>;
      message?: (channel: string, init: RequestInit | undefined) => Response | Promise<Response>;
      stop?: (channel: string) => Response;
    } = {},
  ) {
    let channel = '';
    const f = new FakeFetch((url, init) => {
      if (url.endsWith(Routes.health)) return json(200, health);
      if (url.includes(Routes.workflows)) return listing(props.workflows ?? [WORKFLOW]);
      const body = JSON.parse(bodyOf({ init })) as { channel: string };
      channel = body.channel;
      if (url.endsWith(Routes.agents)) return props.launch?.(channel, init) ?? stream(launched(channel));
      if (url.endsWith(Routes.conversations)) return props.message?.(channel, init) ?? stream(replied(channel));
      if (url.endsWith(Routes.channelStop)) return props.stop?.(channel) ?? stream(stopped(channel));
      throw new Error(`unexpected ${url}`);
    });
    return { f, channel: () => channel };
  }
  const listed = {
    method: 'GET',
    url: `http://127.0.0.1:5555${Routes.workflows}?all=1`,
    type: null,
    authorization: `Bearer ${CREDENTIAL}`,
    body: undefined,
    withSignal: true,
  };
  /** The run's requests: each step, as the command of its own name does, finds the daemon first (its health). */
  const asked = (channel: string, stop: boolean) => [
    healthCheck(),
    listed,
    healthCheck(),
    postOf(Routes.agents, { team: 'image_generation', channel, followResent: true }),
    healthCheck(),
    postOf(Routes.conversations, { channel, to: 'director-1', user: 'olga', message: 'a blue mug' }),
    ...(stop ? [healthCheck(), postOf(Routes.channelStop, { channel, source: 'cli' })] : []),
  ];
  /** The run's channel, from its first line: `<name>-<8 hex>`. */
  const channelOf = (out: readonly string[]): string => {
    const match = /^workflow mug: team image_generation on channel (mug-[0-9a-f]{8})\n$/.exec(out[0] ?? '');
    return present(match?.[1], `the first line names the channel: ${JSON.stringify(out)}`);
  };

  it('under "stop": the listing, the launch on the run’s channel, the prompt as the user, the stop; exit 0', async () => {
    const d = daemon();
    const { ctx, home, io } = await context({ fetch: d.f.fetch });
    await writeDaemonFile(home, 5555);
    expect(await runCli(['--run-workflow', 'name=mug'], ctx)).toBe(EXIT.ok);
    const channel = channelOf(io.out);
    expect(d.channel()).toBe(channel);
    expect([io.out, io.err, sent(d.f.requests)]).toEqual([
      [
        `workflow mug: team image_generation on channel ${channel}\n`,
        'director-1\n',
        'Here is your mug.\n',
        'stopped director-1\n',
      ],
      [],
      asked(channel, true),
    ]);
  });

  it('rung=: the team launch carries the rungs (docs/plans/archive/model-ladder.md R9, A9)', async () => {
    const d = daemon();
    const { ctx, home } = await context({ fetch: d.f.fetch });
    await writeDaemonFile(home, 5555);
    expect(await runCli(['--run-workflow', 'name=mug', 'rung=coding:mid-model'], ctx)).toBe(EXIT.ok);
    const launchPost = sent(d.f.requests).find((r) => r.url.endsWith(Routes.agents));
    expect(launchPost?.body).toEqual({
      team: 'image_generation',
      channel: d.channel(),
      followResent: true,
      rungs: { coding: 'mid-model' },
    });
  });

  it('under "stay": no stop, and the stay line; user= is the message’s user', async () => {
    const d = daemon({ workflows: [{ ...WORKFLOW, end: 'stay' }] });
    const { ctx, home, io } = await context({ fetch: d.f.fetch });
    await writeDaemonFile(home, 5555);
    expect(await runCli(['--run-workflow', 'name=mug', 'user=alice'], ctx)).toBe(EXIT.ok);
    const channel = channelOf(io.out);
    expect([io.out.slice(1), io.err, sent(d.f.requests)]).toEqual([
      [
        'director-1\n',
        'Here is your mug.\n',
        `its agents stay online on channel ${channel}; asha --stop channel=${channel} ends them\n`,
      ],
      [],
      [
        healthCheck(),
        listed,
        healthCheck(),
        postOf(Routes.agents, { team: 'image_generation', channel, followResent: true }),
        healthCheck(),
        postOf(Routes.conversations, { channel, to: 'director-1', user: 'alice', message: 'a blue mug' }),
      ],
    ]);
  });

  it('a reply that asks: the team stays to hear the answer, nothing stopped', async () => {
    const d = daemon({ message: (channel) => stream(replied(channel, true)) });
    const { ctx, home, io } = await context({ fetch: d.f.fetch });
    await writeDaemonFile(home, 5555);
    expect(await runCli(['--run-workflow', 'name=mug'], ctx)).toBe(EXIT.ok);
    const channel = channelOf(io.out);
    expect([io.out.slice(1), io.err, sent(d.f.requests)]).toEqual([
      [
        'director-1\n',
        'Which blue?\n',
        `its agents stay online on channel ${channel} to hear your answer; asha --stop channel=${channel} ends them\n`,
      ],
      [`? director-1 is waiting for your answer: asha channel=${channel} user=olga conversation=m1 message="…"\n`],
      asked(channel, false),
    ]);
  });

  it('a failed launch: no message, the stop sent and silent on nothing left; exit 1', async () => {
    const d = daemon({
      launch: () => stream([{ type: 'error', reason: 'agent_start', detail: 'member "director" did not start' }]),
      stop: () => json(404, { error: 'no agent', reason: 'unknown_channel' }),
    });
    const { ctx, home, io } = await context({ fetch: d.f.fetch });
    await writeDaemonFile(home, 5555);
    expect(await runCli(['--run-workflow', 'name=mug'], ctx)).toBe(EXIT.failed);
    const channel = channelOf(io.out);
    expect([io.out.slice(1), io.err, sent(d.f.requests)]).toEqual([
      [],
      ['✗ agent_start: member "director" did not start\n'],
      [
        healthCheck(),
        listed,
        healthCheck(),
        postOf(Routes.agents, { team: 'image_generation', channel, followResent: true }),
        healthCheck(),
        postOf(Routes.channelStop, { channel, source: 'cli' }),
      ],
    ]);
  });

  it('a message that fails: its code, and the stop still sent', async () => {
    const d = daemon({
      message: (channel) =>
        stream([
          { type: 'posted', message: msg({ channel }), working: ['director-1'] },
          { type: 'error', reason: 'internal', detail: 'boom' },
        ]),
    });
    const { ctx, home, io } = await context({ fetch: d.f.fetch });
    await writeDaemonFile(home, 5555);
    expect(await runCli(['--run-workflow', 'name=mug'], ctx)).toBe(EXIT.failed);
    const channel = channelOf(io.out);
    expect([io.out.slice(1), io.err, sent(d.f.requests)]).toEqual([
      ['director-1\n', 'stopped director-1\n'],
      ['✗ internal: boom\n'],
      asked(channel, true),
    ]);
  });

  it('an interrupt during the message: the line, the stop, exit 130', async () => {
    let signal: ((s: ShutdownSignal) => void) | undefined;
    let unsubscribed = 0;
    const d = daemon({
      message: (_channel, init) => {
        const hung = hangUntilAborted(init);
        signal?.('SIGINT');
        return hung;
      },
    });
    const { ctx, home, io } = await context({
      fetch: d.f.fetch,
      shutdownSignals: (listener) => {
        signal = listener;
        return () => {
          unsubscribed += 1;
        };
      },
    });
    await writeDaemonFile(home, 5555);
    expect(await runCli(['--run-workflow', 'name=mug'], ctx)).toBe(EXIT.interrupted);
    const channel = channelOf(io.out);
    expect([io.out.slice(1), io.err, sent(d.f.requests), unsubscribed]).toEqual([
      ['director-1\n', 'stopped director-1\n'],
      [`✗ workflow mug interrupted: stopping its team on channel ${channel}\n`],
      asked(channel, true),
      1,
    ]);
  });

  // R1-DESIGN-003 (the code review of text-to-image step 4): the launch read only its own idle timer, so an interrupt
  // during it did nothing until the launch ended.
  it('an interrupt during the launch: the line, no message, the stop, exit 130', async () => {
    let signal: ((s: ShutdownSignal) => void) | undefined;
    let unsubscribed = 0;
    const d = daemon({
      launch: (_channel, init) => {
        const hung = hangUntilAborted(init);
        signal?.('SIGINT');
        return hung;
      },
    });
    const { ctx, home, io } = await context({
      fetch: d.f.fetch,
      shutdownSignals: (listener) => {
        signal = listener;
        return () => {
          unsubscribed += 1;
        };
      },
      // The stream's idle bound far past the test's own: only the interrupt can end the launch.
      timing: {
        serverStartMs: 200,
        serverStopMs: 200,
        streamIdleMs: 600_000,
        pollMs: 1,
        uploadAnswerMs: 260_000,
        downloadIdleMs: 30_000,
      },
    });
    await writeDaemonFile(home, 5555);
    expect(await runCli(['--run-workflow', 'name=mug'], ctx)).toBe(EXIT.interrupted);
    const channel = channelOf(io.out);
    expect([io.out.slice(1), io.err, sent(d.f.requests), unsubscribed]).toEqual([
      ['stopped director-1\n'],
      [`✗ workflow mug interrupted: stopping its team on channel ${channel}\n`],
      [
        healthCheck(),
        listed,
        healthCheck(),
        postOf(Routes.agents, { team: 'image_generation', channel, followResent: true }),
        healthCheck(),
        postOf(Routes.channelStop, { channel, source: 'cli' }),
      ],
      1,
    ]);
  });

  // The studio's wf-t2i-a of 2026-11-05: a fresh daemon still installing the team's host pack listed the workflow as a
  // problem, and the run exited 1 after 2.7 s — while a run is a launch, which waits for the install
  // (host-pack-auto-install R6, R3).
  it('its pack being installed: the wait said, the launch held by the daemon until the install ends, then the prompt and the stop; exit 0', async () => {
    const installing = 'team image_generation: its pack image_generation is being installed: …';
    const outcomes: unknown[] = [];
    const channels: string[] = [];
    for (const verbose of [false, true]) {
      const install = Promise.withResolvers<undefined>();
      const launchAsked = Promise.withResolvers<undefined>();
      const encoder = new TextEncoder();
      // The daemon's launch, held at its gate as the boot's host stage holds it: one progress line, then nothing
      // until the install ends, then the team's members online.
      const d = daemon({
        workflows: [{ ...WORKFLOW, installing }],
        launch: (channel) => {
          launchAsked.resolve(undefined);
          return new Response(
            new ReadableStream<Uint8Array>({
              async start(controller) {
                controller.enqueue(
                  encoder.encode(wire({ type: 'phase', phase: 'modules', detail: '› python o1: building its venv' })),
                );
                await install.promise;
                for (const event of launched(channel)) controller.enqueue(encoder.encode(wire(event)));
                controller.close();
              },
            }),
            SSE_OK,
          );
        },
      });
      const { ctx, home, io } = await context({ fetch: d.f.fetch });
      await writeDaemonFile(home, 5555);
      let code: number | undefined;
      const run = runCli([...(verbose ? ['--verbose'] : []), '--run-workflow', 'name=mug'], ctx).then(
        (exit) => (code = exit),
      );
      await launchAsked.promise;
      // The held launch's progress read (with --verbose, printed) before the install ends.
      await vi.waitFor(() => {
        expect(io.err).toHaveLength(verbose ? 2 : 1);
      });
      // A turn of the loop, then held: the launch is the run's last request, nothing sent to the member before the
      // install ends.
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
      const whileHeld = [code, sent(d.f.requests).at(-1)];
      install.resolve(undefined);
      await run;
      const channel = channelOf(io.out);
      channels.push(channel);
      expect(whileHeld).toEqual([
        undefined,
        postOf(Routes.agents, { team: 'image_generation', channel, followResent: true }),
      ]);
      outcomes.push([code, io.out, io.err, sent(d.f.requests)]);
    }
    const waits = `› workflow mug: ${installing}; its launch waits for the install (--verbose shows its progress)\n`;
    expect(outcomes).toEqual(
      [false, true].map((verbose, i) => {
        const channel = present(channels[i], 'the run’s channel');
        return [
          EXIT.ok,
          [
            `workflow mug: team image_generation on channel ${channel}\n`,
            'director-1\n',
            'Here is your mug.\n',
            'stopped director-1\n',
          ],
          // The wait said always; the install's progress, as --launch prints it, with --verbose (and the launch's,
          // the message's and the stop's own progress after it).
          verbose
            ? [
                waits,
                '› modules: › python o1: building its venv\n',
                '› member director (recipe director)\n',
                `› user-1 → director-1 on ${channel}: a blue mug\n`,
                '› output director-1 → olga:\n',
                `› stopping director-1 on channel ${channel}\n`,
              ]
            : [waits],
          asked(channel, true),
        ];
      }),
    );
  });

  it.each([
    [
      'not installed',
      'its pack image_generation is not installed: asha --install-module path=modules/image_generation --yes installs it',
    ],
    [
      'could not be installed',
      'its pack image_generation could not be installed: model hidream-o1-image: the Hub did not answer: asha --install-module path=modules/image_generation --yes installs it (docs/plans/archive/host-pack-auto-install.md R5)',
    ],
  ])('its pack %s: refused, exit 1, nothing launched (host-pack-auto-install R5, R6)', async (_, why) => {
    const d = daemon({ workflows: [{ name: 'mug', problem: `team image_generation: ${why}` }] });
    const { ctx, home, io } = await context({ fetch: d.f.fetch });
    await writeDaemonFile(home, 5555);
    expect(await runCli(['--run-workflow', 'name=mug'], ctx)).toBe(EXIT.failed);
    expect([io.out, io.err, sent(d.f.requests)]).toEqual([
      [],
      [`✗ workflow mug cannot run: team image_generation: ${why}\n`],
      [healthCheck(), listed],
    ]);
  });

  it('a name not listed: exit 1, naming those listed; a listed problem: exit 1, printing it; nothing launched', async () => {
    const d = daemon({ workflows: [{ name: 'broken', problem: 'it holds no workflow.json' }, WORKFLOW] });
    const { ctx, home, io } = await context({ fetch: d.f.fetch });
    await writeDaemonFile(home, 5555);
    expect(await runCli(['--run-workflow', 'name=gone'], ctx)).toBe(EXIT.failed);
    expect(await runCli(['--run-workflow', 'name=broken'], ctx)).toBe(EXIT.failed);
    expect([io.out, io.err, sent(d.f.requests)]).toEqual([
      [],
      [
        '✗ no workflow named gone: the daemon lists broken, mug\n',
        '✗ workflow broken cannot run: it holds no workflow.json\n',
      ],
      // Each run found the daemon and read the listing, and nothing more: no launch, no message, no stop.
      [healthCheck(), listed, healthCheck(), listed],
    ]);
  });

  // The listing's bound is AbortSignal.timeout's (withTimeout), which a fake clock cannot move, so the test holds each
  // timeout signal itself, as the health check's test does.
  it('a listing that never answers: no answer once the stream idle bound passes, exit 1, nothing launched', async () => {
    const bounds = new Map<number, AbortController>();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const bound = new AbortController();
      bounds.set(ms, bound);
      return bound.signal;
    });
    try {
      const asked = Promise.withResolvers<undefined>();
      const f = new FakeFetch((url, init) => {
        if (url.endsWith(Routes.health)) return json(200, health);
        asked.resolve(undefined);
        return hangUntilAborted(init);
      });
      const { ctx, home, io } = await context({ fetch: f.fetch });
      await writeDaemonFile(home, 5555);
      let code: number | undefined;
      const run = runCli(['--run-workflow', 'name=mug'], ctx).then((exit) => (code = exit));
      await asked.promise;
      expect([[...bounds.keys()], code, io.err]).toEqual([[3_000, 200], undefined, []]);
      present(bounds.get(200), 'the listing’s bound').abort(
        new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
      );
      await run;
      expect([code, io.out, io.err, sent(f.requests)]).toEqual([
        EXIT.failed,
        [],
        ['✗ the workflows listing: no answer in 200 ms\n'],
        [healthCheck(), listed],
      ]);
    } finally {
      timeout.mockRestore();
    }
  });

  it.each([
    ['_admin', USER_ID_REASONS.pattern],
    ['alice-2', USER_ID_REASONS.number],
  ])('user=%s is refused before the run, nothing sent (the completion review, finding 4)', async (user, reason) => {
    const { ctx, io, noDaemon } = await context();
    expect(await runCli(['--run-workflow', 'name=mug', `user=${user}`], ctx)).toBe(EXIT.usage);
    expect([io.err, noDaemon.requests]).toEqual([[`✗ ${reason}\n`], []]);
  });

  it.each([[[]], [['name=mug', 'team=x']], [['mug']]])('%j: the usage, exit 2, nothing sent', async (args) => {
    const { ctx, io, noDaemon } = await context();
    expect(await runCli(['--run-workflow', ...args], ctx)).toBe(EXIT.usage);
    expect([io.err, noDaemon.requests]).toEqual([
      [`--run-workflow takes name=<name>, and optionally user=<id>\n\n${USAGE}`],
      [],
    ]);
  });
});

describe('a launch refused for licences not agreed, at the terminal (docs/plans/archive/licence-agreement.md R6, A6)', () => {
  const REVISION = 'a'.repeat(40);
  const HEWO_SOURCE = `https://huggingface.co/Org/Hewo-GGUF/blob/${REVISION}/LICENSE`;
  const HIDREAM_SOURCE = `https://huggingface.co/HiDream-ai/HiDream-O1-Image/blob/${REVISION}/README.md`;
  /** Everything a first launch lists: two licences and a notice of two lines. */
  const EVERYTHING = {
    licences: [
      { id: 'apache-2.0', models: [{ id: 'hewo-model', source: HEWO_SOURCE, fingerprint: '1'.repeat(64) }] },
      { id: 'mit', models: [{ id: 'hidream-o1-image', source: HIDREAM_SOURCE, fingerprint: REVISION }] },
    ],
    notices: [
      { pack: 'image_generation', text: 'This pack does not screen\nwhat it makes.', fingerprint: '2'.repeat(64) },
    ],
    digest: '3'.repeat(64),
  };
  /** In a home that has agreed: the one model whose fingerprint changed (or that was added), alone. */
  const ONE_CHANGED = {
    licences: [{ id: 'apache-2.0', models: [{ id: 'hewo-model', source: HEWO_SOURCE, fingerprint: '4'.repeat(64) }] }],
    notices: [],
    digest: '5'.repeat(64),
  };
  const DETAIL =
    'licences not agreed: apache-2.0 (hewo-model): launch from the portal or a terminal to agree, or add --accept-all-licenses';
  const refusal = (agreement: unknown = EVERYTHING) => ({
    type: 'error',
    reason: 'licences_not_agreed',
    detail: DETAIL,
    agreement,
  });
  const CLOSING =
    'asha asks again only for a licence or notice it adds or changes later, once, at the first launch that uses it.\n';
  /** EVERYTHING as the terminal shows it: by licence id with each model's source, then the notice in full. */
  const EVERYTHING_SHOWN =
    'Launching this needs your agreement to these model licences and pack notices:\n' +
    `  apache-2.0\n    hewo-model: ${HEWO_SOURCE}\n` +
    `  mit\n    hidream-o1-image: ${HIDREAM_SOURCE}\n` +
    "  the image_generation pack's notice:\n    This pack does not screen\n    what it makes.\n" +
    CLOSING;
  const ONE_SHOWN =
    'Launching this needs your agreement to these model licences and pack notices:\n' +
    `  apache-2.0\n    hewo-model: ${HEWO_SOURCE}\n` +
    CLOSING;
  const QUESTION = 'Type yes to agree to these licences and launch: ';
  const NOT_AGREED = '✗ licences not agreed: nothing was launched.\n';
  const NO_TERMINAL = '✗ licences not agreed: run this at a terminal to agree, or add --accept-all-licenses.\n';
  /** The repeat's refusal, a detail of its own: the line a second refusal prints is that one's (R6). */
  const DETAIL_AGAIN = 'licences not agreed: apache-2.0 (hewo-model): changed since it was shown';
  const refusedAgain = () => ({ ...refusal(ONE_CHANGED), detail: DETAIL_AGAIN });
  const AGAIN_LINE = `✗ licences_not_agreed: ${DETAIL_AGAIN}\n`;
  const LAUNCHED = [
    { type: 'launched', agent: { handle: 'hewo-2', channel: 'main', recipe: 'hello-world', image: 'default-image' } },
  ];
  const stream = (events: readonly unknown[]) => new Response(events.map((e) => wire(e)).join(''), SSE_OK);
  const reply = (channel = 'main') => [
    { type: 'posted', message: msg({ channel, user: 'olga', from: 'olga' }), working: ['hewo-2'] },
    {
      type: 'message',
      message: msg({ id: 'm2', channel, user: 'olga', from: 'hewo-2', to: 'olga', kind: 'output', text: 'Hello.' }),
      working: [],
    },
  ];
  const SPACE_READY = [{ type: 'space_ready', channel: 'main', bytes: 0, entries: 0, cloudAgents: [] }];

  /** An upload the daemon took: its query, and its body read to the end — the manifest's line, then the bytes. */
  interface Upload {
    readonly query: string;
    readonly manifest: unknown;
    readonly bytes: string;
  }

  /**
   * A daemon answering each streaming route from its queue of event lists, in order (a route asked once more than its
   * queue holds fails the test); `POST /v1/licences` with `licences` (200 by default); an upload read to its end and
   * kept in `uploads`; and the workflow's listing and stop as asked.
   */
  function daemon(script: {
    readonly agents?: readonly (readonly unknown[])[];
    readonly conversations?: readonly (readonly unknown[])[];
    readonly space?: readonly (readonly unknown[])[];
    readonly licences?: Response | ((init: RequestInit | undefined) => Promise<Response>);
  }) {
    const queues = new Map<string, (readonly unknown[])[]>([
      [Routes.agents, [...(script.agents ?? [])]],
      [Routes.conversations, [...(script.conversations ?? [])]],
      [Routes.channelSpace, [...(script.space ?? [])]],
    ]);
    const uploads: Upload[] = [];
    const f = new FakeFetch(async (url, init) => {
      const path = new URL(url).pathname;
      if (path === Routes.health) return json(200, health);
      if (path === Routes.licences) {
        const answer = script.licences ?? json(200, { agreements: [] });
        return answer instanceof Response ? answer : answer(init);
      }
      if (path === Routes.channelFiles) {
        // Read as the daemon reads it: every byte the CLI sends is pulled from the file it opened.
        const body = await new Response(present(init?.body, 'the upload’s body') as ReadableStream).text();
        const newline = body.indexOf('\n');
        uploads.push({
          query: new URL(url).search,
          manifest: JSON.parse(body.slice(0, newline)) as unknown,
          bytes: body.slice(newline + 1),
        });
        return json(200, {
          upload: 'u'.repeat(32),
          files: [{ name: 'a.txt', path: '/channel/upload-0123456789abcdef/a.txt', size: 5, sha256: 'x' }],
        });
      }
      if (path === Routes.workflows)
        return json(200, {
          shipped: true,
          workflows: [{ name: 'mug', title: 'A mug', team: 'crew', to: 'hewo-2', prompt: 'a mug', end: 'stop' }],
        });
      if (path === Routes.channelStop)
        return stream([{ type: 'stopped', channel: 'x', handles: [], modelServers: [] }]);
      const events = queues.get(path)?.shift();
      if (events === undefined) throw new Error(`unexpected ${path}`);
      return stream(events);
    });
    return Object.assign(f, { uploads });
  }

  /** The launch of hello-world on main, as `sent` shows it. */
  const LAUNCH = postOf(Routes.agents, { recipe: 'hello-world', channel: 'main', followResent: true });
  const agreed = (how: string, agreement: unknown = EVERYTHING) => postOf(Routes.licences, { how, agreement });
  /** The message hi to hello-world on main, as `sent` shows it. */
  const said = (text = 'hi') =>
    postOf(Routes.conversations, { user: 'olga', channel: 'main', recipe: 'hello-world', message: text });
  /**
   * --run-workflow's requests: its listing, its team's launch on the run's channel, the prompt and the stop — the
   * channel the one its first line names, taken from the run's output, so every request is shown to use that same
   * channel (the unit-test review of licence-agreement step 3, round 2, R2-MCK-001).
   */
  const runChannelOf = (out: readonly string[]): string => {
    const match = /^workflow mug: team crew on channel (mug-[0-9a-f]{8})\n$/.exec(out[0] ?? '');
    return present(match?.[1], `the first line names the channel: ${JSON.stringify(out)}`);
  };
  const WORKFLOWS = {
    method: 'GET',
    url: `http://127.0.0.1:5555${Routes.workflows}?all=1`,
    type: null,
    authorization: `Bearer ${CREDENTIAL}`,
    body: undefined,
    withSignal: true,
  };
  const teamLaunch = (channel: string) => postOf(Routes.agents, { team: 'crew', channel, followResent: true });
  const runStop = (channel: string) => postOf(Routes.channelStop, { channel, source: 'cli' });
  const runBegan = (channel: string) => `workflow mug: team crew on channel ${channel}\n`;
  const interruptedLine = (channel: string) => `✗ workflow mug interrupted: stopping its team on channel ${channel}\n`;

  /**
   * A context whose standard input holds `lines`, a terminal unless `terminal` is false, and whose standard error is
   * a terminal unless `stderrTerminal` is false (R6 asks only when both are); the daemon's file written.
   */
  async function at(f: FakeFetch, lines: readonly string[], terminal = true, stderrTerminal = terminal) {
    const input = fromLines(lines);
    const t = await context({
      fetch: f.fetch,
      input: { lines: input, isTerminal: terminal },
      terminal: { stdout: false, stderr: stderrTerminal },
    });
    await writeDaemonFile(t.home, 5555);
    return { ...t, input };
  }

  it('--launch: yes posts the agreement with how "terminal" and the digest, then launches once more; the input closed after its one line', async () => {
    const f = daemon({ agents: [[refusal()], LAUNCHED] });
    const { ctx, io, input } = await at(f, ['yes', 'a line never read']);
    expect(await runCli(['--launch', 'recipe=hello-world'], ctx)).toBe(EXIT.ok);
    expect([sent(f.requests), io.out, io.err, input.record]).toEqual([
      [healthCheck(), LAUNCH, agreed('terminal'), healthCheck(), LAUNCH],
      ['hewo-2\n'],
      [EVERYTHING_SHOWN, QUESTION],
      { reads: 1, returned: true },
    ]);
  });

  it('--launch: a second refusal fails it, its own line printed, nothing asked again', async () => {
    const f = daemon({ agents: [[refusal()], [refusedAgain()]] });
    const { ctx, io, input } = await at(f, ['yes']);
    expect(await runCli(['--launch', 'recipe=hello-world'], ctx)).toBe(EXIT.failed);
    expect([sent(f.requests), io.out, io.err, input.record]).toEqual([
      [healthCheck(), LAUNCH, agreed('terminal'), healthCheck(), LAUNCH],
      [],
      [EVERYTHING_SHOWN, QUESTION, AGAIN_LINE],
      { reads: 1, returned: true },
    ]);
  });

  it('in a home that has agreed, after a fingerprint changes or a model is added, the question lists that item alone', async () => {
    const f = daemon({ agents: [[refusal(ONE_CHANGED)], LAUNCHED] });
    const { ctx, io, input } = await at(f, ['yes']);
    expect(await runCli(['--launch', 'recipe=hello-world'], ctx)).toBe(EXIT.ok);
    expect([sent(f.requests), io.out, io.err, input.record]).toEqual([
      [healthCheck(), LAUNCH, agreed('terminal', ONE_CHANGED), healthCheck(), LAUNCH],
      ['hewo-2\n'],
      [ONE_SHOWN, QUESTION],
      { reads: 1, returned: true },
    ]);
  });

  it.each([
    ['another answer', ['no']],
    ['"YES"', ['YES']],
    ['the end of input', []],
  ])('--launch: %s prints its line and fails, nothing posted, nothing launched again', async (_label, lines) => {
    const f = daemon({ agents: [[refusal()]] });
    const { ctx, io, input } = await at(f, lines);
    expect(await runCli(['--launch', 'recipe=hello-world'], ctx)).toBe(EXIT.failed);
    expect([sent(f.requests), io.out, io.err, input.record]).toEqual([
      [healthCheck(), LAUNCH],
      [],
      [EVERYTHING_SHOWN, QUESTION, NOT_AGREED],
      { reads: 1, returned: true },
    ]);
  });

  // The code review of step 3, R1-DESIGN-001: the agreement and its question go to stderr, so a stderr captured or sent
  // to a file (`2>log`) would show the user nothing while the command waited on their terminal for an answer.
  it.each([
    ['standard input', false, true],
    ['standard error', true, false],
  ])(
    '--launch with %s not a terminal says how to agree and fails, reading nothing and posting nothing',
    async (_label, stdin, stderr) => {
      const f = daemon({ agents: [[refusal()]] });
      const { ctx, io, input } = await at(f, ['yes'], stdin, stderr);
      expect(await runCli(['--launch', 'recipe=hello-world'], ctx)).toBe(EXIT.failed);
      expect([sent(f.requests), io.out, io.err, input.record]).toEqual([
        [healthCheck(), LAUNCH],
        [],
        [NO_TERMINAL],
        { reads: 0, returned: false },
      ]);
    },
  );

  it.each([
    ['with no terminal', false],
    ['at a terminal, asking nothing', true],
  ])(
    '--accept-all-licenses %s shows the agreement, posts how "flag" and launches once more; gone from the arguments',
    async (_label, terminal) => {
      const f = daemon({ agents: [[refusal()], LAUNCHED] });
      const { ctx, io, input } = await at(f, ['yes'], terminal);
      expect(await runCli(['--launch', '--accept-all-licenses', 'recipe=hello-world'], ctx)).toBe(EXIT.ok);
      expect([sent(f.requests), io.out, io.err, input.record]).toEqual([
        [healthCheck(), LAUNCH, agreed('flag'), healthCheck(), LAUNCH],
        ['hewo-2\n'],
        [EVERYTHING_SHOWN],
        { reads: 0, returned: false },
      ]);
    },
  );

  it('--yes does not agree: it is no argument of a launch, a message, --run-workflow or --interactive, refused before any daemon is asked', async () => {
    const outcomes: unknown[] = [];
    for (const argv of [
      ['--launch', 'recipe=hello-world', '--yes'],
      ['recipe=hello-world', 'message=hi', '--yes'],
      ['--run-workflow', 'name=mug', '--yes'],
      ['--interactive', 'recipe=hello-world', '--yes'],
    ]) {
      const f = daemon({});
      const { ctx, io, input } = await at(f, ['yes']);
      outcomes.push([await runCli(argv, ctx), f.requests, io.out, io.err, input.record]);
    }
    const refused = (line: string) => [EXIT.usage, [], [], [`${line}\n\n${USAGE}`], { reads: 0, returned: false }];
    expect(outcomes).toEqual([
      refused('--launch takes recipe=<recipe> or team=<team>, and optionally channel=<name>'),
      refused('unrecognized argument: --yes'),
      refused('--run-workflow takes name=<name>, and optionally user=<id>'),
      refused('unrecognized argument: --yes'),
    ]);
  });

  it('a 409 to the agreement (the lists changed) still launches once more, the repeat deciding; any other answer fails, not launched again', async () => {
    const changed = daemon({
      agents: [[refusal()], [refusedAgain()]],
      licences: json(409, { error: 'the licences or notices changed', reason: 'agreement_changed' }),
    });
    const first = await at(changed, ['yes']);
    const refusedTwice = await runCli(['--launch', 'recipe=hello-world'], first.ctx);
    const broken = daemon({ agents: [[refusal()]], licences: json(500, { error: 'boom' }) });
    const second = await at(broken, ['yes']);
    const failed = await runCli(['--launch', 'recipe=hello-world'], second.ctx);
    expect([
      [refusedTwice, sent(changed.requests), first.io.out, first.io.err],
      [failed, sent(broken.requests), second.io.out, second.io.err],
    ]).toEqual([
      [
        EXIT.failed,
        [healthCheck(), LAUNCH, agreed('terminal'), healthCheck(), LAUNCH],
        [],
        [EVERYTHING_SHOWN, QUESTION, AGAIN_LINE],
      ],
      [
        EXIT.failed,
        [healthCheck(), LAUNCH, agreed('terminal')],
        [],
        [EVERYTHING_SHOWN, QUESTION, '✗ the daemon refused the licence agreement: HTTP 500: {"error":"boom"}\n'],
      ],
    ]);
  });

  // AbortSignal.timeout (withTimeout) is not moved by a fake clock: the test holds each bound's signal itself, as the
  // health check's test does, and ends the agreement's bound by hand (the unit-test review of step 3, R1-LAT-002).
  it('an agreement the daemon never answers fails once the stream idle bound passes, not launched again', async () => {
    const bounds: [number, AbortController][] = [];
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const bound = new AbortController();
      bounds.push([ms, bound]);
      return bound.signal;
    });
    try {
      const asked = Promise.withResolvers<undefined>();
      const f = daemon({
        agents: [[refusal()]],
        licences: (init) => {
          asked.resolve(undefined);
          return hangUntilAborted(init);
        },
      });
      const { ctx, io } = await at(f, ['yes']);
      let code: number | undefined;
      const run = runCli(['--launch', 'recipe=hello-world'], ctx).then((exit) => (code = exit));
      await asked.promise;
      // The health check's 3 s bound, then the agreement's: the stream idle bound (200 ms here); nothing settled yet.
      expect([bounds.map(([ms]) => ms), code]).toEqual([[3_000, 200], undefined]);
      present(bounds.at(-1), 'the agreement’s bound')[1].abort(
        new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
      );
      await run;
      expect([code, sent(f.requests), io.out, io.err]).toEqual([
        EXIT.failed,
        [healthCheck(), LAUNCH, agreed('terminal')],
        [],
        [EVERYTHING_SHOWN, QUESTION, '✗ the licence agreement: no answer in 200 ms\n'],
      ]);
    } finally {
      timeout.mockRestore();
    }
  });

  it('--run-workflow: an agreement interrupted in flight ends the run with exit 130, its team not launched again', async () => {
    let signal: ((s: ShutdownSignal) => void) | undefined;
    const f = daemon({
      agents: [[refusal()]],
      licences: (init) => {
        present(signal, 'the launch’s signal listener')('SIGINT');
        return hangUntilAborted(init);
      },
    });
    const t = await at(f, ['yes']);
    const ctx = {
      ...t.ctx,
      shutdownSignals: (listener: (s: ShutdownSignal) => void) => {
        signal = listener;
        return () => undefined;
      },
    };
    expect(await runCli(['--run-workflow', 'name=mug'], ctx)).toBe(EXIT.interrupted);
    const channel = runChannelOf(t.io.out);
    expect([sent(f.requests), t.io.out, t.io.err]).toEqual([
      [
        healthCheck(),
        WORKFLOWS,
        healthCheck(),
        teamLaunch(channel),
        agreed('terminal'),
        healthCheck(),
        runStop(channel),
      ],
      [runBegan(channel)],
      [EVERYTHING_SHOWN, QUESTION, interruptedLine(channel)],
    ]);
  });

  it('an agreement whose connection fails is no answer to take: the error is raised, not launched again', async () => {
    const f = daemon({
      agents: [[refusal()]],
      licences: () => Promise.reject(new TypeError('connect ECONNREFUSED')),
    });
    const { ctx, io } = await at(f, ['yes']);
    await expect(runCli(['--launch', 'recipe=hello-world'], ctx)).rejects.toThrow(
      new TypeError('connect ECONNREFUSED'),
    );
    expect([sent(f.requests), io.out, io.err]).toEqual([
      [healthCheck(), LAUNCH, agreed('terminal')],
      [],
      [EVERYTHING_SHOWN, QUESTION],
    ]);
  });

  it('a message with file= refused at its space: yes, then the file read again, the space, the upload of its new bytes and the message', async () => {
    // The file is in a folder of its own: anything under ASHA_HOME is on the credential deny list.
    const work = await mkdtemp(join(tmpdir(), 'asha-cli-work-'));
    try {
      const file = join(work, 'a.txt');
      await writeFile(file, 'hello');
      // The file changes while the question is answered: the repeat must read it again, not send what it first read.
      const f = daemon({
        space: [[refusal()], SPACE_READY],
        conversations: [reply()],
        licences: async () => {
          await writeFile(file, 'HELLO, AGAIN');
          return json(200, { agreements: [] });
        },
      });
      const t = await at(f, ['yes']);
      const { io } = t;
      expect(await runCli(['recipe=hello-world', 'file=a.txt', 'message=hi'], { ...t.ctx, cwd: () => work })).toBe(
        EXIT.ok,
      );
      const space = postOf(Routes.channelSpace, { channel: 'main', recipe: 'hello-world' });
      const uploaded = {
        method: 'POST',
        url: `http://127.0.0.1:5555${Routes.channelFiles}?channel=main&user=olga`,
        type: 'application/octet-stream',
        authorization: `Bearer ${CREDENTIAL}`,
        // The body is the stream the CLI sent: what it carried is in `f.uploads`, read as the daemon reads it.
        body: expect.any(ReadableStream) as unknown,
        withSignal: true,
      };
      expect([sent(f.requests), f.uploads, io.out, io.err]).toEqual([
        [
          healthCheck(),
          space,
          agreed('terminal'),
          healthCheck(),
          space,
          uploaded,
          postOf(Routes.conversations, {
            user: 'olga',
            channel: 'main',
            recipe: 'hello-world',
            message: 'hi',
            attachments: 'u'.repeat(32),
          }),
        ],
        [
          {
            query: '?channel=main&user=olga',
            manifest: [
              {
                name: 'a.txt',
                size: 'HELLO, AGAIN'.length,
                sha256: createHash('sha256').update('HELLO, AGAIN').digest('hex'),
              },
            ],
            bytes: 'HELLO, AGAIN',
          },
        ],
        ['Hello.\n'],
        [EVERYTHING_SHOWN, QUESTION],
      ]);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  // The short review's R1-SEM-002: the rungs a message's own launch takes reach the space it is prepared in, too.
  it('a message with file= and rung= sends the rungs with the space and with the message (model-ladder R9)', async () => {
    const work = await mkdtemp(join(tmpdir(), 'asha-cli-work-'));
    try {
      await writeFile(join(work, 'a.txt'), 'hello');
      const f = daemon({ space: [SPACE_READY], conversations: [reply()] });
      const t = await at(f, []);
      expect(
        await runCli(['recipe=hello-world', 'rung=coding:mid-model', 'file=a.txt', 'message=hi'], {
          ...t.ctx,
          cwd: () => work,
        }),
      ).toBe(EXIT.ok);
      const rungs = { coding: 'mid-model' };
      expect([
        sent(f.requests).filter((r) => r.url.endsWith(Routes.channelSpace) || r.url.endsWith(Routes.conversations)),
        t.io.out,
        t.io.err,
      ]).toEqual([
        [
          postOf(Routes.channelSpace, { channel: 'main', recipe: 'hello-world', rungs }),
          postOf(Routes.conversations, {
            user: 'olga',
            channel: 'main',
            recipe: 'hello-world',
            message: 'hi',
            rungs,
            attachments: 'u'.repeat(32),
          }),
        ],
        ['Hello.\n'],
        [],
      ]);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  it('a message refused at its conversation: yes, then the message sent once more', async () => {
    const f = daemon({ conversations: [[refusal()], reply()] });
    const { ctx, io, input } = await at(f, ['yes']);
    expect(await runCli(['recipe=hello-world', 'message=hi'], ctx)).toBe(EXIT.ok);
    expect([sent(f.requests), io.out, io.err, input.record]).toEqual([
      [healthCheck(), said(), agreed('terminal'), healthCheck(), said()],
      ['Hello.\n'],
      [EVERYTHING_SHOWN, QUESTION],
      { reads: 1, returned: true },
    ]);
  });

  it('--run-workflow: its team’s launch refused, yes, launched once more, then the prompt and the stop', async () => {
    const f = daemon({
      agents: [
        [refusal()],
        [
          { type: 'launched', agent: { handle: 'hewo-2', channel: 'x', recipe: 'r', image: 'i' } },
          { type: 'team_launched', team: 'crew', agents: [] },
        ],
      ],
      conversations: [reply()],
    });
    const { ctx, io, input } = await at(f, ['yes']);
    expect(await runCli(['--run-workflow', 'name=mug'], ctx)).toBe(EXIT.ok);
    const channel = runChannelOf(io.out);
    expect([sent(f.requests), io.out, io.err, input.record]).toEqual([
      [
        healthCheck(),
        WORKFLOWS,
        healthCheck(),
        teamLaunch(channel),
        agreed('terminal'),
        healthCheck(),
        teamLaunch(channel),
        healthCheck(),
        postOf(Routes.conversations, { channel, to: 'hewo-2', user: 'olga', message: 'a mug' }),
        healthCheck(),
        runStop(channel),
      ],
      [runBegan(channel), 'hewo-2\n', 'Hello.\n'],
      [EVERYTHING_SHOWN, QUESTION],
      { reads: 1, returned: true },
    ]);
  });

  it('--run-workflow: no, and its run stops what the launch left, failing', async () => {
    const f = daemon({ agents: [[refusal()]] });
    const { ctx, io, input } = await at(f, ['no']);
    expect(await runCli(['--run-workflow', 'name=mug'], ctx)).toBe(EXIT.failed);
    const channel = runChannelOf(io.out);
    expect([sent(f.requests), io.out, io.err, input.record]).toEqual([
      [healthCheck(), WORKFLOWS, healthCheck(), teamLaunch(channel), healthCheck(), runStop(channel)],
      [runBegan(channel)],
      [EVERYTHING_SHOWN, QUESTION, NOT_AGREED],
      { reads: 1, returned: true },
    ]);
  });

  it('--interactive asks on its own input: the next line answers, then the line is sent once more and the session goes on', async () => {
    const f = daemon({ conversations: [[refusal()], reply(), reply()] });
    const { ctx, io, input } = await at(f, ['hi', 'yes', 'again']);
    expect(await runCli(['--interactive', 'recipe=hello-world'], ctx)).toBe(EXIT.ok);
    expect([sent(f.requests), io.out, io.err, input.record]).toEqual([
      [healthCheck(), said('hi'), agreed('terminal'), healthCheck(), said('hi'), healthCheck(), said('again')],
      ['Hello.\n', 'Hello.\n'],
      [PROMPT, EVERYTHING_SHOWN, QUESTION, PROMPT, PROMPT],
      { reads: 4, returned: true },
    ]);
  });

  it('--interactive: an answer other than yes, or the end of input, fails that line alone, nothing posted; piped input is no terminal', async () => {
    const outcomes: unknown[] = [];
    for (const [lines, terminal] of [
      [['hi', 'no'], true],
      [['hi'], true],
      [['hi', 'no'], false],
    ] as const) {
      const f = daemon({ conversations: [[refusal()], ...(terminal ? [] : [[refusal()]])] });
      const { ctx, io, input } = await at(f, lines, terminal);
      outcomes.push([
        await runCli(['--interactive', 'recipe=hello-world'], ctx),
        sent(f.requests),
        io.out,
        io.err,
        input.record,
      ]);
    }
    expect(outcomes).toEqual([
      [
        EXIT.failed,
        [healthCheck(), said('hi')],
        [],
        [PROMPT, EVERYTHING_SHOWN, QUESTION, NOT_AGREED, PROMPT],
        { reads: 3, returned: true },
      ],
      [
        EXIT.failed,
        [healthCheck(), said('hi')],
        [],
        [PROMPT, EVERYTHING_SHOWN, QUESTION, NOT_AGREED, PROMPT],
        { reads: 3, returned: true },
      ],
      [
        EXIT.failed,
        [healthCheck(), said('hi'), healthCheck(), said('no')],
        [],
        [NO_TERMINAL, NO_TERMINAL],
        { reads: 3, returned: true },
      ],
    ]);
  });

  /** A terminal whose one line never comes: its read ends only when the input is closed, as CliInput's contract says. */
  function silentTerminal() {
    const record = { reads: 0, returned: false };
    let end: (() => void) | undefined;
    const iterator: AsyncIterator<string> = {
      next: () => {
        record.reads += 1;
        return new Promise((resolve) => {
          end = () => {
            resolve({ done: true, value: undefined });
          };
        });
      },
      return: () => {
        record.returned = true;
        end?.();
        return Promise.resolve({ done: true, value: undefined });
      },
    };
    return { record, input: { isTerminal: true, lines: { [Symbol.asyncIterator]: () => iterator } } };
  }

  /** Standard error a terminal, as R6's question needs; standard output not. */
  const ERR_AT_TERMINAL = { stdout: false, stderr: true };

  it('--run-workflow interrupted while it asks: the question ends, the input closed, the run stopped; exit 130', async () => {
    const f = daemon({ agents: [[refusal()]] });
    const terminal = silentTerminal();
    let signal: ((s: ShutdownSignal) => void) | undefined;
    const t = await context({
      fetch: f.fetch,
      input: terminal.input,
      terminal: ERR_AT_TERMINAL,
      shutdownSignals: (listener) => {
        signal = listener;
        return () => undefined;
      },
    });
    await writeDaemonFile(t.home, 5555);
    const running = runCli(['--run-workflow', 'name=mug'], t.ctx);
    await t.io.written(() => t.io.err.includes(QUESTION));
    present(signal, 'the run’s signal listener')('SIGINT');
    expect(await running).toBe(EXIT.interrupted);
    const channel = runChannelOf(t.io.out);
    expect([sent(f.requests), t.io.out, t.io.err, terminal.record]).toEqual([
      [healthCheck(), WORKFLOWS, healthCheck(), teamLaunch(channel), healthCheck(), runStop(channel)],
      [runBegan(channel)],
      [EVERYTHING_SHOWN, QUESTION, interruptedLine(channel)],
      { reads: 1, returned: true },
    ]);
  });

  it('--interactive interrupted while it asks: Ctrl-C ends the question and the session, exit 130, nothing posted', async () => {
    const f = daemon({ conversations: [[refusal()]] });
    let interrupted: (() => void) | undefined;
    const input = { reads: 0 };
    const lines = ['hi'];
    let pending: ((r: IteratorResult<string>) => void) | undefined;
    const t = await context({
      fetch: f.fetch,
      terminal: ERR_AT_TERMINAL,
      interrupt: () =>
        new Promise<void>((resolve) => {
          interrupted = resolve;
        }),
      input: {
        isTerminal: true,
        lines: {
          [Symbol.asyncIterator]: () => ({
            next: () => {
              input.reads += 1;
              const line = lines.shift();
              if (line !== undefined) return Promise.resolve({ done: false, value: line });
              return new Promise((resolve) => (pending = resolve));
            },
            return: () => {
              pending?.({ done: true, value: undefined });
              return Promise.resolve({ done: true, value: undefined });
            },
          }),
        },
      },
    });
    await writeDaemonFile(t.home, 5555);
    const running = runCli(['--interactive', 'recipe=hello-world'], t.ctx);
    await t.io.written(() => t.io.err.includes(QUESTION));
    present(interrupted, 'the session’s interrupt')();
    expect(await running).toBe(EXIT.interrupted);
    expect([sent(f.requests), t.io.out, t.io.err, input.reads]).toEqual([
      [healthCheck(), said('hi')],
      [],
      [PROMPT, EVERYTHING_SHOWN, QUESTION],
      2,
    ]);
  });

  it('--interactive: its input failing while it asks is said as a failed read, and nothing is agreed', async () => {
    const f = daemon({ conversations: [[refusal()]] });
    const input = new PassThrough();
    const t = await context({
      fetch: f.fetch,
      input: { lines: readLines(input), isTerminal: true },
      terminal: ERR_AT_TERMINAL,
    });
    await writeDaemonFile(t.home, 5555);
    const running = runCli(['--interactive', 'recipe=hello-world'], t.ctx);
    input.write('hi\n');
    await t.io.written(() => t.io.err.includes(QUESTION));
    input.destroy(new Error('read EIO'));
    expect(await running).toBe(EXIT.failed);
    expect([sent(f.requests), t.io.out, t.io.err]).toEqual([
      [healthCheck(), said('hi')],
      [],
      [
        PROMPT,
        EVERYTHING_SHOWN,
        QUESTION,
        '✗ reading your input failed: read EIO\n',
        NOT_AGREED,
        PROMPT,
        '✗ reading your input failed: read EIO\n',
      ],
    ]);
  });

  it('--accept-all-licenses on a command that launches nothing changes nothing (--status)', async () => {
    const runs: unknown[] = [];
    for (const argv of [['--status'], ['--status', '--accept-all-licenses']]) {
      const f = daemon({});
      const { ctx, io } = await at(f, [], false);
      runs.push([await runCli(argv, ctx), sent(f.requests), io.out, io.err]);
    }
    const shown = [
      EXIT.ok,
      [healthCheck()],
      [
        'running: pid 222, port 5555, version 9.9.9, build cli-build-01, started 2026-09-27T01:47:24.000Z\n',
        '  hewo-1  channel=main recipe=hello-world image=default-image\n',
      ],
      [],
    ];
    expect(runs).toEqual([shown, shown]);
  });

  it('USAGE describes the launch’s question and --accept-all-licenses, after --verbose (R10)', () => {
    const verbose = USAGE.indexOf('  --verbose        with any command');
    const flag = USAGE.indexOf('  --accept-all-licenses\n');
    expect([verbose > 0, flag > verbose]).toEqual([true, true]);
    expect(USAGE.slice(flag, USAGE.indexOf('\n\n', flag))).toBe(
      [
        '  --accept-all-licenses',
        '                   with a message, --interactive, --launch or --run-workflow',
        '                   (by itself it is the command above): agree, without being',
        '                   asked, to the model licences and pack notices a launch is',
        '                   refused for. Without it, a launch in a home that has not',
        '                   agreed to them lists them on stderr and asks you to type',
        '                   yes at a terminal (the portal asks in a dialog); off a',
        '                   terminal it fails. A yes is saved: a licence or notice is',
        '                   asked again only when added or changed, at the first',
        '                   launch that uses it. --yes never agrees',
      ].join('\n'),
    );
  });
});

describe("a message's default addressee: the one team's entry member (team-default-recipient R3–R6, A5)", () => {
  /** The channel's agents' lookup, as `sent` shows it. */
  const lookup = (channel = 'main') => ({
    method: 'GET',
    url: `http://127.0.0.1:5555/v1/telemetry?channel=${channel}`,
    type: null,
    authorization: `Bearer ${CREDENTIAL}`,
    body: undefined,
    withSignal: true,
  });
  /** One online agent as the telemetry answer lists it. */
  const agentRow = (handle: string, team: string | null, teamEntry: string | null, entry: boolean) => ({
    handle,
    recipe: 'r',
    team,
    teamEntry,
    entry,
    model: 'm',
    deliveries: 0,
    modelCalls: 0,
    lastModelCallMs: null,
    modelCallsInFlight: 0,
    lastError: null,
  });
  const VIDEO = [
    agentRow('generator-1', 'video_generation', 'generator', true),
    agentRow('prompt-analyst-1', 'video_generation', 'generator', false),
  ];
  /** A daemon whose channel has `agents` (or answers the lookup with `lookupAnswer`) and replies to every message. */
  const daemon = (agents: readonly unknown[], lookupAnswer?: () => Response | Promise<Response>) =>
    new FakeFetch((url, init) => {
      if (url.endsWith('/v1/health')) return json(200, health);
      if (url.includes('/v1/telemetry?channel=')) {
        if (lookupAnswer !== undefined) return lookupAnswer();
        return json(200, { channel: new URL(url).searchParams.get('channel'), agents });
      }
      if (url.endsWith('/v1/conversations')) {
        const body = JSON.parse(present(init, 'init').body as string) as ConversationRequest;
        return ndjson([
          { type: 'posted', message: msg({ user: 'olga', from: 'olga', to: body.to ?? null }), working: [] },
          {
            type: 'message',
            message: msg({ id: 'm2', from: body.to ?? 'hewo-1', to: 'olga', kind: 'output', text: 'done' }),
            working: [],
          },
        ]);
      }
      throw new Error(`unexpected request ${url}`);
    });
  async function send(argv: readonly string[], f: FakeFetch) {
    const { ctx, home, io } = await context({ fetch: f.fetch });
    await writeDaemonFile(home, 5555);
    const code = await runCli(argv, ctx);
    return [code, io.out, io.err, sent(f.requests)];
  }

  it("sends a message that names no addressee to the one team's entry member, said with --verbose only", async () => {
    const quiet = await send(['message=a boat'], daemon(VIDEO));
    const said = await send(['--verbose', 'message=a boat'], daemon(VIDEO));
    const posted = postOf('/v1/conversations', { user: 'olga', channel: 'main', to: 'generator-1', message: 'a boat' });
    expect(quiet).toEqual([EXIT.ok, ['done\n'], [], [healthCheck(), lookup(), posted]]);
    expect([said[0], said[1], said[3]]).toEqual([EXIT.ok, ['done\n'], [healthCheck(), lookup(), posted]]);
    expect((said[2] as string[]).filter((line) => line.startsWith('→'))).toEqual([
      "→ to generator-1, team video_generation's entry (to=everyone sends to every agent)\n",
    ]);
  });

  it('answers a conversation= without looking anything up (R3)', async () => {
    expect((await send(['conversation=c1', 'message=yes'], daemon(VIDEO)))[3]).toEqual([
      healthCheck(),
      postOf('/v1/conversations', { user: 'olga', channel: 'main', conversation: 'c1', message: 'yes' }),
    ]);
  });

  it('names to=everyone once when a team whose entry is everyone is online beside another (R1-DESIGN-002)', async () => {
    const agents = [...VIDEO, agentRow('greeter-1', 'self-select', 'everyone', false)];
    expect((await send(['message=m'], daemon(agents)))[2]).toEqual([
      '✗ the message names no agent and channel main has more than one it could mean: choose one of to=everyone, to=generator-1\n',
    ]);
  });

  it('sends to=everyone to everyone, looking nothing up', async () => {
    expect(await send(['to=everyone', 'channel=lab', 'message=hi all'], daemon(VIDEO))).toEqual([
      EXIT.ok,
      ['done\n'],
      [],
      [healthCheck(), postOf('/v1/conversations', { user: 'olga', channel: 'lab', message: 'hi all' })],
    ]);
  });

  it.each([
    [['to=prompt-analyst-1', 'message=m'], { to: 'prompt-analyst-1' }],
    [['topic=sports', 'message=m'], { topic: 'sports' }],
    [['recipe=hello-world', 'message=m'], { recipe: 'hello-world' }],
  ])('%j names its addressee: nothing is looked up', async (argv, named) => {
    expect((await send(argv, daemon(VIDEO)))[3]).toEqual([
      healthCheck(),
      postOf('/v1/conversations', { user: 'olga', channel: 'main', ...named, message: 'm' }),
    ]);
  });

  it.each([
    ['no agent online', []],
    ['only agents launched alone', [agentRow('hewo-1', null, null, false), agentRow('hewo-2', null, null, false)]],
    [
      'the one team declaring everyone',
      [
        agentRow('greeter-1', 'self-select', 'everyone', false),
        agentRow('translator-1', 'self-select', 'everyone', false),
      ],
    ],
  ])('with %s, sends to everyone', async (_, agents) => {
    expect(await send(['message=m'], daemon(agents))).toEqual([
      EXIT.ok,
      ['done\n'],
      [],
      [healthCheck(), lookup(), postOf('/v1/conversations', { user: 'olga', channel: 'main', message: 'm' })],
    ]);
  });

  it('refuses, naming each choice, when two teams or a team and an agent alone could be meant: exit 2, nothing posted', async () => {
    const two = [...VIDEO, agentRow('director-1', 'image_generation', 'director', true)];
    const beside = [...VIDEO, agentRow('hewo-1', null, null, false)];
    expect([await send(['message=m'], daemon(two)), await send(['message=m'], daemon(beside))]).toEqual([
      [
        EXIT.usage,
        [],
        [
          '✗ the message names no agent and channel main has more than one it could mean: choose one of to=director-1, to=generator-1, to=everyone\n',
        ],
        [healthCheck(), lookup()],
      ],
      [
        EXIT.usage,
        [],
        [
          '✗ the message names no agent and channel main has more than one it could mean: choose one of to=generator-1, to=hewo-1, to=everyone\n',
        ],
        [healthCheck(), lookup()],
      ],
    ]);
  });

  it("refuses when the one team's entry member is not online, naming it: exit 2, nothing posted", async () => {
    expect(
      await send(
        ['channel=lab', 'message=m'],
        daemon([agentRow('prompt-analyst-1', 'video_generation', 'generator', false)]),
      ),
    ).toEqual([
      EXIT.usage,
      [],
      [
        "✗ team video_generation's entry member generator is not online on channel lab: name the agent with to=<handle>, or send to=everyone\n",
      ],
      [healthCheck(), lookup('lab')],
    ]);
  });

  it.each([
    [
      'a daemon of an older build, its agents without their entries',
      () => json(200, { channel: 'main', agents: [{ handle: 'generator-1', team: 'video_generation' }] }),
      "✗ the daemon listed channel main's agents without their teams' entries: it runs a different build than this asha. Run asha --stop to use this build.\n",
    ],
    [
      'an answer whose agents are not a list',
      () => json(200, { channel: 'main', agents: { 'generator-1': true } }),
      "✗ the daemon listed channel main's agents without their teams' entries: it runs a different build than this asha. Run asha --stop to use this build.\n",
    ],
    [
      'a refusal',
      () => json(500, { error: 'boom' }),
      `✗ the daemon refused the channel's agents: HTTP 500: {"error":"boom"}\n`,
    ],
    [
      'an answer that is not JSON',
      () => new Response('event: posted\n', { status: 200 }),
      "✗ the daemon listed channel main's agents in an answer that is not JSON: Unexpected token 'e', \"event: posted\n\" is not valid JSON\n",
    ],
  ])('fails loudly on %s: exit 1, nothing posted', async (_, answer, line) => {
    expect(await send(['message=m'], daemon([], answer))).toEqual([EXIT.failed, [], [line], [healthCheck(), lookup()]]);
  });

  // The lookup's bound is AbortSignal.timeout's (withTimeout), which a fake clock cannot move, so the test holds each
  // timeout signal itself, as the workflow listing's test does (the short unit-test review's R1-LAT-003).
  it('fails when the lookup is silent past the stream bound: exit 1, nothing posted', async () => {
    const bounds = new Map<number, AbortController>();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const bound = new AbortController();
      bounds.set(ms, bound);
      return bound.signal;
    });
    try {
      const asked = Promise.withResolvers<undefined>();
      const f = new FakeFetch((url, init) => {
        if (url.endsWith('/v1/health')) return json(200, health);
        asked.resolve(undefined);
        return hangUntilAborted(init);
      });
      const { ctx, home, io } = await context({ fetch: f.fetch });
      await writeDaemonFile(home, 5555);
      let code: number | undefined;
      const run = runCli(['message=m'], ctx).then((exit) => (code = exit));
      await asked.promise;
      expect([code, io.err]).toEqual([undefined, []]);
      present(bounds.get(200), 'the lookup’s bound').abort(
        new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
      );
      await run;
      expect([code, io.err, sent(f.requests)]).toEqual([
        EXIT.failed,
        ["✗ channel main's agents: no answer in 200 ms\n"],
        [healthCheck(), lookup()],
      ]);
    } finally {
      timeout.mockRestore();
    }
  });

  it('rethrows a lookup that fails for another reason, posting nothing (R1-SEM-004)', async () => {
    const f = new FakeFetch((url) => {
      if (url.endsWith('/v1/health')) return json(200, health);
      throw new TypeError('socket hang up');
    });
    const { ctx, home } = await context({ fetch: f.fetch });
    await writeDaemonFile(home, 5555);
    await expect(runCli(['message=m'], ctx)).rejects.toThrow(new TypeError('socket hang up'));
    expect(sent(f.requests)).toEqual([healthCheck(), lookup()]);
  });

  it('Ctrl-C during the lookup of an --interactive line exits 130 at once, posting nothing (R1-SEM-004)', async () => {
    let interrupt!: () => void;
    const f = new FakeFetch((url, init) => {
      if (url.endsWith('/v1/health')) return json(200, health);
      interrupt();
      return hangUntilAborted(init);
    });
    const t = await context({
      fetch: f.fetch,
      input: { lines: fromLines(['one']), isTerminal: false },
      interrupt: () => new Promise<void>((resolve) => (interrupt = resolve)),
    });
    await writeDaemonFile(t.home, 5555);
    expect([await runCli(['--interactive', 'user=bob'], t.ctx), t.io.out, t.io.err, sent(f.requests)]).toEqual([
      EXIT.interrupted,
      [],
      [],
      [healthCheck(), lookup()],
    ]);
  });

  it('addresses each line of an --interactive session that names no to= to the entry member, looked up for each', async () => {
    const f = daemon(VIDEO);
    const { ctx, home, io } = await context({
      fetch: f.fetch,
      input: { lines: fromLines(['one', 'two']), isTerminal: false },
    });
    await writeDaemonFile(home, 5555);
    expect([await runCli(['--interactive', 'user=bob'], ctx), io.out, io.err, sent(f.requests)]).toEqual([
      EXIT.ok,
      ['done\n', 'done\n'],
      [],
      [
        healthCheck(),
        lookup(),
        postOf('/v1/conversations', { user: 'bob', channel: 'main', to: 'generator-1', message: 'one' }),
        healthCheck(),
        lookup(),
        postOf('/v1/conversations', { user: 'bob', channel: 'main', to: 'generator-1', message: 'two' }),
      ],
    ]);
  });
});

describe('rung= (docs/plans/archive/model-ladder.md R9, A9)', () => {
  const conversationStream = (events: unknown[]) => new Response(events.map((e) => wire(e)).join(''), SSE_OK);
  it('rung= on --launch sends rungs in the launch body, one per ladder', async () => {
    const f = new FakeFetch((url) =>
      url.endsWith('/v1/health')
        ? json(200, health)
        : conversationStream([
            {
              type: 'launched',
              agent: { handle: 'coder-1', channel: 'main', recipe: 'coder', image: 'default-image' },
            },
          ]),
    );
    const { ctx, home } = await context({ fetch: f.fetch });
    await writeDaemonFile(home, 5555);
    expect(await runCli(['--launch', 'recipe=coder', 'rung=coding:mid-model', 'rung=review:small-model'], ctx)).toBe(
      EXIT.ok,
    );
    expect(sent(f.requests)).toEqual([
      healthCheck(),
      postOf('/v1/agents', {
        recipe: 'coder',
        channel: 'main',
        followResent: true,
        rungs: { coding: 'mid-model', review: 'small-model' },
      }),
    ]);
  });

  it.each([
    [['--launch', 'recipe=coder', 'rung=coding:a', 'rung=coding:b'], 'rung= names model ladder coding twice'],
    [['--launch', 'recipe=coder', 'rung=coding'], 'rung= takes <ladder>:<model>, not coding'],
    [['--launch', 'recipe=coder', 'rung=coding:'], 'rung= takes <ladder>:<model>, not coding:'],
    [['--launch', 'recipe=coder', 'rung=Coding:m'], 'rung=: rungs.Coding must be a catalogue id of ladder Coding'],
    [['--run-workflow', 'name=mug', 'rung=coding:a', 'rung=coding:b'], 'rung= names model ladder coding twice'],
  ])('rung= malformed or twice for one ladder is a usage error, nothing sent: %j', async (argv, problem) => {
    const f = new FakeFetch(() => json(200, health));
    const { ctx, io } = await context({ fetch: f.fetch });
    expect(await runCli(argv, ctx)).toBe(EXIT.usage);
    expect(io.err[0]?.startsWith(`${problem}\n\n`)).toBe(true);
    expect(f.requests).toEqual([]);
  });

  it("rung= on a message's own launch sends rungs with the recipe; without recipe= it is refused", () => {
    expect(parseConversationArgs(['recipe=coder', 'rung=coding:mid-model', 'message=hi'])).toEqual({
      channel: 'main',
      recipe: 'coder',
      message: 'hi',
      rungs: { coding: 'mid-model' },
    });
    expect(parseConversationArgs(['rung=coding:mid-model', 'message=hi'])).toBe(
      'rung= is given only with recipe=, whose launch it chooses for',
    );
    expect(parseConversationArgs(['recipe=coder', 'rung=coding:a', 'rung=coding:b', 'message=hi'])).toBe(
      'rung= names model ladder coding twice',
    );
    expect(parseConversationArgs(['conversation=c1', 'user=u', 'rung=coding:a', 'message=hi'])).toBe(
      'conversation= answers what an agent asked: it takes only channel=, user= and message=, not rung=',
    );
  });

  it('rung= on --interactive is the session’s, sent with its recipe; without recipe= it is refused', () => {
    expect(parseInteractiveArgs(['recipe=coder', 'rung=coding:mid-model'])).toEqual({
      channel: 'main',
      recipe: 'coder',
      rungs: { coding: 'mid-model' },
    });
    expect(parseInteractiveArgs(['rung=coding:mid-model'])).toBe(
      'rung= is given only with recipe=, whose launch it chooses for',
    );
  });
});
