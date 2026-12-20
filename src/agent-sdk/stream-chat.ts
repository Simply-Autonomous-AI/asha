// A streaming model call (docs/plans/chat.md, step 11; design 5.11; R13): the model's text as it is written, and a call
// that can be stopped. It is the daemon's existing OpenAI-compatible route, `POST /agent/v1/chat/completions`, with
// `stream: true`; hanging up the request already stops the model there, so stopping is closing the request. No route is
// new, and nothing here knows an application.
//
// What the route writes, as `CompletionStream` (src/daemon/model-gateway/openai.ts) does: the head, `: keep-alive`
// comments while the model reads its prompt or thinks, one `data:` event for each piece of the reply's text, then — once
// the call has succeeded — the tool calls whole, the finish, and `data: [DONE]` (and a usage chunk, only to a request that
// asks for one with `stream_options`, which this one does not); or, after the head, one `data:` error event and no
// `[DONE]`. A failure before the head is a status and the same error body. The call is whole only when the finish and
// `[DONE]` have both come: a stream that ends any other way was cut, and is a failure, never a short success.
//
// The answer is a plain chat call's (`ChatResponse`): the text and tool calls, or a failure in the form of a plain call's
// (`timeout`, `unavailable`, …); a refusal (400, 401, 403, 404) throws as a plain call's does. An abort answers the text so far, with
// `stopped: true`. The usage is not asked for: `ChatResponse` has no place for token counts. A whole answer carries the
// stream's own finish reason (R200: `length` says the reply was cut at `maxTokens`, which no count here could tell).

import { withTimeout } from '../shared/abort.js';
import {
  MODEL_FAILURE_REASONS,
  TRACEPARENT_HEADER,
  type ChatRequest,
  type ChatResponse,
  type ModelFailureReason,
  type ToolCall,
} from '../shared/protocol.js';

/**
 * What `streamChat` answers: a plain call's answer, and `stopped` when the caller's abort ended it before its end. `call` is
 * the call's id, the `asha.chat` span id the daemon's `model_start`, `model_delta` and `model_done` name it by (R191), read
 * from the stream's chunks; undefined when no chunk named it, as before the head or from an older daemon. `finishReason` is
 * the `finish_reason` of the stream's finish chunk, as the model server gave it (`stop`, `length`, `tool_calls`, R200), on a
 * whole answer alone: a stop and a failure never finished.
 */
export type StreamedChat = ChatResponse & {
  readonly stopped?: true;
  readonly call?: string;
  readonly finishReason?: string;
};

/** A model call's failure, in the form a plain call's answer takes. */
export type ChatFailure = Extract<ChatResponse, { readonly ok: false }>;

/** What a streaming call needs of the client that makes it, so that this file holds no client. */
export interface StreamChatEnvironment {
  readonly fetch: typeof fetch;
  /** The completions route, whole. */
  readonly url: URL;
  /** `Bearer <the agent's token>`. */
  readonly authorization: string;
  /** The `chat` span's traceparent: the call is a span of the delivery in hand, as a plain chat is. */
  readonly traceparent: string;
  /** The longest the whole call may take, as a plain chat's bound is. */
  readonly timeoutMs: number;
  /**
   * The model's id, from `GET /agent/v1/models`, or a failure to reach the daemon in a plain call's form. A refusal throws,
   * as the route's own does. `signal` is the caller's: an abort ends the lookup.
   */
  readonly model: (signal: AbortSignal) => Promise<string | ChatFailure>;
  /** The error a refusal of the completions route is thrown as: `HarnessRequestError`, which this file cannot import. */
  readonly refused: (status: number, body: string) => Error;
}

