// The live session's handshake, frames and registry, the host's side (Cloud Connect 2, the web plan's R11 to R14, R20,
// R41; A7, A9, A19's registry clause), held to the website's own test vectors. `tests/fixtures/cloud/relay-vectors.json`
// is the website's `tests/unit/fixtures/relay-vectors.json` (written by its `tools/relay-vectors.ts` with `node:crypto`
// alone; `web` 6c8d492) less `derived.sharedSecret`, which the public release's secret scan refuses as a key literal,
// as Cloud Connect 1's copy of its vector left out its private key. The copy's fields are pinned by their SHA-256 as
// computed from the website's file, and the left-out secret by the SHA-256 of its bytes, which the host's own ECDH must
// reproduce: so the two ends cannot drift apart unseen.

import { createHash, createPrivateKey, generateKeyPairSync, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  directionKeys,
  isPoint,
  newHostSessionKey,
  nonce,
  openEnvelope,
  paddedSize,
  readEnvelope,
  ReplayWindow,
  seal,
  signHello,
  transcript,
  type TranscriptInput,
} from '../../src/daemon/cloud/relay-crypto.js';
import {
  FRAME_KINDS,
  KindRates,
  RECEIVE_TOLERANCE,
  holdLimit,
  kindIn,
  kindOf,
  readTabFrame,
  registryProblems,
  writeHostFrame,
  type FrameKind,
} from '../../src/daemon/cloud/relay-frames.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { canonicalBytes } from '../../src/daemon/cloud/signature.js';

const FILE = join(import.meta.dirname, '..', 'fixtures', 'cloud', 'relay-vectors.json');
/**
 * SHA-256 of `JSON.stringify` of the website's file (`web` 6c8d492) with `derived.sharedSecret` left out and its `note`
 * naming the website's plan by name, not by a path this repository's plan-citation check would read as its own.
 */
const FIELDS_SHA256 = '33900534cefaa64a854de1f05273bbbe4ee9242bc85ce2dc184e7cab9953c1eb';
/** SHA-256 of the website's `derived.sharedSecret`, as bytes. */
const EXPECTED_DIGEST_HEX = '006a70a94bc6a283d1ec66cf9aa7dd59ccd9729e85a8ea24fbee196b8fa580f2';

interface Vectors {
  session: { stage: 'beta'; role: 'owner'; acct: string; hst: string; sid: string; cal: string };
  keys: Record<
    | 'hostIdentitySeed'
    | 'hostIdentityPublic'
    | 'tabEcdhPrivate'
    | 'tabEcdhPublic'
    | 'hostEcdhPrivate'
    | 'hostEcdhPublic',
    string
  >;
  hello: {
    transcriptOk: string;
    transcriptBusy: string;
    ok: Record<string, unknown>;
    busy: Record<string, unknown>;
    canonicalRequest: string;
  };
  derived: Record<'salt' | 'tabToHost' | 'hostToTab', string>;
  nonces: Record<string, string>;
  padding: Record<string, number>;
  frames: {
    channels: { in: string; out: string };
    heartbeatAt0: { plain: string; event: string };
    capsAt0: { plain: string; event: string };
    sampleAt1: { plain: string; event: string };
    sampleAt4294967296: { plain: string; event: string };
  };
}

const TEXT = readFileSync(FILE, 'utf8');
const V = JSON.parse(TEXT) as Vectors;
const b = (text: string): Buffer => Buffer.from(text, 'base64url');
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const IDENTITY = createPrivateKey({
  key: Buffer.concat([ED25519_PKCS8_PREFIX, b(V.keys.hostIdentitySeed)]),
  format: 'der',
  type: 'pkcs8',
});
const HIGH_COUNTER = 4_294_967_296;

function input(status: 'ok' | 'busy'): TranscriptInput {
  return { ...V.session, status, tabKey: b(V.keys.tabEcdhPublic), hostKey: b(V.keys.hostEcdhPublic) };
}

describe('the shared vectors', () => {
  it("are the website's, less the shared secret: their fields hash to the pinned value", () => {
    expect(Object.keys(V.derived)).toEqual(['salt', 'tabToHost', 'hostToTab']);
    expect(
      createHash('sha256')
        .update(JSON.stringify(JSON.parse(TEXT)))
        .digest('hex'),
    ).toBe(FIELDS_SHA256);
  });
});

