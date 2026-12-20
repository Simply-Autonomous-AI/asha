// `includes` in image.json: an image names other images of the same tree whose compiled folder, `dist/images/<name>`, is
// staged beside its own, so that an image can run another image's real code in its container. The key is closed as every
// other (a list of image names, none twice, never the image itself, never empty, each error naming the file and the key);
// an included image the tree does not have is refused when the manifest is read for a launch, before anything is built;
// staging copies only the compiled folder of each, so each included file is in the source digest, and never the included
// image's image.json, Dockerfile or vendored files; an included image that itself includes another is refused, one level
// being all a context holds; and nothing of the included image is granted or run: its tools, its rights and its labels
// are never the including image's.

import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  checkPersistence,
  DefinitionError,
  Definitions,
  fixedRecipe,
  parseRecipe,
  UnknownImage,
} from '../../src/daemon/definitions/index.js';
import type { PackRoot } from '../../src/daemon/definitions/packs.js';
import { resolveTools, ToolSelectionInvalid } from '../../src/daemon/definitions/tools.js';
import {
  ImageSourceMissing,
  StagedContexts,
  directoryDigest,
  imageLabels,
  removeStagedTree,
  stageAgentImage,
} from '../../src/daemon/images/index.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { IMAGE_NAME_PATTERN, ImageManifestInvalid, parseImageManifest } from '../../src/shared/tools.js';
import { thrownBy } from '../helpers/thrown.js';

const FILE = 'images/own/image.json';
/** A tool's bound, a recipe's two bounds, a state schema, a vendored file's digest length, and a name too long for most folders. */
const TOOL_TIMEOUT_MS = 1000;
const STARTUP_TIMEOUT_MS = 1000;
const MESSAGE_TIMEOUT_MS = 2000;
const STATE_SCHEMA = 3;
const LOCKFILE_VERSION = 3;
const SHA256_HEX_LENGTH = 64;
const LONG_NAME_LENGTH = 80;
/** Longer than the 255 bytes a folder's name can have on the file systems the tests run on. */
const OVERLONG_NAME_LENGTH = 300;
/** Four contexts of one image, each of its own digest. */
const FOUR_DIGESTS = 4;

const tempRoots: string[] = [];
afterEach(async () => {
  // A staged context is immutable (macOS's uchg flag): removeStagedTree clears it first.
  await Promise.all(tempRoots.splice(0).map(removeStagedTree));
});

/** A new temporary folder, removed after the test. */
async function tempRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  tempRoots.push(root);
  return root;
}

/** Writes each file under `root`, an object as its JSON, making the folders it needs. */
async function write(root: string, files: Readonly<Record<string, unknown>>): Promise<void> {
  await Promise.all(
    Object.entries(files).map(async ([path, content]) => {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), typeof content === 'string' ? content : JSON.stringify(content));
    }),
  );
}

/** Every file under `dir`, `/`-separated, sorted. */
async function listFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile())
    .map((e) => relative(dir, join(e.parentPath, e.name)).split(sep).join('/'))
    .sort(byCodeUnit);
}

/** What `promise` rejected with; the test fails when it resolved. */
async function rejection(promise: Promise<unknown>): Promise<Error> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(Error);
  return error as Error;
}

/** The refusal `parseImageManifest` makes of `raw`: always an ImageManifestInvalid, whole message returned. */
function refusal(raw: unknown, own?: string): string {
  const error = thrownBy(() => parseImageManifest(raw, FILE, own));
  expect((error as Error).constructor).toBe(ImageManifestInvalid);
  return (error as Error).message;
}

/** Whether a manifest naming `name` in its includes parses. */
function parses(name: unknown): boolean {
  try {
    parseImageManifest({ tools: [], includes: [name] }, FILE);
    return true;
  } catch (error) {
    if (error instanceof ImageManifestInvalid) return false;
    throw error;
  }
}

