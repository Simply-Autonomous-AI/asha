// A stream of an application's page, end to end over the real server with a fake agent on its own stream (docs/plans/chat.md,
// step 8; design 5.6, 5.10, 5.11; R10, R13, R29, R31, R36, R37): a stream operation answers the page 200 `text/event-stream` as
// soon as the agent is sent its `api_call` — the page's `last-event-id` as `after`, unchanged — and writes each event, each
// `reset` and one last `end` frame (with design 5.11's failure when it did not end well), in the harness's one SSE format with
// its heartbeat; everything checked before that, a third stream of a page among it, is an ordinary 5.11 answer and sends the
// agent nothing, and R31's `unknown_operation` for a stream is gone. The agent's batches are posted to
// `/agent/v1/api/<id>/events`, taken only from the agent the id was given to while the stream is open (404, the same body
// for each other case), read to 65,536 bytes (413 past it), checked whole, and a bad one ends the stream and is answered 400.
// Each way a stream ends — the agent's end, its failure instead of a stream, the page's hang-up, its key's end, the agent
// leaving or being replaced, the daemon's stop, a bad batch, an event too large, a post too long, a page that does not read —
// ends it once, with its last frame, and leaves no id, timer, listener or count. A stream has no time limit: with the clock at
// 301,000 ms and thirty heartbeats it is open, and the server's own timeout of a quiet socket does not end it. A slow page, over
// a real socket that does not read, is ended with the agent told and another page is given every line meanwhile; after its
// last frame its connection has 5,000 ms to take what is left and is then cut (R39), its place in the counts of 2 and 64 held
// until the connection is gone and given back once, however the stream ended (the agent's end or answer, a bad batch, the
// key's end, the agent leaving or replaced), six cycles of it leave no socket, a page that does read is given its last frame,
// not cut, and its place back at once, so 20 streams one after the other are all admitted; no heartbeat is written while the socket needs a drain. A stream ending, however it ends, never
// cancels a call of its page or of another. Two users of
// one application at once are given each their own lines. A stream logs one line when it opens and one when it ends, and no
// event, position, user or query value in either. An operation that is no stream is answered as before. A refusal before a
// stream carries the header `asha-failure: 1`, and the stream's own 200 does not (chat step 9, R40).
// A stream opened while its agent's document is still being asked for waits for it, as a call does (R163), and opens, or is refused, as the
// document is checked or refused.

import { EventEmitter } from 'node:events';
import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { PassThrough } from 'node:stream';

import { describe, expect, it, vi } from 'vitest';

import { answerApiEvents, serveApiCall } from '../../src/daemon/apps/api-route.js';
import { present } from '../../src/shared/assert-present.js';
import { byCodeUnit } from '../../src/shared/order.js';
import type { AgentStreamEvent, ApiCallEvent } from '../../src/shared/protocol.js';
import { SseDecoder } from '../../src/shared/sse.js';
import { counterDocument } from '../helpers/api-documents.js';
import {
  AGENT_TOKEN,
  COUNTER,
  OTHER_AGENT_TOKEN,
  START,
  failureOf,
  json,
  opened,
  world,
  type Agent,
  type World,
} from '../helpers/api-route-world.js';

const CHANGES = '/v1/apps/chat/api/changes';
const EVENT_MAX = 16_384;
const POST_MAX = 65_536;
const HEARTBEAT_MS = 10_000;
const AT_301_SECONDS = 301_000;
/** How long a test waits to be sure that something that should not happen has not: a loopback's turn, many times over. */
const QUIET_MS = 100;

/** The codes of design 5.11 that only the daemon may give: an agent that answers a stream with one is `api_failed` to the page (R43). */
const DAEMON_ONLY_CODES = [
  'unauthenticated',
  'forbidden',
  'unknown_app',
  'not_running',
  'no_api',
  'agent_left',
  'switch_off',
  'input_off',
] as const;

/** What a stream's frames are, as the page reads them (R36). */
type Frame =
  | { readonly type: 'event'; readonly at: string; readonly event: unknown }
  | { readonly type: 'reset'; readonly at: string }
  | {
      readonly type: 'end';
      readonly failure?: { readonly code: string; readonly message: string; readonly retryable: boolean };
    };

/** One page reading a stream over a socket of its own, which it can stop reading from. */
interface Reading {
  readonly status: number;
  readonly contentType: string | undefined;
  readonly cacheControl: string | undefined;
  /** Everything read so far, as text. */
  text(): string;
  /** The frames read so far, the heartbeat left out. */
  frames(): Frame[];
  /** Settles when the response ended or its socket went. */
  readonly finished: Promise<void>;
  /** Stops reading: the socket's window fills, and what the server writes is buffered. */
  pause(): void;
  resume(): void;
  /** The page goes away. */
  hangUp(): void;
}

/** The page opens a stream (or any GET) as `bearer` on a connection of its own, and reads it. */
function page(
  w: World,
  bearer: string,
  options: { readonly path?: string; readonly headers?: Record<string, string> } = {},
): Promise<Reading> {
  const url = new URL(w.h.base);
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      host: url.hostname,
      port: Number(url.port),
      path: options.path ?? CHANGES,
      // A connection of its own: not one the pool keeps, which a server's timeout set later would not reach.
      agent: false,
      headers: { authorization: `Bearer ${bearer}`, ...options.headers },
    });
    opened.push(() => {
      request.destroy();
    });
    request.on('error', reject);
    request.on('response', (incoming: IncomingMessage) => {
      let text = '';
      const finished = new Promise<void>((done) => {
        incoming.on('end', done);
        incoming.on('close', done);
        incoming.on('error', done);
      });
      incoming.setEncoding('utf8');
      incoming.on('data', (chunk: string) => {
        text += chunk;
      });
      resolve({
        status: incoming.statusCode ?? 0,
        contentType: incoming.headers['content-type'],
        cacheControl: incoming.headers['cache-control'],
        text: () => text,
        frames: () => new SseDecoder().push(text) as Frame[],
        finished,
        pause: () => {
          incoming.pause();
        },
        resume: () => {
          incoming.resume();
        },
        hangUp: () => {
          request.destroy();
        },
      });
    });
    request.end();
  });
}

/** A stream opened, its `api_call` read from the agent: the page and the id the agent was given. */
async function stream(
  w: World,
  agent: Agent,
  bearer = w.key.secret,
  headers?: Record<string, string>,
): Promise<{ readonly reading: Reading; readonly call: ApiCallEvent }> {
  const reading = await page(w, bearer, headers === undefined ? {} : { headers });
  expect(reading.status).toBe(200);
  return { reading, call: await agent.call() };
}

/** What the agent is sent from here on, read as it comes; `stop` closes its stream and settles once what came is all in. */
function collect(agent: Agent): { readonly events: AgentStreamEvent[]; stop(): Promise<void> } {
  const events: AgentStreamEvent[] = [];
  const reading = (async (): Promise<void> => {
    for (let event = await agent.next(); event !== undefined; event = await agent.next()) events.push(event);
  })();
  return {
    events,
    stop: async () => {
      agent.close();
      await reading;
    },
  };
}

/** An event of `bytes` bytes of JSON: a string of that many bytes less its two quotes. */
const eventOf = (bytes: number): string => 'x'.repeat(bytes - 2);

/** Nothing of any stream, call, timer or listener is left, once the server has seen what ended it. */
async function expectNothingLeft(w: World): Promise<void> {
  await vi.waitFor(() => {
    expect(w.calls.openStreams()).toBe(0);
    expect(w.calls.drainingStreams()).toBe(0);
    expect(w.calls.counts().calls).toBe(0);
    expect(w.listeners()).toBe(0);
    expect(w.waiting()).toBe(0);
  });
}

