// The connector's session client (the web plan cloud-connect-inference.md, R35, R46–R50; A17, and A21's session
// clauses): the tab side of a Cloud Connect 2 session, held to the website's vectors (`relay-vectors.json`), then run
// whole against a fake mint, a fake AppSync socket under the real `RelayConnection`, and a fake host that signs its
// `hello` with the paired server's identity key and reads every frame the connector seals, on a fake clock.

import { createHash, createPrivateKey, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { ConnectorAnswer, ConnectorApi, ConnectorRenewal, SessionGrant } from '../../src/connector/api.js';
import type { LinkSink } from '../../src/connector/server.js';
import { ConnectorSession, HELLO_WAIT_MS, readTabClaims } from '../../src/connector/session.js';
import type { ConnectorRecord } from '../../src/connector/store.js';
import { hstOfHostId } from '../../src/daemon/cloud/relay-api.js';
import {
  acceptHello,
  directionKeys,
  newHostSessionKey,
  nonce,
  openEnvelope,
  paddedSize,
  readEnvelope,
  seal,
  signHello,
  type DirectionKeys,
  type HostSessionKey,
} from '../../src/daemon/cloud/relay-crypto.js';
import {
  KindRates,
  holdLimit,
  kindIn,
  readTabFrame,
  writeHostFrame,
  writeTabFrame,
  type HostFrame,
  type TabFrame,
} from '../../src/daemon/cloud/relay-frames.js';
import { RelayConnection, type SocketLike } from '../../src/daemon/cloud/relay-socket.js';
import { exportHostKey, newHostKey } from '../../src/daemon/cloud/signature.js';
import { RecordingLogger } from '../helpers/fakes.js';

interface Vectors {
  session: { stage: 'beta'; role: 'owner'; acct: string; hst: string; sid: string; cal: string };
  keys: Record<
    'hostIdentitySeed' | 'hostIdentityPublic' | 'tabEcdhPrivate' | 'tabEcdhPublic' | 'hostEcdhPrivate',
    string
  >;
  hello: { transcriptOk: string; ok: Record<string, unknown>; busy: Record<string, unknown> };
  derived: Record<'tabToHost' | 'hostToTab', string>;
  nonces: Record<string, string>;
  padding: Record<string, number>;
  frames: {
    channels: { in: string; out: string };
    heartbeatAt0: { plain: string; event: string };
    capsAt0: { plain: string; event: string };
    sampleAt1: { plain: string; event: string };
    sampleAt4294967296: { plain: string; event: string };
  };
}

const V = JSON.parse(
  readFileSync(join(import.meta.dirname, '..', 'fixtures', 'cloud', 'relay-vectors.json'), 'utf8'),
) as Vectors;
const b = (text: string): Buffer => Buffer.from(text, 'base64url');
const IDENTITY = createPrivateKey({
  key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), b(V.keys.hostIdentitySeed)]),
  format: 'der',
  type: 'pkcs8',
});
const HOST_ID = Buffer.from(V.session.hst, 'hex').toString('base64url');
const T0 = Date.parse('2026-11-30T12:00:00.000Z');
const SECOND = 1_000;
const DAY = 86_400_000;
const RECORD: ConnectorRecord = {
  cloud: 'https://api-beta.simplyautonomous.ai',
  connectorId: '0123456789abcdef0123456789abcdef',
  hostId: HOST_ID,
  hostName: 'studio',
  hostPublicKey: V.keys.hostIdentityPublic,
  privateKey: exportHostKey(newHostKey().privateKey),
  token: 'connector.token.value',
  expiresAt: new Date(T0 + 20 * DAY).toISOString(),
  keyHash: createHash('sha256').update('').digest('hex'),
};
const HOSTS = {
  http: 'abc.appsync-api.us-west-2.amazonaws.com',
  realtime: 'abc.appsync-realtime-api.us-west-2.amazonaws.com',
};

function tabSide(key: HostSessionKey) {
  return { ...V.session, key, identity: b(V.keys.hostIdentityPublic) };
}

