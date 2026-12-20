// The live session's handshake and frame encryption, the host's side (Cloud Connect 2, the web plan
// `cloud-connect-wake-telemetry.md`, "Encryption"; R11 to R14). The browser's side is the website's
// `auth-src/console/live/crypto.ts`; both are held to one set of test vectors, `tests/fixtures/cloud/relay-vectors.json`,
// a byte copy of the website's `tests/unit/fixtures/relay-vectors.json`, which its `tools/relay-vectors.ts` writes with
// `node:crypto` alone.
//
// - The host makes an ECDH P-256 key pair per session; a public key is the 65 bytes of an uncompressed point, and
//   anything else, or a point not on the curve, is refused (R11).
// - Its `hello` is signed with the Ed25519 identity key bound in Cloud Connect 1 over a transcript of exactly 224
//   bytes: the label `sa-relay-hello-v1` and a zero byte; one byte each for the protocol version, the stage, the status
//   and the session's role; `acct` (20 bytes), `hst` (16), `sid` (16), `cal` (20), the tab's public key (65) and the
//   host's (65). The one-byte codes are the website's: stage `beta` 1 and `prod` 2, status `ok` 1 and `busy` 2, role
//   `owner` 1 and `operator` 2 (Cloud Connect 5).
// - Both sides derive two AES-256-GCM keys with HKDF-SHA-256 over the ECDH secret, the transcript's SHA-256 as salt and
//   `sa-relay-v1 tab>host` and `sa-relay-v1 host>tab` as info; each serves one direction.
// - A frame's nonce is its counter as a 96-bit big-endian number; its authenticated data is the channel path; its
//   plaintext is a 4-byte big-endian length, the bytes and zeros to 1 KB steps up to 4 KB and 4 KB steps above; it
//   travels as exactly `{"v":1,"n":<counter>,"c":"<ciphertext and tag, base64url>"}` (R14).
//
// Session keys live only in this process's memory (R13): nothing here writes, logs or returns a key's bytes but to the
// cipher. Pure `node:crypto`: no I/O, no clock.

import {
  createCipheriv,
  createDecipheriv,
  createECDH,
  createHash,
  createPublicKey,
  hkdfSync,
  sign,
  verify,
  type ECDH,
  type KeyObject,
} from 'node:crypto';

import { byCodeUnit } from '../../shared/order.js';

const HELLO_LABEL = 'sa-relay-hello-v1';
const PROTOCOL_VERSION = 1;
const TRANSCRIPT_BYTES = 224;
const POINT_BYTES = 65;
const TAB_TO_HOST = 'sa-relay-v1 tab>host';
const HOST_TO_TAB = 'sa-relay-v1 host>tab';

export type RelayStage = 'beta' | 'prod';
type HelloStatus = 'ok' | 'busy';
export type SessionRole = 'owner' | 'operator';

const FIRST_CODE = 1;
const SECOND_CODE = 2;
const STAGE_BYTE: Readonly<Record<RelayStage, number>> = { beta: FIRST_CODE, prod: SECOND_CODE };
const STATUS_BYTE: Readonly<Record<HelloStatus, number>> = { ok: FIRST_CODE, busy: SECOND_CODE };
const ROLE_BYTE: Readonly<Record<SessionRole, number>> = { owner: FIRST_CODE, operator: SECOND_CODE };

const ACCOUNT_BYTES = 20;
const ID_BYTES = 16;
const FIELD_BYTES = { acct: ACCOUNT_BYTES, hst: ID_BYTES, sid: ID_BYTES, cal: ACCOUNT_BYTES } as const;
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
/** A counter fills at most the nonce's last 6 bytes (below 2^48, far past any session's frames). */
const COUNTER_OFFSET = 6;
const COUNTER_BYTES = 6;
/** 2^48 - 1: the most six bytes hold. */
const MAX_COUNTER = 281_474_976_710_655;
/** Hex characters per byte. */
const HEX_PER_BYTE = 2;
const UNCOMPRESSED = 0x04;
/** The DER prefix of an SPKI holding a P-256 point of 65 bytes (RFC 5480). */
const P256_SPKI_PREFIX = Buffer.from('3059301306072a8648ce3d020106082a8648ce3d030107034200', 'hex');

/**
 * Lower-case hexadecimal, any length; each field's length is checked apart. Matches `"0a1f"`; rejects `"0A1F"`.
 * https://regex101.com/?regex=%5E(%3F%3A%5B0-9a-f%5D%7B2%7D)%2B%24&testString=0a1f
 */
