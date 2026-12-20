// A host pack's catalogue entries and whether an installed host pack works in a home (host-pack-auto-install R7),
// over the repository's own image_generation pack: its manifest, lock and catalogue as shipped, its models' files
// made sparse at their catalogue sizes, and codesign scripted. Shipped with the image_generation pack from 0.2.11
// (docs/plans/archive/oss-release.md R2, R12; until then an internal twin, its subject the pack the export left out); the
// shipped half is host-catalogue.test.ts.

import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { DefinitionError, type HostedModelEntry } from '../../src/daemon/definitions/index.js';
import { isModelCached, treeDigest } from '../../src/daemon/model-store/index.js';
import { hostCatalogueEntries, hostPackMissing } from '../../src/daemon/modules/host-catalogue.js';
import { hostBundleOf } from '../../src/daemon/python/bundle.js';
import { present } from '../../src/shared/assert-present.js';
import { parseModuleManifest, type TeamPackManifest } from '../../src/shared/modules.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { FakeRunner, fail, ok } from '../helpers/fakes.js';

const REPO = join(import.meta.dirname, '..', '..');
const PACK = join(REPO, 'modules', 'image_generation');

/** The install budget of a pack that declares no ladder: never asked (docs/plans/archive/image-generation.md R6). */
const NO_LADDER = (): Promise<number> => Promise.reject(new Error('the pack declares no ladder'));
/** The engine tools of a pack none of whose commands names one (model-builds R26). */
const NO_TOOLS = (): Promise<readonly string[]> => Promise.resolve([]);

/** A model's folder as the store promotes it: every file at its catalogue size, sparse; `short` one byte less. */
async function sparseFolder(dir: string, entry: HostedModelEntry, short?: string): Promise<void> {
  await Promise.all(
    entry.files.map(async (file) => {
      const path = join(dir, file.path);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, '');
      await truncate(path, file.path === short ? file.size - 1 : file.size);
    }),
  );
}

async function packManifest(): Promise<TeamPackManifest> {
  const file = join(PACK, 'module.json');
  const manifest = parseModuleManifest(JSON.parse(await readFile(file, 'utf8')), file, 'image_generation');
  if (manifest.kind !== 'TeamPack') throw new Error('image_generation is not a TeamPack');
  return manifest;
}

