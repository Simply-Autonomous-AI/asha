// The one usage sampler (plan server, "Fleet Readings, Settings And Memory" R2 and R3; A1 and A2; FM-E02-S01-T02): its grid
// of 15,000 ms windows on a fake clock, the GPU poller it holds once, the figures a window's point holds and the memory
// read it asks for. Every clock, runner and reader here is a fake: nothing waits and nothing reads the machine.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { readerMemory } from '../../src/daemon/cloud/host-metrics.js';
import { cpuShare } from '../../src/daemon/cloud/cpu-share.js';
import {
  GPU_ARGS,
  GpuPoller,
  cpuShare as hostUsageCpuShare,
  type CpuTimes,
} from '../../src/daemon/cloud/host-usage.js';
import { RecentPoints, type Grant, type Point } from '../../src/daemon/cloud/recent-points.js';
import { UsageSampler, type ClosedWindow, type UsageSamplerProps } from '../../src/daemon/cloud/usage-sampler.js';
import { ReadFailed, SystemMemoryReader } from '../../src/daemon/resources/reader.js';
import type { CommandResult } from '../../src/daemon/process/index.js';
import { FakeRunner, RecordingLogger } from '../helpers/fakes.js';
import { FakeClock, settle } from '../helpers/fake-clock.js';

const GIB = 1_073_741_824;
const HOUR_MS = 3_600_000;
const GPU_SHORT = 'the gpu figure could not be read: short';
const GRANT: Grant = { hostId: 'host-a', report: true, held: true };

function ok(stdout: string): CommandResult {
  return { code: 0, stdout, stderr: '' };
}
const FAILED: CommandResult = { code: 1, stdout: '', stderr: 'no' };

/** `ioreg`'s text, its one PerformanceStatistics line holding `value`. */
function ioreg(value: number): string {
  return [
    '+-o AGXAcceleratorG16X  <class AGXAcceleratorG16X>',
    `    "PerformanceStatistics" = {"a"=1,"Device Utilization %"=${String(value)},"b"=2}`,
  ].join('\n');
}

function core(user: number, idle: number): CpuTimes {
  return { user, nice: 0, sys: 0, idle, irq: 0 };
}

/** Counters that gain 1 busy and 3 idle ticks at every read: 25% busy over any window. */
function advancing(): () => readonly CpuTimes[] {
  let reads = 0;
  return () => {
    reads += 1;
    return [core(reads, 3 * reads)];
  };
}

const VM_STAT = [
  'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
  'Pages free:                                   757086.',
  'Pages inactive:                             14881788.',
  'Pages speculative:                              2107.',
  'Pages wired down:                              100000.',
  'Anonymous pages:                               200000.',
  'Pages occupied by compressor:                   50000.',
  '',
].join('\n');

interface Rig {
  clock: FakeClock;
  logger: RecordingLogger;
  store: RecentPoints;
  sampler: UsageSampler;
  closed: ClosedWindow[];
  /** How many times the default memory read ran. */
  memoryReads: { count: number };
}

/** A sampler on a fake clock, its store under `GRANT`, and every window it closes in `closed`. */
function rig(props: Partial<UsageSamplerProps> & Pick<UsageSamplerProps, 'poller'>): Rig {
  const clock = new FakeClock();
  const logger = new RecordingLogger();
  const store = new RecentPoints(clock.elapsed);
  store.setGrant(GRANT);
  const memoryReads = { count: 0 };
  const sampler = new UsageSampler({
    cpus: advancing(),
    memory: () => {
      memoryReads.count += 1;
      return Promise.resolve({ usedBytes: 1, totalBytes: 2 });
    },
    store,
    clock,
    logger,
    ...props,
  });
  const closed: ClosedWindow[] = [];
  sampler.onWindow((window) => closed.push(window));
  return { clock, logger, store, sampler, closed, memoryReads };
}

/** A poller that holds nothing and reports `count` readings of `mean` in every window. */
function stubPoller(
  count: number,
  mean: number,
): UsageSamplerProps['poller'] & { acquired: number; released: number; asked: [number, number][] } {
  const poller = {
    acquired: 0,
    released: 0,
    asked: [] as [number, number][],
    acquire: () => {
      poller.acquired += 1;
    },
    release: () => {
      poller.released += 1;
    },
    meanBetween: (after: number, upTo: number) => {
      poller.asked.push([after, upTo]);
      return count === 0 ? undefined : { count, mean };
    },
  };
  return poller;
}

