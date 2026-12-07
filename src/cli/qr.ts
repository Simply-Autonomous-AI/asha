// A small QR code encoder for `asha --login` (Cloud Connect 1, docs/plans/archive/cloud-connect-binding.md; the web plan's
// R18): the verification address drawn in the terminal, so a person without a browser on this machine can continue on
// a phone. Byte mode only, error correction level M (15% of codewords recoverable), versions 1 to 6 (up to 106 bytes;
// the address is about 50): versions 7 and up need version information blocks, which nothing here draws. Written from
// ISO/IEC 18004:2015 rather than taken as a dependency (the planning agent's choice, 2026-11-26): one short address is
// not worth a package, its lock file entry and its licence. Tested against segno 1.6.6's codes for each mask
// (tests/fixtures/cloud/qr-codes.json).

import { present } from '../shared/assert-present.js';

/** A QR code: `modules[y][x]` true for a dark module. */
export interface QrCode {
  readonly version: number;
  readonly mask: number;
  readonly size: number;
  readonly modules: readonly (readonly boolean[])[];
}

/** Level M's error correction per version (1-based): codewords per block and the number of blocks. */
const EC_M: readonly { readonly perBlock: number; readonly blocks: number }[] = [
  { perBlock: 10, blocks: 1 },
  { perBlock: 16, blocks: 1 },
  { perBlock: 26, blocks: 1 },
  { perBlock: 18, blocks: 2 },
  { perBlock: 24, blocks: 2 },
  { perBlock: 16, blocks: 4 },
];

export const MAX_VERSION = EC_M.length;

/** The format bits' error correction level field for M. */
const LEVEL_M_BITS = 0b00;
/** The byte mode indicator. */
const BYTE_MODE = 0b0100;
const MODE_BITS = 4;
/** The byte mode's character count field, versions 1 to 9. */
const COUNT_BITS = 8;
const BITS_PER_BYTE = 8;
const PAD_BYTES = [0xec, 0x11] as const;
/** The format information's BCH generator and mask (ISO/IEC 18004 Annex C). */
const FORMAT_GENERATOR = 0x537;
const FORMAT_MASK = 0x5412;
const FORMAT_DATA_BITS = 5;
const FORMAT_EC_BITS = 10;
/** GF(256)'s reducing polynomial, x^8 + x^4 + x^3 + x^2 + 1. */
const GF_POLY = 0x11d;
const GF_HIGH_BIT = 0x100;
const MASKS = 8;
const FINDER_RADIUS = 4;
const ALIGN_RADIUS = 2;
const TIMING = 6;
/** The size of version 1; each version adds 4. */
const BASE_SIZE = 17;
const SIZE_STEP = 4;
const PENALTY_RUN = 3;
const PENALTY_BLOCK = 3;
const PENALTY_FINDER = 40;
const PENALTY_BALANCE = 10;
const RUN_MIN = 5;

/** Whether `text` fits a code here: its UTF-8 bytes within version 6's 106 at level M. */
export function qrFits(text: string): boolean {
  const bytes = new TextEncoder().encode(text).length;
  return MODE_BITS + COUNT_BITS + bytes * BITS_PER_BYTE <= dataCodewords(MAX_VERSION) * BITS_PER_BYTE;
}

/** The data codewords a version holds at level M. */
function dataCodewords(version: number): number {
  return Math.floor(rawModules(version) / BITS_PER_BYTE) - ecOf(version).perBlock * ecOf(version).blocks;
}

function ecOf(version: number): { readonly perBlock: number; readonly blocks: number } {
  const ec = EC_M[version - 1];
  if (ec === undefined) throw new Error(`QR version ${String(version)} is outside 1 to ${String(MAX_VERSION)}`);
  return ec;
}

/**
 * The modules left for data and error correction once the function patterns and the format information are drawn:
 * ISO/IEC 18004 Table 1's count: (16v + 128)v + 64, less 25 for versions 2 to 6, whose one alignment pattern
 * covers 25 modules that the formula counts as free (it never overlaps a timing pattern at these versions). Version 1 is 208 (26 codewords); version 4, 807 (100 codewords).
 */
function rawModules(version: number): number {
  const all = (16 * version + 128) * version + 64;
  return version === 1 ? all : all - ONE_ALIGNMENT_MODULES;
}

/** One alignment pattern's 25 modules, as rawModules counts them out (versions 2 to 6 have one). */
const ONE_ALIGNMENT_MODULES = 25;

/** The alignment patterns' centre coordinates (versions 2 to 6 have one row and column beside 6). */
function alignmentPositions(version: number): readonly number[] {
  return version === 1 ? [] : [TIMING, BASE_SIZE + SIZE_STEP * version - 7];
}

