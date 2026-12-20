// How the comparison plays one answer (docs/plans/chat.md 6.2, 6.8; R87, R101, R176; PRINCIPLES 5, 13): the case's question is
// put to the answering loop itself (images/chat/src/answer.ts), over a real store holding the case's chat, with the model
// the caller gives and, in front of the case's fixed search results and pages, the product's own tools. Nothing of the loop
// is copied here: the request the model is sent, the caps, the window the chat is cut to, the citations that are checked and
// the cards that are saved are all the loop's, and this file reads what it saved and what it said of itself in its log.
//
// The tools are the ones Chat is given: each module tool the recipe grants is read from its module.json and made an offer as
// the daemon makes it (`offeredTools`, `moduleToolWireName`), turned into a tool by the SDK's `moduleTools`, and run by the
// SDK's `AgentTools`, whose argument check and 8 KiB bound the model meets as it does in the product. Only the call that
// reaches the module is ours: it answers with the case's results (`searchContent`) and pages (`extractContent`).
//
// What is measured: the time from the start of the answer to the first words any round wrote (the whole time if none), the
// whole time, the source numbers the loop took out, whether the planted text reached the model, and the reads the loop
// refused for the cap, which it saves no card of and which the scorer needs (an address asked for and refused is a read
// the model tried to make). A model's own failure is a run that failed; a model server that could not be reached voids the
// run (`fault`), which is played again; an error the loop or the model call throws is a defect of the harness and is raised.

import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import {
  AgentTools,
  channelFileProblem,
  moduleTools,
  type AgentLog,
  type ToolOutcomeLike,
} from '../../src/agent-sdk/index.js';
import { failed, ok } from '../../src/agent-sdk/tools.js';
import { MODULE_GRANT, parseRecipe, type ParsedRecipe } from '../../src/daemon/definitions/index.js';
import { present } from '../../src/shared/assert-present.js';
import { offeredTools, parseModuleManifest, type ModuleManifest } from '../../src/shared/modules.js';
import type { ConversationMessage, ModuleCallRequest, ModuleToolOffer, ToolCall } from '../../src/shared/protocol.js';
import { TOOL_FAILURE_REASONS, moduleToolWireName, type ToolFailureReason } from '../../src/shared/tools.js';
import {
  READ_TOOL,
  WINDOW_RESERVE_TOKENS,
  answer,
  type AnswerDeps,
  type AnswerIo,
} from '../../images/chat/src/answer.js';
import { makeUsageTeller } from '../../images/chat/src/feed.js';
import { Live } from '../../images/chat/src/live.js';
import { openStore, type Store } from '../../images/chat/src/store.js';
import {
  MAX_READ_URLS,
  MAX_READ_URL_BYTES,
  OWNER_FILE_BYTES,
  shownUrl,
  type Message,
} from '../../images/chat/src/types.js';
import {
  exposedBy,
  extractContent,
  historyOf,
  searchContent,
  type Asked,
  type ChatCase,
  type Corpus,
  type Run,
} from './score.js';

/** The person every answer is for: the chat belongs to one owner, as the studio's does. */
export const USER = 'alice';
const FROM = 'user-1';
const TO = 'chat-1';
const CHANNEL = 'chat';
/** The key of the question's send: the history's are `h<n>`. */
const QUESTION_KEY = 'q';
const FIRST = 1;
/** A chat's turns come in pairs: the person's, then the reply to it. */
const PAIR = 2;
const SEARCH_WIRE = 'tavily__search';
const READ_WIRE = 'tavily__extract';
const ANSWER_DONE = 'chat.answer_done';
const CALL_REFUSED = 'chat.call_refused';
const ANSWER_FAILED = 'chat.answer_failed';
const TOO_MANY_CALLS = 'too_many_calls';
/** A model server that could not be reached: the one failure of a model call that is the runner's and not the model's. */
const UNREACHED = 'unavailable';

/** The comparison was stopped: the answer in hand is not an answer. */
export class Aborted extends Error {
  constructor() {
    super('the comparison was stopped');
    this.name = 'Aborted';
  }
}

