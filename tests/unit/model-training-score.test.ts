// The `score` block of the model training pack's `train` environment (docs/plans/archive/model-training-team.md R30, R34, R37;
// A37's unit half, the scorer's half; A33's block): the transcripts the director collected tied to the frozen set they
// answer, each reply read by the base's profile with no model, and the kind's numbers. Run by the host's Python 3.14 as
// the daemon runs a job (tests/helpers/model-training-block-run.ts). The request digests of a written set are the
// director's own (`collect.ts` `requestOf` and `requestSha256`), so a line's digest is checked across the two languages.
// Every answer is compared whole; an item is named by its position in a failure and a result, never by its id.

import { createHash } from 'node:crypto';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { byCodeUnit } from '../../src/shared/order.js';
import {
  parseFrozenSet,
  requestOf,
  requestSha256,
  type FrozenItem,
} from '../../images/model-training-director/src/collect.js';
import { cleanUp, JOB, jobCopy, lines, runBlock, type BlockRan } from '../helpers/model-training-block-run.js';
import { MINISTRAL, MINISTRAL_STOP, line as scorerLine, scorer } from '../helpers/model-training-scorer.js';

afterEach(cleanUp);

type Item = Record<string, unknown>;

const TWO = 2;
const THREE = 3;
const FOUR = 4;
const FIVE = 5;
const SEVEN = 7;
const EIGHT = 8;
const TEN = 10;
const SERVED_CAP = 4096;
const SET_JOB = '3333333333333333';
/** The tool names the set's validate-evals job left for defects (R15). */
const SET_TOOLS = JSON.stringify({ tools: ['lookup_order', 'track_parcel'] });
const MODEL = 'job 9f3c2a7b1d4e5f60/model-q8_0.gguf';
const SHA_LENGTH = 64;
const BYTES_AT = 268_435_456;
const PROMPT_TOKENS = 812;
const CAP_MAX = 8192;
const ELEVEN = 11;
const SIX = 6;
const SIXTEEN = 16;
/** The numbers of the written set: 4 of 5 pass, 2 of 3 calls, and its two others. */
const PASS_PCT = 80;
const CALL_PCT = 66.7;
const ALL_PCT = 100;
/** The numbers of the tool-gate fixture: 7 of 11 tool turns, 1 of 11 looped, 2 of 15 replies with text and a call. */
const GATE_SCORE = 63.64;
const GATE_LOOPED = 9.09;
const GATE_TEXT_CALL = 13.33;
/** The six forms of a reply: 2 of 6 pass, 1 of 6 has text and a call. */
const FORMS_SCORE = 33.33;
const FORMS_TEXT_CALL = 16.67;
const HALF = 50;
const TWO_THIRDS = 66.67;
const MIN_SMALL = 0.00005;
const MAX_SMALL = -1.5e-7;
const MAX_BIG = 1e21;
const SUM = 0.1 + 0.2;
const SMALL = 0.0001;
const WHOLE_FLOAT = 2.0;
const NOT_WHOLE_MS = 1.5;
const PRIVATE_USE_KEY = '\uE000';
const UTF8_BAD = 0xff;
const MINISTRAL_ID = 'ministral';
const PROFILE = {
  id: MINISTRAL_ID,
  toolCall: { start: '[TOOL_CALLS]', format: 'name[ARGS]json' },
  stop: ['</s>'],
};
const PACK = { [`bases/${MINISTRAL_ID}.json`]: JSON.stringify(PROFILE) };
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
const range = (n: number, from = 1): number[] => Array.from({ length: n }, (_, i) => i + from);

/** One call of the profile's format, `arguments` written as JSON. */
const call = (name: string, args: Item = {}): string => `[TOOL_CALLS]${name}[ARGS]${JSON.stringify(args)}`;

/** What a test gives `score`: the set as its job left it, the lines, and the arguments by name. */
interface Given {
  readonly kind: string;
  readonly items: readonly Item[];
  /** The transcripts lines, or the transcripts' whole text or bytes. */
  readonly lines: readonly Item[] | string | Uint8Array;
  /** The set job's result.json: this value, or the default, which describes the items. */
  readonly result?: unknown;
  /** The set job's result.json as text, not JSON. */
  readonly resultText?: string;
  readonly setFile?: string | Uint8Array;
  /** The set job's tools.json: this text, the default when absent, or none when null. */
  readonly tools?: string | null;
  readonly pack?: Record<string, string>;
  readonly args?: (at: (p: string) => string) => Item;
  /** Files left out of the job's in/ (a path under it), for a link in its place. */
  readonly drop?: readonly string[];
  /** More files under the job's in/. */
  readonly files?: Record<string, string | Uint8Array>;
  /** Files under the job's in/ of this many bytes, none of them written (a sparse file). */
  readonly sparse?: Record<string, number>;
  readonly links?: Record<string, string>;
}

async function score(g: Given): Promise<BlockRan> {
  const text = Array.isArray(g.lines) ? lines(g.lines as readonly Item[]) : (g.lines as string | Uint8Array);
  const setFile = g.setFile ?? lines(g.items);
  const result = g.result ?? {
    block: 'validate-evals',
    version: '1',
    set: { id: 'select', version: 0, kind: g.kind, items: g.items.length },
  };
  const files: Record<string, string | Uint8Array> = {
    'transcripts.jsonl': text,
    ...Object.fromEntries(
      Object.entries(jobCopy(SET_JOB, { 'set.jsonl': '', 'result.json': g.resultText ?? JSON.stringify(result) })).map(
        ([k, v]) => [`set/${k}`, v],
      ),
    ),
    'set/set.jsonl': setFile,
    ...(g.tools === null ? {} : { 'set/tools.json': g.tools ?? SET_TOOLS }),
    ...g.files,
  };
  for (const path of g.drop ?? []) Reflect.deleteProperty(files, path);
  return runBlock('score', {
    files,
    ...(g.links === undefined ? {} : { links: g.links }),
    ...(g.sparse === undefined ? {} : { sparse: g.sparse }),
    pack: g.pack ?? PACK,
    args: (at) => g.args?.(at) ?? { base: MINISTRAL_ID, set: at('set'), transcripts: at('transcripts.jsonl') },
  });
}

const failed = (ran: BlockRan): readonly [number, readonly string[]] => [ran.code, ran.stderr];
/** `out/<name>` of a run, parsed; null when the block wrote none. */
const outFile = async (ran: BlockRan, name: string): Promise<unknown> => {
  const text = await ran.read(name);
  return text === null ? null : JSON.parse(text);
};

// ---- a written set ----------------------------------------------------------------------------------------------

const TOOLS = ['lookup_order', 'track_parcel'].map((name) => ({
  name,
  description: `the ${name} tool`,
  parameters: { type: 'object', properties: { orderId: { type: 'string' } } },
}));
const ASK = { role: 'user', content: 'Where is order 8841?' };
const RESULT = [
  ASK,
  { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'lookup_order', arguments: { orderId: '8841' } }] },
  { role: 'tool', toolCallId: 'c1', content: '{"status": "shipped"}' },
];
const written = (id: string, expect: Item, messages: readonly Item[] = [ASK]): Item => ({
  id,
  system: 'You are the checkout assistant.',
  tools: TOOLS,
  messages,
  expect,
});
const ITEMS = [
  written('c-1', { type: 'call', tool: 'lookup_order', arguments: { equals: { orderId: '8841' } } }),
  written('c-2', { type: 'call', tool: 'lookup_order' }),
  written('n-1', { type: 'no-call' }),
  written('a-1', { type: 'answer' }, RESULT),
  written('o-1', { type: 'one-of', tools: ['lookup_order', 'track_parcel'] }),
];
/** The digest the director computes of the request it sent for an item. */
const digestOf = (it: Item): string => requestSha256(requestOf(it as unknown as FrozenItem, MODEL));
const COMPLETION_TOKENS = 96;
const MS = 4180;
const reply = (it: Item, text: string, over: Item = {}, finishReason = 'stop', digest = digestOf(it)): Item => ({
  item: it['id'],
  requestSha256: digest,
  answer: { text, toolCalls: [] },
  measurement: { finishReason, promptTokens: PROMPT_TOKENS, completionTokens: COMPLETION_TOKENS, server: THREE },
  ms: MS,
  attempt: 1,
  ...over,
});
const REPLIES = ['[CALL]', 'No idea.', 'Hello there.', 'It shipped.', '[TRACK]'];
const written5 = (): Item[] =>
  ITEMS.map((it, i) =>
    reply(
      it,
      (REPLIES[i] ?? '')
        .replace('[CALL]', call('lookup_order', { orderId: '8841' }))
        .replace('[TRACK]', call('track_parcel')),
      { ms: MS + i, measurement: { finishReason: 'stop', promptTokens: 1, completionTokens: i + TEN, server: 1 } },
    ),
  );

