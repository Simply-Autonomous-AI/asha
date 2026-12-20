// Better, stalling and what an iteration teaches, from the ledger alone (docs/plans/archive/model-training-team.md R3a, R3c,
// R10, R13, R32, R35; A6, A13's unit half, A22, A35's unit half, A38's stall half). Each case builds a ledger of
// `ledger.ts`'s lines, judging each iteration with `isBetter` against the best as the director does, and reads its
// standings and its end with `stall.ts`.

import { describe, expect, it } from 'vitest';

import {
  NOT_A_MEASUREMENT,
  changeOfPreregistration,
  ledgerLine,
  parseLedger,
  type LedgerEvent,
  type LaunchEvent,
  type ObjectiveEvent,
  type PreregistrationEvent,
  type VerdictEvent,
} from '../../images/model-training-director/src/ledger.js';
import {
  bestIteration,
  comparable,
  effectOf,
  isBetter,
  keyBound,
  keyBoundDays,
  numbersOf,
  objectivesInForce,
  parentOf,
  runEnd,
  standings,
  sweepBetter,
  sweepVerdict,
  thresholdOf,
  used,
} from '../../images/model-training-director/src/stall.js';
import { TARGETS, type Change, type Trained } from '../../images/model-training-director/src/vocabulary.js';

/** The vocabulary's 15 data targets, which A6's iterations take in turn. */
const DATA_TARGETS = TARGETS.get('data') ?? [];

const AT = '2026-11-26T00:00:00.000Z';
const NOW = Date.parse(AT);
const TRAINED: Trained = {
  recipe: {
    learningRate: 1,
    rank: 16,
    alpha: 32,
    dropout: 0,
    epochs: 1,
    stopAfter: 150,
    maxSeqTokens: 20000,
    gradAccum: 4,
  },
  weights: 'attention',
};

function launch(extra: Partial<LaunchEvent> = {}): LaunchEvent {
  return {
    event: 'launch',
    at: AT,
    spec: { sha256: 'a'.repeat(64) },
    stallIterations: 5,
    ceiling: null,
    budget: null,
    ...extra,
  };
}

function objective(key: string, compare: ObjectiveEvent['compare'], value: number, threshold: number): ObjectiveEvent {
  const [measure, rest] = key.split('@') as [string, string];
  const [set, version] = rest.split('.') as [string, string];
  return {
    event: 'objective',
    at: AT,
    measure,
    set,
    version: Number(version),
    compare,
    value,
    tolerance: null,
    threshold,
    from: 'job',
  };
}

const base = (numbers: Record<string, number>): LedgerEvent => ({
  event: 'reading',
  at: AT,
  iteration: 0,
  numbers,
  wallClockHours: 3,
  gpuHours: 3,
});

function prereg(
  iteration: number,
  parent: number,
  change: Change,
  actsOn: string | null = null,
  trained: Trained = TRAINED,
): LedgerEvent {
  const value = 'value' in change ? change.value : null;
  return {
    event: 'preregistration',
    at: AT,
    iteration,
    parent,
    kind: change.kind,
    target: change.target,
    value,
    actsOn,
    predictions: {},
    sweep: null,
    text: '',
    trained,
  };
}

const data = (target: string): Change => ({ kind: 'data', target });

/** The director's judgement of one iteration: better than the best, as isBetter says, and the verdict line. */
function judged(
  events: readonly LedgerEvent[],
  iteration: number,
  numbers: Record<string, number>,
  finding: VerdictEvent['finding'] = null,
  hours = 7.5,
): VerdictEvent {
  const better = isBetter(objectivesInForce(events), numbers, numbersOf(events, bestIteration(events)));
  return {
    event: 'verdict',
    at: AT,
    iteration,
    numbers,
    met: [],
    missed: [],
    better,
    finding,
    cause: '',
    wallClockHours: hours,
    gpuHours: hours,
  };
}

const SCORE = 'tool-gate.score@select.0';
const LOOPED = 'defects.looped-pct@select.0';

