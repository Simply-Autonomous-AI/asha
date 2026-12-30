// FM-E02-S02-T03 A1: replay the pinned FM-E02-S02-T02 stable-to-step fixture on the fleet-readings release candidate
// through the one sampler and the session reading, requiring 25/30/75 then 75/80/50 in CPU/GPU/memory order, no GPU
// figure below ten valid polls, and rejection of a stale point and cross-binding reuse. The fixture copy is byte
// identical to references/FM/first-reading-fixture/v1.json (FM-E02-S02-T02 A1).

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { HostUsage } from '../../src/daemon/cloud/host-usage.js';
import { RecentPoints, type Grant, type Point } from '../../src/daemon/cloud/recent-points.js';
import type { CpuTimes } from '../../src/daemon/cloud/cpu-share.js';
import { UsageSampler, type ClosedWindow } from '../../src/daemon/cloud/usage-sampler.js';
import { FakeClock } from '../helpers/fake-clock.js';
import { NO_MEMORY } from '../helpers/fake-memory.js';
import { RecordingLogger } from '../helpers/fakes.js';

interface FirstReadingFixture {
  schema: string;
  id: string;
  clock: { wallMs: number; windowMs: number };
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
  ninePolls: { validPolls: number; expectedGpuPercent: string };
}

const FIXTURE_BYTES = readFileSync(join(import.meta.dirname, 'fixtures', 'fm-first-reading-v1.json'));
const FIXTURE = JSON.parse(FIXTURE_BYTES.toString('utf8')) as FirstReadingFixture;
const FIXTURE_SHA256 = '7f6e053fbf98efcfa6332d2d4dd77aa14ea18529084dd9db52ce6eecdef61cda';
const GRANT: Grant = { hostId: 'host-a', report: true, held: true };

function core(user: number, idle: number): CpuTimes {
  return { user, nice: 0, sys: 0, idle, irq: 0 };
}

function fixtureSampler() {
  const clock = new FakeClock();
  const logger = new RecordingLogger();
  const store = new RecentPoints(clock.elapsed);
  store.setGrant(GRANT);
  const counters = [core(0, 0), core(25, 75), core(50, 150), core(125, 175)];
  let cpuReads = 0;
  let memoryReads = 0;
  const closed: ClosedWindow[] = [];
  const sampler = new UsageSampler({
    cpus: () => {
      const index = Math.min(cpuReads, counters.length - 1);
      cpuReads += 1;
      const counter = counters[index];
      if (counter === undefined) throw new Error('the fixture has no counter');
      return [counter];
    },
    poller: {
      acquire: () => undefined,
      release: () => undefined,
      meanBetween: (_after: number, upTo: number) =>
        upTo <= 2 * FIXTURE.clock.windowMs
          ? { count: 10, mean: FIXTURE.stable.expected.gpuPercent }
          : { count: 10, mean: FIXTURE.step.expected.gpuPercent },
    },
    memory: () => {
      const window = memoryReads;
      memoryReads += 1;
      return Promise.resolve(
        window < 2
          ? { usedBytes: FIXTURE.stable.memoryUsedBytes, totalBytes: FIXTURE.stable.memoryTotalBytes }
          : { usedBytes: FIXTURE.step.memoryUsedBytes, totalBytes: FIXTURE.step.memoryTotalBytes },
      );
    },
    store,
    clock,
    logger,
  });
  sampler.onWindow((window) => closed.push(window));
  return { clock, store, sampler, closed };
}