describe('includes in image.json: the key (parseImageManifest)', () => {
  it('parses a list of image names into the manifest, as written, beside the other keys', () => {
    expect(parseImageManifest({ tools: [], includes: ['bravo', 'charlie.two', 'delta_3'] }, FILE, 'own')).toStrictEqual(
      {
        tools: [],
        answerTools: [],
        keepsMemory: false,
        eraseUser: false,
        stateSchema: null,
        includes: ['bravo', 'charlie.two', 'delta_3'],
      },
    );
    expect(
      parseImageManifest({ tools: [], keepsMemory: true, includes: ['bravo'], answerTools: ['say'] }, FILE),
    ).toMatchObject({ keepsMemory: true, answerTools: ['say'], includes: ['bravo'] });
  });

  it('reads an image without the key as one that includes none: the key is absent from the manifest, not []', () => {
    expect('includes' in parseImageManifest({ tools: [] }, FILE, 'own')).toBe(false);
  });

  it.each([
    ['a string', 'bravo'],
    ['an object', { bravo: true }],
    ['null', null],
    ['a number', 1],
  ])('refuses includes given as %s', (_, value) => {
    expect(refusal({ tools: [], includes: value })).toBe(`${FILE}: includes must be a list of image names`);
  });

  it('refuses an empty list: the key is omitted for an image that includes none', () => {
    expect(refusal({ tools: [], includes: [] })).toBe(
      `${FILE}: includes is an empty list (omit it for an image that includes none)`,
    );
  });

  it.each([
    ['a number', 1],
    ['null', null],
    ['an object', {}],
    ['an empty name', ''],
    ['a capital', 'Bravo'],
    ['a path', '../bravo'],
    ['a slash', 'a/b'],
    ['a leading dash', '-bravo'],
    ['a leading dot', '.bravo'],
    ['a space', 'br avo'],
    ['an accent', 'brävo'],
  ])('refuses an entry that is %s, naming the key of the entry', (_, entry) => {
    expect(refusal({ tools: [], includes: ['alpha', entry] })).toBe(
      `${FILE}: includes[1] must be an image name matching ${String(IMAGE_NAME_PATTERN)}`,
    );
  });

  it('refuses a name twice, naming the second place and the name', () => {
    expect(refusal({ tools: [], includes: ['bravo', 'charlie', 'bravo'] })).toBe(
      `${FILE}: includes[2] "bravo" is listed twice`,
    );
  });

  it('refuses the image itself, when its name is given, naming the key and the name', () => {
    expect(refusal({ tools: [], includes: ['bravo', 'own'] }, 'own')).toBe(
      `${FILE}: includes[1] "own" is the image itself, which its context always holds`,
    );
    // Without the image's own name nothing can say which entry is itself: the daemon, which reads the manifest of a
    // named image, is where it is refused.
    expect(parseImageManifest({ tools: [], includes: ['own'] }, FILE).includes).toEqual(['own']);
  });

  it('is still a closed object: an unknown key beside includes is refused as before', () => {
    expect(refusal({ tools: [], includes: ['bravo'], include: ['bravo'] })).toBe(`${FILE}: unknown field include`);
  });
});

describe("an image's name is one pattern, for a manifest's includes and for Definitions.image", () => {
  // The names a folder can be given on every file system the tests run on (no `/`), each with whether it is a name: the
  // answer is written out, not asked of the constant the code uses, so that a change of the pattern is seen.
  const NAMES: readonly (readonly [string, boolean])[] = [
    ['a', true],
    ['a-b', true],
    ['a.b', true],
    ['a_b', true],
    ['0a', true],
    ['x'.repeat(LONG_NAME_LENGTH), true],
    ['Bravo', false],
    ['-a', false],
    ['.a', false],
    ['_a', false],
    ['a b', false],
    ['é', false],
    ['..', false],
    ['', false],
    // A pattern with the multiline flag would take these: its `$` matches before a line break, and the name that follows
    // the break leads out of the tree.
    ['bravo\n..', false],
    ['bravo\n../../x', false],
    ['bravo\n', false],
  ];

  it.each(NAMES)('treats %j alike, and is a name: %s', async (name, accepted) => {
    expect(IMAGE_NAME_PATTERN.test(name)).toBe(accepted);
    expect(parses(name)).toBe(accepted);
    const root = await tempRoot('asha-includes-name-');
    // A name that is no folder name (`..`, empty) leads to the root's own files: a valid definition there is found by a
    // loader that did not refuse the name.
    const folder = name === '' || name === '..' ? '' : `images/${name}/`;
    await write(root, { [`${folder}Dockerfile`]: 'FROM scratch\n', [`${folder}image.json`]: { tools: [] } });
    const found = await new Definitions(root).image(name).then(
      () => true,
      (error: unknown) => {
        if (error instanceof UnknownImage) return false;
        throw error;
      },
    );
    expect(found).toBe(accepted);
  });
});

