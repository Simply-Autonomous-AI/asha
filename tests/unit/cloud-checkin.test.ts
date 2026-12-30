// The bound daemon's check-in loop (docs/plans/archive/cloud-connect-binding.md; the web plan's R20–R22, R24, R52; A9, A10):
// on a manual schedule and a clock the test moves, against a fake cloud, with the real binding store and secret store
// in a temporary ASHA_HOME. At start and at the interval returned; the exact body; usedInLast24h from the saved
// last-use time across a restart; renewal kept; clock_skew retried once and the schedule kept; unbound and expired
// stop it and keep nothing that could be replayed; failures back off, then 4 hours after a day; an unbound home makes
// no call and arms nothing.

import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { bindingStore, startCloud } from '../../src/daemon/cloud/index.js';
import type { BindingStore } from '../../src/daemon/cloud/binding.js';
import {
  CheckinHardware,
  HostFactsFile,
  HostFactsReader,
  type HostHardware,
} from '../../src/daemon/cloud/host-facts.js';
import { CheckinScheduler, DAY_MS, NO_LONGER_BOUND } from '../../src/daemon/cloud/scheduler.js';
import { newHostKey } from '../../src/daemon/cloud/signature.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { harnessPaths } from '../../src/shared/paths.js';
import { FakeCloud, hangsUntilAborted } from '../helpers/fake-cloud.js';
import { FakeRunner, ManualSchedule, RecordingLogger } from '../helpers/fakes.js';

const START = Date.parse('2026-11-26T12:00:00.000Z');
const CLOUD = 'https://api-beta.simplyautonomous.ai';
const HOST_ID = 'AAAAAAAAAAAAAAAAAAAAAA';
const TOKEN = 'host.token.first';

type SchedulerStore = Pick<
  BindingStore,
  'read' | 'renew' | 'removeIf' | 'writeStatus' | 'readLastUse' | 'writeLastUse'
>;

/** A home bound to the fake cloud (unless `bound` is false), and a scheduler over it, its store's calls overridable. */
async function world(
  options: {
    bound?: boolean;
    lastActivity?: number;
    override?: (store: SchedulerStore) => Partial<SchedulerStore>;
    /** CC5's R27: the relay's sharing switch, where the daemon runs one. */
    sharing?: () => boolean;
    /** host-facts R5: what a check-in of this binding may carry. */
    hardware?: (hostId: string) => Promise<HostHardware | undefined>;
  } = {},
) {
  const home = await mkdtemp(join(tmpdir(), 'asha-cloud-checkin-'));
  const paths = harnessPaths({ ASHA_HOME: home });
  const logger = new RecordingLogger();
  const store = bindingStore(
    paths,
    logger,
    4242,
    () => false,
    () => Promise.resolve(false),
  );
  const cloud = new FakeCloud();
  const key = newHostKey();
  if (options.bound !== false) {
    cloud.knowKey(key.publicKey);
    await store.save(
      {
        cloud: CLOUD,
        hostId: HOST_ID,
        name: 'lab-mac',
        userName: 'testuser2',
        tokenExpiresAt: '2026-12-26T12:00:00.000Z',
        boundAt: '2026-11-26T11:00:00.000Z',
      },
      key.privateKey,
      TOKEN,
    );
  }
  const schedule = new ManualSchedule();
  const clock = { now: START, lastActivity: options.lastActivity ?? START };
  const real: SchedulerStore = {
    read: () => store.read(),
    renew: (h, t, e) => store.renew(h, t, e),
    removeIf: (h) => store.removeIf(h),
    writeStatus: (st) => store.writeStatus(st),
    readLastUse: () => store.readLastUse(),
    writeLastUse: (ms) => store.writeLastUse(ms),
  };
  const used: SchedulerStore = { ...real, ...options.override?.(real) };
  const make = () =>
    new CheckinScheduler({
      store: used,
      client: cloud,
      schedule: schedule.schedule,
      now: () => clock.now,
      logger,
      report: { version: '0.2.7', build: 'build-01', platform: 'darwin arm64' },
      startedAt: clock.now,
      lastActivity: () => clock.lastActivity,
      ...(options.sharing === undefined ? {} : { sharing: options.sharing }),
      ...(options.hardware === undefined ? {} : { hardware: options.hardware }),
    });
  const scheduler = make();
  /** Moves the clock to the next timer and runs it, then waits for that tick. */
  const fire = async (on: CheckinScheduler = scheduler) => {
    const [ms] = schedule.pending();
    if (ms === undefined) throw new Error('no timer armed');
    clock.now += ms;
    schedule.fire();
    await on.idle();
  };
  return { home, paths, logger, store, cloud, key, schedule, clock, scheduler, make, fire };
}

