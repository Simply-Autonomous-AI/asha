// The fixed blocks' results as the director reads them (docs/plans/archive/model-training-team.md R5, R10, R14, R16; the
// lead's call, Answered 46): each block's closed result shape, the jobs it was given, and the lines a failed block,
// a chat template and a tensor count end a run with (A13, A26, A29's director half, A41's template lines).

import { describe, expect, it } from 'vitest';

import {
  BLOCKS,
  commandOf,
  failureLine,
  readResult,
  rowsFault,
  templateFault,
  tensorFault,
  type BlockResult,
} from '../../images/model-training-director/src/blocks.js';
import { argumentsOf, BLOCK_ARGUMENTS, givenOf } from '../../images/model-training-director/src/arguments.js';
import { defectPositions, scorePositions } from '../helpers/model-training-turns.js';

const JOB_A = '9f3c2a7b1d4e5f60';
const JOB_B = '0123456789abcdef';
const T1 = '1a2b'.repeat(16);
const T2 = '9f8e'.repeat(16);

const common = (block: string, given: Record<string, string> = {}) => ({
  block,
  version: '1',
  given,
  peakGiB: 262.4,
});

const quantise = (over: Record<string, unknown> = {}) => ({
  ...common('quantise', { fused: JOB_A }),
  chatTemplateSha256: T1,
  quantisation: 'Q8_0',
  engine: { id: 'llama-cpp-b1', commit: '620d2225c' },
  ...over,
});

const noShapes = {
  call: { added: 0, removed: 0, replaced: 0 },
  'answer-at-start': { added: 0, removed: 0, replaced: 0 },
  'answer-after-result': { added: 0, removed: 0, replaced: 0 },
  'text-and-call': { added: 0, removed: 0, replaced: 0 },
  other: { added: 0, removed: 0, replaced: 0 },
};

const importRows = (shapes: Partial<typeof noShapes>): Extract<BlockResult, { block: 'import-rows' }> => ({
  block: 'import-rows',
  version: '1',
  given: {},
  peakGiB: 4,
  rows: 1200,
  tokens: 900_000,
  shapes: { ...noShapes, ...shapes },
});

describe('model training blocks: the commands (Answered 39)', () => {
  it('names each of the 19 blocks by its command, `_` for `-`', () => {
    expect(BLOCKS.map(commandOf)).toEqual([
      'inspect',
      'import_rows',
      'export_rows',
      'review_data',
      'leak',
      'screen',
      'adapt_dataset',
      'export_evals',
      'validate_evals',
      'parity',
      'train',
      'fuse',
      'quantise',
      'measure',
      'score',
      'defects',
      'influence',
      'delta',
      'card',
    ]);
  });
});

