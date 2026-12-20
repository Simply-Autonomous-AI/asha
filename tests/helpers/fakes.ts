// Test doubles for the daemon's seams. Each records every interaction so tests
// can assert exactly what was called, with which arguments, in which order.

import { EventEmitter } from 'node:events';
import { appendFileSync } from 'node:fs';
import { PassThrough, Writable } from 'node:stream';

import type { ServiceHost } from '../../src/cli/service-job.js';
import type { LogFields, Logger } from '../../src/daemon/log.js';
import type { Admission } from '../../src/daemon/resources/index.js';
import type { RunModelCaller, RunModelService } from '../../src/daemon/run-models/service.js';
import { present } from '../../src/shared/assert-present.js';
import {
  CommandNotFound,
  type CommandResult,
  type CommandRunner,
  type RunOptions,
  type StreamOptions,
  type StreamResult,
} from '../../src/daemon/process/index.js';
import type {
  InteractiveLauncher,
  InteractiveOptions,
  InteractiveProcess,
  LaunchOptions,
  LaunchedProcess,
  ProcessExit,
  ProcessLauncher,
} from '../../src/daemon/process/launcher.js';

export interface LogEntry {
  readonly level: 'info' | 'warn' | 'error';
  readonly event: string;
  readonly fields: LogFields;
}

/**
 * A random source that answers each call with the next of `values` and fails the test when it is asked for another
 * count of bytes than the value holds (two hex digits a byte) or for more draws than it was given.
 */
export function drawing(...values: string[]): (bytes: number) => string {
  const queue = [...values];
  return (bytes) => {
    const next = queue.shift();
    if (next?.length !== bytes * 2) throw new Error(`no ${String(bytes)}-byte draw left`);
    return next;
  };
}

export class RecordingLogger implements Logger {
  readonly entries: LogEntry[] = [];
  info(event: string, fields: LogFields = {}): void {
    this.entries.push({ level: 'info', event, fields });
  }
  warn(event: string, fields: LogFields = {}): void {
    this.entries.push({ level: 'warn', event, fields });
  }
  error(event: string, fields: LogFields & { readonly error: unknown }): void {
    this.entries.push({ level: 'error', event, fields });
  }
  events(level?: LogEntry['level']): string[] {
    return this.entries.filter((e) => level === undefined || e.level === level).map((e) => e.event);
  }
}

export interface RecordedCommand {
  readonly command: string;
  readonly args: readonly string[];
  readonly options: RunOptions;
}

type Scripted =
  CommandResult | { readonly code: number; readonly stdout: Uint8Array; readonly stderr: string } | 'not-found' | Error;

/**
 * Answers each command from a queue keyed by `command arg0 arg1…`; the first
 * matching key prefix wins. An unscripted command fails the test.
 */
export class FakeRunner implements CommandRunner {
  readonly calls: RecordedCommand[] = [];
  private readonly script: [string, Scripted[]][] = [];

  on(prefix: string, ...results: Scripted[]): this {
    this.script.push([prefix, results]);
    return this;
  }

  /** As `on`, but ahead of every prefix scripted so far: an answer a broader prefix, scripted earlier, would otherwise take. */
  first(prefix: string, ...results: Scripted[]): this {
    this.script.unshift([prefix, results]);
    return this;
  }

  run(command: string, args: readonly string[], options: RunOptions): Promise<CommandResult> {
    this.calls.push({ command, args, options });
    const line = [command, ...args].join(' ');
    const entry = this.script.find(([prefix, results]) => line.startsWith(prefix) && results.length > 0);
    if (!entry) return Promise.reject(new Error(`FakeRunner: unscripted command: ${line}`));
    const result = present(
      entry[1].length > 1 ? entry[1].shift() : entry[1][0],
      `FakeRunner: the next scripted result for ${line}`,
    );
    if (result === 'not-found') return Promise.reject(new CommandNotFound(command));
    if (result instanceof Error) return Promise.reject(result);
    if (typeof result.stdout !== 'string')
      return Promise.reject(
        new Error(`FakeRunner: ${line} is scripted with binary stdout, which only a streamed command reads`),
      );
    return Promise.resolve({ code: result.code, stdout: result.stdout, stderr: result.stderr });
  }

