// The host's sessions (Cloud Connect 2, the web plan's R12, R16, R19, R20, R25, R28, R49, R52; A7's session clauses,
// A8's ring clauses, A9's host half, A10's `end` clause, A11's "no sample with no session", A23's publish clause). The
// test plays the tab: it reads the host's `hello`, checks its signature against the host's identity key, derives the
// same two keys from its own ECDH key and seals its frames on the session's `in`, as the website does.

import { createSign, generateKeyPairSync, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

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
import type { ChatCall } from '../../src/daemon/agents/index.js';
import { InferenceRelay } from '../../src/daemon/cloud/inference.js';
import { holdLimit, kindOf, type FrameKind, type Sample } from '../../src/daemon/cloud/relay-frames.js';
import { relayKeys, type Ring } from '../../src/daemon/cloud/relay-notice.js';
import {
  HEARTBEAT_SILENCE_MS,
  HostSessions,
  MAX_PER_CALLER,
  sessionTag,
  MAX_SESSIONS,
  OPEN_WAIT_MS,
  RINGS_PER_MINUTE,
  FIRST_SAMPLE_AFTER_HELLO_MS,
  SAMPLE_EVERY_MS,
  type ChannelHook,
  type ChannelSession,
  INFERENCE_OFF_CLOSE_MS,
  type InferenceHook,
  type InferenceSession,
  type SessionsDeps,
  type UsageHook,
} from '../../src/daemon/cloud/relay-sessions.js';
import type { Lane, Outcome } from '../../src/daemon/cloud/relay-socket.js';
import { present } from '../../src/shared/assert-present.js';
import { RecordingLogger } from '../helpers/fakes.js';

class FakeClock {
  at = Date.parse('2026-11-28T12:00:00.000Z');
  private timers: { at: number; run: () => void; cancelled: boolean; seq: number }[] = [];
  private seq = 0;
  /** How far the wall clock is from the monotonic one: a test moves it to step the wall clock alone (M2). */
  shift = 0;
  readonly now = (): number => this.at + this.shift;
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
const KEYS = relayKeys([{ kid: 'k1', publicKey: RSA.publicKey.export({ type: 'spki', format: 'pem' }).toString() }]);
const ACCT = 'a1'.repeat(20);
const HST = '0f'.repeat(16);
const CAL = 'ca'.repeat(20);
const CAL2 = 'cb'.repeat(20);
const CAL3 = 'cc'.repeat(20);

/**
 * A `cloud.session_closed` record's fields (upload-10mb-failure instrumentation): the reason, the sessions left, and the
 * session's caller, tag, age, time open, last frame and frames read; the `by` fields are null but for a close `replaced`.
 */
function closedFields(
  sid: string,
  reason: string,
  over: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    reason,
    open: 0,
    cal: CAL,
    session: sessionTag(sid),
    ageMs: 0,
    openMs: null,
    lastFrameAgoMs: null,
    frames: 0,
    bySession: null,
    byAgeMs: null,
    byLastFrameAgoMs: null,
    ...over,
  };
}
const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');

function tabToken(clock: FakeClock, sid: string, cal: string, life = 300): string {
  const iat = Math.floor(clock.now() / 1000);
  const input = `${b64({ alg: 'RS256', kid: 'k1', typ: 'sa-relay+jwt' })}.${b64({
    aud: 'sa-relay',
    rol: 'tab',
    acct: ACCT,
    hst: HST,
    stg: 'beta',
    iat,
    exp: iat + life,
    sid,
    cal,
  })}`;
  return `${input}.${createSign('RSA-SHA256').update(input).sign(RSA.privateKey).toString('base64url')}`;
}

interface Published {
  readonly channel: string;
  readonly kind: string;
  readonly event: string;
}

interface World {
  readonly clock: FakeClock;
  readonly logger: RecordingLogger;
  readonly sessions: HostSessions;
  readonly published: Published[];
  readonly subscribed: string[];
  readonly unsubscribed: string[];
  readonly handlers: Map<string, (event: unknown) => void>;
  readonly lanes: Map<string, Lane>;
  readonly changes: number[];
  readonly calls: string[];
  telemetry: boolean;
  subscribeAnswer: Outcome;
  /** When set, each subscribe waits here until the test answers it (R1-DESIGN-001's late answer). */
  holdSubscribes: ((outcome: Outcome) => void)[] | undefined;
  grants: { cal: string; role: string; userName: string }[];
  renewGrants: { cal: string; role: string; userName: string }[] | undefined;
  samples: (Sample | undefined)[];
  /** CC5: the owner's `cal` the last answer named, when the list arrived, sharing at the machine, renewals allowed. */
  ocal: string;
  grantsAt: number;
  sharing: boolean;
  renewOk: boolean;
  /** Whether the session's lane refuses what it is given, as a full queue whose rule closes it does. */
  refuse: boolean;
}

const SAMPLE: Sample = {
  cpuLoad: 1.5,
  memUsed: 8_000_000_000,
  memTotal: 64_000_000_000,
  diskFree: 100_000_000_000,
  agents: 2,
  models: ['qwen3-8b'],
};

function world(channels?: ChannelHook, inference?: InferenceHook, usage?: UsageHook): World {
  const clock = new FakeClock();
  const logger = new RecordingLogger();
  const w = {
    clock,
    logger,
    published: [] as Published[],
    subscribed: [] as string[],
    unsubscribed: [] as string[],
    handlers: new Map<string, (event: unknown) => void>(),
    lanes: new Map<string, Lane>(),
    changes: [] as number[],
    calls: [] as string[],
    telemetry: false,
    subscribeAnswer: { ok: true } as Outcome,
    holdSubscribes: undefined as ((outcome: Outcome) => void)[] | undefined,
    grants: [{ cal: CAL2, role: 'operator', userName: 'bea' }] as { cal: string; role: string; userName: string }[],
    renewGrants: undefined as { cal: string; role: string; userName: string }[] | undefined,
    samples: [SAMPLE] as (Sample | undefined)[],
    ocal: CAL,
    grantsAt: clock.elapsed(),
    sharing: true,
    renewOk: true,
    /** Whether the session's lane refuses what it is given, as a full queue whose rule closes it does. */
    refuse: false,
  };
  const deps: SessionsDeps = {
    clock,
    logger,
    identity: IDENTITY.privateKey,
    newKey: () => newHostSessionKey(),
    own: () => ({
      stage: 'beta',
      acct: ACCT,
      hst: HST,
      keys: KEYS,
      grants: w.grants,
      ocal: w.ocal,
      grantsAt: w.grantsAt,
    }),
    sharing: () => w.sharing,
    hostToken: () => 'host-token',
    subscribe: (channel, onEvent) => {
      w.subscribed.push(channel);
      w.handlers.set(channel, onEvent);
      const held = w.holdSubscribes;
      if (held !== undefined) return new Promise<Outcome>((resolve) => held.push(resolve));
      return Promise.resolve(w.subscribeAnswer);
    },
    unsubscribe: (channel) => {
      w.unsubscribed.push(channel);
    },
    lane: (lane) => {
      w.lanes.set(lane.channel, lane);
      return {
        enqueue: (kind: FrameKind, event: string) => {
          if (w.refuse) return false;
          w.published.push({ channel: lane.channel, kind: kind.kind, event });
          return true;
        },
        remove: () => {
          w.calls.push(`remove ${lane.channel}`);
        },
      };
    },
    renewForGrants: () => {
      w.calls.push('renew');
      if (!w.renewOk) return Promise.resolve(false);
      const askedAt = clock.now();
      if (w.renewGrants !== undefined) w.grants = w.renewGrants;
      w.grantsAt = clock.elapsed();
      sessions.renewed(askedAt);
      return Promise.resolve(true);
    },
    publishCapped: () => {
      w.calls.push('publishCapped');
    },
    telemetry: () => w.telemetry,
    caps: () => ({ memory: 'vm_stat', unified: true }),
    sample: () => {
      w.calls.push('sample');
      return Promise.resolve(w.samples.shift());
    },
    changed: (count) => {
      w.changes.push(count);
    },
    ...(channels === undefined ? {} : { channels }),
    ...(inference === undefined ? {} : { inference }),
    ...(usage === undefined ? {} : { usage }),
  };
  const sessions = new HostSessions(deps);
  return Object.assign(w, { sessions });
}

let seq = 0;
function nextSid(): string {
  seq += 1;
  return sidOf(seq);
}
function sidOf(n: number): string {
  return n.toString(16).padStart(32, '0');
}

/** A ring: the owner's for CAL (the world's `ocal`), an operator's for any other `cal`, unless `srol` says. */
function ring(
  cal = CAL,
  sid = nextSid(),
  srol = cal === CAL ? 'owner' : 'operator',
  exp = 0,
): { ring: Ring; tab: HostSessionKey } {
  const tab = newHostSessionKey();
  return {
    ring: { knd: 'ring', jti: `j${sid}`, sid, cal, srol, tpk: tab.publicKey, exp },
    tab,
  };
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

  /** The `hello` the host published on `out`, its signature checked against the host's identity key. */
  hello(status: 'ok' | 'busy' = 'ok'): { st: string; verified: boolean } {
    const found = this.w.published.find((each) => each.channel === this.outChannel && each.kind === 'hello');
    if (found === undefined) throw new Error('no hello');
    const hello = JSON.parse(found.event) as { v: number; st: 'ok' | 'busy'; pk: string; sig: string };
    const hostKey = Buffer.from(hello.pk, 'base64url');
    const signed = transcript({
      stage: 'beta',
      status,
      role: this.notice.srol === 'operator' ? 'operator' : 'owner',
      acct: ACCT,
      hst: HST,
      sid: this.notice.sid,
      cal: this.notice.cal,
      tabKey: this.key.publicKey,
      hostKey,
    });
    this.keys = directionKeys(this.key.secretWith(hostKey), signed);
    return { st: hello.st, verified: verify(null, signed, IDENTITY.publicKey, Buffer.from(hello.sig, 'base64url')) };
  }

  send(frame: Record<string, unknown>, counter = this.counter): void {
    if (this.keys === undefined) this.hello();
    const keys = this.keys as { tabToHost: Buffer };
    this.counter = Math.max(this.counter, counter + 1);
    const event: unknown = JSON.parse(
      seal(keys.tabToHost, counter, this.inChannel, Buffer.from(JSON.stringify(frame), 'utf8')),
    );
    this.w.handlers.get(this.inChannel)?.(event);
  }

  /** The host's frames after its `hello`, decrypted. */
  frames(): Record<string, unknown>[] {
    const keys = this.keys as { hostToTab: Buffer };
    return this.w.published
      .filter((each) => each.channel === this.outChannel && each.kind !== 'hello')
      .map((each) => {
        const envelope = readEnvelope(JSON.parse(each.event));
        const plain = envelope === undefined ? undefined : openEnvelope(keys.hostToTab, this.outChannel, envelope);
        return JSON.parse(plain?.toString('utf8') ?? 'null') as Record<string, unknown>;
      });
  }

  open(extra: Record<string, unknown> = {}): void {
    this.send({ k: 'open', token: tabToken(this.w.clock, this.notice.sid, this.notice.cal), ...extra });
  }
}

/** A session rung and answered; `spur` as the mint signs it for a connector (CC6's R34). */
async function started(w: World, cal = CAL, spur?: 'inference'): Promise<Tab> {
  const rung = ring(cal);
  const notice: Ring = spur === undefined ? rung.ring : { ...rung.ring, spur };
  const { tab } = rung;
  await w.sessions.ring(notice);
  return new Tab(w, notice, tab);
}

describe('a ring acted on (R16, R52)', () => {
  it('subscribes once to the session, then publishes one signed hello and nothing more before open (R12)', async () => {
    const w = world();
    const tab = await started(w);
    expect(w.subscribed).toEqual([tab.inChannel]);
    expect(tab.hello()).toEqual({ st: 'ok', verified: true });
    expect(w.published.map((each) => each.kind)).toEqual(['hello']);
    expect(w.sessions.size).toBe(1);
    expect(w.changes).toEqual([1]);
    await w.clock.advance(OPEN_WAIT_MS - 1);
    expect(w.sessions.size).toBe(1);
    await w.clock.advance(1);
    expect(w.sessions.size).toBe(0);
    expect(w.published.map((each) => each.kind)).toEqual(['hello']);
    expect(w.unsubscribed).toEqual([tab.inChannel]);
    expect(w.logger.entries.at(-1)).toEqual({
      level: 'info',
      event: 'cloud.session_closed',
      fields: closedFields(tab.notice.sid, 'no-open', { ageMs: OPEN_WAIT_MS }),
    });
  });

  it('drops a session whose subscribe is refused, publishing nothing and never subscribing again (R52)', async () => {
    const w = world();
    w.subscribeAnswer = { ok: false, code: 'already_subscribed' };
    const tab = await started(w);
    expect(w.subscribed).toEqual([tab.inChannel]);
    expect(w.published).toEqual([]);
    expect(w.sessions.size).toBe(0);
    expect(w.unsubscribed).toEqual([]);
    expect(w.sessions.counts.get('subscribe-refused')).toBe(1);
  });

  it('unsubscribes a session closed while its subscribe was pending, once the subscribe is answered ok, and sends it no hello (R17)', async () => {
    const w = world();
    w.holdSubscribes = [];
    const rung = ring(CAL);
    const inChannel = `/in/${ACCT}/${HST}/${rung.ring.sid}`;
    const pending = w.sessions.ring(rung.ring);
    await settle();
    expect(w.subscribed).toEqual([inChannel]);
    expect(w.sessions.size).toBe(1);
    w.sessions.end({ knd: 'end', jti: 'e-late', exp: 0, scp: 'all' });
    expect(w.sessions.size).toBe(0);
    expect(w.unsubscribed).toEqual([]);
    w.holdSubscribes[0]?.({ ok: true });
    await pending;
    expect(w.unsubscribed).toEqual([inChannel]);
    expect(w.published).toEqual([]);
    expect(w.changes).toEqual([1, 0]);
  });

  it('unsubscribes nothing for a session closed while its subscribe was pending when the subscribe is refused', async () => {
    const w = world();
    w.holdSubscribes = [];
    const rung = ring(CAL);
    const pending = w.sessions.ring(rung.ring);
    await settle();
    w.sessions.end({ knd: 'end', jti: 'e-late-refused', exp: 0, scp: 'all' });
    w.holdSubscribes[0]?.({ ok: false, code: 'already_subscribed' });
    await pending;
    expect(w.unsubscribed).toEqual([]);
    expect(w.published).toEqual([]);
    expect(w.sessions.counts.get('subscribe-refused')).toBeUndefined();
  });

  it('drops a repeated jti, a repeated sid and a seventh ring in a minute from one cal, deriving nothing', async () => {
    const w = world();
    /** What a ring acted on derives: a session, a subscription, a hello. A dropped ring changes none of them. */
    const derived = (): { size: number; subscribed: string[]; published: number } => ({
      size: w.sessions.size,
      subscribed: [...w.subscribed],
      published: w.published.length,
    });
    const first = ring();
    await w.sessions.ring(first.ring);
    const once = derived();
    expect(once).toEqual({ size: 1, subscribed: [`/in/${ACCT}/${HST}/${first.ring.sid}`], published: 1 });
    await w.sessions.ring(first.ring);
    await w.sessions.ring({ ...first.ring, jti: 'another' });
    expect(w.sessions.counts.get('repeated-jti')).toBe(1);
    expect(w.sessions.counts.get('repeated-sid')).toBe(1);
    expect(derived()).toEqual(once);
    expect(RINGS_PER_MINUTE).toBe(6);
    await Promise.all([2, 3, 4, 5, 6].map(() => w.sessions.ring(ring(CAL2).ring)));
    await w.sessions.ring(ring(CAL2).ring);
    expect(w.sessions.counts.get('ring-rate')).toBeUndefined();
    const sixth = derived();
    await w.sessions.ring(ring(CAL2).ring);
    expect(w.sessions.counts.get('ring-rate')).toBe(1);
    expect(derived()).toEqual(sixth);
    await w.clock.advance(60_000);
    await w.sessions.ring(ring(CAL2).ring);
    expect(w.sessions.counts.get('ring-rate')).toBe(1);
  });

  it('answers a signed busy past 8 sessions and past 4 for one cal, holding no session for it', async () => {
    expect([MAX_SESSIONS, MAX_PER_CALLER]).toEqual([8, 4]);
    const w = world();
    await Promise.all([0, 1, 2, 3].map(() => started(w, CAL)));
    const fifth = await started(w, CAL);
    expect(fifth.hello('busy')).toEqual({ st: 'busy', verified: true });
    expect(w.subscribed).not.toContain(fifth.inChannel);
    // Operators fill seven at most: the eighth session is the owner's (R16).
    w.grants = [...w.grants, { cal: CAL3, role: 'operator', userName: 'cy' }];
    await Promise.all([0, 1, 2].map(() => started(w, CAL2)));
    expect(w.sessions.size).toBe(7);
    const eighth = await started(w, CAL3);
    expect(eighth.hello('busy')).toEqual({ st: 'busy', verified: true });
    expect(w.sessions.size).toBe(7);
    expect(w.calls).toEqual([]);
    await w.clock.advance(OPEN_WAIT_MS);
    expect(w.calls).toContain(`remove ${eighth.outChannel}`);
  });

  it('keeps the eighth session for the owner, and answers busy past it (R16)', async () => {
    const w = world();
    await Promise.all([0, 1, 2].map(() => started(w, CAL)));
    w.grants = [...w.grants, { cal: CAL3, role: 'operator', userName: 'cy' }];
    await Promise.all([0, 1, 2].map(() => started(w, CAL2)));
    await started(w, CAL3);
    expect(w.sessions.size).toBe(7);
    await started(w, CAL);
    expect(w.sessions.size).toBe(8);
    const ninth = await started(w, CAL);
    expect(ninth.hello('busy')).toEqual({ st: 'busy', verified: true });
    expect(w.sessions.size).toBe(8);
  });

  it('drops a ring whose srol is neither owner nor operator with no renewal, also when the grants list names it so', async () => {
    const w = world();
    w.grants = [{ cal: CAL3, role: 'viewer', userName: 'v' }];
    await w.sessions.ring(ring(CAL3, sidOf(9_000), 'viewer').ring);
    await w.sessions.ring(ring(CAL3, sidOf(9_001), 'admin').ring);
    expect(w.sessions.counts.get('role-unsupported')).toBe(2);
    expect(w.calls).toEqual([]);
    expect(w.published).toEqual([]);
    expect(w.subscribed).toEqual([]);
  });
});

describe("Cloud Connect 5's ring rule (R11, R43, R44, R45; A6)", () => {
  const nothingDone = (w: World): void => {
    expect(w.published).toEqual([]);
    expect(w.subscribed).toEqual([]);
  };

  it("acts on an operator's ring for a listed cal, signing operator into its hello, and opens it to the channels", async () => {
    const told: string[] = [];
    const w = world({
      opened: (session) => told.push(`${session.role} ${session.cal}`),
      heard: () => undefined,
      frame: () => undefined,
      closed: () => undefined,
    });
    const tab = await started(w, CAL2);
    expect(tab.hello()).toEqual({ st: 'ok', verified: true });
    tab.open();
    expect(told).toEqual([`operator ${CAL2}`]);
    expect(w.calls).toEqual([]);
  });

  it('renews once for an operator whose cal is not listed, and acts on it only when the new answer lists it', async () => {
    const w = world();
    await w.sessions.ring(ring(CAL3).ring);
    expect(w.calls).toEqual(['renew']);
    expect(w.sessions.counts.get('role-not-granted')).toBe(1);
    nothingDone(w);
    w.renewGrants = [{ cal: CAL3, role: 'operator', userName: 'cy' }];
    await w.sessions.ring(ring(CAL3).ring);
    expect(w.calls).toEqual(['renew', 'renew']);
    expect(w.sessions.size).toBe(1);
  });

  it("treats a grants entry naming another role, or the owner's own cal, as absent", async () => {
    const w = world();
    w.grants = [
      { cal: CAL3, role: 'viewer', userName: 'v' },
      { cal: CAL, role: 'operator', userName: 'me' },
    ];
    await w.sessions.ring(ring(CAL3).ring);
    expect(w.sessions.counts.get('role-not-granted')).toBe(1);
    await w.sessions.ring(ring(CAL, nextSid(), 'operator').ring);
    expect(w.sessions.counts.get('operator-is-owner')).toBe(1);
    nothingDone(w);
  });

  it("acts on an owner's ring only for ocal: another cal earns one renewal and is dropped, also when it is a listed operator (R43)", async () => {
    const w = world();
    await w.sessions.ring(ring(CAL2, nextSid(), 'owner').ring);
    expect(w.calls).toEqual(['renew']);
    expect(w.sessions.counts.get('owner-not-ocal')).toBe(1);
    nothingDone(w);
    w.renewOk = false;
    await w.sessions.ring(ring(CAL2, nextSid(), 'owner').ring);
    expect(w.sessions.counts.get('owner-not-ocal')).toBe(2);
    nothingDone(w);
  });

  it('with sharing off drops every ring that is not the owner, renewing nothing, and closeShared leaves the owner open (R13)', async () => {
    const w = world();
    const owner = await started(w, CAL);
    const operator = await started(w, CAL2);
    owner.open();
    expect(w.sessions.size).toBe(2);
    w.sharing = false;
    w.sessions.closeShared();
    expect(w.sessions.size).toBe(1);
    expect(w.logger.entries.at(-1)?.fields['reason']).toBe('sharing-off');
    // The operator's session is the one closed: its channel left, and the owner's still answers a heartbeat.
    expect(w.unsubscribed).toEqual([operator.inChannel]);
    owner.send({ k: 'heartbeat', token: tabToken(w.clock, owner.notice.sid, CAL) });
    expect(owner.frames()).toEqual([
      { k: 'caps', telemetry: false, memory: 'vm_stat', unified: true },
      { k: 'heartbeat_ack' },
    ]);
    await w.sessions.ring(ring(CAL2).ring);
    expect(w.sessions.counts.get('sharing-off')).toBe(1);
    expect(w.calls).toEqual([`remove ${operator.outChannel}`]);
    expect(w.subscribed).toEqual([owner.inChannel, operator.inChannel]);
  });

  it('decides an operator on the held list at 59 s, renews once at 61 s, and drops the ring when that renewal fails (R45)', async () => {
    const w = world();
    await w.clock.advance(59_000);
    await started(w, CAL2);
    expect(w.calls).toEqual([]);
    expect(w.sessions.size).toBe(1);
    await w.clock.advance(2_000);
    await started(w, CAL2);
    expect(w.calls).toEqual(['renew']);
    expect(w.sessions.size).toBe(2);
    await w.clock.advance(61_000);
    w.renewOk = false;
    const before = w.sessions.size;
    await w.sessions.ring(ring(CAL2).ring);
    expect(w.calls.filter((each) => each === 'renew')).toEqual(['renew', 'renew']);
    expect(w.sessions.counts.get('grants-stale')).toBe(1);
    expect(w.sessions.size).toBe(before);
  });

  it("judges the list's age by the monotonic clock: with the wall clock stepped back an hour, an operator's ring 61 s later renews first (R45; security review M2)", async () => {
    const w = world();
    w.clock.shift = -3_600_000;
    await w.clock.advance(61_000);
    await started(w, CAL2);
    expect(w.calls).toEqual(['renew']);
    expect(w.sessions.counts.get('grants-stale')).toBeUndefined();
    expect(w.sessions.size).toBe(1);
  });

  it('counts the ring rate and remembers seen ids by the monotonic clock, whatever the wall clock does (R16; security review M2)', async () => {
    const w = world();
    const first = ring(CAL2);
    await w.sessions.ring(first.ring);
    await Promise.all([2, 3, 4, 5, 6].map(() => w.sessions.ring(ring(CAL2).ring)));
    w.clock.shift = 2 * 3_600_000;
    await w.sessions.ring(ring(CAL2).ring);
    expect(w.sessions.counts.get('ring-rate')).toBe(1);
    await w.sessions.ring({ ...first.ring, sid: nextSid() });
    expect(w.sessions.counts.get('repeated-jti')).toBe(1);
  });

  it('closes, at a renewal, the sessions of a cal the new list no longer names as operator, and marks it (R11, R44)', async () => {
    const w = world();
    await started(w, CAL);
    await started(w, CAL2);
    w.renewGrants = [{ cal: CAL2, role: 'viewer', userName: 'bea' }];
    await w.clock.advance(1_000);
    await w.sessions.ring(ring(CAL3).ring);
    expect(w.sessions.size).toBe(1);
    expect(w.logger.entries.map((each) => each.fields['reason'])).toContain('revoked');
  });

  it('after an end for a cal drops its rings until an answer asked for after the end names it; a ring issued at or before the end, always (R44)', async () => {
    const w = world();
    const nowSeconds = (): number => Math.floor(w.clock.now() / 1000);
    const endIat = nowSeconds();
    w.sessions.end({ knd: 'end', jti: 'e1', exp: endIat + 30, scp: 'cal', cal: CAL2 });
    // Signed before the end, delivered after it.
    await w.sessions.ring(ring(CAL2, nextSid(), 'operator', endIat - 5 + 30).ring);
    expect(w.sessions.counts.get('before-end')).toBe(1);
    // Signed at the end's own iat: dropped even once the list names the cal again.
    await w.sessions.ring(ring(CAL2, nextSid(), 'operator', endIat + 30).ring);
    expect(w.sessions.counts.get('before-end')).toBe(2);
    // Signed after it, while the mark stands and the renewal is refused: dropped.
    await w.clock.advance(1_000);
    w.renewOk = false;
    await w.sessions.ring(ring(CAL2, nextSid(), 'operator', nowSeconds() + 30).ring);
    expect(w.sessions.counts.get('cal-ended')).toBe(1);
    nothingDone(w);
    // An answer asked for after the end that names it clears the mark, and the ring is acted on.
    w.renewOk = true;
    await w.clock.advance(1_000);
    await w.sessions.ring(ring(CAL2, nextSid(), 'operator', nowSeconds() + 30).ring);
    expect(w.sessions.size).toBe(1);
  });
});

describe('an open session (R12, R19, R20, R28)', () => {
  it('answers open with caps and each heartbeat with heartbeat_ack', async () => {
    const w = world();
    const tab = await started(w);
    tab.open();
    tab.send({ k: 'heartbeat', token: tabToken(w.clock, tab.notice.sid, CAL) });
    expect(tab.frames()).toEqual([
      { k: 'caps', telemetry: false, memory: 'vm_stat', unified: true },
      { k: 'heartbeat_ack' },
    ]);
    await w.clock.advance(OPEN_WAIT_MS);
    expect(w.sessions.size).toBe(1);
  });

  it('accepts no heartbeat before open, and none whose token is expired, for another session or another cal', async () => {
    const w = world();
    const tab = await started(w);
    tab.send({ k: 'heartbeat', token: tabToken(w.clock, tab.notice.sid, CAL) });
    expect(w.sessions.counts.get('before-open')).toBe(1);
    tab.open();
    tab.send({ k: 'heartbeat', token: tabToken(w.clock, sidOf(77), CAL) });
    tab.send({ k: 'heartbeat', token: tabToken(w.clock, tab.notice.sid, CAL2) });
    w.clock.at -= 400_000;
    const old = tabToken(w.clock, tab.notice.sid, CAL);
    w.clock.at += 400_000;
    // The heartbeat before open used one of the kind's three; the fourth waits for the bucket to refill (R20).
    await w.clock.advance(20_000);
    tab.send({ k: 'heartbeat', token: old });
    expect(w.sessions.counts.get('bad-token')).toBe(3);
    expect(tab.frames().map((frame) => frame['k'])).toEqual(['caps']);
  });

  it("closes at the last accepted token's expiry, at 150 s without a heartbeat, and on bye", async () => {
    const w = world();
    const expiring = await started(w);
    expiring.send({ k: 'open', token: tabToken(w.clock, expiring.notice.sid, CAL, 20) });
    await w.clock.advance(19_999);
    expect(w.sessions.size).toBe(1);
    await w.clock.advance(1);
    expect(w.sessions.size).toBe(0);

    const silent = await started(w);
    silent.open();
    await w.clock.advance(100_000);
    silent.send({ k: 'heartbeat', token: tabToken(w.clock, silent.notice.sid, CAL) });
    await w.clock.advance(HEARTBEAT_SILENCE_MS - 1);
    expect(w.sessions.size).toBe(1);
    await w.clock.advance(1);
    expect(w.sessions.size).toBe(0);

    const leaving = await started(w);
    leaving.open();
    leaving.send({ k: 'bye' });
    expect(w.sessions.size).toBe(0);
    expect(
      w.logger.entries.filter((entry) => entry.event === 'cloud.session_closed').map((entry) => entry.fields['reason']),
    ).toEqual(['token-expired', 'heartbeat-silence', 'bye']);
    expect(w.changes).toEqual([1, 0, 1, 0, 1, 0]);
  });

  it('drops a replayed frame without ending the session, and ends it at the third that fails authentication', async () => {
    const w = world();
    const tab = await started(w);
    tab.open();
    tab.send({ k: 'heartbeat', token: tabToken(w.clock, tab.notice.sid, CAL) }, 0);
    expect(w.sessions.counts.get('replayed')).toBe(1);
    expect(w.sessions.size).toBe(1);
    const forged = (): void => {
      w.handlers.get(tab.inChannel)?.(JSON.parse(seal(Buffer.alloc(32, 7), 50, tab.inChannel, Buffer.from('{}'))));
    };
    forged();
    forged();
    expect(w.sessions.size).toBe(1);
    forged();
    expect(w.sessions.size).toBe(0);
    expect(w.sessions.counts.get('auth-failed')).toBe(3);
  });

  it('drops a frame of an unknown kind or of the host direction, and holds one over its rate until its turn', async () => {
    const w = world();
    const tab = await started(w);
    tab.open();
    tab.send({ k: 'ping' });
    tab.send({ k: 'caps', telemetry: true, memory: 'os', unified: false });
    const token = tabToken(w.clock, tab.notice.sid, CAL);
    // The kind's burst of 3 and the receive side's one more (R20, A10); the fifth waits one period, 20 s.
    [0, 1, 2, 3, 4].forEach(() => {
      tab.send({ k: 'heartbeat', token });
    });
    expect(w.sessions.counts.get('bad-frame')).toBe(2);
    const acks = (): number => tab.frames().filter((frame) => frame['k'] === 'heartbeat_ack').length;
    expect(acks()).toBe(4);
    await w.clock.advance(19_999);
    expect(acks()).toBe(4);
    await w.clock.advance(1);
    expect(acks()).toBe(5);
    expect([...w.sessions.counts.keys()]).toEqual(['bad-frame']);
  });

  it("closes the session open names in replaces only when it is open and the same cal's, never one still ringing", async () => {
    const w = world();
    const earlier = await started(w, CAL);
    earlier.open();
    const ringing = await started(w, CAL);
    // Another caller's open naming it closes nothing.
    const other = await started(w, CAL2);
    other.open({ replaces: earlier.notice.sid });
    expect(w.sessions.size).toBe(3);
    // R19's "open" (the lead's call, web ba7c7b1, CC2 R19): its `open` accepted, not closed and not expired. A session
    // still ringing, its `open` not yet sent, is not replaced.
    const early = await started(w, CAL);
    early.open({ replaces: ringing.notice.sid });
    expect(w.sessions.size).toBe(4);
    expect(w.unsubscribed).toEqual([]);
    const next = await started(w, CAL);
    next.open({ replaces: earlier.notice.sid });
    expect(w.sessions.size).toBe(4);
    expect(w.unsubscribed).toEqual([earlier.inChannel]);
    expect(
      w.logger.entries.filter((entry) => entry.event === 'cloud.session_closed').map((entry) => entry.fields['reason']),
    ).toEqual(['replaced']);
  });

  it('samples every 15 s while telemetry is on and a session is open, and never with none open', async () => {
    const w = world();
    w.telemetry = true;
    await w.clock.advance(60_000);
    expect(w.calls).toEqual([]);
    const tab = await started(w);
    tab.open();
    w.samples = [SAMPLE, undefined, SAMPLE];
    await w.clock.advance(SAMPLE_EVERY_MS);
    await w.clock.advance(SAMPLE_EVERY_MS);
    await w.clock.advance(SAMPLE_EVERY_MS);
    expect(w.calls).toEqual(['sample', 'sample', 'sample']);
    expect(tab.frames()).toEqual([
      { k: 'caps', telemetry: true, memory: 'vm_stat', unified: true },
      { k: 'telemetry', ...SAMPLE },
      { k: 'telemetry', ...SAMPLE },
    ]);
    tab.send({ k: 'bye' });
    await w.clock.advance(SAMPLE_EVERY_MS * 4);
    expect(w.calls).toEqual(['sample', 'sample', 'sample', `remove ${tab.outChannel}`]);
  });

  it('sends the first sample 1 s after the hello when open came sooner, then every 15 s (R28 as amended 2026-12-02)', async () => {
    const w = world();
    w.telemetry = true;
    w.samples = [SAMPLE, SAMPLE, SAMPLE];
    const tab = await started(w);
    await w.clock.advance(400);
    tab.open();
    await w.clock.advance(FIRST_SAMPLE_AFTER_HELLO_MS - 400 - 1);
    expect(w.calls).toEqual([]);
    await w.clock.advance(1);
    expect(w.calls).toEqual(['sample']);
    expect(tab.frames()).toEqual([
      { k: 'caps', telemetry: true, memory: 'vm_stat', unified: true },
      { k: 'telemetry', ...SAMPLE },
    ]);
    await w.clock.advance(SAMPLE_EVERY_MS - 1);
    expect(w.calls).toEqual(['sample']);
    await w.clock.advance(1);
    expect(w.calls).toEqual(['sample', 'sample']);
    await w.clock.advance(SAMPLE_EVERY_MS);
    expect(w.calls).toEqual(['sample', 'sample', 'sample']);
  });

  it('sends the first sample at once when open came 1 s or more after the hello', async () => {
    const w = world();
    w.telemetry = true;
    const tab = await started(w);
    await w.clock.advance(3_000);
    tab.open();
    await w.clock.advance(0);
    expect(w.calls).toEqual(['sample']);
    expect(tab.frames()).toEqual([
      { k: 'caps', telemetry: true, memory: 'vm_stat', unified: true },
      { k: 'telemetry', ...SAMPLE },
    ]);
  });

  it('takes no sample, first or later, with telemetry off', async () => {
    const w = world();
    const tab = await started(w);
    tab.open();
    await w.clock.advance(SAMPLE_EVERY_MS * 4);
    expect(w.calls).toEqual([]);
    expect(tab.frames()).toEqual([{ k: 'caps', telemetry: false, memory: 'vm_stat', unified: true }]);
  });

  it('takes no first sample for a session closed before it was due, nor for one replaced', async () => {
    const w = world();
    w.telemetry = true;
    const first = await started(w);
    first.open();
    first.send({ k: 'bye' });
    const second = await started(w);
    second.open();
    const third = await started(w);
    third.open({ replaces: second.notice.sid });
    await w.clock.advance(FIRST_SAMPLE_AFTER_HELLO_MS);
    expect(w.calls.filter((call) => call === 'sample')).toEqual(['sample']);
    expect(third.frames().map((frame) => frame['k'])).toEqual(['caps', 'telemetry']);
  });

  it('tells the usage hook of a console session at its hello, its samples, and its closing, opened or not (host-facts R15, R18)', async () => {
    const told: string[] = [];
    const usage: UsageHook = {
      held: (sid) => told.push(`held ${sid}`),
      take: (sid) => {
        told.push(`take ${sid}`);
        return Promise.resolve({ cpuCores: 2, cpuPercent: 25, gpuPercent: 63 });
      },
      closed: (sid) => told.push(`closed ${sid}`),
    };
    const w = world(undefined, undefined, usage);
    w.telemetry = true;
    const tab = await started(w);
    expect(told).toEqual([`held ${tab.notice.sid}`]);
    tab.open();
    await w.clock.advance(FIRST_SAMPLE_AFTER_HELLO_MS);
    expect(tab.frames()).toEqual([
      { k: 'caps', telemetry: true, memory: 'vm_stat', unified: true },
      { k: 'telemetry', ...SAMPLE, cpuCores: 2, cpuPercent: 25, gpuPercent: 63 },
    ]);
    tab.send({ k: 'bye' });
    // One that never opens is let go at its no-open close; an inference session is never held.
    const silent = await started(w);
    await w.clock.advance(OPEN_WAIT_MS);
    const inference = await started(w, CAL, 'inference');
    inference.open();
    await w.clock.advance(SAMPLE_EVERY_MS);
    expect(told).toEqual([
      `held ${tab.notice.sid}`,
      `take ${tab.notice.sid}`,
      `closed ${tab.notice.sid}`,
      `held ${silent.notice.sid}`,
      `closed ${silent.notice.sid}`,
    ]);
  });

  it('closes a session whose publish is refused capped and asks the mint once (R49)', async () => {
    const w = world();
    const tab = await started(w);
    w.lanes.get(tab.outChannel)?.stop('capped');
    expect(w.sessions.size).toBe(0);
    expect(w.calls).toEqual([`remove ${tab.outChannel}`, 'publishCapped']);
    expect(w.logger.entries.at(-1)?.fields['reason']).toBe('publish-capped');
  });
});

/**
 * The keys a sample may carry to a page that sent no `reads` (cloud-relay.md, Telemetry): the website's reader before
 * web feb13dd (Prod's d437a26, `auth-src/console/live/frames.ts` line 442) takes exactly these and refuses a sample
 * with any other key whole, so its card's dials read "no sample".
 */
const OLDER_PAGE_KEYS = [
  'k',
  'cpuLoad',
  'memUsed',
  'memTotal',
  'diskFree',
  'agents',
  'models',
  'cpuCores',
  'cpuPercent',
  'gpuPercent',
  'loaded',
];

/** The sample the stage run stg-mxeh4nwg-072543's daemon sent at 09:07:58 UTC, 2026-12-08, field for field. */
const STAGE_SAMPLE: Sample = {
  cpuLoad: 3.77783203125,
  memUsed: 26_093_977_600,
  memTotal: 51_539_607_552,
  diskFree: 439_724_122_112,
  agents: 1,
  models: [],
  loaded: [],
  others: [{ name: 'image_generation', program: 'asha', gib: 0 }],
};
const { others: STAGE_OTHERS, ...STAGE_WITHOUT_OTHERS } = STAGE_SAMPLE;

describe("a sample's others, only to a page that said it reads them (cloud-relay.md, Telemetry; the reads frame)", () => {
  it('sends a page that sent no reads the sample without others, which the older reader takes', async () => {
    const w = world();
    w.telemetry = true;
    w.samples = [STAGE_SAMPLE];
    const tab = await started(w);
    tab.open();
    await w.clock.advance(FIRST_SAMPLE_AFTER_HELLO_MS);
    const sent = tab.frames().filter((frame) => frame['k'] === 'telemetry');
    expect(sent).toEqual([{ k: 'telemetry', ...STAGE_WITHOUT_OTHERS }]);
    expect(Object.keys(sent[0] ?? {}).filter((key) => !OLDER_PAGE_KEYS.includes(key))).toEqual([]);
    expect(w.logger.entries.find((entry) => entry.event === 'cloud.frame_sent')?.fields['frame']).toEqual(
      STAGE_WITHOUT_OTHERS,
    );
  });

  it("sends others in a sample at once when the page's reads names them, an unknown name beside it ignored, then every 15 s", async () => {
    const w = world();
    w.telemetry = true;
    w.samples = [STAGE_SAMPLE, STAGE_SAMPLE, STAGE_SAMPLE];
    const tab = await started(w);
    tab.open();
    await w.clock.advance(FIRST_SAMPLE_AFTER_HELLO_MS);
    expect(w.calls.filter((call) => call === 'sample')).toHaveLength(1);
    tab.send({ k: 'reads', sample: ['others', 'later'] });
    await w.clock.advance(0);
    expect(w.calls.filter((call) => call === 'sample')).toHaveLength(2);
    await w.clock.advance(SAMPLE_EVERY_MS - 1);
    expect(w.calls.filter((call) => call === 'sample')).toHaveLength(2);
    await w.clock.advance(1);
    expect(tab.frames().filter((frame) => frame['k'] === 'telemetry')).toEqual([
      { k: 'telemetry', ...STAGE_WITHOUT_OTHERS },
      { k: 'telemetry', ...STAGE_WITHOUT_OTHERS, others: STAGE_OTHERS },
      { k: 'telemetry', ...STAGE_WITHOUT_OTHERS, others: STAGE_OTHERS },
    ]);
    expect(w.sessions.counts.size).toBe(0);
    expect(w.logger.entries.filter((entry) => entry.event === 'cloud.session_reads')).toEqual([
      { level: 'info', event: 'cloud.session_reads', fields: { sample: ['others', 'later'], cal: CAL } },
    ]);
  });

  it('sends a reads before the first sample no extra one: the first, when due, carries others', async () => {
    const w = world();
    w.telemetry = true;
    w.samples = [STAGE_SAMPLE];
    const tab = await started(w);
    tab.open();
    tab.send({ k: 'reads', sample: ['others'] });
    await w.clock.advance(FIRST_SAMPLE_AFTER_HELLO_MS - 1);
    expect(w.calls.filter((call) => call === 'sample')).toEqual([]);
    await w.clock.advance(1);
    expect(tab.frames().filter((frame) => frame['k'] === 'telemetry')).toEqual([{ k: 'telemetry', ...STAGE_SAMPLE }]);
  });

  it('lets the newest reads stand: one without others a minute later stops them', async () => {
    const w = world();
    w.telemetry = true;
    w.samples = [STAGE_SAMPLE, STAGE_SAMPLE];
    const tab = await started(w);
    tab.open();
    tab.send({ k: 'reads', sample: ['others'] });
    await w.clock.advance(FIRST_SAMPLE_AFTER_HELLO_MS);
    await w.clock.advance(60_000 - FIRST_SAMPLE_AFTER_HELLO_MS);
    w.samples = [STAGE_SAMPLE];
    tab.send({ k: 'reads', sample: ['later'] });
    await w.clock.advance(SAMPLE_EVERY_MS);
    expect(
      tab
        .frames()
        .filter((frame) => frame['k'] === 'telemetry')
        .at(-1),
    ).toEqual({
      k: 'telemetry',
      ...STAGE_WITHOUT_OTHERS,
    });
    expect(
      w.logger.entries.filter((entry) => entry.event === 'cloud.session_reads').map((entry) => entry.fields['sample']),
    ).toEqual([['others'], ['later']]);
  });

  it('sends no others to a page whose reads names none of them', async () => {
    const w = world();
    w.telemetry = true;
    w.samples = [STAGE_SAMPLE];
    const tab = await started(w);
    tab.open();
    tab.send({ k: 'reads', sample: ['later'] });
    await w.clock.advance(FIRST_SAMPLE_AFTER_HELLO_MS);
    expect(tab.frames().filter((frame) => frame['k'] === 'telemetry')).toEqual([
      { k: 'telemetry', ...STAGE_WITHOUT_OTHERS },
    ]);
  });

  it.each([
    ['a reads before the open', undefined, 'before-open'],
    ['a list that is not one', { k: 'reads', sample: 'others' }, 'bad-frame'],
    ['an empty list', { k: 'reads', sample: [] }, 'bad-frame'],
    ['a name twice', { k: 'reads', sample: ['others', 'others'] }, 'bad-frame'],
    ['a name not of its form', { k: 'reads', sample: ['Others'] }, 'bad-frame'],
    ['nine names', { k: 'reads', sample: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'others'] }, 'bad-frame'],
    ['a key more', { k: 'reads', sample: ['others'], all: true }, 'bad-frame'],
  ] as const)('drops and counts %s, and sends no others', async (_name, frame, reason) => {
    const w = world();
    w.telemetry = true;
    w.samples = [STAGE_SAMPLE];
    const tab = await started(w);
    if (frame === undefined) tab.send({ k: 'reads', sample: ['others'] });
    tab.open();
    if (frame !== undefined) tab.send(frame);
    await w.clock.advance(FIRST_SAMPLE_AFTER_HELLO_MS);
    expect(w.sessions.counts.get(reason)).toBe(1);
    expect(tab.frames().filter((each) => each['k'] === 'telemetry')).toEqual([
      { k: 'telemetry', ...STAGE_WITHOUT_OTHERS },
    ]);
  });

  it("keeps one session's reads to that session: another page that sent none gets no others", async () => {
    const w = world();
    w.telemetry = true;
    w.samples = [STAGE_SAMPLE, STAGE_SAMPLE];
    const reader = await started(w);
    reader.open();
    reader.send({ k: 'reads', sample: ['others'] });
    const older = await started(w);
    older.open();
    await w.clock.advance(FIRST_SAMPLE_AFTER_HELLO_MS);
    expect(reader.frames().filter((frame) => frame['k'] === 'telemetry')).toEqual([
      { k: 'telemetry', ...STAGE_SAMPLE },
    ]);
    expect(older.frames().filter((frame) => frame['k'] === 'telemetry')).toEqual([
      { k: 'telemetry', ...STAGE_WITHOUT_OTHERS },
    ]);
  });
});

