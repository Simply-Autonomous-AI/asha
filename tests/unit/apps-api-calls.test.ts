// The daemon's registry of an application's API calls (docs/plans/chat.md, step 7; design 5.3, 5.6, 5.9, 5.11; R6, R29):
// the document the running agent describes its API with is asked for when it joins and parsed as hostile input, and a
// missing, invalid or wrong-major one fails its launch (`api_invalid`, `api_version`); a call is sent down that agent's
// stream under an id of 128 random bits that only that agent can answer, once; and every way a call can end — its
// answer, 15 s, the page hanging up, the agent leaving, the key ending, the daemon stopping — forgets the id and leaves
// no timer, listener or count. Limits: 8 calls at once for a page and 32 for an application, an answer of at most
// 65,536 bytes nested no deeper than 32 levels (a document that deep fails the launch and an answer that deep is refused
// at once, neither throwing), a status of 200 to 599 that is no redirect. One agent serves an application (R33, R35,
// R38): the channel's membership says which, not the streams, and of two handles the lower number serves — a second
// under a higher handle is refused and sent nothing while a lower one is still a member of the application's channel,
// online or suspended for its restart, so a newcomer cannot take the application in the gap of a restart, and it is
// accepted once no lower handle is a member, whether its old stream has closed or not; the daemon's own restart
// rejoins the handle and takes over, even while a newcomer being let go is a member beside it, and the old one leaving
// takes nothing of the new one's; handles compare as numbers. A call whose agent was found before its body was read is never sent to
// it once a restart has replaced it: it is `not_running`, to be tried again. A call while the agent is away is to
// be tried again while its team runs, the daemon's stop is 503 for a call in flight and a new one and logs no error, and
// a refused document is one error line. A call or a stream that finds the document being asked for waits for it (`documentDecided`, R163):
// it settles when the document is answered, refused, the ask's 15 s are up, the agent leaves, the daemon stops or the caller hangs up, at once
// when none is being asked for, and it counts among the 8 calls of a page and the 32 of an application, so a flood of waits cannot pass them.
// The clock, the randomness, the timers and whether a team runs are injected.

import { createHash } from 'node:crypto';
import { getEventListeners } from 'node:events';

import { describe, expect, it } from 'vitest';

import {
  ApiCalls,
  isApiFailure,
  statusOfFailure,
  type ApiAnswer,
  type ApiFailure,
} from '../../src/daemon/apps/api-calls.js';
import { ApiLaunchRefused } from '../../src/daemon/agents/index.js';
import { present } from '../../src/shared/assert-present.js';
import { parseApiDocument, type ApiOperation } from '../../src/shared/api-document.js';
import type { ApiCallEvent, ApiCancelEvent } from '../../src/shared/protocol.js';
import { counterDocument } from '../helpers/api-documents.js';
import { RecordingLogger } from '../helpers/fakes.js';

/** An arbitrary start for the clock, in milliseconds. */
const START = 1_800_000_000_000;

/** The limits of design 5.9, written out here and not read from the code under test. */
const CALL_MS = 15_000;
const ANSWER_MAX = 65_536;
const PAGE_LIMIT = 8;
const APP_LIMIT = 32;
const ID_BYTES = 16;

const TOKEN = 'a'.repeat(64);
const OTHER_TOKEN = 'b'.repeat(64);

/** A call id as the SDK takes it: 1 to 64 letters, digits, `_` and `-`. */
const CALL_ID = /^[A-Za-z0-9_-]{1,64}$/;
const HEX_32 = /^[0-9a-f]{32}$/;

interface Timer {
  readonly at: number;
  readonly ms: number;
  readonly run: () => void;
  cancelled: boolean;
  ran: boolean;
}

type Sent = ApiCallEvent | ApiCancelEvent;

/**
 * The registry over a clock the test moves and timers it runs by hand. `random` is a distinct run of bytes for each
 * draw (a digest of a counter), so no two ids repeat unless a test makes them.
 */