describe('model training: stall (A6)', () => {
  function a6(stallIterations = 5): LedgerEvent[] {
    return [
      launch({ stallIterations }),
      objective(SCORE, 'above', 80.82, 0.5),
      objective(LOOPED, 'at most', 0.68, 0.5),
      base({ [SCORE]: 80.82, [LOOPED]: 0.5 }),
    ];
  }

  /** Runs iterations one by one; the result line and the iteration it ended after, or null. */
  function run(ledger: LedgerEvent[], scores: readonly [number, number][]) {
    for (const [i, [score, looped]] of scores.entries()) {
      ledger.push(prereg(i + 1, bestIteration(ledger), data(DATA_TARGETS[i % DATA_TARGETS.length] as string)));
      ledger.push(judged(ledger, i + 1, { [SCORE]: score, [LOOPED]: looped }));
      const end = runEnd(ledger, NOW, TRAINED);
      if (end !== null) return { ...end, after: i + 1 };
    }
    return null;
  }

  const within: [number, number][] = [
    [80.9, 0.6],
    [80.7, 0.4],
    [81.0, 0.7],
    [80.6, 0.3],
    [81.1, 0.5],
  ];

  it('five iterations each within 0.3 of the base end objectives not met: stalled, the base the best', () => {
    expect(run(a6(), within)).toEqual({ result: 'objectives not met: stalled', best: 0, after: 5 });
  });

  it('with the fourth at 82.0 and no worse, the fourth is the best and the run ends after the ninth', () => {
    const scores: [number, number][] = [...within.slice(0, 3), [82.0, 0.5], ...within, [80.8, 0.5]];
    expect(run(a6(), scores)).toEqual({ result: 'objectives not met: stalled', best: 4, after: 9 });
  });

  it('an iteration at 83.0 whose looped rate is worse by 1.0 is not better, and the best does not change', () => {
    const ledger = a6();
    ledger.push(prereg(1, 0, data('add-rows:call')), judged(ledger, 1, { [SCORE]: 83.0, [LOOPED]: 1.5 }));
    expect([(ledger[5] as VerdictEvent).better, bestIteration(ledger)]).toEqual([false, 0]);
  });

  it('stallIterations 2 ends after two', () => {
    expect(run(a6(2), within)).toEqual({ result: 'objectives not met: stalled', best: 0, after: 2 });
  });

  it('a seed sweep of twelve arms is one iteration, better with seven arms better and not six; 33 arms are refused', () => {
    const seven = [...Array<boolean>(7).fill(true), ...Array<boolean>(5).fill(false)];
    const six = [...Array<boolean>(6).fill(true), ...Array<boolean>(6).fill(false)];
    expect([sweepBetter('seed', seven), sweepBetter('seed', six), sweepBetter('rank', [false, true])]).toEqual([
      true,
      false,
      true,
    ]);
    expect(() => sweepBetter('seed', Array<boolean>(33).fill(true))).toThrow('a sweep trains 1 to 32 arms, not 33');
    // The sweep itself in the ledger (Answered 48): twelve seeds, one pre-registration and one verdict judged by
    // sweepVerdict from all twelve arms' numbers (the short review's R1-SEM-003).
    const seeds = Array.from({ length: 12 }, (_, i) => i + 1);
    const sweepRun = (betterArms: number) => {
      const ledger = a6();
      ledger.push({
        event: 'preregistration',
        at: AT,
        iteration: 1,
        parent: 0,
        kind: 'seed',
        target: 'seed',
        value: null,
        actsOn: null,
        predictions: {},
        sweep: { over: 'seed', arms: 12, values: seeds },
        text: '',
        trained: TRAINED,
      });
      const arms = seeds.map((_, i) => ({ [SCORE]: i < betterArms ? 82 + i / 10 : 80.9, [LOOPED]: 0.5 }));
      const verdict = sweepVerdict('seed', objectivesInForce(ledger), arms, numbersOf(ledger, 0));
      ledger.push({
        ...judged(ledger, 1, arms[verdict.arm] as Record<string, number>),
        better: verdict.better,
        arm: verdict.arm,
      });
      return [verdict, used(ledger, false, TRAINED), standings(ledger, false, TRAINED).map((s) => s.standing)];
    };
    expect(sweepRun(7)).toEqual([
      { better: true, arm: 6 },
      { iterations: 1, wallClockHours: 7.5, gpuHours: 7.5, stall: 0, pending: false, all: 1 },
      ['better'],
    ]);
    expect(sweepRun(6)).toEqual([
      { better: false, arm: 5 },
      { iterations: 1, wallClockHours: 7.5, gpuHours: 7.5, stall: 1, pending: false, all: 1 },
      ['counted'],
    ]);
  });

  it('a field sweep is better with one arm better, and stands for the better arm leading on the first objective', () => {
    const arms = [
      { [SCORE]: 85, [LOOPED]: 2 },
      { [SCORE]: 82, [LOOPED]: 0.5 },
      { [SCORE]: 81, [LOOPED]: 0.5 },
    ];
    const ledger = a6();
    expect(sweepVerdict('rank', objectivesInForce(ledger), arms, numbersOf(ledger, 0))).toEqual({
      better: true,
      arm: 1,
    });
    const none = arms.map((a) => ({ ...a, [LOOPED]: 2 }));
    expect(sweepVerdict('rank', objectivesInForce(ledger), none, numbersOf(ledger, 0))).toEqual({
      better: false,
      arm: 0,
    });
    expect(() => sweepVerdict('rank', [], arms, {})).toThrow('a sweep is judged on at least one objective in force');
  });

  it('for an objective within 0.02 of the base, a distance falling from 0.030 to 0.010, threshold 0.005, is better', () => {
    const gap = 'loop-gate.stop.mean-gap@positions.0';
    const o: ObjectiveEvent = { ...objective(gap, 'within', 0.3, 0.005), tolerance: 0.02 };
    expect(isBetter([o], { [gap]: 0.31 }, { [gap]: 0.33 })).toBe(true);
    expect(isBetter([o], { [gap]: 0.326 }, { [gap]: 0.33 })).toBe(false);
  });
});

