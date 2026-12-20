// TEST-ONLY IMAGE — never shipped (docs/plans/chat.md, step 12): Notes' API, the framework's second proof, its routes
// nothing like Counter's (R59: an application is nothing but its manifest, its page, its team and its image). Notes are
// kept by a key the person chooses and saved over by a POST to it; a save may name the revision it saw; the tags the notes
// carry are read on their own; a feed tells of each save and removal; and one route forgets a thread of the person's, so a
// test reaches `context.eraseThread` through the real daemon by another way than Counter's. Every route is the person's own
// (`request.user`, named by the daemon alone), and a change reaches the disk before its success is sent (R12).
//
// What the first proof's routes did not ask of the framework (R112), the others do: a path of two parameters
// (`/tags/{tag}/notes/{key}`), an error marked retryable and a call that is held and ends when its caller goes away
// (`/notes-wait`, src/waits.ts), and a handler that throws a plain error (`/import`, which does not catch what `JSON.parse` throws).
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
import { MAX_NOTES, notes, type Note } from './notes.js';
import { waits, type Change } from './waits.js';

const BAD_REQUEST = 400;
const OK = 200;

// The harness's own rule for a thread (`SEND_LABEL`): 1 to 64 of letters, digits, `_` and `-`: accepts "week-42" and
// "send_7"; rejects "week 42" and "".
// Tester: https://regex101.com/?flavor=javascript&regex=%5E%5BA-Za-z0-9_-%5D%7B1%2C64%7D%24&testString=week-42
const THREAD = /^[A-Za-z0-9_-]{1,64}$/u;

const KEY_MAX = 64;
const TEXT_MAX = 200;
const TAG_MAX = 20;
const REVISION_MAX = 1_000_000;
const IMPORT_MAX = 2000;
const KEY = { type: 'string', minLength: 1, maxLength: KEY_MAX };
const TEXT = { type: 'string', minLength: 1, maxLength: TEXT_MAX };
const TAG = { type: 'string', minLength: 1, maxLength: TAG_MAX };
const REVISION = { type: 'integer', minimum: 0, maximum: REVISION_MAX };
const NOTE = {
  type: 'object',
  properties: { key: KEY, text: TEXT, tag: TAG, revision: { type: 'integer', minimum: 1, maximum: REVISION_MAX } },
  required: ['key', 'text', 'revision'],
};
const BY_KEY = { type: 'object', properties: { key: KEY }, required: ['key'] };
const BY_TAG_AND_KEY = { type: 'object', properties: { tag: TAG, key: KEY }, required: ['tag', 'key'] };
const COUNT = { type: 'integer', minimum: 0, maximum: REVISION_MAX };
const THREAD_SHAPE = { type: 'object', properties: { thread: KEY }, required: ['thread'] };
const FEED_EVENT = {
  type: 'object',
  properties: { op: { type: 'string', enum: ['saved', 'removed'] }, key: KEY, tag: TAG },
  required: ['op', 'key'],
};

/** What a person's feed tells, each person's apart. */
const feed = new EventFeed();

function answerOf(note: Note): ApiAnswer {
  return { status: OK, body: note };
}

/** What a saved note is, as the feed tells it. */
function savedOf(note: Note): Change {
  return { op: 'saved', key: note.key, ...(note.tag === undefined ? {} : { tag: note.tag }) };
}

/**
 * The changes are on disk, in the checkpoint's copy, before the caller is answered (R12); then the feed tells of each, and
 * the person's wait, if they hold one, is answered with the first.
 */
async function kept(context: AgentContext, user: string, changes: readonly Change[]): Promise<void> {
  await context.saveState();
  for (const change of changes) {
    feed.publish(user, { ...change });
    waits().tell(user, change);
  }
}

/** Whether a value of an imported list is a note to save: a key, a text of the length a save takes, and a tag if any. */
function isImported(value: unknown): value is { readonly key: string; readonly text: string; readonly tag?: string } {
  if (typeof value !== 'object' || value === null) return false;
  const each = value as Record<string, unknown>;
  const { key, text, tag } = each;
  return (
    typeof key === 'string' &&
    typeof text === 'string' &&
    text.length >= 1 &&
    text.length <= TEXT_MAX &&
    (tag === undefined || (typeof tag === 'string' && tag.length >= 1 && tag.length <= TAG_MAX))
  );
}

