// The agent SDK's streaming model call (docs/plans/chat.md, step 11; design 5.11; R13; A7): `streamChat(request, onText,
// signal)` reports a model's text as it is written and can be stopped. It uses the daemon's existing OpenAI-compatible
// route, `POST /agent/v1/chat/completions`, where hanging up already stops the model, and the model's own id from `GET
// /agent/v1/models`. Through the real `HarnessClient` against a fake daemon whose stream the test feeds a piece at a time:
// - the pieces arrive in order, as each is read, however the bytes are cut (inside a character, a line or an event);
// - the tools the model calls come whole, and the call is in the delivery's `chat` span, as a plain `chat` is;
// - an abort before the first byte, in the middle and after the end: the request is hung up, and the text so far is the
//   answer (`stopped: true`), or the whole answer when the stream had ended;
// - a stream cut before its end is a failure (`unavailable`), never a short success; a model's failure after the head is
//   the failure in a plain call's form, and a refusal throws as a plain call's does.

import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';
import { describe, expect, it } from 'vitest';

import {
  AgentTelemetry,
  HarnessClient,
  HarnessRequestError,
  NoDeliveryContext,
  TRACE_LIMITS,
  type StreamedChat,
} from '../../src/agent-sdk/index.js';
import type { ChatCall } from '../../src/daemon/agents/index.js';
import { serveChatCompletion, type ChatAnswer, type ChatCaller } from '../../src/daemon/model-gateway/serve.js';
import { present } from '../../src/shared/assert-present.js';
import {
  MODEL_FAILURE_REASONS,
  Routes,
  type ChatRequest,
  type ConversationMessage,
} from '../../src/shared/protocol.js';
import { traceIdFor } from '../../src/shared/trace-id.js';
import { RecordingLogger, json } from '../helpers/fakes.js';
import { until } from '../helpers/until.js';

/** What fetch takes as the place to ask. */
type FetchInput = string | URL | Request;

/** The address a fetch asks: a Request's own, or the text of a string or URL. */
const urlOf = (input: FetchInput): string => (input instanceof Request ? input.url : String(input));

/** The JSON body a fetch sends, parsed: the body is text, as `JSON.stringify` makes it. */
function sentBody(init: RequestInit | undefined): Record<string, unknown> {
  const body = present(init, 'the request init').body;
  if (typeof body !== 'string') throw new TypeError('the request body is not text');
  return JSON.parse(body) as Record<string, unknown>;
}

const MODEL = 'tiny-model';
const BASE = 'http://host.test:4321';

const telemetry = (): AgentTelemetry =>
  new AgentTelemetry({
    exporter: new InMemorySpanExporter(),
    writeLine: () => undefined,
    maxQueueSize: TRACE_LIMITS.maxQueueSize,
    maxExportBatchSize: TRACE_LIMITS.maxExportBatchSize,
  });

const message = (): ConversationMessage => ({
  id: 'm1',
  channel: 'main',
  conversation: 'm1',
  user: 'alice',
  from: 'alice',
  to: 'keep-1',
  kind: 'input',
  text: 'hello',
  at: '2026-12-16T00:00:00.000Z',
});

/** Runs `call` inside a delivery's span, as a handler would. */
async function inDelivery<T>(t: AgentTelemetry, call: () => Promise<T>): Promise<T> {
  let result: T | undefined;
  await t.inDelivery(
    {
      deliveryId: 'd0',
      message: message(),
      traceparent: `00-${traceIdFor('m1')}-${'a'.repeat(16)}-01`,
    },
    async () => {
      result = await call();
    },
  );
  return result as T;
}

// ------------------------------------------------------------------ the wire

/** One `chat.completion.chunk` event as the daemon writes it. */
const chunk = (delta: object, finish: string | null = null, extra: object = {}): string =>
  `data: ${JSON.stringify({
    id: 'chatcmpl-0000000000000001',
    object: 'chat.completion.chunk',
    created: 1,
    model: MODEL,
    choices: [{ index: 0, delta, finish_reason: finish, logprobs: null }],
    ...extra,
  })}\n\n`;
/** A piece of the reply's text; the first chunk of a call carries the role. */
const text = (piece: string, first = false): string =>
  chunk(first ? { role: 'assistant', content: piece } : { content: piece });
const finish = (reason = 'stop'): string => chunk({}, reason);
const USAGE = `data: ${JSON.stringify({
  id: 'chatcmpl-0000000000000001',
  object: 'chat.completion.chunk',
  created: 1,
  model: MODEL,
  choices: [],
  usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 },
})}\n\n`;
const DONE = 'data: [DONE]\n\n';
const KEEP_ALIVE = ': keep-alive\n\n';
/** An error event the daemon writes after the head: the model failed. */
const failure = (code: string, messageText: string): string =>
  `data: ${JSON.stringify({ error: { message: messageText, type: 'server_error', param: null, code } })}\n\n`;
const toolCall = (index: number, id: string, name: string, args: unknown): object => ({
  index,
  id,
  type: 'function',
  function: { name, arguments: JSON.stringify(args) },
});

/** A whole answer: its pieces, then the finish, the usage and the end. */
const wire = (...pieces: string[]): string =>
  [text(pieces[0] ?? '', true), ...pieces.slice(1).map((p) => text(p)), finish(), USAGE, DONE].join('');

// ------------------------------------------------------------------ the fake daemon

/**
 * The daemon, as far as `streamChat` sees it: `GET /agent/v1/models` answers the model's id at once, and `POST
 * /agent/v1/chat/completions` answers with a stream the test feeds, as real fetch's body would be fed by the network: the
 * head at once (or never, for a call that is still waiting for the model), then whatever the test pushes. It records
 * every request and whether the request was hung up: its signal aborted, or its body cancelled.
 */
class Daemon {
  readonly requests: { readonly url: string; readonly init: RequestInit | undefined }[] = [];
  hungUp = false;
  private controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  private readonly encoder = new TextEncoder();

  constructor(
    private readonly options: {
      /** `never`: the call is still waiting for the model, so no head comes; `refuse`: a status and a body instead. */
      readonly head?: 'now' | 'never';
      readonly refusal?: { readonly status: number; readonly body: unknown };
      readonly models?: Response | 'down';
    } = {},
  ) {}

