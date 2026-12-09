// The SHA-256 the portal's page takes a slice at a time (src/shared/sha256.ts; 2026-12-07: a picked picture of any
// size is never read whole), against FIPS 180-2's own examples and Node's createHash for every padding case and a
// split at every place; and the upload's answer bound, which grows with its bytes (src/shared/timing.ts).

import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { Sha256 } from '../../src/shared/sha256.js';
import { UPLOAD_ANSWER_MS, uploadAnswerMs } from '../../src/shared/timing.js';

const node = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
/** Byte i is (i * 31 + 7) mod 256. */
const filled = (size: number): Buffer => Buffer.from(Array.from({ length: size }, (_, i) => (i * 31 + 7) % 256));

describe('Sha256 (FIPS 180-4 §6.2)', () => {
  it("gives FIPS 180-2's digests of '' , 'abc' and the 448-bit message", () => {
    const hex = (text: string): string => new Sha256().update(Buffer.from(text)).hex();
    expect([hex(''), hex('abc'), hex('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')]).toEqual([
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
      '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
    ]);
  });

  it('agrees with createHash for every length across two blocks, fed in two pieces split at every place', () => {
    const bytes = filled(130);
    const wrong = Array.from({ length: 131 }, (_, n) => n).flatMap((n) =>
      Array.from({ length: n + 1 }, (_, at) => at)
        .filter((at) => {
          const hash = new Sha256();
          hash.update(bytes.subarray(0, at)).update(bytes.subarray(at, n));
          return hash.hex() !== node(bytes.subarray(0, n));
        })
        .map((at) => `${String(n)}@${String(at)}`),
    );
    expect(wrong).toEqual([]);
  });

  it('agrees with createHash on 9,000,001 bytes fed in slices of 4 MiB, as the page feeds a file', () => {
    const bytes = filled(9_000_001);
    const hash = new Sha256();
    for (let at = 0; at < bytes.length; at += 4_194_304) hash.update(bytes.subarray(at, at + 4_194_304));
    expect(hash.hex()).toBe(node(bytes));
  });
});

describe("an upload's answer bound (2026-12-07: no largest upload)", () => {
  it('is 260 s and the bytes at half a megabyte a second', () => {
    expect(UPLOAD_ANSWER_MS).toBe(260_000);
    expect([0, 1, 25_000_000, 200_000_000].map(uploadAnswerMs)).toEqual([260_000, 260_001, 310_000, 660_000]);
  });
});
