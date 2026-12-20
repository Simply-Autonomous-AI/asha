// An image that ships includes only images that ship (image.json's `includes`; tools/release/image-includes.mts): a
// release leaves out the test-only images (images/suite-*) and what is held back (tools/release/held-back.mts), so the
// compiled folder an included image of either kind would bring is not in its tarball, and the including image, which
// ships, could not be staged there. The release refuses it before it builds, as it refuses an image whose API document
// is not recorded, for the images of the tree and for those of a shipped pack, each included name matched whole; and the
// same rule, and the public export's (an image the export ships includes only images it ships), run over this tree in
// every gate, with every image of the tree, shipped or not, loaded as a launch loads it (each included image is in the
// tree), so that a manifest that breaks either is found when it is committed, not when a release is cut.

import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { Definitions } from '../../src/daemon/definitions/index.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { parseImageManifest } from '../../src/shared/tools.js';
import { HELD_BACK } from '../../tools/release/held-back.mjs';
import { IMAGE_MANIFEST_PATHSPECS, imageIncludesRefusal } from '../../tools/release/image-includes.mjs';
import { notShipped } from '../../tools/release/preconditions.mjs';
import { runGit } from '../helpers/bounded-git.js';
import { shipsPublicly } from '../helpers/oss-tree.js';

const REPO = join(import.meta.dirname, '..', '..');
/** The refusal's second line: why, and where the rule is written. */
const REASON =
  'a release leaves out the test-only images (images/suite-*) and what is held back (tools/release/held-back.mts): an image that ships includes only images that ship (docs/architecture/recipes.md#image)';
const HEADER = 'a shipped image includes an image its release does not ship:';

/** `read` over a table of manifests by path, counting what it was asked for. */
function reader(files: Readonly<Record<string, unknown>>): { read: (path: string) => string; asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    read: (path) => {
      asked.push(path);
      const content = files[path];
      if (content === undefined) throw new Error(`unexpected read of ${path}`);
      return typeof content === 'string' ? content : JSON.stringify(content);
    },
  };
}

