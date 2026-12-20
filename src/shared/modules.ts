// Extension modules' manifest (docs/plans/archive/extension-modules.md R2, R10 (b), R11, R18a, R20, R26, R28, R31): the one
// closed schema the installer (`asha --install-module`) and the daemon's loader both parse with this function, so the
// two can never disagree. Every name a manifest supplies that becomes a host path or part of another name is
// pattern-checked here; every failure names the module and the field.

import {
  APPLICATION_KEYS,
  APPLICATION_OPTIONAL,
  APP_SUMMARY_MAX,
  APP_TITLE_MAX,
  MODULE_ID_PATTERN,
  appTextProblem,
  closedProblem,
  stageStandInProblem,
  teamsProblem,
  type FactProblem,
} from './application-facts.js';
import { argumentPatternProblem } from './argument-pattern.js';
import { present } from './assert-present.js';
import { PERMISSIVE_LICENCES } from './licences.js';
import { displayNameOk, MODEL_ID, RUNG_NAME_MAX, rungName } from './loaded-names.js';
import { NAME_PATTERN } from './protocol.js';
import {
  argumentsProblem,
  moduleToolWireName,
  parseToolParameters,
  ToolSchemaInvalid,
  type ToolParameters,
} from './tools.js';
import { hasInvisible, invisibleIn, visible } from './visible.js';

export { MODULE_ID_PATTERN, PERMISSIVE_LICENCES };
/**
 * Module ids the harness keeps for itself: `cloud` is Cloud Connect's binding (its host key and token are the secret
 * store's `cloud` secrets, docs/plans/archive/cloud-connect-binding.md). No manifest may claim one, and `--set-secret` and
 * `--uninstall-module` refuse them, so no module is handed, and no command overwrites or removes, those secrets.
 */
const RESERVED_MODULE_IDS: readonly string[] = ['cloud'];

/** Why `id` may not name a module, when it is reserved; else undefined. */
export function reservedModuleIdProblem(id: string): string | undefined {
  return RESERVED_MODULE_IDS.includes(id)
    ? `${JSON.stringify(id)} is reserved for the harness's own use (Cloud Connect's binding): no module may use it`
    : undefined;
}
/** A tool's or command's name: the second part of its wire name. */
const MODULE_TOOL_PATTERN = /^[a-z][a-z0-9_]{0,31}$/;
/** A `python[]` environment's id (3d-modeler R1), a folder's name under python-work/ (resource-scheduler R18). */
export const PYTHON_ENV_ID_PATTERN = MODULE_TOOL_PATTERN;
/**
 * One path component of a Docker image name: alphanumerics joined by one separator — `.`, `_`, `__` or a run of `-`
 * (distribution/reference `regexp.go`, `pathComponent`, at `0965666a`, read 2026-11-03). A module's id and a pack
 * environment's id become parts of image repositories, `asha-module-<id>` and `asha-env-<pack>-<env>`, so each must
 * be one as well as match its pattern: one ending in `_` or holding `___` would parse, then fail its image build with
 * `invalid reference format` (the code review's R5-DESIGN-008).
 */
const IMAGE_NAME_COMPONENT = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/;
/** The refusal of an id {@link IMAGE_NAME_COMPONENT} does not admit, naming the image repository it would be part of. */
function imageNameProblem(id: string, repository: string): string | undefined {
  if (IMAGE_NAME_COMPONENT.test(id)) return undefined;
  return `${JSON.stringify(id)} cannot be part of the Docker image name ${repository}: it must end in a letter or digit and hold no "___"`;
}
/** A secret's name: an environment variable of the module's container. */
export const SECRET_NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;

/**
 * Variable names a module may never set — as a secret or in a command plugin's fixed environment — because the host
 * process that starts its container (the docker CLI) inherits them, or because the harness sets them itself
 * (`HTTPS_PROXY`): its program search path, home and temporary folders, its shell start-up, the dynamic linker's
 * preloads, Docker's, Node's and colima's own settings, every proxy, and asha's (review of 2026-10-02, finding H1).
 */
export function reservedVariableName(name: string): boolean {
  return (
    [
      'PATH',
      'HOME',
      'TMPDIR',
      'TMP',
      'TEMP',
      'USER',
      'LOGNAME',
      'SHELL',
      'PWD',
      'IFS',
      'ENV',
      'BASH_ENV',
      'CDPATH',
      'SSL_CERT_FILE',
      'SSL_CERT_DIR',
      'NO_PROXY',
    ].includes(name) ||
    /^(DOCKER|DYLD|LD|NODE|NPM|COLIMA|LIMA|BUILDKIT|COMPOSE|ASHA|GIT)_/.test(name) ||
    /_PROXY$/.test(name)
  );
}
/** A provider model's local name: what a recipe writes after `<module>/`. */
const PROVIDER_MODEL_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/** One component of a path in a module directory: a plain name that never begins with `.` (R2). */
const PATH_COMPONENT = /^[A-Za-z0-9@_+][A-Za-z0-9@._+-]{0,127}$/;
/** A command plugin's release archive's file name (R28). */
const ARCHIVE_FILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** The installer's own record of a command plugin's install (R28): never a manifest's file, its leading "." refused. */
export const INSTALL_RECORD = '.asha-install.json';
/** A module's manifest: the file at the root of its folder, in the tree and installed alike (R2). */
export const MANIFEST_FILE = 'module.json';
/** The architectures a command plugin's archive map may name, as `uname -m` names them in the colima VM (R28). */
const ARCHITECTURES = ['aarch64', 'x86_64'] as const;
/** One of {@link ARCHITECTURES}: what a command plugin's archive map is keyed by (R28). */
export type Architecture = (typeof ARCHITECTURES)[number];

type ModuleKind = 'ToolModule' | 'ModelProvider' | 'CommandTool' | 'TeamPack';

/** A tool's classes (R11): from this closed set. */
const TOOL_CLASSES = ['untrusted-input', 'egress', 'consequential'] as const;
type ToolClassName = (typeof TOOL_CLASSES)[number];

/**
 * Bounds a manifest's tool may declare (R34): a module tool at most 60 s, a plugin or pack command at most 6 h —
 * raised from 600 s to 1,800 s for the image_generation pack's `edit`, measured at 1,079 s resident
 * (docs/plans/archive/text-to-image.md R6), and from 1,800 s for the video_generation pack's long chains, measured at
 * 3,978.5 s for five SVI segments on the studio (docs/plans/archive/video-generation.md R6, P1). The bound is the daemon's,
 * never a per-call patch.
 */
const MAX_MODULE_TOOL_TIMEOUT_MS = 60_000;
const MAX_COMMAND_TIMEOUT_MS = 21_600_000;
/** A job command's bound (docs/plans/archive/resource-scheduler.md R14): 72 hours. */
const MAX_JOB_TIMEOUT_MS = 259_200_000;
/** A tool's description, and each parameter's, in UTF-8 bytes (R10 (b)): they enter the model's prompt. */
const MAX_TOOL_DESCRIPTION_BYTES = 512;
const MAX_PARAMETER_DESCRIPTION_BYTES = 200;
/**
 * An enum's values (R10 (b)), of either kind: they enter the model's tool schema, so each is held as a parameter's
 * description is, at most 200 bytes with no invisible or direction-changing character, and there are at most 64 (the
 * cleanup review's R2-SECURITY-007: they were bounded by nothing but the manifest's 16 MiB).
 */
const MAX_ENUM_VALUE_BYTES = 200;
const MAX_ENUM_VALUES = 64;
/**
 * A command argument's pattern, in UTF-8 bytes: it reaches the model in a refused value's reason ("must match
 * <pattern>"), and its length is the factor in a match's linear time (R31; the cleanup review's R2-SECURITY-006).
 */
const MAX_PATTERN_BYTES = 256;

/** Where a fact was read, and when (PRINCIPLES §12). */
interface SourceRecord {
  readonly url: string;
  /** The date it was read, YYYY-MM-DD. */
  readonly read: string;
}

/** A licence: its SPDX id, the licence file's URL at the exact version, and the date it was read (R2, R26). */
interface LicenceRecord extends SourceRecord {
  readonly id: string;
}

/** The owner's approval of a vendor's spend (R18a): who, when, and the monthly cap in USD. */
interface CostApproval {
  readonly by: string;
  readonly date: string;
  readonly capUsd: number;
}

/**
 * A module's cost model (R18a). `metered`: a ToolModule names its unit and price per call (`perCallUnits` units of
 * `unitUsd` each, its source and the date read); a ModelProvider's prices are per model. `external-unmetered`: a
 * vendor the harness cannot meter (every command plugin, R18c).
 */
type CostModel =
  | { readonly model: 'free' }
  | { readonly model: 'local' }
  | {
      readonly model: 'metered';
      /** A ToolModule's per-call price; absent for a ModelProvider, whose prices are its models'. */
      readonly perCall?: { readonly unit: string; readonly units: number; readonly unitUsd: number } & SourceRecord;
      readonly approved?: CostApproval;
    }
  | { readonly model: 'external-unmetered'; readonly approved?: CostApproval };

/** One tool of a ToolModule (R2, R10, R11, R34). */
export interface ModuleToolDeclaration {
  readonly name: string;
  readonly description: string;
  readonly classes: readonly ToolClassName[];
  readonly timeoutMs: number;
  readonly parameters: ToolParameters;
}

/** A tool an engine may build beside its server (docs/plans/archive/model-builds.md R26). */
type EngineToolName = 'quantize' | 'convert';

/**
 * An engine's id, as `engines/<id>.json` names it (docs/plans/archive/model-builds.md R1): "llama-cpp-1.0.0" matches, "Llama"
 * and "ggml-org/llama.cpp" do not
 * (https://regex101.com/?regex=%5E%5Ba-z0-9%5D%5Ba-z0-9._-%5D%7B0%2C63%7D%24&testString=llama-cpp-1.0.0%0ALlama).
 */
const ENGINE_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** The most files a `paths` argument may declare (docs/plans/archive/film-crew.md R24b). */
const MAX_PATHS_ARGUMENT = 64;

/**
 * The most jobs a `jobs` argument may declare (docs/plans/archive/resource-scheduler.md R15a, Answered 18): a list argument's
 * one bound, `paths`'s, which covers the most frozen sets a training specification may name (model-training-team R1,
 * Answered 49).
 */
const MAX_JOBS_ARGUMENT = MAX_PATHS_ARGUMENT;

/** One argument of a command (R31): exactly one type. `option`, when given, precedes the value (`--bucket x`). */
export type CommandArgument = (
  | { readonly type: 'enum'; readonly values: readonly string[] }
  | { readonly type: 'integer'; readonly minimum: number; readonly maximum: number }
  | { readonly type: 'string'; readonly pattern: string }
  | { readonly type: 'remote'; readonly pattern: string }
  | { readonly type: 'path'; readonly mode: 'read' | 'write'; readonly recursive: boolean }
  /** A list of `min` to `max` channel files, read (docs/plans/archive/film-crew.md R24b): `option`, when given, precedes each. */
  | { readonly type: 'paths'; readonly mode: 'read'; readonly min: number; readonly max: number }
  /** A succeeded job of this pack's `command` (docs/plans/archive/resource-scheduler.md R15): given to a job only. */
  | { readonly type: 'job'; readonly command: string }
  /**
   * `min` to `max` succeeded jobs of this pack's `command`, each checked as a `job` is (docs/plans/archive/resource-scheduler.md
   * R15a): given to a job only, 1 <= min <= max <= MAX_JOBS_ARGUMENT.
   */
  | { readonly type: 'jobs'; readonly command: string; readonly min: number; readonly max: number }
  /**
   * The absolute path of a tool of an engine the pack or the harness ships (docs/plans/archive/model-builds.md R26): the
   * daemon supplies it, never a call; a pack's host command only.
   */
  | { readonly type: 'engineTool'; readonly engine: string; readonly tool: EngineToolName }
) & { readonly option?: string; readonly description: string };

/** One command of a CommandTool (R28, R31): offered to an agent as one tool. */
export interface CommandDeclaration {
  readonly name: string;
  readonly description: string;
  readonly classes: readonly ToolClassName[];
  readonly timeoutMs: number;
  /** The fixed argument prefix, e.g. ["s3", "cp"]. */
  readonly prefix: readonly string[];
  /** Options the manifest fixes, after the prefix (e.g. ["--region", "us-east-1"]). */
  readonly fixed: readonly string[];
  /** The typed arguments, in the order they are placed on the command line. */
  readonly arguments: Readonly<Record<string, CommandArgument>>;
  readonly required: readonly string[];
}

/** A provider model (R20): pinned by the vendor's exact id, with its card, prices, terms and retention, each dated. */
export interface ProviderModel {
  readonly name: string;
  readonly kind: 'chat' | 'embedding';
  readonly id: string;
  readonly card: SourceRecord;
  /** The card's launch date. */
  readonly launched: string;
  readonly prices: { readonly inputUsdPerMTok: number; readonly outputUsdPerMTok: number } & SourceRecord;
  readonly terms: SourceRecord;
  readonly retention: SourceRecord;
  /** A chat model's defaults, from the closed set its module translates (R19): `temperature`, `top_p`. */
  readonly chat: Readonly<Record<string, number>>;
  /** An embedding model's vector length. */
  readonly dimensions?: number;
}

/** A command plugin's release archive for one architecture (R28). */
export interface ArchiveEntry {
  readonly url: string;
  readonly sha256: string;
  readonly file: string;
}

/** A command plugin's executable (R28): what it is, its own licence, its archives and how their signature was checked. */
interface ExecutableDeclaration {
  readonly name: string;
  readonly version: string;
  readonly licence: LicenceRecord;
  readonly signature: {
    readonly method: string;
    readonly fingerprint: string;
    readonly verifiedBy: string;
    readonly date: string;
  };
  readonly archives: Readonly<Partial<Record<Architecture, ArchiveEntry>>>;
  /** Variables fixed on every command's container (R33: AWS_CONFIG_FILE=/dev/null for the AWS CLI). */
  readonly env: Readonly<Record<string, string>>;
}

interface ManifestBase {
  readonly id: string;
  readonly version: string;
  /** The file the module's container runs (JS kinds), or `Dockerfile` (a CommandTool). */
  readonly entry: string;
  /** The sha256 of every file in the directory but module.json, the archive and the install record (R2). */
  readonly files: Readonly<Record<string, string>>;
  /** The module's own licence. */
  readonly licence: LicenceRecord;
  /** Each lockfile package's licence and version, by its lockfile path (`node_modules/<name>`) (R4). */
  readonly dependencies: Readonly<Record<string, LicenceRecord & { readonly version: string }>>;
  /** Every network host it may reach: names, a wildcard `*.<at least three labels>` allowed (R6 (c)). */
  readonly hosts: readonly string[];
  readonly secrets: readonly string[];
  readonly cost: CostModel;
}

/**
 * A field of a capability's settings (docs/plans/chat.md, "Capabilities"): a secret the module declares, typed into a
 * password field and never shown again; or one of the meter's three caps, shown in the module's own unit (a search, a
 * quote) with its price, as a slider from `min` to `max` in steps of `step`, starting at `default`.
 */
