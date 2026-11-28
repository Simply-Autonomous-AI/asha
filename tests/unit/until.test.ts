// tests/helpers/until.ts: the bounded wait the suites use for work done off the microtask queue (the code review of
// licence-agreement step 3, round 2, R2-RELIABILITY-001 and R2-DOCS-001). Its turns (setImmediate) and its clock
// (performance.now) are faked here, so nothing waits in real time: the fake clock gives the first turn the attempt's
// own millisecond and each later turn the next one, so attempt n + 2 runs at millisecond n.

import { fileURLToPath } from 'node:url';
import { promiseHooks } from 'node:v8';

import { TestRunner, afterEach, describe, expect, it, vi } from 'vitest';

import { until } from '../helpers/until.js';

afterEach(() => {
  vi.useRealTimers();
});

/** The helper's own file, as a stack names it. */
const UNTIL_FILE = fileURLToPath(new URL('../helpers/until.ts', import.meta.url));

/** Whether the promise being made is until()'s own: the stack it is made on runs through the helper's file. */
function madeByUntil(): boolean {
  return String(new Error('a promise made').stack).includes(`(${UNTIL_FILE}:`);
}

/**
 * A check whose every attempt waits for the test to fail it, so the clock stands where the test put it while the
 * attempt is in flight; its attempts counted.
 */
function held() {
  const attempts: ((error: Error) => void)[] = [];
  return {
    attempts: () => attempts.length,
    check: () =>
      new Promise<void>((_resolve, reject) => {
        attempts.push(reject);
      }),
    /** Fails attempt `n`, if it has begun: one that has not shows in the attempts counted. */
    fail: (n: number) => {
      attempts[n - 1]?.(new Error(`attempt ${String(n)}`));
    },
  };
}

/**
 * Drives until(check) with no bound given, on the fake clock: its first attempt fails at `bound` ms, its second just
 * past it. Gives back the running test's timeout, the outcome and attempts a turn after each failure, and the turns
 * left scheduled at the end. Never waits on until() itself, so a bound other than `bound` shows in what it gives back,
 * not as the test's timeout.
 */
async function atDefaultBound(bound: number): Promise<unknown[]> {
  vi.useFakeTimers({ toFake: ['setImmediate', 'performance'] });
  const h = held();
  let outcome: unknown;
  void until(h.check).catch((e: unknown) => (outcome = e));
  await vi.advanceTimersByTimeAsync(bound);
  // At the bound itself: the attempt failed there is not the last; a turn later, the next begins.
  h.fail(1);
  await vi.advanceTimersByTimeAsync(0);
  const atBound = [outcome, h.attempts()];
  // A millisecond past it: the attempt failed there is the last, and its error is until's.
  await vi.advanceTimersByTimeAsync(1);
  h.fail(2);
  await vi.advanceTimersByTimeAsync(0);
  return [TestRunner.getCurrentTest()?.timeout, atBound, [outcome, h.attempts()], vi.getTimerCount()];
}

/** A check that fails `fails` times, each with its numbered error, then passes; its calls counted. */
function failing(fails: number) {
  let calls = 0;
  return {
    calls: () => calls,
    check: () => {
      calls += 1;
      if (calls <= fails) throw new Error(`attempt ${String(calls)}`);
    },
  };
}

