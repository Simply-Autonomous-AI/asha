// The checked-in definitions the daemon acts on. A recipe
// (recipes/<name>.json) is the whole specification of an agent: the one image
// it runs (images/<name>/ — its code and Dockerfile), the model it uses (a
// catalogue entry, catalogue/<id>.json — a pinned model), its system prompt,
// the tools it selects, the Markdown documents placed in its /workspace
// (documents.ts), and its bounds. A team (teams/<team>/team.json, teams.ts)
// names recipes in its own folder, launched together on one channel. Validated
// here, once, where they enter (PRINCIPLES §10); every schema is closed — an
// unknown key is an error, never ignored.

import { existsSync, readFileSync } from 'node:fs';
import { access, readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { present } from '../../shared/assert-present.js';

import { MODULE_ID_PATTERN } from '../../shared/modules.js';
import { byCodeUnit, byKey } from '../../shared/order.js';
import { hasInvisible, invisibleIn, visible } from '../../shared/visible.js';
import {
  AGENT_ASSETS,
  AGENT_CHAT_TIMEOUT_MS,
  LAUNCH_MAX_PER_CONVERSATION,
  LAUNCH_MAX_RECIPES,
  MAX_CONSULTS_PER_CALLEE_LIMIT,
  NAME_PATTERN,
  RECIPE_CHAT_TIMEOUT_MIN_MS,
  RECIPE_MAX_TOKENS_LIMIT,
  type AgentAsset,
  type LaunchGrant,
  answerSchemaProblem,
  type AnswerSchema,
} from '../../shared/protocol.js';
import type {
  CatalogRecipe,
  CatalogTeam,
  DefinitionProblem,
  DefinitionsResponse,
  FolderTask,
} from '../../shared/protocol.js';
import {
  DECIDE_TOOL_NAME,
  FILE_TOOL_NAMES,
  IMAGE_NAME_PATTERN,
  ImageManifestInvalid,
  TOOL_NAME_PATTERN,
  parseImageManifest,
  type ImageManifest,
} from '../../shared/tools.js';
import { parseDecisions, type Decision } from './decisions.js';
import type { PackRoot } from './packs.js';
import { loadLadder, type FoundEntry, type ModelLadder } from './ladders.js';
import { loadTeam, TeamDefinitionError, UnknownTeam, type Team } from './teams.js';
import { parseEngine, type Engine } from './engines.js';

export * from './tools.js';
export * from './documents.js';
export * from './teams.js';
export * from './decisions.js';
export * from './engines.js';
export type { ModelLadder } from './ladders.js';
export { ladderRungModels } from './ladders.js';

/** One file of a catalogue entry's Hugging Face revision: its path in the repository, its size and its sha256. */
export interface CatalogueFile {
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
}

interface CatalogueEntryBase {
  readonly id: string;
  readonly repo: string;
  /** Full Hugging Face commit sha. A branch name is never a pin. */
  readonly revision: string;
  /** The file in `files` that llama-server loads. */
  readonly weights: string;
  readonly files: readonly CatalogueFile[];
  /**
   * The licence of this exact repo and revision. `source` is the licence file
   * at the revision — or, where the publisher ships none, the model card that
   * declares it (the owner's decision, 2026-09-26), which is then in `files`,
   * pinned by sha256.
   */
  readonly license: { readonly id: string; readonly source: string; readonly verified: string };
}

/** A chat entry's output figure and where it comes from (docs/plans/archive/model-ladder.md R28, PRINCIPLES §12). */
interface ChatOutputFigure {
  /** The figure: `min(stated ?? serve.trainedContext, serve.contextSize - 1)`. */
  readonly tokens: number;
  /** The maximum output the model's card, configuration or GGUF states at the pinned revision; null when none does. */
  readonly stated: number | null;
  /** Where `stated` was read, or, when it is null, where it was looked for. */
  readonly source: string;
  /** The date it was read, YYYY-MM-DD. */
  readonly verified: string;
}

/** A model agents chat with. */
export interface ChatModelEntry extends CatalogueEntryBase {
  readonly kind: 'chat';
  readonly serve: {
    readonly contextSize: number;
    /**
     * The window the entry's GGUF states, its `<architecture>.context_length` (docs/plans/archive/coding-agent.md R1), with its
     * source and date in docs/architecture/models.md. `contextSize` is never above it, and below it only with a
     * `contextReason`. Every shipped chat entry records it (tests/unit/catalogue-window.test.ts).
     */
    readonly trainedContext?: number;
    readonly contextReason?: string;
    /**
     * The server's resident size at its peak, in GiB, as the recorded measurement bounds it
     * (docs/plans/archive/nonneural-3d-modeler.md R11; the worst case the memory probes recorded, models.md's table). A launch sums
     * the peaks it would hold resident against the machine's memory. Every chat entry records one (resource-scheduler R6).
     */
    readonly residentPeakGiB: number;
    /**
     * The slots its server keeps, each of `contextSize` (R261): requests answered at once, in place of the model server's
     * four, for a model whose four slots do not fit a machine's budget. Its `residentPeakGiB` is measured at this count.
     * Absent: four.
     */
    readonly slots?: number;
    /**
     * The model hears (docs/plans/archive/film-crew.md R35): its projector carries an audio encoder, so llama-server takes a
     * request's `input_audio` parts. Only `true`, and only beside `mmproj`; absent for a model that hears nothing,
     * whose requests carrying sound the gateway refuses `audio_unsupported` before the call.
     */
    readonly audio?: true;
    /**
     * Load flags passed to the entry's engine's server after the harness's own, as flag and value pairs
     * (docs/plans/archive/model-builds.md R12): only the closed list SERVE_ARGS admits, and only on an entry with an engine.
     */
    readonly args?: readonly string[];
    /** The entry's own wait for its server's health, in place of the model server's 120 s (R25). */
    readonly readyTimeoutMs?: number;
    /** The entry's own bound to a chat call's first chunk, in place of the gateway's CHAT_QUEUE_BOUND_MS (R25). */
    readonly firstChunkBoundMs?: number;
    /** The entry's own bound between a chat call's chunks, in place of the gateway's CHAT_IDLE_BOUND_MS (R25). */
    readonly idleBoundMs?: number;
    /**
     * The entry's output figure (docs/plans/archive/model-ladder.md R28): the most tokens one call on it may write, thinking
     * included, the smaller of the maximum output its source states (`stated`, or its `trainedContext` when none
     * states one) and its window less one. A launch of a laddered recipe naming no `maxTokens` gives its agent this
     * figure in place of DEFAULT_MAX_TOKENS; a fixed-model recipe never reads it.
     */
    readonly output?: ChatOutputFigure;
  };
  /**
   * The engine that serves the entry (docs/plans/archive/model-builds.md R2): an id of the harness's own `engines/`, checked
   * where the entry is loaded. Absent: the stock llama-server.
   */
  readonly engine?: string;
  /**
   * The multimodal projector, an optional path that MUST be one of the entry's `files` (docs/plans/archive/nonneural-3d-modeler.md
   * R9): pinned by size and sha256 like every file, verified by the model store, passed to llama-server as
   * `--mmproj` with `--image-max-tokens 512`.
   */
  readonly mmproj?: string;
  /** Sampling parameters merged into every chat request for this model. */
  readonly chat: Readonly<Record<string, unknown>>;
  /**
   * The text the model's chat template opens a tool call with (Qwen3: "<tool_call>\n"). A request
   * that requires a tool call sends the assistant turn already opened with it.
   */
  readonly toolCallStart: string;
  /**
   * `flat` when the model's chat template names each argument of a call in its own tag (Qwen3.5's
   * `<parameter=…>`): llama.cpp builds such a call's grammar from a root object's `properties` alone, so a tool whose
   * parameters are a root `anyOf` (a recipe's `answerSchema`) would admit no argument at all. The gateway then sends
   * those parameters as one flat object (`flatToolParameters`, docs/architecture/models.md). Absent: tools as written.
   */
  readonly toolParameters?: 'flat';
}

/** A model that turns text into vectors, for semantic search. */
export interface EmbeddingModelEntry extends CatalogueEntryBase {
  readonly kind: 'embedding';
  readonly serve: {
    readonly contextSize: number;
    readonly pooling: 'last' | 'mean' | 'cls';
    /**
     * The server's resident size at its peak, in GiB, as a chat entry's (resource-scheduler R6, Answered 14): the GiB
     * its start is admitted for; every embedding entry records one (that plan's step 3a).
     */
    readonly residentPeakGiB: number;
  };
  readonly embed: {
    /** Vector length the model returns; a response of any other length is rejected. */
    readonly dimensions: number;
    /** How a search query is written for this model, with `{text}` where the query goes. Documents are sent as they are. */
    readonly queryTemplate: string;
  };
}

/**
 * The decision model's adapter (docs/plans/archive/decider-tool.md R1): a LoRA adapter, a pointer head and its config, served
 * by the decider (src/daemon/decider/), never by llama-server. `base` names the `decider-base` entry it is trained on.
 */
export interface DeciderEntry extends CatalogueEntryBase {
  readonly kind: 'decider';
  readonly base: string;
}

/** The base model a decider adapter is loaded onto (R1), pinned as its adapter's own provenance names it. */
export interface DeciderBaseEntry extends CatalogueEntryBase {
  readonly kind: 'decider-base';
}

/**
 * A model a pack's `host` environment's server loads (docs/plans/archive/text-to-image.md R2; was `mesh`,
 * docs/plans/archive/nonneural-3d-modeler.md R14): safetensors weights served by that Python server, never by
 * llama-server. `serve.env` names that environment.
 */
export interface HostedModelEntry extends CatalogueEntryBase {
  readonly kind: 'hosted';
  readonly serve: { readonly env: string };
}

/**
 * A catalogue/<id>.json, one of five kinds (the `kind` field): a chat or embedding model llama-server serves, a
 * decider and its base, and a hosted model a pack's `host` environment serves.
 */
export type CatalogueEntry = ChatModelEntry | EmbeddingModelEntry | DeciderEntry | DeciderBaseEntry | HostedModelEntry;

/** A model llama-server serves: a chat or an embedding model. */
export type ServedEntry = ChatModelEntry | EmbeddingModelEntry;

/** A recipe's ladder as its launch resolved it (docs/plans/archive/model-ladder.md R2, R5): the rung chosen, 1-based, of `rungs`. */
export interface RecipeLadder {
  readonly id: string;
  readonly rung: number;
  readonly rungs: number;
  /** Named by `rung=` (R9). */
  readonly forced: boolean;
  /** The rung's entry's output figure, `serve.output.tokens` (R28); absent when its entry gives none. */
  readonly outputTokens?: number;
}

/**
 * A recipe as {@link parseRecipe} reads it (docs/plans/archive/model-ladder.md R2): at most one of `model` and `modelLadder`;
 * neither is a recipe that names no model, which only a scripted image's member may launch (the web repository's plan
 * stage-e2e.md, G3). Only a launch's resolution turns it into a {@link Recipe}, whose model is fixed.
 */
export interface ParsedRecipe extends RecipeFields {
  /** A catalogue id or a provider's `<module>/<name>`; null when the recipe names a ladder, or no model. */
  readonly model: string | null;
  /** The id of the ladder the recipe names; null when it names a model, or no model. */
  readonly modelLadder: string | null;
}

/**
 * A recipe as a launch holds it, and as every reader at a launch or after it takes it: one agent — its image, its
 * model and its bounds — the defaults applied, its model fixed (R2). A recipe that named a model resolves to itself with
 * `ladder: null`; one that named a ladder is given the launch's chosen rung.
 */
export interface Recipe extends RecipeFields {
  /**
   * Catalogue id (or a provider's `<module>/<name>`) of the model the agent's chat calls are served by: the recipe's
   * own, or its ladder's chosen rung; null for a recipe that names no model (a scripted member's, stage-e2e G3), whose
   * launch fetches and serves none and whose agent's chat calls are refused.
   */
  readonly model: string | null;
  /** The ladder the recipe named and the rung its launch chose; null for a recipe that named a model. */
  readonly ladder: RecipeLadder | null;
}

/**
 * What a log line, the channel's telemetry and an application's roster show as the model of an agent whose recipe names
 * none (stage-e2e G3): those fields are strings on the wire, and the website's validation and v0.2.9's both hold them
 * to it. Never a catalogue id (ids are lower-case words joined by `-`, `_` and `.`, and none is `none`), never looked
 * up: no model is fetched, served or agreed to for it.
 */
export const NO_MODEL = 'none';

/**
 * A recipe that names a model, or none, as the launch holds it (R2): itself with `ladder: null`. Throws for one that
 * names a ladder: only the launch's resolution may give it a model.
 */
export function fixedRecipe(parsed: ParsedRecipe): Recipe {
  const { model, modelLadder, ...fields } = parsed;
  if (modelLadder !== null)
    throw new Error(`fixedRecipe: recipe ${parsed.id} names model ladder ${modelLadder}, not a model`);
  return { ...fields, model, ladder: null };
}

/**
 * A recipe given its ladder's chosen rung (R5): `model` the rung's id, `ladder` the choice. A recipe naming no
 * `maxTokens` takes the rung's output figure (R28), where its entry gives one, in every place that would otherwise fall
 * back to DEFAULT_MAX_TOKENS: they all read the recipe's `maxTokens`.
 */
export function rungRecipe(parsed: ParsedRecipe, model: string, ladder: RecipeLadder): Recipe {
  const { modelLadder, model: none, ...fields } = parsed;
  if (modelLadder !== ladder.id || none !== null)
    throw new Error(`rungRecipe: recipe ${parsed.id} does not name model ladder ${ladder.id}`);
  const maxTokens = fields.maxTokens ?? ladder.outputTokens;
  return { ...fields, ...(maxTokens === undefined ? {} : { maxTokens }), model, ladder };
}

/** Every field of a recipe but its model (helper of {@link ParsedRecipe} and {@link Recipe}). */
interface RecipeFields {
  readonly id: string;
  /** The image (images/<name>/) the agent runs. Exactly one per recipe. */
  readonly image: string;
  /** What this agent does, in a sentence. Other agents see it when deciding whom to delegate to. */
  readonly description: string;
  /**
   * The agent's system prompt: its role text, which the SDK puts into its instructions on every turn
   * (docs/plans/archive/collaborating-agents.md R1). No image carries one; the welcome event hands it to the agent.
   */
  readonly prompt: string;
  /** Bound on launch → the agent connected to the channel. */
  readonly startupTimeoutMs: number;
  /** Bound on one delivery → its ack. An agent that exceeds it is stopped. */
  readonly messageTimeoutMs: number;
  /** Sampling overrides for this agent, merged over the model's catalogue `chat` ({} for none). */
  readonly chat: Readonly<Record<string, unknown>>;
  /** Catalogue id of an embedding model the agent may call (`/agent/v1/model/embed`); null when it has none. */
  readonly embeddingModel: string | null;
  /**
   * The tools the agent is offered after the channel tools, by name: common tools (the SDK's) and tools its
   * image declares ([] for none). Checked at launch, before any container starts (docs/plans/archive/agent-tools.md R1).
   */
  readonly tools: readonly string[];
  /**
   * Markdown documents (guidance, workflows) the harness places in the agent's /workspace at start, each at its
   * path relative to the recipe's folder ([] for none; docs/plans/archive/collaborating-agents.md R2). A full-text one
   * is also in the system prompt on every turn.
   */
  readonly documents: readonly RecipeDocument[];
  /**
   * What the agent keeps across sessions (docs/plans/archive/agent-persistence.md R1): any of "memory" and "workspace"; []
   * — the default, when absent — keeps nothing, so every lifecycle is as it was before persistence.
   */
  readonly persist: readonly AgentAsset[];
  /**
   * The module tools its agent may call, each `<module>/<tool>` — a ToolModule's tool or a command plugin's command
   * (docs/plans/archive/extension-modules.md R29): its one allow list. [] — the default, when absent — grants none.
   */
  readonly modules: readonly string[];
  /**
   * Modules of `modules` the recipe runs without when they are not set up (docs/plans/chat.md, "Capabilities"): a metered
   * one not enabled, or one missing a declared secret, is off at a launch, which goes on. Its tools are still offered, each
   * description saying it is off, and the daemon answers every call of them `capability_off` without reaching the module.
   * Absent — the default — none: such a module refuses the launch.
   */
  readonly optionalModules?: readonly string[];
  /** Host folders its command plugin calls may name, besides /channel (R30): [] — the default — names none. */
  readonly roots: readonly RootSpec[];
  /**
   * Its supervisor's restart intensity (docs/plans/archive/patterns-phase-3.md R10, R12): an agent that exits on its own while
   * online is restarted under its handle, at most `max` times in any `withinMs`. Absent — the default — never restarts.
   */
  readonly restart?: RestartPolicy;
  /**
   * The recipes its agent may launch onto its channel, and how many per conversation (docs/plans/archive/patterns-phase-3.md
   * R29): only in a team's folder, whose recipe files it names, each checked at the team's load. Absent — the default —
   * launches none.
   */
  readonly launch?: LaunchGrant;
  /**
   * Its call turns may consult other agents before answering (docs/plans/archive/patterns-phase-3.md R33, R34): a nested call,
   * at most one level deep. Absent — the default — a call turn answers or passes, as agent-calls R4 says.
   */
  readonly nestedCalls?: true;
  /**
   * Its consults name one member each (docs/plans/archive/nonneural-3d-modeler.md R15a): the consult tool its agent is offered takes
   * exactly one request, and a call naming more is refused to the model as a correction. Absent — the default —
   * consult asks one to ten agents in one call, as agent-calls R1 says.
   */
  readonly singleConsult?: true;
  /**
   * Its agent may hand its next unit to itself (docs/plans/archive/film-crew.md R3a): an internal message it addresses to its
   * own handle is posted, and delivered to it once it acks the delivery it posted it from. Absent — the default — a
   * message to oneself is refused, as it always was.
   */
  readonly selfDelivery?: true;
  /**
   * Its `messageTimeoutMs` bounds the time between its statuses, not the whole delivery (docs/plans/archive/coding-team.md R27,
   * the owner's record `coding-team-production-bounds` (b)): each status it posts in the conversation of a delivery it
   * holds restarts that delivery's bound, so a long run that keeps starting steps is never ended by the clock, and one
   * that starts nothing for `messageTimeoutMs` is. Absent — the default — the bound is on the whole delivery.
   */
  readonly progressBound?: true;
  /**
   * The shape of its `reply` (docs/plans/archive/image-generation.md R34): a JSON Schema its reply tool takes in place of `text`,
   * every field a string, so the model fills named fields and the SDK writes them as one `KEY: value` line each.
   * Absent: reply takes `text`, byte for byte as before.
   */
  readonly answerSchema?: AnswerSchema;
  /** Its recipe names `noPass: true` (docs/plans/archive/agent-calls.md R4 as amended 2026-10-31): its call turns offer no pass. */
  readonly noPass?: true;
  /**
   * Its agent may call the two dataset routes (docs/plans/archive/model-training-team.md R20): only `true`, and only for a recipe
   * whose image says `"scripted": true` ({@link checkDatasets}), so that no model is offered them. Absent — the default — none.
   */
  readonly datasets?: true;
  /**
   * The most tokens one of its agent's model calls may ask for (docs/plans/archive/nonneural-3d-modeler.md R26(e)): an integer
   * in 1..RECIPE_MAX_TOKENS_LIMIT, for a thinking model whose thinking comes before its answer. Absent — the default —
   * DEFAULT_MAX_TOKENS.
   */
  readonly maxTokens?: number;
  /**
   * The most times its agent may consult any one addressee in a conversation (the teams audit's PAT-0, debt D41): an
   * integer in 1..MAX_CONSULTS_PER_CALLEE_LIMIT, kept by the daemon — a consult past it is refused `consult_cap`, and
   * each gather names the addressees it may consult no more, which its SDK tells the model. Absent — the default — no
   * cap but the conversation's posts budget.
   */
  readonly maxConsultsPerCallee?: number;
  /**
   * The bound on one whole model call of its agent (docs/plans/archive/coding-agent.md R4): RECIPE_CHAT_TIMEOUT_MIN_MS to
   * AGENT_CHAT_TIMEOUT_MS, refused outside it at load. The welcome carries it and the agent's SDK takes it in place of
   * its own. Absent — the default — the SDK's own bound, AGENT_CHAT_TIMEOUT_MS in every image.
   */
  readonly chatTimeoutMs?: number;
  /**
   * A folder image's task bounds (docs/plans/archive/coding-agent.md R14): opencode's calls and session, the container's memory
   * and CPUs. Present exactly when its image says `"folder": true` and declares `loopTools`, checked at the launch
   * (`checkFolderTask`); absent — the default — for every other recipe.
   */
  readonly folderTask?: FolderTask;
  /**
   * A coding team member's session bounds (docs/plans/archive/coding-team.md R27, R34): coding-agent's `folderTask` keys and
   * ranges, opencode's calls and session per consult and the container's memory and CPUs (the lead's calls under the
   * owner's 2026-11-26 instruction, coding-team Answered 34, 35). Present exactly when its image says
   * `"workspace": true`, checked at the launch (`checkMemberTask`); absent — the default — for every other recipe.
   */
  readonly memberTask?: FolderTask;
  /**
   * The decisions its agent may ask the decision model through the `decide` tool (docs/plans/archive/decider-tool.md R10), by
   * name. Present exactly when `tools` names `decide`; absent — the default — for every other recipe.
   */
  readonly decisions?: Readonly<Record<string, Decision>>;
}

/**
 * The least `messageTimeoutMs` of a recipe selecting `decide` (R10): a call's 30,000 ms bound (R8) plus extension-modules
 * R34's 4,445,000 ms for the turn around a tool call (TURN_OVERHEAD_MS, src/daemon/modules/launch.ts: two model calls
 * at AGENT_CHAT_TIMEOUT_MS and the SDK's margin; 125,000 until film-crew decision 86 raised the call bound, 2026-11-18).
 */
const DECIDE_MIN_MESSAGE_TIMEOUT_MS = 4_475_000;

/** A recipe's `restart` (R10): at most `max` restarts begun in any `withinMs` ms. */
export interface RestartPolicy {
  /** 1 to RESTART_MAX. */
  readonly max: number;
  /** RESTART_WITHIN_MS_MIN to RESTART_WITHIN_MS_MAX. */
  readonly withinMs: number;
}

/** A recipe's `restart` bounds (R10). */
const RESTART_MAX = 5;
const RESTART_WITHIN_MS_MIN = 1_000;
const RESTART_WITHIN_MS_MAX = 3_600_000;

/** A folder a recipe or a team file names in `roots` (extension-modules R30): its name, its path, and its mode. */
export interface RootSpec {
  readonly name: string;
  /** Absolute, or under the home folder as `~/…`; resolved (realpath) at the launch. */
  readonly path: string;
  readonly mode: 'read' | 'read-write';
}

/** A grant in a recipe's `modules` (R29): `<module>/<tool>`, each part a wire name's part. */
export const MODULE_GRANT = /^([a-z][a-z0-9_]{0,31})\/([a-z][a-z0-9_]{0,31})$/;
/** A provider model's name in a recipe's `model` or `embeddingModel` (R20): `<module>/<name>`. */
export const PROVIDER_MODEL_REF = /^([a-z][a-z0-9_]{0,31})\/([a-z0-9][a-z0-9._-]{0,63})$/;

/** One document a recipe names: its path inside the recipe's folder, and whether it is full-text (R2). */
interface RecipeDocument {
  readonly path: string;
  readonly fullText: boolean;
}

/** An image the harness builds an agent from: images/<name>/ of the tree or of a pack, and its image.json. */
export interface ImageDefinition {
  readonly name: string;
  /** images/<name>/, holding the Dockerfile. */
  readonly dir: string;
  /** Docker repository the harness builds it in, `asha-image-<name>`; each build is tagged by its source digest (`imageTag`). */
  readonly repository: string;
  /** images/<name>/image.json: the tools the image implements (docs/plans/archive/agent-tools.md R1). */
  readonly manifest: ImageManifest;
}

/** A definition file is malformed. Names the file and the offending field. */
export class DefinitionError extends Error {
  constructor(
    readonly file: string,
    readonly problem: string,
  ) {
    super(`${file}: ${problem}`);
    this.name = 'DefinitionError';
  }
}

/** No images/<name>/Dockerfile. */
export class UnknownImage extends Error {
  constructor(readonly image: string) {
    super(`no image named "${image}" (no images/${image}/Dockerfile)`);
    this.name = 'UnknownImage';
  }
}

/** No recipes/<name>.json. */
export class UnknownRecipe extends Error {
  constructor(readonly recipe: string) {
    super(`no recipe named "${recipe}" (no recipes/${recipe}.json)`);
    this.name = 'UnknownRecipe';
  }
}

/** The recipe names documents but does not select all four file tools, so its agent could not read or edit them (R3). */
export class DocumentsNeedFileTools extends DefinitionError {
  constructor(
    file: string,
    readonly recipe: string,
    readonly missing: readonly string[],
  ) {
    super(
      file,
      `recipe ${recipe} names documents, so it must select the four file tools; it does not select ${missing.join(', ')}`,
    );
    this.name = 'DocumentsNeedFileTools';
  }
}

const ID = IMAGE_NAME_PATTERN;
const SHA1_HEX = /^[0-9a-f]{40}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
/**
 * A licence id, safe to show in a terminal and the portal (docs/plans/archive/licence-agreement.md R8): matches "apache-2.0"
 * and "LicenseRef-x.1+", not "MIT License", "-mit" or one of 65 characters.
 */
const LICENCE_ID = /^[A-Za-z0-9][A-Za-z0-9.+-]{0,63}$/;
const PICKLE = /\.(bin|pt|pth|pkl|ckpt)$/i;

function isName(value: string): boolean {
  return ID.test(value);
}

/** Whether `dir` is an image's folder: it holds a Dockerfile (`access` refused for any reason but a missing one is thrown). */
async function isImageFolder(dir: string): Promise<boolean> {
  try {
    await access(join(dir, 'Dockerfile'));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * Whether `dir` is an image's folder, for an included name: a name no folder can have (too long for the file system, or
 * below a plain file) is no image, as one with no folder is; any other failure of the file system is thrown.
 */
async function isIncludedFolder(dir: string): Promise<boolean> {
  try {
    return await isImageFolder(dir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOTDIR' || code === 'ENAMETOOLONG') return false;
    throw error;
  }
}

/** An image's manifest file, read: a missing one is refused naming it, as every image declares its tools there. */
function readImageJson(file: string): Promise<unknown> {
  return readJson(
    file,
    () => new ImageManifestInvalid(file, 'missing: every image declares its tools here ({"tools": []} for none)'),
  );
}

/** A recipe's `tools`: a list of names matching TOOL_NAME_PATTERN, each at most once (part of `parseRecipe`). */
function parseTools(o: Obj, file: string): string[] {
  const raw = o['tools'];
  if (!Array.isArray(raw) || !raw.every((t): t is string => typeof t === 'string' && TOOL_NAME_PATTERN.test(t))) {
    throw new DefinitionError(
      file,
      `tools must be a list of tool names matching ${String(TOOL_NAME_PATTERN)} ([] for none)`,
    );
  }
  const twice = raw.find((t, i) => raw.indexOf(t) !== i);
  if (twice !== undefined) throw new DefinitionError(file, `tools names "${twice}" twice`);
  return raw;
}

/**
 * `decide`'s companion fields (decider-tool R10): `decide` and `decisions` come together, and the decisions
 * themselves, parsed (part of `parseRecipe`).
 */
function parseRecipeDecisions(
  o: Obj,
  file: string,
  tools: readonly string[],
): { readonly decides: boolean; readonly decisions: Readonly<Record<string, Decision>> | undefined } {
  const decides = tools.includes(DECIDE_TOOL_NAME);
  if (decides && o['decisions'] === undefined)
    throw new DefinitionError(file, `tools names ${DECIDE_TOOL_NAME}, so decisions must declare what it may decide`);
  if (!decides && o['decisions'] !== undefined)
    throw new DefinitionError(file, `decisions is declared, so tools must name ${DECIDE_TOOL_NAME}`);
  const decisions =
    o['decisions'] === undefined
      ? undefined
      : parseDecisions(o['decisions'], (problem) => new DefinitionError(file, problem));
  return { decides, decisions };
}

/**
 * A recipe's `answerSchema` (docs/plans/archive/image-generation.md R34), or the problem: `{type: 'object', anyOf}`, each
 * variant an object whose every property is a string and whose every required name is a property, so what the model
 * fills can always be written as one line per field.
 */
function parseAnswerSchema(value: unknown, file: string): AnswerSchema {
  const problem = answerSchemaProblem(value);
  if (problem !== undefined) throw new DefinitionError(file, `answerSchema ${problem}`);
  return value as AnswerSchema;
}

/** `nestedCalls`, `singleConsult`, `selfDelivery`, `progressBound`, and `restart`+`persist` cannot clash (part of `parseRecipe`). */
function checkRecipeFlags(
  file: string,
  flags: {
    readonly nestedCalls: unknown;
    readonly singleConsult: unknown;
    readonly selfDelivery: unknown;
    readonly progressBound: unknown;
  },
  restart: RestartPolicy | undefined,
  persist: readonly AgentAsset[],
): void {
  // R33: only true; absent is the default, and false would be a second way to say it. The same for each flag
  // (selfDelivery: docs/plans/archive/film-crew.md R3a).
  for (const [name, value] of Object.entries(flags))
    if (value !== undefined && value !== true)
      throw new DefinitionError(file, `${name} must be true when given, not ${JSON.stringify(value)}`);
  // A persisted agent's re-sends are agent-persistence R9's: the two never meet (patterns-phase-3 R10).
  if (restart !== undefined && persist.length > 0)
    throw new DefinitionError(
      file,
      "restart cannot be named beside persist: a persisted agent's deliveries are re-sent from its saved record (agent-persistence R9), never by a restart",
    );
}

/** The flags a recipe names, each kept only when true (checked by {@link checkRecipeFlags}). */
function recipeFlags(
  o: Obj,
): Partial<Record<'nestedCalls' | 'singleConsult' | 'selfDelivery' | 'progressBound', true>> {
  const names = ['nestedCalls', 'singleConsult', 'selfDelivery', 'progressBound'] as const;
  return Object.fromEntries(names.filter((name) => o[name] === true).map((name) => [name, true]));
}

/** decider-tool R10: a turn calling `decide` has room for the call's 30,000 ms bound (part of `parseRecipe`). */
function checkMessageTimeout(file: string, decides: boolean, messageTimeoutMs: number): void {
  if (decides && messageTimeoutMs < DECIDE_MIN_MESSAGE_TIMEOUT_MS) {
    throw new DefinitionError(
      file,
      `messageTimeoutMs ${String(messageTimeoutMs)} is under ${String(DECIDE_MIN_MESSAGE_TIMEOUT_MS)}: a recipe selecting ${DECIDE_TOOL_NAME} needs its 30,000 ms call bound plus 4,445,000 ms for the turn around it`,
    );
  }
}

/** A recipe's optional assets, parsed and checked against each other (part of `parseRecipe`). */
function recipeAssets(
  o: Obj,
  file: string,
  id: string,
  tools: readonly string[],
): {
  documents: RecipeDocument[];
  persist: AgentAsset[];
  restart: RestartPolicy | undefined;
  launch: LaunchGrant | undefined;
  granted: { datasets?: true };
} {
  const documents = o['documents'] === undefined ? [] : recipeDocuments(o['documents'], file);
  const missing = FILE_TOOL_NAMES.filter((t) => !tools.includes(t));
  if (documents.length > 0 && missing.length > 0) throw new DocumentsNeedFileTools(file, id, missing);
  const persist = o['persist'] === undefined ? [] : persistList(o['persist'], file);
  const restart = o['restart'] === undefined ? undefined : restartPolicy(o['restart'], file);
  const launch = o['launch'] === undefined ? undefined : launchGrant(o['launch'], file);
  if (o['noPass'] !== undefined && o['noPass'] !== true)
    throw new DefinitionError(file, `noPass must be true when given, not ${JSON.stringify(o['noPass'])}`);
  if (o['datasets'] !== undefined && o['datasets'] !== true)
    throw new DefinitionError(file, `datasets must be true when given, not ${JSON.stringify(o['datasets'])}`);
  return { documents, persist, restart, launch, granted: o['datasets'] === true ? { datasets: true } : {} };
}

/**
 * A recipe file's contents, checked field by field and its defaults applied; throws DefinitionError naming `file`
 * and the field at the first unknown, missing or malformed field. Only the file's own rules are checked here: that
 * its id equals its file name, and that a recipe launched alone names no `launch`, are {@link Definitions.recipe}'s.
 */
export function parseRecipe(raw: unknown, file: string): ParsedRecipe {
  const o = closedObject(
    raw,
    file,
    '',
    [
      'id',
      'image',
      'description',
      'prompt',
      'model',
      'modelLadder',
      'startupTimeoutMs',
      'messageTimeoutMs',
      'chat',
      'embeddingModel',
      'tools',
      'documents',
      'persist',
      'modules',
      'optionalModules',
      'roots',
      'restart',
      'launch',
      'nestedCalls',
      'singleConsult',
      'selfDelivery',
      'progressBound',
      'answerSchema',
      'noPass',
      'datasets',
      'maxTokens',
      'maxConsultsPerCallee',
      'chatTimeoutMs',
      'folderTask',
      'memberTask',
      'decisions',
    ],
    [
      'model',
      'modelLadder',
      'embeddingModel',
      'documents',
      'persist',
      'modules',
      'optionalModules',
      'roots',
      'restart',
      'launch',
      'nestedCalls',
      'singleConsult',
      'selfDelivery',
      'progressBound',
      'answerSchema',
      'noPass',
      'datasets',
      'maxTokens',
      'maxConsultsPerCallee',
      'chatTimeoutMs',
      'folderTask',
      'memberTask',
      'decisions',
    ],
  );
  const tools = parseTools(o, file);
  const id = matching(o, file, 'id', ID);
  const { documents, persist, restart, launch, granted } = recipeAssets(o, file, id, tools);
  checkRecipeFlags(
    file,
    {
      nestedCalls: o['nestedCalls'],
      singleConsult: o['singleConsult'],
      selfDelivery: o['selfDelivery'],
      progressBound: o['progressBound'],
    },
    restart,
    persist,
  );
  const { decides, decisions } = parseRecipeDecisions(o, file, tools);
  const messageTimeoutMs = positiveInt(o, file, 'messageTimeoutMs');
  checkMessageTimeout(file, decides, messageTimeoutMs);
  const maxTokens = recipeMaxTokens(o['maxTokens'], file);
  const maxConsultsPerCallee = recipeConsultCap(o['maxConsultsPerCallee'], file);
  const chatTimeoutMs = recipeChatTimeout(o['chatTimeoutMs'], file);
  const { folderTask, memberTask } = recipeTasks(o, file, messageTimeoutMs);
  return {
    id,
    image: matching(o, file, 'image', ID),
    description: str(o, file, 'description'),
    prompt: str(o, file, 'prompt'),
    ...recipeModel(o, file),
    startupTimeoutMs: positiveInt(o, file, 'startupTimeoutMs'),
    messageTimeoutMs,
    chat: chatSettings(o, file),
    embeddingModel: o['embeddingModel'] === undefined ? null : modelRef(o, file, 'embeddingModel'),
    tools,
    documents,
    persist,
    modules: o['modules'] === undefined ? [] : moduleGrants(o['modules'], file),
    ...optionalModules(o['optionalModules'], o['modules'], file),
    roots: o['roots'] === undefined ? [] : parseRoots(o['roots'], (problem) => new DefinitionError(file, problem)),
    ...(restart === undefined ? {} : { restart }),
    ...(launch === undefined ? {} : { launch }),
    ...recipeFlags(o),
    ...(o['answerSchema'] === undefined ? {} : { answerSchema: parseAnswerSchema(o['answerSchema'], file) }),
    ...(o['noPass'] === true ? { noPass: true as const } : {}),
    ...granted,
    ...(maxTokens === undefined ? {} : { maxTokens }),
    ...(maxConsultsPerCallee === undefined ? {} : { maxConsultsPerCallee }),
    ...(chatTimeoutMs === undefined ? {} : { chatTimeoutMs }),
    ...(folderTask === undefined ? {} : { folderTask }),
    ...(memberTask === undefined ? {} : { memberTask }),
    ...(decisions === undefined ? {} : { decisions }),
  };
}

/**
 * A recipe's `model` or `modelLadder` (model-ladder R2): at most one of the two. Neither is a recipe that names no
 * model (the web repository's plan stage-e2e.md, G3): its launch is refused unless its image is scripted (agents'
 * `prepareMember`), which the image's file, not the recipe's, says.
 */
function recipeModel(o: Obj, file: string): { model: string | null; modelLadder: string | null } {
  const hasModel = o['model'] !== undefined;
  const hasLadder = o['modelLadder'] !== undefined;
  if (hasModel && hasLadder) throw new DefinitionError(file, 'names both model and modelLadder');
  if (hasModel) return { model: modelRef(o, file, 'model'), modelLadder: null };
  return { model: null, modelLadder: hasLadder ? matching(o, file, 'modelLadder', ID) : null };
}

/** A recipe's `maxTokens` (R26(e)): absent, or an integer in 1..RECIPE_MAX_TOKENS_LIMIT — refused outside it, never clamped. */
function recipeMaxTokens(raw: unknown, file: string): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw <= 0 || raw > RECIPE_MAX_TOKENS_LIMIT)
    throw new DefinitionError(
      file,
      `maxTokens must be an integer in 1..${String(RECIPE_MAX_TOKENS_LIMIT)} when given, not ${JSON.stringify(raw)}`,
    );
  return raw;
}

/** A recipe's `maxConsultsPerCallee` (PAT-0): absent, or an integer in 1..MAX_CONSULTS_PER_CALLEE_LIMIT — refused outside it, never clamped. */
function recipeConsultCap(raw: unknown, file: string): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw <= 0 || raw > MAX_CONSULTS_PER_CALLEE_LIMIT)
    throw new DefinitionError(
      file,
      `maxConsultsPerCallee must be an integer in 1..${String(MAX_CONSULTS_PER_CALLEE_LIMIT)} when given, not ${JSON.stringify(raw)}`,
    );
  return raw;
}

