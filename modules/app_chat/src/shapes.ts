// What the Chat page reads of its server, and what its parts hand one another (docs/plans/chat.md, Part 3). The types
// of the wire are a copy of the image's (images/chat/src/types.ts), and tests/fixtures/chat/wire.json is the one
// witness both are held to: this file decodes it exactly, and the image validates it against the shapes it serves. A
// message carries `parts` and no `text`: the whole reply in plain words is `textOf(parts)`.
//
// A decoder takes what a server sent, of any type, and returns the value or `undefined`: it never throws, and it builds
// a new value of the fields it knows, so a field it does not know goes nowhere. A server of a later version may send
// more, and the page neither refuses it nor loses it: an object with a field this file has no name for is read
// without it; a message of a `role` it does not know is kept, as role `unknown`, with its parts; a part of a kind it
// does not know (`kind` is a free string) is kept as its `kind` and its `text` when that is a string, and not as a text
// part (`textOf` leaves it out), for the view to draw its text plainly or say that it needs a newer page; a text part keeps
// its `call` (the id of the model call that wrote it, R191) when that is a string of 1 to 64 characters, and loses it alone
// when it is anything else, never the part; and an event
// of a `t` it does not know is `undefined`, which the caller skips. What a version of the API may not change is what is
// refused: a wrong type, a state outside its list, a text part with no text, a part with no kind, a role that is no
// string, an address that is not a chat's, and a list of sources that is not in order. A list or a page with one such
// member is `undefined` whole, never a conversation with a gap in it, and a refusal is only that bare `undefined`: the
// caller shows a failure, never an empty chat. The limits of the image (a title's length, a text's bytes, a part's
// size) are its own to keep, not the page's: a longer one is shown as it is, and no length is checked here.

import { SEND_LABEL, type LaunchStep, type NotSentReason } from '../../../src/app-kit/contract.js';

/**
 * Part kind `text` (its `text` required) is the only kind the page draws as text. A part of another kind is kept as its
 * `kind` and its `text` when that is a string: a view draws that text plainly, or says that the part needs a newer page.
 * `call` (R191), on a text part alone, is the model call that wrote its words, the `call` its streamed pieces carried.
 */
export interface Part {
  kind: string;
  text?: string;
  /**
   * Of a text part, and only when the server names it: the id of the model call that wrote the text, the `call` of the
   * `model_delta` events of that call (R191). The page meets the words it was shown with the saved row by it.
   */
  call?: string;
}
export type MessageState = 'answering' | 'done' | 'stopped' | 'failed';
export interface Source {
  n: number;
  title: string;
  url: string;
  published?: string;
  excerpt: string;
  /** The address the page really came under when it was not the one asked: text, never a link. */
  cameFrom?: string;
}
export interface Search {
  query: string;
  at: string;
  ok: boolean;
  results: number;
  sites: number;
  /**
   * The search was not made because web search is off on this server (docs/plans/chat.md, "Capabilities"): no Tavily
   * key is set up. Absent otherwise; `ok` is then false.
   */
  off?: true;
}
export interface Read {
  urls: string[];
  at: string;
  ok: boolean;
  chars: number;
  failed: number;
  cameFrom?: string;
  /** The read was not made because web search is off on this server, as a Search's `off`. */
  off?: true;
}
export interface Message {
  id: string;
  seq: number;
  /** The image's two, and `unknown` for any other string a later server sends: the message is kept, drawn plainly. */
  role: 'user' | 'assistant' | 'unknown';
  parts: Part[];
  state: MessageState;
  at: string;
  sources: Source[];
  searches: Search[];
  reads: Read[];
  conversation?: string;
  interrupted?: true;
}
export interface Session {
  id: string;
  title: string;
  createdAt: string;
  usedAt: string;
  messages: number;
  answering: boolean;
  olderLeftOut: boolean;
}
export interface Usage {
  bytes: number;
  limit: number;
}
/** On the wire one object, `t` required and a free string: a later kind must not break a page that does not know it. */
export type ChatEvent =
  | { t: 'session'; session: Session }
  | { t: 'message'; chat: string; id: string; seq: number; state: MessageState }
  | { t: 'deleted'; id: string }
  | { t: 'usage'; usage: Usage };

