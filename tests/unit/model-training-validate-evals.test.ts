// The `validate-evals` block of the model training pack's `train` environment (docs/plans/archive/model-training-team.md R14, R20,
// R30, R31, R36, A34's unit half; its build notes "A written item" and "The blocks"; Answered 50, 54, 68, 70), and the A34
// case of `adapt-dataset`, without a daemon: job.py run by the host's Python 3.14 as a job is run (the helper
// tests/helpers/model-training-block-run.ts), the base's tokenizer a fake `tokenizers` package that counts a text's
// words, the pack's profile and chat entry two files of the test's own. Every answer is compared whole; an item is named
// by its id in the file for the eval side alone, and the result holds counts and no id.

import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  cleanUp,
  FAKE_TOKENIZERS,
  jobCopy,
  lines,
  runBlock,
  type BlockRan,
} from '../helpers/model-training-block-run.js';

afterEach(cleanUp);

const TWO = 2;
const THREE = 3;
const FOUR = 4;
const NAME_MOST = 64;
const FIVE = 5;
const SEVEN = 7;
const TEN = 10;
const ELEVEN_ITEM = 11;
/** A34's draft: 200 items wanted of a target, 150 at least, a mix of 60, 20 and 20. */
const ITEMS = 200;
const MIN_ITEMS = 150;
const MIX_CALL = 60;
const MIX_NO_CALL = 20;
const MIX_ANSWER = 20;
const CALLS = 110;
const NO_CALLS = 40;
const ANSWERS = 40;
const SHORT_CALLS = 89;
const SHORT_NO_CALLS = 30;
const SHORT_ANSWERS = 30;
const BROKEN = 51;
/** The call count of a draft of 200 whose rest is split evenly: 70, 66, 65, 55 and 54 points. */
const CALLS_70 = 140;
const CALLS_66 = 132;
const CALLS_65 = 130;
const CALLS_55 = 110;
const CALLS_54 = 108;
const POINTS_70 = 70;
const POINTS_66 = 66;
const POINTS_54 = 54;
const REST_AT_65 = 35;
const REST_AT_55 = 45;
const LEAN = 20;
const HIGH = 50;
const STEADY = 120;
const BAD_WORDS = 4000;
const SERVED_MOST = 2000;
const WINDOW = 8192;
const TOKEN_CAP = 4096;
const TOKEN_MARGIN = 256;
/** The tokens of the smallest item below besides its user words: `sys`, and `t d {}`. */
const FIXED_TOKENS = 4;
const WORDS_AT_WINDOW = WINDOW - TOKEN_CAP - TOKEN_MARGIN - FIXED_TOKENS;
/** The tokens of the heavy request below, 49 at 10 words a part, and the window that holds it with the cap and margin. */
const HEAVY_TOKENS = 49;
const HEAVY_WINDOW = TOKEN_CAP + TOKEN_MARGIN + HEAVY_TOKENS;
const TURN_TOKENS = 32;
const TURN_WINDOW = TOKEN_CAP + TOKEN_MARGIN + TURN_TOKENS;
const LINE_BYTES = 262_144;
const MESSAGES_MOST = 64;
const TOOLS_MOST = 16;
const ID_TOO_LONG = 65;
const V0 = 100;
const CHANGED_OK = 15;
const CHANGED_OVER = 21;
const GAP_CALLS = 18;
const GAP_OTHERS = 6;
const GAP_MIN = 30;
const BASE = 'ministral-3-8b-instruct-2512-bf16';
const SERVED_AS = 'ministral-3-8b-instruct-2512-q8_0';
const FROZEN_FIRST = '0100000000000000';
const REVISED_JOB = '3333333333333333';
const TRAIN_JOB = '4444444444444444';
const ADAPTED_JOB = '5555555555555555';
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

type Item = Record<string, unknown>;
const range = (n: number, from = 1): number[] => Array.from({ length: n }, (_, i) => i + from);
const words = (n: number, word = 'word'): string =>
  range(n)
    .map(() => word)
    .join(' ');
const under = (dir: string, files: Readonly<Record<string, string>>): Record<string, string> =>
  Object.fromEntries(Object.entries(files).map(([k, v]) => [`${dir}/${k}`, v]));
const omit = (o: Item, key: string): Item => Object.fromEntries(Object.entries(o).filter(([k]) => k !== key));

const pack = (window: number): Record<string, string> => ({
  [`bases/${BASE}.json`]: JSON.stringify({ id: BASE, servedAs: SERVED_AS }),
  [`catalogue/${SERVED_AS}.json`]: JSON.stringify({ kind: 'chat', id: SERVED_AS, serve: { contextSize: window } }),
});

const TOOL = {
  name: 'lookup_order',
  description: 'Find an order.',
  parameters: { type: 'object', properties: { orderId: { type: 'string' }, note: { type: 'string' } } },
};
const SYSTEM = 'You are the checkout assistant.';
const SOURCE = { by: 'eval-writer', target: 'checkout', revises: null };
const pad = (n: number): string => String(n).padStart(THREE + 1, '0');
/** A user message no other number's shares enough words with (R14's jaccard needs 8 shared, and 85%). */
const nonce = (n: number): string =>
  `Customer c${String(n)} asks about parcel p${String(n)} for order o${String(n)}, status please`;
/** A number no sound item of a test uses, for the item that breaks a rule. */
const ODD = 5000;

const item = (id: string, user: string, expect: Item, more: Item = {}): Item => ({
  id,
  system: SYSTEM,
  tools: [TOOL],
  messages: [{ role: 'user', content: user }],
  expect,
  source: SOURCE,
  ...more,
});
const callItem = (n: number): Item =>
  item(`checkout-${pad(n)}`, nonce(n), {
    type: 'call',
    tool: 'lookup_order',
    arguments: { equals: { orderId: String(n) } },
  });
const oneOfItem = (n: number): Item =>
  item(`checkout-${pad(n)}`, nonce(n), { type: 'one-of', tools: ['lookup_order'] });
const noCallItem = (n: number): Item => item(`checkout-${pad(n)}`, nonce(n), { type: 'no-call' });
const answerItem = (n: number): Item =>
  item(
    `checkout-${pad(n)}`,
    nonce(n),
    { type: 'answer' },
    {
      messages: [
        { role: 'user', content: nonce(n) },
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: `c${String(n)}`, name: 'lookup_order', arguments: { orderId: String(n) } }],
        },
        {
          role: 'tool',
          toolCallId: `c${String(n)}`,
          content: `{"status": "shipped", "carrier": "carrier${String(n)}x"}`,
        },
      ],
    },
  );
/** `calls` call items (every tenth a one-of), then `noCalls` no-call and `answers` answer items, numbered on. */
const sound = (calls: number, noCalls: number, answers: number): Item[] => [
  ...range(calls).map((n) => (n % TEN === 0 ? oneOfItem(n) : callItem(n))),
  ...range(noCalls, calls + 1).map(noCallItem),
  ...range(answers, calls + noCalls + 1).map(answerItem),
];
/** A draft of 200 with `calls` calls and the rest split evenly between no-call and answer. */
const mixed = (calls: number): string => {
  const rest = (ITEMS - calls) / TWO;
  return lines([
    ...range(calls).map(callItem),
    ...range(rest, calls + 1).map(noCallItem),
    ...range(rest, calls + rest + 1).map(answerItem),
  ]);
};

const WRITE = {
  id: 'checkout',
  systemPrompt: 'evals/system.md',
  toolSet: 'evals/tools.json',
  workflow: 'evals/workflow.md',
  items: ITEMS,
  minItems: MIN_ITEMS,
  mix: { call: MIX_CALL, 'no-call': MIX_NO_CALL, answer: MIX_ANSWER },
};
const WRITES = { supplied: [], update: [], write: [WRITE] };
/** A written set that wants one item of calls alone, to test what is not about the count or the mix. */
const LOOSE = {
  supplied: [],
  update: [],
  write: [{ ...WRITE, minItems: 1, mix: { call: V0, 'no-call': 0, answer: 0 } }],
};
const SUPPORT = { supplied: [{ id: 'support', kind: 'behaviour', folder: 'heldout/support' }], update: [], write: [] };
const GATE = { supplied: [{ id: 'select', kind: 'tool-gate', folder: 'heldout/select' }], update: [], write: [] };
const LOOP = { supplied: [{ id: 'positions', kind: 'loop-gate', folder: 'heldout/positions' }], update: [], write: [] };
const NONE = { supplied: [], update: [], write: [] };

interface Given {
  readonly evals: Record<string, unknown>;
  readonly set: string;
  readonly version?: number;
  readonly draft?: string;
  readonly adapted?: string;
  readonly refusals?: string;
  readonly frozen?: readonly Record<string, string>[];
  readonly revises?: Record<string, string>;
  /** The revised job's tools.json: this text, the default when absent, or none when null. */
  readonly revisedTools?: string | null;
  readonly train?: string;
  readonly window?: number;
  /** Files of the pack's own folder in place of the profile and the chat entry the window comes from. */
  readonly pack?: Record<string, string>;
  readonly files?: Record<string, string>;
  /** Arguments added to the built ones, or taken away when undefined. */
  readonly args?: (at: (p: string) => string) => Record<string, unknown>;
  readonly measure?: boolean;
  /** No base folder, no fake tokenizers and no pack: a block that needs none must not look for them. */
  readonly bare?: boolean;
}

interface Validated extends BlockRan {
  /** The file for the eval side, null when the block wrote none. */
  readonly dropped: string | null;
}

/** The target's tool set every written set of these tests names, `evals/tools.json`, unless a test gives its own. */
const TARGET_TOOLS = { 'evals/tools.json': JSON.stringify([TOOL]) };
/** The tool names a revised job left, version 0's: its own tools.json, or the default, or none. */
const REVISED_TOOLS = JSON.stringify({ tools: ['lookup_order'] });
const revisedFiles = (g: Given): Record<string, string> =>
  g.revisedTools === null ? (g.revises ?? {}) : { 'tools.json': g.revisedTools ?? REVISED_TOOLS, ...g.revises };

const frozenId = (i: number): string => `${String(i + 1).padStart(TWO, '0')}00000000000000`;