describe("the tab side against the website's vectors (R35; A17)", () => {
  const tabKey = newHostSessionKey(b(V.keys.tabEcdhPrivate));

  it("makes the vectors' tab point and derives their two keys from their signed hello", () => {
    expect(tabKey.publicKey.toString('base64url')).toBe(V.keys.tabEcdhPublic);
    const outcome = acceptHello(tabSide(tabKey), V.hello.ok);
    if (outcome.kind !== 'ok') throw new Error(`the vectors' hello was ${outcome.kind}`);
    expect(outcome.keys.tabToHost.toString('base64url')).toBe(V.derived.tabToHost);
    expect(outcome.keys.hostToTab.toString('base64url')).toBe(V.derived.hostToTab);
  });

  it('reads their busy hello as busy, and drops one with one byte of its signature changed, or another role', () => {
    expect(acceptHello(tabSide(tabKey), V.hello.busy)).toEqual({ kind: 'busy' });
    const sig = b(String(V.hello.ok['sig']));
    sig[0] = (sig[0] ?? 0) ^ 1;
    expect(acceptHello(tabSide(tabKey), { ...V.hello.ok, sig: sig.toString('base64url') })).toEqual({
      kind: 'dropped',
    });
    expect(acceptHello({ ...tabSide(tabKey), role: 'operator' }, V.hello.ok)).toEqual({ kind: 'dropped' });
    expect(acceptHello(tabSide(tabKey), { ...V.hello.ok, extra: 1 })).toEqual({ kind: 'dropped' });
  });

  it("seals the vectors' heartbeat, and opens their host frames, byte for byte, at counters 0, 1 and 2^32", () => {
    const outcome = acceptHello(tabSide(tabKey), V.hello.ok);
    if (outcome.kind !== 'ok') throw new Error('no keys');
    const plain = writeTabFrame({ kind: 'heartbeat', token: 'header.payload.signature' });
    expect(plain.toString('utf8')).toBe(V.frames.heartbeatAt0.plain);
    expect(seal(outcome.keys.tabToHost, 0, V.frames.channels.in, plain)).toBe(V.frames.heartbeatAt0.event);
    for (const frame of [V.frames.capsAt0, V.frames.sampleAt1, V.frames.sampleAt4294967296]) {
      const envelope = readEnvelope(JSON.parse(frame.event));
      if (envelope === undefined) throw new Error('not an envelope');
      expect(openEnvelope(outcome.keys.hostToTab, V.frames.channels.out, envelope)?.toString('utf8')).toBe(frame.plain);
    }
  });

  it("numbers and pads the tab's frames as every one of the vectors' nonce and padding cases gives", () => {
    for (const [counter, expected] of Object.entries(V.nonces))
      expect(nonce(Number(counter)).toString('base64url')).toBe(expected);
    for (const [length, size] of Object.entries(V.padding)) expect(paddedSize(Number(length))).toBe(size);
    expect(Object.keys(V.nonces)).toHaveLength(3);
    expect(Object.keys(V.padding)).toHaveLength(8);
  });

  it("reads a tab token's claims for the paired server only", () => {
    const token = tabToken(V.session.sid);
    expect(readTabClaims(token, HOST_ID)).toEqual({
      stage: 'beta',
      acct: V.session.acct,
      hst: V.session.hst,
      sid: V.session.sid,
      cal: V.session.cal,
    });
    expect(readTabClaims(token, Buffer.alloc(16, 1).toString('base64url'))).toBeUndefined();
    expect(readTabClaims('a.b', HOST_ID)).toBeUndefined();
  });
});

function tabToken(sid: string, iat = 0): string {
  const claims = {
    aud: 'sa-relay',
    rol: 'tab',
    acct: V.session.acct,
    hst: hstOfHostId(HOST_ID),
    stg: 'beta',
    iat,
    exp: iat + 300,
    sid,
    cal: V.session.cal,
  };
  return `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig${sid.slice(0, 4)}`;
}

class FakeClock {
  at = T0;
  private timers: { at: number; run: () => void; cancelled: boolean; seq: number }[] = [];
  private seq = 0;
  readonly now = (): number => this.at;
  readonly elapsed = (): number => this.at;
  /** Timers not yet run nor cancelled. */
  get pending(): number {
    return this.timers.filter((each) => !each.cancelled).length;
  }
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
    for (;;) {
      const due = this.timers
        .filter((each) => !each.cancelled && each.at <= until)
        .sort((a, c) => a.at - c.at || a.seq - c.seq)[0];
      if (due === undefined) break;
      this.timers = this.timers.filter((each) => each !== due);
      this.at = due.at;
      due.run();
      await settle();
    }
    this.at = until;
    await settle();
  }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** One AppSync socket, as relay-socket.ts's protocol: it acknowledges everything and records the publishes. */
class FakeSocket implements SocketLike {
  readyState = 1;
  private readonly listeners = new Map<string, ((event: { data: unknown }) => void)[]>();
  readonly subscriptions = new Map<string, string>();

  constructor(private readonly world: World) {
    queueMicrotask(() => {
      this.emit('open', {});
    });
  }