  readonly fetch = ((input: FetchInput, init?: RequestInit): Promise<Response> => {
    const url = urlOf(input);
    this.requests.push({ url, init });
    if (url.endsWith(Routes.agentModels)) {
      const models = this.options.models;
      if (models === 'down') return Promise.reject(new TypeError('fetch failed'));
      return Promise.resolve(models ?? json(200, { object: 'list', data: [{ id: MODEL, object: 'model' }] }));
    }
    const signal = present(init?.signal, 'the request signal');
    const refusal = this.options.refusal;
    if (refusal !== undefined) return Promise.resolve(json(refusal.status, refusal.body));
    return new Promise<Response>((resolve, reject) => {
      const hangUp = (): void => {
        this.hungUp = true;
        reject(signal.reason as Error);
        try {
          this.controller?.error(signal.reason);
        } catch {
          // The stream had ended or failed already: there is nothing left to hang up.
        }
      };
      if (signal.aborted) {
        hangUp();
        return;
      }
      signal.addEventListener('abort', hangUp, { once: true });
      if (this.options.head === 'never') return;
      resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start: (controller) => {
              this.controller = controller;
            },
            cancel: () => {
              this.hungUp = true;
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store' } },
        ),
      );
    });
  }) as typeof fetch;

  push(piece: string | Uint8Array): void {
    present(this.controller, 'the open stream').enqueue(typeof piece === 'string' ? this.encoder.encode(piece) : piece);
  }

  end(): void {
    present(this.controller, 'the open stream').close();
  }

  cut(error: Error): void {
    present(this.controller, 'the open stream').error(error);
  }

  /** The requests to the completions route, their bodies parsed. */
  completions(): { readonly init: RequestInit; readonly body: Record<string, unknown> }[] {
    return this.requests
      .filter((r) => r.url.endsWith(Routes.agentChatCompletions))
      .map((r) => ({
        init: present(r.init, 'the request init'),
        body: sentBody(r.init),
      }));
  }
}

const clientOver = (daemon: Daemon, t: AgentTelemetry, chatTimeoutMs = 1_000): HarnessClient =>
  new HarnessClient({
    environment: { harnessUrl: BASE, agentToken: 'tok' },
    chatTimeoutMs,
    requestTimeoutMs: 3_000,
    filesRequestTimeoutMs: 30_000,
    streamIdleTimeoutMs: 1_000,
    fetch: daemon.fetch,
    telemetry: t,
  });

const ASK: ChatRequest = { messages: [{ role: 'user', content: 'say hello' }], maxTokens: 64 };

/** A call in the delivery's span, its pieces collected, begun: not yet settled. */
function begun(daemon: Daemon, request: ChatRequest = ASK, abort = new AbortController(), chatTimeoutMs = 1_000) {
  const t = telemetry();
  const pieces: string[] = [];
  const result = inDelivery(t, () =>
    clientOver(daemon, t, chatTimeoutMs).streamChat(
      request,
      (piece) => {
        pieces.push(piece);
      },
      abort.signal,
    ),
  );
  return { pieces, result, abort };
}

/** Waits until the daemon holds the call's open stream: the head has come. */
async function opened(daemon: Daemon): Promise<void> {
  await until(() => {
    expect(daemon.completions()).toHaveLength(1);
  });
  // The head is answered a turn after the request: the first push finds the stream, as the network's bytes would.
  await until(() => {
    expect(() => {
      daemon.push(KEEP_ALIVE);
    }).not.toThrow();
  });
}

/** A chat bound short enough to wait for, and far inside the client's other bounds, which a wrong one would show by. */
const BOUND_MS = 100;
/** A chat bound no test reaches: a hang-up seen under it is the SDK's, not the bound's. */
const LONG_MS = 60_000;

const COMPLETE: StreamedChat = {
  ok: true,
  text: 'Hello, world',
  toolCalls: [],
  call: '0000000000000001',
  finishReason: 'stop',
};

// ------------------------------------------------------------------ the request

describe('the request: the OpenAI-compatible route, and the model it names (R13)', () => {
  it('asks the model for its id once, and posts a streamed completion with the agent token and the delivery’s trace', async () => {
    const daemon = new Daemon();
    const { result } = begun(daemon, {
      messages: [
        { role: 'system', content: 'You greet.' },
        { role: 'user', content: 'say hello' },
        { role: 'assistant', content: '', toolCalls: [{ id: 't1', name: 'lookup', arguments: { word: 'harbor' } }] },
        { role: 'tool', toolCallId: 't1', content: 'a harbor town' },
      ],
      maxTokens: 64,
      tools: [
        {
          type: 'function',
          function: { name: 'lookup', description: 'looks a word up', parameters: { type: 'object', properties: {} } },
        },
      ],
      requireToolCall: true,
    });
    await opened(daemon);
    daemon.push(wire('Hi'));
    daemon.end();
    expect(await result).toEqual({
      ok: true,
      text: 'Hi',
      toolCalls: [],
      call: '0000000000000001',
      finishReason: 'stop',
    });
    expect(daemon.requests.map((r) => [r.init?.method ?? 'GET', r.url])).toEqual([
      ['GET', `${BASE}${Routes.agentModels}`],
      ['POST', `${BASE}${Routes.agentChatCompletions}`],
    ]);
    const [sent] = daemon.completions();
    expect(sent?.body).toEqual({
      model: MODEL,
      messages: [
        { role: 'system', content: 'You greet.' },
        { role: 'user', content: 'say hello' },
        {
          role: 'assistant',
          content: '',
          tool_calls: [{ id: 't1', type: 'function', function: { name: 'lookup', arguments: '{"word":"harbor"}' } }],
        },
        { role: 'tool', tool_call_id: 't1', content: 'a harbor town' },
      ],
      max_tokens: 64,
      tools: [
        {
          type: 'function',
          function: { name: 'lookup', description: 'looks a word up', parameters: { type: 'object', properties: {} } },
        },
      ],
      tool_choice: 'required',
      stream: true,
    });
    const headers = new Headers(sent?.init.headers);
    expect([headers.get('authorization'), headers.get('content-type')]).toEqual(['Bearer tok', 'application/json']);
    expect(headers.get('traceparent')).toMatch(new RegExp(`^00-${traceIdFor('m1')}-[0-9a-f]{16}-01$`));
  });

  it('shows the images of the call as image parts of the last user message, and asks for no tool when none is required', async () => {
    const daemon = new Daemon();
    const { result } = begun(daemon, {
      messages: [
        { role: 'user', content: 'earlier' },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: 'what is this?' },
      ],
      maxTokens: 8,
      images: ['/channel/a.png', '/channel/b.png'],
    });
    await opened(daemon);
    daemon.push(wire('A cat'));
    daemon.end();
    await result;
    expect(daemon.completions()[0]?.body['messages']).toEqual([
      { role: 'user', content: 'earlier' },
      { role: 'assistant', content: 'ok' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'what is this?' },
          { type: 'image_url', image_url: { url: '/channel/a.png' } },
          { type: 'image_url', image_url: { url: '/channel/b.png' } },
        ],
      },
    ]);
    expect('tool_choice' in (daemon.completions()[0]?.body ?? {})).toBe(false);
  });

  it('asks for the model’s id once however many calls it makes', async () => {
    const daemon = new Daemon();
    const t = telemetry();
    const client = clientOver(daemon, t);
    for (const word of ['one', 'two']) {
      const call = inDelivery(t, () => client.streamChat(ASK, () => undefined, new AbortController().signal));
      await until(() => {
        expect(daemon.completions().length).toBeGreaterThan(word === 'one' ? 0 : 1);
      });
      await until(() => {
        expect(() => {
          daemon.push(wire(word));
        }).not.toThrow();
      });
      daemon.end();
      await call;
    }
    expect(daemon.requests.filter((r) => r.url.endsWith(Routes.agentModels))).toHaveLength(1);
  });

  it.each([
    ['audio', { ...ASK, audio: ['/channel/a.wav'] }],
    ['a run model', { ...ASK, model: 'job 1/m' }],
  ])('refuses a request that names %s, which the route cannot say, and sends nothing', async (_what, request) => {
    const daemon = new Daemon();
    const { result } = begun(daemon, request);
    await expect(result).rejects.toThrow(/streamChat does not take/);
    expect(daemon.requests).toEqual([]);
  });

  it('is a span of the delivery as a plain chat is: outside one it throws NoDeliveryContext and sends nothing', async () => {
    const daemon = new Daemon();
    const client = clientOver(daemon, telemetry());
    await expect(client.streamChat(ASK, () => undefined, new AbortController().signal)).rejects.toBeInstanceOf(
      NoDeliveryContext,
    );
    expect(daemon.requests).toEqual([]);
  });
});

