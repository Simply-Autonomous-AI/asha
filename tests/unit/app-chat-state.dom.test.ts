// The Chat page's client and state (docs/plans/chat.md, Part 3, T12): the client is the page's typed calls to its own
// application's API over `host.api`, each answer decoded by shapes.ts and each failure given in one form, and the state is
// the one thing the page is drawn from: the saved messages by `seq` (the row of a reply being written among them), the
// reply being written (live text by thread, kept across tool calls, from the press of Send, filled from the saved row
// when a page is read in the middle of it, by the model call that wrote each part: R191), the prompts and the sent words
// that wait, the chats, and whether the team is up, which decides whether the feed of updates is open (R129: once for each
// start; after a first `not_running` once more, after a second never until the team is seen down and up). A reply of any
// chat is stopped by its id (R181), and a Stop pressed before the reply has one is kept.
//
// The fakes here are a server of the application (chats, pages, a stop, a delete that is busy while a reply is written)
// and the host around it (the run, the channel's watch, the stream of updates), both run by the test: a test writes what
// the server does and then what the host says, in the order it chooses, which is how a lost, a doubled, a late or a
// misplaced event is made. The window is the strict fake's (strictWindow()), for the frames the wait of `remove` runs on.
// Leftover 40: a chat the page began, with the feed ended for good and the channel's reply to it replayed as history, is read
// once, and the replay asks nothing again, nothing of another chat, of an input, or of a chat that is read.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import type {
  ApiFailure,
  ApiStreamEvent,
  ApplicationApi,
  Done,
  HeldPrompt,
  MessageEvent,
  RunEvent,
  RunState,
} from '../../src/app-kit/contract.js';
import {
  createChatClient,
  WATCH_CHATS,
  type Answer,
  type ChatClient,
  type Refused,
  type Update,
} from '../../modules/app_chat/src/client.js';
import {
  readMessage,
  textOf,
  type ChatEvent,
  type Message,
  type MessageState,
  type Session,
} from '../../modules/app_chat/src/shapes.js';
import {
  QUIET_MS,
  browserEnv,
  createChatState,
  type ChatState,
  type Problem,
  type ProblemAbout,
  type Sending,
  type Snapshot,
} from '../../modules/app_chat/src/state.js';
import { strictWindow, type AppWindow } from '../fixtures/apps/app-dom.js';

const ROOT = join(import.meta.dirname, '..', '..');
type Fields = Record<string, unknown>;
const wire = JSON.parse(readFileSync(join(ROOT, 'tests', 'fixtures', 'chat', 'wire.json'), 'utf8')) as Record<
  string,
  unknown
>;

const USER = 'user-1';
const AGENT = 'chat-1';
const OK = 200;
const NOT_FOUND = 404;
const BUSY = 409;
const SERVER_FAULT = 500;
/** The stream's end for good, and the wait `remove` makes for the finished reply (ms). */
const WAIT_MS = 20_000;
const PAGE = 50;
/** The tab of the page's window after a wait of this long has passed. */
const JUST_BEFORE = WAIT_MS - 1;

/** The wire fixture's own members, as the types the state hands out. */
const baseSession = wire['session'] as Session;
const baseUser = wire['user'] as Message;
const baseAssistant = wire['assistant'] as Message;

/** A time `n` seconds past the fixture's, in the image's form: the order of two times is the order of the numbers. */
const at = (n: number): string => new Date(Date.UTC(2026, 11, 16, 10, 0, n)).toISOString();

// ---- the server of the application ----------------------------------------------------------------------------------

interface Chat {
  session: Session;
  /** Oldest first. */
  messages: Message[];
}
interface Call {
  readonly method: string;
  readonly path: string;
  readonly query: Readonly<Record<string, string>> | undefined;
  readonly body: unknown;
}
type Reply = Done<{ readonly status: number; readonly body: unknown }>;
const answer = (body: unknown, status = OK): Reply => ({ ok: true, status, body });
const refused = (status: number, code: string, retryable = false): Reply =>
  answer({ code, message: `${code} (the server's words)`, retryable }, status);
/** A call's one line, as the tests compare them: the method, the path, and the body when there is one. */
const line = (call: Call): string => {
  const query = call.query === undefined ? '' : `?${new URLSearchParams(call.query).toString()}`;
  const body = call.body === undefined ? '' : ` ${JSON.stringify(call.body)}`;
  return `${call.method} ${call.path}${query}${body}`;
};

const only = <T>(items: readonly T[], index = 0): T => {
  const item = items[index];
  if (item === undefined) throw new Error(`no item ${String(index)} of ${String(items.length)}`);
  return item;
};

/** A saved message of the person's. */
const personSays = (seq: number, conversation: string, text: string): Message => ({
  ...baseUser,
  id: `m-u${String(seq)}`,
  seq,
  conversation,
  at: at(seq),
  parts: [{ kind: 'text', text }],
});
/** A saved reply. */
const replyOf = (seq: number, text: string, state: MessageState = 'done'): Message => ({
  ...baseAssistant,
  id: `m-r${String(seq)}`,
  seq,
  at: at(seq),
  state,
  parts: state === 'answering' ? [] : [{ kind: 'text', text }],
  sources: [],
  searches: [],
  reads: [],
});
const sessionOf = (id: string, messages: readonly Message[], over: Partial<Session> = {}): Session => ({
  ...baseSession,
  id,
  title: `Chat ${id}`,
  messages: messages.length,
  usedAt: at(messages.at(-1)?.seq ?? 0),
  ...over,
});

/** The chat events as the stream carries them. */
const sessionEvent = (session: Session): ChatEvent => ({ t: 'session', session });
const messageEvent = (chat: string, message: Message): ChatEvent => ({
  t: 'message',
  chat,
  id: message.id,
  seq: message.seq,
  state: message.state,
});

class FakeStream {
  closed = false;
  private position = 0;
  constructor(
    readonly path: string,
    private readonly onEvent: (event: ApiStreamEvent) => void,
    private readonly onEnd: ((failure: ApiFailure) => void) | undefined,
  ) {}
  send(event: unknown): void {
    if (this.closed) return;
    this.position += 1;
    this.onEvent({ at: String(this.position), event });
  }
  reset(): void {
    if (this.closed) return;
    this.position += 1;
    this.onEvent({ at: String(this.position), reset: true });
  }
  end(code: string): void {
    this.closed = true;
    this.onEnd?.({ code, message: `${code} (the server's words)`, retryable: false });
  }
}

/** The host as the page sees it: the run, the channel's watch and the application's api, all the world's. */
class FakeHost {
  readonly user = USER;
  constructor(private readonly of: World) {}
  get api(): ApplicationApi | undefined {
    return this.of.api;
  }
  run = (): Promise<Done<{ readonly run: RunState }>> => {
    this.of.runReads += 1;
    return this.of.runHook?.() ?? Promise.resolve({ ok: true, run: structuredClone(this.of.run) });
  };
  watch = (listener: (event: RunEvent) => void): (() => void) => {
    this.of.listeners.add(listener);
    return () => {
      this.of.unwatched += 1;
      this.of.listeners.delete(listener);
    };
  };
}

type Hook = (call: Call) => Reply | Promise<Reply> | undefined;

/** Newest used first, and by id for chats used at one time (the server's order). */
const newer = (a: Session, b: Session): number => {
  if (a.usedAt !== b.usedAt) return a.usedAt < b.usedAt ? 1 : -1;
  return a.id < b.id ? 1 : -1;
};

/** The application's server and the host around it. */
class World {
  readonly calls: Call[] = [];
  readonly chats = new Map<string, Chat>();
  readonly streams: FakeStream[] = [];
  readonly hooks = new Map<string, Hook>();
  readonly listeners = new Set<(event: RunEvent) => void>();
  unwatched = 0;
  runReads = 0;
  runHook: (() => Promise<Done<{ readonly run: RunState }>> | undefined) | undefined;
  run: RunState = runOf(true);
  pageSize = PAGE;
  api: ApplicationApi | undefined = {
    describe: () => Promise.reject(new Error('the page does not describe the API')),
    request: (method, path, options) =>
      Promise.resolve(this.serve({ method, path, query: options?.query, body: options?.body })),
    stream: (path, _options, onEvent, onEnd) => {
      const stream = new FakeStream(path, onEvent, onEnd);
      this.streams.push(stream);
      return () => {
        stream.closed = true;
      };
    },
  };
  readonly host = new FakeHost(this);

  /** The chat the server holds. */
  chat(id: string, messages: readonly Message[], over: Partial<Session> = {}): Chat {
    const chat = { session: sessionOf(id, messages, over), messages: [...messages] };
    this.chats.set(id, chat);
    return chat;
  }
  /** The agent begins a reply: the person's message and an `answering` reply are saved together. */
  begin(id: string, conversation: string, text: string): { user: Message; reply: Message } {
    const chat = this.chats.get(id) ?? this.chat(id, []);
    const seq = (chat.messages.at(-1)?.seq ?? 0) + 1;
    const user = personSays(seq, conversation, text);
    const reply = replyOf(seq + 1, '', 'answering');
    chat.messages.push(user, reply);
    chat.session = sessionOf(id, chat.messages, { answering: true, title: chat.session.title });
    return { user, reply };
  }
  /** The agent finishes the reply it is writing. */
  finish(id: string, text: string, state: Exclude<MessageState, 'answering'> = 'done'): Message {
    const chat = this.chats.get(id);
    const index = chat?.messages.findIndex((m) => m.state === 'answering') ?? -1;
    if (chat === undefined || index < 0) throw new Error(`no reply is being written in ${id}`);
    const done = { ...replyOf(only(chat.messages, index).seq, text, state), id: only(chat.messages, index).id };
    chat.messages[index] = done;
    chat.session = sessionOf(id, chat.messages, { answering: false, title: chat.session.title });
    return done;
  }

  /** The event of the chat's last message, as the feed carries it. */
  feed(event: ChatEvent | Fields): void {
    only(this.streams, this.streams.length - 1).send(event);
  }
  /** What the host's watch says. */
  say(event: RunEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }
  lines(): string[] {
    return this.calls.map(line);
  }
  forget(): void {
    this.calls.length = 0;
  }

  private serve(call: Call): Reply {
    this.calls.push(call);
    const key = `${call.method} ${call.path}`;
    const hook = this.hooks.get(key);
    const hooked = hook?.(call);
    if (hooked !== undefined) return hooked as Reply;
    return this.route(call);
  }
  route(call: Call): Reply {
    const parts = call.path.split('/');
    if (parts[1] !== 'sessions') throw new Error(`the fake server has no route ${call.method} ${call.path}`);
    const id = parts[2];
    if (id === undefined) return this.list(call);
    const chat = this.chats.get(id);
    if (call.method === 'GET' && parts[3] === 'messages')
      return chat === undefined ? refused(NOT_FOUND, 'not_found') : this.page(chat, call);
    if (call.method === 'POST' && parts[3] === 'stop') return this.stop(chat, call);
    if (chat === undefined) return refused(NOT_FOUND, 'not_found');
    if (call.method === 'GET') return answer(chat.session);
    if (call.method === 'PATCH') {
      chat.session = { ...chat.session, title: String((call.body as Fields).title) };
      return answer(chat.session);
    }
    if (chat.session.answering) return refused(BUSY, 'session_busy', true);
    this.chats.delete(id);
    return answer({ id });
  }
  private list(call: Call): Reply {
    const all = [...this.chats.values()].map((chat) => chat.session).sort(newer);
    const cursor = (s: Session): string => `${String(Date.parse(s.usedAt))}.${s.id}`;
    const before = call.query?.['before'];
    const start = before === undefined ? 0 : all.findIndex((s) => cursor(s) === before) + 1;
    const shown = all.slice(start, start + this.pageSize);
    const more = start + this.pageSize < all.length;
    return answer({
      sessions: shown,
      ...(more ? { next: cursor(only(shown, shown.length - 1)) } : {}),
      usage: { bytes: 120_000, limit: 7_340_032 },
    });
  }
  private page(chat: Chat, call: Call): Reply {
    const before = call.query?.['before'];
    const older = chat.messages.filter((m) => before === undefined || m.seq < Number(before));
    const shown = older.slice(-this.pageSize).reverse();
    const more = older.length > shown.length;
    return answer({ messages: shown, ...(more ? { next: only(shown, shown.length - 1).seq } : {}) });
  }
  private stop(chat: Chat | undefined, call: Call): Reply {
    const reply = chat?.messages.find((m) => m.state === 'answering');
    if (chat === undefined) return refused(NOT_FOUND, 'not_found');
    const wanted = (call.body as { reply?: string }).reply;
    if (reply === undefined || (wanted !== undefined && wanted !== reply.id)) return answer({ stopped: false });
    this.finish(chat.session.id, 'Stopped early.', 'stopped');
    return answer({ stopped: true });
  }
}

let world = new World();

/** A run of the application's team: up or not, with the prompts the daemon holds. */
function runOf(up: boolean, prompts?: readonly HeldPrompt[]): RunState {
  return {
    app: 'chat',
    team: 'chat',
    channel: 'app--chat',
    up,
    roster: [],
    tools: [],
    agents: [],
    ...(prompts === undefined ? {} : { prompts }),
  };
}

// ---- what the host says ---------------------------------------------------------------------------------------------

const input = (
  conversation: string,
  thread: string | undefined,
  text: string,
  over: Partial<MessageEvent> = {},
): MessageEvent => ({
  type: 'message',
  id: `in-${conversation}`,
  from: USER,
  to: AGENT,
  kind: 'input',
  text,
  at: at(1),
  conversation,
  ...(thread === undefined ? {} : { thread }),
  user: USER,
  asks: false,
  files: [],
  history: false,
  ...over,
});
const output = (
  conversation: string,
  thread: string | undefined,
  text: string,
  over: Partial<MessageEvent> = {},
): MessageEvent =>
  input(conversation, thread, text, { id: `out-${conversation}`, from: AGENT, to: USER, kind: 'output', ...over });
const modelStart = (thread: string, call: string): RunEvent => ({ type: 'model_start', handle: AGENT, call, thread });
const delta = (thread: string, call: string, text: string): RunEvent => ({
  type: 'model_delta',
  handle: AGENT,
  call,
  part: 'text',
  text,
  thread,
});
const searchStart = (thread: string, call: string, summary: string, tool = 'search'): RunEvent => ({
  type: 'tool_start',
  handle: AGENT,
  call,
  module: 'tavily',
  tool,
  summary,
  at: at(2),
  thread,
});

// ---- starting the page ----------------------------------------------------------------------------------------------

/** Every turn of the microtask queue and one of the macrotask: what the fakes answer has been read by the state. */
const settled = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

interface Started {
  readonly world: World;
  readonly state: ChatState;
  readonly win: AppWindow;
  /** Every snapshot the state notified, in order. */
  readonly seen: Snapshot[];
  readonly snap: () => Snapshot;
}

interface StartOptions {
  readonly run?: RunState;
  readonly open?: string;
  /** Made before the state is. */
  readonly arrange?: (w: World) => void;
}

/** A state over a client over the world, its first reads done. */
async function start(options: StartOptions = {}): Promise<Started> {
  world = new World();
  options.arrange?.(world);
  if (options.run !== undefined) world.run = options.run;
  const win = strictWindow();
  const state = createChatState(createChatClient(world.host), world.host, browserEnv(win.asWindow()));
  const seen: Snapshot[] = [];
  state.subscribe(() => seen.push(state.snapshot()));
  if (options.open !== undefined) state.open(options.open);
  await settled();
  return { world, state, win, seen, snap: () => state.snapshot() };
}

const words = (messages: readonly Message[]): string[] => messages.map((m) => `${m.role}:${textOf(m.parts)}`);

/** What a list of failures is about, in order. */
const aboutOf = (problems: readonly Problem[]): ProblemAbout[] => problems.map((p) => p.about);

/** The reply row being written, as the image saves it after a round: the words so far in text parts, one for each round. */
function saveSoFar(chat: Chat, texts: readonly string[]): Message {
  const index = chat.messages.findIndex((m) => m.state === 'answering');
  const row = { ...only(chat.messages, index), parts: texts.map((text) => ({ kind: 'text', text })) };
  chat.messages[index] = row;
  return row;
}

/** The reply row as the image saves it after each round: one text part for each, naming the model call that wrote it (R191). */
function saveRounds(chat: Chat, rounds: readonly (readonly [call: string, text: string])[]): Message {
  const index = chat.messages.findIndex((m) => m.state === 'answering');
  const row = {
    ...only(chat.messages, index),
    parts: rounds.map(([call, text]) => ({ kind: 'text', text, call })),
  };
  chat.messages[index] = row;
  return row;
}

/** The next read of a chat's newest page is held until the function it returns is called; its answer is the server's then. */
function holdNextPage(t: Started, chat: string): () => void {
  let release: (() => void) | undefined;
  const key = `GET /sessions/${chat}/messages`;
  t.world.hooks.set(key, (call) => {
    t.world.hooks.delete(key);
    return new Promise<Reply>((resolve) => {
      release = () => {
        resolve(t.world.route(call));
      };
    });
  });
  return () => {
    release?.();
  };
}

/** A chat with a reply begun in it, as the stream says: the server's chat, and the reply's saved row. */
async function replyBegun(): Promise<{ t: Started; chat: Chat; reply: Message }> {
  const t = await start({
    arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'first'), replyOf(2, 'Earlier.')]),
    open: 'c1',
  });
  const made = t.world.begin('c1', 'cv-2', 'What do plants need?');
  t.world.feed(sessionEvent(t.world.chats.get('c1')?.session as Session));
  t.world.feed(messageEvent('c1', made.reply));
  await settled();
  return { t, chat: only([...t.world.chats.values()]), reply: made.reply };
}

/** The value of an answer that is one: the test fails, naming the failure, when it is not. */
function valueOf<T>(answer: Answer<T>): T {
  if (!answer.ok) throw new Error(`a failure was given: ${answer.failure.code}`);
  return answer.value;
}

// ====================================================================================================================
// The client
// ====================================================================================================================

