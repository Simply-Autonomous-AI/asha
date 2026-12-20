// The shell of Chat's image (docs/plans/chat.md; part 3 tasks, T5a; R110, R119, R126): its eight operations declared (what
// the seven routes answer is tests/unit/chat-api.test.ts's), its types and limits and the three small functions on them, the one `openapi.json`.

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { EventFeed } from '../../src/agent-sdk/api.js';
import { problemOf } from '../../src/shared/api-document.js';
import { canonicalJson } from '../../src/shared/jcs.js';
import { API_ANSWER_MAX_BYTES, API_EVENT_MAX_BYTES } from '../../src/shared/protocol.js';
import { api } from '../../images/chat/src/api.js';
import { publish } from '../../images/chat/src/feed.js';
import {
  CHAT_EVENT,
  LABEL,
  LIST_MESSAGES_OUTPUT,
  LIST_SESSIONS_OUTPUT,
  MESSAGE,
  PART,
  READ,
  SEARCH,
  SESSION,
  SOURCE,
  USAGE,
} from '../../images/chat/src/shapes.js';
import {
  CHAT_ID,
  CUT_MARK,
  FOLDER_BYTES,
  LEEWAY_BYTES,
  MAX_ANSWER_BYTES,
  MAX_CAME_FROM_BYTES,
  MAX_EVENT_BYTES,
  MAX_MESSAGE_BYTES,
  MAX_PAGE_BYTES,
  MAX_PARTS,
  MAX_PARTS_BYTES,
  MAX_PEOPLE,
  MAX_TEXT_BYTES,
  MAX_TEXT_JSON_BYTES,
  OWNER_FILE_BYTES,
  REFIT_MESSAGE_BYTES,
  REFUSAL,
  SHARED_FILE_BYTES,
  MAX_READS,
  MAX_READ_URLS,
  MAX_READ_URL_BYTES,
  MAX_SEARCHES,
  MAX_SOURCES,
  MAX_SOURCE_EXCERPT_BYTES,
  MAX_SOURCE_TITLE_BYTES,
  MAX_SOURCE_URL_BYTES,
  MAX_QUERY_BYTES,
  MAX_TITLE_CHARS,
  MAX_CALL_LENGTH,
  callFits,
  cutBytes,
  fitParts,
  jsonBytes,
  keptUrl,
  shownUrl,
  textOf,
  utf8Bytes,
  type ChatEvent,
  type Message,
  type MessageState,
  type Part,
  type Read,
  type Search,
  type Session,
  type Source,
  type Usage,
} from '../../images/chat/src/types.js';
import { DEFAULT_CONTEXT_SIZE, chatContext, reply } from '../helpers/chat-context.js';

const REPO = join(import.meta.dirname, '..', '..');
const IMAGE = join(REPO, 'images', 'chat');
const TIME = '2026-12-16T10:00:00.000Z';
const DONE: MessageState = 'done';
/** A label at its longest, and the figures of a page and a cursor (types.ts, shapes.ts). */
const LABEL_LENGTH = 64;
const PAGE_ITEMS = 50;
const CURSOR_LENGTH = 80;
/** A count or a figure so large that it takes its most digits: a message's `results`, `sites`, `chars`, `failed`, a session's `messages`. */
const BIG_COUNT = 999_999_999;
const NOT_BUILT_STATUS = 501;
/** The largest message is within this many bytes of `MAX_MESSAGE_BYTES`: a test that builds less than that builds the wrong message. */
const LARGEST_SLACK_BYTES = 100;
/** The two quotes of a JSON string. */
const JSON_QUOTES = 2;
/** A limit's one-over: what the shapes must refuse. */
const ONE_OVER = 1;
const PARTS_OVER = 17;
const CHAT_ID_OVER = 65;
/** The sizes `fitParts` is tried at, in bytes. */
const PART_BYTES = 20_000;
const WIDE_BYTES = 40_000;
const MANY_CONTROLS = 10_000;
const MANY_ASTRALS = 20_000;
const CONTROL_JSON_BYTES = 6;
const ASTRAL_BYTES = 4;
const SMALL_ROOM = 60;
const SMALL_TEXT = 100;
const FIT_LIMITS = [0, 1, 2, 30, 100, 1_000, 5_100, 7_000, 12_000, 40_000];
const MIXED_SIZES = { text: 5_000, quotes: 3_000, other: 900, astral: 500 };
/** `https://e.example/?` and this many euro signs is 1,024 raw bytes and grows to 3,034 when `new URL` percent-encodes it (nine bytes a sign). */
const EUROS_AT_1024 = 335;
const EUROS_KEPT_BYTES = 3_034;
const EUROS_WITHIN = 100;
const HOST_QUOTES = 1_000;
/** The room left after a first part that is less than a part frame and a mark; a lone mark's JSON; and how many limits the sweep tries from it. */
const CUT_ROOM_SHORT = 10;
const COMMA_BYTES = 1;
const SWEEP_LIMITS = 400;

/** What the daemon counts of an answer's body and of an event: the UTF-8 bytes of its JSON. */
const daemonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));

/**
 * An address of exactly `bytes` bytes once kept (at least 19): backslashes, which `new URL` keeps in a query and `keptUrl`
 * writes `%5C` (three bytes each), and as many letters as the rest takes.
 */
function addressOf(bytes: number): string {
  const start = 'https://e.example/?';
  const each = '%5C'.length;
  const slashes = Math.floor((bytes - start.length) / each);
  const letters = (bytes - start.length) % each;
  return `${start}${'\\'.repeat(slashes)}${'a'.repeat(letters)}`;
}

/** `part` as the JSON of one part of kind text with `text`: what a text's size is on top of its own bytes. */
const textPartOf = (text: string): Part => ({ kind: 'text', text });
const PART_FRAME_BYTES = jsonBytes(textPartOf(''));
/** The least room that holds a cut mark: the brackets and one part of text `[cut]`. */
const LONE_MARK_BYTES = JSON_QUOTES + jsonBytes(textPartOf(CUT_MARK));

