// The bounded store of recent resource points (docs/plans/server.md fleet-readings R4 and R5; A3 and A4's store half):
// at most 60 kept, one under text 4, none without a report, a point more than 900,000 ms old gone, every grant change
// dropping the kept points and the epoch refusing an earlier one, and no file-system import.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  capacityFor,
  POINT_AGE_MOST_MS,
  POINTS_MOST,
  RecentPoints,
  type Grant,
  type Point,
} from '../../src/daemon/cloud/recent-points.js';

const T5: Grant = { hostId: 'host-a', report: true, held: true };
const T4: Grant = { hostId: 'host-a', report: true, held: false };
const OFF: Grant = { hostId: 'host-a', report: false, held: false };

function setup(grant: Grant | null) {
  let now = 10_000_000;
  const store = new RecentPoints(() => now);
  store.setGrant(grant);
  const point = (n: number, over: Partial<Point> = {}): Point => ({
    start: n * 15_000 - 15_000,
    end: n * 15_000,
    at: n * 15_000,
    epoch: store.epoch,
    cpuPercent: n % 100,
    ...over,
  });
  return { store, point, setNow: (t: number) => (now = t) };
}

describe('recent points (FM-E02-S01-T01, R4)', () => {
  it('keeps the newest 60 of 61 points under text 5, oldest first', () => {
    const { store, point, setNow } = setup(T5);
    setNow(61 * 15_000);
    for (let n = 1; n <= 61; n += 1) expect(store.insert(point(n))).toBe(true);
    const kept = store.all();
    expect(POINTS_MOST).toBe(60);
    expect(kept).toHaveLength(60);
    expect(kept[0]?.end).toBe(2 * 15_000);
    expect(kept[59]?.end).toBe(61 * 15_000);
    expect(store.newest()?.end).toBe(61 * 15_000);
  });

  it('keeps a point whose end is 900,000 ms old and drops one 900,001 ms old', () => {
    const { store, point, setNow } = setup(T5);
    setNow(1_000_001);
    store.insert(point(1, { end: 1_000_000 }));
    store.insert(point(2, { end: 1_000_001 }));
    setNow(1_900_000);
    expect(POINT_AGE_MOST_MS).toBe(900_000);
    expect(store.all().map((p) => p.end)).toEqual([1_000_000, 1_000_001]);
    setNow(1_900_001);
    expect(store.all().map((p) => p.end)).toEqual([1_000_001]);
    setNow(1_900_002);
    expect(store.all()).toEqual([]);
    expect(store.newest()).toBeUndefined();
  });

  it('removes an expired point at the next insert, not only at a read', () => {
    // Full at 60: one fresh point inserted first, then 59 that expire. Only a purge at the insert leaves room for the
    // new point without pushing the fresh oldest-inserted one out; a read alone would show [new] only.
    const { store, point, setNow } = setup(T5);
    setNow(1_500_001);
    expect(store.insert(point(1, { end: 1_500_000 }))).toBe(true);
    for (let n = 0; n < 59; n += 1) expect(store.insert(point(2, { end: 999_000 + n }))).toBe(true);
    setNow(1_900_001);
    expect(store.insert(point(3, { end: 1_900_000 }))).toBe(true);
    expect(store.all().map((p) => p.end)).toEqual([1_500_000, 1_900_000]);
  });

  it('refuses a point already older than the age bound at insert, and keeps the fresh one', () => {
    const { store, point, setNow } = setup(T4);
    setNow(2_000_000);
    expect(store.insert(point(1, { end: 1_990_000 }))).toBe(true);
    expect(store.insert(point(2, { end: 1_000_000 }))).toBe(false);
    expect(store.insert(point(3, { end: 1_099_999 }))).toBe(false);
    expect(store.all().map((p) => p.end)).toEqual([1_990_000]);
    expect(store.insert(point(4, { end: 1_100_000 }))).toBe(true);
    expect(store.all().map((p) => p.end)).toEqual([1_100_000]);
  });

  it('keeps 1 under text 4 and 0 with no report or no binding', () => {
    for (const [grant, kept] of [
      [T4, 1],
      [OFF, 0],
      [null, 0],
    ] as const) {
      const { store, point, setNow } = setup(grant);
      setNow(5 * 15_000);
      for (let n = 1; n <= 5; n += 1) store.insert(point(n));
      expect(store.all()).toHaveLength(kept);
      expect(capacityFor(grant)).toBe(kept);
    }
    const t4 = setup(T4);
    t4.setNow(5 * 15_000);
    for (let n = 1; n <= 5; n += 1) t4.store.insert(t4.point(n));
    expect(t4.store.newest()?.end).toBe(5 * 15_000);
  });

  it('keeps only the figures it was given, whole and unchanged', () => {
    const { store, setNow } = setup(T5);
    setNow(20_000);
    const given: Point = {
      start: 0,
      end: 15_000,
      at: 15_000,
      epoch: store.epoch,
      cpuCores: 12,
      cpuPercent: 25,
      gpuPercent: 30,
      memUsed: 6_442_450_944,
      memTotal: 8_589_934_592,
    };
    store.insert(given);
    expect(store.all()).toEqual([given]);
  });

  it('stores a frozen copy, so a later change to the given point does not show', () => {
    const { store, point, setNow } = setup(T5);
    setNow(20_000);
    const given = { ...point(1) } as { -readonly [K in keyof Point]: Point[K] };
    store.insert(given);
    given.cpuPercent = 99;
    given.epoch = 7;
    const stored = store.newest();
    expect(stored?.cpuPercent).toBe(1);
    expect(stored?.epoch).toBe(store.epoch);
    expect(stored).not.toBe(given);
    expect(Object.isFrozen(stored)).toBe(true);
  });

  it('imports no file-system module', () => {
    const source = readFileSync(join(__dirname, '../../src/daemon/cloud/recent-points.ts'), 'utf8');
    const specifiers = [
      ...source.matchAll(/(?:\bfrom\s+|\brequire\(\s*|\bimport\(\s*|^import\s+)['"]([^'"]+)['"]/gm),
    ].map((m) => m[1]);
    expect(specifiers.filter((m) => /^(node:)?fs(\/promises)?$/.test(m ?? ''))).toEqual([]);
    expect(source).not.toMatch(/['"](node:)?fs(\/promises)?['"]/);
  });
});

describe('recent points and the grant (FM-E02-S01-T01, R5)', () => {
  it('drops every kept point and advances the epoch when any part of the grant differs', () => {
    const changes: [string, Grant | null][] = [
      ['telemetry off', { ...T5, report: false }],
      ['text 5 lowered to 4', { ...T5, held: false }],
      ['another host id', { ...T5, hostId: 'host-b' }],
      ['unbound', null],
    ];
    for (const [name, next] of changes) {
      const { store, point, setNow } = setup(T5);
      setNow(3 * 15_000);
      store.insert(point(1));
      store.insert(point(2));
      const before = store.epoch;
      expect(store.setGrant(next), name).toBe(true);
      expect(store.epoch, name).toBe(before + 1);
      expect(store.all(), name).toEqual([]);
      // Dropped, not merely hidden by the epoch: nothing of the earlier grant stays in memory.
      expect((store as unknown as { points: Point[] }).points, name).toEqual([]);
    }
  });

  it('changes nothing for a grant equal to the last reading', () => {
    const { store, point, setNow } = setup(T5);
    setNow(30_000);
    store.insert(point(1));
    const before = store.epoch;
    expect(store.setGrant({ ...T5 })).toBe(false);
    expect(store.epoch).toBe(before);
    expect(store.all()).toHaveLength(1);
  });

  it('refuses a point of an earlier epoch, as a window in progress at a change would yield', () => {
    const { store, point, setNow } = setup(T5);
    setNow(30_000);
    const inProgress = point(1);
    store.setGrant({ ...T5, report: false });
    store.setGrant(T5);
    expect(store.insert(inProgress)).toBe(false);
    expect(store.all()).toEqual([]);
    expect(store.insert(point(2))).toBe(true);
  });

  it('does not return a point of an earlier epoch even before a purge ran', () => {
    const { store, point, setNow } = setup(T5);
    setNow(30_000);
    store.insert(point(1));
    // A reader that holds the old points, as before the purge: the epoch alone rules it out.
    (store as unknown as { points: Point[] }).points = [point(1, { epoch: store.epoch - 1 }), point(2)];
    expect(store.all().map((p) => p.end)).toEqual([30_000]);
    expect(store.newest()?.end).toBe(30_000);
  });

  it('keeps none under a report-less grant even for a current-epoch point', () => {
    const { store, point, setNow } = setup(OFF);
    setNow(30_000);
    expect(store.insert(point(1))).toBe(false);
    expect(store.all()).toEqual([]);
  });

  it('is emptied by clear, which advances the epoch, and a restart starts empty', () => {
    const { store, point, setNow } = setup(T5);
    setNow(30_000);
    const inProgress = point(1);
    store.insert(inProgress);
    const before = store.epoch;
    store.clear();
    expect(store.epoch).toBe(before + 1);
    expect(store.all()).toEqual([]);
    expect(store.insert(inProgress)).toBe(false);
    expect(store.all()).toEqual([]);
    expect(store.insert(point(2))).toBe(true);
    expect(new RecentPoints(() => 30_000).all()).toEqual([]);
  });
});
