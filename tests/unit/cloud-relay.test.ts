// The host's relay as a whole, its sampler and its two files (Cloud Connect 2, the web plan's R15, R17, R21, R25, R27,
// R28, R29, R40, R42, R49; A8's reconnect and lifetime clauses, A10's unbound clause, A11's sampler clauses, A23's host
// half). AppSync is a fake socket that answers as the Event API does; the mint is a fake request; the clock is fake.

import { createSign, generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { BoundHost } from '../../src/daemon/cloud/binding.js';
import { HostMetrics, osMemory, readerMemory, SAMPLE_TIMEOUT_MS } from '../../src/daemon/cloud/host-metrics.js';
import type { LoadedModel } from '../../src/daemon/cloud/loaded-models.js';
import type { OtherModel } from '../../src/daemon/cloud/other-models.js';
import { parseGrant, type RelayTokenAnswer } from '../../src/daemon/cloud/relay-api.js';
import { newHostSessionKey } from '../../src/daemon/cloud/relay-crypto.js';
import {
  RelayFileCorrupt,
  RelayFiles,
  type RelaySettings,
  type RelayStatus,
} from '../../src/daemon/cloud/relay-settings.js';
import type { SocketLike } from '../../src/daemon/cloud/relay-socket.js';
import {
  FIRST_RECONNECT_MS,
  MAX_RECONNECT_MS,
  RECONNECT_BEFORE_MS,
  Relay,
  SESSION_RENEW_MS,
  SETTINGS_POLL_MS,
} from '../../src/daemon/cloud/relay.js';
import { newHostKey } from '../../src/daemon/cloud/signature.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { RecordingLogger } from '../helpers/fakes.js';
import { taken } from '../helpers/publish-taken.js';

/** The relay's floor between two renewals that read the grants (CC5's R45). */
const GRANTS_FLOOR_MS = 10_000;
/** How far a timer fires short of its time in the test of it: a millisecond. */
const EARLY_MS = 1;

class FakeClock {
  at = Date.parse('2026-11-28T12:00:00.000Z');
  private timers: { at: number; run: () => void; cancelled: boolean; seq: number }[] = [];
  private seq = 0;
  /** How far the wall clock is from the monotonic one: a test moves it to step the wall clock alone (M2). */
  shift = 0;
  /**
   * How far the monotonic clock is behind the time a timer fires at: Node fires a timer by libuv's loop time, cached
   * at the loop's turn, so `performance.now()` read in it can be short of the time it was set for.
   */
  lag = 0;
  readonly now = (): number => this.at + this.shift;
  readonly elapsed = (): number => this.at - this.lag;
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
   * by draining the microtask queue (`drained`): nothing the relay does here waits on a real timer, an immediate, a
   * tick or I/O, so every step of that work is a microtask. A full settle comes before and after.
   *
   * Not a turn of the event loop between timers: 23 hours of 2 s settings polls are some 41,400 timers, and as many
   * event-loop turns cost 0.6 s on an idle dev Mac and over 5 s, the test's timeout, at a load average near 20 (seen
   * 2026-12-06 in `npm run test:affected`). Draining microtasks alone costs no system call, so the test's run time no
   * longer depends on how busy the machine is.
   */
  async advance(ms: number): Promise<void> {
    await settle();
    const until = this.at + ms;
    for (let due = this.next(until); due !== undefined; due = this.next(until)) {
      const running = due;
      this.timers = this.timers.filter((each) => each !== running);
      this.at = running.at;
      running.run();
      await drained();
    }
    this.at = until;
    await settle();
  }

  private next(until: number): { at: number; run: () => void; cancelled: boolean; seq: number } | undefined {
    this.timers = this.timers.filter((each) => !each.cancelled);
    return this.timers.filter((each) => each.at <= until).sort((a, b) => a.at - b.at || a.seq - b.seq)[0];
  }
}

/**
 * Resolves once the microtask queue is empty, the microtasks queued while it drains included. Node runs the
 * `process.nextTick` queue only after V8's microtask queue is drained in full, and `advance` calls this from a microtask
 * (an `await`'s continuation), so the tick fires after every promise callback the last timer started, however deep its
 * chain, with no turn of the event loop.
 */
async function drained(): Promise<void> {
  await new Promise((resolve) => {
    process.nextTick(resolve);
  });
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
  subscribeErrors: Record<string, unknown>[] | undefined;
  /** Subscribes left unanswered, as a connection the route has dropped leaves them. */
  holdSubscribes = false;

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
    // A bound longer than any test runs: the keep-alive watchdog is the socket test's.
    if (message['type'] === 'connection_init') this.say({ type: 'connection_ack', connectionTimeoutMs: 1e12 });
    if (message['type'] === 'subscribe' && !this.holdSubscribes)
      this.say(
        this.subscribeErrors === undefined
          ? { type: 'subscribe_success', id }
          : { type: 'subscribe_error', id, errors: this.subscribeErrors },
      );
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
  /** The route dropped the connection: a close with `code` and no Close frame's reason. */
  drop(code: number): void {
    this.readyState = 3;
    (this.listeners.get('close') ?? []).forEach((listener) => {
      listener({ data: undefined, code, reason: '' } as { readonly data: unknown });
    });
  }
  /** Delivers an event on the subscription to `channel`. */
  deliver(channel: string, event: unknown): void {
    const id = this.sent.find((each) => each['type'] === 'subscribe' && each['channel'] === channel)?.['id'];
    this.emit('message', JSON.stringify({ type: 'data', id, event: JSON.stringify(event) }));
  }
  subscriptions(): unknown[] {
    return this.sent.filter((each) => each['type'] === 'subscribe').map((each) => each['channel']);
  }
  /** The channels unsubscribed from, in order, each read from its subscription's id. */
  unsubscriptions(): unknown[] {
    return this.sent
      .filter((each) => each['type'] === 'unsubscribe')
      .map(
        (each) =>
          this.sent.find((other) => other['type'] === 'subscribe' && other['id'] === each['id'])?.['channel'] ?? null,
      );
  }
}

const RSA = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = RSA.publicKey.export({ type: 'spki', format: 'pem' }).toString();
const HOST_ID = Buffer.alloc(16, 0x0f).toString('base64url');
const HST = '0f'.repeat(16);
const ACCT = 'a1'.repeat(20);
const CAL = 'ca'.repeat(20);
const BELL = `/bell/${ACCT}/${HST}`;
const HOSTS = {
  http: 'abcdefghijklmnopqrstuvwxyz.appsync-api.us-west-2.amazonaws.com',
  realtime: 'abcdefghijklmnopqrstuvwxyz.appsync-realtime-api.us-west-2.amazonaws.com',
};
/** The beta stage bucket's host as the mint names it (AWS's documentation account, not the company's). */
const BUCKET = 'sa-beta-data-123456789012.s3.us-west-2.amazonaws.com';
const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');

