// `SpawnProcessLauncher` and `SpawnInteractiveLauncher` (the daemon's process/launcher.ts) over real child processes:
// the non-watched launch (env, removeEnv, the log file, onOutput, onLine, the exit), a missing command, the kill paths
// — a watch killed alone among them — and the interactive launcher's writes, its false after end and after exit, and a
// stderr line past its bound. Then, over a fake child and a log file whose end the test holds, `exited` waiting for the
// log to close and a failed log write; a spawn that failed for want of descriptors; and the interactive input's errors.

import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { present } from '../../src/shared/assert-present.js';
import { CommandNotFound, LogWriteFailed, isAlive } from '../../src/daemon/process/index.js';
import {
  SpawnInteractiveLauncher,
  SpawnProcessLauncher,
  WATCH_PID_LINE,
  WATCH_SCRIPT,
  WATCH_SHELL,
  boundedLines,
  type InteractiveProcess,
  type LaunchedProcess,
  type LaunchOptions,
  type ProcessExit,
} from '../../src/daemon/process/launcher.js';
import { FakeChildProcess, HeldWriteStream } from '../helpers/fakes.js';

/**
 * A child as Node's spawn returns one that could not start for want of descriptors (EMFILE, ENFILE): no pid and no
 * pipes at all, whatever its type says, its 'error' and then its 'close' to come (ChildProcess.prototype.spawn returns
 * before making the pipes: Node v22.13.1's source, read 2026-10-23; the review's reproduction under `ulimit -n 128`).
 */
class UnspawnedChild extends EventEmitter {
  readonly pid = undefined;
}

// A double a test arms is what the next call of that function returns, and the call is recorded; every other call is
// the real one, so the real-process tests run real processes and real files — each real child kept in `spawned`, so a
// test can wait on its own events instead of the clock.
const armed = vi.hoisted(() => ({
  child: undefined as FakeChildProcess | UnspawnedChild | undefined,
  log: undefined as HeldWriteStream | undefined,
  calls: [] as unknown[][],
  spawned: [] as ChildProcess[],
}));

vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>();
  return {
    ...real,
    spawn: (command: string, args: readonly string[], options: SpawnOptions) => {
      const child = armed.child;
      if (child === undefined) {
        const started = real.spawn(command, args, options);
        armed.spawned.push(started);
        return started;
      }
      armed.child = undefined;
      armed.calls.push(['spawn', command, args, options]);
      return child;
    },
  };
});

vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  return {
    ...real,
    createWriteStream: (path: string, options: { flags: string }) => {
      const log = armed.log;
      if (log === undefined) return real.createWriteStream(path, options);
      armed.log = undefined;
      armed.calls.push(['createWriteStream', path, options]);
      return log;
    },
  };
});

const dirs: string[] = [];
/** Every pid and process group a test started that may outlive it, killed with SIGKILL afterwards. */
const leftovers: number[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  armed.child = armed.log = undefined;
  armed.calls = [];
  armed.spawned = [];
  for (const target of leftovers.splice(0)) {
    try {
      process.kill(target, 'SIGKILL');
    } catch (error) {
      // Already ended, what the test should have left: ESRCH, or EPERM for a group left with only processes not yet
      // reaped (macOS: the launcher's signalGroup says why).
      const { code } = error as NodeJS.ErrnoException;
      if (code !== 'ESRCH' && code !== 'EPERM') throw error;
    }
  }
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** Every callback node has queued — its next ticks, the promises they settle, its immediates — has run. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

/** A fresh temporary folder, removed after the run. */
async function workDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'asha-launcher-'));
  dirs.push(dir);
  return dir;
}

/** The child's exit, with vitest's own timeout as the bound. */
const exitOf = (exited: Promise<ProcessExit>): Promise<ProcessExit> => exited;

/** A promise and the function that resolves it, for a test that waits on a process's own output, never the clock. */
function resolvable<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

/**
 * `sh -c <script>` launched under the watch; resolves once the watch has named the command's pid, with the launch, the
 * watch's pid, the command's, and the watch's own child — each pid and the group killed after the test.
 */
async function watchedSh(script: string) {
  const named = resolvable<number>();
  const launched = new SpawnProcessLauncher().launch('sh', ['-c', script], {
    env: {},
    logFile: null,
    dieWithParent: true,
    onLine: (line) => {
      const pid = WATCH_PID_LINE.exec(line)?.[1];
      if (pid !== undefined) named.resolve(Number(pid));
    },
  });
  const watchPid = present(launched.pid, "the watch's pid");
  leftovers.push(-watchPid);
  const command = await named.promise;
  leftovers.push(command);
  expect(armed.spawned.map((child) => child.pid)).toEqual([watchPid]);
  return { launched, watchPid, command, watch: present(armed.spawned[0], 'the watch spawned') };
}