/** What `GET /sessions` answers: the newest used first, the cursor of the last one shown when there may be more. */
export interface SessionList {
  sessions: Session[];
  next?: string;
  usage: Usage;
}
/** What `GET /sessions/{id}/messages` answers: the newest first, the oldest `seq` shown when there are older ones. */
export interface MessagePage {
  messages: Message[];
  next?: number;
}

/** A message the person sent that the thread shows before the server has it, or that was not sent. */
export interface Waiting {
  key: string;
  text: string;
  state: 'held' | 'not_sent';
  reason?: NotSentReason;
  detail?: string;
  refusal?: string;
}
/** The reply being written: one string for each model round that wrote text, and what it is doing now. */
export interface LiveReply {
  parts: string[];
  /** The query of the search that is running. */
  searching?: string;
  /** A read of pages is running: how many pages it asked for, 0 when the summary of its call does not say. */
  reading?: number;
  /** Words were written and the model is at work again before its next words: a round began, or a tool call ended. */
  thinking?: true;
}
export interface ThreadProps {
  messages: Message[];
  live?: LiveReply;
  waiting: Waiting[];
  olderLeftOut: boolean;
  /**
   * The team's start, shown under the waiting bubble while it lasts: its latest step, or `true` while it has reported none
   * (the press has been made and the first step is not yet in).
   */
  starting?: LaunchStep | true;
  /** The chat's messages are being read: an empty log is not an empty chat, so no greeting is drawn for it. */
  reading?: true;
}
export interface ThreadKit {
  search(doc: Document, s: Search, running?: boolean): HTMLElement;
  read(doc: Document, r: Read, running?: boolean): HTMLElement;
  /** The read that is running, of which only the number of its pages is known (0: not known). */
  reading(doc: Document, pages: number): HTMLElement;
  sources(doc: Document, items: Source[]): HTMLElement;
  /** The step of the team's start, or the block with no step yet. */
  starting(doc: Document, step?: LaunchStep): HTMLElement;
}
export interface ListProps {
  sessions: Session[];
  openId?: string;
  collapsed: boolean;
  room: 'wide' | 'mid' | 'narrow';
  drawerOpen: boolean;
  locked?: 'stopped' | 'starting';
  /** The chats are being read: a list with none yet is not a list with no chats, so it does not say so. */
  reading?: true;
}
export interface ListOn {
  open(id: string): void;
  newChat(): void;
  rename(id: string, title: string): Promise<boolean>;
  remove(id: string): void;
  collapse(on: boolean): void;
  showChats(): void;
  closeDrawer(): void;
}
/**
 * A text for the box of one chat, as an event: each `n` is applied once, so the same text put back again (a second
 * failure of the same words) is put back again. It goes in front of what the box holds, after a blank line.
 */
export interface PutBack {
  /** The chat whose box it is for, whichever chat is open; none is a new chat that has no id yet. */
  chat?: string;
  text: string;
  /** Counts up with each put-back the page makes. */
  n: number;
  /**
   * Takes `text` out of that box again (Try again sends it) instead of putting it in. Only words that were put back and
   * are still held as put back come out: a text a person typed, or edited, is never taken.
   */
  take?: true;
}
export interface ComposerProps {
  busy: boolean;
  /** The open chat: the box holds one text for each chat, for the life of the page; none is a new chat that has no id yet. */
  chat?: string;
  putBack?: PutBack;
  locked?: 'stopped' | 'starting';
  notice?: string;
}
export interface ComposerOn {
  /** `chat` is the one the text was written for: none for a new chat that has no id yet. */
  send(text: string, chat?: string): void;
  stop(): void;
  /**
   * The words put back as `n` are no longer in their box as they were put back: they were edited, or sent from the box, or
   * taken out by a `take`. Said once for each put-back. The page takes away the notice it drew for them (`retireNotice`),
   * since the words are now in the box, or sent, and the notice's Try again would send them a second time.
   */
  retire(n: number): void;
}
export type View<P> = { update(props: P): void; destroy(): void };

