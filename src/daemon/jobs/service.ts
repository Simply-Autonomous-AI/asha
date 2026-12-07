// The jobs routes' answers (docs/plans/archive/resource-scheduler.md R24, R25, R30; the build notes' Routes), apart from the
// HTTP server: a caller is the agent the run's token names, reduced to its channel and its grant. Only an agent on the
// job's channel whose recipe is granted the job's command reads, waits for, cancels or discards it; any other is
// answered `job_unknown`, as an id that names no job is, so a job's existence is never told to another channel.

import { join } from 'node:path';

import type { Logger } from '../log.js';
import { copyIntoJob, JobFolderRefused } from './folder.js';
import { JobRecordUnreadable, type JobRecord } from './record.js';
import {
  publicJob,
  type JobDiscarded,
  type JobRunner,
  type JobStart,
  type JobStarted,
  type PublicJob,
  type StartBound,
} from './runner.js';
import type { JobFolders, JobStore } from './store.js';
import type { JobCollected } from '../modules/plugins.js';

/** R24's bound on a wait. */
const MAX_WAIT_MS = 240_000;

/** R16's bound on the start route: its answer, or a refusal, within this of the request (Answered 12). */
const START_ANSWER_MS = 100_000;

/** R15's bound on copying a job argument's sealed output into the new job's `in/<argument>/`. */
const JOB_INPUT_COPY_MS = 600_000;

/** The HTTP statuses a jobs route answers (the build notes' Routes). */
const OK = 200;
const BAD_REQUEST = 400;
const UNAVAILABLE = 503;

/**
 * A `waitMs` as R24 takes it: a whole number without a leading zero, at most six digits, then held to MAX_WAIT_MS.
 * Matches "240000", not "0" or "05" or "1.5"
 * (https://regex101.com/?regex=%5E%5B1-9%5D%5Cd%7B0%2C5%7D%24&testString=240000%0A0%0A05%0A1.5).
 */
const WAIT_MS_PATTERN = /^[1-9]\d{0,5}$/;

/** The agent a run's token names, as the jobs routes need it. */
export interface JobCaller {
  readonly channel: string;
  /** Whether the caller's recipe is granted `module`'s `command`, as a module call checks its grant. */
  readonly granted: (module: string, command: string) => boolean;
  /**
   * R29's copy for this caller: each `write` path of `args`, the arguments `record` was started with, from its sealed
   * `out/` into the place it names, by the caller's own spaces and roots (PluginRunner.collectJob).
   */
  readonly collect: (
    record: JobRecord,
    args: Readonly<Record<string, unknown>>,
    sealedOut: string,
  ) => Promise<JobCollected>;
}

export type JobRefusal = {
  readonly ok: false;
  readonly reason: 'job_unknown' | 'job_unreadable' | 'invalid_arguments';
  readonly detail: string;
};

/**
 * A start (R16) once the supervisor has checked the caller's grant and built and checked the arguments: what the
 * runner is given but `args`, each `job` argument (R15) by name, its value and the job command it must be, and
 * `fill`, which copies the read set into the job's `in/` and answers every other argument mapped into its folder.
 */
export interface PreparedJob {
  readonly start: Omit<JobStart, 'args'>;
  /** `index` is a job's place in a `jobs` argument's list (R15a); a `job` argument has none. */
  readonly jobArguments: readonly {
    readonly name: string;
    readonly id: string;
    readonly command: string;
    readonly index?: number;
  }[];
  /** `signal` is the job's stop (R20): the read set's unpack stops where it is once it is aborted. */
  readonly fill: (
    folders: JobFolders,
    signal: AbortSignal,
  ) => Promise<Readonly<Record<string, string | readonly string[]>>>;
  /** R27: the job whose new attempt this is. */
  readonly resume?: string;
}

export type JobAnswer =
  | {
      readonly status: typeof OK;
      readonly body: PublicJob | JobRefusal | JobStarted | JobCollected | { readonly ok: true };
    }
  | { readonly status: typeof BAD_REQUEST; readonly body: { readonly error: string; readonly reason: 'bad_request' } }
  | { readonly status: typeof UNAVAILABLE; readonly body: { readonly error: string; readonly reason: 'stopping' } };

