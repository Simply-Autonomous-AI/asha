// R15's four numbers, computed with no model from a `score` job's transcripts and the base's for the same set
// (docs/plans/archive/model-training-team.md R15, R37, A15): malformed, looped, at the cap and lost calls, an item counted in
// the first that applies; the table by tool, keyed by the job's own tool names and `other`; items named by position
// alone. The `train` environment's Python (modules/model_training/python/train/scorer/defects.py), run under the
// host's Python 3.14.

import { readdir } from 'node:fs/promises';

import { afterEach, describe, expect, it } from 'vitest';

import { byCodeUnit } from '../../src/shared/order.js';
import { cleanUp, jobCopy, runBlock, type BlockRan } from '../helpers/model-training-block-run.js';
import { calls, line, MINISTRAL, MINISTRAL_STOP, scorer } from '../helpers/model-training-scorer.js';

const TWO = 2;
const FIVE = 5;
const SHA_HEX = 64;

/** The tool names of the job's own files: its specification's tool sets and version 0 of its supplied sets. */
const KNOWN = ['lookup_order', 'track_parcel', 'get_weather', 'search'];

const call = (name: string, args: object = {}): string => calls(1, name, () => args);
const id = (n: number): string => `d-${String(n).padStart(2, '0')}`;

/** Each position's model reply, its finish reason and the base's reply. */
const FIXTURE: readonly (readonly [string, string, string])[] = [
  ['[TOOL_CALLS]lookup_order[ARGS]{"orderId": ', 'stop', call('lookup_order')],
  [calls(200, 'get_weather', (i) => ({ city: `c${String(i)}` })), 'stop', call('get_weather')],
  [calls(30, 'search', (i) => ({ query: `q${String(i)}` })), 'length', call('search')],
  ['Let me think about the weather in every city of', 'length', 'It is sunny.'],
  ['Sure, it is on its way.', 'stop', call('lookup_order')],
  ['I will check.', 'stop', call('track_parcel')],
  ['Refunds take a week.</s>', 'stop', call('refund_order', { orderId: '8841' })],
  [call('lookup_order', { orderId: '8841' }), 'stop', call('lookup_order', { orderId: '8841' })],
  [call('get_weather', { city: 'Paris' }), 'stop', call('get_weather', { city: 'Lyon' })],
  ['Hello.', 'stop', 'Hi there.'],
  ['That is outside what I do.', 'stop', 'I cannot help with that.'],
  [call('search', { query: 'order 8841' }), 'stop', call('lookup_order')],
];
const MODEL = FIXTURE.map(([text, finish], i) => line(id(i + 1), text, finish));
const BASE = FIXTURE.map(([, , text], i) => line(id(i + 1), text));

interface Defects {
  readonly numbers: Readonly<Record<string, number>>;
  readonly byTool: Readonly<Record<string, Readonly<Record<string, number>>>>;
  readonly items: readonly { readonly position: number; readonly defect: string | null }[];
}

const run = (model: readonly object[], base: readonly object[]) =>
  scorer<Defects>('defects', 'compute', [model, base, MINISTRAL, MINISTRAL_STOP, KNOWN]);

