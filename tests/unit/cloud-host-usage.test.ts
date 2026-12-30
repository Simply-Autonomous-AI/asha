// The live sample's CPU share and GPU poller (docs/plans/archive/host-facts.md R14 to R18; A10, A11) and the usage façade over
// the one sampler (plan server, "Fleet Readings, Settings And Memory" R2, R5 to R7; A1, A4, A5): the CPU share from two
// os.cpus() snapshots, the GPU poller over ioreg on a fake clock and runner, and what each session's frame may carry.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  GPU_ARGS,
  GPU_EVERY_MS,
  GPU_TIMEOUT_MS,
  GpuPoller,
  HostUsage,
  cpuShare,
  readGpuUtilization,
  type CpuTimes,
} from '../../src/daemon/cloud/host-usage.js';
import type { Grant } from '../../src/daemon/cloud/recent-points.js';
import { writeHostFrame } from '../../src/daemon/cloud/relay-frames.js';
import { CommandTimedOut, type CommandResult, type CommandRunner } from '../../src/daemon/process/index.js';
import { FakeRunner, RecordingLogger } from '../helpers/fakes.js';
import { FakeClock, settle } from '../helpers/fake-clock.js';
import { NO_MEMORY } from '../helpers/fake-memory.js';

const IOREG = readFileSync(join(import.meta.dirname, '..', 'fixtures', 'cloud', 'ioreg-accelerator.txt'), 'utf8');
const HOUR_MS = 3_600_000;

/** `ioreg`'s text with its one PerformanceStatistics line holding `value` for "Device Utilization %". */
function ioregWith(value: string): string {
  return IOREG.replace('"Device Utilization %"=35', `"Device Utilization %"=${value}`);
}

function ok(stdout: string): CommandResult {
  return { code: 0, stdout, stderr: '' };
}

function core(user: number, sys: number, idle: number, nice = 0, irq = 0): CpuTimes {
  return { user, nice, sys, idle, irq };
}

/** The unread lines logged, as [level, figure, reason]. */
function unread(logger: RecordingLogger): [string, unknown, unknown][] {
  return logger.entries
    .filter((entry) => entry.event === 'cloud.usage_unread')
    .map((entry) => [entry.level, entry.fields['figure'], entry.fields['reason']]);
}

describe('the CPU share (R14, R15)', () => {
  it('is 25 for two cores whose busy and idle ticks moved 400 of 1,000 and 100 of 1,000', () => {
    const before = [core(1_000, 500, 9_000), core(2_000, 100, 8_000)];
    const after = [core(1_300, 600, 9_600), core(2_100, 100, 8_900)];
    expect(cpuShare(before, after)).toEqual({ percent: 25 });
  });

  it('counts nice and irq as busy, and rounds 12.5 up to 13', () => {
    expect(cpuShare([core(0, 0, 0)], [{ user: 0, nice: 1, sys: 0, idle: 7, irq: 0 }])).toEqual({ percent: 13 });
    expect(cpuShare([core(0, 0, 0)], [{ user: 0, nice: 0, sys: 0, idle: 3, irq: 1 }])).toEqual({ percent: 25 });
  });

  it.each([
    ['no tick at all', [core(5, 5, 5)], [core(5, 5, 5)], 'no_ticks'],
    [
      'three cores after two',
      [core(0, 0, 0), core(0, 0, 0)],
      [core(1, 0, 1), core(1, 0, 1), core(1, 0, 1)],
      'cores_changed',
    ],
    ['a counter going down', [core(10, 0, 10)], [core(9, 0, 20)], 'counter_back'],
  ] as const)('gives no share for %s, with its reason', (_name, before, after, reason) => {
    expect(cpuShare(before, after)).toEqual({ reason });
  });
});

describe("ioreg's GPU counter (R16, R17)", () => {
  it('reads "Device Utilization %" from the text recorded on this Mac, 2026-12-02', () => {
    expect(readGpuUtilization(IOREG)).toEqual({ value: 35 });
  });

  it.each([
    ['two entries', `${IOREG}${IOREG}`, 'accelerators'],
    ['no entry', '', 'accelerators'],
    ['no PerformanceStatistics', IOREG.replace('"PerformanceStatistics"', '"Other"'), 'accelerators'],
    ['no key', IOREG.replace('"Device Utilization %"=35,', ''), 'missing'],
    ['101', ioregWith('101'), 'invalid'],
    ['-1', ioregWith('-1'), 'invalid'],
    ['1.5', ioregWith('1.5'), 'invalid'],
    ['a word', ioregWith('"high"'), 'invalid'],
  ] as const)('gives no reading for %s, with its reason', (_name, text, reason) => {
    expect(readGpuUtilization(text)).toEqual({ reason });
  });

  it('runs exactly ioreg -r -d 1 -w 0 -c IOAccelerator', () => {
    expect(GPU_ARGS).toEqual(['-r', '-d', '1', '-w', '0', '-c', 'IOAccelerator']);
    expect([GPU_EVERY_MS, GPU_TIMEOUT_MS]).toEqual([1_000, 5_000]);
  });
});

