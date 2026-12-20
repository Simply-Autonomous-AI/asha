// Chat's API (docs/plans/chat.md; part 3 tasks, 1.5): the eight operations a page of the application calls, declared with
// their ids, methods, paths, shapes and the stream of events; the bodies of the seven routes are routes.ts's, and the
// eighth, `watchChats`, is a stream with no body, whose feed is feed.ts's. `api` is what `api:check` loads (R24), so
// importing this file does nothing: the store opens at a route's first call.
//
// Everything this file reaches loads under `node --experimental-strip-types`: it imports the SDK's api.js and not
// index.js, and the files it names (routes, shapes, feed, types) have no enum and no parameter property.

import { serveApi, type ApiRoute, type ApiStreamRoute } from '../../../src/agent-sdk/api.js';
import { feed } from './feed.js';
import {
  createSession,
  deleteSession,
  getSession,
  listMessages,
  listSessions,
  renameSession,
  stopReply,
} from './routes.js';
import {
  CHAT_EVENT,
  CREATE_SESSION_INPUT,
  DELETE_SESSION_OUTPUT,
  LIST_MESSAGES_OUTPUT,
  LIST_MESSAGES_QUERY,
  LIST_SESSIONS_OUTPUT,
  LIST_SESSIONS_QUERY,
  RENAME_SESSION_INPUT,
  SESSION,
  SESSION_PARAMS,
  STOP_REPLY_INPUT,
  STOP_REPLY_OUTPUT,
} from './shapes.js';

const routes: readonly (ApiRoute | ApiStreamRoute)[] = [
  {
    id: 'listSessions',
    method: 'GET',
    path: '/sessions',
    summary: "Lists the person's chats, the newest used first, with how much of their space the chats use.",
    query: LIST_SESSIONS_QUERY,
    output: LIST_SESSIONS_OUTPUT,
    handle: listSessions,
  },
  {
    id: 'createSession',
    method: 'POST',
    path: '/sessions',
    summary: 'Makes a chat; a repeat of the same id returns it.',
    input: CREATE_SESSION_INPUT,
    output: SESSION,
    handle: createSession,
  },
  {
    id: 'getSession',
    method: 'GET',
    path: '/sessions/{id}',
    summary: 'Reads one chat.',
    params: SESSION_PARAMS,
    output: SESSION,
    handle: getSession,
  },
  {
    id: 'renameSession',
    method: 'PATCH',
    path: '/sessions/{id}',
    summary: 'Renames a chat.',
    params: SESSION_PARAMS,
    input: RENAME_SESSION_INPUT,
    output: SESSION,
    handle: renameSession,
  },
  {
    id: 'deleteSession',
    method: 'DELETE',
    path: '/sessions/{id}',
    summary: 'Removes a chat and erases its thread from everywhere the harness keeps it.',
    params: SESSION_PARAMS,
    output: DELETE_SESSION_OUTPUT,
    handle: deleteSession,
  },
  {
    id: 'listMessages',
    method: 'GET',
    path: '/sessions/{id}/messages',
    summary: "Lists a chat's messages, the newest first, a page at a time.",
    params: SESSION_PARAMS,
    query: LIST_MESSAGES_QUERY,
    output: LIST_MESSAGES_OUTPUT,
    handle: listMessages,
  },
  {
    id: 'stopReply',
    method: 'POST',
    path: '/sessions/{id}/stop',
    summary: "Stops the chat's reply that is being written.",
    params: SESSION_PARAMS,
    input: STOP_REPLY_INPUT,
    output: STOP_REPLY_OUTPUT,
    handle: stopReply,
  },
  {
    // Not `events` at `/events`: the framework serves those words (the daemon's application routes, the SDK's feed), and
    // the names guard (R7, R111) refuses an application's operation id or path that the framework also holds (R157).
    id: 'watchChats',
    path: '/updates',
    summary:
      "Streams the person's chat events as they happen: a chat made or changed, a message written, a chat deleted, the space used.",
    event: CHAT_EVENT,
    feed,
  },
];

export const api = serveApi({ title: 'Chat', version: '1.1.0', routes });