const OK = 200;
const EVENT_STREAM = 'text/event-stream';
const DONE = '[DONE]';
/**
 * A chunk's `id` as the daemon writes it: `chatcmpl-` and the call's asha.chat span id, 16 lower-case hex. Matches
 * "chatcmpl-00f067aa0ba902b7"; rejects "cmpl-00f067aa0ba902b7", "chatcmpl-" and "chatcmpl-00F067AA0BA902B7".
 * https://regex101.com/?flavor=javascript&regex=%5Echatcmpl-(%5B0-9a-f%5D%7B16%7D)%24&testString=chatcmpl-00f067aa0ba902b7%0Acmpl-00f067aa0ba902b7
 */
const CHUNK_ID = /^chatcmpl-([0-9a-f]{16})$/u;

const failed = (reason: ModelFailureReason, detail: string): ChatFailure => ({ ok: false, reason, detail });

/** What a plain chat call makes of a request that could not be sent: the daemon was not reached, or its bound passed. */
export function unreached(error: unknown): ChatFailure {
  const timedOut = error instanceof DOMException && error.name === 'TimeoutError';
  return failed(timedOut ? 'timeout' : 'unavailable', error instanceof Error ? error.message : String(error));
}

function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// ------------------------------------------------------------------ the request

/** The request's parts the OpenAI route cannot say: refused before anything is sent (PRINCIPLES §9). */
function unsayable(request: ChatRequest): string | undefined {
  if (request.audio !== undefined) return 'audio: the OpenAI-compatible route has no sound; use chat';
  if (request.model !== undefined) return 'a run model: it is a measurement call, which `chat` alone takes';
  if (request.images !== undefined && request.images.length > 0 && !request.messages.some((m) => m.role === 'user'))
    return 'images without a user message to go with';
  return undefined;
}

/** The request as an OpenAI chat completion: the route's subset, which `parseOpenAiChat` reads back (R4 to R10). */
function completionRequest(request: ChatRequest, model: string): Readonly<Record<string, unknown>> {
  const images = request.images ?? [];
  const lastUser = request.messages.map((m) => m.role).lastIndexOf('user');
  const messages = request.messages.map((message, i) => {
    switch (message.role) {
      case 'system':
        return { role: 'system', content: message.content };
      case 'user':
        // The route takes images in the last user message alone (R8), as parts beside its text.
        return {
          role: 'user',
          content:
            i === lastUser && images.length > 0
              ? [
                  { type: 'text', text: message.content },
                  ...images.map((url) => ({ type: 'image_url', image_url: { url } })),
                ]
              : message.content,
        };
      case 'assistant':
        return {
          role: 'assistant',
          content: message.content,
          ...(message.toolCalls === undefined || message.toolCalls.length === 0
            ? {}
            : {
                tool_calls: message.toolCalls.map((call) => ({
                  id: call.id,
                  type: 'function',
                  function: { name: call.name, arguments: JSON.stringify(call.arguments) },
                })),
              }),
        };
      case 'tool':
        return { role: 'tool', tool_call_id: message.toolCallId, content: message.content };
    }
  });
  return {
    model,
    messages,
    max_tokens: request.maxTokens,
    ...(request.tools === undefined ? {} : { tools: request.tools }),
    ...(request.requireToolCall === true ? { tool_choice: 'required' } : {}),
    stream: true,
  };
}

// ------------------------------------------------------------------ the stream

/**
 * The lines in `buffer`, each ended by a line feed, a carriage return or both, and what is left after the last end. A
 * carriage return at the very end of the buffer is held back unless `final`: the line feed of its pair may be the next
 * chunk's first byte.
 */
function takeLines(buffer: string, final: boolean): { readonly lines: string[]; readonly rest: string } {
  const lines: string[] = [];
  let start = 0;
  for (let i = 0; i < buffer.length; i += 1) {
    const char = buffer[i];
    if (char !== '\n' && char !== '\r') continue;
    if (char === '\r' && i === buffer.length - 1 && !final) break;
    lines.push(buffer.slice(start, i));
    if (char === '\r' && buffer[i + 1] === '\n') i += 1;
    start = i + 1;
  }
  return { lines, rest: buffer.slice(start) };
}