/** The `text` of each part of kind `text`, joined by a blank line: the reply in plain words. */
export function textOf(parts: readonly Part[]): string {
  return parts.flatMap((part) => (part.kind === TEXT && part.text !== undefined ? [part.text] : [])).join('\n\n');
}

const TEXT = 'text';
const STATES: readonly MessageState[] = ['answering', 'done', 'stopped', 'failed'];

type Fields = Readonly<Record<string, unknown>>;

const isFields = (value: unknown): value is Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A field of the object itself, never one it inherits. */
const field = (fields: Fields, name: string): unknown => (Object.hasOwn(fields, name) ? fields[name] : undefined);

/**
 * A time as the image writes every one: ISO 8601 in UTC with milliseconds, 24 characters, and nothing else, so that
 * what a browser's `Date.parse` takes in its own way (`1`, `12/16/2026`) is not a time here.
 * Accepts `2026-12-16T10:00:00.000Z`; rejects `2026-12-16T10:00:00Z`, `12/16/2026` and `1`.
 * Tester: https://regex101.com/?flavor=javascript&regex=%5E%5Cd%7B4%7D-%5Cd%7B2%7D-%5Cd%7B2%7DT%5Cd%7B2%7D%3A%5Cd%7B2%7D%3A%5Cd%7B2%7D%5C.%5Cd%7B3%7DZ%24&flags=&testString=2026-12-16T10%3A00%3A00.000Z%0A2026-12-16T10%3A00%3A00Z%0A12%2F16%2F2026%0A1
 */
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;

const isString = (value: unknown): value is string => typeof value === 'string';
/** A whole number from zero up: `-0` is none, for `(-0).toLocaleString()` is `-0`. */
const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
const isPositive = (value: unknown): value is number => isCount(value) && value > 0;
const isTime = (value: unknown): value is string =>
  isString(value) && TIME.test(value) && Number.isFinite(Date.parse(value));
const isState = (value: unknown): value is MessageState => STATES.some((state) => state === value);
/** A chat's id is a send's thread (`SEND_LABEL`), which the page puts in a path. */
const isChatId = (value: unknown): value is string => isString(value) && SEND_LABEL.test(value);

/** Every member of `value`, an array, read by `read`; `undefined` if it is no array or any member is refused. */
function readAll<T>(value: unknown, read: (member: unknown) => T | undefined): T[] | undefined {
  if (!Array.isArray(value)) return undefined;
  // Array.from reads a hole as undefined, which `read` refuses, where map would pass it by.
  const all = Array.from(value as unknown[], (member) => read(member));
  return all.every((one): one is T => one !== undefined) ? all : undefined;
}

/** The longest `call` of a text part (R191), in characters as a schema's `maxLength` counts them. */
const CALL_MAX = 64;

/** The `call` of a text part: the string it is when it has 1 to 64 characters, and no field when it is anything else. */
const callOf = (value: unknown): { call?: string } => {
  if (!isString(value)) return {};
  const length = Array.from(value).length;
  return length >= 1 && length <= CALL_MAX ? { call: value } : {};
};

/**
 * A part: a text part needs its `text`, and keeps its `call` when that is well formed (a string of 1 to 64 characters;
 * a `call` that is not is dropped alone, never the part); a part of any other kind is kept as its `kind` and, when it is
 * a string, its `text`, whatever its size (no limit is checked here) and whatever else it holds, which goes nowhere. One
 * with no string `kind` is refused.
 */
