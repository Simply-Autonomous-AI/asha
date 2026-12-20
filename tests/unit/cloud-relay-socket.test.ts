// The host's AppSync Events client, its publish budget and its relay-token request (Cloud Connect 2, the web plan's
// R17, R23, R40, R41, R42, R49, R52; A19's host half, A23's unit half), and the late handler of a channel left, which
// takes its events for `LATE_DELIVERY_MS` (the stage run stg-mxstckac-a6c4c4), and an event for a subscription it does
// not route logged once for its id (the stage run stg-mxsuaig2-0c3319). The socket is a fake that records every message
// the client sends and lets the test speak AppSync's half; the clock is a fake that runs timers as time is advanced.

import { generateKeyPairSync } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import type { RequestSigner } from '../../src/daemon/cloud/client.js';
import { hstOfHostId, parseGrant, relayTokenRequest } from '../../src/daemon/cloud/relay-api.js';
import { kindOf, type FrameKind } from '../../src/daemon/cloud/relay-frames.js';
import {
  FRAMES_PER_REQUEST,
  LATE_DELIVERY_MS,
  PublishScheduler,
  REQUESTS_PER_SECOND,
  RelayConnection,
  refusalCode,
  retryCeilingMs,
  type ConnectionLoss,
  type Outcome,
  type SocketLike,
} from '../../src/daemon/cloud/relay-socket.js';
import { RecordingLogger } from '../helpers/fakes.js';

/** A clock whose timers run, in time order, as the test advances it. */
class FakeClock {
  at = 0;
  private timers: { at: number; run: () => void; cancelled: boolean; seq: number }[] = [];
  private seq = 0;
  readonly now = (): number => this.at;
  readonly elapsed = (): number => this.at;
  readonly schedule = (run: () => void, ms: number): (() => void) => {
    this.seq += 1;
    const timer = { at: this.at + ms, run, cancelled: false, seq: this.seq };
    this.timers.push(timer);
    return () => {
      timer.cancelled = true;
    };
  };

  pending(): number[] {
    return this.timers.filter((each) => !each.cancelled).map((each) => each.at - this.at);
  }

  /** Runs every timer due by `at + ms`, letting promises settle after each. */
  async advance(ms: number): Promise<void> {
    await settle();
    const until = this.at + ms;
    const due = this.timers
      .filter((each) => !each.cancelled && each.at <= until)
      .sort((a, b) => a.at - b.at || a.seq - b.seq)[0];
    if (due === undefined) {
      this.at = until;
      await settle();
      return;
    }
    this.timers = this.timers.filter((each) => each !== due);
    this.at = due.at;
    due.run();
    await settle();
    await this.advance(until - this.at);
  }
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

class FakeSocket implements SocketLike {
  readyState = 0;
  readonly sent: Record<string, unknown>[] = [];
  closed = 0;
  private readonly listeners = new Map<string, ((event: { readonly data: unknown }) => void)[]>();

