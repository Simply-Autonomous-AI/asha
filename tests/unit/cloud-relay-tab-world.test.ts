// The host's relay with a tab on the other end (Cloud Connect 2, the web plan's R16, R19, R27, R28, R29, R42, R49, R52;
// A11's sampler and tab-frame clauses, A20, A23's host half, A24's host half). The other relay tests play the doorbell
// alone or the sessions alone; this file runs the whole `Relay` against a fake AppSync with a tab that does what the
// website does: it reads the host's `hello`, checks its signature, derives the session's keys and seals `open`,
// heartbeats and `bye` with a relay token it signs. What the host asks the mint for, and when, is read from the mint's
// side; what it publishes is decrypted as the tab would.

import { createPublicKey, createSign, generateKeyPairSync, verify } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { BoundHost } from '../../src/daemon/cloud/binding.js';
import { HostMetrics, osMemory, readerMemory, type MetricSources } from '../../src/daemon/cloud/host-metrics.js';
import { loadedModels, type LoadedModel } from '../../src/daemon/cloud/loaded-models.js';
import { parseGrant, type RelayTokenAnswer } from '../../src/daemon/cloud/relay-api.js';
import {
  directionKeys,
  newHostSessionKey,
  openEnvelope,
  readEnvelope,
  seal,
  transcript,
  type DirectionKeys,
} from '../../src/daemon/cloud/relay-crypto.js';
import type { Sample } from '../../src/daemon/cloud/relay-frames.js';
import { HostUsage } from '../../src/daemon/cloud/host-usage.js';
import type { Grant as UsageGrant } from '../../src/daemon/cloud/recent-points.js';
import { FIRST_FRAME_WAIT_MS } from '../../src/daemon/cloud/relay-sessions.js';
import { RelayFiles, type RelaySettings, type RelayStatus } from '../../src/daemon/cloud/relay-settings.js';
import type { SocketLike } from '../../src/daemon/cloud/relay-socket.js';
import { FIRST_RECONNECT_MS, Relay, SESSION_RENEW_MS, type RelayInference } from '../../src/daemon/cloud/relay.js';
import type { ApiSink } from '../../src/daemon/cloud/api-frames.js';
import { InferenceRelay } from '../../src/daemon/cloud/inference.js';
import { InferenceSwitch, type InferenceState } from '../../src/daemon/cloud/inference-settings.js';
import { newHostKey } from '../../src/daemon/cloud/signature.js';
import { present } from '../../src/shared/assert-present.js';
import { RecordingLogger } from '../helpers/fakes.js';
import { taken } from '../helpers/publish-taken.js';
import { FakeModelServer } from '../helpers/daemon-fakes.js';
import { servedEntry } from '../helpers/licence-fixtures.js';
import { FakeHostHoldings } from '../helpers/modules.js';
import { NO_MEMORY } from '../helpers/fake-memory.js';

const T0 = Date.parse('2026-11-28T12:00:00.000Z');
const NEAR_MIDNIGHT = Date.parse('2026-11-28T23:50:00.000Z');
const UNTIL = '2026-11-29T00:00:00.000Z';
const SECOND_MS = 1_000;
const MINUTE_MS = 60_000;

class FakeClock {
  at: number;
  private timers: { at: number; run: () => void; cancelled: boolean; seq: number }[] = [];
  private seq = 0;
  constructor(start: number) {
    this.at = start;
  }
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

type Errors = readonly Record<string, unknown>[];

/** AppSync's half of the protocol, with a script for each subscribe and each publish. */
class FakeAppSync implements SocketLike {
  readyState = 0;
  readonly sent: Record<string, unknown>[] = [];
  private readonly listeners = new Map<string, ((event: { readonly data: unknown }) => void)[]>();
  /** `'ok'` accepts a subscribe, `'silent'` never answers it, a list of errors refuses it. */
  onSubscribe: (channel: string) => 'ok' | 'silent' | Errors = () => 'ok';
  /** `undefined` accepts a publish, a list of errors refuses it. */
  onPublish: (channel: string) => Errors | undefined = () => undefined;
  /** Whether a publish waits for `answerHeld` to be answered. */
  holdPublishes = false;
  private held: (() => void)[] = [];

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
    const channel = String(message['channel']);
    if (message['type'] === 'connection_init') this.say({ type: 'connection_ack', connectionTimeoutMs: 1e12 });
    if (message['type'] === 'subscribe') {
      const answer = this.onSubscribe(channel);
      if (answer === 'ok') this.say({ type: 'subscribe_success', id });
      else if (answer !== 'silent') this.say({ type: 'subscribe_error', id, errors: answer });
    }
    if (message['type'] === 'publish') {
      const errors = this.onPublish(channel);
      const answer = (): void => {
        this.say(
          errors === undefined
            ? { type: 'publish_success', id, successful: taken(message), failed: [] }
            : { type: 'publish_error', id, errors },
        );
      };
      if (this.holdPublishes) this.held.push(answer);
      else answer();
    }
  }
  close(): void {
    this.readyState = 3;
  }
  get closed(): boolean {
    return this.readyState === 3;
  }
  answerHeld(): void {
    this.held.splice(0).forEach((answer) => {
      answer();
    });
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
  subscriptions(): string[] {
    return this.sent.filter((each) => each['type'] === 'subscribe').map((each) => String(each['channel']));
  }
  /** The events published on `channel`, in order. */
  published(channel: string): string[] {
    return this.sent
      .filter((each) => each['type'] === 'publish' && each['channel'] === channel)
      .flatMap((each) => each['events'] as string[]);
  }
}

const RSA = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = RSA.publicKey.export({ type: 'spki', format: 'pem' }).toString();
const HOST_ID = Buffer.alloc(16, 0x0f).toString('base64url');
const HST = '0f'.repeat(16);
const ACCT = 'a1'.repeat(20);
const CAL = 'ca'.repeat(20);
const CAL2 = 'cb'.repeat(20);
const BELL = `/bell/${ACCT}/${HST}`;
const HOSTS = {
  http: 'abcdefghijklmnopqrstuvwxyz.appsync-api.us-west-2.amazonaws.com',
  realtime: 'abcdefghijklmnopqrstuvwxyz.appsync-realtime-api.us-west-2.amazonaws.com',
};
const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
const sidOf = (n: number): string => n.toString(16).padStart(32, '0');
const inChannel = (sid: string): string => `/in/${ACCT}/${HST}/${sid}`;
const outChannel = (sid: string): string => `/out/${ACCT}/${HST}/${sid}`;

function signed(typ: string, claims: Record<string, unknown>): string {
  const input = `${b64({ alg: 'RS256', kid: 'k1', typ })}.${b64(claims)}`;
  return `${input}.${createSign('RSA-SHA256').update(input).sign(RSA.privateKey).toString('base64url')}`;
}

type Answer = (clock: FakeClock) => RelayTokenAnswer;

function grantAnswer(clock: FakeClock, life = 300): RelayTokenAnswer {
  const iat = Math.floor(clock.now() / SECOND_MS);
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
      grants: [{ cal: CAL2, role: 'operator', userName: 'second' }],
    },
    HOST_ID,
  );
  if (!parsed.ok) throw new Error(parsed.why);
  return { kind: 'ok', grant: parsed.grant };
}

