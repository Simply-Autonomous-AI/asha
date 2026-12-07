// The QR encoder of `asha --login` (docs/plans/archive/cloud-connect-binding.md; the web plan's R18, A8): against a reference
// encoder's codes, segno 1.6.6, kept in tests/fixtures/cloud/qr-codes.json — every version 1 to 6, at each of the 8
// masks, module for module (made by tests/fixtures/cloud/make-qr-codes.py from segno's encoder steps) — then its own
// mask choice, its bounds, and the terminal drawing.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { MAX_VERSION, QUIET_ZONE, encodeQr, penalty, renderQr } from '../../src/cli/qr.js';

interface Case {
  readonly text: string;
  readonly version: number;
  readonly segnoMask: number;
  readonly masks: readonly (readonly string[])[];
}

const FIXTURE = JSON.parse(
  readFileSync(join(import.meta.dirname, '..', 'fixtures', 'cloud', 'qr-codes.json'), 'utf8'),
) as { readonly cases: readonly Case[] };

const rows = (modules: readonly (readonly boolean[])[]): string[] =>
  modules.map((row) => row.map((dark) => (dark ? '1' : '0')).join(''));

describe('the QR encoder against segno 1.6.6 (R18)', () => {
  it('covers versions 1 to 6, the beta binding address among them', () => {
    expect(FIXTURE.cases.map((c) => c.version)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(FIXTURE.cases.map((c) => c.text)).toContain('https://test.simplyautonomous.ai/account/hosts/bind');
  });

  for (const c of FIXTURE.cases)
    it(`draws ${JSON.stringify(c.text.slice(0, 40))} (version ${String(c.version)}) as segno does at every mask`, () => {
      c.masks.forEach((expected, mask) => {
        const code = encodeQr(c.text, { mask });
        expect([code.version, code.mask, code.size]).toEqual([c.version, mask, 17 + 4 * c.version]);
        expect(rows(code.modules)).toEqual(expected);
      });
    });

  it('chooses the mask of least penalty, lowest on a tie, and the code is that mask’s', () => {
    for (const c of FIXTURE.cases) {
      const scores = c.masks.map((m) => penalty(m.map((row) => Array.from(row, (ch) => ch === '1'))));
      const code = encodeQr(c.text);
      expect(code.mask).toBe(scores.indexOf(Math.min(...scores)));
      expect(rows(code.modules)).toEqual(c.masks[code.mask]);
    }
  });
});

describe('the penalty (ISO/IEC 18004 §7.8.3)', () => {
  it('scores a 6×6 all-light block: runs, 2×2 blocks, the balance', () => {
    const light = Array.from({ length: 6 }, () => Array<boolean>(6).fill(false));
    // N1: 12 lines of 6, each 3 + 1 = 48; N2: 25 blocks × 3 = 75; N3: none; N4: 50% off, 10 steps × 10 = 100.
    expect(penalty(light)).toBe(48 + 75 + 100);
  });

  it('scores the finder shape beside four light modules, at 40', () => {
    // 11×11 light but for row 0. With the shape 1011101 then four light: N1 90 in rows, 94 in columns; N2 93 blocks
    // × 3 = 279; N3 40; N4 5 dark of 121, 9 steps × 10 = 90.
    const square = (first: readonly number[]): boolean[][] =>
      Array.from({ length: 11 }, (_, y) => Array.from({ length: 11 }, (_x, x) => y === 0 && first[x] === 1));
    expect(penalty(square([1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0]))).toBe(90 + 94 + 279 + 40 + 90);
    // Broken to 1011001: no shape; one more light column (95), one more light pair (94 blocks, 282), 4 dark (still 90).
    expect(penalty(square([1, 0, 1, 1, 0, 0, 1, 0, 0, 0, 0]))).toBe(90 + 95 + 282 + 0 + 90);
  });
});

describe('the bounds', () => {
  it(`refuses more than version ${String(MAX_VERSION)} holds at level M: 106 bytes fit, 107 do not`, () => {
    expect(encodeQr('a'.repeat(106)).version).toBe(6);
    expect(() => encodeQr('a'.repeat(107))).toThrow('107 bytes do not fit a QR code of version 6 at level M');
  });

  it('refuses a mask outside 0 to 7', () => {
    expect(() => encodeQr('asha', { mask: 8 })).toThrow('QR mask 8 is outside 0 to 7');
  });
});

describe('the terminal drawing', () => {
  it('draws two module rows a line in half blocks, a 4-module quiet zone around, no control character', () => {
    const code = encodeQr('asha');
    const text = renderQr(code);
    const lines = text.split('\n').slice(0, -1);
    // 21 modules + 8 of quiet zone = 29 rows, drawn as 15 lines.
    expect(lines).toHaveLength(Math.ceil((code.size + 2 * QUIET_ZONE) / 2));
    expect(lines.slice(0, 2)).toEqual(['', '']);
    // The finders' top edge: row 4 (the first code row) is the bottom half of line 2.
    // Line 2 is code rows 0 and 1: the finders' top edge over their second row; line 3, rows 2 and 3, their centres.
    expect(lines[2]?.startsWith('    █▀▀▀▀▀█ ')).toBe(true);
    expect(lines[2]?.endsWith(' █▀▀▀▀▀█')).toBe(true);
    expect(lines[3]?.startsWith('    █ ███ █ ')).toBe(true);
    expect(new Set(Array.from(text.split('\n').join('')))).toEqual(new Set([' ', '▀', '▄', '█']));
  });
});