const STATUS = (home: string) =>
  readFile(join(home, 'cloud', 'status.json'), 'utf8').then((t) => JSON.parse(t) as unknown);

describe("the check-in's sharing field (Cloud Connect 5's R27)", () => {
  it('carries sharing as the relay reads it at each check-in, and no such field without a relay', async () => {
    let sharing = true;
    const w = await world({ sharing: () => sharing });
    w.cloud.checkins.push({ kind: 'ok', value: { interval: 14400 } }, { kind: 'ok', value: { interval: 14400 } });
    w.scheduler.start();
    await w.scheduler.idle();
    sharing = false;
    await w.fire();
    expect(w.cloud.calls.map((each) => (each.body as { sharing?: boolean }).sharing)).toEqual([true, false]);
    const bare = await world();
    bare.cloud.checkins.push({ kind: 'ok', value: { interval: 14400 } });
    bare.scheduler.start();
    await bare.scheduler.idle();
    expect(Object.keys(bare.cloud.calls[0]?.body as object)).not.toContain('sharing');
  });
});

// docs/plans/archive/host-facts.md R5, R6 (A4, A5): the machine's description rides a check-in only for a binding whose
// `--login` printed the hardware notice, and a cloud that refuses it gets the plain body at once.
describe("the check-in's hardware (host-facts R5, R6)", () => {
  const HARDWARE: HostHardware = {
    model: 'Mac Studio',
    chip: 'Apple M3 Ultra',
    cpuCores: 32,
    gpuCores: 80,
    memoryBytes: 274_877_906_944,
    diskBytes: 3_996_329_328_640,
    os: 'macOS 26.5.2',
  };
  const SIX = ['build', 'platform', 'state', 'uptime', 'usedInLast24h', 'version'];
  const WITH_HARDWARE = ['build', 'hardware', 'platform', 'state', 'uptime', 'usedInLast24h', 'version'];
  const keys = (call: { body: unknown } | undefined): string[] => Object.keys(call?.body as object).sort(byCodeUnit);

  /** A world whose check-in reads `host-facts.json` in its own home, the reader answering HARDWARE and counted. */
  async function gated() {
    const reads = { count: 0 };
    const box: { hardware?: CheckinHardware } = {};
    const w = await world({ hardware: (hostId) => box.hardware?.of(hostId) ?? Promise.resolve(undefined) });
    const files = new HostFactsFile(w.paths.cloudDir);
    const reader = {
      read: () => {
        reads.count += 1;
        return Promise.resolve(HARDWARE);
      },
    };
    box.hardware = new CheckinHardware(files, reader, w.logger, { elapsed: () => w.clock.now });
    return { ...w, files, reads };
  }

  it('carries hardware, whole, for a binding whose login printed the notice (A4)', async () => {
    const w = await gated();
    await w.files.write({ hostId: HOST_ID, notice: 1, usageText: null });
    w.scheduler.start();
    await w.scheduler.idle();
    expect(keys(w.cloud.calls[0])).toEqual(WITH_HARDWARE);
    expect((w.cloud.calls[0]?.body as { hardware: unknown }).hardware).toEqual(HARDWARE);
  });

  it.each([
    ['no host-facts.json', undefined],
    ['a notice stored for another host id', '{"hostId":"BBBBBBBBBBBBBBBBBBBBBB","notice":1,"usageText":null}'],
    ['a notice that was not shown', `{"hostId":"${HOST_ID}","notice":null,"usageText":3}`],
    ['a corrupt host-facts.json', `{"hostId":"${HOST_ID}","notice":1}`],
  ])('sends exactly the six of today with %s, and reads no hardware (A4)', async (name, text) => {
    const w = await gated();
    if (text !== undefined) {
      await mkdir(w.paths.cloudDir, { recursive: true });
      await writeFile(join(w.paths.cloudDir, 'host-facts.json'), text);
    }
    w.scheduler.start();
    await w.scheduler.idle();
    expect(keys(w.cloud.calls[0])).toEqual(SIX);
    expect(w.reads.count).toBe(0);
    expect(w.logger.events('error')).toEqual(name.startsWith('a corrupt') ? ['cloud.host_facts_corrupt'] : []);
  });

  // A13 (R21): over a fake hour, a daemon with no binding, and a bound one with no host-facts.json, run no command.
  it.each([
    ['unbound', false],
    ['bound with no host-facts.json', true],
  ])('a daemon %s runs none of system_profiler, sw_vers or ioreg over an hour', async (_name, bound) => {
    const runner = new FakeRunner();
    const box: { hardware?: CheckinHardware } = {};
    const w = await world({ bound, hardware: (hostId) => box.hardware?.of(hostId) ?? Promise.resolve(undefined) });
    const reader = new HostFactsReader({
      runner,
      platform: 'darwin',
      cpus: () => 32,
      totalmem: () => 274_877_906_944,
      diskBytes: () => Promise.resolve(3_996_329_328_640),
      logger: w.logger,
      clock: { elapsed: () => w.clock.now },
    });
    box.hardware = new CheckinHardware(new HostFactsFile(w.paths.cloudDir), reader, w.logger, {
      elapsed: () => w.clock.now,
    });
    w.scheduler.start();
    await w.scheduler.idle();
    // An unbound daemon arms nothing, so its hour holds no check-in; a bound one checks in again an hour on.
    expect(w.schedule.pending()).toEqual(bound ? [3_600_000] : []);
    if (bound) await w.fire();
    expect(w.clock.now - START).toBe(bound ? 3_600_000 : 0);
    expect(w.cloud.calls.map(keys)).toEqual(bound ? [SIX, SIX] : []);
    expect(runner.calls).toEqual([]);
    expect(w.logger.events('error')).toEqual([]);
  });

  // FM-E01-S02-T01, R-j: the daemon reads host-facts.json at each check-in, so the CLI's `hardware on` and `off`
  // reach a running daemon with no restart and no message to it.
  it('a notice stored while the daemon runs rides its next check-in, and one withdrawn stops it, with no restart', async () => {
    const w = await gated();
    w.cloud.checkins.push(
      { kind: 'ok', value: { interval: 3600 } },
      { kind: 'ok', value: { interval: 3600 } },
      { kind: 'ok', value: { interval: 3600 } },
      { kind: 'ok', value: { interval: 3600 } },
    );
    w.scheduler.start();
    await w.scheduler.idle();
    await w.files.write({ hostId: HOST_ID, notice: 1, usageText: null });
    await w.fire();
    await w.files.write({ hostId: HOST_ID, notice: null, usageText: null });
    await w.fire();
    await w.files.write({ hostId: HOST_ID, notice: 1, usageText: null });
    await w.fire();
    expect(w.cloud.calls.map(keys)).toEqual([SIX, WITH_HARDWARE, SIX, WITH_HARDWARE]);
    expect(w.reads.count).toBe(2);
    expect(w.logger.events('error')).toEqual([]);
  });

  // FM-E01-S02-T01: after the cloud refuses a check-in that carried hardware, none rides any later check-in of the
  // process, whatever wakes it, and the reader is never asked again.
  it('after a refusal none rides any later check-in of this daemon: three scheduled ones and one brought forward, the reader asked once', async () => {
    const asked = { count: 0 };
    const w = await world({
      hardware: () => {
        asked.count += 1;
        return Promise.resolve(HARDWARE);
      },
    });
    w.cloud.checkins.push(
      { kind: 'refused', status: 400, code: 'invalid' },
      ...Array.from({ length: 5 }, () => ({ kind: 'ok' as const, value: { interval: 3600 } })),
    );
    w.scheduler.start();
    await w.scheduler.idle();
    await w.fire();
    await w.fire();
    await w.fire();
    w.scheduler.checkNow();
    await w.scheduler.idle();
    expect(w.cloud.calls.map(keys)).toEqual([WITH_HARDWARE, SIX, SIX, SIX, SIX, SIX]);
    expect(asked.count).toBe(1);
    expect(w.logger.events('error')).toEqual(['cloud.hardware_refused']);
  });

  it('sends none where the reader read no fact', async () => {
    const w = await world({ hardware: () => Promise.resolve(undefined) });
    w.scheduler.start();
    await w.scheduler.idle();
    expect(keys(w.cloud.calls[0])).toEqual(SIX);
  });

  it('a cloud that answers 400 invalid gets the six at once, logged once, and no hardware again from this daemon (A5)', async () => {
    const asked = { count: 0 };
    const w = await world({
      hardware: () => {
        asked.count += 1;
        return Promise.resolve(HARDWARE);
      },
    });
    w.cloud.checkins.push(
      { kind: 'refused', status: 400, code: 'invalid' },
      { kind: 'ok', value: { interval: 3600 } },
      { kind: 'ok', value: { interval: 3600 } },
    );
    w.scheduler.start();
    await w.scheduler.idle();
    expect(w.cloud.calls.map(keys)).toEqual([WITH_HARDWARE, SIX]);
    expect(w.logger.entries.map((entry) => `${entry.level} ${entry.event}`)).toEqual([
      'error cloud.hardware_refused',
      'info cloud.checkin',
    ]);
    expect(await STATUS(w.home)).toMatchObject({ result: 'ok' });
    // The next scheduled check-in: six keys, and the hardware is not even read.
    await w.fire();
    expect(keys(w.cloud.calls[2])).toEqual(SIX);
    expect(asked.count).toBe(1);
    expect(w.logger.events('error')).toEqual(['cloud.hardware_refused']);
  });

  it('a clock_skew answering the resend is retried without hardware too: one tick, three calls, one refusal logged', async () => {
    const w = await world({ hardware: () => Promise.resolve(HARDWARE) });
    w.cloud.checkins.push(
      { kind: 'refused', status: 400, code: 'invalid' },
      { kind: 'clock_skew', serverTime: START + 600_000 },
      { kind: 'ok', value: { interval: 3600 } },
    );
    w.scheduler.start();
    await w.scheduler.idle();
    expect(w.cloud.calls.map(keys)).toEqual([WITH_HARDWARE, SIX, SIX]);
    expect(w.logger.events('error')).toEqual(['cloud.hardware_refused']);
    expect(await STATUS(w.home)).toMatchObject({ result: 'ok' });
  });

  it('a 400 invalid of a check-in that carried no hardware is a failed check-in as before, sent once', async () => {
    const w = await world();
    w.cloud.checkins.push({ kind: 'refused', status: 400, code: 'invalid' });
    w.scheduler.start();
    await w.scheduler.idle();
    expect(w.cloud.routes()).toEqual(['checkin']);
    expect(w.logger.events('error')).toEqual(['cloud.checkin_failed']);
  });

  it('another refusal of a check-in that carried hardware is not taken for the hardware: failed, not resent', async () => {
    const w = await world({ hardware: () => Promise.resolve(HARDWARE) });
    w.cloud.checkins.push({ kind: 'refused', status: 403, code: 'invalid' }, { kind: 'ok', value: { interval: 3600 } });
    w.scheduler.start();
    await w.scheduler.idle();
    expect(w.cloud.routes()).toEqual(['checkin']);
    expect(w.logger.events('error')).toEqual(['cloud.checkin_failed']);
    await w.fire();
    expect(keys(w.cloud.calls[1])).toEqual(WITH_HARDWARE);
  });
});

