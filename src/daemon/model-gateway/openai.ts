// The OpenAI Chat Completions–compatible route's translation (docs/plans/archive/openai-compatible-endpoint.md): a strict,
// closed subset of an OpenAI request turned into the asha chat body `POST /agent/v1/model/chat` takes — which the
// supervisor then validates and dispatches exactly as that route's (R2), so neither route holds a policy the other
// lacks — and the asha answer shaped back into OpenAI's `chat.completion`, `chat.completion.chunk` and error bodies.
// Pure: no I/O, no clock; the route supplies the call's id and time.

import type { ChatResponse, ModelFailureReason, ToolCall } from '../../shared/protocol.js';
import type { ChatStats, ModelDelta } from './index.js';

/** A request the route refuses before the supervisor sees it: its HTTP status, OpenAI error code and message (R4–R10). */
export class OpenAiRequestInvalid extends Error {
  constructor(
    readonly status: 400 | 404,
    readonly code: 'invalid_request' | 'unsupported_parameter' | 'model_not_found' | 'unsupported_image_url',
    message: string,
  ) {
    super(message);
    this.name = 'OpenAiRequestInvalid';
  }
}

/**
 * What the calling agent's recipe fixes: its chat model's id, its bound on generated tokens (R5, R6), and whether the
 * model runs with its thinking on (R7): true unless a local entry's merged chat settings turn it off, since a hosted
 * model's template is not asha's to read.
 */
export interface ChatBounds {
  readonly model: string;
  readonly maxTokens: number;
  readonly thinking: boolean;
  /**
   * A remote caller's (the web plan cloud-connect-inference, harness debt D332): a `max_tokens` over the bound is served
   * at the bound, as OpenAI's upper bound allows, logged and said in the answer's usage when it carries usage; an
   * agent's bound refuses one instead (R2).
   */
  readonly lowersMaxTokens?: true;
}

/** A translated request: the asha chat body, unvalidated (parseChatRequest validates it, R2), and how to answer. */
export interface OpenAiChat {
  readonly body: Readonly<Record<string, unknown>>;
  readonly stream: boolean;
  readonly includeUsage: boolean;
  /** How many assistant turns' `reasoning_content` were taken and dropped (R7), for the call's log line. */
  readonly reasoningDropped: number;
  /** The `max_tokens` asked, when a remote caller's bounds served it lower, at the bound (D332). */
  readonly maxTokensAsked?: number;
}

/** The request keys this route takes (R4); any other is unsupported_parameter. */
const REQUEST_KEYS = [
  'model',
  'messages',
  'max_tokens',
  'max_completion_tokens',
  'tools',
  'tool_choice',
  'stream',
  'stream_options',
  'n',
] as const;

/** The parameters of a tool that gives none: an object with no properties, as OpenAI reads an absent schema (R9). */
const NO_PARAMETERS = { type: 'object', properties: {} };

const invalid = (message: string): OpenAiRequestInvalid => new OpenAiRequestInvalid(400, 'invalid_request', message);

type Json = { readonly [key: string]: unknown };

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Refuses any key of `o` outside `allowed`, naming each, as unsupported_parameter (R4, R7, R9); `why` follows the names. */
function onlyKeys(o: Json, allowed: readonly string[], where: string, why = ''): void {
  const extra = Object.keys(o).filter((k) => !allowed.includes(k));
  if (extra.length > 0)
    throw new OpenAiRequestInvalid(
      400,
      'unsupported_parameter',
      `${where}unsupported parameter(s): ${extra.join(', ')}${why}; this route takes ${allowed.join(', ')}`,
    );
}

/**
 * An OpenAI chat completion request, checked against the subset, as the asha chat body (R4–R10). Refuses with an
 * OpenAiRequestInvalid; everything `parseChatRequest` checks — the token bound, the tools' count, names and
 * uniqueness, the messages' strings, `requireToolCall`'s rules, the images' paths — is left to it, unchanged.
 */
