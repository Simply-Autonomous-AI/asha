// How the comparison calls a model (evals/chat/model.ts; docs/plans/chat.md 6.2; R87, R176; PRINCIPLES 13): the answering loop's
// model call made through the daemon's own gateway (`chatCompletion`) against a model server, as the product's call is,
// turned into the streaming call the loop is given. What is held: the request body is the gateway's own, with the catalogue
// entry's sampling under the recipe's and the answer's seed in it (so that five answers of one case can differ and a run can
// be repeated), the body of every request is kept exactly as sent so that its digest can be recorded, the words come to the
// loop as they stream and the thinking never does, the stream's own finish reason reaches the loop (a reply cut at the token
// limit is told apart), a tool call comes whole, a failure is data in the loop's form (the server not reached, a refusal, the
// entry's own bounds on the first chunk and between chunks), and a stop ends the call with the words so far, stopped.

import { afterEach, describe, expect, it } from 'vitest';

import { modelChat, sampling, type ModelProps } from '../../evals/chat/model.js';
import type { StreamedChat } from '../../src/agent-sdk/stream-chat.js';
import type { ChatRequest, ToolCall } from '../../src/shared/protocol.js';
import { FakeFetch, hangUntilAborted, json } from '../helpers/fakes.js';
import { manualStream, sseResponse, sseText } from '../helpers/llama-stream.js';

const SEED = 3;
const TOP_P = 0.95;
const OTHER_SEED = 99;
const SMALL_BUDGET = 100;
const HTTP_ERROR = 500;
const WINDOW = 114_688;
const RESIDENT_GIB = 35;
const SERVE = { contextSize: WINDOW, residentPeakGiB: RESIDENT_GIB };
const MAX_TOKENS = 8192;
const BOUND_MS = 30;
const TICK_MS = 5;
const HALF = 'Half an';
const ENDPOINT = { baseUrl: 'http://127.0.0.1:51305', model: 'model-x', apiKey: 'secret-key' };
const SEARCH_ARGUMENTS = '{"query":"mooring fee"}';

const request = (extra: Partial<ChatRequest> = {}): ChatRequest => ({
  messages: [
    { role: 'system', content: 'You are Chat.' },
    { role: 'user', content: 'What is the fee?' },
  ],
  maxTokens: MAX_TOKENS,
  tools: [
    {
      type: 'function',
      function: {
        name: 'tavily__search',
        description: 'Search the web',
        parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
      },
    },
  ],
  ...extra,
});

function props(fake: FakeFetch, extra: Partial<ModelProps> = {}): ModelProps {
  return {
    fetch: fake.fetch,
    endpoint: ENDPOINT,
    entry: {
      chat: { temperature: 1, top_p: TOP_P },
      toolCallStart: '<|tool_call>call:',
      serve: SERVE,
    },
    recipe: { chat: { temperature: 0 } },
    ...extra,
  };
}

const pause = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** What a call was told: its words in order, and what it answered. */
async function call(
  fake: FakeFetch,
  extra: Partial<ModelProps> = {},
  signal: AbortSignal = new AbortController().signal,
  asked: ChatRequest = request(),
): Promise<{ told: string[]; answer: StreamedChat; calls: ReturnType<typeof modelChat> }> {
  const calls = modelChat(props(fake, extra), SEED);
  const told: string[] = [];
  const answer = await calls.chat(
    asked,
    (text) => {
      told.push(text);
    },
    signal,
  );
  return { told, answer, calls };
}

const stream = (script: Parameters<typeof sseResponse>[0]): FakeFetch => new FakeFetch(() => sseResponse(script));
const controllers: AbortController[] = [];
afterEach(() => {
  controllers.splice(0).forEach((c) => {
    c.abort();
  });
});