  lines(): string[] {
    return this.calls.map((c) => [c.command, ...c.args].join(' '));
  }

  /** Each streamed command's standard input, read in full, by its index in `calls`. */
  readonly stdins = new Map<number, Buffer>();
  /** Each streamed command's options, by its index in `calls`. */
  readonly streamOptions = new Map<number, StreamOptions>();
  /** Chunk size a streamed command's scripted stdout is handed over in. */
  streamChunk = 64 * 1024;
  /** Called before a streamed command answers: lets a test hold one (a slow copy) or act at that point. */
  beforeStream: (line: string) => Promise<void> = () => Promise.resolve(undefined);

  /** Every chunk of `options.stdin`, read to its end and concatenated; empty when there is none. */
  private async readStdin(options: StreamOptions): Promise<Buffer> {
    const parts: Buffer[] = [];
    if (options.stdin !== undefined) for await (const chunk of options.stdin) parts.push(Buffer.from(chunk));
    return Buffer.concat(parts);
  }

  /** Hands `stdout` to `options.onStdout` in `streamChunk` pieces until it answers stop; whether it did. */
  private async emitStdout(stdout: Buffer, options: StreamOptions): Promise<boolean> {
    let stopped = false;
    if (options.onStdout !== undefined) {
      for (let i = 0; i < stdout.length && !stopped; i += this.streamChunk)
        stopped = (await options.onStdout(stdout.subarray(i, i + this.streamChunk))) === 'stop';
    }
    return stopped;
  }

  /**
   * Answers a streamed command from the same script as run: its stdin read in full first, then its stdout handed to
   * onStdout in `streamChunk` pieces until it answers stop. A scripted Error or 'not-found' throws, as run's do.
   */
  async stream(command: string, args: readonly string[], options: StreamOptions): Promise<StreamResult> {
    const index = this.calls.length;
    this.calls.push({
      command,
      args,
      options: { timeoutMs: options.timeoutMs, ...(options.env === undefined ? {} : { env: options.env }) },
    });
    this.streamOptions.set(index, options);
    const line = [command, ...args].join(' ');
    const entry = this.script.find(([prefix, results]) => line.startsWith(prefix) && results.length > 0);
    if (!entry) throw new Error(`FakeRunner: unscripted command: ${line}`);
    const result = present(
      entry[1].length > 1 ? entry[1].shift() : entry[1][0],
      `FakeRunner: the next scripted result for ${line}`,
    );
    this.stdins.set(index, await this.readStdin(options));
    await this.beforeStream(line);
    if (options.signal?.aborted === true) throw options.signal.reason;
    if (result === 'not-found') throw new CommandNotFound(command);
    if (result instanceof Error) throw result;
    // Narrowed per branch, not Buffer.from(result.stdout) directly: result.stdout is `string | Uint8Array`, and
    // newer @types/node's generic Buffer<T> overloads no longer resolve across that union in one call. The
    // explicit 'utf8' is Buffer.from(string)'s own default, named only so the two branches aren't identical text.
    const stdout = typeof result.stdout === 'string' ? Buffer.from(result.stdout, 'utf8') : Buffer.from(result.stdout);
    const stopped = await this.emitStdout(stdout, options);
    if (result.stderr !== '') options.onStderr?.(Buffer.from(result.stderr));
    if (options.stderrFile !== undefined && result.stderr !== '') appendFileSync(options.stderrFile, result.stderr);
    return {
      code: stopped ? 137 : result.code,
      stderr: options.stderrFile === undefined ? result.stderr : '',
      stopped,
    };
  }
}

/**
 * The colima VM's flock table, shared by every LockingRunner of a test: one exclusive lock per tag's lock file, as
 * `flock` holds them, and the images lock (debt-paydown-2 R3), held shared by builds and exclusively by a prune.
 */
