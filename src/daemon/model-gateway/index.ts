// The harness side of an agent's model call: one OpenAI-compatible chat
// completion against the model server, streamed (docs/plans/archive/model-streaming.md).
// Expected failures — a bound passed, a refused connection, a non-2xx answer, a
// stream short of complete, a required tool call cut off by the token limit —
// come back as data (PRINCIPLES §11).

import type {
  ChatMessage,
  ChatRequest,
  ChatResponse,
  EmbedRequest,
  EmbedResponse,
  ModelFailureReason,
  ToolCall,
  ToolDefinition,
} from '../../shared/protocol.js';
import type { ReadableStream } from 'node:stream/web';

import { withTimeout } from '../../shared/abort.js';
import { present } from '../../shared/assert-present.js';
import type { EmbeddingModelEntry } from '../definitions/index.js';
import type { ModelEndpoint } from '../model-server/index.js';
import { TarParser, type TarFormatFailure, type TarHeader } from '../state/index.js';
import type { CopyOutcome } from '../container-runtime/index.js';
import { SOUND_MAX_BYTES, wavProblem } from './wav.js';

/**
 * The bounds of a streamed chat call, by inactivity, never by wall clock (model-streaming R2): the first chunk — a
 * `prompt_progress` chunk counts — must come within the queue bound of sending the request (the call waiting for a
 * slot and its prompt), and every later chunk within the idle bound of the one before. The rule, over every recorded
 * measurement: three times the largest value of its kind, rounded up to a whole second (the owner, 2026-11-18,
 * docs/plans/archive/film-crew.md decision 86: "Just add 2x-3x buffer on top of whatever is observed, for agent timeouts.";
 * twice it, model-streaming amendment 8, until then). The idle bound's largest gap is the plan reviewer's capture 5
 * (11 s, other servers sharing the GPU; stated in the plan, no committed record, kept because it only widens the bound);
 * A9's two runs saw 5,531 and 5,411 ms (evals/probes/model-streaming-2026-09-29/measure.json). The queue bound's largest
 * first chunk is the 27B's on the shared studio, 33,920 ms to a call's first output (a call the old 60 s bound cut;
 * evals/probes/first-call-timeouts-2026-11-18/records/video-review/daemon.jsonl), beside A9's 32,670 ms (eleven calls on
 * four slots). Both stay below AGENT_CHAT_TIMEOUT_MS less 5,000 ms, so for an agent's call the daemon's bound fires
 * before the SDK's and names the cause. (A caller with no SDK bound — the routing eval — sends one call at a time, and
 * never queues.) They were 55,000 and 22,000 ms until 2026-11-18.
 */
export const CHAT_QUEUE_BOUND_MS = 102_000;
export const CHAT_IDLE_BOUND_MS = 33_000;

/** One piece of model output, as it is parsed from the stream: thinking, reply text, or a tool call's arguments. */
export type ModelDelta =
  | { readonly part: 'thinking' | 'text'; readonly text: string }
  | { readonly part: 'tool_args'; readonly index: number; readonly name: string; readonly text: string };

/**
 * What `AgentSupervisor.chatCall` tells its caller of one call, in order (docs/plans/archive/openai-compatible-endpoint.md
 * R20): `begin` once every check has passed and before the model call begins; `progress` for each prompt-reading
 * progress chunk; and each piece of output as it is parsed.
 */
export type CallOutput = ModelDelta | { readonly part: 'begin' } | { readonly part: 'progress' };

export interface ChatCompletionProps {
  readonly fetch: typeof fetch;
  readonly endpoint: ModelEndpoint;
  /** The catalogue entry's sampling parameters, with the recipe's over them. */
  readonly chatDefaults: Readonly<Record<string, unknown>>;
  /**
   * What the model's chat template opens a tool call with (the catalogue's `toolCallStart`).
   * When the request requires a tool call, the assistant turn is sent already opened with it,
   * so the model's turn is a tool call from its first token: llama.cpp's `tool_choice: required`
   * alone no longer ensures that (see docs/architecture/models.md). It is not sent when the chat
   * settings turn thinking on, since with it the model does not think (model-streaming R9).
   */
  readonly toolCallStart: string;
  /**
   * The catalogue's `toolParameters`: `flat` sends each tool's root-`anyOf` parameters as one object
   * ({@link flatToolParameters}), the only form llama.cpp's grammar for a template that tags each argument admits.
   * Absent: the tools as the request wrote them.
   */
  readonly toolParameters?: 'flat';
  readonly request: ChatRequest;
  /** Whether the model's catalogue entry pins an `mmproj` (docs/plans/archive/nonneural-3d-modeler.md R9, R10): images need one. */
  readonly hasMmproj: boolean;
  /** Whether the model's catalogue entry names `serve.audio` (docs/plans/archive/film-crew.md R35): sounds need it. */
  readonly hasAudio: boolean;
  /**
   * One channel file as a tar stream, the channel space's own read (`readForPlugin`, under the channel's lock):
   * what `images` and `audio` read each path through, the tar reader's entry rules refusing a link or a climb (R10,
   * film-crew R35). Absent only where no channel space exists — a request with either is then a harness defect.
   */
  readonly readChannelFile?: (
    rel: string,
    onChunk: (chunk: Buffer) => Promise<'more' | 'stop'>,
    signal: AbortSignal,
  ) => Promise<CopyOutcome>;
  /**
   * Aborted when the agent that made the call has exited: nobody will read the answer, so the call
   * ends at once as `unavailable` with an `abandoned:` detail. Absent — the routing eval, the probes —
   * the call is never abandoned.
   */
  readonly abandon?: AbortSignal;
  /**
   * Aborted when the agent's own request closes before the answer (its bound passed): the model server's
   * request is aborted, freeing its slot, and the call ends `timeout` (R2). Absent: nobody hangs up.
   */
  readonly requestClosed?: AbortSignal;
  /** Receives each piece of output as it is parsed (R1, R4). Absent: nothing is sent, and the result is the same. */
  readonly onDelta?: (delta: ModelDelta) => void;
  /**
   * Called once for each `prompt_progress` chunk, in stream order with `onDelta`'s pieces: the model is reading the
   * prompt. The OpenAI-compatible route writes a keep-alive for it (docs/plans/archive/openai-compatible-endpoint.md R20). A
   * throw from it is a harness defect, as `onDelta`'s is. Absent: nothing is told, and the result is the same.
   */
  readonly onProgress?: () => void;
  /**
   * Called once with the stream's `finish_reason` when, and only when, the answer is ok: what the OpenAI-compatible
   * route answers as its `finish_reason` (docs/plans/archive/openai-compatible-endpoint.md R12). A callback, not a field of
   * ChatCompletion, so that type, and the `model.chat` record spread from its stats, stay as they are. Absent: nobody
   * is told.
   */
  readonly onFinishReason?: (finishReason: string) => void;
  /**
   * Called once with the stream's `finish_reason` whenever its finish chunk was read, the answer ok or failed after
   * it: the channel's transcript records a failed call's as well (docs/plans/archive/inspectable-logs.md R2). Absent: nobody
   * is told.
   */
  readonly onStreamFinishReason?: (finishReason: string) => void;
  /**
   * How long the call had already waited, before this request, for its model's server to start
   * (docs/plans/archive/idle-shutdown.md R2): the queue bound counts from the call's start, so that for an agent's call the
   * daemon's bound still fires before the SDK's and names the cause. Default 0.
   */
  readonly waitedMs?: number;
  /**
   * The model's catalogue entry's own bound to the first chunk, in place of CHAT_QUEUE_BOUND_MS
   * (docs/plans/archive/model-builds.md R25), counted from the call's start as that one is. Default CHAT_QUEUE_BOUND_MS.
   */
  readonly firstChunkBoundMs?: number;
  /** The entry's own bound between chunks, in place of CHAT_IDLE_BOUND_MS (R25). Default CHAT_IDLE_BOUND_MS. */
  readonly idleBoundMs?: number;
  /**
   * A run model's measurement call (docs/plans/archive/model-training-team.md R37): its server parses no tool call
   * (`--skip-chat-parsing`), so its reply is text alone, never interpreted here, and a chunk carrying a tool-call
   * fragment makes the stream unusable, `bad_response`. Absent: a chat model's call, as before.
   */
  readonly rawReplies?: true;
}

