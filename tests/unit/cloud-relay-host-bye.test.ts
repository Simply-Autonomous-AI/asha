// The host's `host_bye` (Cloud Connect 5, the web plan cloud-connect-sharing.md, R9, R13, R54; A9's Beta walk of
// 2026-12-01, run s6b0f2451ad). Until then a host that closed a session (an `end`, sharing turned off, a session
// replaced) dropped it in silence, and the tab found out at its next refused renewal or after 90 s of quiet: a revoked
// person's page read Live for 18.5 s on Beta, and sharing off never showed in 60 s. The host now says why, once, in a
// frame sealed like every other host frame (the session's host-to-tab key, the next counter, the `out` path as
// authenticated data), on a lane of its own after the session's waiting frames are dropped. This file holds:
//
// - the kind's registry entry and its closed set of reasons, an unknown one refused as it is written;
// - that a tab can never send it, and an inference session's set does not hold it;
// - that each close the plan names says it, with its reason, sealed for that session alone, and no other close does;
// - that an `end` of one caller takes that caller out of the shared-with list at once (the status, R14).

import { createSign, generateKeyPairSync } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import type { BoundHost } from '../../src/daemon/cloud/binding.js';
import { parseGrant, type Grant, type RelayTokenAnswer } from '../../src/daemon/cloud/relay-api.js';
import {
  directionKeys,
  newHostSessionKey,
  openEnvelope,
  readEnvelope,
  seal,
  transcript,
  type DirectionKeys,
} from '../../src/daemon/cloud/relay-crypto.js';
import {
  FRAME_KINDS,
  HOST_BYE_REASONS,
  INFERENCE_SESSION_KINDS,
  kindOf,
  readTabFrame,
  registryProblems,
  writeHostFrame,
  type HostFrame,
} from '../../src/daemon/cloud/relay-frames.js';
import { relayKeys } from '../../src/daemon/cloud/relay-notice.js';
import { BYES_WAIT_MS, HostSessions, type CloseReason } from '../../src/daemon/cloud/relay-sessions.js';
import { LATE_DELIVERY_MS, type SocketLike } from '../../src/daemon/cloud/relay-socket.js';
import type { RelayStatus } from '../../src/daemon/cloud/relay-settings.js';
import { Relay } from '../../src/daemon/cloud/relay.js';
import { newHostKey } from '../../src/daemon/cloud/signature.js';
import { RecordingLogger } from '../helpers/fakes.js';
import { taken } from '../helpers/publish-taken.js';

const MODULUS_BITS = 2048;
/** A 40-character hex id (an account, a caller) and a 32-character one (a host, a session), as pairs. */
const PAIRS_40 = 20;
const PAIRS_32 = 16;
const HEX = 16;
const SID_CHARS = 32;
const MS = 1000;
const TOKEN_SECONDS = 300;
const NOTICE_SECONDS = 30;
const RING_SECONDS = 60;
const ONCE_A_SESSION_SECONDS = 60;
const SMALL_FRAME_BYTES = 64;
/** How long the bye's own lane stays, and the session's silence bound, as the sessions schedule them. */
const BYE_LANE_MS = 15_000;
const SILENCE_MS = 150_000;
/** R45's floor between two renewals for the grants list. */
const GRANTS_FLOOR_MS = 10_000;
const WRITES_OF_AN_END = 2;
const SECOND = 2;
const SEVENTH = 7;
const HOST_BYTE = 0x0f;
const KEEP_ALIVE_MS = 1e12;
const SOCKET_CLOSED = 3;
/** The characters of a signature's end that a forgery changes. */
const FORGED_TAIL = 4;

const NOW_SECONDS = Date.parse('2026-12-01T20:00:00.000Z') / MS;
const NOW = NOW_SECONDS * MS;
const IDENTITY = generateKeyPairSync('ed25519');
const RSA = generateKeyPairSync('rsa', { modulusLength: MODULUS_BITS });
const PEM = RSA.publicKey.export({ type: 'spki', format: 'pem' }).toString();
const KEYS = relayKeys([{ kid: 'k1', publicKey: PEM }]);
const ACCT = 'a1'.repeat(PAIRS_40);
const HST = '0f'.repeat(PAIRS_32);
const OWNER = 'ca'.repeat(PAIRS_40);
const GUEST = 'b2'.repeat(PAIRS_40);
const OTHER_GUEST = 'd4'.repeat(PAIRS_40);
const STRANGER = 'e5'.repeat(PAIRS_40);
const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
const sidOf = (n: number): string => n.toString(HEX).padStart(SID_CHARS, '0');
const inOf = (sid: string): string => `/in/${ACCT}/${HST}/${sid}`;
const outOf = (sid: string): string => `/out/${ACCT}/${HST}/${sid}`;

function signed(typ: string, claims: Record<string, unknown>): string {
  const input = `${b64({ alg: 'RS256', kid: 'k1', typ })}.${b64(claims)}`;
  return `${input}.${createSign('RSA-SHA256').update(input).sign(RSA.privateKey).toString('base64url')}`;
}

