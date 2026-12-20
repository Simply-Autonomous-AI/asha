// A launch's modules, checked before any container starts (docs/plans/archive/extension-modules.md R9, R18b, R18c, R19, R20,
// R25, R29, R30, R34, M13): each grant names an installed module's tool; a provider model names an installed
// provider's model; a granted tool's bound fits the recipe's message bound; an external-unmetered plugin carries the
// owner's approval and a metered module has been enabled; each named root is a folder R30 allows; and the memory rule —
// an image that keeps memory is never cloud-granted, and never shares a root with a cloud-granted recipe. Every refusal
// is a ModuleRefused, the launch's `module_refused`, naming what it refuses.

import { isHostPack } from './auto-install.js';
import { realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';

import { present } from '../../shared/assert-present.js';
import { byCodeUnit } from '../../shared/order.js';
import { AGENT_CHAT_TIMEOUT_MS } from '../../shared/protocol.js';
import {
  isCloudModule,
  offeredTools,
  PROVIDER_CHAT_FIELDS,
  type CommandDeclaration,
  type ModuleToolDeclaration,
  type ProviderModel,
} from '../../shared/modules.js';
import { moduleToolWireName, type ToolParameters } from '../../shared/tools.js';
import type { VmResources } from '../container-runtime/index.js';
import { envRepository, installedEnvDigest, installedLockSha256 } from '../python/env-image.js';
import {
  MODULE_GRANT,
  PROVIDER_MODEL_REF,
  type ModuleGrant,
  type Recipe,
  type RootSpec,
} from '../definitions/index.js';
import type { InstalledModule } from './images.js';
import { rootRefusal, rootsOverlap, type AllowedRoot } from './paths.js';

/** The SDK's margin over a tool's bound (R10): its bound on a module call is the tool's timeoutMs plus this. */
const SDK_MODULE_MARGIN_MS = 5_000;
/** A turn that uses a granted tool takes at least two model calls at their bound, the tool's bound and the margin (R34). */
export const TURN_OVERHEAD_MS = 2 * AGENT_CHAT_TIMEOUT_MS + SDK_MODULE_MARGIN_MS;

/** A launch's modules are refused before any container starts (`module_refused`). */
export class ModuleRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ModuleRefused';
  }
}

/** One granted tool, as the supervisor keeps it: its wire name, its module, and its declaration. */
export interface GrantedTool {
  readonly wire: string;
  readonly module: string;
  readonly tool: string;
  readonly installed: InstalledModule;
  readonly classes: readonly string[];
  readonly timeoutMs: number;
  readonly description: string;
  readonly parameters: ToolParameters;
  /** A ToolModule's tool, or a command plugin's command. */
  readonly kind: 'tool' | 'command';
  readonly declaration: ModuleToolDeclaration | CommandDeclaration;
  /**
   * Its module's capability is off (docs/plans/chat.md, "Capabilities"): the module is not set up, so the launch neither
   * acquires nor meters it, and the daemon answers every call `capability_off`, never reaching the module. The words the
   * model is told of it: the manifest's `offWords`, or the harness's own for a module that declares none.
   */
  readonly off?: string;
}

/** A recipe's provider model (R19, R20). */
export interface ProviderModelRef {
  readonly module: string;
  readonly installed: InstalledModule;
  readonly model: ProviderModel;
  /** The recipe's `chat` merged over the model's defaults, from the closed set a provider translates. */
  readonly settings: Readonly<Record<string, number>>;
}

export interface LaunchModules {
  readonly grants: readonly ModuleGrant[];
  /** By wire name, in the recipe's `modules` order. */
  readonly tools: ReadonlyMap<string, GrantedTool>;
  /** The modules whose containers or networks the launch acquires, each once; never a team pack, which has none. */
  readonly acquire: readonly string[];
  /** R25: a cloud module granted, or a hosted model used. */
  readonly cloudGranted: boolean;
  /** The cloud modules and hosted models it may send data to (R21): `tavily`, `bedrock/ministral`. */
  readonly cloud: readonly string[];
  readonly chat: ProviderModelRef | undefined;
  readonly embedding: ProviderModelRef | undefined;
  readonly roots: readonly AllowedRoot[];
  /** Whether any granted tool is classed untrusted-input (R15). */
  readonly untrustedInput: boolean;
  /**
   * The recipe's optional modules that are off in this launch because they are not set up (docs/plans/chat.md,
   * "Capabilities"), sorted: their tools are offered off and answered `capability_off`, nothing of them acquired. [] for none.
   */
  readonly off: readonly string[];
}

