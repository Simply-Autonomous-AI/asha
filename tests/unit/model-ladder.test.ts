// docs/plans/archive/model-ladder.md: the ladder file (R1, A1) and a rung's pass (R3, A3), on the fixture tree of
// tests/fixtures/ladders/ — three rungs, big-model 340, mid-model 41 and small-model 20 GiB, and an eval of 5 cases
// and 3 repeats — copied into a temporary folder for each test.

import { existsSync, readdirSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  DefinitionError,
  Definitions,
  ladderRungModels,
  parseCatalogueEntry,
  parseRecipe,
  type ChatModelEntry,
} from '../../src/daemon/definitions/index.js';
import {
  launchedRecipe,
  resolveLadders,
  type LadderResolutionProps,
  type LaunchRecipe,
} from '../../src/daemon/agents/ladder-resolution.js';
import { ModuleRefused } from '../../src/daemon/modules/index.js';
import { CommandNotFound, CommandTimedOut, type CommandRunner } from '../../src/daemon/process/index.js';
import { present } from '../../src/shared/assert-present.js';
import { RecordingLogger } from '../helpers/fakes.js';
import type { PackRoot } from '../../src/daemon/definitions/packs.js';
import type { Engine } from '../../src/daemon/definitions/engines.js';
import type { ModuleManifest } from '../../src/shared/modules.js';
import { parsePointer, StateStoreCorrupt } from '../../src/daemon/state/index.js';
import { entryIdentity, loadLadder, type FoundEntry, type ModelLadder } from '../../src/daemon/definitions/ladders.js';
import { ladderBudgetGiB, type MachineMemory, type MemoryContributor } from '../../src/daemon/modules/ladder.js';
import {
  GPU_WORKING_SET_SHARE,
  LLAMA_VERSION_TIMEOUT_MS,
  chooseRung,
  compareVersions,
  llamaServerVersionOnce,
  servingLlamaServerVersion,
  llamaVersion,
  versionText,
  type LlamaServerVersion,
} from '../../src/daemon/modules/model-ladder.js';
import { sha256Hex, writeEvalRecord, type EvalRun } from '../../src/shared/eval-record.js';
import { checkRecordPath, writeCheckRecord } from '../../src/shared/eval-check-record.js';
import { CHAT_IDLE_BOUND_MS, CHAT_QUEUE_BOUND_MS } from '../../src/daemon/model-gateway/index.js';
import {
  SMALL_RUNG_RECORD_FIELDS,
  silenceBoundProblems,
  silenceRecord,
  smallRungProblems,
  standInRungs,
  type RungEntryBounds,
  type SilenceFigures,
} from '../helpers/ladder-records.js';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
const FIXTURE = resolve(import.meta.dirname, '..', 'fixtures', 'ladders');
const LADDER = join('ladders', 'coding.json');
const VERSION_LINE = 'version: 0.7.0 (build 11669, commit 620d2225c)';

const roots: string[] = [];
afterEach(async () => {
  for (const dir of roots.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** A copy of the fixture tree in a new temporary folder. */
async function fixtureRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'model-ladder-'));
  roots.push(root);
  await cp(FIXTURE, root, { recursive: true });
  return root;
}

/** Reads a JSON file under `root`. */
async function readJson(root: string, path: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(root, path), 'utf8')) as Record<string, unknown>;
}

/** Writes `value` as JSON at `path` under `root`, making its folder. */
async function writeJson(root: string, path: string, value: unknown): Promise<void> {
  await mkdir(join(root, path, '..'), { recursive: true });
  await writeFile(join(root, path), `${JSON.stringify(value, null, 2)}\n`);
}

/** The fixture ladder with `over` merged over it, written back. */
async function editLadder(root: string, over: Record<string, unknown>, path = LADDER): Promise<void> {
  await writeJson(root, path, { ...(await readJson(root, path)), ...over });
}

/** A chat entry like the fixture's, with `serve` and the id given. */
function chatEntry(id: string, serve: Record<string, unknown>): Record<string, unknown> {
  const revision = `${'0'.repeat(39)}1`;
  return {
    kind: 'chat',
    id,
    repo: `fixture/${id}`,
    revision,
    weights: `${id}.gguf`,
    files: [
      { path: `${id}.gguf`, size: 1000, sha256: 'a'.repeat(64) },
      { path: 'LICENSE', size: 10, sha256: 'b'.repeat(64) },
    ],
    license: {
      id: 'apache-2.0',
      source: `https://huggingface.co/fixture/${id}/blob/${revision}/LICENSE`,
      verified: '2026-11-26',
    },
    serve,
    chat: { temperature: 0 },
    toolCallStart: '<tool_call>\n',
  };
}

/** The fixture eval's 15 runs, all passing unless `passing` is less. */
function runs(passing = 15): EvalRun[] {
  return Array.from({ length: 15 }, (_, i) => ({
    case: `case-${String(Math.floor(i / 3) + 1)}`,
    repeat: (i % 3) + 1,
    passed: i < passing,
    ms: 1000,
  }));
}

/** Writes `model`'s passing record through the shared writer and names it in the ladder; returns the record's path. */
async function pass(
  root: string,
  model: string,
  options: { readonly runs?: EvalRun[]; readonly dirty?: boolean; readonly llamaServer?: string } = {},
): Promise<string> {
  const file = join(root, 'catalogue', `${model}.json`);
  const entry = parseCatalogueEntry(JSON.parse(await readFile(file, 'utf8')), file);
  const written = await writeEvalRecord({
    root,
    evalPath: 'evals/coding-team',
    entry: await entryIdentity({ file, entry }),
    llamaServer: options.llamaServer ?? VERSION_LINE,
    machine: { memoryGiB: 512, colimaGiB: 64 },
    tree: { commit: 'c'.repeat(40), dirty: options.dirty ?? false },
    allowDirty: options.dirty ?? false,
    ranAt: new Date('2026-11-25T00:00:00.000Z'),
    runs: options.runs ?? runs(),
  });
  const path = `evals/coding-team/results/${model}.json`;
  await setPassed(root, model, { file: path, sha256: sha256Hex(await readFile(written.file)) });
  return path;
}

/** Sets `model`'s rung's `passed` in the fixture ladder. */
async function setPassed(root: string, model: string, passed: unknown): Promise<void> {
  const ladder = await readJson(root, LADDER);
  const rungs = (ladder['rungs'] as { model: string }[]).map((r) => (r.model === model ? { ...r, passed } : r));
  await editLadder(root, { rungs });
}

/** The catalogue entry `model` of `dir`, or undefined when it has none. */
async function entryIn(dir: string, model: string): Promise<FoundEntry | undefined> {
  const file = join(dir, 'catalogue', `${model}.json`);
  if (!existsSync(file)) return undefined;
  return { file, entry: parseCatalogueEntry(JSON.parse(await readFile(file, 'utf8')), file) };
}

/**
 * The ladder `id` of `root` loaded whole, its entries found from `root` first and then from `tree` (R1: a pack's own
 * catalogue first, then the tree's; the tree's own ladder asks the tree alone).
 */
async function loadFrom(root: string, tree = root, id = 'coding'): Promise<ModelLadder> {
  const file = join(root, 'ladders', `${id}.json`);
  return loadLadder({
    raw: JSON.parse(await readFile(file, 'utf8')),
    file,
    name: id,
    root,
    entryOf: async (model) => (await entryIn(root, model)) ?? (root === tree ? undefined : entryIn(tree, model)),
  });
}

/** The fixture ladder `coding` of the tree `root`. */
function load(root: string): Promise<ModelLadder> {
  return loadFrom(root);
}

/** Expects the load to be refused with `problem`, naming the ladder's file. */
async function refused(root: string, problem: string): Promise<void> {
  await expect(load(root)).rejects.toStrictEqual(new DefinitionError(join(root, LADDER), problem));
}

describe('ladder file (R1, A1)', () => {
  it('loads a valid tree ladder, its rungs in file order with their entries peaks, all candidates', async () => {
    const root = await fixtureRoot();
    const ladder = await load(root);
    expect(ladder).toEqual({
      id: 'coding',
      description: 'The fixture ladder of the model-ladder tests: three rungs, best first.',
      eval: 'evals/coding-team',
      evalRuns: 15,
      minContextSize: 8192,
      rungs: [
        { model: 'big-model', peakGiB: 340, passed: null, llamaServer: null },
        { model: 'mid-model', peakGiB: 41, passed: null, llamaServer: null },
        { model: 'small-model', peakGiB: 20, passed: null, llamaServer: null },
      ],
      file: join(root, LADDER),
      root,
    });
  });

  it("loads a pack's ladder, its eval resolved from the pack's folder, its own catalogue before the tree's", async () => {
    const root = await fixtureRoot();
    const packDir = join(root, 'modules', 'coders');
    await cp(join(root, 'evals'), join(packDir, 'evals'), { recursive: true });
    await cp(join(root, 'recipes'), join(packDir, 'recipes'), { recursive: true });
    await cp(join(root, 'inputs'), join(packDir, 'inputs'), { recursive: true });
    await writeJson(packDir, LADDER, await readJson(root, LADDER));
    // The pack's own small-model, 18 GiB, shadows the tree's 20 GiB for its ladder.
    await writeJson(
      packDir,
      'catalogue/small-model.json',
      chatEntry('small-model', { contextSize: 8192, residentPeakGiB: 18 }),
    );
    await pass(packDir, 'small-model', {});
    // The tree's own ladder of that name differs: the pack's is the one its recipe finds.
    await editLadder(root, { description: "The tree's ladder." });
    const ladder = await loadFrom(packDir, root);
    expect(ladder.root).toBe(packDir);
    expect(ladder.file).toBe(join(packDir, LADDER));
    expect(ladder.rungs[2]).toEqual({
      model: 'small-model',
      peakGiB: 18,
      passed: {
        file: 'evals/coding-team/results/small-model.json',
        sha256: expect.stringMatching(/^[0-9a-f]{64}$/) as unknown,
      },
      llamaServer: VERSION_LINE,
    });
    // big-model, which the pack lacks, is the tree's.
    expect(ladder.rungs[0]?.peakGiB).toBe(340);
  });

  it.each([
    ['an unknown key', { more: 1 }, 'unknown field more'],
    ['an id unlike its file name', { id: 'other' }, 'id "other" does not match its file name "coding"'],
    ['evalRuns of 0', { evalRuns: 0 }, 'evalRuns must be an integer from 1 to 1000'],
    [
      'a minContextSize below 8,192',
      { minContextSize: 4096 },
      'minContextSize must be an integer from 8192 to 1048576',
    ],
    ['an eval outside evals/', { eval: 'tests/coding' }, 'eval "tests/coding" must be a path beginning evals/'],
    [
      'nine rungs',
      { rungs: Array.from({ length: 9 }, () => ({ model: 'small-model', passed: null })) },
      'rungs must be 1 to 8 rungs',
    ],
    ['no rung', { rungs: [] }, 'rungs must be 1 to 8 rungs'],
    [
      'a repeated model',
      {
        rungs: [
          { model: 'mid-model', passed: null },
          { model: 'small-model', passed: null },
          { model: 'mid-model', passed: null },
        ],
      },
      'rungs[2].model "mid-model" is named twice',
    ],
    [
      "a provider's model",
      { rungs: [{ model: 'bedrock/claude', passed: null }] },
      'rungs[0].model "bedrock/claude" is a provider\'s model; a rung is a catalogue chat entry',
    ],
    [
      'a rung that is no entry',
      { rungs: [{ model: 'gone-model', passed: null }] },
      'rungs[0].model "gone-model" is no catalogue entry',
    ],
    [
      'a rung with an unknown key',
      { rungs: [{ model: 'small-model', passed: null, why: 1 }] },
      'unknown field rungs[0].why',
    ],
    ['an empty description', { description: '' }, 'description must be a non-empty string'],
    ['a rung that is no object', { rungs: ['small-model'] }, 'rungs[0]. must be an object'],
    [
      'a rung whose model is no catalogue id',
      { rungs: [{ model: 'Small-Model', passed: null }] },
      'rungs[0].model "Small-Model" does not match /^[a-z0-9][a-z0-9._-]*$/',
    ],
    [
      'a passed sha256 that is not 64 lowercase hex',
      {
        rungs: [
          { model: 'small-model', passed: { file: 'evals/coding-team/results/small-model.json', sha256: 'ABC' } },
        ],
      },
      'rungs[0].passed.sha256 "ABC" does not match /^[0-9a-f]{64}$/',
    ],
  ])('refuses %s, naming the field', async (_, over, problem) => {
    const root = await fixtureRoot();
    await editLadder(root, over);
    await refused(root, problem);
  });

  it('refuses a missing evalRuns, naming it', async () => {
    const root = await fixtureRoot();
    const ladder = await readJson(root, LADDER);
    delete ladder['evalRuns'];
    await writeJson(root, LADDER, ladder);
    await refused(root, 'missing field evalRuns');
  });

  it('refuses an embedding entry, an entry with no peak and one below minContextSize, naming the rung', async () => {
    const root = await fixtureRoot();
    await cp(
      join(REPO_ROOT, 'catalogue', 'qwen3-embedding-0.6b-q8_0.json'),
      join(root, 'catalogue', 'qwen3-embedding-0.6b-q8_0.json'),
    );
    await editLadder(root, { rungs: [{ model: 'qwen3-embedding-0.6b-q8_0', passed: null }] });
    await refused(root, 'rungs[0].model "qwen3-embedding-0.6b-q8_0" is an embedding entry, not a chat entry');

    await writeJson(root, 'catalogue/no-peak.json', chatEntry('no-peak', { contextSize: 8192 }));
    await editLadder(root, {
      rungs: [
        { model: 'small-model', passed: null },
        { model: 'no-peak', passed: null },
      ],
    });
    // The entry itself is refused first, by the definitions (resource-scheduler R6), naming its own file.
    await expect(load(root)).rejects.toStrictEqual(
      new DefinitionError(
        join(root, 'catalogue', 'no-peak.json'),
        'serve.residentPeakGiB is missing: every chat and embedding entry records its measured peak (docs/plans/archive/resource-scheduler.md R6)',
      ),
    );

    await editLadder(root, { minContextSize: 16384, rungs: [{ model: 'small-model', passed: null }] });
    await refused(root, 'rungs[0].model "small-model" serves a window of 8192 tokens, below minContextSize 16384');
  });

  it('loads a ladder of candidates alone though its eval folder does not exist', async () => {
    const root = await fixtureRoot();
    await rm(join(root, 'evals'), { recursive: true });
    await expect(load(root)).resolves.toMatchObject({ id: 'coding' });
  });

  it("loads every committed ladder of the tree through the daemon's definitions", async () => {
    const dir = join(REPO_ROOT, 'ladders');
    const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.json')) : [];
    const definitions = new Definitions(REPO_ROOT);
    for (const f of files) await expect(definitions.ladder(f.slice(0, -'.json'.length))).resolves.toBeDefined();
  });
});