/** The sockets the server holds open now: the agents' and the pages', each a connection of its own. */
const connections = (w: World): Promise<number> =>
  new Promise((resolve, reject) => {
    w.h.server.getConnections((error, count) => {
      if (error === null) resolve(count);
      else reject(error);
    });
  });

/**
 * Posts batches of 48,000 bytes at the stream `id` of a page that does not read, until the daemon has ended it: the socket
 * and then the daemon's buffer for it fill, and the post that finds the stream gone is answered 404.
 */
async function floodUntilGone(agent: Agent, id: string): Promise<void> {
  let status = 200;
  let posts = 0;
  while (status === 200) {
    expect(posts).toBeLessThan(400);
    const events = Array.from({ length: 3 }, (_, n) => ({
      at: `s${String(posts)}.${String(n)}`,
      event: eventOf(16_000),
    }));
    status = (await agent.postEvents(id, { events })).status;
    posts += 1;
  }
  expect(status).toBe(404);
}

/** A stream whose page has stopped reading and fell behind: ended by the daemon, its connection open. */
async function fellBehind(w: World, agent: Agent, bearer = w.key.secret): ReturnType<typeof stream> {
  const opened = await stream(w, agent, bearer);
  opened.reading.pause();
  await floodUntilGone(agent, opened.call.id);
  return opened;
}

/**
 * The sockets the server holds open once the agent's own posts have a connection of theirs (the client's pool opens it
 * with the first): what a page's connection is added to, and taken from.
 */
async function baseConnections(w: World, agent: Agent): Promise<number> {
  expect((await agent.postEvents('no-such-id', { events: [], end: true })).status).toBe(404);
  return connections(w);
}

/** The timers of the drain after a stream's last frame (R39), waiting. */
const DRAIN_MS = 5_000;
const draining = (w: World): number =>
  w.timers.filter((timer) => timer.ms === DRAIN_MS && !timer.cancelled && !timer.ran).length;

/** What the server logged as `event`. */
const logged = (w: World, event: string): Record<string, unknown>[] =>
  w.h.logger.entries.filter((entry) => entry.event === event).map((entry) => entry.fields);

describe('a stream, as its page sees it', () => {
  it('is answered 200 text/event-stream at once, with the agent sent the call and the position as given, then each frame and the end', async () => {
    const w = await world({ heartbeatMs: HEARTBEAT_MS });
    try {
      const agent = await w.serve();
      const { reading, call } = await stream(w, agent, w.key.secret, { 'last-event-id': 'feed-7.41' });
      // Before the agent has sent anything.
      expect(reading.status).toBe(200);
      expect(reading.contentType).toBe('text/event-stream');
      expect(reading.cacheControl).toBe('no-store');
      expect(call).toEqual({
        type: 'api_call',
        id: call.id,
        operation: 'watchCounters',
        user: 'olga',
        params: {},
        query: {},
        after: 'feed-7.41',
        deadlineMs: 15_000,
      });
      const created = { kind: 'created', id: 'c1' };
      expect(
        (
          await agent.postEvents(call.id, {
            events: [
              { at: 'feed-7.42', event: created },
              { at: 'feed-8.1', reset: true },
              { at: 'feed-8.2', event: { kind: 'changed', id: 'c1' } },
            ],
          })
        ).status,
      ).toBe(200);
      await vi.waitFor(() => {
        expect(reading.frames()).toHaveLength(3);
      });
      expect(reading.frames()).toEqual([
        { type: 'event', at: 'feed-7.42', event: created },
        { type: 'reset', at: 'feed-8.1' },
        { type: 'event', at: 'feed-8.2', event: { kind: 'changed', id: 'c1' } },
      ]);
      // The agent's own end: one last frame with no failure, and the response ends.
      expect((await agent.postEvents(call.id, { events: [], end: true })).status).toBe(200);
      await reading.finished;
      expect(reading.frames().at(-1)).toEqual({ type: 'end' });
      expect(reading.text()).toMatch(/event: end\ndata: \{"type":"end"\}\n\n$/);
      await expectNothingLeft(w);
    } finally {
      await w.close();
    }
  });

  it('sends the agent no position when the page gave none, and refuses a position that is none, before any stream', async () => {
    const w = await world();
    try {
      const agent = await w.serve();
      const first = await stream(w, agent);
      expect(Object.hasOwn(first.call, 'after')).toBe(false);
      first.reading.hangUp();
      // 128 characters, spaces and all, is as good as any.
      const long = `a b ${'~'.repeat(124)}`;
      const second = await stream(w, agent, w.key.secret, { 'last-event-id': long });
      expect(second.call.after).toBe(long);
      second.reading.hangUp();
      await expectNothingLeft(w);
      const before = w.calls.openStreams();
      for (const bad of ['', 'p'.repeat(129), 'café']) {
        const refused = await failureOf(await w.page(CHANGES, w.key.secret, { headers: { 'last-event-id': bad } }));
        expect(refused.status).toBe(400);
        expect(refused.body).toMatchObject({ code: 'bad_request', retryable: false });
        expect(JSON.stringify(refused.body)).not.toContain('caf');
      }
      // Nothing was sent to the agent for any of them, and nothing is left.
      expect(w.calls.openStreams()).toBe(before);
      const sent = collect(agent);
      await new Promise((resolve) => setTimeout(resolve, QUIET_MS));
      await sent.stop();
      expect(sent.events.filter((event) => event.type === 'api_call')).toEqual([]);
    } finally {
      await w.close();
    }
  });

  it('answers what is checked before the stream as any call is: an ordinary 5.11 answer, the agent sent nothing', async () => {
    const w = await world();
    try {
      // No team: not_running. A wrong key: 401. R31's unknown_operation for a stream is gone: only a wrong method is.
      expect((await failureOf(await w.page(CHANGES, w.key.secret))).body).toMatchObject({ code: 'not_running' });
      const agent = await w.serve();
      expect(await failureOf(await w.page(CHANGES, 'f'.repeat(64)))).toMatchObject({ status: 401 });
      expect(await failureOf(await w.page(CHANGES, w.key.secret, json({})))).toMatchObject({
        status: 404,
        body: { code: 'unknown_operation' },
      });
      expect(await failureOf(await w.page(`${CHANGES}?x=1`, w.key.secret))).toEqual({
        status: 400,
        body: { code: 'bad_request', message: '/query/x: unknown field', retryable: false },
      });
      // A third stream of one page: busy, an ordinary answer, as a ninth call is. Another page's is served.
      const held = [await stream(w, agent), await stream(w, agent)];
      const third = await w.page(CHANGES, w.key.secret);
      expect(third.status).toBe(429);
      expect(third.headers.get('content-type')).toBe('application/json');
      expect(await third.json()).toEqual({
        code: 'busy',
        message: 'this page has 2 streams open already',
        retryable: true,
      });
      const mona = w.issue('mona');
      const other = await stream(w, agent, mona.secret);
      expect(other.reading.status).toBe(200);
      // One of the first two ends, and its place is free.
      held[0]?.reading.hangUp();
      await vi.waitFor(() => {
        expect(w.calls.openStreams()).toBe(2);
      });
      const again = await stream(w, agent);
      expect(again.reading.status).toBe(200);
      // Each refusal before a stream logged the line of a call, the guard's own 401 apart (it is no call yet).
      expect(logged(w, 'api.call').map((fields) => fields['status'])).toEqual([409, 404, 400, 429]);
    } finally {
      await w.close();
    }
  });

  it('is not held up by calls, and holds none up: a call is answered beside two streams, with the clock and the 15 s of a call as before', async () => {
    const w = await world();
    try {
      const agent = await w.serve();
      await stream(w, agent);
      await stream(w, agent);
      const pending = w.page('/v1/apps/chat/api/counters', w.key.secret, json({ name: 'beans' }));
      const sent = await agent.call();
      expect(sent.operation).toBe('createCounter');
      expect(w.calls.counts().calls).toBe(1);
      expect(w.calls.openStreams()).toBe(2);
      // Its 15,000 ms is the call's, and the streams have none: the only timer for the call is its own.
      expect(w.timers.filter((timer) => timer.ms === 15_000 && !timer.cancelled && !timer.ran)).toHaveLength(1);
      expect((await agent.post(sent.id, { status: 200, body: { id: 'c1', name: 'beans', count: 0 } })).status).toBe(
        200,
      );
      expect((await failureOf(await pending)).status).toBe(200);
      expect(w.calls.openStreams()).toBe(2);
    } finally {
      await w.close();
    }
  });
});