describe("the session's steps in the log (upload-10mb-failure instrumentation, 2026-12-09)", () => {
  const events = (w: World, names: readonly string[]): unknown[] =>
    w.logger.entries.filter((entry) => names.includes(entry.event)).map((entry) => [entry.event, entry.fields]);

  it("logs the open, each heartbeat answered and a close replaced with both sessions' ages and last frames", async () => {
    const w = world();
    const old = await started(w);
    await w.clock.advance(2_000);
    old.open();
    await w.clock.advance(10_000);
    old.send({ k: 'heartbeat', token: tabToken(w.clock, old.notice.sid, CAL) });
    await w.clock.advance(7_000);
    const next = await started(w);
    await w.clock.advance(1_500);
    next.open({ replaces: old.notice.sid });
    expect(events(w, ['cloud.session_opened', 'cloud.heartbeat_answered', 'cloud.session_closed'])).toEqual([
      [
        'cloud.session_opened',
        {
          cal: CAL,
          session: sessionTag(old.notice.sid),
          role: 'owner',
          purpose: 'console',
          replaces: null,
          ringToOpenMs: 2_000,
        },
      ],
      ['cloud.heartbeat_answered', { cal: CAL, session: sessionTag(old.notice.sid), queued: true, ageMs: 12_000 }],
      [
        'cloud.session_opened',
        {
          cal: CAL,
          session: sessionTag(next.notice.sid),
          role: 'owner',
          purpose: 'console',
          replaces: sessionTag(old.notice.sid),
          ringToOpenMs: 1_500,
        },
      ],
      [
        'cloud.session_closed',
        closedFields(old.notice.sid, 'replaced', {
          open: 1,
          ageMs: 20_500,
          openMs: 18_500,
          lastFrameAgoMs: 8_500,
          frames: 2,
          bySession: sessionTag(next.notice.sid),
          byAgeMs: 1_500,
          byLastFrameAgoMs: 0,
        }),
      ],
    ]);
    // The tag is the first 12 hex digits of the id's sha256, worked out apart from the code (`shasum -a 256`), and the
    // two sessions' tags differ, so a close is matched to the session that replaced it.
    expect(sessionTag('0'.repeat(32))).toBe('84e0c0eafaa9');
    expect(sessionTag(next.notice.sid)).not.toBe(sessionTag(old.notice.sid));
    expect(JSON.stringify(w.logger.entries)).not.toContain(old.notice.sid);
    expect(JSON.stringify(w.logger.entries)).not.toContain(next.notice.sid);
  });

  it("logs a page's trace whole and acts on nothing in it; one of another form is dropped as a bad frame", async () => {
    const w = world();
    const tab = await started(w);
    tab.open();
    await w.clock.advance(3_000);
    // A run of 32 hex digits or more, a session id the page names in any case, is logged as its tag, never itself.
    const sid = tab.notice.sid;
    const lines = [
      'left: publish_refused no_answer after 10000 ms',
      `old session ${sid} 21000 ms, last host frame 900 ms`,
      `upper ${sid.toUpperCase()}; longer ${sid}0`,
    ];
    tab.send({ k: 'trace', about: 'left', lines });
    tab.send({ k: 'trace', about: 'left', lines: ['x'], name: 'photo.jpg' });
    tab.send({ k: 'trace', about: 'other', lines: ['x'] });
    const logged = [
      'left: publish_refused no_answer after 10000 ms',
      `old session sid:${sessionTag(sid)} 21000 ms, last host frame 900 ms`,
      `upper sid:${sessionTag(sid)}; longer sid:${sessionTag(sid + '0')}`,
    ];
    expect(events(w, ['cloud.page_trace', 'cloud.frame_dropped'])).toEqual([
      ['cloud.page_trace', { cal: CAL, session: sessionTag(sid), about: 'left', lines: logged, ageMs: 3_000 }],
      ['cloud.frame_dropped', { reason: 'bad-frame', kind: null, cal: CAL }],
      ['cloud.frame_dropped', { reason: 'bad-frame', kind: null, cal: CAL }],
    ]);
    expect(JSON.stringify(w.logger.entries)).not.toContain(sid);
    expect(tab.frames()).toEqual([{ k: 'caps', telemetry: false, memory: 'vm_stat', unified: true }]);
    expect(w.sessions.size).toBe(1);
  });

  it("logs a publish stopped with its code before the session's close", async () => {
    const w = world();
    const tab = await started(w);
    w.lanes.get(tab.outChannel)?.stop('no_answer');
    expect(events(w, ['cloud.session_publish_stopped', 'cloud.session_closed'])).toEqual([
      ['cloud.session_publish_stopped', { cal: CAL, session: sessionTag(tab.notice.sid), code: 'no_answer' }],
      ['cloud.session_closed', closedFields(tab.notice.sid, 'publish-refused')],
    ]);
  });
});