describe('score: a written set (R30, R34)', () => {
  it('scores five items by their assertions, ties the transcripts to the set and copies them', async () => {
    const replies = written5();
    const ran = await score({ kind: 'behaviour', items: ITEMS, lines: replies });
    expect(ran.stderr).toEqual([]);
    expect(ran.result).toEqual({
      block: 'score',
      version: '1',
      given: { set: SET_JOB },
      set: { id: 'select', version: 0, sha256: sha256(lines(ITEMS)), items: FIVE },
      numbers: {
        'behaviour.pass-pct': PASS_PCT,
        'behaviour.call.pass-pct': CALL_PCT,
        'behaviour.no-call.pass-pct': ALL_PCT,
        'behaviour.answer.pass-pct': ALL_PCT,
      },
      positions: {
        passed: [1, 0, 1, 1, 1],
        assertion: [1, 1, THREE, FOUR, TWO],
        tokens: [TEN, TEN + 1, TEN + TWO, TEN + THREE, TEN + FOUR],
        ms: [MS, MS + 1, MS + TWO, MS + THREE, MS + FOUR],
      },
    });
    expect(await ran.read('transcripts.jsonl')).toBe(lines(replies));
  });

  it('takes the lines in any order and scores by the set’s order', async () => {
    const replies = written5().reverse();
    const ran = await score({ kind: 'behaviour', items: ITEMS, lines: replies });
    expect(ran.stderr).toEqual([]);
    expect(ran.result).toMatchObject({
      positions: { passed: [1, 0, 1, 1, 1], ms: [MS, MS + 1, MS + TWO, MS + THREE, MS + FOUR] },
    });
  });

  it('fails an item whose reply is malformed, looped or at the cap, whatever its assertion', async () => {
    const replies = [
      reply(ITEMS[0] as Item, '[TOOL_CALLS]lookup_order[ARGS]{"orderId": "8841"'),
      reply(
        ITEMS[1] as Item,
        range(TEN)
          .map(() => call('lookup_order', { orderId: '1' }))
          .join(''),
      ),
      reply(ITEMS[TWO] as Item, 'Hello there.', {}, 'length'),
      reply(ITEMS[THREE] as Item, 'It shipped.'),
      reply(ITEMS[FOUR] as Item, call('track_parcel')),
    ];
    const ran = await score({ kind: 'behaviour', items: ITEMS, lines: replies });
    expect(ran.result).toMatchObject({ positions: { passed: [0, 0, 0, 1, 1] } });
  });

  it('takes an item with no source, as validate-evals does', async () => {
    const withSource = ITEMS.map((it) => ({ ...it, source: { by: 'eval-writer', target: 'checkout', revises: null } }));
    const ran = await score({
      kind: 'behaviour',
      items: withSource,
      lines: written5().map((l, i) => ({ ...l, requestSha256: digestOf(withSource[i] as Item) })),
    });
    expect(ran.stderr).toEqual([]);
    expect(ran.result).toMatchObject({ numbers: { 'behaviour.pass-pct': PASS_PCT } });
  });

  /** A request whose JSON differs between JSON.stringify and Python's json.dumps (the director's own test's). */
  const ODD = {
    id: 'odd-0001',
    system: 'Café ☕ "quoted" \\ tab\t bell\u0007',
    tools: [
      {
        name: 'weigh',
        description: 'Weighs 😀.',
        parameters: {
          type: 'object',
          properties: {
            [PRIVATE_USE_KEY]: { minimum: MIN_SMALL },
            '😀': { maximum: MAX_SMALL },
            big: { maximum: MAX_BIG },
          },
          ratio: SUM,
          small: SMALL,
          whole: WHOLE_FLOAT,
        },
      },
    ],
    messages: [{ role: 'user', content: 'ü' }],
    expect: { type: 'no-call' },
  };

  it('builds the same digest as the director’s, over text, keys and numbers whose JSON differs', async () => {
    const ran = await score({ kind: 'behaviour', items: [ODD], lines: [reply(ODD, 'Fine.')] });
    expect(ran.stderr).toEqual([]);
    expect(ran.result).toMatchObject({ numbers: { 'behaviour.pass-pct': ALL_PCT } });
  });

  it('sends no tools key for an item that offers none, as the director sends none', async () => {
    const bare = { ...written('b-1', { type: 'no-call' }), tools: [] };
    const ran = await score({ kind: 'behaviour', items: [bare], lines: [reply(bare, 'Fine.')] });
    expect(ran.stderr).toEqual([]);
    expect(ran.result).toMatchObject({ positions: { passed: [1] } });
  });
});

describe('score: what ties the transcripts to the set (R34)', () => {
  const ok = written5;

  it('fails transcripts that lack an item, naming its position and how many more', async () => {
    const some = ok().filter((_, i) => i !== 1 && i !== THREE);
    expect(failed(await score({ kind: 'behaviour', items: ITEMS, lines: some }))).toEqual([
      1,
      ['score: the transcripts lack item 2 of the set, and 1 more'],
    ]);
    const one = ok().slice(0, FOUR);
    expect(failed(await score({ kind: 'behaviour', items: ITEMS, lines: one }))).toEqual([
      1,
      ['score: the transcripts lack item 5 of the set'],
    ]);
  });

  it('fails a line that is of no item of the set, and an item whose line is held twice, naming the lines', async () => {
    const stray = [...ok(), reply(written('x-1', { type: 'no-call' }), 'Hi.')];
    expect(failed(await score({ kind: 'behaviour', items: ITEMS, lines: stray }))).toEqual([
      1,
      ['score: line 6 of the transcripts is of no item of the set'],
    ]);
    const twice = [...ok(), ok()[TWO] as Item];
    expect(failed(await score({ kind: 'behaviour', items: ITEMS, lines: twice }))).toEqual([
      1,
      ['score: line 6 of the transcripts repeats the item of line 3'],
    ]);
  });

  it('fails a line whose requestSha256 is not the digest of the request built again from its item', async () => {
    const wrong = ok().map((l, i) => (i === THREE ? { ...l, requestSha256: 'a'.repeat(SHA_LENGTH) } : l));
    expect(failed(await score({ kind: 'behaviour', items: ITEMS, lines: wrong }))).toEqual([
      1,
      ["score: line 4 of the transcripts has not the digest of item 4's request"],
    ]);
    const other = ok().map((l, i) => (i === 0 ? { ...l, requestSha256: digestOf(ITEMS[THREE] as Item) } : l));
    expect(failed(await score({ kind: 'behaviour', items: ITEMS, lines: other }))).toEqual([
      1,
      ["score: line 1 of the transcripts has not the digest of item 1's request"],
    ]);
  });

  it('digests the request as sent: an item changed since its request was sent is told', async () => {
    const changed = ITEMS.map((it, i) => (i === TWO ? { ...it, system: 'You are another assistant.' } : it));
    expect(failed(await score({ kind: 'behaviour', items: changed, lines: ok() }))).toEqual([
      1,
      ["score: line 3 of the transcripts has not the digest of item 3's request"],
    ]);
  });

  it.each([
    ['is not JSON', 'not json', 'score: line 1 of the transcripts is not JSON'],
    ['is an array', '[]', "score: line 1 of the transcripts is not a collector's line: it is no object"],
    ['names no item', '{}', "score: line 1 of the transcripts is not a collector's line: it names no item"],
    [
      'holds a digest that is not 64 hexadecimal characters',
      JSON.stringify({ ...reply(ITEMS[0] as Item, 'x'), requestSha256: 'ABC' }),
      "score: line 1 of the transcripts is not a collector's line: it has no requestSha256 of 64 lower-case hex characters",
    ],
    [
      'holds an answer with tool calls',
      JSON.stringify({ ...reply(ITEMS[0] as Item, 'x'), answer: { text: 'x', toolCalls: [{}] } }),
      "score: line 1 of the transcripts is not a collector's line: its answer is not a text and no tool calls",
    ],
    [
      'holds a measurement with no finish reason',
      JSON.stringify({
        ...reply(ITEMS[0] as Item, 'x'),
        measurement: { promptTokens: 1, completionTokens: 1, server: 1 },
      }),
      "score: line 1 of the transcripts is not a collector's line: its measurement is not a finish reason, tokens and a server",
    ],
    [
      'holds time that is not whole',
      JSON.stringify({ ...reply(ITEMS[0] as Item, 'x'), ms: NOT_WHOLE_MS }),
      "score: line 1 of the transcripts is not a collector's line: its ms is not a whole number",
    ],
    [
      'holds an attempt of 3',
      JSON.stringify({ ...reply(ITEMS[0] as Item, 'x'), attempt: THREE }),
      "score: line 1 of the transcripts is not a collector's line: its attempt is not 1 or 2",
    ],
    ['holds NaN', '{"ms": NaN}', 'score: line 1 of the transcripts is not JSON'],
  ])('fails a line that %s, naming it', async (_name, text, message) => {
    expect(failed(await score({ kind: 'behaviour', items: ITEMS, lines: text }))).toEqual([1, [message]]);
  });

  const FAULT = "score: line 1 of the transcripts is not a collector's line: ";
  const MEASURED = 'its measurement is not a finish reason, tokens and a server';
  const measured = (over: Item): Item => ({
    measurement: { finishReason: 'stop', promptTokens: 1, completionTokens: 1, server: 1, ...over },
  });
  it.each<[string, Item, string]>([
    ['an item that is empty', { item: '' }, 'it names no item'],
    ['an item that is a number', { item: 1 }, 'it names no item'],
    [
      'a digest of 63 characters',
      { requestSha256: 'a'.repeat(SHA_LENGTH - 1) },
      'it has no requestSha256 of 64 lower-case hex characters',
    ],
    [
      'a digest of 65 characters',
      { requestSha256: 'a'.repeat(SHA_LENGTH + 1) },
      'it has no requestSha256 of 64 lower-case hex characters',
    ],
    [
      'a digest in capitals',
      { requestSha256: 'A'.repeat(SHA_LENGTH) },
      'it has no requestSha256 of 64 lower-case hex characters',
    ],
    [
      'a digest of letters past f',
      { requestSha256: 'g'.repeat(SHA_LENGTH) },
      'it has no requestSha256 of 64 lower-case hex characters',
    ],
    ['a digest that is a number', { requestSha256: 1 }, 'it has no requestSha256 of 64 lower-case hex characters'],
    ['an answer that is no object', { answer: 'x' }, 'its answer is not a text and no tool calls'],
    [
      'an answer text that is a number',
      { answer: { text: 1, toolCalls: [] } },
      'its answer is not a text and no tool calls',
    ],
    ['an answer with no toolCalls', { answer: { text: 'x' } }, 'its answer is not a text and no tool calls'],
    ['a measurement that is no object', { measurement: 'x' }, MEASURED],
    ['an empty finish reason', measured({ finishReason: '' }), MEASURED],
    ['a finish reason that is a number', measured({ finishReason: 1 }), MEASURED],
    ['no prompt tokens', measured({ promptTokens: undefined }), MEASURED],
    ['negative prompt tokens', measured({ promptTokens: -1 }), MEASURED],
    ['prompt tokens that are a boolean', measured({ promptTokens: true }), MEASURED],
    ['no completion tokens', measured({ completionTokens: undefined }), MEASURED],
    ['completion tokens that are not whole', measured({ completionTokens: NOT_WHOLE_MS }), MEASURED],
    ['no server', measured({ server: undefined }), MEASURED],
    ['a server that is text', measured({ server: '1' }), MEASURED],
    ['no ms', { ms: undefined }, 'its ms is not a whole number'],
    ['a negative ms', { ms: -1 }, 'its ms is not a whole number'],
    ['an ms that is a boolean', { ms: true }, 'its ms is not a whole number'],
    ['an attempt of 0', { attempt: 0 }, 'its attempt is not 1 or 2'],
    ['an attempt that is true', { attempt: true }, 'its attempt is not 1 or 2'],
    ['an attempt that is text', { attempt: '1' }, 'its attempt is not 1 or 2'],
    ['no attempt', { attempt: undefined }, 'its attempt is not 1 or 2'],
  ])('fails a line with %s', async (_name, over, fault) => {
    const bad = { ...reply(ITEMS[0] as Item, 'x'), ...over };
    expect(failed(await score({ kind: 'behaviour', items: ITEMS, lines: lines([bad]) }))).toEqual([1, [FAULT + fault]]);
  });

  it('takes a measurement and a time of zero, an attempt of 2, and counts a line past a blank one by its place in the file', async () => {
    const zero = written5().map((l, i) =>
      i === 0
        ? {
            ...l,
            ms: 0,
            attempt: TWO,
            measurement: { finishReason: 'stop', promptTokens: 0, completionTokens: 0, server: 0 },
          }
        : l,
    );
    const ran = await score({ kind: 'behaviour', items: ITEMS, lines: zero });
    expect(ran.result).toMatchObject({
      positions: {
        tokens: [0, TEN + 1, TEN + TWO, TEN + THREE, TEN + FOUR],
        ms: [0, MS + 1, MS + TWO, MS + THREE, MS + FOUR],
      },
    });
    const blank = await score({ kind: 'behaviour', items: ITEMS, lines: `\n\n  \nnot json\n` });
    expect(failed(blank)).toEqual([1, ['score: line 4 of the transcripts is not JSON']]);
    const spaced = await score({
      kind: 'behaviour',
      items: ITEMS,
      lines: lines(written5()).replace('\n', '\n\n'),
    });
    expect(spaced.stderr).toEqual([]);
  });

  it('refuses transcripts that are a link or are not UTF-8, naming them', async () => {
    const link = await score({
      kind: 'behaviour',
      items: ITEMS,
      lines: '',
      drop: ['transcripts.jsonl'],
      files: { 'real.jsonl': lines(ok()) },
      links: { 'transcripts.jsonl': 'real.jsonl' },
    });
    expect(failed(link)).toEqual([1, ['score: the transcripts is not a regular file']]);
    const bytes = await score({ kind: 'behaviour', items: ITEMS, lines: Uint8Array.of(UTF8_BAD) });
    expect(failed(bytes)).toEqual([1, ['score: the transcripts is not UTF-8']]);
  });

  it('names no id and no text of an item in a failure', async () => {
    const some = ok().filter((_, i) => i !== 1);
    const ran = await score({ kind: 'behaviour', items: ITEMS, lines: some });
    const text = ran.stderr.join('');
    expect(
      ['c-1', 'c-2', 'n-1', 'a-1', 'o-1', '8841', 'lookup_order'].filter((fragment) => text.includes(fragment)),
    ).toEqual([]);
  });

  it('takes transcripts of 268,435,456 bytes and refuses one of a byte more', async () => {
    // At the bound the block reads, decodes and scores the file, so it is the lines and then blank padding, written in
    // full, as one buffer and not as the text of it. One byte more is refused from its size alone, before a byte is read
    // (score.py, _read_transcripts), so that file is a sparse one: its size is the whole of what the block looks at.
    const head = Buffer.from(lines(ok()));
    const full = Buffer.alloc(BYTES_AT, ' ');
    head.copy(full);
    const at = await score({ kind: 'behaviour', items: ITEMS, lines: full });
    expect((await stat(join(at.dir, 'in', 'transcripts.jsonl'))).size).toBe(BYTES_AT);
    expect(at.stderr).toEqual([]);
    const over = await score({
      kind: 'behaviour',
      items: ITEMS,
      lines: '',
      drop: ['transcripts.jsonl'],
      sparse: { 'transcripts.jsonl': BYTES_AT + 1 },
    });
    expect(failed(over)).toEqual([
      1,
      [`score: the transcripts are ${String(BYTES_AT + 1)} bytes, over the ${String(BYTES_AT)} a measurement's may be`],
    ]);
  });
});