/**
 * A recipe's `chatTimeoutMs` (docs/plans/archive/coding-agent.md R4): absent, or an integer in
 * RECIPE_CHAT_TIMEOUT_MIN_MS..AGENT_CHAT_TIMEOUT_MS — refused outside it naming the field, never clamped.
 */
function recipeChatTimeout(raw: unknown, file: string): number | undefined {
  if (raw === undefined) return undefined;
  if (
    typeof raw !== 'number' ||
    !Number.isInteger(raw) ||
    raw < RECIPE_CHAT_TIMEOUT_MIN_MS ||
    raw > AGENT_CHAT_TIMEOUT_MS
  )
    throw new DefinitionError(
      file,
      `chatTimeoutMs must be an integer in ${String(RECIPE_CHAT_TIMEOUT_MIN_MS)}..${String(AGENT_CHAT_TIMEOUT_MS)} when given, not ${JSON.stringify(raw)}`,
    );
  return raw;
}

/**
 * A recipe's `launch` (patterns-phase-3 R29): the closed object {"recipes": [1–3 distinct recipe ids], "maxPerConversation":
 * 1–3}. Its ids' files are checked where the folder is known: the team's load (`loadTeam`).
 */
function launchGrant(raw: unknown, file: string): LaunchGrant {
  const rule = `launch must be {"recipes": [<1–${String(LAUNCH_MAX_RECIPES)} distinct recipe ids>], "maxPerConversation": <1–${String(LAUNCH_MAX_PER_CONVERSATION)}>}`;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new DefinitionError(file, rule);
  const o = raw as Record<string, unknown>;
  const keys = Object.keys(o);
  if (keys.length !== 2 || !keys.includes('recipes') || !keys.includes('maxPerConversation'))
    throw new DefinitionError(file, rule);
  const { recipes, maxPerConversation } = o;
  if (
    !Array.isArray(recipes) ||
    recipes.length < 1 ||
    recipes.length > LAUNCH_MAX_RECIPES ||
    !recipes.every((r) => typeof r === 'string' && ID.test(r)) ||
    new Set(recipes).size !== recipes.length
  ) {
    throw new DefinitionError(file, rule);
  }
  if (
    typeof maxPerConversation !== 'number' ||
    !Number.isInteger(maxPerConversation) ||
    maxPerConversation < 1 ||
    maxPerConversation > LAUNCH_MAX_PER_CONVERSATION
  )
    throw new DefinitionError(file, rule);
  return { recipes: recipes as string[], maxPerConversation };
}

