// A real vitest run, for the integration tests that prove what a config or a global setup does to one: its exit code and
// its report with the colour codes taken out. Bounded: a run that outlasts RUN_VITEST_MS is killed and fails the test
// naming its arguments and what it had printed.

import { execFile } from 'node:child_process';
import { join, resolve } from 'node:path';

const REPO = resolve(import.meta.dirname, '..', '..');
const VITEST = join(REPO, 'node_modules', '.bin', 'vitest');

/** About 0.5 s each on an idle machine (2026-09-27); the bound is a guard against a hang, not a target. */
const RUN_VITEST_MS = 60_000;

// ESC written via its character code, not a literal control character in the pattern (no-control-regex).
const ESC_CODE = 0x1b;
const ESC = String.fromCharCode(ESC_CODE);
// An ANSI colour code: "ESC[31m" matches, "[31m" without the ESC does not.
// https://regex101.com/?regex=%5Cx1b%5C%5B%5B0-9%3B%5D*m&flags=g&testString=%1B%5B31mred%20%5B31m
const ANSI_SGI = new RegExp(`${ESC}\\[[0-9;]*m`, 'g');
const MS_PER_SECOND = 1000;

export interface VitestRun {
  readonly code: number;
  /** Standard output then standard error, the colour codes removed. */
  readonly out: string;
}

/** Runs the repository's vitest with `args` from `cwd` (the repository root by default). */
export function runVitest(args: readonly string[], cwd: string = REPO): Promise<VitestRun> {
  return new Promise((done, fail) =>
    execFile(VITEST, [...args], { cwd, timeout: RUN_VITEST_MS, killSignal: 'SIGKILL' }, (error, stdout, stderr) => {
      if (error?.killed) {
        fail(
          new Error(`vitest ${args.join(' ')} exceeded ${String(RUN_VITEST_MS / MS_PER_SECOND)} s\n${stdout}${stderr}`),
        );
        return;
      }
      let code: number;
      if (error === null) {
        code = 0;
      } else {
        code = typeof error.code === 'number' ? error.code : -1;
      }
      // Colour codes stripped: a FORCE_COLOR in the environment colours vitest's report (the tests read it as text).
      done({ code, out: `${stdout}${stderr}`.replace(ANSI_SGI, '') });
    }),
  );
}
