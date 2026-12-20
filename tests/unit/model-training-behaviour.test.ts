// The written item's schema and the `behaviour` scorer (docs/plans/archive/model-training-team.md R30, R37, A33): each
// assertion at its edges, the three rules that fail any item, the four numbers, and a scorer that imports no model
// client. The scorer is the `train` environment's Python (modules/model_training/python/train/scorer/), run here under
// the host's Python 3.14 as the twin's blocks are.

import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { byCodeUnit } from '../../src/shared/order.js';

import { calls, line, MINISTRAL, MINISTRAL_STOP, scorer, TRAIN_DIR } from '../helpers/model-training-scorer.js';

type Json = Record<string, unknown>;

const TOOLS = ['get_weather', 'search', 'lookup_order', 'track_parcel'].map((name) => ({
  name,
  description: `the ${name} tool`,
  parameters: { type: 'object', properties: {} },
}));

const USER = [{ role: 'user', content: 'Where is order 8841?' }];
const AFTER_RESULT = [
  ...USER,
  { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'lookup_order', arguments: { orderId: '8841' } }] },
  { role: 'tool', toolCallId: 'c1', content: '{"status": "shipped"}' },
];

/** A written item of the build notes' schema expecting `expect`. */
function item(id: string, expect: Json, messages: readonly Json[] = USER): Json {
  return {
    id,
    system: 'You are the checkout assistant.',
    tools: TOOLS,
    messages,
    expect,
    source: { by: 'eval-writer', target: 'checkout', revises: null },
  };
}

const CALL = (tool: string, args?: Json): Json => ({
  type: 'call',
  tool,
  ...(args === undefined ? {} : { arguments: args }),
});
const ONE_OF: Json = { type: 'one-of', tools: ['lookup_order', 'track_parcel'] };
const NO_CALL: Json = { type: 'no-call' };
const ANSWER: Json = { type: 'answer' };

interface Scored {
  readonly numbers: Readonly<Record<string, number>>;
  readonly items: readonly { readonly position: number; readonly assertion: string; readonly passed: boolean }[];
}

/** Whether one item passes on one reply of `text`, ended by `finishReason`. */
async function passes(it: Json, text: string, finishReason = 'stop'): Promise<boolean> {
  const ran = await scorer<Scored>('behaviour', 'score', [
    [it],
    [line(String(it.id), text, finishReason)],
    MINISTRAL,
    MINISTRAL_STOP,
  ]);
  if (!ran.ok) throw new Error(ran.error);
  return ran.value.items[0]?.passed ?? false;
}

const call = (name: string, args: Json = {}): string => calls(1, name, () => args);

describe('model training: the behaviour scorer, each assertion at its edges (A33, R30)', () => {
  it('call passes when the first call names the tool, and fails when a second call does and the first does not', async () => {
    const want = item('call-1', CALL('get_weather'));
    expect(await passes(want, call('get_weather', { city: 'Paris' }))).toBe(true);
    expect(await passes(want, call('search') + call('get_weather'))).toBe(false);
  });

  it('call with equals {"city": "Paris"} passes on "Paris" and fails on "paris" and on a missing key', async () => {
    const want = item('call-2', CALL('get_weather', { equals: { city: 'Paris' } }));
    expect(await passes(want, call('get_weather', { city: 'Paris' }))).toBe(true);
    expect(await passes(want, call('get_weather', { city: 'paris' }))).toBe(false);
    expect(await passes(want, call('get_weather', { town: 'Paris' }))).toBe(false);
  });

  it('call with equals compares deeply and tells true from 1', async () => {
    const want = item('call-3', CALL('search', { equals: { filters: { open: true, top: [1, 2] } } }));
    expect(await passes(want, call('search', { filters: { top: [1, 2], open: true } }))).toBe(true);
    expect(await passes(want, call('search', { filters: { open: 1, top: [1, 2] } }))).toBe(false);
    expect(await passes(want, call('search', { filters: { open: true, top: [2, 1] } }))).toBe(false);
  });

  it('call with contains {"query": "refund"} passes on "refund policy" and fails on "return"', async () => {
    const want = item('call-4', CALL('search', { contains: { query: 'refund' } }));
    expect(await passes(want, call('search', { query: 'refund policy' }))).toBe(true);
    expect(await passes(want, call('search', { query: 'return' }))).toBe(false);
    expect(await passes(want, call('search', { query: ['refund'] }))).toBe(false);
  });

  it('one-of passes on either of its two tools and fails on another', async () => {
    const want = item('one-of-1', ONE_OF);
    expect(await passes(want, call('lookup_order'))).toBe(true);
    expect(await passes(want, call('track_parcel'))).toBe(true);
    expect(await passes(want, call('search'))).toBe(false);
  });

  it('no-call passes on text alone and fails on text with a call, or on no text', async () => {
    const want = item('no-call-1', NO_CALL);
    expect(await passes(want, 'I cannot look that up.</s>')).toBe(true);
    expect(await passes(want, `Let me look. ${call('lookup_order')}`)).toBe(false);
    expect(await passes(want, '  \n')).toBe(false);
  });

  it("answer passes on text after a tool's result and fails on a second call", async () => {
    const want = item('answer-1', ANSWER, AFTER_RESULT);
    expect(await passes(want, 'Order 8841 has shipped.')).toBe(true);
    expect(await passes(want, call('lookup_order', { orderId: '8841' }))).toBe(false);
  });

  it("refuses as an item an answer item whose last message is not a tool's result", async () => {
    const ran = await scorer<Scored>('behaviour', 'score', [
      [item('answer-2', ANSWER)],
      [line('answer-2', 'Order 8841 has shipped.')],
      MINISTRAL,
      MINISTRAL_STOP,
    ]);
    expect(ran).toEqual({
      ok: false,
      error: "ItemFault: item 1: an answer item's last message is a tool's result, not user",
    });
  });

  it('fails a reply that does not parse, one of 200 calls and one that ended at the cap, whatever the assertion', async () => {
    const want = item('call-5', CALL('get_weather'));
    expect(await passes(want, '[TOOL_CALLS]get_weather[ARGS]{"city": "Par')).toBe(false);
    expect(
      await passes(
        want,
        calls(200, 'get_weather', (i) => ({ city: `city ${String(i)}` })),
      ),
    ).toBe(false);
    expect(await passes(want, call('get_weather'), 'length')).toBe(false);
    const quiet = item('no-call-2', NO_CALL);
    expect(await passes(quiet, 'Sure.[TOOL_CALLS]')).toBe(false);
    expect(await passes(quiet, 'Sure, it is', 'length')).toBe(false);
  });
});

