// A host environment's models and whether a host pack works (docs/plans/archive/nonneural-3d-modeler.md R7, step 8;
// docs/plans/archive/host-pack-auto-install.md R7). The catalogue read was written three times — the install's models, the
// daemon's server start and now the start's currency check — so it is here, once.

import { createHash } from 'node:crypto';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  DefinitionError,
  Definitions,
  parseCatalogueEntry,
  parseRecipe,
  parseTeam,
  PROVIDER_MODEL_REF,
  type CatalogueEntry,
  type HostedModelEntry,
  type ParsedRecipe,
} from '../definitions/index.js';
import { isModelCached } from '../model-store/index.js';
import type { CommandRunner } from '../process/index.js';
import { hostBundleOf, signedEngineTools } from '../python/bundle.js';
import type { InstalledModule } from './images.js';
import type { TeamPackManifest } from '../../shared/modules.js';
import { byCodeUnit } from '../../shared/order.js';
import { rungDownloads, type MachineMemory, type MemoryContributor } from './ladder.js';
import { chooseRung } from './model-ladder.js';

/**
 * The pack's catalogue entries an environment serves: every `catalogue/*.json` that parses as a `hosted` entry whose
 * `serve.env` is `envId`, in code-unit order of its file name. A pack with no catalogue/ has none; a folder that cannot
 * be read, or an entry that does not parse, throws.
 */
export async function hostCatalogueEntries(catalogueDir: string, envId: string): Promise<HostedModelEntry[]> {
  const names = (
    await readdir(catalogueDir).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [] as string[];
      throw error;
    })
  )
    .filter((f) => f.endsWith('.json'))
    .sort(byCodeUnit);
  const entries = await Promise.all(
    names.map(async (name) =>
      parseCatalogueEntry(JSON.parse(await readFile(join(catalogueDir, name), 'utf8')), `catalogue/${name}`),
    ),
  );
  return entries.filter((e): e is HostedModelEntry => e.kind === 'hosted' && e.serve.env === envId);
}

/**
 * The host environments a recipe's grants would run, each at its declared memory (docs/plans/archive/nonneural-3d-modeler.md
 * R11): the reads `residentContributors` makes, shared with the ladder's budget (model-ladder R4). A grant whose module
 * is not installed, or is not a pack, or whose command runs in a container, holds nothing here.
 */
export function hostEnvironments(
  installed: ReadonlyMap<string, InstalledModule>,
  grants: readonly { readonly module: string; readonly command: string }[],
): MemoryContributor[] {
  return grants.flatMap((grant) => {
    const manifest = installed.get(grant.module)?.manifest;
    if (manifest?.kind !== 'TeamPack') return [];
    const declared = manifest.commands.find((c) => c.name === grant.command);
    const env = manifest.python.find((e) => e.id === declared?.env);
    return env?.mode === 'host' && env.memoryGiB !== undefined
      ? [{ name: `${manifest.id}/${env.id}`, peakGiB: env.memoryGiB }]
      : [];
  });
}

/** A recipe's `modules` as grants, `<module>/<tool>` split at its first `/`. */
export function recipeGrants(recipe: Pick<ParsedRecipe, 'modules'>): { module: string; command: string }[] {
  return recipe.modules.map((g) => {
    const at = g.indexOf('/');
    return { module: g.slice(0, at), command: g.slice(at + 1) };
  });
}

/**
 * The resident chat models of a pack's own team (docs/plans/archive/image-generation.md R6): each member recipe's local model
 * once, in the order first named, at its catalogue entry's `serve.residentPeakGiB` — the pack's own catalogue or the
 * tree's — as a launch of the team would count them. A provider's model is resident nowhere here; an entry recording
 * no peak throws, as the launch refuses it. A member naming a model ladder (docs/plans/archive/model-ladder.md R10) is
 * counted as the rung the launch's choice gives on `machine` beside what the launch holds besides it — the pack's fixed
 * chat models, the pack's host environments its members grant at their declared memory (image-generation R48 (l): the
 * critic's 27B is taken only where it fits beside the artist's images environment), and an earlier ladder's rung — or,
 * when that gives none, as the ladder's rung of least peak, candidates included (the later of two equal); a laddered
 * team with no `machine` given throws. The environments are not returned: a caller's budget is theirs.
 */
