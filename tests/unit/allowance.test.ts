// A team's allowance and the arithmetic of `size` (docs/plans/archive/film-crew.md R32; A7): team.json's `allowance` as a
// closed object, a call's counts refused naming the figure, each figure the larger of its current value and what is
// held plus the base plus every counted unit, the largest returned file and its return bound, the bounds every party
// is told, and the post a lead makes when a unit would leave colima's disk short. Pure functions, exact values.

import { describe, expect, it } from 'vitest';

import {
  ALLOWANCE_MAX_UNITS,
  DEFAULT_CHANNEL_BOUNDS,
  DEFAULT_SPACE_BOUNDS,
  HOLDER_COPY_BYTES_PER_S,
  RESTORE_ARCHIVE_BYTES,
  restoreArchiveBytes,
  RETURN_ANSWER_MS,
  RETURN_MARGIN_MS,
  RETURNED_MAX_RECORDS,
  SIZED_MAX,
  SPACE_USAGE_LOCK_WAIT_MS,
  allowanceProblem,
  channelBoundsProblem,
  returnMsFor,
  sizedFigures,
  sizedProblem,
  spaceBoundsOf,
  spaceBoundsProblem,
  spaceFullPost,
  spaceUsageMs,
  unitCountsProblem,
} from '../../src/shared/allowance.js';
import { DOCKER_TIMEOUT_MS } from '../../src/daemon/container-runtime/index.js';
import { LIST_PAGE_ENTRIES } from '../../src/daemon/container-runtime/list-space.js';
import { measureCalls, spaceFillLongestMs, spaceLockWaitMs } from '../../src/daemon/files/index.js';
import { BUDGET_POSTS_MAX } from '../../src/shared/protocol.js';
import { FILM_ALLOWANCE, ONE_MINUTE_FIGURES, ONE_MINUTE_UNITS } from '../helpers/allowance.js';

const NOTHING_HELD = { posts: 0, bytes: 0, entries: 0, returned: 0 };
/** A conversation and a space no `size` call has touched: the default budget and bounds. */
const UNSIZED = { posts: 32, bytes: 256_000_000, entries: 1_000, returned: 1_000, fileBytes: 25_000_000 };

describe('the limits without a size call (film-crew R32; A7)', () => {
  it('are 32 posts, 256,000,000 bytes, 1,000 entries, 1,000 returned files, 25,000,000 bytes a file and a 20 s return', () => {
    expect(BUDGET_POSTS_MAX).toBe(32);
    expect(DEFAULT_CHANNEL_BOUNDS).toEqual({
      bytes: 256_000_000,
      entries: 1_000,
      returned: 1_000,
      fileBytes: 25_000_000,
      returnMs: 20_000,
    });
    expect([RETURNED_MAX_RECORDS, RETURN_ANSWER_MS, RETURN_MARGIN_MS]).toEqual([1_000, 20_000, 10_000]);
  });

  it('a container, the CLI and the portal are told four of the five: never how many returned files the daemon keeps', () => {
    expect(DEFAULT_SPACE_BOUNDS).toEqual({
      bytes: 256_000_000,
      entries: 1_000,
      fileBytes: 25_000_000,
      returnMs: 20_000,
    });
    expect(spaceBoundsOf({ bytes: 9, entries: 8, returned: 7, fileBytes: 6, returnMs: 5 })).toEqual({
      bytes: 9,
      entries: 8,
      fileBytes: 6,
      returnMs: 5,
    });
  });
});

