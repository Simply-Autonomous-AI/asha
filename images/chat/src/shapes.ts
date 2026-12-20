// The shapes of Chat's API (docs/plans/chat.md; part 3 tasks, 1.3 and 1.5): every input and every answer of the eight
// operations, in the closed subset of OpenAPI the SDK and the daemon check with (src/shared/api-document.ts), and the one
// event of the stream. An object is always closed, so an answer holding a field that is not here fails in `serveApi`
// before the page sees it. `Part.kind` and `ChatEvent.t` are free strings, on purpose: a shape with an enum would make
// the next kind of part or of event break `api:check` for a page that cannot yet read it (a widget, R140, is a part of a
// kind of its own). Only the message state and the role (user or assistant, R142) are enums.
// A shape's `maxLength` counts characters, a limit of types.ts counts bytes, so a string cut to its byte limit is always
// inside its shape; the shapes hold only what a wire value can be (the code cuts to the byte limit before it answers).
//
// Loaded by `node --experimental-strip-types` (api.ts reaches it): `import type`, no enum, no parameter property.

import type { ApiShape } from '../../../src/shared/api-document.js';
import {
  MAX_CAME_FROM_BYTES,
  MAX_CALL_LENGTH,
  MAX_ID_LENGTH,
  MAX_KIND_BYTES,
  MAX_PAGE_ITEMS,
  MAX_PARTS,
  MAX_PARTS_BYTES,
  MAX_QUERY_BYTES,
  MAX_READS,
  MAX_READ_URLS,
  MAX_READ_URL_BYTES,
  MAX_SEARCHES,
  MAX_SOURCES,
  MAX_SOURCE_EXCERPT_BYTES,
  MAX_SOURCE_N,
  MAX_SOURCE_TITLE_BYTES,
  MAX_SOURCE_URL_BYTES,
  MAX_TITLE_CHARS,
  TIME_LENGTH,
} from './types.js';

/** The four states of a message, and the two roles (R142): the two enums of the document. */
const MESSAGE_STATES = ['answering', 'done', 'stopped', 'failed'];
const ROLES = ['user', 'assistant'];
/** A count the page shows (messages in a chat, results of a search, characters read): far beyond what any message holds. */
const MAX_COUNT = 1_000_000_000;
/** The longest sequence number or byte figure: a safe integer's 16 digits. */
const MAX_FIGURE = Number.MAX_SAFE_INTEGER;
/** A cursor is `<usedAt in ms>.<id>`: 13 digits, a dot and an id. */
const MAX_CURSOR_LENGTH = 80;
/** A kind of event is a short word. */
const MAX_EVENT_KIND_LENGTH = 32;

/** A chat's id, a send's key and a message's id, a conversation's: a label of 1 to 64 characters (types.ts CHAT_ID). */
export const LABEL: ApiShape = { type: 'string', minLength: 1, maxLength: MAX_ID_LENGTH };
const TIME: ApiShape = { type: 'string', minLength: TIME_LENGTH, maxLength: TIME_LENGTH };
const COUNT: ApiShape = { type: 'integer', minimum: 0, maximum: MAX_COUNT };
const TITLE: ApiShape = { type: 'string', minLength: 1, maxLength: MAX_TITLE_CHARS };
/** Where a page came from (R137): an address shown as text, never a link. */
const CAME_FROM: ApiShape = { type: 'string', minLength: 1, maxLength: MAX_CAME_FROM_BYTES };

/**
 * A part: `kind` is a free string and `text` is its words; `call` the model call that wrote them (R191), on a text part
 * alone, which the store keeps to (the subset cannot say it); a part of a kind nobody knows has no more fields here.
 */
export const PART: ApiShape = {
  type: 'object',
  properties: {
    kind: { type: 'string', minLength: 1, maxLength: MAX_KIND_BYTES },
    text: { type: 'string', maxLength: MAX_PARTS_BYTES },
    call: { type: 'string', minLength: 1, maxLength: MAX_CALL_LENGTH },
  },
  required: ['kind'],
};

export const SOURCE: ApiShape = {
  type: 'object',
  properties: {
    n: { type: 'integer', minimum: 1, maximum: MAX_SOURCE_N },
    title: { type: 'string', maxLength: MAX_SOURCE_TITLE_BYTES },
    url: { type: 'string', minLength: 1, maxLength: MAX_SOURCE_URL_BYTES },
    published: TIME,
    excerpt: { type: 'string', maxLength: MAX_SOURCE_EXCERPT_BYTES },
    cameFrom: CAME_FROM,
  },
  required: ['n', 'title', 'url', 'excerpt'],
};

export const SEARCH: ApiShape = {
  type: 'object',
  properties: {
    query: { type: 'string', maxLength: MAX_QUERY_BYTES },
    at: TIME,
    ok: { type: 'boolean' },
    results: COUNT,
    sites: COUNT,
    // Web search is off on this server, so it was not made (docs/plans/chat.md, "Capabilities").
    off: { type: 'boolean' },
  },
  required: ['query', 'at', 'ok', 'results', 'sites'],
};

