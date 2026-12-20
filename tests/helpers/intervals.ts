// The intervals a test's code sets and does not clear: what a stream that never finished leaves behind. A tracker wraps
// the global `setInterval` and `clearInterval` for those of one period, so the others (a server's own, the runner's) are
// not counted, and `restore` puts the originals back.

/** What a tracker tells of the intervals of its period. */
export interface IntervalTracker {
  /** How many intervals of the period were set and not cleared. */
  live(): number;
  /** Puts the global functions back as they were. */
  restore(): void;
}

/** Tracks the intervals set with `periodMs` from now until `restore`. */
export function trackIntervals(periodMs: number): IntervalTracker {
  const live = new Set<unknown>();
  const { setInterval: realSet, clearInterval: realClear } = globalThis;
  globalThis.setInterval = (handler: () => void, ms?: number) => {
    const timer = realSet(handler, ms);
    if (ms === periodMs) live.add(timer);
    return timer;
  };
  globalThis.clearInterval = (timer?: Parameters<typeof clearInterval>[0]) => {
    live.delete(timer);
    realClear(timer);
  };
  return {
    live: () => live.size,
    restore: () => {
      globalThis.setInterval = realSet;
      globalThis.clearInterval = realClear;
    },
  };
}
