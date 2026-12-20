// The `review-data` block of the model training pack's `train` environment (docs/plans/archive/model-training-team.md R13,
// R14; its build notes "The blocks" and "What is copied from the Pico V3 tools"; Answered 46), without a daemon: job.py
// run by the host's Python 3.14 as a job is run. The checks are the Pico V3 gate's (`dataset_review_v3.py` and
// `dataset_review.py` at their snapshot), each failing the job as `--warn-as-block` has it, a row named by its
// position and never by its id. Its negative control — a training file with the earlier model's defect, which fails
// with exactly the figure on record — is a fixture here: the legacy fused rows counted exactly.

import { afterEach, describe, expect, it } from 'vitest';

import { cleanUp, jobCopy, lines, runBlock, type BlockRan } from '../helpers/model-training-block-run.js';

afterEach(cleanUp);

const PARENT = '1111111111111111';
const TWO = 2;
const THREE = 3;
const SEVEN = 7;
/** The positions `from`, `from + 1`, … of `count` rows. */
const range = (from: number, count: number): number[] => Array.from({ length: count }, (_, i) => from + i);
const LONG_PREAMBLE = 201;
const CAP = 600;
const FINAL_WORDS = 40;
const WHOLE_WORDS = 24;
const SHORT_WORDS = 12;
const WORD_CHARS = 5;
/** The turn's final reply, as a row records it under `meta.referenceText`: 199 characters. */
const FINAL = 'word '.repeat(FINAL_WORDS).trim();
const LONG_DANGLING = 'This order was shipped to the address on file and the carrier says it will arrive with';
const SYSTEM = 'You are the support assistant.';

const TOOL = {
  name: 'lookup_order',
  description: 'Find an order.',
  inputSchema: { type: 'object', properties: { orderId: { type: 'string' } }, required: ['orderId'] },
};
type Row = Record<string, unknown>;
const text = (t: string): Row => ({ type: 'text', text: t });
const use = (input: Row = { orderId: '8841' }, id = 'tu-1', name = 'lookup_order'): Row => ({
  type: 'toolUse',
  toolUseId: id,
  name,
  input,
});
const ask: Row = { role: 'user', content: [text('where is order 8841')] };
const called = (input: Row = { orderId: '8841' }): Row => ({ role: 'assistant', content: [use(input)] });
const shipped = (t = 'shipped on 2026-11-01'): Row => ({
  role: 'user',
  content: [{ type: 'toolResult', toolUseId: 'tu-1', content: t }],
});
/** A row: its messages, then its target; the tool the Pico V3 rows offer unless given others. */
const row = (id: string, messages: readonly unknown[], target: readonly unknown[], more: Row = {}): Row => ({
  id,
  systemPrompt: SYSTEM,
  messages,
  tools: [TOOL],
  target: { content: target, stopReason: 'end_turn' },
  ...more,
});
const clean1 = (n: string): Row => row(n, [ask], [use({ orderId: `1${n}` })]);
const clean3 = (n: string): Row => row(n, [ask, called(), shipped()], [text(`Order ${n} shipped on 2026-11-01.`)]);

/** `review-data` of a set of rows. */
const review = (rows: readonly unknown[], more: Record<string, unknown> = {}): Promise<BlockRan> =>
  runBlock('review-data', {
    files: Object.fromEntries(
      Object.entries(jobCopy(PARENT, { 'rows.jsonl': lines(rows) })).map(([k, v]) => [`set/${k}`, v]),
    ),
    args: (at) => ({ set: at('set'), ...more }),
  });

const refused = (checks: string): readonly [number, readonly string[]] => [1, [`review-data: ${checks}`]];

/** The set clean1 and clean3 make, with `bad` for its second row. */
const among = (bad: Row): Row[] => [clean1('a'), bad, clean3('c')];

describe('review-data: a set that passes', () => {
  it('counts the rows it checked, refuses none and writes an empty review', async () => {
    const ran = await review(among(clean3('b')));
    expect([ran.code, ran.stderr]).toEqual([0, []]);
    expect(ran.result).toEqual({
      block: 'review-data',
      version: '1',
      given: { set: PARENT },
      checked: THREE,
      refused: 0,
    });
    expect(JSON.parse((await ran.read('review.json')) ?? 'null')).toEqual({ checked: THREE, findings: [] });
  });
});

const SCHEMA_INTEGER = { type: 'object', properties: { orderId: { type: 'integer' } }, required: ['orderId'] };
const SCHEMA_ENUM = {
  type: 'object',
  properties: { orderId: { type: 'string', enum: ['1', '2'] } },
  required: ['orderId'],
};
const SCHEMA_CLOSED = { ...TOOL.inputSchema, additionalProperties: false };

