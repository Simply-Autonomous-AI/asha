// The director's collection of a served reading (docs/plans/archive/model-training-team.md R34, R37; A37's collector half),
// against a fake gateway that answers as the daemon's measurement call does and a fake clock. No container, no daemon,
// no model.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  servedKind,
  checkSetFile,
  chunkItems,
  chunksOf,
  collectChunk,
  collectedEvent,
  parseFrozenSet,
  reentry,
  requestOf,
  requestSha256,
  SERVED_TOKEN_CAP,
  transcriptsText,
  type FrozenItem,
} from '../../images/model-training-director/src/collect.js';
import { parseLedger } from '../../images/model-training-director/src/ledger.js';
import type { ModelClient } from '../../src/agent-sdk/index.js';
import type { ChatRequest, ChatResponse } from '../../src/shared/protocol.js';
import { hostPython314 } from '../helpers/host-platform.js';

/** The interpreter of the `train` environment's Python (model-training-team R30), that `score` runs under. */
const PYTHON = hostPython314();

const TRAIN_DIR = join(import.meta.dirname, '..', '..', 'modules', 'model_training', 'python', 'train');
const T0 = Date.parse('2026-11-26T10:00:00.000Z');
const MODEL = 'job 9f3c2a7b1d4e5f60/model-q8_0.gguf';

/** Item n of a fixture set: a system prompt, one tool, and a user message. */
function item(n: number): FrozenItem {
  return {
    id: `checkout-${String(n).padStart(4, '0')}`,
    system: 'You are the checkout assistant.',
    tools: [
      {
        name: 'lookup_order',
        description: 'Looks an order up.',
        parameters: { type: 'object', properties: { orderId: { type: 'string' } }, required: ['orderId'] },
      },
    ],
    messages: [{ role: 'user', content: `Where is order ${String(8800 + n)}?` }],
  };
}
const TEN = Array.from({ length: 10 }, (_, i) => item(i + 1));

/** One planned answer of the fake: after `ms`, ok with `text` (and `server`, `finishReason`), or a failure. */
type Plan =
  | { readonly ms: number; readonly text: string; readonly server?: number; readonly finishReason?: string }
  | { readonly ms: number; readonly fail: ChatResponse & { ok: false } };

/** A gateway whose answers come in order from `plans` (the last repeated), moving the clock by each one's `ms`. */
class FakeGateway implements ModelClient {
  now = T0;
  readonly requests: ChatRequest[] = [];
  inFlight = 0;
  mostInFlight = 0;
  private next = 0;
  constructor(private readonly plans: readonly Plan[]) {}
  readonly clock = (): number => this.now;
  async chat(request: ChatRequest): Promise<ChatResponse> {
    this.requests.push(request);
    this.inFlight += 1;
    this.mostInFlight = Math.max(this.mostInFlight, this.inFlight);
    const plan = this.plans[Math.min(this.next, this.plans.length - 1)] as Plan;
    this.next += 1;
    await Promise.resolve();
    this.now += plan.ms;
    this.inFlight -= 1;
    if ('fail' in plan) return plan.fail;
    return {
      ok: true,
      text: plan.text,
      toolCalls: [],
      measurement: {
        finishReason: plan.finishReason ?? 'stop',
        promptTokens: 812,
        completionTokens: 96,
        server: plan.server ?? 3,
      },
    };
  }
}

const CALL = '[TOOL_CALLS]lookup_order[ARGS]{"orderId": "8841"}';
const ok = (ms = 1_000): Plan => ({ ms, text: CALL });
const timeout: Plan = { ms: 330_000, fail: { ok: false, reason: 'timeout', detail: 'no answer in 330000 ms' } };

const chunk = (gateway: FakeGateway, items: readonly FrozenItem[], from = 1, to = items.length) =>
  collectChunk({ gateway, clock: gateway.clock, set: 'select.0', items, from, to, model: MODEL, server: 3 });

