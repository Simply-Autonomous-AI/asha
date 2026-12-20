// Better, stalling and what an iteration teaches (docs/plans/archive/model-training-team.md R3a, R3c, R10, R13, R32, R35):
// pure functions of the ledger's lines. No member's claim and no member-chosen comparison is read: a standing comes
// from the numbers, the thresholds, the pre-registrations' structured fields and the findings' keys alone.

import {
  changeOfPreregistration,
  type LaunchEvent,
  type LedgerEvent,
  type ObjectiveEvent,
  type PreregistrationEvent,
  type VerdictEvent,
} from './ledger.js';
// `base`, in the functions below, is what the base (iteration 0) is taken to have trained: the `train` block's default
// recipe and weights, which step 4 copies from the Pico V3 launchers and the director passes in as data, so that a
// change of iteration 2 back to the base's recipe or weights is found to reverse iteration 1's (R3c (b)).
import { reverses, type Change, type Trained } from './vocabulary.js';

/** Two figures closer than this are equal: points are sums of fractions of an item, never exact in binary. */
const EPSILON = 1e-9;
const POINTS = 100;
const HOURS_A_DAY = 24;
const MS_A_DAY = 86_400_000;
/** A sweep trains at most this many arms (R3a). */
const SWEEP_ARMS_MAX = 32;
/** The vocabulary's targets (R3c's bound on keys). */
const TARGETS = 26;
const DEFECTS = ['defects.malformed-pct', 'defects.looped-pct', 'defects.at-cap-pct', 'defects.lost-call-pct'];

/** Billionths in a unit: a figure is rounded to them, and divided back so that 7.5 stays 7.5, not 7.500000000000001. */
const BILLION = 1e9;
const round = (x: number): number => Math.round(x * BILLION) / BILLION;

/**
 * A number key, `<measure>@<set>.<version>`: a measure, a set id and a whole version. In "tool-gate.score@select.0"
 * it matches with the groups "tool-gate.score", "select" and "0"; "x@s." holds no match. Tester:
 * https://regex101.com/?regex=%5E%28.%2B%29%40%28%5B%5E%40%5D%2B%29%5C.%28%5Cd%2B%29%24&testString=tool-gate.score%40select.0
 */
const NUMBER_KEY = /^(.+)@([^@]+)\.(\d+)$/;

/** `<measure>@<set>.<version>` split into its parts. */
function splitKey(key: string): { readonly measure: string; readonly set: string; readonly version: number } {
  const m = NUMBER_KEY.exec(key);
  if (m === null) throw new Error(`${key} is no number key`);
  const [, measure, set, version] = m as unknown as [string, string, string, string];
  return { measure, set, version: Number(version) };
}

/** Refuses to compare two numbers taken on different sets, or on two versions of one (R32). */
export function comparable(a: string, b: string): void {
  const x = splitKey(a);
  const y = splitKey(b);
  if (x.measure !== y.measure) throw new Error(`${a} and ${b}: different measures`);
  if (x.set !== y.set) throw new Error(`${a} and ${b}: different sets`);
  if (x.version !== y.version) throw new Error(`${a} and ${b}: different versions`);
}

/**
 * A measure's threshold on a set (R10): the specification's noise when given; otherwise, for a measure in points, the
 * larger of the three readings' spread and one item's worth, 100 divided by the set's item count.
 */
export function thresholdOf(
  readings: readonly [number, number, number],
  items: number | null,
  noise: number | null,
): number {
  if (noise !== null) return noise;
  if (items === null) throw new Error('a measure that is not in points has no default threshold: it needs a noise');
  return round(Math.max(Math.max(...readings) - Math.min(...readings), POINTS / items));
}

const keyOf = (o: ObjectiveEvent): string => `${o.measure}@${o.set}.${String(o.version)}`;

/** How far `x` is from meeting `o`, so that a smaller number is better: the improvement's sign made one. */
function badness(o: ObjectiveEvent, x: number): number {
  if (o.compare === 'within') return Math.abs(x - o.value);
  return o.compare === 'at most' ? x : -x;
}