/** `validate-evals` of the given set, its jobs' outputs and files laid as the daemon lays a job's `in/`. */
async function validate(g: Given): Promise<Validated> {
  const frozen = g.frozen ?? [];
  const files: Record<string, string> = {
    'spec.json': JSON.stringify({ base: BASE, evals: g.evals }),
    ...(g.draft === undefined ? {} : { 'draft.jsonl': g.draft }),
    ...(g.adapted === undefined ? {} : under('adapted', jobCopy(ADAPTED_JOB, { 'items.jsonl': g.adapted }))),
    ...(g.refusals === undefined ? {} : { 'refusals.txt': g.refusals }),
    ...(g.revises === undefined ? {} : under('revises', jobCopy(REVISED_JOB, revisedFiles(g)))),
    ...(g.train === undefined ? {} : under('train', jobCopy(TRAIN_JOB, { 'rows.jsonl': g.train }))),
    ...Object.fromEntries(
      frozen.flatMap((f, i) => Object.entries(under(`frozen${String(i + 1)}`, jobCopy(frozenId(i), f)))),
    ),
    ...TARGET_TOOLS,
    ...g.files,
  };
  const ran = await runBlock('validate-evals', {
    files,
    args: (at, out) => {
      const built: Record<string, unknown> = {
        spec: at('spec.json'),
        set: g.set,
        version: g.version ?? 0,
        base: BASE,
        dropped: out('dropped'),
        ...(g.draft === undefined ? {} : { draft: at('draft.jsonl') }),
        ...(g.adapted === undefined ? {} : { adapted: at('adapted') }),
        ...(g.refusals === undefined ? {} : { refusals: at('refusals.txt') }),
        ...(frozen.length === 0 ? {} : { frozen: frozen.map((_, i) => at(`frozen${String(i + 1)}`)) }),
        ...(g.revises === undefined ? {} : { revises: at('revises') }),
        ...(g.train === undefined ? {} : { train: at('train') }),
        ...(g.measure === true ? { measure: out('measure') } : {}),
        ...g.args?.(at),
      };
      return Object.fromEntries(Object.entries(built).filter(([, v]) => v !== undefined));
    },
    ...(g.bare === true
      ? {}
      : {
          models: { [BASE]: { 'tokenizer.json': '{}' } },
          fake: FAKE_TOKENIZERS,
          pack: g.pack ?? pack(g.window ?? WINDOW),
        }),
  });
  return { ...ran, dropped: await ran.read('dropped/dropped.txt') };
}

/** A frozen set's files: its set.jsonl and the result.json that names it. */
const frozenSet = (id: string, version: number, kind: string, items: readonly Item[]): Record<string, string> => ({
  'set.jsonl': lines(items),
  'result.json': JSON.stringify({ block: 'validate-evals', set: { id, version, kind, items: items.length } }),
});

/** A Pico training row whose one user message is `user`. */
const trainRow = (id: string, user: string): Item => ({
  id,
  systemPrompt: SYSTEM,
  messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
  tools: [],
  target: { content: [{ type: 'text', text: 'Done.' }], stopReason: 'end_turn' },
});

const setLines = async (ran: BlockRan): Promise<Item[]> =>
  ((await ran.read('set.jsonl')) ?? '')
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as Item);

const failed = (ran: BlockRan): readonly [number, readonly string[]] => [ran.code, ran.stderr];
const answered = (
  id: string,
  version: number,
  kind: string,
  items: number,
  dropped: Item,
  assertions: Item,
  given: Item = {},
): Item => ({
  block: 'validate-evals',
  version: '1',
  given,
  set: { id, version, kind, items },
  dropped,
  assertions,
});
const NO_ASSERTIONS = { call: 0, 'no-call': 0, answer: 0 };

describe('validate-evals: a written set, A34 (R31)', () => {
  const good = sound(CALLS, NO_CALLS, ANSWERS);
  const tools17 = range(TOOLS_MOST + 1).map((n) => ({ ...TOOL, name: `tool_${String(n)}` }));
  /** One item for each rule A34 names, each built from the nonce it is handed (a sound item's numbers are below 1,000). */
  const breakers: readonly ((text: string) => Item)[] = [
    (text) => omit(item('bad-schema', text, { type: 'no-call' }), 'expect'),
    (text) => item('bad-expect-tool', text, { type: 'call', tool: 'cancel_order' }),
    (text) =>
      item('bad-expect-argument', text, {
        type: 'call',
        tool: 'lookup_order',
        arguments: { equals: { couponCode: 'x' } },
      }),
    // A used id: the first holder of it is kept, the second dropped.
    (text) => item('checkout-0100', text, { type: 'no-call' }),
    // Equal to the first sound item's user message once lower-cased and with white space collapsed.
    () => item('bad-duplicate', `  ${nonce(1).toUpperCase().split(' ').join('   ')}`, { type: 'no-call' }),
    // 10 tokens that hold all 9 of an item of a frozen set: 9 of 10 shared, by the jaccard rule.
    () => item('bad-frozen', 'w1 w2 w3 w4 w5 w6 w7 w8 w9 w10', { type: 'no-call' }),
    () => item('bad-leak', 'Leaked question number zero about parcel', { type: 'no-call' }),
    (text) => item('bad-tool-count', text, { type: 'no-call' }, { tools: tools17 }),
    (text) => item('bad-tool-name', text, { type: 'no-call' }, { tools: [{ ...TOOL, name: 'get-order' }] }),
    () => item('bad-window', words(BAD_WORDS), { type: 'no-call' }),
  ];
  const bad = breakers.map((make, i) => make(nonce(ODD + i)));
  const frozen = [
    frozenSet('support', 0, 'behaviour', [item('support-0001', 'w1 w2 w3 w4 w5 w6 w7 w8 w9', { type: 'no-call' })]),
  ];
  const train = lines([trainRow('r1', 'Leaked question number zero about parcel')]);

  it('drops the ten items that each break a rule, names each id and rule for the eval side, counts by rule and freezes the rest', async () => {
    const draft = lines([...good, ...bad]);
    const ran = await validate({ evals: WRITES, set: 'checkout', version: 1, draft, frozen, train });
    expect(ran.stderr).toEqual([]);
    expect(ran.result).toEqual(
      answered(
        'checkout',
        1,
        'behaviour',
        good.length,
        {
          schema: 1,
          'expect-tool': 1,
          'expect-argument': 1,
          'duplicate-id': 1,
          duplicate: 1,
          'frozen-duplicate': 1,
          leak: 1,
          'tool-count': 1,
          'tool-name': 1,
          window: 1,
        },
        { call: CALLS, 'no-call': NO_CALLS, answer: ANSWERS },
        { 'frozen.1': FROZEN_FIRST, train: TRAIN_JOB },
      ),
    );
    expect(ran.dropped).toBe(
      [
        'bad-schema schema',
        'bad-expect-tool expect-tool',
        'bad-expect-argument expect-argument',
        'checkout-0100 duplicate-id',
        'bad-duplicate duplicate',
        'bad-frozen frozen-duplicate',
        'bad-leak leak',
        'bad-tool-count tool-count',
        'bad-tool-name tool-name',
        'bad-window window',
        '',
      ].join('\n'),
    );
    expect(await ran.read('set.jsonl')).toBe(lines(good));
    expect(JSON.stringify(ran.result)).not.toContain('bad-');
  });

  it('writes the frozen set and the copy for the measures alike when it is given a path for one', async () => {
    const draft = lines(good);
    const ran = await validate({ evals: WRITES, set: 'checkout', version: 1, draft, measure: true });
    expect(ran.stderr).toEqual([]);
    // Each write path is a folder, its file inside: the daemon's collect refuses one left as a file (resource-scheduler R29).
    const kinds = await Promise.all(
      ['measure', 'dropped'].map(async (w) => (await stat(join(ran.out, w))).isDirectory()),
    );
    expect(kinds).toEqual([true, true]);
    expect(await ran.read('measure/set.jsonl')).toBe(draft);
    expect(await ran.read('set.jsonl')).toBe(draft);
    expect(ran.dropped).toBe('');
  });

  it('fails when fewer items remain than minItems, naming the set and both figures, and holds one at the figure', async () => {
    const few = sound(SHORT_CALLS, SHORT_NO_CALLS, SHORT_ANSWERS);
    const broken = range(BROKEN).map((n) => item(`bad-${pad(n)}`, nonce(ODD + n), { type: 'maybe' }));
    const ran = await validate({ evals: WRITES, set: 'checkout', version: 1, draft: lines([...few, ...broken]) });
    expect(failed(ran)).toEqual([1, ['validate-evals: checkout has 149 items of the 150 it needs']]);
    const exactly = await validate({
      evals: WRITES,
      set: 'checkout',
      version: 1,
      draft: lines([...few, ...broken, callItem(ODD)]),
    });
    expect(exactly.result).toMatchObject({ set: { items: MIN_ITEMS } });
  });

  it('fails a mix more than 5 points from the specification’s, naming the assertion, and holds one 5 points off', async () => {
    const mix = async (calls: number): Promise<Validated> =>
      validate({ evals: WRITES, set: 'checkout', version: 1, draft: mixed(calls) });
    const off = (assertion: string, points: number, wanted: number): readonly [number, readonly string[]] => [
      1,
      [
        `validate-evals: the mix of checkout has ${assertion} at ${String(points)} points of 200 items, more than 5 from the ${String(wanted)} the specification gives`,
      ],
    ];
    expect(failed(await mix(CALLS_70))).toEqual(off('call', POINTS_70, MIX_CALL));
    expect(failed(await mix(CALLS_66))).toEqual(off('call', POINTS_66, MIX_CALL));
    expect(failed(await mix(CALLS_54))).toEqual(off('call', POINTS_54, MIX_CALL));
    expect((await mix(CALLS_65)).result).toMatchObject({
      assertions: { call: CALLS_65, 'no-call': REST_AT_65, answer: REST_AT_65 },
    });
    expect((await mix(CALLS_55)).result).toMatchObject({
      assertions: { call: CALLS_55, 'no-call': REST_AT_55, answer: REST_AT_55 },
    });
  });

  it('names the assertion whose share is off when it is the no-call or the answer one, and refuses a mix it cannot read', async () => {
    const counts = (calls: number, noCalls: number, answers: number): string =>
      lines([
        ...range(calls).map(callItem),
        ...range(noCalls, calls + 1).map(noCallItem),
        ...range(answers, calls + noCalls + 1).map(answerItem),
      ]);
    const lean = await validate({ evals: WRITES, set: 'checkout', version: 1, draft: counts(CALLS_65, LEAN, HIGH) });
    expect(lean.stderr).toEqual([
      'validate-evals: the mix of checkout has no-call at 10 points of 200 items, more than 5 from the 20 the specification gives',
    ]);
    const high = await validate({
      evals: WRITES,
      set: 'checkout',
      version: 1,
      draft: counts(STEADY, SHORT_NO_CALLS - TWO, HIGH + TWO),
    });
    expect(high.stderr).toEqual([
      'validate-evals: the mix of checkout has answer at 26 points of 200 items, more than 5 from the 20 the specification gives',
    ]);
    const mixOf = (mix: unknown): Record<string, unknown> => ({ ...NONE, write: [{ ...WRITE, mix }] });
    const odd = await validate({ evals: mixOf({ call: 'most' }), set: 'checkout', version: 1, draft: lines(good) });
    expect(odd.stderr).toEqual(['validate-evals: the mix of checkout is not whole points by assertion']);
    const named = await validate({
      evals: mixOf({ call: V0, other: 0 }),
      set: 'checkout',
      version: 1,
      draft: lines(good),
    });
    expect(named.stderr).toEqual(['validate-evals: the mix of checkout names other, which is no assertion']);
  });
});