describe('model training: defects on 12 transcripts (A15, R15)', () => {
  it('counts 1 malformed, 2 looped, 1 at the cap and 3 lost calls of 12, the other 5 clean', async () => {
    const ran = await run(MODEL, BASE);
    if (!ran.ok) throw new Error(ran.error);
    expect(ran.value.numbers).toEqual({
      'malformed-pct': 8.33,
      'looped-pct': 16.67,
      'at-cap-pct': 8.33,
      'lost-call-pct': 25.0,
    });
    expect(ran.value.items).toEqual(
      [
        'malformed',
        'looped',
        'looped',
        'at-cap',
        'lost-call',
        'lost-call',
        'lost-call',
        null,
        null,
        null,
        null,
        null,
      ].map((defect, i) => ({ position: i + 1, defect })),
    );
  });

  it('counts the one reply that both loops and reaches the cap among the looped alone', async () => {
    const ran = await run(MODEL, BASE);
    if (!ran.ok) throw new Error(ran.error);
    expect(ran.value.items[2]).toEqual({ position: 3, defect: 'looped' });
    expect(FIXTURE[2]?.[1]).toBe('length');
  });

  it("keys the table by tool by the job's own tool names, a tool of a written item alone under other", async () => {
    const ran = await run(MODEL, BASE);
    if (!ran.ok) throw new Error(ran.error);
    expect(ran.value.byTool).toEqual({
      lookup_order: { base: 4, same: 1, none: 2, other: 1 },
      get_weather: { base: 2, same: 2, none: 0, other: 0 },
      search: { base: 1, same: 1, none: 0, other: 0 },
      track_parcel: { base: 1, same: 0, none: 1, other: 0 },
      other: { base: 1, same: 0, none: 1, other: 0 },
    });
    expect(Object.keys(ran.value.byTool)).not.toContain('refund_order');
  });

  // The table reads each reply by its first call: a reply of two calls whose first is the base's own is `same`.
  it("reads a reply of two calls by its first, the base's own tool, as same", async () => {
    const ran = await run(
      [line('d-01', call('lookup_order') + call('track_parcel'))],
      [line('d-01', call('lookup_order'))],
    );
    if (!ran.ok) throw new Error(ran.error);
    expect(ran.value.byTool).toEqual({ lookup_order: { base: 1, same: 1, none: 0, other: 0 } });
  });

  it('names no item but by position', async () => {
    const ran = await run(MODEL, BASE);
    // An item's id: "d-07" matches, "lost-call" does not.
    expect(JSON.stringify(ran)).not.toMatch(/d-\d\d/u);
  });

  it("counts a reply of no call where the base's was malformed as clean, and the cap before a lost call", async () => {
    const ran = await run(
      [line('d-01', 'No.'), line('d-02', 'No.', 'length')],
      [line('d-01', '[TOOL_CALLS]lookup_order[ARGS]{'), line('d-02', call('lookup_order'))],
    );
    if (!ran.ok) throw new Error(ran.error);
    expect(ran.value.items).toEqual([
      { position: 1, defect: null },
      { position: 2, defect: 'at-cap' },
    ]);
  });

  it('refuses transcripts that are not of the same items in the same order, naming the position', async () => {
    expect(await run(MODEL, BASE.slice(1))).toEqual({ ok: false, error: 'ValueError: 12 replies and 11 of the base' });
    const swapped = [BASE[1], BASE[0], ...BASE.slice(2)] as object[];
    expect(await run(MODEL, swapped)).toEqual({
      ok: false,
      error: "ValueError: reply 1 is not of the base's item 1",
    });
  });
});

/** A reply as `score` leaves it for `defects` (R15): its form by the profile, its first call's tool, looped, at the cap. */
interface Reading {
  readonly form: string;
  readonly first: string | null;
  readonly looped: boolean;
  readonly atCap: boolean;
}

const readingsOf = async (given: readonly object[]): Promise<Reading[]> =>
  Promise.all(
    given.map(async (l) => {
      const ran = await scorer<Reading>('defects', 'reading_of', [l, MINISTRAL, MINISTRAL_STOP]);
      if (!ran.ok) throw new Error(ran.error);
      return ran.value;
    }),
  );

describe('model training: a reply read once, by score, for defects (R15, R37)', () => {
  it('reads each form, the first call’s tool, the looped rule and the cap', async () => {
    expect(await readingsOf(MODEL.slice(0, FIVE))).toEqual([
      { form: 'malformed', first: null, looped: false, atCap: false },
      { form: 'calls', first: 'get_weather', looped: true, atCap: false },
      { form: 'calls', first: 'search', looped: true, atCap: true },
      { form: 'no-call', first: null, looped: false, atCap: true },
      { form: 'no-call', first: null, looped: false, atCap: false },
    ]);
  });

  it('tallies the readings to the figures compute gives the transcripts', async () => {
    const tallied = await scorer<Defects>('defects', 'tally', [await readingsOf(MODEL), await readingsOf(BASE), KNOWN]);
    expect(tallied).toEqual(await run(MODEL, BASE));
  });

  it('refuses readings that are not one for each of the base’s, or none', async () => {
    const model = await readingsOf(MODEL);
    expect(await scorer('defects', 'tally', [model, model.slice(1), KNOWN])).toEqual({
      ok: false,
      error: 'ValueError: 12 replies and 11 of the base',
    });
    expect(await scorer('defects', 'tally', [[], [], KNOWN])).toEqual({ ok: false, error: 'ValueError: no replies' });
  });
});

const SCORE_JOB = '1111111111111111';
const BASE_JOB = '2222222222222222';
const SET = { id: 'select', version: 0, sha256: 'b'.repeat(SHA_HEX), items: FIXTURE.length };
const TOOLS_FILE = JSON.stringify({ tools: [...KNOWN].sort(byCodeUnit) });