export const READ: ApiShape = {
  type: 'object',
  properties: {
    urls: { type: 'array', items: { type: 'string', maxLength: MAX_READ_URL_BYTES }, maxItems: MAX_READ_URLS },
    at: TIME,
    ok: { type: 'boolean' },
    chars: COUNT,
    failed: COUNT,
    cameFrom: CAME_FROM,
    off: { type: 'boolean' },
  },
  required: ['urls', 'at', 'ok', 'chars', 'failed'],
};

export const MESSAGE: ApiShape = {
  type: 'object',
  properties: {
    id: LABEL,
    seq: { type: 'integer', minimum: 1, maximum: MAX_FIGURE },
    role: { type: 'string', enum: ROLES },
    parts: { type: 'array', items: PART, maxItems: MAX_PARTS },
    state: { type: 'string', enum: MESSAGE_STATES },
    at: TIME,
    sources: { type: 'array', items: SOURCE, maxItems: MAX_SOURCES },
    searches: { type: 'array', items: SEARCH, maxItems: MAX_SEARCHES },
    reads: { type: 'array', items: READ, maxItems: MAX_READS },
    conversation: LABEL,
    interrupted: { type: 'boolean' },
  },
  required: ['id', 'seq', 'role', 'parts', 'state', 'at', 'sources', 'searches', 'reads'],
};

export const SESSION: ApiShape = {
  type: 'object',
  properties: {
    id: LABEL,
    title: TITLE,
    createdAt: TIME,
    usedAt: TIME,
    messages: COUNT,
    answering: { type: 'boolean' },
    olderLeftOut: { type: 'boolean' },
  },
  required: ['id', 'title', 'createdAt', 'usedAt', 'messages', 'answering', 'olderLeftOut'],
};

export const USAGE: ApiShape = {
  type: 'object',
  properties: {
    bytes: { type: 'integer', minimum: 0, maximum: MAX_FIGURE },
    limit: { type: 'integer', minimum: 1, maximum: MAX_FIGURE },
  },
  required: ['bytes', 'limit'],
};

/**
 * One event: `t` is required and free; the other fields are the ones the four kinds carry (`session`; `chat`, `id`, `seq`
 * and `state`; `id`; `usage`), each optional, since which are there is the kind's. The page reads an event by its `t`.
 */
export const CHAT_EVENT: ApiShape = {
  type: 'object',
  properties: {
    t: { type: 'string', minLength: 1, maxLength: MAX_EVENT_KIND_LENGTH },
    session: SESSION,
    chat: LABEL,
    id: LABEL,
    seq: { type: 'integer', minimum: 1, maximum: MAX_FIGURE },
    state: { type: 'string', enum: MESSAGE_STATES },
    usage: USAGE,
  },
  required: ['t'],
};

// ---- Inputs ---------------------------------------------------------------------------------------------------------

export const LIST_SESSIONS_QUERY: ApiShape = {
  type: 'object',
  properties: {
    before: { type: 'string', minLength: 1, maxLength: MAX_CURSOR_LENGTH },
    limit: { type: 'integer', minimum: 1, maximum: MAX_PAGE_ITEMS },
  },
};

export const CREATE_SESSION_INPUT: ApiShape = {
  type: 'object',
  properties: { id: LABEL, title: TITLE },
  required: ['id'],
};

export const SESSION_PARAMS: ApiShape = { type: 'object', properties: { id: LABEL }, required: ['id'] };

export const RENAME_SESSION_INPUT: ApiShape = { type: 'object', properties: { title: TITLE }, required: ['title'] };

export const LIST_MESSAGES_QUERY: ApiShape = {
  type: 'object',
  properties: {
    before: { type: 'integer', minimum: 1, maximum: MAX_FIGURE },
    limit: { type: 'integer', minimum: 1, maximum: MAX_PAGE_ITEMS },
  },
};

export const STOP_REPLY_INPUT: ApiShape = { type: 'object', properties: { reply: LABEL } };

// ---- Answers --------------------------------------------------------------------------------------------------------

export const LIST_SESSIONS_OUTPUT: ApiShape = {
  type: 'object',
  properties: {
    sessions: { type: 'array', items: SESSION, maxItems: MAX_PAGE_ITEMS },
    next: { type: 'string', minLength: 1, maxLength: MAX_CURSOR_LENGTH },
    usage: USAGE,
  },
  required: ['sessions', 'usage'],
};

export const DELETE_SESSION_OUTPUT: ApiShape = { type: 'object', properties: { id: LABEL }, required: ['id'] };

export const LIST_MESSAGES_OUTPUT: ApiShape = {
  type: 'object',
  properties: {
    messages: { type: 'array', items: MESSAGE, maxItems: MAX_PAGE_ITEMS },
    next: { type: 'integer', minimum: 1, maximum: MAX_FIGURE },
  },
  required: ['messages'],
};

export const STOP_REPLY_OUTPUT: ApiShape = {
  type: 'object',
  properties: { stopped: { type: 'boolean' } },
  required: ['stopped'],
};
