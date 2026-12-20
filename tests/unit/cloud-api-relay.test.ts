// The relay's calls in (docs/plans/chat.md, design 5.8 to 5.11; the Part 2 list S1, S-b, S-h, N24, S3; R131, R163, R184,
// R191): ApiRelay takes a page's `api_req` inside its session, makes it against the daemon with the relay key of that
// session and that application, issued at the first call by the real store (session-keys.ts), and hands what the
// daemon gave to the session's real ApiOut, whose frames reach the real ChannelRelay's lane. Only the daemon is a fake
// here: it records each call with the key it came with, and answers when the test says. Every rule about a person or a
// session runs two of them side by side, an owner's and an operator's, on a clock of the test's own.

import { randomBytes } from 'node:crypto';
import { inspect } from 'node:util';
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { describe, expect, it, vi } from 'vitest';

import { SESSION_KEY_ROUTES } from '../../src/daemon/apps/key-routes.js';
import { SessionKeys } from '../../src/daemon/apps/session-keys.js';
import type { ApiEvent, ApiRequest } from '../../src/daemon/cloud/api-frames.js';
import type { DaemonResponse } from '../../src/daemon/cloud/api-out.js';
import {
  API_CALL_BOUND_MS,
  ApiRelay,
  RELAY_API_ROUTES,
  SESSION_CALLS,
  joinPieces,
  type ApiControl,
  type OwnRoute,
  type RelayCall,
} from '../../src/daemon/cloud/api-relay.js';
import type { Role } from '../../src/daemon/cloud/channel-content.js';
import { LoopbackControl } from '../../src/daemon/cloud/channel-control.js';
import { accessGated } from '../../src/daemon/cloud/index.js';
import { present } from '../../src/shared/assert-present.js';
import { sseEvent } from '../../src/shared/sse.js';
import { SECRET, world, type World } from '../helpers/channel-relay-world.js';
import { ManualSchedule } from '../helpers/fakes.js';

type Fields = Record<string, unknown>;

/** The channel relay's read of the mode, and of the website's access with it. */
const MODE_TICK_MS = 2_000;

/** Two sessions, of two people: the owner's, and an operator's, each with ids of their real form. */
const OWNER = { sid: 'a'.repeat(32), cal: '1'.repeat(40), role: 'owner' as Role };
const OPERATOR = { sid: 'b'.repeat(32), cal: '2'.repeat(40), role: 'operator' as Role };
const LOGIN_USER = 'local-user';
/** The applications with an API in this world; `notes` has one too, `plain` has none. */
const NINE = Array.from({ length: 9 }, (_, i) => `app${String(i + 1)}`);
const WITH_API = new Set(['counter', 'notes', ...NINE]);

/** One call the daemon was asked, with its key, and how the test answers it. */
interface Asked {
  readonly secret: string;
  readonly call: RelayCall;
  readonly signal: AbortSignal;
  readonly answer: (response: DaemonResponse) => void;
  readonly fail: (error: Error) => void;
}

/** The daemon: records every call and answers none until the test does. */
class Daemon implements ApiControl {
  readonly asked: Asked[] = [];
  /** Thrown at the call itself, before any promise, when set. */
  throwing: Error | undefined;

  callAs(secret: string, call: RelayCall, signal: AbortSignal): Promise<DaemonResponse> {
    if (this.throwing !== undefined) throw this.throwing;
    return new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => {
        reject(new Error('aborted'));
      });
      this.asked.push({ secret, call, signal, answer: resolve, fail: reject });
    });
  }
}

/** A stream the test writes, as the daemon's body arrives; it counts its stops. */
class Source {
  stopped = 0;
  private readonly items: (string | null)[] = [];
  private wake: (() => void) | undefined;
  readonly response: DaemonResponse;

  constructor(type = 'text/event-stream') {
    this.response = this.responseOf(type);
  }

  private responseOf(type: string): DaemonResponse {
    return {
      status: 200,
      head: { 'content-type': type },
      chunks: { [Symbol.asyncIterator]: () => ({ next: () => this.next() }) },
      stop: () => {
        this.stopped += 1;
        this.end();
      },
    };
  }

  push(text: string): void {
    this.items.push(text);
    this.wake?.();
  }

  end(): void {
    this.items.push(null);
    this.wake?.();
  }

  private async next(): Promise<IteratorResult<string>> {
    while (this.items.length === 0) {
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
    }
    const item = this.items.shift();
    return item === null || item === undefined ? { done: true, value: undefined } : { done: false, value: item };
  }
}

/** An event as the daemon writes it on a stream. */
const sse = (event: Readonly<Record<string, unknown>> & { readonly type: string }): string => sseEvent(event);

const answer = (status: number, body: unknown): DaemonResponse => ({
  status,
  head: { 'content-type': 'application/json' },
  text: JSON.stringify(body),
});

interface Setup {
  readonly w: World;
  readonly daemon: Daemon;
  readonly keys: SessionKeys;
  readonly relay: ApiRelay;
  /** Every `issue` the store was asked, with its binding. */
  readonly issued: { readonly sid: string; readonly cal: string; readonly slug: string }[];
  /** The store as the relay is given it: a test may swap one of its methods for one that throws. */
  readonly store: ConstructorParameters<typeof ApiRelay>[0]['keys'];
}

async function setup(own?: ReadonlyMap<string, OwnRoute>): Promise<Setup> {
  const w = world();
  await w.relay.start();
  w.open(OWNER.sid, OWNER);
  w.open(OPERATOR.sid, OPERATOR);
  const daemon = new Daemon();
  const keys = new SessionKeys({
    now: () => w.clock.now(),
    random: (bytes) => randomBytes(bytes),
    setTimer: (ms, run) => w.clock.schedule(run, ms),
    onError: (error) => {
      throw error;
    },
    hasApi: (slug) => WITH_API.has(slug),
    loginUser: LOGIN_USER,
  });
  const issued: Setup['issued'] = [];
  const store: ConstructorParameters<typeof ApiRelay>[0]['keys'] = {
    issue: (binding, slug) => {
      issued.push({ sid: binding.sid, cal: binding.cal, slug });
      return keys.issue(binding, slug);
    },
    onEnd: (id, ended) => keys.onEnd(id, ended),
    endSession: (sid) => {
      keys.endSession(sid);
    },
    originOf: (secret) => keys.originOf(secret),
  };
  const relay = new ApiRelay({
    keys: store,
    control: daemon,
    lane: w.relay,
    clock: w.clock,
    logger: w.logger,
    secrets: () => [SECRET],
    ...(own === undefined ? {} : { own }),
  });
  return { w, daemon, keys, relay, issued, store };
}

let ids = 0;
function req(method: ApiRequest['method'], target: string, body?: Fields): ApiRequest {
  ids += 1;
  return { id: `t${String(ids)}`, method, target, ...(body === undefined ? {} : { body }) };
}

/** The `api_end` of call `id` in a session, if one came. */
function endOf(w: World, sid: string, id: string): Fields | undefined {
  return w.frames(sid, 'api_end').find((frame) => frame['id'] === id);
}

/** The code each call of a session ended with, `ok` for one with no failure. */
function codes(w: World, sid: string): Record<string, string> {
  return Object.fromEntries(
    w.frames(sid, 'api_end').map((frame) => {
      const failure = frame['failure'] as Fields | undefined;
      return [String(frame['id']), failure === undefined ? 'ok' : String(failure['code'])];
    }),
  );
}

