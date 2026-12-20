// A `host` environment's server (docs/plans/archive/nonneural-3d-modeler.md R7, B6): the daemon starts the environment's serve.py —
// the pack's pinned code in its venv, as a child of the daemon under Apple's App Sandbox (bundle.ts, verified before
// every start) — on the first call that needs it, and stops it at the daemon's stop and after 600,000 ms with no
// call. The server's own canaries exit `not sandboxed` if the sandbox does not hold, and the daemon refuses a server
// whose `/health` does not report `sandboxed: true`. A call is one `POST /call` over the socket, with the key,
// bounded by the command's timeoutMs; the call folder's copy-in and write-back live with the plugin runner (R4).

import { execFile, spawn } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { mkdir, open, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';

import type { Logger } from '../log.js';
import { present } from '../../shared/assert-present.js';
import type { SetTimer } from '../modules/host.js';
import type { HeldRung, HostHoldings } from '../modules/ladder.js';
import { stepLine, type StepLine, type StepProgress } from '../modules/tool-progress.js';
import { WATCH_PID_LINE, type LaunchedProcess, type ProcessLauncher } from '../process/index.js';
import type { Admission, AdmitRequest, HolderHandle } from '../resources/scheduler.js';
import { sandboxSocketPath, verifyBundle } from './bundle.js';

/**
 * The work folder of a pack's `host` environment: `<ASHA_HOME>/python-work/<pack>/<env>/` (R7; the sandbox's
 * read-write exception, the key file, TMPDIR and the call folders). The pack is in the path because two packs may
 * declare one environment id: sharing a folder, each pack's server would read and write the other's calls.
 */
export function pythonWorkDir(ashaHome: string, pack: string, env: string): string {
  return join(ashaHome, 'python-work', pack, env);
}

/** The server's idle stop after this many ms with no call (R7). */
export const IDLE_STOP_MS = 600_000;
/** The start's bound: the daemon waits at most this for `/health` to answer with the key and `sandboxed: true` (R7). */
export const START_TIMEOUT_MS = 60_000;
/** The health poll's interval (B7). */
export const HEALTH_POLL_MS = 500;
/** A stop's SIGTERM grace before SIGKILL (B7). */
export const STOP_GRACE_MS = 5_000;
/** At most this many starts of one environment in the window (R7: the fourth restart is refused). */
export const MAX_STARTS = 3;
/** The window the starts are counted in (R7). */
export const START_WINDOW_MS = 600_000;

/**
 * A start or call refused, with the detail the log keeps. Its reason is always `module_unavailable`, the one the
 * plugin runner reports for every server failure — a bundle that does not verify included, never `prerequisite`,
 * which is not in the tools' closed failure set (docs/plans/archive/nonneural-3d-modeler.md R7 as amended 2026-10-27).
 */
export class PythonServerFailed extends Error {
  readonly reason = 'module_unavailable';
  constructor(detail: string) {
    super(detail);
    this.name = 'PythonServerFailed';
  }
}

/**
 * The scheduler refused (docs/plans/archive/resource-scheduler.md R6, R7): `of` is `start` when the server's start was refused,
 * nothing launched, and `rung` when a laddered call's rung was (R11), the call not posted. A failed start to every
 * reader that knows only PythonServerFailed, its message R7's detail whole, for R9's `insufficient_resources`.
 */
export class PythonServerRefused extends PythonServerFailed {
  readonly detail: string;
  readonly of: 'start' | 'rung';
  constructor(detail: string, of: 'start' | 'rung') {
    super(detail);
    this.name = 'PythonServerRefused';
    this.detail = detail;
    this.of = of;
  }
}

/** After SIGKILL, how long an eviction waits for the exit before it answers false (resource-scheduler R37). */
const EVICT_KILL_MS = 5_000;

/** One `host` environment, as the pack's installed manifest gives it to the server. */
export interface HostEnvironment {
  readonly pack: string;
  readonly env: string;
  /** The venv: `<models>/python-<12 hex of the lock's sha256>/`. */
  readonly venv: string;
  /** This home's bundle in the venv, `hostBundleOf`'s: `<venv>/Python-<key>.app/` (host-pack-auto-install R10). */
  readonly bundle: string;
  /**
   * The pack's serve.py, absolute; absent for an environment that runs jobs alone and starts no server (resource-
   * scheduler R14, its Answered 15), none of whose commands reaches a server.
   */
  readonly entry?: string;
  /** The bundle's identifier, `hostBundleOf`'s: per home and environment, so its sandbox container is its own. */
  readonly bundleId: string;
  /**
   * Its declared resident peak, GiB (nonneural-3d-modeler R11): what its server is admitted at (resource-scheduler R6).
   * Absent exactly when `entry` is: an environment that runs jobs alone holds nothing of its own (R14, Answered 17).
   */
  readonly memoryGiB?: number;
  /** One `--model` per catalogue entry the environment names (B6). */
  readonly models: readonly { readonly id: string; readonly folder: string }[];
  /**
   * The read-only paths of the engine tools its commands' `engineTool` arguments name (docs/plans/archive/model-builds.md R26),
   * `hostToolPaths`' list, which the install signed: the daemon's `pythonHostEnv` always gives it, and its entitlements
   * refuse an environment without it. Optional for the doubles of the servers' and jobs' own tests, which render their own.
   */
  readonly engineTools?: readonly string[];
}

/** The key file's bytes: 32 random bytes, hex (B7). */
function newKey(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Writes a new key into `keyPath` and returns it (B7; the code review's R5-SECURITY-001). The file sits in the work
 * folder, the sandbox's read-write exception, so whatever an earlier server left there is never read: a link would
 * make the unsandboxed daemon read, and send as the key, a file the sandbox denies the server, and a FIFO would hold
 * the start for good. The entry is removed (a link itself, not its target; a directory refuses, failing the start),
 * then the file is created exclusively — `wx` refuses any entry made in between, a link included — and its mode is
 * set through the descriptor, never by path.
 */
async function writeNewKeyFile(keyPath: string): Promise<string> {
  await rm(keyPath, { force: true });
  const key = newKey();
  const handle = await open(keyPath, 'wx', 0o600);
  try {
    await handle.chmod(0o600);
    await handle.writeFile(key, 'utf8');
  } finally {
    await handle.close();
  }
  return key;
}

/** One answer of the server's socket: the status and the parsed JSON body, or the raw text when it does not parse. */
export interface ServerAnswer {
  readonly status: number;
  readonly body: unknown;
}

/** How the daemon talks to the server's socket; the production client is {@link socketRequest}, tests inject. */
export type SocketRequest = (
  socketPath: string,
  method: 'GET' | 'POST',
  path: string,
  key: string,
  body: string | undefined,
  timeoutMs: number,
) => Promise<ServerAnswer>;

/** The server did not answer within the request's bound: no answer, or one whose body had not ended. */
export class SocketTimedOut extends Error {
  constructor(
    readonly method: string,
    readonly path: string,
    readonly timeoutMs: number,
  ) {
    super(`the server's answer to ${method} ${path} passed its bound of ${String(timeoutMs)} ms`);
    this.name = 'SocketTimedOut';
  }
}

/**
 * The production client, made on the daemon's timer (`socketRequest(setTimer)` is a {@link SocketRequest}; the name
 * is the one tests/unit/network-sites.test.ts lists the site under): one HTTP request over the Unix socket; a non-2xx
 * status is still an answer. The bound covers the whole exchange — the connection, the request and the answer to its
 * body's end — and is cancelled only once the exchange has settled; past it the request is destroyed and the call
 * rejects SocketTimedOut.
 */
export function socketRequest(setTimer: SetTimer): SocketRequest {
  return (socketPath, method, path, key, body, timeoutMs) =>
    new Promise<ServerAnswer>((resolve, reject) => {
      const fail = (error: Error): void => {
        cancel();
        reject(error);
      };
      const req = httpRequest(
        { socketPath, path, method, headers: { 'X-Asha-Key': key, 'content-type': 'application/json' } },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            cancel();
            const text = Buffer.concat(chunks).toString('utf8');
            try {
              resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) as unknown });
            } catch {
              resolve({ status: res.statusCode ?? 0, body: text });
            }
          });
          res.on('error', fail);
        },
      );
      req.on('error', fail);
      // Rejected first, then destroyed: whatever error the destroyed request emits after, the bound is what is reported.
      const cancel = setTimer(() => {
        reject(new SocketTimedOut(method, path, timeoutMs));
        req.destroy();
      }, timeoutMs);
      req.end(body);
    });
}