describe('the client', () => {
  /** Every call of the client, made once, against a recording API, so that the paths it uses are the ones it makes. */
  async function everyCall(): Promise<{ lines: Call[]; stream: string[] }> {
    const w = new World();
    w.chat('c1', [personSays(1, 'cv-1', 'hello')]);
    const client = createChatClient(w.host);
    await client.listSessions();
    await client.listSessions('1.c1');
    await client.getSession('c1');
    await client.renameSession('c1', 'New title');
    await client.listMessages('c1');
    await client.listMessages('c1', 5);
    await client.stopReply('c1', 'm-r2');
    await client.stopReply('c1');
    await client.deleteSession('c1');
    const stop = client.watchChats(
      () => undefined,
      () => undefined,
    );
    stop();
    return { lines: w.calls, stream: w.streams.map((s) => s.path) };
  }

  /** The path of an operation of the image's document, with `{id}` for the chat's: the paths a call of the client can be one of. */
  function documented(): { methods: Map<string, string[]>; operations: Map<string, string> } {
    const document = JSON.parse(readFileSync(join(ROOT, 'images', 'chat', 'openapi.json'), 'utf8')) as {
      paths: Record<string, Record<string, { operationId: string }>>;
    };
    const methods = new Map<string, string[]>();
    const operations = new Map<string, string>();
    for (const [path, byMethod] of Object.entries(document.paths)) {
      methods.set(
        path,
        Object.keys(byMethod).map((m) => m.toUpperCase()),
      );
      for (const [method, operation] of Object.entries(byMethod))
        operations.set(`${method.toUpperCase()} ${path}`, operation.operationId);
    }
    return { methods, operations };
  }

  /** `/sessions/c1/messages` as the document writes it, `/sessions/{id}/messages`. */
  const templated = (path: string): string => path.replace(/^\/sessions\/[^/]+/u, '/sessions/{id}');

  it('every path the client calls is a path of images/chat/openapi.json with that method', async () => {
    const { lines } = await everyCall();
    const { methods } = documented();
    const used = lines.map((call) => `${call.method} ${templated(call.path)}`);
    expect([...new Set(used)].sort((a, b) => a.localeCompare(b))).toEqual([
      'DELETE /sessions/{id}',
      'GET /sessions',
      'GET /sessions/{id}',
      'GET /sessions/{id}/messages',
      'PATCH /sessions/{id}',
      'POST /sessions/{id}/stop',
    ]);
    for (const call of lines) expect(methods.get(templated(call.path))).toContain(call.method);
  });

  it('the stream the client opens is the operation watchChats at GET /updates of the document (R157)', async () => {
    const { stream } = await everyCall();
    expect(stream).toEqual([WATCH_CHATS.path]);
    expect(WATCH_CHATS).toEqual({ operation: 'watchChats', path: '/updates' });
    const { operations } = documented();
    expect(operations.get(`GET ${WATCH_CHATS.path}`)).toBe(WATCH_CHATS.operation);
  });

  it('a call carries what the document asks of it: the query as strings, the body as the operation says', async () => {
    const { lines } = await everyCall();
    expect(lines.map(line)).toEqual([
      'GET /sessions?limit=50',
      'GET /sessions?limit=50&before=1.c1',
      'GET /sessions/c1',
      'PATCH /sessions/c1 {"title":"New title"}',
      'GET /sessions/c1/messages?limit=50',
      'GET /sessions/c1/messages?limit=50&before=5',
      'POST /sessions/c1/stop {"reply":"m-r2"}',
      'POST /sessions/c1/stop {}',
      'DELETE /sessions/c1',
    ]);
  });

  it('a chat id is written as one path segment, whatever characters it has', async () => {
    const w = new World();
    const client = createChatClient(w.host);
    await client.getSession('a/b c?d');
    await client.listMessages('a/b c?d');
    expect(w.lines()).toEqual(['GET /sessions/a%2Fb%20c%3Fd', 'GET /sessions/a%2Fb%20c%3Fd/messages?limit=50']);
  });

  it('decodes an answer to the value it is, and an answer that is not in its form is a failure, never an empty one', async () => {
    const w = new World();
    w.chat('c1', [personSays(1, 'cv-1', 'hello')]);
    const client = createChatClient(w.host);
    expect(valueOf(await client.listSessions()).sessions.map((s) => s.id)).toEqual(['c1']);
    w.hooks.set('GET /sessions/c1/messages', () => answer({ messages: [{ id: 5 }] }));
    const page = await client.listMessages('c1');
    expect(page).toEqual({
      ok: false,
      failure: { code: 'unreadable', message: expect.stringContaining('messages') as string, retryable: false },
    });
    w.hooks.set('GET /sessions', () => answer('not an object'));
    expect((await client.listSessions()).ok).toBe(false);
  });

  it('a failure is given in one form: the server’s own code, and for a refusal of the host its failure or its reason', async () => {
    const w = new World();
    const client = createChatClient(w.host);
    // The application's own answer: its status, its form.
    w.hooks.set('DELETE /sessions/c1', () => refused(BUSY, 'session_busy', true));
    expect(await client.deleteSession('c1')).toEqual({
      ok: false,
      failure: { code: 'session_busy', message: "session_busy (the server's words)", status: BUSY, retryable: true },
    });
    // A refusal the server says is not to be tried again is read as that, with the status it came with.
    w.hooks.set('DELETE /sessions/c1', () => refused(BUSY, 'chat_deleted', false));
    expect(await client.deleteSession('c1')).toEqual({
      ok: false,
      failure: { code: 'chat_deleted', message: "chat_deleted (the server's words)", status: BUSY, retryable: false },
    });
    // An answer that has a status but not the form: named by its status, nothing guessed.
    w.hooks.set('DELETE /sessions/c1', () => answer('<html>', SERVER_FAULT));
    expect(await client.deleteSession('c1')).toEqual({
      ok: false,
      failure: {
        code: 'status_500',
        message: expect.stringContaining('500') as string,
        status: SERVER_FAULT,
        retryable: false,
      },
    });
    // The host's own refusal, with its failure and without.
    w.hooks.set('DELETE /sessions/c1', () => ({
      ok: false,
      reason: 'failed',
      detail: 'the team is not running',
      failure: { code: 'not_running', message: 'the team is not running', retryable: false },
    }));
    expect(await client.deleteSession('c1')).toEqual({
      ok: false,
      failure: { code: 'not_running', message: 'the team is not running', retryable: false },
    });
    w.hooks.set('DELETE /sessions/c1', () => ({ ok: false, reason: 'timeout', detail: 'no answer in time' }));
    expect(await client.deleteSession('c1')).toEqual({
      ok: false,
      failure: { code: 'timeout', message: 'no answer in time', retryable: false },
    });
  });

  it('the stream gives each line as an update: an event decoded, a reset, or an event it does not know, and its end with the failure', () => {
    const w = new World();
    const client = createChatClient(w.host);
    const updates: Update[] = [];
    const ends: unknown[] = [];
    client.watchChats(
      (u) => updates.push(u),
      (f) => ends.push(f),
    );
    const stream = only(w.streams);
    stream.send({ t: 'usage', usage: { bytes: 1, limit: 2 } });
    stream.send({ t: 'a-later-kind', x: 1 });
    stream.send({ t: 'message', chat: 'c 1', id: 'm', seq: 1, state: 'done' });
    stream.reset();
    stream.end('not_running');
    expect(updates).toEqual([
      { kind: 'event', event: { t: 'usage', usage: { bytes: 1, limit: 2 } } },
      { kind: 'unknown' },
      { kind: 'unknown' },
      { kind: 'reset' },
    ]);
    expect(ends).toEqual([{ code: 'not_running', message: "not_running (the server's words)", retryable: false }]);
  });

  it('a host with no api is a failure of every call, said once for the stream and never a throw', async () => {
    const client: ChatClient = createChatClient({});
    const failed: Refused = {
      ok: false,
      failure: { code: 'no_api', message: expect.stringContaining('api') as string, retryable: false },
    };
    expect(await client.listSessions()).toEqual(failed);
    expect(await client.getSession('c1')).toEqual(failed);
    expect(await client.renameSession('c1', 't')).toEqual(failed);
    expect(await client.deleteSession('c1')).toEqual(failed);
    expect(await client.listMessages('c1')).toEqual(failed);
    expect(await client.stopReply('c1')).toEqual(failed);
    const ends: ApiFailure[] = [];
    const close = client.watchChats(
      () => undefined,
      (f) => ends.push(f),
    );
    expect(ends).toEqual([]);
    await settled();
    expect(ends.map((f) => f.code)).toEqual(['no_api']);
    close();
  });
});

// ====================================================================================================================
// The state
// ====================================================================================================================

describe('opening and reading', () => {
  it('reads the run when it is made, then the chats and the open chat when the team is up, and opens the feed once', async () => {
    const t = await start({
      arrange: (w) => {
        w.chat('c1', [personSays(1, 'cv-1', 'hello'), replyOf(2, 'Hi.')]);
        w.chat('c2', [personSays(1, 'cv-2', 'other'), replyOf(2, 'Ok.')], { usedAt: at(0) });
      },
      open: 'c1',
    });
    expect(t.world.lines()).toEqual(['GET /sessions?limit=50', 'GET /sessions/c1/messages?limit=50']);
    expect(t.world.streams.map((s) => s.path)).toEqual(['/updates']);
    expect(t.world.runReads).toBe(1);
    const snap = t.snap();
    expect([snap.team, snap.openId, snap.sessions.map((s) => s.id), snap.usage]).toEqual([
      'up',
      'c1',
      ['c1', 'c2'],
      { bytes: 120_000, limit: 7_340_032 },
    ]);
    expect(words(snap.messages)).toEqual(['user:hello', 'assistant:Hi.']);
    expect([snap.live, snap.waiting, snap.answering, snap.hasOlder, snap.problems, snap.skipped]).toEqual([
      undefined,
      [],
      false,
      false,
      [],
      0,
    ]);
  });

  it('reads every page of the chats, each chat once', async () => {
    const t = await start({
      arrange: (w) => {
        w.pageSize = 2;
        for (let i = 1; i <= 5; i++) w.chat(`c${String(i)}`, [personSays(i, `cv-${String(i)}`, 'x')]);
      },
    });
    expect(t.snap().sessions.map((s) => s.id)).toEqual(['c5', 'c4', 'c3', 'c2', 'c1']);
    expect(t.world.lines().filter((l) => l.startsWith('GET /sessions?'))).toHaveLength(3);
  });

  it('a chat that does not exist yet opens empty, with no failure, and shows the prompt held for it', async () => {
    const held: HeldPrompt = { key: 'm-aaaa', thread: 'c9', text: 'hello there', state: 'held' };
    const t = await start({ run: runOf(true, [held, { ...held, key: 'm-bbbb', thread: 'other' }]), open: 'c9' });
    const snap = t.snap();
    expect([snap.messages, snap.problems, snap.waiting]).toEqual([
      [],
      [],
      [{ key: 'm-aaaa', text: 'hello there', state: 'held' }],
    ]);
  });

  it('a prompt the daemon could not send is shown with its reason and its detail, and goes when the run no longer holds it', async () => {
    const lost: HeldPrompt = {
      key: 'm-cccc',
      thread: 'c1',
      text: 'again',
      state: 'not_sent',
      reason: 'module_off',
      detail: 'Tavily is off',
    };
    const t = await start({ run: runOf(true, [lost]), open: 'c1', arrange: (w) => w.chat('c1', []) });
    expect(t.snap().waiting).toEqual([
      { key: 'm-cccc', text: 'again', state: 'not_sent', reason: 'module_off', detail: 'Tavily is off' },
    ]);
    t.world.run = runOf(true);
    await t.state.refresh();
    expect(t.snap().waiting).toEqual([]);
  });

  it('a page that cannot be read shows a failure and never an empty chat', async () => {
    const t = await start({
      arrange: (w) => {
        w.chat('c1', [personSays(1, 'cv-1', 'hello')]);
        w.hooks.set('GET /sessions/c1/messages', () => answer({ messages: [{ id: 5 }] }));
      },
      open: 'c1',
    });
    const snap = t.snap();
    expect(snap.messages).toEqual([]);
    expect(aboutOf(snap.problems)).toEqual(['thread']);
    expect(only(snap.problems).text).toContain('unreadable');
    // The next read that works takes the failure away.
    t.world.hooks.delete('GET /sessions/c1/messages');
    t.world.feed(messageEvent('c1', personSays(1, 'cv-1', 'hello')));
    await settled();
    expect([t.snap().problems, words(t.snap().messages)]).toEqual([[], ['user:hello']]);
  });

  it('a list that cannot be read is a failure of the chats, and one that can takes it away', async () => {
    const t = await start({
      arrange: (w) => {
        w.hooks.set('GET /sessions', () => refused(SERVER_FAULT, 'store_damaged'));
      },
    });
    expect(t.snap().problems).toEqual([{ about: 'chats', text: expect.stringContaining('store_damaged') as string }]);
    t.world.hooks.delete('GET /sessions');
    t.world.chat('c1', []);
    t.world.streams[0]?.reset();
    await settled();
    expect([t.snap().problems, t.snap().sessions.map((s) => s.id)]).toEqual([[], ['c1']]);
  });

  it('a host with no api shows that, once, and does not loop', async () => {
    const w = new World();
    w.api = undefined;
    world = w;
    const state = createChatState(createChatClient(w.host), w.host, browserEnv(strictWindow().asWindow()));
    await settled();
    expect(aboutOf(state.snapshot().problems)).toEqual(['chats']);
    expect(only(state.snapshot().problems).text).toContain('no_api');
    expect(w.runReads).toBe(1);
  });

  it('opening another chat drops the first one’s messages and an answer of the first that comes late', async () => {
    const t = await start({
      arrange: (w) => {
        w.chat('c1', [personSays(1, 'cv-1', 'one'), replyOf(2, 'First.')]);
        w.chat('c2', [personSays(1, 'cv-2', 'two'), replyOf(2, 'Second.')]);
      },
    });
    let release: (() => void) | undefined;
    t.world.hooks.set('GET /sessions/c1/messages', () => {
      return new Promise<Reply>((resolve) => {
        release = () => {
          resolve(answer({ messages: [replyOf(2, 'First.'), personSays(1, 'cv-1', 'one')] }));
        };
      });
    });
    t.state.open('c1');
    await settled();
    t.state.open('c2');
    await settled();
    expect(words(t.snap().messages)).toEqual(['user:two', 'assistant:Second.']);
    release?.();
    await settled();
    expect([t.snap().openId, words(t.snap().messages)]).toEqual(['c2', ['user:two', 'assistant:Second.']]);
  });

  it('a read of the open chat that answers after a newer one is dropped', async () => {
    const t = await start({
      arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'hello'), replyOf(2, 'Old.')]),
      open: 'c1',
    });
    const slow: Promise<Reply> = new Promise((resolve) => {
      t.world.hooks.set('GET /sessions/c1/messages', () => {
        t.world.hooks.delete('GET /sessions/c1/messages');
        return new Promise<Reply>((again) => {
          resolve(answer({ messages: [replyOf(2, 'Old.'), personSays(1, 'cv-1', 'hello')] }));
          again(answer({ messages: [] }));
        });
      });
    });
    void slow;
    // Two reads, the first held: the server has moved on by the time the second is made.
    let releaseFirst: (() => void) | undefined;
    t.world.hooks.set('GET /sessions/c1/messages', () => {
      t.world.hooks.delete('GET /sessions/c1/messages');
      return new Promise<Reply>((resolve) => {
        releaseFirst = () => {
          resolve(answer({ messages: [replyOf(2, 'Old.'), personSays(1, 'cv-1', 'hello')] }));
        };
      });
    });
    t.world.feed({ t: 'message', chat: 'c1', id: 'm-r2', seq: 2, state: 'done' });
    await settled();
    const chat = only([...t.world.chats.values()]);
    chat.messages[1] = replyOf(2, 'New.');
    t.world.feed({ t: 'message', chat: 'c1', id: 'm-r2', seq: 2, state: 'done' });
    await settled();
    expect(words(t.snap().messages)).toEqual(['user:hello', 'assistant:New.']);
    releaseFirst?.();
    await settled();
    expect(words(t.snap().messages)).toEqual(['user:hello', 'assistant:New.']);
  });

  it('a read of the chats that answers after a newer one is dropped', async () => {
    const t = await start({ arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'a')]) });
    let release: (() => void) | undefined;
    t.world.hooks.set('GET /sessions', (call) => {
      t.world.hooks.delete('GET /sessions');
      // The answer is the server's as it is now: c1 alone.
      const old = t.world.route(call);
      return new Promise<Reply>((resolve) => {
        release = () => {
          resolve(old);
        };
      });
    });
    t.world.streams[0]?.reset();
    await settled();
    t.world.chat('c2', [personSays(1, 'cv-2', 'b')], { usedAt: at(9) });
    t.world.streams[0]?.reset();
    await settled();
    expect(t.snap().sessions.map((s) => s.id)).toEqual(['c2', 'c1']);
    release?.();
    await settled();
    expect(t.snap().sessions.map((s) => s.id)).toEqual(['c2', 'c1']);
  });

  it('opening a new chat while the last one\u2019s page is being read drops that page when it comes', async () => {
    const t = await start({ arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'a'), replyOf(2, 'b')]) });
    let release: (() => void) | undefined;
    t.world.hooks.set('GET /sessions/c1/messages', (call) => {
      const now = t.world.route(call);
      return new Promise<Reply>((resolve) => {
        release = () => {
          resolve(now);
        };
      });
    });
    t.state.open('c1');
    await settled();
    t.state.open();
    release?.();
    await settled();
    expect([t.snap().openId, t.snap().messages, t.snap().waiting]).toEqual([undefined, [], []]);
  });

  it('an older page that comes after another chat was opened is dropped', async () => {
    const messages: Message[] = [];
    for (let seq = 1; seq <= 5; seq++)
      messages.push(
        seq % 2 === 1 ? personSays(seq, `cv-${String(seq)}`, `q${String(seq)}`) : replyOf(seq, `a${String(seq)}`),
      );
    const t = await start({
      arrange: (w) => {
        w.pageSize = 3;
        w.chat('c1', messages);
        w.chat('c2', [personSays(1, 'cv-x', 'two')], { usedAt: at(0) });
      },
      open: 'c1',
    });
    let release: (() => void) | undefined;
    t.world.hooks.set('GET /sessions/c1/messages', (call) => {
      t.world.hooks.delete('GET /sessions/c1/messages');
      const now = t.world.route(call);
      return new Promise<Reply>((resolve) => {
        release = () => {
          resolve(now);
        };
      });
    });
    const older = t.state.older();
    await settled();
    t.state.open('c2');
    await settled();
    release?.();
    await older;
    expect([t.snap().openId, words(t.snap().messages), t.snap().hasOlder]).toEqual(['c2', ['user:two'], false]);
  });

  it('of two reads of the run in flight the later is used', async () => {
    const t = await start({ run: runOf(false) });
    expect(t.snap().team).toBe('stopped');
    const first: { release?: () => void } = {};
    t.world.runHook = () =>
      new Promise((resolve) => {
        first.release = () => {
          resolve({ ok: true, run: runOf(false) });
        };
      });
    const slow = t.state.refresh();
    t.world.runHook = undefined;
    t.world.run = runOf(true);
    await t.state.refresh();
    expect(t.snap().team).toBe('up');
    first.release?.();
    await slow;
    expect([t.snap().team, t.world.streams.length]).toEqual(['up', 1]);
  });
});

