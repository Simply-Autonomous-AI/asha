// A set written during the run for a gap (docs/plans/archive/model-training-team.md R32, the owner's Answered 21; its build
// notes "The director", unit 5's "a new set"), read from the ledger: whether the last verdict's gap writes a set, and
// where that set stands — the gap's line screened against the training set, the set written, reviewed and frozen as
// `writing.ts` does it, the base's three readings, the band, the best iteration's one reading, and the join; or why
// nothing joins. Pure: `gapStep` names the step, the turns do it, one a delivery. The readings this file makes where
// the notes are silent are the plan's Answered 57, the lead's call under the owner's 2026-11-26 instruction.

import type { FrozenEvent, JobEvent, LedgerEvent, VerdictEvent } from './ledger.js';
import { readingJob, readingStep, type ReadingStep } from './readings.js';
import type { SetReading } from './sets.js';
import type { Spec } from './spec.js';
import { hunterGap, HUNTER, ONE_AN_ITERATION } from './hunt.js';
import { bestIteration } from './stall.js';
import { targetTexts, writingStep, writtenKey, type SetToWrite, type WritingStep } from './writing.js';

/** The base's readings of a new set (R32: "as `parity` does"). */
export const BASE_READINGS = 3;
/** A gap set's measure, its objective's (R32: `behaviour.pass-pct` on that set, `above` the base's median on it). */
export const GAP_MEASURE = 'behaviour.pass-pct';

/** One reading of a gap set: by the base (iteration 0) or by the best iteration's kept files. */
interface GapReading {
  readonly step: 'reading';
  readonly iteration: number;
  readonly set: SetReading;
  readonly frozen: FrozenEvent;
  readonly reading: number;
  readonly at: ReadingStep;
}

/** The step a gap is at; null when the last verdict's gap writes nothing or is settled. */
export type GapStep =
  | { readonly step: 'bound'; readonly id: string; readonly tried: number }
  | { readonly step: 'screen'; readonly id: string; readonly line: string }
  | { readonly step: 'writing'; readonly set: SetToWrite; readonly at: WritingStep }
  | (GapReading & { readonly id: string; readonly sized: boolean })
  | { readonly step: 'outside'; readonly id: string; readonly median: number; readonly band: readonly [number, number] }
  | {
      readonly step: 'join';
      readonly id: string;
      readonly line: string;
      readonly frozen: FrozenEvent;
      readonly median: number;
    };

/** A gap set's id, `gap-<n>`, from 1. */
const gapId = (n: number): string => `gap-${String(n)}`;

/**
 * A gap set's id: matches "gap-1" and "gap-12", not "gap-0", "gap-01" or "gaps". Tester:
 * https://regex101.com/?regex=%5Egap-%5B1-9%5D%5Cd*%24&testString=gap-1%0Agap-12%0Agap-0%0Agap-01%0Agaps
 */
const GAP_ID = /^gap-[1-9]\d*$/;

/** The gap sets tried during the run (R32's count toward `maxNewSets`): every gap id a `gap` or `frozen` event names. */
export function gapsTried(events: readonly LedgerEvent[]): number {
  const ids = events.flatMap((e) => ((e.event === 'gap' || e.event === 'frozen') && GAP_ID.test(e.set) ? [e.set] : []));
  return new Set(ids).size;
}

/**
 * Whether iteration `n`'s gap is settled: a `gap` event of it, or an objective it made join; the line a second gap of
 * the iteration is recorded with settles nothing (R32).
 */
const settled = (events: readonly LedgerEvent[], n: number): boolean =>
  events.some(
    (e) =>
      (e.event === 'gap' && e.iteration === n && e.outcome !== ONE_AN_ITERATION) ||
      (e.event === 'objective' && typeof e.from === 'object' && 'iteration' in e.from && e.from.iteration === n),
  );

/**
 * The gap of `verdict`'s iteration and who named it (R32): the analyst's when it named one, else the defect-hunter's
 * (`hunt.ts`); undefined when neither did.
 */
export function gapLine(
  events: readonly LedgerEvent[],
  verdict: VerdictEvent,
): { readonly line: string; readonly by: string } | undefined {
  if (verdict.gap !== undefined) return { line: verdict.gap, by: 'analyst' };
  const hunter = hunterGap(events, verdict.iteration);
  return hunter === null ? undefined : { line: hunter, by: HUNTER };
}

