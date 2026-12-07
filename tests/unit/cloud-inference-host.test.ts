// The host's inference handler (the web plan cloud-connect-inference.md, R40, R41, R45–R47; A19's request cases): a
// request's pieces put back together, the host's `max`, the allowed list, `images` and `models`, the answer written into
// a per-request buffer and sent as one `inf_out` a session every 250 ms at most, keep-alives every 10 s, `overrun` past
// 262,144 bytes waiting, cancel, and one log line per request holding no text. The call and the session are fakes, and
// every timer is vi's fake clock (tests/helpers/fake-clock-guard.ts): no real timer runs.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ChatCall } from '../../src/daemon/agents/index.js';
import {
  INFERENCE_KINDS,
  inferenceFrameBytes,
  type InferenceHostFrame,
  type InferenceItem,
  type InferenceTabFrame,
} from '../../src/daemon/cloud/inference-frames.js';
import { InferenceRelay, type RemoteChat } from '../../src/daemon/cloud/inference.js';
import { KindRates } from '../../src/daemon/cloud/relay-frames.js';
import type { InferenceSession } from '../../src/daemon/cloud/relay-sessions.js';
import { parseOpenAiChat } from '../../src/daemon/model-gateway/openai.js';
import { intervalEvery } from '../../src/daemon/model-gateway/serve.js';
import { RecordingLogger } from '../helpers/fakes.js';

const MODEL = 'qwen3-8b-q4_k_m';
const OTHER = 'gemma3-4b-q4_k_m';
const BOUNDS = { model: MODEL, maxTokens: 4096, thinking: false };
const SID = 'sessA1b2c3d4e5f6g7h8';
const SID2 = 'sessB1b2c3d4e5f6g7h8';
const SPAN = '00f067aa0ba902b7';
const STATS = { ttfcMs: 5, chunks: 1, promptTokens: 11, completionTokens: 7, cachedTokens: 0 };
const OUT_KIND = INFERENCE_KINDS.find((each) => each.kind === 'inf_out');
const MARKER = 'MARKER-5c1e9d0b';

const id = (n: number): string => n.toString(16).padStart(16, '0');
const chat = (content: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  model: MODEL,
  messages: [{ role: 'user', content }],
  ...extra,
});

/** A call's answer once it is done. */
function done(text: string): ChatCall {
  return { response: { ok: true, text, toolCalls: [] }, call: SPAN, stats: STATS, finishReason: 'stop' };
}

/** A call that resolves only when its signal aborts, as the gateway does when the caller hangs up. */
function untilAborted(closed: AbortSignal): Promise<ChatCall> {
  return new Promise((resolve) => {
    closed.addEventListener('abort', () => {
      resolve({
        response: { ok: false, reason: 'upstream_error', detail: 'aborted' },
        call: SPAN,
        stats: STATS,
        finishReason: null,
      });
    });
  });
}

/** A streamed call: `begin`, then each text `gapMs` apart on the fake clock, then the whole answer. */
function streams(texts: readonly string[], gapMs: number): RemoteChat {
  return (_model, _body, _closed, onOutput) =>
    new Promise((resolve) => {
      onOutput?.({ part: 'begin' }, SPAN);
      const next = (at: number): void => {
        if (at === texts.length) {
          resolve(done(texts.join('')));
          return;
        }
        onOutput?.({ part: 'text', text: texts[at] ?? '' }, SPAN);
        setTimeout(() => {
          next(at + 1);
        }, gapMs);
      };
      setTimeout(() => {
        next(0);
      }, gapMs);
    });
}

interface Call {
  readonly model: string;
  readonly body: unknown;
  readonly closed: AbortSignal;
}

interface Sent {
  readonly at: number;
  readonly frame: InferenceHostFrame;
}