export function parseOpenAiChat(raw: unknown, bounds: ChatBounds): OpenAiChat {
  if (!isObject(raw)) throw invalid('the body must be a JSON object');
  onlyKeys(raw, REQUEST_KEYS, '');
  if (raw['model'] !== bounds.model)
    throw new OpenAiRequestInvalid(
      404,
      'model_not_found',
      `model must be ${JSON.stringify(bounds.model)}, this agent's recipe's model (GET /agent/v1/models); got ${JSON.stringify(raw['model'] ?? null)}`,
    );
  if (raw['n'] !== undefined && raw['n'] !== 1) throw invalid('n must be 1: asha answers with one choice');
  const stream = raw['stream'] ?? false;
  if (typeof stream !== 'boolean') throw invalid('stream must be true or false');
  const includeUsage = streamOptions(raw['stream_options'], stream);
  const messages = raw['messages'];
  if (!Array.isArray(messages)) throw invalid('messages must be a non-empty array');
  const { turns, images, reasoningDropped } = translateMessages(messages, bounds.thinking);
  const asked = maxTokensOf(raw, bounds);
  const lowered =
    bounds.lowersMaxTokens === true && typeof asked === 'number' && Number.isInteger(asked) && asked > bounds.maxTokens;
  return {
    ...(lowered ? { maxTokensAsked: asked } : {}),
    body: {
      messages: turns,
      maxTokens: lowered ? bounds.maxTokens : asked,
      ...(raw['tools'] === undefined ? {} : { tools: translateTools(raw['tools']) }),
      ...toolChoice(raw['tool_choice']),
      ...(images.length === 0 ? {} : { images }),
    },
    stream,
    includeUsage,
    reasoningDropped,
  };
}

/** `stream_options`: absent, or exactly `{include_usage?: boolean}` beside `stream: true` (R4). */
function streamOptions(raw: unknown, stream: boolean): boolean {
  if (raw === undefined) return false;
  if (!stream) throw invalid('stream_options is only for stream: true');
  if (!isObject(raw)) throw invalid('stream_options must be an object');
  onlyKeys(raw, ['include_usage'], 'stream_options: ');
  const include = raw['include_usage'] ?? false;
  if (typeof include !== 'boolean') throw invalid('stream_options.include_usage must be true or false');
  return include;
}

/** `max_tokens` or `max_completion_tokens`, at most one, as given; absent, the recipe's bound (R6). */
function maxTokensOf(raw: Json, bounds: ChatBounds): unknown {
  const legacy = raw['max_tokens'];
  const current = raw['max_completion_tokens'];
  if (legacy !== undefined && current !== undefined)
    throw invalid('give one of max_tokens and max_completion_tokens, not both');
  return current ?? legacy ?? bounds.maxTokens;
}

/** `tool_choice`: absent or "auto" asks nothing; "required" is requireToolCall (R10). */
function toolChoice(raw: unknown): { readonly requireToolCall?: true } {
  if (raw === undefined || raw === 'auto') return {};
  if (raw === 'required') return { requireToolCall: true };
  throw invalid(`tool_choice must be "auto" or "required"; got ${JSON.stringify(raw)}`);
}

/** Each tool, OpenAI's absent description and parameters filled in; any other shape left to parseTools (R9). */
function translateTools(raw: unknown): unknown {
  if (!Array.isArray(raw)) return raw;
  return raw.map((tool: unknown, i) => {
    if (!isObject(tool)) return tool;
    onlyKeys(tool, ['type', 'function'], `tools[${String(i)}]: `);
    const fn = tool['function'];
    if (!isObject(fn)) return tool;
    onlyKeys(fn, ['name', 'description', 'parameters'], `tools[${String(i)}].function: `);
    return {
      type: tool['type'],
      function: {
        name: fn['name'],
        description: fn['description'] ?? '',
        parameters: fn['parameters'] ?? NO_PARAMETERS,
      },
    };
  });
}