function poller(
  runner: CommandRunner,
  platform: NodeJS.Platform = 'darwin',
): { clock: FakeClock; logger: RecordingLogger; gpu: GpuPoller } {
  const clock = new FakeClock();
  const logger = new RecordingLogger();
  return { clock, logger, gpu: new GpuPoller({ runner, platform, clock, logger }) };
}

/** One `ioreg` run as the poller makes it. */
const IOREG_CALL = { command: '/usr/sbin/ioreg', args: GPU_ARGS, options: { timeoutMs: 5_000 } };

describe('the GPU poller (R16, R17, R18)', () => {
  it('makes no call while no session holds it, its first at once when one does, then one a second', async () => {
    const runner = new FakeRunner().on('/usr/sbin/ioreg', ok(ioregWith('60')));
    const { clock, gpu } = poller(runner);
    await clock.advance(10_000);
    expect(runner.calls).toEqual([]);
    gpu.acquire();
    await clock.advance(0);
    expect(runner.calls).toEqual([IOREG_CALL]);
    await clock.advance(3_000);
    expect(runner.calls).toEqual(Array<typeof IOREG_CALL>(4).fill(IOREG_CALL));
  });

  it('stops at once when the last holder lets go, and runs while any one holds it', async () => {
    const runner = new FakeRunner().on('/usr/sbin/ioreg', ok(ioregWith('60')));
    const { clock, gpu } = poller(runner);
    gpu.acquire();
    gpu.acquire();
    await clock.advance(1_000);
    gpu.release();
    await clock.advance(1_000);
    expect(runner.calls).toEqual(Array<typeof IOREG_CALL>(3).fill(IOREG_CALL));
    gpu.release();
    expect(clock.pending()).toBe(0);
    await clock.advance(10_000);
    expect(runner.calls).toEqual(Array<typeof IOREG_CALL>(3).fill(IOREG_CALL));
  });

  it('gives the rounded mean of the readings since a time: 60, 64 and 65 give 63', async () => {
    const runner = new FakeRunner().on(
      '/usr/sbin/ioreg',
      ok(ioregWith('10')),
      ok(ioregWith('60')),
      ok(ioregWith('64')),
      ok(ioregWith('65')),
    );
    const { clock, gpu } = poller(runner);
    gpu.acquire();
    await clock.advance(500);
    const since = clock.elapsed();
    await clock.advance(2_500);
    expect(gpu.meanBetween(since, clock.elapsed())).toEqual({ count: 3, mean: 63 });
    expect(gpu.meanBetween(clock.elapsed(), clock.elapsed())).toBeUndefined();
    // The lower edge is exclusive: a reading taken at 1,000 ms is not in the window that begins at 1,000 ms.
    expect(gpu.meanBetween(1_000, clock.elapsed())).toEqual({ count: 2, mean: 65 });
    expect(gpu.meanBetween(999, clock.elapsed())).toEqual({ count: 3, mean: 63 });
    // The upper edge is inclusive.
    expect(gpu.meanBetween(since, 2_000)).toEqual({ count: 2, mean: 62 });
  });

  it('never runs two at once: a tick whose run is still going is skipped', async () => {
    let answer: ((result: CommandResult) => void) | undefined;
    const calls: string[] = [];
    const runner: CommandRunner = {
      run: (command) => {
        calls.push(command);
        return new Promise((resolve) => {
          answer = resolve;
        });
      },
      stream: () => Promise.reject(new Error('not streamed')),
    };
    const { clock, gpu } = poller(runner);
    gpu.acquire();
    await clock.advance(3_000);
    expect(calls).toEqual(['/usr/sbin/ioreg']);
    answer?.(ok(ioregWith('50')));
    await clock.advance(1_000);
    expect(calls).toEqual(['/usr/sbin/ioreg', '/usr/sbin/ioreg']);
  });

  it('skips a run that passes 5,000 ms as timeout, and one the runner timed out too', async () => {
    const runner: CommandRunner = {
      run: () => new Promise(() => undefined),
      stream: () => Promise.reject(new Error('not streamed')),
    };
    const { clock, logger, gpu } = poller(runner);
    gpu.acquire();
    await clock.advance(5_000);
    expect(unread(logger)).toEqual([['error', 'gpu', 'timeout']]);
    expect(gpu.meanBetween(-1, clock.elapsed())).toBeUndefined();
    const timedOut = new FakeRunner().on('/usr/sbin/ioreg', new CommandTimedOut('/usr/sbin/ioreg', GPU_ARGS, 5_000));
    const second = poller(timedOut);
    second.gpu.acquire();
    await second.clock.advance(0);
    expect(unread(second.logger)).toEqual([['error', 'gpu', 'timeout']]);
  });

  it.each([
    ['two entries', ok(`${IOREG}${IOREG}`), 'accelerators'],
    ['no key', ok(IOREG.replace('"Device Utilization %"=35,', '')), 'missing'],
    ['101', ok(ioregWith('101')), 'invalid'],
    ['exit 1', { code: 1, stdout: '', stderr: 'SECRET-STDERR' }, 'exit'],
    ['a runner that throws', new Error('spawn failed'), 'exit'],
  ] as const)('skips a reading on %s, logs it once, and a skip does not lower the mean', async (_name, bad, reason) => {
    const runner = new FakeRunner().on('/usr/sbin/ioreg', ok(ioregWith('80')), bad, bad, bad, ok(ioregWith('40')));
    const { clock, logger, gpu } = poller(runner);
    gpu.acquire();
    await clock.advance(4_000);
    expect(runner.calls).toEqual(Array<typeof IOREG_CALL>(5).fill(IOREG_CALL));
    expect(gpu.meanBetween(-1, clock.elapsed())).toEqual({ count: 2, mean: 60 });
    expect(unread(logger)).toEqual([['error', 'gpu', reason]]);
    expect(JSON.stringify(logger.entries)).not.toContain('SECRET-STDERR');
    expect(JSON.stringify(logger.entries)).not.toContain('Renderer Utilization');
  });

  // The hour does not depend on the reason: checked once, with a run that always fails, by letting go and holding again
  // at the clock's set times, so no hour of one-second ticks is run.
  it('logs a skipped reading again only after an hour: not at 3,599,999 ms, again at 3,600,000 ms', async () => {
    const { clock, logger, gpu } = poller(new FakeRunner().on('/usr/sbin/ioreg', { code: 1, stdout: '', stderr: '' }));
    const readAt = async (at: number): Promise<void> => {
      clock.at = at;
      gpu.acquire();
      await clock.advance(0);
      gpu.release();
    };
    await readAt(0);
    expect(unread(logger)).toEqual([['error', 'gpu', 'exit']]);
    await readAt(HOUR_MS - 1);
    expect(unread(logger)).toEqual([['error', 'gpu', 'exit']]);
    await readAt(HOUR_MS);
    expect(unread(logger)).toEqual([
      ['error', 'gpu', 'exit'],
      ['error', 'gpu', 'exit'],
    ]);
  });

  it('refuses a release that was never held, and one more than were held', async () => {
    const message = 'the GPU poller was released more often than it was held';
    const fresh = poller(new FakeRunner().on('/usr/sbin/ioreg', ok(ioregWith('60'))));
    expect(() => {
      fresh.gpu.release();
    }).toThrow(message);
    const once = poller(new FakeRunner().on('/usr/sbin/ioreg', ok(ioregWith('60'))));
    once.gpu.acquire();
    await once.clock.advance(0);
    once.gpu.release();
    expect(() => {
      once.gpu.release();
    }).toThrow(message);
    // The refusal changed nothing: the poller is stopped, and holds again at the next acquire.
    expect(once.clock.pending()).toBe(0);
    once.gpu.acquire();
    await once.clock.advance(1_000);
    expect(once.logger.entries).toEqual([]);
  });

  it('reads nothing off a Mac, and says so once an hour at warn', async () => {
    const runner = new FakeRunner();
    const { clock, logger, gpu } = poller(runner, 'linux');
    gpu.acquire();
    await clock.advance(5_000);
    gpu.release();
    gpu.acquire();
    expect(runner.calls).toEqual([]);
    expect(unread(logger)).toEqual([['warn', 'gpu', 'platform']]);
    expect(gpu.meanBetween(-1, clock.elapsed())).toBeUndefined();
    gpu.release();
    await clock.advance(HOUR_MS);
    gpu.acquire();
    expect(unread(logger)).toEqual([
      ['warn', 'gpu', 'platform'],
      ['warn', 'gpu', 'platform'],
    ]);
  });

  it('keeps no reading that lands after the last holder let go', async () => {
    let answer: ((result: CommandResult) => void) | undefined;
    const runner: CommandRunner = {
      run: () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
      stream: () => Promise.reject(new Error('not streamed')),
    };
    const { clock, gpu } = poller(runner);
    gpu.acquire();
    await clock.advance(0);
    gpu.release();
    answer?.(ok(ioregWith('90')));
    await clock.advance(0);
    expect(gpu.meanBetween(-1, clock.elapsed())).toBeUndefined();
  });
});