/** A pack `coders` under the fixture tree, its manifest listing `files`. */
function packOf(root: string, files: Record<string, string>): PackRoot {
  return { id: 'coders', manifest: { files } as unknown as ModuleManifest, dir: join(root, 'modules', 'coders') };
}

describe("ladder file (R1, A1): the daemon's definitions", () => {
  it('loads a tree ladder by its id, the same ladder the loader gives', async () => {
    const root = await fixtureRoot();
    expect(await new Definitions(root).ladder('coding')).toEqual(await load(root));
  });

  it("finds a pack recipe's ladder in its pack first, its entries in the pack's catalogue first", async () => {
    const root = await fixtureRoot();
    const pack = packOf(root, { 'ladders/coding.json': 'a'.repeat(64) });
    await writeJson(pack.dir, LADDER, { ...(await readJson(root, LADDER)), description: "The pack's ladder." });
    await writeJson(
      pack.dir,
      'catalogue/small-model.json',
      chatEntry('small-model', { contextSize: 8192, residentPeakGiB: 18 }),
    );
    const ladder = await new Definitions(root, [pack]).ladder('coding', join(pack.dir, 'recipes', 'coder.json'));
    expect([ladder.root, ladder.description, ladder.rungs.map((r) => r.peakGiB)]).toEqual([
      pack.dir,
      "The pack's ladder.",
      [340, 41, 18],
    ]);
  });

  it("finds the tree ladder for a pack recipe whose pack has none, and the tree's for a tree recipe", async () => {
    const root = await fixtureRoot();
    const pack = packOf(root, {});
    await mkdir(join(pack.dir, 'recipes'), { recursive: true });
    const definitions = new Definitions(root, [pack]);
    expect((await definitions.ladder('coding', join(pack.dir, 'recipes', 'coder.json'))).root).toBe(root);
    expect((await definitions.ladder('coding', join(root, 'recipes', 'coder.json'))).root).toBe(root);
  });

  it("refuses a pack's ladder its manifest's files do not list", async () => {
    const root = await fixtureRoot();
    const pack = packOf(root, {});
    await writeJson(pack.dir, LADDER, await readJson(root, LADDER));
    await expect(
      new Definitions(root, [pack]).ladder('coding', join(pack.dir, 'recipes', 'coder.json')),
    ).rejects.toThrow(
      new DefinitionError(join(pack.dir, LADDER), "pack coders: ladder coding is not listed in its manifest's files"),
    );
  });

  it('refuses a ladder no root has, naming it, and in a pack naming the pack', async () => {
    const root = await fixtureRoot();
    await expect(new Definitions(root).ladder('other')).rejects.toThrow(
      new DefinitionError(
        join(root, 'ladders', 'other.json'),
        'model ladder "other" does not exist: no ladders/other.json in the tree',
      ),
    );
    const pack = packOf(root, {});
    const recipe = join(pack.dir, 'recipes', 'coder.json');
    await expect(new Definitions(root, [pack]).ladder('other', recipe)).rejects.toThrow(
      new DefinitionError(
        recipe,
        'model ladder "other" does not exist: no ladders/other.json in pack coders or in the tree',
      ),
    );
  });

  it("never reads the folder's README as a ladder: only <id>.json is one", async () => {
    const root = await fixtureRoot();
    await writeFile(join(root, 'ladders', 'README.md'), '# not a ladder\n');
    const definitions = new Definitions(root);
    await expect(definitions.ladder('coding')).resolves.toMatchObject({ id: 'coding' });
    await expect(definitions.ladder('README')).rejects.toThrow('modelLadder "README" does not match');
    await expect(definitions.ladder('readme')).rejects.toThrow('model ladder "readme" does not exist');
    await expect(definitions.ladder('../catalogue/small-model')).rejects.toThrow('does not match');
  });
});

describe('a rung has passed (R3, A3)', () => {
  it('loads a rung whose record is this entry, these recipes and this eval, clean, at every case', async () => {
    const root = await fixtureRoot();
    const path = await pass(root, 'mid-model');
    const ladder = await load(root);
    expect(ladder.rungs[1]).toEqual({
      model: 'mid-model',
      peakGiB: 41,
      passed: { file: path, sha256: sha256Hex(await readFile(join(root, path))) },
      llamaServer: VERSION_LINE,
    });
    expect(ladder.rungs[0]?.passed).toBeNull();
  });

  it('refuses a missing record file and a wrong sha256, naming the rung', async () => {
    const root = await fixtureRoot();
    await setPassed(root, 'mid-model', { file: 'evals/coding-team/results/mid-model.json', sha256: 'f'.repeat(64) });
    await refused(root, 'rung 2, mid-model: its passed file evals/coding-team/results/mid-model.json does not exist');
    await pass(root, 'mid-model');
    await setPassed(root, 'mid-model', { file: 'evals/coding-team/results/mid-model.json', sha256: 'f'.repeat(64) });
    await refused(
      root,
      'rung 2, mid-model: evals/coding-team/results/mid-model.json does not have the sha256 its passed names',
    );
  });

  it("refuses a passed file outside the eval's results/", async () => {
    const root = await fixtureRoot();
    await setPassed(root, 'mid-model', { file: 'evals/other/results/mid-model.json', sha256: 'f'.repeat(64) });
    await refused(
      root,
      'rungs[1].passed.file "evals/other/results/mid-model.json" is not under evals/coding-team/results/',
    );
  });

  it("refuses another entry's record", async () => {
    const root = await fixtureRoot();
    const path = await pass(root, 'small-model');
    await setPassed(root, 'mid-model', { file: path, sha256: sha256Hex(await readFile(join(root, path))) });
    await refused(root, `rung 2, mid-model: ${path}: its entry.id is "small-model", not "mid-model"`);
  });

  it('refuses an entry file changed by one byte, its window say', async () => {
    const root = await fixtureRoot();
    const path = await pass(root, 'mid-model');
    const entry = await readJson(root, 'catalogue/mid-model.json');
    await writeJson(root, 'catalogue/mid-model.json', { ...entry, serve: { contextSize: 8193, residentPeakGiB: 41 } });
    await refused(
      root,
      `rung 2, mid-model: ${path}: its entry.sha256 is not the sha256 of mid-model's catalogue file as it is now`,
    );
  });

  it('refuses another tree digest', async () => {
    const root = await fixtureRoot();
    const path = await pass(root, 'mid-model');
    const record = await readJson(root, path);
    const entryBytes = await readFile(join(root, 'catalogue', 'mid-model.json'));
    const changed = {
      ...record,
      entry: { ...(record['entry'] as object), sha256: sha256Hex(entryBytes), treeDigest: `sha256-${'e'.repeat(64)}` },
    };
    await writeJson(root, path, changed);
    await setPassed(root, 'mid-model', { file: path, sha256: sha256Hex(await readFile(join(root, path))) });
    await refused(root, `rung 2, mid-model: ${path}: its entry.treeDigest is not the tree digest of mid-model's files`);
  });

  it.each([
    [
      'a changed case file of the eval',
      'evals/coding-team/cases/case-3.json',
      "its evalSha256 is not the eval folder's as it is now",
    ],
  ])('refuses %s', async (_, file, difference) => {
    const root = await fixtureRoot();
    const path = await pass(root, 'mid-model');
    await writeFile(join(root, file), `${await readFile(join(root, file), 'utf8')}x`);
    await refused(root, `rung 2, mid-model: ${path}: ${difference}`);
  });

  it('refuses a record written from a dirty tree', async () => {
    const root = await fixtureRoot();
    const path = await pass(root, 'mid-model', { dirty: true });
    await refused(root, `rung 2, mid-model: ${path}: it was written from a dirty tree`);
  });

  it('refuses 14/15, and 1/1, against evalRuns 15', async () => {
    const root = await fixtureRoot();
    const path = await pass(root, 'mid-model', { runs: runs(14) });
    await refused(root, `rung 2, mid-model: ${path}: it passed 14/15, not 15/15`);

    // A record of one case run once, every other field this tree's: refused for its count alone.
    const root2 = await fixtureRoot();
    const path2 = await pass(root2, 'mid-model');
    const record = await readJson(root2, path2);
    await writeJson(root2, path2, { ...record, cases: 1, repeats: 1, passed: '1/1', runs: runs().slice(0, 1) });
    await setPassed(root2, 'mid-model', { file: path2, sha256: sha256Hex(await readFile(join(root2, path2))) });
    await refused(root2, `rung 2, mid-model: ${path2}: it passed 1/1, not 15/15`);
  });

  it('refuses an eval.json whose cases × repeats is not evalRuns', async () => {
    const root = await fixtureRoot();
    await pass(root, 'mid-model');
    await writeJson(root, 'evals/coding-team/eval.json', { recipes: ['recipes/coder.json'], cases: 1, repeats: 1 });
    await refused(root, "evalRuns 15 is not evals/coding-team/eval.json's 1 cases × 1 repeats");
  });

  it('refuses a record whose llamaServer holds no version, naming the rung', async () => {
    const root = await fixtureRoot();
    const path = await pass(root, 'mid-model', { llamaServer: 'unknown' });
    await refused(root, `rung 2, mid-model: ${path}: its llamaServer "unknown" holds no version`);
  });

  it('refuses a passed rung whose eval has no eval.json', async () => {
    const root = await fixtureRoot();
    await pass(root, 'mid-model');
    await rm(join(root, 'evals', 'coding-team', 'eval.json'));
    await refused(root, 'a rung has passed and evals/coding-team/eval.json does not exist');
  });

  it('refuses a passed file that is not JSON, and one that is JSON but no eval record, naming the rung', async () => {
    const root = await fixtureRoot();
    const path = 'evals/coding-team/results/mid-model.json';
    await mkdir(join(root, 'evals', 'coding-team', 'results'));
    await writeFile(join(root, path), 'not json');
    await setPassed(root, 'mid-model', { file: path, sha256: sha256Hex('not json') });
    const syntax = ((): string => {
      try {
        JSON.parse('not json');
      } catch (error) {
        return (error as SyntaxError).message;
      }
      throw new Error('JSON.parse("not json") parsed');
    })();
    await refused(root, `rung 2, mid-model: ${path} is no eval record: ${syntax}`);
    await writeFile(join(root, path), '{}');
    await setPassed(root, 'mid-model', { file: path, sha256: sha256Hex('{}') });
    await refused(root, `rung 2, mid-model: ${path} is no eval record: ${path}: missing field entry`);
  });

  it('rejects with the read error itself when a passed file cannot be read for another reason than its absence', async () => {
    const root = await fixtureRoot();
    const path = 'evals/coding-team/results/mid-model.json';
    // A folder where the record should be: reading it fails EISDIR, which is no "does not exist".
    await mkdir(join(root, path), { recursive: true });
    await setPassed(root, 'mid-model', { file: path, sha256: 'f'.repeat(64) });
    await expect(load(root)).rejects.toMatchObject({ code: 'EISDIR', syscall: 'read' });
  });

  it('refuses a passed rung whose eval.json is malformed, naming the field', async () => {
    const root = await fixtureRoot();
    await pass(root, 'mid-model');
    await writeJson(root, 'evals/coding-team/eval.json', { cases: 5, repeats: 3 });
    await refused(
      root,
      `evals/coding-team/eval.json: ${join(root, 'evals', 'coding-team', 'eval.json')}: missing field recipes`,
    );
  });

  it('refuses a passed rung whose eval names an inputs folder that is gone, and one that is a file', async () => {
    const root = await fixtureRoot();
    await pass(root, 'mid-model');
    await rm(join(root, 'inputs', 'coding'), { recursive: true });
    await refused(root, 'inputs folder inputs/coding does not exist');
    await writeFile(join(root, 'inputs', 'coding'), 'a file');
    await refused(root, 'inputs folder inputs/coding is not a folder');
  });

  // The short review's R1-DESIGN-006: a recipe eval.json names that is gone is refused naming the ladder and the recipe.
  it('refuses a passed rung whose eval names a recipe that is gone, naming it', async () => {
    const root = await fixtureRoot();
    await pass(root, 'mid-model');
    await writeJson(root, 'evals/coding-team/eval.json', {
      recipes: ['recipes/coder.json', 'recipes/gone.json'],
      cases: 5,
      repeats: 3,
      inputs: ['inputs/coding'],
    });
    await refused(root, 'recipe file recipes/gone.json does not exist');
  });

  it('loads a null rung as a candidate beside a passed one', async () => {
    const root = await fixtureRoot();
    await pass(root, 'small-model');
    const ladder = await load(root);
    expect(ladder.rungs.map((r) => r.passed === null)).toEqual([true, true, false]);
  });
});

