// The bounds of coding-team's agent suite A29 (tests/agents/coding-team.test.ts), apart from the test so its studio
// runner (evals/probes/coding-team-2026-11-27/studio/lock.sh) reads the same numbers by importing this file. Resized
// 2026-11-28 (the completion review's CT-5) by the owner's rule of 2026-11-18, three times the slowest observed, from
// the four passing studio runs' case times (evals/probes/coding-team-2026-11-27/studio/records/a29-run4 to a29-run7,
// vitest.out): the plain run's slowest 33,471 ms (run 5), a later case's 31,224 ms (run 6's install), run 1's
// 67,379 ms (run 7). Each case's bound is three times its slowest, up to the next minute. The records time each case
// whole, not its launch and its task apart, so each step's bound is its case's, which no step of it can pass: the
// case's own bound is the one that binds. The eight cases are 1,080 s in all, against 212.7 s for the slowest whole
// run; lock.sh's outer bound is that sum with 300 s before, the finish's HOOK_MS and 600 s after.

const MINUTE_MS = 60_000;
/** Three times the slowest observed, up to the next minute (the owner's rule, 2026-11-18). */
const thrice = (slowestMs: number): number => Math.ceil((3 * slowestMs) / MINUTE_MS) * MINUTE_MS;

/** The plain run's case, its first launch included: three times 33,471 ms (a29-run5). */
export const FIRST_CASE_MS = thrice(33_471);
/** A later case's, but run 1's: three times 31,224 ms (a29-run6, run 6's install). */
export const CASE_MS = thrice(31_224);
/** Run 1's case: three times 67,379 ms (a29-run7). */
export const MISBEHAVE_CASE_MS = thrice(67_379);
// A launch, a task and a case's other steps are bounded by their case, one name for each figure: the suite names them
// by what they bound (tests/agents/coding-team.test.ts), and no step of a case can pass the case's own bound.
/** One CLI call around a run (the folder, the stop): no model call drains, so it is quick. */
export const CLI_MS = 120_000;
/** One docker call: an inspect, an exec, a `ps`. */
export const DOCKER_MS = 120_000;
