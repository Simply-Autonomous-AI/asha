// `chatCompletion` and `embeddings`: the streamed request, assembling the stream, a stream short of complete, the queue
// and idle bounds on a fake clock, thinking, and the ten paired llama-server captures (model-streaming A1, A2, A7) ; an
// embedding kept to its bound across a garbage collection (the composite signal holds its timeout, `withTimeout`,
// 2026-10-11); the queue bound counted from the call's start when it waited for its model's server
// (`docs/plans/archive/idle-shutdown.md` R2); a request's images refused or embedded in the turn's last user message,
// after a `look_at` call and its result too (`docs/plans/archive/nonneural-3d-modeler.md` R10); `onFinishReason`, told once on
// an ok answer alone (`openai-compatible-endpoint.md` R12).; `onStreamFinishReason` told a failed answer's finish
// reason too (inspectable-logs R2)

import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  ABANDONED,
  CHAT_IDLE_BOUND_MS,
  CHAT_QUEUE_BOUND_MS,
  DeltaSinkFailed,
  PROMPT_STORE_TEXT,
  STORE_ABANDONED,
  chatCompletion,
  embeddings,
  flatToolParameters,
  storeIdlePrompts,
  type ChatCompletionProps,
  type ModelDelta,
} from '../../src/daemon/model-gateway/index.js';
import type { ChatModelEntry, EmbeddingModelEntry } from '../../src/daemon/definitions/index.js';
import {
  AgentRequestInvalid,
  InsufficientResources,
  classify,
  parseChatRequest,
} from '../../src/daemon/agents/index.js';
import { errorBody, FAILURE_STATUS } from '../../src/daemon/model-gateway/openai.js';
import { LlamaCppServer, ModelServerRefused, realOrphanSweep } from '../../src/daemon/model-server/index.js';
import type { CachedModel } from '../../src/daemon/model-store/index.js';
import { providerChat, type ProviderCallProps } from '../../src/daemon/modules/provider.js';
import { writePrivateFile } from '../../src/daemon/private-file/index.js';
import { parseOtlpTraces } from '../../src/daemon/traces/index.js';
import { handleLine } from '../../src/module-runtime/runtime.js';
import { machineScheduler } from '../helpers/scheduler.js';
import { admittedSupervisor, foreignReading } from '../helpers/admitted-supervisor.js';
import { traceIdFor } from '../../src/shared/trace-id.js';
import type { CopyOutcome } from '../../src/daemon/container-runtime/index.js';
import { tarEntryHeader, tarHardLink } from '../../src/daemon/state/index.js';
import { present } from '../../src/shared/assert-present.js';
import { byCodeUnit } from '../../src/shared/order.js';
import {
  AGENT_CHAT_TIMEOUT_MS,
  MODEL_FAILURE_REASONS,
  TRACE_REASONS,
  type ChatRequest,
} from '../../src/shared/protocol.js';
import { FakeFetch, FakeLauncher, FakeRunner, RecordingLogger, hangUntilAborted, json, ok } from '../helpers/fakes.js';
import {
  STREAM_USAGE,
  llamaChunks,
  manualStream,
  sseResponse,
  sseText,
  type StreamScript,
} from '../helpers/llama-stream.js';

const ENDPOINT = { baseUrl: 'http://127.0.0.1:5555', model: 'qwen3-0.6b-q8_0', apiKey: 'k'.repeat(64) };
const REQUEST: ChatRequest = {
  messages: [
    { role: 'system', content: 'Be brief.' },
    { role: 'user', content: 'Say hello.' },
  ],
  maxTokens: 64,
};
const TOOLS = [
  { type: 'function' as const, function: { name: 'send_message', description: 'd', parameters: { type: 'object' } } },
];
const REQUIRED = { ...REQUEST, tools: TOOLS, requireToolCall: true };
/** The fields the gateway adds to every chat body: a stream, its usage chunk, and progress chunks during the prompt (R1, R2, R2b). */
const STREAMING = { stream: true, stream_options: { include_usage: true }, return_progress: true };

/** The model server's chat route, the one URL a chat call may request. */
const CHAT_URL = 'http://127.0.0.1:5555/v1/chat/completions';
/** The headers of every request to the model server: a JSON body and the server's key (control-api-auth R8). */
const HEADERS = { 'content-type': 'application/json', authorization: `Bearer ${'k'.repeat(64)}` };
/** The opening of the assistant turn the gateway sends when a tool call is required and thinking is off (R9). */
const PREFILL = { role: 'assistant', content: '<tool_call>\n' };
/** The whole chat body of REQUEST under the default chatDefaults ({ temperature: 0.7 }). */
const BODY = { temperature: 0.7, model: 'qwen3-0.6b-q8_0', messages: REQUEST.messages, max_tokens: 64, ...STREAMING };
/** The whole chat body of REQUIRED under the default chatDefaults: its tools, tool_choice required, and the prefill. */
const REQUIRED_BODY = { ...BODY, messages: [...REQUEST.messages, PREFILL], tools: TOOLS, tool_choice: 'required' };
/** chatDefaults that turn thinking on, and REQUIRED's whole body under them: their kwargs, and no prefill (R9). */
const THINKING = { chat_template_kwargs: { enable_thinking: true } };
const THINKING_BODY = {
  ...THINKING,
  model: 'qwen3-0.6b-q8_0',
  messages: REQUEST.messages,
  max_tokens: 64,
  tools: TOOLS,
  tool_choice: 'required',
  ...STREAMING,
};

/** Each request the fake received since `before`: its URL, method, headers, signal and parsed JSON body. */
const sentSince = (fake: FakeFetch, before = 0) =>
  fake.requests.slice(before).map((r) => ({
    url: r.url,
    method: r.init?.method,
    headers: r.init?.headers,
    signal: r.init?.signal,
    body: typeof r.init?.body === 'string' ? (JSON.parse(r.init.body) as unknown) : r.init?.body,
  }));
/** A POST of `body` to `url`, with the server's key and a signal: one request as sentSince shows it. */
const posted = (url: string, body: unknown) => ({
  url,
  method: 'POST',
  headers: HEADERS,
  signal: expect.any(AbortSignal) as unknown,
  body,
});

/**
 * The whole result the daemon sees: the agent's ChatResponse and the call's stream statistics. The call must have sent
 * the model server exactly one request per body of `sent` (one, unless it was refused before any), each a POST of that
 * body to the chat route with the server's key: a gateway that retried a failure, sent a second request, or sent a body
 * other than the one the call's request and defaults make, fails here.
 */
async function complete(
  fake: FakeFetch,
  overrides: Partial<ChatCompletionProps> = {},
  sent: readonly unknown[] = [BODY],
) {
  const before = fake.requests.length;
  const result = await chatCompletion({
    fetch: fake.fetch,
    endpoint: ENDPOINT,
    chatDefaults: { temperature: 0.7 },
    toolCallStart: '<tool_call>\n',
    hasMmproj: false,
    hasAudio: false,
    request: REQUEST,
    ...overrides,
  });
  expect(sentSince(fake, before), 'the requests this call sent the model server').toEqual(
    sent.map((body) => posted(CHAT_URL, body)),
  );
  return result;
}

/** The ChatResponse the agent receives (the call checked by complete: one request, of `body`). */
async function call(fake: FakeFetch, overrides: Partial<ChatCompletionProps> = {}, body: unknown = BODY) {
  return (await complete(fake, overrides, [body])).response;
}

/** The whole ChatCompletion of one call on a still clock (Date faked): its ttfcMs is 0 when output came, else null. */
async function still(fake: FakeFetch, overrides: Partial<ChatCompletionProps> = {}, body: unknown = BODY) {
  vi.useFakeTimers({ toFake: ['Date'] });
  return complete(fake, overrides, [body]);
}

/** A model server that streams this script. */
const streaming = (script: StreamScript) => new FakeFetch(() => sseResponse(script));
/** A model server that streams these raw chunks (JSON objects, `[DONE]`, or a raw line). */
const raw = (...lines: string[]) =>
  new FakeFetch(() => new Response(lines.join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } }));

const reply = (id: string, fragments: readonly string[]) => ({ id, name: 'reply', fragments });

/**
 * A call's statistics when its clock stands still: the gateway reads Date.now() for the time to the first chunk (R8),
 * so under a faked Date a fake stream's first output comes 0 ms after the request; null when no output came.
 */