describe('every way a stream ends, over the wire', () => {
  /** What each way does, and what the page's last frame, the log and the agent's `api_cancel` say of it. */
  const WAYS: readonly {
    readonly name: string;
    readonly end: (w: World, agent: Agent, id: string) => Promise<void>;
    /** The failure's code in the page's last frame: undefined for an end with none, the string `no frame` for a page that is gone. */
    readonly frame: string | undefined;
    readonly ended: string;
    readonly cancelled: boolean;
    /** Whether it ends every stream of the agent, the other page's with it, and not this one alone. */
    readonly all: boolean;
  }[] = [
    {
      name: "the agent's end",
      end: async (_w, agent, id) => {
        expect((await agent.postEvents(id, { events: [], end: true })).status).toBe(200);
      },
      frame: undefined,
      ended: 'container',
      cancelled: false,
      all: false,
    },
    {
      name: 'the agent answering the id with a failure, as a stream that never began',
      end: async (_w, agent, id) => {
        expect(
          (
            await agent.post(id, {
              status: 404,
              body: { code: 'not_found', message: 'no such chat', retryable: false },
            })
          ).status,
        ).toBe(200);
      },
      frame: 'not_found',
      ended: 'not_found',
      cancelled: false,
      all: false,
    },
    ...DAEMON_ONLY_CODES.map((code) => ({
      name: `the agent answering the id with ${code}, a code of the daemon's alone, which the page is told as api_failed (R43)`,
      end: async (_w: World, agent: Agent, id: string) => {
        expect(
          (
            await agent.post(id, {
              status: 401,
              body: { code, message: 'the agent says so', retryable: true, retryAfterMs: 1_000 },
            })
          ).status,
        ).toBe(200);
      },
      frame: 'api_failed',
      ended: 'api_failed',
      cancelled: false,
      all: false,
    })),
    {
      name: "the page's hang-up",
      end: () => Promise.resolve(),
      frame: 'no frame',
      ended: 'hang_up',
      cancelled: true,
      all: false,
    },
    {
      name: "the page's key ending",
      end: (w) => {
        w.keys.end(w.key.key.id);
        return Promise.resolve();
      },
      frame: 'unauthenticated',
      ended: 'key_ended',
      cancelled: true,
      all: false,
    },
    {
      name: 'the agent leaving',
      end: (_w, agent) => {
        agent.close();
        return Promise.resolve();
      },
      frame: 'agent_left',
      ended: 'agent_left',
      cancelled: false,
      all: true,
    },
    {
      name: 'another agent taking the application over',
      end: async (w) => {
        await w.serve(OTHER_AGENT_TOKEN);
      },
      frame: 'agent_left',
      ended: 'agent_left',
      cancelled: true,
      all: true,
    },
    {
      name: "the daemon's stop",
      end: (w) => {
        w.calls.stop();
        return Promise.resolve();
      },
      frame: 'not_running',
      ended: 'not_running',
      cancelled: true,
      all: true,
    },
    {
      name: 'a batch with a bad line',
      end: async (_w, agent, id) => {
        expect((await agent.postEvents(id, { events: [{ at: '', event: 1 }] })).status).toBe(400);
      },
      frame: 'api_failed',
      ended: 'api_failed',
      cancelled: true,
      all: false,
    },
    {
      name: 'an event of 16,385 bytes',
      end: async (_w, agent, id) => {
        expect((await agent.postEvents(id, { events: [{ at: 'a', event: eventOf(EVENT_MAX + 1) }] })).status).toBe(400);
      },
      frame: 'too_large',
      ended: 'too_large',
      cancelled: true,
      all: false,
    },
    {
      name: 'a post longer than a batch may be',
      end: async (_w, agent, id) => {
        const long = JSON.stringify({ events: [{ at: 'a', event: eventOf(POST_MAX) }] });
        const response = await agent.postEventsText(id, long);
        expect(response.status).toBe(413);
        expect(response.headers.get('connection')).toBe('close');
      },
      frame: 'too_large',
      ended: 'too_large',
      cancelled: true,
      all: false,
    },
    {
      name: 'a post that is no JSON',
      end: async (_w, agent, id) => {
        expect((await agent.postEventsText(id, '{"events":')).status).toBe(400);
      },
      frame: 'api_failed',
      ended: 'api_failed',
      cancelled: true,
      all: false,
    },
    {
      name: 'a post that is no UTF-8',
      end: async (w, _agent, id) => {
        const response = await fetch(`${w.h.base}/agent/v1/api/${id}/events`, {
          method: 'POST',
          headers: { authorization: `Bearer ${AGENT_TOKEN}` },
          body: new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]),
        });
        expect(response.status).toBe(400);
      },
      frame: 'api_failed',
      ended: 'api_failed',
      cancelled: true,
      all: false,
    },
  ];

  it.each(WAYS)('ends it once, for $name, and leaves no id, timer, listener or count', async (way) => {
    const w = await world({ heartbeatMs: HEARTBEAT_MS });
    try {
      const agent = await w.serve();
      const beside = await stream(w, agent, w.issue('mona').secret);
      const { reading, call } = await stream(w, agent);
      const sent = collect(agent);
      if (way.ended === 'hang_up') reading.hangUp();
      else await way.end(w, agent, call.id);
      await reading.finished;
      const frames = reading.frames();
      const ends = frames.filter((frame) => frame.type === 'end');
      if (way.frame === 'no frame') {
        expect(ends).toEqual([]);
      } else {
        // Exactly one last frame, with the failure it ended with, the page's response ended after it.
        expect(ends).toHaveLength(1);
        expect(frames.at(-1)).toBe(ends[0]);
        expect(ends[0] !== undefined && 'failure' in ends[0] ? ends[0].failure?.code : undefined).toBe(way.frame);
      }
      // One line says how each stream ended, and the other page's stream is ended only by a way that ends them all.
      await vi.waitFor(() => {
        expect(logged(w, 'api.stream_end')).toHaveLength(way.all ? 2 : 1);
      });
      for (const line of logged(w, 'api.stream_end'))
        expect(line).toMatchObject({ application: 'chat', operation: 'watchCounters', ended: way.ended });
      // The other page's frame comes on a socket of its own, in no order of ours: waited for, not read at once.
      const besideEnds = (): Frame[] => beside.reading.frames().filter((frame) => frame.type === 'end');
      if (way.all) {
        await vi.waitFor(() => {
          expect(besideEnds()).toHaveLength(1);
        });
      } else {
        expect(besideEnds()).toHaveLength(0);
      }
      // The agent was sent `api_cancel` for it, or not, as the way says.
      if (way.cancelled) {
        await vi.waitFor(() => {
          expect(sent.events.some((event) => event.type === 'api_cancel' && event.id === call.id)).toBe(true);
        });
      } else {
        await new Promise((resolve) => setTimeout(resolve, QUIET_MS));
        expect(sent.events.some((event) => event.type === 'api_cancel' && event.id === call.id)).toBe(false);
      }
      // Whatever is posted for the id afterwards changes nothing: it is gone.
      expect(
        (await agent.postEvents(call.id, { events: [{ at: 'late', event: 1 }] }).catch(() => undefined))?.status ?? 404,
      ).toBe(404);
      beside.reading.hangUp();
      await sent.stop();
      await expectNothingLeft(w);
    } finally {
      await w.close();
    }
  });
});