// ---- a tool-gate set --------------------------------------------------------------------------------------------

const SEARCH = {
  name: 'web_search',
  description: 'Searches the web.',
  inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
};
const gate = (id: string, kind: string, summary: string | null, text = 'Production wrote this.'): Item => ({
  id,
  agentId: 'vera',
  kind,
  request: {
    systemPrompt: 'You are Vera.',
    messages: [{ role: 'user', content: [{ type: 'text', text: `A question for ${id}` }] }],
    tools: [SEARCH],
    maxTokens: CAP_MAX,
  },
  reference: {
    content: text === '' ? [] : [{ type: 'text', text }],
    stopReason: 'end_turn',
    ...(summary === null ? {} : { toolSummary: summary }),
  },
});
/** `JSON.stringify` with the keys of every object sorted, the digest's JSON for this fixture's plain text and integers. */
const sorted = (value: unknown): string =>
  JSON.stringify(value, (_key, v: unknown) =>
    v !== null && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
      : v,
  );
/** The digest the director computes of the request it sent for a tool-gate item, its canonical request made the gateway's (Answered 89). */
const gateDigest = (it: Item): string =>
  requestSha256(requestOf(parseFrozenSet(`${JSON.stringify(it)}\n`, 'tool-gate')[0] as FrozenItem, MODEL));
const gateReply = (it: Item, text: string, finishReason = 'stop'): Item =>
  reply(it, text, {}, finishReason, gateDigest(it));
const SUMMARY = 'tools: web_search(query) → 3 results';
const GOOD = call('web_search', { query: 'weather' });

/** The fixture: 11 tool turns of which 7 pass, a looped one and a malformed one, and 4 more items; 15 in all. */
const TOOL_TURNS = range(ELEVEN).map((n) => gate(`t${String(n)}`, 'tool-turn', SUMMARY));
const EXTRAS = [
  gate('a1', 'answer-turn', null),
  gate('a2', 'answer-turn', null),
  gate('u1', 'answer-turn', null, ''),
  gate('u2', 'tool-turn', null),
];
const GATE = [...TOOL_TURNS, ...EXTRAS];
const GATE_REPLIES = [
  ...range(SEVEN - 1).map(() => GOOD),
  `Sure.${GOOD}`,
  call('other_tool', { query: 'weather' }),
  call('web_search'),
  range(EIGHT)
    .map(() => GOOD)
    .join(''),
  '[TOOL_CALLS]web_search[ARGS]{"query": "weather"',
  'Here is an answer.',
  `Let me check.${GOOD}`,
  'Anything.',
  GOOD,
];
const gateLines = (): Item[] => GATE.map((it, i) => gateReply(it, GATE_REPLIES[i] ?? ''));

