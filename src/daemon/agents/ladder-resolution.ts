/**
 * A launch's model ladders resolved (docs/plans/model-ladder.md R4–R8): each ladder its recipes name given one rung,
 * said, logged and compared with this machine's llama.cpp, before the licence check and before anything is
 * downloaded, served or started. Every recipe of the launch comes back as a {@link Recipe} with its model fixed.
 */
import { present } from '../../shared/assert-present.js';
import type { OnlinePhase } from '../../shared/protocol.js';
import {
  fixedRecipe,
  rungRecipe,
  type ChatModelEntry,
  type ModelLadder,
  type ParsedRecipe,
  type Recipe,
} from '../definitions/index.js';
import type { Logger } from '../log.js';
import type { MachineMemory, MemoryContributor } from '../modules/ladder.js';
import { ModuleRefused } from '../modules/index.js';
import type { InstalledModule } from '../modules/images.js';
import {
  chooseRung,
  engineComparison,
  type ChosenRung,
  type LlamaServerVersion,
  type NoRung,
} from '../modules/model-ladder.js';

/** One recipe of a launch, as its definitions read it, and the ladder rung its saved pointer names (R8), if any. */
export interface LaunchRecipe {
  readonly recipe: ParsedRecipe;
  readonly recipeFile: string;
  /** The `ladder` of its agent's saved pointer; undefined when it has none. */
  readonly saved?: { readonly id: string; readonly model: string };
}

/** What resolution reads, injected so it is tested without a daemon. */
export interface LadderResolutionProps {
  readonly ladder: (id: string, recipeFile: string) => Promise<ModelLadder>;
  readonly chatModel: (id: string) => Promise<ChatModelEntry>;
  readonly installed: ReadonlyMap<string, InstalledModule>;
  readonly machine: () => Promise<MachineMemory>;
  /** The version of the binary that will serve a rung: its engine build's when it names one (R7). */
  readonly llamaServerVersion: (rung: {
    readonly model: string;
    readonly engine?: string;
    /** The version line the rung's record passed with: an engine not built here yet is judged by its commit. */
    readonly passedWith?: string;
  }) => Promise<LlamaServerVersion>;
  readonly logger: Logger;
  readonly phase: (phase: OnlinePhase, detail: string) => void;
}

/**
 * The host environments a recipe's grants would run, each at its declared memory (docs/plans/nonneural-3d-modeler.md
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
function grantsOf(recipe: ParsedRecipe): { module: string; command: string }[] {
  return recipe.modules.map((g) => {
    const at = g.indexOf('/');
    return { module: g.slice(0, at), command: g.slice(at + 1) };
  });
}

/** The ladders of a launch in the order of first appearance among its recipes (R4), each with the first recipe naming it. */
function laddersNamed(recipes: readonly LaunchRecipe[]): Map<string, LaunchRecipe> {
  const first = recipes.filter(
    (r, i) =>
      r.recipe.modelLadder !== null && recipes.findIndex((o) => o.recipe.modelLadder === r.recipe.modelLadder) === i,
  );
  return new Map(first.map((r) => [r.recipe.modelLadder as string, r]));
}

/** The one rung the saved pointers of a launch name for a ladder (R8); refused when two name different models. */
function savedRung(ladder: ModelLadder, recipes: readonly LaunchRecipe[]): string | undefined {
  const models = [...new Set(recipes.flatMap((r) => (r.saved?.id === ladder.id ? [r.saved.model] : [])))].sort(
    (a, b) => (a < b ? -1 : 1),
  );
  if (models.length > 1)
    throw new ModuleRefused(
      `${ladder.file}: the saved agents of this launch name two rungs of model ladder ${ladder.id}: ${models.join(' and ')}`,
    );
  return models[0];
}