/** The fixture eval's check: each of its five cases once, all passing unless `passing` is less (R14a). */
function checkRuns(passing = 5): EvalRun[] {
  return Array.from({ length: 5 }, (_, i) => ({
    case: `case-${String(i + 1)}`,
    repeat: 1,
    passed: i < passing,
    ms: 1000,
  }));
}

/** Writes `model`'s check record through the check writer at the tree as it is now; returns its path (R14a). */
async function check(
  root: string,
  model: string,
  options: { readonly runs?: EvalRun[]; readonly dirty?: boolean } = {},
): Promise<string> {
  const file = join(root, 'catalogue', `${model}.json`);
  const entry = parseCatalogueEntry(JSON.parse(await readFile(file, 'utf8')), file);
  await writeCheckRecord({
    root,
    evalPath: 'evals/coding-team',
    entry: await entryIdentity({ file, entry }),
    llamaServer: VERSION_LINE,
    machine: { memoryGiB: 512, colimaGiB: 64 },
    tree: { commit: 'd'.repeat(40), dirty: options.dirty ?? false },
    allowDirty: options.dirty ?? false,
    ranAt: new Date('2026-11-30T00:00:00.000Z'),
    runs: options.runs ?? checkRuns(),
  });
  return checkRecordPath('evals/coding-team', model);
}

/** Appends a byte to `file` under `root`: a change to the team (an inputs folder's file, or a recipe). */
async function touch(root: string, file: string): Promise<void> {
  await writeFile(join(root, file), `${await readFile(join(root, file), 'utf8')}x`);
}

const CHECK = 'evals/coding-team/results/checks/mid-model.json';
const INPUTS_DIFFER = "its inputsSha256 is not the eval's inputs' as they are now";
const RECIPES_DIFFER = "its recipesSha256 is not the eval's recipes' as they are now";

describe('changed since qualified (R3, R14a, A3a): a team change after a pass', () => {
  it.each([
    ['a file under an inputs folder changed by one byte', 'inputs/coding/pack.txt', INPUTS_DIFFER],
    ['a changed recipe the eval names', 'recipes/coder.json', RECIPES_DIFFER],
  ])('loads the rung for %s, marked changed since qualified, with no check', async (_, file, difference) => {
    const root = await fixtureRoot();
    const path = await pass(root, 'mid-model');
    await touch(root, file);
    const ladder = await load(root);
    expect(ladder.rungs[1]).toEqual({
      model: 'mid-model',
      peakGiB: 41,
      passed: { file: path, sha256: sha256Hex(await readFile(join(root, path))) },
      llamaServer: VERSION_LINE,
      changedSinceQualified: `${path}: ${difference}, and no check at the current team has passed: ${CHECK} does not exist`,
    });
  });

  it('names both listings when the recipes and the inputs both changed', async () => {
    const root = await fixtureRoot();
    const path = await pass(root, 'mid-model');
    await touch(root, 'recipes/coder.json');
    await touch(root, 'inputs/coding/pack.txt');
    expect((await load(root)).rungs[1]?.changedSinceQualified).toBe(
      `${path}: ${RECIPES_DIFFER}; ${INPUTS_DIFFER}, and no check at the current team has passed: ${CHECK} does not exist`,
    );
  });

  it('a check at the current team that passed every case clears the mark', async () => {
    const root = await fixtureRoot();
    const path = await pass(root, 'mid-model');
    await touch(root, 'inputs/coding/pack.txt');
    expect(await check(root, 'mid-model')).toBe(CHECK);
    expect((await load(root)).rungs[1]).toEqual({
      model: 'mid-model',
      peakGiB: 41,
      passed: { file: path, sha256: sha256Hex(await readFile(join(root, path))) },
      llamaServer: VERSION_LINE,
    });
  });

  it('a check at the current team that failed a case refuses the rung, naming the check record', async () => {
    const root = await fixtureRoot();
    await pass(root, 'mid-model');
    await touch(root, 'inputs/coding/pack.txt');
    await check(root, 'mid-model', { runs: checkRuns(4) });
    await refused(root, `rung 2, mid-model: ${CHECK}: the check at the current team passed 4/5, not 5/5`);
  });

  it('a check at another team decides nothing: passed or failed, the rung loads marked, the check named', async () => {
    for (const passing of [5, 0]) {
      const root = await fixtureRoot();
      const path = await pass(root, 'mid-model');
      await touch(root, 'inputs/coding/pack.txt');
      await check(root, 'mid-model', { runs: checkRuns(passing) });
      await touch(root, 'inputs/coding/pack.txt');
      expect((await load(root)).rungs[1]?.changedSinceQualified).toBe(
        `${path}: ${INPUTS_DIFFER}, and no check at the current team has passed: ${CHECK} was run at another team`,
      );
    }
  });

  it('a check written from a dirty tree clears nothing', async () => {
    const root = await fixtureRoot();
    const path = await pass(root, 'mid-model');
    await touch(root, 'inputs/coding/pack.txt');
    await check(root, 'mid-model', { dirty: true });
    expect((await load(root)).rungs[1]?.changedSinceQualified).toBe(
      `${path}: ${INPUTS_DIFFER}, and no check at the current team has passed: ${CHECK} was written from a dirty tree`,
    );
  });

  it('a check of another catalogue entry clears nothing', async () => {
    const root = await fixtureRoot();
    const path = await pass(root, 'mid-model');
    await touch(root, 'inputs/coding/pack.txt');
    await check(root, 'mid-model');
    const record = await readJson(root, CHECK);
    await writeJson(root, CHECK, { ...record, entry: { ...(record['entry'] as object), sha256: 'e'.repeat(64) } });
    expect((await load(root)).rungs[1]?.changedSinceQualified).toBe(
      `${path}: ${INPUTS_DIFFER}, and no check at the current team has passed: ${CHECK} was run on another catalogue entry`,
    );
  });

  it('refuses a check record that does not read, and one of more than one repeat, naming it', async () => {
    const root = await fixtureRoot();
    const path = await pass(root, 'mid-model');
    await touch(root, 'inputs/coding/pack.txt');
    await mkdir(join(root, 'evals', 'coding-team', 'results', 'checks'));
    await writeFile(join(root, CHECK), '{}');
    await refused(root, `rung 2, mid-model: ${CHECK} is no check record: ${CHECK}: missing field entry`);
    // The qualifying record itself, copied where a check belongs: 15 runs, three repeats.
    await writeFile(join(root, CHECK), await readFile(join(root, path)));
    await refused(root, `rung 2, mid-model: ${CHECK} is no check record: its repeats is 3, not 1`);
  });

  it('reads no check while the team is as qualified, even a failed one', async () => {
    const root = await fixtureRoot();
    const path = await pass(root, 'mid-model');
    await check(root, 'mid-model', { runs: checkRuns(0) });
    expect((await load(root)).rungs[1]).toEqual({
      model: 'mid-model',
      peakGiB: 41,
      passed: { file: path, sha256: sha256Hex(await readFile(join(root, path))) },
      llamaServer: VERSION_LINE,
    });
  });

  it.each([
    [
      'a changed case file of the eval',
      'evals/coding-team/cases/case-3.json',
      "its evalSha256 is not the eval folder's as it is now",
    ],
    [
      'a changed catalogue entry',
      'catalogue/mid-model.json',
      "its entry.sha256 is not the sha256 of mid-model's catalogue file as it is now",
    ],
  ])('still refuses %s beside a team change, a passing check at hand', async (_, file, difference) => {
    const root = await fixtureRoot();
    const path = await pass(root, 'mid-model');
    await touch(root, 'inputs/coding/pack.txt');
    await check(root, 'mid-model');
    if (file.endsWith('.json') && file.startsWith('catalogue/')) {
      const entry = await readJson(root, file);
      await writeJson(root, file, { ...entry, serve: { contextSize: 8193, residentPeakGiB: 41 } });
    } else await touch(root, file);
    await refused(root, `rung 2, mid-model: ${path}: ${difference}`);
  });
});

describe('llama.cpp version (R7, A25): reading and comparing', () => {
  it('reads the dotted run after the first version: , and nothing from a line without one', () => {
    expect(llamaVersion('version: 0.7.0 (build 11669, commit 620d2225c)')).toEqual([0, 7, 0]);
    expect(llamaVersion('ggml_metal_init: found\nversion: 0.10.0 (build 13000, commit 0123abcde)')).toEqual([0, 10, 0]);
    expect(llamaVersion('version: 0.7')).toEqual([0, 7]);
    expect(llamaVersion('unknown')).toBeUndefined();
    expect(llamaVersion('version: unknown')).toBeUndefined();
    expect(versionText([0, 7, 0])).toBe('0.7.0');
  });

  it('compares number by number from the left, a missing number counting as 0', () => {
    expect(compareVersions([0, 7], [0, 7, 0])).toBe(0);
    expect(compareVersions([0, 10, 0], [0, 9, 3])).toBeGreaterThan(0);
    expect(compareVersions([0, 5, 0], [0, 7, 0])).toBeLessThan(0);
    expect(compareVersions([0, 7, 0, 1], [0, 7])).toBeGreaterThan(0);
  });
});

const GIB = 1_073_741_824;
const FILE = '/tree/ladders/coding.json';

/** A machine of `memory` GiB whose asha VM is `vm` GiB, no other VM running. */
function machine(memory: number, vm: number): MachineMemory {
  return { hwMemsizeBytes: memory * GIB, colimaGiB: vm, otherVmsGiB: 0 };
}

/** A ladder of `rungs` as `[model, peak, passed]`, as the choice reads it. */
function ladderOf(rungs: readonly (readonly [string, number, boolean])[], id = 'coding') {
  return {
    id,
    eval: 'evals/coding-team',
    file: FILE,
    rungs: rungs.map(([model, peakGiB, passed]) => ({
      model,
      peakGiB,
      passed: passed ? { file: `evals/coding-team/results/${model}.json`, sha256: 'a'.repeat(64) } : null,
      llamaServer: passed ? VERSION_LINE : null,
    })),
  };
}