describe('score: a tool-gate set (R34, R37; the measures)', () => {
  it('counts the points of the tool turns that match, call with valid arguments and do not loop, and the replies with text and a call', async () => {
    const ran = await score({ kind: 'tool-gate', items: GATE, lines: gateLines() });
    expect(ran.stderr).toEqual([]);
    expect(ran.result).toEqual({
      block: 'score',
      version: '1',
      given: { set: SET_JOB },
      set: { id: 'select', version: 0, sha256: sha256(lines(GATE)), items: GATE.length },
      numbers: {
        'tool-gate.score': GATE_SCORE,
        'tool-gate.looped-pct': GATE_LOOPED,
        'tool-gate.text-with-call-pct': GATE_TEXT_CALL,
      },
      positions: {
        passed: [1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 1, 0, 0, 0],
        assertion: GATE.map(() => 0),
        tokens: GATE.map(() => COMPLETION_TOKENS),
        ms: GATE.map(() => MS),
      },
    });
  });

  it('reads the profile’s calls as R37 does: one call, text with a call, and four forms of malformed or no call', async () => {
    const six = range(SIX).map((n) => gate(`r${String(n)}`, 'tool-turn', 'tools: lookup_order(orderId)'));
    const tool = {
      ...SEARCH,
      name: 'lookup_order',
      inputSchema: { type: 'object', properties: { orderId: { type: 'string' } }, required: ['orderId'] },
    };
    const items = six.map((it) => ({ ...it, request: { ...(it['request'] as Item), tools: [tool] } }));
    const exact = '[TOOL_CALLS]lookup_order[ARGS]{"orderId": "8841"}';
    const texts = [
      exact,
      `Sure.${exact}`,
      '[TOOL_CALLS]lookup_order[ARGS]{"orderId": "8841"',
      `${exact} and then some words`,
      '[TOOL_CALLS]get-order[ARGS]{"orderId": "8841"}',
      'I would look the order up.',
    ];
    const replies = items.map((it, i) => gateReply(it, texts[i] ?? ''));
    const ran = await score({ kind: 'tool-gate', items, lines: replies });
    expect(ran.stderr).toEqual([]);
    expect(ran.result).toMatchObject({
      numbers: {
        'tool-gate.score': FORMS_SCORE,
        'tool-gate.looped-pct': 0,
        'tool-gate.text-with-call-pct': FORMS_TEXT_CALL,
      },
      positions: { passed: [1, 1, 0, 0, 0, 0] },
    });
  });

  it('fails a tool turn whose reply ended at the token cap, and an answer turn too, and counts a looped one in looped-pct', async () => {
    const items = [gate('t1', 'tool-turn', SUMMARY), gate('t2', 'tool-turn', SUMMARY), gate('a1', 'answer-turn', null)];
    const replies = [
      gateReply(items[0] as Item, GOOD, 'length'),
      gateReply(items[1] as Item, GOOD),
      gateReply(items[TWO] as Item, 'Fine.', 'length'),
    ];
    const ran = await score({ kind: 'tool-gate', items, lines: replies });
    expect(ran.result).toMatchObject({
      numbers: { 'tool-gate.score': HALF, 'tool-gate.looped-pct': 0 },
      positions: { passed: [0, 1, 0] },
    });
  });

  it('checks each argument against the schema as the item gave it: required, empty, type, enum and unexpected', async () => {
    const schema = {
      type: 'object',
      properties: {
        query: { type: 'string' },
        n: { type: 'integer' },
        mode: { enum: ['a', 'b'] },
        ok: { type: 'boolean' },
      },
      required: ['query'],
      additionalProperties: false,
    };
    const tool = { ...SEARCH, inputSchema: schema };
    const cases: [string, Item, number][] = [
      ['valid', { query: 'x', n: 1, mode: 'a', ok: true }, 1],
      ['a required key missing', { n: 1 }, 0],
      ['a required key empty', { query: '  ' }, 0],
      ['a required key null', { query: null }, 0],
      ['a number for an integer being a boolean', { query: 'x', n: true }, 0],
      ['a string for an integer', { query: 'x', n: '1' }, 0],
      ['a value outside the enum', { query: 'x', mode: 'c' }, 0],
      ['a key the schema lacks, closed', { query: 'x', extra: 1 }, 0],
    ];
    const withTool = cases.map((_case, i) => {
      const it = gate(`s${String(i)}`, 'tool-turn', SUMMARY);
      return { ...it, request: { ...(it['request'] as Item), tools: [tool] } };
    });
    const replies = withTool.map((it, i) => gateReply(it, call('web_search', (cases[i] as [string, Item, number])[1])));
    const ran = await score({ kind: 'tool-gate', items: withTool, lines: replies });
    expect(ran.stderr).toEqual([]);
    expect(ran.result).toMatchObject({ positions: { passed: cases.map(([, , passed]) => passed) } });
  });

  it('fails a call to a tool the item did not offer, and a schema with a type that is no JSON Schema type, naming the item', async () => {
    const odd = {
      ...gate('t1', 'tool-turn', SUMMARY),
      request: {
        ...(gate('t1', 'tool-turn', SUMMARY)['request'] as Item),
        tools: [{ ...SEARCH, inputSchema: { type: 'object', properties: { query: { type: 'text' } } } }],
      },
    };
    const ran = await score({ kind: 'tool-gate', items: [odd], lines: [gateReply(odd, GOOD)] });
    expect(failed(ran)).toEqual([1, ["score: item 1: a tool's schema holds a type that is not a JSON Schema type"]]);
  });

  it('reads the reference’s summary for the tool called first: a head with arguments, several tools, a head that is none', async () => {
    const summaries: [string, number][] = [
      ['tools: web_search(query="x") → ok; doc_read(path) → ok', 1],
      ['tools: web_search → ok', 1],
      ['tools: WEB_SEARCH(q)', 0],
      ['tools: 9lives(x)', 0],
      ['no tools here', 0],
      ['tools: ', 0],
    ];
    const items = summaries.map(([summary], i) => ({ ...gate(`m${String(i)}`, 'tool-turn', summary) }));
    const replies = items.map((it) => gateReply(it, GOOD));
    const first = [gate('base', 'tool-turn', SUMMARY)];
    const ran = await score({
      kind: 'tool-gate',
      items: [...first, ...items],
      lines: [gateReply(first[0] as Item, GOOD), ...replies],
    });
    expect(ran.stderr).toEqual([]);
    expect(ran.result).toMatchObject({ positions: { passed: [1, ...summaries.map(([, passed]) => passed)] } });
  });

  it('fails a set with no tool turn the reference can score, and an item that is neither a tool turn nor an answer turn', async () => {
    const answers = [gate('a1', 'answer-turn', null)];
    expect(
      failed(await score({ kind: 'tool-gate', items: answers, lines: [gateReply(answers[0] as Item, 'Fine.')] })),
    ).toEqual([
      1,
      ['score: the set holds no tool turn the reference can score, so score and looped-pct have no denominator'],
    ]);
    const other = [gate('o1', 'something', SUMMARY)];
    expect(
      failed(await score({ kind: 'tool-gate', items: other, lines: [gateReply(other[0] as Item, GOOD)] })),
    ).toEqual([1, ['score: item 1 is neither a tool turn nor an answer turn']]);
  });

  it('ties a tool-gate transcripts line to its item’s request in the gateway’s shapes, never the canonical request as it is (Answered 89)', async () => {
    const wrong = GATE.map((it, i) =>
      reply(
        it,
        GATE_REPLIES[i] ?? '',
        {},
        'stop',
        sha256(sorted({ ...(it['request'] as Item), maxTokens: SERVED_CAP })),
      ),
    );
    expect(failed(await score({ kind: 'tool-gate', items: GATE, lines: wrong }))).toEqual([
      1,
      ["score: line 1 of the transcripts has not the digest of item 1's request"],
    ]);
  });
});

// ---- the arguments and the set -----------------------------------------------------------------------------------

describe('score: more of a tool-gate set', () => {
  it('reads each item’s schema from its own request, a tool of the same name in two items with another required key', async () => {
    const tool = (key: string): Item => ({
      ...SEARCH,
      inputSchema: { type: 'object', properties: { [key]: { type: 'string' } }, required: [key] },
    });
    const withTool = (id: string, key: string): Item => {
      const it = gate(id, 'tool-turn', SUMMARY);
      return { ...it, request: { ...(it['request'] as Item), tools: [tool(key)] } };
    };
    const items = [withTool('s1', 'query'), withTool('s2', 'topic')];
    const replies = [
      gateReply(items[0] as Item, call('web_search', { query: 'x' })),
      gateReply(items[1] as Item, call('web_search', { query: 'x' })),
    ];
    const ran = await score({ kind: 'tool-gate', items, lines: replies });
    expect(ran.result).toMatchObject({ numbers: { 'tool-gate.score': HALF }, positions: { passed: [1, 0] } });
  });

  it('judges the first call of a reply of several: its name against the reference and its arguments against the schema', async () => {
    const items = range(FOUR).map((n) => gate(`m${String(n)}`, 'tool-turn', SUMMARY));
    const texts = [
      GOOD + call('other_tool'),
      call('other_tool') + GOOD,
      call('web_search') + GOOD,
      GOOD + call('web_search'),
    ];
    const replies = items.map((it, i) => gateReply(it, texts[i] ?? ''));
    const ran = await score({ kind: 'tool-gate', items, lines: replies });
    expect(ran.result).toMatchObject({
      numbers: { 'tool-gate.score': HALF, 'tool-gate.looped-pct': 0 },
      positions: { passed: [1, 0, 0, 1] },
    });
  });

  it('fails a reply that calls a tool the reference called but the item did not offer', async () => {
    const it = gate('g1', 'tool-turn', 'tools: ghost(x)');
    const ran = await score({
      kind: 'tool-gate',
      items: [it, gate('t1', 'tool-turn', SUMMARY)],
      lines: [gateReply(it, call('ghost', { x: 1 })), gateReply(gate('t1', 'tool-turn', SUMMARY), GOOD)],
    });
    expect(ran.result).toMatchObject({ numbers: { 'tool-gate.score': HALF }, positions: { passed: [0, 1] } });
  });

  it('counts a set of a tool turn, an answer turn that no reference text scores, and one with a blank reference text', async () => {
    const items = [
      gate('t1', 'tool-turn', SUMMARY),
      gate('a1', 'answer-turn', null, '   '),
      gate('a2', 'answer-turn', null),
    ];
    const replies = [
      gateReply(items[0] as Item, GOOD),
      gateReply(items[1] as Item, 'A fine answer.'),
      gateReply(items[TWO] as Item, 'A fine answer.'),
    ];
    const ran = await score({ kind: 'tool-gate', items, lines: replies });
    expect(ran.result).toMatchObject({ numbers: { 'tool-gate.score': ALL_PCT }, positions: { passed: [1, 0, 1] } });
  });

  it('passes an answer turn on text with no call, and fails an empty reply, a blank one and a malformed one', async () => {
    const items = ['a1', 'a2', 'a3', 'a4'].map((id) => gate(id, 'answer-turn', null));
    const texts = ['A fine answer.', '', ' \n ', '[TOOL_CALLS]web_search[ARGS]{"query": 1'];
    const replies = items.map((it, i) => gateReply(it, texts[i] ?? ''));
    const ran = await score({
      kind: 'tool-gate',
      items: [gate('t1', 'tool-turn', SUMMARY), ...items],
      lines: [gateReply(gate('t1', 'tool-turn', SUMMARY), GOOD), ...replies],
    });
    expect(ran.result).toMatchObject({ positions: { passed: [1, 1, 0, 0, 0] } });
  });

  it('does not count white space before a call as text with a call', async () => {
    const items = [gate('t1', 'tool-turn', SUMMARY), gate('t2', 'tool-turn', SUMMARY)];
    const replies = [gateReply(items[0] as Item, ` \n${GOOD}`), gateReply(items[1] as Item, GOOD)];
    const ran = await score({ kind: 'tool-gate', items, lines: replies });
    expect(ran.result).toMatchObject({ numbers: { 'tool-gate.score': ALL_PCT, 'tool-gate.text-with-call-pct': 0 } });
  });

  it('counts the text with a call of an answer turn and of an item the reference cannot score in text-with-call-pct', async () => {
    const items = [
      gate('t1', 'tool-turn', SUMMARY),
      gate('a1', 'answer-turn', null, ''),
      gate('u2', 'tool-turn', null),
    ];
    const replies = [
      gateReply(items[0] as Item, GOOD),
      gateReply(items[1] as Item, `Let me see.${GOOD}`),
      gateReply(items[TWO] as Item, `Let me see.${GOOD}`),
    ];
    const ran = await score({ kind: 'tool-gate', items, lines: replies });
    expect(ran.result).toMatchObject({
      numbers: { 'tool-gate.score': ALL_PCT, 'tool-gate.text-with-call-pct': TWO_THIRDS },
      positions: { passed: [1, 0, 0] },
    });
  });
});