/** The messages as asha turns, and the `/channel/…` paths of the last user message's image parts (R7, R8). */
function translateMessages(
  raw: readonly unknown[],
  thinking: boolean,
): { readonly turns: unknown[]; readonly images: unknown[]; readonly reasoningDropped: number } {
  const lastUser = raw.map((m) => isObject(m) && m['role'] === 'user').lastIndexOf(true);
  const images: unknown[] = [];
  let reasoningDropped = 0;
  const turns = raw.map((message: unknown, i) => {
    const where = `messages[${String(i)}]: `;
    if (!isObject(message)) throw invalid(`${where}a message must be an object`);
    switch (message['role']) {
      case 'system':
      case 'developer':
        onlyKeys(message, ['role', 'content'], where);
        return { role: 'system', content: textOf(message['content'], where, undefined) };
      case 'user':
        onlyKeys(message, ['role', 'content'], where);
        return { role: 'user', content: textOf(message['content'], where, i === lastUser ? images : null) };
      case 'assistant':
        if (message['reasoning_content'] !== undefined && !thinking) reasoningDropped++;
        return assistantTurn(message, where, thinking);
      case 'tool':
        onlyKeys(message, ['role', 'tool_call_id', 'content'], where);
        return {
          role: 'tool',
          toolCallId: message['tool_call_id'],
          content: textOf(message['content'], where, undefined),
        };
      default:
        throw invalid(`${where}role must be system, developer, user, assistant or tool`);
    }
  });
  return { turns, images, reasoningDropped };
}

const ASSISTANT_KEYS = ['role', 'content', 'tool_calls'];

/**
 * An assistant message: its text (empty for null or absent) and its function tool calls, arguments parsed (R7). A
 * `reasoning_content` text is taken and dropped while the model's thinking is off, when its chat template renders no
 * earlier turn's thinking, so the model sees the same prompt; while it is on, it is refused until the Coding Team
 * backlog's B1 and B2 carry it.
 */
function assistantTurn(message: Json, where: string, thinking: boolean): unknown {
  if (thinking)
    onlyKeys(
      message,
      ASSISTANT_KEYS,
      where,
      'reasoning_content' in message
        ? " (reasoning_content is not carried while the model's thinking is on: the Coding Team backlog's B1 and B2)"
        : '',
    );
  else {
    onlyKeys(message, [...ASSISTANT_KEYS, 'reasoning_content'], where);
    const reasoning = message['reasoning_content'];
    if (reasoning !== undefined && typeof reasoning !== 'string')
      throw invalid(`${where}reasoning_content must be a string`);
  }
  const content = message['content'] ?? '';
  const turn = { role: 'assistant', content: textOf(content, where, undefined) };
  const calls = message['tool_calls'];
  if (calls === undefined) return turn;
  if (!Array.isArray(calls)) throw invalid(`${where}tool_calls must be an array`);
  return {
    ...turn,
    toolCalls: calls.map((call: unknown, j) => {
      const at = `${where}tool_calls[${String(j)}]: `;
      if (!isObject(call)) throw invalid(`${at}a tool call must be an object`);
      onlyKeys(call, ['id', 'type', 'function'], at);
      if (call['type'] !== 'function') throw invalid(`${at}type must be "function"`);
      const fn = call['function'];
      if (!isObject(fn)) throw invalid(`${at}function must be {name, arguments}`);
      onlyKeys(fn, ['name', 'arguments'], at);
      return { id: call['id'], name: fn['name'], arguments: argumentsOf(fn['arguments'], at) };
    }),
  };
}

/** A tool call's `arguments`: the text of a JSON object, parsed (R7). */
function argumentsOf(raw: unknown, at: string): unknown {
  if (typeof raw !== 'string') throw invalid(`${at}function.arguments must be the text of a JSON object`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw invalid(`${at}function.arguments is not JSON: ${raw.slice(0, 200)}`);
  }
  if (!isObject(parsed)) throw invalid(`${at}function.arguments must be the text of a JSON object`);
  return parsed;
}

/**
 * A message's content as one string: a string as it is, a list of text parts joined with `\n` (R7). `images` is the
 * last user message's list, to which its image parts' paths are added (R8); null for another user message, where an
 * image part is refused; undefined for any other role, where only text parts are taken. A value that is neither a
 * string nor a list is passed on, for parseChatRequest to refuse.
 */