export class VmLocks {
  /** Each tag's lock file held now, and what resolves when it is released. */
  readonly held = new Map<string, Promise<void>>();
  /** Build sessions holding the images lock shared now. */
  shared = 0;
  /** Resolves when the prune holding the images lock exclusively releases it; undefined while none holds it. */
  exclusive: Promise<void> | undefined;
  /**
   * What happened to the locks, in order: `take <file>`, `release <file>` (a tag's lock, or the images lock taken by a
   * prune), `share <images lock>`, `unshare <images lock>` (a build's), `busy <images lock>` (a prune that found it held).
   */
  readonly events: string[] = [];
}

const IMAGES_LOCK = '/run/asha-images.lock';

/**
 * A FakeRunner that answers the image lock sessions as the VM would. A build's (debt-paydown R18, debt-paydown-2 R3):
 * `colima ssh … sudo sh -c exec 8>/run/asha-images.lock; flock -s -w 30 8 || exit 6; exec 9><tag lock>; flock -w 600 9
 * || exit 4; echo locked; read _ || true` waits while a prune holds the images lock, shares it, waits while another
 * session holds its tag's lock, prints `locked`, and holds both until its standard input ends. A prune's (`flock -x -n
 * 8`): prints `busy` and exits 5 when any build shares the images lock or a prune holds it; else takes it, prints
 * `locked`, and holds it until its standard input ends. `lockAnswer` scripts a build's session that exits at once with
 * a status (4: flock waited 600 s; 6: a prune held the images lock 30 s), ended as colima ends it (colimaExit, probe Q4), or that never prints and never ends ('hang',
 * until its abort); `pruneAnswer` the same for a prune's ('hang', or an exit code). Every other command goes to the
 * FakeRunner script.
 */
export class LockingRunner extends FakeRunner {
  lockAnswer: 'take' | 'hang' | number = 'take';
  pruneAnswer: 'take' | 'hang' | number = 'take';
  constructor(readonly locks = new VmLocks()) {
    super();
  }

  /** A prune session holding the images lock exclusively, extracted from `stream` for its cognitive complexity. */
  private async pruneSession(options: StreamOptions): Promise<StreamResult> {
    if (this.locks.shared > 0 || this.locks.exclusive !== undefined) {
      this.locks.events.push(`busy ${IMAGES_LOCK}`);
      await options.onStdout?.(Buffer.from('busy\n'));
      return colimaExit(5);
    }
    let free!: () => void;
    this.locks.exclusive = new Promise<void>((resolve) => (free = resolve));
    this.locks.events.push(`take ${IMAGES_LOCK}`);
    await options.onStdout?.(Buffer.from('locked\n'));
    // Held until its stdin ends, or its client is killed (an abort), which releases the lock too (probe Q2 (e)).
    const killed = await heldUntilStdinEnds(options);
    this.locks.exclusive = undefined;
    this.locks.events.push(`release ${IMAGES_LOCK}`);
    free();
    if (killed !== undefined) throw killed instanceof Error ? killed : new Error(JSON.stringify(killed));
    return { code: 0, stderr: '', stopped: false };
  }

  /** A build session sharing the images lock and holding its own tag's, extracted from `stream` for its complexity. */
  private async buildSession(lock: string, options: StreamOptions): Promise<StreamResult> {
    while (this.locks.exclusive !== undefined) await this.locks.exclusive;
    this.locks.shared += 1;
    this.locks.events.push(`share ${IMAGES_LOCK}`);
    while (this.locks.held.has(lock)) await this.locks.held.get(lock);
    let free!: () => void;
    this.locks.held.set(lock, new Promise<void>((resolve) => (free = resolve)));
    this.locks.events.push(`take ${lock}`);
    await options.onStdout?.(Buffer.from('locked\n'));
    if (options.stdin !== undefined) await drained(options.stdin);
    this.locks.held.delete(lock);
    this.locks.events.push(`release ${lock}`);
    free();
    this.locks.shared -= 1;
    this.locks.events.push(`unshare ${IMAGES_LOCK}`);
    return { code: 0, stderr: '', stopped: false };
  }