export type CapabilityField =
  | { readonly kind: 'secret'; readonly name: string; readonly label: string; readonly help: string }
  | {
      readonly kind: 'limit';
      readonly cap: 'conversation' | 'day' | 'month';
      readonly label: string;
      /** The unit's name, singular and plural: `search`, `searches`. */
      readonly unit: string;
      readonly units: string;
      readonly min: number;
      readonly max: number;
      readonly step: number;
      readonly default: number;
    };

/**
 * What a module makes possible, declared for the page that turns it on (docs/plans/chat.md, "Capabilities"): its id (the
 * same for any provider of it: `web-search`), its title, a sentence of what it enables, the sentence the model is told
 * when it is off, the settings it needs, and an optional test: one call of one of its own tools, with fixed arguments, a
 * button's words and what one test costs. A page draws all of it from this declaration, so a new provider is a manifest.
 */
export interface CapabilityDeclaration {
  readonly id: string;
  readonly title: string;
  readonly enables: string;
  readonly offWords: string;
  readonly settings: readonly CapabilityField[];
  readonly test?: {
    readonly tool: string;
    readonly arguments: Readonly<Record<string, unknown>>;
    readonly label: string;
    readonly says: string;
  };
}

/** A ToolModule (R2): code the harness runs in the module's own container, its tools declared. */
export interface ToolModuleManifest extends ManifestBase {
  readonly kind: 'ToolModule';
  readonly tools: readonly ModuleToolDeclaration[];
  /** What it makes possible, for a page that turns it on (docs/plans/chat.md, "Capabilities"); absent: none is declared. */
  readonly capability?: CapabilityDeclaration;
}

/** A ModelProvider (R20): a hosted model vendor, each model pinned by the vendor's exact id. */
export interface ModelProviderManifest extends ManifestBase {
  readonly kind: 'ModelProvider';
  readonly models: readonly ProviderModel[];
}

/** A CommandTool (R28): one program from a release archive, its commands declared. */
export interface CommandToolManifest extends ManifestBase {
  readonly kind: 'CommandTool';
  readonly executable: ExecutableDeclaration;
  readonly commands: readonly CommandDeclaration[];
}

/**
 * One Python environment a TeamPack declares (docs/plans/archive/nonneural-3d-modeler.md R1): a hash-pinned lock and its licences, run
 * by the executor `mode` names — `container` for anything a model wrote, `host` for a GPU model server (R5, R7).
 */
interface PythonEnvironmentDeclaration {
  /** Names `python/<id>/` in the pack and the `env` of every command that runs in it. */
  readonly id: string;
  readonly mode: 'container' | 'host';
  /** The version every wheel of the lock exists for (the review's finding 21). */
  readonly python: '3.13' | '3.14';
  /** The lock's path in the pack, in `files`. */
  readonly lock: string;
  /** The licences' path in the pack, in `files` (R8). */
  readonly licences: string;
  /** A `container` environment's bounds (R6): memory 1–8 GiB, CPUs 1–4; the defaults are 1 and 1. */
  readonly limits?: { readonly memoryGiB: number; readonly cpus: number };
  /**
   * A `host` environment's declared resident peak, GiB (R11): the launch's memory check reads it. Absent for a
   * container environment, and for a host one with no server, which holds nothing of its own (resource-scheduler R14,
   * Answered 17).
   */
  readonly memoryGiB?: number;
  /**
   * A `host` environment's server (R7): the pack code the daemon runs in the venv. Absent only beside `job` (resource-
   * scheduler R14, its Answered 15): such an environment starts no server and runs jobs alone.
   */
  readonly serve?: { readonly entry: string };
  /** A `host` environment's job entry (docs/plans/archive/resource-scheduler.md R14): one process of its bundle per job. */
  readonly job?: { readonly entry: string };
  /**
   * The catalogue models a host job environment's jobs are given as `--model <id>=<folder>`, beside its own catalogue
   * entries' (model-training-team Answered 93): verified into the cache at install and agreed at launch. Absent when none.
   */
  readonly models?: readonly string[];
}

/**
 * One rung of a command's ladder (docs/plans/archive/image-generation.md R2): a pipeline — its `pipeline` value — with its
 * measured resident peak and the studio's benchmark seconds, its sampling steps, one line the agent reads, and the pack's catalogue entries
 * it loads, which the install downloads only when the rung could fit this machine (R6).
 */
export interface LadderRung {
  readonly value: string;
  /** The server's peak footprint while this rung is resident, GiB, one decimal at most (R11's measurement). */
  readonly peakGiB: number;
  /**
   * A resident call's wall time on the M3 Ultra studio, whole seconds (R11): the benchmark that compares rungs, never
   * this host's estimate, which is its own runs' (R26).
   */
  readonly benchmarkSeconds: number;
  readonly steps: number;
  /** 1–160 visible characters: what the rung is, for the agent choosing one. */
  readonly summary: string;
  /** The ids of the pack's catalogue entries the rung loads, each `catalogue/<id>.json` in `files`; [] for none. */
  readonly models: readonly string[];
}

/**
 * A command's ladder (image-generation R2): its pipelines ranked from faster and smaller (first) to better and bigger,
 * the required enum `argument` naming one, and the `default` rung.
 */
export interface CommandLadder {
  readonly argument: string;
  readonly default: string;
  readonly rungs: readonly LadderRung[];
}

/**
 * A pack command that runs as a job (docs/plans/archive/resource-scheduler.md R14): whether it takes the GPU, may be resumed,
 * the disk it needs, the memory it keeps free beside itself while it runs, and its resident peak — the called rung's
 * when the command has a ladder, so `peakGiB` is then absent.
 */
interface CommandJob {
  readonly gpu: boolean;
  readonly resumable: boolean;
  readonly diskGiB: number;
  readonly floorGiB: number;
  readonly peakGiB?: number;
}

/** One command of a TeamPack (R1, R4): the CommandTool shape plus the environment it runs in, and its ladder if any. */
interface TeamPackCommandDeclaration extends CommandDeclaration {
  readonly env: string;
  readonly ladder?: CommandLadder;
  readonly job?: CommandJob;
}

/**
 * A team pack (3d-modeler R1): a module whose entry is its `team.json` — a drop-in team with its recipes, optional
 * images and catalogue entries, its Python environments and the pack commands those environments run. No `entry` and
 * no `dependencies`: it runs no JavaScript of its own and carries no npm lockfile.
 */
export interface TeamPackManifest {
  readonly id: string;
  readonly version: string;
  readonly files: Readonly<Record<string, string>>;
  readonly licence: LicenceRecord;
  /**
   * [] (R1: a pack reaches nothing), or names of PACK_REGISTRY_HOSTS (docs/plans/archive/coding-team.md R35), which only a coding
   * team's fetch container reaches.
   */
  readonly hosts: readonly string[];
  /** Always [] (R1): a pack holds no secret. */
  readonly secrets: readonly string[];
  readonly cost: { readonly model: 'local' };
  readonly kind: 'TeamPack';
  readonly python: readonly PythonEnvironmentDeclaration[];
  readonly commands: readonly TeamPackCommandDeclaration[];
  /**
   * What the pack tells each user before first use, 1–2,000 characters (docs/plans/archive/licence-agreement.md R8), or
   * undefined when it has nothing to say: the image_generation pack's says it does not screen what it makes (its R11).
   */
  readonly notice?: string;
  /**
   * The right to have asha serve files a job wrote (docs/plans/archive/model-training-team.md R33): one member of the pack's own
   * team may ask the daemon to serve a `.gguf` its job commands `commands` wrote, as one of `bases`. Absent when the
   * manifest names none: no member of the pack may ask.
   */
  readonly runModels?: RunModelsGrant;
  /**
   * The pack's application on the website's console (docs/plans/archive/console-live-fields.md R1, R2, its Answered 1): the
   * console page the website opens for it, by id and never an address, and the name it shows. Absent: no application.
   * Kept as written: the console's list checks it (`checkPackApp`, daemon/cloud/app-frames.ts), so a bad one leaves
   * only this module unlisted, logged, and never fails the manifest (the plan review's M2, 2026-12-04).
   */
  readonly app?: unknown;
}

/** A pack's `app` (console-live-fields R2): checked as the session's `apps` frame checks each entry (R12). */
export interface PackApp {
  /** 1 to 64 lower-case letters, digits and dashes: a console page's id, so never a URL, a host or a path. */
  readonly page: string;
  /** 1 to 64 UTF-16 code units, no control character (U+0000–U+001F, U+007F–U+009F). */
  readonly name: string;
}

/**
 * A console page's id (console-live-fields R2): 1 to 64 lower-case letters, digits and dashes. Matches
 * `"image-generation"`; rejects `"https://example.com/x"`, `"a.b"`, `"images/x"` and `"Images"`.
 * https://regex101.com/?regex=%5E%5Ba-z0-9-%5D%7B1%2C64%7D%24&testString=image-generation
 */
export const APP_PAGE_PATTERN = /^[a-z0-9-]{1,64}$/;
/** The longest application name, in UTF-16 code units (console-live-fields R1). */
const APP_NAME_MAX = 64;
/**
 * A control character: C0 (U+0000–U+001F), DEL, or C1 (U+0080–U+009F), which no application name holds (R1, R12).
 * Matches `"\u0007"` and `"\u009b"`; rejects `"Image Generation"`.
 * https://regex101.com/?regex=%5Cp%7BCc%7D&flags=u&testString=Image%20Generation
 */
const CONTROL_CHARACTER = /\p{Cc}/u;

/** Whether `name` is an application name R1 allows: 1 to 64 code units, no control character. */
export function appNameOk(name: unknown): name is string {
  return typeof name === 'string' && name !== '' && name.length <= APP_NAME_MAX && !CONTROL_CHARACTER.test(name);
}

/** A pack's `app` (R2), as written: checked where the console's list is made, so a bad one never fails the manifest. */
function packApp(o: Obj): { readonly app: unknown } | undefined {
  return Object.hasOwn(o, 'app') ? { app: o['app'] } : undefined;
}

/** A pack's `runModels` (model-training-team R33), as the manifest's parse checks it alone. */
interface RunModelsGrant {
  /** A member of the pack's own team, a scripted image's (checked at load, against the team). */
  readonly member: string;
  /** 1 to RUN_MODELS_MAX_COMMANDS of the manifest's job commands, none twice. */
  readonly commands: readonly string[];
  /** 1 to RUN_MODELS_MAX_BASES catalogue ids, none twice: `chat` entries with a recorded peak (checked at load). */
  readonly bases: readonly string[];
}

/** A `runModels` names at most this many commands and bases (R33). */
const RUN_MODELS_MAX_COMMANDS = 4;
const RUN_MODELS_MAX_BASES = 8;

/** A pack notice's bound (docs/plans/archive/licence-agreement.md R8). */
const NOTICE_MAX = 2000;

/** A parsed module.json of one of the four kinds the installer and the daemon's module loader take. */
export type ModuleManifest = ToolModuleManifest | ModelProviderManifest | CommandToolManifest | TeamPackManifest;

/**
 * An application's own declaration (docs/plans/archive/applications.md, Version 1, R54): what the daemon serves at
 * `/apps/<slug>/` and the website's console opens.
 */
export interface ApplicationDeclaration {
  /** {@link APP_SLUG_PATTERN}: `app-<slug>` is its channel, at most 32 characters. */
  readonly slug: string;
  /** 1 to 40 characters. */
  readonly title: string;
  /** 1 to 200 characters. */
  readonly summary: string;
  /** The bundle's entry module, a `.js` path under its `ui/`. */
  readonly entry: string;
  /** 1 to 8 module ids: the teams it starts. */
  readonly teams: readonly string[];
  /** The contract it needs: this major, at least this minor. */
  readonly contract: { readonly major: number; readonly minMinor: number };
  /**
   * Its API, when it has one (docs/plans/chat.md, design 5.2, R6): the member of its first team whose container serves
   * it, a {@link NAME_PATTERN} name, and the API's major version the page was written for. That the member is one of
   * the team's is checked where the team is read (step 5), not here.
   */
  readonly api?: { readonly member: string; readonly major: number };
  /**
   * What the staging website's suite does for it (docs/plans/chat.md, R25, design 5.14), when it needs something: the
   * module that stands in for its team, and the module id it is placed as, both {@link MODULE_ID_PATTERN}. That the stand-in
   * is in the tree is for that suite to check; the manifest only says what to place. An application without it needs nothing placed.
   */
  readonly stageStandIn?: { readonly module: string; readonly as: string };
}

/**
 * An Application (R54): a page the daemon serves and the website opens, with no code the harness runs, no tool, model,
 * host or secret. Never installed: it ships in the tree, and `src/daemon/apps/` reads it.
 */
export interface ApplicationManifest {
  readonly id: string;
  readonly kind: 'Application';
  readonly version: string;
  /** Every committed file of the module but module.json, by path → sha256. */
  readonly files: Readonly<Record<string, string>>;
  readonly licence: LicenceRecord;
  readonly application: ApplicationDeclaration;
}

/** Any parsed module.json, as {@link parseModuleManifest} gives it: one of the four module kinds, or an Application. */
export type AnyModuleManifest = ModuleManifest | ApplicationManifest;

/**
 * An application's slug (R54): a lower-case letter, then at most 27 lower-case letters, digits and dashes, so that
 * `app-<slug>` is a channel name of at most 32 characters. Matches `"image-generation"`; rejects `"Bad"`, `"-x"`,
 * `"a_b"` and a 29-character slug.
 * https://regex101.com/?regex=%5E%5Ba-z%5D%5Ba-z0-9-%5D%7B0%2C27%7D%24&testString=image-generation
 */
export const APP_SLUG_PATTERN = /^[a-z][a-z0-9-]{0,27}$/;

/**
 * A manifest fails the schema. Names the module (or the file, before its id is read) and the field. Each is shown with
 * every invisible or control character as its `\u` escape, as the install summary shows a module's text: a field's
 * path holds the manifest's own keys, and its detail the value refused, which the CLI prints and the daemon logs, so
 * raw, a manifest could write terminal escapes there (the modules-install fix's leftovers: a security fix; a parameter
 * name `q\u001b[3A` moved the cursor up three lines).
 */
export class ManifestInvalid extends Error {
  readonly module: string;
  readonly field: string;
  /** What is wrong with the field, escaped as the message is. */
  readonly detail: string;

  constructor(module: string, field: string, detail: string) {
    super(visible(`module ${module}: ${field}: ${detail}`));
    this.name = 'ManifestInvalid';
    this.module = visible(module);
    this.field = visible(field);
    this.detail = visible(detail);
  }
}

type Obj = Readonly<Record<string, unknown>>;