describe('until (tests/helpers/until.ts)', () => {
  it('returns as soon as the check passes: at once for one that passes, on the third attempt for one failing twice', async () => {
    vi.useFakeTimers({ toFake: ['setImmediate', 'performance'] });
    const now = failing(0);
    await until(now.check);
    expect([now.calls(), vi.getTimerCount()]).toEqual([1, 0]);
    const later = failing(2);
    const waiting = until(later.check);
    await vi.advanceTimersByTimeAsync(10);
    await waiting;
    // No attempt after the one that passed, and no turn left scheduled.
    expect([later.calls(), vi.getTimerCount()]).toEqual([3, 0]);
  });

  it("fails with the check's last error once the bound has passed, and not before", async () => {
    vi.useFakeTimers({ toFake: ['setImmediate', 'performance'] });
    const never = failing(Number.POSITIVE_INFINITY);
    let outcome: unknown;
    const waiting = until(never.check, 100).catch((e: unknown) => (outcome = e));
    // At millisecond 100, the bound itself: still waiting, after attempts at 0, 0, 1, …, 100.
    await vi.advanceTimersByTimeAsync(100);
    const before = [outcome, never.calls()];
    // At 101, past it: the attempt there fails, and its error is until's.
    await vi.advanceTimersByTimeAsync(1);
    await waiting;
    expect([before, outcome, never.calls(), vi.getTimerCount()]).toEqual([
      [undefined, 102],
      new Error('attempt 103'),
      103,
      0,
    ]);
  });

  // With no bound given, until() takes the running test's timeout less UNTIL_MARGIN_MS, so a check that keeps failing
  // fails with its own last error inside its test's timeout: in a suite on vitest's default 5 s and in a suite that
  // raises it for disk load, as persistence-files.test.ts does to 30 s (the code review of licence-agreement step 3,
  // round 3, R3-RELIABILITY-001; its unit-test review, R3-REL-001 and R3-SEM-001). Each wait is driven by a held()
  // check, so the clock stands at the bound while an attempt is in flight: two attempts show it to the millisecond.
  it("waits until its test's timeout less a second when given no bound: 4 s under vitest's default 5 s, failing then with the check's last error", async () => {
    expect(await atDefaultBound(4_000)).toEqual([5_000, [undefined, 2], [new Error('attempt 2'), 2], 0]);
  });

  it('waits until 29 s in a test given 30 s, as the persistence suites are', { timeout: 30_000 }, async () => {
    expect(await atDefaultBound(29_000)).toEqual([30_000, [undefined, 2], [new Error('attempt 2'), 2], 0]);
  });

  it(
    'refuses a wait with no bound given in a test whose timeout leaves it none, before any attempt',
    { timeout: 1_000 },
    async () => {
      const h = held();
      await expect(until(h.check)).rejects.toStrictEqual(
        new Error('until() in a test of 1000 ms, no more than its 1000 ms margin: give the wait its bound'),
      );
      expect(h.attempts()).toBe(0);
    },
  );

  it('holds one attempt at a time: as many promises pending at the thousandth failed attempt as at the tenth', async () => {
    vi.useFakeTimers({ toFake: ['setImmediate', 'performance'] });
    // Every promise until() makes, while it is pending (node:v8's promise hooks: made and settled, no collector), told
    // by the stack it is made on: the worker's other promises, vitest's own among them (its task updates run on real
    // timers between the fake ones), are not until's and cannot move the count (R3-REL-002).
    const pending = new Set<Promise<unknown>>();
    // Each returns its hook's stop, typed only as Function by @types/node.
    const stopInit = promiseHooks.onInit((promise) => {
      if (madeByUntil()) pending.add(promise);
    });
    const stopSettled = promiseHooks.onSettled((promise) => pending.delete(promise));
    const never = failing(Number.POSITIVE_INFINITY);
    let outcome: unknown;
    const sizes: number[] = [];
    try {
      const waiting = until(never.check, 2_000).catch((e: unknown) => (outcome = e));
      await vi.advanceTimersByTimeAsync(10);
      sizes.push(pending.size);
      await vi.advanceTimersByTimeAsync(990);
      sizes.push(pending.size);
      await vi.advanceTimersByTimeAsync(1_001);
      await waiting;
    } finally {
      Reflect.apply(stopInit, undefined, []);
      Reflect.apply(stopSettled, undefined, []);
    }
    // A failed attempt is let go before the next: no promise more per attempt (the recursive retry held each one).
    expect([sizes, never.calls(), outcome]).toEqual([[3, 3], 2_003, new Error('attempt 2003')]);
  });
});