const GRANT_OWNER: Grant = { hostId: 'host-a', report: true, held: true };
/** Text 3 or 4: it may report, and holds no history. */
const GRANT_TEXT_4: Grant = { hostId: 'host-a', report: true, held: false };

/** A world of one HostUsage over a counting poller, advancing counters and a grant a test sets. */
function usageWorld(
  grant: Grant | null | Error = GRANT_OWNER,
  options: { count?: number; cpus?: () => readonly CpuTimes[] } = {},
): {
  clock: FakeClock;
  logger: RecordingLogger;
  usage: HostUsage;
  poller: Pick<GpuPoller, 'acquire' | 'release' | 'meanBetween'> & {
    acquired: number;
    released: number;
    asked: [number, number][];
  };
  source: { grant: Grant | null | Error; reads: number };
} {
  const clock = new FakeClock();
  const logger = new RecordingLogger();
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
      return { count: options.count ?? 15, mean: 42 };
    },
  };
  const source = { grant, reads: 0 };
  let ticks = 0;
  const usage = new HostUsage({
    ...NO_MEMORY,
    cpus:
      options.cpus ??
      (() => {
        ticks += 1;
        return [core(ticks, 0, 3 * ticks)];
      }),
    poller,
    memory: () => Promise.resolve({ usedBytes: 6, totalBytes: 8 }),
    grant: () => {
      source.reads += 1;
      return source.grant instanceof Error ? Promise.reject(source.grant) : Promise.resolve(source.grant);
    },
    clock,
    logger,
  });
  return { clock, logger, usage, poller, source };
}