function isObject(value: unknown): value is Obj {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `field.key`, or `key` alone when `field` is the top level (`''`) — its own function so a template literal
 * nested inside another's interpolation (sonarjs/no-nested-template-literals) is never needed to compute it. */
function at(field: string, key: string): string {
  return field === '' ? key : `${field}.${key}`;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const HOST_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const OPTION = /^--[a-z0-9][a-z0-9-]*$/;
const PREFIX_WORD = /^[a-z0-9][a-z0-9-]*$/;
/**
 * A TeamPack command's prefix word (3d-modeler R1, B5): the words are the manifest's own, one argv element each with
 * no shell, so a word may be a flag (`-I`) and an absolute path under the image (`/opt/asha/checks/spec.py`) — but
 * never whitespace, a quote, a `$` or a backtick, which no element of the pack's prefixes holds.
 */
const PACK_PREFIX_WORD = /^[-A-Za-z0-9/][A-Za-z0-9._/-]{0,127}$/;
const ENV_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
/** A package's path in package-lock.json: node_modules/<name>, nested, with scopes. */
const LOCK_PATH = /^node_modules\/(@[a-z0-9._~-]+\/)?[a-z0-9._~-]+(\/node_modules\/(@[a-z0-9._~-]+\/)?[a-z0-9._~-]+)*$/;
/** Chat defaults a provider translates (R19). */
export const PROVIDER_CHAT_FIELDS = ['temperature', 'top_p'] as const;

class Reader {
  constructor(readonly module: string) {}

  fail(field: string, detail: string): never {
    throw new ManifestInvalid(this.module, field, detail);
  }

  closed(raw: unknown, field: string, keys: readonly string[], optional: readonly string[] = []): Obj {
    const problem = closedProblem(raw, field, keys, optional);
    if (problem !== undefined) this.fail(problem.field, problem.detail);
    return raw as Obj;
  }

  string(o: Obj, field: string, key: string, pattern?: RegExp): string {
    const v = o[key];
    const where = field === '' ? key : `${field}.${key}`;
    if (typeof v !== 'string' || v === '') this.fail(where, 'must be a non-empty string');
    if (pattern !== undefined && !pattern.test(v)) this.fail(where, `"${v}" does not match ${String(pattern)}`);
    return v;
  }

  url(o: Obj, field: string, key: string): string {
    const v = this.string(o, field, key);
    if (!/^https:\/\/[^\s]+$/.test(v)) this.fail(`${field}.${key}`, 'must be an https URL');
    // A URL is shown as it is — the archive to download, in a refusal and in a launch's failure — so, like a
    // description, none holds a character a reader cannot see; `\s` let ESC and the rest through (the modules-install
    // fix's leftovers).
    if (hasInvisible(v))
      this.fail(`${field}.${key}`, `holds an invisible or direction-changing character (${invisibleIn(v).join(', ')})`);
    return v;
  }

  number(o: Obj, field: string, key: string, check: (n: number) => boolean, rule: string): number {
    const v = o[key];
    if (typeof v !== 'number' || !Number.isFinite(v) || !check(v)) this.fail(at(field, key), `must be ${rule}`);
    return v;
  }

  source(raw: unknown, field: string, extra: readonly string[] = []): SourceRecord & Obj {
    const o = this.closed(raw, field, ['url', 'read', ...extra]);
    return { ...o, url: this.url(o, field, 'url'), read: this.string(o, field, 'read', DATE) };
  }

  licence(raw: unknown, field: string, extra: readonly string[] = []): LicenceRecord & Obj {
    const o = this.closed(raw, field, ['id', 'url', 'read', ...extra]);
    return {
      ...o,
      id: this.string(o, field, 'id'),
      url: this.url(o, field, 'url'),
      read: this.string(o, field, 'read', DATE),
    };
  }

  /**
   * Text that enters the prompt (R10 (b)), at `where`: at most `max` UTF-8 bytes, no invisible or direction-changing
   * character. `what` names it in the refusal ("a description").
   */
  promptText(v: string, where: string, max: number, what: string): string {
    const bytes = Buffer.byteLength(v, 'utf8');
    if (bytes > max) this.fail(where, `is ${String(bytes)} bytes, over the ${String(max)} ${what} may hold`);
    if (hasInvisible(v))
      this.fail(where, `holds an invisible or direction-changing character (${invisibleIn(v).join(', ')})`);
    return v;
  }

  /** A description that enters the prompt (R10 (b)): a non-empty string, held as {@link promptText}. */
  description(o: Obj, field: string, key: string, max: number): string {
    return this.promptText(this.string(o, field, key), `${field}.${key}`, max, 'a description');
  }

  /** An enum's values, of either kind (R10 (b)): at most 64, each held as {@link promptText}. */
  enumValues(values: readonly string[], where: string): void {
    if (values.length > MAX_ENUM_VALUES)
      this.fail(where, `lists ${String(values.length)} values, over the ${String(MAX_ENUM_VALUES)} an enum may hold`);
    values.forEach((v, i) => this.promptText(v, `${where}[${String(i)}]`, MAX_ENUM_VALUE_BYTES, 'an enum value'));
  }

  classes(o: Obj, field: string): ToolClassName[] {
    const raw = o['classes'];
    if (!Array.isArray(raw)) this.fail(`${field}.classes`, `must be a list from ${TOOL_CLASSES.join(', ')}`);
    const seen: ToolClassName[] = [];
    for (const c of raw) {
      if (!(TOOL_CLASSES as readonly unknown[]).includes(c))
        this.fail(`${field}.classes`, `${JSON.stringify(c)} is not one of ${TOOL_CLASSES.join(', ')}`);
      if (seen.includes(c as ToolClassName)) this.fail(`${field}.classes`, `names ${String(c)} twice`);
      seen.push(c as ToolClassName);
    }
    return seen;
  }
}

/** A path in a module's per-file list: relative, each component a plain name not beginning with `.` (R2). */
function moduleFilePathProblem(path: string): string | undefined {
  if (path.length > 1024) return 'is longer than 1,024 characters';
  const parts = path.split('/');
  for (const part of parts)
    if (!PATH_COMPONENT.test(part))
      return `component "${part}" is not a plain name (${String(PATH_COMPONENT)}; never beginning with ".")`;
  // The installer's own record, .asha-install.json (R28), needs no check of its own: its leading "." fails
  // PATH_COMPONENT above (the modules-install fix's leftovers removed the unreachable refusal that named it).
  if (path === MANIFEST_FILE) return `names ${MANIFEST_FILE}, which the list never holds`;
  return undefined;
}

/**
 * A host entry (R6 (c)): a lowercase DNS name of at least two labels; or `*.` and at least three labels
 * (`*.s3.us-east-1.amazonaws.com`, never `*.amazonaws.com` or `*.com`). Undefined when it is valid.
 */
export function hostProblem(host: string): string | undefined {
  const wildcard = host.startsWith('*.');
  const labels = (wildcard ? host.slice(2) : host).split('.');
  if (labels.some((l) => !HOST_LABEL.test(l))) return 'is not a lowercase DNS name';
  if (host.length > 253) return 'is longer than 253 characters';
  if (wildcard && labels.length < 3)
    return `a wildcard needs at least three labels after "*.", and "${host}" has ${String(labels.length)}`;
  if (!wildcard && labels.length < 2) return 'needs at least two labels';
  if (labels.every((l) => /^\d+$/.test(l))) return 'is an address, not a name';
  return undefined;
}

/** Whether `host` (a CONNECT's host, lowercase) is allowed by `entries` (R6 (c)): equal to one, or under one wildcard by exactly one label. */
export function hostAllowed(host: string, entries: readonly string[]): boolean {
  const h = host.toLowerCase();
  return entries.some((entry) => {
    if (!entry.startsWith('*.')) return entry === h;
    const suffix = entry.slice(1);
    if (!h.endsWith(suffix)) return false;
    const label = h.slice(0, -suffix.length);
    return HOST_LABEL.test(label);
  });
}

/**
 * The geographic prefixes of Bedrock's inference-profile ids: `us`, `eu`, `apac` and `in` (the geographic
 * cross-Region page names these, "such as", so the list is AWS's to grow), `au` (its supported-profiles page lists
 * the `au.` profiles of Asia Pacific (Sydney)) and `global` (its global cross-Region page), all at
 * docs.aws.amazon.com/bedrock/latest/userguide/, read 2026-11-03 (the code review's R5-DESIGN-009: `au.` passed).
 */
const INFERENCE_PROFILE_PREFIX = /^(us|eu|apac|in|au|global)\./;

/** Why a provider model id is not a pin (R20): an alias that moves, an inference profile, an ARN; undefined when it is one. */
export function providerModelIdProblem(id: string): string | undefined {
  if (/^arn:/i.test(id)) return 'is an ARN';
  if (INFERENCE_PROFILE_PREFIX.test(id))
    return 'is an inference-profile id (a us., eu., apac., in., au. or global. prefix)';
  if (/(^|[^a-z])latest([^a-z]|$)/i.test(id)) return 'is an alias that moves ("latest")';
  if (!/^[a-z0-9][a-z0-9._:-]*$/.test(id)) return 'is not a vendor model id';
  return undefined;
}

function toolDeclaration(r: Reader, raw: unknown, field: string): ModuleToolDeclaration {
  const o = r.closed(raw, field, ['name', 'description', 'classes', 'timeoutMs', 'parameters']);
  const name = r.string(o, field, 'name', MODULE_TOOL_PATTERN);
  const description = r.description(o, field, 'description', MAX_TOOL_DESCRIPTION_BYTES);
  const classes = r.classes(o, field);
  const timeoutMs = r.number(
    o,
    field,
    'timeoutMs',
    (n) => Number.isInteger(n) && n >= 1 && n <= MAX_MODULE_TOOL_TIMEOUT_MS,
    `an integer in 1..${String(MAX_MODULE_TOOL_TIMEOUT_MS)}`,
  );
  let parameters: ToolParameters;
  try {
    parameters = parseToolParameters(o['parameters']);
  } catch (error) {
    if (!(error instanceof ToolSchemaInvalid)) throw error;
    return r.fail(`${field}.parameters`, error.problem);
  }
  for (const [p, schema] of Object.entries(parameters.properties)) {
    // The same pattern a command plugin's arguments are held to (R31): a parameter name reaches the model's tool
    // schema unbounded otherwise, and the install summary's consent screen raw (the s2 review's R1-SECURITY-002).
    if (!/^[a-z][a-z0-9_]{0,31}$/.test(p))
      r.fail(`${field}.parameters.properties.${p}`, 'is not a parameter name (^[a-z][a-z0-9_]{0,31}$)');
    parameterText(r, schema, `${field}.parameters.properties.${p}`);
    // An array's element reaches the model's schema as its array does (the code review's R1-DOCS-001).
    if (schema.items !== undefined) parameterText(r, schema.items, `${field}.parameters.properties.${p}.items`);
  }
  return { name, description, classes, timeoutMs, parameters };
}

/** A tool parameter's words, which reach the model's schema and the consent screen: its description and enum values. */
function parameterText(r: Reader, schema: ToolParameters['properties'][string], field: string): void {
  if (schema.description !== undefined)
    r.promptText(schema.description, `${field}.description`, MAX_PARAMETER_DESCRIPTION_BYTES, 'a description');
  if (schema.enum !== undefined) r.enumValues(schema.enum, `${field}.enum`);
}

/**
 * A `paths` argument's own keys (docs/plans/archive/film-crew.md R24b; helper of {@link commandArgument}): a list of channel
 * files, only ever read, 1 <= min <= max <= MAX_PATHS_ARGUMENT.
 */
function pathsShape(r: Reader, o: Obj, field: string): { mode: 'read'; min: number; max: number } {
  if (o['mode'] !== 'read') r.fail(`${field}.mode`, 'must be "read": a list of paths is only ever read');
  return { mode: 'read', ...listBounds(r, o, field, MAX_PATHS_ARGUMENT) };
}

/** A list argument's `min` and `max`, 1 <= min <= max <= `most` (a `paths` or a `jobs` argument's). */
function listBounds(r: Reader, o: Obj, field: string, most: number): { min: number; max: number } {
  const min = r.number(
    o,
    field,
    'min',
    (n) => Number.isInteger(n) && n >= 1 && n <= most,
    `an integer in 1..${String(most)}`,
  );
  const max = r.number(
    o,
    field,
    'max',
    (n) => Number.isInteger(n) && n >= min && n <= most,
    `an integer in ${String(min)}..${String(most)}, at least min`,
  );
  return { min, max };
}

/** The argument types a command may declare, as a refusal lists them: `job` only for a pack's (resource-scheduler R15). */
function argumentTypes(allowJob: boolean): string {
  return [
    'enum',
    'integer',
    'string',
    'remote',
    'path',
    'paths',
    ...(allowJob ? ['job', 'jobs', 'engineTool'] : []),
  ].join(', ');
}

/**
 * An `engineTool` argument (docs/plans/archive/model-builds.md R26): the engine, by id, and the tool, refused outside a pack.
 * Which engines it may name is checked where the engines are read (src/daemon/definitions/engines.ts, packEngineTools).
 */
function engineToolArgument(r: Reader, raw: Obj, field: string, inPack: boolean): CommandArgument {
  if (!inPack) return r.fail(`${field}.type`, `must be one of ${argumentTypes(false)}`);
  const o = r.closed(raw, field, ['type', 'option', 'description', 'engine', 'tool'], ['option']);
  const engine = r.string(o, field, 'engine', ENGINE_ID);
  const tool = o['tool'];
  if (tool !== 'quantize' && tool !== 'convert') r.fail(`${field}.tool`, 'must be "quantize" or "convert"');
  return {
    type: 'engineTool',
    engine,
    tool,
    description: r.description(o, field, 'description', MAX_PARAMETER_DESCRIPTION_BYTES),
    ...(o['option'] === undefined ? {} : { option: r.string(o, field, 'option', OPTION) }),
  };
}

/** A `job` argument (resource-scheduler R15): the job command it names, refused outside a pack. */
function jobArgument(r: Reader, raw: Obj, field: string, allowJob: boolean): CommandArgument {
  if (!allowJob) return r.fail(`${field}.type`, `must be one of ${argumentTypes(false)}`);
  const o = r.closed(raw, field, ['type', 'option', 'description', 'command'], ['option']);
  return {
    type: 'job',
    command: r.string(o, field, 'command', MODULE_TOOL_PATTERN),
    description: r.description(o, field, 'description', MAX_PARAMETER_DESCRIPTION_BYTES),
    ...(o['option'] === undefined ? {} : { option: r.string(o, field, 'option', OPTION) }),
  };
}

/**
 * A `jobs` argument (resource-scheduler R15a): the job command each of its jobs is of, and how many, refused outside a
 * pack.
 */
function jobsArgument(r: Reader, raw: Obj, field: string, allowJob: boolean): CommandArgument {
  if (!allowJob) return r.fail(`${field}.type`, `must be one of ${argumentTypes(false)}`);
  const o = r.closed(raw, field, ['type', 'option', 'description', 'command', 'min', 'max'], ['option']);
  return {
    type: 'jobs',
    command: r.string(o, field, 'command', MODULE_TOOL_PATTERN),
    ...listBounds(r, o, field, MAX_JOBS_ARGUMENT),
    description: r.description(o, field, 'description', MAX_PARAMETER_DESCRIPTION_BYTES),
    ...(o['option'] === undefined ? {} : { option: r.string(o, field, 'option', OPTION) }),
  };
}

/** One typed argument (R31); a `job` argument only where `allowJob` (a pack's command, resource-scheduler R15). */
function commandArgument(r: Reader, raw: unknown, field: string, allowJob: boolean): CommandArgument {
  if (!isObject(raw)) r.fail(field, 'must be an object');
  const type = raw['type'];
  const common = ['type', 'option', 'description'];
  const optionOf = (o: Obj): { option?: string } =>
    o['option'] === undefined ? {} : { option: r.string(o, field, 'option', OPTION) };
  const desc = (o: Obj) => r.description(o, field, 'description', MAX_PARAMETER_DESCRIPTION_BYTES);
  const pattern = (o: Obj): string => {
    const p = r.promptText(r.string(o, field, 'pattern'), `${field}.pattern`, MAX_PATTERN_BYTES, 'a pattern');
    try {
      new RegExp(p, 'u');
    } catch (error) {
      r.fail(`${field}.pattern`, `is not a regular expression: ${(error as Error).message}`);
    }
    // The daemon runs it on every value an agent gives, synchronously: only a pattern it matches in linear time
    // (src/shared/argument-pattern.ts; the cleanup review's R2-SECURITY-006), which is anchored at both ends.
    const problem = argumentPatternProblem(p);
    if (problem !== undefined) r.fail(`${field}.pattern`, problem);
    if (new RegExp(p, 'u').test('-x') || new RegExp(p, 'u').test('--x'))
      r.fail(`${field}.pattern`, 'matches a value beginning with "-" (R31)');
    return p;
  };
  switch (type) {
    case 'enum': {
      const o = r.closed(raw, field, [...common, 'values'], ['option']);
      const values = o['values'];
      if (
        !Array.isArray(values) ||
        values.length === 0 ||
        !values.every((v) => typeof v === 'string' && v !== '' && !v.startsWith('-'))
      ) {
        r.fail(`${field}.values`, 'must be a non-empty list of strings, none beginning with "-"');
      }
      r.enumValues(values as string[], `${field}.values`);
      return { type, values: values as string[], description: desc(o), ...optionOf(o) };
    }
    case 'integer': {
      const o = r.closed(raw, field, [...common, 'minimum', 'maximum'], ['option']);
      const minimum = r.number(o, field, 'minimum', Number.isSafeInteger, 'a safe integer');
      const maximum = r.number(
        o,
        field,
        'maximum',
        (n) => Number.isSafeInteger(n) && n >= minimum,
        `a safe integer at least ${String(minimum)}`,
      );
      if (minimum < 0) r.fail(`${field}.minimum`, 'must be at least 0, so no value begins with "-" (R31)');
      return { type, minimum, maximum, description: desc(o), ...optionOf(o) };
    }
    case 'string':
    case 'remote': {
      const o = r.closed(raw, field, [...common, 'pattern'], ['option']);
      return { type, pattern: pattern(o), description: desc(o), ...optionOf(o) };
    }
    case 'path': {
      const o = r.closed(raw, field, [...common, 'mode', 'recursive'], ['option', 'recursive']);
      const mode = o['mode'];
      if (mode !== 'read' && mode !== 'write') r.fail(`${field}.mode`, 'must be "read" or "write"');
      const recursive = o['recursive'] ?? false;
      if (typeof recursive !== 'boolean') r.fail(`${field}.recursive`, 'must be true or false');
      if (recursive && mode !== 'read') r.fail(`${field}.recursive`, 'only a read path is read recursively');
      return { type, mode, recursive, description: desc(o), ...optionOf(o) };
    }
    case 'paths': {
      const o = r.closed(raw, field, [...common, 'mode', 'min', 'max'], ['option']);
      return { type, ...pathsShape(r, o, field), description: desc(o), ...optionOf(o) };
    }
    case 'job':
      return jobArgument(r, raw, field, allowJob);
    case 'jobs':
      return jobsArgument(r, raw, field, allowJob);
    case 'engineTool':
      return engineToolArgument(r, raw, field, allowJob);
    default:
      return r.fail(`${field}.type`, `must be one of ${argumentTypes(allowJob)}`);
  }
}

function commandDeclaration(
  r: Reader,
  raw: unknown,
  field: string,
  opts: {
    /** Extra closed fields beside the CommandTool shape's (3d-modeler R1: a pack command's `env`). */
    readonly extraKeys?: readonly string[];
    /** The pattern a prefix word must match (a pack's admits flags and absolute paths). */
    readonly prefixWord?: RegExp;
    /** Whether `prefix` may be absent or empty (a pack command of a `host` environment, whose server runs it). */
    readonly allowEmptyPrefix?: boolean;
    /** The largest `timeoutMs` (resource-scheduler R14: a job command's is 72 hours, any other's 6). */
    readonly maxTimeoutMs?: number;
  } = {},
): CommandDeclaration & { readonly env?: string } {
  const {
    extraKeys = [],
    prefixWord = PREFIX_WORD,
    allowEmptyPrefix = false,
    maxTimeoutMs = MAX_COMMAND_TIMEOUT_MS,
  } = opts;
  const o = r.closed(
    raw,
    field,
    ['name', 'description', 'classes', 'timeoutMs', 'prefix', 'fixed', 'arguments', 'required', ...extraKeys],
    ['fixed', 'required'],
  );
  const name = r.string(o, field, 'name', MODULE_TOOL_PATTERN);
  const description = r.description(o, field, 'description', MAX_TOOL_DESCRIPTION_BYTES);
  const classes = r.classes(o, field);
  const timeoutMs = r.number(
    o,
    field,
    'timeoutMs',
    (n) => Number.isInteger(n) && n >= 1 && n <= maxTimeoutMs,
    `an integer in 1..${String(maxTimeoutMs)}`,
  );
  const prefix = o['prefix'];
  if (
    !Array.isArray(prefix) ||
    (!allowEmptyPrefix && prefix.length === 0) ||
    !prefix.every((w) => typeof w === 'string' && prefixWord.test(w))
  )
    r.fail(
      `${field}.prefix`,
      `must be a list of words matching ${String(prefixWord)}${allowEmptyPrefix ? " (empty when the environment's server runs the command)" : ', non-empty'}`,
    );
  const fixed = o['fixed'] ?? [];
  if (!Array.isArray(fixed) || !fixed.every((w) => typeof w === 'string' && w !== '' && !/[\0\n]/.test(w)))
    r.fail(`${field}.fixed`, 'must be a list of non-empty strings');
  if (fixed.length > 0 && !OPTION.test(fixed[0] as string))
    r.fail(`${field}.fixed`, `must begin with an option (${String(OPTION)})`);
  const args = o['arguments'];
  if (!isObject(args)) r.fail(`${field}.arguments`, 'must be an object of typed arguments (R31): the schema');
  const parsed: Record<string, CommandArgument> = {};
  for (const [key, value] of Object.entries(args)) {
    if (!/^[a-z][a-z0-9_]{0,31}$/.test(key))
      r.fail(`${field}.arguments.${key}`, 'is not an argument name (^[a-z][a-z0-9_]{0,31}$)');
    parsed[key] = commandArgument(r, value, `${field}.arguments.${key}`, extraKeys.includes('env'));
  }
  const options = [
    ...Object.values(parsed).flatMap((a) => (a.option === undefined ? [] : [a.option])),
    ...(fixed as string[]).filter((w) => OPTION.test(w)),
  ];
  const twice = options.find((opt, i) => options.indexOf(opt) !== i);
  if (twice !== undefined) r.fail(`${field}.arguments`, `option ${twice} is declared twice`);
  // An engineTool argument's value is the daemon's (docs/plans/archive/model-builds.md R26): never required of a call.
  const required = o['required'] ?? Object.keys(parsed).filter((k) => parsed[k]?.type !== 'engineTool');
  // Its own keys only: `k in parsed` held for toString, constructor and every name Object.prototype has, so a manifest
  // requiring one parsed and then had every call refused (the cleanup review's R2-DESIGN-024).
  if (!Array.isArray(required) || !required.every((k) => typeof k === 'string' && Object.hasOwn(parsed, k)))
    r.fail(`${field}.required`, 'must list arguments it declares');
  const supplied = (required as string[]).find((k) => parsed[k]?.type === 'engineTool');
  if (supplied !== undefined)
    r.fail(
      `${field}.required`,
      `"${supplied}" is an engineTool argument, whose value the daemon supplies and a call never does (model-builds R26)`,
    );
  return {
    name,
    description,
    classes,
    timeoutMs,
    prefix: prefix as string[],
    fixed: fixed as string[],
    arguments: parsed,
    required: required as string[],
    ...(extraKeys.includes('env') ? { env: r.string(o, field, 'env', MODULE_TOOL_PATTERN) } : {}),
  };
}

function providerModel(r: Reader, raw: unknown, field: string): ProviderModel {
  const o = r.closed(
    raw,
    field,
    ['name', 'kind', 'id', 'card', 'launched', 'prices', 'terms', 'retention', 'chat', 'dimensions'],
    ['chat', 'dimensions'],
  );
  const name = r.string(o, field, 'name', PROVIDER_MODEL_NAME_PATTERN);
  const kind = o['kind'];
  if (kind !== 'chat' && kind !== 'embedding') r.fail(`${field}.kind`, 'must be "chat" or "embedding"');
  const id = r.string(o, field, 'id');
  const idProblem = providerModelIdProblem(id);
  if (idProblem !== undefined)
    r.fail(`${field}.id`, `"${id}" ${idProblem}; a provider model is pinned by the vendor's exact id (R20)`);
  const card = r.source(o['card'], `${field}.card`);
  const launched = r.string(o, field, 'launched', DATE);
  const prices = r.closed(o['prices'], `${field}.prices`, ['inputUsdPerMTok', 'outputUsdPerMTok', 'url', 'read']);
  const priced = {
    inputUsdPerMTok: r.number(prices, `${field}.prices`, 'inputUsdPerMTok', (n) => n >= 0, 'a price, at least 0'),
    outputUsdPerMTok: r.number(prices, `${field}.prices`, 'outputUsdPerMTok', (n) => n >= 0, 'a price, at least 0'),
    url: r.url(prices, `${field}.prices`, 'url'),
    read: r.string(prices, `${field}.prices`, 'read', DATE),
  };
  const terms = r.source(o['terms'], `${field}.terms`);
  const retention = r.source(o['retention'], `${field}.retention`);
  const chatRaw = o['chat'] ?? {};
  if (!isObject(chatRaw)) r.fail(`${field}.chat`, 'must be an object');
  if (kind === 'embedding' && o['chat'] !== undefined)
    r.fail(`${field}.chat`, 'an embedding model has no chat defaults');
  const chat: Record<string, number> = {};
  for (const [key, value] of Object.entries(chatRaw)) {
    if (!(PROVIDER_CHAT_FIELDS as readonly string[]).includes(key))
      r.fail(
        `${field}.chat.${key}`,
        `is not one of ${PROVIDER_CHAT_FIELDS.join(', ')}, the fields a provider translates (R19)`,
      );
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0)
      r.fail(`${field}.chat.${key}`, 'must be a number, at least 0');
    chat[key] = value;
  }
  let dimensions: number | undefined;
  if (kind === 'embedding')
    dimensions = r.number(o, field, 'dimensions', (n) => Number.isInteger(n) && n > 0, 'a positive integer');
  else if (o['dimensions'] !== undefined) r.fail(`${field}.dimensions`, 'only an embedding model has dimensions');
  return {
    name,
    kind,
    id,
    card: { url: card.url, read: card.read },
    launched,
    prices: priced,
    terms: { url: terms.url, read: terms.read },
    retention: { url: retention.url, read: retention.read },
    chat,
    ...(dimensions === undefined ? {} : { dimensions }),
  };
}

function costModel(r: Reader, raw: unknown, kind: ModuleKind): CostModel {
  if (!isObject(raw)) r.fail('cost', 'must be an object');
  const model = raw['model'];
  const approved = (o: Obj): { approved?: CostApproval } => {
    if (o['approved'] === undefined) return {};
    const a = r.closed(o['approved'], 'cost.approved', ['by', 'date', 'capUsd']);
    return {
      approved: {
        by: r.string(a, 'cost.approved', 'by'),
        date: r.string(a, 'cost.approved', 'date', DATE),
        capUsd: r.number(a, 'cost.approved', 'capUsd', (n) => n > 0, 'a positive number of USD'),
      },
    };
  };
  switch (model) {
    case 'free':
    case 'local':
      r.closed(raw, 'cost', ['model']);
      if (kind === 'CommandTool') r.fail('cost.model', 'a command plugin\'s cost model is "external-unmetered" (R18c)');
      return { model };
    case 'metered': {
      if (kind === 'CommandTool') r.fail('cost.model', 'a command plugin\'s cost model is "external-unmetered" (R18c)');
      const o = r.closed(raw, 'cost', ['model', 'perCall', 'approved'], ['perCall', 'approved']);
      if (kind === 'ToolModule') {
        if (o['perCall'] === undefined) r.fail('cost.perCall', 'a metered ToolModule names its price per call');
        const p = r.closed(o['perCall'], 'cost.perCall', ['unit', 'units', 'unitUsd', 'url', 'read']);
        return {
          model,
          perCall: {
            unit: r.string(p, 'cost.perCall', 'unit'),
            units: r.number(p, 'cost.perCall', 'units', (n) => n > 0, 'a positive number'),
            unitUsd: r.number(p, 'cost.perCall', 'unitUsd', (n) => n >= 0, 'a price, at least 0'),
            url: r.url(p, 'cost.perCall', 'url'),
            read: r.string(p, 'cost.perCall', 'read', DATE),
          },
          ...approved(o),
        };
      }
      if (o['perCall'] !== undefined) r.fail('cost.perCall', "a ModelProvider's prices are its models'");
      return { model, ...approved(o) };
    }
    case 'external-unmetered': {
      // Only a command plugin is billed outside the harness's meter (R18c); a tool module or a provider that spends is
      // metered, so it is enabled with caps (review of 2026-10-02, finding H4).
      if (kind !== 'CommandTool')
        r.fail('cost.model', 'only a command plugin is "external-unmetered" (R18c): a module that spends is "metered"');
      const o = r.closed(raw, 'cost', ['model', 'approved'], ['approved']);
      return { model, ...approved(o) };
    }
    default:
      return r.fail('cost.model', 'must be one of free, local, metered, external-unmetered');
  }
}

/** The field a manifest's `kind` owns besides `ManifestBase`'s, extracted out of `parseModuleManifest` so its
 * multi-way choice is not a ternary nested inside another (sonarjs/no-nested-conditional). A TeamPack's own fields
 * replace `entry` and `dependencies` too, which a pack has neither of (3d-modeler R1): its closed key list is its own. */
function ownFields(kind: ModuleKind): readonly string[] {
  switch (kind) {
    case 'ToolModule':
      return ['tools', 'capability'];
    case 'ModelProvider':
      return ['models'];
    case 'CommandTool':
      return ['executable', 'commands'];
    case 'TeamPack':
      return ['python', 'commands'];
  }
}

/** The per-file list (R2), each entry's path and sha256 checked. Extracted out of `parseModuleManifest`, one of
 * the blocks that made its cognitive complexity 72 (sonarjs/cognitive-complexity). */
function validateManifestFiles(r: Reader, files: Obj): void {
  for (const [path, sha] of Object.entries(files)) {
    const problem = moduleFilePathProblem(path);
    if (problem !== undefined) r.fail(`files["${path}"]`, problem);
    if (typeof sha !== 'string' || !SHA256.test(sha)) r.fail(`files["${path}"]`, 'must be a sha256 (64 lowercase hex)');
  }
}

/** `dependencies` (R4): a command plugin declares none; each lockfile path's licence and version checked. */
function parseDependencies(
  r: Reader,
  kind: ModuleKind,
  depsRaw: unknown,
): Record<string, LicenceRecord & { version: string }> {
  if (!isObject(depsRaw)) r.fail('dependencies', 'must be an object of lockfile path → licence');
  if (kind === 'CommandTool' && Object.keys(depsRaw).length > 0)
    r.fail('dependencies', "a command plugin declares only its executable's own licence (R26)");
  const dependencies: Record<string, LicenceRecord & { version: string }> = {};
  for (const [path, value] of Object.entries(depsRaw)) {
    if (!LOCK_PATH.test(path)) r.fail(`dependencies["${path}"]`, 'must be a lockfile path, node_modules/<name>');
    const d = r.licence(value, `dependencies["${path}"]`, ['version']);
    dependencies[path] = {
      id: d.id,
      url: d.url,
      read: d.read,
      version: r.string(d, `dependencies["${path}"]`, 'version'),
    };
  }
  return dependencies;
}

/** `hosts` (R6 (c)): a list of host names, each valid, none repeated. */
function parseHosts(r: Reader, hostsRaw: unknown): string[] {
  if (!Array.isArray(hostsRaw) || !hostsRaw.every((h) => typeof h === 'string'))
    r.fail('hosts', 'must be a list of host names ([] for none)');
  for (const h of hostsRaw) {
    const problem = hostProblem(h);
    if (problem !== undefined) r.fail('hosts', `"${h}" ${problem}`);
  }
  if (new Set(hostsRaw).size !== hostsRaw.length) r.fail('hosts', 'names a host twice');
  return hostsRaw;
}

/** `secrets`: a list of variable names, each valid and not reserved, none repeated. */
function parseSecrets(r: Reader, secretsRaw: unknown): string[] {
  if (!Array.isArray(secretsRaw) || !secretsRaw.every((s) => typeof s === 'string' && SECRET_NAME_PATTERN.test(s)))
    r.fail('secrets', `must be a list of names matching ${String(SECRET_NAME_PATTERN)}`);
  // The compound `.every` predicate above (unlike `parseHosts`'s plain `typeof` check) is not one TypeScript infers a
  // type predicate for, so `secretsRaw` stays `any[]` without this cast.
  for (const name of secretsRaw as string[])
    if (reservedVariableName(name))
      r.fail(
        `secrets.${name}`,
        "is a name the host process or the harness sets (PATH, HOME, DOCKER_*, DYLD_*, LD_*, NODE_*, *_PROXY and the like): it may not be a module's variable",
      );
  if (new Set(secretsRaw).size !== secretsRaw.length) r.fail('secrets', 'names a secret twice');
  return secretsRaw as string[];
}

/** R11: every tool of a cloud module carries egress; a consequential tool belongs to a cloud module. */
function checkToolClasses(
  r: Reader,
  cloud: boolean,
  classes: readonly ToolClassName[],
  field: string,
  name: string,
): void {
  if (cloud && !classes.includes('egress'))
    r.fail(`${field}.classes`, `tool ${name} of a module that lists hosts must carry "egress" (R11)`);
  if (!cloud && classes.includes('consequential'))
    r.fail(
      `${field}.classes`,
      `tool ${name} is "consequential" but the module lists no host: a consequential tool changes something outside the machine (R11)`,
    );
}

/** A tool's or command's wire name is well formed for this module. */
function wireToolName(r: Reader, moduleId: string, name: string, field: string): void {
  try {
    moduleToolWireName(moduleId, name);
  } catch (error) {
    r.fail(field, (error as Error).message);
  }
}

/**
 * A capability's id (docs/plans/chat.md, "Capabilities"): lower-case words joined by dashes, at most 32 characters.
 * Accepts "web-search" and "stock-quotes"; rejects "Web", "web_search", "-web" and "".
 * https://regex101.com/?flavor=javascript&regex=%5E%5Ba-z%5D%5Ba-z0-9%5D*(-%5Ba-z0-9%5D%2B)*%24&testString=web-search
 */
const CAPABILITY_ID = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const CAPABILITY_ID_MAX = 32;
/** The most bytes of a capability's title, label or unit, and of a sentence of it. */
const CAPABILITY_NAME_BYTES = 60;
const CAPABILITY_SENTENCE_BYTES = 400;
const CAPS = ['conversation', 'day', 'month'] as const;

/** One field of a capability's settings, checked against the module's secrets and meter. */
function parseCapabilityField(
  r: Reader,
  raw: unknown,
  where: string,
  secrets: readonly string[],
  metered: boolean,
): CapabilityField {
  const kind = isObject(raw) ? raw['kind'] : undefined;
  if (kind === 'secret') {
    const o = r.closed(raw, where, ['kind', 'name', 'label', 'help']);
    const name = r.string(o, where, 'name');
    if (!secrets.includes(name)) r.fail(`${where}.name`, `"${name}" is not one of the module's secrets`);
    return {
      kind,
      name,
      label: r.promptText(r.string(o, where, 'label'), `${where}.label`, CAPABILITY_NAME_BYTES, 'a label'),
      help: r.promptText(r.string(o, where, 'help'), `${where}.help`, CAPABILITY_SENTENCE_BYTES, 'a help line'),
    };
  }
  if (kind !== 'limit') r.fail(`${where}.kind`, 'must be "secret" or "limit"');
  if (!metered) r.fail(where, 'a limit is a cap of the meter, and the module is not metered');
  const o = r.closed(raw, where, ['kind', 'cap', 'label', 'unit', 'units', 'min', 'max', 'step', 'default']);
  const cap = o['cap'];
  if (!CAPS.some((each) => each === cap)) r.fail(`${where}.cap`, 'must be "conversation", "day" or "month"');
  const whole = (n: number): boolean => Number.isInteger(n) && n >= 0;
  const min = r.number(o, where, 'min', whole, 'a whole number of at least 0');
  const max = r.number(o, where, 'max', (n) => whole(n) && n > min, 'a whole number above min');
  const step = r.number(o, where, 'step', (n) => whole(n) && n > 0, 'a whole number above 0');
  const start = r.number(
    o,
    where,
    'default',
    (n) => whole(n) && n >= min && n <= max && (n - min) % step === 0,
    'a whole number from min to max, in its steps',
  );
  if ((max - min) % step !== 0) r.fail(`${where}.max`, 'must be min plus a whole number of steps');
  const text = (key: string, what: string): string =>
    r.promptText(r.string(o, where, key), `${where}.${key}`, CAPABILITY_NAME_BYTES, what);
  return {
    kind,
    cap: cap as (typeof CAPS)[number],
    label: text('label', 'a label'),
    unit: text('unit', 'a unit'),
    units: text('units', 'a unit'),
    min,
    max,
    step,
    default: start,
  };
}

/**
 * Each limit's most, at the module's price, within its approved cap: a slider offers nothing the meter would refuse.
 * Tavily's: 3,125 searches × $0.008 is the approved $25.
 */
function limitsWithinApproval(r: Reader, settings: readonly CapabilityField[], cost: CostModel): void {
  if (cost.model !== 'metered') return;
  const unitUsd = cost.perCall === undefined ? 0 : cost.perCall.units * cost.perCall.unitUsd;
  const approved = cost.approved?.capUsd ?? 0;
  settings.forEach((field, i) => {
    // A cent's millionth of rounding is no overspend: 3,125 × 0.008 is 25.000000000000004 in a double.
    if (field.kind === 'limit' && field.max * unitUsd > approved + MICRO_USD)
      r.fail(
        `capability.settings[${String(i)}].max`,
        `${String(field.max)} at ${String(unitUsd)} USD is over the module's approved cap of ${String(approved)} USD`,
      );
  });
}
const MICRO_USD = 1e-6;

/**
 * A ToolModule's `capability` (docs/plans/chat.md, "Capabilities"): closed; its settings name only the module's own
 * secrets and, for a metered module, the meter's caps, none twice; its test calls one of its own tools.
 */
function parseCapability(
  r: Reader,
  raw: unknown,
  secrets: readonly string[],
  tools: readonly ModuleToolDeclaration[],
  cost: CostModel,
): CapabilityDeclaration {
  const o = r.closed(raw, 'capability', ['id', 'title', 'enables', 'offWords', 'settings', 'test'], ['test']);
  const id = r.string(o, 'capability', 'id', CAPABILITY_ID);
  if (id.length > CAPABILITY_ID_MAX) r.fail('capability.id', `is over ${String(CAPABILITY_ID_MAX)} characters`);
  const sentence = (key: string, max: number, what: string): string =>
    r.promptText(r.string(o, 'capability', key), `capability.${key}`, max, what);
  const settingsRaw = o['settings'];
  if (!Array.isArray(settingsRaw)) r.fail('capability.settings', 'must be a list of fields');
  const metered = cost.model === 'metered';
  const settings = settingsRaw.map((field, i) =>
    parseCapabilityField(r, field, `capability.settings[${String(i)}]`, secrets, metered),
  );
  limitsWithinApproval(r, settings, cost);
  const keys = settings.map((field) => (field.kind === 'secret' ? `secret ${field.name}` : `limit ${field.cap}`));
  const twice = keys.find((key, i) => keys.indexOf(key) !== i);
  if (twice !== undefined) r.fail('capability.settings', `names ${twice} twice`);
  const missing = secrets.filter((name) => !keys.includes(`secret ${name}`));
  if (missing.length > 0) r.fail('capability.settings', `has no field for the secret ${missing.join(', ')}`);
  if (metered && CAPS.some((cap) => !keys.includes(`limit ${cap}`)))
    r.fail('capability.settings', 'a metered module has a field for each of the three caps');
  const test = o['test'] === undefined ? undefined : parseCapabilityTest(r, o['test'], tools);
  return {
    id,
    title: sentence('title', CAPABILITY_NAME_BYTES, 'a title'),
    enables: sentence('enables', CAPABILITY_SENTENCE_BYTES, 'a sentence'),
    offWords: sentence('offWords', CAPABILITY_SENTENCE_BYTES, 'a sentence'),
    settings,
    ...(test === undefined ? {} : { test }),
  };
}

/** A capability's test: one of the module's own tools, its arguments an object, a button's words and its cost in words. */
function parseCapabilityTest(
  r: Reader,
  raw: unknown,
  tools: readonly ModuleToolDeclaration[],
): NonNullable<CapabilityDeclaration['test']> {
  const o = r.closed(raw, 'capability.test', ['tool', 'arguments', 'label', 'says']);
  const tool = r.string(o, 'capability.test', 'tool');
  const declared = tools.find((each) => each.name === tool);
  if (declared === undefined) r.fail('capability.test.tool', `"${tool}" is not one of its tools`);
  const args = o['arguments'];
  if (!isObject(args)) r.fail('capability.test.arguments', 'must be an object');
  // The test's arguments are the tool's, checked as a call's are, so a broken test is refused here and not at a press.
  const problem = argumentsProblem(declared.parameters, args);
  if (problem !== null) r.fail('capability.test.arguments', problem);
  return {
    tool,
    arguments: args,
    label: r.promptText(
      r.string(o, 'capability.test', 'label'),
      'capability.test.label',
      CAPABILITY_NAME_BYTES,
      'a label',
    ),
    says: r.promptText(
      r.string(o, 'capability.test', 'says'),
      'capability.test.says',
      CAPABILITY_SENTENCE_BYTES,
      'a sentence',
    ),
  };
}

/** A ToolModule's own fields: its tools, and its capability when it declares one (docs/plans/chat.md, "Capabilities"). */
function parseToolModule(r: Reader, o: Obj, idRaw: string, cloud: boolean, base: ManifestBase): ToolModuleManifest {
  const tools = parseToolModuleTools(r, o, idRaw, cloud);
  const capability =
    o['capability'] === undefined ? undefined : parseCapability(r, o['capability'], base.secrets, tools, base.cost);
  return { ...base, kind: 'ToolModule', tools, ...(capability === undefined ? {} : { capability }) };
}

/** A ToolModule's `tools` (R2, R10, R11, R34): non-empty, each checked, no name twice. */
function parseToolModuleTools(r: Reader, o: Obj, idRaw: string, cloud: boolean): readonly ModuleToolDeclaration[] {
  const tools = o['tools'];
  if (!Array.isArray(tools) || tools.length === 0) r.fail('tools', 'must be a non-empty list');
  const parsed = tools.map((t, i) => toolDeclaration(r, t, `tools[${String(i)}]`));
  parsed.forEach((t, i) => {
    checkToolClasses(r, cloud, t.classes, `tools[${String(i)}]`, t.name);
    wireToolName(r, idRaw, t.name, `tools[${String(i)}].name`);
  });
  if (new Set(parsed.map((t) => t.name)).size !== parsed.length) r.fail('tools', 'declares a name twice');
  return parsed;
}

/** A ModelProvider's `models` (R20): non-empty, each checked, no name twice, and it lists the vendor's hosts. */
function parseModelProviderModels(r: Reader, o: Obj, cloud: boolean): readonly ProviderModel[] {
  const models = o['models'];
  if (!Array.isArray(models) || models.length === 0) r.fail('models', 'must be a non-empty list');
  const parsed = models.map((m, i) => providerModel(r, m, `models[${String(i)}]`));
  if (new Set(parsed.map((m) => m.name)).size !== parsed.length) r.fail('models', 'declares a name twice');
  if (!cloud) r.fail('hosts', "a provider serves models from a vendor, so it lists the vendor's hosts");
  return parsed;
}

/** A command plugin's `executable.archives` (R28): at least one architecture, each entry's file not already named. */
function parseExecutableArchives(
  r: Reader,
  ex: Obj,
  files: Record<string, string>,
): Partial<Record<Architecture, ArchiveEntry>> {
  const archivesRaw = ex['archives'];
  if (archivesRaw === undefined) r.fail('executable.archives', 'missing');
  if (!isObject(archivesRaw) || Object.keys(archivesRaw).length === 0)
    r.fail('executable.archives', `must map at least one of ${ARCHITECTURES.join(', ')} to {url, sha256, file}`);
  const archives: Partial<Record<Architecture, ArchiveEntry>> = {};
  for (const [arch, value] of Object.entries(archivesRaw)) {
    if (!(ARCHITECTURES as readonly string[]).includes(arch))
      r.fail(`executable.archives.${arch}`, `is not one of ${ARCHITECTURES.join(', ')}`);
    const a = r.closed(value, `executable.archives.${arch}`, ['url', 'sha256', 'file']);
    const fileName = r.string(a, `executable.archives.${arch}`, 'file', ARCHIVE_FILE_PATTERN);
    // The install record, .asha-install.json, never gets here: its leading "." fails ARCHIVE_FILE_PATTERN above.
    if (fileName === MANIFEST_FILE || Object.hasOwn(files, fileName)) {
      const already = Object.hasOwn(files, fileName)
        ? 'a path in the per-file list'
        : `${fileName}, which the module's directory holds itself`;
      r.fail(`executable.archives.${arch}.file`, `"${fileName}" is ${already}`);
    }
    archives[arch as Architecture] = {
      url: r.url(a, `executable.archives.${arch}`, 'url'),
      sha256: r.string(a, `executable.archives.${arch}`, 'sha256', SHA256),
      file: fileName,
    };
  }
  return archives;
}

/** A command plugin's `executable.env` (R33): fixed variables, none reserved, none a declared secret. */
function parseExecutableEnv(r: Reader, ex: Obj, secrets: readonly string[]): Record<string, string> {
  const envRaw = ex['env'] ?? {};
  if (!isObject(envRaw)) r.fail('executable.env', 'must be an object of name → value');
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(envRaw)) {
    if (!ENV_NAME.test(name)) r.fail(`executable.env.${name}`, `is not a variable name (${String(ENV_NAME)})`);
    if (reservedVariableName(name))
      r.fail(
        `executable.env.${name}`,
        "is a name the host process or the harness sets (PATH, HOME, DOCKER_*, DYLD_*, LD_*, NODE_*, *_PROXY and the like): it may not be a module's variable",
      );
    if (secrets.includes(name))
      r.fail(`executable.env.${name}`, 'is a secret: its value comes from the store, never the manifest');
    if (typeof value !== 'string') r.fail(`executable.env.${name}`, 'must be a string');
    env[name] = value;
  }
  return env;
}

