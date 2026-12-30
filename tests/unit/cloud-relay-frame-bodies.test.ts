// The bodies of the frames the fleet readings add or extend (plan server, "Fleet Readings, Settings And Memory", the wire
// contract; A11): `telemetry`'s seven new keys, the `recent` kind and `switches`' three, each at its bound and one past it,
// the registry's entry for `recent` and the size `sampleFits` keeps in reserve. The writer holds every frame to these.

import { describe, expect, it } from 'vitest';

import {
  ASHA_MEM_KEYS,
  AT_LEAST,
  AT_MOST,
  FRAME_KINDS,
  MEM_PRESSURES,
  PROGRAMS_MOST,
  RECENT_BACK_MOST_MS,
  RECENT_POINTS_MOST,
  UNREAD_MOST,
  kindOf,
  recentBodyOk,
  registryProblems,
  sampleFits,
  switchesBodyOk,
  telemetryBodyOk,
  writeHostFrame,
  type FrameKind,
  type RecentFrame,
  type RecentPoint,
  type Sample,
  type Switches,
} from '../../src/daemon/cloud/relay-frames.js';

const MEM_TOTAL = 8_589_934_592;
const SAMPLE: Sample = {
  cpuLoad: 1.5,
  memUsed: 6_442_450_944,
  memTotal: MEM_TOTAL,
  diskFree: 1_000,
  agents: 2,
  models: ['m'],
};
const TELEMETRY = { k: 'telemetry', ...SAMPLE };

/** A telemetry body with `extra` keys added. */
const withKeys = (extra: Record<string, unknown>): Record<string, unknown> => ({ ...TELEMETRY, ...extra });

describe('telemetryBodyOk with the seven added keys (R9, R19, R25)', () => {
  it('takes the six alone and each added key at its bound, and nothing past it', () => {
    expect(telemetryBodyOk(TELEMETRY)).toBe(true);
    const cases: readonly (readonly [string, unknown, boolean])[] = [
      ['at', AT_LEAST, true],
      ['at', AT_LEAST - 1, false],
      ['at', AT_MOST, true],
      ['at', AT_MOST + 1, false],
      ['at', 1_700_000_000_000.5, false],
      ['at', '1700000000000', false],
      ['age', 0, true],
      ['age', 20_000, true],
      ['age', -1, false],
      ['age', 20_001, false],
      ['next', 0, true],
      ['next', 15_000, true],
      ['next', -1, false],
      ['next', 15_001, false],
      ['pending', true, true],
      ['pending', false, false],
      ['pending', 1, false],
      ...MEM_PRESSURES.map((word): readonly [string, unknown, boolean] => ['memPressure', word, true]),
      ['memPressure', 'low', false],
      ['memPressure', null, false],
    ];
    for (const [key, value, ok] of cases) {
      expect(telemetryBodyOk(withKeys({ [key]: value })), `${key} ${JSON.stringify(value)}`).toBe(ok);
    }
  });

  it('takes every added key together, and refuses a key it does not know', () => {
    const all = withKeys({
      at: 1_700_000_000_000,
      age: 0,
      next: 15_000,
      pending: true,
      memPressure: 'warning',
      ashaMem: { models: 1, vm: 2, server: 3 },
      programs: [['node', 5]],
    });
    expect(telemetryBodyOk(all)).toBe(true);
    expect(telemetryBodyOk({ ...all, extra: 1 })).toBe(false);
    expect(telemetryBodyOk(withKeys({ programs: undefined, at: 1_700_000_000_000 }))).toBe(false);
  });

  it('takes ashaMem of one to three consumers, each 0 to memTotal bytes', () => {
    const ok = (ashaMem: unknown): boolean => telemetryBodyOk(withKeys({ ashaMem }));
    for (const key of ASHA_MEM_KEYS) {
      expect(ok({ [key]: 0 }), key).toBe(true);
      expect(ok({ [key]: MEM_TOTAL }), key).toBe(true);
      expect(ok({ [key]: MEM_TOTAL + 1 }), key).toBe(false);
    }
    expect(ASHA_MEM_KEYS).toEqual(['models', 'vm', 'server']);
    expect(ok({ models: 1, vm: 2, server: 3 })).toBe(true);
    expect(ok({ models: -1 })).toBe(false);
    expect(ok({ models: 1.5 })).toBe(false);
    expect(ok({})).toBe(false);
    expect(ok({ models: 1, vm: 2, server: 3, disk: 4 })).toBe(false);
    expect(ok({ disk: 4 })).toBe(false);
    expect(ok([1])).toBe(false);
    expect(ok(null)).toBe(false);
  });

  it('takes programs of 0 to 5 distinct, well-formed names with falling bytes above 0', () => {
    const ok = (programs: unknown): boolean => telemetryBodyOk(withKeys({ programs }));
    const five: [string, number][] = [
      ['a', 50],
      ['b', 40],
      ['c', 30],
      ['d', 20],
      ['e', 10],
    ];
    expect(ok([])).toBe(true);
    expect(five).toHaveLength(PROGRAMS_MOST);
    expect(ok(five)).toBe(true);
    expect(ok([...five, ['f', 5]])).toBe(false);
    expect(
      ok([
        ['a', 5],
        ['a', 4],
      ]),
    ).toBe(false);
    expect(ok([['a', 0]])).toBe(false);
    expect(
      ok([
        ['a', 1],
        ['b', 2],
      ]),
    ).toBe(false);
    // Two programs of the same size are in order, by the largest first.
    expect(
      ok([
        ['a', 2],
        ['b', 2],
      ]),
    ).toBe(true);
    expect(ok([['a', 1.5]])).toBe(false);
    expect(ok([['a']])).toBe(false);
    expect(ok([['a', 1, 2]])).toBe(false);
    expect(ok([[1, 1]])).toBe(false);
    expect(ok('node')).toBe(false);
    expect(ok([['x'.repeat(16), 1]])).toBe(true);
    expect(ok([['x'.repeat(17), 1]])).toBe(false);
    expect(ok([['a/b', 1]])).toBe(false);
    expect(ok([['(a', 1]])).toBe(false);
    expect(ok([['-a', 1]])).toBe(false);
    expect(ok([[' a', 1]])).toBe(false);
    expect(ok([['', 1]])).toBe(false);
    // 16 characters, as `ps` truncates a name; the plan's A20 spells "Code Helper (Rend", 17 (see the report).
    expect(ok([['Code Helper (Ren', 1]])).toBe(true);
    expect(ok([['Code Helper (Rend', 1]])).toBe(false);
    expect(ok([['a.b_c+d-e', 1]])).toBe(true);
    expect(ok([['a\nb', 1]])).toBe(false);
  });
});