describe('a stream has no time limit', () => {
  it('is open with the clock at 301,000 ms and thirty heartbeats, holding no timer but the next heartbeat, and the call timer is not its own', async () => {
    const w = await world({ heartbeatMs: HEARTBEAT_MS });
    try {
      const agent = await w.serve();
      const { reading, call } = await stream(w, agent);
      // The only timer is the next heartbeat, at its own interval: none of 15,000 ms, none of its page's body.
      const waiting = (): number[] =>
        w.timers.filter((timer) => !timer.cancelled && !timer.ran).map((timer) => timer.ms);
      expect(waiting()).toEqual([HEARTBEAT_MS]);
      for (let beat = 1; beat <= 30; beat++) {
        w.clock.now = START + beat * HEARTBEAT_MS;
        w.fire();
        expect(waiting()).toEqual([HEARTBEAT_MS]);
      }
      w.clock.now = START + AT_301_SECONDS;
      await vi.waitFor(() => {
        expect(reading.text().split(': heartbeat\n\n').length - 1).toBe(30);
      });
      expect(w.calls.openStreams()).toBe(1);
      expect(reading.frames()).toEqual([]);
      // Still a stream: the agent's event reaches the page, at 301,000 ms.
      expect(
        (await agent.postEvents(call.id, { events: [{ at: 'late.1', event: { kind: 'created', id: 'c1' } }] })).status,
      ).toBe(200);
      await vi.waitFor(() => {
        expect(reading.frames()).toHaveLength(1);
      });
      // The end says so: 301,000 ms from its open to its end.
      await agent.postEvents(call.id, { events: [], end: true });
      await reading.finished;
      await vi.waitFor(() => {
        expect(logged(w, 'api.stream_end')).toHaveLength(1);
      });
      expect(logged(w, 'api.stream_end')[0]).toMatchObject({ ms: AT_301_SECONDS, ended: 'container', events: 1 });
      await expectNothingLeft(w);
    } finally {
      await w.close();
    }
  });

  it("is not ended by the server's own timeout of a quiet socket: the stream's socket has none", async () => {
    const w = await world({ heartbeatMs: HEARTBEAT_MS });
    try {
      const agent = await w.serve();
      // Set now, so a connection made from here on has it (the agent's own, open already, has not): 100 ms of quiet.
      w.h.server.timeout = 100;
      const { reading, call } = await stream(w, agent);
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(reading.text()).toBe('');
      expect(w.calls.openStreams()).toBe(1);
      expect(
        (await agent.postEvents(call.id, { events: [{ at: 'q.1', event: { kind: 'created', id: 'c1' } }] })).status,
      ).toBe(200);
      await vi.waitFor(() => {
        expect(reading.frames()).toHaveLength(1);
      });
      reading.hangUp();
      await expectNothingLeft(w);
    } finally {
      await w.close();
    }
  });
});

describe('a page that does not read', () => {
  it('is never ended as slow while its socket takes what is written, however many events come: 1,280 in 20 batches of 64', async () => {
    const w = await world();
    try {
      const agent = await w.serve();
      const { reading, call } = await stream(w, agent);
      for (let batch = 0; batch < 20; batch++) {
        const events = Array.from({ length: 64 }, (_, n) => ({
          at: `r${String(batch)}.${String(n)}`,
          event: { kind: 'created', id: 'c1' },
        }));
        expect((await agent.postEvents(call.id, { events })).status).toBe(200);
        // The page reads each batch before the next: what the socket has not taken is never 256 events.
        await vi.waitFor(
          () => {
            expect(reading.frames()).toHaveLength((batch + 1) * 64);
          },
          { interval: 5 },
        );
      }
      expect(reading.frames().some((frame) => frame.type === 'end')).toBe(false);
      expect(w.calls.openStreams()).toBe(1);
      reading.hangUp();
      await expectNothingLeft(w);
    } finally {
      await w.close();
    }
  });

  it("has its stream ended, over a real socket, with the agent told and the agent's posts never held up; another page is given every line", async () => {
    const w = await world();
    try {
      const agent = await w.serve();
      const slow = await stream(w, agent);
      const quick = await stream(w, agent, w.issue('mona').secret);
      slow.reading.pause();
      // 48,000 bytes to a post, until the socket, then the daemon's buffer for it, is full: the stream ends and a post is answered 404.
      let posts = 0;
      let status = 200;
      const started = Date.now();
      while (status === 200) {
        const batch = Array.from({ length: 3 }, (_, n) => ({
          at: `s${String(posts)}.${String(n)}`,
          event: eventOf(16_000),
        }));
        status = (await agent.postEvents(slow.call.id, { events: batch })).status;
        posts += 1;
        // A post is answered at once, not when the page reads: the slow page holds nothing up.
        expect(Date.now() - started).toBeLessThan(30_000);
        if (posts % 10 === 0) {
          // Another page, meanwhile, is given its line at once.
          const mark = `m${String(posts)}`;
          expect((await agent.postEvents(quick.call.id, { events: [{ at: mark, event: mark }] })).status).toBe(200);
          await vi.waitFor(() => {
            expect(quick.reading.frames().some((frame) => frame.type === 'event' && frame.at === mark)).toBe(true);
          });
        }
        expect(posts).toBeLessThan(400);
      }
      expect(status).toBe(404);
      // The stream is gone, the agent was told, and the other page's stream is open and as it was.
      expect(w.calls.openStreams()).toBe(1);
      expect(w.calls.counts().calls).toBe(0);
      // Its heartbeat, and the slow page's drain of 5,000 ms (R39): its connection still open, its place still held.
      expect(w.waiting()).toBe(2);
      expect(draining(w)).toBe(1);
      expect(w.calls.drainingStreams()).toBe(1);
      const told: AgentStreamEvent[] = [];
      while (!told.some((event) => event.type === 'api_cancel'))
        told.push(present(await agent.next(), 'the agent stream'));
      expect(told.find((event) => event.type === 'api_cancel')).toEqual({ type: 'api_cancel', id: slow.call.id });
      // The page that reads again is given what was buffered, then why it ended.
      slow.reading.resume();
      await slow.reading.finished;
      const frames = slow.reading.frames();
      expect(frames.at(-1)).toMatchObject({ type: 'end', failure: { code: 'busy', retryable: true } });
      expect(frames.filter((frame) => frame.type === 'event').length).toBeGreaterThan(0);
      expect(logged(w, 'api.stream_end')).toEqual([
        expect.objectContaining({ ended: 'slow_page', application: 'chat', operation: 'watchCounters' }),
      ]);
      // Its warn line, and no more than one: one stream ended.
      expect(
        w.h.logger.entries.filter((entry) => entry.event === 'api.stream_end').map((entry) => entry.level),
      ).toEqual(['warn']);
      quick.reading.hangUp();
      await expectNothingLeft(w);
    } finally {
      await w.close();
    }
  });
});