function readPart(value: unknown): Part | undefined {
  if (!isFields(value)) return undefined;
  const kind = field(value, 'kind');
  if (!isString(kind)) return undefined;
  const text = field(value, 'text');
  if (kind === TEXT) return isString(text) ? { kind: TEXT, text, ...callOf(field(value, 'call')) } : undefined;
  return { kind, ...(isString(text) ? { text } : {}) };
}

/** The parts of a message, in order, those of a kind the page does not know among them. */
function readParts(value: unknown): Part[] | undefined {
  return readAll(value, readPart);
}

/** The `cameFrom` of a source or a read: the string it is, and no field when it is anything else. */
const cameFromOf = (fields: Fields): { cameFrom?: string } => {
  const cameFrom = field(fields, 'cameFrom');
  return isString(cameFrom) ? { cameFrom } : {};
};

function readSource(value: unknown): Source | undefined {
  if (!isFields(value)) return undefined;
  const n = field(value, 'n');
  const title = field(value, 'title');
  const url = field(value, 'url');
  const excerpt = field(value, 'excerpt');
  const published = field(value, 'published');
  if (!isPositive(n) || !isString(title) || !isString(url) || !isString(excerpt)) return undefined;
  if (published !== undefined && !isString(published)) return undefined;
  return { n, title, url, ...(published === undefined ? {} : { published }), excerpt, ...cameFromOf(value) };
}

/** The sources of a message, their `n` from 1 and strictly rising: a repeat or a list out of order is refused. */
function readSources(value: unknown): Source[] | undefined {
  const sources = readAll(value, readSource);
  if (sources === undefined) return undefined;
  return sources.every((source, i) => i === 0 || source.n > (sources[i - 1]?.n ?? Infinity)) ? sources : undefined;
}

/** A search's or a read's `off` (web search is off on the server): `true` alone is it, and anything else no field. */
const offOf = (fields: Fields): { readonly off?: true } => (field(fields, 'off') === true ? { off: true } : {});

function readSearch(value: unknown): Search | undefined {
  if (!isFields(value)) return undefined;
  const query = field(value, 'query');
  const at = field(value, 'at');
  const ok = field(value, 'ok');
  const results = field(value, 'results');
  const sites = field(value, 'sites');
  if (!isString(query) || !isTime(at) || typeof ok !== 'boolean' || !isCount(results) || !isCount(sites))
    return undefined;
  return { query, at, ok, results, sites, ...offOf(value) };
}

function readRead(value: unknown): Read | undefined {
  if (!isFields(value)) return undefined;
  const urls = readAll(field(value, 'urls'), (url) => (isString(url) ? url : undefined));
  const at = field(value, 'at');
  const ok = field(value, 'ok');
  const chars = field(value, 'chars');
  const failed = field(value, 'failed');
  if (urls === undefined || !isTime(at) || typeof ok !== 'boolean' || !isCount(chars) || !isCount(failed))
    return undefined;
  return { urls, at, ok, chars, failed, ...cameFromOf(value), ...offOf(value) };
}

/** A usage figure: what the person's chats take of what they may. The limit is above zero, a meter divides by it. */
export function readUsage(value: unknown): Usage | undefined {
  if (!isFields(value)) return undefined;
  const bytes = field(value, 'bytes');
  const limit = field(value, 'limit');
  return isCount(bytes) && isPositive(limit) ? { bytes, limit } : undefined;
}

/** A chat as the list shows it. */
export function readSession(value: unknown): Session | undefined {
  if (!isFields(value)) return undefined;
  const id = field(value, 'id');
  const title = field(value, 'title');
  const createdAt = field(value, 'createdAt');
  const usedAt = field(value, 'usedAt');
  const messages = field(value, 'messages');
  const answering = field(value, 'answering');
  const olderLeftOut = field(value, 'olderLeftOut');
  if (!isChatId(id) || !isString(title) || !isTime(createdAt) || !isTime(usedAt) || !isCount(messages))
    return undefined;
  if (typeof answering !== 'boolean' || typeof olderLeftOut !== 'boolean') return undefined;
  return { id, title, createdAt, usedAt, messages, answering, olderLeftOut };
}

