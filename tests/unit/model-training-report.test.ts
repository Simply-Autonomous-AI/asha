// The run's report, drawn from the ledger alone by a deterministic renderer (docs/plans/archive/model-training-team.md R17,
// R3c; A16).

import { describe, expect, it } from 'vitest';

import type {
  LaunchEvent,
  LedgerEvent,
  ObjectiveEvent,
  PreregistrationEvent,
  VerdictEvent,
} from '../../images/model-training-director/src/ledger.js';
import { NO_CEILING, renderReport } from '../../images/model-training-director/src/report.js';

const AT = '2026-11-26T00:00:00.000Z';
const LATER = '2026-11-27T12:00:00.000Z';
const TRAINED: PreregistrationEvent['trained'] = {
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

function objective(
  key: string,
  compare: ObjectiveEvent['compare'],
  value: number,
  threshold: number,
  from: ObjectiveEvent['from'] = 'job',
): ObjectiveEvent {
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
    tolerance: compare === 'within' ? 0.02 : null,
    threshold,
    from,
  };
}

/** The build notes' five objectives: 676 keys. */
const NOTES_OBJECTIVES = [
  objective('tool-gate.score@select.0', 'above', 80.82, 0.376),
  objective('tool-gate.looped-pct@select.0', 'at most', 0.68, 0.376),
  objective('loop-gate.stop.share@positions.0', 'at least', 90, 0.5),
  objective('loop-gate.stop.mean-gap@positions.0', 'within', 0.3, 0.005),
  objective('behaviour.pass-pct@checkout.1', 'at least', 95, 0.5, { update: { 'checkout.0': 40, 'checkout.1': 41.5 } }),
];

const baseReading = (score: number): LedgerEvent => ({
  event: 'job',
  at: AT,
  iteration: 0,
  block: 'score',
  job: `j-base-${String(score)}`,
  state: 'succeeded',
  numbers: { 'tool-gate.score@select.0': score },
});

function prereg(iteration: number, parent: number, text: string): PreregistrationEvent {
  return {
    event: 'preregistration',
    at: AT,
    iteration,
    parent,
    kind: 'data',
    target: 'add-rows:answer-after-result',
    value: null,
    actsOn: null,
    predictions: { 'tool-gate.score@select': 'up' },
    sweep: null,
    text,
    trained: TRAINED,
  };
}

function verdict(iteration: number, score: number, hours: number, cause = 'the rows taught the call'): VerdictEvent {
  return {
    event: 'verdict',
    at: LATER,
    iteration,
    numbers: { 'tool-gate.score@select.0': score },
    met: [],
    missed: ['tool-gate.score'],
    better: false,
    finding: null,
    cause,
    wallClockHours: hours,
    gpuHours: hours,
  };
}

const start = (extra: Partial<LaunchEvent> = {}): LedgerEvent[] => [
  launch(extra),
  ...NOTES_OBJECTIVES,
  { event: 'thresholds', at: AT, values: { 'tool-gate.score@select.0': 0.75 } },
  baseReading(80.45),
  baseReading(80.82),
  baseReading(81.2),
];

const oneIteration = (extra: Partial<LaunchEvent> = {}): LedgerEvent[] => [
  ...start(extra),
  prereg(1, 0, 'add rows that answer after the result'),
  verdict(1, 80.9, 7.5),
];

const render = (events: readonly LedgerEvent[]): string => renderReport(events, TRAINED);