function numberOn(numbers: Readonly<Record<string, number>>, key: string, whose: string): number {
  const n = numbers[key];
  if (n === undefined) throw new Error(`${whose} has no number on ${key}`);
  return n;
}

/**
 * Whether a candidate is better than the best (R3a): on no objective worse by more than its threshold, and on at least
 * one improved by more than it. Throws when either has no number on an objective in force (R32).
 */
export function isBetter(
  objectives: readonly ObjectiveEvent[],
  candidate: Readonly<Record<string, number>>,
  best: Readonly<Record<string, number>>,
): boolean {
  let improved = false;
  for (const o of objectives) {
    const key = keyOf(o);
    const gain =
      badness(o, numberOn(best, key, 'the best iteration')) - badness(o, numberOn(candidate, key, 'the iteration'));
    if (gain < -o.threshold - EPSILON) return false;
    if (gain > o.threshold + EPSILON) improved = true;
  }
  return improved;
}

/** Whether a declared sweep is better (R3a): a seed sweep when more than half its arms are, a field sweep when one is. */
export function sweepBetter(over: string, armsBetter: readonly boolean[]): boolean {
  if (armsBetter.length < 1 || armsBetter.length > SWEEP_ARMS_MAX)
    throw new Error(`a sweep trains 1 to ${String(SWEEP_ARMS_MAX)} arms, not ${String(armsBetter.length)}`);
  const better = armsBetter.filter(Boolean).length;
  return over === 'seed' ? better * 2 > armsBetter.length : better >= 1;
}

/** A measure to look for an effect on, in order: the objectives', then `defects`', each with its threshold. */
export interface Watched {
  readonly key: string;
  readonly threshold: number;
}

/**
 * R3c (a): the measure that moved furthest beyond its threshold against the parent, in units of its threshold, ties
 * broken by the order given; null when none moved beyond it. Only a number both were measured on is compared.
 */
export function effectOf(
  watched: readonly Watched[],
  candidate: Readonly<Record<string, number>>,
  parent: Readonly<Record<string, number>>,
): { readonly key: string; readonly direction: 'up' | 'down'; readonly moved: number } | null {
  let found: { key: string; direction: 'up' | 'down'; moved: number; units: number } | null = null;
  for (const w of watched) {
    const c = candidate[w.key];
    const p = parent[w.key];
    if (c === undefined || p === undefined) continue;
    const moved = round(c - p);
    const units = Math.abs(moved) / w.threshold;
    if (Math.abs(moved) > w.threshold + EPSILON && (found === null || units > found.units + EPSILON))
      found = { key: w.key, direction: moved > 0 ? 'up' : 'down', moved, units };
  }
  return found === null ? null : { key: found.key, direction: found.direction, moved: found.moved };
}

export type Standing = 'better' | 'informative' | 'pending' | 'counted';

const verdicts = (events: readonly LedgerEvent[]): VerdictEvent[] =>
  events.filter((e): e is VerdictEvent => e.event === 'verdict');
const preregistrations = (events: readonly LedgerEvent[]): Map<number, PreregistrationEvent> =>
  new Map(events.filter((e): e is PreregistrationEvent => e.event === 'preregistration').map((p) => [p.iteration, p]));

/** The arm a sweep iteration's verdict names, or null (R3a, Answered 48). */
type Arms = ReadonlyMap<number, number>;
const armsOf = (events: readonly LedgerEvent[]): Arms =>
  new Map(verdicts(events).flatMap((v) => (v.arm === undefined ? [] : [[v.iteration, v.arm] as const])));

/**
 * What an iteration trained: the base's defaults for iteration 0; an iteration's own pre-registration otherwise, with
 * a field sweep's field at the value of the arm its verdict names (R3a, Answered 48).
 */
