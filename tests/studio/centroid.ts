// Where a picture's red region is (docs/plans/archive/image-generation.md R48, A73): the deterministic check beside the critic's
// verdict in the placement scenario — the centroid of the red pixels, as fractions of the picture's width and height
// from its top-left corner, and their share of the picture. A pixel is red when its red channel is over 120 and over
// twice each of the other two. Fewer red pixels than RED_SHARE_MIN of the picture is no red region: said, never
// guessed. The PNG is decoded here, with node:zlib, so the measure needs no interpreter (the short unit-test review of
// 25eedfc68, R1-REL-001: it ran Homebrew's Python with Pillow, which a machine without them does not have): 8-bit RGB
// or RGBA, not interlaced — what the image engines write; any other PNG throws, naming what it is.

import { readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';

/** The least share of the picture's pixels that is a red region: a ball, not a speck. */
const RED_SHARE_MIN = 0.002;
/** The share's digits in a refusal. */
const SHARE_DIGITS = 4;
/** A red pixel: its red channel over this, and over this many times each of the others. */
const RED_MIN = 120;
const RED_OVER = 2;

/** A PNG file's first eight bytes (the PNG specification, section 5.2). */
const SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');
/** The colour types this reads (section 11.2.2), by their channels per pixel. */
const COLOUR_RGB = 2;
const COLOUR_RGBA = 6;
const RGB_CHANNELS = 3;
const RGBA_CHANNELS = 4;
const CHANNELS = new Map([
  [COLOUR_RGB, RGB_CHANNELS],
  [COLOUR_RGBA, RGBA_CHANNELS],
]);
/** A chunk's length and type before its data, and its CRC after (section 5.3). */
const CHUNK_HEAD = 8;
const CHUNK_TYPE_AT = 4;
const CHUNK_CRC = 4;
/** IHDR's fields' offsets in its data (section 11.2.2). */
const IHDR_WIDTH = 0;
const IHDR_HEIGHT = 4;
const IHDR_DEPTH = 8;
const IHDR_COLOUR = 9;
const IHDR_INTERLACE = 12;
/** The one bit depth this reads. */
const DEPTH = 8;
/** A byte's mask. */
const BYTE = 0xff;
/** The filter types of a scanline (section 9.2). */
const FILTER_NONE = 0;
const FILTER_SUB = 1;
const FILTER_UP = 2;
const FILTER_AVERAGE = 3;
const FILTER_PAETH = 4;
/** The Average filter's mean is of two neighbours. */
const AVERAGE_OF = 2;
/** A pixel's green and blue channels after its red. */
const GREEN = 1;
const BLUE = 2;

/** A decoded picture: its size, its channels per pixel and its pixels' bytes, row after row. */
export interface Pixels {
  readonly width: number;
  readonly height: number;
  readonly channels: number;
  readonly data: Uint8Array;
}

/** The Paeth predictor (section 9.4). */
function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** One byte's prediction from its neighbours: left, up and up-left, by the scanline's filter type. */
function predicted(kind: number, left: number, up: number, corner: number): number {
  const byKind = new Map([
    [FILTER_NONE, 0],
    [FILTER_SUB, left],
    [FILTER_UP, up],
    [FILTER_AVERAGE, Math.floor((left + up) / AVERAGE_OF)],
    [FILTER_PAETH, paeth(left, up, corner)],
  ]);
  const value = byKind.get(kind);
  if (value === undefined) throw new Error(`a scanline's filter type ${String(kind)} is none of PNG's five`);
  return value;
}

/** One scanline's bytes unfiltered, `filtered` its bytes after the filter type, `above` the row above's (zeros for
 * the first row), `bpp` the bytes per pixel. */
function unfiltered(kind: number, filtered: Uint8Array, above: Uint8Array, bpp: number): Uint8Array {
  return filtered.reduce((row, x, i) => {
    const left = i >= bpp ? (row[i - bpp] ?? 0) : 0;
    const corner = i >= bpp ? (above[i - bpp] ?? 0) : 0;
    row.set([(x + predicted(kind, left, above[i] ?? 0, corner)) & BYTE], i);
    return row;
  }, new Uint8Array(filtered.length));
}

/** The chunks of a PNG after its signature, up to IEND: each one's type and data. */
function chunksOf(bytes: Buffer, at: number): readonly { readonly type: string; readonly data: Buffer }[] {
  if (at + CHUNK_HEAD > bytes.length) return [];
  const length = bytes.readUInt32BE(at);
  const type = bytes.toString('latin1', at + CHUNK_TYPE_AT, at + CHUNK_HEAD);
  const data = bytes.subarray(at + CHUNK_HEAD, at + CHUNK_HEAD + length);
  if (type === 'IEND') return [{ type, data }];
  return [{ type, data }, ...chunksOf(bytes, at + CHUNK_HEAD + length + CHUNK_CRC)];
}

/** The PNG at `bytes` decoded; throws on anything but an 8-bit RGB or RGBA PNG that is not interlaced. */
export function decodePng(bytes: Buffer, name = 'the picture'): Pixels {
  if (!bytes.subarray(0, SIGNATURE.length).equals(SIGNATURE)) throw new Error(`${name} is not a PNG`);
  const chunks = chunksOf(bytes, SIGNATURE.length);
  const header = chunks.find((c) => c.type === 'IHDR')?.data;
  if (header === undefined) throw new Error(`${name} has no IHDR chunk`);
  const width = header.readUInt32BE(IHDR_WIDTH);
  const height = header.readUInt32BE(IHDR_HEIGHT);
  const depth = header.readUInt8(IHDR_DEPTH);
  const colour = header.readUInt8(IHDR_COLOUR);
  const interlace = header.readUInt8(IHDR_INTERLACE);
  const channels = CHANNELS.get(colour);
  if (depth !== DEPTH || channels === undefined || interlace !== 0)
    throw new Error(
      `${name} is a PNG of bit depth ${String(depth)}, colour type ${String(colour)}, interlace ${String(interlace)}: only 8-bit RGB or RGBA, not interlaced, is read`,
    );
  const raw = inflateSync(Buffer.concat(chunks.filter((c) => c.type === 'IDAT').map((c) => c.data)));
  const stride = width * channels;
  if (raw.length !== height * (stride + 1))
    throw new Error(`${name}'s image data is ${String(raw.length)} bytes, not ${String(height * (stride + 1))}`);
  const rows = Array.from({ length: height }, (_, y) => y).reduce<Uint8Array[]>((done, y) => {
    const start = y * (stride + 1);
    const above = done.at(-1) ?? new Uint8Array(stride);
    return [...done, unfiltered(raw[start] ?? 0, raw.subarray(start + 1, start + 1 + stride), above, channels)];
  }, []);
  const data = new Uint8Array(height * stride);
  rows.forEach((row, y) => {
    data.set(row, y * stride);
  });
  return { width, height, channels, data };
}

/** The red region of a picture: its centroid as fractions of the width and height, and its share of the pixels. */
export interface RedRegion {
  readonly x: number;
  readonly y: number;
  readonly share: number;
}

/** The red region of the PNG at `path`, or why there is none. Throws when the file is no PNG this reads. */
export function redRegion(
  path: string,
): { readonly ok: true; readonly region: RedRegion } | { readonly ok: false; readonly why: string } {
  const { width, height, channels, data } = decodePng(readFileSync(path), path);
  const sum = Array.from({ length: width * height }, (_, i) => i).reduce(
    (s, i) => {
      const r = data[i * channels] ?? 0;
      const g = data[i * channels + GREEN] ?? 0;
      const b = data[i * channels + BLUE] ?? 0;
      return r > RED_MIN && r > RED_OVER * g && r > RED_OVER * b
        ? { x: s.x + (i % width), y: s.y + Math.floor(i / width), n: s.n + 1 }
        : s;
    },
    { x: 0, y: 0, n: 0 },
  );
  const share = sum.n / (width * height);
  if (sum.n === 0 || share < RED_SHARE_MIN)
    return {
      ok: false,
      why: `${path}: red pixels are ${share.toFixed(SHARE_DIGITS)} of the picture, under ${String(RED_SHARE_MIN)}`,
    };
  return { ok: true, region: { x: sum.x / sum.n / width, y: sum.y / sum.n / height, share } };
}