describe('model training: the report (A16)', () => {
  it('draws the same bytes from the same ledger twice', () => {
    expect(render(oneIteration())).toBe(render(oneIteration()));
  });

  it("escapes markup in a member's text", () => {
    const html = render([
      ...start(),
      prereg(1, 0, '<script>alert("rows")</script> & more'),
      verdict(1, 80.9, 7.5, '<b>bold</b>'),
    ]);
    expect(html).toContain('&lt;script&gt;alert(&quot;rows&quot;)&lt;/script&gt; &amp; more');
    expect(html).toContain('&lt;b&gt;bold&lt;/b&gt;');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<b>');
  });

  it('shows each iteration with its parent and its standing', () => {
    const html = render([...oneIteration(), prereg(2, 0, 'more rows'), verdict(2, 80.7, 7.5)]);
    expect(html).toContain(
      '<tr id="iteration-1"><td>1</td><td>0</td><td>data add-rows:answer-after-result</td><td>tool-gate.score@select up</td><td>tool-gate.score@select.0 80.9</td><td>not better; missed tool-gate.score</td><td>none</td><td>counted</td>',
    );
    expect(html).toContain('<tr id="iteration-2"><td>2</td><td>0</td>');
  });

  it('with no ceiling prints the sentence, and with one the ceiling used and left instead', () => {
    expect(render(oneIteration())).toContain(`<p class="ceiling">${NO_CEILING}</p>`);
    expect(NO_CEILING).toBe('no ceiling: this run ends only by its objectives, by stalling, or by you');
    const ceiled = render(oneIteration({ ceiling: { days: 30, iterations: 6 } }));
    expect(ceiled).toContain(
      '<p class="ceiling">ceiling: 1 of 6 iterations used, 5 left; 1.5 of 30 days used, 28.5 left</p>',
    );
    expect(ceiled).not.toContain(NO_CEILING);
    expect(render(oneIteration({ ceiling: { days: null, iterations: 6 } }))).toContain(
      '<p class="ceiling">ceiling: 1 of 6 iterations used, 5 left</p>',
    );
    expect(render(oneIteration({ ceiling: { days: 30, iterations: null } }))).toContain(
      '<p class="ceiling">ceiling: 1.5 of 30 days used, 28.5 left</p>',
    );
  });

  it('shows the stall count, and the budget used and left', () => {
    expect(render(oneIteration())).toContain('<p class="budget">stall: 1 of 5; no budget</p>');
    expect(render(oneIteration({ budget: { iterations: 10, wallClockHours: null, gpuHours: 100 } }))).toContain(
      '<p class="budget">stall: 1 of 5; budget: 1 of 10 iterations used, 9 left; 7.5 of 100 GPU hours used, 92.5 left</p>',
    );
  });

  it("prints the build notes' 676 keys at the launch, 212 days after an iteration of 7.5 hours, 936 and 293 after a join", () => {
    expect(render(start())).toContain('<p class="keys">676 keys</p>');
    expect(render(oneIteration())).toContain('<p class="keys">676 keys, 212 days</p>');
    const joined = [
      ...oneIteration(),
      objective('behaviour.pass-pct@gap-1.1', 'above', 40, 2, { iteration: 1, gap: 'refusals of a missing tool' }),
    ];
    expect(render(joined)).toContain('<p class="keys">936 keys, 293 days</p>');
  });

  it("shows each threshold with the base's three readings, and each objective with where it came from", () => {
    const html = render([
      ...oneIteration(),
      objective('behaviour.pass-pct@gap-1.1', 'above', 40, 2, { iteration: 1, gap: 'refusals of a missing tool' }),
    ]);
    expect(html).toContain('<tr><td>tool-gate.score@select.0</td><td>0.75</td><td>80.45, 80.82, 81.2</td></tr>');
    expect(html).toContain('<td>tool-gate.score@select.0</td><td>above 80.82</td><td>the job</td>');
    expect(html).toContain(
      '<td>behaviour.pass-pct@checkout.1</td><td>at least 95</td><td>an update, from checkout.0 40, checkout.1 41.5</td>',
    );
    expect(html).toContain(
      '<td>behaviour.pass-pct@gap-1.1</td><td>above 40</td><td>the gap of iteration 1: refusals of a missing tool</td>',
    );
    expect(html).toContain('<td>loop-gate.stop.mean-gap@positions.0</td><td>within 0.02 of 0.3</td><td>the job</td>');
  });

  it("reads the base's readings from its score and measure jobs alone, not a parity or defects job holding the key", () => {
    const parity: LedgerEvent = { ...(baseReading(79.0) as object), block: 'parity', job: 'j-parity' } as LedgerEvent;
    const defects: LedgerEvent = {
      ...(baseReading(78.0) as object),
      block: 'defects',
      job: 'j-defects',
    } as LedgerEvent;
    const measured: LedgerEvent = {
      ...(baseReading(81.0) as object),
      block: 'measure',
      job: 'j-measure',
    } as LedgerEvent;
    const [first, ...rest] = start();
    const html = render([first as LedgerEvent, parity, defects, ...rest, measured]);
    expect(html).toContain('<tr><td>tool-gate.score@select.0</td><td>0.75</td><td>80.45, 80.82, 81.2, 81</td></tr>');
  });
});

/** An iteration whose finding moved the score down by 2.0 against the base, beyond its threshold of 0.376. */
function informativeVerdict(): VerdictEvent {
  return {
    ...verdict(2, 78.82, 6),
    finding: {
      id: 'f-2',
      key: 'data/add-rows:answer-after-result/tool-gate.score@select/down',
      measure: 'tool-gate.score@select.0',
      moved: -2,
      threshold: 0.376,
    },
  };
}