/**
 * The response body, or the failure reading it: the model server can cut the
 * connection mid-body, or the call's bound can pass while it is read. Both are
 * expected external failures, so data, never a throw (PRINCIPLES §11).
 */
async function bodyText(
  response: Response,
  timeoutMs: number,
  abandon: AbortSignal | undefined,
): Promise<string | { readonly ok: false; readonly reason: 'timeout' | 'unavailable'; readonly detail: string }> {
  try {
    return await response.text();
  } catch (error) {
    if (abandon?.aborted === true) return { ok: false, reason: 'unavailable', detail: ABANDONED };
    const timedOut = error instanceof DOMException && error.name === 'TimeoutError';
    return {
      ok: false,
      reason: timedOut ? 'timeout' : 'unavailable',
      detail: timedOut
        ? `no complete response within ${String(timeoutMs)} ms`
        : `the response body was cut off: ${(error as Error).message}`,
    };
  }
}

/** The detail of a call ended because its agent exited. */
export const ABANDONED = 'abandoned: the calling agent exited';

/** The detail of a call ended because the agent's own request closed first (R2). */
export const REQUEST_CLOSED = "the agent's request closed before the answer";

/** An embedding call's wall-clock bound, and its abandonment when given. */
function callSignal(timeoutMs: number, abandon: AbortSignal | undefined): AbortSignal {
  return withTimeout(timeoutMs, ...(abandon === undefined ? [] : [abandon]));
}

/**
 * What the daemon records of one streamed call (model-streaming R8): the time from sending the request to the
 * first chunk of output (progress chunks excluded), the JSON chunks received (progress and usage chunks included,
 * `[DONE]` not), and the usage chunk's counts — prompt tokens, generated tokens, and how many prompt tokens the
 * server's prompt cache supplied (prompt-prefix R10). Null where the stream did not get that far.
 */
export interface ChatStats {
  readonly ttfcMs: number | null;
  readonly chunks: number;
  readonly promptTokens: number | null;
  readonly completionTokens: number | null;
  readonly cachedTokens: number | null;
}

/**
 * A chat call as the daemon sees it: the `ChatResponse` the agent receives, unchanged, and the call's statistics.
 * The statistics stay in the daemon: no agent needs them, and `ChatResponse` is a published type.
 */
export interface ChatCompletion {
  readonly response: ChatResponse;
  readonly stats: ChatStats;
}

interface Usage {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly cachedTokens: number;
}

/** usageOf's own result, kept to one return shape (sonarjs/function-return-type); unwrapped to Usage | string below. */
type UsageOutcome = { readonly ok: true; readonly value: Usage } | { readonly ok: false; readonly error: string };

function usageOutcome(chunk: object): UsageOutcome {
  const usage = (
    chunk as {
      usage?: {
        prompt_tokens?: unknown;
        completion_tokens?: unknown;
        prompt_tokens_details?: { cached_tokens?: unknown };
      };
    }
  ).usage;
  const count = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0;
  const promptTokens = usage?.prompt_tokens;
  const completionTokens = usage?.completion_tokens;
  const cachedTokens = usage?.prompt_tokens_details?.cached_tokens;
  if (!count(promptTokens))
    return {
      ok: false,
      error: `usage.prompt_tokens is not a non-negative integer: ${JSON.stringify(promptTokens ?? null)}`,
    };
  if (!count(completionTokens))
    return {
      ok: false,
      error: `usage.completion_tokens is not a non-negative integer: ${JSON.stringify(completionTokens ?? null)}`,
    };
  if (!count(cachedTokens))
    return {
      ok: false,
      error: `usage.prompt_tokens_details.cached_tokens is not a non-negative integer: ${JSON.stringify(cachedTokens ?? null)}`,
    };
  return { ok: true, value: { promptTokens, completionTokens, cachedTokens } };
}

/**
 * The token counts of a usage chunk, or the problem naming the field that is missing or not a non-negative
 * integer. A complete stream's usage chunk holds all three (R2b, amended 2026-09-29).
 */
function usageOf(chunk: object): Usage | string {
  const outcome = usageOutcome(chunk);
  return outcome.ok ? outcome.value : outcome.error;
}

/** Whether the merged chat settings turn the model's thinking on: exactly `chat_template_kwargs.enable_thinking: true` (R9). */
export function thinkingOn(chatDefaults: Readonly<Record<string, unknown>>): boolean {
  const kwargs = chatDefaults['chat_template_kwargs'];
  return (
    typeof kwargs === 'object' && kwargs !== null && (kwargs as { enable_thinking?: unknown }).enable_thinking === true
  );
}

/** A stream the gateway cannot use: thrown while reading it, caught once in chatCompletion, returned as data. */
class StreamUnusable extends Error {
  constructor(
    readonly reason: 'bad_response' | 'upstream_error',
    readonly detail: string,
  ) {
    super(detail);
    this.name = 'StreamUnusable';
  }
}