const counterGet = (): ApiRequest => req('GET', '/v1/apps/counter/api/counters');

describe('the routes a page may reach (S-b)', () => {
  it('RELAY_API_ROUTES is a part of SESSION_KEY_ROUTES', () => {
    expect(RELAY_API_ROUTES.filter((route) => !Object.hasOwn(SESSION_KEY_ROUTES, route))).toEqual([]);
  });

  it('every target outside the list, or one the parser would rewrite, is forbidden and nothing is sent or made', async () => {
    const { w, daemon, relay, issued } = await setup();
    const refused: ApiRequest[] = [
      req('GET', '/v1/health'),
      req('GET', '/v1/apps'),
      req('POST', '/v1/apps/key', { app: 'counter' }),
      req('POST', '/v1/portal/errors', { message: 'x' }),
      req('GET', '/v1/telemetry'),
      req('GET', '/agent/v1/channel'),
      req('POST', '/v1/channel/files', { channel: 'app-counter' }),
      req('DELETE', '/v1/apps/run'),
      req('PATCH', '/v1/conversations', { channel: 'app-counter' }),
      req('GET', '/v1/apps/counter/api/../../health'),
      req('GET', '/v1/apps/counter/api/%2e%2e/%2e%2e/health'),
      req('GET', '/v1/apps/counter/api/..%2f..%2fhealth'.replace('%2f', '/')),
      req('GET', '/v1\\apps/counter/api/counters'),
      req('GET', '/v1/apps/counter/api/counters#frag'),
      req('GET', '/v1/apps/counter/api/counters?q=a b'),
      req('GET', '/v1/apps/counter/api/counters?'),
      req('GET', '//elsewhere/v1/apps/counter/api/counters'),
      req('GET', 'http://127.0.0.1:1/v1/apps/counter/api/counters'),
      req('GET', 'v1/apps/counter/api/counters'),
      req('GET', '/v1/apps/counter/apix'),
      req('GET', '/v1/channel?name=general'),
      req('POST', '/v1/conversations', { channel: 'general', message: 'hi', key: 'k1' }),
      req('POST', '/v1/channel/stop', { channel: 'general', source: 'portal' }),
    ];
    refused.forEach((each) => {
      relay.request(OWNER, each);
    });
    // The lane takes four at a time: a minute lets every end out.
    await w.clock.advance(60_000);
    expect(daemon.asked).toEqual([]);
    expect(issued).toEqual([]);
    expect(Object.values(codes(w, OWNER.sid))).toEqual(refused.map(() => 'forbidden'));
    expect(relay.inFlight(OWNER.sid)).toBe(0);
  });

  it('each listed route reaches the daemon, its target as the page wrote it, under the key of its own application', async () => {
    const { w, daemon, relay, issued } = await setup();
    const sent: ApiRequest[] = [
      req('GET', '/v1/apps/run?app=counter'),
      req('POST', '/v1/apps/run', { app: 'counter' }),
      req('POST', '/v1/licences?app=counter', {
        how: 'website',
        agreement: { licences: [], notices: [], digest: 'd' },
      }),
      req('POST', '/v1/conversations', { channel: 'app-counter', message: 'hi', key: 'k1' }),
      req('POST', '/v1/channel/stop', { channel: 'app-counter', source: 'portal' }),
      req('GET', '/v1/channel?name=app-counter'),
      req('GET', '/v1/apps/counter/api/counters?prefix=a%20b'),
      req('POST', '/v1/apps/counter/api/counters', { name: 'n' }),
      req('PATCH', '/v1/apps/counter/api/counters/n', { by: 1 }),
      req('DELETE', '/v1/apps/counter/api'),
    ];
    sent.forEach((each) => {
      relay.request(OWNER, each);
    });
    await w.clock.advance(10);
    expect(daemon.asked.map((each) => `${each.call.method} ${each.call.target}`)).toEqual(
      sent.map((each) => `${each.method} ${each.target}`),
    );
    expect(daemon.asked.map((each) => each.call.body)).toEqual(sent.map((each) => each.body));
    // One key for the application, issued at its first call, for this session and person: the rest use it.
    expect(issued).toEqual([{ sid: OWNER.sid, cal: OWNER.cal, slug: 'counter' }]);
    expect(new Set(daemon.asked.map((each) => each.secret)).size).toBe(1);
  });

  it('a licence yes that names no application in its query is bad_request, and nothing is sent or made', async () => {
    const { w, daemon, relay, issued } = await setup();
    relay.request(
      OWNER,
      req('POST', '/v1/licences', { how: 'website', agreement: { licences: [], notices: [], digest: 'd' } }),
    );
    await w.clock.advance(10);
    expect(daemon.asked).toEqual([]);
    expect(issued).toEqual([]);
    expect(Object.values(codes(w, OWNER.sid))).toEqual(['bad_request']);
  });

  it('a slug without an API, or a name no application can have, is no_api and no key is made', async () => {
    const { w, daemon, keys, relay, issued } = await setup();
    const plain = req('GET', '/v1/apps/plain/api/x');
    const odd = req('GET', '/v1/apps/Counter/api/x');
    const odd2 = req('POST', '/v1/conversations', { channel: 'app-', message: 'hi', key: 'k' });
    const none = req('POST', '/v1/apps/run', {});
    relay.request(OWNER, plain);
    relay.request(OPERATOR, odd);
    relay.request(OWNER, odd2);
    relay.request(OWNER, none);
    await w.clock.advance(10);
    expect(daemon.asked).toEqual([]);
    // Only the store's own check could tell `plain` has none; the name no application can have is never asked of it.
    expect(issued.map((each) => each.slug)).toEqual(['plain']);
    expect(keys.find('anything')).toBeUndefined();
    expect(codes(w, OWNER.sid)).toEqual({ [plain.id]: 'no_api', [odd2.id]: 'bad_request', [none.id]: 'bad_request' });
    expect(codes(w, OPERATOR.sid)).toEqual({ [odd.id]: 'no_api' });
  });
});

describe('a call acts for its own session alone (R131)', () => {
  it('two people at the same moment: each call carries its own session’s key, tied to its sid, account and person', async () => {
    const { w, daemon, keys, relay } = await setup();
    relay.request(OWNER, counterGet());
    relay.request(OPERATOR, counterGet());
    relay.request(OWNER, req('GET', '/v1/apps/notes/api/notes'));
    await w.clock.advance(10);
    const [owner, operator, notes] = daemon.asked.map((each) => keys.find(each.secret));
    expect(owner?.session).toEqual({ sid: OWNER.sid, cal: OWNER.cal, origin: null });
    expect(owner?.slug).toBe('counter');
    expect(owner?.user).toBe(LOGIN_USER);
    expect(operator?.session).toEqual({ sid: OPERATOR.sid, cal: OPERATOR.cal, origin: null });
    expect(operator?.slug).toBe('counter');
    expect(operator?.user).not.toBe(LOGIN_USER);
    expect(notes?.slug).toBe('notes');
    expect(new Set(daemon.asked.map((each) => each.secret)).size).toBe(3);
  });

  it('the same person twice at once: one key, issued once, both calls made', async () => {
    const { w, daemon, relay, issued } = await setup();
    relay.request(OWNER, counterGet());
    relay.request(OWNER, counterGet());
    await w.clock.advance(10);
    expect(daemon.asked).toHaveLength(2);
    expect(issued).toHaveLength(1);
  });

  it('a key that ended is issued again at the next call, never used after its end', async () => {
    const { w, daemon, keys, relay, issued } = await setup();
    relay.request(OWNER, counterGet());
    await w.clock.advance(10);
    const first = daemon.asked[0];
    const id = keys.find(first?.secret ?? '')?.id ?? '';
    keys.end(id);
    await w.clock.advance(10);
    relay.request(OWNER, counterGet());
    await w.clock.advance(10);
    expect(issued).toHaveLength(2);
    expect(daemon.asked[1]?.secret).not.toBe(first?.secret);
  });

  it('a close ends the session’s keys and calls, and the other session’s go on', async () => {
    const { w, daemon, keys, relay } = await setup();
    relay.request(OWNER, counterGet());
    relay.request(OPERATOR, counterGet());
    await w.clock.advance(10);
    const [owner, operator] = daemon.asked;
    relay.closed(OWNER.sid, 'bye');
    await w.clock.advance(10);
    expect(owner?.signal.aborted).toBe(true);
    expect(keys.find(owner?.secret ?? '')).toBeUndefined();
    expect(operator?.signal.aborted).toBe(false);
    expect(keys.find(operator?.secret ?? '')).toBeDefined();
    // A late call of the closed session is made no key: the store refuses an ended session.
    relay.request(OWNER, counterGet());
    await w.clock.advance(10);
    expect(daemon.asked).toHaveLength(2);
  });
});

