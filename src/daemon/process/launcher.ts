// Long-lived child processes (a model server, an agent container). The seam
// unit tests replace, as CommandRunner is for short commands.

import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';

import { CommandNotFound } from './index.js';
import { openOutputLog, settleAfterLog, type ProcessOutcome } from './output-log.js';

export interface ProcessExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

export interface LaunchedProcess {
  /** Its pid, or undefined when it could not be started (Node's `child.pid`). */
  readonly pid: number | undefined;
  /**
   * Settles once, when the process has exited and its log file (`logFile`), if any, is closed after its last write, so
   * a read of the log after it reads all of it. Rejects if it could not be started — CommandNotFound naming the file
   * spawned (the command, or WATCH_SHELL under the watch), or `<file> failed to start: <error>` — and then no log file
   * is opened; with `<command> failed: <error>` if its handle failed once started (a kill refused); or with
   * LogWriteFailed, naming the exit or carrying that failure too, if a write to its log failed. A watched process's is
   * the watch's exit: a watch that died by a signal it cannot trap (SIGKILL, a crash) settles with that signal, once
   * its command has ended too.
   */
  readonly exited: Promise<ProcessExit>;
  /**
   * Sends `signal`: unwatched, to the process; watched, a SIGKILL to the watch's whole group and any other signal to the
   * watch alone, which passes one SIGTERM on — and once the watch has exited, every signal to its group, which holds
   * what is left of the launch (its command, if the watch died first), until its pipes have closed. A SIGKILL also ends
   * its stdout and stderr, so `exited` settles at its own exit, never at the exit of a process it started that holds
   * them. A process that never started: nothing.
   */
  kill(signal: NodeJS.Signals): void;
}

export interface LaunchOptions {
  /**
   * Added to the daemon's environment for this process only; from a launcher made with `inheritEnv: false`, the
   * process's whole environment.
   */
  readonly env: Readonly<Record<string, string>>;
  /** The process's working directory; default: the daemon's. */
  readonly cwd?: string;
  /**
   * Names taken out of the daemon's environment for this process only (the decision model's HF_TOKEN,
   * docs/plans/archive/decider-tool.md R3). Default: none.
   */
  readonly removeEnv?: readonly string[];
  /**
   * Every name of the daemon's environment that begins with one of these is taken out for this process only (a run
   * model's server: no `LLAMA_ARG_*` variable, docs/plans/archive/model-training-team.md R37). Default: none.
   */
  readonly removeEnvPrefixes?: readonly string[];
  /**
   * stdout and stderr are appended here; null: not written to any file by the launcher, the caller keeping its own
   * bounded copy through `onOutput` (the decision model's log, R5). A write that fails stops the file's writes, never
   * the process or `onOutput` and `onLine`, and `exited` rejects with it once the process has exited.
   */
  readonly logFile: string | null;
  /** Called with each line of stdout and stderr, for processes that announce state. */
  readonly onLine?: (line: string) => void;
  /** Called with each chunk of stdout and stderr, as it comes. Default: none. */
  readonly onOutput?: (chunk: Buffer) => void;
  /**
   * Runs the process under WATCH_SCRIPT, which ends it when this daemon's process ends, however it ended — SIGKILL
   * included — since macOS has no parent-death signal (docs/plans/archive/idle-shutdown.md R5). Its first line of stderr is
   * `asha-watch: pid <n>`, the command's own pid (`pid` is the watch's). Default: false.
   */
  readonly dieWithParent?: boolean;
}

/** WATCH_SCRIPT's first line of stderr, naming the pid of the command it runs; group 1 is the pid. */
export const WATCH_PID_LINE = /^asha-watch: pid (\d+)$/;
/** After passing a stop on, how long the watch gives the command before SIGKILL (idle-shutdown R5). */
export const WATCH_KILL_AFTER_S = 8;
/**
 * The shell the watch runs in: dash, which macOS ships, and not `/bin/sh`, which on macOS is bash 3.2. Sent a burst of
 * 30 stop signals on a loaded Mac, 9 of 240 bash watches died by a signal (SIGSEGV, mostly) before passing the stop on
 * and 6 hung, never sending their SIGKILL — 8 servers left running unwatched; all 240 dash watches did their job
 * (2026-10-16, evals/probes/watch-shell-2026-10-16/; idle-shutdown R5 as amended). A Mac without dash fails the launch.
 */