  override async stream(command: string, args: readonly string[], options: StreamOptions): Promise<StreamResult> {
    const line = [command, ...args].join(' ');
    const build =
      /^colima ssh --profile \S+ -- sudo sh -c exec 8>\/run\/asha-images\.lock; flock -s -w 30 8 \|\| exit 6; exec 9>(\/run\/asha-image-[0-9a-f]{64}\.lock); /.exec(
        line,
      )?.[1];
    const prune = /^colima ssh --profile \S+ -- sudo sh -c exec 8>\/run\/asha-images\.lock; flock -x -n 8 /.test(line);
    if (build === undefined && !prune) return super.stream(command, args, options);
    this.calls.push({ command, args, options: { timeoutMs: options.timeoutMs } });
    const answer = prune ? this.pruneAnswer : this.lockAnswer;
    if (typeof answer === 'number') return colimaExit(answer);
    if (answer === 'hang') {
      const signal = present(options.signal, 'options.signal');
      return new Promise((_, reject) => {
        signal.addEventListener(
          'abort',
          () => {
            reject(signal.reason as Error);
          },
          { once: true },
        );
      });
    }
    return prune ? this.pruneSession(options) : this.buildSession(present(build, 'build'), options);
  }
}

/**
 * How `colima ssh` ends when the command it ran in the VM exits `status` (probe Q4): 0 as itself; any other status as
 * exit 1, the real one named only on its standard error.
 */
export function colimaExit(status: number): StreamResult {
  if (status === 0) return { code: 0, stderr: '', stopped: false };
  return {
    code: 1,
    stderr: `time="2026-10-03T10:53:45-05:00" level=fatal msg="exit status ${String(status)}"\n`,
    stopped: false,
  };
}

/**
 * Reads `source` to its end, discarding every value: fully drains an async iterable (a session's stdin) without
 * reading any of it. Written on the iterator protocol rather than `for await (const x of source) x;`, which is a
 * no-op expression statement every value flows through for nothing.
 */
async function drained(source: AsyncIterable<unknown>): Promise<void> {
  const iterator = source[Symbol.asyncIterator]();
  for (let step = await iterator.next(); !step.done; step = await iterator.next());
}

/** Reads a session's stdin to its end; or, when its signal aborts first, resolves with the abort's reason. */
async function heldUntilStdinEnds(options: StreamOptions): Promise<unknown> {
  const signal = options.signal;
  const ended = (async () => {
    if (options.stdin !== undefined) await drained(options.stdin);
    return undefined;
  })();
  if (signal === undefined) return ended;
  if (signal.aborted) return signal.reason;
  return Promise.race([
    ended,
    new Promise<unknown>((resolve) => {
      signal.addEventListener(
        'abort',
        () => {
          resolve(signal.reason);
        },
        { once: true },
      );
    }),
  ]);
}

export const ok = (stdout = ''): CommandResult => ({ code: 0, stdout, stderr: '' });
export const fail = (code: number, stderr: string): CommandResult => ({ code, stdout: '', stderr });

let nextFakePid = 0;

export class FakeProcess implements LaunchedProcess {
  readonly signals: NodeJS.Signals[] = [];
  /** A pid of its own, as model_server.ready logs it (debt-paydown R12). */
  pid: number | undefined = 40_000 + nextFakePid++;
  readonly exited: Promise<ProcessExit>;
  private resolveExit!: (exit: ProcessExit) => void;
  private rejectExit!: (error: Error) => void;

  constructor(
    readonly command: string,
    readonly args: readonly string[],
    readonly options: LaunchOptions,
  ) {
    this.exited = new Promise((resolve, reject) => {
      this.resolveExit = resolve;
      this.rejectExit = reject;
    });
  }

  /** Simulates a line of output: appended to the log file and passed to onLine. */
  emit(line: string): void {
    if (this.options.logFile !== null) appendFileSync(this.options.logFile, `${line}\n`);
    this.options.onOutput?.(Buffer.from(`${line}\n`));
    this.options.onLine?.(line);
  }

  exit(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.resolveExit({ code, signal });
  }

  failToStart(error: Error): void {
    this.rejectExit(error);
  }

  kill(signal: NodeJS.Signals): void {
    this.signals.push(signal);
  }
}