/** The three-rung fixture ladder, every rung passed unless `candidates` names it. */
function three(candidates: readonly string[] = []) {
  return ladderOf(
    (
      [
        ['big-model', 340],
        ['mid-model', 41],
        ['small-model', 20],
      ] as const
    ).map(([m, p]) => [m, p, !candidates.includes(m)] as const),
  );
}

const FIVE = [
  ['deepseek-v4.1-flash-1017-ud-q4_k_xl', 340],
  ['glm-5.3-flash-ud-q4_k_xl', 215],
  ['gpt-oss-120b-mxfp4', 75],
  ['qwen3.8-27b-q8_0-32k', 41],
  ['gemma-4-12b-it-q8_0', 20],
] as const;

/** The five candidates of The machines, every one passed unless `candidates` names it. */
function five(candidates: readonly string[] = []) {
  return ladderOf(FIVE.map(([m, p]) => [m, p, !candidates.includes(m)] as const));
}

describe('choice (R4, A4)', () => {
  it.each([
    [512, 64, 'big-model', 444],
    [96, 9, 'mid-model', 83],
    [48, 9, 'small-model', 35],
  ])("a %i GiB machine with a VM of %i takes %s, its budget the memory rule's", (memory, vm, model, budget) => {
    const m = machine(memory, vm);
    const result = chooseRung(three(), m, []);
    expect(result).toMatchObject({ ok: true, model, budgetGiB: budget });
    expect(budget).toBe(ladderBudgetGiB(m, []));
  });

  it('says the chosen rung and every earlier one it skipped (R7)', () => {
    expect(chooseRung(three(), machine(96, 9), [])).toEqual({
      ok: true,
      ladder: 'coding',
      model: 'mid-model',
      rung: 2,
      rungs: 3,
      peakGiB: 41,
      budgetGiB: 83,
      skipped: [{ model: 'big-model', why: 'needs 340 GiB' }],
      forced: false,
      candidate: false,
      llamaServer: VERSION_LINE,
      detail: 'coding: mid-model (rung 2 of 3, 41 GiB of 83 GiB); skipped big-model (needs 340 GiB)',
    });
    expect(chooseRung(three(), machine(48, 9), [])).toMatchObject({
      detail:
        'coding: small-model (rung 3 of 3, 20 GiB of 35 GiB); skipped big-model (needs 340 GiB); skipped mid-model (needs 41 GiB)',
    });
  });

  it('passes over a candidate: 512 takes the second when the first has not passed', () => {
    expect(chooseRung(three(['big-model']), machine(512, 64), [])).toMatchObject({
      model: 'mid-model',
      detail: 'coding: mid-model (rung 2 of 3, 41 GiB of 444 GiB); skipped big-model (not passed)',
    });
  });

  it('beside a fixed 19 GiB member on 48 leaves 16.0 GiB and chooses none', () => {
    const others: MemoryContributor[] = [{ name: 'qwen3-vl-8b-instruct-q4_k_m', peakGiB: 19 }];
    expect(ladderBudgetGiB(machine(48, 9), others)).toBe(16);
    expect(chooseRung(three(), machine(48, 9), others)).toEqual({
      ok: false,
      file: FILE,
      detail:
        "no rung of model ladder coding fits this machine: small-model, the least of them, needs 20 GiB resident and this launch has 16 GiB for it (48 GiB less the system's 4, colima's 9, qwen3-vl-8b-instruct-q4_k_m 19 GiB)",
      needsGiB: 20,
      hasGiB: 16,
    });
  });

  it('counts a fixed member whose model is the rung itself once: small-model is chosen on 48', () => {
    const others: MemoryContributor[] = [{ name: 'small-model', peakGiB: 20 }];
    expect(chooseRung(three(), machine(48, 9), others)).toMatchObject({
      model: 'small-model',
      budgetGiB: ladderBudgetGiB(machine(48, 9), []),
      detail:
        'coding: small-model (rung 3 of 3, 20 GiB of 35 GiB); skipped big-model (needs 340 GiB); skipped mid-model (needs 41 GiB)',
    });
  });

  it('resolves two ladders greedily on 96: the first takes mid-model and leaves 42.0 for the second', () => {
    const m = machine(96, 9);
    const first = chooseRung(three(), m, []);
    expect(first).toMatchObject({ model: 'mid-model', budgetGiB: 83 });
    const left: MemoryContributor[] = [{ name: 'mid-model', peakGiB: 41 }];
    expect(ladderBudgetGiB(m, left)).toBe(42);
    const second = ladderOf(
      [
        ['fifty-model', 50, true],
        ['twenty-model', 20, true],
      ],
      'second',
    );
    expect(chooseRung(second, m, left)).toMatchObject({
      model: 'twenty-model',
      budgetGiB: 42,
      detail: 'second: twenty-model (rung 2 of 2, 20 GiB of 42 GiB); skipped fifty-model (needs 50 GiB)',
    });
    const only = ladderOf([['fifty-model', 50, true]], 'only');
    expect(chooseRung(only, m, left)).toMatchObject({
      ok: false,
      detail:
        "no rung of model ladder only fits this machine: fifty-model, the least of them, needs 50 GiB resident and this launch has 42 GiB for it (96 GiB less the system's 4, colima's 9, mid-model 41 GiB)",
    });
  });

  it('subtracts another running colima VM, as the memory rule does', () => {
    const m: MachineMemory = { hwMemsizeBytes: 96 * GIB, colimaGiB: 9, otherVmsGiB: 50 };
    expect(chooseRung(three(), m, [])).toMatchObject({
      model: 'small-model',
      budgetGiB: ladderBudgetGiB(m, []),
      detail:
        'coding: small-model (rung 3 of 3, 20 GiB of 33 GiB); skipped big-model (needs 340 GiB); skipped mid-model (needs 41 GiB)',
    });
  });
});

describe('no rung (R6, A6)', () => {
  it('refuses a ladder none of whose rungs has passed, naming its eval', () => {
    expect(chooseRung(three(['big-model', 'mid-model', 'small-model']), machine(512, 64), [])).toEqual({
      ok: false,
      file: FILE,
      detail: 'model ladder coding has no rung that has passed evals/coding-team',
    });
  });

  it('names the later of two passed rungs of equal least peak, with the budget and its breakdown', () => {
    const tie = ladderOf([
      ['first-twenty', 20, true],
      ['second-twenty', 20, true],
    ]);
    const others: MemoryContributor[] = [{ name: 'qwen3-vl-8b-instruct-q4_k_m', peakGiB: 19 }];
    expect(chooseRung(tie, machine(48, 9), others)).toEqual({
      ok: false,
      file: FILE,
      detail:
        "no rung of model ladder coding fits this machine: second-twenty, the least of them, needs 20 GiB resident and this launch has 16 GiB for it (48 GiB less the system's 4, colima's 9, qwen3-vl-8b-instruct-q4_k_m 19 GiB)",
      needsGiB: 20,
      hasGiB: 16,
    });
  });
});

describe('forced (R9, A9): the choice', () => {
  it('chooses a forced candidate that fits, saying it was forced and not passed', () => {
    expect(chooseRung(three(['small-model']), machine(512, 64), [], 'small-model')).toMatchObject({
      ok: true,
      model: 'small-model',
      forced: true,
      candidate: true,
      llamaServer: null,
      skipped: [],
      detail: 'coding: small-model (rung 3 of 3, 20 GiB of 444 GiB), forced, not passed evals/coding-team',
    });
  });

  it("chooses a forced passed rung below the walk's, saying it was forced", () => {
    expect(chooseRung(three(), machine(512, 64), [], 'mid-model')).toMatchObject({
      model: 'mid-model',
      forced: true,
      candidate: false,
      detail: 'coding: mid-model (rung 2 of 3, 41 GiB of 444 GiB), forced',
    });
  });

  it("refuses a forced rung that does not fit in R6's second form, and a model that is no rung", () => {
    expect(chooseRung(three(), machine(48, 9), [], 'big-model')).toEqual({
      ok: false,
      file: FILE,
      detail:
        "no rung of model ladder coding fits this machine: big-model, the least of them, needs 340 GiB resident and this launch has 35 GiB for it (48 GiB less the system's 4, colima's 9)",
      needsGiB: 340,
      hasGiB: 35,
    });
    expect(chooseRung(three(), machine(512, 64), [], 'x')).toEqual({
      ok: false,
      file: FILE,
      detail: 'x is not a rung of model ladder coding',
    });
  });
});

describe('resumed (R8): the choice', () => {
  it("takes the pointer's model in place of the walk", () => {
    expect(chooseRung(three(), machine(512, 64), [], undefined, 'mid-model')).toMatchObject({
      model: 'mid-model',
      forced: false,
      detail: 'coding: mid-model (rung 2 of 3, 41 GiB of 444 GiB)',
    });
  });

  it('refuses a model gone from the ladder, a candidate not forced again, and one that no longer fits', () => {
    expect(chooseRung(three(), machine(512, 64), [], undefined, 'gone-model')).toMatchObject({
      ok: false,
      detail: 'gone-model is not a rung of model ladder coding',
    });
    expect(chooseRung(three(['small-model']), machine(512, 64), [], undefined, 'small-model')).toMatchObject({
      ok: false,
      detail: 'model ladder coding: small-model has not passed evals/coding-team and this launch does not force it',
    });
    expect(chooseRung(three(['small-model']), machine(512, 64), [], 'small-model', 'small-model')).toMatchObject({
      ok: true,
      model: 'small-model',
      forced: true,
    });
    expect(chooseRung(three(), machine(48, 9), [], undefined, 'mid-model')).toMatchObject({
      ok: false,
      needsGiB: 41,
      hasGiB: 35,
    });
  });
});

// The lead's call of 2026-11-26 on the short review's R1-DESIGN-002: a rung= beside a saved rung is checked by R9
// first, then refused when it names another rung, and taken as forced when it names the saved one.
describe('resumed and forced (R8, R9): the choice', () => {
  it('refuses a valid rung= naming another rung than the saved one, naming both', () => {
    expect(chooseRung(three(), machine(512, 64), [], 'small-model', 'mid-model')).toEqual({
      ok: false,
      file: FILE,
      detail: 'model ladder coding: its agents run on mid-model; rung=coding:small-model names another rung',
      mismatch: { saved: 'mid-model', forced: 'small-model' },
    });
  });

  it("refuses an invalid rung= in R9's words whatever the saved rung", () => {
    expect(chooseRung(three(), machine(512, 64), [], 'no-such-model', 'mid-model')).toEqual({
      ok: false,
      file: FILE,
      detail: 'no-such-model is not a rung of model ladder coding',
    });
    expect(chooseRung(three(), machine(96, 9), [], 'big-model', 'mid-model')).toEqual({
      ok: false,
      file: FILE,
      detail:
        "no rung of model ladder coding fits this machine: big-model, the least of them, needs 340 GiB resident and this launch has 83 GiB for it (96 GiB less the system's 4, colima's 9)",
      needsGiB: 340,
      hasGiB: 83,
    });
  });

  it('takes a saved candidate that rung= names again, as forced', () => {
    expect(chooseRung(three(['mid-model']), machine(96, 9), [], 'mid-model', 'mid-model')).toEqual({
      ok: true,
      ladder: 'coding',
      model: 'mid-model',
      rung: 2,
      rungs: 3,
      peakGiB: 41,
      budgetGiB: 83,
      skipped: [],
      forced: true,
      candidate: true,
      llamaServer: null,
      detail: 'coding: mid-model (rung 2 of 3, 41 GiB of 83 GiB), forced, not passed evals/coding-team',
    });
  });
});

