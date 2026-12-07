// The job runner (docs/plans/archive/resource-scheduler.md R16–R23, R26's stop, R28, R31): a job admitted, recorded,
// verified and launched as one process of its environment's bundle; its pid, progress, log and stderr's tail; its
// bound and its stops; its exit read and its output sealed; the watchdog (R21); a new attempt of an ended job (R27);
// the start's sweep of the records an earlier daemon left (R26). Its caller (step 6's route) has checked the grant and
// built the arguments.

import { createWriteStream, type WriteStream } from 'node:fs';
import { lstat, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

import type { Logger } from '../log.js';
import type { OrphanSweepProps } from '../model-server/index.js';
import { writePrivateFile } from '../private-file/index.js';
import { stepLine } from '../modules/tool-progress.js';
import { WATCH_PID_LINE, type LaunchedProcess, type ProcessExit, type ProcessLauncher } from '../process/index.js';
import { pythonWorkDir, type HostEnvironment } from '../python/server.js';
import { MODULE_ID_PATTERN, PYTHON_ENV_ID_PATTERN } from '../../shared/modules.js';
import type { CommandRunner } from '../process/index.js';
import { READ_TIMEOUT_MS, ReadFailed, STDERR_QUOTED, boundedRun } from '../resources/reader.js';
import type { Admission, AdmitRequest, BesideFree, HolderHandle, Refusal } from '../resources/scheduler.js';
import { emptyJobFolder, JobFolderRefused, removeJobFolder } from './folder.js';
import { allowedTransition, newJobId, type JobRecord, type JobState } from './record.js';
import { readResult, sealOutput } from './seal.js';
import type { JobFolders, JobStore } from './store.js';

/** A job still `starting` this long after its launch ends `failed` (R19). */
const START_PID_MS = 60_000;
/** After SIGTERM, SIGKILL this much later (R20). */
const KILL_AFTER_MS = 10_000;
/** After SIGKILL, an exit not seen this much later is logged `job.stop_failed` (R20). */
const STOP_SEEN_MS = 5_000;
/** The stderr kept in a failure (R22). */
const TAIL_BYTES = 8_192;
/** A job's log's bound (R23): 64 MiB. */
const LOG_BYTES = 67_108_864;
/** Progress is written at most this often (R23). */
const PROGRESS_EVERY_MS = 1_000;
/** A job's log file's mode (R23). */
const PRIVATE_FILE = 0o600;
/** The watchdog's interval (R21). */
const WATCHDOG_MS = 2_000;
/** Failed readings running that stop a job (R21). */
const UNREAD_STOPS = 3;
/** Foreign claims a low-memory stop names (R21). */
const FOREIGN_NAMED = 3;
/** Bytes in a GiB. */
const GIB = 1_073_741_824;
/** The disk an admission keeps free beyond the command's `diskGiB`: the model store's margin (R31, model-builds R15). */
const DISK_MARGIN_GIB = 8;
/** The free-space read's bound (R31). */
const STATFS_TIMEOUT_MS = 5_000;
/** A job's last attempt (R27). */
const MAX_ATTEMPTS = 8;
/** An orphan's SIGTERM grace, and the wait after SIGKILL, as the model server's orphans are stopped (R26). */
const ORPHAN_TERM_MS = 3_000;
const ORPHAN_KILL_MS = 1_000;
/** How often the sweep looks whether a signalled orphan has ended. */
const ORPHAN_POLL_MS = 100;

/** A process as `ps -o lstart=` and `ps -o args=` name it, for that one pid (R26, R27). */
export interface ProcessIdentity {
  readonly startedAt: string;
  readonly args: string;
}

/** What a job's start is given (R16): its grant and arguments already checked by its caller. */
export interface JobStart {
  readonly channel: string;
  readonly startedBy: { readonly recipe: string; readonly handle: string };
  readonly environment: HostEnvironment;
  /** The environment's `job.entry`, absolute. */
  readonly jobEntry: string;
  readonly command: string;
  readonly timeoutMs: number;
  readonly gpu: boolean;
  readonly peakGiB: number;
  readonly floorGiB: number;
  /** The command's `diskGiB` (R14): the disk its admission needs free, beside R31's 8 GiB margin. */
  readonly diskGiB: number;
  /** The command's `resumable` (R14, R27). */
  readonly resumable: boolean;
  /**
   * `args.json`'s text, made once the job's folders exist: the read set and each `job` argument's output copied into
   * `in/` (R15, R16), every path mapped into the job's folder (R17). What it throws ends the job `failed`, its reason
   * `the job could not start: <message>`. `signal` is aborted when a stop is asked meanwhile (R20): the read set's
   * unpack and each copy then stop where they are, and the job is ended by that stop once this has settled. What it
   * throws then other than `signal.reason` is still logged (`job.folder_refused` or `job.start_failed`).
   */
  readonly args: (folders: JobFolders, signal: AbortSignal) => Promise<string>;
  readonly argumentsSha256: string;
  /** The agent's arguments' canonical text, whose sha256 is `argumentsSha256`: kept for the collect (R29). */
  readonly argumentsJson: string;
}

export type JobStarted =
  | { readonly ok: true; readonly job: string; readonly state: 'starting' }
  | {
      readonly ok: false;
      readonly reason: 'insufficient_resources' | 'job_unwritable' | 'not_resumable' | 'stopping' | 'timeout';
      readonly detail: string;
    };

/**
 * The start route's own bound (R16, Answered 12), as the runner is given it: `signal` is aborted when the route has
 * answered `timeout`, its reason an Error whose message is that answer's detail; `named` is told the job's id once it is
 * made, for the route's `job.start_timeout` line.
 */
export interface StartBound {
  readonly signal: AbortSignal;
  readonly named: (job: string) => void;
}

export interface JobRunnerProps {
  /** A launcher that inherits nothing of the daemon's environment, as the host servers' (R17). */
  readonly launcher: ProcessLauncher;
  readonly store: JobStore;
  readonly scheduler: {
    admit(request: AdmitRequest): Promise<Admission>;
    /** R21's figure, for the watchdog. */
    freeBeside(): Promise<BesideFree | Refusal>;
  };
  /** The bundle's verification and the entitlements it is checked against, as before a server's start (R17). */
  readonly verify: (bundle: string, entitlements: string) => Promise<void>;
  readonly renderEntitlements: (env: HostEnvironment) => Promise<string>;
  /** The free bytes of the volume holding a path (R31): `volumeFreeBytes`, as the model store is given it. */
  readonly freeBytes: (path: string) => Promise<number>;
  /** The job's own pid's start time (`ps -o lstart=`), as the scheduler's readings give it (R17, R26). */
  readonly startedAtOf: (pid: number) => Promise<string>;
  /** A failure's stderr tail as a host call's output reaches an agent: redacted and mapped (R22). */
  readonly redactTail: (text: string) => string;
  /** That one pid's start time and arguments, or undefined when no process has it (R26, R27). */
  readonly identify: (pid: number) => Promise<ProcessIdentity | undefined>;
  /** What the start's sweep signals and watches an earlier daemon's job through (R26), as the model server's sweep. */
  readonly orphans: OrphanSweepProps;
  readonly logsDir: string;
  readonly daemonId: string;
  /** The wall clock, ms since the epoch, for the record's times. */
  readonly now: () => number;
  readonly logger: Logger;
  readonly newId?: () => string;
  /** The log's bound; LOG_BYTES unless a test sets its own, so it writes no 64 MiB. */
  readonly logBytes?: number;
  /** A sealed file's sha256; the sealing's own unless a test sets one it can hold (R35). */
  readonly digest?: (path: string) => Promise<string>;
  /** The model a model server holds one of job `id`'s files as, `job <id>/<path>`, or undefined (R30, R39). */
  readonly servedRunFile: (id: string) => string | undefined;
}

/** R24's public fields of a record, in the order the route answers them; nothing else of it leaves the daemon. */
export const PUBLIC_JOB_FIELDS = [
  'id',
  'module',
  'command',
  'state',
  'attempt',
  'progress',
  'startedAt',
  'endedAt',
  'result',
  'failure',
  'outputs',
  'discarded',
] as const;
export type PublicJob = Pick<JobRecord, (typeof PUBLIC_JOB_FIELDS)[number]>;

/** The record's public fields (R24). */
export function publicJob(record: JobRecord): PublicJob {
  return Object.fromEntries(PUBLIC_JOB_FIELDS.map((key) => [key, record[key]])) as unknown as PublicJob;
}

/** A discard's answer (R30): `job_unknown` for a job not of the channel, `invalid_arguments` for one not ended. */
export type JobDiscarded =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'job_unknown' | 'invalid_arguments'; readonly detail: string };

