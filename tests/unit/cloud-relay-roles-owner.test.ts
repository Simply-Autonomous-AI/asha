// A kind registered for the owner only (the web plan cloud-connect-sharing A6, R11). Every kind a tab sends is open to
// both roles in the real registry, so this file hands the sessions a test registry in which `heartbeat` names `owner`
// alone, and holds that an operator session's heartbeat is dropped and counted and answered with nothing, while the
// owner's is acted on, each session going on with the kinds still open to it.

import { createSign, generateKeyPairSync } from 'node:crypto';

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
import type * as Frames from '../../src/daemon/cloud/relay-frames.js';
import { relayKeys } from '../../src/daemon/cloud/relay-notice.js';
import { HostSessions } from '../../src/daemon/cloud/relay-sessions.js';
import { RecordingLogger } from '../helpers/fakes.js';

vi.mock('../../src/daemon/cloud/relay-frames.js', async (importOriginal) => {
  const real = await importOriginal<typeof Frames>();
  return {
    ...real,
    readTabFrame: (plain: Buffer): ReturnType<typeof Frames.readTabFrame> => {
      const read = real.readTabFrame(plain);
      return read.ok && read.kind.kind === 'heartbeat'
        ? { ...read, kind: { ...read.kind, roles: ['owner' as const] } }
        : read;
    },
  };
});

const NOW = Date.parse('2026-11-28T12:00:00.000Z');
const IDENTITY = generateKeyPairSync('ed25519');
const RSA = generateKeyPairSync('rsa', { modulusLength: 2048 });
const KEYS = relayKeys([{ kid: 'k1', publicKey: RSA.publicKey.export({ type: 'spki', format: 'pem' }).toString() }]);
const ACCT = 'a1'.repeat(20);
const HST = '0f'.repeat(16);
const OWNER_CAL = 'ca'.repeat(20);
const OPERATOR_CAL = 'cb'.repeat(20);
const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');

function tabToken(sid: string, cal: string): string {
  const iat = NOW / 1000;
  const input = `${b64({ alg: 'RS256', kid: 'k1', typ: 'sa-relay+jwt' })}.${b64({
    aud: 'sa-relay',
    rol: 'tab',
    acct: ACCT,
    hst: HST,
    stg: 'beta',
    iat,
    exp: iat + 300,
    sid,
    cal,
  })}`;
  return `${input}.${createSign('RSA-SHA256').update(input).sign(RSA.privateKey).toString('base64url')}`;
}

const published: { channel: string; kind: string; event: string }[] = [];
const handlers = new Map<string, (event: unknown) => void>();
const unsubscribed: string[] = [];
const changes: number[] = [];
const calls: string[] = [];
/** What the channel relay was handed: each frame's session and kind (the applications' `app_req` among them). */
const told: string[] = [];
const sessions = new HostSessions({
  clock: { now: () => NOW, elapsed: () => NOW, schedule: () => () => undefined },
  logger: new RecordingLogger(),
  identity: IDENTITY.privateKey,
  newKey: () => newHostSessionKey(),
  own: () => ({
    stage: 'beta',
    acct: ACCT,
    hst: HST,
    keys: KEYS,
    grants: [{ cal: OPERATOR_CAL, role: 'operator', userName: 'bea' }],
    ocal: OWNER_CAL,
    grantsAt: NOW,
  }),
  sharing: () => true,
  hostToken: () => 'host-token',
  subscribe: (channel, onEvent) => {
    handlers.set(channel, onEvent);
    return Promise.resolve({ ok: true });
  },
  unsubscribe: (channel) => {
    unsubscribed.push(channel);
  },
  lane: (lane) => ({
    enqueue: (kind, event) => {
      published.push({ channel: lane.channel, kind: kind.kind, event });
      return true;
    },
    waiting: () => 0,
    remove: () => {
      calls.push(`remove ${lane.channel}`);
    },
  }),
  renewForGrants: () => {
    calls.push('renew');
    return Promise.resolve(false);
  },
  publishCapped: () => {
    calls.push('publishCapped');
  },
  telemetry: () => false,
  caps: () => ({ memory: 'os', unified: false }),
  sample: () => Promise.resolve(undefined),
  changed: (count) => {
    changes.push(count);
  },
  channels: {
    opened: () => undefined,
    heard: () => undefined,
    frame: (sid, frame) => {
      told.push(`${sid} ${frame.kind}`);
    },
    closed: () => undefined,
  },
});