export class FakeLauncher implements ProcessLauncher {
  readonly launched: FakeProcess[] = [];
  /** Called synchronously with each new process, to script its behaviour. */
  onLaunch: (process: FakeProcess) => void = () => undefined;
  /** Whether a watched process's watch names its command's pid, as the real one does first; false: it never does. */
  namesPid = true;

  launch(command: string, args: readonly string[], options: LaunchOptions): LaunchedProcess {
    const process = new FakeProcess(command, args, options);
    this.launched.push(process);
    // As the real watch does, first: the command's own pid, the watch's pid + 50,000 here (idle-shutdown R5).
    if (options.dieWithParent === true && this.namesPid)
      process.emit(`asha-watch: pid ${String(present(process.pid, 'pid') + 50_000)}`);
    this.onLaunch(process);
    return process;
  }
}

/** An interactive process as the fake runs it: what was written, and the means to answer on stdout and stderr. */
export class FakeInteractiveProcess implements InteractiveProcess {
  readonly written: string[] = [];
  ended = false;
  readonly signals: NodeJS.Signals[] = [];
  readonly exited: Promise<ProcessExit>;
  private resolveExit!: (exit: ProcessExit) => void;
  constructor(
    readonly command: string,
    readonly args: readonly string[],
    readonly options: InteractiveOptions,
  ) {
    this.exited = new Promise((resolve) => (this.resolveExit = resolve));
  }
  write(text: string): boolean {
    if (this.ended) return false;
    this.written.push(text);
    return true;
  }
  end(): void {
    this.ended = true;
  }
  kill(signal: NodeJS.Signals): void {
    this.signals.push(signal);
  }
  exit(code: number | null): void {
    this.ended = true;
    this.resolveExit({ code, signal: null });
  }
}

export class FakeInteractive implements InteractiveLauncher {
  readonly launched: FakeInteractiveProcess[] = [];
  launchInteractive(command: string, args: readonly string[], options: InteractiveOptions): InteractiveProcess {
    const process = new FakeInteractiveProcess(command, args, options);
    this.launched.push(process);
    return process;
  }
}

/**
 * A child process as node:child_process's `spawn` returns one, standing in for it under a test's `vi.mock`: the test
 * writes and ends its output streams and emits its 'error' and 'close' itself, and every signal sent it is recorded.
 */
export class FakeChildProcess extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = 4_321;
  readonly exitCode: number | null = null;
  readonly signalCode: NodeJS.Signals | null = null;
  readonly signals: NodeJS.Signals[] = [];

  kill(signal: NodeJS.Signals): boolean {
    this.signals.push(signal);
    return true;
  }
}

/**
 * A file write stream as node:fs's `createWriteStream` returns one, standing in for it under a test's `vi.mock`: each
 * write is recorded, and its end is held — no 'finish', no 'close' — until the test calls `finish`; `fail` fails it as
 * a full disk would ('error', then 'close').
 */
export class HeldWriteStream extends Writable {
  readonly written: string[] = [];
  private held: (() => void) | undefined;

  constructor() {
    super({
      write: (chunk: Buffer, _encoding, callback) => {
        this.written.push(chunk.toString('utf8'));
        callback();
      },
      final: (callback) => {
        this.held = () => {
          callback();
        };
      },
    });
  }

  /** Whether its end has been asked for, and is held. */
  get ending(): boolean {
    return this.held !== undefined;
  }

  /** Lets the held end through: 'finish', then 'close'. */
  finish(): void {
    present(this.held, 'an end held by HeldWriteStream')();
  }

  fail(error: Error): void {
    this.destroy(error);
  }
}

/** A fetch that answers from a handler and records every request. */
export class FakeFetch {
  readonly requests: { url: string; init: RequestInit | undefined }[] = [];
  constructor(private readonly handler: (url: string, init: RequestInit | undefined) => Promise<Response> | Response) {}

  readonly fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    this.requests.push({ url, init });
    return this.handler(url, init);
  }) as typeof fetch;

  bodies(): unknown[] {
    return this.requests.map((r) =>
      typeof r.init?.body === 'string' ? (JSON.parse(r.init.body) as unknown) : undefined,
    );
  }
}