describe('five rungs (R4, R21, A20)', () => {
  it.each([
    [512, 64, 1],
    [256, 9, 2],
    [256, 64, 3],
    [128, 9, 3],
    [96, 9, 3],
    [64, 9, 4],
    [48, 9, 5],
  ])('a %i GiB machine with a VM of %i chooses rung %i', (memory, vm, rung) => {
    const m = machine(memory, vm);
    const result = chooseRung(five(), m, []);
    expect(result).toMatchObject({ ok: true, rung, model: FIVE[rung - 1]?.[0], budgetGiB: ladderBudgetGiB(m, []) });
  });

  it('gives 256 the third with the second a candidate, naming what it skipped and why', () => {
    expect(chooseRung(five(['glm-5.3-flash-ud-q4_k_xl']), machine(256, 9), [])).toMatchObject({
      rung: 3,
      detail:
        'coding: gpt-oss-120b-mxfp4 (rung 3 of 5, 75 GiB of 243 GiB); skipped deepseek-v4.1-flash-1017-ud-q4_k_xl (needs 340 GiB); skipped glm-5.3-flash-ud-q4_k_xl (not passed)',
    });
  });

  it('gives 256 and 128 the fourth with the second and third candidates', () => {
    const ladder = five(['glm-5.3-flash-ud-q4_k_xl', 'gpt-oss-120b-mxfp4']);
    expect(chooseRung(ladder, machine(256, 9), [])).toMatchObject({
      rung: 4,
      detail:
        'coding: qwen3.8-27b-q8_0-32k (rung 4 of 5, 41 GiB of 243 GiB); skipped deepseek-v4.1-flash-1017-ud-q4_k_xl (needs 340 GiB); skipped glm-5.3-flash-ud-q4_k_xl (not passed); skipped gpt-oss-120b-mxfp4 (not passed)',
    });
    expect(chooseRung(ladder, machine(128, 9), [])).toMatchObject({
      rung: 4,
      detail:
        'coding: qwen3.8-27b-q8_0-32k (rung 4 of 5, 41 GiB of 115 GiB); skipped deepseek-v4.1-flash-1017-ud-q4_k_xl (needs 340 GiB); skipped glm-5.3-flash-ud-q4_k_xl (not passed); skipped gpt-oss-120b-mxfp4 (not passed)',
    });
  });
});

describe('working set (R27, A24): the choice', () => {
  it('with the share 0.81, a 256 GiB machine with a VM of 9 has 207.3 GiB and refuses a 215 GiB rung; the share 1 chooses it', () => {
    const ladder = ladderOf([['glm-5.3-flash-ud-q4_k_xl', 215, true]]);
    expect(chooseRung(ladder, machine(256, 9), [], undefined, undefined, 0.81)).toEqual({
      ok: false,
      file: FILE,
      detail:
        "no rung of model ladder coding fits this machine: glm-5.3-flash-ud-q4_k_xl, the least of them, needs 215 GiB resident and this launch has 207.3 GiB for it (256 GiB less the system's 4, colima's 9, the GPU's working set 207.3 GiB)",
      needsGiB: 215,
      hasGiB: 207.3,
    });
    expect(chooseRung(ladder, machine(256, 9), [], undefined, undefined, 1)).toMatchObject({
      ok: true,
      budgetGiB: 243,
    });
  });

  // The short review's R1-SEM-001: below 1, the GPU's figure is the share of the machine less the others' peaks.
  it("with the share 0.81, the GPU's figure is 207.3 GiB less a fixed member's 19, 188.3, and a member on the rung itself is not subtracted", () => {
    const others: MemoryContributor[] = [{ name: 'qwen3-vl-8b-instruct-q4_k_m', peakGiB: 19 }];
    const ladder = ladderOf([
      ['gpt-oss-120b-mxfp4', 190, true],
      ['small-model', 20, true],
    ]);
    expect(chooseRung(ladder, machine(256, 9), others, undefined, undefined, 0.81)).toEqual({
      ok: true,
      ladder: 'coding',
      model: 'small-model',
      rung: 2,
      rungs: 2,
      peakGiB: 20,
      budgetGiB: 188.3,
      skipped: [{ model: 'gpt-oss-120b-mxfp4', why: 'needs 190 GiB' }],
      forced: false,
      candidate: false,
      llamaServer: VERSION_LINE,
      detail: 'coding: small-model (rung 2 of 2, 20 GiB of 188.3 GiB); skipped gpt-oss-120b-mxfp4 (needs 190 GiB)',
    });
    expect(
      chooseRung(ladderOf([['gpt-oss-120b-mxfp4', 190, true]]), machine(256, 9), others, undefined, undefined, 0.81),
    ).toEqual({
      ok: false,
      file: FILE,
      detail:
        "no rung of model ladder coding fits this machine: gpt-oss-120b-mxfp4, the least of them, needs 190 GiB resident and this launch has 188.3 GiB for it (256 GiB less the system's 4, colima's 9, qwen3-vl-8b-instruct-q4_k_m 19 GiB, the GPU's working set 188.3 GiB)",
      needsGiB: 190,
      hasGiB: 188.3,
    });
    // A fixed member serving the rung's own model is that one server: only the share of the machine bounds it.
    expect(
      chooseRung(ladder, machine(256, 9), [{ name: 'gpt-oss-120b-mxfp4', peakGiB: 190 }], undefined, undefined, 0.81),
    ).toMatchObject({ ok: true, model: 'gpt-oss-120b-mxfp4', budgetGiB: 207.3, skipped: [] });
  });

  it("leaves the budget the memory rule's where the GPU's figure is larger, and the constant 1 while unmeasured", () => {
    const ladder = ladderOf([['mid-model', 41, true]]);
    expect(chooseRung(ladder, machine(96, 9), [], undefined, undefined, 0.95)).toMatchObject({ budgetGiB: 83 });
    expect(GPU_WORKING_SET_SHARE).toBe(1);
  });
});

/** A choosable ladder as `Definitions.ladder` gives it: `ladderOf`'s, with the fields the choice does not read. */
function asLoaded(ladder: ReturnType<typeof ladderOf>): ModelLadder {
  return { ...ladder, description: 'x', evalRuns: 15, minContextSize: 8192, root: '/tree' };
}

/** A recipe as parseRecipe gives it, naming `model` or, with `ladder`, a model ladder. */
function parsed(id: string, named: { model?: string; ladder?: string }, extra: Record<string, unknown> = {}) {
  return parseRecipe(
    {
      id,
      image: 'default-image',
      description: 'x',
      prompt: 'p',
      ...(named.model === undefined ? {} : { model: named.model }),
      ...(named.ladder === undefined ? {} : { modelLadder: named.ladder }),
      startupTimeoutMs: 1000,
      messageTimeoutMs: 2000,
      chat: { temperature: 0 },
      tools: [],
      ...extra,
    },
    `/tree/recipes/${id}.json`,
  );
}

/** The resolution's props over `ladders` by id, fixed models' peaks, a machine and llama.cpp's version. */
function resolution(
  over: {
    ladders?: Record<string, ModelLadder>;
    peaks?: Record<string, number>;
    machine?: MachineMemory;
    version?: LlamaServerVersion;
  } = {},
) {
  const logger = new RecordingLogger();
  const phases: [string, string][] = [];
  const reads: string[] = [];
  const versionsFor: { readonly model: string; readonly engine?: string }[] = [];
  const props: LadderResolutionProps = {
    ladder: (id) => {
      reads.push(`ladder ${id}`);
      const found = over.ladders?.[id];
      return found === undefined ? Promise.reject(new Error(`no ladder ${id}`)) : Promise.resolve(found);
    },
    chatModel: (id) => {
      reads.push(`model ${id}`);
      return Promise.resolve({ id, serve: { residentPeakGiB: over.peaks?.[id] } } as unknown as ChatModelEntry);
    },
    installed: new Map(),
    machine: () => {
      reads.push('machine');
      return Promise.resolve(over.machine ?? machine(96, 9));
    },
    llamaServerVersion: (rung) => {
      reads.push('version');
      versionsFor.push(rung);
      return Promise.resolve(over.version ?? { ok: true, line: VERSION_LINE, version: [0, 7, 0] });
    },
    logger,
    phase: (p, detail) => phases.push([p, detail]),
  };
  return { props, logger, phases, reads, versionsFor };
}

const CODING = { coding: asLoaded(three()) };
const at = (recipe: ReturnType<typeof parsed>, saved?: { id: string; model: string }): LaunchRecipe =>
  saved === undefined
    ? { recipe, recipeFile: `/tree/recipes/${recipe.id}.json` }
    : { recipe, recipeFile: `/tree/recipes/${recipe.id}.json`, saved };