/** The real poller over a fake runner on the rig's clock. */
function realPoller(clock: FakeClock, runner: FakeRunner, logger: RecordingLogger): GpuPoller {
  return new GpuPoller({ runner, platform: 'darwin', clock, logger });
}

/** The unread lines logged, as [level, figure, reason, the error's message]. */
function unread(logger: RecordingLogger): [string, unknown, unknown, unknown][] {
  return logger.entries
    .filter((entry) => entry.event === 'cloud.usage_unread')
    .map((entry) => {
      const error = entry.fields['error'];
      return [
        entry.level,
        entry.fields['figure'],
        entry.fields['reason'],
        error instanceof Error ? error.message : error,
      ];
    });
}

/** The error of the nth `cloud.usage_unread` line logged. */
function unreadError(logger: RecordingLogger, nth = 0): unknown {
  return logger.entries.filter((entry) => entry.event === 'cloud.usage_unread')[nth]?.fields['error'];
}

function onlyPoint(r: Rig): Point {
  const [point, ...rest] = r.store.all();
  expect(rest).toEqual([]);
  if (point === undefined) throw new Error('the store holds no point');
  return point;
}

describe('one sampler (R2, A1)', () => {
  it('closes four windows in 60 s with 0, then 1, then 2 sessions open, reads ioreg 61 times and holds the poller once', async () => {
    const clock = new FakeClock();
    const logger = new RecordingLogger();
    const runner = new FakeRunner().on('/usr/sbin/ioreg', ok(ioreg(40)));
    const poller = realPoller(clock, runner, logger);
    const holds = { acquire: 0, release: 0 };
    const store = new RecentPoints(clock.elapsed);
    store.setGrant(GRANT);
    const sampler = new UsageSampler({
      cpus: advancing(),
      poller: {
        acquire: () => {
          holds.acquire += 1;
          poller.acquire();
        },
        release: () => {
          holds.release += 1;
          poller.release();
        },
        meanBetween: (after, upTo) => poller.meanBetween(after, upTo),
      },
      memory: () => Promise.resolve({ usedBytes: 1, totalBytes: 2 }),
      store,
      clock,
      logger,
    });
    const windows: ClosedWindow[] = [];
    // A session opening is a listener joining at 20 s and at 40 s: the sampler's grid does not know it.
    const sessions: number[][] = [[], []];
    sampler.onWindow((window) => windows.push(window));
    sampler.start();
    await clock.advance(20_000);
    sampler.onWindow((window) => sessions[0]?.push(window.end));
    await clock.advance(20_000);
    sampler.onWindow((window) => sessions[1]?.push(window.end));
    await clock.advance(20_000);
    expect(windows.map((w) => [w.start, w.end])).toEqual([
      [0, 15_000],
      [15_000, 30_000],
      [30_000, 45_000],
      [45_000, 60_000],
    ]);
    expect(sessions).toEqual([
      [30_000, 45_000, 60_000],
      [45_000, 60_000],
    ]);
    expect(runner.calls).toHaveLength(61);
    expect(runner.calls[0]).toEqual({ command: '/usr/sbin/ioreg', args: GPU_ARGS, options: { timeoutMs: 5_000 } });
    expect(holds).toEqual({ acquire: 1, release: 0 });
    sampler.stop();
    expect(holds).toEqual({ acquire: 1, release: 1 });
    expect(clock.pending()).toBe(0);
  });

  it('closes the same four windows in 60 s with eight sessions open and holds the poller once', async () => {
    const poller = stubPoller(15, 50);
    const r = rig({ poller });
    const sessions: number[][] = Array.from({ length: 8 }, () => []);
    r.sampler.onWindow((window) => {
      sessions.forEach((ends) => ends.push(window.end));
    });
    r.sampler.start();
    await r.clock.advance(60_000);
    const four = [15_000, 30_000, 45_000, 60_000];
    expect(r.closed.map((window) => window.end)).toEqual(four);
    expect(sessions).toEqual(Array.from({ length: 8 }, () => four));
    expect([poller.acquired, poller.released]).toEqual([1, 0]);
    r.sampler.stop();
    expect([poller.acquired, poller.released]).toEqual([1, 1]);
    expect(r.clock.pending()).toBe(0);
  });

  it('closes a window whose timer fires 900 ms late then, and the next on the grid', async () => {
    const r = rig({ poller: stubPoller(15, 50) });
    r.clock.lateNext = 900;
    r.sampler.start();
    await r.clock.advance(45_000);
    expect(r.closed.map((w) => [w.start, w.end])).toEqual([
      [0, 15_900],
      [15_900, 30_000],
      [30_000, 45_000],
    ]);
    expect(r.closed.map((w) => w.point !== undefined)).toEqual([true, true, true]);
  });

  it('holds the poller once from its start to its stop, empties the store and cancels its timer', async () => {
    const poller = stubPoller(15, 50);
    const r = rig({ poller });
    r.sampler.start();
    expect([poller.acquired, poller.released]).toEqual([1, 0]);
    await r.clock.advance(30_000);
    expect(r.store.all()).toHaveLength(2);
    r.sampler.stop();
    expect([poller.acquired, poller.released]).toEqual([1, 1]);
    expect(r.store.all()).toEqual([]);
    expect(r.clock.pending()).toBe(0);
    r.sampler.stop();
    expect(poller.released).toBe(1);
    await r.clock.advance(60_000);
    expect(r.closed).toHaveLength(2);
  });

  it('refuses a second start and starts a restarted sampler empty', async () => {
    const r = rig({ poller: stubPoller(15, 50) });
    r.sampler.start();
    expect(() => {
      r.sampler.start();
    }).toThrow('the usage sampler was started twice');
    await r.clock.advance(15_000);
    r.sampler.stop();
    r.sampler.start();
    expect(r.store.all()).toEqual([]);
    await r.clock.advance(15_000);
    expect(r.store.all().map((p) => [p.start, p.end])).toEqual([[15_000, 30_000]]);
  });

  it('yields no point for a window in progress at the stop, and tells nobody', async () => {
    const gate: { finish?: () => void } = {};
    const r = rig({
      poller: stubPoller(15, 50),
      memory: () =>
        new Promise((resolve) => {
          gate.finish = () => {
            resolve({ usedBytes: 1, totalBytes: 2 });
          };
        }),
    });
    r.sampler.start();
    await r.clock.advance(15_000);
    expect(gate.finish).toBeDefined();
    r.sampler.stop();
    gate.finish?.();
    await settle();
    expect(r.closed).toEqual([]);
    expect(r.store.all()).toEqual([]);
  });

  it('keeps no point of a window begun before a grant change, and says so', async () => {
    const r = rig({ poller: stubPoller(15, 50) });
    r.sampler.start();
    await r.clock.advance(10_000);
    r.store.setGrant({ ...GRANT, held: false });
    await r.clock.advance(20_000);
    expect(r.closed.map((w) => [w.start, w.end, w.point !== undefined, w.kept])).toEqual([
      [0, 15_000, true, false],
      [15_000, 30_000, true, true],
    ]);
    expect(r.store.all().map((p) => p.end)).toEqual([30_000]);
  });

  it('logs a listener that throws and goes on closing windows', async () => {
    const r = rig({ poller: stubPoller(15, 50) });
    r.sampler.onWindow(() => {
      throw new Error('listener broke');
    });
    r.sampler.start();
    await r.clock.advance(30_000);
    expect(r.closed).toHaveLength(2);
    expect(r.logger.events('error')).toEqual([
      'cloud.usage_window_listener_failed',
      'cloud.usage_window_listener_failed',
    ]);
    expect(r.logger.entries.map((e) => (e.fields['error'] as Error).message)).toEqual([
      'listener broke',
      'listener broke',
    ]);
  });
});

