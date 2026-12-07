// The test-only scripted image's `grow` (images/suite-files): a file the channel holds grown to exactly n bytes by one
// MP4 `free` box, so a short real video becomes the 150 MB and the 5,368,709,120-byte files the web plan
// cloud-connect-artifacts's A12 has a team return, and still plays (a player skips a `free` box, ISO/IEC 14496-12 §8.1.2).

import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, openSync, readSync, closeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { growWithFreeBox } from '../../images/suite-files/src/grow.js';

const SMALL_HEADER = 8;
const LARGE_HEADER = 16;
const LARGE_MARK = 1;
const UINT32_LIMIT = 0xffff_ffff;
const A12_VIDEO_BYTES = 5_368_709_120;
const ORIGINAL = Buffer.from('....ftypisom-a-real-video-here');

const dirs: string[] = [];
afterEach(() => {
  dirs.splice(0).forEach((dir) => {
    rmSync(dir, { recursive: true, force: true });
  });
});

function channel(): string {
  const dir = mkdtempSync(join(tmpdir(), 'suite-grow-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'clip.mp4'), ORIGINAL);
  return dir;
}

function bytesAt(path: string, offset: number, length: number): Buffer {
  const fd = openSync(path, 'r');
  const out = Buffer.alloc(length);
  readSync(fd, out, 0, length, offset);
  closeSync(fd);
  return out;
}

describe('grow', () => {
  it('appends one free box with a 32-bit size, the file exactly n bytes and its first bytes untouched', async () => {
    const root = channel();
    const target = 150_000_000;
    expect(await growWithFreeBox(root, 'clip.mp4', target)).toEqual({ ok: true, bytes: target });
    const path = join(root, 'clip.mp4');
    expect(statSync(path).size).toBe(target);
    expect(bytesAt(path, 0, ORIGINAL.length)).toEqual(ORIGINAL);
    const header = bytesAt(path, ORIGINAL.length, SMALL_HEADER);
    expect(header.readUInt32BE(0)).toBe(target - ORIGINAL.length);
    expect(header.subarray(4).toString('latin1')).toBe('free');
  });

  it('uses the 64-bit size past 4 GiB: size 1, then the largesize', async () => {
    const root = channel();
    expect(await growWithFreeBox(root, 'clip.mp4', A12_VIDEO_BYTES)).toEqual({ ok: true, bytes: A12_VIDEO_BYTES });
    const path = join(root, 'clip.mp4');
    expect(statSync(path).size).toBe(A12_VIDEO_BYTES);
    const header = bytesAt(path, ORIGINAL.length, LARGE_HEADER);
    expect(header.readUInt32BE(0)).toBe(LARGE_MARK);
    expect(header.subarray(4, 8).toString('latin1')).toBe('free');
    expect(header.readBigUInt64BE(8)).toBe(BigInt(A12_VIDEO_BYTES - ORIGINAL.length));
  });

  it('takes the 64-bit form exactly when the box would not fit 32 bits', async () => {
    const root = channel();
    const target = ORIGINAL.length + UINT32_LIMIT;
    await growWithFreeBox(root, 'clip.mp4', target);
    expect(bytesAt(join(root, 'clip.mp4'), ORIGINAL.length, SMALL_HEADER).readUInt32BE(0)).toBe(UINT32_LIMIT);
    const over = channel();
    await growWithFreeBox(over, 'clip.mp4', target + 1);
    expect(bytesAt(join(over, 'clip.mp4'), ORIGINAL.length, SMALL_HEADER).readUInt32BE(0)).toBe(LARGE_MARK);
  });

  it('refuses a size too small for a box, a path outside the space, a missing file and a size that is not a whole number', async () => {
    const root = channel();
    expect(await growWithFreeBox(root, 'clip.mp4', ORIGINAL.length + SMALL_HEADER - 1)).toEqual({
      ok: false,
      reason: 'too_small',
    });
    expect(await growWithFreeBox(root, '../clip.mp4', A12_VIDEO_BYTES)).toEqual({ ok: false, reason: 'outside_space' });
    expect(await growWithFreeBox(root, '/etc/hosts', A12_VIDEO_BYTES)).toEqual({ ok: false, reason: 'outside_space' });
    expect(await growWithFreeBox(root, 'none.mp4', A12_VIDEO_BYTES)).toEqual({ ok: false, reason: 'no_such_file' });
    expect(await growWithFreeBox(root, 'clip.mp4', Number.NaN)).toEqual({ ok: false, reason: 'not_a_size' });
    expect(await growWithFreeBox(root, 'clip.mp4', 1.5)).toEqual({ ok: false, reason: 'not_a_size' });
    expect(readFileSync(join(root, 'clip.mp4'))).toEqual(ORIGINAL);
  });
});
