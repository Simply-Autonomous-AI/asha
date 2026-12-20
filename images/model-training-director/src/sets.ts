// The sets a run reads, and when (docs/plans/archive/model-training-team.md R2, R10, R16, R28; A1's director half, A31's
// update half, A41): which frozen sets are in force and which are reported; what `parity`, an iteration and the
// release check each read; an iteration's met and missed objectives, over the objectives in force alone; where an
// updated set's objective stands after `parity`; and the check at an iteration's start that the specification and every
// frozen set are what the ledger recorded. Pure but for `iterationStartFault`, which reads each frozen set's job.

import type { JobClient } from './director.js';
import type { FrozenEvent, LedgerEvent, ObjectiveEvent } from './ledger.js';
import type { Compare } from './spec.js';
import { numbersOf, objectivesInForce } from './stall.js';

/** A set's key, `<id>.<version>`, as a number key names it: `select.0`. */
const setKey = (s: { readonly set: string; readonly version: number }): string => `${s.set}.${String(s.version)}`;

/** A number key of an objective, `<measure>@<set>.<version>`. */
const numberKey = (o: ObjectiveEvent): string => `${o.measure}@${setKey(o)}`;

/** How a kind is measured (the build notes' "The measures"): through a run model, or by the `measure` block. */
const RUNTIME: Readonly<Record<string, 'served' | 'mlx'>> = {
  'tool-gate': 'served',
  behaviour: 'served',
  'function-calling': 'served',
  'loop-gate': 'mlx',
};

/** R10: `parity` reads every frozen set this many times; every later stage once. */
const PARITY_READINGS = 3;

/** The kinds `defects` is computed for (R15, R16). */
const DEFECT_KINDS: ReadonlySet<string> = new Set(['tool-gate', 'behaviour']);

/** The run's frozen sets, in the ledger's order. */
export function frozenSets(events: readonly LedgerEvent[]): readonly FrozenEvent[] {
  return events.filter((e): e is FrozenEvent => e.event === 'frozen');
}

/** The sets the objectives in force name, by key (R16). */
export function inForceOf(events: readonly LedgerEvent[]): ReadonlySet<string> {
  return new Set(objectivesInForce(events).map(setKey));
}

/** One set to read at a stage: how often, how, and whether `defects` follows each reading. */
export interface SetReading {
  readonly set: string;
  readonly kind: string;
  readonly runtime: 'served' | 'mlx';
  readonly readings: number;
  readonly defects: boolean;
}

/**
 * What a stage reads (R10, R16): at `parity`, every frozen set three times, `defects` for each in force of kind
 * `tool-gate` or `behaviour`; at an iteration, the sets in force once, `defects` likewise; at the release check, the
 * reported sets — frozen and named by no objective in force — once, with no `defects`. A kind with no runtime is a
 * defect of the ledger and throws.
 */
export function readingsAt(
  stage: 'parity' | 'iteration' | 'release',
  frozen: readonly FrozenEvent[],
  inForce: ReadonlySet<string>,
): readonly SetReading[] {
  const chosen = frozen.filter((f) => {
    if (stage === 'parity') return true;
    return stage === 'iteration' ? inForce.has(setKey(f)) : !inForce.has(setKey(f));
  });
  return chosen.map((f) => {
    const runtime = RUNTIME[f.kind];
    if (runtime === undefined)
      throw new Error(`the frozen set ${setKey(f)} is of kind ${f.kind}, which no block reads`);
    return {
      set: setKey(f),
      kind: f.kind,
      runtime,
      readings: stage === 'parity' ? PARITY_READINGS : 1,
      defects: inForce.has(setKey(f)) && DEFECT_KINDS.has(f.kind),
    };
  });
}

/** The sets in force whose measures the release check takes again from the fused safetensors alone (R16). */
export function fusedRecheckSets(frozen: readonly FrozenEvent[], inForce: ReadonlySet<string>): readonly string[] {
  return frozen.filter((f) => inForce.has(setKey(f)) && RUNTIME[f.kind] === 'mlx').map(setKey);
}

/** Whether `x` meets `o` (R1's comparisons). */
export function meets(o: ObjectiveEvent, x: number): boolean {
  return COMPARE[o.compare](x, o);
}

const COMPARE: Readonly<Record<Compare, (x: number, o: ObjectiveEvent) => boolean>> = {
  above: (x, o) => x > o.value,
  'at least': (x, o) => x >= o.value,
  'at most': (x, o) => x <= o.value,
  within: (x, o) => Math.abs(x - o.value) <= (o.tolerance ?? 0),
};

/**
 * An iteration's met and missed objectives, by number key, over the objectives in force alone, so that no reported
 * set's number is ever in either (R16). An objective with no number is a defect of the readings and throws.
 */
export function verdictSplit(
  numbers: Readonly<Record<string, number>>,
  objectives: readonly ObjectiveEvent[],
): { readonly met: readonly string[]; readonly missed: readonly string[] } {
  const judged = objectives.map((o) => {
    const key = numberKey(o);
    const x = numbers[key];
    if (x === undefined) throw new Error(`the iteration has no number on ${key}, an objective in force`);
    return { key, met: meets(o, x) };
  });
  return { met: judged.filter((j) => j.met).map((j) => j.key), missed: judged.filter((j) => !j.met).map((j) => j.key) };
}