describe('hostCatalogueEntries', () => {
  it("is the pack's hosted entries its environment serves, and none for another environment or no catalogue folder", async () => {
    const entries = await hostCatalogueEntries(join(PACK, 'catalogue'), 'images');
    // The pack's twenty-three entries (docs/plans/archive/image-generation.md R7, and birefnet for P2's method (c)), all hosted and all the images environment's, in code-unit order of file name (hidream-i1-fast-text-encoders.json before hidream-i1-fast.json).
    const ids = (await readdir(join(PACK, 'catalogue'))).sort(byCodeUnit).map((f) => f.replace(/\.json$/, ''));
    expect(ids).toHaveLength(23);
    expect(entries.map((e) => ({ id: e.id, kind: e.kind, env: e.serve.env }))).toEqual(
      ids.map((id) => ({ id, kind: 'hosted', env: 'images' })),
    );
    expect(await hostCatalogueEntries(join(PACK, 'catalogue'), 'other')).toEqual([]);
    expect(await hostCatalogueEntries(join(PACK, 'no-such-folder'), 'images')).toEqual([]);
  });

  describe('over a scratch catalogue', () => {
    let dir: string;
    let shipped: Record<string, unknown>;

    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), 'asha-host-catalogue-'));
      shipped = JSON.parse(await readFile(join(PACK, 'catalogue', 'hidream-o1-image.json'), 'utf8')) as Record<
        string,
        unknown
      >;
    });

    afterEach(async () => {
      await chmod(dir, 0o700);
      await rm(dir, { recursive: true, force: true });
    });

    const hosted = (id: string, env: string) => JSON.stringify({ ...shipped, id, serve: { env } });

    it('keeps only the hosted entries of the environment, in code-unit order of file name, and reads no other file', async () => {
      // Code-unit order puts "Z" before "a"; a locale order would not.
      await writeFile(join(dir, 'a.json'), hosted('a-model', 'o1'));
      await writeFile(join(dir, 'Z.json'), hosted('z-model', 'o1'));
      await writeFile(join(dir, 'm.json'), hosted('other-env-model', 'o2'));
      await writeFile(
        join(dir, 'c.json'),
        JSON.stringify({
          kind: 'chat',
          id: 'a-chat',
          repo: 'Org/Model-GGUF',
          revision: 'a'.repeat(40),
          weights: 'model.gguf',
          files: [{ path: 'model.gguf', size: 10, sha256: 'b'.repeat(64) }],
          license: {
            id: 'apache-2.0',
            source: `https://huggingface.co/Org/Model-GGUF/blob/${'a'.repeat(40)}/README.md`,
            verified: '2026-09-26',
          },
          serve: { contextSize: 2048, residentPeakGiB: 3.5 },
          chat: { temperature: 0.7 },
          toolCallStart: '<tool_call>\n',
        }),
      );
      await writeFile(join(dir, 'notes.txt'), 'not JSON, and not a catalogue entry');
      expect((await hostCatalogueEntries(dir, 'o1')).map((e) => e.id)).toEqual(['z-model', 'a-model']);
      expect((await hostCatalogueEntries(dir, 'o2')).map((e) => e.id)).toEqual(['other-env-model']);
    });

    it('throws for an entry that is not JSON (SyntaxError) or does not parse as an entry (DefinitionError naming it)', async () => {
      await writeFile(join(dir, 'bad.json'), '{ not json');
      await expect(hostCatalogueEntries(dir, 'o1')).rejects.toBeInstanceOf(SyntaxError);
      await rm(join(dir, 'bad.json'));
      await writeFile(join(dir, 'odd.json'), JSON.stringify({ ...shipped, kind: 'weights' }));
      const error: unknown = await hostCatalogueEntries(dir, 'o1').catch((e: unknown) => e);
      expect(error).toBeInstanceOf(DefinitionError);
      expect([(error as DefinitionError).file, (error as DefinitionError).problem]).toEqual([
        'catalogue/odd.json',
        'kind must be "chat", "embedding", "decider", "decider-base" or "hosted"',
      ]);
    });

    it('throws for a folder that cannot be read for any reason but its absence (EACCES)', async () => {
      // A permission refusal holds only for a user that is not root: a root run fails here, saying so (the unit-test
      // review's R2-REL-003).
      expect(process.getuid?.(), 'this EACCES case needs a user that is not root').not.toBe(0);
      await chmod(dir, 0o000);
      await expect(hostCatalogueEntries(dir, 'o1')).rejects.toMatchObject({
        code: 'EACCES',
        syscall: 'scandir',
        path: dir,
      });
    });
  });
});