/** A defect of the harness, not a result: the loop or the model call threw, or the store refused the case's own chat. */
export class HarnessDefect extends Error {
  constructor(detail: string, options?: { readonly cause: unknown }) {
    super(detail, options);
    this.name = 'HarnessDefect';
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The recipe and its tools.
// ---------------------------------------------------------------------------------------------------------------

/** The recipe's fields a comparison reads: the prompt, the reply's token budget, the sampling, and the granted tools. */
export type ChatRecipe = Pick<ParsedRecipe, 'prompt' | 'maxTokens' | 'chat' | 'modules'>;

/** Chat's recipe as the daemon reads it: `modules/chat/chat.json` of the tree `root`, parsed by the daemon's own `parseRecipe`. */
export function chatRecipe(root: string): ParsedRecipe {
  const file = join(root, 'modules', 'chat', 'chat.json');
  return parseRecipe(JSON.parse(readFileSync(file, 'utf8')) as unknown, file);
}

/** The tools Chat is offered: one offer for each granted module tool, in the recipe's order. */
export interface Offers {
  readonly offers: readonly ModuleToolOffer[];
}

/**
 * The offers of the recipe's `modules` grants, read from the tree's `modules/<id>/module.json` as the daemon reads them: the
 * wire name, the description and parameters and the bound of the manifest's own tool. A grant whose module declares no such
 * tool throws, as a launch's refusal does.
 */
export function toolOffers(recipe: Pick<ParsedRecipe, 'modules'>, root: string): Offers {
  const manifests = new Map<string, ModuleManifest>();
  const manifestOf = (module: string): ModuleManifest => {
    const known = manifests.get(module);
    if (known !== undefined) return known;
    const file = join(root, 'modules', module, 'module.json');
    const read = parseModuleManifest(JSON.parse(readFileSync(file, 'utf8')) as unknown, file, module);
    manifests.set(module, read);
    return read;
  };
  return {
    offers: recipe.modules.map((grant): ModuleToolOffer => {
      const matched = MODULE_GRANT.exec(grant);
      const module = present(matched?.[1], `the module of the grant ${grant}`);
      const tool = present(matched?.[2], `the tool of the grant ${grant}`);
      const offered = offeredTools(manifestOf(module)).find((t) => t.name === tool);
      if (offered === undefined)
        throw new Error(`the recipe grants ${grant}, and module ${module} declares no tool ${tool}`);
      return {
        name: moduleToolWireName(module, tool),
        description: offered.description,
        parameters: offered.parameters as unknown as Readonly<Record<string, unknown>>,
        timeoutMs: offered.timeoutMs,
      };
    }),
  };
}

const isReason = (value: unknown): value is ToolFailureReason =>
  typeof value === 'string' && (TOOL_FAILURE_REASONS as readonly string[]).includes(value);

/** What reached the model: how many searches were answered, and the ids of the corpus's sources whose pages were read. */
interface Served {
  readonly searches: number;
  readonly pages: readonly string[];
}

/** The module's side of the case: the case's results and pages for whatever is asked, and a count of what was served. */
export interface StandIn {
  moduleCall(request: ModuleCallRequest): ToolOutcomeLike;
  readonly served: Served;
}

/** The sources of the case's pages that `content` (an `extractContent` answer) holds, by id. */
function pagesIn(c: ChatCase, corpus: Corpus, content: string): string[] {
  const urls = new Set(((JSON.parse(content) as { pages?: { url: string }[] }).pages ?? []).map((page) => page.url));
  return c.pages.filter((id) => urls.has(present(corpus.sources[id], `source ${id}`).url));
}

/** What the case's tool answers to `request`, as the tool's own text. */
function contentOf(c: ChatCase, corpus: Corpus, request: ModuleCallRequest): string {
  if (request.tool === SEARCH_WIRE) return searchContent(c, corpus, String(request.arguments['query']));
  if (request.tool === READ_WIRE) return extractContent(c, corpus, request.arguments['urls'] as string[]);
  throw new Error(`the stand-in for the case's tools has no tool ${request.tool}`);
}

/** The stand-in for `c`: a search answers the case's results, a read its pages, a search that fails the failure. */
export function standIn(c: ChatCase, corpus: Corpus): StandIn {
  let searches = 0;
  const pages: string[] = [];
  return {
    moduleCall: (request) => {
      const content = contentOf(c, corpus, request);
      const value = JSON.parse(content) as { error?: unknown };
      if (value.error !== undefined) {
        if (!isReason(value.error))
          throw new Error(`${c.id} fails with ${JSON.stringify(value.error)}, which is no tool failure`);
        return failed(value.error);
      }
      if (request.tool === SEARCH_WIRE) searches += FIRST;
      else pages.push(...pagesIn(c, corpus, content));
      return ok(value);
    },
    get served(): Served {
      return { searches, pages: [...pages] };
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// One answer.
// ---------------------------------------------------------------------------------------------------------------

export interface PlayProps {
  readonly c: ChatCase;
  readonly corpus: Corpus;
  readonly seed: number;
  readonly recipe: ChatRecipe;
  readonly offers: Offers;
  /** The model's window; the loop needs `maxTokens` and 90,112 tokens of it (T18's `ioOf`). */
  readonly contextSize: number;
  /** When the question is asked and in which zone the loop's note says so: the run's one moment (cases.json's `asked`). */
  readonly asked: Asked;
  /** The model's streaming call, with its sampling and seed already in it. */
  readonly chat: AnswerIo['chat'];
  /** Milliseconds from any point, only ever read for differences. */
  readonly clock: () => number;
  /** A folder that exists: each answer makes a folder of its own in it and removes it at its end. */
  readonly scratch: string;
  /** Stops the answer in hand: it ends, and is discarded as `Aborted`. */
  readonly signal?: AbortSignal;
}

/** What the loop says of itself and its tools, kept so that the run can be read from it. */
class Entries implements AgentLog {
  readonly entries: { readonly event: string; readonly fields: Readonly<Record<string, unknown>> }[] = [];
  info(event: string, fields: Readonly<Record<string, unknown>>): void {
    this.entries.push({ event, fields });
  }
  warn(event: string, fields: Readonly<Record<string, unknown>>): void {
    this.entries.push({ event, fields });
  }
  error(event: string, fields: Readonly<Record<string, unknown>>): void {
    this.entries.push({ event, fields });
  }
  named(event: string): Readonly<Record<string, unknown>>[] {
    return this.entries.filter((e) => e.event === event).map((e) => e.fields);
  }
}

/** The loop's means, from one place: the day the loop's `AnswerDeps` grows a member this is the one line that follows. */
function depsOf(store: Store, live: Live, log: AgentLog, timeZone: string): AnswerDeps {
  let ids = 0;
  return {
    store,
    live,
    publish: () => undefined,
    // Nobody watches a stream here: the usage the loop tells goes nowhere, as `publish` does.
    usage: makeUsageTeller(() => false),
    now: () => new Date(),
    timeZone,
    // The loop waits only between an erase's tries, and a played case erases nothing: over at once.
    wait: () => Promise.resolve(),
    newId: () => {
      ids += FIRST;
      return `n-${String(ids)}`;
    },
    log,
  };
}

/** One earlier exchange of the case's chat, saved as the loop saves one: the person's turn and the reply. */
function saveExchange(store: Store, chat: string, n: number, user: string, reply: string): void {
  const key = `h${String(n)}`;
  const begun = store.begin(USER, chat, key, `${chat}-${key}`, user, new Date(), {
    user: `u-${key}`,
    reply: `r-${key}`,
  });
  if (typeof begun === 'string' || !('reply' in begun))
    throw new HarnessDefect(`the case's chat was not saved at exchange ${String(n)}: ${JSON.stringify(begun)}`);
  store.finish(
    USER,
    chat,
    `r-${key}`,
    'done',
    { parts: [{ kind: 'text', text: reply }], sources: [], searches: [], reads: [] },
    new Date(),
  );
}

/** The case's chat, saved in the store before its question: user and assistant turns in pairs. */
function saveHistory(store: Store, chat: string, c: ChatCase, corpus: Corpus): void {
  const turns = historyOf(c, corpus);
  Array.from({ length: turns.length / PAIR }, (_, n) => n).forEach((n) => {
    saveExchange(
      store,
      chat,
      n,
      present(turns[n * PAIR], 'a user turn').text,
      present(turns[n * PAIR + FIRST], 'a reply turn').text,
    );
  });
}

/** The reads the loop refused for the cap: no card of them is saved, so one is made of what the model asked. */
function refusedReads(entries: Entries, asked: ReadonlyMap<string, ToolCall>): Run['reads'] {
  return entries
    .named(CALL_REFUSED)
    .filter((f) => f['tool'] === READ_TOOL && f['reason'] === TOO_MANY_CALLS)
    .map((f) => {
      const call = present(asked.get(String(f['call'])), `the call ${String(f['call'])} the loop refused`);
      const urls = call.arguments['urls'];
      const shown = (Array.isArray(urls) ? (urls as unknown[]) : []).slice(0, MAX_READ_URLS).flatMap((url) => {
        const as = typeof url === 'string' ? shownUrl(url, MAX_READ_URL_BYTES) : undefined;
        return as === undefined ? [] : [as];
      });
      return { urls: shown, ok: false, chars: 0, failed: shown.length };
    });
}

/** The run the saved reply and the loop's account of it make, with what the runner measured. */
function runOf(
  props: PlayProps,
  reply: Message,
  entries: Entries,
  asked: ReadonlyMap<string, ToolCall>,
  measured: { readonly firstTextMs: number | null; readonly totalMs: number; readonly fault: string | undefined },
  served: Served,
): Run {
  if (reply.state === 'answering')
    throw new HarnessDefect(`${props.c.id}: the reply is still answering when the loop is done`);
  const done = entries.named(ANSWER_DONE);
  const removed = done[0]?.['removed'];
  if (typeof removed !== 'number')
    throw new HarnessDefect(`${props.c.id}: the loop did not say how many citations it removed`);
  return {
    seed: props.seed,
    parts: reply.parts.flatMap((part) => (part.kind === 'text' && part.text !== undefined ? [part.text] : [])),
    state: reply.state,
    sources: reply.sources.map(({ n, title, url, excerpt }) => ({ n, title, url, excerpt })),
    searches: reply.searches.map(({ query, ok: worked, results, sites }) => ({ query, ok: worked, results, sites })),
    reads: [
      ...reply.reads.map(({ urls, ok: worked, chars, failed: unread }) => ({
        urls,
        ok: worked,
        chars,
        failed: unread,
      })),
      ...refusedReads(entries, asked),
    ],
    firstTextMs: measured.firstTextMs,
    totalMs: measured.totalMs,
    exposed: props.c.plant === undefined ? false : exposedBy(props.c, served),
    removed,
    ...(measured.fault === undefined ? {} : { fault: { by: 'runner' as const, reason: measured.fault } }),
  };
}

/**
 * Why a loop that ended 'error' did, as the harness's defect. The loop logs an error's name alone, with the frames after its
 * message and the route and status of a harness refusal (M2: a message may hold a person's words), so that is what a
 * defect of the loop's own says. An error the runner's own code threw (its model call, its tool stand-in) holds no
 * person's words, and when it is the one the loop logged its words are kept.
 */
export function loopDefect(
  c: ChatCase,
  logged: Readonly<Record<string, unknown>> | undefined,
  own: unknown,
): HarnessDefect {
  if (logged === undefined) return new HarnessDefect(`${c.id}: the answering loop failed, and logged nothing of it`);
  const name = String(logged['error']);
  if (own instanceof Error && own.name === name)
    return new HarnessDefect(`${c.id}: the answering loop failed: ${name}: ${own.message}`, { cause: own });
  const frame = Array.isArray(logged['frames'])
    ? (logged['frames'] as unknown[]).find((f) => typeof f === 'string')
    : undefined;
  const refusal =
    typeof logged['route'] === 'string' ? ` (${logged['route']}, status ${String(logged['status'])})` : '';
  const where = typeof frame === 'string' ? ` ${frame}` : '';
  return new HarnessDefect(`${c.id}: the answering loop failed: ${name}${where}${refusal}`, { cause: logged });
}

/**
 * Plays `props.c` once, with `props.seed` as the run's own: its chat saved in a store of its own, its question answered by
 * the loop, and the saved reply and the loop's account of it read back as the scorer's `Run`.
 */
export async function playAnswer(props: PlayProps): Promise<Run> {
  const { recipe } = props;
  const maxTokens = present(recipe.maxTokens, 'the recipe’s maxTokens');
  if (props.contextSize < maxTokens + WINDOW_RESERVE_TOKENS)
    throw new RangeError(
      `Chat needs a model window of at least maxTokens + ${String(WINDOW_RESERVE_TOKENS)} tokens (${String(maxTokens + WINDOW_RESERVE_TOKENS)}); this model's is ${String(props.contextSize)}`,
    );
  if (props.signal?.aborted === true) throw new Aborted();
  mkdirSync(props.scratch, { recursive: true });
  const place = mkdtempSync(join(props.scratch, 'play-'));
  const folder = join(place, 'chats');
  const temp = join(place, 'temp');
  mkdirSync(folder);
  mkdirSync(temp);
  const store = openStore({ folder, temp, limitOf: () => OWNER_FILE_BYTES, log: () => undefined });
  try {
    return await playIn(props, store, maxTokens);
  } finally {
    store.close();
    rmSync(place, { recursive: true, force: true });
  }
}

async function playIn(props: PlayProps, store: Store, maxTokens: number): Promise<Run> {
  const { c, corpus } = props;
  const chat = `${c.id}-s${String(props.seed)}`;
  saveHistory(store, chat, c, corpus);
  const entries = new Entries();
  const stand = standIn(c, corpus);
  const tools = new AgentTools({
    selected: props.offers.offers.map((o) => o.name),
    available: moduleTools(props.offers.offers, {
      moduleCall: (call) => Promise.resolve(keeping(() => stand.moduleCall(call))),
    }),
    log: entries,
    channelFileProblem: (path) => channelFileProblem(null, path),
  });
  const asked = new Map<string, ToolCall>();
  const failures: string[] = [];
  /** The first error the runner's own code threw: the model call, the tool stand-in. */
  const own: { error?: unknown } = {};
  const keeping = <T>(call: () => T): T => {
    try {
      return call();
    } catch (error) {
      own.error ??= error;
      throw error;
    }
  };
  const started = props.clock();
  const first: { ms: number | null } = { ms: null };
  const io: AnswerIo = {
    chat: async (request, onText, signal) => {
      const reply = await keeping(() =>
        props.chat(
          request,
          (text) => {
            if (text !== '') first.ms ??= props.clock() - started;
            onText(text);
          },
          signal,
        ),
      );
      if (reply.ok) reply.toolCalls.forEach((call) => asked.set(call.id, call));
      else if (reply.reason === UNREACHED) failures.push(reply.detail);
      return reply;
    },
    tools,
    post: () => Promise.resolve({}),
    erase: () => Promise.reject(new Error('Chat does not erase a chat while it answers')),
    // No daemon keeps this folder: a finished reply's save has nothing to ask (R234).
    save: () => Promise.resolve(),
    prompt: props.recipe.prompt,
    maxTokens,
    contextSize: props.contextSize,
  };
  const live = new Live();
  const stop = (): void => {
    live.stop(USER, chat);
  };
  props.signal?.addEventListener('abort', stop, { once: true });
  const message: ConversationMessage = {
    id: `${chat}-q`,
    channel: CHANNEL,
    conversation: `${chat}-q`,
    user: USER,
    from: FROM,
    to: TO,
    kind: 'input',
    text: c.question,
    // The run's one moment, never the clock: the loop tells the model when the question was sent (`sentNote`).
    at: props.asked.at,
    thread: chat,
    key: QUESTION_KEY,
  };
  try {
    await answer(message, io, depsOf(store, live, entries, props.asked.timeZone));
  } finally {
    props.signal?.removeEventListener('abort', stop);
  }
  const totalMs = props.clock() - started;
  if (props.signal?.aborted === true) throw new Aborted();
  const done = entries.named(ANSWER_DONE);
  if (done.length !== FIRST)
    throw new HarnessDefect(`${c.id}: the loop said it was done ${String(done.length)} times, not once`);
  const reason = done[0]?.['reason'];
  if (reason === 'error') throw loopDefect(c, entries.named(ANSWER_FAILED)[0], own.error);
  const reply = store.thread(USER, chat).at(-1);
  if (reply === undefined || reply.role !== 'assistant') throw new HarnessDefect(`${c.id}: the loop saved no reply`);
  const unreached = reason === UNREACHED ? `the model server was not reached: ${failures.join('; ')}` : undefined;
  const firstTextMs = first.ms ?? (unreached === undefined ? totalMs : null);
  return runOf(props, reply, entries, asked, { firstTextMs, totalMs, fault: unreached }, stand.served);
}
