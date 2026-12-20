// The OpenAI-compatible route's translation and answers (docs/plans/archive/openai-compatible-endpoint.md R4–R14, R19; A1,
// A2, A7): `parseOpenAiChat`'s every mapping and refusal, exact; the bodies stock clients actually sent (the probe of
// 2026-11-03, copied in tests/fixtures/probes/openai-clients-2026-11-03/) translated whole; the completion, chunk,
// usage and error bodies; and a `CompletionStream` over a recording sink, byte for byte.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  CompletionStream,
  FAILURE_STATUS,
  OpenAiRequestInvalid,
  completionBody,
  completionId,
  errorBody,
  finishReasonOf,
  modelsBody,
  parseOpenAiChat,
  sseData,
  usageOf,
  type CompletionSink,
} from '../../src/daemon/model-gateway/openai.js';
import { MODEL_FAILURE_REASONS } from '../../src/shared/protocol.js';

const MODEL = 'qwen3-8b-q4_k_m';
const BOUNDS = { model: MODEL, maxTokens: 4096, thinking: false };
const HI = [{ role: 'user', content: 'hi' }];

/** A request with the right model and one user turn, `extra` beside them. */
const request = (extra: Record<string, unknown> = {}) => ({ model: MODEL, messages: HI, ...extra });

/** The refusal `act` throws, as its status, code and message; a test fails if it throws anything else, or nothing. */
function refusal(act: () => unknown): { status: number; code: string; message: string } {
  try {
    act();
  } catch (error) {
    if (!(error instanceof OpenAiRequestInvalid)) throw error;
    return { status: error.status, code: error.code, message: error.message };
  }
  throw new Error('nothing was refused');
}

const refused = (body: unknown) => refusal(() => parseOpenAiChat(body, BOUNDS));
const invalid = (message: string) => ({ status: 400, code: 'invalid_request', message });
const unsupported = (message: string) => ({ status: 400, code: 'unsupported_parameter', message });

/** The asha body a request translates to. */
const bodyOf = (raw: unknown) => parseOpenAiChat(raw, BOUNDS).body;