// ------------------------------------------------------------------ the pieces

describe('the pieces: in order, as they are read, however the bytes are cut (A7)', () => {
  it('hands each piece over as it arrives, before the stream has ended, and answers the whole text at its end', async () => {
    const daemon = new Daemon();
    const { pieces, result } = begun(daemon);
    await opened(daemon);
    daemon.push(text('Hello', true));
    await until(() => {
      expect(pieces).toEqual(['Hello']);
    });
    daemon.push(KEEP_ALIVE);
    daemon.push(text(', '));
    daemon.push(text('world'));
    await until(() => {
      expect(pieces).toEqual(['Hello', ', ', 'world']);
    });
    // Nothing is answered while the stream is open.
    const early = await Promise.race([
      result,
      new Promise((resolve) => {
        setTimeout(() => {
          resolve('open');
        }, 30);
      }),
    ]);
    expect(early).toBe('open');
    daemon.push(finish() + USAGE + DONE);
    daemon.end();
    expect(await result).toEqual(COMPLETE);
    expect(pieces.join('')).toBe('Hello, world');
  });

  const PIECES = ['Hé', 'llo ', '日本', ' wörld 👋', '!'];
  const WIRE = new TextEncoder().encode(wire(...PIECES));

  /** The answer and the pieces of the call whose stream arrives as `parts`, one push each. */
  async function arriving(parts: readonly Uint8Array[]): Promise<{ pieces: string[]; answer: StreamedChat }> {
    const daemon = new Daemon();
    const { pieces, result } = begun(daemon);
    await opened(daemon);
    for (const part of parts) daemon.push(part);
    daemon.end();
    return { pieces, answer: await result };
  }

  it('is the same cut at every byte: inside a multi-byte character, inside a line, inside an event', async () => {
    const whole = await arriving([WIRE]);
    expect(whole.pieces).toEqual(PIECES);
    expect(whole.answer).toEqual({
      ok: true,
      text: PIECES.join(''),
      toolCalls: [],
      call: '0000000000000001',
      finishReason: 'stop',
    });
    // Every place the bytes can be cut in two — a character of 2, 3 and 4 bytes among them.
    const cuts = Array.from({ length: WIRE.length - 1 }, (_, i) => i + 1);
    for (const at of cuts) {
      const split = await arriving([WIRE.subarray(0, at), WIRE.subarray(at)]);
      expect([at, split.pieces, split.answer]).toEqual([at, whole.pieces, whole.answer]);
    }
  });

  it('is the same one byte at a time, and with CRLF line ends, which a server-sent event may use', async () => {
    const oneByte = await arriving(Array.from(WIRE, (byte) => Uint8Array.of(byte)));
    expect(oneByte.pieces).toEqual(PIECES);
    const crlf = new TextEncoder().encode(wire(...PIECES).replaceAll('\n', '\r\n'));
    const asCrlf = await arriving([crlf]);
    expect(asCrlf.pieces).toEqual(PIECES);
    // The CR and the LF of one line end apart, in two pushes.
    const apart = await arriving(Array.from(crlf, (byte) => Uint8Array.of(byte)));
    expect(apart.pieces).toEqual(PIECES);
    expect(apart.answer).toEqual({
      ok: true,
      text: PIECES.join(''),
      toolCalls: [],
      call: '0000000000000001',
      finishReason: 'stop',
    });
    // An event of two data lines, CRLF-ended, one byte at a time: the CR of a line end is not its own line while its LF
    // is yet to come, or the event would be cut in two at its first line and neither half would be JSON.
    const body = JSON.stringify({ choices: [{ index: 0, delta: { content: 'ab' }, finish_reason: null }] });
    const twoLines = `data: ${body.slice(0, 1)}\r\ndata: ${body.slice(1)}\r\n\r\n${finish()}${DONE}`.replaceAll(
      '\n\n',
      '\r\n\r\n',
    );
    const joined = await arriving(Array.from(new TextEncoder().encode(twoLines), (byte) => Uint8Array.of(byte)));
    expect(joined.pieces).toEqual(['ab']);
    expect(joined.answer).toEqual({
      ok: true,
      text: 'ab',
      toolCalls: [],
      call: '0000000000000001',
      finishReason: 'stop',
    });
  });

  it('skips comments, fields it does not use and an event with no data, joins an event’s data lines, and gives no empty piece', async () => {
    const daemon = new Daemon();
    const { pieces, result } = begun(daemon);
    await opened(daemon);
    const body = JSON.stringify({ choices: [{ index: 0, delta: { content: 'ab' }, finish_reason: null }] });
    daemon.push(': a comment\n\n');
    daemon.push(`id: 7\nevent: message\nretry: 10\ndata: ${body}\n\n`);
    // One event whose JSON is split over two data lines: joined with a line feed, which JSON allows between its tokens.
    daemon.push(`data: ${body.slice(0, 1)}\ndata: ${body.slice(1)}\n\n`);
    daemon.push('event: ping\n\n');
    daemon.push(text(''));
    daemon.push(chunk({ role: 'assistant' }));
    daemon.push(finish() + DONE);
    daemon.end();
    expect(await result).toEqual({
      ok: true,
      text: 'abab',
      toolCalls: [],
      call: '0000000000000001',
      finishReason: 'stop',
    });
    expect(pieces).toEqual(['ab', 'ab']);
  });

  it('answers the tools the model calls, whole, beside the text it wrote, and reads the usage without exposing it', async () => {
    const daemon = new Daemon();
    const { pieces, result } = begun(daemon);
    await opened(daemon);
    daemon.push(text('Let me look. ', true));
    daemon.push(
      chunk({
        tool_calls: [
          toolCall(0, 'call-1', 'lookup', { word: 'harbor' }),
          toolCall(1, 'call-2', 'reply', { text: 'hi' }),
        ],
      }),
    );
    daemon.push(finish('tool_calls') + USAGE + DONE);
    daemon.end();
    expect(await result).toEqual({
      ok: true,
      call: '0000000000000001',
      finishReason: 'tool_calls',
      text: 'Let me look. ',
      toolCalls: [
        { id: 'call-1', name: 'lookup', arguments: { word: 'harbor' } },
        { id: 'call-2', name: 'reply', arguments: { text: 'hi' } },
      ],
    });
    expect(pieces).toEqual(['Let me look. ']);
  });

  it('puts together a tool call whose name and arguments arrive in fragments, by its index', async () => {
    const daemon = new Daemon();
    const { result } = begun(daemon);
    await opened(daemon);
    const fragment = (index: number, fields: object): string => chunk({ tool_calls: [{ index, ...fields }] });
    // The second call's first fragment arrives before the first call's: the answer is in the order of the indexes.
    daemon.push(fragment(1, { id: 'c2', type: 'function', function: { name: 'reply', arguments: '{"te' } }));
    daemon.push(fragment(0, { id: 'c1', type: 'function', function: { name: 'look', arguments: '' } }));
    daemon.push(fragment(0, { function: { arguments: '{"word":' } }));
    daemon.push(fragment(0, { function: { arguments: '"harbor"}' } }));
    daemon.push(fragment(1, { function: { arguments: 'xt":"hi"}' } }));
    daemon.push(finish('tool_calls') + DONE);
    daemon.end();
    expect(await result).toEqual({
      ok: true,
      call: '0000000000000001',
      finishReason: 'tool_calls',
      text: '',
      toolCalls: [
        { id: 'c1', name: 'look', arguments: { word: 'harbor' } },
        { id: 'c2', name: 'reply', arguments: { text: 'hi' } },
      ],
    });
  });

  it('keeps a call’s id when a later fragment of it carries an empty one, as some servers write them (fix round 1)', async () => {
    const daemon = new Daemon();
    const { result } = begun(daemon);
    await opened(daemon);
    const fragment = (fields: object): string => chunk({ tool_calls: [{ index: 0, ...fields }] });
    daemon.push(fragment({ id: 'c1', type: 'function', function: { name: 'look', arguments: '' } }));
    daemon.push(fragment({ id: '', function: { arguments: '{"word":' } }));
    daemon.push(fragment({ id: '', function: { arguments: '"harbor"}' } }));
    daemon.push(finish('tool_calls') + DONE);
    daemon.end();
    expect(await result).toEqual({
      ok: true,
      call: '0000000000000001',
      finishReason: 'tool_calls',
      text: '',
      toolCalls: [{ id: 'c1', name: 'look', arguments: { word: 'harbor' } }],
    });
  });

  it('is a bad_response when a call’s arguments are not the text of a JSON object', async () => {
    const daemon = new Daemon();
    const { result } = begun(daemon);
    await opened(daemon);
    daemon.push(chunk({ tool_calls: [toolCall(0, 'c1', 'look', 'not an object')] }));
    daemon.push(finish('tool_calls') + DONE);
    daemon.end();
    const answer = await result;
    expect(answer).toMatchObject({ ok: false, reason: 'bad_response' });
  });
});