/** The largest message 1.3's limits allow (R126 O2): every list full, every field at its maximum, quotes doubled. */
function largestMessage(): Message {
  const address = keptUrl(addressOf(MAX_SOURCE_URL_BYTES));
  const readAddress = keptUrl(addressOf(MAX_READ_URL_BYTES));
  const cameFrom = keptUrl(addressOf(MAX_CAME_FROM_BYTES), MAX_CAME_FROM_BYTES);
  if (address === undefined || readAddress === undefined || cameFrom === undefined)
    throw new Error('the test addresses are no addresses');
  const quotes = (count: number): string => '"'.repeat(count);
  return {
    id: 'm'.repeat(LABEL_LENGTH),
    seq: Number.MAX_SAFE_INTEGER,
    role: 'assistant',
    parts: fitParts([textPartOf(quotes(MAX_PARTS_BYTES))], MAX_PARTS_BYTES),
    state: DONE,
    at: TIME,
    sources: Array.from({ length: MAX_SOURCES }, (_, index): Source => ({
      n: index + 1,
      title: quotes(MAX_SOURCE_TITLE_BYTES),
      url: address,
      published: TIME,
      excerpt: quotes(MAX_SOURCE_EXCERPT_BYTES),
      cameFrom,
    })),
    searches: Array.from({ length: MAX_SEARCHES }, (): Search => ({
      query: quotes(MAX_QUERY_BYTES),
      at: TIME,
      ok: true,
      results: BIG_COUNT,
      sites: BIG_COUNT,
    })),
    reads: Array.from({ length: MAX_READS }, (): Read => ({
      urls: Array.from({ length: MAX_READ_URLS }, () => readAddress),
      at: TIME,
      ok: true,
      chars: BIG_COUNT,
      failed: BIG_COUNT,
      cameFrom,
    })),
    conversation: 'c'.repeat(LABEL_LENGTH),
    interrupted: true,
  };
}

const session = (over: Partial<Session> = {}): Session => ({
  id: 's'.repeat(LABEL_LENGTH),
  title: 'T',
  createdAt: TIME,
  usedAt: TIME,
  messages: BIG_COUNT,
  answering: true,
  olderLeftOut: true,
  ...over,
});

describe('Chat image: the eight operations', () => {
  const EXPECTED = [
    ['listSessions', 'get', '/sessions'],
    ['createSession', 'post', '/sessions'],
    ['getSession', 'get', '/sessions/{id}'],
    ['renameSession', 'patch', '/sessions/{id}'],
    ['deleteSession', 'delete', '/sessions/{id}'],
    ['listMessages', 'get', '/sessions/{id}/messages'],
    ['stopReply', 'post', '/sessions/{id}/stop'],
    ['watchChats', 'get', '/updates'],
  ];

  const documented = (): readonly (readonly [string, string, string])[] => {
    const paths = (api.document as { paths: Record<string, Record<string, { operationId: string }>> }).paths;
    return Object.entries(paths).flatMap(([path, methods]) =>
      Object.entries(methods).map(([method, operation]) => [operation.operationId, method, path] as const),
    );
  };

  it('every operation of 1.5 is declared with its id, method and path', () => {
    expect(documented()).toEqual(EXPECTED);
  });

  it('watchChats is a stream, and the document says so', () => {
    const paths = (api.document as { paths: Record<string, { get: { responses: Record<string, unknown> } }> }).paths;
    const answer = JSON.stringify(paths['/updates']?.get.responses);
    expect(answer).toContain('text/event-stream');
    expect(answer).toContain('itemSchema');
  });

  it('the stream is named in words the framework does not use: no operation events and no path /events (R157, the names guard)', () => {
    const text = JSON.stringify(api.document);
    expect(text).not.toContain('"operationId":"events"');
    expect(Object.keys((api.document as { paths: object }).paths)).not.toContain('/events');
  });

  it('the document api:check builds is openapi.json', () => {
    const committed = readFileSync(join(IMAGE, 'openapi.json'), 'utf8');
    expect(canonicalJson(JSON.parse(committed))).toBe(canonicalJson(api.document));
  });

  it('part kind and event t are free strings: the only enums of the document are the message state and the role', () => {
    const enums: unknown[] = [];
    const walk = (value: unknown): void => {
      if (Array.isArray(value)) value.forEach(walk);
      else if (typeof value === 'object' && value !== null) {
        Object.entries(value).forEach(([key, inner]) => {
          if (key === 'enum') enums.push(inner);
          else walk(inner);
        });
      }
    };
    walk(api.document);
    expect(enums.length).toBeGreaterThan(0);
    const STATES = ['answering', 'done', 'stopped', 'failed'];
    const ROLES = ['user', 'assistant'];
    enums.forEach((each) => {
      expect([STATES, ROLES]).toContainEqual(each);
    });
    expect(enums).toContainEqual(STATES);
    expect(enums).toContainEqual(ROLES);
    expect(
      problemOf(MESSAGE, { ...largestMessage(), parts: [{ kind: 'a kind nobody knows', text: 'x' }] }),
    ).toBeUndefined();
    expect(problemOf(CHAT_EVENT, { t: 'a kind of event nobody knows' })).toBeUndefined();
  });

  it('a role is one of two: user or assistant (R142), and the shape refuses a third', () => {
    const base = largestMessage();
    expect(problemOf(MESSAGE, { ...base, role: 'user' })).toBeUndefined();
    expect(problemOf(MESSAGE, { ...base, role: 'assistant' })).toBeUndefined();
    expect(problemOf(MESSAGE, { ...base, role: 'system' })).toBeDefined();
    expect(problemOf(MESSAGE, { ...base, role: '' })).toBeDefined();
  });

  it('the refusals of 1.5 are constants in one place, with the status and whether a retry may help', () => {
    expect(Object.values(REFUSAL).map(({ code, status, retryable }) => [code, status, retryable])).toEqual([
      ['not_built', 501, false],
      ['bad_cursor', 400, false],
      ['not_found', 404, false],
      ['chat_deleted', 409, false],
      ['session_busy', 409, true],
      ['store_full', 507, false],
      ['folder_full', 507, false],
      ['store_damaged', 500, false],
      ['save_failed', 503, true],
      ['unconfirmed', 503, true],
      ['erase_failed', 503, true],
    ]);
    Object.values(REFUSAL).forEach(({ code, message }) => {
      expect(code.split('_').every((word) => word !== '' && word === word.toLowerCase())).toBe(true);
      expect(code).not.toContain(' ');
      expect(message.length).toBeGreaterThan(0);
    });
    expect(new Set(Object.values(REFUSAL).map(({ code }) => code)).size).toBe(Object.keys(REFUSAL).length);
    expect(REFUSAL.notBuilt).toEqual({
      code: 'not_built',
      status: NOT_BUILT_STATUS,
      message: 'not built yet',
      retryable: false,
    });
  });
});