function tabToken(sid: string, cal: string): string {
  const iat = NOW_SECONDS;
  return signed('sa-relay+jwt', {
    aud: 'sa-relay',
    rol: 'tab',
    acct: ACCT,
    hst: HST,
    stg: 'beta',
    iat,
    exp: iat + TOKEN_SECONDS,
    sid,
    cal,
  });
}

describe('the `host_bye` kind (R54)', () => {
  it('is registered once, from the host, once a session, 64 bytes, and leaves the registry whole', () => {
    expect(kindOf('host_bye')).toEqual({
      kind: 'host_bye',
      direction: 'host>tab',
      burst: 1,
      everySeconds: ONCE_A_SESSION_SECONDS,
      maxBytes: SMALL_FRAME_BYTES,
      whenFull: 'drop-oldest',
      roles: null,
    });
    expect(FRAME_KINDS.filter((each) => each.kind === 'host_bye')).toHaveLength(1);
    // Last of the kinds before the console's two (docs/plans/archive/console-live-fields.md R5), the applications' two (R62) and
    // the upload's one (the web plan direct-uploads.md R3).
    expect(
      FRAME_KINDS.filter((each) =>
        ['host_bye', 'apps', 'app_job', 'app_req', 'app_res', 'up_s3'].includes(each.kind),
      ).map((each) => each.kind),
    ).toEqual(['host_bye', 'apps', 'app_job', 'app_req', 'app_res', 'up_s3']);
    expect(registryProblems(FRAME_KINDS)).toEqual([]);
  });

  it('has a closed set of four reasons, each written as exactly `{k, why}`', () => {
    expect(HOST_BYE_REASONS).toEqual(['end', 'sharing-off', 'replaced', 'stopping']);
    expect(HOST_BYE_REASONS.map((why) => writeHostFrame({ kind: 'host_bye', why }).toString('utf8'))).toEqual([
      '{"k":"host_bye","why":"end"}',
      '{"k":"host_bye","why":"sharing-off"}',
      '{"k":"host_bye","why":"replaced"}',
      '{"k":"host_bye","why":"stopping"}',
    ]);
  });

  it.each(['revoked', 'closed', 'End', '', 'bye', 'heartbeat-silence'])(
    'refuses to write the unknown reason %j',
    (why) => {
      expect(() => writeHostFrame({ kind: 'host_bye', why } as unknown as HostFrame)).toThrow(
        'a host_bye frame names a reason outside its set',
      );
    },
  );

  it('is never a frame a tab may send, in either purpose, and no inference session carries it', () => {
    const plain = Buffer.from('{"k":"host_bye","why":"end"}', 'utf8');
    expect(readTabFrame(plain, 'console')).toEqual({ ok: false, why: 'wrong-direction' });
    expect(readTabFrame(plain, 'inference')).toEqual({ ok: false, why: 'unknown-kind' });
    expect(INFERENCE_SESSION_KINDS.map((each) => each.kind)).not.toContain('host_bye');
  });
});

interface Sent {
  readonly lane: number;
  readonly channel: string;
  readonly kind: string;
  readonly event: string;
}

interface World {
  readonly sessions: HostSessions;
  readonly sent: Sent[];
  /** The lanes taken out, by their number, in order. */
  readonly removed: number[];
  /** Every frame queued and every lane taken out, in the order it happened: `send:<lane>:<kind>`, `remove:<lane>`. */
  readonly log: string[];
  /** The lanes' own `stop`, by lane number, as the scheduler would call it. */
  readonly stops: Map<number, (code: 'capped' | 'queue_full' | 'unauthorized') => void>;
  /** AppSync answers for a frame sent, as the scheduler tells its lane. */
  settle(sent: Sent | undefined): void;
  readonly capped: { asked: number };
  readonly unsubscribed: string[];
  readonly timers: { readonly ms: number; readonly run: () => void }[];
  readonly state: { grants: Grant[]; sharing: boolean };
  readonly logger: RecordingLogger;
  /** Each session count the sessions reported, in order. */
  readonly changes: number[];
  /** Rings, answers the `hello` and sends `open`: the session's keys as its tab derived them. */
  open(n: number, cal: string, replaces?: string, spur?: 'inference'): Promise<DirectionKeys>;
  /** A sealed frame from the tab of session `n`. */
  say(n: number, keys: DirectionKeys, counter: number, frame: Record<string, unknown>): void;
  /** The `host_bye`s sent, each opened with `keys` on the `out` of session `n`; undefined where it does not open. */
  byes(n: number, keys: DirectionKeys): unknown[];
}