describe('a publish refused other than capped (R49)', () => {
  it.each(['queue_full', 'throttled', 'unauthorized'] as const)(
    'closes the session for %s and asks the mint for nothing',
    async (code) => {
      const w = world();
      const tab = await started(w);
      w.lanes.get(tab.outChannel)?.stop(code);
      expect(w.sessions.size).toBe(0);
      expect(w.unsubscribed).toEqual([tab.inChannel]);
      expect(w.calls).toEqual([`remove ${tab.outChannel}`]);
      expect(w.changes).toEqual([1, 0]);
      expect(w.logger.entries.at(-1)).toEqual({
        level: 'info',
        event: 'cloud.session_closed',
        fields: closedFields(tab.notice.sid, 'publish-refused'),
      });
    },
  );
});

describe('an end (R25, A10)', () => {
  it('closes exactly the sessions its scope names', async () => {
    const w = world();
    const a1 = await started(w, CAL);
    await started(w, CAL);
    const b1 = await started(w, CAL2);
    const b2 = await started(w, CAL2);
    w.sessions.end({ knd: 'end', jti: 'e1', exp: 0, scp: 'sid', sid: a1.notice.sid });
    expect(w.sessions.size).toBe(3);
    expect(w.unsubscribed).toEqual([a1.inChannel]);
    w.sessions.end({ knd: 'end', jti: 'e2', exp: 0, scp: 'cal', cal: CAL2 });
    expect(w.sessions.size).toBe(1);
    expect(w.unsubscribed).toEqual([a1.inChannel, b1.inChannel, b2.inChannel]);
    w.sessions.end({ knd: 'end', jti: 'e3', exp: 0, scp: 'all' });
    expect(w.sessions.size).toBe(0);
  });
});

