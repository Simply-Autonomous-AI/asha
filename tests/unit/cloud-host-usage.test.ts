// The live sample's CPU share, core count and GPU figure (docs/plans/archive/host-facts.md R13 to R18; A10, A11): the CPU share
// from two os.cpus() snapshots, the GPU poller over ioreg on a fake clock and runner, and each session's window.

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
import { writeHostFrame } from '../../src/daemon/cloud/relay-frames.js';
import { CommandTimedOut, type CommandResult, type CommandRunner } from '../../src/daemon/process/index.js';
import { FakeRunner, RecordingLogger } from '../helpers/fakes.js';

const IOREG = readFileSync(join(import.meta.dirname, '..', 'fixtures', 'cloud', 'ioreg-accelerator.txt'), 'utf8');
const HOUR_MS = 3_600_000;

/** A clock whose timers run only when a test moves it; each timer's work is let finish before the next. */
class FakeClock {
  at = 0;
  private timers: { at: number; run: () => void; cancelled: boolean }[] = [];
  readonly now = (): number => this.at;
  readonly elapsed = (): number => this.at;
  readonly schedule = (run: () => void, ms: number): (() => void) => {
    const timer = { at: this.at + ms, run, cancelled: false };
    this.timers.push(timer);
    return () => {
      timer.cancelled = true;
    };
  };

  async advance(ms: number): Promise<void> {
    await settle();
    const until = this.at + ms;
    for (;;) {
      this.timers = this.timers.filter((each) => !each.cancelled);
      const due = this.timers.filter((each) => each.at <= until).sort((a, b) => a.at - b.at)[0];
      if (due === undefined) break;
      this.timers = this.timers.filter((each) => each !== due);
      this.at = due.at;
      due.run();
      await settle();
    }
    this.at = until;
    await settle();
  }