// ------------------------------------------------------------------ the abort

describe('an abort closes the request and answers the text so far (A7)', () => {
  it('before the first byte: the request is hung up, nothing is said, and the answer is an empty stop', async () => {
    const daemon = new Daemon({ head: 'never' });
    const { pieces, result, abort } = begun(daemon);
    await until(() => {
      expect(daemon.completions()).toHaveLength(1);
    });
    abort.abort();
    expect(await result).toEqual({ ok: true, text: '', toolCalls: [], stopped: true });
    expect([pieces, daemon.hungUp]).toEqual([[], true]);
  });

  it('while the model’s id is read: the answer is an empty stop, as at every other stage, and no request is sent', async () => {
    // The models answer's body never ends, and fails as fetch's body does when the request's signal aborts.
    const daemon = new Daemon();
    const abort = new AbortController();
    let askedForModels = false;
    const slowModels = ((input: FetchInput, init?: RequestInit) => {
      if (!urlOf(input).endsWith(Routes.agentModels)) return daemon.fetch(input, init);
      askedForModels = true;
      const signal = present(init?.signal, 'the request signal');
      return Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start: (controller) => {
              signal.addEventListener('abort', () => {
                controller.error(signal.reason);
              });
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
    }) as typeof fetch;
    const t = telemetry();
    const client = new HarnessClient({
      environment: { harnessUrl: BASE, agentToken: 'tok' },
      chatTimeoutMs: LONG_MS,
      requestTimeoutMs: LONG_MS,
      filesRequestTimeoutMs: LONG_MS,
      streamIdleTimeoutMs: LONG_MS,
      fetch: slowModels,
      telemetry: t,
    });
    const result = inDelivery(t, () => client.streamChat(ASK, () => undefined, abort.signal));
    // The models route has answered its head and the body is being read: the abort comes now, in the middle of it.
    await until(() => {
      expect(askedForModels).toBe(true);
    });
    await new Promise((resolve) => setImmediate(resolve));
    abort.abort();
    expect(await result).toEqual({ ok: true, text: '', toolCalls: [], stopped: true });
    expect(daemon.completions()).toEqual([]);
  });

  it('already aborted when it is called: nothing is sent, and the answer is an empty stop', async () => {
    const daemon = new Daemon();
    const abort = new AbortController();
    abort.abort();
    const { pieces, result } = begun(daemon, ASK, abort);
    expect(await result).toEqual({ ok: true, text: '', toolCalls: [], stopped: true });
    expect([pieces, daemon.requests]).toEqual([[], []]);
  });

  it('in the middle: the request is hung up, the text so far is the answer, and no piece comes after', async () => {
    const daemon = new Daemon();
    const { pieces, result, abort } = begun(daemon);
    await opened(daemon);
    daemon.push(text('Hello', true) + text(', '));
    await until(() => {
      expect(pieces).toEqual(['Hello', ', ']);
    });
    abort.abort();
    expect(await result).toEqual({ ok: true, text: 'Hello, ', toolCalls: [], stopped: true, call: '0000000000000001' });
    expect(daemon.hungUp).toBe(true);
    // The model's next piece, written as the daemon hangs up, is not heard.
    expect(() => {
      daemon.push(text('world'));
    }).toThrow();
    expect(pieces).toEqual(['Hello', ', ']);
  });

  it('in the middle of a burst: the pieces already read but not yet handed over are not handed over after the abort', async () => {
    const daemon = new Daemon();
    const abort = new AbortController();
    const t = telemetry();
    const pieces: string[] = [];
    const result = inDelivery(t, () =>
      clientOver(daemon, t).streamChat(
        ASK,
        (piece) => {
          pieces.push(piece);
          // The handler stops the call at its first piece: the three that came with it are not its to hear.
          abort.abort();
        },
        abort.signal,
      ),
    );
    await opened(daemon);
    daemon.push(text('one', true) + text('two') + text('three') + text('four'));
    expect(await result).toEqual({ ok: true, text: 'one', toolCalls: [], stopped: true, call: '0000000000000001' });
    expect(pieces).toEqual(['one']);
    expect(daemon.hungUp).toBe(true);
  });

  it('after the end: the stream was whole, so the answer is the whole answer, not a stop, and nothing is thrown', async () => {
    const daemon = new Daemon();
    const { result, abort } = begun(daemon);
    await opened(daemon);
    daemon.push(wire('Hello, ', 'world'));
    daemon.end();
    const answer = await result;
    abort.abort();
    expect(answer).toEqual(COMPLETE);
    expect('stopped' in answer).toBe(false);
  });
});

// ------------------------------------------------------------------ the failures

describe('a stream that does not end whole is a failure, never a short success (A7)', () => {
  it.each([
    [
      'closed before its end',
      (d: Daemon) => {
        d.end();
      },
    ],
    [
      'cut by the connection',
      (d: Daemon) => {
        d.cut(new TypeError('terminated'));
      },
    ],
  ])('a stream %s after some text: unavailable, with the text already said', async (_how, cutIt) => {
    const daemon = new Daemon();
    const { pieces, result } = begun(daemon);
    await opened(daemon);
    daemon.push(text('Hel', true) + text('lo'));
    await until(() => {
      expect(pieces).toEqual(['Hel', 'lo']);
    });
    cutIt(daemon);
    const answer = await result;
    expect(answer).toMatchObject({ ok: false, reason: 'unavailable' });
    expect('stopped' in answer).toBe(false);
  });

  it('a stream whose last event was cut short, with no end, is unavailable too', async () => {
    const daemon = new Daemon();
    const { result } = begun(daemon);
    await opened(daemon);
    daemon.push(text('Hel', true) + finish());
    daemon.push(`data: ${DONE.slice(6, 12)}`);
    daemon.end();
    expect(await result).toMatchObject({ ok: false, reason: 'unavailable' });
  });

  it('a stream that ends with [DONE] but never said it finished is a bad_response, not a success', async () => {
    const daemon = new Daemon();
    const { result } = begun(daemon);
    await opened(daemon);
    daemon.push(text('Hel', true) + DONE);
    daemon.end();
    expect(await result).toMatchObject({ ok: false, reason: 'bad_response' });
  });

  it('a stream that is not JSON, or whose chunk has no choice, is a bad_response', async () => {
    for (const bad of [
      'data: {not json\n\n',
      'data: {"id":"x"}\n\n',
      'data: {"choices":[{"delta":{"content":7}}]}\n\n',
    ]) {
      const daemon = new Daemon();
      const { result } = begun(daemon, ASK, new AbortController(), LONG_MS);
      await opened(daemon);
      daemon.push(bad);
      // The daemon's stream is still open: the failure ends the call by hanging up on it.
      expect(await result).toMatchObject({ ok: false, reason: 'bad_response' });
      expect(daemon.hungUp).toBe(true);
    }
  });

  it.each(MODEL_FAILURE_REASONS.map((reason) => [reason]))(
    'a model failure after the head, %s, is the failure of a plain call: its reason and its words',
    async (reason) => {
      const daemon = new Daemon();
      const { pieces, result } = begun(daemon);
      await opened(daemon);
      daemon.push(text('Hel', true));
      daemon.push(failure(reason, `the model said ${reason}`));
      daemon.end();
      expect(await result).toEqual({ ok: false, reason, detail: `the model said ${reason}`, call: '0000000000000001' });
      expect(pieces).toEqual(['Hel']);
    },
  );

  it('a failure after the head with a code that is no model failure is a bad_response that says what it was told', async () => {
    const daemon = new Daemon();
    const { result } = begun(daemon);
    await opened(daemon);
    daemon.push(failure('mystery', 'something else'));
    daemon.end();
    expect(await result).toEqual({
      ok: false,
      reason: 'bad_response',
      detail: 'the model failed with an unknown code, mystery: something else',
    });
  });

  it('a call that outlasts the chat bound is a timeout, the pieces said before it kept', async () => {
    const daemon = new Daemon();
    const { pieces, result } = begun(daemon, ASK, new AbortController(), BOUND_MS);
    await opened(daemon);
    daemon.push(text('Hel', true));
    await until(() => {
      expect(pieces).toEqual(['Hel']);
    });
    const began = performance.now();
    const answer = await result;
    expect(answer).toMatchObject({ ok: false, reason: 'timeout' });
    // The chat bound (BOUND_MS), not the request bound (3 s) or the idle bound (1 s) of the client: well inside either.
    expect(performance.now() - began).toBeLessThan(BOUND_MS * 6);
    expect(daemon.hungUp).toBe(true);
  });

  it('a call whose head never comes before the chat bound is a timeout', async () => {
    const daemon = new Daemon({ head: 'never' });
    const began = performance.now();
    const { result } = begun(daemon, ASK, new AbortController(), BOUND_MS);
    expect(await result).toMatchObject({ ok: false, reason: 'timeout' });
    expect(performance.now() - began).toBeLessThan(BOUND_MS * 6);
  });

  it('a daemon that cannot be reached is unavailable, as for a plain call, for the model’s id and for the call', async () => {
    const down = new Daemon({ models: 'down' });
    expect(await begun(down).result).toMatchObject({ ok: false, reason: 'unavailable' });
    expect(down.completions()).toEqual([]);
    const unreachable = new Daemon();
    const original = unreachable.fetch;
    const failing = ((input: FetchInput, init?: RequestInit) =>
      urlOf(input).endsWith(Routes.agentChatCompletions)
        ? Promise.reject(new TypeError('fetch failed'))
        : original(input, init)) as typeof fetch;
    const t = telemetry();
    const client = new HarnessClient({
      environment: { harnessUrl: BASE, agentToken: 'tok' },
      chatTimeoutMs: 1_000,
      requestTimeoutMs: 3_000,
      filesRequestTimeoutMs: 30_000,
      streamIdleTimeoutMs: 1_000,
      fetch: failing,
      telemetry: t,
    });
    expect(
      await inDelivery(t, () => client.streamChat(ASK, () => undefined, new AbortController().signal)),
    ).toMatchObject({ ok: false, reason: 'unavailable' });
  });

  it('a callback that throws is its own error, and the request is hung up', async () => {
    const daemon = new Daemon();
    const t = telemetry();
    const boom = new Error('the page went away');
    const result = inDelivery(t, () =>
      clientOver(daemon, t, LONG_MS).streamChat(
        ASK,
        () => {
          throw boom;
        },
        new AbortController().signal,
      ),
    );
    await opened(daemon);
    daemon.push(text('Hel', true));
    await expect(result).rejects.toBe(boom);
    await until(() => {
      expect(daemon.hungUp).toBe(true);
    });
  });
});

// ------------------------------------------------------------------ the daemon's refusals

describe('a daemon’s refusal has the form of a plain call’s (A7)', () => {
  const refusal = (status: number, code: string, messageText: string) => ({
    status,
    body: { error: { message: messageText, type: 'invalid_request_error', param: null, code } },
  });

  it.each([
    [400, 'invalid_request', 'messages must be a non-empty array'],
    [400, 'unsupported_parameter', 'unsupported parameter(s): n'],
    [404, 'model_not_found', 'model must be "tiny-model"'],
    [401, 'token_invalid', 'unauthorized'],
    [403, 'forbidden', 'forbidden'],
  ])(
    'a %s %s is thrown as a HarnessRequestError with the route, the status and the body',
    async (status, code, words) => {
      const daemon = new Daemon({ refusal: refusal(status, code, words) });
      const error = await begun(daemon).result.catch((e: unknown) => e);
      expect(error).toBeInstanceOf(HarnessRequestError);
      const refused = error as HarnessRequestError;
      expect([refused.route, refused.status]).toEqual([Routes.agentChatCompletions, status]);
      expect(JSON.parse(refused.body)).toEqual(refusal(status, code, words).body);
    },
  );

  it.each([
    [504, 'timeout'],
    [503, 'unavailable'],
    [502, 'upstream_error'],
    [502, 'bad_response'],
    [422, 'truncated'],
    [429, 'budget_exceeded'],
    [503, 'budget_meter_unavailable'],
    [400, 'images_unsupported'],
    [400, 'audio_unsupported'],
    [400, 'invalid_arguments'],
    [503, 'insufficient_resources'],
  ])(
    'a %s whose code is the model failure %s is that failure as data, as a plain call answers it',
    async (status, code) => {
      const daemon = new Daemon({ refusal: refusal(status, code, `the model: ${code}`) });
      expect(await begun(daemon).result).toEqual({ ok: false, reason: code, detail: `the model: ${code}` });
    },
  );

  it('an answer that is not a stream, and a body that is not an OpenAI error, are told as they are', async () => {
    const notStream = new Daemon({ refusal: { status: 200, body: { object: 'chat.completion' } } });
    expect(await begun(notStream).result).toMatchObject({ ok: false, reason: 'bad_response' });
    const odd = new Daemon({ refusal: { status: 500, body: { oops: true } } });
    const error = await begun(odd).result.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HarnessRequestError);
    expect((error as HarnessRequestError).status).toBe(500);
  });

  it('a refusal of the model’s id is thrown the same way', async () => {
    const daemon = new Daemon({ models: json(500, { error: 'no model' }) });
    const error = await begun(daemon).result.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HarnessRequestError);
    expect([(error as HarnessRequestError).route, (error as HarnessRequestError).status]).toEqual([
      Routes.agentModels,
      500,
    ]);
    expect(daemon.completions()).toEqual([]);
  });
});