describe('the bounds (N24, R163)', () => {
  it(`the ${String(SESSION_CALLS + 1)}th call of a session in flight is busy, two sessions are counted apart, and a call ending frees a place`, async () => {
    const { w, daemon, relay } = await setup();
    const owner = Array.from({ length: SESSION_CALLS + 1 }, (_, i) =>
      req('GET', `/v1/apps/${i % 2 === 0 ? 'counter' : 'notes'}/api/x`),
    );
    const operator = Array.from({ length: SESSION_CALLS }, () => counterGet());
    owner.forEach((each) => {
      relay.request(OWNER, each);
    });
    operator.forEach((each) => {
      relay.request(OPERATOR, each);
    });
    await w.clock.advance(10);
    expect(daemon.asked).toHaveLength(2 * SESSION_CALLS);
    const last = owner[SESSION_CALLS];
    const busy = endOf(w, OWNER.sid, last?.id ?? '')?.['failure'] as Fields | undefined;
    expect(busy?.['code']).toBe('busy');
    expect(busy?.['retryable']).toBe(true);
    expect(typeof busy?.['retryAfterMs']).toBe('number');
    expect(codes(w, OPERATOR.sid)).toEqual({});
    daemon.asked[0]?.answer(answer(200, { ok: true }));
    await w.clock.advance(1_000);
    expect(relay.inFlight(OWNER.sid)).toBe(SESSION_CALLS - 1);
    const again = counterGet();
    relay.request(OWNER, again);
    await w.clock.advance(10);
    expect(daemon.asked).toHaveLength(2 * SESSION_CALLS + 1);
    expect(endOf(w, OWNER.sid, again.id)).toBeUndefined();
  });

  it('a call the daemon holds (an API document on its way, R163) keeps its place, is cancellable, and ends timeout at the bound', async () => {
    const { w, daemon, relay } = await setup();
    const held = counterGet();
    const posted = req('POST', '/v1/apps/counter/api/counters', { name: 'n' });
    const cancelled = counterGet();
    relay.request(OWNER, held);
    relay.request(OWNER, posted);
    relay.request(OPERATOR, cancelled);
    await w.clock.advance(15_000);
    expect(relay.inFlight(OWNER.sid)).toBe(2);
    relay.cancel(OPERATOR.sid, cancelled.id);
    await w.clock.advance(10);
    expect(daemon.asked[2]?.signal.aborted).toBe(true);
    expect(codes(w, OPERATOR.sid)).toEqual({ [cancelled.id]: 'hung_up' });
    await w.clock.advance(API_CALL_BOUND_MS - 15_000);
    expect(daemon.asked[0]?.signal.aborted).toBe(true);
    const ends = w.frames(OWNER.sid, 'api_end');
    expect(
      ends.map((frame) => [
        frame['id'],
        (frame['failure'] as Fields)['code'],
        (frame['failure'] as Fields)['retryable'],
      ]),
    ).toEqual([
      [held.id, 'timeout', true],
      [posted.id, 'timeout', false],
    ]);
    expect(relay.inFlight(OWNER.sid)).toBe(0);
  });

  it('a stream, once its head is in, runs past the bound: 5 minutes of parts, no timeout', async () => {
    const { w, daemon, relay } = await setup();
    const watch = req('GET', '/v1/channel?name=app-counter');
    relay.request(OWNER, watch);
    await w.clock.advance(10);
    // A head whose type has parameters is a stream all the same.
    const source = new Source('text/event-stream; charset=utf-8');
    daemon.asked[0]?.answer(source.response);
    for (let minute = 0; minute < 5; minute += 1) {
      await w.clock.advance(60_000);
      source.push(sse({ type: 'ping', n: minute }));
    }
    await w.clock.advance(1_000);
    expect(endOf(w, OWNER.sid, watch.id)).toBeUndefined();
    expect(daemon.asked[0]?.signal.aborted).toBe(false);
    expect(w.frames(OWNER.sid, 'api_res').length).toBeGreaterThan(1);
    source.end();
    await w.clock.advance(1_000);
    expect(codes(w, OWNER.sid)).toEqual({ [watch.id]: 'ok' });
    expect(relay.inFlight(OWNER.sid)).toBe(0);
  });
});

describe('a cancel and a close end the call in the daemon (S-h)', () => {
  it('api_cancel aborts its own call alone; an unknown id, or another session’s, does nothing', async () => {
    const { w, daemon, relay } = await setup();
    const mine = counterGet();
    const theirs = counterGet();
    relay.request(OWNER, mine);
    relay.request(OPERATOR, { ...theirs, id: mine.id });
    await w.clock.advance(10);
    relay.cancel(OWNER.sid, 'never-seen');
    relay.cancel('c'.repeat(32), mine.id);
    expect(daemon.asked.map((each) => each.signal.aborted)).toEqual([false, false]);
    relay.cancel(OWNER.sid, mine.id);
    await w.clock.advance(10);
    expect(daemon.asked.map((each) => each.signal.aborted)).toEqual([true, false]);
  });

  it('a closed tab stops a stream that is open', async () => {
    const { w, daemon, relay } = await setup();
    relay.request(OWNER, req('GET', '/v1/channel?name=app-counter'));
    await w.clock.advance(10);
    const source = new Source();
    daemon.asked[0]?.answer(source.response);
    await w.clock.advance(1_000);
    relay.closed(OWNER.sid, 'silence');
    await w.clock.advance(10);
    expect(daemon.asked[0]?.signal.aborted).toBe(true);
    expect(source.stopped).toBe(1);
    expect(relay.inFlight(OWNER.sid)).toBe(0);
  });

  it('a repeated id is made once', async () => {
    const { w, daemon, relay } = await setup();
    const once = counterGet();
    relay.request(OWNER, once);
    relay.request(OWNER, once);
    await w.clock.advance(10);
    daemon.asked[0]?.answer(answer(200, {}));
    await w.clock.advance(1_000);
    relay.request(OWNER, once);
    await w.clock.advance(10);
    expect(daemon.asked).toHaveLength(1);
  });
});

