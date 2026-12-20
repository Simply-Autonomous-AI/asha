// The one fake `AgentContext` of Chat's tests (docs/plans/chat.md; part 3 tasks, T5a): what a route or the answering loop
// is given, with the members Chat uses (`post`, `eraseThread`, `saveState`, `streamChat`, `tools`, `prompt`, `maxTokens`,
// `contextSize`) recording each call and answering as the test says, and every other member refusing, naming itself, so
// that a use of one Chat does not need fails the test with a sentence instead of an undefined.

import { AgentTools, NO_JOBS, channelFileProblem, type AgentContext } from '../../src/agent-sdk/index.js';
import type { StreamedChat } from '../../src/agent-sdk/stream-chat.js';
import type { ChatRequest, ConversationMessage, PostRequest } from '../../src/shared/protocol.js';
import { RecordingAgentLog } from './fakes.js';

/** A member Chat does not use: it rejects, naming itself. */
const unused = (name: string) => (): Promise<never> =>
  Promise.reject(new Error(`not used: Chat never calls context.${name}`));

/** One call of `streamChat`: the request, and what was told of the text as it came, in order. */
interface StreamCall {
  readonly request: ChatRequest;
  readonly told: string[];
  readonly signal: AbortSignal;
}

/** What a test says about the context it builds; each has an answer a Chat test needs when it says nothing. */
export interface ChatContextOptions {
  /** The model's answer to each call of `streamChat`, in order; the last is used again. By default the words `ok`. */
  readonly answers?: readonly ((call: StreamCall) => Promise<StreamedChat> | StreamedChat)[];
  /** What `saveState` does: resolves unless the test gives another. */
  readonly saveState?: () => Promise<void>;
  /** What `eraseThread` does: resolves unless the test gives another. */
  readonly eraseThread?: (user: string, thread: string) => Promise<void>;
  readonly prompt?: string;
  readonly maxTokens?: number;
  /** The model's window; Chat's loop refuses a context with none or a small one (T18's `ioOf`). */
  readonly contextSize?: number;
  readonly tools?: AgentTools;
}

/** The context and everything that was done with it, in the order it was done. */
export interface ChatContext {
  readonly context: AgentContext;
  readonly posts: PostRequest[];
  readonly erased: { readonly user: string; readonly thread: string }[];
  readonly saves: number[];
  readonly streams: StreamCall[];
  readonly log: RecordingAgentLog;
}

/** The window Chat's loop is built for: a model of 128k tokens. */
export const DEFAULT_CONTEXT_SIZE = 131_072;
const DEFAULT_MAX_TOKENS = 4_096;

/** A model's answer that is only its words. */
export const reply = (text: string): StreamedChat => ({ ok: true, text, toolCalls: [] });

/** A posted message as the channel answers it. */
const posted = (request: PostRequest): ConversationMessage => ({
  id: 'p1',
  channel: 'main',
  conversation: request.conversation ?? 'c1',
  user: 'alice',
  from: 'chat-1',
  to: null,
  kind: request.kind,
  text: request.text,
  at: '2026-12-16T10:00:00.000Z',
});

export function chatContext(options: ChatContextOptions = {}): ChatContext {
  const posts: PostRequest[] = [];
  const erased: { user: string; thread: string }[] = [];
  const saves: number[] = [];
  const streams: StreamCall[] = [];
  const log = new RecordingAgentLog();
  const answers = options.answers ?? [() => reply('ok')];
  const context: AgentContext = {
    handle: 'chat-1',
    channel: 'main',
    run: '0123abcd',
    prompt: options.prompt ?? 'You are Chat.',
    guidance: [],
    model: new Proxy({}, { get: (_target, name) => unused(`model.${String(name)}`) }) as AgentContext['model'],
    post: (request) => {
      posts.push(request);
      return Promise.resolve(posted(request));
    },
    saveState: () => {
      saves.push(saves.length + 1);
      return (options.saveState ?? (() => Promise.resolve()))();
    },
    eraseThread: (user, thread) => {
      erased.push({ user, thread });
      return (options.eraseThread ?? (() => Promise.resolve()))(user, thread);
    },
    streamChat: async (request, onText, signal) => {
      const call: StreamCall = { request, told: [], signal };
      streams.push(call);
      const answer = answers[Math.min(streams.length - 1, answers.length - 1)];
      if (answer === undefined) throw new Error('chatContext: no answer for streamChat');
      const result = await answer(call);
      // The text is told as the model writes it: here, whole, once, before the call answers.
      if (result.ok && result.text !== '') {
        call.told.push(result.text);
        onText(result.text);
      }
      return result;
    },
    continueWith: unused('continueWith'),
    replyWithFiles: unused('replyWithFiles'),
    launchAgent: unused('launchAgent'),
    size: unused('size'),
    space: unused('space'),
    resume: unused('resume'),
    consult: unused('consult'),
    answerCall: unused('answerCall'),
    roster: unused('roster'),
    jobs: NO_JOBS,
    nestedCalls: false,
    noPass: false,
    singleConsult: false,
    maxTokens: options.maxTokens ?? DEFAULT_MAX_TOKENS,
    contextSize: options.contextSize ?? DEFAULT_CONTEXT_SIZE,
    modules: [],
    log,
    tools:
      options.tools ??
      new AgentTools({
        selected: [],
        available: new Map(),
        log,
        channelFileProblem: (path) => channelFileProblem(null, path),
      }),
    background: () => undefined,
  };
  return { context, posts, erased, saves, streams, log };
}
