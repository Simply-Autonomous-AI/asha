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
import { type CpuTimes } from './cpu-share.js';
import { RecentPoints, type Grant, type Point } from './recent-points.js';
import { UsageSampler, type ClosedWindow } from './usage-sampler.js';
import type { MemoryFigures } from './host-metrics.js';
import type { MemoryPressure, PressureState } from './memory-pressure.js';
import { MemorySummaryReader, type MemorySummary, type MemorySummaryProps } from './memory-summary.js';

// R31: the PC merge imports these from here.
export { cpuShare, type CpuTimes } from './cpu-share.js';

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

type GpuReason = 'platform' | 'exit' | 'timeout' | 'accelerators' | 'missing' | 'invalid';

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
   * The readings taken in (`after`, `upTo`] on the monotonic clock: their count and, where there is one, their rounded
   * mean; undefined with none (fleet-readings R3). Whether there are enough to report is the caller's.
   */
  meanBetween(after: number, upTo: number): { readonly count: number; readonly mean: number } | undefined {
    const values = this.readings.filter((each) => each.at > after && each.at <= upTo).map((each) => each.value);
    if (values.length === 0) return undefined;
    return { count: values.length, mean: Math.round(values.reduce((sum, value) => sum + value, 0) / values.length) };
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
  readonly poller: Pick<GpuPoller, 'acquire' | 'release' | 'meanBetween'>;
  readonly clock: Pick<RelayClock, 'now' | 'elapsed' | 'schedule'>;
  readonly logger: Logger;
  /** Memory now, `vm_stat` alone on macOS (fleet-readings R3): `machineMemory(...).read`. */
  readonly memory: () => Promise<MemoryFigures>;
  /** What the binding allows now (R5): `usageGrant`'s reader; `null` is no binding. */
  readonly grant: () => Promise<Grant | null>;
  /** The kernel's memory pressure and its state, read once at each window's close (R17, R18): `MemoryPressure`. */
  readonly pressure: Pick<MemoryPressure, 'read'>;
  /** One reading of who holds the memory (R19, R21): `Scheduler.memoryParts`. */
  readonly parts: MemorySummaryProps['parts'];
  /** The login user's short name, which no program is sent as (R21). */
  readonly loginName: string;
}

/** What one window's memory reading gave the frames of that window (R17 to R22). */
export interface MemoryView {
  readonly pressure: PressureState;
  /** When the kernel's level was read, on the monotonic clock: a session under text 3 or 4 is sent no view read before its open (R7). */
  readonly readAt: number;
  /** While pressured, when the newest warning or critical level was read, on the same clock: a hold carries the last one forward. */
  readonly warnedAt?: number;
  /** Present only where the state was pressured and an eligible owner or operator session wanted it (R19, R22). */
  readonly summary?: MemorySummary;
}

/** What the sessions open at a window's close want of the memory reading (R19, R22, R25). */
export interface MemoryWanted {
  /** An owner or operator session named `pressure`, or a programs-eligible owner needs the managed reading (R19, R22, R25). */
  readonly managedWanted: boolean;
  /** A session that may be sent names is open (R25: owner, named `programs`, grant `report` and `held`). */
  readonly programsWanted: boolean;
}

/**
 * What may make the frames a session kept stale (R23): a grant read was applied (the listener compares it with the one
 * its kept frames were sent under), or the state left pressured.
 */
export type ReleaseCause = 'grant' | 'recovered';

/** Which of a binding's people a session is: R7 gives an operator's session no held history. */
export type UsageRole = 'owner' | 'operator';

/** What the relay does to the usage figures' reader around its own life (R2, R5). */
export interface UsageLifecycle {
  /** The relay started: the grant is read, then the sampler holds the poller and its grid begins. */
  start(): Promise<void>;
  /** The relay stopped: the store is emptied, the timers cancelled and the poller let go. */
  stop(): void;
  /** The relay's grant event (R5): the grant is read again, and any difference empties the store. */
  grantChanged(): Promise<void>;
}

/** What a session's frame takes of the sampler now (R6, R7). */
export interface UsageReading {
  /** The figures of the point the session may be sent; none where it may not report or no point qualifies. */
  readonly figures: UsageFigures;
  /** The `start` of the window the figures are of, on the monotonic clock. */
  readonly start?: number;
  /** R7: the binding may report, and no window qualifies yet. */
  readonly pending: boolean;
}

/** R7: the owner's frames carry the newest kept point at most this old. */
export const POINT_FRESH_MS = 20_000;

/** A session's open: when it was accepted (the monotonic clock) and its role. */
interface Open {
  readonly at: number;
  readonly role: UsageRole;
}