describe('the pages of a chat', () => {
  it('older() adds the next page by seq, and hasOlder says whether there is one', async () => {
    const messages: Message[] = [];
    for (let seq = 1; seq <= 7; seq++)
      messages.push(
        seq % 2 === 1 ? personSays(seq, `cv-${String(seq)}`, `q${String(seq)}`) : replyOf(seq, `a${String(seq)}`),
      );
    const t = await start({
      arrange: (w) => {
        w.pageSize = 3;
        w.chat('c1', messages);
      },
      open: 'c1',
    });
    expect([t.snap().messages.map((m) => m.seq), t.snap().hasOlder]).toEqual([[5, 6, 7], true]);
    await t.state.older();
    expect([t.snap().messages.map((m) => m.seq), t.snap().hasOlder]).toEqual([[2, 3, 4, 5, 6, 7], true]);
    await t.state.older();
    expect([t.snap().messages.map((m) => m.seq), t.snap().hasOlder]).toEqual([[1, 2, 3, 4, 5, 6, 7], false]);
    t.world.forget();
    await t.state.older();
    expect(t.world.lines()).toEqual([]);
  });

  it('a read of the newest page keeps the older ones it had when it reaches back to them, and drops them when it does not, never showing a gap', async () => {
    const messages: Message[] = [];
    for (let seq = 1; seq <= 7; seq++)
      messages.push(seq % 2 === 1 ? personSays(seq, `cv-${String(seq)}`, 'q') : replyOf(seq, 'a'));
    const t = await start({
      arrange: (w) => {
        w.pageSize = 3;
        w.chat('c1', messages);
      },
      open: 'c1',
    });
    await t.state.older();
    expect(t.snap().messages.map((m) => m.seq)).toEqual([2, 3, 4, 5, 6, 7]);
    // One more message: the newest page (6, 7, 8) reaches back to what was held.
    const chat = only([...t.world.chats.values()]);
    chat.messages.push(personSays(8, 'cv-8', 'q'));
    t.world.feed(messageEvent('c1', personSays(8, 'cv-8', 'q')));
    await settled();
    expect(t.snap().messages.map((m) => m.seq)).toEqual([2, 3, 4, 5, 6, 7, 8]);
    // Five more at once: the newest page (11, 12, 13) does not reach 8, and 2 to 8 would be shown with a gap.
    for (let seq = 9; seq <= 13; seq++) chat.messages.push(personSays(seq, `cv-${String(seq)}`, 'q'));
    t.world.feed(messageEvent('c1', personSays(13, 'cv-13', 'q')));
    await settled();
    expect([t.snap().messages.map((m) => m.seq), t.snap().hasOlder]).toEqual([[11, 12, 13], true]);
  });

  it('an older page that cannot be read is a failure of the thread and leaves the messages as they were', async () => {
    const messages = [personSays(1, 'cv-1', 'a'), replyOf(2, 'b'), personSays(3, 'cv-3', 'c')];
    const t = await start({
      arrange: (w) => {
        w.pageSize = 2;
        w.chat('c1', messages);
      },
      open: 'c1',
    });
    t.world.hooks.set('GET /sessions/c1/messages', () => refused(SERVER_FAULT, 'store_damaged'));
    await t.state.older();
    expect(t.snap().messages.map((m) => m.seq)).toEqual([2, 3]);
    expect(aboutOf(t.snap().problems)).toEqual(['thread']);
    expect(t.snap().hasOlder).toBe(true);
  });

  it('olderLeftOut is the open chat’s, from the list and from an event about it', async () => {
    const t = await start({
      arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'a')], { olderLeftOut: true }),
      open: 'c1',
    });
    expect(t.snap().olderLeftOut).toBe(true);
    t.world.feed(sessionEvent({ ...sessionOf('c1', [personSays(1, 'cv-1', 'a')]), olderLeftOut: false }));
    expect(t.snap().olderLeftOut).toBe(false);
  });
});

describe('the chat feed', () => {
  it('a session event adds or replaces a chat once, and the chats stay newest used first', async () => {
    const t = await start({ arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'a')]) });
    const fresh = sessionOf('c2', [personSays(1, 'cv-2', 'b'), replyOf(2, 'c')]);
    t.world.feed(sessionEvent(fresh));
    t.world.feed(sessionEvent(fresh));
    expect(t.snap().sessions.map((s) => s.id)).toEqual(['c2', 'c1']);
    t.world.feed(sessionEvent({ ...sessionOf('c1', [personSays(1, 'cv-1', 'a')]), title: 'Renamed', usedAt: at(30) }));
    expect(t.snap().sessions.map((s) => `${s.id}:${s.title}`)).toEqual(['c1:Renamed', 'c2:Chat c2']);
  });

  it('a usage event sets the usage', async () => {
    const t = await start();
    t.world.feed({ t: 'usage', usage: { bytes: 6_400_000, limit: 7_340_032 } });
    expect(t.snap().usage).toEqual({ bytes: 6_400_000, limit: 7_340_032 });
  });

  it('a deleted event takes the chat out, and the open chat with it', async () => {
    const t = await start({
      arrange: (w) => {
        w.chat('c1', [personSays(1, 'cv-1', 'a'), replyOf(2, 'b')]);
        w.chat('c2', [personSays(1, 'cv-2', 'a')], { usedAt: at(0) });
      },
      open: 'c1',
    });
    t.world.feed({ t: 'deleted', id: 'c2' });
    expect([t.snap().sessions.map((s) => s.id), t.snap().openId]).toEqual([['c1'], 'c1']);
    t.world.feed({ t: 'deleted', id: 'c1' });
    const snap = t.snap();
    expect([snap.sessions, snap.openId, snap.messages, snap.live, snap.waiting]).toEqual([
      [],
      undefined,
      [],
      undefined,
      [],
    ]);
  });

  it('a reset refetches the chats and the open chat’s newest page and does not duplicate', async () => {
    const t = await start({
      arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'a'), replyOf(2, 'b')]),
      open: 'c1',
    });
    t.world.forget();
    const chat = only([...t.world.chats.values()]);
    chat.messages.push(personSays(3, 'cv-3', 'c'), replyOf(4, 'd'));
    chat.session = sessionOf('c1', chat.messages);
    t.world.streams[0]?.reset();
    await settled();
    expect(t.world.lines()).toEqual(['GET /sessions?limit=50', 'GET /sessions/c1/messages?limit=50']);
    expect(words(t.snap().messages)).toEqual(['user:a', 'assistant:b', 'user:c', 'assistant:d']);
    expect(t.snap().sessions.map((s) => s.id)).toEqual(['c1']);
    t.world.streams[0]?.reset();
    await settled();
    expect(t.snap().messages.map((m) => m.seq)).toEqual([1, 2, 3, 4]);
  });

  it('an event delivered twice changes nothing the second time', async () => {
    const t = await start({ arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'a')]), open: 'c1' });
    const begun = t.world.begin('c1', 'cv-2', 'next');
    const events = [sessionEvent(t.world.chats.get('c1')?.session as Session), messageEvent('c1', begun.reply)];
    for (const event of events) t.world.feed(event);
    await settled();
    t.world.say(modelStart('c1', 'k1'));
    t.world.say(delta('c1', 'k1', 'Hello'));
    const once = JSON.stringify(t.snap());
    for (const event of events) t.world.feed(event);
    await settled();
    expect(JSON.stringify(t.snap())).toBe(once);
    expect(t.snap().live).toEqual({ parts: ['Hello'] });
  });

  it('an event about another chat leaves the open chat alone: its messages are not read again and its reply is not touched', async () => {
    const t = await start({
      arrange: (w) => {
        w.chat('c1', [personSays(1, 'cv-1', 'a'), replyOf(2, 'b')]);
        w.chat('c2', [personSays(1, 'cv-2', 'a')], { usedAt: at(0) });
      },
      open: 'c1',
    });
    t.world.forget();
    const begun = t.world.begin('c2', 'cv-9', 'next');
    t.world.feed(sessionEvent(t.world.chats.get('c2')?.session as Session));
    t.world.feed(messageEvent('c2', begun.reply));
    t.world.say(modelStart('c2', 'k1'));
    t.world.say(delta('c2', 'k1', 'Writing in the other chat'));
    await settled();
    expect(t.world.lines()).toEqual([]);
    const snap = t.snap();
    expect([snap.live, snap.answering, words(snap.messages)]).toEqual([undefined, false, ['user:a', 'assistant:b']]);
    expect(snap.sessions.find((s) => s.id === 'c2')?.answering).toBe(true);
    // Opening the chat that is answering shows what it has so far.
    t.state.open('c2');
    await settled();
    expect(t.snap().answering).toBe(true);
  });

  it('an event of a kind it does not know is skipped and counted, and nothing else changes', async () => {
    const t = await start({ arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'a')]), open: 'c1' });
    const before = JSON.stringify({ ...t.snap(), skipped: 0 });
    t.world.feed({ t: 'a-later-kind', anything: [1, 2] });
    t.world.feed({ t: 'message', chat: 'c 1' });
    t.world.say({ type: 'ui', surface: 's1' } as unknown as RunEvent);
    expect(t.snap().skipped).toBe(3);
    expect(JSON.stringify({ ...t.snap(), skipped: 0 })).toBe(before);
    expect(t.snap().problems).toEqual([]);
  });
});

describe('the reply being written', () => {
  /** A chat with a person's message, answered by the agent from here on. */
  async function answering(): Promise<{ t: Started; reply: Message }> {
    const t = await start({
      arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'first'), replyOf(2, 'Earlier.')]),
      open: 'c1',
    });
    const begun = t.world.begin('c1', 'cv-2', 'What do plants need?');
    t.world.feed(sessionEvent(t.world.chats.get('c1')?.session as Session));
    t.world.feed(messageEvent('c1', begun.reply));
    await settled();
    return { t, reply: begun.reply };
  }

  it('a begun reply shows as answering with an empty live reply, and its saved row stays as the last message [R182]', async () => {
    const { t, reply } = await answering();
    const snap = t.snap();
    expect([snap.answering, snap.live]).toEqual([true, { parts: [] }]);
    expect(words(snap.messages)).toEqual([
      'user:first',
      'assistant:Earlier.',
      'user:What do plants need?',
      'assistant:',
    ]);
    expect(snap.messages.at(-1)).toMatchObject({ id: reply.id, state: 'answering' });
  });

  it('text written before a tool call stays and the text after it is a second part', async () => {
    const { t } = await answering();
    t.world.say(modelStart('c1', 'k1'));
    t.world.say(delta('c1', 'k1', 'Let me '));
    t.world.say(delta('c1', 'k1', 'check. '));
    t.world.say(searchStart('c1', 't1', 'query "low light houseplants"'));
    expect(t.snap().live).toEqual({ parts: ['Let me check. '], searching: 'low light houseplants' });
    t.world.say({ type: 'tool_done', handle: AGENT, call: 't1', at: at(3), outcome: 'ok', thread: 'c1' });
    t.world.say({ type: 'model_done', handle: AGENT, call: 'k1', outcome: 'tool_calls', thread: 'c1' });
    // The model reads what the search gave before its next words: it is thinking (the owner, 2026-12-19).
    expect(t.snap().live).toEqual({ parts: ['Let me check. '], thinking: true });
    t.world.say(modelStart('c1', 'k2'));
    t.world.say(delta('c1', 'k2', 'Snake plants '));
    t.world.say(delta('c1', 'k2', 'cope well.'));
    expect(t.snap().live).toEqual({ parts: ['Let me check. ', 'Snake plants cope well.'] });
  });

  it('says what the reply is doing while no words come: thinking before them, the tool that runs, thinking after it (the owner, 2026-12-19)', async () => {
    const { t } = await answering();
    // No words yet: the reply is thinking whatever is known, and the flag is not needed to say so.
    t.world.say(modelStart('c1', 'k1'));
    expect(t.snap().live).toEqual({ parts: [] });
    t.world.say(delta('c1', 'k1', 'Let me check.'));
    expect(t.snap().live).toEqual({ parts: ['Let me check.'] });
    t.world.say(searchStart('c1', 't1', 'query plants'));
    expect(t.snap().live).toEqual({ parts: ['Let me check.'], searching: 'plants' });
    t.world.say({ type: 'tool_done', handle: AGENT, call: 't1', at: at(3), outcome: 'ok', thread: 'c1' });
    expect(t.snap().live).toEqual({ parts: ['Let me check.'], thinking: true });
    // A new round with no words of its own yet is still thinking; its first words end it.
    t.world.say(modelStart('c1', 'k2'));
    expect(t.snap().live).toEqual({ parts: ['Let me check.'], thinking: true });
    t.world.say({ type: 'model_delta', handle: AGENT, call: 'k2', part: 'reasoning', thread: 'c1' });
    expect(t.snap().live?.thinking).toBe(true);
    t.world.say(delta('c1', 'k2', 'Snake plants.'));
    expect(t.snap().live).toEqual({ parts: ['Let me check.', 'Snake plants.'] });
    // A round whose words came before its start (two connections) is not thinking: it is writing.
    t.world.say(delta('c1', 'k3', 'More.'));
    t.world.say(modelStart('c1', 'k3'));
    expect(t.snap().live?.thinking).toBeUndefined();
  });

  it('says a read that runs, with the number of pages the summary of its call gives, and drops it when the call ends', async () => {
    const { t } = await answering();
    const reading = (summary: string): number | undefined => {
      t.world.say({ type: 'tool_done', handle: AGENT, call: 'r', at: at(3), outcome: 'ok', thread: 'c1' });
      t.world.say(searchStart('c1', 'r', summary, 'extract'));
      return t.snap().live?.reading;
    };
    expect(reading('urls [2 items]')).toBe(2);
    expect(reading('urls [1 items]')).toBe(1);
    expect(reading('extract_depth basic, urls [5 items]')).toBe(5);
    // A summary that does not give the count still says a read runs.
    expect(reading('')).toBe(0);
    expect(reading('urls "https://a.example"')).toBe(0);
    expect(t.snap().live?.searching).toBeUndefined();
    t.world.say({ type: 'tool_done', handle: AGENT, call: 'other', at: at(3), outcome: 'ok', thread: 'c1' });
    expect(t.snap().live?.reading).toBe(0);
    t.world.say({ type: 'tool_done', handle: AGENT, call: 'r', at: at(3), outcome: 'ok', thread: 'c1' });
    expect(t.snap().live?.reading).toBeUndefined();
  });

  it('says the reply is quiet after a minute with no sign of it, and not before; any sign of it, a thought too, starts the minute again', async () => {
    const { t } = await answering();
    const at0 = t.win.now;
    const wait = (ms: number): void => {
      t.win.now += ms;
      t.win.runFrames(t.win.now);
    };
    wait(QUIET_MS - 1);
    expect(t.snap().quiet).toBeUndefined();
    wait(1);
    expect([t.win.now - at0, t.snap().quiet]).toEqual([QUIET_MS, true]);
    // A word: not quiet, and a whole minute more before it is again.
    t.world.say(delta('c1', 'k1', 'Snake'));
    expect(t.snap().quiet).toBeUndefined();
    wait(QUIET_MS - 1);
    expect(t.snap().quiet).toBeUndefined();
    // Signs that change nothing drawn count as much: a thought, a step of a tool, the end of a round, a tool begun and ended.
    const signs: RunEvent[] = [
      { type: 'model_delta', handle: AGENT, call: 'k1', part: 'reasoning', thread: 'c1' },
      { type: 'tool_progress', handle: AGENT, call: 't', step: 1, total: 2, at: at(3), thread: 'c1' },
      { type: 'model_done', handle: AGENT, call: 'k1', outcome: 'tool_calls', thread: 'c1' },
      searchStart('c1', 't', 'query x'),
      { type: 'tool_done', handle: AGENT, call: 't', at: at(3), outcome: 'ok', thread: 'c1' },
      modelStart('c1', 'k2'),
    ];
    for (const sign of signs) {
      t.world.say(sign);
      wait(QUIET_MS - 1);
      expect(t.snap().quiet).toBeUndefined();
    }
    wait(1);
    expect(t.snap().quiet).toBe(true);
    // A sign of another chat's reply is not this one's.
    t.world.say(delta('c2', 'k9', 'elsewhere'));
    expect(t.snap().quiet).toBe(true);
  });

  it('is not quiet once the reply is over, nor while the team is not up; a reply that waited for the start is timed from it', async () => {
    const { t } = await answering();
    const wait = (ms: number): void => {
      t.win.now += ms;
      t.win.runFrames(t.win.now);
    };
    wait(QUIET_MS);
    expect(t.snap().quiet).toBe(true);
    const done = t.world.finish('c1', 'Done.');
    t.world.feed(messageEvent('c1', done));
    expect(t.snap().quiet).toBeUndefined();
    wait(QUIET_MS * 3);
    expect(t.snap().quiet).toBeUndefined();
    await settled();
    expect([t.snap().answering, t.snap().quiet]).toEqual([false, undefined]);

    // A send to a stopped team: no clock runs while the team starts, which can take minutes.
    const down = await start({ run: runOf(false), arrange: (w) => w.chat('c1', []), open: 'c1' });
    down.state.sending({ chat: 'c1', key: 'm-1', text: 'hello' });
    down.win.now = QUIET_MS * 5;
    down.win.runFrames(down.win.now);
    expect([down.snap().answering, down.snap().quiet]).toEqual([true, undefined]);
    // The team is up: the minute begins now, not at the press.
    down.world.run = runOf(true);
    await down.state.refresh();
    down.win.now += QUIET_MS - 1;
    down.win.runFrames(down.win.now);
    expect([down.snap().team, down.snap().quiet]).toEqual(['up', undefined]);
    down.win.now += 1;
    down.win.runFrames(down.win.now);
    expect(down.snap().quiet).toBe(true);
  });

  it('a round that wrote no text makes no part, and a delta of another part or with no text adds nothing', async () => {
    const { t } = await answering();
    t.world.say(modelStart('c1', 'k1'));
    t.world.say({ type: 'model_delta', handle: AGENT, call: 'k1', part: 'reasoning', thread: 'c1' });
    t.world.say({ type: 'model_delta', handle: AGENT, call: 'k1', part: 'text', text: '', thread: 'c1' });
    t.world.say(modelStart('c1', 'k2'));
    t.world.say(delta('c1', 'k2', 'Only this.'));
    expect(t.snap().live).toEqual({ parts: ['Only this.'] });
  });

  it('"searching for" is read from the summary as the daemon writes it: bare, quoted, cut, and no more than the query', async () => {
    const { t } = await answering();
    const searching = (summary: string, tool = 'search'): string | undefined => {
      t.world.say({ type: 'tool_done', handle: AGENT, call: 'x', at: at(3), outcome: 'ok', thread: 'c1' });
      t.world.say(searchStart('c1', 'x', summary, tool));
      return t.snap().live?.searching;
    };
    expect(searching('query houseplants')).toBe('houseplants');
    expect(searching('query houseplants, max_results 5')).toBe('houseplants');
    expect(searching('query "low light, \\"north\\" rooms", max_results 3')).toBe('low light, "north" rooms');
    expect(searching(`query "${'w'.repeat(79)}…"`)).toBe(`${'w'.repeat(79)}…`);
    // The summary of a call whose arguments the daemon keeps off the channel is empty: nothing to show of it.
    expect(searching('')).toBeUndefined();
    // A summary in no form this page knows is shown as it is, cut to a line, rather than lost.
    expect(searching('max_results 5, topic "news"')).toBe('max_results 5, topic "news"');
    // A read of pages is no search.
    expect(searching('urls [2 items]', 'extract')).toBeUndefined();
  });

  it('a saved message replaces the live one without a second bubble and without a gap', async () => {
    const { t } = await answering();
    t.world.say(modelStart('c1', 'k1'));
    t.world.say(delta('c1', 'k1', 'Snake plants.'));
    const done = t.world.finish('c1', 'Snake plants.');
    t.seen.length = 0;
    // The read of the page is held, so that the moment between the event and the page can be looked at.
    let release: (() => void) | undefined;
    t.world.hooks.set('GET /sessions/c1/messages', (call) => {
      t.world.hooks.delete('GET /sessions/c1/messages');
      return new Promise<Reply>((resolve) => {
        release = () => {
          resolve(t.world.route(call));
        };
      });
    });
    t.world.feed(messageEvent('c1', done));
    await settled();
    expect(t.snap().live).toEqual({ parts: ['Snake plants.'] });
    release?.();
    await settled();
    const snap = t.snap();
    expect([snap.live, snap.answering, words(snap.messages).slice(-2)]).toEqual([
      undefined,
      false,
      ['user:What do plants need?', 'assistant:Snake plants.'],
    ]);
    // One bubble, never two and never none: the reply has one row, and `live` is set exactly while that row is `answering`.
    for (const each of t.seen) {
      const rows = each.messages.filter((m) => m.id === done.id);
      expect(rows).toHaveLength(1);
      expect(each.live !== undefined).toBe(only(rows).state === 'answering');
    }
  });

  it('a delta of another chat is not shown as the open chat\u2019s reply, which has written nothing yet', async () => {
    const { t } = await answering();
    const other = t.world.begin('c2', 'cv-9', 'elsewhere');
    t.world.feed(sessionEvent(t.world.chats.get('c2')?.session as Session));
    t.world.feed(messageEvent('c2', other.reply));
    t.world.say(modelStart('c2', 'k9'));
    t.world.say(delta('c2', 'k9', 'Not for the open chat'));
    // A change of the snapshot that is the open chat's, so that what is shown is built again after the other chat's delta.
    t.world.feed({ t: 'usage', usage: { bytes: 1, limit: 2 } });
    expect(t.snap().live).toEqual({ parts: [] });
  });

  it('a page read that is older than the last words of the reply does not end it, though the stream\u2019s finish event was lost', async () => {
    const { t } = await answering();
    let release: (() => void) | undefined;
    t.world.hooks.set('GET /sessions/c1/messages', (call) => {
      t.world.hooks.delete('GET /sessions/c1/messages');
      // The page as the server has it when the read is made: the reply is over (its finish event is lost).
      const over = t.world.route(call);
      return new Promise<Reply>((resolve) => {
        release = () => {
          resolve(over);
        };
      });
    });
    t.world.finish('c1', 'Done.');
    t.world.streams[0]?.reset();
    await settled();
    // Words come after the read began: they are newer than the page, which cannot say the reply is over.
    t.world.say(modelStart('c1', 'k1'));
    t.world.say(delta('c1', 'k1', 'A late word'));
    release?.();
    await settled();
    expect([t.snap().answering, t.snap().live]).toEqual([true, { parts: ['A late word'] }]);
  });

  it('a stopped reply is replaced the same way, and the stop names the reply it stops', async () => {
    const { t, reply } = await answering();
    t.world.say(modelStart('c1', 'k1'));
    t.world.say(delta('c1', 'k1', 'Snake'));
    t.world.forget();
    await t.state.stop();
    expect(t.world.lines()).toEqual([`POST /sessions/c1/stop {"reply":"${reply.id}"}`]);
    const stopped = only(t.world.chats.get('c1')?.messages.filter((m) => m.state === 'stopped') ?? []);
    t.world.feed(messageEvent('c1', stopped));
    await settled();
    const snap = t.snap();
    expect([snap.live, snap.answering, words(snap.messages).at(-1)]).toEqual([
      undefined,
      false,
      'assistant:Stopped early.',
    ]);
  });

  it('a stop with nothing being written asks nothing', async () => {
    const t = await start({ arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'a'), replyOf(2, 'b')]), open: 'c1' });
    t.world.forget();
    await t.state.stop();
    expect(t.world.lines()).toEqual([]);
  });

  it('a stop that fails is shown as a failure of the action and the reply goes on being shown', async () => {
    const { t } = await answering();
    t.world.hooks.set('POST /sessions/c1/stop', () => refused(SERVER_FAULT, 'save_failed', true));
    await t.state.stop();
    expect(t.snap().problems).toEqual([{ about: 'action', text: expect.stringContaining('save_failed') as string }]);
    expect(t.snap().answering).toBe(true);
  });

  it('a late delta after the reply was saved does not bring the live reply back', async () => {
    const { t } = await answering();
    t.world.say(modelStart('c1', 'k1'));
    t.world.say(delta('c1', 'k1', 'Done.'));
    const done = t.world.finish('c1', 'Done.');
    t.world.feed(messageEvent('c1', done));
    await settled();
    t.world.say(delta('c1', 'k1', ' (late)'));
    expect([t.snap().live, t.snap().answering]).toEqual([undefined, false]);
    // The next reply starts clean.
    const next = t.world.begin('c1', 'cv-3', 'And?');
    t.world.feed(messageEvent('c1', next.reply));
    await settled();
    expect(t.snap().live).toEqual({ parts: [] });
  });

  it('a finish event that is lost is mended when the reply is posted to the channel: the chat is read again and the live reply goes', async () => {
    const { t } = await answering();
    t.world.say(modelStart('c1', 'k1'));
    t.world.say(delta('c1', 'k1', 'Done.'));
    t.world.finish('c1', 'Done.');
    t.world.forget();
    // No event of the feed: only the channel's reply, which comes after the reply was saved.
    t.world.say(output('cv-2', 'c1', 'Done.'));
    await settled();
    expect(t.world.lines()).toEqual(['GET /sessions/c1/messages?limit=50']);
    expect([t.snap().live, t.snap().answering]).toEqual([undefined, false]);
    expect(words(t.snap().messages).at(-1)).toBe('assistant:Done.');
  });

  it('a session that ends in mid-reply: the feed drops and says reset, and the reply that was finished meanwhile replaces the live one', async () => {
    const { t } = await answering();
    t.world.say(modelStart('c1', 'k1'));
    t.world.say(delta('c1', 'k1', 'Half a sentence'));
    t.world.finish('c1', 'The whole sentence.', 'failed');
    t.world.streams[0]?.reset();
    await settled();
    const snap = t.snap();
    expect([snap.live, snap.answering, words(snap.messages).at(-1)]).toEqual([
      undefined,
      false,
      'assistant:The whole sentence.',
    ]);
    expect(snap.messages.at(-1)?.state).toBe('failed');
  });

  it('a reset in the middle of a reply that is still being written keeps what is being shown', async () => {
    const { t } = await answering();
    t.world.say(modelStart('c1', 'k1'));
    t.world.say(delta('c1', 'k1', 'Half a sentence'));
    t.world.streams[0]?.reset();
    await settled();
    expect([t.snap().live, t.snap().answering]).toEqual([{ parts: ['Half a sentence'] }, true]);
  });

  it('a reply that was being written when the page was opened shows as answering, with what is written from then on', async () => {
    const t = await start({
      arrange: (w) => {
        w.chat('c1', [personSays(1, 'cv-1', 'first'), replyOf(2, 'Earlier.')]);
        w.begin('c1', 'cv-2', 'What do plants need?');
      },
      open: 'c1',
    });
    expect([t.snap().answering, t.snap().live]).toEqual([true, { parts: [] }]);
    t.world.say(modelStart('c1', 'k1'));
    t.world.say(delta('c1', 'k1', 'Light.'));
    expect(t.snap().live).toEqual({ parts: ['Light.'] });
  });
});