/** One job this daemon runs, while it has not ended. */
interface Live {
  record: JobRecord;
  readonly start: JobStart;
  readonly folders: JobFolders;
  readonly holder: HolderHandle;
  process: LaunchedProcess | undefined;
  exitSeen: boolean;
  /** The record's writes, in order. */
  writes: Promise<void>;
  /** True once a record write failed after the launch (R18): the state is then kept in memory only. */
  unwritable: boolean;
  timers: NodeJS.Timeout[];
  tail: Buffer;
  log: WriteStream | undefined;
  logBytes: number;
  logCut: boolean;
  lastProgressAt: number;
  /** The watchdog's reading is out (R21): a tick then is skipped. */
  checking: boolean;
  /** The watchdog's failed readings running (R21). */
  unread: number;
  /** Why the watchdog stopped it, for its `job.state` line (R21). */
  lowMemory: StateReason | undefined;
  /** Made when its exit is seen: the daemon's stop abandons the reading and sealing of its output (R26). */
  sealing: AbortController | undefined;
  /**
   * Set while its preparation runs (R16): a stop then aborts it, and the preparation, once stopped, ends the job, so
   * nothing it began is still writing when the job has ended (the rs4 review's R1-RELIABILITY-002).
   */
  preparing: AbortController | undefined;
  /** Settles when the job has ended. */
  readonly ended: Promise<void>;
  markEnded: () => void;
}

/** The fields a `job.state` line adds by the state (the build notes' Log events): the exit's and the reason. */
interface StateReason {
  readonly exitCode?: number | null;
  readonly signal?: string | null;
  readonly reason?: string;
  /** A stop for low memory's figures (R21; the build notes' Log events). */
  readonly accountingGiB?: number;
  readonly measuredGiB?: number;
  readonly floorGiB?: number;
  readonly foreign?: readonly { readonly name: string; readonly GiB: number }[];
}

const STOP_STATES = {
  timeout: 'timed_out',
  low_memory: 'stopped_low_memory',
  cancel: 'cancelled',
  daemon_stop: 'interrupted',
  record_unwritable: 'failed',
  log_unwritable: 'failed',
} as const satisfies Record<NonNullable<JobRecord['stopAsked']>, JobState>;

/** Runs this daemon's jobs. */
export class JobRunner {
  private readonly live = new Map<string, Live>();
  /** The ended jobs whose record could not be written, kept in memory until the daemon stops (R18). */
  private readonly unwritten = new Map<string, JobRecord>();
  /** The jobs a resume is under way for, from its first check until it has answered: one at a time per job (R27). */
  private readonly resuming = new Set<string>();
  /**
   * The jobs a reset is removing, from its check until it has answered: each refused a resume meanwhile, so none is
   * started again while its folder and record are removed (R30; the late short review's R1-RELIABILITY-001).
   */
  private readonly resetting = new Set<string>();
  /** Set as stopAll begins: from then a start still being admitted is refused, never launched (R26). */
  private stopping = false;
  /** The preparations under way of the starts already answered (R16, Answered 12): folders, copies, check, launch. */
  private readonly preparations = new Set<Promise<void>>();
  /** Who is told of each change of a job's record (docs/plans/archive/console-live-fields.md R4: the console's `app_job`). */
  private readonly watchers = new Set<(record: JobRecord) => void>();

  constructor(private readonly props: JobRunnerProps) {}

  /**
   * Tells `watcher` of every change of a job's record from now on, until the result is called (console-live-fields R4).
   * A watcher that throws is logged `job.watcher_failed` and told of the next change all the same; the job is not.
   */
  observe(watcher: (record: JobRecord) => void): () => void {
    this.watchers.add(watcher);
    return () => {
      this.watchers.delete(watcher);
    };
  }

  /**
   * The record as this daemon holds it: a job's that has not ended, or an ended job's whose record could not be
   * written (R18); undefined for any other, whose record is the one on disk.
   */
  recordOf(id: string): JobRecord | undefined {
    return this.live.get(id)?.record ?? this.unwritten.get(id);
  }

  /** Whether any job is `starting` or `running` (R28). */
  running(): boolean {
    return this.live.size > 0;
  }

  /**
   * Starts a job (R16, R17): admits it at its peak plus its floor and writes its record `starting`, and answers then
   * (Answered 12); its folders, `args.json` with its copies (R15), the bundle's check and the launch follow while it is
   * `starting`, a failure there ending it `failed`. `bound` is the start route's (R16).
   */
  async start(start: JobStart, bound?: StartBound): Promise<JobStarted> {
    const id = (this.props.newId ?? newJobId)();
    return this.begin(start, this.firstRecord(id, start), null, bound);
  }

  /**
   * A new attempt of job `id` (R27): allowed only when its record is this channel's and this command's, not discarded,
   * terminal and not `succeeded`, its command `resumable`, its arguments' sha256 the record's, its attempt below 8, and
   * no process holds its last attempt's pid and start time; otherwise `not_resumable` naming the condition. It is
   * admitted as any job is; its `work/` is kept, its `out/` emptied, and the copy a sealing left (a daemon's stop
   * during it, R26, or a sealing that failed, R35) removed, so the new attempt's sealing has its place. A record that
   * does not parse is thrown (R18).
   */
  async resume(start: JobStart, id: string, bound?: StartBound): Promise<JobStarted> {
    // Claimed before the first wait, so a second resume of the job (a retried request) is refused, never launched
    // beside the first (the short review's R1-DESIGN-001).
    if (this.resuming.has(id))
      return { ok: false, reason: 'not_resumable', detail: `job ${id} is being resumed already` };
    if (this.resetting.has(id))
      return { ok: false, reason: 'not_resumable', detail: `job ${id} is being removed by a reset` };
    this.resuming.add(id);
    try {
      const previous = this.recordOf(id) ?? (await this.props.store.read(start.channel, id));
      const refused = await this.unresumable(start, id, previous);
      if (refused !== undefined || previous === undefined)
        return { ok: false, reason: 'not_resumable', detail: refused ?? `job ${id} is unknown` };
      return await this.begin(
        start,
        { ...this.firstRecord(id, start), attempt: previous.attempt + 1 },
        previous.state,
        bound,
      );
    } finally {
      this.resuming.delete(id);
    }
  }