/**
 * A run of two iterations that ended (R3c): the first counted, the second's finding pending at the end, a gap named and
 * not measured, a recipe change, a reading of a joined set charged to the budget, and the result.
 */
function ended(): LedgerEvent[] {
  const recipe: PreregistrationEvent = {
    ...prereg(2, 0, 'a lower rate'),
    kind: 'recipe',
    target: 'learningRate',
    value: 0.00005,
    trained: { ...TRAINED, recipe: { ...TRAINED.recipe, learningRate: 0.00005 } },
  };
  return [
    ...oneIteration({ budget: { iterations: 4, wallClockHours: 40, gpuHours: null } }),
    recipe,
    informativeVerdict(),
    {
      event: 'gap',
      at: LATER,
      iteration: 2,
      by: 'analyst',
      set: 'gap-1',
      outcome: 'gap not measured: gap-1 (the base passes 96.0, outside 10 to 90)',
      tried: 1,
      of: 2,
    },
    {
      event: 'reading',
      at: LATER,
      iteration: 0,
      numbers: { 'behaviour.pass-pct@gap-1.1': 96 },
      wallClockHours: 1.5,
      gpuHours: 1,
    },
    { event: 'result', at: LATER, result: 'objectives not met: budget (iterations)', best: 0 },
  ];
}

const ENDED = [
  '<!doctype html>',
  '<html lang="en"><head><meta charset="utf-8"><title>Training run</title></head><body>',
  '<h1>Training run</h1>',
  '<p class="result">objectives not met: budget (iterations); best iteration 0</p>',
  '<p class="keys">676 keys, 169 days</p>',
  `<p class="ceiling">${NO_CEILING}</p>`,
  '<p class="budget">stall: 2 of 5; budget: 2 of 4 iterations used, 2 left; 15 of 40 wall-clock hours used, 25 left</p>',
  '<p class="sets">sets in force: select.0, positions.0, checkout.1; reported: none</p>',
  '<table class="objectives"><tr><th>objective</th><th>to reach</th><th>from</th></tr>' +
    '<tr><td>tool-gate.score@select.0</td><td>above 80.82</td><td>the job</td></tr>' +
    '<tr><td>tool-gate.looped-pct@select.0</td><td>at most 0.68</td><td>the job</td></tr>' +
    '<tr><td>loop-gate.stop.share@positions.0</td><td>at least 90</td><td>the job</td></tr>' +
    '<tr><td>loop-gate.stop.mean-gap@positions.0</td><td>within 0.02 of 0.3</td><td>the job</td></tr>' +
    '<tr><td>behaviour.pass-pct@checkout.1</td><td>at least 95</td><td>an update, from checkout.0 40, checkout.1 41.5</td></tr></table>',
  '<table class="thresholds"><tr><th>number</th><th>threshold</th><th>the base\'s readings</th></tr>' +
    '<tr><td>tool-gate.score@select.0</td><td>0.75</td><td>80.45, 80.82, 81.2</td></tr></table>',
  '<table class="iterations"><tr><th>iteration</th><th>parent</th><th>change</th><th>predictions</th><th>results</th>' +
    '<th>verdict</th><th>finding</th><th>standing</th><th>why</th><th>cause</th></tr>' +
    '<tr id="iteration-1"><td>1</td><td>0</td><td>data add-rows:answer-after-result</td><td>tool-gate.score@select up</td>' +
    '<td>tool-gate.score@select.0 80.9</td><td>not better; missed tool-gate.score</td><td>none</td><td>counted</td>' +
    '<td>add rows that answer after the result</td><td>the rows taught the call</td></tr>' +
    '<tr id="iteration-2"><td>2</td><td>0</td><td>recipe learningRate 0.00005</td><td>tool-gate.score@select up</td>' +
    '<td>tool-gate.score@select.0 78.82</td><td>not better; missed tool-gate.score</td>' +
    '<td>f-2 data/add-rows:answer-after-result/tool-gate.score@select/down moved -2 against 0.376</td><td>counted</td>' +
    '<td>a lower rate</td><td>the rows taught the call</td></tr></table>',
  '<ul class="gaps"><li>iteration 2, analyst: gap not measured: gap-1 (the base passes 96.0, outside 10 to 90)</li></ul>',
  '</body></html>',
  '',
].join('\n');