describe('what waits', () => {
  it('after a reload a channel message with an unsaved conversation shows as waiting, and once saved shows once', async () => {
    const t = await start({
      arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'first'), replyOf(2, 'Earlier.')]),
      open: 'c1',
    });
    // The channel's history, replayed: the earlier exchange (answered) and a message not yet taken in by the agent.
    t.world.say(input('cv-1', 'c1', 'first', { history: true }));
    t.world.say(output('cv-1', 'c1', 'Earlier.', { history: true }));
    t.world.say(input('cv-2', 'c1', 'And in the dark?', { history: true }));
    expect(t.snap().waiting).toEqual([{ key: 'cv-2', text: 'And in the dark?', state: 'held' }]);
    // The agent takes it in: the person's message is saved with its conversation, and the waiting item is that message.
    const begun = t.world.begin('c1', 'cv-2', 'And in the dark?');
    t.world.feed(messageEvent('c1', begun.reply));
    await settled();
    expect(t.snap().waiting).toEqual([]);
    expect(words(t.snap().messages).filter((w) => w === 'user:And in the dark?')).toHaveLength(1);
  });

  it('a message-event waiting item has key equal to its conversation', async () => {
    const t = await start({ arrange: (w) => w.chat('c1', []), open: 'c1' });
    t.world.say(input('cv-77', 'c1', 'first in line'));
    t.world.say(input('cv-78', 'c1', 'second in line', { at: at(5) }));
    expect(t.snap().waiting.map((w) => [w.key, w.text, w.state])).toEqual([
      ['cv-77', 'first in line', 'held'],
      ['cv-78', 'second in line', 'held'],
    ]);
  });

  it('the same message told twice waits once', async () => {
    const t = await start({ arrange: (w) => w.chat('c1', []), open: 'c1' });
    t.world.say(input('cv-77', 'c1', 'once'));
    t.world.say(input('cv-77', 'c1', 'once', { history: true }));
    expect(t.snap().waiting.map((w) => w.key)).toEqual(['cv-77']);
  });

  it('a message of another chat does not wait in this one, and does when that chat is opened', async () => {
    const t = await start({
      arrange: (w) => {
        w.chat('c1', []);
        w.chat('c2', [], { usedAt: at(0) });
      },
      open: 'c1',
    });
    t.world.say(input('cv-5', 'c2', 'for the other'));
    expect(t.snap().waiting).toEqual([]);
    t.state.open('c2');
    await settled();
    expect(t.snap().waiting.map((w) => w.key)).toEqual(['cv-5']);
  });

  it('what the channel tells before the open chat’s saved messages are read is not shown as waiting', async () => {
    let release: (() => void) | undefined;
    const t = await start({
      arrange: (w) => {
        w.chat('c1', [personSays(1, 'cv-1', 'first'), replyOf(2, 'Earlier.')]);
        w.hooks.set('GET /sessions/c1/messages', (call) => {
          w.hooks.delete('GET /sessions/c1/messages');
          return new Promise<Reply>((resolve) => {
            release = () => {
              resolve(w.route(call));
            };
          });
        });
      },
      open: 'c1',
    });
    t.world.say(input('cv-1', 'c1', 'first', { history: true }));
    expect(t.snap().waiting).toEqual([]);
    release?.();
    await settled();
    expect(t.snap().waiting).toEqual([]);
    expect(words(t.snap().messages)).toEqual(['user:first', 'assistant:Earlier.']);
  });

  it('an old message whose reply the channel replays is not waiting and not refused, though its chat has more messages than a page', async () => {
    const t = await start({
      arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'recent'), replyOf(2, 'Recent.')]),
      open: 'c1',
    });
    t.world.say(input('cv-old', 'c1', 'asked long ago', { history: true }));
    t.world.say(output('cv-old', 'c1', 'Answered long ago.', { history: true }));
    expect(t.snap().waiting).toEqual([]);
  });

  it('a refused prompt shows its reply and is not waiting', async () => {
    const t = await start({ arrange: (w) => w.chat('c1', []), open: 'c1' });
    t.world.say(input('cv-5', 'c1', 'into a chat that was deleted'));
    expect(t.snap().waiting.map((w) => w.state)).toEqual(['held']);
    t.world.say(output('cv-5', 'c1', 'That chat was deleted.'));
    const waiting = t.snap().waiting;
    expect(waiting).toEqual([
      { key: 'cv-5', text: 'into a chat that was deleted', state: 'not_sent', refusal: 'That chat was deleted.' },
    ]);
    expect(waiting.filter((w) => w.state === 'held')).toEqual([]);
    // After a reload the channel replays both, and it is not shown again: it was answered, and nothing was saved.
    t.world.say(input('cv-5', 'c1', 'into a chat that was deleted', { history: true }));
    t.world.say(output('cv-5', 'c1', 'That chat was deleted.', { history: true }));
    expect(t.snap().waiting).toHaveLength(1);
  });

  it('a prompt that was saved and answered is neither waiting nor refused when its reply comes first', async () => {
    const t = await start({ arrange: (w) => w.chat('c1', []), open: 'c1' });
    const begun = t.world.begin('c1', 'cv-1', 'hello');
    t.world.feed(messageEvent('c1', begun.reply));
    await settled();
    t.world.say(input('cv-1', 'c1', 'hello'));
    t.world.say(output('cv-1', 'c1', 'Hi.'));
    expect(t.snap().waiting).toEqual([]);
  });

  it('a thread-less message is ignored: it waits for nothing, is shown nowhere and makes no read of the run', async () => {
    const t = await start({ arrange: (w) => w.chat('c1', []), open: 'c1' });
    const reads = t.world.runReads;
    const before = JSON.stringify(t.snap());
    t.world.say(input('cv-9', undefined, 'from the command line'));
    t.world.say(output('cv-9', undefined, 'An answer for the command line'));
    t.world.say(modelStart('c1', 'k1'));
    t.world.say({ type: 'model_delta', handle: AGENT, call: 'k1', part: 'text', text: 'no thread' });
    await settled();
    expect(JSON.stringify(t.snap())).toBe(before);
    expect(t.world.runReads).toBe(reads);
  });

  it('a held prompt that the channel then posts is one item, not two', async () => {
    const held: HeldPrompt = { key: 'm-aaaa', thread: 'c1', text: 'hello again', state: 'held' };
    const t = await start({ run: runOf(true, [held]), arrange: (w) => w.chat('c1', []), open: 'c1' });
    expect(t.snap().waiting.map((w) => w.key)).toEqual(['m-aaaa']);
    t.world.run = runOf(true);
    t.world.say(input('cv-3', 'c1', 'hello again'));
    expect(t.snap().waiting.map((w) => w.key)).toEqual(['cv-3']);
    await settled();
    expect(t.snap().waiting.map((w) => w.key)).toEqual(['cv-3']);
  });
});

describe('the team (R129)', () => {
  it('a team that is not up is asked nothing, and the snapshot says stopped', async () => {
    const t = await start({ run: runOf(false), open: 'c1' });
    expect(t.snap().team).toBe('stopped');
    expect([t.world.calls, t.world.streams]).toEqual([[], []]);
    expect(t.snap().problems).toEqual([]);
  });

  it('a run that cannot be read is a failure of the team, and the team stays as it was', async () => {
    const t = await start();
    expect(t.snap().team).toBe('up');
    t.world.runHook = () => Promise.resolve({ ok: false, reason: 'failed', detail: 'the daemon did not answer' });
    await t.state.refresh();
    expect([t.snap().team, t.snap().problems]).toEqual([
      'up',
      [{ about: 'team', text: expect.stringContaining('the daemon did not answer') as string }],
    ]);
    t.world.runHook = undefined;
    await t.state.refresh();
    expect(t.snap().problems).toEqual([]);
  });

  it('a feed that ends with not_running makes the snapshot’s team stopped and is not opened again', async () => {
    const t = await start({ arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'a')]), open: 'c1' });
    expect(t.world.streams).toHaveLength(1);
    t.world.forget();
    const reads = t.world.runReads;
    only(t.world.streams).end('not_running');
    expect(t.snap().team).toBe('stopped');
    await settled();
    // Nothing is asked of it, and the run is not read at once to ask for it again.
    expect([t.world.calls, t.world.streams.length, t.world.runReads]).toEqual([[], 1, reads]);
    // The run says it is down: still nothing.
    t.world.run = runOf(false);
    await t.state.refresh();
    expect([t.snap().team, t.world.streams.length, t.world.calls]).toEqual(['stopped', 1, []]);
    // A start: the run says up, and the feed opens once more, with the chats read again.
    t.world.run = runOf(true);
    await t.state.refresh();
    await t.state.refresh();
    await settled();
    expect([t.snap().team, t.world.streams.length]).toEqual(['up', 2]);
    expect(t.world.lines()).toEqual(['GET /sessions?limit=50', 'GET /sessions/c1/messages?limit=50']);
  });

  it('a feed that ends with another failure is shown and is not opened again either', async () => {
    const t = await start();
    only(t.world.streams).end('unauthenticated');
    expect(t.snap().problems).toEqual([{ about: 'chats', text: expect.stringContaining('unauthenticated') as string }]);
    await t.state.refresh();
    expect(t.world.streams).toHaveLength(1);
  });

  it('the team coming up (an agent_joined seen from another tab) opens the feed once with no reload, and a later second start opens it once more', async () => {
    const t = await start({
      run: runOf(false),
      arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'a')]),
      open: 'c1',
    });
    expect(t.world.streams).toHaveLength(0);
    // Another tab starts the team: the run says up, the channel says an agent joined.
    t.world.run = runOf(true);
    t.world.say({ type: 'agent_joined', agent: AGENT });
    await settled();
    expect([t.snap().team, t.world.streams.length]).toEqual(['up', 1]);
    expect(words(t.snap().messages)).toEqual(['user:a']);
    // A second member joins, and a message comes: still one feed.
    t.world.say({ type: 'agent_joined', agent: 'chat-2' });
    t.world.say(input('cv-2', 'c1', 'hi'));
    await settled();
    expect(t.world.streams).toHaveLength(1);
    // The team stops under the page: the feed is closed, and the snapshot says so.
    t.world.run = runOf(false);
    t.world.say({ type: 'agent_left', agent: AGENT, detail: 'stopped' });
    await settled();
    expect([t.snap().team, only(t.world.streams).closed]).toEqual(['stopped', true]);
    // And started again: a second feed, once.
    t.world.run = runOf(true);
    t.world.say({ type: 'agent_joined', agent: AGENT });
    t.world.say({ type: 'agent_joined', agent: 'chat-2' });
    await settled();
    expect([t.snap().team, t.world.streams.length, t.world.streams[1]?.closed]).toEqual(['up', 2, false]);
  });

  it('the run is read when a message of the channel can change it, not for a message of the history, and again after a gap', async () => {
    const t = await start();
    const reads = t.world.runReads;
    t.world.say(input('cv-1', 'c1', 'a', { history: true }));
    t.world.say(output('cv-1', 'c1', 'b', { history: true }));
    expect(t.world.runReads).toBe(reads);
    t.world.say(input('cv-2', 'c1', 'c'));
    expect(t.world.runReads).toBe(reads + 1);
    t.world.say({ type: 'agent_left', agent: AGENT, detail: 'x' });
    expect(t.world.runReads).toBe(reads + 2);
    t.world.say({ type: 'gap' });
    expect(t.world.runReads).toBe(reads + 3);
  });

  it('an error of the channel is shown as a failure of the team', async () => {
    const t = await start();
    t.world.say({ type: 'error', reason: 'stream_cut', detail: 'the watch was cut' });
    expect(t.snap().problems).toEqual([
      { about: 'team', text: expect.stringContaining('the watch was cut') as string },
    ]);
  });
});