/** A CommandTool's `commands` (R28, R31): non-empty, each checked, no name twice. */
function parseCommandToolCommands(r: Reader, o: Obj, idRaw: string, cloud: boolean): readonly CommandDeclaration[] {
  const commands = o['commands'];
  if (!Array.isArray(commands) || commands.length === 0) r.fail('commands', 'must be a non-empty list');
  const parsedCommands = commands.map((c, i) => commandDeclaration(r, c, `commands[${String(i)}]`));
  parsedCommands.forEach((c, i) => {
    checkToolClasses(r, cloud, c.classes, `commands[${String(i)}]`, c.name);
    wireToolName(r, idRaw, c.name, `commands[${String(i)}].name`);
  });
  if (new Set(parsedCommands.map((c) => c.name)).size !== parsedCommands.length)
    r.fail('commands', 'declares a name twice');
  return parsedCommands;
}

/** The CommandTool branch of `parseModuleManifest`: its `executable` and its `commands`. */
function parseCommandToolManifest(
  r: Reader,
  o: Obj,
  idRaw: string,
  cloud: boolean,
  base: ManifestBase,
  files: Record<string, string>,
  secrets: readonly string[],
): CommandToolManifest {
  const ex = r.closed(
    o['executable'],
    'executable',
    ['name', 'version', 'licence', 'signature', 'archives', 'env'],
    ['env'],
  );
  const sig = r.closed(ex['signature'], 'executable.signature', ['method', 'fingerprint', 'verifiedBy', 'date']);
  const archives = parseExecutableArchives(r, ex, files);
  const env = parseExecutableEnv(r, ex, secrets);
  const exLicence = r.licence(ex['licence'], 'executable.licence');
  const commands = parseCommandToolCommands(r, o, idRaw, cloud);
  return {
    ...base,
    kind: 'CommandTool',
    executable: {
      name: r.string(ex, 'executable', 'name', /^[a-z0-9][a-z0-9._-]{0,63}$/),
      version: r.string(ex, 'executable', 'version'),
      licence: { id: exLicence.id, url: exLicence.url, read: exLicence.read },
      signature: {
        method: r.string(sig, 'executable.signature', 'method'),
        fingerprint: r.string(sig, 'executable.signature', 'fingerprint'),
        verifiedBy: r.string(sig, 'executable.signature', 'verifiedBy'),
        date: r.string(sig, 'executable.signature', 'date', DATE),
      },
      archives,
      env,
    },
    commands,
  };
}