describe("model training: a reply read by the base's profile (R37, A33)", () => {
  const QWEN = { start: '<tool_call>', format: 'tagged-json', end: '</tool_call>' };
  const read = async (text: string, toolCall: object = MINISTRAL, stop: readonly string[] = MINISTRAL_STOP) => {
    const ran = await scorer<{ form: string; text: string; calls: unknown[] }>('replies', 'parse_reply', [
      text,
      toolCall,
      stop,
    ]);
    if (!ran.ok) throw new Error(ran.error);
    return ran.value;
  };

  it('reads the text before the first start, then each call, white space between calls and stop strings after', async () => {
    expect(await read('Checking. [TOOL_CALLS]a[ARGS]{"x": 1} [TOOL_CALLS]b_2[ARGS]{}\n</s>')).toEqual({
      form: 'calls',
      text: 'Checking. ',
      calls: [
        { name: 'a', arguments: { x: 1 } },
        { name: 'b_2', arguments: {} },
      ],
    });
    expect(await read('No call here.</s>')).toEqual({ form: 'no-call', text: 'No call here.</s>', calls: [] });
  });

  it('reads a reply as malformed when what follows the start is not calls in its format and nothing more', async () => {
    const malformed = { form: 'malformed', text: 'So ', calls: [] };
    expect(await read('So [TOOL_CALLS]a[ARGS]{} and then some text')).toEqual(malformed);
    expect(await read('So [TOOL_CALLS]a[ARGS][1, 2]')).toEqual(malformed);
    expect(await read('So [TOOL_CALLS]9a[ARGS]{}')).toEqual(malformed);
    expect(await read('So [TOOL_CALLS]a {"x": 1}')).toEqual(malformed);
    expect(await read('So [TOOL_CALLS]a[ARGS]{"x": NaN}')).toEqual(malformed);
    expect(await read('So [TOOL_CALLS]')).toEqual(malformed);
  });

  it('reads the tagged-json format: one object of name and arguments between the start and the end', async () => {
    expect(await read('<tool_call>\n{"name": "search", "arguments": {"q": "x"}}\n</tool_call>', QWEN, [])).toEqual({
      form: 'calls',
      text: '',
      calls: [{ name: 'search', arguments: { q: 'x' } }],
    });
    const malformed = { form: 'malformed', text: '', calls: [] };
    expect(await read('<tool_call>{"name": "search", "arguments": {}}', QWEN, [])).toEqual(malformed);
    expect(await read('<tool_call>{"name": "search", "arguments": {}, "id": 1}</tool_call>', QWEN, [])).toEqual(
      malformed,
    );
    expect(await read('<tool_call>{"name": "search", "arguments": "q"}</tool_call>', QWEN, [])).toEqual(malformed);
    expect(await read('<tool_call>{"name": "no such", "arguments": {}}</tool_call>', QWEN, [])).toEqual(malformed);
  });

  it("refuses a format outside the scorer's two", async () => {
    const ran = await scorer('replies', 'parse_reply', ['x', { start: '<c>', format: 'xml' }, []]);
    expect(ran).toEqual({
      ok: false,
      error: "ValueError: toolCall.format 'xml' is not one of the scorer's, name[ARGS]json or tagged-json",
    });
  });

  it('reads 200 calls as looped, 199 not, when no name or identical call repeats enough', async () => {
    const spread = (n: number): unknown[] =>
      Array.from({ length: n }, (_, i) => ({ name: `t${String(i % 10)}`, arguments: { i } }));
    const looped = async (c: unknown[]) => scorer<boolean>('replies', 'looped', [c]);
    expect(await looped(spread(200))).toEqual({ ok: true, value: true });
    expect(await looped(spread(199))).toEqual({ ok: true, value: false });
    const same = (n: number): unknown[] => Array.from({ length: n }, () => ({ name: 'a', arguments: { x: 1 } }));
    expect([await looped(same(8)), await looped(same(7))]).toEqual([
      { ok: true, value: true },
      { ok: true, value: false },
    ]);
    const named = (n: number): unknown[] => Array.from({ length: n }, (_, i) => ({ name: 'a', arguments: { i } }));
    expect([await looped(named(24)), await looped(named(23))]).toEqual([
      { ok: true, value: true },
      { ok: true, value: false },
    ]);
  });
});