describe('model training blocks: a result in its closed shape (R5, Answered 46)', () => {
  it("reads the notes' score result whole", () => {
    const score = {
      ...common('score', { set: JOB_A }),
      model: `job ${JOB_B}/model-q8_0.gguf`,
      set: { id: 'select', version: 0, sha256: T2, items: 266 },
      numbers: { 'tool-gate.score': 91.78, 'tool-gate.looped-pct': 1.37, 'tool-gate.text-with-call-pct': 2.63 },
      positions: scorePositions(266),
    };
    expect(readResult('score', score, { set: JOB_A })).toEqual({ ok: true, result: score });
  });

  it('reads each block of a minimal result', () => {
    const own: Record<string, Record<string, unknown>> = {
      inspect: { bytes: 48211907, count: 13412 },
      'export-rows': { rows: 30 },
      'review-data': { checked: 30, refused: 0 },
      leak: { matches: 0 },
      screen: { match: false },
      'adapt-dataset': { items: 2000, leftOut: 500 },
      'export-evals': { items: 266 },
      'validate-evals': {
        set: { id: 'checkout', version: 1, kind: 'behaviour', items: 190 },
        dropped: { schema: 1, duplicate: 9 },
        assertions: { call: 114, 'no-call': 38, answer: 38 },
      },
      parity: { tensors: 531 },
      train: { tokens: 900_000, checkpoints: 4 },
      fuse: { tensors: 531, chatTemplateSha256: T1 },
      measure: {
        set: { id: 'positions', version: 0, sha256: T2, items: 512 },
        numbers: { 'loop-gate.stop.share': 91 },
        positions: scorePositions(512),
      },
      defects: {
        set: { id: 'select', version: 0, sha256: T2, items: 266 },
        numbers: { 'defects.malformed-pct': 0.38 },
        byTool: {
          lookup_order: { base: 2, same: 1, none: 1, other: 0 },
          other: { base: 1, same: 0, none: 0, other: 1 },
        },
        positions: defectPositions(266),
      },
      influence: { numbers: { 'row-1': 0.2 } },
      delta: { numbers: { 'layer-0': 0.01 } },
      card: {},
    };
    const inputs = Object.entries(own).map(([block, fields]) => [block, { ...common(block), ...fields }] as const);
    const read = inputs.map(
      ([block, input]) => [block, readResult(block as (typeof BLOCKS)[number], input, {})] as const,
    );
    expect(read).toEqual(inputs.map(([block, input]) => [block, { ok: true, result: input }]));
    const imported = { ...importRows({}) };
    expect(readResult('import-rows', imported, {})).toEqual({ ok: true, result: imported });
    // `train` gives its steps and whether stopAfter bound them (Status mtE); a twin's row may leave both out.
    const stepped = { ...common('train'), tokens: 900_000, checkpoints: 6, steps: 150, stopAfterBound: true };
    expect(readResult('train', stepped, {})).toEqual({ ok: true, result: stepped });
    expect(readResult('train', { ...stepped, stopAfterBound: 1 }, {}).ok).toBe(false);
  });

  // A37: a number is taken from a score, a measure or a defects job alone; a block of any other offers none.
  it('fails the result of a block that measures nothing when it offers numbers, naming the key', () => {
    const others: Record<string, Record<string, unknown>> = {
      inspect: { bytes: 1, count: 1 },
      leak: { matches: 0 },
      parity: { tensors: 531 },
      train: { tokens: 900_000, checkpoints: 4 },
      fuse: { tensors: 531, chatTemplateSha256: T1 },
      card: {},
    };
    const read = Object.entries(others).map(([block, fields]) => [
      block,
      readResult(
        block as (typeof BLOCKS)[number],
        { ...common(block), ...fields, numbers: { 'loop-gate.stop.share': 99 } },
        {},
      ),
    ]);
    expect(read).toEqual(
      Object.keys(others).map((block) => [
        block,
        {
          ok: false,
          result: `stopped: block ${block} failed (result: the result holds numbers, which it has not)`,
          detail: 'the result holds numbers, which it has not',
        },
      ]),
    );
  });

  it('fails a quantise result with no engine id and commit (R26, A29), naming it', () => {
    const noEngine: Record<string, unknown> = quantise();
    delete noEngine['engine'];
    expect(readResult('quantise', noEngine, { fused: JOB_A })).toEqual({
      ok: false,
      result: 'stopped: block quantise failed (result: the result has no engine)',
      detail: 'the result has no engine',
    });
    expect(readResult('quantise', quantise({ engine: { id: 'llama-cpp-b1' } }), { fused: JOB_A })).toEqual({
      ok: false,
      result: 'stopped: block quantise failed (result: engine has no commit)',
      detail: 'engine has no commit',
    });
  });

  it('fails a result of another shape, block or set of given jobs, naming what is wrong', () => {
    const given = { fused: JOB_A };
    const fault = (result: Record<string, unknown> | null, g: Record<string, string> = given) =>
      ((r) => (r.ok ? 'ok' : r.detail))(readResult('quantise', result, g));
    expect([
      fault(null),
      fault(quantise({ note: 'x' })),
      // A result holds no iteration: the director's job event records it (Answered 80).
      fault(quantise({ iteration: 3 })),
      fault(quantise({ version: 1 })),
      fault(quantise({ chatTemplateSha256: T1.toUpperCase() })),
      fault(quantise({ engine: { id: 'e', commit: '620d22' } })),
      fault(quantise({ block: 'fuse' })),
      fault(quantise(), { fused: JOB_B }),
      fault(quantise(), { fused: JOB_A, base: JOB_B }),
      fault(quantise({ given: { fused: 'not-a-job' } })),
      fault(quantise({ peakGiB: Number.NaN })),
    ]).toEqual([
      'there is none',
      'the result holds note, which it has not',
      'the result holds iteration, which it has not',
      'version is not "1"',
      'chatTemplateSha256 is not a sha256 of 64 lower-case hex characters',
      'engine.commit is not a commit of 7 to 40 lower-case hex characters',
      'the result names the block fuse',
      `the result was given {"fused":"${JOB_A}"}, not {"fused":"${JOB_B}"}`,
      `the result was given {"fused":"${JOB_A}"}, not {"fused":"${JOB_A}","base":"${JOB_B}"}`,
      'given.fused is not a job id',
      'peakGiB is not a finite number',
    ]);
  });

  it('fails a measuring result with no numbers, a set with no sha256, or an import-rows result missing a shape', () => {
    const score = (over: Record<string, unknown>) => ({
      ...common('score'),
      set: { id: 'select', version: 0, sha256: T2, items: 266 },
      numbers: { 'tool-gate.score': 91.78 },
      positions: scorePositions(266),
      ...over,
    });
    const fourShapes: Record<string, unknown> = { ...noShapes };
    delete fourShapes['other'];
    expect([
      readResult('score', score({ numbers: {} }), {}),
      readResult('score', score({ set: { id: 'select', version: 0, items: 266 } }), {}),
      readResult('import-rows', { ...importRows({}), shapes: fourShapes }, {}),
    ]).toEqual([
      {
        ok: false,
        result: 'stopped: block score failed (result: numbers holds fewer than 1 keys)',
        detail: 'numbers holds fewer than 1 keys',
      },
      {
        ok: false,
        result: 'stopped: block score failed (result: set has no sha256)',
        detail: 'set has no sha256',
      },
      {
        ok: false,
        result: 'stopped: block import-rows failed (result: shapes has no other)',
        detail: 'shapes has no other',
      },
    ]);
  });

  it('fails a measuring result whose numbers by position are missing, not whole, not 0 or 1, or not one an item (R7, Answered 69)', () => {
    const set = { id: 'select', version: 0, sha256: T2, items: 3 };
    const score = (positions: unknown) => ({
      ...common('score'),
      set,
      numbers: { 'tool-gate.score': 66.7 },
      ...(positions === undefined ? {} : { positions }),
    });
    const defects = (positions: unknown) => ({
      ...common('defects'),
      set,
      numbers: { 'defects.malformed-pct': 33.3 },
      byTool: {},
      positions,
    });
    const good = { passed: [1, 0, 1], assertion: [1, 2, 1], tokens: [40, 512, 38], ms: [900, 4100, 870] };
    const fault = (r: ReturnType<typeof readResult>) => (r.ok ? 'ok' : r.detail);
    const unpositioned: Record<string, unknown> = defects(null);
    delete unpositioned['positions'];
    expect([
      fault(readResult('score', score(good), {})),
      fault(readResult('defects', defects({ defect: [0, 1, 0] }), {})),
      fault(readResult('score', score(undefined), {})),
      fault(readResult('score', score({ ...good, passed: [1, 2, 1] }), {})),
      fault(readResult('score', score({ ...good, tokens: [40, 51.5, 38] }), {})),
      fault(readResult('score', score({ ...good, ms: [900, 4100] }), {})),
      fault(readResult('score', score({ ...good, assertion: [1, 2, 1, 1] }), {})),
      fault(readResult('score', score({ passed: [1, 0, 1], assertion: [1, 2, 1], tokens: [40, 512, 38] }), {})),
      fault(readResult('score', score({ ...good, passed: '1,0,1' }), {})),
      fault(readResult('defects', defects({ defect: [0, 1] }), {})),
      fault(readResult('defects', defects(good), {})),
      fault(readResult('defects', unpositioned, {})),
      fault(readResult('measure', { ...score(undefined), block: 'measure' }, {})),
    ]).toEqual([
      'ok',
      'ok',
      'the result has no positions',
      'positions.passed.1 is not 0 or 1',
      'positions.tokens.1 is not a whole number',
      "positions.ms holds 2 numbers, not the set's 3",
      "positions.assertion holds 4 numbers, not the set's 3",
      'positions has no ms',
      'positions.passed is not a list',
      "positions.defect holds 2 numbers, not the set's 3",
      'positions holds passed, which it has not',
      'the result has no positions',
      'the result has no positions',
    ]);
  });

  it("reads defects' table by tool as rows of four whole counts, as the block writes it, and refuses any other row (R15)", () => {
    const set = { id: 'select', version: 0, sha256: T2, items: 3 };
    const defects = (byTool: unknown) => ({
      ...common('defects'),
      set,
      numbers: { 'defects.malformed-pct': 33.33 },
      byTool,
      positions: { defect: [1, 0, 0] },
    });
    const fault = (r: ReturnType<typeof readResult>) => (r.ok ? 'ok' : r.detail);
    const row = { base: 2, same: 1, none: 1, other: 0 };
    expect([
      fault(readResult('defects', defects({ lookup_order: row, other: row }), {})),
      fault(readResult('defects', defects({}), {})),
      fault(readResult('defects', defects({ lookup_order: 2 }), {})),
      fault(readResult('defects', defects({ lookup_order: { base: 2, same: 1, none: 1 } }), {})),
      fault(readResult('defects', defects({ lookup_order: { ...row, runaway: 0 } }), {})),
      fault(readResult('defects', defects({ lookup_order: { ...row, same: 0.5 } }), {})),
    ]).toEqual([
      'ok',
      'ok',
      'byTool.lookup_order is not an object',
      'byTool.lookup_order has no other',
      'byTool.lookup_order holds runaway, which it has not',
      'byTool.lookup_order.same is not a whole number',
    ]);
  });

  it("cuts a result fault's quoted detail at 200 characters", () => {
    const long = { ...quantise(), ['x'.repeat(300)]: 1 };
    const r = readResult('quantise', long, { fused: JOB_A });
    const quoted = `result: the result holds ${'x'.repeat(300)}`.slice(0, 200);
    expect(r.ok ? '' : r.result).toBe(`stopped: block quantise failed (${quoted})`);
  });
});