/** A recipe's `restart` (R10): the closed object {"max": 1–5, "withinMs": 1,000–3,600,000}, each a whole number. */
function restartPolicy(raw: unknown, file: string): RestartPolicy {
  const rule = `restart must be {"max": <1–${String(RESTART_MAX)}>, "withinMs": <${String(RESTART_WITHIN_MS_MIN)}–${String(RESTART_WITHIN_MS_MAX)}>}, each a whole number`;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new DefinitionError(file, rule);
  const o = raw as Record<string, unknown>;
  const keys = Object.keys(o);
  if (keys.length !== 2 || !keys.includes('max') || !keys.includes('withinMs')) throw new DefinitionError(file, rule);
  const { max, withinMs } = o;
  const whole = (v: unknown, min: number, most: number): v is number =>
    typeof v === 'number' && Number.isInteger(v) && v >= min && v <= most;
  if (!whole(max, 1, RESTART_MAX) || !whole(withinMs, RESTART_WITHIN_MS_MIN, RESTART_WITHIN_MS_MAX))
    throw new DefinitionError(file, rule);
  return { max, withinMs };
}

/** A catalogue id, or a provider model as `<module>/<name>` (extension-modules R20). */
function modelRef(o: Obj, file: string, key: string): string {
  const v = str(o, file, key);
  if (!ID.test(v) && !PROVIDER_MODEL_REF.test(v))
    throw new DefinitionError(
      file,
      `${key} "${v}" is neither a catalogue id (${String(ID)}) nor a provider model, <module>/<name>`,
    );
  return v;
}

