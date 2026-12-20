// The bodies of Chat's seven routes (docs/plans/chat.md; part 3 tasks, T8; 1.5 and 1.6; R102, R130, R164, R165, R171):
// each takes the person from `request.user` alone, which the daemon's authentication gave, and passes it to every call of
// the store and of the map of live replies, so that nobody reaches another's chats. A route that changes data flushes the
// person's file and saves the agent's state before it answers, and only then tells the stream. api.ts declares the routes
// and calls the function of the same name; the eighth operation, `watchChats`, is a stream with no body (its feed is
// feed.ts's), and the `message` events are the answering loop's. A reply whose end is not yet saved is shown answering in
// what every route answers and tells (leftover 35, R240), since a crash before its save would lose it.
//
// A route runs beside the deliveries, so `context.model` and `context.post` throw there (src/agent-sdk/api.ts); these use
// neither. Loaded by `node --experimental-strip-types` (api.ts reaches it): `import type`, no enum, no parameter property,
// and importing this file makes no store: the world is taken at the first call.

import { ApiError } from '../../../src/agent-sdk/api.js';
import type { ApiAnswer, ApiRequest } from '../../../src/agent-sdk/api.js';
import type { AgentContext } from '../../../src/agent-sdk/index.js';
import { publish, usageTeller } from './feed.js';
import type { UsageTeller } from './feed.js';
import type { Live } from './live.js';
import { BadCursor, ChatDeleted, FolderFull, StoreDamaged, StoreFull } from './store.js';
import type { Store } from './store.js';
import { CHAT_ID, MAX_PAGE_ITEMS, REFUSAL } from './types.js';
import type { ChatEvent, Message, Refusal, Session } from './types.js';
import { world } from './world.js';

/** What the routes work on: the store, the map of live replies, the clock and the ways to tell a person's stream. */
export interface RouteWorld {
  readonly store: Store;
  readonly live: Live;
  /** The time a change is made at. */
  readonly now: () => Date;
  /** feed.ts's `publish`: it never throws, so a change that is saved is never undone by an event that was not. */
  readonly publish: (user: string, event: ChatEvent) => boolean;
  /** feed.ts's `usageTeller`: what each person was last told of their usage, shared with the answering loop. */
  readonly usage: UsageTeller;
}

type Handler = (request: ApiRequest, context: AgentContext) => Promise<ApiAnswer>;

interface ChatRoutes {
  readonly listSessions: Handler;
  readonly createSession: Handler;
  readonly getSession: Handler;
  readonly renameSession: Handler;
  readonly deleteSession: Handler;
  readonly listMessages: Handler;
  readonly stopReply: Handler;
}

/** The status of an answer (an `ApiAnswer`'s is always 200: a refusal is thrown), and of a request the chat cannot answer. */
const STATUS_OK = 200;
const STATUS_BAD_REQUEST = 400;

/** The SDK answers `bad_request` for a call its shapes refuse; so does this chat, for what the shapes cannot tell: an id that is no chat id, a title of no characters (R171). */
const BAD_REQUEST: Refusal = {
  code: 'bad_request',
  status: STATUS_BAD_REQUEST,
  message: 'the request is not one this chat can answer',
  retryable: false,
};

const refuse = (refusal: Refusal, message = refusal.message): ApiError =>
  new ApiError(refusal.code, message, refusal.status, refusal.retryable);

const ok = (body: unknown): ApiAnswer => ({ status: STATUS_OK, body });

/** What the store throws that a route answers by name; anything else is the SDK's `api_failed`, with an id to find it by. */
function refusalOf(error: unknown): ApiError | undefined {
  if (error instanceof StoreDamaged) return refuse(REFUSAL.storeDamaged);
  if (error instanceof BadCursor) return refuse(REFUSAL.badCursor);
  if (error instanceof ChatDeleted) return refuse(REFUSAL.chatDeleted);
  if (error instanceof StoreFull) return refuse(REFUSAL.storeFull);
  if (error instanceof FolderFull) return refuse(REFUSAL.folderFull);
  return undefined;
}

/** A route that answers the store's refusals by name: a person whose file cannot be read is `store_damaged` in every one. */
function guarded(run: (request: ApiRequest, context: AgentContext) => ApiAnswer | Promise<ApiAnswer>): Handler {
  return async (request, context) => {
    try {
      return await run(request, context);
    } catch (error) {
      throw refusalOf(error) ?? error;
    }
  };
}

/** The chat the path names. An id that is no chat id names none: `not_found` (R171). */
function chatOf(request: ApiRequest): string {
  const id = request.params['id'];
  if (id === undefined) throw new TypeError('the route has no id parameter');
  if (!CHAT_ID.test(id)) throw refuse(REFUSAL.notFound);
  return id;
}

/** A text field of the body, which the route's shape has checked: undefined when it is not there. */
function fieldOf(body: unknown, name: string): string | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const value: unknown = Reflect.get(body, name);
  if (value !== undefined && typeof value !== 'string')
    throw new TypeError(`${name} is not text, which the shape requires`);
  return value;
}

