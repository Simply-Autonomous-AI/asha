// The spool an upload's parts and a read's file are held in while they cross the encrypted session (spool.ts;
// docs/plans/archive/applications.md R81 and R94 as amended 2026-12-07: no size is refused): a file begun only when the disk
// keeps a gigabyte free past it, written in order, read at any place, streamed whole, private to the user, removed by
// its discard, and every file of an earlier run removed by the sweep.

import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { DiskSpool, SPOOL_HEADROOM_BYTES, diskFree } from '../../src/daemon/cloud/spool.js';

/** A spool folder not yet made, under a temporary folder of this test's own. */
function folder(): string {
  return join(mkdtempSync(join(tmpdir(), 'asha-spool-')), 'spool');
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Bytes whose every place differs from its neighbours': byte i is (i * 31 + 7) mod 256. */
function filled(size: number): Buffer {
  return Buffer.from(Array.from({ length: size }, (_, i) => (i * 31 + 7) % 256));
}

describe('the spool (spool.ts)', () => {
  it('keeps a headroom of 1 GiB, and reads the free bytes of the disk holding a folder', () => {
    expect(SPOOL_HEADROOM_BYTES).toBe(1_073_741_824);
    expect(diskFree(tmpdir())).toBeGreaterThan(0);
  });

  it('writes parts in order, reads them at any place, streams them whole and removes the file at its discard', async () => {
    const dir = folder();
    const made = new DiskSpool(dir, () => 1e15).create(160_001);
    if (!made.ok) throw new Error('the spool refused a file on a disk with a petabyte free');
    const bytes = filled(160_001);
    made.file.append(bytes.subarray(0, 80_000));
    made.file.append(bytes.subarray(80_000, 160_000));
    made.file.append(bytes.subarray(160_000));
    expect(made.file.written).toBe(160_001);
    expect(made.file.read(45_000, 45_000)).toEqual(bytes.subarray(45_000, 90_000));
    expect(made.file.read(135_000, 45_000)).toEqual(bytes.subarray(135_000));
    expect(made.file.read(160_001, 45_000)).toEqual(Buffer.alloc(0));
    const chunks: Buffer[] = [];
    for await (const chunk of made.file.stream()) chunks.push(Buffer.from(chunk));
    expect(sha256(Buffer.concat(chunks))).toBe(sha256(bytes));
    expect([
      statSync(dir).mode & 0o777,
      readdirSync(dir).map((name) => statSync(join(dir, name)).mode & 0o777),
    ]).toEqual([0o700, [0o600]]);
    // A spooled file's name: 16 lower-case hex. Matches "00ff00ff00ff00ff"; rejects "00FF" and "a/b".
    // https://regex101.com/?flavor=javascript&regex=%5E%5B0-9a-f%5D%7B16%7D%24&testString=00ff00ff00ff00ff
    expect(readdirSync(dir)[0]).toMatch(/^[0-9a-f]{16}$/);
    made.file.discard();
    made.file.discard();
    expect(readdirSync(dir)).toEqual([]);
  });

  it('begins no file that would leave the disk under a gigabyte free past it, and begins one that leaves exactly that', () => {
    const dir = folder();
    let free = 200_000_000 + SPOOL_HEADROOM_BYTES - 1;
    const spool = new DiskSpool(dir, (asked) => {
      expect(asked).toBe(dir);
      return free;
    });
    expect(spool.create(200_000_000)).toEqual({ ok: false, free: 1_273_741_823, needed: 1_273_741_824 });
    expect(readdirSync(dir)).toEqual([]);
    free += 1;
    const made = spool.create(200_000_000);
    expect(made.ok).toBe(true);
    if (made.ok) made.file.discard();
  });

  it('answers room with the same figures and makes no file (the web plan direct-uploads R4: a check holds none)', () => {
    const dir = folder();
    let free = 200_000_000 + SPOOL_HEADROOM_BYTES - 1;
    const spool = new DiskSpool(dir, () => free);
    expect(spool.room(200_000_000)).toEqual({ ok: false, free: 1_273_741_823, needed: 1_273_741_824 });
    free += 1;
    expect(spool.room(200_000_000)).toEqual({ ok: true });
    expect(readdirSync(dir)).toEqual([]);
  });

  it('removes every file an earlier run left at its sweep, and keeps the folder', () => {
    const dir = folder();
    const spool = new DiskSpool(dir, () => 1e15);
    spool.create(1);
    writeFileSync(join(dir, 'left-by-a-crash'), 'x');
    expect(readdirSync(dir)).toHaveLength(2);
    spool.sweep();
    expect([readdirSync(dir), statSync(dir).mode & 0o777]).toEqual([[], 0o700]);
  });
});