export interface ModuleChecksProps {
  readonly installed: ReadonlyMap<string, InstalledModule>;
  /** A metered module's meter state (R18b): enabled, not, or the meter's file does not parse. */
  readonly meter: (module: string) => 'enabled' | 'disabled' | 'unavailable';
  readonly ashaHome: string;
  readonly home: string;
  /** Whether the image `<repository>:<digest hex>` exists (docs/plans/archive/nonneural-3d-modeler.md R4): a pack environment's. */
  readonly imagePresent: (repository: string, digest: string) => Promise<boolean>;
  /** The colima VM's memory and CPUs, read once per daemon start (3d-modeler R6): what a pack environment's limits must fit. */
  readonly vmResources: () => Promise<VmResources>;
  /** Whether this home's bundle of a host environment exists in its venv (3d-modeler R7; host-pack-auto-install R10). */
  readonly hostBundlePresent: (lockSha256: string, pack: string, env: string) => Promise<boolean>;
  /** The command that installs a module (host-pack-auto-install R5): its tree folder when the repository ships it. */
  readonly installCommand: (id: string) => string;
  /** A tree module's failure at the boot's latest install of it (R5 there), undefined when none. */
  readonly installFailure: (id: string) => Error | undefined;
  /**
   * The error a pack's checked load refused it with at this daemon's start (docs/plans/archive/model-builds.md R27,
   * loadCheckedPackRoots), undefined for any other module: such a pack is no grantable module.
   */
  readonly loadRefusal: (id: string) => Error | undefined;
  /** The secrets a module declares that the store does not hold, by name ([] for none): an optional module's check. */
  readonly missingSecrets: (module: string) => Promise<readonly string[]>;
}

/** The boot's failure of a module, as a refusal carries it (host-pack-auto-install R5): '' when there was none. */
function failureText(props: ModuleChecksProps, module: string): string {
  const failure = props.installFailure(module);
  return failure === undefined ? '' : ` — its install at the daemon's start failed: ${failure.message}`;
}

/** Throws ModuleRefused, after `what`, unless the metered module is enabled and the meter's file parses (R18b). */
function meteredRefusal(props: ModuleChecksProps, module: string, what: string): void {
  const state = props.meter(module);
  if (state === 'disabled')
    throw new ModuleRefused(
      `${what} is metered and not enabled: asha --enable-module id=${module} conversation=<usd> day=<usd> month=<usd>`,
    );
  if (state === 'unavailable')
    throw new ModuleRefused(
      `${what} is metered, and metering.json does not parse: every metered call is refused until it is repaired or removed (budget_meter_unavailable)`,
    );
}

/**
 * `model`'s chat defaults merged with the recipe's own `chat` settings, each checked against the closed set a
 * provider translates (R19; helper of {@link providerModel}, split out to keep its cognitive complexity down).
 */
function chatSettings(
  recipe: Recipe,
  kind: 'chat' | 'embedding',
  moduleId: string,
  recipeFile: string,
  model: ProviderModel,
): Record<string, number> {
  const settings: Record<string, number> = { ...model.chat };
  if (kind !== 'chat') return settings;
  for (const [key, value] of Object.entries(recipe.chat)) {
    if (!(PROVIDER_CHAT_FIELDS as readonly string[]).includes(key))
      throw new ModuleRefused(
        `${recipeFile}: chat.${key} is not one of ${PROVIDER_CHAT_FIELDS.join(', ')}, the settings provider ${moduleId} translates (R19)`,
      );
    if (typeof value !== 'number') throw new ModuleRefused(`${recipeFile}: chat.${key} must be a number`);
    settings[key] = value;
  }
  return settings;
}

