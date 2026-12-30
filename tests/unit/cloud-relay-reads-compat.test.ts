// What a page's `reads` brings, and what a page that names none of it is sent (plan server, "Fleet Readings, Settings And
// Memory", R7, R9, R29, R30; A27): the roles of each name, the take rule, the sample a session's frame carries on a fake
// clock and what the writer makes of it. A page that names nothing, or only `others`, is sent the keys it was sent before.

import { afterEach, describe, expect, it } from 'vitest';

import { byCodeUnit } from '../../src/shared/order.js';
import { HostUsage, type CpuTimes } from '../../src/daemon/cloud/host-usage.js';
import type { Grant } from '../../src/daemon/cloud/recent-points.js';
import { writeHostFrame, type HostFrame, type Sample } from '../../src/daemon/cloud/relay-frames.js';
import { loggedFields } from '../../src/daemon/cloud/relay-sessions.js';
import {
  mayShareTake,
  Observations,
  readsOf,
  READ_NAMES,
  sessionSample,
  type Reads,
} from '../../src/daemon/cloud/session-telemetry.js';
import { FakeClock } from '../helpers/fake-clock.js';
import { NO_MEMORY } from '../helpers/fake-memory.js';
import { RecordingLogger } from '../helpers/fakes.js';

const BASE: Sample = {
  cpuLoad: 1.5,
  memUsed: 1,
  memTotal: 2,
  diskFree: 1_000,
  agents: 3,
  models: ['m'],
  loaded: [],
  others: [],
};
const FIGURES = { cpuCores: 1, cpuPercent: 25, gpuPercent: 42 };
const SIX = ['cpuLoad', 'memUsed', 'memTotal', 'diskFree', 'agents', 'models'];
/** The keys a harness sent a page before the fleet readings: the six and `loaded`, with the usage figures where read. */
const TODAY = [...SIX, 'loaded', ...Object.keys(FIGURES)].sort(byCodeUnit);

const OWNER_GRANT: Grant = { hostId: 'host-a', report: true, held: true };
const TEXT_4_GRANT: Grant = { hostId: 'host-a', report: true, held: false };

function core(user: number, sys: number, idle: number): CpuTimes {
  return { user, nice: 0, sys, idle, irq: 0 };
}

interface World {
  readonly clock: FakeClock;
  readonly usage: HostUsage;
  readonly logger: RecordingLogger;
  /** What the doubles were asked: the poller's holds and mean ranges, and how many memory and grant reads were made. */
  readonly calls: { acquired: number; released: number; asked: [number, number][]; memory: number; grant: number };
}

/** The worlds a test made: each is checked after it, whatever the test asserted, to have logged nothing. */
const worlds: World[] = [];

afterEach(() => {
  for (const each of worlds.splice(0)) expect(each.logger.entries).toEqual([]);
});

/** One HostUsage on a fake clock closing a window every 15 s with CPU 25%, GPU 42 and memory 6 of 8 bytes. */
function world(grant: Grant): World {
  const clock = new FakeClock();
  const logger = new RecordingLogger();
  const calls: World['calls'] = { acquired: 0, released: 0, asked: [], memory: 0, grant: 0 };
  let ticks = 0;
  const usage = new HostUsage({
    ...NO_MEMORY,
    cpus: () => {
      ticks += 1;
      return [core(ticks, 0, 3 * ticks)];
    },
    poller: {
      acquire: () => {
        calls.acquired += 1;
      },
      release: () => {
        calls.released += 1;
      },
      meanBetween: (after, upTo) => {
        calls.asked.push([after, upTo]);
        return { count: 15, mean: 42 };
      },
    },
    memory: () => {
      calls.memory += 1;
      return Promise.resolve({ usedBytes: 6, totalBytes: 8 });
    },
    grant: () => {
      calls.grant += 1;
      return Promise.resolve(grant);
    },
    clock,
    logger,
  });
  const made = { clock, usage, logger, calls };
  worlds.push(made);
  return made;
}

/** The frame the session `sid` is sent now: its sample as the session's page takes it, as the relay's writer writes it. */
async function frameOf(
  w: World,
  sid: string,
  reads: Reads,
  role: 'owner' | 'operator',
  observations = new Observations(),
): Promise<Record<string, unknown>> {
  const reading = await w.usage.reading(sid);
  const point = w.usage.recent().find((each) => each.start === reading.start);
  const at = observations.at(String(reading.start), point?.at ?? w.clock.now());
  const sample = sessionSample({
    role,
    reads,
    base: BASE,
    reading,
    ...(point === undefined ? {} : { point }),
    at,
    now: w.clock.now(),
    nextCloseIn: 15_000 - (w.clock.elapsed() % 15_000),
  });
  return JSON.parse(writeHostFrame({ kind: 'telemetry', sample }).toString('utf8')) as Record<string, unknown>;
}