describe('resolution (R4, R5, R7): every recipe of a launch given its model', () => {
  it('reads nothing more when no recipe names a ladder', async () => {
    const r = resolution();
    const recipes = await resolveLadders(r.props, [at(parsed('hello', { model: 'small-model' }))]);
    expect(recipes.map((x) => [x.model, x.ladder])).toEqual([['small-model', null]]);
    expect(r.reads).toEqual([]);
    expect(r.phases).toEqual([]);
  });

  it('gives each member of the ladder its one rung, says it as model_ladder and logs ladder.chosen', async () => {
    const r = resolution({ ladders: CODING });
    const recipes = await resolveLadders(r.props, [
      at(parsed('coder', { ladder: 'coding' })),
      at(parsed('reviewer', { ladder: 'coding' })),
    ]);
    expect(recipes.map((x) => [x.id, x.model, x.ladder])).toEqual([
      ['coder', 'mid-model', { id: 'coding', rung: 2, rungs: 3, forced: false }],
      ['reviewer', 'mid-model', { id: 'coding', rung: 2, rungs: 3, forced: false }],
    ]);
    expect(r.phases).toEqual([
      ['model_ladder', 'coding: mid-model (rung 2 of 3, 41 GiB of 83 GiB); skipped big-model (needs 340 GiB)'],
    ]);
    expect(r.logger.entries).toEqual([
      {
        level: 'info',
        event: 'ladder.chosen',
        fields: {
          ladder: 'coding',
          model: 'mid-model',
          rung: 2,
          rungs: 3,
          peakGiB: 41,
          budgetGiB: 83,
          skipped: ['big-model (needs 340 GiB)'],
        },
      },
    ]);
    expect(r.reads).toEqual(['machine', 'ladder coding', 'version']);
    // The version asked for is the chosen rung's binary's (R7, ML-C1): mid-model names no engine, so the stock one.
    expect(r.versionsFor).toEqual([{ model: 'mid-model' }]);
  });

  // The short code review of 2026-11-30 (R1-DESIGN-004): a rung naming an engine asks its engine's version with the
  // version line its pass recorded, so an engine not built here yet reads as that line (79870979c, A31).
  it("asks an engine rung's version with the line its pass recorded (R7)", async () => {
    const ladder = three();
    const engined = {
      ...ladder,
      rungs: ladder.rungs.map((g) => (g.model === 'mid-model' ? { ...g, engine: 'e' } : g)),
    };
    const r = resolution({ ladders: { coding: asLoaded(engined) } });
    await resolveLadders(r.props, [at(parsed('coder', { ladder: 'coding' }))]);
    expect(r.versionsFor).toEqual([{ model: 'mid-model', engine: 'e', passedWith: VERSION_LINE }]);
  });

  it("counts a fixed member's model in the ladder's budget, once (R4)", async () => {
    const r = resolution({ ladders: CODING, peaks: { 'fixed-model': 50 } });
    const recipes = await resolveLadders(r.props, [
      at(parsed('lead', { model: 'fixed-model' })),
      at(parsed('other', { model: 'fixed-model' })),
      at(parsed('coder', { ladder: 'coding' })),
    ]);
    expect(recipes.map((x) => x.model)).toEqual(['fixed-model', 'fixed-model', 'small-model']);
    expect(r.phases[0]?.[1]).toBe(
      'coding: small-model (rung 3 of 3, 20 GiB of 33 GiB); skipped big-model (needs 340 GiB); skipped mid-model (needs 41 GiB)',
    );
  });

  it('resolves two ladders greedily in the order of first appearance, each rung held in the next budget (R4)', async () => {
    const review = asLoaded(
      ladderOf(
        [
          ['mid-model', 41],
          ['wide-model', 50],
          ['narrow-model', 20],
        ].map(([m, p]) => [m as string, p as number, true] as const),
        'review',
      ),
    );
    const r = resolution({ ladders: { ...CODING, review } });
    const recipes = await resolveLadders(r.props, [
      at(parsed('coder', { ladder: 'coding' })),
      at(parsed('reviewer', { ladder: 'review' })),
    ]);
    // coding takes mid-model, 41 of 83; review's mid-model is that one server, left out of its own budget.
    expect(recipes.map((x) => x.model)).toEqual(['mid-model', 'mid-model']);
    const noMid = asLoaded(
      ladderOf(
        [
          ['wide-model', 50],
          ['narrow-model', 20],
        ].map(([m, p]) => [m as string, p as number, true] as const),
        'review',
      ),
    );
    const r2 = resolution({ ladders: { ...CODING, review: noMid } });
    const greedy = await resolveLadders(r2.props, [
      at(parsed('coder', { ladder: 'coding' })),
      at(parsed('reviewer', { ladder: 'review' })),
    ]);
    // review's budget is 83 less coding's 41: wide-model's 50 does not fit, narrow-model's 20 does.
    expect(greedy.map((x) => x.model)).toEqual(['mid-model', 'narrow-model']);
    expect(r2.phases.map(([, d]) => d)).toEqual([
      'coding: mid-model (rung 2 of 3, 41 GiB of 83 GiB); skipped big-model (needs 340 GiB)',
      'review: narrow-model (rung 2 of 2, 20 GiB of 42 GiB); skipped wide-model (needs 50 GiB)',
    ]);
  });

  it('refuses a ladder with no rung that fits, logging ladder.no_rung at warn (R6, A6)', async () => {
    const r = resolution({ ladders: CODING, machine: machine(24, 9) });
    await expect(resolveLadders(r.props, [at(parsed('coder', { ladder: 'coding' }))])).rejects.toThrow(
      new ModuleRefused(
        `${FILE}: no rung of model ladder coding fits this machine: small-model, the least of them, needs 20 GiB resident and this launch has 11 GiB for it (24 GiB less the system's 4, colima's 9)`,
      ),
    );
    expect(r.logger.entries).toEqual([
      {
        level: 'warn',
        event: 'ladder.no_rung',
        fields: {
          ladder: 'coding',
          needsGiB: 20,
          hasGiB: 11,
          detail: `no rung of model ladder coding fits this machine: small-model, the least of them, needs 20 GiB resident and this launch has 11 GiB for it (24 GiB less the system's 4, colima's 9)`,
        },
      },
    ]);
    expect(r.phases).toEqual([]);
  });

  it('takes the rung a saved pointer names in place of the walk, said and logged ladder.chosen, not forced (R8)', async () => {
    const r = resolution({ ladders: CODING });
    const coder = parsed('coder', { ladder: 'coding' });
    const recipes = await resolveLadders(r.props, [at(coder, { id: 'coding', model: 'small-model' })]);
    // The whole recipe: the parsed fields but modelLadder, its model the saved rung, its ladder that rung, not forced.
    expect(recipes).toStrictEqual([
      {
        ...Object.fromEntries(Object.entries(coder).filter(([key]) => key !== 'modelLadder')),
        model: 'small-model',
        ladder: { id: 'coding', rung: 3, rungs: 3, forced: false },
      },
    ]);
    expect(r.phases).toEqual([['model_ladder', 'coding: small-model (rung 3 of 3, 20 GiB of 83 GiB)']]);
    expect(r.logger.entries).toEqual([
      {
        level: 'info',
        event: 'ladder.chosen',
        fields: {
          ladder: 'coding',
          model: 'small-model',
          rung: 3,
          rungs: 3,
          peakGiB: 20,
          budgetGiB: 83,
          skipped: [],
        },
      },
    ]);
    expect(r.reads).toEqual(['machine', 'ladder coding', 'version']);
  });

  it('refuses pointers of one launch naming two rungs of one ladder, naming both (R8)', async () => {
    const r = resolution({ ladders: CODING });
    await expect(
      resolveLadders(r.props, [
        at(parsed('coder', { ladder: 'coding' }), { id: 'coding', model: 'small-model' }),
        at(parsed('reviewer', { ladder: 'coding' }), { id: 'coding', model: 'mid-model' }),
      ]),
    ).rejects.toStrictEqual(
      new ModuleRefused(
        `${FILE}: the saved agents of this launch name two rungs of model ladder coding: mid-model and small-model`,
      ),
    );
  });

  it('refuses a rung= naming another rung than a saved pointer, and logs one naming it again ladder.forced (R8, R9)', async () => {
    const r = resolution({ ladders: CODING });
    const saved = { id: 'coding', model: 'mid-model' };
    await expect(
      resolveLadders(r.props, [at(parsed('coder', { ladder: 'coding' }), saved)], { coding: 'small-model' }),
    ).rejects.toStrictEqual(
      new ModuleRefused(
        `${FILE}: model ladder coding: its agents run on mid-model; rung=coding:small-model names another rung`,
      ),
    );
    // Round 2's R2-MOCK-001: what each half logged, whole. R2-DOCS-002, the lead's call: the refusal is logged
    // ladder.rung_mismatch, after protocol.ts's persist_mismatch and state_image_mismatch, not R6's ladder.no_rung.
    expect(r.logger.entries).toEqual([
      {
        level: 'warn',
        event: 'ladder.rung_mismatch',
        fields: {
          ladder: 'coding',
          saved: 'mid-model',
          forced: 'small-model',
          detail: 'model ladder coding: its agents run on mid-model; rung=coding:small-model names another rung',
        },
      },
    ]);
    expect(r.phases).toEqual([]);
    const again = resolution({ ladders: CODING });
    const [recipe] = await resolveLadders(again.props, [at(parsed('coder', { ladder: 'coding' }), saved)], {
      coding: 'mid-model',
    });
    expect(recipe?.ladder).toEqual({ id: 'coding', rung: 2, rungs: 3, forced: true });
    expect(again.logger.entries).toEqual([
      {
        level: 'warn',
        event: 'ladder.forced',
        fields: {
          ladder: 'coding',
          model: 'mid-model',
          rung: 2,
          rungs: 3,
          peakGiB: 41,
          budgetGiB: 83,
          skipped: [],
        },
      },
    ]);
  });

  it('logs a forced rung ladder.forced at warn (R9)', async () => {
    const r = resolution({ ladders: CODING });
    await resolveLadders(r.props, [at(parsed('coder', { ladder: 'coding' }))], { coding: 'small-model' });
    expect(r.phases[0]?.[1]).toBe('coding: small-model (rung 3 of 3, 20 GiB of 83 GiB), forced');
    expect(r.logger.events('warn')).toEqual(['ladder.forced']);
  });

  it('refuses a rung named for a ladder no recipe of the launch names (R9, A9)', async () => {
    const r = resolution({ ladders: CODING });
    await expect(
      resolveLadders(r.props, [at(parsed('hello', { model: 'small-model' }))], { coding: 'small-model' }),
    ).rejects.toStrictEqual(new ModuleRefused('no recipe of this launch names model ladder coding'));
  });

  // The short review's R1-DESIGN-004: a ladder named `constructor`, which RUNG_ID accepts, reads no forced rung from
  // Object.prototype when the launch forces none.
  it('forces nothing for a ladder named constructor when no rung= names it (R9)', async () => {
    const r = resolution({ ladders: { constructor: asLoaded(ladderOf([['mid-model', 41, true]], 'constructor')) } });
    const [recipe] = await resolveLadders(r.props, [at(parsed('coder', { ladder: 'constructor' }))]);
    expect([recipe?.model, recipe?.ladder]).toEqual([
      'mid-model',
      { id: 'constructor', rung: 1, rungs: 1, forced: false },
    ]);
    expect(r.logger.events('info')).toEqual(['ladder.chosen']);
  });

  it("runs a launched recipe on its granter's rung, never choosing (R5, R11)", async () => {
    const r = resolution({ ladders: CODING });
    const [granter] = await resolveLadders(r.props, [at(parsed('coder', { ladder: 'coding' }))]);
    const launched = launchedRecipe(parsed('helper', { ladder: 'coding' }), present(granter, 'the granter'));
    expect([launched.model, launched.ladder]).toEqual([
      'mid-model',
      { id: 'coding', rung: 2, rungs: 3, forced: false },
    ]);
    expect(
      launchedRecipe(parsed('helper', { model: 'small-model' }), present(granter, 'the granter')).ladder,
    ).toBeNull();
    expect(r.reads.filter((x) => x.startsWith('ladder'))).toEqual(['ladder coding']);
  });
});

describe("llama.cpp version (R7, A25): this machine's against the rung's", () => {
  const ladder = { coding: asLoaded(three()) };
  it.each([
    [
      'older',
      { ok: true, line: 'version: 0.6.9', version: [0, 6, 9] },
      `${FILE}: model ladder coding: mid-model passed evals/coding-team with llama.cpp 0.7.0; this machine has llama.cpp 0.6.9, which is older`,
      { evaluated: '0.7.0', machine: '0.6.9' },
    ],
    [
      'unreadable',
      { ok: false, reason: 'no answer in 5,000 ms' },
      `${FILE}: model ladder coding: this machine's llama.cpp version cannot be read (no answer in 5,000 ms); mid-model passed evals/coding-team with llama.cpp 0.7.0`,
      { evaluated: '0.7.0', machine: 'no answer in 5,000 ms' },
    ],
  ] as const)(
    'refuses an %s llama.cpp, logged at warn, trying no lower rung',
    async (outcome, version, message, fields) => {
      const r = resolution({ ladders: ladder, version: version as LlamaServerVersion });
      await expect(resolveLadders(r.props, [at(parsed('coder', { ladder: 'coding' }))])).rejects.toThrow(message);
      expect(r.logger.entries).toEqual([
        {
          level: 'warn',
          event: `ladder.engine_${outcome}`,
          fields: { ladder: 'coding', model: 'mid-model', ...fields },
        },
      ]);
      expect(r.phases).toEqual([]);
    },
  );

  it('says a newer llama.cpp and goes on', async () => {
    const r = resolution({ ladders: ladder, version: { ok: true, line: 'version: 0.10.0', version: [0, 10, 0] } });
    await resolveLadders(r.props, [at(parsed('coder', { ladder: 'coding' }))]);
    expect(r.phases[0]?.[1]).toBe(
      'coding: mid-model (rung 2 of 3, 41 GiB of 83 GiB); skipped big-model (needs 340 GiB); evaluated with llama.cpp 0.7.0, served here with the newer 0.10.0',
    );
    expect(r.logger.events('warn')).toEqual(['ladder.engine_newer']);
  });

  it('says a rung changed since qualified in model_ladder and logs ladder.changed_since_qualified at warn (R3, A3a)', async () => {
    const marked = asLoaded(three());
    const why =
      "evals/coding-team/results/mid-model.json: its inputsSha256 is not the eval's inputs' as they are now, and no check at the current team has passed: evals/coding-team/results/checks/mid-model.json does not exist";
    const coding: ModelLadder = {
      ...marked,
      rungs: marked.rungs.map((r) => (r.model === 'mid-model' ? { ...r, changedSinceQualified: why } : r)),
    };
    const r = resolution({ ladders: { coding } });
    const recipes = await resolveLadders(r.props, [at(parsed('coder', { ladder: 'coding' }))]);
    expect(recipes.map((x) => x.model)).toEqual(['mid-model']);
    expect(r.phases).toEqual([
      [
        'model_ladder',
        `coding: mid-model (rung 2 of 3, 41 GiB of 83 GiB); skipped big-model (needs 340 GiB); changed since qualified: ${why}`,
      ],
    ]);
    expect(r.logger.entries.filter((e) => e.level === 'warn')).toEqual([
      {
        level: 'warn',
        event: 'ladder.changed_since_qualified',
        fields: { ladder: 'coding', model: 'mid-model', detail: why },
      },
    ]);
  });

  it('compares nothing for a forced candidate', async () => {
    const r = resolution({ ladders: { coding: asLoaded(three(['small-model'])) } });
    await resolveLadders(r.props, [at(parsed('coder', { ladder: 'coding' }))], { coding: 'small-model' });
    expect(r.reads).not.toContain('version');
    expect(r.phases[0]?.[1]).toBe(
      'coding: small-model (rung 3 of 3, 20 GiB of 83 GiB), forced, not passed evals/coding-team',
    );
  });

  /** A runner whose `llama-server --version` answers `result`, or throws it; counts its calls. */
  function runner(result: { code: number; stdout: string; stderr?: string } | Error) {
    const calls: { command: string; args: readonly string[]; timeoutMs: number }[] = [];
    const run: CommandRunner = {
      run: (command, args, options) => {
        calls.push({ command, args, timeoutMs: options.timeoutMs });
        return result instanceof Error
          ? Promise.reject(result)
          : Promise.resolve({ code: result.code, stdout: result.stdout, stderr: result.stderr ?? '' });
      },
      stream: () => Promise.reject(new Error('not used')),
    };
    return { run, calls };
  }

  it('reads the version once a daemon start, bounded at 5,000 ms', async () => {
    const r = runner({ code: 0, stdout: '', stderr: `ggml_metal_init: x\n${VERSION_LINE}\nbuilt with clang\n` });
    const read = llamaServerVersionOnce(r.run);
    expect(await read()).toEqual({ ok: true, line: VERSION_LINE, version: [0, 7, 0] });
    await read();
    expect(r.calls).toEqual([{ command: 'llama-server', args: ['--version'], timeoutMs: LLAMA_VERSION_TIMEOUT_MS }]);
    expect(LLAMA_VERSION_TIMEOUT_MS).toBe(5_000);
  });

  it.each([
    [{ code: 1, stdout: VERSION_LINE }, 'llama-server --version exited 1'],
    [{ code: 0, stdout: 'llama.cpp\n' }, 'no version in its output'],
    [new CommandTimedOut('llama-server', ['--version'], 5_000), 'no answer in 5,000 ms'],
  ])('gives the reason it cannot be read: %s', async (result, reason) => {
    expect(await llamaServerVersionOnce(runner(result).run)()).toEqual({ ok: false, reason });
  });

  it('reads each binary once, by its path: the stock one on PATH, an engine build by its own', async () => {
    const r = runner({ code: 0, stdout: VERSION_LINE });
    const read = llamaServerVersionOnce(r.run);
    await read('/engines/e-b72050d03ae1/bin/llama-server');
    await read();
    await read('/engines/e-b72050d03ae1/bin/llama-server');
    expect(r.calls.map((c) => c.command)).toEqual(['/engines/e-b72050d03ae1/bin/llama-server', 'llama-server']);
  });

  it('rejects when llama-server is not on PATH', async () => {
    await expect(llamaServerVersionOnce(runner(new CommandNotFound('llama-server')).run)()).rejects.toThrow(
      'command not found on PATH: llama-server',
    );
  });
});