/** Cloud Connect 3's relay as a recorder: what the sessions told it, in order, and nothing else. */
class RecordingChannels implements ChannelHook {
  readonly told: string[] = [];
  opened(session: ChannelSession): void {
    this.told.push(`opened ${session.sid}`);
  }
  heard(): void {
    // Every accepted frame says so; what matters here is the frame and the end.
  }
  frame(sid: string, frame: { readonly kind: string }): void {
    this.told.push(`frame ${sid} ${frame.kind}`);
  }
  closed(sid: string): void {
    this.told.push(`closed ${sid}`);
  }
}

describe("the channel relay is told of a session's end, whatever ends it (the web plan cloud-connect-live-channels A3; R5, R35)", () => {
  const endings: readonly [string, (w: World, tab: Tab) => Promise<void>][] = [
    [
      'a bye',
      (_w, tab) => {
        tab.send({ k: 'bye' });
        return Promise.resolve();
      },
    ],
    ['150 seconds without a heartbeat', (w) => w.clock.advance(HEARTBEAT_SILENCE_MS)],
    ["the last accepted token's expiry", (w) => w.clock.advance(30_000)],
    [
      'an end naming the session',
      (w, tab) => {
        w.sessions.end({ knd: 'end', jti: 'e1', exp: 0, scp: 'sid', sid: tab.notice.sid });
        return Promise.resolve();
      },
    ],
  ];

  it.each(endings)('is told of the close once after %s, and of no frame the tab sends after it', async (_name, end) => {
    const channels = new RecordingChannels();
    const w = world(channels);
    const tab = await started(w);
    tab.send({ k: 'open', token: tabToken(w.clock, tab.notice.sid, CAL, 30) });
    expect(channels.told).toEqual([`opened ${tab.notice.sid}`]);
    await end(w, tab);
    expect(w.sessions.size).toBe(0);
    expect(channels.told).toEqual([`opened ${tab.notice.sid}`, `closed ${tab.notice.sid}`]);
    tab.send({ k: 'ch_action', id: 1, a: 'list' });
    tab.send({ k: 'ch_ack' });
    expect(channels.told).toEqual([`opened ${tab.notice.sid}`, `closed ${tab.notice.sid}`]);
  });

  it('is told of nothing for a session that never opened, closed by a bye', async () => {
    const channels = new RecordingChannels();
    const w = world(channels);
    const tab = await started(w);
    tab.send({ k: 'bye' });
    expect(w.sessions.size).toBe(0);
    expect(channels.told).toEqual([]);
  });
});

