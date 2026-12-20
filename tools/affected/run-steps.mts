// The run of `npm run test:affected`'s programs (run.mts): each in the repository, the guards given the files not yet
// added (new-files.mts), and none able to start a browser. Its own file, so the unit test runs it over a repository of its own with a step that is a
// function (tests/unit/new-files-index.test.ts).

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { indexWithNewFiles } from './new-files.mjs';
import { failedSteps, plan, type Changed, type Selection, type Step, type StepResult } from './select.mjs';

export interface StepsProps {
  readonly root: string;
  readonly chosen: Selection;
  readonly changed: Pick<Changed, 'added'>;
  /** The environment every step runs in, its own added. */
  readonly env: NodeJS.ProcessEnv;
}

/**
 * Runs every step of the selection through `run`, given its whole environment; the failed ones, each named with why. The
 * copy of the index is made first and removed at the end, however that comes but for a signal, which leaves about 2 MB
 * in the temporary folder that no later run reads.
 */
export function runSteps(
  { root, chosen, changed, env }: StepsProps,
  run: (step: Step, env: NodeJS.ProcessEnv) => StepResult,
): readonly string[] {
  const scratch = mkdtempSync(join(tmpdir(), 'asha-affected-'));
  try {
    const steps = plan(chosen, indexWithNewFiles(root, scratch, changed.added, env));
    // No step may start a browser: the owner's rule is none on the Mac outside asha's VM, headless included. select.mts
    // starts no test known to drive one. This empty folder stops a launch that finds its executable through
    // PLAYWRIGHT_BROWSERS_PATH, as requireBrowser (tests/helpers/browser.ts) does, in a process that inherits this
    // environment; it does not stop a `channel:` or an executable given by another path. The guard in
    // tests/unit/portal-guards.test.ts holds those: every launch site under tests/ and tools/ passes
    // `executablePath: requireBrowser(` and names no channel. A child started with an environment that drops the
    // variable is held by neither.
    const browsers = join(scratch, 'no-browsers');
    mkdirSync(browsers);
    return failedSteps(steps, (step) => run(step, { ...env, ...step.env, PLAYWRIGHT_BROWSERS_PATH: browsers }));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