describe('validate-evals: an update (R31)', () => {
  const v0 = range(V0).map(callItem);
  const revises = frozenSet('support', 0, 'behaviour', v0);
  const evals = {
    supplied: [{ id: 'support', kind: 'behaviour', folder: 'heldout/support' }],
    update: [{ set: 'support', instruction: 'evals/update.md', maxChangedPct: MIX_NO_CALL }],
    write: [],
  };
  /** Item `n` rewritten: the same text, another expected argument. */
  const changed = (n: number): Item =>
    item(`checkout-${pad(n)}`, nonce(n), {
      type: 'call',
      tool: 'lookup_order',
      arguments: { equals: { orderId: `${String(n)}x` } },
    });
  /** Version 0 with its first `remove` items gone, the next `change` rewritten, and `add` new items after. */
  const draftOf = (change: number, add: number, remove: number): string =>
    lines([
      ...v0.slice(remove).map((it, i) => (i < change ? changed(i + 1 + remove) : it)),
      ...range(add, ODD).map(callItem),
    ]);
  const update = (draft: string, more: Partial<Given> = {}): Promise<Validated> =>
    validate({ evals, set: 'support', version: 1, draft, revises, ...more });
  const figures = (changes: number, adds: number, removes: number): string =>
    `validate-evals: the update of support changes ${String(changes)}, adds ${String(adds)} and removes ${String(removes)} items of version 0's 100, more than its maxChangedPct of 20`;

  it('freezes a draft of 100 items that changes 15, none dropped as a duplicate of version 0, whether or not it is given', async () => {
    const draft = lines(v0.map((it, i) => (i < CHANGED_OK ? changed(i + 1) : it)));
    const ran = await update(draft);
    const given = await update(draft, { frozen: [revises] });
    expect([ran.stderr, given.stderr]).toEqual([[], []]);
    const held = { revises: REVISED_JOB };
    expect(ran.result).toEqual(answered('support', 1, 'behaviour', V0, {}, { ...NO_ASSERTIONS, call: V0 }, held));
    expect(given.result).toEqual(
      answered(
        'support',
        1,
        'behaviour',
        V0,
        {},
        { ...NO_ASSERTIONS, call: V0 },
        { ...held, 'frozen.1': FROZEN_FIRST },
      ),
    );
    expect(await ran.read('set.jsonl')).toBe(draft);
  });

  it('fails an update that changes 21 of 100 items at a maxChangedPct of 20, naming the figures', async () => {
    expect(failed(await update(draftOf(CHANGED_OVER, 0, 0)))).toEqual([1, [figures(CHANGED_OVER, 0, 0)]]);
  });

  it('counts the items added and removed with those changed, and allows exactly the share', async () => {
    expect(failed(await update(draftOf(SEVEN, SEVEN, SEVEN)))).toEqual([1, [figures(SEVEN, SEVEN, SEVEN)]]);
    const edge = await update(draftOf(SEVEN, SEVEN, SEVEN - 1));
    expect(edge.stderr).toEqual([]);
    expect(edge.result).toMatchObject({ set: { items: V0 + 1 } });
    expect((await update(draftOf(0, 0, 0))).result).toMatchObject({ set: { items: V0 }, dropped: {} });
  });

  it('is told by the lines byte for byte: an item that differs only in white space inside its line is changed', async () => {
    const spaced = v0.map((it, i) =>
      i < CHANGED_OVER ? JSON.stringify(it, null, 1).replaceAll('\n', ' ') : JSON.stringify(it),
    );
    const ran = await update(`${spaced.join('\n')}\n`);
    expect(failed(ran)).toEqual([1, [figures(CHANGED_OVER, 0, 0)]]);
  });

  it('counts a removal for an item the rules drop, and refuses a set that is no update or revises another kind', async () => {
    const draft = lines(v0.map((it, i) => (i === 0 ? changed(1) : it)));
    const ran = await update(draft, { refusals: 'checkout-0001 ambiguous\n' });
    expect(ran.result).toMatchObject({ set: { items: V0 - 1 }, dropped: { 'refused-ambiguous': 1 } });
    const other = await update(draft, { revises: frozenSet('support', 0, 'tool-gate', []) });
    expect(failed(other)).toEqual([
      1,
      ['validate-evals: the update of support revises a set that is not of the kind behaviour'],
    ]);
    const none = await validate({ evals: SUPPORT, set: 'support', version: 1, draft, revises });
    expect(failed(none)).toEqual([1, ['validate-evals: support is no update of the specification']]);
    const unsupplied = await validate({
      evals: { ...NONE, update: evals.update },
      set: 'support',
      version: 1,
      draft,
      revises,
    });
    expect(failed(unsupplied)).toEqual([
      1,
      ['validate-evals: the update of support revises a set the specification does not supply'],
    ]);
    const bare = await update(draft, { evals: { ...evals, update: [{ set: 'support', instruction: 'x' }] } });
    expect(failed(bare)).toEqual([1, ['validate-evals: the update of support has no whole maxChangedPct']]);
  });
});

describe('validate-evals: the reviewer’s refusals (R31)', () => {
  const five = range(FIVE).map(callItem);
  const reasons = ['wrong-expectation', 'ambiguous', 'not-the-workflow', 'duplicate', 'unanswerable'];
  const refuse = (text: string, draft = lines(five)): Promise<Validated> =>
    validate({ evals: LOOSE, set: 'checkout', version: 1, draft, refusals: text });

  it('drops each item still refused, by the rule refused-<reason>, before any other rule', async () => {
    const refused = reasons.map((r, i) => `${String(callItem(i + 1)['id'])} ${r}`);
    const refusals = `${refused.join('\n')}\n`;
    const ran = await refuse(refusals, lines([...five, omit(callItem(ODD), 'expect'), callItem(ODD + 1)]));
    expect(ran.stderr).toEqual([]);
    expect(ran.result).toEqual(
      answered(
        'checkout',
        1,
        'behaviour',
        1,
        Object.fromEntries<number>([...reasons.map((r): [string, number] => [`refused-${r}`, 1]), ['schema', 1]]),
        { ...NO_ASSERTIONS, call: 1 },
      ),
    );
    const dropped = reasons.map((r, i) => `checkout-000${String(i + 1)} refused-${r}`);
    expect(ran.dropped).toBe(`${dropped.join('\n')}\ncheckout-${pad(ODD)} schema\n`);
    const first = await refuse(`checkout-${pad(ODD)} ambiguous\n`, lines([omit(callItem(ODD), 'expect'), callItem(1)]));
    expect(first.dropped).toBe(`checkout-${pad(ODD)} refused-ambiguous\n`);
  });

  it('takes an empty file, and drops every item that holds an id the file names', async () => {
    const none = await refuse('');
    expect(none.result).toMatchObject({ set: { items: FIVE }, dropped: {} });
    const twice = await refuse('checkout-0001 ambiguous\n', lines([callItem(1), callItem(1), callItem(TWO)]));
    expect(twice.result).toMatchObject({ set: { items: 1 }, dropped: { 'refused-ambiguous': TWO } });
  });

  it.each([
    ['a line that is no id and reason', 'checkout-0001\n', 'refusals line 1 is not an id and one of'],
    ['a reason it does not know', 'checkout-0001 unsound\n', 'refusals line 1 is not an id and one of'],
    ['an id the draft does not hold', 'checkout-9999 ambiguous\n', 'refusals line 1 names no item of the draft'],
    [
      'an id twice',
      'checkout-0001 ambiguous\ncheckout-0002 ambiguous\ncheckout-0001 duplicate\n',
      'refusals line 3 repeats an id',
    ],
  ])('fails on %s, naming the line', async (_name, text, start) => {
    const ran = await refuse(text);
    expect(ran.code).toBe(1);
    expect(ran.stderr).toHaveLength(1);
    expect(ran.stderr[0]?.startsWith(`validate-evals: ${start}`)).toBe(true);
  });
});