function signed(typ: string, claims: Record<string, unknown>): string {
  const input = `${b64({ alg: 'RS256', kid: 'k1', typ })}.${b64(claims)}`;
  return `${input}.${createSign('RSA-SHA256').update(input).sign(RSA.privateKey).toString('base64url')}`;
}

function grantAnswer(
  clock: FakeClock,
  life = 300,
  grants: readonly { cal: string; role: string; userName: string }[] = [],
): RelayTokenAnswer {
  const iat = Math.floor(clock.now() / 1000);
  const parsed = parseGrant(
    {
      token: signed('sa-relay+jwt', {
        aud: 'sa-relay',
        rol: 'host',
        acct: ACCT,
        hst: HST,
        stg: 'beta',
        iat,
        exp: iat + life,
      }),
      acct: ACCT,
      hst: HST,
      ocal: CAL,
      keys: [{ kid: 'k1', publicKey: PEM }],
      hosts: HOSTS,
      channels: false,
      artifacts: true,
      bucket: BUCKET,
      grants,
    },
    HOST_ID,
  );
  if (!parsed.ok) throw new Error(parsed.why);
  return { kind: 'ok', grant: parsed.grant };
}

function ringNotice(clock: FakeClock, sid: string, srol = 'owner', cal = CAL): unknown {
  const iat = Math.floor(clock.now() / 1000);
  return signed('sa-relay-notice+jwt', {
    aud: 'sa-relay-notice',
    knd: 'ring',
    stg: 'beta',
    acct: ACCT,
    hst: HST,
    iat,
    exp: iat + 30,
    jti: sid.split('').reverse().join(''),
    sid,
    cal,
    srol,
    tpk: newHostSessionKey().publicKey.toString('base64url'),
  });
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

interface RelayWorld {
  readonly clock: FakeClock;
  readonly logger: RecordingLogger;
  readonly relay: Relay;
  readonly sockets: FakeAppSync[];
  readonly asked: number[];
  readonly statuses: RelayStatus[];
  readonly events: string[];
  answers: ((clock: FakeClock) => RelayTokenAnswer)[];
  settings: RelaySettings;
  host: BoundHost | undefined;
  subscribeErrors: Record<string, unknown>[] | undefined;
  holdSubscribes: boolean;
}

function relayWorld(answers: ((clock: FakeClock) => RelayTokenAnswer)[] = [grantAnswer]): RelayWorld {
  const clock = new FakeClock();
  const logger = new RecordingLogger();
  const w = {
    clock,
    logger,
    sockets: [] as FakeAppSync[],
    asked: [] as number[],
    statuses: [] as RelayStatus[],
    events: [] as string[],
    answers,
    settings: { hostId: HOST_ID, live: true, telemetry: false, sharing: false } as RelaySettings,
    host: HOST as BoundHost | undefined,
    subscribeErrors: undefined as Record<string, unknown>[] | undefined,
    holdSubscribes: false,
  };
  const relay = new Relay({
    clock,
    logger,
    readHost: () => Promise.resolve(w.host),
    files: {
      settings: () => Promise.resolve(w.settings),
      writeStatus: (status) => {
        w.statuses.push(status);
        return Promise.resolve();
      },
    },
    requestToken: (cloud, hostId, _signer, hostToken) => {
      w.asked.push(clock.now());
      expect([cloud, hostId, hostToken]).toEqual(['https://api.example', HOST_ID, 'host-token']);
      const next = w.answers.length > 1 ? w.answers.shift() : w.answers[0];
      return Promise.resolve((next ?? grantAnswer)(clock));
    },
    open: (url) => {
      const socket = new FakeAppSync(url);
      socket.subscribeErrors = w.subscribeErrors;
      socket.holdSubscribes = w.holdSubscribes;
      w.sockets.push(socket);
      return socket;
    },
    random: () => 0,
    checkinNow: () => {
      w.events.push('checkin');
    },
    begin: () => {
      w.events.push('begin');
      return () => {
        w.events.push('release');
      };
    },
    caps: () => ({ memory: 'os', unified: false }),
    sample: () => Promise.resolve(undefined),
  });
  return Object.assign(w, { relay });
}

const unavailable = (): RelayTokenAnswer => ({ kind: 'unavailable', status: 503 });

describe('the doorbell (R15, R17, R40, R42)', () => {
  it('asks for a token, connects and subscribes to its own doorbell once, and holds no work for it', async () => {
    const w = relayWorld();
    await w.relay.start();
    await settle();
    expect(w.asked).toHaveLength(1);
    expect(w.sockets.map((socket) => socket.url)).toEqual([`wss://${HOSTS.realtime}/event/realtime`]);
    expect((w.sockets[0] as FakeAppSync).subscriptions()).toEqual([BELL]);
    expect(w.relay.checkinState()).toBe('listening');
    expect(w.statuses.at(-1)).toEqual({
      hostId: HOST_ID,
      at: '2026-11-28T12:00:00.000Z',
      state: 'standing_by',
      sessions: 0,
      subscribedAt: '2026-11-28T12:00:00.000Z',
    });
    await w.clock.advance(600_000);
    expect(w.asked).toHaveLength(1);
    expect(w.events).toEqual([]);
  });

  it("holds the stage bucket's host the last mint named, and none before a token or after an answer without one (D280)", async () => {
    const w = relayWorld();
    expect(w.relay.bucket).toBeUndefined();
    await w.relay.start();
    await settle();
    expect(w.relay.bucket).toBe(BUCKET);
    const without = relayWorld([
      (clock) => {
        const answer = grantAnswer(clock);
        if (answer.kind !== 'ok') throw new Error('the fixture is a grant');
        return { kind: 'ok', grant: { ...answer.grant, bucket: undefined } };
      },
    ]);
    await without.relay.start();
    await settle();
    expect(without.relay.artifactsGranted).toBe(true);
    expect(without.relay.bucket).toBeUndefined();
  });

  it('asks for a check-in of its own when the first one went out, reporting off, before its settings were read', async () => {
    // The daemon's first check-in is built from the binding file alone, while the relay still has the settings to read:
    // seen live 2026-11-29 on the studio, the cloud kept `off` for the host for an hour and the console would not go live.
    const w = relayWorld();
    expect(w.relay.checkinState()).toBe('off');
    await w.relay.start();
    await settle();
    expect(w.events).toEqual(['checkin']);
    expect(w.relay.checkinState()).toBe('listening');
    await w.clock.advance(600_000);
    expect(w.events).toEqual(['checkin']);
  });

  it('asks for none when live is off, the first check-in having said off already', async () => {
    const w = relayWorld();
    w.settings = { hostId: HOST_ID, live: false, telemetry: false, sharing: false };
    expect(w.relay.checkinState()).toBe('off');
    await w.relay.start();
    await settle();
    expect(w.events).toEqual([]);
  });

  it('holds no doorbell with live off, and reports off', async () => {
    const w = relayWorld();
    w.settings = { hostId: HOST_ID, live: false, telemetry: false, sharing: false };
    await w.relay.start();
    expect(w.asked).toEqual([]);
    expect(w.relay.checkinState()).toBe('off');
    expect(w.statuses.at(-1)?.state).toBe('off');
  });

  it('retries a mint that cannot answer after delays doubling from 1 s to 5 minutes, the state kept', async () => {
    expect([FIRST_RECONNECT_MS, MAX_RECONNECT_MS]).toEqual([1_000, 300_000]);
    const w = relayWorld([unavailable]);
    await w.relay.start();
    await w.clock.advance(
      1_000 + 2_000 + 4_000 + 8_000 + 16_000 + 32_000 + 64_000 + 128_000 + 256_000 + 300_000 + 300_000,
    );
    const start = Date.parse('2026-11-28T12:00:00.000Z');
    expect(w.asked.map((at) => at - start)).toEqual([
      0, 1_000, 3_000, 7_000, 15_000, 31_000, 63_000, 127_000, 255_000, 511_000, 811_000, 1_111_000,
    ]);
    expect(w.relay.checkinState()).toBe('listening');
    expect(w.logger.events('error')).toContain('cloud.relay_token_failed');
  });

  it('corrects its clock and asks once more at a clock_skew, and retries with the growing delay when the second answer is clock_skew too', async () => {
    const skew = (clock: FakeClock): RelayTokenAnswer => ({ kind: 'clock_skew', serverTime: clock.now() + 600_000 });
    const w = relayWorld([skew, skew, skew, grantAnswer]);
    await w.relay.start();
    await settle();
    const start = Date.parse('2026-11-28T12:00:00.000Z');
    expect(w.asked.map((at) => at - start)).toEqual([0, 0]);
    expect(w.sockets).toEqual([]);
    expect(w.logger.entries.filter((entry) => entry.event === 'cloud.relay_token_failed')).toEqual([
      { level: 'error', event: 'cloud.relay_token_failed', fields: { error: new Error('clock_skew') } },
    ]);
    await w.clock.advance(FIRST_RECONNECT_MS - 1);
    expect(w.asked.map((at) => at - start)).toEqual([0, 0]);
    await w.clock.advance(1);
    expect(w.asked.map((at) => at - start)).toEqual([0, 0, 1_000, 1_000]);
    expect(w.sockets).toHaveLength(1);
    expect((w.sockets[0] as FakeAppSync).subscriptions()).toEqual([BELL]);
    expect(w.relay.checkinState()).toBe('listening');
  });

  it('reconnects and resubscribes when the connection is lost, and before 24 hours', async () => {
    const w = relayWorld();
    await w.relay.start();
    await settle();
    (w.sockets[0] as FakeAppSync).emit('close');
    await w.clock.advance(FIRST_RECONNECT_MS);
    expect(w.sockets).toHaveLength(2);
    expect((w.sockets[1] as FakeAppSync).subscriptions()).toEqual([BELL]);
    expect(RECONNECT_BEFORE_MS).toBe(23 * 3_600_000);
    await w.clock.advance(RECONNECT_BEFORE_MS - 1);
    expect(w.sockets).toHaveLength(2);
    await w.clock.advance(1);
    expect(w.sockets).toHaveLength(3);
    expect((w.sockets[1] as FakeAppSync).readyState).toBe(3);
    expect((w.sockets[2] as FakeAppSync).subscriptions()).toEqual([BELL]);
  });

  it('reports off on a stage whose relay is off and asks again only at a check-in (R40)', async () => {
    const w = relayWorld([() => ({ kind: 'off' }), grantAnswer]);
    await w.relay.start();
    expect(w.relay.checkinState()).toBe('off');
    expect(w.statuses.at(-1)?.relayOff).toBe(true);
    await w.clock.advance(3_600_000);
    expect(w.asked).toHaveLength(1);
    w.relay.atCheckin();
    await settle();
    expect(w.asked).toHaveLength(2);
    expect(w.relay.checkinState()).toBe('listening');
  });

  it("asks for no token before a capped answer's until, and once at it (R49)", async () => {
    const w = relayWorld([
      () => ({ kind: 'capped', scope: 'account', until: '2026-11-29T00:00:00.000Z' }),
      grantAnswer,
    ]);
    await w.relay.start();
    expect(w.statuses.at(-1)?.capped).toEqual({ scope: 'account', until: '2026-11-29T00:00:00.000Z' });
    expect(w.logger.events('warn')).toEqual(['cloud.relay_capped']);
    await w.clock.advance(12 * 3_600_000 - 1);
    expect(w.asked).toHaveLength(1);
    await w.clock.advance(1);
    expect(w.asked).toHaveLength(2);
    expect(w.relay.checkinState()).toBe('listening');
  });

  it('stops when the mint answers unbound: no doorbell and no more requests (R25)', async () => {
    const w = relayWorld([() => ({ kind: 'unbound', code: 'unbound' })]);
    await w.relay.start();
    await w.clock.advance(3_600_000);
    expect(w.asked).toHaveLength(1);
    expect(w.sockets).toEqual([]);
    expect(w.logger.events('warn')).toEqual(['cloud.relay_unbound']);
  });

  // The stage run of 2026-12-18 (run 10, S12): the website unbound the server, the relay asked for a token 0.3 s later
  // and was told so, and stopped; `asha --cloud live off`, whose check-in would have found the refusal, was never read,
  // and the binding stayed on disk, `--cloud status` saying bound, until the hourly check-in.
  it('checks in once at once when the mint answers unbound, so the check-in finds the refusal and ends the binding (R24)', async () => {
    const w = relayWorld([() => ({ kind: 'unbound', code: 'unbound' })]);
    await w.relay.start();
    await settle();
    expect(w.events).toEqual(['checkin']);
    await w.clock.advance(3_600_000);
    expect(w.events).toEqual(['checkin']);
  });

  it("keeps the mint's own list of shared people when an end takes a caller out of the held one, until a token answers (T9, R136)", async () => {
    const operator = { cal: 'ab'.repeat(20), role: 'operator', userName: 'a shared person' };
    // The mint names them again at the renewal the end asks for: an account's recovery, whose grant stands.
    const w = relayWorld([(clock) => grantAnswer(clock, 300, [operator])]);
    w.settings = { ...w.settings, sharing: true };
    await w.relay.start();
    await settle();
    // Their session is open, so the end acts on it.
    (w.sockets[0] as FakeAppSync).deliver(BELL, ringNotice(w.clock, '7b'.repeat(16), 'operator', operator.cal));
    await settle();
    expect(w.relay.openSessions).toBe(1);
    const iat = Math.floor(w.clock.now() / 1000);
    const end = signed('sa-relay-notice+jwt', {
      aud: 'sa-relay-notice',
      knd: 'end',
      stg: 'beta',
      acct: ACCT,
      hst: HST,
      iat,
      exp: iat + 30,
      jti: 'e0'.repeat(16),
      scp: 'cal',
      cal: operator.cal,
    });
    (w.sockets[0] as FakeAppSync).deliver(BELL, end);
    // At once the held list has let them go, and the mint's still names them; its answer to the renewal does too.
    expect(w.relay.grants).toEqual([]);
    expect(w.relay.mintedGrants.map((each) => each.cal)).toEqual([operator.cal]);
    await settle();
    expect(w.relay.mintedGrants.map((each) => each.cal)).toEqual([operator.cal]);
  });

  it('asks the mint again after an end even when its timer fires a moment before the 10 s floor has passed (T9, R136)', async () => {
    const operator = { cal: 'ab'.repeat(20), role: 'operator', userName: 'a shared person' };
    const w = relayWorld([(clock) => grantAnswer(clock, 300, [operator])]);
    w.settings = { ...w.settings, sharing: true };
    await w.relay.start();
    await settle();
    const socket = w.sockets[0] as FakeAppSync;
    socket.deliver(BELL, ringNotice(w.clock, '7c'.repeat(16), 'operator', operator.cal));
    // A ring of a person the list does not name renews for the list (R16): the floor's 10 s start here.
    socket.deliver(BELL, ringNotice(w.clock, '7d'.repeat(16), 'operator', 'ee'.repeat(20)));
    await settle();
    expect(w.asked).toHaveLength(2);
    const iat = Math.floor(w.clock.now() / 1000);
    socket.deliver(
      BELL,
      signed('sa-relay-notice+jwt', {
        aud: 'sa-relay-notice',
        knd: 'end',
        stg: 'beta',
        acct: ACCT,
        hst: HST,
        iat,
        exp: iat + 30,
        jti: 'e1'.repeat(16),
        scp: 'cal',
        cal: operator.cal,
      }),
    );
    await settle();
    expect(w.asked).toHaveLength(2);
    w.clock.lag = EARLY_MS;
    await w.clock.advance(GRANTS_FLOOR_MS);
    await w.clock.advance(EARLY_MS + EARLY_MS);
    expect(w.asked).toHaveLength(3);
  });

  it('forgets its grant when the mint answers unbound, so the website access reads off and every shared person has left (T9, R183)', async () => {
    const operator = { cal: 'ab'.repeat(20), role: 'operator', userName: 'a shared person' };
    const w = relayWorld([
      (clock) => grantAnswer(clock, 300, [operator]),
      () => ({ kind: 'unbound', code: 'unbound' }),
    ]);
    w.settings = { ...w.settings, sharing: true };
    await w.relay.start();
    await settle();
    expect(w.relay.mintedGrants.map((each) => each.cal)).toEqual([operator.cal]);
    // An operator's ring whose cal the list does not name is renewed for (R16): the mint's answer is unbound.
    (w.sockets[0] as FakeAppSync).deliver(BELL, ringNotice(w.clock, '7a'.repeat(16), 'operator', 'ee'.repeat(20)));
    await settle();
    expect(w.asked).toHaveLength(2);
    // The ring itself is refused (its cal not granted), the relay stopped by the answer.
    expect(w.logger.events('warn')).toEqual(['cloud.relay_unbound', 'cloud.frame_dropped']);
    expect([w.relay.mintedGrants, w.relay.grants, w.relay.channelsGranted]).toEqual([[], [], false]);
  });

  it('closes the doorbell at live off and opens it at live on, each with a check-in at once (R21)', async () => {
    const w = relayWorld();
    await w.relay.start();
    await settle();
    w.settings = { ...w.settings, live: false };
    await w.clock.advance(SETTINGS_POLL_MS);
    expect((w.sockets[0] as FakeAppSync).readyState).toBe(3);
    expect(w.relay.checkinState()).toBe('off');
    w.settings = { ...w.settings, live: true };
    await w.clock.advance(SETTINGS_POLL_MS);
    expect(w.sockets).toHaveLength(2);
    expect(w.relay.checkinState()).toBe('listening');
    expect(w.events).toEqual(['checkin', 'checkin']);
  });

  it('holds work while a session is open, and releases it when the last closes (R17)', async () => {
    const w = relayWorld();
    await w.relay.start();
    await settle();
    const socket = w.sockets[0] as FakeAppSync;
    socket.deliver(BELL, ringNotice(w.clock, '5e'.repeat(16)));
    await settle();
    expect([...w.relay.drops]).toEqual([]);
    expect(w.relay.openSessions).toBe(1);
    expect(w.events).toEqual(['begin']);
    expect(socket.subscriptions()).toEqual([BELL, `/in/${ACCT}/${HST}/${'5e'.repeat(16)}`]);
    expect(socket.sent.filter((each) => each['type'] === 'publish').map((each) => each['channel'])).toEqual([
      `/out/${ACCT}/${HST}/${'5e'.repeat(16)}`,
    ]);
    expect(SESSION_RENEW_MS).toBe(240_000);
    await w.clock.advance(14_999);
    expect(w.relay.openSessions).toBe(1);
    await w.clock.advance(1);
    expect(w.relay.openSessions).toBe(0);
    expect(w.events).toEqual(['begin', 'release']);
    expect(w.statuses.at(-1)?.state).toBe('standing_by');
    expect(w.asked).toHaveLength(1);
  });

  it('renews within 60 s of expiry before a ring, and every 240 s or 80% of a shorter life while a session is open (R42)', async () => {
    const w = relayWorld([(clock) => grantAnswer(clock, 10)]);
    await w.relay.start();
    await settle();
    (w.sockets[0] as FakeAppSync).deliver(BELL, ringNotice(w.clock, '6e'.repeat(16)));
    await settle();
    expect(w.relay.openSessions).toBe(1);
    await w.clock.advance(15_000);
    const start = Date.parse('2026-11-28T12:00:00.000Z');
    expect(w.asked.map((at) => at - start)).toEqual([0, 0, 8_000]);
    expect(w.relay.openSessions).toBe(0);
    await w.clock.advance(60_000);
    expect(w.asked).toHaveLength(3);
  });

  it("renews for an operator's ring whose cal is not listed, at most once in 10 s, and never for a viewer's (R16, R42; CC5's R11, R45)", async () => {
    const w = relayWorld();
    w.settings = { ...w.settings, sharing: true };
    await w.relay.start();
    await settle();
    const socket = w.sockets[0] as FakeAppSync;
    const stranger = 'ee'.repeat(20);
    socket.deliver(BELL, ringNotice(w.clock, '70'.repeat(16), 'viewer', stranger));
    await settle();
    expect(w.asked).toHaveLength(1);
    socket.deliver(BELL, ringNotice(w.clock, '71'.repeat(16), 'operator', stranger));
    await settle();
    expect(w.asked).toHaveLength(2);
    await w.clock.advance(9_000);
    socket.deliver(BELL, ringNotice(w.clock, '72'.repeat(16), 'operator', stranger));
    await settle();
    expect(w.asked).toHaveLength(2);
    await w.clock.advance(1_001);
    socket.deliver(BELL, ringNotice(w.clock, '73'.repeat(16), 'operator', stranger));
    await settle();
    expect(w.asked).toHaveLength(3);
    expect(w.relay.openSessions).toBe(0);
    expect(socket.sent.filter((each) => each['type'] === 'publish')).toEqual([]);
  });

  it("times the list's age, the near-expiry renewal and the 10 s floor by the monotonic clock, whatever the wall clock does (CC5's R45, R42; security review M2)", async () => {
    const operator = 'ee'.repeat(20);
    const w = relayWorld([(clock) => grantAnswer(clock, 300, [{ cal: operator, role: 'operator', userName: 'bea' }])]);
    w.settings = { ...w.settings, sharing: true };
    await w.relay.start();
    await settle();
    const socket = w.sockets[0] as FakeAppSync;
    expect(w.asked).toHaveLength(1);
    // The wall clock steps back an hour after the list arrived: at 61 s the list is stale all the same.
    w.clock.shift = -3_600_000;
    await w.clock.advance(61_000);
    socket.deliver(BELL, ringNotice(w.clock, '74'.repeat(16), 'operator', operator));
    await settle();
    expect(w.asked).toHaveLength(2);
    // The wall clock steps forward two hours: a second renewal 1 s later is still inside the 10 s floor.
    w.clock.shift = 2 * 3_600_000;
    await w.clock.advance(1_000);
    socket.deliver(BELL, ringNotice(w.clock, '75'.repeat(16), 'operator', 'dd'.repeat(20)));
    await settle();
    expect(w.asked).toHaveLength(2);
    // Back an hour again: 241 s after the last token by the monotonic clock, an owner's ring renews first.
    w.clock.shift = -3_600_000;
    await w.clock.advance(240_000);
    socket.deliver(BELL, ringNotice(w.clock, '76'.repeat(16)));
    await settle();
    expect(w.asked).toHaveLength(3);
  });

  it("writes the grants list's operators into the status with their daemon users, never the owner's own cal (CC5's R14)", async () => {
    const w = relayWorld([
      (clock) =>
        grantAnswer(clock, 300, [
          { cal: CAL, role: 'operator', userName: 'me' },
          { cal: 'b'.repeat(40), role: 'operator', userName: 'bea' },
          { cal: 'c'.repeat(40), role: 'viewer', userName: 'cy' },
        ]),
    ]);
    await w.relay.start();
    await settle();
    expect(w.statuses.at(-1)?.shared).toEqual([{ userName: 'bea', role: 'operator', user: `c${'b'.repeat(31)}` }]);
  });

  it("closes every operator's session and checks in at once when sharing is turned off at the machine (CC5's R13, R27)", async () => {
    const operator = 'b'.repeat(40);
    const w = relayWorld([(clock) => grantAnswer(clock, 300, [{ cal: operator, role: 'operator', userName: 'bea' }])]);
    w.settings = { ...w.settings, sharing: true };
    await w.relay.start();
    await settle();
    expect(w.relay.sharingOn).toBe(true);
    const socket = w.sockets[0] as FakeAppSync;
    socket.deliver(BELL, ringNotice(w.clock, '82'.repeat(16)));
    socket.deliver(BELL, ringNotice(w.clock, '83'.repeat(16), 'operator', operator));
    await settle();
    expect(w.relay.openSessions).toBe(2);
    const before = w.events.length;
    w.settings = { ...w.settings, sharing: false };
    await w.clock.advance(SETTINGS_POLL_MS);
    expect(w.relay.sharingOn).toBe(false);
    // The operator's session is closed and the owner's stays: the work it holds is kept, and one check-in goes out.
    expect(w.relay.openSessions).toBe(1);
    expect(socket.unsubscriptions()).toEqual([`/in/${ACCT}/${HST}/${'83'.repeat(16)}`]);
    expect(w.events.slice(before)).toEqual(['checkin']);
  });

  it("checks in at once when sharing is turned on at the machine, as when it is turned off (CC5's R27; A6)", async () => {
    const w = relayWorld();
    await w.relay.start();
    await settle();
    expect(w.relay.sharingOn).toBe(false);
    const before = w.events.length;
    w.settings = { ...w.settings, sharing: true };
    await w.clock.advance(2_000);
    expect(w.relay.sharingOn).toBe(true);
    expect(w.events.slice(before)).toEqual(['checkin']);
  });

  it("with the cloud unreachable, turning sharing off closes the operators' sessions within 5 s and leaves the owner's open (CC5's R13; A6)", async () => {
    const operator = 'b'.repeat(40);
    const w = relayWorld([(clock) => grantAnswer(clock, 300, [{ cal: operator, role: 'operator', userName: 'bea' }])]);
    w.settings = { ...w.settings, sharing: true };
    await w.relay.start();
    await settle();
    const socket = w.sockets[0] as FakeAppSync;
    socket.deliver(BELL, ringNotice(w.clock, '80'.repeat(16)));
    socket.deliver(BELL, ringNotice(w.clock, '81'.repeat(16), 'operator', operator));
    await settle();
    expect(w.relay.openSessions).toBe(2);
    // From here the mint answers nothing: the closing must not wait on the cloud.
    w.answers = [unavailable];
    const before = w.events.length;
    w.settings = { ...w.settings, sharing: false };
    await w.clock.advance(5_000);
    expect(w.relay.openSessions).toBe(1);
    // The one left open is the owner's: only the operator's channel is left.
    expect(socket.unsubscriptions()).toEqual([`/in/${ACCT}/${HST}/${'81'.repeat(16)}`]);
    expect(w.events.slice(before)).toEqual(['checkin']);
  });

  it('drops a notice that is not signed, or not a ring or an end, and counts it', async () => {
    const w = relayWorld();
    await w.relay.start();
    await settle();
    const socket = w.sockets[0] as FakeAppSync;
    socket.deliver(BELL, 'not a notice');
    socket.deliver(BELL, signed('sa-relay-notice+jwt', { knd: 'ping' }));
    await settle();
    expect(w.relay.drops.get('notice')).toBe(2);
    expect(w.relay.openSessions).toBe(0);
  });

  it('acts on no channel action delivered on the doorbell, in cleartext or as a string (the web plan cloud-connect-live-channels A3, R6)', async () => {
    const w = relayWorld();
    await w.relay.start();
    await settle();
    const socket = w.sockets[0] as FakeAppSync;
    const asked = w.asked.length;
    const action = { k: 'ch_action', id: 1, a: 'say', channel: 'chat', text: 'hi' };
    socket.deliver(BELL, action);
    socket.deliver(BELL, JSON.stringify(action));
    await settle();
    expect(w.relay.drops.get('notice')).toBe(2);
    expect(w.relay.openSessions).toBe(0);
    expect(w.asked).toHaveLength(asked);
    expect(socket.sent.filter((each) => each['type'] === 'publish')).toEqual([]);
  });

  it('retries a doorbell subscribe that is refused, with no session', async () => {
    const w = relayWorld();
    w.subscribeErrors = [{ errorType: 'UnauthorizedException' }];
    await w.relay.start();
    await settle();
    expect(w.logger.events('warn')).toEqual(['cloud.doorbell_refused']);
    await w.clock.advance(FIRST_RECONNECT_MS);
    expect(w.asked).toHaveLength(2);
  });
});

describe('a doorbell lost, found and made again (the owner, 2026-12-09: resilient to dropped connections)', () => {
  const T0 = '2026-11-28T12:00:00.000Z';
  const CONNECTION_EVENTS = [
    'cloud.relay_connection_lost',
    'cloud.relay_connection_closed',
    'cloud.doorbell_lost',
    'cloud.doorbell_refused',
    'cloud.doorbell_unanswered',
    'cloud.doorbell_subscribe_ended',
    'cloud.relay_reconnect_scheduled',
  ];
  const connectionLog = (w: RelayWorld): unknown[] =>
    w.logger.entries.filter((entry) => CONNECTION_EVENTS.includes(entry.event));

  it('logs a doorbell dropped with 1006 while idle, and subscribes it again on a new connection 1 s later', async () => {
    const w = relayWorld();
    await w.relay.start();
    await settle();
    await w.clock.advance(30_000);
    // The wall clock steps an hour: the times written stay the wall clock's, every duration the monotonic clock's.
    w.clock.shift = 3_600_000;
    (w.sockets[0] as FakeAppSync).drop(1006);
    await settle();
    expect(connectionLog(w)).toEqual([
      {
        level: 'warn',
        event: 'cloud.relay_connection_lost',
        fields: {
          socket: 'doorbell',
          openedAt: T0,
          lastHeardAt: T0,
          openMs: 30_000,
          sinceHeardMs: 30_000,
          longestSilenceMs: 0,
          keepAlives: 0,
          silenceBoundMs: 1e12,
          subscriptions: 1,
          waiting: 0,
          why: 'closed',
          code: 1006,
          reason: '',
          detail: null,
        },
      },
      { level: 'info', event: 'cloud.doorbell_lost', fields: { sessions: 0 } },
      {
        level: 'info',
        event: 'cloud.relay_reconnect_scheduled',
        fields: { after: 'lost', delayMs: FIRST_RECONNECT_MS, failures: 1 },
      },
    ]);
    await w.clock.advance(FIRST_RECONNECT_MS - 1);
    expect(w.sockets).toHaveLength(1);
    await w.clock.advance(1);
    expect(w.sockets).toHaveLength(2);
    expect((w.sockets[1] as FakeAppSync).subscriptions()).toEqual([BELL]);
    expect(w.relay.checkinState()).toBe('listening');
  });

  it('retries a doorbell whose subscribe was dropped with 1006 once, after 1 s, and logs no refusal', async () => {
    const w = relayWorld();
    w.holdSubscribes = true;
    // Not awaited: `start` waits on the doorbell's subscribe, which is held.
    const started = w.relay.start();
    await settle();
    (w.sockets[0] as FakeAppSync).drop(1006);
    await settle();
    expect(w.logger.events('warn')).toEqual(['cloud.relay_connection_lost']);
    expect(connectionLog(w).slice(1)).toEqual([
      { level: 'info', event: 'cloud.doorbell_lost', fields: { sessions: 0 } },
      {
        level: 'info',
        event: 'cloud.relay_reconnect_scheduled',
        fields: { after: 'lost', delayMs: FIRST_RECONNECT_MS, failures: 1 },
      },
      { level: 'info', event: 'cloud.doorbell_subscribe_ended', fields: { outcome: 'lost' } },
    ]);
    w.holdSubscribes = false;
    await w.clock.advance(FIRST_RECONNECT_MS);
    expect(w.sockets).toHaveLength(2);
    expect((w.sockets[1] as FakeAppSync).subscriptions()).toEqual([BELL]);
    expect(w.relay.checkinState()).toBe('listening');
    await started;
  });

  it('logs a doorbell subscribe AppSync leaves unanswered for 10 s as unanswered, not refused, and retries it', async () => {
    const w = relayWorld();
    w.holdSubscribes = true;
    // Not awaited: `start` waits on the doorbell's subscribe, which is held.
    const started = w.relay.start();
    await settle();
    await w.clock.advance(9_999);
    expect(w.logger.events('warn')).toEqual([]);
    await w.clock.advance(1);
    expect(w.logger.events('warn')).toEqual(['cloud.doorbell_unanswered']);
    expect(connectionLog(w).map((entry) => (entry as { event: string }).event)).toEqual([
      'cloud.doorbell_unanswered',
      'cloud.relay_connection_closed',
      'cloud.relay_reconnect_scheduled',
    ]);
    expect(connectionLog(w).at(-1)).toEqual({
      level: 'info',
      event: 'cloud.relay_reconnect_scheduled',
      fields: { after: 'unanswered', delayMs: FIRST_RECONNECT_MS, failures: 1 },
    });
    w.holdSubscribes = false;
    await w.clock.advance(FIRST_RECONNECT_MS);
    expect((w.sockets[1] as FakeAppSync).subscriptions()).toEqual([BELL]);
    await started;
  });

  it('finds a doorbell lost 150 s after its last keep-alive, not at the bound connection_ack named, and makes it again', async () => {
    const w = relayWorld();
    await w.relay.start();
    await settle();
    await w.clock.advance(60_000);
    (w.sockets[0] as FakeAppSync).say({ type: 'ka' });
    await w.clock.advance(149_999);
    expect(w.logger.events('warn')).toEqual([]);
    await w.clock.advance(1);
    expect(connectionLog(w)).toEqual([
      {
        level: 'warn',
        event: 'cloud.relay_connection_lost',
        fields: {
          socket: 'doorbell',
          openedAt: T0,
          lastHeardAt: '2026-11-28T12:01:00.000Z',
          openMs: 210_000,
          sinceHeardMs: 150_000,
          longestSilenceMs: 60_000,
          keepAlives: 1,
          silenceBoundMs: 150_000,
          subscriptions: 1,
          waiting: 0,
          why: 'silent',
          code: null,
          reason: null,
          detail: null,
        },
      },
      { level: 'info', event: 'cloud.doorbell_lost', fields: { sessions: 0 } },
      {
        level: 'info',
        event: 'cloud.relay_reconnect_scheduled',
        fields: { after: 'lost', delayMs: FIRST_RECONNECT_MS, failures: 1 },
      },
    ]);
    await w.clock.advance(FIRST_RECONNECT_MS);
    expect(w.sockets).toHaveLength(2);
    expect((w.sockets[1] as FakeAppSync).subscriptions()).toEqual([BELL]);
  });
  it('closes nothing of a doorbell made after one whose subscribe outlived it, and makes one again when none was (live off and on while it waited)', async () => {
    const w = relayWorld();
    w.holdSubscribes = true;
    // Not awaited: `start` waits on the doorbell's subscribe, which is held.
    const started = w.relay.start();
    await settle();
    w.settings = { ...w.settings, live: false };
    await w.clock.advance(SETTINGS_POLL_MS);
    w.settings = { ...w.settings, live: true };
    w.holdSubscribes = false;
    await w.clock.advance(SETTINGS_POLL_MS);
    // `live on` came while the first subscribe still waited, so it made no doorbell of its own.
    expect(w.sockets).toHaveLength(1);
    expect((w.sockets[0] as FakeAppSync).readyState).toBe(3);
    await w.clock.advance(10_000 - 2 * SETTINGS_POLL_MS);
    expect(connectionLog(w).slice(-2)).toEqual([
      { level: 'info', event: 'cloud.doorbell_subscribe_ended', fields: { outcome: 'no_answer' } },
      {
        level: 'info',
        event: 'cloud.relay_reconnect_scheduled',
        fields: { after: 'subscribe_ended', delayMs: FIRST_RECONNECT_MS, failures: 1 },
      },
    ]);
    expect(w.logger.events('warn')).toEqual([]);
    await w.clock.advance(FIRST_RECONNECT_MS);
    expect(w.sockets).toHaveLength(2);
    expect((w.sockets[1] as FakeAppSync).subscriptions()).toEqual([BELL]);
    expect((w.sockets[1] as FakeAppSync).readyState).toBe(1);
    expect(w.relay.checkinState()).toBe('listening');
    await started;
  });

  it("closes nothing of the doorbell that replaced a lost one when the lost one's subscribe ends", async () => {
    const w = relayWorld();
    w.holdSubscribes = true;
    const started = w.relay.start();
    await settle();
    (w.sockets[0] as FakeAppSync).drop(1006);
    w.holdSubscribes = false;
    await w.clock.advance(FIRST_RECONNECT_MS);
    expect((w.sockets[1] as FakeAppSync).subscriptions()).toEqual([BELL]);
    await w.clock.advance(10_000);
    expect((w.sockets[1] as FakeAppSync).readyState).toBe(1);
    expect(connectionLog(w).map((entry) => (entry as { event: string }).event)).toEqual([
      'cloud.relay_connection_lost',
      'cloud.doorbell_lost',
      'cloud.relay_reconnect_scheduled',
      'cloud.doorbell_subscribe_ended',
    ]);
    await started;
  });
});

describe('a doorbell subscribe refused capped (R49)', () => {
  it('closes the doorbell, holds the cap until the next midnight UTC, and asks for no token before it', async () => {
    const w = relayWorld();
    w.subscribeErrors = [{ errorType: 'UnauthorizedException', message: 'capped' }];
    await w.relay.start();
    await settle();
    expect(w.logger.entries.filter((entry) => entry.level === 'warn')).toEqual([
      { level: 'warn', event: 'cloud.doorbell_refused', fields: { code: 'capped' } },
      { level: 'warn', event: 'cloud.relay_capped', fields: { scope: 'server', until: '2026-11-29T00:00:00.000Z' } },
    ]);
    expect((w.sockets[0] as FakeAppSync).readyState).toBe(3);
    expect(w.statuses.at(-1)).toEqual({
      hostId: HOST_ID,
      at: '2026-11-28T12:00:00.000Z',
      state: 'standing_by',
      sessions: 0,
      capped: { scope: 'server', until: '2026-11-29T00:00:00.000Z' },
    });
    w.subscribeErrors = undefined;
    await w.clock.advance(12 * 3_600_000 - 1);
    expect(w.asked).toHaveLength(1);
    expect(w.sockets).toHaveLength(1);
    await w.clock.advance(1);
    expect(w.asked).toHaveLength(2);
    expect(w.sockets).toHaveLength(2);
    expect((w.sockets[1] as FakeAppSync).subscriptions()).toEqual([BELL]);
    expect(w.relay.checkinState()).toBe('listening');
  });
});

describe('the sample (R28, R29, A11)', () => {
  const CHAT: LoadedModel = { id: 'qwen3-8b-q4_k_m', name: 'Qwen3-8B', kind: 'chat', gib: 6.5, module: null };
  const sources = {
    memorySource: 'os' as const,
    memory: osMemory({ totalmem: () => 64_000, freemem: () => 16_000 }),
    cpuLoad: () => 1.25,
    diskFree: () => Promise.resolve(500_000),
    agents: () => 3,
    models: (): readonly LoadedModel[] => [CHAT],
    others: (): Promise<readonly OtherModel[]> => Promise.resolve([]),
  };

  it('holds exactly its fields, a number in each, the models by catalogue id and again in full', async () => {
    const clock = new FakeClock();
    const sample = await new HostMetrics(sources, clock, new RecordingLogger()).take();
    expect(sample).toEqual({
      cpuLoad: 1.25,
      memUsed: 48_000,
      memTotal: 64_000,
      diskFree: 500_000,
      agents: 3,
      models: ['qwen3-8b-q4_k_m'],
      loaded: [CHAT],
      others: [],
    });
    expect(Object.keys(sample ?? {}).sort(byCodeUnit)).toEqual([
      'agents',
      'cpuLoad',
      'diskFree',
      'loaded',
      'memTotal',
      'memUsed',
      'models',
      'others',
    ]);
  });

  // R28 as amended 2026-12-06: two pipelines and a chat model, each by id in `models` and in full in `loaded`.
  it('names every loaded model, two pipelines and a chat model, in the order the sources give them', async () => {
    const FAST: LoadedModel = {
      id: 'hidream-i1-fast',
      name: 'HiDream-I1 Fast',
      kind: 'image',
      gib: 75.2,
      module: 'image_generation',
    };
    const EDIT: LoadedModel = {
      id: 'qwen-image-edit-2511',
      name: 'Qwen-Image-Edit 2511',
      kind: 'edit',
      gib: 81.1,
      module: 'image_edit',
    };
    const sample = await new HostMetrics(
      { ...sources, models: () => [CHAT, FAST, EDIT] },
      new FakeClock(),
      new RecordingLogger(),
    ).take();
    expect([sample?.models, sample?.loaded]).toEqual([
      ['qwen3-8b-q4_k_m', 'hidream-i1-fast', 'qwen-image-edit-2511'],
      [CHAT, FAST, EDIT],
    ]);
  });

  it("reads macOS memory from the harness's reader: wired, anonymous and compressed as used", async () => {
    const memory = readerMemory({
      read: () =>
        Promise.resolve({
          at: 0,
          totalGiB: 64,
          pageBytes: 16_384,
          wiredGiB: 4,
          anonymousGiB: 10,
          compressorGiB: 2,
          processes: [],
        }),
    });
    await expect(memory()).resolves.toEqual({ usedBytes: 16 * 1_073_741_824, totalBytes: 64 * 1_073_741_824 });
  });

  // host-facts A12 (R19, R20): used is the total less the reader's one free memory, and a gigabyte is declared once.
  it("computes used memory from the reader's measuredFreeGiB: 256 GiB less 97 free is 170724950016 bytes", async () => {
    const memory = readerMemory({
      read: () =>
        Promise.resolve({
          at: 0,
          totalGiB: 256,
          pageBytes: 16_384,
          wiredGiB: 40,
          anonymousGiB: 110,
          compressorGiB: 9,
          processes: [],
        }),
    });
    await expect(memory()).resolves.toEqual({ usedBytes: 170_724_950_016, totalBytes: 274_877_906_944 });
  });

  it('declares the bytes in a gigabyte once under src/daemon/cloud and src/daemon/resources', async () => {
    const declared: string[] = [];
    for (const folder of ['src/daemon/cloud', 'src/daemon/resources']) {
      for (const name of await readdir(folder, { recursive: true })) {
        if (!name.endsWith('.ts')) continue;
        const lines = (await readFile(join(folder, name), 'utf8')).split('\n');
        // A gigabyte's bytes however written: matches "1_073_741_824", "1073741824" and "2 ** 30"; rejects "1_048_576".
        declared.push(...lines.filter((line) => /1_073_741_824|1073741824|2 \*\* 30/.test(line)));
      }
    }
    expect(declared).toEqual(['export const BYTES_PER_GIB = 1_073_741_824;']);
  });

  it('sends a sample without a model named by a path, logged once; skips one with a field that is not a number, logged once an hour', async () => {
    const clock = new FakeClock();
    const logger = new RecordingLogger();
    // review M1 of 00b42c194: the one entry is left out, never the sample.
    const pathy = new HostMetrics({ ...sources, models: () => [{ ...CHAT, id: 'models/a.gguf' }] }, clock, logger);
    const sample = await pathy.take();
    expect([sample?.models, sample?.loaded]).toEqual([[], []]);
    await pathy.take();
    expect(logger.entries.map((entry) => [entry.level, entry.event, entry.fields])).toEqual([
      ['warn', 'cloud.loaded_dropped', { id: 'models/a.gguf', why: 'its id is not a catalogue id or rung value' }],
    ]);
    const failed = new RecordingLogger();
    const nan = new HostMetrics({ ...sources, cpuLoad: () => Number.NaN }, clock, failed);
    await expect(nan.take()).resolves.toBeUndefined();
    await expect(nan.take()).resolves.toBeUndefined();
    expect(failed.events('error')).toEqual(['cloud.sample_failed']);
    await clock.advance(3_600_000);
    await expect(nan.take()).resolves.toBeUndefined();
    expect(failed.events('error')).toEqual(['cloud.sample_failed', 'cloud.sample_failed']);
    // A name with a slash, as a path would have, is made a display name.
    const named = new HostMetrics(
      { ...sources, models: () => [{ ...CHAT, name: 'a/b' }] },
      clock,
      new RecordingLogger(),
    );
    expect((await named.take())?.loaded).toEqual([{ ...CHAT, name: 'a b' }]);
  });

  it('returns at 5 s when its reader hangs', async () => {
    const clock = new FakeClock();
    const logger = new RecordingLogger();
    const hung = new HostMetrics({ ...sources, diskFree: () => new Promise<number>(() => undefined) }, clock, logger);
    const taking = hung.take();
    await clock.advance(SAMPLE_TIMEOUT_MS - 1);
    let done = false;
    void taking.then(() => (done = true));
    await settle();
    expect(done).toBe(false);
    await clock.advance(1);
    await expect(taking).resolves.toBeUndefined();
    expect(logger.entries[0]?.fields['kind']).toBe('SampleTimeout');
  });
});

describe("the relay's files (R21, R27, R49)", () => {
  let dir = '';
  afterEach(async () => {
    if (dir !== '') await rm(dir, { recursive: true, force: true });
  });

  it("reads live on and telemetry off for a binding with no switches of its own, and another binding's as none", async () => {
    dir = await mkdtemp(join(tmpdir(), 'asha-relay-'));
    const files = new RelayFiles(join(dir, 'cloud'));
    await expect(files.settings(HOST_ID)).resolves.toEqual({
      hostId: HOST_ID,
      live: true,
      telemetry: false,
      sharing: false,
    });
    await files.writeSettings({ hostId: 'other', live: false, telemetry: true, sharing: false });
    await expect(files.settings(HOST_ID)).resolves.toEqual({
      hostId: HOST_ID,
      live: true,
      telemetry: false,
      sharing: false,
    });
    await files.writeSettings({ hostId: HOST_ID, live: false, telemetry: true, sharing: false });
    await expect(files.settings(HOST_ID)).resolves.toEqual({
      hostId: HOST_ID,
      live: false,
      telemetry: true,
      sharing: false,
    });
    expect(JSON.parse(await readFile(join(dir, 'cloud', 'relay.json'), 'utf8'))).toEqual({
      hostId: HOST_ID,
      live: false,
      telemetry: true,
      sharing: false,
    });
    expect((await stat(join(dir, 'cloud', 'relay.json'))).mode & 0o777).toBe(0o600);
    // CC5's R13: a file written before sharing existed has no `sharing`, and reads as off.
    await writeFile(join(dir, 'cloud', 'relay.json'), JSON.stringify({ hostId: HOST_ID, live: true, telemetry: true }));
    await expect(files.settings(HOST_ID)).resolves.toEqual({
      hostId: HOST_ID,
      live: true,
      telemetry: true,
      sharing: false,
    });
    await writeFile(
      join(dir, 'cloud', 'relay.json'),
      JSON.stringify({ hostId: HOST_ID, live: true, telemetry: true, sharing: 'yes' }),
    );
    await expect(files.settings(HOST_ID)).rejects.toBeInstanceOf(RelayFileCorrupt);
  });

  it('keeps the status for its binding only, and refuses a file not of its form', async () => {
    dir = await mkdtemp(join(tmpdir(), 'asha-relay-'));
    const files = new RelayFiles(join(dir, 'cloud'));
    const status: RelayStatus = {
      hostId: HOST_ID,
      at: '2026-11-28T12:00:00.000Z',
      state: 'standing_by',
      sessions: 0,
      capped: { scope: 'server', until: '2026-11-29T00:00:00.000Z' },
    };
    await files.writeStatus(status);
    await expect(files.status(HOST_ID)).resolves.toEqual(status);
    await expect(files.status('other')).resolves.toBeUndefined();
    await writeFile(join(dir, 'cloud', 'relay-status.json'), JSON.stringify({ ...status, state: 'idle' }));
    await expect(files.status(HOST_ID)).rejects.toBeInstanceOf(RelayFileCorrupt);
    await writeFile(
      join(dir, 'cloud', 'relay.json'),
      JSON.stringify({ hostId: HOST_ID, live: 'yes', telemetry: false }),
    );
    await expect(files.settings(HOST_ID)).rejects.toBeInstanceOf(RelayFileCorrupt);
  });
});