/** Each check, fired by one row, the second of three: the checks it fires, in the gate's order, with that row. */
const FIRES: readonly [string, Row, readonly string[]][] = [
  [
    'a fused final answer before a call, by the earlier trainer’s own marker',
    row('b', [ask], [text('Done.'), use({ orderId: '1' }, 'tooluse_e2b-9')]),
    ['fused-target', 'text-before-call'],
  ],
  [
    'text before a call, which the base never writes',
    row('b', [ask], [text('Let me look.'), use()]),
    ['text-before-call'],
  ],
  [
    'text of more than 200 characters before a call',
    row('b', [ask], [text('x'.repeat(LONG_PREAMBLE)), use()]),
    ['text-before-call', 'preamble-length'],
  ],
  ['a target cut inside a clause', row('b', [ask], [text('It shipped yesterday and,')]), ['truncated-target']],
  ['a target that ends exactly on a builder’s cap', row('b', [ask], [text('a'.repeat(CAP))]), ['target-cap']],
  [
    'an answer that cites a call whose result is not in the history',
    row('b', [ask, called()], [text('It shipped yesterday.')]),
    ['answer-before-result'],
  ],
  [
    'a stop-family target that calls a tool',
    row('b', [ask], [use()], { meta: { v3Family: 'A' } }),
    ['stop-family-call'],
  ],
  [
    'a target that repeats a call already in its context',
    row('b', [ask, called(), shipped()], [use()]),
    ['identical-repeat'],
  ],
  [
    'a URL of the answer that is not in the tool results',
    row('b', [ask, called(), shipped()], [text('See https://example.com/order for details.')]),
    ['ungrounded-url'],
  ],
  [
    'a figure presented as sourced that is not in the tool results',
    row('b', [ask, called(), shipped()], [text('According to the page, the total is $1,234.')]),
    ['ungrounded-figure'],
  ],
  [
    'a figure that is not in the tool results and not attributed',
    row('b', [ask, called(), shipped()], [text('The total is $1,234.')]),
    ['figure-unverified'],
  ],
  ['a target call with no argument its tool requires', row('b', [ask], [use({})]), ['target-arguments']],
  [
    'a context call with `{}` for a tool that requires an argument',
    row('b', [ask, called({}), shipped()], [text('Order b shipped on 2026-11-01.')]),
    ['context-argument-fidelity', 'context-arguments-valid'],
  ],
  [
    'a context call that is not empty and not valid',
    row('b', [ask, called({ orderId: THREE }), shipped()], [text('Order b shipped on 2026-11-01.')]),
    ['context-arguments-valid'],
  ],
  [
    'a call to a tool the row does not offer',
    row('b', [ask], [use({ orderId: '1' }, 'tu-2', 'refund_order')]),
    ['target-arguments', 'tool-surface'],
  ],
  [
    'an offered tool with no schema type',
    row('b', [ask], [use({ orderId: '1' })], { tools: [{ ...TOOL, inputSchema: {} }] }),
    ['tool-schema-present'],
  ],
  ['a target that repeats one call four times', row('b', [ask], [use(), use(), use(), use()]), ['degenerate-target']],
  ['a row that copies another’s conversation and target', { ...clean1('a'), id: 'b' }, ['duplicate-row']],
  ['a row with nothing in its target', row('b', [ask], []), ['empty-target']],
  ['a row that offers no tool', row('b', [ask], [text('Hello there.')], { tools: [] }), ['no-tool-surface']],
  [
    'a final reply written before a call, whole, by the row’s own record of it',
    row('b', [ask], [text('Done.'), use()], { meta: { referenceText: 'Done.' } }),
    ['fused-target', 'text-before-call'],
  ],
  [
    'the first 100 characters or more of a final reply written before a call',
    row('b', [ask], [text(FINAL.slice(0, WHOLE_WORDS * WORD_CHARS)), use()], { meta: { referenceText: FINAL } }),
    ['fused-target', 'text-before-call', 'truncated-target'],
  ],
  [
    'fewer than 100 characters of a final reply before a call, which is no fusion but is a cut',
    row('b', [ask], [text(FINAL.slice(0, SHORT_WORDS * WORD_CHARS)), use()], { meta: { referenceText: FINAL } }),
    ['text-before-call', 'truncated-target'],
  ],
  [
    'an answer that is the start of the turn’s final reply',
    row('b', [ask, called(), shipped()], [text('Order b shipped on')], {
      meta: { referenceText: 'Order b shipped on 2026-11-01.' },
    }),
    ['truncated-target'],
  ],
  [
    'an answer a builder flagged truncated',
    row('b', [ask, called(), shipped()], [text('Order b shipped.')], { meta: { truncated: true } }),
    ['truncated-target'],
  ],
  [
    'a text of exactly 600 characters before a call with the earlier trainer’s marker, which is a cut',
    row('b', [ask], [text('a'.repeat(CAP)), use({ orderId: '1' }, 'tooluse_e2b-9')]),
    ['fused-target', 'text-before-call', 'truncated-target', 'preamble-length'],
  ],
  [
    'a long answer that ends on a word no sentence ends on',
    row('b', [ask, called(), shipped()], [text(LONG_DANGLING)]),
    ['truncated-target'],
  ],
  ['an empty target after a call whose result is not in the history', row('b', [ask, called()], []), ['empty-target']],
  [
    'a stop-family target by the turn kind alone',
    row('b', [ask], [use()], { meta: { kind: 'answer-turn' } }),
    ['stop-family-call'],
  ],
  [
    'a URL in an answer of family A with no tool result',
    row('b', [ask], [text('See https://example.com/order for details.')], { meta: { v3Family: 'A' } }),
    ['ungrounded-url'],
  ],
  [
    'a call to a tool the row does not offer, in the context',
    row(
      'b',
      [ask, { role: 'assistant', content: [use({ orderId: '1' }, 'tu-2', 'refund_order')] }, shipped()],
      [text('Order b shipped on 2026-11-01.')],
    ),
    ['context-arguments-valid', 'tool-surface'],
  ],
  ['a call whose required argument is empty', row('b', [ask], [use({ orderId: '' })]), ['target-arguments']],
  [
    'a call whose argument is of another type, a boolean for an integer',
    row('b', [ask], [use({ orderId: true })], { tools: [{ ...TOOL, inputSchema: SCHEMA_INTEGER }] }),
    ['target-arguments'],
  ],
  [
    'a call whose argument is none of the values its schema allows',
    row('b', [ask], [use({ orderId: '3' })], { tools: [{ ...TOOL, inputSchema: SCHEMA_ENUM }] }),
    ['target-arguments'],
  ],
  [
    'a call with an argument a closed schema does not have',
    row('b', [ask], [use({ orderId: '1', colour: 'red' })], { tools: [{ ...TOOL, inputSchema: SCHEMA_CLOSED }] }),
    ['target-arguments'],
  ],
];

