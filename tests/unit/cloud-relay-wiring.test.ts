// The host's relay as the doorbell's notices and the stored switches drive it (Cloud Connect 2, the web plan's R16, R17,
// R21, R23, R25, R38; A8's notice, ring and lifetime clauses, A9's `live off` and address clauses, A10's `end` and
// unbound clauses). `cloud-relay.test.ts` holds the relay's own lifecycle; this file holds what it leaves to the seams
// between the pieces: a signed notice delivered on the doorbell and on every other subscription, an `end` of each scope
// through the relay, a dropped notice logged by its reason a line a minute (the stage run stg-mxsuaig2-0c3319), a refusal as unbound with sessions open, `live off` with one open, the reconnect delays' jitter, the
// work the daemon holds, and the mint's own request function in front of the relay. AppSync is a fake socket that
// answers as the Event API does, the mint a fake request, the clock fake.

import { createSign, generateKeyPairSync } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import type { BoundHost } from '../../src/daemon/cloud/binding.js';
import { parseGrant, relayTokenRequest, type RelayTokenAnswer } from '../../src/daemon/cloud/relay-api.js';
import { newHostSessionKey } from '../../src/daemon/cloud/relay-crypto.js';
import type { RelaySettings } from '../../src/daemon/cloud/relay-settings.js';
import type { SocketLike } from '../../src/daemon/cloud/relay-socket.js';
import { FIRST_RECONNECT_MS, Relay, SETTINGS_POLL_MS } from '../../src/daemon/cloud/relay.js';
import { newHostKey } from '../../src/daemon/cloud/signature.js';
import { DaemonLifetime, type LifetimeStop } from '../../src/daemon/lifetime.js';
import { ManualSchedule, RecordingLogger } from '../helpers/fakes.js';
import { taken } from '../helpers/publish-taken.js';

class FakeClock {
  at = Date.parse('2026-11-28T12:00:00.000Z');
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

  /**
   * Runs every timer due by `at + ms` in time order. Between two timers it lets the work a timer began run to its end
   * by one turn of the event loop, which drains every promise and microtask (nothing the relay does here waits on a
   * real timer), so that hours of 2 s settings polls take a fraction of a second; a full settle comes before and after.
   */
  async advance(ms: number): Promise<void> {
    await settle();
    const until = this.at + ms;
    for (let due = this.next(until); due !== undefined; due = this.next(until)) {
      const running = due;
      this.timers = this.timers.filter((each) => each !== running);
      this.at = running.at;
      running.run();
      await turn();
    }
    this.at = until;
    await settle();
  }

  private next(until: number): { at: number; run: () => void; cancelled: boolean; seq: number } | undefined {
    this.timers = this.timers.filter((each) => !each.cancelled);
    return this.timers.filter((each) => each.at <= until).sort((a, b) => a.at - b.at || a.seq - b.seq)[0];
  }
}

