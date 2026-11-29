// Running host commands. CommandRunner is the seam every host-touching adapter
// (colima, docker, brew) goes through, so unit tests can assert the exact
// command sequence without running anything.

import { execFile, spawn } from 'node:child_process';
import type { Writable } from 'node:stream';

import { present } from '../../shared/assert-present.js';
import { openOutputLog, settleAfterLog, type ProcessOutcome } from './output-log.js';

// The module's public surface beyond the command runner (PRINCIPLES §10): the long-lived process launchers and the
// pid lock, which consumers import from here, never from launcher.ts or pid-lock.ts.
export {
  SpawnInteractiveLauncher,
  SpawnProcessLauncher,
  WATCH_PID_LINE,
  type InteractiveLauncher,
  type LaunchedProcess,
  type ProcessExit,
  type ProcessLauncher,
} from './launcher.js';
export { LockHeld, acquirePidLock, isAlive } from './pid-lock.js';
export { LogWriteFailed } from './output-log.js';

export interface CommandResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface RunOptions {
  /** Every command is bounded (PRINCIPLES §11). */
  readonly timeoutMs: number;
  /** Added to the daemon's environment for this command only. */
  readonly env?: Readonly<Record<string, string>>;
  /**
   * Written to the command's standard input, which is then closed. Keeps a script or a secret off the command
   * line; bytes carry an archive (`docker cp -`, collaborating-agents R2).
   */
  readonly stdin?: string | Uint8Array;
  /**
   * Aborting it kills the command (SIGKILL) and rejects with the signal's reason (host-pack-auto-install R8: a daemon's
   * stop during a venv's pip install).
   */
  readonly signal?: AbortSignal;
  /**
   * The command's environment is `env` and nothing of the daemon's (docs/plans/archive/model-builds.md R24: an engine's build
   * runs in an environment asha writes whole). Absent: `env` is added to the daemon's, as always.
   */
  readonly exactEnv?: boolean;
  /**
   * Started in a process group of its own, which is sent SIGKILL once: when the command exits, or at its bound, its
   * abort or its output's bound if those come first — so a process the command started and left in its group ends with
   * it (R24: a build's compilers). Never later: once the command has exited, its group's id may be another group's. A
   * bound or abort after the command's exit destroys its output pipes instead, so a process that left the group cannot
   * hold the run. Absent: only the command itself is killed.
   */
  readonly killGroup?: boolean;
}

export interface CommandRunner {
  /**
   * Runs a command to completion. A non-zero exit is returned as data — the
   * caller knows what it means. A missing binary, a command that could not start
   * or a timeout throws, and so does an exit 0 before its `stdin` was all written.
   */
  run(command: string, args: readonly string[], options: RunOptions): Promise<CommandResult>;
  /**
   * Runs a command whose input or output is too large to hold (docs/plans/archive/agent-persistence.md R11: a snapshot of up
   * to 64 MiB, a restore streamed from its stored file): standard input from an iterable, standard output handed to
   * `onStdout` chunk by chunk, awaited, so a slow reader slows the command. `onStdout` answering `stop` ends it early
   * (SIGKILL; `stopped: true`). A non-zero exit is data; a missing binary, a command that could not start, a timeout,
   * an abort or a death by a signal the stream did not send throws, naming the signal, and so does an exit 0 before its
   * standard input was all written. The bound holds whatever the command started: a stop, an abort or the bound ends
   * it at its own exit, its pipes closed, never at the exit of a process it started that holds them, which is left
   * running; one that still holds them at the bound, the command itself gone, is a timeout too. It settles once
   * `stderrFile`, if given, is closed after its last write; a write to it that failed throws LogWriteFailed, naming
   * how the command ended too.
   */
  stream(command: string, args: readonly string[], options: StreamOptions): Promise<StreamResult>;
}

