// The defect-hunter's turn of an iteration (docs/plans/archive/model-training-team.md R7, R32; the team table's forms; the
// plan's Answered 69 and 72): the numbers file by position from the iteration's measuring results, the `LAB … ON …`
// and `NONE` forms, the `lab` job on the job it names with its numbers taken by labNumbers alone, the `PATTERN` and
// `GAP` answer, and the gap a set is written for when the analyst named none. Pure; the turns that run it are in
// model-training-director.test.ts's gap block. No model.

import { describe, expect, it } from 'vitest';

import { argumentsOf } from '../../images/model-training-director/src/arguments.js';
import { gapLine } from '../../images/model-training-director/src/gaps.js';
import {
  huntStep,
  hunterGap,
  labAsk,
  measuringJobs,
  numbersFile,
  parseLab,
  parsePattern,
  patternAsk,
} from '../../images/model-training-director/src/hunt.js';
import {
  ledgerLine,
  parseLedger,
  type JobEvent,
  type LedgerEvent,
} from '../../images/model-training-director/src/ledger.js';
import { AT, BASE, common, sha } from '../helpers/model-training-turns.js';

const POS = 'c000000000000a07';
const TRAIN = 'c000000000000b01';
const FUSE = 'c000000000000b02';
const SCORE = 'c000000000000b05';
const DEFECTS = 'c000000000000b06';
const MEASURE = 'c000000000000b07';
const KEY = 'loop-gate.stop.share@positions.0';

const job = (block: string, id: string, extra: Partial<JobEvent> = {}): JobEvent => ({
  event: 'job',
  at: AT,
  iteration: 1,
  block,
  job: id,
  state: 'succeeded',
  ...extra,
});
const verdict = (gap?: string): LedgerEvent => ({
  event: 'verdict',
  at: AT,
  iteration: 1,
  numbers: { [KEY]: 88, 'tool-gate.score@select.0': 71 },
  met: [],
  missed: [KEY],
  better: true,
  finding: null,
  cause: 'slower',
  wallClockHours: 3,
  gpuHours: 3,
  ...(gap === undefined ? {} : { gap }),
});
const hunt = (e: Record<string, unknown>): LedgerEvent =>
  ({ event: 'hunt', at: AT, iteration: 1, ...e }) as LedgerEvent;
const LAB = hunt({ step: 'lab', script: 'lab/attn.py', block: 'fuse', on: 1, job: FUSE });
const NONE = hunt({ step: 'lab', script: null, block: null, on: null, job: null });
const RAN = hunt({ step: 'ran', job: 'c000000000000c01', numbers: { m001: 0.25, m002: 3 }, reason: null });

/** Iteration 1 read: positions by `measure`, select by `score` and `defects`, and its verdict. */
const ITERATION: readonly LedgerEvent[] = [
  { event: 'thresholds', at: AT, values: { [KEY]: 2 } },
  {
    event: 'frozen',
    at: AT,
    set: 'positions',
    version: 0,
    kind: 'loop-gate',
    items: 3,
    sha256: sha('a'),
    job: POS,
    written: false,
  },
  job('train', TRAIN),
  job('fuse', FUSE),
  job('measure', MEASURE, { of: 'positions.0', reading: 1, numbers: { [KEY]: 88 } }),
  job('score', SCORE, { of: 'select.0', reading: 1, numbers: { 'tool-gate.score@select.0': 71 } }),
  job('defects', DEFECTS, { of: 'select.0', reading: 1, numbers: {} }),
];

