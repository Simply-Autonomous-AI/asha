// Session keys exist only in the host's memory (Cloud Connect 2, the web plan's R13; A7's "a scan of both code bases finds
// no write of a key to storage", the harness's half). Two guards: a whole session's life run with a recording logger and
// every event it publishes, held to contain no byte of the keys it used in any encoding; and a scan of the relay's
// source that fails when a module that handles keys gains a way to write a file or print, and when a log line of the
// relay gains a field, until someone has read what it holds.

import { createSign, generateKeyPairSync } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  directionKeys,
  newHostSessionKey,
  seal,
  transcript,
  type HostSessionKey,
} from '../../src/daemon/cloud/relay-crypto.js';
import { relayKeys } from '../../src/daemon/cloud/relay-notice.js';
import { HostSessions } from '../../src/daemon/cloud/relay-sessions.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { RecordingLogger } from '../helpers/fakes.js';

const NOW = Date.parse('2026-11-28T12:00:00.000Z');
const IDENTITY = generateKeyPairSync('ed25519');
const RSA = generateKeyPairSync('rsa', { modulusLength: 2048 });
const KEYS = relayKeys([{ kid: 'k1', publicKey: RSA.publicKey.export({ type: 'spki', format: 'pem' }).toString() }]);
const ACCT = 'a1'.repeat(20);
const HST = '0f'.repeat(16);
const CAL = 'ca'.repeat(20);
const SID = '5e'.repeat(16);
const IN = `/in/${ACCT}/${HST}/${SID}`;
const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');

function tabToken(): string {
  const iat = NOW / 1000;
  const input = `${b64({ alg: 'RS256', kid: 'k1', typ: 'sa-relay+jwt' })}.${b64({
    aud: 'sa-relay',
    rol: 'tab',
    acct: ACCT,
    hst: HST,
    stg: 'beta',
    iat,
    exp: iat + 300,
    sid: SID,
    cal: CAL,
  })}`;
  return `${input}.${createSign('RSA-SHA256').update(input).sign(RSA.privateKey).toString('base64url')}`;
}

/**
 * The relay's own modules: `relay.ts` and `relay-<topic>.ts`. Matches `"relay.ts"` and `"relay-socket.ts"`; rejects
 * `"relays.ts"` and `"channel-relay.ts"`.
 */
const RELAY_MODULE = /^relay(?:-[a-z]+)?\.ts$/;
/** A module that can write a file or start a process. Matches `"from 'node:fs/promises'"`; rejects `"from 'node:os'"`. */
const WRITES = /from 'node:fs|from 'fs'|from 'node:child_process/;
/** A module that prints. Matches `"console.log("` and `"process.stderr.write"`; rejects `"logger.info("`. */
const PRINTS = /console\.|process\.std(?:out|err)/;
/**
 * A log call of the daemon's facade, with its event and its object of fields. Matches `"logger.info('a.b', { c })"`;
 * rejects `"logger.info(message)"`.
 */
const LOG_CALL = /logger\.(?:info|warn|error)\(\s*'([\w.]+)',\s*\{([^}]*)\}/g;

/** Every way a byte string is written down: hexadecimal, base64, base64url and Latin-1 text. */
function spellings(bytes: Buffer): string[] {
  return [bytes.toString('hex'), bytes.toString('base64'), bytes.toString('base64url'), bytes.toString('latin1')];
}

/**
 * A value made plain for a text scan: a byte string becomes every spelling of it, an Error its message, stack and cause,
 * so that neither hides behind JSON's own reading of it (a Buffer as an array of numbers, an Error as `{}`).
 */
function plain(value: unknown): unknown {
  if (value instanceof Uint8Array) return spellings(Buffer.from(value));
  if (value instanceof Error) return { message: value.message, stack: value.stack, cause: plain(value.cause) };
  if (Array.isArray(value)) return value.map(plain);
  if (typeof value === 'object' && value !== null)
    return Object.fromEntries(Object.entries(value).map(([key, each]) => [key, plain(each)]));
  return value;
}

/** Everything a scan reads, as text. */
function dump(value: unknown): string {
  return JSON.stringify(plain(value));
}

describe('the scan of what a session wrote (R13)', () => {
  it('sees a byte string and an Error that JSON alone would hide', () => {
    const planted = Buffer.alloc(32, 9);
    const hex = planted.toString('hex');
    expect(JSON.stringify({ fields: { key: planted } })).not.toContain(hex);
    expect(JSON.stringify({ fields: { error: new Error(hex) } })).not.toContain(hex);
    expect(dump({ fields: { key: planted } })).toContain(hex);
    expect(dump({ fields: { key: new Uint8Array(planted) } })).toContain(planted.toString('base64url'));
    expect(dump({ fields: { error: new Error('outer', { cause: new Error(hex) }) } })).toContain(hex);
  });
});