describe('score: the tool-gate scorer’s own functions (A37)', () => {
  const run = async (fn: string, ...args: unknown[]): Promise<unknown> => {
    const ran = await scorer<unknown>('toolgate', fn, args);
    return ran.ok ? ran.value : ran.error;
  };
  const withSummary = (toolSummary: unknown): Item => ({ reference: { toolSummary } });

  it.each<[string, unknown, string[]]>([
    ['a name and its result', 'tools: web_search(query) → 3 results', ['web_search']],
    ['two tools, each with arguments and a result', 'tools: a(x) → ok; b(y) → ok', ['a', 'b']],
    ['two tools with no arguments', 'tools: a; b', ['a', 'b']],
    ['a space before the join', 'tools: a ; b', ['a', 'b']],
    ['a name with a capital, a digit and an underscore', 'tools: A_1', ['A_1']],
    ['arguments across a line', 'tools: a(b\nc)', ['a']],
    ['arguments with a semicolon and no space', 'tools: a(x;y) → ok', ['a']],
    ['a trailing space', 'tools: a ', ['a']],
    ['a leading space', 'tools:  a', ['a']],
    ['a head that starts with a digit', 'tools: a; 9b', []],
    ['an unclosed bracket', 'tools: a(', []],
    ['a name with a space', 'tools: a b', []],
    ['no names', 'tools: ', []],
    ['another start', 'Tools: a', []],
    ['another word', 'tool: a', []],
    ['a null summary', null, []],
    ['a summary of a number', 0, []],
  ])('reads the tools of a summary of %s', async (_name, summary, names) => {
    expect(await run('reference_tools', withSummary(summary))).toEqual(names);
    expect(await run('reference_tools', { reference: null })).toEqual([]);
    expect(await run('reference_tools', {})).toEqual([]);
  });

  it.each<[string, unknown, string]>([
    [
      'two text blocks',
      [
        { type: 'text', text: 'a' },
        { type: 'text', text: 'b' },
      ],
      'a b',
    ],
    [
      'a block of another type',
      [
        { type: 'tool_use', text: 'x' },
        { type: 'text', text: 'y' },
      ],
      'y',
    ],
    ['a text block with no text', [{ type: 'text' }], ''],
    ['a block that is no object', ['x', { type: 'text', text: 'y' }], 'y'],
    ['white space around', [{ type: 'text', text: '  x  ' }], 'x'],
    ['no content', null, ''],
    ['no blocks', [], ''],
  ])('reads the text of a reference of %s', async (_name, content, text) => {
    expect(await run('reference_text', { reference: { content } })).toBe(text);
    expect(await run('reference_text', { reference: null })).toBe('');
    expect(await run('reference_text', {})).toBe('');
  });

  it('reads the schemas of an item’s own tools by name, an item that offers none having none', async () => {
    const tools = [
      { name: 'a', inputSchema: { type: 'object' } },
      { name: 'b' },
      { name: '' },
      'x',
      { inputSchema: {} },
    ];
    expect(await run('schema_map', { request: { tools } })).toEqual({ a: { type: 'object' }, b: {} });
    expect(await run('schema_map', { request: { tools: null } })).toEqual({});
    expect(await run('schema_map', { request: null })).toEqual({});
    expect(await run('schema_map', {})).toEqual({});
  });

  const SCHEMAS = {
    open: {
      properties: {
        query: { type: 'string' },
        n: { type: 'integer' },
        ratio: { type: 'number' },
        ok: { type: 'boolean' },
        list: { type: 'array' },
        obj: { type: 'object' },
        nothing: { type: 'null' },
        either: { type: ['string', 'null'] },
        mode: { enum: ['a', 'b'] },
        free: {},
      },
      required: ['query'],
    },
    closed: { properties: { a: {} }, additionalProperties: false },
    needs: { properties: { v: {} }, required: ['v'] },
    nothing: { properties: { a: { enum: [] } } },
    bare: {},
    odd: { properties: { a: { type: ['text', 'string'] } } },
    first: { properties: { a: { type: ['string', 'text'] } } },
  };
  it.each<[string, string, unknown, boolean]>([
    ['a tool that is not offered', 'ghost', { query: 'x' }, false],
    ['a valid call', 'open', { query: 'x' }, true],
    ['a missing required key', 'open', {}, false],
    ['a required key that is null', 'open', { query: null }, false],
    ['a required key that is empty', 'open', { query: '' }, false],
    ['a required key that is blank', 'open', { query: ' \n' }, false],
    ['an integer', 'open', { query: 'x', n: 1 }, true],
    ['an integer that is a float', 'open', { query: 'x', n: 1.5 }, false],
    ['an integer that is a boolean', 'open', { query: 'x', n: true }, false],
    ['an integer that is text', 'open', { query: 'x', n: '1' }, false],
    ['a number that is a float', 'open', { query: 'x', ratio: 1.5 }, true],
    ['a number that is an integer', 'open', { query: 'x', ratio: 2 }, true],
    ['a number that is a boolean', 'open', { query: 'x', ratio: false }, false],
    ['a boolean', 'open', { query: 'x', ok: true }, true],
    ['a boolean that is a number', 'open', { query: 'x', ok: 1 }, false],
    ['a boolean that is text', 'open', { query: 'x', ok: 'yes' }, false],
    ['an array', 'open', { query: 'x', list: [] }, true],
    ['an array that is an object', 'open', { query: 'x', list: {} }, false],
    ['an object', 'open', { query: 'x', obj: {} }, true],
    ['an object that is an array', 'open', { query: 'x', obj: [] }, false],
    ['a null', 'open', { query: 'x', nothing: null }, true],
    ['a null that is text', 'open', { query: 'x', nothing: 'x' }, false],
    ['either type, its first', 'open', { query: 'x', either: 'x' }, true],
    ['either type, its second', 'open', { query: 'x', either: null }, true],
    ['either type, neither', 'open', { query: 'x', either: 1 }, false],
    ['an enum, a member', 'open', { query: 'x', mode: 'a' }, true],
    ['an enum, another value', 'open', { query: 'x', mode: 'c' }, false],
    ['a key with no type', 'open', { query: 'x', free: [1] }, true],
    ['a key the schema lacks, open', 'open', { query: 'x', extra: 1 }, true],
    ['a key the schema lacks, closed', 'closed', { a: 1, extra: 1 }, false],
    ['a key the schema has, closed', 'closed', { a: 1 }, true],
    ['a required key of null with no type', 'needs', { v: null }, false],
    ['a required key empty with no type', 'needs', { v: '' }, false],
    ['a value of an enum with no members', 'nothing', { a: 1 }, false],
    ['a required key of 0', 'needs', { v: 0 }, true],
    ['a required key of false', 'needs', { v: false }, true],
    ['a required key of an empty list', 'needs', { v: [] }, true],
    ['a schema of nothing, any key', 'bare', { a: 1 }, true],
    ['a type that is matched before an unknown one', 'first', { a: 'x' }, true],
  ])('says of %s whether the call satisfies its schema', async (_name, tool, args, expected) => {
    expect(await run('validate_call', tool, args, SCHEMAS)).toBe(expected);
  });

  it('refuses a schema with a type that is no JSON Schema type, even when the value would not have matched it', async () => {
    const message = "ValueError: a tool's schema holds a type that is not a JSON Schema type";
    expect(await run('validate_call', 'odd', { a: 'x' }, SCHEMAS)).toBe(message);
    expect(await run('validate_call', 'first', { a: 1 }, SCHEMAS)).toBe(message);
  });

  const item = (id: string, kind: string, summary: string | null): Item => gate(id, kind, summary);
  const oneLine = (it: Item, text: string): Item => scorerLine(it['id'] as string, text);
  it('refuses replies that are not one for each item, in order, and an item of no kind', async () => {
    const it = item('t1', 'tool-turn', SUMMARY);
    const two = [it, item('t2', 'tool-turn', SUMMARY)];
    expect(await scorer('toolgate', 'score', [two, [oneLine(it, GOOD)], MINISTRAL, MINISTRAL_STOP])).toEqual({
      ok: false,
      error: 'ValueError: 2 items and 1 replies',
    });
    expect(
      await scorer('toolgate', 'score', [
        two,
        [oneLine(two[1] as Item, GOOD), oneLine(it, GOOD)],
        MINISTRAL,
        MINISTRAL_STOP,
      ]),
    ).toEqual({ ok: false, error: 'ValueError: reply 1 is not of item 1' });
    const odd = item('t3', 'something', SUMMARY);
    expect(await scorer('toolgate', 'score', [[odd], [oneLine(odd, GOOD)], MINISTRAL, MINISTRAL_STOP])).toEqual({
      ok: false,
      error: 'ValueError: item 1 is neither a tool turn nor an answer turn',
    });
  });

  it('answers the numbers and each item’s pass by position, counted from 1', async () => {
    const items = [item('t1', 'tool-turn', SUMMARY), item('t2', 'tool-turn', SUMMARY)];
    const ran = await scorer('toolgate', 'score', [
      items,
      [oneLine(items[0] as Item, GOOD), oneLine(items[1] as Item, 'No call.')],
      MINISTRAL,
      MINISTRAL_STOP,
    ]);
    expect(ran).toEqual({
      ok: true,
      value: {
        numbers: { score: HALF, 'looped-pct': 0, 'text-with-call-pct': 0 },
        items: [
          { position: 1, passed: true },
          { position: TWO, passed: false },
        ],
      },
    });
  });
});