export interface JobServiceProps {
  readonly runner: Pick<JobRunner, 'find' | 'wait' | 'cancel' | 'discard' | 'findAny' | 'start' | 'resume'>;
  /** Where a job's sealed output is (R35): `<recordDir>/out/`. */
  readonly store: Pick<JobStore, 'recordDir' | 'readArguments'>;
  /** R15's copy; jobs/folder.ts's unless a test sets one it can hold past its bound. */
  readonly copy?: typeof copyIntoJob;
}

const unknown = (id: string): JobRefusal => ({ ok: false, reason: 'job_unknown', detail: `job ${id} is unknown` });

/** The jobs routes. */
export class JobService {
  constructor(private readonly props: JobServiceProps) {}

  /**
   * `POST /agent/v1/jobs` (R16), past the grant and the arguments' check: each `job` argument checked against the job
   * store (R15) — a job of the same channel and pack, of the command the argument names, `succeeded` and not discarded,
   * else `invalid_arguments` naming the argument — then the runner's start or resume. The job's `args.json` copies
   * each such job's sealed output into `in/<argument>/` and gives that folder as the argument's value; each job of a
   * `jobs` argument (R15a) is checked the same, named `<argument>[<place>]`, and copied into `in/<argument>/<place>/`,
   * the argument's value those folders in the list's order.
   */
  async start(prepared: PreparedJob, bound?: StartBound): Promise<JobAnswer> {
    const { start } = prepared;
    const inputs: { readonly name: string; readonly index?: number; readonly record: JobRecord }[] = [];
    try {
      for (const arg of prepared.jobArguments) {
        const named = arg.index === undefined ? arg.name : `${arg.name}[${String(arg.index)}]`;
        const record = await this.props.runner.find(start.channel, arg.id);
        const usable =
          record !== undefined &&
          record.module === start.environment.pack &&
          record.command === arg.command &&
          record.state === 'succeeded' &&
          !record.discarded &&
          record.outputs !== null;
        if (!usable)
          return {
            status: OK,
            body: {
              ok: false,
              reason: 'invalid_arguments',
              detail: `argument ${named}: ${arg.id} is not a succeeded ${arg.command} job of this channel that is not discarded (R15)`,
            },
          };
        inputs.push({ name: arg.name, ...(arg.index === undefined ? {} : { index: arg.index }), record });
      }
    } catch (error) {
      return unreadable(error, prepared.jobArguments.map((a) => a.id).join(', '));
    }
    const args = async (folders: JobFolders, stop: AbortSignal): Promise<string> => {
      const values: Record<string, string | readonly string[]> = { ...(await prepared.fill(folders, stop)) };
      const lists = new Map<string, string[]>();
      for (const input of inputs) {
        stop.throwIfAborted();
        if (input.index === undefined) {
          values[input.name] = await this.copyInput(input.record, folders, input.name, stop);
          continue;
        }
        const list = lists.get(input.name) ?? [];
        lists.set(input.name, list);
        values[input.name] = list;
        list.push(await this.copyInput(input.record, folders, input.name, stop, input.index));
      }
      return `${JSON.stringify(values, null, 2)}\n`;
    };
    const full: JobStart = { ...start, args };
    // Past the route's bound nothing more is begun: the caller has been answered `timeout` (R16).
    if (bound?.signal.aborted === true)
      return { status: OK, body: { ok: false, reason: 'timeout', detail: (bound.signal.reason as Error).message } };
    const started =
      prepared.resume === undefined
        ? await this.props.runner.start(full, bound)
        : await this.props.runner.resume(full, prepared.resume, bound);
    // A start the daemon's stop overtook is answered as every route is once the daemon is stopping (R32's 503).
    if (!started.ok && started.reason === 'stopping')
      return { status: UNAVAILABLE, body: { error: started.detail, reason: 'stopping' } };
    return { status: OK, body: started };
  }