describe('parseOpenAiChat: the subset, translated into the /model/chat body (R4–R10)', () => {
  it('a plain request: its turns, and the recipe bound as maxTokens when it names none (R6)', () => {
    expect(parseOpenAiChat(request(), BOUNDS)).toEqual({
      body: { messages: HI, maxTokens: 4096 },
      stream: false,
      includeUsage: false,
      reasoningDropped: 0,
    });
    expect(parseOpenAiChat(request(), { ...BOUNDS, maxTokens: 32_000 }).body).toEqual({
      messages: HI,
      maxTokens: 32_000,
    });
  });

  it('max_tokens or max_completion_tokens is maxTokens as given, its bound left to parseChatRequest; both is refused (R6)', () => {
    expect(bodyOf(request({ max_tokens: 50 }))).toEqual({ messages: HI, maxTokens: 50 });
    expect(bodyOf(request({ max_completion_tokens: 60 }))).toEqual({ messages: HI, maxTokens: 60 });
    // Over the bound, or not a number: passed on unchanged, for parseChatRequest's one rule (R2).
    expect(bodyOf(request({ max_tokens: 4097 }))).toEqual({ messages: HI, maxTokens: 4097 });
    expect(bodyOf(request({ max_tokens: '8' }))).toEqual({ messages: HI, maxTokens: '8' });
    expect(refused(request({ max_tokens: 5, max_completion_tokens: 5 }))).toEqual(
      invalid('give one of max_tokens and max_completion_tokens, not both'),
    );
  });

  it("a remote caller's bounds lower a max_tokens over the bound to the bound and say what was asked (cloud-connect-inference D332)", () => {
    const remote = { ...BOUNDS, lowersMaxTokens: true as const };
    // OpenAI's max_tokens is an upper bound: opencode's 32,000 for a model it does not know is served at the bound.
    expect(parseOpenAiChat(request({ max_tokens: 32_000 }), remote)).toEqual({
      body: { messages: HI, maxTokens: 4096 },
      stream: false,
      includeUsage: false,
      reasoningDropped: 0,
      maxTokensAsked: 32_000,
    });
    expect(parseOpenAiChat(request({ max_completion_tokens: 4097 }), remote).body).toEqual({
      messages: HI,
      maxTokens: 4096,
    });
    expect(parseOpenAiChat(request({ max_completion_tokens: 4097 }), remote).maxTokensAsked).toBe(4097);
    // At or under the bound: as given, nothing said.
    const plain = { stream: false, includeUsage: false, reasoningDropped: 0 };
    expect(parseOpenAiChat(request({ max_tokens: 4096 }), remote)).toEqual({
      body: { messages: HI, maxTokens: 4096 },
      ...plain,
    });
    expect(parseOpenAiChat(request({ max_tokens: 50 }), remote).body).toEqual({ messages: HI, maxTokens: 50 });
    expect(parseOpenAiChat(request(), remote)).toEqual({ body: { messages: HI, maxTokens: 4096 }, ...plain });
    // Not a whole number above zero: never lowered, left for parseChatRequest's refusal.
    expect(parseOpenAiChat(request({ max_tokens: '9000' }), remote).body).toEqual({ messages: HI, maxTokens: '9000' });
    expect(parseOpenAiChat(request({ max_tokens: 9000.5 }), remote).body).toEqual({ messages: HI, maxTokens: 9000.5 });
    // An agent's bounds never lower: over the bound stays over, for its refusal (R2).
    expect(parseOpenAiChat(request({ max_tokens: 32_000 }), BOUNDS)).toEqual({
      body: { messages: HI, maxTokens: 32_000 },
      ...plain,
    });
  });

  it('maps every role: system and developer to system, user, assistant with its tool calls, tool (R7)', () => {
    expect(
      bodyOf(
        request({
          messages: [
            { role: 'system', content: 's' },
            { role: 'developer', content: 'd' },
            { role: 'user', content: 'u' },
            {
              role: 'assistant',
              content: null,
              tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get', arguments: '{"city":"Paris"}' } }],
            },
            { role: 'tool', tool_call_id: 'c1', content: '{"temp":20}' },
            { role: 'assistant', content: 'done' },
          ],
        }),
      ),
    ).toEqual({
      messages: [
        { role: 'system', content: 's' },
        { role: 'system', content: 'd' },
        { role: 'user', content: 'u' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'get', arguments: { city: 'Paris' } }] },
        { role: 'tool', toolCallId: 'c1', content: '{"temp":20}' },
        { role: 'assistant', content: 'done' },
      ],
      maxTokens: 4096,
    });
  });

  it("an assistant turn's reasoning_content, which opencode sends back on a DeepSeek model's turns, is dropped and counted while thinking is off, refused while it is on (R7)", () => {
    const sent = request({
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'a', reasoning_content: 'thought' },
        { role: 'assistant', content: null, reasoning_content: '', tool_calls: [] },
        { role: 'assistant', content: 'b' },
      ],
    });
    const off = parseOpenAiChat(sent, BOUNDS);
    expect([off.body, off.reasoningDropped]).toEqual([
      {
        messages: [
          { role: 'user', content: 'hi' },
          { role: 'assistant', content: 'a' },
          { role: 'assistant', content: '', toolCalls: [] },
          { role: 'assistant', content: 'b' },
        ],
        maxTokens: 4096,
      },
      2,
    ]);
    expect(refused(request({ messages: [{ role: 'assistant', content: '', reasoning_content: 7 }] }))).toEqual(
      invalid('messages[0]: reasoning_content must be a string'),
    );
    expect(refusal(() => parseOpenAiChat(sent, { ...BOUNDS, thinking: true }))).toEqual(
      unsupported(
        "messages[1]: unsupported parameter(s): reasoning_content (reasoning_content is not carried while the model's thinking is on: the Coding Team backlog's B1 and B2); this route takes role, content, tool_calls",
      ),
    );
    expect(
      refusal(() =>
        parseOpenAiChat(request({ messages: [{ role: 'assistant', content: '', refusal: 'no' }] }), {
          ...BOUNDS,
          thinking: true,
        }),
      ),
    ).toEqual(
      unsupported('messages[0]: unsupported parameter(s): refusal; this route takes role, content, tool_calls'),
    );
  });

  it("an assistant turn's content: absent, null and empty are all the empty text; an empty tool_calls list is kept (R7)", () => {
    const turns = bodyOf(
      request({
        messages: [
          { role: 'assistant' },
          { role: 'assistant', content: null },
          { role: 'assistant', content: '', tool_calls: [] },
        ],
      }),
    );
    expect(turns).toEqual({
      messages: [
        { role: 'assistant', content: '' },
        { role: 'assistant', content: '' },
        { role: 'assistant', content: '', toolCalls: [] },
      ],
      maxTokens: 4096,
    });
  });

  it('joins text parts with a newline in every role (R7)', () => {
    const parts = [
      { type: 'text', text: 'a' },
      { type: 'text', text: 'b' },
    ];
    expect(
      bodyOf(
        request({
          messages: [
            { role: 'system', content: parts },
            { role: 'user', content: parts },
            { role: 'assistant', content: parts },
            { role: 'tool', tool_call_id: 'c1', content: parts },
            { role: 'user', content: [] },
          ],
        }),
      ),
    ).toEqual({
      messages: [
        { role: 'system', content: 'a\nb' },
        { role: 'user', content: 'a\nb' },
        { role: 'assistant', content: 'a\nb' },
        { role: 'tool', toolCallId: 'c1', content: 'a\nb' },
        { role: 'user', content: '' },
      ],
      maxTokens: 4096,
    });
  });

  it('passes on what parseChatRequest checks itself: a content that is neither text nor parts, an id, a name (R2)', () => {
    expect(
      bodyOf(
        request({
          messages: [
            { role: 'user', content: 5 },
            { role: 'tool', content: 'x' },
            {
              role: 'assistant',
              content: '',
              tool_calls: [{ id: '', type: 'function', function: { name: 7, arguments: '{}' } }],
            },
          ],
        }),
      ),
    ).toEqual({
      messages: [
        { role: 'user', content: 5 },
        { role: 'tool', toolCallId: undefined, content: 'x' },
        { role: 'assistant', content: '', toolCalls: [{ id: '', name: 7, arguments: {} }] },
      ],
      maxTokens: 4096,
    });
  });

  it('refuses a malformed message, part or tool call, naming where (R7)', () => {
    const one = (message: unknown) => refused(request({ messages: [message] }));
    expect(refused(request({ messages: 'hi' }))).toEqual(invalid('messages must be a non-empty array'));
    expect(one('hi')).toEqual(invalid('messages[0]: a message must be an object'));
    expect(one({ role: 'function', content: 'x' })).toEqual(
      invalid('messages[0]: role must be system, developer, user, assistant or tool'),
    );
    expect(one({ role: 'user', content: ['x'] })).toEqual(
      invalid('messages[0]: content[0]: a content part must be an object'),
    );
    expect(one({ role: 'user', content: [{ type: 'text', text: 3 }] })).toEqual(
      invalid('messages[0]: content[0]: text must be a string'),
    );
    expect(one({ role: 'user', content: [{ type: 'input_audio' }] })).toEqual(
      invalid('messages[0]: content[0]: type must be "text" or "image_url"; got "input_audio"'),
    );
    expect(one({ role: 'system', content: [{ type: 'image_url', image_url: { url: '/channel/a.png' } }] })).toEqual(
      invalid('messages[0]: content[0]: type must be "text"; got "image_url"'),
    );
    expect(one({ role: 'tool', tool_call_id: 'c', content: [{ text: 'x' }] })).toEqual(
      invalid('messages[0]: content[0]: type must be "text"; got null'),
    );
    expect(one({ role: 'assistant', content: '', tool_calls: {} })).toEqual(
      invalid('messages[0]: tool_calls must be an array'),
    );
    expect(one({ role: 'assistant', content: '', tool_calls: [null] })).toEqual(
      invalid('messages[0]: tool_calls[0]: a tool call must be an object'),
    );
    const call = (c: Record<string, unknown>) => one({ role: 'assistant', content: '', tool_calls: [c] });
    expect(call({ id: 'c', type: 'custom', function: { name: 'f', arguments: '{}' } })).toEqual(
      invalid('messages[0]: tool_calls[0]: type must be "function"'),
    );
    expect(call({ id: 'c', type: 'function', function: 'f' })).toEqual(
      invalid('messages[0]: tool_calls[0]: function must be {name, arguments}'),
    );
    expect(call({ id: 'c', type: 'function', function: { name: 'f', arguments: { a: 1 } } })).toEqual(
      invalid('messages[0]: tool_calls[0]: function.arguments must be the text of a JSON object'),
    );
    expect(call({ id: 'c', type: 'function', function: { name: 'f', arguments: '{"a":' } })).toEqual(
      invalid('messages[0]: tool_calls[0]: function.arguments is not JSON: {"a":'),
    );
    expect(call({ id: 'c', type: 'function', function: { name: 'f', arguments: '[1]' } })).toEqual(
      invalid('messages[0]: tool_calls[0]: function.arguments must be the text of a JSON object'),
    );
  });

  it('refuses any key outside the subset, at every depth, naming each (R4)', () => {
    expect(refused(request({ temperature: 0, response_format: { type: 'json_object' } }))).toEqual(
      unsupported(
        'unsupported parameter(s): temperature, response_format; this route takes model, messages, max_tokens, max_completion_tokens, tools, tool_choice, stream, stream_options, n',
      ),
    );
    expect(refused(request({ messages: [{ role: 'user', content: 'hi', name: 'alice' }] }))).toEqual(
      unsupported('messages[0]: unsupported parameter(s): name; this route takes role, content'),
    );
    expect(
      refused(request({ messages: [{ role: 'user', content: [{ type: 'text', text: 'x', cache: 1 }] }] })),
    ).toEqual(unsupported('messages[0]: content[0]: unsupported parameter(s): cache; this route takes type, text'));
    expect(refused(request({ messages: [{ role: 'assistant', content: '', refusal: null }] }))).toEqual(
      unsupported(
        'messages[0]: unsupported parameter(s): refusal; this route takes role, content, tool_calls, reasoning_content',
      ),
    );
    expect(refused(request({ messages: [{ role: 'tool', tool_call_id: 'c', content: 'x', name: 't' }] }))).toEqual(
      unsupported('messages[0]: unsupported parameter(s): name; this route takes role, tool_call_id, content'),
    );
    const call = { id: 'c', type: 'function', function: { name: 'f', arguments: '{}', strict: true }, x: 1 };
    expect(refused(request({ messages: [{ role: 'assistant', content: '', tool_calls: [call] }] }))).toEqual(
      unsupported('messages[0]: tool_calls[0]: unsupported parameter(s): x; this route takes id, type, function'),
    );
    const strict = { id: 'c', type: 'function', function: { name: 'f', arguments: '{}', strict: true } };
    expect(refused(request({ messages: [{ role: 'assistant', content: '', tool_calls: [strict] }] }))).toEqual(
      unsupported('messages[0]: tool_calls[0]: unsupported parameter(s): strict; this route takes name, arguments'),
    );
  });

  it('refuses a body that is no object (R4)', () => {
    for (const body of [null, [], 'x', 3]) expect(refused(body)).toEqual(invalid('the body must be a JSON object'));
  });

  it("refuses a model other than the recipe's, or none, 404 model_not_found (R5)", () => {
    const message = (got: string) =>
      `model must be "${MODEL}", this agent's recipe's model (GET /agent/v1/models); got ${got}`;
    expect(refused({ messages: HI })).toEqual({ status: 404, code: 'model_not_found', message: message('null') });
    expect(refused(request({ model: 'gpt-4o' }))).toEqual({
      status: 404,
      code: 'model_not_found',
      message: message('"gpt-4o"'),
    });
  });

  it('n is 1 when given; stream a boolean; stream_options {} or {include_usage}, only with stream (R4)', () => {
    expect(parseOpenAiChat(request({ n: 1, stream: false }), BOUNDS)).toEqual({
      body: { messages: HI, maxTokens: 4096 },
      stream: false,
      includeUsage: false,
      reasoningDropped: 0,
    });
    expect(parseOpenAiChat(request({ stream: true }), BOUNDS).includeUsage).toBe(false);
    expect(parseOpenAiChat(request({ stream: true, stream_options: {} }), BOUNDS).includeUsage).toBe(false);
    expect(parseOpenAiChat(request({ stream: true, stream_options: { include_usage: false } }), BOUNDS)).toEqual({
      body: { messages: HI, maxTokens: 4096 },
      stream: true,
      includeUsage: false,
      reasoningDropped: 0,
    });
    expect(parseOpenAiChat(request({ stream: true, stream_options: { include_usage: true } }), BOUNDS)).toEqual({
      body: { messages: HI, maxTokens: 4096 },
      stream: true,
      includeUsage: true,
      reasoningDropped: 0,
    });
    expect(refused(request({ n: 2 }))).toEqual(invalid('n must be 1: asha answers with one choice'));
    expect(refused(request({ stream: 'yes' }))).toEqual(invalid('stream must be true or false'));
    expect(refused(request({ stream_options: { include_usage: true } }))).toEqual(
      invalid('stream_options is only for stream: true'),
    );
    expect(refused(request({ stream: true, stream_options: [] }))).toEqual(invalid('stream_options must be an object'));
    expect(refused(request({ stream: true, stream_options: { include_usage: 1 } }))).toEqual(
      invalid('stream_options.include_usage must be true or false'),
    );
    expect(refused(request({ stream: true, stream_options: { include_obfuscation: true } }))).toEqual(
      unsupported('stream_options: unsupported parameter(s): include_obfuscation; this route takes include_usage'),
    );
  });

  it("fills a tool's absent description and parameters, keeps given ones, and leaves any other shape to parseTools (R9)", () => {
    const given = { type: 'object', properties: { city: { type: 'string' } } };
    expect(
      bodyOf(
        request({
          tools: [
            { type: 'function', function: { name: 'a' } },
            { type: 'function', function: { name: 'b', description: 'B', parameters: given } },
            'not a tool',
            { type: 'function' },
          ],
        }),
      ),
    ).toEqual({
      messages: HI,
      maxTokens: 4096,
      tools: [
        { type: 'function', function: { name: 'a', description: '', parameters: { type: 'object', properties: {} } } },
        { type: 'function', function: { name: 'b', description: 'B', parameters: given } },
        'not a tool',
        { type: 'function' },
      ],
    });
    expect(bodyOf(request({ tools: {} }))).toEqual({ messages: HI, maxTokens: 4096, tools: {} });
    expect(refused(request({ tools: [{ type: 'function', function: { name: 'a', strict: true } }] }))).toEqual(
      unsupported(
        'tools[0].function: unsupported parameter(s): strict; this route takes name, description, parameters',
      ),
    );
    expect(refused(request({ tools: [{ type: 'function', function: { name: 'a' }, cache_control: {} }] }))).toEqual(
      unsupported('tools[0]: unsupported parameter(s): cache_control; this route takes type, function'),
    );
  });

  it('tool_choice: absent or "auto" asks nothing, "required" is requireToolCall; anything else is refused (R10)', () => {
    expect(bodyOf(request({ tool_choice: 'auto' }))).toEqual({ messages: HI, maxTokens: 4096 });
    expect(bodyOf(request({ tool_choice: 'required' }))).toEqual({
      messages: HI,
      maxTokens: 4096,
      requireToolCall: true,
    });
    expect(refused(request({ tool_choice: 'none' }))).toEqual(
      invalid('tool_choice must be "auto" or "required"; got "none"'),
    );
    expect(refused(request({ tool_choice: { type: 'function', function: { name: 'a' } } }))).toEqual(
      invalid('tool_choice must be "auto" or "required"; got {"type":"function","function":{"name":"a"}}'),
    );
  });

  describe('image parts (R8)', () => {
    const image = (url: unknown, extra: Record<string, unknown> = {}) => ({
      type: 'image_url',
      image_url: { url, ...extra },
    });
    const look = (...parts: unknown[]) =>
      request({ messages: [{ role: 'user', content: [{ type: 'text', text: 'look' }, ...parts] }] });

    it("the last user message's image urls become images, its text the turn's content", () => {
      expect(
        bodyOf(
          request({
            messages: [
              { role: 'user', content: 'first' },
              { role: 'assistant', content: 'ok' },
              {
                role: 'user',
                content: [
                  { type: 'text', text: 'look' },
                  image('/channel/a.png'),
                  image('/channel/b.jpg', { detail: 'auto' }),
                ],
              },
              { role: 'tool', tool_call_id: 'c', content: 'r' },
            ],
          }),
        ),
      ).toEqual({
        messages: [
          { role: 'user', content: 'first' },
          { role: 'assistant', content: 'ok' },
          { role: 'user', content: 'look' },
          { role: 'tool', toolCallId: 'c', content: 'r' },
        ],
        maxTokens: 4096,
        images: ['/channel/a.png', '/channel/b.jpg'],
      });
    });

    it('a url with no scheme is passed on for the channelPaths rules of parseChatRequest, whatever it is', () => {
      expect(bodyOf(look(image('/channel/../x.png'), image('a.png'), image(3)))).toEqual({
        messages: [{ role: 'user', content: 'look' }],
        maxTokens: 4096,
        images: ['/channel/../x.png', 'a.png', 3],
      });
    });

    it.each([
      'data:image/png;base64,iVBORw0KGgo=',
      'https://example.com/a.png',
      'http://169.254.169.254/latest',
      'file:///etc/passwd',
      'HTTPS://EXAMPLE.COM/a.png',
    ])('refuses %s: unsupported_image_url, nothing fetched', (url) => {
      expect(refused(look(image(url)))).toEqual({
        status: 400,
        code: 'unsupported_image_url',
        message:
          "messages[0]: content[1]: image_url.url must be a /channel/… path in this channel's file space; a data: URI or a URL is not taken, and the daemon fetches nothing",
      });
    });

    it('refuses an image outside the last user message, a malformed part, and a detail other than auto', () => {
      expect(
        refused(
          request({
            messages: [
              { role: 'user', content: [image('/channel/a.png')] },
              { role: 'user', content: 'again' },
            ],
          }),
        ),
      ).toEqual(invalid('messages[0]: content[0]: an image_url part is taken only in the last user message'));
      expect(refused(look({ type: 'image_url', image_url: '/channel/a.png' }))).toEqual(
        invalid('messages[0]: content[1]: image_url must be {url}'),
      );
      expect(refused(look(image('/channel/a.png', { detail: 'high' })))).toEqual(
        invalid('messages[0]: content[1]: image_url.detail must be "auto" when given'),
      );
      expect(refused(look(image('/channel/a.png', { format: 'png' })))).toEqual(
        unsupported(
          'messages[0]: content[1]: image_url: unsupported parameter(s): format; this route takes url, detail',
        ),
      );
      expect(refused(look({ ...image('/channel/a.png'), detail: 'auto' }))).toEqual(
        unsupported('messages[0]: content[1]: unsupported parameter(s): detail; this route takes type, image_url'),
      );
    });
  });
});

