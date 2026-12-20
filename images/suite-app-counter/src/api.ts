// TEST-ONLY IMAGE — never shipped (docs/plans/chat.md, step 12): Counter's API, the framework's first proof. Create, read,
// change and delete a counter, list a person's counters, and a stream of their changes; plus the one route that erases a
// thread of the person's, so a test reaches `context.eraseThread` through the real daemon. Every route is the person's
// own (`request.user`, named by the daemon alone), and a change reaches the disk before its success is sent (R12).
//
// `api` is what `api:check` loads (R24), so importing this file does nothing: the store opens at its first call.

import {
  ApiError,
  EventFeed,
  serveApi,
  type ApiAnswer,
  type ApiRoute,
  type ApiStreamRoute,
} from '../../../src/agent-sdk/api.js';
import type { AgentContext } from '../../../src/agent-sdk/index.js';
import { present } from '../../../src/shared/assert-present.js';
import { MAX_COUNT, MAX_COUNTERS, counters, type Counter } from './counter.js';

const BAD_REQUEST = 400;
const OK = 200;

// The harness's own rule for a thread (`SEND_LABEL`): 1 to 64 of letters, digits, `_` and `-`: accepts "week-42" and
// "send_7"; rejects "week 42" and "".
// Tester: https://regex101.com/?flavor=javascript&regex=%5E%5BA-Za-z0-9_-%5D%7B1%2C64%7D%24&testString=week-42
const THREAD = /^[A-Za-z0-9_-]{1,64}$/u;

const ID_MAX = 64;
const NAME_MAX = 40;
const ID = { type: 'string', minLength: 1, maxLength: ID_MAX };
const NAME = { type: 'string', minLength: 1, maxLength: NAME_MAX };
const THREAD_SHAPE = { type: 'object', properties: { thread: ID }, required: ['thread'] };
const COUNTER = {
  type: 'object',
  properties: { id: ID, name: NAME, count: { type: 'integer', minimum: 0, maximum: MAX_COUNT } },
  required: ['id', 'name', 'count'],
};
const BY_ID = { type: 'object', properties: { id: ID }, required: ['id'] };
const CHANGE = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: ['created', 'changed', 'deleted'] },
    id: ID,
    name: NAME,
    count: { type: 'integer', minimum: 0, maximum: MAX_COUNT },
  },
  required: ['kind', 'id'],
};

/** What a person's stream of changes tells, each person's apart. */
const changes = new EventFeed();

function counterOf(counter: Counter): ApiAnswer {
  return { status: OK, body: counter };
}

/** The change is on disk, in the checkpoint's copy, before the caller is answered (R12); then the stream tells of it. */
async function saved(context: AgentContext, user: string, event: Readonly<Record<string, unknown>>): Promise<void> {
  await context.saveState();
  changes.publish(user, event);
}

const routes: readonly (ApiRoute | ApiStreamRoute)[] = [
  {
    id: 'listCounters',
    method: 'GET',
    path: '/counters',
    summary: "Lists the person's counters, oldest first.",
    query: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: MAX_COUNTERS } } },
    output: {
      type: 'object',
      properties: { counters: { type: 'array', items: COUNTER, maxItems: MAX_COUNTERS } },
      required: ['counters'],
    },
    handle: async (request) => {
      const all = await counters().list(request.user);
      const limit = request.query['limit'];
      return { status: OK, body: { counters: limit === undefined ? all : all.slice(0, Number(limit)) } };
    },
  },
  {
    id: 'createCounter',
    method: 'POST',
    path: '/counters',
    summary: 'Makes a counter at zero.',
    input: { type: 'object', properties: { name: NAME }, required: ['name'] },
    output: COUNTER,
    handle: async (request, context) => {
      const body = request.body as { readonly name: string };
      const counter = await counters().create(request.user, body.name);
      await saved(context, request.user, { kind: 'created', id: counter.id, name: counter.name, count: counter.count });
      return counterOf(counter);
    },
  },
  {
    id: 'getCounter',
    method: 'GET',
    path: '/counters/{id}',
    summary: 'Reads a counter.',
    params: BY_ID,
    output: COUNTER,
    handle: async (request) =>
      counterOf(await counters().get(request.user, present(request.params['id'], "the path's id"))),
  },
  {
    id: 'changeCounter',
    method: 'PATCH',
    path: '/counters/{id}',
    summary: 'Renames a counter, adds to it, or both.',
    params: BY_ID,
    input: {
      type: 'object',
      properties: { name: NAME, add: { type: 'integer', minimum: -MAX_COUNT, maximum: MAX_COUNT } },
    },
    output: COUNTER,
    handle: async (request, context) => {
      const counter = await counters().change(
        request.user,
        present(request.params['id'], "the path's id"),
        request.body as { readonly name?: string; readonly add?: number },
      );
      await saved(context, request.user, { kind: 'changed', id: counter.id, name: counter.name, count: counter.count });
      return counterOf(counter);
    },
  },
  {
    id: 'deleteCounter',
    method: 'DELETE',
    path: '/counters/{id}',
    summary: 'Removes a counter.',
    params: BY_ID,
    output: { type: 'object', properties: { id: ID }, required: ['id'] },
    handle: async (request, context) => {
      const id = present(request.params['id'], "the path's id");
      await counters().remove(request.user, id);
      await saved(context, request.user, { kind: 'deleted', id });
      return { status: OK, body: { id } };
    },
  },
  {
    id: 'eraseCounterThread',
    method: 'DELETE',
    path: '/threads/{thread}',
    summary: "Erases one of the person's threads from everywhere the harness keeps it.",
    params: THREAD_SHAPE,
    output: THREAD_SHAPE,
    handle: async (request, context) => {
      const thread = present(request.params['thread'], "the path's thread");
      if (!THREAD.test(thread))
        throw new ApiError('bad_thread', 'a thread is 1 to 64 letters, digits, _ and -', BAD_REQUEST);
      await context.eraseThread(request.user, thread);
      return { status: OK, body: { thread } };
    },
  },
  {
    id: 'watchChanges',
    path: '/changes',
    summary: "Streams the person's counter changes as they are made.",
    event: CHANGE,
    feed: changes,
  },
];

export const api = serveApi({ title: 'Counter', version: '1.0.0', routes });
