// The meter (docs/plans/archive/extension-modules.md R18a, R18b, R36; A18): src/daemon/modules/meter.ts on a fake clock, its
// file written through an injected writer that keeps every version.

import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { enableRefusal, Meter, parseMetering, reportedUnits, utcPeriod } from '../../src/daemon/modules/index.js';
import { present } from '../../src/shared/assert-present.js';
import { parseModuleManifest } from '../../src/shared/modules.js';
import { RecordingLogger } from '../helpers/fakes.js';
import { cloudToolManifest, providerManifest, toolModuleManifest } from '../helpers/modules.js';

const CAPS = { conversation: 1, day: 2, month: 5 };

async function meter(start = '2026-10-01T12:00:00Z') {
  const dir = await mkdtemp(join(tmpdir(), 'asha-meter-'));
  const file = join(dir, 'metering.json');
  const clock = { at: new Date(start) };
  const logger = new RecordingLogger();
  const writes: string[] = [];
  const make = () =>
    new Meter({
      file,
      logger,
      now: () => clock.at,
      write: async (path, content) => {
        writes.push(content);
        await writeFile(path, content, { mode: 0o600 });
      },
    });
  return { file, clock, logger, writes, make };
}

/** metering.json holding fixture_search alone, as its parsed JSON: the caps, and the day's and the month's spend. */
function holding(caps: typeof CAPS, day: readonly [string, number], month: readonly [string, number]) {
  return {
    modules: {
      fixture_search: { caps, day: { date: day[0], usd: day[1] }, month: { month: month[0], usd: month[1] } },
    },
  };
}

/** Every version the meter wrote, parsed. */
const versions = (writes: readonly string[]): unknown[] => writes.map((content) => JSON.parse(content) as unknown);

/** A reserve's answer when it reserved `usd` for fixture_search in `conversation`, on `day` of `month`. */
function reserved(conversation: string, usd: number, day: string, month: string) {
  return { ok: true, reservation: { module: 'fixture_search', conversation, usd, day, month } };
}

/** The warn line of a reservation of fixture_search refused at `cap`. */
function exceeded(cap: 'conversation' | 'day' | 'month', limit: number, spent: number, reservation: number) {
  return {
    level: 'warn',
    event: 'budget.exceeded',
    fields: { module: 'fixture_search', cap, limit, spent, reservation },
  };
}

/**
 * Runs `body` with the process's local zone set to `zone`, restoring it after: Node re-reads `TZ` when it is assigned.
 * Each caller first asserts a local date that shows the zone took effect.
 */
async function inZone(zone: string, body: () => void | Promise<void>): Promise<void> {
  const before = process.env['TZ'];
  process.env['TZ'] = zone;
  try {
    await body();
  } finally {
    if (before === undefined) Reflect.deleteProperty(process.env, 'TZ');
    else process.env['TZ'] = before;
  }
}

describe('utcPeriod', () => {
  it('is the UTC day and month, whatever the local zone: in one 14 hours ahead of UTC and in one 7 hours behind', async () => {
    const lastOfOctober = new Date('2026-10-31T23:59:59.999Z');
    const firstOfNovember = new Date('2026-11-01T00:00:00.000Z');
    const offset = lastOfOctober.getTimezoneOffset();
    await inZone('Pacific/Kiritimati', () => {
      // UTC+14: October's last UTC instant is already 1 November there.
      expect([lastOfOctober.getMonth(), lastOfOctober.getDate()]).toEqual([10, 1]);
      expect(utcPeriod(lastOfOctober)).toEqual({ day: '2026-10-31', month: '2026-10' });
      expect(utcPeriod(firstOfNovember)).toEqual({ day: '2026-11-01', month: '2026-11' });
    });
    await inZone('America/Los_Angeles', () => {
      // UTC−7 (PDT): November's first UTC instant is still 31 October there.
      expect([firstOfNovember.getMonth(), firstOfNovember.getDate()]).toEqual([9, 31]);
      expect(utcPeriod(lastOfOctober)).toEqual({ day: '2026-10-31', month: '2026-10' });
      expect(utcPeriod(firstOfNovember)).toEqual({ day: '2026-11-01', month: '2026-11' });
    });
    expect(lastOfOctober.getTimezoneOffset()).toBe(offset);
  });
});