describe('validate-evals: what makes an item of a written set (R30)', () => {
  const base = item('bad-id', nonce(ODD), { type: 'no-call' });
  const user = (n: number): Item => ({ role: 'user', content: `message ${String(n)}` });
  const asked = (more: Item): Item => ({ ...base, ...more });
  /** One message of each role, a call and its result, for items that end on a result. */
  const exchange: Item[] = [
    { role: 'user', content: nonce(ODD) },
    { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'lookup_order', arguments: {} }] },
    { role: 'tool', toolCallId: 'c1', content: 'shipped' },
  ];
  const faults: readonly (readonly [string, Item])[] = [
    ['an item with no expect', omit(base, 'expect')],
    ['an item with no id', omit(base, 'id')],
    ['an item with no system', omit(base, 'system')],
    ['an item with no tools', omit(base, 'tools')],
    ['an item with no messages', omit(base, 'messages')],
    ['an item with a key it has no use for', asked({ extra: 'x' })],
    ['an id with a capital', asked({ id: 'Bad-id' })],
    ['an id that starts with a hyphen', asked({ id: '-bad' })],
    ['an id of 65 characters', asked({ id: 'a'.repeat(ID_TOO_LONG) })],
    ['an id that is not text', asked({ id: true })],
    ['a system that is not text', asked({ system: true })],
    ['tools that are not a list', asked({ tools: 'lookup_order' })],
    ['a tool with no parameters', asked({ tools: [{ name: 't', description: 'd' }] })],
    ['a tool with a key of its own', asked({ tools: [{ ...TOOL, extra: true }] })],
    ['a tool that is not an object', asked({ tools: ['lookup_order'] })],
    ['a tool set with a key of its own', asked({ tools: { toolSet: 'checkout', extra: true } })],
    ['no messages', asked({ messages: [] })],
    ['65 messages', asked({ messages: range(MESSAGES_MOST + 1).map(user) })],
    ['a message that is not an object', asked({ messages: ['hello'] })],
    ['a message of another role', asked({ messages: [{ role: 'system', content: 'x' }] })],
    ['a message whose content is not text', asked({ messages: [{ role: 'user', content: [] }] })],
    ['a user message with a key of its own', asked({ messages: [{ role: 'user', content: 'x', name: 'y' }] })],
    ['an assistant message with no content', asked({ messages: [{ role: 'assistant' }, user(1)] })],
    [
      'an assistant message with a key of its own',
      asked({ messages: [{ role: 'assistant', content: '', x: 1 }, user(1)] }),
    ],
    ['calls that are not a list', asked({ messages: [{ role: 'assistant', content: '', toolCalls: 'c' }, user(1)] })],
    [
      'a call with no arguments',
      asked({ messages: [{ role: 'assistant', content: '', toolCalls: [{ id: 'c', name: 'n' }] }, user(1)] }),
    ],
    [
      'a call whose arguments are not an object',
      asked({
        messages: [{ role: 'assistant', content: '', toolCalls: [{ id: 'c', name: 'n', arguments: [] }] }, user(1)],
      }),
    ],
    [
      'a call that is not an object',
      asked({ messages: [{ role: 'assistant', content: '', toolCalls: ['n'] }, user(1)] }),
    ],
    ['a tool result with no call id', asked({ messages: [user(1), { role: 'tool', content: 'x' }, user(TWO)] })],
    [
      'a tool result with a key of its own',
      asked({ messages: [{ role: 'tool', toolCallId: 'c', content: 'x', y: 1 }, user(1)] }),
    ],
    ['a conversation that ends on the assistant', asked({ messages: [user(1), { role: 'assistant', content: 'hi' }] })],
    ['a no-call that ends on a tool result', asked({ messages: exchange })],
    [
      'a call that ends on a tool result',
      asked({ messages: exchange, expect: { type: 'call', tool: 'lookup_order' } }),
    ],
    ['an answer that ends on a user message', asked({ expect: { type: 'answer' } })],
    ['an expect that is not an object', asked({ expect: 'no-call' })],
    ['an expect of another type', asked({ expect: { type: 'maybe' } })],
    ['a call that names no tool', asked({ expect: { type: 'call' } })],
    ['a call whose tool is not text', asked({ expect: { type: 'call', tool: true } })],
    ['a call with a key of its own', asked({ expect: { type: 'call', tool: 'lookup_order', extra: true } })],
    [
      'a call whose arguments are not an object',
      asked({ expect: { type: 'call', tool: 'lookup_order', arguments: [] } }),
    ],
    [
      'a call whose arguments have a key of their own',
      asked({ expect: { type: 'call', tool: 'lookup_order', arguments: { exactly: {} } } }),
    ],
    [
      'a call whose equals is not an object',
      asked({ expect: { type: 'call', tool: 'lookup_order', arguments: { equals: 'x' } } }),
    ],
    [
      'a call whose contains is not an object',
      asked({ expect: { type: 'call', tool: 'lookup_order', arguments: { contains: 'x' } } }),
    ],
    [
      'a call whose contains holds no text',
      asked({ expect: { type: 'call', tool: 'lookup_order', arguments: { contains: { note: true } } } }),
    ],
    ['a one-of with no tools', asked({ expect: { type: 'one-of', tools: [] } })],
    ['a one-of whose tools are not text', asked({ expect: { type: 'one-of', tools: [true] } })],
    ['a one-of with a key of its own', asked({ expect: { type: 'one-of', tools: ['lookup_order'], extra: true } })],
    ['a no-call with a key of its own', asked({ expect: { type: 'no-call', tool: 'x' } })],
    ['an answer with a key of its own', asked({ messages: exchange, expect: { type: 'answer', tool: 'x' } })],
    ['a source that is not an object', asked({ source: 'eval-writer' })],
    ['a source with no revises', asked({ source: { by: 'eval-writer', target: 'checkout' } })],
    ['a source whose revises is not an id or null', asked({ source: { ...SOURCE, revises: true } })],
    ['a source whose by is not text', asked({ source: { ...SOURCE, by: true } })],
    ['a source whose target is not text', asked({ source: { ...SOURCE, target: true } })],
  ];
  /** A supplied behaviour set of a sound item, `bad`, and another, as one text. */
  const among = (bad: string): Promise<Validated> =>
    validate({
      evals: SUPPORT,
      set: 'support',
      draft: `${JSON.stringify(callItem(1))}\n${bad}\n${JSON.stringify(callItem(TWO))}\n`,
    });

  it.each(faults)('drops %s as schema', async (_name, bad) => {
    const ran = await among(JSON.stringify(bad));
    expect(ran.stderr).toEqual([]);
    expect(ran.result).toMatchObject({ set: { items: TWO }, dropped: { schema: 1 } });
    expect(ran.dropped).toBe(`${typeof bad.id === 'string' ? bad.id : '#2'} schema\n`);
  });

  it.each([
    ['one that is not JSON', 'not json'],
    ['one that is JSON and no object', '[1]'],
    ['one that is an object with no id', '{}'],
  ])('names a line that is %s by its position among the non-blank lines', async (_name, text) => {
    const ran = await validate({
      evals: SUPPORT,
      set: 'support',
      draft: `${JSON.stringify(callItem(1))}\n\n${text}\n\n${JSON.stringify(callItem(TWO))}\n`,
    });
    expect(ran.result).toMatchObject({ set: { items: TWO }, dropped: { schema: 1 } });
    expect(ran.dropped).toBe('#2 schema\n');
  });

  const sources: readonly (readonly [string, Item])[] = [
    ['a one-of', asked({ expect: { type: 'one-of', tools: ['lookup_order', 'lookup_order'] } })],
    ['a call with no arguments', asked({ expect: { type: 'call', tool: 'lookup_order' } })],
    ['a call with empty arguments', asked({ expect: { type: 'call', tool: 'lookup_order', arguments: {} } })],
    [
      'a call with equals and contains',
      asked({
        expect: {
          type: 'call',
          tool: 'lookup_order',
          arguments: { equals: { orderId: SEVEN }, contains: { note: 'refund' } },
        },
      }),
    ],
    ['no source', omit(base, 'source')],
    ['a source that revises an item', asked({ source: { ...SOURCE, revises: 'checkout-0001' } })],
    ['an empty system prompt', asked({ system: '' })],
    ['a tool with no description', asked({ tools: [{ name: 'lookup_order', parameters: {} }] })],
    ['64 messages', asked({ messages: range(MESSAGES_MOST).map(user) })],
    ['an assistant that calls and a result that answers', asked({ messages: exchange, expect: { type: 'answer' } })],
    ['an assistant with no calls', asked({ messages: [{ role: 'assistant', content: 'hi', toolCalls: [] }, user(1)] })],
  ];
  it.each(sources)('keeps %s', async (_name, sound) => {
    const ran = await among(JSON.stringify(sound));
    expect(ran.stderr).toEqual([]);
    expect(ran.result).toMatchObject({ set: { items: THREE }, dropped: {} });
  });

  it('drops a line of more than 262,144 bytes, counted in bytes and not characters, and keeps one of exactly that many', async () => {
    const stuffed = (system: string): string => JSON.stringify(asked({ system }));
    const room = LINE_BYTES - stuffed('').length;
    expect((await among(stuffed('x'.repeat(room)))).result).toMatchObject({ set: { items: THREE } });
    const over = await among(stuffed('x'.repeat(room + 1)));
    expect(over.result).toMatchObject({ set: { items: TWO }, dropped: { schema: 1 } });
    const wide = await among(stuffed('é'.repeat(LINE_BYTES / TWO - TEN)));
    expect(wide.result).toMatchObject({ set: { items: TWO }, dropped: { schema: 1 } });
  });

  const expects: readonly (readonly [string, Item, string])[] = [
    ['a call to a tool the item does not offer', { type: 'call', tool: 'cancel_order' }, 'expect-tool'],
    [
      'a one-of with a tool the item does not offer',
      { type: 'one-of', tools: ['lookup_order', 'cancel_order'] },
      'expect-tool',
    ],
    [
      'an equals the tool has no such argument for',
      { type: 'call', tool: 'lookup_order', arguments: { equals: { couponCode: 'x' } } },
      'expect-argument',
    ],
    [
      'a contains the tool has no such argument for',
      { type: 'call', tool: 'lookup_order', arguments: { contains: { couponCode: 'x' } } },
      'expect-argument',
    ],
  ];
  it.each(expects)('drops %s', async (_name, expect_, rule) => {
    const ran = await among(JSON.stringify(asked({ expect: expect_ })));
    expect(ran.result).toMatchObject({ set: { items: TWO }, dropped: { [rule]: 1 } });
    expect(ran.dropped).toBe(`bad-id ${rule}\n`);
  });

  it('holds that a tool whose parameters list no properties has no argument', async () => {
    const bare = { ...TOOL, parameters: { type: 'object' } };
    const ran = await among(
      JSON.stringify(
        asked({
          tools: [bare],
          expect: { type: 'call', tool: 'lookup_order', arguments: { equals: { orderId: '1' } } },
        }),
      ),
    );
    expect(ran.result).toMatchObject({ dropped: { 'expect-argument': 1 } });
  });
});