export interface StreamOptions {
  /** Every command is bounded (PRINCIPLES §11). */
  readonly timeoutMs: number;
  /** Added to the daemon's environment for this command only. */
  readonly env?: Readonly<Record<string, string>>;
  /** Written to standard input chunk by chunk, then closed. */
  readonly stdin?: AsyncIterable<Uint8Array>;
  /** Each chunk of standard output; `stop` ends the command. Without it, standard output is discarded. */
  readonly onStdout?: (chunk: Buffer) => Promise<'more' | 'stop'>;
  /** Standard error is appended to this file instead of being returned (a one-shot container's log). */
  readonly stderrFile?: string;
  /** Each chunk of standard error, besides what is kept or logged (a plugin call's capture, extension-modules R33). */
  readonly onStderr?: (chunk: Buffer) => void;
  /** Aborting it kills the command and rejects with the signal's reason (a stop's checkpoint past its bound). */
  readonly signal?: AbortSignal;
}

export interface StreamResult {
  readonly code: number;
  /** The last 64 KiB of standard error ('' when it went to a file). */
  readonly stderr: string;
  /** `onStdout` answered `stop`, and the command was killed. */
  readonly stopped: boolean;
}

/** How much of a streamed command's standard error is kept for its error message. */
const STREAM_STDERR_KEPT = 64 * 1024;

/** The binary is not on PATH. */
export class CommandNotFound extends Error {
  constructor(readonly command: string) {
    super(`command not found on PATH: ${command}`);
    this.name = 'CommandNotFound';
  }
}

/** The command did not finish within its bound and was killed. */
export class CommandTimedOut extends Error {
  constructor(
    readonly command: string,
    readonly args: readonly string[],
    readonly timeoutMs: number,
  ) {
    super(`${command} ${args.join(' ')} did not finish within ${timeoutMs.toString()} ms`);
    this.name = 'CommandTimedOut';
  }
}

export class ExecCommandRunner implements CommandRunner {
  stream(command: string, args: readonly string[], options: StreamOptions): Promise<StreamResult> {
    return streamCommand(command, args, options);
  }

  run(command: string, args: readonly string[], options: RunOptions): Promise<CommandResult> {
    if (options.killGroup === true) return runInGroup(command, args, options);
    return new Promise((resolve, reject) => {
      const { signal } = options;
      // Aborted already: nothing is started.
      if (signal?.aborted === true) {
        reject(toRejectReason(signal.reason));
        return;
      }
      let stdinError: Error | undefined;
      // True once the input, if any, is all in the pipe: a command that exits 0 before then has not read it.
      let inputWritten = options.stdin === undefined;
      // The abort is this runner's, never execFile's own `signal`: Node's spawn kills an aborted child with SIGTERM, not
      // the `killSignal` (probed on Node v22.13.1, 2026-11-04), so a command that ignores SIGTERM ran on to its bound.
      // SIGKILL, and the output pipes destroyed so the exit is the command's own, as execFile ends one at its timeout.
      const onAbort = (): void => {
        child.kill('SIGKILL');
        child.stdout?.destroy();
        child.stderr?.destroy();
      };
      const child = execFile(
        command,
        [...args],
        {
          timeout: options.timeoutMs,
          killSignal: 'SIGKILL',
          maxBuffer: RUN_OUTPUT_MAX,
          env: runEnvironment(options),
        },
        (error, stdout, stderr) => {
          signal?.removeEventListener('abort', onAbort);
          // The caller's abort, before anything else: the child was killed for it, which is no timeout or failure.
          if (signal?.aborted === true) {
            reject(toRejectReason(signal.reason));
            return;
          }
          if (error === null) {
            if (!inputWritten) {
              reject(unreadInput(command, stdinError));
              return;
            }
            resolve({ code: 0, stdout, stderr });
            return;
          }
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            reject(new CommandNotFound(command));
            return;
          }
          if (error.killed) {
            reject(new CommandTimedOut(command, args, options.timeoutMs));
            return;
          }
          if (typeof error.code === 'number') {
            const unread = stdinError === undefined ? '' : `\n(its standard input was not read: ${stdinError.message})`;
            resolve({ code: error.code, stdout, stderr: `${stderr}${unread}` });
            return;
          }
          reject(new Error(`${command} failed to run: ${error.message}`, { cause: error }));
        },
      );
      signal?.addEventListener('abort', onAbort, { once: true });
      // No pipe at all when the command could not start for want of descriptors (EMFILE, ENFILE: `streamCommand`), and
      // then the callback above has its error.
      const { stdin } = child;
      if (options.stdin !== undefined && stdin) {
        // A command that exits before reading all of its input closes the pipe (EPIPE). The callback above reports it:
        // as a failure when the command still exited 0, else beside its own error.
        stdin.on('error', (error) => {
          stdinError = error;
        });
        void writeTo(stdin, options.stdin).then((written) => {
          inputWritten = written;
        });
        stdin.end();
      }
    });
  }
}