export async function packTeamResidents(
  packDir: string,
  manifest: TeamPackManifest,
  root: string,
  machine?: MachineMemory,
): Promise<MemoryContributor[]> {
  const file = join(packDir, 'team.json');
  const team = parseTeam(JSON.parse(await readFile(file, 'utf8')), file, manifest.id);
  const recipes = await Promise.all(
    team.members.map(async (member) => {
      const recipeFile = join(packDir, member.recipe);
      return { recipeFile, recipe: parseRecipe(JSON.parse(await readFile(recipeFile, 'utf8')), recipeFile) };
    }),
  );
  const definitions = new Definitions(root, [{ id: manifest.id, manifest, dir: packDir }]);
  const models = recipes.flatMap(({ recipe }) => (recipe.model === null ? [] : [recipe.model]));
  const local = [...new Set(models.filter((m) => !PROVIDER_MODEL_REF.test(m)))];
  const fixed = await Promise.all(
    local.map(async (id) => {
      return { name: id, peakGiB: (await definitions.chatModel(id)).serve.residentPeakGiB };
    }),
  );
  // Each ladder once, with the first recipe naming it, in the order of first appearance: the launch's order (model-ladder
  // R4), which a later ladder's choice depends on, since it counts the rungs chosen before it.
  const ladders = new Map<string, string>();
  for (const { recipe, recipeFile } of recipes)
    if (recipe.modelLadder !== null && !ladders.has(recipe.modelLadder)) ladders.set(recipe.modelLadder, recipeFile);
  const installed = new Map([[manifest.id, { manifest, dir: packDir }]]);
  const envs = new Map(
    recipes.flatMap(({ recipe }) => hostEnvironments(installed, recipeGrants(recipe))).map((e) => [e.name, e]),
  );
  const rungs: MemoryContributor[] = [];
  for (const [id, recipeFile] of ladders) {
    // Only a laddered member needs the machine: a caller counting a pack of fixed models gives none.
    if (machine === undefined)
      throw new Error(
        `packTeamResidents: pack ${manifest.id}'s team names model ladder ${id}, and no machine was given`,
      );
    const ladder = await definitions.ladder(id, recipeFile);
    const choice = chooseRung(ladder, machine, [...fixed, ...envs.values(), ...rungs]);
    const least = ladder.rungs.reduce((a, r) => (r.peakGiB <= a.peakGiB ? r : a));
    const rung = choice.ok
      ? { name: choice.model, peakGiB: choice.peakGiB }
      : { name: least.model, peakGiB: least.peakGiB };
    if (![...fixed, ...rungs].some((c) => c.name === rung.name)) rungs.push(rung);
  }
  return [...fixed, ...rungs];
}

/**
 * The catalogue entries a host environment's server is given on this machine (image-generation R6): every entry
 * naming the environment when no command of it has a ladder; otherwise those {@link rungDownloads} takes at the
 * install's budget, `installBudgetGiB` (asked only then) — what the install downloads, the currency check requires,
 * the bundle's entitlements admit and the server's `--model` names, all the same set. Then, after them, the models the
 * environment declares (model-training-team Answered 93, {@link declaredHostModels}) that are not among them.
 */
export async function servedHostEntries(
  dir: string,
  manifest: TeamPackManifest,
  envId: string,
  installBudgetGiB: () => Promise<number>,
  root: string,
): Promise<CatalogueEntry[]> {
  const all = await hostCatalogueEntries(join(dir, 'catalogue'), envId);
  const laddered = manifest.commands.some((c) => c.env === envId && c.ladder !== undefined);
  const wanted = laddered ? rungDownloads(manifest, envId, await installBudgetGiB()).wanted : () => true;
  const entries: CatalogueEntry[] = all.filter((e) => wanted(e.id));
  const declared = await declaredHostModels(dir, root, manifest, envId);
  return [...entries, ...declared.filter((d) => !entries.some((e) => e.id === d.id))];
}

/**
 * The catalogue models a host job environment declares (model-training-team Answered 93), in its order: each the
 * pack's `catalogue/<id>.json` when its files list one, else the tree's. None for an environment that declares none.
 * An id that is neither is refused, and an entry that does not parse — one not pinned by revision and sha256 — throws
 * its DefinitionError, each naming the file.
 */