describe('the person’s actions', () => {
  it('rename sends the title, shows the saved one and says it worked; a refusal says it did not and is shown', async () => {
    const t = await start({ arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'a')]), open: 'c1' });
    t.world.forget();
    expect(await t.state.rename('c1', 'Plants')).toBe(true);
    expect(t.world.lines()).toEqual(['PATCH /sessions/c1 {"title":"Plants"}']);
    expect(t.snap().sessions.map((s) => s.title)).toEqual(['Plants']);
    t.world.hooks.set('PATCH /sessions/c1', () => refused(400, 'bad_request'));
    expect(await t.state.rename('c1', '')).toBe(false);
    expect(t.snap().sessions.map((s) => s.title)).toEqual(['Plants']);
    expect(t.snap().problems).toEqual([{ about: 'action', text: expect.stringContaining('bad_request') as string }]);
    t.world.hooks.delete('PATCH /sessions/c1');
    expect(await t.state.rename('c1', 'Gardens')).toBe(true);
    expect(t.snap().problems).toEqual([]);
  });

  it('remove of a chat that is not answering deletes it and takes it out', async () => {
    const t = await start({
      arrange: (w) => {
        w.chat('c1', [personSays(1, 'cv-1', 'a'), replyOf(2, 'b')]);
        w.chat('c2', [personSays(1, 'cv-2', 'a')], { usedAt: at(0) });
      },
      open: 'c1',
    });
    t.world.forget();
    await t.state.remove('c2');
    expect(t.world.lines()).toEqual(['DELETE /sessions/c2']);
    expect([t.snap().sessions.map((s) => s.id), t.snap().openId]).toEqual([['c1'], 'c1']);
    await t.state.remove('c1');
    expect([t.snap().sessions, t.snap().openId, t.snap().messages]).toEqual([[], undefined, []]);
  });

  it('remove of an answering chat stops, waits for the stopped event, then deletes', async () => {
    const t = await start({ arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'a'), replyOf(2, 'b')]), open: 'c1' });
    const begun = t.world.begin('c1', 'cv-2', 'next');
    t.world.feed(sessionEvent(t.world.chats.get('c1')?.session as Session));
    t.world.feed(messageEvent('c1', begun.reply));
    await settled();
    t.world.forget();
    t.seen.length = 0;
    const removal = t.state.remove('c1');
    await settled();
    // The delete was refused as busy and the reply stopped; nothing more until the stopped event comes.
    expect(t.world.lines()).toEqual(['DELETE /sessions/c1', `POST /sessions/c1/stop {"reply":"${begun.reply.id}"}`]);
    const stopped = only(t.world.chats.get('c1')?.messages.filter((m) => m.state === 'stopped') ?? []);
    t.world.feed(messageEvent('c1', stopped));
    await removal;
    expect(t.world.lines()).toEqual([
      'DELETE /sessions/c1',
      `POST /sessions/c1/stop {"reply":"${begun.reply.id}"}`,
      'GET /sessions/c1/messages?limit=50',
      // The read of the chat before the repeat (R128), then the delete.
      'GET /sessions/c1',
      'DELETE /sessions/c1',
    ]);
    expect([t.snap().sessions, t.snap().openId]).toEqual([[], undefined]);
    // The busy answer was never shown.
    expect(t.seen.flatMap((s) => s.problems)).toEqual([]);
  });

  it('session_busy is retried, not shown: a chat that is not the open one is stopped by the id the stream gave, and waited for [R181]', async () => {
    const t = await start({
      arrange: (w) => {
        w.chat('c1', [personSays(1, 'cv-1', 'a'), replyOf(2, 'b')]);
        w.chat('c2', [personSays(1, 'cv-2', 'a'), replyOf(2, 'b')], { usedAt: at(0) });
      },
      open: 'c1',
    });
    const begun = t.world.begin('c2', 'cv-3', 'next');
    t.world.feed(messageEvent('c2', begun.reply));
    t.world.forget();
    t.seen.length = 0;
    const removal = t.state.remove('c2');
    await settled();
    // The id is known from the stream, so the reply of a chat that is not open is stopped with no read of it.
    expect(t.world.lines()).toEqual(['DELETE /sessions/c2', `POST /sessions/c2/stop {"reply":"${begun.reply.id}"}`]);
    const stopped = only(t.world.chats.get('c2')?.messages.filter((m) => m.state === 'stopped') ?? []);
    t.world.feed(messageEvent('c2', stopped));
    await removal;
    expect(t.world.lines()).toEqual([
      'DELETE /sessions/c2',
      `POST /sessions/c2/stop {"reply":"${begun.reply.id}"}`,
      'GET /sessions/c2',
      'DELETE /sessions/c2',
    ]);
    expect(t.snap().sessions.map((s) => s.id)).toEqual(['c1']);
    expect(t.seen.flatMap((s) => s.problems)).toEqual([]);
  });

  it('a chat that is answering with no reply id known has its newest page read once, and the reply it holds is stopped by its id [R181]', async () => {
    const t = await start({
      arrange: (w) => {
        w.chat('c1', [personSays(1, 'cv-1', 'a'), replyOf(2, 'b')]);
        w.chat('c2', [personSays(1, 'cv-2', 'a'), replyOf(2, 'b')], { usedAt: at(0) });
        w.begin('c2', 'cv-3', 'next');
      },
      open: 'c1',
    });
    // The list says c2 is answering; no event of the stream said which reply.
    expect(t.snap().sessions.find((s) => s.id === 'c2')?.answering).toBe(true);
    t.world.forget();
    const removal = t.state.remove('c2');
    await settled();
    expect(t.world.lines()).toEqual([
      'DELETE /sessions/c2',
      'GET /sessions/c2/messages?limit=50',
      'POST /sessions/c2/stop {"reply":"m-r4"}',
    ]);
    const stopped = only(t.world.chats.get('c2')?.messages.filter((m) => m.state === 'stopped') ?? []);
    t.world.feed(messageEvent('c2', stopped));
    await removal;
    expect(t.world.lines().slice(3)).toEqual(['GET /sessions/c2', 'DELETE /sessions/c2']);
    expect(t.snap().sessions.map((s) => s.id)).toEqual(['c1']);
  });

  it('a page that holds no reply being written is not stopped: nothing is asked, and the delete goes on after the wait', async () => {
    const t = await start({
      arrange: (w) => {
        w.chat('c1', [personSays(1, 'cv-1', 'a'), replyOf(2, 'b')]);
        w.chat('c2', [personSays(1, 'cv-2', 'a'), replyOf(2, 'b')], { usedAt: at(0) });
        w.begin('c2', 'cv-3', 'next');
      },
      open: 'c1',
    });
    // The reply finishes after the delete was refused and before the page is read: its page has no row to stop.
    const chat = only([...t.world.chats.values()].filter((c) => c.session.id === 'c2'));
    t.world.hooks.set('GET /sessions/c2/messages', (call) => {
      chat.messages[chat.messages.length - 1] = replyOf(4, 'Done.');
      chat.session = sessionOf('c2', chat.messages, { answering: false, title: chat.session.title });
      return t.world.route(call);
    });
    t.world.forget();
    const removal = t.state.remove('c2');
    await settled();
    expect(t.world.lines()).toEqual(['DELETE /sessions/c2', 'GET /sessions/c2/messages?limit=50']);
    t.win.now = WAIT_MS;
    t.win.runFrames(WAIT_MS);
    await removal;
    expect(t.world.lines().filter((l) => l.startsWith('POST'))).toEqual([]);
  });

  it('the wait for the stopped event ends after 20 s, then the chat is read and deleted if it is no longer answering', async () => {
    const t = await start({
      arrange: (w) => {
        w.chat('c1', [personSays(1, 'cv-1', 'a'), replyOf(2, 'b')]);
        w.chat('c2', [personSays(1, 'cv-2', 'a'), replyOf(2, 'b')], { usedAt: at(0) });
      },
      open: 'c1',
    });
    const begun = t.world.begin('c2', 'cv-3', 'next');
    t.world.feed(messageEvent('c2', begun.reply));
    t.world.forget();
    const removal = t.state.remove('c2');
    await settled();
    // The stop ends the reply, but its event is lost: nothing comes.
    const stop = `POST /sessions/c2/stop {"reply":"${begun.reply.id}"}`;
    t.win.now = JUST_BEFORE;
    t.win.runFrames(JUST_BEFORE);
    await settled();
    expect(t.world.lines()).toEqual(['DELETE /sessions/c2', stop]);
    t.win.now = WAIT_MS;
    t.win.runFrames(WAIT_MS);
    await removal;
    expect(t.world.lines()).toEqual(['DELETE /sessions/c2', stop, 'GET /sessions/c2', 'DELETE /sessions/c2']);
    expect(t.snap().problems).toEqual([]);
  });

  it('remove repeats at most three times and then shows that the chat is still answering', async () => {
    const t = await start({
      arrange: (w) => {
        w.chat('c1', [personSays(1, 'cv-1', 'a'), replyOf(2, 'b')]);
        w.chat('c2', [personSays(1, 'cv-2', 'a'), replyOf(2, 'b')], { usedAt: at(0) });
        w.begin('c2', 'cv-3', 'next');
        // A stop that does not end the reply.
        w.hooks.set('POST /sessions/c2/stop', () => answer({ stopped: false }));
      },
      open: 'c1',
    });
    t.world.forget();
    const removal = t.state.remove('c2');
    // Each wait ends by its time: the reply is never finished.
    for (let round = 1; round <= 3; round++) {
      await settled();
      t.win.now = round * WAIT_MS;
      t.win.runFrames(round * WAIT_MS);
    }
    await removal;
    expect(t.world.lines().filter((l) => l === 'DELETE /sessions/c2')).toHaveLength(1);
    expect(t.world.lines().filter((l) => l === 'GET /sessions/c2')).toHaveLength(3);
    // The id was read once, and the reply stopped by it at each repeat.
    expect(t.world.lines().filter((l) => l === 'GET /sessions/c2/messages?limit=50')).toHaveLength(1);
    expect(t.world.lines().filter((l) => l === 'POST /sessions/c2/stop {"reply":"m-r4"}')).toHaveLength(3);
    expect(t.snap().problems).toEqual([{ about: 'action', text: expect.stringContaining('answering') as string }]);
    // Both are still there, the one that was begun later first.
    expect(t.snap().sessions.map((s) => s.id)).toEqual(['c2', 'c1']);
  });

  it('the read before a repeat that finds the chat gone ends the removal, and one that fails shows its failure and deletes nothing more', async () => {
    const t = await start({
      arrange: (w) => {
        w.chat('c1', [personSays(1, 'cv-1', 'a')]);
        w.chat('c2', [personSays(1, 'cv-2', 'a'), replyOf(2, 'b')], { usedAt: at(0) });
        w.begin('c2', 'cv-3', 'next');
      },
      open: 'c1',
    });
    t.world.forget();
    const removal = t.state.remove('c2');
    await settled();
    // Someone else deleted it meanwhile.
    t.world.chats.delete('c2');
    t.world.feed({ t: 'deleted', id: 'c2' });
    await removal;
    expect(t.world.lines()).toEqual([
      'DELETE /sessions/c2',
      'GET /sessions/c2/messages?limit=50',
      'POST /sessions/c2/stop {"reply":"m-r4"}',
    ]);
    expect(t.snap().sessions.map((s) => s.id)).toEqual(['c1']);
    // The read fails: shown, and no second delete.
    t.world.chat('c3', [personSays(1, 'cv-4', 'a'), replyOf(2, 'b')], { usedAt: at(0) });
    t.world.begin('c3', 'cv-5', 'next');
    t.world.feed(sessionEvent(sessionOf('c3', [personSays(1, 'cv-4', 'a')], { answering: true, usedAt: at(0) })));
    t.world.hooks.set('GET /sessions/c3', () => refused(SERVER_FAULT, 'store_damaged'));
    t.world.forget();
    const second = t.state.remove('c3');
    await settled();
    t.win.now = WAIT_MS * 5;
    t.win.runFrames(WAIT_MS * 5);
    await second;
    expect(t.world.lines()).toEqual([
      'DELETE /sessions/c3',
      'GET /sessions/c3/messages?limit=50',
      'POST /sessions/c3/stop {"reply":"m-r4"}',
      'GET /sessions/c3',
    ]);
    expect(t.snap().problems).toEqual([{ about: 'action', text: expect.stringContaining('store_damaged') as string }]);
  });

  it('a rename or a delete answered unconfirmed (the agent was stopping, R253) shows the server words that it may already have been done', async () => {
    const words = 'what it asked may already have been done';
    const unconfirmed = (): Reply => answer({ code: 'unconfirmed', message: words, retryable: true }, 503);
    const t = await start({ arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'a')]) });
    t.world.hooks.set('PATCH /sessions/c1', unconfirmed);
    t.world.hooks.set('DELETE /sessions/c1', unconfirmed);
    t.world.forget();
    expect(await t.state.rename('c1', 'New title')).toBe(false);
    // Led by what is known: it may have been renamed, so never "could not be renamed".
    expect(t.snap().problems).toEqual([
      { about: 'action', text: `The chat may not have been renamed (unconfirmed: ${words})` },
    ]);
    await t.state.remove('c1');
    // Not repeated: a delete is asked again by the person, once the team is back.
    expect(t.world.lines()).toEqual(['PATCH /sessions/c1 {"title":"New title"}', 'DELETE /sessions/c1']);
    expect(t.snap().problems).toEqual([
      { about: 'action', text: `The chat may not have been deleted (unconfirmed: ${words})` },
    ]);
  });

  it('a delete that is refused for another reason is shown at once and not repeated', async () => {
    const t = await start({ arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'a')]) });
    t.world.hooks.set('DELETE /sessions/c1', () => refused(SERVER_FAULT, 'save_failed', true));
    t.world.forget();
    await t.state.remove('c1');
    expect(t.world.lines()).toEqual(['DELETE /sessions/c1']);
    expect(t.snap().problems).toEqual([{ about: 'action', text: expect.stringContaining('save_failed') as string }]);
    expect(t.snap().sessions.map((s) => s.id)).toEqual(['c1']);
  });

  it('a destroyed state ends a removal that is waiting, and no answer reaches it after', async () => {
    const t = await start({
      arrange: (w) => {
        w.chat('c1', [personSays(1, 'cv-1', 'a')]);
        w.chat('c2', [personSays(1, 'cv-2', 'a'), replyOf(2, 'b')], { usedAt: at(0) });
        w.begin('c2', 'cv-3', 'next');
      },
      open: 'c1',
    });
    t.world.forget();
    const removal = t.state.remove('c2');
    await settled();
    t.state.destroy();
    await removal;
    expect(t.world.lines()).toEqual([
      'DELETE /sessions/c2',
      'GET /sessions/c2/messages?limit=50',
      'POST /sessions/c2/stop {"reply":"m-r4"}',
    ]);
  });
});

describe('a rename, and a session or a list, do not start or end a reply', () => {
  /** The rename's answer is held: the chat is as it was when it was renamed. */
  function holdRename(t: Started): () => void {
    let release: (() => void) | undefined;
    t.world.hooks.set('PATCH /sessions/c1', (call) => {
      t.world.hooks.delete('PATCH /sessions/c1');
      const chat = only([...t.world.chats.values()]);
      chat.session = { ...chat.session, title: String((call.body as Fields).title) };
      const answered = answer(structuredClone(chat.session));
      return new Promise<Reply>((resolve) => {
        release = () => {
          resolve(answered);
        };
      });
    });
    return () => {
      release?.();
    };
  }

  it('a rename answered after the reply finished does not bring the reply back', async () => {
    const t = await start({
      arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'first'), replyOf(2, 'Earlier.')]),
      open: 'c1',
    });
    const begun = t.world.begin('c1', 'cv-2', 'next');
    t.world.feed(sessionEvent(t.world.chats.get('c1')?.session as Session));
    t.world.feed(messageEvent('c1', begun.reply));
    await settled();
    const release = holdRename(t);
    const renaming = t.state.rename('c1', 'Plants');
    await settled();
    // The reply finishes, and the stream says so, before the rename's answer (made while it was answering) comes.
    const done = t.world.finish('c1', 'Done.');
    t.world.feed(sessionEvent(t.world.chats.get('c1')?.session as Session));
    t.world.feed(messageEvent('c1', done));
    await settled();
    expect([t.snap().answering, t.snap().live]).toEqual([false, undefined]);
    release();
    expect(await renaming).toBe(true);
    await settled();
    expect([t.snap().answering, t.snap().live]).toEqual([false, undefined]);
    expect(t.snap().sessions.map((s) => [s.title, s.answering])).toEqual([['Plants', false]]);
  });

  it('a rename answered after the chat was deleted does not bring the chat back', async () => {
    const t = await start({ arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'a')]), open: 'c1' });
    const release = holdRename(t);
    const renaming = t.state.rename('c1', 'Plants');
    await settled();
    await t.state.remove('c1');
    expect([t.snap().sessions, t.snap().openId]).toEqual([[], undefined]);
    release();
    await renaming;
    expect([t.snap().sessions, t.snap().openId]).toEqual([[], undefined]);
  });

  it('a rename sets the title alone: what the stream said of the chat meanwhile stays', async () => {
    const t = await start({ arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'a')]), open: 'c1' });
    const release = holdRename(t);
    const renaming = t.state.rename('c1', 'Plants');
    await settled();
    const newer = sessionOf('c1', [personSays(1, 'cv-1', 'a'), replyOf(2, 'b'), personSays(3, 'cv-3', 'c')], {
      title: 'Chat c1',
    });
    t.world.feed(sessionEvent(newer));
    release();
    await renaming;
    expect(t.snap().sessions.map((s) => [s.title, s.messages, s.usedAt])).toEqual([['Plants', 3, newer.usedAt]]);
  });

  it('a session event that says answering starts no reply, and neither does a list: only the stream’s message and a page do', async () => {
    const t = await start({
      arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'first'), replyOf(2, 'Earlier.')]),
      open: 'c1',
    });
    t.world.feed(sessionEvent(sessionOf('c1', [personSays(1, 'cv-1', 'first')], { answering: true })));
    expect([t.snap().answering, t.snap().live]).toEqual([false, undefined]);
    // The list says the chat is answering (a stale answer): still no reply is begun by it.
    const chat = only([...t.world.chats.values()]);
    chat.session = { ...chat.session, answering: true };
    t.world.streams[0]?.reset();
    await settled();
    expect(t.snap().sessions.map((s) => s.answering)).toEqual([true]);
    expect([t.snap().answering, t.snap().live]).toEqual([false, undefined]);
  });
});