describe('model training blocks: the line a failed block ends a run with (R3, R10, R14)', () => {
  it("gives parity's own failure as stopped: parity, leak's as stopped: leak, and any other block's as failed (A13, A26)", () => {
    expect([
      failureLine('parity', '530 tensors against 531'),
      failureLine('leak', 'row 17 matches an item of select.0'),
      failureLine('fuse', 'identity'),
      failureLine('train', 'y'.repeat(250)),
    ]).toEqual([
      'stopped: parity (530 tensors against 531)',
      'stopped: leak',
      'stopped: block fuse failed (identity)',
      `stopped: block train failed (${'y'.repeat(200)})`,
    ]);
  });
});

describe('model training blocks: a chat template and a tensor count against the profile (R10, R16, A41, A13)', () => {
  const profile = { chatTemplateSha256: T2, tensors: 531 };
  const q = readResult('quantise', quantise(), { fused: JOB_A });
  const quantised = (q.ok ? q.result : null) as Extract<BlockResult, { block: 'quantise' }>;
  const fused: Extract<BlockResult, { block: 'fuse' }> = {
    block: 'fuse',
    version: '1',
    given: {},
    peakGiB: 260,
    tensors: 531,
    chatTemplateSha256: T1,
  };

  it('gives each stage its line when the template is not the profile, and nothing when it is', () => {
    expect([
      templateFault('iteration', quantised, profile),
      templateFault('parity', quantised, profile),
      templateFault('release', fused, profile),
      templateFault('iteration', fused, profile),
      templateFault('release', quantised, { chatTemplateSha256: T1 }),
    ]).toEqual([
      `stopped: block quantise failed (chat template ${T1} against ${T2})`,
      `stopped: parity (chat template ${T1} against ${T2})`,
      'stopped: release check (chat template)',
      `stopped: block fuse failed (chat template ${T1} against ${T2})`,
      null,
    ]);
  });

  it("gives parity's and an iteration's fuse their tensor lines, and nothing at the profile's count", () => {
    const parity = { block: 'parity', version: '1', given: {}, peakGiB: 260, tensors: 530 } as const;
    expect([
      tensorFault(parity, profile),
      tensorFault({ ...fused, tensors: 532 }, profile),
      tensorFault(fused, profile),
    ]).toEqual([
      'stopped: parity (530 tensors against 531)',
      'stopped: block fuse failed (532 tensors against 531)',
      null,
    ]);
  });
});