  /** Why job `id` cannot be resumed by `start` (R27), or undefined when it can. */
  private async unresumable(start: JobStart, id: string, previous: JobRecord | undefined): Promise<string | undefined> {
    const env = start.environment;
    if (previous?.channel !== start.channel) return `job ${id} is not a job of channel ${start.channel}`;
    if (previous.module !== env.pack || previous.command !== start.command)
      return `job ${id} is ${previous.module}/${previous.command}, not ${env.pack}/${start.command}`;
    if (previous.discarded) return `job ${id} is discarded`;
    if (previous.state === 'starting' || previous.state === 'running')
      return `job ${id} is ${previous.state}: only a job that has ended is resumed`;
    if (previous.state === 'succeeded') return `job ${id} is succeeded: only a job that did not succeed is resumed`;
    if (!start.resumable) return `job ${id}'s command ${start.command} does not declare resumable: true`;
    if (previous.argumentsSha256 !== start.argumentsSha256)
      return `job ${id} was started with other arguments: their sha256 is ${previous.argumentsSha256}, not ${start.argumentsSha256}`;
    if (previous.attempt >= MAX_ATTEMPTS) return `job ${id} is at attempt ${String(previous.attempt)}, the last`;
    if (previous.pid !== null && previous.pidStartedAt !== null) {
      const now = await this.props.identify(previous.pid);
      if (now?.startedAt === previous.pidStartedAt)
        return `job ${id}'s attempt ${String(previous.attempt)} is still running as pid ${String(previous.pid)}`;
    }
    return undefined;
  }

  /**
   * A start or a resume from its admission on (R16): `from` is the state a resume leaves, null for a new job. It answers
   * once the record is written; the rest runs after (prepareAndLaunch). Past `bound`, a holder admitted is released at
   * once, and a record written then is ended `failed` with the bound's detail, so that no job goes on whose caller was
   * not given its id (R16's reading).
   */
  private async begin(
    start: JobStart,
    record: JobRecord,
    from: JobState | null,
    bound: StartBound | undefined,
  ): Promise<JobStarted> {
    const id = record.id;
    bound?.named(id);
    const disk = await this.diskRefusal(id, start);
    if (disk !== undefined) return disk;
    // A bound that passed during the disk's reading begins no admission, whose decision may stop idle servers.
    if (bound?.signal.aborted === true) return { ok: false, reason: 'timeout', detail: boundDetail(bound) };
    const admitted = await this.props.scheduler.admit({
      kind: 'job',
      name: `job ${id}`,
      needGiB: start.peakGiB + start.floorGiB,
      // R12: one GPU job at a time, the scheduler's to decide.
      ...(start.gpu ? { gpu: { pack: start.environment.pack, command: start.command } } : {}),
    });
    if (!admitted.ok) return { ok: false, reason: 'insufficient_resources', detail: admitted.detail };
    const holder = releasedOnce(admitted.holder);
    const passed = (): (JobStarted & { readonly ok: false }) | undefined =>
      bound?.signal.aborted === true ? { ok: false, reason: 'timeout', detail: boundDetail(bound) } : undefined;
    const late = passed();
    if (late !== undefined) {
      holder.release();
      return late;
    }
    // The daemon's stop began while it was admitted: stopAll has taken its list, so it is refused, never launched.
    if (this.stopping) {
      holder.release();
      return { ok: false, reason: 'stopping', detail: `job ${id} was not started: the daemon is stopping` };
    }
    // The bound passing while the record is written gives back the holder then, not when the write returns (A28).
    const releaseAtBound = (): void => {
      holder.release();
    };
    bound?.signal.addEventListener('abort', releaseAtBound, { once: true });
    try {
      await this.props.store.write(record);
    } catch (error) {
      holder.release();
      const file = this.props.store.recordFile(start.channel, id);
      this.props.logger.error('job.record_unwritable', { job: id, file, error });
      return { ok: false, reason: 'job_unwritable', detail: `job ${id}'s record ${file} could not be written` };
    } finally {
      bound?.signal.removeEventListener('abort', releaseAtBound);
    }
    let markEnded = (): void => undefined;
    const live: Live = {
      record,
      start,
      folders: this.props.store.folders(start.environment.pack, start.environment.env, id),
      holder,
      process: undefined,
      exitSeen: false,
      writes: Promise.resolve(),
      unwritable: false,
      timers: [],
      tail: Buffer.alloc(0),
      log: undefined,
      logBytes: 0,
      logCut: false,
      lastProgressAt: -Infinity,
      checking: false,
      unread: 0,
      lowMemory: undefined,
      sealing: undefined,
      preparing: undefined,
      ended: new Promise<void>((resolve) => (markEnded = resolve)),
      markEnded: () => undefined,
    };
    live.markEnded = markEnded;
    this.live.set(id, live);
    this.told(record);
    this.logState(record, from, 'starting', {});
    const timedOut = passed();
    if (timedOut !== undefined) {
      await this.end(live, 'failed', { exitCode: null, signal: null, reason: timedOut.detail });
      return timedOut;
    }
    // The watchdog runs from the admission until the terminal state (R21).
    const watchdog = setInterval(() => {
      void this.watch(live);
    }, WATCHDOG_MS);
    live.timers.push(watchdog);
    const preparation = this.prepareAndLaunch(live, from)
      .catch((error: unknown) => {
        // Every failure of the preparation ends the job `failed` itself; one that escapes that is logged, never dropped.
        this.props.logger.error('job.start_failed', {
          job: id,
          module: record.module,
          command: record.command,
          error,
        });
      })
      .finally(() => {
        this.preparations.delete(preparation);
      });
    this.preparations.add(preparation);
    return { ok: true, job: id, state: 'starting' };
  }

  /** Settles once every start's preparation under way has ended: each job then launched, or ended (R16). */
  async prepared(): Promise<void> {
    await Promise.all(this.preparations);
  }