/** How long one `ps -o rss=` may run before it is killed and the sample given up (PRINCIPLES §9: every wait bounded). */
export const MEMORY_SAMPLE_TIMEOUT_MS = 5_000;

/**
 * The production memory sampler: `ps -o rss= -p <pid>`, the command injectable so the tests run their own. A sample is
 * best-effort — the call it follows has its answer — so every failure reads undefined, and each is logged at warn
 * (`python_server.memory_sample_failed`): a ps that could not start, one whose output is no number (the server gone),
 * and one still running at {@link MEMORY_SAMPLE_TIMEOUT_MS}, which is killed.
 */
export function psMemorySampler(props: {
  readonly logger: Logger;
  readonly setTimer: SetTimer;
  readonly command?: string;
}): (pid: number) => Promise<number | undefined> {
  const command = props.command ?? 'ps';
  return (pid) =>
    new Promise((resolve) => {
      // Each failure is logged with its literal event and fields (no spread), so the log-privacy guard reads every key.
      const child = spawn(command, ['-o', 'rss=', '-p', String(pid)], { stdio: ['ignore', 'pipe', 'pipe'] });
      if (child.pid === undefined) {
        // It did not start, and its 'error' comes on the next tick; with no descriptors left (EMFILE) it has no pipes
        // to read either (the same case as ExecCommandRunner's streamCommand, process/index.ts).
        child.once('error', (error) => {
          props.logger.warn('python_server.memory_sample_failed', { pid, command, error });
          resolve(undefined);
        });
        return;
      }
      const state = { settled: false };
      const settle = (then: () => void): void => {
        if (state.settled) return;
        state.settled = true;
        cancel();
        then();
      };
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
      child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
      child.on('error', (error) => {
        settle(() => {
          props.logger.warn('python_server.memory_sample_failed', { pid, command, error });
          resolve(undefined);
        });
      });
      child.on('close', (code, signal) => {
        settle(() => {
          const text = Buffer.concat(stdout).toString('utf8').trim();
          const kb = Number.parseInt(text, 10);
          if (Number.isFinite(kb)) resolve(kb);
          else {
            props.logger.warn('python_server.memory_sample_failed', {
              pid,
              command,
              code,
              signal,
              stdout: text,
              stderr: Buffer.concat(stderr).toString('utf8').trim(),
            });
            resolve(undefined);
          }
        });
      });
      const cancel = props.setTimer(() => {
        settle(() => {
          child.kill('SIGKILL');
          props.logger.warn('python_server.memory_sample_failed', {
            pid,
            command,
            timeoutMs: MEMORY_SAMPLE_TIMEOUT_MS,
          });
          resolve(undefined);
        });
      }, MEMORY_SAMPLE_TIMEOUT_MS);
    });
}