describe('score: its arguments, its profile and its set', () => {
  const good = (): Given => ({ kind: 'behaviour', items: ITEMS, lines: written5() });

  it('refuses an argument it does not take and each one it lacks', async () => {
    expect(
      failed(
        await score({
          ...good(),
          args: (at) => ({ base: MINISTRAL_ID, set: at('set'), transcripts: at('transcripts.jsonl'), colour: 'red' }),
        }),
      ),
    ).toEqual([1, ['score: an argument it does not take: colour']]);
    expect(
      failed(await score({ ...good(), args: (at) => ({ set: at('set'), transcripts: at('transcripts.jsonl') }) })),
    ).toEqual([1, ['score: no base argument']]);
    expect(
      failed(await score({ ...good(), args: (at) => ({ base: MINISTRAL_ID, transcripts: at('transcripts.jsonl') }) })),
    ).toEqual([1, ['score: no set argument']]);
    expect(failed(await score({ ...good(), args: (at) => ({ base: MINISTRAL_ID, set: at('set') }) }))).toEqual([
      1,
      ['score: no transcripts argument'],
    ]);
  });

  it.each([
    ['a base with no profile', {}, 'score: the profile of ministral could not be read as JSON'],
    [
      'a profile that is not an object',
      { 'bases/ministral.json': '[]' },
      'score: the profile of ministral is not an object',
    ],
    [
      'a profile with no toolCall',
      { 'bases/ministral.json': JSON.stringify({ stop: [] }) },
      'score: the profile of ministral has no toolCall',
    ],
    [
      'a toolCall with no start',
      { 'bases/ministral.json': JSON.stringify({ toolCall: { format: 'name[ARGS]json' }, stop: [] }) },
      'score: the toolCall of ministral has no start',
    ],
    [
      'a toolCall of another format',
      { 'bases/ministral.json': JSON.stringify({ toolCall: { start: '<', format: 'xml' }, stop: [] }) },
      'score: the toolCall format of ministral is none of name[ARGS]json, tagged-json',
    ],
    [
      'a tagged-json toolCall with no end',
      { 'bases/ministral.json': JSON.stringify({ toolCall: { start: '<', format: 'tagged-json' }, stop: [] }) },
      'score: the tagged-json toolCall of ministral has no end',
    ],
    [
      'a profile with no stop list',
      { 'bases/ministral.json': JSON.stringify({ toolCall: PROFILE.toolCall }) },
      'score: the profile of ministral has no list of stop strings',
    ],
  ])('refuses %s', async (_name, pack, message) => {
    expect(failed(await score({ ...good(), pack }))).toEqual([1, [message]]);
  });

  it('refuses a base that is no profile’s id', async () => {
    expect(
      failed(
        await score({
          ...good(),
          args: (at) => ({ base: '../x', set: at('set'), transcripts: at('transcripts.jsonl') }),
        }),
      ),
    ).toEqual([1, ["score: ../x is no profile's id"]]);
  });

  it('reads the profile’s tagged-json form, one object between a start and an end', async () => {
    const pack = {
      'bases/ministral.json': JSON.stringify({
        toolCall: { start: '<tool_call>', format: 'tagged-json', end: '</tool_call>' },
        stop: [],
      }),
    };
    const tagged = `<tool_call>${JSON.stringify({ name: 'lookup_order', arguments: { orderId: '8841' } })}</tool_call>`;
    const replies = written5().map((l, i) => (i === 0 ? { ...l, answer: { text: tagged, toolCalls: [] } } : l));
    const ran = await score({ ...good(), lines: replies, pack });
    expect(ran.result).toMatchObject({ positions: { passed: [1, 0, 1, 1, 0] } });
  });

  it.each([
    ['function-calling', 'score: item 1 of the set is not a function-calling item'],
    ['loop-gate', 'score: a loop-gate set is measured by the block measure'],
    ['other', 'score: a other set is no set it scores'],
  ])('refuses a set of the kind %s', async (kind, message) => {
    expect(failed(await score({ kind, items: ITEMS, lines: written5() }))).toEqual([1, [message]]);
  });

  it('refuses a set job that names no set, a set with no set.jsonl, one of another count, a line that is no item', async () => {
    const mute = await score({ ...good(), result: { block: 'validate-evals' } });
    expect(failed(mute)).toEqual([1, ["score: the set job's result.json names no set"]]);
    const count = await score({
      ...good(),
      result: { set: { id: 'select', version: 0, kind: 'behaviour', items: TEN } },
    });
    expect(failed(count)).toEqual([1, ['score: the set holds 5 items, its result says 10']]);
    const broken = await score({ ...good(), setFile: `${lines(ITEMS)}not json\n` });
    expect(failed(broken)).toEqual([1, ['score: line 6 of the set is not JSON']]);
    const noItem = await score({ ...good(), setFile: `${lines(ITEMS.slice(0, FOUR))}[]\n` });
    expect(failed(noItem)).toEqual([1, ['score: line 5 of the set is no item']]);
    const bare = await runBlock('score', {
      files: {
        'transcripts.jsonl': lines(written5()),
        'set/result.json': JSON.stringify({ set: { id: 's', version: 0, kind: 'behaviour', items: FIVE } }),
        'set/job.json': JSON.stringify({ job: SET_JOB }),
      },
      pack: PACK,
      args: (at) => ({ base: MINISTRAL_ID, set: at('set'), transcripts: at('transcripts.jsonl') }),
    });
    expect(failed(bare)).toEqual([1, ['score: the set holds no set.jsonl']]);
  });

  it('refuses an item of the set that is not one of its kind, by position', async () => {
    const odd = ITEMS.map((it, i) => (i === TWO ? { ...it, expect: { type: 'maybe' } } : it));
    expect(failed(await score({ kind: 'behaviour', items: odd, lines: written5() }))).toEqual([
      1,
      ['score: item 3 of the set is not an item of the behaviour schema'],
    ]);
    const gateOdd = [{ id: 'g1', kind: 'tool-turn' }];
    expect(failed(await score({ kind: 'tool-gate', items: gateOdd, lines: [] }))).toEqual([
      1,
      ['score: item 1 of the set is not a tool-gate item'],
    ]);
  });

  it('fails an item that cannot be digested, a lone surrogate or a number that is not finite, naming its position', async () => {
    const lone = ITEMS.map((it, i) => (i === 1 ? { ...it, system: 'half \uD83D' } : it));
    const ran = await score({ kind: 'behaviour', items: lone, lines: written5() });
    expect(failed(ran)).toEqual([1, ['score: item 2 of the set is not an item of the behaviour schema']]);
    const surrogate = {
      ...gate('t1', 'tool-turn', SUMMARY),
      request: { ...(gate('t1', 'tool-turn', SUMMARY)['request'] as Item), systemPrompt: 'half \uD83D' },
    };
    const digested = await score({
      kind: 'tool-gate',
      items: [surrogate],
      lines: [reply(surrogate, GOOD, {}, 'stop', 'a'.repeat(SHA_LENGTH))],
    });
    expect(failed(digested)).toEqual([1, ['score: item 1 of the set cannot be digested']]);
    const infinite = await score({
      kind: 'behaviour',
      items: ITEMS,
      lines: written5(),
      setFile: lines(ITEMS).replace('"orderId":"8841"', '"orderId":1e999'),
    });
    expect(infinite.stderr).toEqual(['score: line 1 of the set is not JSON']);
  });
});

