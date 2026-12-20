// Every committed recipe's grants against the launch's own module checks (docs/plans/archive/extension-modules.md R34, through
// src/daemon/modules/launch.ts): a grant of a tool used in a turn — two model calls at their bound, the tool's bound and
// the SDK's margin — fits the recipe's messageTimeoutMs, and a job command is exempt (resource-scheduler R14, R16).
// Added 2026-11-27 after resource-scheduler step 6's two studio runs were refused at launch on
// modules/suite_jobs/runner.json, a defect no unit test saw, since none ran R34 over a committed recipe.

import { access, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { fixedRecipe, parseRecipe, type ParsedRecipe, type Recipe } from '../../src/daemon/definitions/index.js';
import { checkLaunchModules, TURN_OVERHEAD_MS, type InstalledModule } from '../../src/daemon/modules/index.js';
import { parseAnyModuleManifest, parseModuleManifest } from '../../src/shared/modules.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { toolModuleManifest } from '../helpers/modules.js';

const ROOT = join(import.meta.dirname, '..', '..');

async function json(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, 'utf8')) as unknown;
}

/**
 * The tree's modules that have a manifest: a folder without one (coding_team's, until its ladder lands) installs
 * nothing, and its team cannot launch.
 */
async function manifested(): Promise<string[]> {
  const ids = (await readdir(join(ROOT, 'modules'))).sort(byCodeUnit);
  const has = await Promise.all(ids.map(async (id) => existsOf(join(ROOT, 'modules', id, 'module.json'))));
  return ids.filter((_, i) => has[i] === true);
}

async function existsOf(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw e;
  }
}

/** Every module in the tree, as installed: its parsed manifest and its folder. An Application is never installed. */
async function treeModules(): Promise<Map<string, InstalledModule>> {
  const ids = await manifested();
  const parsed = await Promise.all(
    ids.map(async (id) => {
      const dir = join(ROOT, 'modules', id);
      return { id, dir, manifest: parseAnyModuleManifest(await json(join(dir, 'module.json')), 'module.json', id) };
    }),
  );
  const modules = parsed.flatMap(({ id, dir, manifest }): [string, InstalledModule][] =>
    manifest.kind === 'Application' ? [] : [[id, { manifest, dir }]],
  );
  // recipes/suite-modules-grant.json grants the fixture module extension-modules A1's agent suite installs
  // (tests/agents/modules-launch.test.ts), made there by the same helper with the same id.
  const lookup = parseModuleManifest(toolModuleManifest({ id: 'suite_lookup' }), 'module.json', 'suite_lookup');
  return new Map([...modules, ['suite_lookup', { manifest: lookup, dir: '/fixture/suite_lookup' }]]);
}

/** Every committed recipe file, by its path in the tree: recipes/*.json and each pack's team members. */
async function committedRecipes(): Promise<string[]> {
  const files = (await readdir(join(ROOT, 'recipes'))).filter((f) => f.endsWith('.json')).map((f) => `recipes/${f}`);
  const ids = await manifested();
  const members = await Promise.all(ids.map(async (id) => (await teamMembers(id)).map((r) => `modules/${id}/${r}`)));
  return [...files, ...members.flat()].sort(byCodeUnit);
}

/** A pack's member recipe files, by its team.json; none for a module that is no team pack. */
async function teamMembers(id: string): Promise<string[]> {
  let text: string;
  try {
    text = await readFile(join(ROOT, 'modules', id, 'team.json'), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  return (JSON.parse(text) as { members: { recipe: string }[] }).members.map((m) => m.recipe);
}

/** The recipe as a launch holds it; a laddered one with a stand-in model id, which names no provider (no `/`). */
function launchRecipe(parsed: ParsedRecipe): Recipe {
  if (parsed.modelLadder === null) return { ...fixedRecipe(parsed), roots: [] };
  return fixedRecipe({ ...parsed, model: 'laddered-stand-in', modelLadder: null, roots: [] });
}

/** The launch's module checks on one recipe, every probe of the machine answered as ready; its refusal, or ''. */
async function refusal(installed: ReadonlyMap<string, InstalledModule>, file: string): Promise<string> {
  const recipe = launchRecipe(parseRecipe(await json(join(ROOT, file)), file));
  try {
    await checkLaunchModules(
      {
        installed,
        meter: () => 'enabled',
        ashaHome: '/asha-home',
        home: '/home',
        imagePresent: () => Promise.resolve(true),
        vmResources: () => Promise.resolve({ memoryGiB: 1_024, cpus: 256 }),
        hostBundlePresent: () => Promise.resolve(true),
        installCommand: (id) => `./asha --install-module path=modules/${id}`,
        installFailure: () => undefined,
        loadRefusal: () => undefined,
        missingSecrets: () => Promise.resolve([]),
      },
      recipe,
      file,
      [],
      false,
      recipe.image,
    );
    return '';
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

describe("every committed recipe's grants fit its message bound (extension-modules R34)", () => {
  it('passes the launch’s module checks for each recipe in recipes/ and each pack member', async () => {
    const installed = await treeModules();
    const files = await committedRecipes();
    // The sweep reaches the jobs suite's runner, whose refusal voided step 6's studio runs.
    expect(files).toContain('modules/suite_jobs/runner.json');
    const answers = await Promise.all(files.map(async (file) => [file, await refusal(installed, file)] as const));
    expect(Object.fromEntries(answers.filter(([, why]) => why !== ''))).toEqual({});
  });

  it("gives the jobs runner exactly R34's least bound over its one server call, where", async () => {
    const runner = parseRecipe(
      await json(join(ROOT, 'modules', 'suite_jobs', 'runner.json')),
      'modules/suite_jobs/runner.json',
    );
    // where's 120,000 ms bound plus the turn's 4,445,000; its five job commands are exempt.
    expect(120_000 + TURN_OVERHEAD_MS).toBe(4_565_000);
    expect(runner.messageTimeoutMs).toBe(4_565_000);
  });
});