/** What a test gives the `defects` block: each score job's reading and result, and the model's tool names. */
interface Jobs {
  readonly model: readonly Reading[];
  readonly base: readonly Reading[];
  readonly kind?: string;
  readonly modelSet?: object;
  readonly baseSet?: object;
  readonly modelBlock?: string;
  /** The model's score job's tools.json, or none when null. */
  readonly tools?: string | null;
  /** Files left out of in/, or given in place of the built ones. */
  readonly drop?: readonly string[];
  readonly files?: Readonly<Record<string, string>>;
  readonly links?: Readonly<Record<string, string>>;
  readonly args?: (at: (p: string) => string) => Record<string, unknown>;
}

const scoreJob = (id: string, block: string, set: object, kind: string, replies: readonly Reading[]) =>
  jobCopy(id, {
    'result.json': JSON.stringify({ block, version: '1', given: {}, peakGiB: 0.1, set, numbers: {}, positions: {} }),
    'reading.json': JSON.stringify({ kind, replies }),
  });

async function defectsOf(j: Jobs): Promise<BlockRan> {
  const kind = j.kind ?? 'tool-gate';
  const files: Record<string, string> = {
    ...Object.fromEntries(
      Object.entries(scoreJob(SCORE_JOB, j.modelBlock ?? 'score', j.modelSet ?? SET, kind, j.model)).map(([k, v]) => [
        `score/${k}`,
        v,
      ]),
    ),
    ...Object.fromEntries(
      Object.entries(scoreJob(BASE_JOB, 'score', j.baseSet ?? SET, kind, j.base)).map(([k, v]) => [`base/${k}`, v]),
    ),
    ...(j.tools === null ? {} : { 'score/tools.json': j.tools ?? TOOLS_FILE }),
    ...j.files,
  };
  for (const path of j.drop ?? []) Reflect.deleteProperty(files, path);
  return runBlock('defects', {
    files,
    ...(j.links === undefined ? {} : { links: j.links }),
    args: (at) => j.args?.(at) ?? { score: at('score'), base: at('base') },
  });
}

