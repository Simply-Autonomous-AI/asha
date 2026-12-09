// SHA-256 taken a piece at a time (FIPS 180-4 §6.2), for the portal's page, which hashes a picked file of any size
// (2026-12-07, the owner: "it should not have any such limit. Some phones take photos at up to 200 MBs."). A browser's
// `crypto.subtle.digest` takes the whole input at once, so a 200 MB picture would be read into memory whole; this is
// fed slices instead. Browser-safe: it imports nothing. Node's own `createHash` is what the daemon uses.

/** The round constants: the first 32 bits of the fractional parts of the cube roots of the first 64 primes. */
const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
  0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
  0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
  0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
  0xc67178f2,
]);
/** The initial hash value: the first 32 bits of the fractional parts of the square roots of the first 8 primes. */
const H0 = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
const BLOCK = 64;
const ROUNDS = 64;
const WORDS = 16;
/** The padding's first byte, and the place its 64-bit length starts in the last block. */
const PAD = 0x80;
const LENGTH_AT = 56;
const BITS_PER_BYTE = 8;
const TWO_TO_32 = 4_294_967_296;
const HEX = 16;
const HEX_DIGITS = 8;

const rotr = (x: number, n: number): number => (x >>> n) | (x << (32 - n));

/** An SHA-256 fed in pieces: `update` as often as wanted, then `hex` once. */
export class Sha256 {
  private readonly h = Uint32Array.from(H0);
  private readonly w = new Uint32Array(ROUNDS);
  /** The bytes of a block not yet full. */
  private readonly tail = new Uint8Array(BLOCK);
  private tailLength = 0;
  private length = 0;

  update(bytes: Uint8Array): this {
    this.length += bytes.length;
    let at = 0;
    if (this.tailLength > 0) {
      const take = Math.min(BLOCK - this.tailLength, bytes.length);
      this.tail.set(bytes.subarray(0, take), this.tailLength);
      this.tailLength += take;
      at = take;
      if (this.tailLength < BLOCK) return this;
      this.block(this.tail, 0);
      this.tailLength = 0;
    }
    for (; at + BLOCK <= bytes.length; at += BLOCK) this.block(bytes, at);
    this.tail.set(bytes.subarray(at), 0);
    this.tailLength = bytes.length - at;
    return this;
  }

  /** The digest in lower-case hex; the hash is spent. */
  hex(): string {
    const bits = this.length * BITS_PER_BYTE;
    const padLength = (this.tailLength < LENGTH_AT ? LENGTH_AT : LENGTH_AT + BLOCK) - this.tailLength;
    const pad = new Uint8Array(padLength + BITS_PER_BYTE);
    pad[0] = PAD;
    const view = new DataView(pad.buffer);
    view.setUint32(padLength, Math.floor(bits / TWO_TO_32));
    view.setUint32(padLength + 4, bits >>> 0);
    const length = this.length;
    this.update(pad);
    this.length = length;
    return [...this.h].map((word) => word.toString(HEX).padStart(HEX_DIGITS, '0')).join('');
  }

  /** One 64-byte block of `bytes` from `at` (FIPS 180-4 §6.2.2). */
  private block(bytes: Uint8Array, at: number): void {
    const { w, h } = this;
    const view = new DataView(bytes.buffer, bytes.byteOffset + at, BLOCK);
    for (let t = 0; t < WORDS; t += 1) w[t] = view.getUint32(t * 4);
    for (let t = WORDS; t < ROUNDS; t += 1) {
      const a = w[t - 15] ?? 0;
      const b = w[t - 2] ?? 0;
      const s0 = rotr(a, 7) ^ rotr(a, 18) ^ (a >>> 3);
      const s1 = rotr(b, 17) ^ rotr(b, 19) ^ (b >>> 10);
      w[t] = ((w[t - 16] ?? 0) + s0 + (w[t - 7] ?? 0) + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = [h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7]].map((x) => x ?? 0) as [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    for (let t = 0; t < ROUNDS; t += 1) {
      const t1 =
        (hh + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + (K[t] ?? 0) + (w[t] ?? 0)) >>> 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      [hh, g, f, e, d, c, b, a] = [g, f, e, (d + t1) >>> 0, c, b, a, (t1 + t2) >>> 0];
    }
    [a, b, c, d, e, f, g, hh].forEach((x, i) => {
      h[i] = ((h[i] ?? 0) + x) >>> 0;
    });
  }
}