  /**
   * What follows a start's answer (R16, Answered 12), while the job is `starting`: its folders, `args.json` with the
   * read set and each job argument's copy (R15), the bundle's check, then the launch (R17). A failure of any ends the
   * job `failed`, `the job could not start: <message>`. A stop asked meanwhile aborts it (R20): the copy stops where it
   * is, nothing more is begun, and the job is ended by that stop once the preparation has settled, never launched.
   */
  private async prepareAndLaunch(live: Live, from: JobState | null): Promise<void> {
    const { start, record } = live;
    const preparing = new AbortController();
    live.preparing = preparing;
    const { signal } = preparing;
    try {
      // The copy a sealing left is the daemon's own, outside every sandbox (R35); the job's folder is not (R36).
      if (from !== null)
        await rm(join(this.props.store.recordDir(start.channel, record.id), 'out'), { recursive: true, force: true });
      await this.props.store.makeFolders(live.folders);
      // A new attempt starts with in/ and out/ empty, work/ kept (R27): in/ is filled again below (R15, R16).
      if (from !== null) {
        await emptyJobFolder(live.folders, live.folders.in);
        await emptyJobFolder(live.folders, live.folders.out);
      }
      signal.throwIfAborted();
      const args = await start.args(live.folders, signal);
      signal.throwIfAborted();
      await writePrivateFile(join(live.folders.dir, 'args.json'), args);
      await this.props.store.writeArguments(live.record, start.argumentsJson);
      signal.throwIfAborted();
      await this.abandonedAtStop(live, signal, async () => {
        await this.props.verify(start.environment.bundle, await this.props.renderEntitlements(start.environment));
      });
    } catch (error) {
      live.preparing = undefined;
      if (live.record.stopAsked !== null) {
        // Only the stop's own abort is expected; any other failure met meanwhile is still logged (the evening review's
        // R1-RELIABILITY-001), then the job ends as the stop ends it.
        if (error !== signal.reason) this.startFailed(live, error);
        await this.endStopped(live, STOP_STATES[live.record.stopAsked], undefined);
        return;
      }
      this.folderRefused(record.id, error);
      await this.end(live, 'failed', {
        exitCode: null,
        signal: null,
        reason: `the job could not start: ${(error as Error).message}`,
      });
      return;
    }
    live.preparing = undefined;
    if (live.record.stopAsked !== null) {
      await this.endStopped(live, STOP_STATES[live.record.stopAsked], undefined);
      return;
    }
    if (live.record.state !== 'starting') return;
    this.launch(live);
  }