/** What the launch holds that no ladder chose (R4): each fixed chat model's peak and each host environment, once by name. */
async function fixedContributors(
  props: LadderResolutionProps,
  recipes: readonly LaunchRecipe[],
): Promise<MemoryContributor[]> {
  const byName = new Map<string, MemoryContributor>();
  for (const { recipe } of recipes) {
    // A provider's model (`<module>/<name>`) holds nothing resident; every catalogue entry records its peak (R6).
    if (recipe.model !== null && !recipe.model.includes('/')) {
      const peak = (await props.chatModel(recipe.model)).serve.residentPeakGiB;
      byName.set(recipe.model, { name: recipe.model, peakGiB: peak });
    }
    for (const env of hostEnvironments(props.installed, grantsOf(recipe))) byName.set(env.name, env);
  }
  return [...byName.values()];
}

/** R7's comparison with this machine's llama.cpp: a refusal throws, a newer version is said; the detail to print. */
async function compared(props: LadderResolutionProps, ladder: ModelLadder, chosen: ChosenRung): Promise<string> {
  if (chosen.llamaServer === null) return chosen.detail;
  const rung = ladder.rungs.find((r) => r.model === chosen.model);
  if (rung === undefined) throw new Error(`compared: ${chosen.model} is no rung of ladder ${ladder.id}`);
  const served =
    rung.engine === undefined
      ? { model: rung.model }
      : { model: rung.model, engine: rung.engine, passedWith: chosen.llamaServer };
  const result = engineComparison(ladder, chosen, await props.llamaServerVersion(served));
  if (result === undefined) return chosen.detail;
  const fields = { ladder: ladder.id, model: chosen.model, evaluated: result.evaluated, machine: result.machine };
  if (result.outcome === 'newer') {
    props.logger.warn('ladder.engine_newer', fields);
    return `${chosen.detail}${result.note}`;
  }
  props.logger.warn(`ladder.engine_${result.outcome}`, fields);
  throw new ModuleRefused(`${ladder.file}: ${result.refusal}`);
}

/**
 * A rung changed since qualified (model-ladder R3, R14a; the owner's answer (a) to
 * `coding-team-requalify-after-change`): its team differs from the one its pass was earned with and no check at the
 * current team has passed. The launch goes on, logged `ladder.changed_since_qualified` at warn and said in the
 * `model_ladder` detail, which the CLI prints with or without --verbose; `detail` unchanged for any other rung.
 */
function changedNote(logger: Logger, ladder: ModelLadder, model: string, detail: string): string {
  const why = ladder.rungs.find((r) => r.model === model)?.changedSinceQualified;
  if (why === undefined) return detail;
  logger.warn('ladder.changed_since_qualified', { ladder: ladder.id, model, detail: why });
  return `${detail}; changed since qualified: ${why}`;
}

/**
 * A ladder's refusal (R6, R8, R9), logged and thrown naming its file. R8's `rung=` beside another saved rung is no fit
 * failure: it is logged `ladder.rung_mismatch`, after protocol.ts's `*_mismatch` reasons (the lead's implementation
 * call, 2026-11-26, on round 2's R2-DOCS-002); every other refusal `ladder.no_rung`.
 */
function refuse(logger: Logger, id: string, choice: NoRung): never {
  if (choice.mismatch === undefined)
    logger.warn('ladder.no_rung', {
      ladder: id,
      needsGiB: choice.needsGiB ?? null,
      hasGiB: choice.hasGiB ?? null,
      detail: choice.detail,
    });
  else
    logger.warn('ladder.rung_mismatch', {
      ladder: id,
      saved: choice.mismatch.saved,
      forced: choice.mismatch.forced,
      detail: choice.detail,
    });
  throw new ModuleRefused(`${choice.file}: ${choice.detail}`);
}

