// The host's relay as a whole, its sampler and its two files (Cloud Connect 2, the web plan's R15, R17, R21, R25, R27,
// R28, R29, R40, R42, R49; A8's reconnect and lifetime clauses, A10's unbound clause, A11's sampler clauses, A23's host
// half). AppSync is a fake socket that answers as the Event API does; the mint is a fake request; the clock is fake.

import { createSign, generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { BoundHost } from '../../src/daemon/cloud/binding.js';
import { HostMetrics, osMemory, readerMemory, SAMPLE_TIMEOUT_MS } from '../../src/daemon/cloud/host-metrics.js';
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

class FakeClock {
  at = Date.parse('2026-11-28T12:00:00.000Z');
  private timers: { at: number; run: () => void; cancelled: boolean; seq: number }[] = [];
  private seq = 0;
  readonly now = (): number => this.at;
  readonly schedule = (run: () => void, ms: number): (() => void) => {
    this.seq += 1;
    const timer = { at: this.at + ms, run, cancelled: false, seq: this.seq };
    this.timers.push(timer);
    return () => {
      timer.cancelled = true;
    };
  };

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
  await new Promise((resolve) => setImmediate(resolve));
}

/** AppSync's half of the protocol: it acknowledges the connection, each subscribe and each publish. */
class FakeAppSync implements SocketLike {
  readyState = 0;
  readonly sent: Record<string, unknown>[] = [];
  private readonly listeners = new Map<string, ((event: { readonly data: unknown }) => void)[]>();
  subscribeErrors: Record<string, unknown>[] | undefined;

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
    if (message['type'] === 'subscribe')
      this.say(
        this.subscribeErrors === undefined
          ? { type: 'subscribe_success', id }
          : { type: 'subscribe_error', id, errors: this.subscribeErrors },
      );
    if (message['type'] === 'publish') this.say({ type: 'publish_success', id, successful: [], failed: [] });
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
  /** Delivers an event on the subscription to `channel`. */
  deliver(channel: string, event: unknown): void {
    const id = this.sent.find((each) => each['type'] === 'subscribe' && each['channel'] === channel)?.['id'];
    this.emit('message', JSON.stringify({ type: 'data', id, event: JSON.stringify(event) }));
  }
  subscriptions(): unknown[] {
    return this.sent.filter((each) => each['type'] === 'subscribe').map((each) => each['channel']);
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
const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');

function signed(typ: string, claims: Record<string, unknown>): string {
  const input = `${b64({ alg: 'RS256', kid: 'k1', typ })}.${b64(claims)}`;
  return `${input}.${createSign('RSA-SHA256').update(input).sign(RSA.privateKey).toString('base64url')}`;
}

function grantAnswer(clock: FakeClock, life = 300): RelayTokenAnswer {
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
      grants: [],
    },
    HOST_ID,
  );
  if (!parsed.ok) throw new Error(parsed.why);
  return { kind: 'ok', grant: parsed.grant };
}

function ringNotice(clock: FakeClock, sid: string, srol = 'owner'): unknown {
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
    cal: CAL,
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
    settings: { hostId: HOST_ID, live: true, telemetry: false } as RelaySettings,
    host: HOST as BoundHost | undefined,
    subscribeErrors: undefined as Record<string, unknown>[] | undefined,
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

  it('holds no doorbell with live off, and reports off', async () => {
    const w = relayWorld();
    w.settings = { hostId: HOST_ID, live: false, telemetry: false };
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

  it('renews for a ring of another role only when its grants are over 60 s old, at most once in 10 s (R16, R42)', async () => {
    const w = relayWorld();
    await w.relay.start();
    await settle();
    const socket = w.sockets[0] as FakeAppSync;
    socket.deliver(BELL, ringNotice(w.clock, '71'.repeat(16), 'viewer'));
    await settle();
    expect(w.asked).toHaveLength(1);
    await w.clock.advance(60_001);
    socket.deliver(BELL, ringNotice(w.clock, '72'.repeat(16), 'viewer'));
    await settle();
    expect(w.asked).toHaveLength(2);
    await w.clock.advance(60_001);
    socket.deliver(BELL, ringNotice(w.clock, '73'.repeat(16), 'viewer'));
    await settle();
    expect(w.asked).toHaveLength(3);
    socket.deliver(BELL, ringNotice(w.clock, '74'.repeat(16), 'viewer'));
    await settle();
    expect(w.asked).toHaveLength(3);
    expect(w.relay.openSessions).toBe(0);
    expect(socket.sent.filter((each) => each['type'] === 'publish')).toEqual([]);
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

describe('the sample (R28, R29, A11)', () => {
  const sources = {
    memorySource: 'os' as const,
    memory: osMemory({ totalmem: () => 64_000, freemem: () => 16_000 }),
    cpuLoad: () => 1.25,
    diskFree: () => Promise.resolve(500_000),
    agents: () => 3,
    models: () => ['qwen3-8b-q4_k_m'],
  };

  it('holds exactly its fields, a number in each, the models by catalogue id', async () => {
    const clock = new FakeClock();
    const sample = await new HostMetrics(sources, clock, new RecordingLogger()).take();
    expect(sample).toEqual({
      cpuLoad: 1.25,
      memUsed: 48_000,
      memTotal: 64_000,
      diskFree: 500_000,
      agents: 3,
      models: ['qwen3-8b-q4_k_m'],
    });
    expect(Object.keys(sample ?? {}).sort(byCodeUnit)).toEqual([
      'agents',
      'cpuLoad',
      'diskFree',
      'memTotal',
      'memUsed',
      'models',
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

  it('skips a sample naming a model by a path, or with a field that is not a number, logged once an hour', async () => {
    const clock = new FakeClock();
    const logger = new RecordingLogger();
    const pathy = new HostMetrics({ ...sources, models: () => ['models/a.gguf'] }, clock, logger);
    await expect(pathy.take()).resolves.toBeUndefined();
    await expect(pathy.take()).resolves.toBeUndefined();
    expect(logger.events('error')).toEqual(['cloud.sample_failed']);
    await clock.advance(3_600_000);
    await expect(pathy.take()).resolves.toBeUndefined();
    expect(logger.events('error')).toEqual(['cloud.sample_failed', 'cloud.sample_failed']);
    const nan = new HostMetrics({ ...sources, cpuLoad: () => Number.NaN }, clock, new RecordingLogger());
    await expect(nan.take()).resolves.toBeUndefined();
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
    await expect(files.settings(HOST_ID)).resolves.toEqual({ hostId: HOST_ID, live: true, telemetry: false });
    await files.writeSettings({ hostId: 'other', live: false, telemetry: true });
    await expect(files.settings(HOST_ID)).resolves.toEqual({ hostId: HOST_ID, live: true, telemetry: false });
    await files.writeSettings({ hostId: HOST_ID, live: false, telemetry: true });
    await expect(files.settings(HOST_ID)).resolves.toEqual({ hostId: HOST_ID, live: false, telemetry: true });
    expect(JSON.parse(await readFile(join(dir, 'cloud', 'relay.json'), 'utf8'))).toEqual({
      hostId: HOST_ID,
      live: false,
      telemetry: true,
    });
    expect((await stat(join(dir, 'cloud', 'relay.json'))).mode & 0o777).toBe(0o600);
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