export const WATCH_SHELL = '/bin/dash';

/**
 * The watch `dieWithParent` runs a process under, as `WATCH_SHELL -c WATCH_SCRIPT asha-watch <command> <args…>`, its
 * standard input a pipe whose other end only the daemon holds and never writes. It starts the command with no standard
 * input and prints `asha-watch: pid <n>` to stderr. When that pipe reaches its end — the daemon's process has ended,
 * however it ended, and the kernel closed its end — or the watch gets SIGTERM, SIGINT or SIGHUP, it sends the command
 * one SIGTERM, then SIGKILL WATCH_KILL_AFTER_S seconds later if it is still running. It exits with the command's status,
 * ending its own helpers (the pipe's reader, the SIGKILL timer) as it goes. No pid is polled: the watch is the command's
 * parent, so the command's pid cannot be reused before the watch has seen it exit. It must lead its own process group
 * (`detached`), since it ends its helpers by signalling that group: anywhere else it refuses to start, exiting 125. A
 * stop that comes before the command starts means it never does: the watch exits 143, naming no pid. One that comes in
 * the instant between the command's fork and its exec can be lost (the forked shell still has the watch's trap), and
 * then the SIGKILL ends it, WATCH_KILL_AFTER_S seconds later.
 */
export const WATCH_SCRIPT = [
  'leader=$(ps -o pgid= -p $$ | tr -d " ")',
  'if [ "$leader" != "$$" ]; then',
  '  echo "asha-watch: refused: pid $$ does not lead its process group (pgid $leader)" >&2',
  '  exit 125',
  'fi',
  'child=',
  'requested=0',
  'stopping=0',
  'interrupted=0',
  'stop() {',
  '  interrupted=1',
  '  requested=1',
  '  if [ -z "$child" ] || [ "$stopping" = 1 ]; then return; fi',
  '  stopping=1',
  '  kill -TERM "$child" 2>/dev/null',
  `  { sleep ${String(WATCH_KILL_AFTER_S)}; kill -KILL "$child" 2>/dev/null; } </dev/null >/dev/null 2>&1 3<&- &`,
  '}',
  // Set before the command starts, so a stop that comes first is not lost: no command is started, or it is passed on.
  'trap stop TERM INT HUP',
  'exec 3<&0 </dev/null',
  'if [ "$requested" = 1 ]; then exit 143; fi',
  '"$@" 3<&- &',
  'child=$!',
  `printf 'asha-watch: pid %s\\n' "$child" >&2`,
  'if [ "$requested" = 1 ]; then stop; fi',
  // The pipe's reader: its end of file is the daemon gone. Its output to /dev/null, so it never holds the command's pipes.
  '{ cat >/dev/null; kill -TERM $$; } <&3 >/dev/null 2>&1 &',
  'exec 3<&-',
  // A trapped signal ends a wait early, after its trap has run: wait again until the command itself has exited.
  'while :; do',
  '  interrupted=0',
  '  wait "$child"',
  '  status=$?',
  '  if [ "$interrupted" = 0 ]; then break; fi',
  'done',
  // The watch leads its own process group: the rest of the group is its helpers, ended now that the command has.
  "trap '' TERM INT HUP",
  'kill -TERM 0 2>/dev/null',
  'exit "$status"',
].join('\n');

/**
 * The watch for a launch that inherits nothing: WATCH_SCRIPT with `PWD` unset first, since dash exports `PWD` to every
 * command it starts, even from an empty environment (`env -i PATH=/usr/bin:/bin /bin/dash -c /usr/bin/env` printed
 * `PWD=…` beside `PATH`, and printed `PATH` alone after `unset PWD`; macOS 26.5's dash, 2026-10-26). The script never
 * changes folder, so nothing sets it again.
 */
const WATCH_SCRIPT_EXACT_ENV = `unset PWD\n${WATCH_SCRIPT}`;

export interface ProcessLauncher {
  launch(command: string, args: readonly string[], options: LaunchOptions): LaunchedProcess;
}