/** A session whose tab has opened, with the channel relay a recorder. */
async function opened(): Promise<{ w: World; tab: Tab; channels: RecordingChannels }> {
  const channels = new RecordingChannels();
  const w = world(channels);
  const tab = await started(w);
  tab.open();
  return { w, tab, channels };
}

describe('the channel relay acts only on what the session decrypted and checked (A1, A3, A5; R3, R6, R13)', () => {
  it("is not told of an action in cleartext, or sealed with another session's key, and is told of one sealed with its own", async () => {
    const { w, tab, channels } = await opened();
    const handler = w.handlers.get(tab.inChannel);
    handler?.({ k: 'ch_action', id: 1, a: 'list' });
    handler?.(
      JSON.parse(seal(Buffer.alloc(32, 7), 50, tab.inChannel, Buffer.from('{"k":"ch_action","id":1,"a":"list"}'))),
    );
    expect([w.sessions.counts.get('bad-frame'), w.sessions.counts.get('auth-failed')]).toEqual([1, 1]);
    expect(channels.told).toEqual([`opened ${tab.notice.sid}`]);
    tab.send({ k: 'ch_action', id: 1, a: 'list' });
    expect(channels.told).toEqual([`opened ${tab.notice.sid}`, `frame ${tab.notice.sid} ch_action`]);
  });

  it.each([
    ['recipe', 'hello-world'],
    ['user', 'root'],
    ['rungs', ['a', 'b']],
    ['budget', 5],
    ['topic', 'build'],
    ['attachments', [{ path: '/etc/passwd' }]],
  ])('drops and counts a say carrying %s, and is told of nothing', async (key, value) => {
    const { w, tab, channels } = await opened();
    tab.send({ k: 'ch_action', id: 1, a: 'say', channel: 'chat', text: 'hi', [key]: value });
    expect(w.sessions.counts.get('bad-frame')).toBe(1);
    expect(channels.told).toEqual([`opened ${tab.notice.sid}`]);
  });

  it.each([
    [{ k: 'ch_action', id: 1, a: 'mode', mode: 'on' }],
    [{ k: 'ch_action', id: 1, a: 'channels', mode: 'on' }],
    [{ k: 'ch_action', id: 1, a: 'agree' }],
    [{ k: 'ch_action', id: 1, a: 'list', mode: 'on' }],
    [{ k: 'ch_action', id: 1, a: 'launch', recipe: 'hello-world' }],
  ])('drops and counts %j, and is told of nothing', async (frame) => {
    const { w, tab, channels } = await opened();
    tab.send(frame);
    expect(w.sessions.counts.get('bad-frame')).toBe(1);
    expect(channels.told).toEqual([`opened ${tab.notice.sid}`]);
  });

  it("holds the fourth action at once (a burst of 2 and the receive side's 1 more) and acts on it half a second later", async () => {
    const { w, tab, channels } = await opened();
    [1, 2, 3, 4].forEach((id) => {
      tab.send({ k: 'ch_action', id, a: 'list' });
    });
    expect(channels.told).toEqual([
      `opened ${tab.notice.sid}`,
      `frame ${tab.notice.sid} ch_action`,
      `frame ${tab.notice.sid} ch_action`,
      `frame ${tab.notice.sid} ch_action`,
    ]);
    await w.clock.advance(500);
    expect(channels.told).toHaveLength(5);
    expect(w.sessions.counts.size).toBe(0);
  });
});