function textOf(raw: unknown, where: string, images: unknown[] | null | undefined): unknown {
  if (!Array.isArray(raw)) return raw;
  const texts: string[] = [];
  for (const [k, part] of raw.entries()) {
    const text = partOf(part, `${where}content[${String(k)}]: `, images);
    if (text !== undefined) texts.push(text);
  }
  return texts.join('\n');
}

/** One content part (R7, R8): a text part's text; an image part's url added to `images` (undefined returned). */
function partOf(part: unknown, at: string, images: unknown[] | null | undefined): string | undefined {
  if (!isObject(part)) throw invalid(`${at}a content part must be an object`);
  if (part['type'] === 'text') {
    onlyKeys(part, ['type', 'text'], at);
    if (typeof part['text'] !== 'string') throw invalid(`${at}text must be a string`);
    return part['text'];
  }
  if (part['type'] === 'image_url' && images !== undefined) {
    if (images === null) throw invalid(`${at}an image_url part is taken only in the last user message`);
    images.push(imagePath(part, at));
    return undefined;
  }
  throw invalid(
    `${at}type must be "text"${images === undefined ? '' : ' or "image_url"'}; got ${JSON.stringify(part['type'] ?? null)}`,
  );
}

/** A url with a scheme — a `data:` URI, an `http(s)` URL, anything `<scheme>:` — which this route never takes (R8). */
const URL_SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

/**
 * An image part's url, for `images` (R8): one with a scheme is refused, since the daemon fetches nothing and reads an
 * image only from the channel's space; any other value is passed on for parseChatRequest's `/channel/…` rules (channelPaths).
 */
function imagePath(part: Json, at: string): unknown {
  onlyKeys(part, ['type', 'image_url'], at);
  const image = part['image_url'];
  if (!isObject(image)) throw invalid(`${at}image_url must be {url}`);
  onlyKeys(image, ['url', 'detail'], `${at}image_url: `);
  if (image['detail'] !== undefined && image['detail'] !== 'auto')
    throw invalid(`${at}image_url.detail must be "auto" when given`);
  const url = image['url'];
  if (typeof url === 'string' && URL_SCHEME.test(url))
    throw new OpenAiRequestInvalid(
      400,
      'unsupported_image_url',
      `${at}image_url.url must be a /channel/… path in this channel's file space; a data: URI or a URL is not taken, and the daemon fetches nothing`,
    );
  return url;
}

// ------------------------------------------------------------------ answers

/** What every body of one call shares: `chatcmpl-<the asha.chat span id>`, its time and the model (R11). */
export interface CompletionIdentity {
  readonly id: string;
  readonly created: number;
  readonly model: string;
}

/** The call's OpenAI id: `chatcmpl-` and its asha.chat span id, the id the daemon's traces and logs know it by. */
export function completionId(span: string): string {
  return `chatcmpl-${span}`;
}

/**
 * The OpenAI `finish_reason` (R12): a local model's llama-server's own; for a provider's model (null), whose contract
 * carries none, `tool_calls` when calls were made, else `stop`.
 */
export function finishReasonOf(finishReason: string | null, toolCalls: readonly ToolCall[]): string {
  if (finishReason !== null) return finishReason;
  return toolCalls.length > 0 ? 'tool_calls' : 'stop';
}

/** OpenAI's usage, when both counts are known (R11): the cached count beside them when the server gave it. */
export function usageOf(
  stats: Pick<ChatStats, 'promptTokens' | 'completionTokens' | 'cachedTokens'>,
): Json | undefined {
  if (stats.promptTokens === null || stats.completionTokens === null) return undefined;
  return {
    prompt_tokens: stats.promptTokens,
    completion_tokens: stats.completionTokens,
    total_tokens: stats.promptTokens + stats.completionTokens,
    ...(stats.cachedTokens === null ? {} : { prompt_tokens_details: { cached_tokens: stats.cachedTokens } }),
  };
}