  /**
   * `work`, which never sees the stop (the bundle check's four codesign calls, each bounded at 10,000 ms), no longer
   * waited for once `signal` is aborted, which rejects with its reason: so a stop during the check ends the job at once,
   * within R26's 15,000 ms (the evening review's R1-RELIABILITY-002). The abandoned work runs out its own bounds,
   * writing nothing in the job's folder; a failure of it then is logged `job.start_failed`, never dropped.
   */
  private async abandonedAtStop(live: Live, signal: AbortSignal, work: () => Promise<void>): Promise<void> {
    signal.throwIfAborted();
    let stopped = (): void => undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
      stopped = (): void => {
        reject(signal.reason as Error);
      };
      signal.addEventListener('abort', stopped, { once: true });
    });
    const running = work();
    void running.catch((error: unknown) => {
      if (signal.aborted) this.startFailed(live, error);
    });
    try {
      await Promise.race([running, aborted]);
    } finally {
      signal.removeEventListener('abort', stopped);
    }
  }

  /** A preparation's failure that no end of the job carries: a link logged `job.folder_refused`, else `job.start_failed`. */
  private startFailed(live: Live, error: unknown): void {
    if (this.folderRefused(live.record.id, error)) return;
    this.props.logger.error('job.start_failed', {
      job: live.record.id,
      module: live.record.module,
      command: live.record.command,
      error,
    });
  }

  /**
   * R31: the free bytes of the volume holding the environment's work folder, read by statfs within 5,000 ms, against
   * the command's `diskGiB` plus 8 GiB; a refusal is logged `resources.refused`. A read that fails or passes its bound
   * is logged `resources.read_failed` and thrown, ReadFailed naming `statfs <folder>`.
   *
   * The lead's implementation call, 2026-11-26: `<volume>` is the folder's path as the job names it, and `<f>` is
   * rounded as the model store's `insufficient_disk` rounds its free figure (model-store/index.ts, its free-space
   * check): not at all, so it is the free bytes over 2^30, written as `String` writes it.
   */
  private async diskRefusal(id: string, start: JobStart): Promise<JobStarted | undefined> {
    const folder = pythonWorkDir(this.props.store.home, start.environment.pack, start.environment.env);
    const command = `statfs ${folder}`;
    let timer: NodeJS.Timeout | undefined;
    let free: number;
    try {
      free = await Promise.race([
        this.props.freeBytes(folder).catch((error: unknown) => {
          throw new ReadFailed(command, (error as Error).message, { cause: error });
        }),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new ReadFailed(command, `did not answer within ${String(STATFS_TIMEOUT_MS)} ms`));
          }, STATFS_TIMEOUT_MS);
        }),
      ]);
    } catch (error) {
      this.props.logger.error('resources.read_failed', { command, error });
      throw error;
    } finally {
      clearTimeout(timer);
    }
    if (free >= (start.diskGiB + DISK_MARGIN_GIB) * GIB) return undefined;
    const detail = `insufficient resources: ${start.command} needs ${String(start.diskGiB)} GiB of disk and ${String(free / GIB)} GiB is free on ${folder}`;
    this.props.logger.warn('resources.refused', { what: `job ${id}`, needGiB: null, freeGiB: null, detail });
    return { ok: false, reason: 'insufficient_resources', detail };
  }

  /**
   * Job `id` of `channel` (R24): this daemon's record of it while it runs, or one kept in memory (R18), else the one
   * on disk; undefined for an id that is not a job id or not a job of that channel. A record that does not parse is
   * thrown (R18).
   */
  async find(channel: string, id: string): Promise<JobRecord | undefined> {
    const held = this.recordOf(id);
    if (held !== undefined) return held.channel === channel ? held : undefined;
    return this.props.store.read(channel, id);
  }

  /**
   * Job `id` of any channel, for the control credential's cancel (R25): this daemon's record of it, else the one on
   * disk under whichever channel holds it; undefined for an id that names no job. A record that does not parse is
   * thrown (R18).
   */
  async findAny(id: string): Promise<JobRecord | undefined> {
    const held = this.recordOf(id);
    if (held !== undefined) return held;
    for (const channel of await this.props.store.channels()) {
      const found = await this.props.store.read(channel, id);
      if (found !== undefined) return found;
    }
    return undefined;
  }

  /**
   * Job `id` of `channel` once it has ended or `waitMs` has passed, whichever is first (R24): an ended job at once;
   * the timer is cleared when it ends first.
   */
  async wait(channel: string, id: string, waitMs: number): Promise<JobRecord | undefined> {
    const found = await this.find(channel, id);
    const live = this.live.get(id);
    if (found === undefined || live === undefined) return found;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      live.ended,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, waitMs);
      }),
    ]);
    clearTimeout(timer);
    return this.find(channel, id);
  }

  /**
   * Discards job `id` of `channel` (R30): an ended job's folder and its sealed output removed and its record kept,
   * `discarded: true`, logged `job.discarded`; one `starting` or `running` refused `invalid_arguments`, and one whose file
   * a model server holds (R39) refused naming that model. A job already
   * discarded is answered ok and left as it is. A record kept in memory (R18) is changed there.
   */
  async discard(channel: string, id: string): Promise<JobDiscarded> {
    const record = await this.find(channel, id);
    if (record === undefined) return { ok: false, reason: 'job_unknown', detail: `job ${id} is unknown` };
    if (record.state === 'starting' || record.state === 'running')
      return { ok: false, reason: 'invalid_arguments', detail: `job ${id} is ${record.state}: cancel it first` };
    if (record.discarded) return { ok: true };
    const served = this.props.servedRunFile(id);
    if (served !== undefined)
      return {
        ok: false,
        reason: 'invalid_arguments',
        detail: `job ${id}'s file is served as the model ${served}: stop it first`,
      };
    try {
      await removeJobFolder(this.props.store.folders(record.module, record.env, id));
    } catch (error) {
      if (!(error instanceof JobFolderRefused)) throw error;
      this.folderRefused(id, error);
      return { ok: false, reason: 'invalid_arguments', detail: error.message };
    }
    await rm(join(this.props.store.recordDir(channel, id), 'out'), { recursive: true, force: true });
    const discarded: JobRecord = { ...record, discarded: true };
    if (this.unwritten.has(id)) this.unwritten.set(id, discarded);
    else await this.props.store.write(discarded);
    this.props.logger.info('job.discarded', { job: id, channel });
    return { ok: true };
  }

  /**
   * `asha --reset-state` (R30): every job of `which` — one channel's, or every channel's — removed whole: its folder
   * (following no link, jobs/folder.ts), its record folder with its sealed output and kept arguments, and its log,
   * each answered with the bytes it held, by channel then id. Refused, naming the job and removing nothing, while one
   * it would remove is `starting`, `running` or being resumed, or is being removed by another reset, or its file is
   * served (R39), or its record names a module or env that is not a name (a corrupt record could aim the removal
   * outside python-work). Each job is held from the check, in the same tick, until the reset has answered: a resume of
   * it meanwhile is refused (the late short review's R1-RELIABILITY-001).
   */
  async reset(
    which: { readonly channel: string } | { readonly all: true },
  ): Promise<
    | { readonly ok: true; readonly removed: readonly { channel: string; id: string; bytes: number }[] }
    | { readonly ok: false; readonly detail: string }
  > {
    const records = (await this.props.store.all()).filter((r) => 'all' in which || r.channel === which.channel);
    // From here to the hold below, no await: a resume or a second reset either is seen here or sees the hold.
    for (const r of records) {
      const refused = this.resetRefusal(r);
      if (refused !== undefined) return { ok: false, detail: refused };
    }
    for (const r of records) this.resetting.add(r.id);
    try {
      const removed: { channel: string; id: string; bytes: number }[] = [];
      for (const r of records) {
        const folders = this.props.store.folders(r.module, r.env, r.id);
        const recordDir = this.props.store.recordDir(r.channel, r.id);
        const log = join(this.props.logsDir, `job-${r.id}.log`);
        const bytes = (await treeBytes(folders.dir)) + (await treeBytes(recordDir)) + (await treeBytes(log));
        await removeJobFolder(folders);
        await rm(recordDir, { recursive: true, force: true });
        await rm(log, { force: true });
        this.unwritten.delete(r.id);
        this.props.logger.info('job.removed', { job: r.id, channel: r.channel });
        removed.push({ channel: r.channel, id: r.id, bytes });
      }
      return { ok: true, removed };
    } finally {
      for (const r of records) this.resetting.delete(r.id);
    }
  }

  /** Why `reset` may not remove the job of record `r` now, or undefined when it may (R30, R39). */
  private resetRefusal(r: JobRecord): string | undefined {
    const live = this.live.get(r.id)?.record.state;
    const state = live ?? (this.resuming.has(r.id) ? 'being resumed' : r.state);
    if (state === 'starting' || state === 'running' || state === 'being resumed')
      return `job ${r.id} of channel ${r.channel} is ${state}: cancel it first (asha --cancel-job id=${r.id})`;
    if (this.resetting.has(r.id)) return `job ${r.id} is being removed by another reset`;
    const served = this.props.servedRunFile(r.id);
    if (served !== undefined) return `job ${r.id}'s file is served as the model ${served}: stop it first`;
    // The removal's paths are built from these (store.folders): a corrupt record must not aim it outside python-work.
    for (const [field, value, pattern] of [
      ['module', r.module, MODULE_ID_PATTERN],
      ['env', r.env, PYTHON_ENV_ID_PATTERN],
    ] as const)
      if (!pattern.test(value))
        return `job ${r.id}'s record names the ${field} ${JSON.stringify(value)}, which does not match ${String(pattern)}: nothing is removed`;
    return undefined;
  }

  /** Asks the job to stop as R20 stops one (a cancel, R25); a job that has ended is left as it is. */
  cancel(id: string): boolean {
    const live = this.live.get(id);
    if (live === undefined) return false;
    this.stop(live, 'cancel');
    return true;
  }

  /** The daemon's stop (R26): every job stopped at once, each ending `interrupted`; settles when all have ended. */
  async stopAll(): Promise<void> {
    this.stopping = true;
    const all = [...this.live.values()];
    for (const live of all) this.stop(live, 'daemon_stop');
    await Promise.all(all.map((l) => l.ended));
  }

  /**
   * The start's sweep (R26), before the server listens: every record an earlier daemon left `starting` or `running`
   * is set `interrupted`, logged `job.interrupted_found`; where a process still has its `pid`, its `pidStartedAt` and
   * arguments naming `--job <id>`, it is stopped as the model server's orphans are (R5's one exception), logged
   * `job.orphan_stopped`. A process matching on fewer than all three is left alone. A record that does not parse, or
   * cannot be written, is thrown: the daemon does not start on a record it cannot read (R18).
   */
  async sweep(): Promise<void> {
    for (const record of await this.props.store.all()) {
      if ((record.state !== 'starting' && record.state !== 'running') || this.live.has(record.id)) continue;
      const ended: JobRecord = { ...record, state: 'interrupted', endedAt: new Date(this.props.now()).toISOString() };
      await this.props.store.write(ended);
      this.props.logger.warn('job.interrupted_found', {
        job: record.id,
        channel: record.channel,
        daemon: record.daemon,
      });
      this.logState(ended, record.state, 'interrupted', {});
      if (record.pid !== null && record.pidStartedAt !== null && (await this.isOrphan(record)))
        await this.stopOrphan(record, record.pid);
    }
  }

  /** Whether `record`'s pid is still its process (R26): the same start time, and arguments naming `--job <id>`. */
  private async isOrphan(record: JobRecord): Promise<boolean> {
    if (record.pid === null) return false;
    const now = await this.props.identify(record.pid);
    if (now === undefined || now.startedAt !== record.pidStartedAt) return false;
    const words = now.args.split(/\s+/);
    return words.some((word, i) => word === '--job' && words[i + 1] === record.id);
  }

  /**
   * Stops an earlier daemon's job as the model server's orphans are stopped: SIGTERM, 3,000 ms, its identity read
   * again so a pid taken since is never sent SIGKILL, SIGKILL, 1,000 ms; one alive after that, or one this user may
   * not signal, is logged `job.stop_failed` and left.
   */
  private async stopOrphan(record: JobRecord, pid: number): Promise<void> {
    const { signal, isAlive, sleep, now } = this.props.orphans;
    const gone = async (ms: number): Promise<boolean> => {
      const until = now() + ms;
      while (now() < until) {
        await sleep(ORPHAN_POLL_MS);
        if (!isAlive(pid)) return true;
      }
      return false;
    };
    /** Sends `sig`: false when the pid is gone already; EPERM logged and true to stop; anything else thrown. */
    const send = (sig: NodeJS.Signals): 'sent' | 'gone' | 'refused' => {
      try {
        signal(pid, sig);
        return 'sent';
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ESRCH') return 'gone';
        if (code !== 'EPERM') throw error;
        this.props.logger.error('job.stop_failed', { job: record.id, pid, error });
        return 'refused';
      }
    };
    const stopped = (): void => {
      this.props.logger.warn('job.orphan_stopped', { job: record.id, pid });
    };
    const term = send('SIGTERM');
    if (term === 'refused') return;
    if (term === 'gone' || (await gone(ORPHAN_TERM_MS)) || !(await this.isOrphan(record))) {
      stopped();
      return;
    }
    const kill = send('SIGKILL');
    if (kill === 'refused') return;
    if (kill === 'gone' || (await gone(ORPHAN_KILL_MS))) {
      stopped();
      return;
    }
    this.props.logger.error('job.stop_failed', {
      job: record.id,
      pid,
      error: new Error(`it was alive ${ORPHAN_KILL_MS.toLocaleString('en-US')} ms after SIGKILL`),
    });
  }

  private firstRecord(id: string, start: JobStart): JobRecord {
    return {
      schema: 1,
      id,
      channel: start.channel,
      module: start.environment.pack,
      env: start.environment.env,
      command: start.command,
      startedBy: start.startedBy,
      argumentsSha256: start.argumentsSha256,
      peakGiB: start.peakGiB,
      gpu: start.gpu,
      floorGiB: start.floorGiB,
      timeoutMs: start.timeoutMs,
      attempt: 1,
      daemon: this.props.daemonId,
      pid: null,
      pidStartedAt: null,
      state: 'starting',
      stopAsked: null,
      startedAt: new Date(this.props.now()).toISOString(),
      endedAt: null,
      progress: null,
      result: null,
      failure: null,
      outputs: null,
      discarded: false,
    };
  }

  /** The launch (R17): the bundle's Python, the job's argv, the server's environment, the job folder, dieWithParent. */
  private launch(live: Live): void {
    const { start, folders, record } = live;
    const env = start.environment;
    const work = pythonWorkDir(this.props.store.home, env.pack, env.env);
    const args = [
      '-I',
      '-B',
      start.jobEntry,
      '--job',
      record.id,
      '--command',
      start.command,
      '--dir',
      folders.dir,
      '--attempt',
      String(record.attempt),
      ...env.models.map((m) => `--model ${m.id}=${m.folder}`),
    ];
    let process: LaunchedProcess;
    try {
      process = this.props.launcher.launch(join(env.bundle, 'Python'), args, {
        cwd: folders.dir,
        env: { PATH: `${join(env.venv, 'bin')}:/usr/bin:/bin`, TMPDIR: work, PYTHONNOUSERSITE: '1' },
        logFile: null,
        dieWithParent: true,
        onLine: (line) => {
          this.line(live, line);
        },
      });
    } catch (error) {
      void this.end(live, 'failed', {
        exitCode: null,
        signal: null,
        reason: `the launch failed: ${(error as Error).message}`,
      });
      return;
    }
    live.process = process;
    live.timers.push(
      setTimeout(() => {
        if (live.record.state !== 'starting') return;
        signalLaunched(process, 'SIGKILL');
        void this.end(live, 'failed', {
          exitCode: null,
          signal: null,
          reason: `no pid was named in ${String(START_PID_MS)} ms`,
        });
      }, START_PID_MS),
      setTimeout(() => {
        this.stop(live, 'timeout');
      }, start.timeoutMs),
    );
    process.exited.then(
      (exit) => {
        void this.exited(live, exit);
      },
      (error: unknown) => {
        void this.exited(live, { code: null, signal: null }, (error as Error).message);
      },
    );
  }

  /** One line of the job's output: the watch's pid line, the log, the tail, a step line (R17, R23). */
  private line(live: Live, line: string): void {
    const watched = WATCH_PID_LINE.exec(line);
    if (watched !== null && live.record.pid === null && live.record.state === 'starting') {
      void this.named(live, Number(watched[1]));
      return;
    }
    const bytes = Buffer.from(`${line}\n`);
    const joined = Buffer.concat([live.tail, bytes]);
    live.tail = joined.subarray(Math.max(0, joined.length - TAIL_BYTES));
    this.appendLog(live, bytes);
    const step = stepLine(live.start.environment.env, line);
    const now = this.props.now();
    if (step !== undefined && now - live.lastProgressAt >= PROGRESS_EVERY_MS && live.record.state === 'running') {
      live.lastProgressAt = now;
      this.update(live, { progress: { step: step.step, of: step.total, at: new Date(now).toISOString() } });
    }
  }

  /** The job's log (R23): `ASHA_HOME/logs/job-<id>.log`, 0600, cut at 64 MiB with one line saying so. */
  private appendLog(live: Live, bytes: Buffer): void {
    if (live.logCut) return;
    if (live.log === undefined) {
      const file = join(this.props.logsDir, `job-${live.record.id}.log`);
      live.log = createWriteStream(file, { flags: 'a', mode: PRIVATE_FILE });
      live.log.once('error', (error) => {
        this.logUnwritable(live, file, error);
      });
    }
    const bound = this.props.logBytes ?? LOG_BYTES;
    if (live.logBytes + bytes.length > bound) {
      live.logCut = true;
      live.log.write(`[the log was cut at ${String(bound)} bytes]\n`);
      return;
    }
    live.logBytes += bytes.length;
    live.log.write(bytes);
  }

  /**
   * The job's log failed (R23: a full disk, a folder it cannot write): logged `job.log_unwritable` at error once, the
   * log written no more, and the job stopped as R20 stops one, ending `failed` (the lead's implementation call,
   * 2026-11-26), unless its exit was seen first, which R22 then reads (R19).
   */
  private logUnwritable(live: Live, file: string, error: Error): void {
    live.logCut = true;
    this.props.logger.error('job.log_unwritable', { job: live.record.id, file, error });
    this.stop(live, 'log_unwritable');
  }

  /** The watch named the job's own pid: kept on the record and the holder, the job `running` (R17). */
  private async named(live: Live, pid: number): Promise<void> {
    let startedAt: string;
    try {
      startedAt = await this.props.startedAtOf(pid);
    } catch (error) {
      this.stop(live, 'record_unwritable');
      this.props.logger.error('job.stop_failed', { job: live.record.id, pid, error });
      return;
    }
    if (live.record.state !== 'starting' || live.record.stopAsked !== null) return;
    live.holder.setProcess(pid, startedAt);
    this.transition(live, 'running', {}, { pid, pidStartedAt: startedAt });
  }

  /** Asks the job to stop (R20): SIGTERM to its group, SIGKILL 10,000 ms later, `job.stop_failed` 5,000 ms after. */
  private stop(live: Live, reason: NonNullable<JobRecord['stopAsked']>): void {
    if (live.record.stopAsked !== null || !['starting', 'running'].includes(live.record.state)) return;
    if (live.exitSeen) {
      // Its exit was seen before this stop, so R22 reads it (R19); only the daemon's stop ends it then, its output's
      // reading and sealing abandoned at once, so the stop is not held for the sealing's 1,800,000 ms (R26).
      if (reason !== 'daemon_stop') return;
      this.update(live, { stopAsked: reason });
      live.sealing?.abort();
      return;
    }
    this.update(live, { stopAsked: reason });
    live.holder.stopping();
    const process = live.process;
    if (process === undefined) {
      // Still being prepared: the preparation is stopped where it is, and ends the job itself once it has (R16).
      if (live.preparing !== undefined) {
        live.preparing.abort(new Error(`job ${live.record.id} was stopped (${reason}) while it was being prepared`));
        return;
      }
      void this.endStopped(live, STOP_STATES[reason], undefined);
      return;
    }
    signalLaunched(process, 'SIGTERM');
    live.timers.push(
      setTimeout(() => {
        if (live.exitSeen) return;
        signalLaunched(process, 'SIGKILL');
        live.timers.push(
          setTimeout(() => {
            if (live.exitSeen) return;
            this.props.logger.error('job.stop_failed', {
              job: live.record.id,
              pid: live.record.pid,
              error: new Error(`its exit was not seen ${String(KILL_AFTER_MS + STOP_SEEN_MS)} ms after SIGTERM`),
            });
            void this.endStopped(live, STOP_STATES[reason], undefined);
          }, STOP_SEEN_MS),
        );
      }, KILL_AFTER_MS),
    );
  }

  /** The process exited (R19, R22): a stop's state if one was asked; else read, sealed and `succeeded`, or `failed`. */
  private async exited(live: Live, exit: ProcessExit, failedToRun?: string): Promise<void> {
    live.exitSeen = true;
    const sealing = new AbortController();
    live.sealing = sealing;
    live.log?.end();
    const fields = { exitCode: exit.code, signal: exit.signal };
    if (live.record.stopAsked !== null) {
      await this.endStopped(live, STOP_STATES[live.record.stopAsked], undefined, fields);
      return;
    }
    // Ended already (no pid in time, a stop whose exit was not seen): its end released the holder at this exit.
    if (this.isEnded(live)) return;
    if (live.record.state === 'starting') {
      await this.end(live, 'failed', {
        ...fields,
        reason: failedToRun ?? 'the process exited before its pid was named',
      });
      return;
    }
    if (exit.code !== 0 || failedToRun !== undefined) {
      await this.end(live, 'failed', {
        ...fields,
        reason: failedToRun ?? `exited with code ${String(exit.code)}, signal ${String(exit.signal)}`,
      });
      return;
    }
    const result = await readResult(live.folders.out);
    if (await this.stoppedSinceExit(live, fields)) return;
    if (!result.ok) {
      await this.end(live, 'failed', { ...fields, reason: result.reason });
      return;
    }
    const sealedAt = this.props.now();
    const sealed = await sealOutput({
      out: live.folders.out,
      sealed: join(this.props.store.recordDir(live.record.channel, live.record.id), 'out'),
      signal: sealing.signal,
      ...(this.props.digest === undefined ? {} : { digest: this.props.digest }),
    });
    if (await this.stoppedSinceExit(live, fields)) return;
    if (!sealed.ok) {
      await this.end(live, 'failed', { ...fields, reason: sealed.reason });
      return;
    }
    this.props.logger.info('job.sealed', {
      job: live.record.id,
      files: sealed.outputs.length,
      bytes: sealed.bytes,
      ms: this.props.now() - sealedAt,
    });
    this.transition(live, 'succeeded', {}, { result: result.result, outputs: sealed.outputs });
    await this.finish(live);
  }

  /** The daemon's stop came while its output was read or sealed (R26): it ends `interrupted`, its output unsealed. */
  private async stoppedSinceExit(
    live: Live,
    fields: { exitCode: number | null; signal: string | null },
  ): Promise<boolean> {
    if (live.record.stopAsked === null) return false;
    await this.endStopped(live, STOP_STATES[live.record.stopAsked], undefined, fields);
    return true;
  }

  /** Whether the job has ended or been asked to stop: the watchdog then reads no more. */
  private settled(live: Live): boolean {
    return this.isEnded(live) || live.record.stopAsked !== null;
  }

  private isEnded(live: Live): boolean {
    return !['starting', 'running'].includes(live.record.state);
  }

  /** A stop's end: its state, with the exit's fields when it was seen. */
  private async endStopped(
    live: Live,
    to: JobState,
    reason: string | undefined,
    fields: { exitCode: number | null; signal: string | null } = { exitCode: null, signal: null },
  ): Promise<void> {
    if (this.isEnded(live)) return;
    if (to === 'failed' || reason !== undefined)
      await this.end(live, to, { ...fields, reason: reason ?? `stopped: ${String(live.record.stopAsked)}` });
    else {
      this.transition(live, to, { ...fields, ...(to === 'stopped_low_memory' ? live.lowMemory : {}) }, {});
      await this.finish(live);
    }
  }

  /**
   * One watchdog tick (R21): skipped while the last reading is out; R21's figure below the floor, or a third failed
   * reading running, stops the job as R20 does, ending it `stopped_low_memory`.
   */
  private async watch(live: Live): Promise<void> {
    if (live.checking || this.settled(live)) return;
    live.checking = true;
    let figure: BesideFree | Refusal | undefined;
    try {
      figure = await this.props.scheduler.freeBeside();
    } catch {
      figure = undefined;
    } finally {
      live.checking = false;
    }
    // Its reading may return after a stop was asked or the job ended: then it is read no more.
    if (this.settled(live)) return;
    if (figure === undefined || !figure.ok) {
      live.unread += 1;
      if (live.unread < UNREAD_STOPS) return;
      live.lowMemory = { reason: "the machine's memory could not be read" };
      this.stop(live, 'low_memory');
      return;
    }
    live.unread = 0;
    if (figure.freeGiB >= live.record.floorGiB) return;
    live.lowMemory = {
      accountingGiB: figure.accountingGiB,
      measuredGiB: figure.measuredGiB,
      floorGiB: live.record.floorGiB,
      foreign: figure.foreign.slice(0, FOREIGN_NAMED),
    };
    this.stop(live, 'low_memory');
  }

  /** An end with a failure (R22): the exit, the reason and the redacted tail of its output kept in the record. */
  private async end(
    live: Live,
    to: JobState,
    failure: { exitCode: number | null; signal: string | null; reason: string },
  ): Promise<void> {
    if (this.isEnded(live)) return;
    const stderrTail = this.props.redactTail(live.tail.toString('utf8'));
    this.transition(live, to, { ...failure }, { failure: { ...failure, stderrTail } });
    await this.finish(live);
  }

  /** A terminal state (the build notes' States): timers cleared, the holder released once the exit is seen. */
  private async finish(live: Live): Promise<void> {
    for (const timer of live.timers) clearTimeout(timer);
    // The attempt is void (R21): its out/ emptied, never sealed, and never followed through a link (R18).
    if (live.record.state === 'stopped_low_memory')
      try {
        await emptyJobFolder(live.folders, live.folders.out);
      } catch (error) {
        if (!this.folderRefused(live.record.id, error)) throw error;
      }
    live.timers = [];
    if (live.exitSeen || live.process === undefined) live.holder.release();
    else
      void live.process.exited.finally(() => {
        live.holder.release();
      });
    await live.writes;
    // The exit ended the log's stream without waiting (exited): the job is ended only once its log is closed, whole
    // on disk (R23), so neither a wait() answered at its end nor the daemon's stop reads or leaves a log still being
    // written. A log that failed is closed too (its error went to logUnwritable).
    if (live.exitSeen && live.log !== undefined) await logClosed(live.log);
    this.live.delete(live.record.id);
    if (live.unwritable) this.unwritten.set(live.record.id, live.record);
    live.markEnded();
  }

  /**
   * A link, or what is not a folder, where the job's folder must be one (jobs/folder.ts; the short review's
   * R1-SECURITY-001): logged `job.folder_refused` at error, naming the path; true when `error` was one.
   */
  private folderRefused(job: string, error: unknown): boolean {
    if (!(error instanceof JobFolderRefused)) return false;
    this.props.logger.error('job.folder_refused', { job, path: error.path, error: error.message });
    return true;
  }

  /** A change of state (R19): checked against the table, logged `job.state`, written. */
  private transition(live: Live, to: JobState, why: StateReason, change: Partial<JobRecord>): void {
    const from = live.record.state;
    if (!allowedTransition(from, to)) throw new Error(`job ${live.record.id}: ${from} to ${to} is not a transition`);
    const ended = to === 'running' ? {} : { endedAt: new Date(this.props.now()).toISOString() };
    this.update(live, { ...change, ...ended, state: to });
    this.logState(live.record, from, to, why);
  }

  /** One `job.state` line (the build notes' Log events): the job's fields, then the end's when it has them. */
  private logState(record: JobRecord, from: JobState | null, to: JobState, why: StateReason): void {
    const level = to === 'failed' || to === 'timed_out' || to === 'stopped_low_memory' ? 'warn' : 'info';
    this.props.logger[level]('job.state', {
      job: record.id,
      channel: record.channel,
      module: record.module,
      command: record.command,
      attempt: record.attempt,
      from,
      to,
      exitCode: why.exitCode,
      signal: why.signal,
      reason: why.reason,
      accountingGiB: why.accountingGiB,
      measuredGiB: why.measuredGiB,
      floorGiB: why.floorGiB,
      foreign: why.foreign,
    });
  }

  /**
   * Changes the record in memory and writes it whole, in order. A write that fails after the launch (R18) is logged
   * `job.record_unwritable` and stops the job, which ends `failed`; its state is kept in memory from then on.
   */
  private update(live: Live, change: Partial<JobRecord>): void {
    live.record = { ...live.record, ...change };
    this.told(live.record);
    if (live.unwritable) return;
    const record = live.record;
    live.writes = live.writes.then(async () => {
      if (live.unwritable) return;
      try {
        await this.props.store.write(record);
      } catch (error) {
        live.unwritable = true;
        this.props.logger.error('job.record_unwritable', {
          job: record.id,
          file: this.props.store.recordFile(record.channel, record.id),
          error,
        });
        this.stop(live, 'record_unwritable');
      }
    });
  }

  /** Each watcher told of a record's change (console-live-fields R4): one that throws is logged, never the job's end. */
  private told(record: JobRecord): void {
    this.watchers.forEach((watcher) => {
      try {
        watcher(record);
      } catch (error) {
        this.props.logger.error('job.watcher_failed', { job: record.id, error });
      }
    });
  }
}