describe('enableRefusal (R18b, R36)', () => {
  const metered = parseModuleManifest(
    cloudToolManifest({
      cost: {
        model: 'metered',
        perCall: { unit: 'credit', units: 1, unitUsd: 0.008, url: 'https://x.example/p', read: '2026-09-27' },
        approved: { by: 'the owner', date: '2026-09-27', capUsd: 25 },
      },
    }),
    'm',
    'fixture_search',
  );
  it('refuses a module not installed, one not metered, and a cap above capUsd; accepts caps at capUsd', () => {
    expect(enableRefusal(undefined, CAPS)).toEqual({ reason: 'not_installed', detail: 'no such module is installed' });
    expect(enableRefusal(parseModuleManifest(toolModuleManifest(), 'm', 'fixture_tool'), CAPS)).toEqual({
      reason: 'not_metered',
      detail: "module fixture_tool's cost model is free: there is nothing to enable",
    });
    expect(enableRefusal(metered, { conversation: 1, day: 26, month: 25.01 })).toEqual({
      reason: 'over_cap',
      detail: "day=26, month=25.01 over module fixture_search's approved cap of 25 USD",
    });
    expect(enableRefusal(metered, { conversation: 25, day: 25, month: 25 })).toBeUndefined();
  });

  it('refuses over_cap a metered module whose manifest records no approved cap (cost.approved, R18a), whatever the caps', () => {
    const unapproved = parseModuleManifest(
      cloudToolManifest({
        cost: {
          model: 'metered',
          perCall: { unit: 'credit', units: 1, unitUsd: 0.008, url: 'https://x.example/p', read: '2026-09-27' },
        },
      }),
      'm',
      'fixture_search',
    );
    for (const caps of [CAPS, { conversation: 0, day: 0, month: 0 }])
      expect(enableRefusal(unapproved, caps)).toEqual({
        reason: 'over_cap',
        detail: 'module fixture_search has no approved cap (cost.approved) in its manifest',
      });
  });

  it('refuses over_cap a cap past the most the meter holds, 9007199.25474099 USD, though its approved cap is higher (the cleanup review R1-DESIGN-013)', () => {
    const lavish = parseModuleManifest(
      cloudToolManifest({
        cost: {
          model: 'metered',
          perCall: { unit: 'credit', units: 1, unitUsd: 0.008, url: 'https://x.example/p', read: '2026-09-27' },
          approved: { by: 'the owner', date: '2026-09-27', capUsd: 1e8 },
        },
      }),
      'm',
      'fixture_search',
    );
    expect(enableRefusal(lavish, { conversation: 1, day: 9_007_199.25474099, month: 1e7 })).toEqual({
      reason: 'over_cap',
      detail: 'month=10000000 past the most the meter holds, 9007199.25474099 USD',
    });
    expect(
      enableRefusal(lavish, { conversation: 1, day: 9_007_199.25474099, month: 9_007_199.25474099 }),
    ).toBeUndefined();
  });
});

