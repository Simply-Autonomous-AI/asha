// The live sample's CPU share, core count and GPU figure (docs/plans/archive/host-facts.md R13 to R18): what the website
// console's dials read from a server's live session, beside the sample's six fields of host-metrics.ts.
//
// The CPU share is the web plan's definition: over every logical core of `os.cpus()`, busy is user + nice + sys + irq
// and total is busy + idle, each the change since this session's previous sample, or for its first since the baseline
// taken at its `hello` where the binding could report then (R15 as amended 2026-12-02: the console's dials at once).
// The GPU figure is the driver's own "Device Utilization %" in `ioreg -r -d 1 -w 0 -c IOAccelerator`'s one entry, read
// once a second by one daemon-wide poller while a session that may carry it is open, and given as the mean of the
// readings since the session's previous sample. The counter is not documented by Apple (the owner's answer (a) to
// `harness-host-facts-gpu-source`, 2026-12-02): where it is gone or malformed the figure is left out and logged, never
// a made-up 0. A figure is sent only while telemetry is on and the binding agreed to the text naming it (R13).

import type { Logger } from '../log.js';
import { CommandTimedOut, type CommandRunner } from '../process/index.js';
import type { UsageFigures } from './relay-frames.js';
import type { RelayClock } from './relay-socket.js';

/** R16: one reading a second. */
export const GPU_EVERY_MS = 1_000;
/** R16: each `ioreg` run bounded at 5 s. */
export const GPU_TIMEOUT_MS = 5_000;
/** `ioreg` ships with macOS at this path; the daemon names it whole. */
export const IOREG = '/usr/sbin/ioreg';
/** R16: the registry's IOAccelerator entries, one level deep, lines unwrapped. */
export const GPU_ARGS: readonly string[] = ['-r', '-d', '1', '-w', '0', '-c', 'IOAccelerator'];
/** A reading is kept this long: far more than the 15 s between two samples. */
const KEEP_READINGS_MS = 60_000;
const HOUR_MS = 3_600_000;
const PERCENT = 100;
/** R3's bound on a core count. */
const MAX_CORES = 1_024;

/** One core's tick counters, as `os.cpus()[i].times` gives them. */
export interface CpuTimes {
  readonly user: number;
  readonly nice: number;
  readonly sys: number;
  readonly idle: number;
  readonly irq: number;
}

type CpuReason = 'no_ticks' | 'cores_changed' | 'counter_back';
type GpuReason = 'platform' | 'exit' | 'timeout' | 'accelerators' | 'missing' | 'invalid';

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

/**
 * An entry of `ioreg`'s tree starts at a line beginning `+-o `. Matches `+-o AGXAcceleratorG16X  <class …>`; rejects
 * `    | +-o child` (an indented child, which `-d 1` does not print) and `"model" = "+-o"`.
 * https://regex101.com/?regex=%5E%5C%2B-o%20&flags=gm&testString=%2B-o%20AGXAcceleratorG16X%20%20%3Cclass%3E
 */
const ENTRY = /^\+-o /gm;
/** The entry's statistics dictionary, on its one line once trimmed: `"PerformanceStatistics" = {"a"=1,"b"=2}`. */
const STATISTICS_HEAD = '"PerformanceStatistics" = {';
/**
 * The counter's value up to the next comma, whatever it is, so a value that is not a whole number is seen and refused.
 * Matches `"Device Utilization %"=35` at the start or after a comma (group 1 `35`); rejects `"Device Utilization %
 * Avg"=3` and `"Renderer Utilization %"=33`.
 * https://regex101.com/?regex=(%3F%3A%5E%7C%2C)%22Device%20Utilization%20%25%22%3D(%5B%5E%2C%5D*)&testString=%22a%22%3D1%2C%22Device%20Utilization%20%25%22%3D35%2C%22b%22%3D2
 */
const DEVICE_UTILIZATION = /(?:^|,)"Device Utilization %"=([^,]*)/;
/**
 * A whole percent, as the driver writes one. Matches `35`, `0`, `100`; rejects `1.5`, `-1`, `"35"`, `035`.
 * https://regex101.com/?regex=%5E(%3F%3A0%7C%5B1-9%5D%5Cd*)%24&testString=35
 */
const WHOLE = /^(?:0|[1-9]\d*)$/;

/** R16, R17: "Device Utilization %" from `ioreg`'s text, or why there is none. Never echoes the text. */
export function readGpuUtilization(text: string): { readonly value: number } | { readonly reason: GpuReason } {
  const statistics = text
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.startsWith(STATISTICS_HEAD) && line.endsWith('}'))
    ?.slice(STATISTICS_HEAD.length, -1);
  if ((text.match(ENTRY) ?? []).length !== 1 || statistics === undefined) return { reason: 'accelerators' };
  const raw = DEVICE_UTILIZATION.exec(statistics)?.[1];
  if (raw === undefined) return { reason: 'missing' };
  const value = Number(raw.trim());
  if (!WHOLE.test(raw.trim()) || value > PERCENT) return { reason: 'invalid' };
  return { value };
}