/** The tool calls in OpenAI's shape: `{id, type, function: {name, arguments: <JSON text>}}` (R11). */
const openAiToolCalls = (calls: readonly ToolCall[]): Json[] =>
  calls.map((c) => ({
    id: c.id,
    type: 'function',
    function: { name: c.name, arguments: JSON.stringify(c.arguments) },
  }));

/** The tool calls as a stream's delta carries them: each with its `index`, whole (R13). */
const streamedToolCalls = (calls: readonly ToolCall[]): Json[] =>
  openAiToolCalls(calls).map((call, index) => ({ index, ...call }));

/** A successful call as `chat.completion` (R11). */
export function completionBody(
  identity: CompletionIdentity,
  response: Extract<ChatResponse, { ok: true }>,
  finishReason: string,
  usage: Json | undefined,
): Json {
  const calls = response.toolCalls;
  return {
    id: identity.id,
    object: 'chat.completion',
    created: identity.created,
    model: identity.model,
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: response.text === '' && calls.length > 0 ? null : response.text,
          ...(calls.length === 0 ? {} : { tool_calls: openAiToolCalls(calls) }),
        },
        finish_reason: finishReason,
        logprobs: null,
      },
    ],
    ...(usage === undefined ? {} : { usage }),
  };
}

/** One `chat.completion.chunk` (R13). */
function chunk(identity: CompletionIdentity, delta: Json, finishReason: string | null): Json {
  return {
    id: identity.id,
    object: 'chat.completion.chunk',
    created: identity.created,
    model: identity.model,
    choices: [{ index: 0, delta, finish_reason: finishReason, logprobs: null }],
  };
}

/** An SSE event of `data: <json>`, or the terminator. */
export function sseData(data: Json | '[DONE]'): string {
  return `data: ${data === '[DONE]' ? data : JSON.stringify(data)}\n\n`;
}

// ------------------------------------------------------------------ errors

/** OpenAI's error `type` for an HTTP status (R14). */
function errorType(status: number): string {
  if (status === 401) return 'authentication_error';
  if (status === 403) return 'permission_error';
  if (status === 429) return 'rate_limit_error';
  return status >= 500 ? 'server_error' : 'invalid_request_error';
}

/** OpenAI's error body (R14): `code` is asha's reason, `type` the status's. */
export function errorBody(status: number, code: string, message: string): Json {
  return { error: { message, type: errorType(status), param: null, code } };
}

/** The HTTP status of each model failure (R14). */
export const FAILURE_STATUS: Readonly<Record<ModelFailureReason, number>> = {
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
};

/** `GET /agent/v1/models` (R15): the calling agent's chat model, alone. */
export function modelsBody(model: string): Json {
  return { object: 'list', data: [{ id: model, object: 'model', created: 0, owned_by: 'asha' }] };
}

// ------------------------------------------------------------------ the stream

/** Where a stream writes: the route's response. */
export interface CompletionSink {
  /** Writes the stream's head: 200, `text/event-stream`. */
  head(): void;
  write(text: string): void;
  end(): void;
  /** Whether the agent can still read: its connection open, the response not ended. */
  open(): boolean;
}

/** An SSE comment: no chunk, so no client parses it, and every byte of it says only that the call is alive (R20). */
const KEEP_ALIVE = ': keep-alive\n\n';
/** At most one keep-alive in this many ms for a tool call's argument fragments (R20, amended 2026-11-28). */
const TOOL_ARGS_KEEP_ALIVE_MS = 1_000;

/**
 * One streamed answer (R13): reply text as the gateway parses it, then — once the call has succeeded — the tool
 * calls whole, the finish, the usage when asked for, and `[DONE]`; or one error event. The route writes the head at
 * `begin`, once its checks have passed and before the model call begins, and a keep-alive comment for each
 * prompt-reading progress signal and piece of thinking from then on, and one a second at most while a tool call's
 * argument fragments arrive (R20); so a model failure of a streamed call is
 * an error event, and only a refusal before `begin` keeps its status (R14).
 */
export class CompletionStream {
  private headed = false;
  /** Whether a chunk has gone: the first carries the role (R13), whether or not the head went before it. */
  private chunked = false;
  private text = '';
  /** When the last keep-alive for a tool call's argument fragments went, on `now`'s clock; none yet. */
  private toolArgsAliveAt: number | undefined;