/** A recipe's `modules` (R29): a list of `<module>/<tool>`, each at most once. */
function moduleGrants(raw: unknown, file: string): string[] {
  if (!Array.isArray(raw) || !raw.every((g): g is string => typeof g === 'string' && MODULE_GRANT.test(g)))
    throw new DefinitionError(
      file,
      `modules must be a list of <module>/<tool> grants, each matching ${String(MODULE_GRANT)}`,
    );
  const twice = raw.find((g, i) => raw.indexOf(g) !== i);
  if (twice !== undefined) throw new DefinitionError(file, `modules names "${twice}" twice`);
  return raw;
}

/**
 * A recipe's `optionalModules` (docs/plans/chat.md, "Capabilities"): a list of module ids, each at most once, each the
 * module of a grant in its `modules`. Absent: nothing, so a recipe without it reads as before.
 */
function optionalModules(
  raw: unknown,
  grants: unknown,
  file: string,
): { readonly optionalModules?: readonly string[] } {
  if (raw === undefined) return {};
  if (!Array.isArray(raw) || !raw.every((m): m is string => typeof m === 'string' && MODULE_ID_PATTERN.test(m)))
    throw new DefinitionError(
      file,
      `optionalModules must be a list of module ids, each matching ${String(MODULE_ID_PATTERN)}`,
    );
  const twice = raw.find((m, i) => raw.indexOf(m) !== i);
  if (twice !== undefined) throw new DefinitionError(file, `optionalModules names "${twice}" twice`);
  const granted = Array.isArray(grants) ? grants.map((g) => String(g).split('/')[0]) : [];
  const ungranted = raw.find((m) => !granted.includes(m));
  if (ungranted !== undefined)
    throw new DefinitionError(file, `optionalModules names "${ungranted}", which no grant of its modules names`);
  return { optionalModules: raw };
}

/** `roots` (R30), in a recipe or a team file: a list of {name, path, mode}, names unique; the folders are checked at the launch. */
export function parseRoots(raw: unknown, fail: (problem: string) => Error): RootSpec[] {
  if (!Array.isArray(raw)) throw fail('roots must be a list of {"name", "path", "mode"}');
  const seen = new Set<string>();
  return raw.map((r: unknown, i) => {
    if (typeof r !== 'object' || r === null || Array.isArray(r))
      throw fail(`roots[${String(i)}] must be an object {"name", "path", "mode"}`);
    const o = r as Record<string, unknown>;
    for (const key of Object.keys(o))
      if (!['name', 'path', 'mode'].includes(key)) throw fail(`unknown field roots[${String(i)}].${key}`);
    const { name, path, mode } = o;
    if (typeof name !== 'string' || !NAME_PATTERN.test(name))
      throw fail(`roots[${String(i)}].name must match ${String(NAME_PATTERN)}`);
    if (seen.has(name)) throw fail(`roots names "${name}" twice`);
    seen.add(name);
    if (typeof path !== 'string' || !(path.startsWith('/') || path.startsWith('~/')) || path.includes('\0'))
      throw fail(`roots[${String(i)}].path must be an absolute path, or one under the home folder as ~/…`);
    if (mode !== 'read' && mode !== 'read-write') throw fail(`roots[${String(i)}].mode must be "read" or "read-write"`);
    return { name, path, mode };
  });
}

/** A recipe's `persist`: a list naming each of "memory" and "workspace" at most once (R1). */
function persistList(raw: unknown, file: string): AgentAsset[] {
  const allowed = 'it names any of "memory" and "workspace"';
  if (!Array.isArray(raw))
    throw new DefinitionError(file, `persist must be a list naming any of "memory" and "workspace"`);
  const seen: AgentAsset[] = [];
  for (const value of raw) {
    if (!(AGENT_ASSETS as readonly unknown[]).includes(value))
      throw new DefinitionError(
        file,
        `persist names ${JSON.stringify(value)}, which a recipe cannot persist: ${allowed}`,
      );
    if (seen.includes(value as AgentAsset))
      throw new DefinitionError(file, `persist names ${JSON.stringify(value)} twice`);
    seen.push(value as AgentAsset);
  }
  return seen;
}

/** What {@link checkPersistence} checks: the recipe, its file, its image, and whether it is launched alone. */
export interface CheckPersistenceProps {
  readonly recipe: Recipe;
  readonly recipeFile: string;
  readonly image: ImageDefinition;
  /** Launched alone, not as a team member: its saved state is then named by its recipe id (R2). */
  readonly solo: boolean;
}

/**
 * A recipe's `persist` checked against its image before any container starts (R1, R12, R16): "memory" only on an
 * image whose image.json declares `"keepsMemory": true`, `"eraseUser": true` (its promise of the per-user erase
 * mode) and a `stateSchema`; and a recipe launched alone that persists anything must have an id that is a channel
 * name, because its saved state is named by it (R2) and a reset names it with `name=` (R5). Throws DefinitionError
 * naming the recipe file and the image.
 */
export function checkPersistence(props: CheckPersistenceProps): void {
  const { recipe, recipeFile, image } = props;
  if (recipe.persist.length === 0) return;
  if (props.solo && !NAME_PATTERN.test(recipe.id)) {
    throw new DefinitionError(
      recipeFile,
      `persists state, and a recipe launched alone names its saved state by its id, which must match ${String(NAME_PATTERN)}`,
    );
  }
  if (!recipe.persist.includes('memory')) return;
  const manifest = `images/${image.name}/image.json`;
  if (!image.manifest.keepsMemory)
    throw new DefinitionError(
      recipeFile,
      `persists "memory", but its image "${image.name}" does not declare "keepsMemory": true in ${manifest}`,
    );
  if (!image.manifest.eraseUser)
    throw new DefinitionError(
      recipeFile,
      `persists "memory", but its image "${image.name}" does not declare "eraseUser": true in ${manifest} (the per-user erase mode, R16)`,
    );
  if (image.manifest.stateSchema === null)
    throw new DefinitionError(
      recipeFile,
      `persists "memory", but its image "${image.name}" does not declare a "stateSchema" in ${manifest}`,
    );
}

/**
 * The agent's own waits around one opencode session (R14): the copy-in request's 630,000 (COPY_IN_BOUND_MS and
 * 30,000), the clone's 120,000, the record step's 240,000, the copy-out request's 870,000 (COPY_OUT_BOUND_MS and
 * 30,000), two kills of 10,000 each and the models request's 10,000. A folder task's messageTimeoutMs is at least
 * opencodeBoundMs plus this.
 */
export const FOLDER_TASK_FIXED_MS = 1_890_000;

/** R14's ranges: a whole number, or for `cpus` any number, from `min` to `max`. */
const FOLDER_TASK_RANGES = [
  { key: 'callLimit', min: 1, max: 1000, whole: true },
  { key: 'opencodeBoundMs', min: 60_000, max: 14_400_000, whole: true },
  { key: 'memoryGiB', min: 2, max: 8, whole: true },
  { key: 'cpus', min: 1, max: 4, whole: false },
] as const;

/**
 * A coding team member's own waits around one opencode session (docs/plans/archive/coding-team.md R27, R34): two kills of 10,000
 * ms each and 10,000 ms to take and answer its file. A member task's messageTimeoutMs is at least opencodeBoundMs plus
 * this.
 */
export const MEMBER_TASK_FIXED_MS = 30_000;

/** One task key's rule: its name, the fixed waits its messageTimeoutMs covers, and what they are, cited. */
interface TaskKey {
  readonly key: 'folderTask' | 'memberTask';
  readonly fixedMs: number;
  readonly waits: string;
}

const FOLDER_TASK_KEY: TaskKey = {
  key: 'folderTask',
  fixedMs: FOLDER_TASK_FIXED_MS,
  waits: "the agent's own waits around one opencode session (docs/plans/archive/coding-agent.md R14)",
};
const MEMBER_TASK_KEY: TaskKey = {
  key: 'memberTask',
  fixedMs: MEMBER_TASK_FIXED_MS,
  waits:
    "the member's two kills of 10,000 ms and 10,000 ms to take and answer its file (docs/plans/archive/coding-team.md R27, R34)",
};

/**
 * A recipe's `folderTask` (coding-agent R14) and `memberTask` (coding-team R34): at most one of the two, each exactly
 * its four keys in R14's ranges, and messageTimeoutMs at least its opencodeBoundMs and its fixed waits.
 */
function recipeTasks(
  o: Obj,
  file: string,
  messageTimeoutMs: number,
): { readonly folderTask?: FolderTask; readonly memberTask?: FolderTask } {
  if (o['folderTask'] !== undefined && o['memberTask'] !== undefined)
    throw new DefinitionError(
      file,
      "names both folderTask and memberTask: a folder task is the single coding agent's, a member task a coding team member's (docs/plans/archive/coding-team.md R34)",
    );
  if (o['folderTask'] !== undefined)
    return { folderTask: recipeTask(o['folderTask'], file, messageTimeoutMs, FOLDER_TASK_KEY) };
  if (o['memberTask'] !== undefined)
    return { memberTask: recipeTask(o['memberTask'], file, messageTimeoutMs, MEMBER_TASK_KEY) };
  return {};
}

/** One task key (R14, R34): exactly its four keys, each in its range, and messageTimeoutMs at least the sum. */
function recipeTask(raw: unknown, file: string, messageTimeoutMs: number, rule: TaskKey): FolderTask {
  const { key: name } = rule;
  const keys = FOLDER_TASK_RANGES.map((r) => r.key as string);
  if (
    typeof raw !== 'object' ||
    raw === null ||
    Array.isArray(raw) ||
    Object.keys(raw).length !== keys.length ||
    !keys.every((k) => k in raw)
  )
    throw new DefinitionError(file, `${name} must be exactly {callLimit, opencodeBoundMs, memoryGiB, cpus}`);
  const o = raw as Record<string, unknown>;
  for (const { key, min, max, whole } of FOLDER_TASK_RANGES) {
    const value = o[key];
    const ok =
      typeof value === 'number' &&
      Number.isFinite(value) &&
      (!whole || Number.isInteger(value)) &&
      value >= min &&
      value <= max;
    if (!ok)
      throw new DefinitionError(
        file,
        `${name}.${key} must be ${whole ? 'a whole number' : 'a number'} in ${String(min)}..${String(max)}, not ${JSON.stringify(value)}`,
      );
  }
  const task = o as unknown as FolderTask;
  if (messageTimeoutMs < task.opencodeBoundMs + rule.fixedMs)
    throw new DefinitionError(
      file,
      `messageTimeoutMs ${String(messageTimeoutMs)} is under ${name}.opencodeBoundMs ${String(task.opencodeBoundMs)} + ${String(rule.fixedMs)}, ${rule.waits}`,
    );
  return {
    callLimit: task.callLimit,
    opencodeBoundMs: task.opencodeBoundMs,
    memoryGiB: task.memoryGiB,
    cpus: task.cpus,
  };
}

/**
 * docs/plans/archive/coding-agent.md R14: `folderTask` is for a recipe whose image says `"folder": true` and declares
 * `loopTools`, and required in one; coding-team's director, a folder image with no loop tools, carries none. Checked
 * against its image before any container starts; throws DefinitionError naming the recipe file.
 */
export function checkFolderTask(props: {
  readonly recipe: Pick<RecipeFields, 'folderTask'>;
  readonly recipeFile: string;
  readonly image: Pick<ImageDefinition, 'name' | 'manifest'>;
}): void {
  const { recipe, recipeFile, image } = props;
  const loopFolder = image.manifest.folder === true && image.manifest.loopTools !== undefined;
  if (recipe.folderTask !== undefined && !loopFolder)
    throw new DefinitionError(
      recipeFile,
      `folderTask is only for a recipe whose image says "folder": true and declares loopTools; image "${image.name}" does not (docs/plans/archive/coding-agent.md R14)`,
    );
  if (recipe.folderTask === undefined && loopFolder)
    throw new DefinitionError(
      recipeFile,
      `names no folderTask: its image "${image.name}" says "folder": true and declares loopTools (docs/plans/archive/coding-agent.md R14)`,
    );
}

/**
 * docs/plans/archive/coding-team.md R11, R34: a recipe whose image says `"workspace": true` runs only as a member of a team
 * that declares `workspace` (`inWorkspaceTeam`: false for a recipe launched alone, by a team with none, or by a
 * member's launch grant), and carries `memberTask`; `memberTask` is for such a recipe alone. Checked against its image
 * before any container starts, after {@link checkFolderTask}, which refuses `folderTask` on such an image; throws
 * DefinitionError naming the recipe file.
 */