describe('a bound daemon checks in (R20, R22)', () => {
  it('at once at start, signed, with exactly the six fields; then at the interval returned', async () => {
    const w = await world();
    w.cloud.checkins.push({ kind: 'ok', value: { interval: 14400 } });
    w.scheduler.start();
    await w.scheduler.idle();
    expect(w.cloud.calls).toEqual([
      {
        route: 'checkin',
        cloud: CLOUD,
        token: TOKEN,
        timestamp: String(START / 1000),
        signed: true,
        body: {
          version: '0.2.7',
          build: 'build-01',
          uptime: 0,
          platform: 'darwin arm64',
          state: 'idle',
          usedInLast24h: true,
        },
      },
    ]);
    // The cloud said 14,400 s: the next check-in is that far off, with no random delay.
    expect(w.schedule.pending()).toEqual([14_400_000]);
    expect(await STATUS(w.home)).toEqual({
      hostId: HOST_ID,
      at: '2026-11-26T12:00:00.000Z',
      result: 'ok',
      nextAt: '2026-11-26T16:00:00.000Z',
    });
    await w.fire();
    expect(w.cloud.routes()).toEqual(['checkin', 'checkin']);
    expect((w.cloud.calls[1]?.body as { uptime: number }).uptime).toBe(14_400);
    expect(w.schedule.pending()).toEqual([3_600_000]);
    expect(w.logger.events()).toEqual(['cloud.checkin', 'cloud.checkin']);
  });

  it('keeps a renewed token and its expiry, and signs the next check-in with it', async () => {
    const w = await world();
    w.cloud.checkins.push({
      kind: 'ok',
      value: { interval: 3600, renewal: { token: 'host.token.second', expiresAt: '2026-12-27T12:00:00.000Z' } },
    });
    w.scheduler.start();
    await w.scheduler.idle();
    const host = await w.store.read();
    expect([host?.token, host?.binding.tokenExpiresAt]).toEqual(['host.token.second', '2026-12-27T12:00:00.000Z']);
    expect(w.logger.entries[0]?.fields).toEqual({ interval: 3600, renewed: true });
    await w.fire();
    expect(w.cloud.calls[1]?.token).toBe('host.token.second');
  });

  it('reads the binding again before each check-in: one removed from disk stops the loop, no call made', async () => {
    const w = await world();
    w.scheduler.start();
    await w.scheduler.idle();
    await w.store.remove();
    await w.fire();
    expect(w.cloud.routes()).toEqual(['checkin']);
    expect(w.schedule.pending()).toEqual([]);
  });
});

