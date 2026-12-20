// The base's baseline after `parity` (docs/plans/archive/model-training-team.md R10, R28; its build notes "The director", unit
// 4): from the three readings of every frozen set, the base's medians (a `reading` of iteration 0, charged to nothing,
// R3c, its hours the readings' jobs' and collections'), each objective of the specification placed on its frozen set with its number resolved (an updated set's by
// `objectivesAfterUpdate`), and the thresholds of every number an objective names and of every number in points. Pure.

import type { FrozenEvent, JobEvent, LedgerEvent, ObjectiveEvent } from './ledger.js';
import { keyOf, PARITY_READINGS, preludeJobs } from './prelude.js';
import { frozenSets, objectivesAfterUpdate } from './sets.js';
import { MEASURES, type Spec } from './spec.js';
import { thresholdOf } from './stall.js';

type Objective = Spec['objectives'][number];

const SECONDS_AN_HOUR = 3_600;

/** A number key, `<measure>@<set>.<version>`, split at its last `@`. */
const split = (key: string): { readonly measure: string; readonly set: string } => {
  const at = key.lastIndexOf('@');
  return { measure: key.slice(0, at), set: key.slice(at + 1) };
};

const median = (xs: readonly number[]): number => [...xs].sort((a, b) => a - b)[1] as number;

/** Every number of the readings, by key, in the order the readings were taken: three for each. */
function readingsByKey(jobs: readonly JobEvent[]): ReadonlyMap<string, readonly number[]> {
  const byKey = new Map<string, number[]>();
  jobs.forEach((j) => {
    Object.entries(j.numbers ?? {}).forEach(([key, x]) => {
      byKey.set(key, [...(byKey.get(key) ?? []), x]);
    });
  });
  byKey.forEach((xs, key) => {
    if (xs.length !== PARITY_READINGS)
      throw new Error(`the base has ${String(xs.length)} readings of ${key}, not ${String(PARITY_READINGS)}`);
  });
  return byKey;
}

/** The threshold of `key` (R10), or null for a number not in points that no objective names (it decides nothing). */
function thresholdOfKey(
  key: string,
  xs: readonly number[],
  frozen: ReadonlyMap<string, FrozenEvent>,
  objectives: readonly Objective[],
): number | null {
  const { measure, set } = split(key);
  const f = frozen.get(set);
  if (f === undefined) throw new Error(`the reading ${key} is of no frozen set`);
  const unit = MEASURES.get(measure)?.unit;
  if (unit === undefined) throw new Error(`the reading ${key} is of no measure the engine has`);
  const named = objectives.find((o) => o.measure === measure && o.set === f.set);
  const noise = named?.noise ?? null;
  if (noise === null && unit !== 'points') {
    if (named !== undefined) throw new Error(`the objective ${measure} on ${f.set} has no noise, which R1 requires`);
    return null;
  }
  return thresholdOf(xs as [number, number, number], unit === 'points' ? f.items : null, noise);
}

/** The objective `o` of the specification placed on its frozen set (R28 for an updated set), its number resolved. */
function placed(
  at: string,
  o: Objective,
  update: boolean,
  medians: ReadonlyMap<string, number>,
  thresholds: ReadonlyMap<string, number>,
  versions: readonly number[],
): readonly ObjectiveEvent[] {
  const on = (v: number): string => `${o.measure}@${o.set}.${String(v)}`;
  const number = (map: ReadonlyMap<string, number>, v: number): number => {
    const x = map.get(on(v));
    if (x === undefined) throw new Error(`the base has no reading or threshold on ${on(v)}`);
    return x;
  };
  const t = o.target;
  const job = {
    measure: o.measure,
    set: o.set,
    compare: o.compare,
    value: 'value' in t ? t.value : null,
    offset: 'offset' in t ? t.offset : null,
    tolerance: 'tolerance' in t ? t.tolerance : null,
  };
  if (update)
    return objectivesAfterUpdate({
      at,
      objective: job,
      medians: [number(medians, 0), number(medians, 1)],
      thresholds: [number(thresholds, 0), number(thresholds, 1)],
    });
  const v = versions[0] as number;
  const m = number(medians, v);
  const value = job.value ?? (o.compare === 'within' ? m : m + (job.offset ?? 0));
  return [
    {
      event: 'objective',
      at,
      measure: o.measure,
      set: o.set,
      version: v,
      compare: o.compare,
      value,
      tolerance: o.compare === 'within' ? job.tolerance : null,
      threshold: number(thresholds, v),
      from: 'job',
    },
  ];
}

/** A written set's version: every set the team writes is version 1 (Answered 54). */
const WRITTEN_VERSION = 1;

/**
 * R10: the first written set of the specification, in its order, that gives `maxBasePassPct` and on whose version 1
 * the base's median `behaviour.pass-pct` (of `numbers`, the baseline's medians) is above it, strictly; null when none
 * is. The run then ends `stopped: preparation (<set> is too easy for the base)`.
 */
export function tooEasy(spec: Spec, numbers: Readonly<Record<string, number>>): string | null {
  const easy = spec.evals.write.find((w) => {
    if (w.maxBasePassPct === null) return false;
    const key = `behaviour.pass-pct@${w.id}.${String(WRITTEN_VERSION)}`;
    const median = numbers[key];
    if (median === undefined) throw new Error(`the base has no median ${key}, which parity reads on every written set`);
    return median > w.maxBasePassPct;
  });
  return easy?.id ?? null;
}

/**
 * The events that end `parity` (R10, R28), in order: the base's medians as a `reading` of iteration 0, with the hours
 * its readings took (`gpuHours` those of the `measure` jobs, which load the base); each objective placed; and the
 * thresholds, the last, which says `parity` is done.
 */
export function baselineEvents(at: string, spec: Spec, events: readonly LedgerEvent[]): readonly LedgerEvent[] {
  const readings = preludeJobs(events).filter((j) => ['measure', 'score', 'defects'].includes(j.block));
  const byKey = readingsByKey(readings);
  const medians = new Map([...byKey].map(([key, xs]) => [key, median(xs)]));
  const frozen = new Map(frozenSets(events).map((f) => [keyOf(f), f]));
  const thresholds = new Map(
    [...byKey].flatMap(([key, xs]) => {
      const t = thresholdOfKey(key, xs, frozen, spec.objectives);
      return t === null ? [] : [[key, t] as const];
    }),
  );
  const updated = new Set(spec.evals.update.map((u) => u.set));
  const versionsOf = (set: string): readonly number[] =>
    [...frozen.values()].filter((f) => f.set === set).map((f) => f.version);
  const objectives = spec.objectives.flatMap((o) =>
    placed(at, o, updated.has(o.set), medians, thresholds, versionsOf(o.set)),
  );
  // A served reading's collection is the director's own, and loads the base on the GPU: its seconds count in both.
  const collected = events.reduce(
    (sum, e) => (e.event === 'collected' && e.iteration === 0 ? sum + e.seconds / SECONDS_AN_HOUR : sum),
    0,
  );
  const hours = (blocks: readonly string[]): number =>
    readings.filter((j) => blocks.includes(j.block)).reduce((sum, j) => sum + (j.hours ?? 0), collected);
  return [
    {
      event: 'reading',
      at,
      iteration: 0,
      numbers: Object.fromEntries(medians),
      wallClockHours: hours(['measure', 'score', 'defects']),
      gpuHours: hours(['measure']),
    },
    ...objectives,
    { event: 'thresholds', at, values: Object.fromEntries(thresholds) },
  ];
}
