// The Chat page's calls to its own application's API (docs/plans/chat.md, Part 3, T12; the operations are those of
// images/chat/openapi.json): each is one request over `host.api`, its answer decoded by shapes.ts, its failure given in the
// one form of `Failure`, so that the state above it has one thing to read and nothing to catch. A host with no `api` has no
// call that works, and says so as a failure at each (never a throw, never an empty answer); an answer that is not in its
// form is a failure `unreadable`, never an empty list or an empty chat.
//
// The page never calls `createSession`: the first send makes the chat (R102). Sending is the host's `say`, and is T17's.

import type { ApiFailure, ApplicationApi, ApplicationHost, Done } from '../../../src/app-kit/contract.js';
import {
  readEvent,
  readList,
  readPage,
  readSession,
  type ChatEvent,
  type MessagePage,
  type Session,
  type SessionList,
} from './shapes.js';

/** The one place the stream's name is written (R157): the operation `watchChats`, at `GET /updates`. */
export const WATCH_CHATS = { operation: 'watchChats', path: '/updates' } as const;

/** How many chats and messages the page asks for at a time: the most the API gives. */
const PAGE_SIZE = 50;
const OK = 200;

/** Why a call did not give its answer: the server's own code and words, or the client's (`no_api`, `unreadable`, `status_<n>`). */
export interface Failure {
  readonly code: string;
  readonly message: string;
  /** The status of the application's own answer, when the failure is one. */
  readonly status?: number;
  readonly retryable: boolean;
}
export interface Refused {
  readonly ok: false;
  readonly failure: Failure;
}
export type Answer<T> = { readonly ok: true; readonly value: T } | Refused;

/** One line of the stream of updates, read: a position the feed goes on from, an event, or one this page does not know. */
export type Update =
  { readonly kind: 'reset' } | { readonly kind: 'event'; readonly event: ChatEvent } | { readonly kind: 'unknown' };

export interface ChatClient {
  /** The chats newest used first, a page at a time: `before` is the `next` of the page before. */
  listSessions(before?: string): Promise<Answer<SessionList>>;
  getSession(id: string): Promise<Answer<Session>>;
  renameSession(id: string, title: string): Promise<Answer<Session>>;
  /** The id of the chat that was removed. Refused `session_busy` while the chat is answering. */
  deleteSession(id: string): Promise<Answer<string>>;
  /** The messages newest first: `before` is the `next` of the page before. */
  listMessages(id: string, before?: number): Promise<Answer<MessagePage>>;
  /** Whether a reply was being written and is stopped; `reply` names the one to stop, so that it never stops the next. */
  stopReply(id: string, reply?: string): Promise<Answer<boolean>>;
  /**
   * The stream of the person's chat events. `onEnd` is called once, with the failure, when it ends for good (the host
   * connects again by itself after a dropped connection); closing it with the returned function ends it with no call.
   */
  watchChats(on: (update: Update) => void, onEnd: (failure: Failure) => void): () => void;
}

const failed = (code: string, message: string, extra: { status?: number; retryable?: boolean } = {}): Refused => ({
  ok: false,
  failure: {
    code,
    message,
    ...(extra.status === undefined ? {} : { status: extra.status }),
    retryable: extra.retryable ?? false,
  },
});

const NO_API = failed('no_api', 'this host gives the page no api to call the application with');

type Fields = Readonly<Record<string, unknown>>;
const isFields = (value: unknown): value is Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A failure of the host's own, in the one form: its `failure` when it has one, else its reason and its words. */
function refusalOf(done: Extract<Done<object>, { ok: false }>): Failure {
  const failure = 'failure' in done ? done.failure : undefined;
  return failure === undefined
    ? { code: done.reason, message: done.detail, retryable: false }
    : { code: failure.code, message: failure.message, retryable: failure.retryable };
}