describe('window contents (R3, A2)', () => {
  it('gives 25% busy ticks cpuPercent 25 and the core count', async () => {
    let ticks = [core(0, 0), core(0, 0)];
    const poller = stubPoller(15, 50);
    const r = rig({ poller, cpus: () => ticks });
    r.sampler.start();
    ticks = [core(25, 75), core(25, 75)];
    await r.clock.advance(15_000);
    expect(r.memoryReads.count).toBe(1);
    expect(poller.asked).toEqual([[0, 15_000]]);
    expect(onlyPoint(r)).toStrictEqual({
      start: 0,
      end: 15_000,
      at: 1_700_000_015_000,
      epoch: 1,
      cpuCores: 2,
      cpuPercent: 25,
      gpuPercent: 50,
      memUsed: 1,
      memTotal: 2,
    });
  });

  it('leaves out the CPU share, and logs why, where the counters went back', async () => {
    let ticks = [core(100, 100)];
    const r = rig({ poller: stubPoller(15, 50), cpus: () => ticks });
    r.sampler.start();
    ticks = [core(10, 10)];
    await r.clock.advance(15_000);
    const point = onlyPoint(r);
    expect(point.cpuCores).toBe(1);
    expect(point).not.toHaveProperty('cpuPercent');
    expect(unread(r.logger)).toEqual([
      ['error', 'cpu', 'counter_back', 'the cpu figure could not be read: counter_back'],
    ]);
  });

  it('gives the rounded mean of the readings in the window: 15 polls alternating 20 and 40, 5 failing, give 30', async () => {
    const clock = new FakeClock();
    const logger = new RecordingLogger();
    const polls: CommandResult[] = [ok(ioreg(99))];
    for (let i = 0; i < 5; i += 1) polls.push(ok(ioreg(20)), ok(ioreg(40)), FAILED);
    const runner = new FakeRunner().on('/usr/sbin/ioreg', ...polls);
    const poller = realPoller(clock, runner, logger);
    // The poller's own hold, at 0 ms, so that its polls fall at 1,000 to 15,000 ms in the window of 500 to 15,500 ms.
    poller.acquire();
    await clock.advance(500);
    const store = new RecentPoints(clock.elapsed);
    store.setGrant(GRANT);
    const sampler = new UsageSampler({
      cpus: advancing(),
      poller,
      memory: () => Promise.resolve({ usedBytes: 1, totalBytes: 2 }),
      store,
      clock,
      logger,
    });
    sampler.start();
    await clock.advance(15_000);
    const [point] = store.all();
    expect([point?.start, point?.end, point?.gpuPercent]).toEqual([500, 15_500, 30]);
    // Five failed polls, logged once an hour.
    expect(unread(logger)).toEqual([['error', 'gpu', 'exit', "ioreg's GPU counter could not be read: exit"]]);
  });

  it('gives no gpuPercent for 9 good readings, and logs short once an hour', async () => {
    const r = rig({ poller: stubPoller(9, 50) });
    r.sampler.start();
    await r.clock.advance(60_000);
    expect(r.store.all()).toHaveLength(4);
    r.store.all().forEach((p) => {
      expect(p).not.toHaveProperty('gpuPercent');
    });
    expect(unread(r.logger)).toEqual([['error', 'gpu', 'short', GPU_SHORT]]);
    await r.clock.advance(HOUR_MS - 45_000 - 1);
    expect(unread(r.logger)).toEqual([['error', 'gpu', 'short', GPU_SHORT]]);
    await r.clock.advance(1);
    expect(unread(r.logger)).toEqual([
      ['error', 'gpu', 'short', GPU_SHORT],
      ['error', 'gpu', 'short', GPU_SHORT],
    ]);
  });

  it('gives a figure from exactly 10 readings', async () => {
    const r = rig({ poller: stubPoller(10, 61) });
    r.sampler.start();
    await r.clock.advance(15_000);
    expect(onlyPoint(r).gpuPercent).toBe(61);
    expect(unread(r.logger)).toEqual([]);
  });

  it('gives no gpuPercent where the poller has no reading at all, and logs nothing of its own', async () => {
    const r = rig({ poller: stubPoller(0, 0) });
    r.sampler.start();
    await r.clock.advance(15_000);
    expect(onlyPoint(r)).not.toHaveProperty('gpuPercent');
    // The poller says why itself: the sampler adds no line of its own.
    expect(unread(r.logger)).toEqual([]);
  });

  it('gives 6 of 8 GiB as memUsed 6,442,450,944 and memTotal 8,589,934,592', async () => {
    const r = rig({
      poller: stubPoller(15, 50),
      memory: () => Promise.resolve({ usedBytes: 6 * GIB, totalBytes: 8 * GIB }),
    });
    r.sampler.start();
    await r.clock.advance(15_000);
    const point = onlyPoint(r);
    expect([point.memUsed, point.memTotal]).toEqual([6_442_450_944, 8_589_934_592]);
  });

  it('gives no point for a window of 30,001 ms, and one for the next of 14,999', async () => {
    const r = rig({ poller: stubPoller(15, 50) });
    // The first timer fires 15,001 ms late, at 30,001; the window after it ends on the grid at 45,000.
    r.clock.lateNext = 15_001;
    r.sampler.start();
    await r.clock.advance(45_000);
    expect(r.closed.map((w) => [w.start, w.end, w.point !== undefined, w.kept])).toEqual([
      [0, 30_001, false, false],
      [30_001, 45_000, true, true],
    ]);
    expect(r.store.all().map((p) => [p.start, p.end])).toEqual([[30_001, 45_000]]);
    // No memory is read for the window that yields no point.
    expect(r.memoryReads.count).toBe(1);
  });

  it('gives no point for a window of 13,999 ms, after a first of 16,001', async () => {
    const r = rig({ poller: stubPoller(15, 50) });
    // The first timer fires 1,001 ms late, at 16,001; the window after it ends on the grid at 30,000.
    r.clock.lateNext = 1_001;
    r.sampler.start();
    await r.clock.advance(30_000);
    expect(r.closed.map((w) => [w.start, w.end, w.point !== undefined, w.kept])).toEqual([
      [0, 16_001, true, true],
      [16_001, 30_000, false, false],
    ]);
    expect(r.memoryReads.count).toBe(1);
  });

  it('gives a point for a window of exactly 30,000 ms and one of exactly 14,000 ms', async () => {
    const r = rig({ poller: stubPoller(15, 50) });
    // The first timer fires 15,000 ms late, at 30,000; the window after it ends on the grid at 45,000 (15,000 ms).
    r.clock.lateNext = 15_000;
    r.sampler.start();
    await r.clock.advance(45_000);
    expect(r.closed.map((w) => [w.start, w.end, w.point !== undefined])).toEqual([
      [0, 30_000, true],
      [30_000, 45_000, true],
    ]);
    const late = rig({ poller: stubPoller(15, 50) });
    // 1,000 ms late: the next window runs 15,000 to 30,000 from 16,000, or 14,000 ms.
    late.clock.lateNext = 1_000;
    late.sampler.start();
    await late.clock.advance(30_000);
    expect(late.closed.map((w) => [w.start, w.end, w.point !== undefined])).toEqual([
      [0, 16_000, true],
      [16_000, 30_000, true],
    ]);
  });

  it('runs vm_stat and never ps for its memory, and reads the pages as used', async () => {
    const runner = new FakeRunner().on('vm_stat', ok(VM_STAT));
    const logger = new RecordingLogger();
    const memory = readerMemory(
      new SystemMemoryReader({ runner, hwMemsizeBytes: () => 8 * GIB, now: () => 0, logger }),
    );
    const r = rig({ poller: stubPoller(15, 50), memory });
    r.sampler.start();
    await r.clock.advance(30_000);
    expect(runner.lines()).toEqual(['vm_stat', 'vm_stat']);
    expect(r.store.all().map((p) => [p.memUsed, p.memTotal])).toEqual([
      [5_734_400_000, 8_589_934_592],
      [5_734_400_000, 8_589_934_592],
    ]);
    expect(unread(r.logger)).toEqual([]);
  });

  it('leaves out the memory, and logs it, where the read fails or reads nonsense', async () => {
    const failing = rig({ poller: stubPoller(15, 50), memory: () => Promise.reject(new Error('vm_stat broke')) });
    failing.sampler.start();
    await failing.clock.advance(15_000);
    expect([onlyPoint(failing).memUsed, onlyPoint(failing).memTotal]).toEqual([undefined, undefined]);
    expect(unread(failing.logger)).toEqual([['error', 'memory', 'failed', 'vm_stat broke']]);

    const odd = rig({ poller: stubPoller(15, 50), memory: () => Promise.resolve({ usedBytes: 3, totalBytes: 2 }) });
    odd.sampler.start();
    await odd.clock.advance(15_000);
    expect(onlyPoint(odd).memUsed).toBeUndefined();
    expect(unread(odd.logger)).toEqual([
      ['error', 'memory', 'invalid', 'the memory figure could not be read: invalid'],
    ]);
  });

  it('bounds the memory read at 5,000 ms: nothing at 4,999, the point without memory and one timeout line at 5,000', async () => {
    const r = rig({ poller: stubPoller(15, 50), memory: () => new Promise(() => undefined) });
    r.sampler.start();
    await r.clock.advance(15_000 + 4_999);
    expect(r.store.all()).toEqual([]);
    expect(r.closed).toEqual([]);
    expect(unread(r.logger)).toEqual([]);
    await r.clock.advance(1);
    const point = onlyPoint(r);
    expect(point).not.toHaveProperty('memUsed');
    expect(point).not.toHaveProperty('memTotal');
    expect(point.end).toBe(15_000);
    expect(r.closed.map((w) => [w.start, w.end, w.kept])).toEqual([[0, 15_000, true]]);
    expect(unread(r.logger)).toEqual([['error', 'memory', 'timeout', 'the memory read took longer than 5000 ms']]);
    expect((unreadError(r.logger) as Error).name).toBe('MemoryTimeout');
  });
});