describe('model training: the behaviour scorer, a set of 10 items (A33, R30)', () => {
  const ITEMS = [
    item('w-01', CALL('get_weather', { equals: { city: 'Paris' } })),
    item('w-02', CALL('search', { contains: { query: 'refund' } })),
    item('w-03', ONE_OF),
    item('w-04', CALL('get_weather', { equals: { city: 'Paris' } })),
    item('w-05', CALL('lookup_order')),
    item('w-06', NO_CALL),
    item('w-07', NO_CALL),
    item('w-08', ANSWER, AFTER_RESULT),
    item('w-09', ANSWER, AFTER_RESULT),
    item('w-10', ANSWER, AFTER_RESULT),
  ];
  const REPLIES = [
    line('w-01', call('get_weather', { city: 'Paris' })),
    line('w-02', call('search', { query: 'refund policy' })),
    line('w-03', call('track_parcel', { parcel: 'P-1' })),
    line('w-04', call('get_weather', { city: 'paris' })),
    line('w-05', '[TOOL_CALLS]lookup_order[ARGS]{oops'),
    line('w-06', 'Hello, how can I help?'),
    line('w-07', 'That is outside what I do.</s>'),
    line('w-08', 'Order 8841 has shipped.'),
    line('w-09', 'It shipped yesterday.'),
    line('w-10', call('lookup_order', { orderId: '8841' })),
  ];

  it('gives 70.0, 60.0, 100.0 and 66.7 for 7 of 10, 3 of 5, 2 of 2 and 2 of 3, each item by position', async () => {
    const ran = await scorer<Scored>('behaviour', 'score', [ITEMS, REPLIES, MINISTRAL, MINISTRAL_STOP]);
    expect(ran).toEqual({
      ok: true,
      value: {
        numbers: { 'pass-pct': 70.0, 'call.pass-pct': 60.0, 'no-call.pass-pct': 100.0, 'answer.pass-pct': 66.7 },
        items: [true, true, true, false, false, true, true, true, true, false].map((passed, i) => ({
          position: i + 1,
          assertion: ['call', 'call', 'one-of', 'call', 'call', 'no-call', 'no-call', 'answer', 'answer', 'answer'][i],
          passed,
        })),
      },
    });
  });

  it('refuses replies that are not one for each item, in order', async () => {
    const short = await scorer<Scored>('behaviour', 'score', [ITEMS, REPLIES.slice(1), MINISTRAL, MINISTRAL_STOP]);
    expect(short).toEqual({ ok: false, error: 'ValueError: 10 items and 9 replies' });
    const swapped = [REPLIES[1], REPLIES[0], ...REPLIES.slice(2)];
    const out = await scorer<Scored>('behaviour', 'score', [ITEMS, swapped, MINISTRAL, MINISTRAL_STOP]);
    expect(out).toEqual({ ok: false, error: 'ValueError: reply 1 is not of item 1' });
  });
});