/** A provider model a recipe names, or ModuleRefused naming it (R19, R20). */
function providerModel(
  props: ModuleChecksProps,
  ref: string,
  kind: 'chat' | 'embedding',
  recipe: Recipe,
  recipeFile: string,
): ProviderModelRef {
  // `ref` matched PROVIDER_MODEL_REF when the recipe was parsed (definitions/index.ts's modelRef): a module name and
  // a model name, both capture groups always present when the whole pattern matches (neither is optional in it).
  const m = present(
    PROVIDER_MODEL_REF.exec(ref),
    `${ref} (checked against PROVIDER_MODEL_REF when the recipe was parsed)`,
  );
  const moduleId = present(m[1], `${ref}'s module name (capture group 1)`);
  const modelName = present(m[2], `${ref}'s model name (capture group 2)`);
  const installed = props.installed.get(moduleId);
  if (installed === undefined)
    throw new ModuleRefused(
      `${recipeFile}: its ${kind === 'chat' ? 'model' : 'embeddingModel'} ${ref} names module ${moduleId}, which is not installed`,
    );
  if (installed.manifest.kind !== 'ModelProvider')
    throw new ModuleRefused(
      `${recipeFile}: ${ref} names module ${moduleId}, which is a ${installed.manifest.kind}, not a ModelProvider`,
    );
  const model = installed.manifest.models.find((x) => x.name === modelName);
  if (model === undefined) throw new ModuleRefused(`${recipeFile}: module ${moduleId} declares no model ${modelName}`);
  const an = (k: string): string => (k === 'embedding' ? `an ${k}` : `a ${k}`);
  if (model.kind !== kind)
    throw new ModuleRefused(`${recipeFile}: ${ref} is ${an(model.kind)} model, not ${an(kind)} model`);
  const settings = chatSettings(recipe, kind, moduleId, recipeFile, model);
  if (installed.manifest.cost.model === 'metered')
    meteredRefusal(props, installed.manifest.id, `${recipeFile}: module ${installed.manifest.id}`);
  return { module: installed.manifest.id, installed, model, settings };
}

/** Resolves a root's path: `~/` under the home folder, then realpath (it must exist). */
async function resolveRootPath(path: string, home: string): Promise<string> {
  const absolute = path.startsWith('~/') ? join(home, path.slice(2)) : path;
  if (!isAbsolute(absolute)) throw new ModuleRefused(`root path ${path} is not absolute`);
  try {
    return await realpath(absolute);
  } catch (error) {
    throw new ModuleRefused(
      `root path ${path} does not resolve: ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}`,
    );
  }
}

/** One grant's resolved tool, record and cloud status (helper of {@link checkLaunchModules}). */
interface ResolvedGrant {
  readonly wire: string;
  readonly tool: GrantedTool;
  readonly grant: ModuleGrant;
  readonly cloud: boolean;
}

/**
 * One grant's module, tool and refusal checks (R18c, R29, R34), resolved to what the launch records (helper of
 * {@link checkLaunchModules}, split out to keep its cognitive complexity down).
 */