function fixture(random?: (bytes: number) => Buffer): {
  readonly calls: ApiCalls;
  readonly logger: RecordingLogger;
  readonly timers: readonly Timer[];
  readonly drawn: number[];
  /** What each agent's stream was sent, by token, oldest first. */
  readonly sent: Map<string, Sent[]>;
  /** Moves the clock to `START + offset` and runs, in order, each timer that came due and was not cancelled. */
  advanceTo: (offset: number) => void;
  /** Timers waiting: set and neither run nor cancelled. */
  waiting: () => number;
  /**
   * What the daemon says of the application's channel: whether its team is running (it has members, online or
   * suspended), and the handles of its API member that are members of it now, online or suspended for a restart.
   */
  readonly team: { up: boolean; handles: string[] };
} {
  let time = START;
  let counter = 0;
  const timers: Timer[] = [];
  const drawn: number[] = [];
  const logger = new RecordingLogger();
  const team = { up: false, handles: [] as string[] };
  const calls = new ApiCalls({
    now: () => time,
    random:
      random ??
      ((bytes) => {
        drawn.push(bytes);
        counter += 1;
        return createHash('sha256')
          .update(`draw ${String(counter)}`)
          .digest()
          .subarray(0, bytes);
      }),
    setTimer: (ms, run) => {
      const timer: Timer = { at: time + ms, ms, run, cancelled: false, ran: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    teamRuns: () => team.up,
    // The channel of `chat` holds `team.handles`; another application's holds none; a handle is `<member>-<n>`.
    memberHandles: (slug, member) =>
      slug === 'chat' ? team.handles.filter((handle) => handle.startsWith(`${member}-`)) : [],
    logger,
  });
  return {
    calls,
    logger,
    team,
    timers,
    drawn,
    sent: new Map(),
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

/** The agent `token` joins as the member of `chat` that serves its API, asked for its document at once. */
function attach(f: Fixture, token = TOKEN, major = 1, slug = 'chat'): void {
  const events: Sent[] = [];
  f.sent.set(token, events);
  f.calls.attach(token, {
    slug,
    channel: `app-${slug}`,
    handle: `${slug}-1`,
    member: slug,
    major,
    write: (event) => {
      events.push(event);
    },
  });
}

/** {@link attach}, and the ask for the document it made. */
function join(f: Fixture, token = TOKEN, major = 1, slug = 'chat'): { readonly ask: ApiCallEvent } {
  attach(f, token, major, slug);
  return { ask: asked(f, token) };
}

/** The `api_call` events sent to `token`, the first of which is the ask for the document. */
function eventsTo(f: Fixture, token = TOKEN): Sent[] {
  return present(f.sent.get(token), `the events sent to ${token.slice(0, 4)}`);
}

function callsTo(f: Fixture, token = TOKEN): ApiCallEvent[] {
  return eventsTo(f, token).filter((event): event is ApiCallEvent => event.type === 'api_call');
}

function cancelsTo(f: Fixture, token = TOKEN): string[] {
  return eventsTo(f, token)
    .filter((event): event is ApiCancelEvent => event.type === 'api_cancel')
    .map((event) => event.id);
}

function asked(f: Fixture, token = TOKEN): ApiCallEvent {
  return present(callsTo(f, token)[0], 'the ask for the document');
}

/** An agent that joined and described the counter API of `major`. */
function served(f: Fixture, token = TOKEN, major = 1): void {
  const { ask } = join(f, token, major);
  expect(f.calls.answer(token, ask.id, { status: 200, body: counterDocument(major) })).toBe('taken');
}

/** {@link attach} for the agent `token` that joined the channel of `chat` as `handle`: the refusal it was given, if any. */
function attachAs(f: Fixture, token: string, handle: string): string | undefined {
  const events: Sent[] = [];
  f.sent.set(token, events);
  return f.calls.attach(token, {
    slug: 'chat',
    channel: 'app-chat',
    handle,
    member: 'chat',
    major: 1,
    write: (event) => {
      events.push(event);
    },
  });
}

/** A value of `levels` objects, one inside the other: JSON.parse reads 30,000 of them, JSON.stringify cannot. */
function nested(levels: number): unknown {
  let value: unknown = 0;
  for (let i = 0; i < levels; i++) value = { a: value };
  return value;
}

const DOCUMENT = parseApiDocument(counterDocument());

function operation(id: string): ApiOperation {
  return present(
    DOCUMENT.operations.find((each) => each.id === id),
    `the operation ${id}`,
  );
}

/** A call of `createCounter` by `page`, with its own signal. */
function call(
  f: Fixture,
  options: { readonly page?: string; readonly token?: string; readonly signal?: AbortSignal } = {},
): Promise<ApiAnswer | ApiFailure> {
  return f.calls.request(
    {
      page: options.page ?? 'page-1',
      slug: 'chat',
      token: options.token ?? TOKEN,
      operation: operation('createCounter'),
      user: 'olga',
      params: {},
      query: {},
      body: { name: 'beans' },
    },
    options.signal ?? new AbortController().signal,
  );
}

/** What a settled promise holds, or the marker `pending` when it has not settled yet (a turn of the microtasks later). */
const PENDING = Symbol('pending');
function settled<T>(promise: Promise<T>): Promise<T | typeof PENDING> {
  return Promise.race([
    promise,
    new Promise<typeof PENDING>((resolve) =>
      setImmediate(() => {
        resolve(PENDING);
      }),
    ),
  ]);
}

/** Nothing of any call, ask, timer or listener is left. */
function expectNothingLeft(f: Fixture, signals: readonly AbortSignal[] = []): void {
  expect(f.calls.counts()).toEqual({ agents: 0, calls: 0, asks: 0 });
  expect(f.waiting()).toBe(0);
  for (const signal of signals) expect(getEventListeners(signal, 'abort')).toHaveLength(0);
}

describe('the document the agent describes its API with', () => {
  it('is asked for as the agent joins, by the reserved operation openapi, under an id of 128 random bits', () => {
    const f = fixture();
    const { ask } = join(f);
    expect(ask).toEqual({
      type: 'api_call',
      id: ask.id,
      operation: 'openapi',
      user: 'asha',
      params: {},
      query: {},
      deadlineMs: CALL_MS,
    });
    expect(ask.id).toMatch(HEX_32);
    expect(ask.id).toMatch(CALL_ID);
    expect(f.drawn).toEqual([ID_BYTES]);
  });

  it('is served from the checked copy once the agent answers: its operations, and its data as the daemon holds it', () => {
    const f = fixture();
    served(f);
    const serving = f.calls.serving('chat');
    expect(isApiFailure(serving)).toBe(false);
    if (isApiFailure(serving)) return;
    expect(serving.token).toBe(TOKEN);
    expect(serving.document.major).toBe(1);
    expect(serving.document.operations.map((each) => each.id)).toEqual([
      'listCounters',
      'createCounter',
      'getCounter',
      'ping',
      'watchCounters',
    ]);
    expect(serving.document.raw).toEqual(counterDocument());
    expect(f.logger.entries.map((each) => [each.level, each.event, each.fields])).toEqual([
      ['info', 'api.document_ready', { application: 'chat', major: 1, operations: 5 }],
    ]);
    // The ask is answered: its timer is gone with it.
    expect(f.waiting()).toBe(0);
  });

  it('lets the launch of its team go on when it is good, and fails it with api_invalid when it is missing within 15,000 ms', async () => {
    const f = fixture();
    const good = join(f);
    const gate = present(f.calls.joined('app-chat', 'chat-1'), 'the launch gate of an API member');
    expect(await settled(gate)).toBe(PENDING);
    f.calls.answer(TOKEN, good.ask.id, { status: 200, body: counterDocument() });
    await expect(gate).resolves.toBeUndefined();

    const g = fixture();
    join(g);
    const waiting = present(g.calls.joined('app-chat', 'chat-1'), 'the launch gate');
    g.advanceTo(CALL_MS - 1);
    expect(await settled(waiting)).toBe(PENDING);
    g.advanceTo(CALL_MS);
    const error: unknown = await waiting.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiLaunchRefused);
    expect((error as ApiLaunchRefused).reason).toBe('api_invalid');
    expect((error as ApiLaunchRefused).message).toBe(
      'the application chat: its agent did not describe its API within 15000 ms',
    );
    expect(g.calls.serving('chat')).toMatchObject({ code: 'not_running' });
    expect(g.logger.entries.map((each) => [each.level, each.event])).toEqual([['error', 'api.document_refused']]);
  });

  it.each<readonly [string, ApiAnswer, string]>([
    [
      'a status that is no success',
      { status: 503, body: { code: 'agent_stopping', message: 'the agent is stopping', retryable: true } },
      'the application chat: its agent answered the request for its API with status 503',
    ],
    [
      'a body that is no document',
      { status: 200, body: { hello: 'world' } },
      'the application chat: its API document is invalid: /hello: is not part of the subset',
    ],
    ['no body at all', { status: 200 }, 'the application chat: its API document is invalid: /: is not JSON data'],
  ])(
    'fails the launch with api_invalid for %s, naming the place and the rule and never a value',
    async (_name, answer, message) => {
      const f = fixture();
      const { ask } = join(f);
      const gate = present(f.calls.joined('app-chat', 'chat-1'), 'the launch gate');
      expect(f.calls.answer(TOKEN, ask.id, answer)).toBe('refused');
      const error: unknown = await gate.catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ApiLaunchRefused);
      expect((error as ApiLaunchRefused).reason).toBe('api_invalid');
      expect((error as ApiLaunchRefused).message).toBe(message);
      expect(f.calls.serving('chat')).toMatchObject({ code: 'not_running' });
      expect(f.waiting()).toBe(0);
    },
  );

  it('fails the launch with api_version for a document of another major, naming both majors', async () => {
    const f = fixture();
    const { ask } = join(f, TOKEN, 2);
    const gate = present(f.calls.joined('app-chat', 'chat-1'), 'the launch gate');
    expect(f.calls.answer(TOKEN, ask.id, { status: 200, body: counterDocument(1) })).toBe('refused');
    const error: unknown = await gate.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiLaunchRefused);
    expect((error as ApiLaunchRefused).reason).toBe('api_version');
    expect((error as ApiLaunchRefused).message).toBe(
      'the application chat: its manifest names API major 2 and its agent serves major 1',
    );
    expect(f.calls.serving('chat')).toMatchObject({ code: 'not_running' });
  });

  it('is refused when it holds more than 65,536 bytes, as any answer is, however valid its start', async () => {
    const f = fixture();
    const { ask } = join(f);
    const gate = present(f.calls.joined('app-chat', 'chat-1'), 'the launch gate');
    const big = { ...counterDocument(), padding: 'x'.repeat(ANSWER_MAX) };
    expect(f.calls.answer(TOKEN, ask.id, { status: 200, body: big })).toBe('refused');
    const error: unknown = await gate.catch((caught: unknown) => caught);
    expect((error as ApiLaunchRefused).reason).toBe('api_invalid');
    expect((error as ApiLaunchRefused).message).toMatch(/^the application chat: its API document holds \d+ bytes/);
  });

  it('is nothing of an agent that left, which is not_running, and an agent that is not an API member gets no gate', () => {
    const f = fixture();
    served(f);
    expect(f.calls.joined('app-chat', 'other-1')).toBeUndefined();
    f.calls.left(TOKEN);
    expect(f.calls.serving('chat')).toEqual({
      code: 'not_running',
      message: "the application chat's team is not running",
      retryable: false,
    });
    expect(f.calls.joined('app-chat', 'chat-1')).toBeUndefined();
    expectNothingLeft(f);
  });

  it('belongs to one running agent: its restart asks again, and a call until it answers is not_running, retryable', () => {
    const f = fixture();
    served(f);
    f.calls.left(TOKEN);
    const { ask } = join(f, OTHER_TOKEN);
    expect(ask.operation).toBe('openapi');
    expect(f.calls.serving('chat')).toEqual({
      code: 'not_running',
      message: "the application chat's API is being asked for again",
      retryable: true,
    });
    f.calls.answer(OTHER_TOKEN, ask.id, { status: 200, body: counterDocument() });
    expect(f.calls.serving('chat')).toMatchObject({ token: OTHER_TOKEN });
  });

  it('is asked for once an agent: a second agent of the same token is a defect', () => {
    const f = fixture();
    join(f);
    expect(() => join(f)).toThrow('the agent is attached already');
  });

  it('is not asked for once the daemon is stopping, and the one being asked for is refused at once', async () => {
    const f = fixture();
    join(f);
    const gate = present(f.calls.joined('app-chat', 'chat-1'), 'the launch gate');
    f.calls.stop();
    const error: unknown = await gate.catch((caught: unknown) => caught);
    expect((error as ApiLaunchRefused).message).toBe('the application chat: the daemon is stopping');
    attach(f, OTHER_TOKEN);
    expect(callsTo(f, OTHER_TOKEN)).toEqual([]);
  });
});

describe('a call', () => {
  it('is sent down its agent as an api_call with its operation, user, parameters and body, and answered by the agent', async () => {
    const f = fixture();
    served(f);
    const pending = f.calls.request(
      {
        page: 'page-1',
        slug: 'chat',
        token: TOKEN,
        operation: operation('getCounter'),
        user: 'olga',
        params: { id: 'c1' },
        query: { limit: '3' },
      },
      new AbortController().signal,
    );
    const sent = present(callsTo(f)[1], 'the call');
    expect(sent).toEqual({
      type: 'api_call',
      id: sent.id,
      operation: 'getCounter',
      user: 'olga',
      params: { id: 'c1' },
      query: { limit: '3' },
      deadlineMs: CALL_MS,
    });
    expect('body' in sent).toBe(false);
    expect(sent.id).toMatch(HEX_32);
    expect(sent.id).not.toBe(asked(f).id);
    expect(f.calls.answer(TOKEN, sent.id, { status: 200, body: { id: 'c1', name: 'beans', count: 2 } })).toBe('taken');
    expect(await pending).toEqual({ status: 200, body: { id: 'c1', name: 'beans', count: 2 } });
    expect(f.calls.counts()).toEqual({ agents: 1, calls: 0, asks: 0 });
    expect(f.waiting()).toBe(0);
  });

  it('carries the body it is given, and is answered once: the second answer, and a late one, change nothing', async () => {
    const f = fixture();
    served(f);
    const pending = call(f);
    const sent = present(callsTo(f)[1], 'the call');
    expect(sent.body).toEqual({ name: 'beans' });
    expect(f.calls.answer(TOKEN, sent.id, { status: 201, body: { id: 'c1', name: 'beans', count: 0 } })).toBe('taken');
    expect(f.calls.answer(TOKEN, sent.id, { status: 200, body: { another: 'answer' } })).toBe('unknown');
    expect(await pending).toEqual({ status: 201, body: { id: 'c1', name: 'beans', count: 0 } });
    // Not told to cancel: it was answered.
    expect(cancelsTo(f)).toEqual([]);
    expect(f.calls.counts()).toEqual({ agents: 1, calls: 0, asks: 0 });
  });

  it('answers an operation with no output by a status alone', async () => {
    const f = fixture();
    served(f);
    const pending = f.calls.request(
      { page: 'page-1', slug: 'chat', token: TOKEN, operation: operation('ping'), user: 'olga', params: {}, query: {} },
      new AbortController().signal,
    );
    f.calls.answer(TOKEN, present(callsTo(f)[1], 'the call').id, { status: 200 });
    expect(await pending).toEqual({ status: 200 });
  });

  it("can be answered only by the agent it was sent to: another agent's answer is unknown and changes nothing", async () => {
    const f = fixture();
    served(f);
    // The second took the application over under the same handle (a restart): a call goes to it, and not to the first.
    served(f, OTHER_TOKEN);
    const pending = call(f, { token: OTHER_TOKEN });
    const sent = present(callsTo(f, OTHER_TOKEN)[1], 'the call');
    expect(callsTo(f)).toHaveLength(1);
    // Another agent's token, and an id that was never given.
    expect(f.calls.answer(TOKEN, sent.id, { status: 200, body: {} })).toBe('unknown');
    expect(f.calls.answer(OTHER_TOKEN, 'f'.repeat(32), { status: 200, body: {} })).toBe('unknown');
    expect(f.calls.holds(TOKEN, sent.id)).toBe(false);
    expect(f.calls.holds(OTHER_TOKEN, sent.id)).toBe(true);
    expect(await settled(pending)).toBe(PENDING);
    expect(f.calls.counts().calls).toBe(1);
    f.calls.answer(OTHER_TOKEN, sent.id, { status: 200, body: { id: 'c1', name: 'beans', count: 0 } });
    expect(await pending).toMatchObject({ status: 200 });
  });

  it('is not_running for a token that is attached to nothing, and for an agent that has not described itself', async () => {
    const f = fixture();
    expect(await call(f)).toMatchObject({ code: 'not_running' });
    join(f);
    expect(await call(f)).toMatchObject({ code: 'not_running', retryable: true });
    expect(callsTo(f)).toHaveLength(1);
  });

  it('draws an id no call in flight has, and a source that repeats one is a defect that leaves nothing behind', async () => {
    const repeating = (): Buffer => Buffer.alloc(ID_BYTES, 1);
    const f = fixture(repeating);
    // The ask took that id: a call finds it in use. (The ask itself is answered by hand, as the id is the same.)
    const { ask } = join(f);
    f.calls.answer(TOKEN, ask.id, { status: 200, body: counterDocument() });
    // The ask is over, so its id is free: the first call takes it, and the second finds it in flight.
    const signals = [new AbortController().signal, new AbortController().signal];
    const first = call(f, { signal: signals[0] });
    await expect(call(f, { signal: signals[1] })).rejects.toThrow('the random source repeated a call id');
    expect(getEventListeners(present(signals[1], 'the signal'), 'abort')).toHaveLength(0);
    expect(f.calls.counts()).toEqual({ agents: 1, calls: 1, asks: 0 });
    f.calls.left(TOKEN);
    await first;
    expectNothingLeft(f, signals);
  });

  it('is refused busy for a page past its 8 calls at once, with the time the soonest of them is due, and other pages go on', async () => {
    const f = fixture();
    served(f);
    const first = Array.from({ length: PAGE_LIMIT }, () => call(f));
    expect(callsTo(f)).toHaveLength(PAGE_LIMIT + 1);
    f.advanceTo(1_000);
    const ninth = await call(f);
    expect(ninth).toEqual({
      code: 'busy',
      message: 'this page has 8 calls in flight already',
      retryable: true,
      retryAfterMs: CALL_MS - 1_000,
    });
    // Nothing was sent for it, and another page is not held by this one.
    expect(callsTo(f)).toHaveLength(PAGE_LIMIT + 1);
    const elsewhere = call(f, { page: 'page-2' });
    expect(callsTo(f)).toHaveLength(PAGE_LIMIT + 2);
    // One answered frees a place.
    f.calls.answer(TOKEN, present(callsTo(f)[1], 'the first call').id, {
      status: 200,
      body: { id: 'a', name: 'b', count: 0 },
    });
    expect(await first[0]).toMatchObject({ status: 200 });
    void call(f);
    expect(callsTo(f)).toHaveLength(PAGE_LIMIT + 3);
    f.calls.left(TOKEN);
    await Promise.all([...first.slice(1), elsewhere]);
    expectNothingLeft(f);
  });

  it('is refused busy for an application past its 32 calls at once, whichever pages they are of', async () => {
    const f = fixture();
    served(f);
    const held = Array.from({ length: APP_LIMIT }, (_, i) =>
      call(f, { page: `page-${String(Math.floor(i / PAGE_LIMIT))}` }),
    );
    expect(callsTo(f)).toHaveLength(APP_LIMIT + 1);
    f.advanceTo(2_000);
    expect(await call(f, { page: 'page-9' })).toEqual({
      code: 'busy',
      message: 'this application has 32 calls in flight already',
      retryable: true,
      retryAfterMs: CALL_MS - 2_000,
    });
    expect(callsTo(f)).toHaveLength(APP_LIMIT + 1);
    f.calls.left(TOKEN);
    await Promise.all(held);
    expectNothingLeft(f);
  });

  it('is cut at 15,000 ms: answered timeout, told to the agent as api_cancel, and its id forgotten', async () => {
    const f = fixture();
    served(f);
    const signal = new AbortController().signal;
    const pending = call(f, { signal });
    const sent = present(callsTo(f)[1], 'the call');
    f.advanceTo(CALL_MS - 1);
    expect(await settled(pending)).toBe(PENDING);
    expect(cancelsTo(f)).toEqual([]);
    f.advanceTo(CALL_MS);
    expect(await pending).toEqual({
      code: 'timeout',
      message: 'the agent did not answer within 15000 ms',
      retryable: true,
    });
    expect(cancelsTo(f)).toEqual([sent.id]);
    // A late answer is unknown and changes nothing.
    expect(f.calls.answer(TOKEN, sent.id, { status: 200, body: {} })).toBe('unknown');
    expect(f.calls.counts()).toEqual({ agents: 1, calls: 0, asks: 0 });
    expect(f.waiting()).toBe(0);
    expect(getEventListeners(signal, 'abort')).toHaveLength(0);
  });

  it("is cut by its page's hang-up: told to the agent as api_cancel, answered with the reason the signal gives, nothing left", async () => {
    const f = fixture();
    served(f);
    const controller = new AbortController();
    const pending = call(f, { signal: controller.signal });
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(1);
    const sent = present(callsTo(f)[1], 'the call');
    const hungUp: ApiFailure = { code: 'hung_up', message: 'the page hung up', retryable: false };
    controller.abort(hungUp);
    expect(await pending).toEqual(hungUp);
    expect(cancelsTo(f)).toEqual([sent.id]);
    expect(f.calls.answer(TOKEN, sent.id, { status: 200, body: {} })).toBe('unknown');
    expect(f.calls.counts()).toEqual({ agents: 1, calls: 0, asks: 0 });
    expect(f.waiting()).toBe(0);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  it('is cut at once by a signal that was aborted before it began, and sends nothing', async () => {
    const f = fixture();
    served(f);
    const controller = new AbortController();
    const reason: ApiFailure = { code: 'unauthenticated', message: 'the key ended', retryable: false };
    controller.abort(reason);
    expect(await call(f, { signal: controller.signal })).toEqual(reason);
    expect(callsTo(f)).toHaveLength(1);
    expect(f.calls.counts()).toEqual({ agents: 1, calls: 0, asks: 0 });
  });

  it('is answered agent_left at once when its agent leaves, every call at once, with nothing said to the gone agent', async () => {
    const f = fixture();
    served(f);
    const signals = [new AbortController().signal, new AbortController().signal];
    const first = call(f, { signal: signals[0] });
    const second = call(f, { page: 'page-2', signal: signals[1] });
    f.calls.left(TOKEN);
    const left = { code: 'agent_left', message: 'the agent left before it answered', retryable: true };
    expect(await first).toEqual(left);
    expect(await second).toEqual(left);
    expect(cancelsTo(f)).toEqual([]);
    expect(f.calls.serving('chat')).toMatchObject({ code: 'not_running' });
    expectNothingLeft(f, signals);
  });

  it('leaves nothing for an agent that leaves twice, or that never was', () => {
    const f = fixture();
    served(f);
    f.calls.left(TOKEN);
    f.calls.left(TOKEN);
    f.calls.left('c'.repeat(64));
    expectNothingLeft(f);
  });

  it('is answered not_running and told to the agent as api_cancel when the daemon stops', async () => {
    const f = fixture();
    served(f);
    const signal = new AbortController().signal;
    const pending = call(f, { signal });
    const sent = present(callsTo(f)[1], 'the call');
    f.calls.stop();
    expect(await pending).toEqual({ code: 'not_running', message: 'the daemon is stopping', retryable: false });
    expect(cancelsTo(f)).toEqual([sent.id]);
    expect(f.waiting()).toBe(0);
    expect(getEventListeners(signal, 'abort')).toHaveLength(0);
    // A call after it is refused the same way, and sends nothing.
    expect(await call(f)).toEqual({ code: 'not_running', message: 'the daemon is stopping', retryable: false });
    expect(callsTo(f)).toHaveLength(2);
    f.calls.left(TOKEN);
    expectNothingLeft(f);
  });

  it('is forgotten whichever of the ways it can end comes first, and then none of the others find it', async () => {
    const f = fixture();
    served(f);
    const controller = new AbortController();
    const pending = call(f, { signal: controller.signal });
    const sent = present(callsTo(f)[1], 'the call');
    f.calls.answer(TOKEN, sent.id, { status: 200, body: { id: 'a', name: 'b', count: 0 } });
    // After its answer: the hang-up, the timer, the agent's leaving and the stop each find nothing to end.
    controller.abort({ code: 'hung_up', message: 'x', retryable: false });
    f.advanceTo(CALL_MS);
    f.calls.stop();
    f.calls.left(TOKEN);
    expect(await pending).toMatchObject({ status: 200 });
    expect(cancelsTo(f)).toEqual([]);
    expectNothingLeft(f);
  });
});

describe("an agent's answer, which is not trusted", () => {
  const BODY = { id: 'c1', name: 'beans', count: 0 };

  it('is at most 65,536 bytes of body: 65,536 pass, and 65,537 are too_large, the call ended with it', async () => {
    const f = fixture();
    served(f);
    // A body of exactly `bytes` bytes of JSON text.
    const bodyOf = (bytes: number): unknown => ({ note: 'x'.repeat(bytes - '{"note":""}'.length) });
    const fits = call(f);
    expect(
      f.calls.answer(TOKEN, present(callsTo(f)[1], 'the call').id, { status: 200, body: bodyOf(ANSWER_MAX) }),
    ).toBe('taken');
    expect(await fits).toMatchObject({ status: 200 });
    const over = call(f);
    expect(
      f.calls.answer(TOKEN, present(callsTo(f)[2], 'the call').id, { status: 200, body: bodyOf(ANSWER_MAX + 1) }),
    ).toBe('refused');
    expect(await over).toEqual({
      code: 'too_large',
      message: 'the answer holds 65537 bytes, more than the 65536 an answer may hold',
      retryable: false,
    });
    expect(f.calls.counts()).toEqual({ agents: 1, calls: 0, asks: 0 });
  });

  it.each<readonly [string, ApiAnswer]>([
    ['a status below 200', { status: 199, body: BODY }],
    ['a redirect', { status: 302, body: BODY }],
    ['the first redirect', { status: 300, body: BODY }],
    ['the last redirect', { status: 399, body: BODY }],
    ['a status above 599', { status: 600, body: BODY }],
    ['a status that is no whole number', { status: 200.5, body: BODY }],
    ['a negative status', { status: -200, body: BODY }],
    ['a status that is not a number', { status: '200' as unknown as number, body: BODY }],
    ['a body on a status that has none', { status: 204, body: BODY }],
  ])('is api_failed, with an id and no detail, for %s', async (_name, answer) => {
    const f = fixture();
    served(f);
    const pending = call(f);
    const sent = present(callsTo(f)[1], 'the call');
    expect(f.calls.answer(TOKEN, sent.id, answer)).toBe('refused');
    const failure = await pending;
    expect(failure).toMatchObject({ code: 'api_failed', retryable: false });
    const id = /^the call failed unexpectedly; its id is ([0-9a-f]{16})$/.exec((failure as ApiFailure).message)?.[1];
    expect(id).toBeDefined();
    // The log has the same id, and the reason as a rule that names no value.
    const record = f.logger.entries.find((each) => each.event === 'api.answer_refused');
    expect(record?.level).toBe('warn');
    expect(record?.fields['failure']).toBe(id);
    expect(JSON.stringify(record?.fields)).not.toContain('beans');
    expect(f.calls.counts()).toEqual({ agents: 1, calls: 0, asks: 0 });
  });

  it('may be a whole status of 200 to 599 outside the redirects, 204 with no body among them', async () => {
    const f = fixture();
    served(f);
    for (const status of [200, 201, 204, 299, 400, 404, 429, 500, 599]) {
      const pending = call(f);
      const sent = callsTo(f).at(-1);
      const answer: ApiAnswer = status === 204 ? { status } : { status, body: BODY };
      expect(f.calls.answer(TOKEN, present(sent, 'the call').id, answer)).toBe('taken');
      expect(await pending).toEqual(answer);
    }
  });

  it("ends its call when the agent's POST cannot be read as an answer, once: refuse() takes the id as answer() does", async () => {
    const f = fixture();
    served(f);
    const unreadable = call(f);
    const first = present(callsTo(f)[1], 'the call');
    expect(f.calls.refuse(OTHER_TOKEN, first.id, { reason: 'the answer is not JSON' })).toBe('unknown');
    expect(f.calls.refuse(TOKEN, first.id, { reason: 'the answer is not JSON' })).toBe('refused');
    expect(f.calls.refuse(TOKEN, first.id, { reason: 'the answer is not JSON' })).toBe('unknown');
    const failure = await unreadable;
    expect(failure).toMatchObject({ code: 'api_failed', retryable: false });
    expect(
      f.logger.entries.filter((each) => each.event === 'api.answer_refused').map((each) => each.fields['reason']),
    ).toEqual(['the answer is not JSON']);
    const long = call(f);
    const second = present(callsTo(f)[2], 'the call');
    expect(f.calls.refuse(TOKEN, second.id, { tooLarge: true })).toBe('refused');
    expect(await long).toEqual({
      code: 'too_large',
      message: 'the answer is longer than the 65536 bytes an answer may hold',
      retryable: false,
    });
    expect(f.calls.counts()).toEqual({ agents: 1, calls: 0, asks: 0 });
  });

  it('is nothing for the ask for the document when it comes as a page call, and a call id is never the ask id', async () => {
    const f = fixture();
    const { ask } = join(f);
    expect(f.calls.holds(TOKEN, ask.id)).toBe(true);
    f.calls.answer(TOKEN, ask.id, { status: 200, body: counterDocument() });
    // The ask's id is forgotten as a call's is: a second answer to it is unknown.
    expect(f.calls.holds(TOKEN, ask.id)).toBe(false);
    expect(f.calls.answer(TOKEN, ask.id, { status: 200, body: counterDocument() })).toBe('unknown');
    const ids = new Set<string>();
    const pending = Array.from({ length: PAGE_LIMIT }, () => call(f));
    for (const sent of callsTo(f)) ids.add(sent.id);
    expect(ids.size).toBe(PAGE_LIMIT + 1);
    f.calls.left(TOKEN);
    await Promise.all(pending);
  });
});

describe('a value nested deeper than a fixed bound (finding 2)', () => {
  const DEEP = 30_000;

  it('is refused at once as an answer, not thrown: api_failed with an id, the agent told it was refused, nothing held', async () => {
    const f = fixture();
    served(f);
    const pending = call(f);
    const sent = present(callsTo(f)[1], 'the call');
    expect(f.calls.answer(TOKEN, sent.id, { status: 200, body: nested(DEEP) })).toBe('refused');
    const failure = await pending;
    expect(failure).toMatchObject({ code: 'api_failed', retryable: false });
    const id = /^the call failed unexpectedly; its id is ([0-9a-f]{16})$/.exec((failure as ApiFailure).message)?.[1];
    expect(id).toBeDefined();
    const record = f.logger.entries.find((each) => each.event === 'api.answer_refused');
    expect(record?.level).toBe('warn');
    expect(record?.fields['failure']).toBe(id);
    expect(record?.fields['reason']).toBe('the body is nested deeper than 32 levels');
    expect(f.calls.counts()).toEqual({ agents: 1, calls: 0, asks: 0 });
    expect(f.waiting()).toBe(0);
  });

  it('is the same for a stream of arrays, and a body 32 levels deep still passes', async () => {
    const f = fixture();
    served(f);
    let arrays: unknown = 0;
    for (let i = 0; i < DEEP; i++) arrays = [arrays];
    const refused = call(f);
    expect(f.calls.answer(TOKEN, present(callsTo(f)[1], 'the call').id, { status: 200, body: arrays })).toBe('refused');
    expect(await refused).toMatchObject({ code: 'api_failed' });
    const fits = call(f);
    expect(f.calls.answer(TOKEN, present(callsTo(f)[2], 'the call').id, { status: 200, body: nested(32) })).toBe(
      'taken',
    );
    expect(await fits).toMatchObject({ status: 200 });
    const over = call(f);
    expect(f.calls.answer(TOKEN, present(callsTo(f)[3], 'the call').id, { status: 200, body: nested(33) })).toBe(
      'refused',
    );
    expect(await over).toMatchObject({ code: 'api_failed' });
  });

  it('fails the launch as api_invalid for a document nested that deep, naming the rule, and throws nothing', async () => {
    const f = fixture();
    const { ask } = join(f);
    const gate = present(f.calls.joined('app-chat', 'chat-1'), 'the launch gate');
    expect(f.calls.answer(TOKEN, ask.id, { status: 200, body: nested(DEEP) })).toBe('refused');
    const error: unknown = await gate.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiLaunchRefused);
    expect((error as ApiLaunchRefused).reason).toBe('api_invalid');
    expect((error as ApiLaunchRefused).message).toBe(
      'the application chat: its API document is nested deeper than 32 levels',
    );
    expect(f.calls.serving('chat')).toMatchObject({ code: 'not_running' });
    expect(f.calls.counts()).toEqual({ agents: 1, calls: 0, asks: 0 });
    expect(f.waiting()).toBe(0);
  });
});

describe('who serves an application (R33, R35)', () => {
  it('is one agent: a second, of another handle, is refused while the first is a member of the channel, and is sent nothing', async () => {
    const f = fixture();
    served(f);
    // Both are on the channel, as an agent is by the time its stream is attached.
    f.team.handles = ['chat-1', 'chat-2'];
    const refusal = attachAs(f, OTHER_TOKEN, 'chat-2');
    expect(refusal).toBe('the application chat is served by chat-1 already');
    expect(callsTo(f, OTHER_TOKEN)).toEqual([]);
    expect(f.calls.joined('app-chat', 'chat-2')).toBeUndefined();
    expect(f.calls.counts()).toEqual({ agents: 1, calls: 0, asks: 0 });
    const warned = f.logger.entries.filter((each) => each.event === 'api.attach_refused');
    expect(warned.map((each) => [each.level, each.fields['application'], each.fields['handle']])).toEqual([
      ['warn', 'chat', 'chat-2'],
    ]);
    // Every call still goes to the one that serves it, and the refused agent cannot answer one, nor leave it hurt.
    const pending = call(f);
    const sent = present(callsTo(f)[1], 'the call');
    expect(f.calls.holds(OTHER_TOKEN, sent.id)).toBe(false);
    expect(f.calls.answer(OTHER_TOKEN, sent.id, { status: 200, body: { id: 'x', name: 'y', count: 0 } })).toBe(
      'unknown',
    );
    f.calls.left(OTHER_TOKEN);
    expect(f.calls.answer(TOKEN, sent.id, { status: 200, body: { id: 'a', name: 'b', count: 0 } })).toBe('taken');
    expect(await pending).toMatchObject({ status: 200 });
  });

  it('is one agent while the first is still being asked for its document, too', () => {
    const f = fixture();
    join(f);
    f.team.handles = ['chat-1', 'chat-2'];
    expect(attachAs(f, OTHER_TOKEN, 'chat-2')).toBe('the application chat is served by chat-1 already');
    expect(callsTo(f, OTHER_TOKEN)).toEqual([]);
    expect(f.calls.counts()).toEqual({ agents: 1, calls: 0, asks: 1 });
  });

  it('is told apart from a restart by the channel: once the old agent is no longer a member, any agent takes its place', () => {
    const f = fixture();
    served(f);
    f.calls.left(TOKEN);
    // The old handle left the channel; the newcomer's is the only one of its member there.
    f.team.handles = ['chat-2'];
    expect(attachAs(f, OTHER_TOKEN, 'chat-2')).toBeUndefined();
    expect(callsTo(f, OTHER_TOKEN)).toHaveLength(1);
    expect(f.calls.counts()).toEqual({ agents: 1, calls: 0, asks: 1 });
  });

  it('keeps the application for its restart in the gap: the old stream is closed and its handle is suspended, so a newcomer is refused and the restart is accepted (R35)', async () => {
    const f = fixture();
    served(f);
    f.calls.left(TOKEN);
    // Suspended for the daemon's restart of it: still a member of the channel, and chat-2 has joined beside it.
    f.team.handles = ['chat-1', 'chat-2'];
    expect(attachAs(f, OTHER_TOKEN, 'chat-2')).toBe('the application chat is served by chat-1 already');
    expect(callsTo(f, OTHER_TOKEN)).toEqual([]);
    expect(f.calls.counts()).toEqual({ agents: 0, calls: 0, asks: 0 });
    // A call in the gap is told to try again, and is sent to no one.
    f.team.up = true;
    expect(await call(f, { token: OTHER_TOKEN })).toMatchObject({ code: 'not_running', retryable: true });
    expect(callsTo(f, OTHER_TOKEN)).toEqual([]);
    // The refused stream ends, and the restart rejoins the handle it had: accepted, asked, and it serves.
    f.calls.left(OTHER_TOKEN);
    f.team.handles = ['chat-1'];
    const THIRD = 'c'.repeat(64);
    expect(attachAs(f, THIRD, 'chat-1')).toBeUndefined();
    const ask = asked(f, THIRD);
    expect(f.calls.answer(THIRD, ask.id, { status: 200, body: counterDocument() })).toBe('taken');
    const pending = call(f, { token: THIRD });
    const sent = present(callsTo(f, THIRD)[1], 'the call');
    expect(f.calls.answer(THIRD, sent.id, { status: 200, body: { id: 'a', name: 'b', count: 0 } })).toBe('taken');
    expect(await pending).toMatchObject({ status: 200 });
    expect(callsTo(f, OTHER_TOKEN)).toEqual([]);
  });

  it('is never refused for an old stream that has not closed yet: a stop, then a launch under another number, takes the application, and the old agent is sent nothing more (R35)', async () => {
    const f = fixture();
    served(f);
    const inFlight = call(f);
    expect(callsTo(f)).toHaveLength(2);
    // The stop took chat-1 off the channel, though its stream is not yet seen to close; the launch joined chat-2.
    f.team.handles = ['chat-2'];
    expect(attachAs(f, OTHER_TOKEN, 'chat-2')).toBeUndefined();
    const ask = asked(f, OTHER_TOKEN);
    expect(f.calls.answer(OTHER_TOKEN, ask.id, { status: 200, body: counterDocument() })).toBe('taken');
    expect(f.calls.serving('chat')).toMatchObject({ token: OTHER_TOKEN });
    // What comes after goes to the new agent alone: the old one holds the ask and the one call it had, and no more.
    const next = call(f, { token: OTHER_TOKEN });
    const sent = present(callsTo(f, OTHER_TOKEN)[1], 'the call');
    expect(callsTo(f)).toHaveLength(2);
    expect(f.calls.answer(OTHER_TOKEN, sent.id, { status: 200, body: { id: 'a', name: 'b', count: 0 } })).toBe('taken');
    expect(await next).toMatchObject({ status: 200 });
    // The old stream closes at last: what it held is answered agent_left, and the new agent's place is its own.
    f.calls.left(TOKEN);
    expect(await inFlight).toMatchObject({ code: 'agent_left' });
    expect(f.calls.serving('chat')).toMatchObject({ token: OTHER_TOKEN });
    expect(f.calls.joined('app-chat', 'chat-2')).toBeDefined();
    expect(f.calls.counts()).toEqual({ agents: 1, calls: 0, asks: 0 });
  });

  it('lets the lower number serve (R38): the restart is accepted though a newcomer being let go is still a member beside it, and the newcomer, once refused, is no one the restart waits for', () => {
    const f = fixture();
    served(f);
    f.calls.left(TOKEN);
    // chat-1 is suspended for its restart and chat-2 joined beside it: chat-2 is refused, and is being let go, so it is still a member.
    f.team.handles = ['chat-1', 'chat-2'];
    expect(attachAs(f, OTHER_TOKEN, 'chat-2')).toBe('the application chat is served by chat-1 already');
    expect(f.calls.counts()).toEqual({ agents: 0, calls: 0, asks: 0 });
    // The restart rejoins before chat-2 has left the channel: it is accepted, not refused for the newcomer that is going.
    const THIRD = 'c'.repeat(64);
    expect(attachAs(f, THIRD, 'chat-1')).toBeUndefined();
    expect(
      f.logger.entries.filter((each) => each.event === 'api.attach_refused').map((each) => each.fields['handle']),
    ).toEqual(['chat-2']);
    const ask = asked(f, THIRD);
    expect(f.calls.answer(THIRD, ask.id, { status: 200, body: counterDocument() })).toBe('taken');
    expect(f.calls.serving('chat')).toMatchObject({ token: THIRD });
    // The newcomer's stream closes at last: it was never attached, and takes nothing of the restart's.
    f.calls.left(OTHER_TOKEN);
    f.team.handles = ['chat-1'];
    expect(f.calls.serving('chat')).toMatchObject({ token: THIRD });
    expect(f.calls.counts()).toEqual({ agents: 1, calls: 0, asks: 0 });
  });

  it('compares the numbers of the handles as numbers, not as text: chat-10 is refused for chat-9, and chat-9 is not refused for chat-10 (R38)', () => {
    const f = fixture();
    f.team.handles = ['chat-9', 'chat-10'];
    expect(attachAs(f, OTHER_TOKEN, 'chat-10')).toBe('the application chat is served by chat-9 already');
    expect(attachAs(f, TOKEN, 'chat-9')).toBeUndefined();
    expect(f.calls.counts()).toEqual({ agents: 1, calls: 0, asks: 1 });
  });

  it('is told a handle with no number is a defect, not one to be placed before or after the others', () => {
    const f = fixture();
    f.team.handles = ['chat-x'];
    expect(() => attachAs(f, OTHER_TOKEN, 'chat-2')).toThrow('the handle chat-x has no number');
  });

  it("is told apart from a restart by the handle: the daemon's own restart rejoins the one it suspended, and takes over before the old stream is seen to close", async () => {
    const f = fixture();
    served(f);
    f.team.handles = ['chat-1'];
    const inFlight = call(f);
    // The restarted container, under the handle the old one had: asked for its document, and it takes the slug as it answers.
    expect(attachAs(f, OTHER_TOKEN, 'chat-1')).toBeUndefined();
    const ask = asked(f, OTHER_TOKEN);
    const gate = present(f.calls.joined('app-chat', 'chat-1'), 'the launch gate');
    expect(f.calls.answer(OTHER_TOKEN, ask.id, { status: 200, body: counterDocument() })).toBe('taken');
    await expect(gate).resolves.toBeUndefined();
    expect(f.calls.serving('chat')).toMatchObject({ token: OTHER_TOKEN });
    // The old stream closes only now: what it held is answered agent_left, and what is the new agent's stays whole.
    f.calls.left(TOKEN);
    expect(await inFlight).toMatchObject({ code: 'agent_left' });
    expect(f.calls.serving('chat')).toMatchObject({ token: OTHER_TOKEN });
    expect(f.calls.joined('app-chat', 'chat-1')).toBeDefined();
    expect(f.calls.counts()).toEqual({ agents: 1, calls: 0, asks: 0 });
    // And the old one leaving did not take the new one's place on its channel (finding 8): a leave of the new one does.
    f.calls.left(OTHER_TOKEN);
    expect(f.calls.joined('app-chat', 'chat-1')).toBeUndefined();
    expectNothingLeft(f);
  });
});

describe('a call whose agent was found before it was sent (finding 3)', () => {
  const REPLACED = {
    code: 'not_running',
    message: "the application chat's agent was replaced; the call is to be tried again",
    retryable: true,
  };

  it("is not sent to the agent a restart replaced meanwhile, even while that agent's stream is open: not_running, to be tried again", async () => {
    const f = fixture();
    served(f);
    // Found as the one that serves the application; its body is being read.
    const found = f.calls.serving('chat');
    expect(found).toMatchObject({ token: TOKEN });
    f.team.handles = ['chat-1'];
    expect(attachAs(f, OTHER_TOKEN, 'chat-1')).toBeUndefined();
    expect(f.calls.answer(OTHER_TOKEN, asked(f, OTHER_TOKEN).id, { status: 200, body: counterDocument() })).toBe(
      'taken',
    );
    // The body is in: the call is sent to nobody, and answered at once.
    expect(await call(f, { token: TOKEN })).toEqual(REPLACED);
    expect(callsTo(f)).toHaveLength(1);
    expect(callsTo(f, OTHER_TOKEN)).toHaveLength(1);
    expect(f.calls.counts()).toEqual({ agents: 2, calls: 0, asks: 0 });
    expect(f.waiting()).toBe(0);
    // The page's next try finds the new agent, and goes to it.
    const again = call(f, { token: OTHER_TOKEN });
    const sent = present(callsTo(f, OTHER_TOKEN)[1], 'the call');
    expect(f.calls.answer(OTHER_TOKEN, sent.id, { status: 200, body: { id: 'a', name: 'b', count: 0 } })).toBe('taken');
    expect(await again).toMatchObject({ status: 200 });
  });

  it('is told the same when the old agent has gone and the new one has not described its API yet', async () => {
    const f = fixture();
    served(f);
    f.calls.left(TOKEN);
    f.team.handles = ['chat-1'];
    expect(attachAs(f, OTHER_TOKEN, 'chat-1')).toBeUndefined();
    expect(await call(f, { token: TOKEN })).toEqual(REPLACED);
    expect(callsTo(f)).toHaveLength(1);
    expect(callsTo(f, OTHER_TOKEN)).toHaveLength(1);
    expect(f.calls.counts()).toEqual({ agents: 1, calls: 0, asks: 1 });
  });

  it('is sent as it always was to an agent nothing replaced', async () => {
    const f = fixture();
    served(f);
    const pending = call(f);
    const sent = present(callsTo(f)[1], 'the call');
    expect(f.calls.answer(TOKEN, sent.id, { status: 200, body: { id: 'a', name: 'b', count: 0 } })).toBe('taken');
    expect(await pending).toMatchObject({ status: 200 });
  });
});

describe('a call while the agent that serves the application is away (finding 6)', () => {
  it('is retryable while its team is running, and is not once the team is gone, and the code is not_running in both', async () => {
    const f = fixture();
    served(f);
    f.calls.left(TOKEN);
    f.team.up = true;
    const away = {
      code: 'not_running',
      message: "the application chat's agent is not serving its API yet",
      retryable: true,
    };
    expect(f.calls.serving('chat')).toEqual(away);
    // The call that was checked while the agent was there, and sent after it left, is told the same.
    expect(await call(f)).toEqual(away);
    f.team.up = false;
    const gone = { code: 'not_running', message: "the application chat's team is not running", retryable: false };
    expect(f.calls.serving('chat')).toEqual(gone);
    expect(await call(f)).toEqual(gone);
  });

  it('is retryable, as before, while its document is being asked for, whether or not the team is known to run', () => {
    const f = fixture();
    join(f);
    const asking = {
      code: 'not_running',
      message: "the application chat's API is being asked for again",
      retryable: true,
    };
    expect(f.calls.serving('chat')).toEqual(asking);
    f.team.up = true;
    expect(f.calls.serving('chat')).toEqual(asking);
  });

  it('is told the same for an application that never had an agent: its team running is all that is asked', () => {
    const f = fixture();
    expect(f.calls.serving('chat')).toMatchObject({ code: 'not_running', retryable: false });
    f.team.up = true;
    expect(f.calls.serving('chat')).toMatchObject({ code: 'not_running', retryable: true });
  });
});

describe('what a daemon that is stopping answers (finding 9)', () => {
  it('is 503 for the call in flight and for the one that comes after, and a team that is not running stays 409', async () => {
    const f = fixture();
    served(f);
    const inFlight = call(f);
    f.calls.stop();
    const cut = await inFlight;
    const after = await call(f);
    expect(cut).toEqual({ code: 'not_running', message: 'the daemon is stopping', retryable: false });
    expect(after).toEqual(cut);
    expect(statusOfFailure(cut as ApiFailure)).toBe(503);
    expect(statusOfFailure(after as ApiFailure)).toBe(503);
    f.calls.left(TOKEN);
    const stopped = f.calls.serving('chat') as ApiFailure;
    expect(stopped.message).toBe("the application chat's team is not running");
    expect(statusOfFailure(stopped)).toBe(409);
  });
});

describe('what a refused document and a stop log (finding 11)', () => {
  it('is one error line for one failed document, however its agent goes after', () => {
    const f = fixture();
    const { ask } = join(f);
    expect(f.calls.answer(TOKEN, ask.id, { status: 200, body: { hello: 'world' } })).toBe('refused');
    f.calls.left(TOKEN);
    f.calls.stop();
    expect(f.logger.entries.map((each) => [each.level, each.event])).toEqual([['error', 'api.document_refused']]);
  });

  it('is no error for a stop: the documents it cuts short are refused to their launches and logged as nothing', async () => {
    const f = fixture();
    join(f);
    join(f, OTHER_TOKEN, 1, 'other');
    const gates = [f.calls.joined('app-chat', 'chat-1'), f.calls.joined('app-other', 'other-1')].map((each) =>
      present(each, 'a launch gate'),
    );
    f.calls.stop();
    for (const gate of gates) {
      const error: unknown = await gate.catch((caught: unknown) => caught);
      expect((error as ApiLaunchRefused).message).toMatch(/: the daemon is stopping$/);
    }
    expect(f.logger.entries.filter((each) => each.level === 'error')).toEqual([]);
    expect(f.waiting()).toBe(0);
  });
});

describe("the users an agent's calls are for (chat step 11, R55)", () => {
  /** A call of `createCounter` for `user`, left unanswered. */
  function callFor(f: Fixture, user: string, token = TOKEN): Promise<ApiAnswer | ApiFailure> {
    return f.calls.request(
      {
        page: 'page-1',
        slug: 'chat',
        token,
        operation: operation('createCounter'),
        user,
        params: {},
        query: {},
        body: { name: 'beans' },
      },
      new AbortController().signal,
    );
  }

  it('names each user whose call or stream is in flight, once, and none that was answered or ended', async () => {
    const f = fixture();
    served(f);
    expect(f.calls.usersOf(TOKEN)).toEqual([]);
    const first = callFor(f, 'olga');
    callFor(f, 'olga').catch(() => undefined);
    callFor(f, 'pia').catch(() => undefined);
    const stream = f.calls.openStream(
      {
        page: 'page-2',
        slug: 'chat',
        token: TOKEN,
        operation: operation('createCounter'),
        user: 'raul',
        params: {},
        query: {},
      },
      () => undefined,
    );
    expect(f.calls.usersOf(TOKEN)).toEqual(['olga', 'pia', 'raul']);
    const sent = present(callsTo(f)[1], 'the first call');
    expect(f.calls.answer(TOKEN, sent.id, { status: 201, body: { id: 'c1', name: 'beans', count: 0 } })).toBe('taken');
    await first;
    // Olga's second call is still in flight, so she is still named.
    expect(f.calls.usersOf(TOKEN)).toEqual(['olga', 'pia', 'raul']);
    f.calls.endStream(TOKEN, present((stream as { id?: string }).id, 'the stream id'), true);
    expect(f.calls.usersOf(TOKEN)).toEqual(['olga', 'pia']);
    f.calls.left(TOKEN);
    expect(f.calls.usersOf(TOKEN)).toEqual([]);
  });

  it('names no one for an agent that is not attached, and keeps each agent’s users apart', () => {
    const f = fixture();
    // The agent that joins last serves the application, so it is the one the call goes to.
    served(f, OTHER_TOKEN);
    served(f);
    expect(f.calls.usersOf('c'.repeat(64))).toEqual([]);
    callFor(f, 'olga').catch(() => undefined);
    expect([f.calls.usersOf(TOKEN), f.calls.usersOf(OTHER_TOKEN)]).toEqual([['olga'], []]);
    f.calls.stop();
    f.calls.left(TOKEN);
    f.calls.left(OTHER_TOKEN);
  });
});

describe('the wait for a document that is being asked for (R163)', () => {
  /** The page `page` waits for the document of the agent that serves `chat`, as a route does for a call or a stream. */
  const wait = (f: Fixture, page = 'page-1', signal: AbortSignal = new AbortController().signal) =>
    f.calls.documentDecided('chat', signal, page);

  it('settles at once when no document is being asked for: an agent that serves, an agent that never joined, a team that runs or not', async () => {
    const f = fixture();
    expect(await settled(wait(f))).toBeUndefined();
    f.team.up = true;
    expect(await settled(wait(f))).toBeUndefined();
    served(f);
    expect(await settled(wait(f))).toBeUndefined();
    expect(f.calls.waitingForDocument()).toBe(0);
    // The wait holds no timer of its own.
    expect(f.waiting()).toBe(0);
  });

  it('settles when the agent answers its request, and the agent serves', async () => {
    const f = fixture();
    const { ask } = join(f);
    const caller = new AbortController();
    const waiting = wait(f, 'page-1', caller.signal);
    expect(await settled(waiting)).toBe(PENDING);
    expect(f.calls.waitingForDocument()).toBe(1);
    // Only the ask's own timer is waiting: the wait adds none. Its one listener on the caller's signal is gone with it.
    expect(f.waiting()).toBe(1);
    expect(getEventListeners(caller.signal, 'abort')).toHaveLength(1);
    expect(f.calls.answer(TOKEN, ask.id, { status: 200, body: counterDocument() })).toBe('taken');
    expect(await waiting).toBeUndefined();
    expect(getEventListeners(caller.signal, 'abort')).toHaveLength(0);
    expect(f.calls.serving('chat')).toMatchObject({ token: TOKEN });
    expect(f.calls.waitingForDocument()).toBe(0);
    expect(f.waiting()).toBe(0);
  });

  it('settles when the document is refused, and what is asked next is not_running for good', async () => {
    const f = fixture();
    const { ask } = join(f);
    const waiting = wait(f);
    expect(await settled(waiting)).toBe(PENDING);
    expect(f.calls.answer(TOKEN, ask.id, { status: 500, body: {} })).toBe('refused');
    expect(await waiting).toBeUndefined();
    expect(f.calls.serving('chat')).toEqual({
      code: 'not_running',
      message: "the application chat's team is not running",
      retryable: false,
    });
    expect(f.calls.waitingForDocument()).toBe(0);
  });

  it("settles at the ask's own 15 s, which refuses the document, and not before", async () => {
    const f = fixture();
    join(f);
    const waiting = wait(f);
    f.advanceTo(CALL_MS - 1);
    expect(await settled(waiting)).toBe(PENDING);
    f.advanceTo(CALL_MS);
    expect(await waiting).toBeUndefined();
    expect(f.calls.serving('chat')).toMatchObject({ code: 'not_running', retryable: false });
    expect(f.calls.waitingForDocument()).toBe(0);
    expect(f.waiting()).toBe(0);
  });

  it('settles at once when the caller hangs up, frees its place and its listener, and leaves the ask where it was', async () => {
    const f = fixture();
    join(f);
    const hangUp = new AbortController();
    const waiting = wait(f, 'page-1', hangUp.signal);
    expect(await settled(waiting)).toBe(PENDING);
    expect(getEventListeners(hangUp.signal, 'abort')).toHaveLength(1);
    hangUp.abort();
    expect(await settled(waiting)).toBeUndefined();
    expect(getEventListeners(hangUp.signal, 'abort')).toHaveLength(0);
    expect(f.calls.waitingForDocument()).toBe(0);
    // The agent is still asked: the next caller waits for it as this one did.
    expect(f.calls.serving('chat')).toMatchObject({ code: 'not_running', retryable: true });
    expect(await settled(wait(f))).toBe(PENDING);
    // A caller that has hung up already waits for nothing.
    const gone = new AbortController();
    gone.abort();
    expect(await settled(wait(f, 'page-2', gone.signal))).toBeUndefined();
    expect(f.calls.waitingForDocument()).toBe(1);
  });

  it('settles when the agent leaves, and what is asked next is what it was before there was a wait', async () => {
    const f = fixture();
    join(f);
    const waiting = wait(f);
    expect(await settled(waiting)).toBe(PENDING);
    f.team.up = true;
    f.calls.left(TOKEN);
    expect(await waiting).toBeUndefined();
    expect(f.calls.serving('chat')).toEqual({
      code: 'not_running',
      message: "the application chat's agent is not serving its API yet",
      retryable: true,
    });
    const next = new AbortController();
    join(f, OTHER_TOKEN);
    const again = wait(f, 'page-1', next.signal);
    f.team.up = false;
    f.calls.left(OTHER_TOKEN);
    expect(await again).toBeUndefined();
    expect(f.calls.serving('chat')).toMatchObject({ code: 'not_running', retryable: false });
    expect(f.calls.waitingForDocument()).toBe(0);
  });

  it("settles when the daemon stops, and what is asked next is the stop's own answer", async () => {
    const f = fixture();
    join(f);
    const waiting = wait(f);
    expect(await settled(waiting)).toBe(PENDING);
    f.calls.stop();
    expect(await waiting).toBeUndefined();
    expect(f.calls.serving('chat')).toMatchObject({ code: 'not_running', retryable: false });
    f.calls.left(TOKEN);
    expect(f.calls.waitingForDocument()).toBe(0);
  });

  it('counts a wait among the calls of its page and its application: the 9th of a page and the 33rd of an application are busy, at once', async () => {
    const f = fixture();
    join(f);
    const holding = (page: string, n: number) =>
      Array.from({ length: n }, () => wait(f, page, new AbortController().signal));
    const pageA = holding('page-a', PAGE_LIMIT);
    expect(await Promise.all(pageA.map(settled))).toEqual(Array.from({ length: PAGE_LIMIT }, () => PENDING));
    // The 9th of one page, with when a place is surely free (the ask's own time).
    expect(await settled(wait(f, 'page-a'))).toEqual({
      code: 'busy',
      message: 'this page has 8 calls in flight already',
      retryable: true,
      retryAfterMs: CALL_MS,
    });
    // Three more pages fill the application's 32.
    const others = ['page-b', 'page-c', 'page-d'].flatMap((page) => holding(page, PAGE_LIMIT));
    expect(await Promise.all(others.map(settled))).toEqual(Array.from({ length: others.length }, () => PENDING));
    expect(f.calls.waitingForDocument()).toBe(APP_LIMIT);
    expect(await settled(wait(f, 'page-e'))).toEqual({
      code: 'busy',
      message: 'this application has 32 calls in flight already',
      retryable: true,
      retryAfterMs: CALL_MS,
    });
    expect(f.calls.waitingForDocument()).toBe(APP_LIMIT);
  });

  it('gives a place back when its wait ends, and holds a flood of waits to the limits however many come', async () => {
    const f = fixture();
    const { ask } = join(f);
    const hangUps = Array.from({ length: PAGE_LIMIT }, () => new AbortController());
    const held = hangUps.map((each) => wait(f, 'page-a', each.signal));
    expect(await settled(wait(f, 'page-a'))).toMatchObject({ code: 'busy' });
    hangUps[0]?.abort();
    expect(await held[0]).toBeUndefined();
    // The freed place is the next one's.
    const next = wait(f, 'page-a');
    expect(await settled(next)).toBe(PENDING);
    // A flood: 10 pages of 10, 100 waits in all: 32 of them wait, and no page has more than 8 of them.
    const flood = Array.from({ length: 10 }, (_, page) =>
      Array.from({ length: 10 }, () => wait(f, `flood-${String(page)}`)),
    ).flat();
    const results = await Promise.all(flood.map(settled));
    expect(results.filter((each) => each === PENDING)).toHaveLength(APP_LIMIT - PAGE_LIMIT);
    expect(f.calls.waitingForDocument()).toBe(APP_LIMIT);
    expect(
      results.filter((each) => each !== PENDING).every((each) => typeof each === 'object' && isApiFailure(each)),
    ).toBe(true);
    // The ask is answered: every wait that was held settles, and nothing is left counted.
    f.calls.answer(TOKEN, ask.id, { status: 200, body: counterDocument() });
    await Promise.all([...held.slice(1), next, ...flood.filter((_, i) => results[i] === PENDING)]);
    expect(f.calls.waitingForDocument()).toBe(0);
  });
});