// ------------------------------------------------------------------ the daemon's own route

/**
 * The other end, not a guess at it: the daemon's `serveChatCompletion` — the function the agent's route serves a chat
 * with — answers the request `streamChat` sent, over `call`, and its bytes are what the client reads. A drift of the
 * request `streamChat` writes from the route's subset, or of the stream the route writes from the one `streamChat` reads,
 * fails here.
 */
function servedBy(call: ChatCaller, calledWith: unknown[] = []): typeof fetch {
  const bounds = { model: MODEL, maxTokens: 4_096, thinking: false };
  const encoder = new TextEncoder();
  return (input: FetchInput, init?: RequestInit): Promise<Response> => {
    if (urlOf(input).endsWith(Routes.agentModels))
      return Promise.resolve(json(200, { object: 'list', data: [{ id: MODEL, object: 'model' }] }));
    return new Promise<Response>((resolve, reject) => {
      let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
      const body = new ReadableStream<Uint8Array>({
        start: (c) => {
          controller = c;
        },
      });
      const answer: ChatAnswer = {
        json: (status, answered) => {
          resolve(json(status, answered));
        },
        head: () => {
          resolve(new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }));
        },
        write: (text) => {
          controller?.enqueue(encoder.encode(text));
        },
        end: () => {
          controller?.close();
        },
        open: () => true,
      };
      const sent: unknown = sentBody(init);
      calledWith.push(sent);
      serveChatCompletion(
        { logger: new RecordingLogger(), now: () => 1_700_000_000_000, every: () => () => undefined },
        call,
        bounds,
        sent,
        answer,
        present(init?.signal, 'the signal'),
      ).catch(reject);
    });
  };
}