function trainedOf(
  preregs: ReadonlyMap<number, PreregistrationEvent>,
  iteration: number,
  base: Trained,
  arms: Arms = new Map(),
): Trained | null {
  if (iteration === 0) return base;
  const p = preregs.get(iteration);
  if (p === undefined) return null;
  const change = p.sweep === null ? null : changeOfPreregistration(p, arms.get(iteration) ?? null);
  return change?.kind === 'recipe'
    ? { ...p.trained, recipe: { ...p.trained.recipe, [change.target]: change.value } }
    : p.trained;
}

/** Whether `change` reverses `earlier`; a seed sweep is no change, so neither reverses nor is reversed. */
const reversesChange = (change: Change | null, earlier: Change | null, grandparent: Trained | null): boolean =>
  change !== null && earlier !== null && reverses(change, earlier, grandparent);

/**
 * Whether an iteration's finding stands (R3c (a), (b)): on a number the iteration was measured on (so never a `lab`
 * number), beyond its threshold, a key new to the run, and its change not the reverse of its parent's own change.
 */
function findingStands(
  v: VerdictEvent,
  earlierKeys: ReadonlySet<string>,
  preregs: ReadonlyMap<number, PreregistrationEvent>,
  base: Trained,
  arms: Arms,
): boolean {
  const f = v.finding;
  if (f === null || !(f.measure in v.numbers)) return false;
  if (Math.abs(f.moved) <= f.threshold + EPSILON || earlierKeys.has(f.key)) return false;
  const own = preregs.get(v.iteration);
  // A seed sweep is never informative: it changes nothing but chance (R3a).
  if (own === undefined || own.sweep?.over === 'seed') return false;
  const parentsChange = preregs.get(own.parent);
  if (parentsChange === undefined) return true;
  return !reversesChange(
    changeOfPreregistration(own, arms.get(own.iteration) ?? null),
    changeOfPreregistration(parentsChange, arms.get(parentsChange.iteration) ?? null),
    trainedOf(preregs, parentsChange.parent, base, arms),
  );
}

/**
 * Whether the next pre-registration uses an iteration's finding (R3c (c)): it names the finding in `actsOn`, and its
 * change is of another kind or target and not the reverse of the iteration's. A seed sweep changes nothing, so it is
 * no use of a finding; a field sweep is judged by its kind and target, its arms' values unknown until it is measured
 * and never the reverse of a change of another kind or target.
 */
function uses(
  next: PreregistrationEvent,
  own: PreregistrationEvent,
  findingId: string,
  preregs: ReadonlyMap<number, PreregistrationEvent>,
  base: Trained,
  arms: Arms,
): boolean {
  if (next.actsOn !== findingId || next.sweep?.over === 'seed') return false;
  if (next.kind === own.kind && next.target === own.target) return false;
  if (next.sweep !== null) return true;
  return !reversesChange(
    changeOfPreregistration(next),
    changeOfPreregistration(own, arms.get(own.iteration) ?? null),
    trainedOf(preregs, own.parent, base, arms),
  );
}

/**
 * A declared sweep's verdict (R3a; Answered 48), from every arm's numbers against the best's: `better` by
 * `sweepBetter` over each arm's `isBetter`; `arm`, the index of the arm whose numbers the verdict holds — the better
 * arm leading on the first objective listed when the sweep is better, otherwise the arm leading on it, the first such
 * on a tie.
 */
export function sweepVerdict(
  over: string,
  objectives: readonly ObjectiveEvent[],
  arms: readonly Readonly<Record<string, number>>[],
  best: Readonly<Record<string, number>>,
): { readonly better: boolean; readonly arm: number } {
  const first = objectives[0];
  if (first === undefined) throw new Error('a sweep is judged on at least one objective in force');
  const armsBetter = arms.map((numbers) => isBetter(objectives, numbers, best));
  const better = sweepBetter(over, armsBetter);
  const key = keyOf(first);
  const candidates = arms
    .map((numbers, arm) => ({ arm, badness: badness(first, numberOn(numbers, key, `arm ${String(arm + 1)}`)) }))
    .filter(({ arm }) => !better || armsBetter[arm] === true);
  // sweepBetter has refused an empty sweep, and a better one has a better arm, so `candidates` holds one at least.
  const leading = candidates.reduce(
    (a, b) => (b.badness < a.badness - EPSILON ? b : a),
    candidates[0] as {
      readonly arm: number;
      readonly badness: number;
    },
  );
  return { better, arm: leading.arm };
}