describe('a page that does not read, after its last frame (R39)', () => {
  it('has its connection cut once 5,000 ms have passed with its last frame unread, its place held until then and given back after', async () => {
    const w = await world({ heartbeatMs: HEARTBEAT_MS });
    try {
      const agent = await w.serve();
      const base = await baseConnections(w, agent);
      const slow = await fellBehind(w, agent);
      // The stream is over and counted so; the connection is not cut early, and its place is still held.
      expect(await connections(w)).toBe(base + 1);
      expect(w.calls.openStreams()).toBe(0);
      expect(w.calls.drainingStreams()).toBe(1);
      expect(draining(w)).toBe(1);
      expect(w.timers.filter((timer) => !timer.cancelled && !timer.ran).map((timer) => timer.ms)).toEqual([DRAIN_MS]);
      w.fire();
      await vi.waitFor(async () => {
        expect(await connections(w)).toBe(base);
      });
      await expectNothingLeft(w);
      // Its megabyte went with it: what is left unread is nobody's to hold.
      slow.reading.hangUp();
      expect(await connections(w)).toBe(base);
    } finally {
      await w.close();
    }
  });

  it('keeps its place in the 2 of its page until the connection has gone, so a third stream is busy, and gives it back once', async () => {
    const w = await world({ heartbeatMs: HEARTBEAT_MS });
    try {
      const agent = await w.serve();
      const first = await fellBehind(w, agent);
      const second = await fellBehind(w, agent);
      expect(w.calls.drainingStreams()).toBe(2);
      const third = await w.page(CHANGES, w.key.secret);
      expect(third.status).toBe(429);
      expect(await third.json()).toMatchObject({ code: 'busy', retryable: true });
      expect(draining(w)).toBe(2);
      // Both connections are cut: both places are free, and neither is given back twice.
      w.fire();
      await expectNothingLeft(w);
      const again = [await stream(w, agent), await stream(w, agent)];
      expect(again.map((opened) => opened.reading.status)).toEqual([200, 200]);
      expect((await w.page(CHANGES, w.key.secret)).status).toBe(429);
      w.fire();
      expect(w.calls.drainingStreams()).toBe(0);
      first.reading.hangUp();
      second.reading.hangUp();
      again.forEach((opened) => {
        opened.reading.hangUp();
      });
      await expectNothingLeft(w);
    } finally {
      await w.close();
    }
  });

  it('does not accumulate over cycles: six pages that fell behind, one key, leave no socket and no byte behind', async () => {
    const w = await world({ heartbeatMs: HEARTBEAT_MS });
    try {
      const agent = await w.serve();
      const base = await baseConnections(w, agent);
      const cycles = Array.from({ length: 6 }, (_, n) => n);
      for (const cycle of cycles) {
        const slow = await fellBehind(w, agent);
        expect(await connections(w), `cycle ${String(cycle)}`).toBe(base + 1);
        w.fire();
        await vi.waitFor(async () => {
          expect(await connections(w)).toBe(base);
        });
        slow.reading.hangUp();
      }
      await expectNothingLeft(w);
      expect(await connections(w)).toBe(base);
    } finally {
      await w.close();
    }
  });

  it('gives a page that does read its last frame, and is not cut: the drain ends with the connection and no timer is left', async () => {
    const w = await world({ heartbeatMs: HEARTBEAT_MS });
    try {
      const agent = await w.serve();
      const slow = await fellBehind(w, agent);
      expect(draining(w)).toBe(1);
      // It reads before the 5,000 ms: everything buffered, and why the stream ended.
      slow.reading.resume();
      await slow.reading.finished;
      expect(slow.reading.frames().at(-1)).toMatchObject({ type: 'end', failure: { code: 'busy', retryable: true } });
      await expectNothingLeft(w);
      expect(draining(w)).toBe(0);
    } finally {
      await w.close();
    }
  });
});

/**
 * A stream opened by `bearer` whose page has stopped reading, and given about 900 KB by the agent: more than the
 * socket's own buffers hold, and less than the daemon will let wait (1,048,576 bytes), so no way of ending it is the page's
 * falling behind.
 */
async function unreadStream(
  w: World,
  agent: Agent,
  bearer = w.key.secret,
): Promise<{ readonly reading: Reading; readonly call: ApiCallEvent }> {
  const opened = await stream(w, agent, bearer);
  opened.reading.pause();
  for (let post = 0; post < 19; post++) {
    const events = Array.from({ length: 3 }, (_, n) => ({
      at: `u${String(post)}.${String(n)}`,
      event: eventOf(16_000),
    }));
    expect((await agent.postEvents(opened.call.id, { events })).status).toBe(200);
  }
  return opened;
}

describe("however a stream ended, its place is kept until its page's connection has gone (R39)", () => {
  const WAYS: readonly {
    readonly name: string;
    readonly end: (w: World, agent: Agent, id: string) => Promise<void>;
  }[] = [
    {
      name: "the agent's end",
      end: async (_w, agent, id) => {
        expect((await agent.postEvents(id, { events: [], end: true })).status).toBe(200);
      },
    },
    {
      name: "the agent's answer to its id",
      end: async (_w, agent, id) => {
        const failure = { code: 'not_found', message: 'no such chat', retryable: false };
        expect((await agent.post(id, { status: 404, body: failure })).status).toBe(200);
      },
    },
    {
      name: 'a bad batch',
      end: async (_w, agent, id) => {
        expect((await agent.postEvents(id, { events: [{ at: '', event: 1 }] })).status).toBe(400);
      },
    },
    {
      name: 'an event of 16,385 bytes',
      end: async (_w, agent, id) => {
        expect((await agent.postEvents(id, { events: [{ at: 'a', event: eventOf(EVENT_MAX + 1) }] })).status).toBe(400);
      },
    },
    {
      name: "the page's key ending",
      end: (w) => {
        w.keys.end(w.key.key.id);
        return Promise.resolve();
      },
    },
    {
      name: 'the agent leaving',
      end: (_w, agent) => {
        agent.close();
        return Promise.resolve();
      },
    },
    {
      name: 'another agent taking the application over',
      end: async (w) => {
        await w.serve(OTHER_AGENT_TOKEN);
      },
    },
  ];

  it.each(WAYS)(
    'holds the place after $name while the connection has unread bytes, then gives it back once',
    async (way) => {
      const w = await world({ heartbeatMs: HEARTBEAT_MS });
      try {
        const agent = await w.serve();
        const held = await unreadStream(w, agent);
        await way.end(w, agent, held.call.id);
        // The stream is over and its page's connection still holds what it has not read: the place is kept, counted so.
        await vi.waitFor(() => {
          expect(w.calls.openStreams()).toBe(0);
        });
        expect(w.calls.drainingStreams()).toBe(1);
        expect(draining(w)).toBe(1);
        // Cut once its time has passed: the place goes with the connection.
        w.fire();
        await expectNothingLeft(w);
        held.reading.hangUp();
      } finally {
        await w.close();
      }
    },
  );

  it('keeps the 2 places of a page that does not read, when the agent ends each stream at about 900 KB: a third is busy, not admitted a thousand times', async () => {
    const w = await world({ heartbeatMs: HEARTBEAT_MS });
    try {
      const agent = await w.serve();
      const base = await baseConnections(w, agent);
      const first = await unreadStream(w, agent);
      const second = await unreadStream(w, agent);
      for (const each of [first, second])
        expect((await agent.postEvents(each.call.id, { events: [], end: true })).status).toBe(200);
      await vi.waitFor(() => {
        expect(w.calls.openStreams()).toBe(0);
      });
      expect(w.calls.drainingStreams()).toBe(2);
      expect(await connections(w)).toBe(base + 2);
      const third = await w.page(CHANGES, w.key.secret);
      expect(third.status).toBe(429);
      expect(await third.json()).toMatchObject({ code: 'busy', retryable: true });
      // Their connections are cut: the places are free, and a new stream is admitted.
      w.fire();
      await vi.waitFor(async () => {
        expect(await connections(w)).toBe(base);
      });
      await expectNothingLeft(w);
      const fourth = await stream(w, agent);
      fourth.reading.hangUp();
      first.reading.hangUp();
      second.reading.hangUp();
      await expectNothingLeft(w);
    } finally {
      await w.close();
    }
  });

  it('keeps the places of keys that end with bytes unread, three of them at once, until their connections are cut', async () => {
    const w = await world({ heartbeatMs: HEARTBEAT_MS });
    try {
      const agent = await w.serve();
      const base = await baseConnections(w, agent);
      const keys = [w.issue('mona'), w.issue('nils'), w.issue('olga')];
      const held = [];
      for (const key of keys) {
        const each = await unreadStream(w, agent, key.secret);
        held.push(each);
        w.keys.end(key.key.id);
        await vi.waitFor(() => {
          expect(w.calls.drainingStreams()).toBe(held.length);
        });
      }
      expect(await connections(w)).toBe(base + 3);
      w.fire();
      await vi.waitFor(async () => {
        expect(await connections(w)).toBe(base);
      });
      await expectNothingLeft(w);
      held.forEach((each) => {
        each.reading.hangUp();
      });
    } finally {
      await w.close();
    }
  });

  it('gives a page that reads its place back at once: 20 streams opened and ended one after the other are all admitted', async () => {
    const w = await world({ heartbeatMs: HEARTBEAT_MS });
    try {
      const agent = await w.serve();
      for (let n = 0; n < 20; n++) {
        const each = await stream(w, agent);
        const events = [{ at: `r${String(n)}`, event: { kind: 'created', id: 'c1' } }];
        expect((await agent.postEvents(each.call.id, { events, end: undefined })).status).toBe(200);
        expect((await agent.postEvents(each.call.id, { events: [], end: true })).status).toBe(200);
        await each.reading.finished;
        expect(each.reading.frames().at(-1)).toEqual({ type: 'end' });
      }
      await expectNothingLeft(w);
    } finally {
      await w.close();
    }
  });
});

