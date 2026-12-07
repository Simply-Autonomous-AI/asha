// The edges of the host's sessions that `cloud-relay-sessions.test.ts` leaves open (Cloud Connect 2, the web plan's R12,
// R13, R14, R16, R19, R20, R38; A7's frame clauses, A8's ring clauses, A9's token and size clauses): an `open` whose token
// fails R19's checks, the expiry of the last token accepted and not the first, frames in and out of order, replayed and
// too old, a tampered and a cross-channel frame, a ring that is dropped deriving no key, a fresh key for each session,
// the counters and the cleartext on `out`, an oversize frame, and the eighth slot. The test plays the tab as that file
// does: it reads the host's `hello`, derives the same two keys and seals its frames on the session's `in`.

import { createSign, generateKeyPairSync } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  directionKeys,
  newHostSessionKey,
  openEnvelope,
  readEnvelope,
  seal,
  transcript,
  type HostSessionKey,
} from '../../src/daemon/cloud/relay-crypto.js';
import type { FrameKind } from '../../src/daemon/cloud/relay-frames.js';
import { relayKeys, type Ring } from '../../src/daemon/cloud/relay-notice.js';
import {
  HostSessions,
  MAX_PER_CALLER,
  MAX_SESSIONS,
  type SessionsDeps,
} from '../../src/daemon/cloud/relay-sessions.js';
import type { Lane } from '../../src/daemon/cloud/relay-socket.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { RecordingLogger } from '../helpers/fakes.js';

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

const IDENTITY = generateKeyPairSync('ed25519');
const RSA = generateKeyPairSync('rsa', { modulusLength: 2048 });
const OTHER_RSA = generateKeyPairSync('rsa', { modulusLength: 2048 });
const KEYS = relayKeys([{ kid: 'k1', publicKey: RSA.publicKey.export({ type: 'spki', format: 'pem' }).toString() }]);
const ACCT = 'a1'.repeat(20);
const HST = '0f'.repeat(16);
const CAL = 'ca'.repeat(20);
const CAL2 = 'cb'.repeat(20);
const CAL3 = 'cc'.repeat(20);
const CAL4 = 'cd'.repeat(20);
/** R12: a session that has not opened in 15 seconds is dropped. Written out, so a change to the constant fails here. */
const OPEN_WAIT = 15_000;
const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
const sidOf = (n: number): string => n.toString(16).padStart(32, '0');

interface TokenOptions {
  readonly life?: number;
  readonly age?: number;
  readonly claims?: Record<string, unknown>;
  readonly key?: typeof RSA.privateKey;
}

function tabToken(clock: FakeClock, sid: string, cal: string, options: TokenOptions = {}): string {
  const iat = Math.floor(clock.now() / 1000) - (options.age ?? 0);
  const input = `${b64({ alg: 'RS256', kid: 'k1', typ: 'sa-relay+jwt' })}.${b64({
    aud: 'sa-relay',
    rol: 'tab',
    acct: ACCT,
    hst: HST,
    stg: 'beta',
    iat,
    exp: iat + (options.life ?? 300),
    sid,
    cal,
    ...options.claims,
  })}`;
  return `${input}.${createSign('RSA-SHA256')
    .update(input)
    .sign(options.key ?? RSA.privateKey)
    .toString('base64url')}`;
}

interface Published {
  readonly channel: string;
  readonly kind: string;
  readonly event: string;
}

interface Grant {
  cal: string;
  role: string;
  userName: string;
}

interface World {
  readonly clock: FakeClock;
  readonly logger: RecordingLogger;
  readonly sessions: HostSessions;
  readonly published: Published[];
  readonly subscribed: string[];
  readonly unsubscribed: string[];
  /** Each session count the sessions reported, in order. */
  readonly changes: number[];
  readonly handlers: Map<string, (event: unknown) => void>;
  readonly calls: string[];
  keysMade: number;
  grants: Grant[];
}

