// The streams of an application's API between its page and its container (docs/plans/chat.md, step 8; design 5.6, 5.9,
// 5.10; R10, R29, R36, R37), over the real registry of calls with a clock and timers the test holds and no network: a
// stream is sent to the container as an `api_call` with the page's position `after` unchanged, and a line of its events
// and a `reset` reach the page as they are; a page has 2 streams open and an application 64, streams counted apart from
// calls, and a third is `busy`. The container is not trusted: a batch is read whole before any line is passed on, nested
// no deeper than its events may be, with each position 1 to 128 printable ASCII characters and each event at most 16,384
// bytes of JSON (`too_large` at 16,385), and it is taken only from the agent the id was given to while the stream is
// open; a bad line ends the stream for the page as `api_failed` (an id and no value of it) and the container is sent
// `api_cancel`, and the batch the SDK sends at most (64 events, 49,152 bytes of them) fits the bound a batch is read to. A
// slow page never holds up the container or another page: past 256 events or 1,048,576 bytes the page's socket has not
// taken (a reset counting as a line and by its position's bytes), that stream alone ends, the container is told, and the
// stream's place in the counts of its page and its application is held, for every way a stream ends but its page's own
// hang-up, until its page's connection has let go, and given back once (R39); a page that reads has it back at once. A
// stream has no time limit: with the fake clock at 301,000 ms it is open, and it holds no timer. Every way it can end — the container's end, the page's hang-up (which is also its
// key's end, to the registry), the agent leaving, another agent taking the application, a slow page, a bad batch, the
// daemon's stop, the container's own answer to the id — ends it once, and each leaves no id, timer or count, and none cancels a call in flight beside it. Two users
// of one application at once are sent each their own lines. What the streams log holds no event, position or user.
// The container's failure of a stream it answers instead of streaming is passed on as it is, but a code that is the
// daemon's alone (`unauthenticated`, `forbidden`, `unknown_app`, `not_running`, `no_api`, `agent_left`, `switch_off`,
// `input_off`; R43) reaches the page as `api_failed` and is logged once with the agent and the code, and a `retryAfterMs`
// above 60,000 as 60,000 (R44); the end of a batch holds no failure at all.

import { describe, expect, it } from 'vitest';

import { ApiCalls, isApiFailure, type ApiAnswer, type ApiFailure } from '../../src/daemon/apps/api-calls.js';
import {
  ApiStreams,
  type OpenedStream,
  EVENTS_POST_MAX_BYTES,
  SLOW_PAGE,
  STREAM_WAITING_BYTES,
  STREAM_WAITING_EVENTS,
  isPosition,
} from '../../src/daemon/apps/api-streams.js';
import { parseApiDocument, type ApiOperation } from '../../src/shared/api-document.js';
import { present } from '../../src/shared/assert-present.js';
import type { ApiCallEvent, ApiCancelEvent, ApiEventLine } from '../../src/shared/protocol.js';
import { counterDocument } from '../helpers/api-documents.js';
import { RecordingLogger } from '../helpers/fakes.js';

/** An arbitrary start for the clock, in milliseconds. */
const START = 1_800_000_000_000;

/** The limits of design 5.9 and rulings R36 and R37, written out here and not read from the code under test. */
const PAGE_STREAMS = 2;
const APP_STREAMS = 64;
const EVENT_MAX = 16_384;
const WAITING_EVENTS = 256;
const WAITING_BYTES = 1_048_576;
const POST_MAX = 65_536;
const SDK_BATCH_EVENTS = 64;
const SDK_BATCH_BYTES = 49_152;
const CALL_MS = 15_000;
const STREAM_OPEN_AT = 301_000;

const TOKEN = 'a'.repeat(64);
const OTHER_TOKEN = 'b'.repeat(64);

type Sent = ApiCallEvent | ApiCancelEvent;

interface Timer {
  readonly at: number;
  readonly run: () => void;
  cancelled: boolean;
  ran: boolean;
}

/** One page of a stream: what it was written, what it was told at its end, and the lines it has not taken yet. */
interface Page {
  readonly lines: ApiEventLine[];
  readonly ends: (ApiFailure | undefined)[];
  /** What the page's socket has been handed and has not taken: each is a call back that takes it. */
  readonly untaken: (() => void)[];
  /** Takes every line the socket has not taken yet, as a socket that drains does. */
  drain(): void;
  /** The page hangs up: its connection is gone, and the stream is ended for it, as the route does it. */
  readonly closer: () => void;
  /** The page's key ends: the stream is ended for it and the page is told, its connection still there. */
  readonly keyEnds: () => void;
  /** The page's connection has closed or taken what was left of its last frame: what its `end` settles with (R39). */
  closeConnection(): void;
}