/** The `data` of each event, as its lines are given one by one: an event is the lines up to a blank one. */
class EventLines {
  private data: string[] = [];

  /**
   * Takes one line. A blank line ends an event: its `data:` lines joined with a line feed, or nothing when it had none (an
   * event whose data is empty is no event, the standard's own rule). Every other field, and a comment line (`: keep-alive`:
   * no field name before its colon), is skipped.
   */
  line(line: string): string | undefined {
    if (line !== '') {
      const colon = line.indexOf(':');
      const field = colon === -1 ? line : line.slice(0, colon);
      const after = colon === -1 ? '' : line.slice(colon + 1);
      // One space after the colon is part of the syntax, not of the value.
      if (field === 'data') this.data.push(after.startsWith(' ') ? after.slice(1) : after);
      return undefined;
    }
    const joined = this.data.join('\n');
    this.data = [];
    return joined === '' ? undefined : joined;
  }
}

/**
 * The data of each event of a server-sent stream, in order. Bytes are decoded as they come, a character split between
 * two chunks whole at last. Whatever is left when the body ends — a line with no end, an event with no blank line after it
 * — was cut, and is dropped, as the standard says.
 */
async function* dataOfEvents(reader: ReadableStreamDefaultReader<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  const events = new EventLines();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
    const taken = takeLines(buffer, done);
    buffer = taken.rest;
    for (const line of taken.lines) {
      const data = events.line(line);
      if (data !== undefined) yield data;
    }
    if (done) return;
  }
}

/** A tool call as its fragments have put it together so far: its id and name, and its arguments' text. */
interface CallParts {
  id: string;
  name: string;
  arguments: string;
}

/** Whether `code` is one of the model failures a plain call answers as data. */
function isModelFailure(code: unknown): code is ModelFailureReason {
  return typeof code === 'string' && (MODEL_FAILURE_REASONS as readonly string[]).includes(code);
}

/** The reply as the stream builds it: its text and its tool calls by their index, and whether the model finished. */
class Reply {
  text = '';
  /** The call the chunks name, once one has. */
  call: string | undefined;
  /** The stream has said it is whole: the model finished, and `[DONE]` followed. */
  complete = false;
  /** The finish chunk's `finish_reason`, once one came. */
  finishReason: string | undefined;
  private readonly calls = new Map<number, CallParts>();
  private finished = false;

  /** Takes one event's data: the text of a piece is handed to `onText` at once, in the order it came. */
  take(data: string, onText: (text: string) => void): ChatFailure | undefined {
    if (data === DONE) {
      this.complete = this.finished;
      return this.finished
        ? undefined
        : failed('bad_response', 'the stream ended with [DONE] before the model finished');
    }
    let event: unknown;
    try {
      event = JSON.parse(data);
    } catch {
      return failed('bad_response', 'a stream event is not JSON');
    }
    return this.event(event, onText);
  }

  private event(event: unknown, onText: (text: string) => void): ChatFailure | undefined {
    if (!isObject(event)) return failed('bad_response', 'a stream event is not an object');
    if (event['error'] !== undefined) return this.modelFailure(event['error']);
    const named = typeof event['id'] === 'string' ? CHUNK_ID.exec(event['id'])?.[1] : undefined;
    if (named !== undefined && this.call !== undefined && named !== this.call)
      return failed('bad_response', 'the stream names two calls');
    this.call ??= named;
    const choices = event['choices'];
    if (!Array.isArray(choices)) return failed('bad_response', 'a stream event has no choices');
    // An event with no choice, such as a usage chunk a server sends unasked, is passed over: `ChatResponse` has no place for it.
    const choice: unknown = choices[0];
    if (choice === undefined) return undefined;
    if (!isObject(choice) || !isObject(choice['delta'])) return failed('bad_response', 'a stream choice has no delta');
    const problem = this.piece(choice['delta']['content'], onText) ?? this.fragments(choice['delta']['tool_calls']);
    if (typeof choice['finish_reason'] === 'string') {
      this.finished = true;
      this.finishReason = choice['finish_reason'];
    }
    return problem;
  }

