// How long a revoked tab keeps being served, on real timers (Cloud Connect 2, the web plan's R26, R19, R25, A10, A16; the
// owner's answer web-a16-revocation-bound-310s, 2026-11-29, "But also test it."). The host's other tests move a fake
// clock; this one runs the daemon's own clock and timers (`timerSchedule`, the wall clock), so the bound is shown by a
// run and not only by arithmetic.
//
// The case is the worst one the plan allows for: the cloud's `end` notice never arrives. The tab holds the freshest token
// the cloud minted before the revocation and heartbeats with it; the cloud mints nothing after. The host holds a session
// to the latest-expiring token it accepted and closes it at that token's expiry (R19), so the last frame it can send is bounded by
// the token's life, the 5 s the cloud allows at an expiry (R2) and the 5 s the host takes to close (R19):
// life + 5 + 5, which is 310 s for a token of 300 s. The token's life is a parameter of the run: the gate uses 3 s so
// that it stays fast, and `ASHA_REVOCATION_TOKEN_LIFE_SECONDS=300` repeats the run at the real life, about 5 minutes.
// With the `end` notice delivered, the sessions close within 5 s of it (R25), also measured here.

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
import type { FrameKind, Sample } from '../../src/daemon/cloud/relay-frames.js';
import { relayKeys, type End, type Ring } from '../../src/daemon/cloud/relay-notice.js';
import { HostSessions, type SessionsDeps } from '../../src/daemon/cloud/relay-sessions.js';
import type { Lane, Outcome } from '../../src/daemon/cloud/relay-socket.js';
import { timerSchedule } from '../../src/daemon/refusal-log/index.js';
import { RecordingLogger } from '../helpers/fakes.js';

const MS_PER_SECOND = 1000;
/** R2: the cloud allows 5 s of clock skew at a token's expiry. */
const CLOUD_SKEW_SECONDS = 5;
/** R19 and R25: the host closes within 5 s of the expiry, and within 5 s of an `end`. */
const HOST_CLOSE_SECONDS = 5;
const DEFAULT_LIFE_SECONDS = 3;
const LIFE_SECONDS = Number(process.env['ASHA_REVOCATION_TOKEN_LIFE_SECONDS'] ?? DEFAULT_LIFE_SECONDS);
/** The owner's answer: the stated bound is twice the mechanism's sum (the owner allowed two to three times). */
const STATED_MARGIN = 2;
/** The token life R2 gives an ordinary token. */
const ORDINARY_LIFE_SECONDS = 300;
/** The bound the plan states for an ordinary token: 620 s (R26, the owner's answer of 2026-11-29, option c). */
const STATED_BOUND_SECONDS = 620;
/** The mechanism's bound for this run's token life, and for R2's 300 s: 310 s (R26). */
const BOUND_MS = (LIFE_SECONDS + CLOUD_SKEW_SECONDS + HOST_CLOSE_SECONDS) * MS_PER_SECOND;
const HEARTBEAT_EVERY_MS = 500;
/** The revocation happens this long after the session is open and its token minted. */
const REVOKED_AFTER_MS = 1200;
const LATE_ALLOWANCE_MS = 50;
const TEST_TIMEOUT_MS = BOUND_MS + 30_000;

const IDENTITY = generateKeyPairSync('ed25519');
const RSA = generateKeyPairSync('rsa', { modulusLength: 2048 });
const KEYS = relayKeys([{ kid: 'k1', publicKey: RSA.publicKey.export({ type: 'spki', format: 'pem' }).toString() }]);
const ACCT = 'a1'.repeat(20);
const HST = '0f'.repeat(16);
const CAL = 'ca'.repeat(20);
const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A token as the cloud mints it at `at`: issued then, expiring `LIFE_SECONDS` later (R2). */
function tabToken(at: number, sid: string): string {
  const iat = Math.floor(at / MS_PER_SECOND);
  const input = `${b64({ alg: 'RS256', kid: 'k1', typ: 'sa-relay+jwt' })}.${b64({
    aud: 'sa-relay',
    rol: 'tab',
    acct: ACCT,
    hst: HST,
    stg: 'beta',
    iat,
    exp: iat + LIFE_SECONDS,
    sid,
    cal: CAL,
  })}`;
  return `${input}.${createSign('RSA-SHA256').update(input).sign(RSA.privateKey).toString('base64url')}`;
}