/** The handler over fakes: the sessions it was given, what each was sent, and the calls it made. */
function world(behave: RemoteChat, options: { readonly max?: number; readonly models?: readonly string[] } = {}) {
  const logger = new RecordingLogger();
  const calls: Call[] = [];
  const sent = new Map<string, Sent[]>();
  const relay = new InferenceRelay({
    clock: {
      now: () => Date.now(),
      elapsed: () => performance.now(),
      schedule: (run, ms) => {
        const timer = setTimeout(run, ms);
        return () => {
          clearTimeout(timer);
        };
      },
    },
    every: intervalEvery,
    state: () => ({ on: true, models: options.models ?? [MODEL], max: options.max ?? 4 }),
    call: (model, body, closed, onOutput, dropped) => {
      calls.push({ model, body, closed });
      return behave(model, body, closed, onOutput, dropped);
    },
    bounds: (model) => Promise.resolve({ ...BOUNDS, model }),
    logger,
  });
  const open = (sid: string): void => {
    const list: Sent[] = [];
    sent.set(sid, list);
    const session: InferenceSession = {
      sid,
      cal: 'ca'.repeat(20),
      send: (frame) => {
        list.push({ at: Date.now(), frame });
        return true;
      },
    };
    relay.opened(session);
  };
  const frame = (sid: string, each: InferenceTabFrame): void => {
    relay.frame(sid, each);
  };
  /** A request whose body is `body`'s JSON, in `pieces` pieces cut at the byte offsets given. */
  const ask = (
    sid: string,
    rid: string,
    body: unknown,
    cuts: readonly number[] = [],
    op: 'chat' | 'models' = 'chat',
  ) => {
    const bytes = Buffer.from(JSON.stringify(body), 'utf8');
    const bounds = [0, ...cuts, bytes.length];
    const pieces = bounds.slice(1).map((end, k) => bytes.subarray(bounds[k], end).toString('base64'));
    frame(sid, { kind: 'inf_req', id: rid, op, parts: pieces.length, data: pieces[0] ?? '' });
    pieces.slice(1).forEach((data, k) => {
      frame(sid, { kind: 'inf_part', id: rid, n: k + 1, data });
    });
  };
  return { relay, logger, calls, sent, open, frame, ask };
}

/** Every item a session was sent for request `rid`, with the time its frame left. */
function itemsOf(sent: readonly Sent[], rid: string): { readonly at: number; readonly item: InferenceItem }[] {
  return sent.flatMap(({ at, frame }) =>
    frame.kind === 'inf_out' ? frame.items.filter((item) => item.id === rid).map((item) => ({ at, item })) : [],
  );
}

/** A request's answer as the connector puts it back together: its head, its whole text, and whether it ended. */
function answerOf(sent: readonly Sent[], rid: string) {
  const items = itemsOf(sent, rid).map((each) => each.item);
  return {
    // Keep-alives may go before the head: a non-streamed answer's status is known only at its end.
    head: items.find((each) => each.head !== undefined)?.head,
    text: items.map((each) => each.text ?? '').join(''),
    ended: items.at(-1)?.end !== undefined,
    ns: items.map((each) => each.n),
    heads: items.filter((each) => each.head !== undefined).length,
    usage: items.at(-1)?.end?.usage,
  };
}

/** The reply text of an SSE stream of chat.completion.chunk events. */
function streamedText(text: string): string {
  return text
    .split('\n\n')
    .filter((line) => line.startsWith('data: {'))
    .map((line) => JSON.parse(line.slice('data: '.length)) as { choices?: { delta?: { content?: string } }[] })
    .map((chunk) => chunk.choices?.[0]?.delta?.content ?? '')
    .join('');
}

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-11-30T12:00:00.000Z') });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('a request in pieces (R45, R37)', () => {
  it('puts a body in three pieces back together byte for byte, cut inside a multi-byte character', async () => {
    const w = world(() => Promise.resolve(done('ok')));
    w.open(SID);
    const body = chat(`${'é'.repeat(50)}✓${'x'.repeat(40)}`);
    // 'é' is 2 bytes: the cut at 31 falls inside one; '✓' is 3 bytes.
    w.ask(SID, id(1), body, [31, 131]);
    await vi.advanceTimersByTimeAsync(250);
    expect(w.calls).toHaveLength(1);
    expect(w.calls[0]?.model).toBe(MODEL);
    expect(w.calls[0]?.body).toEqual(parseOpenAiChat(body, BOUNDS).body);
    expect(answerOf(w.sent.get(SID) ?? [], id(1))).toMatchObject({ head: { status: 200, stream: false }, ended: true });
  });

  it('ends a request whose piece arrives out of order with a 400 head, and calls nothing', async () => {
    const w = world(() => Promise.resolve(done('ok')));
    w.open(SID);
    const data = Buffer.from('{"model":').toString('base64');
    w.frame(SID, { kind: 'inf_req', id: id(1), op: 'chat', parts: 3, data });
    w.frame(SID, { kind: 'inf_part', id: id(1), n: 2, data });
    await vi.advanceTimersByTimeAsync(250);
    const answer = answerOf(w.sent.get(SID) ?? [], id(1));
    expect(answer).toMatchObject({ head: { status: 400, stream: false }, ended: true, ns: [0] });
    expect(JSON.parse(answer.text)).toMatchObject({ error: { code: 'invalid_request' } });
    expect(w.calls).toEqual([]);
  });

  it('waits 30 s for a missing piece, then ends the request with a 400 head', async () => {
    const w = world(() => Promise.resolve(done('ok')));
    w.open(SID);
    const data = Buffer.from('{"model":').toString('base64');
    w.frame(SID, { kind: 'inf_req', id: id(1), op: 'chat', parts: 2, data });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(itemsOf(w.sent.get(SID) ?? [], id(1)).some((each) => each.item.head !== undefined)).toBe(false);
    await vi.advanceTimersByTimeAsync(251);
    expect(answerOf(w.sent.get(SID) ?? [], id(1))).toMatchObject({ head: { status: 400 }, ended: true });
    expect(w.calls).toEqual([]);
  });
});

