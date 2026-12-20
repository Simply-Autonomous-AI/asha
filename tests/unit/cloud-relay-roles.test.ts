// A frame of a kind the session's role may not send (Cloud Connect 2, the web plan's R20; A9's "one of a kind a test
// registry closes to the session's role"). Every kind a tab sends is registered to the owner today, and the owner is the
// only role a session has, so the refusal cannot be reached with the real registry: this file hands the sessions a test
// registry in which `heartbeat` is closed to every role, and holds that the host drops and counts the frame, answers
// nothing, and goes on with the kinds that are still open to the role.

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
      return read.ok && read.kind.kind === 'heartbeat' ? { ...read, kind: { ...read.kind, roles: [] } } : read;
    },
  };
});

const NOW = Date.parse('2026-11-28T12:00:00.000Z');
const IDENTITY = generateKeyPairSync('ed25519');
const RSA = generateKeyPairSync('rsa', { modulusLength: 2048 });
const KEYS = relayKeys([{ kid: 'k1', publicKey: RSA.publicKey.export({ type: 'spki', format: 'pem' }).toString() }]);
const ACCT = 'a1'.repeat(20);
const HST = '0f'.repeat(16);
const CAL = 'ca'.repeat(20);
const SID = '5e'.repeat(16);
const IN = `/in/${ACCT}/${HST}/${SID}`;
const OUT = `/out/${ACCT}/${HST}/${SID}`;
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

describe("a frame of a kind the session's role may not send (R20; A9)", () => {
  it('is dropped and counted and answered with nothing, while the kinds still open to the role are acted on', async () => {
    const published: { kind: string; event: string }[] = [];
    const handlers = new Map<string, (event: unknown) => void>();
    const unsubscribed: string[] = [];
    const changes: number[] = [];
    const calls: string[] = [];
    const sessions = new HostSessions({
      clock: { now: () => NOW, elapsed: () => NOW, schedule: () => () => undefined },
      logger: new RecordingLogger(),
      identity: IDENTITY.privateKey,
      newKey: () => newHostSessionKey(),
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
      lane: (lane) => ({
        enqueue: (kind, event) => {
          published.push({ kind: kind.kind, event });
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
    });
    const tab: HostSessionKey = newHostSessionKey();
    await sessions.ring({ knd: 'ring', jti: 'j1', sid: SID, cal: CAL, srol: 'owner', tpk: tab.publicKey, exp: 0 });
    const hello = JSON.parse(published[0]?.event ?? 'null') as { pk: string };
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
    const keys = directionKeys(tab.secretWith(hostKey), signed);
    let counter = 0;
    const send = (frame: Record<string, unknown>): void => {
      const event: unknown = JSON.parse(seal(keys.tabToHost, counter, IN, Buffer.from(JSON.stringify(frame), 'utf8')));
      counter += 1;
      handlers.get(IN)?.(event);
    };
    const said = (): unknown[] =>
      published.slice(1).map((each) => {
        const envelope = readEnvelope(JSON.parse(each.event));
        const plain = envelope === undefined ? undefined : openEnvelope(keys.hostToTab, OUT, envelope);
        return (JSON.parse(plain?.toString('utf8') ?? 'null') as { k: string }).k;
      });

    send({ k: 'open', token: tabToken() });
    expect(said()).toEqual(['caps']);
    send({ k: 'heartbeat', token: tabToken() });
    send({ k: 'heartbeat', token: tabToken() });
    expect(sessions.counts.get('role-may-not-send')).toBe(2);
    // The role is checked before the rate: nothing else is counted.
    expect([...sessions.counts.keys()]).toEqual(['role-may-not-send']);
    expect(said()).toEqual(['caps']);
    expect(sessions.size).toBe(1);
    expect([unsubscribed, changes, calls]).toEqual([[], [1], []]);
    send({ k: 'bye' });
    expect(sessions.size).toBe(0);
    expect(unsubscribed).toEqual([IN]);
    expect(changes).toEqual([1, 0]);
    expect(calls).toEqual([`remove ${OUT}`]);
  });
});