describe('usedInLast24h follows the saved last-use time, across a restart (R22, A10)', () => {
  it('is true from a last-use within a day though the daemon itself has been idle, and false past a day', async () => {
    // The daemon's own last activity two days back; the last-use saved by an earlier daemon, 23 hours back.
    const w = await world({ lastActivity: START - 2 * DAY_MS });
    await w.store.writeLastUse(START - 23 * 3_600_000);
    w.scheduler.start();
    await w.scheduler.idle();
    expect((w.cloud.calls[0]?.body as { usedInLast24h: boolean }).usedInLast24h).toBe(true);
    // An hour on, that last-use is 24 hours old: false.
    await w.fire();
    expect((w.cloud.calls[1]?.body as { usedInLast24h: boolean }).usedInLast24h).toBe(false);
    await w.scheduler.stop();
    // A restart: the daemon's own activity now is saved, and the next daemon reads it.
    w.clock.lastActivity = w.clock.now;
    const again = w.make();
    again.start();
    await again.idle();
    expect((w.cloud.calls[2]?.body as { usedInLast24h: boolean }).usedInLast24h).toBe(true);
    await again.stop();
    expect(await w.store.readLastUse()).toBe(w.clock.now);
  });
});

describe('a corrupt last-use file never stops the check-ins (D326 F4)', () => {
  it('is read as no saved time, logged once as cloud.last_use_unreadable, the check-in sent and the file rewritten', async () => {
    const w = await world({ lastActivity: START - 5_000 });
    await writeFile(join(w.home, 'cloud', 'last-use'), 'soon\n');
    w.cloud.checkins.push({ kind: 'ok', value: { interval: 3600 } }, { kind: 'ok', value: { interval: 3600 } });
    w.scheduler.start();
    await w.scheduler.idle();
    await w.fire();
    expect([
      w.cloud.calls.map((each) => (each.body as { usedInLast24h: boolean }).usedInLast24h),
      await readFile(join(w.home, 'cloud', 'last-use'), 'utf8'),
      w.logger.events(),
      w.logger.entries.find((e) => e.event === 'cloud.last_use_unreadable')?.fields,
      w.schedule.pending(),
    ]).toEqual([
      [true, true],
      `${new Date(START - 5_000).toISOString()}\n`,
      ['cloud.last_use_unreadable', 'cloud.checkin', 'cloud.checkin'],
      { file: join(w.home, 'cloud', 'last-use'), detail: 'it does not hold a time; read as no saved time' },
      [3_600_000],
    ]);
  });
});

