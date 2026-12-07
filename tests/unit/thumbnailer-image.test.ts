// The thumbnail image's tree (web plan cloud-connect-artifacts R42, A18; the owner's answer to
// web-cc4-thumbnail-build, 2026-11-28): the agents' base pinned by digest, no operating-system package, exactly the
// six npm packages vendored by sha256, each named with its licence in THIRD_PARTY_LICENSES.md, and a program that
// blocks every libvips loader but the four before it reads a byte.

import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ALL_LOADERS, LOADER, QUALITIES, parseArguments } from '../../images/thumbnailer/src/rules.js';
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
    const input = main.indexOf('await readInput()');
    expect([block > 0, unblock > block, input > unblock]).toEqual([true, true, true]);
  });

  it('takes exactly a format and one of the two qualities', () => {
    expect(QUALITIES).toEqual([80, 50]);
    expect(parseArguments(['png', '80'])).toEqual({ format: 'png', quality: 80 });
    expect(parseArguments(['gif', '50'])).toEqual({ format: 'gif', quality: 50 });
    expect(parseArguments(['tiff', '80'])).toBeNull();
    expect(parseArguments(['png', '81'])).toBeNull();
    expect(parseArguments(['png'])).toBeNull();
    expect(parseArguments(['png', '80', 'x'])).toBeNull();
  });

  it('is the image the daemon names', () => {
    expect(THUMBNAIL_REPOSITORY).toBe('asha-image-thumbnailer');
  });
});
