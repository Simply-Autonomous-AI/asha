// The bounds of the coding team's three studio files on the real pack (docs/plans/coding-team.md step 11, R30, R31):
// tests/agents/coding-team-step11.studio.test.ts, coding-team-eval.studio.test.ts and d05-coding-team.studio.test.ts,
// apart from the tests so their studio runner (evals/probes/coding-team-2026-11-28/studio/lock.sh) reads the same
// numbers by importing this file. A run's task is bounded by the director's own message bound (R27, 28,800,000 ms, read
// from the pack); no run on a real model has been timed yet, so each case's bound is that worst case, and step 11's
// records resize the launch and the outer bounds (the owner's rule of 2026-11-18: 2–3 times the slowest observed).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** The director's own message bound, read from the pack (R27: 28,800,000 ms). */
export function directorBoundMs(): number {
  const file = join(import.meta.dirname, '..', '..', 'modules', 'coding_team', 'director.json');
  const recipe = JSON.parse(readFileSync(file, 'utf8')) as { readonly messageTimeoutMs: unknown };
  if (typeof recipe.messageTimeoutMs !== 'number') throw new Error(`${file} has no numeric messageTimeoutMs`);
  return recipe.messageTimeoutMs;
}

/** The launch: both images' builds on a cold cache, and the rung's model loaded (the twin's figure, coding-team.test.ts). */
export const LAUNCH_MS = 1_800_000;
/** What the CLI waits beyond the director's bound for its reply. */
export const REPLY_MS = 120_000;
/** One CLI call around a run (the folder, the stop). */
export const CLI_MS = 120_000;
/** One scoring container's whole run: the tip unpacked and one `node --test`. */
export const DOCKER_MS = 120_000;
/** The CLI calls around a run (the folder, the stop) and the scoring containers (the hidden test, the coverage). */
const CLI_CALLS = 2;
const SCORING_CALLS = 2;

/** One run's task: the director's own bound, and the CLI's wait beyond it. */
export function runMs(): number {
  return directorBoundMs() + REPLY_MS;
}

/** One case run's test bound: its launch, its task, the CLI calls and the scoring containers. */
export function caseMs(): number {
  return LAUNCH_MS + runMs() + CLI_CALLS * CLI_MS + SCORING_CALLS * DOCKER_MS;
}

/** Step 11's launches: three of "fix the defect" (the plan's step 11). */
export const STEP11_RUNS = 3;
/** R30's cases and repeats: 15 runs. */
export const EVAL_RUNS = 15;
/** The demo page's one run (R31). */
export const DEMO_RUNS = 1;

/** Every case of a suite, summed: the test file's own bounds, which lock.sh's outer bound adds its margins to. */
export function suiteMs(runs: number): number {
  return runs * caseMs();
}