  /** The text of a piece, handed over. */
  private piece(content: unknown, onText: (text: string) => void): ChatFailure | undefined {
    if (content === undefined || content === null || content === '') return undefined;
    if (typeof content !== 'string') return failed('bad_response', 'a stream piece of text is not a string');
    this.text += content;
    onText(content);
    return undefined;
  }

  /** The fragments of tool calls, each put with its call by its index. */
  private fragments(fragments: unknown): ChatFailure | undefined {
    if (fragments === undefined) return undefined;
    if (!Array.isArray(fragments)) return failed('bad_response', "a stream event's tool_calls is not a list");
    return (fragments as unknown[]).map((fragment) => this.fragment(fragment)).find((problem) => problem !== undefined);
  }

  private fragment(fragment: unknown): ChatFailure | undefined {
    if (!isObject(fragment) || typeof fragment['index'] !== 'number')
      return failed('bad_response', 'a stream tool call has no index');
    const call = this.calls.get(fragment['index']) ?? { id: '', name: '', arguments: '' };
    const fn = fragment['function'];
    // A later fragment of a call may carry an empty id, as some servers write them: it names no other call.
    if (typeof fragment['id'] === 'string' && fragment['id'] !== '') call.id = fragment['id'];
    if (isObject(fn) && typeof fn['name'] === 'string') call.name += fn['name'];
    if (isObject(fn) && typeof fn['arguments'] === 'string') call.arguments += fn['arguments'];
    this.calls.set(fragment['index'], call);
    return undefined;
  }

  /** An error event after the head: the model's failure in the form of a plain call's, when its code is one. */
  private modelFailure(error: unknown): ChatFailure {
    const code = isObject(error) ? error['code'] : undefined;
    const words = isObject(error) && typeof error['message'] === 'string' ? error['message'] : 'no message';
    return isModelFailure(code)
      ? failed(code, words)
      : failed('bad_response', `the model failed with an unknown code, ${String(code)}: ${words}`);
  }

  /**
   * The whole reply, its tool calls in the order of their index, each with its arguments parsed, and the finish chunk's
   * reason; or why they cannot be.
   */
  whole(): StreamedChat {
    const toolCalls: ToolCall[] = [];
    for (const [, call] of [...this.calls].sort(([a], [b]) => a - b)) {
      const parsed = argumentsOf(call.arguments);
      if (call.id === '' || call.name === '' || parsed === undefined)
        return failed('bad_response', `the tool call ${call.name} has no id, no name, or no JSON object for arguments`);
      toolCalls.push({ id: call.id, name: call.name, arguments: parsed });
    }
    const whole = { ok: true, text: this.text, toolCalls } as const;
    return this.finishReason === undefined ? whole : { ...whole, finishReason: this.finishReason };
  }
}

/** A tool call's arguments: the text of a JSON object, parsed; undefined for any other text. */
function argumentsOf(text: string): Readonly<Record<string, unknown>> | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** The failure a refusing status is, when its body is the OpenAI error of a model's failure; undefined for a refusal. */
function modelFailureOf(body: string): ChatFailure | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  const error = isObject(parsed) ? parsed['error'] : undefined;
  if (!isObject(error) || typeof error['message'] !== 'string') return undefined;
  return isModelFailure(error['code']) ? failed(error['code'], error['message']) : undefined;
}

/** Closes the request. Whether the transport says so is of no use to anyone, the call being over or given up. */
async function hangUp(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  try {
    await reader.cancel();
  } catch {
    // The body had ended or failed already: nothing is left to close.
  }
}

/** The answer of a call the caller stopped: what was said, as a plain answer, and `stopped`. */
const stopped = (text: string): StreamedChat => ({ ok: true, text, toolCalls: [], stopped: true });