/** The most standard output, and the most standard error, a run keeps; more fails the run. */
const RUN_OUTPUT_MAX = 64 * 1024 * 1024;

/** A run's environment: `env` alone with `exactEnv`, else `env` over the daemon's (R24). */
function runEnvironment(options: RunOptions): NodeJS.ProcessEnv {
  return options.exactEnv === true ? { ...options.env } : { ...process.env, ...options.env };
}

/**
 * A run with `killGroup` (docs/plans/archive/model-builds.md R24): as `run`, but spawned as the leader of a process group of
 * its own — Node's execFile passes no `detached` to its spawn (probed on Node v22.13.1, 2026-11-26: its child kept
 * the daemon's group) — and its whole group is sent SIGKILL once, when the leader exits or at its bound, its abort or
 * its output's bound, whichever comes first (R24, and the lead's call of 2026-11-26: a signal to the group's id after
 * the leader is reaped may reach another group). A bound or abort after the leader's exit destroys the output pipes
 * instead, so a process that left the group cannot hold the run past its bound.
 */
function runInGroup(command: string, args: readonly string[], options: RunOptions): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const { signal } = options;
    if (signal?.aborted === true) {
      reject(toRejectReason(signal.reason));
      return;
    }
    const child = spawn(command, [...args], {
      env: runEnvironment(options),
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    });
    const pid = child.pid;
    if (pid === undefined) {
      // It did not start; its 'error' comes on the next tick (as in `streamCommand`).
      child.once('error', (error: NodeJS.ErrnoException) => {
        reject(
          error.code === 'ENOENT'
            ? new CommandNotFound(command)
            : new Error(`${command} failed to run: ${error.message}`, { cause: error }),
        );
      });
      return;
    }
    const { stdin, stdout, stderr: stderrPipe } = child;
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let timedOut = false;
    let aborted = false;
    let failure: Error | undefined;
    let leaderExited = false;
    let groupSignalled = false;
    let ending = false;
    let stdinError: Error | undefined;
    let inputWritten = options.stdin === undefined;
    const destroyPipes = (): void => {
      stdout.destroy();
      stderrPipe.destroy();
    };
    // SIGKILL to the group, once. A group with nothing left to kill is what was asked: ESRCH, no such group; or EPERM,
    // on macOS, a group left with only exited processes not yet reaped, which a group signal skips (launcher.ts's
    // signalGroup cites xnu's killpg1; seen here 2026-11-26 at a leader's exit, a zombie its parent never waited for
    // left alone in the group). Every process of the group runs as the daemon's user, so EPERM means nothing else; any
    // other refusal fails the run.
    const signalTheGroup = (): void => {
      if (groupSignalled) return;
      groupSignalled = true;
      try {
        process.kill(-pid, 'SIGKILL');
      } catch (error) {
        const { code } = error as NodeJS.ErrnoException;
        if (code !== 'ESRCH' && code !== 'EPERM')
          failure ??= new Error(`${command}: its process group ${String(pid)} could not be killed`, { cause: error });
      }
    };
    // The bound, the abort or the output's bound: the group killed while its leader lives, else the pipes let go.
    const endTheRun = (): void => {
      ending = true;
      if (leaderExited) destroyPipes();
      else signalTheGroup();
    };
    child.once('exit', () => {
      leaderExited = true;
      signalTheGroup();
      if (ending) destroyPipes();
    });
    // Each chunk kept while its output stays within the bound; past it, the run fails and the group is killed.
    const keep = (into: Buffer[], chunk: Buffer, total: number): number => {
      const next = total + chunk.length;
      if (next <= RUN_OUTPUT_MAX) into.push(chunk);
      else {
        failure ??= new Error(`${command} wrote more than ${String(RUN_OUTPUT_MAX)} bytes to one output`);
        endTheRun();
      }
      return next;
    };
    stdout.on('data', (chunk: Buffer) => {
      outBytes = keep(out, chunk, outBytes);
    });
    stderrPipe.on('data', (chunk: Buffer) => {
      errBytes = keep(err, chunk, errBytes);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      endTheRun();
    }, options.timeoutMs);
    const onAbort = (): void => {
      aborted = true;
      endTheRun();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    stdin.on('error', (error) => {
      stdinError = error;
    });
    if (options.stdin !== undefined) {
      void writeTo(stdin, options.stdin).then((written) => {
        inputWritten = written;
      });
    }
    stdin.end();
    let ended = false;
    const end = (settle: () => void): void => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      settle();
    };
    child.once('error', (error) => {
      end(() => {
        reject(new Error(`${command} failed: ${error.message}`, { cause: error }));
      });
    });
    child.once('close', (code, killedBy) => {
      end(() => {
        if (aborted) reject(toRejectReason(present(signal, 'options.signal').reason));
        else if (timedOut) reject(new CommandTimedOut(command, args, options.timeoutMs));
        else if (failure !== undefined) reject(failure);
        else if (code === null)
          reject(new Error(`${command} ${args.join(' ')} was killed by ${killedBy ?? 'an unknown signal'}`));
        else if (code === 0 && !inputWritten) reject(unreadInput(command, stdinError));
        else {
          const stderr = Buffer.concat(err).toString('utf8');
          const unread =
            code === 0 || stdinError === undefined ? '' : `\n(its standard input was not read: ${stdinError.message})`;
          resolve({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: `${stderr}${unread}` });
        }
      });
    });
  });
}