/** The `onDelta` sink threw: a harness defect, re-thrown from chatCompletion with the sink's error as its cause. */
export class DeltaSinkFailed extends Error {
  constructor(cause: unknown) {
    super(`publishing a model delta failed: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = 'DeltaSinkFailed';
  }
}

/** A tool call as its fragments arrive. */
interface PartialCall {
  id: string;
  name: string;
  arguments: string;
}

/**
 * Reads llama-server's stream (R1, R2b): `data: <json>` lines, each chunk a progress chunk (`prompt_progress`), an
 * output chunk (`choices[0].delta`: `reasoning_content`, `content`, `tool_calls` fragments), the one chunk with a
 * `finish_reason`, or the usage chunk (`choices: []`); then `data: [DONE]`. Anything out of that order, a line that
 * is not SSE data or not JSON, or a chunk reporting an error throws StreamUnusable.
 */
class StreamReader {
  reasoning = '';
  content = '';
  readonly calls: PartialCall[] = [];
  finishReason: string | null = null;
  usage: Usage | null = null;
  done = false;
  chunks = 0;
  ttfcMs: number | null = null;
  /** The part of the last output: whether a cut came while thinking. */
  lastPart: ModelDelta['part'] | null = null;
  private buffered = '';
  private readonly decoder = new TextDecoder();

  constructor(
    private readonly started: number,
    private readonly onDelta: ((delta: ModelDelta) => void) | undefined,
    /** Called for each `prompt_progress` chunk (openai-compatible-endpoint R20). */
    private readonly onProgress: (() => void) | undefined,
    /** Called on every `data:` line: the activity the queue and idle bounds measure (R2). A comment is not a chunk. */
    private readonly onChunk: () => void,
    /** A run model's stream: a tool-call fragment is unusable (R37). */
    private readonly rawReplies = false,
  ) {}

  push(bytes: Uint8Array): void {
    this.buffered += this.decoder.decode(bytes, { stream: true });
    let newline = this.buffered.indexOf('\n');
    while (newline >= 0) {
      const line = this.buffered.slice(0, newline);
      this.buffered = this.buffered.slice(newline + 1);
      this.line(line.replace(/\r$/, ''));
      newline = this.buffered.indexOf('\n');
    }
  }

  /** The end of the body: a last line without a newline is still a line. */
  end(): void {
    this.buffered += this.decoder.decode();
    const last = this.buffered;
    this.buffered = '';
    if (last !== '') this.line(last.replace(/\r$/, ''));
  }

  private line(line: string): void {
    // A comment (llama-server's `--sse-ping-interval` ping is `:`) is neither a chunk nor activity: it must not keep
    // a stalled call alive past its bounds.
    if (line === '' || line.startsWith(':')) return;
    if (!line.startsWith('data: '))
      throw new StreamUnusable('bad_response', `not an SSE data line: ${line.slice(0, 200)}`);
    this.onChunk();
    if (this.done) throw new StreamUnusable('bad_response', 'data after data: [DONE]');
    const data = line.slice('data: '.length);
    if (data === '[DONE]') {
      this.done = true;
      return;
    }
    let chunk: unknown;
    try {
      chunk = JSON.parse(data);
    } catch {
      throw new StreamUnusable('bad_response', `not JSON: ${data.slice(0, 200)}`);
    }
    if (typeof chunk !== 'object' || chunk === null || Array.isArray(chunk)) {
      throw new StreamUnusable('bad_response', `a chunk that is not an object: ${data.slice(0, 200)}`);
    }
    this.chunk(chunk);
  }

  private chunk(chunk: object): void {
    // Every JSON chunk received counts (ChatStats, R8), the server's report of an error included.
    this.chunks += 1;
    if ('error' in chunk)
      throw new StreamUnusable(
        'upstream_error',
        `the stream reported an error: ${JSON.stringify(chunk).slice(0, 500)}`,
      );
    if ('prompt_progress' in chunk) {
      this.progress();
      return;
    }
    const choices = (chunk as { choices?: unknown }).choices;
    if (!Array.isArray(choices))
      throw new StreamUnusable(
        'bad_response',
        `a chunk without a choices array: ${JSON.stringify(chunk).slice(0, 200)}`,
      );
    if (choices.length === 0) {
      this.usageChunk(chunk);
      return;
    }
    if (this.finishReason !== null)
      throw new StreamUnusable(
        'bad_response',
        `a chunk after the one with finish_reason: ${JSON.stringify(chunk).slice(0, 200)}`,
      );
    const choice = choices[0] as {
      delta?: { reasoning_content?: unknown; content?: unknown; tool_calls?: unknown };
      finish_reason?: unknown;
    } | null;
    const delta = choice?.delta ?? {};
    if (typeof delta.reasoning_content === 'string') this.output({ part: 'thinking', text: delta.reasoning_content });
    if (typeof delta.content === 'string') this.output({ part: 'text', text: delta.content });
    if (delta.tool_calls != null) {
      if (this.rawReplies)
        throw new StreamUnusable(
          'bad_response',
          `a run model's server parses no tool call, and this chunk carries one: ${JSON.stringify(chunk).slice(0, 200)}`,
        );
      this.applyToolCalls(delta.tool_calls);
    }
    this.applyFinishReason(choice?.finish_reason);
  }

  /** The usage chunk (`choices: []`), its own validation pulled out of chunk() to keep that method's complexity down. */
  private usageChunk(chunk: object): void {
    if (this.finishReason === null)
      throw new StreamUnusable('bad_response', 'a usage chunk before the chunk with finish_reason');
    if (this.usage !== null) throw new StreamUnusable('bad_response', 'a second usage chunk');
    const usage = usageOf(chunk);
    if (typeof usage === 'string') throw new StreamUnusable('bad_response', usage);
    this.usage = usage;
  }

  /** A chunk's tool_calls fragments, pulled out of chunk() to keep that method's complexity down. */
  private applyToolCalls(toolCalls: unknown): void {
    if (!Array.isArray(toolCalls))
      throw new StreamUnusable(
        'bad_response',
        `tool_calls is not an array: ${JSON.stringify(toolCalls).slice(0, 200)}`,
      );
    for (const fragment of toolCalls) this.toolFragment(fragment);
  }

  /** The chunk's finish_reason, when given; pulled out of chunk() to keep that method's complexity down. */
  private applyFinishReason(finish: unknown): void {
    if (finish == null) return;
    if (typeof finish !== 'string')
      throw new StreamUnusable('bad_response', `finish_reason is not a string: ${JSON.stringify(finish)}`);
    this.finishReason = finish;
  }

  private toolFragment(raw: unknown): void {
    const fragment = raw as {
      index?: unknown;
      id?: unknown;
      function?: { name?: unknown; arguments?: unknown };
    } | null;
    const index = fragment?.index;
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0) {
      throw new StreamUnusable(
        'bad_response',
        `a tool-call fragment without an index: ${JSON.stringify(raw).slice(0, 200)}`,
      );
    }
    let call = this.calls[index];
    if (call === undefined) {
      call = { id: '', name: '', arguments: '' };
      this.calls[index] = call;
    }
    if (typeof fragment?.id === 'string' && call.id === '') call.id = fragment.id;
    if (typeof fragment?.function?.name === 'string' && fragment.function.name !== '')
      call.name = fragment.function.name;
    const args = fragment?.function?.arguments;
    if (typeof args === 'string') {
      if (call.name === '')
        throw new StreamUnusable('bad_response', `tool call ${String(index)} streamed arguments before its name`);
      this.output({ part: 'tool_args', index, name: call.name, text: args });
    }
  }

  /** A progress chunk told to the caller; its throw a harness defect, as the delta sink's is (PRINCIPLES §11). */
  private progress(): void {
    try {
      this.onProgress?.();
    } catch (error) {
      throw new DeltaSinkFailed(error);
    }
  }

  private output(delta: ModelDelta): void {
    if (delta.part === 'tool_args')
      present(this.calls[delta.index], `this.calls[${String(delta.index)}]`).arguments += delta.text;
    else if (delta.part === 'thinking') this.reasoning += delta.text;
    else this.content += delta.text;
    if (delta.text === '') return;
    this.ttfcMs ??= Date.now() - this.started;
    this.lastPart = delta.part;
    try {
      this.onDelta?.(delta);
    } catch (error) {
      // The sink is the daemon's own (publishing to the streams): its throw is a harness defect, never the model
      // server's failure, so it is not turned into a model failure (PRINCIPLES §11).
      throw new DeltaSinkFailed(error);
    }
  }

  /**
   * The stream's calls, in index order, in the non-streamed shape, or the problem when their indexes leave a gap.
   * `flatMap` never calls back for a hole of a sparse array, so `presentIndexes` already holds only the indexes an
   * entry actually exists at — never `undefined` itself, since toolFragment only ever stores a real PartialCall.
   */
  private toolCallsOutcome():
    { readonly ok: true; readonly value: unknown[] } | { readonly ok: false; readonly error: string } {
    const presentIndexes = this.calls.flatMap((_, i) => [i]);
    if (presentIndexes.length !== this.calls.length)
      return {
        ok: false,
        error: `the stream has tool calls at indexes ${presentIndexes.join(', ')}, not 0 to ${String(this.calls.length - 1)}`,
      };
    return {
      ok: true,
      value: this.calls.map((c) => ({
        id: c.id,
        type: 'function',
        function: { name: c.name, arguments: c.arguments },
      })),
    };
  }

  /** toolCallsOutcome(), unwrapped to one return shape (sonarjs/function-return-type) at this public boundary. */
  toolCalls(): unknown[] | string {
    const outcome = this.toolCallsOutcome();
    return outcome.ok ? outcome.value : outcome.error;
  }

  stats(): ChatStats {
    return {
      ttfcMs: this.ttfcMs,
      chunks: this.chunks,
      promptTokens: this.usage?.promptTokens ?? null,
      completionTokens: this.usage?.completionTokens ?? null,
      cachedTokens: this.usage?.cachedTokens ?? null,
    };
  }
}