const unavailable = (): RelayTokenAnswer => ({ kind: 'unavailable', status: 503 });
const capped = (): RelayTokenAnswer => ({ kind: 'capped', scope: 'account', until: UNTIL });

let jtis = 0;
/** A notice id of the form the cloud gives: 32 lower-case hexadecimal characters, never one twice. */
function nextJti(): string {
  jtis += 1;
  return jtis.toString(16).padStart(32, 'f');
}

/** A doorbell notice of any kind, signed as the cloud signs one, with all the claims a notice of that kind has. */
function notice(clock: FakeClock, claims: Record<string, unknown>): string {
  const iat = Math.floor(clock.now() / SECOND_MS);
  return signed('sa-relay-notice+jwt', {
    aud: 'sa-relay-notice',
    stg: 'beta',
    acct: ACCT,
    hst: HST,
    iat,
    exp: iat + 30,
    jti: nextJti(),
    ...claims,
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

const SAMPLE: Sample = {
  cpuLoad: 1.5,
  memUsed: 8_000_000_000,
  memTotal: 64_000_000_000,
  diskFree: 100_000_000_000,
  agents: 2,
  models: ['qwen3-8b-q4_k_m'],
};

interface WorldOptions {
  readonly answers?: Answer[];
  readonly start?: number;
  readonly files?: Pick<RelayFiles, 'settings' | 'writeStatus'>;
  readonly telemetry?: boolean;
  readonly sample?: (clock: FakeClock, logger: RecordingLogger) => () => Promise<Sample | undefined>;
  readonly caps?: () => { readonly memory: 'vm_stat' | 'os'; readonly unified: boolean };
  /** CC6: the relay's remote inference, made from the world's clock and logger. */
  readonly inference?: (clock: FakeClock, logger: RecordingLogger) => RelayInference;
  /**
   * Fleet-readings R2 to R7: the one sampler on the world's clock, whose window closes send each session its frames;
   * by default unbound, so its windows add no figure.
   */
  readonly usage?: (clock: FakeClock, logger: RecordingLogger) => HostUsage;
  /** The relay's calls in (chat part 2, T8b): handed each console session's API calls and its close. */
  readonly api?: ApiSink;
}

interface World {
  readonly clock: FakeClock;
  readonly logger: RecordingLogger;
  readonly relay: Relay;
  readonly sockets: FakeAppSync[];
  /** When each relay token was asked for. */
  readonly asked: number[];
  readonly statuses: RelayStatus[];
  readonly events: string[];
  settings: RelaySettings;
  onSubscribe: (channel: string) => 'ok' | 'silent' | Errors;
  onPublish: (channel: string) => Errors | undefined;
}

function relayWorld(options: WorldOptions = {}): World {
  const clock = new FakeClock(options.start ?? T0);
  const logger = new RecordingLogger();
  const answers = [...(options.answers ?? [grantAnswer])];
  const w: Omit<World, 'relay'> = {
    clock,
    logger,
    sockets: [],
    asked: [],
    statuses: [],
    events: [],
    settings: { hostId: HOST_ID, live: true, telemetry: options.telemetry === true, sharing: true },
    onSubscribe: () => 'ok',
    onPublish: () => undefined,
  };
  const relay = new Relay({
    clock,
    logger,
    readHost: () => Promise.resolve(HOST),
    files: options.files ?? {
      settings: () => Promise.resolve(w.settings),
      writeStatus: (status) => {
        w.statuses.push(status);
        return Promise.resolve();
      },
    },
    requestToken: () => {
      w.asked.push(clock.now());
      const next = answers.length > 1 ? answers.shift() : answers[0];
      return Promise.resolve((next ?? grantAnswer)(clock));
    },
    open: (url) => {
      const socket = new FakeAppSync(url);
      socket.onSubscribe = (channel) => w.onSubscribe(channel);
      socket.onPublish = (channel) => w.onPublish(channel);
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
    caps: options.caps ?? (() => ({ memory: 'os', unified: false })),
    sample: options.sample === undefined ? () => Promise.resolve(undefined) : options.sample(clock, logger),
    ...(options.inference === undefined ? {} : { inference: options.inference(clock, logger) }),
    usage: (options.usage ?? ((at, log) => sampler(at, log, null)))(clock, logger),
    ...(options.api === undefined ? {} : { api: options.api }),
  });
  return Object.assign(w, { relay });
}

/**
 * The one sampler (fleet-readings R2) on `clock` under `grant`: one core 25% busy and a GPU at 63 in each window, so a
 * window's point is `{cpuCores: 1, cpuPercent: 25, gpuPercent: 63}` where the grant lets it be sent; `told` records
 * each session's open, its readings and its close.
 */
function sampler(clock: FakeClock, logger: RecordingLogger, grant: UsageGrant | null, told?: string[]): HostUsage {
  let ticks = 0;
  const usage = new HostUsage({
    ...NO_MEMORY,
    cpus: () => {
      ticks += 1;
      return [{ user: ticks, nice: 0, sys: 0, idle: 3 * ticks, irq: 0 }];
    },
    poller: { acquire: () => undefined, release: () => undefined, meanBetween: () => ({ count: 15, mean: 63 }) },
    memory: () => Promise.resolve({ usedBytes: 6, totalBytes: 8 }),
    grant: () => Promise.resolve(grant),
    clock,
    logger,
  });
  if (told === undefined) return usage;
  return Object.assign(usage, {
    opened: (sid: string, role: 'owner' | 'operator') => {
      told.push(`opened ${sid} ${role}`);
      HostUsage.prototype.opened.call(usage, sid, role);
    },
    reading: (sid: string) => {
      told.push(`reading ${sid}`);
      return HostUsage.prototype.reading.call(usage, sid);
    },
    closed: (sid: string) => {
      told.push(`closed ${sid}`);
      HostUsage.prototype.closed.call(usage, sid);
    },
  });
}

/** The tab's end of one session. */
class Tab {
  private readonly key = newHostSessionKey();
  private counter = 0;
  private keys: DirectionKeys | undefined;
  readonly in: string;
  readonly out: string;

  constructor(
    private readonly w: World,
    readonly sid: string,
    readonly cal = CAL,
  ) {
    this.in = inChannel(sid);
    this.out = outChannel(sid);
  }

  /** The newest socket: the one the doorbell is on. */
  private get socket(): FakeAppSync {
    const socket = this.w.sockets.at(-1);
    if (socket === undefined) throw new Error('no connection');
    return socket;
  }

  /** The doorbell's `ring` for this session, delivered as the cloud's notice. */
  /** The owner's tab is of CAL, the world's `ocal`; any other `cal` is an operator's (CC5's R11, R43). */
  private get role(): 'owner' | 'operator' {
    return this.cal === CAL ? 'owner' : 'operator';
  }

  /** `claims` adds to the ring: CC6's `spur`, which the mint signs only for a connector. */
  ring(srol: string = this.role, claims: Record<string, unknown> = {}): void {
    this.socket.deliver(
      BELL,
      notice(this.w.clock, {
        knd: 'ring',
        jti: this.sid.split('').reverse().join(''),
        sid: this.sid,
        cal: this.cal,
        srol,
        tpk: this.key.publicKey.toString('base64url'),
        ...claims,
      }),
    );
  }

  /** The `hello` the host published on `out`, its signature checked against the host's identity key. */
  hello(): { st: string; verified: boolean } {
    const first = this.socket.published(this.out)[0] ?? this.allSockets().flatMap((s) => s.published(this.out))[0];
    if (first === undefined) throw new Error('no hello');
    const hello = JSON.parse(first) as { st: 'ok' | 'busy'; pk: string; sig: string };
    const hostKey = Buffer.from(hello.pk, 'base64url');
    const bytes = transcript({
      stage: 'beta',
      status: hello.st,
      role: this.role,
      acct: ACCT,
      hst: HST,
      sid: this.sid,
      cal: this.cal,
      tabKey: this.key.publicKey,
      hostKey,
    });
    this.keys = directionKeys(this.key.secretWith(hostKey), bytes);
    return {
      st: hello.st,
      verified: verify(null, bytes, createPublicKey(HOST.key.privateKey), Buffer.from(hello.sig, 'base64url')),
    };
  }

  private allSockets(): FakeAppSync[] {
    return this.w.sockets;
  }

  /** A relay token as the mint would give this tab, living `life` seconds from now. */
  token(life = 300): string {
    const iat = Math.floor(this.w.clock.now() / SECOND_MS);
    return signed('sa-relay+jwt', {
      aud: 'sa-relay',
      rol: 'tab',
      acct: ACCT,
      hst: HST,
      stg: 'beta',
      iat,
      exp: iat + life,
      sid: this.sid,
      cal: this.cal,
    });
  }

  send(frame: Record<string, unknown>): void {
    if (this.keys === undefined) this.hello();
    const keys = this.keys as DirectionKeys;
    const event: unknown = JSON.parse(seal(keys.tabToHost, this.counter, this.in, Buffer.from(JSON.stringify(frame))));
    this.counter += 1;
    this.socket.deliver(this.in, event);
  }

  open(): void {
    this.send({ k: 'open', token: this.token() });
  }
  heartbeat(): void {
    this.send({ k: 'heartbeat', token: this.token() });
  }
  bye(): void {
    this.send({ k: 'bye' });
  }

  /** What the host published after its `hello`, decrypted. */
  frames(): Record<string, unknown>[] {
    if (this.keys === undefined) this.hello();
    const keys = this.keys as DirectionKeys;
    return this.allSockets()
      .flatMap((socket) => socket.published(this.out))
      .slice(1)
      .map((event) => {
        const envelope = readEnvelope(JSON.parse(event));
        const plain = envelope === undefined ? undefined : openEnvelope(keys.hostToTab, this.out, envelope);
        return JSON.parse(plain?.toString('utf8') ?? 'null') as Record<string, unknown>;
      });
  }

  /** Everything published on this session's `out`, hello included. */
  publishes(): number {
    return this.allSockets().flatMap((socket) => socket.published(this.out)).length;
  }
}

/** A tab whose ring the host has acted on and whose `open` it has accepted. */
async function opened(w: World, n: number, cal = CAL): Promise<Tab> {
  const tab = new Tab(w, sidOf(n), cal);
  tab.ring();
  await settle();
  tab.open();
  await settle();
  return tab;
}

/** Advances `ms` a minute at a time, each of `tabs` sending a heartbeat at the end of every minute. */
async function keepAlive(w: World, tabs: readonly Tab[], ms: number): Promise<void> {
  if (ms <= 0) return;
  const step = Math.min(MINUTE_MS, ms);
  await w.clock.advance(step);
  if (step === MINUTE_MS)
    tabs.forEach((tab) => {
      tab.heartbeat();
    });
  await settle();
  await keepAlive(w, tabs, ms - step);
}

describe("the host's token requests (R42, A20)", () => {
  it('asks for one at connect and none while standing by, however long it waits', async () => {
    const w = relayWorld();
    await w.relay.start();
    await settle();
    expect(w.asked).toEqual([T0]);
    await w.clock.advance(3_600_000);
    expect(w.asked).toEqual([T0]);
    expect(w.sockets).toHaveLength(1);
    expect(w.relay.checkinState()).toBe('listening');
  });

  it('asks for one on a ring with 59 seconds left and for none with 61, the session starting after the answer', async () => {
    const w = relayWorld();
    await w.relay.start();
    await settle();
    expect(SESSION_RENEW_MS).toBe(240_000);
    await w.clock.advance(239_000);
    const early = new Tab(w, sidOf(1));
    early.ring();
    await settle();
    expect(w.asked).toEqual([T0]);
    expect(w.relay.openSessions).toBe(1);
    early.open();
    await settle();
    early.bye();
    await settle();
    expect(w.relay.openSessions).toBe(0);
    await w.clock.advance(2_000);
    const late = new Tab(w, sidOf(2));
    late.ring();
    await settle();
    expect(w.asked).toEqual([T0, T0 + 241_000]);
    expect(w.relay.openSessions).toBe(1);
    expect(late.hello()).toEqual({ st: 'ok', verified: true });
  });

  it('asks for one on a ring at exactly 60 seconds left (R42: within 60 seconds of expiry), and for none a millisecond before that', async () => {
    const w = relayWorld();
    await w.relay.start();
    await settle();
    await w.clock.advance(239_999);
    const before = new Tab(w, sidOf(1));
    before.ring();
    await settle();
    expect(w.asked).toEqual([T0]);
    before.open();
    await settle();
    before.bye();
    await settle();
    await w.clock.advance(1);
    const edge = new Tab(w, sidOf(2));
    edge.ring();
    await settle();
    expect(w.asked).toEqual([T0, T0 + 240_000]);
    expect(w.relay.openSessions).toBe(1);
  });

  it('asks for one every 240 seconds while a session is open, and for none once it is closed', async () => {
    const w = relayWorld();
    await w.relay.start();
    await settle();
    const tab = await opened(w, 1);
    expect(w.asked).toEqual([T0]);
    await keepAlive(w, [tab], 900_000);
    expect(w.relay.openSessions).toBe(1);
    expect(w.asked.map((at) => at - T0)).toEqual([0, 240_000, 480_000, 720_000]);
    tab.bye();
    await settle();
    expect(w.relay.openSessions).toBe(0);
    await w.clock.advance(1_200_000);
    expect(w.asked.map((at) => at - T0)).toEqual([0, 240_000, 480_000, 720_000]);
    expect(tab.frames().filter((frame) => frame['k'] === 'heartbeat_ack')).toHaveLength(15);
  });

  it('asks for exactly one each time it resubscribes to its doorbell after a loss', async () => {
    const w = relayWorld();
    await w.relay.start();
    await settle();
    (w.sockets[0] as FakeAppSync).emit('close');
    await w.clock.advance(FIRST_RECONNECT_MS);
    expect(w.sockets.map((socket) => socket.subscriptions())).toEqual([[BELL], [BELL]]);
    expect(w.asked.map((at) => at - T0)).toEqual([0, FIRST_RECONNECT_MS]);
    (w.sockets[1] as FakeAppSync).emit('close');
    await w.clock.advance(FIRST_RECONNECT_MS);
    expect(w.sockets.map((socket) => socket.subscriptions())).toEqual([[BELL], [BELL], [BELL]]);
    expect(w.asked.map((at) => at - T0)).toEqual([0, 1_000, 2_000]);
    await w.clock.advance(600_000);
    expect(w.asked).toHaveLength(3);
  });

  it("asks for one before an operator's ring only when the grants it reads are over 60 seconds old (R42; CC5's R45)", async () => {
    const w = relayWorld();
    await w.relay.start();
    await settle();
    await w.clock.advance(59_999);
    new Tab(w, sidOf(1), CAL2).ring();
    await settle();
    expect(w.asked).toHaveLength(1);
    await w.clock.advance(1);
    new Tab(w, sidOf(2), CAL2).ring();
    await settle();
    expect(w.asked).toHaveLength(1);
    await w.clock.advance(1);
    new Tab(w, sidOf(3), CAL2).ring();
    await settle();
    expect(w.asked.map((at) => at - T0)).toEqual([0, 60_001]);
    // The renewal made the grants new again: a ring at once asks for nothing. All four are operator rings the list names,
    // so all four sessions are open.
    new Tab(w, sidOf(4), CAL2).ring();
    await settle();
    expect(w.asked).toHaveLength(2);
    expect(w.relay.openSessions).toBe(4);
  });

  it('asks for no second within 10 seconds of one for grants, though the first was refused and the grants stay old', async () => {
    const w = relayWorld({ answers: [grantAnswer, unavailable] });
    await w.relay.start();
    await settle();
    await w.clock.advance(61_000);
    new Tab(w, sidOf(1), CAL2).ring();
    await settle();
    expect(w.asked.map((at) => at - T0)).toEqual([0, 61_000]);
    await w.clock.advance(5_000);
    new Tab(w, sidOf(2), CAL2).ring();
    await settle();
    await w.clock.advance(4_999);
    new Tab(w, sidOf(3), CAL2).ring();
    await settle();
    expect(w.asked.map((at) => at - T0)).toEqual([0, 61_000]);
    await w.clock.advance(1);
    new Tab(w, sidOf(4), CAL2).ring();
    await settle();
    expect(w.asked.map((at) => at - T0)).toEqual([0, 61_000, 71_000]);
    expect(w.relay.openSessions).toBe(0);
  });

  /** The claims of a good ring and of a good end, so that only the kind is wrong in a case below. */
  const ringClaims = (): Record<string, unknown> => ({
    sid: sidOf(9),
    cal: CAL,
    srol: 'owner',
    tpk: newHostSessionKey().publicKey.toString('base64url'),
  });
  const endClaims = { scp: 'all' };

  it.each([
    ['ping', { knd: 'ping' }],
    ['ping, with all the claims of a ring', { knd: 'ping', ...ringClaims() }],
    ['ping, with all the claims of an end', { knd: 'ping', ...endClaims }],
    ['test', { knd: 'test' }],
    ['an upper-case RING, with a ring’s claims', { knd: 'RING', ...ringClaims() }],
    ['a kind that only begins with ring', { knd: 'ringing', ...ringClaims() }],
    ['no kind at all, with a ring’s claims', ringClaims()],
    ['a ring with the claims of an end', { knd: 'ring', ...endClaims }],
  ])('drops and counts a signed, current notice of %s, and asks for and publishes nothing', async (_name, claims) => {
    const w = relayWorld();
    await w.relay.start();
    await settle();
    const socket = w.sockets[0] as FakeAppSync;
    socket.deliver(BELL, notice(w.clock, claims));
    await settle();
    expect(w.relay.drops.get('notice')).toBe(1);
    expect(w.relay.openSessions).toBe(0);
    expect(w.asked).toHaveLength(1);
    expect(socket.sent.filter((each) => each['type'] === 'publish')).toEqual([]);
    expect(socket.subscriptions()).toEqual([BELL]);
    // The same doorbell still rings: a ring after it is acted on.
    const tab = new Tab(w, sidOf(1));
    tab.ring();
    await settle();
    expect(w.relay.openSessions).toBe(1);
    expect(w.relay.drops.get('notice')).toBe(1);
  });
});

describe('a host answered capped (R49, A23)', () => {
  /** Two sessions open on a connected doorbell near midnight, the renewal at 240 s answered capped until 00:00 UTC. */
  async function cappedInSession(): Promise<{ w: World; tabs: Tab[] }> {
    const w = relayWorld({ start: NEAR_MIDNIGHT, answers: [grantAnswer, capped, grantAnswer] });
    await w.relay.start();
    await settle();
    const first = await opened(w, 1);
    const second = await opened(w, 2, CAL2);
    expect(w.relay.openSessions).toBe(2);
    await keepAlive(w, [first, second], 239_000);
    expect(w.relay.openSessions).toBe(2);
    expect(w.asked).toHaveLength(1);
    await w.clock.advance(1_000);
    return { w, tabs: [first, second] };
  }

  it('closes its sessions when the answer comes, keeps its state, drops a ring meanwhile and asks nothing before until', async () => {
    const { w } = await cappedInSession();
    // The renewal at 240 s was answered capped: both sessions are closed then, inside the 5 seconds.
    expect(w.asked.map((at) => at - NEAR_MIDNIGHT)).toEqual([0, 240_000]);
    expect(w.relay.openSessions).toBe(0);
    expect(
      w.logger.entries.filter((entry) => entry.event === 'cloud.session_closed').map((e) => e.fields['reason']),
    ).toEqual(['closed', 'closed']);
    // The state is kept: still listening, standing by, the doorbell connection still open, and the limit on record.
    expect(w.relay.checkinState()).toBe('listening');
    expect(w.statuses.at(-1)).toMatchObject({
      state: 'standing_by',
      sessions: 0,
      capped: { scope: 'account', until: UNTIL },
    });
    expect(w.sockets).toHaveLength(1);
    expect((w.sockets[0] as FakeAppSync).readyState).toBe(1);
    expect(w.logger.events('warn')).toContain('cloud.relay_capped');
    // A ring in the meantime is dropped and counted, with no key derived and nothing published.
    const meanwhile = new Tab(w, sidOf(3));
    meanwhile.ring();
    await settle();
    expect(w.relay.drops.get('notice')).toBe(1);
    expect(w.relay.openSessions).toBe(0);
    expect(meanwhile.publishes()).toBe(0);
    expect(w.sockets[0]?.subscriptions()).not.toContain(meanwhile.in);
    // No token is asked for before until.
    await w.clock.advance(Date.parse(UNTIL) - w.clock.now() - 1);
    expect(w.asked).toHaveLength(2);
    expect(w.relay.openSessions).toBe(0);
  });

  it('asks for one token at until, its doorbell still connected, and takes rings again', async () => {
    const { w } = await cappedInSession();
    await w.clock.advance(Date.parse(UNTIL) - w.clock.now() - 1);
    expect(w.asked).toHaveLength(2);
    await w.clock.advance(1);
    expect(w.asked.map((at) => at - NEAR_MIDNIGHT)).toEqual([0, 240_000, 600_000]);
    expect(w.statuses.at(-1)?.capped).toBeUndefined();
    const after = new Tab(w, sidOf(4));
    after.ring();
    await settle();
    expect(w.relay.openSessions).toBe(1);
  });

  it('asks for no token before until at the start either, and one at it', async () => {
    const w = relayWorld({ start: NEAR_MIDNIGHT, answers: [capped, grantAnswer] });
    await w.relay.start();
    await settle();
    expect(w.asked).toHaveLength(1);
    expect(w.sockets).toEqual([]);
    await w.clock.advance(Date.parse(UNTIL) - w.clock.now() - 1);
    expect(w.asked).toHaveLength(1);
    await w.clock.advance(1);
    expect(w.asked.map((at) => at - NEAR_MIDNIGHT)).toEqual([0, 600_000]);
    expect(w.sockets).toHaveLength(1);
  });

  it('asks for no token before until when its doorbell connection is lost after the cap was learned', async () => {
    const { w } = await cappedInSession();
    (w.sockets[0] as FakeAppSync).emit('close');
    await w.clock.advance(Date.parse(UNTIL) - w.clock.now() - 1);
    expect(w.asked.map((at) => at - NEAR_MIDNIGHT)).toEqual([0, 240_000]);
    await w.clock.advance(1);
    expect(w.asked.map((at) => at - NEAR_MIDNIGHT)).toEqual([0, 240_000, 600_000]);
  });

  it('ends publishing on a session whose publish is refused capped, and asks the mint once', async () => {
    const w = relayWorld();
    await w.relay.start();
    await settle();
    const refused = await opened(w, 1);
    const other = await opened(w, 2, CAL2);
    expect(w.asked).toHaveLength(1);
    const before = refused.publishes();
    w.onPublish = (channel) =>
      channel === refused.out ? [{ errorType: 'UnauthorizedException', message: 'capped' }] : undefined;
    refused.heartbeat();
    await settle();
    // The heartbeat_ack was refused: the session is closed, nothing is retried, and the mint is asked exactly once.
    expect(refused.publishes()).toBe(before + 1);
    expect(w.relay.openSessions).toBe(1);
    expect(w.asked).toHaveLength(2);
    expect(w.logger.entries.at(-1)?.fields).toMatchObject({ reason: 'publish-capped', open: 1 });
    refused.heartbeat();
    refused.heartbeat();
    await w.clock.advance(60_000);
    expect(refused.publishes()).toBe(before + 1);
    expect(w.asked).toHaveLength(2);
    // The other session is served as before.
    other.heartbeat();
    await settle();
    expect(other.frames().map((frame) => frame['k'])).toEqual(['caps', 'heartbeat_ack']);
    expect(w.relay.openSessions).toBe(1);
  });
});

describe('a session subscribe that is refused, fails or gets no answer (R52, A24)', () => {
  const REFUSALS: [string, Errors | 'silent'][] = [
    ['refused already_subscribed', [{ errorType: 'UnauthorizedException', message: 'already_subscribed' }]],
    ['refused capped', [{ errorType: 'UnauthorizedException', message: 'capped' }]],
    ['refused meter_unavailable', [{ errorType: 'UnauthorizedException', message: 'meter_unavailable' }]],
    ['refused as unauthorized', [{ errorType: 'UnauthorizedException' }]],
    ['refused for no reason it names', [{ errorType: 'BadRequestException' }]],
    ['not answered', 'silent'],
  ];

  it.each(REFUSALS)(
    'is %s: not tried again, the session dropped, nothing published, no token asked for',
    async (_name, script) => {
      const w = relayWorld();
      await w.relay.start();
      await settle();
      const tab = new Tab(w, sidOf(1));
      w.onSubscribe = (channel) => (channel === tab.in ? script : 'ok');
      tab.ring();
      await settle();
      // No answer is waited for 10 seconds; a refusal comes at once.
      await w.clock.advance(10_000);
      await w.clock.advance(600_000);
      const socket = w.sockets[0] as FakeAppSync;
      expect(socket.subscriptions()).toEqual([BELL, tab.in]);
      expect(tab.publishes()).toBe(0);
      expect(w.relay.openSessions).toBe(0);
      expect(w.asked).toHaveLength(1);
      expect(socket.sent.filter((each) => each['type'] === 'publish')).toEqual([]);
      expect(w.logger.entries.filter((entry) => entry.event === 'cloud.session_closed')).toHaveLength(1);
      // Nothing is wedged: a ring for a new session is acted on, its own subscribe once.
      w.onSubscribe = () => 'ok';
      const next = new Tab(w, sidOf(2));
      next.ring();
      await settle();
      expect(socket.subscriptions()).toEqual([BELL, tab.in, next.in]);
      expect(next.hello()).toEqual({ st: 'ok', verified: true });
      expect(w.relay.openSessions).toBe(1);
    },
  );

  it('fails when the connection is lost while it waits: not tried again on the next connection, nothing published', async () => {
    const w = relayWorld();
    await w.relay.start();
    await settle();
    const tab = new Tab(w, sidOf(1));
    w.onSubscribe = (channel) => (channel === tab.in ? 'silent' : 'ok');
    tab.ring();
    await settle();
    expect(w.relay.openSessions).toBe(1);
    (w.sockets[0] as FakeAppSync).emit('close');
    await settle();
    expect(w.relay.openSessions).toBe(0);
    await w.clock.advance(FIRST_RECONNECT_MS);
    await w.clock.advance(600_000);
    expect(w.sockets).toHaveLength(2);
    expect(w.sockets.flatMap((socket) => socket.subscriptions())).toEqual([BELL, tab.in, BELL]);
    expect(tab.publishes()).toBe(0);
    expect(w.relay.openSessions).toBe(0);
  });
});

describe("the live session's telemetry (R27, R28, R29, A11)", () => {
  const MAC_READING = {
    at: 0,
    totalGiB: 64,
    pageBytes: 16_384,
    wiredGiB: 4,
    anonymousGiB: 10,
    compressorGiB: 2,
  };
  const KEYS = ['agents', 'cpuLoad', 'diskFree', 'k', 'loaded', 'memTotal', 'memUsed', 'models', 'others'];
  const CHAT: LoadedModel = { id: 'qwen3-8b-q4_k_m', name: 'Qwen3-8B', kind: 'chat', gib: 6.5, module: null };

  function sources(platform: 'macos' | 'os', reads: string[]): MetricSources {
    const common = {
      cpuLoad: () => {
        reads.push('cpuLoad');
        return 1.5;
      },
      diskFree: () => {
        reads.push('diskFree');
        return Promise.resolve(100_000_000_000);
      },
      agents: () => 2,
      models: () => [CHAT],
      others: () => Promise.resolve([]),
    };
    return platform === 'macos'
      ? {
          ...common,
          memorySource: 'vm_stat',
          memory: readerMemory({
            readPages: () => {
              reads.push('memory');
              return Promise.resolve(MAC_READING);
            },
          }),
        }
      : {
          ...common,
          memorySource: 'os',
          memory: () => {
            reads.push('memory');
            return osMemory({ totalmem: () => 64_000_000_000, freemem: () => 16_000_000_000 })();
          },
        };
  }

  it.each([
    ['macOS, from the vm_stat reader', 'macos', 'vm_stat', 16 * 1_073_741_824, 64 * 1_073_741_824],
    ['any other platform, from the os path', 'os', 'os', 48_000_000_000, 64_000_000_000],
  ] as const)(
    'sends a sample of exactly its keys, a number in each, on %s',
    async (_name, platform, memory, used, total) => {
      const reads: string[] = [];
      const w = relayWorld({
        telemetry: true,
        caps: () => ({ memory, unified: platform === 'macos' }),
        sample: (clock, logger) => {
          const metrics = new HostMetrics(sources(platform, reads), clock, logger);
          return () => metrics.take();
        },
      });
      await w.relay.start();
      await settle();
      // With no session open no sample is taken: none of the readers is touched.
      await w.clock.advance(120_000);
      expect(reads).toEqual([]);
      const tab = await opened(w, 1);
      expect(tab.frames()).toEqual([{ k: 'caps', telemetry: true, memory, unified: platform === 'macos' }]);
      expect(reads).toEqual([]);
      // As the website does after the caps: it reads others, so every sample carries them (cloud-relay.md, Telemetry).
      // The first frame at the reads, then one at each window's close (fleet-readings R8).
      tab.send({ k: 'reads', sample: ['others'] });
      await keepAlive(w, [tab], 30_000);
      const samples = tab.frames().filter((frame) => frame['k'] === 'telemetry');
      expect(samples).toHaveLength(3);
      samples.forEach((frame) => {
        expect(Object.keys(frame).sort((left, right) => left.localeCompare(right))).toEqual(KEYS);
        (['cpuLoad', 'memUsed', 'memTotal', 'diskFree', 'agents'] as const).forEach((key) => {
          expect(typeof frame[key]).toBe('number');
          expect(Number.isFinite(frame[key])).toBe(true);
        });
        expect(frame).toMatchObject({
          cpuLoad: 1.5,
          memUsed: used,
          memTotal: total,
          diskFree: 100_000_000_000,
          agents: 2,
        });
        expect(frame['models']).toEqual(['qwen3-8b-q4_k_m']);
        expect(frame['loaded']).toEqual([CHAT]);
      });
      // After the session closes no more are taken.
      tab.bye();
      await settle();
      const taken = reads.length;
      await w.clock.advance(120_000);
      expect(reads).toHaveLength(taken);
      expect(w.logger.events('error')).toEqual([]);
    },
  );

  // The web plan cloud-connect-wake-telemetry R28 as amended 2026-12-06; the owner: "I just had the Image Generation
  // team running and I know they're hosting multiple models, like HiDream and Qwen, but the Overview and Servers pages
  // only show the server as hosting a single model." The studio's samples that night named only the chat model, and
  // kept naming it after it was unloaded: they read the models agents need, not the models loaded.
  it('names every model loaded now in the samples a tab receives, the chat model and each environment pipeline, and drops one once it is unloaded', async () => {
    const server = new FakeModelServer('http://127.0.0.1:1');
    const holdings = new FakeHostHoldings();
    await server.ensureServing(servedEntry('qwen3-vl-8b-instruct-q4_k_m', 'Qwen/Qwen3-VL-8B-Instruct-GGUF', 19));
    for (const [env, command, rung, name, peakGiB] of [
      ['image_generation/images', 'generate', 'hidream-i1-fast', 'HiDream-I1 Fast', 75.2],
      ['image_edit/edits', 'edit', 'qwen-image-edit-2511-lightning', 'Qwen-Image-Edit 2511 Lightning', 82.6],
    ] as const) {
      holdings.answered(env);
      holdings.completed({ env, rung, peakGiB, floorGiB: 27, command, name });
    }
    const w = relayWorld({
      telemetry: true,
      caps: () => ({ memory: 'os', unified: false }),
      sample: (clock, logger) => {
        const metrics = new HostMetrics(
          { ...sources('os', []), models: () => loadedModels(server.loaded(), holdings.held()) },
          clock,
          logger,
        );
        return () => metrics.take();
      },
    });
    await w.relay.start();
    await settle();
    const tab = await opened(w, 1);
    await keepAlive(w, [tab], 15_000);
    const CHAT_VL: LoadedModel = {
      id: 'qwen3-vl-8b-instruct-q4_k_m',
      name: 'Qwen3-VL-8B-Instruct',
      kind: 'chat',
      gib: 19,
      module: null,
    };
    const FAST: LoadedModel = {
      id: 'hidream-i1-fast',
      name: 'HiDream-I1 Fast',
      kind: 'image',
      gib: 75.2,
      module: 'image_generation',
    };
    const EDIT: LoadedModel = {
      id: 'qwen-image-edit-2511-lightning',
      name: 'Qwen-Image-Edit 2511 Lightning',
      kind: 'edit',
      gib: 82.6,
      module: 'image_edit',
    };
    const last = (): Record<string, unknown> =>
      present(
        tab
          .frames()
          .filter((frame) => frame['k'] === 'telemetry')
          .at(-1),
        'a sample',
      );
    expect([last()['models'], last()['loaded']]).toEqual([
      ['qwen3-vl-8b-instruct-q4_k_m', 'hidream-i1-fast', 'qwen-image-edit-2511-lightning'],
      [CHAT_VL, FAST, EDIT],
    ]);
    // The chat model unloaded for idleness and the image server stopped: gone from the next sample.
    server.unloadNext = ['qwen3-vl-8b-instruct-q4_k_m'];
    await server.unloadIdle(900_000);
    holdings.exited('image_generation/images');
    await keepAlive(w, [tab], 15_000);
    expect([last()['models'], last()['loaded']]).toEqual([['qwen-image-edit-2511-lightning'], [EDIT]]);
    expect(w.logger.events('error')).toEqual([]);
  });

  const TEXT_4: UsageGrant = { hostId: HOST_ID, report: true, held: false };
  const FIGURES = { cpuCores: 1, cpuPercent: 25, gpuPercent: 63 };

  it("adds each window's usage figures to its session's frames, and tells the sampler of its open, readings and close (fleet-readings R7)", async () => {
    const told: string[] = [];
    const w = relayWorld({
      telemetry: true,
      sample: () => () => Promise.resolve(SAMPLE),
      usage: (clock, logger) => sampler(clock, logger, TEXT_4, told),
    });
    await w.relay.start();
    await settle();
    const tab = await opened(w, 1);
    await keepAlive(w, [tab], 30_000);
    // Under text 4: none until a window begun at or after the open closes (the one the relay's start began, as the
    // session opened in the same moment), then each window's figures and its memory in place of the sample's (R9).
    expect(tab.frames().filter((frame) => frame['k'] === 'telemetry')).toEqual([
      { k: 'telemetry', ...SAMPLE },
      { k: 'telemetry', ...SAMPLE, ...FIGURES, memUsed: 6, memTotal: 8 },
      { k: 'telemetry', ...SAMPLE, ...FIGURES, memUsed: 6, memTotal: 8 },
    ]);
    tab.bye();
    await settle();
    const sid = sidOf(1);
    expect(told).toEqual([
      `opened ${sid} owner`,
      ...Array.from({ length: 3 }, () => `reading ${sid}`),
      `closed ${sid}`,
    ]);
  });

  it('logs a sample the frame writer refuses, never leaving it an unhandled rejection, and keeps sampling (review L1 of 00b42c194)', async () => {
    const w = relayWorld({ telemetry: true, sample: () => () => Promise.resolve({ ...SAMPLE, cpuLoad: -1 }) });
    await w.relay.start();
    await settle();
    const tab = await opened(w, 1);
    await keepAlive(w, [tab], 15_000);
    expect(tab.frames().filter((frame) => frame['k'] === 'telemetry')).toEqual([]);
    const failed = w.logger.entries.filter((entry) => entry.event === 'cloud.sample_send_failed');
    expect(failed.map((entry) => [entry.level, String(entry.fields['error'])])).toEqual([
      ['error', 'Error: a telemetry frame is not of its form'],
      ['error', 'Error: a telemetry frame is not of its form'],
    ]);
  });

  it('sends exactly the six where the sampler gives no figure, and reads none with telemetry off', async () => {
    const w = relayWorld({ telemetry: true, sample: () => () => Promise.resolve(SAMPLE) });
    await w.relay.start();
    await settle();
    const tab = await opened(w, 1);
    await keepAlive(w, [tab], 10_000);
    expect(tab.frames().filter((frame) => frame['k'] === 'telemetry')).toEqual([{ k: 'telemetry', ...SAMPLE }]);
    const told: string[] = [];
    const quiet = relayWorld({
      telemetry: false,
      sample: () => () => Promise.resolve(SAMPLE),
      usage: (clock, logger) => sampler(clock, logger, TEXT_4, told),
    });
    await quiet.relay.start();
    await settle();
    const other = await opened(quiet, 2);
    await keepAlive(quiet, [other], 60_000);
    other.bye();
    await settle();
    expect(told).toEqual([`opened ${sidOf(2)} owner`, `closed ${sidOf(2)}`]);
  });

  it('takes no sample at all with telemetry off, a session open or not', async () => {
    const reads: string[] = [];
    const w = relayWorld({
      telemetry: false,
      sample: (clock, logger) => {
        const metrics = new HostMetrics(sources('os', reads), clock, logger);
        return () => metrics.take();
      },
    });
    await w.relay.start();
    await settle();
    const tab = await opened(w, 1);
    await keepAlive(w, [tab], 120_000);
    expect(tab.frames().map((frame) => frame['k'])).toEqual(['caps', 'heartbeat_ack', 'heartbeat_ack']);
    expect(tab.frames()[0]).toMatchObject({ telemetry: false });
    expect(reads).toEqual([]);
  });

  it.each([false, true])('is not changed by any frame a tab sends, stored %s', async (stored) => {
    // The relay is given the switches to read and a spy that fails the test on any write to them.
    const writes: string[] = [];
    const spy = {
      settings: (): Promise<RelaySettings> =>
        Promise.resolve({ hostId: HOST_ID, live: true, telemetry: stored, sharing: false }),
      writeStatus: (): Promise<void> => Promise.resolve(),
      writeSettings: (written: RelaySettings): Promise<void> => {
        writes.push(JSON.stringify(written));
        return Promise.resolve();
      },
    };
    const reads: string[] = [];
    const w = relayWorld({
      files: spy,
      sample: (clock, logger) => {
        const metrics = new HostMetrics(sources('os', reads), clock, logger);
        return () => metrics.take();
      },
    });
    await w.relay.start();
    await settle();
    const tab = new Tab(w, sidOf(1));
    tab.ring();
    await settle();
    // Before `open`, and after it: the host's own kinds sent from the tab, and words that name a switch.
    const attempts: Record<string, unknown>[] = [
      { k: 'telemetry', ...SAMPLE },
      { k: 'telemetry', telemetry: !stored },
      { k: 'caps', telemetry: !stored, memory: 'os', unified: false },
      { k: 'telemetry_on' },
      { k: 'telemetry_off' },
      { k: 'live', live: false },
    ];
    attempts.forEach((frame) => {
      tab.send(frame);
    });
    await settle();
    tab.open();
    await settle();
    await w.clock.advance(MINUTE_MS);
    tab.heartbeat();
    attempts.forEach((frame) => {
      tab.send({ ...frame, again: true });
    });
    await settle();
    expect(w.relay.openSessions).toBe(1);
    expect(writes).toEqual([]);
    // And the session behaves by the stored switch: its caps say it, and samples flow only when it is on.
    expect(tab.frames()[0]).toEqual({ k: 'caps', telemetry: stored, memory: 'os', unified: false });
    expect(tab.frames().filter((frame) => frame['k'] === 'telemetry').length > 0).toBe(stored);
    expect(reads.length > 0).toBe(stored);
  });

  it('does not wait on a reader that hangs: heartbeats, a second session and a bye are served while it hangs, and it returns at 5 seconds', async () => {
    const readerCalls: string[] = [];
    const w = relayWorld({
      telemetry: true,
      sample: (clock, logger) => {
        const hung: MetricSources = {
          ...sources('os', []),
          memory: () => {
            readerCalls.push('memory');
            return new Promise(() => undefined);
          },
        };
        const metrics = new HostMetrics(hung, clock, logger);
        return () => metrics.take();
      },
    });
    await w.relay.start();
    await settle();
    const first = await opened(w, 1);
    // The first sample is due FIRST_FRAME_WAIT_MS after the open (fleet-readings R8), and its reader never answers.
    await w.clock.advance(FIRST_FRAME_WAIT_MS - 1);
    expect(readerCalls).toEqual([]);
    await w.clock.advance(1);
    expect(readerCalls).toEqual(['memory']);
    first.heartbeat();
    await settle();
    // The heartbeat is answered at once, with the reader still hanging.
    expect(first.frames().map((frame) => frame['k'])).toEqual(['caps', 'heartbeat_ack']);
    await w.clock.advance(1_000);
    const second = await opened(w, 2, CAL2);
    expect(second.frames()).toEqual([{ k: 'caps', telemetry: true, memory: 'os', unified: false }]);
    expect(w.logger.events('error')).toEqual([]);
    // 5 seconds after the reader was called the sample is skipped and logged, naming the failure.
    await w.clock.advance(3_999);
    expect(w.logger.events('error')).toEqual([]);
    await w.clock.advance(1);
    expect(w.logger.events('error')).toEqual(['cloud.sample_failed']);
    expect(w.logger.entries.at(-1)?.fields['kind']).toBe('SampleTimeout');
    expect(first.frames().filter((frame) => frame['k'] === 'telemetry')).toEqual([]);
    // The session goes on being sampled after the skip, and ends on its bye at once.
    first.bye();
    await settle();
    expect(w.relay.openSessions).toBe(1);
    await w.relay.stop();
    expect(w.relay.openSessions).toBe(0);
  });
});

describe('the daemon stopping tells each open page, before its connection closes (the web plan live-resilience R25)', () => {
  it('the owner’s session and a shared one are told `stopping`, on a socket still open, and the stop ends once AppSync has both', async () => {
    const w = relayWorld();
    await w.relay.start();
    await settle();
    const owner = await opened(w, 1);
    const shared = await opened(w, 2, CAL2);
    const socket = w.sockets.at(-1);
    if (socket === undefined) throw new Error('no connection');
    socket.holdPublishes = true;
    let stopped = false;
    const stopping = w.relay.stop().then(() => {
      stopped = true;
    });
    await settle();
    expect([stopped, socket.closed]).toEqual([false, false]);
    socket.answerHeld();
    await stopping;
    expect([owner.frames().at(-1), shared.frames().at(-1)]).toEqual([
      { k: 'host_bye', why: 'stopping' },
      { k: 'host_bye', why: 'stopping' },
    ]);
    expect([socket.closed, w.relay.openSessions]).toEqual([true, 0]);
  });

  it('is held up 2 s at most by a relay that does not answer, and not at all with no page open', async () => {
    const w = relayWorld();
    await w.relay.start();
    await settle();
    await opened(w, 1);
    const socket = w.sockets.at(-1);
    if (socket === undefined) throw new Error('no connection');
    socket.holdPublishes = true;
    let stopped = false;
    const stopping = w.relay.stop().then(() => {
      stopped = true;
    });
    await w.clock.advance(1_999);
    expect([stopped, socket.closed]).toEqual([false, false]);
    await w.clock.advance(1);
    await stopping;
    expect(socket.closed).toBe(true);
    const none = relayWorld();
    await none.relay.start();
    await settle();
    await none.relay.stop();
    expect(none.sockets.at(-1)?.closed).toBe(true);
  });
});

describe('the settings file the tab never writes (R27)', () => {
  let dir = '';
  afterEach(async () => {
    if (dir !== '') await rm(dir, { recursive: true, force: true });
    dir = '';
  });

  it('holds no relay.json at all after a session where no command ever wrote one', async () => {
    dir = await mkdtemp(join(tmpdir(), 'asha-relay-tab-'));
    const files = new RelayFiles(join(dir, 'cloud'));
    const w = relayWorld({ files });
    await w.relay.start();
    await settle();
    const tab = await opened(w, 1);
    tab.send({ k: 'telemetry', ...SAMPLE });
    tab.send({ k: 'telemetry', telemetry: true });
    await settle();
    expect(tab.frames()[0]).toMatchObject({ k: 'caps', telemetry: false });
    // Stopping writes the relay's last status; the settings file is none of its business.
    await w.relay.stop();
    await expect(stat(join(dir, 'cloud', 'relay.json'))).rejects.toThrow('ENOENT');
    await expect(files.settings(HOST_ID)).resolves.toEqual({
      hostId: HOST_ID,
      live: true,
      telemetry: false,
      sharing: false,
    });
    expect((await readFile(join(dir, 'cloud', 'relay-status.json'), 'utf8')).includes('"state"')).toBe(true);
  });
});

describe('the relay’s calls in, wired into the relay (chat part 2, T8b)', () => {
  it('hands each session’s api_req and api_cancel to its sink with that session, and its close, two tabs apart', async () => {
    const told: string[] = [];
    const api: ApiSink = {
      request: (session, frame) => {
        told.push(`request ${session.sid} ${session.role} ${session.cal} ${frame.id} ${frame.method} ${frame.target}`);
      },
      cancel: (sid, id) => {
        told.push(`cancel ${sid} ${id}`);
      },
      closed: (sid, reason) => {
        told.push(`closed ${sid} ${reason}`);
      },
    };
    const w = relayWorld({ api });
    await w.relay.start();
    await settle();
    const one = await opened(w, 1);
    const two = await opened(w, 2, CAL2);
    one.send({ k: 'api_req', id: 't1', method: 'GET', target: '/v1/apps/counter/api/counters' });
    two.send({ k: 'api_req', id: 't1', method: 'GET', target: '/v1/channel?name=app-counter' });
    one.send({ k: 'api_cancel', id: 't1' });
    await settle();
    one.bye();
    await settle();
    expect(told).toEqual([
      `request ${sidOf(1)} owner ${CAL} t1 GET /v1/apps/counter/api/counters`,
      `request ${sidOf(2)} operator ${CAL2} t1 GET /v1/channel?name=app-counter`,
      `cancel ${sidOf(1)} t1`,
      `closed ${sidOf(1)} bye`,
    ]);
  });
});

describe("remote inference wired into the relay (CC6's R36, R38, R41; A18's host half)", () => {
  const ON: InferenceState = { on: true, models: ['qwen-chat'], max: 2 };
  const REQUEST_ID = '0123456789abcdef';

  /** The relay's inference as the daemon makes it, with the stored switch and the model call faked. */
  function inferenceWorld(): { w: World; box: { stored: InferenceState; calls: string[] } } {
    const box = { stored: ON, calls: [] as string[] };
    const w = relayWorld({
      inference: (clock, logger) => {
        const inferenceSwitch = new InferenceSwitch({ state: () => Promise.resolve(box.stored) }, logger);
        const relay = new InferenceRelay({
          clock,
          every: (ms, tick) => {
            let cancel: () => void = () => undefined;
            const arm = (): void => {
              cancel = clock.schedule(() => {
                tick();
                arm();
              }, ms);
            };
            arm();
            return () => {
              cancel();
            };
          },
          state: () => inferenceSwitch.state,
          call: (model) => {
            box.calls.push(model);
            return Promise.reject(new Error('no model in this test'));
          },
          bounds: (model) => Promise.resolve({ model, maxTokens: 512, thinking: false }),
          logger,
        });
        return {
          hook: relay,
          refresh: (hostId) => inferenceSwitch.refresh(hostId),
          on: () => inferenceSwitch.state.on,
          relayed: () => relay.relayed,
        };
      },
    });
    return { w, box };
  }

  async function inferenceTab(w: World, n: number): Promise<Tab> {
    const tab = new Tab(w, sidOf(n));
    tab.ring('owner', { spur: 'inference' });
    await settle();
    tab.open();
    await settle();
    return tab;
  }

  it('answers an inference session with the stored switch and serves its requests through the inference relay', async () => {
    const { w, box } = inferenceWorld();
    await w.relay.start();
    await settle();
    const tab = await inferenceTab(w, 1);
    expect(tab.frames()[0]).toEqual({ k: 'inf_state', on: true, models: ['qwen-chat'], max: 2 });
    tab.send({ k: 'inf_req', id: REQUEST_ID, op: 'models', parts: 1, data: Buffer.from('{}').toString('base64') });
    await w.clock.advance(250);
    const list = JSON.stringify({
      object: 'list',
      data: [{ id: 'qwen-chat', object: 'model', created: 0, owned_by: 'asha' }],
    });
    expect(tab.frames()[1]).toEqual({
      k: 'inf_out',
      items: [{ id: REQUEST_ID, n: 0, head: { status: 200, stream: false }, text: list, end: {} }],
    });
    expect(box.calls).toEqual([]);
    // The next read of the switches writes the count into the status (R41).
    await w.clock.advance(2_000);
    expect(w.statuses.at(-1)?.relayed).toBe(1);
  });

  it('closes every inference session within 5 s of the switch turning off, and leaves a console session open (R38)', async () => {
    const { w, box } = inferenceWorld();
    await w.relay.start();
    await settle();
    await inferenceTab(w, 1);
    await opened(w, 2);
    expect(w.relay.openSessions).toBe(2);
    box.stored = { on: false, models: [], max: 0 };
    await w.clock.advance(5_000);
    expect(w.relay.openSessions).toBe(1);
  });

  it('answers an inference session off when the switch was off at the start, and closes it 5 s later (R38)', async () => {
    const { w, box } = inferenceWorld();
    box.stored = { on: false, models: [], max: 0 };
    await w.relay.start();
    await settle();
    const tab = await inferenceTab(w, 1);
    expect(tab.frames()[0]).toEqual({ k: 'inf_state', on: false, models: [], max: 0 });
    await w.clock.advance(5_000);
    expect(w.relay.openSessions).toBe(0);
  });

  it('writes no relayed count into the status of a relay with no inference', async () => {
    const w = relayWorld();
    await w.relay.start();
    await settle();
    expect(w.statuses.length).toBeGreaterThan(0);
    expect(w.statuses.every((status) => !('relayed' in status))).toBe(true);
  });
});