/** The smallest version that holds `bytes` bytes at level M. */
function versionFor(bytes: number): number {
  for (let version = 1; version <= MAX_VERSION; version += 1)
    if (MODE_BITS + COUNT_BITS + bytes * BITS_PER_BYTE <= dataCodewords(version) * BITS_PER_BYTE) return version;
  throw new Error(`${String(bytes)} bytes do not fit a QR code of version ${String(MAX_VERSION)} at level M`);
}

/** The data codewords: mode, count, the bytes, the terminator and padding. */
function dataOf(bytes: Uint8Array, version: number): number[] {
  const bits: number[] = [];
  const push = (value: number, length: number): void => {
    for (let i = length - 1; i >= 0; i -= 1) bits.push((value >>> i) & 1);
  };
  push(BYTE_MODE, MODE_BITS);
  push(bytes.length, COUNT_BITS);
  for (const byte of bytes) push(byte, BITS_PER_BYTE);
  const capacity = dataCodewords(version) * BITS_PER_BYTE;
  push(0, Math.min(MODE_BITS, capacity - bits.length));
  push(0, (BITS_PER_BYTE - (bits.length % BITS_PER_BYTE)) % BITS_PER_BYTE);
  const codewords: number[] = [];
  for (let i = 0; i < bits.length; i += BITS_PER_BYTE)
    codewords.push(bits.slice(i, i + BITS_PER_BYTE).reduce((acc, bit) => (acc << 1) | bit, 0));
  const pads = dataCodewords(version) - codewords.length;
  for (let pad = 0; pad < pads; pad += 1) codewords.push(present(PAD_BYTES[pad % 2], 'a pad byte'));
  return codewords;
}

/** x * y in GF(256). */
function gfMultiply(x: number, y: number): number {
  let product = 0;
  for (let i = BITS_PER_BYTE - 1; i >= 0; i -= 1) {
    product = (product << 1) ^ ((product >>> (BITS_PER_BYTE - 1)) * GF_POLY);
    product ^= ((y >>> i) & 1) * x;
  }
  return product & (GF_HIGH_BIT - 1);
}

/** The Reed–Solomon generator of `degree`: the product of (x − α^i), i from 0, highest coefficient left out. */
function rsDivisor(degree: number): number[] {
  const divisor = Array<number>(degree).fill(0);
  divisor[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i += 1) {
    for (let j = 0; j < degree; j += 1) {
      // The coefficient past the highest is 0: the generator's leading 1 is left out.
      const above = j + 1 < degree ? present(divisor[j + 1], 'a generator coefficient') : 0;
      divisor[j] = gfMultiply(present(divisor[j], 'a generator coefficient'), root) ^ above;
    }
    root = gfMultiply(root, 2);
  }
  return divisor;
}

/** The error correction codewords of one block. */
function rsRemainder(data: readonly number[], divisor: readonly number[]): number[] {
  const remainder = Array<number>(divisor.length).fill(0);
  for (const byte of data) {
    const factor = byte ^ present(remainder.shift(), "the remainder's first codeword");
    remainder.push(0);
    for (let i = 0; i < divisor.length; i += 1)
      remainder[i] =
        present(remainder[i], 'a remainder codeword') ^
        gfMultiply(present(divisor[i], 'a generator coefficient'), factor);
  }
  return remainder;
}

/** The final codeword sequence: the blocks' data interleaved, then their error correction interleaved. */
function codewordsOf(data: readonly number[], version: number): number[] {
  const { perBlock, blocks } = ecOf(version);
  const divisor = rsDivisor(perBlock);
  const blockLength = data.length / blocks;
  const dataBlocks = Array.from({ length: blocks }, (_, b) => data.slice(b * blockLength, (b + 1) * blockLength));
  const ecBlocks = dataBlocks.map((block) => rsRemainder(block, divisor));
  const out: number[] = [];
  // Every block of versions 1 to 6 at level M is the same length, so each index is in each block.
  for (let i = 0; i < blockLength; i += 1)
    for (const block of dataBlocks) out.push(present(block[i], 'a data codeword'));
  for (let i = 0; i < perBlock; i += 1) for (const block of ecBlocks) out.push(present(block[i], 'an EC codeword'));
  return out;
}