describe('imageIncludesRefusal: the shipped images, and what they include', () => {
  it('is undefined, and reads nothing, when no image is listed', () => {
    const { read, asked } = reader({});
    expect(imageIncludesRefusal([], read)).toBeUndefined();
    expect(asked).toEqual([]);
  });

  it('is undefined when each included image is itself listed, and reads each listed manifest once, in name order', () => {
    const { read, asked } = reader({
      'images/alpha/image.json': { tools: [], includes: ['bravo', 'charlie'] },
      'images/bravo/image.json': { tools: [], includes: ['charlie'] },
      'images/charlie/image.json': { tools: [] },
    });
    expect(
      imageIncludesRefusal(
        ['images/charlie/image.json', 'images/alpha/image.json', 'images/bravo/image.json', 'images/alpha/Dockerfile'],
        read,
      ),
    ).toBeUndefined();
    expect(asked).toEqual(['images/alpha/image.json', 'images/bravo/image.json', 'images/charlie/image.json']);
  });

  it('refuses an included image that is not listed, naming the image, the key and the included name, and the rule', () => {
    const { read } = reader({
      'images/alpha/image.json': { tools: [], includes: ['bravo', 'suite-delta'] },
      'images/bravo/image.json': { tools: [] },
    });
    expect(imageIncludesRefusal(['images/alpha/image.json', 'images/bravo/image.json'], read)).toBe(
      [
        HEADER,
        '  images/alpha: includes[1] "suite-delta", which is not among the images this release ships',
        REASON,
      ].join('\n'),
    );
  });

  it('lists every image that fails and every entry of it, in name order, however the listing is ordered', () => {
    const { read } = reader({
      'images/zed/image.json': { tools: [], includes: ['held-one', 'alpha'] },
      'images/alpha/image.json': { tools: [], includes: ['held-one', 'suite-two', 'held-three'] },
      'images/mid/image.json': { tools: [], includes: ['alpha'] },
    });
    expect(
      imageIncludesRefusal(['images/zed/image.json', 'images/alpha/image.json', 'images/mid/image.json'], read),
    ).toBe(
      [
        HEADER,
        '  images/alpha: includes[0] "held-one", which is not among the images this release ships',
        '  images/alpha: includes[1] "suite-two", which is not among the images this release ships',
        '  images/alpha: includes[2] "held-three", which is not among the images this release ships',
        '  images/zed: includes[0] "held-one", which is not among the images this release ships',
        REASON,
      ].join('\n'),
    );
  });

  it('lists the images in the order of their folders, whatever the name that follows a shorter one', () => {
    const { read } = reader({
      'images/alpha/image.json': { tools: [], includes: ['ghost'] },
      'images/alpha-two/image.json': { tools: [], includes: ['ghost'] },
      'images/alpha.one/image.json': { tools: [], includes: ['ghost'] },
    });
    const refusal = imageIncludesRefusal(
      ['images/alpha-two/image.json', 'images/alpha.one/image.json', 'images/alpha/image.json'],
      read,
    );
    expect(refusal?.split('\n').slice(1, -1)).toEqual([
      '  images/alpha: includes[0] "ghost", which is not among the images this release ships',
      '  images/alpha-two: includes[0] "ghost", which is not among the images this release ships',
      '  images/alpha.one: includes[0] "ghost", which is not among the images this release ships',
    ]);
  });

  it('counts an image listed twice once, and looks only at manifests directly in an image folder', () => {
    const { read, asked } = reader({ 'images/alpha/image.json': { tools: [] } });
    expect(
      imageIncludesRefusal(
        ['images/alpha/image.json', 'images/alpha/image.json', 'images/alpha/src/image.json', 'modules/x/image.json'],
        read,
      ),
    ).toBeUndefined();
    expect(asked).toEqual(['images/alpha/image.json']);
  });

  it('refuses a manifest it cannot read, naming the file and why, with the others; and has no word on an empty list, which the gate refuses', () => {
    const { read } = reader({
      'images/alpha/image.json': '{ not json',
      'images/bravo/image.json': { tools: [], includes: 'bravo' },
      'images/charlie/image.json': { tools: [], includes: ['alpha', 'nothing'] },
      'images/delta/image.json': { tools: [], includes: [] },
      'images/echo/image.json': '[]',
    });
    expect(
      imageIncludesRefusal(
        [
          'images/alpha/image.json',
          'images/bravo/image.json',
          'images/charlie/image.json',
          'images/delta/image.json',
          'images/echo/image.json',
        ],
        read,
      ),
    ).toBe(
      [
        HEADER,
        '  images/alpha: images/alpha/image.json is not JSON',
        '  images/bravo: images/bravo/image.json: includes is not a list of image names',
        '  images/charlie: includes[1] "nothing", which is not among the images this release ships',
        '  images/echo: images/echo/image.json: top level must be an object',
        REASON,
      ].join('\n'),
    );
  });

  it('lists with the globs that match an image folder level only, the tree is and a pack is', () => {
    expect(IMAGE_MANIFEST_PATHSPECS).toEqual([':(glob)images/*/image.json', ':(glob)modules/*/images/*/image.json']);
  });

  it('matches an included name whole: a shipped name that it is the start of, or that starts with it, is not it', () => {
    const { read } = reader({
      'images/bravo-two/image.json': { tools: [] },
      'images/alpha/image.json': { tools: [], includes: ['bravo', 'bravo-two'] },
      'images/charlie/image.json': { tools: [], includes: ['bravo-two-more', 'alph'] },
    });
    expect(
      imageIncludesRefusal(
        ['images/bravo-two/image.json', 'images/alpha/image.json', 'images/charlie/image.json'],
        read,
      ),
    ).toBe(
      [
        HEADER,
        '  images/alpha: includes[0] "bravo", which is not among the images this release ships',
        '  images/charlie: includes[0] "bravo-two-more", which is not among the images this release ships',
        '  images/charlie: includes[1] "alph", which is not among the images this release ships',
        REASON,
      ].join('\n'),
    );
  });

  it("reads a shipped pack's images too, against the tree's images alone, naming the pack's image by its folder", () => {
    const { read, asked } = reader({
      'images/alpha/image.json': { tools: [] },
      'modules/pack_x/images/inpack/image.json': { tools: [], includes: ['alpha'] },
      'modules/pack_x/images/wrong/image.json': { tools: [], includes: ['suite-delta', 'inpack'] },
      'modules/pack_y/images/broken/image.json': '{ nope',
    });
    expect(
      imageIncludesRefusal(
        [
          'modules/pack_y/images/broken/image.json',
          'modules/pack_x/images/wrong/image.json',
          'images/alpha/image.json',
          'modules/pack_x/images/inpack/image.json',
          'modules/pack_x/images/inpack/src/image.json',
          'modules/pack_x/image.json',
        ],
        read,
      ),
    ).toBe(
      [
        HEADER,
        '  modules/pack_x/images/wrong: includes[0] "suite-delta", which is not among the images this release ships',
        '  modules/pack_x/images/wrong: includes[1] "inpack", which is not among the images this release ships',
        '  modules/pack_y/images/broken: modules/pack_y/images/broken/image.json is not JSON',
        REASON,
      ].join('\n'),
    );
    expect(asked).toEqual([
      'images/alpha/image.json',
      'modules/pack_x/images/inpack/image.json',
      'modules/pack_x/images/wrong/image.json',
      'modules/pack_y/images/broken/image.json',
    ]);
  });
});