export function checkMemberTask(props: {
  readonly recipe: Pick<RecipeFields, 'memberTask'>;
  readonly recipeFile: string;
  readonly image: Pick<ImageDefinition, 'name' | 'manifest'>;
  readonly inWorkspaceTeam: boolean;
}): void {
  const { recipe, recipeFile, image, inWorkspaceTeam } = props;
  if (image.manifest.workspace !== true) {
    if (recipe.memberTask !== undefined)
      throw new DefinitionError(
        recipeFile,
        `memberTask is only for a recipe whose image says "workspace": true; image "${image.name}" does not (docs/plans/archive/coding-team.md R34)`,
      );
    return;
  }
  if (!inWorkspaceTeam)
    throw new DefinitionError(
      recipeFile,
      `its image "${image.name}" says "workspace": true, so it runs only as a member of a team that declares workspace, and this launch is not one (docs/plans/archive/coding-team.md R11)`,
    );
  if (recipe.memberTask === undefined)
    throw new DefinitionError(
      recipeFile,
      `names no memberTask: its image "${image.name}" says "workspace": true (docs/plans/archive/coding-team.md R34)`,
    );
}

/**
 * docs/plans/archive/model-training-team.md R20: `datasets: true` grants the two dataset routes to a scripted member alone, so a
 * recipe names it only when its image says `"scripted": true`. Checked against its image before any container starts;
 * throws DefinitionError naming the recipe file and the image.
 */
export function checkDatasets(props: {
  readonly recipe: Pick<RecipeFields, 'datasets'>;
  readonly recipeFile: string;
  readonly image: Pick<ImageDefinition, 'name'> & { readonly manifest: Pick<ImageDefinition['manifest'], 'scripted'> };
}): void {
  const { recipe, recipeFile, image } = props;
  if (recipe.datasets === true && image.manifest.scripted !== true)
    throw new DefinitionError(
      recipeFile,
      `datasets is only for a recipe whose image says "scripted": true; image "${image.name}" does not: no model is offered the dataset routes (docs/plans/archive/model-training-team.md R20)`,
    );
}

/**
 * coding-agent R14, coding-team R34: a folder or member task's memoryGiB and cpus fit the colima VM, as a pack
 * environment's limits do (modules/launch.ts).
 */
export function checkFolderTaskFits(props: {
  readonly recipe: Pick<RecipeFields, 'folderTask' | 'memberTask'>;
  readonly recipeFile: string;
  readonly vm: { readonly memoryGiB: number; readonly cpus: number };
}): void {
  const { recipe, recipeFile, vm } = props;
  const [key, task, cite] =
    recipe.memberTask === undefined
      ? (['folderTask', recipe.folderTask, 'docs/plans/archive/coding-agent.md R14'] as const)
      : (['memberTask', recipe.memberTask, 'docs/plans/archive/coding-team.md R34'] as const);
  if (task === undefined) return;
  if (task.memoryGiB > vm.memoryGiB || task.cpus > vm.cpus)
    throw new DefinitionError(
      recipeFile,
      `${key} asks for memoryGiB ${String(task.memoryGiB)} and cpus ${String(task.cpus)}, over the colima VM's ${String(vm.memoryGiB)} GiB and ${String(vm.cpus)} CPUs (${cite})`,
    );
}

/**
 * docs/plans/archive/coding-agent.md R4, as amended 2026-11-26 for the owner's record `model-ladder-call-timeout`, (a): a
 * recipe whose image declares `loopTools` runs the image's own agent loop, whose model calls are bounded by silence and
 * the output figure and by no clock on the whole call, so it names no `chatTimeoutMs`; one that does is refused rather
 * than read past, nothing being left to read the value (PRINCIPLES §9).
 * Checked against its image before any container starts; throws DefinitionError naming the recipe file and the field.
 */
export function checkChatTimeout(props: {
  readonly recipe: Pick<RecipeFields, 'chatTimeoutMs'>;
  readonly recipeFile: string;
  readonly image: Pick<ImageDefinition, 'name' | 'manifest'>;
}): void {
  const { recipe, recipeFile, image } = props;
  if (image.manifest.loopTools === undefined || recipe.chatTimeoutMs === undefined) return;
  throw new DefinitionError(
    recipeFile,
    `names chatTimeoutMs ${String(recipe.chatTimeoutMs)}, but its image "${image.name}" declares loopTools, whose own loop's model calls are bounded by silence and the output figure, never by a clock on the whole call (docs/plans/archive/coding-agent.md R4)`,
  );
}

/**
 * A document's path: relative, inside the recipe's folder, each part a plain name that starts with a letter or
 * digit (so no `..`, no hidden file, no absolute path), ending in `.md`, at most 100 bytes (a tar entry's name,
 * as the documents reach the container).
 */
const DOCUMENT_PATH = /^([A-Za-z0-9][A-Za-z0-9._-]*\/)*[A-Za-z0-9][A-Za-z0-9._-]*\.md$/;
const DOCUMENT_PATH_MAX_BYTES = 100;

function recipeDocuments(raw: unknown, file: string): RecipeDocument[] {
  if (!Array.isArray(raw))
    throw new DefinitionError(file, 'documents must be a list of {"path", "fullText"} (omit it for none)');
  const documents = raw.map((d, i) => {
    const o = closedObject(d, file, `documents[${String(i)}].`, ['path', 'fullText']);
    const path = str(o, file, 'path', `documents[${String(i)}].`);
    if (!DOCUMENT_PATH.test(path) || Buffer.byteLength(path) > DOCUMENT_PATH_MAX_BYTES) {
      throw new DefinitionError(
        file,
        `documents[${String(i)}].path "${path}" must be a relative path to a .md file inside the recipe's folder, each part a name starting with a letter or digit, at most ${String(DOCUMENT_PATH_MAX_BYTES)} bytes`,
      );
    }
    if (typeof o['fullText'] !== 'boolean')
      throw new DefinitionError(file, `documents[${String(i)}].fullText must be true or false`);
    return { path, fullText: o['fullText'] };
  });
  const twice = documents.find((d, i) => documents.findIndex((e) => e.path === d.path) !== i);
  if (twice !== undefined) throw new DefinitionError(file, `documents names "${twice.path}" twice`);
  return documents;
}

/** The catalogue's kinds: models llama-server serves, and the decision model's two (docs/plans/archive/decider-tool.md R1). */
const CATALOGUE_KINDS = ['chat', 'embedding', 'decider', 'decider-base', 'hosted'] as const;

/** Each kind's own keys, beside the ones every entry has. */
const KIND_KEYS: Readonly<Record<(typeof CATALOGUE_KINDS)[number], readonly string[]>> = {
  chat: ['serve', 'chat', 'toolCallStart', 'mmproj', 'toolParameters', 'engine'],
  embedding: ['serve', 'embed'],
  decider: ['base'],
  'decider-base': [],
  hosted: ['serve'],
};

/**
 * A catalogue entry's contents, checked against its kind's keys and rules (the pin, the files and their hashes, the
 * licence); throws DefinitionError naming `file` and the field at the first problem.
 */
export function parseCatalogueEntry(raw: unknown, file: string): CatalogueEntry {
  const kind = (raw as { kind?: unknown } | null)?.kind;
  if (!(CATALOGUE_KINDS as readonly unknown[]).includes(kind))
    throw new DefinitionError(file, 'kind must be "chat", "embedding", "decider", "decider-base" or "hosted"');
  const known = kind as (typeof CATALOGUE_KINDS)[number];
  const o = closedObject(
    raw,
    file,
    '',
    ['kind', 'id', 'repo', 'revision', 'weights', 'files', 'license', ...KIND_KEYS[known]],
    // R9: a projector is optional; only a chat entry that declares one serves images. So are toolParameters and an
    // engine (docs/plans/archive/model-builds.md R2).
    KIND_KEYS[known].includes('mmproj') ? ['mmproj', 'toolParameters', 'engine'] : [],
  );
  const filesRaw = o['files'];
  if (!Array.isArray(filesRaw) || filesRaw.length === 0) {
    throw new DefinitionError(file, 'files must be a non-empty array');
  }
  const files = filesRaw.map((f, i) => {
    const fo = closedObject(f, file, `files[${String(i)}].`, ['path', 'size', 'sha256']);
    const path = str(fo, file, 'path', `files[${String(i)}].`);
    if (path.startsWith('/') || path.split('/').includes('..') || path.startsWith('.')) {
      throw new DefinitionError(file, `files[${String(i)}].path "${path}" must be a relative path inside the repo`);
    }
    if (PICKLE.test(path)) {
      throw new DefinitionError(
        file,
        `files[${String(i)}].path "${path}" is a pickle format; only GGUF or safetensors weights are allowed`,
      );
    }
    return {
      path,
      size: positiveInt(fo, file, 'size', `files[${String(i)}].`),
      sha256: matching(fo, file, 'sha256', SHA256_HEX, `files[${String(i)}].`),
    };
  });
  const paths = new Set(files.map((f) => f.path));
  if (paths.size !== files.length) throw new DefinitionError(file, 'files contains a duplicate path');
  const weights = str(o, file, 'weights');
  if (!paths.has(weights)) throw new DefinitionError(file, `weights "${weights}" is not listed in files`);

  const lo = closedObject(o['license'], file, 'license.', ['id', 'source', 'verified']);
  const id = matching(o, file, 'id', ID);
  const repo = str(o, file, 'repo');
  const revision = matching(o, file, 'revision', SHA1_HEX);
  const base = {
    id,
    repo,
    revision,
    weights,
    files,
    license: {
      id: licenceId(lo, file),
      source: licenceSource(lo, file, { repo, revision, paths }),
      verified: matching(lo, file, 'verified', DATE, 'license.'),
    },
  };
  if (known === 'decider') return { ...base, kind: known, base: matching(o, file, 'base', ID) };
  if (known === 'decider-base') return { ...base, kind: known };
  if (known === 'hosted') {
    const so = closedObject(o['serve'], file, 'serve.', ['env']);
    return { ...base, kind: known, serve: { env: matching(so, file, 'env', ID, 'serve.') } };
  }
  if (known === 'chat') return chatEntry(o, file, base, paths);
  const so = closedObject(
    o['serve'],
    file,
    'serve.',
    ['contextSize', 'pooling', 'residentPeakGiB'],
    ['residentPeakGiB'],
  );
  const peak = residentPeak(so, file);
  const pooling = so['pooling'];
  if (pooling !== 'last' && pooling !== 'mean' && pooling !== 'cls')
    throw new DefinitionError(file, 'serve.pooling must be "last", "mean" or "cls"');
  const eo = closedObject(o['embed'], file, 'embed.', ['dimensions', 'queryTemplate']);
  const queryTemplate = str(eo, file, 'queryTemplate', 'embed.');
  if (!queryTemplate.includes('{text}')) throw new DefinitionError(file, 'embed.queryTemplate must contain {text}');
  return {
    ...base,
    kind: known,
    serve: {
      contextSize: positiveInt(so, file, 'contextSize', 'serve.'),
      pooling,
      residentPeakGiB: peak,
    },
    embed: { dimensions: positiveInt(eo, file, 'dimensions', 'embed.'), queryTemplate },
  };
}

/** `license.id` (licence-agreement R8): LICENCE_ID, its value shown with every invisible character escaped. */
function licenceId(lo: Obj, file: string): string {
  const id = str(lo, file, 'id', 'license.');
  if (!LICENCE_ID.test(id))
    throw new DefinitionError(file, `license.id "${visible(id)}" does not match ${String(LICENCE_ID)}`);
  return id;
}

/** The licence files a `license.source` may name, its fingerprint the sha256 `files` pins for it (licence-agreement R1). */
const LICENCE_FILES: readonly string[] = ['LICENSE', 'LICENSE.md'];
/** The model card a `license.source` names where the publisher ships no licence file: its fingerprint the revision (R1). */
export const MODEL_CARD = 'README.md';

/**
 * `license.source` (licence-agreement R8): an `https:` URL with no control, invisible or direction-changing character,
 * since the portal links it and the terminal prints it; and (R1) the model's own repository at its pinned revision,
 * `https://huggingface.co/<repo>/blob/<revision>/` followed by a licence file `files` pins or the model card, so the
 * link a user is shown is the document whose fingerprint they agree to (the step-2 code review's R1-DESIGN-001). Checked
 * here, where every entry is parsed — the definitions, a module's install and the catalogue guards — so an entry with
 * no fingerprint is refused where it is loaded, naming its file (R1-DESIGN-002).
 */
function licenceSource(
  lo: Obj,
  file: string,
  entry: { readonly repo: string; readonly revision: string; readonly paths: ReadonlySet<string> },
): string {
  const source = str(lo, file, 'source', 'license.');
  if (hasInvisible(source))
    throw new DefinitionError(
      file,
      `license.source holds a control, invisible or direction-changing character (${invisibleIn(source).join(', ')})`,
    );
  if (!URL.canParse(source) || new URL(source).protocol !== 'https:')
    throw new DefinitionError(file, `license.source "${source}" is not an https: URL`);
  const at = `https://huggingface.co/${entry.repo}/blob/${entry.revision}/`;
  const named = source.startsWith(at) ? source.slice(at.length) : undefined;
  if (named === undefined || (named !== MODEL_CARD && !LICENCE_FILES.includes(named)))
    throw new DefinitionError(
      file,
      `license.source "${source}" is not ${visible(at)} followed by ${LICENCE_FILES.join(', ')} or ${MODEL_CARD}: a licence is read from the model's own repository at its pinned revision (docs/plans/archive/licence-agreement.md R1)`,
    );
  if (named !== MODEL_CARD && !entry.paths.has(named))
    throw new DefinitionError(
      file,
      `license.source names ${named}, which files does not pin, so the licence has no fingerprint (docs/plans/archive/licence-agreement.md R1)`,
    );
  return source;
}

