// The host's sessions (Cloud Connect 2, the web plan's R12, R16, R19, R20, R25, R28, R49, R52; A7's session clauses,
// A8's ring clauses, A9's host half, A10's `end` clause, A11's "no sample with no session", A23's publish clause). The
// test plays the tab: it reads the host's `hello`, checks its signature against the host's identity key, derives the
// same two keys from its own ECDH key and seals its frames on the session's `in`, as the website does.

import { createSign, generateKeyPairSync, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

import { describe, expect, it, vi } from 'vitest';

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
import {
  apiEndBody,
  apiResBody,
  type ApiRequest,
  type ApiSession,
  type ApiSink,
  type CloseReason as ApiCloseReason,
} from '../../src/daemon/cloud/api-frames.js';
import { holdLimit, kindOf, readTabFrame, type FrameKind, type Sample } from '../../src/daemon/cloud/relay-frames.js';
import { KeptFrames } from '../../src/daemon/cloud/relay-kept.js';
import { relayKeys, type Ring } from '../../src/daemon/cloud/relay-notice.js';
import {
  apiCloseReason,
  BYE_SETTLE_MS,
  HEARTBEAT_SILENCE_MS,
  HostSessions,
  keepWaiting,
  MAX_PER_CALLER,
  sessionTag,
  MAX_SESSIONS,
  OPEN_WAIT_MS,
  restoreWaiting,
  RINGS_PER_MINUTE,
  FIRST_FRAME_WAIT_MS,
  HELLO_AGAIN_MS,
  type ChannelHook,
  type ChannelSession,
  INFERENCE_OFF_CLOSE_MS,
  type InferenceHook,
  type InferenceSession,
  type CloseReason,
  type Numbered,
  type SessionsDeps,
  type UsageHook,
} from '../../src/daemon/cloud/relay-sessions.js';
import { PublishScheduler, type Lane, type Outcome } from '../../src/daemon/cloud/relay-socket.js';
import { HostUsage } from '../../src/daemon/cloud/host-usage.js';
import { present } from '../../src/shared/assert-present.js';
import { RecordingLogger } from '../helpers/fakes.js';
import { NO_MEMORY } from '../helpers/fake-memory.js';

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
  through: PublishScheduler | undefined;
}

const SAMPLE: Sample = {
  cpuLoad: 1.5,
  memUsed: 8_000_000_000,
  memTotal: 64_000_000_000,
  diskFree: 100_000_000_000,
  agents: 2,
  models: ['qwen3-8b'],
};

/** The one sampler on a world's clock (fleet-readings R2), unbound: its windows close every 15 s and carry no figure. */
function sampler(clock: FakeClock): HostUsage {
  return new HostUsage({
    ...NO_MEMORY,
    cpus: () => [{ user: 1, nice: 0, sys: 0, idle: 3, irq: 0 }],
    poller: { acquire: () => undefined, release: () => undefined, meanBetween: () => undefined },
    memory: () => Promise.resolve({ usedBytes: 6, totalBytes: 8 }),
    grant: () => Promise.resolve(null),
    clock,
    logger: new RecordingLogger(),
  });
}

/** A world whose sessions are sent one frame a window by the one sampler, started now. */
async function sampled(): Promise<World> {
  const w = world(undefined, undefined, sampler);
  await w.started;
  return w;
}