const STATS = { ttfcMs: 5, chunks: 2, promptTokens: 12, completionTokens: 3, cachedTokens: 0 };
const served = (response: ChatCall['response'], finishReason: string | null = 'stop'): ChatCall => ({
  response,
  call: '00f067aa0ba902b7',
  stats: STATS,
  finishReason,
});

async function streamedFrom(fetchImpl: typeof fetch, request: ChatRequest = ASK, pieces: string[] = []) {
  const t = telemetry();
  const client = new HarnessClient({
    environment: { harnessUrl: BASE, agentToken: 'tok' },
    chatTimeoutMs: 1_000,
    requestTimeoutMs: 3_000,
    filesRequestTimeoutMs: 30_000,
    streamIdleTimeoutMs: 1_000,
    fetch: fetchImpl,
    telemetry: t,
  });
  return inDelivery(t, () =>
    client.streamChat(
      request,
      (piece) => {
        pieces.push(piece);
      },
      new AbortController().signal,
    ),
  );
}

describe("the call's id: the asha.chat span the daemon's model events name (R191)", () => {
  /** A chunk as `chunk` writes it, under another `id`. */
  const named = (id: unknown, piece: string): string => chunk({ content: piece }, null, { id });

  it('is answered with the whole answer, a stop and a failure after the head, as each chunk named it', async () => {
    const whole = new Daemon();
    const done = begun(whole);
    await opened(whole);
    whole.push(wire('Hello'));
    expect(await done.result).toEqual({
      ok: true,
      text: 'Hello',
      toolCalls: [],
      call: '0000000000000001',
      finishReason: 'stop',
    });

    const halted = new Daemon();
    const stop = begun(halted);
    await opened(halted);
    halted.push(text('Hel', true));
    await until(() => {
      expect(stop.pieces).toEqual(['Hel']);
    });
    stop.abort.abort();
    expect(await stop.result).toEqual({
      ok: true,
      text: 'Hel',
      toolCalls: [],
      stopped: true,
      call: '0000000000000001',
    });

    const failing = new Daemon();
    const failed = begun(failing);
    await opened(failing);
    failing.push(text('Hel', true) + failure('timeout', 'the model took too long'));
    expect(await failed.result).toEqual({
      ok: false,
      reason: 'timeout',
      detail: 'the model took too long',
      call: '0000000000000001',
    });
  });

  it('is undefined when no chunk names a call as the daemon does (an older daemon, another id), or before the head', async () => {
    for (const id of [
      undefined,
      '',
      'cmpl-0000000000000001',
      'chatcmpl-',
      'chatcmpl-0000000000000001x',
      'chatcmpl-ABCDEF0000000001',
      7,
    ]) {
      const daemon = new Daemon();
      const { result } = begun(daemon);
      await opened(daemon);
      daemon.push(named(id, 'Hi') + chunk({}, 'stop', { id }) + DONE);
      const answer = await result;
      expect(answer, String(id)).toEqual({ ok: true, text: 'Hi', toolCalls: [], finishReason: 'stop' });
      expect('call' in answer, String(id)).toBe(false);
    }
    const refused = new Daemon({
      refusal: {
        status: 504,
        body: { error: { message: 'no slot', type: 'server_error', param: null, code: 'timeout' } },
      },
    });
    const failed = await begun(refused).result;
    expect(failed).toEqual({ ok: false, reason: 'timeout', detail: 'no slot' });
    expect('call' in failed).toBe(false);
  });

  it('is a bad_response when two chunks of one stream name two calls', async () => {
    const daemon = new Daemon();
    const { result } = begun(daemon);
    await opened(daemon);
    daemon.push(named('chatcmpl-0000000000000001', 'a') + named('chatcmpl-0000000000000002', 'b'));
    expect(await result).toMatchObject({ ok: false, reason: 'bad_response' });
    expect(daemon.hungUp).toBe(true);
  });

  it('is the id the route was given for the call, read through the daemon’s own serveChatCompletion', async () => {
    const call: ChatCaller = (_body, _closed, onOutput) => {
      onOutput?.({ part: 'begin' }, '00f067aa0ba902b7');
      onOutput?.({ part: 'text', text: 'Hi' }, '00f067aa0ba902b7');
      return Promise.resolve(served({ ok: true, text: 'Hi', toolCalls: [] }));
    };
    expect(await streamedFrom(servedBy(call))).toEqual({
      ok: true,
      text: 'Hi',
      toolCalls: [],
      call: '00f067aa0ba902b7',
      finishReason: 'stop',
    });
  });
});