describe('a failing close, early timers and invalid cores (R2, R3)', () => {
  it('closes a timer that fires 1 ms early at its boundary: one close, and the next on the grid', async () => {
    let reads = 0;
    const r = rig({
      poller: stubPoller(15, 50),
      cpus: () => {
        reads += 1;
        return [core(reads, 3 * reads)];
      },
    });
    r.clock.lateNext = -1;
    r.sampler.start();
    await r.clock.advance(30_000);
    // One snapshot at the start and one at each close.
    expect(reads).toBe(3);
    expect(r.closed.map((w) => [w.start, w.end, w.kept])).toEqual([
      [0, 15_000, true],
      [15_000, 30_000, true],
    ]);
  });

  it('logs a close that throws, with the error, and goes on closing windows on the grid', async () => {
    const boom = new Error('cpus broke');
    let reads = 0;
    const r = rig({
      poller: stubPoller(15, 50),
      cpus: () => {
        reads += 1;
        if (reads === 2) throw boom;
        return [core(reads, 3 * reads)];
      },
    });
    r.sampler.start();
    await r.clock.advance(45_000);
    const failed = r.logger.entries.filter((e) => e.event === 'cloud.usage_window_failed');
    expect(failed.map((e) => [e.level, e.fields])).toStrictEqual([['error', { error: boom }]]);
    expect(r.closed.map((w) => [w.start, w.end, w.kept])).toEqual([
      [15_000, 30_000, true],
      [30_000, 45_000, true],
    ]);
  });

  it('stops calling a listener that unsubscribed, and leaves the others', async () => {
    const r = rig({ poller: stubPoller(15, 50) });
    const seen: number[] = [];
    const off = r.sampler.onWindow((w) => seen.push(w.end));
    r.sampler.start();
    await r.clock.advance(15_000);
    off();
    await r.clock.advance(15_000);
    expect(seen).toEqual([15_000]);
    expect(r.closed.map((w) => w.end)).toEqual([15_000, 30_000]);
  });

  it.each([
    ['no core', [] as CpuTimes[]],
    ['1,025 cores', Array.from({ length: 1_025 }, () => core(1, 1))],
  ])('leaves out the core count and the CPU share for %s, and logs it', async (_name, cpus) => {
    const r = rig({ poller: stubPoller(15, 50), cpus: () => cpus });
    r.sampler.start();
    await r.clock.advance(15_000);
    const point = onlyPoint(r);
    expect(point).not.toHaveProperty('cpuCores');
    expect(point).not.toHaveProperty('cpuPercent');
    expect(point.gpuPercent).toBe(50);
    expect(unread(r.logger)).toEqual([['error', 'cores', 'invalid', 'the cores figure could not be read: invalid']]);
  });

  it('logs a gpu line of the poller alone, at warn, off macOS, and none of its own', async () => {
    const clock = new FakeClock();
    const logger = new RecordingLogger();
    const poller = new GpuPoller({ runner: new FakeRunner(), platform: 'linux', clock, logger });
    const store = new RecentPoints(clock.elapsed);
    store.setGrant(GRANT);
    const sampler = new UsageSampler({
      cpus: advancing(),
      poller,
      memory: () => Promise.resolve({ usedBytes: 1, totalBytes: 2 }),
      store,
      clock,
      logger,
    });
    sampler.start();
    await clock.advance(30_000);
    expect(store.all().map((p) => p.end)).toEqual([15_000, 30_000]);
    store.all().forEach((p) => {
      expect(p).not.toHaveProperty('gpuPercent');
    });
    expect(logger.entries.map((e) => [e.level, e.event, e.fields['figure'], e.fields['reason']])).toEqual([
      ['warn', 'cloud.usage_unread', 'gpu', 'platform'],
    ]);
  });

  it('keeps a read begun before a stop and restart out of the second run', async () => {
    const pending: (() => void)[] = [];
    const r = rig({
      poller: stubPoller(15, 50),
      memory: () =>
        new Promise((resolve) => {
          pending.push(() => {
            resolve({ usedBytes: 1, totalBytes: 2 });
          });
        }),
    });
    r.sampler.start();
    await r.clock.advance(15_000);
    expect(pending).toHaveLength(1);
    r.sampler.stop();
    r.sampler.start();
    pending[0]?.();
    await settle();
    expect(r.closed).toEqual([]);
    expect(r.store.all()).toEqual([]);
    await r.clock.advance(15_000);
    expect(pending).toHaveLength(2);
    pending[1]?.();
    await settle();
    expect(r.closed.map((w) => [w.start, w.end, w.kept])).toEqual([[15_000, 30_000, true]]);
    expect(r.store.all().map((p) => [p.start, p.end])).toEqual([[15_000, 30_000]]);
  });
});