describe('the transcript and the hello (R11)', () => {
  it('is the 224 bytes the vectors give, for ok and for busy', () => {
    expect(transcript(input('ok')).toString('base64url')).toBe(V.hello.transcriptOk);
    expect(transcript(input('busy')).toString('base64url')).toBe(V.hello.transcriptBusy);
    expect(transcript(input('ok'))).toHaveLength(224);
  });

  it('puts the role in its 22nd byte, owner 1 and operator 2 (Cloud Connect 5), and changes nothing else', () => {
    const owner = transcript(input('ok'));
    const operator = transcript({ ...input('ok'), role: 'operator' });
    expect([owner[21], operator[21]]).toEqual([1, 2]);
    expect(Buffer.concat([operator.subarray(0, 21), operator.subarray(22)])).toEqual(
      Buffer.concat([owner.subarray(0, 21), owner.subarray(22)]),
    );
  });

  it('is signed by the bound identity key into the exact hello events the vectors give', () => {
    expect(signHello(IDENTITY, input('ok')).event).toEqual(V.hello.ok);
    expect(signHello(IDENTITY, input('busy')).event).toEqual(V.hello.busy);
  });

  it('refuses a field of the wrong length or case, and a key that is not a point on P-256', () => {
    const offCurve = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]);
    const compressed = b(V.keys.tabEcdhPublic).subarray(0, 33);
    expect(() => transcript({ ...input('ok'), acct: 'aa'.repeat(19) })).toThrow(
      new Error("a transcript's acct is not 20 bytes of lower-case hex"),
    );
    expect(() => transcript({ ...input('ok'), hst: V.session.hst.toUpperCase() })).toThrow(
      new Error("a transcript's hst is not 16 bytes of lower-case hex"),
    );
    expect(() => transcript({ ...input('ok'), tabKey: offCurve })).toThrow(
      new Error("a transcript's tab key is not a 65-byte uncompressed point on P-256"),
    );
    expect(() => transcript({ ...input('ok'), hostKey: compressed })).toThrow(
      new Error("a transcript's host key is not a 65-byte uncompressed point on P-256"),
    );
    expect(isPoint(offCurve)).toBe(false);
    expect(isPoint(compressed)).toBe(false);
    expect(isPoint(Buffer.concat([b(V.keys.tabEcdhPublic), Buffer.from([0])]))).toBe(false);
    expect(isPoint(b(V.keys.tabEcdhPublic))).toBe(true);
  });

  it('can never be read as a signed request, nor a signed request as a transcript', () => {
    // A request's signed text starts with an upper-case method and a line break; the label's lower-case letters and
    // dashes are refused as a method, so no request the host signs begins with the label.
    expect(() =>
      canonicalBytes({ method: 'sa-relay-hello-v1', path: '/', rawQuery: '', body: '', timestamp: '1' }),
    ).toThrow('cannot sign the method');
    const request = b(V.hello.canonicalRequest);
    expect(request.subarray(0, 17).toString('utf8')).not.toBe('sa-relay-hello-v1');
    expect(request).not.toHaveLength(224);
  });
});

describe('the session keys (R12, R13)', () => {
  it("are the vectors' secret and two direction keys, from the host's side", () => {
    const host = newHostSessionKey(b(V.keys.hostEcdhPrivate));
    expect(host.publicKey.toString('base64url')).toBe(V.keys.hostEcdhPublic);
    const secret = host.secretWith(b(V.keys.tabEcdhPublic));
    expect(createHash('sha256').update(secret).digest('hex')).toBe(EXPECTED_DIGEST_HEX);
    expect(createHash('sha256').update(b(V.hello.transcriptOk)).digest('base64url')).toBe(V.derived.salt);
    const keys = directionKeys(secret, b(V.hello.transcriptOk));
    expect(keys.tabToHost.toString('base64url')).toBe(V.derived.tabToHost);
    expect(keys.hostToTab.toString('base64url')).toBe(V.derived.hostToTab);
  });

  it('refuses a tab key that is not a point, and makes a fresh pair each session', () => {
    const host = newHostSessionKey();
    expect(() => host.secretWith(Buffer.alloc(65, 4))).toThrow('not a 65-byte uncompressed point');
    expect(newHostSessionKey().publicKey.equals(host.publicKey)).toBe(false);
    expect(isPoint(host.publicKey)).toBe(true);
  });
});

