// The agent suites' bounds around a daemon's stop (vitest.agents.config.mts and vitest.studio.config.mts import the
// defaults, so a test and its config never disagree). Film-crew decision 86's rule, the owner's "Just add 2x-3x
// buffer on top of whatever is observed, for agent timeouts.": a wait is three times what is observed and never below
// what it waits on — and `./asha --stop` waits up to SERVER_STOP_MS itself, so a suite's wait on it covers that whole
// (debt D205, its suites' row paid 2026-11-18). Browser-safe: timing.ts imports nothing.

import { SERVER_STOP_MS } from '../../src/shared/timing.js';

/** An agent test's bound when it names none (vitest.agents.config.mts' and vitest.studio.config.mts' testTimeout). */
export const TEST_MS = 1_200_000;
/** The command's own start, its ask and its exit around the daemon's stop (STOP_MS). */
const COMMAND_MS = 30_000;
/** What a finish does besides its stop (HOOK_MS): the bound every hook had before. */
const FINISH_REST_MS = 120_000;
/**
 * `./asha --stop` (or `--stop channel=`) as a suite waits on it: the CLI's own wait, SERVER_STOP_MS (2,250 s since
 * film-crew decision 86: an agent's stop grace with one model call at its bound drained, then the model servers), and
 * 30 s for the command to start, ask the daemon and exit — over three times the 4,150 ms a whole stop with no call in
 * flight took in persistence A8c's last record (tests/agents/results/persistence.json).
 */
export const STOP_MS = SERVER_STOP_MS + COMMAND_MS;
/**
 * A hook's bound when it names none: a suite's finish (support.ts) — a recorder's end (END_BUDGET_MS, 18 s at most),
 * the stop, and the 120 s every hook had before the stop's bound was raised for the reads and checks around it.
 */
export const HOOK_MS = STOP_MS + FINISH_REST_MS;

/** A test that stops a daemon or a channel `stops` times: TEST_MS for the rest of it and STOP_MS for each stop. */
export const withStops = (stops: number): number => TEST_MS + stops * STOP_MS;