/** A session rung for `cal` as `srol`: its sealed sender, and the kinds of what the host said to it after `hello`. */
async function session(sid: string, cal: string, srol: 'owner' | 'operator') {
  const tab: HostSessionKey = newHostSessionKey();
  const inChannel = `/in/${ACCT}/${HST}/${sid}`;
  const outChannel = `/out/${ACCT}/${HST}/${sid}`;
  await sessions.ring({ knd: 'ring', jti: `j${sid}`, sid, cal, srol, tpk: tab.publicKey, exp: 0 });
  const helloEvent = published.find((each) => each.channel === outChannel && each.kind === 'hello');
  const hello = JSON.parse(helloEvent?.event ?? 'null') as { pk: string };
  const hostKey = Buffer.from(hello.pk, 'base64url');
  const signed = transcript({
    stage: 'beta',
    status: 'ok',
    role: srol,
    acct: ACCT,
    hst: HST,
    sid,
    cal,
    tabKey: tab.publicKey,
    hostKey,
  });
  const keys = directionKeys(tab.secretWith(hostKey), signed);
  let counter = 0;
  return {
    send: (frame: Record<string, unknown>): void => {
      const event: unknown = JSON.parse(
        seal(keys.tabToHost, counter, inChannel, Buffer.from(JSON.stringify(frame), 'utf8')),
      );
      counter += 1;
      handlers.get(inChannel)?.(event);
    },
    said: (): unknown[] =>
      published
        .filter((each) => each.channel === outChannel && each.kind !== 'hello')
        .map((each) => {
          const envelope = readEnvelope(JSON.parse(each.event));
          const plain = envelope === undefined ? undefined : openEnvelope(keys.hostToTab, outChannel, envelope);
          return (JSON.parse(plain?.toString('utf8') ?? 'null') as { k: string }).k;
        }),
  };
}

describe('a kind registered for the owner only (the web plan cloud-connect-sharing A6, R11)', () => {
  it("drops and counts an operator session's frame of it, and acts on the owner's", async () => {
    const ownerSid = '5e'.repeat(16);
    const operatorSid = '6f'.repeat(16);
    const owner = await session(ownerSid, OWNER_CAL, 'owner');
    const operator = await session(operatorSid, OPERATOR_CAL, 'operator');
    expect(sessions.size).toBe(2);
    owner.send({ k: 'open', token: tabToken(ownerSid, OWNER_CAL) });
    operator.send({ k: 'open', token: tabToken(operatorSid, OPERATOR_CAL) });
    operator.send({ k: 'heartbeat', token: tabToken(operatorSid, OPERATOR_CAL) });
    expect(sessions.counts.get('role-may-not-send')).toBe(1);
    expect(operator.said()).toEqual(['caps']);
    owner.send({ k: 'heartbeat', token: tabToken(ownerSid, OWNER_CAL) });
    expect(owner.said()).toEqual(['caps', 'heartbeat_ack']);
    expect(sessions.counts.get('role-may-not-send')).toBe(1);
    // The operator goes on with the kinds still open to it.
    operator.send({ k: 'bye' });
    expect(sessions.size).toBe(1);
    // The operator's session alone is closed: its channel left and its lane taken out, the owner's kept.
    expect(unsubscribed).toEqual([`/in/${ACCT}/${HST}/${operatorSid}`]);
    expect(changes).toEqual([1, 2, 1]);
    expect(calls).toEqual([`remove /out/${ACCT}/${HST}/${operatorSid}`]);
  });
});

describe("an application's request, open to both roles in the real registry (docs/plans/archive/applications.md R62, A45; the Part 2 list S1)", () => {
  it("hands an operator session's app_req and the owner's to the channel relay, which refuses the operator's (channel-relay.ts, appRequest)", async () => {
    const ownerSid = '7a'.repeat(16);
    const operatorSid = '8b'.repeat(16);
    const owner = await session(ownerSid, OWNER_CAL, 'owner');
    const operator = await session(operatorSid, OPERATOR_CAL, 'operator');
    owner.send({ k: 'open', token: tabToken(ownerSid, OWNER_CAL) });
    operator.send({ k: 'open', token: tabToken(operatorSid, OPERATOR_CAL) });
    const before = sessions.counts.get('role-may-not-send') ?? 0;
    operator.send({ k: 'app_req', rid: 'r1', op: 'state', app: 'image-generation' });
    // The registry names both roles, so the sessions count nothing and hand the frame on; the channel relay refuses it.
    expect(sessions.counts.get('role-may-not-send') ?? 0).toBe(before);
    expect(operator.said()).toEqual(['caps']);
    expect(told).toEqual([`${operatorSid} app_req`]);
    owner.send({ k: 'app_req', rid: 'r2', op: 'launch', app: 'image-generation' });
    expect(told).toEqual([`${operatorSid} app_req`, `${ownerSid} app_req`]);
    expect(sessions.counts.get('role-may-not-send') ?? 0).toBe(before);
    // An extra key, a bad rid and a bad slug: each dropped and counted, nothing handed on.
    const bad = sessions.counts.get('bad-frame') ?? 0;
    owner.send({ k: 'app_req', rid: 'r3', op: 'state', app: 'image-generation', team: 'x' });
    owner.send({ k: 'app_req', rid: 'r-4', op: 'state', app: 'image-generation' });
    owner.send({ k: 'app_req', rid: 'r5', op: 'state', app: 'Bad' });
    expect(sessions.counts.get('bad-frame')).toBe(bad + 3);
    expect(told).toEqual([`${operatorSid} app_req`, `${ownerSid} app_req`]);
  });
});