describe('Chat image: a message at every maximum', () => {
  it("a message at every maximum (1.3's figures, urls with backslashes, every came-from) is at most MAX_MESSAGE_BYTES", () => {
    const message = largestMessage();
    const bytes = daemonBytes(message);
    expect(bytes).toBeLessThanOrEqual(MAX_MESSAGE_BYTES);
    // The test builds the maximum and not some smaller message: within a hundred bytes of the figure the limits are.
    expect(bytes).toBeGreaterThan(MAX_MESSAGE_BYTES - LARGEST_SLACK_BYTES);
    expect(jsonBytes(message.parts)).toBeLessThanOrEqual(MAX_PARTS_BYTES);
    expect(problemOf(MESSAGE, message)).toBeUndefined();
  });

  it('no byte of a kept address is doubled when it is written as JSON', () => {
    const address = keptUrl(addressOf(MAX_SOURCE_URL_BYTES));
    expect(address).toBeDefined();
    expect(utf8Bytes(address ?? '')).toBe(MAX_SOURCE_URL_BYTES);
    expect(jsonBytes(address)).toBe(MAX_SOURCE_URL_BYTES + JSON_QUOTES);
    expect(address).toContain('%5C');
    expect(address).not.toContain('\\');
  });

  it('a page of one message at every maximum is one answer of at most 65,536 bytes, and fits its shape', () => {
    const page = { messages: [largestMessage()] };
    expect(daemonBytes(page)).toBeLessThanOrEqual(API_ANSWER_MAX_BYTES);
    expect(problemOf(LIST_MESSAGES_OUTPUT, page)).toBeUndefined();
  });

  it('the limits of the wire are the daemon limits', () => {
    expect(MAX_ANSWER_BYTES).toBe(API_ANSWER_MAX_BYTES);
    expect(MAX_EVENT_BYTES).toBe(API_EVENT_MAX_BYTES);
  });

  /** A title as long as the limit of characters made of the ones that grow most when written as JSON. */
  const GROWING = [
    ['quotes', '"'],
    ['control characters', '\u0001'],
    ['characters outside the basic plane', '\u{1F600}'],
  ] as const;

  it.each(GROWING)(
    'a session whose title is 60 %s is one event of at most 16,384 bytes, and fits its shape',
    (_name, char) => {
      const title = char.repeat(MAX_TITLE_CHARS);
      const event: ChatEvent = { t: 'session', session: session({ title }) };
      expect(problemOf(CHAT_EVENT, event)).toBeUndefined();
      const feed = new EventFeed();
      expect(() => {
        feed.publish('alice', event);
      }).not.toThrow();
      expect(daemonBytes(event)).toBeLessThanOrEqual(API_EVENT_MAX_BYTES);
    },
  );

  it.each(GROWING)(
    'a list of 50 sessions whose titles are 60 %s is one answer of at most 65,536 bytes',
    (_name, char) => {
      const title = char.repeat(MAX_TITLE_CHARS);
      const listing = {
        sessions: Array.from({ length: PAGE_ITEMS }, () => session({ title })),
        next: 'n'.repeat(CURSOR_LENGTH),
        usage: { bytes: Number.MAX_SAFE_INTEGER, limit: Number.MAX_SAFE_INTEGER },
      };
      expect(problemOf(LIST_SESSIONS_OUTPUT, listing)).toBeUndefined();
      expect(daemonBytes(listing)).toBeLessThanOrEqual(API_ANSWER_MAX_BYTES);
    },
  );

  it('a message event and a usage event are far under 16,384 bytes', () => {
    const message: ChatEvent = {
      t: 'message',
      chat: 'c'.repeat(LABEL_LENGTH),
      id: 'm'.repeat(LABEL_LENGTH),
      seq: Number.MAX_SAFE_INTEGER,
      state: 'answering',
    };
    expect(problemOf(CHAT_EVENT, message)).toBeUndefined();
    expect(daemonBytes(message)).toBeLessThan(API_EVENT_MAX_BYTES);
    expect(problemOf(USAGE, { bytes: 1, limit: BIG_COUNT })).toBeUndefined();
  });

  it('the shapes refuse what is past a limit', () => {
    const base = largestMessage();
    const refused = (name: string, over: Partial<Message>): void => {
      expect(problemOf(MESSAGE, { ...base, ...over }), name).toBeDefined();
    };
    refused('17 parts', { parts: Array.from({ length: PARTS_OVER }, () => textPartOf('x')) });
    refused('9 sources', { sources: [...base.sources, ...base.sources.slice(0, 1)] });
    refused('6 searches', { searches: [...base.searches, ...base.searches.slice(0, 1)] });
    refused('4 reads', { reads: [...base.reads, ...base.reads.slice(0, 1)] });
    refused('a source with n 0', { sources: [{ ...(base.sources[0] as Message['sources'][0]), n: 0 }] });
    refused('a state nobody knows', { state: 'asleep' as Message['state'] });
    refused('an empty call', { parts: [{ kind: 'text', text: 'x', call: '' }] });
    refused('a call of 65 characters', { parts: [{ kind: 'text', text: 'x', call: 'c'.repeat(MAX_CALL_LENGTH + 1) }] });
    expect(
      problemOf(MESSAGE, { ...base, parts: [{ kind: 'text', text: 'x', call: 'c'.repeat(MAX_CALL_LENGTH) }] }),
    ).toBeUndefined();
    expect(problemOf(SESSION, session({ title: 'x'.repeat(MAX_TITLE_CHARS + ONE_OVER) }))).toBeDefined();
    expect(problemOf(SESSION, session({ title: '' }))).toBeDefined();
    expect(problemOf(SESSION, { ...session(), unknown: ONE_OVER })).toBeDefined();
  });

  it('a chat id is a harness label', () => {
    expect(CHAT_ID.test('c1-ab_9')).toBe(true);
    expect(CHAT_ID.test('week 42')).toBe(false);
    expect(CHAT_ID.test('')).toBe(false);
    expect(CHAT_ID.test('a'.repeat(CHAT_ID_OVER))).toBe(false);
  });
});

describe('Chat image: textOf', () => {
  it('joins the text parts by a blank line', () => {
    expect(textOf([textPartOf('one'), textPartOf('two')])).toBe('one\n\ntwo');
  });

  it('gives nothing for no parts', () => {
    expect(textOf([])).toBe('');
  });

  it('leaves out a part of a kind nobody knows, and a text part with no text', () => {
    const parts = [
      textPartOf('one'),
      { kind: 'a kind nobody knows', text: 'not words' },
      { kind: 'text' },
      textPartOf('two'),
    ];
    expect(textOf(parts)).toBe('one\n\ntwo');
  });

  it('keeps an empty text, as the one place a part was', () => {
    expect(textOf([textPartOf('one'), textPartOf(''), textPartOf('two')])).toBe('one\n\n\n\ntwo');
  });

  it("a part's call is no words: the plain words, what a model is sent of a message, never hold it (R191)", () => {
    const parts = [{ ...textPartOf('one'), call: '00f067aa0ba902b7' }, textPartOf('two')];
    expect(textOf(parts)).toBe('one\n\ntwo');
    expect(textOf(parts)).not.toContain('00f067aa0ba902b7');
  });
});

