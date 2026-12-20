// TEST-ONLY IMAGE — never shipped (see ../Dockerfile). The scripted twin of Chat's image (docs/plans/chat.md; part 3 tasks,
// T20; R78, R174): Chat's own agent, run with a scripted model and a scripted search. What it runs is Chat's: the answering
// loop (`answer`, images/chat/src/answer.ts), the store and live replies (`chatDeps`, run.ts), and the REST routes (`api`,
// api.ts), all imported from the Chat image, which this image `includes` (image.json) so that the build stages them beside
// it. What it replaces is the two things that cost something: the model (`context.streamChat`) and the tools' search and
// read (`context.tools`), by script.ts's. It reads no environment variable for them, so a stage that starts it is certain
// to run the script: there is nothing that could be set to make it call a model.
//
// Run as `erase-user --channel <c> --user <u>` it is Chat's own erase mode, unchanged (`runChat`): no model, no channel.
//
// Loads under `node --experimental-strip-types`: no enum, no parameter property.

import {
  AgentTelemetry,
  exitOnFailure,
  HarnessClient,
  createHarnessFetch,
  harnessHttpAgent,
  JsonLinesAgentLog,
  nodeAgentProcess,
  readAgentEnvironment,
  readImageManifest,
  REPLY_WITH_FILES_TIMEOUT_MS,
  serveAgent,
  type AgentContext,
  type DeliveryHandler,
} from '../../../src/agent-sdk/index.js';
import { AGENT_CHAT_TIMEOUT_MS, AGENT_DRAIN_MS, type ConversationMessage } from '../../../src/shared/protocol.js';
import { WINDOW_RESERVE_TOKENS, answer, type AnswerDeps, type AnswerIo } from '../../chat/src/answer.js';
import { api } from '../../chat/src/api.js';
import { chatDeps, runChat, type ChatOptions } from '../../chat/src/run.js';
import { script, type Script, type Source } from './script.js';

/**
 * The window the twin tells the loop its model has, in tokens: the one Chat's own recipe is served at, the `serve.contextSize`
 * of the one rung of the ladder it names (ladders/chat.json: catalogue/qwen3.8-27b-q4_k_m.json, R263), because the loop sizes the history it sends by it, so which turns
 * are left out of a long chat, and where it is too large to go on, are then the real ones. The scripted member has no model, so
 * the SDK gives its context no `contextSize` (which `ioOf` needs); the twin supplies this one, and a test reads the recipe's
 * from where the daemon takes it (tests/unit/suite-app-chat-tree.test.ts), so that a change of Chat's model moves this too.
 */
export const TWIN_CONTEXT_SIZE = 98_304;
/** Where the mode word stands in `process.argv`: after node and the script. */
const MODE_ARGUMENT = 2;
/** The SDK's bound on a request that is not a wait, a start or a collect (R32: `requestTimeoutMs`). */
const REQUEST_TIMEOUT_MS = 10_000;
/** How long the channel's stream may be silent: the other images' figure. */
const STREAM_IDLE_TIMEOUT_MS = 45_000;

/** Whose a delivery's message is, as the script's log line names it: the conversation's id and the chat's, or null for a message with no chat. */
export function sourceOf(message: ConversationMessage): Source {
  return { conversation: message.conversation, chat: message.thread ?? null };
}

/**
 * One delivery's means for the loop: the script's model, told whose delivery it is, and its tools, and the context's post,
 * erase, prompt and token budget, with the twin's window. Refused, as `ioOf` refuses a model, unless the window holds
 * `maxTokens` and what the loop keeps.
 */
export function twinIo(context: AgentContext, scripted: Script, source: Source): AnswerIo {
  const { maxTokens } = context;
  if (TWIN_CONTEXT_SIZE < maxTokens + WINDOW_RESERVE_TOKENS)
    throw new RangeError(
      `the twin's window of ${String(TWIN_CONTEXT_SIZE)} tokens cannot hold maxTokens ${String(maxTokens)} and the ${String(WINDOW_RESERVE_TOKENS)} the loop keeps besides`,
    );
  return {
    chat: scripted.chatFor(source),
    tools: scripted.tools,
    post: context.post,
    erase: context.eraseThread,
    save: context.saveState,
    prompt: context.prompt,
    maxTokens,
    contextSize: TWIN_CONTEXT_SIZE,
  };
}

/** The agent's handler: each delivery answered by Chat's own loop, with the twin's means. */
export function twinHandler(deps: AnswerDeps, scripted: Script): DeliveryHandler {
  return (delivery, context) => answer(delivery.message, twinIo(context, scripted, sourceOf(delivery.message)), deps);
}

/**
 * Waits `ms` milliseconds or until `signal` aborts: true when the time passed, false when the signal ended the wait, at once
 * when it had already. The script's slow reply waits through it, and a person's stop ends the wait.
 */
export function pause(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const ended = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', ended);
      resolve(true);
    }, ms);
    signal.addEventListener('abort', ended, { once: true });
  });
}

/** The twin over `options.workspace`, or Chat's erase mode when the process was started as `erase-user …`. */
export async function runTwin(options: ChatOptions): Promise<void> {
  if (process.argv[MODE_ARGUMENT] === 'erase-user') {
    await runChat(options);
    return;
  }
  await serveTwin(options.workspace);
}

/**
 * Chat's `runAgent` with the script for the model: the same client and bounds, the same routes, a handler of the twin's.
 *
 * It is a copy, not a call of a seam in Chat's run.ts, on purpose (R232): `runAgent` is private to Chat's run.ts, and
 * images/chat/ is the answering loop's, whose files the twin changes none of, so a `serve(handler)` there would be a change to
 * the loop made from here, and unreviewed with it. Until the loop's owner makes that seam, the copy is held by a test
 * (tests/unit/suite-app-chat.test.ts): this function's text is `runAgent`'s but for the one line that names the handler, and
 * the constants above are Chat's, so that a change to Chat's serving fails there and is made here by hand.
 */
async function serveTwin(workspace: string): Promise<void> {
  const environment = readAgentEnvironment(process.env);
  const telemetry = AgentTelemetry.forHarness(environment, (line) => process.stdout.write(`${line}\n`));
  const log = new JsonLinesAgentLog({ write: (line) => process.stdout.write(line), clock: () => new Date() });
  const client = new HarnessClient({
    environment,
    chatTimeoutMs: AGENT_CHAT_TIMEOUT_MS,
    requestTimeoutMs: REQUEST_TIMEOUT_MS,
    filesRequestTimeoutMs: REPLY_WITH_FILES_TIMEOUT_MS,
    streamIdleTimeoutMs: STREAM_IDLE_TIMEOUT_MS,
    // node:http, not Node's fetch, whose own 300 s header and body bounds would cut a long wait (http-fetch.ts).
    fetch: createHarnessFetch(harnessHttpAgent(), log),
    telemetry,
  });
  await exitOnFailure(
    async () => {
      await serveAgent({
        client,
        telemetry,
        name: 'chat',
        handler: twinHandler(chatDeps(workspace, log), script({ wait: pause, log })),
        process: nodeAgentProcess(process),
        imageTools: { manifest: await readImageManifest(new URL('../image.json', import.meta.url)), handlers: {} },
        workspace,
        channelSpace: null,
        log,
        drainMs: AGENT_DRAIN_MS,
        api,
      });
    },
    nodeAgentProcess(process),
    (error) => {
      console.error('failed', error);
    },
  );
}