describe('FM-E02-S02-T03 A1 pinned first-reading fixture replay on the release candidate', () => {
  it('uses the exact pinned fixture digest and vectors 25/30/75 then 75/80/50 in CPU/GPU/memory order', async () => {
    expect(createHash('sha256').update(FIXTURE_BYTES).digest('hex')).toBe(FIXTURE_SHA256);
    expect(FIXTURE.schema).toBe('fm-first-reading-fixture/1');
    expect(FIXTURE.id).toBe('fm-first-reading-v1');
    expect(FIXTURE.stable.expected).toEqual({ cpuPercent: 25, gpuPercent: 30, memoryPercent: 75 });
    expect(FIXTURE.step.expected).toEqual({ cpuPercent: 75, gpuPercent: 80, memoryPercent: 50 });

    const { clock, store, sampler } = fixtureSampler();
    sampler.start();
    expect(clock.now()).toBe(FIXTURE.clock.wallMs);
    const vectors: (number | undefined)[][] = [];
    for (const expected of [FIXTURE.stable.expected, FIXTURE.stable.expected, FIXTURE.step.expected]) {
      await clock.advance(FIXTURE.clock.windowMs);
      const point = store.all().at(-1);
      expect(point).toBeDefined();
      const memoryPercent = Math.round(((point?.memUsed ?? 0) / (point?.memTotal ?? 1)) * 100);
      const vector = [point?.cpuPercent, point?.gpuPercent, memoryPercent];
      expect(vector).toEqual([expected.cpuPercent, expected.gpuPercent, expected.memoryPercent]);
      vectors.push(vector);
    }
    expect(vectors).toEqual([
      [25, 30, 75],
      [25, 30, 75],
      [75, 80, 50],
    ]);
    // A smoothed step would be an intermediate blend, never these exact step values.
    expect(vectors.at(-1)).not.toEqual([50, 55, 62.5]);
    expect(store.all().map((point) => [point.start, point.end, point.at])).toEqual([
      [0, 15_000, FIXTURE.clock.wallMs + 15_000],
      [15_000, 30_000, FIXTURE.clock.wallMs + 30_000],
      [30_000, 45_000, FIXTURE.clock.wallMs + 45_000],
    ]);
    expect(store.all().map((point) => [point.memUsed, point.memTotal])).toEqual([
      [FIXTURE.stable.memoryUsedBytes, FIXTURE.stable.memoryTotalBytes],
      [FIXTURE.stable.memoryUsedBytes, FIXTURE.stable.memoryTotalBytes],
      [FIXTURE.step.memoryUsedBytes, FIXTURE.step.memoryTotalBytes],
    ]);
    sampler.stop();
  });

  it('omits GPU completely below ten valid polls, never fabricating a zero', async () => {
    const clock = new FakeClock();
    const logger = new RecordingLogger();
    const store = new RecentPoints(clock.elapsed);
    store.setGrant(GRANT);
    const counters = [core(0, 0), core(25, 75)];
    let cpuReads = 0;
    const sampler = new UsageSampler({
      cpus: () => {
        const index = Math.min(cpuReads, counters.length - 1);
        cpuReads += 1;
        const counter = counters[index];
        if (counter === undefined) throw new Error('the fixture has no counter');
        return [counter];
      },
      poller: {
        acquire: () => undefined,
        release: () => undefined,
        meanBetween: () => ({ count: FIXTURE.ninePolls.validPolls, mean: FIXTURE.stable.expected.gpuPercent }),
      },
      memory: () =>
        Promise.resolve({ usedBytes: FIXTURE.stable.memoryUsedBytes, totalBytes: FIXTURE.stable.memoryTotalBytes }),
      store,
      clock,
      logger,
    });
    sampler.start();
    await clock.advance(FIXTURE.clock.windowMs);
    const point = store.all().at(-1);
    expect(FIXTURE.ninePolls.validPolls).toBe(9);
    expect(FIXTURE.ninePolls.expectedGpuPercent).toBe('absent');
    expect(point).toBeDefined();
    expect('gpuPercent' in (point ?? {})).toBe(false);
    expect(point?.gpuPercent).not.toBe(0);
    expect(point?.cpuPercent).toBe(25);
    sampler.stop();
  });

  it('rejects a stale point at the 20,000 ms session freshness bound', async () => {
    const readingAt = async (age: number) => {
      const clock = new FakeClock();
      const logger = new RecordingLogger();
      let ticks = 0;
      let memoryReads = 0;
      const usage = new HostUsage({
        ...NO_MEMORY,
        cpus: () => {
          const counters = [core(0, 0), core(25, 75)];
          const index = Math.min(ticks, counters.length - 1);
          ticks += 1;
          const counter = counters[index];
          if (counter === undefined) throw new Error('the fixture has no counter');
          return [counter];
        },
        poller: { acquire: () => undefined, release: () => undefined, meanBetween: () => ({ count: 10, mean: 30 }) },
        memory: () => {
          const index = Math.min(memoryReads, 1);
          memoryReads += 1;
          return Promise.resolve(
            index < 1
              ? { usedBytes: FIXTURE.stable.memoryUsedBytes, totalBytes: FIXTURE.stable.memoryTotalBytes }
              : { usedBytes: FIXTURE.step.memoryUsedBytes, totalBytes: FIXTURE.step.memoryTotalBytes },
          );
        },
        grant: () => Promise.resolve(GRANT),
        clock,
        logger,
      });
      await usage.start();
      clock.lateNext = 30_000;
      await clock.advance(15_000 + age);
      usage.opened('s1', 'owner');
      const reading = await usage.reading('s1');
      usage.stop();
      return reading;
    };
    const fresh = await readingAt(20_000);
    expect(fresh.figures).toMatchObject({ cpuCores: 1, cpuPercent: 25, gpuPercent: 30 });
    expect(fresh.pending).toBe(false);
    const stale = await readingAt(20_001);
    expect(stale.figures).toEqual({});
    expect(stale.pending).toBe(true);
  });

  it('rejects stale points older than 900,000 ms and every point reused across a binding grant change', () => {
    let now = 15_000 + 900_001;
    const store = new RecentPoints(() => now);
    const grant: Grant = { hostId: 'host-a', report: true, held: true };
    store.setGrant(grant);
    const stale: Point = {
      start: 0,
      end: 15_000,
      at: FIXTURE.clock.wallMs + 15_000,
      epoch: store.epoch,
      cpuCores: 1,
      cpuPercent: 25,
      gpuPercent: 30,
      memUsed: FIXTURE.stable.memoryUsedBytes,
      memTotal: FIXTURE.stable.memoryTotalBytes,
    };
    expect(store.insert(stale)).toBe(false);
    expect(store.all()).toEqual([]);

    now = 30_000;
    store.setGrant(grant);
    const point: Point = { ...stale, end: 30_000, at: FIXTURE.clock.wallMs + 30_000, epoch: store.epoch };
    expect(store.insert(point)).toBe(true);
    expect(store.all()).toHaveLength(1);
    // Same host, report and held, but a different binding host: every kept point is dropped and the old point refused.
    expect(store.setGrant({ hostId: 'host-b', report: true, held: true })).toBe(true);
    expect(store.all()).toEqual([]);
    expect(store.insert(point)).toBe(false);
    const current: Point = { ...point, epoch: store.epoch };
    expect(store.insert(current)).toBe(true);
    expect(store.all().map((each) => each.epoch)).toEqual([store.epoch]);
  });
});