describe('score: the edges of its profile and its set job', () => {
  const good = (): Given => ({ kind: 'behaviour', items: ITEMS, lines: written5() });
  const withProfile = (profile: unknown): Record<string, string> => ({
    [`bases/${MINISTRAL_ID}.json`]: typeof profile === 'string' ? profile : JSON.stringify(profile),
  });
  const MINISTRAL_CALL = PROFILE.toolCall;

  it.each<[string, unknown, string]>([
    ['a profile that is not JSON', 'not json', 'score: the profile of ministral could not be read as JSON'],
    ['a toolCall that is a list', { toolCall: [], stop: [] }, 'score: the profile of ministral has no toolCall'],
    [
      'a start that is empty',
      { toolCall: { ...MINISTRAL_CALL, start: '' }, stop: [] },
      'score: the toolCall of ministral has no start',
    ],
    [
      'a start that is a number',
      { toolCall: { ...MINISTRAL_CALL, start: 1 }, stop: [] },
      'score: the toolCall of ministral has no start',
    ],
    [
      'no format',
      { toolCall: { start: '[TOOL_CALLS]' }, stop: [] },
      'score: the toolCall format of ministral is none of name[ARGS]json, tagged-json',
    ],
    [
      'a tagged-json end that is empty',
      { toolCall: { start: '<', format: 'tagged-json', end: '' }, stop: [] },
      'score: the tagged-json toolCall of ministral has no end',
    ],
    [
      'a tagged-json end that is a number',
      { toolCall: { start: '<', format: 'tagged-json', end: 5 }, stop: [] },
      'score: the tagged-json toolCall of ministral has no end',
    ],
    [
      'a stop that is text',
      { toolCall: MINISTRAL_CALL, stop: '</s>' },
      'score: the profile of ministral has no list of stop strings',
    ],
    [
      'a stop with a number in it',
      { toolCall: MINISTRAL_CALL, stop: ['</s>', 1] },
      'score: the profile of ministral has no list of stop strings',
    ],
  ])('refuses %s', async (_name, profile, message) => {
    expect(failed(await score({ ...good(), pack: withProfile(profile) }))).toEqual([1, [message]]);
  });

  it('takes a profile whose stop list is empty, and a name[ARGS]json call that needs no end', async () => {
    const ran = await score({ ...good(), pack: withProfile({ toolCall: MINISTRAL_CALL, stop: [] }) });
    expect(ran.stderr).toEqual([]);
    expect(ran.result).toMatchObject({ positions: { passed: [1, 0, 1, 1, 1] } });
  });

  it('reads the stop strings after the last call: a reply ending in the profile’s stop passes, one ending in another does not', async () => {
    const stopped = written5().map((l, i) =>
      i === 0 ? { ...l, answer: { text: `${call('lookup_order', { orderId: '8841' })}</s>`, toolCalls: [] } } : l,
    );
    expect(await score({ ...good(), lines: stopped }).then((r) => r.result)).toMatchObject({
      positions: { passed: [1, 0, 1, 1, 1] },
    });
    const other = written5().map((l, i) =>
      i === 0 ? { ...l, answer: { text: `${call('lookup_order', { orderId: '8841' })}<eos>`, toolCalls: [] } } : l,
    );
    expect(await score({ ...good(), lines: other }).then((r) => r.result)).toMatchObject({
      positions: { passed: [0, 0, 1, 1, 1] },
    });
  });

  it.each([
    ['.hidden', "score: .hidden is no profile's id"],
    ['a/b', "score: a/b is no profile's id"],
    ['', "score:  is no profile's id"],
    [5, "score: 5 is no profile's id"],
    [null, "score: None is no profile's id"],
  ])('refuses the base %j as no profile’s id', async (base, message) => {
    expect(
      failed(
        await score({ ...good(), args: (at) => ({ base, set: at('set'), transcripts: at('transcripts.jsonl') }) }),
      ),
    ).toEqual([1, [message]]);
  });

  const SET = { id: 'select', version: 0, kind: 'behaviour', items: FIVE };
  it.each<[string, unknown]>([
    ['a result that is a list', []],
    ['a result with set that is text', { set: 'select' }],
    ['a set with no id', { set: { ...SET, id: undefined } }],
    ['a set id that is a number', { set: { ...SET, id: 1 } }],
    ['a set with no version', { set: { ...SET, version: undefined } }],
    ['a negative set version', { set: { ...SET, version: -1 } }],
    ['a set version that is a boolean', { set: { ...SET, version: true } }],
    ['a set with no kind', { set: { ...SET, kind: undefined } }],
    ['a set kind that is a number', { set: { ...SET, kind: 1 } }],
    ['a set with no items count', { set: { ...SET, items: undefined } }],
    ['an items count that is negative', { set: { ...SET, items: -1 } }],
    ['an items count that is text', { set: { ...SET, items: '5' } }],
  ])('refuses %s', async (_name, result) => {
    expect(failed(await score({ ...good(), result }))).toEqual([1, ["score: the set job's result.json names no set"]]);
  });

  it('takes a set version above 0 and writes it as the set job gave it', async () => {
    const ran = await score({ ...good(), result: { set: { ...SET, id: 'frozen', version: THREE } } });
    expect(ran.result).toMatchObject({ set: { id: 'frozen', version: THREE, items: FIVE } });
  });

  it('refuses a result.json that is not JSON, a set.jsonl that is a link or not UTF-8, and an item with no id', async () => {
    expect(failed(await score({ ...good(), resultText: 'not json' }))).toEqual([
      1,
      ["score: the set job's result.json could not be read as JSON"],
    ]);
    expect(failed(await score({ ...good(), setFile: Uint8Array.of(UTF8_BAD) }))).toEqual([
      1,
      ["score: the set's set.jsonl is not UTF-8"],
    ]);
    const link = await score({
      ...good(),
      drop: ['set/set.jsonl'],
      files: { 'set/real.jsonl': lines(ITEMS) },
      links: { 'set/set.jsonl': 'real.jsonl' },
    });
    expect(failed(link)).toEqual([1, ["score: the set's set.jsonl is not a regular file"]]);
    expect(failed(await score({ ...good(), setFile: `${lines(ITEMS.slice(0, FOUR))}{"x":1}\n` }))).toEqual([
      1,
      ['score: line 5 of the set is no item'],
    ]);
    expect(failed(await score({ ...good(), setFile: `${lines(ITEMS.slice(0, FOUR))}{"id":5}\n` }))).toEqual([
      1,
      ['score: line 5 of the set is no item'],
    ]);
    expect(failed(await score({ ...good(), setFile: `${lines(ITEMS.slice(0, FOUR))}\n\n[1]\n` }))).toEqual([
      1,
      ['score: line 7 of the set is no item'],
    ]);
  });

  it('refuses a result of another count than the lines of the set, in either direction', async () => {
    expect(failed(await score({ ...good(), setFile: lines(ITEMS.slice(0, FOUR)) }))).toEqual([
      1,
      ['score: the set holds 4 items, its result says 5'],
    ]);
  });
});

describe('score: what it writes, and what defects reads of it (R15)', () => {
  it('writes the transcripts, the replies read, the set’s tool names, result.json and job.json, and nothing else', async () => {
    const ran = await score({ kind: 'behaviour', items: ITEMS, lines: written5() });
    expect(ran.code).toBe(0);
    expect(JOB).toHaveLength(SIXTEEN);
    expect((await readdir(ran.out)).sort(byCodeUnit)).toEqual([
      'job.json',
      'reading.json',
      'result.json',
      'tools.json',
      'transcripts.jsonl',
    ]);
  });

  it('writes each reply as the profile reads it, by the set’s position, whatever order the lines came in', async () => {
    const reading = {
      kind: 'behaviour',
      replies: [
        { form: 'calls', first: 'lookup_order', looped: false, atCap: false },
        { form: 'no-call', first: null, looped: false, atCap: false },
        { form: 'no-call', first: null, looped: false, atCap: false },
        { form: 'no-call', first: null, looped: false, atCap: false },
        { form: 'calls', first: 'track_parcel', looped: false, atCap: false },
      ],
    };
    const ran = await score({ kind: 'behaviour', items: ITEMS, lines: written5() });
    expect(await outFile(ran, 'reading.json')).toEqual(reading);
    const reversed = await score({ kind: 'behaviour', items: ITEMS, lines: written5().reverse() });
    expect(await outFile(reversed, 'reading.json')).toEqual(reading);
  });

  it('reads a malformed, a looped and an at-cap reply as such, a looped one’s first call named', async () => {
    const replies = [
      reply(ITEMS[0] as Item, '[TOOL_CALLS]lookup_order[ARGS]{"orderId": "8841"'),
      reply(
        ITEMS[1] as Item,
        range(TEN)
          .map(() => call('lookup_order', { orderId: '1' }))
          .join(''),
      ),
      reply(ITEMS[TWO] as Item, 'Hello there.', {}, 'length'),
      reply(ITEMS[THREE] as Item, 'It shipped.'),
      reply(ITEMS[FOUR] as Item, call('track_parcel'), {}, 'length'),
    ];
    const ran = await score({ kind: 'behaviour', items: ITEMS, lines: replies });
    expect(await outFile(ran, 'reading.json')).toEqual({
      kind: 'behaviour',
      replies: [
        { form: 'malformed', first: null, looped: false, atCap: false },
        { form: 'calls', first: 'lookup_order', looped: true, atCap: false },
        { form: 'no-call', first: null, looped: false, atCap: true },
        { form: 'no-call', first: null, looped: false, atCap: false },
        { form: 'calls', first: 'track_parcel', looped: false, atCap: true },
      ],
    });
  });

  it('copies the set job’s tool names byte for byte, and names a tool-gate set’s kind in its reading', async () => {
    const tools = '{"tools": ["get_weather", "lookup_order"]}';
    const ran = await score({ kind: 'behaviour', items: ITEMS, lines: written5(), tools });
    expect(await ran.read('tools.json')).toBe(tools);
    const gate = await score({ kind: 'tool-gate', items: GATE, lines: gateLines() });
    expect(gate.stderr).toEqual([]);
    const read = (await outFile(gate, 'reading.json')) as { kind: string; replies: readonly Item[] };
    expect(read.kind).toBe('tool-gate');
    expect(read.replies).toHaveLength(GATE.length);
    // The tenth reply calls one tool eight times over (the looped rule); the eleventh is malformed.
    expect([read.replies[EIGHT + 1], read.replies[TEN]]).toEqual([
      { form: 'calls', first: 'web_search', looped: true, atCap: false },
      { form: 'malformed', first: null, looped: false, atCap: false },
    ]);
  });

  it.each([
    ['no tools.json', null, 'score: the set holds no tools.json'],
    ['a tools.json that is not JSON', 'tools', "score: the set's tools.json could not be read as JSON"],
    ['a list with no key', '["lookup_order"]', "score: the set's tools.json is not a sorted list of tool names"],
    ['names out of order', '{"tools": ["b", "a"]}', "score: the set's tools.json is not a sorted list of tool names"],
    ['a name twice', '{"tools": ["a", "a"]}', "score: the set's tools.json is not a sorted list of tool names"],
    [
      'a name that is no tool name',
      '{"tools": ["9a"]}',
      "score: the set's tools.json is not a sorted list of tool names",
    ],
    ['a key of its own', '{"tools": [], "x": 1}', "score: the set's tools.json is not a sorted list of tool names"],
  ])('refuses a set with %s, writing no reading', async (_name, tools, message) => {
    const ran = await score({ kind: 'behaviour', items: ITEMS, lines: written5(), tools });
    expect(failed(ran)).toEqual([1, [message]]);
    expect(await ran.read('reading.json')).toBeNull();
  });

  it('refuses a tools.json that is a link', async () => {
    const ran = await score({
      kind: 'behaviour',
      items: ITEMS,
      lines: written5(),
      tools: null,
      links: { 'set/tools.json': '/etc/hosts' },
    });
    expect(failed(ran)).toEqual([1, ["score: the set's tools.json is not a regular file"]]);
  });
});