describe('validate-evals: a tool set named by an item (R31)', () => {
  const tools = [TOOL, { ...TOOL, name: 'cancel_order' }];
  const withSet = (n: number, target = 'checkout'): Item =>
    item(`checkout-${pad(n)}`, nonce(n), { type: 'call', tool: 'cancel_order' }, { tools: { toolSet: target } });
  const files = { 'evals/tools.json': JSON.stringify(tools) };

  it('writes the tools out in the frozen set, an item that offers them inline left as it was', async () => {
    const inline = callItem(1);
    const ran = await validate({
      evals: LOOSE,
      set: 'checkout',
      version: 1,
      draft: lines([inline, withSet(TWO)]),
      files,
    });
    expect(ran.stderr).toEqual([]);
    expect(ran.result).toMatchObject({ set: { items: TWO }, dropped: {} });
    expect(await setLines(ran)).toEqual([inline, { ...withSet(TWO), tools }]);
    expect(((await ran.read('set.jsonl')) ?? '').split('\n')[0]).toBe(JSON.stringify(inline));
  });

  it('judges an item by the tools written out: its expect, the count of its tools and their names', async () => {
    const many = range(TOOLS_MOST + 1).map((n) => ({ ...TOOL, name: `tool_${String(n)}` }));
    const ran = await validate({
      evals: LOOSE,
      set: 'checkout',
      version: 1,
      draft: lines([callItem(1), withSet(TWO)]),
      files: { 'evals/tools.json': JSON.stringify(many) },
    });
    expect(ran.result).toMatchObject({ dropped: { 'expect-tool': 1 } });
    const crowded = await validate({
      evals: LOOSE,
      set: 'checkout',
      version: 1,
      draft: lines([
        callItem(1),
        item('checkout-0002', nonce(TWO), { type: 'no-call' }, { tools: { toolSet: 'checkout' } }),
      ]),
      files: { 'evals/tools.json': JSON.stringify(many) },
    });
    expect(crowded.result).toMatchObject({ dropped: { 'tool-count': 1 } });
  });

  it('keeps an item with exactly 16 tools, and a tool whose name is 64 characters, and drops 65 and a non-ASCII letter', async () => {
    const sixteen = [TOOL, ...range(TOOLS_MOST - 1).map((n) => ({ ...TOOL, name: `tool_${String(n)}` }))];
    const crowded = await validate({
      evals: LOOSE,
      set: 'checkout',
      version: 1,
      draft: lines([
        callItem(1),
        item('checkout-0002', nonce(TWO), { type: 'call', tool: TOOL.name }, { tools: { toolSet: 'checkout' } }),
      ]),
      files: { 'evals/tools.json': JSON.stringify(sixteen) },
    });
    expect(crowded.stderr).toEqual([]);
    expect(crowded.result).toMatchObject({ set: { items: TWO }, dropped: {} });
    const named = (n: number, name: string): Item =>
      item(`checkout-000${String(n)}`, nonce(n), { type: 'call', tool: name }, { tools: [{ ...TOOL, name }] });
    const names = await validate({
      evals: LOOSE,
      set: 'checkout',
      version: 1,
      draft: lines([
        callItem(1),
        named(TWO, 'a'.repeat(NAME_MOST)),
        named(THREE, 'a'.repeat(NAME_MOST + 1)),
        named(FOUR, 'café'),
      ]),
    });
    expect(names.stderr).toEqual([]);
    expect(names.result).toMatchObject({ set: { items: TWO }, dropped: { 'tool-name': TWO } });
  });

  it('drops an item that names another set than its target’s, and every one in a set that has no target', async () => {
    const other = await validate({
      evals: LOOSE,
      set: 'checkout',
      version: 1,
      draft: lines([callItem(1), withSet(TWO, 'other')]),
      files,
    });
    expect(other.result).toMatchObject({ set: { items: 1 }, dropped: { schema: 1 } });
    const supplied = await validate({
      evals: SUPPORT,
      set: 'support',
      draft: lines([callItem(1), withSet(TWO)]),
      files,
    });
    expect(supplied.result).toMatchObject({ set: { items: 1 }, dropped: { schema: 1 } });
  });

  it.each([
    [
      'a file that is not beside the specification',
      {},
      'evals/absent.json',
      'the tool set checkout is evals/absent.json, which is not beside the specification',
    ],
    [
      'a slot left to the intake',
      files,
      'intake',
      "the tool set checkout is not a file of the job folder (the specification gives 'intake'), so no item can name it",
    ],
    [
      'a slot that leaves the job folder',
      files,
      '../tools.json',
      'the tool set checkout is ../tools.json, which is not a path inside the job folder',
    ],
    [
      'a slot that is no text',
      files,
      true,
      'the tool set checkout is not a file of the job folder (the specification gives True), so no item can name it',
    ],
    [
      'a file that is no list of tools',
      { 'evals/tools.json': '{"name": "x"}' },
      'evals/tools.json',
      'the tool set evals/tools.json is not a list of tools as an item carries them',
    ],
    [
      'a file that holds no tool',
      { 'evals/tools.json': '[]' },
      'evals/tools.json',
      'the tool set evals/tools.json is not a list of tools as an item carries them',
    ],
    [
      'a file that is not JSON',
      { 'evals/tools.json': 'tools' },
      'evals/tools.json',
      'the tool set evals/tools.json could not be read as JSON',
    ],
  ])('fails on %s', async (_name, held, slot, message) => {
    const evals = {
      ...NONE,
      write: [{ ...WRITE, minItems: 1, toolSet: slot, mix: { call: V0, 'no-call': 0, answer: 0 } }],
    };
    const ran = await validate({ evals, set: 'checkout', version: 1, draft: lines([withSet(1)]), files: held });
    expect(failed(ran)).toEqual([1, [`validate-evals: ${message}`]]);
  });
});

describe('validate-evals: a set written for a gap (R32)', () => {
  const gapSet = (calls: number, noCalls: number, answers: number): string => lines(sound(calls, noCalls, answers));
  const withGap = (gap: Record<string, unknown> | null): Record<string, unknown> => ({
    ...WRITES,
    ...(gap === null ? {} : { gap }),
  });

  it('takes the specification’s gap for its bounds: a target’s mix and the default 30 items, or its own', async () => {
    const draft = gapSet(GAP_CALLS, GAP_OTHERS, GAP_OTHERS);
    const target = await validate({ evals: withGap({ target: 'checkout' }), set: 'gap-1', version: 1, draft });
    expect(target.stderr).toEqual([]);
    expect(target.result).toMatchObject({ set: { id: 'gap-1', items: GAP_MIN }, assertions: { call: GAP_CALLS } });
    const short = gapSet(GAP_CALLS, GAP_OTHERS, GAP_OTHERS - 1);
    expect(
      failed(await validate({ evals: withGap({ target: 'checkout' }), set: 'gap-1', version: 1, draft: short })),
    ).toEqual([1, ['validate-evals: gap-1 has 29 items of the 30 it needs']]);
    const least = await validate({
      evals: withGap({ target: 'checkout', minItems: GAP_MIN - 1 }),
      set: 'gap-1',
      version: 1,
      draft: short,
    });
    expect(least.result).toMatchObject({ set: { items: GAP_MIN - 1 } });
    const own = await validate({
      evals: withGap({ target: 'checkout', mix: { call: V0, 'no-call': 0, answer: 0 } }),
      set: 'gap-1',
      version: 1,
      draft,
    });
    expect(own.stderr).toEqual([
      'validate-evals: the mix of gap-1 has answer at 20 points of 30 items, more than 5 from the 0 the specification gives',
    ]);
  });

  it('is a set of its own files, with the mix 60, 20 and 20 and its tool set named by its own id', async () => {
    const own = withGap({ systemPrompt: 'g/system.md', toolSet: 'g/tools.json', workflow: 'g/workflow.md' });
    const reference = (n: number, id: string): Item =>
      item(`gap-${pad(n)}`, nonce(n), { type: 'no-call' }, { tools: { toolSet: id } });
    const files = { 'g/tools.json': JSON.stringify([TOOL]) };
    const draft = lines([...sound(GAP_CALLS, GAP_OTHERS, GAP_OTHERS - 1), reference(ODD, 'gap-1')]);
    const ran = await validate({ evals: own, set: 'gap-1', version: 1, draft, files });
    expect(ran.stderr).toEqual([]);
    expect(ran.result).toMatchObject({
      set: { items: GAP_MIN },
      assertions: { call: GAP_CALLS, 'no-call': GAP_OTHERS + 1 },
    });
    const named = lines([...sound(GAP_CALLS, GAP_OTHERS, GAP_OTHERS - 1), reference(ODD, 'checkout')]);
    const wrong = await validate({ evals: own, set: 'gap-1', version: 1, draft: named, files });
    expect(failed(wrong)).toEqual([1, ['validate-evals: gap-1 has 29 items of the 30 it needs']]);
    const skewed = lines(sound(GAP_CALLS, GAP_OTHERS + TWO, GAP_OTHERS - TWO));
    const off = await validate({ evals: own, set: 'gap-1', version: 1, draft: skewed, files });
    expect(failed(off)).toEqual([
      1,
      [
        'validate-evals: the mix of gap-1 has answer at 13 points of 30 items, more than 5 from the 20 the specification gives',
      ],
    ]);
  });

  it('uses the first set the specification writes when it names no gap, and refuses a gap it has no ground for', async () => {
    const draft = gapSet(GAP_CALLS, GAP_OTHERS, GAP_OTHERS);
    const first = await validate({ evals: withGap(null), set: 'gap-2', version: 1, draft });
    expect(first.result).toMatchObject({ set: { id: 'gap-2', items: GAP_MIN } });
    expect(failed(await validate({ evals: NONE, set: 'gap-1', version: 1, draft }))).toEqual([
      1,
      ['validate-evals: gap-1 is a gap set and the specification names no gap and no set to write'],
    ]);
    expect(failed(await validate({ evals: withGap({ target: 'nothing' }), set: 'gap-1', version: 1, draft }))).toEqual([
      1,
      ['validate-evals: the gap names nothing, which is no set the specification writes'],
    ]);
    expect(
      failed(await validate({ evals: withGap({ target: 'checkout', mix: 'x' }), set: 'gap-1', version: 1, draft })),
    ).toEqual([1, ['validate-evals: the mix of gap-1 is not whole points by assertion']]);
    const odd = await validate({ evals: { ...NONE, gap: 'gap' }, set: 'gap-1', version: 1, draft });
    expect(failed(odd)).toEqual([1, ["validate-evals: the specification's evals.gap is not an object"]]);
    expect(failed(await validate({ evals: NONE, set: 'gap-0', version: 1, draft }))).toEqual([
      1,
      ['validate-evals: gap-0 is no set of the specification'],
    ]);
  });
});