describe('spaceBoundsProblem: the bounds a welcome, a bounds event and space_ready carry', () => {
  const RULE = 'bounds is {bytes, entries, fileBytes, returnMs}, each a whole number from 1';

  it('accepts exactly the four figures, each a whole number from 1', () => {
    expect(spaceBoundsProblem({ bytes: 1, entries: 1, fileBytes: 1, returnMs: 1 })).toBeUndefined();
    expect(spaceBoundsProblem(DEFAULT_SPACE_BOUNDS)).toBeUndefined();
  });

  it.each([
    ['null', null],
    ['a list', [1, 1, 1, 1]],
    ['a string', 'bounds'],
    ['a figure missing', { bytes: 1, entries: 1, fileBytes: 1 }],
    ['a fifth key', { bytes: 1, entries: 1, fileBytes: 1, returnMs: 1, returned: 1 }],
    ['a zero', { bytes: 0, entries: 1, fileBytes: 1, returnMs: 1 }],
    ['a fraction', { bytes: 1, entries: 1.5, fileBytes: 1, returnMs: 1 }],
    ['a string figure', { bytes: 1, entries: 1, fileBytes: '1', returnMs: 1 }],
    ['a figure past the largest', { bytes: 1, entries: 1, fileBytes: 1, returnMs: 1_000_000_000_001 }],
  ])('refuses %s, saying the rule', (_what, value) => {
    expect(spaceBoundsProblem(value)).toBe(RULE);
  });
});

describe("allowanceProblem: team.json's allowance, a closed object (R32)", () => {
  const unit = { posts: 1, bytes: 2, entries: 3, returned: 4 };
  const valid = { base: unit, units: { shot: unit } };

  it("accepts the crew's allowance, a unit of zeros, and fileBytes with fileBytesPerCount", () => {
    expect(allowanceProblem(FILM_ALLOWANCE)).toBeUndefined();
    expect(allowanceProblem(valid)).toBeUndefined();
    expect(
      allowanceProblem({ base: unit, units: { 'a_b-9': { ...unit, fileBytes: 1, fileBytesPerCount: true } } }),
    ).toBeUndefined();
  });

  it.each([
    ['a list', [], 'allowance must be an object {base, units}'],
    ['null', null, 'allowance must be an object {base, units}'],
    ['a third field', { ...valid, limit: 1 }, 'allowance has an unknown field limit'],
    ['no base', { units: valid.units }, 'allowance.base must be an object {posts, bytes, entries, returned}'],
    [
      'a base with a fifth field',
      { ...valid, base: { ...unit, fileBytes: 1 } },
      'allowance.base has an unknown field fileBytes',
    ],
    [
      'a base figure missing',
      { ...valid, base: { posts: 1, bytes: 2, entries: 3 } },
      'allowance.base.returned must be a whole number from 0 to 1000000000000, not undefined',
    ],
    [
      'a negative figure',
      { ...valid, base: { ...unit, posts: -1 } },
      'allowance.base.posts must be a whole number from 0 to 1000000000000, not -1',
    ],
    [
      'a fractional figure',
      { ...valid, units: { shot: { ...unit, bytes: 0.5 } } },
      'allowance.units.shot.bytes must be a whole number from 0 to 1000000000000, not 0.5',
    ],
    [
      'a figure past the largest',
      { ...valid, units: { shot: { ...unit, entries: 1_000_000_000_001 } } },
      'allowance.units.shot.entries must be a whole number from 0 to 1000000000000, not 1000000000001',
    ],
    ['units a list', { ...valid, units: [unit] }, 'allowance.units must be an object of named units'],
    ['no unit', { ...valid, units: {} }, 'allowance.units must name 1 to 64 units, not 0'],
    [
      'a unit name that is not one',
      { ...valid, units: { '9lives': unit } },
      'allowance.units names "9lives", which does not match /^[A-Za-z][A-Za-z0-9_-]{0,31}$/',
    ],
    [
      'a unit that is not an object',
      { ...valid, units: { shot: 3 } },
      'allowance.units.shot must be an object {posts, bytes, entries, returned, and optionally fileBytes, fileBytesPerCount}',
    ],
    [
      'a unit with an unknown field',
      { ...valid, units: { shot: { ...unit, seconds: 5 } } },
      'allowance.units.shot has an unknown field seconds',
    ],
    [
      'a fileBytes of 0',
      { ...valid, units: { shot: { ...unit, fileBytes: 0 } } },
      'allowance.units.shot.fileBytes must be a whole number from 1 to 1000000000000, not 0',
    ],
    [
      'fileBytesPerCount false',
      { ...valid, units: { shot: { ...unit, fileBytes: 1, fileBytesPerCount: false } } },
      'allowance.units.shot.fileBytesPerCount must be true when present, not false',
    ],
    [
      'fileBytesPerCount without fileBytes',
      { ...valid, units: { shot: { ...unit, fileBytesPerCount: true } } },
      'allowance.units.shot.fileBytesPerCount needs allowance.units.shot.fileBytes',
    ],
  ])('refuses %s, naming the figure', (_what, raw, problem) => {
    expect(allowanceProblem(raw)).toBe(problem);
  });

  it('holds at most 64 units: 64 accepted, 65 refused naming the count', () => {
    const units = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`u${String(i)}`, unit]));
    expect(ALLOWANCE_MAX_UNITS).toBe(64);
    expect(allowanceProblem({ base: unit, units: units(64) })).toBeUndefined();
    expect(allowanceProblem({ base: unit, units: units(65) })).toBe('allowance.units must name 1 to 64 units, not 65');
  });
});