/**
 * The detail of a call whose queue bound, `boundMs`, passed, `waitedMs` of it spent waiting for its model's server to
 * start.
 */
function queueBoundPassed(boundMs: number, waitedMs: number): string {
  return waitedMs === 0
    ? `no chunk within the queue bound of ${String(boundMs)} ms after the request was sent`
    : `no chunk within the queue bound of ${String(boundMs)} ms after the call began, ${String(waitedMs)} ms of it waiting for its model's server to start`;
}

/**
 * Why the request or its body failed, in order: the agent gone, its request closed, a bound passed, the connection.
 * Pulled out of chatCompletion as its own function (not a closure defined inside it) so its four sequential checks
 * are counted toward this function's own cognitive-complexity budget, not chatCompletion's (sonarjs/cognitive-complexity).
 */
function interruptedReason(
  props: Pick<ChatCompletionProps, 'abandon' | 'requestClosed' | 'waitedMs' | 'firstChunkBoundMs' | 'idleBoundMs'>,
  passed: 'queue' | 'idle' | undefined,
  error: unknown,
  midBody: boolean,
): { readonly reason: ModelFailureReason; readonly detail: string } {
  if (props.abandon?.aborted === true) return { reason: 'unavailable', detail: ABANDONED };
  if (props.requestClosed?.aborted === true) return { reason: 'timeout', detail: REQUEST_CLOSED };
  if (passed === 'queue')
    return {
      reason: 'timeout',
      detail: queueBoundPassed(props.firstChunkBoundMs ?? CHAT_QUEUE_BOUND_MS, props.waitedMs ?? 0),
    };
  if (passed === 'idle')
    return {
      reason: 'timeout',
      detail: `no chunk within the idle bound of ${String(props.idleBoundMs ?? CHAT_IDLE_BOUND_MS)} ms after the previous chunk`,
    };
  const message = error instanceof Error ? error.message : String(error);
  return { reason: 'unavailable', detail: midBody ? `the response body was cut off: ${message}` : message };
}

/**
 * chatCompletion's read of the response body, pulled out as its own function to keep that function's cognitive
 * complexity down: a success body is parsed by `reader`, as it streams (R1); an error body (`!response.ok`) is only
 * read for its activity — each chunk re-arms the idle bound through `rearmIdle` — and collected into `errorBody`
 * for its caller to report. `response.body` is non-null, checked by the caller just before this is called.
 */
async function readChatBody(
  response: Response,
  reader: StreamReader,
  errorBody: Uint8Array[],
  rearmIdle: () => void,
): Promise<void> {
  for await (const bytes of response.body as ReadableStream<Uint8Array>) {
    if (response.ok) reader.push(bytes);
    else {
      // An error body is no stream: each read of it is its activity.
      rearmIdle();
      errorBody.push(bytes);
    }
  }
  if (response.ok) reader.end();
}

/**
 * chatCompletion's dispatch of a readChatBody failure, pulled out to keep that function's complexity down: a
 * StreamUnusable is the model failure it names; a DeltaSinkFailed is the harness's own defect, rethrown
 * (PRINCIPLES §11), never turned into a model failure; anything else is undefined, for the caller to treat as
 * `interrupted` the way every other read failure is.
 */
function bodyReadFailed(
  error: unknown,
  failed: (reason: ModelFailureReason, detail: string) => ChatCompletion,
): ChatCompletion | undefined {
  if (error instanceof StreamUnusable) return failed(error.reason, error.detail);
  if (error instanceof DeltaSinkFailed) throw error;
  return undefined;
}

/** A refusal's stats: nothing streamed (the chat's own, agents/index.ts, is not exported from there). */
const NO_STATS: ChatStats = { ttfcMs: null, chunks: 0, promptTokens: null, completionTokens: null, cachedTokens: null };

/** The most bytes of one image (docs/plans/archive/nonneural-3d-modeler.md R10): a 512×512 PNG preview is under 300,000. */
const IMAGE_MAX_BYTES = 1_000_000;
/** A PNG's magic (89 50 4E 47) and a JPEG's (FF D8 FF): the only image formats the gateway embeds (R10). */
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);

/** Why an `images` or `audio` path was refused: `invalid_arguments`, the detail naming the rule (R10, film-crew R35). */
class MediaInvalid extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = 'MediaInvalid';
  }
}

/**
 * What one kind of channel file a call carries must be (R10, film-crew R35): its noun in a refusal, its byte bound and
 * why that bound, and what is wrong with its bytes, if anything.
 */
interface MediaKind {
  readonly noun: string;
  readonly maxBytes: number;
  readonly why: string;
  readonly problem: (bytes: Buffer) => string | undefined;
}

/** An image (R10): a PNG or a JPEG of at most IMAGE_MAX_BYTES. */
const IMAGE: MediaKind = {
  noun: 'an image',
  maxBytes: IMAGE_MAX_BYTES,
  why: 'a 512×512 preview is under 300,000',
  problem: (bytes) =>
    !bytes.subarray(0, 4).equals(PNG_MAGIC) && !bytes.subarray(0, 3).equals(JPEG_MAGIC)
      ? "its first bytes are neither a PNG's (89 50 4E 47) nor a JPEG's (FF D8 FF)"
      : undefined,
};

/** A sound (film-crew R35): a WAV of at most SOUND_MAX_BYTES and 60 s, by `wavProblem`. */
const SOUND: MediaKind = {
  noun: 'a sound',
  maxBytes: SOUND_MAX_BYTES,
  why: 'a 60 s listening piece of 16 kHz mono 16-bit is 1,920,044',
  problem: wavProblem,
};

/**
 * One `images` or `audio` path read from the channel space through the tar reader (docs/plans/archive/nonneural-3d-modeler.md
 * R10, film-crew R35): the space's own read under its lock — never a link, never outside `/channel`, the path rule and
 * the entry rules seeing to that — then the entry a regular file of at most `kind.maxBytes` whose bytes `kind` admits.
 * Every refusal is a MediaInvalid, naming the path and the rule.
 */