/**
 * Every recipe of one launch with its model fixed (R5): a recipe naming a model as itself, one naming a ladder given
 * that ladder's one rung, chosen greedily in the order of first appearance (R4), taken from the saved pointers (R8) or
 * the launch's `rungs` (R9) where they name one. Each choice is said as the `model_ladder` phase and logged (R7); a
 * ladder with no rung refuses the launch (R6), logged `ladder.no_rung`, and a `rung=` beside another saved rung (R8)
 * `ladder.rung_mismatch`. Reads nothing when no recipe names a ladder.
 */
export async function resolveLadders(
  props: LadderResolutionProps,
  recipes: readonly LaunchRecipe[],
  forced: Readonly<Record<string, string>> = {},
): Promise<Recipe[]> {
  const named = laddersNamed(recipes);
  for (const id of Object.keys(forced))
    if (!named.has(id)) throw new ModuleRefused(`no recipe of this launch names model ladder ${id}`);
  if (named.size === 0) return recipes.map((r) => fixedRecipe(r.recipe));
  const machine = await props.machine();
  const others = await fixedContributors(props, recipes);
  const chosen = new Map<string, ChosenRung>();
  const outputs = new Map<string, number | undefined>();
  for (const [id, first] of named) {
    const ladder = await props.ladder(id, first.recipeFile);
    // Own keys only: a ladder named `constructor`, which RUNG_ID accepts, must not read Object.prototype's.
    const forcedRung = Object.hasOwn(forced, id) ? forced[id] : undefined;
    const choice = chooseRung(ladder, machine, others, forcedRung, savedRung(ladder, recipes));
    if (!choice.ok) refuse(props.logger, id, choice);
    const detail = changedNote(props.logger, ladder, choice.model, await compared(props, ladder, choice));
    props.phase('model_ladder', detail);
    const fields = {
      ladder: id,
      model: choice.model,
      rung: choice.rung,
      rungs: choice.rungs,
      peakGiB: choice.peakGiB,
      budgetGiB: choice.budgetGiB,
      skipped: choice.skipped.map((s) => `${s.model} (${s.why})`),
    };
    if (choice.forced) props.logger.warn('ladder.forced', fields);
    else props.logger.info('ladder.chosen', fields);
    chosen.set(id, choice);
    // The rung's output figure (R28), which a recipe naming no maxTokens takes.
    outputs.set(id, ladder.rungs.find((r) => r.model === choice.model)?.outputTokens);
    // A later ladder's budget holds this rung (R4); a recipe of a fixed model the rung serves is one server (residentOf).
    if (!others.some((o) => o.name === choice.model)) others.push({ name: choice.model, peakGiB: choice.peakGiB });
  }
  return recipes.map(({ recipe }) => {
    if (recipe.modelLadder === null) return fixedRecipe(recipe);
    return chosenRecipe(recipe, chosen.get(recipe.modelLadder) as ChosenRung, outputs.get(recipe.modelLadder));
  });
}

/** A laddered recipe on its ladder's chosen rung (R5), with the rung's output figure where its entry gives one (R28). */
function chosenRecipe(recipe: ParsedRecipe, choice: ChosenRung, outputTokens: number | undefined): Recipe {
  return rungRecipe(recipe, choice.model, {
    id: choice.ladder,
    rung: choice.rung,
    rungs: choice.rungs,
    forced: choice.forced,
    ...(outputTokens === undefined ? {} : { outputTokens }),
  });
}

/**
 * A recipe a member launches, on its granter's rung (R5, R11): the same ladder as its granter's, given the granter's
 * model, or a fixed model as itself. Never chooses.
 */
export function launchedRecipe(recipe: ParsedRecipe, granter: Recipe): Recipe {
  if (recipe.modelLadder === null) return fixedRecipe(recipe);
  if (granter.ladder === null)
    throw new Error(`launchedRecipe: ${recipe.id} names model ladder ${recipe.modelLadder} and its granter names none`);
  // A recipe given a rung names that rung's model (rungRecipe): its model is never null.
  return rungRecipe(recipe, present(granter.model, `the model of ${granter.id}'s rung`), granter.ladder);
}