describe('the answers', () => {
  it('a held secret in an answer arrives redacted', async () => {
    const { w, daemon, relay } = await setup();
    const call = counterGet();
    relay.request(OWNER, call);
    await w.clock.advance(10);
    daemon.asked[0]?.answer(answer(200, { counters: [{ name: `x-${SECRET}`, value: 1 }] }));
    await w.clock.advance(1_000);
    const sent = JSON.stringify(w.frames(OWNER.sid));
    expect(sent).not.toContain(SECRET);
    expect(codes(w, OWNER.sid)).toEqual({ [call.id]: 'ok' });
  });

  it('a daemon that cannot be reached, or that throws, ends the call api_failed, and the sink never throws', async () => {
    const { w, daemon, relay } = await setup();
    const unreached = counterGet();
    relay.request(OWNER, unreached);
    await w.clock.advance(10);
    daemon.asked[0]?.fail(new Error('connect ECONNREFUSED'));
    await w.clock.advance(10);
    daemon.throwing = new Error('boom');
    const thrown = counterGet();
    expect(() => {
      relay.request(OPERATOR, thrown);
    }).not.toThrow();
    await w.clock.advance(10);
    expect(codes(w, OWNER.sid)).toEqual({ [unreached.id]: 'api_failed' });
    expect((endOf(w, OWNER.sid, unreached.id)?.['failure'] as Fields)['retryable']).toBe(true);
    expect(codes(w, OPERATOR.sid)).toEqual({ [thrown.id]: 'api_failed' });
    expect(relay.inFlight(OPERATOR.sid)).toBe(0);
    // Both are followed as calls that failed: each has its error line and its call line.
    expect(w.logger.entries.filter((entry) => entry.event === 'cloud.api_call_unreached')).toHaveLength(2);
  });

  it('a session id the store refuses is api_failed, and nothing is sent', async () => {
    const { w, daemon, relay } = await setup();
    w.open('not-hex', { role: 'owner', cal: OWNER.cal });
    const call = counterGet();
    expect(() => {
      relay.request({ sid: 'not-hex', role: 'owner', cal: OWNER.cal }, call);
    }).not.toThrow();
    await w.clock.advance(10);
    expect(daemon.asked).toEqual([]);
    expect(codes(w, 'not-hex')).toEqual({ [call.id]: 'api_failed' });
  });

  it('the channels’ off ends an open stream at once: ApiOut is built after the session is opened, so it is told (G4)', async () => {
    const { w, daemon, relay } = await setup();
    const watch = req('GET', '/v1/channel?name=app-counter');
    relay.request(OWNER, watch);
    await w.clock.advance(10);
    const source = new Source();
    daemon.asked[0]?.answer(source.response);
    await w.clock.advance(1_000);
    w.settings = w.settings === undefined ? undefined : { ...w.settings, mode: 'off' };
    await w.clock.advance(2_000);
    // No chunk came after the off: only ApiOut's watcher can have ended it.
    expect(source.stopped).toBe(1);
  });
});

describe('the relay’s own routes (T11)', () => {
  it('are answered by the route given, with the session, never by the daemon; none may be a relayed route', async () => {
    const seen: { sid: string; body: unknown }[] = [];
    const own = new Map<string, OwnRoute>([
      [
        'POST /v1/apps/direct',
        (call) => {
          seen.push({ sid: call.session.sid, body: call.body });
          return Promise.resolve(answer(200, { direct: true }));
        },
      ],
    ]);
    const { w, daemon, relay, issued } = await setup(own);
    const direct = req('POST', '/v1/apps/direct', { app: 'counter' });
    relay.request(OPERATOR, direct);
    await w.clock.advance(1_000);
    expect(daemon.asked).toEqual([]);
    expect(issued).toEqual([]);
    expect(seen).toEqual([{ sid: OPERATOR.sid, body: { app: 'counter' } }]);
    expect(codes(w, OPERATOR.sid)).toEqual({ [direct.id]: 'ok' });
    const taken = new Map<string, OwnRoute>([[`GET /v1/channel`, () => Promise.resolve(answer(200, {}))]]);
    await expect(setup(taken)).rejects.toThrow('relayed route');
  });
});

describe('a key is held in use only while a call runs under it (review 1, I1)', () => {
  /** Whether the store holds the key of `secret`: a lookup that counts no use, so the test moves no key's age. */
  const alive = (s: Setup, secret: string | undefined): boolean => s.keys.originOf(secret ?? '') !== undefined;

  /** Calls each of `slugs` once in `who`'s session and answers it: nothing runs under any key afterwards. */
  async function callEach(s: Setup, slugs: readonly string[], who = OWNER): Promise<void> {
    for (const slug of slugs) {
      s.relay.request(who, req('GET', `/v1/apps/${slug}/api/x`));
      await s.w.clock.advance(10);
      s.daemon.asked.at(-1)?.answer(answer(200, {}));
      await s.w.clock.advance(1_000);
    }
  }

  it('a session past its keys’ room is made the ninth application’s key, the one used longest ago ending, beside a second session', async () => {
    const s = await setup();
    await callEach(s, NINE.slice(0, 8));
    await callEach(s, ['app1'], OPERATOR);
    const first = s.daemon.asked[0]?.secret ?? '';
    await callEach(s, ['app9']);
    expect(Object.values(codes(s.w, OWNER.sid))).toEqual(NINE.map(() => 'ok'));
    expect(s.daemon.asked).toHaveLength(10);
    expect(alive(s, first)).toBe(false);
    expect(s.daemon.asked.slice(1).every((each) => alive(s, each.secret))).toBe(true);
    // The oldest application asks again: a key is made anew, not the ended one presented.
    await callEach(s, ['app1']);
    expect(s.daemon.asked.at(-1)?.secret).not.toBe(first);
    expect(s.keys.find(s.daemon.asked.at(-1)?.secret ?? '')?.slug).toBe('app1');
  });

  it('the application a stream runs under is never the one ended for room, and is free to end once the stream does', async () => {
    const s = await setup();
    s.relay.request(OWNER, req('GET', '/v1/apps/app1/api/changes'));
    await s.w.clock.advance(10);
    const stream = new Source();
    s.daemon.asked[0]?.answer(stream.response);
    await s.w.clock.advance(1_000);
    await callEach(s, NINE.slice(1, 8));
    await callEach(s, ['app9']);
    const [app1, app2] = s.daemon.asked;
    expect(alive(s, app1?.secret)).toBe(true);
    expect(app1?.signal.aborted).toBe(false);
    expect(alive(s, app2?.secret)).toBe(false);
    stream.end();
    await s.w.clock.advance(1_000);
    await callEach(s, ['app2']);
    expect(alive(s, app1?.secret)).toBe(false);
  });

  it('a cached key the store ended is made anew before its next call', async () => {
    const s = await setup();
    await callEach(s, ['counter']);
    const first = s.daemon.asked[0]?.secret ?? '';
    s.keys.endSession(OPERATOR.sid);
    s.keys.end(s.keys.find(first)?.id ?? '');
    await callEach(s, ['counter']);
    expect(s.issued).toHaveLength(2);
    expect(s.daemon.asked[1]?.secret).not.toBe(first);
  });
});