function world(): World {
  const clock = new FakeClock();
  const logger = new RecordingLogger();
  const w = {
    clock,
    logger,
    published: [] as Published[],
    subscribed: [] as string[],
    unsubscribed: [] as string[],
    changes: [] as number[],
    handlers: new Map<string, (event: unknown) => void>(),
    calls: [] as string[],
    keysMade: 0,
    grants: [
      { cal: CAL2, role: 'operator', userName: 'two' },
      { cal: CAL3, role: 'operator', userName: 'three' },
    ] as Grant[],
  };
  const deps: SessionsDeps = {
    clock,
    logger,
    identity: IDENTITY.privateKey,
    newKey: () => {
      w.keysMade += 1;
      return newHostSessionKey();
    },
    own: () => ({
      stage: 'beta',
      acct: ACCT,
      hst: HST,
      keys: KEYS,
      grants: w.grants,
      ocal: CAL,
      grantsAt: clock.now(),
    }),
    sharing: () => true,
    hostToken: () => 'host-token',
    subscribe: (channel, onEvent) => {
      w.subscribed.push(channel);
      w.handlers.set(channel, onEvent);
      return Promise.resolve({ ok: true });
    },
    unsubscribe: (channel) => {
      w.unsubscribed.push(channel);
    },
    lane: (lane: Lane) => ({
      enqueue: (kind: FrameKind, event: string) => {
        w.published.push({ channel: lane.channel, kind: kind.kind, event });
        return true;
      },
      remove: () => {
        w.calls.push(`remove ${lane.channel}`);
      },
    }),
    renewForGrants: () => {
      w.calls.push('renew');
      return Promise.resolve(true);
    },
    publishCapped: () => {
      w.calls.push('publishCapped');
    },
    telemetry: () => false,
    caps: () => ({ memory: 'vm_stat', unified: true }),
    sample: () => Promise.resolve(undefined),
    changed: (count) => {
      w.changes.push(count);
    },
  };
  return Object.assign(w, { sessions: new HostSessions(deps) });
}

let seq = 100;
function nextSid(): string {
  seq += 1;
  return sidOf(seq);
}

/** The owner's ring for CAL (the world's `ocal`), an operator's for any other `cal`, unless `srol` says (CC5's R11, R43). */
function ring(
  cal = CAL,
  sid = nextSid(),
  srol = cal === CAL ? 'owner' : 'operator',
  exp = 0,
): { ring: Ring; tab: HostSessionKey } {
  const tab = newHostSessionKey();
  return { ring: { knd: 'ring', jti: `j${sid}`, sid, cal, srol, tpk: tab.publicKey, exp }, tab };
}

/** The tab's end of a session: its keys, read from the host's `hello`, and its sealed frames. */
class Tab {
  readonly inChannel: string;
  readonly outChannel: string;
  private counter = 0;
  private keys: { tabToHost: Buffer; hostToTab: Buffer } | undefined;

  constructor(
    private readonly w: World,
    readonly notice: Ring,
    private readonly key: HostSessionKey,
  ) {
    this.inChannel = `/in/${ACCT}/${HST}/${notice.sid}`;
    this.outChannel = `/out/${ACCT}/${HST}/${notice.sid}`;
  }

  private derive(): { tabToHost: Buffer; hostToTab: Buffer } {
    if (this.keys !== undefined) return this.keys;
    const found = this.w.published.find((each) => each.channel === this.outChannel && each.kind === 'hello');
    if (found === undefined) throw new Error('no hello');
    const hello = JSON.parse(found.event) as { pk: string };
    const hostKey = Buffer.from(hello.pk, 'base64url');
    const signed = transcript({
      stage: 'beta',
      status: 'ok',
      role: 'owner',
      acct: ACCT,
      hst: HST,
      sid: this.notice.sid,
      cal: this.notice.cal,
      tabKey: this.key.publicKey,
      hostKey,
    });
    this.keys = directionKeys(this.key.secretWith(hostKey), signed);
    return this.keys;
  }

  /** One sealed frame as an event, at `counter`, under the session's key and `in` channel unless told otherwise. */
  event(frame: Record<string, unknown>, counter: number, under: { key?: Buffer; channel?: string } = {}): unknown {
    const key = under.key ?? this.derive().tabToHost;
    return JSON.parse(
      seal(key, counter, under.channel ?? this.inChannel, Buffer.from(JSON.stringify(frame), 'utf8')),
    ) as unknown;
  }