async function readMedia(
  kind: MediaKind,
  rel: string,
  read: NonNullable<ChatCompletionProps['readChannelFile']>,
  signal: AbortSignal,
): Promise<Buffer> {
  const parts: Buffer[] = [];
  let failure: TarFormatFailure | undefined;
  const over = `over ${String(kind.maxBytes)} bytes: ${kind.why}`;
  /** The entry rules a file must pass: a regular file of at most `kind.maxBytes` (R10). */
  const entryProblem = (header: TarHeader): TarFormatFailure | undefined => {
    if (header.type === '5') return { entry: header.name, detail: `a folder: ${kind.noun} is a regular file` };
    if (header.type !== '0' && header.type !== '\0') {
      const kinds: Record<string, string> = { '1': 'a hard link', '2': 'a symbolic link' };
      return {
        entry: header.name,
        detail: `${kinds[header.type] ?? 'a special file'}: ${kind.noun} is a regular file`,
      };
    }
    if (header.size > kind.maxBytes) return { entry: header.name, detail: over };
    parts.length = 0;
    return undefined;
  };
  const parser = new TarParser({
    entry: (header) => Promise.resolve(entryProblem(header)),
    data: (chunk) => {
      parts.push(chunk);
      return Promise.resolve();
    },
    entryEnd: () => Promise.resolve(undefined),
    end: () => Promise.resolve(),
  });
  const outcome = await read(
    rel,
    async (chunk) => {
      failure = await parser.push(chunk);
      return failure === undefined ? 'more' : 'stop';
    },
    signal,
  );
  if (!outcome.ok) throw new MediaInvalid(`${rel}: ${outcome.detail}`);
  if (failure === undefined) failure = parser.finish();
  if (failure !== undefined) throw new MediaInvalid(`${failure.entry}: ${failure.detail}`);
  const bytes = Buffer.concat(parts);
  if (bytes.length === 0) throw new MediaInvalid(`${rel}: the channel space holds no file there`);
  if (bytes.length > kind.maxBytes) throw new MediaInvalid(`${rel}: ${over}`);
  const problem = kind.problem(bytes);
  if (problem !== undefined) throw new MediaInvalid(`${rel}: ${problem}`);
  return bytes;
}

/** The images embedded in the last user message (R10), as OpenAI content parts. */
async function imageParts(
  images: readonly string[],
  read: NonNullable<ChatCompletionProps['readChannelFile']>,
  signal: AbortSignal,
): Promise<unknown[]> {
  return Promise.all(
    images.map(async (path) => {
      const rel = path.slice('/channel/'.length);
      const bytes = await readMedia(IMAGE, rel, read, signal);
      const kind = bytes.subarray(0, 4).equals(PNG_MAGIC) ? 'png' : 'jpeg';
      return { type: 'image_url', image_url: { url: `data:image/${kind};base64,${bytes.toString('base64')}` } };
    }),
  );
}

/**
 * The sounds embedded in the last user message (film-crew R35), as OpenAI `input_audio` parts: the WAV's bytes as raw
 * base64 in `data`, and `format: "wav"`. llama-server at the studio's build 11669 (`620d2225c`) reads `data` (or
 * `url`) as raw base64 or a `data:audio/…` URI and decodes it with miniaudio, ignoring `format`
 * (`tools/server/server-common.cpp`, `oaicompat_content_load_media`, and `tools/server/README.md`, read at that commit
 * 2026-11-19); `format` is sent because OpenAI's schema requires it.
 */
async function audioParts(
  audio: readonly string[],
  read: NonNullable<ChatCompletionProps['readChannelFile']>,
  signal: AbortSignal,
): Promise<unknown[]> {
  return Promise.all(
    audio.map(async (path) => {
      const bytes = await readMedia(SOUND, path.slice('/channel/'.length), read, signal);
      return { type: 'input_audio', input_audio: { data: bytes.toString('base64'), format: 'wav' } };
    }),
  );
}

/**
 * A request carrying what its model cannot take, refused as data before anything is read: images for a model without
 * an mmproj (docs/plans/archive/nonneural-3d-modeler.md R10), sound for one whose entry has no `serve.audio` (film-crew R35).
 */
function mediaUnsupported(props: ChatCompletionProps): ChatCompletion | undefined {
  const { images, audio } = props.request;
  if (images !== undefined && !props.hasMmproj)
    return {
      response: {
        ok: false,
        reason: 'images_unsupported',
        detail: `the request carries ${String(images.length)} image(s), and ${props.endpoint.model}'s catalogue entry pins no mmproj (docs/plans/archive/nonneural-3d-modeler.md R10)`,
      },
      stats: NO_STATS,
    };
  if (audio !== undefined && !props.hasAudio)
    return {
      response: {
        ok: false,
        reason: 'audio_unsupported',
        detail: `the request carries ${String(audio.length)} sound(s), and ${props.endpoint.model}'s catalogue entry has no serve.audio (docs/plans/archive/film-crew.md R35)`,
      },
      stats: NO_STATS,
    };
  return undefined;
}

/**
 * The request's messages with the images, then the sounds, embedded in the last user turn (R10, film-crew R35); a
 * refusal returned as data.
 */
async function messagesWithMedia(props: ChatCompletionProps): Promise<unknown[] | ChatCompletion> {
  const messages = props.request.messages.map(toOpenAi);
  const read = present(props.readChannelFile, "the channel space's read");
  const signal = props.abandon ?? new AbortController().signal;
  // R10, R35: each file refused as data — invalid_arguments naming the rule — never an exception past the gateway.
  let parts: unknown[];
  try {
    parts = [
      ...(await imageParts(props.request.images ?? [], read, signal)),
      ...(await audioParts(props.request.audio ?? [], read, signal)),
    ];
  } catch (error) {
    if (!(error instanceof MediaInvalid)) throw error;
    return { response: { ok: false, reason: 'invalid_arguments', detail: error.message }, stats: NO_STATS };
  }
  // The files ride the turn's last USER turn — after a look_at or listen_to round the last message is the tool's
  // result, and the user turn the call rode sits behind the assistant's call and the result (the s9 runs found the old
  // last-message invariant false on the real flow).
  const lastUser = props.request.messages.map((m) => (m as { role?: unknown }).role === 'user').lastIndexOf(true);
  const user = lastUser < 0 ? undefined : props.request.messages[lastUser];
  const text = present(
    user?.role === 'user' ? user.content : undefined,
    'a user turn (the SDK sends look_at and listen_to inside one)',
  );
  messages[lastUser] = { role: 'user', content: [{ type: 'text', text }, ...parts] };
  return messages;
}

/** A tool with its parameters flattened ({@link flatToolParameters}); the same tool when there is nothing to flatten. */
function flatTool(tool: ToolDefinition): ToolDefinition {
  const parameters = flatToolParameters(tool.function.parameters);
  return parameters === tool.function.parameters ? tool : { ...tool, function: { ...tool.function, parameters } };
}