describe("unitCountsProblem: a size call's units, refused naming the figure (R32)", () => {
  const KNOWN = 'board, characterSheet, distinct, locationSheet, merge, part, partReel, reel, script, shot, variant';

  it('accepts every unit of the allowance, any subset of them, and none', () => {
    expect(unitCountsProblem(FILM_ALLOWANCE, ONE_MINUTE_UNITS)).toBeUndefined();
    expect(unitCountsProblem(FILM_ALLOWANCE, { shot: 0 })).toBeUndefined();
    expect(unitCountsProblem(FILM_ALLOWANCE, {})).toBeUndefined();
  });

  it.each([
    ['a list', [1], 'units must be an object {<unit>: <count>}'],
    ['null', null, 'units must be an object {<unit>: <count>}'],
    ['an unknown unit', { shot: 1, scene: 2 }, `units.scene names no unit of the allowance (its units: ${KNOWN})`],
    // A name every object inherits is still no unit of the allowance.
    ['toString', { toString: 1 }, `units.toString names no unit of the allowance (its units: ${KNOWN})`],
    ['a negative count', { shot: -1 }, 'units.shot must be a whole number from 0 to 1000000000000, not -1'],
    ['a fractional count', { merge: 1.5 }, 'units.merge must be a whole number from 0 to 1000000000000, not 1.5'],
    ['a count that is a string', { reel: '2' }, 'units.reel must be a whole number from 0 to 1000000000000, not "2"'],
    [
      'a count past the largest',
      { reel: 1_000_000_000_001 },
      'units.reel must be a whole number from 0 to 1000000000000, not 1000000000001',
    ],
  ])('refuses %s', (_what, units, problem) => {
    expect(unitCountsProblem(FILM_ALLOWANCE, units)).toBe(problem);
  });
});