/** Runs `command`, streaming as CommandRunner.stream describes; ExecCommandRunner's implementation of it. */
function streamCommand(command: string, args: readonly string[], options: StreamOptions): Promise<StreamResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      env: { ...process.env, ...options.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    if (child.pid === undefined) {
      // It did not start: a child that failed to spawn has no pid, and its 'error' comes on the next tick
      // (`subprocess.pid`, nodejs.org/docs/latest-v22.x/api/child_process.html, read 2026-10-23). Nothing else of it
      // is touched, and no file opened: when the descriptors ran out (EMFILE, ENFILE) it has no pipes at all, whatever
      // its type says — ChildProcess.prototype.spawn returns before making them (Node v22.13.1's source, read
      // 2026-10-23) — and reading one would throw, leaving its 'error' to no listener: an uncaught exception.
      child.once('error', (error: NodeJS.ErrnoException) => {
        reject(
          error.code === 'ENOENT'
            ? new CommandNotFound(command)
            : new Error(`${command} failed to run: ${error.message}`, { cause: error }),
        );
      });
      return;
    }
    const { stdin, stdout, stderr: stderrPipe } = child;
    const log = options.stderrFile === undefined ? undefined : openOutputLog(options.stderrFile);
    let stderr = '';
    let stopped = false;
    let timedOut = false;
    let aborted = false;
    let failure: { readonly error: unknown } | undefined;
    let stdinError: Error | undefined;
    // Ends the command: SIGKILL, if it still runs, and its output pipes destroyed, so its 'close' comes at its own exit
    // — not at the exit of every process it started that holds them (a `colima ssh`'s limactl and ssh), which would
    // hold this end past its bound. Node's execFile ends a command at its timeout the same way (its kill(), Node
    // v22.13.1's source, read 2026-10-23).
    const kill = (): void => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      stdout.destroy();
      stderrPipe.destroy();
    };
    stderrPipe.on('data', (chunk: Buffer) => {
      options.onStderr?.(chunk);
      // Written as it comes; once a write has failed, the destroyed stream drops the rest, and the end says so.
      if (log !== undefined) log.stream.write(chunk);
      else stderr = (stderr + chunk.toString('utf8')).slice(-STREAM_STDERR_KEPT);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, options.timeoutMs);
    const onAbort = (): void => {
      aborted = true;
      kill();
    };
    if (options.signal?.aborted === true) onAbort();
    else options.signal?.addEventListener('abort', onAbort, { once: true });
    // Standard output, one chunk at a time to the consumer: the stream is paused while it works.
    let pumping: Promise<void> = Promise.resolve();
    const onStdout = options.onStdout;
    if (onStdout === undefined) stdout.resume();
    else {
      stdout.on('data', (chunk: Buffer) => {
        if (stopped || failure !== undefined) return;
        stdout.pause();
        pumping = pumping
          .then(async () => {
            if ((await onStdout(chunk)) === 'stop') {
              stopped = true;
              kill();
            }
          })
          .then(
            () => {
              if (!stopped) stdout.resume();
            },
            (error: unknown) => {
              failure = { error };
              kill();
            },
          );
      });
    }
    // Standard input from the iterable, each chunk handed on once the one before is in the pipe (its backpressure).
    // `inputWritten` turns true once all of it is: a command that exits 0 before then has not read it. One that exits
    // early closes the pipe, and the next write fails.
    let inputWritten = options.stdin === undefined;
    stdin.on('error', (error) => {
      stdinError = error;
    });
    const input = options.stdin;
    void (async () => {
      if (input !== undefined) {
        for await (const chunk of input) if (!(await writeTo(stdin, chunk))) return;
        inputWritten = true;
      }
      stdin.end();
    })().catch((error: unknown) => {
      // The input itself failed (a stored file that cannot be read): the command must not run on half an input.
      failure = { error };
      kill();
    });
    // The first of 'error' and 'close' is the outcome, settled once the file of standard error, if any, is closed
    // after its last write.
    let ended = false;
    const end = (outcome: ProcessOutcome<StreamResult>): void => {
      if (ended) return;
      ended = true;
      settleAfterLog(
        log,
        outcome,
        (result) =>
          `${command} exited with code ${String(result.code)}${result.stopped ? ', stopped as its reader asked' : ''}`,
      ).then(resolve, reject);
    };
    const outcomeOf = (code: number | null, signal: NodeJS.Signals | null): ProcessOutcome<StreamResult> => {
      if (failure !== undefined) return { error: toRejectReason(failure.error) };
      if (timedOut) return { error: new CommandTimedOut(command, args, options.timeoutMs) };
      if (aborted) return { error: toRejectReason(present(options.signal, 'options.signal').reason) };
      if (stopped) return { value: { code: code ?? 137, stderr, stopped: true } };
      if (code === null)
        return { error: new Error(`${command} ${args.join(' ')} was killed by ${signal ?? 'an unknown signal'}`) };
      if (code === 0 && !inputWritten) return { error: unreadInput(command, stdinError) };
      return { value: { code, stderr, stopped: false } };
    };
    // A started command's 'error' is its handle's failure (a kill refused: `subprocess` 'error', the Node docs above).
    child.once('error', (error) => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      end({ error: new Error(`${command} failed: ${error.message}`, { cause: error }) });
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      void pumping.then(() => {
        end(outcomeOf(code, signal));
      });
    });
  });
}