describe('the answer leaves as one inf_out a session every 250 ms (R46)', () => {
  it('with max 4 and four requests streaming at once: no faster than the kind allows, each text whole and in order', async () => {
    const texts = (k: number): string[] =>
      Array.from({ length: 40 }, (_, at) => `${String(k)}:${String(at)}:${'é✓"\\'.repeat(120)};`);
    let next = 0;
    const w = world((model, body, closed, onOutput, dropped) => {
      next += 1;
      return streams(texts(next), 10)(model, body, closed, onOutput, dropped);
    });
    w.open(SID);
    [1, 2, 3, 4].forEach((k) => {
      w.ask(SID, id(k), chat(`go ${String(k)}`, { stream: true }));
    });
    await vi.advanceTimersByTimeAsync(60_000);
    const sent = w.sent.get(SID) ?? [];
    const rates = new KindRates();
    if (OUT_KIND === undefined) throw new Error('inf_out is not registered');
    sent.forEach(({ at, frame }, k) => {
      if (frame.kind !== 'inf_out') throw new Error(`a ${frame.kind} frame was sent`);
      expect(inferenceFrameBytes({ k: 'inf_out', items: frame.items })).toBeLessThanOrEqual(16_384);
      expect(rates.admit(OUT_KIND, at)).toBe(true);
      if (k > 0) expect(at - (sent[k - 1]?.at ?? 0)).toBeGreaterThanOrEqual(250);
    });
    [1, 2, 3, 4].forEach((k) => {
      const answer = answerOf(sent, id(k));
      expect(answer).toMatchObject({ head: { status: 200, stream: true }, ended: true, heads: 1 });
      expect(answer.ns).toEqual(answer.ns.map((_, at) => at));
      expect(streamedText(answer.text)).toBe(texts(k).join(''));
      expect(answer.text.endsWith('data: [DONE]\n\n')).toBe(true);
    });
    // 4 × 40 pieces of about 840 bytes cannot fit fewer than 9 frames of 16,384.
    expect(sent.length).toBeGreaterThan(8);
  });

  it('sends deltas arriving 10 ms apart as one inf_out per 250 ms', async () => {
    const pieces = Array.from({ length: 100 }, (_, at) => `d${String(at)} `);
    const w = world(streams(pieces, 10));
    w.open(SID);
    w.ask(SID, id(1), chat('go', { stream: true }));
    await vi.advanceTimersByTimeAsync(2_000);
    const sent = w.sent.get(SID) ?? [];
    // The deltas span 1 s (100 × 10 ms) and the answer ends at 1,010 ms: five ticks carry them, then the end.
    expect(sent.map((each) => each.at - (sent[0]?.at ?? 0))).toEqual([0, 250, 500, 750, 1_000]);
    expect(sent.every((each) => each.frame.kind === 'inf_out' && each.frame.items.length === 1)).toBe(true);
    expect(streamedText(answerOf(sent, id(1)).text)).toBe(pieces.join(''));
  });

  it('gives a non-streamed request of 5 minutes an item every 10 s, then its head, text and end', async () => {
    const answerText = 'the answer';
    const w = world(
      () =>
        new Promise((resolve) => {
          setTimeout(() => {
            resolve(done(answerText));
          }, 300_000);
        }),
    );
    w.open(SID);
    const start = Date.now();
    w.ask(SID, id(1), chat('slow'));
    await vi.advanceTimersByTimeAsync(301_000);
    const items = itemsOf(w.sent.get(SID) ?? [], id(1));
    const times = [start, ...items.map((each) => each.at)];
    const gaps = times.slice(1).map((at, k) => at - (times[k] ?? 0));
    expect(Math.max(...gaps)).toBeLessThanOrEqual(10_000);
    expect(items.slice(0, -1).every(({ item }) => Object.keys(item).join(',') === 'id,n')).toBe(true);
    expect(items.length).toBeGreaterThanOrEqual(30);
    const answer = answerOf(w.sent.get(SID) ?? [], id(1));
    expect(items.at(-1)?.item.head).toEqual({ status: 200, stream: false });
    expect(JSON.parse(answer.text)).toMatchObject({ choices: [{ message: { content: answerText } }] });
    expect(answer.usage).toEqual({ prompt_tokens: 11, completion_tokens: 7, duration_ms: 300_000 });
  });

  it('ends a request with an overrun error event when 262,145 bytes wait unsent, and aborts its call; 262,144 pass', async () => {
    let size = 0;
    const w = world((_model, _body, closed, onOutput) => {
      onOutput?.({ part: 'begin' }, SPAN);
      // The head leaves at the next tick; then one delta of `size` characters at once.
      setTimeout(() => {
        onOutput?.({ part: 'text', text: 'a'.repeat(size) }, SPAN);
      }, 300);
      return untilAborted(closed);
    });
    w.open(SID);
    // The probe: one character, to learn what the stream wraps around a delta.
    size = 1;
    w.ask(SID, id(1), chat('probe', { stream: true }));
    await vi.advanceTimersByTimeAsync(1_000);
    const wrapped = Buffer.byteLength(answerOf(w.sent.get(SID) ?? [], id(1)).text) - 1;
    w.frame(SID, { kind: 'inf_cancel', id: id(1) });

    size = 262_144 - wrapped;
    w.ask(SID, id(2), chat('fits', { stream: true }));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(Buffer.byteLength(answerOf(w.sent.get(SID) ?? [], id(2)).text)).toBe(262_144);
    expect(w.calls[1]?.closed.aborted).toBe(false);

    size = 262_145 - wrapped;
    w.ask(SID, id(3), chat('overruns', { stream: true }));
    await vi.advanceTimersByTimeAsync(1_000);
    const answer = answerOf(w.sent.get(SID) ?? [], id(3));
    expect(answer).toMatchObject({ head: { status: 200, stream: true }, ended: true });
    expect(answer.text).not.toContain('aaaa');
    expect(answer.text.startsWith('data: ')).toBe(true);
    expect(JSON.parse(answer.text.slice('data: '.length))).toMatchObject({ error: { code: 'overrun' } });
    expect(w.calls[2]?.closed.aborted).toBe(true);
  });
});