describe("the host's receive side takes one frame of burst more, as the page's does (A10 ask; R20)", () => {
  it('takes three actions the page sent at its rate exactly when the network bunches them by 300 ms', async () => {
    const { w, tab, channels } = await opened();
    // The page sends unsubscribe and subscribe at once (ch_action's burst of 2) and the say 500 ms later; the first
    // two are delayed 300 ms on the way, so all three arrive within 200 ms.
    await w.clock.advance(300);
    tab.send({ k: 'ch_action', id: 1, a: 'unsubscribe', channel: 'probe' });
    tab.send({ k: 'ch_action', id: 2, a: 'subscribe', channel: 'probe-ask', details: false });
    await w.clock.advance(200);
    tab.send({ k: 'ch_action', id: 3, a: 'say', channel: 'probe-ask', text: 'Ask me' });
    expect(w.sessions.counts.size).toBe(0);
    expect(channels.told.filter((each) => each.endsWith('ch_action'))).toHaveLength(3);
  });

  it('still holds the rate over time: the extra frame is spent once, refills at the kind’s rate, and a frame over it waits', async () => {
    const { w, tab, channels } = await opened();
    const acted = (): number => channels.told.filter((each) => each.endsWith('ch_action')).length;
    [1, 2, 3, 4].forEach((id) => {
      tab.send({ k: 'ch_action', id, a: 'list' });
    });
    expect(acted()).toBe(3);
    await w.clock.advance(499);
    tab.send({ k: 'ch_action', id: 5, a: 'list' });
    expect(acted()).toBe(3);
    await w.clock.advance(1);
    expect(acted()).toBe(4);
    tab.send({ k: 'ch_action', id: 6, a: 'list' });
    expect(acted()).toBe(4);
    await w.clock.advance(499);
    expect(acted()).toBe(4);
    await w.clock.advance(1);
    expect(acted()).toBe(5);
    await w.clock.advance(500);
    expect(acted()).toBe(6);
    expect(w.sessions.counts.size).toBe(0);
  });

  it('logs each frame it drops with its reason and kind, and each ring it drops (PRINCIPLES §11)', async () => {
    const { w, tab } = await opened();
    [1, 2, 3, 4].forEach((id) => {
      tab.send({ k: 'ch_action', id, a: 'list' });
    });
    tab.send({ k: 'ping' });
    const { ring: again } = ring(CAL, tab.notice.sid);
    await w.sessions.ring({ ...again, jti: 'another-jti' });
    const dropped = w.logger.entries.filter((entry) => entry.event === 'cloud.frame_dropped');
    expect(dropped).toEqual([
      { level: 'warn', event: 'cloud.frame_dropped', fields: { reason: 'bad-frame', kind: null, cal: CAL } },
      { level: 'warn', event: 'cloud.frame_dropped', fields: { reason: 'repeated-sid', kind: 'ring', cal: CAL } },
    ]);
    expect(dropped).toHaveLength([...w.sessions.counts.values()].reduce((sum, each) => sum + each, 0));
  });
});

interface BunchingScenario {
  readonly name: string;
  readonly arrivals: readonly number[];
}

interface BunchingVectors {
  readonly streams: readonly { readonly kinds: readonly string[]; readonly scenarios: readonly BunchingScenario[] }[];
}

/** The shared arrivals of tests/fixtures/cloud/receive-bunching-vectors.json, held to the scheduler there. */
const BUNCHING = JSON.parse(
  readFileSync(path.join(import.meta.dirname, '..', 'fixtures', 'cloud', 'receive-bunching-vectors.json'), 'utf8'),
) as BunchingVectors;
/** Long enough after the last arrival for every waiting frame to have had its turn. */
const DRAINED_MS = 10_000;

/** The tab's `n`th frame of `kind`, from 0, which the channel hook names by its `id`. */
function tabFrameOf(kind: string, n: number): Record<string, unknown> {
  if (kind === 'file_req') return { k: 'file_req', id: n + 1, form: 'list', page: 0 };
  throw new Error(`no tab frame of ${kind} here`);
}

/** The channel hook, told each frame by its kind and its `id` or form, in the order the session acts. */
class OrderedChannels implements ChannelHook {
  readonly told: string[] = [];
  opened(session: ChannelSession): void {
    this.told.push(`opened ${session.sid}`);
  }
  heard(): void {
    // What matters here is each frame and its order.
  }
  frame(_sid: string, frame: Parameters<ChannelHook['frame']>[1]): void {
    if (frame.kind === 'up_s3') this.told.push(`up_s3 ${frame.up.form}`);
    else if (frame.kind === 'file_req') this.told.push(`file_req ${String(frame.id)}`);
    else this.told.push(frame.kind);
  }
  closed(sid: string): void {
    this.told.push(`closed ${sid}`);
  }
}

describe("the host holds a tab's authentic frame over its kind's rate, never drops it (R20 as amended 2026-12-06; H1)", () => {
  const replays = BUNCHING.streams.flatMap((stream) =>
    stream.kinds
      .filter((kind) => kind === 'file_req')
      .flatMap((kind) => stream.scenarios.map((scenario) => [`${kind}: ${scenario.name}`, kind, scenario] as const)),
  );

  it.each(replays)(
    '%s: every frame is acted on, in order, none dropped and the session open',
    async (_, kind, scenario) => {
      const channels = new OrderedChannels();
      const w = world(channels);
      const tab = await started(w);
      tab.open();
      const start = w.clock.at;
      await scenario.arrivals.reduce<Promise<void>>(async (previous, at, n) => {
        await previous;
        await w.clock.advance(start + at - w.clock.at);
        tab.send(tabFrameOf(kind, n));
      }, Promise.resolve());
      await w.clock.advance(DRAINED_MS);
      expect(channels.told.slice(1)).toEqual(scenario.arrivals.map((__, n) => `${kind} ${String(n + 1)}`));
      expect(w.sessions.counts.size).toBe(0);
      expect(w.sessions.size).toBe(1);
    },
  );

  it('may have holdLimit frames of a kind waiting; the next closes the session as flooded, logged, and acts on no more', async () => {
    const channels = new OrderedChannels();
    const w = world(channels);
    const tab = await started(w);
    tab.open();
    const kind = present(kindOf('file_req'), 'file_req registered');
    // The burst and the receive side's one frame more are acted on at once; holdLimit more wait (150 s at 1 a second).
    const taken = kind.burst + 1;
    const limit = holdLimit(kind, HEARTBEAT_SILENCE_MS);
    expect([taken, limit]).toEqual([2, 152]);
    Array.from({ length: taken + limit }).forEach((__, n) => {
      tab.send(tabFrameOf('file_req', n));
    });
    expect(channels.told.slice(1)).toEqual(['file_req 1', 'file_req 2']);
    expect(w.sessions.size).toBe(1);
    tab.send(tabFrameOf('file_req', taken + limit));
    expect(w.sessions.size).toBe(0);
    expect(
      w.logger.entries.filter((entry) => entry.level !== 'info' || entry.event === 'cloud.session_closed'),
    ).toEqual([
      { level: 'warn', event: 'cloud.frames_flooded', fields: { kind: 'file_req', limit, cal: CAL } },
      {
        level: 'info',
        event: 'cloud.session_closed',
        fields: closedFields(tab.notice.sid, 'flooded', { openMs: 0, lastFrameAgoMs: 0, frames: 156 }),
      },
    ]);
    await w.clock.advance(DRAINED_MS);
    expect(channels.told.slice(1)).toEqual(['file_req 1', 'file_req 2', `closed ${tab.notice.sid}`]);
    expect(HostSessions.byeFor('flooded')).toBeNull();
  });

  it("holds each kind apart: a kind's held frames never hold up another's", async () => {
    const channels = new OrderedChannels();
    const w = world(channels);
    const tab = await started(w);
    tab.open();
    [1, 2, 3, 4].forEach((id) => {
      tab.send({ k: 'ch_action', id, a: 'list' });
    });
    tab.send(tabFrameOf('file_req', 0));
    expect(channels.told.slice(1)).toEqual(['ch_action', 'ch_action', 'ch_action', 'file_req 1']);
    await w.clock.advance(500);
    expect(channels.told.slice(1)).toEqual(['ch_action', 'ch_action', 'ch_action', 'file_req 1', 'ch_action']);
  });

  it('acts on a bye only once every frame held before it has been acted on', async () => {
    const channels = new OrderedChannels();
    const w = world(channels);
    const tab = await started(w);
    tab.open();
    [1, 2, 3, 4, 5].forEach((id) => {
      tab.send({ k: 'ch_action', id, a: 'list' });
    });
    tab.send({ k: 'bye' });
    expect(w.sessions.size).toBe(1);
    await w.clock.advance(500);
    expect(w.sessions.size).toBe(1);
    await w.clock.advance(500);
    expect(w.sessions.size).toBe(0);
    expect(channels.told.slice(1)).toEqual([
      ...Array.from({ length: 5 }, () => 'ch_action'),
      `closed ${tab.notice.sid}`,
    ]);
    expect(w.logger.entries.filter((entry) => entry.event === 'cloud.session_closed').map((e) => e.fields)).toEqual([
      closedFields(tab.notice.sid, 'bye', { ageMs: 1_000, openMs: 1_000, lastFrameAgoMs: 1_000, frames: 7 }),
    ]);
  });
});

describe("A6's remaining clauses (the web plan cloud-connect-sharing R11, R43, R44; the audit of 2026-11-29)", () => {
  const ACTIONS: readonly Record<string, unknown>[] = [
    { a: 'list' },
    { a: 'subscribe', channel: 'chat', details: false },
    { a: 'say', channel: 'chat', text: 'hello' },
    { a: 'answer', channel: 'chat', conversation: 'user-7', text: 'yes' },
    { a: 'stop', channel: 'chat' },
    { a: 'unsubscribe', channel: 'chat' },
  ];

  /** One session's whole life, the same frames whoever's it is, as the channel relay and the tab saw it. */
  async function lifeOf(cal: string): Promise<{ told: string[]; frames: unknown[]; counts: unknown[]; size: number }> {
    const channels = new RecordingChannels();
    const w = world(channels);
    const tab = await started(w, cal);
    tab.open();
    await w.clock.advance(1_000);
    tab.send({ k: 'heartbeat', token: tabToken(w.clock, tab.notice.sid, cal) });
    await w.clock.advance(1_000);
    tab.send({ k: 'ch_ack' });
    await ACTIONS.reduce<Promise<void>>(
      (before, action, index) =>
        before.then(async () => {
          await w.clock.advance(1_000);
          tab.send({ k: 'ch_action', id: index + 1, ...action });
        }),
      Promise.resolve(),
    );
    const frames = tab.frames().map((frame) => frame['k']);
    tab.send({ k: 'bye' });
    return {
      told: channels.told.map((each) => each.replace(tab.notice.sid, 'S')),
      frames,
      counts: [...w.sessions.counts],
      size: w.sessions.size,
    };
  }

  it("acts on an operator's open, heartbeat, ch_ack, each of the six actions and bye as on an owner's (R11)", async () => {
    const owner = await lifeOf(CAL);
    expect(owner).toEqual({
      told: ['opened S', 'frame S ch_ack', ...ACTIONS.map(() => 'frame S ch_action'), 'closed S'],
      frames: ['caps', 'heartbeat_ack'],
      counts: [],
      size: 0,
    });
    expect(await lifeOf(CAL2)).toEqual(owner);
  });

  it('closes, at a renewal, the sessions of a cal that has left the list, and marks it (R11, R44)', async () => {
    const w = world();
    await started(w, CAL);
    await started(w, CAL2);
    w.renewGrants = [];
    await w.clock.advance(1_000);
    await w.sessions.ring(ring(CAL3).ring);
    expect(w.sessions.size).toBe(1);
    expect(w.logger.entries.map((each) => each.fields['reason'])).toContain('revoked');
    await w.clock.advance(1_000);
    await w.sessions.ring(ring(CAL2, nextSid(), 'operator', Math.floor(w.clock.now() / 1000) + 30).ring);
    expect(w.sessions.counts.get('cal-ended')).toBe(1);
  });

  it('after a session closed at a renewal, a ring signed at or before it is dropped even once the list names the cal again; one after, acted on (R44)', async () => {
    const w = world();
    await started(w, CAL2);
    w.renewGrants = [];
    await w.clock.advance(1_000);
    const closedAt = Math.floor(w.clock.now() / 1000);
    await w.sessions.ring(ring(CAL3).ring);
    expect(w.sessions.size).toBe(0);
    // The list names the cal again: an answer asked for after the closure clears the mark.
    w.renewGrants = [{ cal: CAL2, role: 'operator', userName: 'bea' }];
    await w.clock.advance(1_000);
    await w.sessions.ring(ring(CAL2, nextSid(), 'operator', closedAt - 5 + 30).ring);
    await w.sessions.ring(ring(CAL2, nextSid(), 'operator', closedAt + 30).ring);
    expect(w.sessions.counts.get('before-end')).toBe(2);
    expect(w.sessions.size).toBe(0);
    await w.sessions.ring(ring(CAL2, nextSid(), 'operator', Math.floor(w.clock.now() / 1000) + 30).ring);
    expect(w.sessions.size).toBe(1);
  });
});

