// The unit suite's load guard under a real vitest run (tests/helpers/unit-load-guard.ts; debt D298): the same setup
// function the unit config's global setup calls, given a busy machine (a load of 1,000 on 14 cores) in a project of its
// own, refuses a run of no named files and starts a run of one or of two named files. This is what proves that
// vitest's `filenamePattern`, which the guard reads to tell them apart, is set by the pinned vitest before its global
// setups run; the decision and the messages are tests/unit/unit-load-guard.test.ts's, on exact figures.

import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { runVitest } from '../helpers/run-vitest.js';

const GUARD = resolve(import.meta.dirname, '..', 'helpers', 'unit-load-guard.ts');
const BUSY_LOAD = 1000;
const CORES = 14;
// Three runs, each bounded at 60 s by runVitest; about 0.5 s each on an idle machine (2026-11-30).
const TEST_MS = 200_000;

async function busyProject(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'asha-unit-load-guard-'));
  await writeFile(join(dir, 'a.test.ts'), "it('a runs', () => undefined);\n");
  await writeFile(join(dir, 'b.test.ts'), "it('b runs', () => undefined);\n");
  await writeFile(
    join(dir, 'busy.global.ts'),
    `import { unitLoadSetup } from ${JSON.stringify(GUARD)};\n` +
      'export default function setup(project) {\n' +
      `  unitLoadSetup({ vitest: project.vitest, loadavg: () => [${String(BUSY_LOAD)}, 0, 0], availableParallelism: () => ${String(CORES)} });\n` +
      '}\n',
  );
  await writeFile(
    join(dir, 'vitest.config.mjs'),
    "export default { test: { globals: true, include: ['*.test.ts'], globalSetup: ['./busy.global.ts'] } };\n",
  );
  return dir;
}

describe('the unit suite load guard, in a real vitest run on a busy machine', () => {
  it(
    'refuses a run of no named files, with the exact message and no test run, and starts one or two named files',
    async () => {
      const dir = await busyProject();
      const config = ['run', '--config', 'vitest.config.mjs'];

      const whole = await runVitest(config, dir);
      expect(whole.code, whole.out).toBe(1);
      expect(whole.out).toContain(
        'unit suite refused: load 1000.00 is over 21 (1.5 × 14 cores); start it when the machine is quieter. Nothing ran.',
      );
      expect(whole.out).not.toContain('Test Files');

      const one = await runVitest([...config, 'a.test.ts'], dir);
      expect(one.code, one.out).toBe(0);
      expect(one.out).toContain('Test Files  1 passed (1)');
      expect(one.out).not.toContain('unit suite refused');

      const two = await runVitest([...config, 'a.test.ts', 'b.test.ts'], dir);
      expect(two.code, two.out).toBe(0);
      expect(two.out).toContain('Test Files  2 passed (2)');
      expect(two.out).not.toContain('unit suite refused');
    },
    TEST_MS,
  );
});