describe('cancel and close (R47)', () => {
  it('aborts the call within 2 s of inf_cancel, and sends nothing more for it', async () => {
    const w = world((_model, _body, closed) => untilAborted(closed));
    w.open(SID);
    w.ask(SID, id(1), chat('go'));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(w.calls[0]?.closed.aborted).toBe(false);
    w.frame(SID, { kind: 'inf_cancel', id: id(1) });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(w.calls[0]?.closed.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(itemsOf(w.sent.get(SID) ?? [], id(1)).every(({ item }) => item.head === undefined)).toBe(true);
    expect(w.logger.entries.filter((each) => each.event === 'cloud.inference_request')).toHaveLength(1);
  });

  it("aborts every call of a session when it closes, and frees the session's places", async () => {
    const w = world((_model, _body, closed) => untilAborted(closed), { max: 2 });
    w.open(SID);
    w.open(SID2);
    w.ask(SID, id(1), chat('a'));
    w.ask(SID, id(2), chat('b'));
    await vi.advanceTimersByTimeAsync(250);
    w.relay.closed(SID);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(w.calls.map((each) => each.closed.aborted)).toEqual([true, true]);
    w.ask(SID2, id(3), chat('c'));
    await vi.advanceTimersByTimeAsync(250);
    expect(w.calls).toHaveLength(3);
  });
});

describe('what a request may ask (R40)', () => {
  it("answers the fifth request in flight across the host's sessions 429 busy at once, calling nothing", async () => {
    const w = world((_model, _body, closed) => untilAborted(closed), { max: 4 });
    w.open(SID);
    w.open(SID2);
    [1, 2, 3].forEach((k) => {
      w.ask(SID, id(k), chat('hold'));
    });
    w.ask(SID2, id(4), chat('hold'));
    w.ask(SID2, id(5), chat('one too many'));
    await vi.advanceTimersByTimeAsync(250);
    const answer = answerOf(w.sent.get(SID2) ?? [], id(5));
    expect(answer).toMatchObject({ head: { status: 429, stream: false }, ended: true });
    expect(JSON.parse(answer.text)).toEqual({
      error: { message: expect.any(String) as string, type: 'rate_limit_error', param: null, code: 'busy' },
    });
    expect(w.calls).toHaveLength(4);
  });

  it("answers a model not on the allowed list 404 model_not_allowed in OpenAI's error body, calling nothing", async () => {
    const w = world(() => Promise.resolve(done('ok')));
    w.open(SID);
    w.ask(SID, id(1), { ...chat('hi'), model: OTHER });
    await vi.advanceTimersByTimeAsync(250);
    const answer = answerOf(w.sent.get(SID) ?? [], id(1));
    expect(answer).toMatchObject({ head: { status: 404, stream: false }, ended: true });
    expect(JSON.parse(answer.text)).toEqual({
      error: {
        message: expect.any(String) as string,
        type: 'invalid_request_error',
        param: null,
        code: 'model_not_allowed',
      },
    });
    expect(w.calls).toEqual([]);
  });

  it('refuses a request with images 400, calling nothing', async () => {
    const w = world(() => Promise.resolve(done('ok')));
    w.open(SID);
    const image = { type: 'image_url', image_url: { url: '/channel/c/files/a.png' } };
    w.ask(SID, id(1), {
      model: MODEL,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'look' }, image] }],
    });
    await vi.advanceTimersByTimeAsync(250);
    const answer = answerOf(w.sent.get(SID) ?? [], id(1));
    expect(answer).toMatchObject({ head: { status: 400, stream: false }, ended: true });
    expect(JSON.parse(answer.text)).toMatchObject({ error: { code: 'images_unsupported' } });
    expect(w.calls).toEqual([]);
  });

  it("answers models with the allowed list in OpenAI's list form", async () => {
    const w = world(() => Promise.resolve(done('ok')), { models: [MODEL, OTHER] });
    w.open(SID);
    w.ask(SID, id(1), '', [], 'models');
    await vi.advanceTimersByTimeAsync(250);
    const answer = answerOf(w.sent.get(SID) ?? [], id(1));
    expect(answer).toMatchObject({ head: { status: 200, stream: false }, ended: true });
    expect(JSON.parse(answer.text)).toEqual({
      object: 'list',
      data: [
        { id: MODEL, object: 'model', created: 0, owned_by: 'asha' },
        { id: OTHER, object: 'model', created: 0, owned_by: 'asha' },
      ],
    });
    expect(w.calls).toEqual([]);
  });
});