/** What one call returned: the server's `{exit_code, stdout, stderr}` (R4). */
export interface HostCallResult {
  readonly exit_code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface PythonServerProps {
  /**
   * A launcher that inherits nothing of the daemon's environment (`new SpawnProcessLauncher({ inheritEnv: false })`,
   * given by the composition root), so the server's environment is exactly the three variables its launch names (R7).
   */
  readonly launcher: ProcessLauncher;
  readonly logger: Logger;
  readonly ashaHome: string;
  /** The user's home folder: where the sandbox containers live (`~/Library/Containers/<bundle id>/Data`, B7). */
  readonly userHome: string;
  readonly now: () => number;
  /** Schedules the health poll, the stops and the idle check; the tests' clock drives it. */
  readonly setTimer: SetTimer;
  readonly request?: SocketRequest;
  /** The running server's memory at each call's end (R7: `ps -o rss=`); the tests inject, production runs ps. */
  readonly sampleMemory?: (pid: number) => Promise<number | undefined>;
  /** The environment's entitlements, re-rendered before every start (R7); the daemon composes the paths. */
  readonly renderEntitlements: (env: HostEnvironment) => Promise<string>;
  /** The bundle's verification (R7); the tests inject, production runs the real codesign. */
  readonly verify?: (bundle: string, entitlements: string) => Promise<void>;
  /** Every start is admitted first (docs/plans/archive/resource-scheduler.md R6). */
  readonly scheduler: { admit(request: AdmitRequest): Promise<Admission> };
  /** A pid's start time (`ps -o lstart=`), for its holder (R6, R37): `psIdentity` in production. */
  readonly startedAtOf: (pid: number) => Promise<string>;
}

/** One running server: its process, the command's pid, key, socket path, its last call, and its calls in flight. */
interface Running {
  readonly process: LaunchedProcess;
  pid: number | undefined;
  readonly key: string;
  readonly socketPath: string;
  lastUsed: number;
  /** Calls posted and not yet settled: no idle stop while it is above 0 (docs/plans/archive/text-to-image.md R6). */
  inFlight: number;
  /**
   * The calls posted and not yet settled, each with its tag — its call folder's name, the last segment of the `dir` it
   * posted — and where its step lines go, if anywhere (docs/plans/archive/image-generation.md R25). A step line names its call
   * by that tag and goes to that call alone: a call that timed out may still be sampling in the server, and its lines
   * are no later call's.
   */
  readonly calls: { readonly tag: string; readonly onStep: ((progress: StepProgress) => void) | undefined }[];
  /** Cancels the server's one live idle check: re-arming cancels the last, and every stop or drop cancels it (R2-RELIABILITY-001). */
  cancelIdle: () => void;
  /**
   * The calls it has answered whose rung is not yet recorded (docs/plans/archive/film-crew.md R33): {@link PythonServer.completed}
   * records a rung only against one, so a call refused before it was ever posted here records nothing.
   */
  answered: number;
  /** True once the daemon has asked it to stop (terminate): its exit is then no failure (R4-RELIABILITY-001). */
  stopAsked: boolean;
  /** How it ended, once its `exited` has settled: `exited (code …, signal …)`, or the rejection's message. */
  ended: string | undefined;
  /** Its admission (resource-scheduler R6): in use while starting or called, released once its exit is seen (R37). */
  readonly holder: HolderHandle;
}

/** A cancel with nothing to cancel: a Running's idle check before it is armed and once it has fired. */
const NO_TIMER = (): void => undefined;

/** The failure of a start or call refused because the daemon's stop has begun (R2-RELIABILITY-002). */
function stoppingFailure(id: string): PythonServerFailed {
  return new PythonServerFailed(`the server of ${id} is stopping`);
}

/**
 * The `host` executor's servers, one per environment (R7, B6). `ensureStarted` verifies the bundle, writes the key
 * file 0600, launches sandboxed with exactly the three variables and waits for a sandboxed `/health`; `call` posts
 * one `/call`; `stopIdle` and `stopAll` stop servers, SIGTERM then SIGKILL after 5,000 ms.
 */
export class PythonServer implements HostHoldings {
  private readonly running = new Map<string, Running>();
  /**
   * What each server still holds of the last call it completed (docs/plans/archive/film-crew.md R33), by its id, with the
   * server that holds it: kept while that server's process lives, and dropped at its exit — its own, never the exit of
   * an older server of the same id that a stop left to die while a new one started.
   */
  private readonly lastRung = new Map<string, { readonly held: HeldRung; readonly server: Running }>();
  /**
   * Each environment's start in progress: a second call while one is starting awaits the first's, so one environment
   * never launches two servers or races its key file (R1-RELIABILITY-002). A start that settles is removed, so a failed
   * one is retried by the next call.
   */
  private readonly startsInProgress = new Map<string, Promise<Running>>();
  /** Each environment's start times, kept across stops: the restart cap is per environment, not per process (R7). */
  private readonly starts = new Map<string, number[]>();
  /** The environments evicted since their last start: the next start is not counted toward MAX_STARTS (R8). */
  private readonly evicted = new Set<string>();
  /** The exits of the servers being stopped, each settled once its process has exited: what stopAll waits for. */
  private readonly exiting = new Set<Promise<void>>();
  private readonly request: SocketRequest;
  private readonly sampleMemory: (pid: number) => Promise<number | undefined>;
  private stopping = false;