/**
 * A chat entry's `serve.audio` (docs/plans/archive/film-crew.md R35): absent, or `true` beside an `mmproj`, since llama-server
 * hears through the multimodal projector; anything else a DefinitionError naming the rule.
 */
function serveAudio(raw: unknown, mmproj: string | undefined, file: string): true | undefined {
  if (raw === undefined) return undefined;
  if (raw !== true)
    throw new DefinitionError(
      file,
      'serve.audio must be true; a model that hears nothing names no serve.audio (docs/plans/archive/film-crew.md R35)',
    );
  if (mmproj === undefined)
    throw new DefinitionError(
      file,
      'serve.audio needs mmproj: llama-server hears through the multimodal projector (docs/plans/archive/film-crew.md R35)',
    );
  return raw;
}

/**
 * docs/plans/archive/coding-agent.md R1: an entry is served at most at the window its GGUF states, and below it only for a
 * stated reason — a measurement, a need, or the owner's record that set the smaller value (part of `chatEntry`).
 */
function checkTrainedContext(
  file: string,
  contextSize: number,
  trainedContext: number | undefined,
  contextReason: string | undefined,
): void {
  if (trainedContext === undefined) return;
  if (contextSize > trainedContext)
    throw new DefinitionError(
      file,
      `serve.contextSize ${String(contextSize)} is over serve.trainedContext ${String(trainedContext)}, the window its GGUF states (docs/plans/archive/coding-agent.md R1)`,
    );
  if (contextSize < trainedContext && contextReason === undefined)
    throw new DefinitionError(
      file,
      `serve.contextSize ${String(contextSize)} is below serve.trainedContext ${String(trainedContext)} and gives no serve.contextReason (docs/plans/archive/coding-agent.md R1)`,
    );
}

/**
 * An engine id as an entry names one (docs/plans/archive/model-builds.md R1): "llama-cpp-1.0.0" matches, "Llama" does not
 * (https://regex101.com/?regex=%5E%5Ba-z0-9%5D%5Ba-z0-9._-%5D%7B0%2C63%7D%24&testString=llama-cpp-1.0.0%0ALlama).
 */
const ENGINE_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/**
 * A whole number from 1 to 8,192, written as the server reads it: "2048" matches, "0" and "02" do not
 * (https://regex101.com/?regex=%5E%5B1-9%5D%5Cd*%24&testString=2048%0A0%0A02).
 */
const WHOLE_NUMBER = /^[1-9]\d*$/;
/** The largest batch a `--batch-size` or `--ubatch-size` may name (R12). */
const BATCH_MAX = 8192;

/**
 * An `--override-tensor` value R12 admits: tensors kept on the CPU, "per_layer_token_embd.weight=CPU" matches,
 * "x=GPU" does not (https://regex101.com/?regex=%5E%5BA-Za-z0-9_.*%5D%2B%3DCPU%24&testString=per_layer_token_embd.weight%3DCPU%0Ax%3DGPU).
 */
const OVERRIDE_TENSOR = /^[A-Za-z0-9_.*]+=CPU$/;

/**
 * The load-time flags a chat entry's `serve.args` may pass its engine's server (docs/plans/archive/model-builds.md R12), each
 * with the test its value must pass and the words that name its values. Nothing else: the harness owns every other
 * flag, its listen address and its key among them.
 */
const SERVE_ARGS: Readonly<Record<string, { readonly ok: (value: string) => boolean; readonly values: string }>> = {
  '--load-mode': { ok: (v) => ['auto', 'none', 'mmap', 'dio'].includes(v), values: 'auto, none, mmap or dio' },
  '--lazy-mode': { ok: (v) => ['on', 'auto', 'off'].includes(v), values: 'on, auto or off' },
  '--flash-attn': { ok: (v) => ['on', 'off', 'auto'].includes(v), values: 'on, off or auto' },
  '--batch-size': { ok: batchSize, values: `a whole number from 1 to ${String(BATCH_MAX)}` },
  '--ubatch-size': { ok: batchSize, values: `a whole number from 1 to ${String(BATCH_MAX)}` },
  '--override-tensor': { ok: (v) => OVERRIDE_TENSOR.test(v), values: `a value matching ${String(OVERRIDE_TENSOR)}` },
};

/** A batch size R12 admits: a whole number from 1 to 8,192. */
function batchSize(value: string): boolean {
  return WHOLE_NUMBER.test(value) && Number(value) <= BATCH_MAX;
}

/**
 * A chat entry's `serve.args` (docs/plans/archive/model-builds.md R12): flag and value pairs, each flag one of SERVE_ARGS
 * with a value in its set, none twice, and only on an entry with an engine. Throws naming the flag.
 */
function serveArgs(raw: unknown, engine: string | undefined, file: string): readonly string[] {
  if (engine === undefined)
    throw new DefinitionError(
      file,
      "serve.args needs engine: only an engine's server is given load flags (docs/plans/archive/model-builds.md R12)",
    );
  if (!Array.isArray(raw) || raw.length % 2 !== 0 || !raw.every((a): a is string => typeof a === 'string'))
    throw new DefinitionError(file, 'serve.args must be a list of flag and value pairs, each a string');
  const args: readonly string[] = raw;
  const flags = args.filter((_, i) => i % 2 === 0);
  flags.forEach((flag, i) => {
    const rule = Object.hasOwn(SERVE_ARGS, flag) ? SERVE_ARGS[flag] : undefined;
    if (rule === undefined)
      throw new DefinitionError(
        file,
        `serve.args names ${flag}, which is not one of ${Object.keys(SERVE_ARGS).join(', ')} (docs/plans/archive/model-builds.md R12)`,
      );
    const value = present(args[i * 2 + 1], "the flag's value");
    if (!rule.ok(value))
      throw new DefinitionError(file, `serve.args gives ${flag} the value "${value}"; it takes ${rule.values} (R12)`);
    if (flags.indexOf(flag) !== i) throw new DefinitionError(file, `serve.args gives ${flag} twice (R12)`);
  });
  return args;
}

/**
 * A chat entry's engine and its `serve.args` (docs/plans/archive/model-builds.md R2, R12, R14), each as a field to spread (`{}` when absent): the engine an id by R1's
 * pattern, whose file the definitions check where the entry is loaded (its peak, required of every chat entry, R6); and args
 * only beside one.
 */
function entryEngine(
  o: Obj,
  so: Obj,
  file: string,
): { readonly engine: { readonly engine?: string }; readonly args: { readonly args?: readonly string[] } } {
  const engine = o['engine'] === undefined ? undefined : matching(o, file, 'engine', ENGINE_ID);
  const args = so['args'] === undefined ? undefined : serveArgs(so['args'], engine, file);
  return { engine: engine === undefined ? {} : { engine }, args: args === undefined ? {} : { args } };
}

/** The least and the most a chat entry's own start bound may be, in ms (docs/plans/archive/model-builds.md R25). */
const READY_TIMEOUT_MIN_MS = 120_000;
const READY_TIMEOUT_MAX_MS = 1_800_000;
/**
 * The least and the most a chat entry's own first-chunk and idle bounds may be, in ms (R25). The most is
 * model-ladder R25's ceiling, 2,220,000: nothing on the agent's path cuts a call before its own timeout, on headers or
 * on silence (evals/probes/model-ladder-2026-11-26/opencode-waits/), and DeepSeek's first answer can take 17 minutes
 * (the owner, record model-ladder-gemma-too-slow, answer d). Until 2026-11-26 it was 280,000, under a 300,000 ms cut
 * that probe found does not exist; the lead's call applying the owner's answer, which the owner may overrule.
 */
const CHAT_BOUND_MIN_MS = 1_000;
const CHAT_BOUND_MAX_MS = 2_220_000;

/**
 * A chat entry's own serving bounds (docs/plans/archive/model-builds.md R25), each optional: `readyTimeoutMs` from 120,000 to
 * 1,800,000, `firstChunkBoundMs` and `idleBoundMs` each from 1,000 to 2,220,000, all whole numbers. Throws naming the
 * field.
 */
function entryBounds(
  so: Obj,
  file: string,
): { readonly readyTimeoutMs?: number; readonly firstChunkBoundMs?: number; readonly idleBoundMs?: number } {
  const bound = (key: string, min: number, max: number): { readonly [k: string]: number } => {
    const v = so[key];
    if (v === undefined) return {};
    if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max)
      throw new DefinitionError(
        file,
        `serve.${key} must be a whole number of ms from ${min.toLocaleString('en-US')} to ${max.toLocaleString('en-US')} (docs/plans/archive/model-builds.md R25)`,
      );
    return { [key]: v };
  };
  return {
    ...bound('readyTimeoutMs', READY_TIMEOUT_MIN_MS, READY_TIMEOUT_MAX_MS),
    ...bound('firstChunkBoundMs', CHAT_BOUND_MIN_MS, CHAT_BOUND_MAX_MS),
    ...bound('idleBoundMs', CHAT_BOUND_MIN_MS, CHAT_BOUND_MAX_MS),
  };
}

/**
 * A chat entry's `serve.output` (docs/plans/archive/model-ladder.md R28): `{tokens, stated, source, verified}`, `tokens` the
 * smaller of `stated` (or `serve.trainedContext` when it is null) and the window less one, and nothing else. Throws
 * naming the field.
 */
function outputFigure(
  raw: unknown,
  file: string,
  contextSize: number,
  trainedContext: number | undefined,
): ChatOutputFigure {
  const oo = closedObject(raw, file, 'serve.output.', ['tokens', 'stated', 'source', 'verified']);
  const tokens = positiveInt(oo, file, 'tokens', 'serve.output.');
  const stated = oo['stated'] === null ? null : positiveInt(oo, file, 'stated', 'serve.output.');
  const source = str(oo, file, 'source', 'serve.output.');
  const verified = matching(oo, file, 'verified', DATE, 'serve.output.');
  if (tokens >= contextSize)
    throw new DefinitionError(
      file,
      `serve.output.tokens ${String(tokens)} is not below serve.contextSize ${String(contextSize)}, which must hold the prompt as well (docs/plans/archive/model-ladder.md R28)`,
    );
  if (stated === null && trainedContext === undefined)
    throw new DefinitionError(
      file,
      'serve.output.stated is null and the entry gives no serve.trainedContext to take in its place (docs/plans/archive/model-ladder.md R28)',
    );
  const limit = stated ?? (trainedContext as number);
  const expected = Math.min(limit, contextSize - 1);
  if (tokens !== expected)
    throw new DefinitionError(
      file,
      `serve.output.tokens ${String(tokens)} is not ${String(expected)}, the smaller of ${stated === null ? 'serve.trainedContext' : 'serve.output.stated'} ${String(limit)} and serve.contextSize less one (docs/plans/archive/model-ladder.md R28)`,
    );
  return { tokens, stated, source, verified };
}

/** A served entry's `serve.residentPeakGiB` (nonneural-3d-modeler R11, resource-scheduler R6): a positive number of GiB. */
function residentPeak(so: Obj, file: string): number {
  const peak = so['residentPeakGiB'];
  if (peak === undefined)
    throw new DefinitionError(
      file,
      'serve.residentPeakGiB is missing: every chat and embedding entry records its measured peak (docs/plans/archive/resource-scheduler.md R6)',
    );
  if (typeof peak !== 'number' || !Number.isFinite(peak) || peak <= 0)
    throw new DefinitionError(file, 'serve.residentPeakGiB must be a positive number of GiB');
  return peak;
}

/** A chat entry (R9): its serve, sampling, tool-call start, and its optional projector, validated against `files`. */
function chatEntry(
  o: Obj,
  file: string,
  base: {
    readonly id: string;
    readonly repo: string;
    readonly revision: string;
    readonly weights: string;
    readonly files: readonly { path: string; size: number; sha256: string }[];
    readonly license: { readonly id: string; readonly source: string; readonly verified: string };
  },
  paths: ReadonlySet<string>,
): ChatModelEntry {
  const optionalServe = [
    'trainedContext',
    'contextReason',
    'residentPeakGiB',
    'audio',
    'args',
    'readyTimeoutMs',
    'firstChunkBoundMs',
    'idleBoundMs',
    'output',
    'slots',
  ];
  const so = closedObject(o['serve'], file, 'serve.', ['contextSize', ...optionalServe], optionalServe);
  const contextSize = positiveInt(so, file, 'contextSize', 'serve.');
  const trainedContext =
    so['trainedContext'] === undefined ? undefined : positiveInt(so, file, 'trainedContext', 'serve.');
  const peak = residentPeak(so, file);
  const { engine, args } = entryEngine(o, so, file);
  const bounds = entryBounds(so, file);
  // R9: a projector asks for an 8,192 context (the reviewer's 12 previews beside its text), so any other size
  // must say why.
  const mmproj = o['mmproj'] === undefined ? undefined : str(o, file, 'mmproj');
  if (mmproj !== undefined && !paths.has(mmproj))
    throw new DefinitionError(file, `mmproj "${mmproj}" is not listed in files`);
  const contextReason = so['contextReason'] === undefined ? undefined : str(so, file, 'contextReason', 'serve.');
  if (mmproj !== undefined && contextSize !== 8192 && contextReason === undefined)
    throw new DefinitionError(
      file,
      `serve.contextSize ${String(contextSize)} with mmproj must be 8,192 or carry serve.contextReason (docs/plans/archive/nonneural-3d-modeler.md R9)`,
    );
  checkTrainedContext(file, contextSize, trainedContext, contextReason);
  const output = so['output'] === undefined ? undefined : outputFigure(so['output'], file, contextSize, trainedContext);
  const audio = serveAudio(so['audio'], mmproj, file);
  const slots = servedSlots(so['slots'], file);
  return {
    ...base,
    kind: 'chat',
    serve: {
      contextSize,
      ...(trainedContext === undefined ? {} : { trainedContext }),
      ...(contextReason === undefined ? {} : { contextReason }),
      residentPeakGiB: peak,
      ...(audio === undefined ? {} : { audio }),
      ...args,
      ...bounds,
      ...(output === undefined ? {} : { output }),
      ...slots,
    },
    ...engine,
    chat: chatSettings(o, file),
    toolCallStart: str(o, file, 'toolCallStart'),
    ...(mmproj === undefined ? {} : { mmproj }),
    ...(o['toolParameters'] === undefined ? {} : { toolParameters: flatOnly(o['toolParameters'], file) }),
  };
}