describe('model training: threshold (A13)', () => {
  it('three readings of 80.82 over 266 items give one item, 100/266: one item is no effect and two are', () => {
    const t = thresholdOf([80.82, 80.82, 80.82], 266, null);
    expect(t).toBeCloseTo(100 / 266, 9);
    const watched = [{ key: SCORE, threshold: t }];
    expect(effectOf(watched, { [SCORE]: 80.82 + 100 / 266 }, { [SCORE]: 80.82 })).toBeNull();
    const effect = effectOf(watched, { [SCORE]: 80.82 + 200 / 266 }, { [SCORE]: 80.82 });
    expect([effect?.key, effect?.direction]).toEqual([SCORE, 'up']);
    expect(effect?.moved).toBeCloseTo(200 / 266, 9);
  });

  it('readings 80.45, 80.82 and 81.20 give 0.75, and a noise of 0.5 replaces either', () => {
    expect(thresholdOf([80.45, 80.82, 81.2], 266, null)).toBeCloseTo(0.75, 9);
    expect(thresholdOf([80.45, 80.82, 81.2], 266, 0.5)).toBe(0.5);
    expect(thresholdOf([80.82, 80.82, 80.82], 266, 0.5)).toBe(0.5);
    expect(() => thresholdOf([0.1, 0.1, 0.1], null, null)).toThrow('needs a noise');
  });
});