describe("Cloud Connect 6's inference sessions (R34, R36, R38, R39; A18)", () => {
  const ID = '0123456789abcdef';
  const ITEM = { id: ID, n: 0, head: { status: 200, stream: true }, text: 'data: {}\n\n' };

  function hook(on = true): InferenceHook & {
    readonly events: string[];
    readonly sessions: InferenceSession[];
    on: boolean;
  } {
    const events: string[] = [];
    const sessions: InferenceSession[] = [];
    const h = {
      events,
      sessions,
      on,
      state: () => ({ on: h.on, models: ['m-1', 'm-2'], max: 2 }),
      opened: (session: InferenceSession) => {
        sessions.push(session);
        events.push(`opened ${session.sid}`);
      },
      frame: (sid: string, frame: { readonly kind: string }) => {
        events.push(`frame ${sid} ${frame.kind}`);
      },
      closed: (sid: string) => {
        events.push(`closed ${sid}`);
      },
    };
    return h;
  }

  it('answers the open of a ring signed with spur with inf_state alone: no caps, no sample; tells the hook (R36)', async () => {
    const h = hook();
    const w = world(undefined, h);
    w.telemetry = true;
    const tab = await started(w, CAL, 'inference');
    tab.open();
    expect(tab.frames()).toEqual([{ k: 'inf_state', on: true, models: ['m-1', 'm-2'], max: 2 }]);
    expect(h.events).toEqual([`opened ${tab.notice.sid}`]);
    await w.clock.advance(SAMPLE_EVERY_MS * 2);
    expect(w.calls).not.toContain('sample');
    tab.send({ k: 'inf_cancel', id: ID });
    expect(h.events.at(-1)).toBe(`frame ${tab.notice.sid} inf_cancel`);
    tab.send({ k: 'heartbeat', token: tabToken(w.clock, tab.notice.sid, tab.notice.cal) });
    expect(tab.frames().at(-1)).toEqual({ k: 'heartbeat_ack' });
    expect(h.sessions[0]?.send({ kind: 'inf_out', items: [ITEM] })).toBe(true);
    expect(tab.frames().at(-1)).toEqual({ k: 'inf_out', items: [ITEM] });
  });

  it('never lets the client choose the purpose: an open naming one is refused, and a plain ring is a console session (R34)', async () => {
    const h = hook();
    const w = world(undefined, h);
    const named = await started(w);
    named.open({ purpose: 'inference' });
    expect(named.frames()).toEqual([]);
    expect(w.sessions.counts.get('bad-frame')).toBe(1);
    const plain = await started(w);
    plain.open();
    expect(plain.frames()[0]?.['k']).toBe('caps');
    plain.send({ k: 'inf_req', id: ID, op: 'models', parts: 1, data: '' });
    expect(w.sessions.counts.get('bad-frame')).toBe(2);
    expect(h.events).toEqual([]);
  });

  it('drops an inference frame before the open is accepted (R36)', async () => {
    const h = hook();
    const w = world(undefined, h);
    const tab = await started(w, CAL, 'inference');
    tab.send({ k: 'inf_cancel', id: ID });
    expect(w.sessions.counts.get('before-open')).toBe(1);
    expect(h.events).toEqual([]);
  });

  it('with inference off says so and closes the session 5 s later, telling the hook nothing (R38)', async () => {
    const h = hook(false);
    const w = world(undefined, h);
    const tab = await started(w, CAL, 'inference');
    tab.open();
    expect(tab.frames()).toEqual([{ k: 'inf_state', on: false, models: ['m-1', 'm-2'], max: 2 }]);
    tab.send({ k: 'inf_cancel', id: ID });
    expect(w.sessions.counts.get('bad-frame')).toBe(1);
    await w.clock.advance(INFERENCE_OFF_CLOSE_MS - 1);
    expect(w.sessions.size).toBe(1);
    await w.clock.advance(1);
    expect(w.sessions.size).toBe(0);
    expect(h.events).toEqual([]);
    expect(w.logger.entries.at(-1)?.fields).toEqual(
      closedFields(tab.notice.sid, 'inference-off', {
        ageMs: INFERENCE_OFF_CLOSE_MS,
        openMs: INFERENCE_OFF_CLOSE_MS,
        lastFrameAgoMs: INFERENCE_OFF_CLOSE_MS,
        frames: 2,
      }),
    );
  });

  it('with no inference relay in the daemon answers off the same way (R38)', async () => {
    const w = world();
    const tab = await started(w, CAL, 'inference');
    tab.open();
    expect(tab.frames()).toEqual([{ k: 'inf_state', on: false, models: [], max: 0 }]);
    await w.clock.advance(INFERENCE_OFF_CLOSE_MS);
    expect(w.sessions.size).toBe(0);
  });

  it("answers an operator's inference session off: only the owner uses the models (R36)", async () => {
    const h = hook();
    const w = world(undefined, h);
    const tab = await started(w, CAL2, 'inference');
    tab.open();
    expect(tab.frames()).toEqual([{ k: 'inf_state', on: false, models: [], max: 0 }]);
    expect(h.events).toEqual([]);
  });

  it('drops an inference kind in a console session and a console kind in an inference session (R36)', async () => {
    const h = hook();
    const channels: ChannelHook = {
      opened: () => undefined,
      heard: () => undefined,
      frame: () => {
        throw new Error('no channel frame may reach the relay');
      },
      closed: () => undefined,
    };
    const w = world(channels, h);
    const consoleTab = await started(w);
    consoleTab.open();
    consoleTab.send({ k: 'inf_cancel', id: ID });
    expect(w.sessions.counts.get('bad-frame')).toBe(1);
    const inferenceTab = await started(w, CAL, 'inference');
    inferenceTab.open();
    inferenceTab.send({ k: 'ch_ack' });
    inferenceTab.send({ k: 'file_req', id: 1, form: 'list', page: 0 });
    expect(w.sessions.counts.get('bad-frame')).toBe(3);
    expect(h.events).toEqual([`opened ${inferenceTab.notice.sid}`]);
  });

  it("an inference session counts toward its caller's four (R39)", async () => {
    const w = world(undefined, hook());
    for (let n = 0; n < MAX_PER_CALLER; n += 1) (await started(w, CAL, 'inference')).open();
    expect(w.sessions.size).toBe(MAX_PER_CALLER);
    const fifth = await started(w, CAL, 'inference');
    expect(fifth.hello('busy')).toEqual({ st: 'busy', verified: true });
    expect(w.sessions.size).toBe(MAX_PER_CALLER);
  });

  it('closeInference closes the inference sessions and tells the hook, leaving a console session open (R38)', async () => {
    const h = hook();
    const w = world(undefined, h);
    const consoleTab = await started(w);
    consoleTab.open();
    const inferenceTab = await started(w, CAL, 'inference');
    inferenceTab.open();
    w.sessions.closeInference();
    expect(w.sessions.size).toBe(1);
    expect(h.events).toEqual([`opened ${inferenceTab.notice.sid}`, `closed ${inferenceTab.notice.sid}`]);
  });
});

describe('each telemetry, ch_list, apps and app_job frame a session is sent is logged with its fields (web stage-e2e R25; A10)', () => {
  /** A channel hook that keeps the session it is given, so the test sends through it as the channel relay does. */
  class KeepingChannels implements ChannelHook {
    session: ChannelSession | undefined;
    opened(session: ChannelSession): void {
      this.session = session;
    }
    heard(): void {
      // Not what this test reads.
    }
    frame(): void {
      // Not what this test reads.
    }
    closed(): void {
      this.session = undefined;
    }
  }

  const sentEvents = (w: World): unknown[] =>
    w.logger.entries.filter((entry) => entry.event === 'cloud.frame_sent').map((entry) => [entry.level, entry.fields]);

  it("logs a telemetry frame's every figure and that it was queued, and no caps or heartbeat_ack", async () => {
    const w = world();
    w.telemetry = true;
    const tab = await started(w);
    tab.open();
    tab.send({ k: 'heartbeat', token: tabToken(w.clock, tab.notice.sid, CAL) });
    await w.clock.advance(FIRST_SAMPLE_AFTER_HELLO_MS);
    expect(tab.frames().map((frame) => frame['k'])).toEqual(['caps', 'heartbeat_ack', 'telemetry']);
    expect(sentEvents(w)).toEqual([
      [
        'info',
        {
          kind: 'telemetry',
          queued: true,
          frame: {
            cpuLoad: 1.5,
            memUsed: 8_000_000_000,
            memTotal: 64_000_000_000,
            diskFree: 100_000_000_000,
            agents: 2,
            models: ['qwen3-8b'],
          },
        },
      ],
    ]);
  });

  it('logs a ch_list, an apps and an app_job frame with exactly the fields sent, and a ch_event not at all', async () => {
    const channels = new KeepingChannels();
    const w = world(channels);
    const tab = await started(w);
    tab.open();
    const session = present(channels.session, 'the opened session');
    const list = {
      mode: 'on',
      channels: [
        {
          name: 'chat',
          agents: [{ handle: 'hewo-1', recipe: 'hello-world', working: true }],
          lastAt: null,
          entry: 'hewo-1',
        },
      ],
    };
    const apps = { apps: [{ id: 'image_generation', name: 'Image Generation', page: 'image-generation' }] };
    const job = { app: 'image_generation', job: '0123456789abcdef', step: 3, total: 3, end: 'failed' };
    expect(session.send({ kind: 'ch_list', body: list })).toBe(true);
    expect(session.send({ kind: 'apps', body: apps })).toBe(true);
    expect(session.send({ kind: 'app_job', body: job })).toBe(true);
    expect(
      session.send({
        kind: 'ch_event',
        body: { channel: 'chat', seq: 0, history: true, part: 1, parts: 1, body: '{"type":"gap"}' },
      }),
    ).toBe(true);
    expect(tab.frames().map((frame) => frame['k'])).toEqual(['caps', 'ch_list', 'apps', 'app_job', 'ch_event']);
    expect(sentEvents(w)).toEqual([
      ['info', { kind: 'ch_list', queued: true, frame: list }],
      ['info', { kind: 'apps', queued: true, frame: apps }],
      ['info', { kind: 'app_job', queued: true, frame: job }],
    ]);
  });

  it('names queued false for a frame its lane would not take', async () => {
    const channels = new KeepingChannels();
    const w = world(channels);
    const tab = await started(w);
    tab.open();
    const session = present(channels.session, 'the opened session');
    w.refuse = true;
    const apps = { apps: [] };
    expect(session.send({ kind: 'apps', body: apps })).toBe(false);
    expect(sentEvents(w)).toEqual([['info', { kind: 'apps', queued: false, frame: apps }]]);
  });
});