describe('an off, a cancel and a close reach the daemon’s call at once (review 1, I2)', () => {
  const off = (w: World): void => {
    w.settings = w.settings === undefined ? undefined : { ...w.settings, mode: 'off' };
  };
  const endedOf = (w: World): unknown[] =>
    w.logger.entries.filter((entry) => entry.event === 'cloud.api_call').map((entry) => entry.fields['ended']);

  it('a call waiting for its head is aborted at the off, its place freed, and its line says switch_off', async () => {
    const { w, daemon, relay } = await setup();
    relay.request(OWNER, req('POST', '/v1/apps/counter/api/counters', { name: 'n' }));
    relay.request(OPERATOR, counterGet());
    await w.clock.advance(10);
    off(w);
    await w.clock.advance(2_000);
    expect(daemon.asked.map((each) => each.signal.aborted)).toEqual([true, true]);
    expect([relay.inFlight(OWNER.sid), relay.inFlight(OPERATOR.sid)]).toEqual([0, 0]);
    expect(endedOf(w)).toEqual(['switch_off', 'switch_off']);
  });

  it('a stream at the off is aborted in the daemon, and its line says switch_off', async () => {
    const { w, daemon, relay } = await setup();
    relay.request(OWNER, req('GET', '/v1/channel?name=app-counter'));
    await w.clock.advance(10);
    const source = new Source();
    daemon.asked[0]?.answer(source.response);
    await w.clock.advance(1_000);
    off(w);
    await w.clock.advance(2_000);
    expect(daemon.asked[0]?.signal.aborted).toBe(true);
    expect(endedOf(w)).toEqual(['switch_off']);
  });

  it('ApiOut’s own end of a call (an answer too large) stops it in the daemon too, with its code', async () => {
    const { w, daemon, relay } = await setup();
    const call = counterGet();
    relay.request(OWNER, call);
    await w.clock.advance(10);
    const source = new Source('application/json');
    daemon.asked[0]?.answer(source.response);
    source.push('x'.repeat(2 * 1_048_576));
    await w.clock.advance(1_000);
    expect(codes(w, OWNER.sid)).toEqual({ [call.id]: 'too_large' });
    expect(daemon.asked[0]?.signal.aborted).toBe(true);
    expect(endedOf(w)).toEqual(['too_large']);
  });
});

describe('a call’s record holds no body (review 1, I5)', () => {
  it('nothing the relay keeps of a call in flight holds its body', async () => {
    const { w, relay } = await setup();
    relay.request(OWNER, req('POST', '/v1/apps/counter/api/counters', { name: 'body-held-5b21' }));
    await w.clock.advance(10);
    expect(relay.inFlight(OWNER.sid)).toBe(1);
    // The relay's own state, the daemon's fake left out: that holds what it was sent, as a daemon does.
    const kept = inspect((relay as unknown as { sessions: unknown }).sessions, { depth: Infinity, showHidden: true });
    expect(kept).not.toContain('body-held-5b21');
  });
});

describe('the place of a call, and a closed session (review 1, m1, m2, m3)', () => {
  it('an own route that never settles frees its place at a cancel and at the bound', async () => {
    let made = 0;
    const own = new Map<string, OwnRoute>([
      [
        'POST /v1/apps/direct',
        () => {
          made += 1;
          return new Promise<DaemonResponse>(() => undefined);
        },
      ],
    ]);
    const { w, relay } = await setup(own);
    const calls = Array.from({ length: SESSION_CALLS }, () => req('POST', '/v1/apps/direct', {}));
    calls.forEach((each) => {
      relay.request(OWNER, each);
    });
    await w.clock.advance(10);
    relay.cancel(OWNER.sid, calls[0]?.id ?? '');
    await w.clock.advance(10);
    expect(relay.inFlight(OWNER.sid)).toBe(SESSION_CALLS - 1);
    await w.clock.advance(API_CALL_BOUND_MS);
    expect(relay.inFlight(OWNER.sid)).toBe(0);
    relay.request(OWNER, req('POST', '/v1/apps/direct', {}));
    await w.clock.advance(10);
    expect(made).toBe(SESSION_CALLS + 1);
  });

  it('a request for a closed session is refused, its own routes too, and builds nothing again', async () => {
    let made = 0;
    const own = new Map<string, OwnRoute>([
      [
        'POST /v1/apps/direct',
        () => {
          made += 1;
          return Promise.resolve(answer(200, {}));
        },
      ],
    ]);
    const { w, daemon, relay, issued } = await setup(own);
    relay.closed(OWNER.sid, 'bye');
    relay.request(OWNER, req('POST', '/v1/apps/direct', {}));
    relay.request(OWNER, counterGet());
    await w.clock.advance(10);
    expect({ made, asked: daemon.asked.length, issued: issued.length }).toEqual({ made: 0, asked: 0, issued: 0 });
    expect(relay.inFlight(OWNER.sid)).toBe(0);
    expect(w.logger.entries.filter((entry) => entry.event === 'cloud.api_after_close')).toHaveLength(2);
    expect((relay as unknown as { sessions: Map<string, unknown> }).sessions.size).toBe(0);
  });

  it('a close ends the session’s keys though it never called, and though what follows throws', async () => {
    const { w, daemon, keys, relay } = await setup();
    const made = keys.issue({ ...OWNER, origin: null }, 'counter');
    relay.closed(OWNER.sid, 'bye');
    expect(made.ok && keys.originOf(made.secret)).toBeUndefined();
    // A logger that throws at the close's line: the keys are ended before it, and the close does not throw.
    relay.request(OPERATOR, counterGet());
    await w.clock.advance(10);
    const operator = daemon.asked[0]?.secret ?? '';
    expect(keys.originOf(operator)).toBeNull();
    w.logger.info = () => {
      throw new Error('the log is broken');
    };
    expect(() => {
      relay.closed(OPERATOR.sid, 'bye');
    }).not.toThrow();
    expect(keys.originOf(operator)).toBeUndefined();
    expect(daemon.asked[0]?.signal.aborted).toBe(true);
    // The aborted call's own end then meets the broken log too: it is caught and logged, never a loose rejection (R155).
    daemon.asked[0]?.fail(new Error('aborted'));
    await w.clock.advance(10);
    // One line from the close's own catch, one from the call's end.
    expect(w.logger.entries.filter((entry) => entry.event === 'cloud.api_relay_failed')).toHaveLength(2);
  });
});