describe('the answers that end the binding (R24, R46; D-0010)', () => {
  it.each(['unbound', 'expired'] as const)(
    '%s: stops checking in, removes the key, token and binding, logs it once, and leaves the status for --cloud status',
    async (code) => {
      const w = await world();
      w.cloud.checkins.push({ kind: 'refused', status: 401, code });
      w.scheduler.start();
      await w.scheduler.idle();
      expect(w.schedule.pending()).toEqual([]);
      expect(await w.store.read()).toBeUndefined();
      expect(await readdir(join(w.home, 'secrets'))).not.toContain('cloud.json');
      expect(w.logger.entries).toEqual([
        { level: 'warn', event: 'cloud.unbound', fields: { reason: code, message: NO_LONGER_BOUND } },
      ]);
      expect(await STATUS(w.home)).toEqual({ hostId: HOST_ID, at: '2026-11-26T12:00:00.000Z', result: code });
    },
  );

  it('a 401 bad_signature is a failure, not an unbinding: logged, retried, the binding kept', async () => {
    const w = await world();
    w.cloud.checkins.push({ kind: 'refused', status: 401, code: 'bad_signature' });
    w.scheduler.start();
    await w.scheduler.idle();
    expect(w.schedule.pending()).toEqual([60_000]);
    expect((await w.store.read())?.token).toBe(TOKEN);
    expect(w.logger.events('error')).toEqual(['cloud.checkin_failed']);
  });
});