  deliver(event: unknown): void {
    this.w.handlers.get(this.inChannel)?.(event);
  }

  send(frame: Record<string, unknown>, counter = this.counter): void {
    this.counter = Math.max(this.counter, counter + 1);
    this.deliver(this.event(frame, counter));
  }

  heartbeat(counter?: number): void {
    this.send({ k: 'heartbeat', token: tabToken(this.w.clock, this.notice.sid, this.notice.cal) }, counter);
  }

  open(extra: Record<string, unknown> = {}, token = tabToken(this.w.clock, this.notice.sid, this.notice.cal)): void {
    this.send({ k: 'open', token, ...extra });
  }

  /** The host's frames after its `hello`, decrypted, with the counters they travelled under. */
  frames(): { counter: number; frame: Record<string, unknown> }[] {
    const { hostToTab } = this.derive();
    return this.w.published
      .filter((each) => each.channel === this.outChannel && each.kind !== 'hello')
      .map((each) => {
        const envelope = readEnvelope(JSON.parse(each.event));
        if (envelope === undefined) throw new Error('a frame that is not an envelope');
        const plain = openEnvelope(hostToTab, this.outChannel, envelope);
        return {
          counter: envelope.counter,
          frame: JSON.parse(plain?.toString('utf8') ?? 'null') as Record<string, unknown>,
        };
      });
  }

  kinds(): unknown[] {
    return this.frames().map((each) => each.frame['k']);
  }
}

async function started(w: World, cal = CAL): Promise<Tab> {
  const { ring: notice, tab } = ring(cal);
  await w.sessions.ring(notice);
  return new Tab(w, notice, tab);
}

const reasons = (w: World): unknown[] =>
  w.logger.entries.filter((entry) => entry.event === 'cloud.session_closed').map((entry) => entry.fields['reason']);

describe("an open whose token fails R19's checks (R12, R19; A9)", () => {
  const sid = sidOf(1);
  it.each([
    ['for another session', (clock: FakeClock) => tabToken(clock, sidOf(77), CAL)],
    ['for another caller', (clock: FakeClock) => tabToken(clock, sid, CAL2)],
    ['expired', (clock: FakeClock) => tabToken(clock, sid, CAL, { age: 400 })],
    ['for another host', (clock: FakeClock) => tabToken(clock, sid, CAL, { claims: { hst: '1f'.repeat(16) } })],
    ['for another account', (clock: FakeClock) => tabToken(clock, sid, CAL, { claims: { acct: 'b2'.repeat(20) } })],
    ['of a host', (clock: FakeClock) => tabToken(clock, sid, CAL, { claims: { rol: 'host' } })],
    ['signed by another key', (clock: FakeClock) => tabToken(clock, sid, CAL, { key: OTHER_RSA.privateKey })],
  ])(
    'is not accepted when its token is %s: nothing is published, and the session is dropped at 15 s',
    async (_name, mint) => {
      const w = world();
      const notice = ring(CAL, sid);
      await w.sessions.ring(notice.ring);
      const tab = new Tab(w, notice.ring, notice.tab);
      tab.open({}, mint(w.clock));
      expect(w.sessions.counts.get('bad-token')).toBe(1);
      expect(w.published.map((each) => each.kind)).toEqual(['hello']);
      await w.clock.advance(OPEN_WAIT - 1);
      expect(w.sessions.size).toBe(1);
      await w.clock.advance(1);
      expect(w.sessions.size).toBe(0);
      expect(reasons(w)).toEqual(['no-open']);
      expect(w.published.map((each) => each.kind)).toEqual(['hello']);
      expect(w.unsubscribed).toEqual([tab.inChannel]);
      expect(w.changes).toEqual([1, 0]);
      expect(w.calls).toEqual([`remove ${tab.outChannel}`]);
    },
  );
});