const tempRoots: string[] = [];
afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** A git repository holding `files` in its index (JSON for an object), in a temporary folder removed after the test. */
async function repoOf(files: Readonly<Record<string, unknown>>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'asha-includes-tree-'));
  tempRoots.push(root);
  await Promise.all(
    Object.entries(files).map(async ([path, content]) => {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), typeof content === 'string' ? content : JSON.stringify(content));
    }),
  );
  runGit(root, ['init', '--quiet'], { env: process.env });
  runGit(root, ['add', '--', '.'], { env: process.env });
  return root;
}

/** The tracked manifests of `root`, each its path and its text. */
function manifestsOf(root: string, spec: readonly string[]): string[] {
  return runGit(root, ['ls-files', '-z', '--', ...IMAGE_MANIFEST_PATHSPECS, ...spec], { env: process.env })
    .split('\0')
    .filter((path) => path !== '');
}

/**
 * The release's rule over a tree: the manifests tracked in `root` and not left out by the release's own exclusions
 * (`notShipped(held)`, the pathspecs every release listing carries), read from the working tree.
 */
function releaseRefusal(root: string, held: readonly string[] = HELD_BACK): string | undefined {
  return imageIncludesRefusal(manifestsOf(root, notShipped(held)), (path) => readFileSync(join(root, path), 'utf8'));
}

/** The public export's rule over a tree: each tracked image that `ships` includes only images that `ships`. */
function exportProblems(root: string, ships: (path: string) => boolean): string[] {
  return manifestsOf(root, [])
    .map((path) => ({ path, name: path.split('/')[1] ?? '' }))
    .filter(({ name }) => ships(`images/${name}/`))
    .flatMap(({ path, name }) =>
      (parseImageManifest(JSON.parse(readFileSync(join(root, path), 'utf8')), path, name).includes ?? [])
        .filter((included) => !ships(`images/${included}/`))
        .map((included) => `images/${name} includes ${included}`),
    )
    .sort(byCodeUnit);
}

const MANIFEST = { tools: [] };
/** Each image's folder with its Dockerfile and manifest, as the tree holds one. */
const imageFiles = (name: string, manifest: unknown = MANIFEST): Record<string, unknown> => ({
  [`images/${name}/Dockerfile`]: 'FROM scratch\n',
  [`images/${name}/image.json`]: manifest,
});