describe('SpawnProcessLauncher (R1-COVERAGE-007: the unwatched launch paths)', () => {
  it('launches a command: its stdout and stderr reach onOutput and onLine, its exit settles with its code', async () => {
    const dir = await workDir();
    const logFile = join(dir, 'out.log');
    const output: Buffer[] = [];
    const lines: string[] = [];
    const launched = new SpawnProcessLauncher().launch('sh', ['-c', 'echo on-stdout; echo on-stderr >&2; exit 7'], {
      env: {},
      logFile,
      onOutput: (chunk) => output.push(chunk),
      onLine: (line) => lines.push(line),
    });
    expect(await exitOf(launched.exited)).toEqual({ code: 7, signal: null });
    // Two pipes: which line comes first is the system's, so each is compared as its sorted lines, whole.
    const sortedLines = (text: string) => text.split('\n').sort((a, b) => a.localeCompare(b));
    expect([...lines].sort((a, b) => a.localeCompare(b))).toEqual(['on-stderr', 'on-stdout']);
    expect(sortedLines(output.map((c) => c.toString()).join(''))).toEqual(['', 'on-stderr', 'on-stdout']);
    // Both streams were piped into the log file too, all of it written by the time `exited` settled.
    expect(sortedLines(await readFile(logFile, 'utf8'))).toEqual(['', 'on-stderr', 'on-stdout']);
  });

  it('removes the names removeEnv says from the inherited environment, and adds the ones env names', async () => {
    const marker = `ASHA_LAUNCHER_TEST_${process.pid.toString(36)}`;
    // In the test runner's environment for each child to inherit; afterEach's vi.unstubAllEnvs takes the name out
    // again (an assignment of undefined would leave it, as the string 'undefined').
    vi.stubEnv(marker, '1');
    const script = `printf '%s %s\\n' "\${${marker}-unset}" "\${ASHA_LAUNCHER_ADDED-unset}"`;
    /** What the child launched with `options` prints: the marker's value and ASHA_LAUNCHER_ADDED's, each or `unset`. */
    const printed = async (options: Pick<LaunchOptions, 'env' | 'removeEnv'>): Promise<string> => {
      const output: Buffer[] = [];
      const launched = new SpawnProcessLauncher().launch('sh', ['-c', script], {
        ...options,
        logFile: null,
        onOutput: (chunk) => output.push(chunk),
      });
      expect(await exitOf(launched.exited)).toEqual({ code: 0, signal: null });
      return Buffer.concat(output).toString('utf8');
    };
    expect([
      await printed({ env: {} }),
      await printed({ env: { ASHA_LAUNCHER_ADDED: 'yes' } }),
      await printed({ env: { ASHA_LAUNCHER_ADDED: 'yes' }, removeEnv: [marker] }),
    ]).toEqual(['1 unset\n', '1 yes\n', 'unset yes\n']);
    // Removed for that child alone: the daemon's own environment still holds it.
    expect(process.env[marker]).toBe('1');
  });

  it('removes every inherited name that begins with one of removeEnvPrefixes, and no other (model-training-team R37)', async () => {
    vi.stubEnv('LLAMA_ARG_CACHE_REUSE', '256');
    vi.stubEnv('LLAMA_API_KEY_TEST_KEPT', 'kept');
    const script = `printf '%s %s\\n' "\${LLAMA_ARG_CACHE_REUSE-unset}" "\${LLAMA_API_KEY_TEST_KEPT-unset}"`;
    const output: Buffer[] = [];
    const launched = new SpawnProcessLauncher().launch('sh', ['-c', script], {
      env: {},
      removeEnvPrefixes: ['LLAMA_ARG_'],
      logFile: null,
      onOutput: (chunk) => output.push(chunk),
    });
    expect(await exitOf(launched.exited)).toEqual({ code: 0, signal: null });
    expect(Buffer.concat(output).toString('utf8')).toBe('unset kept\n');
    expect(process.env['LLAMA_ARG_CACHE_REUSE']).toBe('256');
  });

  it('a launcher made with inheritEnv false gives its command exactly the env it names, watched or not: a canary in the daemon stays out (3d-modeler R7)', async () => {
    const canary = `ASHA_CANARY_SECRET_${process.pid.toString(36)}`;
    vi.stubEnv(canary, 'leaked');
    const given = { PATH: '/usr/bin:/bin', TMPDIR: await workDir(), PYTHONNOUSERSITE: '1' };
    const byName = (a: string, b: string) => a.localeCompare(b);
    /** What `/usr/bin/env` prints, launched as the host executor's server is (its own working folder): the watch's pid line apart. */
    const printed = async (launcher: SpawnProcessLauncher, dieWithParent: boolean) => {
      const lines: string[] = [];
      const launched = launcher.launch('/usr/bin/env', [], {
        env: given,
        cwd: given.TMPDIR,
        logFile: null,
        dieWithParent,
        onLine: (line) => lines.push(line),
      });
      if (dieWithParent) leftovers.push(-present(launched.pid, 'the watch started'));
      expect(await exitOf(launched.exited)).toEqual({ code: 0, signal: null });
      const watchLines = lines.filter((line) => WATCH_PID_LINE.test(line));
      return { env: lines.filter((line) => !WATCH_PID_LINE.test(line)).sort(byName), watchLines: watchLines.length };
    };
    const exactly = ['PATH=/usr/bin:/bin', 'PYTHONNOUSERSITE=1', `TMPDIR=${given.TMPDIR}`];
    const exact = new SpawnProcessLauncher({ inheritEnv: false });
    // Unwatched, and under the watch — the host executor's way — which must add nothing (dash exports PWD unless told).
    expect([await printed(exact, false), await printed(exact, true)]).toEqual([
      { env: exactly, watchLines: 0 },
      { env: exactly, watchLines: 1 },
    ]);
    // Every other launcher inherits the daemon's environment, as it always has: the canary reaches its command.
    expect((await printed(new SpawnProcessLauncher(), false)).env).toContain(`${canary}=leaked`);
  });

  it('a command that exists nowhere rejects the exit with CommandNotFound, naming the command, and opens no log', async () => {
    const dir = await workDir();
    const launched = new SpawnProcessLauncher().launch('asha-no-such-command-4f08', [], {
      env: {},
      logFile: join(dir, 'never.log'),
    });
    expect(launched.pid).toBeUndefined();
    await expect(launched.exited).rejects.toEqual(new CommandNotFound('asha-no-such-command-4f08'));
    expect(await readdir(dir)).toEqual([]);
  });

  it('a kill of a live unwatched child ends it with the signal it was given', async () => {
    const launched = new SpawnProcessLauncher().launch('sleep', ['30'], { env: {}, logFile: null });
    expect(launched.pid).not.toBeUndefined();
    launched.kill('SIGKILL');
    expect(await exitOf(launched.exited)).toEqual({ code: null, signal: 'SIGKILL' });
  });
});