describe('the saved rung (R8): an agent pointer’s ladder', () => {
  const pointer = {
    kind: 'agent',
    generation: 1,
    savedAt: '2026-11-26T00:00:00.000Z',
    recipe: 'coder',
    image: 'default-image',
    source: 's',
    schema: 'none',
    assets: {},
    lastDelivery: null,
    handle: 'coder',
  };
  const read = (raw: unknown) => parsePointer(Buffer.from(JSON.stringify(raw)), 'current.json');

  it('reads a pointer with ladder {id, model}, and one with none', () => {
    expect(read({ ...pointer, ladder: { id: 'coding', model: 'mid-model' } })).toMatchObject({
      ladder: { id: 'coding', model: 'mid-model' },
    });
    expect(read(pointer)).not.toHaveProperty('ladder');
  });

  it.each([{ id: 'coding' }, { id: 'coding', model: 3 }, { id: 'coding', model: 'm', extra: 1 }, 'coding'])(
    'refuses ladder %j',
    (ladder) => {
      let error: unknown;
      try {
        read({ ...pointer, ladder });
      } catch (caught) {
        error = caught;
      }
      expect(error).toStrictEqual(new StateStoreCorrupt('current.json', 'ladder must be {id, model}, two strings'));
    },
  );
});

describe('a laddered member elsewhere (R12)', () => {
  it("gives every rung's model for an eval's listing, a pack's ladder before the tree's (R12)", async () => {
    const root = await fixtureRoot();
    expect(await ladderRungModels([join(root, 'teams', 'none'), root], 'coding')).toEqual([
      'big-model',
      'mid-model',
      'small-model',
    ]);
    await writeJson(root, 'modules/pack_x/ladders/coding.json', { rungs: [{ model: 'mid-model' }] });
    expect(await ladderRungModels([join(root, 'modules', 'pack_x'), root], 'coding')).toEqual(['mid-model']);
    await expect(ladderRungModels([join(root, 'teams', 'none')], 'coding')).rejects.toThrow(
      new Error(`model ladder "coding" does not exist: no ladders/coding.json in ${join(root, 'teams', 'none')}`),
    );
  });

  it('refuses a ladder whose rungs is no list, or a rung whose model is no string, naming the file', async () => {
    const root = await fixtureRoot();
    const file = join(root, 'ladders', 'coding.json');
    await writeJson(root, LADDER, { rungs: { model: 'mid-model' } });
    await expect(ladderRungModels([root], 'coding')).rejects.toThrow(new DefinitionError(file, 'rungs must be a list'));
    await writeJson(root, LADDER, { rungs: [{ model: 'mid-model' }, { model: 7 }] });
    await expect(ladderRungModels([root], 'coding')).rejects.toThrow(
      new DefinitionError(file, 'rungs[1].model must be a string'),
    );
    await writeJson(root, LADDER, { rungs: [null] });
    await expect(ladderRungModels([root], 'coding')).rejects.toThrow(
      new DefinitionError(file, 'rungs[0].model must be a string'),
    );
  });

  it('rejects with the read error itself, never trying the next folder, when a ladder file cannot be read', async () => {
    const root = await fixtureRoot();
    const pack = join(root, 'modules', 'pack_x');
    // A folder where the pack's ladder file should be: EISDIR, not ENOENT, so the tree's is not read in its place.
    await mkdir(join(pack, 'ladders', 'coding.json'), { recursive: true });
    await expect(ladderRungModels([pack, root], 'coding')).rejects.toMatchObject({ code: 'EISDIR', syscall: 'read' });
  });
});

const DEEPSEEK = 'deepseek-v4.1-flash-1017-ud-q4_k_xl';

const SMALL_SHA = 'a'.repeat(64);
const devMacRecord = (model: string, sha256: string): Record<string, unknown> => ({
  entry: { id: model, sha256 },
  llamaServer: 'version: 0.5.0 (build 11146, commit 7fe450e19)',
  machine: { memoryGiB: 48, colimaGiB: 9 },
  method: 'ps rss, 2 s',
  peakGiB: 21,
  promptTokensPerSecond: 410.5,
  generationTokensPerSecond: 21.25,
  longestFirstChunkMs: 30_000,
  longestGapMs: 10_000,
  leastFreeGiB: 6.5,
  ranAt: '2026-11-27T12:00:00.000Z',
});

describe('output figure (R28, A26, A27): the entry, the loaded rung and the resolved recipe', () => {
  const SOURCE = 'https://huggingface.co/fixture/mid-model/blob/0000000000000000000000000000000000000001/README.md';
  /** mid-model at a 65,536 window, trained to 131,072, with `output` as given. */
  const wide = (output: unknown, serve: Record<string, unknown> = {}) =>
    chatEntry('mid-model', {
      contextSize: 65_536,
      trainedContext: 131_072,
      contextReason: 'a fixture window',
      residentPeakGiB: 41,
      output,
      ...serve,
    });
  const FILE_OF = '/tree/catalogue/mid-model.json';
  const parse = (raw: unknown) => parseCatalogueEntry(raw, FILE_OF) as ChatModelEntry;
  const refusedAs = (raw: unknown, problem: string): void => {
    expect(() => parse(raw)).toThrow(new DefinitionError(FILE_OF, problem));
  };

  it('parses a figure that is the stated 50,000 below a 65,536 window, and one that is the window less one when none is stated', () => {
    expect(
      parse(wide({ tokens: 50_000, stated: 50_000, source: SOURCE, verified: '2026-11-27' })).serve.output,
    ).toEqual({
      tokens: 50_000,
      stated: 50_000,
      source: SOURCE,
      verified: '2026-11-27',
    });
    expect(
      parse(wide({ tokens: 65_535, stated: null, source: SOURCE, verified: '2026-11-27' })).serve.output?.tokens,
    ).toBe(65_535);
    // A stated figure over the window gives the window less one.
    expect(
      parse(wide({ tokens: 65_535, stated: 100_000, source: SOURCE, verified: '2026-11-27' })).serve.output?.tokens,
    ).toBe(65_535);
    expect(parse(chatEntry('mid-model', { contextSize: 8192, residentPeakGiB: 41 })).serve.output).toBeUndefined();
  });

  it('refuses a figure not below the window, not the smaller of the two limits, with no limit to take, or with another key', () => {
    refusedAs(
      wide({ tokens: 65_536, stated: null, source: SOURCE, verified: '2026-11-27' }),
      'serve.output.tokens 65536 is not below serve.contextSize 65536, which must hold the prompt as well (docs/plans/archive/model-ladder.md R28)',
    );
    refusedAs(
      wide({ tokens: 49_999, stated: 50_000, source: SOURCE, verified: '2026-11-27' }),
      'serve.output.tokens 49999 is not 50000, the smaller of serve.output.stated 50000 and serve.contextSize less one (docs/plans/archive/model-ladder.md R28)',
    );
    refusedAs(
      wide({ tokens: 4_096, stated: null, source: SOURCE, verified: '2026-11-27' }),
      'serve.output.tokens 4096 is not 65535, the smaller of serve.trainedContext 131072 and serve.contextSize less one (docs/plans/archive/model-ladder.md R28)',
    );
    refusedAs(
      chatEntry('mid-model', {
        contextSize: 8192,
        residentPeakGiB: 41,
        output: { tokens: 8191, stated: null, source: SOURCE, verified: '2026-11-27' },
      }),
      'serve.output.stated is null and the entry gives no serve.trainedContext to take in its place (docs/plans/archive/model-ladder.md R28)',
    );
    expect(() =>
      parse(wide({ tokens: 50_000, stated: 50_000, source: SOURCE, verified: '2026-11-27', cap: 1 })),
    ).toThrow(/serve\.output\.cap/);
    expect(() => parse(wide({ tokens: 50_000, stated: 50_000, source: SOURCE, verified: 'today' }))).toThrow(
      /serve\.output\.verified/,
    );
  });

  it("a loaded rung carries its entry's figure; one whose entry gives none carries none", async () => {
    const root = await fixtureRoot();
    await writeJson(
      root,
      'catalogue/mid-model.json',
      wide({ tokens: 50_000, stated: 50_000, source: SOURCE, verified: '2026-11-27' }),
    );
    const ladder = await load(root);
    expect(ladder.rungs.map((r) => [r.model, r.outputTokens])).toEqual([
      ['big-model', undefined],
      ['mid-model', 50_000],
      ['small-model', undefined],
    ]);
  });

  /** The three-rung ladder, mid-model's figure 50,000. */
  const withFigure = () => {
    const ladder = asLoaded(three());
    return {
      coding: {
        ...ladder,
        rungs: ladder.rungs.map((r) => (r.model === 'mid-model' ? { ...r, outputTokens: 50_000 } : r)),
      },
    };
  };

  it("a laddered recipe naming no maxTokens takes the chosen rung's figure; one naming its own keeps it; a fixed one gets none", async () => {
    const r = resolution({ ladders: withFigure(), peaks: { 'small-model': 20 } });
    const recipes = await resolveLadders(r.props, [
      at(parsed('coder', { ladder: 'coding' })),
      at(parsed('reviewer', { ladder: 'coding' }, { maxTokens: 2048 })),
      at(parsed('fixed', { model: 'small-model' })),
    ]);
    expect(recipes.map((x) => [x.id, x.model, x.maxTokens, x.ladder?.outputTokens])).toEqual([
      ['coder', 'mid-model', 50_000, 50_000],
      ['reviewer', 'mid-model', 2048, 50_000],
      ['fixed', 'small-model', undefined, undefined],
    ]);
    // The read is the loaded ladder's: no entry is read again for it.
    expect(r.reads).toEqual(['machine', 'model small-model', 'ladder coding', 'version']);
    // A recipe the coder launches runs on its rung, with its figure.
    expect(launchedRecipe(parsed('helper', { ladder: 'coding' }), present(recipes[0], 'the coder')).maxTokens).toBe(
      50_000,
    );
  });

  it('a rung whose entry gives no figure leaves a laddered recipe on DEFAULT_MAX_TOKENS, as it names none', async () => {
    const r = resolution({ ladders: CODING });
    const [coder] = await resolveLadders(r.props, [at(parsed('coder', { ladder: 'coding' }))]);
    expect([coder?.model, coder?.maxTokens, coder?.ladder]).toEqual([
      'mid-model',
      undefined,
      { id: 'coding', rung: 2, rungs: 3, forced: false },
    ]);
    expect(Object.keys(present(coder?.ladder, 'the ladder'))).not.toContain('outputTokens');
  });
});