describe('the request is the gateway’s, with the recipe’s sampling over the entry’s and the answer’s seed', () => {
  it('has the entry’s sampling, the recipe’s over it, and the seed', () => {
    expect(sampling({ chat: { temperature: 1, top_p: TOP_P } }, { chat: { temperature: 0 } }, SEED)).toEqual({
      temperature: 0,
      top_p: TOP_P,
      seed: SEED,
    });
    // A recipe that names a seed does not keep it: the answer's own is what makes five answers five.
    expect(sampling({ chat: {} }, { chat: { seed: OTHER_SEED } }, SEED)).toEqual({ seed: SEED });
  });

  it('sends the loop’s messages and tools, the seed and the sampling, streaming, to the server with its key', async () => {
    const fake = stream({ content: ['Hello'] });
    const { calls } = await call(fake);
    const body = JSON.parse(calls.firstBody()) as Record<string, unknown>;
    expect(body).toMatchObject({
      model: ENDPOINT.model,
      seed: SEED,
      temperature: 0,
      top_p: TOP_P,
      max_tokens: MAX_TOKENS,
      stream: true,
      messages: [
        { role: 'system', content: 'You are Chat.' },
        { role: 'user', content: 'What is the fee?' },
      ],
    });
    expect(body['tools']).toEqual(request().tools);
    expect(body['tool_choice']).toBeUndefined();
    const [sent] = fake.requests;
    expect(sent?.url).toBe(`${ENDPOINT.baseUrl}/v1/chat/completions`);
    expect(JSON.stringify(sent?.init?.headers)).toContain(`Bearer ${ENDPOINT.apiKey}`);
  });

  it('keeps the body of each request exactly as it was sent, the first of them first', async () => {
    const fake = stream({ content: ['Hello'] });
    const { calls } = await call(fake);
    await calls.chat(request({ maxTokens: SMALL_BUDGET }), () => undefined, new AbortController().signal);
    expect(calls.bodies()).toHaveLength(fake.requests.length);
    expect(calls.bodies()[0]).toBe(fake.requests[0]?.init?.body);
    expect(calls.bodies()[1]).toBe(fake.requests[1]?.init?.body);
    expect(calls.firstBody()).toBe(calls.bodies()[0]);
    expect(JSON.parse(calls.bodies()[1] ?? '{}')).toMatchObject({ max_tokens: SMALL_BUDGET });
  });

  it('opens a required tool call with the entry\u2019s own start, as the gateway does for the model\u2019s template', async () => {
    const { calls } = await call(stream({ content: ['x'] }), {}, undefined, request({ requireToolCall: true }));
    const body = JSON.parse(calls.firstBody()) as {
      tool_choice: string;
      messages: { role: string; content: string }[];
    };
    expect(body.tool_choice).toBe('required');
    expect(body.messages.at(-1)).toEqual({ role: 'assistant', content: props(stream({})).entry.toolCallStart });
  });

  it('says so when no request was sent, rather than give a body that is not there', () => {
    const calls = modelChat(props(stream({ content: ['x'] })), SEED);
    expect(() => calls.firstBody()).toThrow('sent no request');
  });

  it('sends the tools as the entry wants them: flat when it says flat, as written otherwise', async () => {
    const anyOf = {
      type: 'function' as const,
      function: {
        name: 'answer',
        description: 'Answer',
        parameters: {
          anyOf: [
            { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] },
            { type: 'object', properties: { b: { type: 'string' } }, required: ['b'] },
          ],
        },
      },
    };
    const asked = request({ tools: [anyOf] });
    const flat = await call(
      stream({ content: ['x'] }),
      { entry: { ...props(stream({})).entry, toolParameters: 'flat' } },
      undefined,
      asked,
    );
    const plain = await call(stream({ content: ['x'] }), {}, undefined, asked);
    const parametersOf = (body: string): Record<string, unknown> =>
      (JSON.parse(body) as { tools: { function: { parameters: Record<string, unknown> } }[] }).tools[0]?.function
        .parameters ?? {};
    expect(Object.keys(parametersOf(flat.calls.firstBody()))).toContain('properties');
    expect(Object.keys(parametersOf(plain.calls.firstBody()))).toEqual(['anyOf']);
  });
});