describe('model training: informative (A22)', () => {
  const KEY = 'data/remove-rows:answer-at-start/tool-gate.score@select/down';
  const finding = (moved: number, key = KEY, id = 'f-1', measure = SCORE): VerdictEvent['finding'] => ({
    id,
    key,
    measure,
    moved,
    threshold: 0.5,
  });

  function a22(): LedgerEvent[] {
    return [
      launch({ budget: { iterations: 10, wallClockHours: null, gpuHours: null } }),
      objective(SCORE, 'above', 80.82, 0.5),
      base({ [SCORE]: 80.82 }),
    ];
  }

  function first(moved = -2.0, f = finding(moved)): LedgerEvent[] {
    const ledger = a22();
    ledger.push(prereg(1, 0, data('remove-rows:answer-at-start')));
    ledger.push(judged(ledger, 1, { [SCORE]: 80.82 + moved }, f));
    return ledger;
  }

  const standing1 = (ledger: readonly LedgerEvent[]) => standings(ledger, false, TRAINED)[0]?.standing;

  it('is pending, then informative when the next pre-registration acts on it with another change; it uses nothing', () => {
    const ledger = first();
    expect(standing1(ledger)).toBe('pending');
    ledger.push(prereg(2, 0, data('add-rows:answer-after-result'), 'f-1'));
    expect(standing1(ledger)).toBe('informative');
    const u = used(ledger, false, TRAINED);
    expect([u.stall, u.iterations, u.wallClockHours, u.gpuHours]).toEqual([0, 0, 0, 0]);
  });

  it('is counted when the movement is 0.3', () => {
    const ledger = first(-0.3);
    ledger.push(prereg(2, 0, data('add-rows:answer-after-result'), 'f-1'));
    expect(standing1(ledger)).toBe('counted');
  });

  it('is counted when the ledger already holds its key', () => {
    const ledger = a22();
    ledger.push({
      event: 'imported',
      at: AT,
      finding: { id: 'i-1', key: KEY, source: { path: 'input/ITERATIONS.md', sha256: 'b'.repeat(64) } },
    });
    ledger.push(prereg(1, 0, data('remove-rows:answer-at-start')));
    ledger.push(judged(ledger, 1, { [SCORE]: 78.82 }, finding(-2)));
    ledger.push(prereg(2, 0, data('add-rows:answer-after-result'), 'f-1'));
    expect(standing1(ledger)).toBe('counted');
  });

  it("is counted when its change reverses its parent's", () => {
    const ledger = a22();
    ledger.push(prereg(1, 0, data('add-rows:answer-at-start')));
    ledger.push(judged(ledger, 1, { [SCORE]: 80.9 }));
    ledger.push(prereg(2, 1, data('remove-rows:answer-at-start')));
    ledger.push(judged(ledger, 2, { [SCORE]: 78.82 }, finding(-2)));
    ledger.push(prereg(3, 0, data('add-rows:answer-after-result'), 'f-1'));
    expect(standings(ledger, false, TRAINED)[1]?.standing).toBe('counted');
  });

  it.each([
    ['names no finding', prereg(2, 0, data('add-rows:answer-after-result'))],
    ['names another finding', prereg(2, 0, data('add-rows:answer-after-result'), 'f-9')],
    ['makes the same kind and target', prereg(2, 0, data('remove-rows:answer-at-start'), 'f-1')],
    ['reverses the change', prereg(2, 0, data('add-rows:answer-at-start'), 'f-1')],
  ])('is counted when the next pre-registration %s', (_why, next) => {
    const ledger = first();
    ledger.push(next);
    expect(standing1(ledger)).toBe('counted');
  });

  it('is counted when its only movement is a lab number, and a line saying it was useful changes nothing', () => {
    const lab = first(-2, finding(-2, 'data/remove-rows:answer-at-start/m001@select/down', 'f-1', 'm001@select.0'));
    lab.push(prereg(2, 0, data('add-rows:answer-after-result'), 'f-1'));
    expect(standing1(lab)).toBe('counted');
    const ledger = a22();
    ledger.push(prereg(1, 0, data('remove-rows:answer-at-start')));
    ledger.push({ ...judged(ledger, 1, { [SCORE]: 80.9 }), cause: 'this iteration was useful' });
    ledger.push(prereg(2, 0, data('add-rows:answer-after-result'), 'f-1'));
    expect(standing1(ledger)).toBe('counted');
  });

  const CHANGES = [
    'add-rows:call',
    'add-rows:answer-at-start',
    'add-rows:answer-after-result',
    'add-rows:text-and-call',
    'add-rows:other',
    'replace-rows:call',
    'replace-rows:answer-at-start',
    'replace-rows:answer-after-result',
    'replace-rows:text-and-call',
    'replace-rows:other',
    'remove-rows:other',
    'remove-rows:call',
    'remove-rows:text-and-call',
    'remove-rows:answer-after-result',
  ];

  /** Iterations from `from`, informative or counted as `kinds` says, each acting on the last one's finding. */
  function append(ledger: LedgerEvent[], kinds: readonly ('i' | 'c')[], from = 1) {
    for (const [n, kind] of kinds.entries()) {
      const i = from + n;
      const target = CHANGES[i - 1] as string;
      const previous = ledger.findLast((e) => e.event === 'verdict');
      const actsOn = previous?.event === 'verdict' && previous.finding !== null ? previous.finding.id : null;
      ledger.push(prereg(i, 0, data(target), actsOn));
      const f = kind === 'i' ? finding(-2, `data/${target}/tool-gate.score@select/down`, `f-${String(i)}`) : null;
      ledger.push(judged(ledger, i, { [SCORE]: kind === 'i' ? 78.82 : 80.9 }, f));
    }
  }

  it('eight informative iterations do not stall and use none of the budget; five counted after them end it', () => {
    const ledger = a22();
    append(ledger, ['i', 'i', 'i', 'i', 'i', 'i', 'i', 'i']);
    ledger.push(prereg(9, 0, data(CHANGES[8] as string), 'f-8'));
    expect(runEnd(ledger, NOW, TRAINED)).toBeNull();
    expect(used(ledger, false, TRAINED).iterations).toBe(0);
    ledger.pop();
    append(ledger, ['c', 'c', 'c', 'c'], 9);
    expect(runEnd(ledger, NOW, TRAINED)).toBeNull();
    append(ledger, ['c'], 13);
    expect(runEnd(ledger, NOW, TRAINED)).toEqual({ result: 'objectives not met: stalled', best: 0 });
  });

  it('in the order counted, informative, counted, counted, counted, counted it ends at the fifth counted', () => {
    const ledger = a22();
    append(ledger, ['c', 'i', 'c', 'c', 'c']);
    expect(runEnd(ledger, NOW, TRAINED)).toBeNull();
    append(ledger, ['c'], 6);
    expect(runEnd(ledger, NOW, TRAINED)).toEqual({ result: 'objectives not met: stalled', best: 0 });
  });

  it('with ceiling iterations 6 the eight-iteration ledger ends objectives not met: ceiling after the sixth', () => {
    const ledger: LedgerEvent[] = [launch({ ceiling: { days: null, iterations: 6 } }), ...a22().slice(1)];
    append(ledger, ['i', 'i', 'i', 'i', 'i']);
    expect(runEnd(ledger, NOW, TRAINED)).toBeNull();
    append(ledger, ['i'], 6);
    expect(runEnd(ledger, NOW, TRAINED)).toEqual({ result: 'objectives not met: ceiling', best: 0 });
  });

  it('a run that ends with an iteration pending records it counted', () => {
    const ledger = first();
    expect(standings(ledger, true, TRAINED)[0]?.standing).toBe('counted');
    expect(used(ledger, true, TRAINED).iterations).toBe(1);
  });
});