function fixture(random?: (bytes: number) => Buffer): {
  readonly calls: ApiCalls;
  readonly streams: ApiStreams;
  readonly logger: RecordingLogger;
  readonly timers: readonly Timer[];
  readonly sent: Map<string, Sent[]>;
  readonly team: { up: boolean; handles: string[] };
  advanceTo(offset: number): void;
  waiting(): number;
} {
  let time = START;
  let counter = 0;
  const timers: Timer[] = [];
  const logger = new RecordingLogger();
  const team = { up: false, handles: [] as string[] };
  const calls = new ApiCalls({
    now: () => time,
    random:
      random ??
      ((bytes) => {
        counter += 1;
        return Buffer.alloc(bytes, counter);
      }),
    setTimer: (ms, run) => {
      const timer: Timer = { at: time + ms, run, cancelled: false, ran: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    teamRuns: () => team.up,
    memberHandles: (slug, member) =>
      slug === 'chat' ? team.handles.filter((handle) => handle.startsWith(`${member}-`)) : [],
    logger,
  });
  return {
    calls,
    streams: new ApiStreams({ calls, logger }),
    logger,
    timers,
    sent: new Map(),
    team,
    advanceTo: (offset) => {
      time = START + offset;
      timers
        .filter((each) => !each.ran && !each.cancelled && each.at <= time)
        .sort((a, b) => a.at - b.at)
        .forEach((timer) => {
          if (timer.ran || timer.cancelled) return;
          timer.ran = true;
          timer.run();
        });
    },
    waiting: () => timers.filter((each) => !each.ran && !each.cancelled).length,
  };
}

type Fixture = ReturnType<typeof fixture>;

const DOCUMENT = parseApiDocument(counterDocument());

function operation(id: string): ApiOperation {
  return present(
    DOCUMENT.operations.find((each) => each.id === id),
    `the operation ${id}`,
  );
}

/** An agent that joined as `chat-1` and described the counter API; `token` is the one that serves `chat`. */
function served(f: Fixture, token = TOKEN, handle = 'chat-1'): void {
  const events: Sent[] = [];
  f.sent.set(token, events);
  if (!f.team.handles.includes(handle)) f.team.handles.push(handle);
  f.team.up = true;
  expect(
    f.calls.attach(token, {
      slug: 'chat',
      channel: 'app-chat',
      handle,
      member: 'chat',
      major: 1,
      write: (event) => {
        events.push(event);
      },
    }),
  ).toBeUndefined();
  const ask = present(
    events.find((event): event is ApiCallEvent => event.type === 'api_call'),
    'the ask for the document',
  );
  expect(f.calls.answer(token, ask.id, { status: 200, body: counterDocument() })).toBe('taken');
}

function callsTo(f: Fixture, token = TOKEN): ApiCallEvent[] {
  return present(f.sent.get(token), 'the events sent').filter(
    (event): event is ApiCallEvent => event.type === 'api_call',
  );
}

function cancelsTo(f: Fixture, token = TOKEN): string[] {
  // An agent that never joined was sent nothing.
  return (f.sent.get(token) ?? [])
    .filter((event): event is ApiCancelEvent => event.type === 'api_cancel')
    .map((event) => event.id);
}

/** The id of the last stream's `api_call` sent to `token`, which is the stream's id. */
function lastCall(f: Fixture, token = TOKEN): ApiCallEvent {
  return present(callsTo(f, token).at(-1), 'the last api_call');
}

/** What opening a stream is, as a page does: the page it is, or the failure it was answered with. */
function open(
  f: Fixture,
  options: {
    readonly page?: string;
    readonly user?: string;
    readonly after?: string;
    readonly token?: string;
    /** The page's connection stays open after its last frame, until the test closes it: as a page that does not read. */
    readonly holdsConnection?: boolean;
  } = {},
): Page | ApiFailure {
  const held: { handle?: OpenedStream } = {};
  const lines: ApiEventLine[] = [];
  const ends: (ApiFailure | undefined)[] = [];
  const untaken: (() => void)[] = [];
  const opened = f.streams.open(
    {
      page: options.page ?? 'page-1',
      slug: 'chat',
      token: options.token ?? TOKEN,
      operation: operation('watchCounters'),
      user: options.user ?? 'olga',
      params: {},
      query: {},
      ...(options.after === undefined ? {} : { after: options.after }),
    },
    (line, taken) => {
      lines.push(line);
      untaken.push(taken);
    },
    (why) => {
      ends.push(why);
      // A page that reads lets go of its connection at once; one that does not, when the test says.
      if (options.holdsConnection !== true) held.handle?.drained();
    },
  );
  if (isApiFailure(opened)) return opened;
  held.handle = opened;
  return {
    lines,
    ends,
    untaken,
    drain: () => {
      untaken.splice(0).forEach((taken) => {
        taken();
      });
    },
    closer: () => {
      opened.drained();
      opened.close();
    },
    keyEnds: () => {
      opened.close();
      if (options.holdsConnection !== true) opened.drained();
    },
    closeConnection: opened.drained,
  };
}

/** {@link open}, for a test that expects it to open. */
function opened(f: Fixture, options: Parameters<typeof open>[1] = {}): Page {
  const page = open(f, options);
  if ('code' in page) throw new Error(`the stream was refused: ${page.code}`);
  return page;
}

/** The id the container was given for the stream opened last. */
const idOf = (f: Fixture, token = TOKEN): string => lastCall(f, token).id;

/** An event of `bytes` bytes of JSON: a string of that many bytes less its two quotes. */
const eventOf = (bytes: number): string => 'x'.repeat(bytes - 2);

/** A batch of `count` events at positions `p<n>`, each of `bytes` bytes of JSON. */
function batchOf(count: number, bytes = 10, from = 0): { events: ApiEventLine[] } {
  return { events: Array.from({ length: count }, (_, n) => ({ at: `p${String(from + n)}`, event: eventOf(bytes) })) };
}

/** A value of `levels` objects, one inside the other: JSON.parse reads 30,000 of them, JSON.stringify cannot. */
function nested(levels: number): unknown {
  let value: unknown = 'leaf';
  for (let i = 0; i < levels; i++) value = { a: value };
  return value;
}

/** A turn of the event loop: what a settled promise was waiting on has run. */
const flush = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

/** A call of `createCounter` by `page`, in flight until the test answers it. */
function call(f: Fixture, page: string): Promise<ApiAnswer | ApiFailure> {
  return f.calls.request(
    {
      page,
      slug: 'chat',
      token: TOKEN,
      operation: operation('createCounter'),
      user: 'olga',
      params: {},
      query: {},
      body: { name: 'beans' },
    },
    new AbortController().signal,
  );
}

/** Nothing of any stream, place, call, timer or count is left. */
function expectNothingLeft(f: Fixture): void {
  expect(f.calls.openStreams()).toBe(0);
  expect(f.calls.drainingStreams()).toBe(0);
  expect(f.streams.count()).toBe(0);
  expect(f.calls.counts().calls).toBe(0);
  expect(f.waiting()).toBe(0);
}

describe('opening a stream', () => {
  it('sends the container an api_call with the page position as it was given, and the user the daemon named', () => {
    const f = fixture();
    served(f);
    opened(f, { after: 'feed-1.17', user: 'olga' });
    expect(lastCall(f)).toEqual({
      type: 'api_call',
      id: idOf(f),
      operation: 'watchCounters',
      user: 'olga',
      params: {},
      query: {},
      after: 'feed-1.17',
      deadlineMs: CALL_MS,
    });
  });

  it('sends no `after` when the page gave no position, and keeps one that holds spaces, to its 128 characters, as it is', () => {
    const f = fixture();
    served(f);
    opened(f);
    expect(Object.hasOwn(lastCall(f), 'after')).toBe(false);
    const long = `a b ${'~'.repeat(124)}`;
    expect(long).toHaveLength(128);
    opened(f, { page: 'page-2', after: long });
    expect(lastCall(f).after).toBe(long);
  });

  it('passes each event and each reset to the page as the container sent it, at its position', () => {
    const f = fixture();
    served(f);
    const page = opened(f);
    const id = idOf(f);
    const event = { id: 'c1', count: 3, nested: { list: [1, 2, { deep: null }] } };
    expect(
      f.streams.events(TOKEN, id, {
        events: [
          { at: 'f.1', event },
          { at: 'f.2', reset: true },
        ],
      }),
    ).toBe('taken');
    expect(f.streams.events(TOKEN, id, { events: [{ at: 'g.1', event: 0 }] })).toBe('taken');
    expect(page.lines).toEqual([
      { at: 'f.1', event },
      { at: 'f.2', reset: true },
      { at: 'g.1', event: 0 },
    ]);
    expect(page.ends).toEqual([]);
  });

  it('is refused as an ordinary failure, before any stream, when the registry would refuse a call: no team, no document, a stop', () => {
    const f = fixture();
    expect(open(f)).toMatchObject({ code: 'not_running', retryable: false });
    f.team.up = true;
    expect(open(f)).toMatchObject({ code: 'not_running', retryable: true });
    served(f);
    expect(isApiFailure(open(f))).toBe(false);
    f.calls.stop();
    expect(open(f, { page: 'page-9' })).toMatchObject({ code: 'not_running', message: 'the daemon is stopping' });
  });

  it('counts streams apart from calls: two to a page and 64 to an application, a third and a 65th are busy, and calls are no part of it', () => {
    const f = fixture();
    served(f);
    const held = [opened(f), opened(f)];
    // A page's third: busy, to try again, with no delay that says when (no time ends a stream).
    const third = open(f);
    expect(third).toEqual({ code: 'busy', message: 'this page has 2 streams open already', retryable: true });
    expect(Object.hasOwn(third, 'retryAfterMs')).toBe(false);
    // Another page is not held up by it, and the calls a page makes are not counted with its streams.
    expect(isApiFailure(open(f, { page: 'page-2' }))).toBe(false);
    expect(f.calls.counts().calls).toBe(0);
    // One closed makes room.
    present(held[0], 'the first stream').closer();
    expect(isApiFailure(open(f))).toBe(false);
    // The application's: 64 in all.
    const g = fixture();
    served(g);
    Array.from({ length: APP_STREAMS / PAGE_STREAMS }).forEach((_, n) => {
      opened(g, { page: `page-${String(n)}` });
      opened(g, { page: `page-${String(n)}` });
    });
    expect(g.calls.openStreams()).toBe(APP_STREAMS);
    expect(open(g, { page: 'page-new' })).toEqual({
      code: 'busy',
      message: 'this application has 64 streams open already',
      retryable: true,
    });
  });

  it('counts no stream with the calls: eight calls at once beside two streams are all held', async () => {
    const f = fixture();
    served(f);
    opened(f);
    opened(f);
    const answers = Array.from({ length: 8 }, () =>
      f.calls.request(
        {
          page: 'page-1',
          slug: 'chat',
          token: TOKEN,
          operation: operation('createCounter'),
          user: 'olga',
          params: {},
          query: {},
          body: { name: 'beans' },
        },
        new AbortController().signal,
      ),
    );
    expect(f.calls.counts().calls).toBe(8);
    expect(f.calls.openStreams()).toBe(2);
    callsTo(f)
      .filter((each) => each.operation === 'createCounter')
      .forEach((each) => {
        f.calls.answer(TOKEN, each.id, { status: 200, body: { id: 'c1', name: 'beans', count: 0 } });
      });
    expect((await Promise.all(answers)).every((answer) => 'status' in answer)).toBe(true);
  });

  it('draws a stream id no other id of any agent holds: a source that repeats one is a defect', () => {
    const f = fixture(() => Buffer.alloc(16, 7));
    f.team.up = true;
    f.calls.attach(TOKEN, {
      slug: 'chat',
      channel: 'app-chat',
      handle: 'chat-1',
      member: 'chat',
      major: 1,
      write: () => undefined,
    });
    expect(() => {
      f.calls.attach(OTHER_TOKEN, {
        slug: 'other',
        channel: 'app-other',
        handle: 'other-1',
        member: 'other',
        major: 1,
        write: () => undefined,
      });
    }).toThrow('the random source repeated a call id');
  });
});

describe('a position', () => {
  it('is 1 to 128 printable ASCII characters', () => {
    expect(isPosition('f.1')).toBe(true);
    expect(isPosition('a b~')).toBe(true);
    expect(isPosition('x'.repeat(128))).toBe(true);
    expect(isPosition('x'.repeat(129))).toBe(false);
    expect(isPosition('')).toBe(false);
    expect(isPosition('café')).toBe(false);
    expect(isPosition('a\nb')).toBe(false);
    expect(isPosition('a\tb')).toBe(false);
    expect(isPosition('a\u007fb')).toBe(false);
  });
});

describe('a batch from the container, read as hostile input', () => {
  it('takes an event of 16,384 bytes and ends the stream `too_large` at 16,385, passing nothing of its batch and cancelling the container', () => {
    const f = fixture();
    served(f);
    const page = opened(f);
    const id = idOf(f);
    expect(f.streams.events(TOKEN, id, { events: [{ at: 'a.1', event: eventOf(EVENT_MAX) }] })).toBe('taken');
    expect(page.lines).toHaveLength(1);
    // A good line first, in the same batch as the over-long one: nothing of the batch is passed on.
    const outcome = f.streams.events(TOKEN, id, {
      events: [
        { at: 'a.2', event: 'good' },
        { at: 'a.3', event: eventOf(EVENT_MAX + 1) },
      ],
    });
    expect(outcome).toBe('refused');
    expect(page.lines).toHaveLength(1);
    expect(page.ends).toHaveLength(1);
    expect(page.ends[0]).toMatchObject({ code: 'too_large', retryable: false });
    expect(cancelsTo(f)).toEqual([id]);
    expectNothingLeft(f);
  });

  it('counts an event by the bytes of its JSON, not its characters', () => {
    const f = fixture();
    served(f);
    const page = opened(f);
    // 5,462 three-byte characters are 16,386 bytes, though the string is 5,462 long.
    const wide = '€'.repeat(5_462);
    expect(Buffer.byteLength(JSON.stringify(wide))).toBeGreaterThan(EVENT_MAX);
    expect(f.streams.events(TOKEN, idOf(f), { events: [{ at: 'a', event: wide }] })).toBe('refused');
    expect(page.ends[0]).toMatchObject({ code: 'too_large' });
  });

  it('fits the batch the SDK sends at most: 64 events, or 49,152 bytes of them, inside what a batch is read to', () => {
    expect(EVENTS_POST_MAX_BYTES).toBe(POST_MAX);
    expect(STREAM_WAITING_EVENTS).toBe(WAITING_EVENTS);
    expect(STREAM_WAITING_BYTES).toBe(WAITING_BYTES);
    const many = batchOf(SDK_BATCH_EVENTS, 700);
    const large = batchOf(3, 16_000);
    for (const batch of [many, large]) {
      const lines = batch.events.reduce((sum, line) => sum + Buffer.byteLength(JSON.stringify(line)), 0);
      expect(lines).toBeLessThanOrEqual(SDK_BATCH_BYTES + 3 * 20);
      expect(Buffer.byteLength(JSON.stringify(batch))).toBeLessThan(POST_MAX);
    }
    const f = fixture();
    served(f);
    const page = opened(f);
    const id = idOf(f);
    expect(f.streams.events(TOKEN, id, many)).toBe('taken');
    expect(f.streams.events(TOKEN, id, large)).toBe('taken');
    expect(page.lines).toHaveLength(SDK_BATCH_EVENTS + 3);
  });

  it.each([
    ['a position that is empty', { events: [{ at: '', event: 1 }] }],
    ['a position of 129 characters', { events: [{ at: 'p'.repeat(129), event: 1 }] }],
    ['a position that is not ASCII', { events: [{ at: 'café', event: 1 }] }],
    ['a position with a control character', { events: [{ at: 'a\nb', event: 1 }] }],
    ['a position that is no string', { events: [{ at: 7, event: 1 }] }],
    ['a line with neither an event nor a reset', { events: [{ at: 'a' }] }],
    ['a line with both', { events: [{ at: 'a', event: 1, reset: true }] }],
    ['a reset that is not true', { events: [{ at: 'a', reset: false }] }],
    ['a line with a field of its own', { events: [{ at: 'a', event: 1, extra: 1 }] }],
    ['a line that is no object', { events: ['a line'] }],
    ['a line that is null', { events: [null] }],
    ['an `end` with events', { events: [{ at: 'a', event: 1 }], end: true }],
    ['an `end` that is not true', { events: [], end: false }],
    ['a batch with no events that does not end the stream', { events: [] }],
    ['a batch with no `events`', { end: true }],
    ['`events` that is no list', { events: { at: 'a', event: 1 } }],
    ['a field of its own', { events: [{ at: 'a', event: 1 }], more: 1 }],
    ['a list', [{ at: 'a', event: 1 }]],
    ['null', null],
    ['a string', 'a batch'],
    ['an event nested 40 deep', { events: [{ at: 'a', event: nested(40) }] }],
    ['a value nested 30,000 deep', nested(30_000)],
  ])('ends the stream `api_failed`, passing nothing, for %s', (_name, batch) => {
    const f = fixture();
    served(f);
    const page = opened(f);
    const id = idOf(f);
    expect(f.streams.events(TOKEN, id, batch)).toBe('refused');
    expect(page.lines).toEqual([]);
    expect(page.ends).toHaveLength(1);
    const failure = present(page.ends[0], 'the failure');
    expect(failure).toMatchObject({ code: 'api_failed', retryable: false });
    expect(failure.message).toMatch(/^the stream failed unexpectedly; its id is [0-9a-f]+$/);
    expect(cancelsTo(f)).toEqual([id]);
    expectNothingLeft(f);
    // The id the page was given is the one the failure is logged under, and the log holds no value of the batch.
    const logged = f.logger.entries.find((entry) => entry.event === 'api.stream_refused');
    expect(logged?.fields['failure']).toBe(/its id is ([0-9a-f]+)/.exec(failure.message)?.[1]);
  });

  it('takes an event nested as deep as an API value may be, and refuses one a level past it with the whole envelope counted', () => {
    const f = fixture();
    served(f);
    const page = opened(f);
    const id = idOf(f);
    // 32 levels of a value are the most (design 5.9); the batch's own three levels (the object, the list and the line) are not its event's.
    expect(f.streams.events(TOKEN, id, { events: [{ at: 'a', event: nested(31) }] })).toBe('taken');
    expect(page.lines).toHaveLength(1);
    expect(f.streams.events(TOKEN, id, { events: [{ at: 'b', event: nested(33) }] })).toBe('refused');
    expect(page.ends[0]).toMatchObject({ code: 'api_failed' });
  });

  it('takes a batch only from the agent the id was given to, and changes nothing for any other', () => {
    const f = fixture();
    served(f);
    served(f, OTHER_TOKEN, 'chat-1');
    // The second agent replaced the first as the one that serves `chat`: its own stream.
    const second = opened(f, { token: OTHER_TOKEN });
    const id = idOf(f, OTHER_TOKEN);
    expect(f.streams.events(TOKEN, id, batchOf(1))).toBe('unknown');
    expect(f.streams.events(OTHER_TOKEN, 'no-such-id', batchOf(1))).toBe('unknown');
    expect(f.streams.holds(TOKEN, id)).toBe(false);
    expect(f.streams.holds(OTHER_TOKEN, id)).toBe(true);
    expect(second.lines).toEqual([]);
    expect(second.ends).toEqual([]);
    expect(f.calls.openStreams()).toBe(1);
    expect(f.streams.events(OTHER_TOKEN, id, batchOf(1))).toBe('taken');
    expect(second.lines).toHaveLength(1);
  });

  it('takes nothing for a stream that is over, whichever way it ended', () => {
    const f = fixture();
    served(f);
    const page = opened(f);
    const id = idOf(f);
    expect(f.streams.events(TOKEN, id, { events: [], end: true })).toBe('taken');
    expect(page.ends).toEqual([undefined]);
    expect(f.streams.events(TOKEN, id, batchOf(1))).toBe('unknown');
    expect(f.streams.refuse(TOKEN, id, { reason: 'late' })).toBe('unknown');
    expect(f.streams.holds(TOKEN, id)).toBe(false);
    expect(page.lines).toEqual([]);
    expect(page.ends).toHaveLength(1);
  });

  it('ends the stream for a post of the container that was too long or no JSON, as a bad line does', () => {
    const f = fixture();
    served(f);
    const page = opened(f);
    const id = idOf(f);
    expect(f.streams.refuse(TOKEN, id, { tooLarge: true })).toBe('refused');
    expect(page.ends[0]).toMatchObject({ code: 'too_large' });
    expect(cancelsTo(f)).toEqual([id]);
    const g = fixture();
    served(g);
    const other = opened(g);
    expect(g.streams.refuse(TOKEN, idOf(g), { reason: 'the batch is not JSON' })).toBe('refused');
    expect(other.ends[0]).toMatchObject({ code: 'api_failed' });
    expect(cancelsTo(g)).toEqual([idOf(g)]);
    expectNothingLeft(f);
    expectNothingLeft(g);
  });

  it('ends the stream with the container’s own failure when it answers the id instead of streaming: the stream never began', () => {
    const f = fixture();
    served(f);
    const page = opened(f);
    const failure = { code: 'not_found', message: 'no such chat', retryable: false };
    expect(f.calls.answer(TOKEN, idOf(f), { status: 404, body: failure })).toBe('taken');
    expect(page.ends).toEqual([failure]);
    // Nothing is sent to the container: it is the one that answered.
    expect(cancelsTo(f)).toEqual([]);
    expectNothingLeft(f);
    // An answer that is no failure in design 5.11's form is `api_failed`, with an id.
    const answers: ApiAnswer[] = [
      { status: 200, body: { id: 'c1' } },
      { status: 500, body: 'oops' },
      { status: 404, body: { code: 'NOT FOUND', message: 'm', retryable: false } },
      { status: 404, body: { code: 'x', message: 'm', retryable: false, more: 1 } },
      { status: 404, body: { code: 'x', message: 'm', retryable: 'no' } },
      { status: 404, body: { code: 'x', message: 'm', retryable: true, retryAfterMs: -1 } },
      { status: 204 },
    ];
    answers.forEach((answer) => {
      const second = opened(f);
      expect(f.calls.answer(TOKEN, idOf(f), answer)).toBe('taken');
      expect(second.ends).toHaveLength(1);
      expect(second.ends[0]).toMatchObject({ code: 'api_failed' });
    });
    expectNothingLeft(f);
  });

  /** The eight codes of design 5.11 that only the daemon may give (R43). */
  const DAEMON_ONLY = [
    'unauthenticated',
    'forbidden',
    'unknown_app',
    'not_running',
    'no_api',
    'agent_left',
    'switch_off',
    'input_off',
  ];

  it.each(DAEMON_ONLY)(
    'tells the page `api_failed` in place of %s from the container, logs it once with the agent and the code, and ends nothing else',
    (code) => {
      const f = fixture();
      served(f);
      const page = opened(f);
      const body = { code, message: 'the container says so', retryable: true, retryAfterMs: 5_000 };
      expect(f.calls.answer(TOKEN, idOf(f), { status: 401, body })).toBe('taken');
      expect(page.ends).toHaveLength(1);
      const told = present(page.ends[0], 'the failure');
      expect(told).toMatchObject({ code: 'api_failed', retryable: false });
      expect(told.message).toMatch(/^the stream failed unexpectedly; its id is [0-9a-f]+$/);
      expect(Object.hasOwn(told, 'retryAfterMs')).toBe(false);
      expect(JSON.stringify(told)).not.toContain('the container says so');
      const logged = f.logger.entries.filter((entry) => entry.event === 'api.stream_refused');
      expect(logged).toHaveLength(1);
      expect(logged[0]?.fields).toMatchObject({ application: 'chat', handle: 'chat-1', code });
      expect(logged[0]?.fields['failure']).toBe(/its id is ([0-9a-f]+)/.exec(told.message)?.[1]);
      expectNothingLeft(f);
    },
  );

  it.each([
    'not_found',
    'unknown_operation',
    'bad_request',
    'too_large',
    'busy',
    'timeout',
    'api_failed',
    'quota_spent',
  ])(
    'passes the container’s own failure %s on as it is, an application’s own code or a harness code that is not the daemon’s alone',
    (code) => {
      const f = fixture();
      served(f);
      const page = opened(f);
      const body = { code, message: 'its own words', retryable: true, retryAfterMs: 5_000 };
      expect(f.calls.answer(TOKEN, idOf(f), { status: 429, body })).toBe('taken');
      expect(page.ends).toEqual([body]);
      expect(f.logger.entries.filter((entry) => entry.event === 'api.stream_refused')).toEqual([]);
      expectNothingLeft(f);
    },
  );

  it.each([
    ['1e300', 1e300, 60_000],
    ['2^31', 2 ** 31, 60_000],
    ['60,001', 60_001, 60_000],
    ['60,000', 60_000, 60_000],
    ['59,999', 59_999, 59_999],
    ['5,000', 5_000, 5_000],
    ['0', 0, 0],
  ])(
    'hands a container’s retryAfterMs of %s on as the wait it is, never more than a minute',
    (_name, given, handed) => {
      const f = fixture();
      served(f);
      const page = opened(f);
      const body = { code: 'busy', message: 'later', retryable: true, retryAfterMs: given };
      expect(f.calls.answer(TOKEN, idOf(f), { status: 429, body })).toBe('taken');
      expect(page.ends).toEqual([{ code: 'busy', message: 'later', retryable: true, retryAfterMs: handed }]);
    },
  );

  it('holds no failure in the end of a batch: an `end` that is anything but true ends the stream api_failed, whatever it names', () => {
    const f = fixture();
    served(f);
    const page = opened(f);
    const id = idOf(f);
    const end = { code: 'unauthenticated', message: 'the key ended', retryable: false };
    expect(f.streams.events(TOKEN, id, { events: [], end })).toBe('refused');
    expect(page.ends).toHaveLength(1);
    expect(page.ends[0]).toMatchObject({ code: 'api_failed' });
    expectNothingLeft(f);
  });
});

describe('a slow page', () => {
  it('ends the stream past 256 events its socket has not taken, passing none of the rest, and tells the container', async () => {
    const f = fixture();
    served(f);
    const page = opened(f);
    const id = idOf(f);
    expect(f.streams.events(TOKEN, id, batchOf(WAITING_EVENTS))).toBe('taken');
    expect(page.lines).toHaveLength(WAITING_EVENTS);
    expect(page.ends).toEqual([]);
    // The 257th, and the lines after it, are not passed on; the container's post is answered all the same.
    expect(f.streams.events(TOKEN, id, batchOf(3, 10, WAITING_EVENTS))).toBe('taken');
    expect(page.lines).toHaveLength(WAITING_EVENTS);
    expect(page.ends).toEqual([SLOW_PAGE]);
    expect(page.ends[0]).toMatchObject({ code: 'busy', retryable: true });
    expect(cancelsTo(f)).toEqual([id]);
    await flush();
    expectNothingLeft(f);
    expect(f.logger.entries.filter((entry) => entry.event === 'api.stream_slow')).toHaveLength(1);
  });

  it('takes one more line for each one the socket takes: a page that keeps up is never slow', () => {
    const f = fixture();
    served(f);
    const page = opened(f);
    const id = idOf(f);
    expect(f.streams.events(TOKEN, id, batchOf(WAITING_EVENTS))).toBe('taken');
    // The socket takes one: one more fits.
    present(page.untaken.shift(), 'a line the socket has not taken')();
    expect(f.streams.events(TOKEN, id, batchOf(1, 10, 1_000))).toBe('taken');
    expect(page.ends).toEqual([]);
    // A page that takes every line as it is written is never behind, however many come.
    const g = fixture();
    served(g);
    const quick = opened(g);
    for (let n = 0; n < 2_000; n++) {
      expect(g.streams.events(TOKEN, idOf(g), batchOf(1, 10, n))).toBe('taken');
      quick.drain();
    }
    expect(quick.lines).toHaveLength(2_000);
    expect(quick.ends).toEqual([]);
  });

  it('ends the stream when what the socket has not taken holds more than 1,048,576 bytes, whatever the number of events', async () => {
    const f = fixture();
    served(f);
    const page = opened(f);
    const id = idOf(f);
    // 65 events of 16,000 bytes are 1,040,000: they wait; the 66th would make it 1,056,000.
    for (let n = 0; n < 65; n++) expect(f.streams.events(TOKEN, id, batchOf(1, 16_000, n))).toBe('taken');
    expect(page.ends).toEqual([]);
    expect(
      page.lines.reduce((sum, line) => sum + Buffer.byteLength(JSON.stringify('event' in line ? line.event : 0)), 0),
    ).toBeLessThanOrEqual(WAITING_BYTES);
    expect(f.streams.events(TOKEN, id, batchOf(1, 16_000, 65))).toBe('taken');
    expect(page.lines).toHaveLength(65);
    expect(page.ends).toEqual([SLOW_PAGE]);
    expect(cancelsTo(f)).toEqual([id]);
    await flush();
    expectNothingLeft(f);
  });

  it('holds up neither the container nor another page: its own stream ends, and the other is passed every line', () => {
    const f = fixture();
    served(f);
    const slow = opened(f, { page: 'slow', user: 'olga' });
    const slowId = idOf(f);
    const quick = opened(f, { page: 'quick', user: 'mona' });
    const quickId = idOf(f);
    expect(f.streams.events(TOKEN, slowId, batchOf(WAITING_EVENTS + 1))).toBe('taken');
    expect(slow.ends).toEqual([SLOW_PAGE]);
    for (let n = 0; n < 600; n++) {
      expect(f.streams.events(TOKEN, quickId, batchOf(1, 10, n))).toBe('taken');
      quick.drain();
    }
    expect(quick.lines).toHaveLength(600);
    expect(quick.ends).toEqual([]);
    expect(f.calls.openStreams()).toBe(1);
    expect(cancelsTo(f)).toEqual([slowId]);
  });
});

/** A batch of `count` resets at positions `r<n>`. */
function resetsOf(count: number, from = 0, width = 3): { events: ApiEventLine[] } {
  return {
    events: Array.from({ length: count }, (_, n) => ({ at: `r${String(from + n)}`.padEnd(width, '.'), reset: true })),
  };
}

describe('a reset is a line like any other to what waits for a slow page', () => {
  it('counts toward the 256 events: 256 of them wait, the 257th ends the stream, and so do 100 events and 157 resets', async () => {
    const f = fixture();
    served(f);
    const page = opened(f);
    const id = idOf(f);
    expect(f.streams.events(TOKEN, id, resetsOf(WAITING_EVENTS))).toBe('taken');
    expect(page.lines).toHaveLength(WAITING_EVENTS);
    expect(page.ends).toEqual([]);
    expect(f.streams.events(TOKEN, id, resetsOf(1, WAITING_EVENTS))).toBe('taken');
    expect(page.lines).toHaveLength(WAITING_EVENTS);
    expect(page.ends).toEqual([SLOW_PAGE]);
    await flush();
    expectNothingLeft(f);
    // Mixed, 256 in all wait and the 257th, a reset, ends it.
    const g = fixture();
    served(g);
    const mixed = opened(g);
    const gid = idOf(g);
    expect(g.streams.events(TOKEN, gid, batchOf(100))).toBe('taken');
    expect(g.streams.events(TOKEN, gid, resetsOf(156, 100))).toBe('taken');
    expect(mixed.lines).toHaveLength(WAITING_EVENTS);
    expect(mixed.ends).toEqual([]);
    expect(g.streams.events(TOKEN, gid, resetsOf(1, 300))).toBe('taken');
    expect(mixed.ends).toEqual([SLOW_PAGE]);
  });

  it('counts toward the bytes: a reset weighs its position, so resets make a page slow where the events alone would not', async () => {
    const f = fixture();
    served(f);
    const page = opened(f);
    const id = idOf(f);
    // 127 events of 8,200 bytes wait: about 1,041,000 of the 1,048,576; resets at 128 characters weigh the rest.
    expect(f.streams.events(TOKEN, id, batchOf(127, 8_200))).toBe('taken');
    expect(page.ends).toEqual([]);
    for (let n = 0; n < 100 && page.ends.length === 0; n++)
      expect(f.streams.events(TOKEN, id, resetsOf(1, n, 128))).toBe('taken');
    expect(page.ends).toEqual([SLOW_PAGE]);
    // It ended on the bytes, well short of the 256 lines.
    expect(page.lines.length).toBeGreaterThan(127);
    expect(page.lines.length).toBeLessThan(WAITING_EVENTS - 50);
    await flush();
    expectNothingLeft(f);
  });
});

describe('the place of a page that fell behind (R39)', () => {
  /** A page whose stream the daemon ended for falling behind, its connection still open. */
  function fellBehind(f: Fixture, options: Parameters<typeof open>[1] = {}): Page {
    const page = opened(f, { ...options, holdsConnection: true });
    expect(f.streams.events(TOKEN, idOf(f), batchOf(WAITING_EVENTS + 1))).toBe('taken');
    expect(page.ends).toEqual([SLOW_PAGE]);
    return page;
  }

  it('is kept in the 2 of its page until its connection has closed or drained, and given back once', async () => {
    const f = fixture();
    served(f);
    const first = fellBehind(f);
    const second = fellBehind(f);
    await flush();
    // The streams are over, and their ids: the registry holds no stream, only the two places.
    expect(f.calls.openStreams()).toBe(0);
    expect(f.calls.drainingStreams()).toBe(2);
    expect(f.streams.count()).toBe(0);
    expect(open(f)).toEqual({ code: 'busy', message: 'this page has 2 streams open already', retryable: true });
    // Another page is not held up by it.
    expect(isApiFailure(open(f, { page: 'beside' }))).toBe(false);
    // One connection closes: one place is free, and only one.
    first.closeConnection();
    await flush();
    expect(f.calls.drainingStreams()).toBe(1);
    expect(isApiFailure(open(f))).toBe(false);
    expect(open(f)).toMatchObject({ code: 'busy' });
    // The same connection settling again, or closing and draining both, gives nothing back twice.
    first.closeConnection();
    await flush();
    expect(f.calls.drainingStreams()).toBe(1);
    second.closeConnection();
    await flush();
    expect(f.calls.drainingStreams()).toBe(0);
    // Back to exactly its 2 (one is open beside): one more fits, a third does not.
    expect(isApiFailure(open(f))).toBe(false);
    expect(open(f)).toMatchObject({ code: 'busy' });
  });

  it('is kept in the 64 of its application too, and each is given back as its own connection goes', async () => {
    const f = fixture();
    served(f);
    const held = Array.from({ length: APP_STREAMS / PAGE_STREAMS }, (_, n) => [
      fellBehind(f, { page: `page-${String(n)}` }),
      fellBehind(f, { page: `page-${String(n)}` }),
    ]).flat();
    await flush();
    expect(f.calls.drainingStreams()).toBe(APP_STREAMS);
    expect(open(f, { page: 'page-new' })).toEqual({
      code: 'busy',
      message: 'this application has 64 streams open already',
      retryable: true,
    });
    present(held[0], 'a page that fell behind').closeConnection();
    await flush();
    expect(isApiFailure(open(f, { page: 'page-new' }))).toBe(false);
    expect(open(f, { page: 'page-newer' })).toMatchObject({ code: 'busy' });
    held.forEach((page) => {
      page.closeConnection();
    });
    await flush();
    expect(f.calls.drainingStreams()).toBe(0);
  });
});

describe('no time limit', () => {
  it('is open with the clock at 301,000 ms, holds no timer, and passes lines then, where a call of 15,000 ms is long gone', async () => {
    const f = fixture();
    served(f);
    const page = opened(f);
    const id = idOf(f);
    // An ordinary call beside it is timed out at 15,000 ms; the stream is not, and has no timer of its own.
    const pending = f.calls.request(
      {
        page: 'page-2',
        slug: 'chat',
        token: TOKEN,
        operation: operation('createCounter'),
        user: 'olga',
        params: {},
        query: {},
        body: { name: 'beans' },
      },
      new AbortController().signal,
    );
    expect(f.waiting()).toBe(1);
    f.advanceTo(CALL_MS + 1);
    expect(await pending).toMatchObject({ code: 'timeout' });
    expect(f.waiting()).toBe(0);
    f.advanceTo(STREAM_OPEN_AT);
    expect(f.calls.openStreams()).toBe(1);
    expect(f.streams.count()).toBe(1);
    expect(page.ends).toEqual([]);
    expect(f.waiting()).toBe(0);
    expect(f.streams.events(TOKEN, id, batchOf(1))).toBe('taken');
    expect(page.lines).toHaveLength(1);
    expect(cancelsTo(f)).toEqual([callsTo(f).find((each) => each.operation === 'createCounter')?.id]);
    // It ends when its container ends it, and then nothing is left.
    expect(f.streams.events(TOKEN, id, { events: [], end: true })).toBe('taken');
    expect(page.ends).toEqual([undefined]);
    expectNothingLeft(f);
  });
});

/** The ways a stream ends, each started the same way: what it does, who is told, and whether the container is sent `api_cancel`. */
const ENDS: readonly {
  readonly name: string;
  readonly end: (f: Fixture, page: Page, id: string) => void;
  /** What the page's `end` was told: none, or the failure's code (undefined for the container's own end). */
  readonly told: readonly (string | undefined)[];
  readonly cancelled: boolean;
  /** Whether the agent still serves the application after it, so that the next stream can be opened. */
  readonly keepsAgent: boolean;
  /** Whether the page's connection is gone with it: a hang-up, and no other end. */
  readonly connectionGone?: boolean;
}[] = [
  {
    name: "the container's end",
    end: (f, _page, id) => {
      expect(f.streams.events(TOKEN, id, { events: [], end: true })).toBe('taken');
    },
    told: [undefined],
    cancelled: false,
    keepsAgent: true,
  },
  {
    name: "the page's hang-up",
    end: (_f, page) => {
      page.closer();
    },
    told: [],
    cancelled: true,
    keepsAgent: true,
    connectionGone: true,
  },
  {
    name: "the page's key ending",
    end: (_f, page) => {
      page.keyEnds();
    },
    told: [],
    cancelled: true,
    keepsAgent: true,
  },
  {
    name: 'the agent leaving',
    end: (f) => {
      f.calls.left(TOKEN);
    },
    told: ['agent_left'],
    cancelled: false,
    keepsAgent: false,
  },
  {
    name: 'another agent taking the application over',
    end: (f) => {
      served(f, OTHER_TOKEN, 'chat-1');
    },
    told: ['agent_left'],
    cancelled: true,
    keepsAgent: false,
  },
  {
    name: 'a page that is slow',
    end: (f, _page, id) => {
      expect(f.streams.events(TOKEN, id, batchOf(WAITING_EVENTS + 1))).toBe('taken');
    },
    told: ['busy'],
    cancelled: true,
    keepsAgent: true,
  },
  {
    name: 'a bad batch',
    end: (f, _page, id) => {
      expect(f.streams.events(TOKEN, id, { events: [{ at: '', event: 1 }] })).toBe('refused');
    },
    told: ['api_failed'],
    cancelled: true,
    keepsAgent: true,
  },
  {
    name: 'an event that is too large',
    end: (f, _page, id) => {
      expect(f.streams.events(TOKEN, id, { events: [{ at: 'a', event: eventOf(EVENT_MAX + 1) }] })).toBe('refused');
    },
    told: ['too_large'],
    cancelled: true,
    keepsAgent: true,
  },
  {
    name: "the daemon's stop",
    end: (f) => {
      f.calls.stop();
    },
    told: ['not_running'],
    cancelled: true,
    keepsAgent: false,
  },
  {
    name: "the container's own answer to the id",
    end: (f, _page, id) => {
      expect(
        f.calls.answer(TOKEN, id, { status: 404, body: { code: 'not_found', message: 'gone', retryable: false } }),
      ).toBe('taken');
    },
    told: ['not_found'],
    cancelled: false,
    keepsAgent: true,
  },
];

describe('every way a stream ends', () => {
  it.each(ENDS)('ends it once, for $name, and leaves no id, timer, listener or count', async (way) => {
    const f = fixture();
    served(f);
    const other = opened(f, { page: 'beside', user: 'mona' });
    const page = opened(f);
    const id = idOf(f);
    way.end(f, page, id);
    expect(page.ends.map((why) => why?.code)).toEqual(way.told);
    expect(cancelsTo(f).includes(id)).toBe(way.cancelled);
    // Whatever else is tried afterwards is a no-op: nothing more is told, passed or sent.
    const before = cancelsTo(f, TOKEN).length + cancelsTo(f, OTHER_TOKEN).length;
    const sentLines = page.lines.length;
    expect(['unknown', 'taken']).toContain(f.streams.events(TOKEN, id, batchOf(1)));
    expect(f.streams.refuse(TOKEN, id, { reason: 'late' })).toBe('unknown');
    page.closer();
    f.calls.left(TOKEN);
    f.calls.stop();
    expect(page.ends.map((why) => why?.code)).toEqual(way.told);
    expect(page.lines).toHaveLength(sentLines);
    expect(cancelsTo(f, TOKEN).length + cancelsTo(f, OTHER_TOKEN).length).toBe(before);
    other.closer();
    f.calls.left(OTHER_TOKEN);
    await flush();
    expectNothingLeft(f);
  });

  it('ends every stream of an agent that leaves, each once, whichever the pages', () => {
    const f = fixture();
    served(f);
    const pages = [opened(f, { page: 'a' }), opened(f, { page: 'a' }), opened(f, { page: 'b' })];
    f.calls.left(TOKEN);
    expect(pages.map((page) => page.ends.map((why) => why?.code))).toEqual([
      ['agent_left'],
      ['agent_left'],
      ['agent_left'],
    ]);
    expectNothingLeft(f);
  });

  it('ends the stream when the daemon stops while a bad batch is in the same turn: one end, the first', () => {
    const f = fixture();
    served(f);
    const page = opened(f);
    f.calls.stop();
    expect(f.streams.events(TOKEN, idOf(f), { events: [{ at: '', event: 1 }] })).toBe('unknown');
    expect(page.ends.map((why) => why?.code)).toEqual(['not_running']);
    expectNothingLeft(f);
  });
});

describe('a stream ending never cancels work in the container', () => {
  /** The ways a stream ends that leave the application and its agent as they were. */
  const WAYS: readonly { readonly name: string; readonly end: (f: Fixture, page: Page, id: string) => void }[] = [
    {
      name: "the page's hang-up or its key's end",
      end: (_f, page) => {
        page.closer();
      },
    },
    {
      name: "the container's end",
      end: (f, _page, id) => {
        f.streams.events(TOKEN, id, { events: [], end: true });
      },
    },
    {
      name: 'a bad batch',
      end: (f, _page, id) => {
        f.streams.events(TOKEN, id, { events: [{ at: '', event: 1 }] });
      },
    },
    {
      name: 'a page that falls behind',
      end: (f, _page, id) => {
        f.streams.events(TOKEN, id, batchOf(WAITING_EVENTS + 1));
      },
    },
    {
      name: "the container's answer to the stream's id",
      end: (f, _page, id) => {
        f.calls.answer(TOKEN, id, { status: 404, body: { code: 'not_found', message: 'gone', retryable: false } });
      },
    },
  ];

  it.each(WAYS)(
    'leaves the calls of the page and of another page in flight, and answered, when it ends by $name',
    async (way) => {
      const f = fixture();
      served(f);
      const page = opened(f);
      const id = idOf(f);
      const own = call(f, 'page-1');
      const beside = call(f, 'page-2');
      way.end(f, page, id);
      await flush();
      // Both calls are in flight, neither was told to stop: the agent was sent no cancel for any id but the stream's.
      expect(f.calls.counts().calls).toBe(2);
      expect(cancelsTo(f).filter((cancelled) => cancelled !== id)).toEqual([]);
      const createCalls = callsTo(f).filter((each) => each.operation === 'createCounter');
      expect(createCalls).toHaveLength(2);
      createCalls.forEach((each) => {
        expect(f.calls.answer(TOKEN, each.id, { status: 200, body: { id: 'c1', name: 'beans', count: 0 } })).toBe(
          'taken',
        );
      });
      expect(await own).toMatchObject({ status: 200 });
      expect(await beside).toMatchObject({ status: 200 });
      await flush();
      expectNothingLeft(f);
    },
  );
});

describe("however a stream ended, its place is kept until its page's connection has let go (R39)", () => {
  /** The ways a connection can still hold bytes after: every one but the page's own hang-up. */
  const KEPT = ENDS.filter((way) => way.connectionGone !== true);

  it.each(KEPT)('is kept after $name, counted with the page and the application, and given back once', (way) => {
    const f = fixture();
    served(f);
    const page = opened(f, { holdsConnection: true });
    const id = idOf(f);
    way.end(f, page, id);
    expect(f.calls.openStreams()).toBe(0);
    expect(f.calls.drainingStreams()).toBe(1);
    expect(f.streams.count()).toBe(0);
    if (way.keepsAgent) {
      // Counted in the 2 of its page: one more fits beside it, a second does not.
      expect(isApiFailure(open(f))).toBe(false);
      expect(open(f)).toEqual({ code: 'busy', message: 'this page has 2 streams open already', retryable: true });
    }
    // The connection lets go: the place goes, and a second or a third word of it gives nothing back.
    page.closeConnection();
    page.closeConnection();
    expect(f.calls.drainingStreams()).toBe(0);
    if (way.keepsAgent) expect(isApiFailure(open(f))).toBe(false);
  });

  it('is not held for a page that hung up: its connection is gone with it, and its place is free at once', () => {
    const f = fixture();
    served(f);
    const page = opened(f, { holdsConnection: true });
    page.closer();
    expect(f.calls.drainingStreams()).toBe(0);
    expect(f.calls.openStreams()).toBe(0);
    expect(isApiFailure(open(f))).toBe(false);
    expect(isApiFailure(open(f))).toBe(false);
    expect(open(f)).toMatchObject({ code: 'busy' });
    // Its connection closing, after, changes nothing.
    page.closeConnection();
    expect(f.calls.drainingStreams()).toBe(0);
  });

  it.each(ENDS.filter((way) => way.keepsAgent))(
    'admits every stream of a page that reads: 20 opened and ended by $name one after the other',
    async (way) => {
      const f = fixture();
      served(f);
      for (let n = 0; n < 20; n++) {
        const page = opened(f);
        way.end(f, page, idOf(f));
        // The page reads at once: nothing is held, and the next stream is not busy.
        expect(f.calls.drainingStreams()).toBe(0);
      }
      await flush();
      expectNothingLeft(f);
    },
  );

  it('keeps one place for each of the pages that did not read, and gives each back as its own connection goes', () => {
    const f = fixture();
    served(f);
    const first = opened(f, { holdsConnection: true });
    const second = opened(f, { holdsConnection: true });
    expect(f.streams.events(TOKEN, idOf(f), { events: [], end: true })).toBe('taken');
    f.calls.left(TOKEN);
    expect(f.calls.drainingStreams()).toBe(2);
    first.closeConnection();
    expect(f.calls.drainingStreams()).toBe(1);
    second.closeConnection();
    expect(f.calls.drainingStreams()).toBe(0);
  });
});

describe('two users of one application at once', () => {
  it('are sent each their own lines, and a batch for one stream reaches no other', () => {
    const f = fixture();
    served(f);
    const olga = opened(f, { page: 'olga-page', user: 'olga' });
    const olgaId = idOf(f);
    const mona = opened(f, { page: 'mona-page', user: 'mona' });
    const monaId = idOf(f);
    expect(olgaId).not.toBe(monaId);
    expect(
      callsTo(f)
        .filter((each) => each.operation === 'watchCounters')
        .map((each) => each.user),
    ).toEqual(['olga', 'mona']);
    f.streams.events(TOKEN, olgaId, { events: [{ at: 'o.1', event: { secret: 'for olga' } }] });
    f.streams.events(TOKEN, monaId, { events: [{ at: 'm.1', event: { secret: 'for mona' } }] });
    f.streams.events(TOKEN, olgaId, { events: [{ at: 'o.2', reset: true }] });
    expect(olga.lines).toEqual([
      { at: 'o.1', event: { secret: 'for olga' } },
      { at: 'o.2', reset: true },
    ]);
    expect(mona.lines).toEqual([{ at: 'm.1', event: { secret: 'for mona' } }]);
    // One of them failing, or ending, leaves the other open and as it was.
    f.streams.events(TOKEN, olgaId, { events: [{ at: '', event: 1 }] });
    expect(olga.ends.map((why) => why?.code)).toEqual(['api_failed']);
    expect(mona.ends).toEqual([]);
    expect(f.streams.events(TOKEN, monaId, batchOf(1, 10, 5))).toBe('taken');
    expect(mona.lines).toHaveLength(2);
    mona.closer();
    expectNothingLeft(f);
  });
});

describe('what the streams log', () => {
  it('holds no event, no position and no user, whichever way a stream goes wrong', () => {
    const f = fixture();
    served(f);
    const secrets = { event: 'EVENT-SECRET-VALUE', position: 'POSITION-SECRET-7', user: 'user-secret-olga' };
    const bad = opened(f, { user: secrets.user, after: secrets.position });
    f.streams.events(TOKEN, idOf(f), { events: [{ at: secrets.position, event: nested(40) }] });
    expect(bad.ends[0]).toMatchObject({ code: 'api_failed' });
    const wide = opened(f, { user: secrets.user });
    f.streams.events(TOKEN, idOf(f), {
      events: [{ at: secrets.position, event: `${secrets.event}${eventOf(EVENT_MAX)}` }],
    });
    expect(wide.ends[0]).toMatchObject({ code: 'too_large' });
    const slow = opened(f, { user: secrets.user });
    f.streams.events(TOKEN, idOf(f), {
      events: Array.from({ length: WAITING_EVENTS + 1 }, (_, n) => ({
        at: `${secrets.position}${String(n)}`,
        event: secrets.event,
      })),
    });
    expect(slow.ends[0]).toMatchObject({ code: 'busy' });
    const text = JSON.stringify(f.logger.entries.filter((entry) => entry.event.startsWith('api.stream')));
    expect(f.logger.entries.filter((entry) => entry.event.startsWith('api.stream')).length).toBeGreaterThanOrEqual(3);
    for (const secret of Object.values(secrets)) expect(text).not.toContain(secret);
  });
});