export async function declaredHostModels(
  dir: string,
  root: string,
  manifest: TeamPackManifest,
  envId: string,
): Promise<CatalogueEntry[]> {
  const index = manifest.python.findIndex((e) => e.id === envId);
  const models = manifest.python[index]?.models ?? [];
  return Promise.all(
    models.map(async (id) => {
      const inPack = Object.hasOwn(manifest.files, `catalogue/${id}.json`);
      const file = join(inPack ? dir : root, 'catalogue', `${id}.json`);
      let text: string;
      try {
        text = await readFile(file, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        throw new DefinitionError(
          file,
          `pack ${manifest.id}'s python[${String(index)}].models names "${id}", which is no catalogue entry of the pack's files or of the tree (model-training-team Answered 93)`,
        );
      }
      let raw: unknown;
      try {
        raw = JSON.parse(text);
      } catch (error) {
        throw new DefinitionError(file, `not valid JSON: ${(error as Error).message}`);
      }
      const entry = parseCatalogueEntry(raw, file);
      if (entry.id !== id) throw new DefinitionError(file, `id "${entry.id}" does not match its file name "${id}"`);
      return entry;
    }),
  );
}

/** The venv's folder name holds the lock's sha256 to this many hex (nonneural-3d-modeler R7). */
const VENV_HEX = 12;

/** The first check, in order, that answers something: each runs only when every one before it answered undefined. */
async function firstAnswer(checks: readonly (() => Promise<string | undefined>)[]): Promise<string | undefined> {
  return checks.reduce<Promise<string | undefined>>(
    async (before, check) => (await before) ?? check(),
    Promise.resolve(undefined),
  );
}

/** Bound on `codesign --verify` in the currency check: the server's own verify's bound. */
const VERIFY_TIMEOUT_MS = 30_000;

/** What the currency check needs beyond the pack: the model cache, the home, codesign's runner, and the install's budget. */
export interface HostCurrentProps {
  readonly modelsDir: string;
  /** The tree: a declared model's entry is its catalogue/'s when the pack's files list none (Answered 93). */
  readonly root: string;
  readonly home: string;
  readonly runner: Pick<CommandRunner, 'run'>;
  /** The memory a laddered environment's rungs could have beside the pack's team (image-generation R6). */
  readonly installBudgetGiB: (installedDir: string, manifest: TeamPackManifest) => Promise<number>;
  /**
   * The engine tools' paths the current engine files give the environment (model-builds R26: `hostToolPaths` over
   * the pack's and the harness's engine files, the list every start renders), in code-unit order.
   */
  readonly engineTools: (installedDir: string, manifest: TeamPackManifest, env: string) => Promise<readonly string[]>;
}

/**
 * Whether an installed host pack works in this home (host-pack-auto-install R7), beyond its tree being the tree's:
 * for each `host` environment, its venv is present, this home's bundle verifies (`codesign --verify --strict`), the
 * engine tools' paths its signature admits are the ones the current engine files give (model-builds R26: an engine's
 * commit bumped under the same id, or a bundle signed before tools were signed, would otherwise fail every start's
 * verify until a reinstall by hand), and each catalogue model its server is given here ({@link servedHostEntries}: a laddered environment's fitting rungs'
 * only, image-generation R6) is whole in the cache. Undefined when it does; otherwise what is missing, the reason
 * the start installs it again. A model folder of the wrong size is missing here; the install's store then fails loudly
 * with ModelCacheCorrupt.
 */
export async function hostPackMissing(
  installedDir: string,
  manifest: TeamPackManifest,
  props: HostCurrentProps,
): Promise<string | undefined> {
  return firstAnswer(
    manifest.python
      .filter((env) => env.mode === 'host')
      .map((env) => async () => {
        const lockText = await readFile(join(installedDir, env.lock), 'utf8');
        const lockHex = createHash('sha256').update(lockText).digest('hex').slice(0, VENV_HEX);
        const venv = join(props.modelsDir, `python-${lockHex}`);
        const { bundle } = await hostBundleOf(venv, props.home, manifest.id, env.id);
        const entries = await servedHostEntries(
          installedDir,
          manifest,
          env.id,
          () => props.installBudgetGiB(installedDir, manifest),
          props.root,
        );
        return firstAnswer([
          async () => ((await present(venv)) ? undefined : `environment ${env.id}'s venv ${venv} is missing`),
          async () => ((await present(bundle)) ? undefined : `environment ${env.id}'s bundle ${bundle} is missing`),
          async () => {
            const verify = await props.runner.run('/usr/bin/codesign', ['--verify', '--strict', bundle], {
              timeoutMs: VERIFY_TIMEOUT_MS,
            });
            return verify.code === 0 ? undefined : `environment ${env.id}'s bundle ${bundle} does not verify`;
          },
          async () => {
            const wanted = await props.engineTools(installedDir, manifest, env.id);
            const signed = await signedEngineTools(props.runner, bundle, VERIFY_TIMEOUT_MS);
            return JSON.stringify(signed) === JSON.stringify(wanted)
              ? undefined
              : `environment ${env.id}'s bundle ${bundle} is signed for the engine tools ${JSON.stringify(signed)}, not the engine files' ${JSON.stringify(wanted)}`;
          },
          ...entries.map(
            (entry) => async () =>
              (await isModelCached(props.modelsDir, entry)) ? undefined : `model ${entry.id} is not in the cache`,
          ),
        ]);
      }),
  );
}

/** Whether something is at the path, links not followed. */
async function present(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}