describe('model training: growing objectives (A35)', () => {
  const GAP = 'behaviour.pass-pct@gap-1.1';
  function a35(): LedgerEvent[] {
    const ledger: LedgerEvent[] = [launch(), objective(SCORE, 'above', 80.82, 0.376), base({ [SCORE]: 80.82 })];
    ledger.push(prereg(1, 0, data('add-rows:call')), judged(ledger, 1, { [SCORE]: 80.9 }));
    ledger.push(prereg(2, 0, data('add-rows:other')), judged(ledger, 2, { [SCORE]: 82.0 }));
    ledger.push(prereg(3, 2, data('replace-rows:call')), judged(ledger, 3, { [SCORE]: 82.1 }));
    return ledger;
  }

  it('a gap set joins with a threshold of 2.0 from 40.0, 40.0 and 42.0, the first objective unchanged', () => {
    expect(thresholdOf([40, 40, 42], 50, null)).toBe(2);
    const ledger = a35();
    const before = used(ledger, false, TRAINED);
    const stallBefore = [standings(ledger, false, TRAINED), runEnd(ledger, NOW, TRAINED)];
    expect(keyBound(objectivesInForce(ledger))).toBe(260);
    ledger.push(objective(GAP, 'above', 40, 2));
    // The stall count and the run's end read the same after the join: a join neither resets nor charges them.
    expect([standings(ledger, false, TRAINED), runEnd(ledger, NOW, TRAINED)]).toEqual(stallBefore);
    expect(objectivesInForce(ledger)).toEqual([
      objective(SCORE, 'above', 80.82, 0.376),
      objective(GAP, 'above', 40, 2),
    ]);
    expect(keyBound(objectivesInForce(ledger))).toBe(520);
    expect(used(ledger, false, TRAINED)).toEqual(before);
    expect(bestIteration(ledger)).toBe(2);
  });

  it('compares nothing with a best that has no number on the new set, then judges the fourth on both', () => {
    const ledger = [...a35(), objective(GAP, 'above', 40, 2)];
    expect(() => judged(ledger, 4, { [SCORE]: 83.0, [GAP]: 50 })).toThrow(`the best iteration has no number on ${GAP}`);
    ledger.push({ event: 'reading', at: AT, iteration: 2, numbers: { [GAP]: 46 }, wallClockHours: 0.5, gpuHours: 0.5 });
    expect(judged(ledger, 4, { [SCORE]: 83.0, [GAP]: 43.0 }).better).toBe(false);
    expect(judged(ledger, 4, { [SCORE]: 82.0, [GAP]: 49.0 }).better).toBe(true);
    expect(judged(ledger, 4, { [SCORE]: 83.0, [GAP]: 45.0 }).better).toBe(true);
  });

  it('refuses to compare two versions of one set, and takes no effect on gap-1.1 against a parent with no number on it', () => {
    expect(() => {
      comparable('tool-gate.score@select.0', 'tool-gate.score@select.1');
    }).toThrow('different versions');
    expect(effectOf([{ key: GAP, threshold: 2 }], { [GAP]: 60 }, { [SCORE]: 80 })).toBeNull();
  });
});

describe('model training: imported findings, the stall half (A38)', () => {
  const KEY = 'data/remove-rows:answer-at-start/tool-gate.score@select/up';
  const imported: LedgerEvent = {
    event: 'imported',
    at: AT,
    finding: { id: 'i-1', key: KEY, source: { path: 'input/ITERATIONS.md', sha256: 'b'.repeat(64) } },
  };
  function a38(): LedgerEvent[] {
    return [launch(), imported, objective(SCORE, 'above', 80.82, 0.5), base({ [SCORE]: 80.82 })];
  }

  it('leaves the base the best and the stall count 0', () => {
    const ledger = a38();
    expect([bestIteration(ledger), used(ledger, false, TRAINED).stall]).toEqual([0, 0]);
  });

  it("counts an iteration whose finding's key is the imported one's, and parents an actsOn of it on the best", () => {
    const ledger = a38();
    expect(parentOf(ledger, 'i-1')).toBe(0);
    ledger.push(prereg(1, 0, data('remove-rows:answer-at-start'), 'i-1'));
    ledger.push(
      judged(ledger, 1, { [SCORE]: 80.0 }, { id: 'f-1', key: KEY, measure: SCORE, moved: 1.2, threshold: 0.5 }),
    );
    ledger.push(prereg(2, 0, data('add-rows:call'), 'f-1'));
    expect(standings(ledger, false, TRAINED)[0]?.standing).toBe('counted');
  });

  it("refuses an imported record that carries a number, as a baseline, a best result or an objective's measurement", () => {
    const text = [launch(), { ...imported, baseline: 80.82 }].map((e) => ledgerLine(e as LedgerEvent)).join('');
    expect(() => parseLedger(text)).toThrow(`ledger line 2: ${NOT_A_MEASUREMENT}`);
    const best = { ...imported, finding: { ...(imported as { finding: object }).finding, best: 91.78 } };
    expect(() => parseLedger(ledgerLine(best as unknown as LedgerEvent))).toThrow(NOT_A_MEASUREMENT);
    const measured = {
      ...imported,
      finding: { ...(imported as { finding: object }).finding, numbers: { 'tool-gate.score@select.0': 91.78 } },
    };
    expect(() => parseLedger(ledgerLine(measured as unknown as LedgerEvent))).toThrow(NOT_A_MEASUREMENT);
    const sourced = {
      ...imported,
      finding: {
        ...(imported as { finding: { source: object } }).finding,
        source: { path: 'input/ITERATIONS.md', sha256: 'b'.repeat(64), score: 91.78 },
      },
    };
    expect(() => parseLedger(ledgerLine(sourced as unknown as LedgerEvent))).toThrow(NOT_A_MEASUREMENT);
    expect(parseLedger(ledgerLine(imported))).toEqual([imported]);
  });
});