describe('Meter (R18b)', () => {
  it('is disabled before an opt-in: reserve answers not_enabled and writes nothing', async () => {
    const m = await meter();
    const meterNow = m.make();
    await meterNow.load(['fixture_search']);
    expect(meterNow.state('fixture_search')).toBe('disabled');
    expect(await meterNow.reserve('fixture_search', 'c1', 0.01)).toEqual({ ok: false, reason: 'not_enabled' });
    expect(m.writes).toEqual([]);
    expect(m.logger.entries).toEqual([]);
  });

  it('rejects a load of a metering.json that exists and cannot be read (here a directory), logging and writing nothing: only an absent file is no module enabled', async () => {
    const m = await meter();
    await mkdir(m.file);
    const meterNow = m.make();
    const failure: unknown = await meterNow.load(['fixture_search']).then(
      () => 'loaded',
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    const { message, code, syscall } = failure as NodeJS.ErrnoException;
    expect({ message, code, syscall }).toEqual({
      message: 'EISDIR: illegal operation on a directory, read',
      code: 'EISDIR',
      syscall: 'read',
    });
    expect(m.writes).toEqual([]);
    expect(m.logger.entries).toEqual([]);
  });

  it('reserves under each cap and refuses budget_exceeded at each, naming the cap, logging each refusal and writing each reservation alone', async () => {
    const m = await meter();
    const meterNow = m.make();
    await meterNow.enable('fixture_search', CAPS);
    expect(await meterNow.reserve('fixture_search', 'c1', 0.6)).toEqual(reserved('c1', 0.6, '2026-10-01', '2026-10'));
    // The conversation cap (1): 0.6 + 0.6 passes it.
    expect(await meterNow.reserve('fixture_search', 'c1', 0.6)).toEqual({
      ok: false,
      reason: 'budget_exceeded',
      cap: 'conversation',
      limit: 1,
      spent: 0.6,
    });
    // Exactly at the cap is allowed.
    expect(await meterNow.reserve('fixture_search', 'c1', 0.4)).toEqual(reserved('c1', 0.4, '2026-10-01', '2026-10'));
    expect(await meterNow.reserve('fixture_search', 'c2', 1)).toEqual(reserved('c2', 1, '2026-10-01', '2026-10'));
    // The day cap (2): 2 spent.
    expect(await meterNow.reserve('fixture_search', 'c3', 0.01)).toEqual({
      ok: false,
      reason: 'budget_exceeded',
      cap: 'day',
      limit: 2,
      spent: 2,
    });
    m.clock.at = new Date('2026-10-02T00:00:00Z');
    expect(await meterNow.reserve('fixture_search', 'c3', 1)).toEqual(reserved('c3', 1, '2026-10-02', '2026-10'));
    expect(await meterNow.reserve('fixture_search', 'c4', 1)).toEqual(reserved('c4', 1, '2026-10-02', '2026-10'));
    m.clock.at = new Date('2026-10-03T00:00:00Z');
    expect(await meterNow.reserve('fixture_search', 'c5', 0.5)).toEqual(reserved('c5', 0.5, '2026-10-03', '2026-10'));
    // The month cap (5): 4.5 spent this month.
    expect(await meterNow.reserve('fixture_search', 'c6', 0.6)).toEqual({
      ok: false,
      reason: 'budget_exceeded',
      cap: 'month',
      limit: 5,
      spent: 4.5,
    });
    expect(m.logger.entries).toEqual([
      exceeded('conversation', 1, 0.6, 0.6),
      exceeded('day', 2, 2, 0.01),
      exceeded('month', 5, 4.5, 0.6),
    ]);
    // The opt-in, then one version per reservation made; none for a refused one.
    expect(versions(m.writes)).toEqual([
      holding(CAPS, ['2026-10-01', 0], ['2026-10', 0]),
      holding(CAPS, ['2026-10-01', 0.6], ['2026-10', 0.6]),
      holding(CAPS, ['2026-10-01', 1], ['2026-10', 1]),
      holding(CAPS, ['2026-10-01', 2], ['2026-10', 2]),
      holding(CAPS, ['2026-10-02', 1], ['2026-10', 3]),
      holding(CAPS, ['2026-10-02', 2], ['2026-10', 4]),
      holding(CAPS, ['2026-10-03', 0.5], ['2026-10', 4.5]),
    ]);
  });

  it('of two concurrent reservations that together pass the day cap, runs one and refuses the other', async () => {
    const m = await meter();
    const meterNow = m.make();
    const caps = { conversation: 5, day: 1, month: 5 };
    await meterNow.enable('fixture_search', caps);
    const outcomes = await Promise.all([
      meterNow.reserve('fixture_search', 'c1', 0.7),
      meterNow.reserve('fixture_search', 'c2', 0.7),
    ]);
    expect(outcomes).toEqual([
      reserved('c1', 0.7, '2026-10-01', '2026-10'),
      { ok: false, reason: 'budget_exceeded', cap: 'day', limit: 1, spent: 0.7 },
    ]);
    expect(m.logger.entries).toEqual([exceeded('day', 1, 0.7, 0.7)]);
    expect(versions(m.writes)).toEqual([
      holding(caps, ['2026-10-01', 0], ['2026-10', 0]),
      holding(caps, ['2026-10-01', 0.7], ['2026-10', 0.7]),
    ]);
  });

  it('writes its file one version at a time, in order, so a slow first write never lands over a later one (review B-25)', async () => {
    const m = await meter();
    // Each write is held until the test releases it, so the first is as slow as the test makes it. Each records the
    // number of versions that had landed when it was asked.
    const asked: { readonly version: unknown; readonly landedBefore: number }[] = [];
    const landed: unknown[] = [];
    const held: (() => void)[] = [];
    let wake: (() => void) | undefined;
    const askedAt = (n: number) =>
      new Promise<void>((resolve) => {
        const check = () => {
          if (asked.length < n) wake = check;
          else resolve();
        };
        check();
      });
    const release = () => {
      present(held.shift(), 'a held write')();
    };
    const slowFirst = new Meter({
      file: m.file,
      logger: m.logger,
      now: () => m.clock.at,
      write: (_path, content) => {
        const version = JSON.parse(content) as unknown;
        asked.push({ version, landedBefore: landed.length });
        const done = new Promise<void>((resolve) => {
          held.push(() => {
            landed.push(version);
            resolve();
          });
        });
        wake?.();
        return done;
      },
    });
    const enabled = slowFirst.enable('fixture_search', CAPS);
    await askedAt(1);
    release();
    await enabled;
    const reservations = Promise.all([
      slowFirst.reserve('fixture_search', 'c1', 0.1),
      slowFirst.reserve('fixture_search', 'c2', 0.2),
      slowFirst.reserve('fixture_search', 'c3', 0.3),
    ]);
    await askedAt(2);
    // The first reservation's write is held: the two after it have asked for nothing.
    expect(asked).toHaveLength(2);
    release();
    await askedAt(3);
    expect(asked).toHaveLength(3);
    release();
    await askedAt(4);
    expect(asked).toHaveLength(4);
    release();
    expect(await reservations).toEqual([
      reserved('c1', 0.1, '2026-10-01', '2026-10'),
      reserved('c2', 0.2, '2026-10-01', '2026-10'),
      reserved('c3', 0.3, '2026-10-01', '2026-10'),
    ]);
    // Each asked only once every version before it had landed, and they landed in the order they were made.
    expect(asked).toEqual([
      { version: holding(CAPS, ['2026-10-01', 0], ['2026-10', 0]), landedBefore: 0 },
      { version: holding(CAPS, ['2026-10-01', 0.1], ['2026-10', 0.1]), landedBefore: 1 },
      { version: holding(CAPS, ['2026-10-01', 0.3], ['2026-10', 0.3]), landedBefore: 2 },
      { version: holding(CAPS, ['2026-10-01', 0.6], ['2026-10', 0.6]), landedBefore: 3 },
    ]);
    expect(landed).toEqual(asked.map((a) => a.version));
    expect(m.logger.entries).toEqual([]);
  });

  it('logs budget.overrun when a settled usage takes a period past its cap (review B-25)', async () => {
    const m = await meter();
    const meterNow = m.make();
    await meterNow.enable('fixture_search', CAPS);
    const r = await meterNow.reserve('fixture_search', 'c1', 0.5);
    expect(r).toEqual(reserved('c1', 0.5, '2026-10-01', '2026-10'));
    if (!r.ok) throw new Error('reserved');
    await meterNow.settle(r.reservation, 2.5);
    expect(m.logger.entries).toEqual([
      {
        level: 'warn',
        event: 'budget.overrun',
        fields: { module: 'fixture_search', cap: 'conversation', limit: 1, spent: 2.5, reserved: 0.5, charged: 2.5 },
      },
      {
        level: 'warn',
        event: 'budget.overrun',
        fields: { module: 'fixture_search', cap: 'day', limit: 2, spent: 2.5, reserved: 0.5, charged: 2.5 },
      },
    ]);
    expect(versions(m.writes)).toEqual([
      holding(CAPS, ['2026-10-01', 0], ['2026-10', 0]),
      holding(CAPS, ['2026-10-01', 0.5], ['2026-10', 0.5]),
      holding(CAPS, ['2026-10-01', 2.5], ['2026-10', 2.5]),
    ]);
  });

  it('settles a reservation to the usage, or keeps it whole, writing nothing for a settle that changes nothing', async () => {
    const m = await meter();
    const meterNow = m.make();
    await meterNow.enable('fixture_search', CAPS);
    const r1 = await meterNow.reserve('fixture_search', 'c1', 0.5);
    expect(r1).toEqual(reserved('c1', 0.5, '2026-10-01', '2026-10'));
    if (!r1.ok) throw new Error('reserved');
    await meterNow.settle(r1.reservation, 0.1);
    expect(meterNow.status('fixture_search')).toEqual({ day: 0.1, dayCap: 2, month: 0.1, monthCap: 5 });
    const r2 = await meterNow.reserve('fixture_search', 'c1', 0.5);
    expect(r2).toEqual(reserved('c1', 0.5, '2026-10-01', '2026-10'));
    if (!r2.ok) throw new Error('reserved');
    await meterNow.settle(r2.reservation, 'full');
    expect(meterNow.status('fixture_search')).toEqual({ day: 0.6, dayCap: 2, month: 0.6, monthCap: 5 });
    // The conversation's spend is 0.6, so 0.5 more passes its cap of 1.
    expect(await meterNow.reserve('fixture_search', 'c1', 0.5)).toEqual({
      ok: false,
      reason: 'budget_exceeded',
      cap: 'conversation',
      limit: 1,
      spent: 0.6,
    });
    expect(m.logger.entries).toEqual([exceeded('conversation', 1, 0.6, 0.5)]);
    // The opt-in, the first reservation, its settle to 0.1, the second reservation; the full settle changed nothing.
    expect(versions(m.writes)).toEqual([
      holding(CAPS, ['2026-10-01', 0], ['2026-10', 0]),
      holding(CAPS, ['2026-10-01', 0.5], ['2026-10', 0.5]),
      holding(CAPS, ['2026-10-01', 0.1], ['2026-10', 0.1]),
      holding(CAPS, ['2026-10-01', 0.6], ['2026-10', 0.6]),
    ]);
  });

  it('a settle of a module the meter does not hold is a defect: it throws', async () => {
    const m = await meter();
    await expect(
      m.make().settle({ module: 'x', conversation: 'c', usd: 1, day: '2026-10-01', month: '2026-10' }, 0),
    ).rejects.toThrow('settle: module x holds no spend in the meter');
  });

  it("keeps the day's and the month's spend across a restart, and starts each conversation's at 0", async () => {
    const m = await meter();
    const first = m.make();
    await first.enable('fixture_search', CAPS);
    expect(await first.reserve('fixture_search', 'c1', 1)).toEqual(reserved('c1', 1, '2026-10-01', '2026-10'));
    const second = m.make();
    await second.load(['fixture_search']);
    expect(second.status('fixture_search')).toEqual({ day: 1, dayCap: 2, month: 1, monthCap: 5 });
    expect(await second.reserve('fixture_search', 'c1', 1)).toEqual(reserved('c1', 1, '2026-10-01', '2026-10'));
    expect(versions(m.writes)).toEqual([
      holding(CAPS, ['2026-10-01', 0], ['2026-10', 0]),
      holding(CAPS, ['2026-10-01', 1], ['2026-10', 1]),
      holding(CAPS, ['2026-10-01', 2], ['2026-10', 2]),
    ]);
    expect(m.logger.entries).toEqual([]);
  });

  it.each([
    { zone: 'Pacific/Kiritimati', localMonth: 10 },
    { zone: 'America/Los_Angeles', localMonth: 9 },
  ])(
    "rolls the month over at 00:00 UTC, in $zone too, where October's last UTC second and November's first fall in one local month",
    async ({ zone, localMonth }) => {
      await inZone(zone, async () => {
        const before = new Date('2026-10-31T23:59:59Z');
        const after = new Date('2026-11-01T00:00:00Z');
        expect([before.getMonth(), after.getMonth()]).toEqual([localMonth, localMonth]);
        const m = await meter('2026-10-31T23:59:59Z');
        const meterNow = m.make();
        await meterNow.enable('fixture_search', CAPS);
        expect(await meterNow.reserve('fixture_search', 'c1', 1)).toEqual(reserved('c1', 1, '2026-10-31', '2026-10'));
        expect(meterNow.status('fixture_search')).toEqual({ day: 1, dayCap: 2, month: 1, monthCap: 5 });
        m.clock.at = after;
        expect(meterNow.status('fixture_search')).toEqual({ day: 0, dayCap: 2, month: 0, monthCap: 5 });
        expect(await meterNow.reserve('fixture_search', 'c2', 0.25)).toEqual(
          reserved('c2', 0.25, '2026-11-01', '2026-11'),
        );
        expect(JSON.parse(await readFile(m.file, 'utf8'))).toEqual(
          holding(CAPS, ['2026-11-01', 0.25], ['2026-11', 0.25]),
        );
        expect(versions(m.writes)).toEqual([
          holding(CAPS, ['2026-10-31', 0], ['2026-10', 0]),
          holding(CAPS, ['2026-10-31', 1], ['2026-10', 1]),
          holding(CAPS, ['2026-11-01', 0.25], ['2026-11', 0.25]),
        ]);
        expect(m.logger.entries).toEqual([]);
      });
    },
  );

  it("keeps exactly R18b's keys in metering.json after a day in three conversations: no conversation id", async () => {
    const m = await meter();
    const meterNow = m.make();
    await meterNow.enable('fixture_search', { conversation: 1, day: 5, month: 5 });
    for (const conversation of ['CANARY-CONVERSATION-1', 'c2', 'c3'])
      await meterNow.reserve('fixture_search', conversation, 0.1);
    const text = await readFile(m.file, 'utf8');
    expect(text).toBe(
      '{"modules":{"fixture_search":{"caps":{"conversation":1,"day":5,"month":5},"day":{"date":"2026-10-01","usd":0.3},"month":{"month":"2026-10","usd":0.3}}}}\n',
    );
    expect(parseMetering(text)).toEqual(
      new Map([
        [
          'fixture_search',
          {
            caps: { conversation: 1, day: 5, month: 5 },
            day: { date: '2026-10-01', usd: 0.3 },
            month: { month: '2026-10', usd: 0.3 },
          },
        ],
      ]),
    );
    expect(m.logger.entries).toEqual([]);
  });

  it('refuses every metered call budget_meter_unavailable on a file that does not parse, logging budget.meter_failed, never resetting it', async () => {
    const m = await meter();
    await writeFile(m.file, '{"modules": {"fixture_search": {"caps": "oops"}}}');
    const meterNow = m.make();
    await meterNow.load(['fixture_search']);
    expect(meterNow.state('fixture_search')).toBe('unavailable');
    expect(await meterNow.reserve('fixture_search', 'c1', 0.01)).toEqual({
      ok: false,
      reason: 'budget_meter_unavailable',
    });
    await expect(meterNow.enable('fixture_search', CAPS)).rejects.toThrow(
      new Error(`${m.file} does not parse: repair or remove it before enabling a module`),
    );
    expect(m.logger.entries).toEqual([
      {
        level: 'error',
        event: 'budget.meter_failed',
        fields: {
          modules: ['fixture_search'],
          file: m.file,
          error: new Error(
            `${m.file} does not parse as the meter's file: every metered call is refused until it is repaired or removed`,
          ),
        },
      },
      {
        level: 'error',
        event: 'budget.meter_failed',
        fields: { module: 'fixture_search', error: new Error(`${m.file} does not parse: the call is refused`) },
      },
    ]);
    expect(await readFile(m.file, 'utf8')).toBe('{"modules": {"fixture_search": {"caps": "oops"}}}');
    expect(m.writes).toEqual([]);
  });

  it('parseMetering refuses an extra key anywhere, a level that is not an object, a negative, non-finite or non-number usd or cap, a bad date or month, and a bad id', () => {
    const good = {
      modules: { m: { caps: CAPS, day: { date: '2026-10-01', usd: 0 }, month: { month: '2026-10', usd: 0 } } },
    };
    expect(parseMetering(JSON.stringify(good))).toEqual(
      new Map([
        [
          'm',
          {
            caps: { conversation: 1, day: 2, month: 5 },
            day: { date: '2026-10-01', usd: 0 },
            month: { month: '2026-10', usd: 0 },
          },
        ],
      ]),
    );
    const entry = good.modules.m;
    const withEntry = (changed: Record<string, unknown>) => ({ modules: { m: { ...entry, ...changed } } });
    for (const bad of [
      // An extra key at each of the five levels.
      { ...good, extra: 1 },
      withEntry({ conversation: { c1: 1 } }),
      withEntry({ caps: { ...CAPS, year: 60 } }),
      withEntry({ day: { ...entry.day, conversation: 'c1' } }),
      withEntry({ month: { ...entry.month, conversation: 'c1' } }),
      // A level that is not an object.
      null,
      { modules: null },
      { modules: [] },
      { modules: { m: null } },
      withEntry({ caps: null }),
      withEntry({ day: null }),
      withEntry({ month: null }),
      // A usd or a cap that is not an amount the meter holds.
      withEntry({ day: { date: '2026-10-01', usd: -1 } }),
      withEntry({ month: { month: '2026-10', usd: -0.5 } }),
      withEntry({ caps: { ...CAPS, conversation: '1' } }),
      withEntry({ caps: { ...CAPS, day: -2 } }),
      withEntry({ caps: { ...CAPS, month: '5' } }),
      // A bad date or month: the wrong shape, or not a string, even one that reads as the right text.
      withEntry({ day: { date: '2026-1-01', usd: 0 } }),
      withEntry({ day: { date: ['2026-10-01'], usd: 0 } }),
      withEntry({ month: { month: '2026/10', usd: 0 } }),
      withEntry({ month: { month: ['2026-10'], usd: 0 } }),
      // A bad id.
      { modules: { 'Bad-Id': entry } },
    ]) {
      expect(parseMetering(JSON.stringify(bad))).toBeUndefined();
    }
    // JSON's text can hold a number no double does, which JSON.stringify never writes: 1e999 parses as Infinity.
    expect(JSON.parse('1e999')).toBe(Infinity);
    for (const text of [
      '{"modules":{"m":{"caps":{"conversation":1,"day":2,"month":5},"day":{"date":"2026-10-01","usd":1e999},"month":{"month":"2026-10","usd":0}}}}',
      '{"modules":{"m":{"caps":{"conversation":1,"day":2,"month":5},"day":{"date":"2026-10-01","usd":0},"month":{"month":"2026-10","usd":1e999}}}}',
      '{"modules":{"m":{"caps":{"conversation":1,"day":2,"month":1e999},"day":{"date":"2026-10-01","usd":0},"month":{"month":"2026-10","usd":0}}}}',
      'not json',
    ]) {
      expect(parseMetering(text)).toBeUndefined();
    }
  });

  it('parseMetering refuses a spend or a cap past the most the meter holds, 9007199.25474099 USD, and takes one at it (the cleanup review R1-DESIGN-013)', () => {
    const at = 9_007_199.25474099;
    const entry = (caps: typeof CAPS, usd: number) =>
      JSON.stringify({
        modules: { m: { caps, day: { date: '2026-10-01', usd }, month: { month: '2026-10', usd } } },
      });
    expect(parseMetering(entry({ conversation: at, day: at, month: at }, at))).toEqual(
      new Map([
        [
          'm',
          {
            caps: { conversation: at, day: at, month: at },
            day: { date: '2026-10-01', usd: at },
            month: { month: '2026-10', usd: at },
          },
        ],
      ]),
    );
    expect(parseMetering(entry(CAPS, 9_007_199.254741))).toBeUndefined();
    expect(parseMetering(entry({ ...CAPS, month: 1e7 }, 0))).toBeUndefined();
  });

  it('refuses, throwing before it changes or writes anything, a charge that is not a finite number of USD from 0 to 9007199.25474099, and settles one at that most (the cleanup review R1-DESIGN-013)', async () => {
    const m = await meter();
    const meterNow = m.make();
    await meterNow.enable('fixture_search', CAPS);
    const r = await meterNow.reserve('fixture_search', 'c1', 0.5);
    if (!r.ok) throw new Error('reserved');
    const written = [...m.writes];
    for (const usd of [Infinity, Number.NaN, -1, 9_007_199.254741, 1e300]) {
      await expect(meterNow.settle(r.reservation, usd)).rejects.toThrow(
        new Error(
          `settle: ${String(usd)} USD is not an amount the meter holds, a finite number of USD from 0 to 9007199.25474099`,
        ),
      );
    }
    expect(m.writes).toEqual(written);
    expect(meterNow.status('fixture_search')).toEqual({ day: 0.5, dayCap: 2, month: 0.5, monthCap: 5 });
    await meterNow.settle(r.reservation, 9_007_199.25474099);
    expect(meterNow.status('fixture_search')).toEqual({
      day: 9_007_199.25474099,
      dayCap: 2,
      month: 9_007_199.25474099,
      monthCap: 5,
    });
    // What it wrote, its own load takes back.
    const again = m.make();
    await again.load(['fixture_search']);
    expect(again.state('fixture_search')).toBe('enabled');
    expect(again.status('fixture_search')).toEqual({
      day: 9_007_199.25474099,
      dayCap: 2,
      month: 9_007_199.25474099,
      monthCap: 5,
    });
  });

  it('keeps the reservation whole, logged budget.meter_failed, for a settle that would take a total past 9007199.25474099 USD, changing and writing nothing else (the cleanup review R1-DESIGN-013)', async () => {
    const m = await meter();
    const meterNow = m.make();
    await meterNow.enable('fixture_search', CAPS);
    const r1 = await meterNow.reserve('fixture_search', 'c1', 0.5);
    const r2 = await meterNow.reserve('fixture_search', 'c2', 0.5);
    if (!r1.ok || !r2.ok) throw new Error('reserved');
    await meterNow.settle(r1.reservation, 9_000_000);
    const written = [...m.writes];
    const logged = m.logger.entries.length;
    await meterNow.settle(r2.reservation, 9_000_000);
    expect(m.logger.entries.slice(logged)).toEqual([
      {
        level: 'error',
        event: 'budget.meter_failed',
        fields: {
          module: 'fixture_search',
          reserved: 0.5,
          charged: 9_000_000,
          error: new Error(
            "charging 9000000 USD would take module fixture_search's spend past 9007199.25474099 USD, the most the meter holds: charged its reservation instead",
          ),
        },
      },
    ]);
    expect(m.writes).toEqual(written);
    expect(meterNow.status('fixture_search')).toEqual({ day: 9_000_000.5, dayCap: 2, month: 9_000_000.5, monthCap: 5 });
    const again = m.make();
    await again.load(['fixture_search']);
    expect(again.state('fixture_search')).toBe('enabled');
    expect(again.status('fixture_search')).toEqual({ day: 9_000_000.5, dayCap: 2, month: 9_000_000.5, monthCap: 5 });
  });

  it('refuses, throwing, a reservation that is not a number of at least 0, and budget_exceeded one past every cap — Infinity, 1e300 (the cleanup review R1-DESIGN-013)', async () => {
    const m = await meter();
    const meterNow = m.make();
    await meterNow.enable('fixture_search', CAPS);
    const written = [...m.writes];
    for (const usd of [Number.NaN, -1, -Infinity]) {
      await expect(meterNow.reserve('fixture_search', 'c1', usd)).rejects.toThrow(
        new Error(`reserve: ${String(usd)} USD is not a number of USD of at least 0`),
      );
    }
    for (const usd of [Infinity, 1e300])
      expect(await meterNow.reserve('fixture_search', 'c1', usd)).toEqual({
        ok: false,
        reason: 'budget_exceeded',
        cap: 'conversation',
        limit: 1,
        spent: 0,
      });
    expect(m.writes).toEqual(written);
    expect(m.logger.entries).toEqual([exceeded('conversation', 1, 0, Infinity), exceeded('conversation', 1, 0, 1e300)]);
    expect(meterNow.status('fixture_search')).toEqual({ day: 0, dayCap: 2, month: 0, monthCap: 5 });
  });

  it('refuses, throwing before it writes anything, a cap that is not a finite number of USD from 0 to 9007199.25474099 (the cleanup review R1-DESIGN-013)', async () => {
    const m = await meter();
    const meterNow = m.make();
    for (const day of [Number.NaN, -1, Infinity, 1e7]) {
      await expect(meterNow.enable('fixture_search', { ...CAPS, day })).rejects.toThrow(
        new Error(
          `enable: day=${String(day)} is not an amount the meter holds, a finite number of USD from 0 to 9007199.25474099`,
        ),
      );
    }
    expect(m.writes).toEqual([]);
    expect(meterNow.state('fixture_search')).toBe('disabled');
  });
});

describe("a provider's reservation", () => {
  it('a ModelProvider manifest is metered with an approved cap', () => {
    expect(parseModuleManifest(providerManifest(), 'm', 'fixture_provider').cost).toEqual({
      model: 'metered',
      approved: { by: 'the owner', date: '2026-09-27', capUsd: 25 },
    });
  });
});

describe("reportedUnits: a tool module's usage (R18b, R34)", () => {
  it('is failed for a failed call, none with no usage, bad for anything but {units} a finite number of at least 0, else units × unitUsd', () => {
    expect(reportedUnits({ ok: false, reason: 'timeout', detail: 'slow' }, 0.01)).toEqual({ kind: 'failed' });
    expect(reportedUnits({ ok: true, result: 'x' }, 0.01)).toEqual({ kind: 'none' });
    for (const usage of [{ units: Infinity }, { units: Number.NaN }, { units: -1 }, { units: '2' }, {}, null, 5])
      expect(reportedUnits({ ok: true, result: 'x', usage }, 0.01)).toEqual({
        kind: 'bad',
        expected: '{units}, a finite number of at least 0',
      });
    // A unit need not be whole: a manifest's own perCall.units is any positive number.
    expect(reportedUnits({ ok: true, result: 'x', usage: { units: 2.5 } }, 0.01)).toEqual({
      kind: 'charge',
      usd: 0.025,
      what: '2.5 units',
    });
  });
});
