// What the portal lists as launchable (docs/plans/archive/portal-scene-chat.md R13, A16): Definitions.catalog() over a fixture
// root — recipes and teams sorted by id with their exact fields, test fixtures (`suite-*`) left out, a file in teams/
// skipped, each entry that does not parse listed with its problem (its paths relative, never absolute), and any other
// failure thrown. (A new file: tests/unit/definitions.test.ts holds the paused decider-tool build's uncommitted edits.)

import { readdirSync, readFileSync } from 'node:fs';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { DefinitionError, Definitions } from '../../src/daemon/definitions/index.js';
import type { PackRoot } from '../../src/daemon/definitions/packs.js';
import { FIXTURE_RECIPE, fixtureRoot } from '../helpers/daemon-fakes.js';

async function write(root: string, files: Record<string, unknown>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), typeof content === 'string' ? content : JSON.stringify(content));
  }
}

const member = (id: string, description: string) => ({ ...FIXTURE_RECIPE, id, description });

async function catalogueRoot(): Promise<string> {
  const root = await fixtureRoot();
  await write(root, {
    'recipes/suite-x.json': { ...FIXTURE_RECIPE, id: 'suite-x' },
    'recipes/broken.json': { ...FIXTURE_RECIPE, id: 'broken', tools: 'not a list' },
    'teams/crew/team.json': {
      id: 'crew',
      description: 'A lead and a helper.',
      entry: 'lead',
      members: [
        { name: 'lead', recipe: 'lead.json' },
        { name: 'helper', recipe: 'helper.json' },
      ],
    },
    'teams/crew/lead.json': member('lead', 'Leads.'),
    'teams/crew/helper.json': member('helper', 'Helps.'),
    'teams/alpha/team.json': {
      id: 'alpha',
      description: 'One worker.',
      entry: 'worker',
      members: [{ name: 'worker', recipe: 'worker.json' }],
    },
    'teams/alpha/worker.json': member('worker', 'Works.'),
    'teams/missing-member/team.json': {
      id: 'missing-member',
      description: 'Its recipe is gone.',
      entry: 'ghost',
      members: [{ name: 'ghost', recipe: 'ghost.json' }],
    },
    'teams/suite-duo/team.json': { id: 'suite-duo', description: 'A fixture.', members: [] },
    'teams/.DS_Store': 'not a team',
  });
  await mkdir(join(root, 'teams', 'empty-folder'));
  return root;
}

describe('Definitions.catalog() (portal-scene-chat R13, A16)', () => {
  it('lists recipes and teams sorted by id with their exact fields, fixtures left out and a file in teams/ skipped', async () => {
    const root = await catalogueRoot();
    const catalog = await new Definitions(root).catalog();
    expect(catalog.recipes.map((r) => r.id)).toEqual(['broken', 'greeter', 'rememberer']);
    expect(catalog.recipes.find((r) => r.id === 'greeter')).toEqual({
      id: 'greeter',
      description: 'Greets whoever asks.',
      model: 'tiny-model',
      modelLadder: null,
    });
    expect(catalog.teams.map((t) => t.id)).toEqual(['alpha', 'crew', 'empty-folder', 'missing-member']);
    expect(catalog.teams.find((t) => t.id === 'crew')).toEqual({
      id: 'crew',
      description: 'A lead and a helper.',
      members: [
        { name: 'lead', recipe: 'lead', description: 'Leads.' },
        { name: 'helper', recipe: 'helper', description: 'Helps.' },
      ],
    });
  });

  it('lists a recipe with a bad field, a team whose member recipe is missing and a folder with no team.json, each with its problem, no path absolute', async () => {
    const root = await catalogueRoot();
    const catalog = await new Definitions(root).catalog();
    const problem = (list: readonly { readonly id: string }[], id: string): unknown => {
      const e = list.find((x) => x.id === id);
      return e !== undefined && 'problem' in e ? e.problem : undefined;
    };
    expect(problem(catalog.recipes, 'broken')).toMatch(/^recipes\/broken\.json: .*tools/);
    expect(problem(catalog.teams, 'missing-member')).toBe(
      'teams/missing-member/team.json: member "ghost": recipe "ghost.json" does not exist in the team\'s folder',
    );
    expect(problem(catalog.teams, 'empty-folder')).toBe(
      'no team named "empty-folder" (no teams/empty-folder/team.json)',
    );
    expect(JSON.stringify(catalog)).not.toContain(root);
  });

  it('a root with no teams/ folder lists no teams', async () => {
    const root = await fixtureRoot();
    expect((await new Definitions(root).catalog()).teams).toEqual([]);
  });

  it('an unreadable folder fails the call: never an empty list', async () => {
    const root = await catalogueRoot();
    await chmod(join(root, 'teams'), 0o000);
    try {
      await expect(new Definitions(root).catalog()).rejects.toMatchObject({ code: 'EACCES' });
    } finally {
      await chmod(join(root, 'teams'), 0o755);
    }
  });
});