/**
 * Every iteration's standing (R3a, R3c), in order. A pending iteration is settled by the next pre-registration:
 * informative when it names the finding in `actsOn` with a change of another kind or target that does not reverse the
 * finding's; counted otherwise. With `ending`, a run that ends with one pending settles it counted.
 */
export function standings(
  events: readonly LedgerEvent[],
  ending: boolean,
  base: Trained,
): readonly { readonly iteration: number; readonly standing: Standing }[] {
  const preregs = preregistrations(events);
  const arms = armsOf(events);
  const keys = new Set(events.flatMap((e) => (e.event === 'imported' ? [e.finding.key] : [])));
  return verdicts(events).map((v) => {
    if (v.better) return { iteration: v.iteration, standing: 'better' as const };
    const stands = findingStands(v, keys, preregs, base, arms);
    if (v.finding !== null && stands) keys.add(v.finding.key);
    if (!stands || v.finding === null) return { iteration: v.iteration, standing: 'counted' as const };
    const next = preregs.get(v.iteration + 1);
    if (next === undefined) return { iteration: v.iteration, standing: ending ? 'counted' : ('pending' as const) };
    const own = preregs.get(v.iteration);
    const acts = own !== undefined && uses(next, own, v.finding.id, preregs, base, arms);
    return { iteration: v.iteration, standing: acts ? 'informative' : ('counted' as const) };
  });
}

/** The best iteration (R3a): the last better one, or the base, 0. */
export function bestIteration(events: readonly LedgerEvent[]): number {
  return verdicts(events).findLast((v) => v.better)?.iteration ?? 0;
}

/** The readings charged to the budget's hours (R32): every one after the first pre-registration. */
function chargedReadings(events: readonly LedgerEvent[]) {
  const first = events.findIndex((e) => e.event === 'preregistration');
  return first === -1
    ? []
    : events.slice(first).filter((e): e is Extract<LedgerEvent, { event: 'reading' }> => e.event === 'reading');
}

/**
 * What a run has used of its limits (R3c, R32): the iterations of the better and counted ones; their hours and those
 * of the readings taken when a set joined; and the stall.
 */
export function used(events: readonly LedgerEvent[], ending: boolean, base: Trained) {
  const all = standings(events, ending, base);
  const byIteration = new Map(verdicts(events).map((v) => [v.iteration, v]));
  const charged = all.filter((s) => s.standing === 'better' || s.standing === 'counted');
  const readings = chargedReadings(events);
  const hours = (pick: (v: { readonly wallClockHours: number; readonly gpuHours: number }) => number) =>
    round(
      charged.reduce((sum, s) => sum + pick(byIteration.get(s.iteration) as VerdictEvent), 0) +
        readings.reduce((sum, r) => sum + pick(r), 0),
    );
  const lastBetter = all.findLastIndex((s) => s.standing === 'better');
  return {
    iterations: charged.length,
    wallClockHours: hours((v) => v.wallClockHours),
    gpuHours: hours((v) => v.gpuHours),
    stall: all.slice(lastBetter + 1).filter((s) => s.standing === 'counted').length,
    pending: all.some((s) => s.standing === 'pending'),
    all: all.length,
  };
}

/** The ceiling, then the budget in the order iterations, wall-clock hours, GPU hours: the first one reached. */
function limitReached(launch: LaunchEvent, settled: ReturnType<typeof used>, nowMs: number): string | null {
  const { ceiling, budget } = launch;
  const ceilingDays = ceiling?.days ?? null;
  if (ceiling?.iterations != null && settled.all >= ceiling.iterations) return 'objectives not met: ceiling';
  const launched = Date.parse(launch.at);
  if (ceilingDays !== null && !Number.isFinite(launched)) throw new Error(`the launch's time ${launch.at} is no time`);
  if (ceilingDays !== null && nowMs - launched >= ceilingDays * MS_A_DAY) return 'objectives not met: ceiling';
  const reached = (
    [
      ['iterations', budget?.iterations, settled.iterations],
      ['wall-clock hours', budget?.wallClockHours, settled.wallClockHours],
      ['GPU hours', budget?.gpuHours, settled.gpuHours],
    ] as const
  ).find(([, most, spent]) => most != null && spent >= most);
  return reached === undefined ? null : `objectives not met: budget (${reached[0]})`;
}