/**
 * Fleet-readings R2 to R7: the façade over the one sampler. The daemon starts and stops it (unbound or bound, live on or
 * off) and the relay raises its grant event; each console session is told of its open and close and takes the figures a
 * frame may carry. No session holds the GPU
 * poller or keeps a window: the sampler closes one window every 15 s whatever sessions are open.
 */
export class HostUsage implements UsageLifecycle {
  private readonly opens = new Map<string, Open>();
  private readonly store: RecentPoints;
  private readonly sampler: UsageSampler;
  private readonly log: UnreadLog;
  private grant: Grant | null = null;
  /** The number of grant reads begun: a result is applied only if no later read has begun. */
  private reads = 0;
  /** Advances at each start and stop, so a start whose grant read was overtaken by a stop does nothing. */
  private run = 0;
  private readonly summaries: MemorySummaryReader;
  private readonly releases = new Set<(cause: ReleaseCause) => void>();
  /** The newest window's memory view, and the cycle (window close count) it is of. */
  private view: MemoryView = { pressure: { state: 'unknown' }, readAt: 0 };
  private cycle = 0;
  /** The pressure reading begun at the newest close, and the summary of that cycle once asked for. */
  private pressureRead: Promise<MemoryView> | undefined;
  private taken: { readonly cycle: number; readonly view: Promise<MemoryView> } | undefined;

  constructor(private readonly props: HostUsageProps) {
    this.log = new UnreadLog(props.clock, props.logger);
    this.summaries = new MemorySummaryReader({ parts: props.parts, loginName: props.loginName });
    this.store = new RecentPoints(props.clock.elapsed);
    this.sampler = new UsageSampler({
      cpus: props.cpus,
      poller: props.poller,
      memory: props.memory,
      store: this.store,
      clock: props.clock,
      logger: props.logger,
      beforeKeep: () => this.readGrant(),
    });
    // The first listener of every close, so the sessions' own find this window's reading begun (R17).
    this.sampler.onWindow(() => {
      this.cycle += 1;
      this.pressureRead = this.readPressure();
    });
  }

  /** R2, A1: the daemon starts it, unbound or bound; the relay's own start is the same sampler. */
  private active = false;
  /** A start in flight, shared by concurrent callers so each awaits the same grant read and outcome (R2, A1). */
  private starting: Promise<void> | undefined;

  /** R2: one sampler from the daemon's start to its stop; a second start while active is the same sampler (R2, A1). */
  start(): Promise<void> {
    if (this.starting !== undefined) return this.starting;
    if (this.active) return Promise.resolve();
    const run = ++this.run;
    const result = (async () => {
      await this.readGrant();
      if (run !== this.run) return;
      this.sampler.start();
      this.active = true;
    })().catch((error: unknown) => {
      if (this.run === run) this.active = false;
      throw error;
    });
    this.starting = result;
    const clear = (): void => {
      if (this.starting === result) this.starting = undefined;
    };
    void result.then(clear, clear);
    return result;
  }

  stop(): void {
    this.active = false;
    this.starting = undefined;
    this.run += 1;
    this.sampler.stop();
    this.cycle += 1;
    this.pressureRead = undefined;
    // What was pressured is over with the relay: whatever a session kept of it is let go (R23).
    const wasPressured = this.view.pressure.state === 'pressured';
    this.view = { pressure: { state: 'unknown' }, readAt: 0 };
    if (wasPressured) this.release('recovered');
  }

  async grantChanged(): Promise<void> {
    await this.readGrant();
  }

  /** A console session's `open` was accepted: figures from windows after this moment are its to be sent (R7). */
  opened(sid: string, role: UsageRole): void {
    this.opens.set(sid, { at: this.props.clock.elapsed(), role });
  }

  /** The session closed, whatever closed it. */
  closed(sid: string): void {
    this.opens.delete(sid);
  }

  /** Calls `listener` at each window's close; returns what removes it. */
  onWindow(listener: (closed: ClosedWindow) => void): () => void {
    return this.sampler.onWindow(listener);
  }

  /**
   * R23: calls `listener` when what a session kept may no longer be sent: at each grant read applied and when the state
   * leaves pressured. Returns what removes it.
   */
  onRelease(listener: (cause: ReleaseCause) => void): () => void {
    this.releases.add(listener);
    return () => this.releases.delete(listener);
  }

  /**
   * R17 to R22: the newest window's memory view, with the summary taken once for that window, and only where the state
   * is pressured and `wanted` says an eligible owner or operator session needs it (no `ps` otherwise). A managed-only
   * reading starts no name probe and constructs no external program rows (R19, R22). Before the first close it is the
   * unknown state. Never rejects: a failed reading is logged and gives the view without it.
   */
  async memory(wanted: MemoryWanted): Promise<MemoryView> {
    if (this.pressureRead === undefined) return this.view;
    if (this.taken?.cycle === this.cycle) return this.taken.view;
    const view = this.summarize(this.cycle, this.pressureRead, wanted);
    this.taken = { cycle: this.cycle, view };
    return view;
  }