describe('model training collect: a chunk is sized so that every call sent twice still ends in time (R34, A37)', () => {
  it('holds 392 items at a chatTimeoutMs of 330,000 and 72 at 1,800,000', () => {
    expect(chunkItems(330_000)).toBe(392);
    expect(chunkItems(1_800_000)).toBe(72);
    // 72 × 2 × 1,800,000 is 259,200,000, the largest job bound, inside the director's messageTimeoutMs of 262,800,000
    // (R25); at the edge of a 73rd item, 73 × 2 × 1,775,342 is 259,199,932 and 73 × 2 × 1,775,343 is 259,200,078.
    expect(chunkItems(1_775_343)).toBe(72);
    expect(chunkItems(1_775_342)).toBe(73);
  });

  it('makes 2,000 items 6 chunks of at most 392 at 330,000 ms', () => {
    expect(chunksOf(2_000, 330_000)).toEqual([
      { chunk: 1, of: 6, from: 1, to: 392 },
      { chunk: 2, of: 6, from: 393, to: 784 },
      { chunk: 3, of: 6, from: 785, to: 1_176 },
      { chunk: 4, of: 6, from: 1_177, to: 1_568 },
      { chunk: 5, of: 6, from: 1_569, to: 1_960 },
      { chunk: 6, of: 6, from: 1_961, to: 2_000 },
    ]);
    expect(chunksOf(10, 330_000)).toEqual([{ chunk: 1, of: 1, from: 1, to: 10 }]);
  });

  it('refuses a chatTimeoutMs that leaves no item, and a set of no items', () => {
    expect(() => chunkItems(129_600_001)).toThrow('chatTimeoutMs 129600001 leaves no item in a chunk');
    expect(() => chunksOf(0, 330_000)).toThrow('a served set of 0 items');
  });
});

describe("model training collect: the set's file is the frozen set's (R2, R34, A37)", () => {
  const text = TEN.map((i) => JSON.stringify(i)).join('\n') + '\n';
  const bytes = Buffer.from(text);
  const sha = createHash('sha256').update(bytes).digest('hex');

  it("sends nothing from a file whose sha256 is not the frozen set's, ending stopped: held-out set changed", () => {
    expect(checkSetFile(bytes, sha)).toEqual({ ok: true });
    const changed = Buffer.from(text.replace('8801', '8802'));
    const changedSha = createHash('sha256').update(changed).digest('hex');
    expect(changedSha).not.toBe(sha);
    expect(checkSetFile(changed, sha)).toEqual({
      ok: false,
      result: 'stopped: held-out set changed',
      detail: `the space measure's copy of the set is not ${sha}: it is ${changedSha}`,
    });
  });

  it('reads the items of a frozen set, line by line', () => {
    expect(parseFrozenSet(text, 'behaviour')).toEqual(TEN);
    expect(() => parseFrozenSet('{"id": "a"}\n', 'behaviour')).toThrow(
      'line 1 of the frozen set is not an item: it is not a behaviour item',
    );
    expect(() => parseFrozenSet('not json\n', 'behaviour')).toThrow('line 1 of the frozen set is not JSON');
  });
});