const keysOf = (frame: Record<string, unknown>): string[] =>
  Object.keys(frame)
    .filter((key) => key !== 'k')
    .sort(byCodeUnit);

describe('the usage the frames are built from, as its doubles saw it (R2, R5)', () => {
  it('holds the poller once, asks each window’s mean once, reads memory once a window and the grant at the start, each close and each reading', async () => {
    const w = world(OWNER_GRANT);
    await w.usage.start();
    await w.clock.advance(30_000);
    expect(w.calls).toEqual({
      acquired: 1,
      released: 0,
      asked: [
        [0, 15_000],
        [15_000, 30_000],
      ],
      memory: 2,
      grant: 3,
    });
    w.usage.opened('s1', 'owner');
    await w.usage.reading('s1');
    expect(w.calls.grant).toBe(4);
    w.usage.stop();
    expect(w.calls.released).toBe(1);
  });
});

describe('the names a page may bring and the roles that may have them (R7, R15, R20, R25)', () => {
  it('knows six names: others from before and the five of the plan', () => {
    expect(READ_NAMES).toEqual(['others', 'window', 'recent', 'pressure', 'programs', 'settings']);
  });

  it('gives an owner all six and an operator others, window and pressure', () => {
    const all = [...READ_NAMES];
    expect([...readsOf(all, 'owner')]).toEqual(all);
    expect([...readsOf(all, 'operator')]).toEqual(['others', 'window', 'pressure']);
  });

  it.each(['recent', 'programs', 'settings'])('refuses an operator %s', (name) => {
    expect(readsOf([name], 'operator').size).toBe(0);
    expect([...readsOf([name], 'owner')]).toEqual([name]);
  });

  it('allows an operator pressure and keeps recent, programs and settings to the owner', () => {
    expect([...readsOf(['pressure'], 'operator')]).toEqual(['pressure']);
    expect([...readsOf(['pressure'], 'owner')]).toEqual(['pressure']);
  });

  it('ignores a name it does not know, whatever the role, and names given twice count once', () => {
    expect(readsOf(['zzunknown', 'Others', 'win'], 'owner').size).toBe(0);
    expect([...readsOf(['window', 'zzunknown', 'window'], 'owner')]).toEqual(['window']);
    expect(readsOf([], 'owner').size).toBe(0);
  });
});

describe('the take a session may share (R7)', () => {
  it('shares any take under text 5, and under text 3 or 4 only one begun at or after the open', () => {
    expect(mayShareTake(true, 0, 1_000)).toBe(true);
    expect(mayShareTake(false, 999, 1_000)).toBe(false);
    expect(mayShareTake(false, 1_000, 1_000)).toBe(true);
    expect(mayShareTake(false, 1_001, 1_000)).toBe(true);
  });
});

describe('the keys of a frame by what its page named (R29, A27)', () => {
  it('is today’s keys for a page that named nothing, with no `others`, `at`, `age`, `next` or `pending`', async () => {
    const w = world(OWNER_GRANT);
    await w.usage.start();
    await w.clock.advance(41_000);
    w.usage.opened('s1', 'owner');
    const frame = await frameOf(w, 's1', readsOf([], 'owner'), 'owner');
    expect(keysOf(frame)).toEqual(TODAY);
    expect(frame).toEqual({ k: 'telemetry', ...BASE, others: undefined, memUsed: 6, memTotal: 8, ...FIGURES });
  });

  it('adds `others` alone for a page that named others only', async () => {
    const w = world(OWNER_GRANT);
    await w.usage.start();
    await w.clock.advance(41_000);
    w.usage.opened('s1', 'owner');
    const frame = await frameOf(w, 's1', readsOf(['others'], 'owner'), 'owner');
    expect(keysOf(frame)).toEqual([...TODAY, 'others'].sort(byCodeUnit));
  });

  it('adds at, age and next for an owner page that named all six, and none of the pressure keys yet', async () => {
    const w = world(OWNER_GRANT);
    await w.usage.start();
    await w.clock.advance(41_000);
    w.usage.opened('s1', 'owner');
    const frame = await frameOf(w, 's1', readsOf([...READ_NAMES], 'owner'), 'owner');
    expect(keysOf(frame)).toEqual([...TODAY, 'others', 'at', 'age', 'next'].sort(byCodeUnit));
    // The window closed at 30,000 ms: at is the wall clock then, 11 s old at 41,000 and 4 s from the next close.
    expect(frame['at']).toBe(1_700_000_030_000);
    expect(frame['age']).toBe(11_000);
    expect(frame['next']).toBe(4_000);
    expect(frame['memUsed']).toBe(6);
  });

  it('is the same for a host given an unknown name as for a page that named nothing', async () => {
    const w = world(OWNER_GRANT);
    await w.usage.start();
    await w.clock.advance(41_000);
    w.usage.opened('s1', 'owner');
    const unknown = await frameOf(w, 's1', readsOf(['zzunknown', 'zz'], 'owner'), 'owner');
    expect(unknown).toEqual(await frameOf(w, 's1', readsOf([], 'owner'), 'owner'));
  });

  it('gives an operator who named all six only others, window and pressure’s keys', async () => {
    const w = world(OWNER_GRANT);
    await w.usage.start();
    await w.clock.advance(41_000);
    w.usage.opened('s1', 'operator');
    expect(keysOf(await frameOf(w, 's1', readsOf([...READ_NAMES], 'operator'), 'operator'))).toEqual(
      [...TODAY.filter((key) => !Object.keys(FIGURES).includes(key)), 'others', 'pending', 'at', 'age', 'next'].sort(
        byCodeUnit,
      ),
    );
  });
});