  constructor(
    readonly url: string,
    readonly protocols: string[],
  ) {}

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close(): void {
    this.closed += 1;
    this.readyState = 3;
  }
  addEventListener(type: string, listener: (event: { readonly data: unknown }) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  emit(type: 'open' | 'close' | 'error'): void {
    if (type === 'open') this.readyState = 1;
    (this.listeners.get(type) ?? []).forEach((listener) => {
      listener({ data: undefined });
    });
  }
  /** The route dropped the connection: an error with `detail` when one is given, then a close with `code`. */
  drop(code: number, reason = '', detail?: string): void {
    this.readyState = 3;
    if (detail !== undefined)
      (this.listeners.get('error') ?? []).forEach((listener) => {
        listener({ data: detail });
      });
    (this.listeners.get('close') ?? []).forEach((listener) => {
      listener({ data: undefined, code, reason } as { readonly data: unknown });
    });
  }
  say(message: unknown): void {
    (this.listeners.get('message') ?? []).forEach((listener) => {
      listener({ data: JSON.stringify(message) });
    });
  }
}

const HOSTS = {
  http: 'abcdefghijklmnopqrstuvwxyz.appsync-api.us-west-2.amazonaws.com',
  realtime: 'abcdefghijklmnopqrstuvwxyz.appsync-realtime-api.us-west-2.amazonaws.com',
};
const AUTH = { Authorization: 'tok', host: HOSTS.http };

function harness(log = new RecordingLogger()): {
  clock: FakeClock;
  sockets: FakeSocket[];
  connecting: Promise<RelayConnection>;
} {
  const clock = new FakeClock();
  const sockets: FakeSocket[] = [];
  let ids = 0;
  const connecting = RelayConnection.connect(
    {
      open: (url, protocols) => {
        const socket = new FakeSocket(url, protocols);
        sockets.push(socket);
        return socket;
      },
      clock,
      random: (size) => {
        ids += 1;
        return Buffer.alloc(size, ids);
      },
      logger: log,
      role: 'doorbell',
    },
    HOSTS,
    'tok',
  );
  return { clock, sockets, connecting };
}

async function connected(
  log = new RecordingLogger(),
): Promise<{ clock: FakeClock; socket: FakeSocket; connection: RelayConnection }> {
  const { clock, sockets, connecting } = harness(log);
  const socket = sockets[0] as FakeSocket;
  socket.emit('open');
  socket.say({ type: 'connection_ack', connectionTimeoutMs: 300_000 });
  return { clock, socket, connection: await connecting };
}

const ID1 = '01'.repeat(12);
const ID2 = '02'.repeat(12);

describe('the connection to the Event API', () => {
  it('opens with the subprotocols and the header AppSync reads, and sends connection_init on open', async () => {
    const { sockets, connecting } = harness();
    const socket = sockets[0] as FakeSocket;
    expect(socket.url).toBe(`wss://${HOSTS.realtime}/event/realtime`);
    const header = Buffer.from(JSON.stringify({ host: HOSTS.http, Authorization: 'tok' })).toString('base64url');
    expect(socket.protocols).toEqual(['aws-appsync-event-ws', `header-${header}`]);
    socket.emit('open');
    expect(socket.sent).toEqual([{ type: 'connection_init' }]);
    socket.say({ type: 'connection_ack', connectionTimeoutMs: 300_000 });
    await expect(connecting).resolves.toBeInstanceOf(RelayConnection);
  });

  it('is refused when AppSync does not acknowledge within 10 s, refuses it, or closes first', async () => {
    const timed = harness();
    const timedOut = expect(timed.connecting).rejects.toThrow('AppSync did not acknowledge the connection within 10 s');
    await timed.clock.advance(9_999);
    (timed.sockets[0] as FakeSocket).emit('open');
    await timed.clock.advance(1);
    await timedOut;
    expect((timed.sockets[0] as FakeSocket).closed).toBe(1);

    const refused = harness();
    (refused.sockets[0] as FakeSocket).say({ type: 'connection_error', errors: [] });
    await expect(refused.connecting).rejects.toThrow('AppSync refused the connection');

    const lost = harness();
    (lost.sockets[0] as FakeSocket).emit('close');
    await expect(lost.connecting).rejects.toThrow('the connection to AppSync closed before it was acknowledged');
  });

  it('subscribes once with its own authorization, and delivers each event parsed (R52)', async () => {
    const { socket, connection } = await connected();
    const events: unknown[] = [];
    const subscribing = connection.subscribe('/bell/a/h', 'tok', (event) => events.push(event));
    expect(socket.sent[1]).toEqual({ type: 'subscribe', id: ID1, channel: '/bell/a/h', authorization: AUTH });
    socket.say({ type: 'subscribe_success', id: ID1 });
    await expect(subscribing).resolves.toEqual({ ok: true });
    socket.say({ type: 'data', id: ID1, event: JSON.stringify({ n: 1 }) });
    socket.say({ type: 'data', id: ID1, event: 'not json' });
    socket.say({ type: 'data', id: ID2, event: JSON.stringify({ n: 2 }) });
    expect(events).toEqual([{ n: 1 }, undefined]);
    connection.unsubscribe('/bell/a/h');
    expect(socket.sent[2]).toEqual({ type: 'unsubscribe', id: ID1 });
    socket.say({ type: 'data', id: ID1, event: JSON.stringify({ n: 3 }) });
    expect(events).toHaveLength(2);
  });

  it('logs an event for a subscription it does not hold, once for each, never the event (the stage run stg-mxsuaig2-0c3319)', async () => {
    const log = new RecordingLogger();
    const { socket, connection } = await connected(log);
    const subscribing = connection.subscribe('/in/a/h/s', 'tok', () => undefined);
    socket.say({ type: 'subscribe_success', id: ID1 });
    await subscribing;
    connection.unsubscribe('/in/a/h/s');
    socket.say({ type: 'data', id: ID1, event: JSON.stringify({ secret: 'x1' }) });
    socket.say({ type: 'data', id: ID1, event: JSON.stringify({ secret: 'x2' }) });
    socket.say({ type: 'data', id: ID2, event: JSON.stringify({ secret: 'x3' }) });
    expect(
      log.entries
        .filter((entry) => entry.event === 'cloud.relay_event_unrouted')
        .map(({ level, fields }) => ({ level, ...fields })),
    ).toEqual([
      { level: 'warn', socket: 'doorbell', left: true },
      { level: 'warn', socket: 'doorbell', left: false },
    ]);
    expect(JSON.stringify(log.entries)).not.toContain('secret');
  });

  it('hands an event of a channel left to its late handler, never to its own, for LATE_DELIVERY_MS, then to nothing', async () => {
    const { clock, socket, connection } = await connected();
    const events: unknown[] = [];
    const late: unknown[] = [];
    const subscribing = connection.subscribe('/in/a/h/s', 'tok', (event) => events.push(event));
    socket.say({ type: 'subscribe_success', id: ID1 });
    await subscribing;
    connection.unsubscribe('/in/a/h/s', (event) => late.push(event));
    expect(socket.sent[2]).toEqual({ type: 'unsubscribe', id: ID1 });
    socket.say({ type: 'data', id: ID1, event: JSON.stringify({ n: 3 }) });
    await clock.advance(LATE_DELIVERY_MS - 1);
    socket.say({ type: 'data', id: ID1, event: JSON.stringify({ n: 4 }) });
    await clock.advance(1);
    socket.say({ type: 'data', id: ID1, event: JSON.stringify({ n: 5 }) });
    expect(events).toEqual([]);
    expect(late).toEqual([{ n: 3 }, { n: 4 }]);
  });

  it("reads a refusal's code, and a subscribe with no answer in 10 s is no_answer, never retried", async () => {
    const { clock, socket, connection } = await connected();
    const capped = connection.subscribe('/in/a/h/s', 'tok', () => undefined);
    socket.say({
      type: 'subscribe_error',
      id: ID1,
      errors: [{ errorType: 'UnauthorizedException', message: 'capped' }],
    });
    await expect(capped).resolves.toEqual({ ok: false, code: 'capped' });
    const silent = connection.subscribe('/in/a/h/t', 'tok', () => undefined);
    await clock.advance(10_000);
    await expect(silent).resolves.toEqual({ ok: false, code: 'no_answer' });
    expect(socket.sent.filter((each) => each['type'] === 'subscribe')).toHaveLength(2);
  });

  it('publishes up to its events with its token, a failed event a refusal', async () => {
    const { socket, connection } = await connected();
    const first = connection.publish('/out/a/h/s', ['e1', 'e2'], 'tok');
    expect(socket.sent[1]).toEqual({
      type: 'publish',
      id: ID1,
      channel: '/out/a/h/s',
      events: ['e1', 'e2'],
      authorization: AUTH,
    });
    const successful = [
      { identifier: 'a', index: 0 },
      { identifier: 'b', index: 1 },
    ];
    socket.say({ type: 'publish_success', id: ID1, successful, failed: [] });
    await expect(first).resolves.toEqual({ ok: true });
    const second = connection.publish('/out/a/h/s', ['e3'], 'tok');
    socket.say({ type: 'publish_success', id: ID2, failed: [{ identifier: '0', message: 'ThrottlingException' }] });
    await expect(second).resolves.toEqual({ ok: false, code: 'throttled' });
  });

  it('says how many events AppSync took when its answer names fewer than were sent', async () => {
    const { socket, connection } = await connected();
    const first = connection.publish('/out/a/h/s', ['e1', 'e2'], 'tok');
    socket.say({ type: 'publish_success', id: ID1, successful: [{ identifier: 'a', index: 0 }], failed: [] });
    await expect(first).resolves.toEqual({ ok: true, accepted: 1 });
    const second = connection.publish('/out/a/h/s', ['e3'], 'tok');
    socket.say({ type: 'publish_success', id: ID2, successful: [], failed: [] });
    await expect(second).resolves.toEqual({ ok: true, accepted: 0 });
  });

  it('takes an answer that names no list as every event taken, and one that names both as a refusal of the rest', async () => {
    const { socket, connection } = await connected();
    const bare = connection.publish('/out/a/h/s', ['e1', 'e2'], 'tok');
    socket.say({ type: 'publish_success', id: ID1 });
    await expect(bare).resolves.toEqual({ ok: true });
    const mixed = connection.publish('/out/a/h/s', ['e3', 'e4', 'e5'], 'tok');
    const successful = [
      { identifier: 'a', index: 0 },
      { identifier: 'c', index: 2 },
    ];
    const failed = [{ identifier: 'b', index: 1, message: 'ThrottlingException' }];
    socket.say({ type: 'publish_success', id: ID2, successful, failed });
    await expect(mixed).resolves.toEqual({ ok: false, code: 'throttled', accepted: 2 });
  });

  it("logs AppSync's word that an event could not be delivered, with its error types and nothing else", async () => {
    const logger = new RecordingLogger();
    const { socket } = await connected(logger);
    const errors = [{ errorType: 'MessageProcessingError', message: 'There was an error processing the message' }];
    socket.say({ type: 'broadcast_error', id: ID1, errors });
    socket.say({ type: 'broadcast_error', id: ID1 });
    expect(logger.entries.filter((entry) => entry.event === 'cloud.relay_broadcast_error')).toEqual([
      {
        level: 'warn',
        event: 'cloud.relay_broadcast_error',
        fields: { socket: 'doorbell', errors: ['MessageProcessingError'] },
      },
      { level: 'warn', event: 'cloud.relay_broadcast_error', fields: { socket: 'doorbell', errors: [] } },
    ]);
  });

  it("is lost when silent past connection_ack's bound, a keep-alive resetting it; a close asked for is not a loss", async () => {
    const { clock, socket, connection } = await connected();
    const lost: string[] = [];
    connection.onLost(() => lost.push('lost'));
    const waiting = connection.publish('/out/a/h/s', ['e'], 'tok');
    await clock.advance(299_999);
    socket.say({ type: 'ka' });
    await clock.advance(299_999);
    expect(lost).toEqual([]);
    await clock.advance(1);
    expect(lost).toEqual(['lost']);
    expect(socket.closed).toBe(1);
    expect(connection.isOpen).toBe(false);
    await expect(waiting).resolves.toEqual({ ok: false, code: 'no_answer' });
    await expect(connection.publish('/out/a/h/s', ['e'], 'tok')).resolves.toEqual({ ok: false, code: 'lost' });

    const asked = await connected();
    const none: string[] = [];
    asked.connection.onLost(() => none.push('lost'));
    asked.connection.close();
    asked.socket.emit('close');
    expect(none).toEqual([]);
  });

  it('reads the codes the handlers and AppSync refuse with', () => {
    expect(refusalCode([{ errorType: 'X', message: 'already_subscribed' }])).toBe('already_subscribed');
    expect(refusalCode([{ code: 'meter_unavailable' }])).toBe('meter_unavailable');
    expect(refusalCode([{ errorType: 'LimitExceededError' }])).toBe('throttled');
    expect(refusalCode([{ message: 'Too Many Requests' }])).toBe('throttled');
    expect(refusalCode([{ errorType: 'UnauthorizedException' }])).toBe('unauthorized');
    expect(refusalCode([{ errorType: 'BadRequestException' }])).toBe('other');
    expect(refusalCode('capped')).toBe('other');
    expect(refusalCode(undefined)).toBe('other');
  });
});

describe("a connection's open, close and loss, each logged (the owner, 2026-12-09: resilient to dropped connections)", () => {
  const OPENED = '1970-01-01T00:00:00.000Z';

  it('logs its open, then a drop with 1006: the code, the error before it, its times and load, and tells its listeners how', async () => {
    const log = new RecordingLogger();
    const { clock, socket, connection } = await connected(log);
    expect(log.entries).toEqual([
      {
        level: 'info',
        event: 'cloud.relay_connection_opened',
        fields: {
          socket: 'doorbell',
          realtime: HOSTS.realtime,
          handshakeMs: 0,
          connectionTimeoutMs: 300_000,
          silenceBoundMs: 300_000,
        },
      },
    ]);
    const losses: ConnectionLoss[] = [];
    connection.onLost((loss) => losses.push(loss));
    const subscribing = connection.subscribe('/bell/a/h', 'tok', () => undefined);
    socket.say({ type: 'subscribe_success', id: ID1 });
    await expect(subscribing).resolves.toEqual({ ok: true });
    await clock.advance(60_000);
    socket.say({ type: 'ka' });
    await clock.advance(60_000);
    socket.say({ type: 'ka' });
    await clock.advance(30_000);
    const waiting = connection.publish('/out/a/h/s', ['e'], 'tok');
    socket.drop(1006, '', 'read ECONNRESET');
    const times = {
      openedAt: OPENED,
      lastHeardAt: '1970-01-01T00:02:00.000Z',
      openMs: 150_000,
      sinceHeardMs: 30_000,
    };
    expect(losses).toEqual([{ why: 'closed', code: 1006, reason: '', detail: 'read ECONNRESET', ...times }]);
    expect(log.entries.slice(1)).toEqual([
      {
        level: 'warn',
        event: 'cloud.relay_connection_lost',
        fields: {
          socket: 'doorbell',
          ...times,
          longestSilenceMs: 60_000,
          keepAlives: 2,
          silenceBoundMs: 150_000,
          subscriptions: 1,
          waiting: 1,
          why: 'closed',
          code: 1006,
          reason: '',
          detail: 'read ECONNRESET',
        },
      },
    ]);
    await expect(waiting).resolves.toEqual({ ok: false, code: 'lost' });
    socket.drop(1006);
    expect({ losses: losses.length, logged: log.entries.length }).toEqual({ losses: 1, logged: 2 });
  });

  it("is lost 150 s after its last message once a keep-alive has come, not at connection_ack's 300 s", async () => {
    const log = new RecordingLogger();
    const { clock, socket, connection } = await connected(log);
    const losses: ConnectionLoss[] = [];
    connection.onLost((loss) => losses.push(loss));
    await clock.advance(60_000);
    socket.say({ type: 'ka' });
    await clock.advance(149_999);
    expect(losses).toEqual([]);
    await clock.advance(1);
    expect(losses).toEqual([
      {
        why: 'silent',
        code: null,
        reason: null,
        detail: null,
        openedAt: OPENED,
        lastHeardAt: '1970-01-01T00:01:00.000Z',
        openMs: 210_000,
        sinceHeardMs: 150_000,
      },
    ]);
    expect(socket.closed).toBe(1);
    expect(log.entries.at(-1)).toEqual({
      level: 'warn',
      event: 'cloud.relay_connection_lost',
      fields: {
        socket: 'doorbell',
        openedAt: OPENED,
        lastHeardAt: '1970-01-01T00:01:00.000Z',
        openMs: 210_000,
        sinceHeardMs: 150_000,
        longestSilenceMs: 60_000,
        keepAlives: 1,
        silenceBoundMs: 150_000,
        subscriptions: 0,
        waiting: 0,
        why: 'silent',
        code: null,
        reason: null,
        detail: null,
      },
    });
    // Lost: a message after it sets no watchdog again.
    socket.say({ type: 'ka' });
    expect(clock.pending()).toEqual([]);
  });

  it('stretches the bound to 2.5 times the longest silence heard, never past the bound connection_ack names', async () => {
    const stretched = await connected();
    const lost: string[] = [];
    stretched.connection.onLost(() => lost.push('lost'));
    await stretched.clock.advance(100_000);
    stretched.socket.say({ type: 'ka' });
    await stretched.clock.advance(249_999);
    expect(lost).toEqual([]);
    await stretched.clock.advance(1);
    expect(lost).toEqual(['lost']);

    const { clock, sockets, connecting } = harness();
    const socket = sockets[0] as FakeSocket;
    socket.emit('open');
    socket.say({ type: 'connection_ack', connectionTimeoutMs: 200_000 });
    const capped = await connecting;
    const cut: string[] = [];
    capped.onLost(() => cut.push('lost'));
    await clock.advance(100_000);
    socket.say({ type: 'ka' });
    await clock.advance(199_999);
    expect(cut).toEqual([]);
    await clock.advance(1);
    expect(cut).toEqual(['lost']);
  });

  it('waits at least 150 s once a keep-alive has come, though the silence before it was shorter, and never past the bound connection_ack names', async () => {
    // A keep-alive 10 s in: 2.5 times 10 s is 25 s, but the floor holds the bound at 150 s.
    const early = await connected();
    const lost: string[] = [];
    early.connection.onLost(() => lost.push('lost'));
    await early.clock.advance(10_000);
    early.socket.say({ type: 'ka' });
    await early.clock.advance(149_999);
    expect(lost).toEqual([]);
    await early.clock.advance(1);
    expect(lost).toEqual(['lost']);

    // An acknowledgement naming 100 s: a keep-alive leaves the bound at 100 s, under the floor.
    const { clock, sockets, connecting } = harness();
    const socket = sockets[0] as FakeSocket;
    socket.emit('open');
    socket.say({ type: 'connection_ack', connectionTimeoutMs: 100_000 });
    const short = await connecting;
    const cut: string[] = [];
    short.onLost(() => cut.push('lost'));
    await clock.advance(60_000);
    socket.say({ type: 'ka' });
    await clock.advance(99_999);
    expect(cut).toEqual([]);
    await clock.advance(1);
    expect(cut).toEqual(['lost']);
  });

  it("keeps connection_ack's bound while no keep-alive has come, whatever else is heard", async () => {
    const { clock, socket, connection } = await connected();
    const lost: string[] = [];
    connection.onLost(() => lost.push('lost'));
    const subscribing = connection.subscribe('/bell/a/h', 'tok', () => undefined);
    await clock.advance(5_000);
    socket.say({ type: 'subscribe_success', id: ID1 });
    await expect(subscribing).resolves.toEqual({ ok: true });
    await clock.advance(299_999);
    expect(lost).toEqual([]);
    await clock.advance(1);
    expect(lost).toEqual(['lost']);
  });

  it('logs a close asked for as closed, never as a loss, and its listeners are not told', async () => {
    const log = new RecordingLogger();
    const { clock, socket, connection } = await connected(log);
    const losses: ConnectionLoss[] = [];
    connection.onLost((loss) => losses.push(loss));
    await clock.advance(5_000);
    connection.close();
    socket.drop(1000);
    expect(losses).toEqual([]);
    expect(log.entries.slice(1)).toEqual([
      {
        level: 'info',
        event: 'cloud.relay_connection_closed',
        fields: {
          socket: 'doorbell',
          openedAt: OPENED,
          lastHeardAt: OPENED,
          openMs: 5_000,
          sinceHeardMs: 5_000,
          longestSilenceMs: 0,
          keepAlives: 0,
          silenceBoundMs: 300_000,
          subscriptions: 0,
          waiting: 0,
        },
      },
    ]);
  });

  it("is refused, naming the close's code or the error, when dropped before its acknowledgement, and logs no loss", async () => {
    const log = new RecordingLogger();
    const closed = harness(log);
    (closed.sockets[0] as FakeSocket).emit('open');
    (closed.sockets[0] as FakeSocket).drop(1006);
    await expect(closed.connecting).rejects.toThrow(
      /^the connection to AppSync closed before it was acknowledged \(code 1006, reason "", detail none\)$/,
    );
    const failed = harness(log);
    (failed.sockets[0] as FakeSocket).drop(1006, '', 'connect ECONNREFUSED 1.2.3.4:443');
    await expect(failed.connecting).rejects.toThrow(
      /^the connection to AppSync failed before it was acknowledged \(connect ECONNREFUSED 1\.2\.3\.4:443\)$/,
    );
    expect(log.entries).toEqual([]);
  });
});

const HEARTBEAT_ACK = kindOf('heartbeat_ack') as FrameKind;
const OPEN_KIND = kindOf('open') as FrameKind;

interface Call {
  readonly channel: string;
  readonly events: readonly string[];
  readonly token: string;
  answer(outcome: Outcome): void;
}

function scheduler(random = 0.5): { clock: FakeClock; calls: Call[]; publish: PublishScheduler } {
  const clock = new FakeClock();
  const calls: Call[] = [];
  const publish = new PublishScheduler({
    clock,
    random: () => random,
    publish: (channel, events, token) =>
      new Promise((resolve) => {
        calls.push({ channel, events, token, answer: resolve });
      }),
  });
  return { clock, calls, publish };
}

function lane(channel: string, stops: string[] = []): Parameters<PublishScheduler['add']>[0] {
  return {
    channel,
    token: () => `tok-${channel}`,
    stop: (code) => {
      stops.push(`${channel}:${code}`);
    },
  };
}

describe("the connection's one publish budget (R41, A19)", () => {
  it('sends at most 20 requests in any second, the rest as the second turns', async () => {
    expect(REQUESTS_PER_SECOND).toBe(20);
    const { clock, calls, publish } = scheduler();
    const lanes = Array.from({ length: 25 }, (_, index) => publish.add(lane(`/out/${String(index)}`)));
    lanes.forEach((each) => each.enqueue(HEARTBEAT_ACK, 'e'));
    expect(calls).toHaveLength(20);
    calls.forEach((call) => {
      call.answer({ ok: true });
    });
    await clock.advance(999);
    expect(calls).toHaveLength(20);
    await clock.advance(1);
    expect(calls).toHaveLength(25);
    expect(calls.map((call) => call.channel).slice(20)).toEqual([
      '/out/20',
      '/out/21',
      '/out/22',
      '/out/23',
      '/out/24',
    ]);
  });

  it('sends at most 5 frames of one session a request, one request in flight a session, the sessions in turn', async () => {
    expect(FRAMES_PER_REQUEST).toBe(5);
    const { clock, calls, publish } = scheduler();
    const a = publish.add(lane('/out/a'));
    const b = publish.add(lane('/out/b'));
    ['a1', 'a2', 'a3'].forEach((event) => a.enqueue(HEARTBEAT_ACK, event));
    ['t1', 't2', 't3'].forEach((event) => a.enqueue(kindOf('telemetry') as FrameKind, event));
    b.enqueue(HEARTBEAT_ACK, 'b1');
    expect(calls.map((call) => [call.channel, call.events, call.token])).toEqual([
      ['/out/a', ['a1'], 'tok-/out/a'],
      ['/out/b', ['b1'], 'tok-/out/b'],
    ]);
    (calls[0] as Call).answer({ ok: true });
    await clock.advance(0);
    expect((calls[2] as Call).events).toEqual(['a2', 'a3', 't1', 't2', 't3']);
  });

  it('drops the oldest of a full drop-oldest kind and closes the session for a full close kind', async () => {
    const { clock, calls, publish } = scheduler();
    const stops: string[] = [];
    const handle = publish.add(lane('/out/a', stops));
    ['h0', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'].forEach((event) => handle.enqueue(HEARTBEAT_ACK, event));
    expect(calls.map((call) => call.events)).toEqual([['h0']]);
    expect(publish.counts).toEqual({ retried: 0, dropped: 1 });
    // The one dropped is the oldest waiting, h1: the next request carries the five newest.
    (calls[0] as Call).answer({ ok: true });
    await clock.advance(0);
    expect(calls.map((call) => call.events)).toEqual([['h0'], ['h2', 'h3', 'h4', 'h5', 'h6']]);
    (['o1', 'o2', 'o3', 'o4', 'o5'] as const).forEach((event) => {
      expect(handle.enqueue(OPEN_KIND, event)).toBe(true);
    });
    expect(handle.enqueue(OPEN_KIND, 'o6')).toBe(false);
    expect(stops).toEqual(['/out/a:queue_full']);
  });

  it('retries a throttled or meter_unavailable request after a random delay under a doubling ceiling, 6 attempts', async () => {
    expect([1, 2, 3, 4, 5, 6, 7].map(retryCeilingMs)).toEqual([250, 500, 1_000, 2_000, 4_000, 8_000, 8_000]);
    const { clock, calls, publish } = scheduler(0.5);
    publish.add(lane('/out/a')).enqueue(HEARTBEAT_ACK, 'e');
    (calls[0] as Call).answer({ ok: false, code: 'throttled' });
    await clock.advance(124);
    expect(calls).toHaveLength(1);
    await clock.advance(1);
    expect(calls).toHaveLength(2);
    (calls[1] as Call).answer({ ok: false, code: 'meter_unavailable' });
    await clock.advance(250);
    expect(calls).toHaveLength(3);
    (calls[2] as Call).answer({ ok: false, code: 'throttled' });
    await clock.advance(500);
    (calls[3] as Call).answer({ ok: false, code: 'throttled' });
    await clock.advance(1_000);
    (calls[4] as Call).answer({ ok: false, code: 'throttled' });
    await clock.advance(2_000);
    expect(calls).toHaveLength(6);
    (calls[5] as Call).answer({ ok: false, code: 'throttled' });
    await clock.advance(10_000);
    expect(calls).toHaveLength(6);
    expect(publish.counts).toEqual({ retried: 5, dropped: 1 });
  });

  it('tells the lane how each request ended: accepted, refused and to be retried, and dropped after the last attempt', async () => {
    const { clock, calls, publish } = scheduler(0.5);
    const told: unknown[] = [];
    const handle = publish.add({ ...lane('/out/a'), answered: (report) => told.push(report) });
    handle.enqueue(HEARTBEAT_ACK, 'e1');
    await clock.advance(40);
    (calls[0] as Call).answer({ ok: true });
    await clock.advance(0);
    expect(told).toEqual([{ kinds: ['heartbeat_ack'], accepted: 1, code: null, attempt: 1, ms: 40, dropped: false }]);
    // Two frames in one request of which AppSync says it took one: told so, and not retried.
    handle.enqueue(HEARTBEAT_ACK, 'e2');
    handle.enqueue(OPEN_KIND, 'e3');
    handle.enqueue(HEARTBEAT_ACK, 'e4');
    (calls[1] as Call).answer({ ok: true });
    await clock.advance(0);
    (calls[2] as Call).answer({ ok: true, accepted: 1 });
    await clock.advance(0);
    expect(told.slice(1)).toEqual([
      { kinds: ['heartbeat_ack'], accepted: 1, code: null, attempt: 1, ms: 0, dropped: false },
      { kinds: [OPEN_KIND.kind, 'heartbeat_ack'], accepted: 1, code: null, attempt: 1, ms: 0, dropped: false },
    ]);
    // Six throttled attempts: five to be retried, the sixth dropped, which nothing said before.
    handle.enqueue(HEARTBEAT_ACK, 'e5');
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      (calls[2 + attempt] as Call).answer({ ok: false, code: 'throttled' });
      // Exactly the retry's delay: half its ceiling, so each attempt is answered the instant it is sent.
      await clock.advance(retryCeilingMs(attempt) / 2);
    }
    expect(told.slice(3)).toEqual(
      [1, 2, 3, 4, 5, 6].map((attempt) => ({
        kinds: ['heartbeat_ack'],
        accepted: 0,
        code: 'throttled',
        attempt,
        ms: 0,
        dropped: attempt === 6,
      })),
    );
  });

  it.each(['capped', 'lost', 'unauthorized'] as const)(
    'tells the lane of a request refused %s as dropped, before it is stopped',
    async (code) => {
      const { clock, calls, publish } = scheduler();
      const order: unknown[] = [];
      const handle = publish.add({
        channel: '/out/a',
        token: () => 'tok',
        asked: () => order.push('asked'),
        answered: (report) => order.push(report),
        stop: (why) => order.push(`stop ${why}`),
      });
      handle.enqueue(HEARTBEAT_ACK, 'e1');
      await clock.advance(25);
      (calls[0] as Call).answer({ ok: false, code });
      await clock.advance(60_000);
      expect(order).toEqual([
        'asked',
        { kinds: ['heartbeat_ack'], accepted: 0, code, attempt: 1, ms: 25, dropped: true },
        `stop ${code}`,
      ]);
    },
  );

  it('gives up the frames of a request with no answer and serves the lane on, but stops one that carried a frame it cannot do without', async () => {
    const { clock, calls, publish } = scheduler();
    const order: unknown[] = [];
    const handle = publish.add({
      ...lane('/out/a'),
      settled: (each) => order.push(...each),
      stop: (why) => order.push(`stop ${why}`),
    });
    handle.enqueue(HEARTBEAT_ACK, 'e1');
    handle.enqueue(HEARTBEAT_ACK, 'e2');
    expect(handle.waiting('heartbeat_ack')).toBe(1);
    (calls[0] as Call).answer({ ok: false, code: 'no_answer' });
    await clock.advance(0);
    expect(order).toEqual(['e1']);
    expect([calls.length, handle.waiting('heartbeat_ack')]).toEqual([2, 0]);
    (calls[1] as Call).answer({ ok: true });
    await clock.advance(0);
    expect([order, publish.counts]).toEqual([['e1', 'e2'], { retried: 0, dropped: 1 }]);
    handle.enqueue({ ...HEARTBEAT_ACK, kind: 'ch_reply', whenFull: 'close' }, 'e3');
    (calls[2] as Call).answer({ ok: false, code: 'no_answer' });
    await clock.advance(0);
    expect(order).toEqual(['e1', 'e2', 'e3', 'stop no_answer']);
  });

  it('tells the lane how many frames of a refused request AppSync took', async () => {
    const { clock, calls, publish } = scheduler();
    const told: unknown[] = [];
    const handle = publish.add({ ...lane('/out/a'), answered: (report) => told.push(report) });
    handle.enqueue(HEARTBEAT_ACK, 'e1');
    (calls[0] as Call).answer({ ok: false, code: 'capped', accepted: 1 });
    await clock.advance(0);
    expect(told).toEqual([{ kinds: ['heartbeat_ack'], accepted: 1, code: 'capped', attempt: 1, ms: 0, dropped: true }]);
  });

  it('tells the lane of a request answered after the lane was taken out, its refusal as dropped', async () => {
    const { clock, calls, publish } = scheduler();
    const told: unknown[] = [];
    const handle = publish.add({ ...lane('/out/a'), answered: (report) => told.push(report) });
    handle.enqueue(HEARTBEAT_ACK, 'e1');
    handle.remove();
    (calls[0] as Call).answer({ ok: false, code: 'throttled' });
    await clock.advance(10_000);
    expect(calls).toHaveLength(1);
    expect(told).toEqual([
      { kinds: ['heartbeat_ack'], accepted: 0, code: 'throttled', attempt: 1, ms: 0, dropped: true },
    ]);
  });

  it('never retries capped or already_subscribed: the session is told and the frames dropped', async () => {
    const { clock, calls, publish } = scheduler();
    const stops: string[] = [];
    publish.add(lane('/out/a', stops)).enqueue(HEARTBEAT_ACK, 'e');
    publish.add(lane('/out/b', stops)).enqueue(HEARTBEAT_ACK, 'e');
    (calls[0] as Call).answer({ ok: false, code: 'capped' });
    (calls[1] as Call).answer({ ok: false, code: 'already_subscribed' });
    await clock.advance(60_000);
    expect(calls).toHaveLength(2);
    expect(stops).toEqual(['/out/a:capped', '/out/b:already_subscribed']);
    expect(publish.counts).toEqual({ retried: 0, dropped: 2 });
  });

  it('serves a removed session never again, and drops what it had waiting', async () => {
    const { clock, calls, publish } = scheduler();
    const handle = publish.add(lane('/out/a'));
    ['e1', 'e2'].forEach((event) => handle.enqueue(HEARTBEAT_ACK, event));
    handle.remove();
    expect(handle.enqueue(HEARTBEAT_ACK, 'e3')).toBe(false);
    (calls[0] as Call).answer({ ok: true });
    await clock.advance(1_000);
    expect(calls).toHaveLength(1);
    expect(publish.counts).toEqual({ retried: 0, dropped: 1 });
  });
});

const HOST_ID = Buffer.alloc(16, 0x0f).toString('base64url');
const HST = '0f'.repeat(16);
const ACCT = 'a1'.repeat(20);
const OCAL = 'ca'.repeat(20);
const PEM = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .publicKey.export({ type: 'spki', format: 'pem' })
  .toString();
const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
const HOST_CLAIMS = { aud: 'sa-relay', rol: 'host', acct: ACCT, hst: HST, stg: 'beta', iat: 1_000, exp: 1_300 };
const token = (claims: Record<string, unknown>): string =>
  `${b64({ alg: 'RS256', kid: 'k1', typ: 'sa-relay+jwt' })}.${b64(claims)}.sig`;
/** A beta stage bucket's host as the mint names it: AWS's documentation account, not the company's. */
const BUCKET = 'sa-beta-data-123456789012.s3.us-west-2.amazonaws.com';
const BUCKET_REFUSED = "bucket is not the stage's own data bucket in us-west-2";
const GRANT = {
  token: token(HOST_CLAIMS),
  acct: ACCT,
  hst: HST,
  ocal: OCAL,
  keys: [{ kid: 'k1', publicKey: PEM }],
  hosts: HOSTS,
  channels: false,
  grants: [],
};

describe("the mint's answer (R23, R40, R42, R49)", () => {
  it("names the host's hst as the hex of its id's 16 bytes", () => {
    expect(hstOfHostId(HOST_ID)).toBe(HST);
  });

  it('is read whole for this host, its stage and life from the token', () => {
    const parsed = parseGrant(GRANT, HOST_ID);
    expect(parsed).toMatchObject({
      ok: true,
      grant: {
        token: GRANT.token,
        stage: 'beta',
        lifetimeSeconds: 300,
        acct: ACCT,
        hst: HST,
        ocal: OCAL,
        hosts: HOSTS,
        channels: false,
        grants: [],
      },
    });
    expect(parsed.ok && [...parsed.grant.keys.keys()]).toEqual(['k1']);
  });

  it('keeps the bucket host the mint names, whole, and none when the mint names none (D280)', () => {
    const named = parseGrant({ ...GRANT, artifacts: true, bucket: BUCKET }, HOST_ID);
    expect(named.ok && named.grant.bucket).toBe(BUCKET);
    const unnamed = parseGrant({ ...GRANT, artifacts: true }, HOST_ID);
    expect(unnamed.ok && unnamed.grant.artifacts).toBe(true);
    expect(unnamed.ok && unnamed.grant.bucket).toBeUndefined();
  });

  it('reads a prod bucket for a prod token and refuses a beta one', () => {
    const prod = { ...GRANT, token: token({ ...HOST_CLAIMS, stg: 'prod' }) };
    const own = parseGrant({ ...prod, bucket: BUCKET.replace('-beta-', '-prod-') }, HOST_ID);
    expect(own.ok && own.grant.bucket).toBe(BUCKET.replace('-beta-', '-prod-'));
    expect(parseGrant({ ...prod, bucket: BUCKET }, HOST_ID)).toEqual({ ok: false, why: BUCKET_REFUSED });
  });

  it.each([
    ['another host', { ...GRANT, hst: '1f'.repeat(16) }, "hst is not this host's"],
    ['an acct not of its form', { ...GRANT, acct: 'A1'.repeat(20) }, 'acct or ocal is not of its form'],
    // CC5's R43 (A6): with no ocal there is no grant held, so no owner's ring is acted on.
    ['no ocal', { ...GRANT, ocal: undefined }, 'acct or ocal is not of its form'],
    ['an ocal not of its form', { ...GRANT, ocal: 'CA'.repeat(20) }, 'acct or ocal is not of its form'],
    [
      'a tab token',
      { ...GRANT, token: token({ ...HOST_CLAIMS, rol: 'tab' }) },
      'the token is not a host token for this host',
    ],
    [
      'a token for another account',
      { ...GRANT, token: token({ ...HOST_CLAIMS, acct: 'b2'.repeat(20) }) },
      'the token is not a host token for this host',
    ],
    [
      'an expired-at-birth token',
      { ...GRANT, token: token({ ...HOST_CLAIMS, exp: 1_000 }) },
      'the token is not a host token for this host',
    ],
    [
      'a short RSA key',
      {
        ...GRANT,
        keys: [
          {
            kid: 'k1',
            publicKey: generateKeyPairSync('rsa', { modulusLength: 1024 })
              .publicKey.export({ type: 'spki', format: 'pem' })
              .toString(),
          },
        ],
      },
      'the relay public keys are not RSA keys of 2,048 bits or more',
    ],
    ['no keys', { ...GRANT, keys: [] }, 'the relay public keys are not RSA keys of 2,048 bits or more'],
    [
      'an Event API in another region (R23)',
      { ...GRANT, hosts: { ...HOSTS, http: 'abc.appsync-api.us-east-1.amazonaws.com' } },
      'the Event API names are not AppSync names in us-west-2',
    ],
    [
      'a realtime name that is not AppSync',
      { ...GRANT, hosts: { ...HOSTS, realtime: 'evil.example' } },
      'the Event API names are not AppSync names in us-west-2',
    ],
    ['channels not a boolean', { ...GRANT, channels: 'yes' }, 'channels is not a boolean'],
    ['a bucket that is no string', { ...GRANT, bucket: 7 }, BUCKET_REFUSED],
    ['a bucket host that is not S3', { ...GRANT, bucket: 'evil.example' }, BUCKET_REFUSED],
    ['a bucket of the other stage (R5)', { ...GRANT, bucket: BUCKET.replace('-beta-', '-prod-') }, BUCKET_REFUSED],
    ['a bucket in another region', { ...GRANT, bucket: BUCKET.replace('us-west-2', 'us-east-1') }, BUCKET_REFUSED],
    ['a bucket with a path', { ...GRANT, bucket: `${BUCKET}/x` }, BUCKET_REFUSED],
    ['a bucket in capitals', { ...GRANT, bucket: BUCKET.toUpperCase() }, BUCKET_REFUSED],
    ['a bucket of 11 digits', { ...GRANT, bucket: BUCKET.replace('123456789012', '12345678901') }, BUCKET_REFUSED],
    ['a bucket of the empty string', { ...GRANT, bucket: '' }, BUCKET_REFUSED],
    [
      'a grant not of its form',
      { ...GRANT, grants: [{ cal: OCAL, role: 'Owner', userName: 'x' }] },
      'grants is not a list of grants',
    ],
  ])('is refused for %s', (_, body, why) => {
    expect(parseGrant(body, HOST_ID)).toEqual({ ok: false, why });
  });

  const SIGNER: RequestSigner = { headers: (method, path) => ({ 'x-sa-signature': `${method} ${path}` }) };

  function request(
    status: number,
    body: unknown,
  ): { calls: [string, RequestInit][]; answer: ReturnType<ReturnType<typeof relayTokenRequest>> } {
    const calls: [string, RequestInit][] = [];
    const clock = new FakeClock();
    const ask = relayTokenRequest({
      fetch: (url, init) => {
        calls.push([url instanceof Request ? url.url : url.toString(), init ?? {}]);
        return Promise.resolve(new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }));
      },
      schedule: clock.schedule,
    });
    return { calls, answer: ask('https://api.example', HOST_ID, SIGNER, 'host-token', new AbortController().signal) };
  }

