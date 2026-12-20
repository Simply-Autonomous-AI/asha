// The disk reading a composition root may give the channel file spaces (docs/plans/archive/film-crew.md R32, decision 63):
// absent, a space's `usage` is its listing's, figure for figure, and nothing more is logged; given, the two disk
// figures are its answer — asked with the channel and the listing's figures, outside the space's lock, checked, and
// logged files.disk_reading at every read — and an answer no disk could give rejects, naming the channel. Over the
// fake Docker of tests/helpers/daemon-fakes.ts, whose listing reports 100 GB free of 200 GB.

import { describe, expect, it } from 'vitest';

import { ChannelFileSpaces, type DiskFigures, type DiskReading } from '../../src/daemon/files/index.js';
import { present } from '../../src/shared/assert-present.js';
import { FakeRuntime } from '../helpers/daemon-fakes.js';
import { RecordingLogger } from '../helpers/fakes.js';

const HOME = 'abcd1234';
const RUN = '0123abcd';
const VOLUME = `asha-${HOME}-${RUN}-lab`;
const IMAGE = `asha-image-x:${'a'.repeat(64)}`;
/** One page of the lab space's listing (R32b), as files-spaces.test.ts names it. */
const MEASURE = `listSpace ${VOLUME} "" 10000`;
/** The fake listing's disk: FakeRuntime's diskFreeBytes and diskBytes. */
const LISTED = { free: 100_000_000_000, volumeBytes: 200_000_000_000 };
/** fx-k's full disk (the unit suite's FULL): 5 % of 200 GiB. */
const FULL = { free: 10_737_418_240, volumeBytes: 214_748_364_800 };
/** The lab space's one file: 7 bytes. */
const CONTENT = 'result\n';
const CREATED = { level: 'info', event: 'files.space_created', fields: { channel: 'lab', volume: VOLUME } };

/** A ready lab space holding one 7-byte file, its spaces given `diskReading` (none when undefined). */
async function ready(diskReading: DiskReading | undefined) {
  const runtime = new FakeRuntime();
  const logger = new RecordingLogger();
  const spaces = new ChannelFileSpaces({
    runtime,
    logger,
    homeId: HOME,
    runId: RUN,
    randomHex: (bytes) => '0'.repeat(bytes * 2),
    clock: () => new Date('2026-11-17T12:00:00.000Z'),
    ownSecrets: () => [],
    ...(diskReading === undefined ? {} : { diskReading }),
  });
  await spaces.ensure('lab', IMAGE);
  present(runtime.volumes.get(VOLUME), 'the lab volume').entries.set('out.txt', {
    type: 'file',
    content: Buffer.from(CONTENT, 'utf8'),
    owner: '1000:1000',
    mode: 0o644,
  });
  runtime.calls.length = 0;
  return { runtime, logger, spaces };
}

/** A reading that records each request and answers `answer`. */
function recording(answer: (request: { readonly channel: string } & DiskFigures) => DiskFigures) {
  const asked: ({ readonly channel: string } & DiskFigures)[] = [];
  const reading: DiskReading = (request) => {
    asked.push(request);
    return Promise.resolve(answer(request));
  };
  return { asked, reading };
}

/** The files.disk_reading record for the lab space's one file, the listing's figures and `reported`. */
const readingRecord = (reported: DiskFigures) => ({
  level: 'info',
  event: 'files.disk_reading',
  fields: { channel: 'lab', bytes: CONTENT.length, entries: 1, listed: LISTED, reported },
});

