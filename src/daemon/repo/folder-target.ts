// What R10 asks of a recipe or team, and where its checks look (docs/plans/archive/coding-agent.md R10), read from the
// tree's definitions: shared by `asha --set-folder` (src/cli/folders.ts) and a folder member's launch
// (services.ts's folder gate), so the set and each launch run the same checks on the same facts.

import { realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

import { PROVIDER_MODEL_REF, type Definitions, type ParsedRecipe } from '../definitions/index.js';
import { comparableRoot } from '../modules/launch.js';
import type { RepoOwner } from './copy-in.js';
import type { FolderPlaces, FolderTarget } from './settings.js';

/** Whether a catalogue id names a chat model the harness serves locally: not a provider's `<module>/<name>`. */
async function localChat(definitions: Definitions, model: string): Promise<boolean> {
  if (PROVIDER_MODEL_REF.test(model)) return false;
  return (await definitions.model(model)).kind === 'chat';
}

/** Whether a recipe's model, or every rung of its ladder, is a catalogue chat model served locally (R10). */
async function localChatModels(definitions: Definitions, recipe: ParsedRecipe, file: string): Promise<boolean> {
  if (recipe.model !== null) return localChat(definitions, recipe.model);
  // stage-e2e G3: a recipe that names no model serves none.
  if (recipe.modelLadder === null) return false;
  const ladder = await definitions.ladder(recipe.modelLadder, file);
  const local = await Promise.all(ladder.rungs.map((rung) => localChat(definitions, rung.model)));
  return local.every(Boolean);
}

/** What R10 asks of the named recipe or team, read from the definitions as they are now. */
export async function folderTarget(definitions: Definitions, named: RepoOwner): Promise<FolderTarget> {
  if (named.kind === 'recipe') {
    const recipe = await definitions.recipe(named.id);
    const image = await definitions.image(recipe.image);
    return {
      kind: 'recipe',
      id: named.id,
      folderImage: image.manifest.folder === true,
      localChatModels: await localChatModels(definitions, recipe, join(definitions.recipesDir, `${named.id}.json`)),
    };
  }
  const team = await definitions.team(named.id);
  const members = await Promise.all(
    team.members.map(async (m) => ({
      name: m.name,
      folder: (await definitions.image(m.recipe.image)).manifest.folder === true,
    })),
  );
  return { kind: 'team', id: named.id, folderMembers: members.filter((m) => m.folder).map((m) => m.name) };
}

/** Every recipe's and team's root (extension-modules R30), as the launch compares them, each named by its file. */
async function definitionRoots(
  definitions: Definitions,
  root: string,
  home: string,
): Promise<FolderPlaces['definitionRoots']> {
  const named = (await definitions.everyRecipe()).flatMap(({ file, recipe, teamRoots }) => [
    ...recipe.roots.map((r) => ({ name: `${relative(root, file)}'s root ${r.name}`, path: r.path })),
    ...teamRoots.map((r) => ({ name: `the team of ${relative(root, file)}'s root ${r.name}`, path: r.path })),
  ]);
  return Promise.all(named.map(async (r) => ({ name: r.name, path: await comparableRoot(r.path, home) })));
}

/** Where R10's checks look, each by its real path: the home, ASHA_HOME, the folder asha runs from, os.tmpdir(), the roots. */
export async function folderPlaces(props: {
  readonly definitions: Definitions;
  /** The folder asha runs from. */
  readonly root: string;
  readonly home: string;
  readonly ashaHome: string;
}): Promise<FolderPlaces> {
  const home = await realpath(props.home);
  return {
    home,
    ashaHome: await realpath(props.ashaHome),
    ashaRoot: await realpath(props.root),
    tmpdir: await realpath(tmpdir()),
    definitionRoots: await definitionRoots(props.definitions, props.root, home),
  };
}