describe('the bodies stock clients sent, probed 2026-11-03, translated whole (A7)', () => {
  interface Seen {
    readonly client: string;
    readonly method: string;
    readonly body: unknown;
  }
  const PROBE = join(import.meta.dirname, '..', 'fixtures', 'probes', 'openai-clients-2026-11-03');
  const node = JSON.parse(readFileSync(join(PROBE, 'node-clients.json'), 'utf8')) as Seen[];
  const strands = JSON.parse(readFileSync(join(PROBE, 'strands.json'), 'utf8')) as { body: unknown }[];
  const posted = (client: string) => node.filter((s) => s.client === client && s.method === 'POST').map((s) => s.body);
  const WEATHER = {
    type: 'function',
    function: {
      name: 'get_weather',
      description: 'Weather',
      parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
    },
  };
  const CALLED = {
    role: 'assistant',
    content: '',
    toolCalls: [{ id: 'c1', name: 'get_weather', arguments: { city: 'Paris' } }],
  };
  const RESULT = { role: 'tool', toolCallId: 'c1', content: '{"temp":20}' };
  const PARIS = { role: 'user', content: 'weather in Paris' };

  it('records every client the plan names, and the model list openai-node asked for', () => {
    expect(node.map((s) => `${s.client} ${s.method}`)).toEqual([
      'openai:plain POST',
      'openai:stream POST',
      'openai:models GET',
      'ai:plain POST',
      'ai:system+maxtokens POST',
      'ai:stream POST',
      'ai:tools-loop POST',
      'ai:tools-loop POST',
      // The AI SDK fetched the image url itself and failed; a non-URL string it decoded as base64 (README).
      'ai:image-url undefined',
      'ai:image-path-string undefined',
      'langchain:plain POST',
      'langchain:stream POST',
      'langchain:tools POST',
      'langchain:tool-result POST',
      'langchain:named POST',
    ]);
  });

  it.each([
    [
      'openai:plain',
      [{ stream: false, includeUsage: false, reasoningDropped: 0, body: { messages: HI, maxTokens: 4096 } }],
    ],
    [
      'openai:stream',
      [{ stream: true, includeUsage: true, reasoningDropped: 0, body: { messages: HI, maxTokens: 4096 } }],
    ],
    [
      'ai:plain',
      [{ stream: false, includeUsage: false, reasoningDropped: 0, body: { messages: HI, maxTokens: 4096 } }],
    ],
    [
      'ai:system+maxtokens',
      [
        {
          stream: false,
          includeUsage: false,
          reasoningDropped: 0,
          body: { messages: [{ role: 'system', content: 'be brief' }, ...HI], maxTokens: 50 },
        },
      ],
    ],
    ['ai:stream', [{ stream: true, includeUsage: true, reasoningDropped: 0, body: { messages: HI, maxTokens: 4096 } }]],
    [
      'ai:tools-loop',
      [
        {
          stream: false,
          includeUsage: false,
          reasoningDropped: 0,
          body: { messages: [PARIS], maxTokens: 4096, tools: [WEATHER] },
        },
        {
          stream: false,
          includeUsage: false,
          reasoningDropped: 0,
          body: { messages: [PARIS, CALLED, RESULT], maxTokens: 4096, tools: [WEATHER] },
        },
      ],
    ],
    [
      'langchain:plain',
      [{ stream: false, includeUsage: false, reasoningDropped: 0, body: { messages: HI, maxTokens: 4096 } }],
    ],
    [
      'langchain:stream',
      [{ stream: true, includeUsage: true, reasoningDropped: 0, body: { messages: HI, maxTokens: 4096 } }],
    ],
    [
      'langchain:tools',
      [
        {
          stream: false,
          includeUsage: false,
          reasoningDropped: 0,
          body: { messages: [PARIS], maxTokens: 4096, tools: [WEATHER] },
        },
      ],
    ],
    [
      'langchain:tool-result',
      [
        {
          stream: false,
          includeUsage: false,
          reasoningDropped: 0,
          body: { messages: [PARIS, CALLED, RESULT], maxTokens: 4096, tools: [WEATHER] },
        },
      ],
    ],
  ])('%s', (client, expected) => {
    expect(posted(client).map((b) => parseOpenAiChat(b, BOUNDS))).toEqual(expected);
  });

  it("LangChain's named message is refused, naming name", () => {
    expect(posted('langchain:named').map((b) => refusal(() => parseOpenAiChat(b, BOUNDS)))).toEqual([
      unsupported('messages[0]: unsupported parameter(s): name; this route takes role, content'),
    ]);
  });

  it("Strands' agent loop: text parts, a tool call with no content, its result", () => {
    const tool = {
      type: 'function',
      function: {
        name: 'get_weather',
        description: 'Weather for a city.',
        parameters: {
          properties: { city: { description: 'Parameter city', type: 'string' } },
          required: ['city'],
          type: 'object',
        },
      },
    };
    const system = { role: 'system', content: 'be brief' };
    expect(strands.map((s) => parseOpenAiChat(s.body, BOUNDS))).toEqual([
      {
        stream: true,
        includeUsage: true,
        reasoningDropped: 0,
        body: { messages: [system, PARIS], maxTokens: 4096, tools: [tool] },
      },
      {
        stream: true,
        includeUsage: true,
        reasoningDropped: 0,
        body: {
          messages: [system, PARIS, CALLED, { role: 'tool', toolCallId: 'c1', content: '{"temp": 20}' }],
          maxTokens: 4096,
          tools: [tool],
        },
      },
    ]);
  });
});