describe('the memory reader the sampler reads (R3)', () => {
  it('readPages runs vm_stat alone and gives the pages in GiB without a process list', async () => {
    const runner = new FakeRunner().on('vm_stat', ok(VM_STAT));
    const reader = new SystemMemoryReader({
      runner,
      hwMemsizeBytes: () => 8 * GIB,
      now: () => 7,
      logger: new RecordingLogger(),
    });
    const reading = await reader.readPages();
    expect(runner.lines()).toEqual(['vm_stat']);
    expect(reading).toEqual({
      at: 7,
      totalGiB: 8,
      pageBytes: 16_384,
      wiredGiB: 1.52587890625,
      anonymousGiB: 3.0517578125,
      compressorGiB: 0.762939453125,
    });
  });

  it('readPages logs a failed vm_stat as resources.read_failed and throws it', async () => {
    const runner = new FakeRunner().on('vm_stat', { code: 3, stdout: '', stderr: 'denied' });
    const logger = new RecordingLogger();
    const reader = new SystemMemoryReader({ runner, hwMemsizeBytes: () => 8 * GIB, now: () => 7, logger });
    const thrown: unknown = await reader.readPages().catch((error: unknown) => error);
    expect(thrown).toBeInstanceOf(ReadFailed);
    expect((thrown as ReadFailed).message).toBe('vm_stat: exited 3: denied');
    expect(logger.entries.map((e) => [e.level, e.event, e.fields['command']])).toEqual([
      ['error', 'resources.read_failed', 'vm_stat'],
    ]);
    expect(logger.entries[0]?.fields['error']).toBe(thrown);
  });
});