function world(): World {
  const sent: Sent[] = [];
  const removed: number[] = [];
  const log: string[] = [];
  const stops: World['stops'] = new Map();
  const settles = new Map<number, (events: readonly string[]) => void>();
  const capped = { asked: 0 };
  const unsubscribed: string[] = [];
  const timers: { ms: number; run: () => void }[] = [];
  const handlers = new Map<string, (event: unknown) => void>();
  const state = { grants: [{ cal: GUEST, role: 'operator', userName: 'guest' }], sharing: true };
  const logger = new RecordingLogger();
  const changes: number[] = [];
  let lanes = 0;
  let jti = 0;
  const sessions = new HostSessions({
    clock: {
      now: () => NOW,
      elapsed: () => NOW,
      schedule: (run, ms) => {
        timers.push({ ms, run });
        return () => undefined;
      },
    },
    logger,
    identity: IDENTITY.privateKey,
    newKey: () => newHostSessionKey(),
    own: () => ({ stage: 'beta', acct: ACCT, hst: HST, keys: KEYS, grants: state.grants, ocal: OWNER, grantsAt: NOW }),
    sharing: () => state.sharing,
    hostToken: () => 'host-token',
    subscribe: (channel, onEvent) => {
      handlers.set(channel, onEvent);
      return Promise.resolve({ ok: true });
    },
    unsubscribe: (channel) => {
      unsubscribed.push(channel);
    },
    lane: (lane) => {
      lanes += 1;
      const number = lanes;
      stops.set(number, (code) => {
        lane.stop(code);
      });
      settles.set(number, (events) => lane.settled?.(events));
      return {
        enqueue: (kind, event) => {
          sent.push({ lane: number, channel: lane.channel, kind: kind.kind, event });
          log.push(`send:${String(number)}:${kind.kind}`);
          return true;
        },
        waiting: () => 0,
        remove: () => {
          removed.push(number);
          log.push(`remove:${String(number)}`);
        },
      };
    },
    renewForGrants: () => Promise.resolve(false),
    publishCapped: () => {
      capped.asked += 1;
    },
    telemetry: () => false,
    caps: () => ({ memory: 'os', unified: false }),
    sample: () => Promise.resolve(undefined),
    changed: (count) => {
      changes.push(count);
    },
  });
  const say: World['say'] = (n, keys, counter, frame) => {
    const channel = inOf(sidOf(n));
    const event: unknown = JSON.parse(seal(keys.tabToHost, counter, channel, Buffer.from(JSON.stringify(frame))));
    handlers.get(channel)?.(event);
  };
  return {
    sessions,
    sent,
    removed,
    log,
    stops,
    settle: (each) => {
      if (each !== undefined) settles.get(each.lane)?.([each.event]);
    },
    capped,
    unsubscribed,
    timers,
    state,
    logger,
    changes,
    say,
    open: async (n, cal, replaces, spur) => {
      const sid = sidOf(n);
      const tab = newHostSessionKey();
      const role = cal === OWNER ? 'owner' : 'operator';
      jti += 1;
      await sessions.ring({
        knd: 'ring',
        jti: `j${String(jti)}`,
        sid,
        cal,
        srol: role,
        tpk: tab.publicKey,
        exp: NOW_SECONDS + RING_SECONDS,
        ...(spur === undefined ? {} : { spur }),
      });
      const hello = sent.find((each) => each.channel === outOf(sid) && each.kind === 'hello');
      const hostKey = Buffer.from((JSON.parse(hello?.event ?? 'null') as { pk: string }).pk, 'base64url');
      const keys = directionKeys(
        tab.secretWith(hostKey),
        transcript({
          stage: 'beta',
          status: 'ok',
          role,
          acct: ACCT,
          hst: HST,
          sid,
          cal,
          tabKey: tab.publicKey,
          hostKey,
        }),
      );
      say(n, keys, 0, { k: 'open', token: tabToken(sid, cal), ...(replaces === undefined ? {} : { replaces }) });
      return keys;
    },
    byes: (n, keys) =>
      sent
        .filter((each) => each.kind === 'host_bye')
        .map((each) => {
          const envelope = readEnvelope(JSON.parse(each.event));
          const plain = envelope === undefined ? undefined : openEnvelope(keys.hostToTab, outOf(sidOf(n)), envelope);
          return plain === undefined ? undefined : (JSON.parse(plain.toString('utf8')) as unknown);
        }),
  };
}