/**
 * A tree with the images one can include: `alpha` includes `bravo`; `delta` includes `bravo` and `charlie`; `foxtrot`
 * includes `alpha`, which itself includes another, and is refused for that.
 */
const TREE = {
  'images/alpha/Dockerfile': 'FROM scratch\nCOPY app/ /app/\n',
  'images/alpha/image.json': { tools: [], includes: ['bravo'] },
  'images/bravo/Dockerfile': 'FROM scratch\nCOPY bravo-only /bravo-only\n',
  'images/bravo/opencode.json': '{"bravo":"config"}\n',
  'images/bravo/image.json': {
    tools: [
      {
        name: 'bravo_tool',
        description: 'A tool of bravo.',
        parameters: { type: 'object', properties: {} },
        class: 'files',
        timeoutMs: TOOL_TIMEOUT_MS,
      },
    ],
    answerTools: ['bravo_answer'],
    keepsMemory: true,
    eraseUser: true,
    stateSchema: STATE_SCHEMA,
    scripted: true,
    runModels: true,
    folder: true,
    loopTools: [{ name: 'bravo_loop', class: 'files' }],
    vendor: [
      {
        name: 'pkg',
        version: '1.0.0',
        url: 'https://example.com/pkg.tgz',
        sha256: 'a'.repeat(SHA256_HEX_LENGTH),
        file: 'pkg.tgz',
        licence: { id: 'mit', source: 'https://example.com/LICENSE' },
      },
    ],
  },
  'images/charlie/Dockerfile': 'FROM scratch\n',
  'images/charlie/image.json': { tools: [] },
  'images/delta/Dockerfile': 'FROM scratch\nCOPY app/ /app/\n',
  'images/delta/image.json': { tools: [], includes: ['bravo', 'charlie'] },
  'images/foxtrot/Dockerfile': 'FROM scratch\n',
  'images/foxtrot/image.json': { tools: [], includes: ['alpha'] },
} as const;