describe('clock_skew (R52)', () => {
  it('learns the cloud’s clock, sends once more at once, says the minutes, and keeps the schedule', async () => {
    const w = await world();
    // The cloud is 12 minutes ahead.
    w.cloud.checkins.push({ kind: 'clock_skew', serverTime: START + 720_000 });
    w.scheduler.start();
    await w.scheduler.idle();
    expect(w.cloud.calls.map((c) => [c.route, c.timestamp, c.signed])).toEqual([
      ['checkin', String(START / 1000), true],
      ['checkin', String((START + 720_000) / 1000), true],
    ]);
    expect(w.logger.entries[0]).toEqual({
      level: 'warn',
      event: 'cloud.clock_skew',
      fields: { minutes: 12, message: "This machine's clock is 12 minutes off. Set the clock and it will connect." },
    });
    expect(w.schedule.pending()).toEqual([3_600_000]);
    // The offset is kept: the next check-in is stamped at the cloud's time at once.
    await w.fire();
    expect(w.cloud.calls[2]?.timestamp).toBe(String((START + 3_600_000 + 720_000) / 1000));
  });

  it('a second clock_skew in a row is recorded for --cloud status and retried later, never stopping', async () => {
    const w = await world();
    w.cloud.checkins.push({ kind: 'clock_skew', serverTime: START + 720_000 });
    w.cloud.checkins.push({ kind: 'clock_skew', serverTime: START + 1_440_000 });
    w.scheduler.start();
    await w.scheduler.idle();
    expect(w.schedule.pending()).toEqual([60_000]);
    expect(await STATUS(w.home)).toEqual({
      hostId: HOST_ID,
      at: '2026-11-26T12:00:00.000Z',
      result: 'clock_skew',
      skewMinutes: 24,
      nextAt: '2026-11-26T12:01:00.000Z',
    });
  });
});

describe('failures back off, never a tight loop (R20)', () => {
  it('60 s, doubling, capped at the interval; after a day without an answer, every 4 hours; each logged', async () => {
    const w = await world();
    const unreachable = { kind: 'unreachable', detail: 'no answer within 30 s' } as const;
    for (let i = 0; i < 40; i += 1) w.cloud.checkins.push(unreachable);
    w.scheduler.start();
    await w.scheduler.idle();
    const delays: number[] = [];
    for (let i = 0; i < 30; i += 1) {
      delays.push(...w.schedule.pending());
      await w.fire();
    }
    // 60 s … 3,600 s (the interval's ceiling), then 3,600 s until a day has passed since the start, then 4 hours.
    expect(delays.slice(0, 8)).toEqual([60_000, 120_000, 240_000, 480_000, 960_000, 1_920_000, 3_600_000, 3_600_000]);
    const sum = (n: number) => delays.slice(0, n).reduce((a, b) => a + b, 0);
    const firstLong = delays.indexOf(14_400_000);
    expect(sum(firstLong)).toBeGreaterThanOrEqual(DAY_MS);
    expect(sum(firstLong - 1)).toBeLessThan(DAY_MS);
    expect(delays.slice(firstLong)).toEqual(Array<number>(delays.length - firstLong).fill(14_400_000));
    expect(w.logger.entries[0]).toEqual({
      level: 'error',
      event: 'cloud.checkin_failed',
      fields: {
        error: new Error('cannot reach the SimplyAutonomous.AI cloud: no answer within 30 s'),
        retryInMs: 60_000,
      },
    });
    expect(w.logger.events('error')).toHaveLength(31);
  });

  it('an answer resets the backoff', async () => {
    const w = await world();
    w.cloud.checkins.push({ kind: 'unavailable', status: 502 }, { kind: 'unavailable', status: 502 });
    w.scheduler.start();
    await w.scheduler.idle();
    await w.fire();
    expect(w.schedule.pending()).toEqual([120_000]);
    await w.fire();
    expect(w.schedule.pending()).toEqual([3_600_000]);
  });
});