describe('a session the host closes says why, once, sealed for that session alone (R9, R13, R54)', () => {
  it('an `end` of one caller: `host_bye` `end` on a lane of its own, after the session and its waiting frames are gone', async () => {
    const made = world();
    const keys = await made.open(1, GUEST);
    expect(made.sent.map((each) => each.kind)).toEqual(['hello', 'caps']);
    made.sessions.end({ knd: 'end', jti: 'e1', exp: NOW_SECONDS + NOTICE_SECONDS, scp: 'cal', cal: GUEST });
    expect(made.sessions.size).toBe(0);
    expect(made.unsubscribed).toEqual([inOf(sidOf(1))]);
    const bye = made.sent.at(-1);
    expect(made.sent.map((each) => each.kind)).toEqual(['hello', 'caps', 'host_bye']);
    // The session's own lane is taken out first, so nothing it had waiting follows a close; the bye has a lane of its own.
    expect(made.removed).toEqual([1]);
    expect(made.log).toEqual(['send:1:hello', 'send:1:caps', 'remove:1', 'send:2:host_bye']);
    expect(bye).toMatchObject({ lane: SECOND, channel: outOf(sidOf(1)) });
    // Sealed as every host frame is: the next counter after `caps` (0), the host-to-tab key, the `out` path.
    const envelope = readEnvelope(JSON.parse(bye?.event ?? 'null'));
    expect(envelope?.counter).toBe(1);
    expect(made.byes(1, keys)).toEqual([{ k: 'host_bye', why: 'end' }]);
    // Its lane leaves once it has had its time, whether or not it was sent.
    const lanes = made.timers.filter((each) => each.ms === BYE_LANE_MS);
    lanes.forEach((each) => {
      each.run();
    });
    expect(made.removed).toEqual([1, SECOND]);
    expect(made.changes).toEqual([1, 0]);
    expect(made.capped.asked).toBe(0);
  });

  it('opens for no other session, no other path and not under the tab-to-host key', async () => {
    const made = world();
    made.state.grants = [...made.state.grants, { cal: OTHER_GUEST, role: 'operator', userName: 'other' }];
    const keys = await made.open(1, GUEST);
    const others = await made.open(SECOND, OTHER_GUEST);
    made.sessions.end({ knd: 'end', jti: 'e1', exp: NOW_SECONDS + NOTICE_SECONDS, scp: 'cal', cal: GUEST });
    expect(made.sessions.size).toBe(1);
    const byes = made.sent.filter((each) => each.kind === 'host_bye');
    expect(byes.map((each) => each.channel)).toEqual([outOf(sidOf(1))]);
    const envelope = readEnvelope(JSON.parse(byes[0]?.event ?? 'null'));
    if (envelope === undefined) throw new Error('the bye is not an envelope');
    expect(openEnvelope(keys.hostToTab, outOf(sidOf(1)), envelope)?.toString('utf8')).toBe(
      '{"k":"host_bye","why":"end"}',
    );
    expect(openEnvelope(others.hostToTab, outOf(sidOf(1)), envelope)).toBeUndefined();
    expect(openEnvelope(others.hostToTab, outOf(sidOf(SECOND)), envelope)).toBeUndefined();
    expect(openEnvelope(keys.hostToTab, outOf(sidOf(SECOND)), envelope)).toBeUndefined();
    expect(openEnvelope(keys.hostToTab, inOf(sidOf(1)), envelope)).toBeUndefined();
    expect(openEnvelope(keys.tabToHost, outOf(sidOf(1)), envelope)).toBeUndefined();
  });

  it('sharing turned off: `sharing-off` to each shared session, nothing to the owner, whose session stays', async () => {
    const made = world();
    const guest = await made.open(1, GUEST);
    const owner = await made.open(SECOND, OWNER);
    made.state.sharing = false;
    made.sessions.closeShared();
    expect(made.sessions.size).toBe(1);
    expect(made.sent.filter((each) => each.kind === 'host_bye').map((each) => each.channel)).toEqual([outOf(sidOf(1))]);
    expect(made.byes(1, guest)).toEqual([{ k: 'host_bye', why: 'sharing-off' }]);
    expect(made.byes(SECOND, owner)).toEqual([undefined]);
    expect(made.unsubscribed).toEqual([inOf(sidOf(1))]);
    expect(made.changes).toEqual([1, 2, 1]);
  });

  it('a session replaced by its caller: `replaced`; a renewal that no longer lists the caller: `end`', async () => {
    const made = world();
    const first = await made.open(1, GUEST);
    const second = await made.open(SECOND, GUEST, sidOf(1));
    expect(made.sessions.size).toBe(1);
    expect(made.byes(1, first)).toEqual([{ k: 'host_bye', why: 'replaced' }]);
    made.state.grants = [];
    made.sessions.renewed(NOW);
    expect(made.sessions.size).toBe(0);
    expect(made.byes(SECOND, second)).toEqual([undefined, { k: 'host_bye', why: 'end' }]);
  });

  it('an `end` of every session and of one session say `end` too', async () => {
    const made = world();
    const guest = await made.open(1, GUEST);
    const owner = await made.open(SECOND, OWNER);
    made.sessions.end({ knd: 'end', jti: 'e1', exp: NOW_SECONDS + NOTICE_SECONDS, scp: 'sid', sid: sidOf(SECOND) });
    expect(made.byes(SECOND, owner)).toEqual([{ k: 'host_bye', why: 'end' }]);
    made.sessions.end({ knd: 'end', jti: 'e2', exp: NOW_SECONDS + NOTICE_SECONDS, scp: 'all' });
    expect(made.byes(1, guest)).toEqual([undefined, { k: 'host_bye', why: 'end' }]);
    expect(made.sessions.size).toBe(0);
  });

  it('says nothing to a session whose `open` was never accepted (R12: nothing is published before it)', async () => {
    const made = world();
    const tab = newHostSessionKey();
    await made.sessions.ring({
      knd: 'ring',
      jti: 'j-unopened',
      sid: sidOf(1),
      cal: GUEST,
      srol: 'operator',
      tpk: tab.publicKey,
      exp: NOW_SECONDS + RING_SECONDS,
    });
    expect(made.sessions.size).toBe(1);
    made.sessions.end({ knd: 'end', jti: 'e1', exp: NOW_SECONDS + NOTICE_SECONDS, scp: 'cal', cal: GUEST });
    expect(made.sessions.size).toBe(0);
    expect(made.sent.map((each) => each.kind)).toEqual(['hello']);
  });

  it.each<[string, (made: World, keys: DirectionKeys) => void]>([
    [
      "the tab's own bye",
      (made, keys) => {
        made.say(1, keys, 1, { k: 'bye' });
      },
    ],
    [
      'the daemon stopping',
      (made) => {
        made.sessions.closeAll('closed');
      },
    ],
    [
      'a capped host',
      (made) => {
        made.sessions.closeAll('publish-capped');
      },
    ],
    [
      'heartbeat silence',
      (made) => {
        made.timers
          .filter((each) => each.ms === SILENCE_MS)
          .forEach((each) => {
            each.run();
          });
      },
    ],
  ])('says nothing when the close is %s', async (_name, close) => {
    const made = world();
    const keys = await made.open(1, GUEST);
    close(made, keys);
    expect(made.sessions.size).toBe(0);
    expect(made.sent.map((each) => each.kind)).toEqual(['hello', 'caps']);
    expect(made.unsubscribed).toEqual([inOf(sidOf(1))]);
    expect(made.changes).toEqual([1, 0]);
  });

  it('says nothing to an inference session, whose set has no such kind (CC6 R36)', async () => {
    const made = world();
    await made.open(1, OWNER, undefined, 'inference');
    expect(made.sent.map((each) => each.kind)).toEqual(['hello', 'inf_state']);
    made.sessions.end({ knd: 'end', jti: 'e1', exp: NOW_SECONDS + NOTICE_SECONDS, scp: 'all' });
    expect(made.sessions.size).toBe(0);
    expect(made.sent.map((each) => each.kind)).toEqual(['hello', 'inf_state']);
  });

  it("a bye that AppSync refuses is logged, and `capped` asks the mint once as a session's own publish does (R49)", async () => {
    const made = world();
    await made.open(1, GUEST);
    made.sessions.end({ knd: 'end', jti: 'e1', exp: NOW_SECONDS + NOTICE_SECONDS, scp: 'cal', cal: GUEST });
    const unsent = (): unknown[] => made.logger.entries.filter((entry) => entry.event === 'cloud.host_bye_unsent');
    made.stops.get(SECOND)?.('queue_full');
    expect(made.capped.asked).toBe(0);
    expect(unsent()).toEqual([
      { level: 'warn', event: 'cloud.host_bye_unsent', fields: { code: 'queue_full', why: 'end' } },
    ]);
    made.stops.get(SECOND)?.('capped');
    expect(made.capped.asked).toBe(1);
    expect(unsent()).toEqual([
      { level: 'warn', event: 'cloud.host_bye_unsent', fields: { code: 'queue_full', why: 'end' } },
      { level: 'warn', event: 'cloud.host_bye_unsent', fields: { code: 'capped', why: 'end' } },
    ]);
    expect(made.sessions.size).toBe(0);
  });

  it('the daemon stopping: `stopping` to every open console session, the owner’s and a shared one, and the stop waits for AppSync to take each (the web plan live-resilience R25)', async () => {
    const made = world();
    const owner = await made.open(1, OWNER);
    const guest = await made.open(2, GUEST);
    made.sessions.closeAll('stopping');
    expect(made.sessions.size).toBe(0);
    expect([made.byes(1, owner), made.byes(2, guest)].map((each) => each.filter((bye) => bye !== undefined))).toEqual([
      [{ k: 'host_bye', why: 'stopping' }],
      [{ k: 'host_bye', why: 'stopping' }],
    ]);
    let said = false;
    const waiting = made.sessions.byesSaid().then(() => {
      said = true;
    });
    const byes = made.sent.filter((each) => each.kind === 'host_bye');
    made.settle(byes[0]);
    await settle();
    expect(said).toBe(false);
    made.settle(byes[1]);
    await waiting;
    // With none on its way there is nothing to wait for.
    await made.sessions.byesSaid();
  });

  it('a daemon that stops starts no session more: a ring in its last 2 s is dropped, and its page hears nothing (the review, L3)', async () => {
    const made = world();
    await made.open(1, OWNER);
    made.sessions.closeAll('stopping');
    const before = made.sent.length;
    await made.sessions.ring({
      knd: 'ring',
      jti: 'late',
      sid: sidOf(9),
      cal: OWNER,
      srol: 'owner',
      tpk: newHostSessionKey().publicKey,
      exp: NOW_SECONDS + RING_SECONDS,
    });
    expect([made.sessions.size, made.sent.length - before, made.sessions.counts.get('stopping')]).toEqual([0, 0, 1]);
  });

  it('a stop waits 2 s at most for a bye AppSync does not answer, and not at all for one it refused', async () => {
    const made = world();
    await made.open(1, OWNER);
    made.sessions.closeAll('stopping');
    const waiting = made.sessions.byesSaid();
    made.timers
      .filter((each) => each.ms === BYES_WAIT_MS)
      .forEach((each) => {
        each.run();
      });
    await waiting;
    const refused = world();
    await refused.open(1, OWNER);
    refused.sessions.closeAll('stopping');
    const last = refused.sent.at(-1);
    refused.stops.get(last?.lane ?? 0)?.('unauthorized');
    await refused.sessions.byesSaid();
    expect(BYES_WAIT_MS).toBe(2_000);
  });

  it('names a reason for exactly the closes the plan lists', () => {
    const said: Record<CloseReason, string | null> = {
      end: 'end',
      revoked: 'end',
      'sharing-off': 'sharing-off',
      replaced: 'replaced',
      bye: null,
      'no-open': null,
      'heartbeat-silence': null,
      'token-expired': null,
      'auth-failures': null,
      'publish-capped': null,
      'publish-refused': null,
      'inference-off': null,
      flooded: null,
      'frame-failed': null,
      closed: null,
      stopping: 'stopping',
    };
    expect(
      Object.fromEntries(Object.keys(said).map((each) => [each, HostSessions.byeFor(each as CloseReason)])),
    ).toEqual(said);
  });
});