describe('an included image that the tree does not have is refused when the manifest is read for a launch', () => {
  it('returns the manifest, with its includes, when each included image is in the tree', async () => {
    const root = await tempRoot('asha-includes-def-');
    await write(root, TREE);
    expect(await new Definitions(root).image('alpha')).toEqual({
      name: 'alpha',
      dir: join(root, 'images', 'alpha'),
      repository: 'asha-image-alpha',
      manifest: {
        tools: [],
        answerTools: [],
        keepsMemory: false,
        eraseUser: false,
        stateSchema: null,
        includes: ['bravo'],
      },
    });
  });

  it('refuses one it does not have, naming the file, the key, the image and the folder it looked for', async () => {
    const root = await tempRoot('asha-includes-def-');
    await write(root, { ...TREE, 'images/alpha/image.json': { tools: [], includes: ['bravo', 'gamma'] } });
    const error = await rejection(new Definitions(root).image('alpha'));
    expect(error.constructor).toBe(ImageManifestInvalid);
    expect(error.message).toBe(
      `${join(root, 'images', 'alpha', 'image.json')}: includes[1] "gamma" is not an image of this tree (no images/gamma/Dockerfile)`,
    );
  });

  it('counts a folder with no Dockerfile as no image, as Definitions.image does', async () => {
    const root = await tempRoot('asha-includes-def-');
    await write(root, TREE);
    await rm(join(root, 'images', 'bravo', 'Dockerfile'));
    const error = await rejection(new Definitions(root).image('alpha'));
    expect(error.message).toBe(
      `${join(root, 'images', 'alpha', 'image.json')}: includes[0] "bravo" is not an image of this tree (no images/bravo/Dockerfile)`,
    );
  });

  /** The refusal of `image` in a tree of its own where `alpha` includes `includes`, and the folder it is read from. */
  async function refusedAlpha(includes: readonly string[], extra: Readonly<Record<string, unknown>> = {}) {
    const root = await tempRoot('asha-includes-def-');
    await write(root, { ...TREE, ...extra, 'images/alpha/image.json': { tools: [], includes } });
    const error = await rejection(new Definitions(root).image('alpha'));
    expect(error.constructor).toBe(ImageManifestInvalid);
    return { message: error.message, file: join(root, 'images', 'alpha', 'image.json') };
  }

  it('looks at every name of the list, not the last alone: a missing one first, or in the middle, is refused naming its place', async () => {
    const refused = await Promise.all(
      [
        ['ghost', 'bravo'],
        ['bravo', 'ghost', 'charlie'],
        ['bravo', 'charlie', 'ghost'],
        ['ghost', 'nowhere'],
      ].map((includes) => refusedAlpha(includes)),
    );
    expect(refused.map((r) => r.message.slice(r.file.length + 2))).toEqual([
      'includes[0] "ghost" is not an image of this tree (no images/ghost/Dockerfile)',
      'includes[1] "ghost" is not an image of this tree (no images/ghost/Dockerfile)',
      'includes[2] "ghost" is not an image of this tree (no images/ghost/Dockerfile)',
      'includes[0] "ghost" is not an image of this tree (no images/ghost/Dockerfile)',
    ]);
    // The same list with each in the tree is read: in the order written.
    const root = await tempRoot('asha-includes-def-');
    await write(root, { ...TREE, 'images/alpha/image.json': { tools: [], includes: ['charlie', 'bravo'] } });
    expect((await new Definitions(root).image('alpha')).manifest.includes).toEqual(['charlie', 'bravo']);
  });

  it('refuses a name no folder can have, and one that is a file, in the same words as one that is missing', async () => {
    const overlong = 'x'.repeat(OVERLONG_NAME_LENGTH);
    const refused = await Promise.all(
      [overlong, 'notes'].map((name) => refusedAlpha([name], { 'images/notes': 'not a folder\n' })),
    );
    expect(refused.map((r) => r.message.slice(r.file.length + 2))).toEqual(
      [overlong, 'notes'].map(
        (name) => `includes[0] "${name}" is not an image of this tree (no images/${name}/Dockerfile)`,
      ),
    );
  });

  it('refuses an included image that itself includes another, naming both: its context holds one level, so the third would be missing', async () => {
    const root = await tempRoot('asha-includes-def-');
    await write(root, TREE);
    const error = await rejection(new Definitions(root).image('foxtrot'));
    expect(error.constructor).toBe(ImageManifestInvalid);
    expect(error.message).toBe(
      `${join(root, 'images', 'foxtrot', 'image.json')}: includes[0] "alpha" itself includes "bravo" (images/alpha/image.json), which its context would not hold when the image starts: an included image includes no other, one level being all a context holds (docs/architecture/recipes.md#image)`,
    );
    // The image that is included is not refused for its own list: it is read as it always was.
    expect((await new Definitions(root).image('alpha')).manifest.includes).toEqual(['bravo']);
  });

  it('names every image the included one includes, and the entry that is wrong, and refuses two that include each other', async () => {
    const root = await tempRoot('asha-includes-def-');
    await write(root, {
      ...TREE,
      'images/golf/Dockerfile': 'FROM scratch\n',
      'images/golf/image.json': { tools: [], includes: ['bravo', 'delta'] },
      'images/hotel/Dockerfile': 'FROM scratch\n',
      'images/hotel/image.json': { tools: [], includes: ['golf'] },
      'images/juliet/Dockerfile': 'FROM scratch\n',
      'images/juliet/image.json': { tools: [], includes: ['hotel'] },
    });
    const messages = await Promise.all(
      ['hotel', 'juliet'].map(async (name) => (await rejection(new Definitions(root).image(name))).message),
    );
    expect(messages.map((m) => m.slice(m.indexOf(': includes[') + 2, m.indexOf(' (images/')))).toEqual([
      'includes[0] "golf" itself includes "bravo", "delta"',
      'includes[0] "hotel" itself includes "golf"',
    ]);
    // Two images that include each other: each is refused for the other's include.
    await write(root, {
      'images/golf/image.json': { tools: [], includes: ['hotel'] },
      'images/hotel/image.json': { tools: [], includes: ['golf'] },
    });
    const both = await Promise.all(
      ['golf', 'hotel'].map(async (name) => (await rejection(new Definitions(root).image(name))).message),
    );
    expect(both.map((m) => m.slice(m.indexOf(': includes[') + 2, m.indexOf(' (images/')))).toEqual([
      'includes[0] "hotel" itself includes "golf"',
      'includes[0] "golf" itself includes "hotel"',
    ]);
  });

  it('looks at every included image for its includes, not the first alone: the second of two is the one refused', async () => {
    const root = await tempRoot('asha-includes-def-');
    await write(root, {
      ...TREE,
      'images/kilo/Dockerfile': 'FROM scratch\n',
      'images/kilo/image.json': { tools: [], includes: ['charlie', 'alpha'] },
    });
    const error = await rejection(new Definitions(root).image('kilo'));
    expect(error.message).toBe(
      `${join(root, 'images', 'kilo', 'image.json')}: includes[1] "alpha" itself includes "bravo" (images/alpha/image.json), which its context would not hold when the image starts: an included image includes no other, one level being all a context holds (docs/architecture/recipes.md#image)`,
    );
  });

  it("reads an included image's manifest for its own includes alone, and names its file when it cannot be read", async () => {
    const root = await tempRoot('asha-includes-def-');
    await write(root, TREE);
    await rm(join(root, 'images', 'bravo', 'image.json'));
    const error = await rejection(new Definitions(root).image('alpha'));
    expect(error.constructor).toBe(ImageManifestInvalid);
    expect(error.message).toBe(
      `${join(root, 'images', 'bravo', 'image.json')}: missing: every image declares its tools here ({"tools": []} for none)`,
    );
  });

  it('refuses the image itself, which is read with its own name', async () => {
    const root = await tempRoot('asha-includes-def-');
    await write(root, { ...TREE, 'images/alpha/image.json': { tools: [], includes: ['bravo', 'alpha'] } });
    const error = await rejection(new Definitions(root).image('alpha'));
    expect(error.constructor).toBe(ImageManifestInvalid);
    expect(error.message).toBe(
      `${join(root, 'images', 'alpha', 'image.json')}: includes[1] "alpha" is the image itself, which its context always holds`,
    );
  });

  it("reads a pack's image against the tree's images: the pack's own are no included image", async () => {
    const root = await tempRoot('asha-includes-def-');
    const pack: PackRoot = {
      id: 'pack_x',
      dir: join(root, 'modules', 'pack_x'),
      manifest: {
        id: 'pack_x',
        version: '1.0.0',
        files: {},
        licence: { id: 'mit', url: 'https://example.com/LICENSE', read: '2026-10-26' },
        hosts: [],
        secrets: [],
        cost: { model: 'local' },
        kind: 'TeamPack',
        python: [],
        commands: [],
      },
    };
    await write(root, {
      ...TREE,
      'modules/pack_x/images/inpack/Dockerfile': 'FROM scratch\n',
      'modules/pack_x/images/inpack/image.json': { tools: [], includes: ['bravo'] },
      'modules/pack_x/images/other/Dockerfile': 'FROM scratch\n',
      'modules/pack_x/images/other/image.json': { tools: [] },
      'modules/pack_x/images/wrong/Dockerfile': 'FROM scratch\n',
      'modules/pack_x/images/wrong/image.json': { tools: [], includes: ['other'] },
      'modules/pack_x/images/self/Dockerfile': 'FROM scratch\n',
      'modules/pack_x/images/self/image.json': { tools: [], includes: ['bravo', 'self'] },
    });
    const definitions = new Definitions(root, [pack]);
    expect((await definitions.image('inpack')).manifest.includes).toEqual(['bravo']);
    const error = await rejection(definitions.image('wrong'));
    expect(error.message).toBe(
      `${join(pack.dir, 'images', 'wrong', 'image.json')}: includes[0] "other" is not an image of this tree (no images/other/Dockerfile)`,
    );
    // A pack's image is no more allowed to include itself than the tree's.
    const itself = await rejection(definitions.image('self'));
    expect(itself.constructor).toBe(ImageManifestInvalid);
    expect(itself.message).toBe(
      `${join(pack.dir, 'images', 'self', 'image.json')}: includes[1] "self" is the image itself, which its context always holds`,
    );
  });
});