describe("SpawnProcessLauncher's kill: a watch killed alone, its pipes held, and its group (R2-DESIGN-034)", () => {
  it("once its pipes have closed, a watched kill signals no group: that group's id may be another's by then", async () => {
    const { launched } = await watchedSh('exec sleep 30');
    launched.kill('SIGTERM');
    // The command ended by the one SIGTERM the watch passed on: 128 + 15.
    expect(await exitOf(launched.exited)).toEqual({ code: 143, signal: null });
    const kill = vi.spyOn(process, 'kill');
    launched.kill('SIGKILL');
    launched.kill('SIGTERM');
    expect(kill.mock.calls).toEqual([]);
  });

  it("a watch killed alone, its command running on: kill('SIGKILL') reaches the command through the group, and exited settles with the watch's own death (R2-DESIGN-034)", async () => {
    const { launched, watchPid, watch } = await watchedSh('exec sleep 300');
    const watchExit = once(watch, 'exit');
    process.kill(watchPid, 'SIGKILL');
    expect(await watchExit).toEqual([null, 'SIGKILL']);
    const kill = vi.spyOn(process, 'kill');
    launched.kill('SIGKILL');
    expect(kill.mock.calls).toEqual([[-watchPid, 'SIGKILL']]);
    // Settled at all only once the command, which holds the pipes, has ended.
    expect(await exitOf(launched.exited)).toEqual({ code: null, signal: 'SIGKILL' });
  });

  it("a watch killed alone: a stop's SIGTERM, which the dead watch cannot pass on, goes to its group, so the command gets it and exited settles (R2-DESIGN-034)", async () => {
    const { launched, watchPid, watch } = await watchedSh('exec sleep 300');
    const watchExit = once(watch, 'exit');
    process.kill(watchPid, 'SIGKILL');
    expect(await watchExit).toEqual([null, 'SIGKILL']);
    const kill = vi.spyOn(process, 'kill');
    launched.kill('SIGTERM');
    expect(kill.mock.calls).toEqual([[-watchPid, 'SIGTERM']]);
    expect(await exitOf(launched.exited)).toEqual({ code: null, signal: 'SIGKILL' });
  });

  it("kill('SIGKILL') settles exited at the process's own exit, though a process it started still holds its pipes, which is left running (R2-DESIGN-034)", async () => {
    const started = resolvable<number>();
    const launched = new SpawnProcessLauncher().launch('sh', ['-c', 'sleep 30 & echo $!; wait'], {
      env: {},
      logFile: null,
      onLine: (line) => {
        started.resolve(Number(line));
      },
    });
    const sleeping = await started.promise;
    leftovers.push(sleeping);
    launched.kill('SIGKILL');
    expect(await exitOf(launched.exited)).toEqual({ code: null, signal: 'SIGKILL' });
    expect(isAlive(sleeping)).toBe(true);
  });

  /** `llama-server` launched under the watch on a fake child (its pid 4321), with no log. */
  function launchWatched(child: FakeChildProcess = new FakeChildProcess()) {
    armed.child = child;
    const launched = new SpawnProcessLauncher().launch('llama-server', ['--port', '0'], {
      env: {},
      logFile: null,
      dieWithParent: true,
    });
    return { child, launched };
  }

  /** The watch spawned as the launcher spawns it: WATCH_SHELL running WATCH_SCRIPT, its own group's leader. */
  const SPAWN_WATCH = () => [
    'spawn',
    WATCH_SHELL,
    ['-c', WATCH_SCRIPT, 'asha-watch', 'llama-server', '--port', '0'],
    { env: { ...process.env }, stdio: ['pipe', 'pipe', 'pipe'], detached: true },
  ];

  /** A fake watch that has exited — killed alone — its pipes still held: its signal set, as Node sets it at the exit. */
  class KilledWatch extends FakeChildProcess {
    override readonly signalCode: NodeJS.Signals | null = 'SIGKILL';
  }

  const errno = (code: string) => Object.assign(new Error(`kill ${code}`), { code, errno: -1, syscall: 'kill' });

  it('a SIGTERM to a running watch goes to it alone; to one that has exited, to its group; a SIGKILL to the group either way, its pipes ended', () => {
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    const running = launchWatched();
    running.launched.kill('SIGTERM');
    const killed = launchWatched(new KilledWatch());
    killed.launched.kill('SIGTERM');
    expect({ calls: kill.mock.calls, running: running.child.signals, killed: killed.child.signals }).toEqual({
      calls: [[-4321, 'SIGTERM']],
      running: ['SIGTERM'],
      killed: [],
    });
    const ended = () =>
      [running, killed].map(({ child }) => [child.stdout.destroyed, child.stderr.destroyed, child.signals]);
    expect(ended()).toEqual([
      [false, false, ['SIGTERM']],
      [false, false, []],
    ]);
    running.launched.kill('SIGKILL');
    killed.launched.kill('SIGKILL');
    expect(kill.mock.calls).toEqual([
      [-4321, 'SIGTERM'],
      [-4321, 'SIGKILL'],
      [-4321, 'SIGKILL'],
    ]);
    expect(ended()).toEqual([
      [true, true, ['SIGTERM']],
      [true, true, []],
    ]);
    expect(armed.calls).toEqual([SPAWN_WATCH(), SPAWN_WATCH()]);
  });

  it('a group already ended — ESRCH, or EPERM for one left with only processes not yet reaped — is what was asked; any other failure is thrown', () => {
    const kill = vi
      .spyOn(process, 'kill')
      .mockImplementationOnce(() => {
        throw errno('ESRCH');
      })
      .mockImplementationOnce(() => {
        throw errno('EPERM');
      })
      .mockImplementationOnce(() => {
        throw errno('EINVAL');
      });
    const { child, launched } = launchWatched(new KilledWatch());
    launched.kill('SIGKILL');
    launched.kill('SIGTERM');
    const thrown = (() => {
      try {
        launched.kill('SIGHUP');
        return undefined;
      } catch (error) {
        return error;
      }
    })();
    expect(thrown).toEqual(errno('EINVAL'));
    expect(kill.mock.calls).toEqual([
      [-4321, 'SIGKILL'],
      [-4321, 'SIGTERM'],
      [-4321, 'SIGHUP'],
    ]);
    expect(child.signals).toEqual([]);
    expect(armed.calls).toEqual([SPAWN_WATCH()]);
  });

  it('once its pipes have closed, no signal reaches the group, nor the watch', async () => {
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    const { child, launched } = launchWatched(new KilledWatch());
    child.emit('close', null, 'SIGKILL');
    expect(await launched.exited).toEqual({ code: null, signal: 'SIGKILL' });
    launched.kill('SIGTERM');
    launched.kill('SIGKILL');
    expect({ calls: kill.mock.calls, signals: child.signals }).toEqual({ calls: [], signals: [] });
    expect(armed.calls).toEqual([SPAWN_WATCH()]);
  });
});