  /** The timers still waiting. */
  pending(): number {
    return this.timers.filter((each) => !each.cancelled).length;
  }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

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

describe('the GPU poller (R16, R17, R18)', () => {
  it('makes no call while no session holds it, its first at once when one does, then one a second', async () => {
    const runner = new FakeRunner().on('/usr/sbin/ioreg', ok(ioregWith('60')));
    const { clock, gpu } = poller(runner);
    await clock.advance(10_000);
    expect(runner.calls).toEqual([]);
    gpu.acquire();
    await clock.advance(0);
    expect(runner.calls).toEqual([{ command: '/usr/sbin/ioreg', args: GPU_ARGS, options: { timeoutMs: 5_000 } }]);
    await clock.advance(3_000);
    expect(runner.calls).toHaveLength(4);
  });

  it('stops at once when the last holder lets go, and runs while any one holds it', async () => {
    const runner = new FakeRunner().on('/usr/sbin/ioreg', ok(ioregWith('60')));
    const { clock, gpu } = poller(runner);
    gpu.acquire();
    gpu.acquire();
    await clock.advance(1_000);
    gpu.release();
    await clock.advance(1_000);
    expect(runner.calls).toHaveLength(3);
    gpu.release();
    expect(clock.pending()).toBe(0);
    await clock.advance(10_000);
    expect(runner.calls).toHaveLength(3);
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
    expect(gpu.meanSince(since)).toBe(63);
    expect(gpu.meanSince(clock.elapsed())).toBeUndefined();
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
    expect(calls).toHaveLength(1);
    answer?.(ok(ioregWith('50')));
    await clock.advance(1_000);
    expect(calls).toHaveLength(2);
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
    expect(gpu.meanSince(-1)).toBeUndefined();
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
  ] as const)(
    'skips a reading on %s, logs it once an hour, and a skip does not lower the mean',
    async (_name, bad, reason) => {
      const runner = new FakeRunner().on('/usr/sbin/ioreg', ok(ioregWith('80')), bad, bad, bad, ok(ioregWith('40')));
      const { clock, logger, gpu } = poller(runner);
      gpu.acquire();
      await clock.advance(4_000);
      expect(gpu.meanSince(-1)).toBe(60);
      expect(unread(logger)).toEqual([['error', 'gpu', reason]]);
      expect(JSON.stringify(logger.entries)).not.toContain('SECRET-STDERR');
      expect(JSON.stringify(logger.entries)).not.toContain('Renderer Utilization');
      // Within the hour it stays logged once; after the hour the next skip is logged again.
      const later = new FakeRunner().on('/usr/sbin/ioreg', bad);
      const again = poller(later);
      again.gpu.acquire();
      await again.clock.advance(HOUR_MS - 1_000);
      expect(unread(again.logger)).toHaveLength(1);
      await again.clock.advance(1_000);
      expect(unread(again.logger)).toHaveLength(2);
    },
  );

  it('reads nothing off a Mac, and says so once an hour at warn', async () => {
    const runner = new FakeRunner();
    const { clock, logger, gpu } = poller(runner, 'linux');
    gpu.acquire();
    await clock.advance(5_000);
    gpu.release();
    gpu.acquire();
    expect(runner.calls).toEqual([]);
    expect(unread(logger)).toEqual([['warn', 'gpu', 'platform']]);
    expect(gpu.meanSince(-1)).toBeUndefined();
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
    expect(gpu.meanSince(-1)).toBeUndefined();
  });
});

/** A world of one HostUsage over a fake poller and scripted os.cpus() snapshots. */
function usageWorld(options: { reports?: boolean[]; snapshots?: (readonly CpuTimes[])[]; gpu?: string[] } = {}): {
  clock: FakeClock;
  logger: RecordingLogger;
  usage: HostUsage;
  runner: FakeRunner;
} {
  const clock = new FakeClock();
  const logger = new RecordingLogger();
  const runner = new FakeRunner().on(
    '/usr/sbin/ioreg',
    ...(options.gpu ?? ['50']).map((value) => ok(ioregWith(value))),
  );
  const snapshots = [...(options.snapshots ?? [[core(0, 0, 0)]])];
  const reports = [...(options.reports ?? [true])];
  const usage = new HostUsage({
    cpus: () => (snapshots.length > 1 ? snapshots.shift() : snapshots[0]) ?? [],
    poller: new GpuPoller({ runner, platform: 'darwin', clock, logger }),
    mayReport: () => Promise.resolve((reports.length > 1 ? reports.shift() : reports[0]) ?? false),
    clock,
    logger,
  });
  return { clock, logger, usage, runner };
}

describe("a session's usage window (R13 to R18)", () => {
  it("gives the first sample the share since the hello's baseline and the GPU mean since it, then each since the last", async () => {
    const { clock, usage } = usageWorld({
      snapshots: [
        [core(0, 0, 0), core(0, 0, 0)],
        [core(300, 100, 600), core(100, 0, 900)],
        [core(301, 100, 607), core(100, 0, 900)],
      ],
      gpu: ['60', '64', '65', '20'],
    });
    usage.held('s1');
    await clock.advance(2_500);
    expect(await usage.take('s1')).toEqual({ cpuCores: 2, cpuPercent: 25, gpuPercent: 63 });
    await clock.advance(1_000);
    expect(await usage.take('s1')).toEqual({ cpuCores: 2, cpuPercent: 13, gpuPercent: 20 });
  });

  it('gives the first sample, 1 s after the hello, the reading the poller took at once when held', async () => {
    const { clock, usage, runner } = usageWorld({
      snapshots: [[core(0, 0, 0)], [core(1, 0, 1)]],
      gpu: ['40', '42'],
    });
    usage.held('s1');
    await clock.advance(999);
    expect(runner.calls).toHaveLength(1);
    expect(await usage.take('s1')).toEqual({ cpuCores: 1, cpuPercent: 50, gpuPercent: 40 });
  });

  it("leaves the share out of the first sample where the hello's baseline could not be taken: not allowed then", async () => {
    const { clock, usage, runner } = usageWorld({
      reports: [false, true, true],
      snapshots: [[core(0, 0, 0)], [core(1, 0, 3)]],
    });
    usage.held('s1');
    await clock.advance(1_000);
    expect(runner.calls).toEqual([]);
    // Allowed at the sample: cores, but no share (no baseline) and no GPU figure (no reading yet), never a made-up 0.
    expect(await usage.take('s1')).toEqual({ cpuCores: 1 });
    await clock.advance(1_000);
    expect(await usage.take('s1')).toEqual({ cpuCores: 1, cpuPercent: 25, gpuPercent: 50 });
  });

  it("takes no baseline over a sample already taken, when the hello's check answers late", async () => {
    let answer: ((allowed: boolean) => void) | undefined;
    const clock = new FakeClock();
    const logger = new RecordingLogger();
    const snapshots: (readonly CpuTimes[])[] = [[core(0, 0, 0)], [core(1, 0, 1)], [core(2, 0, 2)]];
    let reads = 0;
    const usage = new HostUsage({
      cpus: () => {
        reads += 1;
        return snapshots.shift() ?? [];
      },
      poller: { acquire: () => undefined, release: () => undefined, meanSince: () => undefined },
      mayReport: () =>
        answer === undefined
          ? new Promise<boolean>((resolve) => {
              answer = resolve;
            })
          : Promise.resolve(true),
      clock,
      logger,
    });
    usage.held('s1');
    expect(await usage.take('s1')).toEqual({ cpuCores: 1 });
    answer?.(true);
    await settle();
    expect(reads).toBe(1);
    expect(await usage.take('s1')).toEqual({ cpuCores: 1, cpuPercent: 50 });
  });

  it('gives no GPU figure when no reading was taken since the last sample', async () => {
    const { usage } = usageWorld();
    usage.held('s1');
    await settle();
    // The first reading is taken at once, before the take: it counts.
    expect(await usage.take('s1')).toEqual({ cpuCores: 1, gpuPercent: 50 });
    expect(await usage.take('s1')).toEqual({ cpuCores: 1 });
  });

  it('keeps each session its own snapshot', async () => {
    const { usage } = usageWorld({
      snapshots: [[core(0, 0, 0)], [core(0, 0, 0)], [core(1, 0, 3)], [core(1, 0, 1)]],
    });
    usage.held('a');
    usage.held('b');
    await settle();
    expect((await usage.take('a')).cpuPercent).toBe(25);
    expect((await usage.take('b')).cpuPercent).toBe(50);
  });

  it('gives nothing, and holds no poller, where the binding may not report', async () => {
    const { clock, usage, runner } = usageWorld({ reports: [false] });
    usage.held('s1');
    await clock.advance(5_000);
    expect(await usage.take('s1')).toEqual({});
    expect(runner.calls).toEqual([]);
  });

  it('stops the poller within 1,000 ms of the last session closing', async () => {
    const { clock, usage, runner } = usageWorld();
    usage.held('a');
    usage.held('b');
    await clock.advance(1_000);
    usage.closed('a');
    await clock.advance(1_000);
    const calls = runner.calls.length;
    expect(calls).toBe(3);
    usage.closed('b');
    await clock.advance(10_000);
    expect(runner.calls).toHaveLength(calls);
    expect(clock.pending()).toBe(0);
  });

  it('starts the poller when a session that could not report comes to be able to, and stops it when it cannot', async () => {
    const { clock, usage, runner } = usageWorld({ reports: [false, true, false] });
    usage.held('s1');
    await clock.advance(2_000);
    expect(runner.calls).toEqual([]);
    expect(await usage.take('s1')).toEqual({ cpuCores: 1 });
    await clock.advance(2_000);
    expect(runner.calls).toHaveLength(3);
    expect(await usage.take('s1')).toEqual({});
    await clock.advance(5_000);
    expect(runner.calls).toHaveLength(3);
  });

  it.each([
    ['no tick', [[core(5, 5, 5)], [core(5, 5, 5)]], 'no_ticks'],
    [
      'three cores after two',
      [
        [core(0, 0, 0), core(0, 0, 0)],
        [core(1, 0, 1), core(1, 0, 1), core(1, 0, 1)],
      ],
      'cores_changed',
    ],
    ['a counter going down', [[core(10, 0, 10)], [core(9, 0, 20)]], 'counter_back'],
  ] as const)('leaves the share out on %s and logs it once an hour', async (_name, snapshots, reason) => {
    const { clock, logger, usage } = usageWorld({
      snapshots: [snapshots[0], snapshots[1], snapshots[0], snapshots[1], snapshots[0], snapshots[1]],
    });
    usage.held('s1');
    await settle();
    await usage.take('s1');
    expect((await usage.take('s1')).cpuPercent).toBeUndefined();
    await usage.take('s1');
    expect(unread(logger)).toEqual([['error', 'cpu', reason]]);
    await clock.advance(HOUR_MS);
    await usage.take('s1');
    expect(unread(logger)).toEqual([
      ['error', 'cpu', reason],
      ['error', 'cpu', reason],
    ]);
  });

  it('leaves the core count out when os.cpus() lists none, and logs it', async () => {
    const { logger, usage } = usageWorld({ snapshots: [[]] });
    usage.held('s1');
    await settle();
    expect((await usage.take('s1')).cpuCores).toBeUndefined();
    expect(unread(logger)).toEqual([['error', 'cores', 'invalid']]);
  });

  it('gives nothing for a session it was never told of, or one closed', async () => {
    const { usage } = usageWorld();
    expect(await usage.take('never')).toEqual({});
    usage.held('s1');
    usage.closed('s1');
    expect(await usage.take('s1')).toEqual({});
  });

  it('logs a failed read of whether it may report, and reports nothing', async () => {
    const clock = new FakeClock();
    const logger = new RecordingLogger();
    const usage = new HostUsage({
      cpus: () => [core(0, 0, 0)],
      poller: new GpuPoller({ runner: new FakeRunner(), platform: 'darwin', clock, logger }),
      mayReport: () => Promise.reject(new Error('host-facts.json is not what asha writes there')),
      clock,
      logger,
    });
    usage.held('s1');
    await settle();
    expect(await usage.take('s1')).toEqual({});
    // Read at the opening and at the sample, logged once in the hour.
    expect(logger.entries.map((entry) => [entry.level, entry.event])).toEqual([['error', 'cloud.usage_unread']]);
    expect(unread(logger)).toEqual([['error', 'all', 'agreement']]);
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
