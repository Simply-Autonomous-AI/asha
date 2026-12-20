// The ledger's lines, each checked against its event's closed form (docs/plans/archive/model-training-team.md R17, R35; its
// build notes' ledger.jsonl example, one line of each event below): a line that is not JSON, not an object or not of
// its form throws naming its line, and an imported finding carries nothing but its id, key and source (A38).

import { describe, expect, it } from 'vitest';

import { NOT_A_MEASUREMENT, parseLedger } from '../../images/model-training-director/src/ledger.js';

const AT = '2026-11-26T00:00:00.000Z';
const SHA = 'c'.repeat(64);
const SCORE = 'tool-gate.score@select.0';

/** One line of each event of the build notes' example, with the fields the director adds. */
const LINES: Readonly<Record<string, Record<string, unknown>>> = {
  launch: { at: AT, event: 'launch', spec: { sha256: SHA }, stallIterations: 5, ceiling: null, budget: null },
  frozen: {
    at: AT,
    event: 'frozen',
    set: 'select',
    version: 0,
    kind: 'tool-gate',
    items: 266,
    sha256: SHA,
    job: 'j-1',
    written: false,
  },
  prepared: { at: AT, event: 'prepared', sets: ['select.0', 'positions.0'], datasets: [], leftOut: [] },
  job: {
    at: AT,
    event: 'job',
    iteration: 0,
    block: 'parity',
    job: 'j-2',
    state: 'succeeded',
    numbers: { [SCORE]: 80.82 },
  },
  thresholds: { at: AT, event: 'thresholds', values: { [SCORE]: 0.376 } },
  preregistration: {
    at: AT,
    event: 'preregistration',
    iteration: 3,
    parent: 2,
    kind: 'data',
    target: 'add-rows:answer-after-result',
    value: null,
    actsOn: 'f-2',
    predictions: { 'tool-gate.score@select': 'up', 'tool-gate.looped-pct@select': 'same' },
    sweep: null,
    text: 'rows that answer after the result',
    trained: {
      recipe: {
        learningRate: 0.0001,
        rank: 16,
        alpha: 32,
        dropout: 0,
        epochs: 1,
        stopAfter: 150,
        maxSeqTokens: 20000,
        gradAccum: 4,
      },
      weights: 'attention',
    },
  },
  served: {
    at: AT,
    iteration: 3,
    event: 'served',
    model: 'job j-3/model-q8_0.gguf',
    base: 'ministral-3-8b-instruct-2512-bf16',
    sha256: SHA,
    server: 3,
    chatTemplateSha256: SHA,
    arguments: 'R37',
  },
  collected: {
    at: AT,
    iteration: 3,
    event: 'collected',
    set: 'select.0',
    chunk: 1,
    of: 1,
    from: 1,
    to: 266,
    retried: 2,
    seconds: 3410,
  },
  verdict: {
    at: AT,
    event: 'verdict',
    iteration: 3,
    numbers: { [SCORE]: 82.34 },
    met: ['tool-gate.looped-pct'],
    missed: ['tool-gate.score'],
    better: false,
    finding: {
      id: 'f-3',
      key: 'data/add-rows:answer-after-result/tool-gate.score@select/up',
      measure: SCORE,
      moved: 1.52,
      threshold: 0.376,
    },
    cause: 'the rows taught the call',
    wallClockHours: 7.5,
    gpuHours: 6.9,
  },
  standing: { at: AT, event: 'standing', iteration: 3, standing: 'informative', by: 4 },
  notes: {
    at: AT,
    event: 'notes',
    files: [
      { path: 'notes.md', given: true },
      { path: 'input/old-notes.md', given: false, code: 'matches-a-held-out-item' },
    ],
  },
  objective: {
    at: AT,
    event: 'objective',
    measure: 'behaviour.pass-pct',
    set: 'gap-1',
    version: 1,
    compare: 'above',
    value: 40,
    tolerance: null,
    threshold: 2,
    from: { iteration: 3, gap: 'refusals of a missing tool' },
    band: [10, 90],
    bestOnIt: 46,
  },
  reading: {
    at: AT,
    event: 'reading',
    iteration: 2,
    numbers: { 'behaviour.pass-pct@gap-1.1': 46 },
    wallClockHours: 0.6,
    gpuHours: 0.5,
  },
  imported: {
    at: AT,
    event: 'imported',
    finding: {
      id: 'i-1',
      key: 'data/remove-rows:call/tool-gate.score@select/up',
      source: { path: 'input/I.md', sha256: SHA },
    },
  },
  gap: {
    at: AT,
    event: 'gap',
    iteration: 5,
    by: 'analyst',
    set: 'gap-2',
    outcome: 'gap not measured: gap-2 (the base passes 96.0, outside 10 to 90)',
    tried: 2,
    of: 2,
  },
  result: { at: AT, event: 'result', result: 'objectives not met: stalled', best: 2 },
};

const text = (lines: readonly unknown[]): string => lines.map((l) => `${JSON.stringify(l)}\n`).join('');
const line = (name: string, change: Record<string, unknown> = {}): Record<string, unknown> => ({
  ...LINES[name],
  ...change,
});