/** Rows a check of the gate lets through, as it does: the same shapes the checks above refuse, with what excuses them. */
const PASSES: readonly [string, Row][] = [
  [
    'an answer that is the turn’s final reply, as the row records it',
    row('b', [ask, called(), shipped()], [text('Order b shipped on 2026-11-01.')], {
      meta: { referenceText: 'Order b shipped on 2026-11-01.' },
    }),
  ],
  [
    'a short question that ends on a preposition',
    row('b', [ask, called(), shipped()], [text('what does this refer to')]),
  ],
  ['a blank text before a call', row('b', [ask], [text('  '), use({ orderId: '1b' })])],
  [
    'a target call with an argument its tool lacks, the schema being open',
    row('b', [ask], [use({ orderId: '1', colour: 'red' })]),
  ],
  [
    'a repeated call marked as one in family E',
    row('b', [ask, called(), shipped()], [use()], { meta: { v3Family: 'E' } }),
  ],
  [
    'a repeated call the reviewer allowed',
    row('b', [ask, called(), shipped()], [use()], { meta: { allowRepeat: true } }),
  ],
  [
    'a repeated call a review allowed',
    row('b', [ask, called(), shipped()], [use()], { meta: { review: { repeatAllowed: true } } }),
  ],
  [
    'an answer in a stop family that makes no call',
    row('b', [ask, called(), shipped()], [text('Order b shipped on 2026-11-01.')], { meta: { v3Family: 'A' } }),
  ],
  [
    'a URL in an answer with no tool result and no family',
    row('b', [ask], [text('See https://example.com/order for details.')]),
  ],
  [
    'a URL the row says is an outside citation',
    row('b', [ask, called(), shipped()], [text('See https://example.com/order for details.')], {
      meta: { allowExternalCitations: true },
    }),
  ],
  [
    'a URL the tool result holds',
    row(
      'b',
      [ask, called(), shipped('see https://example.com/order')],
      [text('See https://example.com/order for details.')],
    ),
  ],
  ['a figure in an answer with no tool result', row('b', [ask], [text('The total is $1,234.')])],
  [
    'a figure the tool result holds',
    row('b', [ask, called(), shipped('total $1,234')], [text('According to the page, the total is $1,234.')]),
  ],
];