describe('a stream ending never cancels the calls beside it', () => {
  it.each(['hangs up', 'falls behind'] as const)(
    "leaves a call of the same page in flight and answered when the page %s, and the agent is sent only the stream's cancel",
    async (how) => {
      const w = await world({ heartbeatMs: HEARTBEAT_MS });
      try {
        const agent = await w.serve();
        const own = await stream(w, agent);
        const pending = w.page('/v1/apps/chat/api/counters/c1', w.key.secret);
        const sent = await agent.call();
        expect(sent.operation).toBe('getCounter');
        const seen = collect(agent);
        if (how === 'hangs up') {
          own.reading.hangUp();
        } else {
          own.reading.pause();
          await floodUntilGone(agent, own.call.id);
        }
        await vi.waitFor(() => {
          expect(seen.events.some((event) => event.type === 'api_cancel' && event.id === own.call.id)).toBe(true);
        });
        // The call is in flight still, and the agent answers it.
        expect(w.calls.counts().calls).toBe(1);
        expect((await agent.post(sent.id, { status: 200, body: COUNTER })).status).toBe(200);
        expect(await failureOf(await pending)).toEqual({ status: 200, body: COUNTER });
        await new Promise((resolve) => setTimeout(resolve, QUIET_MS));
        await seen.stop();
        expect(seen.events.filter((event) => event.type === 'api_cancel')).toEqual([
          { type: 'api_cancel', id: own.call.id },
        ]);
        w.fire();
        own.reading.hangUp();
        await expectNothingLeft(w);
      } finally {
        await w.close();
      }
    },
  );

  it("leaves another page's call in flight and answered when a page's key ends", async () => {
    const w = await world({ heartbeatMs: HEARTBEAT_MS });
    try {
      const agent = await w.serve();
      const mona = w.issue('mona');
      const olga = await stream(w, agent);
      const pending = w.page('/v1/apps/chat/api/counters/c1', mona.secret);
      const sent = await agent.call();
      const seen = collect(agent);
      w.keys.end(w.key.key.id);
      await olga.reading.finished;
      await vi.waitFor(() => {
        expect(seen.events.some((event) => event.type === 'api_cancel' && event.id === olga.call.id)).toBe(true);
      });
      expect(w.calls.counts().calls).toBe(1);
      expect((await agent.post(sent.id, { status: 200, body: COUNTER })).status).toBe(200);
      expect(await failureOf(await pending)).toEqual({ status: 200, body: COUNTER });
      await seen.stop();
      expect(seen.events.filter((event) => event.type === 'api_cancel')).toEqual([
        { type: 'api_cancel', id: olga.call.id },
      ]);
      await expectNothingLeft(w);
    } finally {
      await w.close();
    }
  });
});

describe("the agent's posts of events", () => {
  it('are answered 404, the same body for each, for an id no stream of this agent has: another agent, a call, an id gone, one that is none', async () => {
    const w = await world();
    try {
      const agent = await w.serve();
      const { call } = await stream(w, agent);
      const stranger = await w.open(OTHER_AGENT_TOKEN, 'chat-9', 'app-other');
      const answered = await Promise.all([
        // An id this agent was never given, and one that is no id at all.
        agent.postEvents('no-such-id', { events: [], end: true }),
        agent.postEvents('x'.repeat(65), { events: [], end: true }),
        // Another agent's: the one whose stream this is is the only one that may end it.
        stranger.postEvents(call.id, { events: [], end: true }, OTHER_AGENT_TOKEN),
      ]);
      expect(answered.map((answer) => answer.status)).toEqual([404, 404, 404]);
      const bodies = await Promise.all(answered.map((answer) => answer.json()));
      expect(new Set(bodies.map((body) => JSON.stringify(body))).size).toBe(1);
      // No credential at all is the guard's: 401, before anything of the batch is read.
      expect((await fetch(`${w.h.base}/agent/v1/api/${call.id}/events`, { method: 'POST', body: '{}' })).status).toBe(
        401,
      );
      // The stream is untouched by every one of them.
      expect(w.calls.openStreams()).toBe(1);
      // A call's id is no stream's: an agent's posts of events for it are 404 too.
      const pending = w.page('/v1/apps/chat/api/counters', w.key.secret, json({ name: 'beans' }));
      const sent = await agent.call();
      expect((await agent.postEvents(sent.id, { events: [], end: true })).status).toBe(404);
      expect(w.calls.counts().calls).toBe(1);
      await agent.post(sent.id, { status: 200, body: { id: 'c1', name: 'beans', count: 0 } });
      await pending;
    } finally {
      await w.close();
    }
  });
});

describe('two users of one application at once', () => {
  it('are given each their own lines, and neither is given a line of the other', async () => {
    const w = await world();
    try {
      const agent = await w.serve();
      const mona = w.issue('mona');
      const a = await stream(w, agent);
      const b = await stream(w, agent, mona.secret);
      expect([a.call.user, b.call.user]).toEqual(['olga', 'mona']);
      expect(a.call.id).not.toBe(b.call.id);
      const lines = (who: string, count: number): { at: string; event: unknown }[] =>
        Array.from({ length: count }, (_, n) => ({
          at: `${who}.${String(n)}`,
          event: { kind: 'created', id: `${who}-${String(n)}` },
        }));
      await Promise.all([
        agent.postEvents(a.call.id, { events: lines('olga', 20) }),
        agent.postEvents(b.call.id, { events: lines('mona', 20) }),
      ]);
      await vi.waitFor(() => {
        expect(a.reading.frames()).toHaveLength(20);
        expect(b.reading.frames()).toHaveLength(20);
      });
      expect(a.reading.text()).not.toContain('mona');
      expect(b.reading.text()).not.toContain('olga');
      // One ends, the other goes on.
      await agent.postEvents(a.call.id, { events: [{ at: '', event: 1 }] });
      await a.reading.finished;
      expect((await agent.postEvents(b.call.id, { events: lines('mona', 1) })).status).toBe(200);
      await vi.waitFor(() => {
        expect(b.reading.frames()).toHaveLength(21);
      });
      expect(b.reading.frames().some((frame) => frame.type === 'end')).toBe(false);
      b.reading.hangUp();
      await expectNothingLeft(w);
    } finally {
      await w.close();
    }
  });
});

