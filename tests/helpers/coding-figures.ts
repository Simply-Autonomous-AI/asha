// The coding recipe's figures (docs/plans/archive/coding-agent.md R22, The figures): each worked out from M1's measures by
// the rule its row names, and R4's check that M1's silences, tripled and scaled, sit within every entered rung's
// bounds. A22's test feeds these the probe folder's records at step 8; tests/unit/coding-figures.test.ts proves them.
import { FOLDER_TASK_FIXED_MS } from '../../src/daemon/definitions/index.js';

/** R14's ceilings and floors the rows name. */
const CALL_LIMIT_MAX = 1_000;
const MEMORY_GIB_MIN = 2;
const MEMORY_GIB_MAX = 8;
const CPUS_MIN = 1;
const CPUS_MAX = 4;
/** The rows' factors: three times a session or a call, twice a peak. */
const SESSION_FACTOR = 3;
const PEAK_FACTOR = 2;
const CALL_STEP = 10;
const BOUND_STEP_MS = 60_000;

/** What M1 records, as the figures read it. */
export interface M1Measures {
  /** Per session, its wall time, its model calls and opencode's exit. */
  readonly sessions: readonly { readonly ms: number; readonly calls: number; readonly exit: number | null }[];
  /** The container's peak memory, GiB, and peak CPU share, cores, from the 1,000 ms samples. */
  readonly peakMemoryGiB: number;
  readonly peakCpuCores: number;
  /** The slowest entered rung's 12,000-token call time over the exercise model's (E1). */
  readonly slowestOverExercise: number;
  /**
   * R22's floor (the owner's record model-ladder-opencode-session-under-header-timeout (d), coding-agent Answered 23):
   * the slowest entered rung's opencode headerTimeout (its first-chunk bound and LOOP_SILENCE_MARGIN_MS) plus one
   * 12,000-token call's generation time on it (E1: its whole call less its wait to a first chunk). Absent, no floor.
   */
  readonly sessionFloorMs?: number;
}

export interface CodingFigures {
  readonly callLimit: number;
  readonly opencodeBoundMs: number;
  readonly memoryGiB: number;
  readonly cpus: number;
  readonly messageTimeoutMs: number;
}

const upTo = (value: number, step: number): number => Math.ceil(value / step) * step;

/** The ratio's resolution: it is read in millionths, so the products below are whole numbers. */
const RATIO_MILLIONTHS = 1_000_000;

/**
 * Three times `ms` (whole milliseconds) scaled by `ratio`, rounded up to a multiple of `step`, in integers: a float
 * product such as 3 × 600,000 × 1.1 = 1,980,000.0000000002 would round an exact multiple up a whole step.
 */
function scaledUpTo(ms: number, ratio: number, step: number): number {
  const product = BigInt(SESSION_FACTOR) * BigInt(ms) * BigInt(Math.round(ratio * RATIO_MILLIONTHS));
  const unit = BigInt(step) * BigInt(RATIO_MILLIONTHS);
  return Number((product + unit - 1n) / unit) * step;
}

/** The figures by The figures' rules; throws naming the reason when M1 holds no session or memory passes 8 GiB. */
export function codingFigures(m1: M1Measures): CodingFigures {
  if (m1.sessions.length === 0)
    throw new Error(
      "M1's record holds no session: no figure can be worked out (docs/plans/archive/coding-agent.md R22)",
    );
  const mostCalls = Math.max(...m1.sessions.map((s) => s.calls));
  const longest = Math.max(...m1.sessions.map((s) => s.ms));
  const memoryGiB = Math.max(MEMORY_GIB_MIN, Math.ceil(PEAK_FACTOR * m1.peakMemoryGiB));
  if (memoryGiB > MEMORY_GIB_MAX)
    throw new Error(
      `folderTask.memoryGiB would be ${String(memoryGiB)} (twice the peak ${String(m1.peakMemoryGiB)} GiB, rounded up), above R14 range of ${String(MEMORY_GIB_MIN)} to ${String(MEMORY_GIB_MAX)}: step 8 stops (docs/plans/archive/coding-agent.md R22)`,
    );
  const opencodeBoundMs = Math.max(
    scaledUpTo(longest, m1.slowestOverExercise, BOUND_STEP_MS),
    upTo(m1.sessionFloorMs ?? 0, BOUND_STEP_MS),
  );
  return {
    callLimit: Math.min(CALL_LIMIT_MAX, upTo(SESSION_FACTOR * mostCalls, CALL_STEP)),
    opencodeBoundMs,
    memoryGiB,
    cpus: Math.min(CPUS_MAX, Math.max(CPUS_MIN, Math.ceil(PEAK_FACTOR * m1.peakCpuCores))),
    messageTimeoutMs: opencodeBoundMs + FOLDER_TASK_FIXED_MS,
  };
}

/** One entered rung's two silence bounds, its entry's own or the gateway's. */
export interface RungBounds {
  readonly rung: string;
  readonly firstChunkBoundMs: number;
  readonly idleBoundMs: number;
}

/**
 * R4's check (A22): three times M1's longest wait for a first chunk and its longest gap between chunks, each scaled to
 * the slowest entered rung as opencodeBoundMs is, must be within every entered rung's bounds. Each rung that is not,
 * named; an empty list when all hold.
 */
export function silenceWithinBounds(
  calls: readonly { readonly firstChunkMs: number; readonly longestGapMs: number }[],
  slowestOverExercise: number,
  rungs: readonly RungBounds[],
): readonly string[] {
  const scaled = (ms: number): number => scaledUpTo(ms, slowestOverExercise, 1);
  const wait = scaled(Math.max(0, ...calls.map((c) => c.firstChunkMs)));
  const gap = scaled(Math.max(0, ...calls.map((c) => c.longestGapMs)));
  return rungs.flatMap((r) => [
    ...(r.firstChunkBoundMs < wait
      ? [
          `${r.rung}: its first-chunk bound ${String(r.firstChunkBoundMs)} ms is below ${String(wait)} ms, three times M1's longest wait for a first chunk, scaled`,
        ]
      : []),
    ...(r.idleBoundMs < gap
      ? [
          `${r.rung}: its idle bound ${String(r.idleBoundMs)} ms is below ${String(gap)} ms, three times M1's longest gap between chunks, scaled`,
        ]
      : []),
  ]);
}
