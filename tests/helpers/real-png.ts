// A real PNG, made by code (never drawn by hand): 8-bit RGB pixels of seeded noise, each row filtered None, the rows
// deflated by Node's zlib, each chunk with its CRC. The stage stub's edit job checks a picture this way (the web plan
// stage-e2e.md, S13), so its tests and the relay's integration test give it one a PNG decoder reads whole.

import { crc32, deflateSync } from 'node:zlib';

const SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');
/** A chunk's length and type, each four bytes; its CRC, four more. */
const FIELD_BYTES = 4;
const HEAD_BYTES = 2 * FIELD_BYTES;
/** IHDR: width and height, then bit depth 8, colour type 2 (RGB), compression, filter and interlace 0. */
const IHDR_BYTES = 13;
const IHDR_TAIL = [8, 2, 0, 0, 0] as const;
const IHDR_TAIL_AT = HEAD_BYTES;
const RGB = 3;
/** xorshift32's shifts (Marsaglia, 2003). */
const SHIFT_A = 13;
const SHIFT_B = 17;
const SHIFT_C = 5;
const BYTE = 0xff;

/** One PNG chunk: its length, type, data and the CRC of type and data. */
export function pngChunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(HEAD_BYTES);
  head.writeUInt32BE(data.length, 0);
  head.write(type, FIELD_BYTES, 'latin1');
  const crc = Buffer.alloc(FIELD_BYTES);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(FIELD_BYTES), data])), 0);
  return Buffer.concat([head, data, crc]);
}

/** A `width` by `height` RGB PNG of noise from `seed` (a non-zero 32-bit number): the same seed, the same bytes. */
export function noisePng(width: number, height: number, seed: number): Buffer {
  if (seed >>> 0 === 0) throw new Error('noisePng: the seed must not be 0');
  const stride = 1 + width * RGB;
  const rows = Buffer.alloc(height * stride);
  let state = seed >>> 0;
  for (let at = 0; at < rows.length; at += 1) {
    if (at % stride === 0) continue;
    state ^= state << SHIFT_A;
    state ^= state >>> SHIFT_B;
    state ^= state << SHIFT_C;
    state >>>= 0;
    rows[at] = state & BYTE;
  }
  const header = Buffer.alloc(IHDR_BYTES);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, FIELD_BYTES);
  header.set(IHDR_TAIL, IHDR_TAIL_AT);
  return Buffer.concat([
    SIGNATURE,
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(rows)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}