describe("the release's rule over a tree, with the release's own listing (notShipped)", () => {
  it('lets an image include another that ships, and one that includes nothing', async () => {
    const root = await repoOf({
      ...imageFiles('alpha', { tools: [], includes: ['bravo'] }),
      ...imageFiles('bravo'),
    });
    expect(releaseRefusal(root)).toBeUndefined();
  });

  it('refuses an image that includes a test-only image, which the release leaves out, and one that includes none that exists', async () => {
    const root = await repoOf({
      ...imageFiles('alpha', { tools: [], includes: ['suite-delta', 'ghost'] }),
      ...imageFiles('suite-delta'),
    });
    expect(releaseRefusal(root)).toBe(
      [
        HEADER,
        '  images/alpha: includes[0] "suite-delta", which is not among the images this release ships',
        '  images/alpha: includes[1] "ghost", which is not among the images this release ships',
        REASON,
      ].join('\n'),
    );
  });

  it('refuses an image that includes a held-back image, by the list it is given', async () => {
    const root = await repoOf({
      ...imageFiles('alpha', { tools: [], includes: ['held-one'] }),
      ...imageFiles('held-one'),
    });
    expect(releaseRefusal(root, ['images/held-one/'])).toBe(
      [HEADER, '  images/alpha: includes[0] "held-one", which is not among the images this release ships', REASON].join(
        '\n',
      ),
    );
    // The same tree with nothing held back ships both.
    expect(releaseRefusal(root, [])).toBeUndefined();
  });

  it("reads a pack's image with the same exclusions: a shipped pack's is held to the rule, a test-only pack's is not", async () => {
    const root = await repoOf({
      ...imageFiles('alpha'),
      ...imageFiles('suite-delta'),
      'modules/pack_x/images/inpack/image.json': { tools: [], includes: ['alpha', 'suite-delta'] },
      'modules/suite_pack/images/inpack/image.json': { tools: [], includes: ['ghost'] },
    });
    expect(releaseRefusal(root)).toBe(
      [
        HEADER,
        '  modules/pack_x/images/inpack: includes[1] "suite-delta", which is not among the images this release ships',
        REASON,
      ].join('\n'),
    );
  });

  it('lets an image the release leaves out include any image: a test-only one, and a held-back one, ship nowhere', async () => {
    const root = await repoOf({
      ...imageFiles('suite-alpha', { tools: [], includes: ['held-one', 'suite-bravo'] }),
      ...imageFiles('suite-bravo'),
      ...imageFiles('held-one', { tools: [], includes: ['suite-bravo'] }),
    });
    expect(releaseRefusal(root, ['images/held-one/'])).toBeUndefined();
  });
});

describe("the public export's rule over a tree: an image the export ships includes only images it ships", () => {
  /** What a manifest that leaves one image out, and holds another back, says: the export's own classes. */
  const ships = (path: string): boolean => !path.startsWith('images/internal-') && !path.startsWith('images/held-');

  it('names an image that ships and includes one the export leaves out, or one that is held back', async () => {
    const root = await repoOf({
      ...imageFiles('alpha', { tools: [], includes: ['bravo', 'internal-one', 'held-two'] }),
      ...imageFiles('bravo'),
      ...imageFiles('internal-one'),
      ...imageFiles('held-two'),
      ...imageFiles('zed', { tools: [], includes: ['held-two'] }),
    });
    expect(exportProblems(root, ships)).toEqual([
      'images/alpha includes held-two',
      'images/alpha includes internal-one',
      'images/zed includes held-two',
    ]);
  });

  it('lets an image the export leaves out include what it likes, and one that ships include one that ships', async () => {
    const root = await repoOf({
      ...imageFiles('alpha', { tools: [], includes: ['bravo'] }),
      ...imageFiles('bravo'),
      ...imageFiles('internal-one', { tools: [], includes: ['held-two', 'alpha'] }),
      ...imageFiles('held-two'),
    });
    expect(exportProblems(root, ships)).toEqual([]);
  });
});

describe('this tree', () => {
  it('ships no image that includes one its release leaves out', () => {
    expect(releaseRefusal(REPO)).toBeUndefined();
  });

  it('ships publicly no image that includes one the public export leaves out', () => {
    expect(exportProblems(REPO, shipsPublicly)).toEqual([]);
  });

  it('loads every image of the tree, shipped or not, with its includes: each is in the tree, none is itself, none includes another', async () => {
    const names = manifestsOf(REPO, [])
      .flatMap((path) => /^images\/([^/]+)\/image\.json$/.exec(path)?.[1] ?? [])
      .sort(byCodeUnit);
    expect(names).toContain('default-image');
    const loaded = await Promise.all(names.map(async (name) => (await new Definitions(REPO).image(name)).name));
    expect(loaded).toEqual(names);
  });

  it('lists the images it is checking: an empty listing would make the two checks above pass for nothing', () => {
    expect(manifestsOf(REPO, notShipped(HELD_BACK))).toContain('images/default-image/image.json');
  });
});