describe('model training: the report of a run that ended (A16, R3c)', () => {
  it('is these bytes: no iteration pending, the budget counted in full with the reading charged, the gaps and the result', () => {
    expect(render(ended())).toBe(ENDED);
  });

  it('shows the second iteration pending and charges it nothing while the run goes on', () => {
    const going = ended().filter((e) => e.event !== 'result');
    const html = render(going);
    expect(html).toContain('<td>pending</td>');
    expect(html).toContain(
      '<p class="budget">stall: 1 of 5; budget: 1 of 4 iterations used, 3 left; 9 of 40 wall-clock hours used, 31 left</p>',
    );
  });

  it('draws a run its user continued after its result as one going on, as before the result (R24)', () => {
    const going = ended().filter((e) => e.event !== 'result');
    const continued: LedgerEvent[] = [
      ...ended(),
      { event: 'continued', at: LATER, result: 'objectives not met: budget (iterations)' },
    ];
    expect(render(continued)).toBe(render(going));
    expect(render(continued)).not.toContain('<p class="result">');
  });

  it('shows an iteration pre-registered and not yet measured as running', () => {
    const html = render([...start(), prereg(1, 0, 'rows')]);
    expect(html).toContain('<td></td><td>not measured</td><td>none</td><td>running</td><td>rows</td><td></td></tr>');
  });
});

/** A sweep's pre-registration (R3a, Answered 48): `value` null, its arms' values in `sweep`. */
function sweepOf(iteration: number, parent: number, over: string, values: number[]): PreregistrationEvent {
  return {
    ...prereg(iteration, parent, `a sweep over ${over}`),
    kind: over === 'seed' ? 'seed' : 'recipe',
    target: over,
    sweep: { over, arms: values.length, values },
  };
}

/** The `change` cell's text of iteration `n`'s row. */
const changeCell = (html: string, n: number): string | undefined =>
  new RegExp(`<tr id="iteration-${String(n)}"><td>${String(n)}</td><td>\\d+</td><td>([^<]*)</td>`).exec(html)?.[1];

describe("model training: a sweep's row in the report (R17, R3a, Answered 48)", () => {
  it("shows a field sweep's values and the arm its verdict names, at that arm's value", () => {
    const html = render([...start(), sweepOf(1, 0, 'rank', [8, 32, 64]), { ...verdict(1, 80.9, 7.5), arm: 1 }]);
    expect(changeCell(html, 1)).toBe('SWEEP rank 8,32,64; arm 1: rank 32');
  });

  it("shows a seed sweep's seeds and the arm its verdict names", () => {
    const html = render([...start(), sweepOf(1, 0, 'seed', [1, 2, 3, 4]), { ...verdict(1, 80.9, 7.5), arm: 2 }]);
    expect(changeCell(html, 1)).toBe('SWEEP seed 1,2,3,4; arm 2: seed 3');
  });

  it('shows a sweep not yet measured by its values alone, as running', () => {
    const html = render([...start(), sweepOf(1, 0, 'learningRate', [0.0001, 0.00005])]);
    expect(changeCell(html, 1)).toBe('SWEEP learningRate 0.0001,0.00005');
    expect(html).toContain('<td>running</td><td>a sweep over learningRate</td>');
  });

  it('throws on a verdict naming an arm its sweep does not have', () => {
    const events = [...start(), sweepOf(1, 0, 'rank', [8, 32]), { ...verdict(1, 80.9, 7.5), arm: 2 }];
    expect(() => render(events)).toThrow('the verdict of iteration 1 names arm 2, which its sweep of 2 arms lacks');
  });

  it('shows a change that is no sweep as before', () => {
    expect(changeCell(render(oneIteration()), 1)).toBe('data add-rows:answer-after-result');
  });
});

// R32 (A35): "An iteration that meets every objective in force goes to the release check at once: a `GAP` in its own
// answers writes no set, and is carried in the report … as a gap named and not measured."
describe('model training: the gap of an iteration that met every objective (R32, A35)', () => {
  const met = (gap?: string): VerdictEvent => ({
    ...verdict(1, 81.5, 7.5),
    met: ['tool-gate.score'],
    missed: [],
    better: true,
    ...(gap === undefined ? {} : { gap }),
  });

  it('lists the gap as named and not measured, by the analyst, after any gap event', () => {
    const html = render([...start(), prereg(1, 0, 'rows'), met('refunds are not measured')]);
    expect(html).toContain(
      '<ul class="gaps"><li>iteration 1, analyst: gap named and not measured: refunds are not measured (it met every objective)</li></ul>',
    );
  });

  it("lists no gap for a met iteration that named none, nor a missed iteration's gap that a gap event settles", () => {
    expect(render([...start(), prereg(1, 0, 'rows'), met()])).not.toContain('class="gaps"');
    const missed: VerdictEvent = { ...verdict(1, 80.9, 7.5), gap: 'refunds are not measured' };
    expect(render([...start(), prereg(1, 0, 'rows'), missed])).not.toContain('class="gaps"');
  });
});