describe('sizedFigures: each figure the larger of its current value and what is held plus the base plus every unit (R32; A7)', () => {
  const size = (
    counts: Record<string, number>,
    held = NOTHING_HELD,
    current: typeof UNSIZED = UNSIZED,
  ): typeof UNSIZED => sizedFigures({ allowance: FILM_ALLOWANCE, counts, held, current });

  it("the 1-minute film's counts set exactly Appendix A's figures: 1,750 posts, 3,523,400,000 bytes, 3,828 entries, 486 returned, 25,000,000 a file", () => {
    // 486 returned is under the 1,000 every channel keeps, so the returned figure stays 1,000.
    expect(size(ONE_MINUTE_UNITS)).toEqual({ ...ONE_MINUTE_FIGURES, returned: 1_000 });
    // From a channel that kept none, the figure is Appendix A's own.
    expect(size(ONE_MINUTE_UNITS, NOTHING_HELD, { ...UNSIZED, returned: 0 })).toEqual(ONE_MINUTE_FIGURES);
  });

  it('counts what is used and held now: posts so far, the listed bytes and entries, the records kept', () => {
    const held = { posts: 40, bytes: 1_000_000_000, entries: 700, returned: 900 };
    expect(size(ONE_MINUTE_UNITS, held)).toEqual({
      posts: 1_790,
      bytes: 4_523_400_000,
      entries: 4_528,
      returned: 1_386,
      fileBytes: 25_000_000,
    });
  });

  it('a call with more units raises the figures; one with fewer leaves all four, and the largest file', () => {
    const first = size(ONE_MINUTE_UNITS, NOTHING_HELD, { ...UNSIZED, returned: 0 });
    const more = size({ ...ONE_MINUTE_UNITS, shot: 23 }, NOTHING_HELD, first);
    expect(more).toEqual({
      posts: 1_789,
      bytes: 3_655_900_000,
      entries: 3_973,
      returned: 498,
      fileBytes: 25_000_000,
    });
    expect(size({ shot: 1 }, NOTHING_HELD, more)).toEqual(more);
    expect(size({}, NOTHING_HELD, more)).toEqual(more);
  });

  it('with no unit counted the figures are what is held and the base, never below their current values', () => {
    expect(size({}, { posts: 30, bytes: 255_500_000, entries: 995, returned: 999 })).toEqual({
      posts: 36,
      bytes: 256_500_000,
      entries: 1_005,
      returned: 1_001,
      fileBytes: 25_000_000,
    });
    expect(size({})).toEqual(UNSIZED);
  });

  it('a size for one shot after a space filled to its figure admits that shot: 132,500,000 bytes and 145 entries more, beside the base', () => {
    const full = { ...ONE_MINUTE_FIGURES };
    const held = { posts: full.posts, bytes: full.bytes, entries: full.entries, returned: full.returned };
    const after = size({ shot: 1 }, held, full);
    expect(after).toEqual({
      posts: 1_750 + 6 + 39,
      bytes: 3_523_400_000 + 1_000_000 + 132_500_000,
      entries: 3_828 + 10 + 145,
      returned: 486 + 2 + 12,
      fileBytes: 25_000_000,
    });
    expect([after.bytes - held.bytes, after.entries - held.entries]).toEqual([133_500_000, 155]);
  });

  it("the largest file is 25,000,000 until a counted unit's fileBytes passes it: a part of 4 reels is 80,000,000, of 1 reel 25,000,000", () => {
    expect(size({ partReel: 1 }).fileBytes).toBe(25_000_000);
    expect(size({ partReel: 2 }).fileBytes).toBe(40_000_000);
    expect(size({ partReel: 4 }).fileBytes).toBe(80_000_000);
    // A unit counted 0 sets nothing, and the largest file never falls.
    expect(size({ partReel: 0 }, NOTHING_HELD, { ...UNSIZED, fileBytes: 80_000_000 }).fileBytes).toBe(80_000_000);
  });

  it('a unit that declares fileBytes without fileBytesPerCount sets it once, however many are counted', () => {
    const allowance = {
      base: { posts: 0, bytes: 0, entries: 0, returned: 0 },
      units: { sound: { posts: 20, bytes: 290_600_000, entries: 161, returned: 42, fileBytes: 25_920_044 } },
    };
    expect(sizedFigures({ allowance, counts: { sound: 14 }, held: NOTHING_HELD, current: UNSIZED })).toEqual({
      posts: 280,
      bytes: 4_068_400_000,
      entries: 2_254,
      returned: 1_000,
      fileBytes: 25_920_044,
    });
  });

  it('throws for a count naming no unit: a call that skipped unitCountsProblem', () => {
    expect(() => size({ scene: 1 })).toThrow(new Error('sizedFigures: scene is no unit of the allowance'));
  });
});