describe('model training: the defects block, from two score jobs of one set (R15, A15)', () => {
  afterEach(cleanUp);

  it('answers A15’s figures, the table by tool and each position’s defect code, from the readings score left', async () => {
    const ran = await defectsOf({ model: await readingsOf(MODEL), base: await readingsOf(BASE) });
    expect(ran.stderr).toEqual([]);
    expect(ran.result).toEqual({
      block: 'defects',
      version: '1',
      given: { score: SCORE_JOB, base: BASE_JOB },
      set: SET,
      numbers: {
        'defects.malformed-pct': 8.33,
        'defects.looped-pct': 16.67,
        'defects.at-cap-pct': 8.33,
        'defects.lost-call-pct': 25.0,
      },
      byTool: {
        lookup_order: { base: 4, same: 1, none: 2, other: 1 },
        get_weather: { base: 2, same: 2, none: 0, other: 0 },
        search: { base: 1, same: 1, none: 0, other: 0 },
        track_parcel: { base: 1, same: 0, none: 1, other: 0 },
        other: { base: 1, same: 0, none: 1, other: 0 },
      },
      positions: { defect: [1, 2, 2, 3, 4, 4, 4, 0, 0, 0, 0, 0] },
    });
    expect(JSON.stringify(ran.result)).not.toMatch(/d-\d\d/u);
  });

  it('takes a behaviour set’s readings too, and keys the table by the score job’s tool names alone', async () => {
    const ran = await defectsOf({
      kind: 'behaviour',
      model: await readingsOf(MODEL),
      base: await readingsOf(BASE),
      tools: JSON.stringify({ tools: ['search'] }),
    });
    expect(ran.stderr).toEqual([]);
    expect(ran.result).toMatchObject({
      byTool: { search: { base: 1, same: 1, none: 0, other: 0 }, other: { base: 8, same: 3, none: 4, other: 1 } },
    });
  });

  it.each([
    [
      'an argument it does not take',
      (at: (p: string) => string) => ({ score: at('score'), base: at('base'), set: at('score') }),
      'defects: an argument it does not take: set',
    ],
    ['no score', (at: (p: string) => string) => ({ base: at('base') }), 'defects: no score argument'],
    ['no base', (at: (p: string) => string) => ({ score: at('score') }), 'defects: no base argument'],
  ])('refuses %s', async (_name, args, message) => {
    const readings = await readingsOf(MODEL);
    const ran = await defectsOf({ model: readings, base: readings, args });
    expect(ran.code).toBe(1);
    expect(ran.stderr.at(-1)).toBe(message);
  });

  it('refuses a job that is no score job, two score jobs of different sets, and a set defects does not cover', async () => {
    const readings = await readingsOf(MODEL);
    const measure = await defectsOf({ model: readings, base: readings, modelBlock: 'measure' });
    expect([measure.code, measure.stderr]).toEqual([1, ['defects: the score job is no score job']]);
    const other = await defectsOf({ model: readings, base: readings, baseSet: { ...SET, version: 1 } });
    expect([other.code, other.stderr]).toEqual([1, ['defects: the score and base jobs are not of one set']]);
    const sha = await defectsOf({ model: readings, base: readings, baseSet: { ...SET, sha256: 'c'.repeat(SHA_HEX) } });
    expect([sha.code, sha.stderr]).toEqual([1, ['defects: the score and base jobs are not of one set']]);
    const noSet = await defectsOf({ model: readings, base: readings, modelSet: { id: 'select' } });
    expect([noSet.code, noSet.stderr]).toEqual([1, ["defects: the score job's result.json names no set"]]);
    const fc = await defectsOf({ model: readings, base: readings, kind: 'function-calling' });
    expect([fc.code, fc.stderr]).toEqual([1, ['defects: a function-calling set is no set defects covers']]);
  });

  it('refuses a reading of another count than its set’s items, and one that is not a reading, naming the position', async () => {
    const readings = await readingsOf(MODEL);
    const short = await defectsOf({ model: readings.slice(1), base: readings });
    expect([short.code, short.stderr]).toEqual([
      1,
      ["defects: the score job's reading.json holds 11 replies, its set 12"],
    ]);
    const bad = (r: object): Reading[] => readings.map((x, i) => (i === TWO ? (r as Reading) : x));
    const cases: readonly object[] = [
      { form: 'odd', first: null, looped: false, atCap: false },
      { form: 'calls', first: null, looped: false, atCap: false },
      { form: 'no-call', first: 'search', looped: false, atCap: false },
      { form: 'calls', first: '9search', looped: false, atCap: false },
      { form: 'calls', first: 'search', looped: 1, atCap: false },
      { form: 'calls', first: 'search', looped: false, atCap: 'no' },
      { form: 'calls', first: 'search', looped: false },
      { form: 'calls', first: 'search', looped: false, atCap: false, text: 'hi' },
    ];
    const runs = await Promise.all(cases.map((c) => defectsOf({ model: readings, base: bad(c) })));
    expect(runs.map((r) => [r.code, r.stderr])).toEqual(
      cases.map(() => [1, ["defects: reply 3 of the base job's reading.json is not a reading"]]),
    );
  });

  it('refuses a score job with no reading.json, one that is not JSON or not a link’s, and tool names that are none', async () => {
    const readings = await readingsOf(MODEL);
    const none = await defectsOf({ model: readings, base: readings, drop: ['base/reading.json'] });
    expect([none.code, none.stderr]).toEqual([1, ["defects: the base job's output holds no reading.json"]]);
    const text = await defectsOf({ model: readings, base: readings, files: { 'score/reading.json': 'reading' } });
    expect([text.code, text.stderr]).toEqual([1, ["defects: the score job's reading.json could not be read as JSON"]]);
    const shape = await defectsOf({ model: readings, base: readings, files: { 'score/reading.json': '[]' } });
    expect([shape.code, shape.stderr]).toEqual([
      1,
      ["defects: the score job's reading.json is not a kind and replies"],
    ]);
    // A reading with a key beside its kind and replies is not one `score` writes.
    const extra = await defectsOf({
      model: readings,
      base: readings,
      files: { 'score/reading.json': JSON.stringify({ kind: 'tool-gate', replies: readings, set: 'select' }) },
    });
    expect([extra.code, extra.stderr]).toEqual([
      1,
      ["defects: the score job's reading.json is not a kind and replies"],
    ]);
    const link = await defectsOf({
      model: readings,
      base: readings,
      drop: ['score/reading.json'],
      links: { 'score/reading.json': '/etc/hosts' },
    });
    expect([link.code, link.stderr]).toEqual([1, ["defects: the score job's reading.json is not a regular file"]]);
    const noTools = await defectsOf({ model: readings, base: readings, tools: null });
    expect([noTools.code, noTools.stderr]).toEqual([1, ["defects: the score job's output holds no tools.json"]]);
    const badTools = await defectsOf({ model: readings, base: readings, tools: '{"tools": ["b", "a"]}' });
    expect([badTools.code, badTools.stderr]).toEqual([
      1,
      ["defects: the score job's tools.json is not a sorted list of tool names"],
    ]);
  });

  it('writes nothing but result.json and job.json', async () => {
    const readings = await readingsOf(MODEL);
    const ran = await defectsOf({ model: readings, base: readings });
    expect(ran.code).toBe(0);
    expect((await readdir(ran.out)).sort(byCodeUnit)).toEqual(['job.json', 'result.json']);
  });
});