describe('a staged context holds the included images compiled code, and only that', () => {
  /** What `npm run build` leaves: the shared code, the SDK, each image's compiled folder, and the agent packages. */
  const BUILT = {
    'dist/src/shared/a.js': 'export const a = 1;\n',
    'dist/src/agent-sdk/b.js': 'export const b = 2;\n',
    'dist/images/alpha/src/main.js': 'console.log("alpha");\n',
    'dist/images/delta/src/main.js': 'console.log("delta");\n',
    'dist/images/bravo/src/lib.js': 'export const lib = 1;\n',
    'dist/images/bravo/src/deep/more.js': 'export const more = 1;\n',
    'dist/images/charlie/src/third.js': 'export const third = 1;\n',
    'dist/agent-packages/package.json': { name: 'demo' },
    'dist/agent-packages/package-lock.json': { lockfileVersion: LOCKFILE_VERSION, packages: { '': { name: 'demo' } } },
  } as const;

  async function stagedRoot(): Promise<{ root: string; staging: string }> {
    const root = await tempRoot('asha-includes-root-');
    await write(root, { ...TREE, ...BUILT });
    return { root, staging: await tempRoot('asha-includes-staging-') };
  }

  async function stage(root: string, staging: string, name = 'alpha') {
    const image = await new Definitions(root).image(name);
    return stageAgentImage({ root, image, stagingParent: staging, contexts: new StagedContexts() });
  }

  it("copies each included image's compiled folder to app/images/<name>, beside the image's own", async () => {
    const { root, staging } = await stagedRoot();
    const { spec } = await stage(root, staging);
    expect(await listFiles(spec.contextDir)).toEqual([
      'Dockerfile',
      'app/images/alpha/image.json',
      'app/images/alpha/src/main.js',
      'app/images/bravo/src/deep/more.js',
      'app/images/bravo/src/lib.js',
      'app/src/agent-sdk/b.js',
      'app/src/shared/a.js',
    ]);
    expect(await readFile(join(spec.contextDir, 'app/images/bravo/src/lib.js'), 'utf8')).toBe(
      'export const lib = 1;\n',
    );
    // The context is what its digest says it is.
    expect(await directoryDigest(spec.contextDir)).toBe(spec.sourceDigest);
  });

  it('stages nothing else of an included image: not its image.json, Dockerfile or other files, nor its vendored files', async () => {
    const { root, staging } = await stagedRoot();
    const { spec } = await stage(root, staging);
    const files = await listFiles(spec.contextDir);
    expect(files.filter((f) => f.startsWith('app/images/bravo/') && !f.startsWith('app/images/bravo/src/'))).toEqual(
      [],
    );
    expect(files.filter((f) => f.includes('charlie'))).toEqual([]);
    expect(
      files.filter((f) => f.endsWith('opencode.json') || f.startsWith('vendor/') || f.includes('pkg.tgz')),
    ).toEqual([]);
    // bravo declares a vendored file, but only the manifest of the image being staged decides what is vendored: this
    // staging was given no download cache, which an image that vendors would need, and did not ask for one.
    expect((await new Definitions(root).image('alpha')).manifest.vendor).toBeUndefined();
  });

  it('follows no include of an included image: given one whose manifest lists another, it stages the names listed and no more', async () => {
    const { root, staging } = await stagedRoot();
    // The loader refuses this tree (an included image includes none); staging is handed the definition itself, so that it
    // is seen to copy what the manifest of the image being staged lists, and not what the included image's lists.
    await write(root, { 'images/bravo/image.json': { tools: [], includes: ['charlie'] } });
    const file = join(root, 'images', 'alpha', 'image.json');
    const image = {
      name: 'alpha',
      dir: join(root, 'images', 'alpha'),
      repository: 'asha-image-alpha',
      manifest: parseImageManifest({ tools: [], includes: ['bravo'] }, file, 'alpha'),
    };
    const { spec } = await stageAgentImage({ root, image, stagingParent: staging, contexts: new StagedContexts() });
    const files = await listFiles(spec.contextDir);
    expect(files.filter((f) => f.startsWith('app/images/bravo/')).length).toBeGreaterThan(0);
    expect(files.filter((f) => f.includes('charlie'))).toEqual([]);
  });

  it('copies each of several included images, and a change in any one of them, or in the first listed, is a new context', async () => {
    const { root, staging } = await stagedRoot();
    const first = await stage(root, staging, 'delta');
    expect(await listFiles(first.spec.contextDir)).toEqual([
      'Dockerfile',
      'app/images/bravo/src/deep/more.js',
      'app/images/bravo/src/lib.js',
      'app/images/charlie/src/third.js',
      'app/images/delta/image.json',
      'app/images/delta/src/main.js',
      'app/src/agent-sdk/b.js',
      'app/src/shared/a.js',
    ]);
    expect(await directoryDigest(first.spec.contextDir)).toBe(first.spec.sourceDigest);
    // A byte of the second listed, then of the first listed (the second put back), then the first listed's file removed.
    await write(root, { 'dist/images/charlie/src/third.js': 'export const third = 2;\n' });
    const second = (await stage(root, staging, 'delta')).spec.sourceDigest;
    await write(root, { 'dist/images/charlie/src/third.js': 'export const third = 1;\n' });
    await write(root, { 'dist/images/bravo/src/lib.js': 'export const lib = 2;\n' });
    const firstChanged = (await stage(root, staging, 'delta')).spec.sourceDigest;
    await write(root, { 'dist/images/bravo/src/lib.js': 'export const lib = 1;\n' });
    await rm(join(root, 'dist/images/bravo/src/deep/more.js'));
    const removed = (await stage(root, staging, 'delta')).spec.sourceDigest;
    expect(new Set([first.spec.sourceDigest, second, firstChanged, removed]).size).toBe(FOUR_DIGESTS);
    // Each is on its own: the missing compiled folder of the second listed is named, not skipped for the first.
    await rm(join(root, 'dist', 'images', 'charlie'), { recursive: true });
    const error = await rejection(stage(root, staging, 'delta'));
    expect((error as ImageSourceMissing).path).toBe(join(root, 'dist', 'images', 'charlie'));
  });

  it("gives a new context when the included image's code changes by a byte, a file added or a file removed, and the first again when it is put back", async () => {
    const { root, staging } = await stagedRoot();
    const before = (await stage(root, staging)).spec.sourceDigest;
    await write(root, { 'dist/images/bravo/src/lib.js': 'export const lib = 2;\n' });
    const changed = await stage(root, staging);
    expect(await readFile(join(changed.spec.contextDir, 'app/images/bravo/src/lib.js'), 'utf8')).toBe(
      'export const lib = 2;\n',
    );
    await write(root, { 'dist/images/bravo/src/added.js': 'export const added = 1;\n' });
    const added = (await stage(root, staging)).spec.sourceDigest;
    await rm(join(root, 'dist/images/bravo/src/added.js'));
    await rm(join(root, 'dist/images/bravo/src/deep/more.js'));
    const removed = (await stage(root, staging)).spec.sourceDigest;
    expect(new Set([before, changed.spec.sourceDigest, added, removed]).size).toBe(FOUR_DIGESTS);
    await write(root, {
      'dist/images/bravo/src/lib.js': 'export const lib = 1;\n',
      'dist/images/bravo/src/deep/more.js': 'export const more = 1;\n',
    });
    expect((await stage(root, staging)).spec.sourceDigest).toBe(before);
  });

  it('does not change the context when an image that is not included changes', async () => {
    const { root, staging } = await stagedRoot();
    const before = (await stage(root, staging)).spec.sourceDigest;
    await write(root, { 'dist/images/charlie/src/third.js': 'export const third = 2;\n' });
    expect((await stage(root, staging)).spec.sourceDigest).toBe(before);
  });

  it('fails with ImageSourceMissing naming the compiled folder when the build did not make it, leaving no staged folder', async () => {
    const { root, staging } = await stagedRoot();
    await rm(join(root, 'dist', 'images', 'bravo'), { recursive: true });
    const error = await rejection(stage(root, staging));
    expect(error).toBeInstanceOf(ImageSourceMissing);
    expect((error as ImageSourceMissing).path).toBe(join(root, 'dist', 'images', 'bravo'));
    expect(await readdir(staging)).toEqual([]);
  });

  it('stages an image that includes none exactly as before: its own folder and manifest, the shared code and the SDK', async () => {
    const { root, staging } = await stagedRoot();
    const { spec } = await stage(root, staging, 'charlie');
    expect(await listFiles(spec.contextDir)).toEqual([
      'Dockerfile',
      'app/images/charlie/image.json',
      'app/images/charlie/src/third.js',
      'app/src/agent-sdk/b.js',
      'app/src/shared/a.js',
    ]);
  });
});