describe('model training blocks: the rows half of one change (R13, A25)', () => {
  it('accepts a change of the target shape alone, in its direction', () => {
    expect([
      rowsFault(
        'add-rows:answer-after-result',
        importRows({ 'answer-after-result': { added: 40, removed: 0, replaced: 0 } }),
      ),
      rowsFault(
        'remove-rows:answer-at-start',
        importRows({ 'answer-at-start': { added: 0, removed: 12, replaced: 0 } }),
      ),
      rowsFault('replace-rows:call', importRows({ call: { added: 0, removed: 0, replaced: 7 } })),
    ]).toEqual([null, null, null]);
  });

  it('refuses rows of another shape changed, the wrong direction, a second direction, or nothing changed', () => {
    expect([
      rowsFault(
        'remove-rows:answer-at-start',
        importRows({
          'answer-at-start': { added: 0, removed: 12, replaced: 0 },
          call: { added: 3, removed: 0, replaced: 0 },
        }),
      ),
      rowsFault(
        'remove-rows:answer-at-start',
        importRows({ 'answer-at-start': { added: 12, removed: 0, replaced: 0 } }),
      ),
      rowsFault('add-rows:call', importRows({ call: { added: 5, removed: 0, replaced: 2 } })),
      rowsFault('add-rows:other', importRows({})),
    ]).toEqual([
      'import-rows changed rows of the shape call (added), not answer-at-start alone',
      'import-rows added of the shape answer-at-start, not removed alone',
      'import-rows added, replaced of the shape call, not added alone',
      'import-rows changed no row of the shape other, not added alone',
    ]);
  });

  it('throws on a target that is not a data target', () => {
    expect(() => rowsFault('learningRate', importRows({}))).toThrow('rowsFault: learningRate is not a data target');
    expect(() => rowsFault('add-rows:everything', importRows({}))).toThrow(
      'rowsFault: add-rows:everything is not a data target',
    );
  });
});