describe("SpawnProcessLauncher's log file: exited settles once it is closed, and a failed write rejects exited", () => {
  const LOG = '/logs/sh.log';
  const ENV = { ASHA_TEST: 'yes' };

  /** `sh` launched on a fake child, its log the held stream; `settled` turns true once `exited` has settled. */
  function launchHeld(options: Partial<LaunchOptions> = {}) {
    const child = new FakeChildProcess();
    const log = new HeldWriteStream();
    armed.child = child;
    armed.log = log;
    const launched = new SpawnProcessLauncher().launch('sh', ['-c', 'true'], { env: ENV, logFile: LOG, ...options });
    const state = { settled: false };
    launched.exited.then(
      () => (state.settled = true),
      () => (state.settled = true),
    );
    return { child, log, launched, state };
  }

  /** The calls the launch made: the child spawned with its stdio piped, and its log opened for appending. */
  const LAUNCH_CALLS = () => [
    ['spawn', 'sh', ['-c', 'true'], { env: { ...process.env, ...ENV }, stdio: ['ignore', 'pipe', 'pipe'] }],
    ['createWriteStream', LOG, { flags: 'a' }],
  ];

  const enospc = () =>
    Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC', syscall: 'write' });

  it('is still pending after the child has closed, and settles with its exit once the log has closed after its last write', async () => {
    const { child, log, launched, state } = launchHeld();
    child.stdout.end('on-stdout\n');
    await settle();
    child.stderr.end('on-stderr\n');
    await settle();
    child.emit('close', 7, null);
    await settle();

    // The child has closed and the log's end is asked for, but held: `exited` has not settled.
    expect({ settled: state.settled, ending: log.ending, written: log.written }).toEqual({
      settled: false,
      ending: true,
      written: ['on-stdout\n', 'on-stderr\n'],
    });
    log.finish();
    expect(await launched.exited).toEqual({ code: 7, signal: null });
    expect(armed.calls).toEqual(LAUNCH_CALLS());
    expect(child.signals).toEqual([]);
  });

  /** A started process's own 'error': its handle failed, a kill refused. */
  const refusedKill = () => Object.assign(new Error('kill EPERM'), { code: 'EPERM', errno: -1, syscall: 'kill' });

  it("an error of the started process's own (a kill refused) rejects exited, naming it, only once its log has closed", async () => {
    const { child, log, launched, state } = launchHeld();
    const refused = refusedKill();
    child.emit('error', refused);
    await settle();

    expect({ settled: state.settled, ending: log.ending }).toEqual({ settled: false, ending: true });
    log.finish();
    const error = await launched.exited.catch((e: unknown) => e);
    expect(error).toEqual(new Error('sh failed: kill EPERM', { cause: refused }));
    expect((error as Error).cause).toBe(refused);
    // Nothing else: the child signalled by no one, and nothing written to its log.
    expect({ calls: armed.calls, signals: child.signals, written: log.written }).toEqual({
      calls: LAUNCH_CALLS(),
      signals: [],
      written: [],
    });
  });

  it('a log write that fails leaves the process, onOutput and onLine running, and rejects exited at its exit with LogWriteFailed', async () => {
    const lines: string[] = [];
    const output: string[] = [];
    const { child, log, launched, state } = launchHeld({
      onLine: (line) => lines.push(line),
      onOutput: (chunk) => output.push(chunk.toString('utf8')),
    });
    child.stdout.write('before\n');
    await settle();
    const disk = enospc();
    log.fail(disk);
    await settle();
    // After the failure, both streams still reach onOutput and onLine (never paused by the log's unpipe).
    child.stdout.write('after\n');
    await settle();
    child.stderr.write('late\n');
    await settle();

    expect({ settled: state.settled, lines, output, written: log.written }).toEqual({
      settled: false,
      lines: ['before', 'after', 'late'],
      output: ['before\n', 'after\n', 'late\n'],
      written: ['before\n'],
    });
    child.stdout.end();
    child.stderr.end();
    await settle();
    child.emit('close', null, 'SIGTERM');

    const error = await launched.exited.catch((e: unknown) => e);
    expect(error).toEqual(new LogWriteFailed(LOG, 'sh exited (code null, signal SIGTERM)', disk));
    expect((error as LogWriteFailed).message).toBe(
      'sh exited (code null, signal SIGTERM), and its log file /logs/sh.log could not be written: ' +
        'ENOSPC: no space left on device, write',
    );
    expect((error as LogWriteFailed).cause).toBe(disk);
    // An exit is no failure of the process's own: none is carried, only the write's.
    expect({ processError: (error as LogWriteFailed).processError, errors: (error as LogWriteFailed).errors }).toEqual({
      processError: undefined,
      errors: [disk],
    });
    expect(armed.calls).toEqual(LAUNCH_CALLS());
    expect(child.signals).toEqual([]);
  });

  it('a log that cannot be opened, for a process whose handle then fails: LogWriteFailed naming both, carrying that failure whole, its type and cause kept (R2-DESIGN-039)', async () => {
    const { child, log, launched } = launchHeld();
    const missing = Object.assign(new Error("ENOENT: no such file or directory, open '/logs/sh.log'"), {
      code: 'ENOENT',
    });
    log.fail(missing);
    await settle();
    const refused = refusedKill();
    child.emit('error', refused);

    const error = await launched.exited.catch((e: unknown) => e);
    const failure = new Error('sh failed: kill EPERM', { cause: refused });
    expect(error).toEqual(new LogWriteFailed(LOG, failure, missing));
    const failed = error as LogWriteFailed;
    expect({
      message: failed.message,
      processError: failed.processError,
      errors: failed.errors,
      cause: failed.cause,
    }).toEqual({
      message:
        "sh failed: kill EPERM, and its log file /logs/sh.log could not be written: ENOENT: no such file or directory, open '/logs/sh.log'",
      processError: failure,
      errors: [failure, missing],
      cause: missing,
    });
    expect(failed.processError?.cause).toBe(refused);
    // Nothing else: the child signalled by no one, and nothing written to the log that failed.
    expect({ calls: armed.calls, signals: child.signals, written: log.written }).toEqual({
      calls: LAUNCH_CALLS(),
      signals: [],
      written: [],
    });
  });
});

