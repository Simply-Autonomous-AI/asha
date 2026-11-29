// tools/studio/memory-free.mts (docs/plans/archive/model-builds.md R20, A22): the memory check every step-8 studio step and
// the studio test make first — the machine's memory less the sum of every process's resident size, against the
// entry's residentPeakGiB — and the one line each prints, refused or admitted. Pure over a reading; the reading's own
// parse of `ps -axo rss=` and the command line's exit status as lock.sh reads them.

import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { checkMemory, memoryVerdict, parseRss } from '../../tools/studio/memory-free.mjs';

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

  it("reads memory the processes' resident sizes sum past as 0 GiB free, never a negative figure, and refuses", () => {
    // Shared pages (libraries, shared memory) are counted in every process's resident size, so the sum can pass
    // hw.memsize: GitHub's 7 GiB runner printed "-0.6 GiB free" (run 46162674458). Nothing is free then, and no need
    // above nothing is met.
    const sevenGiB = 7 * GIB;
    const over = [Math.round(7.6 * 1024 * 1024)];
    expect(memoryVerdict({ memBytes: sevenGiB, rssKiB: over }, 0.1)).toEqual({
      ok: false,
      needGiB: 0.1,
      freeGiB: 0,
      line: 'insufficient resources: needs 0.1 GiB, 0 GiB free',
    });
    // Just over the memory by a byte's worth of KiB: the floor to a decimal must not make it -0.1.
    const justOver = [Math.ceil(sevenGiB / 1024) + 1];
    const verdict = memoryVerdict({ memBytes: sevenGiB, rssKiB: justOver }, 1);
    expect([verdict.ok, verdict.freeGiB, Object.is(verdict.freeGiB, 0), verdict.line]).toEqual([
      false,
      0,
      true,
      'insufficient resources: needs 1 GiB, 0 GiB free',
    ]);
    // Exactly the memory resident: 0 free, and the smallest need is still refused.
    expect(memoryVerdict({ memBytes: sevenGiB, rssKiB: [7 * 1024 * 1024] }, 0.001)).toEqual({
      ok: false,
      needGiB: 0.001,
      freeGiB: 0,
      line: 'insufficient resources: needs 0.001 GiB, 0 GiB free',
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
  // The exits and lines over an injected reading, so no case reads this host's memory (on GitHub's runner, 7 GiB, the
  // admitted case exited 5 and the refused one printed a negative figure).
  const reading =
    (rssGiB: number, memGiB = 512) =>
    () => ({ memBytes: memGiB * GIB, rssKiB: rssOf(rssGiB) });

  it('exits 5 with the refusal line when the need is past the machine, whatever the machine', () => {
    expect(checkMemory(['400'], reading(380))).toEqual({
      status: 5,
      stdout: 'insufficient resources: needs 400 GiB, 132 GiB free\n',
      stderr: '',
    });
    // Resident sizes summing past the memory: 0 free, exit 5, a line a person and lock.sh can read.
    expect(checkMemory(['1'], reading(8, 7))).toEqual({
      status: 5,
      stdout: 'insufficient resources: needs 1 GiB, 0 GiB free\n',
      stderr: '',
    });
  });

  it('exits 0 with the admitted line when the need fits, whatever the machine', () => {
    expect(checkMemory(['0.1'], reading(380))).toEqual({
      status: 0,
      stdout: 'enough memory: needs 0.1 GiB, 132 GiB free\n',
      stderr: '',
    });
    expect(checkMemory(['132'], reading(380))).toEqual({
      status: 0,
      stdout: 'enough memory: needs 132 GiB, 132 GiB free\n',
      stderr: '',
    });
  });

  it('exits 2 naming the usage when no need is given, reading nothing', () => {
    const never = (): never => {
      throw new Error('read the memory with no need given');
    };
    expect(checkMemory([], never)).toEqual({ status: 2, stdout: '', stderr: 'usage: memory-free.mts <GiB needed>\n' });
  });

  it('lets a need that is not a positive number fail loudly, as the command exits 1 on it', () => {
    expect(() => checkMemory(['soon'], reading(380))).toThrow(
      'the memory needed must be a positive number of GiB, not NaN',
    );
  });

  // The process itself, as lock.sh runs it: its wiring of `ps`, hw.memsize, the exit status and the streams. Only the
  // two cases no host can change: a need no machine has, and no need at all.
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

  it('run as a process on this host: a need of 1,000,000 GiB exits 5 with a whole or one-decimal free figure, never a negative one', () => {
    const r = run('1000000');
    expect(r.status).toBe(5);
    // The refusal line with a free figure of whole or one-decimal GiB: matches "…needs 1000000 GiB, 472.4 GiB free\n",
    // not "…needs 1000000 GiB, 472.45 GiB free\n" and not "…, -0.6 GiB free\n".
    expect(r.stdout).toMatch(/^insufficient resources: needs 1000000 GiB, \d+(\.\d)? GiB free\n$/);
  });

  it('run as a process: no need given exits 2 naming the usage', () => {
    const r = run();
    expect(r.status).toBe(2);
    expect(r.stderr).toBe('usage: memory-free.mts <GiB needed>\n');
  });
});