describe('the answers: completion, usage, finish reason, errors, models (R11, R12, R14, R15)', () => {
  const IDENTITY = { id: completionId('00f067aa0ba902b7'), created: 1_790_000_000, model: MODEL };
  const CALL = { id: 'c1', name: 'get_weather', arguments: { city: 'Paris' } };

  it("the id is chatcmpl- and the asha.chat span's id", () => {
    expect(completionId('00f067aa0ba902b7')).toBe('chatcmpl-00f067aa0ba902b7');
  });

  it("finish_reason: a local model's own; a provider's tool_calls when it called, else stop (R12)", () => {
    expect(finishReasonOf('length', [])).toBe('length');
    expect(finishReasonOf('stop', [CALL])).toBe('stop');
    expect(finishReasonOf(null, [CALL])).toBe('tool_calls');
    expect(finishReasonOf(null, [])).toBe('stop');
  });

  it('usage when both counts are known, the cached count beside them when known', () => {
    expect(usageOf({ promptTokens: 42, completionTokens: 7, cachedTokens: 40 })).toEqual({
      prompt_tokens: 42,
      completion_tokens: 7,
      total_tokens: 49,
      prompt_tokens_details: { cached_tokens: 40 },
    });
    expect(usageOf({ promptTokens: 0, completionTokens: 0, cachedTokens: null })).toEqual({
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
    });
    expect(usageOf({ promptTokens: null, completionTokens: 7, cachedTokens: null })).toBeUndefined();
    expect(usageOf({ promptTokens: 42, completionTokens: null, cachedTokens: 40 })).toBeUndefined();
  });

  it('a completion with text, with only tool calls (content null), and with both; usage absent when unknown', () => {
    const usage = { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 };
    const choice = (message: unknown, finish: string) => [{ index: 0, message, finish_reason: finish, logprobs: null }];
    const base = { id: 'chatcmpl-00f067aa0ba902b7', object: 'chat.completion', created: 1_790_000_000, model: MODEL };
    const openAiCall = { id: 'c1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' } };
    expect(completionBody(IDENTITY, { ok: true, text: 'Hello', toolCalls: [] }, 'stop', usage)).toEqual({
      ...base,
      choices: choice({ role: 'assistant', content: 'Hello' }, 'stop'),
      usage,
    });
    expect(completionBody(IDENTITY, { ok: true, text: '', toolCalls: [CALL] }, 'tool_calls', undefined)).toEqual({
      ...base,
      choices: choice({ role: 'assistant', content: null, tool_calls: [openAiCall] }, 'tool_calls'),
    });
    expect(
      completionBody(IDENTITY, { ok: true, text: 'Let me look.', toolCalls: [CALL] }, 'tool_calls', usage),
    ).toEqual({
      ...base,
      choices: choice({ role: 'assistant', content: 'Let me look.', tool_calls: [openAiCall] }, 'tool_calls'),
      usage,
    });
    expect(completionBody(IDENTITY, { ok: true, text: '', toolCalls: [] }, 'length', usage)).toEqual({
      ...base,
      choices: choice({ role: 'assistant', content: '' }, 'length'),
      usage,
    });
  });

  it('an error body: message, the type by status, param null, the code', () => {
    const typeOf = (status: number) => (errorBody(status, 'x', 'm') as { error: { type: string } }).error.type;
    expect(errorBody(400, 'invalid_request', 'bad')).toEqual({
      error: { message: 'bad', type: 'invalid_request_error', param: null, code: 'invalid_request' },
    });
    expect([400, 401, 403, 404, 409, 422, 429, 500, 502, 503, 504].map((s) => [s, typeOf(s)])).toEqual([
      [400, 'invalid_request_error'],
      [401, 'authentication_error'],
      [403, 'permission_error'],
      [404, 'invalid_request_error'],
      [409, 'invalid_request_error'],
      [422, 'invalid_request_error'],
      [429, 'rate_limit_error'],
      [500, 'server_error'],
      [502, 'server_error'],
      [503, 'server_error'],
      [504, 'server_error'],
    ]);
  });

  it('every model failure reason has its status (R14)', () => {
    const byName = (a: string, b: string) => a.localeCompare(b);
    expect(Object.keys(FAILURE_STATUS).sort(byName)).toEqual([...MODEL_FAILURE_REASONS].sort(byName));
    expect(FAILURE_STATUS).toEqual({
      timeout: 504,
      unavailable: 503,
      upstream_error: 502,
      bad_response: 502,
      truncated: 422,
      budget_exceeded: 429,
      budget_meter_unavailable: 503,
      images_unsupported: 400,
      audio_unsupported: 400,
      invalid_arguments: 400,
      insufficient_resources: 503,
    });
  });

  it("the model list holds the agent's model alone (R15)", () => {
    expect(modelsBody(MODEL)).toEqual({
      object: 'list',
      data: [{ id: MODEL, object: 'model', created: 0, owned_by: 'asha' }],
    });
  });

  it('an SSE event is data: and the JSON, or the terminator, then a blank line', () => {
    expect(sseData({ a: 1 })).toBe('data: {"a":1}\n\n');
    expect(sseData('[DONE]')).toBe('data: [DONE]\n\n');
  });
});