describe('the figures of an older page under text 4 (R30, A27)', () => {
  it('is none until the first window begun after its open closes, then one every 15 s, and never `pending`', async () => {
    const w = world(TEXT_4_GRANT);
    await w.usage.start();
    await w.clock.advance(30_001);
    w.usage.opened('s1', 'owner');
    const reads = readsOf([], 'owner');
    const at = async (ms: number): Promise<string[]> => {
      await w.clock.advance(ms);
      return keysOf(await frameOf(w, 's1', reads, 'owner'));
    };
    const SANS = TODAY.filter((key) => !Object.keys(FIGURES).includes(key));
    expect(keysOf(await frameOf(w, 's1', reads, 'owner'))).toEqual(SANS);
    // The window begun at 30,000 closes at 45,000 and began before the open: no figure.
    expect(await at(14_999)).toEqual(SANS);
    expect(await at(14_999)).toEqual(SANS);
    // The first begun after the open began at 45,000 and closes at 60,000, 29,999 ms after it.
    expect(await at(1)).toEqual(TODAY);
    expect(await at(15_000)).toEqual(TODAY);
  });

  it('is told pending, as a page that named window, for as long', async () => {
    const w = world(TEXT_4_GRANT);
    await w.usage.start();
    await w.clock.advance(30_001);
    w.usage.opened('s1', 'owner');
    const reads = readsOf(['window'], 'owner');
    expect((await frameOf(w, 's1', reads, 'owner'))['pending']).toBe(true);
    await w.clock.advance(30_000);
    const after = await frameOf(w, 's1', reads, 'owner');
    expect(after['pending']).toBeUndefined();
    expect(after['cpuPercent']).toBe(25);
  });

  it('is sent no `pending` without window: a page that did not name it never has the key', async () => {
    const w = world(TEXT_4_GRANT);
    await w.usage.start();
    await w.clock.advance(30_001);
    w.usage.opened('s1', 'owner');
    const frame = await frameOf(w, 's1', readsOf(['others'], 'owner'), 'owner');
    expect(frame['pending']).toBeUndefined();
    expect('pending' in frame).toBe(false);
  });
});

describe('the switches frame of a page that named nothing (R29, A27)', () => {
  it('is byte for byte the frame it was: the ten flags and channels, in this order, and no settings key', () => {
    const switches = {
      live: true,
      telemetry: true,
      sharing: true,
      files: false,
      apps: true,
      inference: false,
      thumbs: true,
      manage: false,
      s3put: false,
      reuse: true,
      channels: 'on',
    } as const;
    expect(writeHostFrame({ kind: 'switches', switches }).toString('utf8')).toBe(
      '{"k":"switches","live":true,"telemetry":true,"sharing":true,"files":false,"apps":true,"inference":false,"thumbs":true,"manage":false,"s3put":false,"reuse":true,"channels":"on"}',
    );
  });
});

