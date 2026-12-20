// The CLI's context as this process gives it (runCli's CliContext): the composition root main.ts calls, with the
// process, the paths of this build and the child-process adapters injected, so every value it wires is unit-tested
// against fakes (the round-1 code review of 2026-11-05, R1-COVERAGE-002: main.ts held all of it, and no test ran it).

import type { ExecFileException, SpawnOptions } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, open } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';

import { productionDependencies, startDaemon } from '../daemon/compose.js';
import { exitWhenHeld } from '../daemon/exit-hold.js';
import { processRunning } from '../daemon/lifetime.js';
import { writePrivateFile } from '../daemon/private-file/index.js';
import { JsonLinesLogger } from '../daemon/log.js';
import { isAlive } from '../daemon/process/index.js';
import { timerSchedule } from '../daemon/refusal-log/index.js';
import { present } from '../shared/assert-present.js';
import { buildFingerprint } from '../shared/build.js';
import { ensureHome } from '../shared/paths.js';
import { DOWNLOAD_IDLE_MS, SERVER_STOP_MS, STREAM_IDLE_MS, UPLOAD_ANSWER_MS } from '../shared/timing.js';
import type { CliContext } from './commands.js';
import { pathExists, readLines } from './interactive.js';
import { SYSTEM_DOMAIN, type ServiceHost } from './service-job.js';
import { restartSignal, shutdownSignals, type SignalSource } from './signals.js';

/** Where launchd finds, at every boot, the jobs an administrator installed. */
const LAUNCH_DAEMONS = '/Library/LaunchDaemons';

/** The bound on `ps`, which answers at once unless the process table is wedged. */
const PS_TIMEOUT_MS = 2_000;

/** What the CLI reads of its process: Node's `process`, or a fake in tests. */
export interface CliProcess extends SignalSource {
  readonly env: NodeJS.ProcessEnv;
  readonly stdout: { write(text: string): unknown; readonly isTTY: boolean };
  readonly stderr: { write(text: string): unknown; readonly isTTY: boolean };
  readonly stdin: NodeJS.ReadableStream & { destroy?: () => void };
  readonly execPath: string;
  readonly pid: number;
  kill(pid: number, signal: NodeJS.Signals): unknown;
  once(event: 'SIGINT', listener: () => void): unknown;
  cwd(): string;
  /** What keeps the event loop alive, by kind: what a stopped daemon's process still held is logged (exit-hold.ts). */
  getActiveResourcesInfo(): string[];
  /** Ends the process with `process.exitCode`. */
  exit(): void;
}

/**
 * The objects behind `getActiveResourcesInfo`, from Node's undocumented `process._getActiveHandles()`, which names
 * each one's peer (present on Node v22.13.1 and v24.22.3, 2026-12-08). A Node without it gives none: the kinds are still
 * logged.
 */
function activeHandles(proc: CliProcess): readonly unknown[] {
  const list: unknown = Reflect.get(proc, '_getActiveHandles');
  if (typeof list !== 'function') return [];
  const handles: unknown = Reflect.apply(list, proc, []);
  return Array.isArray(handles) ? handles : [];
}

/** A child process as the CLI uses one: Node's ChildProcess, or a fake in tests. */
interface CliChild {
  readonly pid?: number;
  once(event: 'spawn', listener: () => void): unknown;
  once(event: 'error', listener: (error: Error) => void): unknown;
  once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  unref(): void;
  kill(signal: NodeJS.Signals): unknown;
  /** Its standard input when that is a pipe. */
  readonly stdin?: {
    end(text: string): unknown;
    once(event: 'error', listener: (error: Error) => void): unknown;
  } | null;
}

/** node:child_process's spawn and execFile, as the CLI calls them, and node:tty's isatty. */
export interface CliAdapters {
  readonly spawn: (command: string, args: readonly string[], options: SpawnOptions) => CliChild;
  readonly execFile: (
    file: string,
    args: readonly string[],
    options: { readonly timeout: number; readonly killSignal: NodeJS.Signals },
    callback: (error: ExecFileException | null, stdout: string, stderr: string) => void,
  ) => unknown;
  readonly isatty: (fd: number) => boolean;
}

/** This build's files: `self`, the CLI's entry file (main.js), which --server re-runs, and `root`, the repo root. */
export interface CliPaths {
  readonly self: string;
  readonly root: string;
}