  constructor(private readonly props: PythonServerProps) {
    this.request = props.request ?? socketRequest(props.setTimer);
    this.sampleMemory = props.sampleMemory ?? psMemorySampler({ logger: props.logger, setTimer: props.setTimer });
  }

  private static keyOf(env: HostEnvironment): string {
    return `${env.pack}/${env.env}`;
  }

  /**
   * The server of `env`, started if not running (R7): the bundle verified against the re-rendered entitlements, the
   * key file written 0600 into the work folder, the launch exactly as B7 gives it, the start bounded by 60,000 ms —
   * and at most 3 starts in 10 minutes, the fourth refused. One start at a time per environment: a call while it is in
   * progress gets the same server, or the same failure. Once stopAll has begun, nothing is started or handed out.
   */
  async ensureStarted(env: HostEnvironment): Promise<Running> {
    const id = PythonServer.keyOf(env);
    if (env.entry === undefined)
      throw new Error(`environment ${id} runs jobs alone: it has no server to start (resource-scheduler R14)`);
    this.assertNotStopping(id);
    // Before the running map: a starting server is in it before its /health has answered.
    const inProgress = this.startsInProgress.get(id);
    if (inProgress !== undefined) return inProgress;
    const found = this.running.get(id);
    if (found !== undefined) return found;
    const start = this.start(env, id);
    this.startsInProgress.set(id, start);
    try {
      return await start;
    } finally {
      this.startsInProgress.delete(id);
    }
  }

