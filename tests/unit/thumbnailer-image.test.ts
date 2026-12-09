// The thumbnail image's tree (web plan cloud-connect-artifacts R42, A18; the owner's answer to
// web-cc4-thumbnail-build, 2026-11-28): the agents' base pinned by digest, no operating-system package, exactly the
// six npm packages vendored by sha256, each named with its licence in THIRD_PARTY_LICENSES.md, and a program that
// blocks every libvips loader but the four before it reads a byte.

import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  ALL_LOADERS,
  EXIT,
  LOADER,
  MAX_INPUT_PIXELS,
  QUALITIES,
  parseArguments,
  readExactly,
  tooManyPixels,
} from '../../images/thumbnailer/src/rules.js';
import { THUMBNAIL_REPOSITORY } from '../../src/daemon/cloud/thumbnail.js';
import { pinnedBase } from '../helpers/base-images.js';

const ROOT = resolve(import.meta.dirname, '..', '..');
const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8');
/** The agents' own base, read from the default image's Dockerfile. */
const BASE = `FROM ${pinnedBase('default-image')}`;

interface Vendored {
  readonly name: string;
  readonly version: string;
  readonly url: string;
  readonly sha256: string;
  readonly sha512: string;
  readonly file: string;
  readonly licence: { readonly id: string; readonly source: string };
}
const vendor = (JSON.parse(read('images/thumbnailer/image.json')) as { vendor: Vendored[] }).vendor;

describe('the build file and its vendored packages (R42, A18)', () => {
  it('is built on the agents own base, pinned by digest, with no operating-system package and no network fetch', () => {
    const dockerfile = read('images/thumbnailer/Dockerfile');
    expect(dockerfile.split('\n').filter((line) => line.startsWith('FROM '))).toEqual([BASE]);
    const build = dockerfile
      .split('\n')
      .filter((line) => !line.startsWith('#'))
      .join('\n');
    expect(build).not.toMatch(/\bapk\b|\bapt(-get)?\b|\bnpm\b|\bcurl\b|\bwget\b|https?:\/\//);
    expect(dockerfile).toContain('USER node');
  });

  it('vendors exactly the six npm packages, each by sha256 and integrity, with its licence', () => {
    expect(vendor.map((v) => [v.name, v.version, v.licence.id])).toEqual([
      ['sharp', '0.35.5', 'Apache-2.0'],
      ['@img/sharp-linuxmusl-arm64', '0.35.5', 'Apache-2.0'],
      ['@img/sharp-libvips-linuxmusl-arm64', '1.3.4', 'LGPL-3.0-or-later'],
      ['@img/colour', '1.1.0', 'MIT'],
      ['detect-libc', '2.1.2', 'Apache-2.0'],
      ['semver', '7.8.6', 'ISC'],
    ]);
    for (const v of vendor) {
      expect(v.sha256, v.name).toMatch(/^[0-9a-f]{64}$/);
      expect(v.url, v.name).toBe(`https://registry.npmjs.org/${v.name}/-/${v.file}`);
      expect(read('images/thumbnailer/Dockerfile'), v.name).toContain(v.file.replace(/\.tgz$/, ''));
    }
  });

  it('names each vendored package with its version and licence in the licence notice', () => {
    const notice = read('THIRD_PARTY_LICENSES.md');
    for (const v of vendor) expect(notice, v.name).toContain(`| \`${v.name}\` | ${v.version} | ${v.licence.id} |`);
  });
});

describe('the program (R42)', () => {
  it('unblocks exactly one loader per format, the four buffer loaders', () => {
    expect(ALL_LOADERS).toBe('VipsForeignLoad');
    expect(LOADER).toEqual({
      jpeg: 'VipsForeignLoadJpegBuffer',
      png: 'VipsForeignLoadPngBuffer',
      gif: 'VipsForeignLoadNsgifBuffer',
      webp: 'VipsForeignLoadWebpBuffer',
    });
  });

  it('blocks every loader before it reads its input', () => {
    const main = read('images/thumbnailer/src/main.ts');
    const block = main.indexOf('sharp.block({ operation: [ALL_LOADERS] })');
    const unblock = main.indexOf('sharp.unblock({ operation: [LOADER[request.format]] })');
    const input = main.indexOf('await readExactly(');
    expect([block > 0, unblock > block, input > unblock]).toEqual([true, true, true]);
  });

  it("takes exactly a format, one of the two qualities and the file's size", () => {
    expect(QUALITIES).toEqual([80, 50]);
    expect(parseArguments(['png', '80', '15'])).toEqual({ format: 'png', quality: 80, size: 15 });
    expect(parseArguments(['gif', '50', '200000000'])).toEqual({ format: 'gif', quality: 50, size: 200_000_000 });
    expect(parseArguments(['png', '80', '9007199254740991'])).toEqual({
      format: 'png',
      quality: 80,
      size: 9_007_199_254_740_991,
    });
    expect(parseArguments(['tiff', '80', '15'])).toBeNull();
    expect(parseArguments(['png', '81', '15'])).toBeNull();
    expect(parseArguments(['png'])).toBeNull();
    expect(parseArguments(['png', '80'])).toBeNull();
    for (const size of ['0', '01', '-1', '1.5', '1e3', 'x', '', '9007199254740992'])
      expect(parseArguments(['png', '80', size]), size).toBeNull();
    expect(parseArguments(['png', '80', '15', 'x'])).toBeNull();
  });

  it('reads the input into one buffer of exactly its size, and refuses one short of it or past it', async () => {
    async function* stream(...parts: number[][]): AsyncIterable<Uint8Array> {
      for (const part of parts) yield await Promise.resolve(Uint8Array.from(part));
    }
    expect(await readExactly(stream([1, 2], [3], [4, 5]), 5)).toEqual(Buffer.from([1, 2, 3, 4, 5]));
    expect(await readExactly(stream([1, 2], [3]), 4)).toBeNull();
    expect(await readExactly(stream([1, 2], [3, 4, 5]), 4)).toBeNull();
    expect(await readExactly(stream(), 1)).toBeNull();
  });

  it('refuses a picture of more than 16,384 squared pixels, or of no stated size, before it is decoded', () => {
    expect(MAX_INPUT_PIXELS).toBe(268_435_456);
    expect(tooManyPixels(16_384, 16_384)).toBe(false);
    expect(tooManyPixels(16_384, 12_288)).toBe(false);
    expect(tooManyPixels(16_385, 16_384)).toBe(true);
    expect(tooManyPixels(268_435_457, 1)).toBe(true);
    expect(tooManyPixels(undefined, 10)).toBe(true);
    expect(tooManyPixels(10, undefined)).toBe(true);
    const main = read('images/thumbnailer/src/main.ts');
    // In order: the exact read of the stated size, the header read with no pixel limit, the pixel bound, then the
    // decoder with the bound and the resize; each found (-1 is never in order).
    const at = [
      'if (input === null) return EXIT.wrongSize;',
      'limitInputPixels: false',
      'if (tooManyPixels(width, height)) return EXIT.tooManyPixels;',
      'limitInputPixels: MAX_INPUT_PIXELS',
      '.resize(',
    ].map((needle) => main.indexOf(needle));
    expect(at.every((index) => index > 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(EXIT).toEqual({ ok: 0, usage: 2, wrongSize: 3, wrongFormat: 4, failed: 5, tooManyPixels: 6 });
  });

  it('is the image the daemon names', () => {
    expect(THUMBNAIL_REPOSITORY).toBe('asha-image-thumbnailer');
  });
});