/**
 * Whether the run ends, and how (R3, R3a, R3c): the ceiling, which every iteration uses; the budget, in the order
 * iterations, wall-clock hours, GPU hours; then the stall, decided only once no iteration is pending. null: go on.
 */
export function runEnd(
  events: readonly LedgerEvent[],
  nowMs: number,
  base: Trained,
): { readonly result: string; readonly best: number } | null {
  const launch = events.find((e) => e.event === 'launch');
  if (launch === undefined) throw new Error('the ledger has no launch event');
  const best = bestIteration(events);
  const end = (result: string) => ({ result, best });
  const settled = used(events, false, base);
  const limit = limitReached(launch, settled, nowMs);
  if (limit !== null) return end(limit);
  if (settled.pending) return null;
  return settled.stall >= launch.stallIterations ? end('objectives not met: stalled') : null;
}

/** An iteration's numbers: its verdict's and every later reading of its kept files (R32). */
export function numbersOf(events: readonly LedgerEvent[], iteration: number): Readonly<Record<string, number>> {
  const numbers: Record<string, number> = {};
  for (const e of events)
    if ((e.event === 'verdict' || e.event === 'reading') && e.iteration === iteration)
      Object.assign(numbers, e.numbers);
  return numbers;
}

/** The objectives in force: every objective event so far, the last of each number key (R28, R32). */
export function objectivesInForce(events: readonly LedgerEvent[]): readonly ObjectiveEvent[] {
  const byKey = new Map<string, ObjectiveEvent>();
  for (const e of events) if (e.event === 'objective') byKey.set(keyOf(e), e);
  return [...byKey.values()];
}

/**
 * The iteration's parent (R13): the iteration of the finding `actsOn` names when that finding moved its measure toward
 * its objective (for a `defects` number no objective names, down); the best iteration otherwise, and for an imported
 * finding (R35).
 */
export function parentOf(events: readonly LedgerEvent[], actsOn: string | null): number {
  const best = bestIteration(events);
  if (actsOn === null) return best;
  const v = verdicts(events).find((x) => x.finding !== null && x.finding.id === actsOn);
  if (v?.finding == null) return best;
  const prereg = preregistrations(events).get(v.iteration);
  if (prereg === undefined) return best;
  const key = v.finding.measure;
  const objective = objectivesInForce(events).find((o) => keyOf(o) === key);
  const after = numbersOf(events, v.iteration)[key];
  const before = numbersOf(events, prereg.parent)[key];
  if (after === undefined || before === undefined) return best;
  const toward = objective === undefined ? after < before : badness(objective, after) < badness(objective, before);
  return toward ? v.iteration : best;
}

/**
 * R3c's bound on keys: the 26 targets, times the measures in force — each objective's, and the four of `defects` on
 * each `tool-gate` or `behaviour` set an objective names — times 2 directions.
 */
export function keyBound(objectives: readonly Pick<ObjectiveEvent, 'measure' | 'set'>[]): number {
  const measures = new Set<string>();
  for (const o of objectives) {
    measures.add(`${o.measure}@${o.set}`);
    const kind = o.measure.split('.')[0];
    if (kind === 'tool-gate' || kind === 'behaviour' || kind === 'defects')
      for (const d of DEFECTS) measures.add(`${d}@${o.set}`);
  }
  return TARGETS * measures.size * 2;
}

/** The bound's days at the last iteration's hours, rounded up (R3c). */
export function keyBoundDays(keys: number, lastIterationHours: number): number {
  return Math.ceil(round((keys * lastIterationHours) / HOURS_A_DAY));
}