describe("the GPU poller's bounded mean (R3)", () => {
  it('gives the count and rounded mean of the readings in (after, upTo], the start excluded and the end included', async () => {
    const clock = new FakeClock();
    const values = [10, 21, 30, 41, 50];
    const runner = new FakeRunner().on('/usr/sbin/ioreg', ...values.map((v) => ok(ioreg(v))));
    const poller = realPoller(clock, runner, new RecordingLogger());
    poller.acquire();
    await clock.advance(4_000);
    // Readings at 0, 1,000, 2,000, 3,000 and 4,000 ms.
    expect(poller.meanBetween(0, 4_000)).toEqual({ count: 4, mean: 36 });
    expect(poller.meanBetween(1_000, 3_000)).toEqual({ count: 2, mean: 36 });
    expect(poller.meanBetween(0, 3_999)).toEqual({ count: 3, mean: 31 });
    expect(poller.meanBetween(4_000, 9_000)).toBeUndefined();
  });
});

interface FirstReadingFixture {
  clock: { windowMs: number; wallMs: number };
  stable: {
    memoryUsedBytes: number;
    memoryTotalBytes: number;
    expected: { cpuPercent: number; gpuPercent: number; memoryPercent: number };
  };
  step: {
    memoryUsedBytes: number;
    memoryTotalBytes: number;
    expected: { cpuPercent: number; gpuPercent: number; memoryPercent: number };
  };
  ninePolls: { validPolls: number };
}