function resolveGrant(
  props: ModuleChecksProps,
  recipe: Recipe,
  recipeFile: string,
  grant: string,
  off?: string,
): ResolvedGrant {
  // `grant` matched MODULE_GRANT when the recipe was parsed (definitions/index.ts's moduleGrants): a module name
  // and a tool name, both capture groups always present when the whole pattern matches.
  const matched = present(
    MODULE_GRANT.exec(grant),
    `${grant} (checked against MODULE_GRANT when the recipe was parsed)`,
  );
  const module = present(matched[1], `${grant}'s module name (capture group 1)`);
  const toolName = present(matched[2], `${grant}'s tool name (capture group 2)`);
  const refused = props.loadRefusal(module);
  if (refused !== undefined)
    throw new ModuleRefused(
      `${recipeFile}: it grants ${grant}, and pack ${module} was refused when the daemon loaded it, so none of its tools is granted: ${refused.message}`,
    );
  const installed = props.installed.get(module);
  if (installed === undefined)
    throw new ModuleRefused(
      `${recipeFile}: it grants ${grant}, and module ${module} is not installed${failureText(props, module)}: ${props.installCommand(module)} installs it (docs/plans/archive/host-pack-auto-install.md R5)`,
    );
  // A host pack whose latest install failed is not used as it stands, an earlier copy or not: its venv, bundle or
  // models may be what failed (R5, R7 there).
  if (isHostPack(installed.manifest) && props.installFailure(module) !== undefined)
    throw new ModuleRefused(
      `${recipeFile}: it grants ${grant}, and module ${module} is not ready${failureText(props, module)}: ${props.installCommand(module)} installs it again (docs/plans/archive/host-pack-auto-install.md R5)`,
    );
  if (installed.manifest.kind === 'ModelProvider')
    throw new ModuleRefused(
      `${recipeFile}: it grants ${grant}, and ${module} is a ModelProvider: a recipe uses one by naming its model (R29)`,
    );
  const offered = offeredTools(installed.manifest).find((t) => t.name === toolName);
  if (offered === undefined)
    throw new ModuleRefused(`${recipeFile}: it grants ${grant}, and module ${module} declares no tool ${toolName}`);
  // R34: a turn using the tool — two model calls at their bound, the tool's bound and the SDK's margin — fits the message
  // bound. A job command is never used in a turn: its timeoutMs is the job's own, up to 72 h (resource-scheduler R14),
  // and a call of it is refused (R16), so the rule does not apply to it.
  const isJob =
    installed.manifest.kind === 'TeamPack' &&
    installed.manifest.commands.some((c) => c.name === toolName && c.job !== undefined);
  if (!isJob && offered.timeoutMs + TURN_OVERHEAD_MS > recipe.messageTimeoutMs)
    throw new ModuleRefused(
      `${recipeFile}: it grants ${grant}, whose timeoutMs ${String(offered.timeoutMs)} + ${String(TURN_OVERHEAD_MS)} ms (two model calls and the SDK's margin) is over its messageTimeoutMs ${String(recipe.messageTimeoutMs)}: a turn using it would be stopped (R34)`,
    );
  if (
    installed.manifest.kind === 'CommandTool' &&
    installed.manifest.cost.model === 'external-unmetered' &&
    installed.manifest.cost.approved === undefined
  )
    throw new ModuleRefused(
      `${recipeFile}: it grants ${grant}, and command plugin ${module} has no owner's approval of its cost (cost.approved) in its manifest (R18c)`,
    );
  if (installed.manifest.cost.model === 'metered' && off === undefined)
    meteredRefusal(props, module, `${recipeFile}: it grants ${grant}, and module ${module}`);
  const wire = moduleToolWireName(module, toolName);
  const declaration =
    installed.manifest.kind === 'ToolModule'
      ? present(
          installed.manifest.tools.find((t) => t.name === toolName),
          `tool ${toolName} on module ${module} (offeredTools found it already)`,
        )
      : present(
          installed.manifest.commands.find((c) => c.name === toolName),
          `command ${toolName} on module ${module} (offeredTools found it already)`,
        );
  const tool: GrantedTool = {
    wire,
    module,
    tool: toolName,
    installed,
    classes: offered.classes,
    timeoutMs: offered.timeoutMs,
    description: offered.description,
    parameters: offered.parameters,
    kind: installed.manifest.kind === 'ToolModule' ? 'tool' : 'command',
    declaration,
  };
  return { wire, tool, grant: { module, command: toolName }, cloud: isCloudModule(installed.manifest) };
}

/** Every root the recipe or its team file names (R30), realpath'd and refused if R30 forbids it (helper of {@link checkLaunchModules}). */
async function resolveRoots(
  props: ModuleChecksProps,
  recipe: Recipe,
  teamRoots: readonly RootSpec[],
  recipeFile: string,
): Promise<AllowedRoot[]> {
  const roots: AllowedRoot[] = [];
  for (const spec of [...recipe.roots, ...teamRoots]) {
    if (roots.some((r) => r.name === spec.name))
      throw new ModuleRefused(`${recipeFile}: root ${spec.name} is named by both the recipe and its team file`);
    const host = await resolveRootPath(spec.path, props.home);
    // ASHA_HOME is realpath'd here too, as home is (the s2 review's R1-SECURITY-016): rootRefusal's contract
    // compares them with the realpath'd root, and a symlinked ASHA_HOME spelled differently from a root inside
    // it must not read as outside.
    const refusal = rootRefusal(
      { name: spec.name, path: host, mode: spec.mode },
      { home: await realpath(props.home), ashaHome: await realpath(props.ashaHome) },
    );
    if (refusal !== undefined)
      throw new ModuleRefused(`${recipeFile}: root ${spec.name} (${spec.path}) is refused: ${refusal}`);
    roots.push({ name: spec.name, host, mode: spec.mode });
  }
  return roots;
}

