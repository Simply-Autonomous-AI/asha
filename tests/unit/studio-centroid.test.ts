// The placement scenario's red-region measure (tests/studio/centroid.ts; docs/plans/archive/image-generation.md R48, A73): on
// PNGs written here from a rule — a white field with one red block, a field with none, a block too small, one exactly at
// the bound — the centroid exactly as fractions of the width and height, the share exactly, and no region said with its
// share. The PNGs are encoded here with node:zlib, each scanline under one of PNG's five filters in turn, so the
// decoder's every filter is read back; no interpreter is needed (the short unit-test review of 25eedfc68, R1-REL-001).

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';

import { afterAll, describe, expect, it } from 'vitest';

import { decodePng, redRegion } from '../studio/centroid.js';

const dir = mkdtempSync(join(tmpdir(), 'asha-centroid-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const WIDTH = 100;
const HEIGHT = 50;
const RED = [200, 20, 30];
const WHITE = [255, 255, 255];

/** CRC-32 of PNG chunks (the PNG specification, annex D). */
const crc32 = (bytes: Buffer): number =>
  (bytes.reduce(
    (c, b) =>
      Array.from({ length: 8 }).reduce<number>(
        (x) => (x & 1 ? (0xedb88320 ^ (x >>> 1)) >>> 0 : x >>> 1),
        (c ^ b) >>> 0,
      ),
    0xffffffff,
  ) ^
    0xffffffff) >>>
  0;

const chunk = (type: string, data: Buffer): Buffer => {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'latin1'), data])), 0);
  return Buffer.concat([head, data, crc]);
};

const paeth = (a: number, b: number, c: number): number => {
  const p = a + b - c;
  const [pa, pb, pc] = [Math.abs(p - a), Math.abs(p - b), Math.abs(p - c)];
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
};

/** A PNG of `pixels` (rows of channel bytes), scanline y filtered with type y mod 5. */
function png(
  pixels: readonly (readonly number[])[],
  channels: number,
  colour: number,
  depth = 8,
  interlace = 0,
): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(WIDTH, 0);
  header.writeUInt32BE(pixels.length, 4);
  header.writeUInt8(depth, 8);
  header.writeUInt8(colour, 9);
  header.writeUInt8(interlace, 12);
  const raw = pixels.flatMap((row, y) => {
    const kind = y % 5;
    const above = pixels[y - 1] ?? row.map(() => 0);
    return [
      kind,
      ...row.map((x, i) => {
        const left = i >= channels ? (row[i - channels] ?? 0) : 0;
        const up = y === 0 ? 0 : (above[i] ?? 0);
        const corner = y === 0 || i < channels ? 0 : (above[i - channels] ?? 0);
        const p = [0, left, up, Math.floor((left + up) / 2), paeth(left, up, corner)][kind] ?? 0;
        return (x - p) & 0xff;
      }),
    ];
  });
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.from(raw))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** A 100 by 50 white picture with the red block [x0, x1) by [y0, y1), as RGB or RGBA, written to `name`. */
function picture(name: string, block: readonly [number, number, number, number] | undefined, alpha = false): string {
  const rows = Array.from({ length: HEIGHT }, (_, y) =>
    Array.from({ length: WIDTH }, (_, x) => {
      const inside = block !== undefined && x >= block[0] && x < block[1] && y >= block[2] && y < block[3];
      return [...(inside ? RED : WHITE), ...(alpha ? [255] : [])];
    }).flat(),
  );
  const path = join(dir, name);
  writeFileSync(path, png(rows, alpha ? 4 : 3, alpha ? 6 : 2));
  return path;
}

describe('redRegion', () => {
  it('a red block: its centroid and share exactly, RGB or RGBA; a white field and a speck: no region, the share said', () => {
    const block = picture('block.png', [10, 20, 30, 40]);
    const white = picture('white.png', undefined);
    const speck = picture('speck.png', [0, 3, 0, 3]);
    expect(redRegion(block)).toEqual({ ok: true, region: { x: 0.145, y: 0.69, share: 0.02 } });
    expect(redRegion(picture('block-rgba.png', [10, 20, 30, 40], true))).toEqual({
      ok: true,
      region: { x: 0.145, y: 0.69, share: 0.02 },
    });
    expect(redRegion(white)).toEqual({
      ok: false,
      why: `${white}: red pixels are 0.0000 of the picture, under 0.002`,
    });
    expect(redRegion(speck)).toEqual({
      ok: false,
      why: `${speck}: red pixels are 0.0018 of the picture, under 0.002`,
    });
  });

  it('a red region of exactly the bound’s share is a region (R1-SEM-006)', () => {
    // 10 of 5,000 pixels: 0.002 exactly.
    expect(redRegion(picture('bound.png', [90, 100, 49, 50]))).toEqual({
      ok: true,
      region: { x: 0.945, y: 0.98, share: 0.002 },
    });
  });

  it('decodes every filter type back to the pixels written', () => {
    const rows = Array.from({ length: 10 }, (_, y) =>
      Array.from({ length: WIDTH * 3 }, (_, i) => (i * 7 + y * 31) & 0xff),
    );
    expect(decodePng(png(rows, 3, 2))).toEqual({
      width: WIDTH,
      height: 10,
      channels: 3,
      data: new Uint8Array(rows.flat()),
    });
  });

  it('throws on a file that is no PNG it reads, naming why (R1-SEM-006)', () => {
    const rows = [Array.from({ length: WIDTH * 3 }, () => 0)];
    const text = join(dir, 'notes.txt');
    writeFileSync(text, 'not a picture');
    expect(() => redRegion(text)).toThrow(`${text} is not a PNG`);
    expect(() => decodePng(png(rows, 3, 2, 16), 'deep.png')).toThrow(
      'deep.png is a PNG of bit depth 16, colour type 2, interlace 0: only 8-bit RGB or RGBA, not interlaced, is read',
    );
    expect(() => decodePng(png(rows, 3, 2, 8, 1), 'laced.png')).toThrow(
      'laced.png is a PNG of bit depth 8, colour type 2, interlace 1: only 8-bit RGB or RGBA, not interlaced, is read',
    );
    expect(() => decodePng(png([rows[0]?.slice(0, 30) ?? []], 3, 2), 'short.png')).toThrow(
      "short.png's image data is 31 bytes, not 301",
    );
    expect(() => decodePng(Buffer.from('89504e470d0a1a0a', 'hex'), 'bare.png')).toThrow('bare.png has no IHDR chunk');
  });
});