// FM-E02-S02-T02 A1: tests/unit/fixtures/fm-first-reading-v1.json has identical bytes to the web copy.
const FIRST_READING = JSON.parse(
  readFileSync(join(import.meta.dirname, 'fixtures', 'fm-first-reading-v1.json'), 'utf8'),
) as FirstReadingFixture;

describe('FM-E02-S02-T02 A1 versioned stable and stepped first-reading fixture', () => {
  it('gives 25/30/75 on two 15,000 ms windows, 75/80/50 on the step close, and omits nine GPU polls', async () => {
    const clock = new FakeClock();
    const logger = new RecordingLogger();
    const store = new RecentPoints(clock.elapsed);
    store.setGrant(GRANT);
    const counters = [core(0, 0), core(25, 75), core(50, 150), core(125, 175)];
    let cpuReads = 0;
    let memoryReads = 0;
    const poller = {
      acquire: () => undefined,
      release: () => undefined,
      meanBetween: (_after: number, upTo: number) =>
        upTo <= 2 * FIRST_READING.clock.windowMs
          ? { count: 10, mean: FIRST_READING.stable.expected.gpuPercent }
          : { count: 10, mean: FIRST_READING.step.expected.gpuPercent },
    };
    const sampler = new UsageSampler({
      cpus: () => {
        const index = Math.min(cpuReads, counters.length - 1);
        cpuReads += 1;
        const counter = counters[index];
        if (counter === undefined) throw new Error(`no fixture counter at ${String(index)}`);
        return [counter];
      },
      poller,
      memory: () => {
        const window = memoryReads;
        memoryReads += 1;
        return Promise.resolve(
          window < 2
            ? { usedBytes: FIRST_READING.stable.memoryUsedBytes, totalBytes: FIRST_READING.stable.memoryTotalBytes }
            : { usedBytes: FIRST_READING.step.memoryUsedBytes, totalBytes: FIRST_READING.step.memoryTotalBytes },
        );
      },
      store,
      clock,
      logger,
    });
    sampler.start();
    for (const expected of [
      FIRST_READING.stable.expected,
      FIRST_READING.stable.expected,
      FIRST_READING.step.expected,
    ]) {
      await clock.advance(FIRST_READING.clock.windowMs);
      const point = store.all().at(-1);
      expect(point).toBeDefined();
      if (point === undefined) throw new Error('no point after window');
      expect(point.cpuPercent).toBe(expected.cpuPercent);
      expect(point.gpuPercent).toBe(expected.gpuPercent);
      const memUsed = point.memUsed;
      const memTotal = point.memTotal;
      if (memUsed === undefined || memTotal === undefined) throw new Error('no memory reading after window');
      expect(Math.round((memUsed / memTotal) * 100)).toBe(expected.memoryPercent);
    }
    expect(store.all().map((p) => [p.start, p.end, p.at])).toEqual([
      [0, 15000, FIRST_READING.clock.wallMs + 15000],
      [15000, 30000, FIRST_READING.clock.wallMs + 30000],
      [30000, 45000, FIRST_READING.clock.wallMs + 45000],
    ]);
    expect(store.all().map((p) => [p.memUsed, p.memTotal])).toEqual([
      [FIRST_READING.stable.memoryUsedBytes, FIRST_READING.stable.memoryTotalBytes],
      [FIRST_READING.stable.memoryUsedBytes, FIRST_READING.stable.memoryTotalBytes],
      [FIRST_READING.step.memoryUsedBytes, FIRST_READING.step.memoryTotalBytes],
    ]);
    // Nine valid polls mean GPU absent, never a fabricated zero.
    const short = rig({ poller: stubPoller(FIRST_READING.ninePolls.validPolls, 0) });
    short.sampler.start();
    await short.clock.advance(FIRST_READING.clock.windowMs);
    expect(onlyPoint(short)).not.toHaveProperty('gpuPercent');
    expect(onlyPoint(short).gpuPercent).not.toBe(0);
  });
});

describe('the modules do not import each other (R31)', () => {
  const importLines = (file: string): string[] =>
    readFileSync(join(import.meta.dirname, '..', '..', 'src', 'daemon', 'cloud', file), 'utf8')
      .split('\n')
      .filter((line) => line.startsWith('import '));

  it('keeps cpu-share.ts a leaf and reads host-usage.ts from the sampler as a type alone', () => {
    expect(importLines('cpu-share.ts')).toEqual([]);
    const fromHostUsage = importLines('usage-sampler.ts').filter((line) => line.includes("'./host-usage.js'"));
    expect(fromHostUsage).toEqual(["import type { GpuPoller } from './host-usage.js';"]);
  });

  it('re-exports the share and the counters type from host-usage.ts, the one function', () => {
    expect(hostUsageCpuShare).toBe(cpuShare);
  });
});
