// The host's sessions (Cloud Connect 2, the web plan's R12, R16, R19, R20, R25, R28, R49, R52; A7's session clauses,
// A8's ring clauses, A9's host half, A10's `end` clause, A11's "no sample with no session", A23's publish clause). The
// test plays the tab: it reads the host's `hello`, checks its signature against the host's identity key, derives the
// same two keys from its own ECDH key and seals its frames on the session's `in`, as the website does.

import { createSign, generateKeyPairSync, verify } from 'node:crypto';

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
import type { FrameKind, Sample } from '../../src/daemon/cloud/relay-frames.js';
import { relayKeys, type Ring } from '../../src/daemon/cloud/relay-notice.js';
import {
  HEARTBEAT_SILENCE_MS,
  HostSessions,
  MAX_PER_CALLER,
  MAX_SESSIONS,
  OPEN_WAIT_MS,
  RINGS_PER_MINUTE,
  SAMPLE_EVERY_MS,
  type SessionsDeps,
} from '../../src/daemon/cloud/relay-sessions.js';
import type { Lane, Outcome } from '../../src/daemon/cloud/relay-socket.js';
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
}

const IDENTITY = generateKeyPairSync('ed25519');
const RSA = generateKeyPairSync('rsa', { modulusLength: 2048 });
const KEYS = relayKeys([{ kid: 'k1', publicKey: RSA.publicKey.export({ type: 'spki', format: 'pem' }).toString() }]);
const ACCT = 'a1'.repeat(20);
const HST = '0f'.repeat(16);
const CAL = 'ca'.repeat(20);
const CAL2 = 'cb'.repeat(20);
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
  grants: { cal: string; role: string; userName: string }[];
  renewGrants: { cal: string; role: string; userName: string }[] | undefined;
  samples: (Sample | undefined)[];
}

const SAMPLE: Sample = {
  cpuLoad: 1.5,
  memUsed: 8_000_000_000,
  memTotal: 64_000_000_000,
  diskFree: 100_000_000_000,
  agents: 2,
  models: ['qwen3-8b'],
};