describe('the window keys (R9, A8)', () => {
  const reading = { figures: FIGURES, start: 0, pending: false };
  const input = {
    role: 'owner' as const,
    reads: readsOf(['window'], 'owner'),
    base: BASE,
    reading,
    at: 1_700_000_000_000,
    now: 1_700_000_000_000,
    nextCloseIn: 7_000,
  };

  it('gives at, age and next, and the window’s memory in place of the base sample’s', () => {
    const point = { start: 0, end: 15_000, at: 1_700_000_000_000, epoch: 1, memUsed: 6, memTotal: 8 };
    expect(sessionSample({ ...input, point })).toEqual({
      cpuLoad: 1.5,
      memUsed: 6,
      memTotal: 8,
      diskFree: 1_000,
      agents: 3,
      models: ['m'],
      loaded: [],
      ...FIGURES,
      at: 1_700_000_000_000,
      age: 0,
      next: 7_000,
    });
  });

  /** The sample of `input`'s page, whose every key is known: the base without `others`, the figures and the window's keys. */
  const expected = (extra: Partial<Sample>, figures: object = FIGURES): Sample => ({
    cpuLoad: 1.5,
    memUsed: 1,
    memTotal: 2,
    diskFree: 1_000,
    agents: 3,
    models: ['m'],
    loaded: [],
    ...figures,
    at: 1_700_000_000_000,
    age: 0,
    next: 7_000,
    ...extra,
  });

  it('keeps the base memory where the window read none, and where it read only one of the two', () => {
    const none = { start: 0, end: 15_000, at: 1_700_000_000_000, epoch: 1 };
    expect(sessionSample({ ...input, point: none })).toEqual(expected({}));
    expect(sessionSample({ ...input, point: { ...none, memUsed: 6 } })).toEqual(expected({}));
    expect(sessionSample({ ...input, point: { ...none, memTotal: 8 } })).toEqual(expected({}));
  });

  it('clamps age to 0 to 20,000 and next to 0 to 15,000', () => {
    const at = (now: number, nextCloseIn: number): Sample => sessionSample({ ...input, now, nextCloseIn });
    expect(at(1_700_000_020_000, 0)).toEqual(expected({ age: 20_000, next: 0 }));
    expect(at(1_700_000_020_001, 15_000)).toEqual(expected({ age: 20_000, next: 15_000 }));
    expect(at(1_699_999_990_000, 15_001)).toEqual(expected({ age: 0, next: 15_000 }));
    expect(at(1_700_000_000_000, -5_000)).toEqual(expected({ next: 0 }));
  });

  it('gives no window key to a page that did not name window, even where a figure is pending', () => {
    const pending = { figures: {}, pending: true };
    const sample = sessionSample({ ...input, reads: readsOf(['others'], 'owner'), reading: pending });
    expect(sample).toEqual({ ...BASE });
  });

  it('says pending only where the reading says it', () => {
    expect(sessionSample({ ...input, reading: { figures: {}, pending: true } })).toEqual(
      expected({ pending: true }, {}),
    );
    expect(sessionSample(input)).toEqual(expected({}));
  });
});

describe('the fields a sent frame is logged with (R27)', () => {
  it('logs programs as their count alone, and the name nowhere', () => {
    const sample: Sample = {
      ...BASE,
      programs: [
        ['zzmarkerprog', 9],
        ['node', 4],
      ],
    };
    const logged = loggedFields({ kind: 'telemetry', sample });
    expect(logged).toEqual({ ...BASE, programs: 2 });
    expect(JSON.stringify(logged)).not.toContain('zzmarkerprog');
  });

  it('logs an empty programs as 0 and an absent one not at all', () => {
    expect(loggedFields({ kind: 'telemetry', sample: { ...BASE, programs: [] } })).toEqual({ ...BASE, programs: 0 });
    expect(loggedFields({ kind: 'telemetry', sample: BASE })).toEqual(BASE);
  });

  it('logs no frame of a kind outside its list', () => {
    const none: HostFrame = { kind: 'heartbeat_ack' };
    expect(loggedFields(none)).toBeUndefined();
  });
});

describe('the observation time (R9)', () => {
  it('is the wall clock, then one above the last where the clock steps back 60 s, and a timer later it is the wall again', () => {
    const observations = new Observations();
    expect(observations.at('w1', 1_700_000_000_000)).toBe(1_700_000_000_000);
    expect(observations.at('w2', 1_699_999_940_000)).toBe(1_700_000_000_001);
    expect(observations.at('w3', 1_699_999_955_000)).toBe(1_700_000_000_002);
    expect(observations.at('w4', 1_700_000_100_000)).toBe(1_700_000_100_000);
  });

  it('gives one observation asked for again the at it had, once only', () => {
    const observations = new Observations();
    const first = observations.at('w1', 1_700_000_000_000);
    expect(observations.at('w1', 1_700_000_005_000)).toBe(first);
    expect(observations.at('w2', 1_700_000_000_000)).toBe(first + 1);
  });
});
