// The one daemon-wide usage sampler (plan server, "Fleet Readings, Settings And Memory" R2, R3 and R6; FM-E02-S01-T02):
// from the daemon's start to its stop, unbound or bound and whatever the live switch, it closes a measurement window every
// 15,000 ms on the monotonic clock, whatever sessions are open, and hands each closed window's point to the recent-points
// store (recent-points.ts) and to whoever
// listens (`onWindow`). It sends nothing itself and holds the GPU poller once, from its start to its stop.
//
// A window's point holds the CPU share of its first and last snapshot, the rounded mean of the poller's readings taken in
// the window (at least ten, else none and `cloud.usage_unread` `short` at most once an hour) and the memory read at its
// close (bounded at 5,000 ms). The memory read is injected: on macOS it is `vm_stat` alone, never a process listing.
// The sampler imports no file-system module and writes nothing.

import type { Logger } from '../log.js';
import { cpuShare, type CpuTimes } from './cpu-share.js';
import type { GpuPoller } from './host-usage.js';
import type { MemoryFigures } from './host-metrics.js';
import type { Point, RecentPoints } from './recent-points.js';
import type { RelayClock } from './relay-socket.js';

/** R2: a window closes every 15 s. */
export const WINDOW_MS = 15_000;
/** R3: a window shorter than this yields no point. */
const WINDOW_LEAST_MS = 14_000;
/** R3: a window longer than this yields no point. */
const WINDOW_MOST_MS = 30_000;
/** R3: a GPU figure needs at least this many readings in its window. */
const GPU_READINGS_LEAST = 10;
/** R3: the memory read at a close is bounded at 5,000 ms. */
const MEMORY_TIMEOUT_MS = 5_000;
const HOUR_MS = 3_600_000;
/** R3's bound on a core count, as host-usage.ts holds it. */
const CORES_MOST = 1_024;

/** What a window's close told its listeners: its bounds, its point (none for a window of the wrong length) and whether the store kept it. */
export interface ClosedWindow {
  readonly start: number;
  readonly end: number;
  readonly point: Point | undefined;
  readonly kept: boolean;
}

export interface UsageSamplerProps {
  /** Each logical core's counters now. */
  readonly cpus: () => readonly CpuTimes[];
  readonly poller: Pick<GpuPoller, 'acquire' | 'release' | 'meanBetween'>;
  /** Memory now: `vm_stat` alone on macOS (R3), never `ps`. */
  readonly memory: () => Promise<MemoryFigures>;
  readonly store: Pick<RecentPoints, 'epoch' | 'insert' | 'clear'>;
  readonly clock: Pick<RelayClock, 'now' | 'elapsed' | 'schedule'>;
  readonly logger: Logger;
  /** Called at each close before its point is stored: the grant is read again, so a change refuses the point (R5). Never rejects. */
  readonly beforeKeep?: () => Promise<void>;
}

/** The window in progress: its start on the monotonic clock, its CPU snapshot and the grant epoch it began under. */
interface Window {
  readonly start: number;
  readonly cpus: readonly CpuTimes[];
  readonly epoch: number;
}

class MemoryTimeout extends Error {
  constructor() {
    super(`the memory read took longer than ${String(MEMORY_TIMEOUT_MS)} ms`);
    this.name = 'MemoryTimeout';
  }
}

export class UsageSampler {
  private running = false;
  private origin = 0;
  private window: Window | undefined;
  /** The grid boundary the timer in flight was set for. */
  private boundary = 0;
  /** Whether a timer is set for the window in progress: false from the moment it fires until the next window begins. */
  private armed = false;
  private cancel: (() => void) | undefined;
  /** Advances at each start and stop, so a close in flight at a stop yields nothing. */
  private run = 0;
  private readonly listeners = new Set<(closed: ClosedWindow) => void>();
  private readonly lastUnread = new Map<string, number>();

  constructor(private readonly props: UsageSamplerProps) {}