const HOST_ID = Buffer.alloc(PAIRS_32, HOST_BYTE).toString('base64url');
const BELL = `/bell/${ACCT}/${HST}`;
const HOSTS = {
  http: 'abcdefghijklmnopqrstuvwxyz.appsync-api.us-west-2.amazonaws.com',
  realtime: 'abcdefghijklmnopqrstuvwxyz.appsync-realtime-api.us-west-2.amazonaws.com',
};
const turn = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });
const settle = async (): Promise<void> => {
  await turn();
  await turn();
  await turn();
};
/** The `jti` of each `end` the list's tests deliver: 32 hex characters, each its own. */
const JTI = Object.fromEntries(
  (['only', 'last', 'oneSession', 'every', 'real', 'owner', 'stranger'] as const).map((name, index) => [
    name,
    (index + 1).toString(HEX).padStart(SID_CHARS, '0'),
  ]),
) as Record<'only' | 'last' | 'oneSession' | 'every' | 'real' | 'owner' | 'stranger', string>;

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
    if (message['type'] === 'connection_init') this.say({ type: 'connection_ack', connectionTimeoutMs: KEEP_ALIVE_MS });
    if (message['type'] === 'subscribe') this.say({ type: 'subscribe_success', id });
    if (message['type'] === 'publish')
      this.say({ type: 'publish_success', id, successful: taken(message), failed: [] });
  }
  close(): void {
    this.readyState = SOCKET_CLOSED;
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
}