describe('a spawn that failed — for want of descriptors, or with no file to run — rejects exited, touching no pipe and opening no log (R2-DESIGN-036)', () => {
  /** The error Node emits for a spawn of `file` that failed with `code` (Node 22.13.1's shape: errno, syscall, path, spawnargs). */
  const spawnError = (file: string, args: readonly string[], code: 'EMFILE' | 'ENOENT') =>
    Object.assign(new Error(`spawn ${file} ${code}`), {
      code,
      errno: code === 'EMFILE' ? -24 : -2,
      syscall: `spawn ${file}`,
      path: file,
      spawnargs: [...args],
    });

  /** Arms the next spawn with an unspawned child and a log nothing may open; resolves `exited`'s rejection after `code`. */
  async function failedLaunch(
    launch: () => Promise<ProcessExit>,
    file: string,
    args: readonly string[],
    code: 'EMFILE' | 'ENOENT',
  ) {
    const child = new UnspawnedChild();
    armed.child = child;
    armed.log = new HeldWriteStream();
    const exited = launch();
    const error = spawnError(file, args, code);
    // A spawn that fails emits 'error', then 'close' (Node 22.13.1, run 2026-10-23: ENOENT, then close -2).
    child.emit('error', error);
    child.emit('close', code === 'EMFILE' ? -24 : -2, null);
    return { rejected: await exited.catch((e: unknown) => e), error };
  }

  it('unwatched, with a log file, onOutput and onLine: "<command> failed to start", its error the cause; kill does nothing', async () => {
    const kill = vi.spyOn(process, 'kill');
    let launched: LaunchedProcess | undefined;
    const { rejected, error } = await failedLaunch(
      () => {
        launched = new SpawnProcessLauncher().launch('sh', ['-c', 'true'], {
          env: {},
          logFile: '/logs/sh.log',
          onOutput: () => undefined,
          onLine: () => undefined,
        });
        return launched.exited;
      },
      'sh',
      ['-c', 'true'],
      'EMFILE',
    );
    expect(rejected).toEqual(new Error('sh failed to start: spawn sh EMFILE', { cause: error }));
    expect((rejected as Error).cause).toBe(error);
    const started = present(launched, 'the launch');
    expect(started.pid).toBeUndefined();
    started.kill('SIGKILL');
    started.kill('SIGTERM');
    expect(kill.mock.calls).toEqual([]);
    expect(armed.calls).toEqual([
      ['spawn', 'sh', ['-c', 'true'], { env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'] }],
    ]);
  });

  it('watched, the file spawned is the watch\'s shell, and so the one named: "failed to start" for EMFILE, CommandNotFound for its absence (R2-DESIGN-035)', async () => {
    const args = ['-c', WATCH_SCRIPT, 'asha-watch', 'llama-server', '--port', '0'];
    const watched = () =>
      new SpawnProcessLauncher().launch('llama-server', ['--port', '0'], {
        env: {},
        logFile: '/logs/llama.log',
        onLine: () => undefined,
        dieWithParent: true,
      }).exited;
    const emfile = await failedLaunch(watched, WATCH_SHELL, args, 'EMFILE');
    const enoent = await failedLaunch(watched, WATCH_SHELL, args, 'ENOENT');
    expect([emfile.rejected, enoent.rejected]).toEqual([
      new Error(`${WATCH_SHELL} failed to start: spawn ${WATCH_SHELL} EMFILE`, { cause: emfile.error }),
      new CommandNotFound(WATCH_SHELL),
    ]);
    const spawned = [
      'spawn',
      WATCH_SHELL,
      args,
      { env: { ...process.env }, stdio: ['pipe', 'pipe', 'pipe'], detached: true },
    ];
    expect(armed.calls).toEqual([spawned, spawned]);
  });

  it('interactive: exited rejects "<command> failed to start"; write answers false, and end and kill do nothing', async () => {
    const kill = vi.spyOn(process, 'kill');
    let launched: InteractiveProcess | undefined;
    const { rejected, error } = await failedLaunch(
      () => {
        launched = new SpawnInteractiveLauncher().launchInteractive('docker', ['run', 'm'], {
          env: {},
          onStdout: () => undefined,
          onStderrLine: () => undefined,
        });
        return launched.exited;
      },
      'docker',
      ['run', 'm'],
      'EMFILE',
    );
    expect(rejected).toEqual(new Error('docker failed to start: spawn docker EMFILE', { cause: error }));
    const started = present(launched, 'the launch');
    expect(started.write('x\n')).toBe(false);
    started.end();
    started.kill('SIGKILL');
    expect(kill.mock.calls).toEqual([]);
    expect(armed.calls).toEqual([
      ['spawn', 'docker', ['run', 'm'], { env: { ...process.env }, stdio: ['pipe', 'pipe', 'pipe'] }],
    ]);
  });
});

describe("SpawnInteractiveLauncher's standard input over a fake child: EPIPE closes it, any other failure rejects exited, and no write follows end() (R2-DESIGN-037)", () => {
  /** `docker run m` launched on a fake child. */
  function launchFake() {
    const child = new FakeChildProcess();
    armed.child = child;
    const launched = new SpawnInteractiveLauncher().launchInteractive('docker', ['run', 'm'], {
      env: { DOCKER_HOST: 'unix:///colima.sock' },
      onStdout: () => undefined,
      onStderrLine: () => undefined,
    });
    return { child, launched };
  }

  const SPAWN_DOCKER = () => [
    'spawn',
    'docker',
    ['run', 'm'],
    { env: { ...process.env, DOCKER_HOST: 'unix:///colima.sock' }, stdio: ['pipe', 'pipe', 'pipe'] },
  ];

  const inputError = (code: string) => Object.assign(new Error(`${code}: write failed`), { code, syscall: 'write' });

  it('an input failure other than EPIPE closes the input, and rejects exited at the exit, naming both, the failure its cause', async () => {
    const { child, launched } = launchFake();
    const eio = inputError('EIO');
    child.stdin.emit('error', eio);
    expect(launched.write('lost\n')).toBe(false);
    child.emit('close', 0, null);
    const error = await launched.exited.catch((e: unknown) => e);
    expect(error).toEqual(
      new Error('docker exited (code 0, signal null), and its standard input failed: EIO: write failed', {
        cause: eio,
      }),
    );
    expect((error as Error).cause).toBe(eio);
    expect(armed.calls).toEqual([SPAWN_DOCKER()]);
  });

  it("EPIPE — the process closed its input — closes the input, and the exit is exited's to report, as it is", async () => {
    const { child, launched } = launchFake();
    child.stdin.emit('error', inputError('EPIPE'));
    expect(launched.write('lost\n')).toBe(false);
    child.emit('close', 3, null);
    expect(await launched.exited).toEqual({ code: 3, signal: null });
    expect(armed.calls).toEqual([SPAWN_DOCKER()]);
  });

  it('a write after end() answers false and writes nothing: the input holds only what came before, and the exit settles as it is', async () => {
    const { child, launched } = launchFake();
    expect(launched.write('one\n')).toBe(true);
    launched.end();
    expect(launched.write('two\n')).toBe(false);
    await settle();
    expect(String(child.stdin.read())).toBe('one\n');
    child.emit('close', 0, null);
    expect(await launched.exited).toEqual({ code: 0, signal: null });
    expect(armed.calls).toEqual([SPAWN_DOCKER()]);
  });

  it("an error of the started process's own (a kill refused) rejects exited, naming it, and closes the input", async () => {
    const { child, launched } = launchFake();
    const refused = Object.assign(new Error('kill EPERM'), { code: 'EPERM', errno: -1, syscall: 'kill' });
    child.emit('error', refused);
    const error = await launched.exited.catch((e: unknown) => e);
    expect(error).toEqual(new Error('docker failed: kill EPERM', { cause: refused }));
    expect(launched.write('x\n')).toBe(false);
    expect(armed.calls).toEqual([SPAWN_DOCKER()]);
  });
});

describe('SpawnInteractiveLauncher (R1-COVERAGE-007: the interactive paths)', () => {
  /** Node's error for a spawn of `file`, a file that is not executable (Node 22.13.1's shape). */
  const eacces = (file: string) =>
    Object.assign(new Error(`spawn ${file} EACCES`), {
      errno: -13,
      code: 'EACCES',
      syscall: `spawn ${file}`,
      path: file,
      spawnargs: [],
    });

  it('passes its env, its stdout streams, and stderr line by line; writes reach the child, end closes the input', async () => {
    const dir = await workDir();
    const script = join(dir, 'echo.sh');
    await writeFile(
      script,
      'while IFS= read -r line; do echo "got:$line"; done; echo "done $ASHA_INTERACTIVE_TEST" >&2\n',
    );
    const out: Buffer[] = [];
    const errLines: string[] = [];
    const child = new SpawnInteractiveLauncher().launchInteractive('sh', [script], {
      env: { ASHA_INTERACTIVE_TEST: 'yes' },
      onStdout: (chunk) => out.push(chunk),
      onStderrLine: (line) => errLines.push(line),
    });
    expect(child.write('one\n')).toBe(true);
    child.end();
    // The input is closed: a write after it answers false, writing nothing (R2-DESIGN-037: it answered true).
    expect(child.write('two\n')).toBe(false);
    expect(await exitOf(child.exited)).toEqual({ code: 0, signal: null });
    expect(out.map((c) => c.toString()).join('')).toBe('got:one\n');
    expect(errLines).toEqual(['done yes']);
    expect(child.write('three\n')).toBe(false);
  });

  it('a child that exited with its input still open answers a following write false: its exit closed the input', async () => {
    const dir = await workDir();
    const script = join(dir, 'quick.sh');
    await writeFile(script, 'exit 0\n'); // exits with stdin still open
    const child = new SpawnInteractiveLauncher().launchInteractive('sh', [script], {
      env: {},
      onStdout: () => undefined,
      onStderrLine: () => undefined,
    });
    expect(await exitOf(child.exited)).toEqual({ code: 0, signal: null });
    // Decided by the exit, which closed the input before `exited` settled: no write had failed. The EPIPE arm — a write
    // the running child cannot read — is the real child's test below, and the fake child's above.
    expect(child.write('late\n')).toBe(false);
  });

  it('a child already exited answers every write false, and its stderr lines past the bound are cut with the count', async () => {
    const dir = await workDir();
    // A line twice the 16,384-character bound, then the exit.
    const script = join(dir, 'long.sh');
    // awk prints one line of 2^15 = 32,768 x's to stderr, then sh leaves: the bound keeps the first 16,384 and counts
    // the 16,384 past it.
    await writeFile(
      script,
      'awk \'BEGIN { s = "x"; for (i = 0; i < 15; i++) s = s s; print s > "/dev/stderr"; }\'; exit 0\n',
    );
    const lines: string[] = [];
    const child = new SpawnInteractiveLauncher().launchInteractive('sh', [script], {
      env: {},
      onStdout: () => undefined,
      onStderrLine: (line) => {
        lines.push(line);
      },
    });
    expect(await exitOf(child.exited)).toEqual({ code: 0, signal: null });
    expect(lines).toEqual([`${'x'.repeat(16_384)} [16384 characters past 16384 dropped]`]);
    expect(child.write('x\n')).toBe(false);
    child.kill('SIGKILL');
  });

  it('an unwatched command that fails to start (not ENOENT) rejects the exit naming the command', async () => {
    // EACCES: a file that exists, is executable-looking, and is not.
    const dir = await workDir();
    const notExecutable = join(dir, 'not-executable');
    await writeFile(notExecutable, 'not a program\n', { mode: 0o644 });
    const launched = new SpawnProcessLauncher().launch(notExecutable, [], { env: {}, logFile: null });
    const error = await launched.exited.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toEqual(
      new Error(`${notExecutable} failed to start: spawn ${notExecutable} EACCES`, { cause: eacces(notExecutable) }),
    );
  });

  it('an interactive command that fails to start (not ENOENT) rejects the exit naming the command', async () => {
    const dir = await workDir();
    const notExecutable = join(dir, 'not-executable');
    await writeFile(notExecutable, 'not a program\n', { mode: 0o644 });
    const child = new SpawnInteractiveLauncher().launchInteractive(notExecutable, [], {
      env: {},
      onStdout: () => undefined,
      onStderrLine: () => undefined,
    });
    await expect(child.exited).rejects.toEqual(
      new Error(`${notExecutable} failed to start: spawn ${notExecutable} EACCES`, { cause: eacces(notExecutable) }),
    );
  });

  it('a write the running child can no longer read fails EPIPE: later writes answer false, and its exit is reported as it is (the EPIPE arm)', async () => {
    const closed = resolvable<undefined>();
    // It closes its input, says so, and runs on until killed.
    const child = new SpawnInteractiveLauncher().launchInteractive(
      'sh',
      ['-c', 'exec 0<&-; echo closed; exec sleep 30'],
      {
        env: {},
        onStdout: () => {
          closed.resolve(undefined);
        },
        onStderrLine: () => undefined,
      },
    );
    leftovers.push(present(present(armed.spawned[0], 'the child spawned').pid, 'its pid'));
    await closed.promise;
    const input = present(present(armed.spawned[0], 'the child spawned').stdin, 'its standard input');
    const failed = once(input, 'error');
    expect(child.write('unread\n')).toBe(true);
    const [epipe] = (await failed) as [NodeJS.ErrnoException];
    expect(epipe.code).toBe('EPIPE');
    expect(child.write('after\n')).toBe(false);
    child.kill('SIGKILL');
    expect(await exitOf(child.exited)).toEqual({ code: null, signal: 'SIGKILL' });
  });

  it('a command that exists nowhere rejects the exit with CommandNotFound (interactive)', async () => {
    const child = new SpawnInteractiveLauncher().launchInteractive('asha-no-such-command-4f08', [], {
      env: {},
      onStdout: () => undefined,
      onStderrLine: () => undefined,
    });
    await expect(child.exited).rejects.toEqual(new CommandNotFound('asha-no-such-command-4f08'));
    expect(child.write('x\n')).toBe(false);
  });
});

describe('boundedLines (the shared splitter, its uncovered arms)', () => {
  it('a final chunk with no newline is held until end, CRLF is stripped, and end emits a held remainder', () => {
    const lines: string[] = [];
    const b = boundedLines((l) => lines.push(l), 100);
    b.push('one\r\npartial');
    expect(lines).toEqual(['one']);
    b.end();
    expect(lines).toEqual(['one', 'partial']);
  });
});