/**
 * Writes `chunk` to a command's standard input: true once it is in the pipe, false when it never got there — the
 * command closed its end (EPIPE), or exited and Node destroyed the pipe before the write (ECANCELED for one under way,
 * ERR_STREAM_DESTROYED for one after; probed on Node v22.13.1, 2026-10-23). A write's callback has its error.
 */
function writeTo(pipe: Writable, chunk: string | Uint8Array): Promise<boolean> {
  return new Promise((resolve) => {
    pipe.write(chunk, (error) => {
      resolve(error === null || error === undefined);
    });
  });
}

/**
 * A command that exited 0 though its standard input did not all reach it — it closed the pipe, or exited before the
 * rest was written: a failure, never a quiet success (PRINCIPLES §11), the pipe's error, if any, its cause.
 */
function unreadInput(command: string, stdinError: Error | undefined): Error {
  const what = `${command} exited 0 without reading all of its standard input`;
  return stdinError === undefined
    ? new Error(what)
    : new Error(`${what}: ${stdinError.message}`, { cause: stdinError });
}

/**
 * A caught or signalled value, as the `Error` a promise must reject with (PRINCIPLES §9: a rejection reason that is
 * not an `Error` loses its stack and type). Every caller here passes an `Error` today (the tests always abort with
 * one); the `String(value)` branch is a deliberate narrow refinement, uncovered by any test either way, kept so a
 * future non-Error reason still fails loudly instead of rejecting with a bare unknown value.
 */
function toRejectReason(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

/** The last `lines` lines of a command's output, for error messages. */
export function tail(text: string, lines = 20): string {
  return text.trimEnd().split('\n').slice(-lines).join('\n');
}
