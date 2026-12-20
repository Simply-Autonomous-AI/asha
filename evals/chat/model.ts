// How the comparison calls a model (docs/plans/chat.md 6.2; R87, R176; PRINCIPLES 13): the answering loop's streaming model call
// (`AnswerIo.chat`) made through the daemon's own gateway, `chatCompletion`, against a model server the machine started. The
// gateway builds the request body, reads the stream, and keeps the entry's own bounds on the first chunk and between chunks;
// this file only turns its answer into the loop's form (`StreamedChat`) and keeps the bytes sent.
//
// Sampling is the recipe's own, with the answer's seed in it (R176 item 1): the entry's defaults, the recipe's over them,
// then `seed`, which `chatRequestBody` spreads into the body llama-server reads. The body of every request is kept exactly as
// it was sent (the gateway is given a fetch that remembers it), so that a digest of the first request of each answer, and
// the whole first request of each model, can be recorded and checked against the file (PRINCIPLES 14).
//
// A stop (the loop's signal) ends the call as the product's streaming call ends: with the words told so far, `stopped`.

import type { AnswerIo } from '../../images/chat/src/answer.js';
import type { StreamedChat } from '../../src/agent-sdk/stream-chat.js';
import type { ChatModelEntry } from '../../src/daemon/definitions/index.js';
import { chatCompletion } from '../../src/daemon/model-gateway/index.js';
import type { ModelEndpoint } from '../../src/daemon/model-server/index.js';
import type { ChatRecipe } from './play.js';

export interface ModelProps {
  readonly fetch: typeof fetch;
  readonly endpoint: ModelEndpoint;
  /** The catalogue entry's sampling, tool-call start, tool-parameter form and its serve bounds. */
  readonly entry: Pick<ChatModelEntry, 'chat' | 'toolCallStart' | 'toolParameters' | 'serve'>;
  readonly recipe: Pick<ChatRecipe, 'chat'>;
}

/** One answer's model: the call the loop makes, and the bodies it sent. */
export interface ModelCalls {
  readonly chat: AnswerIo['chat'];
  /** Every request body sent, in order, exactly as sent. */
  bodies(): readonly string[];
  /** The first request body of the answer; throws when none was sent. */
  firstBody(): string;
}

/** The sampling of an answer: the entry's defaults, the recipe's over them, and the answer's own seed over both. */
export function sampling(
  entry: Pick<ChatModelEntry, 'chat'>,
  recipe: Pick<ChatRecipe, 'chat'>,
  seed: number,
): Readonly<Record<string, unknown>> {
  return { ...entry.chat, ...recipe.chat, seed };
}

/** The model of one answer, whose seed is `seed`. */
export function modelChat(props: ModelProps, seed: number): ModelCalls {
  const bodies: string[] = [];
  const keeping: typeof fetch = (input, init) => {
    // The gateway sends `JSON.stringify` of its body, always. A throw here reaches the loop as an `unavailable` answer
    // that says what it was, and so voids the answer in the open instead of recording a digest of nothing.
    if (typeof init?.body !== 'string')
      throw new TypeError(`the gateway sent a request body that is not a string (${typeof init?.body})`);
    bodies.push(init.body);
    return props.fetch(input, init);
  };
  const { serve } = props.entry;
  const chat: AnswerIo['chat'] = async (request, onText, signal): Promise<StreamedChat> => {
    let told = '';
    let finishReason: string | undefined;
    const { response } = await chatCompletion({
      fetch: keeping,
      endpoint: props.endpoint,
      hasMmproj: false,
      hasAudio: false,
      chatDefaults: sampling(props.entry, props.recipe, seed),
      toolCallStart: props.entry.toolCallStart,
      ...(props.entry.toolParameters === undefined ? {} : { toolParameters: props.entry.toolParameters }),
      request,
      onDelta: (delta) => {
        if (delta.part !== 'text') return;
        told += delta.text;
        onText(delta.text);
      },
      onFinishReason: (reason) => {
        finishReason = reason;
      },
      requestClosed: signal,
      ...(serve.firstChunkBoundMs === undefined ? {} : { firstChunkBoundMs: serve.firstChunkBoundMs }),
      ...(serve.idleBoundMs === undefined ? {} : { idleBoundMs: serve.idleBoundMs }),
    });
    // The loop's stop closed the request, which the gateway answers as a timeout: here it is the stop's own ending.
    if (signal.aborted) return { ok: true, text: told, toolCalls: [], stopped: true };
    if (!response.ok) return { ok: false, reason: response.reason, detail: response.detail };
    return {
      ok: true,
      text: response.text,
      toolCalls: response.toolCalls,
      ...(finishReason === undefined ? {} : { finishReason }),
    };
  };
  return {
    chat,
    bodies: () => [...bodies],
    firstBody: () => {
      const first = bodies[0];
      if (first === undefined) throw new Error('the answer sent no request to the model server');
      return first;
    },
  };
}