describe('an unbound daemon (R21)', () => {
  it('makes no call, arms no timer, and writes nothing, at start or at stop', async () => {
    const w = await world({ bound: false });
    w.scheduler.start();
    await w.scheduler.idle();
    // Before the stop, which would cancel one.
    expect(w.schedule.pending()).toEqual([]);
    await w.scheduler.stop();
    expect([w.cloud.calls, w.schedule.pending(), w.logger.entries]).toEqual([[], [], []]);
    await expect(stat(join(w.home, 'cloud'))).rejects.toThrow('ENOENT');
  });
});

describe('a failure inside a tick backs off and is recorded (quality 1, 3)', () => {
  it('an unreadable binding: cloud.binding_unreadable, retried after 60 s, no call made', async () => {
    const w = await world({ bound: false });
    await mkdir(w.paths.cloudDir, { recursive: true });
    await writeFile(w.paths.cloudBindingFile, 'not JSON');
    w.scheduler.start();
    await w.scheduler.idle();
    expect([w.cloud.calls, w.schedule.pending(), w.logger.events('error')]).toEqual([
      [],
      [60_000],
      ['cloud.binding_unreadable'],
    ]);
  });

  const lastUseUnreadable = new Error('last-use: EACCES');
  const lockHeld = new Error('cloud.lock is held by live process 9');
  it.each([
    [
      'the last-use time cannot be read',
      (real: SchedulerStore): Partial<SchedulerStore> => ({
        readLastUse: () => Promise.reject(lastUseUnreadable),
        renew: real.renew,
      }),
      [] as string[],
      lastUseUnreadable,
    ],
    [
      'the renewal cannot be stored',
      (): Partial<SchedulerStore> => ({
        renew: () => Promise.reject(lockHeld),
      }),
      ['checkin'],
      lockHeld,
    ],
  ])(
    '%s: cloud.checkin_failed, a 60 s then 120 s backoff, and a failed status',
    async (_what, override, calls, thrown) => {
      const w = await world({ override });
      const renewal = { token: 'host.token.second', expiresAt: '2026-12-27T12:00:00.000Z' };
      w.cloud.checkins.push(
        { kind: 'ok', value: { interval: 3600, renewal } },
        { kind: 'ok', value: { interval: 3600, renewal } },
      );
      w.scheduler.start();
      await w.scheduler.idle();
      expect(w.cloud.routes()).toEqual(calls);
      expect(w.schedule.pending()).toEqual([60_000]);
      const last = w.logger.entries.at(-1);
      expect(last).toEqual({
        level: 'error',
        event: 'cloud.checkin_failed',
        fields: { error: thrown, retryInMs: 60_000 },
      });
      // The very error the store threw, not one with the same message.
      expect(last?.fields['error']).toBe(thrown);
      expect(await STATUS(w.home)).toEqual({
        hostId: HOST_ID,
        at: '2026-11-26T12:00:00.000Z',
        result: 'failed',
        detail: "the check-in stopped on an unexpected error; the daemon's log has it (cloud.checkin_failed)",
        nextAt: '2026-11-26T12:01:00.000Z',
      });
      await w.fire();
      expect(w.schedule.pending()).toEqual([120_000]);
    },
  );

  it('a status that cannot be written: cloud.status_failed, and the loop goes on at the interval', async () => {
    const w = await world({
      override: () => ({ writeStatus: () => Promise.reject(new Error('status.json: ENOSPC')) }),
    });
    w.scheduler.start();
    await w.scheduler.idle();
    expect(w.logger.events()).toEqual(['cloud.checkin', 'cloud.status_failed']);
    expect(w.schedule.pending()).toEqual([3_600_000]);
  });

  it('a renewal for a binding changed since the check-in began is not kept, and says so', async () => {
    const w = await world();
    w.cloud.checkins.push(async () => {
      // A --login beside the daemon binds this home again while the check-in is in flight.
      const now = await w.store.read();
      if (now === undefined) throw new Error('the binding was not there');
      await w.store.save(
        { ...now.binding, hostId: 'BBBBBBBBBBBBBBBBBBBBBB' },
        now.key.privateKey,
        'host.token.rebound',
      );
      return {
        kind: 'ok',
        value: { interval: 3600, renewal: { token: 'host.token.second', expiresAt: '2026-12-27T12:00:00.000Z' } },
      };
    });
    w.scheduler.start();
    await w.scheduler.idle();
    expect(w.logger.entries[0]?.fields).toEqual({ interval: 3600, renewed: false });
    expect((await w.store.read())?.token).toBe('host.token.rebound');
  });
});