const BOUND: BoundHost = {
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

function grantOf(grants: readonly Grant[]): RelayTokenAnswer {
  const iat = NOW_SECONDS;
  const parsed = parseGrant(
    {
      token: signed('sa-relay+jwt', {
        aud: 'sa-relay',
        rol: 'host',
        acct: ACCT,
        hst: HST,
        stg: 'beta',
        iat,
        exp: iat + TOKEN_SECONDS,
      }),
      acct: ACCT,
      hst: HST,
      ocal: OWNER,
      keys: [{ kid: 'k1', publicKey: PEM }],
      hosts: HOSTS,
      channels: false,
      grants,
    },
    HOST_ID,
  );
  if (!parsed.ok) throw new Error(parsed.why);
  return { kind: 'ok', grant: parsed.grant };
}

function endNotice(jti: string, fields: Record<string, unknown>): string {
  const iat = NOW_SECONDS;
  return signed('sa-relay-notice+jwt', {
    aud: 'sa-relay-notice',
    knd: 'end',
    stg: 'beta',
    acct: ACCT,
    hst: HST,
    iat,
    exp: iat + NOTICE_SECONDS,
    jti,
    ...fields,
  });
}

interface Mint {
  /** What the mint names now. */
  grants: readonly Grant[];
  asked: number;
  /** When set, each answer waits until `release` is called. */
  held: (() => void)[] | null;
}

interface Wired {
  readonly relay: Relay;
  readonly socket: FakeAppSync;
  readonly mint: Mint;
  /** Every status in the order its write was asked for, and in the order it landed on disk. */
  readonly asked: RelayStatus[];
  readonly landed: RelayStatus[];
  readonly writes: { most: number; slowFirst: boolean };
  readonly timers: { readonly ms: number; readonly run: () => void }[];
  /** Each check-in asked for at once, and each hold of the daemon's lifetime taken and released, in order. */
  readonly events: string[];
  readonly bell: (value: unknown) => Promise<void>;
  /** Moves the clock; no timer runs by itself. */
  readonly advance: (ms: number) => void;
}

async function relayWith(grants: readonly Grant[]): Promise<Wired> {
  const sockets: FakeAppSync[] = [];
  const mint: Mint = { grants, asked: 0, held: null };
  const asked: RelayStatus[] = [];
  const landed: RelayStatus[] = [];
  const writes = { most: 0, slowFirst: false };
  const timers: { ms: number; run: () => void }[] = [];
  const events: string[] = [];
  let writing = 0;
  let now = NOW;
  const relay = new Relay({
    clock: {
      now: () => now,
      elapsed: () => now,
      schedule: (run, ms) => {
        timers.push({ ms, run });
        return () => undefined;
      },
    },
    logger: new RecordingLogger(),
    readHost: () => Promise.resolve(BOUND),
    files: {
      settings: () => Promise.resolve({ hostId: HOST_ID, live: true, telemetry: false, sharing: true }),
      writeStatus: async (status) => {
        asked.push(status);
        writing += 1;
        writes.most = Math.max(writes.most, writing);
        // With `slowFirst`, the first write begun takes longest: unserialised, a later one would land before it.
        const slow = writes.slowFirst;
        writes.slowFirst = false;
        await turn();
        if (slow) await settle();
        landed.push(status);
        writing -= 1;
      },
    },
    requestToken: async () => {
      mint.asked += 1;
      const answer = grantOf(mint.grants);
      const held = mint.held;
      if (held !== null)
        await new Promise<void>((resolve) => {
          held.push(resolve);
        });
      return answer;
    },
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
  const socket = sockets[0] as FakeAppSync;
  return {
    relay,
    socket,
    mint,
    asked,
    landed,
    writes,
    timers,
    events,
    bell: async (value) => {
      socket.deliver(BELL, value);
      await settle();
      await settle();
    },
    advance: (ms) => {
      now += ms;
    },
  };
}

const TWO_GUESTS: readonly Grant[] = [
  { cal: GUEST, role: 'operator', userName: 'guest' },
  { cal: OTHER_GUEST, role: 'operator', userName: 'other' },
];
const names = (status: RelayStatus | undefined): string[] => (status?.shared ?? []).map((each) => each.userName);
const guestRing = (jti: string, sid: string): string =>
  signed('sa-relay-notice+jwt', {
    aud: 'sa-relay-notice',
    knd: 'ring',
    stg: 'beta',
    acct: ACCT,
    hst: HST,
    iat: NOW_SECONDS,
    exp: NOW_SECONDS + NOTICE_SECONDS,
    jti,
    sid,
    cal: GUEST,
    srol: 'operator',
    tpk: newHostSessionKey().publicKey.toString('base64url'),
  });

describe("an `end` of one caller takes it out of the host's shared-with list at once (R9, R14, R54)", () => {
  it('drops that caller alone and writes the status before the mint has answered, and asks the mint once', async () => {
    const { relay, mint, landed, bell, events } = await relayWith(TWO_GUESTS);
    expect(names(landed.at(-1))).toEqual(['guest', 'other']);
    const before = { landed: landed.length, asked: mint.asked };
    // Revoked: the mint no longer names the guest, and its answer is held back.
    mint.grants = TWO_GUESTS.slice(1);
    mint.held = [];
    await bell(endNotice(JTI.only, { scp: 'cal', cal: GUEST }));
    expect(relay.grants.map((each) => each.cal)).toEqual([OTHER_GUEST]);
    expect(names(landed.at(-1))).toEqual(['other']);
    expect(landed).toHaveLength(before.landed + 1);
    expect(mint.asked).toBe(before.asked + 1);
    mint.held.forEach((release) => {
      release();
    });
    await settle();
    expect(relay.grants.map((each) => each.cal)).toEqual([OTHER_GUEST]);
    expect(names(landed.at(-1))).toEqual(['other']);
    expect(mint.asked).toBe(before.asked + 1);
    expect(events).toEqual([]);
  });

  it("lists the caller again when the mint's answer still names it: an `end` an account's recovery sent, the grant standing", async () => {
    const { relay, mint, landed, bell, events } = await relayWith(TWO_GUESTS);
    mint.held = [];
    const end = endNotice(JTI.only, { scp: 'cal', cal: GUEST });
    await bell(end);
    expect(names(landed.at(-1))).toEqual(['other']);
    mint.held.forEach((release) => {
      release();
    });
    mint.held = null;
    await settle();
    expect(relay.grants.map((each) => each.cal)).toEqual([GUEST, OTHER_GUEST]);
    expect(names(landed.at(-1))).toEqual(['guest', 'other']);
    // The same notice again, inside its 30 seconds, is dropped (R38): it takes nobody out and asks nothing.
    const asked = mint.asked;
    await bell(end);
    expect(relay.grants.map((each) => each.cal)).toEqual([GUEST, OTHER_GUEST]);
    expect(names(landed.at(-1))).toEqual(['guest', 'other']);
    expect(mint.asked).toBe(asked);
    expect(events).toEqual([]);
  });

  it('leaves the status with no shared-with line when it was the only one', async () => {
    const { mint, landed, bell, events } = await relayWith(TWO_GUESTS.slice(0, 1));
    mint.grants = [];
    await bell(endNotice(JTI.last, { scp: 'cal', cal: GUEST }));
    expect(landed.at(-1)).not.toHaveProperty('shared');
    expect(events).toEqual([]);
  });

  it("with the caller's session open, the last status on disk leaves the caller out, however slow the first write (one write at a time)", async () => {
    const { relay, mint, landed, writes, bell, events } = await relayWith(TWO_GUESTS);
    await bell(guestRing(JTI.every, sidOf(SEVENTH)));
    expect(relay.openSessions).toBe(1);
    mint.grants = TWO_GUESTS.slice(1);
    writes.slowFirst = true;
    await bell(endNotice(JTI.real, { scp: 'cal', cal: GUEST }));
    await settle();
    expect(relay.openSessions).toBe(0);
    expect(names(landed.at(-1))).toEqual(['other']);
    expect(landed.at(-1)?.sessions).toBe(0);
    expect(writes.most).toBe(1);
    expect(events).toEqual(['begin', 'release']);
  });

  it('within 10 s of another renewal for the list, asks the mint when the 10 s have passed and not before (R45)', async () => {
    const { relay, mint, timers, bell, advance, events } = await relayWith(TWO_GUESTS.slice(1));
    // A ring from a caller the list does not name earns the one renewal R45 allows in 10 s; the mint now names both.
    mint.grants = TWO_GUESTS;
    await bell(guestRing(JTI.every, sidOf(SEVENTH)));
    expect(relay.grants.map((each) => each.cal)).toEqual([GUEST, OTHER_GUEST]);
    const asked = mint.asked;
    const scheduled = timers.length;
    mint.grants = TWO_GUESTS.slice(1);
    await bell(endNotice(JTI.real, { scp: 'cal', cal: GUEST }));
    expect(relay.grants.map((each) => each.cal)).toEqual([OTHER_GUEST]);
    expect(mint.asked).toBe(asked);
    // Of the timers the `end` set, one waits out the floor: the clock has not moved since the renewal, so all 10 s. The
    // other of 10 s ends the closed session's `in` late window (relay-socket.ts LATE_DELIVERY_MS), the same length.
    expect(LATE_DELIVERY_MS).toBe(GRANTS_FLOOR_MS);
    const later = timers.slice(scheduled).filter((each) => each.ms === GRANTS_FLOOR_MS);
    expect(later).toHaveLength(2);
    advance(GRANTS_FLOOR_MS);
    later.forEach((each) => {
      each.run();
    });
    await settle();
    expect(mint.asked).toBe(asked + 1);
    expect(events).toEqual(['begin', 'release']);
  });

  it("leaves the list, the status and the mint alone for an `end` of one session, of every session, of the owner's own caller, of a caller it does not list, and a forged or repeated one", async () => {
    const { relay, mint, asked, bell, events } = await relayWith(TWO_GUESTS);
    const before = { written: asked.length, mint: mint.asked };
    await bell(endNotice(JTI.oneSession, { scp: 'sid', sid: sidOf(SEVENTH) }));
    await bell(endNotice(JTI.every, { scp: 'all' }));
    await bell(endNotice(JTI.owner, { scp: 'cal', cal: OWNER }));
    await bell(endNotice(JTI.stranger, { scp: 'cal', cal: STRANGER }));
    const real = endNotice(JTI.real, { scp: 'cal', cal: GUEST });
    await bell(`${real.slice(0, -FORGED_TAIL)}AAAA`);
    expect(relay.grants.map((each) => each.cal)).toEqual([GUEST, OTHER_GUEST]);
    expect(asked).toHaveLength(before.written);
    expect(mint.asked).toBe(before.mint);
    expect(relay.drops.get('notice')).toBe(1);
    // The real one, then the same again inside its 30 seconds: acted on once (R38).
    mint.grants = TWO_GUESTS.slice(1);
    await bell(real);
    const once = { written: asked.length, mint: mint.asked };
    // Two writes: the list without the caller, at once, and the mint's answer, which agrees.
    expect(once).toEqual({ written: before.written + WRITES_OF_AN_END, mint: before.mint + 1 });
    await bell(real);
    expect(relay.grants.map((each) => each.cal)).toEqual([OTHER_GUEST]);
    expect({ written: asked.length, mint: mint.asked }).toEqual(once);
    expect(events).toEqual([]);
  });
});
