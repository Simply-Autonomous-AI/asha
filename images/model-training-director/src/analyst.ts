// An iteration's verdict (docs/plans/archive/model-training-team.md R3a, R3c, R13, R16; its build notes "The director", unit 5;
// the answer forms' `analyst`): the numbers its readings recorded, its met and missed objectives over those in force,
// whether it is better than the best, the finding its change made against its parent, and its hours; and the analyst's
// answer, `CAUSE <one line>` optionally followed by `GAP <one line>`. Pure.

import type { FormRead } from './consults.js';
import type { JobEvent, LedgerEvent, PreregistrationEvent, VerdictEvent } from './ledger.js';
import { verdictSplit } from './sets.js';
import {
  bestIteration,
  effectOf,
  isBetter,
  numbersOf,
  objectivesInForce,
  sweepVerdict,
  type Watched,
} from './stall.js';
import { findingKey, type Kind } from './vocabulary.js';

const SECONDS_AN_HOUR = 3_600;
/** The blocks whose jobs load a model on the GPU (the build notes' blocks); a served collection does too. */
const GPU_BLOCKS: ReadonlySet<string> = new Set(['parity', 'train', 'fuse', 'measure', 'influence']);
/** The blocks whose numbers are an iteration's readings. */
const READING_BLOCKS: ReadonlySet<string> = new Set(['measure', 'score', 'defects']);

/** The analyst's answer: the cause it names, and the gap, when it names one. */
export interface AnalystAnswer {
  readonly cause: string;
  readonly gap: string | null;
}

/**
 * The analyst's last lines (the answer forms): `CAUSE <one line>`, optionally followed by `GAP <one line>`; prose
 * above them is read for nothing. "CAUSE the rows taught the call" gives that cause and no gap.
 */
export function parseAnalyst(text: string): FormRead<AnalystAnswer> {
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
  const last = lines.at(-1) ?? '';
  const gap = last.startsWith('GAP ') ? last.slice('GAP '.length) : null;
  const causeLine = gap === null ? last : (lines.at(-2) ?? '');
  // Lines are trimmed, so a CAUSE or GAP with nothing after it does not start with the word and a space.
  if (!causeLine.startsWith('CAUSE '))
    return { ok: false, fault: 'the answer does not end CAUSE <one line>, optionally followed by GAP <one line>' };
  return { ok: true, value: { cause: causeLine.slice('CAUSE '.length), gap } };
}

/** Iteration `n`'s job events. */
const jobsOf = (events: readonly LedgerEvent[], n: number): readonly JobEvent[] =>
  events.filter((e): e is JobEvent => e.event === 'job' && e.iteration === n);

/** A number key's measure and set id: `tool-gate.score@select.0` gives `tool-gate.score` and `select`. */
function partsOf(key: string): { readonly measure: string; readonly set: string } {
  const at = key.lastIndexOf('@');
  const setKey = key.slice(at + 1);
  return { measure: key.slice(0, at), set: setKey.slice(0, setKey.lastIndexOf('.')) };
}

/** The numbers of the reading jobs among `jobs` of one arm (`undefined` for an iteration of one change). */
const readingNumbers = (jobs: readonly JobEvent[], arm: number | undefined): Readonly<Record<string, number>> =>
  Object.assign(
    {},
    ...jobs.filter((j) => READING_BLOCKS.has(j.block) && j.arm === arm).map((j) => j.numbers ?? {}),
  ) as Readonly<Record<string, number>>;

/**
 * Which arm stands for a sweep (R3a; Answered 48 and 63) and whether the sweep is better, by `sweepVerdict` over every
 * arm's numbers against the best's; an iteration of one change has no arm, and is better by `isBetter`.
 */
function standingOf(
  events: readonly LedgerEvent[],
  prereg: PreregistrationEvent,
  jobs: readonly JobEvent[],
): { readonly arm: number | undefined; readonly better: boolean } {
  const objectives = objectivesInForce(events);
  const best = numbersOf(events, bestIteration(events));
  if (prereg.sweep === null)
    return { arm: undefined, better: isBetter(objectives, readingNumbers(jobs, undefined), best) };
  const arms = Array.from({ length: prereg.sweep.arms }, (_, arm) => readingNumbers(jobs, arm));
  return sweepVerdict(prereg.sweep.over, objectives, arms, best);
}

/**
 * Iteration `n`'s verdict but its cause (R3a, R3c, R16): its readings' numbers — a sweep's, those of the arm that
 * stands for it (Answered 48), named in `arm`; met and missed over the objectives in force alone; better than the best
 * iteration's numbers — a sweep by `sweepVerdict`; the finding — the number that moved furthest beyond its threshold
 * against the parent's, the objectives' first and then `defects`', keyed by the change, the measure, the set and the
 * direction — or none, and none for a seed sweep, which changes nothing but chance; and its hours, every arm's jobs'
 * and collections', the GPU's those of the blocks that load a model and of the collections.
 */
export function verdictOf(events: readonly LedgerEvent[], n: number, at: string): Omit<VerdictEvent, 'cause'> {
  const prereg = events.find((e): e is PreregistrationEvent => e.event === 'preregistration' && e.iteration === n);
  if (prereg === undefined) throw new Error(`iteration ${String(n)} has no pre-registration`);
  const jobs = jobsOf(events, n);
  const { arm, better } = standingOf(events, prereg, jobs);
  const numbers = readingNumbers(jobs, arm);
  const objectives = objectivesInForce(events);
  const { met, missed } = verdictSplit(numbers, objectives);
  const thresholds = events.findLast((e) => e.event === 'thresholds')?.values ?? {};
  const keys = new Set(objectives.map((o) => `${o.measure}@${o.set}.${String(o.version)}`));
  const watched: Watched[] = [
    ...objectives.map((o) => ({ key: `${o.measure}@${o.set}.${String(o.version)}`, threshold: o.threshold })),
    ...Object.keys(numbers)
      .filter((k) => k.startsWith('defects.') && !keys.has(k) && thresholds[k] !== undefined)
      .map((k) => ({ key: k, threshold: thresholds[k] as number })),
  ];
  const effect = prereg.sweep?.over === 'seed' ? null : effectOf(watched, numbers, numbersOf(events, prereg.parent));
  const threshold = watched.find((w) => w.key === effect?.key)?.threshold;
  const finding =
    effect === null || threshold === undefined
      ? null
      : {
          id: `f-${String(n)}`,
          key: findingKey({
            kind: prereg.kind as Kind,
            target: prereg.target,
            ...partsOf(effect.key),
            direction: effect.direction,
          }),
          measure: effect.key,
          moved: effect.moved,
          threshold,
        };
  const collected = events.reduce(
    (sum, e) => (e.event === 'collected' && e.iteration === n ? sum + e.seconds / SECONDS_AN_HOUR : sum),
    0,
  );
  const hours = (pick: (j: JobEvent) => boolean): number =>
    jobs.filter(pick).reduce((sum, j) => sum + (j.hours ?? 0), collected);
  return {
    event: 'verdict',
    at,
    iteration: n,
    numbers,
    met,
    missed,
    better,
    finding,
    ...(arm === undefined ? {} : { arm }),
    wallClockHours: hours(() => true),
    gpuHours: hours((j) => GPU_BLOCKS.has(j.block)),
  };
}