/** R15, R17: each figure's reason logged as `cloud.usage_unread` at most once an hour. */
class UnreadLog {
  private readonly last = new Map<string, number>();

  constructor(
    private readonly clock: Pick<RelayClock, 'elapsed'>,
    private readonly logger: Logger,
  ) {}

  unread(figure: string, reason: string, error?: unknown): void {
    const key = `${figure} ${reason}`;
    const now = this.clock.elapsed();
    const last = this.last.get(key);
    if (last !== undefined && now - last < HOUR_MS) return;
    this.last.set(key, now);
    if (reason === 'platform') {
      this.logger.warn('cloud.usage_unread', { figure, reason });
      return;
    }
    this.logger.error('cloud.usage_unread', {
      figure,
      reason,
      error: error ?? new Error(`the ${figure} figure could not be read: ${reason}`),
    });
  }
}

/** A bounded run's failure: its own bound, or the runner's. */
class GpuReadFailed extends Error {
  constructor(readonly reason: GpuReason) {
    super(`ioreg's GPU counter could not be read: ${reason}`);
    this.name = 'GpuReadFailed';
  }
}

export interface GpuPollerProps {
  readonly runner: CommandRunner;
  readonly platform: NodeJS.Platform;
  readonly clock: Pick<RelayClock, 'elapsed' | 'schedule'>;
  readonly logger: Logger;
}

/**
 * R16, R18: the one daemon-wide reader of the GPU counter. It runs only while held, reads at once when first held and
 * then once a second, never two runs at once (a tick whose run is still going is skipped), each bounded at 5 s, and
 * stops at once when the last holder lets go.
 */
export class GpuPoller {
  private holders = 0;
  private cancel: (() => void) | undefined;
  private running = false;
  private readings: { readonly at: number; readonly value: number }[] = [];
  private readonly log: UnreadLog;

  constructor(private readonly props: GpuPollerProps) {
    this.log = new UnreadLog(props.clock, props.logger);
  }

  acquire(): void {
    this.holders += 1;
    if (this.holders > 1) return;
    if (this.props.platform !== 'darwin') {
      this.log.unread('gpu', 'platform');
      return;
    }
    this.tick();
  }

  release(): void {
    if (this.holders === 0) throw new Error('the GPU poller was released more often than it was held');
    this.holders -= 1;
    if (this.holders > 0) return;
    this.cancel?.();
    this.cancel = undefined;
    this.readings = [];
  }

  /**
   * R16: the rounded mean of the readings taken after `since` (the monotonic clock), or at it too where `inclusive`
   * (a session's first window, from its opening); undefined with none.
   */
  meanSince(since: number, inclusive = false): number | undefined {
    const values = this.readings
      .filter((each) => each.at > since || (inclusive && each.at === since))
      .map((each) => each.value);
    if (values.length === 0) return undefined;
    return Math.round(values.reduce((sum, value) => sum + value, 0) / values.length);
  }

  private tick(): void {
    this.cancel = this.props.clock.schedule(() => {
      this.tick();
    }, GPU_EVERY_MS);
    if (!this.running) void this.readOnce();
  }

  private async readOnce(): Promise<void> {
    this.running = true;
    try {
      const read = readGpuUtilization(await this.bounded());
      if ('reason' in read) {
        this.log.unread('gpu', read.reason);
        return;
      }
      // A reading that lands after the last holder let go belongs to nobody.
      if (this.cancel === undefined) return;
      const at = this.props.clock.elapsed();
      this.readings = [...this.readings.filter((each) => at - each.at < KEEP_READINGS_MS), { at, value: read.value }];
    } catch (error) {
      this.log.unread('gpu', error instanceof GpuReadFailed ? error.reason : 'exit', error);
    } finally {
      this.running = false;
    }
  }

  /** `ioreg`'s standard output within 5 s; a non-zero exit, a throw or the bound is GpuReadFailed. */
  private async bounded(): Promise<string> {
    let cancel: (() => void) | undefined;
    const bound = new Promise<never>((_resolve, reject) => {
      cancel = this.props.clock.schedule(() => {
        reject(new GpuReadFailed('timeout'));
      }, GPU_TIMEOUT_MS);
    });
    try {
      const result = await Promise.race([
        this.props.runner.run(IOREG, GPU_ARGS, { timeoutMs: GPU_TIMEOUT_MS }).catch((error: unknown) => {
          throw new GpuReadFailed(error instanceof CommandTimedOut ? 'timeout' : 'exit');
        }),
        bound,
      ]);
      // The exit status alone: stderr may hold anything, and is never logged.
      if (result.code !== 0) throw new GpuReadFailed('exit');
      return result.stdout;
    } finally {
      cancel?.();
    }
  }
}