  /**
   * One start of `env`'s server, as {@link ensureStarted} gives it; called only from there, one at a time per id. The
   * stop is checked again after each wait before the launch, the last check and the launch in one synchronous step, so
   * a start that stopAll overtook launches nothing (R2-RELIABILITY-002).
   */
  private async start(env: HostEnvironment, id: string): Promise<Running> {
    // The restart cap (R7): the fourth start of one environment in 10 minutes is refused.
    const startedAt = (this.starts.get(id) ?? []).filter((t) => this.props.now() - t <= START_WINDOW_MS);
    if (startedAt.length >= MAX_STARTS)
      throw new PythonServerFailed(
        `the server of ${id} was started ${String(startedAt.length)} times in ${String(START_WINDOW_MS / 1000)} s: the fourth start is refused`,
      );
    const work = pythonWorkDir(this.props.ashaHome, env.pack, env.env);
    await mkdir(work, { recursive: true, mode: 0o700 });
    this.assertNotStopping(id);
    // The bundle verified before every start (R7): the signature, and the entitlements equal the re-rendered ones.
    try {
      await (this.props.verify ?? ((bundle, entitlements) => verifyBundle({ run: codesignRun }, bundle, entitlements)))(
        env.bundle,
        await this.props.renderEntitlements(env),
      );
    } catch (error) {
      throw new PythonServerFailed(
        `the bundle of environment ${env.env} of pack ${env.pack} does not verify: ${(error as Error).message}`,
      );
    }
    this.assertNotStopping(id);
    const keyPath = join(work, 'server.key');
    // A new key before every start, the file being what the server reads; the daemon keeps its own copy.
    const key = await writeNewKeyFile(keyPath);
    this.assertNotStopping(id);
    // Admitted after the last wait before the launch (resource-scheduler R6), at its declared peak; the stop checked
    // again after the admission, which may wait for the decisions ahead of it.
    const admitted = await this.props.scheduler.admit({
      kind: 'environment',
      name: id,
      needGiB: present(env.memoryGiB, `environment ${id}'s memoryGiB (the parser requires it beside a server)`),
    });
    if (!admitted.ok) throw new PythonServerRefused(admitted.detail, 'start');
    const holder = admitted.holder;
    if (this.stopping) {
      holder.release();
      throw stoppingFailure(id);
    }
    const socketPath = sandboxSocketPath(env.bundleId, this.props.userHome);
    const process = this.launchHeld(holder, () =>
      this.props.launcher.launch(join(env.bundle, 'Python'), launchArgsOf(env, keyPath), {
        cwd: work,
        env: {
          PATH: `${join(env.venv, 'bin')}:/usr/bin:/bin`,
          TMPDIR: work,
          PYTHONNOUSERSITE: '1',
        },
        logFile: null,
        dieWithParent: true,
        onLine: (line) => {
          // The watch's first line names the command's pid (idle-shutdown R5): what `ps -o rss=` samples.
          const watched = WATCH_PID_LINE.exec(line);
          if (watched !== null) {
            const running = this.running.get(id);
            if (running !== undefined) {
              running.pid = Number(watched[1]);
              void this.holdProcess(running.holder, running.pid);
            }
          }
          this.props.logger.info('module.stderr', { module: env.pack, env: env.env, line });
          const step = stepLine(env.env, line);
          if (step !== undefined) this.creditStep(id, env, line, step);
        },
      }),
    );
    // A start after an eviction is asha's own making room, not a restart: not counted (R8).
    if (!this.evicted.delete(id)) startedAt.push(this.props.now());
    this.starts.set(id, startedAt);
    const running: Running = {
      process,
      pid: process.pid,
      key,
      socketPath,
      lastUsed: this.props.now(),
      inFlight: 0,
      calls: [],
      cancelIdle: NO_TIMER,
      answered: 0,
      stopAsked: false,
      ended: undefined,
      holder,
    };
    this.running.set(id, running);
    this.watchExit(id, running);
    this.scheduleIdleStop(id, running);
    await this.awaitHealth(env, running);
    // In use from its admission until it answers; then while a call is in flight (R6, R8).
    holder.inUse(running.inFlight > 0);
    return running;
  }

  /** The launch, its holder released when it throws: nothing was started, so nothing holds the memory (R6). */
  private launchHeld(holder: HolderHandle, launch: () => LaunchedProcess): LaunchedProcess {
    try {
      return launch();
    } catch (error) {
      holder.release();
      throw error;
    }
  }

  /** The holder's process, by its pid and start time (R3, R37); a start time that cannot be read is logged. */
  private async holdProcess(holder: HolderHandle, pid: number): Promise<void> {
    try {
      holder.setProcess(pid, await this.props.startedAtOf(pid));
    } catch (error) {
      this.props.logger.error('resources.read_failed', { command: `ps -o lstart= -p ${String(pid)}`, error });
    }
  }

  /**
   * Stops `id`'s server now, to make room (resource-scheduler R8): only one running, answered and with no call in
   * flight. SIGTERM, SIGKILL 5,000 ms later, then at most 5,000 ms more (R37); true once its exit is seen, false for any
   * other server and for one whose exit is not seen by then. The next start of it is not counted toward MAX_STARTS.
   */
  async stopIdleNow(id: string): Promise<boolean> {
    const running = this.running.get(id);
    if (running === undefined || running.inFlight > 0 || this.startsInProgress.has(id)) return false;
    this.evicted.add(id);
    this.running.delete(id);
    const exit = this.terminate(id, running);
    const cancel = { timer: NO_TIMER };
    const ended = await Promise.race([
      exit.then(() => true),
      new Promise<boolean>((resolve) => {
        cancel.timer = this.props.setTimer(() => {
          resolve(false);
        }, STOP_GRACE_MS + EVICT_KILL_MS);
      }),
    ]);
    cancel.timer();
    await this.removeSocket(id, running.socketPath);
    return ended;
  }

  /**
   * Watches a launched server's exit from its launch (R4-RELIABILITY-001), both ways, so its rejection — a watch that
   * could not be spawned (EMFILE), a handle that failed — is never unhandled. Once `exited` settles the server is
   * dropped, if it is still the running one of its id, its idle check cancelled, so the next call starts a new one; and
   * an end the daemon did not ask for is logged: an exit `module.server_exited` (warn), a rejection
   * `module.server_failed` (error). An end that a stop asked for is the stop's to report (terminate). A start awaiting
   * its /health fails at this end ({@link awaitHealth}).
   */
  private watchExit(id: string, running: Running): void {
    const drop = (): void => {
      // Its memory is given back only once its exit is seen (resource-scheduler R37).
      running.holder.release();
      // Its memory is gone with its process, however it left the map (film-crew R33).
      if (this.lastRung.get(id)?.server === running) this.lastRung.delete(id);
      if (this.running.get(id) !== running) return;
      running.cancelIdle();
      running.cancelIdle = NO_TIMER;
      this.running.delete(id);
    };
    running.process.exited.then(
      (exit) => {
        running.ended = `exited (code ${String(exit.code)}, signal ${String(exit.signal)})`;
        drop();
        if (!running.stopAsked)
          this.props.logger.warn('module.server_exited', {
            server: id,
            pid: running.pid,
            code: exit.code,
            signal: exit.signal,
          });
      },
      (error: unknown) => {
        running.ended = (error as Error).message;
        drop();
        if (!running.stopAsked)
          this.props.logger.error('module.server_failed', { server: id, pid: running.pid, error });
      },
    );
  }