function requiredField(body: unknown, name: string): string {
  const value = fieldOf(body, name);
  if (value === undefined) throw new TypeError(`the body has no ${name}, which the shape requires`);
  return value;
}

/** A title of no characters (a title is trimmed, and the shape counts the characters before that): a request this chat cannot answer. */
function titleProblem(title: string | undefined): void {
  if (title !== undefined && title.trim() === '') throw refuse(BAD_REQUEST, 'the title has no characters');
}

/** The `limit` of a query, which the shape holds to 1 to 50: a page of the most when none is given. */
function limitIn(query: Readonly<Record<string, string>>): number {
  const text = query['limit'];
  return text === undefined ? MAX_PAGE_ITEMS : Number(text);
}

/**
 * Whether the harness refused an erase for a reason a repeat cannot change: a 4xx of `HarnessRequestError` (the agent holds
 * no call of that user, a thread that is no label). Read by its fields, since the SDK's index.js is not loaded here. A 500
 * (a file or a record that could not be erased) and a transport failure are the ones a repeat may finish.
 */
function eraseRefused(error: unknown): boolean {
  if (!(error instanceof Error) || error.name !== 'HarnessRequestError') return false;
  const status: unknown = Reflect.get(error, 'status');
  return typeof status === 'number' && status >= 400 && status < 500;
}

/**
 * Whether the daemon refused a save because the agent is being stopped (R240): a `StateSaveError` of reason `stopping`,
 * read by its fields as `eraseRefused` reads its error. The daemon refuses so for the whole stop, its checkpoint's copy
 * and the drain after it included, so the change may or may not be kept (R253).
 */
function refusedStopping(error: unknown): boolean {
  return error instanceof Error && error.name === 'StateSaveError' && Reflect.get(error, 'reason') === 'stopping';
}

/**
 * Saves a change before the route answers (1.5, 5.12): the person's file is flushed, and then the agent's state is saved,
 * so a success means the change is on disk. A failure of either is `save_failed`, retryable, since every route that
 * calls this gives the same result when repeated; its cause is logged by route, never with a person or a chat. A file
 * that cannot be read is the store's own refusal. A save refused because the agent is stopping (R253) is `unconfirmed`,
 * retryable: the change is made and flushed, and stays as it is, but whether the stop keeps it is not known, so the route
 * claims neither a success nor a failure; it is logged at info, and nothing is told.
 */
async function saved(route: string, store: Store, user: string, context: AgentContext): Promise<void> {
  try {
    await store.flush(user);
    await context.saveState();
  } catch (error) {
    if (error instanceof StoreDamaged) throw error;
    if (refusedStopping(error)) {
      context.log.info('chat.save_stopping', { route });
      throw refuse(REFUSAL.unconfirmed);
    }
    context.log.error('chat.save_failed', { route, error });
    throw refuse(REFUSAL.saveFailed);
  }
}

/** A chat as a read shows it: answering while a reply of it is live and its end not yet saved (leftover 35). */
function shownSession(live: Live, user: string, session: Session): Session {
  return session.answering || live.unsaved(user, session.id) === undefined ? session : { ...session, answering: true };
}

/** A chat's messages as a read shows them: the reply whose end is not yet saved, answering (leftover 35). */
function shownMessages(live: Live, user: string, chat: string, messages: readonly Message[]): Message[] {
  const unsaved = live.unsaved(user, chat);
  return messages.map((message) =>
    message.id === unsaved && message.state !== 'answering' ? { ...message, state: 'answering' } : message,
  );
}

/**
 * Tells the stream of the chat as it is now, once its change is saved, and of nothing when it is gone: a call that
 * finishes after a delete of the same chat must not put it back in the page's list, whatever order the saves answered in.
 */
function tellSession(state: RouteWorld, user: string, id: string): void {
  const session = state.store.session(user, id);
  if (session !== undefined) state.publish(user, { t: 'session', session: shownSession(state.live, user, session) });
}

/**
 * The seven routes over the world `source` gives at each call. The world is not made until a route is called; a test gives
 * its own, and the routes api.ts calls are made over the process's (below).
 */