// The studio's measurement at 24111ffb (evals/probes/film-crew-step3-2026-11-16): 240.006, 247.257 and 240.608 MB/s in
// spaces of 1, 5 and 10 GB.
describe('the copy rate through a holder, and C, the most one archive of a restore holds (R34)', () => {
  it('uses the slowest copy rate the studio measured, in whole MB a second: 240,000,000 bytes a second', () => {
    expect(HOLDER_COPY_BYTES_PER_S).toBe(240_000_000);
  });

  it('gives C as what half a 60 s copy carries at the rate, and at most 1 GiB', () => {
    // 30 s at 20,000,000 bytes a second carry 600,000,000; 35,791,394 is the last rate under the cap, 35,791,395 the
    // first at it; the studio's 240,000,000 carry 7,200,000,000, so C is the cap.
    expect([20_000_000, 35_791_394, 35_791_395, 240_000_000].map(restoreArchiveBytes)).toEqual([
      600_000_000, 1_073_741_820, 1_073_741_824, 1_073_741_824,
    ]);
    expect(RESTORE_ARCHIVE_BYTES).toBe(1_073_741_824);
  });
});

describe('returnMsFor: the 20 s, and the copy of the largest file at half the measured rate (R32)', () => {
  it.each([
    [25_000_000, 20_209],
    [30_000_000, 20_250],
    [80_000_000, 20_667],
    [120_000_000, 21_000],
    [120_000_001, 21_001],
    // A film part of 48 reels of 20,000,000 bytes, the largest file a production returns.
    [960_000_000, 28_000],
  ])('a largest file of %i bytes gives %i ms, rounded up', (fileBytes, ms) => {
    expect(returnMsFor(fileBytes)).toBe(ms);
  });
});

describe("spaceFullPost: a unit that would leave under 10 % of colima's disk free (R32; A7, A18)", () => {
  const GB = 1_000_000_000;
  /** colima's 200 GiB data disk as P3 read it: 210.8 GB in all. */
  const volumeBytes = 210_778_099_712;

  it('is undefined while the unit leaves at least 10 % free: at the threshold exactly, and above it', () => {
    const spare = volumeBytes / 10;
    expect(
      spaceFullPost({ id: 's1t2', bytes: 132_500_000 }, { free: spare + 132_500_000, volumeBytes }),
    ).toBeUndefined();
    expect(spaceFullPost({ id: 's1t2', bytes: 132_500_000 }, { free: 31_457_476_608, volumeBytes })).toBeUndefined();
    expect(spaceFullPost({ id: 'b1', bytes: 0 }, { free: spare, volumeBytes })).toBeUndefined();
  });

  it("one byte short of it is the exact post, naming colima's shared disk and the remedy", () => {
    const spare = volumeBytes / 10;
    expect(spaceFullPost({ id: 's1t2', bytes: 132_500_000 }, { free: spare + 132_500_000 - 1, volumeBytes })).toBe(
      "The next unit, s1t2, needs up to 0.2 GB; colima's disk, which every channel and image shares, has 21.2 GB " +
        'free and keeps 10 % (21.1 GB) spare. Free 0.1 GB — for example stop a channel you no longer need (asha --stop ' +
        'channel=<that channel>), whose file space is then removed — then send continue.',
    );
  });

  it('rounds what the unit needs, the spare and the shortfall up to a tenth of a GB, and what is free down', () => {
    // A sound unit's 290,600,000 bytes with 5.96 GB free on a 100 GB disk: 10 GB spare, 4.3306 GB short.
    expect(spaceFullPost({ id: 'score s3', bytes: 290_600_000 }, { free: 5_960_000_000, volumeBytes: 100 * GB })).toBe(
      "The next unit, score s3, needs up to 0.3 GB; colima's disk, which every channel and image shares, has 5.9 GB " +
        'free and keeps 10 % (10.0 GB) spare. Free 4.4 GB — for example stop a channel you no longer need (asha --stop ' +
        'channel=<that channel>), whose file space is then removed — then send continue.',
    );
  });

  it('a disk with nothing free asks for the whole unit and the whole spare', () => {
    expect(spaceFullPost({ id: 'join f1', bytes: 80_000_000 }, { free: 0, volumeBytes: 50 * GB })).toBe(
      "The next unit, join f1, needs up to 0.1 GB; colima's disk, which every channel and image shares, has 0.0 GB " +
        'free and keeps 10 % (5.0 GB) spare. Free 5.1 GB — for example stop a channel you no longer need (asha --stop ' +
        'channel=<that channel>), whose file space is then removed — then send continue.',
    );
  });
});