describe('the last token accepted sets the session’s end (R19; A9)', () => {
  it('closes at the expiry of a later heartbeat’s token, not of the one in open', async () => {
    const w = world();
    const tab = await started(w);
    // `open` carries a token of 20 s, which expires at 20 s; a heartbeat at 15 s carries one that expires at 35 s.
    tab.open({}, tabToken(w.clock, tab.notice.sid, CAL, { life: 20 }));
    await w.clock.advance(15_000);
    tab.send({ k: 'heartbeat', token: tabToken(w.clock, tab.notice.sid, CAL, { life: 20 }) });
    await w.clock.advance(4_999);
    expect(w.clock.at - Date.parse('2026-11-28T12:00:00.000Z')).toBe(19_999);
    await w.clock.advance(1);
    // The first token has expired and the session is held.
    expect(w.sessions.size).toBe(1);
    await w.clock.advance(14_999);
    expect(w.sessions.size).toBe(1);
    await w.clock.advance(1);
    expect(w.sessions.size).toBe(0);
    expect(reasons(w)).toEqual(['token-expired']);
    expect(w.unsubscribed).toEqual([tab.inChannel]);
    expect(w.changes).toEqual([1, 0]);
    expect(w.calls).toEqual([`remove ${tab.outChannel}`]);
    expect(w.clock.at - Date.parse('2026-11-28T12:00:00.000Z')).toBe(35_000);
  });
});

describe('the frames of a session (R12, R14; A7)', () => {
  it('takes frames in and out of order inside the window, and drops a replayed and a too-old one however many come', async () => {
    const w = world();
    const tab = await started(w);
    tab.open();
    // Out of order: 5, then 3, then 4, all inside the window of the highest.
    [5, 3, 4].forEach((counter) => {
      tab.heartbeat(counter);
    });
    expect(tab.kinds()).toEqual(['caps', 'heartbeat_ack', 'heartbeat_ack', 'heartbeat_ack']);
    // Replayed: each counter once accepted, and counter 0 which `open` used, five times in all.
    [5, 3, 4, 5, 0].forEach((counter) => {
      tab.heartbeat(counter);
    });
    expect(w.sessions.counts.get('replayed')).toBe(5);
    expect(w.sessions.size).toBe(1);
    // The highest moves to 100: 36 is 64 behind and 37 is 63 behind.
    await w.clock.advance(20_000);
    tab.heartbeat(100);
    expect(tab.kinds()).toHaveLength(5);
    [36, 10, 1].forEach((counter) => {
      tab.heartbeat(counter);
    });
    expect(w.sessions.counts.get('replayed')).toBe(8);
    expect(w.sessions.counts.get('auth-failed')).toBeUndefined();
    expect(w.sessions.size).toBe(1);
    expect(tab.kinds()).toHaveLength(5);
    await w.clock.advance(20_000);
    tab.heartbeat(37);
    expect(tab.kinds()).toHaveLength(6);
    expect(w.sessions.counts.get('replayed')).toBe(8);
    expect(w.sessions.size).toBe(1);
  });

  it('drops a tampered and a cross-channel frame, loses no counter to them, and ends the session at the third failure', async () => {
    const w = world();
    const tab = await started(w);
    tab.open();
    const token = tabToken(w.clock, tab.notice.sid, CAL);
    const good = tab.event({ k: 'heartbeat', token }, 1);
    const tampered = { ...(good as { v: number; n: number; c: string }) };
    const body = Buffer.from(tampered.c, 'base64url');
    body[0] = (body[0] ?? 0) ^ 1;
    tampered.c = body.toString('base64url');
    tab.deliver(tampered);
    expect(w.sessions.counts.get('auth-failed')).toBe(1);
    // Sealed under the session's key, but for the `in` of another session.
    tab.deliver(tab.event({ k: 'heartbeat', token }, 1, { channel: `/in/${ACCT}/${HST}/${sidOf(999)}` }));
    expect(w.sessions.counts.get('auth-failed')).toBe(2);
    expect(w.sessions.size).toBe(1);
    expect(tab.kinds()).toEqual(['caps']);
    // The genuine frame under the counter the failures named is taken: a failed frame uses no counter up.
    tab.deliver(good);
    expect(tab.kinds()).toEqual(['caps', 'heartbeat_ack']);
    expect(w.sessions.size).toBe(1);
    tab.deliver(tab.event({ k: 'heartbeat', token }, 2, { key: Buffer.alloc(32, 9) }));
    expect(w.sessions.counts.get('auth-failed')).toBe(3);
    expect(w.sessions.size).toBe(0);
    expect(reasons(w)).toEqual(['auth-failures']);
    expect(w.unsubscribed).toEqual([tab.inChannel]);
    expect(w.changes).toEqual([1, 0]);
    expect(w.calls).toEqual([`remove ${tab.outChannel}`]);
  });

  it('counts a frame over its kind’s size with the others it drops, and acts on none of them', async () => {
    const w = world();
    const tab = await started(w);
    tab.open();
    tab.send({ k: 'heartbeat', token: `${tabToken(w.clock, tab.notice.sid, CAL)}${'x'.repeat(2_000)}` });
    tab.send({ k: 'heartbeat', token: 'x', extra: 1 });
    expect(w.sessions.counts.get('bad-frame')).toBe(2);
    expect(w.sessions.counts.get('bad-token')).toBeUndefined();
    expect(tab.kinds()).toEqual(['caps']);
    expect(w.sessions.size).toBe(1);
  });

  it('numbers the host’s frames 0, 1, 2 under its own key, and publishes in the clear only the hello and the envelope (R14)', async () => {
    const w = world();
    const tab = await started(w);
    tab.open();
    tab.heartbeat();
    tab.heartbeat();
    expect(tab.frames().map((each) => each.counter)).toEqual([0, 1, 2]);
    const events = w.published.filter((each) => each.channel === tab.outChannel);
    expect(events.map((each) => each.kind)).toEqual(['hello', 'caps', 'heartbeat_ack', 'heartbeat_ack']);
    const shapes = events.map((each) => Object.keys(JSON.parse(each.event) as object).sort(byCodeUnit));
    expect(shapes).toEqual([
      ['pk', 'sig', 'st', 'v'],
      ['c', 'n', 'v'],
      ['c', 'n', 'v'],
      ['c', 'n', 'v'],
    ]);
    // Nothing a frame says is readable from its event.
    events.slice(1).forEach((each) => {
      ['caps', 'heartbeat', 'telemetry', 'unified', 'vm_stat'].forEach((word) => {
        expect(each.event).not.toContain(word);
      });
    });
  });
});