/** One turn of the event loop: every pending microtask and promise callback runs first. */
async function turn(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

/** AppSync's half of the protocol: it acknowledges the connection, each subscribe and each publish. */
class FakeAppSync implements SocketLike {
  readyState = 0;
  readonly sent: Record<string, unknown>[] = [];
  private readonly listeners = new Map<string, ((event: { readonly data: unknown }) => void)[]>();

  constructor(readonly url: string) {
    queueMicrotask(() => {
      this.readyState = 1;
      this.emit('open');
    });
  }
  send(data: string): void {
    const message = JSON.parse(data) as Record<string, unknown>;
    this.sent.push(message);
    const id = message['id'];
    if (message['type'] === 'connection_init') this.say({ type: 'connection_ack', connectionTimeoutMs: 1e12 });
    if (message['type'] === 'subscribe') this.say({ type: 'subscribe_success', id });
    if (message['type'] === 'publish')
      this.say({ type: 'publish_success', id, successful: taken(message), failed: [] });
  }
  close(): void {
    this.readyState = 3;
  }
  addEventListener(type: string, listener: (event: { readonly data: unknown }) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  emit(type: string, data?: unknown): void {
    (this.listeners.get(type) ?? []).forEach((listener) => {
      listener({ data });
    });
  }
  say(message: unknown): void {
    queueMicrotask(() => {
      this.emit('message', JSON.stringify(message));
    });
  }
  /** Delivers an event on the subscription to `channel`; with none, as AppSync would for an id nobody holds. */
  deliver(channel: string, event: unknown): void {
    const id = this.sent.find((each) => each['type'] === 'subscribe' && each['channel'] === channel)?.['id'];
    this.emit('message', JSON.stringify({ type: 'data', id, event: JSON.stringify(event) }));
  }
  /** The channels subscribed now: each subscribe, less each unsubscribe. */
  subscriptions(): unknown[] {
    const left = new Set(this.sent.filter((each) => each['type'] === 'unsubscribe').map((each) => each['id']));
    return this.sent
      .filter((each) => each['type'] === 'subscribe' && !left.has(each['id']))
      .map((each) => each['channel']);
  }
  /** Every channel ever subscribed to, in order. */
  everSubscribed(): unknown[] {
    return this.sent.filter((each) => each['type'] === 'subscribe').map((each) => each['channel']);
  }
  published(): { channel: unknown; events: unknown }[] {
    return this.sent
      .filter((each) => each['type'] === 'publish')
      .map((each) => ({ channel: each['channel'], events: each['events'] }));
  }
}

const RSA = generateKeyPairSync('rsa', { modulusLength: 2048 });
const OTHER_RSA = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = RSA.publicKey.export({ type: 'spki', format: 'pem' }).toString();
const HOST_ID = Buffer.alloc(16, 0x0f).toString('base64url');
const HST = '0f'.repeat(16);
const ACCT = 'a1'.repeat(20);
const CAL_A = 'ca'.repeat(20);
const CAL_B = 'cb'.repeat(20);
const BELL = `/bell/${ACCT}/${HST}`;
const HOSTS = {
  http: 'abcdefghijklmnopqrstuvwxyz.appsync-api.us-west-2.amazonaws.com',
  realtime: 'abcdefghijklmnopqrstuvwxyz.appsync-realtime-api.us-west-2.amazonaws.com',
};
const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');

function signed(typ: string, claims: Record<string, unknown>, key: typeof RSA.privateKey = RSA.privateKey): string {
  const input = `${b64({ alg: 'RS256', kid: 'k1', typ })}.${b64(claims)}`;
  return `${input}.${createSign('RSA-SHA256').update(input).sign(key).toString('base64url')}`;
}

/** An AppSync that refuses: the connection (`connection_error`) or, once connected, every subscribe. */
class RefusingAppSync extends FakeAppSync {
  constructor(
    url: string,
    private readonly refuses: 'connection' | 'subscribe',
  ) {
    super(url);
  }
  override send(data: string): void {
    const message = JSON.parse(data) as Record<string, unknown>;
    if (this.refuses === 'connection' && message['type'] === 'connection_init') {
      this.sent.push(message);
      this.say({ type: 'connection_error', errors: [{ errorType: 'UnauthorizedException' }] });
      return;
    }
    if (this.refuses === 'subscribe' && message['type'] === 'subscribe') {
      this.sent.push(message);
      this.say({
        type: 'subscribe_error',
        id: message['id'],
        errors: [{ errorType: 'CustomErrorException', message: 'other' }],
      });
      return;
    }
    super.send(data);
  }
}

function hostClaims(clock: FakeClock, life: number): Record<string, unknown> {
  const iat = Math.floor(clock.now() / 1000);
  return { aud: 'sa-relay', rol: 'host', acct: ACCT, hst: HST, stg: 'beta', iat, exp: iat + life };
}

/** The mint's 200 body, as `POST /hosts/relay-token` gives it; `omit` leaves fields out. */
function mintBody(
  clock: FakeClock,
  life = 300,
  change: Record<string, unknown> = {},
  omit: readonly string[] = [],
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    token: signed('sa-relay+jwt', hostClaims(clock, life)),
    acct: ACCT,
    hst: HST,
    ocal: CAL_A,
    keys: [{ kid: 'k1', publicKey: PEM }],
    hosts: HOSTS,
    channels: false,
    grants: [{ cal: CAL_B, role: 'operator', userName: 'second' }],
    ...change,
  };
  omit.forEach((name) => Reflect.deleteProperty(body, name));
  return body;
}

function grantAnswer(clock: FakeClock, life = 300): RelayTokenAnswer {
  const parsed = parseGrant(mintBody(clock, life), HOST_ID);
  if (!parsed.ok) throw new Error(parsed.why);
  return { kind: 'ok', grant: parsed.grant };
}

interface NoticeOptions {
  readonly typ?: string;
  readonly key?: typeof RSA.privateKey;
  readonly claims?: Record<string, unknown>;
  readonly age?: number;
}

/** A signed notice as the cloud forms it; `claims` change or add fields, `age` is how many seconds ago it was issued. */
function notice(
  clock: FakeClock,
  kind: 'ring' | 'end',
  fields: Record<string, unknown>,
  options: NoticeOptions = {},
): string {
  const iat = Math.floor(clock.now() / 1000) - (options.age ?? 0);
  return signed(
    options.typ ?? 'sa-relay-notice+jwt',
    {
      aud: 'sa-relay-notice',
      knd: kind,
      stg: 'beta',
      acct: ACCT,
      hst: HST,
      iat,
      exp: iat + 30,
      ...fields,
      ...options.claims,
    },
    options.key,
  );
}

const sidOf = (n: number): string => n.toString(16).padStart(32, '0');
const jtiOf = (n: number): string => (n + 0x1000).toString(16).padStart(32, '0');

function ring(clock: FakeClock, n: number, cal = CAL_A, options: NoticeOptions = {}): string {
  return notice(
    clock,
    'ring',
    {
      jti: jtiOf(n),
      sid: sidOf(n),
      cal,
      srol: cal === CAL_A ? 'owner' : 'operator',
      tpk: newHostSessionKey().publicKey.toString('base64url'),
    },
    options,
  );
}

function end(clock: FakeClock, n: number, scope: Record<string, unknown>): string {
  return notice(clock, 'end', { jti: jtiOf(n), ...scope });
}

const HOST: BoundHost = {
  binding: {
    cloud: 'https://api.example',
    hostId: HOST_ID,
    name: 'studio',
    userName: 'owner',
    tokenExpiresAt: '2027-01-01T00:00:00.000Z',
    boundAt: '2026-11-28T00:00:00.000Z',
  },
  key: newHostKey(),
  token: 'host-token',
};

interface World {
  readonly clock: FakeClock;
  readonly logger: RecordingLogger;
  readonly relay: Relay;
  readonly sockets: FakeAppSync[];
  readonly asked: number[];
  /** How many times the relay has read the stored switches. */
  reads: number;
  readonly events: string[];
  settings: RelaySettings;
}

interface WorldOptions {
  readonly answers?: ((clock: FakeClock) => RelayTokenAnswer)[];
  readonly random?: () => number;
  /** The fake AppSync each connection opens; the one that acknowledges everything by default. */
  readonly socket?: (url: string) => FakeAppSync;
  /** What the relay's `begin` calls after recording it: the real daemon lifetime's, where a test gives one. */
  readonly begin?: () => () => void;
  /** Replaces the fake mint with a request function of the world's own, given the clock. */
  readonly requestToken?: (clock: FakeClock, asked: number[]) => ConstructorParameters<typeof Relay>[0]['requestToken'];
}

function relayWorld(options: WorldOptions = {}): World {
  const clock = new FakeClock();
  const logger = new RecordingLogger();
  const answers = [...(options.answers ?? [grantAnswer])];
  const asked: number[] = [];
  const w = {
    clock,
    logger,
    sockets: [] as FakeAppSync[],
    asked,
    reads: 0,
    events: [] as string[],
    settings: { hostId: HOST_ID, live: true, telemetry: false, sharing: true } as RelaySettings,
  };
  const relay = new Relay({
    clock,
    logger,
    readHost: () => Promise.resolve(HOST),
    files: {
      settings: () => {
        w.reads += 1;
        return Promise.resolve(w.settings);
      },
      writeStatus: () => Promise.resolve(),
    },
    requestToken:
      options.requestToken?.(clock, asked) ??
      (() => {
        asked.push(clock.now());
        const next = answers.length > 1 ? answers.shift() : answers[0];
        return Promise.resolve((next ?? grantAnswer)(clock));
      }),
    open: (url) => {
      const socket = options.socket?.(url) ?? new FakeAppSync(url);
      w.sockets.push(socket);
      return socket;
    },
    random: options.random ?? (() => 0),
    checkinNow: () => {
      w.events.push('checkin');
    },
    begin: () => {
      w.events.push('begin');
      const release = options.begin?.();
      return () => {
        w.events.push('release');
        release?.();
      };
    },
    caps: () => ({ memory: 'os', unified: false }),
    sample: () => Promise.resolve(undefined),
  });
  return Object.assign(w, { relay });
}

async function started(options: WorldOptions = {}): Promise<World & { readonly socket: FakeAppSync }> {
  const w = relayWorld(options);
  await w.relay.start();
  await settle();
  return Object.assign(w, { socket: w.sockets[0] as FakeAppSync });
}

/** Delivers `value` on the doorbell and lets what follows from it settle. */
async function ringBell(w: World & { readonly socket: FakeAppSync }, value: unknown): Promise<void> {
  w.socket.deliver(BELL, value);
  await settle();
}

const inOf = (n: number): string => `/in/${ACCT}/${HST}/${sidOf(n)}`;
const outOf = (n: number): string => `/out/${ACCT}/${HST}/${sidOf(n)}`;

describe('a ring acts only from the doorbell subscription, and only when it passes R38 (R16, R38; A8)', () => {
  it('opens a session for a valid ring on the doorbell, and ignores the same ring on any other subscription', async () => {
    const w = await started();
    await ringBell(w, ring(w.clock, 1));
    expect(w.relay.openSessions).toBe(1);
    expect(w.socket.subscriptions()).toEqual([BELL, inOf(1)]);
    const before = w.socket.published();
    // On the session's own `in` subscription the ring is a string where an envelope belongs.
    w.socket.deliver(inOf(1), ring(w.clock, 2));
    // On a channel nobody subscribed to, and on the session's `out`, which the host publishes on and never reads.
    w.socket.deliver(`/in/${ACCT}/${HST}/${sidOf(3)}`, ring(w.clock, 3));
    w.socket.deliver(outOf(1), ring(w.clock, 4));
    w.socket.deliver(`/bell/${ACCT}/${'1f'.repeat(16)}`, ring(w.clock, 5));
    await settle();
    expect(w.relay.openSessions).toBe(1);
    expect(w.socket.everSubscribed()).toEqual([BELL, inOf(1)]);
    expect(w.socket.published()).toEqual(before);
    await ringBell(w, ring(w.clock, 6));
    expect(w.relay.openSessions).toBe(2);
  });

  it('drops a notice that is unsigned, signed by another key, of another type, expired, or for another acct or hst, deriving nothing', async () => {
    const w = await started();
    const bad = [
      'a.b.',
      ring(w.clock, 1, CAL_A, { key: OTHER_RSA.privateKey }),
      ring(w.clock, 2, CAL_A, { typ: 'sa-relay+jwt' }),
      ring(w.clock, 3, CAL_A, { age: 36 }),
      ring(w.clock, 4, CAL_A, { claims: { acct: 'b2'.repeat(20) } }),
      ring(w.clock, 5, CAL_A, { claims: { hst: '1f'.repeat(16) } }),
      ring(w.clock, 6, CAL_A, { claims: { aud: 'sa-relay' } }),
      ring(w.clock, 7, CAL_A, { claims: { stg: 'prod' } }),
    ];
    for (const each of bad) await ringBell(w, each);
    expect(w.relay.drops.get('notice')).toBe(bad.length);
    // Each reason's first is logged, never the notice; another of the same reason within a minute is counted only.
    expect(
      w.logger.entries.filter((entry) => entry.event === 'cloud.notice_dropped').map(({ fields }) => ({ ...fields })),
    ).toEqual(
      ['malformed', 'bad-signature', 'wrong-type', 'expired', 'not-mine', 'wrong-audience', 'wrong-stage'].map(
        (reason) => ({ reason, skipped: 0 }),
      ),
    );
    await w.clock.advance(60_000);
    await ringBell(w, ring(w.clock, 8, CAL_A, { claims: { acct: 'b2'.repeat(20) } }));
    expect(
      w.logger.entries
        .filter((entry) => entry.event === 'cloud.notice_dropped')
        .map(({ fields }) => ({ ...fields }))
        .at(-1),
    ).toEqual({ reason: 'not-mine', skipped: 1 });
    expect(w.relay.openSessions).toBe(0);
    // A key is derived only on the way to a subscription or a published `hello`: neither happened.
    expect(w.socket.everSubscribed()).toEqual([BELL]);
    expect(w.socket.published()).toEqual([]);
    expect(w.events).toEqual([]);
    // The same ring, signed as the cloud signs it, is acted on.
    await ringBell(w, ring(w.clock, 8));
    expect(w.relay.openSessions).toBe(1);
    expect(w.socket.published().map((each) => each.channel)).toEqual([outOf(8)]);
  });

  it('drops a repeated jti and a repeated sid, deriving nothing and publishing nothing for them', async () => {
    const w = await started();
    await ringBell(w, ring(w.clock, 1));
    expect(w.socket.published()).toHaveLength(1);
    // The same notice again; another sid under the same jti; the same sid under another jti.
    await ringBell(w, ring(w.clock, 1));
    await ringBell(
      w,
      notice(w.clock, 'ring', {
        jti: jtiOf(1),
        sid: sidOf(2),
        cal: CAL_A,
        srol: 'owner',
        tpk: newHostSessionKey().publicKey.toString('base64url'),
      }),
    );
    await ringBell(
      w,
      notice(w.clock, 'ring', {
        jti: jtiOf(3),
        sid: sidOf(1),
        cal: CAL_A,
        srol: 'owner',
        tpk: newHostSessionKey().publicKey.toString('base64url'),
      }),
    );
    expect(w.relay.openSessions).toBe(1);
    expect(w.socket.everSubscribed()).toEqual([BELL, inOf(1)]);
    expect(w.socket.published()).toHaveLength(1);
  });

  it('holds the daemon awake while any session is open and releases it with the last, never for the doorbell alone (R17)', async () => {
    const w = await started();
    await w.clock.advance(60_000);
    expect(w.events).toEqual([]);
    await ringBell(w, ring(w.clock, 1));
    await ringBell(w, ring(w.clock, 2, CAL_B));
    expect(w.relay.openSessions).toBe(2);
    expect(w.relay.checkinState()).toBe('listening');
    expect(w.events).toEqual(['begin']);
    await ringBell(w, end(w.clock, 20, { scp: 'sid', sid: sidOf(1) }));
    expect(w.relay.openSessions).toBe(1);
    expect(w.events).toEqual(['begin']);
    await ringBell(w, end(w.clock, 21, { scp: 'all' }));
    expect(w.relay.openSessions).toBe(0);
    expect(w.events).toEqual(['begin', 'release']);
    expect(w.socket.subscriptions()).toEqual([BELL]);
  });
});

describe('the relay against the real DaemonLifetime (R17; A8)', () => {
  /**
   * The model bound of these runs, short, so the lifetime checks every 4 s. The daemon has no idle stop (idle-shutdown
   * R3 as amended 2026-12-05): an open session is read as activity, the last-activity time the check-in sends.
   */
  const MODEL_IDLE_MS = 4_000;

  /** A relay whose `begin` is a real DaemonLifetime's, on the world's clock; `stops` holds every stop it asked for. */
  async function withLifetime(): Promise<{
    readonly w: World & { readonly socket: FakeAppSync };
    readonly lifetime: DaemonLifetime;
    readonly from: number;
    readonly stops: LifetimeStop[];
  }> {
    const stops: LifetimeStop[] = [];
    // The relay is made first, for its clock; its `begin` reaches the lifetime made just after.
    const held: { lifetime?: DaemonLifetime } = {};
    const w = relayWorld({ begin: () => (held.lifetime as DaemonLifetime).begin() });
    const from = w.clock.now();
    const lifetime = new DaemonLifetime({
      options: { modelIdleMs: MODEL_IDLE_MS },
      schedule: w.clock.schedule,
      now: w.clock.now,
      busy: () => false,
      unloadIdle: () => Promise.resolve([]),
      running: () => true,
      requestStop: (stop: LifetimeStop) => {
        stops.push(stop);
      },
      logger: w.logger,
    });
    held.lifetime = lifetime;
    lifetime.start();
    await w.relay.start();
    await settle();
    return { w: Object.assign(w, { socket: w.sockets[0] as FakeAppSync }), lifetime, from, stops };
  }

  it('with the doorbell alone there is no activity, and the daemon never stops', async () => {
    const { w, lifetime, from, stops } = await withLifetime();
    expect(w.socket.subscriptions()).toEqual([BELL]);
    await w.clock.advance(10 * MODEL_IDLE_MS);
    expect([stops, lifetime.lastActivity() - from]).toEqual([[], 0]);
  });

  it('an open session is activity until the last closes, and its close never stops the daemon', async () => {
    const { w, lifetime, from, stops } = await withLifetime();
    await ringBell(w, ring(w.clock, 1));
    // No tab answers, so the session closes when its 15 s for the tab's first frame end (OPEN_WAIT_MS).
    await w.clock.advance(12_000);
    expect(w.relay.openSessions).toBe(1);
    // The check at 12 s found it open.
    expect(lifetime.lastActivity() - from).toBe(12_000);
    await w.clock.advance(4_000);
    expect(w.relay.openSessions).toBe(0);
    // Its close, at OPEN_WAIT_MS after the ring at 0, was the last activity.
    expect(lifetime.lastActivity() - from).toBe(15_000);
    await w.clock.advance(10 * MODEL_IDLE_MS);
    expect([stops, lifetime.lastActivity() - from]).toEqual([[], 15_000]);
  });
});

describe('an end closes exactly the sessions it names, at once (R25; A10)', () => {
  it('closes one session, one caller’s sessions, or all, leaving the doorbell as the one subscription', async () => {
    const w = await started();
    await ringBell(w, ring(w.clock, 1, CAL_A));
    await ringBell(w, ring(w.clock, 2, CAL_A));
    await ringBell(w, ring(w.clock, 3, CAL_B));
    await ringBell(w, ring(w.clock, 4, CAL_B));
    expect(w.socket.subscriptions()).toEqual([BELL, inOf(1), inOf(2), inOf(3), inOf(4)]);

    await ringBell(w, end(w.clock, 20, { scp: 'sid', sid: sidOf(2) }));
    expect(w.relay.openSessions).toBe(3);
    expect(w.socket.subscriptions()).toEqual([BELL, inOf(1), inOf(3), inOf(4)]);

    await ringBell(w, end(w.clock, 21, { scp: 'cal', cal: CAL_B }));
    expect(w.relay.openSessions).toBe(1);
    expect(w.socket.subscriptions()).toEqual([BELL, inOf(1)]);

    // A scope that names nobody closes nothing.
    await ringBell(w, end(w.clock, 22, { scp: 'sid', sid: sidOf(99) }));
    await ringBell(w, end(w.clock, 23, { scp: 'cal', cal: 'cc'.repeat(20) }));
    expect(w.relay.openSessions).toBe(1);

    await ringBell(w, end(w.clock, 24, { scp: 'all' }));
    expect(w.relay.openSessions).toBe(0);
    expect(w.socket.subscriptions()).toEqual([BELL]);
    // All of it with no time passed: the close is the delivery's, far inside R25's 5 seconds.
    expect(w.clock.at).toBe(Date.parse('2026-11-28T12:00:00.000Z'));
    expect(w.socket.readyState).toBe(1);
    expect(w.relay.checkinState()).toBe('listening');
  });

  it('drops an end that is unsigned, signed by another key, expired or for another host, and closes nothing', async () => {
    const w = await started();
    await ringBell(w, ring(w.clock, 1));
    const all = { jti: jtiOf(30), scp: 'all' };
    await ringBell(w, notice(w.clock, 'end', all, { key: OTHER_RSA.privateKey }));
    await ringBell(w, notice(w.clock, 'end', all, { age: 36 }));
    await ringBell(w, notice(w.clock, 'end', all, { claims: { hst: '1f'.repeat(16) } }));
    await ringBell(w, 'a.b.');
    expect(w.relay.drops.get('notice')).toBe(4);
    expect(w.relay.openSessions).toBe(1);
  });
});

describe('a refusal as unbound stops the client (R25; A10)', () => {
  it('closes every session and the connection when a renewal is refused, and asks for nothing more', async () => {
    const unbound = (): RelayTokenAnswer => ({ kind: 'unbound', code: 'unbound' });
    // A token of 10 s: the mint is asked at the connect, again for the ring (within 60 s of expiry), and then at 80%
    // of the life (8 s) while the session is open, where it answers unbound.
    const w = await started({
      answers: [(clock) => grantAnswer(clock, 10), (clock) => grantAnswer(clock, 10), unbound],
    });
    await ringBell(w, ring(w.clock, 1));
    expect(w.relay.openSessions).toBe(1);
    expect(w.asked).toHaveLength(2);
    await w.clock.advance(7_999);
    expect(w.relay.openSessions).toBe(1);
    await w.clock.advance(1);
    expect(w.asked).toHaveLength(3);
    expect(w.relay.openSessions).toBe(0);
    expect(w.socket.readyState).toBe(3);
    // One check-in at once, which finds the refusal and ends the binding (the stage run of 2026-12-18, S12).
    expect(w.events).toEqual(['begin', 'release', 'checkin']);
    expect(w.logger.events('warn')).toEqual(['cloud.relay_unbound']);
    // The settings are read no more, and the mint is not asked again, however long the host stands.
    const reads = w.reads;
    await w.clock.advance(3_600_000);
    expect(w.reads).toBe(reads);
    expect(w.asked).toHaveLength(3);
    expect(w.sockets).toHaveLength(1);
    expect(w.relay.checkinState()).toBe('off');
  });
});

describe('live off closes the doorbell and every session within 5 seconds (R21; A9)', () => {
  it('closes an open session and the connection at the next read of the switch, and checks in once', async () => {
    const w = await started();
    await ringBell(w, ring(w.clock, 1));
    expect(w.relay.openSessions).toBe(1);
    expect(w.events).toEqual(['begin']);
    w.settings = { ...w.settings, live: false };
    const asked = w.clock.at;
    await w.clock.advance(SETTINGS_POLL_MS);
    expect(w.clock.at - asked).toBeLessThanOrEqual(5_000);
    expect(w.relay.openSessions).toBe(0);
    expect(w.socket.readyState).toBe(3);
    expect(w.relay.checkinState()).toBe('off');
    expect(w.events).toEqual(['begin', 'release', 'checkin']);
    // Live on again: one new connection, one subscription, and a check-in.
    w.settings = { ...w.settings, live: true };
    await w.clock.advance(SETTINGS_POLL_MS);
    expect(w.sockets).toHaveLength(2);
    expect((w.sockets[1] as FakeAppSync).subscriptions()).toEqual([BELL]);
    expect(w.events).toEqual(['begin', 'release', 'checkin', 'checkin']);
  });
});

describe('the delays before a new connection (R17; A8)', () => {
  /** The gaps between the mint's requests when it never answers, for a random source fixed at `draw`. */
  async function gaps(draw: number, count: number): Promise<number[]> {
    const w = relayWorld({ answers: [() => ({ kind: 'unavailable', status: 503 })], random: () => draw });
    await w.relay.start();
    // Longer than the sum of the delays asked for, which each draw makes at most a quarter more than its base.
    await w.clock.advance(2_000_000);
    return w.asked
      .slice(0, count + 1)
      .map((at, index, all) => at - (all[index - 1] ?? at))
      .slice(1);
  }
  const bases = [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000, 256_000, 300_000, 300_000];

  it('double from 1 s to 5 minutes, each with up to a quarter more at random', async () => {
    expect(FIRST_RECONNECT_MS).toBe(1_000);
    expect(await gaps(0, bases.length)).toEqual(bases);
    expect(await gaps(0.5, bases.length)).toEqual(bases.map((base) => Math.round(base * 1.125)));
    expect(await gaps(0.999, bases.length)).toEqual(bases.map((base) => Math.round(base * 1.24975)));
  });
});

describe("the mint's own request in front of the relay (R23; A9)", () => {
  /** The relay with the real request function against a fake `fetch` answering 200 with `body`. */
  async function against(
    body: (clock: FakeClock) => Record<string, unknown>,
  ): Promise<{ readonly w: World; readonly requests: string[] }> {
    const requests: string[] = [];
    const w = relayWorld({
      requestToken: (clock, asked) => (cloud, hostId, signer, hostToken, signal) => {
        asked.push(clock.now());
        return relayTokenRequest({
          fetch: (url) => {
            requests.push(typeof url === 'string' ? url : 'a request that is not a string');
            return Promise.resolve(new Response(JSON.stringify(body(clock)), { status: 200 }));
          },
          schedule: new ManualSchedule().schedule,
        })(cloud, hostId, signer, hostToken, signal);
      },
    });
    await w.relay.start();
    await settle();
    return { w, requests };
  }

  it('opens the one real-time address it was given, wss, and nothing else', async () => {
    const { w, requests } = await against((clock) => mintBody(clock));
    expect(requests).toEqual(['https://api.example/hosts/relay-token']);
    expect(w.sockets.map((socket) => socket.url)).toEqual([`wss://${HOSTS.realtime}/event/realtime`]);
  });

  it.each([
    ['an API name in another region', { hosts: { ...HOSTS, http: 'abc.appsync-api.us-east-1.amazonaws.com' } }],
    [
      'a real-time name in another region',
      { hosts: { ...HOSTS, realtime: 'abc.appsync-realtime-api.eu-west-1.amazonaws.com' } },
    ],
    ['a real-time name that is not AppSync', { hosts: { ...HOSTS, realtime: 'evil.example' } }],
    ['the two names swapped', { hosts: { http: HOSTS.realtime, realtime: HOSTS.http } }],
    ['a real-time name with a port', { hosts: { ...HOSTS, realtime: `${HOSTS.realtime}:8443` } }],
  ])('opens no connection when the mint names %s, and says why in its log', async (_name, change) => {
    const { w } = await against((clock) => mintBody(clock, 300, change));
    expect(w.sockets).toEqual([]);
    expect(w.relay.openSessions).toBe(0);
    expect(w.logger.events('error')).toEqual(['cloud.relay_token_failed']);
    const logged = w.logger.entries[0]?.fields['error'];
    expect(logged instanceof Error && logged.message).toBe(
      "the mint's answer: the Event API names are not AppSync names in us-west-2",
    );
    // The retry after a growing delay asks again, and opens nothing for the same answer.
    await w.clock.advance(FIRST_RECONNECT_MS);
    expect(w.asked).toHaveLength(2);
    expect(w.sockets).toEqual([]);
  });

  it('reads a missing channels as false and a missing grants as empty, and drops an operator’s ring that list does not name after one renewal', async () => {
    const { w } = await against((clock) => mintBody(clock, 300, {}, ['channels', 'grants']));
    expect(w.relay.channelsGranted).toBe(false);
    expect(w.relay.grants).toEqual([]);
    const socket = w.sockets[0] as FakeAppSync;
    await w.clock.advance(60_001);
    socket.deliver(
      BELL,
      notice(w.clock, 'ring', {
        jti: jtiOf(1),
        sid: sidOf(1),
        cal: CAL_B,
        srol: 'operator',
        tpk: newHostSessionKey().publicKey.toString('base64url'),
      }),
    );
    await settle();
    // One request to renew and read the list again, which is still empty: no key, nothing published.
    expect(w.asked).toHaveLength(2);
    expect(w.relay.openSessions).toBe(0);
    expect(socket.everSubscribed()).toEqual([BELL]);
    expect(socket.published()).toEqual([]);
  });
});

/** A mint answer whose body is changed by `change`, parsed as the relay parses one. */
function answerWith(change: Record<string, unknown>): (clock: FakeClock) => RelayTokenAnswer {
  return (clock) => {
    const parsed = parseGrant(mintBody(clock, 300, change), HOST_ID);
    if (!parsed.ok) throw new Error(parsed.why);
    return { kind: 'ok', grant: parsed.grant };
  };
}

describe("an operator's ring through the Relay, with the mint behind it (R16; CC5's R11, R13, R43, R45; A8)", () => {
  it('acts on a ring whose caller the renewal newly lists, after exactly one renewal', async () => {
    const w = await started({ answers: [answerWith({ grants: [] }), grantAnswer] });
    expect(w.asked).toHaveLength(1);
    await ringBell(w, ring(w.clock, 1, CAL_B));
    // The list did not name CAL_B: one renewal, whose answer does, and the ring is then acted on.
    expect(w.asked).toHaveLength(2);
    expect(w.relay.openSessions).toBe(1);
    expect(w.socket.everSubscribed()).toEqual([BELL, inOf(1)]);
    expect(w.socket.published().map((one) => one.channel)).toEqual([outOf(1)]);
  });

  it('drops an operator’s ring with sharing off at the machine, asking for no renewal', async () => {
    const w = relayWorld();
    w.settings = { ...w.settings, sharing: false };
    await w.relay.start();
    await settle();
    const socket = w.sockets[0] as FakeAppSync;
    socket.deliver(BELL, ring(w.clock, 1, CAL_B));
    await settle();
    expect(w.asked).toHaveLength(1);
    expect(w.relay.openSessions).toBe(0);
    expect(socket.everSubscribed()).toEqual([BELL]);
    expect(socket.published()).toEqual([]);
  });

  it('drops a ring of the role operator for the owner’s own caller, asking for no renewal', async () => {
    const w = await started();
    await ringBell(w, ring(w.clock, 1, CAL_A, { claims: { srol: 'operator' } }));
    expect(w.asked).toHaveLength(1);
    expect(w.relay.openSessions).toBe(0);
    expect(w.socket.everSubscribed()).toEqual([BELL]);
    expect(w.socket.published()).toEqual([]);
  });
});

describe('the doorbell reconnect delay doubles on a refused connection and on a refused subscribe (R17; A8)', () => {
  /** The times, from the start, at which the relay opened each connection, over `ms` of the fake clock. */
  async function opensOver(refuses: 'connection' | 'subscribe', ms: number): Promise<number[]> {
    const w = relayWorld({ socket: (url) => new RefusingAppSync(url, refuses) });
    const from = w.clock.now();
    const opened: number[] = [];
    let seen = 0;
    await w.relay.start();
    await settle();
    // One second at a time, so each new connection's time is read to the second.
    for (let at = 0; at <= ms; at += 1_000) {
      for (; seen < w.sockets.length; seen += 1) opened.push(w.clock.now() - from);
      await w.clock.advance(1_000);
    }
    return opened;
  }

  it.each(['connection', 'subscribe'] as const)(
    'with every %s refused, connects again after 1, 2, 4, 8 and 16 s',
    async (refuses) => {
      expect(await opensOver(refuses, 31_000)).toEqual([0, 1_000, 3_000, 7_000, 15_000, 31_000]);
    },
  );
});

describe('the host states a check-in reports (R22; A9)', () => {
  it('are off with live off, and listening standing by and in session', async () => {
    const off = relayWorld();
    off.settings = { ...off.settings, live: false };
    await off.relay.start();
    expect(off.relay.checkinState()).toBe('off');

    const w = await started();
    expect(w.relay.checkinState()).toBe('listening');
    await ringBell(w, ring(w.clock, 1));
    expect(w.relay.openSessions).toBe(1);
    expect(w.relay.checkinState()).toBe('listening');
  });
});
