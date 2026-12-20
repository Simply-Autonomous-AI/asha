// The bounds of the coding team's three studio files on the real pack (docs/plans/archive/coding-team.md step 11, R30, R31):
// tests/agents/coding-team-step11.studio.test.ts, coding-team-eval.studio.test.ts and d05-coding-team.studio.test.ts,
// apart from the tests so their studio runner (evals/probes/coding-team-2026-11-28/studio/lock.sh) reads the same
// numbers by importing this file. A run's task is bounded by the eval's own 8 hours (R27; the owner's records
// `coding-team-director-bound` (b), Answered 70, and `coding-team-production-bounds` (b)): the pack's director has no
// clock on the whole run, only its progress bound, so the eval and its tests hold the 8 hours here, on the waiting side.

/** The eval's and its tests' bound on one run's task (R27, Answered 70): 28,800,000 ms, 8 h. */
export const EVAL_RUN_BOUND_MS = 28_800_000;

/** The launch: both images' builds on a cold cache, and the rung's model loaded (the twin's figure, coding-team.test.ts). */
export const LAUNCH_MS = 1_800_000;
/** What the CLI waits beyond the run's bound for its reply. */
export const REPLY_MS = 120_000;
/** One CLI call around a run (the folder, the stop). */
export const CLI_MS = 120_000;
/** One scoring container's whole run: the tip unpacked and one `node --test`. */
export const DOCKER_MS = 120_000;
/** The CLI calls around a run (the folder, the stop) and the scoring containers (the hidden test, the coverage). */
const CLI_CALLS = 2;
const SCORING_CALLS = 2;

/** One run's task: the eval's 8 h, and the CLI's wait beyond it. */
export function runMs(): number {
  return EVAL_RUN_BOUND_MS + REPLY_MS;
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