/** One `python[]` entry (3d-modeler R1), its paths checked against `files`. */
function pythonEnvironment(
  r: Reader,
  raw: unknown,
  field: string,
  files: Record<string, string>,
): PythonEnvironmentDeclaration {
  const o = r.closed(
    raw,
    field,
    ['id', 'mode', 'python', 'lock', 'licences', 'limits', 'memoryGiB', 'serve', 'job', 'models'],
    ['limits', 'memoryGiB', 'serve', 'job', 'models'],
  );
  const id = r.string(o, field, 'id', PYTHON_ENV_ID_PATTERN);
  const imageProblem = imageNameProblem(id, `asha-env-<pack>-${id}`);
  if (imageProblem !== undefined) r.fail(`${field}.id`, imageProblem);
  const mode = o['mode'];
  if (mode !== 'container' && mode !== 'host') r.fail(`${field}.mode`, 'must be "container" or "host"');
  const python = o['python'];
  if (python !== '3.13' && python !== '3.14') r.fail(`${field}.python`, 'must be "3.13" or "3.14"');
  const inFiles = (path: string, key: string): void => {
    const problem = moduleFilePathProblem(path);
    if (problem !== undefined) r.fail(`${field}.${key}`, `"${path}" ${problem}`);
    if (!Object.hasOwn(files, path)) r.fail(`${field}.${key}`, `"${path}" is not in files`);
  };
  const lock = r.string(o, field, 'lock');
  inFiles(lock, 'lock');
  const licences = r.string(o, field, 'licences');
  inFiles(licences, 'licences');
  if (mode === 'container') {
    if (o['models'] !== undefined)
      r.fail(`${field}.models`, 'a container environment loads no catalogue model (Answered 93)');
    return { id, mode, python, lock, licences, limits: containerLimits(r, o, field) };
  }
  const host = hostEnvironment(r, o, field, inFiles);
  const models = o['models'] === undefined ? undefined : jobModels(r, o['models'], field, host.job !== undefined);
  return { id, mode, python, lock, licences, ...host, ...(models === undefined ? {} : { models }) };
}