/**
 * A server that never answers: the request settles only through its signal, as real fetch's does — rejected with the
 * signal's reason at once when the signal is already aborted, else when it aborts.
 */
export function hangUntilAborted(init: RequestInit | undefined): Promise<Response> {
  const signal = present(present(init, 'init').signal, 'init.signal');
  if (signal.aborted) return Promise.reject(signal.reason as Error);
  return new Promise<Response>((_resolve, reject) => {
    signal.addEventListener(
      'abort',
      () => {
        reject(signal.reason as Error);
      },
      { once: true },
    );
  });
}

export function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/**
 * An in-memory user ledger: FileUserLedger's numbering, without the file and without its RangeError for a number
 * outside 1 to Number.MAX_SAFE_INTEGER, which no test reaches through it — claimUser refuses such an ID first (rule 5
 * of userIdProblem), and nothing issues 2^53 numbers. The bound's tests use FileUserLedger.
 */
export class MemoryUserLedger {
  readonly highest = new Map<string, number>();
  issue(channel: string): number {
    const n = (this.highest.get(channel) ?? 0) + 1;
    this.highest.set(channel, n);
    return n;
  }
  observe(channel: string, n: number): void {
    if (n > (this.highest.get(channel) ?? 0)) this.highest.set(channel, n);
  }
}

/**
 * A Schedule whose timers run only when the test says (`fire`), so a window
 * of refusal logging ends exactly where the test puts it.
 */
export class ManualSchedule {
  private readonly timers: { callback: () => void; ms: number; cancelled: boolean }[] = [];
  private readonly listeners = new Set<() => void>();

  readonly schedule = (callback: () => void, ms: number): (() => void) => {
    const timer = { callback, ms, cancelled: false };
    this.timers.push(timer);
    this.tell();
    return () => {
      timer.cancelled = true;
      this.tell();
    };
  };

  /** Calls `listener` at each timer scheduled or cancelled, so a test waits for one rather than for time; gives its stop. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private tell(): void {
    [...this.listeners].forEach((listener) => {
      listener();
    });
  }

  /** The delays of the timers still waiting. */
  pending(): number[] {
    return this.timers.filter((t) => !t.cancelled).map((t) => t.ms);
  }

  /**
   * Runs every timer scheduled so far (not those they schedule), or, given `ms`, only the timers of that delay: the others
   * stay as they were, waiting.
   */
  fire(ms?: number): void {
    const due = this.timers.filter((timer) => ms === undefined || timer.ms === ms);
    for (const timer of due) this.timers.splice(this.timers.indexOf(timer), 1);
    for (const timer of due) if (!timer.cancelled) timer.callback();
  }
}

/** An agent log (the SDK's facade) that records every entry, for asserting tool failures and file audits. */
export class RecordingAgentLog {
  readonly entries: {
    readonly level: 'info' | 'warn' | 'error';
    readonly event: string;
    readonly fields: Readonly<Record<string, unknown>>;
  }[] = [];
  info(event: string, fields: Readonly<Record<string, unknown>>): void {
    this.entries.push({ level: 'info', event, fields });
  }
  warn(event: string, fields: Readonly<Record<string, unknown>>): void {
    this.entries.push({ level: 'warn', event, fields });
  }
  error(event: string, fields: Readonly<Record<string, unknown>> & { readonly error: unknown }): void {
    this.entries.push({ level: 'error', event, fields });
  }
}

/**
 * CliContext's input, interrupt and path check for a command that is not --interactive: reading input, or checking a
 * session's command word against the file system, fails the test.
 */
export const NOT_INTERACTIVE = {
  input: {
    lines: {
      [Symbol.asyncIterator]: (): AsyncIterator<string> => {
        throw new Error('input read by a command that is not --interactive');
      },
    },
    isTerminal: false,
  },
  // Never resolves: no Ctrl-C arrives.
  interrupt: () => new Promise<void>(() => undefined),
  terminal: { stdout: false, stderr: false },
  pathExists: (): Promise<boolean> =>
    Promise.reject(new Error("a session's command word checked by a command that is not --interactive")),
} as const;

