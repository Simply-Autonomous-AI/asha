// One reading of one frozen set, as the ledger says where it stands (docs/plans/archive/model-training-team.md R10, R15, R16,
// R25, R33, R34): an `mlx` kind is one `measure` job; a `served` kind is a serve of the quantised file, its collection
// in chunks, a `score` job, the run model's removal, and `defects` when the set is in force and of a kind it covers —
// R25's posts of one reading of one set. Pure: `readingStep` names the next step, the turns do it, one a delivery.
// Every event of a reading carries its iteration, its set's key and which reading it is (the plan's Answered 52).

import { chunksOf, type Chunk } from './collect.js';
import type { JobEvent, LedgerEvent, ServedEvent } from './ledger.js';
import type { SetReading } from './sets.js';

/** The step a reading of a set is at, or null once it is taken. */
export type ReadingStep =
  | { readonly step: 'measure' }
  | { readonly step: 'serve' }
  | { readonly step: 'collect'; readonly chunk: Chunk; readonly served: ServedEvent; readonly collectedTo: number }
  | { readonly step: 'score'; readonly served: ServedEvent }
  | { readonly step: 'remove'; readonly served: ServedEvent }
  | { readonly step: 'defects'; readonly score: string };

/** Which reading of which set an event is of. */
interface Of {
  readonly iteration: number;
  readonly set: string;
  readonly reading: number;
  /** A sweep's arm, from 0; absent for an iteration of one change and for every reading outside an iteration's own. */
  readonly arm?: number;
}

const isOf = (
  e: { readonly iteration?: number; readonly set?: string; readonly reading?: number; readonly arm?: number },
  of: Of,
): boolean => e.iteration === of.iteration && e.set === of.set && e.reading === of.reading && e.arm === of.arm;

/** The job of `block` this reading recorded, if any. */
export function readingJob(events: readonly LedgerEvent[], of: Of, block: string): JobEvent | undefined {
  return events.find(
    (e): e is JobEvent =>
      e.event === 'job' &&
      e.block === block &&
      e.iteration === of.iteration &&
      e.of === of.set &&
      e.reading === of.reading &&
      e.arm === of.arm,
  );
}

/**
 * The transcripts file of a reading, a name of the space `measure`: `transcripts/3-select.0-1.jsonl`, and a sweep's
 * arm's `transcripts/3-select.0-1-arm-2.jsonl`.
 */
export const transcriptsName = (of: Of): string => {
  const arm = of.arm === undefined ? '' : `-arm-${String(of.arm)}`;
  return `transcripts/${String(of.iteration)}-${of.set}-${String(of.reading)}${arm}.jsonl`;
};

/**
 * Where one reading of `set` stands (R34): for an `mlx` kind, its `measure` job; for a `served` kind, its serve (the
 * last `served` event of the reading, a void one followed by another), the first chunk no `collected` event after that
 * serve covers — a run continued after that serve served again (R24) — its `score` job, its removal, then `defects`
 * when the set has it. Null once it is all recorded.
 */
export function readingStep(
  events: readonly LedgerEvent[],
  of: Of,
  set: SetReading,
  items: number,
  chatTimeoutMs: number,
): ReadingStep | null {
  if (set.runtime === 'mlx') return readingJob(events, of, 'measure') === undefined ? { step: 'measure' } : null;
  const score = readingJob(events, of, 'score');
  const servedAt = events.findLastIndex((e) => e.event === 'served' && isOf(e, of));
  const served = events[servedAt] as ServedEvent | undefined;
  if (score === undefined) {
    // R24: a run continued after this serve is collected after a serve of its own, from the set's first chunk.
    const continued = events.slice(servedAt + 1).some((e) => e.event === 'continued');
    if (served === undefined || continued) return { step: 'serve' };
    const collectedTo = events
      .slice(servedAt)
      .reduce((to, e) => (e.event === 'collected' && isOf(e, of) ? Math.max(to, e.to) : to), 0);
    const chunk = chunksOf(items, chatTimeoutMs).find((c) => c.from > collectedTo);
    return chunk === undefined ? { step: 'score', served } : { step: 'collect', chunk, served, collectedTo };
  }
  if (served === undefined) throw new Error(`the score job of ${of.set} reading ${String(of.reading)} has no serve`);
  if (!events.some((e) => e.event === 'removed' && isOf(e, of))) return { step: 'remove', served };
  return set.defects && readingJob(events, of, 'defects') === undefined ? { step: 'defects', score: score.job } : null;
}