/** A message: a role it does not know is `unknown`, `interrupted` is kept only when it is true. */
export function readMessage(value: unknown): Message | undefined {
  if (!isFields(value)) return undefined;
  const id = field(value, 'id');
  const seq = field(value, 'seq');
  const role = field(value, 'role');
  const state = field(value, 'state');
  const at = field(value, 'at');
  const parts = readParts(field(value, 'parts'));
  const sources = readSources(field(value, 'sources'));
  const searches = readAll(field(value, 'searches'), readSearch);
  const reads = readAll(field(value, 'reads'), readRead);
  const conversation = field(value, 'conversation');
  const interrupted = field(value, 'interrupted');
  if (!isString(id) || id === '' || !isPositive(seq) || !isString(role)) return undefined;
  if (!isState(state) || !isTime(at) || parts === undefined || sources === undefined) return undefined;
  if (searches === undefined || reads === undefined) return undefined;
  if (conversation !== undefined && !isString(conversation)) return undefined;
  if (interrupted !== undefined && typeof interrupted !== 'boolean') return undefined;
  return {
    id,
    seq,
    role: role === 'user' || role === 'assistant' ? role : 'unknown',
    parts,
    state,
    at,
    sources,
    searches,
    reads,
    ...(conversation === undefined ? {} : { conversation }),
    ...(interrupted === true ? { interrupted } : {}),
  };
}

/** Each kind of event the page knows, by its `t`. */
const EVENT_READERS: Readonly<Record<string, (event: Fields) => ChatEvent | undefined>> = {
  session: (event) => {
    const session = readSession(field(event, 'session'));
    return session === undefined ? undefined : { t: 'session', session };
  },
  message: (event) => {
    const chat = field(event, 'chat');
    const id = field(event, 'id');
    const seq = field(event, 'seq');
    const state = field(event, 'state');
    if (!isChatId(chat) || !isString(id) || id === '' || !isPositive(seq) || !isState(state)) return undefined;
    return { t: 'message', chat, id, seq, state };
  },
  deleted: (event) => {
    const id = field(event, 'id');
    return isChatId(id) ? { t: 'deleted', id } : undefined;
  },
  usage: (event) => {
    const usage = readUsage(field(event, 'usage'));
    return usage === undefined ? undefined : { t: 'usage', usage };
  },
};

/** One event of the server's stream; `undefined` for a `t` this page does not know, which it skips. */
export function readEvent(value: unknown): ChatEvent | undefined {
  if (!isFields(value)) return undefined;
  const t = field(value, 't');
  return isString(t) && Object.hasOwn(EVENT_READERS, t) ? EVENT_READERS[t]?.(value) : undefined;
}

/** The answer to listing chats. */
export function readList(value: unknown): SessionList | undefined {
  if (!isFields(value)) return undefined;
  const sessions = readAll(field(value, 'sessions'), readSession);
  const usage = readUsage(field(value, 'usage'));
  const next = field(value, 'next');
  if (sessions === undefined || usage === undefined) return undefined;
  if (next !== undefined && (!isString(next) || next === '')) return undefined;
  return { sessions, ...(next === undefined ? {} : { next }), usage };
}

/** The answer to reading a chat's messages. */
export function readPage(value: unknown): MessagePage | undefined {
  if (!isFields(value)) return undefined;
  const messages = readAll(field(value, 'messages'), readMessage);
  const next = field(value, 'next');
  if (messages === undefined) return undefined;
  if (next !== undefined && !isPositive(next)) return undefined;
  return { messages, ...(next === undefined ? {} : { next }) };
}