const point = (back: number, cpu: number | null = 10, gpu: number | null = 20, mem: number | null = 6): RecentPoint => [
  back,
  cpu,
  gpu,
  mem,
];

/** `count` points of falling `back`, 15,000 ms apart, the last 0. */
const run = (count: number): RecentPoint[] =>
  Array.from({ length: count }, (_, at) => point((count - 1 - at) * 15_000));

const RECENT: RecentFrame = { at: 1_700_000_000_000, age: 0, memTotal: MEM_TOTAL, points: run(3) };
const recent = (extra: Record<string, unknown>): Record<string, unknown> => ({ k: 'recent', ...RECENT, ...extra });

describe('recentBodyOk (R10)', () => {
  it('takes 1 to 60 points and refuses none and 61', () => {
    expect(recentBodyOk(recent({}))).toBe(true);
    expect(recentBodyOk(recent({ points: run(1) }))).toBe(true);
    expect(recentBodyOk(recent({ points: run(RECENT_POINTS_MOST) }))).toBe(true);
    expect(recentBodyOk(recent({ points: run(RECENT_POINTS_MOST + 1) }))).toBe(false);
    expect(recentBodyOk(recent({ points: [] }))).toBe(false);
    expect(recentBodyOk(recent({ points: 'x' }))).toBe(false);
  });

  it('takes back to 900,000 ms and no further, strictly falling to 0', () => {
    expect(recentBodyOk(recent({ points: [point(RECENT_BACK_MOST_MS), point(0)] }))).toBe(true);
    expect(recentBodyOk(recent({ points: [point(RECENT_BACK_MOST_MS + 1), point(0)] }))).toBe(false);
    expect(recentBodyOk(recent({ points: [point(5), point(5), point(0)] }))).toBe(false);
    expect(recentBodyOk(recent({ points: [point(5), point(6), point(0)] }))).toBe(false);
    expect(recentBodyOk(recent({ points: [point(5), point(1)] }))).toBe(false);
    expect(recentBodyOk(recent({ points: [point(-1), point(0)] }))).toBe(false);
    expect(recentBodyOk(recent({ points: [point(1.5), point(0)] }))).toBe(false);
  });

  it('takes each figure a whole percent or null, and memory 0 to memTotal or null', () => {
    const one = (p: RecentPoint): boolean => recentBodyOk(recent({ points: [p] }));
    expect(one([0, 0, 100, 0])).toBe(true);
    expect(one([0, null, null, null])).toBe(true);
    expect(one([0, 101, 0, 0])).toBe(false);
    expect(one([0, -1, 0, 0])).toBe(false);
    expect(one([0, 0, 101, 0])).toBe(false);
    expect(one([0, 0, 1.5, 0])).toBe(false);
    expect(one([0, 0, 0, MEM_TOTAL])).toBe(true);
    expect(one([0, 0, 0, MEM_TOTAL + 1])).toBe(false);
    expect(one([0, 0, 0, -1])).toBe(false);
    expect(recentBodyOk(recent({ points: [[0, 1, 2]] }))).toBe(false);
    expect(recentBodyOk(recent({ points: [[0, 1, 2, 3, 4]] }))).toBe(false);
    expect(recentBodyOk(recent({ points: [[0, '1', 2, 3]] }))).toBe(false);
  });

  it('takes at and age in window’s bounds and exactly its keys', () => {
    expect(recentBodyOk(recent({ at: AT_LEAST }))).toBe(true);
    expect(recentBodyOk(recent({ at: AT_LEAST - 1 }))).toBe(false);
    expect(recentBodyOk(recent({ at: AT_MOST }))).toBe(true);
    expect(recentBodyOk(recent({ at: AT_MOST + 1 }))).toBe(false);
    expect(recentBodyOk(recent({ age: 20_000 }))).toBe(true);
    expect(recentBodyOk(recent({ age: 20_001 }))).toBe(false);
    expect(recentBodyOk(recent({ age: -1 }))).toBe(false);
    expect(recentBodyOk(recent({ memTotal: -1 }))).toBe(false);
    expect(recentBodyOk(recent({ extra: 1 }))).toBe(false);
    const noAge = Object.fromEntries(Object.entries(recent({})).filter(([key]) => key !== 'age'));
    expect(recentBodyOk(noAge)).toBe(false);
    expect(recentBodyOk({ ...recent({}), k: 'telemetry' })).toBe(false);
  });

  it('is written as its body and refused when it is not of its form', () => {
    expect(writeHostFrame({ kind: 'recent', recent: RECENT }).toString('utf8')).toBe(
      `{"k":"recent","at":1700000000000,"age":0,"memTotal":${String(MEM_TOTAL)},"points":[[30000,10,20,6],[15000,10,20,6],[0,10,20,6]]}`,
    );
    expect(() => writeHostFrame({ kind: 'recent', recent: { ...RECENT, points: run(61) } })).toThrow(
      'a recent frame is not of its form',
    );
  });

  it('is within the kind’s 3,000 bytes at its widest: 60 points, 59 six-digit backs then 0 and 16-digit byte counts', () => {
    const widest = Number.MAX_SAFE_INTEGER;
    const backs = [...Array.from({ length: RECENT_POINTS_MOST - 1 }, (_, at) => RECENT_BACK_MOST_MS - at), 0];
    const frame: RecentFrame = {
      at: AT_MOST,
      age: 20_000,
      memTotal: widest,
      points: backs.map((back) => point(back, 100, 100, widest)),
    };
    expect(writeHostFrame({ kind: 'recent', recent: frame })).toHaveLength(2_119);
  });
});