const stats = (ttfcMs: number | null, chunks: number, usage?: readonly [number, number, number]) => ({
  ttfcMs,
  chunks,
  promptTokens: usage?.[0] ?? null,
  completionTokens: usage?.[1] ?? null,
  cachedTokens: usage?.[2] ?? null,
});
/** The counts of STREAM_USAGE, the synthetic streams' usage chunk: prompt, completion and cached tokens. */
const USAGE = [42, 7, 40] as const;
/** A refusal's statistics (the gateway's NO_STATS): nothing was sent, so nothing streamed. */
const NO_STATS = { ttfcMs: null, chunks: 0, promptTokens: null, completionTokens: null, cachedTokens: null };

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('chatCompletion: the request (R1, R2, R2b, R9)', () => {
  it('POSTs one streamed completion: defaults merged, harness fields winning every collision', async () => {
    const fake = streaming({ content: ['Hello.'] });

    // complete checks the one request whole: its URL, POST, the key llama-server requires on every model route
    // (control-api-auth R8), a signal, and this body.
    await call(
      fake,
      {
        chatDefaults: {
          temperature: 0.7,
          top_k: 20,
          chat_template_kwargs: { enable_thinking: false },
          model: 'wrong-model',
          messages: [{ role: 'user', content: 'injected' }],
          max_tokens: 99_999,
          stream: false,
          stream_options: { include_usage: false },
          return_progress: false,
        },
      },
      {
        temperature: 0.7,
        top_k: 20,
        chat_template_kwargs: { enable_thinking: false },
        model: 'qwen3-0.6b-q8_0',
        messages: [
          { role: 'system', content: 'Be brief.' },
          { role: 'user', content: 'Say hello.' },
        ],
        max_tokens: 64,
        ...STREAMING,
      },
    );
    expect(sentSince(fake)).toEqual([
      {
        url: 'http://127.0.0.1:5555/v1/chat/completions',
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${'k'.repeat(64)}` },
        signal: expect.any(AbortSignal) as unknown,
        body: { ...BODY, top_k: 20, chat_template_kwargs: { enable_thinking: false } },
      },
    ]);
  });

  it('sends the streaming fields even when no default mentions them', async () => {
    await call(
      streaming({ content: ['Hi'] }),
      { chatDefaults: {} },
      {
        model: 'qwen3-0.6b-q8_0',
        messages: REQUEST.messages,
        max_tokens: 64,
        ...STREAMING,
      },
    );
  });

  it('sends earlier tool calls and their results in the OpenAI shape', async () => {
    await call(
      streaming({ content: ['ok'] }),
      {
        request: {
          maxTokens: 5,
          messages: [
            { role: 'user', content: 'go' },
            { role: 'assistant', content: '', toolCalls: [{ id: 'l1', name: 'list_agents', arguments: {} }] },
            { role: 'tool', toolCallId: 'l1', content: '[]' },
          ],
        },
      },
      {
        ...BODY,
        messages: [
          { role: 'user', content: 'go' },
          {
            role: 'assistant',
            content: '',
            tool_calls: [{ id: 'l1', type: 'function', function: { name: 'list_agents', arguments: '{}' } }],
          },
          { role: 'tool', tool_call_id: 'l1', content: '[]' },
        ],
        max_tokens: 5,
      },
    );
  });

  // llama.cpp 0.5.0 (b11146) lets free text come before a required tool call (upstream #22654); qwen3-8b then
  // wrote text until max_tokens and made no call at all. Opening the assistant turn with the template's
  // tool-call marker makes the turn begin with a call again, as tool_choice required did on build 8130.
  it("opens the assistant turn with the model's tool-call marker when a tool call is required, and only then", async () => {
    const fake = streaming({ content: ['x'] });
    await call(fake, { request: REQUIRED }, REQUIRED_BODY);
    await call(fake, { request: { ...REQUEST, tools: TOOLS } }, { ...BODY, tools: TOOLS });
    await call(fake);
    expect(fake.bodies()).toEqual([
      {
        temperature: 0.7,
        model: 'qwen3-0.6b-q8_0',
        messages: [...REQUEST.messages, { role: 'assistant', content: '<tool_call>\n' }],
        max_tokens: 64,
        tools: TOOLS,
        tool_choice: 'required',
        ...STREAMING,
      },
      {
        temperature: 0.7,
        model: 'qwen3-0.6b-q8_0',
        messages: REQUEST.messages,
        max_tokens: 64,
        tools: TOOLS,
        ...STREAMING,
      },
      { temperature: 0.7, model: 'qwen3-0.6b-q8_0', messages: REQUEST.messages, max_tokens: 64, ...STREAMING },
    ]);
  });

  // R9: with the prefill the model does not think at all (capture 2), so a recipe that turns thinking on gets none.
  it('sends no prefill when the merged chat_template_kwargs turns thinking on, and the prefill whenever it does not (R9, A7)', async () => {
    const fake = streaming({ content: ['x'] });
    const thinking = { temperature: 0.6, chat_template_kwargs: { enable_thinking: true } };
    /** REQUIRED's whole body under these defaults, its messages these. */
    const required = (defaults: object, messages: readonly unknown[]) => ({
      ...defaults,
      model: 'qwen3-0.6b-q8_0',
      messages,
      max_tokens: 64,
      tools: TOOLS,
      tool_choice: 'required',
      ...STREAMING,
    });
    const prefill = [...REQUEST.messages, PREFILL];
    await call(fake, { chatDefaults: thinking, request: REQUIRED }, required(thinking, REQUEST.messages));
    const off = { chat_template_kwargs: { enable_thinking: false } };
    await call(fake, { chatDefaults: off, request: REQUIRED }, required(off, prefill));
    // A recipe's chat_template_kwargs replaces the entry's whole (a shallow merge): no kwargs, no thinking.
    const none = { chat_template_kwargs: {} };
    await call(fake, { chatDefaults: none, request: REQUIRED }, required(none, prefill));
    const text = { chat_template_kwargs: { enable_thinking: 'true' } };
    await call(fake, { chatDefaults: text, request: REQUIRED }, required(text, prefill));
    const prefilled = fake
      .bodies()
      .map(
        (b) => present((b as { messages: { role: string }[] }).messages.at(-1), 'last message').role === 'assistant',
      );
    expect(prefilled).toEqual([false, true, true, true]);
    expect(fake.bodies()[0]).toEqual({
      ...thinking,
      model: 'qwen3-0.6b-q8_0',
      messages: REQUEST.messages,
      max_tokens: 64,
      tools: TOOLS,
      tool_choice: 'required',
      ...STREAMING,
    });
  });
});

describe('flatToolParameters and toolParameters "flat": a root anyOf sent as one object (video-generation R12)', () => {
  // The video analyzers' answerSchema, as modules/video_generation/structure-analyzer.json gives it.
  const reason = { type: 'string', minLength: 1, maxLength: 200 };
  const keep = { type: 'string', minLength: 1, maxLength: 2 };
  const ANALYZER = {
    type: 'object',
    anyOf: [
      {
        type: 'object',
        properties: { verdict: { type: 'string', enum: ['accept'] }, keep, reason },
        required: ['verdict', 'reason'],
      },
      {
        type: 'object',
        properties: { verdict: { type: 'string', enum: ['truncate'] }, keep, reason },
        required: ['verdict', 'keep', 'reason'],
      },
      {
        type: 'object',
        properties: { verdict: { type: 'string', enum: ['regenerate'] }, segments: keep, change: reason, reason },
        required: ['verdict', 'segments', 'reason'],
      },
    ],
  };
  const FLAT = {
    type: 'object',
    properties: {
      verdict: { type: 'string', enum: ['accept', 'truncate', 'regenerate'] },
      keep,
      reason,
      segments: keep,
      change: reason,
    },
    required: ['verdict', 'reason'],
  };

  it("merges the variants: alike kept, enums joined, required the variants' common ones", () => {
    expect(flatToolParameters(ANALYZER)).toEqual(FLAT);
  });

  it('gives a property the variants describe differently, beyond its enum, as an anyOf of its schemas', () => {
    const short = { type: 'string', maxLength: 2 };
    const long = { type: 'string', maxLength: 200 };
    expect(
      flatToolParameters({
        type: 'object',
        anyOf: [
          { type: 'object', properties: { a: short }, required: ['a'] },
          { type: 'object', properties: { a: long } },
        ],
      }),
    ).toEqual({ type: 'object', properties: { a: { anyOf: [short, long] } }, required: [] });
  });

  it('returns anything else unchanged, the same object', () => {
    const cases = [
      { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      { type: 'object' },
      { type: 'object', anyOf: [] },
      { type: 'object', anyOf: [{ type: 'string' }] },
      { type: 'object', anyOf: [{ type: 'object', properties: { a: keep } }], properties: { a: keep } },
      { type: 'object', anyOf: [{ type: 'object', properties: { a: keep }, required: 'a' }] },
    ];
    expect(cases.map((c) => flatToolParameters(c) === c)).toEqual(cases.map(() => true));
  });

  it('sends the tools flattened when the entry says flat, as written when it does not', async () => {
    const reply = { type: 'function' as const, function: { name: 'reply', description: 'r', parameters: ANALYZER } };
    const tools = [reply, ...TOOLS];
    const request = { ...REQUEST, tools, requireToolCall: true };
    const fake = streaming({ content: ['x'] });
    const flatTools = [{ ...reply, function: { ...reply.function, parameters: FLAT } }, ...TOOLS];
    await call(fake, { request, toolParameters: 'flat' }, { ...REQUIRED_BODY, tools: flatTools });
    await call(fake, { request }, { ...REQUIRED_BODY, tools });
    expect(fake.bodies().map((b) => (b as { tools: unknown }).tools)).toEqual([flatTools, tools]);
  });
});

describe('chatCompletion: assembling the stream (R1, R2b, A1)', () => {
  it('returns the text of content fragments, streaming each as part text in order', async () => {
    const deltas: ModelDelta[] = [];
    const result = await still(streaming({ content: ['Hello', ' there', '.'] }), { onDelta: (d) => deltas.push(d) });
    // The opening chunk, three content chunks, the finish chunk and the usage chunk.
    expect(result).toEqual({ response: { ok: true, text: 'Hello there.', toolCalls: [] }, stats: stats(0, 6, USAGE) });
    expect(deltas).toEqual([
      { part: 'text', text: 'Hello' },
      { part: 'text', text: ' there' },
      { part: 'text', text: '.' },
    ]);
  });

  it('assembles a tool call whose arguments arrive across several chunks, streaming each fragment with its index and name', async () => {
    const deltas: ModelDelta[] = [];
    const result = await still(
      streaming({ toolCalls: [reply('c1', ['{', '"text"', ': "Hi', ' there."', '}'])] }),
      { request: REQUIRED, onDelta: (d) => deltas.push(d) },
      REQUIRED_BODY,
    );
    expect(result).toEqual({
      response: { ok: true, text: '', toolCalls: [{ id: 'c1', name: 'reply', arguments: { text: 'Hi there.' } }] },
      // The opening chunk, five argument fragments, the finish chunk and the usage chunk.
      stats: stats(0, 8, USAGE),
    });
    expect(deltas).toEqual(
      ['{', '"text"', ': "Hi', ' there."', '}'].map((text) => ({ part: 'tool_args', index: 0, name: 'reply', text })),
    );
  });

  it('assembles two tool calls in index order', async () => {
    const result = await still(
      streaming({
        toolCalls: [
          { id: 'l1', name: 'list_agents', fragments: ['{', '}'] },
          { id: 's1', name: 'send_message', fragments: ['{"to":"hewo-2",', '"text":"hi"}'] },
        ],
      }),
    );
    expect(result).toEqual({
      response: {
        ok: true,
        text: '',
        toolCalls: [
          { id: 'l1', name: 'list_agents', arguments: {} },
          { id: 's1', name: 'send_message', arguments: { to: 'hewo-2', text: 'hi' } },
        ],
      },
      // The opening chunk, two fragments of each call, the finish chunk and the usage chunk.
      stats: stats(0, 7, USAGE),
    });
  });

  it('streams reasoning_content as part thinking, before the call, and leaves it out of the text (R9)', async () => {
    const deltas: ModelDelta[] = [];
    const result = await still(
      streaming({ reasoning: ['The user', ' wants a greeting.'], toolCalls: [reply('c1', ['{"text":"Hi."}'])] }),
      { chatDefaults: THINKING, request: REQUIRED, onDelta: (d) => deltas.push(d) },
      THINKING_BODY,
    );
    // The same ChatResponse as the stream without thinking; the two thinking chunks counted beside it.
    const plain = await still(
      streaming({ toolCalls: [reply('c1', ['{"text":"Hi."}'])] }),
      { request: REQUIRED },
      REQUIRED_BODY,
    );
    const response = { ok: true, text: '', toolCalls: [{ id: 'c1', name: 'reply', arguments: { text: 'Hi.' } }] };
    expect(result).toEqual({ response, stats: stats(0, 6, USAGE) });
    expect(plain).toEqual({ response, stats: stats(0, 4, USAGE) });
    expect(deltas).toEqual([
      { part: 'thinking', text: 'The user' },
      { part: 'thinking', text: ' wants a greeting.' },
      { part: 'tool_args', index: 0, name: 'reply', text: '{"text":"Hi."}' },
    ]);
  });

  it("returns the usage chunk's counts and the stream's statistics beside the response (R8)", async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const result = await complete(streaming({ progress: 2, content: ['a', 'b'] }));
    expect(result).toEqual({
      response: { ok: true, text: 'ab', toolCalls: [] },
      stats: {
        // The clock stands still: the first output came 0 ms after the request.
        ttfcMs: 0,
        // Two progress chunks, the opening chunk, two content chunks, the finish chunk, the usage chunk.
        chunks: 7,
        promptTokens: 42,
        completionTokens: 7,
        cachedTokens: 40,
      },
    });
  });

  it('gives the same result with no onDelta as with one (R1, A1)', async () => {
    const script: StreamScript = { reasoning: ['hmm'], content: ['x'], toolCalls: [reply('c1', ['{"text":', '"y"}'])] };
    const expected = {
      response: { ok: true, text: 'x', toolCalls: [{ id: 'c1', name: 'reply', arguments: { text: 'y' } }] },
      // The opening, reasoning and content chunks, two argument fragments, the finish chunk and the usage chunk; the
      // first output 0 ms after the request either way.
      stats: stats(0, 7, USAGE),
    };
    const deltas: ModelDelta[] = [];
    const withSink = await still(
      streaming(script),
      { request: REQUIRED, onDelta: (d) => deltas.push(d) },
      REQUIRED_BODY,
    );
    expect(deltas).toHaveLength(4);
    const without = await still(streaming(script), { request: REQUIRED }, REQUIRED_BODY);
    expect(withSink).toEqual(expected);
    expect(without).toEqual(expected);
  });

  it("tells onFinishReason the stream's finish_reason once, on an ok answer alone (openai-compatible-endpoint R12)", async () => {
    const told: string[] = [];
    const onFinishReason = (r: string) => told.push(r);
    expect((await call(streaming({ content: ['x'] }), { onFinishReason })).ok).toBe(true);
    expect((await call(streaming({ content: ['x'], finishReason: 'length' }), { onFinishReason })).ok).toBe(true);
    expect(
      (
        await still(
          streaming({ toolCalls: [reply('c1', ['{"text":"y"}'])] }),
          { request: REQUIRED, onFinishReason },
          REQUIRED_BODY,
        )
      ).response.ok,
    ).toBe(true);
    expect(told).toEqual(['stop', 'length', 'tool_calls']);
    // A failed answer — no usage chunk, so bad_response — tells nobody, though its stream had a finish_reason.
    expect(await call(streaming({ content: ['x'], usage: null }), { onFinishReason })).toEqual({
      ok: false,
      reason: 'bad_response',
      detail: 'the stream has no usage chunk',
    });
    expect(told).toEqual(['stop', 'length', 'tool_calls']);
  });

  it("tells onStreamFinishReason the stream's finish_reason once whenever its finish chunk was read, a failed answer's too (inspectable-logs R2)", async () => {
    const told: string[] = [];
    const onStreamFinishReason = (r: string) => told.push(r);
    expect((await call(streaming({ content: ['x'] }), { onStreamFinishReason })).ok).toBe(true);
    // Failed after its finish chunk, the body read whole (no usage chunk): told, with its finish_reason.
    expect(
      await call(streaming({ content: ['x'], finishReason: 'length', usage: null }), { onStreamFinishReason }),
    ).toEqual({ ok: false, reason: 'bad_response', detail: 'the stream has no usage chunk' });
    // Failed after its finish chunk while the body was still being read (a second usage chunk): told as well.
    const chunks = llamaChunks({ content: ['x'], finishReason: 'tool_calls' });
    const usage = present(chunks.at(-2), 'usage chunk');
    expect(
      await call(raw(sseText([...chunks.slice(0, -1), usage, present(chunks.at(-1), 'done chunk')])), {
        onStreamFinishReason,
      }),
    ).toEqual({ ok: false, reason: 'bad_response', detail: 'a second usage chunk' });
    // No finish chunk at all (cut before it): nobody told.
    expect(
      await call(new FakeFetch(() => sseResponse(llamaChunks({ content: ['x'] }).slice(0, 2))), {
        onStreamFinishReason,
      }),
    ).toEqual({ ok: false, reason: 'bad_response', detail: 'the stream ended before data: [DONE]' });
    expect(told).toEqual(['stop', 'length', 'tool_calls']);
  });

  it('sends no delta for progress chunks, the opening chunk or an empty fragment', async () => {
    const deltas: ModelDelta[] = [];
    const result = await still(streaming({ progress: 3, content: ['', 'x', ''] }), { onDelta: (d) => deltas.push(d) });
    expect(deltas).toEqual([{ part: 'text', text: 'x' }]);
    // Each is a chunk all the same: three progress chunks, the opening chunk, three content chunks, finish and usage.
    expect(result).toEqual({ response: { ok: true, text: 'x', toolCalls: [] }, stats: stats(0, 9, USAGE) });
  });

  // openai-compatible-endpoint R20, A9: the route writes a keep-alive for each prompt-reading progress chunk, so the
  // reader reports each one, in order with the thinking and text it already reports, and nothing else of it.
  it('progress signal: onProgress once for each prompt_progress chunk, in order with the deltas', async () => {
    const heard: unknown[] = [];
    const [first, ...rest] = llamaChunks({ progress: 2, reasoning: ['Hm'], content: ['Hi'] });
    // A third progress chunk after the thinking, as a server reading a long prompt in batches might send it.
    const third = { ...(first as Record<string, unknown>), prompt_progress: { total: 6010, processed: 6010 } };
    const chunks = [first, rest[0], rest[1], rest[2], third, ...rest.slice(3)] as (Record<string, unknown> | string)[];
    const result = await still(new FakeFetch(() => sseResponse(chunks)), {
      onDelta: (d) => heard.push(d),
      onProgress: () => heard.push('progress'),
    });
    expect(heard).toEqual([
      'progress',
      'progress',
      { part: 'thinking', text: 'Hm' },
      'progress',
      { part: 'text', text: 'Hi' },
    ]);
    // Three progress chunks, the opening, the thinking, the text, the finish and the usage chunk: each still a chunk.
    expect(result).toEqual({ response: { ok: true, text: 'Hi', toolCalls: [] }, stats: stats(0, 8, USAGE) });
  });

  it('progress signal: a throwing onProgress is DeltaSinkFailed with its cause, never a model failure', async () => {
    const bug = new TypeError('keep-alive failed: a harness bug');
    const error = (await call(streaming({ progress: 1, content: ['Hi'] }), {
      onProgress: () => {
        throw bug;
      },
    }).catch((e: unknown) => e)) as Error;
    expect(error).toBeInstanceOf(DeltaSinkFailed);
    expect([error.message, error.cause]).toEqual([
      'publishing a model delta failed: keep-alive failed: a harness bug',
      bug,
    ]);
  });

  // The failure seen on llama.cpp 0.5.0 before the prefill: qwen3-8b wrote text until max_tokens and made no call,
  // and the gateway answered ok, so the agent reported "answered with text instead of a tool call" — not the cause.
  it('returns truncated when a required tool call never came because the output hit max_tokens', async () => {
    const result = await still(
      streaming({ content: ['I will think about which tool', ' to call first, and then'], finishReason: 'length' }),
      { request: REQUIRED },
      REQUIRED_BODY,
    );
    expect(result).toEqual({
      response: {
        ok: false,
        reason: 'truncated',
        detail:
          'the output reached the token limit (max_tokens 64) before a complete tool call: I will think about which tool to call first, and then',
      },
      // A truncated stream is complete: the opening, two content, finish and usage chunks, and the usage's counts,
      // which the daemon charges to the conversation's budget.
      stats: stats(0, 5, USAGE),
    });
  });

  it('returns truncated, not bad_response, when the limit cut a required call off mid-arguments', async () => {
    const result = await still(
      streaming({ toolCalls: [reply('c1', ['{"text":'])], finishReason: 'length' }),
      { request: REQUIRED },
      REQUIRED_BODY,
    );
    expect(result).toEqual({
      response: {
        ok: false,
        reason: 'truncated',
        detail:
          'the output reached the token limit (max_tokens 64) before a complete tool call: tool call reply has arguments that are not JSON: {"text":',
      },
      stats: stats(0, 4, USAGE),
    });
  });

  // Capture 2: at max_tokens 40 the whole budget went to thinking and the stream ended length with no call.
  it('returns truncated saying the cut came while thinking when the limit passed before any output but thinking (R9)', async () => {
    const result = await still(
      streaming({ reasoning: ['Okay, the user', ' wants'], finishReason: 'length' }),
      { chatDefaults: THINKING, request: REQUIRED },
      THINKING_BODY,
    );
    expect(result).toEqual({
      response: {
        ok: false,
        reason: 'truncated',
        detail:
          'the output reached the token limit (max_tokens 64) while thinking, before any tool call: Okay, the user wants',
      },
      stats: stats(0, 5, USAGE),
    });
  });

  it('says the cut came after thinking when the call had begun', async () => {
    const result = await still(
      streaming({ reasoning: ['ok'], toolCalls: [reply('c1', ['{"te'])], finishReason: 'length' }),
      { chatDefaults: THINKING, request: REQUIRED },
      THINKING_BODY,
    );
    expect(result).toEqual({
      response: {
        ok: false,
        reason: 'truncated',
        detail:
          'the output reached the token limit (max_tokens 64) before a complete tool call: tool call reply has arguments that are not JSON: {"te',
      },
      stats: stats(0, 5, USAGE),
    });
  });

  it('still returns bad_response for malformed arguments that the limit did not cut', async () => {
    const result = await still(
      streaming({ toolCalls: [reply('c1', ['{"text":'])] }),
      { request: REQUIRED },
      REQUIRED_BODY,
    );
    expect(result).toEqual({
      response: {
        ok: false,
        reason: 'bad_response',
        detail: 'tool call reply has arguments that are not JSON: {"text":',
      },
      stats: stats(0, 4, USAGE),
    });
  });

  it.each([
    [
      'a required call that ended normally with text only',
      REQUIRED,
      { content: ['Hi.'] },
      { ok: true, text: 'Hi.', toolCalls: [] },
      4,
      REQUIRED_BODY,
    ],
    [
      'a truncated answer when no call was required',
      { ...REQUEST, tools: TOOLS },
      { content: ['Hi th'], finishReason: 'length' },
      { ok: true, text: 'Hi th', toolCalls: [] },
      4,
      { ...BODY, tools: TOOLS },
    ],
    [
      'a required call that arrived whole before the limit',
      REQUIRED,
      {
        toolCalls: [{ id: 'x', name: 'send_message', fragments: ['{"to":"user",', '"text":"hi"}'] }],
        finishReason: 'length',
      },
      { ok: true, text: '', toolCalls: [{ id: 'x', name: 'send_message', arguments: { to: 'user', text: 'hi' } }] },
      5,
      REQUIRED_BODY,
    ],
  ] as const)('is not truncated for %s', async (_, request, script, expected, chunks, body) => {
    await expect(still(streaming(script), { request }, body)).resolves.toEqual({
      response: expected,
      stats: stats(0, chunks, USAGE),
    });
  });

  it.each([
    [
      'arguments that are not JSON',
      { id: 'c', name: 'f', fragments: ['{nope'] },
      'tool call f has arguments that are not JSON: {nope',
    ],
    [
      'arguments that are not an object',
      { id: 'c', name: 'f', fragments: ['[1]'] },
      'tool call f has arguments that are not an object: [1]',
    ],
    ['a call with no id', { id: '', name: 'f', fragments: ['{}'] }, 'tool call f has no id'],
  ])('returns bad_response for %s', async (_, toolCall, detail) => {
    // The opening chunk, the call's one fragment, the finish chunk and the usage chunk: a complete stream.
    expect(await still(streaming({ toolCalls: [toolCall] }))).toEqual({
      response: { ok: false, reason: 'bad_response', detail },
      stats: stats(0, 4, USAGE),
    });
  });

  it("returns bad_response for a tool-call fragment that arrives before its call's name", async () => {
    const chunk = {
      choices: [{ index: 0, finish_reason: null, delta: { tool_calls: [{ index: 0, function: { arguments: '{' } }] } }],
    };
    // Refused at its first chunk, counted, before any output.
    expect(await still(raw(sseText([chunk, ...llamaChunks({}).slice(1)])))).toEqual({
      response: { ok: false, reason: 'bad_response', detail: 'tool call 0 streamed arguments before its name' },
      stats: stats(null, 1),
    });
  });

  it('returns bad_response for a tool call whose index leaves a gap', async () => {
    const chunk = {
      choices: [
        {
          index: 0,
          finish_reason: null,
          delta: { tool_calls: [{ index: 1, id: 'a', function: { name: 'f', arguments: '{}' } }] },
        },
      ],
    };
    // The gap is found once the stream is whole: its chunk, the finish chunk and the usage chunk were read.
    expect(await still(raw(sseText([chunk, ...llamaChunks({}).slice(1)])))).toEqual({
      response: { ok: false, reason: 'bad_response', detail: 'the stream has tool calls at indexes 1, not 0 to 1' },
      stats: stats(0, 3, USAGE),
    });
  });
});

describe('chatCompletion: a stream short of complete is bad_response (R2b, A1)', () => {
  const chunks = llamaChunks({ content: ['Hello.'] });
  const done = present(chunks.at(-1), 'done chunk');
  const usage = present(chunks.at(-2), 'usage chunk');
  const finish = present(chunks.at(-3), 'finish chunk');
  const output = chunks.slice(0, -3);
  /** The first 200 characters of a chunk the stream should not have sent, as the detail quotes it. */
  const FINISH_QUOTED =
    '{"created":1790000000,"id":"chatcmpl-test","model":"m","system_fingerprint":"b11146-7fe450e19","object":"chat.completion.chunk","choices":[{"finish_reason":"stop","index":0,"delta":{}}],"timings":{"pr';
  const OUTPUT_QUOTED =
    '{"created":1790000000,"id":"chatcmpl-test","model":"m","system_fingerprint":"b11146-7fe450e19","object":"chat.completion.chunk","choices":[{"finish_reason":null,"index":0,"delta":{"content":"Hello."}}';

  it.each([
    [
      'closes before data: [DONE]',
      sseText(chunks.slice(0, -1)),
      'the stream ended before data: [DONE]',
      stats(0, 4, USAGE),
    ],
    ['has no usage chunk', sseText([...output, finish, done]), 'the stream has no usage chunk', stats(0, 3)],
    [
      'has no finish_reason chunk',
      sseText([...output, usage, done]),
      'a usage chunk before the chunk with finish_reason',
      stats(0, 3),
    ],
    [
      'has two finish_reason chunks',
      sseText([...output, finish, finish, usage, done]),
      `a chunk after the one with finish_reason: ${FINISH_QUOTED}`,
      stats(0, 4),
    ],
    [
      'sends output after its finish_reason chunk',
      sseText([...output, finish, present(output.at(-1), 'last output chunk'), usage, done]),
      `a chunk after the one with finish_reason: ${OUTPUT_QUOTED}`,
      stats(0, 4),
    ],
    [
      'has two usage chunks',
      sseText([...output, finish, usage, usage, done]),
      'a second usage chunk',
      stats(0, 5, USAGE),
    ],
    // [DONE] ends the chunks: the one after it is refused before it is counted.
    ['sends a chunk after data: [DONE]', sseText([...chunks, usage]), 'data after data: [DONE]', stats(0, 4, USAGE)],
    [
      'has a line that is not JSON',
      `${sseText(output)}data: {"choices":[{"delta":\n\n${sseText([finish, usage, done])}`,
      'not JSON: {"choices":[{"delta":',
      stats(0, 2),
    ],
    [
      'has a line that is not SSE data',
      `${sseText(output)}garbage\n\n${sseText([finish, usage, done])}`,
      'not an SSE data line: garbage',
      stats(0, 2),
    ],
    [
      'has a chunk without a choices array',
      sseText([...output, { id: 'x' }, finish, usage, done]),
      'a chunk without a choices array: {"id":"x"}',
      stats(0, 3),
    ],
    [
      'is a JSON body, not a stream',
      JSON.stringify({ choices: [{ message: { content: 'hi' } }] }),
      'not an SSE data line: {"choices":[{"message":{"content":"hi"}}]}',
      stats(null, 0),
    ],
    ['is empty', '', 'the stream ended before data: [DONE]', stats(null, 0)],
    // StreamReader's own refusals of a chunk out of shape (R2b: anything short of a complete stream).
    [
      'has a JSON chunk that is not an object',
      `${sseText(output)}data: [1]\n\n${sseText([finish, usage, done])}`,
      'a chunk that is not an object: [1]',
      stats(0, 2),
    ],
    [
      'has a delta whose tool_calls is not an array',
      sseText([
        ...output,
        { choices: [{ index: 0, finish_reason: null, delta: { tool_calls: {} } }] },
        finish,
        usage,
        done,
      ]),
      'tool_calls is not an array: {}',
      stats(0, 3),
    ],
    [
      'has a finish_reason that is not a string',
      sseText([...output, { choices: [{ index: 0, finish_reason: 1, delta: {} }] }, usage, done]),
      'finish_reason is not a string: 1',
      stats(0, 3),
    ],
    [
      'has a tool-call fragment with a negative index',
      sseText([
        ...output,
        {
          choices: [
            {
              index: 0,
              finish_reason: null,
              delta: { tool_calls: [{ index: -1, id: 'a', function: { name: 'f', arguments: '{}' } }] },
            },
          ],
        },
        finish,
        usage,
        done,
      ]),
      'a tool-call fragment without an index: {"index":-1,"id":"a","function":{"name":"f","arguments":"{}"}}',
      stats(0, 3),
    ],
    [
      'has a tool-call fragment with no index',
      sseText([
        ...output,
        {
          choices: [
            {
              index: 0,
              finish_reason: null,
              delta: { tool_calls: [{ id: 'a', function: { name: 'f', arguments: '{}' } }] },
            },
          ],
        },
        finish,
        usage,
        done,
      ]),
      'a tool-call fragment without an index: {"id":"a","function":{"name":"f","arguments":"{}"}}',
      stats(0, 3),
    ],
  ])('when the stream %s', async (_, body, detail, expected) => {
    // Each refusal counts the JSON chunks read up to it, the offending one included once parsed as a chunk.
    expect(await still(raw(body))).toEqual({
      response: { ok: false, reason: 'bad_response', detail },
      stats: expected,
    });
  });

  it.each([
    [
      'without usage.prompt_tokens_details.cached_tokens',
      { completion_tokens: 19, prompt_tokens: 1882, total_tokens: 1901 },
      'usage.prompt_tokens_details.cached_tokens is not a non-negative integer: null',
    ],
    [
      'with a negative prompt_tokens',
      { ...STREAM_USAGE, prompt_tokens: -1 },
      'usage.prompt_tokens is not a non-negative integer: -1',
    ],
    [
      'without completion_tokens',
      { prompt_tokens: 3, prompt_tokens_details: { cached_tokens: 0 } },
      'usage.completion_tokens is not a non-negative integer: null',
    ],
    [
      'with a count that is not an integer',
      { ...STREAM_USAGE, prompt_tokens_details: { cached_tokens: 1.5 } },
      'usage.prompt_tokens_details.cached_tokens is not a non-negative integer: 1.5',
    ],
  ])('when its usage chunk arrives %s, naming the field', async (_, usage, detail) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const result = await complete(streaming({ content: ['x'], usage }));
    // The opening, content, finish and usage chunks were read; the usage was refused, so no count is kept.
    expect(result).toEqual({ response: { ok: false, reason: 'bad_response', detail }, stats: stats(0, 4) });
  });

  it('never returns a shorter answer: a stream cut after its text is not ok', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const result = await complete(raw(sseText(output)));
    expect(result).toEqual({
      response: { ok: false, reason: 'bad_response', detail: 'the stream ended before data: [DONE]' },
      stats: stats(0, 2),
    });
  });
});

describe('chatCompletion: failures from the model server', () => {
  // Capture 6: a prompt over the context size is a plain HTTP 400 JSON body, not a stream.
  it('returns upstream_error with the status and up to 500 characters of the body on a non-2xx', async () => {
    const body = JSON.stringify({
      error: {
        code: 400,
        message: `the request exceeds the available context size, try increasing it ${'x'.repeat(600)}`,
        type: 'exceed_context_size_error',
      },
    });
    const result = await still(
      new FakeFetch(() => new Response(body, { status: 400, headers: { 'content-type': 'application/json' } })),
    );
    // An error body is no stream: no chunk and no count.
    expect(result).toEqual({
      response: { ok: false, reason: 'upstream_error', detail: `HTTP 400: ${body.slice(0, 500)}` },
      stats: NO_STATS,
    });
  });

  it('returns upstream_error when the stream itself reports an error', async () => {
    const error = { error: { code: 500, message: 'slot unavailable', type: 'server_error' } };
    const result = await still(raw(sseText([present(llamaChunks({})[0], 'first llama chunk'), error])));
    expect(result).toEqual({
      response: {
        ok: false,
        reason: 'upstream_error',
        detail: `the stream reported an error: ${JSON.stringify(error)}`,
      },
      // Two JSON chunks received, the error report one of them (R8: "the JSON chunks received"); no output came.
      stats: stats(null, 2),
    });
  });

  it.each([
    [200, 'bad_response', 'HTTP 200 with no body'],
    [503, 'upstream_error', 'HTTP 503 with no body'],
  ] as const)('returns an answer of HTTP %s with no body as %s', async (status, reason, detail) => {
    await expect(still(new FakeFetch(() => new Response(null, { status })))).resolves.toEqual({
      response: { ok: false, reason, detail },
      stats: NO_STATS,
    });
  });

  it('returns unavailable when the connection fails', async () => {
    const fake = new FakeFetch(() => Promise.reject(new TypeError('fetch failed')));
    await expect(still(fake)).resolves.toEqual({
      response: { ok: false, reason: 'unavailable', detail: 'fetch failed' },
      stats: NO_STATS,
    });
  });

  it('returns unavailable, as data, when the server cuts the stream off mid-body', async () => {
    const cut = new FakeFetch(() => {
      let reads = 0;
      return new Response(
        new ReadableStream<Uint8Array>({
          // The first read gets two chunks; the second finds the connection gone.
          pull(controller) {
            reads += 1;
            if (reads === 1)
              controller.enqueue(new TextEncoder().encode(sseText(llamaChunks({ content: ['Hel'] }).slice(0, 2))));
            else controller.error(new TypeError('terminated'));
          },
        }),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    const result = await complete(cut);
    expect(result).toEqual({
      response: { ok: false, reason: 'unavailable', detail: 'the response body was cut off: terminated' },
      // The opening chunk and "Hel" came before the cut: output began, and no usage chunk ever came.
      stats: stats(0, 2),
    });
  });
});

/**
 * A completion captured from the pinned llama-server 0.5.0 (build 11146) at a clean commit, not streamed: hewo-1's
 * turn sent twice, the second served from the slot's prompt cache (evals/probes/prompt-prefix-2026-09-28/capture-usage.mjs).
 * Streamed here as a synthetic stream of the same call and usage, until step 4 of model-streaming captures the pair.
 */
const CAPTURED = JSON.parse(
  readFileSync(
    join(import.meta.dirname, '..', 'fixtures', 'probes', 'prompt-prefix-2026-09-28', 'capture-usage.json'),
    'utf8',
  ),
) as {
  llamaServer: string;
  response: {
    usage: Record<string, unknown>;
    choices: [{ message: { tool_calls: [{ id: string; function: { name: string; arguments: string } }] } }];
  };
};

describe('the prompt token counts beside the response (prompt-prefix R10, A6)', () => {
  it('returns both counts from the usage of a captured llama-server 0.5.0 response, and the ChatResponse unchanged', async () => {
    expect(CAPTURED.llamaServer).toBe('version: 0.5.0 (build 11146, commit 7fe450e19)');
    const captured = CAPTURED.response.choices[0].message.tool_calls[0];
    const args = captured.function.arguments;
    vi.useFakeTimers({ toFake: ['Date'] });
    const result = await complete(
      streaming({
        toolCalls: [{ id: captured.id, name: captured.function.name, fragments: [args.slice(0, 5), args.slice(5)] }],
        usage: CAPTURED.response.usage,
      }),
      { request: REQUIRED },
      [REQUIRED_BODY],
    );
    expect(result.response).toEqual({
      ok: true,
      text: '',
      toolCalls: [{ id: 'AVYkMJSHLqcSmVJyWxRRM9f2vmY6aPiL', name: 'reply', arguments: { text: 'Good morning.' } }],
    });
    // The opening chunk, the call's two fragments, the finish chunk and the usage chunk; the capture's three counts.
    expect(result.stats).toEqual(stats(0, 5, [1882, 19, 1881]));
  });
});

/**
 * model-streaming A1: pairs captured from the pinned llama-server 0.5.0 (build 11146) on both chat models the gate
 * runs — the same request sent whole (`stream: false`) and streamed — by evals/probes/model-streaming-2026-09-29/
 * capture.mjs at a clean commit. The streamed result must equal the whole one in ok, text, tool-call names and
 * arguments, and failure reason (never ids or details).
 */
const CAPTURES = join(import.meta.dirname, '..', 'fixtures', 'probes', 'model-streaming-2026-09-29', 'captures');
/**
 * The 27B's two studio runs of 2026-11-18, each call's first output (`ttfcMs`): the largest, 33,920 ms, of 64. Their
 * daemon logs name the machine's home, so no copy of them ships (docs/plans/archive/oss-release.md R11, R12): the internal
 * tests/unit/model-gateway-records.test.ts reads these two figures from the records themselves.
 */
const STUDIO_FIRST_OUTPUT = { calls: 64, largestMs: 33_920 } as const;
interface Capture {
  readonly commit: string;
  readonly dirty: boolean;
  readonly llamaServer: string;
  readonly model: string;
  readonly case: string;
  /** The request sent both ways: its sampling fields, model, messages and max_tokens, and tools when a call was required. */
  readonly request: Readonly<Record<string, unknown>> & {
    readonly messages: readonly { readonly role: string; readonly content: string }[];
    readonly max_tokens: number;
    readonly tools?: readonly unknown[];
    readonly tool_choice?: string;
    readonly chat_template_kwargs?: { readonly enable_thinking?: boolean };
  };
  readonly whole: { readonly status: number; readonly type: string; readonly text: string };
  readonly stream: { readonly status: number; readonly type: string; readonly text: string };
}
const PAIRS = [
  ...['text', 'tool-call', 'cut-by-max-tokens', 'over-context', 'thinking', 'thinking-cut'].map(
    (c) => `qwen3-8b-q4_k_m-${c}`,
  ),
  ...['text', 'tool-call', 'cut-by-max-tokens', 'over-context'].map((c) => `ministral-3-8b-instruct-2512-q4_k_m-${c}`),
];
const readCapture = (name: string) => JSON.parse(readFileSync(join(CAPTURES, `${name}.json`), 'utf8')) as Capture;

/**
 * Each pair's statistics as the streamed capture gives them, the clock standing still: its JSON chunks (the `data: {`
 * lines of `stream.text`) and its usage chunk's prompt, completion and cached counts. An over-context capture is an
 * HTTP 400 body, no stream: no chunk and no count.
 */
const PAIR_STATS: Readonly<Record<string, ReturnType<typeof stats>>> = {
  'qwen3-8b-q4_k_m-text': stats(0, 12, [18, 8, 17]),
  'qwen3-8b-q4_k_m-tool-call': stats(0, 14, [1930, 19, 1929]),
  'qwen3-8b-q4_k_m-cut-by-max-tokens': stats(0, 9, [1930, 12, 1929]),
  'qwen3-8b-q4_k_m-over-context': stats(null, 0),
  'qwen3-8b-q4_k_m-thinking': stats(0, 100, [1924, 111, 1923]),
  'qwen3-8b-q4_k_m-thinking-cut': stats(0, 43, [1924, 40, 1923]),
  'ministral-3-8b-instruct-2512-q4_k_m-text': stats(0, 12, [541, 8, 540]),
  'ministral-3-8b-instruct-2512-q4_k_m-tool-call': stats(0, 14, [1851, 11, 1850]),
  'ministral-3-8b-instruct-2512-q4_k_m-cut-by-max-tokens': stats(0, 14, [1851, 11, 1850]),
  'ministral-3-8b-instruct-2512-q4_k_m-over-context': stats(null, 0),
};

/** A ChatResponse in R1's terms: ok, text and the calls' names and arguments, or the failure reason (never ids or details). */
type Outcome =
  | { readonly ok: true; readonly text: string; readonly toolCalls: readonly { name: string; arguments: unknown }[] }
  | { readonly ok: false; readonly reason: string };
const HELLO_WORLD = {
  ok: true,
  text: '',
  toolCalls: [{ name: 'reply', arguments: { text: 'Hello World.' } }],
} as const;

/**
 * Each pair's expected outcome, written from reading its whole (`stream: false`) answer: that answer's HTTP status and
 * finish_reason, and the outcome the streamed call must equal. A required call the token limit cut — no call, or one
 * whose arguments are not whole JSON — is truncated (R9); a prompt over the context is an HTTP 400, upstream_error.
 * `note` says what the pair's name does not.
 */
const PAIR_OUTCOMES: Readonly<
  Record<
    string,
    { readonly whole: readonly [number, string | null]; readonly outcome: Outcome; readonly note?: string }
  >
> = {
  'qwen3-8b-q4_k_m-text': {
    whole: [200, 'stop'],
    outcome: { ok: true, text: 'Hello, how can I help?', toolCalls: [] },
  },
  'qwen3-8b-q4_k_m-tool-call': { whole: [200, 'tool_calls'], outcome: HELLO_WORLD },
  // max_tokens 12 cut the call at `{"text":`.
  'qwen3-8b-q4_k_m-cut-by-max-tokens': { whole: [200, 'length'], outcome: { ok: false, reason: 'truncated' } },
  'qwen3-8b-q4_k_m-over-context': { whole: [400, null], outcome: { ok: false, reason: 'upstream_error' } },
  'qwen3-8b-q4_k_m-thinking': { whole: [200, 'tool_calls'], outcome: HELLO_WORLD },
  // max_tokens 40 all went to thinking: no call came.
  'qwen3-8b-q4_k_m-thinking-cut': { whole: [200, 'length'], outcome: { ok: false, reason: 'truncated' } },
  'ministral-3-8b-instruct-2512-q4_k_m-text': {
    whole: [200, 'stop'],
    outcome: { ok: true, text: 'Hello, nice to meet you.', toolCalls: [] },
  },
  'ministral-3-8b-instruct-2512-q4_k_m-tool-call': { whole: [200, 'tool_calls'], outcome: HELLO_WORLD },
  // Its max_tokens of 12 did not cut it: the call ended in 11 tokens, both ways, as the tool-call pair's did.
  'ministral-3-8b-instruct-2512-q4_k_m-cut-by-max-tokens': {
    whole: [200, 'tool_calls'],
    outcome: HELLO_WORLD,
    note: 'not cut: its call ended within its max_tokens, an ok call',
  },
  'ministral-3-8b-instruct-2512-q4_k_m-over-context': {
    whole: [400, null],
    outcome: { ok: false, reason: 'upstream_error' },
  },
};

/** The whole answer as captured — its status, finish_reason, text and calls, their arguments as sent — read, not judged. */
function wholeAnswer(capture: Capture) {
  if (capture.whole.status !== 200) return { status: capture.whole.status, finish: null, text: '', calls: [] };
  const choice = (
    JSON.parse(capture.whole.text) as {
      choices: [
        {
          finish_reason: string;
          message: { content: string | null; tool_calls?: { function: { name: string; arguments: string } }[] };
        },
      ];
    }
  ).choices[0];
  return {
    status: capture.whole.status,
    finish: choice.finish_reason,
    text: choice.message.content ?? '',
    calls: (choice.message.tool_calls ?? []).map((c) => ({ name: c.function.name, arguments: c.function.arguments })),
  };
}

/**
 * The gateway's call of a capture's request, its model server answering with `streamText` as the capture's stream
 * did: the capture's sampling fields as the defaults, its max_tokens, a required call when it required one, and its
 * prefill as the model's tool-call marker. The one request sent must be the captured request but for the test's own
 * model, messages and tools: the same sampling fields and max_tokens, the prefill only when the capture sent it, and
 * the streaming fields.
 */
async function capturedCall(capture: Capture, streamText: string, onDelta?: (d: ModelDelta) => void) {
  const required = capture.request.tool_choice === 'required';
  const last = present(capture.request.messages.at(-1), "the capture's last message");
  const prefill = last.role === 'assistant' ? [last] : [];
  const notSampling = new Set(['model', 'messages', 'max_tokens', 'tools', 'tool_choice']);
  return complete(
    new FakeFetch(
      () =>
        new Response(streamText, { status: capture.stream.status, headers: { 'content-type': capture.stream.type } }),
    ),
    {
      toolCallStart: last.role === 'assistant' ? last.content : '<tool_call>\n',
      chatDefaults: Object.fromEntries(Object.entries(capture.request).filter(([key]) => !notSampling.has(key))),
      request: {
        ...REQUEST,
        maxTokens: capture.request.max_tokens,
        ...(required ? { tools: TOOLS, requireToolCall: true } : {}),
      },
      ...(onDelta === undefined ? {} : { onDelta }),
    },
    [
      {
        ...capture.request,
        model: ENDPOINT.model,
        messages: [...REQUEST.messages, ...prefill],
        ...(required ? { tools: TOOLS } : {}),
        ...STREAMING,
      },
    ],
  );
}

describe('the paired llama-server 0.5.0 captures: streamed equals whole (A1)', () => {
  it('covers every pair the plan names, captured at a clean commit from the pinned build', () => {
    for (const name of PAIRS) {
      const capture = readCapture(name);
      expect([capture.dirty, capture.llamaServer], name).toEqual([
        false,
        'version: 0.5.0 (build 11146, commit 7fe450e19)',
      ]);
    }
    expect(Object.keys(PAIR_OUTCOMES).sort(byCodeUnit)).toEqual([...PAIRS].sort(byCodeUnit));
  });

  /** A pair's test name: the capture's, and its note when the name alone would mislead. */
  const titled = (name: string): string => {
    const note = PAIR_OUTCOMES[name]?.note;
    return note === undefined ? name : `${name} (${note})`;
  };
  it.each(PAIRS.map((name) => [titled(name), name]))('%s', async (_, name) => {
    const capture = readCapture(name);
    const expected = present(PAIR_OUTCOMES[name], `the outcome of ${name}`);
    // The table's entry agrees with the whole answer it was written from; an ok one is that answer, in R1's terms.
    const whole = wholeAnswer(capture);
    expect([whole.status, whole.finish], 'the whole answer').toEqual(expected.whole);
    if (expected.outcome.ok)
      expect({
        ok: true,
        text: whole.text,
        toolCalls: whole.calls.map((c) => ({ name: c.name, arguments: JSON.parse(c.arguments) as unknown })),
      }).toEqual(expected.outcome);
    const deltas: ModelDelta[] = [];
    vi.useFakeTimers({ toFake: ['Date'] });
    const result = await capturedCall(capture, capture.stream.text, (d) => deltas.push(d));
    const { response } = result;
    const streamed = response.ok
      ? {
          ok: true,
          text: response.text,
          toolCalls: response.toolCalls.map((c) => ({ name: c.name, arguments: c.arguments })),
        }
      : { ok: false, reason: response.reason };
    expect(streamed).toEqual(expected.outcome);
    // The usage chunk carries all three counts on the pinned build (amendment 1): the capture's own, every chunk counted.
    expect(result.stats).toEqual(PAIR_STATS[name]);
    if (capture.stream.status === 200) {
      // The deltas rebuild the output.
      if (response.ok) {
        expect(
          deltas
            .filter((d) => d.part === 'text')
            .map((d) => d.text)
            .join(''),
        ).toBe(response.text);
        expect(
          response.toolCalls.map(
            (_, i) =>
              JSON.parse(
                deltas
                  .filter((d) => d.part === 'tool_args' && d.index === i)
                  .map((d) => d.text)
                  .join(''),
              ) as unknown,
          ),
        ).toEqual(response.toolCalls.map((c) => c.arguments));
      }
    }
    // Thinking streams first, and only with thinking on (R9).
    const thinking = deltas.filter((d) => d.part === 'thinking');
    expect(thinking.length > 0, 'thinking deltas').toBe(capture.request.chat_template_kwargs?.enable_thinking === true);
    // The whole budget went to thinking: the detail quotes the thinking's last 200 characters, here all 147 of it.
    if (name.endsWith('-thinking-cut'))
      expect(response).toEqual({
        ok: false,
        reason: 'truncated',
        detail:
          'the output reached the token limit (max_tokens 40) while thinking, before any tool call: Okay, the user wants me to say "Hello World". Since I\'m hewo-1, and the user directly addressed me, I should use the reply function to answer them.',
      });
  });

  // No captured Ministral stream ends at the token limit (the cut-by-max-tokens pair above was not cut), so here its
  // tool-call capture's own stream is cut by hand as the limit cuts one: the fragments after `Hello` dropped and its
  // finish_reason made length. It must end truncated as Qwen3's captured cut does; a recapture of the pair with a
  // max_tokens that cuts the call is the evidence A1 names (the review of 2026-10-27, R3-SEM-035).
  it("ministral-3-8b-instruct-2512-q4_k_m's own stream, cut by hand inside its call, is truncated", async () => {
    const capture = readCapture('ministral-3-8b-instruct-2512-q4_k_m-tool-call');
    const chunks = capture.stream.text.split('\n\n').filter((chunk) => chunk !== '');
    const fragment = (chunk: string | undefined): unknown =>
      (
        JSON.parse(present(chunk, 'a chunk').slice('data: '.length)) as {
          choices: [{ delta: { tool_calls: [{ function: { arguments: string } }] } }];
        }
      ).choices[0].delta.tool_calls[0].function.arguments;
    // Two progress chunks and the opening chunk, the call's fragments, the finish, usage and [DONE] chunks.
    expect(chunks.slice(3, 12).map(fragment)).toEqual(['{', '"', 'text', '":', ' "', 'Hello', ' World', '."', '}']);
    const finish = present(chunks[12], 'the finish chunk');
    expect(finish).toContain('"finish_reason":"tool_calls"');
    expect(chunks.slice(13).map((c) => c.slice(0, 19))).toEqual(['data: {"choices":[]', 'data: [DONE]']);
    const cut = [
      ...chunks.slice(0, 9),
      finish.replace('"finish_reason":"tool_calls"', '"finish_reason":"length"'),
      ...chunks.slice(13),
    ];
    vi.useFakeTimers({ toFake: ['Date'] });
    expect(await capturedCall(capture, `${cut.join('\n\n')}\n\n`)).toEqual({
      response: {
        ok: false,
        reason: 'truncated',
        detail:
          'the output reached the token limit (max_tokens 1024) before a complete tool call: tool call reply has arguments that are not JSON: {"text": "Hello',
      },
      // Nine chunks to `Hello`, the finish chunk and the usage chunk, whose counts are the capture's own.
      stats: stats(0, 11, [1851, 11, 1850]),
    });
  });
});

describe('chatCompletion: bounded by inactivity, never by wall clock (R2, A2)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A model server whose stream the test feeds, and the request's signal. */
  function fed() {
    let stream: ReturnType<typeof manualStream> | undefined;
    let signal: AbortSignal | undefined;
    const fake = new FakeFetch((_url, init) => {
      signal = present(present(init, 'fetch init').signal, 'abort signal');
      stream = manualStream(signal);
      return stream.response;
    });
    return {
      fake,
      get stream() {
        return present(stream, 'stream');
      },
      get signal() {
        return present(signal, 'signal');
      },
    };
  }
  const progressChunk = sseText([present(llamaChunks({ progress: 1 })[0], 'progress chunk')]);

  it("pins the bounds to three times the largest of every recorded measurement (A9's two runs, capture 5, the 27B's studio runs of 2026-11-18), below the SDK's bound less 5 s", () => {
    type Measured = { dirty: boolean; llamaServer: string; max: { firstChunkMs: number; longestGapMs: number } };
    const read = (file: string) => JSON.parse(readFileSync(join(CAPTURES, '..', file), 'utf8')) as Measured;
    const runs = [read('measure-e241518.json'), read('measure.json')];
    for (const run of runs)
      expect([run.dirty, run.llamaServer]).toEqual([false, 'version: 0.5.0 (build 11146, commit 7fe450e19)']);
    expect(runs.map((r) => r.max)).toEqual([
      { firstChunkMs: 31_774, longestGapMs: 5_531 },
      { firstChunkMs: 32_670, longestGapMs: 5_411 },
    ]);
    // The 27B's two studio runs of 2026-11-18, each call's first output (`ttfcMs`, progress chunks excluded, so never
    // earlier than its first chunk): the largest, 33,920 ms, a call the agent's old 60 s bound cut
    // (evals/probes/first-call-timeouts-2026-11-18/records/, committed with their sha256).
    // Held to the records by tests/unit/model-gateway-records.test.ts.
    const studio = [STUDIO_FIRST_OUTPUT.largestMs];
    expect([STUDIO_FIRST_OUTPUT.calls, Math.max(...studio)]).toEqual([64, 33_920]);
    // The plan reviewer's capture 5 (2026-09-27, the plan's Context; no record file): 27 s to a queued first chunk, 11 s gap.
    const firstChunkMs = Math.max(27_000, ...studio, ...runs.map((r) => r.max.firstChunkMs));
    const longestGapMs = Math.max(11_000, ...runs.map((r) => r.max.longestGapMs));
    // The owner, 2026-11-18 (film-crew decision 86): three times what is observed, rounded up to a whole second.
    const rule = (ms: number) => Math.ceil((3 * ms) / 1000) * 1000;
    expect(CHAT_IDLE_BOUND_MS).toBe(rule(longestGapMs));
    expect(CHAT_QUEUE_BOUND_MS).toBe(rule(firstChunkMs));
    expect([CHAT_QUEUE_BOUND_MS, CHAT_IDLE_BOUND_MS]).toEqual([102_000, 33_000]);
    // For an agent's call the daemon's bound fires before the SDK's, and names the cause.
    expect(CHAT_QUEUE_BOUND_MS).toBeLessThan(AGENT_CHAT_TIMEOUT_MS - 5_000);
    expect(CHAT_IDLE_BOUND_MS).toBeLessThan(AGENT_CHAT_TIMEOUT_MS - 5_000);
  });

  it('fails timeout naming the queue bound when no chunk comes within it, and aborts the request', async () => {
    vi.useFakeTimers();
    const server = fed();
    const pending = complete(server.fake);
    await vi.advanceTimersByTimeAsync(CHAT_QUEUE_BOUND_MS - 1);
    expect(server.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toEqual({
      response: {
        ok: false,
        reason: 'timeout',
        detail: 'no chunk within the queue bound of 102000 ms after the request was sent',
      },
      stats: NO_STATS,
    });
    expect(server.signal.aborted).toBe(true);
  });

  it("counts the queue bound from the call's start: a call that waited for its model's server has the rest, and says so (idle-shutdown R2)", async () => {
    vi.useFakeTimers();
    const server = fed();
    const pending = complete(server.fake, { waitedMs: 15_000 });
    await vi.advanceTimersByTimeAsync(CHAT_QUEUE_BOUND_MS - 15_000 - 1);
    expect(server.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toEqual({
      response: {
        ok: false,
        reason: 'timeout',
        detail:
          "no chunk within the queue bound of 102000 ms after the call began, 15000 ms of it waiting for its model's server to start",
      },
      stats: NO_STATS,
    });
    expect(server.signal.aborted).toBe(true);
  });

  it('fails timeout naming the idle bound when the stream stalls between chunks, and aborts the request', async () => {
    vi.useFakeTimers();
    const server = fed();
    const pending = complete(server.fake);
    await vi.advanceTimersByTimeAsync(1_000);
    server.stream.send(sseText(llamaChunks({ content: ['He'] }).slice(0, 2)));
    await vi.advanceTimersByTimeAsync(CHAT_IDLE_BOUND_MS - 1);
    expect(server.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const result = await pending;
    expect(result.response).toEqual({
      ok: false,
      reason: 'timeout',
      detail: 'no chunk within the idle bound of 33000 ms after the previous chunk',
    });
    expect(server.signal.aborted).toBe(true);
    expect(result.stats).toEqual({
      ttfcMs: 1_000,
      chunks: 2,
      promptTokens: null,
      completionTokens: null,
      cachedTokens: null,
    });
  });

  describe("entry bounds: an entry's own (docs/plans/archive/model-builds.md R25, A27)", () => {
    it("waits the entry's firstChunkBoundMs for the first chunk, less what the call waited, and names it", async () => {
      vi.useFakeTimers();
      const server = fed();
      const pending = complete(server.fake, { firstChunkBoundMs: 200_000, idleBoundMs: 60_000, waitedMs: 15_000 });
      await vi.advanceTimersByTimeAsync(200_000 - 15_000 - 1);
      expect(server.signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toEqual({
        response: {
          ok: false,
          reason: 'timeout',
          detail:
            "no chunk within the queue bound of 200000 ms after the call began, 15000 ms of it waiting for its model's server to start",
        },
        stats: NO_STATS,
      });
      expect(server.signal.aborted).toBe(true);
    });

    it("waits the entry's idleBoundMs between chunks, and names it", async () => {
      vi.useFakeTimers();
      const server = fed();
      const pending = complete(server.fake, { firstChunkBoundMs: 200_000, idleBoundMs: 60_000 });
      await vi.advanceTimersByTimeAsync(1_000);
      server.stream.send(sseText(llamaChunks({ content: ['He'] }).slice(0, 2)));
      await vi.advanceTimersByTimeAsync(60_000 - 1);
      expect(server.signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect((await pending).response).toEqual({
        ok: false,
        reason: 'timeout',
        detail: 'no chunk within the idle bound of 60000 ms after the previous chunk',
      });
      expect(server.signal.aborted).toBe(true);
    });

    it('keeps CHAT_QUEUE_BOUND_MS and CHAT_IDLE_BOUND_MS for an entry without them, 102,000 and 33,000', async () => {
      vi.useFakeTimers();
      const first = fed();
      const queued = complete(first.fake);
      await vi.advanceTimersByTimeAsync(102_000 - 1);
      expect(first.signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect((await queued).response).toEqual({
        ok: false,
        reason: 'timeout',
        detail: 'no chunk within the queue bound of 102000 ms after the request was sent',
      });
      const second = fed();
      const idle = complete(second.fake);
      await vi.advanceTimersByTimeAsync(1_000);
      second.stream.send(sseText(llamaChunks({ content: ['He'] }).slice(0, 2)));
      await vi.advanceTimersByTimeAsync(33_000 - 1);
      expect(second.signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect((await idle).response).toEqual({
        ok: false,
        reason: 'timeout',
        detail: 'no chunk within the idle bound of 33000 ms after the previous chunk',
      });
    });
  });

  it('counts progress chunks as activity: spaced just under the idle bound they keep a call alive past both bounds combined', async () => {
    vi.useFakeTimers();
    const server = fed();
    const pending = complete(server.fake);
    // The first progress chunk just inside the queue bound, then four more each just inside the idle bound.
    await vi.advanceTimersByTimeAsync(CHAT_QUEUE_BOUND_MS - 1);
    server.stream.send(progressChunk);
    for (let i = 0; i < 4; i += 1) {
      await vi.advanceTimersByTimeAsync(CHAT_IDLE_BOUND_MS - 1);
      server.stream.send(progressChunk);
    }
    expect(Date.now() - 0).toBeGreaterThan(CHAT_QUEUE_BOUND_MS + CHAT_IDLE_BOUND_MS);
    expect(server.signal.aborted).toBe(false);
    server.stream.send(sseText(llamaChunks({ content: ['Done.'] })));
    server.stream.end();
    await expect(pending).resolves.toEqual({
      response: { ok: true, text: 'Done.', toolCalls: [] },
      stats: {
        // Time to the first chunk of output, the progress chunks excluded: 101,999 + 4 × 32,999 ms.
        ttfcMs: 233_995,
        // Five progress chunks, then the opening, content, finish and usage chunks.
        chunks: 9,
        promptTokens: 42,
        completionTokens: 7,
        cachedTokens: 40,
      },
    });
  });

  // Review of 2026-09-29, finding 2: llama-server writes a `:` ping comment every 30 s by default (--sse-ping-interval);
  // a ping is not a chunk, so it must keep neither bound from firing.
  it('does not count a ping comment as a chunk: pings every 20 s leave the queue bound to fire, naming it', async () => {
    vi.useFakeTimers();
    const server = fed();
    const pending = complete(server.fake);
    for (let t = 20_000; t < CHAT_QUEUE_BOUND_MS; t += 20_000) {
      await vi.advanceTimersByTimeAsync(20_000);
      server.stream.send(':\n\n');
    }
    await vi.advanceTimersByTimeAsync(CHAT_QUEUE_BOUND_MS - 40_000);
    await expect(pending).resolves.toEqual({
      response: {
        ok: false,
        reason: 'timeout',
        detail: 'no chunk within the queue bound of 102000 ms after the request was sent',
      },
      // The pings were no chunk: none counted, no output, no usage.
      stats: NO_STATS,
    });
    expect(server.signal.aborted).toBe(true);
  });

  it('does not count a ping comment as a chunk after the first: the idle bound still fires', async () => {
    vi.useFakeTimers();
    const server = fed();
    const pending = complete(server.fake);
    server.stream.send(sseText(llamaChunks({ content: ['He'] }).slice(0, 2)));
    await vi.advanceTimersByTimeAsync(CHAT_IDLE_BOUND_MS - 1);
    server.stream.send(':\n\n');
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toEqual({
      response: {
        ok: false,
        reason: 'timeout',
        detail: 'no chunk within the idle bound of 33000 ms after the previous chunk',
      },
      // The opening chunk and "He", sent at the request: output at 0 ms; the ping is no chunk.
      stats: stats(0, 2),
    });
  });

  // Review of 2026-09-29, finding 3: the sink is the daemon's own; its throw is a harness defect, not a cut body.
  it('re-throws a throwing onDelta as DeltaSinkFailed with its cause, never as a model failure, and ends the request', async () => {
    const server = fed();
    const bug = new TypeError('publish failed: a harness bug');
    const pending = call(server.fake, {
      onDelta: () => {
        throw bug;
      },
    }).catch((error: unknown) => error);
    await vi.waitFor(() => {
      expect(server.fake.requests).toHaveLength(1);
    });
    server.stream.send(sseText(llamaChunks({ content: ['He'] }).slice(0, 2)));
    const error = (await pending) as Error;
    // The call threw before complete could check its request: REQUEST's one, whole.
    expect(sentSince(server.fake)).toEqual([posted(CHAT_URL, BODY)]);
    expect(error).toBeInstanceOf(DeltaSinkFailed);
    expect([error.message, error.cause]).toEqual([
      'publishing a model delta failed: publish failed: a harness bug',
      bug,
    ]);
    expect(server.signal.aborted).toBe(true);
  });

  it("aborts the model server's request when the agent's request closes before the answer, and ends timeout", async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const server = fed();
    const closed = new AbortController();
    // Settles when the first output has been read: the request closes after it, not before.
    let heard: () => void = () => undefined;
    const firstOutput = new Promise<void>((resolve) => {
      heard = resolve;
    });
    const pending = complete(server.fake, {
      requestClosed: closed.signal,
      onDelta: () => {
        heard();
      },
    });
    // The request is sent at once, in the call's first step.
    expect(server.fake.requests).toHaveLength(1);
    server.stream.send(sseText(llamaChunks({ content: ['He'] }).slice(0, 2)));
    await firstOutput;
    closed.abort();
    await expect(pending).resolves.toEqual({
      response: { ok: false, reason: 'timeout', detail: "the agent's request closed before the answer" },
      stats: stats(0, 2),
    });
    expect(server.signal.aborted).toBe(true);
  });

  it("ends an exited agent's call as unavailable, abandoned, even when its request closed too (amendment 2)", async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const server = fed();
    const closed = new AbortController();
    const abandon = new AbortController();
    const pending = complete(server.fake, { requestClosed: closed.signal, abandon: abandon.signal });
    // The request is sent at once, in the call's first step.
    expect(server.fake.requests).toHaveLength(1);
    closed.abort();
    abandon.abort();
    await expect(pending).resolves.toEqual({
      response: { ok: false, reason: 'unavailable', detail: ABANDONED },
      stats: NO_STATS,
    });
    expect(server.signal.aborted).toBe(true);
    expect(ABANDONED).toBe('abandoned: the calling agent exited');
  });

  it("ends the model server's request when it gives up on a stream the server is still sending, so the slot is freed", async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const server = fed();
    const pending = complete(server.fake);
    // The request is sent at once, in the call's first step.
    expect(server.fake.requests).toHaveLength(1);
    server.stream.send(`${sseText(llamaChunks({ content: ['He'] }).slice(0, 2))}data: {not json\n\n`);
    await expect(pending).resolves.toEqual({
      response: { ok: false, reason: 'bad_response', detail: 'not JSON: {not json' },
      stats: stats(0, 2),
    });
    expect(server.signal.aborted).toBe(true);
  });

  it('ends a call abandoned before the model server answered its headers', async () => {
    const abandon = new AbortController();
    let signal: AbortSignal | undefined;
    const hanging = new FakeFetch(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          signal = present(present(init, 'fetch init').signal, 'abort signal');
          signal.addEventListener(
            'abort',
            () => {
              reject(present(signal, 'signal').reason as Error);
            },
            { once: true },
          );
        }),
    );
    vi.useFakeTimers({ toFake: ['Date'] });
    const pending = complete(hanging, { abandon: abandon.signal });
    abandon.abort();
    await expect(pending).resolves.toEqual({
      response: { ok: false, reason: 'unavailable', detail: ABANDONED },
      stats: NO_STATS,
    });
    expect(present(signal, 'signal').aborted).toBe(true);
  });
});

/**
 * AbortSignal.timeout on the test's fake clock, the spy recording each bound asked for: an embedding is bounded by
 * withTimeout (src/shared/abort.ts), whose AbortSignal.timeout is a platform timer fake timers do not move. Each
 * signal aborts with the platform's own TimeoutError once the fake clock has passed its milliseconds.
 */
function timeoutOnFakeClock() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  return vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(() => {
      controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
    }, ms);
    return controller.signal;
  });
}

/** Whether `promise` has settled yet, read after the fake clock moves. */
function settledFlag(promise: Promise<unknown>): () => boolean {
  let settled = false;
  promise.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  return () => settled;
}

/** The model server's embedding route, the one URL an embedding call may request. */
const EMBED_URL = 'http://127.0.0.1:5555/v1/embeddings';
/** The one request of an embedding of the document `a`: a POST of the model and the text as it is. */
const EMBED_A = posted(EMBED_URL, { model: 'qwen3-0.6b-q8_0', input: ['a'] });

/**
 * A 200 whose body sends its first byte and no more, until the request's signal aborts: then reading it fails with the
 * signal's reason, as a real fetch's body does.
 */
const stalledBody = (init: RequestInit | undefined): Response => {
  const signal = present(present(init, 'fetch init').signal, 'abort signal');
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{'));
      signal.addEventListener(
        'abort',
        () => {
          controller.error(signal.reason);
        },
        { once: true },
      );
    },
  });
  return new Response(body, { status: 200 });
};

/** A 200 whose body the server cuts off after its first bytes: reading it fails as a cut connection does. */
const cutOff = (): Response =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"data":[{"embe'));
        controller.error(new TypeError('terminated'));
      },
    }),
    { status: 200 },
  );

describe('an embedding body the model server cuts off', () => {
  it('is unavailable, as data', async () => {
    const f = new FakeFetch(cutOff);
    const response = await embeddings({
      fetch: f.fetch,
      endpoint: ENDPOINT,
      entry: {
        kind: 'embedding',
        id: 'emb',
        embed: { dimensions: 3, queryTemplate: '{text}' },
      } as unknown as EmbeddingModelEntry,
      request: { texts: ['a'], purpose: 'document' },
      timeoutMs: 1_000,
    });
    expect(response).toEqual({ ok: false, reason: 'unavailable', detail: 'the response body was cut off: terminated' });
    // One request, never retried.
    expect(sentSince(f)).toEqual([EMBED_A]);
  });

  it('is a timeout, as data, when the bound passes while the body is read', async () => {
    const stalled = new FakeFetch((_url, init) => stalledBody(init));
    const timeout = timeoutOnFakeClock();
    const pending = embeddings({
      fetch: stalled.fetch,
      endpoint: ENDPOINT,
      entry: {
        kind: 'embedding',
        id: 'emb',
        embed: { dimensions: 3, queryTemplate: '{text}' },
      } as unknown as EmbeddingModelEntry,
      request: { texts: ['a'], purpose: 'document' },
      timeoutMs: 50,
    });
    const settled = settledFlag(pending);
    // The body's first byte came; the rest never does. Just inside the bound the call still waits, then the bound passes.
    await vi.advanceTimersByTimeAsync(49);
    expect(settled()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled()).toBe(true);
    expect(await pending).toEqual({ ok: false, reason: 'timeout', detail: 'no complete response within 50 ms' });
    expect(timeout.mock.calls).toEqual([[50]]);
    expect(sentSince(stalled)).toEqual([EMBED_A]);
  });

  it('is unavailable, abandoned, when its agent exits while the body is read', async () => {
    let requested: () => void = () => undefined;
    const sent = new Promise<void>((resolve) => {
      requested = resolve;
    });
    const stalled = new FakeFetch((_url, init) => {
      requested();
      return stalledBody(init);
    });
    const timeout = timeoutOnFakeClock();
    const abandon = new AbortController();
    const pending = embeddings({
      fetch: stalled.fetch,
      endpoint: ENDPOINT,
      entry: {
        kind: 'embedding',
        id: 'emb',
        embed: { dimensions: 3, queryTemplate: '{text}' },
      } as unknown as EmbeddingModelEntry,
      request: { texts: ['a'], purpose: 'document' },
      timeoutMs: 60_000,
      abandon: abandon.signal,
    });
    await sent;
    abandon.abort();
    expect(await pending).toEqual({ ok: false, reason: 'unavailable', detail: ABANDONED });
    // Its one request was bounded by the caller's timeoutMs; the abandonment, not the bound, ended it.
    expect(timeout.mock.calls).toEqual([[60_000]]);
    expect(sentSince(stalled)).toEqual([EMBED_A]);
  });
});

describe("storeIdlePrompts: the server stores its idle slots' prompts (D44, prompt-prefix amendment 2)", () => {
  const OPEN_SIGNAL = new AbortController().signal;
  const store = (f: FakeFetch, abandon = OPEN_SIGNAL) =>
    storeIdlePrompts({ fetch: f.fetch, endpoint: ENDPOINT, abandon });
  /** A server answering /tokenize with `tokens` and /completion with `completion`. */
  const server = (tokens: () => Response, completion: () => Response = () => json(200, { content: ' x' })) =>
    new FakeFetch((url) => (url.endsWith('/tokenize') ? tokens() : completion()));
  /** The two requests of a store, as sentSince shows them: the text to tokenize, then its token ids to complete. */
  const TOKENIZE = posted('http://127.0.0.1:5555/tokenize', { content: '.' });
  const COMPLETION = posted('http://127.0.0.1:5555/completion', { prompt: [13], n_predict: 1 });

  it('tokenizes the text with no special tokens, then completes those token ids, one token out, with the key and a bound', async () => {
    const timeout = timeoutOnFakeClock();
    const f = server(() => json(200, { tokens: [13] }));
    expect(await store(f)).toEqual({ ok: true });
    // Each request bounded by the chat queue bound (prompt-prefix amendment 2): one timeout of 102,000 ms each.
    expect(timeout.mock.calls).toEqual([[102_000], [102_000]]);
    expect(CHAT_QUEUE_BOUND_MS).toBe(102_000);
    const headers = { 'content-type': 'application/json', authorization: `Bearer ${'k'.repeat(64)}` };
    expect(f.requests.map((r) => [r.url, r.init?.method, r.init?.headers])).toEqual([
      ['http://127.0.0.1:5555/tokenize', 'POST', headers],
      ['http://127.0.0.1:5555/completion', 'POST', headers],
    ]);
    for (const r of f.requests) expect(r.init?.signal).toBeInstanceOf(AbortSignal);
    // A token array, whose first element is a number: llama.cpp adds no BOS, so the prompt shares no first token with a chat prompt.
    expect(f.bodies()).toEqual([{ content: '.' }, { prompt: [13], n_predict: 1 }]);
    expect(PROMPT_STORE_TEXT).toBe('.');
  });

  it.each([
    [
      '/tokenize answering non-2xx',
      () => server(() => new Response('loading', { status: 503 })),
      { ok: false, reason: 'upstream_error', detail: '/tokenize: HTTP 503: loading' },
      [TOKENIZE],
    ],
    [
      '/tokenize answering no tokens',
      () => server(() => json(200, { tokens: [] })),
      {
        ok: false,
        reason: 'bad_response',
        detail: '/tokenize: tokens is not a non-empty list of token ids: {"tokens":[]}',
      },
      [TOKENIZE],
    ],
    [
      '/tokenize answering text',
      () => server(() => new Response('nope', { status: 200 })),
      { ok: false, reason: 'bad_response', detail: '/tokenize: not JSON: nope' },
      [TOKENIZE],
    ],
    [
      '/completion answering non-2xx',
      () =>
        server(
          () => json(200, { tokens: [13] }),
          () => new Response('busy', { status: 503 }),
        ),
      { ok: false, reason: 'upstream_error', detail: '/completion: HTTP 503: busy' },
      [TOKENIZE, COMPLETION],
    ],
    [
      'a refused connection',
      () =>
        new FakeFetch(() => {
          throw new TypeError('connect ECONNREFUSED');
        }),
      { ok: false, reason: 'unavailable', detail: '/tokenize: connect ECONNREFUSED' },
      [TOKENIZE],
    ],
    [
      'the bound passing',
      () =>
        new FakeFetch(() => {
          throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
        }),
      { ok: false, reason: 'timeout', detail: `/tokenize: no response within ${String(CHAT_QUEUE_BOUND_MS)} ms` },
      [TOKENIZE],
    ],
    [
      'a /completion body cut off',
      () => server(() => json(200, { tokens: [13] }), cutOff),
      { ok: false, reason: 'unavailable', detail: '/completion: the response body was cut off: terminated' },
      [TOKENIZE, COMPLETION],
    ],
  ] as const)('returns %s as data, and sends nothing after it', async (_, make, expected, sent) => {
    const f = make();
    expect(await store(f)).toEqual(expected);
    expect(sentSince(f)).toEqual(sent);
  });

  it('ends /completion as a timeout when the chat queue bound passes, and not before', async () => {
    const timeout = timeoutOnFakeClock();
    const f = new FakeFetch((url, init) =>
      url.endsWith('/tokenize') ? json(200, { tokens: [13] }) : hangUntilAborted(init),
    );
    const pending = store(f);
    const settled = settledFlag(pending);
    await vi.advanceTimersByTimeAsync(CHAT_QUEUE_BOUND_MS - 1);
    expect(settled()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled()).toBe(true);
    expect(await pending).toEqual({
      ok: false,
      reason: 'timeout',
      detail: '/completion: no response within 102000 ms',
    });
    // Each request bounded by the chat queue bound, the one /tokenize answered as much as the one that hung.
    expect(timeout.mock.calls).toEqual([[102_000], [102_000]]);
    expect(sentSince(f)).toEqual([TOKENIZE, COMPLETION]);
  });

  it('ends at once, as abandoned, when the daemon begins to stop while the /completion body is read', async () => {
    let requested: () => void = () => undefined;
    const sent = new Promise<void>((resolve) => {
      requested = resolve;
    });
    const abandon = new AbortController();
    const f = new FakeFetch((url, init) => {
      if (url.endsWith('/tokenize')) return json(200, { tokens: [13] });
      requested();
      return stalledBody(init);
    });
    const timeout = timeoutOnFakeClock();
    const pending = store(f, abandon.signal);
    await sent;
    abandon.abort();
    expect(await pending).toEqual({ ok: false, reason: 'unavailable', detail: STORE_ABANDONED });
    // Each request was bounded by the chat queue bound; the daemon's stop, not the bound, ended the second.
    expect(timeout.mock.calls).toEqual([[102_000], [102_000]]);
    expect(sentSince(f)).toEqual([TOKENIZE, COMPLETION]);
  });

  it('ends at once, as abandoned, when the daemon begins to stop while it waits', async () => {
    const abandon = new AbortController();
    const hanging = new FakeFetch((url, init) =>
      url.endsWith('/tokenize')
        ? json(200, { tokens: [13] })
        : new Promise<Response>((_resolve, reject) =>
            init?.signal?.addEventListener('abort', () => {
              reject(new DOMException('aborted', 'AbortError'));
            }),
          ),
    );
    const pending = store(hanging, abandon.signal);
    while (hanging.requests.length < 2) await new Promise((resolve) => setImmediate(resolve));
    abandon.abort();
    expect(await pending).toEqual({ ok: false, reason: 'unavailable', detail: STORE_ABANDONED });
    expect(sentSince(hanging)).toEqual([TOKENIZE, COMPLETION]);
  });
});

describe('embeddings', () => {
  const ENTRY = {
    kind: 'embedding',
    id: 'emb',
    embed: { dimensions: 3, queryTemplate: 'Instruct: find\nQuery:{text}' },
  } as unknown as EmbeddingModelEntry;
  /**
   * One embedding call, which must send exactly one request, a POST to the embedding route of the model and `input`
   * (the texts as the model is given them) with the server's key: a retry, or another body, fails here.
   */
  const call = async (
    f: FakeFetch,
    purpose: 'query' | 'document' = 'query',
    texts = ['a', 'bb'],
    input = ['Instruct: find\nQuery:a', 'Instruct: find\nQuery:bb'],
  ) => {
    const before = f.requests.length;
    const response = await embeddings({
      fetch: f.fetch,
      endpoint: ENDPOINT,
      entry: ENTRY,
      request: { texts, purpose },
      timeoutMs: 1_000,
    });
    expect(sentSince(f, before), 'the requests this embedding sent').toEqual([
      posted(EMBED_URL, { model: 'qwen3-0.6b-q8_0', input }),
    ]);
    return response;
  };

  it("writes queries with the model's template, sends documents as they are, and orders vectors by index", async () => {
    const f = new FakeFetch(() =>
      json(200, {
        data: [
          { index: 1, embedding: [0, 1, 0] },
          { index: 0, embedding: [1, 0, 0] },
        ],
      }),
    );
    expect(await call(f)).toEqual({
      ok: true,
      vectors: [
        [1, 0, 0],
        [0, 1, 0],
      ],
    });
    // One POST to /v1/embeddings each, with the server's key and a bound (R1; control-api-auth R8).
    const headers = { 'content-type': 'application/json', authorization: `Bearer ${'k'.repeat(64)}` };
    expect(f.requests.map((r) => [r.url, r.init?.method, r.init?.headers])).toEqual([
      ['http://127.0.0.1:5555/v1/embeddings', 'POST', headers],
    ]);
    expect(present(f.requests[0], 'f.requests[0]').init?.signal).toBeInstanceOf(AbortSignal);
    expect(f.bodies()).toEqual([
      { model: 'qwen3-0.6b-q8_0', input: ['Instruct: find\nQuery:a', 'Instruct: find\nQuery:bb'] },
    ]);
    const d = new FakeFetch(() => json(200, { data: [{ index: 0, embedding: [1, 0, 0] }] }));
    expect(await call(d, 'document', ['as is'], ['as is'])).toEqual({ ok: true, vectors: [[1, 0, 0]] });
    expect(d.requests.map((r) => [r.url, r.init?.method, r.init?.headers])).toEqual([
      ['http://127.0.0.1:5555/v1/embeddings', 'POST', headers],
    ]);
    expect(present(d.requests[0], 'd.requests[0]').init?.signal).toBeInstanceOf(AbortSignal);
    expect(d.bodies()).toEqual([{ model: 'qwen3-0.6b-q8_0', input: ['as is'] }]);
  });

  it.each([
    ['a non-2xx answer', () => new Response('boom', { status: 500 }), 'upstream_error', 'HTTP 500: boom'],
    ['a body that is not JSON', () => new Response('nope', { status: 200 }), 'bad_response', 'not JSON: nope'],
    [
      'the wrong number of vectors',
      () => json(200, { data: [{ index: 0, embedding: [1, 0, 0] }] }),
      'bad_response',
      'expected 2 embeddings in data: {"data":[{"index":0,"embedding":[1,0,0]}]}',
    ],
    [
      'a vector of the wrong size',
      () =>
        json(200, {
          data: [
            { index: 0, embedding: [1, 0] },
            { index: 1, embedding: [1, 0, 0] },
          ],
        }),
      'bad_response',
      'data[0].embedding has 2 dimensions, expected 3',
    ],
    [
      'a vector that is not numbers',
      () =>
        json(200, {
          data: [
            { index: 0, embedding: ['x', 0, 0] },
            { index: 1, embedding: [1, 0, 0] },
          ],
        }),
      'bad_response',
      'data[0].embedding is not a list of numbers',
    ],
    [
      'two vectors for one index',
      () =>
        json(200, {
          data: [
            { index: 0, embedding: [1, 0, 0] },
            { index: 0, embedding: [1, 0, 0] },
          ],
        }),
      'bad_response',
      'data[1].index 0 is out of place',
    ],
    [
      'an index past the inputs',
      () =>
        json(200, {
          data: [
            { index: 2, embedding: [1, 0, 0] },
            { index: 1, embedding: [1, 0, 0] },
          ],
        }),
      'bad_response',
      'data[0].index 2 is out of place',
    ],
    [
      'a negative index',
      () =>
        json(200, {
          data: [
            { index: 0, embedding: [1, 0, 0] },
            { index: -1, embedding: [1, 0, 0] },
          ],
        }),
      'bad_response',
      'data[1].index -1 is out of place',
    ],
  ])('returns %s as data', async (_, respond, reason, detail) => {
    const response = await call(new FakeFetch(respond));
    expect(response).toEqual({ ok: false, reason, detail });
  });

  it('places a vector with no index at its position in data', async () => {
    const f = new FakeFetch(() => json(200, { data: [{ embedding: [1, 0, 0] }, { embedding: [0, 1, 0] }] }));
    expect(await call(f)).toEqual({
      ok: true,
      vectors: [
        [1, 0, 0],
        [0, 1, 0],
      ],
    });
  });

  it('returns an unreachable server as data', async () => {
    const f = new FakeFetch(() => {
      throw new TypeError('connect ECONNREFUSED');
    });
    expect(await call(f)).toEqual({ ok: false, reason: 'unavailable', detail: 'connect ECONNREFUSED' });
  });

  it('ends an embedding whose agent exited at once, as unavailable, abandoned', async () => {
    const abandon = new AbortController();
    const hanging = new FakeFetch(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = present(present(init, 'fetch init').signal, 'abort signal');
          signal.addEventListener(
            'abort',
            () => {
              reject(signal.reason as Error);
            },
            { once: true },
          );
        }),
    );
    const pending = embeddings({
      fetch: hanging.fetch,
      endpoint: ENDPOINT,
      entry: ENTRY,
      request: { texts: ['a'], purpose: 'document' },
      timeoutMs: 60_000,
      abandon: abandon.signal,
    });
    abandon.abort();
    await expect(pending).resolves.toEqual({ ok: false, reason: 'unavailable', detail: ABANDONED });
    expect(sentSince(hanging)).toEqual([EMBED_A]);
  });

  // That the bound survives a garbage collection is withTimeout's own property, proven on the real timer in
  // tests/unit/abort.test.ts; its static guard there keeps every src/ bound going through withTimeout.

  it('leaves an embedding whose agent is still there to its own bound', async () => {
    const hanging = new FakeFetch(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = present(present(init, 'fetch init').signal, 'abort signal');
          signal.addEventListener(
            'abort',
            () => {
              reject(signal.reason as Error);
            },
            { once: true },
          );
        }),
    );
    const timeout = timeoutOnFakeClock();
    const abandon = new AbortController();
    const pending = embeddings({
      fetch: hanging.fetch,
      endpoint: ENDPOINT,
      entry: ENTRY,
      request: { texts: ['a'], purpose: 'document' },
      timeoutMs: 30,
      abandon: abandon.signal,
    });
    const settled = settledFlag(pending);
    // Two timers armed: the bound itself, and withTimeout's hold, which keeps the bound alive until it has fired.
    expect(vi.getTimerCount()).toBe(2);
    await vi.advanceTimersByTimeAsync(29);
    expect(settled()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled()).toBe(true);
    await expect(pending).resolves.toEqual({ ok: false, reason: 'timeout', detail: 'no response within 30 ms' });
    expect(timeout.mock.calls).toEqual([[30]]);
    expect(sentSince(hanging)).toEqual([EMBED_A]);
    // The agent is still there: the bound, not an abandonment, ended the call.
    expect(abandon.signal.aborted).toBe(false);
  });
});

// The channel space's reads, as the images and the sounds a call carries are read (3d-modeler R10, film-crew R35).
/** The ustar end of an archive: two zero blocks. */
const END = Buffer.alloc(1024);
/** One file as `docker cp` would stream it: a ustar header, the bytes, the block pad, the end. */
const tarOf = (name: string, bytes: Buffer): Buffer => {
  const pad = (512 - (bytes.length % 512)) % 512;
  return Buffer.concat([tarEntryHeader(name, 'file', bytes.length, 0), bytes, Buffer.alloc(pad), END]);
};
/**
 * `header` as an entry of another ustar type: its type byte (offset 156) set and its checksum made again — the
 * unsigned sum of the header's 512 bytes with the checksum field (148, 8) counted as spaces, written as six octal
 * digits, a NUL and a space (POSIX ustar).
 */
const retyped = (header: Buffer, type: string): Buffer => {
  const h = Buffer.from(header);
  h.write(type, 156, 1, 'latin1');
  h.write('        ', 148, 8, 'ascii');
  let sum = 0;
  for (const byte of h) sum += byte;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return h;
};
/** The model server, which no refused request may reach. */
const unreachable = () =>
  new FakeFetch(() => {
    throw new Error('no request may reach the model server');
  });
/** A model server answering every request with a stream of `text`. */
const answering = (text: string) =>
  new FakeFetch(
    () =>
      new Response(sseText(llamaChunks({ content: [text] })), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      }),
  );

/**
 * The channel space's read (`readChannelFile`), recording each read — the path, relative to /channel, and the
 * signal it was given — and answering with `tar(rel)` in two chunks, as the space's lock-held read gives it (the
 * second only when the first was answered 'more'), then `outcome`.
 */
function space(tar: (rel: string) => Buffer, outcome: CopyOutcome = { ok: true }) {
  const reads: [string, AbortSignal][] = [];
  const read: NonNullable<ChatCompletionProps['readChannelFile']> = async (rel, onChunk, signal) => {
    reads.push([rel, signal]);
    const bytes = tar(rel);
    if ((await onChunk(bytes.subarray(0, 200))) === 'more') await onChunk(bytes.subarray(200));
    return outcome;
  };
  return { read, reads };
}
/** A space holding these files, each by its path under /channel; reading any other path is a test defect. */
const holding = (files: Readonly<Record<string, Buffer>>) =>
  space((rel) => tarOf(present(rel.split('/').at(-1), 'a name'), present(files[rel], `a file at ${rel}`)));
/** The whole chat body of REQUEST with these parts (images, sounds) after its user message's text. */
const bodyWith = (parts: readonly unknown[]) => ({
  ...BODY,
  messages: [
    { role: 'system', content: 'Be brief.' },
    { role: 'user', content: [{ type: 'text', text: 'Say hello.' }, ...parts] },
  ],
});
/** The ChatCompletion of an answer of `text`: the opening, content, finish and usage chunks, on a still clock. */
const answered = (text: string) => ({ response: { ok: true, text, toolCalls: [] }, stats: stats(0, 4, USAGE) });

describe('chatCompletion: images (docs/plans/archive/nonneural-3d-modeler.md R10; A9)', () => {
  /** A 512×512-style PNG preview: the magic, then 64 bytes of filler (68 bytes), the filler telling one file from another. */
  const png = (fill: number): Buffer => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(64, fill)]);
  /** A JPEG: its magic (FF D8 FF) and an APP0 marker byte, then filler. */
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(60, 3)]);
  /** A GIF: a first byte the magic rules refuse. */
  const gif = Buffer.from('GIF89a', 'utf8');
  /** An embedded image part, as the gateway writes it into the user message. */
  const part = (kind: 'png' | 'jpeg', bytes: Buffer) => ({
    type: 'image_url',
    image_url: { url: `data:image/${kind};base64,${bytes.toString('base64')}` },
  });

  it('refuses images for a model whose entry pins no mmproj, before anything is read', async () => {
    const fake = unreachable();
    const { read, reads } = holding({ 'preview-1.png': png(1) });
    const result = await complete(
      fake,
      {
        hasMmproj: false,
        readChannelFile: read,
        request: { ...REQUEST, images: ['/channel/preview-1.png'] },
      },
      [],
    );
    expect(result).toEqual({
      response: {
        ok: false,
        reason: 'images_unsupported',
        detail:
          "the request carries 1 image(s), and qwen3-0.6b-q8_0's catalogue entry pins no mmproj (docs/plans/archive/nonneural-3d-modeler.md R10)",
      },
      stats: NO_STATS,
    });
    expect(reads).toEqual([]);
    expect(fake.requests).toEqual([]);
  });

  it('the request parse refuses 13 images and a path climbing out of /channel, each an AgentRequestInvalid naming its rule', () => {
    /** What parseChatRequest throws for these images; a failure when it accepts them. */
    const refusal = (images: readonly string[]): unknown => {
      try {
        parseChatRequest({ ...REQUEST, images });
      } catch (error) {
        return error;
      }
      throw new Error(`expected a refusal of ${JSON.stringify(images)}`);
    };
    const tooMany = refusal(Array.from({ length: 13 }, () => '/channel/a.png'));
    expect(tooMany).toBeInstanceOf(AgentRequestInvalid);
    expect(tooMany).toEqual(new AgentRequestInvalid('images must be an array of 1 to 12 paths'));
    const climbing = refusal(['/channel/../etc/passwd']);
    expect(climbing).toBeInstanceOf(AgentRequestInvalid);
    expect(climbing).toEqual(new AgentRequestInvalid('images[0] must stay inside /channel'));
  });

  // A9's per-file refusals, and the tar reader's entry rules (R10: "never a link, never outside /channel"): each is
  // invalid_arguments naming the path and the rule, before the model server is asked. A9's size case is the file one
  // byte over the bound; the bound itself is embedded (below).
  const hardLink = tarHardLink('link.png', 'preview-1.png', 0);
  it.each<[string, string, (rel: string) => Buffer, CopyOutcome, string]>([
    [
      'a file of 1,000,001 bytes',
      'big.png',
      () => tarOf('big.png', Buffer.concat([png(1), Buffer.alloc(1_000_001 - 68)])),
      { ok: true },
      'big.png: over 1000000 bytes: a 512×512 preview is under 300,000',
    ],
    [
      'a GIF',
      'anim.gif',
      () => tarOf('anim.gif', gif),
      { ok: true },
      "anim.gif: its first bytes are neither a PNG's (89 50 4E 47) nor a JPEG's (FF D8 FF)",
    ],
    [
      'a hard link',
      'link.png',
      () => Buffer.concat([hardLink, END]),
      { ok: true },
      'link.png: a hard link: an image is a regular file',
    ],
    [
      'a symbolic link',
      'link.png',
      () => Buffer.concat([retyped(hardLink, '2'), END]),
      { ok: true },
      'link.png: a symbolic link: an image is a regular file',
    ],
    [
      'a folder',
      'shots',
      () => Buffer.concat([tarEntryHeader('shots', 'directory', 0, 0), END]),
      { ok: true },
      'shots/: a folder: an image is a regular file',
    ],
    [
      'a path the space holds no file at (an empty entry)',
      'empty.png',
      () => tarOf('empty.png', Buffer.alloc(0)),
      { ok: true },
      'empty.png: the channel space holds no file there',
    ],
    [
      'a read the space could not make',
      'gone.png',
      () => Buffer.alloc(0),
      { ok: false, detail: 'no such file or folder' },
      'gone.png: no such file or folder',
    ],
    [
      'a read that ends inside its entry',
      'cut.png',
      () => Buffer.concat([tarEntryHeader('cut.png', 'file', 1_000, 0), png(7)]),
      { ok: true },
      'cut.png: the archive ends inside this entry',
    ],
  ])(
    'refuses %s as invalid_arguments naming the rule, the model server never asked',
    async (_, rel, tar, outcome, detail) => {
      const fake = unreachable();
      const abandon = new AbortController();
      const { read, reads } = space(tar, outcome);
      const result = await complete(
        fake,
        {
          hasMmproj: true,
          readChannelFile: read,
          abandon: abandon.signal,
          request: { ...REQUEST, images: [`/channel/${rel}`] },
        },
        [],
      );
      expect(result).toEqual({ response: { ok: false, reason: 'invalid_arguments', detail }, stats: NO_STATS });
      // One read, of the path under /channel, under the call's abandon signal.
      expect(reads).toEqual([[rel, abandon.signal]]);
      expect(reads[0]?.[1]).toBe(abandon.signal);
      expect(fake.requests).toEqual([]);
    },
  );

  it('embeds a file of exactly 1,000,000 bytes, the bound itself', async () => {
    const fake = answering('Hello.');
    const exact = Buffer.concat([png(1), Buffer.alloc(1_000_000 - 68)]);
    const { read, reads } = holding({ 'big.png': exact });
    // The one request's body carries the file whole (complete checks it).
    const result = await still(
      fake,
      { hasMmproj: true, readChannelFile: read, request: { ...REQUEST, images: ['/channel/big.png'] } },
      bodyWith([part('png', exact)]),
    );
    expect(result).toEqual(answered('Hello.'));
    expect(reads.map(([rel]) => rel)).toEqual(['big.png']);
  });

  it('embeds a JPEG as data:image/jpeg', async () => {
    const fake = answering('Hello.');
    const { read, reads } = holding({ 'shots/photo.jpg': jpeg });
    const result = await still(
      fake,
      { hasMmproj: true, readChannelFile: read, request: { ...REQUEST, images: ['/channel/shots/photo.jpg'] } },
      bodyWith([part('jpeg', jpeg)]),
    );
    expect(result).toEqual(answered('Hello.'));
    // The path read is the one under /channel, its folder kept.
    expect(reads.map(([rel]) => rel)).toEqual(['shots/photo.jpg']);
  });

  it('12 valid PNGs are embedded as 12 image parts in the last user message, the request carrying them once', async () => {
    const fake = answering('Hello.');
    const abandon = new AbortController();
    const names = Array.from({ length: 12 }, (_v, i) => `preview-${String(i + 1)}.png`);
    // Each file its own bytes, so each part shows which file it came from, in the request's order.
    const { read, reads } = holding(Object.fromEntries(names.map((name, i) => [name, png(i + 1)])));
    // One request, carrying the twelve once (complete checks it).
    const result = await still(
      fake,
      {
        hasMmproj: true,
        readChannelFile: read,
        abandon: abandon.signal,
        request: { ...REQUEST, images: names.map((name) => `/channel/${name}`) },
      },
      bodyWith(names.map((_name, i) => part('png', png(i + 1)))),
    );
    expect(result).toEqual(answered('Hello.'));
    // Each path read once, its /channel/ prefix stripped, in order, under the call's abandon signal.
    expect(reads).toEqual(names.map((name) => [name, abandon.signal]));
    for (const [, signal] of reads) expect(signal).toBe(abandon.signal);
  });

  it("embeds the images in the turn's last USER message when the transcript ends with the look_at call and its result (the s9 runs)", async () => {
    const fake = answering('ACCEPT');
    const lookAt = { id: 'l1', name: 'look_at', arguments: { paths: ['/channel/p-1.png', '/channel/p-2.png'] } };
    const { read, reads } = holding({ 'p-1.png': png(1), 'p-2.png': png(2) });
    // The one request: the user turn the look_at rode carries the text and both images, in order; the call and its
    // result stand as they were (complete checks the whole body).
    const result = await still(
      fake,
      {
        hasMmproj: true,
        readChannelFile: read,
        request: {
          ...REQUEST,
          messages: [
            { role: 'system', content: 'Review.' },
            { role: 'user', content: 'Review build-1.' },
            { role: 'assistant', content: '', toolCalls: [lookAt] },
            { role: 'tool', toolCallId: 'l1', content: '{"attached":2}' },
          ],
          images: ['/channel/p-1.png', '/channel/p-2.png'],
        },
      },
      {
        ...BODY,
        messages: [
          { role: 'system', content: 'Review.' },
          {
            role: 'user',
            content: [{ type: 'text', text: 'Review build-1.' }, part('png', png(1)), part('png', png(2))],
          },
          {
            role: 'assistant',
            content: '',
            tool_calls: [
              {
                id: 'l1',
                type: 'function',
                function: { name: 'look_at', arguments: '{"paths":["/channel/p-1.png","/channel/p-2.png"]}' },
              },
            ],
          },
          { role: 'tool', tool_call_id: 'l1', content: '{"attached":2}' },
        ],
      },
    );
    expect(result).toEqual(answered('ACCEPT'));
    // Each path read once, in order; with no abandon given, under a signal of the call's own that nothing aborts.
    expect(reads.map(([rel]) => rel)).toEqual(['p-1.png', 'p-2.png']);
    for (const [, signal] of reads) expect([signal instanceof AbortSignal, signal.aborted]).toEqual([true, false]);
  });
});

describe('chatCompletion: sound (docs/plans/archive/film-crew.md R35; A8)', () => {
  /**
   * A PCM WAV of `seconds` at `rate` Hz, `channels` channels of 16 bits: the 44-byte RIFF header (`fmt ` of 16 bytes,
   * then `data`) and the samples, each byte `fill`, so a part shows which file it came from. A 60 s piece of 16 kHz
   * mono is 1,920,044 bytes (R38).
   */
  const wav = (seconds: number, fill = 0, rate = 16_000, channels = 1): Buffer => {
    const block = channels * 2;
    const data = Math.round(seconds * rate) * block;
    const h = Buffer.alloc(44);
    h.write('RIFF', 0, 'ascii');
    h.writeUInt32LE(36 + data, 4);
    h.write('WAVE', 8, 'ascii');
    h.write('fmt ', 12, 'ascii');
    h.writeUInt32LE(16, 16);
    h.writeUInt16LE(1, 20);
    h.writeUInt16LE(channels, 22);
    h.writeUInt32LE(rate, 24);
    h.writeUInt32LE(rate * block, 28);
    h.writeUInt16LE(block, 32);
    h.writeUInt16LE(16, 34);
    h.write('data', 36, 'ascii');
    h.writeUInt32LE(data, 40);
    return Buffer.concat([h, Buffer.alloc(data, fill)]);
  };
  /** `bytes` with a 32-bit little-endian field at `at` set to `value` (a header made to lie). */
  const patched32 = (bytes: Buffer, at: number, value: number): Buffer => {
    const b = Buffer.from(bytes);
    b.writeUInt32LE(value, at);
    return b;
  };
  /** One sound as the gateway sends it: an OpenAI `input_audio` part, its bytes base64, its format named. */
  const heard = (bytes: Buffer) => ({
    type: 'input_audio',
    input_audio: { data: bytes.toString('base64'), format: 'wav' },
  });
  const PIECE_60S = wav(60);

  it('a 60 s listening piece of 16 kHz mono 16-bit is 1,920,044 bytes (R38): the bound is above it', () => {
    expect(PIECE_60S).toHaveLength(1_920_044);
  });

  it('refuses sound for a model whose catalogue entry has no serve.audio, naming it, before anything is read', async () => {
    const fake = unreachable();
    const { read, reads } = holding({ 'a.wav': wav(1) });
    const result = await complete(
      fake,
      { hasMmproj: true, hasAudio: false, readChannelFile: read, request: { ...REQUEST, audio: ['/channel/a.wav'] } },
      [],
    );
    expect(result).toEqual({
      response: {
        ok: false,
        reason: 'audio_unsupported',
        detail:
          "the request carries 1 sound(s), and qwen3-0.6b-q8_0's catalogue entry has no serve.audio (docs/plans/archive/film-crew.md R35)",
      },
      stats: NO_STATS,
    });
    expect(reads).toEqual([]);
    expect(fake.requests).toEqual([]);
  });

  it('four 60 s listening pieces reach the request as four input_audio parts in the last user message, in order', async () => {
    const fake = answering('Hello.');
    const abandon = new AbortController();
    const names = ['w1v1l1.wav', 'w1v1l2.wav', 'w2v1l1.wav', 'mixes/w2v1l2.wav'];
    const pieces = names.map((_name, i) => wav(60, i + 1));
    const { read, reads } = holding(Object.fromEntries(names.map((name, i) => [name, present(pieces[i], 'a piece')])));
    const result = await still(
      fake,
      {
        hasMmproj: true,
        hasAudio: true,
        readChannelFile: read,
        abandon: abandon.signal,
        request: { ...REQUEST, audio: names.map((name) => `/channel/${name}`) },
      },
      bodyWith(pieces.map(heard)),
    );
    expect(result).toEqual(answered('Hello.'));
    // Each path read once, its /channel/ prefix stripped, in order, under the call's abandon signal.
    expect(reads).toEqual(names.map((name) => [name, abandon.signal]));
  });

  it('embeds a file of exactly 2,000,000 bytes, the bound itself', async () => {
    const fake = answering('Hello.');
    // 16 kHz stereo: 1,999,956 bytes of samples are 31.25 s, under the 60 s.
    const exact = wav(1_999_956 / 64_000, 5, 16_000, 2);
    expect(exact).toHaveLength(2_000_000);
    const { read } = holding({ 'big.wav': exact });
    const result = await still(
      fake,
      { hasMmproj: true, hasAudio: true, readChannelFile: read, request: { ...REQUEST, audio: ['/channel/big.wav'] } },
      bodyWith([heard(exact)]),
    );
    expect(result).toEqual(answered('Hello.'));
  });

  it('carries the images first and the sounds after them, both after the text, when a turn looked and listened', async () => {
    const fake = answering('ACCEPT');
    const frame = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(64, 9)]);
    const piece = wav(2, 7);
    const { read, reads } = holding({ 'frame.png': frame, 'w1v1l1.wav': piece });
    const result = await still(
      fake,
      {
        hasMmproj: true,
        hasAudio: true,
        readChannelFile: read,
        request: { ...REQUEST, images: ['/channel/frame.png'], audio: ['/channel/w1v1l1.wav'] },
      },
      bodyWith([
        { type: 'image_url', image_url: { url: `data:image/png;base64,${frame.toString('base64')}` } },
        heard(piece),
      ]),
    );
    expect(result).toEqual(answered('ACCEPT'));
    expect(reads.map(([rel]) => rel)).toEqual(['frame.png', 'w1v1l1.wav']);
  });

  const hardLink = tarHardLink('link.wav', 'a.wav', 0);
  /** A WAV whose fmt chunk says format `format` (85 is MPEG Layer 3). */
  const formatted = (format: number): Buffer => {
    const b = wav(1);
    b.writeUInt16LE(format, 20);
    return b;
  };
  it.each<[string, string, (rel: string) => Buffer, CopyOutcome, string]>([
    [
      'a file of 2,000,001 bytes',
      'big.wav',
      () => tarOf('big.wav', Buffer.concat([wav(1), Buffer.alloc(2_000_001 - 32_044)])),
      { ok: true },
      'big.wav: over 2000000 bytes: a 60 s listening piece of 16 kHz mono 16-bit is 1,920,044',
    ],
    [
      'a 61 s piece (1,952,044 bytes, under the byte bound)',
      'long.wav',
      () => tarOf('long.wav', wav(61)),
      { ok: true },
      'long.wav: 61 s long, over the 60 s one sound may last',
    ],
    [
      'a 60.001 s piece',
      'longer.wav',
      () => tarOf('longer.wav', wav(60.001)),
      { ok: true },
      'longer.wav: 60.001 s long, over the 60 s one sound may last',
    ],
    [
      'an MP3',
      'take.mp3',
      () => tarOf('take.mp3', Buffer.from('ID3\u0004\u0000\u0000\u0000\u0000\u0000\u0000\u0000\u0000', 'latin1')),
      { ok: true },
      "take.mp3: its first bytes are not a WAV's (RIFF, then WAVE at byte 8)",
    ],
    [
      'a WAV that is not PCM or IEEE float',
      'mp3.wav',
      () => tarOf('mp3.wav', formatted(85)),
      { ok: true },
      'mp3.wav: its fmt chunk is format 85, and a sound is PCM (1) or IEEE float (3)',
    ],
    [
      'a header whose byte rate does not agree with its rate and block',
      'lie.wav',
      () => tarOf('lie.wav', patched32(wav(1), 28, 3_200_000)),
      { ok: true },
      'lie.wav: its fmt chunk does not agree with itself: byte rate 3200000 for 16000 Hz × a block of 2 bytes (1 channel(s) of 16 bits)',
    ],
    [
      'a data chunk that declares more than the file holds',
      'cut.wav',
      () => tarOf('cut.wav', patched32(wav(1), 40, 32_002)),
      { ok: true },
      'cut.wav: its data chunk declares 32002 bytes, and the file holds 32000 after its header',
    ],
    [
      'a WAV with no data chunk',
      'bare.wav',
      () => tarOf('bare.wav', wav(1).subarray(0, 36)),
      { ok: true },
      'bare.wav: it has no data chunk',
    ],
    [
      'a data chunk before any fmt chunk',
      'nofmt.wav',
      () => {
        const b = Buffer.from(wav(1));
        b.write('junk', 12, 'ascii');
        return tarOf('nofmt.wav', b);
      },
      { ok: true },
      'nofmt.wav: its data chunk comes before any fmt chunk',
    ],
    [
      'a hard link',
      'link.wav',
      () => Buffer.concat([hardLink, END]),
      { ok: true },
      'link.wav: a hard link: a sound is a regular file',
    ],
    [
      'a symbolic link',
      'link.wav',
      () => Buffer.concat([retyped(hardLink, '2'), END]),
      { ok: true },
      'link.wav: a symbolic link: a sound is a regular file',
    ],
    [
      'a folder',
      'mixes',
      () => Buffer.concat([tarEntryHeader('mixes', 'directory', 0, 0), END]),
      { ok: true },
      'mixes/: a folder: a sound is a regular file',
    ],
    [
      'a path the space holds no file at (an empty entry)',
      'empty.wav',
      () => tarOf('empty.wav', Buffer.alloc(0)),
      { ok: true },
      'empty.wav: the channel space holds no file there',
    ],
    [
      'a read the space could not make',
      'gone.wav',
      () => Buffer.alloc(0),
      { ok: false, detail: 'no such file or folder' },
      'gone.wav: no such file or folder',
    ],
  ])(
    'refuses %s as invalid_arguments naming the rule, the model server never asked',
    async (_, rel, tar, outcome, detail) => {
      const fake = unreachable();
      const abandon = new AbortController();
      const { read, reads } = space(tar, outcome);
      const result = await complete(
        fake,
        {
          hasMmproj: true,
          hasAudio: true,
          readChannelFile: read,
          abandon: abandon.signal,
          request: { ...REQUEST, audio: [`/channel/${rel}`] },
        },
        [],
      );
      expect(result).toEqual({ response: { ok: false, reason: 'invalid_arguments', detail }, stats: NO_STATS });
      expect(reads).toEqual([[rel, abandon.signal]]);
      expect(fake.requests).toEqual([]);
    },
  );

  it('the request parse refuses 5 sounds and a path climbing out of /channel, each an AgentRequestInvalid naming its rule', () => {
    const refusal = (audio: readonly string[]): unknown => {
      try {
        parseChatRequest({ ...REQUEST, audio });
      } catch (error) {
        return error;
      }
      throw new Error(`expected a refusal of ${JSON.stringify(audio)}`);
    };
    const tooMany = refusal(Array.from({ length: 5 }, () => '/channel/a.wav'));
    expect(tooMany).toBeInstanceOf(AgentRequestInvalid);
    expect(tooMany).toEqual(new AgentRequestInvalid('audio must be an array of 1 to 4 paths'));
    const climbing = refusal(['/channel/../etc/passwd']);
    expect(climbing).toEqual(new AgentRequestInvalid('audio[0] must stay inside /channel'));
    const outside = refusal(['/workspace/a.wav']);
    expect(outside).toEqual(new AgentRequestInvalid('audio[0] must be a /channel/… path'));
    expect(parseChatRequest({ ...REQUEST, audio: ['/channel/a.wav'] })).toEqual({
      ...REQUEST,
      audio: ['/channel/a.wav'],
    });
  });
});

describe("a measurement call's raw replies (model-training-team R37; A40's gateway half)", () => {
  const RAW_TEXT = '[TOOL_CALLS]lookup_order[ARGS]{"orderId":';
  /** A measurement call's defaults: the base entry's chat_template_kwargs alone, no sampling field. */
  const KWARGS = { chat_template_kwargs: { enable_thinking: false } };
  const MEASURED_BODY = {
    ...KWARGS,
    model: 'qwen3-0.6b-q8_0',
    messages: REQUEST.messages,
    max_tokens: 64,
    ...STREAMING,
  };

  it('a reply that is a call written as text is answered ok, that text whole, no tool call, the finish reason as streamed', async () => {
    let finish: string | undefined;
    const result = await still(
      streaming({ content: [RAW_TEXT], finishReason: 'stop' }),
      { chatDefaults: KWARGS, rawReplies: true, onFinishReason: (r) => (finish = r) },
      MEASURED_BODY,
    );
    expect([result.response, finish]).toEqual([{ ok: true, text: RAW_TEXT, toolCalls: [] }, 'stop']);
  });

  it('a reply cut at the token cap is answered ok, finish reason length', async () => {
    let finish: string | undefined;
    const result = await still(
      streaming({ content: [RAW_TEXT], finishReason: 'length' }),
      { chatDefaults: KWARGS, rawReplies: true, onFinishReason: (r) => (finish = r) },
      MEASURED_BODY,
    );
    expect([result.response, finish]).toEqual([{ ok: true, text: RAW_TEXT, toolCalls: [] }, 'length']);
  });

  it('a chunk that carries a tool-call fragment is bad_response, since this server was told to parse none', async () => {
    const result = await still(
      streaming({ toolCalls: [reply('c1', ['{', '}'])] }),
      { chatDefaults: KWARGS, rawReplies: true },
      MEASURED_BODY,
    );
    expect(result.response).toEqual({
      ok: false,
      reason: 'bad_response',
      // The chunk's JSON, cut at 200 characters.
      detail:
        "a run model's server parses no tool call, and this chunk carries one: " +
        '{"created":1790000000,"id":"chatcmpl-test","model":"m","system_fingerprint":"b11146-7fe450e19",' +
        '"object":"chat.completion.chunk","choices":[{"finish_reason":null,"index":0,"delta":{"tool_calls":[{"inde',
    });
  });

  it('a stream cut before its end is bad_response, as for any model', async () => {
    const result = await still(
      raw(sseText([present(llamaChunks({})[0], 'first llama chunk')])),
      { chatDefaults: KWARGS, rawReplies: true },
      MEASURED_BODY,
    );
    expect(result.response).toEqual({
      ok: false,
      reason: 'bad_response',
      detail: 'the stream ended before data: [DONE]',
    });
  });

  it('an error chunk in the stream is upstream_error, as for any model', async () => {
    const error = { error: { code: 500, message: 'slot unavailable', type: 'server_error' } };
    const result = await still(
      raw(sseText([present(llamaChunks({})[0], 'first llama chunk'), error])),
      { chatDefaults: KWARGS, rawReplies: true },
      MEASURED_BODY,
    );
    expect(result.response).toEqual({
      ok: false,
      reason: 'upstream_error',
      detail: `the stream reported an error: ${JSON.stringify(error)}`,
    });
  });
});

/**
 * resource-scheduler R10 (A10): a model call whose model is not served and whose start the scheduler refuses fails
 * `insufficient_resources` with R7's detail, at once and never retried; the reason is in both lists, and each reader
 * the plan's Inventory names passes it on as itself, never as `internal` or another reason.
 */
describe('insufficient_resources (resource-scheduler R10, A10)', () => {
  const ENTRY: ChatModelEntry = {
    kind: 'chat',
    id: 'demo-model',
    repo: 'Org/Demo-GGUF',
    revision: '23749fefcc72300e3a2ad315e1317431b06b590a',
    weights: 'model.gguf',
    files: [{ path: 'model.gguf', size: 1, sha256: 'a'.repeat(64) }],
    license: { id: 'apache-2.0', source: 'https://example/LICENSE', verified: '2026-09-26' },
    serve: { contextSize: 4096, residentPeakGiB: 41 },
    chat: {},
    toolCallStart: '<tool_call>\n',
  };
  const CACHED: CachedModel = { dir: '/models/sha256-x', weightsPath: '/models/sha256-x/model.gguf', status: 'cached' };
  /** R7's detail for the 41 GiB model beside a 95 GiB job on the 100 GiB machine of tests/helpers/scheduler.ts. */
  const DETAIL =
    "insufficient resources: demo-model needs 41 GiB and 5.0 GiB is free (168 GiB less the system's 4, colima's 64, job 9f3c2a7b1d4e5f60 95.0 GiB; 73.0 GiB measured available)";

  afterEach(() => {
    vi.useRealTimers();
  });

  it('a chat model not served beside a job holding the memory: refused in under 1,000 fake ms, nothing launched, asked once', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const logDir = await mkdtemp(join(tmpdir(), 'asha-gw-ms-'));
    const real = machineScheduler();
    try {
      const job = await real.scheduler.admit({ kind: 'job', name: 'job 9f3c2a7b1d4e5f60', needGiB: 95 });
      expect(job.ok).toBe(true);
      const launcher = new FakeLauncher();
      const server = new LlamaCppServer({
        now: () => Date.now(),
        runner: new FakeRunner().on('llama-server --version', ok('version: 6000')),
        launcher,
        logger: new RecordingLogger(),
        fetch: new FakeFetch(() => new Response('{"status":"ok"}', { status: 200 })).fetch,
        logDir,
        readyTimeoutMs: 5_000,
        keyFile: join(logDir, 'model-server.key'),
        writeKeyFile: writePrivateFile,
        orphans: realOrphanSweep,
      });
      server.admitWith({ admit: real.scheduler.admit.bind(real.scheduler), startedAtOf: () => Promise.resolve('x') });
      const t0 = Date.now();
      const timers = vi.getTimerCount();
      const failure = await server.lease(ENTRY, CACHED).catch((e: unknown) => e);
      expect([failure, failure instanceof ModelServerRefused, Date.now() - t0 < 1_000]).toEqual([
        new ModelServerRefused('demo-model', DETAIL),
        true,
        true,
      ]);
      expect(launcher.launched).toEqual([]);
      expect(real.logger.entries.filter((e) => e.event === 'resources.refused').map((e) => e.fields['what'])).toEqual([
        'demo-model',
      ]);
      // R7: the refusal waited on nothing, and left no timer of its own.
      expect(vi.getTimerCount()).toBe(timers);
    } finally {
      await real.scheduler.stop();
      await rm(logDir, { recursive: true, force: true });
    }
  });

  it("a chat call whose unloaded model cannot start again beside a 95 GiB process is answered insufficient_resources with R7's detail, its start asked once and never again, nothing sent (the review of 6db51e04, R1-SEM-004)", async () => {
    // The supervisor's own chat path (agents/index.ts lease and its mapping), over the real model server and scheduler.
    let full = false;
    const real = machineScheduler({ read: () => (full ? Promise.resolve(foreignReading(95)) : undefined) });
    const t = await admittedSupervisor(real);
    try {
      await t.supervisor.ensureOnline('greeter', t.main, t.sink);
      expect(await t.modelServer.unloadNow('tiny-model')).toBe(true);
      full = true;
      const input = t.main.postToConversation({ from: 'user-1', kind: 'input', text: 'hi' });
      const answer = await t.supervisor.chat(
        t.token(),
        { messages: [{ role: 'user', content: 'hi' }], maxTokens: 8 },
        { traceId: traceIdFor(input.conversation), spanId: 'c'.repeat(16) },
        new AbortController().signal,
      );
      expect(answer).toEqual({
        ok: false,
        reason: 'insufficient_resources',
        detail:
          "insufficient resources: tiny-model needs 60 GiB and 5.0 GiB is free (168 GiB less the system's 4, colima's 64, other-server 95.0 GiB; 168.0 GiB measured available)",
      });
      // The launch's start, then the call's one: a retry would ask a third time.
      expect([t.admissions, t.launcher.launched.length, t.modelFetch.requests]).toEqual([
        ['tiny-model', 'tiny-model'],
        1,
        [],
      ]);
      expect(t.logger.entries.filter((e) => e.event === 'model.chat_failed').map((e) => e.fields['reason'])).toEqual([
        'insufficient_resources',
      ]);
    } finally {
      await t.close();
    }
  });

  it('is in both lists, and every reader passes it on as itself', async () => {
    expect([
      MODEL_FAILURE_REASONS.includes('insufficient_resources'),
      (TRACE_REASONS as readonly string[]).includes('insufficient_resources'),
    ]).toEqual([true, true]);
    // agents/index.ts: a launch's failure classified (R9), the server's refusal and the launch's own.
    expect([
      classify(new ModelServerRefused('demo-model', DETAIL)),
      classify(new InsufficientResources(DETAIL)),
    ]).toEqual(['insufficient_resources', 'insufficient_resources']);
    // model-gateway/openai.ts: the OpenAI route's status and error body.
    expect([FAILURE_STATUS.insufficient_resources, errorBody(503, 'insufficient_resources', DETAIL)]).toEqual([
      503,
      { error: { message: DETAIL, type: 'server_error', param: null, code: 'insufficient_resources' } },
    ]);
    // modules/provider.ts (and the host's reasons, MODEL_FAILURE_REASONS): a provider's refusal as itself.
    const ref = {
      module: 'p',
      model: { id: 'm', prices: { inputUsdPerMTok: 0, outputUsdPerMTok: 0 } },
      settings: {},
      installed: { manifest: { cost: { model: 'free' } } },
    } as unknown as ProviderCallProps['ref'];
    const providerProps: ProviderCallProps = {
      host: {
        provider: () => Promise.resolve({ ok: false, reason: 'insufficient_resources', detail: DETAIL, logged: true }),
      },
      meter: { reserve: () => Promise.reject(new Error('not metered')), settle: () => Promise.resolve() },
      logger: new RecordingLogger(),
      ref,
      agent: 'a-1',
      channel: 'c',
      conversation: 'm1',
      abandon: new AbortController().signal,
      now: () => 0,
    };
    const chat = await providerChat(providerProps, { messages: [], maxTokens: 1 }, () => undefined);
    expect(chat.response).toEqual({ ok: false, reason: 'insufficient_resources', detail: DETAIL });
    // module-runtime/runtime.ts: a provider module's refusal answered as it was given.
    const written: string[] = [];
    await handleLine(
      {
        kind: 'ModelProvider',
        entry: { chat: () => Promise.resolve({ ok: false, reason: 'insufficient_resources', detail: DETAIL }) },
        secrets: {},
        write: (line) => written.push(line),
        log: () => undefined,
      },
      JSON.stringify({ id: 'r1', tool: 'chat', arguments: {} }),
    );
    expect(written.map((line) => (JSON.parse(line) as { reason?: unknown }).reason)).toEqual([
      'insufficient_resources',
    ]);
    // traces/index.ts: an agent's span that failed for it.
    const [span] = parseOtlpTraces({
      resourceSpans: [
        {
          resource: { attributes: [], droppedAttributesCount: 0 },
          scopeSpans: [
            {
              scope: { name: 'asha-agent-sdk' },
              spans: [
                {
                  traceId: '5b8efff798038103d269b633813fc60c',
                  spanId: '8e7c51b38a7d6d80',
                  parentSpanId: '00000000000000aa',
                  name: 'delivery',
                  kind: 1,
                  startTimeUnixNano: '1790540844043000000',
                  endTimeUnixNano: '1790540844043084917',
                  attributes: [],
                  droppedAttributesCount: 0,
                  events: [],
                  droppedEventsCount: 0,
                  status: { code: 2, message: 'insufficient_resources' },
                  links: [],
                  droppedLinksCount: 0,
                  flags: 769,
                },
              ],
            },
          ],
        },
      ],
    });
    expect(span?.outcome).toEqual({ status: 'error', reason: 'insufficient_resources' });
  });
});