describe('CompletionStream: the streamed answer, byte for byte (R13, R14, R19)', () => {
  /** A sink that records every call in order, open until the test closes it. */
  function recording() {
    const calls: string[] = [];
    let open = true;
    const sink: CompletionSink = {
      head: () => calls.push('head'),
      write: (text) => calls.push(text),
      end: () => calls.push('end'),
      open: () => open,
    };
    return {
      calls,
      sink,
      close: () => {
        open = false;
      },
    };
  }
  const SPAN = '00f067aa0ba902b7';
  const chunk = (delta: unknown, finish: string | null = null) =>
    sseData({
      id: `chatcmpl-${SPAN}`,
      object: 'chat.completion.chunk',
      created: 1_790_000_000,
      model: MODEL,
      choices: [{ index: 0, delta, finish_reason: finish, logprobs: null }],
    });
  const CALL = { id: 'c1', name: 'get_weather', arguments: { city: 'Paris' } };
  const USAGE = { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 };

  it('text as it is parsed, the role on the first chunk only; then tool calls whole, the finish, the usage, [DONE]', () => {
    const r = recording();
    const stream = new CompletionStream(r.sink, MODEL, 1_790_000_000);
    expect(stream.started).toBe(false);
    stream.delta({ part: 'thinking', text: 'hm' }, SPAN);
    stream.delta({ part: 'tool_args', index: 0, name: 'get_weather', text: '{"city"' }, SPAN);
    stream.delta({ part: 'text', text: '' }, SPAN);
    // Nothing is sent before reply text: no head either, so a refusal could still answer its status.
    expect([r.calls, stream.started]).toEqual([[], false]);
    stream.delta({ part: 'text', text: 'Let me ' }, SPAN);
    stream.delta({ part: 'text', text: 'look.' }, SPAN);
    expect([stream.started, stream.matches('Let me look.'), stream.streamedLength]).toEqual([true, true, 12]);
    stream.finish(SPAN, { ok: true, text: 'Let me look.', toolCalls: [CALL] }, 'tool_calls', USAGE);
    expect(r.calls).toEqual([
      'head',
      chunk({ role: 'assistant', content: 'Let me ' }),
      chunk({ content: 'look.' }),
      chunk({
        tool_calls: [
          { index: 0, id: 'c1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' } },
        ],
      }),
      chunk({}, 'tool_calls'),
      sseData({
        id: `chatcmpl-${SPAN}`,
        object: 'chat.completion.chunk',
        created: 1_790_000_000,
        model: MODEL,
        choices: [],
        usage: USAGE,
      }),
      'data: [DONE]\n\n',
      'end',
    ]);
  });

  it('with no text, the first chunk sent carries the role: the tool calls, or else the finish; no usage unless given', () => {
    const calls = recording();
    new CompletionStream(calls.sink, MODEL, 1_790_000_000).finish(
      SPAN,
      { ok: true, text: '', toolCalls: [CALL, { ...CALL, id: 'c2' }] },
      'tool_calls',
      undefined,
    );
    const call = (id: string, index: number) => ({
      index,
      id,
      type: 'function',
      function: { name: 'get_weather', arguments: '{"city":"Paris"}' },
    });
    expect(calls.calls).toEqual([
      'head',
      chunk({ role: 'assistant', tool_calls: [call('c1', 0), call('c2', 1)] }),
      chunk({}, 'tool_calls'),
      'data: [DONE]\n\n',
      'end',
    ]);
    const none = recording();
    new CompletionStream(none.sink, MODEL, 1_790_000_000).finish(
      SPAN,
      { ok: true, text: '', toolCalls: [] },
      'stop',
      undefined,
    );
    expect(none.calls).toEqual(['head', chunk({ role: 'assistant' }, 'stop'), 'data: [DONE]\n\n', 'end']);
  });

  it('a failure after the head is one error event and the end, never [DONE] (R14)', () => {
    const r = recording();
    const stream = new CompletionStream(r.sink, MODEL, 1_790_000_000);
    stream.delta({ part: 'text', text: 'par' }, SPAN);
    stream.fail('timeout', 'no chunk within the idle bound', 504);
    expect(r.calls).toEqual([
      'head',
      chunk({ role: 'assistant', content: 'par' }),
      sseData(errorBody(504, 'timeout', 'no chunk within the idle bound')),
      'end',
    ]);
  });

  it('nothing is written once the agent cannot read, but the text is still counted (R13, R19)', () => {
    const r = recording();
    const stream = new CompletionStream(r.sink, MODEL, 1_790_000_000);
    stream.delta({ part: 'text', text: 'a' }, SPAN);
    r.close();
    stream.delta({ part: 'text', text: 'b' }, SPAN);
    expect([stream.matches('ab'), stream.matches('a'), stream.streamedLength]).toEqual([true, false, 2]);
    stream.finish(SPAN, { ok: true, text: 'ab', toolCalls: [] }, 'stop', USAGE);
    stream.fail('timeout', 'x', 504);
    expect(r.calls).toEqual(['head', chunk({ role: 'assistant', content: 'a' })]);
  });

  it('keep-alive (R20): the head at begin; a comment for each progress signal and piece of thinking; the role on the first chunk still', () => {
    const r = recording();
    const stream = new CompletionStream(r.sink, MODEL, 1_790_000_000);
    stream.begin();
    // The head has gone before any output: a failure now is an error event (R14).
    expect([r.calls, stream.started]).toEqual([['head'], true]);
    stream.keepAlive();
    stream.delta({ part: 'thinking', text: 'a secret thought' }, SPAN);
    stream.delta({ part: 'tool_args', index: 0, name: 'get_weather', text: '{"city"' }, SPAN);
    stream.delta({ part: 'text', text: 'Hi' }, SPAN);
    stream.delta({ part: 'thinking', text: 'more' }, SPAN);
    stream.finish(SPAN, { ok: true, text: 'Hi', toolCalls: [] }, 'stop', undefined);
    expect(r.calls).toEqual([
      'head',
      ': keep-alive\n\n',
      ': keep-alive\n\n',
      // The first tool-call fragment is a keep-alive too (R20, amended 2026-11-28), none of its text sent.
      ': keep-alive\n\n',
      chunk({ role: 'assistant', content: 'Hi' }),
      ': keep-alive\n\n',
      chunk({}, 'stop'),
      'data: [DONE]\n\n',
      'end',
    ]);
    // No byte of the thinking reaches the wire.
    expect(r.calls.join('')).not.toContain('thought');
  });

  it("keep-alive (R20, amended 2026-11-28): a tool call's argument fragments keep the stream alive at most once a second, driven by the fragments alone; once they stop, nothing is written", () => {
    const r = recording();
    let now = 0;
    const stream = new CompletionStream(r.sink, MODEL, 1_790_000_000, () => now);
    stream.begin();
    // A long tool call: a fragment every 33 ms for 60 s (DeepSeek's answer file in step 11, about 30 a second).
    const writes: number[] = [];
    for (now = 0; now < 60_000; now += 33) {
      const before = r.calls.length;
      stream.delta({ part: 'tool_args', index: 0, name: 'bash', text: 'x' }, SPAN);
      if (r.calls.length > before) writes.push(now);
    }
    // One comment a second, never more, the longest gap between them just over a second: the client's idle bound
    // (opencode's 38,000 ms chunkTimeout) never passes.
    const gaps = writes.slice(1).map((t, i) => t - (writes[i] ?? 0));
    expect([writes.length, writes[0], Math.min(...gaps) >= 1000, Math.max(...gaps)]).toEqual([59, 0, true, 1023]);
    expect(r.calls.slice(1).every((c) => c === ': keep-alive\n\n')).toBe(true);
    // The fragments stop (a stalled model): no timer of the route's own writes anything, so the idle bound fires.
    const written = r.calls.length;
    now += 120_000;
    expect(r.calls).toHaveLength(written);
    // An empty fragment is no work: nothing.
    stream.delta({ part: 'tool_args', index: 0, name: 'bash', text: '' }, SPAN);
    expect(r.calls).toHaveLength(written);
    expect(r.calls.join('')).not.toContain('bash');
  });

  it('keep-alive (R20, R14): a failure after begin and before any text is one error event, never [DONE]', () => {
    const r = recording();
    const stream = new CompletionStream(r.sink, MODEL, 1_790_000_000);
    stream.begin();
    stream.keepAlive();
    stream.fail('timeout', 'no chunk within the queue bound of 102000 ms', 504);
    expect(r.calls).toEqual([
      'head',
      ': keep-alive\n\n',
      sseData(errorBody(504, 'timeout', 'no chunk within the queue bound of 102000 ms')),
      'end',
    ]);
  });

  it('keep-alive (R20): nothing before the head, nothing once the agent cannot read, begin twice one head', () => {
    const r = recording();
    const stream = new CompletionStream(r.sink, MODEL, 1_790_000_000);
    stream.keepAlive();
    expect(r.calls).toEqual([]);
    stream.begin();
    stream.begin();
    r.close();
    stream.keepAlive();
    stream.begin();
    expect(r.calls).toEqual(['head']);
  });

  it("a text that differs from the answer's does not match (R19)", () => {
    const stream = new CompletionStream(recording().sink, MODEL, 1_790_000_000);
    stream.delta({ part: 'text', text: 'Hel' }, SPAN);
    expect([stream.matches('Hello'), stream.matches('Hel'), stream.matches('')]).toEqual([false, true, false]);
  });
});