describe('the two lines a stream logs', () => {
  it('hold the application, the operation, how it ended, the time and the counts, and no event, position, user or query value', async () => {
    const w = await world();
    try {
      const agent = await w.serve();
      const secrets = ['EVENT-SECRET-VALUE', 'POSITION-SECRET-7', 'olga'];
      const { reading, call } = await stream(w, agent, w.key.secret, { 'last-event-id': 'POSITION-SECRET-7' });
      expect(logged(w, 'api.stream_open')).toEqual([{ application: 'chat', operation: 'watchCounters' }]);
      w.clock.now += 1_234;
      await agent.postEvents(call.id, {
        events: [
          { at: 'POSITION-SECRET-8', event: { kind: 'created', id: 'EVENT-SECRET-VALUE' } },
          { at: 'POSITION-SECRET-9', reset: true },
        ],
      });
      await vi.waitFor(() => {
        expect(reading.frames()).toHaveLength(2);
      });
      await agent.postEvents(call.id, { events: [], end: true });
      await reading.finished;
      await vi.waitFor(() => {
        expect(logged(w, 'api.stream_end')).toHaveLength(1);
      });
      const end = present(logged(w, 'api.stream_end')[0], 'the end line');
      expect(Object.keys(end).sort(byCodeUnit)).toEqual(['application', 'bytes', 'ended', 'events', 'ms', 'operation']);
      expect(end).toMatchObject({
        application: 'chat',
        operation: 'watchCounters',
        ended: 'container',
        ms: 1_234,
        events: 1,
      });
      expect(end['bytes']).toBe(
        Buffer.byteLength(
          `event: event\ndata: ${JSON.stringify({ type: 'event', at: 'POSITION-SECRET-8', event: { kind: 'created', id: 'EVENT-SECRET-VALUE' } })}\n\n`,
        ) + Buffer.byteLength(`event: reset\ndata: ${JSON.stringify({ type: 'reset', at: 'POSITION-SECRET-9' })}\n\n`),
      );
      expect(logged(w, 'api.stream_open')).toHaveLength(1);
      expect(logged(w, 'api.call')).toEqual([]);
      const text = JSON.stringify(w.h.logger.entries.filter((entry) => entry.event.startsWith('api.')));
      for (const secret of secrets) expect(text).not.toContain(secret);
    } finally {
      await w.close();
    }
  });
});

describe('an operation that is no stream', () => {
  it('is answered as before, beside a stream: the status and body the agent posts, and the one line of a call', async () => {
    const w = await world();
    try {
      const agent = await w.serve();
      await stream(w, agent);
      const pending = w.page('/v1/apps/chat/api/counters/c1', w.key.secret);
      const sent = await agent.call();
      expect(sent).toMatchObject({ operation: 'getCounter', params: { id: 'c1' }, user: 'olga' });
      expect(Object.hasOwn(sent, 'after')).toBe(false);
      await agent.post(sent.id, { status: 200, body: { id: 'c1', name: 'beans', count: 0 } });
      const answered = await pending;
      expect(answered.headers.get('content-type')).toBe('application/json');
      expect(await failureOf(answered)).toEqual({ status: 200, body: { id: 'c1', name: 'beans', count: 0 } });
      expect(logged(w, 'api.call')).toEqual([expect.objectContaining({ operation: 'getCounter', status: 200 })]);
      // The document is still the daemon's own.
      expect(await (await w.page('/v1/apps/chat/api/openapi.json', w.key.secret)).json()).toEqual(counterDocument());
    } finally {
      await w.close();
    }
  });
});

/**
 * A call served over a fake response, as `serveApiCall` is given one by the server: what is written to it is `written`,
 * and a write is taken (its callback called) when `takes` is true. `writableNeedDrain` and `destroyed` are the test's.
 */
function directCall(
  w: World,
  takes = true,
): {
  readonly response: EventEmitter & { writableNeedDrain: boolean; destroyed: boolean; writableEnded: boolean };
  readonly written: string[];
  readonly done: Promise<void>;
} {
  const request = Object.assign(new PassThrough(), { method: 'GET', headers: {} });
  request.end();
  const written: string[] = [];
  const response = Object.assign(new EventEmitter(), {
    destroyed: false,
    writableEnded: false,
    // A page that stopped reading: what is written waits, and the socket has said so.
    writableNeedDrain: false,
    socket: { setTimeout: vi.fn(), setKeepAlive: vi.fn() },
    writeHead: () => undefined,
    flushHeaders: () => undefined,
    write: (chunk: string, taken?: () => void) => {
      written.push(chunk);
      if (takes) taken?.();
      return !response.writableNeedDrain;
    },
    end: (chunk?: string) => {
      response.writableEnded = true;
      if (chunk !== undefined) written.push(chunk);
      queueMicrotask(() => {
        response.emit('finish');
      });
    },
    destroy: () => {
      response.destroyed = true;
      queueMicrotask(() => {
        response.emit('close');
      });
    },
  });
  const done = serveApiCall(w.route, request as unknown as IncomingMessage, response as unknown as ServerResponse, {
    slug: 'chat',
    rest: '/changes',
    search: new URLSearchParams(),
    caller: { kind: 'app', key: w.key.key },
    user: 'olga',
  });
  return { response, written, done };
}