// The short review of 80e54c15 (R1-RELIABILITY-002, R1-DESIGN-003): a count and a unit's figure are each bounded, their
// product was not, and the daemon then sent bounds its own agents refused and computed waits no timer takes.
describe('sizedProblem: what a size call would leave, bounded as its inputs are (R32)', () => {
  const ALLOWANCE = {
    base: { posts: 0, bytes: 0, entries: 0, returned: 0 },
    units: {
      shot: { posts: 1, bytes: 20_000_000, entries: 1, returned: 1 },
      part: { posts: 1, bytes: 1, entries: 1, returned: 1, fileBytes: 20_000_000, fileBytesPerCount: true as const },
    },
  };
  const sized = (counts: Readonly<Record<string, number>>) =>
    sizedFigures({ allowance: ALLOWANCE, counts, held: NOTHING_HELD, current: UNSIZED });

  it('a channel is sized to at most 1,000,000,000,000 posts, bytes and returned files, 10,000,000 entries, and a file of 8 GiB less a byte', () => {
    expect(SIZED_MAX).toEqual({
      posts: 1_000_000_000_000,
      bytes: 1_000_000_000_000,
      entries: 10_000_000,
      returned: 1_000_000_000_000,
      fileBytes: 8_589_934_591,
    });
    expect(sizedProblem(SIZED_MAX)).toBeUndefined();
    expect(sizedProblem(ONE_MINUTE_FIGURES)).toBeUndefined();
  });

  it.each([
    [
      'bytes: 60,000 shots of 20,000,000',
      { shot: 60_000 },
      "units would size the channel's bytes to 1200000000000, past the most a channel is sized to, 1000000000000",
    ],
    [
      'entries: 10,000,001 shots',
      { part: 10_000_001 },
      "units would size the channel's entries to 10000001, past the most a channel is sized to, 10000000",
    ],
    [
      'the largest file: a part of 430 reels',
      { part: 430 },
      "units would size the channel's fileBytes to 8600000000, past the most a channel is sized to, 8589934591",
    ],
  ])(
    'each count is accepted and the figures it would leave are refused naming the figure — %s',
    (_what, counts, rule) => {
      expect(unitCountsProblem(ALLOWANCE, counts)).toBeUndefined();
      expect(sizedProblem(sized(counts))).toBe(rule);
    },
  );

  it('one below each refusal is accepted: 50,000 shots, 10,000,000 entries, a part of 429 reels', () => {
    expect(sizedProblem(sized({ shot: 50_000 }))).toBeUndefined();
    expect(sized({ shot: 50_000 }).bytes).toBe(1_000_000_000_000);
    expect(sizedProblem({ ...UNSIZED, entries: 10_000_000 })).toBeUndefined();
    expect(sizedProblem(sized({ part: 429 }))).toBeUndefined();
    expect(sized({ part: 429 }).fileBytes).toBe(8_580_000_000);
  });

  it('at the most a channel is sized to, an agent accepts its bounds and every wait computed from them is a delay a timer takes', () => {
    const TIMER_MAX = 2 ** 31 - 1;
    const returnMs = returnMsFor(SIZED_MAX.fileBytes);
    // 20 s, and 8 GiB less a byte at half of 240,000,000 bytes a second.
    expect(returnMs).toBe(91_583);
    const bounds = { ...SIZED_MAX, returnMs };
    expect(spaceBoundsProblem(spaceBoundsOf(bounds))).toBeUndefined();
    expect(
      channelBoundsProblem({
        bytes: bounds.bytes,
        entries: bounds.entries,
        returned: bounds.returned,
        fileBytes: bounds.fileBytes,
        returnMs,
      }),
    ).toBeUndefined();
    // 1,000 pages of a listing: (2 + 1,000) docker calls, the write-back's finish and a minute.
    expect(spaceLockWaitMs(SIZED_MAX.entries)).toBe(60_240_000);
    const fill = spaceFillLongestMs(SIZED_MAX.entries, SIZED_MAX.bytes);
    // The lock's wait; 2 + 1,000 calls; 2 × 932 + 1 archives of 1 GiB; the re-index's 1,000 pages.
    expect(fill).toBe(60_240_000 + (2 + 1_000 + 1_865 + 1_000) * 60_000);
    expect(
      [returnMs, spaceLockWaitMs(SIZED_MAX.entries), fill + 60_000, spaceUsageMs(SIZED_MAX.entries)].every(
        (ms) => ms <= TIMER_MAX,
      ),
    ).toBe(true);
  });
});