const FIGURES = { cpuCores: 1, cpuPercent: 25, gpuPercent: 42 };

describe('the one sampler behind the sessions (R2, A1)', () => {
  it('starts once for daemon and relay start, closes windows unbound with no grant kept, and stops once', async () => {
    const { clock, usage, poller, source } = usageWorld(null);
    const ends: number[] = [];
    usage.onWindow((window) => ends.push(window.end));
    const first = usage.start();
    expect(usage.start()).toBe(first);
    await first;
    await usage.start();
    expect(poller.acquired).toBe(1);
    await clock.advance(30_000);
    expect(ends).toEqual([15_000, 30_000]);
    expect(usage.recent()).toEqual([]);
    expect(usage.lastGrant()).toBeNull();
    source.grant = GRANT_OWNER;
    await usage.grantChanged();
    await clock.advance(30_000);
    expect(ends).toEqual([15_000, 30_000, 45_000, 60_000]);
    expect(usage.recent().map((point) => point.end)).toEqual([60_000]);
    usage.stop();
    expect([poller.acquired, poller.released]).toEqual([1, 1]);
    await usage.start();
    expect(poller.acquired).toBe(2);
    usage.stop();
  });

  it('keeps a newer activation through a stale start and leaves a failed start retryable', async () => {
    const clock = new FakeClock();
    const logger = new RecordingLogger();
    const poller = {
      acquired: 0,
      released: 0,
      acquire: () => {
        poller.acquired += 1;
      },
      release: () => {
        poller.released += 1;
      },
      meanBetween: () => ({ count: 15, mean: 50 }),
    };
    const gates: { resolve: (grant: Grant | null) => void; reject: (error: Error) => void }[] = [];
    const usage = new HostUsage({
      ...NO_MEMORY,
      cpus: () => [core(1, 0, 3)],
      poller,
      memory: () => Promise.resolve({ usedBytes: 1, totalBytes: 2 }),
      grant: () => {
        return new Promise<Grant | null>((resolve, reject) => {
          gates.push({ resolve, reject });
        });
      },
      clock,
      logger,
    });
    const stale = usage.start();
    usage.stop();
    const current = usage.start();
    gates[0]?.resolve(null);
    await stale;
    gates[1]?.resolve(GRANT_OWNER);
    await current;
    expect([poller.acquired, poller.released]).toEqual([1, 0]);
    await usage.start();
    expect(poller.acquired).toBe(1);
    usage.stop();
    expect(poller.released).toBe(1);

    const failing = usage as unknown as { readGrant: () => Promise<void> };
    const real = failing.readGrant.bind(usage);
    let rejectStale: ((error: Error) => void) | undefined;
    failing.readGrant = () =>
      new Promise<void>((_resolve, reject) => {
        rejectStale = reject;
      });
    const staleFailed = usage.start();
    usage.stop();
    failing.readGrant = real;
    const newer = usage.start();
    gates[2]?.resolve(GRANT_OWNER);
    await newer;
    rejectStale?.(new Error('stale read failed'));
    await expect(staleFailed).rejects.toThrow('stale read failed');
    expect([poller.acquired, poller.released]).toEqual([2, 1]);
    await usage.start();
    expect(poller.acquired).toBe(2);
    usage.stop();
    expect(poller.released).toBe(2);

    failing.readGrant = () => Promise.reject(new Error('read failed'));
    await expect(usage.start()).rejects.toThrow('read failed');
    expect(poller.acquired).toBe(2);
    failing.readGrant = real;
    const retried = usage.start();
    gates[3]?.resolve(GRANT_OWNER);
    await retried;
    expect(poller.acquired).toBe(3);
    usage.stop();
  });

  it('holds the poller once from start to stop whatever sessions open and close', async () => {
    const { clock, usage, poller } = usageWorld();
    await usage.start();
    expect(poller.acquired).toBe(1);
    usage.opened('s1', 'owner');
    usage.opened('s2', 'operator');
    usage.opened('s3', 'operator');
    await clock.advance(30_000);
    usage.closed('s1');
    usage.closed('s2');
    usage.closed('s3');
    await clock.advance(30_000);
    expect([poller.acquired, poller.released]).toEqual([1, 0]);
    usage.stop();
    expect([poller.acquired, poller.released]).toEqual([1, 1]);
  });

  it('closes the same four windows in 60 s with no session, one and two open', async () => {
    const { clock, usage, poller } = usageWorld();
    const ends: number[] = [];
    usage.onWindow((window) => ends.push(window.end));
    await usage.start();
    await clock.advance(20_000);
    usage.opened('s1', 'owner');
    await clock.advance(20_000);
    usage.opened('s2', 'owner');
    await clock.advance(20_000);
    expect(ends).toEqual([15_000, 30_000, 45_000, 60_000]);
    // Each window's GPU mean is asked of the poller for exactly that window.
    expect(poller.asked).toEqual([
      [0, 15_000],
      [15_000, 30_000],
      [30_000, 45_000],
      [45_000, 60_000],
    ]);
    expect(clock.pending()).toBe(1);
    usage.stop();
    expect(clock.pending()).toBe(0);
  });

  it('does nothing at a start that a stop overtook while the grant was read', async () => {
    const { clock, poller } = usageWorld();
    let release: (() => void) | undefined;
    const slow = new Promise<Grant>((resolve) => {
      release = () => {
        resolve(GRANT_OWNER);
      };
    });
    const gated = new HostUsage({
      ...NO_MEMORY,
      cpus: () => [core(0, 0, 0)],
      poller,
      memory: () => Promise.resolve({ usedBytes: 6, totalBytes: 8 }),
      grant: () => slow,
      clock,
      logger: new RecordingLogger(),
    });
    const starting = gated.start();
    gated.stop();
    release?.();
    await starting;
    await clock.advance(30_000);
    expect([poller.acquired, poller.released]).toEqual([0, 0]);
    expect(clock.pending()).toBe(0);
    expect(gated.recent()).toEqual([]);
  });

  it('reads the grant at the start, at each close, before each take and at each grant event, and no other time', async () => {
    const { clock, usage, source } = usageWorld();
    await usage.start();
    expect(source.reads).toBe(1);
    await clock.advance(29_999);
    expect(source.reads).toBe(2);
    await clock.advance(1);
    expect(source.reads).toBe(3);
    usage.opened('s1', 'owner');
    expect(source.reads).toBe(3);
    await usage.take('s1');
    await usage.reading('s1');
    expect(source.reads).toBe(5);
    await usage.grantChanged();
    expect(source.reads).toBe(6);
    usage.closed('s1');
    expect(await usage.take('s1')).toEqual({});
    expect(source.reads).toBe(7);
  });
});