/**
 * Whether the caller has stopped the call. Read through a function, since the signal's state changes while the call awaits,
 * which no flow analysis of this file sees.
 */
const hasStopped = (signal: AbortSignal): boolean => signal.aborted;

/** What opening the call came to: the stream to read, or the answer, when the call ended before one. */
type Opened = { readonly reader: ReadableStreamDefaultReader<Uint8Array> } | { readonly answer: StreamedChat };

/** Looks up the model, posts the request and takes the head: the stream, or why there is none. A refusal throws. */
async function open(env: StreamChatEnvironment, request: ChatRequest, signal: AbortSignal): Promise<Opened> {
  const model = await env.model(signal);
  if (typeof model !== 'string') return { answer: hasStopped(signal) ? stopped('') : model };
  let response: Response;
  try {
    response = await env.fetch(env.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: env.authorization,
        [TRACEPARENT_HEADER]: env.traceparent,
      },
      body: JSON.stringify(completionRequest(request, model)),
      signal: withTimeout(env.timeoutMs, signal),
    });
  } catch (error) {
    return { answer: hasStopped(signal) ? stopped('') : unreached(error) };
  }
  if (response.status !== OK) {
    const body = await response.text();
    const failure = modelFailureOf(body);
    if (failure === undefined) throw env.refused(response.status, body);
    return { answer: failure };
  }
  if (!(response.headers.get('content-type') ?? '').startsWith(EVENT_STREAM) || response.body === null) {
    await response.body?.cancel();
    return { answer: failed('bad_response', 'the answer is not a stream of events') };
  }
  return { reader: response.body.getReader() };
}

/** Reads the stream to its end, the caller's stop or a failure, and closes the request whichever it was. */
async function consume(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  onText: (text: string) => void,
  signal: AbortSignal,
): Promise<StreamedChat> {
  const reply = new Reply();
  const answer = await read(reply, reader, onText, signal);
  return reply.call === undefined ? answer : { ...answer, call: reply.call };
}

/** `consume`'s reading, its answer without the call's id. */
async function read(
  reply: Reply,
  reader: ReadableStreamDefaultReader<Uint8Array>,
  onText: (text: string) => void,
  signal: AbortSignal,
): Promise<StreamedChat> {
  const events = dataOfEvents(reader);
  try {
    for (;;) {
      let next: IteratorResult<string>;
      try {
        next = await events.next();
      } catch (error) {
        return hasStopped(signal) ? stopped(reply.text) : unreached(error);
      }
      // The caller stopped the call: what was said is the answer, and what is read from now on is not heard.
      if (hasStopped(signal)) return stopped(reply.text);
      // The body ended before the stream's end: it was cut.
      if (next.done === true) return failed('unavailable', 'the harness closed the stream before its end');
      const failure = reply.take(next.value, onText);
      if (failure !== undefined) return failure;
      if (reply.complete) return reply.whole();
    }
  } finally {
    await hangUp(reader);
  }
}

/**
 * The model's reply to `request`, its text handed to `onText` piece by piece as it is read, in order, and the whole answer
 * at the end. `signal` stops it: the request is closed and the answer is the text so far with `stopped: true` (an empty
 * stop before the first byte, and none at all once the stream has ended whole). An error `onText` throws is the call's own:
 * the request is closed and the error goes on.
 */
export async function streamChat(
  env: StreamChatEnvironment,
  request: ChatRequest,
  onText: (text: string) => void,
  signal: AbortSignal,
): Promise<StreamedChat> {
  const unsayableBecause = unsayable(request);
  if (unsayableBecause !== undefined) throw new RangeError(`streamChat does not take ${unsayableBecause}`);
  if (hasStopped(signal)) return stopped('');
  const opened = await open(env, request, signal);
  return 'answer' in opened ? opened.answer : consume(opened.reader, onText, signal);
}