describe('frames (R12, R14)', () => {
  const keys = (): ReturnType<typeof directionKeys> =>
    directionKeys(
      newHostSessionKey(b(V.keys.hostEcdhPrivate)).secretWith(b(V.keys.tabEcdhPublic)),
      b(V.hello.transcriptOk),
    );

  it('use the nonces the vectors give for counters 0, 1 and 2^32, and refuse a counter out of range', () => {
    for (const counter of [0, 1, HIGH_COUNTER])
      expect(nonce(counter).toString('base64url')).toBe(V.nonces[String(counter)]);
    expect(() => nonce(-1)).toThrow('a frame counter is a whole number');
    expect(() => nonce(2 ** 48)).toThrow('a frame counter is a whole number');
    expect(() => nonce(1.5)).toThrow('a frame counter is a whole number');
  });

  it('pad at each step as the vectors give', () => {
    for (const [length, size] of Object.entries(V.padding)) expect(paddedSize(Number(length))).toBe(size);
  });

  it('seal the host frames into the exact events the vectors give', () => {
    const { hostToTab } = keys();
    const out = V.frames.channels.out;
    expect(seal(hostToTab, 0, out, Buffer.from(V.frames.capsAt0.plain))).toBe(V.frames.capsAt0.event);
    expect(seal(hostToTab, 1, out, Buffer.from(V.frames.sampleAt1.plain))).toBe(V.frames.sampleAt1.event);
    expect(seal(hostToTab, HIGH_COUNTER, out, Buffer.from(V.frames.sampleAt4294967296.plain))).toBe(
      V.frames.sampleAt4294967296.event,
    );
  });

  it("open the tab's heartbeat the vectors seal, and nothing under the wrong key or channel, or tampered", () => {
    const { tabToHost, hostToTab } = keys();
    const envelope = readEnvelope(JSON.parse(V.frames.heartbeatAt0.event));
    if (envelope === undefined) throw new Error("the vectors' heartbeat is not an envelope");
    expect(envelope.counter).toBe(0);
    expect(openEnvelope(tabToHost, V.frames.channels.in, envelope)?.toString('utf8')).toBe(V.frames.heartbeatAt0.plain);
    expect(openEnvelope(hostToTab, V.frames.channels.in, envelope)).toBeUndefined();
    expect(openEnvelope(tabToHost, V.frames.channels.out, envelope)).toBeUndefined();
    const tampered = Buffer.from(envelope.sealed);
    tampered[0] = (tampered[0] ?? 0) ^ 1;
    expect(openEnvelope(tabToHost, V.frames.channels.in, { counter: 0, sealed: tampered })).toBeUndefined();
    expect(openEnvelope(tabToHost, V.frames.channels.in, { counter: 1, sealed: envelope.sealed })).toBeUndefined();
  });

  it('read only the exact envelope: a version, the counter and the ciphertext, nothing more', () => {
    const event = JSON.parse(V.frames.capsAt0.event) as Record<string, unknown>;
    expect(readEnvelope(event)).toEqual({ counter: 0, sealed: Buffer.from(String(event['c']), 'base64url') });
    expect(Object.keys(event).sort(byCodeUnit)).toEqual(['c', 'n', 'v']);
    expect(readEnvelope({ ...event, x: 1 })).toBeUndefined();
    expect(readEnvelope({ ...event, v: 2 })).toBeUndefined();
    expect(readEnvelope({ ...event, n: -1 })).toBeUndefined();
    expect(readEnvelope({ ...event, n: 1.5 })).toBeUndefined();
    expect(readEnvelope({ ...event, c: `${String(event['c'])}=` })).toBeUndefined();
    expect(readEnvelope({ ...event, c: 'AA' })).toBeUndefined();
    expect(readEnvelope([event])).toBeUndefined();
    expect(readEnvelope(null)).toBeUndefined();
  });

  it('keep a frame padded to 3 KB under 5,000 characters as an event: one metered message', () => {
    const { hostToTab } = keys();
    const event = seal(hostToTab, 0, V.frames.channels.out, Buffer.alloc(3_068, 0x61));
    expect(paddedSize(3_068)).toBe(3_072);
    expect(event.length).toBeLessThan(5_000);
  });
});

describe('the replay window (R12)', () => {
  it('takes frames in and out of order inside it, and refuses a replayed and a too-old counter', () => {
    const window = new ReplayWindow();
    for (const counter of [2, 0, 1, 70]) {
      expect(window.check(counter)).toBe('fresh');
      window.accept(counter);
    }
    expect(window.check(1)).toBe('too-old');
    expect(window.check(6)).toBe('too-old');
    expect(window.check(7)).toBe('fresh');
    expect(window.check(70)).toBe('replayed');
    expect(window.check(69)).toBe('fresh');
  });
});