/** A notice's `exp` 100 s after the end's (whose `exp` is 0): issued 70 s after that end was. */
const ISSUED_AFTER_END_EXP = 100;

describe('an end that is delivered twice (R38; A8)', () => {
  it.each([
    ['all', { scp: 'all' }],
    ['one caller', { scp: 'cal', cal: CAL }],
  ] as const)('is acted on once, and its repeated jti is counted, for an end of %s', async (_name, scope) => {
    const w = world();
    await w.sessions.ring(ring(CAL, sidOf(1)).ring);
    expect(w.sessions.size).toBe(1);
    const end = { knd: 'end', jti: 'e-once', exp: 0, ...scope } as const;
    w.sessions.end(end);
    expect(w.sessions.size).toBe(0);
    expect(w.sessions.counts.get('repeated-jti')).toBeUndefined();

    // An end for a `cal` marks it until a token answer asked for after the mark names it again (CC5's R44): the renewal
    // the host would ask for comes here, and the ring after it is issued after the end.
    w.sessions.renewed(w.clock.now());
    // A session begun after the first end: the same signed notice delivered again must not close it.
    await w.sessions.ring(ring(CAL, sidOf(2), 'owner', ISSUED_AFTER_END_EXP).ring);
    expect(w.sessions.size).toBe(1);
    w.sessions.end(end);
    expect(w.sessions.size).toBe(1);
    expect(w.sessions.counts.get('repeated-jti')).toBe(1);
    expect(w.unsubscribed).toEqual([`/in/${ACCT}/${HST}/${sidOf(1)}`]);
    expect(w.changes).toEqual([1, 0, 1]);
  });
});