  addEventListener(type: string, listener: (event: { readonly data: unknown }) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  emit(type: string, event: { data?: unknown }): void {
    for (const listener of this.listeners.get(type) ?? []) listener({ data: event.data });
  }

  private answer(message: Record<string, unknown>): void {
    queueMicrotask(() => {
      this.emit('message', { data: JSON.stringify(message) });
    });
  }

  send(data: string): void {
    const message = JSON.parse(data) as { type: string; id?: string; channel?: string; events?: string[] };
    if (message.type === 'connection_init') this.answer({ type: 'connection_ack', connectionTimeoutMs: 300_000 });
    if (message.type === 'subscribe' && message.channel !== undefined && message.id !== undefined) {
      this.subscriptions.set(message.channel, message.id);
      this.answer({ type: 'subscribe_success', id: message.id });
    }
    if (message.type === 'publish' && message.id !== undefined) {
      this.world.publish(message.channel ?? '', message.events ?? []);
      this.answer({
        type: this.world.publishRefusal === undefined ? 'publish_success' : 'publish_error',
        id: message.id,
        errors: [{ errorType: this.world.publishRefusal }],
      });
    }
  }

  deliver(channel: string, event: unknown): void {
    const id = this.subscriptions.get(channel);
    if (id !== undefined) this.answer({ type: 'data', id, event: JSON.stringify(event) });
  }

  close(): void {
    this.readyState = 3;
  }

  /** AppSync dropped the connection. */
  lose(): void {
    this.readyState = 3;
    this.emit('close', {});
  }
}

type Hello = 'ok' | 'busy' | 'tampered' | 'none';

/** The fake host's side of one session. */
interface HostSide {
  readonly sid: string;
  readonly keys: DirectionKeys;
  counter: number;
  readonly frames: { at: number; frame: TabFrame }[];
}

class World {
  readonly clock = new FakeClock();
  readonly log = new RecordingLogger();
  readonly sockets: FakeSocket[] = [];
  readonly sessions: HostSide[] = [];
  readonly calls: string[] = [];
  readonly published: { at: number; channel: string; count: number }[] = [];
  readonly saved: ConnectorRecord[] = [];
  record: ConnectorRecord = RECORD;
  hello: Hello = 'ok';
  connectHangs = false;
  publishRefusal: string | undefined;
  start: () => Promise<ConnectorAnswer<SessionGrant>> = () => {
    this.sidSeq += 1;
    return Promise.resolve({
      kind: 'ok',
      value: { token: tabToken(this.sid()), role: 'owner', hostPublicKey: V.keys.hostIdentityPublic, hosts: HOSTS },
    });
  };
  ring: () => Promise<ConnectorAnswer<null>> = () => Promise.resolve({ kind: 'ok', value: null });
  renewed = 0;
  renewConnector: () => Promise<ConnectorAnswer<ConnectorRenewal>> = () =>
    Promise.resolve({
      kind: 'ok',
      value: { kind: 'renewed', token: 'connector.token.renewed', expiresAt: new Date(T0 + 30 * DAY).toISOString() },
    });
  private sidSeq = 0;

  sid(): string {
    return this.sidSeq.toString(16).padStart(32, '0');
  }

  readonly api: Pick<ConnectorApi, 'start' | 'ring' | 'renew' | 'renewConnector'> = {
    start: () => {
      this.calls.push('start');
      return this.start();
    },
    ring: (_record, token, tpk) => {
      this.calls.push('ring');
      const answer = this.ring();
      void answer.then((rung) => {
        if (rung.kind === 'ok') this.sayHello(token, b(tpk));
      });
      return answer;
    },
    renew: (_record, token) => {
      this.calls.push('renew');
      const claims = readTabClaims(token, HOST_ID);
      this.renewed += 1;
      return Promise.resolve({ kind: 'ok', value: tabToken(claims?.sid ?? '', this.renewed) });
    },
    renewConnector: () => {
      this.calls.push('renewConnector');
      return this.renewConnector();
    },
  };

  readonly session = new ConnectorSession({
    record: () => this.record,
    saveRecord: (record) => {
      this.saved.push(record);
      this.record = record;
      return Promise.resolve();
    },
    api: this.api,
    connect: (hosts, token) =>
      this.connectHangs
        ? new Promise(() => undefined)
        : RelayConnection.connect(
            {
              open: () => {
                const socket = new FakeSocket(this);
                this.sockets.push(socket);
                return socket;
              },
              clock: this.clock,
              random: randomBytes,
            },
            hosts,
            token,
          ),
    clock: this.clock,
    random: randomBytes,
    newKey: () => newHostSessionKey(),
    log: this.log,
  });

  get socket(): FakeSocket {
    const socket = this.sockets.at(-1);
    if (socket === undefined) throw new Error('no socket');
    return socket;
  }

  get host(): HostSide {
    const host = this.sessions.at(-1);
    if (host === undefined) throw new Error('no session');
    return host;
  }

