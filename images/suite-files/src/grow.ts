// TEST-ONLY — the scripted image's `grow <path> <bytes>` (see main.ts): a file in the channel's space grown to exactly
// <bytes> by one MP4 `free` box at its end (ISO/IEC 14496-12 §8.1.2: a player skips it), so a short real video becomes
// the 150 MB and 5,368,709,120-byte files the web plan cloud-connect-artifacts's A12 has a team return. The box's body is
// made by extending the file (sparse where the disk allows), never by holding it in memory.

import { open, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';

const SMALL_HEADER = 8;
const LARGE_HEADER = 16;
const LARGE_MARK = 1;
const UINT32_LIMIT = 0xffff_ffff;
const SIZE_OFFSET = 8;
const TYPE_OFFSET = 4;

export type GrowResult =
  | { readonly ok: true; readonly bytes: number }
  | { readonly ok: false; readonly reason: 'not_a_size' | 'outside_space' | 'no_such_file' | 'too_small' };

/** The header of a `free` box `size` bytes long: the 32-bit form while it fits, else size 1 and the 64-bit largesize. */
function freeHeader(size: number): Buffer {
  if (size <= UINT32_LIMIT) {
    const small = Buffer.alloc(SMALL_HEADER);
    small.writeUInt32BE(size, 0);
    small.write('free', TYPE_OFFSET, 'latin1');
    return small;
  }
  const large = Buffer.alloc(LARGE_HEADER);
  large.writeUInt32BE(LARGE_MARK, 0);
  large.write('free', TYPE_OFFSET, 'latin1');
  large.writeBigUInt64BE(BigInt(size), SIZE_OFFSET);
  return large;
}

/** Grows `<root>/<path>` to exactly `bytes` by one `free` box; the path must stay inside `root`. */
export async function growWithFreeBox(root: string, path: string, bytes: number): Promise<GrowResult> {
  if (!Number.isSafeInteger(bytes) || bytes <= 0) return { ok: false, reason: 'not_a_size' };
  const lexical = relative(root, join(root, path));
  if (isAbsolute(path) || lexical === '' || lexical.startsWith('..')) return { ok: false, reason: 'outside_space' };
  let real: string;
  try {
    real = await realpath(join(root, path));
  } catch {
    return { ok: false, reason: 'no_such_file' };
  }
  const inside = relative(await realpath(root), real);
  if (inside === '' || inside.startsWith('..') || isAbsolute(inside)) return { ok: false, reason: 'outside_space' };
  const file = await open(real, 'r+');
  try {
    const original = (await file.stat()).size;
    const size = bytes - original;
    const header = freeHeader(size);
    if (size < header.length) return { ok: false, reason: 'too_small' };
    await file.write(header, 0, header.length, original);
    await file.truncate(bytes);
    return { ok: true, bytes };
  } finally {
    await file.close();
  }
}