describe('a fault at one line of the relay leaves nothing held (review 2)', () => {
  /** The world's logger, made to throw at `event` alone. */
  function breakAt(w: World, event: string): void {
    const info = w.logger.info.bind(w.logger);
    const error = w.logger.error.bind(w.logger);
    w.logger.info = (name, fields) => {
      if (name === event) throw new Error('the log is broken');
      info(name, fields);
    };
    w.logger.error = (name, fields) => {
      if (name === event) throw new Error('the log is broken');
      error(name, fields);
    };
  }

  it('a store that throws at the session’s end leaves no call running and no place held (N1)', async () => {
    const s = await setup();
    s.relay.request(OWNER, counterGet());
    s.relay.request(OWNER, req('GET', '/v1/apps/notes/api/notes'));
    await s.w.clock.advance(10);
    expect(s.relay.inFlight(OWNER.sid)).toBe(2);
    s.store.endSession = () => {
      throw new Error('the store is broken');
    };
    expect(() => {
      s.relay.closed(OWNER.sid, 'bye');
    }).not.toThrow();
    expect(s.daemon.asked.map((each) => each.signal.aborted)).toEqual([true, true]);
    expect(s.relay.inFlight(OWNER.sid)).toBe(0);
    expect(s.w.logger.entries.filter((entry) => entry.event === 'cloud.api_relay_failed')).toHaveLength(1);
  });

  it('the page is told of a daemon it cannot reach though the error line throws (N2)', async () => {
    const s = await setup();
    breakAt(s.w, 'cloud.api_call_unreached');
    const call = counterGet();
    s.relay.request(OWNER, call);
    await s.w.clock.advance(10);
    s.daemon.asked[0]?.fail(new Error('connect ECONNREFUSED'));
    await s.w.clock.advance(60_000);
    expect(codes(s.w, OWNER.sid)).toEqual({ [call.id]: 'api_failed' });
    expect(s.relay.inFlight(OWNER.sid)).toBe(0);
  });

  it('the sink does not throw when the line after a close throws (N3)', async () => {
    const s = await setup();
    s.relay.closed(OWNER.sid, 'bye');
    breakAt(s.w, 'cloud.api_after_close');
    expect(() => {
      s.relay.request(OWNER, counterGet());
    }).not.toThrow();
    expect(s.daemon.asked).toHaveLength(0);
  });

  it('a store that throws at a key’s check lets go of its hold: the key can still be ended for room (N4)', async () => {
    const s = await setup();
    const eight = ['counter', ...NINE.slice(0, 7)];
    for (const slug of eight) {
      s.relay.request(OWNER, req('GET', `/v1/apps/${slug}/api/x`));
      await s.w.clock.advance(10);
      s.daemon.asked.at(-1)?.answer(answer(200, {}));
      await s.w.clock.advance(1_000);
    }
    const counter = s.daemon.asked[0]?.secret ?? '';
    const { originOf } = s.store;
    s.store.originOf = () => {
      throw new Error('the store is broken');
    };
    const failing = counterGet();
    s.relay.request(OWNER, failing);
    await s.w.clock.advance(60_000);
    expect(codes(s.w, OWNER.sid)[failing.id]).toBe('api_failed');
    s.store.originOf = originOf;
    // The ninth application ends the one used longest ago, counter's, which is held by nothing now.
    s.relay.request(OWNER, req('GET', `/v1/apps/${NINE[7] ?? ''}/api/x`));
    await s.w.clock.advance(10);
    expect(s.daemon.asked).toHaveLength(9);
    expect(s.keys.originOf(counter)).toBeUndefined();
  });
});

describe('the log (S1)', () => {
  it('one line a call, with the route as its pattern: no body, key, query or path value', async () => {
    const { w, daemon, relay } = await setup();
    const body = { name: 'body-value-7f3a', note: SECRET };
    relay.request(OWNER, req('POST', '/v1/apps/counter/api/counters/path-value-91c2?q=query-value-5d1e', body));
    relay.request(OWNER, req('GET', '/v1/apps/notes/api/../../health?x=refused-value-2b'));
    relay.request(
      OWNER,
      req('POST', '/v1/conversations', { channel: 'app-counter', message: 'said-value-44', key: 'k' }),
    );
    // A name no application can have stands where the slug is: page text, never logged.
    relay.request(OWNER, req('GET', '/v1/apps/Slug-Value-6e0b/api/x'));
    // A call that fails, with values in its path and its query.
    relay.request(OWNER, req('GET', '/v1/apps/notes/api/notes/failed-path-3a9c?q=failed-query-70d4'));
    await w.clock.advance(10);
    daemon.asked[0]?.answer(answer(200, { echoed: 'answer-value-08' }));
    daemon.asked[1]?.fail(new Error(`daemon said ${SECRET}`));
    daemon.asked[2]?.fail(new Error('connect ECONNREFUSED'));
    await w.clock.advance(1_000);
    const secrets = daemon.asked.map((each) => each.secret);
    // Every line of the relay's calls, whatever its level.
    const lines = JSON.stringify(w.logger.entries.filter((entry) => entry.event.startsWith('cloud.api')));
    expect(w.logger.entries.filter((entry) => entry.event === 'cloud.api_call_unreached')).toHaveLength(2);
    [
      'body-value-7f3a',
      'path-value-91c2',
      'query-value-5d1e',
      'refused-value-2b',
      'said-value-44',
      'answer-value-08',
      'Slug-Value-6e0b',
      'failed-path-3a9c',
      'failed-query-70d4',
    ]
      .concat(secrets)
      .forEach((value) => {
        expect(lines).not.toContain(value);
      });
    const routes = w.logger.entries
      .filter((entry) => entry.event === 'cloud.api_call')
      .map((entry) => String(entry.fields['route']))
      .toSorted((a, b) => a.localeCompare(b));
    expect(routes).toEqual([
      'GET /v1/apps/<slug>/api/*',
      'GET /v1/apps/notes/api/*',
      'GET <refused>',
      'POST /v1/apps/counter/api/*',
      'POST /v1/conversations',
    ]);
  });
});

describe('the watch stream’s joiner (R184, R191)', () => {
  const delta = (over: Fields = {}): ApiEvent => ({
    type: 'model_delta',
    data: { handle: 'counter-1', call: 'c1', part: 'text', text: 'a', thread: 't', ...over },
  });

  it('is given to the live stream alone: its two waiting pieces leave as one, an API stream’s as two', async () => {
    const { w, daemon, relay } = await setup();
    const live = req('GET', '/v1/channel?name=app-counter');
    const api = req('GET', '/v1/apps/counter/api/changes');
    relay.request(OWNER, live);
    relay.request(OPERATOR, api);
    await w.clock.advance(10);
    const sources = [new Source(), new Source()];
    sources.forEach((source, i) => {
      daemon.asked[i]?.answer(source.response);
      const piece = (text: string): string =>
        sse({ type: 'model_delta', handle: 'counter-1', call: 'c1', part: 'text', text });
      source.push(piece('a') + piece('b'));
      source.end();
    });
    await w.clock.advance(60_000);
    const texts = (sid: string): string[] =>
      w
        .frames(sid, 'api_res')
        .flatMap((frame) => (frame['events'] as ApiEvent[] | undefined) ?? [])
        .map((each) => String((each.data as Fields)['text']));
    expect(texts(OWNER.sid)).toEqual(['ab']);
    expect(texts(OPERATOR.sid)).toEqual(['a', 'b']);
  });

  it('joins two pieces of one call, the first’s text then the second’s', () => {
    expect(joinPieces(delta(), delta({ text: 'b' }))).toEqual(delta({ text: 'ab' }));
  });

  it('joins no pieces of another call, agent, thread, part or form, nor any other event', () => {
    const apart: [ApiEvent, ApiEvent][] = [
      [delta(), delta({ call: 'c2' })],
      [delta(), delta({ handle: 'counter-2' })],
      [delta(), delta({ thread: 'u' })],
      [delta({ conversation: 'k1' }), delta({ conversation: 'k2' })],
      [delta(), delta({ part: 'thinking' })],
      [delta({ part: 'thinking' }), delta({ part: 'thinking' })],
      [delta({ call: '' }), delta({ call: '' })],
      [delta(), delta({ extra: 1 })],
      [
        { type: 'model_thought', data: delta().data },
        { type: 'model_thought', data: delta().data },
      ],
      [delta({ extra: { a: 1 } }), delta({ extra: { a: 1 } })],
      [delta(), { type: 'message', data: { text: 'b' } }],
      [
        { type: 'message', data: { text: 'a' } },
        { type: 'message', data: { text: 'b' } },
      ],
      [delta(), { type: 'model_delta', data: 'b' }],
    ];
    expect(apart.map(([a, b]) => joinPieces(a, b))).toEqual(apart.map(() => undefined));
  });
});