  /**
   * The idle stop (R7): a server with no call for 600,000 ms is stopped; a call re-arms the check. A server with a call
   * in flight is never stopped — the check re-arms instead — so a call longer than the idle bound (the image_generation
   * pack's `edit`, ~1,079 s) is not cut off mid-way (docs/plans/archive/text-to-image.md R6). One check is live per server:
   * arming one cancels the last, and a server no longer running (stopped, dropped, or past stopAll) arms none, so the
   * check always fires IDLE_STOP_MS after the server's last use (R2-RELIABILITY-001).
   */
  private scheduleIdleStop(id: string, running: Running): void {
    running.cancelIdle();
    running.cancelIdle = NO_TIMER;
    if (this.running.get(id) !== running) return;
    running.cancelIdle = this.props.setTimer(() => {
      running.cancelIdle = NO_TIMER;
      if (running.inFlight > 0) {
        this.scheduleIdleStop(id, running);
        return;
      }
      void this.stopOne(id, running);
      this.props.logger.info('module.server_idle_stopped', { server: id });
    }, IDLE_STOP_MS);
  }

  /**
   * Waits for a sandboxed `/health`, polling every 500 ms within 60,000 ms; past it, kills the server and fails, naming
   * the last poll's failure. A poll may fail only as a server not yet listening does — no socket file yet (ENOENT),
   * nobody accepting on it (ECONNREFUSED), or no answer within the poll's own bound (SocketTimedOut) — and then the poll
   * goes on; any other failure stops the server and is thrown as it is. A server stopped while it starts (by stopAll)
   * fails the start at the poll's next answer, whatever it is (R2-RELIABILITY-002); one that ends unasked fails it at
   * its end, naming how it ended (R4-RELIABILITY-001).
   */
  private async awaitHealth(env: HostEnvironment, running: Running): Promise<void> {
    const id = PythonServer.keyOf(env);
    const started = this.props.now();
    for (;;) {
      let answer: ServerAnswer;
      try {
        answer = await this.request(running.socketPath, 'GET', '/health', running.key, undefined, HEALTH_POLL_MS);
      } catch (error) {
        this.assertStillStarting(id, running);
        if (!isNotListeningYet(error)) {
          await this.stopOne(id, running);
          throw error;
        }
        if (this.props.now() - started > START_TIMEOUT_MS) {
          await this.stopOne(id, running);
          throw new PythonServerFailed(
            `the server of ${id} did not answer a sandboxed /health within ${String(START_TIMEOUT_MS)} ms; its last poll failed: ${error.message}`,
          );
        }
        await this.pollWait(running);
        this.assertStillStarting(id, running);
        continue;
      }
      this.assertStillStarting(id, running);
      const body = answer.body as { ok?: boolean; sandboxed?: boolean } | string | null;
      if (typeof body === 'object' && body !== null && body.ok === true && body.sandboxed === true) return;
      await this.stopOne(id, running);
      throw new PythonServerFailed(`the server of ${id} reported ${JSON.stringify(answer.body)}: not_sandboxed`);
    }
  }

  /** Throws the stopping failure once stopAll has begun: a method, as the stop may begin across each await. */
  private assertNotStopping(id: string): void {
    if (this.stopping) throw stoppingFailure(id);
  }

  /**
   * The wait between two polls: {@link HEALTH_POLL_MS}, or until the server's `exited` settles, whichever is first —
   * the wait's timer cancelled either way, so a server that ends while it starts fails the start at its end, not at
   * the bound (R4-RELIABILITY-001). Never rejects: the exit's own handler ({@link watchExit}) has run first.
   */
  private async pollWait(running: Running): Promise<void> {
    const timer = { cancel: NO_TIMER };
    await Promise.race([
      new Promise<void>((resolve) => {
        timer.cancel = this.props.setTimer(resolve, HEALTH_POLL_MS);
      }),
      running.process.exited.then(NO_TIMER, NO_TIMER),
    ]);
    timer.cancel();
  }

  /**
   * A start whose server is no longer the running one fails: one that ended unasked, naming how; one stopped while it
   * awaited its /health (by stopAll), its server already being stopped.
   */
  private assertStillStarting(id: string, running: Running): void {
    if (this.running.get(id) === running) return;
    if (running.ended !== undefined && !running.stopAsked)
      throw new PythonServerFailed(
        `the server of ${id} ended before it answered a sandboxed /health: ${running.ended}`,
      );
    throw new PythonServerFailed(`the server of ${id} was stopped while starting`);
  }