describe("model training: the intake's table in the report (R36, A39)", () => {
  const sha = (c: string): string => c.repeat(64);
  const INTAKE: LedgerEvent = {
    event: 'intake',
    at: AT,
    files: [
      {
        path: 'input/ITERATIONS.md',
        sha256: sha('5'),
        class: 'findings',
        slot: null,
        reason: 'earlier-ledger-or-report',
        applied: 'findings',
      },
      {
        path: 'input/a-rows.jsonl',
        sha256: sha('1'),
        class: 'training-rows',
        slot: 'train',
        reason: 'rows-in-training-form',
        unused: 'does-not-read-as-training-rows',
      },
      {
        path: 'input/held.md',
        sha256: sha('2'),
        class: 'notes',
        slot: 'notes',
        reason: 'prose-notes',
        applied: 'notes',
      },
      {
        path: 'input/notes.md',
        sha256: sha('6'),
        class: 'notes',
        slot: 'notes',
        reason: 'prose-notes',
        applied: 'notes',
      },
      {
        path: 'input/photo.heic',
        sha256: sha('7'),
        class: 'unused',
        slot: null,
        reason: 'not-recognised',
        unused: 'not-recognised',
      },
    ],
    rejected: [{ path: 'input/ITERATIONS.md', index: 1, rule: 'its direction is neither up nor down' }],
  };
  const NOTES: LedgerEvent = {
    event: 'notes',
    at: AT,
    files: [
      { path: 'input/held.md', given: false, code: 'matches-a-held-out-item' },
      { path: 'input/notes.md', given: true },
    ],
  };

  it("shows each file's class and where it went, a withheld notes file withheld, and each finding left out", () => {
    const [launched, ...rest] = oneIteration();
    const html = render([launched as LedgerEvent, INTAKE, NOTES, ...rest]);
    expect(html).toContain(
      [
        '<table class="intake"><tr><th>file</th><th>class</th><th>slot</th><th>reason</th><th>where it went</th></tr>',
        '<tr><td>input/ITERATIONS.md</td><td>findings</td><td></td><td>earlier-ledger-or-report</td><td>applied: findings</td></tr>',
        '<tr><td>input/a-rows.jsonl</td><td>training-rows</td><td>train</td><td>rows-in-training-form</td><td>unused: does-not-read-as-training-rows</td></tr>',
        '<tr><td>input/held.md</td><td>notes</td><td>notes</td><td>prose-notes</td><td>withheld: matches-a-held-out-item</td></tr>',
        '<tr><td>input/notes.md</td><td>notes</td><td>notes</td><td>prose-notes</td><td>applied: notes</td></tr>',
        '<tr><td>input/photo.heic</td><td>unused</td><td></td><td>not-recognised</td><td>unused: not-recognised</td></tr>',
        '<tr><td>input/ITERATIONS.md</td><td>finding</td><td>1</td><td>its direction is neither up nor down</td><td>left out</td></tr>',
        '</table>',
      ].join(''),
    );
    expect(html.indexOf('<table class="intake">')).toBeLessThan(html.indexOf('<table class="objectives">'));
  });

  it('escapes a file name, and draws no table and no line for a run with no intake', () => {
    const [launched, ...rest] = oneIteration();
    const named: LedgerEvent = {
      ...INTAKE,
      files: [{ ...INTAKE.files[0], path: 'input/<b>.md' } as (typeof INTAKE.files)[number]],
      rejected: [],
    };
    const html = render([launched as LedgerEvent, named, ...rest]);
    expect(html).toContain('<td>input/&lt;b&gt;.md</td>');
    // The report with an intake is the report without one and the table's one line.
    const table = html.split('\n').find((line) => line.startsWith('<table class="intake">')) ?? '';
    expect(html.replace(`${table}\n`, '')).toBe(render(oneIteration()));
    expect(render(oneIteration())).not.toContain('intake');
  });
});
