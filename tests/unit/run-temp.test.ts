// Each test run's temporary files in a folder of its own, removed when the run ends (tests/helpers/run-temp.ts): this
// very run's tmpdir() is its run folder; the setup sweeps the folders of runs that died and nothing else, each claimed by
// a rename first, so that of two runs started together one removes it and the other leaves it; its teardown removes its
// own; and every vitest config makes it its first global setup.

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { makeImmutable } from '../../src/daemon/images/index.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { RUN_TEMP_PREFIX, runTempSetup } from '../helpers/run-temp.js';

const ROOT = resolve(import.meta.dirname, '..', '..');

describe("a test run's temporary folder", () => {
  it("is where this run's tmpdir() points, in this worker too: the unit config's first global setup made it", () => {
    expect(tmpdir()).toMatch(/\/asha-run-\d+-[A-Za-z0-9]{6}$/);
    expect(existsSync(tmpdir())).toBe(true);
  });

  it('sweeps only the run folders whose vitest process has ended, makes its own, points TMPDIR at it; the teardown puts TMPDIR back and removes it', async () => {
    const base = mkdtempSync(join(tmpdir(), 'base-'));
    for (const name of [
      'asha-run-111-AbC123',
      'asha-run-222-xyz789',
      'asha-run-x-AbC123',
      'asha-home-AbC123',
      'asha-run-333-short',
    ])
      mkdirSync(join(base, name));
    writeFileSync(join(base, 'asha-run-111-AbC123', 'left.txt'), 'by a run killed before its teardown');
    const env: NodeJS.ProcessEnv = { TMPDIR: '/before' };
    const { dir, teardown } = await runTempSetup({ base, pid: 444, isAlive: (pid) => pid === 222, env });
    expect(dir.startsWith(join(base, `${RUN_TEMP_PREFIX}444-`))).toBe(true);
    expect(env['TMPDIR']).toBe(dir);
    // 111's process has ended: its folder goes. 222's runs on, and the rest are no run folders: they stay.
    expect(readdirSync(base).toSorted(byCodeUnit)).toEqual(
      [
        'asha-home-AbC123',
        'asha-run-222-xyz789',
        'asha-run-333-short',
        'asha-run-x-AbC123',
        dir.slice(base.length + 1),
      ].toSorted(byCodeUnit),
    );
    writeFileSync(join(dir, 'made-by-a-test.txt'), 'x');
    // An immutable staged build context, as a daemon's launch leaves one (debt D322), goes with the rest.
    mkdirSync(join(dir, 'home', 'staging', 'ctx-demo-00'), { recursive: true });
    writeFileSync(join(dir, 'home', 'staging', 'ctx-demo-00', 'Dockerfile'), 'FROM scratch\n');
    await makeImmutable([join(dir, 'home', 'staging')]);
    await teardown();
    expect(env['TMPDIR']).toBe('/before');
    expect(existsSync(dir)).toBe(false);
  });

  it('the teardown removes TMPDIR again when the run began without one', async () => {
    const base = mkdtempSync(join(tmpdir(), 'base-'));
    const env: NodeJS.ProcessEnv = {};
    const { teardown } = await runTempSetup({ base, pid: 555, isAlive: () => true, env });
    expect(env['TMPDIR']).toMatch(/\/asha-run-555-[A-Za-z0-9]{6}$/);
    await teardown();
    expect('TMPDIR' in env).toBe(false);
  });

  describe("two runs and one dead run's folder", () => {
    const DEAD = 'asha-run-111-AbC123';
    const CLAIMED = 'asha-run-444-AbC123';

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    /** A base holding one dead run's folder with a file in it. */
    function baseWithDeadRun(): string {
      const base = mkdtempSync(join(tmpdir(), 'base-'));
      mkdirSync(join(base, DEAD));
      writeFileSync(join(base, DEAD, 'left.txt'), 'x');
      return base;
    }

    /** Puts `body` first on PATH as `chflags`; $REAL_PATH is the PATH that holds the real one, $S this folder. */
    function standInChflags(body: string): string {
      const s = mkdtempSync(join(tmpdir(), 'stand-in-'));
      writeFileSync(join(s, 'chflags'), `#!/bin/sh\nS='${s}'\necho "$*" >> "$S/calls"\n${body}`, { mode: 0o755 });
      vi.stubEnv('REAL_PATH', process.env['PATH'] ?? '');
      vi.stubEnv('PATH', `${s}:${process.env['PATH'] ?? ''}`);
      return s;
    }

    const calls = (s: string): string[] => readFileSync(join(s, 'calls'), 'utf8').trimEnd().split('\n');

    it(
      'one claims the dead folder and removes it, the other, started while it does, leaves it: both set up',
      { timeout: 20_000 },
      async () => {
        const base = baseWithDeadRun();
        // The first chflags stops until `go`. A second one, which only a second sweeper of the same folder starts, lets the
        // first go, waits until the folder is gone, and then walks it: the collision of 2026-12-11, whatever the machine's load.
        const s =
          standInChflags(`wait_until() { n=0; until eval "$1"; do n=$((n+1)); [ $n -gt 1000 ] && exit 99; sleep 0.01; done; }
if mkdir "$S/first" 2>/dev/null; then wait_until '[ -e "$S/go" ]'; else : > "$S/go"; wait_until "[ ! -e '$3' ]"; fi
PATH="$REAL_PATH" exec chflags "$@"
`);
        const alive = (pid: number): boolean => pid !== 111;
        const first = Promise.allSettled([runTempSetup({ base, pid: 444, isAlive: alive, env: {} })]);
        await vi.waitFor(() => {
          expect(existsSync(join(s, 'first'))).toBe(true);
        }, 10_000);
        const [second] = await Promise.allSettled([runTempSetup({ base, pid: 555, isAlive: alive, env: {} })]);
        writeFileSync(join(s, 'go'), '');
        const [firstDone] = await first;

        expect([firstDone.status, second.status]).toEqual(['fulfilled', 'fulfilled']);
        expect(calls(s)).toEqual([`-R nouchg ${join(base, CLAIMED)}`]);
        const left = readdirSync(base).map((f) => f.replace(/-[A-Za-z0-9]{6}$/, ''));
        expect(left.toSorted(byCodeUnit)).toEqual(['asha-run-444', 'asha-run-555']);
        expect(existsSync(join(base, CLAIMED))).toBe(false);
      },
    );

    it('a folder another run claimed after this one listed it is left to that run', async () => {
      const base = baseWithDeadRun();
      const { dir } = await runTempSetup({
        base,
        pid: 555,
        // Asked once the folders are listed and before this run claims: the other run's claim lands between the two.
        isAlive: () => {
          renameSync(join(base, DEAD), join(base, CLAIMED));
          return false;
        },
        env: {},
      });
      expect(readdirSync(base).toSorted(byCodeUnit)).toEqual([CLAIMED, dir.slice(base.length + 1)]);
      expect(readFileSync(join(base, CLAIMED, 'left.txt'), 'utf8')).toBe('x');
    });

    it("a claimed folder whose claimer died is swept by a later run; the claimer's own failure is not hidden", async () => {
      const base = baseWithDeadRun();
      const s = standInChflags('echo "chflags: no" >&2\nexit 1\n');
      await expect(runTempSetup({ base, pid: 444, isAlive: () => false, env: {} })).rejects.toThrow(
        `Command failed: chflags -R nouchg ${join(base, CLAIMED)}\nchflags: no\n`,
      );
      expect(readdirSync(base)).toEqual([CLAIMED]);
      rmSync(join(s, 'chflags'));
      const { dir } = await runTempSetup({ base, pid: 555, isAlive: () => false, env: {} });
      expect(readdirSync(base)).toEqual([dir.slice(base.length + 1)]);
    });

    it('a claim that fails for any reason but the folder being gone fails the setup', async () => {
      const base = baseWithDeadRun();
      mkdirSync(join(base, CLAIMED));
      writeFileSync(join(base, CLAIMED, 'held.txt'), 'x');
      await expect(runTempSetup({ base, pid: 444, isAlive: (pid) => pid === 444, env: {} })).rejects.toMatchObject({
        code: 'ENOTEMPTY',
        syscall: 'rename',
      });
      expect(readdirSync(base).toSorted(byCodeUnit)).toEqual([DEAD, CLAIMED]);
    });
  });

  it('every vitest config makes it the first global setup', () => {
    const configs = readdirSync(ROOT).filter((f) => /^vitest(\.[a-z]+)?\.config\.mts$/.test(f));
    expect(configs.length).toBeGreaterThanOrEqual(6);
    const first = configs.map((f) => [
      f,
      /globalSetup:\s*\[\s*'([^']+)'/.exec(readFileSync(join(ROOT, f), 'utf8'))?.[1] ?? null,
    ]);
    expect(first).toEqual(configs.map((f) => [f, 'tests/helpers/run-temp.global.ts']));
  });
});