describe('validate-evals: the window (R31)', () => {
  const minimal = (n: number): Item => ({
    id: 'only',
    system: 'sys',
    tools: [{ name: 't', description: 'd', parameters: {} }],
    messages: [{ role: 'user', content: words(n) }],
    expect: { type: 'no-call' },
  });
  const request = (n: number, more: Partial<Given> = {}): Promise<Validated> =>
    validate({ evals: SUPPORT, set: 'support', draft: lines([minimal(n)]), ...more });

  it('holds a request whose tokens, the cap of 4,096 and 256 more fit the window, and drops one that is a token over', async () => {
    const fits = await request(WORDS_AT_WINDOW);
    expect(fits.result).toMatchObject({ set: { items: 1 }, dropped: {} });
    const over = await request(WORDS_AT_WINDOW + 1);
    expect(over.result).toMatchObject({ set: { items: 0 }, dropped: { window: 1 } });
    expect(over.dropped).toBe('only window\n');
  });

  it('takes the window from the chat entry the base’s profile names, in the pack or the tree', async () => {
    expect((await request(WORDS_AT_WINDOW + 1, { window: WINDOW + 1 })).result).toMatchObject({ set: { items: 1 } });
    const tree = {
      [`bases/${BASE}.json`]: JSON.stringify({ servedAs: SERVED_AS }),
      [`../../catalogue/${SERVED_AS}.json`]: JSON.stringify({ kind: 'chat', serve: { contextSize: WINDOW + 1 } }),
    };
    expect((await request(WORDS_AT_WINDOW + 1, { pack: tree })).result).toMatchObject({ set: { items: 1 } });
    const both = { ...tree, ...pack(WINDOW) };
    expect((await request(WORDS_AT_WINDOW + 1, { pack: both })).result).toMatchObject({ set: { items: 0 } });
  });

  it('counts every part of a request: the system prompt, a tool’s name, description and schema, each message and each call', async () => {
    // sys 10; tool `t d {"description": "<10 words>", "type": "object"}` 15; `u` 1; `n {"a": "<10 words>"}` 12; `r` 1; 10.
    const heavy: Item = {
      id: 'only',
      system: words(TEN),
      tools: [{ name: 't', description: 'd', parameters: { type: 'object', description: words(TEN) } }],
      messages: [
        { role: 'user', content: 'u' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'c', name: 'n', arguments: { a: words(TEN) } }] },
        { role: 'tool', toolCallId: 'c', content: 'r' },
        { role: 'user', content: words(TEN) },
      ],
      expect: { type: 'no-call' },
    };
    const draft = lines([heavy]);
    const fits = await validate({ evals: SUPPORT, set: 'support', draft, window: HEAVY_WINDOW });
    expect(fits.result).toMatchObject({ set: { items: 1 }, dropped: {} });
    const over = await validate({ evals: SUPPORT, set: 'support', draft, window: HEAVY_WINDOW - 1 });
    expect(over.result).toMatchObject({ set: { items: 0 }, dropped: { window: 1 } });
  });

  it.each([
    ['a base with no profile', { ...pack(WINDOW), [`bases/${BASE}.json`]: undefined }, 'could not be read as JSON'],
    [
      'a profile that names no entry',
      { ...pack(WINDOW), [`bases/${BASE}.json`]: '{}' },
      `the profile of ${BASE} names no servedAs entry`,
    ],
    [
      'an entry that is nowhere',
      { [`bases/${BASE}.json`]: JSON.stringify({ servedAs: 'gone' }) },
      `the profile of ${BASE} names gone, which is no catalogue entry of the pack or the tree`,
    ],
    [
      'an entry with no context size',
      { ...pack(WINDOW), [`catalogue/${SERVED_AS}.json`]: JSON.stringify({ kind: 'chat', serve: {} }) },
      `the catalogue entry ${SERVED_AS} records no serve.contextSize`,
    ],
    [
      'an entry with a context size of 0',
      { ...pack(WINDOW), [`catalogue/${SERVED_AS}.json`]: JSON.stringify({ kind: 'chat', serve: { contextSize: 0 } }) },
      `the catalogue entry ${SERVED_AS} records no serve.contextSize`,
    ],
  ])('fails for %s', async (_name, files, message) => {
    const held = Object.fromEntries(Object.entries(files).filter(([, v]) => v !== undefined)) as Record<string, string>;
    const ran = await request(1, { pack: held });
    expect(ran.code).toBe(1);
    expect(ran.stderr[0]).toContain(message);
  });
});

describe('validate-evals: an entry and a size that are no names or numbers of the pack (R9, R31)', () => {
  const minimal: Item = {
    id: 'only',
    system: 'sys',
    tools: [{ name: 't', description: 'd', parameters: {} }],
    messages: [{ role: 'user', content: 'hello' }],
    expect: { type: 'no-call' },
  };
  const request = (more: Partial<Given>): Promise<Validated> =>
    validate({ evals: SUPPORT, set: 'support', draft: lines([minimal]), ...more });

  it('refuses a served entry that is a path, and a context size that is a boolean', async () => {
    const entry = { [`bases/${BASE}.json`]: JSON.stringify({ servedAs: '../x' }) };
    expect(failed(await request({ pack: entry }))).toEqual([
      1,
      [`validate-evals: the profile of ${BASE} names no servedAs entry`],
    ]);
    const flag = {
      ...pack(WINDOW),
      [`catalogue/${SERVED_AS}.json`]: JSON.stringify({ kind: 'chat', serve: { contextSize: true } }),
    };
    expect(failed(await request({ pack: flag }))).toEqual([
      1,
      [`validate-evals: the catalogue entry ${SERVED_AS} records no serve.contextSize`],
    ]);
  });
});

describe('validate-evals: a supplied set (R28, R31, R36)', () => {
  const clean = [callItem(1), noCallItem(TWO), answerItem(THREE)];
  const make = (n: number): string =>
    lines(range(n).map((i) => item(`s-${String(i)}`, `u${String(i)} v${String(i)}`, { type: 'no-call' })));

  it('freezes a supplied behaviour set as it stands, version 0, its lines unchanged and no copy unless given a path', async () => {
    const draft = lines(clean);
    const ran = await validate({ evals: SUPPORT, set: 'support', draft });
    expect(ran.result).toEqual(answered('support', 0, 'behaviour', THREE, {}, { call: 1, 'no-call': 1, answer: 1 }));
    expect(await ran.read('set.jsonl')).toBe(draft);
    expect(await ran.read('measure/set.jsonl')).toBeNull();
    expect(ran.dropped).toBe('');
  });

  it('fails a set of 2,001 items naming the count, before any rule, and takes one of 2,000', async () => {
    const over = await validate({ evals: SUPPORT, set: 'support', draft: make(SERVED_MOST + 1) });
    expect(failed(over)).toEqual([1, ['validate-evals: support has 2001 items; a served set holds at most 2,000']]);
    const at = await validate({ evals: SUPPORT, set: 'support', draft: make(SERVED_MOST) });
    expect(at.stderr).toEqual([]);
    expect(at.result).toMatchObject({ set: { items: SERVED_MOST } });
  });

  it('reads a file of input/ given with the sha256 its listing gave, and fails naming the path when it differs', async () => {
    const text = lines(clean);
    const files = { 'input/set.jsonl': text };
    const given = (sha: string): Promise<Validated> =>
      validate({
        evals: SUPPORT,
        set: 'support',
        files,
        args: (at) => ({ draft: at('input/set.jsonl'), sha256: sha }),
      });
    const same = await given(sha256(text));
    expect(same.stderr).toEqual([]);
    expect(await same.read('set.jsonl')).toBe(text);
    expect(failed(await given(sha256('another')))).toEqual([1, ['input changed: input/set.jsonl']]);
  });

  it('reads a place of several files of input/ joined in path order, and fails on the first that is not as listed', async () => {
    const [a, b] = [lines([callItem(1)]), lines([callItem(TWO)])];
    const files = { 'input/b.jsonl': b, 'input/a.jsonl': a };
    const place = (sha: string, path = 'input/b.jsonl'): string =>
      JSON.stringify({
        files: [
          { path, sha256: sha },
          { path: 'input/a.jsonl', sha256: sha256(a) },
        ],
      });
    const given = (text: string): Promise<Validated> =>
      validate({
        evals: SUPPORT,
        set: 'support',
        files: { ...files, 'place.json': text },
        args: (at) => ({ draft: at('input'), place: at('place.json') }),
      });
    const same = await given(place(sha256(b)));
    expect(await same.read('set.jsonl')).toBe(a + b);
    expect(failed(await given(place(sha256('x'))))).toEqual([1, ['input changed: input/b.jsonl']]);
    expect(failed(await given(place(sha256(b), 'input/gone.jsonl')))).toEqual([1, ['input changed: input/gone.jsonl']]);
  });
});

describe('validate-evals: a supplied tool-gate set (R31)', () => {
  const turn = (id: string, user: string, more: Item = {}, requestMore: Item = {}): Item => ({
    id,
    agentId: 'agent-1',
    kind: 'tool-turn',
    request: {
      systemPrompt: SYSTEM,
      messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
      tools: [{ name: 'lookup_order', description: 'Find an order.', inputSchema: { type: 'object' } }],
      ...requestMore,
    },
    reference: { content: [{ type: 'toolUse', name: 'lookup_order', input: {} }] },
    ...more,
  });
  const among = (bad: Item, more: Partial<Given> = {}): Promise<Validated> =>
    validate({
      evals: GATE,
      set: 'select',
      draft: lines([turn('g1', nonce(1)), bad, turn('g3', nonce(THREE))]),
      ...more,
    });

  it('freezes the recorded turns as they stand, in the form of its kind', async () => {
    const draft = lines([turn('g1', nonce(1)), turn('g2', nonce(TWO), { reference: { content: [] } })]);
    const ran = await validate({ evals: GATE, set: 'select', draft, measure: true });
    expect(ran.result).toEqual(answered('select', 0, 'tool-gate', TWO, {}, {}));
    expect(await ran.read('set.jsonl')).toBe(draft);
    expect(await ran.read('measure/set.jsonl')).toBe(draft);
  });

  it.each([
    ['a turn with no reference', omit(turn('bad', nonce(ODD)), 'reference'), 'schema'],
    ['a turn whose request has no messages', turn('bad', nonce(ODD), { request: { systemPrompt: 's' } }), 'schema'],
    ['a turn whose system prompt is no text', turn('bad', nonce(ODD), {}, { systemPrompt: true }), 'schema'],
    ['a turn whose tools are no list', turn('bad', nonce(ODD), {}, { tools: 'x' }), 'schema'],
    ['a turn with a tool that has no name', turn('bad', nonce(ODD), {}, { tools: [{}] }), 'schema'],
    ['a turn that repeats a user message', turn('bad', nonce(1)), 'duplicate'],
    [
      'a turn with 17 tools',
      turn('bad', nonce(ODD), {}, { tools: range(TOOLS_MOST + 1).map((n) => ({ name: `t${String(n)}` })) }),
      'tool-count',
    ],
    [
      'a turn with a tool named get-order',
      turn('bad', nonce(ODD), {}, { tools: [{ name: 'get-order' }] }),
      'tool-name',
    ],
    ['a turn that does not fit the window', turn('bad', words(BAD_WORDS)), 'window'],
  ])('drops %s', async (_name, bad, rule) => {
    const ran = await among(bad);
    expect(ran.result).toMatchObject({ set: { items: TWO }, dropped: { [rule]: 1 } });
    expect(ran.dropped).toBe(`bad ${rule}\n`);
  });

  it('counts the system prompt, the tools and the messages of a recorded turn, and matches a turn to a frozen set and a row', async () => {
    const seen = turn('bad', 'w1 w2 w3 w4 w5 w6 w7 w8 w9 w10');
    const frozen = [
      frozenSet('support', 0, 'behaviour', [item('s', 'w1 w2 w3 w4 w5 w6 w7 w8 w9', { type: 'no-call' })]),
    ];
    expect((await among(seen, { frozen })).dropped).toBe('bad frozen-duplicate\n');
    const train = lines([trainRow('r', 'Leaked question number zero about parcel')]);
    expect((await among(turn('bad', 'Leaked question number zero about parcel'), { train })).dropped).toBe(
      'bad leak\n',
    );
    // A system prompt of 10 words, the tool `a <10 words> {}` 12, a message of 10.
    const heavy = turn(
      'bad',
      words(TEN),
      {},
      { systemPrompt: words(TEN), tools: [{ name: 'a', description: words(TEN), inputSchema: {} }] },
    );
    expect((await among(heavy, { window: TURN_WINDOW })).dropped).toBe('');
    expect((await among(heavy, { window: TURN_WINDOW - 1 })).dropped).toBe('bad window\n');
  });
});