/** The most catalogue models a host job environment may declare (model-training-team Answered 93). */
const JOB_MODELS_MAX = 8;

/**
 * A host job environment's `models` (model-training-team Answered 93), at `<field>.models`: 1 to 8 catalogue ids, none
 * twice, on an environment that declares `job.entry`. That each is a catalogue entry of the pack's or the tree's, and
 * pinned, is the install's; that the user agreed to its licence, the launch's.
 */
function jobModels(r: Reader, raw: unknown, field: string, hasJob: boolean): readonly string[] {
  if (
    !Array.isArray(raw) ||
    raw.length < 1 ||
    raw.length > JOB_MODELS_MAX ||
    !raw.every((m) => typeof m === 'string' && CATALOGUE_ID.test(m)) ||
    new Set(raw).size !== raw.length
  )
    r.fail(
      `${field}.models`,
      `must be a list of 1 to ${String(JOB_MODELS_MAX)} catalogue ids matching ${String(CATALOGUE_ID)}, none twice`,
    );
  if (!hasJob)
    r.fail(
      `${field}.models`,
      "only a host environment that declares job.entry declares models: they are its jobs' (Answered 93)",
    );
  return raw as string[];
}

/**
 * A `host` environment's own keys at `field`: its `memoryGiB`, `serve` and `job`, refusing container limits. One with
 * no server names job code and declares no `memoryGiB` (resource-scheduler R14, Answered 15 and 17).
 */
function hostEnvironment(
  r: Reader,
  o: Obj,
  field: string,
  inFiles: (path: string, key: string) => void,
): Pick<PythonEnvironmentDeclaration, 'memoryGiB' | 'serve' | 'job'> {
  if (o['limits'] !== undefined)
    r.fail(`${field}.limits`, "a host environment's bound is its memoryGiB (R11), not container limits (R6)");
  // A host environment may leave out its server exactly when it names job code (resource-scheduler R14, its
  // Answered 15): it then starts no server, and each of its commands is a job (checked with the commands).
  if (o['serve'] === undefined && o['job'] === undefined)
    r.fail(`${field}.serve`, 'a host environment names the pack code its server runs (R7)');
  const job = o['job'] === undefined ? undefined : packEntry(r, o['job'], `${field}.job`, inFiles);
  if (o['serve'] === undefined) {
    // Such an environment holds nothing of its own, so it declares no memoryGiB (resource-scheduler Answered 17).
    if (o['memoryGiB'] !== undefined)
      r.fail(
        `${field}.memoryGiB`,
        'an environment that runs jobs alone starts no server, so it declares no memoryGiB; each of its jobs is counted when it starts (resource-scheduler R14)',
      );
    return job === undefined ? {} : { job };
  }
  const memoryGiB = r.number(o, field, 'memoryGiB', (n) => Number.isInteger(n) && n >= 1, 'a positive integer of GiB');
  const serve = packEntry(r, o['serve'], `${field}.serve`, inFiles);
  return { memoryGiB, serve, ...(job === undefined ? {} : { job }) };
}

/** A `container` environment's limits (R6), refusing a host environment's keys; the defaults are 1 GiB and 1 CPU. */
function containerLimits(r: Reader, o: Obj, field: string): { readonly memoryGiB: number; readonly cpus: number } {
  if (o['memoryGiB'] !== undefined)
    r.fail(`${field}.memoryGiB`, "a container environment's memory is limits.memoryGiB (R6)");
  if (o['serve'] !== undefined) r.fail(`${field}.serve`, 'a container environment runs no server of its own (R5)');
  if (o['job'] !== undefined)
    r.fail(`${field}.job`, 'a container environment runs no job (docs/plans/archive/resource-scheduler.md R14)');
  const l = r.closed(o['limits'] ?? { memoryGiB: 1, cpus: 1 }, `${field}.limits`, ['memoryGiB', 'cpus']);
  return {
    memoryGiB: r.number(l, `${field}.limits`, 'memoryGiB', isLimit(1, 8), 'an integer in 1..8'),
    cpus: r.number(l, `${field}.limits`, 'cpus', isLimit(1, 4), 'an integer in 1..4'),
  };
}

/** A host environment's `serve` or `job` block at `field`: `{entry}`, a file of the pack. */
function packEntry(
  r: Reader,
  raw: unknown,
  field: string,
  inFiles: (path: string, key: string) => void,
): { readonly entry: string } {
  const o = r.closed(raw, field, ['entry']);
  const entry = r.string(o, field, 'entry');
  inFiles(entry, `${field.slice(field.lastIndexOf('.') + 1)}.entry`);
  return { entry };
}

/** A job's disk and floor bounds in GiB (docs/plans/archive/resource-scheduler.md R14). */
const JOB_DISK_GIB = { lo: 0, hi: 4096 } as const;
const JOB_FLOOR_GIB = { lo: 1, hi: 256 } as const;

/**
 * A pack command's `job` block (resource-scheduler R14), at `<where>.job`: its keys closed, `gpu`, `resumable`,
 * `diskGiB` and `floorGiB` required, `peakGiB` required without a ladder and refused with one; only in a `host`
 * environment that declares `job.entry`.
 */
function commandJob(
  r: Reader,
  raw: unknown,
  where: string,
  ctx: { readonly env: PythonEnvironmentDeclaration; readonly laddered: boolean },
): CommandJob {
  const field = `${where}.job`;
  if (ctx.env.mode === 'container')
    r.fail(field, `a command of container environment "${ctx.env.id}" is not a job (R14)`);
  if (ctx.env.job === undefined)
    r.fail(field, `environment "${ctx.env.id}" declares no job.entry, so none of its commands is a job (R14)`);
  const o = r.closed(raw, field, ['gpu', 'resumable', 'diskGiB', 'floorGiB', 'peakGiB'], ['peakGiB']);
  const flag = (key: string): boolean => {
    const value = o[key];
    if (typeof value !== 'boolean') r.fail(`${field}.${key}`, 'must be true or false');
    return value;
  };
  const gpu = flag('gpu');
  const resumable = flag('resumable');
  const diskGiB = r.number(
    o,
    field,
    'diskGiB',
    isLimit(JOB_DISK_GIB.lo, JOB_DISK_GIB.hi),
    `an integer in ${String(JOB_DISK_GIB.lo)}..${String(JOB_DISK_GIB.hi)}`,
  );
  const floorGiB = r.number(
    o,
    field,
    'floorGiB',
    isLimit(JOB_FLOOR_GIB.lo, JOB_FLOOR_GIB.hi),
    `an integer in ${String(JOB_FLOOR_GIB.lo)}..${String(JOB_FLOOR_GIB.hi)}`,
  );
  if (ctx.laddered) {
    if (o['peakGiB'] !== undefined)
      r.fail(`${field}.peakGiB`, "a laddered job's peak is its called rung's peakGiB, so it declares none (R14)");
    return { gpu, resumable, diskGiB, floorGiB };
  }
  if (o['peakGiB'] === undefined) r.fail(`${field}.peakGiB`, 'is required: the command has no ladder (R14)');
  const peakGiB = r.number(
    o,
    field,
    'peakGiB',
    (n) => n > 0 && n <= MAX_RUNG_PEAK_GIB && oneDecimal(n),
    `a number of GiB in (0, ${String(MAX_RUNG_PEAK_GIB)}] with at most one decimal`,
  );
  return { gpu, resumable, diskGiB, floorGiB, peakGiB };
}

/**
 * Every `job` and `jobs` argument (resource-scheduler R15, R15a) names a job command of this pack, and is an argument
 * of a job command: its value is a succeeded job of that command, or a list of them, given to a new job's `in/`.
 */
function checkJobArguments(r: Reader, commands: readonly TeamPackCommandDeclaration[]): void {
  commands.forEach((command, i) => {
    for (const [name, arg] of Object.entries(command.arguments)) {
      if (arg.type !== 'job' && arg.type !== 'jobs') continue;
      const field = `commands[${String(i)}].arguments.${name}`;
      if (command.job === undefined) r.fail(field, `is a job argument, and ${command.name} is not a job (R15)`);
      const named = commands.find((c) => c.name === arg.command);
      if (named?.job === undefined)
        r.fail(`${field}.command`, `"${arg.command}" is not a job command of this pack (R15)`);
    }
  });
}

/**
 * An `engineTool` argument stands only in a `host` environment's command (docs/plans/archive/model-builds.md R26): its value
 * is a path of this host, which names nothing in a container.
 */
function checkEngineToolHost(
  r: Reader,
  cmd: CommandDeclaration,
  env: PythonEnvironmentDeclaration,
  where: string,
): void {
  if (env.mode === 'host') return;
  const name = Object.keys(cmd.arguments).find((k) => cmd.arguments[k]?.type === 'engineTool');
  if (name !== undefined)
    r.fail(
      `${where}.arguments.${name}`,
      "an engineTool argument stands only in a host environment's command: its value is a path on this host (model-builds R26)",
    );
}

/** A pack's own engine file and its record (docs/plans/archive/model-builds.md R27): `engines/<id>.json`, `engines/analyses/<id>.md`. */
const PACK_ENGINE_FILE = /^engines\/([a-z0-9][a-z0-9._-]{0,63})\.json$/;
const PACK_ENGINE_RECORD = /^engines\/analyses\/([a-z0-9][a-z0-9._-]{0,63})\.md$/;

/**
 * A pack's `engines/` files (docs/plans/archive/model-builds.md R27): only engine files and their records, each with the
 * other, and each engine named by an `engineTool` argument of the pack. The engine files' contents, and which
 * engines an argument may name, are checked where the engines are read (src/daemon/definitions/engines.ts, packEngineTools).
 */
