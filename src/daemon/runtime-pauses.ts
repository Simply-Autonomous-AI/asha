/**
 * The daemon's own pauses over a window: how late its event loop ran and how long garbage collection held it
 * (debt D322, node-24-upgrade's A10 spike; the owner's inspectable-logs rule). A slow step logged with these can be
 * told from a daemon that was paused while it ran.
 */
import { monitorEventLoopDelay, PerformanceObserver, type PerformanceEntry } from 'node:perf_hooks';

/** What one window saw, each reading in ms to a tenth. */
export interface Pauses {
  /** The event loop's lateness, sampled every 10 ms: the worst sample and the mean; 0 when no sample was taken. */
  readonly eventLoopDelayMs: { readonly max: number; readonly mean: number };
  /** The garbage collections that ended in the window, and their summed duration. */
  readonly gc: { readonly count: number; readonly ms: number };
}

/** The event-loop delay histogram's sampling interval, in ms. */
const RESOLUTION_MS = 10;
const NS_PER_MS = 1e6;
/** Readings are kept to a tenth of a millisecond. */
const TENTHS_PER_MS = 10;

const tenth = (ms: number): number => Math.round(ms * TENTHS_PER_MS) / TENTHS_PER_MS;

/** Opens a window now; the function it returns closes it and gives what the window saw. */
export function watchPauses(): () => Pauses {
  const delay = monitorEventLoopDelay({ resolution: RESOLUTION_MS });
  delay.enable();
  let count = 0;
  let ms = 0;
  const add = (entries: readonly PerformanceEntry[]): void => {
    count += entries.length;
    ms += entries.reduce((sum, entry) => sum + entry.duration, 0);
  };
  const observer = new PerformanceObserver((list) => {
    add(list.getEntries());
  });
  observer.observe({ entryTypes: ['gc'] });
  return () => {
    delay.disable();
    // Entries are delivered after the fact: those already recorded but not yet delivered are taken now.
    add(observer.takeRecords());
    observer.disconnect();
    const sampled = delay.count > 0;
    return {
      eventLoopDelayMs: {
        max: sampled ? tenth(delay.max / NS_PER_MS) : 0,
        mean: sampled ? tenth(delay.mean / NS_PER_MS) : 0,
      },
      gc: { count, ms: tenth(ms) },
    };
  };
}
