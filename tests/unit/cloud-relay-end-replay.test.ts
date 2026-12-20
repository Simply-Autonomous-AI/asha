// A repeated `end` (Cloud Connect 2, the web plan's R38; A8's "with a repeated `jti` ... is dropped"). R38 says a host
// MUST drop and count a notice that repeats a `jti`, for every notice, and a `sid` only for a `ring`. Until 2026-11-29 the
// host kept the `jti` of a `ring` and not of an `end`, so a captured `end` replayed inside its 30 seconds closed the
// sessions begun after it was first acted on; `HostSessions.end` now keeps them and drops the second, counted as
// `repeated-jti`. This file holds the plan's sentence.

import { createSign, generateKeyPairSync } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import type { BoundHost } from '../../src/daemon/cloud/binding.js';
import { parseGrant, type RelayTokenAnswer } from '../../src/daemon/cloud/relay-api.js';
import { newHostSessionKey } from '../../src/daemon/cloud/relay-crypto.js';
import type { RelayStatus } from '../../src/daemon/cloud/relay-settings.js';
import type { SocketLike } from '../../src/daemon/cloud/relay-socket.js';
import { Relay } from '../../src/daemon/cloud/relay.js';
import { newHostKey } from '../../src/daemon/cloud/signature.js';
import { RecordingLogger } from '../helpers/fakes.js';
import { taken } from '../helpers/publish-taken.js';

const START = Date.parse('2026-11-28T12:00:00.000Z');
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
const sidOf = (n: number): string => n.toString(16).padStart(32, '0');
const jtiOf = (n: number): string => (n + 0x1000).toString(16).padStart(32, '0');
const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 3; turn += 1) await new Promise((resolve) => setImmediate(resolve));
};

function signed(typ: string, claims: Record<string, unknown>): string {
  const input = `${b64({ alg: 'RS256', kid: 'k1', typ })}.${b64(claims)}`;
  return `${input}.${createSign('RSA-SHA256').update(input).sign(RSA.privateKey).toString('base64url')}`;
}

/** AppSync's half of the protocol, enough for a doorbell and sessions: it acknowledges what the host sends. */
class FakeAppSync implements SocketLike {
  readyState = 0;
  readonly sent: Record<string, unknown>[] = [];
  private readonly listeners = new Map<string, ((event: { readonly data: unknown }) => void)[]>();

