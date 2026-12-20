// The coding team's figures from step 11's records (docs/plans/archive/coding-team.md R27, step 11): each model member's
// `memberTask.callLimit` and `opencodeBoundMs` by R27's own rule, its `messageTimeoutMs`, R27's worst case against the
// director's deadline, and which rows of step 11's outcome table the records trigger. Pure: step 11's report
// (evals/probes/coding-team-2026-11-28/report.mts) feeds it the records; tests/unit/coding-team-figures.test.ts proves it.
// coding-agent's rule (tests/helpers/coding-figures.ts) differs on purpose: its call limit rounds up to 10 and its
// message bound adds FOLDER_TASK_FIXED_MS; R27's adds 30,000 and says "three times the most calls", no rounding.

/** R27's factor: three times the most calls and the slowest session (the owner's rule of 2026-11-18). */
const FACTOR = 3;
/** R27: the session bound rounded up to a whole 60,000 ms. */
const BOUND_STEP_MS = 60_000;
/** R27: `messageTimeoutMs` is `opencodeBoundMs` + 30,000 (two kills of 10,000 and 10,000 to take the file). */
const MEMBER_WAITS_MS = 30_000;
/** R33: the run's consults at most. */
const CONSULTS = 53;
/** R19: three rounds, each with its measurement. */
const ROUNDS = 3;
/** R16: the coder's five sessions, each with a test run. */
const CODER_SESSIONS = 5;
/** R19: a round's six fix sessions, each with a test run. */
const FIX_SESSIONS = 6;
/** R27's run: at most 5 + 6 × 3 runs of the test command after the baseline. */
const TEST_RUNS = CODER_SESSIONS + FIX_SESSIONS * ROUNDS;
/** R27: the director's deadline, 995,000 ms before its 28,800,000 ms bound. */
const DEADLINE_MS = 27_805_000;

/** coding-agent's figures, which R27's are never below: the six recipes' `memberTask` until step 11. */
export interface Floor {
  readonly callLimit: number;
  readonly opencodeBoundMs: number;
}

/** One member session as step 11 records it. */
export interface MemberSession {
  readonly member: string;
  readonly ms: number;
  readonly calls: number;
  /** A request refused for its length (the prompt and answer past the window). */
  readonly refusedForLength: boolean;
  /** A request the shim refused `call_limit`. */
  readonly refusedCallLimit: boolean;
  /** opencode compacted the session's history. */
  readonly compacted: boolean;
  /** The session reached `opencodeBoundMs`. */
  readonly pastBound: boolean;
  /** The member took an answer file, or the final text was a form's one line. */
  readonly answered: boolean;
}

/** One run as step 11 records it. */
export interface MeasuredRun {
  readonly wallMs: number;
  readonly consults: number;
  readonly result: string;
  readonly sessions: readonly MemberSession[];
}

export interface MemberFigures {
  readonly callLimit: number;
  readonly opencodeBoundMs: number;
  readonly messageTimeoutMs: number;
}

/** R27's rule after step 11, over every member session of every run; throws when the records hold none. */
export function memberFigures(runs: readonly MeasuredRun[], floor: Floor): MemberFigures {
  const sessions = runs.flatMap((r) => r.sessions);
  if (sessions.length === 0)
    throw new Error(
      'step 11 recorded no member session: no figure can be worked out (docs/plans/archive/coding-team.md R27)',
    );
  const mostCalls = Math.max(...sessions.map((s) => s.calls));
  const slowest = Math.max(...sessions.map((s) => s.ms));
  const opencodeBoundMs = Math.max(
    floor.opencodeBoundMs,
    Math.ceil((FACTOR * slowest) / BOUND_STEP_MS) * BOUND_STEP_MS,
  );
  return {
    callLimit: Math.max(floor.callLimit, FACTOR * mostCalls),
    opencodeBoundMs,
    messageTimeoutMs: opencodeBoundMs + MEMBER_WAITS_MS,
  };
}

/** The bounds R27's worst case sums, from the profile's commands of record and the install. */
export interface RunBounds {
  readonly messageTimeoutMs: number;
  /** The install's `timeoutMs` (0 with no install). */
  readonly installMs: number;
  /** Every profiled command's bound once: the baseline. */
  readonly baselineMs: number;
  /** The test command's bound. */
  readonly testMs: number;
  /** One round's measurement: its commands' bounds. */
  readonly measureMs: number;
}

/** R27's worst case: 53 consults, the install, the baseline, the test runs after it and each round's measurement. */
export function worstCaseMs(b: RunBounds): number {
  return CONSULTS * b.messageTimeoutMs + b.installMs + b.baselineMs + TEST_RUNS * b.testMs + ROUNDS * b.measureMs;
}

/** Whether R27's deadline ends such a run early (accepted: a failed eval case on that rung). */
export function overDeadline(worst: number): boolean {
  return worst > DEADLINE_MS;
}

/** The rows of step 11's outcome table (the plan's step 11), by the trigger each names. */
export type Outcome =
  | 'nothing changed'
  | 'shorten the workflows'
  | 'memberTask again'
  | 'restate the answer file'
  | 'past the deadline'
  | 'consult count defect';

/** Every row the records trigger, in the table's order; 'nothing changed' alone when none does. */
export function outcomes(runs: readonly MeasuredRun[]): readonly Outcome[] {
  const sessions = runs.flatMap((r) => r.sessions);
  const found: Outcome[] = [];
  if (sessions.some((s) => s.refusedForLength || s.compacted)) found.push('shorten the workflows');
  if (sessions.some((s) => s.pastBound || s.refusedCallLimit)) found.push('memberTask again');
  if (runs.some((r) => r.sessions.filter((s) => !s.answered).length > 1)) found.push('restate the answer file');
  if (runs.some((r) => r.wallMs > DEADLINE_MS)) found.push('past the deadline');
  if (runs.some((r) => r.consults > CONSULTS)) found.push('consult count defect');
  return found.length === 0 ? ['nothing changed'] : found;
}
