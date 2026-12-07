// Runs some of the resource scheduler's own unit tests in a child vitest with its ledger on (tests/helpers/
// plan-ledger.ts; docs/plans/archive/resource-scheduler.md A5, A22) and answers the ledger's lines. The child must pass: a
// ledger of a red run proves nothing.

import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import type { LedgerLine } from './plan-ledger.js';

const REPO = resolve(import.meta.dirname, '..', '..');
/** The child's own bound: the plan's tests take about 10 s alone, far longer on a loaded Mac. */
export const LEDGER_RUN_MS = 240_000;

/** The ledger of `npx vitest run <files> [-t <filter>]`, run with the unit config. */
export async function planLedger(files: readonly string[], filter?: string): Promise<LedgerLine[]> {
  const dir = await mkdtemp(join(tmpdir(), 'asha-plan-ledger-'));
  const file = join(dir, 'ledger.jsonl');
  // The parent run's own vitest variables would make the child think it is a worker of the parent.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('VITEST') && key !== 'NODE_OPTIONS'),
  );
  try {
    await new Promise<void>((done, fail) => {
      execFile(
        process.execPath,
        [
          join(REPO, 'node_modules', 'vitest', 'vitest.mjs'),
          'run',
          '--config',
          join(REPO, 'vitest.config.mts'),
          // Inside the parent's own workers: the unit config's 8 more would overload a loaded Mac into 5 s timeouts
          // (vitest.config.mts; the review of 6db51e04, R1-REL-001).
          '--maxWorkers=2',
          ...files,
          ...(filter === undefined ? [] : ['-t', filter]),
        ],
        { cwd: REPO, env: { ...env, ASHA_PLAN_LEDGER: file }, timeout: LEDGER_RUN_MS, maxBuffer: 64 * 1_048_576 },
        (error, stdout, stderr) => {
          if (error === null) done();
          else
            fail(new Error(`the child vitest over ${files.join(' ')} failed: ${error.message}\n${stdout}\n${stderr}`));
        },
      );
    });
    const text = await readFile(file, 'utf8');
    return text
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as LedgerLine);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