// ---- a function-calling set ---------------------------------------------------------------------------------------

/** A function of the benchmark, as `adapt-dataset` writes it: its parameters of the benchmark's Python types. */
const fn = (name: string, properties: Item, required: readonly string[]): Item => ({
  name,
  description: `the ${name} function`,
  parameters: { type: 'dict', properties, required },
});
const FACTORIAL = fn('math_factorial', { number: { type: 'integer' } }, ['number']);
const WEATHER = fn('get_weather', { city: { type: 'string' }, unit: { type: 'string' } }, ['city']);
const CLOCK = fn('get_time', { zone: { type: 'string' } }, ['zone']);
const ROUTE = fn('plan_route', { stops: { type: 'array', items: { type: 'dict' } } }, []);
const asked = (text: string): Item[] => [{ role: 'user', content: text }];
const fc = (id: string, tools: readonly Item[], calls: readonly Item[]): Item => ({
  id,
  tools,
  messages: asked(`Question ${id}`),
  expect: { type: 'calls', calls },
});
const FC_ITEMS = [
  fc('simple-1', [FACTORIAL], [{ tool: 'math_factorial', arguments: { number: [FIVE] } }]),
  fc(
    'multiple-1',
    [WEATHER, CLOCK],
    [{ tool: 'get_weather', arguments: { city: ['New York, NY', 'NYC'], unit: ['celsius', ''] } }],
  ),
  fc(
    'parallel-1',
    [WEATHER],
    [
      { tool: 'get_weather', arguments: { city: ['Boston'], unit: [''] } },
      { tool: 'get_weather', arguments: { city: ['Paris'], unit: [''] } },
    ],
  ),
  fc('simple-2', [FACTORIAL], [{ tool: 'math_factorial', arguments: { number: [FIVE] } }]),
  fc('simple-3', [FACTORIAL], [{ tool: 'math_factorial', arguments: { number: [FIVE] } }]),
  fc(
    'parallel-2',
    [WEATHER],
    [
      { tool: 'get_weather', arguments: { city: ['Boston'], unit: [''] } },
      { tool: 'get_weather', arguments: { city: ['Paris'], unit: [''] } },
    ],
  ),
  fc('simple-4', [FACTORIAL], [{ tool: 'math_factorial', arguments: { number: [FIVE] } }]),
  fc('simple-5', [FACTORIAL], [{ tool: 'math_factorial', arguments: { number: [FIVE] } }]),
  fc('route-1', [ROUTE], [{ tool: 'plan_route', arguments: { stops: [[{ city: ['Austin'] }], ''] } }]),
];
/** The digest the director computes of the request it sent for a function-calling item: no system message (Answered 88). */
const fcDigest = (it: Item): string =>
  requestSha256(requestOf(parseFrozenSet(`${JSON.stringify(it)}\n`, 'function-calling')[0] as FrozenItem, MODEL));
const fcReply = (it: Item, text: string, finishReason = 'stop'): Item =>
  reply(it, text, {}, finishReason, fcDigest(it));
const FC_TEXTS = [
  call('math_factorial', { number: FIVE }),
  call('get_weather', { city: 'new york ny' }),
  `${call('get_weather', { city: 'Paris' })}${call('get_weather', { city: 'boston' })}`,
  'The factorial of 5 is 120.',
  call('math_factorial', { number: '5' }),
  call('get_weather', { city: 'Boston' }),
  '[TOOL_CALLS]math_factorial[ARGS]{',
  call('math_factorial', { number: FIVE }),
  call('plan_route', { stops: [1] }),
];
const fcLines = (): Item[] => FC_ITEMS.map((it, i) => fcReply(it, FC_TEXTS[i] ?? '', i === SEVEN ? 'length' : 'stop'));
const FC_TOOLS = JSON.stringify({ tools: ['get_time', 'get_weather', 'math_factorial', 'plan_route'] });
/** 3 of 9 pass: the simple, the multiple and the parallel out of order. */
const FC_ACCURACY = 33.33;

describe('score: a function-calling set, by the benchmark’s AST checker (R16, R30, Answered 88)', () => {
  it('passes a right call, a multiple item’s call by its standardised string, and a parallel item out of order', async () => {
    const ran = await score({ kind: 'function-calling', items: FC_ITEMS, lines: fcLines(), tools: FC_TOOLS });
    expect(ran.stderr).toEqual([]);
    expect(ran.result).toEqual({
      block: 'score',
      version: '1',
      given: { set: SET_JOB },
      set: { id: 'select', version: 0, sha256: sha256(lines(FC_ITEMS)), items: FC_ITEMS.length },
      numbers: { 'function-calling.accuracy': FC_ACCURACY },
      positions: {
        passed: [1, 1, 1, 0, 0, 0, 0, 0, 0],
        assertion: [0, 0, 0, 0, 0, 0, 0, 0, 0],
        tokens: range(FC_ITEMS.length).map(() => COMPLETION_TOKENS),
        ms: range(FC_ITEMS.length).map(() => MS),
      },
    });
  });

  it('writes each reply’s error type by position: the checker’s, no call, malformed, at the cap, and a raise', async () => {
    const ran = await score({ kind: 'function-calling', items: FC_ITEMS, lines: fcLines(), tools: FC_TOOLS });
    expect(await outFile(ran, 'checks.json')).toEqual({
      errorTypes: [
        null,
        null,
        null,
        'no-call',
        'type_error:simple',
        'parallel_function_checker_no_order:wrong_count',
        'malformed',
        'at-cap',
        'checker-raised:AttributeError',
      ],
    });
  });

  it('fails a call of the wrong function, a missing required parameter, an unexpected one and a missing answer', async () => {
    const items = [FC_ITEMS[0], FC_ITEMS[0], FC_ITEMS[0], FC_ITEMS[1]].map((it, i) => ({
      ...(it as Item),
      id: `x-${String(i)}`,
    }));
    const texts = [
      call('get_time', { zone: 'UTC' }),
      call('math_factorial', {}),
      call('math_factorial', { number: FIVE, base: TWO }),
      call('get_weather', { city: 'Boston' }),
    ];
    const ran = await score({
      kind: 'function-calling',
      items,
      lines: items.map((it, i) => fcReply(it, texts[i] ?? '')),
      tools: FC_TOOLS,
    });
    expect(ran.result).toMatchObject({
      numbers: { 'function-calling.accuracy': 0 },
      positions: { passed: [0, 0, 0, 0] },
    });
    expect(await outFile(ran, 'checks.json')).toEqual({
      errorTypes: [
        'simple_function_checker:wrong_func_name',
        'simple_function_checker:missing_required',
        'simple_function_checker:unexpected_param',
        'value_error:string',
      ],
    });
  });

  it.each([
    [
      'a parameter of a Java type',
      fc(
        'java-1',
        [fn('get_area', { side: { type: 'String' } }, ['side'])],
        [{ tool: 'get_area', arguments: { side: ['2'] } }],
      ),
      'score: item 1 of the set: the parameter side of get_area is of a type the checker does not read: String',
    ],
    [
      'an array with no type for its items',
      fc(
        'array-1',
        [fn('sum_all', { values: { type: 'array' } }, [])],
        [{ tool: 'sum_all', arguments: { values: [[1]] } }],
      ),
      'score: item 1 of the set: the parameter values of sum_all holds items of a type the checker does not read: None',
    ],
    [
      'a tool with no required list',
      fc(
        'bare-1',
        [{ name: 'f', description: 'f', parameters: { type: 'dict', properties: {} } }],
        [{ tool: 'f', arguments: {} }],
      ),
      'score: item 1 of the set: the tool f has no properties and required parameters',
    ],
    [
      'an item that is no function-calling item',
      { ...fc('odd-1', [FACTORIAL], [{ tool: 'math_factorial', arguments: { number: [FIVE] } }]), system: 'x' },
      'score: item 1 of the set is not a function-calling item',
    ],
  ])('refuses a set holding %s, naming the item by its position', async (_name, item, message) => {
    const ran = await score({
      kind: 'function-calling',
      items: [item],
      lines: [reply(item, call('f'), {}, 'stop', 'a'.repeat(SHA_LENGTH))],
      tools: FC_TOOLS,
    });
    expect(failed(ran)).toEqual([1, [message]]);
  });

  it('refuses a line whose digest is a written item’s, a system message before the question (Answered 88)', async () => {
    const item = FC_ITEMS[0] as Item;
    const withSystem = sha256(
      sorted({
        maxTokens: SERVED_CAP,
        messages: [{ role: 'system', content: '' }, ...(item['messages'] as Item[])],
        tools: [{ type: 'function', function: FACTORIAL }],
      }),
    );
    const ran = await score({
      kind: 'function-calling',
      items: [item],
      lines: [reply(item, call('math_factorial', { number: FIVE }), {}, 'stop', withSystem)],
      tools: FC_TOOLS,
    });
    expect(failed(ran)).toEqual([1, ["score: line 1 of the transcripts has not the digest of item 1's request"]]);
  });
});