describe("frames held across a session's close are never acted on (review 2026-12-06 receivers' hold, M2)", () => {
  /** Ten actions and five reads at one instant: three and two acted on at once, the rest held. */
  function bunch(tab: Tab): void {
    Array.from({ length: 10 }, (__, n) => n + 1).forEach((id) => {
      tab.send({ k: 'ch_action', id, a: 'list' });
    });
    Array.from({ length: 5 }).forEach((__, n) => {
      tab.send(tabFrameOf('file_req', n));
    });
  }

  const closes: readonly [string, string, (w: World, tab: Tab) => Promise<void>][] = [
    [
      'an end naming it',
      CAL,
      (w, tab) => {
        w.sessions.end({ knd: 'end', jti: 'e-held', exp: 0, scp: 'sid', sid: tab.notice.sid });
        return Promise.resolve();
      },
    ],
    [
      'a renewal that no longer lists its cal (revoked)',
      CAL2,
      async (w) => {
        w.renewGrants = [];
        await w.sessions.ring(ring(CAL3).ring);
      },
    ],
    [
      'a newer session of its cal naming it in replaces',
      CAL,
      async (w, tab) => {
        const next = await started(w, CAL);
        next.open({ replaces: tab.notice.sid });
      },
    ],
  ];

  it.each(closes)('after %s', async (_, cal, close) => {
    const channels = new OrderedChannels();
    const w = world(channels);
    const tab = await started(w, cal);
    tab.open();
    bunch(tab);
    expect(channels.told.slice(1)).toEqual(['ch_action', 'ch_action', 'ch_action', 'file_req 1', 'file_req 2']);
    await close(w, tab);
    // A replacing session's own `opened` may follow; every other line is this session's.
    const acted = (): string[] => channels.told.filter((each) => !each.startsWith('opened '));
    const atClose = acted();
    expect(atClose.at(-1)).toBe(`closed ${tab.notice.sid}`);
    expect(atClose.filter((each) => each === 'ch_action').length).toBeLessThan(10);
    await w.clock.advance(DRAINED_MS);
    expect(acted()).toEqual(atClose);
  });
});

describe('frames before the open is accepted are refused on arrival, never held (review L2)', () => {
  it('counts each before-open at once and holds none, and an open after them is acted on alone', async () => {
    const channels = new OrderedChannels();
    const w = world(channels);
    const tab = await started(w);
    Array.from({ length: 6 }, (__, n) => n + 1).forEach((id) => {
      tab.send({ k: 'ch_action', id, a: 'list' });
    });
    expect(w.sessions.counts.get('before-open')).toBe(6);
    tab.open();
    await w.clock.advance(DRAINED_MS);
    expect(channels.told).toEqual([`opened ${tab.notice.sid}`]);
    expect(w.sessions.counts.get('before-open')).toBe(6);
  });
});

describe('a throw acting on a held frame ends the session loudly (review L5)', () => {
  it('logs cloud.frame_failed with the error through the logger and closes frame-failed; nothing after', async () => {
    const told: string[] = [];
    const channels: ChannelHook = {
      opened: () => undefined,
      heard: () => undefined,
      frame: (_sid, frame) => {
        if (frame.kind === 'ch_action' && frame.id === 4) throw new Error('the relay broke');
        told.push(`${frame.kind} ${frame.kind === 'ch_action' ? String(frame.id) : ''}`);
      },
      closed: (sid) => {
        told.push(`closed ${sid}`);
      },
    };
    const w = world(channels);
    const tab = await started(w);
    tab.open();
    [1, 2, 3, 4, 5].forEach((id) => {
      tab.send({ k: 'ch_action', id, a: 'list' });
    });
    await w.clock.advance(DRAINED_MS);
    expect(told).toEqual(['ch_action 1', 'ch_action 2', 'ch_action 3', `closed ${tab.notice.sid}`]);
    expect(w.sessions.size).toBe(0);
    const failed = w.logger.entries.find((entry) => entry.event === 'cloud.frame_failed');
    expect(failed?.level).toBe('error');
    expect(failed?.fields).toMatchObject({ kind: 'ch_action', cal: CAL });
    expect(String((failed?.fields['error'] as Error | undefined)?.message)).toBe('the relay broke');
    expect(w.logger.entries.at(-1)?.fields).toEqual(
      closedFields(tab.notice.sid, 'frame-failed', { ageMs: 500, openMs: 500, lastFrameAgoMs: 500, frames: 6 }),
    );
    expect(HostSessions.byeFor('frame-failed')).toBeNull();
  });
});

describe('an inference request held over its rate keeps its own pieces and cancel behind it (review M1; the real relay)', () => {
  const MODEL = 'm-1';

  /** HostSessions with the real `InferenceRelay` behind it, over the world's clock. */
  function inferenceWorld(behave: (content: string, closed: AbortSignal) => Promise<ChatCall>) {
    const asked: string[] = [];
    // The relay is made before the world that holds it, and reads the world's clock once it is made.
    const made: { world?: World } = {};
    const clock = (): FakeClock => present(made.world, 'the world').clock;
    const relay = new InferenceRelay({
      clock: {
        now: () => clock().now(),
        elapsed: () => clock().elapsed(),
        schedule: (run, ms) => clock().schedule(run, ms),
      },
      every: (ms, tick) => {
        let cancel = (): void => undefined;
        const arm = (): void => {
          cancel = clock().schedule(() => {
            tick();
            arm();
          }, ms);
        };
        arm();
        return () => {
          cancel();
        };
      },
      state: () => ({ on: true, models: [MODEL], max: 4 }),
      call: (_model, body, closed) => {
        const content = (body as { messages: { content: string }[] }).messages[0]?.content ?? '';
        asked.push(content);
        return behave(content, closed);
      },
      bounds: (model) => Promise.resolve({ model, maxTokens: 64, thinking: false }),
      logger: new RecordingLogger(),
    });
    const w = world(undefined, relay);
    made.world = w;
    return { w, asked, relay };
  }

  const answered = (content: string): ChatCall => ({
    response: { ok: true, text: `re ${content}`, toolCalls: [] },
    call: '00f067aa0ba902b7',
    stats: { ttfcMs: 1, chunks: 1, promptTokens: 1, completionTokens: 1, cachedTokens: 0 },
    finishReason: 'stop',
  });

  /** A request's body cut in `pieces` base64 pieces. */
  function pieces(content: string, count: number): string[] {
    const bytes = Buffer.from(JSON.stringify({ model: MODEL, messages: [{ role: 'user', content }] }), 'utf8');
    const size = Math.ceil(bytes.length / count);
    return Array.from({ length: count }, (__, n) => bytes.subarray(n * size, (n + 1) * size).toString('base64'));
  }

  const rid = (n: number): string => n.toString(16).padStart(16, '0');

  /** The items the tab was sent for request `id`. */
  function itemsFor(tab: Tab, id: string): Record<string, unknown>[] {
    return tab
      .frames()
      .filter((frame) => frame['k'] === 'inf_out')
      .flatMap((frame) => frame['items'] as Record<string, unknown>[])
      .filter((item) => item['id'] === id);
  }

  it("four inf_req then D's two inf_part at one instant: every piece in order, D answered 200", async () => {
    const { w, asked } = inferenceWorld((content) => Promise.resolve(answered(content)));
    const tab = await started(w, CAL, 'inference');
    tab.open();
    ['A', 'B', 'C'].forEach((content, n) => {
      tab.send({ k: 'inf_req', id: rid(n + 1), op: 'chat', parts: 1, data: pieces(content, 1)[0] });
    });
    const [first, ...rest] = pieces('D', 3);
    tab.send({ k: 'inf_req', id: rid(4), op: 'chat', parts: 3, data: first });
    rest.forEach((data, n) => {
      tab.send({ k: 'inf_part', id: rid(4), n: n + 1, data });
    });
    await w.clock.advance(2_000);
    expect(asked).toEqual(['A', 'B', 'C', 'D']);
    expect(itemsFor(tab, rid(4)).find((item) => item['head'] !== undefined)?.['head']).toEqual({
      status: 200,
      stream: false,
    });
    expect(itemsFor(tab, rid(4)).at(-1)?.['end']).toBeDefined();
    expect(w.sessions.counts.size).toBe(0);
  });

  it('an inf_cancel behind a held inf_req cancels it: the request is never answered', async () => {
    const { w, asked } = inferenceWorld((content) => Promise.resolve(answered(content)));
    const tab = await started(w, CAL, 'inference');
    tab.open();
    ['A', 'B', 'C', 'D'].forEach((content, n) => {
      tab.send({ k: 'inf_req', id: rid(n + 1), op: 'chat', parts: 1, data: pieces(content, 1)[0] });
    });
    tab.send({ k: 'inf_cancel', id: rid(4) });
    await w.clock.advance(DRAINED_MS);
    expect(asked.slice(0, 3)).toEqual(['A', 'B', 'C']);
    expect(itemsFor(tab, rid(3)).some((item) => item['head'] !== undefined)).toBe(true);
    expect(itemsFor(tab, rid(4)).some((item) => item['head'] !== undefined)).toBe(false);
  });
});

describe("a direct upload's frame from the owner's tab (the web plan direct-uploads.md R3; A2)", () => {
  const head = {
    k: 'up_s3',
    uid: 'u7Kq2Zr9',
    app: 'image-generation',
    name: 'mug.png',
    size: 200_000_000,
    sha256: 'a'.repeat(64),
  };
  const ready = {
    ...head,
    form: 'ready',
    upload: '0123456789abcdef0123456789abcdef',
  };

  it('hands each of its three forms to the channels, and drops and counts each malformed one', async () => {
    const channels = new OrderedChannels();
    const w = world(channels);
    const tab = await started(w);
    tab.open();
    tab.send({ ...head, form: 'check' });
    tab.send(ready);
    await w.clock.advance(DRAINED_MS);
    tab.send({ k: 'up_s3', uid: 'u7Kq2Zr9', form: 'cancel' });
    await w.clock.advance(DRAINED_MS);
    [
      { ...ready, extra: 1 },
      { ...ready, key: Buffer.alloc(32, 0x5a).toString('base64') },
      { ...ready, partBytes: 8_388_608 },
      { ...ready, size: 5_368_709_121 },
      { ...ready, upload: ready.upload.toUpperCase() },
    ].forEach((bad) => {
      tab.send(bad);
    });
    await w.clock.advance(DRAINED_MS);
    expect(channels.told.slice(1)).toEqual(['up_s3 check', 'up_s3 ready', 'up_s3 cancel']);
    expect(w.sessions.counts.get('bad-frame')).toBe(5);
    expect(w.sessions.size).toBe(1);
  });
});