export interface SpawnProcessLauncherOptions {
  /**
   * False: every process this launcher starts has exactly the `env` its launch names — nothing of the daemon's
   * environment, and under the watch nothing the watch's shell adds — so no `ASHA_*` variable or secret the daemon
   * holds reaches it (the `host` executor's server, docs/plans/archive/nonneural-3d-modeler.md R7). True: the daemon's environment with
   * `env` added and `removeEnv` taken out.
   */
  readonly inheritEnv: boolean;
}

/** A launch's environment: the daemon's, or none, with `env` added and `removeEnv` and `removeEnvPrefixes` taken out. */
function launchEnv(inherit: boolean, options: LaunchOptions): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = inherit ? { ...process.env, ...options.env } : { ...options.env };
  for (const name of options.removeEnv ?? []) Reflect.deleteProperty(env, name);
  const prefixes = options.removeEnvPrefixes ?? [];
  for (const name of Object.keys(env).filter((key) => prefixes.some((prefix) => key.startsWith(prefix))))
    Reflect.deleteProperty(env, name);
  return env;
}

export class SpawnProcessLauncher implements ProcessLauncher {
  constructor(private readonly options: SpawnProcessLauncherOptions = { inheritEnv: true }) {}

  launch(command: string, args: readonly string[], options: LaunchOptions): LaunchedProcess {
    const env = launchEnv(this.options.inheritEnv, options);
    const watched = options.dieWithParent === true;
    const script = this.options.inheritEnv ? WATCH_SCRIPT : WATCH_SCRIPT_EXACT_ENV;
    const child = watched
      ? spawn(WATCH_SHELL, ['-c', script, 'asha-watch', command, ...args], {
          env,
          cwd: options.cwd,
          // Standard input a pipe never written: only this process holds its other end, so its end of file is this
          // process gone (libuv marks the daemon's end close-on-exec, so no other child holds it open).
          stdio: ['pipe', 'pipe', 'pipe'],
          // Its own process group, the watch its leader: a SIGKILL (kill() below) reaches the command too.
          detached: true,
        })
      : spawn(command, [...args], { env, cwd: options.cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    const { pid } = child;
    if (pid === undefined)
      return { pid, exited: notStarted(child, watched ? WATCH_SHELL : command), kill: () => undefined };
    const { stdout, stderr } = child;
    const log =
      options.logFile === null
        ? undefined
        : openOutputLog(options.logFile, () => {
            // A failed write has unpiped and paused both streams (pipe's own error handler runs first): resumed, so
            // onOutput and onLine still see every chunk and the process is never blocked on a full pipe.
            stdout.resume();
            stderr.resume();
          });
    for (const stream of [stdout, stderr]) {
      if (log !== undefined) stream.pipe(log.stream, { end: false });
      if (options.onOutput) {
        const onOutput = options.onOutput;
        stream.on('data', (chunk: Buffer) => {
          onOutput(chunk);
        });
      }
      if (options.onLine) {
        const onLine = options.onLine;
        createInterface({ input: stream }).on('line', onLine);
      }
    }
    // True once every process holding its pipes has closed them ('close'): until then, one of the launch may still run.
    let closed = false;
    const exited = new Promise<ProcessExit>((resolve, reject) => {
      // The first of 'error' and 'close' is the outcome, settled once the log is closed.
      let ended = false;
      const end = (outcome: ProcessOutcome<ProcessExit>): void => {
        if (ended) return;
        ended = true;
        settleAfterLog(
          log,
          outcome,
          (exit) => `${command} exited (code ${String(exit.code)}, signal ${String(exit.signal)})`,
        ).then(resolve, reject);
      };
      // A started process's 'error' is its handle's failure (a kill refused: `subprocess` 'error',
      // nodejs.org/docs/latest-v22.x/api/child_process.html, read 2026-10-23).
      child.once('error', (error) => {
        end({ error: new Error(`${command} failed: ${error.message}`, { cause: error }) });
      });
      child.once('close', (code, signal) => {
        closed = true;
        end({ value: { code, signal } });
      });
    });
    return {
      pid,
      exited,
      kill: (signal) => {
        // A watched process's SIGKILL goes to its whole group, since the watch cannot pass it on; any other signal to the
        // watch alone, which passes one SIGTERM on — never two, which llama-server takes as "exit now", skipping its own
        // shutdown (idle-shutdown R5). A watch that has exited passes nothing on, and a signal to it reaches no one
        // (R2-DESIGN-034: a watch killed alone, its command running on), so from then until 'close' every signal goes to
        // its group, which holds what is left of the launch: its command, if the watch died first (an outside SIGKILL, a
        // crash: it traps TERM, INT and HUP, and waits for its command), or a process the command started. Until 'close'
        // such a process holds the pipes — the watch's helpers hold none — so, unless it left the group, the group lives,
        // and its id, the watch's pid, is no one else's: no process is given a pid that is a live group's id ("The child
        // process ID also shall not match any active process group ID", POSIX fork(),
        // pubs.opengroup.org/onlinepubs/9799919799/functions/fork.html, read 2026-10-23).
        if (!watched) child.kill(signal);
        else if (signal === 'SIGKILL' || child.exitCode !== null || child.signalCode !== null) {
          if (!closed) signalGroup(pid, signal);
        } else child.kill(signal);
        // Its pipes ended too, so 'close' comes at its own exit, not at the exit of every process it started that holds
        // them, as Node's execFile ends a command at its timeout (its kill(), Node v22.13.1's source, read 2026-10-23).
        if (signal === 'SIGKILL') {
          stdout.destroy();
          stderr.destroy();
        }
      },
    };
  }
}

/**
 * `signal` to the process group the watch `pid` leads. A group whose processes have all ended is what was asked: ESRCH,
 * no such group; or EPERM, on macOS, a group left with only processes that have exited and are not yet reaped, which
 * a signal to a group skips, finding none ("return !(p->p_flag & P_SYSTEM) && p->p_stat != SZOMB;", then "error =
 * (karg.nfound > 0 ? 0 : (posix ? EPERM : ESRCH));": killpg1 in bsd/kern/kern_sig.c,
 * github.com/apple-oss-distributions/xnu, read 2026-10-23; seen 2026-10-23, a group signalled again just after its
 * SIGKILL answering EPERM). Every process of the group runs as this daemon's user, so EPERM means nothing else here.
 * Anything else is thrown.
 */
function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code !== 'ESRCH' && code !== 'EPERM') throw error;
  }
}