describe("a session's figures (R6, R7, A5)", () => {
  it('gives a text 5 owner the newest point begun 26 s before its open and ended 11 s before, and stale ones none', async () => {
    const { clock, usage } = usageWorld(GRANT_OWNER);
    await usage.start();
    await clock.advance(30_000);
    await clock.advance(11_000);
    usage.opened('s1', 'owner');
    expect(await usage.reading('s1')).toEqual({ figures: FIGURES, start: 15_000, pending: false });
    expect(await usage.take('s1')).toEqual(FIGURES);
    // Without moving the grid, the newest point (ended at 30,000) is 20,000 ms old at 50,000 and older after.
    clock.at = 50_000;
    expect((await usage.reading('s1')).pending).toBe(false);
    clock.at = 50_001;
    expect(await usage.reading('s1')).toEqual({ figures: {}, pending: true });
  });

  it('gives a text 5 operator only a window that closed after its open: pending until 45,000 for an open at 41,000', async () => {
    const { clock, usage } = usageWorld(GRANT_OWNER);
    await usage.start();
    await clock.advance(41_000);
    usage.opened('s1', 'operator');
    expect(await usage.reading('s1')).toEqual({ figures: {}, pending: true });
    await clock.advance(3_999);
    expect((await usage.reading('s1')).pending).toBe(true);
    await clock.advance(1);
    expect(await usage.reading('s1')).toEqual({ figures: FIGURES, start: 30_000, pending: false });
  });

  it('gives text 4, for an open just after a boundary, nothing until the window begun after it closes 30 s on', async () => {
    const { clock, usage } = usageWorld(GRANT_TEXT_4);
    await usage.start();
    await clock.advance(30_001);
    usage.opened('s1', 'owner');
    expect(await usage.reading('s1')).toEqual({ figures: {}, pending: true });
    await clock.advance(29_998);
    expect(await usage.reading('s1')).toEqual({ figures: {}, pending: true });
    await clock.advance(1);
    expect(await usage.reading('s1')).toEqual({ figures: FIGURES, start: 45_000, pending: false });
  });

  it('gives text 4, for an open just before a boundary, the window begun at it 15 s on', async () => {
    const { clock, usage } = usageWorld(GRANT_TEXT_4);
    await usage.start();
    await clock.advance(29_999);
    usage.opened('s1', 'owner');
    expect(await usage.reading('s1')).toEqual({ figures: {}, pending: true });
    await clock.advance(15_000);
    expect(await usage.reading('s1')).toEqual({ figures: {}, pending: true });
    await clock.advance(1);
    expect(await usage.reading('s1')).toEqual({ figures: FIGURES, start: 30_000, pending: false });
  });

  it('gives as its last grant the one each close read: text 4, then text 5, then none, and none where the read is refused', async () => {
    const { clock, usage, source, logger } = usageWorld(GRANT_TEXT_4);
    await usage.start();
    source.grant = GRANT_OWNER;
    expect(usage.lastGrant()).toEqual(GRANT_TEXT_4);
    await clock.advance(15_000);
    expect(usage.lastGrant()).toEqual(GRANT_OWNER);
    source.grant = null;
    await clock.advance(15_000);
    expect(usage.lastGrant()).toBeNull();
    source.grant = GRANT_OWNER;
    await clock.advance(15_000);
    expect(usage.lastGrant()).toEqual(GRANT_OWNER);
    const broken = new Error('host-facts.json is not what asha writes there');
    source.grant = broken;
    await clock.advance(15_000);
    expect(usage.lastGrant()).toBeNull();
    expect(
      logger.entries.map((entry) => [entry.level, entry.event, entry.fields['reason'], entry.fields['error']]),
    ).toEqual([['error', 'cloud.usage_unread', 'agreement', broken]]);
  });

  it('gives the grant as last read and the ms to the next close on the grid, 0 while a late close is due (fleet-readings R9)', async () => {
    const { clock, usage } = usageWorld(GRANT_TEXT_4);
    expect(usage.lastGrant()).toBeNull();
    // The first close's timer fires 2 s late: until it does, the close is due, never a negative count.
    clock.lateNext = 2_000;
    await usage.start();
    expect(usage.lastGrant()).toEqual(GRANT_TEXT_4);
    expect(usage.nextCloseIn()).toBe(15_000);
    await clock.advance(4_000);
    expect(usage.nextCloseIn()).toBe(11_000);
    await clock.advance(12_000);
    expect(usage.nextCloseIn()).toBe(0);
    await clock.advance(1_000);
    expect(usage.nextCloseIn()).toBe(13_000);
    usage.stop();
    await clock.advance(20_000);
    expect(usage.nextCloseIn()).toBe(0);
  });

  it('gives each session its own open: an earlier one has a point a later one lacks', async () => {
    const { clock, usage } = usageWorld(GRANT_TEXT_4);
    await usage.start();
    await clock.advance(14_000);
    usage.opened('early', 'owner');
    await clock.advance(2_000);
    usage.opened('late', 'owner');
    await clock.advance(14_000);
    expect(await usage.reading('early')).toEqual({ figures: FIGURES, start: 15_000, pending: false });
    expect(await usage.reading('late')).toEqual({ figures: {}, pending: true });
  });

  it('stops the figures of every session at once on a withdrawal while windows keep closing', async () => {
    const { clock, usage, source } = usageWorld(GRANT_OWNER);
    let closes = 0;
    usage.onWindow(() => {
      closes += 1;
    });
    await usage.start();
    await clock.advance(20_000);
    usage.opened('s1', 'owner');
    usage.opened('s2', 'operator');
    expect(await usage.take('s1')).toEqual(FIGURES);
    source.grant = { ...GRANT_OWNER, report: false };
    expect(await usage.reading('s1')).toEqual({ figures: {}, pending: false });
    expect(await usage.reading('s2')).toEqual({ figures: {}, pending: false });
    expect(usage.recent()).toEqual([]);
    await clock.advance(40_000);
    expect(closes).toBe(4);
    expect(await usage.take('s1')).toEqual({});
    source.grant = GRANT_OWNER;
    await clock.advance(15_000);
    expect(closes).toBe(5);
    // The earlier points are gone for good, and the window in progress when the grant came back yields none (R5).
    expect(usage.recent()).toEqual([]);
    // The window begun at that close began before the grant was read, so it too yields none.
    await clock.advance(15_000);
    expect(usage.recent()).toEqual([]);
    await clock.advance(15_000);
    expect(usage.recent().map((point) => point.start)).toEqual([90_000]);
  });

  it('gives nothing for a session it was never told of, or one closed, and nothing to a binding that is none', async () => {
    const { clock, usage, source } = usageWorld(GRANT_OWNER);
    await usage.start();
    await clock.advance(15_000);
    expect(await usage.reading('never')).toEqual({ figures: {}, pending: false });
    usage.opened('s1', 'owner');
    usage.closed('s1');
    expect(await usage.reading('s1')).toEqual({ figures: {}, pending: false });
    usage.opened('s2', 'owner');
    source.grant = null;
    expect(await usage.reading('s2')).toEqual({ figures: {}, pending: false });
  });

  it.each([
    ['gpuPercent', { count: 9 }, { cpuCores: 1, cpuPercent: 25 }],
    [
      'cpuPercent',
      {
        cpus: (() => {
          let reads = 0;
          return () => {
            reads += 1;
            return reads === 1 ? [core(100, 0, 100)] : [core(1, 0, 3)];
          };
        })(),
      },
      { cpuCores: 1, gpuPercent: 42 },
    ],
    ['cpuCores, and with it cpuPercent', { cpus: () => [] }, { gpuPercent: 42 }],
  ])('leaves %s out of a frame where the point lacks it, the key absent', async (_name, options, figures) => {
    const { clock, usage } = usageWorld(GRANT_OWNER, options);
    await usage.start();
    await clock.advance(15_000);
    usage.opened('s1', 'owner');
    const reading = await usage.reading('s1');
    expect(reading).toStrictEqual({ figures, start: 0, pending: false });
    for (const key of ['cpuCores', 'cpuPercent', 'gpuPercent'] as const)
      if (!(key in figures)) expect(reading.figures).not.toHaveProperty(key);
    expect(await usage.take('s1')).toStrictEqual(figures);
  });

  it('gives text 4 an open at exactly a boundary the window begun at it: start 30,000 closes at 45,000', async () => {
    const { clock, usage } = usageWorld(GRANT_TEXT_4);
    await usage.start();
    await clock.advance(30_000);
    usage.opened('s1', 'owner');
    expect(await usage.reading('s1')).toEqual({ figures: {}, pending: true });
    await clock.advance(15_000);
    expect(await usage.reading('s1')).toEqual({ figures: FIGURES, start: 30_000, pending: false });
  });

  it('gives a text 5 operator an open at exactly a close the window closing 15 s on, and one at 44,999 the close at 45,000', async () => {
    const at = usageWorld(GRANT_OWNER);
    await at.usage.start();
    await at.clock.advance(45_000);
    at.usage.opened('s1', 'operator');
    expect(await at.usage.reading('s1')).toEqual({ figures: {}, pending: true });
    await at.clock.advance(14_999);
    expect((await at.usage.reading('s1')).pending).toBe(true);
    await at.clock.advance(1);
    expect(await at.usage.reading('s1')).toEqual({ figures: FIGURES, start: 45_000, pending: false });
    const before = usageWorld(GRANT_OWNER);
    await before.usage.start();
    await before.clock.advance(44_999);
    before.usage.opened('s1', 'operator');
    expect((await before.usage.reading('s1')).pending).toBe(true);
    await before.clock.advance(1);
    expect(await before.usage.reading('s1')).toEqual({ figures: FIGURES, start: 30_000, pending: false });
  });
});