describe('what a stream leaves on the page and the key', () => {
  it('is one listener on the page and one on its key while it is open, its heartbeat timed, and none of any once it ends', async () => {
    const w = await world({ heartbeatMs: HEARTBEAT_MS });
    try {
      const agent = await w.serve();
      const request = Object.assign(new PassThrough(), { method: 'GET', headers: {} });
      request.end();
      const written: unknown[][] = [];
      const socket = { setTimeout: vi.fn(), setKeepAlive: vi.fn() };
      const response = Object.assign(new EventEmitter(), {
        destroyed: false,
        writableEnded: false,
        socket,
        writeHead: (...args: unknown[]) => written.push(['writeHead', ...args]),
        flushHeaders: () => written.push(['flushHeaders']),
        write: (chunk: string, taken?: () => void) => {
          written.push(['write', chunk]);
          taken?.();
          return true;
        },
        end: (...args: unknown[]) => {
          response.writableEnded = true;
          written.push(['end', ...args]);
          // Its last frame is taken at once, as a socket that drains takes it.
          queueMicrotask(() => {
            response.emit('finish');
          });
        },
      });
      expect(w.listeners()).toBe(0);
      const done = serveApiCall(w.route, request as unknown as IncomingMessage, response as unknown as ServerResponse, {
        slug: 'chat',
        rest: '/changes',
        search: new URLSearchParams(),
        caller: { kind: 'app', key: w.key.key },
        user: 'olga',
      });
      const call = await agent.call();
      await vi.waitFor(() => {
        expect(written[0]).toEqual([
          'writeHead',
          200,
          { 'content-type': 'text/event-stream', 'cache-control': 'no-store' },
        ]);
      });
      expect(written[1]).toEqual(['flushHeaders']);
      // The socket's own timeout is taken off, and kept alive; one close listener, one on the key, one timer.
      expect(socket.setTimeout).toHaveBeenCalledWith(0);
      expect(socket.setKeepAlive).toHaveBeenCalledWith(true);
      expect(response.listenerCount('close')).toBe(1);
      expect(w.listeners()).toBe(1);
      expect(w.waiting()).toBe(1);
      expect((await agent.postEvents(call.id, { events: [], end: true })).status).toBe(200);
      await done;
      expect(written.at(-1)).toEqual(['end', 'event: end\ndata: {"type":"end"}\n\n']);
      await expectNothingLeft(w);
      expect(response.listenerCount('close')).toBe(0);
      expect(response.listenerCount('finish')).toBe(0);
    } finally {
      await w.close();
    }
  });

  it('sends no heartbeat while the socket needs a drain, and the next one when it does not', async () => {
    const w = await world({ heartbeatMs: HEARTBEAT_MS });
    try {
      const agent = await w.serve();
      const { response, written, done } = directCall(w);
      const call = await agent.call();
      await vi.waitFor(() => {
        expect(w.waiting()).toBe(1);
      });
      w.fire();
      expect(written).toEqual([': heartbeat\n\n']);
      // The page stopped reading: no beat is written, though the next is armed, and any number of them are skipped.
      response.writableNeedDrain = true;
      w.fire();
      w.fire();
      expect(written).toEqual([': heartbeat\n\n']);
      expect(w.waiting()).toBe(1);
      // It reads again: the beat comes.
      response.writableNeedDrain = false;
      w.fire();
      expect(written).toEqual([': heartbeat\n\n', ': heartbeat\n\n']);
      await agent.postEvents(call.id, { events: [], end: true });
      await done;
      await expectNothingLeft(w);
    } finally {
      await w.close();
    }
  });

  it('gives back the place of a stream whose page is gone as it is ended for falling behind, with no connection to wait for', async () => {
    const w = await world({ heartbeatMs: HEARTBEAT_MS });
    try {
      const agent = await w.serve();
      const { response, written, done } = directCall(w, false);
      const call = await agent.call();
      const batch = (from: number): { events: { at: string; event: string }[] } => ({
        events: Array.from({ length: 128 }, (_, n) => ({ at: `p${String(from + n)}`, event: 'x' })),
      });
      // 256 lines written to a socket that takes none of them, and then the socket is gone before its close is said.
      expect((await agent.postEvents(call.id, batch(0))).status).toBe(200);
      expect((await agent.postEvents(call.id, batch(128))).status).toBe(200);
      response.destroyed = true;
      expect((await agent.postEvents(call.id, batch(256))).status).toBe(200);
      await done;
      expect(written.filter((chunk) => chunk.startsWith('event: end'))).toEqual([]);
      expect(w.calls.drainingStreams()).toBe(0);
      expect(w.calls.openStreams()).toBe(0);
      response.emit('close');
      await expectNothingLeft(w);
    } finally {
      await w.close();
    }
  });

  it("reads nothing of an agent's post for a stream that is not its own, and answers it 404 at once", async () => {
    const calls: string[] = [];
    const props = {
      apiStreams: {
        holds: () => false,
        events: () => {
          calls.push('events');
          return 'taken' as const;
        },
        refuse: () => {
          calls.push('refuse');
          return 'refused' as const;
        },
      },
    };
    const request = new PassThrough();
    const written: unknown[][] = [];
    const response = {
      writeHead: (...args: unknown[]) => written.push(['writeHead', ...args]),
      end: (...args: unknown[]) => written.push(['end', ...args]),
    };
    await answerApiEvents(
      props,
      request as unknown as IncomingMessage,
      response as unknown as ServerResponse,
      AGENT_TOKEN,
      'some-id',
    );
    expect(calls).toEqual([]);
    // Nothing was read: no one is listening for the body.
    expect(request.listenerCount('data')).toBe(0);
    expect(written[0]).toEqual(['writeHead', 404, { 'content-type': 'application/json' }]);
  });
});

describe('the header asha-failure on a stream (R40)', () => {
  const marked = (response: Response): readonly [number, string | null] => [
    response.status,
    response.headers.get('asha-failure'),
  ];

  it('is on each refusal before a stream, among them the position that is none and the third stream of a page, and not on the stream', async () => {
    const w = await world();
    try {
      // No team: not_running. A wrong key: 401, which still has its challenge.
      expect(marked(await w.page(CHANGES, w.key.secret))).toEqual([409, '1']);
      const agent = await w.serve();
      const wrong = await w.page(CHANGES, 'f'.repeat(64));
      expect(marked(wrong)).toEqual([401, '1']);
      expect(wrong.headers.get('www-authenticate')).toBe('Bearer');
      expect(marked(await w.page(CHANGES, w.key.secret, { headers: { 'last-event-id': 'p'.repeat(129) } }))).toEqual([
        400,
        '1',
      ]);
      expect(marked(await w.page(`${CHANGES}?x=1`, w.key.secret))).toEqual([400, '1']);
      // A stream is answered 200 and is no failure: it carries no mark, nor does its last frame's failure.
      const opening = new AbortController();
      const first = await w.page(CHANGES, w.key.secret, { signal: opening.signal });
      expect(marked(first)).toEqual([200, null]);
      const sent = await agent.call();
      const second = await stream(w, agent);
      expect(second.reading.status).toBe(200);
      expect(marked(await w.page(CHANGES, w.key.secret))).toEqual([429, '1']);
      // The agent's own answer to the id instead of a stream comes after the 200, so it is a frame of the stream, the
      // last one, and the answer already given stays unmarked.
      const mona = w.issue('mona');
      const { reading, call: given } = await stream(w, agent, mona.secret);
      await agent.post(given.id, {
        status: 403,
        body: { code: 'not_yours', message: 'not yours', retryable: false },
      });
      await reading.finished;
      expect([reading.status, reading.frames()]).toEqual([
        200,
        [{ type: 'end', failure: { code: 'not_yours', message: 'not yours', retryable: false } }],
      ]);
      opening.abort();
      expect(sent.id).not.toBe(given.id);
    } finally {
      await w.close();
    }
  });
});

describe("a stream opened while its agent's document is still being asked for (R163)", () => {
  /** The agent has joined and been asked, and has not answered: the order the test builds. */
  async function joinedNotDescribed(w: World): Promise<{ readonly agent: Agent; readonly ask: ApiCallEvent }> {
    const agent = await w.open();
    const ask = await agent.call();
    expect(ask.operation).toBe('openapi');
    return { agent, ask };
  }

  it('waits for the document, then opens as any stream does, and the agent is sent its call once', async () => {
    const w = await world({ heartbeatMs: HEARTBEAT_MS });
    try {
      const { agent, ask } = await joinedNotDescribed(w);
      let answered: number | undefined;
      const opening = page(w, w.key.secret).then((reading) => {
        answered = reading.status;
        return reading;
      });
      await new Promise((resolve) => setTimeout(resolve, QUIET_MS));
      // No answer, no frame and no call while the document is on its way; the wait is counted.
      expect(answered).toBeUndefined();
      expect(w.calls.waitingForDocument()).toBe(1);
      expect(w.calls.openStreams()).toBe(0);
      expect((await agent.post(ask.id, { status: 200, body: counterDocument() })).status).toBe(200);
      const call = await agent.call();
      expect(call.operation).toBe('watchCounters');
      const reading = await opening;
      expect([reading.status, reading.contentType]).toEqual([200, 'text/event-stream']);
      expect(w.calls.waitingForDocument()).toBe(0);
      expect((await agent.postEvents(call.id, { events: [], end: true })).status).toBe(200);
      await reading.finished;
      expect(reading.frames().at(-1)).toEqual({ type: 'end' });
      await expectNothingLeft(w);
    } finally {
      await w.close();
    }
  });

  it('is told not_running for good when the document is refused while it waits, and no stream is opened', async () => {
    const w = await world({ heartbeatMs: HEARTBEAT_MS });
    try {
      const { agent, ask } = await joinedNotDescribed(w);
      const opening = page(w, w.key.secret);
      await vi.waitFor(() => {
        expect(w.calls.waitingForDocument()).toBe(1);
      });
      expect((await agent.post(ask.id, { status: 500, body: {} })).status).toBe(400);
      const reading = await opening;
      await reading.finished;
      expect(reading.status).toBe(409);
      expect(JSON.parse(reading.text())).toEqual({
        code: 'not_running',
        message: "the application chat's team is not running",
        retryable: false,
      });
      expect(w.calls.openStreams()).toBe(0);
      expect(w.calls.waitingForDocument()).toBe(0);
    } finally {
      await w.close();
    }
  });
});