describe("the finish reason: the stream's own, on a whole answer (R200)", () => {
  it.each(['stop', 'length', 'tool_calls'])(
    'is answered with a whole answer as its finish chunk named it: %s',
    async (reason) => {
      const daemon = new Daemon();
      const { result } = begun(daemon);
      await opened(daemon);
      daemon.push(text('Hi', true) + finish(reason) + DONE);
      expect(await result).toEqual({
        ok: true,
        text: 'Hi',
        toolCalls: [],
        call: '0000000000000001',
        finishReason: reason,
      });
    },
  );

  it('is absent from a stop and from a failure after the head, which never finished', async () => {
    const halted = new Daemon();
    const stop = begun(halted);
    await opened(halted);
    halted.push(text('Hel', true));
    await until(() => {
      expect(stop.pieces).toEqual(['Hel']);
    });
    stop.abort.abort();
    const stopped = await stop.result;
    expect(stopped).toMatchObject({ ok: true, stopped: true });
    expect('finishReason' in stopped).toBe(false);

    const failing = new Daemon();
    const failed = begun(failing);
    await opened(failing);
    failing.push(text('Hel', true) + failure('timeout', 'the model took too long'));
    const answer = await failed.result;
    expect(answer).toMatchObject({ ok: false, reason: 'timeout' });
    expect('finishReason' in answer).toBe(false);
  });

  it('is the reason the model server gave the route, read through the daemon’s own serveChatCompletion', async () => {
    const call: ChatCaller = (_body, _closed, onOutput) => {
      onOutput?.({ part: 'begin' }, '00f067aa0ba902b7');
      onOutput?.({ part: 'text', text: 'Hi' }, '00f067aa0ba902b7');
      return Promise.resolve(served({ ok: true, text: 'Hi', toolCalls: [] }, 'length'));
    };
    expect(await streamedFrom(servedBy(call))).toEqual({
      ok: true,
      text: 'Hi',
      toolCalls: [],
      call: '00f067aa0ba902b7',
      finishReason: 'length',
    });
  });
});