function world(): World {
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
    grants: [] as { cal: string; role: string; userName: string }[],
    renewGrants: undefined as { cal: string; role: string; userName: string }[] | undefined,
    samples: [SAMPLE] as (Sample | undefined)[],
  };
  const deps: SessionsDeps = {
    clock,
    logger,
    identity: IDENTITY.privateKey,
    newKey: () => newHostSessionKey(),
    own: () => ({ stage: 'beta', acct: ACCT, hst: HST, keys: KEYS, grants: w.grants }),
    hostToken: () => 'host-token',
    subscribe: (channel, onEvent) => {
      w.subscribed.push(channel);
      w.handlers.set(channel, onEvent);
      return Promise.resolve(w.subscribeAnswer);
    },
    unsubscribe: (channel) => {
      w.unsubscribed.push(channel);
    },
    lane: (lane) => {
      w.lanes.set(lane.channel, lane);
      return {
        enqueue: (kind: FrameKind, event: string) => {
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
      if (w.renewGrants !== undefined) w.grants = w.renewGrants;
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
  };
  return Object.assign(w, { sessions: new HostSessions(deps) });
}

let seq = 0;
function nextSid(): string {
  seq += 1;
  return sidOf(seq);
}
function sidOf(n: number): string {
  return n.toString(16).padStart(32, '0');
}

function ring(cal = CAL, sid = nextSid(), srol = 'owner'): { ring: Ring; tab: HostSessionKey } {
  const tab = newHostSessionKey();
  return {
    ring: { knd: 'ring', jti: `j${sid}`, sid, cal, srol, tpk: tab.publicKey, exp: 0 },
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
      role: 'owner',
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

async function started(w: World, cal = CAL): Promise<Tab> {
  const { ring: notice, tab } = ring(cal);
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
      fields: { reason: 'no-open', open: 0 },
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

  it('drops a repeated jti, a repeated sid and a seventh ring in a minute from one cal, deriving nothing', async () => {
    const w = world();
    const first = ring();
    await w.sessions.ring(first.ring);
    await w.sessions.ring(first.ring);
    await w.sessions.ring({ ...first.ring, jti: 'another' });
    expect(w.sessions.counts.get('repeated-jti')).toBe(1);
    expect(w.sessions.counts.get('repeated-sid')).toBe(1);
    expect(RINGS_PER_MINUTE).toBe(6);
    await Promise.all([2, 3, 4, 5, 6].map(() => w.sessions.ring(ring(CAL2).ring)));
    await w.sessions.ring(ring(CAL2).ring);
    expect(w.sessions.counts.get('ring-rate')).toBeUndefined();
    await w.sessions.ring(ring(CAL2).ring);
    expect(w.sessions.counts.get('ring-rate')).toBe(1);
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
    await Promise.all([0, 1, 2, 3].map(() => started(w, CAL2)));
    expect(w.sessions.size).toBe(8);
    const ninth = await started(w, 'cc'.repeat(20));
    expect(ninth.hello('busy')).toEqual({ st: 'busy', verified: true });
    expect(w.sessions.size).toBe(8);
    expect(w.calls).toEqual([]);
    await w.clock.advance(OPEN_WAIT_MS);
    expect(w.calls).toContain(`remove ${ninth.outChannel}`);
  });

  it('renews once for a role not owner whose cal is not granted, and drops it with nothing derived or published', async () => {
    const w = world();
    const viewer = ring(CAL, sidOf(9_000), 'viewer');
    await w.sessions.ring(viewer.ring);
    expect(w.calls).toEqual(['renew']);
    expect(w.sessions.counts.get('role-not-granted')).toBe(1);
    expect(w.published).toEqual([]);
    expect(w.subscribed).toEqual([]);
    w.renewGrants = [{ cal: CAL, role: 'viewer', userName: 'v' }];
    await w.sessions.ring(ring(CAL, sidOf(9_001), 'viewer').ring);
    expect(w.calls).toEqual(['renew', 'renew']);
    expect(w.sessions.counts.get('role-unsupported')).toBe(1);
    await w.sessions.ring(ring(CAL, sidOf(9_002), 'viewer').ring);
    expect(w.calls).toEqual(['renew', 'renew']);
    expect(w.sessions.counts.get('role-unsupported')).toBe(2);
    expect(w.published).toEqual([]);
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
    expect(w.sessions.counts.get('over-rate')).toBeUndefined();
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
    expect(w.logger.entries.map((entry) => entry.fields['reason'])).toEqual([
      'token-expired',
      'heartbeat-silence',
      'bye',
    ]);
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

  it('drops a frame of an unknown kind, of the host direction, or over its rate', async () => {
    const w = world();
    const tab = await started(w);
    tab.open();
    tab.send({ k: 'ping' });
    tab.send({ k: 'caps', telemetry: true, memory: 'os', unified: false });
    const token = tabToken(w.clock, tab.notice.sid, CAL);
    [0, 1, 2, 3].forEach(() => {
      tab.send({ k: 'heartbeat', token });
    });
    expect(w.sessions.counts.get('bad-frame')).toBe(2);
    expect(w.sessions.counts.get('over-rate')).toBe(1);
    expect(tab.frames().map((frame) => frame['k'])).toEqual([
      'caps',
      'heartbeat_ack',
      'heartbeat_ack',
      'heartbeat_ack',
    ]);
  });

  it("closes the session open names in replaces only when it is open and the same cal's", async () => {
    const w = world();
    const earlier = await started(w, CAL);
    const other = await started(w, CAL2);
    const next = await started(w, CAL);
    next.open({ replaces: other.notice.sid });
    expect(w.sessions.size).toBe(3);
    next.open({ replaces: earlier.notice.sid });
    // A second open is over its kind's rate of one a minute, and is not acted on (R20).
    expect(w.sessions.counts.get('over-rate')).toBe(1);
    expect(w.sessions.size).toBe(3);
    const again = await started(w, CAL);
    again.open({ replaces: earlier.notice.sid });
    expect(w.sessions.size).toBe(3);
    expect(w.logger.entries.map((entry) => entry.fields['reason'])).toEqual(['replaced']);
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

  it('closes a session whose publish is refused capped and asks the mint once (R49)', async () => {
    const w = world();
    const tab = await started(w);
    w.lanes.get(tab.outChannel)?.stop('capped');
    expect(w.sessions.size).toBe(0);
    expect(w.calls).toEqual([`remove ${tab.outChannel}`, 'publishCapped']);
    expect(w.logger.entries.at(-1)?.fields['reason']).toBe('publish-capped');
  });
});

describe('an end (R25, A10)', () => {
  it('closes exactly the sessions its scope names', async () => {
    const w = world();
    const a1 = await started(w, CAL);
    await started(w, CAL);
    const b1 = await started(w, CAL2);
    await started(w, CAL2);
    w.sessions.end({ knd: 'end', jti: 'e1', exp: 0, scp: 'sid', sid: a1.notice.sid });
    expect(w.sessions.size).toBe(3);
    w.sessions.end({ knd: 'end', jti: 'e2', exp: 0, scp: 'cal', cal: CAL2 });
    expect(w.sessions.size).toBe(1);
    expect(w.unsubscribed).toEqual([a1.inChannel, b1.inChannel, expect.stringContaining('/in/') as string]);
    w.sessions.end({ knd: 'end', jti: 'e3', exp: 0, scp: 'all' });
    expect(w.sessions.size).toBe(0);
  });
});