/** The application's own refusal, in the form of design 5.11 (`{code, message, retryable}`), or what its status alone says. */
function refusalOfAnswer(status: number, body: unknown): Failure {
  const code = isFields(body) ? body['code'] : undefined;
  const message = isFields(body) ? body['message'] : undefined;
  if (typeof code !== 'string' || typeof message !== 'string')
    return {
      code: `status_${String(status)}`,
      message: `the application answered ${String(status)} with no failure in its form`,
      status,
      retryable: false,
    };
  return { code, message, status, retryable: isFields(body) && body['retryable'] === true };
}

/** What a call that came back is: the decoded body of a 200, or the failure it was. */
function decoded<T>(
  done: Done<{ readonly status: number; readonly body: unknown }>,
  what: string,
  read: (body: unknown) => T | undefined,
): Answer<T> {
  if (!done.ok) return { ok: false, failure: refusalOf(done) };
  if (done.status !== OK) return { ok: false, failure: refusalOfAnswer(done.status, done.body) };
  const value = read(done.body);
  return value === undefined
    ? failed('unreadable', `the answer to ${what} is not in the form the page reads`)
    : { ok: true, value };
}

const readDeleted = (body: unknown): string | undefined =>
  isFields(body) && typeof body['id'] === 'string' ? body['id'] : undefined;
const readStopped = (body: unknown): boolean | undefined =>
  isFields(body) && typeof body['stopped'] === 'boolean' ? body['stopped'] : undefined;

/** The path of a chat's route, its id written as a path segment. */
const chatPath = (id: string, tail = ''): string => `/sessions/${encodeURIComponent(id)}${tail}`;

/** The client over a host: the calls are the page's own application's, and `host.api` is read at each, never kept. */
export function createChatClient(host: Pick<ApplicationHost, 'api'>): ChatClient {
  const call = async <T>(
    what: string,
    read: (body: unknown) => T | undefined,
    send: (api: ApplicationApi) => ReturnType<ApplicationApi['request']>,
  ): Promise<Answer<T>> => {
    const api = host.api;
    return api === undefined ? NO_API : decoded(await send(api), what, read);
  };
  return {
    listSessions: (before) =>
      call('the chats', readList, (api) =>
        api.request('GET', '/sessions', {
          query: { limit: String(PAGE_SIZE), ...(before === undefined ? {} : { before }) },
        }),
      ),
    getSession: (id) => call('a chat', readSession, (api) => api.request('GET', chatPath(id))),
    renameSession: (id, title) =>
      call('a rename', readSession, (api) => api.request('PATCH', chatPath(id), { body: { title } })),
    deleteSession: (id) => call('a delete', readDeleted, (api) => api.request('DELETE', chatPath(id))),
    listMessages: (id, before) =>
      call('the messages of a chat', readPage, (api) =>
        api.request('GET', chatPath(id, '/messages'), {
          query: { limit: String(PAGE_SIZE), ...(before === undefined ? {} : { before: String(before) }) },
        }),
      ),
    stopReply: (id, reply) =>
      call('a stop', readStopped, (api) =>
        api.request('POST', chatPath(id, '/stop'), { body: reply === undefined ? {} : { reply } }),
      ),
    watchChats: (on, onEnd) => {
      const api = host.api;
      if (api === undefined) {
        // Said after this call returns, so that the caller holds the closer before it is told the stream is over.
        let closed = false;
        queueMicrotask(() => {
          if (!closed) onEnd(NO_API.failure);
        });
        return () => {
          closed = true;
        };
      }
      return api.stream(
        WATCH_CHATS.path,
        {},
        (line) => {
          if ('reset' in line) {
            on({ kind: 'reset' });
            return;
          }
          const event = readEvent(line.event);
          on(event === undefined ? { kind: 'unknown' } : { kind: 'event', event });
        },
        (failure: ApiFailure) => {
          onEnd({ code: failure.code, message: failure.message, retryable: failure.retryable });
        },
      );
    },
  };
}