describe('model training: the ledger (R17, DOCS-001)', () => {
  it('reads one line of each event, keeping every one, in order (Answered 52)', () => {
    const all = Object.values(LINES);
    expect(parseLedger(text(all))).toEqual(all);
  });

  it("reads a train job's steps and whether stopAfter bound them (the strategy cases' sixth run, Status mtE)", () => {
    const trained = line('job', { block: 'train', steps: 150, stopAfterBound: true });
    expect(parseLedger(text([trained]))).toEqual([trained]);
  });

  it('reads an intake line in its closed form, each file applied or unused and never both (R36, Answered 70)', () => {
    const rows = { path: 'input/rows.jsonl', sha256: 'a'.repeat(64), class: 'training-rows', slot: 'train' };
    const intake = {
      at: AT,
      event: 'intake',
      files: [
        { ...rows, reason: 'rows-in-training-form', applied: 'train' },
        {
          path: 'input/x.heic',
          sha256: 'b'.repeat(64),
          class: 'unused',
          slot: null,
          reason: 'not-recognised',
          unused: 'not-recognised',
        },
      ],
      rejected: [{ path: 'input/ITERATIONS.md', index: 0, rule: 'holds the key source' }],
    };
    expect(parseLedger(text([intake]))).toEqual([intake]);
    expect(() => parseLedger(text([{ at: AT, event: 'intake', files: 6, rejected: [] }]))).toThrow(
      "ledger line 1: the intake event's files is not of its form",
    );
    const both = {
      ...rows,
      reason: 'rows-in-training-form',
      applied: 'train',
      unused: 'does-not-read-as-training-rows',
    };
    expect(() => parseLedger(text([{ ...intake, files: [both] }]))).toThrow(
      "ledger line 1: the intake event's files is not of its form",
    );
    const neither = { ...rows, reason: 'rows-in-training-form' };
    expect(() => parseLedger(text([{ ...intake, files: [neither] }]))).toThrow(
      "ledger line 1: the intake event's files is not of its form",
    );
    expect(() => parseLedger(text([{ ...intake, text: 'a note' }]))).toThrow(
      'ledger line 1: the intake event holds the key text, which it has not',
    );
    expect(() => parseLedger(text([{ ...intake, at: 'soon' }]))).toThrow(
      "ledger line 1: the intake event's at is not of its form",
    );
  });

  it('refuses a verdict line holding its event alone, naming its line and its first missing field', () => {
    expect(() => parseLedger(text([LINES.launch, { event: 'verdict' }]))).toThrow(
      'ledger line 2: the verdict event has no at',
    );
    expect(() => parseLedger(text([{ event: 'verdict', at: AT }]))).toThrow(
      'ledger line 1: the verdict event has no iteration',
    );
  });

  it('refuses a line that is not JSON, or JSON that is not an object, naming its line', () => {
    // The message opens with the line and "not JSON (": it matches "ledger line 2: not JSON (Unexpected end…)" and not
    // "ledger line 1: not JSON (…)". Tester: https://regex101.com/?regex=%5Eledger%20line%202%3A%20not%20JSON%20%5C%28
    expect(() => parseLedger(`${text([LINES.launch])}{"event": "result",\n`)).toThrow(/^ledger line 2: not JSON \(/);
    expect(() => parseLedger(`${text([LINES.launch])}null\n`)).toThrow('ledger line 2: not an object');
    expect(() => parseLedger('[1]\n')).toThrow('ledger line 1: not an object');
  });

  it('refuses an unknown event, a stray key, and a field not of its form', () => {
    expect(() => parseLedger(text([{ at: AT, event: 'score' }]))).toThrow(
      'ledger line 1: "score" is no event of the ledger',
    );
    expect(() => parseLedger(text([line('job', { transcript: 'x' })]))).toThrow(
      'ledger line 1: the job event holds the key transcript, which it has not',
    );
    expect(() => parseLedger(text([line('verdict', { better: 'no' })]))).toThrow(
      "ledger line 1: the verdict event's better is not of its form",
    );
    expect(() => parseLedger(text([line('launch', { at: 'yesterday' })]))).toThrow(
      "ledger line 1: the launch event's at is not of its form",
    );
    expect(() => parseLedger(text([line('objective', { band: [10] })]))).toThrow(
      "ledger line 1: the objective event's band is not of its form",
    );
  });

  it.each([
    ['a prediction that is not up, down or same', 'preregistration', { predictions: { s: 'sideways' } }, 'predictions'],
    ['a recipe missing a field', 'preregistration', { trained: { recipe: { rank: 16 }, weights: 'mlp' } }, 'trained'],
    ['a finding without its measure', 'verdict', { finding: { id: 'f', key: 'k', moved: 1, threshold: 1 } }, 'finding'],
    ['a version that is no whole number', 'objective', { version: 1.5 }, 'version'],
    ['a standing outside the four', 'standing', { standing: 'useful' }, 'standing'],
    [
      'a budget limit that is no whole number',
      'launch',
      { budget: { iterations: 2.5, wallClockHours: null, gpuHours: null } },
      'budget',
    ],
    ['a reading with no hours', 'reading', { wallClockHours: null }, 'wallClockHours'],
    ['a train job whose steps are no whole number', 'job', { steps: 1.5 }, 'steps'],
    ['a train job whose stopAfterBound is no flag', 'job', { stopAfterBound: 'yes' }, 'stopAfterBound'],
  ])('refuses %s', (_why, name, change, field) => {
    expect(() => parseLedger(text([line(name, change)]))).toThrow(
      `ledger line 1: the ${name} event's ${field} is not of its form`,
    );
  });

  it('refuses an imported finding that is null, and one whose source carries a score (A38)', () => {
    expect(() => parseLedger(text([line('imported', { finding: null })]))).toThrow(
      "ledger line 1: the imported event's finding is not of its form",
    );
    const scored = {
      ...(LINES.imported?.finding as object),
      source: { path: 'input/I.md', sha256: SHA, score: 91.78 },
    };
    expect(() => parseLedger(text([line('imported', { finding: scored })]))).toThrow(
      `ledger line 1: ${NOT_A_MEASUREMENT}`,
    );
    expect(() => parseLedger(text([line('imported', { baseline: 80.82 })]))).toThrow(
      `ledger line 1: ${NOT_A_MEASUREMENT}`,
    );
  });
});