describe("a catalogue entry's engine is one of the harness's engines/ (docs/plans/archive/model-builds.md R2, A2)", () => {
  const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
  const FIXTURES = join(REPO_ROOT, 'tests', 'fixtures', 'engines');
  const fixture = (path: string): string => readFileSync(join(FIXTURES, path), 'utf8');

  /** A chat entry `id`, served by `engine` when given, as a catalogue file holds it. */
  const chatEntry = (id: string, engine?: string): Record<string, unknown> => ({
    kind: 'chat',
    id,
    repo: 'Org/Model-GGUF',
    revision: 'a'.repeat(40),
    weights: 'model.gguf',
    files: [{ path: 'model.gguf', size: 10, sha256: 'b'.repeat(64) }],
    license: {
      id: 'mit',
      source: `https://huggingface.co/Org/Model-GGUF/blob/${'a'.repeat(40)}/README.md`,
      verified: '2026-11-26',
    },
    serve: { contextSize: 2048, residentPeakGiB: 10 },
    chat: {},
    toolCallStart: '<tool_call>\n',
    ...(engine === undefined ? {} : { engine }),
  });

  /** A root holding the fixture upstream-release engine, its record and the fixture prompt, and these files. */
  async function engineRoot(files: Record<string, unknown>): Promise<string> {
    const root = await fixtureRoot();
    await write(root, {
      'engines/fixture-release.json': fixture('fixture-release.json'),
      'engines/analyses/fixture-release.md': fixture('analyses/fixture-release.md'),
      'engines/analysis-prompt.md': fixture('analysis-prompt.md'),
      ...files,
    });
    return root;
  }

  /** A pack at modules/<id>/ under `root`, as the loader reads it. */
  const packAt = (root: string, id: string): PackRoot => ({
    id,
    dir: join(root, 'modules', id),
    manifest: {
      id,
      version: '1.0.0',
      files: {},
      licence: { id: 'mit', url: 'https://example.com/LICENSE', read: '2026-11-26' },
      hosts: [],
      secrets: [],
      cost: { model: 'local' },
      kind: 'TeamPack',
      python: [],
      commands: [],
    },
  });

  it("every engine named in catalogue/ and in each pack's catalogue is a file of engines/", async () => {
    const engines = await new Definitions(REPO_ROOT).engines();
    const folders = [
      join(REPO_ROOT, 'catalogue'),
      ...readdirSync(join(REPO_ROOT, 'modules'), { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => join(REPO_ROOT, 'modules', e.name, 'catalogue')),
    ];
    const named = folders.flatMap((folder) => {
      let names: string[];
      try {
        names = readdirSync(folder).filter((f) => f.endsWith('.json'));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
      }
      return names.flatMap((name) => {
        const entry = JSON.parse(readFileSync(join(folder, name), 'utf8')) as { engine?: unknown };
        return entry.engine === undefined ? [] : [{ file: join(folder, name), engine: entry.engine }];
      });
    });
    expect(named.filter((n) => typeof n.engine !== 'string' || !engines.has(n.engine))).toEqual([]);
  });

  it("loads an entry naming one of the harness's engines", async () => {
    const root = await engineRoot({ 'catalogue/served.json': chatEntry('served', 'fixture-release') });
    expect(await new Definitions(root).model('served')).toEqual(chatEntry('served', 'fixture-release'));
  });

  it('refuses a chat entry naming no-such-engine, naming it', async () => {
    const root = await engineRoot({ 'catalogue/lost.json': chatEntry('lost', 'no-such-engine') });
    const error = await new Definitions(root).model('lost').catch((e: unknown) => e);
    expect(error).toEqual(
      new DefinitionError(
        join(root, 'catalogue', 'lost.json'),
        `engine "no-such-engine" is not a file of the harness's engines/ (${join(root, 'engines')}); a model is served only by an engine the harness ships (docs/plans/archive/model-builds.md R2)`,
      ),
    );
  });

  it('refuses an embedding entry carrying engine, naming it', async () => {
    const embedding = {
      kind: 'embedding',
      id: 'vectors',
      repo: 'Org/Embed-GGUF',
      revision: 'e'.repeat(40),
      weights: 'embed.gguf',
      files: [{ path: 'embed.gguf', size: 1, sha256: 'e'.repeat(64) }],
      license: {
        id: 'mit',
        source: `https://huggingface.co/Org/Embed-GGUF/blob/${'e'.repeat(40)}/README.md`,
        verified: '2026-11-26',
      },
      serve: { contextSize: 512, pooling: 'last', residentPeakGiB: 1 },
      embed: { dimensions: 4, queryTemplate: '{text}' },
      engine: 'fixture-release',
    };
    const root = await engineRoot({ 'catalogue/vectors.json': embedding });
    const error = await new Definitions(root).model('vectors').catch((e: unknown) => e);
    expect(error).toEqual(new DefinitionError(join(root, 'catalogue', 'vectors.json'), 'unknown field engine'));
  });

  it("refuses a pack's chat entry naming the pack's own engine, naming it, and loads one naming the harness's", async () => {
    const root = await engineRoot({
      'modules/pack_x/engines/pack-engine.json': fixture('fixture-release.json').replace(
        '"fixture-release"',
        '"pack-engine"',
      ),
      'modules/pack_x/catalogue/own.json': chatEntry('own', 'pack-engine'),
      'modules/pack_x/catalogue/shared.json': chatEntry('shared', 'fixture-release'),
    });
    const definitions = new Definitions(root, [packAt(root, 'pack_x')]);
    const error = await definitions.model('own').catch((e: unknown) => e);
    expect(error).toEqual(
      new DefinitionError(
        join(root, 'modules', 'pack_x', 'catalogue', 'own.json'),
        `engine "pack-engine" is not a file of the harness's engines/ (${join(root, 'engines')}); a model is served only by an engine the harness ships (docs/plans/archive/model-builds.md R2)`,
      ),
    );
    expect(await definitions.model('shared')).toEqual(chatEntry('shared', 'fixture-release'));
  });
});