describe('validate-evals: a loop-gate set (R31)', () => {
  const position = (id: string, more: Item = {}): Item => ({
    id,
    group: 'g1',
    requestSha256: sha256(id),
    recorded: { stop: 1 },
    ...more,
  });

  it('freezes the positions as they stand without a base’s tokenizer, text rules that do not reach it and no cap of 2,000', async () => {
    const same = [
      position('p1', { answer: 'Your favourite colour is blue, as you said.' }),
      position('p2', { requestSha256: sha256('p1'), answer: 'Your favourite colour is blue, as you said.' }),
    ];
    const ran = await validate({ evals: LOOP, set: 'positions', draft: lines(same), bare: true });
    expect(ran.result).toEqual(answered('positions', 0, 'loop-gate', TWO, {}, {}));
    expect(await ran.read('set.jsonl')).toBe(lines(same));
    const many = await validate({
      evals: LOOP,
      set: 'positions',
      draft: lines(range(SERVED_MOST + 1).map((n) => position(`p${String(n)}`))),
      bare: true,
    });
    expect(many.result).toMatchObject({ set: { items: SERVED_MOST + 1 } });
  });

  it('drops a position that is none, and the second of an id, and is given no copy for the measures', async () => {
    const draft = lines([position('p1'), omit(position('p2'), 'group'), position('p1', { group: 'g2' })]);
    const ran = await validate({ evals: LOOP, set: 'positions', draft, bare: true });
    expect(ran.result).toMatchObject({ set: { items: 1 }, dropped: { schema: 1, 'duplicate-id': 1 } });
    expect(ran.dropped).toBe('p2 schema\np1 duplicate-id\n');
    const copy = await validate({ evals: LOOP, set: 'positions', draft, bare: true, measure: true });
    expect(failed(copy)).toEqual([
      1,
      ['validate-evals: a loop-gate set is not served, so it has no copy for the measures'],
    ]);
  });
});

describe('validate-evals: the items of a public dataset (R20, R31)', () => {
  const fc = (n: number, more: Item = {}): Item => ({
    id: `fc-${String(n)}`,
    tools: [
      {
        name: 'math_factorial',
        description: 'Factorial.',
        parameters: { type: 'object', properties: { number: { type: 'integer' } } },
      },
    ],
    messages: [{ role: 'user', content: nonce(n) }],
    expect: { type: 'calls', calls: [{ tool: 'math_factorial', arguments: { number: [n] } }] },
    ...more,
  });
  const adapted = (items: readonly Item[], more: Partial<Given> = {}): Promise<Validated> =>
    validate({ evals: NONE, set: 'public-1', adapted: lines(items), measure: true, ...more });

  it('freezes them as a set of the kind function-calling, version 0, and copies it for the measures', async () => {
    const items = [fc(1), fc(TWO)];
    const ran = await adapted(items);
    expect(ran.stderr).toEqual([]);
    expect(ran.result).toEqual(answered('public-1', 0, 'function-calling', TWO, {}, {}, { adapted: ADAPTED_JOB }));
    expect(await ran.read('set.jsonl')).toBe(lines(items));
    expect(await ran.read('measure/set.jsonl')).toBe(lines(items));
  });

  it('freezes the 2,000 items adapt-dataset keeps of 2,500 and records 500 left out (A34)', async () => {
    const given = 2500;
    const ids = range(given).map((n) => `fc-${String(n)}`);
    const staged = {
      'dataset/BFCL_v4_big.json': lines(
        ids.map((id) => ({
          id,
          question: [[{ role: 'user', content: `Factorial of ${id}.` }]],
          function: [
            {
              name: 'math.factorial',
              description: 'Factorial.',
              parameters: { type: 'dict', properties: { number: { type: 'integer' } } },
            },
          ],
        })),
      ),
      'dataset/possible_answer/BFCL_v4_big.json': lines(
        ids.map((id) => ({ id, ground_truth: [{ 'math.factorial': { number: [THREE] } }] })),
      ),
    };
    const made = await runBlock('adapt-dataset', {
      files: staged,
      args: (at) => ({ dataset: at('dataset'), measure: 'function-calling' }),
    });
    expect(made.stderr).toEqual([]);
    expect(made.result).toEqual({
      block: 'adapt-dataset',
      version: '1',
      given: {},
      items: SERVED_MOST,
      leftOut: given - SERVED_MOST,
    });
    const text = (await made.read('items.jsonl')) ?? '';
    const ran = await validate({ evals: NONE, set: 'public-1', adapted: text, measure: true });
    expect(ran.stderr).toEqual([]);
    expect(ran.result).toEqual(
      answered('public-1', 0, 'function-calling', SERVED_MOST, {}, {}, { adapted: ADAPTED_JOB }),
    );
    expect(await ran.read('set.jsonl')).toBe(text);
  });

  it.each([
    ['an item with a key of its own', fc(ODD, { extra: true }), 'schema'],
    ['an item with no calls', fc(ODD, { expect: { type: 'calls', calls: [] } }), 'schema'],
    ['an item of the other form of expect', fc(ODD, { expect: { type: 'no-call' } }), 'schema'],
    [
      'an item with a call that has no arguments',
      fc(ODD, { expect: { type: 'calls', calls: [{ tool: 'math_factorial' }] } }),
      'schema',
    ],
    ['an item with no tool', fc(ODD, { tools: [] }), 'schema'],
    [
      'an item that ends on an assistant message',
      fc(ODD, {
        messages: [
          { role: 'user', content: 'u' },
          { role: 'assistant', content: 'a' },
        ],
      }),
      'schema',
    ],
    ['an item with an empty id', fc(ODD, { id: '' }), 'schema'],
    [
      'an item that expects a call to a tool it does not offer',
      fc(ODD, { expect: { type: 'calls', calls: [{ tool: 'cube', arguments: {} }] } }),
      'expect-tool',
    ],
    [
      'an item that expects a parameter the tool does not have',
      fc(ODD, { expect: { type: 'calls', calls: [{ tool: 'math_factorial', arguments: { value: [1] } }] } }),
      'expect-argument',
    ],
    [
      'an item that repeats the user message of another',
      fc(ODD, { messages: [{ role: 'user', content: nonce(1) }] }),
      'duplicate',
    ],
  ])('drops %s', async (_name, bad, rule) => {
    const ran = await adapted([fc(1), bad, fc(THREE)]);
    expect(ran.result).toMatchObject({ set: { items: TWO }, dropped: { [rule]: 1 } });
    expect(ran.dropped).toBe(`${bad.id === '' ? '#2' : String(bad.id)} ${rule}\n`);
  });

  it('matches the values it expects to a training row and the frozen sets, and is made as version 0 only', async () => {
    const long = 'a quite long string of text that a row can hold wholly and an item expects';
    const strings = fc(ODD, {
      expect: { type: 'calls', calls: [{ tool: 'math_factorial', arguments: { number: [long] } }] },
    });
    const train = lines([trainRow('r', `Quoting: ${long} and more`)]);
    const ran = await adapted([fc(1), strings], { train });
    expect(ran.dropped).toBe(`${String(strings.id)} leak\n`);
    const frozen = [frozenSet('other', 0, 'function-calling', [fc(1)])];
    expect((await adapted([fc(1)], { frozen })).dropped).toBe('fc-1 frozen-duplicate\n');
    expect(failed(await adapted([fc(1)], { version: 1 }))).toEqual([
      1,
      ['validate-evals: public-1 is made as version 0, not 1'],
    ]);
  });
});