describe("Chat image: a part's call (R191)", () => {
  it('fits when absent, or 1 to 64 characters on a part of kind text', () => {
    expect(callFits(textPartOf('x'))).toBe(true);
    expect(callFits({ kind: 'text', text: 'x', call: 'c' })).toBe(true);
    expect(callFits({ kind: 'text', text: 'x', call: 'c'.repeat(MAX_CALL_LENGTH) })).toBe(true);
    expect(callFits({ kind: 'text', text: 'x', call: '' })).toBe(false);
    expect(callFits({ kind: 'text', text: 'x', call: 'c'.repeat(MAX_CALL_LENGTH + 1) })).toBe(false);
    expect(callFits({ kind: 'widget', call: 'c' })).toBe(false);
    expect(callFits({ kind: 'widget' })).toBe(true);
  });
});

describe('Chat image: cutBytes and keptUrl', () => {
  it('cuts at a character boundary, never in the middle of one', () => {
    const smile = '\u{1F600}';
    expect(cutBytes(`a${smile}b`, ASTRAL_BYTES)).toBe('a');
    expect(cutBytes(`a${smile}b`, ASTRAL_BYTES + ONE_OVER)).toBe(`a${smile}`);
    expect(cutBytes('h\u00e9llo', JSON_QUOTES)).toBe('h');
    expect(cutBytes('abc', PAGE_ITEMS)).toBe('abc');
    expect(cutBytes('abc', 0)).toBe('');
    expect(cutBytes(smile.repeat(PAGE_ITEMS), ASTRAL_BYTES * JSON_QUOTES + ASTRAL_BYTES - ONE_OVER)).toBe(
      smile.repeat(JSON_QUOTES),
    );
  });

  it('writes a backslash of an address %5C, and refuses what is no address', () => {
    expect(keptUrl('https://e.example/?q=a\\b')).toBe('https://e.example/?q=a%5Cb');
    expect(keptUrl('https://E.example')).toBe('https://e.example/');
    expect(keptUrl('http://e.example/a')).toBe('http://e.example/a');
    expect(keptUrl('not an address')).toBeUndefined();
    expect(keptUrl('')).toBeUndefined();
  });

  it('holds the bound on the address as it is kept, after what `new URL` writes: 335 euro signs grow to 3,034 bytes', () => {
    const euros = `https://e.example/?${'\u20ac'.repeat(EUROS_AT_1024)}`;
    expect(utf8Bytes(euros)).toBeLessThanOrEqual(MAX_SOURCE_URL_BYTES);
    expect(utf8Bytes(new URL(euros).href)).toBe(EUROS_KEPT_BYTES);
    expect(keptUrl(euros)).toBeUndefined();
    // The same address with the euro signs few enough that the kept form is within the bound is kept.
    const fewer = `https://e.example/?${'\u20ac'.repeat(EUROS_WITHIN)}`;
    expect(utf8Bytes(keptUrl(fewer) ?? '')).toBeLessThanOrEqual(MAX_SOURCE_URL_BYTES);
    expect(keptUrl(fewer)).toBeDefined();
  });

  it('keeps an address of exactly the bound and refuses one byte over, and takes another bound when told', () => {
    const exact = keptUrl(addressOf(MAX_SOURCE_URL_BYTES));
    expect(utf8Bytes(exact ?? '')).toBe(MAX_SOURCE_URL_BYTES);
    expect(keptUrl(addressOf(MAX_SOURCE_URL_BYTES + ONE_OVER))).toBeUndefined();
    expect(utf8Bytes(keptUrl(addressOf(MAX_CAME_FROM_BYTES), MAX_CAME_FROM_BYTES) ?? '')).toBe(MAX_CAME_FROM_BYTES);
    expect(keptUrl(addressOf(MAX_CAME_FROM_BYTES + ONE_OVER), MAX_CAME_FROM_BYTES)).toBeUndefined();
  });

  it.each([
    ['a data address with quotes, which `new URL` keeps raw and JSON doubles', 'data:"""""""""'],
    ['a javascript address', 'javascript:alert(1)'],
    ['a mailto address', 'mailto:a@e.example'],
    ['an ftp address', 'ftp://e.example/a'],
    ['a file address', 'file:///etc/passwd'],
    ['a blob address', 'blob:https://e.example/1'],
  ])('keeps no address that is not http or https: %s', (_what, address) => {
    expect(keptUrl(address)).toBeUndefined();
    expect(shownUrl(address, MAX_READ_URL_BYTES)).toBeUndefined();
  });

  it.each([
    ['credentials: a user and a password', 'https://user:pw@e.example/'],
    ['a user name alone', 'https://user@e.example/'],
    ['a quote in the host, which `new URL` keeps raw and JSON doubles', 'https://"/'],
    ['a host of 1,000 quotes', `https://${'"'.repeat(HOST_QUOTES)}/`],
    ['an empty label in the host', 'https://a..b/'],
    ['a host that is a dot', 'https://./'],
    ['a host that starts with a dot', 'https://.e.example/'],
    ['two trailing dots', 'https://e.example../'],
  ])('keeps no address the page does not link: %s', (_what, address) => {
    expect(keptUrl(address)).toBeUndefined();
    expect(shownUrl(address, MAX_READ_URL_BYTES)).toBeUndefined();
  });

  it('keeps an address with one trailing dot in its host, an address of numbers, a port and a path that holds a quote', () => {
    expect(keptUrl('https://e.example./a')).toBe('https://e.example./a');
    expect(keptUrl('https://127.0.0.1:8080/a')).toBe('https://127.0.0.1:8080/a');
    expect(keptUrl('https://[::1]/a')).toBe('https://[::1]/a');
    expect(keptUrl('https://e.example/a"b')).toBe('https://e.example/a%22b');
  });

  it('writes no byte of a kept address doubled as JSON, whatever it holds: a corpus of addresses, each kept clean or not kept', () => {
    const corpus = [
      'https://e.example/?q=a\\b',
      'https://e.example/a\\b\\c',
      'https://e.example/?q="a"&r=\'b\'',
      'https://e.example/#"\\',
      'https://e.example/a b',
      'https://e.example/\u0001\u001f\u007f',
      'https://e.example/\t\n\r',
      'https://e.example/\u2028\u2029',
      'https://e.example/€\u{1F600}',
      'https://é.example/',
      'https://"/',
      `https://${'"'.repeat(HOST_QUOTES)}/`,
      'https://user:pw@e.example/"',
      'https://e.example/?q=<script>"</script>',
      'data:text/plain,"""',
      'javascript:alert("x")',
    ];
    const kept = corpus.flatMap((address) => keptUrl(address) ?? []);
    expect(kept.length).toBeGreaterThan(corpus.length / JSON_QUOTES);
    kept.forEach((address) => {
      expect(jsonBytes(address), address).toBe(utf8Bytes(address) + JSON_QUOTES);
      expect(address).not.toContain('"');
      expect(address).not.toContain('\\');
    });
  });

  it('shows an address cut after it is made an address, never before: the first bytes of the kept form, as text, never a link', () => {
    const euros = `https://e.example/?${'\u20ac'.repeat(EUROS_AT_1024)}`;
    const shown = shownUrl(euros, MAX_READ_URL_BYTES);
    const whole = keptUrl(euros, Number.MAX_SAFE_INTEGER);
    expect(utf8Bytes(whole ?? '')).toBe(EUROS_KEPT_BYTES);
    expect(shown).toBe(cutBytes(whole ?? '', MAX_READ_URL_BYTES));
    expect(utf8Bytes(shown ?? '')).toBe(MAX_READ_URL_BYTES);
    expect(shown?.startsWith('https://e.example/?%E2%82%AC')).toBe(true);
    expect(jsonBytes(shown)).toBe(MAX_READ_URL_BYTES + JSON_QUOTES);
    expect(shownUrl('https://e.example/a', MAX_READ_URL_BYTES)).toBe('https://e.example/a');
    expect(shownUrl('not an address', MAX_READ_URL_BYTES)).toBeUndefined();
  });
});

