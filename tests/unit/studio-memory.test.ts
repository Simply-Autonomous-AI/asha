// tools/studio/memory-free.mts (docs/plans/model-builds.md R20, A22): the memory check every step-8 studio step and
// the studio test make first — the machine's memory less the sum of every process's resident size, against the
// entry's residentPeakGiB — and the one line each prints, refused or admitted. Pure over a reading; the reading's own
// parse of `ps -axo rss=` and the command line's exit status as lock.sh reads them.

import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { memoryVerdict, parseRss } from '../../tools/studio/memory-free.mjs';

const GIB = 1024 ** 3;
/** Resident sizes in KiB summing to `gib` GiB, in three processes. */
const rssOf = (gib: number): number[] => {
  const total = gib * 1024 * 1024;
  return [total - 2_000_000, 1_500_000, 500_000];
};

describe('memory-free: R20 memory check (A22)', () => {
  it('refuses a need of 400 GiB with 132 GiB free, in the one line A22 gives', () => {
    expect(memoryVerdict({ memBytes: 512 * GIB, rssKiB: rssOf(380) }, 400)).toEqual({
      ok: false,
      needGiB: 400,
      freeGiB: 132,
      line: 'insufficient resources: needs 400 GiB, 132 GiB free',
    });
  });

  it('admits a need of 132 GiB with exactly 132 GiB free', () => {
    expect(memoryVerdict({ memBytes: 512 * GIB, rssKiB: rssOf(380) }, 132)).toEqual({
      ok: true,
      needGiB: 132,
      freeGiB: 132,
      line: 'enough memory: needs 132 GiB, 132 GiB free',
    });
  });

  it('rounds the free figure down to one decimal, never up past what is free', () => {
    // 512 GiB less 39.54 GiB resident: 472.46 GiB, printed 472.4.
    const rssKiB = [Math.round(39.54 * 1024 * 1024)];
    const verdict = memoryVerdict({ memBytes: 512 * GIB, rssKiB }, 472.5);
    expect(verdict).toEqual({
      ok: false,
      needGiB: 472.5,
      freeGiB: 472.4,
      line: 'insufficient resources: needs 472.5 GiB, 472.4 GiB free',
    });
  });

  it('refuses a need that is not a positive number', () => {
    expect(() => memoryVerdict({ memBytes: 512 * GIB, rssKiB: [] }, 0)).toThrow(
      'the memory needed must be a positive number of GiB, not 0',
    );
    expect(() => memoryVerdict({ memBytes: 512 * GIB, rssKiB: [] }, Number.NaN)).toThrow(
      'the memory needed must be a positive number of GiB, not NaN',
    );
  });
});

describe('memory-free: the reading of ps -axo rss=', () => {
  it('reads one whole number of KiB a line, blank lines skipped', () => {
    expect(parseRss('  1024\n 0\n\n  52428800\n')).toEqual([1024, 0, 52_428_800]);
  });

  it('refuses a line that is not a whole number, naming it', () => {
    expect(() => parseRss('1024\n12x\n')).toThrow('ps -axo rss= printed a line that is not a whole number: "12x"');
  });

  it('refuses an empty listing: no process is impossible', () => {
    expect(() => parseRss('\n')).toThrow('ps -axo rss= printed no process');
  });
});

describe('memory-free: the command line', () => {
  const cli = resolve(import.meta.dirname, '../../tools/studio/memory-free.mts');
  const run = (...args: string[]): { status: number | null; stdout: string; stderr: string } => {
    const r = spawnSync(
      process.execPath,
      ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', cli, ...args],
      {
        encoding: 'utf8',
        timeout: 60_000,
      },
    );
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  };

  it('exits 5 with the refusal line when the need is past the machine', () => {
    const r = run('1000000');
    expect(r.status).toBe(5);
    // The refusal line with a free figure of whole or one-decimal GiB: matches "…needs 1000000 GiB, 472.4 GiB free\n",
    // not "…needs 1000000 GiB, 472.45 GiB free\n".
    expect(r.stdout).toMatch(/^insufficient resources: needs 1000000 GiB, \d+(\.\d)? GiB free\n$/);
  });

  it('exits 0 with the admitted line when the need fits', () => {
    const r = run('0.1');
    expect(r.status).toBe(0);
    // The admitted line: matches "enough memory: needs 0.1 GiB, 472 GiB free\n", not "enough memory: needs 0.1 GiB\n".
    expect(r.stdout).toMatch(/^enough memory: needs 0\.1 GiB, \d+(\.\d)? GiB free\n$/);
  });

  it('exits 2 naming the usage when no need is given', () => {
    const r = run();
    expect(r.status).toBe(2);
    expect(r.stderr).toBe('usage: memory-free.mts <GiB needed>\n');
  });
});