/**
 * R4: a granted pack command's environment must have the image the installer built — `asha-env-<pack>-<env>:<digest>`, the
 * digest over the pack's own lock and `checks/` — else the launch is refused naming the environment and the install
 * command. A `host` environment's check is its venv (R7), which the host executor's part of the plan adds.
 */
async function checkPackEnvImage(
  props: ModuleChecksProps,
  recipeFile: string,
  grant: string,
  tool: GrantedTool,
): Promise<void> {
  const manifest = tool.installed.manifest;
  if (manifest.kind !== 'TeamPack') return;
  const declared = manifest.commands.find((c) => c.name === tool.tool);
  const env = manifest.python.find((e) => e.id === declared?.env);
  if (env === undefined) return;
  if (env.mode === 'host') {
    // R7, R10: this home's bundle in the environment's venv at <models>/python-<12 hex of the lock's sha256>, present,
    // else the refusal.
    let lockSha256: string;
    try {
      lockSha256 = await installedLockSha256(tool.installed.dir, env.lock);
    } catch (error) {
      throw new ModuleRefused(
        `${recipeFile}: it grants ${grant}, and pack ${manifest.id}'s lock does not read: ${(error as Error).message}`,
      );
    }
    if (!(await props.hostBundlePresent(lockSha256, manifest.id, env.id)))
      throw new ModuleRefused(
        `${recipeFile}: it grants ${grant}, and environment ${env.id} of pack ${manifest.id} has no venv or no bundle for this home${failureText(props, manifest.id)}: ${props.installCommand(manifest.id)} builds them (docs/plans/archive/host-pack-auto-install.md R5, R10)`,
      );
    return;
  }
  // R6: the environment's declared limits must fit the colima VM's memory and CPUs, named with the refusal's values.
  const vm = await props.vmResources();
  // The parser fills a container environment's limits, its 1 GiB / 1 CPU default included (shared/modules.ts): one
  // missing here is a defect, said loudly, never a second copy of that default (the code review's R5-DESIGN-006).
  const limits = present(
    env.limits,
    `environment ${env.id} of pack ${manifest.id}'s limits (a container environment's)`,
  );
  if (limits.memoryGiB > vm.memoryGiB || limits.cpus > vm.cpus)
    throw new ModuleRefused(
      `${recipeFile}: it grants ${grant}, and environment ${env.id} of pack ${manifest.id} asks for ${String(limits.memoryGiB)} GiB and ${String(limits.cpus)} CPUs, over the colima VM's ${String(vm.memoryGiB)} GiB and ${String(vm.cpus)} CPUs (docs/plans/archive/nonneural-3d-modeler.md R6)`,
    );
  let digest: string;
  try {
    digest = await installedEnvDigest(tool.installed.dir, env.lock);
  } catch (error) {
    throw new ModuleRefused(
      `${recipeFile}: it grants ${grant}, and pack ${manifest.id}'s lock does not read: ${(error as Error).message}`,
    );
  }
  if (!(await props.imagePresent(envRepository(manifest.id, env.id), digest)))
    throw new ModuleRefused(
      `${recipeFile}: it grants ${grant}, and environment ${env.id} of pack ${manifest.id} has no built image${failureText(props, manifest.id)}: ${props.installCommand(manifest.id)} builds it (docs/plans/archive/nonneural-3d-modeler.md R4)`,
    );
}

/**
 * Why an optional module of the recipe is not set up, or undefined when it is (docs/plans/chat.md, "Capabilities"):
 * metered and not enabled, or a declared secret not stored. A module that is not installed, or a meter whose file does
 * not parse, is no setting a person leaves undone: the grant's own checks refuse the launch for those.
 */
async function notSetUp(props: ModuleChecksProps, module: string): Promise<string | undefined> {
  const installed = props.installed.get(module);
  if (installed === undefined) return undefined;
  if (installed.manifest.cost.model === 'metered' && props.meter(module) === 'disabled') return 'not enabled';
  const missing = await props.missingSecrets(module);
  return missing.length > 0 ? `its secret ${missing.join(', ')} is not set` : undefined;
}