describe('against the daemon’s own serveChatCompletion', () => {
  it('reads the stream the route writes: its pieces, its tool calls and its finish', async () => {
    const sentToTheRoute: unknown[] = [];
    const pieces: string[] = [];
    const call: ChatCaller = (_body, _closed, onOutput) => {
      onOutput?.({ part: 'begin' }, '00f067aa0ba902b7');
      onOutput?.({ part: 'text', text: 'Hel' }, '00f067aa0ba902b7');
      onOutput?.({ part: 'text', text: 'lo 👋' }, '00f067aa0ba902b7');
      return Promise.resolve(
        served(
          { ok: true, text: 'Hello 👋', toolCalls: [{ id: 'call-1', name: 'lookup', arguments: { word: 'harbor' } }] },
          'tool_calls',
        ),
      );
    };
    const answer = await streamedFrom(servedBy(call, sentToTheRoute), ASK, pieces);
    expect(answer).toEqual({
      ok: true,
      call: '00f067aa0ba902b7',
      finishReason: 'tool_calls',
      text: 'Hello 👋',
      toolCalls: [{ id: 'call-1', name: 'lookup', arguments: { word: 'harbor' } }],
    });
    expect(pieces).toEqual(['Hel', 'lo 👋']);
    expect(sentToTheRoute).toHaveLength(1);
  });

  it('is accepted by the route whole: the system, user, assistant tool call and tool messages, the tools, the images', async () => {
    const bodies: unknown[] = [];
    const call: ChatCaller = (body, _closed, onOutput) => {
      bodies.push(body);
      onOutput?.({ part: 'begin' }, '00f067aa0ba902b7');
      onOutput?.({ part: 'text', text: 'A cat' }, '00f067aa0ba902b7');
      return Promise.resolve(served({ ok: true, text: 'A cat', toolCalls: [] }));
    };
    const tool = {
      type: 'function' as const,
      function: { name: 'lookup', description: 'looks a word up', parameters: { type: 'object', properties: {} } },
    };
    const request: ChatRequest = {
      messages: [
        { role: 'system', content: 'You greet.' },
        { role: 'user', content: 'look it up' },
        { role: 'assistant', content: '', toolCalls: [{ id: 't1', name: 'lookup', arguments: { word: 'harbor' } }] },
        { role: 'tool', toolCallId: 't1', content: 'a harbor town' },
        { role: 'user', content: 'what is this?' },
      ],
      maxTokens: 64,
      tools: [tool],
      requireToolCall: true,
      images: ['/channel/a.png'],
    };
    expect(await streamedFrom(servedBy(call), request)).toEqual({
      ok: true,
      text: 'A cat',
      toolCalls: [],
      call: '00f067aa0ba902b7',
      finishReason: 'stop',
    });
    expect(bodies).toEqual([
      {
        messages: [
          { role: 'system', content: 'You greet.' },
          { role: 'user', content: 'look it up' },
          { role: 'assistant', content: '', toolCalls: [{ id: 't1', name: 'lookup', arguments: { word: 'harbor' } }] },
          { role: 'tool', toolCallId: 't1', content: 'a harbor town' },
          { role: 'user', content: 'what is this?' },
        ],
        maxTokens: 64,
        tools: [tool],
        requireToolCall: true,
        images: ['/channel/a.png'],
      },
    ]);
  });

  it('reads a model’s failure after the head, and before it, as the failure a plain call answers', async () => {
    const after: ChatCaller = (_body, _closed, onOutput) => {
      onOutput?.({ part: 'begin' }, '00f067aa0ba902b7');
      onOutput?.({ part: 'text', text: 'Hel' }, '00f067aa0ba902b7');
      return Promise.resolve(served({ ok: false, reason: 'timeout', detail: 'the model took too long' }, null));
    };
    const pieces: string[] = [];
    expect(await streamedFrom(servedBy(after), ASK, pieces)).toEqual({
      ok: false,
      call: '00f067aa0ba902b7',
      reason: 'timeout',
      detail: 'the model took too long',
    });
    expect(pieces).toEqual(['Hel']);
    const before: ChatCaller = () =>
      Promise.resolve(served({ ok: false, reason: 'budget_exceeded', detail: 'the day’s budget is spent' }, null));
    expect(await streamedFrom(servedBy(before))).toEqual({
      ok: false,
      reason: 'budget_exceeded',
      detail: 'the day’s budget is spent',
    });
  });

  it('is refused by the route for a request outside its subset, as a plain call’s refusal is thrown', async () => {
    const never: ChatCaller = () => Promise.reject(new Error('the call is never made'));
    const over: ChatRequest = { ...ASK, maxTokens: 1_000_000 };
    const wrapped = (async (input: FetchInput, init?: RequestInit) => {
      try {
        return await servedBy(never)(input, init);
      } catch (error) {
        // The route turns a body outside the subset into its 400, as server.ts does.
        return json(400, {
          error: {
            message: (error as Error).message,
            type: 'invalid_request_error',
            param: null,
            code: 'invalid_request',
          },
        });
      }
    }) as typeof fetch;
    const error = await streamedFrom(wrapped, over).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HarnessRequestError);
    expect((error as HarnessRequestError).status).toBe(400);
  });
});