describe('a session run to its close (R13; A7)', () => {
  it('writes no key, secret or token to the log and puts none in the clear on the channel', async () => {
    const logger = new RecordingLogger();
    const events: string[] = [];
    const handlers = new Map<string, (event: unknown) => void>();
    const unsubscribed: string[] = [];
    const changes: number[] = [];
    const calls: string[] = [];
    // A host key of a known private half, so its bytes can be looked for.
    const hostPrivate = Buffer.alloc(32, 7);
    const host: HostSessionKey = newHostSessionKey(hostPrivate);
    const tab = newHostSessionKey();
    const sessions = new HostSessions({
      clock: { now: () => NOW, elapsed: () => NOW, schedule: () => () => undefined },
      logger,
      identity: IDENTITY.privateKey,
      newKey: () => host,
      own: () => ({ stage: 'beta', acct: ACCT, hst: HST, keys: KEYS, grants: [], ocal: CAL, grantsAt: NOW }),
      sharing: () => false,
      hostToken: () => 'host-token',
      subscribe: (channel, onEvent) => {
        handlers.set(channel, onEvent);
        return Promise.resolve({ ok: true });
      },
      unsubscribe: (channel) => {
        unsubscribed.push(channel);
      },
      lane: () => ({
        enqueue: (_kind, event) => {
          events.push(event);
          return true;
        },
        waiting: () => 0,
        remove: () => undefined,
      }),
      renewForGrants: () => {
        calls.push('renew');
        return Promise.resolve(false);
      },
      publishCapped: () => {
        calls.push('publishCapped');
      },
      telemetry: () => true,
      caps: () => ({ memory: 'os', unified: false }),
      sample: () => Promise.resolve(undefined),
      changed: (count) => {
        changes.push(count);
      },
    });
    await sessions.ring({ knd: 'ring', jti: 'j1', sid: SID, cal: CAL, srol: 'owner', tpk: tab.publicKey, exp: 0 });
    const hello = JSON.parse(events[0] ?? 'null') as { pk: string };
    const hostKey = Buffer.from(hello.pk, 'base64url');
    const signed = transcript({
      stage: 'beta',
      status: 'ok',
      role: 'owner',
      acct: ACCT,
      hst: HST,
      sid: SID,
      cal: CAL,
      tabKey: tab.publicKey,
      hostKey,
    });
    const secret = tab.secretWith(hostKey);
    const keys = directionKeys(secret, signed);
    const token = tabToken();
    // The keys the session used, none of which may be seen anywhere but in the cipher.
    const forbidden = [hostPrivate, secret, keys.tabToHost, keys.hostToTab].flatMap(spellings).concat([token]);

    const send = (frame: Record<string, unknown>, counter: number, key = keys.tabToHost): void => {
      handlers.get(IN)?.(JSON.parse(seal(key, counter, IN, Buffer.from(JSON.stringify(frame), 'utf8'))));
    };
    send({ k: 'open', token }, 0);
    send({ k: 'heartbeat', token }, 1);
    send({ k: 'heartbeat', token }, 1);
    send({ k: 'ping' }, 2);
    // Two frames that fail authentication, and a third that ends the session: the log lines of a failing session.
    [3, 4, 5].forEach((counter) => {
      send({ k: 'heartbeat', token }, counter, Buffer.alloc(32, 1));
    });
    expect(sessions.size).toBe(0);
    expect(unsubscribed).toEqual([IN]);
    expect(changes).toEqual([1, 0]);
    expect(calls).toEqual([]);
    // The open and the heartbeat answered (upload-10mb-failure instrumentation), then each drop logged with its reason
    // (the web plan cloud-connect-live-channels A10): the repeated counter, the unknown kind and the first of the three
    // that fail authentication, the other two in the same second counted only (the review of relay-drops, I1), then the
    // close.
    expect(logger.entries.map((entry) => entry.event)).toEqual([
      'cloud.session_opened',
      'cloud.heartbeat_answered',
      ...Array<string>(3).fill('cloud.frame_dropped'),
      'cloud.session_published',
      'cloud.session_closed',
    ]);

    const everything = dump({ log: logger.entries, published: events, counts: [...sessions.counts] });
    expect(everything).toContain('auth-failures');
    forbidden.forEach((spelling) => {
      expect(everything).not.toContain(spelling);
    });
    // What is published in the clear besides the envelope is the hello and its public key: no private or derived half.
    expect(events.map((event) => Object.keys(JSON.parse(event) as object).sort(byCodeUnit))).toEqual([
      ['pk', 'sig', 'st', 'v'],
      ['c', 'n', 'v'],
      ['c', 'n', 'v'],
    ]);
  });
});