function checkPackEngineFiles(
  r: Reader,
  files: Readonly<Record<string, string>>,
  commands: readonly CommandDeclaration[],
): void {
  const named = new Set(
    commands.flatMap((c) => Object.values(c.arguments).flatMap((a) => (a.type === 'engineTool' ? [a.engine] : []))),
  );
  for (const path of Object.keys(files).filter((p) => p.startsWith('engines/'))) {
    const engine = PACK_ENGINE_FILE.exec(path)?.[1];
    const record = PACK_ENGINE_RECORD.exec(path)?.[1];
    const field = `files["${path}"]`;
    if (engine !== undefined) {
      if (!Object.hasOwn(files, `engines/analyses/${engine}.md`))
        r.fail(field, `its record engines/analyses/${engine}.md is not in files (model-builds R27)`);
      if (!named.has(engine)) r.fail(field, 'is named by no engineTool argument of this pack (model-builds R27)');
    } else if (record !== undefined) {
      if (!Object.hasOwn(files, `engines/${record}.json`))
        r.fail(field, `its engine engines/${record}.json is not in files (model-builds R27)`);
    } else
      r.fail(field, "a pack's engines/ holds only engines/<id>.json and engines/analyses/<id>.md (model-builds R27)");
  }
}

/** The integer bounds check {@link pythonEnvironment}'s limits are held to, named for its rule text. */
function isLimit(min: number, max: number): (n: number) => boolean {
  return (n) => Number.isInteger(n) && n >= min && n <= max;
}

/** A rung's `peakGiB` bound (docs/plans/archive/image-generation.md R2): above 0, at most this. */
const MAX_RUNG_PEAK_GIB = 1024;
/** A rung's `summary` bound, in characters (code points), every one visible (R2). */
const MAX_RUNG_SUMMARY_CHARS = 160;
/**
 * A catalogue entry's id, as the definitions read it (`catalogue/<id>.json`): "z-image-turbo-vae" matches, "-x" does
 * not (https://regex101.com/?regex=%5E%5Ba-z0-9%5D%5Ba-z0-9._-%5D*%24&testString=z-image-turbo-vae%0A-x).
 */
const CATALOGUE_ID = /^[a-z0-9][a-z0-9._-]*$/;

/** Whether `n` is written with at most one decimal (R2's `peakGiB`): 9.6 is, 9.65 is not. */
function oneDecimal(n: number): boolean {
  return Number(n.toFixed(1)) === n;
}

/** What {@link commandLadder} checks a ladder against: its command, the pack's files, and its environment's mode. */
interface LadderContext {
  readonly command: CommandDeclaration;
  readonly files: Readonly<Record<string, string>>;
  readonly containerEnv: boolean;
}

/** One rung of a ladder (R2), at `field`. */
function ladderRung(r: Reader, raw: unknown, field: string, ctx: LadderContext): LadderRung {
  const o = r.closed(raw, field, ['value', 'peakGiB', 'benchmarkSeconds', 'steps', 'summary', 'models']);
  const value = r.string(o, field, 'value');
  // The telemetry sample names a loaded pipeline by its rung's value and its summary's name (review M1 of 00b42c194):
  // a pack that installs is one whose every rung the sample can name.
  if (!MODEL_ID.test(value))
    r.fail(
      `${field}.value`,
      `must be lower-case letters, digits, dots, dashes and underscores, 1 to 128, the first a letter or digit, matching ${String(MODEL_ID)}: the telemetry sample names a loaded pipeline by it`,
    );
  const peakGiB = r.number(
    o,
    field,
    'peakGiB',
    (n) => n > 0 && n <= MAX_RUNG_PEAK_GIB && oneDecimal(n),
    `a number of GiB in (0, ${String(MAX_RUNG_PEAK_GIB)}] with at most one decimal`,
  );
  const benchmarkSeconds = r.number(
    o,
    field,
    'benchmarkSeconds',
    (n) => Number.isSafeInteger(n) && n > 0,
    'a positive safe integer',
  );
  const steps = r.number(o, field, 'steps', (n) => Number.isSafeInteger(n) && n > 0, 'a positive safe integer');
  const summary = r.string(o, field, 'summary');
  const chars = [...new Intl.Segmenter().segment(summary)].length;
  if (chars > MAX_RUNG_SUMMARY_CHARS)
    r.fail(
      `${field}.summary`,
      `must be 1 to ${String(MAX_RUNG_SUMMARY_CHARS)} visible characters, and is ${String(chars)}`,
    );
  if (hasInvisible(summary))
    r.fail(
      `${field}.summary`,
      `holds an invisible or direction-changing character (${invisibleIn(summary).join(', ')})`,
    );
  const name = rungName(summary);
  if (!displayNameOk(name))
    r.fail(
      `${field}.summary`,
      `names the rung ${JSON.stringify(name)} by its words before the first colon or comma, which must be 1 to ${String(RUNG_NAME_MAX)} characters with no slash, backslash or control character`,
    );
  const models = o['models'];
  if (!Array.isArray(models) || !models.every((m) => typeof m === 'string' && CATALOGUE_ID.test(m)))
    r.fail(`${field}.models`, `must be a list of catalogue ids matching ${String(CATALOGUE_ID)}`);
  const ids = models as string[];
  if (new Set(ids).size !== ids.length) r.fail(`${field}.models`, 'names an entry twice');
  if (ctx.containerEnv && ids.length > 0)
    r.fail(`${field}.models`, 'a container environment loads no catalogue model: it must be []');
  const missing = ids.find((id) => !Object.hasOwn(ctx.files, `catalogue/${id}.json`));
  if (missing !== undefined) r.fail(`${field}.models`, `"catalogue/${missing}.json" is not in files`);
  return { value, peakGiB, benchmarkSeconds, steps, summary, models: ids };
}

/**
 * A pack command's `ladder` (docs/plans/archive/image-generation.md R2), at `field`: its `argument` one of the command's
 * required enum arguments whose values are the rungs' values, element for element; its `default` one of them; at
 * least one rung. Every refusal names the command's field.
 */
function commandLadder(r: Reader, raw: unknown, field: string, ctx: LadderContext): CommandLadder {
  const o = r.closed(raw, field, ['argument', 'default', 'rungs']);
  const argument = r.string(o, field, 'argument');
  const declared = Object.hasOwn(ctx.command.arguments, argument) ? ctx.command.arguments[argument] : undefined;
  if (declared?.type !== 'enum' || !ctx.command.required.includes(argument))
    r.fail(
      `${field}.argument`,
      `"${argument}" is not one of command ${ctx.command.name}'s required arguments of type enum`,
    );
  const rungsRaw = o['rungs'];
  if (!Array.isArray(rungsRaw) || rungsRaw.length === 0)
    r.fail(`${field}.rungs`, 'must be a list of at least one rung');
  const rungs = rungsRaw.map((rung, i) => ladderRung(r, rung, `${field}.rungs[${String(i)}]`, ctx));
  const values = rungs.map((rung) => rung.value);
  const enumValues = declared.values;
  if (enumValues.length !== values.length || enumValues.some((v, i) => v !== values[i]))
    r.fail(
      `${field}.rungs`,
      `their values ${JSON.stringify(values)} must equal argument ${argument}'s values ${JSON.stringify(enumValues)}, element for element`,
    );
  const fallback = r.string(o, field, 'default');
  if (!values.includes(fallback)) r.fail(`${field}.default`, `"${fallback}" is not one of the rungs' values`);
  return { argument, default: fallback, rungs };
}

/**
 * The environment's floor (image-generation R2, R3): in an environment where one command declares a ladder, every
 * command declares one; and a `host` environment's `memoryGiB` is `ceil(max over its commands of the least rung
 * peakGiB)` — the least it must hold for every command to have a rung — refused naming both numbers otherwise.
 */
function checkLadderFloor(
  r: Reader,
  env: PythonEnvironmentDeclaration,
  field: string,
  all: readonly TeamPackCommandDeclaration[],
): void {
  const commands = all.filter((c) => c.env === env.id);
  const laddered = commands.filter((c) => c.ladder !== undefined);
  if (laddered.length === 0) return;
  const bare = commands.find((c) => c.ladder === undefined);
  if (bare !== undefined)
    r.fail(
      `commands[${String(all.indexOf(bare))}].ladder`,
      `environment ${env.id}'s command ${present(laddered[0], 'a laddered command').name} declares a ladder, so every command of it declares one`,
    );
  // An environment with no server holds no floor (resource-scheduler Answered 17): a laddered job's floor is 0.
  if (env.mode !== 'host' || env.serve === undefined) return;
  const floor = Math.ceil(
    Math.max(...laddered.map((c) => Math.min(...present(c.ladder, 'a laddered command').rungs.map((g) => g.peakGiB)))),
  );
  if (env.memoryGiB !== floor)
    r.fail(
      `${field}.memoryGiB`,
      `is ${String(env.memoryGiB)}, and must be the ladders' floor ${String(floor)}: the least rung peak of each command, the largest of those, rounded up (docs/plans/archive/image-generation.md R3)`,
    );
}

/**
 * The package registries a TeamPack may list in `hosts` (docs/plans/archive/coding-team.md R35), a closed set the harness
 * holds: only a coding team's fetch container reaches them, through the egress proxy (R36, R37).
 */
export const PACK_REGISTRY_HOSTS: readonly string[] = ['registry.npmjs.org', 'pypi.org', 'files.pythonhosted.org'];

/** A TeamPack's `hosts` (3d-modeler R1, coding-team R35): none, or names of PACK_REGISTRY_HOSTS, none twice. */
function packHosts(r: Reader, raw: unknown): string[] {
  if (!Array.isArray(raw) || !raw.every((h) => typeof h === 'string'))
    r.fail('hosts', 'must be a list of host names ([] for none)');
  const stranger = raw.find((h) => !PACK_REGISTRY_HOSTS.includes(h));
  if (stranger !== undefined)
    r.fail(
      'hosts',
      `"${stranger}" is not a package registry a team pack may list: ${PACK_REGISTRY_HOSTS.join(', ')} (docs/plans/archive/coding-team.md R35)`,
    );
  if (new Set(raw).size !== raw.length) r.fail('hosts', 'names a host twice');
  return raw;
}

/** A TeamPack's manifest (3d-modeler R1) from the already-read `files`, `version` and `licence`. */
function parseTeamPackManifest(
  r: Reader,
  o: Obj,
  id: string,
  version: string,
  files: Record<string, string>,
  licence: LicenceRecord,
): TeamPackManifest {
  if (!Object.hasOwn(files, 'team.json')) r.fail('files', 'a team pack holds team.json, and it is not in files (R1)');
  const hosts = packHosts(r, o['hosts']);
  const secrets = o['secrets'];
  if (!Array.isArray(secrets) || secrets.length > 0) r.fail('secrets', 'must be [] (R1: a pack holds no secret)');
  const costRaw = o['cost'];
  if (!isObject(costRaw) || costRaw['model'] !== 'local')
    r.fail('cost.model', 'a team pack\'s cost model is "local" (R1: its models run on this host)');
  r.closed(costRaw, 'cost', ['model']);
  const pythonRaw = o['python'];
  if (!Array.isArray(pythonRaw)) r.fail('python', 'must be a list of environments');
  const envs = pythonRaw.map((p, i) => pythonEnvironment(r, p, `python[${String(i)}]`, files));
  if (new Set(envs.map((e) => e.id)).size !== envs.length) r.fail('python', 'names an id twice');
  const byId = new Map(envs.map((e) => [e.id, e]));
  const commandsRaw = o['commands'];
  if (!Array.isArray(commandsRaw)) r.fail('commands', 'must be a list of commands');
  const commands = commandsRaw.map((c, i): TeamPackCommandDeclaration => {
    const where = `commands[${String(i)}]`;
    // The ladder is a pack command's own (image-generation R2), read after the CommandTool shape it refers to.
    // So is a job's block (resource-scheduler R14), which also sets how long the command may run.
    const { ladder: ladderRaw, job: jobRaw, ...shape } = isObject(c) ? c : { ladder: undefined, job: undefined };
    const cmd = commandDeclaration(r, isObject(c) ? shape : c, where, {
      extraKeys: ['env'],
      prefixWord: PACK_PREFIX_WORD,
      allowEmptyPrefix: true,
      ...(jobRaw === undefined ? {} : { maxTimeoutMs: MAX_JOB_TIMEOUT_MS }),
    });
    // The checks every other kind's tools and commands get (the code review's R5-DESIGN-010): a pack lists no host,
    // so no command of it is consequential; and its wire name, <id>__<name>, fits, refused here naming the field
    // rather than at a launch.
    checkToolClasses(r, false, cmd.classes, where, cmd.name);
    wireToolName(r, id, cmd.name, `${where}.name`);
    const env = byId.get(cmd.env ?? '');
    if (env === undefined) r.fail(`${where}.env`, `"${String(cmd.env)}" is not one of python[]'s ids`);
    else if (env.mode === 'container' && cmd.prefix.length === 0)
      r.fail(`${where}.prefix`, `a command of container environment "${env.id}" names its prefix (R5)`);
    else if (env.mode === 'host' && cmd.prefix.length > 0)
      r.fail(`${where}.prefix`, `a command of host environment "${env.id}" carries no prefix: its server runs it (R7)`);
    else checkEngineToolHost(r, cmd, env, where);
    const ladder =
      ladderRaw === undefined
        ? undefined
        : commandLadder(r, ladderRaw, `${where}.ladder`, {
            command: cmd,
            files,
            containerEnv: env.mode === 'container',
          });
    if (jobRaw === undefined && env.mode === 'host' && env.serve === undefined)
      r.fail(
        `${where}.job`,
        `is required: environment "${env.id}" runs no server, so each of its commands is a job (R14)`,
      );
    const job =
      jobRaw === undefined ? undefined : commandJob(r, jobRaw, where, { env, laddered: ladder !== undefined });
    return {
      ...cmd,
      env: present(cmd.env, 'the env of a pack command (read above)'),
      ...(ladder === undefined ? {} : { ladder }),
      ...(job === undefined ? {} : { job }),
    };
  });
  checkJobArguments(r, commands);
  checkPackEngineFiles(r, files, commands);
  if (new Set(commands.map((c) => c.name)).size !== commands.length) r.fail('commands', 'declares a name twice');
  envs.forEach((env, i) => {
    checkLadderFloor(r, env, `python[${String(i)}]`, commands);
  });
  const notice = packNotice(r, o);
  const runModels = o['runModels'] === undefined ? undefined : runModelsGrant(r, o['runModels'], commands);
  const app = packApp(o);
  return {
    id,
    version,
    files,
    licence: { id: licence.id, url: licence.url, read: licence.read },
    hosts,
    secrets: [],
    cost: { model: 'local' },
    kind: 'TeamPack',
    python: envs,
    commands,
    ...(notice === undefined ? {} : { notice }),
    ...(runModels === undefined ? {} : { runModels }),
    ...(app === undefined ? {} : { app: app.app }),
  };
}

/**
 * A pack's `runModels` (docs/plans/archive/model-training-team.md R33): a closed object {member, commands, bases}, `member` a
 * member name, `commands` 1 to 4 of this manifest's commands, each with a `job` block — so that only a job's sealed output
 * is ever served; every environment's lock is hash-pinned by its parse — and `bases` 1 to 8 catalogue ids, none twice.
 * That the member is the team's, a scripted image's, and each base a `chat` entry with a recorded peak, are the load's.
 */