describe('model training director: where the defect-hunter stands (R7, Answered 72)', () => {
  it('asks for a lab script after a verdict, runs the one it names, asks for its pattern, and is over', () => {
    const v = verdict();
    expect([
      huntStep(ITERATION),
      huntStep([...ITERATION, v]),
      huntStep([...ITERATION, v, NONE]),
      huntStep([...ITERATION, v, LAB]),
      huntStep([...ITERATION, v, LAB, RAN]),
      huntStep([...ITERATION, v, LAB, hunt({ step: 'ran', job: null, numbers: null, reason: 'refused' })]),
      huntStep([...ITERATION, v, LAB, RAN, hunt({ step: 'pattern', pattern: 'p', gap: null, withheld: false })]),
    ]).toEqual([
      null,
      { step: 'ask-lab', iteration: 1 },
      null,
      { step: 'run', iteration: 1, script: 'lab/attn.py', block: 'fuse', on: 1, job: FUSE },
      { step: 'ask-pattern', iteration: 1, numbers: { m001: 0.25, m002: 3 } },
      null,
      null,
    ]);
  });

  it('reads LAB … ON … and NONE, refusing another script, block, iteration or a block the iteration never ran', () => {
    const events = [...ITERATION, verdict()];
    expect([
      parseLab('I will look at the fused weights.\nLAB lab/attn.py ON fuse 1', events, 1),
      parseLab('NONE', events, 1),
      parseLab('LAB lab/attn.py ON train 1', events, 1),
      parseLab('LAB lab/../x.py ON fuse 1', events, 1),
      parseLab('LAB notes.md ON fuse 1', events, 1),
      parseLab('LAB lab/a.py ON score 1', events, 1),
      parseLab('LAB lab/a.py ON fuse 2', events, 1),
      parseLab('LAB lab/a.py ON fuse x', events, 1),
      parseLab('LAB lab/a.py ON delta 1', events, 1),
      parseLab('LAB lab/a.py fuse 1', events, 1),
    ]).toEqual([
      { ok: true, value: { form: 'lab', script: 'lab/attn.py', block: 'fuse', on: 1, job: FUSE } },
      { ok: true, value: { form: 'none' } },
      { ok: true, value: { form: 'lab', script: 'lab/attn.py', block: 'train', on: 1, job: TRAIN } },
      { ok: false, fault: "lab/../x.py is not a file under lab/ of the channel's space" },
      { ok: false, fault: "notes.md is not a file under lab/ of the channel's space" },
      { ok: false, fault: 'score is not one of train, fuse, delta, influence' },
      { ok: false, fault: '2 is not an iteration up to 1' },
      { ok: false, fault: 'x is not an iteration up to 1' },
      { ok: false, fault: 'iteration 1 ran no delta job' },
      { ok: false, fault: 'the answer does not end LAB <script> ON <block> <iteration> or NONE' },
    ]);
  });

  it('reads PATTERN or NONE, optionally followed by GAP, and nothing else', () => {
    expect([
      parsePattern('Look.\nPATTERN long replies lose the call\nGAP calls after a long tool result'),
      parsePattern('PATTERN long replies lose the call'),
      parsePattern('NONE\nGAP refunds'),
      parsePattern('NONE'),
      parsePattern('GAP refunds'),
      parsePattern('pattern x'),
    ]).toEqual([
      { ok: true, value: { pattern: 'long replies lose the call', gap: 'calls after a long tool result' } },
      { ok: true, value: { pattern: 'long replies lose the call', gap: null } },
      { ok: true, value: { pattern: null, gap: 'refunds' } },
      { ok: true, value: { pattern: null, gap: null } },
      {
        ok: false,
        fault: 'the answer does not end PATTERN <one line> or NONE, optionally followed by GAP <one line>',
      },
      {
        ok: false,
        fault: 'the answer does not end PATTERN <one line> or NONE, optionally followed by GAP <one line>',
      },
    ]);
  });

  it('writes the numbers file by position, a set at a time, defect beside its score, and no id or text', () => {
    const measured = {
      ...common('measure', {}),
      block: 'measure',
      version: '1',
      set: { id: 'positions', version: 0, sha256: sha('a'), items: 2 },
      numbers: { 'loop-gate.stop.share': 50 },
      positions: { passed: [1, 0], assertion: [3, 3], tokens: [12, 40], ms: [800, 950] },
    } as const;
    const scored = {
      ...common('score', {}),
      block: 'score',
      version: '1',
      set: { id: 'select', version: 0, sha256: sha('b'), items: 3 },
      numbers: { 'tool-gate.score': 66.7 },
      positions: { passed: [1, 1, 0], assertion: [1, 2, 1], tokens: [30, 31, 512], ms: [700, 710, 4000] },
    } as const;
    const defected = {
      ...common('defects', {}),
      block: 'defects',
      version: '1',
      set: scored.set,
      numbers: { 'defects.at-cap-pct': 33.3 },
      byTool: {},
      positions: { defect: [0, 0, 3] },
    } as const;
    expect(
      JSON.parse(
        numbersFile([
          { of: 'positions.0', result: measured },
          { of: 'select.0', result: scored },
          { of: 'select.0', result: defected },
        ]),
      ),
    ).toEqual({
      sets: [
        { passed: [1, 0], assertion: [3, 3], tokens: [12, 40], ms: [800, 950] },
        { passed: [1, 1, 0], assertion: [1, 2, 1], tokens: [30, 31, 512], ms: [700, 710, 4000], defect: [0, 0, 3] },
      ],
    });
    expect(
      measuringJobs([...ITERATION, verdict(), job('measure', 'c0000000000000ff', { of: 'x.0', reading: 2 })], 1),
    ).toEqual(ITERATION.slice(4));
  });

  it('asks with the numbers by measure and set and the file, then with the lab numbers alone', () => {
    expect(labAsk([...ITERATION, verdict()], 1, 'training iteration 1 defect-hunter try 1', null)).toBe(
      [
        'training iteration 1 defect-hunter try 1',
        "Iteration 1's numbers, by measure and set:",
        `measured ${KEY} 88`,
        'measured tool-gate.score@select.0 71',
        'Its numbers by item position are /channel/lab/iteration-1.json: for each set it measured, in order, the lists passed (0 or 1), assertion, tokens and ms, and defect where a defects job read the set.',
        "To look for what the defect numbers miss, write a script of at most 262144 bytes under lab/ of the channel's space; it runs as python <script> <numbers file> <job output folder> <result file>, given that file and a copy of one job's output, and writes the result file as one JSON object of at most 256 keys m001 to m256 of finite numbers.",
        'Answer LAB <script> ON <block> <iteration>, the block one of train, fuse, delta, influence of an iteration up to 1, or NONE.',
      ].join('\n'),
    );
    expect(
      patternAsk(
        { step: 'ask-pattern', iteration: 1, numbers: { m001: 0.25 } },
        'training iteration 1 defect-hunter try 2',
        'the consult passed its bound',
      ),
    ).toBe(
      [
        'training iteration 1 defect-hunter try 2',
        "Your lab script's numbers for iteration 1:",
        'm001 0.25',
        'Answer PATTERN <one line> or NONE, optionally followed by GAP <one line>, a behaviour the sets do not measure.',
        'Your last answer was refused: the consult passed its bound. Answer again in your forms.',
      ].join('\n'),
    );
  });

  it("checks the lab command's arguments: the script, the numbers and exactly one job of the four", () => {
    const args = { script: '/channel/lab/a.py', numbers: '/channel/lab/iteration-1.json' };
    expect(argumentsOf('lab', { ...args, fuse: FUSE }, [BASE])).toEqual({ ...args, fuse: FUSE });
    expect(() => argumentsOf('lab', args, [BASE])).toThrow(
      "lab's argument train fuse, delta or influence must be given, exactly one: the job a lab script reads",
    );
    expect(() => argumentsOf('lab', { ...args, fuse: FUSE, train: TRAIN }, [BASE])).toThrow(
      "lab's argument train fuse, delta or influence must be given, exactly one",
    );
    expect(() => argumentsOf('lab', { ...args, score: SCORE }, [BASE])).toThrow("lab's argument score is not declared");
  });

  it('reads each hunt line in its form, by its step', () => {
    const lines = [NONE, LAB, RAN, hunt({ step: 'pattern', pattern: null, gap: 'x', withheld: false })];
    expect(parseLedger(lines.map(ledgerLine).join(''))).toEqual(lines);
    expect(() => parseLedger(ledgerLine(hunt({ step: 'look' })))).toThrow(
      'ledger line 1: "look" is no step of a hunt event',
    );
    expect(() => parseLedger(ledgerLine(hunt({ step: 'pattern', pattern: null, gap: null })))).toThrow('ledger line 1');
    expect(() => parseLedger(ledgerLine(hunt({ step: 'pattern', pattern: null, gap: null, withheld: null })))).toThrow(
      'ledger line 1',
    );
    expect(() =>
      parseLedger(ledgerLine(hunt({ step: 'ran', job: null, numbers: { m001: 'x' }, reason: null }))),
    ).toThrow('ledger line 1');
  });
});

describe("model training director: the gap is the analyst's, else the defect-hunter's (R32, Answered 72)", () => {
  const pattern = (gap: string | null, withheld = false) => hunt({ step: 'pattern', pattern: 'p', gap, withheld });
  it('takes the analyst’s gap first, the hunter’s when the analyst named none, and none withheld', () => {
    const v = verdict('refunds') as Extract<LedgerEvent, { event: 'verdict' }>;
    const w = verdict() as Extract<LedgerEvent, { event: 'verdict' }>;
    expect([
      gapLine([v, pattern('long results')], v),
      gapLine([w, pattern('long results')], w),
      gapLine([w, pattern('long results', true)], w),
      gapLine([w], w),
      hunterGap([w, pattern('long results')], 1),
    ]).toEqual([
      { line: 'refunds', by: 'analyst' },
      { line: 'long results', by: 'defect-hunter' },
      undefined,
      undefined,
      'long results',
    ]);
  });
});