/** A tool of a module that is off: offered with the words that it is off before the model asks, so it can say so. */
const offTool = (tool: GrantedTool, off: string): GrantedTool => ({
  ...tool,
  description: `OFF ON THIS SERVER: ${off} ${tool.description}`,
  off,
});

/** What the model is told of a module that is off and declares no words of its own. */
const OFF_WORDS =
  "This tool is disabled on this server: its provider is not set up. Tell the person it is disabled, and that the server's owner can turn it on from the application's page.";

/** The recipe's optional modules that are not set up, each with the words the model is told of it. */
async function optionalOff(props: ModuleChecksProps, recipe: Recipe): Promise<ReadonlyMap<string, string>> {
  const off = new Map<string, string>();
  for (const module of recipe.optionalModules ?? []) {
    if ((await notSetUp(props, module)) === undefined) continue;
    const manifest = props.installed.get(module)?.manifest;
    off.set(module, manifest?.kind === 'ToolModule' ? (manifest.capability?.offWords ?? OFF_WORDS) : OFF_WORDS);
  }
  return off;
}

/** A launch's grants (helper of {@link checkLaunchModules}): each resolved, an optional module that is off offered off. */
async function checkGrants(
  props: ModuleChecksProps,
  recipe: Recipe,
  recipeFile: string,
): Promise<{
  readonly tools: Map<string, GrantedTool>;
  readonly grants: ModuleGrant[];
  readonly acquire: Set<string>;
  readonly cloud: Set<string>;
}> {
  const tools = new Map<string, GrantedTool>();
  const grants: ModuleGrant[] = [];
  const acquire = new Set<string>();
  const cloud = new Set<string>();
  const off = await optionalOff(props, recipe);
  for (const grant of recipe.modules) {
    const offWords = off.get(present(grant.split('/')[0], `${grant}'s module`));
    const resolved = resolveGrant(props, recipe, recipeFile, grant, offWords);
    tools.set(resolved.wire, offWords === undefined ? resolved.tool : offTool(resolved.tool, offWords));
    grants.push(resolved.grant);
    // An off module's tool is offered and answered by the daemon alone: nothing of it is acquired, reached or metered.
    if (offWords !== undefined) continue;
    await checkPackEnvImage(props, recipeFile, grant, resolved.tool);
    // A team pack has no module container, network or proxy to acquire: each of its calls runs in its environment's
    // image on --network none, or on its host server (docs/plans/archive/nonneural-3d-modeler.md R4–R7; plugins.ts).
    if (resolved.tool.installed.manifest.kind !== 'TeamPack') acquire.add(resolved.tool.module);
    if (resolved.cloud) cloud.add(resolved.tool.module);
  }
  return { tools, grants, acquire, cloud };
}

/** Every check of a launch's modules (R9, R18b, R18c, R19, R25, R29, R30, R34). */
export async function checkLaunchModules(
  props: ModuleChecksProps,
  recipe: Recipe,
  recipeFile: string,
  teamRoots: readonly RootSpec[],
  keepsMemory: boolean,
  imageName: string,
): Promise<LaunchModules> {
  const { tools, grants, acquire, cloud } = await checkGrants(props, recipe, recipeFile);
  const chat =
    recipe.model !== null && recipe.model.includes('/')
      ? providerModel(props, recipe.model, 'chat', recipe, recipeFile)
      : undefined;
  const embedding =
    recipe.embeddingModel !== null && recipe.embeddingModel.includes('/')
      ? providerModel(props, recipe.embeddingModel, 'embedding', recipe, recipeFile)
      : undefined;
  for (const ref of [chat, embedding]) {
    if (ref === undefined) continue;
    acquire.add(ref.module);
    cloud.add(`${ref.module}/${ref.model.name}`);
  }
  const cloudGranted = cloud.size > 0;
  // R25: an image that keeps memory is never cloud-granted.
  if (keepsMemory && cloudGranted)
    throw new ModuleRefused(
      `${recipeFile}: its image ${imageName} keeps memory, and it is cloud-granted (${[...cloud].join(', ')}): memory never leaves the machine (R25)`,
    );
  const roots = await resolveRoots(props, recipe, teamRoots, recipeFile);
  const untrustedInput = [...tools.values()].some((t) => t.classes.includes('untrusted-input'));
  return {
    grants,
    tools,
    acquire: [...acquire],
    cloudGranted,
    cloud: [...cloud].sort(byCodeUnit),
    chat,
    embedding,
    roots,
    untrustedInput,
    off: [...new Set([...tools.values()].flatMap((t) => (t.off === undefined ? [] : [t.module])))].sort(byCodeUnit),
  };
}