  /** The newest memory view as it stands: what a frame sent between two closes carries (R8). */
  lastMemory(): MemoryView {
    return this.view;
  }

  private async readPressure(): Promise<MemoryView> {
    const readAt = this.props.clock.elapsed();
    let next: PressureState;
    try {
      next = await this.props.pressure.read();
    } catch (error) {
      this.props.logger.error('cloud.pressure_failed', { error });
      next = { state: 'unknown' };
    }
    const was = this.view.pressure.state === 'pressured';
    // The newest warning or critical reading, carried through the hold that follows it.
    let warnedAt: number | undefined;
    if (next.state === 'pressured') warnedAt = next.level === 'normal' ? this.view.warnedAt : readAt;
    this.view = { pressure: next, readAt, ...(warnedAt === undefined ? {} : { warnedAt }) };
    if (was && next.state !== 'pressured') this.release('recovered');
    return this.view;
  }

  private async summarize(cycle: number, reading: Promise<MemoryView>, wanted: MemoryWanted): Promise<MemoryView> {
    const { pressure, readAt, warnedAt } = await reading;
    let summary: MemorySummary | undefined;
    try {
      summary = await this.summaries.take({ pressured: pressure.state === 'pressured', ...wanted });
    } catch (error) {
      this.props.logger.error('cloud.memory_summary_failed', { error });
    }
    // A reading that outlasted the recovery is of a state that is over: no name of it is sent or kept.
    const over = this.view.pressure.state !== 'pressured';
    const view: MemoryView = {
      pressure,
      readAt,
      ...(warnedAt === undefined ? {} : { warnedAt }),
      ...(summary === undefined || over ? {} : { summary }),
    };
    if (cycle === this.cycle) this.view = view;
    return view;
  }

  private release(cause: ReleaseCause): void {
    for (const listener of this.releases) {
      try {
        listener(cause);
      } catch (error) {
        this.props.logger.error('cloud.usage_release_failed', { error });
      }
    }
  }

  /** The kept points, oldest first: none where the grant keeps none. */
  recent(): readonly Point[] {
    return this.store.all();
  }

  /** The grant as last read (R5): `null` before the first read, where unbound, or where it could not be read. */
  lastGrant(): Grant | null {
    return this.grant;
  }

  /** Ms to the close of the window in progress on the sampler's grid; 0 where it is due or past (a late timer, R9). */
  nextCloseIn(): number {
    return Math.max(0, this.sampler.nextClose() - this.props.clock.elapsed());
  }

  /** The figures for this session's frame now; none where it may not report. Never throws. */
  async take(sid: string): Promise<UsageFigures> {
    return (await this.reading(sid)).figures;
  }

  /**
   * R6, R7: reads the grant, then the point this session may be sent. Owner under text 5: the newest point at most
   * 20,000 ms old. Operator under text 5: the newest point of a window that closed after its open. Under text 3 or 4:
   * the newest point whose window began at or after its open. A session never told of is sent nothing.
   */
  async reading(sid: string): Promise<UsageReading> {
    await this.readGrant();
    const open = this.opens.get(sid);
    const grant = this.grant;
    if (open === undefined || grant === null || !grant.report) return { figures: {}, pending: false };
    const now = this.props.clock.elapsed();
    const points = this.store.all();
    const point = [...points].reverse().find((each) => {
      if (!grant.held) return each.start >= open.at;
      return open.role === 'owner' ? now - each.end <= POINT_FRESH_MS : each.end > open.at;
    });
    if (point === undefined) return { figures: {}, pending: true };
    return {
      figures: {
        ...(point.cpuCores === undefined ? {} : { cpuCores: point.cpuCores }),
        ...(point.cpuPercent === undefined ? {} : { cpuPercent: point.cpuPercent }),
        ...(point.gpuPercent === undefined ? {} : { gpuPercent: point.gpuPercent }),
      },
      start: point.start,
      pending: false,
    };
  }

  /**
   * R5: reads the grant; where any part differs the store is emptied and the window in progress yields no point. A grant
   * that cannot be read is logged and reads as no binding, so nothing is kept or sent on a guess.
   */
  private async readGrant(): Promise<void> {
    const read = ++this.reads;
    let grant: Grant | null;
    try {
      grant = await this.props.grant();
    } catch (error) {
      this.log.unread('all', 'agreement', error);
      grant = null;
    }
    // A later read has begun: its result is the newer, and this one's must not overwrite it (a withdrawal read second
    // must stand though the first resolves after it).
    if (read !== this.reads) return;
    this.grant = grant;
    this.store.setGrant(grant);
    this.release('grant');
  }
}