interface Published {
  readonly channel: string;
  readonly kind: string;
  readonly event: string;
  readonly at: number;
}

interface World {
  readonly sessions: HostSessions;
  readonly published: Published[];
  readonly handlers: Map<string, (event: unknown) => void>;
  readonly closes: number[];
}

function world(): World {
  const published: Published[] = [];
  const handlers = new Map<string, (event: unknown) => void>();
  const closes: number[] = [];
  const logger = new RecordingLogger();
  const sample: Sample = {
    cpuLoad: 1,
    memUsed: 1,
    memTotal: 2,
    diskFree: 1,
    agents: 0,
    models: [],
  };
  const deps: SessionsDeps = {
    clock: { now: () => Date.now(), elapsed: () => performance.now(), schedule: timerSchedule },
    logger,
    identity: IDENTITY.privateKey,
    newKey: () => newHostSessionKey(),
    own: () => ({ stage: 'beta', acct: ACCT, hst: HST, keys: KEYS, grants: [], ocal: CAL, grantsAt: Date.now() }),
    sharing: () => false,
    hostToken: () => 'host-token',
    subscribe: (channel, onEvent) => {
      handlers.set(channel, onEvent);
      return Promise.resolve({ ok: true } as Outcome);
    },
    unsubscribe: () => undefined,
    lane: (lane: Lane) => ({
      enqueue: (kind: FrameKind, event: string) => {
        published.push({ channel: lane.channel, kind: kind.kind, event, at: Date.now() });
        return true;
      },
      waiting: () => 0,
      remove: () => undefined,
    }),
    renewForGrants: () => Promise.resolve(true),
    publishCapped: () => undefined,
    telemetry: () => false,
    caps: () => ({ memory: 'vm_stat', unified: true }),
    sample: () => Promise.resolve(sample),
    changed: (count) => {
      if (count === 0) closes.push(Date.now());
    },
  };
  return { sessions: new HostSessions(deps), published, handlers, closes };
}

/** The tab's end of one session: it derives the keys from the host's `hello`, and seals its frames on `in`. */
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
    return directionKeys(this.key.secretWith(hostKey), signed);
  }

  send(frame: Record<string, unknown>): void {
    this.keys ??= this.derive();
    const event: unknown = JSON.parse(
      seal(this.keys.tabToHost, this.counter, this.inChannel, Buffer.from(JSON.stringify(frame), 'utf8')),
    );
    this.counter += 1;
    this.w.handlers.get(this.inChannel)?.(event);
  }

  /** The kinds of the host's frames after its `hello`, each with the time it was sent. */
  frames(): { k: unknown; at: number }[] {
    return this.decrypted(0).map(({ frame, at }) => ({ k: frame['k'], at }));
  }

  /** The host's frames after its `hello`, decrypted whole, from the `from`th thing published on (by order, not time). */
  decrypted(from: number): { frame: Record<string, unknown>; at: number }[] {
    this.keys ??= this.derive();
    const keys = this.keys;
    return this.w.published
      .slice(from)
      .filter((each) => each.channel === this.outChannel && each.kind !== 'hello')
      .map((each) => {
        const envelope = readEnvelope(JSON.parse(each.event));
        const plain = envelope === undefined ? undefined : openEnvelope(keys.hostToTab, this.outChannel, envelope);
        const frame = JSON.parse(plain?.toString('utf8') ?? 'null') as Record<string, unknown>;
        return { frame, at: each.at };
      });
  }
}

/** Each session of a run gets the next id, so no two share one and no id is random. */
let sessionsOpened = 0;

async function opened(w: World): Promise<Tab> {
  sessionsOpened += 1;
  const sid = sessionsOpened.toString(16).padStart(32, '0');
  const key = newHostSessionKey();
  const notice: Ring = { knd: 'ring', jti: `j${sid}`, sid, cal: CAL, srol: 'owner', tpk: key.publicKey, exp: 0 };
  await w.sessions.ring(notice);
  const tab = new Tab(w, notice, key);
  tab.send({ k: 'open', token: tabToken(Date.now(), sid) });
  return tab;
}

