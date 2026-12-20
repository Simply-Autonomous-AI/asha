// Chat's types and limits (docs/plans/chat.md; part 3 tasks, 1.3; R110, R119, R126): what a message, a session, a usage
// figure and an event are on the wire, how long each part of them may be, and the three small functions every later step
// and the page share. Equal copies of the types and of textOf are in modules/app_chat/src/shapes.ts; their one witness is
// tests/fixtures/chat/wire.json. This file imports nothing and uses only what a browser and Node both have, and it loads
// under `node --experimental-strip-types` (no enum, no parameter property), since api.ts reaches it.
//
// Every limit is in UTF-8 bytes unless it says characters: a string a limit applies to is cut at a character boundary by
// `cutBytes`, so a shape's `maxLength`, which counts characters (shapes.ts), is never the tighter of the two.

/**
 * One piece of a message, in order. `kind` is open: a later kind must not break an older reader. `text` is required of
 * kind `text`. `call` (R191), on a text part alone, is the model call that wrote its words: the id `model_delta.call` names
 * them by while they stream, so that a page holding both knows the saved words for the streamed ones. 1 to 64 characters;
 * never sent to a model (`textOf` is the words alone).
 */
export interface Part {
  kind: string;
  text?: string;
  call?: string;
}

export type MessageState = 'answering' | 'done' | 'stopped' | 'failed';

/**
 * A page a reply cites. `n` is the number the reply's text cites it by; `published` is never set (the tools return no
 * date). `cameFrom` is the address the page came under when that was not the one asked for (R137): text, at most
 * `MAX_CAME_FROM_BYTES`, http or https alone, shown and never made a link.
 */
export interface Source {
  n: number;
  title: string;
  url: string;
  published?: string;
  excerpt: string;
  cameFrom?: string;
}

/** A search the reply made: how many results came back and from how many sites. */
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

/** A read the reply made of up to five addresses, each cut for display and never a link; `cameFrom` is a Source's (R137). */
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
  role: 'user' | 'assistant';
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

/** On the wire one object, `t` required, a free string: a later kind of event must not break `api:check`. */
export type ChatEvent =
  | { t: 'session'; session: Session }
  | { t: 'message'; chat: string; id: string; seq: number; state: MessageState }
  | { t: 'deleted'; id: string }
  | { t: 'usage'; usage: Usage };

// ---- Limits ---------------------------------------------------------------------------------------------------------

/**
 * A chat's id, and a send's key: the harness's own label for a thread (`SEND_LABEL`), 1 to 64 letters, digits, `_` and
 * `-`; the id is the `say` thread. It matches "c1-ab_9" and rejects "week 42" and "".
 * https://regex101.com/?flavor=javascript&regex=%5E%5BA-Za-z0-9_-%5D%7B1%2C64%7D%24&testString=c1-ab_9%0Aweek%2042
 */