/**
 * The end of a process that did not start, naming `file`, the file spawned: CommandNotFound, or `<file> failed to start:
 * <error>`, the error its cause. A child that failed to spawn has no pid, and its 'error' comes on the next tick
 * (`subprocess.pid`, nodejs.org/docs/latest-v22.x/api/child_process.html, read 2026-10-23). Nothing else of it is
 * touched, and no log opened: when the descriptors ran out (EMFILE, ENFILE) it has no pipes at all, whatever its type
 * says — ChildProcess.prototype.spawn returns before making them (Node v22.13.1's source, read 2026-10-23) — and reading
 * one would throw, leaving its 'error' to no listener: an uncaught exception (R2-DESIGN-036).
 */
function notStarted(child: ChildProcess, file: string): Promise<never> {
  return new Promise((_, reject) => {
    child.once('error', (error: NodeJS.ErrnoException) => {
      reject(
        error.code === 'ENOENT'
          ? new CommandNotFound(file)
          : new Error(`${file} failed to start: ${error.message}`, { cause: error }),
      );
    });
  });
}

/**
 * A long-lived process whose standard input the daemon writes and whose standard output it reads (an extension
 * module's container, docs/plans/archive/extension-modules.md R5, R34): stdout handed over chunk by chunk, stderr line by
 * line, and its exit.
 */
export interface InteractiveProcess {
  /**
   * Settles once, when the process exits. Rejects if it could not be started (CommandNotFound, or `<command> failed to
   * start: <error>`); with `<command> failed: <error>` if its handle failed once started (a kill refused); or, at its
   * exit, if its standard input failed other than by the process closing it (EPIPE), naming the exit, the input's error
   * its cause.
   */
  readonly exited: Promise<ProcessExit>;
  /**
   * Writes to its standard input; false, writing nothing, once the input is closed — by `end`, by the process, at its
   * exit — or has failed, and when the process never started.
   */
  write(text: string): boolean;
  /** Closes its standard input; nothing when the process never started. */
  end(): void;
  /** Sends `signal` to the process; nothing when it never started. */
  kill(signal: NodeJS.Signals): void;
}

