// copyAsNewFile (tests/helpers/new-file-copy.ts), which the image and video fixture suites use for their uploads: a
// source whose access and modification times are 60 days old is written as a new file with the same bytes and an access
// time of this run. copyFile on APFS is a clone and keeps the old access time, so macOS's dirhelper (which deletes
// temporary files not accessed for three days) removed the upload during the 2026-12-30 gate run.

import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, onTestFinished } from 'vitest';

import { copyAsNewFile } from '../helpers/new-file-copy.js';

const DAY_MS = 24 * 60 * 60 * 1000;

describe('copyAsNewFile', () => {
  it('writes the source bytes as a new file with an access time of this run, not the source’s 60-day-old time', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'asha-fixture-copy-'));
    onTestFinished(() => {
      rmSync(dir, { recursive: true, force: true });
    });
    const source = join(dir, 'source.jpg');
    const destination = join(dir, 'destination.jpg');
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0xfe, 0xff]);
    writeFileSync(source, bytes);
    const old = new Date(Date.now() - 60 * DAY_MS);
    utimesSync(source, old, old);
    const before = statSync(source);
    expect([before.atimeMs, before.mtimeMs], 'the source is 60 days old').toEqual([old.getTime(), old.getTime()]);

    const started = Date.now();
    await copyAsNewFile(source, destination);
    const ended = Date.now();
    const made = statSync(destination);
    expect(readFileSync(destination), 'the same bytes').toEqual(bytes);
    expect(made.atimeMs, 'the copy was accessed this run').toBeGreaterThanOrEqual(started);
    // The file's timestamp carries sub-millisecond precision; Date.now() does not.
    expect(Math.floor(made.atimeMs), 'the copy was accessed this run').toBeLessThanOrEqual(ended);
    expect(made.mtimeMs, 'the copy was written this run').toBeGreaterThanOrEqual(started);
    expect(Math.floor(made.mtimeMs), 'the copy was written this run').toBeLessThanOrEqual(ended);
  });
});