export const CHAT_ID = /^[A-Za-z0-9_-]{1,64}$/u;
export const MAX_ID_LENGTH = 64;
/** A title is 1 to 60 characters. */
export const MAX_TITLE_CHARS = 60;
/** A message's `parts`, as JSON (R110): a reply is cut to it, a person's message is refused past it. */
export const MAX_PARTS_BYTES = 32_768;
/** A person's text (R106: through the relay a message holds this much with its body). */
export const MAX_TEXT_BYTES = 32_768;
/** A person's text, written as JSON inside its quotes: past this the page cannot read the message (O11). */
export const MAX_TEXT_JSON_BYTES = 40_000;
export const MAX_PARTS = 16;
export const MAX_KIND_BYTES = 32;
/** A part's `call` (R191): 1 to 64 characters. */
export const MAX_CALL_LENGTH = 64;
/** At most 8 sources are cited by a message (R119): the ninth's mark goes out of the text. */
export const MAX_SOURCES = 8;
/** The number `n` a source may carry: one for each distinct address a message's searches and reads met. */
export const MAX_SOURCE_N = 1_000;
export const MAX_SOURCE_TITLE_BYTES = 200;
/** A longer address is never offered to the model, so none is kept. */
export const MAX_SOURCE_URL_BYTES = 1_024;
export const MAX_SOURCE_EXCERPT_BYTES = 280;
export const MAX_QUERY_BYTES = 200;
/** What one message may hold of each (the loop's own caps, T18). */
export const MAX_SEARCHES = 5;
export const MAX_READS = 3;
export const MAX_READ_URLS = 5;
/** An address of a read is cut to this for display. */
export const MAX_READ_URL_BYTES = 256;
/** Where a page came from (R137), as text: an address shown (`shownUrl`) cut to this. */
export const MAX_CAME_FROM_BYTES = 200;
/** A time is ISO 8601 with milliseconds, `2026-12-16T10:00:00.000Z`: 24 characters. */
export const TIME_LENGTH = 24;
/** The most a list or a page of messages returns, and the most a page of messages holds in bytes (48 KiB). */
export const MAX_PAGE_ITEMS = 50;
export const MAX_PAGE_BYTES = 49_152;
/** The most the wire lets an answer and an event hold (src/shared/protocol.ts: API_ANSWER_MAX_BYTES, API_EVENT_MAX_BYTES). */
export const MAX_ANSWER_BYTES = 65_536;
export const MAX_EVENT_BYTES = 16_384;
/**
 * The largest message, as JSON, with every field at its limit and every quote doubled (R126 O2): 58,561 bytes with a
 * `cameFrom` on each of the eight sources and the three reads (R137), rounded up to the hundred; the test builds it.
 */
export const MAX_MESSAGE_BYTES = 58_600;
/** A message over this is re-fitted when it is saved: `fitParts(parts, REFIT_MESSAGE_BYTES − the JSON of every other field)`. */
export const REFIT_MESSAGE_BYTES = 60_000;
/** A person's file: the owner's, and a shared person's; the folder's sum; the people; and what a reply already begun may add. */
export const OWNER_FILE_BYTES = 7_340_032;
export const SHARED_FILE_BYTES = 524_288;
export const FOLDER_BYTES = 7_340_032;
export const MAX_PEOPLE = 250;
export const LEEWAY_BYTES = 131_072;

/** What a reply ends with when `fitParts` cut it. */
export const CUT_MARK = '[cut]';

// ---- Refusals -------------------------------------------------------------------------------------------------------

/** What an operation answers when it refuses: `ApiError(code, message, status, retryable)` (src/agent-sdk/api.ts). */
export interface Refusal {
  readonly code: string;
  readonly status: number;
  readonly message: string;
  /** Whether the same call may be made again and be answered (the page's `remove` waits and retries `session_busy`). */
  readonly retryable: boolean;
}

/**
 * The refusals of the API (plan 1.5), in one place, since `openapi.json` cannot carry them (the document the SDK checks has
 * only a 200): T8's routes answer them, T12's page reads them by `code`. `store_damaged` is every route's, when that
 * person's file cannot be read; `save_failed` is every route's that changes data, when its copy cannot be written;
 * `unconfirmed` is theirs too, when the save was refused because the agent is stopping (R253);
 * `erase_failed` is the delete's alone, when the chat is out of the list but its thread is still in the harness: ask again (R198).
 */