describe("channelBoundsProblem: a channel's saved bounds, only what a size call could have left (R34)", () => {
  const RULE =
    'bounds must be {bytes, entries, returned, fileBytes, returnMs}, each a whole number from 1 within what a channel is sized to';
  it('accepts the defaults and the 1-minute film’s', () => {
    expect(channelBoundsProblem(DEFAULT_CHANNEL_BOUNDS)).toBeUndefined();
    expect(
      channelBoundsProblem({
        bytes: ONE_MINUTE_FIGURES.bytes,
        entries: ONE_MINUTE_FIGURES.entries,
        returned: ONE_MINUTE_FIGURES.returned,
        fileBytes: ONE_MINUTE_FIGURES.fileBytes,
        returnMs: 20_000,
      }),
    ).toBeUndefined();
  });

  it.each([
    ['null', null],
    ['a list', []],
    ['a figure missing', { bytes: 1, entries: 1, returned: 1, fileBytes: 1 }],
    ['a sixth field', { ...DEFAULT_CHANNEL_BOUNDS, posts: 32 }],
    ['a zero', { ...DEFAULT_CHANNEL_BOUNDS, returned: 0 }],
    ['a fraction', { ...DEFAULT_CHANNEL_BOUNDS, bytes: 1.5 }],
    ['bytes past the most', { ...DEFAULT_CHANNEL_BOUNDS, bytes: 1_000_000_000_001 }],
    ['entries past the most', { ...DEFAULT_CHANNEL_BOUNDS, entries: 10_000_001 }],
    ['returned past the most', { ...DEFAULT_CHANNEL_BOUNDS, returned: 1_000_000_000_001 }],
    ['a file past the most', { ...DEFAULT_CHANNEL_BOUNDS, fileBytes: 8_589_934_592 }],
    ['a returnMs no timer takes', { ...DEFAULT_CHANNEL_BOUNDS, returnMs: 2_147_483_648 }],
  ])('refuses %s', (_what, value) => {
    expect(channelBoundsProblem(value)).toBe(RULE);
  });

  it('accepts the largest returnMs a timer takes', () => {
    expect(channelBoundsProblem({ ...DEFAULT_CHANNEL_BOUNDS, returnMs: 2_147_483_647 })).toBeUndefined();
  });
});

// The short review of 80e54c15 (R1-RELIABILITY-003): `size` and `space` have the daemon list the space, behind its lock.
describe('spaceUsageMs: the longest the daemon takes to answer size or space (R32)', () => {
  it('is its wait for the space’s lock, 60 s, and a docker call of 60 s for each page of 10,000 entries', () => {
    expect(SPACE_USAGE_LOCK_WAIT_MS).toBe(60_000);
    expect([1, 1_000, 10_000, 10_001, 28_408, 10_000_000].map(spaceUsageMs)).toEqual([
      120_000, 120_000, 120_000, 180_000, 240_000, 60_060_000,
    ]);
  });

  it("counts the daemon's own pages and docker bound: the shared figures cannot drift from them", () => {
    expect([LIST_PAGE_ENTRIES, DOCKER_TIMEOUT_MS]).toEqual([10_000, 60_000]);
    for (const entries of [0, 1, 9_999, 10_000, 10_001, 28_408, 30_001])
      expect(spaceUsageMs(entries)).toBe(SPACE_USAGE_LOCK_WAIT_MS + measureCalls(entries) * DOCKER_TIMEOUT_MS);
  });
});