describe("nothing of an included image is granted or run: the running image's own manifest alone decides", () => {
  const RECIPE = {
    id: 'keeper',
    image: 'alpha',
    description: 'Keeps things.',
    prompt: 'you keep things.',
    model: 'm-1',
    startupTimeoutMs: STARTUP_TIMEOUT_MS,
    messageTimeoutMs: MESSAGE_TIMEOUT_MS,
    chat: { temperature: 0 },
    tools: [] as string[],
  };

  it("gives the including image none of the included image's tools, answer tools, loop tools, flags, state schema or vendored files", async () => {
    const root = await tempRoot('asha-includes-grant-');
    await write(root, TREE);
    const definitions = new Definitions(root);
    const included = await definitions.image('bravo');
    // The fixture's point: the included image does declare all of that, and its own manifest says so.
    expect(included.manifest).toMatchObject({
      keepsMemory: true,
      eraseUser: true,
      stateSchema: STATE_SCHEMA,
      scripted: true,
      runModels: true,
      folder: true,
      answerTools: ['bravo_answer'],
      loopTools: [{ name: 'bravo_loop', class: 'files' }],
    });
    expect(included.manifest.tools.map((t) => t.name)).toEqual(['bravo_tool']);
    expect(included.manifest.vendor?.map((v) => v.file)).toEqual(['pkg.tgz']);
    // The including image's own manifest is exactly its own: no key, no tool, nothing taken from bravo.
    const image = await definitions.image('alpha');
    expect(image.manifest).toStrictEqual({
      tools: [],
      answerTools: [],
      keepsMemory: false,
      eraseUser: false,
      stateSchema: null,
      includes: ['bravo'],
    });
    // No label of the build: bravo's erase mode and state schema are not alpha's.
    expect(imageLabels(image)).toEqual({});
  });

  it("offers a recipe on the including image none of the included image's tools, and the gateway admits none of its names", async () => {
    const root = await tempRoot('asha-includes-grant-');
    await write(root, TREE);
    const image = await new Definitions(root).image('alpha');
    const errors = ['bravo_tool', 'bravo_answer', 'bravo_loop'].map((name) =>
      thrownBy(() => resolveTools({ recipe: 'keeper', selected: [name], image, granted: [] })),
    );
    expect(errors.map((e) => (e as Error).constructor)).toEqual(errors.map(() => ToolSelectionInvalid));
    expect(errors.map((e) => (e as Error).message)).toEqual(
      ['bravo_tool', 'bravo_answer', 'bravo_loop'].map(
        (name) =>
          `recipes/keeper.json: selects tool "${name}", which neither image "alpha" (images/alpha/image.json), the common tools, the selectable channel tools nor the decide tool declare`,
      ),
    );
    const selection = resolveTools({ recipe: 'keeper', selected: ['read_file'], image, granted: [] });
    expect([...selection.allowed].sort(byCodeUnit)).toEqual([
      'consult',
      'list_agents',
      'pass',
      'read_file',
      'reply',
      'send_message',
    ]);
  });

  it('refuses a recipe that persists memory on the including image though the included image keeps memory', async () => {
    const root = await tempRoot('asha-includes-grant-');
    await write(root, TREE);
    const image = await new Definitions(root).image('alpha');
    const recipe = fixedRecipe(parseRecipe({ ...RECIPE, persist: ['memory'] }, 'recipes/keeper.json'));
    const error = thrownBy(() => {
      checkPersistence({ recipe, recipeFile: 'recipes/keeper.json', image, solo: true });
    });
    expect((error as Error).constructor).toBe(DefinitionError);
    expect((error as Error).message).toBe(
      'recipes/keeper.json: persists "memory", but its image "alpha" does not declare "keepsMemory": true in images/alpha/image.json',
    );
  });

  it("stages the including image's manifest and none of the included image's", async () => {
    const root = await tempRoot('asha-includes-grant-');
    await write(root, {
      ...TREE,
      'dist/src/shared/a.js': '\n',
      'dist/src/agent-sdk/b.js': '\n',
      'dist/images/alpha/src/main.js': '\n',
      'dist/images/bravo/src/lib.js': '\n',
      'dist/agent-packages/package.json': { name: 'demo' },
      'dist/agent-packages/package-lock.json': {
        lockfileVersion: LOCKFILE_VERSION,
        packages: { '': { name: 'demo' } },
      },
    });
    const image = await new Definitions(root).image('alpha');
    const { spec } = await stageAgentImage({
      root,
      image,
      stagingParent: await tempRoot('asha-includes-staging-'),
      contexts: new StagedContexts(),
    });
    expect((await listFiles(spec.contextDir)).filter((f) => f.endsWith('/image.json'))).toEqual([
      'app/images/alpha/image.json',
    ]);
    expect(JSON.parse(await readFile(join(spec.contextDir, 'app/images/alpha/image.json'), 'utf8'))).toEqual({
      tools: [],
      includes: ['bravo'],
    });
  });
});