export const REFUSAL = {
  notBuilt: { code: 'not_built', status: 501, message: 'not built yet', retryable: false },
  badCursor: { code: 'bad_cursor', status: 400, message: 'the cursor is not one this list gave', retryable: false },
  notFound: { code: 'not_found', status: 404, message: 'there is no such chat', retryable: false },
  chatDeleted: { code: 'chat_deleted', status: 409, message: 'that chat was deleted', retryable: false },
  sessionBusy: { code: 'session_busy', status: 409, message: 'the chat is answering', retryable: true },
  storeFull: { code: 'store_full', status: 507, message: 'your chats are full', retryable: false },
  folderFull: { code: 'folder_full', status: 507, message: 'there is no room for another person', retryable: false },
  storeDamaged: { code: 'store_damaged', status: 500, message: 'your chats cannot be read', retryable: false },
  saveFailed: { code: 'save_failed', status: 503, message: 'your chats could not be saved', retryable: true },
  /**
   * R253: the change was made, but the daemon refused its save because the agent is stopping, so it may not be kept. Neither
   * a success nor `save_failed`: R237's words for a call that may already have taken effect, and a repeat is safe.
   */
  unconfirmed: {
    code: 'unconfirmed',
    status: 503,
    message: 'what it asked may already have been done',
    retryable: true,
  },
  eraseFailed: {
    code: 'erase_failed',
    status: 503,
    message: 'the chat could not be erased completely; delete it again',
    retryable: true,
  },
} as const satisfies Readonly<Record<string, Refusal>>;

// ---- Functions ------------------------------------------------------------------------------------------------------

const encoder = new TextEncoder();
/** The two quotes a JSON string has around its text. */
const JSON_QUOTES = 2;
/** `[` and `]`: what the JSON of no parts is. */
const EMPTY_ARRAY_BYTES = 2;
/** The comma between two parts of an array. */
const COMMA_BYTES = 1;

/** The UTF-8 bytes of `text`. */
export const utf8Bytes = (text: string): number => encoder.encode(text).length;

/** The UTF-8 bytes of `value` written as JSON. */
export const jsonBytes = (value: unknown): number => utf8Bytes(JSON.stringify(value));

/** What one character takes inside a JSON string: its UTF-8 bytes, or its escape (`"` and `\` two, a control character two or six). */
const charJsonBytes = (char: string): number => utf8Bytes(JSON.stringify(char)) - JSON_QUOTES;

/** The longest start of `text`, in whole characters (never half of one written as two UTF-16 units), that `size` puts within `budget`. */
function prefixWithin(text: string, budget: number, size: (char: string) => number): string {
  const chars = Array.from(text);
  let total = 0;
  const ends = chars.map((char) => {
    total += size(char);
    return total;
  });
  return chars.slice(0, ends.filter((end) => end <= budget).length).join('');
}

/** The longest start of `text` of at most `maxBytes` UTF-8 bytes, cut at a character boundary: never in the middle of one. */
export const cutBytes = (text: string, maxBytes: number): string => prefixWithin(text, maxBytes, utf8Bytes);

/** The dot that ends a host, the root's own: `e.example.` is a host, `e.example..` has an empty label. */
const ROOT_DOT = '.';

/** Whether a host has a label that is empty: `a..b`, `.a`, a lone dot. */
function hasEmptyLabel(host: string): boolean {
  const names = host.endsWith(ROOT_DOT) ? host.slice(0, -ROOT_DOT.length) : host;
  return names.split('.').some((label) => label === '');
}

/**
 * An address as `new URL` writes it, every `\` written `%5C`; or undefined unless it is one the page links: http or
 * https, with no user name or password, no `"` anywhere in it (a host may hold one, and JSON doubles it), and no empty
 * label in its host.
 */
function httpAddress(address: string): string | undefined {
  try {
    const url = new URL(address);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    if (url.username !== '' || url.password !== '') return undefined;
    if (url.href.includes('"') || hasEmptyLabel(url.hostname)) return undefined;
    return url.href.replaceAll('\\', '%5C');
  } catch {
    return undefined;
  }
}

/**
 * The address a Source keeps (R126 O2, R137): `new URL(address).href` with every `\` written `%5C`, so that no byte of it
 * is doubled when it is written as JSON; or undefined when `address` is no address, is not http or https (a `data:` address
 * keeps its quotes raw, and a `javascript:` one is no page), holds credentials, a quote or an empty label in its host (the
 * page's link() makes those plain text, so a number would point to nothing), or is over `maxBytes` once written so
 * (percent-encoding grows a non-ASCII character nine times: the bound is of the kept form, which is what a shape counts).
 * `href` keeps a `\` in a query and a fragment, which is what the rewrite is for.
 */
