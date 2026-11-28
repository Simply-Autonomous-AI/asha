// ExecCommandRunner.stream against real processes (docs/plans/archive/agent-persistence.md R11): standard input from an
// iterable, standard output to a consumer that can stop the command, standard error kept (its last 64 KiB) or written
// to a file and handed to onStderr either way, env added, every call bounded — a process the command started that
// holds its pipes included. Then, over a fake child and a file whose end the test
// holds, the end waiting for that file and a failed write to it; a pipe the command closed; a spawn that failed for
// want of descriptors; and a chunk standard output still holds when the input fails, which reaches no reader.

import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  CommandNotFound,
  CommandTimedOut,
  ExecCommandRunner,
  isAlive,
  LogWriteFailed,
  type StreamResult,
} from '../../src/daemon/process/index.js';
import { present } from '../../src/shared/assert-present.js';
import { FakeChildProcess, HeldWriteStream } from '../helpers/fakes.js';

/**
 * A child as Node's spawn returns one that could not start for want of descriptors (EMFILE, ENFILE): no pid and no
 * pipes at all, whatever its type says, its 'error' and then its 'close' to come (ChildProcess.prototype.spawn returns
 * before making the pipes: Node v22.13.1's source, read 2026-10-23).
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

afterEach(() => {
  armed.child = armed.log = undefined;
  armed.calls = [];
  armed.spawned = [];
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

/** Every callback node has queued — its next ticks, the promises they settle, its immediates — has run. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

/** The one real child the test's stream spawned. */
const spawnedChild = (): ChildProcess => {
  expect(armed.spawned).toHaveLength(1);
  return present(armed.spawned[0], 'the spawned child');
};

const runner = new ExecCommandRunner();

async function* chunks(...parts: string[]): AsyncIterable<Uint8Array> {
  await Promise.resolve();
  for (const part of parts) yield Buffer.from(part);
}