describe('LoopbackControl.callAs: the call as the daemon is asked it', () => {
  interface Heard {
    readonly method: string;
    readonly url: string;
    readonly headers: IncomingHttpHeaders;
    readonly body: string;
  }

  /** A loopback server that records each request and answers as `reply` says. */
  async function daemonOn(
    reply: (req: IncomingMessage, res: ServerResponse) => void,
    timers = new ManualSchedule(),
  ): Promise<{ heard: Heard[]; control: LoopbackControl; close: () => Promise<void> }> {
    const heard: Heard[] = [];
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk: Buffer) => {
        body += chunk.toString('utf8');
      });
      req.on('end', () => {
        heard.push({ method: String(req.method), url: String(req.url), headers: req.headers, body });
        reply(req, res);
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address() as AddressInfo;
    const control = new LoopbackControl({
      port: () => port,
      credential: 'relay-credential-9e1f',
      fetch,
      schedule: timers.schedule,
    });
    return {
      heard,
      control,
      close: () =>
        new Promise((resolve) => {
          server.closeAllConnections();
          server.close(() => {
            resolve();
          });
        }),
    };
  }

  async function textOf(response: DaemonResponse): Promise<string> {
    if (!('chunks' in response)) return response.text;
    let text = '';
    for await (const chunk of response.chunks) text += chunk;
    return text;
  }

  it('is sent with the session key as its bearer, never the relay’s credential, no Origin, its body as JSON and its after as last-event-id', async () => {
    const { heard, control, close } = await daemonOn((_req, res) => {
      res.writeHead(201, { 'content-type': 'application/json', 'x-made': 'yes' });
      res.end('{"ok":true}');
    });
    try {
      const posted = await control.callAs(
        'session-secret-3c7d',
        { method: 'POST', target: '/v1/apps/counter/api/counters?x=a%20b', body: { name: 'n' } },
        new AbortController().signal,
      );
      expect({ status: posted.status, type: posted.head['content-type'], made: posted.head['x-made'] }).toEqual({
        status: 201,
        type: 'application/json',
        made: 'yes',
      });
      expect(await textOf(posted)).toBe('{"ok":true}');
      const watched = await control.callAs(
        'session-secret-3c7d',
        { method: 'GET', target: '/v1/channel?name=app-counter', after: 'p.17' },
        new AbortController().signal,
      );
      await textOf(watched);
      expect(heard.map((each) => [each.method, each.url, each.body])).toEqual([
        ['POST', '/v1/apps/counter/api/counters?x=a%20b', '{"name":"n"}'],
        ['GET', '/v1/channel?name=app-counter', ''],
      ]);
      expect(heard.map((each) => each.headers.authorization)).toEqual([
        'Bearer session-secret-3c7d',
        'Bearer session-secret-3c7d',
      ]);
      expect(heard.map((each) => each.headers.origin)).toEqual([undefined, undefined]);
      expect(heard.map((each) => each.headers['content-type'])).toEqual(['application/json', undefined]);
      expect(heard.map((each) => each.headers['last-event-id'])).toEqual([undefined, 'p.17']);
    } finally {
      await close();
    }
  });

  /** The next chunk of a response's body, its reader kept open. */
  const next = async (reader: AsyncIterator<string>): Promise<string> => {
    const got = await reader.next();
    return got.done === true ? '' : got.value;
  };

  it('its bound, on the timer it is given, ends an answer whose body never ends, and never a stream once its head is in (review 1, I3)', async () => {
    const timers = new ManualSchedule();
    const { control, close } = await daemonOn((req, res) => {
      const stream = req.url?.startsWith('/v1/channel') === true;
      res.writeHead(200, { 'content-type': stream ? 'text/event-stream' : 'application/json' });
      res.write(stream ? sse({ type: 'ping', n: 1 }) : '{"partial":');
      if (stream)
        setTimeout(() => {
          res.write(sse({ type: 'ping', n: 2 }));
        }, 100);
    }, timers);
    try {
      const answered = await control.callAs(
        's',
        { method: 'GET', target: '/v1/apps/counter/api/x' },
        new AbortController().signal,
      );
      const streamed = await control.callAs(
        's',
        { method: 'GET', target: '/v1/channel?name=app-counter' },
        new AbortController().signal,
      );
      if (!('chunks' in answered) || !('chunks' in streamed)) throw new Error('callAs gives its body as chunks');
      const answer = answered.chunks[Symbol.asyncIterator]();
      const stream = streamed.chunks[Symbol.asyncIterator]();
      expect(await next(answer)).toBe('{"partial":');
      expect(await next(stream)).toContain('"n":1');
      expect(timers.pending()).toEqual([60_000]);
      timers.fire(60_000);
      await expect(answer.next()).rejects.toThrow();
      expect(await next(stream)).toContain('"n":2');
      if ('stop' in streamed) streamed.stop();
    } finally {
      await close();
    }
  });

  it('a character split across two writes arrives whole (review 1, I3)', async () => {
    const { control, close } = await daemonOn((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      const bytes = Buffer.from('"é"', 'utf8');
      res.write(bytes.subarray(0, 2));
      setTimeout(() => {
        res.end(bytes.subarray(2));
      }, 50);
    });
    try {
      const answered = await control.callAs(
        's',
        { method: 'GET', target: '/v1/apps/counter/api/x' },
        new AbortController().signal,
      );
      expect(await textOf(answered)).toBe('"é"');
    } finally {
      await close();
    }
  });

  it('a redirect is returned as it came, never followed (review 1, I3)', async () => {
    const { heard, control, close } = await daemonOn((_req, res) => {
      res.writeHead(302, { location: '/v1/health' });
      res.end();
    });
    try {
      const answered = await control.callAs(
        's',
        { method: 'GET', target: '/v1/apps/counter/api/x' },
        new AbortController().signal,
      );
      await textOf(answered);
      expect({ status: answered.status, location: answered.head['location'] }).toEqual({
        status: 302,
        location: '/v1/health',
      });
      expect(heard.map((each) => each.url)).toEqual(['/v1/apps/counter/api/x']);
    } finally {
      await close();
    }
  });

  it('throws for a route the relay does not carry, before anything is sent', async () => {
    const { heard, control, close } = await daemonOn((_req, res) => {
      res.end();
    });
    try {
      const refused: RelayCall[] = [
        { method: 'GET', target: '/v1/health' },
        { method: 'GET', target: '/v1/apps/counter/api/../../health' },
        { method: 'POST', target: '/v1/apps/key' },
        { method: 'GET', target: '//elsewhere/v1/channel' },
      ];
      const thrown = await Promise.all(
        refused.map((call) =>
          control.callAs('s', call, new AbortController().signal).then(
            () => 'sent',
            (error: unknown) => String(error),
          ),
        ),
      );
      expect(thrown.every((each) => each.includes('not sent to a route the relay does not carry'))).toBe(true);
      expect(heard).toEqual([]);
    } finally {
      await close();
    }
  });

  it('a stream is read as it arrives, and its stop, or the signal, ends it in the daemon', async () => {
    const closed: string[] = [];
    const { control, close } = await daemonOn((req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(sse({ type: 'ping', n: 1 }));
      req.socket.on('close', () => {
        closed.push(String(req.url));
      });
    });
    try {
      const stopped = await control.callAs(
        's',
        { method: 'GET', target: '/v1/channel?name=app-a' },
        new AbortController().signal,
      );
      const aborted = new AbortController();
      const signalled = await control.callAs('s', { method: 'GET', target: '/v1/channel?name=app-b' }, aborted.signal);
      // The first chunk of each, read with the reader kept open: only the stop and the signal end them.
      const first = async (response: DaemonResponse): Promise<unknown> =>
        'chunks' in response ? (await response.chunks[Symbol.asyncIterator]().next()).value : response.text;
      expect(await first(stopped)).toContain('"n":1');
      expect(await first(signalled)).toContain('"n":1');
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(closed).toEqual([]);
      if ('stop' in stopped) stopped.stop();
      aborted.abort();
      await vi.waitFor(() => {
        expect(closed.toSorted((a, b) => a.localeCompare(b))).toEqual([
          '/v1/channel?name=app-a',
          '/v1/channel?name=app-b',
        ]);
      });
      expect(signalled.status).toBe(200);
    } finally {
      await close();
    }
  });
});