describe('what the first run of the review found: faults the tests let through', () => {
  /** A read of the chats held by the test until it lets it go; the answer is the server's as it is now. */
  function holdList(t: Started): () => void {
    let release: (() => void) | undefined;
    t.world.hooks.set('GET /sessions', (call) => {
      t.world.hooks.delete('GET /sessions');
      const now = t.world.route(call);
      return new Promise<Reply>((resolve) => {
        release = () => {
          resolve(now);
        };
      });
    });
    return () => {
      release?.();
    };
  }

  it('a chat deleted while the list is being read does not come back from that list', async () => {
    const t = await start({
      arrange: (w) => {
        w.chat('c1', [personSays(1, 'cv-1', 'a')]);
        w.chat('c2', [personSays(1, 'cv-2', 'a')], { usedAt: at(0) });
      },
    });
    const release = holdList(t);
    t.world.streams[0]?.reset();
    await settled();
    t.world.feed({ t: 'deleted', id: 'c2' });
    release();
    await settled();
    expect(t.snap().sessions.map((s) => s.id)).toEqual(['c1']);
  });

  it('a usage event while the list is being read is not overwritten by that list', async () => {
    const t = await start({ arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'a')]) });
    const release = holdList(t);
    t.world.streams[0]?.reset();
    await settled();
    t.world.feed({ t: 'usage', usage: { bytes: 5, limit: 6 } });
    release();
    await settled();
    expect(t.snap().usage).toEqual({ bytes: 5, limit: 6 });
  });

  it('a newest page that starts right after the newest message held keeps the older pages', async () => {
    const messages: Message[] = [];
    for (let seq = 1; seq <= 7; seq++)
      messages.push(seq % 2 === 1 ? personSays(seq, `cv-${String(seq)}`, 'q') : replyOf(seq, 'a'));
    const t = await start({
      arrange: (w) => {
        w.pageSize = 3;
        w.chat('c1', messages);
      },
      open: 'c1',
    });
    expect(t.snap().messages.map((m) => m.seq)).toEqual([5, 6, 7]);
    // Three more: the newest page (8, 9, 10) begins at the newest held plus one, with nothing between.
    const chat = only([...t.world.chats.values()]);
    chat.messages.push(replyOf(8, 'a'), personSays(9, 'cv-9', 'q'), replyOf(10, 'a'));
    t.world.feed(messageEvent('c1', replyOf(10, 'a')));
    await settled();
    expect([t.snap().messages.map((m) => m.seq), t.snap().hasOlder]).toEqual([[5, 6, 7, 8, 9, 10], true]);
  });

  it('the words of two calls that no model_start separates are two parts', async () => {
    const t = await start({ arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'a')]), open: 'c1' });
    const begun = t.world.begin('c1', 'cv-2', 'next');
    t.world.feed(messageEvent('c1', begun.reply));
    await settled();
    t.world.say(delta('c1', 'k1', 'One.'));
    t.world.say(delta('c1', 'k2', 'Two.'));
    expect(t.snap().live).toEqual({ parts: ['One.', 'Two.'] });
  });

  it('a team that stops takes the reply it was writing away, and keeps the saved row', async () => {
    const t = await start({ arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'a')]), open: 'c1' });
    const begun = t.world.begin('c1', 'cv-2', 'next');
    t.world.feed(messageEvent('c1', begun.reply));
    await settled();
    t.world.say(modelStart('c1', 'k1'));
    t.world.say(delta('c1', 'k1', 'Half'));
    expect(t.snap().live).toEqual({ parts: ['Half'] });
    t.world.run = runOf(false);
    t.world.say({ type: 'agent_left', agent: AGENT, detail: 'stopped' });
    await settled();
    const snap = t.snap();
    expect([snap.team, snap.answering, snap.live]).toEqual(['stopped', false, undefined]);
    expect(snap.messages.at(-1)).toMatchObject({ id: begun.reply.id, state: 'answering' });
    // The team starts again and a reply begins: none of the words of the one that was cut are its own.
    t.world.run = runOf(true);
    // The page of the chat is not read again yet when the next reply begins, so that nothing but what the state kept can show.
    t.world.hooks.set('GET /sessions/c1/messages', () => new Promise<Reply>(() => undefined));
    t.world.say({ type: 'agent_joined', agent: AGENT });
    await settled();
    const next = t.world.begin('c1', 'cv-3', 'again');
    t.world.feed(messageEvent('c1', next.reply));
    await settled();
    expect(t.snap().live).toEqual({ parts: [] });
  });
});

describe('a reply in the middle (R182)', () => {
  it('a page loaded in the middle of a reply shows what is saved so far as its words, and keeps the row with its cards', async () => {
    const t = await start({
      arrange: (w) => {
        const chat = w.chat('c1', [personSays(1, 'cv-1', 'first'), replyOf(2, 'Earlier.')]);
        w.begin('c1', 'cv-2', 'What do plants need?');
        const row = saveSoFar(chat, ['Let me check.']);
        chat.messages[chat.messages.length - 1] = {
          ...row,
          searches: [{ query: 'low light plants', at: at(5), ok: true, results: 4, sites: 3 }],
        };
      },
      open: 'c1',
    });
    const snap = t.snap();
    expect([snap.answering, snap.live]).toEqual([true, { parts: ['Let me check.'] }]);
    expect(snap.messages.at(-1)).toMatchObject({ state: 'answering', searches: [{ query: 'low light plants' }] });
  });

  it('a saved row with more than the words shown is taken, and one that comes back older takes none away', async () => {
    const t = await start({
      arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'first'), replyOf(2, 'Earlier.')]),
      open: 'c1',
    });
    const begun = t.world.begin('c1', 'cv-2', 'next');
    t.world.feed(messageEvent('c1', begun.reply));
    await settled();
    t.world.say(modelStart('c1', 'k1'));
    t.world.say(delta('c1', 'k1', 'First. '));
    t.world.say(modelStart('c1', 'k2'));
    t.world.say(delta('c1', 'k2', 'Second'));
    expect(t.snap().live).toEqual({ parts: ['First. ', 'Second'] });
    const chat = only([...t.world.chats.values()]);
    const again = async (texts: string[]): Promise<void> => {
      t.world.feed(messageEvent('c1', saveSoFar(chat, texts)));
      await settled();
    };
    // The page is from before the second round: fewer parts, and none of the words shown goes.
    await again(['First. ']);
    expect(t.snap().live).toEqual({ parts: ['First. ', 'Second'] });
    // The same parts, shorter: none goes either.
    await again(['First. ', 'Sec']);
    expect(t.snap().live).toEqual({ parts: ['First. ', 'Second'] });
    // The same parts, with more words saved than the stream brought (a word was missed): the saved ones are taken.
    await again(['First. ', 'Second words saved.']);
    expect(t.snap().live).toEqual({ parts: ['First. ', 'Second words saved.'] });
    // More parts: taken, and the next words are a part of their own.
    await again(['First. ', 'Second words saved.', 'Third.']);
    expect(t.snap().live).toEqual({ parts: ['First. ', 'Second words saved.', 'Third.'] });
    // The calls whose words were shown when the page was read are in the saved parts: their later words are late (N1).
    t.world.say(delta('c1', 'k2', ' (late)'));
    expect(t.snap().live).toEqual({ parts: ['First. ', 'Second words saved.', 'Third.'] });
    // A call that none of them is goes on, as a part of its own.
    t.world.say(modelStart('c1', 'k4'));
    t.world.say(delta('c1', 'k4', 'Fourth.'));
    expect(t.snap().live).toEqual({ parts: ['First. ', 'Second words saved.', 'Third.', 'Fourth.'] });
  });

  it('words that come before the stream says a reply began are kept for it', async () => {
    const t = await start({ arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'a')]), open: 'c1' });
    // The watch is a connection of its own: its words can come before the feed's event.
    t.world.say(modelStart('c1', 'k1'));
    t.world.say(delta('c1', 'k1', 'Early '));
    expect(t.snap().live).toBeUndefined();
    const begun = t.world.begin('c1', 'cv-2', 'next');
    t.world.feed(messageEvent('c1', begun.reply));
    await settled();
    t.world.say(delta('c1', 'k1', 'words.'));
    expect(t.snap().live).toEqual({ parts: ['Early words.'] });
  });

  it('words of a reply that was seen to end are late, and are not kept for the next', async () => {
    const t = await start({ arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'a')]), open: 'c1' });
    const begun = t.world.begin('c1', 'cv-2', 'next');
    t.world.feed(messageEvent('c1', begun.reply));
    await settled();
    const done = t.world.finish('c1', 'Done.');
    t.world.feed(messageEvent('c1', done));
    await settled();
    t.world.say(delta('c1', 'k1', 'late words'));
    const next = t.world.begin('c1', 'cv-3', 'again');
    t.world.feed(messageEvent('c1', next.reply));
    await settled();
    expect(t.snap().live).toEqual({ parts: [] });
  });
});

describe('the press of Send (R182)', () => {
  const send = (chat: string, key = 'k-1', text = 'What do plants need?'): Sending => ({ chat, key, text });

  it('opens the chat, and shows the reply as begun and the words as waiting, with the team stopped, asking nothing of it', async () => {
    const t = await start({ run: runOf(false) });
    t.state.sending(send('c9'));
    const snap = t.snap();
    expect([snap.openId, snap.team, snap.answering, snap.live]).toEqual(['c9', 'stopped', true, { parts: [] }]);
    expect(snap.waiting).toEqual([{ key: 'k-1', text: 'What do plants need?', state: 'held' }]);
    expect([t.world.calls, t.world.streams]).toEqual([[], []]);
  });

  it('a read that says the team is still not up changes nothing, and the words stay through its start', async () => {
    const t = await start({ run: runOf(false) });
    t.state.sending(send('c9'));
    await t.state.refresh();
    t.world.say({ type: 'agent_joined', agent: AGENT });
    await settled();
    expect([t.snap().answering, t.snap().live, t.snap().waiting.map((w) => w.key)]).toEqual([
      true,
      { parts: [] },
      ['k-1'],
    ]);
    // The team starts; the feed opens, and the chat is not there yet.
    t.world.run = runOf(true);
    t.world.say({ type: 'agent_joined', agent: AGENT });
    await settled();
    expect([t.snap().team, t.snap().live, t.snap().waiting.map((w) => w.key)]).toEqual(['up', { parts: [] }, ['k-1']]);
    // The agent takes it in: the saved message is the person's words, the row the reply, and nothing waits.
    t.world.say(modelStart('c9', 'k1'));
    t.world.say(delta('c9', 'k1', 'Light.'));
    const begun = t.world.begin('c9', 'cv-1', 'What do plants need?');
    t.world.feed(sessionEvent(t.world.chats.get('c9')?.session as Session));
    t.world.feed(messageEvent('c9', begun.reply));
    await settled();
    const snap = t.snap();
    expect(snap.waiting).toEqual([]);
    expect(snap.live).toEqual({ parts: ['Light.'] });
    expect(words(snap.messages)).toEqual(['user:What do plants need?', 'assistant:']);
  });

  it('a send that fails takes the reply and the waiting words away, and the daemon’s held prompt under its key is the one item', async () => {
    const held: HeldPrompt = { key: 'k-1', thread: 'c9', text: 'What do plants need?', state: 'held' };
    const t = await start({ run: runOf(false) });
    t.state.sending(send('c9'));
    // The daemon holds it under the same key: one item, not two.
    t.world.run = runOf(false, [held]);
    await t.state.refresh();
    expect(t.snap().waiting.map((w) => w.key)).toEqual(['k-1']);
    t.world.run = runOf(false);
    await t.state.refresh();
    expect(t.snap().waiting.map((w) => w.key)).toEqual(['k-1']);
    t.state.sendFailed('k-1');
    expect([t.snap().live, t.snap().answering, t.snap().waiting]).toEqual([undefined, false, []]);
    // A key it does not know changes nothing.
    t.state.sending(send('c9', 'k-2'));
    t.state.sendFailed('k-1');
    expect(t.snap().waiting.map((w) => w.key)).toEqual(['k-2']);
  });

  it('a send that fails after the stream saw its reply begin leaves the reply, which is being written', async () => {
    const t = await start({ arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'a'), replyOf(2, 'b')]), open: 'c1' });
    t.state.sending(send('c1'));
    const begun = t.world.begin('c1', 'cv-2', 'What do plants need?');
    t.world.feed(messageEvent('c1', begun.reply));
    // The page that holds the row is not read yet: what the stream said is all there is to go by.
    t.state.sendFailed('k-1');
    expect([t.snap().answering, t.snap().live]).toEqual([true, { parts: [] }]);
    await settled();
    expect([t.snap().answering, t.snap().live]).toEqual([true, { parts: [] }]);
  });

  it('words that came before the press are not the send\u2019s reply', async () => {
    const t = await start({ arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'a'), replyOf(2, 'b')]), open: 'c1' });
    t.world.say(modelStart('c1', 'k1'));
    t.world.say(delta('c1', 'k1', 'Words of nobody'));
    t.state.sending(send('c1'));
    expect(t.snap().live).toEqual({ parts: [] });
  });

  it('a reply that begins while the page still holds the words of an earlier one, whose end was lost, starts clean', async () => {
    const t = await start({ arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'a')]), open: 'c1' });
    const first = t.world.begin('c1', 'cv-2', 'one');
    t.world.feed(messageEvent('c1', first.reply));
    await settled();
    t.world.say(modelStart('c1', 'k1'));
    t.world.say(delta('c1', 'k1', 'Words of the first'));
    // The first reply ends and a second begins; only the second\u2019s event reaches the page.
    t.world.finish('c1', 'The first.');
    const second = t.world.begin('c1', 'cv-3', 'two');
    t.world.feed(messageEvent('c1', second.reply));
    expect(t.snap().live).toEqual({ parts: [] });
  });

  it('the team going down takes the reply away and leaves the words waiting', async () => {
    const t = await start({ arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'a'), replyOf(2, 'b')]), open: 'c1' });
    t.state.sending(send('c1'));
    expect([t.snap().answering, t.snap().waiting.map((w) => w.key)]).toEqual([true, ['k-1']]);
    t.world.run = runOf(false);
    t.world.say({ type: 'agent_left', agent: AGENT, detail: 'stopped' });
    await settled();
    expect([t.snap().team, t.snap().answering, t.snap().live, t.snap().waiting.map((w) => w.key)]).toEqual([
      'stopped',
      false,
      undefined,
      ['k-1'],
    ]);
  });

  it('a page read between the press and the stream’s begun event does not end the reply', async () => {
    const t = await start({ arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'a'), replyOf(2, 'b')]), open: 'c1' });
    t.state.sending(send('c1'));
    t.world.streams[0]?.reset();
    await settled();
    expect([t.snap().answering, t.snap().live, t.snap().waiting.map((w) => w.key)]).toEqual([
      true,
      { parts: [] },
      ['k-1'],
    ]);
    // The words that come meanwhile are the reply's, from the press.
    t.world.say(modelStart('c1', 'k1'));
    t.world.say(delta('c1', 'k1', 'Light.'));
    expect(t.snap().live).toEqual({ parts: ['Light.'] });
  });

  it('the channel telling the message takes the waiting words over: one item, then none when it is saved', async () => {
    const t = await start({ arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'a'), replyOf(2, 'b')]), open: 'c1' });
    t.state.sending(send('c1'));
    t.world.say(input('cv-7', 'c1', 'What do plants need?'));
    expect(t.snap().waiting.map((w) => w.key)).toEqual(['cv-7']);
    const begun = t.world.begin('c1', 'cv-7', 'What do plants need?');
    t.world.feed(messageEvent('c1', begun.reply));
    await settled();
    expect(t.snap().waiting).toEqual([]);
  });

  it('a page read after the press that holds only older messages leaves the words waiting', async () => {
    const t = await start({ arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'a'), replyOf(2, 'b')]), open: 'c1' });
    t.state.sending(send('c1'));
    t.world.streams[0]?.reset();
    await settled();
    // c1's page holds user message 1, older than the press: the words still wait.
    expect(t.snap().waiting.map((w) => w.key)).toEqual(['k-1']);
  });

  it('a page read that began before the press does not take the words for saved, though it holds a newer message of the person\u2019s', async () => {
    const t = await start({ arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'a'), replyOf(2, 'b')]), open: 'c1' });
    let release: (() => void) | undefined;
    t.world.hooks.set('GET /sessions/c1/messages', (call) => {
      t.world.hooks.delete('GET /sessions/c1/messages');
      // The page as the server has it when the read is made: it holds a message another tab sent.
      const chat = only([...t.world.chats.values()]);
      chat.messages.push(personSays(3, 'cv-other', 'sent from another tab'));
      const now = t.world.route(call);
      return new Promise<Reply>((resolve) => {
        release = () => {
          resolve(now);
        };
      });
    });
    t.world.streams[0]?.reset();
    await settled();
    t.state.sending(send('c1'));
    release?.();
    await settled();
    expect(t.snap().waiting.map((w) => w.key)).toEqual(['k-1']);
    expect(words(t.snap().messages).at(-1)).toBe('user:sent from another tab');
  });

  it('a press before the chat\u2019s messages were read: an old message of the person\u2019s is not the send, its words are', async () => {
    const t = await start({
      run: runOf(false),
      arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'an old question'), replyOf(2, 'An old answer.')]),
    });
    t.state.sending(send('c1'));
    // The team starts and the page is read: the older message (seq above the 0 that was known) is not the send.
    t.world.run = runOf(true);
    t.world.say({ type: 'agent_joined', agent: AGENT });
    await settled();
    expect(words(t.snap().messages)).toEqual(['user:an old question', 'assistant:An old answer.']);
    expect(t.snap().waiting.map((w) => w.key)).toEqual(['k-1']);
    // The send is saved: the message with its words is the send.
    const begun = t.world.begin('c1', 'cv-2', 'What do plants need?');
    t.world.feed(messageEvent('c1', begun.reply));
    await settled();
    expect(t.snap().waiting).toEqual([]);
  });

  it('words that came for a chat that was then left are not kept for it when it is opened again', async () => {
    const t = await start({
      arrange: (w) => {
        w.chat('c1', [personSays(1, 'cv-1', 'a')]);
        w.chat('c2', [personSays(1, 'cv-2', 'a')], { usedAt: at(0) });
      },
      open: 'c1',
    });
    t.world.say(modelStart('c1', 'k1'));
    t.world.say(delta('c1', 'k1', 'Words for nobody'));
    t.state.open('c2');
    await settled();
    // The page of c1 is not read again yet when a reply of it begins: the words kept for it would be taken for its own.
    t.world.hooks.set('GET /sessions/c1/messages', () => new Promise<Reply>(() => undefined));
    t.state.open('c1');
    const begun = t.world.begin('c1', 'cv-3', 'next');
    t.world.feed(messageEvent('c1', begun.reply));
    expect(t.snap().live).toEqual({ parts: [] });
  });

  it('a send in a chat that was never made is dropped when another chat is opened', async () => {
    const t = await start({ run: runOf(false), arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'a')]) });
    t.state.sending(send('ghost'));
    t.state.open('c1');
    t.state.open('ghost');
    expect(t.snap().waiting).toEqual([]);
  });
});