/**
 * `spawnServer`: a detached `node <self> --server` with this command's environment, its output appended to
 * serverLog; the pid once it has spawned, or the spawn's error. A new home is created 0700 before anything inside
 * it (R2); an existing one keeps its mode. The log's descriptor is closed here either way: the child holds its own.
 */
export function serverSpawner(spawn: CliAdapters['spawn'], execPath: string, self: string): CliContext['spawnServer'] {
  return async (paths, env) => {
    await ensureHome(paths);
    await mkdir(paths.logsDir, { recursive: true });
    const log = await open(paths.serverLog, 'a');
    try {
      // This command's environment, passed on as it is (commands.ts startServer).
      const child = spawn(execPath, [self, '--server'], { detached: true, stdio: ['ignore', log.fd, log.fd], env });
      // Listen before any await: 'spawn' fires on the next turn of the loop.
      const started = new Promise<number>((resolvePid, reject) => {
        child.once('spawn', () => {
          resolvePid(present(child.pid, "the child process's pid, once it has spawned"));
        });
        child.once('error', reject);
      });
      child.unref();
      return await started;
    } finally {
      await log.close();
    }
  };
}

/**
 * `processCommand`: the command line `ps` shows for `pid`, or null when no process holds it — ps exits 1 and prints
 * nothing then; anything else is a failure (debt-paydown R15), bounded at PS_TIMEOUT_MS.
 */
export function processCommandReader(execFile: CliAdapters['execFile']): CliContext['processCommand'] {
  return (pid) =>
    new Promise((resolveCommand, reject) => {
      execFile(
        'ps',
        ['-o', 'command=', '-p', String(pid)],
        { timeout: PS_TIMEOUT_MS, killSignal: 'SIGKILL' },
        (error, stdout, stderr) => {
          if (error === null) resolveCommand(stdout.trim());
          else if (error.code === 1 && stdout === '' && stderr === '') resolveCommand(null);
          else {
            const reason =
              error.killed === true ? `timed out after ${String(PS_TIMEOUT_MS)} ms` : `exit ${String(error.code)}`;
            reject(new Error(`ps -o command= -p ${String(pid)} failed: ${reason} ${stderr.trim()}`, { cause: error }));
          }
        },
      );
    });
}

/** --portal's opener (docs/plans/archive/portal.md R1): macOS `open` found by PATH, given only the path; its exit and a kill. */
export function portalOpener(spawn: CliAdapters['spawn']): CliContext['portal']['open'] {
  return (path) => {
    const child = spawn('open', [path], { stdio: 'ignore' });
    const exited = new Promise<number | NodeJS.Signals>((resolveExit, reject) => {
      child.once('error', reject);
      // Node gives exactly one of the two: the code of an exit, or the signal that ended the process.
      child.once('exit', (code, signal) => {
        resolveExit(code ?? present(signal, 'the signal, since exit gave no code'));
      });
    });
    return {
      exited,
      kill: () => {
        child.kill('SIGKILL');
      },
    };
  };
}

/** ServiceHost's `run`: a command to its end, its output captured, killed and rejected past `timeoutMs`. */
export function commandRunner(execFile: CliAdapters['execFile']): ServiceHost['run'] {
  return (command, args, timeoutMs) =>
    new Promise((resolveRun, reject) => {
      execFile(command, args, { timeout: timeoutMs, killSignal: 'SIGKILL' }, (error, stdout, stderr) => {
        if (error === null) resolveRun({ code: 0, stdout, stderr });
        else if (typeof error.code === 'number') resolveRun({ code: error.code, stdout, stderr });
        else {
          const reason = error.killed === true ? `timed out after ${String(timeoutMs)} ms` : error.message;
          reject(new Error(`${command} ${args.join(' ')} failed: ${reason}`, { cause: error }));
        }
      });
    });
}

/**
 * ServiceHost's `runOnTerminal`: a command whose errors and questions are the person's to see — sudo asks for the
 * password on the terminal itself, whatever its standard input — its exit code; past `timeoutMs` killed and rejected, or,
 * given `late`, told of and waited for, the person at the terminal able to end it with Ctrl-C.
 */
