// A host job environment's declared catalogue models (docs/plans/archive/model-training-team.md Answered 93): each resolved from
// the pack's catalogue/ when its files list the entry, else the tree's; given to the environment's jobs after its own
// entries, each once; an id of no catalogue, and an entry not pinned, refused naming the file.

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { declaredHostModels, servedHostEntries } from '../../src/daemon/modules/host-catalogue.js';
import { parseModuleManifest, type TeamPackManifest } from '../../src/shared/modules.js';

const REPO = join(import.meta.dirname, '..', '..');

type Raw = Record<string, unknown>;

/** A fixture revision and sha256, and a file's and a job's bounds. */
const REVISION = 'f'.repeat(40);
const SHA256 = 'a'.repeat(64);
const FILE_SHA256 = 'b'.repeat(64);
const FILE_SIZE = 4;
const TIMEOUT_MS = 60_000;

const NO_BUDGET = (): Promise<number> => Promise.reject(new Error('no command of the environment has a ladder'));

/** A hosted entry of the pack's, served by environment `env`, its one file `file`. */
function hosted(id: string, env: string, file: string): Raw {
  return {
    kind: 'hosted',
    id,
    repo: `fixture/${id}`,
    revision: REVISION,
    weights: file,
    files: [
      { path: file, size: FILE_SIZE, sha256: SHA256 },
      { path: 'LICENSE', size: FILE_SIZE, sha256: SHA256 },
    ],
    license: {
      id: 'apache-2.0',
      source: `https://huggingface.co/fixture/${id}/blob/${REVISION}/LICENSE`,
      verified: '2026-11-29',
    },
    serve: { env },
  };
}

/** A pack with one host job environment `twin` declaring `models`, and `listed` catalogue files in its files. */
function manifest(models: readonly string[] | undefined, listed: readonly string[]): TeamPackManifest {
  const files = [
    'team.json',
    'python/twin/requirements.lock',
    'python/twin/licences.json',
    'python/twin/blocks.py',
    ...listed.map((id) => `catalogue/${id}.json`),
  ];
  const parsed = parseModuleManifest(
    {
      id: 'pack_t',
      kind: 'TeamPack',
      version: '0.1.0',
      licence: { id: 'Apache-2.0', url: 'https://example.com/license', read: '2026-11-29' },
      hosts: [],
      secrets: [],
      cost: { model: 'local' },
      python: [
        {
          id: 'twin',
          mode: 'host',
          python: '3.14',
          lock: 'python/twin/requirements.lock',
          licences: 'python/twin/licences.json',
          job: { entry: 'python/twin/blocks.py' },
          ...(models === undefined ? {} : { models }),
        },
      ],
      commands: [
        {
          name: 'quantise',
          env: 'twin',
          description: 'Quantises.',
          classes: [],
          timeoutMs: TIMEOUT_MS,
          prefix: [],
          fixed: [],
          job: { gpu: false, resumable: false, diskGiB: 1, floorGiB: 1, peakGiB: 1 },
          arguments: {},
        },
      ],
      files: Object.fromEntries(files.map((path) => [path, FILE_SHA256])),
    },
    'module.json',
  );
  if (parsed.kind !== 'TeamPack') throw new Error('not a pack');
  return parsed;
}

describe("a host job environment's declared models (model-training-team Answered 93)", () => {
  let base: string;
  let pack: string;
  let tree: string;
  let chat: Raw;

  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), 'asha-declared-'));
    pack = join(base, 'pack_t');
    tree = join(base, 'tree');
    await mkdir(join(pack, 'catalogue'), { recursive: true });
    await mkdir(join(tree, 'catalogue'), { recursive: true });
    chat = JSON.parse(await readFile(join(REPO, 'catalogue', 'qwen3-8b-q4_k_m.json'), 'utf8')) as Raw;
    await writeFile(join(tree, 'catalogue', 'qwen3-8b-q4_k_m.json'), JSON.stringify(chat));
  });

  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  it("resolves each in its order: the pack's entry when its files list one, else the tree's", async () => {
    await writeFile(join(pack, 'catalogue', 'own-m.json'), JSON.stringify(hosted('own-m', 'other', 'w.safetensors')));
    const entries = await declaredHostModels(pack, tree, manifest(['qwen3-8b-q4_k_m', 'own-m'], ['own-m']), 'twin');
    expect(entries.map((e) => [e.id, e.kind, e.revision])).toEqual([
      ['qwen3-8b-q4_k_m', 'chat', '7c41481f57cb95916b40956ab2f0b139b296d974'],
      ['own-m', 'hosted', REVISION],
    ]);
  });

  it('gives none for an environment that declares none', async () => {
    expect(await declaredHostModels(pack, tree, manifest(undefined, []), 'twin')).toEqual([]);
  });

  it("gives the environment's jobs its own entries first, then the declared ones not among them, each once", async () => {
    await writeFile(join(pack, 'catalogue', 'a-own.json'), JSON.stringify(hosted('a-own', 'twin', 'a.safetensors')));
    await writeFile(join(pack, 'catalogue', 'b-own.json'), JSON.stringify(hosted('b-own', 'twin', 'b.safetensors')));
    const served = await servedHostEntries(
      pack,
      manifest(['qwen3-8b-q4_k_m', 'b-own'], ['a-own', 'b-own']),
      'twin',
      NO_BUDGET,
      tree,
    );
    expect(served.map((e) => e.id)).toEqual(['a-own', 'b-own', 'qwen3-8b-q4_k_m']);
  });

  it("refuses an id that is no catalogue entry of the pack's files or of the tree, naming the file", async () => {
    // The pack's folder holds a file of the id, but its files do not list it: it is not read.
    await writeFile(
      join(pack, 'catalogue', 'unlisted.json'),
      JSON.stringify(hosted('unlisted', 'twin', 'u.safetensors')),
    );
    const file = join(tree, 'catalogue', 'unlisted.json');
    await expect(declaredHostModels(pack, tree, manifest(['unlisted'], []), 'twin')).rejects.toMatchObject({
      name: 'DefinitionError',
      message: `${file}: pack pack_t's python[0].models names "unlisted", which is no catalogue entry of the pack's files or of the tree (model-training-team Answered 93)`,
    });
  });

  it('refuses an entry that is not pinned by its revision, naming the file', async () => {
    const unpinned = Object.fromEntries(Object.entries(chat).filter(([key]) => key !== 'revision'));
    await writeFile(join(tree, 'catalogue', 'qwen3-8b-q4_k_m.json'), JSON.stringify(unpinned));
    const file = join(tree, 'catalogue', 'qwen3-8b-q4_k_m.json');
    await expect(declaredHostModels(pack, tree, manifest(['qwen3-8b-q4_k_m'], []), 'twin')).rejects.toMatchObject({
      name: 'DefinitionError',
      message: `${file}: missing field revision`,
    });
  });

  it('refuses an entry whose id is not its file name', async () => {
    await writeFile(join(tree, 'catalogue', 'other-id.json'), JSON.stringify(chat));
    const file = join(tree, 'catalogue', 'other-id.json');
    await expect(declaredHostModels(pack, tree, manifest(['other-id'], []), 'twin')).rejects.toMatchObject({
      name: 'DefinitionError',
      message: `${file}: id "qwen3-8b-q4_k_m" does not match its file name "other-id"`,
    });
  });
});