const FLAGS: Switches = {
  live: true,
  telemetry: true,
  sharing: false,
  files: false,
  apps: false,
  inference: false,
  thumbs: false,
  manage: false,
  s3put: false,
  reuse: true,
  channels: 'watch',
};
const SWITCHES = { k: 'switches', ...FLAGS };
const SETTINGS = { hardware: true, usage: 5, unread: 2_047 };

describe('switchesBodyOk with the settings keys (R15)', () => {
  it('takes today’s frame and the frame with all three keys, and not two of the three', () => {
    expect(switchesBodyOk(SWITCHES)).toBe(true);
    expect(switchesBodyOk({ ...SWITCHES, ...SETTINGS })).toBe(true);
    expect(switchesBodyOk({ ...SWITCHES, hardware: true, usage: 5 })).toBe(false);
    expect(switchesBodyOk({ ...SWITCHES, hardware: true, unread: 0 })).toBe(false);
    expect(switchesBodyOk({ ...SWITCHES, usage: 5, unread: 0 })).toBe(false);
    expect(switchesBodyOk({ ...SWITCHES, hardware: true })).toBe(false);
    expect(switchesBodyOk({ ...SWITCHES, ...SETTINGS, extra: 1 })).toBe(false);
  });

  it('takes unread from 0 to 2,047, usage from 0 to 6 and hardware a boolean', () => {
    const ok = (extra: Record<string, unknown>): boolean => switchesBodyOk({ ...SWITCHES, ...SETTINGS, ...extra });
    expect(ok({ unread: 0 })).toBe(true);
    expect(ok({ unread: UNREAD_MOST })).toBe(true);
    expect(ok({ unread: UNREAD_MOST + 1 })).toBe(false);
    expect(UNREAD_MOST).toBe(2_047);
    expect(ok({ unread: -1 })).toBe(false);
    expect(ok({ unread: 1.5 })).toBe(false);
    expect(ok({ usage: 0 })).toBe(true);
    expect(ok({ usage: 6 })).toBe(true);
    expect(ok({ usage: 7 })).toBe(false);
    expect(ok({ usage: -1 })).toBe(false);
    expect(ok({ hardware: 1 })).toBe(false);
    expect(ok({ hardware: false })).toBe(true);
  });

  it('is written byte for byte as before without the keys, and with them within 256 bytes', () => {
    const plain = writeHostFrame({ kind: 'switches', switches: FLAGS }).toString('utf8');
    expect(plain).toBe(
      '{"k":"switches","live":true,"telemetry":true,"sharing":false,"files":false,"apps":false,"inference":false,"thumbs":false,"manage":false,"s3put":false,"reuse":true,"channels":"watch"}',
    );
    const extended = writeHostFrame({ kind: 'switches', switches: { ...FLAGS, ...SETTINGS } });
    expect(extended.toString('utf8')).toBe(`${plain.slice(0, -1)},"hardware":true,"usage":5,"unread":2047}`);
    expect(extended.length).toBeLessThanOrEqual(256);
    expect(() => writeHostFrame({ kind: 'switches', switches: { ...FLAGS, hardware: true } })).toThrow(
      'a switches frame is not of its form',
    );
  });
});