const LOWER_HEX = /^(?:[0-9a-f]{2})+$/;

/** The session's values a transcript is built from, each of its fixed form. */
export interface TranscriptInput {
  readonly stage: RelayStage;
  readonly status: HelloStatus;
  readonly role: SessionRole;
  /** 40 lower-case hex characters. */
  readonly acct: string;
  /** 32 lower-case hex characters. */
  readonly hst: string;
  readonly sid: string;
  /** 40 lower-case hex characters. */
  readonly cal: string;
  readonly tabKey: Buffer;
  readonly hostKey: Buffer;
}

function field(name: keyof typeof FIELD_BYTES, text: string): Buffer {
  if (!LOWER_HEX.test(text) || text.length !== FIELD_BYTES[name] * HEX_PER_BYTE)
    throw new Error(`a transcript's ${name} is not ${String(FIELD_BYTES[name])} bytes of lower-case hex`);
  return Buffer.from(text, 'hex');
}

/** Whether the bytes are a 65-byte uncompressed point on P-256 (R11): Node refuses to import one off the curve. */
export function isPoint(bytes: Buffer): boolean {
  if (bytes.length !== POINT_BYTES || bytes[0] !== UNCOMPRESSED) return false;
  try {
    createPublicKey({ key: Buffer.concat([P256_SPKI_PREFIX, bytes]), format: 'der', type: 'spki' });
    return true;
  } catch {
    return false;
  }
}

function point(name: string, bytes: Buffer): Buffer {
  if (!isPoint(bytes)) throw new Error(`a transcript's ${name} is not a 65-byte uncompressed point on P-256`);
  return bytes;
}

/** The 224 bytes a `hello` is signed over (R11). Every field has a fixed length, so none can shift into another. */
export function transcript(input: TranscriptInput): Buffer {
  const whole = Buffer.concat([
    Buffer.from(HELLO_LABEL, 'utf8'),
    Buffer.from([0, PROTOCOL_VERSION, STAGE_BYTE[input.stage], STATUS_BYTE[input.status], ROLE_BYTE[input.role]]),
    field('acct', input.acct),
    field('hst', input.hst),
    field('sid', input.sid),
    field('cal', input.cal),
    point('tab key', input.tabKey),
    point('host key', input.hostKey),
  ]);
  if (whole.length !== TRANSCRIPT_BYTES) throw new Error('a transcript is not 224 bytes');
  return whole;
}

/** The host's ECDH key pair for one session (R13): its private half never leaves this object. */
export interface HostSessionKey {
  /** The 65-byte public point, published in the `hello`. */
  readonly publicKey: Buffer;
  /** The ECDH secret with the tab's point. */
  secretWith(tabKey: Buffer): Buffer;
}

/** A fresh key pair for one session (R13), or the vectors' fixed one when a test gives its private key. */
export function newHostSessionKey(fixedPrivate?: Buffer): HostSessionKey {
  const ecdh: ECDH = createECDH('prime256v1');
  if (fixedPrivate === undefined) ecdh.generateKeys();
  else ecdh.setPrivateKey(fixedPrivate);
  return {
    publicKey: ecdh.getPublicKey(),
    secretWith: (tabKey) => ecdh.computeSecret(point('tab key', tabKey)),
  };
}

/** The `hello` event's object (R14): exactly its four fields. */
export interface HelloEvent {
  readonly v: number;
  readonly st: HelloStatus;
  readonly pk: string;
  readonly sig: string;
}

/** The signed `hello` (R11): the transcript of the session's values, signed with the bound identity key. */
export function signHello(identity: KeyObject, input: TranscriptInput): { event: HelloEvent; transcript: Buffer } {
  const signed = transcript(input);
  return {
    event: {
      v: PROTOCOL_VERSION,
      st: input.status,
      pk: input.hostKey.toString('base64url'),
      sig: sign(null, signed, identity).toString('base64url'),
    },
    transcript: signed,
  };
}

/** The 32-byte Ed25519 public key's SPKI prefix (RFC 8410): a bound identity key, imported to verify a `hello`. */
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const IDENTITY_BYTES = 32;
const SIGNATURE_BYTES = 64;

/**
 * What the tab's side holds when a `hello` comes (the connector's, Cloud Connect 6's R35): its own values, never the
 * `hello`'s, its own P-256 pair (the same kind of key either side, so `newHostSessionKey` makes it), and the host's
 * bound Ed25519 public key, 32 bytes.
 */