export function terminalRunner(spawn: CliAdapters['spawn']): ServiceHost['runOnTerminal'] {
  return async (command, args, timeoutMs, { input, late } = {}) => {
    const child = spawn(command, args, { stdio: [input === undefined ? 'inherit' : 'pipe', 'ignore', 'inherit'] });
    let timer: NodeJS.Timeout | undefined;
    try {
      return await new Promise<number>((resolveCode, reject) => {
        child.once('error', reject);
        child.once('exit', (code, signal) => {
          if (code === null) reject(new Error(`${command} was ended by ${String(signal)}`));
          else resolveCode(code);
        });
        if (input !== undefined) {
          const stdin = present(child.stdin, 'the piped standard input');
          // A command that ended before reading it all (a refused password) is told by its exit code, above.
          stdin.once('error', () => undefined);
          stdin.end(input);
        }
        timer = setTimeout(() => {
          if (late !== undefined) {
            late();
            return;
          }
          child.kill('SIGKILL');
          reject(new Error(`${command} timed out after ${String(timeoutMs)} ms`));
        }, timeoutMs);
      });
    } finally {
      clearTimeout(timer);
    }
  };
}

/** launchd as `asha --install-service` uses it (docs/plans/archive/persistent-macos.md R7): the system's own domain and folder. */
function serviceHost(proc: CliProcess, adapters: CliAdapters): ServiceHost {
  return {
    domain: SYSTEM_DOMAIN,
    plistDir: LAUNCH_DAEMONS,
    user: () => userInfo(),
    run: commandRunner(adapters.execFile),
    runOnTerminal: terminalRunner(adapters.spawn),
    restartSignal: restartSignal(proc),
  };
}

/** The CLI's context for this process: everything runCli is given, wired to the process, the files and the adapters. */
export function cliContext(proc: CliProcess, paths: CliPaths, adapters: CliAdapters): CliContext {
  const { root } = paths;
  const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string };
  return {
    env: proc.env,
    stdout: (text) => proc.stdout.write(text),
    stderr: (text) => proc.stderr.write(text),
    fetch: globalThis.fetch,
    root,
    version,
    build: buildFingerprint(join(root, 'dist')),
    pid: proc.pid,
    startDaemon,
    createLogger: (harness) =>
      new JsonLinesLogger({
        file: join(harness.logsDir, 'daemon.jsonl'),
        echo: (line) => proc.stderr.write(`${line}\n`),
        clock: () => new Date(),
      }),
    dependencies: productionDependencies,
    shutdownSignals: shutdownSignals(proc),
    exitWhenHeld: (logger) => {
      exitWhenHeld({
        logger,
        schedule: timerSchedule,
        process: {
          getActiveResourcesInfo: () => proc.getActiveResourcesInfo(),
          activeHandles: () => activeHandles(proc),
          exit: () => {
            proc.exit();
          },
        },
      });
    },
    spawnServer: serverSpawner(adapters.spawn, proc.execPath, paths.self),
    kill: (pid, signal) => proc.kill(pid, signal),
    isAlive,
    processRunning,
    processCommand: processCommandReader(adapters.execFile),
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms)),
    // The bounds the portal's page shares (src/shared/timing.ts, docs/plans/archive/portal.md R18): serverStopMs covers a
    // daemon's slowest clean stop; uploadAnswerMs and downloadIdleMs are docs/plans/archive/agent-files.md R3a and R12a.
    timing: {
      serverStartMs: 20_000,
      serverStopMs: SERVER_STOP_MS,
      streamIdleMs: STREAM_IDLE_MS,
      pollMs: 200,
      uploadAnswerMs: UPLOAD_ANSWER_MS,
      downloadIdleMs: DOWNLOAD_IDLE_MS,
    },
    terminal: { stdout: proc.stdout.isTTY, stderr: proc.stderr.isTTY },
    // stdin is read only by a command that asks for lines, once it asks, through one reader of the process's stdin,
    // so a command's second question reads on from its first. The terminal stays in its own (canonical) mode: it
    // edits the line, Ctrl-D ends input, and Ctrl-C reaches asha as SIGINT.
    input: {
      lines: readLines(proc.stdin),
      isTerminal: adapters.isatty(0),
    },
    interrupt: () =>
      new Promise<void>((resolveInterrupt) =>
        proc.once('SIGINT', () => {
          resolveInterrupt();
        }),
      ),
    loginName: () => userInfo().username,
    cwd: () => proc.cwd(),
    homeDir: () => homedir(),
    pathExists,
    portal: { writeFile: writePrivateFile, open: portalOpener(adapters.spawn) },
    service: serviceHost(proc, adapters),
  };
}