  constructor() {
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
  deliver(channel: string, event: unknown): void {
    const id = this.sent.find((each) => each['type'] === 'subscribe' && each['channel'] === channel)?.['id'];
    this.emit('message', JSON.stringify({ type: 'data', id, event: JSON.stringify(event) }));
  }
  subscriptions(): unknown[] {
    const left = new Set(this.sent.filter((each) => each['type'] === 'unsubscribe').map((each) => each['id']));
    return this.sent
      .filter((each) => each['type'] === 'subscribe' && !left.has(each['id']))
      .map((each) => each['channel']);
  }
}

function notice(kind: 'ring' | 'end', fields: Record<string, unknown>, at = START): string {
  const iat = Math.floor(at / 1000);
  return signed('sa-relay-notice+jwt', {
    aud: 'sa-relay-notice',
    knd: kind,
    stg: 'beta',
    acct: ACCT,
    hst: HST,
    iat,
    exp: iat + 30,
    ...fields,
  });
}

const ring = (n: number, at = START): string =>
  notice(
    'ring',
    {
      jti: jtiOf(n),
      sid: sidOf(n),
      cal: CAL,
      srol: 'owner',
      tpk: newHostSessionKey().publicKey.toString('base64url'),
    },
    at,
  );

const HOST: BoundHost = {
  binding: {
    cloud: 'https://api.example',
    hostId: HOST_ID,
    name: 'studio-host.local',
    userName: 'owner',
    tokenExpiresAt: '2027-01-01T00:00:00.000Z',
    boundAt: '2026-11-28T00:00:00.000Z',
  },
  key: newHostKey(),
  token: 'host-token',
};

function grant(): RelayTokenAnswer {
  const iat = Math.floor(START / 1000);
  const parsed = parseGrant(
    {
      token: signed('sa-relay+jwt', {
        aud: 'sa-relay',
        rol: 'host',
        acct: ACCT,
        hst: HST,
        stg: 'beta',
        iat,
        exp: iat + 300,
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

async function started(): Promise<{
  relay: Relay;
  socket: FakeAppSync;
  advance: (ms: number) => void;
  events: string[];
  statuses: RelayStatus[];
}> {
  const sockets: FakeAppSync[] = [];
  const events: string[] = [];
  const statuses: RelayStatus[] = [];
  let now = START;
  const relay = new Relay({
    // The clock moves only when the test says so, and no timer runs: a notice is as fresh as when it was first delivered.
    clock: { now: () => now, elapsed: () => now, schedule: () => () => undefined },
    logger: new RecordingLogger(),
    readHost: () => Promise.resolve(HOST),
    files: {
      settings: () => Promise.resolve({ hostId: HOST_ID, live: true, telemetry: false, sharing: false }),
      writeStatus: (status) => {
        statuses.push(status);
        return Promise.resolve();
      },
    },
    requestToken: () => Promise.resolve(grant()),
    open: () => {
      const socket = new FakeAppSync();
      sockets.push(socket);
      return socket;
    },
    random: () => 0,
    checkinNow: () => {
      events.push('checkin');
    },
    begin: () => {
      events.push('begin');
      return () => {
        events.push('release');
      };
    },
    caps: () => ({ memory: 'os', unified: false }),
    sample: () => Promise.resolve(undefined),
  });
  await relay.start();
  await settle();
  return {
    relay,
    socket: sockets[0] as FakeAppSync,
    advance: (ms) => {
      now += ms;
    },
    events,
    statuses,
  };
}

describe('an `end` that is delivered twice (R38; A8)', () => {
  it.each([
    ['all', { scp: 'all' }],
    ['one caller', { scp: 'cal', cal: CAL }],
  ])(
    'is acted on once: the second of an end of %s leaves the session begun after the first open',
    async (_name, scope) => {
      const { relay, socket, advance, events, statuses } = await started();
      const bell = async (value: unknown): Promise<void> => {
        socket.deliver(BELL, value);
        await settle();
      };
      await bell(ring(1));
      expect(relay.openSessions).toBe(1);
      const end = notice('end', { jti: jtiOf(900), ...scope });
      await bell(end);
      expect(relay.openSessions).toBe(0);

      // An `end` of one caller marks it, until a token answer asked for after the mark names it again (CC5's R44): the
      // ring after it, issued a second later, earns that renewal, and the mint's answer names the owner's caller.
      advance(1_000);
      await bell(ring(2, START + 1_000));
      expect(relay.openSessions).toBe(1);
      // The same signed notice, inside its 30 seconds: R38 says it repeats a `jti` and is dropped. The sessions count
      // it as `repeated-jti` (cloud-relay-session-edges.test.ts); it is not one of the relay's own bad notices.
      await bell(end);
      expect(relay.openSessions).toBe(1);
      expect(socket.subscriptions()).toEqual([BELL, `/in/${ACCT}/${HST}/${sidOf(2)}`]);
      expect(relay.drops.get('notice')).toBeUndefined();
      // The work held while a session is open: taken, released at the end, taken again; no check-in asked for.
      expect(events).toEqual(['begin', 'release', 'begin']);
      // The status written: each change of state and count in order (a renewal may write the same picture again).
      const pictures = statuses.map((status) => `${status.state} ${String(status.sessions)}`);
      expect(pictures.filter((each, index) => each !== pictures[index - 1])).toEqual([
        'standing_by 0',
        'in_session 1',
        'standing_by 0',
        'in_session 1',
      ]);
    },
  );
});