export interface TabSide {
  readonly stage: RelayStage;
  readonly role: SessionRole;
  readonly acct: string;
  readonly hst: string;
  readonly sid: string;
  readonly cal: string;
  readonly key: HostSessionKey;
  readonly identity: Buffer;
}

/** What a `hello` gives the tab: for `ok` the two keys; `dropped` is counted and the wait goes on (R11). */
export type HelloOutcome =
  { readonly kind: 'ok'; readonly keys: DirectionKeys } | { readonly kind: 'busy' } | { readonly kind: 'dropped' };

/** A `hello` of exactly R14's form: its status, the host's point and the signature, or undefined. */
function readHello(event: unknown): { status: HelloStatus; hostKey: Buffer; signature: Buffer } | undefined {
  if (!isRecord(event) || Object.keys(event).sort(byCodeUnit).join(',') !== 'pk,sig,st,v') return undefined;
  const { v, st, pk, sig } = event;
  if (v !== PROTOCOL_VERSION || (st !== 'ok' && st !== 'busy')) return undefined;
  if (typeof pk !== 'string' || typeof sig !== 'string' || !BASE64URL.test(pk) || !BASE64URL.test(sig))
    return undefined;
  const hostKey = Buffer.from(pk, 'base64url');
  const signature = Buffer.from(sig, 'base64url');
  return isPoint(hostKey) && signature.length === SIGNATURE_BYTES ? { status: st, hostKey, signature } : undefined;
}

/**
 * The tab's check of a `hello` (R11; Cloud Connect 6's R35), the website's `acceptHello`: the transcript is built
 * from the tab's own values and the `hello`'s status and point, and verified with the host's bound identity key. A
 * `busy` is signed the same way. Anything that fails is `dropped`.
 */
export function acceptHello(tab: TabSide, event: unknown): HelloOutcome {
  const hello = readHello(event);
  if (hello === undefined || tab.identity.length !== IDENTITY_BYTES) return { kind: 'dropped' };
  const signed = transcript({ ...tab, status: hello.status, tabKey: tab.key.publicKey, hostKey: hello.hostKey });
  const identity = createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, tab.identity]),
    format: 'der',
    type: 'spki',
  });
  if (!verify(null, signed, identity, hello.signature)) return { kind: 'dropped' };
  if (hello.status === 'busy') return { kind: 'busy' };
  return { kind: 'ok', keys: directionKeys(tab.key.secretWith(hello.hostKey), signed) };
}

/** The two directions' keys of a session (R12): held in memory only. */
export interface DirectionKeys {
  readonly tabToHost: Buffer;
  readonly hostToTab: Buffer;
}

/** HKDF-SHA-256 over the ECDH secret, salted with the transcript's SHA-256, into the two direction keys (R12). */
export function directionKeys(secret: Buffer, signedTranscript: Buffer): DirectionKeys {
  const salt = createHash('sha256').update(signedTranscript).digest();
  const derive = (info: string): Buffer => Buffer.from(hkdfSync('sha256', secret, salt, info, KEY_BYTES));
  return { tabToHost: derive(TAB_TO_HOST), hostToTab: derive(HOST_TO_TAB) };
}

/** A frame counter as the 96-bit big-endian nonce (R12): a whole number from 0. */
export function nonce(counter: number): Buffer {
  if (!Number.isSafeInteger(counter) || counter < 0 || counter > MAX_COUNTER)
    throw new Error('a frame counter is a whole number from 0, below 2^48');
  const bytes = Buffer.alloc(NONCE_BYTES);
  bytes.writeUIntBE(counter, COUNTER_OFFSET, COUNTER_BYTES);
  return bytes;
}

const KB = 1024;
const SMALL_STEP_LIMIT = 4_096;
const LARGE_STEP = 4_096;
const LENGTH_PREFIX = 4;

/** The padded size of a plaintext of `length` bytes, its 4-byte length included: 1 KB steps to 4 KB, 4 KB above. */
export function paddedSize(length: number): number {
  const size = LENGTH_PREFIX + length;
  const step = size <= SMALL_STEP_LIMIT ? KB : LARGE_STEP;
  return Math.max(KB, Math.ceil(size / step) * step);
}

function pad(plain: Buffer): Buffer {
  const whole = Buffer.alloc(paddedSize(plain.length));
  whole.writeUInt32BE(plain.length, 0);
  plain.copy(whole, LENGTH_PREFIX);
  return whole;
}

