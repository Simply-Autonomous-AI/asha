// R15's four numbers, computed with no model from a `score` job's transcripts and the base's for the same set
// (docs/plans/model-training-team.md R15, R37, A15): malformed, looped, at the cap and lost calls, an item counted in
// the first that applies; the table by tool, keyed by the job's own tool names and `other`; items named by position
// alone. The `train` environment's Python (modules/model_training/python/train/scorer/defects.py), run under the
// host's Python 3.14.

import { describe, expect, it } from 'vitest';

import { calls, line, MINISTRAL, MINISTRAL_STOP, scorer } from '../helpers/model-training-scorer.js';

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