const routes: readonly (ApiRoute | ApiStreamRoute)[] = [
  {
    id: 'listNotes',
    method: 'GET',
    path: '/notes',
    summary: "Lists the person's notes by key, those of one tag when asked, the first few when asked.",
    query: {
      type: 'object',
      properties: { tag: TAG, limit: { type: 'integer', minimum: 1, maximum: MAX_NOTES } },
    },
    output: {
      type: 'object',
      properties: { notes: { type: 'array', items: NOTE, maxItems: MAX_NOTES } },
      required: ['notes'],
    },
    handle: async (request) => {
      const tag = request.query['tag'];
      const limit = request.query['limit'];
      return {
        status: OK,
        body: {
          notes: await notes().list(request.user, {
            ...(tag === undefined ? {} : { tag }),
            ...(limit === undefined ? {} : { limit: Number(limit) }),
          }),
        },
      };
    },
  },
  {
    id: 'getNote',
    method: 'GET',
    path: '/notes/{key}',
    summary: 'Reads a note.',
    params: BY_KEY,
    output: NOTE,
    handle: async (request) =>
      answerOf(await notes().get(request.user, present(request.params['key'], "the path's key"))),
  },
  {
    id: 'saveNote',
    method: 'POST',
    path: '/notes/{key}',
    summary: 'Saves a note under its key: a new one, or over the one that is there.',
    params: BY_KEY,
    input: { type: 'object', properties: { text: TEXT, tag: TAG, revision: REVISION }, required: ['text'] },
    output: {
      type: 'object',
      properties: { note: NOTE, created: { type: 'boolean' } },
      required: ['note', 'created'],
    },
    handle: async (request, context) => {
      const saved = await notes().save(
        request.user,
        present(request.params['key'], "the path's key"),
        request.body as { readonly text: string; readonly tag?: string; readonly revision?: number },
      );
      await kept(context, request.user, [savedOf(saved.note)]);
      return { status: OK, body: saved };
    },
  },
  {
    id: 'removeNote',
    method: 'DELETE',
    path: '/notes/{key}',
    summary: 'Removes a note.',
    params: BY_KEY,
    output: BY_KEY,
    handle: async (request, context) => {
      const key = present(request.params['key'], "the path's key");
      await notes().remove(request.user, key);
      await kept(context, request.user, [{ op: 'removed', key }]);
      return { status: OK, body: { key } };
    },
  },
  {
    id: 'listTags',
    method: 'GET',
    path: '/tags',
    summary: 'Lists the tags the person’s notes carry, each with how many notes have it.',
    output: {
      type: 'object',
      properties: {
        tags: {
          type: 'array',
          items: {
            type: 'object',
            properties: { tag: TAG, count: { type: 'integer', minimum: 1, maximum: MAX_NOTES } },
            required: ['tag', 'count'],
          },
          maxItems: MAX_NOTES,
        },
      },
      required: ['tags'],
    },
    handle: async (request) => ({ status: OK, body: { tags: await notes().tags(request.user) } }),
  },
  {
    id: 'getTaggedNote',
    method: 'GET',
    path: '/tags/{tag}/notes/{key}',
    summary: 'Reads a note through its tag: there is none when it carries another tag, or none.',
    params: BY_TAG_AND_KEY,
    output: NOTE,
    handle: async (request) =>
      answerOf(
        await notes().tagged(
          request.user,
          present(request.params['tag'], "the path's tag"),
          present(request.params['key'], "the path's key"),
        ),
      ),
  },
  {
    id: 'importNotes',
    method: 'POST',
    path: '/import',
    summary: 'Saves the notes a text holds, a JSON list of notes, in order, up to the first that is refused.',
    input: {
      type: 'object',
      properties: { text: { type: 'string', minLength: 1, maxLength: IMPORT_MAX } },
      required: ['text'],
    },
    output: { type: 'object', properties: { imported: COUNT }, required: ['imported'] },
    handle: async (request, context) => {
      const { text } = request.body as { readonly text: string };
      // The text is the person's own JSON. `JSON.parse` throws a SyntaxError for one that is not, and this route does not
      // catch it: a plain error is no ApiError, so the framework answers it api_failed, with an id and none of its detail,
      // and logs it under that id (R112).
      const listed: unknown = JSON.parse(text);
      if (!Array.isArray(listed) || !listed.every(isImported))
        throw new ApiError(
          'bad_import',
          'the text is a JSON list of notes, each with a key, a text and perhaps a tag',
          BAD_REQUEST,
        );
      // One at a time, in order, so that a refusal (a key that is none, one note too many) leaves the notes before it saved,
      // and told of: they are on disk, so they are in the checkpoint and the feed.
      const saved: Note[] = [];
      try {
        for (const each of listed) saved.push((await notes().save(request.user, each.key, each)).note);
      } finally {
        if (saved.length > 0) await kept(context, request.user, saved.map(savedOf));
      }
      return { status: OK, body: { imported: saved.length } };
    },
  },
  {
    id: 'waitForChange',
    method: 'GET',
    path: '/notes-wait',
    summary: "Waits for the next change of the person's notes and answers with it; ends when its caller goes away.",
    output: FEED_EVENT,
    handle: async (request) => ({ status: OK, body: await waits().hold(request.user, request.signal) }),
  },
  {
    id: 'waitStatus',
    method: 'GET',
    path: '/notes-wait/status',
    summary:
      "What the person's waits have come to: the one held now, and how many were started, answered and cancelled.",
    output: {
      type: 'object',
      properties: { waiting: { type: 'boolean' }, started: COUNT, answered: COUNT, cancelled: COUNT },
      required: ['waiting', 'started', 'answered', 'cancelled'],
    },
    handle: (request) => Promise.resolve({ status: OK, body: waits().counts(request.user) }),
  },
  {
    id: 'forgetNotesThread',
    method: 'POST',
    path: '/forget',
    summary: "Erases one of the person's threads from everywhere the harness keeps it.",
    input: THREAD_SHAPE,
    output: THREAD_SHAPE,
    handle: async (request, context) => {
      const { thread } = request.body as { readonly thread: string };
      if (!THREAD.test(thread))
        throw new ApiError('bad_thread', 'a thread is 1 to 64 letters, digits, _ and -', BAD_REQUEST);
      await context.eraseThread(request.user, thread);
      return { status: OK, body: { thread } };
    },
  },
  {
    id: 'watchFeed',
    path: '/notes-feed',
    summary: "Streams the person's saves and removals as they are made.",
    event: FEED_EVENT,
    feed,
  },
];

export const api = serveApi({ title: 'Notes', version: '1.0.0', routes });