  it('is asked by POST with the host token and the signature, never following a redirect', async () => {
    const { calls, answer } = request(200, GRANT);
    await expect(answer).resolves.toMatchObject({ kind: 'ok', grant: { acct: ACCT } });
    expect(calls).toHaveLength(1);
    const [url, init] = calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.example/hosts/relay-token');
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('error');
    expect(init.headers).toEqual({ authorization: 'Bearer host-token', 'x-sa-signature': 'POST /hosts/relay-token' });
  });

  it.each([
    [404, { error: 'not_found' }, { kind: 'off' }],
    [
      429,
      { error: 'capped', scope: 'server', until: '2026-11-29T00:00:00.000Z' },
      {
        kind: 'capped',
        scope: 'server',
        until: '2026-11-29T00:00:00.000Z',
      },
    ],
    [
      429,
      { error: 'capped', scope: 'planet', until: '2026-11-29T00:00:00.000Z' },
      {
        kind: 'failed',
        detail: 'the mint answered capped without a scope and a time',
      },
    ],
    [429, { error: 'throttled' }, { kind: 'unavailable', status: 429 }],
    [503, 'gateway', { kind: 'unavailable', status: 503 }],
    [401, { error: 'unbound' }, { kind: 'unbound', code: 'unbound' }],
    [401, { error: 'expired' }, { kind: 'unbound', code: 'expired' }],
    [
      409,
      { error: 'clock_skew', serverTime: '2026-11-28T12:00:00.000Z' },
      {
        kind: 'clock_skew',
        serverTime: Date.parse('2026-11-28T12:00:00.000Z'),
      },
    ],
    [403, { error: 'forbidden' }, { kind: 'failed', detail: 'the mint answered 403 outside its contract' }],
    [200, 'not json', { kind: 'failed', detail: 'the mint answered 200 with no JSON object' }],
    [200, { ...GRANT, hst: '1f'.repeat(16) }, { kind: 'failed', detail: "the mint's answer: hst is not this host's" }],
  ])('answers %i %j as data', async (status, body, expected) => {
    await expect(request(status, body).answer).resolves.toEqual(expected);
  });

  it('refuses an answer over 64 KiB, and one that never comes is unreachable', async () => {
    await expect(request(200, 'x'.repeat(65_537)).answer).resolves.toEqual({
      kind: 'failed',
      detail: 'the mint answered over 64 KiB',
    });
    const clock = new FakeClock();
    const ask = relayTokenRequest({
      fetch: (_, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(init.signal?.reason as Error);
          });
        }),
      schedule: clock.schedule,
    });
    const answer = ask('https://api.example', HOST_ID, SIGNER, 'host-token', new AbortController().signal);
    expect(clock.pending()).toEqual([30_000]);
    await clock.advance(30_000);
    await expect(answer).resolves.toEqual({ kind: 'unreachable', detail: 'no answer within 30 s' });
  });
});