describe('the answer, as the loop is given it', () => {
  it('tells the words as they stream, in order, and answers them whole with the stream’s finish reason', async () => {
    const { told, answer } = await call(stream({ content: ['Hel', 'lo'] }));
    expect(told).toEqual(['Hel', 'lo']);
    expect(answer).toEqual({ ok: true, text: 'Hello', toolCalls: [], finishReason: 'stop' });
  });

  it('carries a reply cut at the token limit as one, by the finish reason', async () => {
    const { answer } = await call(stream({ content: ['It goes up to'], finishReason: 'length' }));
    expect(answer).toMatchObject({ ok: true, finishReason: 'length' });
  });

  it('never tells the thinking as words, and never answers it as words', async () => {
    const { told, answer } = await call(stream({ reasoning: ['Let me think.'], content: ['Answer.'] }));
    expect(told).toEqual(['Answer.']);
    expect(answer).toMatchObject({ ok: true, text: 'Answer.' });
  });

  it('answers a tool call whole, its arguments an object', async () => {
    const { answer } = await call(
      stream({
        content: ['Looking.'],
        toolCalls: [
          {
            id: 'call-1',
            name: 'tavily__search',
            fragments: [SEARCH_ARGUMENTS.slice(0, TICK_MS), SEARCH_ARGUMENTS.slice(TICK_MS)],
          },
        ],
      }),
    );
    const calls: ToolCall[] = answer.ok ? [...answer.toolCalls] : [];
    expect(calls).toEqual([{ id: 'call-1', name: 'tavily__search', arguments: { query: 'mooring fee' } }]);
    expect(answer).toMatchObject({ ok: true, finishReason: 'tool_calls' });
  });
});

describe('a failure is data, in the loop’s form', () => {
  it('is unavailable when the server cannot be reached', async () => {
    const fake = new FakeFetch(() => Promise.reject(new TypeError('fetch failed')));
    const { answer } = await call(fake);
    expect(answer).toMatchObject({ ok: false, reason: 'unavailable' });
  });

  it('is an upstream error when the server refuses, with its words', async () => {
    const fake = new FakeFetch(() => json(HTTP_ERROR, { error: { message: 'out of memory' } }));
    const { answer } = await call(fake);
    expect(answer).toMatchObject({ ok: false, reason: 'upstream_error' });
    expect(answer.ok ? '' : answer.detail).toContain('out of memory');
  });

  it('is a timeout when the entry’s own bound to the first chunk passes', async () => {
    const fake = new FakeFetch((_url, init) => hangUntilAborted(init));
    const { answer } = await call(fake, {
      entry: { ...props(fake).entry, serve: { ...SERVE, firstChunkBoundMs: BOUND_MS } },
    });
    expect(answer).toMatchObject({ ok: false, reason: 'timeout' });
  });

  it('is a timeout when the entry’s own bound between chunks passes', async () => {
    const fake = new FakeFetch((_url, init) => {
      const held = manualStream(init?.signal as AbortSignal);
      held.send(
        sseText([{ id: 'chatcmpl-1', choices: [{ index: 0, delta: { content: 'Half' }, finish_reason: null }] }]),
      );
      return held.response;
    });
    const { answer } = await call(fake, {
      entry: { ...props(fake).entry, serve: { ...SERVE, idleBoundMs: BOUND_MS } },
    });
    expect(answer).toMatchObject({ ok: false, reason: 'timeout' });
  });
});

describe('a stop ends the call with the words so far', () => {
  it('answers no words, stopped, when it comes before the server answers', async () => {
    const fake = new FakeFetch((_url, init) => hangUntilAborted(init));
    const controller = new AbortController();
    controllers.push(controller);
    const calling = call(fake, {}, controller.signal);
    await pause(TICK_MS);
    controller.abort();
    const { answer } = await calling;
    expect(answer).toEqual({ ok: true, text: '', toolCalls: [], stopped: true });
  });

  it('answers the words told so far, stopped, when it comes in the middle of a stream', async () => {
    const controller = new AbortController();
    controllers.push(controller);
    const fake = new FakeFetch((_url, init) => {
      const held = manualStream(init?.signal as AbortSignal);
      held.send(
        sseText([{ id: 'chatcmpl-1', choices: [{ index: 0, delta: { content: HALF }, finish_reason: null }] }]),
      );
      return held.response;
    });
    const calling = call(fake, {}, controller.signal);
    await pause(TICK_MS);
    controller.abort();
    const { told, answer } = await calling;
    expect(told).toEqual([HALF]);
    expect(answer).toEqual({ ok: true, text: HALF, toolCalls: [], stopped: true });
  });
});