describe('validate-evals: its arguments', () => {
  const draft = lines([callItem(1)]);
  const ok: Given = { evals: SUPPORT, set: 'support', draft };

  it.each([
    ['one it does not take', {}, (): Record<string, unknown> => ({ nope: 'x' }), 'an argument it does not take: nope'],
    ['no spec', {}, (): Record<string, unknown> => ({ spec: undefined }), 'no spec argument'],
    ['no set', {}, (): Record<string, unknown> => ({ set: undefined }), 'no set argument'],
    ['no version', {}, (): Record<string, unknown> => ({ version: undefined }), 'no version argument'],
    ['no base', {}, (): Record<string, unknown> => ({ base: undefined }), 'no base argument'],
    ['no dropped path', {}, (): Record<string, unknown> => ({ dropped: undefined }), 'no dropped argument'],
    [
      'a version that is no whole number',
      {},
      (): Record<string, unknown> => ({ version: '0' }),
      "set is the set's id and version a whole number",
    ],
    [
      'a version that is a flag',
      {},
      (): Record<string, unknown> => ({ version: false }),
      "set is the set's id and version a whole number",
    ],
    [
      'a set that is no id',
      {},
      (): Record<string, unknown> => ({ set: SEVEN }),
      "set is the set's id and version a whole number",
    ],
    [
      'neither a draft nor adapted items',
      { draft: undefined },
      (): Record<string, unknown> => ({}),
      'given both draft and adapted, or neither; it validates exactly one',
    ],
    [
      'a draft and adapted items',
      { adapted: draft },
      (): Record<string, unknown> => ({}),
      'given both draft and adapted, or neither; it validates exactly one',
    ],
    [
      'a sha256 with adapted items',
      { draft: undefined, adapted: draft },
      (): Record<string, unknown> => ({ sha256: 'x' }),
      'sha256 and place are given with a draft',
    ],
    [
      'a place with adapted items',
      { draft: undefined, adapted: draft },
      (): Record<string, unknown> => ({ place: 'x' }),
      'sha256 and place are given with a draft',
    ],
    [
      'a refusals file with adapted items',
      { draft: undefined, adapted: draft, refusals: 'x' },
      (): Record<string, unknown> => ({}),
      'adapted items are given neither revises nor refusals',
    ],
    [
      'a revises job with adapted items',
      { draft: undefined, adapted: draft, revises: { 'set.jsonl': '' } },
      (): Record<string, unknown> => ({}),
      'adapted items are given neither revises nor refusals',
    ],
    [
      'a set the specification does not name',
      { set: 'other' },
      (): Record<string, unknown> => ({}),
      'other is no set of the specification',
    ],
    [
      'a supplied set made as version 1',
      { version: 1 },
      (): Record<string, unknown> => ({}),
      'support is made as version 0, not 1',
    ],
    [
      'a refusals file for a supplied set',
      { refusals: '' },
      (): Record<string, unknown> => ({}),
      'refusals are given for a set the team writes, and support is not one',
    ],
    ['a draft that is empty', { draft: '\n\n' }, (): Record<string, unknown> => ({}), 'the draft holds no item'],
    [
      'a draft that is not there',
      {},
      (at: (p: string) => string): Record<string, unknown> => ({ draft: at('nowhere.jsonl') }),
      'nowhere.jsonl is not there',
    ],
    [
      'a sha256 with a folder',
      { files: { 'input/a.jsonl': draft } },
      (at: (p: string) => string): Record<string, unknown> => ({ draft: at('input'), sha256: 'x' }),
      'a sha256 is given with a file, and input is a folder',
    ],
    [
      'a supplied set of no kind',
      { evals: { ...NONE, supplied: [{ id: 'support' }] } },
      (): Record<string, unknown> => ({}),
      'the supplied set support has no kind',
    ],
    [
      'a written set of no mix',
      { evals: { ...NONE, write: [{ id: 'checkout', minItems: 1 }] }, set: 'checkout', version: 1 },
      (): Record<string, unknown> => ({}),
      'the set checkout has no mix',
    ],
    [
      'a written set of no minItems',
      { evals: { ...NONE, write: [{ id: 'checkout', mix: {} }] }, set: 'checkout', version: 1 },
      (): Record<string, unknown> => ({}),
      'the set checkout has no minItems',
    ],
    [
      'a written set made as version 0',
      { evals: WRITES, set: 'checkout' },
      (): Record<string, unknown> => ({}),
      'checkout is made as version 1, not 0',
    ],
    [
      'a specification with no evals',
      { evals: undefined as never },
      (): Record<string, unknown> => ({}),
      'the specification has no evals',
    ],
    [
      'a list of entries that is none',
      { evals: { supplied: 'x' } },
      (): Record<string, unknown> => ({}),
      "the specification's evals.supplied is not a list of entries",
    ],
  ])('refuses %s', async (_name, change, args, message) => {
    const ran = await validate({ ...ok, ...change, args });
    expect(failed(ran)).toEqual([1, [`validate-evals: ${message}`]]);
  });

  it('refuses a specification that is not JSON or not an object, and adapted items with no items.jsonl', async () => {
    const notJson = await validate({ ...ok, files: { 'spec.json': 'spec' } });
    expect(failed(notJson)).toEqual([1, ['validate-evals: the specification could not be read as JSON']]);
    const array = await validate({ ...ok, files: { 'spec.json': '[]' } });
    expect(failed(array)).toEqual([1, ['validate-evals: the specification is not an object']]);
    const empty = await validate({
      evals: NONE,
      set: 'public-1',
      files: under('adapted', jobCopy(ADAPTED_JOB)),
      args: (at) => ({ adapted: at('adapted') }),
    });
    expect(failed(empty)).toEqual([1, ['validate-evals: the adapted items hold no items.jsonl']]);
  });
});

describe('validate-evals: the tool names it leaves for defects (R15, R14)', () => {
  /** `out/tools.json` of a run, parsed. */
  const toolsOf = async (ran: BlockRan): Promise<unknown> => {
    const text = await ran.read('tools.json');
    return text === null ? null : JSON.parse(text);
  };
  const named = (name: string): Item => ({ ...TOOL, name });

  it('names the tools a supplied set’s kept items offer, sorted and once each, and none of an item it dropped', async () => {
    const draft = lines([
      callItem(1),
      noCallItem(TWO),
      item('checkout-0003', nonce(THREE), { type: 'no-call' }, { tools: [named('track_parcel'), TOOL] }),
      item('checkout-0004', nonce(FOUR), { type: 'call', tool: 'lookup_order' }, { tools: [named('cancel_order')] }),
    ]);
    const ran = await validate({ evals: SUPPORT, set: 'support', draft });
    expect(ran.stderr).toEqual([]);
    expect(ran.result).toMatchObject({ set: { items: THREE }, dropped: { 'expect-tool': 1 } });
    expect(await toolsOf(ran)).toEqual({ tools: ['lookup_order', 'track_parcel'] });
  });

  it('names the tools of a supplied tool-gate set’s requests', async () => {
    const turn = (id: string, user: string, tools: readonly string[]): Item => ({
      id,
      agentId: 'agent-1',
      kind: 'tool-turn',
      request: {
        systemPrompt: SYSTEM,
        messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
        tools: tools.map((name) => ({ name, description: 'A tool.', inputSchema: { type: 'object' } })),
      },
      reference: { content: [{ type: 'toolUse', name: 'lookup_order', input: {} }] },
    });
    const draft = lines([
      turn('g1', nonce(1), ['lookup_order', 'search']),
      turn('g2', nonce(TWO), ['lookup_order', 'get_weather']),
    ]);
    const ran = await validate({ evals: GATE, set: 'select', draft });
    expect(ran.stderr).toEqual([]);
    expect(await toolsOf(ran)).toEqual({ tools: ['get_weather', 'lookup_order', 'search'] });
  });

  it('names a written set’s target tool set alone, never a tool an item of the eval-writer’s offers inline', async () => {
    const draft = lines([
      callItem(1),
      item('checkout-0002', nonce(TWO), { type: 'call', tool: 'refund_order' }, { tools: [named('refund_order')] }),
    ]);
    const ran = await validate({
      evals: LOOSE,
      set: 'checkout',
      version: 1,
      draft,
      files: { 'evals/tools.json': JSON.stringify([named('cancel_order'), TOOL, named('café')]) },
    });
    expect(ran.stderr).toEqual([]);
    // Sorted, and a tool whose name is no tool name (the rule tool-name drops an item that offers it) left out.
    expect(await toolsOf(ran)).toEqual({ tools: ['cancel_order', 'lookup_order'] });
  });

  it('fails a written set whose target tool set is not beside the specification, though no item names it', async () => {
    const evals = {
      ...NONE,
      write: [{ ...WRITE, minItems: 1, toolSet: 'evals/absent.json', mix: { call: V0, 'no-call': 0, answer: 0 } }],
    };
    const ran = await validate({ evals, set: 'checkout', version: 1, draft: lines([callItem(1)]) });
    expect(failed(ran)).toEqual([
      1,
      ['validate-evals: the tool set checkout is evals/absent.json, which is not beside the specification'],
    ]);
    expect(await ran.read('tools.json')).toBeNull();
  });

  it('names no tool for a written set whose tool set is left to the intake, nor for a loop-gate set', async () => {
    const evals = {
      ...NONE,
      write: [{ ...WRITE, minItems: 1, toolSet: 'intake', mix: { call: V0, 'no-call': 0, answer: 0 } }],
    };
    const intake = await validate({ evals, set: 'checkout', version: 1, draft: lines([callItem(1)]) });
    expect(intake.stderr).toEqual([]);
    expect(await toolsOf(intake)).toEqual({ tools: [] });
    const position = { id: 'p1', group: 'g1', requestSha256: sha256('p1'), recorded: { stop: 1 } };
    const loop = await validate({ evals: LOOP, set: 'positions', draft: lines([position]), bare: true });
    expect(loop.stderr).toEqual([]);
    expect(await toolsOf(loop)).toEqual({ tools: [] });
  });

  it('names for an update the tools version 0 named, copied from the job it revises, and none the update adds', async () => {
    const evals = {
      supplied: [{ id: 'support', kind: 'behaviour', folder: 'heldout/support' }],
      update: [{ set: 'support', instruction: 'evals/update.md', maxChangedPct: MIX_NO_CALL }],
      write: [],
    };
    const v0 = range(TEN).map(callItem);
    const revises = frozenSet('support', 0, 'behaviour', v0);
    const draft = lines([
      ...v0.slice(1),
      item('checkout-0011', nonce(ELEVEN_ITEM), { type: 'no-call' }, { tools: [named('refund_order')] }),
    ]);
    const given = JSON.stringify({ tools: ['lookup_order', 'track_parcel'] });
    const ran = await validate({ evals, set: 'support', version: 1, draft, revises, revisedTools: given });
    expect(ran.stderr).toEqual([]);
    expect(await ran.read('tools.json')).toBe(given);
    const none = await validate({ evals, set: 'support', version: 1, draft, revises, revisedTools: null });
    expect(failed(none)).toEqual([1, ["validate-evals: the revises job's output holds no tools.json"]]);
    const bad = await validate({ evals, set: 'support', version: 1, draft, revises, revisedTools: '["lookup_order"]' });
    expect(failed(bad)).toEqual([
      1,
      ["validate-evals: the revises job's tools.json is not a sorted list of tool names"],
    ]);
  });

  it('names the tools of a public dataset’s items', async () => {
    const fc = {
      id: 'fc-1',
      tools: [{ name: 'math_factorial', description: 'Factorial.', parameters: { type: 'object', properties: {} } }],
      messages: [{ role: 'user', content: nonce(1) }],
      expect: { type: 'calls', calls: [{ tool: 'math_factorial', arguments: {} }] },
    };
    const ran = await validate({ evals: NONE, set: 'public-1', adapted: lines([fc]) });
    expect(ran.stderr).toEqual([]);
    expect(await toolsOf(ran)).toEqual({ tools: ['math_factorial'] });
  });
});