describe("the request's log line (R41)", () => {
  it("writes exactly R41's fields once per request, and no text of a prompt or an answer in any log call", async () => {
    let streamed = false;
    const w = world((model, body, closed, onOutput, dropped) => {
      if (!streamed) return Promise.resolve(done(`the answer ${MARKER}`));
      return streams([`streamed ${MARKER}`], 10)(model, body, closed, onOutput, dropped);
    });
    w.open(SID);
    const prompt = `secret ${MARKER}`;
    w.ask(SID, id(1), chat(prompt));
    await vi.advanceTimersByTimeAsync(1_000);
    streamed = true;
    w.ask(SID, id(2), chat(prompt, { stream: true }));
    await vi.advanceTimersByTimeAsync(1_000);
    w.ask(SID, id(3), { ...chat(prompt), model: `${OTHER}-${MARKER}` });
    w.ask(SID, id(4), '{"not json');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(answerOf(w.sent.get(SID) ?? [], id(1)).text).toContain(MARKER);
    const lines = w.logger.entries.filter((each) => each.event === 'cloud.inference_request');
    expect(lines.map((each) => each.fields)).toEqual([
      {
        sid: SID.slice(0, 8),
        id: id(1),
        model: MODEL,
        status: 200,
        promptTokens: 11,
        completionTokens: 7,
        ms: expect.any(Number) as number,
        bytesIn: Buffer.byteLength(JSON.stringify(chat(prompt))),
        bytesOut: Buffer.byteLength(answerOf(w.sent.get(SID) ?? [], id(1)).text),
      },
      expect.objectContaining({ id: id(2), status: 200, promptTokens: 11 }),
      expect.objectContaining({ id: id(3), model: null, status: 404, promptTokens: null }),
      expect.objectContaining({ id: id(4), model: null, status: 400 }),
    ]);
    expect(JSON.stringify(w.logger.entries)).not.toContain(MARKER);
  });
});