describe('ExecCommandRunner.stream', () => {
  it('streams standard input in and standard output out, whole and in order', async () => {
    const out: Buffer[] = [];
    const big = 'x'.repeat(300_000);
    const result = await runner.stream('cat', [], {
      timeoutMs: 10_000,
      stdin: chunks('a', big, 'z'),
      onStdout: (chunk) => {
        out.push(chunk);
        return Promise.resolve('more');
      },
    });
    expect(result).toEqual({ code: 0, stderr: '', stopped: false });
    expect(Buffer.concat(out).toString()).toBe(`a${big}z`);
  });

  it('writes an empty input whole: its pipe closed at once, and the exit 0 is the result', async () => {
    expect(
      await runner.stream('cat', [], { timeoutMs: 10_000, stdin: chunks(), onStdout: () => Promise.resolve('more') }),
    ).toEqual({ code: 0, stderr: '', stopped: false });
  });

  it('stops the command when the consumer answers stop, reading no further', async () => {
    let seen = 0;
    const answers: ('more' | 'stop')[] = [];
    const result = await runner.stream('yes', [], {
      timeoutMs: 10_000,
      onStdout: (chunk) => {
        seen += chunk.length;
        const answer = seen > 100_000 ? 'stop' : 'more';
        answers.push(answer);
        return Promise.resolve(answer);
      },
    });
    expect(result).toEqual({ code: 137, stderr: '', stopped: true });
    // Every chunk past the first 100,000 bytes is answered stop: so one stop, the last answer, is no chunk read after it.
    expect({
      stops: answers.filter((answer) => answer === 'stop').length,
      last: answers.at(-1),
      killed: spawnedChild().signalCode,
    }).toEqual({ stops: 1, last: 'stop', killed: 'SIGKILL' });
    expect(seen).toBeGreaterThan(100_000);
  });

  it('returns a non-zero exit with its standard error as data', async () => {
    expect(await runner.stream('sh', ['-c', 'echo broke >&2; exit 3'], { timeoutMs: 10_000 })).toEqual({
      code: 3,
      stderr: 'broke\n',
      stopped: false,
    });
  });

  it('returns the last 64 KiB of standard error, dropping what came before', async () => {
    // 70,000 bytes: 4,464 a's, then 65,536 b's — the last 64 KiB.
    const script = `awk 'BEGIN { for (i = 0; i < 4464; i++) printf "a"; for (i = 0; i < 65536; i++) printf "b" }' >&2`;
    expect(await runner.stream('sh', ['-c', script], { timeoutMs: 10_000 })).toEqual({
      code: 0,
      stderr: 'b'.repeat(65_536),
      stopped: false,
    });
  });

  it('hands each chunk of standard error to onStderr besides keeping it, and besides writing it to the file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'asha-stream-'));
    try {
      const file = join(dir, 'one-shot.log');
      const kept: Buffer[] = [];
      const logged: Buffer[] = [];
      const results = [
        await runner.stream('sh', ['-c', 'echo broke >&2; exit 3'], {
          timeoutMs: 10_000,
          onStderr: (chunk) => kept.push(chunk),
        }),
        await runner.stream('sh', ['-c', 'echo zora >&2'], {
          timeoutMs: 10_000,
          stderrFile: file,
          onStderr: (chunk) => logged.push(chunk),
        }),
      ];
      expect({
        results,
        kept: Buffer.concat(kept).toString('utf8'),
        logged: Buffer.concat(logged).toString('utf8'),
        file: await readFile(file, 'utf8'),
      }).toEqual({
        results: [
          { code: 3, stderr: 'broke\n', stopped: false },
          { code: 0, stderr: '', stopped: false },
        ],
        kept: 'broke\n',
        logged: 'zora\n',
        file: 'zora\n',
      });
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  it("adds env to the daemon's environment for the command alone", async () => {
    // In the test runner's environment for the command to inherit; afterEach's vi.unstubAllEnvs takes it out again.
    vi.stubEnv('ASHA_STREAM_INHERITED', 'kept');
    const out: Buffer[] = [];
    const result = await runner.stream('sh', ['-c', 'printf "%s %s" "$ASHA_STREAM_INHERITED" "$ASHA_STREAM_ADDED"'], {
      timeoutMs: 10_000,
      env: { ASHA_STREAM_ADDED: 'given' },
      onStdout: (chunk) => {
        out.push(chunk);
        return Promise.resolve('more');
      },
    });
    expect({ result, printed: Buffer.concat(out).toString('utf8'), daemon: process.env.ASHA_STREAM_ADDED }).toEqual({
      result: { code: 0, stderr: '', stopped: false },
      printed: 'kept given',
      daemon: undefined,
    });
  });

  it('appends standard error to a file when told, and returns none of it', async () => {
    const file = join(await mkdtemp(join(tmpdir(), 'asha-stream-')), 'one-shot.log');
    expect(
      await runner.stream('sh', ['-c', 'echo zora >&2; echo out'], {
        timeoutMs: 10_000,
        stderrFile: file,
        onStdout: () => Promise.resolve('more'),
      }),
    ).toEqual({ code: 0, stderr: '', stopped: false });
    expect(await readFile(file, 'utf8')).toBe('zora\n');
  });

  it('kills a command past its bound with SIGKILL and throws CommandTimedOut', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const running = runner.stream('sleep', ['5'], { timeoutMs: 100 });
    vi.advanceTimersByTime(100);
    await expect(running).rejects.toEqual(new CommandTimedOut('sleep', ['5'], 100));
    expect(spawnedChild().signalCode).toBe('SIGKILL');
  });

  it("kills a command with SIGKILL when its signal aborts, and rejects with the signal's reason", async () => {
    const controller = new AbortController();
    const reason = new Error('checkpoint past its bound');
    const running = runner.stream('sleep', ['5'], { timeoutMs: 10_000, signal: controller.signal });
    controller.abort(reason);
    await expect(running).rejects.toBe(reason);
    expect(spawnedChild().signalCode).toBe('SIGKILL');
  });

  it("kills a command with SIGKILL at once when its signal has already aborted, and rejects with the signal's reason", async () => {
    const reason = new Error('the stop came first');
    await expect(runner.stream('sleep', ['5'], { timeoutMs: 10_000, signal: AbortSignal.abort(reason) })).rejects.toBe(
      reason,
    );
    expect(spawnedChild().signalCode).toBe('SIGKILL');
  });

  it('fails a command killed by a signal it was not sent by the stream, naming the signal', async () => {
    await expect(runner.stream('sh', ['-c', 'kill -9 $$'], { timeoutMs: 10_000 })).rejects.toEqual(
      new Error('sh -c kill -9 $$ was killed by SIGKILL'),
    );
  });

  it('throws CommandNotFound for a missing binary, and opens no file of standard error for it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'asha-stream-'));
    try {
      await expect(
        runner.stream('asha-no-such-binary', [], { timeoutMs: 1_000, stderrFile: join(dir, 'one-shot.log') }),
      ).rejects.toEqual(new CommandNotFound('asha-no-such-binary'));
      expect(await readdir(dir)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  it('fails a command that exits 0 before its input is written: it did not read it, and no more of it is read', async () => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const pulled: string[] = [];
    async function* late(): AsyncIterable<Uint8Array> {
      await gate;
      pulled.push('archive');
      yield Buffer.from('archive');
      pulled.push('the end');
    }
    const running = runner.stream('sh', ['-c', 'exit 0'], { timeoutMs: 10_000, stdin: late() });
    expect(await once(spawnedChild(), 'exit')).toEqual([0, null]);
    open();
    await expect(running).rejects.toEqual(new Error('sh exited 0 without reading all of its standard input'));
    await settle();
    expect(pulled).toEqual(['archive']);
  });

  it('kills the command and rejects when its input fails, so it never runs on half an input', async () => {
    const unreadable = new Error('the stored file could not be read');
    async function* broken(): AsyncIterable<Uint8Array> {
      await Promise.resolve();
      yield Buffer.from('half');
      throw unreadable;
    }
    await expect(
      runner.stream('cat', [], { timeoutMs: 10_000, stdin: broken(), onStdout: () => Promise.resolve('more') }),
    ).rejects.toBe(unreadable);
    expect(spawnedChild().signalCode).toBe('SIGKILL');
  });

  it('rejects when the consumer throws, having killed the command', async () => {
    const full = new Error('the disk is full');
    await expect(runner.stream('yes', [], { timeoutMs: 10_000, onStdout: () => Promise.reject(full) })).rejects.toBe(
      full,
    );
    expect(spawnedChild().signalCode).toBe('SIGKILL');
  });
});

describe('ExecCommandRunner.stream: a command ended at its bound, by an abort or by a stop settles at its own exit, not at the exit of a process it started that holds its pipes', () => {
  /** sh starts a `sleep 30` in the background, which inherits its pipes, and prints its pid; then sh becomes a `sleep 30`. */
  const HELD = 'sleep 30 & echo $!; exec sleep 30';
  /** The background sleeps the tests started, killed after each. */
  const left: number[] = [];
  afterEach(() => {
    for (const pid of left.splice(0)) if (isAlive(pid)) process.kill(pid, 'SIGKILL');
  });

  /** A consumer of sh's output: `pid` resolves with the background sleep's, and each chunk is answered `answer`. */
  function backgroundSleep(answer: 'more' | 'stop' = 'more') {
    let printed!: (pid: number) => void;
    const pid = new Promise<number>((resolve) => (printed = resolve));
    let out = '';
    let seen = false;
    const onStdout = (chunk: Buffer): Promise<'more' | 'stop'> => {
      out += chunk.toString('utf8');
      const line = /^(\d+)\n/.exec(out);
      if (line !== null && !seen) {
        seen = true;
        const started = Number(line[1]);
        left.push(started);
        printed(started);
      }
      return Promise.resolve(answer);
    };
    return { pid, onStdout };
  }

  it('past its bound: CommandTimedOut, the process it started still running', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { pid, onStdout } = backgroundSleep();
    const running = runner.stream('sh', ['-c', HELD], { timeoutMs: 1_000, onStdout });
    const sleeping = await pid;
    vi.advanceTimersByTime(1_000);
    await expect(running).rejects.toEqual(new CommandTimedOut('sh', ['-c', HELD], 1_000));
    expect({ command: spawnedChild().signalCode, started: isAlive(sleeping) }).toEqual({
      command: 'SIGKILL',
      started: true,
    });
  });

  it("aborted: the signal's reason, the process it started still running", async () => {
    const controller = new AbortController();
    const reason = new Error('the stop past its bound');
    const { pid, onStdout } = backgroundSleep();
    const running = runner.stream('sh', ['-c', HELD], { timeoutMs: 60_000, onStdout, signal: controller.signal });
    const sleeping = await pid;
    controller.abort(reason);
    await expect(running).rejects.toBe(reason);
    expect({ command: spawnedChild().signalCode, started: isAlive(sleeping) }).toEqual({
      command: 'SIGKILL',
      started: true,
    });
  });

  it('stopped by its reader: the stopped result, the process it started still running', async () => {
    const { pid, onStdout } = backgroundSleep('stop');
    const running = runner.stream('sh', ['-c', HELD], { timeoutMs: 60_000, onStdout });
    const sleeping = await pid;
    expect(await running).toEqual<StreamResult>({ code: 137, stderr: '', stopped: true });
    expect({ command: spawnedChild().signalCode, started: isAlive(sleeping) }).toEqual({
      command: 'SIGKILL',
      started: true,
    });
  });

  it('a command that exited 0 itself, a process it started holding its pipes at the bound: CommandTimedOut', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const script = 'sleep 30 & echo $!';
    const { pid, onStdout } = backgroundSleep();
    const running = runner.stream('sh', ['-c', script], { timeoutMs: 1_000, onStdout });
    const exited = once(spawnedChild(), 'exit');
    const sleeping = await pid;
    expect(await exited).toEqual([0, null]);
    vi.advanceTimersByTime(1_000);
    await expect(running).rejects.toEqual(new CommandTimedOut('sh', ['-c', script], 1_000));
    expect(isAlive(sleeping)).toBe(true);
  });
});

describe('ExecCommandRunner.stream: its end waits for the file of standard error, and a failed write to it fails the end', () => {
  const FILE = '/logs/one-shot.log';

  /** `docker start` streamed on a fake child, its standard error to the held file; `settled` turns true at its end. */
  function streamHeld() {
    const child = new FakeChildProcess();
    const log = new HeldWriteStream();
    armed.child = child;
    armed.log = log;
    const running = runner.stream('docker', ['start', '--attach', 'one'], {
      timeoutMs: 10_000,
      stderrFile: FILE,
      onStdout: () => Promise.resolve('more'),
    });
    const state = { settled: false };
    running.then(
      () => (state.settled = true),
      () => (state.settled = true),
    );
    return { child, log, running, state };
  }

  /** The calls the stream made: the child spawned with every stdio piped, and the file opened for appending. */
  const STREAM_CALLS = () => [
    ['spawn', 'docker', ['start', '--attach', 'one'], { env: { ...process.env }, stdio: ['pipe', 'pipe', 'pipe'] }],
    ['createWriteStream', FILE, { flags: 'a' }],
  ];

  it('is still pending after the command has closed, and settles once the file has closed after its last write', async () => {
    const { child, log, running, state } = streamHeld();
    child.stderr.end('zora\n');
    child.stdout.end();
    await settle();
    child.emit('close', 0, null);
    await settle();

    expect({ settled: state.settled, ending: log.ending, written: log.written }).toEqual({
      settled: false,
      ending: true,
      written: ['zora\n'],
    });
    log.finish();
    expect(await running).toEqual<StreamResult>({ code: 0, stderr: '', stopped: false });
    expect(armed.calls).toEqual(STREAM_CALLS());
    expect(child.signals).toEqual([]);
  });

  it("an error of the started command's own (a kill refused) rejects, naming it, only once the file has closed", async () => {
    const { child, log, running, state } = streamHeld();
    const refused = Object.assign(new Error('kill EPERM'), { code: 'EPERM', errno: -1, syscall: 'kill' });
    child.emit('error', refused);
    await settle();

    expect({ settled: state.settled, ending: log.ending }).toEqual({ settled: false, ending: true });
    log.finish();
    const error = await running.catch((e: unknown) => e);
    expect(error).toEqual(new Error('docker failed: kill EPERM', { cause: refused }));
    expect((error as Error).cause).toBe(refused);
    // Nothing else: the command signalled by no one, and nothing written to the file.
    expect({ calls: armed.calls, signals: child.signals, written: log.written }).toEqual({
      calls: STREAM_CALLS(),
      signals: [],
      written: [],
    });
  });

  it('a write to the file that fails leaves the command running, and rejects at its exit with LogWriteFailed naming the exit', async () => {
    const { child, log, running, state } = streamHeld();
    const disk = Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
    log.fail(disk);
    await settle();
    child.stderr.end('lost\n');
    child.stdout.end();
    await settle();
    expect({ settled: state.settled, written: log.written }).toEqual({ settled: false, written: [] });
    child.emit('close', 3, null);

    const error = await running.catch((e: unknown) => e);
    expect(error).toEqual(new LogWriteFailed(FILE, 'docker exited with code 3', disk));
    expect((error as LogWriteFailed).message).toBe(
      'docker exited with code 3, and its log file /logs/one-shot.log could not be written: ' +
        'ENOSPC: no space left on device, write',
    );
    expect(armed.calls).toEqual(STREAM_CALLS());
    expect(child.signals).toEqual([]);
  });

  it('a command past its bound whose file also failed: LogWriteFailed naming both, the CommandTimedOut carried whole, its type kept (R2-DESIGN-039)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { child, log, running } = streamHeld();
    const disk = Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
    log.fail(disk);
    await settle();
    vi.advanceTimersByTime(10_000);
    expect(child.signals).toEqual(['SIGKILL']);
    child.emit('close', null, 'SIGKILL');

    const error = await running.catch((e: unknown) => e);
    const timedOut = new CommandTimedOut('docker', ['start', '--attach', 'one'], 10_000);
    expect(error).toEqual(new LogWriteFailed(FILE, timedOut, disk));
    expect((error as LogWriteFailed).message).toBe(
      'docker start --attach one did not finish within 10000 ms, and its log file /logs/one-shot.log could not be ' +
        'written: ENOSPC: no space left on device, write',
    );
    // Its type, not only its message: a caller that branches on a timeout finds one.
    expect((error as LogWriteFailed).processError).toStrictEqual(timedOut);
    expect(armed.calls).toEqual(STREAM_CALLS());
  });

  it("a command that closed its standard input, then exited 0, fails, the pipe's error its cause", async () => {
    const child = new FakeChildProcess();
    armed.child = child;
    const running = runner.stream('docker', ['cp', '-', 'holder:/'], { timeoutMs: 10_000, stdin: chunks('archive') });
    const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE', errno: -32, syscall: 'write' });
    child.stdin.destroy(epipe);
    child.stdout.end();
    child.stderr.end();
    await settle();
    child.emit('close', 0, null);

    const error = await running.catch((e: unknown) => e);
    expect(error).toEqual(
      new Error('docker exited 0 without reading all of its standard input: write EPIPE', { cause: epipe }),
    );
    expect((error as Error).cause).toBe(epipe);
    expect(armed.calls).toEqual([
      ['spawn', 'docker', ['cp', '-', 'holder:/'], { env: { ...process.env }, stdio: ['pipe', 'pipe', 'pipe'] }],
    ]);
    expect(child.signals).toEqual([]);
  });

  it('a spawn that failed for want of descriptors (EMFILE) rejects, naming it, with no pipe read and no file opened', async () => {
    const child = new UnspawnedChild();
    armed.child = child;
    armed.log = new HeldWriteStream();
    const running = runner.stream('docker', ['start', '--attach', 'one'], {
      timeoutMs: 10_000,
      stderrFile: FILE,
      onStdout: () => Promise.resolve('more'),
    });
    const emfile = Object.assign(new Error('spawn docker EMFILE'), {
      code: 'EMFILE',
      errno: -24,
      syscall: 'spawn docker',
      path: 'docker',
      spawnargs: ['start', '--attach', 'one'],
    });
    child.emit('error', emfile);
    child.emit('close', -24, null);

    const error = await running.catch((e: unknown) => e);
    expect(error).toEqual(new Error('docker failed to run: spawn docker EMFILE', { cause: emfile }));
    expect((error as Error).cause).toBe(emfile);
    expect(armed.calls).toEqual([STREAM_CALLS()[0]]);
  });
});