/**
 * Parameters whose root is `{anyOf: [object variants]}` (a recipe's `answerSchema`, docs/plans/archive/image-generation.md R34)
 * as one object: every variant's properties in the order first named, a property the variants give alike kept as it
 * is, one they give with different `enum`s and nothing else different given their union, any other difference an
 * `anyOf` of its distinct schemas; `required` the properties every variant requires. llama.cpp builds the grammar of a
 * template that tags each argument (Qwen3.5's `<parameter=…>`) from a root object's `properties` alone — a root
 * `anyOf` reads as no argument at all, and the model then repeats an empty call (the Qwen3-Coder handler in
 * common/parsers/qwen3-coder.cpp, through `foreach_parameter` in common/parsers/parsers.cpp, and common/json-schema.cpp,
 * at 620d2225c; the review eval's first run on qwen3.8-27b-q8_0, 2026-11-15). The variant rules the flat object loses
 * are checked again in the agent: the SDK's `decide` corrects a reply that fits no variant (`answerProblem`), and the
 * video generator's readers still refuse one. Anything else is returned unchanged, the same object.
 */
export function flatToolParameters(parameters: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  const variants = parameters['anyOf'];
  if (!Array.isArray(variants) || variants.length === 0 || Object.hasOwn(parameters, 'properties')) return parameters;
  const objects = variants.map((v: unknown) =>
    typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined,
  );
  const shaped = objects.map((v) => {
    const properties = v?.['properties'];
    const required = v?.['required'] ?? [];
    return typeof properties === 'object' &&
      properties !== null &&
      !Array.isArray(properties) &&
      Array.isArray(required)
      ? { properties: properties as Record<string, unknown>, required: required as unknown[] }
      : undefined;
  });
  if (shaped.some((v) => v === undefined)) return parameters;
  const all = shaped as { properties: Record<string, unknown>; required: unknown[] }[];
  const names = [...new Set(all.flatMap((v) => Object.keys(v.properties)))];
  const properties = Object.fromEntries(
    names.map((name) => [
      name,
      mergedProperty(all.flatMap((v) => (Object.hasOwn(v.properties, name) ? [v.properties[name]] : []))),
    ]),
  );
  const required = names.filter((name) => all.every((v) => v.required.includes(name)));
  return { type: 'object', properties, required };
}

/** One property as the variants give it: alike, kept; differing only in `enum`, their union; else an `anyOf`. */
function mergedProperty(schemas: readonly unknown[]): unknown {
  const distinct = [...new Map(schemas.map((x) => [JSON.stringify(x), x])).values()];
  if (distinct.length === 1) return distinct[0];
  const records = distinct.map((x) =>
    typeof x === 'object' && x !== null && !Array.isArray(x) ? (x as Record<string, unknown>) : undefined,
  );
  const enums = records.map((r) => r?.['enum']);
  const withoutEnum = (r: Record<string, unknown>): Record<string, unknown> =>
    Object.fromEntries(Object.entries(r).filter(([key]) => key !== 'enum'));
  const rests = records.map((r) => (r === undefined ? undefined : JSON.stringify(withoutEnum(r))));
  if (enums.every(Array.isArray) && rests.every((r) => r !== undefined && r === rests[0])) {
    const first = present(records[0], 'a variant schema with an enum');
    return { ...withoutEnum(first), enum: [...new Set(enums.flatMap((e) => e as unknown[]))] };
  }
  return { anyOf: distinct };
}

/** The chat request body (R1, R2b): the defaults, the messages, the harness's own fields. */
function chatRequestBody(
  props: ChatCompletionProps,
  messages: readonly unknown[],
  prefill: boolean,
): Record<string, unknown> {
  return {
    ...props.chatDefaults,
    model: props.endpoint.model,
    messages: [...messages, ...(prefill ? [{ role: 'assistant', content: props.toolCallStart }] : [])],
    max_tokens: props.request.maxTokens,
    ...(props.request.tools === undefined
      ? {}
      : { tools: props.toolParameters === 'flat' ? props.request.tools.map(flatTool) : props.request.tools }),
    ...(props.request.requireToolCall === true ? { tool_choice: 'required' } : {}),
    stream: true,
    stream_options: { include_usage: true },
    return_progress: true,
  };
}

export async function chatCompletion(props: ChatCompletionProps): Promise<ChatCompletion> {
  const thinking = thinkingOn(props.chatDefaults);
  const prefill = props.request.requireToolCall === true && !thinking;
  // R10, film-crew R35: images need a model whose catalogue entry pins an mmproj, sounds one that names serve.audio;
  // the refusal is data, before anything is read.
  const unsupported = mediaUnsupported(props);
  if (unsupported !== undefined) return unsupported;
  // R10, R35: a request with images or sounds reads its files first — each refusal data — the plain path staying
  // synchronous to its fetch, as every bound the caller arms assumes.
  let messages: unknown[];
  if (props.request.images === undefined && props.request.audio === undefined) {
    messages = props.request.messages.map(toOpenAi);
  } else {
    const withMedia = await messagesWithMedia(props);
    if (!Array.isArray(withMedia)) return withMedia;
    messages = withMedia;
  }
  const body = chatRequestBody(props, messages, prefill);
  const started = Date.now();
  // Ends the model server's request: when a bound passes, and — in the finally — whenever the call ends.
  const ended = new AbortController();
  let passed: 'queue' | 'idle' | undefined;
  const arm = (which: 'queue' | 'idle'): NodeJS.Timeout =>
    setTimeout(
      () => {
        passed = which;
        ended.abort(new Error(`the ${which} bound passed`));
      },
      // The queue bound counts from the call's start: what it waited for its model's server comes off it (idle-shutdown R2).
      // An entry's own bounds take their place (model-builds R25).
      which === 'queue'
        ? Math.max(0, (props.firstChunkBoundMs ?? CHAT_QUEUE_BOUND_MS) - (props.waitedMs ?? 0))
        : (props.idleBoundMs ?? CHAT_IDLE_BOUND_MS),
    );
  let timer = arm('queue');
  const signal = AbortSignal.any([
    ended.signal,
    ...(props.abandon === undefined ? [] : [props.abandon]),
    ...(props.requestClosed === undefined ? [] : [props.requestClosed]),
  ]);
  // Each chunk must come within the idle bound of the last: armed at the first, re-armed at every one.
  const reader = new StreamReader(
    started,
    props.onDelta,
    props.onProgress,
    () => {
      clearTimeout(timer);
      timer = arm('idle');
    },
    props.rawReplies === true,
  );
  const result = (response: ChatResponse): ChatCompletion => ({ response, stats: reader.stats() });
  const failed = (reason: ModelFailureReason, detail: string): ChatCompletion => result({ ok: false, reason, detail });
  const interrupted = (error: unknown, midBody: boolean): ChatCompletion => {
    const { reason, detail } = interruptedReason(props, passed, error, midBody);
    return failed(reason, detail);
  };
  try {
    let response: Response;
    try {
      response = await props.fetch(`${props.endpoint.baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${props.endpoint.apiKey}` },
        body: JSON.stringify(body),
        signal,
      });
    } catch (error) {
      return interrupted(error, false);
    }
    if (response.body === null)
      return failed(response.ok ? 'bad_response' : 'upstream_error', `HTTP ${String(response.status)} with no body`);
    const errorBody: Uint8Array[] = [];
    try {
      await readChatBody(response, reader, errorBody, () => {
        clearTimeout(timer);
        timer = arm('idle');
      });
    } catch (error) {
      // A stream can fail after its finish chunk (a chunk after it, a second usage chunk, the idle bound while
      // waiting for [DONE]): the transcript still records the finish reason it read (inspectable-logs R2).
      tellFinishReason(props, reader.finishReason, false);
      return bodyReadFailed(error, failed) ?? interrupted(error, true);
    }
    if (!response.ok)
      return failed(
        'upstream_error',
        `HTTP ${String(response.status)}: ${Buffer.concat(errorBody).toString('utf8').slice(0, 500)}`,
      );
    const answer = assemble(props.request, thinking, reader);
    tellFinishReason(props, reader.finishReason, answer.ok);
    return result(answer);
  } finally {
    clearTimeout(timer);
    // Whatever ended the call, the model server's request ends with it, freeing its slot (R2).
    ended.abort(new Error('the call ended'));
  }
}