/**
 * The release candidate's numbers for its card (R16, R18): those on the objectives in force, and those on each
 * reported set, marked apart, from its verdict and every later reading of its files.
 */
export function releaseNumbers(
  events: readonly LedgerEvent[],
  candidate: number,
): {
  readonly inForce: Readonly<Record<string, number>>;
  readonly reported: Readonly<Record<string, number>>;
} {
  const numbers = numbersOf(events, candidate);
  const forced = inForceOf(events);
  const reportedKeys = new Set(
    frozenSets(events)
      .map(setKey)
      .filter((k) => !forced.has(k)),
  );
  const entries = Object.entries(numbers);
  const on = (sets: ReadonlySet<string>): Readonly<Record<string, number>> =>
    Object.fromEntries(entries.filter(([key]) => sets.has(key.slice(key.lastIndexOf('@') + 1))));
  return { inForce: on(forced), reported: on(reportedKeys) };
}

/** The job's objective on a set the specification has the team update (R1, R28), before it is placed. */
export interface UpdatedObjective {
  readonly measure: string;
  readonly set: string;
  readonly compare: Compare;
  /** The job's number, or null when the objective is on the base (`offset` or `tolerance` then given). */
  readonly value: number | null;
  readonly offset: number | null;
  readonly tolerance: number | null;
}

/**
 * Where an updated set's objective stands after `parity` (R28): on version 1, with the job's own comparison and number,
 * when the base finds version 1 no easier — its median there not better than on version 0, in the objective's
 * direction, by more than the larger of the two thresholds — version 0 then a reported set; otherwise it stays on
 * version 0 as the job wrote it, and version 1 is given one of its own, `above` the base's median on it where the job's
 * is `above` or `at least` and `at most` it where the job's is `at most`. A `within` objective is tied to the base's
 * reading on whichever version, and moves. Each event records both medians.
 */
export function objectivesAfterUpdate(props: {
  readonly at: string;
  readonly objective: UpdatedObjective;
  readonly medians: readonly [number, number];
  readonly thresholds: readonly [number, number];
}): readonly ObjectiveEvent[] {
  const { at, objective: o, medians, thresholds } = props;
  const [m0, m1] = medians;
  const from = { update: { [`${o.set}.0`]: m0, [`${o.set}.1`]: m1 } };
  const resolved = (median: number): number => {
    if (o.value !== null) return o.value;
    if (o.compare === 'within') return median;
    if (o.offset === null) throw new Error(`the objective ${o.measure} on ${o.set} has no value and no offset`);
    return median + o.offset;
  };
  const event = (version: 0 | 1, compare: Compare, value: number, moved: boolean): ObjectiveEvent => ({
    event: 'objective',
    at,
    measure: o.measure,
    set: o.set,
    version,
    compare,
    value,
    tolerance: compare === 'within' ? o.tolerance : null,
    threshold: thresholds[version],
    from,
    moved,
  });
  const gain = o.compare === 'at most' ? m0 - m1 : m1 - m0;
  const easier = o.compare !== 'within' && gain > Math.max(...thresholds);
  if (!easier) return [event(1, o.compare, resolved(m1), true)];
  const beside: Compare = o.compare === 'at most' ? 'at most' : 'above';
  return [event(0, o.compare, resolved(m0), false), event(1, beside, m1, false)];
}

/** A run's end at an iteration's start (R2), or null when all is as the ledger recorded it. */
export type StartFault = { readonly result: string; readonly detail: string } | null;

/**
 * R2's check at the start of every iteration and before the release check: the specification's sha256, from its
 * `inspect` job's sealed `outputs` read again now, is the launch's, else `stopped: specification changed`; and each
 * frozen set's `validate-evals` job is still `succeeded`, undiscarded, and holds in its sealed `outputs` the file whose
 * sha256 the ledger recorded, else `stopped: held-out set changed`. A refusal reading a job is that change too.
 */
export async function iterationStartFault(props: {
  readonly events: readonly LedgerEvent[];
  readonly specSha256: string;
  readonly status: JobClient['status'];
}): Promise<StartFault> {
  const { events, specSha256, status } = props;
  const launch = events.find((e) => e.event === 'launch');
  if (launch === undefined) throw new Error('the ledger has no launch event');
  if (launch.spec.sha256 !== specSha256)
    return {
      result: 'stopped: specification changed',
      detail: `spec.json reads ${specSha256}, not the launch's ${launch.spec.sha256}`,
    };
  for (const f of frozenSets(events)) {
    const changed = (why: string): StartFault => ({
      result: 'stopped: held-out set changed',
      detail: `${setKey(f)}: its job ${f.job} ${why}`,
    });
    const view = await status(f.job);
    if ('ok' in view) return changed(`could not be read (${view.reason}: ${view.detail})`);
    if (view.discarded) return changed('is discarded');
    if (view.state !== 'succeeded') return changed(`is ${view.state}`);
    if (view.outputs?.some((out) => out.sha256 === f.sha256) !== true)
      return changed(`no longer holds the file of sha256 ${f.sha256} in its outputs`);
  }
  return null;
}
