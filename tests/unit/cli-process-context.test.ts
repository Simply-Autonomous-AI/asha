// The CLI's context as this process gives it (src/cli/process-context.ts; the round-1 code review of 2026-11-05,
// R1-COVERAGE-002): what main.ts wires — the daemon's spawn, the ps read, the portal's opener, and every value runCli
// is given — each driven against a fake process and fake child processes, its exact calls asserted.

import { execFile, spawn, type ExecFileException, type SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { fstatSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { pathExists } from '../../src/cli/interactive.js';
import {
  cliContext,
  commandRunner,
  portalOpener,
  processCommandReader,
  serverSpawner,
  terminalRunner,
  type CliAdapters,
  type CliProcess,
} from '../../src/cli/process-context.js';
import { productionDependencies, startDaemon } from '../../src/daemon/compose.js';
import { processRunning } from '../../src/daemon/lifetime.js';
import { writePrivateFile } from '../../src/daemon/private-file/index.js';
import { isAlive } from '../../src/daemon/process/index.js';
import { present } from '../../src/shared/assert-present.js';
import { buildFingerprint } from '../../src/shared/build.js';
import { harnessPaths } from '../../src/shared/paths.js';
import { EXIT_HOLD_MS } from '../../src/daemon/exit-hold.js';
import { RecordingLogger } from '../helpers/fakes.js';
import { DOWNLOAD_IDLE_MS, SERVER_STOP_MS, STREAM_IDLE_MS, UPLOAD_ANSWER_MS } from '../../src/shared/timing.js';

/** A child process as spawn returns one, recording what it is told; the test emits its events. */
class Child extends EventEmitter {
  readonly calls: string[] = [];
  constructor(readonly pid: number | undefined) {
    super();
  }
  unref(): void {
    this.calls.push('unref');
  }
  kill(signal: NodeJS.Signals): boolean {
    this.calls.push(`kill ${signal}`);
    return true;
  }
}

/** A spawn that records each call and hands back `child`. */
// `spawned` settles at the first call, so a case awaits the spawn itself: a vi.waitFor here polled under its 1 s
// default and timed out at 1,274 ms on the studio under load (oss:check of efb47d43, 2026-11-28), a wall-clock bound
// on file-system work that has none.
function recordingSpawn(child: Child) {
  const calls: { command: string; args: readonly string[]; options: SpawnOptions }[] = [];
  let first: () => void = () => undefined;
  const spawned = new Promise<void>((resolve) => {
    first = resolve;
  });
  const spawn: CliAdapters['spawn'] = (command, args, options) => {
    calls.push({ command, args, options });
    first();
    return child;
  };
  return { calls, spawn, spawned };
}

/** An adapter no case may call. */
const unexpected = (what: string) => () => {
  throw new Error(`${what} called by a case that runs no child process`);
};

describe('serverSpawner: the daemon --server spawned detached', () => {
  async function home() {
    const dir = await mkdtemp(join(tmpdir(), 'asha-cli-pc-'));
    return harnessPaths({ ASHA_HOME: join(dir, 'home') });
  }

  it('creates the home 0700 and its logs, spawns node <self> --server detached with the log as its output, unrefs it, and gives its pid', async () => {
    const paths = await home();
    const child = new Child(4242);
    const { calls, spawn, spawned } = recordingSpawn(child);
    const env = { ASHA_HOME: paths.home, ASHA_MODEL_IDLE_MS: '900000' };
    const started = serverSpawner(spawn, '/usr/bin/node', '/asha/dist/src/cli/main.js')(paths, env);
    await spawned;
    expect(calls).toHaveLength(1);
    const [call] = calls;
    const fd = (call?.options.stdio as unknown[])[1];
    child.emit('spawn');
    expect(await started).toBe(4242);
    expect({ calls, child: child.calls, mode: (await stat(paths.home)).mode & 0o777 }).toEqual({
      calls: [
        {
          command: '/usr/bin/node',
          args: ['/asha/dist/src/cli/main.js', '--server'],
          options: { detached: true, stdio: ['ignore', fd, fd], env },
        },
      ],
      child: ['unref'],
      mode: 0o700,
    });
    expect(typeof fd).toBe('number');
    await expect(stat(paths.serverLog)).resolves.toMatchObject({ size: 0 });
  });

  it("rejects with the spawn's own error, the log's descriptor closed after it as after a start", async () => {
    const paths = await home();
    const child = new Child(undefined);
    const { calls, spawn, spawned } = recordingSpawn(child);
    const started = serverSpawner(spawn, '/usr/bin/node', '/asha/main.js')(paths, {});
    await spawned;
    expect(calls).toHaveLength(1);
    const fd = (calls[0]?.options.stdio as number[])[1];
    const failure = Object.assign(new Error('spawn /usr/bin/node EACCES'), { code: 'EACCES' });
    child.emit('error', failure);
    await expect(started).rejects.toBe(failure);
    expect(() => fstatSync(present(fd, 'the log’s descriptor'))).toThrow(expect.objectContaining({ code: 'EBADF' }));
  });

  it('an existing home keeps its mode, and its server log what an earlier start wrote', async () => {
    const paths = await home();
    await mkdir(paths.logsDir, { recursive: true, mode: 0o750 });
    await writeFile(paths.serverLog, 'earlier\n');
    const child = new Child(7);
    const { calls, spawn, spawned } = recordingSpawn(child);
    const started = serverSpawner(spawn, '/usr/bin/node', '/asha/main.js')(paths, {});
    await spawned;
    expect(calls).toHaveLength(1);
    child.emit('spawn');
    expect(await started).toBe(7);
    expect({ mode: (await stat(paths.home)).mode & 0o777, log: await readFile(paths.serverLog, 'utf8') }).toEqual({
      mode: 0o750,
      log: 'earlier\n',
    });
  });
});

describe('processCommandReader: ps -o command= -p <pid>, bounded', () => {
  /** An execFile that records its call and answers with `answer`. */
  function answering(answer: [ExecFileException | null, string, string]) {
    const calls: unknown[] = [];
    const execFile: CliAdapters['execFile'] = (file, args, options, callback) => {
      calls.push({ file, args, options });
      callback(...answer);
    };
    return { calls, read: processCommandReader(execFile) };
  }
  const CALL = { file: 'ps', args: ['-o', 'command=', '-p', '42'], options: { timeout: 2_000, killSignal: 'SIGKILL' } };
  const failed = (over: Partial<ExecFileException>): ExecFileException =>
    Object.assign(new Error('Command failed: ps'), over);

  it("gives the process's command line, trimmed", async () => {
    const { calls, read } = answering([null, '  node /asha/main.js --server \n', '']);
    expect(await read(42)).toBe('node /asha/main.js --server');
    expect(calls).toEqual([CALL]);
  });

  it('gives null when no process holds the pid: exit 1 with nothing printed', async () => {
    expect(await answering([failed({ code: 1 }), '', '']).read(42)).toBeNull();
  });

  it.each([
    [
      'exit 1 with something on stderr',
      failed({ code: 1 }),
      'ps: bad pid',
      'ps -o command= -p 42 failed: exit 1 ps: bad pid',
    ],
    ['any other exit', failed({ code: 2 }), '', 'ps -o command= -p 42 failed: exit 2 '],
    [
      'killed at its bound',
      failed({ killed: true, signal: 'SIGKILL' }),
      '',
      'ps -o command= -p 42 failed: timed out after 2000 ms ',
    ],
  ])('rejects on %s, naming the call and why, the error as its cause', async (_, error, stderr, message) => {
    const rejected = await answering([error, '', stderr])
      .read(42)
      .then(
        () => undefined,
        (failure: unknown) => failure as Error,
      );
    expect({ message: rejected?.message, cause: rejected?.cause }).toEqual({ message, cause: error });
  });
});

describe('portalOpener: macOS open, given only the path', () => {
  it('spawns open <path> with no stdio, and resolves its exit code', async () => {
    const child = new Child(9);
    const { calls, spawn } = recordingSpawn(child);
    const opened = portalOpener(spawn)('/home/portal.html');
    child.emit('exit', 0, null);
    expect(await opened.exited).toBe(0);
    expect(calls).toEqual([{ command: 'open', args: ['/home/portal.html'], options: { stdio: 'ignore' } }]);
  });

  it('resolves the signal that ended it, when exit gives no code', async () => {
    const child = new Child(9);
    const opened = portalOpener(recordingSpawn(child).spawn)('/p');
    child.emit('exit', null, 'SIGTERM');
    expect(await opened.exited).toBe('SIGTERM');
  });

  it("rejects with spawn's error, and kill sends SIGKILL", async () => {
    const child = new Child(undefined);
    const opened = portalOpener(recordingSpawn(child).spawn)('/p');
    const failure = new Error('spawn open ENOENT');
    child.emit('error', failure);
    await expect(opened.exited).rejects.toBe(failure);
    opened.kill();
    expect(child.calls).toEqual(['kill SIGKILL']);
  });
});

// What the service's commands run launchctl, brew and sudo through (docs/plans/archive/persistent-macos.md R7), over real
// processes but for the ends a real one cannot be driven to at once.
describe('commandRunner: a command to its end, bounded', () => {
  const run = commandRunner(execFile);

  it('gives its exit code and all it printed, a failing one as data', async () => {
    expect(await run('/bin/sh', ['-c', 'echo out; echo err >&2'], 10_000)).toEqual({
      code: 0,
      stdout: 'out\n',
      stderr: 'err\n',
    });
    expect(await run('/bin/sh', ['-c', 'echo no >&2; exit 113'], 10_000)).toEqual({
      code: 113,
      stdout: '',
      stderr: 'no\n',
    });
  });

  it('rejects for one that cannot start, and one killed at its bound, naming it', async () => {
    await expect(run('/no/such', ['a'], 10_000)).rejects.toThrow('/no/such a failed: spawn /no/such ENOENT');
    await expect(run('/bin/sleep', ['30'], 50)).rejects.toThrow('/bin/sleep 30 failed: timed out after 50 ms');
  });
});

describe('terminalRunner: a command that may ask the person something, bounded', () => {
  const run = terminalRunner(spawn);

  it('gives its exit code, and hands it its input whole', async () => {
    const file = join(await mkdtemp(join(tmpdir(), 'asha-cli-terminal-')), 'a b');
    const text = `${'x'.repeat(200_000)}\n`;
    expect(await run('/bin/sh', ['-c', 'umask 022 && /bin/cat >"$0"', file], 10_000, { input: text })).toBe(0);
    expect([await readFile(file, 'utf8'), (await stat(file)).mode & 0o777]).toEqual([text, 0o644]);
  });

  it('gives the exit code of one that ended without reading its input', async () => {
    expect(await run('/bin/sh', ['-c', 'exit 1'], 10_000, { input: 'x'.repeat(200_000) })).toBe(1);
  });

  it('lets a command with no input have the terminal’s own, and its errors, never its output', async () => {
    const child = new Child(9);
    const { calls, spawn: recorded } = recordingSpawn(child);
    const code = terminalRunner(recorded)('/usr/bin/sudo', ['x'], 10_000);
    child.emit('exit', 3, null);
    expect(await code).toBe(3);
    expect(calls).toEqual([
      { command: '/usr/bin/sudo', args: ['x'], options: { stdio: ['inherit', 'ignore', 'inherit'] } },
    ]);
  });

  it('rejects for one that cannot start, one ended by a signal, and one past its bound, which it kills', async () => {
    await expect(run('/no/such', [], 10_000)).rejects.toThrow('spawn /no/such ENOENT');
    await expect(run('/bin/sh', ['-c', 'kill -9 $$'], 10_000)).rejects.toThrow('/bin/sh was ended by SIGKILL');
    const child = new Child(9);
    await expect(terminalRunner(recordingSpawn(child).spawn)('/usr/bin/sudo', [], 20)).rejects.toThrow(
      '/usr/bin/sudo timed out after 20 ms',
    );
    expect(child.calls).toEqual(['kill SIGKILL']);
  });

  it('one that waits for a person is told of at its bound, never killed, and gives its own exit code', async () => {
    const late: string[] = [];
    const code = await run('/bin/sh', ['-c', 'sleep 0.3; exit 4'], 50, { late: () => late.push('late') });
    expect([code, late]).toEqual([4, ['late']]);
  });
});

describe('cliContext: what runCli is given by this process', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A repo root with a package.json of `version` and one compiled file, as a build leaves it. */
  async function builtRoot(version: string): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), 'asha-cli-root-'));
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'asha', version }));
    await mkdir(join(root, 'dist', 'src'), { recursive: true });
    await writeFile(join(root, 'dist', 'src', 'x.js'), 'export {};\n');
    return root;
  }

  /** A process recording what is written, killed and listened for; stdin a stream the test writes. */
  function fakeProcess(tty: { stdout: boolean; stderr: boolean }) {
    const written: string[] = [];
    const killed: unknown[] = [];
    const listeners: { event: string; listener: () => void }[] = [];
    const stdin = new PassThrough();
    const proc: CliProcess = {
      env: { ASHA_HOME: '/h' },
      stdout: { write: (text: string) => written.push(`out ${text}`), isTTY: tty.stdout },
      stderr: { write: (text: string) => written.push(`err ${text}`), isTTY: tty.stderr },
      stdin,
      execPath: '/usr/bin/node',
      pid: 1234,
      kill: (pid, signal) => killed.push([pid, signal]),
      once: (event, listener) => listeners.push({ event, listener }),
      on: (event, listener) => listeners.push({ event: `on ${event}`, listener }),
      off: (event, listener) => listeners.push({ event: `off ${event}`, listener }),
      cwd: () => '/work',
      getActiveResourcesInfo: () => ['TCPSocketWrap', 'Timeout'],
      exit: () => {
        written.push('exit');
      },
    };
    return { proc, written, killed, listeners, stdin };
  }

  const adapters = (isTerminal: boolean): CliAdapters => ({
    spawn: unexpected('spawn'),
    execFile: unexpected('execFile'),
    isatty: (fd) => fd === 0 && isTerminal,
  });

  it('gives the process, its build and the shared bounds as runCli reads them', async () => {
    const root = await builtRoot('1.2.3');
    const { proc, written, killed } = fakeProcess({ stdout: true, stderr: false });
    const ctx = cliContext(proc, { self: '/asha/main.js', root }, adapters(true));
    ctx.stdout('one');
    ctx.stderr('two');
    ctx.kill(55, 'SIGTERM');
    expect({
      env: ctx.env,
      written,
      killed,
      fetch: ctx.fetch === globalThis.fetch,
      root: ctx.root,
      version: ctx.version,
      build: ctx.build,
      pid: ctx.pid,
      adapters: [ctx.startDaemon, ctx.dependencies, ctx.isAlive, ctx.processRunning, ctx.pathExists],
      portalWrite: ctx.portal.writeFile === writePrivateFile,
      timing: ctx.timing,
      terminal: ctx.terminal,
      isTerminal: ctx.input.isTerminal,
      loginName: ctx.loginName(),
      cwd: ctx.cwd(),
      homeDir: ctx.homeDir(),
    }).toEqual({
      env: { ASHA_HOME: '/h' },
      written: ['out one', 'err two'],
      killed: [[55, 'SIGTERM']],
      fetch: true,
      root,
      version: '1.2.3',
      build: buildFingerprint(join(root, 'dist')),
      pid: 1234,
      adapters: [startDaemon, productionDependencies, isAlive, processRunning, pathExists],
      portalWrite: true,
      timing: {
        serverStartMs: 20_000,
        serverStopMs: SERVER_STOP_MS,
        streamIdleMs: STREAM_IDLE_MS,
        pollMs: 200,
        uploadAnswerMs: UPLOAD_ANSWER_MS,
        downloadIdleMs: DOWNLOAD_IDLE_MS,
      },
      terminal: { stdout: true, stderr: false },
      isTerminal: true,
      loginName: userInfo().username,
      cwd: '/work',
      homeDir: homedir(),
    });
    expect(cliContext(proc, { self: '/asha/main.js', root }, adapters(false)).input.isTerminal).toBe(false);
  });

  it('gives the service the system’s own launchd folder and domain, this user, and SIGUSR2', async () => {
    const root = await builtRoot('1.0.0');
    const { proc, listeners } = fakeProcess({ stdout: false, stderr: false });
    const { service } = cliContext(proc, { self: '/asha/main.js', root }, adapters(false));
    const { uid, username, homedir: folder } = userInfo();
    expect([service.domain, service.plistDir]).toEqual(['system', '/Library/LaunchDaemons']);
    expect(service.user()).toMatchObject({ uid, username, homedir: folder });
    service.restartSignal(() => undefined)();
    expect(listeners.map((each) => each.event)).toEqual(['on SIGUSR2', 'off SIGUSR2']);
  });

  it("reads stdin's lines through readLines, only once a command asks for them", async () => {
    const root = await builtRoot('1.0.0');
    const { proc, stdin } = fakeProcess({ stdout: false, stderr: false });
    const ctx = cliContext(proc, { self: '/asha/main.js', root }, adapters(false));
    const before = stdin.listenerCount('data');
    stdin.end('first\nsecond\n');
    const lines: string[] = [];
    for await (const line of ctx.input.lines) lines.push(line);
    expect({ before, lines }).toEqual({ before: 0, lines: ['first', 'second'] });
  });

  it('logs to logs/daemon.jsonl, each line echoed on stderr', async () => {
    const root = await builtRoot('1.0.0');
    const { proc, written } = fakeProcess({ stdout: false, stderr: false });
    const paths = harnessPaths({ ASHA_HOME: await mkdtemp(join(tmpdir(), 'asha-cli-log-')) });
    await mkdir(paths.logsDir, { recursive: true });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-05T12:00:00.000Z'));
    cliContext(proc, { self: '/asha/main.js', root }, adapters(false)).createLogger(paths).info('cli.test', { n: 1 });
    const line = '{"ts":"2026-11-05T12:00:00.000Z","level":"info","event":"cli.test","n":1}';
    expect({ file: await readFile(join(paths.logsDir, 'daemon.jsonl'), 'utf8'), written }).toEqual({
      file: `${line}\n`,
      written: [`err ${line}\n`],
    });
  });

  it('now is the clock, and sleep waits the time it is given', async () => {
    const root = await builtRoot('1.0.0');
    const ctx = cliContext(fakeProcess({ stdout: false, stderr: false }).proc, { self: '/s', root }, adapters(false));
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout'] });
    vi.setSystemTime(new Date('2026-11-05T12:00:00.000Z'));
    let slept = false;
    const sleeping = ctx.sleep(500).then(() => (slept = true));
    await vi.advanceTimersByTimeAsync(499);
    const early = slept;
    await vi.advanceTimersByTimeAsync(1);
    await sleeping;
    expect({ now: ctx.now(), early, slept }).toEqual({
      now: Date.parse('2026-11-05T12:00:00.500Z'),
      early: false,
      slept: true,
    });
  });

  it('interrupt resolves at SIGINT; shutdownSignals listens on the process until unsubscribed', async () => {
    const root = await builtRoot('1.0.0');
    const { proc, listeners } = fakeProcess({ stdout: false, stderr: false });
    const ctx = cliContext(proc, { self: '/s', root }, adapters(false));
    const interrupted = ctx.interrupt();
    const [sigint] = listeners;
    sigint?.listener();
    await interrupted;
    const signals: string[] = [];
    const unsubscribe = ctx.shutdownSignals((signal) => signals.push(signal));
    for (const { listener } of listeners.filter((l) => l.event.startsWith('on '))) listener();
    unsubscribe();
    expect({ events: listeners.map((l) => l.event), signals }).toEqual({
      events: ['SIGINT', 'on SIGINT', 'on SIGTERM', 'on SIGHUP', 'off SIGINT', 'off SIGTERM', 'off SIGHUP'],
      signals: ['SIGINT', 'SIGTERM', 'SIGHUP'],
    });
  });

  it("exitWhenHeld: past EXIT_HOLD_MS on a timer, what Node's _getActiveHandles lists is logged daemon.exit_held, then the process exits", async () => {
    const root = await builtRoot('1.0.0');
    const { proc, written } = fakeProcess({ stdout: false, stderr: false });
    const child = new Child(91);
    // Node's own process has it; the CliProcess type does not name it, so it is added as Node adds it.
    const held = Object.assign(proc, { _getActiveHandles: () => [child, 'not an object'] });
    const ctx = cliContext(held, { self: '/s', root }, adapters(false));
    const logger = new RecordingLogger();
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    ctx.exitWhenHeld(logger);
    await vi.advanceTimersByTimeAsync(EXIT_HOLD_MS - 1);
    const early = { entries: logger.entries.length, written: [...written] };
    await vi.advanceTimersByTimeAsync(1);
    expect(early).toEqual({ entries: 0, written: [] });
    expect(logger.entries).toEqual([
      {
        level: 'error',
        event: 'daemon.exit_held',
        fields: {
          error: new Error(`the process was still held ${String(EXIT_HOLD_MS)} ms after the daemon stopped`),
          resources: ['TCPSocketWrap', 'Timeout'],
          handles: ['Child', 'string'],
        },
      },
    ]);
    expect(written).toEqual(['exit']);
  });

  it("exitWhenHeld's one timer does not itself keep the process alive: it is unref'd, of EXIT_HOLD_MS", async () => {
    const root = await builtRoot('1.0.0');
    const ctx = cliContext(fakeProcess({ stdout: false, stderr: false }).proc, { self: '/s', root }, adapters(false));
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const armed = vi.spyOn(globalThis, 'setTimeout');
    ctx.exitWhenHeld(new RecordingLogger());
    const timer = present(armed.mock.results[0], "the guard's timer").value as NodeJS.Timeout;
    expect({ calls: armed.mock.calls.map((call) => call[1]), ref: timer.hasRef() }).toEqual({
      calls: [EXIT_HOLD_MS],
      ref: false,
    });
  });

  it('exitWhenHeld with a _getActiveHandles that gives no list names no handle', async () => {
    const root = await builtRoot('1.0.0');
    const { proc, written } = fakeProcess({ stdout: false, stderr: false });
    const ctx = cliContext(
      Object.assign(proc, { _getActiveHandles: () => 'no list' }),
      { self: '/s', root },
      adapters(false),
    );
    const logger = new RecordingLogger();
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    ctx.exitWhenHeld(logger);
    await vi.advanceTimersByTimeAsync(EXIT_HOLD_MS);
    expect([logger.entries.map((entry) => entry.fields['handles']), written]).toEqual([[[]], ['exit']]);
  });

  it('exitWhenHeld on a Node without _getActiveHandles still logs the kinds, and names no handle', async () => {
    const root = await builtRoot('1.0.0');
    const { proc, written } = fakeProcess({ stdout: false, stderr: false });
    const ctx = cliContext(proc, { self: '/s', root }, adapters(false));
    const logger = new RecordingLogger();
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    ctx.exitWhenHeld(logger);
    await vi.advanceTimersByTimeAsync(EXIT_HOLD_MS);
    expect(logger.entries).toEqual([
      {
        level: 'error',
        event: 'daemon.exit_held',
        fields: {
          error: new Error(`the process was still held ${String(EXIT_HOLD_MS)} ms after the daemon stopped`),
          resources: ['TCPSocketWrap', 'Timeout'],
          handles: [],
        },
      },
    ]);
    expect(written).toEqual(['exit']);
  });

  it("spawns the daemon with the process's node and this build's entry file, and opens the portal with the same spawn", async () => {
    const root = await builtRoot('1.0.0');
    const child = new Child(77);
    const { calls, spawn, spawned } = recordingSpawn(child);
    const ctx = cliContext(
      fakeProcess({ stdout: false, stderr: false }).proc,
      { self: '/asha/dist/src/cli/main.js', root },
      {
        ...adapters(false),
        spawn,
      },
    );
    const paths = harnessPaths({ ASHA_HOME: join(await mkdtemp(join(tmpdir(), 'asha-cli-sp-')), 'home') });
    const started = ctx.spawnServer(paths, {});
    await spawned;
    expect(calls).toHaveLength(1);
    child.emit('spawn');
    expect(await started).toBe(77);
    ctx.portal.open('/portal.html').kill();
    expect(calls.map((c) => [c.command, ...c.args])).toEqual([
      ['/usr/bin/node', '/asha/dist/src/cli/main.js', '--server'],
      ['open', '/portal.html'],
    ]);
  });

  it('reads ps through the execFile it is given', async () => {
    const root = await builtRoot('1.0.0');
    const files: string[] = [];
    const ctx = cliContext(
      fakeProcess({ stdout: false, stderr: false }).proc,
      { self: '/s', root },
      {
        ...adapters(false),
        execFile: (file, args, _options, callback) => {
          files.push([file, ...args].join(' '));
          callback(null, 'node x\n', '');
        },
      },
    );
    expect({ command: await ctx.processCommand(8), files }).toEqual({
      command: 'node x',
      files: ['ps -o command= -p 8'],
    });
  });
});