describe("the website's input turned off with calls in flight (R183, R237)", () => {
  const MAY_HAVE_RUN = {
    code: 'input_off',
    message: "The website's input was turned off while the call ran: what it asked may already have been done.",
    retryable: false,
  };

  it("ends every call in flight that is not a GET, the owner's and a shared person's, aborted in the daemon and told it may have run; a GET goes on", async () => {
    const { w, daemon, relay } = await setup();
    const write = req('PATCH', '/v1/apps/counter/api/counters/c1', { add: 1 });
    const start = req('POST', '/v1/apps/run', { app: 'counter' });
    const read = counterGet();
    relay.request(OWNER, write);
    relay.request(OPERATOR, start);
    relay.request(OWNER, read);
    await w.clock.advance(0);
    expect(daemon.asked).toHaveLength(3);
    relay.cutWrites(MAY_HAVE_RUN);
    await w.clock.advance(0);
    expect(daemon.asked.map((each) => each.signal.aborted)).toEqual([true, true, false]);
    expect([endOf(w, OWNER.sid, write.id), endOf(w, OPERATOR.sid, start.id)]).toEqual([
      { k: 'api_end', id: write.id, count: 0, failure: MAY_HAVE_RUN },
      { k: 'api_end', id: start.id, count: 0, failure: MAY_HAVE_RUN },
    ]);
    expect(endOf(w, OWNER.sid, read.id)).toBeUndefined();
    present(daemon.asked[2], 'the GET').answer(answer(200, []));
    await w.clock.advance(0);
    expect(codes(w, OWNER.sid)).toEqual({ [write.id]: 'input_off', [read.id]: 'ok' });
  });

  it('refuses a call it is handed to refuse through the session’s own ApiOut, asking nothing of the daemon and making no key', async () => {
    const { w, daemon, relay, issued } = await setup();
    const write = req('POST', '/v1/apps/counter/api/counters', { name: 'x' });
    relay.refuse(OPERATOR, write, MAY_HAVE_RUN);
    relay.refuse(OPERATOR, write, MAY_HAVE_RUN);
    await w.clock.advance(0);
    expect([daemon.asked, issued]).toEqual([[], []]);
    expect(w.frames(OPERATOR.sid, 'api_end')).toEqual([
      { k: 'api_end', id: write.id, count: 0, failure: MAY_HAVE_RUN },
    ]);
  });
});

describe('the gate in front of the calls (T9; R220, the second review’s N-2)', () => {
  it('ends a call the access refuses with an end the page reads, asks the daemon nothing and makes no key; hands on what it lets through', async () => {
    const { w, daemon, relay, issued } = await setup();
    const gate = accessGated(w.relay, relay);
    w.settings = { ...present(w.settings, 'the settings'), mode: 'watch' };
    await w.clock.advance(MODE_TICK_MS);
    const write = req('POST', '/v1/apps/counter/api/counters', { name: 'x' });
    const read = counterGet();
    gate.request(OPERATOR, write);
    gate.request(OPERATOR, read);
    await w.clock.advance(0);
    expect(codes(w, OPERATOR.sid)).toEqual({ [write.id]: 'input_off' });
    expect(daemon.asked.map((each) => each.call.method)).toEqual(['GET']);
    expect(issued.map((each) => each.sid)).toEqual([OPERATOR.sid]);
  });
});

describe('the gate and the direct path’s hand-over (T11; T9’s report: the hand-over is a read)', () => {
  /** A hand-over route that answers each ask it is given, and counts them. */
  function handOverStub(): { readonly asked: string[]; readonly own: ReadonlyMap<string, OwnRoute> } {
    const asked: string[] = [];
    return {
      asked,
      own: new Map<string, OwnRoute>([
        [
          'POST /v1/apps/direct',
          (call) => {
            asked.push(call.session.sid);
            return Promise.resolve(answer(200, { port: 1 }));
          },
        ],
      ]),
    };
  }

  it('lets the hand-over through under watch, for the owner and a shared person, while a write is input_off', async () => {
    const stub = handOverStub();
    const { w, relay } = await setup(stub.own);
    const gate = accessGated(w.relay, relay);
    w.settings = { ...present(w.settings, 'the settings'), mode: 'watch' };
    await w.clock.advance(MODE_TICK_MS);
    const mine = req('POST', '/v1/apps/direct', { app: 'counter' });
    const theirs = req('POST', '/v1/apps/direct?again=1', { app: 'counter' });
    const write = req('POST', '/v1/apps/counter/api/counters', { name: 'x' });
    gate.request(OWNER, mine);
    gate.request(OPERATOR, theirs);
    gate.request(OPERATOR, write);
    await w.clock.advance(0);
    expect(stub.asked).toEqual([OWNER.sid, OPERATOR.sid]);
    expect([codes(w, OWNER.sid), codes(w, OPERATOR.sid)]).toEqual([
      { [mine.id]: 'ok' },
      { [theirs.id]: 'ok', [write.id]: 'input_off' },
    ]);
  });

  it('refuses the hand-over switch_off while the access is off, and never asks the route', async () => {
    const stub = handOverStub();
    const { w, relay } = await setup(stub.own);
    const gate = accessGated(w.relay, relay);
    w.settings = { ...present(w.settings, 'the settings'), mode: 'off' };
    await w.clock.advance(MODE_TICK_MS);
    const asked = req('POST', '/v1/apps/direct', { app: 'counter' });
    gate.request(OWNER, asked);
    await w.clock.advance(0);
    expect(stub.asked).toEqual([]);
    expect(codes(w, OWNER.sid)).toEqual({ [asked.id]: 'switch_off' });
  });

  it('decides as a read only the hand-over’s own path: a POST to a path beside it is still a write under watch', async () => {
    const stub = handOverStub();
    const { w, relay } = await setup(stub.own);
    const gate = accessGated(w.relay, relay);
    w.settings = { ...present(w.settings, 'the settings'), mode: 'watch' };
    await w.clock.advance(MODE_TICK_MS);
    const beside = ['/v1/apps/direct/', '/v1/apps/directs', '/v1/apps/x/../direct'].map((target) =>
      req('POST', target, { app: 'counter' }),
    );
    beside.forEach((each) => {
      gate.request(OWNER, each);
    });
    await w.clock.advance(0);
    expect(stub.asked).toEqual([]);
    expect(codes(w, OWNER.sid)).toEqual(Object.fromEntries(beside.map((each) => [each.id, 'input_off'])));
  });
});