  /**
   * R15's copy: each file of `record`'s outputs, from its sealed `out/` into a fresh `<in>/<name>/` — for the job at
   * `index` of a `jobs` argument (R15a), `<in>/<name>/<index>/`, named `<name>[<index>]` —, following no link
   * in the job's folder (jobs/folder.ts), its size checked against the record, within JOB_INPUT_COPY_MS, at which the
   * copy is stopped where it is, as it is at once when `stop` (the job's stop, R20) is aborted; answers the folder. A
   * link is thrown as JobFolderRefused, a stop as its reason, anything else named by the argument.
   */
  private async copyInput(
    record: JobRecord,
    folders: JobFolders,
    argument: string,
    stop: AbortSignal,
    index?: number,
  ): Promise<string> {
    const name = index === undefined ? argument : `${argument}[${String(index)}]`;
    const sealed = join(this.props.store.recordDir(record.channel, record.id), 'out');
    const bound = new AbortController();
    const timer = setTimeout(() => {
      bound.abort(
        new Error(`argument ${name}: the copy of job ${record.id}'s output passed ${String(JOB_INPUT_COPY_MS)} ms`),
      );
    }, JOB_INPUT_COPY_MS);
    try {
      return await (this.props.copy ?? copyIntoJob)(
        folders,
        index === undefined ? argument : join(argument, String(index)),
        sealed,
        record.outputs ?? [],
        AbortSignal.any([bound.signal, stop]),
        `job ${record.id}'s`,
      );
    } catch (error) {
      // A link met is reported as itself, even as a stop arrives, and only the stop's own abort is its reason: any
      // other failure is named, so the runner logs it (the evening review's R1-RELIABILITY-001).
      if (error instanceof JobFolderRefused) throw error;
      if (stop.aborted && error === stop.reason) throw error;
      if (bound.signal.aborted) throw bound.signal.reason;
      throw new Error(`argument ${name}: ${(error as Error).message}`, { cause: error });
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * `GET /agent/v1/jobs/<id>[?waitMs=]` (R24): the public fields, at once or once the job ends or the bound passes. A
   * `waitMs` that is not a whole number of 1..240000 is a 400.
   */
  async status(caller: JobCaller, id: string, waitMs: string | null): Promise<JobAnswer> {
    let bound: number | undefined;
    if (waitMs !== null) {
      bound = Number(waitMs);
      if (!WAIT_MS_PATTERN.test(waitMs) || bound > MAX_WAIT_MS)
        return {
          status: BAD_REQUEST,
          body: { error: `waitMs must be a whole number of 1..${String(MAX_WAIT_MS)}`, reason: 'bad_request' },
        };
    }
    return this.answer(caller, id, async () => {
      const found =
        bound === undefined
          ? await this.props.runner.find(caller.channel, id)
          : await this.props.runner.wait(caller.channel, id, bound);
      return found === undefined ? unknown(id) : publicJob(found);
    });
  }

  /**
   * `POST /agent/v1/jobs/<id>/cancel` (R25): its stop asked as R20 stops one, which ends it `cancelled`, and the job
   * answered at once as it then is; a wait answers its end. (The implementing agent's reading: R32 bounds the SDK's
   * cancel at its `requestTimeoutMs`, so the route does not hold the answer for R20's 15,000 ms.) A job that has
   * ended is answered as it is, nothing changed.
   */
  async cancel(caller: JobCaller, id: string): Promise<JobAnswer> {
    return this.answer(caller, id, async () => {
      this.props.runner.cancel(id);
      const after = await this.props.runner.find(caller.channel, id);
      return after === undefined ? unknown(id) : publicJob(after);
    });
  }

  /** `POST /agent/v1/jobs/<id>/discard` (R30). */
  async discard(caller: JobCaller, id: string): Promise<JobAnswer> {
    return this.answer(caller, id, async (): Promise<JobDiscarded> => this.props.runner.discard(caller.channel, id));
  }

  /**
   * `POST /agent/v1/jobs/<id>/collect` (R29): only a `succeeded` job that is not discarded, its arguments read back
   * as it was started with them (else `job_unreadable`), then the caller's collect from its sealed `out/`. A second
   * collect copies again.
   */
  async collect(caller: JobCaller, id: string): Promise<JobAnswer> {
    return this.answer(caller, id, async (record) => {
      if (record.discarded) return { ok: false, reason: 'invalid_arguments', detail: `job ${id} is discarded` };
      if (record.state !== 'succeeded')
        return {
          ok: false,
          reason: 'invalid_arguments',
          detail: `job ${id} is ${record.state}: only a succeeded job is collected`,
        };
      const args = await this.props.store.readArguments(record);
      return caller.collect(record, args, join(this.props.store.recordDir(record.channel, record.id), 'out'));
    });
  }

  /** `POST /v1/jobs/<id>/cancel` (R25): the control credential's, for any channel's job, answered as the agent's is. */
  async controlCancel(id: string): Promise<JobAnswer> {
    try {
      const record = await this.props.runner.findAny(id);
      if (record === undefined) return { status: OK, body: unknown(id) };
      this.props.runner.cancel(id);
      const after = await this.props.runner.findAny(id);
      return { status: OK, body: publicJob(after ?? record) };
    } catch (error) {
      return unreadable(error, id);
    }
  }

  /**
   * The caller's own job, its grant checked (R24), then `then`'s answer; a record that does not parse is answered
   * `job_unreadable` (R18, already logged by the store).
   */
  private async answer(
    caller: JobCaller,
    id: string,
    then: (record: JobRecord) => Promise<PublicJob | JobRefusal | JobDiscarded | JobCollected>,
  ): Promise<JobAnswer> {
    try {
      const record: JobRecord | undefined = await this.props.runner.find(caller.channel, id);
      if (record === undefined || !caller.granted(record.module, record.command))
        return { status: OK, body: unknown(id) };
      return { status: OK, body: await then(record) };
    } catch (error) {
      return unreadable(error, id);
    }
  }
}

/** A record that does not parse, answered `job_unreadable`; anything else thrown. */
function unreadable(error: unknown, id: string): JobAnswer {
  if (!(error instanceof JobRecordUnreadable)) throw error;
  return { status: OK, body: { ok: false, reason: 'job_unreadable', detail: `job ${id}'s record is unreadable` } };
}

/** The start route's answer at its bound (R16). */
export interface StartTimedOut {
  readonly status: typeof OK;
  readonly body: { readonly ok: false; readonly reason: 'timeout'; readonly detail: string };
}

/**
 * R16's own bound on `POST /agent/v1/jobs` (Answered 12): `run`'s answer, or, when it has none within 100,000 ms of
 * this call, `{ok: false, reason: "timeout", detail}` naming `names`, logged `job.start_timeout` at error with the job's
 * id once the runner has made one (else null). `run` is given the bound: aborted then, its reason the detail, so that
 * nothing more is begun and the runner gives back what it holds (JobRunner.begin). A failure of `run` after the answer
 * is logged `job.start_failed`, since no answer can carry it.
 */
export async function boundedJobStart<T>(
  logger: Logger,
  names: { readonly module: string; readonly command: string },
  run: (bound: StartBound) => Promise<T>,
): Promise<T | StartTimedOut> {
  const controller = new AbortController();
  let job: string | null = null;
  const bound: StartBound = {
    signal: controller.signal,
    named: (id) => {
      job = id;
    },
  };
  const running = run(bound);
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<StartTimedOut>((resolve) => {
    timer = setTimeout(() => {
      const detail = `the start of ${names.module}/${names.command} was not answered in ${START_ANSWER_MS.toLocaleString('en-US')} ms`;
      const error = new Error(detail);
      controller.abort(error);
      // An error line carries its error (log.ts): the detail, beside the build notes' fields.
      logger.error('job.start_timeout', {
        job,
        module: names.module,
        command: names.command,
        ms: START_ANSWER_MS,
        error,
      });
      running.catch((error: unknown) => {
        logger.error('job.start_failed', { job, module: names.module, command: names.command, error });
      });
      resolve({ status: OK, body: { ok: false, reason: 'timeout', detail } });
    }, START_ANSWER_MS);
  });
  try {
    return await Promise.race([running, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}