  /**
   * A step line goes to the call in flight its tag names (R25), and to no other. One that names no call, or a call no
   * longer in flight — one that timed out and is still sampling in the server — goes nowhere: it is logged as
   * `module.step_unmatched` (a warning: the server's progress no call can show) and dropped.
   */
  private creditStep(id: string, env: HostEnvironment, line: string, step: StepLine): void {
    const call = step.call === undefined ? undefined : this.running.get(id)?.calls.find((c) => c.tag === step.call);
    if (call === undefined) {
      this.props.logger.warn('module.step_unmatched', {
        module: env.pack,
        env: env.env,
        call: step.call ?? null,
        line,
      });
      return;
    }
    call.onStep?.({ step: step.step, total: step.total });
  }

  /**
   * One call (R7, B6): `POST /call {command, args, dir}` with the key, bounded by the command's timeoutMs; an argument's
   * value is a string, or — for a `paths` argument (docs/plans/archive/film-crew.md R24b) — a list of them. A server that
   * exits mid-call is dropped by its exit's own handler ({@link watchExit}), so the next call starts a new one. Each
   * step line the server prints naming this call — by `dir`'s last segment, its call folder's name, which each call has
   * its own of — goes to `onStep` while the call is in flight (docs/plans/archive/image-generation.md R25); none once it has
   * settled. A laddered call's `rungPeakGiB` is admitted before it is posted, by raising the environment's holder to it
   * (resource-scheduler R11): a refusal is PythonServerRefused with R7's detail, the call not posted. The rung is held
   * while the call is in flight; once its server has answered, the holder keeps it as the rung last completed (R6),
   * and one never answered leaves it.
   */
  async call(
    env: HostEnvironment,
    command: string,
    args: Readonly<Record<string, string | readonly string[]>>,
    dir: string,
    timeoutMs: number,
    onStep?: (progress: StepProgress) => void,
    rungPeakGiB?: number,
  ): Promise<HostCallResult> {
    const id = PythonServer.keyOf(env);
    const running = await this.ensureStarted(env);
    running.lastUsed = this.props.now();
    running.inFlight += 1;
    running.holder.inUse(true);
    const inFlight = { tag: basename(dir), onStep };
    running.calls.push(inFlight);
    let answer: ServerAnswer;
    let rungDone: ((completed: boolean) => void) | undefined;
    let answered = false;
    try {
      if (rungPeakGiB !== undefined) {
        const resized = await running.holder.resize(rungPeakGiB);
        if (!resized.ok) throw new PythonServerRefused(resized.detail, 'rung');
        rungDone = resized.done;
      }
      answer = await this.request(
        running.socketPath,
        'POST',
        '/call',
        running.key,
        JSON.stringify({ command, args, dir }),
        timeoutMs,
      );
      // It answered: whatever the answer says, the command ran here, and its rung is this server's (R33).
      running.answered += 1;
      answered = true;
    } catch (error) {
      if (error instanceof PythonServerRefused) throw error;
      throw new PythonServerFailed(`the call to ${id} failed: ${(error as Error).message}`);
    } finally {
      // Settled either way: the idle bound counts from now, and the check is re-armed for it — unless the server was
      // stopped or dropped meanwhile, when nothing is armed. The rung is held no longer for this call; one its server
      // answered stays held as the rung it last completed (R6).
      rungDone?.(answered);
      running.inFlight -= 1;
      if (running.inFlight === 0) running.holder.inUse(false);
      running.calls.splice(running.calls.indexOf(inFlight), 1);
      running.lastUsed = this.props.now();
      this.scheduleIdleStop(id, running);
    }
    if (running.pid !== undefined) {
      const rss = await this.sampleMemory(running.pid);
      if (rss !== undefined)
        this.props.logger.info('python_server.memory', {
          module: env.pack,
          env: env.env,
          pid: running.pid,
          rssKb: rss,
        });
    }
    const body = answer.body as Partial<HostCallResult> | string | null;
    if (
      typeof body === 'object' &&
      body !== null &&
      typeof body.exit_code === 'number' &&
      typeof body.stdout === 'string' &&
      typeof body.stderr === 'string'
    )
      return { exit_code: body.exit_code, stdout: body.stdout, stderr: body.stderr };
    throw new PythonServerFailed(
      `the answer of ${id} to /call does not read as a result: ${JSON.stringify(answer.body)}`,
    );
  }

  /**
   * Records what `held.env`'s server holds after a call of it returned (docs/plans/archive/film-crew.md R33): the rung the call
   * named. Only for a call this environment's running server answered: one refused before it was posted — a path
   * refused, a read set too large, a copy that failed — never loaded its rung, and one that could start no server
   * leaves nothing recorded, since no exit would ever clear it.
   */
  completed(held: HeldRung): void {
    const server = this.running.get(held.env);
    if (server === undefined || server.answered === 0) return;
    server.answered -= 1;
    // Deleted first, so a server's record takes the place its first record had among the others'.
    const first = this.lastRung.get(held.env);
    if (first?.server !== server) this.lastRung.delete(held.env);
    this.lastRung.set(held.env, { held, server });
  }

