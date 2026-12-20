// Resuming a job across a daemon's stop (docs/plans/archive/model-training-team.md R4; the plan's Answered 55, the lead's call
// under the owner's 2026-11-26 instruction). The ledger is the director's only state, so a job's start is a ledger
// line of its own, `started`, appended once the scheduler answers it: a block, its job and the sha256 of the arguments
// it was started with. A step re-entered after a stop finds its started job as the last of the `started` lines at the
// ledger's end — every step appends its own event once its job ends, so a start no event followed is the step in
// hand's — and waits on that job instead of starting another (`runBlock`'s `adopt`): a succeeded job is taken as it
// is, so no completed block is run again, and an `interrupted` one is started again with `resume` when its command is
// resumable and afresh otherwise. A started line of another block, or of other arguments — a consult asked again
// since may have changed what a step gives its job — is not the step's, and the step starts its job afresh.

import { createHash } from 'node:crypto';

import type { JobClient } from './director.js';
import type { LedgerEvent, StartedEvent } from './ledger.js';

/** The sha256 of a job's arguments as the director passes them, in their order (R4's match of a start to its step). */
export function argumentsDigest(args: Readonly<Record<string, unknown>>): string {
  return createHash('sha256').update(JSON.stringify(args)).digest('hex');
}

/**
 * The job a daemon's stop left in hand for a step about to start `block` with arguments of sha256 `digest`: the last
 * of the `started` lines that end the ledger, when it is of that block and those arguments; else null.
 */
export function openStart(events: readonly LedgerEvent[], block: string, digest: string): string | null {
  const last = events.findLastIndex((e) => e.event !== 'started');
  const open = events.slice(last + 1).findLast((e): e is StartedEvent => e.event === 'started');
  return open?.block === block && open.arguments === digest ? open.job : null;
}

/** `jobs` with each start the scheduler answers recorded by `record` before it is waited on (R4). */
export function recording(jobs: JobClient, record: (job: string) => Promise<void>): JobClient {
  return {
    start: async (body) => {
      const answer = await jobs.start(body);
      if (answer.ok) await record(answer.job);
      return answer;
    },
    status: (job) => jobs.status(job),
    wait: (job, waitMs) => jobs.wait(job, waitMs),
    cancel: (job) => jobs.cancel(job),
    collect: (job) => jobs.collect(job),
    discard: (job) => jobs.discard(job),
  };
}