describe('model training: the parent (R13) and the bound on keys (R3c)', () => {
  it("parents an actsOn on the finding's iteration when it moved toward its objective, else on the best", () => {
    const ledger: LedgerEvent[] = [launch(), objective(SCORE, 'above', 80.82, 0.5), base({ [SCORE]: 80.82 })];
    ledger.push(prereg(1, 0, data('add-rows:call')));
    ledger.push(
      judged(ledger, 1, { [SCORE]: 81.2 }, { id: 'f-1', key: 'k-up', measure: SCORE, moved: 0.38, threshold: 0.5 }),
    );
    ledger.push(prereg(2, 0, data('add-rows:other')));
    ledger.push(
      judged(ledger, 2, { [SCORE]: 79.0 }, { id: 'f-2', key: 'k-down', measure: SCORE, moved: -1.82, threshold: 0.5 }),
    );
    expect([parentOf(ledger, 'f-1'), parentOf(ledger, 'f-2'), parentOf(ledger, null)]).toEqual([1, 0, 0]);
  });

  it("is 676 keys for the build notes' specification, 212 days at 7.5 hours an iteration, and 1,196 once two sets join", () => {
    const notes = [
      objective('tool-gate.score@select.0', 'above', 80.82, 0.376),
      objective('tool-gate.looped-pct@select.0', 'at most', 0.68, 0.376),
      objective('loop-gate.stop.share@positions.0', 'at least', 90, 0.5),
      objective('loop-gate.stop.mean-gap@positions.0', 'within', 0.3, 0.005),
      objective('behaviour.pass-pct@checkout.1', 'at least', 95, 0.5),
    ];
    expect(keyBound(notes)).toBe(676);
    expect(keyBoundDays(676, 7.5)).toBe(212);
    const one = [...notes, objective('behaviour.pass-pct@gap-1.1', 'above', 40, 2)];
    expect([keyBound(one), keyBoundDays(keyBound(one), 7.5)]).toEqual([936, 293]);
    const two = [...one, objective('behaviour.pass-pct@gap-2.1', 'above', 40, 2)];
    expect([keyBound(two), keyBoundDays(keyBound(two), 7.5)]).toEqual([1196, 374]);
  });
});

describe("model training: a reversal of iteration 1's change back to the base (R3c (b))", () => {
  const rate = (value: number): Change => ({ kind: 'recipe', target: 'learningRate', value });
  const withRate = (value: number): Trained => ({ ...TRAINED, recipe: { ...TRAINED.recipe, learningRate: value } });
  const fell = (id: string): VerdictEvent['finding'] => ({
    id,
    key: `recipe/learningRate/tool-gate.score@select/${id === 'f-1' ? 'up' : 'down'}`,
    measure: SCORE,
    moved: -2.1,
    threshold: 0.5,
  });

  /** Iteration 1 changes the base's learningRate 1 to 2; iteration 2, its child, sets `second`. */
  function ledger(second: Change, trained: Trained): LedgerEvent[] {
    const l: LedgerEvent[] = [launch(), objective(SCORE, 'above', 80.82, 0.5), base({ [SCORE]: 80.82 })];
    l.push(prereg(1, 0, rate(2), null, withRate(2)));
    l.push(judged(l, 1, { [SCORE]: 80.9 }));
    l.push(prereg(2, 1, second, null, trained));
    l.push(judged(l, 2, { [SCORE]: 78.8 }, fell('f-2')));
    l.push(prereg(3, 0, data('add-rows:call'), 'f-2'));
    return l;
  }

  it("counts iteration 2 when it sets learningRate back to the base's default, 1", () => {
    expect(standings(ledger(rate(1), TRAINED), false, TRAINED)[1]?.standing).toBe('counted');
  });

  it('finds iteration 2 informative when it sets learningRate to 3, which is no reversal', () => {
    expect(standings(ledger(rate(3), withRate(3)), false, TRAINED)[1]?.standing).toBe('informative');
  });

  it('is judged on the defaults passed in: with a base whose learningRate is 3, setting 1 is no reversal', () => {
    expect(standings(ledger(rate(1), TRAINED), false, withRate(3))[1]?.standing).toBe('informative');
  });

  it("counts a weights change of iteration 2 back to the base's attention after iteration 1's mlp", () => {
    const l: LedgerEvent[] = [launch(), objective(SCORE, 'above', 80.82, 0.5), base({ [SCORE]: 80.82 })];
    const mlp: Trained = { ...TRAINED, weights: 'mlp' };
    l.push(prereg(1, 0, { kind: 'weights', target: 'mlp' }, null, mlp), judged(l, 1, { [SCORE]: 80.9 }));
    l.push(prereg(2, 1, { kind: 'weights', target: 'attention' }), judged(l, 2, { [SCORE]: 78.8 }, fell('f-2')));
    l.push(prereg(3, 0, data('add-rows:call'), 'f-2'));
    expect(standings(l, false, TRAINED)[1]?.standing).toBe('counted');
  });

  it("counts an iteration whose next acts on its finding by setting learningRate back to the base's", () => {
    const l: LedgerEvent[] = [launch(), objective(SCORE, 'above', 80.82, 0.5), base({ [SCORE]: 80.82 })];
    l.push(prereg(1, 0, rate(2), null, withRate(2)), judged(l, 1, { [SCORE]: 78.8 }, fell('f-1')));
    l.push(prereg(2, 1, { kind: 'recipe', target: 'learningRate', value: 1 }, 'f-1'));
    expect(standings(l, false, TRAINED)[0]?.standing).toBe('counted');
  });
});