describe('the frame registry (R20, R41)', () => {
  it("is the website's: six kinds, their rates and sizes (Cloud Connect 3's after them, cloud-channel-frames.test.ts)", () => {
    expect(
      FRAME_KINDS.slice(0, 6).map((each) => [
        each.kind,
        each.direction,
        each.burst,
        each.everySeconds,
        each.maxBytes,
        each.whenFull,
      ]),
    ).toEqual([
      ['open', 'tab>host', 1, 60, 2_000, 'close'],
      ['heartbeat', 'tab>host', 3, 20, 2_000, 'drop-oldest'],
      ['bye', 'tab>host', 1, 60, 64, 'drop-oldest'],
      ['caps', 'host>tab', 2, 60, 256, 'drop-oldest'],
      ['heartbeat_ack', 'host>tab', 3, 20, 64, 'drop-oldest'],
      ['telemetry', 'host>tab', 3, 10, 3_000, 'drop-oldest'],
    ]);
    // Every kind a tab sends is open to both roles but an upload's frames, the owner's alone (applications R80); the
    // application's request was the owner's alone (R62) until an application's own API opened it to the operator too
    // (the Part 2 list S1).
    expect(
      FRAME_KINDS.filter((each) => each.direction === 'tab>host').map((each) => [each.kind, each.roles?.join()]),
    ).toEqual([
      ['open', 'owner,operator'],
      ['heartbeat', 'owner,operator'],
      ['bye', 'owner,operator'],
      ['ch_action', 'owner,operator'],
      ['ch_ack', 'owner,operator'],
      ['api_req', 'owner,operator'],
      ['api_cancel', 'owner,operator'],
      ['file_req', 'owner,operator'],
      ['app_req', 'owner,operator'],
      ['up_s3', 'owner'],
      ['reads', 'owner,operator'],
      ['trace', 'owner,operator'],
      ['again', 'owner,operator'],
    ]);
    expect(registryProblems(FRAME_KINDS)).toEqual([]);
  });

  it('fails a kind over 3 KB once padded, a direction over 12 frames a second, a repeat and roles on the wrong side', () => {
    const grouped = kindOf('telemetry');
    if (grouped === undefined) throw new Error('no telemetry kind');
    // The test's own kinds are each a bucket of their own: the group is the registry's (`sample`, with `recent`).
    const base: FrameKind = {
      kind: grouped.kind,
      direction: grouped.direction,
      burst: grouped.burst,
      everySeconds: grouped.everySeconds,
      maxBytes: grouped.maxBytes,
      whenFull: grouped.whenFull,
      roles: grouped.roles,
    };
    // Once an hour, so that only its size is over: the host's direction holds 11.98 a second (Cloud Connect 3's 10.5,
    // Cloud Connect 4's file_info 1, project 2's own 0.16…, Cloud Connect 5's host_bye 0.016…; the web plan
    // cloud-connect-artifacts.md, What a session carries; console-live-fields R5's apps 0.016… and app_job 0.25; the
    // applications' app_res 0.033…, their R62), so a kind of 0.1 a second, as telemetry's own, takes it over 12, one of
    // 0.5 does too, and even one a minute does.
    const slow: FrameKind = { ...base, everySeconds: 3_600 };
    const big: FrameKind = { ...slow, kind: 'big', maxBytes: 3_069 };
    const fast: FrameKind = { ...base, kind: 'fast', everySeconds: 2 };
    const roles: FrameKind = { ...slow, kind: 'roles', roles: ['owner'] };
    expect(registryProblems([...FRAME_KINDS, big])).toEqual(['big is over 3 KB once padded']);
    expect(registryProblems([...FRAME_KINDS, fast])).toEqual([
      'the host>tab kinds add up to 12.491666666666667 frames a second, over 12',
    ]);
    expect(registryProblems([...FRAME_KINDS, slow])).toEqual(['a kind is registered twice']);
    expect(registryProblems([...FRAME_KINDS, roles])).toEqual(['roles names roles for the wrong direction']);
  });

  it("reads the tab's three kinds of their exact form, and drops anything else with its reason", () => {
    const read = (value: unknown): ReturnType<typeof readTabFrame> => readTabFrame(Buffer.from(JSON.stringify(value)));
    const sid = 'ab'.repeat(16);
    expect(read({ k: 'open', token: 't' })).toMatchObject({ ok: true, frame: { kind: 'open', token: 't' } });
    expect(read({ k: 'open', token: 't', replaces: sid })).toMatchObject({ ok: true, frame: { replaces: sid } });
    expect(read({ k: 'heartbeat', token: 't' })).toMatchObject({ ok: true, frame: { kind: 'heartbeat', token: 't' } });
    expect(read({ k: 'bye' })).toMatchObject({ ok: true, frame: { kind: 'bye' } });
    expect(read({ k: 'open', token: 't', replaces: 'x' })).toEqual({ ok: false, why: 'malformed' });
    expect(read({ k: 'heartbeat', token: '' })).toEqual({ ok: false, why: 'malformed' });
    expect(read({ k: 'bye', extra: 1 })).toEqual({ ok: false, why: 'malformed' });
    expect(read({ k: 'telemetry' })).toEqual({ ok: false, why: 'wrong-direction' });
    expect(read({ k: 'wake' })).toEqual({ ok: false, why: 'unknown-kind' });
    expect(read({ k: 'heartbeat', token: 'x'.repeat(2_000) })).toEqual({ ok: false, why: 'too-large' });
    expect(readTabFrame(Buffer.from([0xff, 0xfe]))).toEqual({ ok: false, why: 'malformed' });
    expect(read([1])).toEqual({ ok: false, why: 'malformed' });
  });

  it("writes the host's frames as the vectors' plaintexts, and refuses one over its size", () => {
    const sample = JSON.parse(V.frames.sampleAt1.plain) as Record<string, unknown>;
    expect(
      writeHostFrame({ kind: 'caps', caps: { telemetry: true, memory: 'vm_stat', unified: true } }).toString('utf8'),
    ).toBe(V.frames.capsAt0.plain);
    expect(
      writeHostFrame({
        kind: 'telemetry',
        sample: {
          cpuLoad: sample['cpuLoad'] as number,
          memUsed: sample['memUsed'] as number,
          memTotal: sample['memTotal'] as number,
          diskFree: sample['diskFree'] as number,
          agents: sample['agents'] as number,
          models: sample['models'] as string[],
        },
      }).toString('utf8'),
    ).toBe(V.frames.sampleAt1.plain);
    expect(writeHostFrame({ kind: 'heartbeat_ack' }).toString('utf8')).toBe('{"k":"heartbeat_ack"}');
    const models = Array.from({ length: 300 }, (_, index) => `model-${String(index)}`);
    expect(() =>
      writeHostFrame({
        kind: 'telemetry',
        sample: { cpuLoad: 0, memUsed: 0, memTotal: 0, diskFree: 0, agents: 0, models },
      }),
    ).toThrow('a telemetry frame is over its registered size');
  });

  it('admits a kind at its rate: its burst, then one more each period', () => {
    const rates = new KindRates();
    const heartbeat = kindOf('heartbeat');
    if (heartbeat === undefined) throw new Error('no heartbeat kind');
    expect([0, 0, 0, 0].map((at) => rates.admit(heartbeat, at))).toEqual([true, true, true, false]);
    expect(rates.admit(heartbeat, 19_999)).toBe(false);
    expect(rates.admit(heartbeat, 20_000)).toBe(true);
  });

  it("says how long until a kind's next frame is taken, its turn exact though the bucket refilled in steps (R20)", () => {
    const rates = new KindRates(RECEIVE_TOLERANCE);
    const action = kindOf('ch_action');
    if (action === undefined) throw new Error('no ch_action kind');
    expect(rates.waitMs(action, 0)).toBe(0);
    expect([0, 0, 0, 0].map((at) => rates.admit(action, at))).toEqual([true, true, true, false]);
    // At 499 ms the bucket holds 0.998 of a token; (1 - 0.998) * 500 is 1.0000000000000009 in floating point, which
    // rounded up would make the frame due at 500 ms wait until 501.
    expect([rates.waitMs(action, 0), rates.waitMs(action, 250), rates.waitMs(action, 499)]).toEqual([500, 250, 1]);
    expect(rates.admit(action, 499)).toBe(false);
    expect([rates.waitMs(action, 500), rates.admit(action, 500)]).toEqual([0, true]);
  });

  it("holds at most a kind's burst, the receive tolerance and its rate over the silence window (R20)", () => {
    const limits = ['file_req', 'ch_action', 'heartbeat', 'bye', 'inf_out'].map((name) => {
      const kind = kindOf(name) ?? kindIn(name, 'inference');
      if (kind === undefined) throw new Error(`no ${name} kind`);
      return [holdLimit(kind, 150_000), holdLimit(kind, 90_000)];
    });
    expect(limits).toEqual([
      [152, 92],
      [303, 183],
      [12, 9],
      [5, 4],
      [605, 365],
    ]);
  });
});

describe("a fresh identity key's hello", () => {
  it('verifies under its own public key over the transcript it returns', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const signed = signHello(privateKey, input('ok'));
    expect(verify(null, signed.transcript, publicKey, b(signed.event.sig))).toBe(true);
    expect(signed.transcript.equals(transcript(input('ok')))).toBe(true);
  });
});