describe('a ring that is dropped, and the keys of a session (R13, R16, R38; A8)', () => {
  it('derives no key, subscribes to nothing and publishes nothing for a repeated jti or sid, a seventh ring a minute and a role not granted', async () => {
    const w = world();
    const first = ring(CAL, sidOf(1));
    await w.sessions.ring(first.ring);
    const state = (): [number, number, number] => [w.keysMade, w.subscribed.length, w.published.length];
    expect(state()).toEqual([1, 1, 1]);
    await w.sessions.ring({ ...first.ring, sid: sidOf(2) });
    await w.sessions.ring({ ...first.ring, jti: 'another' });
    expect(state()).toEqual([1, 1, 1]);
    expect([w.sessions.counts.get('repeated-jti'), w.sessions.counts.get('repeated-sid')]).toEqual([1, 1]);
    // An operator's ring for a `cal` the last grants do not list, after the one renewal it earns.
    await w.sessions.ring(ring(CAL4, sidOf(3), 'operator').ring);
    expect(state()).toEqual([1, 1, 1]);
    expect(w.sessions.counts.get('role-not-granted')).toBe(1);
    expect(w.calls).toEqual(['renew']);

    // Six rings of another caller in a minute: four sessions and two answered busy, each with a key of its own.
    await Promise.all([1, 2, 3, 4, 5, 6].map(() => w.sessions.ring(ring(CAL2).ring)));
    expect(state()).toEqual([7, 5, 7]);
    await w.sessions.ring(ring(CAL2).ring);
    expect(state()).toEqual([7, 5, 7]);
    expect(w.sessions.counts.get('ring-rate')).toBe(1);
    // The minute is 60,000 ms from the first of the six.
    await w.clock.advance(59_999);
    await w.sessions.ring(ring(CAL2).ring);
    expect(w.sessions.counts.get('ring-rate')).toBe(2);
    expect(state()).toEqual([7, 5, 7]);
    await w.clock.advance(1);
    await w.sessions.ring(ring(CAL2).ring);
    expect(w.sessions.counts.get('ring-rate')).toBe(2);
    expect(state()[0]).toBe(8);
  });

  it('makes a fresh key pair for each session and for each busy answer', async () => {
    const w = world();
    await Promise.all([0, 1, 2, 3].map(() => started(w, CAL)));
    await started(w, CAL);
    expect(w.sessions.size).toBe(4);
    expect(w.keysMade).toBe(5);
    const publics = w.published.map((each) => (JSON.parse(each.event) as { pk: string }).pk);
    expect(publics).toHaveLength(5);
    expect(new Set(publics).size).toBe(5);
  });

  it("gives the eighth slot to the owner's ring and to no other role, even an operator the last grants list", async () => {
    expect([MAX_SESSIONS, MAX_PER_CALLER]).toEqual([8, 4]);
    const w = world();
    w.grants = [CAL2, CAL3, CAL4].map((cal) => ({ cal, role: 'operator', userName: 'operator' }));
    await Promise.all([0, 1, 2, 3].map(() => started(w, CAL2)));
    await Promise.all([0, 1, 2].map(() => started(w, CAL3)));
    expect(w.sessions.size).toBe(7);
    const published = w.published.length;
    // A role that is neither the owner's nor an operator's is dropped and counted, with nothing published.
    await w.sessions.ring(ring(CAL4, nextSid(), 'viewer').ring);
    expect(w.sessions.size).toBe(7);
    expect(w.sessions.counts.get('role-unsupported')).toBe(1);
    expect(w.published).toHaveLength(published);
    // An operator listed by the grants gets no eighth slot: it is answered `busy`, and no session is made.
    await w.sessions.ring(ring(CAL4).ring);
    expect(w.sessions.size).toBe(7);
    expect(w.published).toHaveLength(published + 1);
    expect(JSON.parse(w.published[published]?.event ?? '{}')).toMatchObject({ st: 'busy' });
    // The owner's ring takes the eighth.
    const eighth = await started(w, CAL);
    expect(w.sessions.size).toBe(8);
    expect(eighth.notice.srol).toBe('owner');
    // The ninth session, an owner's with one session of its own so far, is over the total of 8 and over nothing else:
    // it is answered with a signed `busy` and no session is made.
    const beforeNinth = w.published.length;
    await started(w, CAL);
    expect(w.sessions.size).toBe(8);
    expect(w.published).toHaveLength(beforeNinth + 1);
    expect(JSON.parse(w.published[beforeNinth]?.event ?? '{}')).toMatchObject({ st: 'busy' });
  });
});