/** The gap set written for iteration `n`'s gap: the specification's `evals.gap`, its target's texts and the line. */
function gapSetOf(spec: Spec, id: string, n: number, line: string): SetToWrite {
  const { gap } = spec.evals;
  if (gap === null) throw new Error('the specification gives no gap set a target');
  const { target } = gap;
  const named = 'write' in target ? spec.evals.write.find((w) => w.id === target.write) : target.files;
  if (named === undefined) throw new Error('the gap names a set to write the specification does not');
  const owner = 'write' in target ? target.write : id;
  return {
    how: 'gap',
    id,
    kind: 'behaviour',
    iteration: n,
    items: gap.items,
    minItems: gap.minItems,
    mix: gap.mix,
    maxChangedPct: null,
    supplied: null,
    // A gap's files of its own are the intake's slot `gap` when left to it; a target's, its own id's (R36).
    texts: [
      ...targetTexts(owner, named, 'write' in target ? target.write : 'gap'),
      { name: `gaps/${id}/gap.txt`, what: 'gap', from: { text: line } },
    ],
  };
}

/** The set reading of a gap set, `behaviour`, served, with no `defects` until it joins (R16, R32). */
const gapReading = (key: string, readings: number): SetReading => ({
  set: key,
  kind: 'behaviour',
  runtime: 'served',
  readings,
  defects: false,
});

/** The next step of one reading of the gap set `key`, or null when it is taken. */
function readingAt(
  events: readonly LedgerEvent[],
  key: string,
  frozen: FrozenEvent,
  of: { readonly iteration: number; readonly reading: number; readonly readings: number },
  chatTimeoutMs: number,
): GapReading | null {
  const set = gapReading(key, of.readings);
  const at = readingStep(
    events,
    { iteration: of.iteration, set: key, reading: of.reading },
    set,
    frozen.items,
    chatTimeoutMs,
  );
  return at === null ? null : { step: 'reading', iteration: of.iteration, set, frozen, reading: of.reading, at };
}

/** The median of the base's three readings of `GAP_MEASURE` on `key`, from their `score` jobs. */
function baseMedian(events: readonly LedgerEvent[], key: string): number {
  const xs = Array.from({ length: BASE_READINGS }, (_, i) => {
    const job: JobEvent | undefined = readingJob(events, { iteration: 0, set: key, reading: i + 1 }, 'score');
    const x = job?.numbers?.[`${GAP_MEASURE}@${key}`];
    if (x === undefined) throw new Error(`the base's reading ${String(i + 1)} of ${key} has no ${GAP_MEASURE}`);
    return x;
  });
  return [...xs].sort((a, b) => a - b)[1] as number;
}

/**
 * Where the last verdict's gap stands (R32), or null: no gap was named, the iteration met every objective (its gap
 * writes no set), the specification gives a gap set no target, or the gap is settled. At the bound of `maxNewSets`
 * the step is `bound`; otherwise the line's `screen` against the training set, the writing, the base's three readings,
 * then either `outside` the band or, the best's one reading taken when the best is not the base, the join.
 */
export function gapStep(spec: Spec, events: readonly LedgerEvent[], chatTimeoutMs: number): GapStep | null {
  const verdict = events.findLast((e): e is VerdictEvent => e.event === 'verdict');
  const line = verdict === undefined ? undefined : gapLine(events, verdict)?.line;
  const { gap } = spec.evals;
  if (verdict === undefined || line === undefined || verdict.missed.length === 0 || gap === null) return null;
  const n = verdict.iteration;
  if (settled(events, n)) return null;
  // The screen of the line names the set it is for, so the id stays the set's from its first step.
  const screened = events.find(
    (e): e is JobEvent =>
      e.event === 'job' && e.iteration === n && e.block === 'screen' && e.of !== undefined && GAP_ID.test(e.of),
  );
  if (screened === undefined) {
    const tried = gapsTried(events);
    const next = gapId(tried + 1);
    return tried >= spec.evals.maxNewSets ? { step: 'bound', id: next, tried } : { step: 'screen', id: next, line };
  }
  const id = screened.of as string;
  const set = gapSetOf(spec, id, n, line);
  const writing = writingStep(events, set);
  if (writing !== null) return { step: 'writing', set, at: writing };
  const key = writtenKey(set);
  const frozen = events.find((e): e is FrozenEvent => e.event === 'frozen' && `${e.set}.${String(e.version)}` === key);
  if (frozen === undefined) throw new Error(`the gap set ${key} has no frozen event`);
  const bases = Array.from({ length: BASE_READINGS }, (_, i) =>
    readingAt(events, key, frozen, { iteration: 0, reading: i + 1, readings: BASE_READINGS }, chatTimeoutMs),
  );
  const base = bases.find((s): s is GapReading => s !== null);
  if (base !== undefined) return { ...base, id, sized: base.reading === 1 && base.at.step === 'serve' };
  const median = baseMedian(events, key);
  const [least, most] = gap.basePassPct;
  if (median < least || median > most) return { step: 'outside', id, median, band: gap.basePassPct };
  const best = bestIteration(events);
  const theBest =
    best === 0 ? null : readingAt(events, key, frozen, { iteration: best, reading: 1, readings: 1 }, chatTimeoutMs);
  return theBest === null ? { step: 'join', id, line, frozen, median } : { ...theBest, id, sized: false };
}