describe("model training blocks: the blocks' arguments (Answered 50)", () => {
  const BASE = 'ministral-3-8b-instruct-2512-bf16';
  const PROFILES = [BASE, 'qwen3-0.6b-base'];
  const FROZEN = [JOB_A, JOB_B];

  it('declares every block, every required argument, and job arguments of block commands alone', () => {
    expect(Object.keys(BLOCK_ARGUMENTS)).toEqual([...BLOCKS]);
    const commands = new Set(BLOCKS.map(commandOf));
    for (const [block, { arguments: args, required }] of Object.entries(BLOCK_ARGUMENTS)) {
      expect(
        required.filter((name) => !(name in args)),
        block,
      ).toEqual([]);
      const named = Object.values(args).flatMap((a) => (a.type === 'job' || a.type === 'jobs' ? [a.command] : []));
      expect(
        named.filter((c) => !commands.has(c)),
        block,
      ).toEqual([]);
    }
  });

  it("gives leak every frozen set as one jobs argument, named in the result's given set, frozen.1 and frozen.2", () => {
    const args = argumentsOf('leak', { set: JOB_A, frozen: FROZEN, input: '/roots/job/input' }, PROFILES);
    expect(givenOf('leak', args)).toEqual({ set: JOB_A, 'frozen.1': JOB_A, 'frozen.2': JOB_B });
    const result = { ...common('leak', { set: JOB_A, 'frozen.1': JOB_A, 'frozen.2': JOB_B }), matches: 0 };
    expect(readResult('leak', result, givenOf('leak', args))).toEqual({ ok: true, result });
  });

  it('refuses each argument that does not fit, naming the block and the argument', () => {
    const cases: [Parameters<typeof argumentsOf>[0], Record<string, string | number | string[]>, string][] = [
      ['leak', { frozen: FROZEN }, "leak's argument set is required"],
      ['leak', { set: JOB_A, frozen: FROZEN, rows: '/roots/job/train' }, "leak's argument rows is not declared"],
      ['leak', { set: JOB_A, frozen: [] }, "leak's argument frozen must be a list of 1 to 64 job ids"],
      [
        'leak',
        { set: JOB_A, frozen: Array.from({ length: 65 }, (_, i) => i.toString(16).padStart(16, '0')) },
        "leak's argument frozen must be a list of 1 to 64 job ids",
      ],
      ['leak', { set: JOB_A, frozen: [JOB_A, JOB_A] }, "leak's argument frozen names a job twice"],
      [
        'leak',
        { set: JOB_A, frozen: [JOB_A, 'space:measure/select.jsonl'] },
        'leak\'s argument frozen must hold job ids alone, not "space:measure/select.jsonl"',
      ],
      [
        'train',
        { base: 'gemma', set: JOB_A, recipe: '/channel/r.json' },
        "train's argument base must be one of " + PROFILES.join(', '),
      ],
      ['train', { base: BASE, set: JOB_A, recipe: 'r.json' }, 'train\'s argument recipe must be a path, not "r.json"'],
      [
        'adapt-dataset',
        { dataset: '/roots/job/run/datasets/a--b@0123456789ab', measure: 'defects' },
        "adapt-dataset's argument measure must be one of function-calling",
      ],
      [
        'quantise',
        { fused: JOB_A, convert: '/opt/convert' },
        "quantise's argument convert is the daemon's to supply (model-builds R26), never the director's",
      ],
      [
        'quantise',
        { fused: JOB_A, parity: JOB_B },
        "quantise's argument fused or parity must be given, exactly one: an iteration's fused file or parity's empty fuse",
      ],
      [
        'quantise',
        {},
        "quantise's argument fused or parity must be given, exactly one: an iteration's fused file or parity's empty fuse",
      ],
      [
        'validate-evals',
        { spec: '/roots/job/spec.json', set: 'select', version: 0.5, base: BASE, dropped: 'space:eval/dropped.jsonl' },
        "validate-evals's argument version must be a whole number",
      ],
      [
        'validate-evals',
        { spec: '/roots/job/spec.json', set: 0, version: 0, base: BASE, dropped: 'space:eval/dropped.jsonl' },
        "validate-evals's argument set must be a string",
      ],
      // inspect reads exactly one thing: the job folder for the specification, or one thing of it (Answered 81).
      [
        'inspect',
        { spec: '/roots/job', copy: 'space:measure/spec', target: '/roots/job/train' },
        "inspect's argument spec or target must be given, exactly one: the job folder for the specification, or one thing of it",
      ],
      [
        'inspect',
        {},
        "inspect's argument spec or target must be given, exactly one: the job folder for the specification, or one thing of it",
      ],
      [
        'inspect',
        { spec: '/roots/job', copy: 'space:measure/spec', intake: 'space:intake/listing' },
        "inspect's argument intake is not given with spec: the specification is read with no intake",
      ],
      // The specification's copy, for a collect, which copies write paths alone (Answered 83): with spec, and only then.
      [
        'inspect',
        { spec: '/roots/job' },
        "inspect's argument copy is given with spec and with spec alone: the folder a collect gives the director the specification in (Answered 83)",
      ],
      [
        'inspect',
        { target: '/roots/job/train', copy: 'space:measure/spec' },
        "inspect's argument copy is given with spec and with spec alone: the folder a collect gives the director the specification in (Answered 83)",
      ],
    ];
    for (const [block, given, message] of cases)
      expect(() => argumentsOf(block, given, PROFILES), message).toThrow(message);
  });

  it('passes the arguments it accepts unchanged', () => {
    const given = { parity: JOB_B };
    expect(argumentsOf('quantise', given, PROFILES)).toBe(given);
    expect(givenOf('quantise', given)).toEqual({ parity: JOB_B });
    expect(
      givenOf('inspect', argumentsOf('inspect', { spec: '/roots/job', copy: 'space:measure/spec' }, PROFILES)),
    ).toEqual({});
    expect(argumentsOf('inspect', { target: '/roots/job/input', intake: 'space:intake/listing' }, PROFILES)).toEqual({
      target: '/roots/job/input',
      intake: 'space:intake/listing',
    });
  });

  it('reads every read path recursively, since a folder is refused otherwise, and no write path (Answered 82)', () => {
    const paths = Object.entries(BLOCK_ARGUMENTS).flatMap(([block, { arguments: args }]) =>
      Object.entries(args).flatMap(([name, a]) =>
        a.type === 'path' ? [[`${block}.${name}`, a.mode, a.recursive]] : [],
      ),
    );
    expect(paths.filter(([, mode, recursive]) => (mode === 'read') !== recursive)).toEqual([]);
    expect(paths.filter(([, mode]) => mode === 'read')).toHaveLength(21);
    expect(BLOCK_ARGUMENTS.inspect).toEqual({
      arguments: {
        spec: { type: 'path', mode: 'read', recursive: true },
        target: { type: 'path', mode: 'read', recursive: true },
        intake: { type: 'path', mode: 'write', recursive: false },
        copy: { type: 'path', mode: 'write', recursive: false },
      },
      required: [],
    });
  });
});