describe("model training collect: each request is the item's, byte for byte (R34, R37, A37)", () => {
  it("sends the item's system prompt, tools and messages, maxTokens 4,096 and the model, and no other field", () => {
    const request = requestOf(item(1), MODEL);
    expect(SERVED_TOKEN_CAP).toBe(4_096);
    expect(Object.keys(request).sort((a, b) => a.localeCompare(b))).toEqual([
      'maxTokens',
      'messages',
      'model',
      'tools',
    ]);
    expect(request).toEqual({
      model: MODEL,
      maxTokens: 4_096,
      messages: [
        { role: 'system', content: 'You are the checkout assistant.' },
        { role: 'user', content: 'Where is order 8801?' },
      ],
      tools: [{ type: 'function', function: item(1).tools[0] }],
    });
  });

  it('leaves tools out for an item that offers none', () => {
    expect(Object.keys(requestOf({ ...item(1), tools: [] }, MODEL)).sort((a, b) => a.localeCompare(b))).toEqual([
      'maxTokens',
      'messages',
      'model',
    ]);
  });

  it('digests maxTokens, messages and tools as sorted JSON with no white space, never the model', () => {
    const request = requestOf(item(1), MODEL);
    const canonical =
      '{"maxTokens":4096,"messages":[{"content":"You are the checkout assistant.","role":"system"},' +
      '{"content":"Where is order 8801?","role":"user"}],"tools":[{"function":{"description":"Looks an order up.",' +
      '"name":"lookup_order","parameters":{"properties":{"orderId":{"type":"string"}},"required":["orderId"],' +
      '"type":"object"}},"type":"function"}]}';
    expect(requestSha256(request)).toBe(createHash('sha256').update(canonical).digest('hex'));
    expect(requestSha256(requestOf(item(1), 'job 0000000000000000/model-q8_0.gguf'))).toBe(requestSha256(request));
  });

  /**
   * A request whose JSON differs between JSON.stringify and Python's json.dumps: raw UTF-8 text, a key past U+FFFF
   * (UTF-16 order puts it before U+E000, code-point order after), a control character, numbers under 1e-4 (ECMAScript
   * writes 0.00005, Python 5e-05) and an integral number of 1e21 (ECMAScript writes 1e+21).
   */
  const ODD: FrozenItem = {
    id: 'odd-0001',
    system: 'Café ☕ "quoted" \\ tab\t bell\u0007',
    tools: [
      {
        name: 'weigh',
        description: 'Weighs 😀.',
        parameters: {
          type: 'object',
          properties: { '\uE000': { minimum: 0.00005 }, '😀': { maximum: -1.5e-7 }, big: { maximum: 1e21 } },
          ratio: 0.1 + 0.2,
          small: 0.0001,
        },
      },
    ],
    messages: [{ role: 'user', content: 'ü' }],
  };
  const ODD_SHA256 = '041b5f999058a94e3d7c4d5caa22c0ff60b3b199d34b59bfda568c19849d4c9d';

  it("digests as Python's json.dumps(sort_keys=True, separators=(',', ':'), ensure_ascii=False) in UTF-8", () => {
    expect(requestSha256(requestOf(ODD, MODEL))).toBe(ODD_SHA256);
  });

  it('gives the digest that Python computes from the same request, read as score reads a frozen item', () => {
    const { maxTokens, messages, tools } = requestOf(ODD, MODEL);
    const code = [
      'import hashlib, json, sys',
      'def num(s):',
      '    f = float(s)',
      '    return int(f) if f.is_integer() else f',
      'o = json.loads(sys.stdin.read(), parse_float=num)',
      "t = json.dumps(o, sort_keys=True, separators=(',', ':'), ensure_ascii=False)",
      "print(hashlib.sha256(t.encode('utf-8')).hexdigest())",
    ].join('\n');
    const run = spawnSync(PYTHON, ['-I', '-B', '-c', code], {
      input: JSON.stringify({ maxTokens, messages, tools }),
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(run.error).toBeUndefined();
    expect(run.stderr).toBe('');
    expect(run.stdout).toBe(`${ODD_SHA256}\n`);
  });

  it('refuses a request holding a lone surrogate, which no UTF-8 holds, and a number that is not finite', () => {
    expect(() => requestSha256(requestOf({ ...ODD, system: 'half \uD83D' }, MODEL))).toThrow(
      'requestSha256: a string holds a lone surrogate, which UTF-8 cannot hold',
    );
    expect(() => requestSha256({ ...requestOf(ODD, MODEL), maxTokens: Number.NaN })).toThrow(
      'requestSha256: NaN is not a JSON number',
    );
  });
});

describe('model training collect: one chunk of a collection (R34, A37)', () => {
  it('sends one call at a time, in the set order, and writes 10 lines with each request sha256', async () => {
    const gateway = new FakeGateway([ok()]);
    const outcome = await chunk(gateway, TEN);
    expect(gateway.mostInFlight).toBe(1);
    expect(gateway.requests).toEqual(
      TEN.map((i) => ({
        model: MODEL,
        maxTokens: 4_096,
        messages: [{ role: 'system', content: 'You are the checkout assistant.' }, ...i.messages],
        tools: [{ type: 'function', function: i.tools[0] }],
      })),
    );
    expect(outcome).toEqual({
      ok: true,
      retried: 0,
      seconds: 10,
      lines: TEN.map((i) => ({
        item: i.id,
        requestSha256: requestSha256(requestOf(i, MODEL)),
        answer: { text: CALL, toolCalls: [] },
        measurement: { finishReason: 'stop', promptTokens: 812, completionTokens: 96, server: 3 },
        ms: 1_000,
        attempt: 1,
      })),
    });
    if (!outcome.ok) throw new Error('unreachable');
    const written = transcriptsText(outcome.lines);
    expect(written.split('\n')).toHaveLength(11);
    expect(written.endsWith('\n')).toBe(true);
    expect(JSON.parse(written.split('\n')[0] as string)).toEqual(outcome.lines[0]);
  });

  it('sends an item whose call fails once again and keeps its second answer', async () => {
    const gateway = new FakeGateway([ok(), timeout, ok(2_000), ok()]);
    const outcome = await chunk(gateway, TEN.slice(0, 3));
    expect(gateway.requests).toHaveLength(4);
    expect(gateway.requests[1]).toEqual(gateway.requests[2]);
    expect(outcome.ok && outcome.lines.map((l) => [l.item, l.attempt, l.ms])).toEqual([
      ['checkout-0001', 1, 1_000],
      ['checkout-0002', 2, 2_000],
      ['checkout-0003', 1, 1_000],
    ]);
    expect(outcome.ok && outcome.retried).toBe(1);
  });

  it('ends stopped: block collect failed (select.0 item 7: timeout) when one fails twice, sending nothing after', async () => {
    const gateway = new FakeGateway([ok(), ok(), ok(), ok(), ok(), ok(), timeout, timeout, ok()]);
    const outcome = await chunk(gateway, TEN);
    expect(outcome).toEqual({
      ok: false,
      void: false,
      result: 'stopped: block collect failed (select.0 item 7: timeout)',
      detail: 'item 7 (checkout-0007) failed twice: timeout: no answer in 330000 ms',
    });
    expect(gateway.requests).toHaveLength(8);
  });

  it('ends stopped: insufficient resources on a refusal for memory, and sends it no second time', async () => {
    const refused: Plan = {
      ms: 10,
      fail: { ok: false, reason: 'insufficient_resources', detail: 'run model needs 17.9 GiB and 4 GiB is free' },
    };
    const gateway = new FakeGateway([ok(), refused, ok()]);
    expect(await chunk(gateway, TEN)).toEqual({
      ok: false,
      void: false,
      result: 'stopped: insufficient resources',
      detail: 'run model needs 17.9 GiB and 4 GiB is free',
    });
    expect(gateway.requests).toHaveLength(2);
  });

  it('names both reasons when an item fails twice for different reasons', async () => {
    const refusedOnce: Plan = { ms: 5, fail: { ok: false, reason: 'unavailable', detail: 'the server restarted' } };
    const gateway = new FakeGateway([ok(), refusedOnce, timeout, ok()]);
    expect(await chunk(gateway, TEN)).toEqual({
      ok: false,
      void: false,
      result: 'stopped: block collect failed (select.0 item 2: timeout)',
      detail:
        'item 2 (checkout-0002) failed twice: timeout: no answer in 330000 ms (first unavailable: the server restarted)',
    });
    expect(gateway.requests).toHaveLength(3);
  });

  it('ends stopped: insufficient resources when the second send of an item is refused for memory', async () => {
    const refused: Plan = {
      ms: 10,
      fail: { ok: false, reason: 'insufficient_resources', detail: 'run model needs 17.9 GiB and 4 GiB is free' },
    };
    const gateway = new FakeGateway([ok(), timeout, refused, ok()]);
    expect(await chunk(gateway, TEN)).toEqual({
      ok: false,
      void: false,
      result: 'stopped: insufficient resources',
      detail: 'run model needs 17.9 GiB and 4 GiB is free',
    });
    expect(gateway.requests).toHaveLength(3);
  });

  it('writes a call that does not parse and a reply at the cap as answers, sent once and ending nothing', async () => {
    const broken = '[TOOL_CALLS]lookup_order[ARGS]{"orderId":';
    const gateway = new FakeGateway([
      { ms: 1_000, text: broken },
      { ms: 1_000, text: 'and so on', finishReason: 'length' },
      ok(),
    ]);
    const outcome = await chunk(gateway, TEN.slice(0, 3));
    expect(gateway.requests).toHaveLength(3);
    expect(outcome.ok && outcome.lines.map((l) => [l.answer.text, l.measurement.finishReason, l.attempt])).toEqual([
      [broken, 'stop', 1],
      ['and so on', 'length', 1],
      [CALL, 'stop', 1],
    ]);
  });

  it("voids the reading when an answer's server is not the reading's", async () => {
    const gateway = new FakeGateway([ok(), { ms: 1_000, text: CALL, server: 4 }, ok()]);
    expect(await chunk(gateway, TEN)).toEqual({
      ok: false,
      void: true,
      detail: 'item 2 was answered by server 4, not the reading server 3',
    });
    expect(gateway.requests).toHaveLength(2);
  });

  it('keeps a reply that takes 300,000 ms, the collector setting no bound of its own under chatTimeoutMs', async () => {
    const gateway = new FakeGateway([ok(300_000)]);
    const outcome = await chunk(gateway, TEN.slice(0, 1));
    expect(outcome.ok && outcome.lines[0]?.ms).toBe(300_000);
    expect(outcome.ok && outcome.seconds).toBe(300);
  });

  it('collects positions from to to alone, of a chunk past the first', async () => {
    const gateway = new FakeGateway([ok()]);
    const outcome = await chunk(gateway, TEN, 4, 6);
    expect(outcome.ok && outcome.lines.map((l) => l.item)).toEqual(['checkout-0004', 'checkout-0005', 'checkout-0006']);
  });

  it('refuses positions outside the set', async () => {
    await expect(chunk(new FakeGateway([ok()]), TEN, 0, 3)).rejects.toThrow('positions 0 to 3 of 10 items');
    await expect(chunk(new FakeGateway([ok()]), TEN, 4, 11)).rejects.toThrow('positions 4 to 11 of 10 items');
  });

  it('fails loudly on an answer that carries no measurement', async () => {
    const gateway: ModelClient = { chat: () => Promise.resolve({ ok: true, text: 'x', toolCalls: [] }) };
    await expect(
      collectChunk({ gateway, clock: () => T0, set: 'select.0', items: TEN, from: 1, to: 1, model: MODEL, server: 3 }),
    ).rejects.toThrow(`the answer for item 1 carries no measurement: ${MODEL} is not a run model`);
  });

  it("makes one collected event per chunk, in the ledger's form", () => {
    const event = collectedEvent({
      at: new Date(T0).toISOString(),
      iteration: 3,
      set: 'select.0',
      chunk: { chunk: 1, of: 1, from: 1, to: 266 },
      retried: 2,
      seconds: 3_410,
    });
    expect(event).toEqual({
      at: '2026-11-26T10:00:00.000Z',
      iteration: 3,
      event: 'collected',
      set: 'select.0',
      chunk: 1,
      of: 1,
      from: 1,
      to: 266,
      retried: 2,
      seconds: 3_410,
    });
    // The ledger checks a collected line against its closed form and keeps it (Answered 52).
    expect(parseLedger(JSON.stringify(event) + '\n')).toEqual([event]);
    expect(() => parseLedger(JSON.stringify({ ...event, seconds: 'x' }) + '\n')).toThrow();
  });
});

describe('model training collect: a resumed reading (R4, R34, A37)', () => {
  const lines = Array.from({ length: 900 }, (_, i) => `{"item": "i-${String(i + 1)}"}`).join('\n') + '\n';

  it('re-enters the third chunk at item 785, the lines after 784 removed, when the POST answers the same server', () => {
    const at = reentry({ served: 3, posted: 3, collectedTo: 784, transcripts: lines });
    expect(at.from).toBe(785);
    expect(at.transcripts.split('\n')).toHaveLength(785);
    expect(at.transcripts.endsWith('{"item": "i-784"}\n')).toBe(true);
  });

  it('starts again at item 1 with an empty file when the POST answers another server', () => {
    expect(reentry({ served: 3, posted: 4, collectedTo: 784, transcripts: lines })).toEqual({
      from: 1,
      transcripts: '',
    });
  });

  it('starts at item 1 with an empty file when no chunk was collected', () => {
    expect(reentry({ served: 3, posted: 3, collectedTo: 0, transcripts: lines })).toEqual({ from: 1, transcripts: '' });
  });

  it('refuses a transcripts file holding fewer lines than its collected events say', () => {
    expect(() => reentry({ served: 3, posted: 3, collectedTo: 901, transcripts: lines })).toThrow(
      'the transcripts hold 900 lines, fewer than the 901 collected',
    );
  });
});

// ---- a function-calling and a tool-gate set (D288 (5); Answered 88, 89) -------------------------------------------

const FACTORIAL = {
  name: 'math_factorial',
  description: 'Computes a factorial.',
  parameters: { type: 'dict', properties: { number: { type: 'integer' } }, required: ['number'] },
};
const FC_LINE = {
  id: 'simple-1',
  tools: [FACTORIAL],
  messages: [{ role: 'user', content: 'What is 5!?' }],
  expect: {},
};
/** A tool-gate item as the Pico V3 tools' canonical request writes it, with every block a message can carry. */
const GATE_LINE = {
  id: 't-1',
  agentId: 'vera',
  kind: 'tool-turn',
  request: {
    systemPrompt: 'You are Vera.',
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Find the weather.' },
          { type: 'text', text: 'In Oslo.' },
        ],
      },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Looking.' },
          { type: 'toolUse', toolUseId: 'u1', name: 'web_search', input: { query: 'oslo weather' } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Thanks.' },
          { type: 'toolResult', toolUseId: 'u1', content: '3 results' },
        ],
      },
    ],
    tools: [{ name: 'web_search', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } }],
    maxTokens: 8192,
    temperature: 0.3,
  },
  reference: { content: [], stopReason: 'tool_use' },
};
const parsedOne = (value: unknown, kind: 'behaviour' | 'function-calling' | 'tool-gate'): FrozenItem =>
  parseFrozenSet(`${JSON.stringify(value)}\n`, kind)[0] as FrozenItem;
