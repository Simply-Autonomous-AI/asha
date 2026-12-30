// The CPU share of two snapshots of `os.cpus()`'s tick counters (docs/plans/archive/host-facts.md R14, R15): a leaf with no
// imports, so the sampler and the usage façade both read it without importing each other. host-usage.ts re-exports it.

const PERCENT = 100;

/** One core's tick counters, as `os.cpus()[i].times` gives them. */
export interface CpuTimes {
  readonly user: number;
  readonly nice: number;
  readonly sys: number;
  readonly idle: number;
  readonly irq: number;
}

export type CpuReason = 'no_ticks' | 'cores_changed' | 'counter_back';
/** R14, R15: the share of busy ticks between two snapshots, rounded to a whole percent, or why there is none. */
export function cpuShare(
  before: readonly CpuTimes[],
  after: readonly CpuTimes[],
): { readonly percent: number } | { readonly reason: CpuReason } {
  if (before.length !== after.length) return { reason: 'cores_changed' };
  const fields = ['user', 'nice', 'sys', 'idle', 'irq'] as const;
  const back = after.some((times, index) => {
    const prior = before[index];
    return prior === undefined || fields.some((field) => times[field] < prior[field]);
  });
  if (back) return { reason: 'counter_back' };
  const sum = (snapshot: readonly CpuTimes[], busyOnly: boolean): number =>
    snapshot.reduce(
      (total, times) => total + times.user + times.nice + times.sys + times.irq + (busyOnly ? 0 : times.idle),
      0,
    );
  const busy = sum(after, true) - sum(before, true);
  const total = sum(after, false) - sum(before, false);
  if (total <= 0) return { reason: 'no_ticks' };
  return { percent: Math.round((PERCENT * busy) / total) };
}