describe("the relay's source (R13; A7)", () => {
  const CLOUD = join(import.meta.dirname, '..', '..', 'src', 'daemon', 'cloud');
  const modules = readdirSync(CLOUD)
    .filter((name) => RELAY_MODULE.test(name))
    .sort(byCodeUnit);
  const source = (name: string): string => readFileSync(join(CLOUD, name), 'utf8');

  it('names the relay’s modules, so a new one is found by this scan', () => {
    expect(modules).toEqual([
      'relay-api.ts',
      'relay-crypto.ts',
      'relay-frames.ts',
      'relay-hold.ts',
      'relay-kept.ts',
      'relay-notice.ts',
      'relay-sessions.ts',
      'relay-settings.ts',
      'relay-socket.ts',
      'relay-state.ts',
      'relay-websocket.ts',
      'relay.ts',
    ]);
  });

  it('lets only the settings file write to disk, and no module print', () => {
    const writes = modules.filter((name) => WRITES.test(source(name)));
    expect(writes).toEqual(['relay-settings.ts']);
    const printing = modules.filter((name) => PRINTS.test(source(name)));
    expect(printing).toEqual([]);
  });

  it('writes in its log only the lines and fields listed here, none of which is a key, a secret or a token', () => {
    const lines = modules.flatMap((name) =>
      [...source(name).matchAll(LOG_CALL)].map((match) => {
        const fields = (match[2] ?? '')
          .split(',')
          .map((field) => field.trim().split(':')[0] ?? '')
          .filter((field) => field !== '')
          .sort(byCodeUnit);
        return `${name} ${match[1] ?? ''} {${fields.join(', ')}}`;
      }),
    );
    const sorted = [...lines].sort(byCodeUnit);
    expect(sorted).toEqual([
      // A page's bye waiting for the frames sealed below it (the stage run stg-mxstckac-a6c4c4, S21): their counters, which
      // travel in the clear, and the bound.
      'relay-sessions.ts cloud.bye_waiting {cal, missing, n, session, waitMs}',
      'relay-sessions.ts cloud.close_hook_failed {cal, error, hook, session}',
      // The same: an event AppSync brought for a session already closed, its kind once it reads as a frame (else null)
      // and its counter, never its contents.
      'relay-sessions.ts cloud.frame_after_close {cal, closedAgoMs, kind, n, reason, session}',
      // A frame the reader refused: its reason (a fixed word) and how many were refused since the last line, never the frame.
      // Since the stage run stg-mxsuaig2-0c3319 (2026-12-18), a page's frame dropped also names its session's tag and its
      // counter, which travel in the clear; never the frame.
      'relay-sessions.ts cloud.frame_dropped {cal, kind, n, reason, session, skipped, why}',
      // A line a second for each session and reason, or each ring's session and reason, `skipped` the drops since the last
      // (the review of relay-drops, I1).
      'relay-sessions.ts cloud.frame_dropped {cal, kind, n, reason, session, skipped}',
      // Review L5 of 2dde40636: acting on a held frame threw; the kind, the caller's id and the error, which the
      // daemon's own code raised, never a frame's key or token.
      'relay-sessions.ts cloud.frame_failed {cal, error, kind}',
      // A tab frame over its kind's rate, held for its turn (the stage run stg-mxsrrnb1-a03c87, 2026-12-18): its kind and
      // counter, which travel in the clear, and how many of its kind wait.
      'relay-sessions.ts cloud.frame_held {cal, kind, n, session, waiting}',
      // The web plan stage-e2e.md, R25: a telemetry, ch_list, apps or app_job frame's own fields, which carry no key.
      // Its session's tag and its counter, which travels in the clear, match it to the frame on the page's socket.
      'relay-sessions.ts cloud.frame_sent {frame, kind, n, queued, session}',
      // A request whose cancel came first (cloud-relay.md, the frames' order): its kind and two counters, which travel in
      // the clear, the caller's id and the session's tag.
      'relay-sessions.ts cloud.frame_stale {cal, kind, n, newest, session}',
      // R20 as amended 2026-12-06: a kind's name and its bound, and the caller's id, which carry no key.
      'relay-sessions.ts cloud.frames_flooded {cal, kind, limit}',
      // upload-10mb-failure instrumentation: a heartbeat answered, its session's tag (a hash of its id) and age.
      'relay-sessions.ts cloud.frames_repeated {after, cal, missing, repeated, session, waiting}',
      // Since the stage run stg-mxsrrnb1-a03c87 (2026-12-18): its counter, its proof's exp and the exp the session is held
      // to, whole seconds; never the proof.
      'relay-sessions.ts cloud.heartbeat_answered {ageMs, cal, exp, holdsTo, n, queued, session}',
      // How AppSync answered the host's publishes (the live-session loss of 2026-12-10): kinds, counts, codes, times.
      'relay-sessions.ts cloud.hello_published {attempt, cal, ms, session, sinceRingMs}',
      // A hello or a frame published again, and one no longer kept: counters, which travel in the clear, and counts.
      'relay-sessions.ts cloud.hello_repeated {cal, repeat, session, sinceRingMs}',
      'relay-sessions.ts cloud.host_bye_unsent {code, why}',
      // The page's own trace lines, printable ASCII its writer holds to no name, byte or token (the web's trace).
      'relay-sessions.ts cloud.page_trace {about, ageMs, cal, lines, session}',
      'relay-sessions.ts cloud.publish_failed {accepted, attempt, cal, code, dropped, kinds, ms, session}',
      'relay-sessions.ts cloud.repeat_refused {cal, newest, oldest, refused, session}',
      // Review L1 of 00b42c194: a sample the frame writer refuses, its error alone.
      // Fleet-readings step 7's review, M3: one session's window frame refused, with its session's tag.
      'relay-sessions.ts cloud.sample_send_failed {error, session}',
      'relay-sessions.ts cloud.sample_send_failed {error}',
      // upload-10mb-failure instrumentation: the close with the session's age, time open, last frame and frames read, and
      // for a close `replaced` the session that replaced it.
      'relay-sessions.ts cloud.session_closed {ageMs, byAgeMs, byLastFrameAgoMs, bySession, cal, frames, lastFrameAgoMs, open, openMs, reason, session}',
      'relay-sessions.ts cloud.session_opened {cal, purpose, replaces, ringToOpenMs, role, session}',
      'relay-sessions.ts cloud.session_publish_stopped {cal, code, session}',
      'relay-sessions.ts cloud.session_published {accepted, cal, lastAcceptedAgoMs, lost, refused, requests, sealed, session, slowestMs, unanswered}',
      // The optional sample fields a page reads (cloud-relay.md, Telemetry): names, never a key; and the ms from its open
      // (fleet-readings R8's afterOpenMs).
      'relay-sessions.ts cloud.session_reads {afterOpenMs, cal, sample, session}',
      // A proof in an open or a heartbeat refused (the same run): why, the exp it claims (read unchecked) and the exp the
      // session is held to, and how long since one was accepted; never the proof. A line a second at most, with
      // `skipped` (the review of relay-log, M4).
      'relay-sessions.ts cloud.token_refused {acceptedAgoMs, cal, exp, holdsTo, kind, n, problem, session, skipped}',
      // The owner, 2026-12-09 (resilient to dropped connections): a connection's open, close and loss — which socket,
      // the Event API's real-time host name, times, counts and bounds, the close's code and reason as AppSync or the
      // route gave them, and the socket's error message (node's, or relay-websocket.ts's own refusal) — never a token,
      // which travels only in the handshake's subprotocol and each request's authorization.
      // AppSync's word that an event was not delivered to this host: its error types, never an event.
      'relay-socket.ts cloud.relay_broadcast_error {errors, socket}',
      'relay-socket.ts cloud.relay_connection_closed {keepAlives, lastHeardAt, longestSilenceMs, openMs, openedAt, silenceBoundMs, sinceHeardMs, socket, subscriptions, waiting}',
      'relay-socket.ts cloud.relay_connection_lost {code, detail, keepAlives, lastHeardAt, longestSilenceMs, openMs, openedAt, reason, silenceBoundMs, sinceHeardMs, socket, subscriptions, waiting, why}',
      'relay-socket.ts cloud.relay_connection_opened {connectionTimeoutMs, handshakeMs, realtime, silenceBoundMs, socket}',
      // The stage run stg-mxsuaig2-0c3319: an event for a subscription the connection does not route, once for each id, and whether it is one
      // it left; never the event.
      'relay-socket.ts cloud.relay_event_unrouted {left, socket}',
      // The same: the doorbell's loss, its subscribe's end, and each reconnect scheduled, as counts, codes and delays.
      'relay.ts cloud.doorbell_lost {sessions}',
      'relay.ts cloud.doorbell_refused {code}',
      'relay.ts cloud.doorbell_subscribe_ended {outcome}',
      'relay.ts cloud.doorbell_unanswered {}',
      // The same run: a doorbell notice dropped, the check's word or `capped`, a line a minute for each; never the notice.
      'relay.ts cloud.notice_dropped {reason, skipped}',
      'relay.ts cloud.relay_capped {scope, until}',
      'relay.ts cloud.relay_connect_failed {detail}',
      'relay.ts cloud.relay_off {}',
      'relay.ts cloud.relay_reconnect_scheduled {after, delayMs, failures}',
      'relay.ts cloud.relay_settings_unreadable {error}',
      'relay.ts cloud.relay_status_failed {error}',
      'relay.ts cloud.relay_token_failed {error}',
      'relay.ts cloud.relay_unbound {reason}',
    ]);
  });
});