export function chatRoutes(source: () => RouteWorld): ChatRoutes {
  /** GET /sessions: the person's chats, newest use first. A person with no file has none, and gets none. */
  const listSessions = guarded((request) => {
    const { store, live } = source();
    const { user, query } = request;
    const page = store.sessions(user, query['before'], limitIn(query));
    const sessions = page.sessions.map((session) => shownSession(live, user, session));
    return ok({ ...page, sessions, usage: store.usage(user) });
  });

  /** POST /sessions: makes a chat, or answers the one there is; the page makes the id (R102). */
  const createSession = guarded(async (request, context) => {
    const state = source();
    const { user, body } = request;
    const id = requiredField(body, 'id');
    const title = fieldOf(body, 'title');
    if (!CHAT_ID.test(id)) throw refuse(BAD_REQUEST, 'the id is not a chat id');
    titleProblem(title);
    state.usage.before(user, state.store.usage(user));
    const session = state.store.create(user, id, title, state.now());
    // A repeat is flushed and saved too: the first call's save may be the one that failed.
    await saved('createSession', state.store, user, context);
    tellSession(state, user, id);
    state.usage.after(user, state.store.usage(user));
    return ok(shownSession(state.live, user, session));
  });

  /** GET /sessions/{id}: one chat. */
  const getSession = guarded((request) => {
    const { store, live } = source();
    const session = store.session(request.user, chatOf(request));
    if (session === undefined) throw refuse(REFUSAL.notFound);
    return ok(shownSession(live, request.user, session));
  });

  /** PATCH /sessions/{id}: renames a chat, which moves it to the top of the list. */
  const renameSession = guarded(async (request, context) => {
    const state = source();
    const { user, body } = request;
    const id = chatOf(request);
    const title = requiredField(body, 'title');
    titleProblem(title);
    state.usage.before(user, state.store.usage(user));
    const session = state.store.rename(user, id, title, state.now());
    if (session === undefined) throw refuse(REFUSAL.notFound);
    await saved('renameSession', state.store, user, context);
    tellSession(state, user, id);
    state.usage.after(user, state.store.usage(user));
    return ok(shownSession(state.live, user, session));
  });

  /**
   * DELETE /sessions/{id}: `session_busy` while the chat answers (nothing was changed, so the page stops the reply and asks
   * again). Otherwise the id is tombstoned and the chat removed in one synchronous run, and then, always, the thread is
   * erased from the harness, the file flushed and the state saved: a repeat after a failure does all of it again and
   * answers 200, and a chat that is already gone counts as deleted (R130). An id with no chat yet is tombstoned too, so a
   * send waiting in the queue does not make the chat (R199), for a person who has a file. A person with no file gets
   * none: nothing of theirs can be listed, and a delivery already queued is delivered once as it was
   * (docs/architecture/transcripts.md), so a first chat deleted before its first reply began can come back with its queued
   * message. A known limit, not built for (docs/architecture/modules-chat.md).
   */
  const deleteSession = guarded(async (request, context) => {
    const state = source();
    const { user } = request;
    const id = chatOf(request);
    if (state.live.answering(user, id) !== undefined) throw refuse(REFUSAL.sessionBusy);
    state.usage.before(user, state.store.usage(user));
    state.store.remove(user, id, state.now());
    // The thread is erased before the file is saved: a crash between the two leaves a chat on disk the person can delete
    // again. A failed erase leaves the chat out of the list (it is removed already) with its thread still in the harness:
    // it is answered `erase_failed`, retryable, and the repeat erases again (R198), since nothing else will. An erase the
    // harness refused for a reason a repeat cannot change is not answered so: the SDK's `api_failed`, which is not retryable.
    try {
      await context.eraseThread(user, id);
    } catch (error) {
      context.log.error('chat.erase_failed', { route: 'deleteSession', error });
      throw eraseRefused(error) ? error : refuse(REFUSAL.eraseFailed);
    }
    await saved('deleteSession', state.store, user, context);
    state.publish(user, { t: 'deleted', id });
    state.usage.after(user, state.store.usage(user));
    return ok({ id });
  });

  /** GET /sessions/{id}/messages: a page of the chat, newest first, never over 48 KB but for one message alone. */
  const listMessages = guarded((request) => {
    const { store, live } = source();
    const { user, query } = request;
    const chat = chatOf(request);
    const text = query['before'];
    const page = store.page(user, chat, text === undefined ? undefined : Number(text), limitIn(query));
    if (page === undefined) throw refuse(REFUSAL.notFound);
    return ok({ ...page, messages: shownMessages(live, user, chat, page.messages) });
  });

  /** POST /sessions/{id}/stop: stops the reply being written, or only the one named when `reply` is given. */
  const stopReply = guarded((request) => {
    const { store, live } = source();
    const { user, body } = request;
    const id = chatOf(request);
    // A person whose file cannot be read is answered `store_damaged` by every route, this one too (1.5).
    store.session(user, id);
    return ok({ stopped: live.stop(user, id, fieldOf(body, 'reply')) });
  });

  return { listSessions, createSession, getSession, renameSession, deleteSession, listMessages, stopReply };
}

/** The world of the process: the one store and map of live replies, the clock, the feed and what it was told of usage. */
const processWorld = (): RouteWorld => ({ ...world(), now: () => new Date(), publish, usage: usageTeller });

const routes = chatRoutes(processWorld);

export const listSessions = routes.listSessions;
export const createSession = routes.createSession;
export const getSession = routes.getSession;
export const renameSession = routes.renameSession;
export const deleteSession = routes.deleteSession;
export const listMessages = routes.listMessages;
export const stopReply = routes.stopReply;
