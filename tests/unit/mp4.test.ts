// The MP4 box reader the Video Generation suites hold a clip to its record with (tests/agents/mp4.ts;
// docs/plans/archive/video-generation.md R19): a 64-bit box size and a version-1 mdhd, and every malformed file refused naming
// what is wrong. The committed fixture clips' frame counts and lengths, read as ffprobe reads them, are
// tests/unit/mp4-tree.test.ts's: the clips are the film crew's suite pack's, which the public export leaves out (the
// owner's answer to oss-0-2-8-film-crew; docs/plans/archive/oss-release.md R12).

import { describe, expect, it } from 'vitest';

import { mp4Video } from '../agents/mp4.js';

/** ISO/IEC 14496-12's layouts, as tests/agents/mp4.ts reads them: a header's size and type; a 64-bit size after the
 * type; hdlr's handler after version, flags and pre-defined; mdhd's timescale and duration, version 0 and 1; stsz's
 * count after version, flags and the default size. */
const TYPE_AT = 4;
const HEADER = 8;
const LARGE_HEADER = 16;
const HDLR = { bytes: 12, handler: 8 };
const MDHD0 = { bytes: 20, timescale: 12, duration: 16 };
const MDHD1 = { bytes: 32, timescale: 20, duration: 24 };
const STSZ = { bytes: 12, count: 8 };

/** A box of `type` around `body`, its size in 32 bits. */
function box(type: string, ...body: Buffer[]): Buffer {
  const inner = Buffer.concat(body);
  const head = Buffer.alloc(HEADER);
  head.writeUInt32BE(HEADER + inner.length, 0);
  head.write(type, TYPE_AT, 'latin1');
  return Buffer.concat([head, inner]);
}

/** A box of `type` around `body`, its size in the 64-bit form (size 1, then the size after the type). */
function largeBox(type: string, ...body: Buffer[]): Buffer {
  const inner = Buffer.concat(body);
  const head = Buffer.alloc(LARGE_HEADER);
  head.writeUInt32BE(1, 0);
  head.write(type, TYPE_AT, 'latin1');
  head.writeBigUInt64BE(BigInt(LARGE_HEADER + inner.length), HEADER);
  return Buffer.concat([head, inner]);
}

const hdlr = (handler: string): Buffer => {
  const body = Buffer.alloc(HDLR.bytes);
  body.write(handler, HDLR.handler, 'latin1');
  return box('hdlr', body);
};

/** mdhd version 0: timescale and duration in 32 bits. */
const mdhd0 = (timescale: number, duration: number): Buffer => {
  const body = Buffer.alloc(MDHD0.bytes);
  body.writeUInt32BE(timescale, MDHD0.timescale);
  body.writeUInt32BE(duration, MDHD0.duration);
  return box('mdhd', body);
};

/** mdhd version 1: the times 64-bit, the duration 64-bit. */
const mdhd1 = (timescale: number, duration: bigint): Buffer => {
  const body = Buffer.alloc(MDHD1.bytes);
  body.writeUInt8(1, 0);
  body.writeUInt32BE(timescale, MDHD1.timescale);
  body.writeBigUInt64BE(duration, MDHD1.duration);
  return box('mdhd', body);
};

const stsz = (count: number): Buffer => {
  const body = Buffer.alloc(STSZ.bytes);
  body.writeUInt32BE(count, STSZ.count);
  return box('stsz', body);
};

const trak = (handler: string, time: Buffer, count: number): Buffer =>
  box('trak', box('mdia', time, hdlr(handler), box('minf', box('stbl', stsz(count)))));

describe('mp4Video: the frames and the length an MP4 says of its video track (video-generation R19)', () => {
  it('takes the video track among others, a version-1 mdhd, and a 64-bit box size', () => {
    const file = Buffer.concat([
      box('ftyp', Buffer.from('isom')),
      largeBox('moov', trak('soun', mdhd0(48_000, 96_000), 94), trak('vide', mdhd1(15_360, 369_152n), 721)),
    ]);
    expect(mp4Video(file)).toEqual({ frames: 721, seconds: 24.033333333333335 });
  });

  it('takes a last box of size 0 as running to the end of the file', () => {
    const moov = box('moov', trak('vide', mdhd0(30, 151), 151));
    moov.writeUInt32BE(0, 0);
    expect(mp4Video(Buffer.concat([box('ftyp', Buffer.from('isom')), moov]))).toEqual({
      frames: 151,
      seconds: 151 / 30,
    });
  });

  it.each([
    ['no moov', box('ftyp', Buffer.from('isom')), 'the file holds 0 moov boxes, not one'],
    ['no video track', box('moov', trak('soun', mdhd0(1, 1), 1)), 'the file holds 0 video tracks, not one'],
    [
      'two video tracks',
      box('moov', trak('vide', mdhd0(1, 1), 1), trak('vide', mdhd0(1, 1), 1)),
      'the file holds 2 video tracks, not one',
    ],
    ['a zero timescale', box('moov', trak('vide', mdhd0(0, 1), 1)), 'the video track’s mdhd has a timescale of 0'],
    [
      'a box past its parent',
      Buffer.concat([Buffer.from([0, 0, 0, 99]), Buffer.from('moov')]),
      'the MP4 box moov at byte 0 claims 99 bytes, past its parent',
    ],
    ['a cut header', Buffer.from([0, 0, 0]), 'an MP4 box header at byte 0 runs past its parent'],
    [
      'a cut 64-bit size',
      Buffer.concat([Buffer.from([0, 0, 0, 1]), Buffer.from('moov'), Buffer.from([0, 0])]),
      "the MP4 box moov's 64-bit size runs past its parent",
    ],
    [
      'a track with no stsz',
      box('moov', box('trak', box('mdia', mdhd0(1, 1), hdlr('vide'), box('minf', box('stbl'))))),
      'stbl holds 0 stsz boxes, not one',
    ],
    ['an empty mdhd', box('moov', trak('vide', box('mdhd'), 1)), 'the video track’s mdhd is empty'],
    [
      'a short version-0 mdhd',
      box('moov', trak('vide', box('mdhd', Buffer.alloc(MDHD0.bytes - 1)), 1)),
      'the video track’s mdhd is 19 bytes, short of the 20 its fields need',
    ],
    [
      'a short version-1 mdhd',
      box('moov', trak('vide', box('mdhd', Buffer.from([1]), Buffer.alloc(MDHD1.bytes - 2)), 1)),
      'the video track’s version-1 mdhd is 31 bytes, short of the 32 its fields need',
    ],
    [
      'a short stsz',
      box('moov', box('trak', box('mdia', mdhd0(1, 1), hdlr('vide'), box('minf', box('stbl', box('stsz')))))),
      'the video track’s stsz is 0 bytes, short of the 12 its fields need',
    ],
    [
      'a short hdlr',
      box('moov', box('trak', box('mdia', mdhd0(1, 1), box('hdlr', Buffer.alloc(HDLR.bytes - 1))))),
      'a track’s hdlr is 11 bytes, short of the 12 its fields need',
    ],
  ])('refuses %s, naming it', (_, file, message) => {
    expect(() => mp4Video(file)).toThrow(new Error(message));
  });
});