describe('ExecCommandRunner.stream: a chunk standard output still holds when the input fails reaches no reader', () => {
  // A destroyed stream still emits what its buffer holds from a read() that a resume() queued before the destroy, until
  // its 'close' (Readable.prototype.read: the 'data' is withheld only once 'error' or 'close' has been emitted; Node
  // v22.13.1's source, read 2026-10-24). The reader's answer resumes standard output, and an input that fails in the
  // same tick kills the command before Node's next tick: the chunk comes after the failure, and the reader must not
  // be handed it.
  it("hands the reader nothing after the input's failure: the chunk buffered behind the one it held is dropped, and the stream rejects with the input's error", async () => {
    const child = new FakeChildProcess();
    armed.child = child;
    const unreadable = new Error('the stored file could not be read');
    let failInput!: (error: Error) => void;
    // The input's first chunk never comes: it fails when the test says.
    const input: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]: () => ({
        next: () =>
          new Promise<IteratorResult<Uint8Array>>((_, reject) => {
            failInput = reject;
          }),
      }),
    };
    const read: string[] = [];
    let answerFirst!: (answer: 'more') => void;
    const running = runner.stream('docker', ['cp', '-', 'holder:/'], {
      timeoutMs: 10_000,
      stdin: input,
      onStdout: (chunk) => {
        read.push(chunk.toString('utf8'));
        return read.length === 1 ? new Promise((resolve) => (answerFirst = resolve)) : Promise.resolve('more');
      },
    });
    child.stdout.write('a');
    await settle();
    // 'a' is with the reader and standard output paused, so 'b' waits in its buffer.
    child.stdout.write('b');
    await settle();
    expect({ read, paused: child.stdout.isPaused(), buffered: child.stdout.readableLength }).toEqual({
      read: ['a'],
      paused: true,
      buffered: 1,
    });
    answerFirst('more');
    // Promise reactions only, no tick between them: the answer has resumed standard output, and nothing has read it yet.
    for (let reaction = 0; reaction < 10 && child.stdout.isPaused(); reaction += 1) await Promise.resolve();
    expect({ paused: child.stdout.isPaused(), buffered: child.stdout.readableLength }).toEqual({
      paused: false,
      buffered: 1,
    });
    failInput(unreadable);
    await settle();
    // The command killed and its pipes destroyed; 'b' was emitted after the kill, and the reader was not handed it.
    expect({
      signals: child.signals,
      destroyed: [child.stdout.destroyed, child.stderr.destroyed],
      buffered: child.stdout.readableLength,
      read,
    }).toEqual({ signals: ['SIGKILL'], destroyed: [true, true], buffered: 0, read: ['a'] });
    child.emit('close', null, 'SIGKILL');
    await expect(running).rejects.toBe(unreadable);
    expect(armed.calls).toEqual([
      ['spawn', 'docker', ['cp', '-', 'holder:/'], { env: { ...process.env }, stdio: ['pipe', 'pipe', 'pipe'] }],
    ]);
  });
});