export interface HostUsageProps {
  /** Each logical core's counters now: `os.cpus().map((each) => each.times)`. */
  readonly cpus: () => readonly CpuTimes[];
  readonly poller: Pick<GpuPoller, 'acquire' | 'release' | 'meanSince'>;
  /** R13: telemetry on, and `host-facts.json`'s `usageText` this binding's agreement number. */
  readonly mayReport: () => Promise<boolean>;
  readonly clock: Pick<RelayClock, 'elapsed'>;
  readonly logger: Logger;
}

/** One session's window: its last snapshot, when its last sample was taken, and whether it holds the poller. */
interface UsageWindow {
  /** The last sample's snapshot, or the `hello`'s baseline before the first; none where it could not be taken. */
  cpus: readonly CpuTimes[] | undefined;
  since: number;
  /** No sample taken yet: a reading in the opening's own millisecond counts. */
  first: boolean;
  holds: boolean;
}

/** R13 to R18: each console session's usage figures, told by the sessions of each opening, sample and closing. */
export class HostUsage {
  private readonly windows = new Map<string, UsageWindow>();
  private readonly log: UnreadLog;

  constructor(private readonly props: HostUsageProps) {
    this.log = new UnreadLog(props.clock, props.logger);
  }

  /**
   * A console session's `hello` was published (R15, R18 as amended 2026-12-02): its window starts now and, where it may
   * report, it holds the poller (which reads at once) and its CPU baseline is taken, so its first sample, at its `open`,
   * carries both shares.
   */
  held(sid: string): void {
    const window: UsageWindow = { cpus: undefined, since: this.props.clock.elapsed(), first: true, holds: false };
    this.windows.set(sid, window);
    void this.start(sid, window);
  }

  private async start(sid: string, window: UsageWindow): Promise<void> {
    const allowed = await this.allowed();
    if (this.windows.get(sid) !== window) return;
    this.hold(sid, allowed);
    // Never over a sample already taken: its snapshot is the window's start from then on.
    if (allowed && window.first) window.cpus = this.props.cpus();
  }

  /** The session closed, whatever closed it: its window is dropped and its hold let go. */
  closed(sid: string): void {
    const window = this.windows.get(sid);
    this.windows.delete(sid);
    if (window?.holds === true) this.props.poller.release();
  }

  /** The figures for this session's sample now; none where it may not report. Never throws. */
  async take(sid: string): Promise<UsageFigures> {
    const allowed = await this.allowed();
    const window = this.windows.get(sid);
    if (window === undefined) return {};
    this.hold(sid, allowed);
    const { since, first } = window;
    window.since = this.props.clock.elapsed();
    window.first = false;
    if (!allowed) {
      window.cpus = undefined;
      return {};
    }
    const cpus = this.props.cpus();
    const before = window.cpus;
    window.cpus = cpus;
    const cpuCores = this.cores(cpus);
    // A snapshot whose core list is not a machine's gives no share either.
    const cpuPercent = before === undefined || cpuCores === undefined ? undefined : this.share(before, cpus);
    const gpuPercent = this.props.poller.meanSince(since, first);
    return {
      ...(cpuCores === undefined ? {} : { cpuCores }),
      ...(cpuPercent === undefined ? {} : { cpuPercent }),
      ...(gpuPercent === undefined ? {} : { gpuPercent }),
    };
  }

  private cores(cpus: readonly CpuTimes[]): number | undefined {
    if (cpus.length >= 1 && cpus.length <= MAX_CORES) return cpus.length;
    this.log.unread('cores', 'invalid');
    return undefined;
  }

  private share(before: readonly CpuTimes[], after: readonly CpuTimes[]): number | undefined {
    const share = cpuShare(before, after);
    if ('percent' in share) return share.percent;
    this.log.unread('cpu', share.reason);
    return undefined;
  }

  /** R18: the session holds the poller exactly from its `hello` until it closes, while it may report. */
  private hold(sid: string, allowed: boolean): void {
    const window = this.windows.get(sid);
    if (window === undefined || window.holds === allowed) return;
    window.holds = allowed;
    if (allowed) this.props.poller.acquire();
    else this.props.poller.release();
  }

  /** Whether the binding may report; a failed read is logged and reads as no. */
  private async allowed(): Promise<boolean> {
    try {
      return await this.props.mayReport();
    } catch (error) {
      this.log.unread('all', 'agreement', error);
      return false;
    }
  }
}
