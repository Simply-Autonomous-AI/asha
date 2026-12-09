// The direct upload's object, opened on the host (the web repository's plan direct-uploads.md, Encryption of the
// object; R5, R15; A6). The page encrypts each part `n` (1-based) of `partBytes` plaintext bytes (the last part the
// remainder) with AES-256-GCM under the upload's own key `K`; the nonce is `n` as a 96-bit big-endian number; the
// additional data is ASCII `sa-upload-v1`, a zero byte, one byte holding the length of `uid`, the ASCII of `uid`, `n` as
// 4 bytes big-endian, and one byte `1` for the last part or `0` otherwise; a part's ciphertext is the sealed bytes and
// the 16-byte tag, and the object is the parts in order. Reordering, swapping, truncating or extending the parts fails a
// tag or the length. The shared vectors are tests/fixtures/cloud/upload-vectors.json, a byte copy of the website's,
// written by its tools/upload-vectors.ts with `node:crypto` alone.
//
// The object is opened as its bytes arrive, in any chunks: each part's sealed bytes are deciphered as they come and its
// tag is checked when its last byte has come, so the host holds no more than one chunk however large a part is, and a
// fetch resumed from a byte (a `Range` after a drop) goes on where the last one ended. The plaintext a part yields is
// handed on before its tag is checked: the caller writes it only to its own spool file, which a failed tag discards,
// and takes nothing of it until every tag and the length have held. `K` is held by the decipher only; it is never
// written, logged or sent.

import { createDecipheriv, type DecipherGCM } from 'node:crypto';

import { partRule, TAG_BYTES } from './part-rule.js';

/** The key's bytes: AES-256. */
export const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const PART_NUMBER_BYTES = 4;
/** Where the part number sits in the nonce: its last four bytes. */
const PART_NUMBER_OFFSET = NONCE_BYTES - PART_NUMBER_BYTES;
const LABEL = Buffer.from('sa-upload-v1', 'ascii');
/** The plaintext bytes kept from the first part for the image signature check: a WebP's 12. */
export const HEAD_BYTES = 12;
/**
 * Standard base64, padded (RFC 4648 §4), of exactly 32 bytes: 43 characters and one `=`. Matches 43 `"A"`s and `"="`;
 * rejects 44 `"A"`s and the url-safe alphabet.
 * https://regex101.com/?regex=%5E%5BA-Za-z0-9%2B%2F%5D%7B43%7D%3D%24&testString=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA%3D
 */
const KEY_BASE64 = /^[A-Za-z0-9+/]{43}=$/;

/** The 32 bytes of an upload key given as canonical padded base64, or undefined for anything else. */
export function uploadKeyOf(text: unknown): Buffer | undefined {
  if (typeof text !== 'string' || !KEY_BASE64.test(text)) return undefined;
  const key = Buffer.from(text, 'base64');
  return key.length === KEY_BYTES && key.toString('base64') === text ? key : undefined;
}

/** Part `n`'s nonce: `n` as a 96-bit big-endian number. */
export function partNonce(n: number): Buffer {
  const nonce = Buffer.alloc(NONCE_BYTES);
  nonce.writeUInt32BE(n, PART_NUMBER_OFFSET);
  return nonce;
}

/** Part `n`'s additional data for an upload of `uid`, `last` for the object's last part. */
export function partAad(uid: string, n: number, last: boolean): Buffer {
  const number = Buffer.alloc(PART_NUMBER_BYTES);
  number.writeUInt32BE(n, 0);
  return Buffer.concat([
    LABEL,
    Buffer.from([0, uid.length]),
    Buffer.from(uid, 'ascii'),
    number,
    Buffer.from([last ? 1 : 0]),
  ]);
}

/** Why an object did not open: a tag that failed, or more or fewer bytes than its size and part rule give. */
export class UploadOpenFailed extends Error {
  constructor(readonly why: 'tag' | 'length') {
    super(why === 'tag' ? 'a part of the upload did not open under its key' : 'the upload is not of its stated length');
    this.name = 'UploadOpenFailed';
  }
}