  constructor(
    private readonly sink: CompletionSink,
    private readonly model: string,
    private readonly created: number,
    /** The clock that spaces the tool-call keep-alives; a test passes its own. */
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Whether the text streamed is the answer's, every piece the gateway parsed counted whether or not it was sent
   * (R19): a provider's module can stream deltas that differ from its result.
   */
  matches(text: string): boolean {
    return this.text === text;
  }

  /** How many characters of text the stream was given, for the mismatch's record (R19). */
  get streamedLength(): number {
    return this.text.length;
  }

  /** Whether the head has gone: a failure after it is an error event, before it a status. */
  get started(): boolean {
    return this.headed;
  }

  /** The call's checks have passed and its model call begins: the head goes now, once (R20). */
  begin(): void {
    if (this.headed || !this.sink.open()) return;
    this.sink.head();
    this.headed = true;
  }

  /** The model is at work — reading the prompt, or thinking — so a comment says the call is alive, once headed (R20). */
  keepAlive(): void {
    if (this.headed && this.sink.open()) this.sink.write(KEEP_ALIVE);
  }

  /**
   * A delta of call `span`: reply text goes out at once; a piece of thinking is a keep-alive, none of its text sent
   * (R13, R20); a tool-call fragment is a keep-alive at most once a second, none of its text sent, driven by the
   * fragments alone, so a model that stalls mid-call still goes silent to the client's idle bound (R20, amended
   * 2026-11-28: DeepSeek's long answer-file calls were silent past opencode's chunkTimeout).
   */
  delta(delta: ModelDelta, span: string): void {
    if (delta.part === 'thinking') {
      if (delta.text !== '') this.keepAlive();
      return;
    }
    if (delta.part === 'tool_args') {
      const at = this.now();
      if (delta.text === '' || !this.headed) return;
      if (this.toolArgsAliveAt !== undefined && at - this.toolArgsAliveAt < TOOL_ARGS_KEEP_ALIVE_MS) return;
      this.toolArgsAliveAt = at;
      this.keepAlive();
      return;
    }
    if (delta.text === '') return;
    // Kept whether or not it is sent, so the check at the end compares the whole text the gateway parsed.
    this.text += delta.text;
    if (this.sink.open()) this.send(span, { content: delta.text });
  }

  /** The call succeeded, its text matched (R19): its tool calls, its finish, its usage when asked, then `[DONE]`. */
  finish(
    span: string,
    response: Extract<ChatResponse, { ok: true }>,
    finishReason: string,
    usage: Json | undefined,
  ): void {
    if (!this.sink.open()) return;
    if (response.toolCalls.length > 0) this.send(span, { tool_calls: streamedToolCalls(response.toolCalls) });
    this.send(span, {}, finishReason);
    if (usage !== undefined) {
      const identity = this.identity(span);
      this.sink.write(
        sseData({
          id: identity.id,
          object: 'chat.completion.chunk',
          created: identity.created,
          model: identity.model,
          choices: [],
          usage,
        }),
      );
    }
    this.sink.write(sseData('[DONE]'));
    this.sink.end();
  }

  /** The call failed after the head went: one error event, and the stream ends without `[DONE]` (R14). */
  fail(code: string, message: string, status: number): void {
    if (!this.sink.open()) return;
    this.sink.write(sseData(errorBody(status, code, message)));
    this.sink.end();
  }

  private identity(span: string): CompletionIdentity {
    return { id: completionId(span), created: this.created, model: this.model };
  }

  /** One chunk; the head first when `begin` has not written it; the first chunk carries the role. */
  private send(span: string, delta: Json, finishReason: string | null = null): void {
    if (!this.headed) {
      this.sink.head();
      this.headed = true;
    }
    const first = !this.chunked;
    this.chunked = true;
    this.sink.write(sseData(chunk(this.identity(span), first ? { role: 'assistant', ...delta } : delta, finishReason)));
  }
}
