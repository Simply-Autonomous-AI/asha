// One OpenAI chat completion, served (docs/plans/archive/openai-compatible-endpoint.md R13, R14, R19, R20; the web plan
// cloud-connect-inference.md R40): the body read against the caller's bounds, the call made, and the answer written as
// `chat.completion` or streamed as `chat.completion.chunk` events, with keep-alives while the call waits for a slot or
// its model's start. The agent route (`POST /agent/v1/chat/completions`) and Cloud Connect 6's relayed requests both
// call it, so the two cannot drift; each gives its own call and its own answer.

import type { ChatCall } from '../agents/index.js';
import type { Logger } from '../log.js';
import type { CallOutput } from './index.js';
import {
  CompletionStream,
  FAILURE_STATUS,
  completionBody,
  completionId,
  errorBody,
  finishReasonOf,
  parseOpenAiChat,
  usageOf,
  type ChatBounds,
  type CompletionSink,
} from './openai.js';

/**
 * How often a streamed chat completion that waits for a slot or its model's start writes a keep-alive comment
 * (docs/plans/archive/openai-compatible-endpoint.md R20: the owner's record `coding-agent-slot-wait`, (a), "say every 10
 * seconds").
 */
const CHAT_WAIT_KEEP_ALIVE_MS = 10_000;

/** The caller's bounds, as openai.ts declares them: one type, so the agent route and a relayed request cannot drift. */
export type { ChatBounds } from './openai.js';

/** Makes the chat: the gateway body, the caller's hang-up, each output while it streams, and the reasoning dropped. */
export type ChatCaller = (
  body: Readonly<Record<string, unknown>>,
  closed: AbortSignal,
  onOutput: ((output: CallOutput, call: string) => void) | undefined,
  reasoningDropped: number,
) => Promise<ChatCall>;

/** Where the answer goes: a whole JSON answer, or a stream through the CompletionSink's head, writes and end. */
export interface ChatAnswer extends CompletionSink {
  json(status: number, body: unknown, headers?: Readonly<Record<string, string>>): void;
}

/** What `serveChatCompletion` needs besides the call and the answer. */
export interface ServeProps {
  readonly logger: Logger;
  /** The time, in ms since the epoch: `created` is its whole seconds. */
  readonly now: () => number;
  /** Runs `tick` every `ms` until the returned stop is called: `setInterval` in the daemon, a fake clock in tests. */
  readonly every: (ms: number, tick: () => void) => () => void;
}

/** The daemon's `every`: a real interval. */
export function intervalEvery(ms: number, tick: () => void): () => void {
  const timer = setInterval(tick, ms);
  return () => {
    clearInterval(timer);
  };
}

/**
 * Serves one chat completion. `body` is the request's parsed JSON; a body outside the subset throws
 * `OpenAiRequestInvalid` before the call is made. `closed` aborts when the caller hangs up, and ends the waits' timer.
 */
export async function serveChatCompletion(
  props: ServeProps,
  call: ChatCaller,
  bounds: ChatBounds,
  body: unknown,
  answer: ChatAnswer,
  closed: AbortSignal,
): Promise<void> {
  const chat = parseOpenAiChat(body, bounds);
  const created = Math.floor(props.now() / 1000);
  const stream = chat.stream ? new CompletionStream(answer, bounds.model, created) : undefined;
  /** While a streamed call waits for a slot or its model's start, a keep-alive on a timer (R20). */
  let stopWaiting: (() => void) | undefined;
  const waited = (): void => {
    stopWaiting?.();
    stopWaiting = undefined;
  };
  // The caller hanging up ends the wait's timer whatever stopped the call.
  closed.addEventListener('abort', waited, { once: true });
  try {
    const done = await call(
      chat.body,
      closed,
      stream === undefined
        ? undefined
        : (output, callId) => {
            if (output.part === 'begin') {
              // Every check has passed: the head now, and the wait's keep-alives until the model begins (R20).
              stream.begin();
              stopWaiting = props.every(CHAT_WAIT_KEEP_ALIVE_MS, () => {
                stream.keepAlive();
              });
              return;
            }
            // The model has begun: from now on its own signals keep the call alive, never the timer.
            waited();
            if (output.part === 'progress') stream.keepAlive();
            else stream.delta(output, callId);
          },
      chat.reasoningDropped,
    );
    waited();
    // Logged once the call has taken the request (parseChatRequest refuses a bad one by throwing, D332): always, since
    // the answer can say it only when it carries usage.
    if (chat.maxTokensAsked !== undefined)
      props.logger.info('model.max_tokens_lowered', {
        model: bounds.model,
        asked: chat.maxTokensAsked,
        served: bounds.maxTokens,
      });
    finish(props, bounds, created, answer, stream, done, chat.includeUsage, chat.maxTokensAsked !== undefined);
  } finally {
    waited();
  }
}

/** The answer once the call is done: the completion, the stream's last chunks, or the failure (R13, R14, R19). */
function finish(
  props: ServeProps,
  bounds: ChatBounds,
  created: number,
  answer: ChatAnswer,
  stream: CompletionStream | undefined,
  done: ChatCall,
  includeUsage: boolean,
  lowered: boolean,
): void {
  const { response } = done;
  /** A failure: a status and OpenAI's error before the stream's head, one error event after it (R14). */
  const failed = (code: string, detail: string, status: number): void => {
    if (stream?.started === true) stream.fail(code, detail, status);
    // The gateway's bounds have already waited: a stock client's own retry would wait, and pay, again.
    else answer.json(status, errorBody(status, code, detail), { 'x-should-retry': 'false' });
  };
  if (!response.ok) {
    failed(response.reason, response.detail, FAILURE_STATUS[response.reason]);
    return;
  }
  const finishReason = finishReasonOf(done.finishReason, response.toolCalls);
  const counted = usageOf(done.stats);
  // A max_tokens served lower than asked is said beside the counts whenever the answer carries usage (D332); the log
  // line above says it in every case.
  const usage = counted !== undefined && lowered ? { ...counted, max_tokens_served: bounds.maxTokens } : counted;
  if (stream === undefined) {
    const identity = { id: completionId(done.call), created, model: bounds.model };
    answer.json(200, completionBody(identity, response, finishReason, usage));
  } else if (stream.matches(response.text)) {
    stream.finish(done.call, response, finishReason, includeUsage ? usage : undefined);
  } else {
    // A provider's module streamed deltas that differ from its result (R19): the caller never takes the stream whole.
    props.logger.error('model.chat_stream_mismatch', {
      model: bounds.model,
      streamedLength: stream.streamedLength,
      answerLength: response.text.length,
      error: new Error("the text streamed differs from the answer's text"),
    });
    failed('bad_response', "the text streamed differs from the answer's text", FAILURE_STATUS.bad_response);
  }
}