/**
 * The stream's finish reason, to whoever asked: `onStreamFinishReason` whenever the finish chunk was read, the answer
 * ok or not (inspectable-logs R2); `onFinishReason` for an ok answer alone (openai-compatible-endpoint R12).
 */
function tellFinishReason(props: ChatCompletionProps, finishReason: string | null, ok: boolean): void {
  if (finishReason !== null) props.onStreamFinishReason?.(finishReason);
  // An ok answer had its chunk with a finish_reason: assemble refuses a stream without one.
  if (ok) props.onFinishReason?.(present(finishReason, 'the finish reason of an ok answer'));
}

/**
 * The bound of each prompt-store request: the queue bound, since the completion can wait for a slot behind the calls
 * already queued.
 */
const PROMPT_STORE_BOUND_MS = CHAT_QUEUE_BOUND_MS;

/** The text the prompt-store request is made of, tokenized with no special tokens: one token, one token out. */
export const PROMPT_STORE_TEXT = '.';

/** The detail of a prompt-store request ended because the daemon began to stop. */
export const STORE_ABANDONED = 'abandoned: the daemon is stopping';

export type PromptStoreResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: 'timeout' | 'unavailable' | 'upstream_error' | 'bad_response';
      readonly detail: string;
    };

export interface StoreIdlePromptsProps {
  readonly fetch: typeof fetch;
  readonly endpoint: ModelEndpoint;
  /** Aborted when the daemon begins to stop: the request ends at once, `unavailable` with STORE_ABANDONED. */
  readonly abandon: AbortSignal;
}

/**
 * Puts the prompts of a chat model server's idle slots into its host prompt store (`--cache-ram`), so that the next
 * request to land on an empty slot restores the shared prefix from there instead of computing it again (debt D44,
 * docs/plans/archive/prompt-prefix.md, amendment 2). llama.cpp 0.5.0 saves idle slots to the store only when a task starts
 * (`--cache-idle-slots`), and a request goes to the idle slot whose prompt shares the longest prefix with it (above
 * 10 % of the request), else the least recently used: with one prompt prefix per recipe, one agent after another all
 * take the same slot, which is never idle when a task starts, so the store stays empty. The first time two of them
 * call at once, the second lands on an empty slot and computes the whole prompt (about 1,900 tokens, 4.6 s on this
 * Mac), and the first waits in the same batch.
 *
 * This starts a task that shares no first token with any chat prompt: `/tokenize` gives the tokens of
 * PROMPT_STORE_TEXT without special tokens, and `/completion` gets them as a token array, to which llama.cpp adds no
 * BOS. A text prompt would begin with BOS on a model that adds one (Ministral 3), share it with the warm slot's
 * prompt — half of a two-token prompt, over the 10 % — and take that slot. Sharing nothing, the task goes to the
 * least recently used slot, an empty one while there is one, and the warm slot, idle, is saved. The answer says the
 * task ran, not what was saved. Expected failures come back as data (PRINCIPLES §11).
 */
export async function storeIdlePrompts(props: StoreIdlePromptsProps): Promise<PromptStoreResult> {
  const post = async (
    path: string,
    body: unknown,
  ): Promise<{ readonly ok: true; readonly text: string } | Extract<PromptStoreResult, { ok: false }>> => {
    let response: Response;
    const signal = withTimeout(PROMPT_STORE_BOUND_MS, props.abandon);
    try {
      response = await props.fetch(`${props.endpoint.baseUrl}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${props.endpoint.apiKey}` },
        body: JSON.stringify(body),
        signal,
      });
    } catch (error) {
      if (props.abandon.aborted) return { ok: false, reason: 'unavailable', detail: STORE_ABANDONED };
      const timedOut = error instanceof DOMException && error.name === 'TimeoutError';
      return {
        ok: false,
        reason: timedOut ? 'timeout' : 'unavailable',
        detail: timedOut
          ? `${path}: no response within ${String(PROMPT_STORE_BOUND_MS)} ms`
          : `${path}: ${(error as Error).message}`,
      };
    }
    const text = await bodyText(response, PROMPT_STORE_BOUND_MS, props.abandon);
    if (typeof text !== 'string')
      return props.abandon.aborted
        ? { ok: false, reason: 'unavailable', detail: STORE_ABANDONED }
        : { ...text, detail: `${path}: ${text.detail}` };
    if (!response.ok)
      return {
        ok: false,
        reason: 'upstream_error',
        detail: `${path}: HTTP ${String(response.status)}: ${text.slice(0, 500)}`,
      };
    return { ok: true, text };
  };
  const tokenized = await post('/tokenize', { content: PROMPT_STORE_TEXT });
  if (!tokenized.ok) return tokenized;
  let tokens: unknown;
  try {
    tokens = (JSON.parse(tokenized.text) as { tokens?: unknown }).tokens;
  } catch {
    return { ok: false, reason: 'bad_response', detail: `/tokenize: not JSON: ${tokenized.text.slice(0, 200)}` };
  }
  if (
    !Array.isArray(tokens) ||
    tokens.length === 0 ||
    !tokens.every((t) => Number.isInteger(t) && (t as number) >= 0)
  ) {
    return {
      ok: false,
      reason: 'bad_response',
      detail: `/tokenize: tokens is not a non-empty list of token ids: ${tokenized.text.slice(0, 200)}`,
    };
  }
  const completed = await post('/completion', { prompt: tokens, n_predict: 1 });
  return completed.ok ? { ok: true } : completed;
}

/** The ChatResponse of a complete stream, judged as the non-streamed answer to the same request is (R1, R2b). */
function assemble(request: ChatRequest, thinking: boolean, reader: StreamReader): ChatResponse {
  if (!reader.done) return { ok: false, reason: 'bad_response', detail: 'the stream ended before data: [DONE]' };
  if (reader.finishReason === null)
    return { ok: false, reason: 'bad_response', detail: 'the stream has no chunk with a finish_reason' };
  if (reader.usage === null) return { ok: false, reason: 'bad_response', detail: 'the stream has no usage chunk' };
  const raw = reader.toolCalls();
  if (typeof raw === 'string') return { ok: false, reason: 'bad_response', detail: raw };
  const toolCalls = parseToolCalls(raw);
  // A required call cut off by the token limit is not the model choosing text over a call, nor a malformed
  // call: say which it was. With the prefill the model is inside the call from its first token, so the cut
  // usually leaves partial arguments ("{\"text\":"), which parseToolCalls rejects. Without it — thinking on — the
  // whole budget can go to thinking (capture 2), and the detail says so (R9).
  if (
    request.requireToolCall === true &&
    reader.finishReason === 'length' &&
    (typeof toolCalls === 'string' || toolCalls.length === 0)
  ) {
    const limit = `the output reached the token limit (max_tokens ${String(request.maxTokens)})`;
    if (thinking && reader.lastPart === 'thinking')
      return {
        ok: false,
        reason: 'truncated',
        detail: `${limit} while thinking, before any tool call: ${reader.reasoning.slice(-200)}`,
      };
    const written = typeof toolCalls === 'string' ? toolCalls : reader.content;
    return { ok: false, reason: 'truncated', detail: `${limit} before a complete tool call: ${written.slice(0, 200)}` };
  }
  if (typeof toolCalls === 'string') return { ok: false, reason: 'bad_response', detail: toolCalls };
  return { ok: true, text: reader.content, toolCalls };
}