describe('Chat image: fitParts', () => {
  const text = (bytes: number): Part => textPartOf('a'.repeat(bytes - PART_FRAME_BYTES));

  it('gives parts that fit back whole', () => {
    const parts = [textPartOf('one'), { kind: 'a kind nobody knows' }, textPartOf('two')];
    expect(fitParts(parts)).toEqual(parts);
  });

  it("keeps a cut part's call, and counts its bytes (R191)", () => {
    const call = 'c'.repeat(MAX_CALL_LENGTH);
    const parts: Part[] = [{ kind: 'text', text: 'a'.repeat(MAX_PARTS_BYTES), call }];
    const fitted = fitParts(parts);
    expect(fitted).toHaveLength(1);
    expect(fitted[0]?.call).toBe(call);
    expect(fitted[0]?.text?.endsWith(CUT_MARK)).toBe(true);
    expect(jsonBytes(fitted)).toBeLessThanOrEqual(MAX_PARTS_BYTES);
    // The call's bytes are counted: the same part with no call keeps more of its text.
    const plain = fitParts([{ kind: 'text', text: 'a'.repeat(MAX_PARTS_BYTES) }]);
    expect(utf8Bytes(plain[0]?.text ?? '') - utf8Bytes(fitted[0]?.text ?? '')).toBe(
      jsonBytes({ call }) - jsonBytes({}) + 1,
    );
  });

  it('gives no parts for no parts, and for room not even the brackets', () => {
    expect(fitParts([])).toEqual([]);
    expect(fitParts([textPartOf('x')], 1)).toEqual([]);
    expect(fitParts([textPartOf('x')], 0)).toEqual([]);
  });

  it('three parts of 20,000 bytes give the first whole and the second cut', () => {
    const parts = [text(PART_BYTES), text(PART_BYTES), text(PART_BYTES)];
    expect(parts.map((part) => jsonBytes(part))).toEqual([PART_BYTES, PART_BYTES, PART_BYTES]);
    const fitted = fitParts(parts);
    expect(fitted).toHaveLength(JSON_QUOTES);
    expect(fitted[0]).toEqual(parts[0]);
    const second = fitted[1];
    expect(second?.kind).toBe('text');
    expect(second?.text?.endsWith(CUT_MARK)).toBe(true);
    expect(jsonBytes(fitted)).toBe(MAX_PARTS_BYTES);
  });

  it('cuts a text of quotes by the bytes its JSON takes, which are two each', () => {
    const fitted = fitParts([textPartOf('"'.repeat(WIDE_BYTES))]);
    expect(jsonBytes(fitted)).toBeLessThanOrEqual(MAX_PARTS_BYTES);
    expect(jsonBytes(fitted)).toBeGreaterThan(MAX_PARTS_BYTES - JSON_QUOTES);
    const cut = fitted[0]?.text ?? '';
    expect(cut.endsWith(CUT_MARK)).toBe(true);
    expect(Array.from(cut.slice(0, -CUT_MARK.length)).every((char) => char === '"')).toBe(true);
  });

  it('cuts a text of control characters, which take six bytes each, within the limit', () => {
    const fitted = fitParts([textPartOf('\u0001'.repeat(MANY_CONTROLS))]);
    expect(jsonBytes(fitted)).toBeLessThanOrEqual(MAX_PARTS_BYTES);
    expect(jsonBytes(fitted)).toBeGreaterThan(MAX_PARTS_BYTES - CONTROL_JSON_BYTES);
  });

  it('never cuts in the middle of a character outside the basic plane', () => {
    const fitted = fitParts([textPartOf('\u{1F600}'.repeat(MANY_ASTRALS))]);
    const cut = fitted[0]?.text ?? '';
    expect(cut.isWellFormed()).toBe(true);
    expect(Array.from(cut.slice(0, -CUT_MARK.length)).every((char) => char === '\u{1F600}')).toBe(true);
    expect(jsonBytes(fitted)).toBeLessThanOrEqual(MAX_PARTS_BYTES);
    expect(jsonBytes(fitted)).toBeGreaterThan(MAX_PARTS_BYTES - ASTRAL_BYTES);
  });

  it('drops a part of a kind that cannot be cut, and puts a cut mark where it was', () => {
    const wide = { kind: 'a kind nobody knows', text: 'z'.repeat(WIDE_BYTES) };
    const fitted = fitParts([textPartOf('one'), wide, textPartOf('three')]);
    expect(fitted).toEqual([textPartOf('one'), textPartOf(CUT_MARK)]);
  });

  it('drops every part after the cut one', () => {
    const fitted = fitParts([text(PART_BYTES), text(PART_BYTES), textPartOf('last')]);
    expect(fitted).toHaveLength(JSON_QUOTES);
    expect(JSON.stringify(fitted)).not.toContain('last');
  });

  it('gives the first part cut when the first does not fit, and nothing when not even the mark does', () => {
    expect(fitParts([textPartOf('a'.repeat(SMALL_TEXT))], SMALL_ROOM)[0]?.text?.endsWith(CUT_MARK)).toBe(true);
    expect(
      fitParts([textPartOf('a'.repeat(SMALL_TEXT))], JSON_QUOTES + PART_FRAME_BYTES + CUT_MARK.length - ONE_OVER),
    ).toEqual([]);
  });

  it('ends in the cut mark when the kept parts leave no room for another part: the last of them is cut to make room', () => {
    const first = text(SMALL_TEXT);
    const second = text(SMALL_TEXT);
    // The first fits whole and leaves room for less than a part frame and a mark (about 30 bytes).
    const limit = JSON_QUOTES + jsonBytes(first) + COMMA_BYTES + CUT_ROOM_SHORT;
    const fitted = fitParts([first, second], limit);
    expect(jsonBytes(fitted)).toBeLessThanOrEqual(limit);
    expect(fitted.at(-1)?.text?.endsWith(CUT_MARK)).toBe(true);
    expect(fitted[0]).not.toEqual(first);
  });

  it.each([
    ['text of quotes', (bytes: number): Part => textPartOf('"'.repeat(bytes))],
    ['text of letters', (bytes: number): Part => textPartOf('a'.repeat(bytes))],
    ['a kind nobody knows', (bytes: number): Part => ({ kind: 'widget', text: 'z'.repeat(bytes) })],
  ])('a reply that is cut ends in the cut mark, at every limit from the mark up: %s', (_what, make) => {
    const parts = [make(SMALL_TEXT), make(SMALL_TEXT), make(SMALL_TEXT)];
    const limits = Array.from({ length: SWEEP_LIMITS }, (_, index) => LONE_MARK_BYTES + index);
    limits.forEach((limit) => {
      const fitted = fitParts(parts, limit);
      expect(jsonBytes(fitted), `limit ${String(limit)}`).toBeLessThanOrEqual(limit);
      const cut = jsonBytes(parts) > limit;
      expect(fitted.at(-1)?.text?.endsWith(CUT_MARK) === true, `limit ${String(limit)}`).toBe(cut);
    });
  });

  it('keeps at most 16 parts, the sixteenth a cut mark when more were given, and all 16 when 16 were given', () => {
    const tiny = (count: number): Part[] => Array.from({ length: count }, (_, index) => textPartOf(String(index)));
    expect(fitParts(tiny(MAX_PARTS))).toEqual(tiny(MAX_PARTS));
    const fitted = fitParts(tiny(MAX_PARTS + ONE_OVER));
    expect(fitted).toEqual([...tiny(MAX_PARTS - ONE_OVER), textPartOf(`${String(MAX_PARTS - ONE_OVER)}${CUT_MARK}`)]);
    expect(fitParts(tiny(WIDE_BYTES))).toHaveLength(MAX_PARTS);
    expect(problemOf(MESSAGE, { ...largestMessage(), parts: fitParts(tiny(WIDE_BYTES)) })).toBeUndefined();
  });

  it('counts a part of a kind nobody knows by its JSON, whatever fields it has: a widget (R140) is kept whole or dropped', () => {
    const widget = {
      kind: 'a2ui',
      surface: { components: [{ id: 'c1', type: 'text' }], note: '"'.repeat(SMALL_TEXT) },
    };
    const one = textPartOf('one');
    const size = jsonBytes([one, widget]);
    expect(fitParts([one, widget], size)).toEqual([one, widget]);
    expect(fitParts([one, widget], size - ONE_OVER)).toEqual([one, textPartOf(CUT_MARK)]);
    expect(problemOf(PART, { kind: widget.kind })).toBeUndefined();
  });

  it('fits whatever the limit: the result is never over it', () => {
    const parts = [
      text(MIXED_SIZES.text),
      textPartOf('"'.repeat(MIXED_SIZES.quotes)),
      { kind: 'x', text: 'y'.repeat(MIXED_SIZES.other) },
      textPartOf('\u{1F600}'.repeat(MIXED_SIZES.astral)),
    ];
    FIT_LIMITS.forEach((limit) => {
      expect(jsonBytes(fitParts(parts, limit)), `limit ${String(limit)}`).toBeLessThanOrEqual(
        Math.max(limit, JSON_QUOTES),
      );
    });
  });
});