  /** Calls `listener` at each window's close, after the point is stored; returns what removes it. */
  onWindow(listener: (closed: ClosedWindow) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** The grid boundary the window in progress closes at, on the monotonic clock: what a frame's `next` counts to (R9). */
  nextClose(): number {
    return this.boundary;
  }

  /** R2: holds the poller once and begins the grid at now. */
  start(): void {
    if (this.running) throw new Error('the usage sampler was started twice');
    this.running = true;
    this.run += 1;
    this.props.poller.acquire();
    this.origin = this.props.clock.elapsed();
    this.begin(this.origin, this.props.cpus());
  }

  /** R5: empties the store, cancels the timer and lets the poller go. Stopping a sampler that is not running does nothing. */
  stop(): void {
    if (!this.running) return;
    this.running = false;
    this.run += 1;
    this.cancel?.();
    this.cancel = undefined;
    this.window = undefined;
    this.props.store.clear();
    this.props.poller.release();
  }

  /** A window begins at `start`; its close is the first boundary of the grid after it. */
  private begin(start: number, cpus: readonly CpuTimes[]): void {
    this.window = { start, cpus, epoch: this.props.store.epoch };
    this.boundary = this.origin + (Math.floor((start - this.origin) / WINDOW_MS) + 1) * WINDOW_MS;
    this.armed = true;
    const run = this.run;
    this.cancel = this.props.clock.schedule(() => {
      if (run !== this.run) return;
      this.armed = false;
      this.close(run).catch((error: unknown) => {
        this.props.logger.error('cloud.usage_window_failed', { error });
        // A close that failed before the next window began leaves the grid unarmed: begin it again, on the snapshot the
        // failed window held.
        const failed = this.window;
        if (run === this.run && !this.armed && failed !== undefined)
          this.begin(this.props.clock.elapsed(), failed.cpus);
      });
    }, this.boundary - this.props.clock.elapsed());
  }

  /** The timer fired: this window ends now, however late, and the next begins at once on the grid. */
  private async close(run: number): Promise<void> {
    const closing = this.window;
    if (closing === undefined) return;
    // A timer that fires early closes at its boundary: the next window then begins on the grid, never a millisecond later.
    const end = Math.max(this.props.clock.elapsed(), this.boundary);
    const at = this.props.clock.now();
    const last = this.props.cpus();
    this.begin(end, last);
    const length = end - closing.start;
    let point: Point | undefined;
    if (length >= WINDOW_LEAST_MS && length <= WINDOW_MOST_MS) {
      point = await this.measure(closing, end, at, last);
    }
    // A stop, or a restart, while the memory was read: nobody is told and nothing is kept.
    if (run !== this.run) return;
    await this.props.beforeKeep?.();
    if (run !== this.run) return;
    const kept = point !== undefined && this.props.store.insert(point);
    const closed: ClosedWindow = { start: closing.start, end, point, kept };
    for (const listener of this.listeners) {
      try {
        listener(closed);
      } catch (error) {
        this.props.logger.error('cloud.usage_window_listener_failed', { error });
      }
    }
  }

  private async measure(closing: Window, end: number, at: number, last: readonly CpuTimes[]): Promise<Point> {
    const cpuCores = this.cores(last);
    const cpuPercent = cpuCores === undefined ? undefined : this.share(closing.cpus, last);
    const gpuPercent = this.gpu(closing.start, end);
    const memory = await this.memoryNow();
    return {
      start: closing.start,
      end,
      at,
      epoch: closing.epoch,
      ...(cpuCores === undefined ? {} : { cpuCores }),
      ...(cpuPercent === undefined ? {} : { cpuPercent }),
      ...(gpuPercent === undefined ? {} : { gpuPercent }),
      ...(memory === undefined ? {} : { memUsed: memory.usedBytes, memTotal: memory.totalBytes }),
    };
  }

  private cores(cpus: readonly CpuTimes[]): number | undefined {
    if (cpus.length >= 1 && cpus.length <= CORES_MOST) return cpus.length;
    this.unread('cores', 'invalid');
    return undefined;
  }

  private share(before: readonly CpuTimes[], after: readonly CpuTimes[]): number | undefined {
    const share = cpuShare(before, after);
    if ('percent' in share) return share.percent;
    this.unread('cpu', share.reason);
    return undefined;
  }

  private gpu(start: number, end: number): number | undefined {
    const readings = this.props.poller.meanBetween(start, end);
    // No reading at all is a poller that could not read (off macOS, or every run failed): it has logged why itself.
    if (readings === undefined) return undefined;
    if (readings.count >= GPU_READINGS_LEAST) return readings.mean;
    this.unread('gpu', 'short');
    return undefined;
  }

  /** The memory now within 5,000 ms, or none, logged, where it fails. */
  private async memoryNow(): Promise<MemoryFigures | undefined> {
    let cancel: (() => void) | undefined;
    const bound = new Promise<never>((_resolve, reject) => {
      cancel = this.props.clock.schedule(() => {
        reject(new MemoryTimeout());
      }, MEMORY_TIMEOUT_MS);
    });
    try {
      const figures = await Promise.race([this.props.memory(), bound]);
      const whole = (n: number): boolean => Number.isSafeInteger(n) && n >= 0;
      if (!whole(figures.usedBytes) || !whole(figures.totalBytes) || figures.usedBytes > figures.totalBytes) {
        this.unread('memory', 'invalid');
        return undefined;
      }
      return figures;
    } catch (error) {
      this.unread('memory', error instanceof MemoryTimeout ? 'timeout' : 'failed', error);
      return undefined;
    } finally {
      cancel?.();
    }
  }

  /** `cloud.usage_unread` for a figure and its reason, at most once an hour for each pair (as host-usage.ts logs it). */
  private unread(figure: string, reason: string, error?: unknown): void {
    const key = `${figure} ${reason}`;
    const now = this.props.clock.elapsed();
    const last = this.lastUnread.get(key);
    if (last !== undefined && now - last < HOUR_MS) return;
    this.lastUnread.set(key, now);
    this.props.logger.error('cloud.usage_unread', {
      figure,
      reason,
      error: error ?? new Error(`the ${figure} figure could not be read: ${reason}`),
    });
  }
}