describe('model training: the written item\'s schema (A33, R30; the build notes\' "A written item")', () => {
  async function fault(it: Json): Promise<string> {
    const ran = await scorer<null>('items', 'check_item', [it, 1]);
    return ran.ok ? 'accepted' : ran.error;
  }

  it("accepts the build notes' item and each form of expect", async () => {
    expect(await fault(item('checkout-0042', ANSWER, AFTER_RESULT))).toBe('accepted');
    expect(
      await fault(item('c-1', CALL('lookup_order', { equals: { orderId: '8841' }, contains: { note: 'refund' } }))),
    ).toBe('accepted');
    expect(await fault(item('c-2', ONE_OF))).toBe('accepted');
    expect(await fault(item('c-3', NO_CALL))).toBe('accepted');
  });

  it('takes an item with no source, which an eval-writer’s carries and a supplied set’s need not, and refuses a source that is not closed', async () => {
    const plain: Json = item('c-1', NO_CALL);
    expect(await fault(Object.fromEntries(Object.entries(plain).filter(([key]) => key !== 'source')))).toBe('accepted');
    expect(await fault({ ...item('c-1', NO_CALL), source: { by: 'eval-writer', target: 'checkout' } })).toBe(
      'ItemFault: item 1: its source has no revises',
    );
  });

  it('refuses a key outside the schema, an id out of pattern, a tool set by name, and an expect of another form', async () => {
    expect(await fault({ ...item('c-1', NO_CALL), note: 'x' })).toBe('ItemFault: item 1: the item holds the key note');
    expect(await fault(item('C_1', NO_CALL))).toBe(
      'ItemFault: item 1: its id does not match ^[a-z0-9][a-z0-9-]{0,63}$',
    );
    expect(await fault({ ...item('c-1', NO_CALL), tools: { toolSet: 'checkout' } })).toBe(
      "ItemFault: item 1: its tools are no list (a tool set by name is a draft's alone)",
    );
    expect(await fault(item('c-1', { type: 'maybe' }))).toBe(
      'ItemFault: item 1: expect.type maybe is none of call, one-of, no-call, answer',
    );
    expect(await fault(item('c-1', { type: 'call', tool: 'search', arguments: { like: {} } }))).toBe(
      'ItemFault: item 1: expect.arguments holds the key like',
    );
  });

  it('refuses more than 16 tools, a tool name out of pattern, no message or 65, and a call item ending on a tool result', async () => {
    const many = Array.from({ length: 17 }, (_, i) => ({ name: `t${String(i)}`, description: '', parameters: {} }));
    expect(await fault({ ...item('c-1', NO_CALL), tools: many })).toBe(
      'ItemFault: item 1: it offers 17 tools, more than 16',
    );
    expect(await fault({ ...item('c-1', NO_CALL), tools: [{ name: '9lives', description: '', parameters: {} }] })).toBe(
      'ItemFault: item 1: tool 1\'s name "9lives" does not match ^[a-zA-Z_]\\w{0,63}$',
    );
    expect(await fault(item('c-1', NO_CALL, []))).toBe('ItemFault: item 1: it holds 0 messages, not 1 to 64');
    const long = Array.from({ length: 65 }, () => USER[0] as Json);
    expect(await fault(item('c-1', NO_CALL, long))).toBe('ItemFault: item 1: it holds 65 messages, not 1 to 64');
    expect(await fault(item('c-1', CALL('search'), AFTER_RESULT))).toBe(
      "ItemFault: item 1: a call item's last message is a user's, not tool",
    );
  });

  it('accepts a line of 262,144 bytes, written compactly, and refuses one of 262,145', async () => {
    // The item's line is 622 bytes with an empty user message; each "x" adds one.
    const sized = (bytes: number): Json => item('c-1', NO_CALL, [{ role: 'user', content: 'x'.repeat(bytes - 622) }]);
    expect(await fault(sized(262_144))).toBe('accepted');
    expect(await fault(sized(262_145))).toBe('ItemFault: item 1: its line is 262145 bytes, more than 262,144');
  });
});

describe('model training: the scorer loads no model (A33, R30)', () => {
  it('imports nothing but the standard library modules json, re and collections, and its own', async () => {
    const dir = join(TRAIN_DIR, 'scorer');
    const files = (await readdir(dir)).filter((f) => f.endsWith('.py')).sort(byCodeUnit);
    expect(files).toEqual([
      '__init__.py',
      'ast_checker.py',
      'behaviour.py',
      'defects.py',
      'function_calling.py',
      'items.py',
      'replies.py',
      'toolgate.py',
    ]);
    const texts = await Promise.all(files.map((f) => readFile(join(dir, f), 'utf8')));
    // An import line's module, its words split on white space: "from .replies import x" gives ".replies", "import
    // json" gives "json"; "imported = 1" is no import.
    const moduleOf = (text: string): string[] =>
      text.split('\n').flatMap((l) => {
        const words = l.trim().split(' ');
        if (words[0] === 'import') return [words[1] ?? ''];
        return words[0] === 'from' && words[2] === 'import' ? [words[1] ?? ''] : [];
      });
    const imported = new Set(texts.flatMap(moduleOf).map((m) => (m.startsWith('.') ? '.' : m)));
    expect([...imported].sort(byCodeUnit)).toEqual(['.', '__future__', 'collections', 'json', 're']);
  });
});