/** One part in progress: its decipher, its sealed length, and the tag bytes seen so far. */
interface OpenPart {
  readonly decipher: DecipherGCM;
  readonly sealed: number;
  readonly tag: Buffer[];
  at: number;
}

/**
 * The object of one upload opened as its ciphertext arrives. `push` hands each chunk's plaintext to `sink`, in order,
 * and throws {@link UploadOpenFailed} at a part whose tag fails or past the object's end; `end` throws unless every
 * part has opened. `received` counts the ciphertext bytes taken, the `Range` a resumed fetch asks from.
 */
export class ObjectOpener {
  /** The ciphertext bytes taken so far. */
  received = 0;
  private n = 1;
  private part: OpenPart | undefined;
  private readonly parts: number;
  private readonly head: Buffer[] = [];
  private headLength = 0;
  private firstOpen = false;

  constructor(
    private readonly key: Buffer,
    private readonly uid: string,
    private readonly size: number,
    private readonly partBytes: number,
    private readonly sink: (plain: Buffer) => void,
  ) {
    const figures = partRule(size);
    if (figures === undefined || key.length !== KEY_BYTES || partBytes < 1)
      throw new Error('an upload is opened only with a 32-byte key and a size the part rule takes');
    this.parts = Math.ceil(size / partBytes);
  }

  /** The object's ciphertext bytes: its size and a tag a part. */
  get bytes(): number {
    return this.size + TAG_BYTES * this.parts;
  }

  /** The first plaintext bytes (at most 12), once the first part's tag has held; undefined until then. */
  firstBytes(): Buffer | undefined {
    return this.firstOpen ? Buffer.concat(this.head) : undefined;
  }

  push(chunk: Uint8Array): void {
    const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    this.takeAll(bytes);
    this.received += bytes.length;
  }

  /** Every byte of `bytes`, a part's worth at a time: a chunk crosses as many parts as it holds ends of. */
  private takeAll(bytes: Buffer): void {
    if (bytes.length === 0) return;
    this.takeAll(bytes.subarray(this.take(bytes)));
  }

  /** Every part has opened, and no byte is missing. */
  end(): void {
    if (this.n !== this.parts + 1) throw new UploadOpenFailed('length');
  }

  /** As much of `bytes` as the current part takes, deciphered or kept as its tag; returns how many were taken. */
  private take(bytes: Buffer): number {
    if (this.n > this.parts) throw new UploadOpenFailed('length');
    const part = this.part ?? this.begin();
    const taken = Math.min(bytes.length, part.sealed + TAG_BYTES - part.at);
    const piece = bytes.subarray(0, taken);
    const sealedLeft = Math.max(0, part.sealed - part.at);
    const body = piece.subarray(0, sealedLeft);
    if (body.length > 0) this.give(part.decipher.update(body));
    if (piece.length > body.length) part.tag.push(Buffer.from(piece.subarray(body.length)));
    part.at += taken;
    if (part.at === part.sealed + TAG_BYTES) this.close(part);
    return taken;
  }

  private begin(): OpenPart {
    const last = this.n === this.parts;
    const decipher = createDecipheriv('aes-256-gcm', this.key, partNonce(this.n));
    decipher.setAAD(partAad(this.uid, this.n, last));
    const sealed = last ? this.size - (this.parts - 1) * this.partBytes : this.partBytes;
    this.part = { decipher, sealed, tag: [], at: 0 };
    return this.part;
  }

  private close(part: OpenPart): void {
    part.decipher.setAuthTag(Buffer.concat(part.tag));
    try {
      this.give(part.decipher.final());
    } catch {
      // Node's message names nothing of the bytes; the one thing it can mean is a tag that did not hold.
      throw new UploadOpenFailed('tag');
    }
    if (this.n === 1) this.firstOpen = true;
    this.n += 1;
    this.part = undefined;
  }

  private give(plain: Buffer): void {
    if (plain.length === 0) return;
    if (this.n === 1 && this.headLength < HEAD_BYTES) {
      const kept = plain.subarray(0, HEAD_BYTES - this.headLength);
      this.head.push(Buffer.from(kept));
      this.headLength += kept.length;
    }
    this.sink(plain);
  }
}