describe("model training: the readings' hours (R32)", () => {
  const GAP = 'behaviour.pass-pct@gap-1.1';
  function ran(): LedgerEvent[] {
    const l: LedgerEvent[] = [
      launch({ budget: { iterations: null, wallClockHours: 20, gpuHours: 18 } }),
      objective(SCORE, 'above', 80.82, 0.5),
      base({ [SCORE]: 80.82 }),
    ];
    l.push(prereg(1, 0, data('add-rows:call')), judged(l, 1, { [SCORE]: 82.0 }, null, 7.5));
    return l;
  }

  it("charges nothing for the base's medians at parity, and the hours of the base's and the best's readings on a joined set", () => {
    const l = ran();
    expect([used(l, false, TRAINED).wallClockHours, used(l, false, TRAINED).gpuHours]).toEqual([7.5, 7.5]);
    l.push(
      { event: 'reading', at: AT, iteration: 0, numbers: { [GAP]: 40 }, wallClockHours: 4.5, gpuHours: 4 },
      { event: 'reading', at: AT, iteration: 1, numbers: { [GAP]: 46 }, wallClockHours: 1.5, gpuHours: 1.2 },
    );
    const u = used(l, false, TRAINED);
    expect([u.wallClockHours, u.gpuHours, u.iterations]).toEqual([13.5, 12.7, 1]);
  });

  it('ends the run on the budget of wall-clock hours that the readings reach', () => {
    const l = ran();
    l.push({ event: 'reading', at: AT, iteration: 0, numbers: { [GAP]: 40 }, wallClockHours: 12.5, gpuHours: 1 });
    expect(runEnd(l, NOW, TRAINED)).toEqual({ result: 'objectives not met: budget (wall-clock hours)', best: 1 });
  });

  it('ends the run on the budget of GPU hours when the wall-clock hours are within theirs (A24: every line reached)', () => {
    const l = ran();
    l.push({ event: 'reading', at: AT, iteration: 0, numbers: { [GAP]: 40 }, wallClockHours: 11, gpuHours: 10.5 });
    expect([used(l, false, TRAINED).wallClockHours, used(l, false, TRAINED).gpuHours]).toEqual([18.5, 18]);
    expect(runEnd(l, NOW, TRAINED)).toEqual({ result: 'objectives not met: budget (GPU hours)', best: 1 });
  });
});

describe('model training: number keys and the launch time', () => {
  it('refuses a key with an empty or missing version, and compares a whole one', () => {
    expect(() => {
      comparable('x@s.', 'x@s.0');
    }).toThrow('x@s. is no number key');
    expect(() => {
      comparable('x@s', 'x@s.0');
    }).toThrow('x@s is no number key');
    expect(() => {
      comparable('x@s.0', 'x@s.0');
    }).not.toThrow();
  });

  it('throws on a launch time that is no time when a ceiling of days is set', () => {
    const l: LedgerEvent[] = [launch({ at: 'yesterday', ceiling: { days: 3, iterations: null } })];
    expect(() => runEnd(l, NOW, TRAINED)).toThrow("the launch's time yesterday is no time");
  });
});