function world(
  channels?: ChannelHook,
  inference?: InferenceHook,
  usageOf?: UsageHook | ((clock: FakeClock) => HostUsage),
  api?: ApiSink,
): World & { readonly started: Promise<void> } {
  const clock = new FakeClock();
  const made = typeof usageOf === 'function' ? usageOf(clock) : usageOf;
  const usage: UsageHook | undefined = made;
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
    /** The daemon's own publish scheduler, for a test of what its queues do. */
    through: undefined as PublishScheduler | undefined,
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
      const handle = w.through?.add(lane);
      return {
        enqueue: (kind: FrameKind, event: string) => {
          if (w.refuse) return false;
          w.published.push({ channel: lane.channel, kind: kind.kind, event });
          if (handle !== undefined) return handle.enqueue(kind, event);
          // AppSync's answer, at once, where no scheduler of the daemon's own waits for it.
          lane.settled?.([event]);
          return true;
        },
        waiting: (kind) => handle?.waiting(kind) ?? 0,
        remove: () => {
          handle?.remove();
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
    ...(api === undefined ? {} : { api }),
  };
  const sessions = new HostSessions(deps);
  const started = made instanceof HostUsage ? made.start() : Promise.resolve();
  return Object.assign(w, { sessions, started });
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
  it('subscribes once to the session, then publishes one signed hello, that one again at most twice, and nothing more before open (R12)', async () => {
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
    expect(w.published.map((each) => each.kind)).toEqual(['hello', 'hello', 'hello']);
    expect(new Set(w.published.map((each) => each.event)).size).toBe(1);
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

  it("closes at the latest accepted token's expiry, at 150 s without a heartbeat, and on bye", async () => {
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

  it('samples at each window while telemetry is on and a session is open, and never with none open (fleet-readings R8)', async () => {
    const w = await sampled();
    w.telemetry = true;
    await w.clock.advance(60_000);
    expect(w.calls).toEqual([]);
    const tab = await started(w);
    tab.open();
    w.samples = [SAMPLE, undefined, SAMPLE];
    // The first at the wait's end, then one at each close: 75 s (its sample failed, so no frame) and 90 s.
    await w.clock.advance(30_000);
    expect(w.calls).toEqual(['sample', 'sample', 'sample']);
    expect(tab.frames()).toEqual([
      { k: 'caps', telemetry: true, memory: 'vm_stat', unified: true },
      { k: 'telemetry', ...SAMPLE },
      { k: 'telemetry', ...SAMPLE },
    ]);
    tab.send({ k: 'bye' });
    await w.clock.advance(60_000);
    expect(w.calls).toEqual(['sample', 'sample', 'sample', `remove ${tab.outChannel}`]);
  });

  it('sends the first frame FIRST_FRAME_WAIT_MS after the open with no reads, then one at each window close (fleet-readings R8)', async () => {
    const w = await sampled();
    w.telemetry = true;
    w.samples = [SAMPLE, SAMPLE, SAMPLE];
    const tab = await started(w);
    await w.clock.advance(400);
    tab.open();
    await w.clock.advance(FIRST_FRAME_WAIT_MS - 1);
    expect(w.calls).toEqual([]);
    await w.clock.advance(1);
    expect(w.calls).toEqual(['sample']);
    expect(tab.frames()).toEqual([
      { k: 'caps', telemetry: true, memory: 'vm_stat', unified: true },
      { k: 'telemetry', ...SAMPLE },
    ]);
    await w.clock.advance(15_000 - 400 - FIRST_FRAME_WAIT_MS - 1);
    expect(w.calls).toEqual(['sample']);
    await w.clock.advance(1);
    expect(w.calls).toEqual(['sample', 'sample']);
    await w.clock.advance(15_000);
    expect(w.calls).toEqual(['sample', 'sample', 'sample']);
  });

  it("sends the first frame at once at the page's reads, before the wait is over, and none at the wait's end (fleet-readings R8)", async () => {
    const w = world();
    w.telemetry = true;
    const tab = await started(w);
    tab.open();
    await w.clock.advance(400);
    tab.send({ k: 'reads', sample: ['later'] });
    await w.clock.advance(0);
    expect(w.calls).toEqual(['sample']);
    await w.clock.advance(FIRST_FRAME_WAIT_MS);
    expect(w.calls).toEqual(['sample']);
    expect(tab.frames()).toEqual([
      { k: 'caps', telemetry: true, memory: 'vm_stat', unified: true },
      { k: 'telemetry', ...SAMPLE },
    ]);
  });

  it('takes no sample, first or later, with telemetry off', async () => {
    const w = await sampled();
    const tab = await started(w);
    tab.open();
    await w.clock.advance(60_000);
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
    await w.clock.advance(FIRST_FRAME_WAIT_MS);
    expect(w.calls.filter((call) => call === 'sample')).toEqual(['sample']);
    expect(third.frames().map((frame) => frame['k'])).toEqual(['caps', 'telemetry']);
  });

  it("tells the usage hook of a console session's open with its role, reads it for each frame and tells its close; never one unopened (fleet-readings R7)", async () => {
    const told: string[] = [];
    let closeWindow: (() => void) | undefined;
    const usage: UsageHook = {
      opened: (sid, role) => told.push(`opened ${sid} ${role}`),
      reading: (sid) => {
        told.push(`reading ${sid}`);
        return Promise.resolve({ figures: { cpuCores: 2, cpuPercent: 25, gpuPercent: 63 }, start: 0, pending: false });
      },
      lastGrant: () => {
        told.push('lastGrant');
        return null;
      },
      recent: () => {
        told.push('recent');
        return [];
      },
      nextCloseIn: () => {
        told.push('nextCloseIn');
        return 0;
      },
      onWindow: (listener) => {
        told.push('listening');
        closeWindow = () => {
          listener({ start: 0, end: 15_000, point: undefined, kept: false });
        };
        return () => told.push('let go');
      },
      closed: (sid) => told.push(`closed ${sid}`),
      memory: () => Promise.resolve({ pressure: { state: 'unknown' }, readAt: 0 }),
      lastMemory: () => ({ pressure: { state: 'unknown' }, readAt: 0 }),
      onRelease: () => () => undefined,
    };
    const w = world(undefined, undefined, usage);
    w.telemetry = true;
    w.samples = [SAMPLE, SAMPLE];
    const tab = await started(w);
    expect(told).toEqual([]);
    tab.open();
    await w.clock.advance(FIRST_FRAME_WAIT_MS);
    closeWindow?.();
    await w.clock.advance(0);
    const frame = { k: 'telemetry', ...SAMPLE, cpuCores: 2, cpuPercent: 25, gpuPercent: 63 };
    expect(tab.frames()).toEqual([{ k: 'caps', telemetry: true, memory: 'vm_stat', unified: true }, frame, frame]);
    tab.send({ k: 'bye' });
    // One that never opens is never told; an inference session is never told.
    await started(w);
    await w.clock.advance(OPEN_WAIT_MS);
    const inference = await started(w, CAL, 'inference');
    inference.open();
    await w.clock.advance(15_000);
    const sid = tab.notice.sid;
    // Each frame: the reading and the grant it was read under, its point looked up, the grant again before the send,
    // and the next close.
    const frameCalls = [`reading ${sid}`, 'lastGrant', 'recent', 'lastGrant', 'nextCloseIn'];
    // `lastGrant` once at the listening: what the kept frames are judged against from there on (R23).
    expect(told).toEqual([
      `opened ${sid} owner`,
      'listening',
      'lastGrant',
      ...frameCalls,
      ...frameCalls,
      `closed ${sid}`,
      'let go',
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
    await w.clock.advance(FIRST_FRAME_WAIT_MS);
    const sent = tab.frames().filter((frame) => frame['k'] === 'telemetry');
    expect(sent).toEqual([{ k: 'telemetry', ...STAGE_WITHOUT_OTHERS }]);
    expect(Object.keys(sent[0] ?? {}).filter((key) => !OLDER_PAGE_KEYS.includes(key))).toEqual([]);
    expect(w.logger.entries.find((entry) => entry.event === 'cloud.frame_sent')?.fields['frame']).toEqual(
      STAGE_WITHOUT_OTHERS,
    );
  });

  it("sends others at once, in one more frame of the first frame's sample, when the page's reads names them late, an unknown name beside it ignored, then at each window (fleet-readings R8)", async () => {
    const w = await sampled();
    w.telemetry = true;
    w.samples = [STAGE_SAMPLE, STAGE_SAMPLE, STAGE_SAMPLE];
    const tab = await started(w);
    tab.open();
    await w.clock.advance(FIRST_FRAME_WAIT_MS);
    expect(w.calls.filter((call) => call === 'sample')).toHaveLength(1);
    tab.send({ k: 'reads', sample: ['others', 'later'] });
    await w.clock.advance(0);
    expect(w.calls.filter((call) => call === 'sample')).toHaveLength(1);
    expect(tab.frames().filter((frame) => frame['k'] === 'telemetry')).toHaveLength(2);
    await w.clock.advance(15_000 - FIRST_FRAME_WAIT_MS - 1);
    expect(w.calls.filter((call) => call === 'sample')).toHaveLength(1);
    await w.clock.advance(1);
    expect(tab.frames().filter((frame) => frame['k'] === 'telemetry')).toEqual([
      { k: 'telemetry', ...STAGE_WITHOUT_OTHERS },
      { k: 'telemetry', ...STAGE_WITHOUT_OTHERS, others: STAGE_OTHERS },
      { k: 'telemetry', ...STAGE_WITHOUT_OTHERS, others: STAGE_OTHERS },
    ]);
    expect(w.sessions.counts.size).toBe(0);
    expect(w.logger.entries.filter((entry) => entry.event === 'cloud.session_reads')).toEqual([
      {
        level: 'info',
        event: 'cloud.session_reads',
        fields: {
          sample: ['others', 'later'],
          cal: CAL,
          session: sessionTag(tab.notice.sid),
          afterOpenMs: FIRST_FRAME_WAIT_MS,
        },
      },
    ]);
  });

  it('sends a reads before the first frame no extra one: the first goes at it, carrying others (fleet-readings R8)', async () => {
    const w = world();
    w.telemetry = true;
    w.samples = [STAGE_SAMPLE];
    const tab = await started(w);
    tab.open();
    tab.send({ k: 'reads', sample: ['others'] });
    await w.clock.advance(0);
    expect(w.calls.filter((call) => call === 'sample')).toEqual(['sample']);
    await w.clock.advance(FIRST_FRAME_WAIT_MS);
    expect(w.calls.filter((call) => call === 'sample')).toEqual(['sample']);
    expect(tab.frames().filter((frame) => frame['k'] === 'telemetry')).toEqual([{ k: 'telemetry', ...STAGE_SAMPLE }]);
  });

  it('lets the newest reads stand: one without others a minute later stops them', async () => {
    const w = await sampled();
    w.telemetry = true;
    w.samples = Array.from({ length: 5 }, () => STAGE_SAMPLE);
    const tab = await started(w);
    tab.open();
    tab.send({ k: 'reads', sample: ['others'] });
    await w.clock.advance(60_000);
    expect(
      tab
        .frames()
        .filter((frame) => frame['k'] === 'telemetry')
        .at(-1),
    ).toEqual({
      k: 'telemetry',
      ...STAGE_SAMPLE,
    });
    w.samples = [STAGE_SAMPLE];
    tab.send({ k: 'reads', sample: ['later'] });
    await w.clock.advance(15_000);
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
    await w.clock.advance(FIRST_FRAME_WAIT_MS);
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
    await w.clock.advance(FIRST_FRAME_WAIT_MS);
    expect(w.sessions.counts.get(reason)).toBe(1);
    expect(tab.frames().filter((each) => each['k'] === 'telemetry')).toEqual([
      { k: 'telemetry', ...STAGE_WITHOUT_OTHERS },
    ]);
  });

  it("gives the channel relay each session's reads as its role may have them, the newest standing (fleet-readings R15, R16)", async () => {
    const sessions: ChannelSession[] = [];
    const channels: ChannelHook = {
      opened: (session) => sessions.push(session),
      heard: () => undefined,
      frame: () => undefined,
      closed: () => undefined,
    };
    const w = world(channels);
    const owner = await started(w);
    owner.open();
    const operator = await started(w, CAL2);
    operator.open();
    const [ownerSession, operatorSession] = sessions;
    expect([...(ownerSession?.reads() ?? ['none'])]).toEqual([]);
    owner.send({ k: 'reads', sample: ['others', 'window', 'later'] });
    expect([...(ownerSession?.reads() ?? [])]).toEqual(['others', 'window']);
    owner.send({ k: 'reads', sample: ['recent'] });
    expect([...(ownerSession?.reads() ?? [])]).toEqual(['recent']);
    operator.send({ k: 'reads', sample: ['recent', 'pressure', 'others', 'settings'] });
    expect([...(operatorSession?.reads() ?? [])]).toEqual(['others', 'pressure']);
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
    await w.clock.advance(FIRST_FRAME_WAIT_MS);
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
    // The heartbeat's proof lives 300 s, the longest, and the open's expires with it: the session is held to it.
    const exp = Math.floor(w.clock.now() / 1_000) + 300;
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
      [
        'cloud.heartbeat_answered',
        { cal: CAL, session: sessionTag(old.notice.sid), n: 1, exp, holdsTo: exp, queued: true, ageMs: 12_000 },
      ],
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
    // A refusal is logged one line a second for a session (M2), so the second is a second later.
    await w.clock.advance(1_000);
    tab.send({ k: 'trace', about: 'other', lines: ['x'] });
    const logged = [
      'left: publish_refused no_answer after 10000 ms',
      `old session sid:${sessionTag(sid)} 21000 ms, last host frame 900 ms`,
      `upper sid:${sessionTag(sid)}; longer sid:${sessionTag(sid + '0')}`,
    ];
    expect(events(w, ['cloud.page_trace', 'cloud.frame_dropped'])).toEqual([
      ['cloud.page_trace', { cal: CAL, session: sessionTag(sid), about: 'left', lines: logged, ageMs: 3_000 }],
      [
        'cloud.frame_dropped',
        { reason: 'bad-frame', kind: null, cal: CAL, session: sessionTag(sid), n: 2, why: 'malformed', skipped: 0 },
      ],
      [
        'cloud.frame_dropped',
        { reason: 'bad-frame', kind: null, cal: CAL, session: sessionTag(sid), n: 3, why: 'malformed', skipped: 0 },
      ],
    ]);
    expect(JSON.stringify(w.logger.entries)).not.toContain(sid);
    expect(tab.frames()).toEqual([{ k: 'caps', telemetry: false, memory: 'vm_stat', unified: true }]);
    expect(w.sessions.size).toBe(1);
  });

  const PUBLISHING = [
    'cloud.hello_published',
    'cloud.publish_failed',
    'cloud.session_published',
    'cloud.session_closed',
  ];

  it("logs the hello's publish, each refused publish, and at its close the session's totals", async () => {
    const w = world();
    const tab = await started(w);
    const lane = present(w.lanes.get(tab.outChannel), "the session's lane");
    const told = { accepted: 1, code: null, attempt: 1, ms: 80, dropped: false };
    // Each answer at its own moment, so no figure can be another's.
    const answer = async (after: number, report: Parameters<NonNullable<Lane['answered']>>[0]): Promise<void> => {
      lane.asked?.();
      await w.clock.advance(after);
      lane.answered?.(report);
    };
    await answer(95, { ...told, kinds: ['hello'] });
    tab.open();
    const refused = { accepted: 0, attempt: 1, dropped: false };
    await answer(30, { ...refused, kinds: ['caps', 'apps'], code: 'throttled', ms: 30 });
    await answer(120, { ...told, kinds: ['caps', 'apps'], accepted: 2, attempt: 2, ms: 120 });
    // AppSync's answer names one of the two: the other was not accepted, and nothing sends it again.
    await answer(10, { ...told, kinds: ['telemetry', 'ch_list'], ms: 10 });
    await answer(5, { kinds: ['ch_list'], accepted: 0, code: 'meter_unavailable', attempt: 6, ms: 5, dropped: true });
    // Two asked and not answered when the session closes.
    lane.asked?.();
    lane.asked?.();
    await w.clock.advance(2_000);
    tab.send({ k: 'bye' });
    const by = { cal: CAL, session: sessionTag(tab.notice.sid) };
    const failed = { ...by, attempt: 1, accepted: 0 };
    expect(events(w, PUBLISHING)).toEqual([
      ['cloud.hello_published', { ...by, attempt: 1, ms: 80, sinceRingMs: 95 }],
      ['cloud.publish_failed', { ...failed, kinds: ['caps', 'apps'], code: 'throttled', ms: 30, dropped: false }],
      [
        'cloud.publish_failed',
        { ...failed, kinds: ['telemetry', 'ch_list'], accepted: 1, code: 'partial', ms: 10, dropped: true },
      ],
      [
        'cloud.publish_failed',
        { ...failed, kinds: ['ch_list'], code: 'meter_unavailable', attempt: 6, ms: 5, dropped: true },
      ],
      // One frame sealed (the caps); hello, caps, apps and one of the two accepted, the last 2,005 ms before the close.
      [
        'cloud.session_published',
        {
          ...by,
          sealed: 1,
          requests: 3,
          accepted: 4,
          refused: 2,
          lost: 2,
          unanswered: 2,
          slowestMs: 120,
          lastAcceptedAgoMs: 2_005,
        },
      ],
      [
        'cloud.session_closed',
        closedFields(tab.notice.sid, 'bye', { ageMs: 2_260, openMs: 2_165, lastFrameAgoMs: 0, frames: 2 }),
      ],
    ]);
    expect(w.logger.entries.filter((entry) => entry.level === 'warn').map((entry) => entry.event)).toEqual(
      Array<string>(3).fill('cloud.publish_failed'),
    );
  });

  it.each([
    ['refused', { accepted: 0, code: 'no_answer', dropped: true }, 'no_answer', { refused: 1, requests: 0 }],
    ['accepted but not named', { accepted: 0, code: null, dropped: false }, 'partial', { refused: 0, requests: 1 }],
  ] as const)(
    "never says a hello %s was published, and the close's totals say none was",
    async (_, ended, code, totals) => {
      const w = world();
      const tab = await started(w);
      const lane = present(w.lanes.get(tab.outChannel), "the session's lane");
      lane.asked?.();
      lane.answered?.({ kinds: ['hello'], attempt: 1, ms: 7, ...ended });
      await w.clock.advance(OPEN_WAIT_MS);
      const by = { cal: CAL, session: sessionTag(tab.notice.sid) };
      const none = { sealed: 0, accepted: 0, lost: 1, unanswered: 0, slowestMs: 7, lastAcceptedAgoMs: null };
      expect(events(w, PUBLISHING)).toEqual([
        ['cloud.publish_failed', { ...by, kinds: ['hello'], accepted: 0, code, attempt: 1, ms: 7, dropped: true }],
        ['cloud.session_published', { ...by, ...none, ...totals }],
        ['cloud.session_closed', closedFields(tab.notice.sid, 'no-open', { ageMs: OPEN_WAIT_MS })],
      ]);
    },
  );

  it("logs a hello's answer that comes after its session closed, which the close's line said was still waited for", async () => {
    const w = world();
    const tab = await started(w);
    const lane = present(w.lanes.get(tab.outChannel), "the session's lane");
    lane.asked?.();
    await w.clock.advance(OPEN_WAIT_MS);
    lane.answered?.({ kinds: ['hello'], accepted: 1, code: null, attempt: 1, ms: OPEN_WAIT_MS, dropped: false });
    const by = { cal: CAL, session: sessionTag(tab.notice.sid) };
    const none = { sealed: 0, requests: 0, accepted: 0, refused: 0, lost: 0, slowestMs: 0, lastAcceptedAgoMs: null };
    expect(events(w, PUBLISHING)).toEqual([
      ['cloud.session_published', { ...by, ...none, unanswered: 1 }],
      ['cloud.session_closed', closedFields(tab.notice.sid, 'no-open', { ageMs: OPEN_WAIT_MS })],
      ['cloud.hello_published', { ...by, attempt: 1, ms: OPEN_WAIT_MS, sinceRingMs: OPEN_WAIT_MS }],
    ]);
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
  readonly counters: number[] = [];
  frame(sid: string, frame: { readonly kind: string }, n: number): void {
    this.told.push(`frame ${sid} ${frame.kind}`);
    this.counters.push(n);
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
    ["the latest accepted token's expiry", (w) => w.clock.advance(30_000)],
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

  it('is told each frame with the counter its page sealed it under, in the order they arrive', async () => {
    const { tab, channels } = await opened();
    tab.send({ k: 'ch_action', id: 2, a: 'subscribe', channel: 'chat', details: true }, 9);
    tab.send({ k: 'ch_action', id: 1, a: 'unsubscribe', channel: 'chat' }, 7);
    expect(channels.counters).toEqual([9, 7]);
  });

  it('acts on an unsubscribe AppSync brings after the bye sealed after it, then closes (the stage run stg-mxstckac-a6c4c4, S21)', async () => {
    const { w, tab, channels } = await opened();
    tab.send({ k: 'ch_action', id: 1, a: 'subscribe', channel: 'chat', details: true }, 8);
    // One publish of n=10 (the unsubscribe), n=12 and n=13 (the bye), the bye arriving first.
    tab.send({ k: 'ch_action', id: 3, a: 'list' }, 12);
    tab.send({ k: 'bye' }, 13);
    tab.send({ k: 'ch_action', id: 2, a: 'unsubscribe', channel: 'chat' }, 10);
    expect(channels.counters).toEqual([8, 12, 10]);
    await w.clock.advance(BYE_SETTLE_MS);
    expect(channels.told.at(-1)).toBe(`closed ${tab.notice.sid}`);
    expect(w.sessions.size).toBe(0);
  });

  // AppSync promises no order: a request whose cancel came first would run with nobody waiting for it, and a picture's
  // read would hold the session's one place against the next.
  const APP = 'image-generation';
  const SHA = 'a'.repeat(64);
  const UPLOAD = { app: APP, name: 'mug.png', size: 9, sha256: SHA };
  it.each([
    ["a picture's read", { k: 'file_req', id: 4, form: 'read' }, { app: APP, sha256: SHA }, { cancel: true }],
    ["an upload's check", { k: 'up_s3', uid: 'u1' }, { form: 'check', ...UPLOAD }, { form: 'cancel' }],
    [
      "an upload's ready",
      { k: 'up_s3', uid: 'u1' },
      { form: 'ready', upload: 'b'.repeat(32), ...UPLOAD },
      { form: 'cancel' },
    ],
  ])(
    'is not told of %s whose cancel came before it, and is of one sent after the cancel',
    async (_name, named, asks, cancels) => {
      const { w, tab, channels } = await opened();
      tab.send({ ...named, ...cancels }, 8);
      tab.send({ ...named, ...asks }, 6);
      expect(channels.counters).toEqual([8]);
      const stale = w.logger.entries.filter((each) => each.event === 'cloud.frame_stale');
      expect(stale).toEqual([
        {
          level: 'info',
          event: 'cloud.frame_stale',
          fields: { cal: CAL, session: sessionTag(tab.notice.sid), kind: named.k, n: 6, newest: 8 },
        },
      ]);
      // Past the kind's rate. A cancel ends its own request alone: one of another, sent later, ends neither.
      await w.clock.advance(30_000);
      const other = 'uid' in named ? { uid: 'u2' } : { id: 5 };
      tab.send({ ...named, ...other, ...cancels }, 14);
      tab.send({ ...named, ...asks }, 10);
      tab.send({ ...named, ...asks }, 7);
      expect(channels.counters).toEqual([8, 14, 10]);
    },
  );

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
      {
        level: 'warn',
        event: 'cloud.frame_dropped',
        fields: {
          reason: 'bad-frame',
          kind: null,
          cal: CAL,
          session: sessionTag(tab.notice.sid),
          n: 5,
          why: 'unknown-kind',
          skipped: 0,
        },
      },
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
    await w.clock.advance(30_000);
    expect(w.calls).not.toContain('sample');
    tab.send({ k: 'inf_cancel', id: ID });
    expect(h.events.at(-1)).toBe(`frame ${tab.notice.sid} inf_cancel`);
    tab.send({ k: 'heartbeat', token: tabToken(w.clock, tab.notice.sid, tab.notice.cal) });
    expect(tab.frames().at(-1)).toEqual({ k: 'heartbeat_ack' });
    expect(h.sessions[0]?.send({ kind: 'inf_out', items: [ITEM] })).toBe(true);
    expect(tab.frames().at(-1)).toEqual({ k: 'inf_out', items: [ITEM] });
  });

  it("tells the hook of a request older than another's cancel: a cancel ends its own alone", async () => {
    const h = hook();
    const w = world(undefined, h);
    const tab = await started(w, CAL, 'inference');
    tab.open();
    tab.send({ k: 'inf_cancel', id: 'f'.repeat(16) }, 9);
    tab.send({ k: 'inf_req', id: ID, op: 'models', parts: 1, data: '' }, 7);
    expect(h.events.at(-1)).toBe(`frame ${tab.notice.sid} inf_req`);
  });

  it('tells the hook nothing of a request whose cancel came before it, nor of its pieces', async () => {
    const h = hook();
    const w = world(undefined, h);
    const tab = await started(w, CAL, 'inference');
    tab.open();
    tab.send({ k: 'inf_cancel', id: ID }, 9);
    tab.send({ k: 'inf_req', id: ID, op: 'models', parts: 2, data: '' }, 7);
    tab.send({ k: 'inf_part', id: ID, n: 1, data: '' }, 8);
    expect(h.events).toEqual([`opened ${tab.notice.sid}`, `frame ${tab.notice.sid} inf_cancel`]);
    const stale = w.logger.entries.filter((each) => each.event === 'cloud.frame_stale');
    expect(stale.map(({ fields }) => [fields['kind'], fields['n'], fields['newest']])).toEqual([
      ['inf_req', 7, 9],
      ['inf_part', 8, 9],
    ]);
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
    await w.clock.advance(FIRST_FRAME_WAIT_MS);
    expect(tab.frames().map((frame) => frame['k'])).toEqual(['caps', 'heartbeat_ack', 'telemetry']);
    expect(sentEvents(w)).toEqual([
      [
        'info',
        {
          session: sessionTag(tab.notice.sid),
          n: 2,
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
    const tag = sessionTag(tab.notice.sid);
    expect(sentEvents(w)).toEqual([
      ['info', { session: tag, n: 1, kind: 'ch_list', queued: true, frame: list }],
      ['info', { session: tag, n: 2, kind: 'apps', queued: true, frame: apps }],
      ['info', { session: tag, n: 3, kind: 'app_job', queued: true, frame: job }],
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
    expect(sentEvents(w)).toEqual([
      ['info', { session: sessionTag(tab.notice.sid), n: 1, kind: 'apps', queued: false, frame: apps }],
    ]);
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

describe('an event lost on the way (the web plan live-resilience R16 to R22; amended 2026-12-11)', () => {
  /** What the daemon published on the session's `out`, whole: the hello and each envelope, with its counter. */
  const sent = (w: World, tab: Tab): { readonly n: number | null; readonly event: string }[] =>
    w.published
      .filter((each) => each.channel === tab.outChannel)
      .map(({ event }) => ({ n: (JSON.parse(event) as { n?: number }).n ?? null, event }));
  const events = (w: World, names: readonly string[]): unknown[] =>
    w.logger.entries.filter((entry) => names.includes(entry.event)).map((entry) => [entry.event, entry.fields]);
  const counters = (w: World, tab: Tab): (number | null)[] => sent(w, tab).map((each) => each.n);
  const by = (tab: Tab): Record<string, unknown> => ({ cal: CAL, session: sessionTag(tab.notice.sid) });

  class Asked implements ChannelHook {
    session: ChannelSession | undefined;
    readonly acted: unknown[] = [];
    opened(session: ChannelSession): void {
      this.session = session;
    }
    heard(): void {
      // Not what these tests read.
    }
    frame(_sid: string, frame: unknown): void {
      this.acted.push(frame);
    }
    closed(): void {
      this.session = undefined;
    }
  }

  /** An open session that has been sent `apps` frames after its caps: counters 0 to `apps`. */
  async function openWith(apps: number, body: object = { apps: [] }): Promise<{ w: World; tab: Tab; hook: Asked }> {
    const hook = new Asked();
    const w = world(hook);
    const tab = await started(w);
    tab.open();
    const session = present(hook.session, 'the opened session');
    for (let each = 0; each < apps; each += 1) session.send({ kind: 'apps', body: { ...body } });
    return { w, tab, hook };
  }

  it('publishes the same hello again 1.5 s after the last, twice at most, while no open has come', async () => {
    const w = world();
    const tab = await started(w);
    await w.clock.advance(HELLO_AGAIN_MS - 1);
    expect(counters(w, tab)).toEqual([null]);
    await w.clock.advance(1);
    expect(counters(w, tab)).toEqual([null, null]);
    await w.clock.advance(OPEN_WAIT_MS - HELLO_AGAIN_MS - 1);
    expect(counters(w, tab)).toEqual([null, null, null]);
    expect(new Set(sent(w, tab).map((each) => each.event)).size).toBe(1);
    expect(events(w, ['cloud.hello_repeated', 'cloud.session_closed'])).toEqual([
      ['cloud.hello_repeated', { ...by(tab), repeat: 1, sinceRingMs: 1_500 }],
      ['cloud.hello_repeated', { ...by(tab), repeat: 2, sinceRingMs: 3_000 }],
    ]);
    // Closed as before at its 15 s, with nothing more said.
    await w.clock.advance(1);
    expect(w.sessions.size).toBe(0);
    await w.clock.advance(60_000);
    expect(counters(w, tab)).toHaveLength(3);
  });

  it('takes an open ten times slower than the slowest measured, 6,250 ms after its hello: two repeats, and the session goes on', async () => {
    const w = world();
    const tab = await started(w);
    await w.clock.advance(6_250);
    tab.open();
    expect(tab.frames().map((frame) => frame['k'])).toEqual(['caps']);
    await w.clock.advance(60_000);
    expect(w.published.filter((each) => each.kind === 'hello')).toHaveLength(3);
    expect(w.sessions.size).toBe(1);
  });

  it('publishes no hello again once anything sealed by its page has come, an open it refuses among them', async () => {
    const refused = world();
    const other = await started(refused);
    other.send({ k: 'open', token: tabToken(refused.clock, 'f'.repeat(32), CAL) });
    expect(refused.sessions.counts.get('bad-token')).toBe(1);
    await refused.clock.advance(OPEN_WAIT_MS - 1);
    expect(counters(refused, other)).toEqual([null]);
  });

  it('publishes no hello again once the open has come', async () => {
    const { w, tab } = await openWith(0);
    await w.clock.advance(60_000);
    expect(counters(w, tab)).toEqual([null, 0]);
  });

  it('publishes a frame the page names again, the same bytes under the same counter, and what came after the last it has', async () => {
    const { w, tab } = await openWith(6);
    const first = sent(w, tab);
    expect(counters(w, tab)).toEqual([null, 0, 1, 2, 3, 4, 5, 6]);
    tab.send({ k: 'again', missing: [0, 3], after: null });
    tab.send({ k: 'again', missing: [2], after: 4 });
    expect(counters(w, tab).slice(first.length)).toEqual([0, 3, 2, 5, 6]);
    // No counter is ever used for a second plaintext, so for a second ciphertext: each repeat is its first, byte for byte.
    const bytes = new Map(first.map((each) => [each.n, each.event]));
    sent(w, tab).forEach((each) => {
      expect(each.event).toBe(bytes.get(each.n));
    });
    // What is sealed next has a counter of its own.
    tab.send({ k: 'heartbeat', token: tabToken(w.clock, tab.notice.sid, CAL) });
    expect(counters(w, tab).at(-1)).toBe(7);
    expect(events(w, ['cloud.frames_repeated', 'cloud.repeat_refused'])).toEqual([
      ['cloud.frames_repeated', { ...by(tab), missing: [0, 3], after: null, repeated: [0, 3], waiting: [] }],
      ['cloud.frames_repeated', { ...by(tab), missing: [2], after: 4, repeated: [2, 5, 6], waiting: [] }],
    ]);
  });

  it('repeats at most five frames for one asking, the named ones first', async () => {
    const { w, tab } = await openWith(9);
    tab.send({ k: 'again', missing: [1, 2], after: 3 });
    expect(counters(w, tab).slice(11)).toEqual([1, 2, 4, 5, 6]);
  });

  it('refuses a counter never sent, logged, and the session goes on', async () => {
    const { w, tab } = await openWith(1);
    tab.send({ k: 'again', missing: [1, 2, 99], after: null });
    expect(counters(w, tab)).toEqual([null, 0, 1, 1]);
    expect(events(w, ['cloud.frames_repeated', 'cloud.repeat_refused'])).toEqual([
      ['cloud.repeat_refused', { ...by(tab), refused: [2, 99], oldest: 0, newest: 1 }],
      ['cloud.frames_repeated', { ...by(tab), missing: [1, 2, 99], after: null, repeated: [1], waiting: [] }],
    ]);
    expect(w.logger.entries.filter((entry) => entry.level === 'warn').map((entry) => entry.event)).toEqual([
      'cloud.repeat_refused',
    ]);
    expect(w.sessions.size).toBe(1);
  });

  it('keeps the last 64 frames: the 64th back is repeated, the 65th refused', async () => {
    const { w, tab } = await openWith(64);
    const before = sent(w, tab).length;
    tab.send({ k: 'again', missing: [0, 1], after: null });
    expect(counters(w, tab).slice(before)).toEqual([1]);
    expect(events(w, ['cloud.repeat_refused'])).toEqual([
      ['cloud.repeat_refused', { ...by(tab), refused: [0], oldest: 1, newest: 64 }],
    ]);
    expect(w.sessions.size).toBe(1);
  });

  it('keeps no more than 1 MiB of frames, the oldest let go first', async () => {
    const hook = new Asked();
    const w = world(hook);
    const tab = await started(w);
    tab.open();
    const channels = Array.from({ length: 100 }, (__, at) => ({
      name: `c${String(at).padEnd(127, 'x')}`.slice(0, 128),
      agents: Array.from({ length: 8 }, (___, n) => ({
        handle: `a-${String(n)}`,
        recipe: 'r'.repeat(60),
        working: false,
      })),
      lastAt: null,
      entry: null,
    }));
    for (let each = 0; each < 20; each += 1) hook.session?.send({ kind: 'ch_list', body: { mode: 'on', channels } });
    const all = sent(w, tab).filter((each) => each.n !== null);
    const size = present(all.at(-1), 'a list').event.length;
    const fit = Math.floor(1_048_576 / size);
    expect(fit).toBeLessThan(20);
    const before = sent(w, tab).length;
    tab.send({ k: 'again', missing: [20 - fit, 21 - fit], after: null });
    expect(counters(w, tab).slice(before)).toEqual([21 - fit]);
    expect(w.sessions.size).toBe(1);
  });

  it('keeps nothing of a closed session, repeats only in the session that asked, and writes no frame in the log', async () => {
    const { w, tab } = await openWith(2);
    const other = await started(w);
    other.open();
    const before = w.published.length;
    other.send({ k: 'again', missing: [2], after: null });
    expect(w.published.slice(before)).toEqual([]);
    tab.send({ k: 'again', missing: [2], after: null });
    expect(w.published.slice(before).map((each) => each.channel)).toEqual([tab.outChannel]);
    tab.send({ k: 'bye' });
    tab.send({ k: 'again', missing: [2], after: null });
    expect(w.published).toHaveLength(before + 1);
    const log = JSON.stringify(w.logger.entries);
    w.published.forEach(({ event }) => {
      const { c, sig } = JSON.parse(event) as { c?: string; sig?: string };
      expect(log).not.toContain((c ?? sig ?? '').slice(0, 24));
    });
  });

  it('lets its frames go as it closes', async () => {
    const clear = vi.spyOn(KeptFrames.prototype, 'clear');
    const { tab } = await openWith(2);
    expect(clear).not.toHaveBeenCalled();
    tab.send({ k: 'bye' });
    expect(clear).toHaveBeenCalledTimes(1);
    clear.mockRestore();
  });

  it('publishes one frame again three times at most, then refuses it, so asking over and over multiplies nothing', async () => {
    const { w, tab } = await openWith(1);
    const before = sent(w, tab).length;
    for (let each = 0; each < 5; each += 1) {
      tab.send({ k: 'again', missing: [1], after: null });
      tab.send({ k: 'again', missing: [], after: 0 });
      await w.clock.advance(10_000);
    }
    expect(counters(w, tab).slice(before)).toEqual([1, 1, 1]);
    expect(events(w, ['cloud.repeat_refused'])).toHaveLength(3);
    expect(w.sessions.size).toBe(1);
  });

  it('keeps no channel frame past the channels turned off, and still the others', async () => {
    const { w, tab, hook } = await openWith(1);
    const session = present(hook.session, 'the session');
    session.send({ kind: 'ch_list', body: { mode: 'on', channels: [] } });
    session.send({ kind: 'ch_reply', body: { id: 1, ok: true } });
    session.send({ kind: 'ch_list', body: { mode: 'off', reason: 'off', channels: [] } });
    const before = sent(w, tab).length;
    tab.send({ k: 'again', missing: [0, 1, 2, 3, 4], after: null });
    expect(counters(w, tab).slice(before)).toEqual([0, 1, 4]);
    expect(events(w, ['cloud.repeat_refused'])).toEqual([
      ['cloud.repeat_refused', { ...by(tab), refused: [2, 3], oldest: 0, newest: 4 }],
    ]);
  });

  it('keeps no api_res or api_end past the channels turned off, so an again naming one publishes nothing (the review of T3, M5)', async () => {
    const { w, tab, hook } = await openWith(1);
    const session = present(hook.session, 'the session');
    const last = (): number => present(sent(w, tab).at(-1)?.n, 'a counter');
    session.send({ kind: 'api_res', body: apiResBody({ id: 'r1', part: 0, parts: 1, status: 200, text: 'x' }) });
    const answer = last();
    session.send({ kind: 'api_end', body: apiEndBody({ id: 'r1', count: 1 }) });
    const end = last();
    session.send({ kind: 'ch_list', body: { mode: 'off', reason: 'off', channels: [] } });
    const off = last();
    const before = sent(w, tab).length;
    tab.send({ k: 'again', missing: [answer, end, off], after: null });
    expect(counters(w, tab).slice(before)).toEqual([off]);
    expect(events(w, ['cloud.repeat_refused'])).toEqual([
      ['cloud.repeat_refused', { ...by(tab), refused: [answer, end], oldest: 0, newest: off }],
    ]);
  });

  it('through the real scheduler, two askings of five that come while a publish is in flight all go, in a queue that never ends the session', async () => {
    const hook = new Asked();
    const w = world(hook);
    const gone: (number | null)[] = [];
    const answers: (() => void)[] = [];
    w.through = new PublishScheduler({
      clock: w.clock,
      random: () => 0,
      publish: (_channel, batch) => {
        gone.push(...batch.map((event) => (JSON.parse(event) as { n?: number }).n ?? null));
        return new Promise<Outcome>((resolve) => {
          answers.push(() => {
            resolve({ ok: true });
          });
        });
      },
    });
    const answered = async (): Promise<void> => {
      for (let each = 0; each < 6; each += 1) {
        answers.shift()?.();
        await w.clock.advance(100);
      }
    };
    const tab = await started(w);
    tab.open();
    await answered();
    const session = present(hook.session, 'the session');
    for (let each = 0; each < 10; each += 1) {
      session.send({ kind: 'apps', body: { apps: [] } });
      await answered();
    }
    gone.length = 0;
    // In flight, unanswered, while both askings come.
    session.send({ kind: 'apps', body: { apps: [] } });
    tab.send({ k: 'again', missing: [1, 2, 3, 4, 5], after: null });
    tab.send({ k: 'again', missing: [6, 7, 8, 9, 10], after: null });
    expect(gone).toEqual([11]);
    await answered();
    expect(gone).toEqual([11, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(w.sessions.size).toBe(1);
  });

  /** The daemon's own scheduler, AppSync's every answer `ms` after the request, what each request carried kept. */
  function slow(w: World, ms: number): { readonly at: number; readonly frames: readonly (number | null)[] }[] {
    const requests: { at: number; frames: (number | null)[] }[] = [];
    w.through = new PublishScheduler({
      clock: w.clock,
      random: () => 0,
      publish: (_channel, batch) => {
        requests.push({
          at: w.clock.elapsed(),
          frames: batch.map((event) => (JSON.parse(event) as { n?: number }).n ?? null),
        });
        return new Promise<Outcome>((resolve) => {
          w.clock.schedule(() => {
            resolve({ ok: true });
          }, ms);
        });
      },
    });
    return requests;
  }

  it('repeats no frame whose publish AppSync has not answered yet: one named meanwhile goes once it has, one that may follow does not', async () => {
    const hook = new Asked();
    const w = world(hook);
    const requests = slow(w, 6_000);
    const tab = await started(w);
    await w.clock.advance(6_000);
    tab.open();
    await w.clock.advance(6_000);
    const session = present(hook.session, 'the session');
    for (let each = 1; each <= 3; each += 1) session.send({ kind: 'apps', body: { apps: [] } });
    // 1 is in flight, 2 and 3 wait behind it: the page saw 2 passed over, and asks what followed 0.
    await w.clock.advance(1_000);
    tab.send({ k: 'again', missing: [1], after: null });
    tab.send({ k: 'again', missing: [], after: 0 });
    expect(requests.map((each) => each.frames)).toEqual([[null], [0], [1]]);
    await w.clock.advance(20_000);
    expect(requests.map((each) => each.frames)).toEqual([[null], [0], [1], [2, 3, 1]]);
    expect(events(w, ['cloud.frames_repeated']).map((each) => (each as [string, unknown])[1])).toEqual([
      { ...by(tab), missing: [1], after: null, repeated: [], waiting: [1] },
      { ...by(tab), missing: [], after: 0, repeated: [], waiting: [] },
    ]);
  });

  it('with every answer and every event 6 s late: one more hello at most while its page opens, no live frame dropped, and no more than 20 requests a second', async () => {
    const LATE_MS = 6_000;
    const hook = new Asked();
    const w = world(hook);
    w.telemetry = true;
    w.samples = Array.from({ length: 100 }, () => SAMPLE);
    const requests = slow(w, LATE_MS);
    const tab = await started(w);
    // The hello takes 6 s to the page and the open 6 s back: inside the 15 s.
    await w.clock.advance(2 * LATE_MS);
    expect(requests).toEqual([
      { at: expect.any(Number) as number, frames: [null] },
      { at: present(requests[0], 'the hello').at + LATE_MS + HELLO_AGAIN_MS, frames: [null] },
    ]);
    tab.open();
    // Two minutes of samples, the page asking what followed the last counter it has as often as it may.
    for (let each = 0; each < 8; each += 1) {
      await w.clock.advance(15_000);
      const heard = requests.filter((one) => one.at + LATE_MS <= w.clock.elapsed()).flatMap((one) => one.frames);
      tab.send({ k: 'again', missing: [], after: Math.max(...heard.map((n) => n ?? -1)) });
      tab.send({ k: 'heartbeat', token: tabToken(w.clock, tab.notice.sid, CAL) });
    }
    await w.clock.advance(30_000);
    const frames = requests.slice(2).flatMap((each) => each.frames);
    const live = [...new Set(frames)].map((n) => n ?? -1);
    // Every counter sealed went, none dropped for a repeat.
    expect(live.toSorted((a, b) => a - b)).toEqual(live.map((_, at) => at));
    expect(present(w.through, 'the scheduler').counts).toEqual({ retried: 0, dropped: 0 });
    expect(frames.length - live.length).toBeLessThanOrEqual(8);
    expect(w.sessions.size).toBe(1);
    const busiest = Math.max(
      ...requests.map(({ at }) => requests.filter((each) => each.at >= at && each.at < at + 1_000).length),
    );
    expect(busiest).toBeLessThanOrEqual(2);
  });

  /** The copies of counter `n` the requests carried. */
  const copies = (requests: readonly { readonly frames: readonly (number | null)[] }[], n: number): number =>
    requests.flatMap((each) => each.frames).filter((each) => each === n).length;

  it('publishes a frame again that its own full queue dropped, once its page names it', async () => {
    const hook = new Asked();
    const w = world(hook);
    const requests = slow(w, 6_000);
    const tab = await started(w);
    await w.clock.advance(6_000);
    tab.open();
    await w.clock.advance(6_000);
    const session = present(hook.session, 'the session');
    // 1 in flight, then seven more: the queue keeps the newest five, so 2 and 3 are dropped.
    for (let each = 1; each <= 8; each += 1) session.send({ kind: 'apps', body: { apps: [] } });
    await w.clock.advance(7_000);
    tab.send({ k: 'again', missing: [2, 3], after: null });
    await w.clock.advance(20_000);
    expect([1, 2, 3, 4, 5, 6, 7, 8].map((n) => copies(requests, n))).toEqual(Array(8).fill(1));
    expect(w.sessions.size).toBe(1);
  });

  it.each([
    // Three tries and, its publish ended well, the one repeat the two askings made; six tries and that one.
    ['refused for now, then tried again', 2, 3 + 1],
    ['refused to the last of its six tries', 6, 6 + 1],
  ])('sends no second copy of a frame whose publish is %s until that has ended', async (_, refusals, total) => {
    const hook = new Asked();
    const w = world(hook);
    const requests: { at: number; frames: (number | null)[] }[] = [];
    let refused = 0;
    w.through = new PublishScheduler({
      clock: w.clock,
      random: () => 1,
      publish: (_channel, batch) => {
        const frames = batch.map((event) => (JSON.parse(event) as { n?: number }).n ?? null);
        const refuse = frames.includes(1) && refused < refusals;
        if (refuse) refused += 1;
        requests.push({ at: w.clock.elapsed(), frames });
        return Promise.resolve<Outcome>(refuse ? { ok: false, code: 'throttled' } : { ok: true });
      },
    });
    const tab = await started(w);
    tab.open();
    await w.clock.advance(100);
    present(hook.session, 'the session').send({ kind: 'apps', body: { apps: [] } });
    const before = requests.length;
    // Named twice between its tries, the frame waits for its own publish to end.
    await w.clock.advance(100);
    tab.send({ k: 'again', missing: [1], after: null });
    tab.send({ k: 'again', missing: [1], after: 0 });
    await w.clock.advance(60_000);
    expect(refused).toBe(refusals);
    expect(copies(requests, 1)).toBe(total);
    // And the repeat is the last of them, after the last try.
    expect(requests.length).toBeGreaterThan(before);
    expect(
      events(w, ['cloud.frames_repeated']).map((each) => (each as [string, { waiting: number[] }])[1].waiting),
    ).toEqual([[1], [1]]);
  });

  it('two askings for a frame while its repeat waits make one repeat', async () => {
    const hook = new Asked();
    const w = world(hook);
    const requests = slow(w, 1_000);
    const tab = await started(w);
    await w.clock.advance(1_000);
    tab.open();
    await w.clock.advance(1_000);
    const session = present(hook.session, 'the session');
    session.send({ kind: 'apps', body: { apps: [] } });
    await w.clock.advance(5_000);
    tab.send({ k: 'again', missing: [1], after: null });
    tab.send({ k: 'again', missing: [1], after: 0 });
    expect(copies(requests, 1)).toBe(2);
    await w.clock.advance(500);
    expect(copies(requests, 1)).toBe(2);
    expect(
      events(w, ['cloud.frames_repeated']).map((each) => (each as [string, { waiting: number[] }])[1].waiting),
    ).toEqual([[], [1]]);
  });

  it('a publish whose answer never comes costs its session nothing: given up at 10 s, its frames go again when named', async () => {
    const hook = new Asked();
    const w = world(hook);
    const requests: { at: number; frames: (number | null)[] }[] = [];
    let lost = 0;
    w.through = new PublishScheduler({
      clock: w.clock,
      random: () => 0,
      publish: (_channel, batch) => {
        const frames = batch.map((event) => (JSON.parse(event) as { n?: number }).n ?? null);
        requests.push({ at: w.clock.elapsed(), frames });
        if (!frames.includes(1) || lost > 0) return Promise.resolve<Outcome>({ ok: true });
        lost += 1;
        // As the connection answers it, 10 s on.
        return new Promise<Outcome>((resolve) => {
          w.clock.schedule(() => {
            resolve({ ok: false, code: 'no_answer' });
          }, 10_000);
        });
      },
    });
    const tab = await started(w);
    tab.open();
    await w.clock.advance(100);
    const session = present(hook.session, 'the session');
    session.send({ kind: 'apps', body: { apps: [] } });
    session.send({ kind: 'apps', body: { apps: [] } });
    await w.clock.advance(5_000);
    tab.send({ k: 'again', missing: [1], after: null });
    expect(copies(requests, 1)).toBe(1);
    await w.clock.advance(5_000);
    expect([copies(requests, 1), copies(requests, 2)]).toEqual([2, 1]);
    tab.send({ k: 'heartbeat', token: tabToken(w.clock, tab.notice.sid, CAL) });
    await w.clock.advance(60_000);
    expect(w.sessions.size).toBe(1);
    expect(events(w, ['cloud.session_publish_stopped', 'cloud.session_closed'])).toEqual([]);
  });

  it('acts on a request sent before its open was, once the open and then its repeat come, and on no third copy', async () => {
    const hook = new Asked();
    const w = world(hook);
    const tab = await started(w);
    const token = tabToken(w.clock, tab.notice.sid, CAL);
    const subscribe = { k: 'ch_action', id: 1, a: 'subscribe', channel: 'chat', details: false };
    const launch = { k: 'app_req', rid: 'r1', op: 'launch', app: 'image-generation' };
    // The open, counter 0, was lost: these come first.
    tab.send(subscribe, 2);
    tab.send(launch, 4);
    expect(hook.acted).toEqual([]);
    expect(w.sessions.counts.get('before-open')).toBe(2);
    tab.send({ k: 'open', token }, 0);
    tab.send(subscribe, 2);
    tab.send(launch, 4);
    tab.send(subscribe, 2);
    tab.send(launch, 4);
    expect(hook.acted.map((frame) => (frame as { kind: string }).kind)).toEqual(['ch_action', 'app_req']);
    expect(w.sessions.counts.get('replayed')).toBe(2);
  });

  it('drops an again before the open, and one over its rate waits its turn, neither closing the session', async () => {
    const w = world();
    const tab = await started(w);
    tab.send({ k: 'again', missing: [0], after: null });
    expect(w.sessions.counts.get('before-open')).toBe(1);
    expect(w.published).toHaveLength(1);
    const open = await openWith(4);
    for (const each of [0, 1, 2, 3, 4]) open.tab.send({ k: 'again', missing: [each], after: null });
    expect(counters(open.w, open.tab).slice(6)).toEqual([0, 1, 2, 3]);
    await open.w.clock.advance(5_000);
    expect(counters(open.w, open.tab).slice(6)).toEqual([0, 1, 2, 3, 4]);
    expect(open.w.sessions.size).toBe(1);
  });

  it.each([
    ['one launch', { k: 'app_req', rid: 'r1', op: 'launch', app: 'image-generation' }],
    [
      'one upload action',
      {
        k: 'up_s3',
        uid: 'u1',
        form: 'ready',
        upload: 'a'.repeat(32),
        app: 'image-generation',
        name: 'a.png',
        size: 9,
        sha256: 'b'.repeat(64),
      },
    ],
    ['one message posted', { k: 'ch_action', id: 4, a: 'say', channel: 'chat', text: 'hello' }],
  ])(
    'acts once, %s, on a request whose first copy comes late, after its repeat, and after its repeat again',
    async (_, frame) => {
      const { w, tab, hook } = await openWith(0);
      // The page's third counter: the same bytes each time, as the page publishes them again.
      tab.send(frame, 2);
      tab.send(frame, 2);
      await w.clock.advance(30_000);
      tab.send(frame, 2);
      expect(hook.acted).toHaveLength(1);
      expect(w.sessions.counts.get('replayed')).toBe(2);
      expect(w.sessions.size).toBe(1);
      // And one that comes after 64 more frames is too old to act on.
      const late = await openWith(0);
      for (let each = 0; each < 65; each += 1) {
        late.tab.send({ k: 'ch_action', id: each, a: 'list' }, 3 + each);
        await late.w.clock.advance(500);
      }
      const acted = late.hook.acted.length;
      late.tab.send(frame, 2);
      expect(late.hook.acted).toHaveLength(acted);
    },
  );

  it('opens on a repeated open whose first was lost, and ignores one whose first came, counting neither against the session', async () => {
    const lost = world();
    const tab = await started(lost);
    await lost.clock.advance(2_000);
    tab.open();
    expect(tab.frames().map((frame) => frame['k'])).toEqual(['caps']);
    const token = tabToken(lost.clock, tab.notice.sid, CAL);
    for (let each = 0; each < 4; each += 1) tab.send({ k: 'open', token }, 0);
    expect(lost.sessions.size).toBe(1);
    expect(tab.frames().map((frame) => frame['k'])).toEqual(['caps']);
    expect(lost.sessions.counts.get('replayed')).toBe(4);
    expect(lost.sessions.counts.get('auth-failed')).toBeUndefined();
  });

  it('goes on past a token it would have expired with, on the repeat of a heartbeat that was lost', async () => {
    const w = world();
    const tab = await started(w);
    tab.send({ k: 'open', token: tabToken(w.clock, tab.notice.sid, CAL, 30) });
    await w.clock.advance(24_000);
    // The heartbeat after the renewal, lost; its same bytes again 3 s later.
    await w.clock.advance(3_000);
    tab.send({ k: 'heartbeat', token: tabToken(w.clock, tab.notice.sid, CAL, 30) });
    await w.clock.advance(20_000);
    expect(w.sessions.size).toBe(1);
  });

  it("keeps a console session's frames alone: an inference session's connector asks for none again", async () => {
    const keep = vi.spyOn(KeptFrames.prototype, 'keep');
    await openWith(1);
    expect(keep.mock.calls.map(([n, kind]) => [n, kind])).toEqual([
      [0, 'caps'],
      [1, 'apps'],
    ]);
    keep.mockClear();
    const w = world();
    const other = await started(w, CAL, 'inference');
    other.open();
    expect(w.published.length).toBeGreaterThan(1);
    expect(keep).not.toHaveBeenCalled();
    keep.mockRestore();
  });
});

/**
 * The channel relay's hook and the API's sink, over one list, so the order the session acts on a mix of frames is one
 * list: the kinds of the `act` group share a bucket and are acted on in the order they came (the Part 2 list S1).
 */
/** Every reason a session closes for (`CloseReason`), each once. */
const ALL_CLOSE_REASONS: readonly CloseReason[] = [
  'bye',
  'heartbeat-silence',
  'token-expired',
  'revoked',
  'end',
  'sharing-off',
  'no-open',
  'auth-failures',
  'replaced',
  'publish-capped',
  'publish-refused',
  'inference-off',
  'flooded',
  'frame-failed',
  'closed',
  'stopping',
];

/** The sessions as the manager holds them, by id: what a close is checked against while it runs. */
function sessionsOf(w: World): ReadonlyMap<string, unknown> {
  return (w.sessions as unknown as { readonly sessions: ReadonlyMap<string, unknown> }).sessions;
}

/** The manager's own close, for a reason whose trigger another test drives: every reason goes through this one step. */
function closeOf(w: World): (session: unknown, reason: CloseReason) => void {
  const inner = w.sessions as unknown as { close(session: unknown, reason: CloseReason): void };
  return (session, reason) => {
    inner.close(session, reason);
  };
}

class Mixed {
  readonly told: string[] = [];
  readonly sessions: ApiSession[] = [];
  readonly requests: ApiRequest[] = [];
  readonly closes: { readonly sid: string; readonly reason: ApiCloseReason }[] = [];
  /** The channel sessions the hook was handed: the way a later task's code sends a session a frame. */
  readonly opens: ChannelSession[] = [];
  readonly channels: ChannelHook = {
    opened: (session) => {
      this.opens.push(session);
    },
    heard: () => {
      this.told.push('heard');
    },
    frame: (_sid, frame) => {
      this.told.push(frame.kind === 'ch_action' ? `ch_action ${String(frame.id)}` : frame.kind);
    },
    closed: () => undefined,
  };
  readonly api: ApiSink = {
    request: (session, frame) => {
      this.told.push(`api_req ${frame.id}`);
      this.sessions.push(session);
      this.requests.push(frame);
    },
    cancel: (_sid, id) => {
      this.told.push(`api_cancel ${id}`);
    },
    closed: (sid, reason) => {
      this.closes.push({ sid, reason });
    },
  };

  /** What was acted on, without the channel relay's `heard`. */
  get acted(): string[] {
    return this.told.filter((each) => each !== 'heard');
  }
}

/** The requests of one bucket go at once up to its burst and the receive tolerance. */
const WITHOUT_WAIT = 3;
const HELD_REQUESTS = 300;
const EMPTY_ARRAYS = 10_900;
/** A held request may cost this many times its wire bytes in heap and outside it; parsed, it cost 13 to 21 times. */
const HEAP_FACTOR_ALLOWED = 4;
/** A held request of a size under the pool's 32 KB costs its bytes and little more once its copy has memory of its own. */
const COPY_FACTOR_ALLOWED = 1.5;
const REQUEST_BYTES = 20_000;
const CANCEL_PAD = 200;
const REFUSED_AT_ONCE = 4;
/** A tab token that ends this many seconds after it is made, for a close `expired`. */
const EXPIRING_SECONDS = 20;
const MS_A_SECOND = 1_000;

// The heap after a collection: the test reads what a held frame keeps, so garbage must not count.
setFlagsFromString('--expose-gc');
const collect = runInNewContext('gc') as () => void;
function heap(): number {
  collect();
  collect();
  const { heapUsed, external } = process.memoryUsage();
  return heapUsed + external;
}
const registeredBytes = (kind: string): number => present(kindOf(kind), kind).maxBytes;

describe('what a frame keeps while it waits for its turn (the review of T3, I2)', () => {
  const read = (frame: Record<string, unknown>): Numbered => {
    const plain = Buffer.from(JSON.stringify(frame));
    const done = readTabFrame(plain, 'console');
    if (!done.ok) throw new Error(`the frame was refused: ${done.why}`);
    return { frame: done.frame, n: 7, plain };
  };
  const post = { k: 'api_req', id: 'p1', method: 'POST', target: '/v1/x', body: { a: [1, { b: '😀' }] } };

  it('keeps a request with a body as its id, method and target and a copy of its text, and reads the text again whole', () => {
    const item = read(post);
    const kept = keepWaiting(item);
    expect(kept.frame).toEqual({ kind: 'api_req', request: { id: 'p1', method: 'POST', target: '/v1/x' } });
    expect(kept.n).toBe(7);
    expect(kept.waiting).toBe(true);
    // A copy, so what held it can be let go: the decrypted buffer may be a slice of a larger one.
    expect(kept.plain?.equals(item.plain ?? Buffer.alloc(0))).toBe(true);
    expect(kept.plain).not.toBe(item.plain);
    const back = restoreWaiting(kept, 'console');
    expect(back).toEqual({ frame: item.frame, n: 7 });
    expect(Object.hasOwn(back.frame.kind === 'api_req' ? (back.frame.request.body ?? {}) : {}, 'a')).toBe(true);
  });

  it('keeps any other frame as it is, a request with no body too, and restores what did not wait as it is', () => {
    const get = read({ k: 'api_req', id: 'g1', method: 'GET', target: '/v1/x' });
    const cancel = read({ k: 'api_cancel', id: 'g1' });
    const action = read({ k: 'ch_action', id: 1, a: 'list' });
    [get, cancel, action].forEach((item) => {
      expect(keepWaiting(item)).toEqual({ frame: item.frame, n: 7 });
      expect(restoreWaiting(keepWaiting(item), 'console')).toEqual({ frame: item.frame, n: 7 });
    });
  });

  it('throws when the kept text no longer reads as the request it was: a defect, never a request made of nothing', () => {
    const kept = keepWaiting(read(post));
    expect(() => restoreWaiting({ ...kept, plain: Buffer.from('{"k":"nonsense"}') }, 'console')).toThrow(
      'a request that waited could not be read again',
    );
    expect(() => restoreWaiting({ ...kept, plain: Buffer.from('{"k":"api_cancel","id":"p1"}') }, 'console')).toThrow(
      'a request that waited could not be read again',
    );
    const without: Numbered = { frame: kept.frame, n: kept.n, waiting: true };
    expect(() => restoreWaiting(without, 'console')).toThrow('a request that waited could not be read again');
  });
});

describe("an application's own API frames on a session (the Part 2 list S1, S-a)", () => {
  async function opened(cal = CAL): Promise<{ w: World; tab: Tab; mixed: Mixed }> {
    const mixed = new Mixed();
    const w = world(mixed.channels, undefined, undefined, mixed.api);
    const tab = await started(w, cal);
    tab.open();
    // The open is heard too: what the tests read starts after it.
    mixed.told.splice(0);
    return { w, tab, mixed };
  }
  const REQ = { k: 'api_req', id: 'r1', method: 'POST', target: '/v1/apps/notes/api/notes', body: { a: 1 } };

  it('tells the sink each request with the session as it is, each cancel by its id, and the close with its reason', async () => {
    const { w, tab, mixed } = await opened();
    tab.send(REQ);
    tab.send({ k: 'api_cancel', id: 'r1' });
    expect(mixed.acted).toEqual(['api_req r1', 'api_cancel r1']);
    expect(mixed.sessions).toEqual([{ sid: tab.notice.sid, role: 'owner', cal: CAL }]);
    expect(mixed.requests).toEqual([{ id: 'r1', method: 'POST', target: '/v1/apps/notes/api/notes', body: { a: 1 } }]);
    tab.send({ k: 'bye' });
    expect(mixed.closes).toEqual([{ sid: tab.notice.sid, reason: 'bye' }]);
    expect(w.sessions.size).toBe(0);
  });

  it('says a frame was heard before it acts on it, as the channel relay does for its own kinds (R33)', async () => {
    const { tab, mixed } = await opened();
    tab.send(REQ);
    expect(mixed.told).toEqual(['heard', 'api_req r1']);
  });

  it("opens the frames to an operator's session too, and tells the sink its role", async () => {
    const { tab, mixed } = await opened(CAL2);
    tab.send({ k: 'api_req', id: 'o1', method: 'GET', target: '/v1/apps/notes/api/notes' });
    expect(mixed.acted).toEqual(['api_req o1']);
    expect(mixed.sessions).toEqual([{ sid: tab.notice.sid, role: 'operator', cal: CAL2 }]);
  });

  it('tells the sink of a close however the session ends, and of none before it opened', async () => {
    const mixed = new Mixed();
    const w = world(mixed.channels, undefined, undefined, mixed.api);
    await started(w);
    await w.clock.advance(OPEN_WAIT_MS);
    expect(w.sessions.size).toBe(0);
    expect(mixed.closes).toEqual([]);
    const tab = await started(w);
    tab.open();
    await w.clock.advance(HEARTBEAT_SILENCE_MS);
    expect(mixed.closes).toEqual([{ sid: tab.notice.sid, reason: 'silence' }]);
  });

  it('tells the sink one of five reasons for each close the sessions can make, a session ended from outside apart from a tab that went (the Part 2 list O15): bye, silence, expired, sharing-off, and a stop as bye', async () => {
    const mixed = new Mixed();
    const w = world(mixed.channels, undefined, undefined, mixed.api);
    const leaving = await started(w);
    leaving.open();
    leaving.send({ k: 'bye' });
    const silent = await started(w);
    silent.open();
    await w.clock.advance(HEARTBEAT_SILENCE_MS);
    const expiring = await started(w);
    expiring.send({ k: 'open', token: tabToken(w.clock, expiring.notice.sid, CAL, 20) });
    await w.clock.advance(20_000);
    const shared = await started(w, CAL2);
    shared.open();
    w.sharing = false;
    w.sessions.closeShared();
    const stopped = await started(w);
    stopped.open();
    w.sessions.closeAll('stopping');
    expect(mixed.closes).toEqual([
      { sid: leaving.notice.sid, reason: 'bye' },
      { sid: silent.notice.sid, reason: 'silence' },
      { sid: expiring.notice.sid, reason: 'expired' },
      { sid: shared.notice.sid, reason: 'sharing-off' },
      { sid: stopped.notice.sid, reason: 'bye' },
    ]);
  });

  it('tells the sink of every close while the session still holds its place, so its keys end before another session can take it (R131): bye, silence, expiry, an end, a renewal that no longer grants, sharing off, a stop', async () => {
    const mixed = new Mixed();
    const box: { w?: World } = {};
    const sizes: number[] = [];
    const api: ApiSink = {
      ...mixed.api,
      closed: (sid, reason) => {
        sizes.push(present(box.w, 'the world').sessions.size);
        mixed.api.closed(sid, reason);
      },
    };
    const w = world(mixed.channels, undefined, undefined, api);
    box.w = w;
    const open = async (cal = CAL): Promise<Tab> => {
      const tab = await started(w, cal);
      tab.open();
      return tab;
    };
    const tabs: Tab[] = [];
    tabs.push(await open());
    present(tabs[0], 'the tab').send({ k: 'bye' });
    tabs.push(await open());
    await w.clock.advance(HEARTBEAT_SILENCE_MS);
    const expiring = await started(w);
    expiring.send({ k: 'open', token: tabToken(w.clock, expiring.notice.sid, CAL, EXPIRING_SECONDS) });
    await w.clock.advance(EXPIRING_SECONDS * MS_A_SECOND);
    tabs.push(expiring);
    const ended = await open();
    w.sessions.end({ knd: 'end', jti: 'r131-end', exp: 0, scp: 'sid', sid: ended.notice.sid });
    tabs.push(ended);
    const revoked = await open(CAL2);
    w.grants = [{ cal: CAL3, role: 'operator', userName: 'cy' }];
    w.sessions.renewed(w.clock.now() + 1);
    tabs.push(revoked);
    const shared = await open(CAL3);
    w.sharing = false;
    w.sessions.closeShared();
    tabs.push(shared);
    tabs.push(await open());
    w.sessions.closeAll('stopping');
    expect(mixed.closes.map((each) => each.reason)).toEqual([
      'bye',
      'silence',
      'expired',
      'revoked',
      'revoked',
      'sharing-off',
      'bye',
    ]);
    expect(mixed.closes.map((each) => each.sid)).toEqual(tabs.map((each) => each.notice.sid));
    // Each close told while its own session was still counted: the one open, never a place already free.
    expect(sizes).toEqual([1, 1, 1, 1, 1, 1, 1]);
    expect(w.sessions.size).toBe(0);
  });

  it('tells the sink of an open console session closed for each of the sixteen reasons, while it still holds its place (R131, R237)', async () => {
    const told = await Promise.all(
      ALL_CLOSE_REASONS.map(async (reason) => {
        const mixed = new Mixed();
        const box: { w?: World } = {};
        const held: boolean[] = [];
        const w = world(mixed.channels, undefined, undefined, {
          ...mixed.api,
          closed: (sid, why) => {
            held.push(sessionsOf(present(box.w, 'the world')).has(sid));
            mixed.api.closed(sid, why);
          },
        });
        box.w = w;
        const tab = await started(w);
        tab.open();
        const inner = sessionsOf(w);
        closeOf(w)(present(inner.get(tab.notice.sid), 'the open session'), reason);
        return { reason, closes: mixed.closes, held, size: w.sessions.size };
      }),
    );
    expect(told).toEqual(
      ALL_CLOSE_REASONS.map((reason) => ({
        reason,
        closes: [{ sid: expect.any(String) as unknown, reason: apiCloseReason(reason) }],
        held: [true],
        size: 0,
      })),
    );
  });

  it('tells the sink of a session another open replaced, before the new one is let in; and of none never opened (R131, R237)', async () => {
    const mixed = new Mixed();
    const box: { w?: World } = {};
    const listed: string[][] = [];
    const w = world(mixed.channels, undefined, undefined, {
      ...mixed.api,
      closed: (sid, why) => {
        listed.push([...sessionsOf(present(box.w, 'the world')).keys()].filter((each) => each === sid));
        mixed.api.closed(sid, why);
      },
    });
    box.w = w;
    const earlier = await started(w, CAL);
    earlier.open();
    const next = await started(w, CAL);
    next.open({ replaces: earlier.notice.sid });
    expect(mixed.closes).toEqual([{ sid: earlier.notice.sid, reason: 'bye' }]);
    expect(listed).toEqual([[earlier.notice.sid]]);
    // A session that never opened made no call, so there is nothing of it to end: the sink is not told.
    await started(w, CAL2);
    await w.clock.advance(OPEN_WAIT_MS);
    expect(mixed.closes).toHaveLength(1);
  });

  it("maps every close reason of a session to one of the sink's five, a session ended from outside (a renewal, an end notice) to revoked and sharing off to sharing-off, no other close to either, none saying whose access is gone (I5)", () => {
    const expected: Readonly<Record<CloseReason, ApiCloseReason>> = {
      bye: 'bye',
      'heartbeat-silence': 'silence',
      'token-expired': 'expired',
      revoked: 'revoked',
      end: 'revoked',
      'sharing-off': 'sharing-off',
      'no-open': 'bye',
      'auth-failures': 'bye',
      replaced: 'bye',
      'publish-capped': 'bye',
      'publish-refused': 'bye',
      'inference-off': 'bye',
      flooded: 'bye',
      'frame-failed': 'bye',
      closed: 'bye',
      stopping: 'bye',
    };
    expect(
      Object.fromEntries(Object.keys(expected).map((reason) => [reason, apiCloseReason(reason as CloseReason)])),
    ).toEqual(expected);
    expect(
      Object.entries(expected)
        .filter(([, told]) => told === 'revoked' || told === 'sharing-off')
        .map(([reason]) => reason),
    ).toEqual(['revoked', 'end', 'sharing-off']);
  });

  it('hands a request that waited for its turn on whole, its body as it came, one with a key named __proto__ too (I2)', async () => {
    const { w, tab, mixed } = await opened();
    const bodies: Record<string, unknown>[] = [
      { n: 1, tags: ['a', { b: [] }], s: 'é😀' },
      JSON.parse('{"__proto__":{"x":1},"constructor":2}') as Record<string, unknown>,
      {},
      { deep: { a: [1.5, null, true] } },
      { n: 5 },
      { n: 6 },
    ];
    bodies.forEach((body, n) => {
      tab.send({ k: 'api_req', id: `w${String(n)}`, method: n % 2 === 0 ? 'POST' : 'PATCH', target: '/v1/x', body });
    });
    expect(mixed.requests).toHaveLength(WITHOUT_WAIT);
    await w.clock.advance(60_000);
    expect(mixed.requests.map((each) => each.id)).toEqual(bodies.map((_, n) => `w${String(n)}`));
    expect(mixed.requests.map((each) => each.body)).toEqual(bodies);
    const proto = mixed.requests[1]?.body;
    expect(Object.hasOwn(proto ?? {}, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(proto) as unknown).toBe(Object.prototype);
    expect(mixed.requests.map((each) => each.method)).toEqual(['POST', 'PATCH', 'POST', 'PATCH', 'POST', 'PATCH']);
    expect(w.sessions.size).toBe(1);
  });

  it('holds a request that waits as its text and not as the objects it parses to: 300 bodies of 10,900 empty arrays cost about their bytes (I2)', async () => {
    const { tab, mixed } = await opened();
    const body = { a: Array.from({ length: EMPTY_ARRAYS }, () => []) };
    const frame = { k: 'api_req', id: 'h0', method: 'POST', target: '/v1/x', body };
    const wire = Buffer.byteLength(JSON.stringify(frame));
    expect(wire).toBeLessThanOrEqual(registeredBytes('api_req'));
    const before = heap();
    const held = Array.from({ length: HELD_REQUESTS }, (_, n) => n);
    held.forEach((n) => {
      tab.send({ ...frame, id: `h${String(n)}` });
    });
    const after = heap();
    // Past the bucket's three at once, the rest wait: nothing was handed on but those.
    expect(mixed.requests).toHaveLength(WITHOUT_WAIT);
    // What each waiting frame costs is its text: the parsed arrays cost 13 to 21 times it (about 426 KB for 32 KB).
    const perFrame = (after - before) / HELD_REQUESTS;
    expect(perFrame).toBeLessThan(wire * HEAP_FACTOR_ALLOWED);
  });

  it('holds 300 requests of about 20 KB of text each at under 1.5 times their bytes, through the real receive path (M8)', async () => {
    const { tab, mixed } = await opened();
    const frame = { k: 'api_req', id: 'h0', method: 'POST', target: '/v1/x' };
    const body = { a: 'x'.repeat(REQUEST_BYTES - Buffer.byteLength(JSON.stringify({ ...frame, body: { a: '' } }))) };
    const wire = Buffer.byteLength(JSON.stringify({ ...frame, body }));
    expect(wire).toBe(REQUEST_BYTES);
    const before = heap();
    Array.from({ length: HELD_REQUESTS }, (_, n) => n).forEach((n) => {
      tab.send({ ...frame, id: `h${String(n)}`, body });
    });
    const after = heap();
    expect(mixed.requests).toHaveLength(WITHOUT_WAIT);
    // A copy made by `Buffer.from` of under 32 KB pins a block of Node's 64 KB buffer pool among the garbage of the frame it
    // was read from: 3.3 times its bytes at 20 KB. A copy with memory of its own costs 1.05.
    expect((after - before) / HELD_REQUESTS).toBeLessThan(wire * COPY_FACTOR_ALLOWED);
  });

  it('ends the session as failed when the sink throws on a request or a cancel, and says so: a sink must not throw (N2)', async () => {
    const throwing = (on: 'request' | 'cancel'): ApiSink => ({
      request: () => {
        if (on === 'request') throw new Error('the sink broke');
      },
      cancel: () => {
        if (on === 'cancel') throw new Error('the sink broke');
      },
      closed: () => undefined,
    });
    for (const on of ['request', 'cancel'] as const) {
      const w = world(undefined, undefined, undefined, throwing(on));
      const tab = await started(w);
      tab.open();
      if (on === 'request') tab.send({ k: 'api_req', id: 'r1', method: 'GET', target: '/v1/x' });
      else tab.send({ k: 'api_cancel', id: 'r1' });
      expect(w.sessions.size, on).toBe(0);
      const failed = w.logger.entries.find((entry) => entry.event === 'cloud.frame_failed');
      expect(failed?.fields, on).toMatchObject({ kind: on === 'request' ? 'api_req' : 'api_cancel', cal: CAL });
      expect(String((failed?.fields['error'] as Error | undefined)?.message), on).toBe('the sink broke');
    }
  });

  it('drops a request that waits when its cancel arrives, logs it stale, and still hands the cancel on (I6)', async () => {
    const { w, tab, mixed } = await opened();
    ['a1', 'a2', 'a3', 'a4', 'a5'].forEach((id) => {
      tab.send({ k: 'api_req', id, method: 'POST', target: '/v1/x', body: { id } });
    });
    expect(mixed.acted).toEqual(['api_req a1', 'api_req a2', 'api_req a3']);
    tab.send({ k: 'api_cancel', id: 'a4' });
    await w.clock.advance(60_000);
    // Without the removal the sink is told a4 and cancels it a turn later: a call the page cancelled, run.
    expect(mixed.acted).toEqual(['api_req a1', 'api_req a2', 'api_req a3', 'api_req a5', 'api_cancel a4']);
    const stale = w.logger.entries.filter((entry) => entry.event === 'cloud.frame_stale');
    expect(stale).toHaveLength(1);
    expect(stale[0]?.fields).toMatchObject({ cal: CAL, kind: 'api_req' });
    expect(Number(stale[0]?.fields['n'])).toBeLessThan(Number(stale[0]?.fields['newest']));
    expect(w.sessions.size).toBe(1);
  });

  it('drops each waiting copy of one id, and none of another id or a request already handed on (I6)', async () => {
    const { w, tab, mixed } = await opened();
    ['a1', 'a2', 'a3', 'x1', 'x2', 'x1', 'x3'].forEach((id) => {
      tab.send({ k: 'api_req', id, method: 'GET', target: '/v1/x' });
    });
    tab.send({ k: 'api_cancel', id: 'x1' });
    tab.send({ k: 'api_cancel', id: 'a1' });
    await w.clock.advance(60_000);
    expect(mixed.acted).toEqual([
      'api_req a1',
      'api_req a2',
      'api_req a3',
      'api_req x2',
      'api_req x3',
      'api_cancel x1',
      'api_cancel a1',
    ]);
    expect(w.logger.entries.filter((entry) => entry.event === 'cloud.frame_stale')).toHaveLength(2);
  });

  it('keeps a waiting request that was sent after the cancel which named its id: the cancel was for an earlier one (I6)', async () => {
    const { w, tab, mixed } = await opened();
    const first = ['a1', 'a2', 'a3'];
    first.forEach((id, n) => {
      tab.send({ k: 'api_req', id, method: 'GET', target: '/v1/x' }, n + 1);
    });
    // The page sealed the cancel as 5 and the request of the same id, sent again, as 6; AppSync brought 6 first.
    tab.send({ k: 'api_req', id: 'again', method: 'GET', target: '/v1/x' }, 6);
    tab.send({ k: 'api_cancel', id: 'again' }, 5);
    await w.clock.advance(60_000);
    expect(mixed.acted).toEqual(['api_req a1', 'api_req a2', 'api_req a3', 'api_req again', 'api_cancel again']);
    expect(w.logger.entries.filter((entry) => entry.event === 'cloud.frame_stale')).toHaveLength(0);
  });

  it('logs a frame the reader refused with its reason, one line a second for a session, and counts every one (M2)', async () => {
    const { w, tab, mixed } = await opened();
    const other = await started(w, CAL2);
    other.open();
    const refuse = (to: Tab): void => {
      to.send({ k: 'nonsense' });
      to.send({ k: 'api_cancel' });
      to.send({ k: 'api_cancel', id: 'r1', pad: 'x'.repeat(CANCEL_PAD) });
      to.send({ k: 'caps', telemetry: false, memory: 'vm_stat', unified: true });
    };
    const lines = (): unknown[] =>
      w.logger.entries
        .filter((entry) => entry.event === 'cloud.frame_dropped' && entry.fields['reason'] === 'bad-frame')
        .map((entry) => entry.fields);
    refuse(tab);
    expect(w.sessions.counts.get('bad-frame')).toBe(REFUSED_AT_ONCE);
    const first = {
      reason: 'bad-frame',
      kind: null,
      cal: CAL,
      session: sessionTag(tab.notice.sid),
      n: 1,
      why: 'unknown-kind',
      skipped: 0,
    };
    expect(lines()).toEqual([first]);
    // Another session has its own second.
    refuse(other);
    expect(lines()).toEqual([first, { ...first, cal: CAL2, session: sessionTag(other.notice.sid) }]);
    await w.clock.advance(999);
    tab.send({ k: 'api_cancel' });
    expect(lines()).toHaveLength(2);
    await w.clock.advance(1);
    tab.send({ k: 'api_cancel', id: 'r1', pad: 'x'.repeat(CANCEL_PAD) });
    expect(lines().at(-1)).toEqual({ ...first, n: 6, why: 'too-large', skipped: REFUSED_AT_ONCE });
    expect(w.sessions.counts.get('bad-frame')).toBe(2 * REFUSED_AT_ONCE + 2);
    expect(mixed.acted).toEqual([]);
    expect(w.sessions.size).toBe(2);
  });

  it('names the reason of each kind of refusal: unknown kind, wrong direction, too large and malformed (M2)', async () => {
    const { w, tab } = await opened();
    const why: unknown[] = [];
    const frames: Record<string, unknown>[] = [
      { k: 'nonsense' },
      { k: 'caps', telemetry: false, memory: 'vm_stat', unified: true },
      { k: 'api_cancel', id: 'r1', pad: 'x'.repeat(CANCEL_PAD) },
      { k: 'api_cancel' },
    ];
    for (const frame of frames) {
      await w.clock.advance(1_000);
      tab.send(frame);
      why.push(
        w.logger.entries
          .filter((entry) => entry.event === 'cloud.frame_dropped' && entry.fields['reason'] === 'bad-frame')
          .at(-1)?.fields['why'],
      );
    }
    expect(why).toEqual(['unknown-kind', 'wrong-direction', 'too-large', 'malformed']);
  });

  it('tells every hook of a close however another throws, logs each that threw, and still says bye and counts the close (M6)', async () => {
    const told: string[] = [];
    const fails =
      (name: string): (() => void) =>
      () => {
        told.push(name);
        throw new Error(`${name} broke`);
      };
    const channels: ChannelHook = {
      opened: () => undefined,
      heard: () => undefined,
      frame: () => undefined,
      closed: fails('channels'),
    };
    const api: ApiSink = { request: () => undefined, cancel: () => undefined, closed: fails('api') };
    const usage: UsageHook = {
      opened: () => undefined,
      reading: () => Promise.resolve({ figures: {}, pending: false }),
      lastGrant: () => null,
      recent: () => [],
      nextCloseIn: () => 0,
      onWindow: () => () => undefined,
      closed: () => {
        told.push('usage');
      },
      memory: () => Promise.resolve({ pressure: { state: 'unknown' }, readAt: 0 }),
      lastMemory: () => ({ pressure: { state: 'unknown' }, readAt: 0 }),
      onRelease: () => () => undefined,
    };
    const w = world(channels, undefined, usage, api);
    const tab = await started(w, CAL2);
    tab.open();
    w.sharing = false;
    expect(() => {
      w.sessions.closeShared();
    }).not.toThrow();
    // The API's sink first, while the session still holds its place (R131), then the channels' and the usage figures'.
    expect(told).toEqual(['api', 'channels', 'usage']);
    expect(w.sessions.size).toBe(0);
    expect(w.changes.at(-1)).toBe(0);
    expect(tab.frames().at(-1)).toEqual({ k: 'host_bye', why: 'sharing-off' });
    const failed = w.logger.entries.filter((entry) => entry.event === 'cloud.close_hook_failed');
    expect(failed.map((entry) => entry.fields)).toEqual([
      { hook: 'api', cal: CAL2, session: sessionTag(tab.notice.sid), error: 'api broke' },
      { hook: 'channels', cal: CAL2, session: sessionTag(tab.notice.sid), error: 'channels broke' },
    ]);
    expect(w.logger.entries.some((entry) => entry.event === 'cloud.session_closed')).toBe(true);
  });

  it('sends a session an api_res and an api_end through the channel session, sealed as the registered kinds, and throws on a body not of its form', async () => {
    const { w, tab, mixed } = await opened();
    const [session] = mixed.opens;
    if (session === undefined) throw new Error('the channel relay was not told of the session');
    const answer = apiResBody({ id: 'r1', part: 0, parts: 1, status: 200, text: 'hi' });
    expect(session.send({ kind: 'api_res', body: answer })).toBe(true);
    expect(session.send({ kind: 'api_end', body: apiEndBody({ id: 'r1', count: 1 }) })).toBe(true);
    expect(tab.frames().slice(-2)).toEqual([
      { k: 'api_res', id: 'r1', part: 0, parts: 1, status: 200, text: 'hi' },
      { k: 'api_end', id: 'r1', count: 1 },
    ]);
    expect(w.published.slice(-2).map((each) => each.kind)).toEqual(['api_res', 'api_end']);
    expect(() => session.send({ kind: 'api_end', body: { id: 'r1' } })).toThrow('a api_end frame is not of its form');
    expect(() => session.send({ kind: 'api_res', body: { id: 'r1', part: 0 } })).toThrow(
      'a api_res frame is not of its form',
    );
    expect(w.sessions.size).toBe(1);
  });

  it('counts a frame before the open before-open and holds none: the request is never told', async () => {
    const mixed = new Mixed();
    const w = world(mixed.channels, undefined, undefined, mixed.api);
    const tab = await started(w);
    tab.send(REQ);
    tab.send({ k: 'api_cancel', id: 'r1' });
    expect(w.sessions.counts.get('before-open')).toBe(2);
    tab.open();
    await w.clock.advance(DRAINED_MS);
    expect(mixed.acted).toEqual([]);
  });

  it('counts a frame with no sink no-api and goes on: the call is never made, and the session is open', async () => {
    const channels = new OrderedChannels();
    const w = world(channels);
    const tab = await started(w);
    tab.open();
    tab.send(REQ);
    tab.send({ k: 'api_cancel', id: 'r1' });
    expect(w.sessions.counts.get('no-api')).toBe(2);
    expect(channels.told.slice(1)).toEqual([]);
    expect(w.sessions.size).toBe(1);
  });

  it('counts a frame not of its form bad-frame, tells the sink of nothing, and goes on', async () => {
    const { w, tab, mixed } = await opened();
    [
      { ...REQ, method: 'PUT' },
      { ...REQ, target: '/v2/x' },
      { ...REQ, extra: 1 },
      { k: 'api_cancel', id: 'r-1' },
      { k: 'api_cancel' },
    ].forEach((bad) => {
      tab.send(bad);
    });
    expect(w.sessions.counts.get('bad-frame')).toBe(5);
    expect(mixed.acted).toEqual([]);
    expect(w.sessions.size).toBe(1);
  });

  it('shares one bucket with the actions: any mix of them takes the burst and the tolerance, then one every half second, in the order they came', async () => {
    const { w, tab, mixed } = await opened();
    tab.send({ k: 'ch_action', id: 1, a: 'list' });
    tab.send({ k: 'api_req', id: 'a1', method: 'GET', target: '/v1/x' });
    tab.send({ k: 'ch_action', id: 2, a: 'list' });
    tab.send({ k: 'api_req', id: 'a2', method: 'GET', target: '/v1/x' });
    tab.send({ k: 'api_cancel', id: 'a1' });
    tab.send({ k: 'ch_action', id: 3, a: 'list' });
    expect(mixed.acted).toEqual(['ch_action 1', 'api_req a1', 'ch_action 2']);
    await w.clock.advance(499);
    expect(mixed.acted).toHaveLength(3);
    await w.clock.advance(1);
    expect(mixed.acted).toEqual(['ch_action 1', 'api_req a1', 'ch_action 2', 'api_req a2']);
    await w.clock.advance(500);
    expect(mixed.acted.at(-1)).toBe('api_cancel a1');
    await w.clock.advance(500);
    expect(mixed.acted.at(-1)).toBe('ch_action 3');
    expect(mixed.acted).toHaveLength(6);
    expect(w.sessions.counts.size).toBe(0);
  });

  it("holds a kind outside the group apart from it: file_req is never held up by the group's waiting frames", async () => {
    const { tab, mixed } = await opened();
    ['a1', 'a2', 'a3', 'a4'].forEach((id) => {
      tab.send({ k: 'api_req', id, method: 'GET', target: '/v1/x' });
    });
    tab.send({ k: 'file_req', id: 1, form: 'list', page: 0 });
    expect(mixed.acted).toEqual(['api_req a1', 'api_req a2', 'api_req a3', 'file_req']);
  });

  it("bounds the group's frames waiting at one holdLimit across every kind of it: one over closes the session as flooded, logging the kind and the bound", async () => {
    const { w, tab, mixed } = await opened();
    const limit = holdLimit(present(kindOf('api_req'), 'api_req registered'), HEARTBEAT_SILENCE_MS);
    expect(limit).toBe(303);
    const taken = 3;
    // The burst of 2 and the receive side's 1 more go at once; then the bound waits, the three kinds taking turns, no one of
    // them near the bound alone.
    const frames = Array.from({ length: taken + limit }, (__, n): Record<string, unknown> => {
      if (n % 3 === 0) return { k: 'ch_action', id: n + 1, a: 'list' };
      if (n % 3 === 1) return { k: 'api_req', id: `r${String(n)}`, method: 'GET', target: '/v1/x' };
      // A cancel of no request that waits (one that names a waiting request takes it out of the hold: I6).
      return { k: 'api_cancel', id: `c${String(n)}` };
    });
    frames.forEach((frame) => {
      tab.send(frame);
    });
    expect(mixed.acted).toHaveLength(taken);
    expect(w.sessions.size).toBe(1);
    tab.send({ k: 'api_cancel', id: 'oneTooMany' });
    expect(w.sessions.size).toBe(0);
    expect(w.logger.entries.filter((entry) => entry.event === 'cloud.frames_flooded')).toEqual([
      { level: 'warn', event: 'cloud.frames_flooded', fields: { kind: 'api_cancel', limit, cal: CAL } },
    ]);
    // The session's own log says flooded; the sink is told what it can tell apart: a closed tab, the share standing (O15).
    expect(
      w.logger.entries.filter((entry) => entry.event === 'cloud.session_closed').map((each) => each.fields['reason']),
    ).toEqual(['flooded']);
    expect(mixed.closes).toEqual([{ sid: tab.notice.sid, reason: 'bye' }]);
    await w.clock.advance(DRAINED_MS);
    expect(mixed.acted).toHaveLength(taken);
  });

  it('is not told of a request whose cancel came before it, logs it, and is told of one sent after the cancel', async () => {
    const { w, tab, mixed } = await opened();
    tab.send({ k: 'api_cancel', id: 'r1' }, 8);
    tab.send({ ...REQ, id: 'r1' }, 6);
    expect(mixed.acted).toEqual(['api_cancel r1']);
    expect(mixed.requests).toEqual([]);
    const stale = w.logger.entries.filter((each) => each.event === 'cloud.frame_stale');
    expect(stale).toEqual([
      {
        level: 'info',
        event: 'cloud.frame_stale',
        fields: { cal: CAL, session: sessionTag(tab.notice.sid), kind: 'api_req', n: 6, newest: 8 },
      },
    ]);
    // A cancel ends its own request alone: another id's, sent before it too, is told, and so is one sent after it.
    await w.clock.advance(30_000);
    tab.send({ ...REQ, id: 'r2' }, 7);
    tab.send({ ...REQ, id: 'r1' }, 10);
    expect(mixed.requests.map((each) => each.id)).toEqual(['r2', 'r1']);
  });
});