describe('the registry’s recent kind and the size reserve (R10, R26)', () => {
  it('registers recent last, from the host, in telemetry’s group at telemetry’s rate, 3,000 bytes, the oldest dropped', () => {
    expect(FRAME_KINDS.at(-1)).toEqual({
      kind: 'recent',
      direction: 'host>tab',
      group: 'sample',
      burst: 3,
      everySeconds: 10,
      maxBytes: 3_000,
      whenFull: 'drop-oldest',
      roles: null,
    });
    const telemetry = kindOf('telemetry');
    expect(telemetry).toEqual({ ...FRAME_KINDS.at(-1), kind: 'telemetry' });
    expect(registryProblems(FRAME_KINDS)).toEqual([]);
  });

  it('is counted once with telemetry: without the group the host is over 12 frames a second', () => {
    const ungrouped = FRAME_KINDS.map((each) =>
      each.kind === 'recent' ? ({ ...each, group: 'alone' } satisfies FrameKind) : each,
    );
    expect(registryProblems(ungrouped)).toEqual([
      'the host>tab kinds add up to 12.091666666666667 frames a second, over 12',
    ]);
    const half = FRAME_KINDS.map((each) =>
      each.kind === 'recent' ? ({ ...each, everySeconds: 20 } satisfies FrameKind) : each,
    );
    expect(registryProblems(half)).toEqual(['the group sample has kinds of different rate']);
  });

  it('keeps room for the widest usage figures and added keys: a sample is 3,000 bytes and no more', () => {
    const reserve =
      ',"cpuCores":1024,"cpuPercent":100,"gpuPercent":100,"at":4102444800000,"age":20000,"next":15000,"pending":true,"memPressure":"critical"';
    const sized = (extra: number): Sample => {
      const bare = JSON.stringify({ k: 'telemetry', ...SAMPLE, models: [''] });
      const room = 3_000 - Buffer.byteLength(bare, 'utf8') - Buffer.byteLength(reserve, 'utf8') + extra;
      return { ...SAMPLE, models: ['x'.repeat(room)] };
    };
    const exactly = JSON.stringify({ k: 'telemetry', ...sized(0) }) + reserve;
    expect(Buffer.byteLength(exactly, 'utf8')).toBe(3_000);
    expect(sampleFits(sized(0))).toBe(true);
    expect(sampleFits(sized(1))).toBe(false);
  });
});