export interface InteractiveOptions {
  /** Added to the daemon's environment for this process only: how `docker run -e NAME` gets a value off the command line. */
  readonly env: Readonly<Record<string, string>>;
  readonly onStdout: (chunk: Buffer) => void;
  readonly onStderrLine: (line: string) => void;
}

export interface InteractiveLauncher {
  launchInteractive(command: string, args: readonly string[], options: InteractiveOptions): InteractiveProcess;
}

/** The longest stderr line kept whole: past it, the rest of the line is dropped and counted (review of 2026-10-02, B-15). */
const MAX_STDERR_LINE_CHARS = 16_384;

/**
 * Splits text into lines, at most `max` characters held at once: a line longer than that is given as its first `max`
 * characters and `[N characters past max dropped]`, so a process writing no newline cannot grow the daemon's heap.
 */
export function boundedLines(onLine: (line: string) => void, max: number): { push(chunk: string): void; end(): void } {
  let held = '';
  let dropped = 0;
  const emit = (): void => {
    onLine(dropped === 0 ? held : `${held} [${dropped.toString()} characters past ${max.toString()} dropped]`);
    held = '';
    dropped = 0;
  };
  return {
    push(chunk) {
      let rest = chunk;
      for (let newline = rest.indexOf('\n'); newline >= 0; newline = rest.indexOf('\n')) {
        const piece = rest.slice(0, newline).replace(/\r$/, '');
        const room = max - held.length;
        held += piece.slice(0, Math.max(0, room));
        dropped += Math.max(0, piece.length - Math.max(0, room));
        emit();
        rest = rest.slice(newline + 1);
      }
      const room = max - held.length;
      held += rest.slice(0, Math.max(0, room));
      dropped += Math.max(0, rest.length - Math.max(0, room));
    },
    end() {
      if (held !== '' || dropped > 0) emit();
    },
  };
}

export class SpawnInteractiveLauncher implements InteractiveLauncher {
  launchInteractive(command: string, args: readonly string[], options: InteractiveOptions): InteractiveProcess {
    const child = spawn(command, [...args], {
      env: { ...process.env, ...options.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    if (child.pid === undefined)
      return { exited: notStarted(child, command), write: () => false, end: () => undefined, kill: () => undefined };
    const { stdin, stdout, stderr: stderrPipe } = child;
    let open = true;
    // A failure of its standard input other than the process closing it: `exited`'s to report, never dropped.
    let inputFailure: Error | undefined;
    stdin.on('error', (error: NodeJS.ErrnoException) => {
      // Either way the input is closed, and a write after it answers false. EPIPE is the process having closed it, or
      // exited: that exit is `exited`'s to report.
      open = false;
      if (error.code !== 'EPIPE') inputFailure ??= error;
    });
    stdout.on('data', (chunk: Buffer) => {
      options.onStdout(chunk);
    });
    const stderr = boundedLines(options.onStderrLine, MAX_STDERR_LINE_CHARS);
    stderrPipe.setEncoding('utf8');
    stderrPipe.on('data', (chunk: string) => {
      stderr.push(chunk);
    });
    stderrPipe.on('end', () => {
      stderr.end();
    });
    const exited = new Promise<ProcessExit>((resolve, reject) => {
      // A started process's 'error' is its handle's failure (a kill refused), as the launcher's above.
      child.once('error', (error) => {
        open = false;
        reject(new Error(`${command} failed: ${error.message}`, { cause: error }));
      });
      child.once('close', (code, signal) => {
        open = false;
        if (inputFailure === undefined) resolve({ code, signal });
        else
          reject(
            new Error(
              `${command} exited (code ${String(code)}, signal ${String(signal)}), and its standard input failed: ${inputFailure.message}`,
              { cause: inputFailure },
            ),
          );
      });
    });
    return {
      exited,
      write: (text) => {
        // Never after end(): Node would fail that write (ERR_STREAM_WRITE_AFTER_END) as an error of the input.
        if (!open || stdin.destroyed || stdin.writableEnded) return false;
        stdin.write(text);
        return true;
      },
      end: () => stdin.end(),
      kill: (signal) => {
        child.kill(signal);
      },
    };
  }
}