/**
 * The identity of one pid in production (R26, R27): `ps -o lstart= -p <pid>`, then `ps -o args= -p <pid>`, each with no
 * shell and bounded at 5,000 ms. A quiet exit 1 is no such process; any other failure is thrown, naming the command.
 */
export function psIdentity(runner: CommandRunner): (pid: number) => Promise<ProcessIdentity | undefined> {
  const one = async (field: string, pid: number): Promise<string | undefined> => {
    const args = ['-o', `${field}=`, '-p', String(pid)];
    const line = ['ps', ...args].join(' ');
    const result = await boundedRun(runner, 'ps', args, READ_TIMEOUT_MS);
    if (result.code === 1 && result.stdout.trim() === '' && result.stderr.trim() === '') return undefined;
    if (result.code !== 0)
      throw new ReadFailed(line, `exited ${String(result.code)}: ${result.stderr.trim().slice(0, STDERR_QUOTED)}`);
    const text = result.stdout.trim();
    if (text === '') throw new ReadFailed(line, 'printed nothing');
    return text;
  };
  return async (pid) => {
    const startedAt = await one('lstart', pid);
    if (startedAt === undefined) return undefined;
    const args = await one('args', pid);
    return args === undefined ? undefined : { startedAt, args };
  };
}

/** The bytes of the regular files at or under `path`, every entry lstat'ed and no link followed; 0 when it is gone. */
async function treeBytes(path: string): Promise<number> {
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
  if (info.isFile()) return info.size;
  if (!info.isDirectory()) return 0;
  let total = 0;
  for (const name of await readdir(path)) total += await treeBytes(join(path, name));
  return total;
}