describe('a revoked tab whose cloud notice is lost, on real timers (R26, R19; A10, A16)', () => {
  it(
    'is served until the last token it holds expires, and by no more than the bound after the revocation',
    async () => {
      const w = world();
      const tab = await opened(w);
      expect(w.sessions.size).toBe(1);
      await sleep(REVOKED_AFTER_MS);
      // The revocation: the cloud mints nothing from now on. The tab's freshest token is the one minted a moment before
      // it, the worst case for the bound: a token whose whole life is still to run.
      const revokedAt = Date.now();
      const sid = tab.notice.sid;
      const lastToken = tabToken(revokedAt, sid);
      const expiresAt = Math.floor(revokedAt / MS_PER_SECOND) * MS_PER_SECOND + LIFE_SECONDS * MS_PER_SECOND;
      tab.send({ k: 'heartbeat', token: lastToken });

      // The tab keeps heartbeating with that token, as a tab does, until the host stops answering.
      while (w.sessions.size > 0 && Date.now() < revokedAt + BOUND_MS + HOST_CLOSE_SECONDS * MS_PER_SECOND) {
        await sleep(HEARTBEAT_EVERY_MS);
        if (w.sessions.size > 0) tab.send({ k: 'heartbeat', token: lastToken });
      }

      expect(w.sessions.size, 'the host closed the session').toBe(0);
      const closedAt = w.closes.at(-1) ?? Number.NaN;
      if (process.env['ASHA_REVOCATION_TRACE'] !== undefined) {
        process.stdout.write(
          `revocation bound: token life ${String(LIFE_SECONDS)} s, closed ${String(closedAt - expiresAt)} ms after the token's expiry and ${String(closedAt - revokedAt)} ms after the revocation, bound ${String(BOUND_MS)} ms\n`,
        );
      }
      // Not early: a tab with a valid token is not cut off before its token's expiry.
      expect(closedAt).toBeGreaterThanOrEqual(expiresAt - LATE_ALLOWANCE_MS);
      // Not late: R19's 5 s after the expiry, and so the whole bound after the revocation.
      expect(closedAt - expiresAt).toBeLessThanOrEqual(HOST_CLOSE_SECONDS * MS_PER_SECOND);
      expect(closedAt - revokedAt).toBeLessThanOrEqual(BOUND_MS);
      // And inside the stated bound, which is the mechanism's with its margin; for an ordinary token that is the 620 s
      // the plan states (R26).
      const stated =
        LIFE_SECONDS === ORDINARY_LIFE_SECONDS ? STATED_BOUND_SECONDS * MS_PER_SECOND : BOUND_MS * STATED_MARGIN;
      expect(closedAt - revokedAt).toBeLessThanOrEqual(stated);

      // After the close the tab goes on sending for a while and is sent nothing: no frame of any kind.
      const framesAtClose = tab.frames().length;
      for (let beat = 0; beat < 3; beat += 1) {
        await sleep(HEARTBEAT_EVERY_MS);
        tab.send({ k: 'heartbeat', token: lastToken });
      }
      const frames = tab.frames();
      expect(frames).toHaveLength(framesAtClose);
      expect(Math.max(...frames.map((frame) => frame.at))).toBeLessThanOrEqual(closedAt);
      expect(frames.filter((frame) => frame.at > expiresAt + HOST_CLOSE_SECONDS * MS_PER_SECOND)).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );

  it('with the notice delivered, closes the revoked caller’s sessions within 5 s of it (R25)', async () => {
    const w = world();
    const tab = await opened(w);
    tab.send({ k: 'heartbeat', token: tabToken(Date.now(), tab.notice.sid) });
    await sleep(HEARTBEAT_EVERY_MS);
    const other = await opened(w);
    expect(w.sessions.size).toBe(2);
    const end: End = { knd: 'end', jti: 'e-real-timers', exp: 0, scp: 'cal', cal: CAL };
    const sentAt = Date.now();
    // What follows the notice is told by the order things were published in, never by a clock that can tick between.
    const publishedBefore = w.published.length;
    w.sessions.end(end);
    await sleep(HEARTBEAT_EVERY_MS);
    expect(w.sessions.size).toBe(0);
    const latest = Math.max(...w.closes);
    expect(latest - sentAt).toBeLessThanOrEqual(HOST_CLOSE_SECONDS * MS_PER_SECOND);
    // CC5's R54: each opened session the host closes for an `end` is sent its one host_bye, and nothing else.
    for (const each of [tab, other]) {
      expect(each.decrypted(publishedBefore).map(({ frame }) => frame)).toEqual([{ k: 'host_bye', why: 'end' }]);
    }
  });
});