describe('the grant (R5, A4)', () => {
  it.each([
    ['hostId', { hostId: 'host-b' }],
    ['report', { report: false }],
    ['held', { held: false }],
  ])("empties the store at a change of the grant's %s", async (_name, change) => {
    const { clock, usage, source } = usageWorld(GRANT_OWNER);
    await usage.start();
    await clock.advance(30_000);
    await usage.grantChanged();
    expect(usage.recent()).toHaveLength(2);
    source.grant = { ...GRANT_OWNER, ...change };
    await usage.grantChanged();
    expect(usage.recent()).toEqual([]);
  });

  it('keeps the store at a read that finds the same grant', async () => {
    const { clock, usage, source } = usageWorld(GRANT_OWNER);
    await usage.start();
    await clock.advance(30_000);
    source.grant = { ...GRANT_OWNER };
    await usage.grantChanged();
    await usage.grantChanged();
    expect(usage.recent().map((point) => point.end)).toEqual([15_000, 30_000]);
  });

  it('lets a later read stand when an earlier one resolves after it: a withdrawal read second wins', async () => {
    const { clock, poller } = usageWorld();
    const answers: ((grant: Grant | null) => void)[] = [];
    const usage = new HostUsage({
      ...NO_MEMORY,
      cpus: () => [core(0, 0, 0)],
      poller,
      memory: () => Promise.resolve({ usedBytes: 6, totalBytes: 8 }),
      grant: () =>
        new Promise((resolve) => {
          answers.push(resolve);
        }),
      clock,
      logger: new RecordingLogger(),
    });
    // The start's read stands, then a first take's read (the old grant) and a second's (the withdrawal) are in flight.
    const starting = usage.start();
    answers[0]?.(GRANT_OWNER);
    await starting;
    await clock.advance(15_000);
    answers.splice(0).forEach((answer) => {
      answer(GRANT_OWNER);
    });
    await settle();
    usage.opened('s1', 'owner');
    const first = usage.reading('s1');
    const second = usage.reading('s1');
    expect(answers).toHaveLength(2);
    answers[1]?.({ ...GRANT_OWNER, report: false });
    expect(await second).toEqual({ figures: {}, pending: false });
    answers[0]?.(GRANT_OWNER);
    expect(await first).toEqual({ figures: {}, pending: false });
    expect(usage.recent()).toEqual([]);
  });

  it('refuses the point of a window begun under a grant that changed before its close, with no grant event', async () => {
    const { clock, usage, source } = usageWorld(GRANT_OWNER);
    const closed: boolean[] = [];
    usage.onWindow((window) => closed.push(window.kept));
    await usage.start();
    await clock.advance(10_000);
    source.grant = { ...GRANT_OWNER, hostId: 'host-b' };
    await clock.advance(5_000);
    expect(closed).toEqual([false]);
    expect(usage.recent()).toEqual([]);
    // The window begun at that close began before the change was read: it yields no point either (R5).
    await clock.advance(15_000);
    expect(closed).toEqual([false, false]);
    await clock.advance(15_000);
    expect(closed).toEqual([false, false, true]);
  });

  it('reads the grant before every send: a withdrawal before any poll gives the next frame none', async () => {
    const { clock, usage, source } = usageWorld(GRANT_OWNER);
    await usage.start();
    await clock.advance(20_000);
    usage.opened('s1', 'owner');
    source.grant = { ...GRANT_OWNER, report: false };
    expect(await usage.take('s1')).toEqual({});
  });

  it('logs a grant it could not read, once an hour, and reads it as no binding', async () => {
    const { clock, logger, usage, source } = usageWorld(GRANT_OWNER);
    await usage.start();
    await clock.advance(20_000);
    usage.opened('s1', 'owner');
    const broken = new Error('host-facts.json is not what asha writes there');
    source.grant = broken;
    const logged = (): unknown[][] =>
      logger.entries.map((entry) => [
        entry.level,
        entry.event,
        entry.fields['figure'],
        entry.fields['reason'],
        entry.fields['error'],
      ]);
    expect(await usage.take('s1')).toEqual({});
    expect(await usage.take('s1')).toEqual({});
    expect(usage.recent()).toEqual([]);
    expect(logged()).toEqual([['error', 'cloud.usage_unread', 'all', 'agreement', broken]]);
    // Logged again only an hour after the first line (at 20,000 ms), not a millisecond before.
    clock.at = 20_000 + HOUR_MS - 1;
    expect(await usage.take('s1')).toEqual({});
    expect(logged()).toHaveLength(1);
    clock.at = 20_000 + HOUR_MS;
    expect(await usage.take('s1')).toEqual({});
    expect(logged()).toEqual([
      ['error', 'cloud.usage_unread', 'all', 'agreement', broken],
      ['error', 'cloud.usage_unread', 'all', 'agreement', broken],
    ]);
  });
});