  /** Every living server's last rung (R33), in the order each server's first was recorded. */
  held(): readonly HeldRung[] {
    return [...this.lastRung.values()].map((r) => r.held);
  }

  /** Stops one server: dropped from the map, terminated (B7), the socket file removed. */
  private async stopOne(id: string, running: Running): Promise<void> {
    this.running.delete(id);
    void this.terminate(id, running);
    await this.removeSocket(id, running.socketPath);
  }

  /**
   * Terminates a server dropped from the map: marked asked to stop, so its exit is no failure ({@link watchExit}), its
   * idle check cancelled, SIGTERM, then SIGKILL after 5,000 ms unless it has exited first, the SIGKILL's timer
   * cancelled at the exit (R2-RELIABILITY-001). Resolves at the exit, kept in
   * {@link exiting} until then; an exit that rejects (a handle that failed, launcher.ts' LaunchedProcess) is logged
   * `module.server_exit_failed`, and the stop goes on.
   */
  private terminate(id: string, running: Running): Promise<void> {
    running.stopAsked = true;
    // Asked to stop: never evicted again, and counted until its exit is seen (R37).
    running.holder.stopping();
    running.cancelIdle();
    running.cancelIdle = NO_TIMER;
    running.process.kill('SIGTERM');
    const cancelKill = this.props.setTimer(() => {
      running.process.kill('SIGKILL');
    }, STOP_GRACE_MS);
    const exit: Promise<void> = running.process.exited
      .then(
        () => undefined,
        (error: unknown) => {
          this.props.logger.warn('module.server_exit_failed', { server: id, error });
        },
      )
      .then(() => {
        cancelKill();
        this.exiting.delete(exit);
      });
    this.exiting.add(exit);
    return exit;
  }

  /** Removes a stopped server's socket file; a removal that fails is logged `module.socket_remove_failed`, and the stop goes on. */
  private async removeSocket(id: string, socketPath: string): Promise<void> {
    try {
      await rm(socketPath, { force: true });
    } catch (error) {
      this.props.logger.warn('module.socket_remove_failed', { server: id, path: socketPath, error });
    }
  }

  /** Stops every server idle past 600,000 ms (R7); returns the stopped servers' ids. */
  stopIdle(now: number): string[] {
    const stopped: string[] = [];
    for (const [id, running] of this.running) {
      if (running.inFlight > 0 || now - running.lastUsed <= IDLE_STOP_MS) continue;
      void this.stopOne(id, running);
      stopped.push(id);
    }
    return stopped;
  }

  /**
   * Stops every server, at the daemon's stop (R7); nothing starts once this has begun. Resolves only once every start
   * in progress has settled — each fails, since one that launched is in the map and stopped here — and every server
   * stopped, here or before by an idle stop, has exited; then no timer this class armed is pending (R2-RELIABILITY-001,
   * -002).
   */
  async stopAll(): Promise<void> {
    this.stopping = true;
    const starts = [...this.startsInProgress.values()];
    const stopping = [...this.running.entries()].map(async ([id, running]) => {
      this.running.delete(id);
      await this.terminate(id, running);
      await this.removeSocket(id, running.socketPath);
    });
    await Promise.allSettled(starts);
    await Promise.all([...stopping, ...this.exiting]);
  }
}

/** The poll's failures of a server not yet listening: told apart by type and by `code`, never by message text. */
const NOT_LISTENING_CODES: ReadonlySet<unknown> = new Set(['ENOENT', 'ECONNREFUSED']);

function isNotListeningYet(error: unknown): error is Error {
  return (
    error instanceof SocketTimedOut ||
    (error instanceof Error && NOT_LISTENING_CODES.has((error as NodeJS.ErrnoException).code))
  );
}

/**
 * The launch's arguments (B7): `-I -B <entry> --key-file <work>/server.key`, one `--model id=folder` argv element per
 * catalogue entry. Exported so that the sandbox integration test starts the pack's real serve.py with exactly this argv.
 */
export function launchArgsOf(env: HostEnvironment, keyPath: string): readonly string[] {
  const entry = present(
    env.entry,
    `environment ${env.pack}/${env.env}'s serve entry (ensureStarted refuses one without)`,
  );
  return ['-I', '-B', entry, '--key-file', keyPath, ...env.models.map((m) => `--model ${m.id}=${m.folder}`)];
}

/** The bundle verification's codesign calls, bounded, as `SignRunner` reads them. */
export function codesignRun(
  command: string,
  args: readonly string[],
  options: { timeoutMs: number },
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(command, [...args], { timeout: options.timeoutMs }, (error, stdout, stderr) => {
      const message = (): string => {
        if (typeof stderr === 'string' && stderr !== '') return stderr;
        return error instanceof Error ? error.message : '';
      };
      resolve({
        code: error === null ? 0 : 1,
        stdout: typeof stdout === 'string' ? stdout : '',
        stderr: message(),
      });
    });
  });
}