describe('model training: a sweep in the ledger (R3a, R3c; Answered 48)', () => {
  const rate = (value: number): Change => ({ kind: 'recipe', target: 'learningRate', value });
  const withRate = (value: number): Trained => ({ ...TRAINED, recipe: { ...TRAINED.recipe, learningRate: value } });
  const fell = (id: string, key = 'recipe/learningRate/tool-gate.score@select/down'): VerdictEvent['finding'] => ({
    id,
    key,
    measure: SCORE,
    moved: -2.1,
    threshold: 0.5,
  });
  const sweep = (
    iteration: number,
    parent: number,
    over: string,
    values: number[],
    actsOn: string | null = null,
    trained: Trained = TRAINED,
  ): PreregistrationEvent => ({
    event: 'preregistration',
    at: AT,
    iteration,
    parent,
    kind: over === 'seed' ? 'seed' : 'recipe',
    target: over,
    value: null,
    actsOn,
    predictions: {},
    sweep: { over, arms: values.length, values },
    text: '',
    trained,
  });
  const start = (): LedgerEvent[] => [launch(), objective(SCORE, 'above', 80.82, 0.5), base({ [SCORE]: 80.82 })];
  const armed = (v: VerdictEvent, arm: number): VerdictEvent => ({ ...v, arm });

  it('never finds a seed sweep informative, its effect and the next acting on it notwithstanding', () => {
    const l = start();
    l.push(sweep(1, 0, 'seed', [1, 2, 3, 4]));
    l.push(armed(judged(l, 1, { [SCORE]: 78.7 }, fell('f-1', 'seed/seed/tool-gate.score@select/down')), 2));
    l.push(prereg(2, 0, data('add-rows:call'), 'f-1'));
    expect(standings(l, false, TRAINED)[0]?.standing).toBe('counted');
  });

  it("finds a field sweep's finding by its arm's value: the reverse of its parent's change counted, another informative", () => {
    const ledger = (arm: number): LedgerEvent[] => {
      const l = start();
      l.push(prereg(1, 0, rate(2), null, withRate(2)), judged(l, 1, { [SCORE]: 80.9 }));
      l.push(sweep(2, 1, 'learningRate', [1, 4], null, withRate(2)));
      l.push(armed(judged(l, 2, { [SCORE]: 78.7 }, fell('f-2')), arm));
      l.push(prereg(3, 0, data('add-rows:call'), 'f-2'));
      return l;
    };
    expect(standings(ledger(0), false, TRAINED)[1]?.standing).toBe('counted');
    expect(standings(ledger(1), false, TRAINED)[1]?.standing).toBe('informative');
  });

  it("gives a field sweep's child the recipe of the arm its verdict names, for the child's child's reversal", () => {
    const ledger = (arm: number): LedgerEvent[] => {
      const l = start();
      l.push(sweep(1, 0, 'learningRate', [2, 3]), armed(judged(l, 1, { [SCORE]: 80.9 }), arm));
      l.push(prereg(2, 1, rate(5), null, withRate(5)), judged(l, 2, { [SCORE]: 81.5 }));
      l.push(prereg(3, 2, rate(2), null, withRate(2)), judged(l, 3, { [SCORE]: 79.4 }, fell('f-3')));
      l.push(prereg(4, 0, data('add-rows:call'), 'f-3'));
      return l;
    };
    expect(standings(ledger(0), false, TRAINED)[2]?.standing).toBe('counted');
    expect(standings(ledger(1), false, TRAINED)[2]?.standing).toBe('informative');
  });

  it('takes a field sweep acting on a finding as a use when its target differs, and none when it is the same', () => {
    const ledger = (over: string): LedgerEvent[] => {
      const l = start();
      l.push(prereg(1, 0, rate(2), null, withRate(2)), judged(l, 1, { [SCORE]: 78.7 }, fell('f-1')));
      l.push(sweep(2, 0, over, [8, 32], 'f-1'));
      return l;
    };
    expect(standings(ledger('rank'), false, TRAINED)[0]?.standing).toBe('informative');
    expect(standings(ledger('learningRate'), false, TRAINED)[0]?.standing).toBe('counted');
    const seed = start();
    seed.push(prereg(1, 0, rate(2), null, withRate(2)), judged(seed, 1, { [SCORE]: 78.7 }, fell('f-1')));
    seed.push(sweep(2, 0, 'seed', [1, 2], 'f-1'));
    expect(standings(seed, false, TRAINED)[0]?.standing).toBe('counted');
  });

  it("throws on a sweep's pre-registration whose fields disagree, and a field sweep's change with no arm", () => {
    const s = sweep(1, 0, 'rank', [8, 32]);
    expect(changeOfPreregistration(s, 1)).toEqual({ kind: 'recipe', target: 'rank', value: 32 });
    expect(changeOfPreregistration(sweep(1, 0, 'seed', [1, 2]), null)).toBeNull();
    expect(() => changeOfPreregistration(s)).toThrow('the pre-registration of iteration 1: its sweep has no arm null');
    expect(() => changeOfPreregistration(s, 2)).toThrow('the pre-registration of iteration 1: its sweep has no arm 2');
    expect(() => changeOfPreregistration({ ...s, kind: 'seed' }, 0)).toThrow(
      'the pre-registration of iteration 1: a sweep over rank is kind recipe, target rank',
    );
    expect(() => changeOfPreregistration({ ...sweep(1, 0, 'seed', [1, 2]), kind: 'recipe' })).toThrow(
      'the pre-registration of iteration 1: a seed sweep is kind and target seed',
    );
    expect(() => changeOfPreregistration({ ...s, sweep: { over: 'rank', arms: 3, values: [8, 32] } }, 0)).toThrow(
      'the pre-registration of iteration 1: its sweep of 3 arms gives 2 values and a value',
    );
  });
});