describe('review-data: each check of the gate fails the job, naming the row by its position', () => {
  it.each(FIRES.filter(([, , checks]) => checks.length > 0))('refuses %s', async (_what, bad, checks) => {
    const ran = await review(among(bad));
    const named = checks.map((c) => `${c} (row 2)`).join(', ');
    const n = checks.length === 1 ? '1 check' : `${String(checks.length)} checks`;
    expect([ran.code, ran.stderr, ran.result]).toEqual([...refused(`1 row is refused by ${n}: ${named}`), null]);
    const review1 = JSON.parse((await ran.read('review.json')) ?? 'null') as {
      findings: { check: string; rows: number[] }[];
    };
    expect(review1.findings.map((f) => [f.check, f.rows])).toEqual(checks.map((c) => [c, [TWO]]));
  });

  it.each(PASSES)('lets pass %s', async (_what, good) => {
    const ran = await review(among(good));
    expect([ran.code, ran.stderr]).toEqual([0, []]);
  });

  it('lets a call to a tool that takes nothing be made with `{}`', async () => {
    const bare = { name: 'now', description: 'The time.', inputSchema: { type: 'object' } };
    const zero = row(
      'z',
      [ask, { role: 'assistant', content: [use({}, 'tu-1', 'now')] }, shipped()],
      [text('It is noon.')],
      {
        tools: [bare],
      },
    );
    expect((await review([clean1('a'), zero, clean3('c')])).code).toBe(0);
  });

  it('takes two rows of one agent, case and turn with one target for a duplicate, whatever else they say', async () => {
    const identity = { meta: { agentId: 'x', caseId: 'c', turnIndex: 0 } };
    const first = { ...clean1('a'), ...identity };
    const other = row('b', [{ role: 'user', content: [text('another question')] }], [use({ orderId: '1a' })], identity);
    const ran = await review([first, other, clean3('c')]);
    expect([ran.code, ran.stderr]).toEqual(refused('1 row is refused by 1 check: duplicate-row (row 2)'));
    const later = { ...other, meta: { agentId: 'x', caseId: 'c', turnIndex: 1 } };
    expect((await review([first, later, clean3('c')])).code).toBe(0);
  });
});

describe('review-data: the negative control, and what the failure says', () => {
  it('finds exactly the legacy fused targets of a file that holds them, and only those', async () => {
    const fused = (n: number): Row =>
      row(`f${String(n)}`, [ask], [text('Done.'), use({ orderId: String(n) }, `tooluse_e2b-${String(n)}`)]);
    const seven = Array.from({ length: SEVEN }, (_, i) => fused(i + 1));
    const ran = await review([clean1('a'), ...seven, clean3('c')]);
    const found = JSON.parse((await ran.read('review.json')) ?? 'null') as {
      findings: { check: string; count: number; rows: number[] }[];
    };
    expect(found.findings[0]).toEqual({ check: 'fused-target', count: SEVEN, rows: range(TWO, SEVEN) });
    expect(ran.code).toBe(1);
  });

  it('names at most five rows of a check and counts the rest, and never an id or what a row says', async () => {
    const many = Array.from({ length: SEVEN }, (_, i) =>
      row(
        `secret-${String(i)}`,
        [{ role: 'user', content: [text(`question ${String(i)}`)] }],
        [text('Let me look.'), use()],
      ),
    );
    const ran = await review(many);
    expect(ran.stderr).toEqual([
      'review-data: 7 rows are refused by 1 check: text-before-call (rows 1, 2, 3, 4, 5, and 2 more)',
    ]);
    expect(ran.stderr.join('\n')).not.toContain('secret');
    const written = await ran.read('review.json');
    expect(written).not.toContain('secret');
    expect(JSON.parse(written ?? 'null')).toEqual({
      checked: SEVEN,
      findings: [{ check: 'text-before-call', count: SEVEN, rows: range(1, SEVEN) }],
    });
  });

  it('refuses a tool schema of a type it does not know, naming the row and not the type', async () => {
    const odd = row('b', [ask], [use()], {
      tools: [{ ...TOOL, inputSchema: { type: 'object', properties: { orderId: { type: 'colour-of-order' } } } }],
    });
    const ran = await review(among(odd));
    expect([ran.code, ran.stderr]).toEqual([
      1,
      ['review-data: row 2 offers a tool whose schema has a type the review does not know'],
    ]);
  });

  it('refuses a set that is not there, no set, and an argument it does not take', async () => {
    const extra = await review([clean1('a')], { colour: 'red' });
    expect([extra.code, extra.stderr]).toEqual([1, ['review-data: an argument it does not take: colour']]);
    const none = await runBlock('review-data', { args: () => ({}) });
    expect([none.code, none.stderr]).toEqual([1, ['review-data: no set argument']]);
    const empty = await runBlock('review-data', {
      files: { 'set/job.json': '{"job": "1111111111111111"}' },
      args: (at) => ({ set: at('set') }),
    });
    expect([empty.code, empty.stderr]).toEqual([1, ['review-data: the set holds no rows.jsonl']]);
  });
});