describe('a space’s usage and the disk reading (film-crew decision 63)', () => {
  it('with none, is the listing’s figures alone and logs nothing beyond the space’s creation', async () => {
    const { spaces, runtime, logger } = await ready(undefined);
    expect(await spaces.usage('lab')).toEqual({ bytes: CONTENT.length, entries: 1, ...LISTED });
    expect([runtime.calls, logger.entries]).toEqual([[MEASURE], [CREATED]]);
  });

  it('with one, answers its figures, asked once per usage with the channel and the listing’s, each read logged', async () => {
    const { asked, reading } = recording(() => FULL);
    const { spaces, runtime, logger } = await ready(reading);
    expect(await spaces.usage('lab')).toEqual({ bytes: CONTENT.length, entries: 1, ...FULL });
    expect(await spaces.usage('lab')).toEqual({ bytes: CONTENT.length, entries: 1, ...FULL });
    expect(asked).toEqual([
      { channel: 'lab', ...LISTED },
      { channel: 'lab', ...LISTED },
    ]);
    expect(runtime.calls).toEqual([MEASURE, MEASURE]);
    expect(logger.entries).toEqual([CREATED, readingRecord(FULL), readingRecord(FULL)]);
  });

  it('a reading that answers the listing’s own figures still logs the read', async () => {
    const { asked, reading } = recording((request) => ({ free: request.free, volumeBytes: request.volumeBytes }));
    const { spaces, runtime, logger } = await ready(reading);
    expect(await spaces.usage('lab')).toEqual({ bytes: CONTENT.length, entries: 1, ...LISTED });
    expect([asked, runtime.calls, logger.entries]).toEqual([
      [{ channel: 'lab', ...LISTED }],
      [MEASURE],
      [CREATED, readingRecord(LISTED)],
    ]);
  });

  // The accepting edges: a full disk (free 0, fx-k's kind of figure), the smallest disk, and a disk wholly free.
  it.each([[{ free: 0, volumeBytes: 1 }], [{ free: 2, volumeBytes: 2 }]])(
    'an answer of %j stands, asked once and logged',
    async (answer) => {
      const { asked, reading } = recording(() => answer);
      const { spaces, runtime, logger } = await ready(reading);
      expect(await spaces.usage('lab')).toEqual({ bytes: CONTENT.length, entries: 1, ...answer });
      expect([asked, runtime.calls, logger.entries]).toEqual([
        [{ channel: 'lab', ...LISTED }],
        [MEASURE],
        [CREATED, readingRecord(answer)],
      ]);
    },
  );

  it('is asked outside the space’s lock: a second usage measures while the first reading is unanswered', async () => {
    const answers: ((figures: DiskFigures) => void)[] = [];
    const asked: ({ readonly channel: string } & DiskFigures)[] = [];
    // Resolved by the second reading, which the second usage asks only once it has measured while the first is held.
    let bothAsked: () => void = () => undefined;
    const both = new Promise<void>((resolve) => {
      bothAsked = resolve;
    });
    const reading: DiskReading = (request) =>
      new Promise<DiskFigures>((resolve) => {
        asked.push(request);
        answers.push(resolve);
        if (answers.length === 2) bothAsked();
      });
    const { spaces, runtime, logger } = await ready(reading);
    const first = spaces.usage('lab');
    const second = spaces.usage('lab');
    await both;
    expect([runtime.calls, logger.entries]).toEqual([[MEASURE, MEASURE], [CREATED]]);
    answers.forEach((answer) => {
      answer(FULL);
    });
    expect(await Promise.all([first, second])).toEqual([
      { bytes: CONTENT.length, entries: 1, ...FULL },
      { bytes: CONTENT.length, entries: 1, ...FULL },
    ]);
    expect([asked, logger.entries]).toEqual([
      [
        { channel: 'lab', ...LISTED },
        { channel: 'lab', ...LISTED },
      ],
      [CREATED, readingRecord(FULL), readingRecord(FULL)],
    ]);
  });

  it.each([
    [{ free: 1.5, volumeBytes: 2 }, 'free 1.5 and volumeBytes 2 must be safe integers'],
    [{ free: 0, volumeBytes: Number.NaN }, 'free 0 and volumeBytes NaN must be safe integers'],
    [{ free: 0, volumeBytes: 0 }, 'volumeBytes 0 must be above 0'],
    [{ free: -1, volumeBytes: 2 }, 'free -1 must be from 0 to volumeBytes 2'],
    [{ free: 3, volumeBytes: 2 }, 'free 3 must be from 0 to volumeBytes 2'],
  ])('an answer of %j rejects, naming the channel and why, and logs no read', async (answer, why) => {
    const { asked, reading } = recording(() => answer);
    const { spaces, runtime, logger } = await ready(reading);
    await expect(spaces.usage('lab')).rejects.toThrow(
      new Error(`the disk reading for channel lab cannot stand: ${why}`),
    );
    expect([asked, runtime.calls, logger.entries]).toEqual([[{ channel: 'lab', ...LISTED }], [MEASURE], [CREATED]]);
  });

  it('a reading that rejects rejects the usage with its own error, and logs no read', async () => {
    const failed = new Error('/home/disk-reading.json is not JSON: Unexpected end of JSON input');
    const { spaces, runtime, logger } = await ready(() => Promise.reject(failed));
    await expect(spaces.usage('lab')).rejects.toBe(failed);
    expect([runtime.calls, logger.entries]).toEqual([[MEASURE], [CREATED]]);
  });
});