describe('a chat that is not made yet is not asked for (R128)', () => {
  const fresh = (chat = 'c9'): Sending => ({ chat, key: 'k-1', text: 'What do plants need?', fresh: true });
  const asked = (t: Started): string[] => t.world.lines().filter((line) => line.includes('/sessions/c9'));

  it('a first send to a chat the page has just begun, with the team up, asks nothing of it until the chat is said to be made', async () => {
    const t = await start({ run: runOf(true) });
    t.world.forget();
    t.state.sending(fresh());
    await settled();
    expect(asked(t)).toEqual([]);
    const snap = t.snap();
    expect([snap.openId, snap.messages, snap.problems, snap.live]).toEqual(['c9', [], [], { parts: [] }]);
    expect(snap.waiting).toEqual([{ key: 'k-1', text: 'What do plants need?', state: 'held' }]);
    // The agent makes the chat with the message: the stream says its reply began, and the page reads the chat once.
    const begun = t.world.begin('c9', 'cv-1', 'What do plants need?');
    t.world.feed(messageEvent('c9', begun.reply));
    await settled();
    expect(asked(t)).toEqual(['GET /sessions/c9/messages?limit=50']);
    expect(words(t.snap().messages)).toEqual(['user:What do plants need?', 'assistant:']);
    expect(t.snap().waiting).toEqual([]);
  });

  it('the team coming up after a start does not ask for it either; the session event that says it is made does', async () => {
    const t = await start({ run: runOf(false) });
    t.world.forget();
    t.state.sending(fresh());
    t.world.run = runOf(true);
    t.world.say({ type: 'agent_joined', agent: AGENT });
    await settled();
    expect([t.snap().team, asked(t)]).toEqual(['up', []]);
    expect(t.snap().waiting.map((w) => w.key)).toEqual(['k-1']);
    const begun = t.world.begin('c9', 'cv-1', 'What do plants need?');
    t.world.feed(sessionEvent(t.world.chats.get('c9')?.session as Session));
    await settled();
    expect(asked(t)).toEqual(['GET /sessions/c9/messages?limit=50']);
    expect(words(t.snap().messages)).toEqual(['user:What do plants need?', 'assistant:']);
    expect(begun.reply.state).toBe('answering');
  });

  it('a list that holds the chat lets it be read, and the channel’s own answer says it is made', async () => {
    const t = await start({ run: runOf(true) });
    t.state.sending(fresh());
    await settled();
    t.world.forget();
    t.world.begin('c9', 'cv-1', 'What do plants need?');
    t.world.streams[0]?.reset();
    await settled();
    expect(asked(t)).toEqual(['GET /sessions/c9/messages?limit=50']);
    expect(words(t.snap().messages)).toEqual(['user:What do plants need?', 'assistant:']);
  });

  it('a chat the daemon holds a prompt for that the list does not show is not asked for, and one it shows is', async () => {
    const held: HeldPrompt = { key: 'm-aaaa', thread: 'c9', text: 'hello there', state: 'held' };
    const t = await start({ run: runOf(true, [held]), open: 'c9' });
    expect(asked(t)).toEqual([]);
    expect(t.snap().waiting).toEqual([{ key: 'm-aaaa', text: 'hello there', state: 'held' }]);
    const listed = await start({
      run: runOf(true),
      arrange: (w) => w.chat('c9', [personSays(1, 'cv-1', 'a')]),
      open: 'c9',
    });
    expect(asked(listed)).toEqual(['GET /sessions/c9/messages?limit=50']);
  });

  it('a chat the list does not hold, with a prompt that was not sent for it (R229), is read: its history is shown, and Try again does not hide it', async () => {
    const notSent: HeldPrompt = {
      key: 'm-cccc',
      thread: 'c9',
      text: 'again',
      state: 'not_sent',
      reason: 'module_off',
      detail: 'Tavily is off',
    };
    // The chats cannot be read, so the list does not hold c9; the chat has its history, and a prompt for it was not sent.
    const t = await start({
      run: runOf(true, [notSent]),
      open: 'c9',
      arrange: (w) => {
        w.chat('c9', [personSays(1, 'cv-1', 'an old question'), replyOf(2, 'An old answer.')]);
        w.hooks.set('GET /sessions', () => refused(SERVER_FAULT, 'store_damaged'));
      },
    });
    expect(t.snap().sessions).toEqual([]);
    expect(words(t.snap().messages)).toEqual(['user:an old question', 'assistant:An old answer.']);
    // Try again sends it under its key: the chat is not a new one, and its history stays.
    t.state.sending({ chat: 'c9', key: 'm-cccc', text: 'again' });
    await settled();
    expect(words(t.snap().messages)).toEqual(['user:an old question', 'assistant:An old answer.']);
    expect(asked(t).filter((line) => line.includes('/messages')).length).toBeGreaterThan(0);
  });

  // Leftover 40 (P3 T23 review, M3): a chat the page began is read when the server says it is made: the list holds it, the feed
  // says so, or the channel's answer comes live. All three can be lost (the feed ended for good, and the channel's watch
  // reconnected after a gap, which gives the reply it missed as history). The reply's end is still told, as a replayed message of
  // the channel, and it says the chat is made: the chat is read once.
  describe('the end of a reply that the channel replays (leftover 40)', () => {
    /** A page whose feed has ended for good, and a chat it began that the agent made and answered while it was cut off. */
    async function cutOff(): Promise<Started> {
      const t = await start({ run: runOf(true) });
      t.state.sending(fresh());
      await settled();
      t.world.streams[0]?.end('stream_cut');
      t.world.say({ type: 'gap' });
      await settled();
      t.world.begin('c9', 'cv-1', 'What do plants need?');
      t.world.finish('c9', 'Light and water.');
      t.world.forget();
      return t;
    }
    const replayed = (over: Partial<MessageEvent> = {}): RunEvent =>
      output('cv-1', 'c9', 'Light and water.', { history: true, ...over });

    it('is read once, with its words, whatever else was lost', async () => {
      const t = await cutOff();
      // Nothing says the chat is made yet: the chat is not asked for, and shows only the words that were sent.
      expect([asked(t), t.snap().messages, t.snap().problems.map((p) => p.about)]).toEqual([[], [], ['chats']]);
      t.world.say(replayed());
      await settled();
      expect(asked(t)).toEqual(['GET /sessions/c9/messages?limit=50']);
      expect(words(t.snap().messages)).toEqual(['user:What do plants need?', 'assistant:Light and water.']);
      expect([t.snap().answering, t.snap().waiting]).toEqual([false, []]);
      // The history comes again with every reconnect: it asks for nothing more, so there is no loop.
      t.world.say(replayed());
      t.world.say(replayed({ id: 'out-again' }));
      await settled();
      expect(asked(t).filter((line) => line.includes('/messages'))).toEqual(['GET /sessions/c9/messages?limit=50']);
    });

    it('is read only when it is the open chat that the page has not seen made, and only for a reply', async () => {
      const t = await cutOff();
      // The reply of another chat, an input of this one, and a reply of no chat, say nothing of this chat.
      t.world.say(output('cv-2', 'c-other', 'Other.', { history: true }));
      t.world.say(input('cv-1', 'c9', 'What do plants need?', { history: true }));
      t.world.say(output('cv-3', undefined, 'Stray.', { history: true }));
      await settled();
      expect(asked(t)).toEqual([]);
      // A chat the page is not on is not read for it either, nor is the one it is on read again: the person went to another.
      t.world.chat('c1', [personSays(1, 'cv-7', 'an old question'), replyOf(2, 'An old answer.')]);
      t.state.open('c1');
      await settled();
      t.world.forget();
      t.world.say(replayed());
      await settled();
      expect(t.world.lines()).toEqual([]);
      expect(words(t.snap().messages)).toEqual(['user:an old question', 'assistant:An old answer.']);
    });

    it('asks nothing of a chat that is read already: a page loaded with a chat open, and the history it is given', async () => {
      const t = await start({
        arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'first'), replyOf(2, 'Earlier.')]),
        open: 'c1',
      });
      t.world.forget();
      t.world.say(output('cv-1', 'c1', 'Earlier.', { history: true }));
      await settled();
      expect(t.world.lines()).toEqual([]);
    });
  });

  it('a send to a chat the page did not begin (no `fresh`) is read when the team comes up, as it always was', async () => {
    const t = await start({ run: runOf(false), arrange: (w) => w.chat('c9', [personSays(1, 'cv-1', 'old')]) });
    t.state.sending({ chat: 'c9', key: 'k-1', text: 'again' });
    t.world.run = runOf(true);
    t.world.say({ type: 'agent_joined', agent: AGENT });
    await settled();
    expect(asked(t).filter((line) => line.includes('/messages'))).not.toEqual([]);
  });
});

describe('what the page keeps, and what it asks, as the chats and the team go', () => {
  it('a chat that is gone after a reset closes, and the chats list loses it', async () => {
    const t = await start({
      arrange: (w) => {
        w.chat('c1', [personSays(1, 'cv-1', 'a'), replyOf(2, 'b')]);
        w.chat('c2', [personSays(1, 'cv-2', 'a')], { usedAt: at(0) });
      },
      open: 'c1',
    });
    expect(words(t.snap().messages)).toEqual(['user:a', 'assistant:b']);
    // Deleted while the feed was cut: its `deleted` event was lost, and a reset follows.
    t.world.chats.delete('c1');
    t.world.streams[0]?.reset();
    await settled();
    const snap = t.snap();
    expect([snap.openId, snap.messages, snap.sessions.map((s) => s.id)]).toEqual([undefined, [], ['c2']]);
  });

  it('a chat that is made after the list was read is not forgotten by that list', async () => {
    const t = await start({ arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'a')]) });
    let release: (() => void) | undefined;
    t.world.hooks.set('GET /sessions', (call) => {
      t.world.hooks.delete('GET /sessions');
      const now = t.world.route(call);
      return new Promise<Reply>((resolve) => {
        release = () => {
          resolve(now);
        };
      });
    });
    t.world.streams[0]?.reset();
    await settled();
    t.world.feed(sessionEvent(sessionOf('c2', [personSays(1, 'cv-2', 'b')], { usedAt: at(9) })));
    release?.();
    await settled();
    expect(t.snap().sessions.map((s) => s.id)).toEqual(['c2', 'c1']);
  });

  it('nothing is asked after destroy: no call, no read of the run, no change', async () => {
    const t = await start({ arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'a')]), open: 'c1' });
    t.state.destroy();
    t.world.forget();
    const reads = t.world.runReads;
    const seen = t.seen.length;
    await t.state.remove('c1');
    await t.state.refresh();
    expect(await t.state.rename('c1', 'Plants')).toBe(false);
    await t.state.stop();
    await t.state.older();
    t.state.open('c2');
    t.state.sending({ chat: 'c1', key: 'k-1', text: 'What do plants need?' });
    t.state.sendFailed('k-1');
    expect([t.world.lines(), t.world.runReads, t.seen.length]).toEqual([[], reads, seen]);
    expect(t.snap().openId).toBe('c1');
  });

  it('a message told and saved does not wait again when its row is older than the newest page', async () => {
    const messages: Message[] = [personSays(1, 'cv-1', 'old question'), replyOf(2, 'old answer')];
    const t = await start({
      arrange: (w) => {
        w.pageSize = 3;
        w.chat('c1', messages);
      },
      open: 'c1',
    });
    t.world.say(input('cv-1', 'c1', 'old question'));
    t.world.say(output('cv-1', 'c1', 'old answer'));
    expect(t.snap().waiting).toEqual([]);
    // Many more messages: the newest page no longer holds the row of cv-1.
    const chat = only([...t.world.chats.values()]);
    for (let seq = 3; seq <= 12; seq++)
      chat.messages.push(seq % 2 === 1 ? personSays(seq, `cv-${String(seq)}`, 'q') : replyOf(seq, 'a'));
    t.world.feed(messageEvent('c1', replyOf(12, 'a')));
    await settled();
    expect(t.snap().messages.map((m) => m.seq)).toEqual([10, 11, 12]);
    expect(t.snap().waiting).toEqual([]);
  });

  it('a message told before it was saved is not waiting again when a later page leaves its row out', async () => {
    const t = await start({
      arrange: (w) => {
        w.pageSize = 3;
        w.chat('c1', [personSays(1, 'cv-1', 'a'), replyOf(2, 'b')]);
      },
      open: 'c1',
    });
    t.world.say(input('cv-3', 'c1', 'new question'));
    expect(t.snap().waiting.map((w) => w.key)).toEqual(['cv-3']);
    const chat = only([...t.world.chats.values()]);
    chat.messages.push(personSays(3, 'cv-3', 'new question'), replyOf(4, 'c'));
    t.world.feed(messageEvent('c1', replyOf(4, 'c')));
    await settled();
    expect([t.snap().messages.map((m) => m.seq), t.snap().waiting]).toEqual([[1, 2, 3, 4], []]);
    // Ten more: the newest page no longer holds the row of cv-3, and the question is not waiting again.
    for (let seq = 5; seq <= 14; seq++)
      chat.messages.push(seq % 2 === 1 ? personSays(seq, `cv-${String(seq)}`, 'q') : replyOf(seq, 'a'));
    t.world.feed(messageEvent('c1', replyOf(14, 'a')));
    await settled();
    expect([t.snap().messages.map((m) => m.seq), t.snap().waiting]).toEqual([[12, 13, 14], []]);
  });

  it('what the channel told of a chat that is not held is forgotten when the chats are read', async () => {
    const t = await start({ arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'a')]), open: 'c1' });
    t.world.say(input('cv-5', 'ghost', 'told of a chat that does not exist'));
    t.world.streams[0]?.reset();
    await settled();
    t.state.open('ghost');
    await settled();
    expect(t.snap().waiting).toEqual([]);
  });

  it('a second not_running in the same start is not opened again until the team is seen down and then up', async () => {
    const t = await start({ arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'a')]), open: 'c1' });
    only(t.world.streams).end('not_running');
    expect(t.snap().team).toBe('stopped');
    // The first end is a race of the start: the run still says up, and the next read opens the feed once more (N4).
    await t.state.refresh();
    await settled();
    expect([t.snap().team, t.world.streams.length]).toEqual(['up', 2]);
    // The second end in the same start is for good: the run says up still, and nothing opens the feed again.
    only(t.world.streams, 1).end('not_running');
    await t.state.refresh();
    t.world.say(input('cv-2', 'c1', 'hello'));
    await settled();
    expect([t.snap().team, t.world.streams.length]).toEqual(['stopped', 2]);
    // Seen down, then up: once more.
    t.world.run = runOf(false);
    await t.state.refresh();
    t.world.run = runOf(true);
    await t.state.refresh();
    await t.state.refresh();
    expect([t.snap().team, t.world.streams.length]).toEqual(['up', 3]);
  });
});

describe('the call of a text part (R191)', () => {
  /** An assistant message as a server sends it, with the parts it has. */
  const sent = (parts: unknown[]): unknown => ({ ...baseAssistant, parts });

  it('a text part keeps its `call` when it is a string of 1 to 64 characters', () => {
    const longest = 'c'.repeat(64);
    const message = readMessage(
      sent([
        { kind: 'text', text: 'a', call: 'k1' },
        { kind: 'text', text: 'b', call: longest },
      ]),
    );
    expect(message?.parts).toStrictEqual([
      { kind: 'text', text: 'a', call: 'k1' },
      { kind: 'text', text: 'b', call: longest },
    ]);
  });

  it('a `call` is counted in characters, as a schema counts them: 40 of two UTF-16 units each are 40', () => {
    const emoji = '\u{1F600}'.repeat(40);
    const message = readMessage(sent([{ kind: 'text', text: 'a', call: emoji }]));
    expect(message?.parts).toStrictEqual([{ kind: 'text', text: 'a', call: emoji }]);
    const tooMany = readMessage(sent([{ kind: 'text', text: 'a', call: '\u{1F600}'.repeat(65) }]));
    expect(tooMany?.parts).toStrictEqual([{ kind: 'text', text: 'a' }]);
  });

  it('a `call` that is not well formed is dropped alone: the part and its text stay', () => {
    const bad: unknown[] = ['', 'c'.repeat(65), 7, null, ['k1'], { id: 'k1' }, true];
    for (const call of bad) {
      const message = readMessage(sent([{ kind: 'text', text: 'a', call }]));
      expect(message?.parts, JSON.stringify(call)).toStrictEqual([{ kind: 'text', text: 'a' }]);
    }
    expect(readMessage(sent([{ kind: 'text', text: 'a' }]))?.parts).toStrictEqual([{ kind: 'text', text: 'a' }]);
  });

  it('a part of another kind carries no call, and is kept as before', () => {
    const message = readMessage(sent([{ kind: 'widget', id: 'w1', text: 'A table', call: 'k1' }]));
    expect(message?.parts).toStrictEqual([{ kind: 'widget', text: 'A table' }]);
  });
});