function runModelsGrant(r: Reader, raw: unknown, commands: readonly TeamPackCommandDeclaration[]): RunModelsGrant {
  const o = r.closed(raw, 'runModels', ['member', 'commands', 'bases']);
  const member = r.string(o, 'runModels', 'member', NAME_PATTERN);
  const names = o['commands'];
  if (
    !Array.isArray(names) ||
    names.length < 1 ||
    names.length > RUN_MODELS_MAX_COMMANDS ||
    !names.every((n) => typeof n === 'string') ||
    new Set(names).size !== names.length
  )
    r.fail('runModels.commands', `must be a list of 1 to ${String(RUN_MODELS_MAX_COMMANDS)} command names, none twice`);
  names.forEach((name, i) => {
    const command = commands.find((c) => c.name === name);
    const where = `runModels.commands[${String(i)}]`;
    if (command === undefined) r.fail(where, `"${name}" is not one of the manifest's commands`);
    if (command.job === undefined)
      r.fail(where, `"${name}" is no job command: only a job's sealed output is served (R33)`);
  });
  const bases = o['bases'];
  if (
    !Array.isArray(bases) ||
    bases.length < 1 ||
    bases.length > RUN_MODELS_MAX_BASES ||
    !bases.every((b) => typeof b === 'string' && CATALOGUE_ID.test(b)) ||
    new Set(bases).size !== bases.length
  )
    r.fail(
      'runModels.bases',
      `must be a list of 1 to ${String(RUN_MODELS_MAX_BASES)} catalogue ids matching ${String(CATALOGUE_ID)}, none twice`,
    );
  return { member, commands: names, bases: bases as string[] };
}

/**
 * A pack's optional `notice` (licence-agreement R8): a string of 1–2,000 characters with no invisible or
 * direction-changing character, since it is shown to the user as it is; undefined when absent.
 */
function packNotice(r: Reader, o: Obj): string | undefined {
  if (!Object.hasOwn(o, 'notice')) return undefined;
  const notice = r.string(o, '', 'notice');
  if (notice.length > NOTICE_MAX)
    r.fail('notice', `is ${String(notice.length)} characters, over ${String(NOTICE_MAX)}`);
  if (hasInvisible(notice))
    r.fail('notice', `holds an invisible or direction-changing character (${invisibleIn(notice).join(', ')})`);
  return notice;
}

/** A module's version, and its files map: shared by every kind's parse. */
const VERSION_PATTERN = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/;

/**
 * A TeamPack's parse (3d-modeler R1): its closed fields differ from the other kinds' — no `entry` (its entry is
 * team.json) and no `dependencies` (it carries no npm lockfile), so a manifest that names either is refused naming
 * the field — and its cost model is pinned to `local`.
 */
function parseTeamPack(r: Reader, raw: unknown, id: string): TeamPackManifest {
  const o = r.closed(
    raw,
    '',
    [
      'id',
      'kind',
      'version',
      'files',
      'licence',
      'hosts',
      'secrets',
      'cost',
      'python',
      'commands',
      'notice',
      'runModels',
      'app',
    ],
    ['notice', 'runModels', 'app'],
  );
  const files = o['files'];
  if (!isObject(files)) r.fail('files', 'must be an object of path → sha256');
  validateManifestFiles(r, files);
  const version = r.string(o, '', 'version', VERSION_PATTERN);
  const licence = r.licence(o['licence'], 'licence');
  return parseTeamPackManifest(r, o, id, version, files as Record<string, string>, licence);
}

/** A manifest's `id`, checked as a module id, as a Docker image name's part and against its directory's name. */
function moduleId(pre: Reader, idRaw: unknown, expectedId: string | undefined): string {
  if (typeof idRaw !== 'string' || !MODULE_ID_PATTERN.test(idRaw))
    pre.fail('id', `${JSON.stringify(idRaw)} does not match ${String(MODULE_ID_PATTERN)}`);
  const imageProblem = imageNameProblem(idRaw, `asha-module-${idRaw}`);
  if (imageProblem !== undefined) pre.fail('id', imageProblem);
  const reserved = reservedModuleIdProblem(idRaw);
  if (reserved !== undefined) pre.fail('id', reserved);
  if (expectedId !== undefined && idRaw !== expectedId)
    pre.fail('id', `"${idRaw}" does not match its directory's name "${expectedId}"`);
  return idRaw;
}

/** The top-level fields an Application may not have (R54), each refused by name. */
const APPLICATION_REFUSED = [
  'tools',
  'commands',
  'models',
  'hosts',
  'secrets',
  'python',
  'executable',
  'entry',
] as const;

/** A whole number from 0, at `field` (R54's contract figures). */
function wholeNumber(r: Reader, o: Obj, field: string, key: string): number {
  return r.number(o, field, key, (n) => Number.isInteger(n) && n >= 0, 'a whole number from 0');
}

/** Refuses with the problem one of the shared rules (src/shared/application-facts.ts) found, if it found one. */
function failOn(r: Reader, problem: FactProblem | undefined): void {
  if (problem !== undefined) r.fail(problem.field, problem.detail);
}

/** An Application's `api` (docs/plans/chat.md R6): exactly a member's name and a major, a whole number from 0. */
function applicationApi(r: Reader, raw: unknown): NonNullable<ApplicationDeclaration['api']> {
  const o = r.closed(raw, 'application.api', ['member', 'major']);
  return {
    member: r.string(o, 'application.api', 'member', NAME_PATTERN),
    major: wholeNumber(r, o, 'application.api', 'major'),
  };
}

/**
 * An Application's `stageStandIn` (docs/plans/chat.md R25): exactly the module that stands in and the module id it is
 * placed as, which is one of `teams`; the rules are the shared ones, which the bundler holds the manifest to as well.
 */
function applicationStageStandIn(
  r: Reader,
  raw: unknown,
  teams: readonly string[],
): NonNullable<ApplicationDeclaration['stageStandIn']> {
  failOn(r, stageStandInProblem(raw, 'application.stageStandIn', teams));
  const stand = raw as Obj;
  return { module: stand['module'] as string, as: stand['as'] as string };
}

/**
 * An Application's `application` object (R54): exactly its six fields, each checked, an optional `api` (R6) and an
 * optional `stageStandIn` (R25).
 */
function applicationDeclaration(r: Reader, raw: unknown): ApplicationDeclaration {
  const o = r.closed(raw, 'application', APPLICATION_KEYS, APPLICATION_OPTIONAL);
  const slug = r.string(o, 'application', 'slug', APP_SLUG_PATTERN);
  failOn(r, appTextProblem(o['title'], 'application.title', APP_TITLE_MAX));
  failOn(r, appTextProblem(o['summary'], 'application.summary', APP_SUMMARY_MAX));
  const entry = r.string(o, 'application', 'entry');
  if (moduleFilePathProblem(entry) !== undefined || !entry.endsWith('.js'))
    r.fail('application.entry', `"${entry}" must be a relative .js path`);
  failOn(r, teamsProblem(o['teams'], 'application.teams'));
  const teams = o['teams'] as string[];
  const contract = r.closed(o['contract'], 'application.contract', ['major', 'minMinor']);
  return {
    slug,
    title: o['title'] as string,
    summary: o['summary'] as string,
    entry,
    teams,
    contract: {
      major: wholeNumber(r, contract, 'application.contract', 'major'),
      minMinor: wholeNumber(r, contract, 'application.contract', 'minMinor'),
    },
    ...(o['api'] === undefined ? {} : { api: applicationApi(r, o['api']) }),
    ...(o['stageStandIn'] === undefined ? {} : { stageStandIn: applicationStageStandIn(r, o['stageStandIn'], teams) }),
  };
}

/** An Application's manifest (R54): its five base fields and `application`; a tool, model or code field refused by name. */
function parseApplication(r: Reader, raw: Obj, id: string): ApplicationManifest {
  for (const key of APPLICATION_REFUSED)
    if (Object.hasOwn(raw, key)) r.fail(key, 'an Application declares no tools, models, hosts, secrets or code');
  const o = r.closed(raw, '', ['id', 'kind', 'version', 'files', 'licence', 'application']);
  const version = r.string(o, '', 'version', VERSION_PATTERN);
  const files = o['files'];
  if (!isObject(files)) r.fail('files', 'must be an object of path → sha256');
  validateManifestFiles(r, files);
  const licence = r.licence(o['licence'], 'licence');
  return {
    id,
    kind: 'Application',
    version,
    files: files as Record<string, string>,
    licence: { id: licence.id, url: licence.url, read: licence.read },
    application: applicationDeclaration(r, o['application']),
  };
}

/**
 * Parses a module.json of one of the four module kinds (R2): the installer's, the module loader's and the packs' parse.
 * An Application (docs/plans/archive/applications.md R54) is refused naming its kind: it is served from the tree by
 * `src/daemon/apps/`, never installed or run as a module. `expectedId`: the directory's name when the daemon loads an
 * installed module, whose id must match it. Throws ManifestInvalid naming the module and the field.
 */
export function parseModuleManifest(raw: unknown, file: string, expectedId?: string): ModuleManifest {
  const manifest = parseAnyModuleManifest(raw, file, expectedId);
  if (manifest.kind === 'Application')
    throw new ManifestInvalid(
      manifest.id,
      'kind',
      'an Application is served from the tree, never installed or run as a module',
    );
  return manifest;
}

/**
 * Parses any module.json (R2), an Application included (docs/plans/archive/applications.md R54): what reads every folder of the
 * tree's modules/. `expectedId` as {@link parseModuleManifest}'s. Throws ManifestInvalid naming the module and the field.
 */
export function parseAnyModuleManifest(raw: unknown, file: string, expectedId?: string): AnyModuleManifest {
  const pre: Reader = new Reader(expectedId ?? file);
  if (!isObject(raw)) pre.fail('', 'top level must be an object');
  const kind = raw['kind'];
  if (
    kind !== 'ToolModule' &&
    kind !== 'ModelProvider' &&
    kind !== 'CommandTool' &&
    kind !== 'TeamPack' &&
    kind !== 'Application'
  )
    pre.fail('kind', 'must be "ToolModule", "ModelProvider", "CommandTool", "TeamPack" or "Application"');
  const idRaw = moduleId(pre, raw['id'], expectedId);
  const r: Reader = new Reader(idRaw);
  if (kind === 'Application') return parseApplication(r, raw, idRaw);
  if (kind === 'TeamPack') return parseTeamPack(r, raw, idRaw);
  const own = ownFields(kind);
  const o = r.closed(
    raw,
    '',
    ['id', 'kind', 'version', 'entry', 'files', 'licence', 'dependencies', 'hosts', 'secrets', 'cost', ...own],
    ['dependencies', 'capability'],
  );
  const version = r.string(o, '', 'version', VERSION_PATTERN);
  const entry = r.string(o, '', 'entry');
  const files = o['files'];
  if (!isObject(files)) r.fail('files', 'must be an object of path → sha256');
  validateManifestFiles(r, files);
  if (!Object.hasOwn(files, entry)) r.fail('entry', `"${entry}" is not in files`);
  if (kind === 'CommandTool' && entry !== 'Dockerfile') r.fail('entry', "a command plugin's entry is its Dockerfile");
  if (kind !== 'CommandTool' && !/\.m?js$/.test(entry))
    r.fail('entry', 'must be a JavaScript file (.js or .mjs), run as it is');
  const licence = r.licence(o['licence'], 'licence');
  const dependencies = parseDependencies(r, kind, o['dependencies'] ?? {});
  const hosts = parseHosts(r, o['hosts']);
  const secrets = parseSecrets(r, o['secrets']);
  const cost = costModel(r, o['cost'], kind);
  const base: ManifestBase = {
    id: idRaw,
    version,
    entry,
    files: files as Record<string, string>,
    licence: { id: licence.id, url: licence.url, read: licence.read },
    dependencies,
    hosts,
    secrets,
    cost,
  };
  const cloud = hosts.length > 0;
  if (kind === 'ToolModule') return parseToolModule(r, o, idRaw, cloud, base);
  if (kind === 'ModelProvider') return { ...base, kind, models: parseModelProviderModels(r, o, cloud) };
  return parseCommandToolManifest(r, o, idRaw, cloud, base, files as Record<string, string>, secrets);
}

/** One tool a module offers an agent, whatever its kind: a ToolModule's tool or a CommandTool's command. */
export interface OfferedTool {
  readonly name: string;
  readonly description: string;
  readonly classes: readonly ToolClassName[];
  readonly timeoutMs: number;
  /** The tool's arguments as JSON Schema, what the model is offered (R10). */
  readonly parameters: ToolParameters;
}

/** A command's typed arguments as the JSON Schema the model is offered (R10: "R31's types as JSON Schema"). */
function commandParameters(command: CommandDeclaration): ToolParameters {
  const properties: Record<string, ToolParameters['properties'][string]> = {};
  for (const [name, arg] of Object.entries(command.arguments)) {
    switch (arg.type) {
      case 'enum':
        properties[name] = { type: 'string', enum: arg.values, description: arg.description };
        break;
      case 'integer':
        // Both bounds, as JSON Schema has them (R10, R31's "integer (with bounds)"; the cleanup review's R2-SEM-104).
        properties[name] = {
          type: 'integer',
          minimum: arg.minimum,
          maximum: arg.maximum,
          description: arg.description,
        };
        break;
      case 'string':
      case 'remote':
        properties[name] = { type: 'string', description: arg.description };
        break;
      case 'path':
      case 'job':
        properties[name] = { type: 'string', description: arg.description };
        break;
      case 'engineTool':
        // Not offered: its value is the daemon's (docs/plans/archive/model-builds.md R26).
        break;
      case 'paths':
      case 'jobs':
        properties[name] = {
          type: 'array',
          items: { type: 'string' },
          minItems: arg.min,
          maxItems: arg.max,
          description: arg.description,
        };
        break;
    }
  }
  return { type: 'object', properties, required: command.required };
}

/** The tools a module offers, by name: none for a ModelProvider, which is used by naming its model (R29). */
export function offeredTools(manifest: ModuleManifest): readonly OfferedTool[] {
  if (manifest.kind === 'ToolModule') return manifest.tools;
  if (manifest.kind === 'CommandTool' || manifest.kind === 'TeamPack')
    return manifest.commands.map((c) => ({
      name: c.name,
      description: c.description,
      classes: c.classes,
      timeoutMs: c.timeoutMs,
      parameters: commandParameters(c),
    }));
  return [];
}

/** A cloud module (R11): one whose manifest lists a host. */
export function isCloudModule(manifest: ModuleManifest): boolean {
  return manifest.hosts.length > 0;
}

/** The licence ids a manifest declares that are off the permissive allowlist (R26), each named with what it covers. */
export function licencesOffAllowlist(manifest: ModuleManifest): string[] {
  const off: string[] = [];
  const allowed = (id: string) => (PERMISSIVE_LICENCES as readonly string[]).includes(id);
  if (manifest.kind === 'CommandTool') {
    if (!allowed(manifest.executable.licence.id))
      off.push(`the executable ${manifest.executable.name}: ${manifest.executable.licence.id}`);
    if (!allowed(manifest.licence.id)) off.push(`the module ${manifest.id}: ${manifest.licence.id}`);
    return off;
  }
  if (!allowed(manifest.licence.id)) off.push(`the module ${manifest.id}: ${manifest.licence.id}`);
  if (manifest.kind === 'TeamPack') return off;
  for (const [path, d] of Object.entries(manifest.dependencies)) if (!allowed(d.id)) off.push(`${path}: ${d.id}`);
  return off;
}