describe('the telemetry frame with its usage figures (R13)', () => {
  const SIX = {
    cpuLoad: 1.5,
    memUsed: 17_179_869_184,
    memTotal: 68_719_476_736,
    diskFree: 107_374_182_400,
    agents: 2,
    models: ['qwen3-8b-q4_k_m'],
  };

  it('writes the six, then each figure present, and nothing for one absent', () => {
    expect(writeHostFrame({ kind: 'telemetry', sample: { ...SIX, cpuCores: 14, gpuPercent: 63 } }).toString()).toBe(
      '{"k":"telemetry","cpuLoad":1.5,"memUsed":17179869184,"memTotal":68719476736,"diskFree":107374182400,"agents":2,"models":["qwen3-8b-q4_k_m"],"cpuCores":14,"gpuPercent":63}',
    );
    expect(Object.keys(JSON.parse(writeHostFrame({ kind: 'telemetry', sample: SIX }).toString()) as object)).toEqual([
      'k',
      'cpuLoad',
      'memUsed',
      'memTotal',
      'diskFree',
      'agents',
      'models',
    ]);
  });

  it.each([
    ['a share over 100', { cpuPercent: 101 }],
    ['a share not whole', { gpuPercent: 12.5 }],
    ['no core', { cpuCores: 0 }],
  ])('refuses to write %s, a defect', (_name, figures) => {
    expect(() => writeHostFrame({ kind: 'telemetry', sample: { ...SIX, ...figures } })).toThrow(
      'a telemetry frame is not of its form',
    );
  });
});
