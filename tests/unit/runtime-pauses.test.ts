// The daemon's own pauses over a window (debt D322, node-24-upgrade's A10 spike; the owner's inspectable-logs rule):
// how late its event loop ran and how long garbage collection took, so a slow staging can be told from a paused daemon.
import { describe, expect, it } from 'vitest';

import { watchPauses } from '../../src/daemon/runtime-pauses.js';

/** Holds the event loop for `ms` without yielding. */
function block(ms: number): void {
  const until = performance.now() + ms;
  while (performance.now() < until) {
    // busy: nothing else may run
  }
}

/** Lets the event loop turn for `ms`. */
const idle = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('watchPauses', () => {
  it('reports exactly the event-loop delay (max, mean) and the garbage collection (count, ms) of the window', async () => {
    const stop = watchPauses();
    await idle(60);
    const pauses = stop();
    expect(Object.keys(pauses).sort((a, b) => a.localeCompare(b))).toEqual(['eventLoopDelayMs', 'gc']);
    expect(Object.keys(pauses.eventLoopDelayMs).sort((a, b) => a.localeCompare(b))).toEqual(['max', 'mean']);
    expect(Object.keys(pauses.gc).sort((a, b) => a.localeCompare(b))).toEqual(['count', 'ms']);
    expect(pauses.eventLoopDelayMs.mean).toBeLessThanOrEqual(pauses.eventLoopDelayMs.max);
  });

  it('names a loop held for 120 ms inside the window as a delay of at least 100 ms', async () => {
    const stop = watchPauses();
    await idle(30);
    block(120);
    await idle(30);
    const pauses = stop();
    expect(pauses.eventLoopDelayMs.max).toBeGreaterThanOrEqual(100);
    expect(pauses.eventLoopDelayMs.mean).toBeGreaterThan(0);
  });

  it('counts the garbage collections inside the window and their total ms, delivered before it closes', async () => {
    const stop = watchPauses();
    // About 200 MB of short-lived arrays: more than the young generation holds, so V8 must scavenge.
    let kept = 0;
    for (let i = 0; i < 200; i++) kept += new Array(131_072).fill(i).length;
    await idle(20);
    const pauses = stop();
    expect(kept).toBe(200 * 131_072);
    expect(pauses.gc.count).toBeGreaterThanOrEqual(1);
    expect(pauses.gc.ms).toBeGreaterThan(0);
  });

  it('rounds every reading to a tenth of a millisecond', async () => {
    const stop = watchPauses();
    await idle(30);
    block(40);
    const pauses = stop();
    for (const value of [pauses.eventLoopDelayMs.max, pauses.eventLoopDelayMs.mean, pauses.gc.ms]) {
      expect(Math.round(value * 10) / 10).toBe(value);
    }
  });
});
