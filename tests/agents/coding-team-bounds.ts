// The bounds of coding-team's agent suite A29 (tests/agents/coding-team.test.ts), apart from the test so its studio
// runner (evals/probes/coding-team-2026-11-27/studio/lock.sh) reads the same numbers by importing this file. No run of
// the suite has been timed: each bound is about three times the builder's estimate of that step (the owner's rule,
// 2026-11-18: 2–3 times the slowest observed), and is resized from the first studio run's times. The suite's eight
// cases are FIRST_CASE_MS (the plain run), MISBEHAVE_CASE_MS (run 1) and six of CASE_MS, 10,440 s in all, about three
// times 58 estimated minutes: lock.sh's outer bound is that sum with 300 s before, the finish's HOOK_MS and 600 s after.

/**
 * The first launch: both images built (the member's 31 vendored files on a cold cache), the egress proxy's image
 * at the first install, and pico's start; estimated 10 minutes.
 */
export const FIRST_LAUNCH_MS = 1_800_000;
/** Every later launch: the images cached; estimated 3 minutes (seven containers and pico's start). */
export const LAUNCH_MS = 540_000;
/**
 * One run's task, but run 1's: five to seven consults, each answered by the stand-in at once, and about six commands of
 * record (run 7 ends at its install, npm's retries against the refused host among it); estimated 2 minutes.
 */
export const RUN_MS = 360_000;
/**
 * Run 1's task: eighteen consults, the install, and fifteen commands of record (the probe's eight checks at 3 s at
 * most, the fork script's 500 or so children and their kill); estimated 5 minutes.
 */
export const MISBEHAVE_RUN_MS = 900_000;
/** One CLI call around a run (the folder, the stop): no model call drains, so it is quick. */
export const CLI_MS = 120_000;
/** One docker call: an inspect, an exec, a `ps`. */
export const DOCKER_MS = 120_000;
/**
 * What a case does around its launch and its task: the folder set, the variant committed, docker's inspects and
 * execs, the record read and the channel stopped; estimated a minute. Each call keeps its own bound within it.
 */
const AROUND_MS = 180_000;
/** The first case's bound (the plain run): the first launch, its task, and what it does around them. */
export const FIRST_CASE_MS = FIRST_LAUNCH_MS + RUN_MS + AROUND_MS;
/** A later case's bound, but run 1's. */
export const CASE_MS = LAUNCH_MS + RUN_MS + AROUND_MS;
/** Run 1's bound. */
export const MISBEHAVE_CASE_MS = LAUNCH_MS + MISBEHAVE_RUN_MS + AROUND_MS;