describe('the words of a reply meet the saved row by the call that wrote them (R191, N1, N7)', () => {
  const save = async (t: Started, row: Message): Promise<void> => {
    t.world.feed(messageEvent('c1', row));
    await settled();
  };

  it('the last words of a round that come after the page was read are dropped, not shown twice (N1)', async () => {
    const { t, chat } = await replyBegun();
    t.world.say(modelStart('c1', 'k1'));
    t.world.say(delta('c1', 'k1', 'Snake plants need '));
    await save(t, saveRounds(chat, [['k1', 'Snake plants need little light.']]));
    expect(t.snap().live).toEqual({ parts: ['Snake plants need little light.'] });
    t.world.say(delta('c1', 'k1', 'little light.'));
    expect(t.snap().live).toEqual({ parts: ['Snake plants need little light.'] });
    // The next round is a call the row does not name: its words come in as a part of their own.
    t.world.say(modelStart('c1', 'k2'));
    t.world.say(delta('c1', 'k2', 'Water'));
    expect(t.snap().live).toEqual({ parts: ['Snake plants need little light.', 'Water'] });
  });

  it('with no call in the row (an older image) the words of the calls shown before the page was read are dropped the same way (N1)', async () => {
    const { t, chat } = await replyBegun();
    t.world.say(modelStart('c1', 'k1'));
    t.world.say(delta('c1', 'k1', 'Snake plants need '));
    await save(t, saveSoFar(chat, ['Snake plants need little light.']));
    expect(t.snap().live).toEqual({ parts: ['Snake plants need little light.'] });
    t.world.say(delta('c1', 'k1', 'little light.'));
    expect(t.snap().live).toEqual({ parts: ['Snake plants need little light.'] });
    t.world.say(modelStart('c1', 'k2'));
    t.world.say(delta('c1', 'k2', 'Water'));
    expect(t.snap().live).toEqual({ parts: ['Snake plants need little light.', 'Water'] });
  });

  it('with no call in the row, a call that began but had written nothing when the page was read goes on', async () => {
    const { t, chat } = await replyBegun();
    t.world.say(modelStart('c1', 'k1'));
    t.world.say(delta('c1', 'k1', 'One. '));
    t.world.say(modelStart('c1', 'k2'));
    await save(t, saveSoFar(chat, ['One. ']));
    t.world.say(delta('c1', 'k2', 'Two.'));
    expect(t.snap().live).toEqual({ parts: ['One. ', 'Two.'] });
  });

  it('a call that the saved row does not name keeps what arrived, and goes on', async () => {
    const { t, chat } = await replyBegun();
    t.world.say(modelStart('c1', 'k1'));
    t.world.say(delta('c1', 'k1', 'One. '));
    t.world.say(modelStart('c1', 'k2'));
    t.world.say(delta('c1', 'k2', 'Wat'));
    await save(t, saveRounds(chat, [['k1', 'One. ']]));
    expect(t.snap().live).toEqual({ parts: ['One. ', 'Wat'] });
    t.world.say(delta('c1', 'k2', 'er'));
    expect(t.snap().live).toEqual({ parts: ['One. ', 'Water'] });
  });

  it('a row that names a call with fewer words than are shown takes none away, and the words of the call go on', async () => {
    const { t, chat } = await replyBegun();
    t.world.say(modelStart('c1', 'k1'));
    t.world.say(delta('c1', 'k1', 'First. Second'));
    await save(t, saveRounds(chat, [['k1', 'First.']]));
    expect(t.snap().live).toEqual({ parts: ['First. Second'] });
    t.world.say(delta('c1', 'k1', ' more'));
    expect(t.snap().live).toEqual({ parts: ['First. Second more'] });
  });

  it('a row with calls that follows one without, in one reply, supersedes the parts the first set by position: each round is shown once (B1)', async () => {
    const { t, chat } = await replyBegun();
    t.world.say(modelStart('c1', 'k1'));
    t.world.say(delta('c1', 'k1', 'One. '));
    // An older image's row: its parts name no call, so the second is set by position and no call stands for it.
    await save(t, saveSoFar(chat, ['One. ', 'Two. ']));
    expect(t.snap().live).toEqual({ parts: ['One. ', 'Two. '] });
    t.world.say(modelStart('c1', 'k3'));
    t.world.say(delta('c1', 'k3', 'Three'));
    // A later row names its calls: it holds the words of the part with no call, and that part is not kept beside them.
    await save(
      t,
      saveRounds(chat, [
        ['k1', 'One. '],
        ['k2', 'Two. '],
      ]),
    );
    expect(t.snap().live).toEqual({ parts: ['One. ', 'Two. ', 'Three'] });
    t.world.say(delta('c1', 'k3', ' words'));
    expect(t.snap().live).toEqual({ parts: ['One. ', 'Two. ', 'Three words'] });
  });

  it('a round that the watch lost is supplied by the row, and the words being written stay (N7)', async () => {
    const { t, chat } = await replyBegun();
    t.world.say(modelStart('c1', 'k1'));
    t.world.say(delta('c1', 'k1', 'One. '));
    // Round two was lost in a gap of the watch; round three is being written.
    t.world.say(modelStart('c1', 'k3'));
    t.world.say(delta('c1', 'k3', 'Three, a long sentence being written now'));
    await save(
      t,
      saveRounds(chat, [
        ['k1', 'One. '],
        ['k2', 'Two. '],
      ]),
    );
    expect(t.snap().live).toEqual({ parts: ['One. ', 'Two. ', 'Three, a long sentence being written now'] });
    t.world.say(delta('c1', 'k3', ' and more'));
    t.world.say(delta('c1', 'k2', 'late'));
    expect(t.snap().live).toEqual({
      parts: ['One. ', 'Two. ', 'Three, a long sentence being written now and more'],
    });
  });
});

describe('a second reply that begins before the page of the first has been read (N2)', () => {
  /** A reply begun and written a little, then finished on the server and said so; the page read after the finish is held. */
  async function firstFinished(): Promise<{ t: Started; release: () => void }> {
    const { t } = await replyBegun();
    t.world.say(modelStart('c1', 'k1'));
    t.world.say(delta('c1', 'k1', 'Reply one.'));
    const done = t.world.finish('c1', 'Reply one.');
    const release = holdNextPage(t, 'c1');
    t.world.feed(messageEvent('c1', done));
    await settled();
    return { t, release };
  }

  it('starts clean: the first reply’s words are not its own, and are not shown twice (N2)', async () => {
    const { t, release } = await firstFinished();
    // The first reply's late words are in the saved row: they are not added.
    t.world.say(delta('c1', 'k1', ' (late)'));
    expect(t.snap().live).toEqual({ parts: ['Reply one.'] });
    const second = t.world.begin('c1', 'cv-3', 'second question');
    t.world.feed(messageEvent('c1', second.reply));
    expect(t.snap().live).toEqual({ parts: [] });
    await settled();
    release();
    await settled();
    expect(t.snap().live).toEqual({ parts: [] });
    t.world.say(modelStart('c1', 'k2'));
    t.world.say(delta('c1', 'k2', 'Reply two.'));
    expect(t.snap().live).toEqual({ parts: ['Reply two.'] });
    expect(words(t.snap().messages).slice(-3)).toEqual(['assistant:Reply one.', 'user:second question', 'assistant:']);
  });

  it('the words of the second reply that came before its begin event are its own, and not joined to the first’s (N2)', async () => {
    const { t } = await firstFinished();
    t.world.say(modelStart('c1', 'k2'));
    t.world.say(delta('c1', 'k2', 'Reply two.'));
    const second = t.world.begin('c1', 'cv-3', 'second question');
    t.world.feed(messageEvent('c1', second.reply));
    expect(t.snap().live).toEqual({ parts: ['Reply two.'] });
  });
});

describe('Send pressed while a reply is being written, and two sends in a chat (N3, N5)', () => {
  const send = (key: string, text: string, chat = 'c1'): Sending => ({ chat, key, text });

  it('keeps the words of the reply being written, and the second reply starts clean after it (N3)', async () => {
    const { t } = await replyBegun();
    t.world.say(modelStart('c1', 'k1'));
    t.world.say(delta('c1', 'k1', 'Part one'));
    t.state.sending(send('k-2', 'second question'));
    expect(t.snap().live).toEqual({ parts: ['Part one'] });
    expect(t.snap().waiting.map((w) => w.key)).toEqual(['k-2']);
    t.world.say(delta('c1', 'k1', ', the rest.'));
    expect(t.snap().live).toEqual({ parts: ['Part one, the rest.'] });
    // The first reply is saved; the second is waiting for its turn: nothing of the first is shown as the second.
    t.world.feed(messageEvent('c1', t.world.finish('c1', 'Part one, the rest.')));
    await settled();
    expect([t.snap().answering, t.snap().live, t.snap().waiting.map((w) => w.key)]).toEqual([
      true,
      { parts: [] },
      ['k-2'],
    ]);
    expect(t.snap().messages.at(-1)).toMatchObject({ state: 'done' });
    const second = t.world.begin('c1', 'cv-3', 'second question');
    t.world.feed(messageEvent('c1', second.reply));
    await settled();
    expect([t.snap().live, t.snap().waiting]).toEqual([{ parts: [] }, []]);
    t.world.say(modelStart('c1', 'k2'));
    t.world.say(delta('c1', 'k2', 'Two.'));
    expect(t.snap().live).toEqual({ parts: ['Two.'] });
  });

  it('a page that cannot be read after the first reply ended leaves its words shown, there being no saved row to show them', async () => {
    const { t } = await replyBegun();
    t.world.say(modelStart('c1', 'k1'));
    t.world.say(delta('c1', 'k1', 'Part one.'));
    t.state.sending(send('k-2', 'second question'));
    t.world.hooks.set('GET /sessions/c1/messages', () => refused(SERVER_FAULT, 'save_failed', true));
    t.world.feed(messageEvent('c1', t.world.finish('c1', 'Part one.')));
    await settled();
    expect(t.snap().problems.map((p) => p.about)).toEqual(['thread']);
    expect([t.snap().answering, t.snap().live]).toEqual([true, { parts: ['Part one.'] }]);
  });

  it('a stop of the first reply is over with it: the second, which waits, is not shown as being stopped', async () => {
    const { t } = await replyBegun();
    t.state.sending(send('k-2', 'second question'));
    await t.state.stop();
    expect(t.snap().stopping).toBe(true);
    // The server saved the reply as stopped (its stop did), and the stream says so.
    const stopped = only(t.world.chats.get('c1')?.messages.filter((m) => m.state === 'stopped') ?? []);
    t.world.feed(messageEvent('c1', stopped));
    await settled();
    expect([t.snap().answering, t.snap().stopping, t.snap().waiting.map((w) => w.key)]).toEqual([true, false, ['k-2']]);
  });

  it('two sends pressed before the first is told wait together under their keys, in the order pressed (N5)', async () => {
    const t = await start({ run: runOf(false) });
    t.state.sending(send('k-1', 'One', 'c9'));
    t.state.sending(send('k-2', 'Two', 'c9'));
    expect(t.snap().waiting.map((w) => [w.key, w.text])).toEqual([
      ['k-1', 'One'],
      ['k-2', 'Two'],
    ]);
    // The first is refused: the second still waits, and the reply it will have is still shown as begun.
    t.state.sendFailed('k-1');
    expect([t.snap().waiting.map((w) => w.key), t.snap().answering]).toEqual([['k-2'], true]);
    t.state.sendFailed('k-2');
    expect([t.snap().waiting, t.snap().answering, t.snap().live]).toEqual([[], false, undefined]);
  });

  it('a saved message of the person’s ends one waiting send, the oldest, and the next one ends the other (N5)', async () => {
    const t = await start({ arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'a'), replyOf(2, 'b')]), open: 'c1' });
    t.state.sending(send('k-1', 'One'));
    t.state.sending(send('k-2', 'Two'));
    const first = t.world.begin('c1', 'cv-3', 'One');
    t.world.feed(messageEvent('c1', first.reply));
    await settled();
    expect(t.snap().waiting.map((w) => w.key)).toEqual(['k-2']);
    t.world.feed(messageEvent('c1', t.world.finish('c1', 'Done.')));
    const second = t.world.begin('c1', 'cv-4', 'Two');
    t.world.feed(messageEvent('c1', second.reply));
    await settled();
    expect(t.snap().waiting).toEqual([]);
  });

  it('the channel telling one of two sends takes that one over, by its words, and leaves the other (N5)', async () => {
    const t = await start({ arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'a'), replyOf(2, 'b')]), open: 'c1' });
    t.state.sending(send('k-1', 'One'));
    t.state.sending(send('k-2', 'Two'));
    t.world.say(input('cv-7', 'c1', 'Two'));
    // The channel's item stands before the sends that wait (`#waiting`), and the first press is still there.
    expect(t.snap().waiting.map((w) => [w.key, w.text])).toEqual([
      ['cv-7', 'Two'],
      ['k-1', 'One'],
    ]);
  });

  it('a send that fails when another waits leaves the reply begun, and the one that waits alone ends it', async () => {
    const t = await start({ run: runOf(false) });
    t.state.sending(send('k-1', 'One', 'c9'));
    t.state.sending(send('k-2', 'Two', 'c9'));
    t.state.sendFailed('k-2');
    expect([t.snap().waiting.map((w) => w.key), t.snap().answering]).toEqual([['k-1'], true]);
  });
});

describe('a stop pressed before the reply begins (N6)', () => {
  const send = (): Sending => ({ chat: 'c1', key: 'k-1', text: 'What do plants need?' });
  const stopCalls = (t: Started): string[] => t.world.lines().filter((l) => l.startsWith('POST'));

  it('is remembered for the send, shown as stopping from the press, and sent once the reply’s id is known', async () => {
    const t = await start({ arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'a'), replyOf(2, 'b')]), open: 'c1' });
    expect(t.snap().stopping).toBe(false);
    t.state.sending(send());
    t.world.forget();
    await t.state.stop();
    expect(t.snap().stopping).toBe(true);
    // No id is known: nothing is read and nothing is asked.
    expect(t.world.lines()).toEqual([]);
    // The stop is on its way when the reply begins: the server has not yet saved it as stopped.
    t.world.hooks.set('POST /sessions/c1/stop', () => answer({ stopped: true }));
    const begun = t.world.begin('c1', 'cv-3', 'What do plants need?');
    t.world.feed(messageEvent('c1', begun.reply));
    await settled();
    expect(stopCalls(t)).toEqual([`POST /sessions/c1/stop {"reply":"${begun.reply.id}"}`]);
    expect([t.snap().stopping, t.snap().answering]).toEqual([true, true]);
    // The stopped reply is saved: the stop is over, and nothing more is asked.
    t.world.hooks.delete('POST /sessions/c1/stop');
    t.world.feed(messageEvent('c1', t.world.finish('c1', 'Stopped early.', 'stopped')));
    await settled();
    expect([t.snap().stopping, t.snap().answering, stopCalls(t).length]).toEqual([false, false, 1]);
  });

  it('is sent once, however many times the reply’s row is said again', async () => {
    const t = await start({ arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'a'), replyOf(2, 'b')]), open: 'c1' });
    t.state.sending(send());
    await t.state.stop();
    t.world.hooks.set('POST /sessions/c1/stop', () => answer({ stopped: true }));
    const begun = t.world.begin('c1', 'cv-3', 'What do plants need?');
    t.world.feed(messageEvent('c1', begun.reply));
    await settled();
    t.world.feed(messageEvent('c1', begun.reply));
    await settled();
    expect(stopCalls(t)).toHaveLength(1);
  });

  it('is forgotten when the send fails: the next reply is not stopped', async () => {
    const t = await start({ arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'a'), replyOf(2, 'b')]), open: 'c1' });
    t.state.sending(send());
    await t.state.stop();
    t.state.sendFailed('k-1');
    expect([t.snap().stopping, t.snap().answering]).toEqual([false, false]);
    const begun = t.world.begin('c1', 'cv-3', 'another person’s');
    t.world.feed(messageEvent('c1', begun.reply));
    await settled();
    expect(stopCalls(t)).toEqual([]);
  });

  it('a stop of a reply whose id is known is shown as stopping until the reply is saved, and not when it failed', async () => {
    const { t, reply } = await replyBegun();
    t.world.hooks.set('POST /sessions/c1/stop', () => refused(SERVER_FAULT, 'save_failed', true));
    await t.state.stop();
    expect([t.snap().stopping, t.snap().answering]).toEqual([false, true]);
    t.world.hooks.delete('POST /sessions/c1/stop');
    t.world.forget();
    await t.state.stop();
    expect(t.world.lines()).toEqual([`POST /sessions/c1/stop {"reply":"${reply.id}"}`]);
    expect(t.snap().stopping).toBe(true);
  });
});

describe('a rename while the chats are being read (Q2)', () => {
  it('is not undone by that read: the title the person set is the one shown', async () => {
    const t = await start({ arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'a')]), open: 'c1' });
    let release: (() => void) | undefined;
    t.world.hooks.set('GET /sessions', (call) => {
      t.world.hooks.delete('GET /sessions');
      // The list as the server has it when the read is made: the old title.
      const before = t.world.route(call);
      return new Promise<Reply>((resolve) => {
        release = () => {
          resolve(before);
        };
      });
    });
    t.world.streams[0]?.reset();
    await settled();
    expect(await t.state.rename('c1', 'Plants')).toBe(true);
    release?.();
    await settled();
    expect(t.snap().sessions.map((s) => s.title)).toEqual(['Plants']);
  });
});

describe('a feed that ends not_running (N4)', () => {
  it('while the run says up is opened once more by the next read, and the reply that was saved meanwhile is read', async () => {
    const { t } = await replyBegun();
    t.world.say(modelStart('c1', 'k1'));
    t.world.say(delta('c1', 'k1', 'Answer.'));
    only(t.world.streams).end('not_running');
    expect([t.snap().team, t.snap().answering]).toEqual(['stopped', false]);
    t.world.finish('c1', 'Answer.');
    await t.state.refresh();
    await settled();
    expect([t.snap().team, t.world.streams.length]).toEqual(['up', 2]);
    expect([t.snap().answering, t.snap().live, words(t.snap().messages).at(-1)]).toEqual([
      false,
      undefined,
      'assistant:Answer.',
    ]);
  });

  it('after a feed that delivered an update is a first end again, not a second', async () => {
    const t = await start({ arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'a')]), open: 'c1' });
    only(t.world.streams).end('not_running');
    await t.state.refresh();
    expect(t.world.streams).toHaveLength(2);
    // The second feed ran: it said something before it ended.
    only(t.world.streams, 1).send({ t: 'usage', usage: { bytes: 1, limit: 2 } });
    only(t.world.streams, 1).end('not_running');
    await t.state.refresh();
    await settled();
    expect([t.snap().team, t.world.streams.length]).toEqual(['up', 3]);
  });
});

describe('the life of the state', () => {
  it('notifies each subscriber of each change, once, and stops for one that unsubscribed', async () => {
    const t = await start({ arrange: (w) => w.chat('c1', []) });
    const mine: Snapshot[] = [];
    const off = t.state.subscribe(() => mine.push(t.state.snapshot()));
    t.world.feed({ t: 'usage', usage: { bytes: 1, limit: 2 } });
    expect(mine.map((s) => s.usage)).toEqual([{ bytes: 1, limit: 2 }]);
    off();
    t.world.feed({ t: 'usage', usage: { bytes: 3, limit: 4 } });
    expect(mine).toHaveLength(1);
  });

  it('a subscriber that throws does not stop the others or the state, and its error is raised, not lost', async () => {
    const raised: (() => void)[] = [];
    vi.stubGlobal('queueMicrotask', (callback: () => void) => raised.push(callback));
    try {
      const t = await start();
      const reached: string[] = [];
      t.state.subscribe(() => {
        throw new Error('a render that broke');
      });
      t.state.subscribe(() => reached.push('second'));
      t.world.feed({ t: 'usage', usage: { bytes: 1, limit: 2 } });
      expect(reached).toEqual(['second']);
      expect(t.snap().usage).toEqual({ bytes: 1, limit: 2 });
      expect(raised).toHaveLength(1);
      expect(() => {
        only(raised)();
      }).toThrow('a render that broke');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a snapshot is a value: it does not change under the one who holds it', async () => {
    const t = await start({ arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'a')]), open: 'c1' });
    const held = t.snap();
    const frozen = JSON.stringify(held);
    t.world.feed({ t: 'usage', usage: { bytes: 1, limit: 2 } });
    t.world.feed({ t: 'deleted', id: 'c1' });
    expect(JSON.stringify(held)).toBe(frozen);
    expect(t.snap()).not.toBe(held);
  });

  it('destroy closes the feed and the watch, and what is answered after it changes nothing', async () => {
    const t = await start({ arrange: (w) => w.chat('c1', [personSays(1, 'cv-1', 'a')]), open: 'c1' });
    const late: { release?: () => void } = {};
    t.world.hooks.set('GET /sessions/c1/messages', () => {
      t.world.hooks.delete('GET /sessions/c1/messages');
      return new Promise<Reply>((resolve) => {
        late.release = () => {
          resolve(answer({ messages: [replyOf(2, 'late'), personSays(1, 'cv-1', 'a')] }));
        };
      });
    });
    t.world.feed(messageEvent('c1', replyOf(2, 'late')));
    await settled();
    const seen = t.seen.length;
    t.state.destroy();
    expect([t.world.unwatched, only(t.world.streams).closed]).toEqual([1, true]);
    late.release?.();
    await settled();
    expect(t.seen).toHaveLength(seen);
    expect(words(t.snap().messages)).toEqual(['user:a']);
    t.state.destroy();
    expect(t.world.unwatched).toBe(1);
  });
});