/** The bound's detail: the message of the Error it was aborted with (StartBound). */
/**
 * The one way the runner signals a job (R5): to the process this daemon's launcher returned for it. The start's sweep
 * signals an earlier daemon's job through its own `orphans.signal`, and only once it matched the record (R26).
 */
function signalLaunched(process: LaunchedProcess, signal: NodeJS.Signals): void {
  process.kill(signal);
}

/** Settles once the job's ended log stream has closed: its writes flushed, or its error met (autoClose closes it). */
async function logClosed(log: WriteStream): Promise<void> {
  if (log.closed) return;
  await new Promise<void>((resolve) => log.once('close', resolve));
}

function boundDetail(bound: StartBound): string {
  const reason: unknown = bound.signal.reason;
  return reason instanceof Error ? reason.message : String(reason);
}

/** `holder` whose release is made once, whoever asks first: the bound's passing, a refusal or the job's end. */
function releasedOnce(holder: HolderHandle): HolderHandle {
  let released = false;
  return {
    setProcess: (pid, startedAt) => {
      holder.setProcess(pid, startedAt);
    },
    resize: (needGiB) => holder.resize(needGiB),
    inUse: (busy) => {
      holder.inUse(busy);
    },
    touch: () => {
      holder.touch();
    },
    stopping: () => {
      holder.stopping();
    },
    release: () => {
      if (released) return;
      released = true;
      holder.release();
    },
  };
}