describe('small rung (R22, A22)', () => {
  const rungs = [
    { model: 'small-model', peakGiB: 20, entrySha256: SMALL_SHA },
    { model: 'mid-small-model', peakGiB: 36, entrySha256: 'b'.repeat(64) },
    { model: 'mid-model', peakGiB: 41, entrySha256: 'c'.repeat(64) },
  ];

  it('fails a 20 GiB rung with no dev Mac record, naming the rung; a 36 and a 41 GiB rung need none', () => {
    expect(smallRungProblems(rungs, [])).toEqual([
      `rung small-model (20 GiB, at most 35) has no dev Mac record whose entry.sha256 is its entry file's ${SMALL_SHA}`,
    ]);
  });

  it("fails one whose only record is of another entry file, and passes once a record's entry.sha256 is its entry file's", () => {
    const stale = {
      file: 'evals/probes/model-ladder-devmac/small-model.json',
      record: devMacRecord('small-model', 'd'.repeat(64)),
    };
    expect(smallRungProblems(rungs, [stale])).toEqual([
      `rung small-model (20 GiB, at most 35) has no dev Mac record whose entry.sha256 is its entry file's ${SMALL_SHA}`,
    ]);
    const current = { file: stale.file, record: devMacRecord('small-model', SMALL_SHA) };
    expect(smallRungProblems(rungs, [current])).toEqual([]);
  });

  it('counts a rung of exactly 35 GiB as small', () => {
    expect(smallRungProblems([{ model: 'edge-model', peakGiB: 35, entrySha256: SMALL_SHA }], [])).toEqual([
      `rung edge-model (35 GiB, at most 35) has no dev Mac record whose entry.sha256 is its entry file's ${SMALL_SHA}`,
    ]);
  });

  it.each(SMALL_RUNG_RECORD_FIELDS.map((f) => [f]))(
    'fails a current record with no %s, naming the file and the field',
    (field) => {
      const record = devMacRecord('small-model', SMALL_SHA);
      if (field === 'entry') {
        // A record with no entry names no rung: the rung has no record at all.
        delete record.entry;
        expect(smallRungProblems(rungs, [{ file: 'x.json', record }])).toEqual([
          `rung small-model (20 GiB, at most 35) has no dev Mac record whose entry.sha256 is its entry file's ${SMALL_SHA}`,
        ]);
        return;
      }
      const without = Object.fromEntries(Object.entries(record).filter(([k]) => k !== field));
      expect(
        smallRungProblems(rungs, [{ file: 'evals/probes/model-ladder-devmac/small-model.json', record: without }]),
      ).toEqual([`evals/probes/model-ladder-devmac/small-model.json: no ${field}`]);
    },
  );

  // The owner's record model-ladder-r22-no-devmac (d), model-ladder Answered 35: a studio stand-in is accepted until
  // the dev Mac's own run replaces it, and listed, so A22 stays open while it stands.
  it('accepts a current record marked standIn, listing it; a dev Mac record is listed as none', () => {
    const file = 'evals/probes/model-ladder-devmac/small-model.json';
    const standIn = { file, record: { ...devMacRecord('small-model', SMALL_SHA), standIn: 'the studio' } };
    expect(smallRungProblems(rungs, [standIn])).toEqual([]);
    expect(standInRungs(rungs, [standIn])).toEqual([`small-model: ${file} stands in (the studio)`]);
    expect(standInRungs(rungs, [{ file, record: devMacRecord('small-model', SMALL_SHA) }])).toEqual([]);
    const stale = { file, record: { ...devMacRecord('small-model', 'd'.repeat(64)), standIn: 'the studio' } };
    expect(standInRungs(rungs, [stale])).toEqual([]);
  });
});

const FIGURES: SilenceFigures = {
  firstChunkMs: CHAT_QUEUE_BOUND_MS,
  idleMs: CHAT_IDLE_BOUND_MS,
  ceilingMs: 2_220_000,
  modelBuildsEntries: [DEEPSEEK],
};
const silences = (model: string, f: number, g: number, file = `evals/probes/model-ladder-studio/${model}.json`) => ({
  file,
  model,
  longestFirstChunkMs: f,
  longestGapMs: g,
});
const bounds = (model: string, firstChunkBoundMs?: number, idleBoundMs?: number): RungEntryBounds => ({
  model,
  firstChunkBoundMs,
  idleBoundMs,
});

describe('silence bounds (R25, A28)', () => {
  it("reads the gateway's figures the rule compares with: 102,000 and 33,000 ms", () => {
    expect([CHAT_QUEUE_BOUND_MS, CHAT_IDLE_BOUND_MS]).toEqual([102_000, 33_000]);
  });

  it('with 30,000 and 10,000 ms, passes an entry carrying neither bound and fails one carrying either, naming it and the key', () => {
    const r = [silences('small-model', 30_000, 10_000)];
    expect(silenceBoundProblems([bounds('small-model')], r, FIGURES)).toEqual([]);
    expect(silenceBoundProblems([bounds('small-model', 90_000)], r, FIGURES)).toEqual([
      'catalogue/small-model.json: firstChunkBoundMs is 90,000 ms, and its records give none',
    ]);
    expect(silenceBoundProblems([bounds('small-model', undefined, 30_000)], r, FIGURES)).toEqual([
      'catalogue/small-model.json: idleBoundMs is 30,000 ms, and its records give none',
    ]);
  });

  it('with 40,000 and 12,000 ms, passes only an entry whose firstChunkBoundMs is 120,000 and idleBoundMs 36,000', () => {
    const r = [silences('small-model', 40_000, 12_000)];
    expect(silenceBoundProblems([bounds('small-model', 120_000, 36_000)], r, FIGURES)).toEqual([]);
    expect(silenceBoundProblems([bounds('small-model')], r, FIGURES)).toEqual([
      'catalogue/small-model.json: firstChunkBoundMs is none, and its records give 120,000 ms',
      'catalogue/small-model.json: idleBoundMs is none, and its records give 36,000 ms',
    ]);
    expect(silenceBoundProblems([bounds('small-model', 121_000, 36_000)], r, FIGURES)).toEqual([
      'catalogue/small-model.json: firstChunkBoundMs is 121,000 ms, and its records give 120,000 ms',
    ]);
    expect(silenceBoundProblems([bounds('small-model', 120_000, 35_000)], r, FIGURES)).toEqual([
      'catalogue/small-model.json: idleBoundMs is 35,000 ms, and its records give 36,000 ms',
    ]);
  });

  it('rounds three times a silence up to a whole 1,000 ms', () => {
    const r = [silences('small-model', 34_001, 11_001)];
    expect(silenceBoundProblems([bounds('small-model', 103_000, 34_000)], r, FIGURES)).toEqual([]);
  });

  it("with two machines' records, the longer of each decides", () => {
    const r = [
      silences('small-model', 40_000, 9_000, 'evals/probes/model-ladder-studio/small-model.json'),
      silences('small-model', 20_000, 12_000, 'evals/probes/model-ladder-devmac/small-model.json'),
    ];
    expect(silenceBoundProblems([bounds('small-model', 120_000, 36_000)], r, FIGURES)).toEqual([]);
    expect(silenceBoundProblems([bounds('small-model', 120_000)], r, FIGURES)).toEqual([
      'catalogue/small-model.json: idleBoundMs is none, and its records give 36,000 ms',
    ]);
  });

  it('fails a rung whose longest gap is 800,000 ms, naming it: three times it is over 2,220,000', () => {
    expect(
      silenceBoundProblems(
        [bounds('small-model', undefined, 2_220_000)],
        [silences('small-model', 30_000, 800_000)],
        FIGURES,
      ),
    ).toEqual([
      "rung small-model: its idleBoundMs would be 2,400,000 ms, three times its longest gap between chunks, 800,000 ms, over model-builds R25's 2,220,000 ms",
    ]);
  });

  it("does not read an entry model-builds's step 8 committed, DeepSeek's", () => {
    expect(silenceBoundProblems([bounds(DEEPSEEK)], [silences(DEEPSEEK, 900_000, 800_000)], FIGURES)).toEqual([]);
  });

  it('judges no rung that has no record', () => {
    expect(silenceBoundProblems([bounds('small-model', 5_000)], [], FIGURES)).toEqual([]);
  });

  it('reads a record file into its two silences, refusing one without them', () => {
    const file = 'evals/probes/model-ladder-devmac/small-model.json';
    const id = { id: 'small-model', sha256: SMALL_SHA };
    expect(silenceRecord({ file, record: devMacRecord('small-model', SMALL_SHA) })).toEqual({
      record: silences('small-model', 30_000, 10_000, file),
    });
    expect(silenceRecord({ file, record: { entry: id, longestGapMs: 1 } })).toEqual({
      problem: `${file}: longestFirstChunkMs is not a whole number of ms`,
    });
    expect(silenceRecord({ file, record: { entry: id, longestFirstChunkMs: 1, longestGapMs: 1.5 } })).toEqual({
      problem: `${file}: longestGapMs is not a whole number of ms`,
    });
    expect(silenceRecord({ file, record: { longestFirstChunkMs: 1, longestGapMs: 1 } })).toEqual({
      problem: `${file}: no entry {id, sha256}`,
    });
  });
});

// ML-C1 (the completion review of 2026-11-28): the version R7 compares is the binary's that will serve the rung — an
// entry's engine build when it names one, never Homebrew's beside it.
describe('servingLlamaServerVersion (R7): the binary that will serve the rung', () => {
  const ENGINE = { id: 'llama-cpp-deepseek41-draft', commit: 'b'.repeat(40) } as unknown as Engine;
  const reading = () => {
    const read: string[] = [];
    const versions = (binary = 'llama-server'): Promise<LlamaServerVersion> => {
      read.push(binary);
      return Promise.resolve(
        binary === 'llama-server'
          ? { ok: true, line: 'version: 0.5.0', version: [0, 5, 0] }
          : { ok: true, line: 'version: 0.7.0', version: [0, 7, 0] },
      );
    };
    return { read, versions };
  };
  const engines = (built: boolean) => ({
    find: (id: string) => (id === ENGINE.id ? Promise.resolve(ENGINE) : Promise.reject(new Error(`no engine ${id}`))),
    store: {
      locate: (engine: Engine) =>
        built
          ? Promise.resolve(`/opt/engines/${engine.id}-bbbbbbbbbbbb/bin/llama-server`)
          : Promise.reject(new Error(`${engine.id} is not built`)),
    },
  });

  it("a stock rung reads llama-server on PATH; an engine rung its engine's build, whose version differs", async () => {
    const r = reading();
    const version = servingLlamaServerVersion(r.versions, engines(true));
    expect([await version({ model: 'small-model' }), await version({ model: 'big-model', engine: ENGINE.id })]).toEqual(
      [
        { ok: true, line: 'version: 0.5.0', version: [0, 5, 0] },
        { ok: true, line: 'version: 0.7.0', version: [0, 7, 0] },
      ],
    );
    expect(r.read).toEqual(['llama-server', '/opt/engines/llama-cpp-deepseek41-draft-bbbbbbbbbbbb/bin/llama-server']);
  });

  it('an engine the store cannot locate is unreadable, naming it; an engine rung with no engines given throws', async () => {
    const r = reading();
    expect(
      await servingLlamaServerVersion(r.versions, engines(false))({ model: 'big-model', engine: ENGINE.id }),
    ).toEqual({
      ok: false,
      reason:
        'its engine llama-cpp-deepseek41-draft cannot be located on this machine (llama-cpp-deepseek41-draft is not built)',
    });
    await expect(
      servingLlamaServerVersion(r.versions, undefined)({ model: 'big-model', engine: ENGINE.id }),
    ).rejects.toThrow('big-model names the engine llama-cpp-deepseek41-draft, and this daemon has no engine store');
    expect(r.read).toEqual([]);
  });

  // A31's first run, 2026-11-30: the D5 page's launch in a fresh home was refused, its engine not built there yet,
  // though the build to come is at the commit the rung passed with. That build is the one that passed (R7, amended).
  it("an engine not built here yet, at the commit the rung's record names, reads as the record's version; another commit is unreadable", async () => {
    const r = reading();
    const version = servingLlamaServerVersion(r.versions, engines(false));
    const passed = 'version: 0.7.0-dev (build 1, commit bbbbbbb)';
    expect(await version({ model: 'big-model', engine: ENGINE.id, passedWith: passed })).toEqual({
      ok: true,
      line: passed,
      version: [0, 7, 0],
    });
    expect(
      await version({ model: 'big-model', engine: ENGINE.id, passedWith: 'version: 0.7.0 (build 2, commit ccccccc)' }),
    ).toEqual({
      ok: false,
      reason:
        'its engine llama-cpp-deepseek41-draft cannot be located on this machine (llama-cpp-deepseek41-draft is not built), and it builds commit bbbbbbbbbbbb, not the commit ccccccc the rung passed with',
    });
    expect(await version({ model: 'big-model', engine: ENGINE.id, passedWith: 'version: 0.7.0' })).toEqual({
      ok: false,
      reason:
        'its engine llama-cpp-deepseek41-draft cannot be located on this machine (llama-cpp-deepseek41-draft is not built)',
    });
    expect(r.read).toEqual([]);
  });
});