export function keptUrl(address: string, maxBytes: number = MAX_SOURCE_URL_BYTES): string | undefined {
  const kept = httpAddress(address);
  return kept !== undefined && utf8Bytes(kept) <= maxBytes ? kept : undefined;
}

/**
 * An address shown, as a Read's urls and a `cameFrom` are: the kept form cut to `maxBytes` (never cut first: a cut raw
 * address grows when it is written), at a character boundary; or undefined when it is no http or https address. Text, never a link.
 */
export function shownUrl(address: string, maxBytes: number): string | undefined {
  const kept = httpAddress(address);
  return kept === undefined ? undefined : cutBytes(kept, maxBytes);
}

/** The plain words of a message: the `text` of each part of kind `text`, in order, joined by a blank line. A part of another kind is no words. */
export function textOf(parts: readonly Part[]): string {
  return parts
    .flatMap((part) => (part.kind === 'text' && typeof part.text === 'string' ? [part.text] : []))
    .join('\n\n');
}

/** Whether a part's `call` is as R191 has it: absent, or 1 to 64 characters on a part of kind `text`. */
export function callFits(part: Part): boolean {
  if (part.call === undefined) return true;
  return part.kind === 'text' && part.call.length >= 1 && part.call.length <= MAX_CALL_LENGTH;
}

/**
 * `parts` as JSON within `maxBytes` (R110, R126 O5): the whole parts from the start while they fit, and no more than
 * `MAX_PARTS` of them with the cut standing as the last; the first that does not fit, a part of kind `text`, cut at a
 * character boundary and ended `[cut]`; and the rest dropped. The first that does not fit and is of another kind (a
 * widget, R140) cannot be cut, and a kind is counted by its whole JSON whatever fields it has, so it is dropped with the
 * rest and a part `[cut]` of its own stands in its place. When the kept parts leave no room even for that, the last of
 * them is cut in its turn, so that a reply that lost anything ends in `[cut]` whenever `maxBytes` holds one part of it.
 * `maxBytes` under what an empty list takes gives no parts.
 */
export function fitParts(parts: readonly Part[], maxBytes: number = MAX_PARTS_BYTES): Part[] {
  /** The parts a result may start with: a part past the sixteenth is never kept, so it is never measured. */
  const head = parts.slice(0, MAX_PARTS);
  const sizes = head.map((part) => jsonBytes(part));
  /** The JSON of the first `count` parts: the brackets, each part and a comma between. */
  const sizeOf = (count: number): number =>
    EMPTY_ARRAY_BYTES +
    sizes.slice(0, count).reduce((sum, size) => sum + size, 0) +
    Math.max(0, count - 1) * COMMA_BYTES;
  const counts = [...Array<undefined>(head.length + 1).keys()];
  const fitting = counts.filter((count) => sizeOf(count) <= maxBytes).length;
  if (fitting === 0) return [];
  if (fitting === head.length + 1 && parts.length <= MAX_PARTS) return [...parts];
  const mark: Part = { kind: 'text', text: CUT_MARK };
  /**
   * The first `index` parts whole and then, in the place of the next, its start and `[cut]` (a part of kind `text`) or the
   * mark alone; when not even the mark fits after them, the same one part earlier; no parts when it fits after none.
   */
  const placed = (index: number): Part[] => {
    const kept = parts.slice(0, index);
    const next = parts[index];
    const room = maxBytes - sizeOf(index) - (index > 0 ? COMMA_BYTES : 0);
    if (next !== undefined && next.kind === 'text' && typeof next.text === 'string') {
      const budget = room - jsonBytes({ ...next, text: '' }) - utf8Bytes(CUT_MARK);
      if (budget >= 0) return [...kept, { ...next, text: prefixWithin(next.text, budget, charJsonBytes) + CUT_MARK }];
    }
    if (jsonBytes(mark) <= room) return [...kept, mark];
    return index > 0 ? placed(index - 1) : [];
  };
  return placed(Math.min(fitting - 1, MAX_PARTS - 1));
}