/**
 * A CLI context's launchd for a test that installs no service (docs/plans/archive/persistent-macos.md R7): no plist is ever
 * there, so every command finds none installed, and any use of the machine is a defect.
 */
const NO_SERVICE: ServiceHost = {
  domain: 'system',
  plistDir: '/nonexistent-launch-daemons',
  user: () => {
    throw new Error('the service’s user read by a command that is not --install-service');
  },
  run: (command) => Promise.reject(new Error(`${command} run by a command with no service installed`)),
  runOnTerminal: (command) => Promise.reject(new Error(`${command} run by a command with no service installed`)),
  restartSignal: () => {
    throw new Error('SIGUSR2 listened to by a server launchd did not start');
  },
};

/**
 * A CLI context's portal opener for a command that is not --portal (docs/plans/archive/portal.md R1), any use a defect;
 * and no service installed.
 */
export const NO_PORTAL = {
  service: NO_SERVICE,
  portal: {
    writeFile: (): Promise<void> =>
      Promise.reject(new Error('the portal file written by a command that is not --portal')),
    open: (): never => {
      throw new Error('a browser opened by a command that is not --portal');
    },
  },
} as const;

/**
 * A scheduler that admits every request and whose holders do nothing (docs/plans/archive/resource-scheduler.md R6), for a test
 * whose subject is not the admission: what a server takes as its `scheduler`, and the start time its holders keep.
 */
export const ADMIT_ALL = {
  admit: (): Promise<Admission> =>
    Promise.resolve({
      ok: true,
      holder: {
        setProcess: () => undefined,
        resize: () => Promise.reject(new Error('ADMIT_ALL resizes nothing')),
        inUse: () => undefined,
        touch: () => undefined,
        stopping: () => undefined,
        release: () => undefined,
      },
    }),
  startedAtOf: (): Promise<string> => Promise.resolve('Wed Nov 25 17:06:02 2026'),
} as const;

/**
 * A scheduler that fits every launch's question and holds nothing (docs/plans/archive/resource-scheduler.md R9), for a test
 * whose subject is not the launch's question: what the supervisor takes as its `resources`.
 */
/** A supervisor's jobs with none to remove at a reset (resource-scheduler R30). */
export const NO_JOBS_TO_RESET = {
  reset: (): Promise<{ readonly ok: true; readonly removed: readonly [] }> =>
    Promise.resolve({ ok: true, removed: [] }),
} as const;

/** The channels' run models as the supervisor removes them (model-training-team R33): each removal recorded, `*` for all. */
export class RecordingRunModels {
  readonly removed: string[] = [];
  /** What `served` answers, by run model name, for any caller this filter admits; none by default. */
  readonly serving = new Map<string, ReturnType<RunModelService['served']>>();
  admits: (caller: RunModelCaller) => boolean = () => true;
  /** Each `served` question, as `<channel> <member> <model>`. */
  readonly asked: string[] = [];

  served(caller: RunModelCaller, model: string): ReturnType<RunModelService['served']> {
    this.asked.push(`${caller.channel} ${String(caller.member)} ${model}`);
    return this.admits(caller) ? this.serving.get(model) : undefined;
  }

  /** Runs at each removal, before it is answered: what a test reads of the supervisor at that moment. */
  onRemove: (channel: string) => void = () => undefined;

  removeChannel(channel: string): Promise<void> {
    this.onRemove(channel);
    this.removed.push(channel);
    return Promise.resolve();
  }

  removeAll(): Promise<void> {
    this.removed.push('*');
    return Promise.resolve();
  }
}

export const FITS_EVERY_LAUNCH = {
  check: (): Promise<{ readonly ok: true }> => Promise.resolve({ ok: true }),
  holding: (): boolean => false,
  heldGiB: (): number => 0,
  // R2's figure for every launch: more than any test's rung, so a rung's fitsNow is never the free memory's.
  free: (): Promise<{ readonly freeGiB: number }> => Promise.resolve({ freeGiB: 1024 }),
} as const;