/**
 * Whether a recipe is cloud-granted (R25), from the recipe and the installed manifests alone: for the other recipes
 * R25's shared-root comparison weighs against a launch (agents/index.ts). The launch itself takes its own answer from
 * {@link checkLaunchModules}' resolved grants — `cloudGranted`, which every launch-time R25 check reads — asking the
 * same two questions of the same manifests: a granted module that lists a host, or a provider's model named as the
 * recipe's `model` or `embeddingModel`.
 */
export function isCloudGrantedRecipe(
  recipe: Pick<Recipe, 'modules' | 'embeddingModel'> & { readonly model: string | null },
  installed: ReadonlyMap<string, InstalledModule>,
): boolean {
  const viaModule = recipe.modules.some((grant) => {
    const module = MODULE_GRANT.exec(grant)?.[1];
    const m = module === undefined ? undefined : installed.get(module);
    return m !== undefined && isCloudModule(m.manifest);
  });
  const viaModel = [recipe.model, recipe.embeddingModel].some((ref) => {
    if (ref === null || !PROVIDER_MODEL_REF.test(ref)) return false;
    const m = present(PROVIDER_MODEL_REF.exec(ref), `${ref} (just tested true against PROVIDER_MODEL_REF)`);
    const moduleId = present(m[1], `${ref}'s module name (capture group 1)`);
    return installed.get(moduleId)?.manifest.kind === 'ModelProvider';
  });
  return viaModule || viaModel;
}

/** One recipe that could be launched, for R25's shared-root comparison: its file, its kind, and its roots resolved. */
export interface ComparedRecipe {
  readonly file: string;
  readonly keepsMemory: boolean;
  readonly cloudGranted: boolean;
  readonly roots: readonly { readonly name: string; readonly host: string }[];
}

/** One root of `launched`'s and one of `other`'s that overlap, the first found, or undefined (helper of {@link sharedRootRefusal}). */
function overlappingRoots(
  launched: readonly { readonly name: string; readonly host: string }[],
  other: readonly { readonly name: string; readonly host: string }[],
):
  | {
      readonly a: { readonly name: string; readonly host: string };
      readonly b: { readonly name: string; readonly host: string };
    }
  | undefined {
  for (const a of launched) for (const b of other) if (rootsOverlap(a.host, b.host)) return { a, b };
  return undefined;
}

/**
 * R25's shared-root rule: the launched recipe (or team member) refused when a root it reaches is also reached by a
 * recipe of the other kind — one keeps memory, the other is cloud-granted — anywhere in recipes/ or teams/.
 */
export function sharedRootRefusal(launched: ComparedRecipe, others: readonly ComparedRecipe[]): string | undefined {
  if (!launched.keepsMemory && !launched.cloudGranted) return undefined;
  for (const other of others) {
    if (other.file === launched.file) continue;
    const otherKind = launched.keepsMemory ? other.cloudGranted : other.keepsMemory;
    if (!otherKind) continue;
    const overlap = overlappingRoots(launched.roots, other.roots);
    if (overlap !== undefined)
      return `root ${overlap.a.name} (${overlap.a.host}) is also reached by ${other.file} (root ${overlap.b.name}, ${overlap.b.host}), and one of the two keeps memory while the other is cloud-granted: memory never leaves the machine (R25)`;
  }
  return undefined;
}

/** Resolves a root for comparison: realpath when it exists, else the path as written (a recipe that cannot launch). */
export async function comparableRoot(path: string, home: string): Promise<string> {
  const absolute = path.startsWith('~/') ? join(home, path.slice(2)) : path;
  try {
    return await realpath(absolute);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // A root that does not exist: that recipe's own launch fails on it; for the comparison its path stands as written.
    if (code === 'ENOENT' || code === 'ENOTDIR') return resolve(absolute);
    throw error;
  }
}