/** A chat turn in the OpenAI wire shape llama-server speaks. */
function toOpenAi(message: ChatMessage): unknown {
  switch (message.role) {
    case 'system':
    case 'user':
      return { role: message.role, content: message.content };
    case 'assistant':
      return {
        role: 'assistant',
        content: message.content,
        ...(message.toolCalls === undefined || message.toolCalls.length === 0
          ? {}
          : {
              tool_calls: message.toolCalls.map((c) => ({
                id: c.id,
                type: 'function',
                function: { name: c.name, arguments: JSON.stringify(c.arguments) },
              })),
            }),
      };
    case 'tool':
      return { role: 'tool', tool_call_id: message.toolCallId, content: message.content };
  }
}

/** parseToolCalls's own result, kept to one return shape (sonarjs/function-return-type); unwrapped below. */
type ToolCallsParseOutcome =
  { readonly ok: true; readonly value: ToolCall[] } | { readonly ok: false; readonly error: string };

function parseToolCallsOutcome(raw: unknown): ToolCallsParseOutcome {
  if (raw == null) return { ok: true, value: [] };
  if (!Array.isArray(raw))
    return { ok: false, error: `tool_calls is not an array: ${JSON.stringify(raw).slice(0, 200)}` };
  const calls: ToolCall[] = [];
  for (const call of raw) {
    const fn = (call as { function?: { name?: unknown; arguments?: unknown } } | null)?.function;
    const rawId = (call as { id?: unknown } | null)?.id;
    if (typeof fn?.name !== 'string' || typeof fn.arguments !== 'string') {
      return {
        ok: false,
        error: `tool call without a name and arguments string: ${JSON.stringify(call).slice(0, 200)}`,
      };
    }
    let args: unknown;
    try {
      args = JSON.parse(fn.arguments);
    } catch {
      return {
        ok: false,
        error: `tool call ${fn.name} has arguments that are not JSON: ${fn.arguments.slice(0, 200)}`,
      };
    }
    if (typeof args !== 'object' || args === null || Array.isArray(args)) {
      return {
        ok: false,
        error: `tool call ${fn.name} has arguments that are not an object: ${fn.arguments.slice(0, 200)}`,
      };
    }
    // A tool result answers its call by id, so a call without one cannot be answered.
    if (typeof rawId !== 'string' || rawId === '') return { ok: false, error: `tool call ${fn.name} has no id` };
    calls.push({ id: rawId, name: fn.name, arguments: args as Record<string, unknown> });
  }
  return { ok: true, value: calls };
}

/** The model's tool calls, arguments parsed; a description of the problem when they are malformed. */
function parseToolCalls(raw: unknown): ToolCall[] | string {
  const outcome = parseToolCallsOutcome(raw);
  return outcome.ok ? outcome.value : outcome.error;
}

export interface EmbeddingsProps {
  readonly fetch: typeof fetch;
  readonly endpoint: ModelEndpoint;
  /** The embedding model's catalogue entry: its query template and vector size. */
  readonly entry: EmbeddingModelEntry;
  readonly request: EmbedRequest;
  readonly timeoutMs: number;
  /** As ChatCompletionProps.abandon. */
  readonly abandon?: AbortSignal;
}

/**
 * The harness side of an agent's embedding call: llama-server's
 * OpenAI-compatible `/v1/embeddings`. A query is written with the model's
 * query template; documents are sent as they are. Expected failures come back
 * as data, like chat; a vector of the wrong size is a bad response.
 */
/**
 * embeddings's own per-item validation of the response's `data`, pulled out of embeddings to keep that function's
 * cognitive complexity down: each item's embedding is checked and placed at the server's own index (R1's "order by
 * it, not by position").
 */
function parseEmbeddingVectors(
  data: readonly unknown[],
  inputLength: number,
  dimensions: number,
): { readonly ok: true; readonly vectors: number[][] } | { readonly ok: false; readonly detail: string } {
  const vectors: number[][] = [];
  for (const [i, item] of data.entries()) {
    const { embedding, index } = (item ?? {}) as { embedding?: unknown; index?: unknown };
    if (!Array.isArray(embedding) || !embedding.every((x) => typeof x === 'number')) {
      return { ok: false, detail: `data[${String(i)}].embedding is not a list of numbers` };
    }
    if (embedding.length !== dimensions) {
      return {
        ok: false,
        detail: `data[${String(i)}].embedding has ${String(embedding.length)} dimensions, expected ${String(dimensions)}`,
      };
    }
    // The server says which input each vector belongs to; order by it, not by position.
    const at = typeof index === 'number' ? index : i;
    if (at < 0 || at >= inputLength || vectors[at] !== undefined)
      return { ok: false, detail: `data[${String(i)}].index ${String(index)} is out of place` };
    vectors[at] = embedding;
  }
  return { ok: true, vectors };
}

export async function embeddings(props: EmbeddingsProps): Promise<EmbedResponse> {
  const { entry, request } = props;
  const input = request.texts.map((t) =>
    request.purpose === 'query' ? entry.embed.queryTemplate.replace('{text}', t) : t,
  );
  let response: Response;
  try {
    response = await props.fetch(`${props.endpoint.baseUrl}/v1/embeddings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${props.endpoint.apiKey}` },
      body: JSON.stringify({ model: props.endpoint.model, input }),
      signal: callSignal(props.timeoutMs, props.abandon),
    });
  } catch (error) {
    if (props.abandon?.aborted === true) return { ok: false, reason: 'unavailable', detail: ABANDONED };
    const timedOut = error instanceof DOMException && error.name === 'TimeoutError';
    return {
      ok: false,
      reason: timedOut ? 'timeout' : 'unavailable',
      detail: timedOut ? `no response within ${String(props.timeoutMs)} ms` : (error as Error).message,
    };
  }
  const text = await bodyText(response, props.timeoutMs, props.abandon);
  if (typeof text !== 'string') return text;
  if (!response.ok)
    return { ok: false, reason: 'upstream_error', detail: `HTTP ${String(response.status)}: ${text.slice(0, 500)}` };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, reason: 'bad_response', detail: `not JSON: ${text.slice(0, 200)}` };
  }
  const data = (parsed as { data?: unknown }).data;
  if (!Array.isArray(data) || data.length !== input.length) {
    return {
      ok: false,
      reason: 'bad_response',
      detail: `expected ${String(input.length)} embeddings in data: ${text.slice(0, 200)}`,
    };
  }
  const vectors = parseEmbeddingVectors(data, input.length, entry.embed.dimensions);
  return vectors.ok
    ? { ok: true, vectors: vectors.vectors }
    : { ok: false, reason: 'bad_response', detail: vectors.detail };
}
