// The direct upload's object on the host (the web repository's plan direct-uploads.md, Encryption of the object; R3,
// R5, R15; A6, the host's half): the shared vectors, a byte copy of the website's file, reproduced exactly by the host's
// own `node:crypto` opener, fed whole, a byte at a time and across a resume; each of the four tampered objects refused;
// the part rule's pinned figures and refusals; and no failure's words holding the key or the id.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { MAX_UPLOAD_SIZE, partRule } from '../../src/daemon/cloud/part-rule.js';
import {
  HEAD_BYTES,
  KEY_BYTES,
  ObjectOpener,
  UploadOpenFailed,
  partAad,
  partNonce,
  uploadKeyOf,
} from '../../src/daemon/cloud/upload-crypto.js';

const FILE = join(import.meta.dirname, '..', 'fixtures', 'cloud', 'upload-vectors.json');
const TEXT = readFileSync(FILE);

interface Vectors {
  readonly key: string;
  readonly uid: string;
  readonly partBytes: number;
  readonly size: number;
  readonly plaintext: string;
  readonly plaintextSha256: string;
  readonly parts: readonly {
    readonly n: number;
    readonly last: boolean;
    readonly nonce: string;
    readonly aad: string;
    readonly ciphertext: string;
    readonly bytes: number;
  }[];
  readonly object: string;
  readonly bytes: number;
  readonly tampered: Readonly<Record<'partsSwapped' | 'truncated' | 'lastNotMarked' | 'tagChanged', string>>;
  readonly partRule: readonly {
    readonly size: number;
    readonly partBytes: number;
    readonly parts: number;
    readonly bytes: number;
  }[];
  readonly partRuleRefused: readonly number[];
}

const V = JSON.parse(TEXT.toString('utf8')) as Vectors;
const KEY = Buffer.from(V.key, 'base64');

/** The object opened from `chunks`, its plaintext gathered; the opener for a test to read. */
function open(chunks: readonly Buffer[]): { readonly plain: Buffer; readonly opener: ObjectOpener } {
  const out: Buffer[] = [];
  const opener = new ObjectOpener(KEY, V.uid, V.size, V.partBytes, (plain) => out.push(Buffer.from(plain)));
  chunks.forEach((chunk) => {
    opener.push(chunk);
  });
  opener.end();
  return { plain: Buffer.concat(out), opener };
}

/** What opening `hex` throws, or undefined when it opens. */
function failureOf(hex: string): unknown {
  try {
    open([Buffer.from(hex, 'hex')]);
    return undefined;
  } catch (error) {
    return error;
  }
}

describe('the shared vectors (A6)', () => {
  it("are a byte copy of the website's file", () => {
    expect(createHash('sha256').update(TEXT).digest('hex')).toBe(
      '35367c7f56d460855e12194cc208d4248c807f2383c7be2a847957f25f67dd43',
    );
  });

  it("gives each part's nonce and additional data exactly", () => {
    expect(V.parts.map((each) => partNonce(each.n).toString('hex'))).toEqual(V.parts.map((each) => each.nonce));
    expect(V.parts.map((each) => partAad(V.uid, each.n, each.last).toString('hex'))).toEqual(
      V.parts.map((each) => each.aad),
    );
  });

  it('opens the object whole to the plaintext, its sha256 and its first bytes', () => {
    const { plain, opener } = open([Buffer.from(V.object, 'hex')]);
    expect(plain.toString('hex')).toBe(V.plaintext);
    expect(createHash('sha256').update(plain).digest('hex')).toBe(V.plaintextSha256);
    expect([opener.received, opener.bytes, V.bytes]).toEqual([122, 122, 122]);
    expect(opener.firstBytes()?.toString('hex')).toBe(V.plaintext.slice(0, HEAD_BYTES * 2));
  });

  it('opens it a byte at a time, and part by part as the parts are given', () => {
    const object = Buffer.from(V.object, 'hex');
    expect(open([...object].map((byte) => Buffer.from([byte]))).plain.toString('hex')).toBe(V.plaintext);
    expect(open(V.parts.map((each) => Buffer.from(each.ciphertext, 'hex'))).plain.toString('hex')).toBe(V.plaintext);
  });

  it('goes on from the byte a dropped fetch ended at, mid-part, and holds no first bytes until part 1 has opened', () => {
    const object = Buffer.from(V.object, 'hex');
    const out: Buffer[] = [];
    const opener = new ObjectOpener(KEY, V.uid, V.size, V.partBytes, (plain) => out.push(Buffer.from(plain)));
    opener.push(object.subarray(0, 40));
    expect([opener.received, opener.firstBytes()]).toEqual([40, undefined]);
    opener.push(object.subarray(opener.received));
    opener.end();
    expect(Buffer.concat(out).toString('hex')).toBe(V.plaintext);
  });

  it.each([
    ['two parts swapped', 'partsSwapped', 'tag'],
    ['the object truncated after part 2', 'truncated', 'length'],
    ['the last part not marked last', 'lastNotMarked', 'tag'],
    ['a byte of the last tag changed', 'tagChanged', 'tag'],
  ] as const)('refuses %s (%s) as %s', (_name, which, why) => {
    const failure = failureOf(V.tampered[which]);
    expect(failure).toBeInstanceOf(UploadOpenFailed);
    expect((failure as UploadOpenFailed).why).toBe(why);
    // R15: a failure's words hold neither the key nor the upload's id.
    expect((failure as Error).message).not.toContain(V.key);
    expect((failure as Error).message).not.toContain(V.uid);
  });

  it('refuses a byte past the object', () => {
    const failure = failureOf(`${V.object}00`);
    expect((failure as UploadOpenFailed).why).toBe('length');
  });

  it('refuses a key that is not 32 bytes and a size the rule refuses before any byte', () => {
    expect(() => new ObjectOpener(KEY.subarray(1), V.uid, V.size, V.partBytes, () => undefined)).toThrow(
      'an upload is opened only with a 32-byte key and a size the part rule takes',
    );
    expect(() => new ObjectOpener(KEY, V.uid, 0, V.partBytes, () => undefined)).toThrow(
      'an upload is opened only with a 32-byte key and a size the part rule takes',
    );
  });
});

describe("the frame's key (R3)", () => {
  it('reads canonical padded base64 of exactly 32 bytes, and nothing else', () => {
    expect(uploadKeyOf(V.key)).toEqual(KEY);
    expect(KEY).toHaveLength(KEY_BYTES);
    expect(
      [
        Buffer.alloc(31, 1).toString('base64'),
        Buffer.alloc(33, 1).toString('base64'),
        V.key.replace('=', ''),
        V.key.replace('W', '-'),
        `${V.key.slice(0, 42)}B=`,
        42,
      ].map(uploadKeyOf),
    ).toEqual([undefined, undefined, undefined, undefined, undefined, undefined]);
  });
});

describe('the part rule (R3, R6)', () => {
  it("gives the shared file's figures for each pinned size", () => {
    expect(V.partRule.map((each) => ({ size: each.size, ...partRule(each.size) }))).toEqual(V.partRule);
  });

  it("refuses the shared file's sizes", () => {
    expect(V.partRuleRefused.map(partRule)).toEqual([undefined, undefined, undefined, undefined]);
    expect(V.partRuleRefused).toEqual([0, -1, 1.5, MAX_UPLOAD_SIZE + 1]);
  });
});