/** The plaintext of a padded frame, or undefined when its length, step or a padding byte is not what `pad` writes. */
function unpad(padded: Buffer): Buffer | undefined {
  if (padded.length < LENGTH_PREFIX) return undefined;
  const length = padded.readUInt32BE(0);
  if (LENGTH_PREFIX + length > padded.length || paddedSize(length) !== padded.length) return undefined;
  if (padded.subarray(LENGTH_PREFIX + length).some((byte) => byte !== 0)) return undefined;
  return padded.subarray(LENGTH_PREFIX, LENGTH_PREFIX + length);
}

const ENVELOPE_VERSION = 1;

/** One frame as an event: the envelope's JSON text (R14). */
export function seal(key: Buffer, counter: number, channel: string, plain: Buffer): string {
  const cipher = createCipheriv('aes-256-gcm', key, nonce(counter));
  cipher.setAAD(Buffer.from(channel, 'utf8'));
  const body = Buffer.concat([cipher.update(pad(plain)), cipher.final(), cipher.getAuthTag()]);
  return JSON.stringify({ v: ENVELOPE_VERSION, n: counter, c: body.toString('base64url') });
}

/** An envelope read but not yet opened. */
export interface Envelope {
  readonly counter: number;
  readonly sealed: Buffer;
}

/**
 * base64url without padding. Matches `"AbC_-9"`; rejects `"Ab=="` and `"a b"`.
 * https://regex101.com/?regex=%5E%5BA-Za-z0-9_-%5D*%24&testString=AbC_-9
 */
const BASE64URL = /^[A-Za-z0-9_-]*$/;

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** An event that is exactly the envelope R14 names, or undefined. */
export function readEnvelope(event: unknown): Envelope | undefined {
  if (!isRecord(event)) return undefined;
  if (Object.keys(event).sort(byCodeUnit).join(',') !== 'c,n,v' || event['v'] !== ENVELOPE_VERSION) return undefined;
  const counter = event['n'];
  const text = event['c'];
  if (typeof counter !== 'number' || !Number.isSafeInteger(counter) || counter < 0 || counter > MAX_COUNTER)
    return undefined;
  if (typeof text !== 'string' || !BASE64URL.test(text)) return undefined;
  const sealed = Buffer.from(text, 'base64url');
  return sealed.length > TAG_BYTES && sealed.toString('base64url') === text ? { counter, sealed } : undefined;
}

/** The plaintext of an envelope, or undefined when it fails authentication or its padding is not `pad`'s. */
export function openEnvelope(key: Buffer, channel: string, envelope: Envelope): Buffer | undefined {
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, nonce(envelope.counter));
    decipher.setAAD(Buffer.from(channel, 'utf8'));
    decipher.setAuthTag(envelope.sealed.subarray(envelope.sealed.length - TAG_BYTES));
    const padded = Buffer.concat([
      decipher.update(envelope.sealed.subarray(0, envelope.sealed.length - TAG_BYTES)),
      decipher.final(),
    ]);
    return unpad(padded);
  } catch {
    return undefined;
  }
}

/**
 * The replay window's width (R12): a counter this many or more behind the highest accepted is refused, so a receiver
 * still takes one up to 63 behind (the website's crypto.ts the same).
 */
export const REPLAY_WINDOW = 64;

/**
 * The receiver's window (R12): a counter already accepted, or 64 or more behind the highest accepted, is refused;
 * order inside the window does not matter, since AppSync does not promise it. A counter is marked only once its frame
 * has decrypted, so a forged frame cannot use one up.
 */
export class ReplayWindow {
  private highest = -1;
  private readonly seen = new Set<number>();

  check(counter: number): 'fresh' | 'replayed' | 'too-old' {
    if (counter <= this.highest - REPLAY_WINDOW) return 'too-old';
    return this.seen.has(counter) ? 'replayed' : 'fresh';
  }

  accept(counter: number): void {
    this.seen.add(counter);
    if (counter <= this.highest) return;
    this.highest = counter;
    [...this.seen].filter((each) => each <= this.highest - REPLAY_WINDOW).forEach((each) => this.seen.delete(each));
  }

  /**
   * The counters below `counter` not yet accepted that could still be (inside the window), in order: what a `bye` sealed
   * under `counter` may still have on its way (the stage run stg-mxstckac-a6c4c4, S21).
   */
  missingBelow(counter: number): number[] {
    const from = Math.max(0, this.highest - REPLAY_WINDOW + 1);
    const missing: number[] = [];
    for (let each = from; each < counter; each += 1) if (!this.seen.has(each)) missing.push(each);
    return missing;
  }
}