  private sayHello(token: string, tabKey: Buffer): void {
    const claims = readTabClaims(token, HOST_ID);
    if (claims === undefined || this.hello === 'none') return;
    const hostKey = newHostSessionKey();
    const status = this.hello === 'busy' ? 'busy' : 'ok';
    const signed = signHello(IDENTITY, { ...claims, status, role: 'owner', tabKey, hostKey: hostKey.publicKey });
    const event: Record<string, unknown> = { ...signed.event };
    if (this.hello === 'tampered') {
      const sig = b(String(event['sig']));
      sig[3] = (sig[3] ?? 0) ^ 1;
      event['sig'] = sig.toString('base64url');
    }
    this.sessions.push({
      sid: claims.sid,
      keys: directionKeys(hostKey.secretWith(tabKey), signed.transcript),
      counter: 0,
      frames: [],
    });
    this.socket.deliver(`/out/${claims.acct}/${claims.hst}/${claims.sid}`, event);
  }

  publish(channel: string, events: readonly string[]): void {
    this.published.push({ at: this.clock.now(), channel, count: events.length });
    const host = this.sessions.find((each) => channel.endsWith(each.sid));
    if (host === undefined) return;
    for (const event of events) {
      const envelope = readEnvelope(JSON.parse(event));
      const plain = envelope === undefined ? undefined : openEnvelope(host.keys.tabToHost, channel, envelope);
      const read = plain === undefined ? undefined : readTabFrame(plain, 'inference');
      if (read?.ok !== true) throw new Error('the connector published a frame the host cannot read');
      host.frames.push({ at: this.clock.now(), frame: read.frame });
    }
  }

  /** The host sends a frame on the session's `out`. */
  send(frame: HostFrame, host = this.host): void {
    const channel = `/out/${V.session.acct}/${V.session.hst}/${host.sid}`;
    const event = JSON.parse(seal(host.keys.hostToTab, host.counter, channel, writeHostFrame(frame))) as unknown;
    host.counter += 1;
    this.socket.deliver(channel, event);
  }

