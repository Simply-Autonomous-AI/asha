// A listed application's running jobs, as the console's `app_job` frame reports them (docs/plans/archive/console-live-fields.md
// R4, R12): each change of a job's record the daemon's job runner makes is seen here, and a job of a listed module with
// progress is sent as `{app, job, step, total, end}` at most once every 2 seconds, the newest report waiting for its
// turn, `end` null; when the job ends, a last frame follows, at its turn too, whose `end` is the job's terminal state:
// `succeeded` at `step` equal to `total`, or how it failed or was stopped at the last step it reported (the lead's
// decision of 2026-12-04, the plan review's M6: a failed job is never drawn as done). Nothing but the module's id, the
// job's opaque id, the two counts and the state is read from the record: never its arguments, its files or its output.
// `current` is each job's newest frame, for a session that starts while it runs (the plan review's M3).

import type { JobState } from '../jobs/record.js';
import type { Logger } from '../log.js';
import { appJobOk, type JobEnd } from './app-frames.js';
import type { RelayClock } from './relay-socket.js';

/** R4: the least time between two frames of one job. */
export const APP_JOB_EVERY_MS = 2_000;

/** The fields of a job's record this reads. */
export interface JobView {
  readonly id: string;
  readonly module: string;
  readonly state: JobState;
  readonly progress: { readonly step: number; readonly of: number } | null;
}

/** One job's progress as the frame carries it (R4). */
export interface AppJob {
  readonly app: string;
  readonly job: string;
  readonly step: number;
  readonly total: number;
  /** Null while the job runs; how it ended in its last frame. */
  readonly end: JobEnd | null;
}

interface Tracked {
  lastAt: number;
  /** The newest frame offered: the one sent, or the one waiting for its turn. */
  newest: AppJob;
  pending: { readonly frame: AppJob; readonly last: boolean } | undefined;
  cancel: (() => void) | undefined;
}

export interface AppJobsDeps {
  readonly clock: Pick<RelayClock, 'now' | 'schedule'>;
  readonly logger: Logger;
  /** Whether a module is a listed application now. */
  readonly listed: (module: string) => boolean;
  /** One frame for every session the relay may send it to. */
  readonly send: (frame: AppJob) => void;
}

function running(state: JobState): state is 'starting' | 'running' {
  return state === 'starting' || state === 'running';
}

/** The jobs of listed applications, each held to one frame every 2 seconds (R4). */
export class AppJobs {
  private readonly jobs = new Map<string, Tracked>();
  private stopped = false;

  constructor(private readonly deps: AppJobsDeps) {}

  /** A job's record changed. */
  seen(job: JobView): void {
    if (this.stopped) return;
    const tracked = this.jobs.get(job.id);
    if (running(job.state)) {
      if (job.progress === null || !this.deps.listed(job.module)) return;
      const frame = { app: job.module, job: job.id, step: job.progress.step, total: job.progress.of, end: null };
      if (!appJobOk({ k: 'app_job', ...frame })) {
        this.deps.logger.error('cloud.app_job_dropped', {
          module: job.module,
          reason: 'invalid',
          error: new Error(`a job of module ${job.module} reported progress the app_job frame cannot carry`),
        });
        return;
      }
      this.offer(job.id, tracked, frame, false);
      return;
    }
    // Ended: a job that was reported closes with its state, at its total when it succeeded and at the last step it
    // reported otherwise; one that never was has nothing to close.
    if (tracked === undefined || tracked.newest.end !== null) return;
    const { total, step } = tracked.newest;
    const end = job.state;
    this.offer(job.id, tracked, { ...tracked.newest, step: end === 'succeeded' ? total : step, end }, true);
  }

  /** Each tracked job's newest frame, its last one where it ended and that has not left yet. */
  current(): readonly AppJob[] {
    return [...this.jobs.values()].map((each) => each.newest);
  }

  /** Every waiting frame dropped, and nothing more sent: the relay's stop. */
  stop(): void {
    this.stopped = true;
    this.jobs.forEach((each) => each.cancel?.());
    this.jobs.clear();
  }

  private offer(id: string, tracked: Tracked | undefined, frame: AppJob, last: boolean): void {
    const now = this.deps.clock.now();
    if (tracked === undefined) {
      this.jobs.set(id, { lastAt: now, newest: frame, pending: undefined, cancel: undefined });
      this.deps.send(frame);
      return;
    }
    if (tracked.pending?.last === true) return;
    tracked.newest = frame;
    if (tracked.cancel === undefined && now - tracked.lastAt >= APP_JOB_EVERY_MS) {
      this.sent(id, tracked, frame, last, now);
      return;
    }
    tracked.pending = { frame, last };
    tracked.cancel ??= this.deps.clock.schedule(
      () => {
        tracked.cancel = undefined;
        const pending = tracked.pending;
        tracked.pending = undefined;
        if (pending !== undefined && !this.stopped)
          this.sent(id, tracked, pending.frame, pending.last, this.deps.clock.now());
      },
      tracked.lastAt + APP_JOB_EVERY_MS - now,
    );
  }

  private sent(id: string, tracked: Tracked, frame: AppJob, last: boolean, now: number): void {
    tracked.lastAt = now;
    if (last) this.jobs.delete(id);
    this.deps.send(frame);
  }
}