/**
 * The slots a chat model's server keeps when its entry names none (D17), and so the most an entry may name: an entry may
 * only lower it (R261). The model server reads it from here, so that the two cannot part.
 */
export const CHAT_SLOTS = 4;

/** A chat entry's `serve.slots`, when it names one: a whole number from 1 to the model server's four (R261). */
function servedSlots(value: unknown, file: string): { readonly slots?: number } {
  if (value === undefined) return {};
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > CHAT_SLOTS)
    throw new DefinitionError(
      file,
      `serve.slots must be a whole number of slots from 1 to ${String(CHAT_SLOTS)} (R261)`,
    );
  return { slots: value };
}

/**
 * Per-request fields that change llama-server's prompt caching or slot choice (llama.cpp at the pinned
 * 7fe450e19, read 2026-09-28): `cache_prompt` and `n_cache_reuse` (tools/server/server-schema.cpp lines 31
 * and 67), `id_slot` (server-context.cpp line 4323, a request's own slot) and `message_delimiters` (line 4305,
 * where the prompt cache checkpoints). The server's cache arguments are the harness's (docs/plans/archive/prompt-prefix.md
 * R9), so no definition may set these per request.
 */
const CACHING_FIELDS = ['cache_prompt', 'n_cache_reuse', 'id_slot', 'message_delimiters'] as const;

/**
 * The request fields the harness sets, which a `chat` block may not (the code review's R5-DESIGN-003): every field
 * `chatRequestBody` writes — `model`, `messages`, `max_tokens`, `tools`, `tool_choice`, `stream`, `stream_options`,
 * `return_progress` — and llama-server's other names for the generation bound, `n_predict` and
 * `max_completion_tokens`: aliases of one field there, and a body's `n_predict` overwrites `max_tokens` (llama.cpp at
 * `7fe450e19`, `tools/server/server-schema.cpp` and `server-common.cpp`, read 2026-11-03), so a `chat.n_predict`
 * would lift the recipe's `maxTokens` bound.
 */
const HARNESS_FIELDS = [
  'model',
  'messages',
  'max_tokens',
  'n_predict',
  'max_completion_tokens',
  'tools',
  'tool_choice',
  'stream',
  'stream_options',
  'return_progress',
] as const;

/** A chat entry's `toolParameters`: `flat` is its one value. */
function flatOnly(value: unknown, file: string): 'flat' {
  if (value !== 'flat') throw new DefinitionError(file, 'toolParameters must be "flat" when present');
  return value;
}

/** A `chat` block: sampling settings merged into chat requests. The harness owns the request's own fields. */
function chatSettings(o: Obj, file: string): Record<string, unknown> {
  const chat = o['chat'];
  if (typeof chat !== 'object' || chat === null || Array.isArray(chat)) {
    throw new DefinitionError(file, 'chat must be an object');
  }
  for (const reserved of HARNESS_FIELDS) {
    if (reserved in chat) throw new DefinitionError(file, `chat.${reserved} is set by the harness, not the definition`);
  }
  for (const caching of CACHING_FIELDS) {
    if (caching in chat)
      throw new DefinitionError(
        file,
        `chat.${caching} changes the model server's prompt caching or slot choice, which the harness sets, not the definition`,
      );
  }
  return chat as Record<string, unknown>;
}

/**
 * The engines of the checkout or installation at `root` (docs/plans/archive/model-builds.md R1, R3, R4): every
 * `engines/<id>.json`, each parsed with its record read from the root; a root with no engines/ has none.
 */