/** `blocks/requests.py` `request_of(kind, item)`'s digest, as `score` builds it from the frozen line. */
const pythonDigest = (kind: string, value: unknown): string => {
  const code = [
    'import json, sys',
    `sys.path.insert(0, ${JSON.stringify(TRAIN_DIR)})`,
    'from blocks.requests import digest, load, request_of',
    'kind, line = json.loads(sys.stdin.read())',
    'print(digest(request_of(kind, load(line))))',
  ].join('\n');
  const run = spawnSync(PYTHON, ['-I', '-B', '-c', code], {
    input: JSON.stringify([kind, JSON.stringify(value)]),
    encoding: 'utf8',
    timeout: 30_000,
  });
  if (run.status !== 0) throw new Error(run.stderr);
  return run.stdout.trim();
};

describe('model training collect: a function-calling and a tool-gate set (D288 (5), Answered 88 and 89)', () => {
  it('sends a function-calling item’s messages and tools with no system message', () => {
    const item = parsedOne(FC_LINE, 'function-calling');
    expect(item).toEqual({ id: 'simple-1', system: null, tools: [FACTORIAL], messages: FC_LINE.messages });
    expect(requestOf(item, MODEL)).toEqual({
      model: MODEL,
      maxTokens: 4_096,
      messages: [{ role: 'user', content: 'What is 5!?' }],
      tools: [{ type: 'function', function: FACTORIAL }],
    });
  });

  it('sends a tool-gate item’s canonical request in the gateway’s shapes, its other keys left out', () => {
    expect(requestOf(parsedOne(GATE_LINE, 'tool-gate'), MODEL)).toEqual({
      model: MODEL,
      maxTokens: 4_096,
      messages: [
        { role: 'system', content: 'You are Vera.' },
        { role: 'user', content: 'Find the weather.\nIn Oslo.' },
        {
          role: 'assistant',
          content: 'Looking.',
          toolCalls: [{ id: 'u1', name: 'web_search', arguments: { query: 'oslo weather' } }],
        },
        { role: 'tool', toolCallId: 'u1', content: '3 results' },
        { role: 'user', content: 'Thanks.' },
      ],
      tools: [
        {
          type: 'function',
          function: {
            name: 'web_search',
            description: '',
            parameters: { type: 'object', properties: { query: { type: 'string' } } },
          },
        },
      ],
    });
  });

  it('leaves out an empty system prompt, absent tools and an assistant’s absent calls', () => {
    const bare = {
      ...GATE_LINE,
      request: {
        systemPrompt: '',
        messages: [
          { role: 'user', content: [{ type: 'toolResult', toolUseId: 'u0', content: 'done' }] },
          { role: 'assistant', content: [] },
        ],
      },
    };
    expect(requestOf(parsedOne(bare, 'tool-gate'), MODEL)).toEqual({
      model: MODEL,
      maxTokens: 4_096,
      messages: [
        { role: 'tool', toolCallId: 'u0', content: 'done' },
        { role: 'assistant', content: '' },
      ],
    });
  });

  it.each([
    ['a request with no messages', { request: { systemPrompt: 'x' } }, 'its request is no systemPrompt and messages'],
    [
      'a null system prompt',
      { request: { systemPrompt: null, messages: [] } },
      'its request is no systemPrompt and messages',
    ],
    [
      'a message of text content',
      { request: { messages: [{ role: 'user', content: 'hi' }] } },
      'a message of its request is no role and content blocks',
    ],
    [
      'a toolUse in a user message',
      {
        request: { messages: [{ role: 'user', content: [{ type: 'toolUse', toolUseId: 'u', name: 'n', input: {} }] }] },
      },
      'a content block of its request is not one a user message carries',
    ],
    [
      'a toolResult in an assistant message',
      {
        request: { messages: [{ role: 'assistant', content: [{ type: 'toolResult', toolUseId: 'u', content: 'c' }] }] },
      },
      'a content block of its request is not one a assistant message carries',
    ],
    [
      'a toolUse whose input is no object',
      {
        request: {
          messages: [{ role: 'assistant', content: [{ type: 'toolUse', toolUseId: 'u', name: 'n', input: 'x' }] }],
        },
      },
      'a content block of its request is not one a assistant message carries',
    ],
    [
      'a user message of no block',
      { request: { messages: [{ role: 'user', content: [] }] } },
      'a user message of its request holds no block',
    ],
    [
      'a message of another role',
      { request: { messages: [{ role: 'system', content: [{ type: 'text', text: 's' }] }] } },
      'a message of its request is neither user nor assistant',
    ],
    ['tools that are no list', { request: { messages: [], tools: {} } }, 'its request’s tools are no list'],
    [
      'a tool with a null schema',
      { request: { messages: [], tools: [{ name: 'n', inputSchema: null }] } },
      'a tool of its request is no name, description and inputSchema',
    ],
  ])('refuses a tool-gate line of %s, naming it, and score cannot digest it either', (_name, over, message) => {
    const value = { ...GATE_LINE, ...over };
    expect(() => parsedOne(value, 'tool-gate')).toThrow(
      `parseFrozenSet: line 1 of the frozen set is not an item: ${message}`,
    );
    expect(() => pythonDigest('tool-gate', value)).toThrow('ValueError');
  });

  it('refuses, as Python digests it, a request holding a lone surrogate, naming it', () => {
    expect(() =>
      pythonDigest('function-calling', { ...FC_LINE, messages: [{ role: 'user', content: 'half \uD83D' }] }),
    ).toThrow('ValueError: a string holds a lone surrogate');
  });

  it('refuses a function-calling line with a system prompt, and a written line with none', () => {
    expect(() => parsedOne({ ...FC_LINE, system: 'x' }, 'function-calling')).toThrow(
      'line 1 of the frozen set is not an item: it is not a function-calling item',
    );
    expect(() => parsedOne(FC_LINE, 'behaviour')).toThrow(
      'line 1 of the frozen set is not an item: it is not a behaviour item',
    );
  });

  it('collects a set of the three served kinds, and no other', () => {
    expect(['behaviour', 'function-calling', 'tool-gate'].map(servedKind)).toEqual([
      'behaviour',
      'function-calling',
      'tool-gate',
    ]);
    expect(() => servedKind('loop-gate')).toThrow('servedKind: a loop-gate set is not collected through a run model');
  });

  it('gives the digest score builds from the same frozen line, for a function-calling and a tool-gate item', () => {
    const bare = { ...GATE_LINE, request: { messages: [{ role: 'user', content: [{ type: 'text', text: 'ü 😀' }] }] } };
    expect([
      requestSha256(requestOf(parsedOne(FC_LINE, 'function-calling'), MODEL)),
      requestSha256(requestOf(parsedOne(GATE_LINE, 'tool-gate'), MODEL)),
      requestSha256(requestOf(parsedOne(bare, 'tool-gate'), MODEL)),
    ]).toEqual([
      pythonDigest('function-calling', FC_LINE),
      pythonDigest('tool-gate', GATE_LINE),
      pythonDigest('tool-gate', bare),
    ]);
  });
});