describe('Chat image: the files the image is made of', () => {
  it('the Dockerfile base equals the other images', () => {
    const from = (path: string): string | undefined =>
      readFileSync(join(REPO, path), 'utf8')
        .split('\n')
        .find((line) => line.startsWith('FROM '));
    expect(from('images/chat/Dockerfile')).toBe(from('images/suite-app-counter/Dockerfile'));
  });

  it('image.json offers no tool and erases a person', () => {
    expect(JSON.parse(readFileSync(join(IMAGE, 'image.json'), 'utf8'))).toEqual({ tools: [], eraseUser: true });
  });

  it('api.ts loads under node --experimental-strip-types and loads no sqlite', () => {
    const probe = [
      "import('./images/chat/src/api.ts').then((loaded) => {",
      "  const sqlite = process.moduleLoadList.filter((name) => name.includes('sqlite'));",
      '  process.stdout.write(JSON.stringify({ api: typeof loaded.api, sqlite }));',
      '});',
    ].join('\n');
    const run = spawnSync(
      process.execPath,
      [
        '--experimental-strip-types',
        '--disable-warning=ExperimentalWarning',
        '--import',
        './tools/demos/register.mjs',
        '-e',
        probe,
      ],
      { cwd: REPO, encoding: 'utf8' },
    );
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ api: 'object', sqlite: [] });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// What the other builders take from this one: the rest of the limits, the shapes of a message's parts, the feed's publish
// and the fake context. Each is used here as a later step will use it, so that a change to one is seen by this file.

describe('Chat image: the limits of 1.3 and the shapes of what a message holds', () => {
  it('the figures are the plan: one place, so that eight builders take the same numbers', () => {
    expect({
      text: MAX_TEXT_BYTES,
      textJson: MAX_TEXT_JSON_BYTES,
      page: MAX_PAGE_BYTES,
      refit: REFIT_MESSAGE_BYTES,
      owner: OWNER_FILE_BYTES,
      shared: SHARED_FILE_BYTES,
      folder: FOLDER_BYTES,
      people: MAX_PEOPLE,
      leeway: LEEWAY_BYTES,
    }).toEqual({
      text: 32_768,
      textJson: 40_000,
      page: 49_152,
      refit: 60_000,
      owner: 7_340_032,
      shared: 524_288,
      folder: 7_340_032,
      people: 250,
      leeway: 131_072,
    });
  });

  it('a page, the largest message and the one a message is re-fitted to all fit one answer, in that order', () => {
    expect(MAX_MESSAGE_BYTES).toBeLessThan(REFIT_MESSAGE_BYTES);
    expect(REFIT_MESSAGE_BYTES).toBeLessThan(MAX_ANSWER_BYTES);
    expect(MAX_PAGE_BYTES).toBeLessThan(MAX_ANSWER_BYTES);
  });

  it("a person's text at the JSON limit is a message under the largest, whose other fields are all there is beside it", () => {
    // 32,768 bytes of text, of which as many are quotes as the JSON limit leaves room to double: 40,000 bytes of JSON.
    const doubled = MAX_TEXT_JSON_BYTES - MAX_TEXT_BYTES;
    const personText = `${'"'.repeat(doubled)}${'x'.repeat(MAX_TEXT_BYTES - doubled)}`;
    expect(utf8Bytes(personText)).toBe(MAX_TEXT_BYTES);
    expect(jsonBytes(personText) - JSON_QUOTES).toBe(MAX_TEXT_JSON_BYTES);
    const person: Message = {
      id: 'm1',
      seq: 1,
      role: 'user',
      parts: [textPartOf(personText)],
      state: DONE,
      at: TIME,
      sources: [],
      searches: [],
      reads: [],
    };
    expect(daemonBytes(person)).toBeLessThan(MAX_MESSAGE_BYTES);
    expect(problemOf(MESSAGE, person)).toBeUndefined();
  });

  it('a label, a part, a source, a search and a read each fit their own shape and are refused past it', () => {
    const address = keptUrl(addressOf(MAX_READ_URL_BYTES));
    const usage: Usage = { bytes: 0, limit: OWNER_FILE_BYTES };
    expect(problemOf(USAGE, usage)).toBeUndefined();
    // A limit is at least one byte: a person is never given a file of none (M4).
    expect(problemOf(USAGE, { bytes: 0, limit: ONE_OVER })).toBeUndefined();
    expect(problemOf(USAGE, { bytes: 0, limit: 0 })).toBeDefined();
    expect(problemOf(LABEL, 'c1')).toBeUndefined();
    expect(problemOf(LABEL, '')).toBeDefined();
    expect(problemOf(LABEL, 'x'.repeat(CHAT_ID_OVER))).toBeDefined();
    expect(problemOf(PART, { kind: 'text', text: 'words' })).toBeUndefined();
    expect(problemOf(PART, { kind: 'text', extra: ONE_OVER })).toBeDefined();
    expect(problemOf(PART, { text: 'no kind' })).toBeDefined();
    expect(problemOf(SOURCE, { n: 1, title: 'T', url: address, excerpt: '' })).toBeUndefined();
    expect(problemOf(SOURCE, { n: 0, title: 'T', url: address, excerpt: '' })).toBeDefined();
    expect(problemOf(SEARCH, { query: 'q', at: TIME, ok: false, results: 0, sites: 0 })).toBeUndefined();
    expect(problemOf(SEARCH, { query: 'q', at: TIME, ok: false, results: -ONE_OVER, sites: 0 })).toBeDefined();
    const urls = Array.from({ length: MAX_READ_URLS }, () => address);
    expect(problemOf(READ, { urls, at: TIME, ok: true, chars: 0, failed: 0 })).toBeUndefined();
    expect(problemOf(READ, { urls: [...urls, address], at: TIME, ok: true, chars: 0, failed: 0 })).toBeDefined();
  });

  it('a read and a source may carry where a page came from (R137): text of at most 200 bytes, never required', () => {
    const cameFrom = keptUrl(addressOf(MAX_CAME_FROM_BYTES), MAX_CAME_FROM_BYTES) ?? '';
    const address = keptUrl(addressOf(MAX_READ_URL_BYTES)) ?? '';
    const read = { urls: [address], at: TIME, ok: true, chars: 0, failed: 0 };
    const source = { n: 1, title: 'T', url: address, excerpt: '' };
    expect(utf8Bytes(cameFrom)).toBe(MAX_CAME_FROM_BYTES);
    expect(problemOf(READ, { ...read, cameFrom })).toBeUndefined();
    expect(problemOf(SOURCE, { ...source, cameFrom })).toBeUndefined();
    expect(problemOf(READ, { ...read, cameFrom: `${cameFrom}a` })).toBeDefined();
    expect(problemOf(SOURCE, { ...source, cameFrom: `${cameFrom}a` })).toBeDefined();
    expect(problemOf(READ, { ...read, cameFrom: '' })).toBeDefined();
    expect(problemOf(SOURCE, { ...source, cameFrom: ONE_OVER })).toBeDefined();
    expect(problemOf(READ, read)).toBeUndefined();
    expect(problemOf(SOURCE, source)).toBeUndefined();
  });
});

/** A writer for the feed's log line, and what was written to it. */
const linesWritten = (): { written: string[]; write: (line: string) => void } => {
  const written: string[] = [];
  return {
    written,
    write: (line) => {
      written.push(line);
    },
  };
};

describe('Chat image: the feed', () => {
  const lines = linesWritten;

  it('publishes an event for a person and says so', () => {
    const { written, write } = lines();
    expect(publish('alice', { t: 'deleted', id: 'c1' }, write)).toBe(true);
    expect(written).toEqual([]);
  });

  it('logs what it could not publish by its kind and its reason, never its content, and throws nothing', () => {
    const { written, write } = lines();
    const wide = { t: 'a kind nobody knows', secret: 'z'.repeat(API_EVENT_MAX_BYTES) } as unknown as ChatEvent;
    expect(publish('alice', wide, write)).toBe(false);
    expect(publish('', { t: 'deleted', id: 'c1' }, write)).toBe(false);
    expect(written).toHaveLength(JSON_QUOTES);
    const first = JSON.parse(written[0] ?? '') as Record<string, unknown>;
    expect(first).toMatchObject({ level: 'error', event: 'chat.publish_failed', t: 'a kind nobody knows' });
    expect(String(first['reason'])).toContain('16384');
    expect(written.join('')).not.toContain('zzzz');
  });
});

describe('Chat image: the fake context', () => {
  it('records what is posted, saved and erased, and answers the model as the test says', async () => {
    const fake = chatContext({ answers: [() => reply('first'), () => reply('second')] });
    const told: string[] = [];
    const first = await fake.context.streamChat(
      { messages: [] } as never,
      (text) => told.push(text),
      new AbortController().signal,
    );
    const second = await fake.context.streamChat(
      { messages: [] } as never,
      (text) => told.push(text),
      new AbortController().signal,
    );
    await fake.context.post({ kind: 'output', text: 'hello' });
    await fake.context.saveState();
    await fake.context.eraseThread('alice', 'c1');
    expect([first, second]).toEqual([reply('first'), reply('second')]);
    expect(told).toEqual(['first', 'second']);
    expect(fake.posts).toEqual([{ kind: 'output', text: 'hello' }]);
    expect(fake.saves).toEqual([1]);
    expect(fake.erased).toEqual([{ user: 'alice', thread: 'c1' }]);
    expect(fake.streams).toHaveLength(JSON_QUOTES);
    expect(fake.context.contextSize).toBe(DEFAULT_CONTEXT_SIZE);
  });

  it('refuses a member Chat does not use, naming it, and never answers a model call it was not told of', async () => {
    const fake = chatContext();
    await expect(fake.context.consult({} as never)).rejects.toThrow('not used: Chat never calls context.consult');
    await expect(fake.context.jobs.start({} as never)).rejects.toThrow('context.jobs');
    await expect(fake.context.model.chat({} as never)).rejects.toThrow('context.model.chat');
  });
});

describe('Chat image: the wire fixture the page and the image are both held to', () => {
  interface Wire {
    readonly session: unknown;
    readonly user: unknown;
    readonly assistant: unknown;
    readonly list: unknown;
    readonly page: unknown;
    readonly pageMore: unknown;
    readonly events: readonly unknown[];
    readonly unknownKind: { readonly parts: readonly Part[] };
    readonly textOf: readonly { readonly parts: readonly Part[]; readonly text: string }[];
    readonly busy: unknown;
    readonly failed: Message;
    readonly answering: Message;
    readonly stopped: Message;
    readonly redirected: Message;
    readonly listLast: unknown;
    readonly listEmpty: unknown;
    readonly pageEmpty: unknown;
  }
  const wire = JSON.parse(readFileSync(join(REPO, 'tests', 'fixtures', 'chat', 'wire.json'), 'utf8')) as Wire;

  it('every sample the server sends fits the shape the document gives it', () => {
    expect(problemOf(SESSION, wire.session)).toBeUndefined();
    expect(problemOf(MESSAGE, wire.user)).toBeUndefined();
    expect(problemOf(MESSAGE, wire.assistant)).toBeUndefined();
    expect(problemOf(LIST_SESSIONS_OUTPUT, wire.list)).toBeUndefined();
    expect(problemOf(LIST_MESSAGES_OUTPUT, wire.page)).toBeUndefined();
    expect(problemOf(LIST_MESSAGES_OUTPUT, wire.pageMore)).toBeUndefined();
    expect(wire.events.length).toBeGreaterThan(0);
    wire.events.forEach((event) => {
      expect(problemOf(CHAT_EVENT, event)).toBeUndefined();
    });
  });

  it('every other state the page draws fits too: a chat that is answering, a failed, an answering, a stopped and a redirected message, a list at its end, an empty list and an empty page', () => {
    expect(problemOf(SESSION, wire.busy)).toBeUndefined();
    [wire.failed, wire.answering, wire.stopped, wire.redirected].forEach((message) => {
      expect(problemOf(MESSAGE, message)).toBeUndefined();
    });
    expect(problemOf(LIST_SESSIONS_OUTPUT, wire.listLast)).toBeUndefined();
    expect(problemOf(LIST_SESSIONS_OUTPUT, wire.listEmpty)).toBeUndefined();
    expect(problemOf(LIST_MESSAGES_OUTPUT, wire.pageEmpty)).toBeUndefined();
  });

  it('the samples hold what each of them is for: the four states, interrupted, a failed read, a published source, a came-from', () => {
    expect([wire.answering, wire.failed, wire.stopped, wire.redirected].map((message) => message.state)).toEqual([
      'answering',
      'failed',
      'stopped',
      DONE,
    ]);
    expect(wire.failed.interrupted).toBe(true);
    expect(wire.failed.reads.map((read) => read.ok)).toEqual([false]);
    expect(wire.failed.sources.map((source) => typeof source.published)).toEqual(['string', 'undefined']);
    const cameFrom = [...wire.redirected.sources, ...wire.redirected.reads].map((each) => each.cameFrom);
    expect(cameFrom).toHaveLength(JSON_QUOTES);
    cameFrom.forEach((address) => {
      // Text, at most 200 bytes, http or https alone: what `shownUrl` gives of it is itself.
      expect(shownUrl(address ?? '', MAX_CAME_FROM_BYTES)).toBe(address);
      expect(keptUrl(address ?? '', MAX_CAME_FROM_BYTES)).toBe(address);
    });
    expect(wire.redirected.reads.map((read) => read.urls)).not.toEqual(
      wire.redirected.reads.map((read) => [read.cameFrom]),
    );
  });

  it('every event of the fixture is published and kept as it is', () => {
    const { written, write } = linesWritten();
    wire.events.forEach((event) => {
      expect(publish('alice', event as ChatEvent, write)).toBe(true);
    });
    expect(written).toEqual([]);
  });

  it('a message has parts and no text, in every sample and in the document (R119)', () => {
    const pages = [wire.page, wire.pageMore] as { messages: object[] }[];
    const messages = [
      wire.user,
      wire.assistant,
      wire.unknownKind,
      wire.failed,
      wire.answering,
      wire.stopped,
      wire.redirected,
      ...pages.flatMap((page) => page.messages),
    ] as object[];
    messages.forEach((message) => {
      expect(Object.keys(message)).toContain('parts');
      expect(Object.keys(message)).not.toContain('text');
    });
    expect(Object.keys((MESSAGE as { properties: object }).properties)).not.toContain('text');
  });

  it("a later server's part of a kind nobody here knows is left out of the shape's check, and out of the words", () => {
    // The fixture says so itself: the served part shape holds `kind` and `text` only, so a kind with more fields is no
    // sample of today's API; textOf reads the kinds it knows and no other.
    expect(wire.unknownKind.parts.map((part) => part.kind)).toEqual(['text', 'widget', 'text']);
    expect(textOf(wire.unknownKind.parts)).toBe('a\n\nb');
  });

  it('textOf gives the words the fixture says for each of its cases', () => {
    expect(wire.textOf.length).toBeGreaterThan(0);
    wire.textOf.forEach((each) => {
      expect(textOf(each.parts)).toBe(each.text);
    });
  });
});