export async function readEngines(root: string): Promise<ReadonlyMap<string, Engine>> {
  const dir = join(root, 'engines');
  const read = (path: string): string | undefined => {
    try {
      return readFileSync(join(root, path), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  };
  const found = new Map<string, Engine>();
  for (const name of await listDir(dir)) {
    if (!name.endsWith('.json')) continue;
    const file = join(dir, name);
    const engine = parseEngine(await readJson(file, () => new DefinitionError(file, 'does not exist')), file, read);
    found.set(engine.id, engine);
  }
  return found;
}

/** Loads definitions from the repo's checked-in `images/`, `recipes` and `catalogue/`, and from each team pack's
 * folder (docs/plans/archive/nonneural-3d-modeler.md R3): the tree first, then every pack; a name in two roots fails naming both files. */
export class Definitions {
  /** The harness's engines, read once (docs/plans/archive/model-builds.md R3). */
  private enginesRead: Promise<ReadonlyMap<string, Engine>> | undefined;

  /**
   * `enginesAtStart`, when given, is this root's engines as the daemon's start read them (`loadCheckedPackRoots`), so the
   * daemon reads its engines/ once, at its start (model-builds R3); without it they are read at the first use.
   */
  constructor(
    private readonly root: string,
    private readonly packs: readonly PackRoot[] = [],
    private readonly enginesAtStart?: ReadonlyMap<string, Engine>,
  ) {}

  /**
   * The harness's engines (docs/plans/archive/model-builds.md R1, R3, R4): every `engines/<id>.json` of this root — the checkout
   * or installation the daemon runs from, never a folder an environment variable names — each parsed with its record
   * and the analysis prompt read from this root, read once and kept: the start's read when the constructor was given
   * it, else at the first call. A file refused fails the call, naming it; a root with no engines/ has none.
   */
  async engines(): Promise<ReadonlyMap<string, Engine>> {
    this.enginesRead ??= this.enginesAtStart === undefined ? this.readEngines() : Promise.resolve(this.enginesAtStart);
    return this.enginesRead;
  }

  /** {@link engines}' one read. */
  private async readEngines(): Promise<ReadonlyMap<string, Engine>> {
    return readEngines(this.root);
  }

  private async imageAt(rootDir: string, name: string): Promise<ImageDefinition | undefined> {
    const dir = join(rootDir, 'images', name);
    if (!(await isImageFolder(dir))) return undefined;
    const manifestFile = join(dir, 'image.json');
    const manifest = parseImageManifest(await readImageJson(manifestFile), manifestFile, name);
    await this.requireIncluded(manifest, manifestFile);
    return { name, dir, repository: `asha-image-${name}`, manifest };
  }

  /**
   * Each image `manifest` includes is an image of the tree (the root's own `images/`, whichever root the image being read
   * is in) and includes no other: refused here, where the manifest is read for a launch, so that nothing is staged or
   * built for a context that cannot be made. A context holds the compiled folder of each image named and no more, so an
   * included image's own includes would be missing when the image starts. Of an included image's manifest only its
   * `includes` is read, to say so; its compiled folder is staging's to find.
   */
  private async requireIncluded(manifest: ImageManifest, manifestFile: string): Promise<void> {
    const included = manifest.includes ?? [];
    const folders = await Promise.all(included.map((name) => isIncludedFolder(join(this.root, 'images', name))));
    const missing = folders.findIndex((is) => !is);
    if (missing >= 0) {
      const name = String(included[missing]);
      throw new ImageManifestInvalid(
        manifestFile,
        `includes[${String(missing)}] "${name}" is not an image of this tree (no images/${name}/Dockerfile)`,
      );
    }
    const deeper = await Promise.all(included.map((name) => this.includesOf(name)));
    const second = deeper.findIndex((names) => names.length > 0);
    if (second >= 0) {
      const name = String(included[second]);
      const third = (deeper[second] ?? []).map((n) => `"${n}"`).join(', ');
      throw new ImageManifestInvalid(
        manifestFile,
        `includes[${String(second)}] "${name}" itself includes ${third} (images/${name}/image.json), ` +
          'which its context would not hold when the image starts: an included image includes no other, one level being all a context holds (docs/architecture/recipes.md#image)',
      );
    }
  }

  /** The names the tree's image `name` includes: read and parsed as for a launch, so a manifest that cannot be is named. */
  private async includesOf(name: string): Promise<readonly string[]> {
    const file = join(this.root, 'images', name, 'image.json');
    return parseImageManifest(await readImageJson(file), file, name).includes ?? [];
  }

  /**
   * The image `name`, from images/<name>/ of the tree or of a pack; throws UnknownImage when no root has it or the
   * name is no name, and DefinitionError naming both folders when two have it (3d-modeler R3).
   */
  async image(name: string): Promise<ImageDefinition> {
    if (!IMAGE_NAME_PATTERN.test(name)) throw new UnknownImage(name);
    const found: ImageDefinition[] = [];
    const tree = await this.imageAt(this.root, name);
    if (tree !== undefined) found.push(tree);
    for (const pack of this.packs) {
      const inPack = await this.imageAt(pack.dir, name);
      if (inPack !== undefined) found.push(inPack);
    }
    return this.oneOf(
      found,
      name,
      'image',
      (hit) => join(hit.dir, 'Dockerfile'),
      () => new UnknownImage(name),
    );
  }

  /** recipes/: a recipe launched alone is read from here, and its documents are relative to it. */
  get recipesDir(): string {
    return join(this.root, 'recipes');
  }

  /** teams/<name>/: the team file and every member's recipe, parsed and checked (collaborating-agents R5, R11); a
   * pack's team is read from the pack's own folder, which is shaped like one (3d-modeler R1, R3). */
  async team(name: string): Promise<Team> {
    const found: Team[] = [];
    try {
      found.push(await loadTeam(join(this.root, 'teams'), name));
    } catch (error) {
      if (!(error instanceof UnknownTeam)) throw error;
    }
    found.push(...(await this.packTeams(name)));
    // A team defined twice is that team's own problem, a TeamDefinitionError like any other it can have, so the
    // catalogue lists it with its problem and everyRecipe leaves it out, as they do a team that does not parse (the
    // code review's R5-DESIGN-004: a plain DefinitionError made both throw for every team and recipe).
    return this.oneOf(
      found,
      name,
      'team',
      (t) => t.file,
      () => new UnknownTeam(name),
      (file, rule) => new TeamDefinitionError(file, null, rule),
    );
  }

  /** Every pack whose id is the name, its team loaded from its own folder (helper of {@link team}). */
  private async packTeams(name: string): Promise<Team[]> {
    const found: Team[] = [];
    for (const pack of this.packs) {
      // Only the pack whose id is the name: parseTeam's id-equals-folder check is team id equals pack id (R3), so
      // asking another pack's parent for this name could only find a sibling pack's file and double-count it.
      if (pack.id !== name) continue;
      found.push(await loadTeam(dirname(pack.dir), name));
    }
    return found;
  }

  /**
   * The one hit across the roots, or the refusals: `notFound` when none, both files named when two (3d-modeler R3),
   * as a DefinitionError or the error `twice` makes of the first file and the rule.
   */
  private oneOf<T>(
    found: T[],
    name: string,
    what: string,
    fileOf: (hit: T) => string,
    notFound: () => Error,
    twice: (file: string, rule: string) => Error = (file, rule) => new DefinitionError(file, rule),
  ): T {
    if (found.length === 0) throw notFound();
    if (found.length > 1)
      throw twice(
        fileOf(present(found[0], 'the first hit')),
        `${what} "${name}" is defined twice: ${fileOf(present(found[0], 'the first hit'))} and ${fileOf(present(found[1], 'the second hit'))} (3d-modeler R3)`,
      );
    return present(found[0], 'the one hit');
  }

  /** recipes/*.json, each with no team roots (part of `everyRecipe`); one that does not parse is left out. */
  private async soloRecipes(): Promise<{ file: string; recipe: ParsedRecipe; teamRoots: readonly RootSpec[] }[]> {
    const out: { file: string; recipe: ParsedRecipe; teamRoots: readonly RootSpec[] }[] = [];
    for (const entry of await listDir(this.recipesDir)) {
      if (!entry.endsWith('.json')) continue;
      const name = entry.slice(0, -'.json'.length);
      try {
        out.push({ file: join(this.recipesDir, entry), recipe: await this.recipe(name), teamRoots: [] });
      } catch (error) {
        if (!(error instanceof DefinitionError || error instanceof UnknownRecipe)) throw error;
      }
    }
    return out;
  }

  /** Every team member's recipe, with its team's roots (part of `everyRecipe`); a team that does not parse is left out. */
  private async teamRecipes(): Promise<{ file: string; recipe: ParsedRecipe; teamRoots: readonly RootSpec[] }[]> {
    const out: { file: string; recipe: ParsedRecipe; teamRoots: readonly RootSpec[] }[] = [];
    const teams = [...(await listDir(join(this.root, 'teams'))), ...this.packs.map((p) => p.id)];
    for (const entry of teams) {
      try {
        const team = await this.team(entry);
        for (const member of team.members)
          out.push({ file: member.recipeFile, recipe: member.recipe, teamRoots: team.roots });
      } catch (error) {
        if (!(error instanceof TeamDefinitionError || error instanceof UnknownTeam)) throw error;
      }
    }
    return out;
  }

  /**
   * Every recipe that could be launched (docs/plans/archive/extension-modules.md R25's shared-root comparison): each
   * recipes/*.json, and each member of each team under teams/ with its team file's roots. A recipe or team that does
   * not parse is left out: it cannot launch, and its own launch fails, naming why.
   */
  async everyRecipe(): Promise<
    readonly { readonly file: string; readonly recipe: ParsedRecipe; readonly teamRoots: readonly RootSpec[] }[]
  > {
    return [...(await this.soloRecipes()), ...(await this.teamRecipes())];
  }

  /** recipes/*.json, each as the portal lists it, or its own problem (part of `catalog`); test fixtures left out. */
  private async catalogRecipes(
    fixture: (id: string) => boolean,
    relative: (message: string) => string,
  ): Promise<(CatalogRecipe | DefinitionProblem)[]> {
    const recipes: (CatalogRecipe | DefinitionProblem)[] = [];
    for (const entry of await listDir(this.recipesDir)) {
      if (!entry.endsWith('.json')) continue;
      const id = entry.slice(0, -'.json'.length);
      if (fixture(id)) continue;
      try {
        const recipe = await this.recipe(id);
        recipes.push({ id, description: recipe.description, model: recipe.model, modelLadder: recipe.modelLadder });
      } catch (error) {
        if (!(error instanceof DefinitionError || error instanceof UnknownRecipe)) throw error;
        recipes.push({ id, problem: relative(error.message) });
      }
    }
    return recipes;
  }

  /** Every teams/ folder, each as the portal lists it, or its own problem (part of `catalog`); test fixtures left out. */
  private async catalogTeams(
    fixture: (id: string) => boolean,
    relative: (message: string) => string,
  ): Promise<(CatalogTeam | DefinitionProblem)[]> {
    const teams: (CatalogTeam | DefinitionProblem)[] = [];
    const teamsDir = join(this.root, 'teams');
    let folders: string[];
    try {
      folders = (await readdir(teamsDir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      folders = [];
    }
    for (const id of folders) {
      if (fixture(id)) continue;
      teams.push(await this.catalogOneTeam(id, relative));
    }
    for (const pack of this.packs) {
      // The suite pack is a test fixture like the tree's suite-* teams (3d-modeler R19): the portal never lists it.
      if (fixture(pack.id) || pack.id.startsWith('suite_')) continue;
      // A pack whose id a teams/ folder has is that team, listed once, with its problem: defined twice.
      if (folders.includes(pack.id)) continue;
      teams.push(await this.catalogOneTeam(pack.id, relative));
    }
    return teams;
  }

  /**
   * The team's members' names, in its order, as a launch would bring them online; or why it cannot be launched — no
   * such team, or its definition refused — as the catalogue says it, its paths relative to this root (an agent
   * workflow's listing, docs/plans/archive/workflows.md R2). Any other failure is thrown.
   */
  async teamMembers(id: string): Promise<readonly string[] | string> {
    try {
      return (await this.team(id)).members.map((m) => m.name);
    } catch (error) {
      if (!(error instanceof TeamDefinitionError || error instanceof UnknownTeam)) throw error;
      return error.message.split(`${this.root}/`).join('');
    }
  }

  /** One team as the portal lists it, or its own problem (helper of {@link catalogTeams}). */
  private async catalogOneTeam(
    id: string,
    relative: (message: string) => string,
  ): Promise<CatalogTeam | DefinitionProblem> {
    try {
      const team = await this.team(id);
      return {
        id,
        description: team.description,
        members: team.members.map((m) => ({ name: m.name, recipe: m.recipe.id, description: m.recipe.description })),
      };
    } catch (error) {
      if (!(error instanceof TeamDefinitionError || error instanceof UnknownTeam)) throw error;
      return { id, problem: relative(error.message) };
    }
  }

  /**
   * What the portal lists as launchable (docs/plans/archive/portal-scene-chat.md R13): each recipes/*.json and each folder of
   * teams/, sorted by id, test fixtures (`suite-*`, which a release leaves out) left out and a file in teams/ skipped. One
   * that does not parse is listed with its problem — the error's message, its paths relative to this root — never left
   * out; any other failure (an unreadable folder) is thrown.
   */
  async catalog(): Promise<DefinitionsResponse> {
    const relative = (message: string): string => message.split(`${this.root}/`).join('');
    const fixture = (id: string): boolean => id.startsWith('suite-');
    const recipes = await this.catalogRecipes(fixture, relative);
    const teams = await this.catalogTeams(fixture, relative);
    return { recipes: recipes.toSorted(byKey('id')), teams: teams.toSorted(byKey('id')) };
  }

  /**
   * recipes/<name>.json, a recipe launched alone; throws UnknownRecipe when there is no such file or the name is no
   * name, and DefinitionError when it does not parse, its id is not its file name, or it names a `launch` grant
   * (patterns-phase-3 R29: only a team member may).
   */
  async recipe(name: string): Promise<ParsedRecipe> {
    if (!isName(name)) throw new UnknownRecipe(name);
    const file = join(this.recipesDir, `${name}.json`);
    const recipe = parseRecipe(await readJson(file, () => new UnknownRecipe(name)), file);
    if (recipe.id !== name) throw new DefinitionError(file, `id "${recipe.id}" does not match its file name "${name}"`);
    // patterns-phase-3 R29: the recipes a grant names are files of a team's folder; a recipe launched alone has none.
    if (recipe.launch !== undefined)
      throw new DefinitionError(
        file,
        "launch is granted only to a recipe in a team's folder (teams/<team>/), whose recipe files it names",
      );
    return recipe;
  }

  private async modelAt(
    rootDir: string,
    id: string,
  ): Promise<{ readonly file: string; readonly entry: CatalogueEntry } | undefined> {
    const file = join(rootDir, 'catalogue', `${id}.json`);
    try {
      await access(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    const raw = await readJson(file, () => new DefinitionError(file, `catalogue entry "${id}" does not exist`));
    const entry = parseCatalogueEntry(raw, file);
    if (entry.id !== id) throw new DefinitionError(file, `id "${entry.id}" does not match its file name "${id}"`);
    // docs/plans/archive/model-builds.md R2: an entry's engine, in the tree's catalogue or a pack's, is one the harness ships.
    if (entry.kind === 'chat' && entry.engine !== undefined && !(await this.engines()).has(entry.engine))
      throw new DefinitionError(
        file,
        `engine "${entry.engine}" is not a file of the harness's engines/ (${join(this.root, 'engines')}); a model is served only by an engine the harness ships (docs/plans/archive/model-builds.md R2)`,
      );
    return { file, entry };
  }

  /**
   * The catalogue entry `id`, from catalogue/<id>.json of the tree or of a pack; throws DefinitionError when none
   * has it, when it does not parse, or naming both files when two have it (3d-modeler R3).
   */
  async model(id: string): Promise<CatalogueEntry> {
    const found: { readonly file: string; readonly entry: CatalogueEntry }[] = [];
    const tree = await this.modelAt(this.root, id);
    if (tree !== undefined) found.push(tree);
    for (const pack of this.packs) {
      const inPack = await this.modelAt(pack.dir, id);
      if (inPack !== undefined) found.push(inPack);
    }
    return this.oneOf(
      found,
      id,
      'catalogue entry',
      (hit) => hit.file,
      () => new DefinitionError(join(this.root, 'catalogue', `${id}.json`), `catalogue entry "${id}" does not exist`),
    ).entry;
  }

  /** The pack whose folder holds `file`, or undefined for a file of the tree. */
  /** The pack a team is read from (3d-modeler R1), by its team file; undefined for a team of the tree's teams/. */
  packOfTeam(team: { readonly file: string }): PackRoot | undefined {
    return this.packHolding(team.file);
  }

  private packHolding(file: string): PackRoot | undefined {
    return this.packs.find((p) => file.startsWith(`${p.dir}/`));
  }

  /**
   * The model ladder `id` a recipe names (docs/plans/archive/model-ladder.md R1, R2, R3): `ladders/<id>.json` of the pack
   * holding `recipeFile` first, then of the tree; its rungs' entries found from the ladder's root — a pack's own
   * catalogue first, then the tree's — and each passed rung's record checked against the tree as loaded. Throws
   * DefinitionError naming the file when none has it or it is refused.
   */
  async ladder(id: string, recipeFile?: string): Promise<ModelLadder> {
    const pack = recipeFile === undefined ? undefined : this.packHolding(recipeFile);
    // Only `<id>.json` is a ladder: the folder's README, or any other file, is never read as one.
    if (!ID.test(id) || id.includes('/'))
      throw new DefinitionError(
        recipeFile ?? join(this.root, 'ladders'),
        `modelLadder "${id}" does not match ${String(ID)}`,
      );
    const roots = pack === undefined ? [this.root] : [pack.dir, this.root];
    for (const root of roots) {
      const file = join(root, 'ladders', `${id}.json`);
      if (
        pack !== undefined &&
        root === pack.dir &&
        existsSync(file) &&
        !Object.hasOwn(pack.manifest.files, `ladders/${id}.json`)
      )
        throw new DefinitionError(file, `pack ${pack.id}: ladder ${id} is not listed in its manifest's files`);
      let raw: unknown;
      try {
        raw = await readJson(file, () => new UnknownLadderFile(file));
      } catch (error) {
        if (error instanceof UnknownLadderFile) continue;
        throw error;
      }
      return loadLadder({
        raw,
        file,
        name: id,
        root,
        entryOf: async (model) => (await this.entryFrom(root, model)) ?? undefined,
      });
    }
    const inPack = pack === undefined ? '' : ` in pack ${pack.id} or`;
    throw new DefinitionError(
      recipeFile ?? join(this.root, 'ladders', `${id}.json`),
      `model ladder "${id}" does not exist: no ladders/${id}.json${inPack} in the tree`,
    );
  }

  /** A catalogue entry found from a ladder's root (R1): that root's own catalogue first, then the tree's. */
  private async entryFrom(root: string, model: string): Promise<FoundEntry | undefined> {
    return (await this.modelAt(root, model)) ?? (root === this.root ? undefined : await this.modelAt(this.root, model));
  }

  /** A catalogue entry that must be a chat model: a recipe's `model`. A decider entry is refused: llama-server never serves one. */
  async chatModel(id: string): Promise<ChatModelEntry> {
    const entry = await this.model(id);
    if (entry.kind !== 'chat')
      throw new DefinitionError(
        `catalogue/${id}.json`,
        `"${id}" is ${article(entry.kind)} ${entry.kind} model, not a chat model`,
      );
    return entry;
  }

  /** A catalogue entry that must be an embedding model: a recipe's `embeddingModel`. A decider entry is refused. */
  async embeddingModel(id: string): Promise<EmbeddingModelEntry> {
    const entry = await this.model(id);
    if (entry.kind !== 'embedding')
      throw new DefinitionError(
        `catalogue/${id}.json`,
        `"${id}" is ${article(entry.kind)} ${entry.kind} model, not an embedding model`,
      );
    return entry;
  }

  /**
   * A decider entry and the `decider-base` entry its `base` names (docs/plans/archive/decider-tool.md R1). A base that is
   * missing, or not of kind `decider-base`, fails naming both.
   */
  async decider(id: string): Promise<{ readonly adapter: DeciderEntry; readonly base: DeciderBaseEntry }> {
    const adapter = await this.model(id);
    if (adapter.kind !== 'decider')
      throw new DefinitionError(
        `catalogue/${id}.json`,
        `"${id}" is ${article(adapter.kind)} ${adapter.kind} model, not a decider`,
      );
    let base: CatalogueEntry;
    try {
      base = await this.model(adapter.base);
    } catch (error) {
      if (!(error instanceof DefinitionError)) throw error;
      throw new DefinitionError(
        `catalogue/${id}.json`,
        `decider "${id}" names base "${adapter.base}", which is no decider-base entry: ${error.message}`,
      );
    }
    if (base.kind !== 'decider-base')
      throw new DefinitionError(
        `catalogue/${id}.json`,
        `decider "${id}" names base "${adapter.base}", which is ${article(base.kind)} ${base.kind} entry, not a decider-base entry`,
      );
    return { adapter, base };
  }
}

/** No ladders/<id>.json in one root: the next root is asked (helper of {@link Definitions.ladder}). */
class UnknownLadderFile extends Error {
  constructor(file: string) {
    super(`${file} does not exist`);
    this.name = 'UnknownLadderFile';
  }
}

/** "an" before a kind that starts with a vowel ("an embedding model"), "a" before any other ("a decider model"). */
function article(kind: string): string {
  return /^[aeiou]/.test(kind) ? 'an' : 'a';
}

/** A directory's entries, or [] when it does not exist. */
async function listDir(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).sort(byCodeUnit);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

async function readJson(file: string, whenMissing: () => Error): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw whenMissing();
    throw error;
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new DefinitionError(file, `not valid JSON: ${(error as Error).message}`);
  }
}

type Obj = Record<string, unknown>;

/** An object with exactly these keys; those in `optional` may be absent. */
export function closedObject(
  raw: unknown,
  file: string,
  prefix: string,
  keys: readonly string[],
  optional: readonly string[] = [],
): Obj {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new DefinitionError(file, `${prefix || 'top level'} must be an object`);
  }
  for (const key of Object.keys(raw)) {
    if (!keys.includes(key)) throw new DefinitionError(file, `unknown field ${prefix}${key}`);
  }
  for (const key of keys) {
    if (!(key in raw) && !optional.includes(key)) throw new DefinitionError(file, `missing field ${prefix}${key}`);
  }
  return raw as Obj;
}

export function str(o: Obj, file: string, key: string, prefix = ''): string {
  const v = o[key];
  if (typeof v !== 'string' || v.length === 0)
    throw new DefinitionError(file, `${prefix}${key} must be a non-empty string`);
  return v;
}

export function matching(o: Obj, file: string, key: string, pattern: RegExp, prefix = ''): string {
  const v = str(o, file, key, prefix);
  if (!pattern.test(v)) throw new DefinitionError(file, `${prefix}${key} "${v}" does not match ${String(pattern)}`);
  return v;
}

function positiveInt(o: Obj, file: string, key: string, prefix = ''): number {
  const v = o[key];
  if (typeof v !== 'number' || !Number.isInteger(v) || v <= 0) {
    throw new DefinitionError(file, `${prefix}${key} must be a positive integer`);
  }
  return v;
}