  kinds(host = this.host): string[] {
    return host.frames.map((each) => each.frame.kind);
  }
}

interface Written {
  head?: { status: number; stream: boolean; hints: unknown };
  text: string;
  ended: boolean;
  failed?: { status: number; code: string; message: string; retryAfter?: string };
}

function sink(): { sink: LinkSink; written: Written } {
  const written: Written = { text: '', ended: false };
  return {
    written,
    sink: {
      head: (status, stream, hints) => {
        written.head = { status, stream, hints };
      },
      chunk: (text) => {
        written.text += text;
      },
      end: () => {
        written.ended = true;
      },
      fail: (status, code, message, retryAfter) => {
        written.failed = { status, code, message, ...(retryAfter === undefined ? {} : { retryAfter }) };
      },
    },
  };
}

const MARKER = 'MARKER-7f3a-secret-prompt';
const BODY = Buffer.from(JSON.stringify({ model: 'gemma-4b', messages: [{ role: 'user', content: MARKER }] }));

function ask(world: World, body = BODY, op: 'chat' | 'models' = 'chat') {
  const made = sink();
  const abort = new AbortController();
  world.session.request(op, body, made.sink, abort.signal);
  return { ...made, abort };
}

function requestId(world: World): string {
  const request = world.host.frames.find((each) => each.frame.kind === 'inf_req')?.frame;
  if (request?.kind !== 'inf_req') throw new Error('no inf_req');
  return request.id;
}

describe('a session, whole (R35, R46, R49, R50; A17)', () => {
  it('opens on the first request, carries it as inf_req, and writes the items back in order', async () => {
    const world = new World();
    const asked = ask(world);
    await world.clock.advance(0);
    expect(world.calls).toEqual(['start', 'ring']);
    expect(world.kinds()).toEqual(['open', 'inf_req']);
    expect(world.host.frames[0]?.frame).toEqual({ kind: 'open', token: tabToken(world.host.sid) });
    const request = world.host.frames[1]?.frame;
    expect(request).toMatchObject({ kind: 'inf_req', op: 'chat', parts: 1, data: BODY.toString('base64') });
    const id = requestId(world);
    world.send({ kind: 'inf_state', on: true, models: ['gemma-4b'], max: 2 });
    await world.clock.advance(SECOND);
    world.send({
      kind: 'inf_out',
      items: [
        { id, n: 0 },
        { id, n: 1, head: { status: 200, stream: true } },
      ],
    });
    world.send({
      kind: 'inf_out',
      items: [
        { id, n: 2, text: `data: ${MARKER}\n\n` },
        { id, n: 3, end: {} },
      ],
    });
    await world.clock.advance(SECOND);
    expect(asked.written).toEqual({
      head: { status: 200, stream: true, hints: {} },
      text: `data: ${MARKER}\n\n`,
      ended: true,
    });
    const line = world.log.entries.find((each) => each.event === 'connector.request');
    expect(Object.keys(line?.fields ?? {})).toEqual(['id', 'model', 'status', 'durationMs', 'bytesIn', 'bytesOut']);
    expect(line?.fields).toEqual({
      id,
      model: 'gemma-4b',
      status: 200,
      durationMs: 1_000,
      bytesIn: BODY.length,
      bytesOut: Buffer.byteLength(`data: ${MARKER}\n\n`),
    });
    expect(JSON.stringify(world.log.entries)).not.toContain(MARKER);
  });

  it('drops a hello with a changed signature and waits out its 6 s; three such starts answer 503 at once', async () => {
    const world = new World();
    world.hello = 'tampered';
    const asked = ask(world);
    await world.clock.advance(HELLO_WAIT_MS - 1);
    expect(world.session.counts.badHellos).toBe(1);
    expect(world.calls).toEqual(['start', 'ring']);
    await world.clock.advance(1);
    expect(world.calls).toEqual(['start', 'ring', 'start', 'ring']);
    await world.clock.advance(2 * HELLO_WAIT_MS);
    expect(world.calls.filter((each) => each === 'ring')).toHaveLength(3);
    expect(asked.written.failed).toEqual({
      status: 503,
      code: 'server_not_responding',
      message: 'the server did not answer three session starts',
      retryAfter: '5',
    });
    // R48: no ring left this minute: the next request is answered at once, with the seconds until one is.
    const next = ask(world);
    await world.clock.advance(0);
    expect(world.calls.filter((each) => each === 'ring')).toHaveLength(3);
    expect(next.written.failed).toMatchObject({ status: 503, code: 'server_not_responding', retryAfter: '42' });
  });

  it('three starts whose mint calls never answer end within 78 s (R48)', async () => {
    // A ring that never answers: three starts of 10 s each.
    const world = new World();
    world.ring = () => new Promise(() => undefined);
    const asked = ask(world);
    await world.clock.advance(30 * SECOND - 1);
    expect(asked.written.failed).toBeUndefined();
    await world.clock.advance(1);
    expect(asked.written.failed?.code).toBe('server_not_responding');
    // A connection that never opens: each start is cut at its 26 s, so three end at 78 s.
    const hung = new World();
    hung.connectHangs = true;
    const other = ask(hung);
    await hung.clock.advance(78 * SECOND - 1);
    expect(other.written.failed).toBeUndefined();
    await hung.clock.advance(1);
    expect(other.written.failed?.code).toBe('server_not_responding');
    expect(hung.calls).toEqual(['start', 'start', 'start']);
  });

  it('answers the mint’s refusals as R48 says, without a second start', async () => {
    const cases: [ConnectorAnswer<SessionGrant>, Written['failed']][] = [
      [
        { kind: 'revoked' },
        {
          status: 401,
          code: 'connector_revoked',
          message: 'the cloud has revoked this connector: run asha --connector forget, then asha --connector pair',
        },
      ],
      [{ kind: 'relay_off' }, { status: 503, code: 'relay_off', message: "this stage's live relay is off" }],
      [
        { kind: 'capped', until: T0 + 3_600_000 },
        {
          status: 429,
          code: 'capped',
          message: 'the live budget is used up; it resumes at 2026-11-30T13:00:00.000Z',
          retryAfter: '3600',
        },
      ],
    ];
    for (const [answer, failed] of cases) {
      const world = new World();
      world.start = () => Promise.resolve(answer);
      const asked = ask(world);
      await world.clock.advance(0);
      expect(world.calls).toEqual(['start']);
      expect(asked.written.failed).toEqual(failed);
    }
  });

  it('answers 503 inference_off when inf_state says off, and says bye', async () => {
    const world = new World();
    const asked = ask(world);
    await world.clock.advance(0);
    world.send({ kind: 'inf_state', on: false, models: [], max: 2 });
    await world.clock.advance(0);
    expect(asked.written.failed?.code).toBe('inference_off');
    expect(asked.written.failed?.status).toBe(503);
    expect(world.kinds()).toEqual(['open', 'inf_req', 'bye']);
  });

  it('heartbeats every 60 s and renews at 240 s, the renewed token in the next heartbeat (R49)', async () => {
    const world = new World();
    ask(world);
    await world.clock.advance(0);
    const t0 = world.clock.now();
    await world.clock.advance(60 * SECOND);
    expect(world.host.frames.at(-1)).toEqual({
      at: t0 + 60 * SECOND,
      frame: { kind: 'heartbeat', token: tabToken(world.host.sid) },
    });
    world.send({ kind: 'heartbeat_ack' });
    await world.clock.advance(60 * SECOND);
    world.send({ kind: 'heartbeat_ack' });
    await world.clock.advance(60 * SECOND);
    world.send({ kind: 'heartbeat_ack' });
    await world.clock.advance(60 * SECOND);
    expect(world.calls).toContain('renew');
    const beats = world.host.frames.filter((each) => each.frame.kind === 'heartbeat');
    expect(beats.map((each) => each.at - t0)).toEqual([60, 120, 180, 240, 240].map((s) => s * SECOND));
    expect(beats.at(-1)?.frame).toEqual({ kind: 'heartbeat', token: tabToken(world.host.sid, 1) });
  });

  it('says bye 600 s after the last request ended, and not while one is in flight (R49)', async () => {
    const world = new World();
    const asked = ask(world);
    await world.clock.advance(0);
    const id = requestId(world);
    let n = 0;
    for (let step = 0; step < 8; step += 1) {
      world.send({ kind: 'inf_out', items: [{ id, n }] });
      world.send({ kind: 'heartbeat_ack' });
      n += 1;
      await world.clock.advance(80 * SECOND);
    }
    expect(world.kinds()).not.toContain('bye');
    world.send({
      kind: 'inf_out',
      items: [
        { id, n, head: { status: 200, stream: false } },
        { id, n: n + 1, text: '{}', end: {} },
      ],
    });
    await world.clock.advance(0);
    expect(asked.written.ended).toBe(true);
    const ended = world.clock.now();
    for (let step = 0; step < 9; step += 1) {
      world.send({ kind: 'heartbeat_ack' });
      await world.clock.advance(66 * SECOND);
    }
    expect(world.kinds()).not.toContain('bye');
    world.send({ kind: 'heartbeat_ack' });
    await world.clock.advance(ended + 600 * SECOND - world.clock.now());
    expect(world.kinds().at(-1)).toBe('bye');
    // A clean end is not a loss: the next session names nothing it replaces.
    ask(world);
    await world.clock.advance(0);
    expect(world.host.frames[0]?.frame).toEqual({ kind: 'open', token: tabToken(world.host.sid) });
  });

  it('opens a new session after a lost one naming it as replaces, and fails the request in flight (R49)', async () => {
    const world = new World();
    const first = ask(world);
    await world.clock.advance(0);
    const lost = world.host.sid;
    world.socket.lose();
    await world.clock.advance(0);
    expect(first.written.failed).toMatchObject({ status: 502, code: 'session_lost' });
    ask(world);
    await world.clock.advance(0);
    expect(world.host.sid).not.toBe(lost);
    expect(world.host.frames[0]?.frame).toEqual({ kind: 'open', token: tabToken(world.host.sid), replaces: lost });
  });

  it('ends a request with 504 after 150 s without an item and sends inf_cancel for it (R48)', async () => {
    const world = new World();
    const asked = ask(world);
    await world.clock.advance(0);
    for (let step = 0; step < 2; step += 1) {
      world.send({ kind: 'heartbeat_ack' });
      await world.clock.advance(70 * SECOND);
    }
    expect(asked.written.failed).toBeUndefined();
    await world.clock.advance(10 * SECOND);
    expect(asked.written.failed).toMatchObject({ status: 504, code: 'server_timeout' });
    expect(world.host.frames.at(-1)?.frame).toEqual({ kind: 'inf_cancel', id: requestId(world) });
  });

  it('sends inf_cancel at once when the tool hangs up (R47)', async () => {
    const world = new World();
    const asked = ask(world);
    await world.clock.advance(0);
    asked.abort.abort();
    await world.clock.advance(0);
    expect(world.host.frames.at(-1)?.frame).toEqual({ kind: 'inf_cancel', id: requestId(world) });
  });

  it('sends a 1 MiB body as inf_req and ten inf_part, two at once, never faster than their kinds allow (R37, R45)', async () => {
    const world = new World();
    const big = Buffer.alloc(1_048_576, 'a');
    ask(world, big);
    ask(world, big);
    await world.clock.advance(5 * SECOND);
    const frames = world.host.frames.filter((each) => each.frame.kind !== 'open');
    expect(frames).toHaveLength(22);
    const rates = new KindRates();
    for (const { at, frame } of world.host.frames) {
      const kind = kindIn(frame.kind, 'inference');
      if (kind === undefined) throw new Error('unknown kind');
      expect(rates.admit(kind, at)).toBe(true);
    }
    expect(Math.max(...world.published.map((each) => each.count))).toBeLessThanOrEqual(5);
    const pieces = new Map<string, Buffer[]>();
    for (const { frame } of frames) {
      if (frame.kind === 'inf_req') pieces.set(frame.id, [Buffer.from(frame.data, 'base64')]);
      if (frame.kind === 'inf_part') pieces.get(frame.id)?.push(Buffer.from(frame.data, 'base64'));
    }
    expect([...pieces.values()].map((each) => Buffer.concat(each).equals(big))).toEqual([true, true]);
  });

  it('renews the connector token with under 7 days left, and not before (R49)', async () => {
    const world = new World();
    world.record = { ...RECORD, expiresAt: new Date(T0 + 7 * DAY - SECOND).toISOString() };
    ask(world);
    await world.clock.advance(0);
    expect(world.calls[0]).toBe('renewConnector');
    expect(world.saved).toEqual([{ ...world.record }]);
    expect(world.record.token).toBe('connector.token.renewed');
    const fresh = new World();
    fresh.record = { ...RECORD, expiresAt: new Date(T0 + 7 * DAY + SECOND).toISOString() };
    ask(fresh);
    await fresh.clock.advance(0);
    expect(fresh.calls).toEqual(['start', 'ring']);
  });
});

interface Bunching {
  readonly streams: readonly {
    readonly kinds: readonly string[];
    readonly scenarios: readonly { readonly name: string; readonly arrivals: readonly number[] }[];
  }[];
}

/** The shared arrivals of tests/fixtures/cloud/receive-bunching-vectors.json, held to the host's scheduler there. */
const BUNCHING = JSON.parse(
  readFileSync(join(import.meta.dirname, '..', 'fixtures', 'cloud', 'receive-bunching-vectors.json'), 'utf8'),
) as Bunching;
/** The connector's bound on the host's silence (session.ts's HOST_SILENCE_MS). */
const HOST_SILENCE_MS = 90_000;
/** Long enough after the last arrival for every waiting frame to have had its turn. */
const DRAINED_MS = 10_000;

/** The host's `n`th `inf_out` of a request of `count`: a keep-alive, the head, text, and the end last. */
function outItem(id: string, n: number, count: number): HostFrame {
  if (n === 0) return { kind: 'inf_out', items: [{ id, n }] };
  if (n === 1) return { kind: 'inf_out', items: [{ id, n, head: { status: 200, stream: true } }] };
  if (n === count - 1) return { kind: 'inf_out', items: [{ id, n, end: {} }] };
  return { kind: 'inf_out', items: [{ id, n, text: `part ${String(n)};` }] };
}

describe("the connector holds the host's authentic frame over its kind's rate, never drops it (R20 as amended 2026-12-06; H1)", () => {
  const replays = BUNCHING.streams.flatMap((stream) =>
    stream.kinds.includes('inf_out')
      ? stream.scenarios.map((scenario) => [scenario.name, scenario.arrivals] as const)
      : [],
  );

  it.each(replays)(
    'inf_out, %s: every item reaches the tool, in order, and nothing is dropped',
    async (_, arrivals) => {
      const world = new World();
      const asked = ask(world);
      await world.clock.advance(0);
      const id = requestId(world);
      world.send({ kind: 'inf_state', on: true, models: ['gemma-4b'], max: 2 });
      await world.clock.advance(SECOND);
      const start = world.clock.at;
      await arrivals.reduce<Promise<void>>(async (previous, at, n) => {
        await previous;
        await world.clock.advance(start + at - world.clock.at);
        world.send(outItem(id, n, arrivals.length));
      }, Promise.resolve());
      await world.clock.advance(DRAINED_MS);
      const texts = arrivals.slice(2, -1).map((__, index) => `part ${String(index + 2)};`);
      expect(asked.written).toEqual({
        head: { status: 200, stream: true, hints: {} },
        text: texts.join(''),
        ended: true,
      });
      expect(world.session.counts).toEqual({ badHellos: 0, badFrames: 0, replayed: 0, authFailures: 0 });
    },
  );

  it('may have holdLimit frames of a kind waiting; the next ends the session as lost, logged, saying bye', async () => {
    const world = new World();
    const asked = ask(world);
    await world.clock.advance(0);
    const kind = kindIn('inf_out', 'inference');
    if (kind === undefined) throw new Error('the registry has no inf_out');
    // The burst and the receive side's one frame more are read at once; holdLimit more wait (90 s at 4 a second).
    const taken = kind.burst + 1;
    const limit = holdLimit(kind, HOST_SILENCE_MS);
    expect([taken, limit]).toEqual([5, 365]);
    // Items of no request of the connector's: read and set aside, so only the hold's bound ends anything.
    const stray = (): HostFrame => ({ kind: 'inf_out', items: [{ id: 'ab'.repeat(8), n: 0 }] });
    Array.from({ length: taken + limit }).forEach(() => {
      world.send(stray());
    });
    await world.clock.advance(0);
    expect(asked.written.failed).toBeUndefined();
    expect(world.kinds()).toEqual(['open', 'inf_req']);
    world.send(stray());
    await world.clock.advance(0);
    expect(asked.written.failed).toEqual({
      status: 502,
      code: 'session_lost',
      message: 'the session with the server was lost',
    });
    expect(world.kinds()).toEqual(['open', 'inf_req', 'bye']);
    expect(world.log.entries.filter((entry) => entry.event === 'connector.frames_flooded')).toEqual([
      { level: 'warn', event: 'connector.frames_flooded', fields: { kind: 'inf_out', limit } },
    ]);
    // As lost: the next session names this one as the one it replaces (review M2).
    const flooded = world.host.sid;
    ask(world);
    await world.clock.advance(0);
    expect(world.host.sid).not.toBe(flooded);
    expect(world.host.frames[0]?.frame).toEqual({ kind: 'open', token: tabToken(world.host.sid), replaces: flooded });
  });

  it('discards what it holds when the session ends: no timer of it is left, and nothing is read after (review M2)', async () => {
    const world = new World();
    const asked = ask(world);
    await world.clock.advance(0);
    const id = requestId(world);
    world.send({ kind: 'inf_state', on: true, models: ['gemma-4b'], max: 2 });
    const COUNT = 8;
    Array.from({ length: COUNT }).forEach((__, n) => {
      world.send(outItem(id, n, COUNT));
    });
    await world.clock.advance(0);
    expect(asked.written.text).toBe('part 2;part 3;part 4;');
    world.socket.lose();
    await world.clock.advance(0);
    expect(asked.written.failed).toMatchObject({ status: 502, code: 'session_lost' });
    expect(world.clock.pending).toBe(0);
    await world.clock.advance(DRAINED_MS);
    expect(asked.written.text).toBe('part 2;part 3;part 4;');
    expect(asked.written.ended).toBe(false);
  });

  it('ends the session as lost, logged connector.frame_failed with the error, when reading a held frame throws (review L5)', async () => {
    const world = new World();
    const made = sink();
    const breaking: LinkSink = {
      ...made.sink,
      chunk: (text) => {
        if (text === 'part 6;') throw new Error('the tool went away');
        made.sink.chunk(text);
      },
    };
    world.session.request('chat', BODY, breaking, new AbortController().signal);
    await world.clock.advance(0);
    const id = requestId(world);
    world.send({ kind: 'inf_state', on: true, models: ['gemma-4b'], max: 2 });
    const COUNT = 8;
    Array.from({ length: COUNT }).forEach((__, n) => {
      world.send(outItem(id, n, COUNT));
    });
    await world.clock.advance(DRAINED_MS);
    expect(made.written.text).toBe('part 2;part 3;part 4;part 5;');
    expect(made.written.failed).toMatchObject({ status: 502, code: 'session_lost' });
    expect(world.kinds()).toEqual(['open', 'inf_req', 'bye']);
    const failed = world.log.entries.filter((entry) => entry.event === 'connector.frame_failed');
    expect(failed.map((entry) => [entry.level, entry.fields['kind']])).toEqual([['error', 'inf_out']]);
    expect((failed[0]?.fields['error'] as Error).message).toBe('the tool went away');
  });

  it('reads an inf_state off only after the inf_out held before it, so a held answer is never cut short (review L6)', async () => {
    const world = new World();
    const asked = ask(world);
    await world.clock.advance(0);
    const id = requestId(world);
    world.send({ kind: 'inf_state', on: true, models: ['gemma-4b'], max: 2 });
    const COUNT = 8;
    Array.from({ length: COUNT }).forEach((__, n) => {
      world.send(outItem(id, n, COUNT));
    });
    world.send({ kind: 'inf_state', on: false, models: [], max: 2 });
    await world.clock.advance(0);
    // inf_out and inf_state wait as one line: the off waits behind the three inf_out still held.
    expect(asked.written.failed).toBeUndefined();
    expect(asked.written.text).toBe('part 2;part 3;part 4;');
    expect(world.kinds()).toEqual(['open', 'inf_req']);
    await world.clock.advance(750);
    expect(asked.written).toEqual({
      head: { status: 200, stream: true, hints: {} },
      text: 'part 2;part 3;part 4;part 5;part 6;',
      ended: true,
    });
    expect(world.kinds()).toEqual(['open', 'inf_req', 'bye']);
  });
});
