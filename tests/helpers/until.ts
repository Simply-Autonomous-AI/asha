// Waiting on an observable condition, never a count of event-loop turns: work a test waits for can run off the
// microtask queue (a file's hash through crypto.subtle, a real filesystem's write), so no fixed number of turns bounds
// it (the code review of licence-agreement step 3, R1-RELIABILITY-001).

import { TestRunner, type RunnerTestCase } from 'vitest';

import { present } from '../../src/shared/assert-present.js';

/** How much of its test's timeout a wait given no bound leaves the test: what it takes to fail by the check's error. */
const UNTIL_MARGIN_MS = 1_000;

/**
 * How long until() waits, given no bound, before failing: a bound on a check that should pass, never a wait the test
 * relies on. It is the running test's own timeout less UNTIL_MARGIN_MS — 4 s under vitest's default 5 s, 29 s in a
 * suite that raises it to 30 s for disk load (persistence-files.test.ts) — so a failing check's own last error is what
 * the test shows, not a timeout, for a wait that begins within the margin of its test's start (the code review of
 * licence-agreement step 3, round 2, R2-DOCS-001; round 3, R3-RELIABILITY-001). A test whose timeout leaves no bound
 * is refused: its waits name their own.
 */
function defaultBound(): number {
  const { timeout } = present(
    TestRunner.getCurrentTest<RunnerTestCase | undefined>(),
    'the running test until() bounds its wait by',
  );
  if (timeout <= UNTIL_MARGIN_MS) {
    throw new Error(
      `until() in a test of ${String(timeout)} ms, no more than its ${String(UNTIL_MARGIN_MS)} ms margin: give the wait its bound`,
    );
  }
  return timeout - UNTIL_MARGIN_MS;
}

/**
 * Waits, in event-loop turns, until `check` passes, and fails with its last error once `ms` of real time have passed
 * (by default, its test's timeout less a margin: defaultBound): the bound on a positive expectation over work done off
 * the microtask queue, whatever the machine's load (setImmediate and performance.now, which the fake-timer tests leave
 * real). The bound is read between attempts, so `check` must be synchronous or settle. One attempt at a time, in a
 * loop: a failed attempt is let go before the next begins, so a check that keeps failing holds no more memory at the
 * bound than at its start (R2-RELIABILITY-001).
 */
export async function until(check: () => void | Promise<void>, ms = defaultBound()): Promise<void> {
  const end = performance.now() + ms;
  for (;;) {
    try {
      await check();
      return;
    } catch (error) {
      if (performance.now() > end) throw error;
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
}