/** Whether mask `mask` inverts the module at (x, y) (ISO/IEC 18004 Table 10). */
const MASK_RULES: readonly ((x: number, y: number) => boolean)[] = [
  (x, y) => (x + y) % 2 === 0,
  (_x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

/** A code under construction: its modules and which of them are function patterns. */
class Grid {
  readonly modules: boolean[][];
  readonly reserved: boolean[][];

  constructor(readonly size: number) {
    this.modules = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
    this.reserved = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  }

  /** Sets a function module. */
  fix(x: number, y: number, dark: boolean): void {
    const row = this.modules[y];
    const reservedRow = this.reserved[y];
    if (row === undefined || reservedRow === undefined || x < 0 || x >= this.size) return;
    row[x] = dark;
    reservedRow[x] = true;
  }

  at(x: number, y: number): boolean {
    return this.modules[y]?.[x] ?? false;
  }
}

function drawFunctionPatterns(grid: Grid, version: number): void {
  const { size } = grid;
  for (let i = 0; i < size; i += 1) {
    grid.fix(TIMING, i, i % 2 === 0);
    grid.fix(i, TIMING, i % 2 === 0);
  }
  for (const [cx, cy] of [
    [3, 3],
    [size - 4, 3],
    [3, size - 4],
  ] as const)
    for (let dy = -FINDER_RADIUS; dy <= FINDER_RADIUS; dy += 1)
      for (let dx = -FINDER_RADIUS; dx <= FINDER_RADIUS; dx += 1) {
        const ring = Math.max(Math.abs(dx), Math.abs(dy));
        grid.fix(cx + dx, cy + dy, ring !== 2 && ring !== FINDER_RADIUS);
      }
  const positions = alignmentPositions(version);
  const last = positions.length - 1;
  positions.forEach((cy, i) => {
    positions.forEach((cx, j) => {
      // The three corners a finder pattern holds get no alignment pattern.
      if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) return;
      drawAlignment(grid, cx, cy);
    });
  });
  drawFormatBits(grid, 0);
}

/** One 5×5 alignment pattern centred on (cx, cy). */
function drawAlignment(grid: Grid, cx: number, cy: number): void {
  for (let dy = -ALIGN_RADIUS; dy <= ALIGN_RADIUS; dy += 1)
    for (let dx = -ALIGN_RADIUS; dx <= ALIGN_RADIUS; dx += 1)
      grid.fix(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
}

/** The 15 format bits of level M and `mask`, with their BCH code, masked. */
function formatBits(mask: number): number {
  const data = (LEVEL_M_BITS << 3) | mask;
  let remainder = data;
  for (let i = 0; i < FORMAT_EC_BITS; i += 1)
    remainder = (remainder << 1) ^ ((remainder >>> (FORMAT_EC_BITS - 1)) * FORMAT_GENERATOR);
  return ((data << FORMAT_EC_BITS) | remainder) ^ FORMAT_MASK;
}

/** Draws both copies of the format information, and the dark module. */
function drawFormatBits(grid: Grid, mask: number): void {
  const bits = formatBits(mask);
  const bit = (i: number): boolean => ((bits >>> i) & 1) === 1;
  const { size } = grid;
  for (let i = 0; i <= FORMAT_DATA_BITS; i += 1) grid.fix(8, i, bit(i));
  grid.fix(8, 7, bit(6));
  grid.fix(8, 8, bit(7));
  grid.fix(7, 8, bit(8));
  for (let i = 9; i < 15; i += 1) grid.fix(14 - i, 8, bit(i));
  for (let i = 0; i < 8; i += 1) grid.fix(size - 1 - i, 8, bit(i));
  for (let i = 8; i < 15; i += 1) grid.fix(8, size - 15 + i, bit(i));
  grid.fix(8, size - 8, true);
}

/** Places the codewords in the zigzag, two columns at a time, skipping the vertical timing pattern. */
function drawCodewords(grid: Grid, codewords: readonly number[]): void {
  const bits = codewords.length * BITS_PER_BYTE;
  let i = 0;
  for (const [x, y] of zigzag(grid.size)) {
    if (grid.reserved[y]?.[x] === true || i >= bits) continue;
    const bit = ((present(codewords[i >>> 3], 'a codeword') >>> (7 - (i & 7))) & 1) === 1;
    present(grid.modules[y], 'a module row')[x] = bit;
    i += 1;
  }
}

/** The data modules' order (ISO/IEC 18004 §7.7.3): column pairs from the right, up then down, past the timing column. */
function* zigzag(size: number): Generator<readonly [number, number]> {
  for (let right = size - 1; right >= 1; right -= 2) {
    const column = right <= TIMING ? right - 1 : right;
    const upward = ((column + 1) & 2) === 0;
    for (let vert = 0; vert < size; vert += 1)
      for (let j = 0; j < 2; j += 1) yield [column - j, upward ? size - 1 - vert : vert];
  }
}

function applyMask(grid: Grid, mask: number): void {
  const rule = MASK_RULES[mask];
  if (rule === undefined) throw new Error(`QR mask ${String(mask)} is outside 0 to 7`);
  for (let y = 0; y < grid.size; y += 1)
    for (let x = 0; x < grid.size; x += 1) {
      const row = grid.modules[y];
      if (row !== undefined && grid.reserved[y]?.[x] !== true && rule(x, y)) row[x] = !(row[x] ?? false);
    }
}

/** A line's N1 and N3 penalties: runs of five or more, and the 1:1:3:1:1 finder shape beside four light modules. */
function linePenalty(line: readonly boolean[]): number {
  let penalty = 0;
  let start = 0;
  for (let i = 1; i <= line.length; i += 1) {
    if (i < line.length && line[i] === line[i - 1]) continue;
    const run = i - start;
    if (run >= RUN_MIN) penalty += PENALTY_RUN + (run - RUN_MIN);
    start = i;
  }
  // Light beyond the edges, as the quiet zone is.
  const padded = [...Array<boolean>(4).fill(false), ...line, ...Array<boolean>(4).fill(false)];
  const core = [true, false, true, true, true, false, true];
  for (let i = 0; i + core.length <= padded.length; i += 1) {
    if (!core.every((dark, k) => padded[i + k] === dark)) continue;
    const before = padded.slice(Math.max(0, i - 4), i);
    const after = padded.slice(i + core.length, i + core.length + 4);
    if ((before.length === 4 && before.every((d) => !d)) || (after.length === 4 && after.every((d) => !d)))
      penalty += PENALTY_FINDER;
  }
  return penalty;
}

/** The mask penalty of ISO/IEC 18004 §7.8.3: N1 to N4. */
export function penalty(modules: readonly (readonly boolean[])[]): number {
  const size = modules.length;
  const rows = modules.map((row) => [...row]);
  const columns = Array.from({ length: size }, (_, x) => rows.map((row) => row[x] ?? false));
  let score = [...rows, ...columns].reduce((sum, line) => sum + linePenalty(line), 0);
  for (let y = 0; y + 1 < size; y += 1)
    for (let x = 0; x + 1 < size; x += 1) {
      const c = rows[y]?.[x];
      if (c === rows[y]?.[x + 1] && c === rows[y + 1]?.[x] && c === rows[y + 1]?.[x + 1]) score += PENALTY_BLOCK;
    }
  const dark = rows.reduce((sum, row) => sum + row.filter(Boolean).length, 0);
  const total = size * size;
  score += Math.floor(Math.abs(dark * 100 - total * 50) / (total * 5)) * PENALTY_BALANCE;
  return score;
}

/**
 * The QR code of `text` (its UTF-8 bytes) at level M, in the smallest version that holds it. `mask` forces a mask;
 * without it, the mask of least penalty is chosen, the lowest on a tie.
 */
export function encodeQr(text: string, options: { readonly mask?: number } = {}): QrCode {
  const bytes = new TextEncoder().encode(text);
  const version = versionFor(bytes.length);
  const codewords = codewordsOf(dataOf(bytes, version), version);
  const build = (mask: number): Grid => {
    const grid = new Grid(BASE_SIZE + SIZE_STEP * version);
    drawFunctionPatterns(grid, version);
    drawCodewords(grid, codewords);
    applyMask(grid, mask);
    drawFormatBits(grid, mask);
    return grid;
  };
  let chosen = options.mask;
  if (chosen === undefined) {
    const scores = Array.from({ length: MASKS }, (_, mask) => penalty(build(mask).modules));
    chosen = scores.indexOf(Math.min(...scores));
  }
  const grid = build(chosen);
  return { version, mask: chosen, size: grid.size, modules: grid.modules };
}

/** A line's character for its top and bottom modules: index 2 for a dark top, 1 for a dark bottom. */
const HALF_BLOCKS = [' ', '▄', '▀', '█'] as const;

/** The quiet zone around a code, in modules (ISO/IEC 18004 asks for 4). */
export const QUIET_ZONE = 4;

/**
 * A code drawn for a terminal, two module rows to a line with half blocks: a dark module is the text's colour, a light
 * one the background's, the quiet zone included — read as printed on a light background, and inverted on a dark one,
 * which phones' scanners read too. No control character, so the CLI's scrubbing leaves it whole.
 */
export function renderQr(code: QrCode): string {
  const span = code.size + 2 * QUIET_ZONE;
  const dark = (x: number, y: number): boolean => code.modules[y - QUIET_ZONE]?.[x - QUIET_ZONE] ?? false;
  const lines: string[] = [];
  for (let y = 0; y < span; y += 2) {
    let line = '';
    for (let x = 0; x < span; x += 1) {
      const top = dark(x, y);
      const bottom = dark(x, y + 1);
      line += present(HALF_BLOCKS[(top ? 2 : 0) + (bottom ? 1 : 0)], 'a half block');
    }
    lines.push(line.trimEnd());
  }
  return `${lines.join('\n')}\n`;
}
