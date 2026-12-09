// The page's side of a direct upload's object, for the host's tests (the web repository's plan direct-uploads.md,
// Encryption of the object): each part sealed with AES-256-GCM under the upload's key, the nonce its number, the
// additional data `sa-upload-v1`, a zero byte, the id's length and the id, the number as 4 bytes and the last-part flag.
// Written here with `node:crypto` alone and nothing of src/daemon/cloud/upload-crypto.ts, so a test of the host's
// opener checks it against an independent sealer, as the shared vectors do.

import { createCipheriv, createHash } from 'node:crypto';

/** A prime, so the filler's bytes never line up with a part's edges. */
const FILLER_CYCLE = 251;
const NONCE_BYTES = 12;
const NUMBER_BYTES = 4;
const NUMBER_AT = NONCE_BYTES - NUMBER_BYTES;

/** A PNG of `size` bytes: its signature, then bytes counting up. */
export function pngOf(size: number): Buffer {
  const bytes = Buffer.from(Array.from({ length: size }, (_, index) => index % FILLER_CYCLE));
  Buffer.from('89504e470d0a1a0a', 'hex').copy(bytes);
  return bytes;
}

export function sha256Of(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function sealPart(key: Buffer, uid: string, n: number, last: boolean, plain: Buffer): Buffer {
  const nonce = Buffer.alloc(NONCE_BYTES);
  nonce.writeUInt32BE(n, NUMBER_AT);
  const number = Buffer.alloc(NUMBER_BYTES);
  number.writeUInt32BE(n, 0);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(
    Buffer.concat([
      Buffer.from('sa-upload-v1'),
      Buffer.from([0, uid.length]),
      Buffer.from(uid),
      number,
      Buffer.from([last ? 1 : 0]),
    ]),
  );
  return Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
}

/** The object the page uploads for `plain` in parts of `partBytes`. */
export function sealObject(key: Buffer, uid: string, plain: Buffer, partBytes: number): Buffer {
  const count = Math.ceil(plain.length / partBytes);
  return Buffer.concat(
    Array.from({ length: count }, (_, index) =>
      sealPart(key, uid, index + 1, index === count - 1, plain.subarray(index * partBytes, (index + 1) * partBytes)),
    ),
  );
}