describe('hostPackMissing (R7)', () => {
  let root: string;
  let modelsDir: string;
  let home: string;
  let venv: string;
  let bundle: string;
  /**
   * The pack is laddered (image-generation R6): at its 27 GiB floor the install takes the rungs within it — generate's
   * hidream-o1 (26.1) and flux-2-klein-4b (26.3), edit's omnigen-v1 (25.2), as P2 measured them — so their three
   * entries are required, and birefnet, which no rung names, so it is always wanted (P2's method (c)).
   */
  const FLOOR_GIB = 27;
  const WANTED = ['birefnet', 'flux-2-klein-4b', 'hidream-o1-image', 'omnigen-v1'];
  const wantedEntries = async (): Promise<HostedModelEntry[]> =>
    (await hostCatalogueEntries(join(PACK, 'catalogue'), 'images')).filter((e) => WANTED.includes(e.id));

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'asha-host-current-'));
    home = join(root, 'home');
    modelsDir = join(home, 'models');
    await mkdir(modelsDir, { recursive: true });
    const lock = await readFile(join(PACK, 'python', 'images', 'requirements.lock'), 'utf8');
    venv = join(modelsDir, `python-${createHash('sha256').update(lock).digest('hex').slice(0, 12)}`);
    ({ bundle } = await hostBundleOf(venv, home, 'image_generation', 'images'));
    asked.length = 0;
    currentTools = [];
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  /** Every wanted entry cached; with `short`, that file of flux-2-klein-4b's one byte short. */
  async function cacheModels(short?: string): Promise<void> {
    for (const entry of await wantedEntries())
      await sparseFolder(
        join(modelsDir, `sha256-${treeDigest(entry.files)}`),
        entry,
        entry.id === 'flux-2-klein-4b' ? short : undefined,
      );
  }

  const asked: string[] = [];
  /** What the current engine files compute for the environment (model-builds R26): none, unless a test sets it. */
  let currentTools: readonly string[] = [];
  const check = async (runner: FakeRunner) =>
    hostPackMissing(PACK, await packManifest(), {
      modelsDir,
      root: REPO,
      home,
      runner,
      installBudgetGiB: (dir, m) => {
        asked.push(`${m.id} ${dir}`);
        return Promise.resolve(FLOOR_GIB);
      },
      engineTools: (dir, m, envId) => {
        asked.push(`tools ${m.id} ${envId} ${dir}`);
        return Promise.resolve(currentTools);
      },
    });

  it('names the venv when there is none, running nothing', async () => {
    const runner = new FakeRunner();
    expect(await check(runner)).toBe(`environment images's venv ${venv} is missing`);
    expect(runner.calls).toEqual([]);
  });

  it("names this home's bundle when the venv has none (another home's does not count: R10)", async () => {
    await mkdir(venv, { recursive: true });
    await mkdir(join(venv, 'Python-0123456789ab.app'));
    const runner = new FakeRunner();
    expect(await check(runner)).toBe(`environment images's bundle ${bundle} is missing`);
    expect(runner.calls).toEqual([]);
  });

  it('names the bundle when it does not verify, codesign asked once, bounded', async () => {
    await mkdir(bundle, { recursive: true });
    const runner = new FakeRunner().on('/usr/bin/codesign --verify', fail(1, 'invalid signature'));
    expect(await check(runner)).toBe(`environment images's bundle ${bundle} does not verify`);
    expect(runner.calls).toEqual([
      { command: '/usr/bin/codesign', args: ['--verify', '--strict', bundle], options: { timeoutMs: 30_000 } },
    ]);
  });

  const verifyCall = () => ({
    command: '/usr/bin/codesign',
    args: ['--verify', '--strict', bundle],
    options: { timeoutMs: 30_000 },
  });
  /** The calls that read the signed entitlements back (model-builds R26): codesign's print, then plutil's JSON of it. */
  const readCalls = (signedBundle: string) => [
    {
      command: '/usr/bin/codesign',
      args: ['-d', '--entitlements', ':-', signedBundle],
      options: { timeoutMs: 30_000 },
    },
    {
      command: '/usr/bin/plutil',
      args: ['-convert', 'json', '-o', '-', expect.stringMatching(/\/asha-entitlements-[^/]+\/signed\.plist$/)],
      options: { timeoutMs: 30_000 },
    },
  ];
  const READ_ONLY = 'com.apple.security.temporary-exception.files.absolute-path.read-only';
  /** A runner whose bundle verifies and whose signature lists `readOnly`, as plutil reads it. */
  const signedWith = (readOnly: readonly string[]): FakeRunner =>
    new FakeRunner()
      .on('/usr/bin/codesign --verify', ok())
      .on('/usr/bin/codesign -d --entitlements :-', ok('PRINTED'))
      .on(
        '/usr/bin/plutil -convert json -o -',
        ok(
          JSON.stringify({
            'com.apple.security.app-sandbox': true,
            [READ_ONLY]: readOnly,
            'com.apple.security.temporary-exception.files.absolute-path.read-write': ['/w/'],
          }),
        ),
      );
  const quantizer = (commit12: string) => `${home}/engines/llama-cpp-1-${commit12}/bin/llama-quantize`;

  it('names the model when its folder is not in the cache, or a file is short of its size', async () => {
    await mkdir(bundle, { recursive: true });
    const absent = signedWith([`${venv}/`]);
    // The first wanted entry in the catalogue's order.
    expect(await check(absent)).toBe('model birefnet is not in the cache');
    expect(absent.calls).toEqual([verifyCall(), ...readCalls(bundle)]);
    await cacheModels('transformer/diffusion_pytorch_model.safetensors');
    const short = signedWith([`${venv}/`]);
    expect(await check(short)).toBe('model flux-2-klein-4b is not in the cache');
    expect(short.calls).toEqual([verifyCall(), ...readCalls(bundle)]);
  });

  it('is undefined when the venv, the verified bundle, its signed engine tools and every model file are there', async () => {
    await mkdir(bundle, { recursive: true });
    await cacheModels();
    currentTools = [quantizer('0123456789ab')];
    const runner = signedWith([`${venv}/`, quantizer('0123456789ab')]);
    // The twenty-one entries only rungs above the floor name are never asked for.
    expect(await check(runner)).toBeUndefined();
    expect(runner.calls).toEqual([verifyCall(), ...readCalls(bundle)]);
    expect(asked).toEqual([`image_generation ${PACK}`, `tools image_generation images ${PACK}`]);
  });

  // model-builds R26 and Answered 15: the install signs the engine tools' paths the engine files give then; a start
  // renders the ones they give now. When those differ, every start fails its verify, so the boot installs again.
  it("names the bundle when an engine's commit was bumped under the same id: its signature lists the old folder's tool, before any model is looked for", async () => {
    await mkdir(bundle, { recursive: true });
    currentTools = [quantizer('fedcba987654')];
    const runner = signedWith([`${venv}/`, quantizer('0123456789ab')]);
    expect(await check(runner)).toBe(
      `environment images's bundle ${bundle} is signed for the engine tools ${JSON.stringify([quantizer('0123456789ab')])}, not the engine files' ${JSON.stringify([quantizer('fedcba987654')])}`,
    );
    expect(runner.calls).toEqual([verifyCall(), ...readCalls(bundle)]);
    // No model is cached: the tools' check answered before any model's was reached.
    expect(asked).toEqual([`image_generation ${PACK}`, `tools image_generation images ${PACK}`]);
  });

  it('names the bundle when it was signed before engine tools were signed at all (before 50f9f672): its signature lists none', async () => {
    await mkdir(bundle, { recursive: true });
    currentTools = [quantizer('0123456789ab'), `${home}/engines/llama-cpp-1-0123456789ab/convert/`];
    const runner = signedWith([`${venv}/`, '/opt/homebrew/']);
    expect(await check(runner)).toBe(
      `environment images's bundle ${bundle} is signed for the engine tools [], not the engine files' ${JSON.stringify(currentTools)}`,
    );
    expect(runner.calls).toEqual([verifyCall(), ...readCalls(bundle)]);
  });

  it('names the bundle when it lists a tool the engine files no longer give', async () => {
    await mkdir(bundle, { recursive: true });
    const runner = signedWith([`${venv}/`, quantizer('0123456789ab')]);
    expect(await check(runner)).toBe(
      `environment images's bundle ${bundle} is signed for the engine tools ${JSON.stringify([quantizer('0123456789ab')])}, not the engine files' []`,
    );
  });

  it("throws naming the bundle when its signature's entitlements do not print, or have no read-only list", async () => {
    await mkdir(bundle, { recursive: true });
    const unprinted = new FakeRunner()
      .on('/usr/bin/codesign --verify', ok())
      .on('/usr/bin/codesign -d --entitlements :-', fail(1, 'no signature'));
    await expect(check(unprinted)).rejects.toEqual(
      new Error(`the bundle ${bundle}'s entitlements do not read: codesign exited 1`),
    );
    const listless = new FakeRunner()
      .on('/usr/bin/codesign --verify', ok())
      .on('/usr/bin/codesign -d --entitlements :-', ok('PRINTED'))
      .on('/usr/bin/plutil -convert json -o -', ok('{"com.apple.security.app-sandbox":true}'));
    await expect(check(listless)).rejects.toEqual(
      new Error(`the bundle ${bundle}'s entitlements list no read-only paths`),
    );
  });

  describe('a pack of several environments', () => {
    // A scratch installed copy: a container environment (whose lock is absent, so reading it would throw) and two
    // host environments with locks of their own, so each has its own venv; no catalogue/, so no models.
    let installed: string;
    let manifest: TeamPackManifest;
    const venvOf = (lock: string): string =>
      join(modelsDir, `python-${createHash('sha256').update(lock).digest('hex').slice(0, 12)}`);

    beforeEach(async () => {
      installed = join(root, 'installed');
      await mkdir(join(installed, 'python'), { recursive: true });
      await writeFile(join(installed, 'python', 'h1.lock'), 'h1 lock\n');
      await writeFile(join(installed, 'python', 'h2.lock'), 'h2 lock\n');
      const shipped = await packManifest();
      const [images] = shipped.python;
      const env = present(images, 'the images environment');
      manifest = {
        ...shipped,
        python: [
          { ...env, id: 'c', mode: 'container', lock: 'python/absent.lock' },
          { ...env, id: 'h1', lock: 'python/h1.lock' },
          { ...env, id: 'h2', lock: 'python/h2.lock' },
        ],
      };
    });

    const bundleOf = async (lock: string, envId: string) =>
      (await hostBundleOf(venvOf(lock), home, 'image_generation', envId)).bundle;

    it('answers the first host environment that is missing something, skips the container one, and runs no later check', async () => {
      // h2 is whole; h1 has no venv. A check of h2 would ask codesign.
      await mkdir(await bundleOf('h2 lock\n', 'h2'), { recursive: true });
      const runner = new FakeRunner().on('/usr/bin/codesign --verify', ok());
      expect(
        await hostPackMissing(installed, manifest, {
          modelsDir,
          root: REPO,
          home,
          runner,
          installBudgetGiB: NO_LADDER,
          engineTools: NO_TOOLS,
        }),
      ).toBe(`environment h1's venv ${venvOf('h1 lock\n')} is missing`);
      expect(runner.calls).toEqual([]);
    });

    it('goes on to the next host environment when one is whole, and names what the next one misses', async () => {
      const h1Bundle = await bundleOf('h1 lock\n', 'h1');
      await mkdir(h1Bundle, { recursive: true });
      const runner = signedWith([`${venvOf('h1 lock\n')}/`]);
      expect(
        await hostPackMissing(installed, manifest, {
          modelsDir,
          root: REPO,
          home,
          runner,
          installBudgetGiB: NO_LADDER,
          engineTools: NO_TOOLS,
        }),
      ).toBe(`environment h2's venv ${venvOf('h2 lock\n')} is missing`);
      expect(runner.calls).toEqual([
        { command: '/usr/bin/codesign', args: ['--verify', '--strict', h1Bundle], options: { timeoutMs: 30_000 } },
        ...readCalls(h1Bundle),
      ]);
    });

    it("a laddered environment needs only the models of the rungs the install's budget takes: one a skipped rung alone names is never missing (docs/plans/archive/image-generation.md R6; A5)", async () => {
      // h1 laddered: small (9.6 GiB) names m-small, big (41 GiB) names m-big; m-small is cached, m-big is not.
      const shipped = present(manifest.commands[0], "the pack's first command");
      const rung = (value: string, peakGiB: number, models: string[]) => ({
        value,
        peakGiB,
        benchmarkSeconds: 30,
        steps: 4,
        summary: `${value}, a fixture pipeline`,
        models,
      });
      const laddered: TeamPackManifest = {
        ...manifest,
        python: manifest.python.filter((env) => env.id === 'h1'),
        commands: [
          {
            ...shipped,
            env: 'h1',
            ladder: {
              argument: 'pipeline',
              default: 'small',
              rungs: [rung('small', 9.6, ['m-small']), rung('big', 41, ['m-big'])],
            },
          },
        ],
      };
      const [first] = await hostCatalogueEntries(join(PACK, 'catalogue'), 'images');
      const base = present(first, 'the first model');
      const entryOf = (id: string): HostedModelEntry => ({
        ...base,
        id,
        weights: `${id}.safetensors`,
        files: [{ path: `${id}.safetensors`, size: 4, sha256: 'a'.repeat(64) }],
        serve: { env: 'h1' },
      });
      await mkdir(join(installed, 'catalogue'));
      for (const id of ['m-small', 'm-big'])
        await writeFile(join(installed, 'catalogue', `${id}.json`), JSON.stringify(entryOf(id)));
      await sparseFolder(join(modelsDir, `sha256-${treeDigest(entryOf('m-small').files)}`), entryOf('m-small'));
      await mkdir(await bundleOf('h1 lock\n', 'h1'), { recursive: true });
      const asked: string[] = [];
      const missing = (budget: number) =>
        hostPackMissing(installed, laddered, {
          modelsDir,
          root: REPO,
          home,
          runner: signedWith([]),
          engineTools: NO_TOOLS,
          installBudgetGiB: (dir, m) => {
            asked.push(`${m.id} ${dir}`);
            return Promise.resolve(budget);
          },
        });
      expect(await missing(37.1)).toBeUndefined();
      expect(await missing(41)).toBe('model m-big is not in the cache');
      expect(asked).toEqual([`image_generation ${installed}`, `image_generation ${installed}`]);
    });
  });
});

describe('isModelCached', () => {
  it('is true only for a folder holding every file at its size', async () => {
    const modelsDir = await mkdtemp(join(tmpdir(), 'asha-cached-'));
    try {
      const [entry] = await hostCatalogueEntries(join(PACK, 'catalogue'), 'images');
      const e = present(entry, 'the first model');
      expect(await isModelCached(modelsDir, e)).toBe(false);
      const dir = join(modelsDir, `sha256-${treeDigest(e.files)}`);
      await sparseFolder(dir, e);
      expect(await isModelCached(modelsDir, e)).toBe(true);
      const last = present(e.files.at(-1), 'a file');
      await truncate(join(dir, last.path), last.size + 1);
      expect(await isModelCached(modelsDir, e)).toBe(false);
    } finally {
      await rm(modelsDir, { recursive: true, force: true });
    }
  });
});