describe('the usage sampler with the daemon (FM-E02-S01-T02 R2, A1)', () => {
  it('startCloud starts and stops the sampler with no relay and no binding, and the wired daemon path does the same', async () => {
    const w = await world({ bound: false });
    const calls = { started: 0, stopped: 0 };
    const usage = {
      start: () => {
        calls.started += 1;
        return Promise.resolve();
      },
      stop: () => {
        calls.stopped += 1;
      },
      grantChanged: () => Promise.resolve(),
    };
    const cloud = startCloud({
      paths: w.paths,
      logger: w.logger,
      pid: 4242,
      isAlive: () => false,
      insideGitTree: () => Promise.resolve(false),
      version: '0.2.7',
      build: 'build-01',
      lastActivity: () => START,
      usage,
    });
    await Promise.resolve();
    expect(calls.started).toBe(1);
    expect(w.cloud.calls).toEqual([]);
    await cloud.stop();
    expect(calls.stopped).toBe(1);
    // The daemon composition starts its own HostUsage through the same helper, before the relay's own start.
    const source = readFileSync(join(import.meta.dirname, '..', '..', 'src', 'daemon', 'cloud', 'index.ts'), 'utf8');
    expect(source).toContain('startUsage(made.usage, props.logger);');
    await rm(w.home, { recursive: true, force: true });
  });
});

describe('the stop', () => {
  it('a daemon whose stop was requested before the check-in started starts none (compose.ts’s box)', async () => {
    const w = await world();
    const fetch = vi.spyOn(globalThis, 'fetch');
    try {
      const checkin = startCloud({
        paths: w.paths,
        logger: w.logger,
        pid: 4242,
        isAlive: () => false,
        insideGitTree: () => Promise.resolve(false),
        version: '0.2.7',
        build: 'build-01',
        lastActivity: () => START,
        stopping: () => true,
      });
      await checkin.stop();
      expect([fetch.mock.calls, w.logger.entries]).toEqual([[], []]);
      await expect(stat(join(w.home, 'cloud', 'last-use'))).rejects.toThrow('ENOENT');
    } finally {
      fetch.mockRestore();
    }
  });

  it('abandons a check-in in flight: it settles, arms nothing and writes no status', async () => {
    const w = await world();
    w.cloud.checkins.push(hangsUntilAborted());
    w.scheduler.start();
    await w.scheduler.stop();
    expect([w.cloud.routes(), w.schedule.pending(), w.logger.events()]).toEqual([['checkin'], [], []]);
    await expect(stat(join(w.home, 'cloud', 'status.json'))).rejects.toThrow('ENOENT');
  });

  it('a last-use time that cannot be saved at the stop: cloud.last_use_failed, and the stop still completes', async () => {
    let failing = false;
    const w = await world({
      override: (real) => ({
        writeLastUse: (ms) => (failing ? Promise.reject(new Error('last-use: EROFS')) : real.writeLastUse(ms)),
      }),
    });
    w.scheduler.start();
    await w.scheduler.idle();
    failing = true;
    w.clock.lastActivity = START + 5_000;
    await w.scheduler.stop();
    expect(w.logger.events('error')).toEqual(['cloud.last_use_failed']);
  });

  it('cancels the next check-in and saves the last-use time', async () => {
    const w = await world();
    w.scheduler.start();
    await w.scheduler.idle();
    w.clock.lastActivity = START + 5_000;
    await w.scheduler.stop();
    expect(w.schedule.pending()).toEqual([]);
    expect(await w.store.readLastUse()).toBe(START + 5_000);
    await rm(w.home, { recursive: true, force: true });
  });
});
