// Agents: bringing one online on a channel (runtime, model, model server,
// image, container, channel connection), keeping track of it while it runs,
// and carrying its channel and model calls. An agent is online once its
// container has opened its channel stream and been given its handle; it stays
// online until its container exits or the daemon stops.
//
// The agent API identifies an agent only by its random per-agent token, held
// in this instance; the handle is its name on the channel.

import { jobStartNames, jobStartRequest, type JobStartRequest } from '../jobs/start-request.js';
import type { JobCaller } from '../jobs/service.js';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { loadavg } from 'node:os';
import { basename, dirname, join } from 'node:path';

import {
  AGENT_ASSETS,
  AGENT_STOP_GRACE_MS,
  RESTART_EXIT_WAIT_MS,
  STATE_FULL_GRACE_MS,
  STATE_STOP_MIN_GRACE_MS,
  AgentEnv,
  type AgentAsset,
  type AgentInfo,
  type BlackboardReadResponse,
  type AgentSummary,
  type CallRequest,
  type ChannelMessage,
  type ResumedFrom,
  type ConsultResponse,
  type ChatMessage,
  type ChatRequest,
  type ChatResponse,
  type ConversationErrorReason,
  type ConversationMessage,
  type EmbedRequest,
  type EmbedResponse,
  type Delivery,
  type ApprovedCall,
  type ModelDoneEvent,
  type ModelFailureReason,
  type ModuleCallResponse,
  type ModuleToolOffer,
  type OfferedLadder,
  type OnlinePhase,
  type PostRequest,
  type ResumeRequest,
  type SpaceBounds,
  type EraseFailureReason,
  type NotesListResponse,
  type NotesReadResponse,
  type NotesWriteResponse,
  type StateAsset,
  type StateEraseEvent,
  type WelcomeNotes,
  type StateListResponse,
  type StateRefusalReason,
  type StateRemoved,
  type StateSelector,
  type ToolDefinition,
  type TraceParent,
  type LaunchGrant,
  type LaunchRefusalReason,
  DEFAULT_MAX_TOKENS,
  THREAD_ERASE_MAX_MS,
  isHarnessStatus,
  launchFailedStatus,
  launchingStatus,
  MAX_CHAT_AUDIO,
  MAX_CHAT_IMAGES,
  resentStatus,
  restartFailedStatus,
  restartingStatus,
  restartLimitStatus,
  restartResentLimitStatus,
  traceReasonOf,
  type AnswerSchema,
  type LaunchRungs,
  type FolderTask,
  type WelcomeSpace,
} from '../../shared/protocol.js';
import {
  sizedFigures,
  sizedProblem,
  sizesSpace,
  spaceBoundsOf,
  unitCountsProblem,
  type Allowance,
  type SizeRequest,
  type SizeResponse,
  type SpaceResponse,
} from '../../shared/allowance.js';
import { traceIdFor, traceIdFromDigest } from '../../shared/trace-id.js';
import { present } from '../../shared/assert-present.js';
import { byCodeUnit } from '../../shared/order.js';
import { MAX_TOOLS, SELECTABLE_CHANNEL_TOOL_NAMES, TOOL_NAME_PATTERN, argumentsProblem } from '../../shared/tools.js';
import { canonicalJson } from '../../shared/jcs.js';
import { argumentSummary } from '../modules/tool-summary.js';
import { CallProgress, type StepProgress } from '../modules/tool-progress.js';
import { hostEnvironments } from '../modules/host-catalogue.js';
import {
  ModuleRefused,
  ModuleUnavailable,
  buildArguments,
  checkLaunchModules,
  comparableRoot,
  cutResult,
  isCloudGrantedRecipe,
  sharedRootRefusal,
  realSetTimer,
  settledWithin,
  type ComparedRecipe,
  type GrantedTool,
  type LaunchModules,
  type ModuleServices,
  type ProviderModelRef,
  enableRefusal,
  type ApprovalRefusal,
  type ApprovalRequest,
  type CallOutcome,
  type CallFields,
  type Caps,
  type EnableRefusal,
  type Reservation,
  type ReserveOutcome,
  providerChat,
  providerEmbed,
  type ProviderCallProps,
  reportedUnits,
  settleCall,
} from '../modules/index.js';
import type { CommandDeclaration, CommandLadder, LadderRung } from '../../shared/modules.js';
import {
  budgetBesideHeld,
  freeNowDetail,
  budgetBreakdown,
  insufficientDetail,
  ladderBudgetGiB,
  notDownloadedDetail,
  offeredLadder,
  rungName,
  SYSTEM_MEMORY_GIB,
  type MachineMemory,
  type MemoryContributor,
} from '../modules/ladder.js';
import { TEAM_RUNS_FOLDER, type RepoOwner } from '../repo/copy-in.js';
import { keptBundles, keptResultsLine } from '../repo/record.js';
import type { RepoAgent } from '../repo/routes.js';
import type { DataFolderGate, FolderGate } from '../repo/settings.js';
import { DataFolderHold, jobRoots, type DataRoot } from './data-folder-hold.js';
import { Blackboard, type BlackboardPostResult } from '../blackboard/index.js';
import {
  CallRefused,
  ChannelNameInvalid,
  PendingFull,
  UnknownHandle,
  type CallAnswer,
  type Channel,
} from '../channel/index.js';
import {
  ContainerRuntimeError,
  ContainerStoppedBeforeStart,
  ImageBuildFailed,
  SOURCE_LABEL,
  type ContainerRuntime,
  type CopyOutcome,
  type EnsuredImage,
  type OneShot,
  type StopMode,
  type VmAllocations,
  type VmResources,
} from '../container-runtime/index.js';
import { ImageManifestInvalid } from '../../shared/tools.js';
import {
  UnknownImage,
  UnknownRecipe,
  UnknownTeam,
  checkChatTimeout,
  checkDatasets,
  checkFolderTask,
  checkFolderTaskFits,
  checkMemberTask,
  checkPersistence,
  DefinitionError,
  guidanceOf,
  loadDocuments,
  type ChatModelEntry,
  type EmbeddingModelEntry,
  packEngineTools,
  type Engine,
  type EngineToolRef,
  type ServedEntry,
  type Definitions,
  type GuidanceText,
  type ImageDefinition,
  type LoadedDocument,
  type ParsedRecipe,
  type Recipe,
  type RestartPolicy,
  type RootSpec,
  type Team,
  type ToolSelection,
  NO_MODEL,
  resolveTools,
} from '../definitions/index.js';
import type { TeamNotes, TeamSpace } from '../definitions/teams.js';
import { userKey } from '../notes/index.js';
import {
  welcomeNotes,
  type NotesAnswer,
  type NotesCaller,
  type NotesListQuery,
  type TeamNotesService,
} from '../notes/service.js';
import { loadRunModels, runModelsSummaryLines } from '../run-models/index.js';
import { ADAPT_DATASET_COMMAND, type DatasetCaller } from '../datasets/index.js';
import type { RunModelCaller, RunModelService } from '../run-models/service.js';
import { packReader } from '../definitions/packs.js';
import {
  ChannelLock,
  FileSpaceUnavailable,
  spaceFillLongestMs,
  FileSpaceRemoveFailed,
  SpaceBusy,
  SpaceHoldsFiles,
  type FileSpaces,
  type SpaceFill,
} from '../files/index.js';
import { PrerequisiteMissing, ToolInstallFailed } from '../host-tools/index.js';
import { LicenceAgreements, type LaunchUse, type LicencesNotAgreed } from '../licences/index.js';
import { LICENCE_AGREEMENT_FILE } from '../../shared/paths.js';
import {
  ERASE_USER_LABEL,
  ImageSourceMissing,
  STATE_SCHEMA_LABEL,
  StagedContexts,
  stageAgentImage,
} from '../images/index.js';
import { watchPauses } from '../runtime-pauses.js';
import type { VendorStaging } from '../images/vendor.js';
import type { Logger } from '../log.js';
import {
  ABANDONED,
  CHAT_IDLE_BOUND_MS,
  CHAT_QUEUE_BOUND_MS,
  REQUEST_CLOSED,
  STORE_ABANDONED,
  chatCompletion,
  embeddings,
  storeIdlePrompts,
  thinkingOn,
  type ChatCompletion,
  type ChatCompletionProps,
  type CallOutput,
  type ChatStats,
  type ModelDelta,
} from '../model-gateway/index.js';
import { EngineFailed, type EngineStore } from '../engine-store/index.js';
import {
  ModelServerFailed,
  ModelServerRefused,
  type LeaseOptions,
  type ModelLease,
  type ModelServer,
} from '../model-server/index.js';
import {
  ModelCacheCorrupt,
  ModelDigestMismatch,
  ModelFetchFailed,
  type CachedModel,
  type ModelStore,
} from '../model-store/index.js';
import type { OpenSpan, Tracer } from '../traces/index.js';
import type { ChatBounds } from '../model-gateway/serve.js';
import type { TelemetryAgent } from '../telemetry/index.js';
import { ThreadEraseFailed, thinkingOf, type TranscriptSink } from '../transcripts/index.js';
import { tail } from '../process/index.js';
import type { InstallPlace, InstallRoute } from '../workspace/route.js';
import type { WorkspaceVolumes } from '../workspace/volumes.js';
import { LockHeld } from '../process/index.js';
import {
  ASSET_BOUNDS,
  StateInsideGitTree,
  TAR_BLOCK,
  identityKey,
  readStoredEntries,
  type AgentIdentity,
  type AgentPointer,
  type ChannelPointer,
  type ResumeRecord,
  type StateStore,
  type TarEntry,
} from '../state/index.js';
import {
  PersistedAgent,
  PersistedChannel,
  erasePendingThread,
  fullStopDeadlines,
  planResends,
  resetCommand,
  restoreArchive,
  savedBoard,
  savedFiles,
  savedSpaceFill,
  type ResendPlan,
  type StopDeadlines,
} from './persisted.js';
import { ChannelClaims } from './claims.js';
import { launchedRecipe, resolveLadders, type LaunchRecipe } from './ladder-resolution.js';
import { containerTimeZone, hostResolvedTimeZone } from './time-zone.js';
import type { LlamaServerVersion } from '../modules/model-ladder.js';

/** The one selectable channel tool (agent-files R12). */
const REPLY_WITH_FILES_TOOL_NAME = SELECTABLE_CHANNEL_TOOL_NAMES[0];
/** The selectable channel tool that asks the user (patterns-phase-3 R23). */
const ASK_USER_TOOL_NAME = SELECTABLE_CHANNEL_TOOL_NAMES[1];

export { boundedStopDeadlines, type StopDeadlines } from './persisted.js';

/** A launch's runtime dependencies: definitions, the container runtime, the model gateway and store, and every other collaborator AgentSupervisor calls through, injected rather than imported. */
export interface AgentSupervisorProps {
  readonly definitions: Definitions;
  readonly store: ModelStore;
  readonly modelServer: ModelServer;
  readonly runtime: ContainerRuntime;
  readonly logger: Logger;
  readonly fetch: typeof fetch;
  /** Repo root, for staging images. */
  readonly root: string;
  readonly stagingDir: string;
  /** The download cache and downloader for an image's vendored files (docs/plans/archive/coding-agent.md R5). */
  readonly vendor?: VendorStaging;
  /** Each agent's container output goes to <agentLogsDir>/<agent id>.log. */
  readonly agentLogsDir: string;
  /** The daemon's port; known only once it is listening. */
  readonly daemonPort: () => number;
  /**
   * Bound on one embedding call made on an agent's behalf. A chat call is bounded by inactivity instead, by the
   * gateway's queue and idle bounds (model-streaming R2).
   */
  readonly chatTimeoutMs: number;
  /** Starts the asha.chat and asha.embed spans. */
  readonly tracer: Tracer;
  /** Timestamps blackboard entries. */
  readonly clock: () => Date;
  /** Saved agent and channel state (docs/plans/archive/agent-persistence.md). */
  readonly state: StateStore;
  /**
   * `text` with every secret the daemon holds taken out, the secrets read at each call, so one stored after the start
   * counts at once (chat part 2, T7; R192). A tool call's summary is made from its arguments given to this first, and a
   * tool name an agent sent is logged through it. The supervisor is given what redacts, never a secret: A4.
   */
  readonly redacted: (text: string) => string;
  /** This daemon run's start, ISO 8601: an unsaved delivery of this run is never re-sent (R9 (c)). */
  readonly daemonStartedAt: string;
  /** The channel file spaces (docs/plans/archive/agent-files.md): one per channel, before its first agent starts (R10). */
  readonly files: FileSpaces;
  /**
   * The extension modules (docs/plans/archive/extension-modules.md): what is installed, the host that runs their containers,
   * the plugin runner, the approvals, the meter and the audit. With none installed, nothing of it is used (R38).
   */
  readonly modules: ModuleServices;
  /** The user's home folder: what a root's `~/` names (R30). */
  readonly userHome: string;
  /** ASHA_HOME, resolved: no root may lie in or around it, and no plugin path under it (R30, R32). */
  readonly ashaHome: string;
  /**
   * The engines a launch ensures before its model is served (docs/plans/archive/model-builds.md R11, R13): the store, the only
   * caller of whose `ensure` this is, and the tree's engine files by id. Absent: an entry that names an engine is
   * refused (a test's supervisor, which serves none).
   */
  readonly engines?: {
    /** `ensure` and `ensurePack` at a launch (R13), `tool` and `packTool` at each call of an engineTool command (R26). */
    readonly store: Pick<EngineStore, 'ensure' | 'ensurePack' | 'tool' | 'packTool'>;
    readonly find: (id: string) => Promise<Engine>;
  };
  /** The colima VM's memory and CPUs, read once per daemon start (3d-modeler R6); the caller memoizes. */
  readonly vmResources: () => Promise<VmResources>;
  /**
   * What colima's VMs are allocated (docs/plans/archive/asha-vm.md R10): asha's own, which the memory rule counts in place of
   * what the VM reports, and every other running one's; the caller keeps the listing at most 60 s.
   */
  readonly vmAllocations: () => Promise<VmAllocations>;
  /** The machine's memory in bytes (`hw.memsize`), the launch's memory rule's limit (3d-modeler R11). */
  readonly hwMemsizeBytes: () => number;
  /**
   * The serving llama.cpp's version (docs/plans/archive/model-ladder.md R7), read once a daemon start within 5,000 ms: what a
   * chosen rung's record is compared with.
   */
  /** The version of the binary that will serve a rung (model-ladder R7): its engine build's when it names one. */
  readonly llamaServerVersion: (rung: {
    readonly model: string;
    readonly engine?: string;
    readonly passedWith?: string;
  }) => Promise<LlamaServerVersion>;
  /**
   * The channels' transcripts (docs/plans/archive/inspectable-logs.md R2, R3): each model exchange and module call, in full.
   * Absent: nothing is recorded (a supervisor made without a daemon, in a unit test).
   */
  readonly transcript?: TranscriptSink;
  /**
   * The users the API calls and streams in flight of an agent are for (chat step 11, R55): what an erase of a thread
   * asks, besides the agent's deliveries, to know the agent is handling that user's call. Absent: none is.
   */
  readonly apiUsers?: (token: string) => readonly string[];
  /**
   * What the daemon keeps in memory of a person's thread beside the channel's own (chat step 11, R61): the application's
   * prompts not sent. Not the pages' sends by key, which hold no text, only a hash, and keep a repeat of a send from
   * posting it again (R64). Asked by an erase of that thread on `channel`, once, in the turn it is asked; the count
   * forgotten. Absent: the daemon keeps none (a test's supervisor).
   */
  readonly forgetThread?: (channel: string, user: string, thread: string) => { readonly prompts: number };
  /**
   * A folder member's launch (docs/plans/archive/coding-agent.md R10, R11): its folder set, R11 on it and the launch lock.
   * Absent: a launch of an image that says `"folder": true` is refused (a test's supervisor that gives none).
   */
  readonly folders?: Pick<FolderGate, 'check' | 'hold'>;
  /**
   * A data folder team's launch (docs/plans/archive/model-training-team.md R21): its folder set, the set's checks again, `run/`
   * made and one run on it at a time. Absent: a launch of a team that says `"dataFolder": true` is refused.
   */
  readonly dataFolders?: Pick<DataFolderGate, 'hold'>;
  /**
   * The one scheduler (docs/plans/archive/resource-scheduler.md R9): a launch asks it, after the memory rule and before
   * anything starts, whether what it would newly hold fits now — `holding` says what it already holds, by the name a
   * holder is admitted under (a catalogue id, `<pack>/<env>`).
   */
  /**
   * The jobs a channel's reset or a whole one removes (resource-scheduler R30): JobRunner.reset, refused naming a job
   * that is starting or running, nothing removed.
   */
  readonly jobs: {
    reset(
      which: { readonly channel: string } | { readonly all: true },
    ): Promise<
      | { readonly ok: true; readonly removed: readonly { channel: string; id: string; bytes: number }[] }
      | { readonly ok: false; readonly detail: string }
    >;
  };
  readonly resources: {
    check(
      what: string,
      needGiB: number,
    ): Promise<{ readonly ok: true } | { readonly ok: false; readonly detail: string }>;
    holding(name: string): boolean;
    /** What the holder of `name` is held at now, GiB, 0 for none (R11's `fitsNow`). */
    heldGiB(name: string): number;
    /** R2's figure from a reading taken now (R11's `freeGiB` in a ladder's offer). */
    free(): Promise<{ readonly freeGiB: number }>;
  };
  /**
   * The channels' run models (docs/plans/archive/model-training-team.md R33): a channel's are removed when its team stops and
   * when its state is reset, every channel's at a reset of all.
   */
  readonly runModels: Pick<RunModelService, 'removeChannel' | 'removeAll' | 'served'>;
  /**
   * A team's workspace and packages volumes (docs/plans/archive/coding-team.md R8): one pair made per launch of a team that
   * declares `workspace`, removed when its launch fails or its channel stops. Absent, such a team's launch is refused.
   */
  readonly workspaces?: Pick<WorkspaceVolumes, 'create' | 'removeRun' | 'removeChannel' | 'runsOf'>;
  /**
   * A workspace team's install (docs/plans/archive/coding-team.md R8, R36): each run's stopped — its stage containers killed
   * and removed, its fetch network closed — before its volumes are removed, at its channel's stop and when its launch
   * fails. Absent (no install route wired), there is nothing to stop.
   */
  readonly installs?: Pick<InstallRoute, 'stop'>;
  /**
   * The teams' notes (docs/plans/archive/team-notes.md): the notes routes' answers, and the store a reset, an erase and the
   * listing of saved state reach. Absent (a test's supervisor), a notes route throws: a daemon always has one.
   */
  readonly notes?: TeamNotesService;
}

/** A channel's stop failed (docs/plans/archive/portal-demo-stop.md R2): logged `agent.channel_stop_failed`, with its cause. */
export class ChannelStopFailed extends Error {
  constructor(
    /** The channel whose stop failed. */
    readonly channel: string,
    detail: string,
    options?: ErrorOptions,
  ) {
    super(`the stop of channel ${channel} failed: ${detail}`, options);
    this.name = 'ChannelStopFailed';
  }
}

/**
 * The agent's container exited, or did not connect in time. Its message names the container, its log file and
 * its exit code; the log's last lines are in `tail`, never in the message (agent-persistence R15's privacy rule:
 * the tail holds model-written and users' text), and only the launching command's `✗` line shows them.
 */
export class AgentStartFailed extends Error {
  constructor(
    /** The container that did not come online. */
    readonly container: string,
    detail: string,
    /** The last lines of its log, for the CLI user who launched it; '' when there is no log to show. */
    readonly tail = '',
  ) {
    super(`agent ${container} did not come online: ${detail}`);
    this.name = 'AgentStartFailed';
  }
}

/**
 * What kept a restart from coming online, as its chat line says it (docs/plans/archive/demo-scene-refresh.md R16; the code
 * review's round 3), and the container's exit code when it was an exit: the agent's own container exited, it was not
 * online within its startup bound, its container was lost (its `docker start` killed, or never made), or the start
 * failed before any container ran — an image, a model, a module, the runtime. Only an agent start's failure names an
 * exit: a module's proxy that exited is no exit of the agent's.
 */
function restartFailureKind(error: unknown): { readonly why: string; readonly code: number | null } {
  const detail = error instanceof AgentStartFailed ? error.message : '';
  const exited = /: container exited with code (\d+) before coming online/.exec(detail)?.[1];
  if (exited !== undefined) return { why: 'its container exited before coming online', code: Number(exited) };
  if (/: not online within \d+ ms$/.test(detail)) return { why: 'it did not come online in time', code: null };
  if (/: container failed: /.test(detail)) return { why: 'its container failed before coming online', code: null };
  return { why: 'it could not be started', code: null };
}

/** A launch from an agent's grant whose caller stopped waiting before it was online (docs/plans/archive/patterns-phase-3.md R30): it was killed. */
class LaunchAbandoned extends Error {
  constructor(
    /** The launched agent's container, killed. */
    readonly container: string,
  ) {
    super(`agent ${container}'s launch was abandoned: the agent that asked for it stopped waiting`);
    this.name = 'LaunchAbandoned';
  }
}

/** What an agent's launch from its grant came to (R30): the new handle, or a refusal reason with its detail. */
export type LaunchOutcome =
  | { readonly ok: true; readonly handle: string }
  | { readonly ok: false; readonly reason: LaunchRefusalReason | 'stopping' | 'abandoned'; readonly detail: string };

/** A launch failure's kind, for `agent.launch_failed` (its detail goes to the caller). */
function classifyLaunch(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

/** A launch that did not bring its agent online. */
type LaunchFailure = Extract<LaunchOutcome, { readonly ok: false }>;

/** `launchFor`'s prepare-and-start step: the online agent, or the failure already classified as a `LaunchOutcome`. */
type StartForLaunchResult =
  { readonly ok: true; readonly online: OnlineAgent } | { readonly ok: false; readonly outcome: LaunchFailure };

/** A persisted launch whose identity is already online, launching, or being erased (agent-persistence R2, R16). */
export class IdentityInUse extends Error {
  constructor(
    /** The agent identity already in use, `<channel>/<team or ->/<name>`. */
    readonly identity: string,
  ) {
    super(`agent ${identity} is already online, being launched or being erased on this daemon; one identity runs once`);
    this.name = 'IdentityInUse';
  }
}

/** Saved state from another image (R12). */
export class StateImageMismatch extends Error {
  constructor(
    /** The agent identity whose saved state it is. */
    readonly identity: string,
    /** The image its saved state is from. */
    readonly saved: string,
    /** The image its recipe names now. */
    readonly image: string,
    /** The command that removes the saved state. */
    readonly reset: string,
  ) {
    super(
      `agent ${identity}'s saved state is from image "${saved}", and its recipe now names image "${image}"; remove it with ${reset}`,
    );
    this.name = 'StateImageMismatch';
  }
}

/** Saved state of another state schema (R12). */
export class StateSchemaChanged extends Error {
  constructor(
    /** The agent identity whose saved state it is. */
    readonly identity: string,
    /** The state schema its saved state is of. */
    readonly saved: string,
    /** The state schema its image keeps now. */
    readonly schema: string,
    /** The command that removes the saved state. */
    readonly reset: string,
  ) {
    super(
      `agent ${identity}'s saved state is of state schema ${saved}, and its image now keeps schema ${schema}; remove it with ${reset}`,
    );
    this.name = 'StateSchemaChanged';
  }
}

/** A cloud-granted launch onto a channel whose saved state was written while memory was online (R7). */
export class MemoryEgressForbidden extends Error {
  /** `separation`: extension-modules R25's refusal on the channel as it runs, naming both agents; absent, R7's on its saved state. */
  constructor(
    /** The channel the launch would join. */
    readonly channel: string,
    separation?: string,
  ) {
    super(
      separation === undefined
        ? `channel ${channel}'s saved state was written while an agent that keeps memory was online on it, so no agent granted a cloud service may join it; remove it with asha --reset-state channel=${channel}`
        : `channel ${channel}: ${separation}: memory never leaves the machine, so the two never share a channel (extension-modules R25)`,
    );
    this.name = 'MemoryEgressForbidden';
  }
}

/** A team whose persist differs from the online channel's (R14). */
export class PersistMismatch extends Error {
  constructor(
    /** The channel online. */
    readonly channel: string,
    /** What the channel online persists. */
    readonly online: readonly string[],
    /** The team being launched onto it. */
    readonly team: string,
    /** What that team persists. */
    readonly persist: readonly string[],
  ) {
    super(
      `channel ${channel} is online persisting [${online.join(', ')}], and team ${team} persists [${persist.join(', ')}]; stop it first (asha --stop)`,
    );
    this.name = 'PersistMismatch';
  }
}

/** A team whose `persist` leaves out an asset the channel's saved state holds: its next save would drop it (R15). */
class SavedAssetsDropped extends Error {
  constructor(
    /** The channel whose saved state it is. */
    readonly channel: string,
    /** The assets its saved state holds. */
    readonly saved: readonly string[],
    /** The team being launched onto it. */
    readonly team: string,
    /** What that team persists. */
    readonly persist: readonly string[],
  ) {
    const dropped = saved.filter((asset) => !persist.includes(asset));
    super(
      `channel ${channel}'s saved state holds [${saved.join(', ')}], and team ${team} persists [${persist.join(', ')}]: its next save would drop ${dropped.join(', ')}; launch a team that persists them, or remove them with asha --reset-state channel=${channel}`,
    );
    this.name = 'SavedAssetsDropped';
  }
}

/**
 * A persisted team's saved files onto a channel whose space already holds entries (agent-files R15): filling would
 * discard what this run put there, and a merge could pass the space's bounds. Nothing is replaced.
 */
class FilesSpaceInUse extends Error {
  constructor(
    /** The channel whose file space already holds this run's files. */
    readonly channel: string,
  ) {
    super(
      `channel ${channel}'s file space already holds files this run put there, and the team's saved files would replace them; stop the daemon first (asha --stop)`,
    );
    this.name = 'FilesSpaceInUse';
  }
}

/**
 * The scheduler refused a launch's question (docs/plans/archive/resource-scheduler.md R9): nothing was started. Its message is
 * R7's detail, whole, for the launch's `insufficient_resources`.
 */
export class InsufficientResources extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = 'InsufficientResources';
  }
}

/** A team member did not come online: names the team, the member and why. The members already started are stopped. */
export class TeamLaunchFailed extends Error {
  constructor(
    /** The team whose launch failed. */
    readonly team: string,
    /** The member that did not start. */
    readonly member: string,
    /** Why it did not start. */
    override readonly cause: unknown,
    /** Members started before it that the rollback could not stop: still online. */
    readonly stillOnline: readonly string[] = [],
  ) {
    super(
      `team ${team}: member "${member}" did not start: ${cause instanceof Error ? cause.message : String(cause)}` +
        (stillOnline.length === 0 ? '' : `; and the rollback could not stop ${stillOnline.join(', ')}, still online`),
      { cause },
    );
    this.name = 'TeamLaunchFailed';
  }
}

/**
 * An application's API cannot be served by the agent that came online to serve it (docs/plans/chat.md, design 5.3, R6):
 * its document is missing, invalid or of another major than the manifest names. `reason` is the launch's own, and the
 * message names the place and the rule, never a value: the agent's document is hostile input. A team member's start
 * fails with it, so the launch fails as its other failures do and its started members are stopped.
 */
export class ApiLaunchRefused extends Error {
  constructor(
    readonly reason: 'api_invalid' | 'api_version',
    message: string,
  ) {
    super(message);
    this.name = 'ApiLaunchRefused';
  }
}

/**
 * The refusal of an application's API document that failed a launch, whether thrown bare or as the cause of the
 * `TeamLaunchFailed` the supervisor's rollback fails a team's launch with; undefined for any other failure.
 */
export function apiRefusalOf(error: unknown): ApiLaunchRefused | undefined {
  const cause = error instanceof TeamLaunchFailed ? error.cause : error;
  return cause instanceof ApiLaunchRefused ? cause : undefined;
}

/**
 * A team launch refused before any member starts, as its first member's start would be refused: the daemon or the
 * channel stopping (portal-demo-stop R2), or its turn at the channel's persistence not coming in time.
 */
function refusedTeam(team: Team, detail: string): TeamLaunchFailed {
  const first = present(team.members[0], "the team's first member").name;
  return new TeamLaunchFailed(team.id, first, new AgentStartFailed(first, detail));
}

/**
 * One chat as the OpenAI-compatible route reads it (`AgentSupervisor.chatCall`, docs/plans/archive/openai-compatible-endpoint.md
 * R11–R13): the response the agent receives on `/model/chat`, the call's `asha.chat` span id, its stream's figures,
 * and llama-server's finish reason of an ok answer from a local model, else null.
 */
export interface ChatCall {
  readonly response: ChatResponse;
  readonly call: string;
  readonly stats: ChatStats;
  readonly finishReason: string | null;
}

/** A request on the agent API was malformed. */
export class AgentRequestInvalid extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentRequestInvalid';
  }
}

/** A request on the agent API that the agent may not make: the route answers 403 (chat step 11, R55). */
export class AgentRequestForbidden extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentRequestForbidden';
  }
}

/**
 * An erase of a thread that was not done everywhere (chat step 11, R61): a record of unsaved deliveries that could not be
 * written, with or without day files of the transcripts that could not be erased. What could be erased is, so repeating it
 * erases the rest. The message holds counts only: never the thread, the user or a path.
 */
export class ThreadEraseIncomplete extends Error {
  constructor(
    /** How many records of unsaved deliveries could not be erased, and how many were asked. */
    readonly records: { readonly failed: number; readonly of: number },
    /** The transcript files that could not be erased, when some could not. */
    readonly transcripts: ThreadEraseFailed | undefined,
  ) {
    super(
      `the erase did not finish: ${String(records.failed)} of ${String(records.of)} records of unsaved deliveries${
        transcripts === undefined
          ? ''
          : ` and ${String(transcripts.failed)} of ${String(transcripts.files)} transcript files`
      } could not be erased; the rest were, and repeating it erases these`,
    );
    this.name = 'ThreadEraseIncomplete';
  }
}

/** An agent that has connected to its channel. */
export interface OnlineAgent {
  /** Its name on the channel, e.g. `hewo-1`. */
  readonly handle: string;
  readonly channel: string;
  readonly recipe: Recipe;
  readonly image: ImageDefinition;
  readonly container: string;
  readonly logFile: string;
  /** The tools its recipe selects, in order: what its welcome event carries (docs/plans/archive/agent-tools.md R1). */
  readonly tools: readonly string[];
  /** Its recipe's full-text documents, in order: what its welcome event carries into its system prompt (collaborating-agents R2). */
  readonly guidance: readonly GuidanceText[];
  /** What its recipe persists, for a persisted agent: its welcome carries it (agent-persistence R10). */
  readonly persist?: readonly AgentAsset[];
  /** When it resumed saved state: when that was saved, and its handle then (R8). */
  readonly resumed?: { readonly savedAt: string; readonly previousHandle: string };
  /** It is cloud-granted and its channel's file space held a file when it came online (agent-files R7). */
  readonly exposesFiles?: true;
  /** Its granted module tools, as its welcome carries them (extension-modules R10). */
  readonly modules: readonly ModuleToolOffer[];
  /** Its recipe's launch grant, as its welcome carries it (docs/plans/archive/patterns-phase-3.md R29); absent without one. */
  readonly launch?: LaunchGrant;
  /** Its recipe names `nestedCalls: true`, as its welcome carries it (R33); absent otherwise. */
  readonly nestedCalls?: true;
  /** Its recipe names `singleConsult: true`, as its welcome carries it (docs/plans/archive/nonneural-3d-modeler.md R15a); absent otherwise. */
  readonly singleConsult?: true;
  /** Its recipe's `answerSchema`, as its welcome carries it (docs/plans/archive/image-generation.md R34); absent otherwise. */
  readonly answerSchema?: AnswerSchema;
  /** Its recipe names `noPass: true`, as its welcome carries it (docs/plans/archive/agent-calls.md R4 as amended 2026-10-31); absent otherwise. */
  readonly noPass?: true;
  /** Its recipe's `maxTokens`, as its welcome carries it (docs/plans/archive/nonneural-3d-modeler.md R26(e)); absent otherwise. */
  readonly maxTokens?: number;
  /** Its recipe's `chatTimeoutMs`, as its welcome carries it (docs/plans/archive/coding-agent.md R4); absent otherwise. */
  readonly chatTimeoutMs?: number;
  /** Its chat model's `serve.contextSize`, as its welcome carries it (coding-agent R4); absent for a provider's model. */
  readonly contextSize?: number;
  /** Its chat model's two silence bounds, as its welcome carries them (coding-agent R4); for a loop image's agent alone. */
  readonly firstChunkBoundMs?: number;
  readonly idleBoundMs?: number;
  /** Its recipe's `folderTask`, as its welcome carries it (docs/plans/archive/coding-agent.md R14); absent otherwise. */
  readonly folderTask?: FolderTask;
  /** Its recipe's `memberTask`, as its welcome carries it (docs/plans/archive/coding-team.md R34); absent otherwise. */
  readonly memberTask?: FolderTask;
  /** Its team's spaces mounted in its container, as its welcome carries them (model-training-team R29); absent for none. */
  readonly spaces?: readonly WelcomeSpace[];
  /** Its team's note kinds, as its welcome carries them (docs/plans/archive/team-notes.md R12): for a member of a team with notes. */
  readonly notes?: WelcomeNotes;
}

/**
 * What to launch: a recipe, the file it was read from and the folder its documents are relative to, and — for a
 * team member — the name it joins the channel under (collaborating-agents R11) and its team's id; null for a
 * recipe launched alone, which joins under its image's name.
 */
/** A recipe a member's launch grant names, on its granter's rung (model-ladder R5, R11): never chosen again. */
interface LaunchableRecipe {
  readonly recipe: Recipe;
  readonly recipeFile: string;
}

interface LaunchTarget {
  readonly recipe: Recipe;
  readonly recipeFile: string;
  readonly folder: string;
  readonly name: string | null;
  /** The team's id, carried into the record so a member's identity is known (agent-persistence R2); null alone. */
  readonly team: string | null;
  /** Its team file's roots (extension-modules R30); [] for a recipe launched alone. */
  readonly teamRoots: readonly RootSpec[];
  /** The team's spaces this member is a member of (model-training-team R29); [] for a recipe launched alone. */
  readonly spaces: readonly TeamSpace[];
  /** Its team's declared entry, a member's name or `everyone` (team-default-recipient R2); null for a recipe launched alone. */
  readonly teamEntry: string | null;
  /** It is the member its team's entry names (R2); false alone and for an agent a member launched. */
  readonly isEntry: boolean;
  /** The topics its team member subscribes to on the channel (docs/plans/archive/patterns-phase-3.md R20); [] for a recipe launched alone. */
  readonly topics: readonly string[];
  /** The recipes its launch grant names, read and checked with its team (R29); [] without a grant. */
  readonly launchable: readonly LaunchableRecipe[];
  /**
   * It is a member of a team whose team.json declares `workspace` (docs/plans/archive/coding-team.md R8, R11): only then may
   * its image say `"workspace": true`. Absent for a recipe launched alone, an agent a member launched, and a member of
   * a team with none.
   */
  readonly inWorkspaceTeam?: true;
  /**
   * It is a member launched with its team (docs/plans/archive/team-notes.md R4): made by memberTarget alone. Absent for a recipe
   * launched alone, by the space route, or by a member's `launch_agent`: each is refused the notes routes.
   */
  readonly teamMember?: true;
  /** Its team's notes declaration (team-notes R3, R12), on a member launched with a team that declares one. */
  readonly notes?: TeamNotes;
}

/** A target checked in full before any container starts: its image, tools, models, documents and modules. */
interface MemberLaunch extends LaunchTarget {
  readonly image: ImageDefinition;
  readonly tools: ToolSelection;
  /** Its local chat model; undefined when its model is a provider's (extension-modules R19). */
  readonly entry: ChatModelEntry | undefined;
  readonly embeddingEntry: EmbeddingModelEntry | null;
  readonly documents: readonly LoadedDocument[];
  readonly guidance: readonly GuidanceText[];
  readonly modules: LaunchModules;
  /** What it would hold resident, for the memory rule of its launch (docs/plans/archive/nonneural-3d-modeler.md R11). */
  readonly resident: readonly MemoryContributor[];
}

/**
 * A granted laddered command at this launch (docs/plans/archive/image-generation.md R4–R6): its declaration, the offer its
 * welcome carries, what its budget is made of for R5's refusal, and the rungs whose models this machine does not hold.
 */
interface LaunchLadder {
  readonly declaration: CommandLadder;
  readonly offered: OfferedLadder;
  readonly breakdown: string;
  readonly absent: ReadonlySet<string>;
  /**
   * For a `host` environment's command (docs/plans/archive/film-crew.md R33): the environment as `<pack>/<env>` and its floor
   * (`memoryGiB`). A call's budget is the launch's less what the other host environments' servers hold over their
   * floors, and its rung is recorded as what this environment's server holds once the call has returned. Absent for a
   * container environment's, whose budget is its own limits.
   */
  readonly host?: { readonly env: string; readonly floorGiB: number };
}

/** A member launch with its whole launch's memory known: each granted laddered command's fit, by wire name (R4). */
interface PreparedLaunch extends MemberLaunch {
  readonly ladders: ReadonlyMap<string, LaunchLadder>;
  /**
   * Its team's workspace volume at /repo in its mode (docs/plans/archive/coding-team.md R8, R9), and the launch's run, which
   * names its runs' folder (R3, Answered 29); absent when the team has none.
   */
  readonly workspace?: {
    readonly volume: string;
    readonly path: '/repo';
    readonly readOnly: boolean;
    readonly run: string;
    /** The run's packages volume, which only R36's install containers mount. */
    readonly packages: string;
    /** Its team's pack's package registries (R35), which the install's fetch container may reach; none for no pack. */
    readonly hosts: readonly string[];
  };
  /**
   * Its team's data folder (docs/plans/archive/model-training-team.md R21): the launch's hold on it, which its record joins, and
   * the root `job` its team's pack's jobs are given; absent for a team that takes none. Nothing of it is mounted.
   */
  readonly dataFolder?: { readonly hold: DataFolderHold; readonly root: DataRoot };
}

interface AgentRecord {
  readonly token: string;
  readonly channel: Channel;
  readonly recipe: Recipe;
  readonly image: ImageDefinition;
  /**
   * Its chat model: a local one — its entry and cached files, each call leasing its server, which may have been unloaded
   * and started again since the launch (docs/plans/archive/idle-shutdown.md R2) — or a provider's (extension-modules R19).
   */
  readonly chatModel:
    | { readonly kind: 'local'; readonly entry: ChatModelEntry; readonly cached: CachedModel }
    | { readonly kind: 'provider'; readonly ref: ProviderModelRef }
    // stage-e2e G3: a recipe that names no model, on a scripted image; its chat calls are refused (requireChatModel).
    | { readonly kind: 'none' };
  /** The recipe's embedding model, local (leased per call, as the chat model) or a provider's; null when it names none. */
  readonly embedding:
    | { readonly kind: 'local'; readonly entry: EmbeddingModelEntry; readonly cached: CachedModel }
    | { readonly kind: 'provider'; readonly ref: ProviderModelRef }
    | null;
  /** Its modules (extension-modules): grants, cloud reach, roots, and what it acquired. */
  readonly modules: LaunchModules;
  /**
   * Each granted command's engineTool arguments (docs/plans/archive/model-builds.md R26), by wire name and then argument name:
   * the engine its launch ensured, whose tool each call checks again. A command with none has no entry.
   */
  readonly engineTools: ReadonlyMap<string, ReadonlyMap<string, EngineToolRef>>;
  /** The modules it acquired from the host, released once when it is gone (R34). */
  modulesHeld: readonly string[];
  readonly container: string;
  readonly logFile: string;
  /** Its selected and granted tools, and every name the gateway accepts from it. */
  readonly tools: ToolSelection;
  /** Its recipe's full-text documents, for its welcome. */
  readonly guidance: readonly GuidanceText[];
  /** The base name it joins the channel under whatever its image asks for: a team member's name; null for a recipe launched alone. */
  readonly baseName: string | null;
  /** Set when the agent connects its channel stream. */
  handle: string | undefined;
  /** The agent's first status message: its announcement that it is online. */
  announcement: ChannelMessage | undefined;
  /** Settles once the container has exited and left the channel. */
  gone: Promise<unknown>;
  /** Aborted when the container has exited: its model calls still in flight are abandoned (ABANDONED). */
  readonly exited: AbortController;
  /** How it is being stopped, once it is. */
  stopMode: StopMode | undefined;
  /** traceIdFor of every conversation delivered to it, for its lifetime: the traces it may send and call models in. */
  readonly traces: Set<string>;
  /** The same conversations by their trace id: where a model call's output is published (model-streaming R3). */
  readonly conversations: Map<string, string>;
  stopping: boolean;
  markOnline: () => void;
  /** Its team's id; null for a recipe launched alone (agent-persistence R2). */
  readonly team: string | null;
  /** The persisted agent's identity key, held in use from its launch until it is gone (R2); null when it persists nothing. */
  readonly identityKey: string | null;
  /** Its persistence, once its state is restored; undefined when it persists nothing. */
  persisted: PersistedAgent | undefined;
  /** When it resumed saved state (R8). */
  resumed: { readonly savedAt: string; readonly previousHandle: string } | undefined;
  /** What its launch re-sends at its join, or — a team member — at the team's release (R9 (e)). */
  resendPlan: ResendPlan;
  /** A team member whose deliveries are held until the whole team is online (R9 (e)). */
  readonly held: boolean;
  /** Where its launch reports: its re-sends reach it through `resent` (R9 (i)). */
  readonly sink: OnlineSink;
  /** Its image declares it keeps memory (R7). */
  readonly keepsMemory: boolean;
  /** Its stop, once begun: a second stop joins it (R10). */
  stopSequence: Promise<void> | undefined;
  /** Settles once its stop's checkpoint is promoted or given up (R10: the channel's final checkpoint waits for it). */
  stopCheckpointed: Promise<void> | undefined;
  /** The grace, in whole seconds, its drain was given: `agent.stop_killed` names it. */
  graceS: number | undefined;
  /** It came online cloud-granted onto a space holding a file (agent-files R7). */
  exposesFiles: boolean;
  /** What it was launched from: a restart starts the same again (docs/plans/archive/patterns-phase-3.md R12). */
  readonly launch: PreparedLaunch;
  /** The image tag its container runs: a workspace team's install runs its director's (coding-team R36). */
  readonly imageTag: string;
  /** A restart's container: the suspended handle it rejoins under, never `join` (R12); undefined for any other launch. */
  readonly rejoin: string | undefined;
  /** Its stream closed with no stop begun: the wait for its container's exit before it is stopped (R11). */
  exitWait: NodeJS.Timeout | undefined;
  /** A folder member's folder (coding-agent R10), held from its start until it is gone; undefined for any other agent. */
  readonly folder: HeldFolder | undefined;
}

/** A folder member's folder as its launch holds it (coding-agent R10): whose it is, its real path, and its release. */
interface HeldFolder {
  readonly owner: RepoOwner;
  readonly path: string;
  readonly release: () => void;
}

/** Whose folder a folder member's launch takes (coding-agent R10): its team's when it is a member of one, else its recipe's. */
function folderOwner(target: Pick<LaunchTarget, 'team' | 'recipe'>): RepoOwner {
  return target.team === null ? { kind: 'recipe', id: target.recipe.id } : { kind: 'team', id: target.team };
}

/** `restoreFor`'s result: a persisted agent's saved state, ready for `start` to use once it has a record. */
interface RestoredLaunch {
  readonly make: (record: AgentRecord) => PersistedAgent;
  readonly pointer: AgentPointer | undefined;
  readonly plan: ResendPlan;
  readonly archive: (() => AsyncIterable<Uint8Array>) | undefined;
  readonly imageChanged: boolean;
  readonly resumed: ResumedFrom | undefined;
}

/** The restarts of one agent, by channel and handle (R12, R13): when each began, and how many have begun in all. */
interface RestartHistory {
  readonly begun: number[];
  attempts: number;
}

/** A model call in flight, as a reader sees it: its asha.chat or asha.embed span, without the means to end it. */
export interface InFlightCall {
  readonly name: OpenSpan['name'];
  readonly traceId: string;
  readonly spanId: string;
  readonly channel: string;
  readonly handle: string;
  readonly start: string;
}

/** Where bringing an agent online reports its progress, and the agent's own announcement. */
export interface OnlineSink {
  phase(phase: OnlinePhase, detail: string): void;
  /**
   * The agent's announcement; `resumed` when it resumed saved state (agent-persistence R8); `exposesFiles` when it is
   * cloud-granted and the channel's file space holds a file (agent-files R7).
   */
  announced(message: ChannelMessage, resumed?: ResumedFrom, exposesFiles?: true): void;
  /**
   * A user's message from before the restart is being re-sent to the agent, in `conversation` (agent-persistence
   * R9 (i)): called in the tick the channel starts or joins it, so the caller can watch it from its first event.
   */
  resent(conversation: string, savedAt: string): void;
}

/** Where launching a team reports its progress: each member as it starts and as it comes online, besides each one's phases. */
export interface TeamSink extends OnlineSink {
  member(name: string, recipe: string): void;
  /**
   * Called once a member is online, before `launched` says so: a promise the launch waits for, which fails the member's
   * start when it rejects, or undefined for a member that holds nothing to wait for (docs/plans/chat.md, design 5.3: an
   * application's API member, whose document must be good before its team is whole).
   */
  joined?(agent: OnlineAgent): Promise<void> | undefined;
  launched(agent: OnlineAgent): void;
  /** Every member is online: said before any member's re-sends are released (R9 (i)). */
  teamLaunched(agents: readonly OnlineAgent[]): void;
}

/** How a container killed by SIGKILL exits: 128 + 9. */
const KILLED_EXIT_CODE = 137;
/** Bound on a stopped container's exit being seen, once `runtime.stop` has returned. */
const STOP_WAIT_MS = 30_000;

/** A channel's stop in progress (portal-demo-stop R2). */
interface ChannelStopRun {
  readonly done: Promise<readonly string[]>;
  readonly told: string[];
  readonly listeners: Set<(handle: string) => void>;
}

/**
 * What a team's launch has decided on its channel (agent-persistence R1, R14), as `persistChannel` records it under the
 * channel's persistence lock and `endTeamLaunch` gives it back: whether it is counted in `launchingOn` — from its
 * decision until it is whole or has failed — and the PersistedChannel it published or joined, which it holds until
 * then, and for good once whole.
 */
interface TeamLaunch {
  counted: boolean;
  held: PersistedChannel | undefined;
  /** The end of the last checkpoint of the persistence its failure took away. */
  ended?: Promise<void>;
  /**
   * The channel's resume record (film-crew R29a), read at the set-up of a launch whose team names a member to resume
   * and whose space is filled from a saved generation (R34): the launch that may resume a production.
   */
  resume: ResumeRecord | undefined;
  /** The run whose workspace volumes this launch made (docs/plans/archive/coding-team.md R8); removed when the launch fails. */
  workspaceRun?: string;
  /** Its hold on its team's data folder (model-training-team R21), settled when the launch is over. */
  dataHold?: DataFolderHold;
}

/**
 * How long a team's set-up waits its turn at the persistence lock of a channel whose space is bounded at `entries`
 * (agent-persistence R14; the cleanup review's R1-DESIGN-005; debt D186): past the longest holder — another team's
 * set-up, through its saved files' fill, at most spaceFillLongestMs (the space lock's wait, then the fill's docker
 * calls, a measurement's one a page and, for a space saved in increments, one for each archive of `C` bytes its
 * `savedBytes` restore in: docs/plans/archive/film-crew.md R34 item 4) — with a minute more for its reads and sha256 checks; a
 * reset's removals take far less. It follows the space lock's bounds as they change. Past it the launch is refused,
 * logged `team.wait_timed_out`: 540 s for a space no allowance has sized and nothing saved in increments.
 */
function setupLockWaitMs(entries: number, savedBytes: number): number {
  return spaceFillLongestMs(entries, savedBytes) + 60_000;
}

/** The holder a reset names itself as on a channel's persistence lock, as a waiting team's `team.waiting` says it. */
const RESET_HOLDER = '--reset-state';

/** The most characters of a failed tool call's reason a `tool_done` carries (docs/plans/archive/portal-agent-activity.md R3). */
const TOOL_OUTCOME_MAX = 64;

/** Adds `by` to a counter by key, dropping the key at zero. */
function count(counts: Map<string, number>, key: string, by: 1 | -1): void {
  const n = (counts.get(key) ?? 0) + by;
  if (n <= 0) counts.delete(key);
  else counts.set(key, n);
}

/**
 * What a channel's final checkpoint waits for from one of its agents once every stop has begun: a persisted agent's
 * stop checkpoint, which stopRecord sets as the stop begins, or any other agent's exit.
 */
function finalWaitFor(record: AgentRecord): Promise<unknown> {
  return record.persisted === undefined
    ? record.gone
    : present(record.stopCheckpointed, "a persisted agent's stop checkpoint, set as its stop began");
}

/**
 * A fill that says which archive it is on (docs/plans/archive/film-crew.md R34 item 4): a space saved in increments is
 * restored in several, each reported as the phase `restoring <i>/<n>`. A space saved whole is one copy, as before,
 * and reports none.
 */
function restoringIn(fill: SpaceFill, phase: OnlineSink['phase']): SpaceFill {
  if (fill.rest === undefined) return fill;
  return {
    ...fill,
    onArchive: (i, n) => {
      phase('restoring', `${String(i)}/${String(n)}`);
    },
  };
}

/** The catalogue ids of the local models a launch asks servers for: its chat model and its embedding model, when local. */
function localModels(launch: PreparedLaunch): string[] {
  return [launch.entry?.id, launch.embeddingEntry?.id].filter((m): m is string => m !== undefined);
}

/** A measurement call's fields beside `model` (docs/plans/archive/model-training-team.md R37): every other is refused. */
const MEASUREMENT_FIELDS: ReadonlySet<string> = new Set(['messages', 'maxTokens', 'tools']);

/** Brings agents online, keeps track of them, and carries their channel, model and module calls, restarts and stops. */

/** The channel, agent and meter conversation of an application setup page's test call (docs/plans/chat.md, "Capabilities"). */
const MODULE_SETUP = 'module-setup';

/** A refused reservation's words, for the setup page's test. */
function reservedRefusal(reserved: Exclude<ReserveOutcome, { readonly ok: true }>, module: string): string {
  if (reserved.reason === 'budget_exceeded')
    return `the ${reserved.cap} cap of ${String(reserved.limit)} USD would be passed`;
  if (reserved.reason === 'not_enabled') return `module ${module} is not enabled`;
  return 'metering.json does not parse';
}

export class AgentSupervisor {
  /** The staged contexts a launch holds, so a prune never removes one in use (debt D322). */
  private readonly stagedContexts = new StagedContexts();
  /** By token: the agent API identifies callers only by their token. */
  private readonly records = new Map<string, AgentRecord>();
  /** Every token issued in this run, an exited agent's too: none is ever written to a transcript (inspectable-logs R4). */
  private readonly issued = new Set<string>();
  private readonly launching = new Map<string, Promise<OnlineAgent>>();
  /** The asha.chat and asha.embed spans of model calls in flight: whether a call is in flight comes from here, not the trace files. */
  private readonly inFlight = new Set<OpenSpan>();
  /** Woken each time no model call is in flight. */
  private idleWaiters: (() => void)[] = [];
  /** Set by stopAll: from then on nothing is launched. */
  private closing = false;
  /** One blackboard per channel, for as long as the daemon keeps the channel (docs/plans/archive/agent-tools.md R10). */
  private readonly blackboards = new WeakMap<Channel, Blackboard>();
  /** Persisted identities in use — launching, online, stopping — or being erased, by key (agent-persistence R2, R16). */
  private readonly inUse = new Map<string, 'agent' | 'erase'>();
  /** The offline parts of the erases of each channel, the last one's end: the next begins when it has ended (R63). */
  private readonly offlineErases = new Map<string, Promise<void>>();
  /** The persistence of each channel a team persisting its board is on (R14). */
  private readonly persistedChannels = new Map<Channel, PersistedChannel>();
  /**
   * The channels whose file space is a team launch's alone: none was there as it began, or it filled an empty one, and no
   * team has come online whole since, nor a solo agent. The last launch to fail there removes it (`leaveNoSpace`).
   */
  private readonly launchSpaces = new Set<string>();
  /**
   * How many team launches hold each published persistence (R1; the cleanup review's R1-DESIGN-004): each that
   * published or joined it, while it launches, and for good once whole. A failed launch gives its hold back, and the
   * last one given back removes the persistence (`releaseHold`). A solo agent never holds one.
   */
  private readonly persistHolds = new WeakMap<PersistedChannel, number>();
  /**
   * Each channel's persistence lock, by name (R5, R14; the cleanup review's R1-DESIGN-002, R1-DESIGN-005): one team's
   * set-up (`persistChannel`) or one reset of its saved state at a time, first come first served. A team decides on
   * the channel only while it holds it, so it decides against what every team before it decided, never against a
   * launch still undecided; a team launched while a reset runs waits for it to end before it reads the channel's pointer.
   */
  private readonly setupLocks = new Map<string, ChannelLock>();
  /** The deadlines of the stop begun, once one has (R10). */
  private stopDeadlines: StopDeadlines | undefined;
  /**
   * Each channel stopping on its own, by name, and its stop's deadlines (portal-demo-stop R2): its persisted agents and
   * board see a stop of the daemon — entries left for the next run, checkpoints bounded by these deadlines.
   */
  private readonly channelStopDeadlines = new Map<string, StopDeadlines>();
  /** Saved state's routes (agent-persistence R5, R16). */
  readonly state: StateOperations;
  /**
   * The home's licence agreement (docs/plans/archive/licence-agreement.md R1–R4): every launch's check before anything starts
   * (R3), and the control route's yes (R4).
   */
  readonly licences: LicenceAgreements;
  /**
   * The chat model servers, each with a recipe, whose idle prompts have been stored since that recipe's first answered
   * call there (`<baseUrl> <recipe>`): one store request per pair, since a recipe's agents share one prompt prefix (D44).
   */
  private readonly promptsStored = new Set<string>();
  /** Every store request made, one per entry of promptsStored, each settled once logged; stopAll waits for them. */
  private readonly stores: Promise<void>[] = [];
  /** Aborted when stopAll begins: a store request still going ends at once (no later call could use the store). */
  private readonly storesAbandoned = new AbortController();
  /** Aborted when stopAll begins: a remote caller's chat still going ends at once, as an exited agent's does (R40). */
  private readonly remoteAbandoned = new AbortController();
  /**
   * Aborted as stopAll begins: an engine build in flight is killed, its process groups with it (docs/plans/archive/model-builds.md
   * R24), since the stop does not wait for a launch and nothing would bound a build the daemon left behind.
   */
  private readonly engineBuildsAbandoned = new AbortController();
  /**
   * Aborted as stopAll begins: a launch staging its image gives up at its next step and removes what it was writing
   * (chat plan, leftover 17).
   */
  private readonly launchesAbandoned = new AbortController();
  /**
   * Every image staging in hand, each settled once it has made its folder or given up: a launch staging has no record
   * for stopAll to stop, and stopAll waits for these, so that nothing of one is written under the home after it resolves.
   */
  private readonly stagings = new Set<Promise<void>>();
  /** A persisted team's saved files, for the space its first member's start creates (agent-files R15). */
  private readonly pendingFills = new Map<Channel, SpaceFill>();
  /**
   * A persisted team's saved spaces (model-training-team R29), by name, for the space each one's first member makes
   * at its start; given back with the channel's own fill.
   */
  private readonly pendingSpaceFills = new Map<Channel, Map<string, SpaceFill>>();
  /**
   * The allowance of the team on each channel (docs/plans/archive/film-crew.md R32): claimed by each launch of a team that
   * declares one as it decides to come onto the channel, the channel's being the first claim still held; a launch
   * that fails gives back its own claim alone, and all go with the channel's stop. A member of that team sizes the
   * channel from it.
   */
  private readonly allowances = new ChannelClaims<
    Channel,
    TeamLaunch,
    { readonly team: string; readonly allowance: Allowance }
  >();
  /**
   * The member each channel's team resumes at a relaunch (docs/plans/archive/film-crew.md R29a): claimed and given back as
   * the allowance is. Only that member's token may write the channel's resume record.
   */
  private readonly resumables = new ChannelClaims<
    Channel,
    TeamLaunch,
    { readonly team: string; readonly member: string }
  >();
  /** Each connected agent's way to hear its channel's bounds (R32), by its token: a `bounds` event on its stream. */
  private readonly boundsListeners = new Map<string, (bounds: SpaceBounds) => void>();
  /** Channels an agent that keeps memory has come online on in this run (extension-modules R25): tainted until the stop. */
  private readonly memoryChannels = new Set<Channel>();
  /**
   * Each approved call asha is making (R12 (e)), in flight: how to abandon it — each is abandoned, and logged so, when
   * the daemon stops — and the fields its `module.failed` line carries (B-18).
   */
  private readonly approvedInFlight = new Map<
    AbortController,
    {
      readonly agent: string;
      readonly channel: string;
      readonly module: string;
      readonly tool: string;
      readonly approval: string;
    }
  >();
  /** Each approved call being made, until its outcome is audited (R12 (e)): the stop waits for them after the reclaim. */
  private readonly approvedCalls = new Set<Promise<unknown>>();
  /** Each restartable agent's restarts, by `<channel> <handle>` (patterns-phase-3 R12, R13). */
  private readonly restartHistory = new Map<string, RestartHistory>();
  /**
   * The restarts going on, each settled once it has restarted the agent, reached the limit, or given up (R14), with
   * its channel's name: a channel's stop waits for its own (docs/plans/archive/portal-demo-stop.md R2).
   */
  private readonly restartJobs = new Map<Promise<void>, string>();
  /**
   * The restarts going on, by `<channel>|<recipe id>` (the s1 review's R1-DESIGN-007): one settle each, so
   * `ensureOnline` waits for the restarted agent instead of launching a second instance of the recipe in the
   * window between the agent's exit and its restart's announcement.
   */
  private readonly restarting = new Map<string, { readonly promise: Promise<OnlineAgent> }>();
  /**
   * The channels being stopped one by one (portal-demo-stop R2), each with its stop, the handles it has told of, and
   * every caller to tell of the rest: a second stop of the channel joins the first and hears every handle.
   */
  private readonly channelStops = new Map<string, ChannelStopRun>();
  /**
   * The launches that have decided to come onto each channel, by name, and are not yet whole (R1): each agent's start,
   * from its first check until it hands over to its record or fails; and each team's, from its decision under the
   * channel's persistence lock until it is whole or has failed. A team still deciding is not counted: what it will
   * occupy is not known yet (the cleanup review's R1-DESIGN-005).
   */
  private readonly launchingOn = new Map<string, number>();
  /**
   * Each launch in progress, by its channel's name (portal-demo-stop R1, R2): a solo or a team launch from its entry, and
   * each start, until it settles. A channel's stop waits for its own; `hasAgentsOn` and a reset count them.
   */
  private readonly launchJobs = new Map<Promise<void>, string>();
  /** Each team launch in progress, its team and channel (docs/plans/archive/team-notes.md R15): a reset of its notes waits. */
  private readonly teamLaunches = new Set<{ readonly team: string; readonly channel: string }>();
  /**
   * Local models a launch or a restart in progress needs before its record holds them, counted by catalogue id
   * (portal-demo-stop R3): registered before the launch asks for a server, so stopIdle never stops one it is given.
   */
  private readonly modelHolds = new Map<string, number>();
  /**
   * Launches from agents' grants (patterns-phase-3 R30), by channel, launcher and conversation: begun and not failed.
   * An entry is dropped when its conversation settles.
   */
  private readonly launchCounts = new Map<string, number>();
  /** The records whose failure has been said (sayFailed, demo-scene-refresh R6): once each. */
  private readonly failuresSaid = new WeakSet<AgentRecord>();

  constructor(private readonly props: AgentSupervisorProps) {
    this.licences = new LicenceAgreements({
      file: join(props.ashaHome, LICENCE_AGREEMENT_FILE),
      root: props.root,
      installed: props.modules.installed,
      clock: props.clock,
      logger: props.logger,
    });
    this.state = new StateOperations(props, {
      inUse: this.inUse,
      // A channel with anything on it, launching onto it or persisted there, or whose reset runs, is online (R5).
      channelBusy: (channel) => this.hasAgentsOn(channel) || this.setupLocks.get(channel)?.busy === true,
      anyChannelBusy: () =>
        [
          ...this.launchJobs.values(),
          ...[...this.records.values()].map((r) => r.channel.name),
          ...[...this.persistedChannels.keys()].map((c) => c.name),
          ...[...this.setupLocks].flatMap(([channel, lock]) => (lock.busy ? [channel] : [])),
        ].sort(byCodeUnit)[0],
      holdChannel: (channel) =>
        present(this.setupLock(channel).tryAcquire(RESET_HOLDER), `channel ${channel}'s free lock`),
      stagedContexts: this.stagedContexts,
      // team-notes R15: any record of the team (connected, launching or restarting) or a launch of it in progress.
      teamOnline: (team) =>
        [
          ...[...this.records.values()].flatMap((r) => (r.launch.team === team ? [r.channel.name] : [])),
          ...[...this.teamLaunches].flatMap((l) => (l.team === team ? [l.channel] : [])),
        ].sort(byCodeUnit)[0],
    });
  }

  /** Every agent online, as `GET /v1/health`'s `agents` lists it — handle, channel, recipe, image, any cloud grant — by channel and handle. */
  list(): AgentSummary[] {
    return this.online()
      .map((r) => ({
        handle: present(r.handle, "an online agent's handle"),
        channel: r.channel.name,
        recipe: r.recipe.id,
        image: r.image.name,
        ...(r.modules.cloud.length === 0 ? {} : { cloud: r.modules.cloud }),
      }))
      .sort((a, b) => (a.channel + a.handle < b.channel + b.handle ? -1 : 1));
  }

  /**
   * The agents online on a channel, each with its recipe, its team, its team's entry and whether it is that entry
   * (team-default-recipient R2), and its recipe's model, for the telemetry (docs/plans/archive/portal.md R10).
   */
  telemetryAgents(channel: Channel): TelemetryAgent[] {
    return this.online()
      .filter((r) => r.channel === channel)
      .map((r) => ({
        handle: present(r.handle, "an online agent's handle"),
        recipe: r.recipe.id,
        team: r.team,
        teamEntry: r.launch.teamEntry,
        entry: r.launch.isEntry,
        model: modelName(r),
      }));
  }

  /**
   * Whether `stopAll` has begun. A method, not a direct read of the field: a concurrent `stopAll` can set it while
   * this call is suspended at an `await`, a race the type checker's control-flow analysis cannot see across — so a
   * direct read right after an earlier check of the same field is (wrongly) typed as always false.
   */
  private isClosing(): boolean {
    return this.closing;
  }

  /** Whether `token` is a token this supervisor issued to an agent it started (the agent API's authentication). */
  isAgentToken(token: string): boolean {
    return this.records.has(token);
  }

  /**
   * How many image stagings are in hand: a launch's, from its start until it has made its folder or given up. Zero when no
   * launch is staging, so a count that stays above it names a staging nothing forgot (chat plan, leftover 17).
   */
  stagingsInHand(): number {
    return this.stagings.size;
  }

  /** Every token issued to an agent in this run, online or exited (docs/plans/archive/inspectable-logs.md R4). */
  issuedTokens(): readonly string[] {
    return [...this.issued];
  }

  /**
   * Cloud Connect 3 (the web plan cloud-connect-live-channels, R29): whether a call of `tool` by the agent `handle` on
   * `channel` may be consequential, as the call route decides it (R15) without the call's arguments: a tool granted
   * `consequential`, or a command granted `egress` in a recipe with an untrusted-input tool. The agent is found by its
   * channel and handle together, since handles are numbered per channel (the security review of 2026-11-30, L2). An
   * agent or tool this run does not know counts as one, so its arguments never leave the machine.
   */
  toolMayBeConsequential(channel: string, handle: string, tool: string): boolean {
    const record = [...this.records.values()].find((each) => each.channel.name === channel && each.handle === handle);
    const granted = record?.modules.tools.get(tool);
    if (record === undefined || granted === undefined) return true;
    return (
      granted.classes.includes('consequential') ||
      (granted.kind === 'command' && granted.classes.includes('egress') && record.modules.untrustedInput)
    );
  }

  /**
   * The space route (agent-files R3a), asked before a file is sent: what the channel's space holds, its bounds, and the
   * cloud-granted agents the file may reach (R7). It makes no space (applications R81a): the file is kept by the daemon
   * (files/held.ts) and copied in with its message, once its agents are there. With a `recipe`, whose agent the message
   * launches, the launch's own checks come first, its licences among them.
   */
  async prepareSpace(
    channel: Channel,
    recipeName: string | undefined,
    sink: Pick<OnlineSink, 'phase'>,
    rungs: LaunchRungs = {},
  ): Promise<{
    readonly bytes: number;
    readonly entries: number;
    readonly cloudAgents: readonly string[];
    /** The space's own ceilings (docs/plans/archive/film-crew.md R32): what the CLI and the portal check a file against. */
    readonly bounds: SpaceBounds;
  }> {
    const online = this.online().filter((r) => r.channel === channel && !r.stopping);
    // Resolved as the message's own launch after it resolves it, the agent's saved rung read (model-ladder R8), so the
    // licence asked for and the rung said are the ones that launch takes (the short review's R1-DESIGN-003).
    const recipe =
      recipeName === undefined
        ? undefined
        : await this.resolvedOne(
            await this.props.definitions.recipe(recipeName),
            channel.name,
            sink.phase.bind(sink),
            rungs,
          );
    if (recipe !== undefined) {
      const use = { recipes: [recipe], team: null };
      const progress = (line: string): void => {
        sink.phase('modules', line);
      };
      // The message after the space launches the recipe's agent unless one is online on the channel, as ensureOnline
      // decides: agreed first, before anything starts (docs/plans/archive/licence-agreement.md R3; the step-2 code review's
      // R1-DESIGN-003 — another recipe's agent online is no reason to skip it). With its agent online, the message goes
      // to that agent, as one without a file does.
      if (online.some((r) => r.recipe.id === recipe.id)) await this.moduleEnsure(use, progress);
      else await this.refuseUnagreed(recipe.id, use, progress);
    }
    const prepared =
      recipe === undefined
        ? undefined
        : await this.prepare({
            recipe,
            recipeFile: join(this.props.definitions.recipesDir, `${recipe.id}.json`),
            folder: this.props.definitions.recipesDir,
            name: null,
            team: null,
            teamRoots: [],
            spaces: [],
            teamEntry: null,
            isEntry: false,
            topics: [],
            launchable: [],
          });
    const usage = await this.usageNow(channel.name);
    const cloudAgents = [
      ...online.filter((r) => r.modules.cloudGranted).map((r) => present(r.handle, "an online agent's handle")),
      ...(prepared !== undefined && prepared.modules.cloudGranted ? [prepared.recipe.id] : []),
    ];
    return {
      bytes: usage.bytes,
      entries: usage.entries,
      cloudAgents,
      bounds: spaceBoundsOf(this.props.files.boundsOf(channel.name)),
    };
  }

  /**
   * What the channel's space holds now, or nothing: for one that is not made, which a file never makes (applications
   * R81a), and for one a team's start or stop holds, where the file's copy with its message measures it again.
   */
  private async usageNow(channel: string): Promise<Pick<SpaceResponse, 'bytes' | 'entries'>> {
    if (!this.props.files.exists(channel)) return { bytes: 0, entries: 0 };
    try {
      return await this.props.files.usage(channel);
    } catch (error) {
      if (error instanceof SpaceBusy || !this.props.files.exists(channel)) return { bytes: 0, entries: 0 };
      throw error;
    }
  }

  /**
   * A production sizes its allowance (docs/plans/archive/film-crew.md R32): a member of the team whose `team.json` declares
   * one, in a conversation in which it holds a delivery, gives the count of every unit not yet finished. Each figure
   * becomes the larger of its current value and what is used or held now plus the allowance's base plus every counted
   * unit: the conversation's posts budget, and the channel space's bytes, entries, returned files and largest
   * returned file. Every agent on the channel is told the space's bounds, and `channel.allowance` is logged with every
   * figure and the disk's free bytes. Nothing here refuses for free disk: a bytes figure is a ceiling, not a
   * reservation. Refused, naming the figure, for a unit the allowance does not name and a count that is not a
   * non-negative whole number.
   */
  async size(token: string, request: SizeRequest): Promise<SizeResponse> {
    const record = this.requireOnline(token);
    const handle = present(record.handle, "the agent's handle");
    const { channel } = record;
    const declared = this.allowances.of(channel);
    if (declared === undefined)
      throw new AgentRequestInvalid(
        `${handle}'s team declares no allowance for channel ${channel.name}: only a member of a team whose team.json has one sizes it`,
      );
    if (record.team !== declared.team)
      throw new AgentRequestInvalid(
        `channel ${channel.name} is sized by the allowance of team ${declared.team}: only its members size it, and ${handle} is not one`,
      );
    if (!channel.heldConversations(handle).includes(request.conversation))
      throw new AgentRequestInvalid(`${handle} holds no delivery in conversation ${request.conversation}`);
    const problem = unitCountsProblem(declared.allowance, request.units);
    if (problem !== undefined) throw new AgentRequestInvalid(problem);
    if (!this.props.files.exists(channel.name))
      throw new AgentRequestInvalid(`channel ${channel.name} has no file space`);
    const space = await this.props.files.usage(channel.name);
    // Read after the listing, in one turn with the raise: what is held and used now.
    const used = channel.postsUsed(request.conversation);
    const budget = channel.budgetOfConversation(request.conversation);
    if (used === undefined || budget === undefined || !this.props.files.exists(channel.name))
      throw new AgentRequestInvalid(`conversation ${request.conversation} or its channel's file space is gone`);
    const now = this.props.files.boundsOf(channel.name);
    const sized = sizedFigures({
      allowance: declared.allowance,
      counts: request.units,
      held: {
        posts: used,
        bytes: space.bytes,
        entries: space.entries,
        returned: this.props.files.recordsHeld(channel.name),
      },
      current: { ...now, posts: budget.posts },
    });
    // Refused before anything is raised: figures no agent would accept as bounds, or no timer as a wait (R32).
    const over = sizedProblem(sized);
    if (over !== undefined) throw new AgentRequestInvalid(over);
    const bounds = this.props.files.raise(channel.name, sized);
    const posts = channel.raisePosts(request.conversation, sized.posts);
    const figures: SizeResponse = {
      posts,
      bytes: bounds.bytes,
      entries: bounds.entries,
      returned: bounds.returned,
      fileBytes: bounds.fileBytes,
      returnMs: bounds.returnMs,
    };
    this.props.logger.info('channel.allowance', {
      channel: channel.name,
      team: declared.team,
      handle,
      conversation: request.conversation,
      units: request.units,
      ...figures,
      free: space.free,
      volumeBytes: space.volumeBytes,
    });
    this.tellBounds(channel);
    return figures;
  }

  /**
   * A team's entry member says whether a relaunch resumes it (docs/plans/archive/film-crew.md R29a): accepted only from the
   * member its team's `resume` names, and only in a conversation in which it holds a delivery. The daemon then writes
   * `{resume, user, conversation, message, at}` — the user the conversation's asker as the channel records it, the
   * message its input (a conversation is named by its input's id) — as the channel's resume record, in its state
   * directory and never in its file space. Anything else is refused, naming the rule, and writes nothing.
   */
  async resume(token: string, request: ResumeRequest): Promise<void> {
    const record = this.requireOnline(token);
    const handle = present(record.handle, "the agent's handle");
    const { channel } = record;
    const declared = this.resumables.of(channel);
    // The team's entry member itself: an agent a member launched may bear its name, and is never the entry.
    const named =
      declared !== undefined &&
      record.team === declared.team &&
      record.launch.isEntry &&
      record.launch.name === declared.member;
    if (!named)
      throw new AgentRequestInvalid(
        `${handle} keeps no resume record for channel ${channel.name}: only the member a team's team.json names in resume does`,
      );
    const user = channel.askerOf(request.conversation);
    if (user === undefined || !channel.heldConversations(handle).includes(request.conversation))
      throw new AgentRequestInvalid(`${handle} holds no delivery in conversation ${request.conversation}`);
    await this.props.state.writeResume(channel.name, {
      resume: request.resume,
      user,
      conversation: request.conversation,
      message: request.conversation,
      at: this.props.clock().toISOString(),
    });
  }

  /**
   * A relaunched team's production resumed (R29a): its files were restored from a saved generation, its team names a
   * member to resume, and the channel's own record — which only {@link resume} writes, read at the launch's set-up
   * ({@link restorePersistence}) — says so. One input from the record's user to that member alone, in a new
   * conversation, its text the team's `resume.text`, logged `team.resumed`. With no record, or one that says no,
   * nothing is posted. No await: it runs in the turn that found the team whole, so the member is on the channel.
   */
  private resumeProduction(
    channel: Channel,
    team: Team,
    record: ResumeRecord | undefined,
    members: readonly PreparedLaunch[],
    started: readonly OnlineAgent[],
  ): void {
    const resume = team.resume;
    if (resume === undefined || record?.resume !== true) return;
    const entry = started[members.findIndex((m) => m.isEntry && m.name === resume.member)];
    const handle = present(entry, `the online agent of ${team.id}'s resumed member ${resume.member}`).handle;
    channel.postResume({
      to: handle,
      user: record.user,
      text: resume.text,
      savedAt: record.at,
      originalConversation: record.conversation,
      originalMessage: record.message,
    });
    this.props.logger.info('team.resumed', {
      channel: channel.name,
      team: team.id,
      member: resume.member,
      user: record.user,
    });
  }

  /** Tells every connected agent on the channel its space's bounds as they now are (R32): a `bounds` event each. */
  private tellBounds(channel: Channel): void {
    const bounds = spaceBoundsOf(this.props.files.boundsOf(channel.name));
    for (const record of this.records.values())
      if (record.channel === channel) this.boundsListeners.get(record.token)?.(bounds);
  }

  /** The bounds of the token's agent's channel space, for its welcome (R32): the defaults while no allowance has sized it. */
  boundsFor(token: string): SpaceBounds {
    return spaceBoundsOf(this.props.files.boundsOf(this.require(token).channel.name));
  }

  /**
   * What the listing of the token's agent's channel space finds (R32, R32b): its bytes and entries, and the free bytes
   * and size of colima's one data disk — a threshold for the lead that reads it, at the moment it is read.
   */
  async space(token: string): Promise<SpaceResponse> {
    const record = this.requireOnline(token);
    if (!this.props.files.exists(record.channel.name))
      throw new AgentRequestInvalid(`channel ${record.channel.name} has no file space`);
    return this.props.files.usage(record.channel.name);
  }

  /**
   * An output with files (agent-files R12, `reply_with_files`): the files copied out of the space and checked under
   * its lock, then the message posted carrying their records — or, the first file refused, nothing posted.
   */
  async postWithFiles(
    token: string,
    request: { readonly conversation: string; readonly text: string; readonly files: readonly string[] },
    parentSpanId: string,
  ): Promise<
    | { readonly ok: true; readonly message: ChannelMessage }
    | { readonly ok: false; readonly file: string; readonly rule: string; readonly reason?: 'returned_full' }
  > {
    const record = this.requireOnline(token);
    const user = record.channel.askerOf(request.conversation);
    if (user === undefined) throw new AgentRequestInvalid(`unknown conversation ${request.conversation}`);
    // Only an agent offered reply_with_files may return files (R12; completion review, finding 11): refused like any
    // other return, before anything is copied.
    if (!record.tools.selected.includes(REPLY_WITH_FILES_TOOL_NAME)) {
      const file = request.files[0] ?? '';
      const rule = `recipe ${record.recipe.id} does not select ${REPLY_WITH_FILES_TOOL_NAME}`;
      this.props.logger.error('files.refused', {
        channel: record.channel.name,
        reason: 'file_refused',
        name: file.split('/').at(-1) ?? file,
        error: new Error(rule),
      });
      return { ok: false, file, rule };
    }
    const returned = await this.props.files.returnFiles({
      channel: record.channel.name,
      conversation: request.conversation,
      user,
      handle: present(record.handle, "the agent's handle"),
      paths: request.files,
    });
    if (!returned.ok) return returned;
    const message = record.channel.post({
      from: present(record.handle, "the agent's handle"),
      kind: 'output',
      text: request.text,
      conversation: request.conversation,
      parentSpanId,
      files: returned.files,
    });
    // An output with files: a channel saved in increments is checkpointed after each (film-crew R34 item 2).
    this.persistedChannels.get(record.channel)?.wrote();
    return { ok: true, message };
  }

  /**
   * An agent launches a recipe its grant names onto its channel, for the conversation of the delivery it holds
   * (docs/plans/archive/patterns-phase-3.md R29, R30, R32): under its team identity, the recipe id its base name. Refused, with
   * nothing started, when it does not hold the delivery (`not_holding_delivery`), the recipe is not in its grant
   * (`not_granted`), or it has launched `maxPerConversation` agents for that conversation (`launch_cap`); a start that
   * fails is `launch_failed`, and one whose caller hung up first (`abandon`) is killed and `abandoned`. Once online,
   * the launched agent is stopped when that conversation settles or its launcher leaves the channel, whichever is first.
   */
  async launchFor(
    token: string,
    request: { readonly delivery: string; readonly recipe: string },
    abandon: AbortSignal,
  ): Promise<LaunchOutcome> {
    const launcher = this.requireOnline(token);
    const checked = this.launchChecks(launcher, request);
    if (!checked.ok) return checked;
    const { channel } = launcher;
    const { by, conversation, launchable, key, launched } = checked;
    // Reserved before anything awaits, so two launches at once cannot both pass the cap; given back if the launch fails.
    if (launched === 0) channel.whenSettled(conversation, () => this.launchCounts.delete(key));
    this.launchCounts.set(key, launched + 1);
    const giveBack = (): void => {
      const now = this.launchCounts.get(key);
      if (now !== undefined) this.launchCounts.set(key, now - 1);
    };
    const giveBackAndStart = async (): Promise<StartForLaunchResult> => {
      try {
        // The licence agreement first, before anything starts, and again once the boot's module ensure has settled
        // (docs/plans/archive/licence-agreement.md R3, question 2): refused, never asked, naming the outstanding items the
        // launch would use.
        const unagreed = await this.agreedOnceEnsured(launchable.recipe.id, {
          recipes: [launchable.recipe],
          team: launcher.team,
        });
        if (unagreed !== undefined) {
          giveBack();
          return { ok: false, outcome: { ok: false, reason: 'licences_not_agreed', detail: unagreed.message } };
        }
        const prepared = await this.prepare({
          recipe: launchable.recipe,
          recipeFile: launchable.recipeFile,
          folder: dirname(launchable.recipeFile),
          name: launchable.recipe.id,
          team: launcher.team,
          teamRoots: launcher.launch.teamRoots,
          // A member's launch of another recipe mounts none of its team's spaces (R29: no other container).
          spaces: [],
          teamEntry: launcher.launch.teamEntry,
          isEntry: false,
          topics: [],
          launchable: [],
        });
        const quiet: OnlineSink = { phase: () => undefined, announced: () => undefined, resent: () => undefined };
        const online = await this.start(prepared, channel, quiet, undefined, abandon);
        return { ok: true, online };
      } catch (error) {
        giveBack();
        return { ok: false, outcome: this.launchFailure(error, channel, by, request.recipe, conversation) };
      }
    };
    // The chat says what the launcher does before the new agent joins and greets (docs/plans/archive/demo-scene-refresh.md R14).
    channel.post({ from: by, kind: 'status', text: launchingStatus(request.recipe) });
    // A launch job from here, in the turn its stopping checks passed, until its start settles: the channel's stop waits
    // for it, as for every launch (portal-demo-stop R2; the cleanup review's R1-DESIGN-003).
    const endJob = this.beginLaunch(channel.name);
    const started = await giveBackAndStart().finally(endJob);
    if (!started.ok) {
      this.sayLaunchFailed(channel, by, request.recipe, started.outcome);
      return started.outcome;
    }
    const { online } = started;
    const record = [...this.records.values()].find((r) => r.container === online.container);
    if (record === undefined) throw new Error(`launchFor: ${online.container} came online and has no record`);
    // Online as the caller hung up: no agent is left that the model was told failed.
    if (abandon.aborted) {
      giveBack();
      this.props.logger.warn('agent.launch_abandoned', {
        by,
        recipe: request.recipe,
        conversation,
        container: online.container,
      });
      await this.stopRecord(record, 'its launch was abandoned', 'kill');
      const outcome = {
        ok: false,
        reason: 'abandoned',
        detail: `agent ${online.container}'s launch was abandoned`,
      } as const;
      this.sayLaunchFailed(channel, by, request.recipe, outcome);
      return outcome;
    }
    this.props.logger.info('agent.launched', {
      by,
      handle: online.handle,
      recipe: request.recipe,
      conversation,
      team: launcher.team,
    });
    this.wireLaunchStop(record, channel, by, conversation);
    return { ok: true, handle: online.handle };
  }

  /**
   * `launchFor`'s checks before anything starts (R30), in one turn: the daemon or the channel stopping, the launcher
   * down for its restart, the delivery it holds, its grant, and the cap — the refusal, or what the launch goes on with.
   */
  private launchChecks(
    launcher: AgentRecord,
    request: { readonly delivery: string; readonly recipe: string },
  ):
    | LaunchFailure
    | {
        readonly ok: true;
        readonly by: string;
        readonly conversation: string;
        readonly launchable: LaunchableRecipe;
        readonly key: string;
        readonly launched: number;
      } {
    if (this.isClosing()) return { ok: false, reason: 'stopping', detail: 'the daemon is stopping' };
    const { channel } = launcher;
    const by = present(launcher.handle, "the agent's handle");
    // A channel stopping launches nothing, as the daemon stopping does (the code review's round 2).
    if (this.channelStopDeadlines.has(channel.name))
      return { ok: false, reason: 'stopping', detail: `channel ${channel.name} is stopping` };
    // A launcher down for its restart launches nothing: its word would clear its failure's mark (R8).
    if (channel.isSuspended(by)) return { ok: false, reason: 'stopping', detail: `${by} is down for its restart` };
    let conversation: string;
    try {
      conversation = channel.heldConversation(by, request.delivery);
    } catch (error) {
      if (error instanceof CallRefused)
        return { ok: false, reason: 'not_holding_delivery', detail: `${by} holds no delivery ${request.delivery}` };
      throw error;
    }
    const grant = launcher.recipe.launch;
    const launchable = launcher.launch.launchable.find((l) => l.recipe.id === request.recipe);
    if (grant === undefined || launchable === undefined) {
      return {
        ok: false,
        reason: 'not_granted',
        detail:
          grant === undefined
            ? `recipe ${launcher.recipe.id} grants no launch`
            : `recipe ${launcher.recipe.id}'s launch grant names ${grant.recipes.join(', ')}, not ${request.recipe}`,
      };
    }
    const key = `${channel.name}\u0000${by}\u0000${conversation}`;
    const launched = this.launchCounts.get(key) ?? 0;
    if (launched >= grant.maxPerConversation)
      return {
        ok: false,
        reason: 'launch_cap',
        detail: `${by} has launched ${String(launched)} of its ${String(grant.maxPerConversation)} agents for conversation ${conversation}`,
      };
    return { ok: true, by, conversation, launchable, key, launched };
  }

  /**
   * A launch's licence check and the boot's tree-module ensure, before its module checks (docs/plans/archive/licence-agreement.md
   * R3; boot-module-ensure.md R2): R3's check first, before the ensure's wait; then the wait, its progress lines to
   * `onEnsureProgress`; then R3's check again, against the modules the ensure may have reinstalled meanwhile — a pack's
   * notice or model changed by a pull (the step-2 code review's R1-DESIGN-004). The refusal, or undefined to go on.
   */
  private async agreedOnceEnsured(
    target: string,
    use: LaunchUse,
    onEnsureProgress?: (line: string) => void,
  ): Promise<LicencesNotAgreed | undefined> {
    const before = await this.licences.check(target, use);
    if (before !== undefined) return before;
    await this.moduleEnsure(use, onEnsureProgress);
    return this.licences.check(target, use);
  }

  /**
   * The boot's tree-module ensure, for a launch that would use `use` (boot-module-ensure R2): waited for once, for its
   * recipes' grants and its team's own pack, whose notice the launch uses (licence-agreement R3) — so a launch waits
   * for the host packs' stage when any of them names a tree host pack (host-pack-auto-install R3).
   */
  private moduleEnsure(use: LaunchUse, onEnsureProgress?: (line: string) => void): Promise<void> {
    const grants = [...use.recipes.flatMap((r) => r.modules), ...(use.team === null ? [] : [use.team])];
    return this.props.modules.ensured(grants, onEnsureProgress);
  }

  /** R3's check for a launch from the user, around the boot's module ensure: its refusal thrown, nothing started. */
  private async refuseUnagreed(
    target: string,
    use: LaunchUse,
    onEnsureProgress?: (line: string) => void,
  ): Promise<void> {
    const refusal = await this.agreedOnceEnsured(target, use, onEnsureProgress);
    if (refusal !== undefined) throw refusal;
  }

  /**
   * The launcher's word that its launch failed (docs/plans/archive/demo-scene-refresh.md R14), with the launch's reason — said
   * only while it is on the channel, and online, to say it, and never for a stop, which ends the launcher too.
   */
  private sayLaunchFailed(channel: Channel, by: string, recipe: string, outcome: LaunchFailure): void {
    // A launcher suspended for its restart is down: its word would clear its failure's mark (R8). A stop, the daemon's
    // or its channel's, is said by the stop itself, and whether the launcher is still a member as it ends is timing.
    if (outcome.reason !== 'stopping' && channel.isMember(by) && !channel.isSuspended(by))
      channel.post({ from: by, kind: 'status', text: launchFailedStatus(recipe, outcome.reason) });
  }

  /** `launchFor`'s start failure, classified (R30): abandoned, stopping, or a plain launch failure, logged as such. */
  private launchFailure(
    error: unknown,
    channel: Channel,
    by: string,
    recipe: string,
    conversation: string,
  ): LaunchFailure {
    if (error instanceof LaunchAbandoned) {
      this.props.logger.warn('agent.launch_abandoned', { by, recipe, conversation, container: error.container });
      return { ok: false, reason: 'abandoned', detail: error.message };
    }
    // The stop's own refusal (start's checks before and after the container exists) is the stop's: said by the stop,
    // the caller told `stopping` (R30), and nothing logged of the launch.
    if (error instanceof AgentStartFailed && error.message.endsWith('is stopping'))
      return {
        ok: false,
        reason: 'stopping',
        detail: error.message.endsWith('the daemon is stopping')
          ? 'the daemon is stopping'
          : `channel ${channel.name} is stopping`,
      };
    // Otherwise the daemon, or the launcher's channel, began to stop while it launched: the caller is still told so,
    // as the route tells it once stopping (R30) — a stop is no launch failure (the code review's round 3) — but the
    // failure itself is never turned into a benign one (PRINCIPLES §11): said once, at warn, with its cause. The
    // container's own fates keep their agent.exited lines, so nothing here is logged twice.
    if (this.isClosing()) {
      this.props.logger.warn('agent.launch_failed_in_stop', {
        by,
        recipe,
        conversation,
        reason: classifyLaunch(error),
        error,
      });
      return { ok: false, reason: 'stopping', detail: 'the daemon is stopping' };
    }
    if (this.channelStopDeadlines.has(channel.name)) {
      this.props.logger.warn('agent.launch_failed_in_stop', {
        by,
        recipe,
        conversation,
        reason: classifyLaunch(error),
        error,
      });
      return { ok: false, reason: 'stopping', detail: `channel ${channel.name} is stopping` };
    }
    // Every start failure is the caller's data (R30), and a failure to find: at error, with its cause and stack.
    this.props.logger.error('agent.launch_failed', { by, recipe, conversation, reason: classifyLaunch(error), error });
    return { ok: false, reason: 'launch_failed', detail: error instanceof Error ? error.message : String(error) };
  }

  /**
   * R32: the launched agent stopped (drain) when the conversation settles or its launcher leaves, whichever comes
   * first — at once when either happened while it came online (the conversation settled as its launcher's delivery
   * ended, or the launcher left). `stopped` is a property of an object, not a plain variable: `stop` below can set
   * it from the synchronous call at `isMember` just below, and a direct read of a plain variable right after that
   * call is (wrongly) typed by the checker as always false — it cannot see that the closure's own assignment is
   * reachable from here.
   */
  private wireLaunchStop(record: AgentRecord, channel: Channel, by: string, conversation: string): void {
    const launchStop = { stopped: false };
    const hooks: { drop?: () => void; unwatch?: () => void } = {};
    const stop = (reason: string): void => {
      if (launchStop.stopped) return;
      launchStop.stopped = true;
      hooks.drop?.();
      hooks.unwatch?.();
      // stopRecord reports its own failures (agent.stop_failed); a rejection would be a defect, said here.
      this.stopRecord(record, reason, 'drain').catch((error: unknown) => {
        this.props.logger.error('agent.stop_failed', { container: record.container, error });
      });
    };
    hooks.unwatch = channel.watchAll((event) => {
      if (event.type === 'agent_left' && event.agent === by) stop(`its launcher ${by} left the channel`);
    });
    hooks.drop = channel.whenSettled(conversation, () => {
      stop(`the conversation ${conversation} it was launched for settled`);
    });
    if (!channel.isMember(by)) stop(`its launcher ${by} left the channel`);
    if (launchStop.stopped) {
      hooks.drop();
      hooks.unwatch();
    }
    void record.gone.then(() => {
      hooks.drop?.();
      hooks.unwatch?.();
    });
  }

  /** Brings the recipe's agent online on the channel, or reuses the one already online there. */
  async ensureOnline(
    recipeName: string,
    channel: Channel,
    sink: OnlineSink,
    rungs: LaunchRungs = {},
  ): Promise<OnlineAgent> {
    const key = `${channel.name}|${recipeName}`;
    const existing = this.online().find((r) => !r.stopping && r.channel === channel && r.recipe.id === recipeName);
    if (existing) {
      sink.phase('agent', `${present(existing.handle, "an online agent's handle")} already online on ${channel.name}`);
      return describe(existing);
    }
    const inFlight = this.launching.get(key);
    if (inFlight) {
      const agent = await inFlight;
      sink.phase('agent', `${agent.handle} already online on ${channel.name}`);
      return agent;
    }
    // A restart of the recipe's agent on this channel counts as the agent existing (the s1 review's R1-DESIGN-007):
    // between its exit and its restart's announcement the record lookups miss it, and launching anew here would put
    // a second instance beside the first once both are online. Its restart's attempt settles the promise with the
    // restarted agent online, at `restartSettled` — or rejects with what ended the restart (the limit, the stop).
    const restarting = this.restarting.get(key);
    if (restarting) {
      const agent = await restarting.promise;
      sink.phase('agent', `${agent.handle} restarted on ${channel.name}`);
      return agent;
    }
    const launch = this.launch(recipeName, channel, sink, rungs);
    this.launching.set(key, launch);
    try {
      return await launch;
    } finally {
      this.launching.delete(key);
    }
  }

  /** Starts a new instance of the recipe's agent on the channel, even if one is already online. */
  async launchNew(
    recipeName: string,
    channel: Channel,
    sink: OnlineSink,
    rungs: LaunchRungs = {},
  ): Promise<OnlineAgent> {
    return this.launch(recipeName, channel, sink, rungs);
  }

  /**
   * Launches every member of teams/<team>/ on the channel, in team.json's order, each under its own name
   * (collaborating-agents R5, R11). Every member's recipe, image, tools, models and documents are checked before
   * any container starts; a member that then fails to come online — or, started, leaves the channel or begins
   * stopping before the last is online — stops the members still on it, so a team is on the channel whole or not at
   * all, and the failure names the member. A persisted member's deliveries — its re-sends from before a restart among
   * them — are held until the whole team is online, and released only after `teamLaunched` (agent-persistence R9
   * (e)); a team that persists its board restores it before its first member starts, and is refused onto an online
   * channel persisting something else (R14).
   *
   * A launch onto a stopping daemon or channel is refused in the turn it begins; one in progress is a launch job, which
   * a channel's stop waits for (portal-demo-stop R2; the cleanup review's R1-DESIGN-003). The team's decision on the
   * channel — whether it takes the free channel, joins it, or is refused (R14) — is made under the channel's
   * persistence lock, one team at a time (`persistChannel`); a failed launch gives back what it decided, its
   * persistence removed once no team holds it (`releaseHold`).
   */
  async launchTeam(
    teamName: string,
    channel: Channel,
    sink: TeamSink,
    rungs: LaunchRungs = {},
  ): Promise<OnlineAgent[]> {
    const stopping = this.stoppingReason(channel.name);
    if (stopping !== undefined) throw refusedTeam(await this.props.definitions.team(teamName), stopping);
    const end = this.beginLaunch(channel.name);
    if (!this.props.files.exists(channel.name)) this.launchSpaces.add(channel.name);
    const launch: TeamLaunch = { counted: false, held: undefined, resume: undefined };
    const teamLaunch = { team: teamName, channel: channel.name };
    this.teamLaunches.add(teamLaunch);
    let whole = false;
    try {
      const agents = await this.launchTeamMembers(teamName, channel, sink, launch, rungs);
      whole = true;
      this.launchSpaces.delete(channel.name);
      return agents;
    } finally {
      this.endTeamLaunch(channel, launch, whole);
      // What this launch claimed for the channel goes with a launch that failed (film-crew R32, R29a).
      if (!whole) {
        // Its own claims alone: another launch's, made while this one was starting, stand (the channel's persistence
        // is held by count likewise). The space is under an allowance until the last is given back.
        if (this.allowances.release(channel, launch)) this.props.files.disallow(channel.name);
        this.resumables.release(channel, launch);
        // Its workspace volumes, made for this launch alone, go with it (coding-team R8): its install stopped first.
        if (launch.workspaceRun !== undefined) {
          await this.props.installs?.stop(launch.workspaceRun);
          await this.props.workspaces?.removeRun(channel.name, launch.workspaceRun);
        }
        await launch.ended;
        await this.leaveNoSpace(channel);
      }
      // Its data folder given back once no member of it is left (R21): at once for a launch that started none.
      launch.dataHold?.settle();
      this.teamLaunches.delete(teamLaunch);
      end();
    }
  }

  /**
   * The channel's file space removed by the last team launch to fail there, when it was made or filled for such launches
   * alone and nobody is on the channel or on the way to it: what is in it is the team's saved files, which are saved
   * still, and what a member of no team wrote. Left, it refused every later launch `files_space_in_use` until the daemon
   * restarted (found 2026-12-11). Kept where a person's file or an agent's returned one is in it, which nothing else may
   * hold. Under the channel's persistence lock, so a team launched meanwhile decides on the channel as this leaves it;
   * held by another, the channel is not this launch's to clear.
   */
  private async leaveNoSpace(channel: Channel): Promise<void> {
    const { name } = channel;
    const { files } = this.props;
    const release = this.setupLock(name).tryAcquire("a failed launch's clearing");
    if (release === undefined) return;
    try {
      const others = [...this.launchJobs.values()].filter((each) => each === name).length > 1;
      const someone = others || [...this.records.values()].some((record) => record.channel === channel);
      if (!this.launchSpaces.has(name) || someone || this.stoppingReason(name) !== undefined) return;
      if (!files.exists(name) || files.handedOn(name)) return;
      await files.remove(name);
      this.launchSpaces.delete(name);
    } catch (error) {
      // Logged where it happened (files.space_remove_failed): the launch's own failure is the one to answer.
      if (!(error instanceof FileSpaceRemoveFailed)) throw error;
    } finally {
      release();
    }
  }

  /**
   * Why nothing may launch onto the channel now (portal-demo-stop R2): the daemon or the channel is stopping. Public for the
   * applications' start of a team (chat step 10, R49), which is told `stopped` rather than a launch's refusal.
   */
  stoppingReason(channel: string): string | undefined {
    if (this.closing) return 'the daemon is stopping';
    return this.channelStopDeadlines.has(channel) ? `channel ${channel} is stopping` : undefined;
  }

  /** A launch onto the channel in progress, from here until the returned end (R1, R2): its stop waits for it. */
  private beginLaunch(channel: string): () => void {
    let settled!: () => void;
    const job = new Promise<void>((resolve) => (settled = resolve));
    this.launchJobs.set(job, channel);
    return () => {
      this.launchJobs.delete(job);
      settled();
    };
  }

  /** The channel's persistence lock (R5, R14), made on first use. */
  private setupLock(channel: string): ChannelLock {
    let lock = this.setupLocks.get(channel);
    if (lock === undefined) {
      lock = new ChannelLock();
      this.setupLocks.set(channel, lock);
    }
    return lock;
  }

  /**
   * A team launch's decision given back (R1, R14): no longer counted on the channel, and — unless the team came online
   * whole, which holds it for good — its hold on the persistence it published or joined released. Called once the
   * launch is over, or on a failure under the channel's persistence lock, before the lock is released, so the next
   * team decides on the channel as this launch leaves it (the cleanup review's R1-DESIGN-005). A second call does nothing.
   */
  private endTeamLaunch(channel: Channel, launch: TeamLaunch, whole: boolean): void {
    if (launch.counted) {
      launch.counted = false;
      count(this.launchingOn, channel.name, -1);
    }
    const held = launch.held;
    if (whole || held === undefined) return;
    launch.held = undefined;
    launch.ended = this.releaseHold(channel, held);
  }

  /**
   * A failed team launch's hold given back (the s1 review's R1-DESIGN-008; the cleanup review's R1-DESIGN-004): the last
   * hold on a persistence takes it away, so nothing of the teams that failed is left behind — a later launch must not
   * consume their saved files, use their board, or checkpoint their channel state (agent-persistence R1: only a team's
   * launch persists a channel; also the s1 review's R1-DESIGN-050). Whoever else is on the channel or launching onto it
   * holds nothing: a solo agent never persists it. Its saved files not yet filled always go (only its publication sets
   * them, and no other can publish while it is there, or while a stop that removed it runs). Once the channel or the
   * daemon is stopping, the persistence itself is the stop's, which finalises what it found published with its board
   * as it stands: removed here, the final checkpoint would save an empty board over the saved one. Taken away here, it
   * begins no checkpoint more; the end of the one running is returned.
   */
  private releaseHold(channel: Channel, held: PersistedChannel): Promise<void> | undefined {
    const left = present(this.persistHolds.get(held), "a held persistence's count") - 1;
    if (left > 0) {
      this.persistHolds.set(held, left);
      return undefined;
    }
    this.persistHolds.delete(held);
    this.pendingFills.delete(channel);
    this.pendingSpaceFills.delete(channel);
    if (this.persistedChannels.get(channel) !== held || this.stoppingReason(channel.name) !== undefined)
      return undefined;
    this.persistedChannels.delete(channel);
    this.blackboards.delete(channel);
    return held.end();
  }

  /**
   * A data folder team's folder (docs/plans/archive/model-training-team.md R21), held before any base or container: its set
   * checked again, `run/` made, and one run on it at a time — a second launch refused naming the first — the hold noted
   * on `decided` for the launch to settle. The root `job` its pack's jobs are given; undefined for a team that takes none.
   */
  private async holdDataFolder(team: Team, channel: Channel, decided: TeamLaunch): Promise<DataRoot | undefined> {
    if (team.dataFolder !== true) return undefined;
    const gate = this.props.dataFolders;
    if (gate === undefined)
      throw new Error(
        `team ${team.id} says "dataFolder": true (docs/plans/archive/model-training-team.md R21), but this daemon has no data folder gate: it cannot launch`,
      );
    const held = await gate.hold(team.id, `team ${team.id} on channel ${channel.name}`);
    if (!held.ok) throw new ModuleRefused(`team ${team.id}: ${held.reason}`);
    decided.dataHold = new DataFolderHold(held.folder, held.release);
    return {
      pack: this.props.definitions.packOfTeam(team)?.id,
      root: { name: DATA_ROOT, host: held.folder, mode: 'read' },
    };
  }

  /** A pack team's run-models lines (model-training-team R33), the install summary's without its indent; [] for none. */
  private async runModelsLines(team: Team): Promise<string[]> {
    const pack = this.props.definitions.packOfTeam(team);
    if (pack?.manifest.kind !== 'TeamPack' || pack.manifest.runModels === undefined) return [];
    const loaded = await loadRunModels(pack.manifest.runModels, { dir: pack.dir, team }, this.props.definitions);
    return runModelsSummaryLines(loaded).map((line) => line.trimStart());
  }

  /**
   * A pack team's bases (model-training-team R33's check 4, Answered 37): each base its manifest's `runModels` lists is
   * downloaded and verified into the model cache before any container starts, as a member's model is, its progress the
   * phase `model`; so a run-model request finds its base's weights file. A failure is the store's, ending the launch.
   */
  private async ensureRunModelBases(team: Team, sink: TeamSink): Promise<void> {
    const pack = this.props.definitions.packOfTeam(team);
    if (pack?.manifest.kind !== 'TeamPack' || pack.manifest.runModels === undefined) return;
    for (const id of pack.manifest.runModels.bases) {
      const entry = await this.props.definitions.chatModel(id);
      const cached = await this.props.store.ensure(entry, {
        events: (detail) => {
          sink.phase('model', detail);
        },
      });
      sink.phase('model', `${entry.id} ${cached.status}`);
    }
  }

  /**
   * A team's workspace (docs/plans/archive/coding-team.md R8, R9): for a team that declares one, the launch's workspace and
   * packages volumes, made once the team is decided onto the channel and before its first member starts, and each
   * member's launch given the workspace at its path in the member's mode (`prepared` is in team.json's order). The run
   * is noted on `decided`, so a launch that fails removes its volumes. A team with none is returned unchanged.
   */
  private async withWorkspace(
    team: Team,
    channel: Channel,
    decided: TeamLaunch,
    prepared: readonly PreparedLaunch[],
    phase: (phase: OnlinePhase, detail: string) => void,
  ): Promise<readonly PreparedLaunch[]> {
    const workspace = team.workspace;
    if (workspace === undefined) return prepared;
    const volumes = this.props.workspaces;
    if (volumes === undefined)
      throw new Error(
        `team ${team.id} declares a workspace (docs/plans/archive/coding-team.md R8), but this daemon has no workspace volumes: it cannot launch`,
      );
    // R21: the records the user keeps, said before the run makes another.
    const runsDir = join(this.props.ashaHome, TEAM_RUNS_FOLDER);
    phase('kept_results', keptResultsLine(runsDir, await keptBundles(runsDir)));
    const run = await volumes.create({ channel: channel.name, team: team.id });
    decided.workspaceRun = run.run;
    const hosts = this.props.definitions.packOfTeam(team)?.manifest.hosts ?? [];
    return prepared.map((launch, i) => ({
      ...launch,
      workspace: {
        volume: run.workspace,
        path: workspace.path,
        readOnly: present(team.members[i], "a team member's definition").workspace === 'read-only',
        run: run.run,
        packages: run.packages,
        hosts,
      },
    }));
  }

  /** `launchTeam`'s body: the team is loaded, its members prepared and started, whole or not at all. */
  private async launchTeamMembers(
    teamName: string,
    channel: Channel,
    sink: TeamSink,
    decided: TeamLaunch,
    rungs: LaunchRungs,
  ): Promise<OnlineAgent[]> {
    const team = await this.props.definitions.team(teamName);
    // A pack's run-models right (model-training-team R33), as its install summary printed it: a pack of the tree is
    // installed without a question, so its team's launch says it; one its pack could not be installed with fails it.
    for (const line of await this.runModelsLines(team)) sink.phase('modules', line);
    // Each ladder the members name given its one rung, before anything else (model-ladder R5).
    const recipes = await this.resolved(
      await Promise.all(
        team.members.map(async (m) =>
          this.launchRecipe(m.recipe, m.recipeFile, { channel: channel.name, team: team.id, name: m.name }),
        ),
      ),
      (p, detail) => {
        sink.phase(p, detail);
      },
      rungs,
    );
    // Every member's models and the team's own pack agreed first, before anything starts, and again once the boot's
    // module ensure has settled (licence-agreement R3).
    await this.refuseUnagreed(team.id, { recipes, team: team.id }, (line) => {
      sink.phase('modules', line);
    });
    const dataRoot = await this.holdDataFolder(team, channel, decided);
    await this.ensureRunModelBases(team, sink);
    const members: MemberLaunch[] = [];
    for (const [i, member] of team.members.entries()) {
      const recipe = present(recipes[i], "a team member's resolved recipe");
      try {
        members.push(await this.prepareMember(memberTarget(team, member, recipe)));
      } catch (error) {
        throw new TeamLaunchFailed(team.id, member.name, error);
      }
    }
    if (dataRoot !== undefined) refuseRootJob(team, members);
    await this.refuseTeamOverTheMemoryRule(team, members);
    this.refuseTeamNotesOffTheMachine(team, members);
    await this.askScheduler(`team ${team.id}`, residentOf(members));
    // Each member's ladders over the whole team's residents (docs/plans/archive/image-generation.md R4).
    const machine = await this.machine();
    const prepared: PreparedLaunch[] = await Promise.all(
      members.map(async (m) => ({ ...m, ladders: await this.laddersOf(m, residentOf(members), machine) })),
    );
    await this.persistChannel(channel, team, prepared, decided, (p, detail) => {
      sink.phase(p, detail);
    });
    // Decided onto the channel: this launch claims its team's allowance for it, if it declares one (film-crew R32) —
    // the channel's is the first claim held; a launch that fails gives its own back (launchTeam). From the first
    // claim of an allowance that sizes the space the channel drops no returned file and no file-table record (R32a);
    // one of posts alone leaves the space as it was, keeping its newest 1,000 (sizesSpace).
    if (
      team.allowance !== undefined &&
      this.allowances.claim(channel, decided, { team: team.id, allowance: team.allowance }) &&
      sizesSpace(team.allowance)
    )
      this.props.files.allow(channel.name);
    // The member whose token may write the channel's resume record (R29a), claimed and given back likewise.
    if (team.resume !== undefined)
      this.resumables.claim(channel, decided, { team: team.id, member: team.resume.member });
    const launches = withDataFolder(
      await this.withWorkspace(team, channel, decided, prepared, (p, detail) => {
        sink.phase(p, detail);
      }),
      decided.dataHold,
      dataRoot,
    );
    const started: OnlineAgent[] = [];
    for (const launch of launches) {
      sink.member(present(launch.name, "a team member's name"), launch.recipe.id);
      try {
        await this.startMember(launch, channel, sink, started);
      } catch (error) {
        throw await this.rollBackTeam(team, channel, present(launch.name, "a team member's name"), error, started);
      }
    }
    // A member that left the channel, or whose stop began, while a later one was starting — a crash whose exit is not
    // seen yet among them — leaves the team not whole: a member's failure, its rest rolled back, the client never told
    // the team is online, and no delivery released to one gone (the cleanup review's R2-DESIGN-002). Checked in the
    // turn that tells and releases: nothing can leave between.
    const departed = this.departedMember(channel, started);
    if (departed !== undefined) {
      const member = present(launches[departed.index]?.name, "a team member's name");
      throw await this.rollBackTeam(
        team,
        channel,
        member,
        new AgentStartFailed(member, departed.detail),
        started.filter((a) => channel.isMember(a.handle)),
      );
    }
    this.props.logger.info('team.launched', {
      team: team.id,
      channel: channel.name,
      handles: started.map((a) => a.handle),
    });
    sink.teamLaunched(started);
    this.evictIfDeclared(team, channel);
    // Whole, its files restored: its production resumed, before any other message the daemon gives it (R29a) — in
    // this turn, from the record the set-up read.
    this.resumeProduction(channel, team, decided.resume, launches, started);
    // Whole: each persisted member's re-sends, then its held deliveries, released in team order (R9 (e), (i)).
    for (const agent of started) {
      const record = [...this.records.values()].find((r) => r.channel === channel && r.handle === agent.handle);
      if (record?.persisted === undefined) continue;
      this.resend(record);
      channel.release(present(record.handle, "the agent's handle"));
    }
    return started;
  }

  /**
   * One member of a team started and added to `started`, then — once the sink has had its say — announced. It is in
   * `started` before the sink is asked, so a member the sink refuses is stopped by the rollback with the rest.
   */
  private async startMember(
    launch: PreparedLaunch,
    channel: Channel,
    sink: TeamSink,
    started: OnlineAgent[],
  ): Promise<void> {
    const agent = await this.start(launch, channel, sink);
    started.push(agent);
    // No extra turn for a sink that waits for nothing: a team without an API member launches as it always did.
    const joined = sink.joined?.(agent);
    if (joined !== undefined) await joined;
    sink.launched(agent);
  }

  /** Whole: a team that evicts its oldest files makes room so from now until its space goes (image-generation R40). */
  private evictIfDeclared(team: Team, channel: Channel): void {
    if (team.evict === 'oldest') this.props.files.evictOldest(channel.name);
  }

  /**
   * A team launch's rollback (collaborating-agents R5): logged `team.launch_failed`, each member in `stopping` stopped —
   * a persisted one held nothing (its deliveries are held until the team is whole), so it is checkpointed at once, then
   * drained (agent-persistence R10) — and the failure that names `member`, with any member the rollback could not stop
   * (agent.stop_failed), still online.
   */
  private async rollBackTeam(
    team: Team,
    channel: Channel,
    member: string,
    error: unknown,
    stopping: readonly OnlineAgent[],
  ): Promise<TeamLaunchFailed> {
    const failure = { team: team.id, channel: channel.name, member, stopping: stopping.map((a) => a.handle), error };
    // An API document's refusal is logged once, at error, by the registry that refused it, and a stop of the daemon is
    // no error: the rollback it causes is said, with whom it stops, below an error, never a second one.
    if (error instanceof ApiLaunchRefused) this.props.logger.warn('team.launch_failed', failure);
    else this.props.logger.error('team.launch_failed', failure);
    await Promise.all(
      stopping.map((agent) => {
        const record = [...this.records.values()].find((r) => r.channel === channel && r.handle === agent.handle);
        return record === undefined
          ? Promise.resolve()
          : this.stopRecord(record, `team ${team.id} did not start whole`, 'drain');
      }),
    );
    const left = stopping.filter((a) => this.online().some((r) => r.channel === channel && r.handle === a.handle));
    return new TeamLaunchFailed(
      team.id,
      member,
      error,
      left.map((a) => a.handle),
    );
  }

  /**
   * The first member started, in team order, that is no longer on the channel to stay once the last is online (the
   * cleanup review's R2-DESIGN-002): one that left it — its stream closed, or its exit seen — or whose stop has begun;
   * its index in `started`, and why. A member suspended for its restart is still on the channel (patterns-phase-3 R12).
   */
  private departedMember(
    channel: Channel,
    started: readonly OnlineAgent[],
  ): { readonly index: number; readonly detail: string } | undefined {
    for (const [index, agent] of started.entries()) {
      if (!channel.isMember(agent.handle))
        return { index, detail: `${agent.handle} left the channel before the whole team was online` };
      const record = [...this.records.values()].find((r) => r.channel === channel && r.handle === agent.handle);
      if (record?.stopSequence !== undefined)
        return { index, detail: `${agent.handle} began stopping before the whole team was online` };
    }
    return undefined;
  }

  /** `persistChannel`'s R1 check: onto an online channel, the team's persist must already be the channel's. */
  private checkPersistMismatch(channel: Channel, team: Team, online: boolean): void {
    if (!online) return;
    const current = this.persistedChannels.get(channel);
    // The channel's persisted assets, board and files alike (agent-files R15), never a fixed list —
    // compared as sets (R14 refuses when the assets differ, not when they are listed in another order).
    const persisting = current === undefined ? [] : [...current.assets].sort(byCodeUnit);
    if (persisting.join() !== [...team.persist].sort(byCodeUnit).join())
      throw new TeamLaunchFailed(
        team.id,
        present(team.members[0], "the team's first member").name,
        new PersistMismatch(channel.name, persisting, team.id, team.persist),
      );
  }

  /** `persistChannel`'s egress check (R7): a cloud-granted member refused onto a channel whose saved state held memory. */
  private async checkCloudEgress(channel: Channel, team: Team, prepared: readonly PreparedLaunch[]): Promise<void> {
    const cloudGranted = prepared.find((p) => p.modules.cloudGranted);
    const refusal = egressRefusal(
      channel.name,
      cloudGranted !== undefined,
      cloudGranted !== undefined && (await this.channelTainted(channel)),
    );
    if (refusal === undefined) return;
    const culprit = present(cloudGranted, 'the cloud-granted team member');
    throw new TeamLaunchFailed(team.id, present(culprit.name, "a team member's name"), refusal);
  }

  /** `persistChannel`'s R25 check: no member of the team itself keeps memory beside one that is cloud-granted. */
  private checkMemoryCloudMix(channel: Channel, team: Team, prepared: readonly PreparedLaunch[]): void {
    const kindOf = (p: (typeof prepared)[number]): 'memory' | 'cloud' | 'neither' => {
      if (p.image.manifest.keepsMemory) return 'memory';
      return p.modules.cloudGranted ? 'cloud' : 'neither';
    };
    const kinds = new Set(prepared.map(kindOf));
    if (!kinds.has('memory') || !kinds.has('cloud')) return;
    const memory = present(
      prepared.find((p) => p.image.manifest.keepsMemory),
      'the team member whose image keeps memory',
    );
    const cloud = present(
      prepared.find((p) => p.modules.cloudGranted),
      'the cloud-granted team member',
    );
    const memoryName = present(memory.name, "a team member's name");
    const cloudName = present(cloud.name, "a team member's name");
    throw new TeamLaunchFailed(
      team.id,
      cloudName,
      new MemoryEgressForbidden(
        channel.name,
        `team ${team.id} puts ${memoryName}, whose image keeps memory, beside ${cloudName}, which is cloud-granted`,
      ),
    );
  }

  /**
   * `persistChannel`'s check on a channel nobody is online on, whose saved pointer exists: the team's persist
   * becomes the channel's, so a saved asset it does not persist would be gone at its next save, the previous
   * generation deleted on promotion (agent-files R15; completion review, finding 6). Refused instead.
   */
  private checkSavedAssetsDropped(channel: Channel, team: Team, pointer: ChannelPointer): void {
    // Each saved team space too (model-training-team R29): a team that does not declare it would drop it at its next
    // save, as a team that does not persist an asset would.
    const space = (name: string): string => `space ${name}`;
    const saved = [
      ...Object.keys(pointer.assets).sort(byCodeUnit),
      ...Object.keys(pointer.spaces ?? {})
        .sort(byCodeUnit)
        .map(space),
    ];
    const persist = [...team.persist, ...(team.persist.includes('files') ? team.spaces.map((s) => space(s.name)) : [])];
    if (saved.some((asset) => !persist.includes(asset)))
      throw new TeamLaunchFailed(
        team.id,
        present(team.members[0], "the team's first member").name,
        new SavedAssetsDropped(channel.name, saved, team.id, persist),
      );
  }

  /**
   * `restorePersistence`'s saved team spaces (model-training-team R29), read as the channel's files are: into a space
   * of that name already made now, only when it is empty — one holding anything is refused files_space_in_use — and
   * for one not made yet, returned by name, for its first member's start to make it from. None when the team does not
   * persist its files or nothing of a space is saved.
   */
  private async fillSavedSpaces(
    channel: Channel,
    team: Team,
    pointer: ChannelPointer | undefined,
    phase: OnlineSink['phase'],
  ): Promise<Map<string, SpaceFill>> {
    const pending = new Map<string, SpaceFill>();
    if (!team.persist.includes('files')) return pending;
    for (const name of Object.keys(pointer?.spaces ?? {}).sort(byCodeUnit)) {
      const fill = present(
        await savedSpaceFill(this.props.state, pointer, channel.name, name),
        `space ${name}'s saved files`,
      );
      if (!this.props.files.privateExists(channel.name, name)) pending.set(name, fill);
      else if (!(await this.props.files.fillIfEmpty(channel.name, restoringIn(fill, phase), name)))
        throw new TeamLaunchFailed(
          team.id,
          present(team.members[0], "the team's first member").name,
          new FilesSpaceInUse(channel.name),
        );
    }
    return pending;
  }

  /**
   * `persistChannel`'s saved files (agent-files R15), read and filled so a refusal replaces nothing: into an existing
   * space now, only when it is empty — one holding anything is refused files_space_in_use; for a space not made yet,
   * returned, for the set-up to publish to the space its first member's start creates. A generation that saved no
   * files leaves the space as it is.
   */
  private async fillSavedFiles(
    channel: Channel,
    team: Team,
    pointer: ChannelPointer | undefined,
    phase: OnlineSink['phase'],
  ): Promise<{ readonly pending?: SpaceFill; readonly filled: boolean }> {
    if (!team.persist.includes('files')) return { filled: false };
    const files = await savedFiles(this.props.state, pointer, channel.name);
    if (files === undefined) return { filled: false };
    if (!this.props.files.exists(channel.name)) return { pending: files, filled: false };
    if (!(await this.props.files.fillIfEmpty(channel.name, restoringIn(files, phase))))
      throw new TeamLaunchFailed(
        team.id,
        present(team.members[0], "the team's first member").name,
        new FilesSpaceInUse(channel.name),
      );
    return { filled: true };
  }

  /**
   * A team's channel persistence (R1, R7, R14), before any member starts, decided under the channel's persistence lock
   * (`setupLocks`): onto an online channel, the team's persist must be the channel's, and it joins what is there; onto
   * a free channel, the team's persist becomes the channel's, and a persisted board is restored from its saved state.
   * A cloud-granted member is refused onto a channel whose saved state held memory. The team waits its turn behind
   * another team's set-up or a reset (`team.waiting`), at most setupLockWaitMs; and it is refused if the daemon or
   * the channel has begun to stop, checked as it decides and again in the turn it publishes.
   */
  private async persistChannel(
    channel: Channel,
    team: Team,
    prepared: readonly PreparedLaunch[],
    launch: TeamLaunch,
    phase: OnlineSink['phase'],
  ): Promise<void> {
    const release = await this.awaitSetupTurn(channel, team);
    try {
      await this.setUpPersistence(channel, team, prepared, launch, phase);
    } catch (error) {
      // What it decided is given back before the lock is, so the next team decides on the channel as this one left it
      // — never against a launch that is over (the cleanup review's R1-DESIGN-005).
      this.endTeamLaunch(channel, launch, false);
      throw error;
    } finally {
      release();
    }
  }

  /**
   * `persistChannel`'s turn at the channel's persistence lock: at once when it is free, else after every set-up or
   * reset that reached it first, waiting at most setupLockWaitMs — past it the launch is refused, logged
   * `team.wait_timed_out` at error. Resolves with the lock's release.
   */
  private async awaitSetupTurn(channel: Channel, team: Team): Promise<() => void> {
    const lock = this.setupLock(channel.name);
    const behind = lock.busy ? present(lock.holder, "the channel lock's holder") : undefined;
    if (behind !== undefined) this.props.logger.info('team.waiting', { team: team.id, channel: channel.name, behind });
    // The space's entries bound, now or as saved, and the bytes a fill of its saved increments copies in (R34): what
    // the store last read or promoted of the channel's pointer — at the daemon's start, every one.
    const saved = this.props.state.knownIncrements(channel.name);
    const waitMs = setupLockWaitMs(
      Math.max(this.props.files.boundsOf(channel.name).entries, saved?.entries ?? 0),
      saved?.bytes ?? 0,
    );
    const turn = await lock.acquire(waitMs, undefined, team.id);
    if (turn.ok) return turn.release;
    const refused = refusedTeam(
      team,
      `channel ${channel.name}'s persistence, held by ${String(behind)}, was not free within ${String(waitMs)} ms`,
    );
    this.props.logger.error('team.wait_timed_out', {
      team: team.id,
      channel: channel.name,
      behind,
      why: turn.why,
      ms: waitMs,
      error: refused,
    });
    throw refused;
  }

  /** `persistChannel`'s body, under the channel's persistence lock: the decision, the checks, and a free channel's set-up. */
  private async setUpPersistence(
    channel: Channel,
    team: Team,
    prepared: readonly PreparedLaunch[],
    launch: TeamLaunch,
    phase: OnlineSink['phase'],
  ): Promise<void> {
    this.refuseIfStopping(channel, team);
    // The channel's occupancy from everything that holds it (the s1 review's R1-DESIGN-002; the cleanup review's
    // R1-DESIGN-005): an announced record, a published PersistedChannel, or a launch that has decided to come onto it —
    // an agent's start, or a team that decided before this one, under this lock, and is not yet whole. A team still
    // deciding waits its turn behind this one and occupies nothing yet, so it is never compared with as persisting [].
    const current = this.persistedChannels.get(channel);
    const online =
      current !== undefined || this.online().some((r) => r.channel === channel) || this.launchingOn.has(channel.name);
    this.checkPersistMismatch(channel, team, online);
    // Decided, in this turn: counted on the channel, and holding the persistence it joins, so the failure of a launch
    // holding it before cannot take it away under this one (the cleanup review's R1-DESIGN-004).
    launch.counted = true;
    count(this.launchingOn, channel.name, 1);
    if (online && current !== undefined) this.hold(launch, current);
    await this.checkCloudEgress(channel, team, prepared);
    // R25: no member sits beside an agent of the other kind, nor joins a channel memory has been on, if cloud-granted.
    for (const p of prepared) {
      const separated = this.separation(channel, p);
      if (separated !== undefined)
        throw new TeamLaunchFailed(team.id, present(p.name, "a team member's name"), separated);
    }
    this.checkMemoryCloudMix(channel, team, prepared);
    if (online || team.persist.length === 0) return;
    await this.restorePersistence(channel, team, launch, phase);
  }

  /** The launch holds the persistence it published or joined, until it ends (`endTeamLaunch`). */
  private hold(launch: TeamLaunch, persisted: PersistedChannel): void {
    launch.held = persisted;
    this.persistHolds.set(persisted, (this.persistHolds.get(persisted) ?? 0) + 1);
  }

  /** Refused as its first member's start would be, when the daemon or the channel has begun to stop (portal-demo-stop R2). */
  private refuseIfStopping(channel: Channel, team: Team): void {
    const stopping = this.stoppingReason(channel.name);
    if (stopping !== undefined) throw refusedTeam(team, stopping);
  }

  /**
   * A free channel's persistence set up by the team taking it (R1, R14; agent-files R15): its saved state checked and
   * read, its files filled, then — in one turn, and only if no stop has begun meanwhile, since a stop finalises only
   * the persistence it found (the cleanup review's R1-DESIGN-003) — its board restored and its PersistedChannel
   * published, held by this launch.
   */
  private async restorePersistence(
    channel: Channel,
    team: Team,
    launch: TeamLaunch,
    phase: OnlineSink['phase'],
  ): Promise<void> {
    const pointer = await this.props.state.readChannelPointer(channel.name);
    if (pointer !== undefined) {
      this.checkSavedAssetsDropped(channel, team, pointer);
      await this.props.state.verify(this.props.state.channelDir(channel.name), pointer);
    }
    // A team that names a member to resume, onto a channel with saved files: the channel's own record is read here —
    // before the space is filled and before any member starts — so one the store cannot read fails the launch with
    // nothing online and nothing filled (R29a). It counts only if the files are then restored.
    const record =
      team.resume !== undefined && pointer?.assets.files !== undefined
        ? await this.props.state.readResume(channel.name)
        : undefined;
    const { pending: fill, filled } = await this.fillSavedFiles(channel, team, pointer, phase);
    if (filled || fill !== undefined) launch.resume = record;
    if (filled) this.launchSpaces.add(channel.name);
    const spaceFills = await this.fillSavedSpaces(channel, team, pointer, phase);
    const saved = team.persist.includes('board')
      ? await savedBoard(this.props.state, pointer, channel.name)
      : undefined;
    this.refuseIfStopping(channel, team);
    if (fill !== undefined) this.pendingFills.set(channel, fill);
    if (spaceFills.size > 0) this.pendingSpaceFills.set(channel, spaceFills);
    if (saved !== undefined)
      this.blackboards.set(
        channel,
        Blackboard.resumed({ channel: channel.name, clock: this.props.clock, logger: this.props.logger }, saved),
      );
    const persisted = new PersistedChannel({
      channel: channel.name,
      team: team.id,
      assets: team.persist,
      files: this.props.files,
      notice: (text) => {
        channel.notice(text);
      },
      state: this.props.state,
      logger: this.props.logger,
      board: () => this.blackboardOf(channel),
      keepsMemoryOnline: () => this.online().some((r) => r.channel === channel && r.keepsMemory),
      pointer,
      stopDeadlines: () => this.stopDeadlines ?? this.channelStopDeadlines.get(channel.name),
      // A team that declares an allowance saves its files in increments (docs/plans/archive/film-crew.md R34).
      ...(team.allowance === undefined ? {} : { increments: true as const }),
      // Its spaces with its files, as they are saved (model-training-team R29).
      ...(team.spaces.length === 0
        ? {}
        : { spaces: team.spaces.map(({ name, bytes, entries }) => ({ name, bytes, entries })) }),
    });
    this.persistedChannels.set(channel, persisted);
    this.hold(launch, persisted);
    // Files restored into a space that was there: each one's listed mtime recorded, so the first checkpoint copies
    // only what changes from here (R34 item 4). A space not yet made is filled, and re-indexed, as it is made.
    if (filled) await persisted.reindex();
  }

  /**
   * extension-modules R25's separation: a cloud-granted launch onto a channel an agent that keeps memory is on, or has
   * been on in this run; a launch whose image keeps memory onto a channel a cloud-granted agent is on. Names both.
   */
  private separation(channel: Channel, prepared: PreparedLaunch): MemoryEgressForbidden | undefined {
    const label = prepared.name ?? prepared.recipe.id;
    const online = [...this.records.values()].filter((r) => r.channel === channel && !r.stopping);
    if (prepared.modules.cloudGranted) {
      const memory = online.find((r) => r.keepsMemory);
      if (memory !== undefined)
        return new MemoryEgressForbidden(
          channel.name,
          `${label} is cloud-granted, and ${memory.handle ?? memory.recipe.id} on it keeps memory`,
        );
      if (this.memoryChannels.has(channel))
        return new MemoryEgressForbidden(
          channel.name,
          `${label} is cloud-granted, and an agent that keeps memory has been on it in this run`,
        );
    }
    if (prepared.image.manifest.keepsMemory) {
      const cloud = online.find((r) => r.modules.cloudGranted);
      if (cloud !== undefined)
        return new MemoryEgressForbidden(
          channel.name,
          `${label}'s image keeps memory, and ${cloud.handle ?? cloud.recipe.id} on it is cloud-granted`,
        );
    }
    return undefined;
  }

  /** Whether the channel's saved state holds memory, for a cloud-granted launch (R7). */
  private async channelTainted(channel: Channel): Promise<boolean> {
    if (this.persistedChannels.get(channel)?.memoryTainted === true) return true;
    if (!(await this.props.state.exists())) return false;
    return (await this.props.state.readChannelPointer(channel.name))?.memoryTainted === true;
  }

  /** The other online agents on the calling agent's channel, with what their recipes say they do. */
  roster(token: string): AgentInfo[] {
    const record = this.requireConnected(token);
    return this.online()
      .filter((r) => r.channel === record.channel && r !== record)
      .map((r) => ({
        handle: present(r.handle, "an online agent's handle"),
        recipe: r.recipe.id,
        description: r.recipe.description,
      }))
      .sort((a, b) => (a.handle < b.handle ? -1 : 1));
  }

  /**
   * The agent opened its channel stream under the base name it chose. Returns its handle. A persisted agent joins
   * with its journal (agent-persistence R9, R10); alone, its re-sends from before a restart are queued at once,
   * ahead of anything else, before it is shown online; as a team member, it is held until the team is whole.
   */
  connect(
    token: string,
    base: string,
    deliver: (delivery: Delivery) => void,
    onBounds?: (bounds: SpaceBounds) => void,
  ): OnlineAgent {
    const record = this.require(token);
    if (record.handle !== undefined)
      throw new AgentRequestInvalid(`${record.handle} already has a channel stream open`);
    // Its stream hears each raise of its channel space's bounds (docs/plans/archive/film-crew.md R32), until it closes.
    if (onBounds !== undefined) this.boundsListeners.set(token, onBounds);
    const delivered = (delivery: Delivery): void => {
      const traceId = traceIdFor(delivery.message.conversation);
      record.traces.add(traceId);
      record.conversations.set(traceId, delivery.message.conversation);
      record.persisted?.delivered(delivery);
      deliver(delivery);
    };
    const member = {
      deliver: delivered,
      deliveryTimeoutMs: record.recipe.messageTimeoutMs,
      topics: record.launch.topics,
      nestedCalls: record.recipe.nestedCalls === true,
      // Its gathers carry its earlier calls in the conversation (docs/plans/archive/nonneural-3d-modeler.md R15a), only when its recipe says so.
      singleConsult: record.recipe.singleConsult === true,
      // Its message to itself is its next unit (docs/plans/archive/film-crew.md R3a), only when its recipe says so.
      selfDelivery: record.recipe.selfDelivery === true,
      // Its statuses restart its bound (docs/plans/archive/coding-team.md R27), only when its recipe says so.
      progressBound: record.recipe.progressBound === true,
      noPass: record.recipe.noPass === true,
      // Its consults of any one addressee in a conversation are capped (PAT-0), only when its recipe says so.
      ...(record.recipe.maxConsultsPerCallee === undefined
        ? {}
        : { maxConsultsPerCallee: record.recipe.maxConsultsPerCallee }),
      ...(record.persisted === undefined ? {} : { journal: record.persisted.journal() }),
    };
    // A team member joins under its name, whatever its image asked for (collaborating-agents R11); a restarted agent
    // takes its suspended member's place under the same handle (patterns-phase-3 R12).
    record.handle =
      record.rejoin !== undefined
        ? record.channel.rejoin(record.rejoin, member)
        : record.channel.join(record.baseName ?? base, member, { held: record.held });
    this.props.logger.info('agent.connected', {
      handle: record.handle,
      asked: base,
      channel: record.channel.name,
      container: record.container,
      logFile: record.logFile,
    });
    if (record.persisted !== undefined && !record.held) this.resend(record);
    return describe(record);
  }

  /**
   * Queues a persisted agent's re-sends (R9 (d), (e)): the notice when some of its unsaved messages could not be
   * resumed, then each user's input in order, each reported to its launch's sink in the tick it starts.
   */
  private resend(record: AgentRecord): void {
    const plan = record.resendPlan;
    record.resendPlan = { resends: [], skipped: 0 };
    if (plan.skipped > 0)
      record.channel.notice(
        `⚠ ${present(record.handle, "the agent's handle")} could not resume an agent's message from before the restart`,
      );
    if (plan.resends.length === 0) return;
    for (const { conversation, savedAt } of record.channel.redeliver(
      present(record.handle, "the agent's handle"),
      plan.resends,
    ))
      record.sink.resent(conversation, savedAt);
  }

  /**
   * The agent's channel stream closed. When a stop the daemon began closed it, the agent leaves its channel and its
   * stop goes on — but a restart's container not yet online, stopped at its startup bound, leaves the member it was to
   * take to the restart, whose failure is said on it (R16). Otherwise its container may have crashed (docs/plans/archive/patterns-phase-3.md R11): an online
   * agent's failure is said as its status (demo-scene-refresh R6), then it leaves its channel
   * — or, restartable, its member is suspended (R12), and a restart's container not yet online keeps the member it is to
   * take — and its exit is awaited, up to RESTART_EXIT_WAIT_MS, before anything is stopped: an exit then is the exit
   * handler's to report; none begins today's drain stop, given its grace since it is ending already, its suspended
   * member removed. A persisted one is not checkpointed — no ack can come — and its unsaved deliveries ended with the
   * leave (agent-persistence R10).
   */
  disconnect(token: string): void {
    this.boundsListeners.delete(token);
    const record = this.records.get(token);
    if (record?.handle === undefined) return;
    if (record.stopSequence !== undefined) {
      if (!this.ownedByRestart(record)) record.channel.leave(record.handle, 'channel stream closed');
      return;
    }
    // An online agent gone with no stop of it begun — the daemon's and a channel's stops begin one for each agent — is a
    // failure, said once as its status before it is suspended or leaves (docs/plans/archive/demo-scene-refresh.md R6).
    this.sayFailed(record);
    if (this.restartable(record)) record.channel.suspend(record.handle);
    else if (!this.ownedByRestart(record)) record.channel.leave(record.handle, 'channel stream closed');
    if (record.exitWait !== undefined) return;
    record.exitWait = setTimeout(() => {
      record.exitWait = undefined;
      // A stop begun meanwhile (the daemon's, a timeout's) goes on as it is.
      if (record.stopSequence !== undefined) return;
      if (!this.ownedByRestart(record))
        record.channel.leave(present(record.handle, "the agent's handle"), 'channel stream closed');
      record.stopSequence = this.stopContainer(record, 'channel stream closed', 'drain', AGENT_STOP_GRACE_MS / 1_000);
      record.stopCheckpointed = Promise.resolve();
    }, RESTART_EXIT_WAIT_MS);
  }

  /**
   * An online agent gone with no stop of it begun — the daemon's and a channel's stops begin one for each agent — is a
   * failure, said once as its status before it is suspended or leaves (docs/plans/archive/demo-scene-refresh.md R6): from the
   * stream's close or the exit, whichever the daemon sees first.
   */
  private sayFailed(record: AgentRecord): void {
    if (record.announcement === undefined || record.handle === undefined || this.failuresSaid.has(record)) return;
    this.failuresSaid.add(record);
    record.channel.failed(record.handle);
  }

  /**
   * Whether an agent that exits on its own now is restarted (R12, R14): its recipe names `restart`, it is online, the
   * daemon is not stopping, and no stop of it has begun.
   */
  private restartable(record: AgentRecord): boolean {
    return (
      record.recipe.restart !== undefined &&
      record.announcement !== undefined &&
      !this.closing &&
      !this.channelStopDeadlines.has(record.channel.name) &&
      record.stopSequence === undefined &&
      record.handle !== undefined
    );
  }

  /** A restart's container not yet online: its suspended member is the restart's, which removes it or resumes it (R12). */
  private ownedByRestart(record: AgentRecord): boolean {
    return record.rejoin !== undefined && record.announcement === undefined;
  }

  /**
   * `parentSpanId` is the agent's `post` span, from its traceparent; the
   * server requires it, checked against the conversation's trace, on every
   * post with a conversation.
   */
  post(token: string, request: PostRequest, parentSpanId?: string): ChannelMessage {
    const record = this.requireConnected(token);
    if (record.announcement === undefined && request.kind !== 'status') {
      throw new AgentRequestInvalid('announce yourself with a status message before posting');
    }
    // The harness's statuses for an agent are its alone (docs/plans/archive/demo-scene-refresh.md R6, R14).
    if (request.kind === 'status' && isHarnessStatus(request.text))
      throw new AgentRequestInvalid(`"${request.text}" is a status only the harness posts`);
    // Only an agent offered ask_user asks the user (patterns-phase-3 R23), as only one offered reply_with_files returns files.
    if (request.asks === true && !record.tools.selected.includes(ASK_USER_TOOL_NAME)) {
      throw new AgentRequestInvalid(`recipe ${record.recipe.id} does not select ${ASK_USER_TOOL_NAME}`);
    }
    const message = record.channel.post({
      from: present(record.handle, "the agent's handle"),
      kind: request.kind,
      text: request.text,
      ...(request.conversation === undefined ? {} : { conversation: request.conversation }),
      ...(request.to === undefined ? {} : { to: request.to }),
      ...(parentSpanId === undefined ? {} : { parentSpanId }),
      ...(request.asks === true ? { asks: true as const } : {}),
    });
    // The agent's first status message announces it: from here it is online.
    if (record.announcement === undefined) {
      record.announcement = message;
      record.markOnline();
    }
    // A hand-off — an agent's message to a named agent, itself included — is followed by a checkpoint of a channel
    // saved in increments (docs/plans/archive/film-crew.md R34 item 2).
    if (request.kind === 'internal' && request.to !== undefined) this.persistedChannels.get(record.channel)?.wrote();
    return message;
  }

  /** The token's agent acknowledges a delivery it holds, and a persisted channel is checkpointed after it (R10, R14). */
  ack(token: string, deliveryId: string): void {
    const record = this.requireOnline(token);
    record.channel.ack(present(record.handle, "the agent's handle"), deliveryId);
    // A persisted channel is checkpointed after every acknowledged delivery on it, coalesced (R10, R14).
    this.persistedChannels.get(record.channel)?.request();
  }

  /**
   * The token's agent asks for its persisted folders to be saved now, outside a message (docs/plans/chat.md, step 11; R51):
   * answered once a checkpoint that began after the request is promoted, told `StateSaveFailed` when it failed, and
   * `StateSaveEnded` when the agent is being stopped or has left. An agent that persists nothing is refused loudly.
   */
  saveState(token: string): Promise<void> {
    const record = this.requireOnline(token);
    if (record.persisted === undefined) {
      this.props.logger.warn('state.save_refused', {
        handle: record.handle ?? null,
        channel: record.channel.name,
        reason: 'not_persisted',
      });
      throw new AgentRequestInvalid('this agent persists nothing, so there is nothing to save');
    }
    return record.persisted.saveState();
  }

  /**
   * The token's agent erases one thread of one user from everywhere the daemon keeps it (docs/plans/chat.md, step 11; R14,
   * R53, R54, R55, R61, R63): refused `AgentRequestForbidden`, with nothing read, unless the agent holds a delivery or an API
   * call of that user now. Then, all begun in the turn it is accepted, before anything is awaited — so what began after it
   * is not of it (R63) — that user's inputs of the thread leave the record of unsaved deliveries of every persisted agent
   * of the channel, online or not, and what an agent's launch was about to re-send of it, so no restart sends it again;
   * what the channel and the application keep in memory of it is forgotten; and its lines leave the channel's transcripts,
   * the conversations the channel holds of it written no more. The pages' memory of a send's key is not touched, since a
   * repeat would post the message again (R64). It answers once all are done; a record or a file that could not be erased is
   * told after the others are (`ThreadEraseIncomplete`, or `ThreadEraseFailed` for the transcripts alone), and repeating
   * the erase finishes it. Logged with the channel and the counts, never the thread or the user.
   */
  async eraseThread(
    token: string,
    user: string,
    thread: string,
  ): Promise<{ readonly lines: number; readonly bytes: number }> {
    const record = this.requireOnline(token);
    const { channel } = record;
    const handle = present(record.handle, "the agent's handle");
    if (!channel.holdsDeliveryOf(handle, user) && this.props.apiUsers?.(token).includes(user) !== true) {
      this.props.logger.warn('state.erase_thread_refused', { channel: channel.name });
      throw new AgentRequestForbidden('this agent holds no call or delivery of that user');
    }
    // The cut-off (R63): the conversations of the thread that began before now.
    const begun = channel.conversationsOf(user, thread);
    const forgotten = this.props.forgetThread?.(channel.name, user, thread) ?? { prompts: 0 };
    const resent = channel.forgetThread(user, thread);
    // Every part has ended before an error is told (R61): one that failed does not answer for another still running.
    const [pendingEnded, transcriptsEnded] = await Promise.allSettled([
      this.erasePending(channel, user, thread, begun),
      this.eraseTranscripts(channel, user, thread, begun),
    ]);
    if (pendingEnded.status === 'rejected' && transcriptsEnded.status === 'rejected')
      throw new AggregateError(
        [pendingEnded.reason, transcriptsEnded.reason],
        'an erase of a thread failed in its records and in its transcripts',
      );
    if (pendingEnded.status === 'rejected') throw pendingEnded.reason as Error;
    if (transcriptsEnded.status === 'rejected') throw transcriptsEnded.reason as Error;
    const pending = pendingEnded.value;
    const { erased, failure } = transcriptsEnded.value;
    // Told only once every part is done: an erase that failed somewhere logs its failures, each by its own event, and no erase.
    if (pending.failed > 0) throw new ThreadEraseIncomplete({ failed: pending.failed, of: pending.of }, failure);
    if (failure !== undefined) throw failure;
    this.props.logger.info('state.thread_erased', {
      channel: channel.name,
      ...erased,
      pending: pending.removed,
      ...forgotten,
      resent,
    });
    return erased;
  }

  /**
   * An erase of a thread, the part that is the channel's transcripts: what was erased, and the failure of the files that
   * could not be, if any. `begun` are the conversations of the thread the channel holds: the writer stops writing lines of
   * them, and spares one that begins after.
   */
  private async eraseTranscripts(
    channel: Channel,
    user: string,
    thread: string,
    begun: readonly string[],
  ): Promise<{
    readonly erased: { readonly lines: number; readonly bytes: number };
    readonly failure?: ThreadEraseFailed;
  }> {
    try {
      return { erased: await this.props.state.eraseThreadTranscript(channel.name, user, thread, begun) };
    } catch (error) {
      if (!(error instanceof ThreadEraseFailed)) throw error;
      return { erased: error.erased, failure: error };
    }
  }

  /**
   * An erase of a thread, the part that is the records of unsaved deliveries (R61): every persisted agent of the channel.
   * The ones online are erased through their own record, which is what writes it, and what their launch was about to
   * re-send is dropped from its plan, both in the turn this is called (R63); the ones that are not, through a record
   * loaded for it, the identity held in use while it is, the erases of one channel one after another (R63). An identity in
   * use for a launch cannot be reached and counts as failed. Each failure is logged with the identity and the error, never
   * the user or the thread.
   */
  private async erasePending(
    channel: Channel,
    user: string,
    thread: string,
    begun: readonly string[],
  ): Promise<{ readonly removed: number; readonly failed: number; readonly of: number }> {
    const online = [...this.records.values()].filter((r) => r.channel === channel);
    // The messages each launch's plan no longer holds: no re-send of them will come, so their agent keeps no id of them.
    const notResent = new Map<AgentRecord, ReadonlySet<string>>();
    for (const record of online) {
      const resends = record.resendPlan.resends.filter((r) => !(r.user === user && r.thread === thread));
      if (resends.length === record.resendPlan.resends.length) continue;
      notResent.set(
        record,
        new Set(record.resendPlan.resends.filter((r) => !resends.includes(r)).map((r) => r.originalMessage)),
      );
      record.resendPlan = { ...record.resendPlan, resends };
    }
    const own = online.flatMap((r) => (r.persisted === undefined || r.identityKey === null ? [] : [r]));
    const keys = new Set(own.map((r) => r.identityKey));
    const ownErased = own.map((r) =>
      this.erased(present(r.identityKey, 'identity key'), () =>
        present(r.persisted, 'persistence').eraseThread(user, thread, begun, notResent.get(r) ?? NOTHING_DROPPED),
      ),
    );
    const offline = await this.afterEarlierErases(
      channel.name,
      () => this.eraseOffline(channel, keys, user, thread, begun),
      EARLIER_ERASE_NOT_ENDED,
    );
    if (offline === EARLIER_ERASE_NOT_ENDED)
      this.props.logger.error('state.pending_erase_failed', {
        identity: channel.name,
        error: new Error(`an earlier erase of this channel had not ended in ${String(THREAD_ERASE_MAX_MS)} ms`),
      });
    const outcomes = [...(await Promise.all(ownErased)), ...offline.outcomes];
    const done = outcomes.filter((o): o is number => o !== undefined);
    return {
      removed: done.reduce((sum, o) => sum + o, 0),
      failed: outcomes.length - done.length + offline.unlisted,
      of: outcomes.length + offline.unlisted,
    };
  }

  /**
   * `run` once the offline parts of the erases of `channel` asked before it have ended (R63): two of them at once would
   * each load a record and write it, the second's write bringing back what the first removed. `run` answers its own
   * failures, but it can still reject: the logging of a failure throws when the log cannot be written (a full disk). That
   * rejection is the caller's alone, and the chain does not carry it: the erase after it still runs once `run` has ended,
   * and none is left unhandled. The wait is bounded by THREAD_ERASE_MAX_MS, the erase route's own bound: an earlier part
   * that has not ended by then is answered `tooLate`, a failure the person may repeat, and `run` does not run afterwards.
   * The next one still waits for the earlier part as well, so none runs beside it. A `run` that has begun is not bounded
   * here.
   */
  private afterEarlierErases<T>(channel: string, run: () => Promise<T>, tooLate: T): Promise<T> {
    const earlier = this.offlineErases.get(channel) ?? Promise.resolve();
    let gaveUp = false;
    let timer: NodeJS.Timeout | undefined;
    const result = new Promise<T>((resolve) => {
      timer = setTimeout(() => {
        gaveUp = true;
        resolve(tooLate);
      }, THREAD_ERASE_MAX_MS);
      void earlier.then(() => {
        clearTimeout(timer);
        if (!gaveUp) resolve(run());
      });
    });
    // The chain ends when `run` has ended, however it ended: its rejection goes to the caller through `result`, not on.
    const ended = Promise.all([
      earlier,
      result.then(
        () => undefined,
        () => undefined,
      ),
    ]).then(() => undefined);
    this.offlineErases.set(channel, ended);
    void ended.then(() => {
      if (this.offlineErases.get(channel) === ended) this.offlineErases.delete(channel);
    });
    return result;
  }

  /**
   * The identities of `channel` that are not online, each one's record erased (R61). When the store cannot list them, none
   * and one record counted as failed (`unlisted`), logged by the channel, so the erase of the rest is still done and told.
   */
  private async eraseOffline(
    channel: Channel,
    online: ReadonlySet<string | null>,
    user: string,
    thread: string,
    begun: readonly string[],
  ): Promise<OfflineErase> {
    let offline: AgentIdentity[];
    try {
      offline = (await this.props.state.agentsOf(channel.name)).filter((id) => !online.has(identityKey(id)));
    } catch (error) {
      this.props.logger.error('state.pending_erase_failed', { identity: channel.name, error });
      return { outcomes: [], unlisted: 1 };
    }
    return {
      outcomes: await Promise.all(offline.map((id) => this.erasedOffline(id, user, thread, begun))),
      unlisted: 0,
    };
  }

  /** One identity's erase: its count, or undefined, the failure logged with the identity alone (R61). */
  private async erased(key: string, run: () => Promise<number>): Promise<number | undefined> {
    try {
      return await run();
    } catch (error) {
      this.props.logger.error('state.pending_erase_failed', { identity: key, error });
      return undefined;
    }
  }

  /** An identity that is not online: its record loaded, erased and written, the identity held in use meanwhile (R61). */
  private erasedOffline(
    identity: AgentIdentity,
    user: string,
    thread: string,
    begun: readonly string[],
  ): Promise<number | undefined> {
    const key = identityKey(identity);
    return this.erased(key, async () => {
      if (this.inUse.has(key)) throw new IdentityInUse(key);
      this.inUse.set(key, 'erase');
      try {
        return await erasePendingThread(key, await this.props.state.pending(identity), user, thread, begun);
      } finally {
        this.inUse.delete(key);
      }
    });
  }

  /** The conversation of a delivery the token's agent holds pending; refused not_holding_delivery otherwise. */
  heldConversation(token: string, deliveryId: string): string {
    const record = this.requireOnline(token);
    return record.channel.heldConversation(present(record.handle, "the agent's handle"), deliveryId);
  }

  /**
   * Opens a call from the token's agent while it handles `deliveryId`
   * (docs/plans/archive/agent-calls.md R2, R3). `parentSpanId` is its post span, from
   * its traceparent, already checked to be in the conversation's trace.
   */
  consult(token: string, deliveryId: string, requests: readonly CallRequest[], parentSpanId: string): ConsultResponse {
    const record = this.requireOnline(token);
    const { call, messages } = record.channel.openCall(
      present(record.handle, "the agent's handle"),
      deliveryId,
      requests,
      parentSpanId,
    );
    return { call, messages: messages.map((m) => m.id) };
  }

  /** The token's agent answers, or passes, the call question it holds as `deliveryId` (R5). */
  answerCall(token: string, deliveryId: string, answer: CallAnswer): ChannelMessage {
    const record = this.requireOnline(token);
    return record.channel.answerCall(present(record.handle, "the agent's handle"), deliveryId, answer);
  }

  /**
   * Who a token's spans belong to, and the traces it may send: the conversations delivered to it.
   * The traces route takes handle and channel from here, never from the request.
   */
  traceScope(token: string): {
    readonly handle: string;
    readonly channel: string;
    readonly traces: ReadonlySet<string>;
  } {
    const record = this.requireConnected(token);
    return {
      handle: present(record.handle, "the agent's handle"),
      channel: record.channel.name,
      traces: record.traces,
    };
  }

  /** The model calls in flight now: the gateway's open asha.chat and asha.embed spans. */
  modelCallsInFlight(): InFlightCall[] {
    // A read-only view: whoever reads it can see the calls, not end their spans.
    return [...this.inFlight].map(({ name, traceId, spanId, channel, handle, start }) => ({
      name,
      traceId,
      spanId,
      channel,
      handle,
      start,
    }));
  }

  /**
   * `parent` is the agent's chat span, from its traceparent: its trace must be a conversation delivered to this agent.
   * `requestClosed` is aborted when the agent's request closes before the answer (model-streaming R2).
   */
  async chat(token: string, body: unknown, parent: TraceParent, requestClosed: AbortSignal): Promise<ChatResponse> {
    return (await this.chatCall(token, body, parent, requestClosed)).response;
  }

  /**
   * What the OpenAI-compatible route needs before it translates a request (docs/plans/archive/openai-compatible-endpoint.md R5,
   * R6, R15): the agent's chat model id, as the `model.chat` record names it, and its recipe's bound on generated
   * tokens. The agent must be online, as for a chat.
   */
  /**
   * The token's agent as the repository routes see it (docs/plans/archive/coding-agent.md R12, R20, known gap 15): its
   * container, its exit, the deliveries it holds, its launch's folder and a workspace team's run (coding-team R3);
   * undefined when no live agent holds the token.
   */
  repoAgent(token: string): RepoAgent | undefined {
    const record = this.records.get(token);
    if (record === undefined) return undefined;
    return {
      container: record.container,
      gone: record.exited.signal,
      held: record.handle === undefined ? [] : record.channel.heldDeliveries(record.handle),
      folder: record.folder === undefined ? undefined : { owner: record.folder.owner, path: record.folder.path },
      ...(record.launch.workspace === undefined ? {} : { run: record.launch.workspace.run }),
    };
  }

  /**
   * Where a workspace team's install runs (docs/plans/archive/coding-team.md R36, R35), for its member running in `container`
   * (the install route's asking director): the image that container runs, its run's workspace and packages volumes,
   * and its team's pack's hosts. Throws for a container no live workspace team's member runs: the route asks only for
   * a folder member of a run, so that is a defect.
   */
  installPlace(container: string): InstallPlace {
    const record = [...this.records.values()].find((r) => r.container === container);
    const workspace = record?.launch.workspace;
    if (record === undefined || workspace === undefined)
      throw new Error(`${container} is no workspace team's member, so its run has no install place`);
    return {
      image: record.imageTag,
      workspace: workspace.volume,
      packages: workspace.packages,
      hosts: workspace.hosts,
    };
  }

  chatBounds(token: string): { readonly model: string; readonly maxTokens: number; readonly thinking: boolean } {
    const record = this.requireOnline(token);
    const model = requireChatModel(record);
    return {
      model: modelName(record),
      maxTokens: record.recipe.maxTokens ?? DEFAULT_MAX_TOKENS,
      // The merged settings the gateway sends (the recipe's over the entry's); a hosted model's template is not ours to read.
      thinking: model.kind !== 'local' || thinkingOn({ ...model.entry.chat, ...record.recipe.chat }),
    };
  }

  /**
   * One chat, as `chat` makes it, with what the OpenAI-compatible route answers beside the response
   * (docs/plans/archive/openai-compatible-endpoint.md R2, R11–R13): the call's `asha.chat` span id, its stream's figures, and
   * the model's finish reason — llama-server's for a local model on an ok answer, else null (a provider's contract
   * carries none). `onOutput`, when given, receives with the span id: `begin` once every check has passed and before
   * the model call (a slot's wait included); `progress` for each prompt-reading progress chunk, which the channel's
   * watchers never hear; and each delta as it is parsed, after the channel's watchers (openai-compatible-endpoint R20).
   * A throw from it is a harness defect, as the gateway's own sink's is.
   */
  async chatCall(
    token: string,
    body: unknown,
    parent: TraceParent,
    requestClosed: AbortSignal,
    onOutput?: (output: CallOutput, call: string) => void,
    reasoningDropped = 0,
  ): Promise<ChatCall> {
    const record = this.requireOnline(token);
    this.requireDeliveredTrace(record, parent);
    // A run model's name makes it a measurement call (model-training-team R33, R37): its own path, below.
    if (typeof body === 'object' && body !== null && 'model' in body)
      return this.measurementCall(record, body, parent, requestClosed);
    requireChatModel(record);
    // The call's bound is the recipe's own (docs/plans/archive/nonneural-3d-modeler.md R26(e)): a thinking modeler's
    // thinking comes before its answer, so 4,096 cut it mid-thought.
    const request = parseChatRequest(body, record.recipe.maxTokens ?? DEFAULT_MAX_TOKENS);
    const conversation = this.callConversation(record, request, parent);
    const handle = present(record.handle, "the agent's handle");
    const started = Date.now();
    /** The local model's server this call reached, for the prompt store (idle-shutdown R2: it may be a new one). */
    let used: number | undefined;
    /** The call's asha.chat span id, and llama-server's finish reason of an ok answer (openai-compatible-endpoint R12). */
    let call = '';
    let finishReason: string | null = null;
    // The stream's finish reason, a failed answer's too: the transcript's (docs/plans/archive/inspectable-logs.md R2).
    let streamFinish: string | null = null;
    /** The call's thinking and reply text as they streamed, for its transcript line (inspectable-logs R2). */
    const streamed: {
      thinking: string;
      text: string;
      readonly toolArgs: Map<number, { readonly name: string; arguments: string }>;
    } = { thinking: '', text: '', toolArgs: new Map() };
    const completion = await this.modelCall(
      record,
      'asha.chat',
      parent,
      async (span) => {
        // R4: each piece of output to the conversation's stream and the channel's watchers as it is parsed, then
        // exactly one model_done, from the finally, whatever the outcome.
        let seq = 0;
        let outcome: ModelDoneEvent['outcome'] = 'bad_response';
        call = span.spanId;
        // Every check has passed and the model call begins: the OpenAI-compatible route writes its head now
        // (openai-compatible-endpoint R20).
        onOutput?.({ part: 'begin' }, span.spanId);
        // applications R125: the call begun, to the channel's watchers, before any piece; its model_done is the finally's.
        // image-generation R45: each names the model the call runs on, so a page draws the call to it, never a guess.
        const runsOn = modelName(record);
        record.channel.publishModelStart({
          type: 'model_start',
          handle,
          conversation,
          call: span.spanId,
          model: runsOn,
        });
        try {
          const onDelta = (delta: ModelDelta): void => {
            if (delta.part === 'tool_args') {
              const args = streamed.toolArgs.get(delta.index) ?? { name: delta.name, arguments: '' };
              args.arguments += delta.text;
              streamed.toolArgs.set(delta.index, args);
            } else if (delta.part === 'thinking') streamed.thinking += delta.text;
            else streamed.text += delta.text;
            record.channel.publishModel({
              type: 'model_delta',
              handle,
              conversation,
              call: span.spanId,
              seq: seq++,
              ...delta,
            });
            onOutput?.(delta, span.spanId);
          };
          const model = requireChatModel(record);
          const done =
            model.kind === 'local'
              ? await this.localChat(
                  model,
                  // The recipe's settings win over the model's catalogue defaults.
                  { ...model.entry.chat, ...record.recipe.chat },
                  {
                    // R10: images are read from the channel space; film-crew R35: sounds the same way.
                    readChannelFile: (rel, onChunk, signal) =>
                      this.props.files.readForPlugin(record.channel.name, rel, onChunk, signal),
                    request,
                    abandon: record.exited.signal,
                    requestClosed,
                    onDelta,
                    // The model reads the prompt: to the route alone, never the channel (openai-compatible R20).
                    onProgress: () => {
                      onOutput?.({ part: 'progress' }, span.spanId);
                    },
                    onFinishReason: (reason) => {
                      finishReason = reason;
                    },
                    onStreamFinishReason: (reason) => {
                      streamFinish = reason;
                    },
                  },
                  (server) => {
                    used = server;
                  },
                )
              : // A provider's model (extension-modules R19): through its container, never llama.cpp's means.
                // R10: no provider model pins an mmproj, so a request with images is refused before the vendor; nor
                // does one name serve.audio, so a request with sound is too (film-crew R35).
                (providerMediaRefused(model, request) ??
                (await providerChat(
                  this.providerProps(
                    record,
                    model.ref,
                    conversation,
                    AbortSignal.any([record.exited.signal, requestClosed]),
                  ),
                  request,
                  onDelta,
                )));
          outcome = done.response.ok ? 'ok' : done.response.reason;
          return done;
        } finally {
          record.channel.publishModel({
            type: 'model_done',
            handle,
            conversation,
            call: span.spanId,
            outcome,
            model: runsOn,
          });
        }
      },
      (c) => c.response,
    );
    const { response, stats } = completion;
    this.recordExchange(record, {
      conversation,
      call,
      request,
      response,
      stats,
      streamed,
      finishReason: streamFinish,
      ms: Date.now() - started,
    });
    // patterns-phase-3 R17: the call's tokens count against its conversation's tokens budget, if it has one — a count the
    // call did not reach as 0 — which may end the conversation; the call's own result is returned either way.
    record.channel.spend(conversation, (stats.promptTokens ?? 0) + (stats.completionTokens ?? 0));
    // R8: when the first output came, how many chunks, and the usage chunk's counts — the prompt tokens and how many the
    // server's prompt cache supplied (prompt-prefix R10, R13); null where the stream did not get that far. Never the text.
    const fields = {
      handle,
      channel: record.channel.name,
      model: modelName(record),
      ms: Date.now() - started,
      ...stats,
      // The OpenAI route's count of earlier turns' reasoning_content it dropped (openai-compatible-endpoint R7), never the text.
      ...(reasoningDropped === 0 ? {} : { reasoningDropped }),
    };
    if (response.ok) {
      // And the names of the tools the model called, in order — names only, never arguments: which tools a turn used
      // is otherwise invisible outside the agent (agent-tools A10's scenario reads it; prompt-prefix, gate at 988045f).
      // The request's image count rides too (3d-modeler R19): the d01 suite reads it as the reviewer's turn's
      // look_at proof — 8 previews, two candidates, in each round's turn.
      this.props.logger.info('model.chat', {
        ...fields,
        images: request.images === undefined ? 0 : request.images.length,
        // And its sound count (film-crew R35), as the images ride.
        audio: request.audio === undefined ? 0 : request.audio.length,
        toolCalls: response.toolCalls.map((c) => c.name),
      });
      if (used !== undefined) this.storePromptOnce(record, used);
      return { response, call, stats, finishReason };
    }
    // An exited agent's call is abandoned; so is one whose request closed while the daemon stops its agent, since the
    // container's exit and its connection closing come in either order (model-streaming, amendment 2).
    if (record.exited.signal.aborted || (record.stopping && requestClosed.aborted)) {
      // The agent exited mid-call: its own log says what it left undone (agent.drain_incomplete), or the daemon's (agent.stop_killed).
      this.props.logger.warn('model.call_abandoned', { ...fields, call: 'chat', detail: response.detail });
    } else {
      this.props.logger.error('model.chat_failed', {
        ...fields,
        reason: response.reason,
        error: new Error(`${response.reason}: ${response.detail}`),
      });
    }
    return { response, call, stats, finishReason };
  }

  /**
   * One chat with a local model, as an agent's and a remote caller's call both make it: its server leased for the
   * call's whole duration (onLeased), as `lease` says, and the gateway's chatCompletion sent the entry's own form and
   * bounds. `onServer` is told the server the lease reached, before the call (the prompt store's, idle-shutdown R2).
   */
  private localChat(
    model: { readonly entry: ChatModelEntry; readonly cached: CachedModel },
    chatDefaults: Readonly<Record<string, unknown>>,
    call: Pick<
      ChatCompletionProps,
      'readChannelFile' | 'request' | 'onDelta' | 'onProgress' | 'onFinishReason' | 'onStreamFinishReason'
    > & { readonly abandon: AbortSignal; readonly requestClosed: AbortSignal },
    onServer: (server: number) => void,
    lease?: LeaseOptions,
  ): Promise<ChatCompletion> {
    const { entry } = model;
    return this.onLeased(
      model,
      { abandon: call.abandon, requestClosed: call.requestClosed },
      ({ endpoint, server }, waitedMs) => {
        onServer(server);
        return chatCompletion({
          fetch: this.props.fetch,
          endpoint,
          chatDefaults,
          toolCallStart: entry.toolCallStart,
          ...(entry.toolParameters === undefined ? {} : { toolParameters: entry.toolParameters }),
          // R10: images need a model whose entry pins an mmproj; film-crew R35: sounds one that names serve.audio.
          hasMmproj: entry.mmproj !== undefined,
          hasAudio: entry.serve.audio === true,
          ...call,
          waitedMs,
          // The entry's own two bounds, when it names them (model-builds R25).
          ...(entry.serve.firstChunkBoundMs === undefined ? {} : { firstChunkBoundMs: entry.serve.firstChunkBoundMs }),
          ...(entry.serve.idleBoundMs === undefined ? {} : { idleBoundMs: entry.serve.idleBoundMs }),
        });
      },
      (reason, detail): ChatCompletion => ({ response: { ok: false, reason, detail }, stats: NO_STATS }),
      lease,
    );
  }

  /**
   * A remote caller's bounds (the web plan cloud-connect-inference, R40), as `chatBounds` gives an agent's, from the
   * catalogue entry alone: its id, its own bound (remoteMaxTokens), and whether its chat settings think. A remote
   * caller's `max_tokens` over the bound is served at the bound (`lowersMaxTokens`, D332): a stock tool such as opencode
   * asks its own figure for a model it does not know, and OpenAI's `max_tokens` is an upper bound.
   * An id the catalogue does not hold as a chat model throws its DefinitionError: the allowed list names only those.
   */
  async remoteChatBounds(modelId: string): Promise<ChatBounds> {
    const entry = await this.props.definitions.chatModel(modelId);
    return {
      model: entry.id,
      maxTokens: remoteMaxTokens(entry),
      thinking: thinkingOn({ ...entry.chat }),
      lowersMaxTokens: true,
    };
  }

  /**
   * A remote caller's chat (the web plan cloud-connect-inference, R40, R41): the gateway call `chatCall` makes for an
   * agent, through the same `localChat`, with no agent: no conversation, no channel, no transcript, no budget, no
   * prompt store. Its span is an asha.chat at the root of a fresh trace, caller `remote`, holding no text. Its model
   * must be installed and verified and its licence agreed on this machine, else it is answered as the gateway answers
   * a model it cannot serve, `unavailable` with why; its lease is `evict: false`, so a model not serving is started
   * only if it fits beside every holder, else `insufficient_resources`. A request with images or sounds is refused
   * AgentRequestInvalid: nothing relayed may name a file. `onOutput` and `reasoningDropped` are as `chatCall`'s.
   * No log line holds its text: failures name their reason alone, never a detail a model server may have echoed.
   */
  async remoteChatCall(
    modelId: string,
    body: unknown,
    closed: AbortSignal,
    onOutput?: (output: CallOutput, call: string) => void,
    reasoningDropped = 0,
  ): Promise<ChatCall> {
    const entry = await this.props.definitions.chatModel(modelId);
    const request = parseChatRequest(body, remoteMaxTokens(entry));
    if (request.images !== undefined || request.audio !== undefined)
      throw new AgentRequestInvalid('a remote call carries no images or sounds: it may name no file');
    const started = Date.now();
    const fields = (stats: ChatStats) => ({
      caller: 'remote',
      model: entry.id,
      ms: Date.now() - started,
      ...stats,
      ...(reasoningDropped === 0 ? {} : { reasoningDropped }),
    });
    const refusedWith = (detail: string): ChatCall => {
      this.props.logger.error('model.chat_failed', {
        ...fields(NO_STATS),
        reason: 'unavailable',
        error: new Error(`unavailable: ${detail}`),
      });
      return { response: { ok: false, reason: 'unavailable', detail }, call: '', stats: NO_STATS, finishReason: null };
    };
    const unagreed = await this.licences.check(`remote ${entry.id}`, { recipes: [], team: null, models: [entry.id] });
    if (unagreed !== undefined) return refusedWith(unagreed.message);
    let cached: CachedModel | undefined;
    try {
      cached = await this.props.store.installed(entry);
    } catch (error) {
      if (error instanceof ModelCacheCorrupt) return refusedWith(error.message);
      throw error;
    }
    if (cached === undefined)
      return refusedWith(`model ${entry.id} is not installed on this machine: a remote caller never downloads one`);
    const model = { entry, cached };
    let call = '';
    let finishReason: string | null = null;
    const span = this.props.tracer.start({
      name: 'asha.chat',
      traceId: traceIdFromDigest(randomBytes(32).toString('hex')),
      parentSpanId: null,
      channel: '',
      handle: 'remote',
      caller: 'remote',
    });
    this.inFlight.add(span);
    let completion: ChatCompletion;
    try {
      call = span.spanId;
      onOutput?.({ part: 'begin' }, call);
      completion = await this.localChat(
        model,
        { ...entry.chat },
        {
          request,
          abandon: this.remoteAbandoned.signal,
          requestClosed: closed,
          onDelta: (delta) => {
            onOutput?.(delta, call);
          },
          onProgress: () => {
            onOutput?.({ part: 'progress' }, call);
          },
          onFinishReason: (reason) => {
            finishReason = reason;
          },
        },
        () => undefined,
        { evict: false },
      );
      const { response } = completion;
      span.end(response.ok ? { status: 'ok' } : { status: 'error', reason: traceReasonOf(response.reason) });
    } catch (error) {
      // As modelCall's: the gateway answers every expected failure as data, so a throw is a harness defect.
      span.end({ status: 'error', reason: 'bad_response' });
      throw error;
    } finally {
      this.inFlight.delete(span);
      if (this.inFlight.size === 0) for (const wake of this.idleWaiters.splice(0)) wake();
    }
    const { response, stats } = completion;
    if (response.ok) {
      this.props.logger.info('model.chat', { ...fields(stats), toolCallCount: response.toolCalls.length });
    } else {
      this.props.logger.error('model.chat_failed', {
        ...fields(stats),
        reason: response.reason,
        error: new Error(response.reason),
      });
    }
    return { response, call, stats, finishReason };
  }

  /**
   * The conversation a chat call is made in, once its tools are the agent's own (R1: an agent is offered, and the
   * gateway serves, only its channel, selected and granted tools, and its image's answer tools). The conversation comes
   * from the validated trace, never from the agent (model-streaming R3); filled with record.traces, which
   * requireDeliveredTrace has checked, so a trace in one and not the other is a harness defect.
   */
  private callConversation(record: AgentRecord, request: ChatRequest, parent: TraceParent): string {
    const handle = present(record.handle, "the agent's handle");
    const outside = (request.tools ?? []).map((t) => t.function.name).filter((name) => !record.tools.allowed.has(name));
    if (outside.length > 0) {
      throw new AgentRequestInvalid(
        `tools ${outside.map((n) => JSON.stringify(n)).join(', ')} are not among ${handle}'s channel, selected, granted and answer tools`,
      );
    }
    return this.traceConversation(record, parent);
  }

  /** The conversation the validated trace `parent` is delivered in (model-streaming R3), of any call's. */
  private traceConversation(record: AgentRecord, parent: TraceParent): string {
    const handle = present(record.handle, "the agent's handle");
    const conversation = record.conversations.get(parent.traceId);
    if (conversation === undefined)
      throw new Error(`trace ${parent.traceId} is delivered to ${handle} but maps to no conversation`);
    return conversation;
  }

  /**
   * A measurement call (docs/plans/archive/model-training-team.md R33 "The call", R37): a chat call naming a run model, from its
   * pack's runModels member alone, refused as an unknown model from anyone else. Its body takes `messages`,
   * `maxTokens`, `tools` and `model` alone, `maxTokens` within the recipe's bound. It is sent to the run model's own
   * server with its base entry's `chat_template_kwargs` and tools' form and no sampling field, its reply never
   * interpreted (the gateway's rawReplies), and answered with its `measurement`; it is spent against no budget, and no
   * prompt-store request follows it.
   */
  private async measurementCall(
    record: AgentRecord,
    body: Readonly<Record<string, unknown>>,
    parent: TraceParent,
    requestClosed: AbortSignal,
  ): Promise<ChatCall> {
    const { model, ...rest } = body;
    const extra = Object.keys(rest).filter((key) => !MEASUREMENT_FIELDS.has(key));
    if (extra.length > 0)
      throw new AgentRequestInvalid(
        `a measurement call takes messages, maxTokens, tools and model alone, not ${extra.join(', ')}`,
      );
    const handle = present(record.handle, "the agent's handle");
    const served =
      typeof model === 'string' ? this.props.runModels.served(await this.runModelCallerOf(record), model) : undefined;
    if (served === undefined)
      throw new AgentRequestInvalid(`model ${JSON.stringify(model)} is unknown: no run model ${handle} may call`);
    const name = model as string;
    const request = parseChatRequest(rest, record.recipe.maxTokens ?? DEFAULT_MAX_TOKENS);
    // Its tools are the measured item's, never the agent's own (R34 (2)): no reply of a run model is parsed into a
    // call, so none is served, and R1's check of an agent's own tools does not apply.
    const conversation = this.traceConversation(record, parent);
    // A run model whose server's process has ended: released, and answered unavailable (R33).
    if (!served.ok) return { response: served, call: '', stats: NO_STATS, finishReason: null };
    const kwargs = served.base.chat['chat_template_kwargs'];
    const started = Date.now();
    let call = '';
    const finish: { ok: string | null; stream: string | null } = { ok: null, stream: null };
    const streamed = { thinking: '', text: '', toolArgs: new Map<number, { name: string; arguments: string }>() };
    const completion = await this.modelCall(
      record,
      'asha.chat',
      parent,
      async (span) => {
        call = span.spanId;
        let seq = 0;
        let outcome: ModelDoneEvent['outcome'] = 'bad_response';
        // applications R125: the call begun, to the channel's watchers, before any piece; its model_done is the finally's.
        // image-generation R45: the run model it reaches, by its name.
        record.channel.publishModelStart({ type: 'model_start', handle, conversation, call: span.spanId, model: name });
        try {
          const done = await chatCompletion({
            fetch: this.props.fetch,
            endpoint: served.endpoint,
            // No sampling field at all: neither the base entry's chat nor the recipe's (R37).
            chatDefaults: kwargs === undefined ? {} : { chat_template_kwargs: kwargs },
            toolCallStart: served.base.toolCallStart,
            ...(served.base.toolParameters === undefined ? {} : { toolParameters: served.base.toolParameters }),
            hasMmproj: false,
            hasAudio: false,
            request,
            abandon: record.exited.signal,
            requestClosed,
            rawReplies: true,
            onDelta: (delta) => {
              if (delta.part === 'text') streamed.text += delta.text;
              else if (delta.part === 'thinking') streamed.thinking += delta.text;
              record.channel.publishModel({
                type: 'model_delta',
                handle,
                conversation,
                call: span.spanId,
                seq: seq++,
                ...delta,
              });
            },
            onFinishReason: (reason) => {
              finish.ok = reason;
            },
            onStreamFinishReason: (reason) => {
              finish.stream = reason;
            },
            ...(served.base.serve.firstChunkBoundMs === undefined
              ? {}
              : { firstChunkBoundMs: served.base.serve.firstChunkBoundMs }),
            ...(served.base.serve.idleBoundMs === undefined ? {} : { idleBoundMs: served.base.serve.idleBoundMs }),
          });
          outcome = done.response.ok ? 'ok' : done.response.reason;
          return done;
        } finally {
          record.channel.publishModel({
            type: 'model_done',
            handle,
            conversation,
            call: span.spanId,
            outcome,
            model: name,
          });
        }
      },
      (c) => c.response,
    );
    const { stats } = completion;
    const response: ChatResponse = completion.response.ok
      ? {
          ok: true,
          text: completion.response.text,
          toolCalls: [],
          measurement: {
            finishReason: present(finish.ok, "an ok answer's finish reason"),
            promptTokens: present(stats.promptTokens, "an ok answer's prompt tokens"),
            completionTokens: present(stats.completionTokens, "an ok answer's completion tokens"),
            server: served.server,
          },
        }
      : completion.response;
    this.recordExchange(record, {
      conversation,
      call,
      request,
      response,
      stats,
      streamed,
      finishReason: finish.stream,
      ms: Date.now() - started,
      // The run model it reached, not the recipe's own.
      model: name,
    });
    const fields = {
      handle,
      channel: record.channel.name,
      model: name,
      server: served.server,
      ms: Date.now() - started,
      ...stats,
    };
    if (response.ok) this.props.logger.info('model.chat', { ...fields, images: 0, audio: 0, toolCalls: [] });
    else
      this.props.logger.error('model.chat_failed', {
        ...fields,
        reason: response.reason,
        error: new Error(`${response.reason}: ${response.detail}`),
      });
    return { response, call, stats, finishReason: finish.ok };
  }

  /**
   * A chat call's line in its channel's transcript (docs/plans/archive/inspectable-logs.md R2), answered or failed: the request
   * as the agent sent it, the answer, its thinking — the streamed thinking, then any `<think>` block of the text — and
   * the stream's token counts.
   */
  private recordExchange(
    record: AgentRecord,
    call: {
      readonly conversation: string;
      readonly call: string;
      readonly request: ChatRequest;
      readonly response: ChatResponse;
      readonly stats: ChatStats;
      readonly streamed: {
        readonly thinking: string;
        readonly text: string;
        readonly toolArgs: ReadonlyMap<number, { readonly name: string; readonly arguments: string }>;
      };
      readonly finishReason: string | null;
      readonly ms: number;
      /** The model it reached when that is not the recipe's own: a measurement call's run model (R37). */
      readonly model?: string;
    },
  ): void {
    const { transcript } = this.props;
    if (transcript === undefined) return;
    const { response, streamed, stats } = call;
    transcript.modelExchange({
      channel: record.channel.name,
      conversation: call.conversation,
      // The conversation came from a trace delivered on this channel (requireDeliveredTrace): the channel holds it.
      user: present(record.channel.askerOf(call.conversation), "the model call's conversation's asker"),
      ...record.channel.threadOf(call.conversation),
      handle: present(record.handle, "the agent's handle"),
      recipe: record.recipe.id,
      model: call.model ?? modelName(record),
      call: call.call,
      request: call.request,
      response: response.ok
        ? {
            ok: true,
            text: response.text,
            thinking: thinkingOf(streamed.thinking, response.text),
            toolCalls: response.toolCalls,
            finishReason: call.finishReason,
          }
        : {
            ok: false,
            reason: response.reason,
            detail: response.detail,
            text: streamed.text,
            thinking: thinkingOf(streamed.thinking, streamed.text),
            // In the calls' index order.
            toolArgs: [...streamed.toolArgs.entries()]
              .sort(([a], [b]) => a - b)
              .map(([, args]) => ({ name: args.name, arguments: args.arguments })),
            finishReason: call.finishReason,
          },
      tokens: { prompt: stats.promptTokens, completion: stats.completionTokens, cached: stats.cachedTokens },
      ms: call.ms,
    });
  }

  /**
   * After a recipe's first answered call on a chat model server, has the server store its idle slots' prompts, so
   * that a later call landing on an empty slot restores the recipe's prompt prefix instead of computing it (D44,
   * storeIdlePrompts). Not awaited: it can queue behind other calls, and the reply is already complete. Its outcome is
   * logged: `model.prompt_stored` once the server has answered (which says the task ran, not what was saved),
   * `model.prompt_store_failed` at error level, or `model.prompt_store_abandoned` (a warning) when the daemon began to
   * stop first; it is not retried, not sent once the daemon is stopping, and ended when it begins to. `server` is the
   * server the call reached (ModelLease.server): a model unloaded and started again is a new server, with a store of
   * its own to fill (docs/plans/archive/idle-shutdown.md R2). The request holds that server for its duration; when it is no
   * longer the model's server — unloaded meanwhile — the store is not sent, and logged `model.prompt_store_skipped`:
   * it never starts a server, and the next server's first answered call sends its own.
   */
  private storePromptOnce(record: AgentRecord, server: number): void {
    // A provider's model has no prompt store: the request would be a paid call (extension-modules R19).
    if (record.chatModel.kind !== 'local') return;
    const model = record.chatModel;
    const key = `${model.entry.id} ${String(server)} ${record.recipe.id}`;
    // Once the daemon is stopping no later call can use the store: a call answered during the stop sends nothing.
    if (this.closing || this.promptsStored.has(key)) return;
    this.promptsStored.add(key);
    const fields = { model: model.entry.id, recipe: record.recipe.id };
    const started = Date.now();
    this.stores.push(
      (async () => {
        const held = this.props.modelServer.holdServer(model.entry.id, server);
        if (held === undefined) {
          this.props.logger.info('model.prompt_store_skipped', { ...fields, ms: Date.now() - started });
          return;
        }
        try {
          const result = await storeIdlePrompts({
            fetch: this.props.fetch,
            endpoint: held.endpoint,
            abandon: this.storesAbandoned.signal,
          });
          if (result.ok) this.props.logger.info('model.prompt_stored', { ...fields, ms: Date.now() - started });
          else if (result.detail === STORE_ABANDONED)
            this.props.logger.warn('model.prompt_store_abandoned', { ...fields, ms: Date.now() - started });
          else
            this.props.logger.error('model.prompt_store_failed', {
              ...fields,
              ms: Date.now() - started,
              reason: result.reason,
              error: new Error(`${result.reason}: ${result.detail}`),
            });
        } catch (error) {
          // storeIdlePrompts returns every expected failure as data: a throw is a harness defect, logged with its cause.
          this.props.logger.error('model.prompt_store_failed', {
            ...fields,
            ms: Date.now() - started,
            reason: 'internal',
            error,
          });
        } finally {
          held.release();
        }
      })(),
    );
  }

  /**
   * The agent `token` names, as the run-model routes need it (docs/plans/archive/model-training-team.md R33): its channel, its
   * team's pack, its member name, and that pack manifest's `runModels` — undefined for an agent of no team, of a team
   * of the tree, or of a pack that declares none, each of which the service refuses. An agent not online is refused as
   * a module call is.
   */
  async runModelCaller(token: string): Promise<RunModelCaller> {
    return this.runModelCallerOf(this.requireOnline(token));
  }

  /**
   * The agent `token` names, as the dataset stage needs it (docs/plans/archive/model-training-team.md R20, Answered 30): whether
   * its recipe says `datasets: true`, its team, and the values of its team's pack's `adapt_dataset` command's `measure`
   * enum ([] for an agent of no pack, or a pack with no such enum), and the data folder its team's launch holds (R21),
   * fixed at that launch, never folders.json read again. An agent not online is refused as a module call is.
   */
  async datasetCaller(token: string): Promise<DatasetCaller> {
    const record = this.requireOnline(token);
    const team = record.team === null ? undefined : await this.props.definitions.team(record.team);
    const pack = team === undefined ? undefined : this.props.definitions.packOfTeam(team);
    const commands = pack?.manifest.kind === 'TeamPack' ? pack.manifest.commands : [];
    const measure = commands.find((c) => c.name === ADAPT_DATASET_COMMAND)?.arguments['measure'];
    return {
      granted: record.recipe.datasets === true,
      team: record.team,
      measures: measure?.type === 'enum' ? measure.values : [],
      dataFolder: record.launch.dataFolder?.hold.folder,
    };
  }

  private async runModelCallerOf(record: AgentRecord): Promise<RunModelCaller> {
    const team = record.team === null ? undefined : await this.props.definitions.team(record.team);
    const pack = team === undefined ? undefined : this.props.definitions.packOfTeam(team);
    const grant = pack?.manifest.kind === 'TeamPack' ? pack.manifest.runModels : undefined;
    return {
      channel: record.channel.name,
      // Read only beside a grant, which only a pack gives: an agent of no pack is refused before it is.
      module: pack?.id ?? record.team ?? record.recipe.id,
      member: record.baseName,
      grant,
    };
  }

  /**
   * The agent `token` names, as the jobs routes need it (resource-scheduler R24): its channel, whose name is the
   * channel's folder under `ASHA_HOME/jobs/` as under `state/channels/` (R18), and whether its recipe is granted a
   * pack's command, by the same grant a module call checks. An agent not online is refused as a module call is.
   */
  jobCaller(token: string): JobCaller {
    const record = this.requireOnline(token);
    return {
      channel: record.channel.name,
      granted: (module, command) => {
        const granted = record.modules.tools.get(`${module}__${command}`);
        return granted?.kind === 'command' && granted.module === module && granted.tool === command;
      },
      // R29: the job's write paths by this agent's own grant and roots, as its start was (jobStart).
      collect: async (job, args, sealedOut) => {
        const wire = `${job.module}__${job.command}`;
        const granted = present(record.modules.tools.get(wire), `the grant of ${wire} the job service checked`);
        const refs = record.engineTools.get(wire);
        const collected = await this.props.modules.plugins.collectJob({
          agent: present(record.handle, "the agent's handle"),
          channel: record.channel.name,
          plugin: granted.installed,
          command: granted.declaration as CommandDeclaration,
          ...(refs === undefined ? {} : { engineTools: () => this.engineToolPaths(refs) }),
          arguments: args,
          // R21: the data folder's root job for its team's own pack's jobs alone.
          roots: jobRoots(record.modules.roots, record.launch.dataFolder?.root, job.module),
          // R29: a write path into a team space is collected into it only for a member of that space.
          spaces: record.launch.spaces.map((space) => space.name),
          consequential: false,
          abandon: record.exited.signal,
          sealedOut,
          outputs: job.outputs ?? [],
        });
        if (collected.ok)
          this.props.logger.info('job.collected', { job: job.id, channel: job.channel, paths: collected.paths });
        return collected;
      },
    };
  }

  /**
   * `POST /agent/v1/jobs`'s first two steps for the agent `token` names (resource-scheduler R16): the body read, the
   * command's grant checked as a module call checks it, and its arguments built and checked by the plugin runner;
   * then the start the job service is given (jobs/start-request.ts).
   */
  jobStart(token: string, body: unknown): Promise<JobStartRequest> {
    const record = this.requireOnline(token);
    return jobStartRequest(
      {
        channel: record.channel.name,
        recipe: record.recipe.id,
        handle: present(record.handle, "the agent's handle"),
        granted: (wire) => record.modules.tools.get(wire),
        // R21: the data folder's root job for its team's own pack's jobs alone.
        roots: jobRoots(record.modules.roots, record.launch.dataFolder?.root, jobStartNames(body).module),
        spaces: record.launch.spaces.map((space) => space.name),
        engineTools: (wire) => {
          const refs = record.engineTools.get(wire);
          return refs === undefined ? undefined : () => this.engineToolPaths(refs);
        },
        abandon: record.exited.signal,
      },
      body,
      this.props.modules.plugins,
    );
  }

  /**
   * A granted module tool's call (docs/plans/archive/extension-modules.md R8): its conversation from the call's validated
   * trace, never the body; 403 `module_forbidden` for a tool the recipe does not grant, logged; 400 `bad_request` for a
   * body or arguments its schema refuses; otherwise 200 with every outcome, failures included. A consequential call —
   * or one that sends local files off the machine after untrusted input (R15) — is held for the user's approval and
   * never sent (R12 (a)).
   */
  /**
   * docs/plans/chat.md, "Capabilities": a tool of a module that is not set up is answered here, never reaching the module
   * or the meter: the model reads `capability_off`, and the description it was offered said why. A job's command is
   * answered here too. Undefined for any other call, which is made.
   */
  private answeredBeforeCall(
    record: AgentRecord,
    granted: GrantedTool,
  ): { readonly status: 200; readonly body: ModuleCallResponse } | undefined {
    // resource-scheduler R16: a job runs only as a job, never as a call.
    if (granted.kind === 'command' && (granted.declaration as { readonly job?: unknown }).job !== undefined)
      return {
        status: 200,
        body: { ok: false, reason: 'invalid_arguments', detail: `${granted.tool} is a job: start it with jobs` },
      };
    if (granted.off === undefined) return undefined;
    this.props.logger.info('module.capability_off', {
      agent: record.handle,
      module: granted.module,
      tool: granted.tool,
    });
    return { status: 200, body: { ok: false, reason: 'capability_off', detail: granted.off } };
  }

  async moduleCall(
    token: string,
    body: unknown,
    parent: TraceParent,
  ): Promise<
    | { readonly status: 200; readonly body: ModuleCallResponse }
    | {
        readonly status: 400 | 403;
        readonly body: { readonly error: string; readonly reason: 'bad_request' | 'module_forbidden' };
      }
  > {
    const record = this.requireOnline(token);
    this.requireDeliveredTrace(record, parent);
    const conversation = record.conversations.get(parent.traceId);
    if (conversation === undefined)
      throw new Error(
        `trace ${parent.traceId} is delivered to ${present(record.handle, "the agent's handle")} but maps to no conversation`,
      );
    const bad = (error: string) => ({ status: 400 as const, body: { error, reason: 'bad_request' as const } });
    if (typeof body !== 'object' || body === null || Array.isArray(body))
      return bad('the body is not a JSON object {tool, arguments}');
    const { tool, arguments: args, ...rest } = body as Record<string, unknown>;
    if (Object.keys(rest).length > 0) return bad(`unknown field(s): ${Object.keys(rest).join(', ')}`);
    if (typeof tool !== 'string' || typeof args !== 'object' || args === null || Array.isArray(args))
      return bad('the body is {tool: <wire name>, arguments: {…}}');
    const granted = record.modules.tools.get(tool);
    if (granted === undefined) {
      // The name the agent sent, logged with the daemon's secrets taken out before it is cut (R192).
      const named = this.props.redacted(tool).slice(0, 64);
      this.props.logger.error('module.failed', {
        agent: record.handle,
        channel: record.channel.name,
        tool: named,
        reason: 'module_forbidden',
        error: new Error(
          `${present(record.handle, "the agent's handle")}'s recipe ${record.recipe.id} grants no ${named}`,
        ),
      });
      return {
        status: 403,
        body: {
          error: `${tool.slice(0, 64)} is not a tool recipe ${record.recipe.id} grants`,
          reason: 'module_forbidden',
        },
      };
    }
    const answered = this.answeredBeforeCall(record, granted);
    if (answered !== undefined) return answered;
    let readsLocal = false;
    if (granted.kind === 'tool') {
      const problem = argumentsProblem(granted.parameters, args);
      if (problem !== null) return bad(`${tool}: ${problem}`);
    } else {
      // An engineTool argument's path is checked and given at the call (R26); here only the arguments are validated.
      const placeholders = new Map(
        [...(record.engineTools.get(tool)?.keys() ?? [])].map((name) => [name, ''] as const),
      );
      const built = buildArguments(granted.declaration as CommandDeclaration, args, placeholders);
      if (!built.ok) return bad(`${tool}: argument ${built.field} ${built.problem}`);
      readsLocal = built.paths.some((p) => p.mode === 'read');
    }
    // R15: in a recipe granting an untrusted-input tool, a call that sends local file content off the machine is consequential.
    const consequential =
      granted.classes.includes('consequential') ||
      (granted.kind === 'command' && readsLocal && granted.classes.includes('egress') && record.modules.untrustedInput);
    if (consequential)
      return {
        status: 200,
        body: this.requestApproval(record, granted, args as Record<string, unknown>, conversation),
      };
    const outcome = await this.performModuleCall(record, granted, args as Record<string, unknown>, conversation, {
      consequential: false,
      abandon: record.exited.signal,
    });
    return { status: 200, body: outcome };
  }

  /** R12 (a): a pending request, its `⚠` notice on the call's conversation (never its arguments), and `approval_required`. */
  private requestApproval(
    record: AgentRecord,
    granted: GrantedTool,
    args: Record<string, unknown>,
    conversation: string,
  ): ModuleCallResponse {
    const { approvals } = this.props.modules;
    const agent = present(record.handle, "the agent's handle");
    const user = record.channel.askerOf(conversation);
    if (user === undefined)
      throw new Error(`conversation ${conversation} has no asker on channel ${record.channel.name}`);
    const made = approvals.request(
      {
        agent,
        channel: record.channel.name,
        user,
        module: granted.module,
        tool: granted.tool,
        arguments: canonicalJson(args),
        conversation,
        timeoutMs: granted.timeoutMs,
      },
      record.token,
    );
    if (!made.ok) {
      this.props.logger.error('module.failed', {
        agent,
        channel: record.channel.name,
        module: granted.module,
        tool: granted.tool,
        reason: 'approval_required',
        error: new Error('too many pending approvals: the call was refused, nothing recorded'),
      });
      record.channel.notice(
        `⚠ ${agent}'s call to ${granted.module}/${granted.tool} was refused: too many approvals are pending`,
        conversation,
      );
      return { ok: false, reason: 'approval_required', detail: 'too many pending approvals' };
    }
    const { request } = made;
    this.props.logger.info('module.approval_requested', {
      agent,
      channel: record.channel.name,
      module: granted.module,
      tool: granted.tool,
      approval: request.id,
      sha256: request.sha256,
    });
    record.channel.notice(
      `⚠ ${agent} asks to call ${granted.module}/${granted.tool} (arguments sha256 ${request.sha256.slice(0, 12)}); see and approve with: asha --approve id=${request.id}`,
      conversation,
    );
    return { ok: false, reason: 'approval_required', detail: `approval ${request.id}` };
  }

  /**
   * `performModuleCall`'s reservation (R8): a metered module's cost reserved against the meter before the call is
   * made; a refusal ends the call there. Not metered: nothing to reserve.
   */
  private async reserveModuleCall(granted: GrantedTool, conversation: string, agent: string) {
    const manifest = granted.installed.manifest;
    const perCall =
      manifest.cost.model === 'metered' && manifest.kind === 'ToolModule' ? manifest.cost.perCall : undefined;
    if (perCall === undefined) return { ok: true as const, reservation: undefined, perCall: undefined };
    const reserved = await this.props.modules.meter.reserve(
      granted.module,
      conversation,
      perCall.units * perCall.unitUsd,
    );
    // The launch refuses a metered module not enabled, and nothing disables one: not_enabled here is a defect.
    if (!reserved.ok && reserved.reason === 'not_enabled')
      throw new Error(`module ${granted.module} is metered and not enabled, yet ${agent} was launched granting it`);
    // The meter logged its own refusal (budget.exceeded, budget.meter_failed): one line per event (R35).
    if (!reserved.ok)
      return {
        ok: false as const,
        outcome: {
          ok: false as const,
          reason: reserved.reason,
          detail:
            reserved.reason === 'budget_exceeded'
              ? `the ${reserved.cap} cap of ${String(reserved.limit)} USD would be passed`
              : 'metering.json does not parse',
        },
      };
    return { ok: true as const, reservation: reserved.reservation, perCall };
  }

  /**
   * `performModuleCall`'s settlement (R8, R18b): a metered call's reservation settled to its `{units}` × the
   * manifest's `unitUsd`, or charged in full — logged `no_usage` or `bad_usage` — by the meter's one rule for every
   * module (settleCall). A failed call is charged in full with no line here: the host, or moduleCallFailure, logs it.
   */
  private async settleModuleCall(
    reservation: Reservation | undefined,
    perCall: { readonly units: number; readonly unitUsd: number } | undefined,
    outcome: CallOutcome,
    fields: CallFields,
  ): Promise<void> {
    if (reservation === undefined || perCall === undefined) return;
    await settleCall(
      { meter: this.props.modules.meter, logger: this.props.logger },
      reservation,
      fields,
      reportedUnits(outcome, perCall.unitUsd),
    );
  }

  /** `performModuleCall`'s call itself: the host for a tool, the plugin runner for a plugin command. */
  private async runModuleCall(
    record: AgentRecord,
    granted: GrantedTool,
    args: Record<string, unknown>,
    agent: string,
    opts: {
      readonly consequential: boolean;
      readonly abandon: AbortSignal;
      readonly onStep: (progress: StepProgress) => void;
    },
    idempotencyKey: string | undefined,
  ): Promise<CallOutcome> {
    const { host, plugins } = this.props.modules;
    if (granted.kind === 'tool')
      return host.call({
        agent,
        module: granted.module,
        channel: record.channel.name,
        tool: granted.tool,
        arguments: args,
        timeoutMs: granted.timeoutMs,
        consequential: opts.consequential,
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
        abandon: opts.abandon,
      });
    const refs = record.engineTools.get(granted.wire);
    return plugins.call({
      agent,
      channel: record.channel.name,
      plugin: granted.installed,
      command: granted.declaration as CommandDeclaration,
      ...(refs === undefined ? {} : { engineTools: () => this.engineToolPaths(refs) }),
      arguments: args,
      roots: record.modules.roots,
      spaces: record.launch.spaces.map((space) => space.name),
      consequential: opts.consequential,
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      abandon: opts.abandon,
      onStep: opts.onStep,
    });
  }

  /** `performModuleCall`'s failed outcome: the host and the plugin runner have logged their own failures (marked `logged` on the outcome); a module's own answer `{ok: false}` is logged here. */
  private moduleCallFailure(
    outcome: CallOutcome & { readonly ok: false },
    granted: GrantedTool,
    fields: Record<string, string>,
    started: number,
  ): ModuleCallResponse {
    if (outcome.logged !== true && granted.kind === 'tool')
      this.props.logger.error('module.failed', {
        ...fields,
        reason: outcome.reason,
        durationMs: Date.now() - started,
        error: new Error(outcome.detail.slice(0, 500)),
      });
    return { ok: false, reason: outcome.reason, detail: outcome.detail };
  }

  /**
   * One module call, told to the channel's watchers (docs/plans/archive/portal-agent-activity.md R3): a `tool_start` before
   * anything else, with its arguments' summary (R4) — none for a consequential call, whose arguments stay off the
   * channel (R12 (a)) — and a laddered command's estimate, its rung's on this host, or `firstRunHere` when it has none
   * (docs/plans/archive/image-generation.md R25, R26); then makeModuleCall, its host server's step lines a `tool_progress` each,
   * at most one a second; then exactly one `tool_done`, `internal` when the call threw, which still throws, and no
   * `tool_progress` after it. A laddered call that ended ok has its wall time recorded as this host's, before it
   * answers (R26); a refused, failed or thrown one has not.
   */
  private async performModuleCall(
    record: AgentRecord,
    granted: GrantedTool,
    args: Record<string, unknown>,
    conversation: string,
    opts: { readonly consequential: boolean; readonly approval?: string; readonly abandon: AbortSignal },
  ): Promise<ModuleCallResponse> {
    const started = Date.now();
    const ids = {
      handle: present(record.handle, "the agent's handle"),
      conversation,
      call: randomBytes(8).toString('hex'),
      module: granted.module,
      tool: granted.tool,
    };
    const summary = opts.consequential ? '' : argumentSummary(args, this.props.redacted);
    const rung = this.ladderRung(record, granted, args);
    const estimate =
      rung === undefined
        ? undefined
        : (await this.props.modules.timings.estimates(granted.module, granted.tool)).get(rung.value)?.seconds;
    record.channel.publishTool({
      type: 'tool_start',
      ...ids,
      summary,
      at: new Date(started).toISOString(),
      ...(estimate === undefined ? {} : { estimateSeconds: estimate }),
      ...(rung !== undefined && estimate === undefined ? { firstRunHere: true as const } : {}),
      // image-generation R39: the model the call runs on, whole; the summary cuts a long call's arguments short.
      ...(rung === undefined || opts.consequential ? {} : { rung: rung.value }),
    });
    const progress = new CallProgress(
      started,
      estimate,
      () => Date.now(),
      (figures) => {
        record.channel.publishTool({
          type: 'tool_progress',
          ...ids,
          step: figures.step,
          total: figures.total,
          elapsedMs: figures.elapsedMs,
          ...(figures.leftMs === undefined ? {} : { leftMs: figures.leftMs }),
          at: new Date(figures.at).toISOString(),
        });
      },
    );
    let outcome = 'internal';
    /** What the transcript's line says of the call's end (inspectable-logs R3): its response, or a throw's message. */
    let ended: ModuleCallResponse | { readonly thrown: string } = { thrown: 'the call did not end' };
    try {
      const response =
        this.ladderRefusal(record, granted, args) ??
        this.freeNowRefusal(
          record,
          granted,
          args,
          await this.makeModuleCall(record, granted, args, conversation, {
            ...opts,
            onStep: (step) => {
              progress.step(step);
            },
          }),
        );
      ended = response;
      outcome = response.ok ? 'ok' : response.reason.slice(0, TOOL_OUTCOME_MAX);
      // This host's time of the rung (R26): an ok call's whole wall time, from its tool_start; at least 1 ms.
      if (response.ok && rung !== undefined)
        await this.props.modules.timings.record(
          granted.module,
          granted.tool,
          rung.value,
          Math.max(1, Date.now() - started),
        );
      return response;
    } catch (error) {
      ended = { thrown: error instanceof Error ? error.message : String(error) };
      throw error;
    } finally {
      progress.end();
      const at = Date.now();
      record.channel.publishTool({
        type: 'tool_done',
        ...ids,
        at: new Date(at).toISOString(),
        durationMs: at - started,
        outcome,
      });
      this.recordModuleCall(record, granted, args, {
        ...ids,
        consequential: opts.consequential,
        ended,
        durationMs: at - started,
      });
    }
  }

  /** A module call's line in its channel's transcript (docs/plans/archive/inspectable-logs.md R3), however it ended. */
  private recordModuleCall(
    record: AgentRecord,
    granted: GrantedTool,
    args: Record<string, unknown>,
    call: {
      readonly handle: string;
      readonly conversation: string;
      readonly call: string;
      readonly consequential: boolean;
      readonly ended: ModuleCallResponse | { readonly thrown: string };
      readonly durationMs: number;
    },
  ): void {
    const { transcript } = this.props;
    if (transcript === undefined) return;
    const end = moduleCallEnd(call.ended);
    transcript.moduleCall({
      channel: record.channel.name,
      conversation: call.conversation,
      user: present(record.channel.askerOf(call.conversation), "the module call's conversation's asker"),
      ...record.channel.threadOf(call.conversation),
      handle: call.handle,
      call: call.call,
      module: granted.module,
      tool: granted.tool,
      kind: granted.kind,
      consequential: call.consequential,
      arguments: args,
      ...end,
      durationMs: call.durationMs,
    });
  }

  /**
   * The rung a laddered command's call names (image-generation R2); undefined for a command with no ladder. A rung is
   * always found for a checked call: buildArguments has checked the argument, a required enum whose values are the
   * rungs'.
   */
  private ladderRung(record: AgentRecord, granted: GrantedTool, args: Record<string, unknown>): LadderRung | undefined {
    const ladder = record.launch.ladders.get(granted.wire);
    const value = ladder === undefined ? undefined : args[ladder.declaration.argument];
    return ladder?.declaration.rungs.find((r) => r.value === value);
  }

  /**
   * The launch's budget for a laddered command, less — for a host environment's rung — what every other host
   * environment's server still holds over its floor from its last call (docs/plans/archive/film-crew.md R33). The offer in the
   * welcome is unchanged.
   */
  private ladderBudget(ladder: LaunchLadder): { readonly budgetGiB: number; readonly breakdown: string } {
    return ladder.host === undefined
      ? { budgetGiB: ladder.offered.budgetGiB, breakdown: ladder.breakdown }
      : budgetBesideHeld(
          ladder.host.env,
          ladder.offered.budgetGiB,
          ladder.breakdown,
          this.props.modules.hostHoldings.held(),
        );
  }

  /**
   * A laddered call within its budget that the memory free now could not hold (resource-scheduler R11): the plugin
   * runner's `insufficient_resources`, its detail R7's, given the budget beside it (freeNowDetail). Any other response
   * as it is.
   */
  private freeNowRefusal(
    record: AgentRecord,
    granted: GrantedTool,
    args: Record<string, unknown>,
    response: ModuleCallResponse,
  ): ModuleCallResponse {
    const ladder = record.launch.ladders.get(granted.wire);
    const rung = this.ladderRung(record, granted, args);
    if (response.ok || response.reason !== 'insufficient_resources' || ladder === undefined || rung === undefined)
      return response;
    const { budgetGiB, breakdown } = this.ladderBudget(ladder);
    return { ...response, detail: freeNowDetail(rung, budgetGiB, breakdown, response.detail) };
  }

  /**
   * A laddered command's call naming a rung this launch cannot run (docs/plans/archive/image-generation.md R5, R6), refused
   * before anything runs: one over the budget `insufficient_resources` with what the budget is made of; one within it
   * whose models this machine's server is not given `module_unavailable`; each logged at warn. Undefined otherwise.
   */
  private ladderRefusal(
    record: AgentRecord,
    granted: GrantedTool,
    args: Record<string, unknown>,
  ): ModuleCallResponse | undefined {
    const ladder = record.launch.ladders.get(granted.wire);
    if (ladder === undefined) return undefined;
    const rung = present(this.ladderRung(record, granted, args), "the rung a checked call's argument names");
    const fields = { module: granted.module, command: granted.tool, pipeline: rung.value };
    const { budgetGiB: budget, breakdown } = this.ladderBudget(ladder);
    if (rung.peakGiB > budget) {
      // The detail is in the record too (R33): a scripted agent's tool result carries only the reason.
      const detail = insufficientDetail(rung, budget, breakdown);
      this.props.logger.warn('module.insufficient_resources', {
        ...fields,
        needsGiB: rung.peakGiB,
        hasGiB: budget,
        detail,
      });
      return { ok: false, reason: 'insufficient_resources', detail };
    }
    if (!ladder.absent.has(rung.value)) return undefined;
    this.props.logger.warn('module.pipeline_not_downloaded', fields);
    return { ok: false, reason: 'module_unavailable', detail: notDownloadedDetail(rung) };
  }

  /**
   * After a host environment's laddered call has returned, whatever its outcome (docs/plans/archive/film-crew.md R33): its
   * rung is what that environment's server now holds, at its declared peak, for as long as the server runs. The
   * holdings record it only when that server answered the call: one the plugin runner refused before posting it — a
   * refused path, a read set too large — or that started no server, records nothing (the short review's
   * R1-DESIGN-001: it replaced the rung a server held with one it never loaded). A command with no ladder, and a
   * container environment's, changes nothing; nor does a model-free rung (its `models` empty, as image_generation's
   * and video_generation's `cpu`), which loads nothing and leaves the pipeline its server holds resident (engine.py's
   * `crops`): recorded, it would put a 2 GiB rung in the place of the 82.6 GiB one still loaded, and the website's
   * server card would lose the model it shows (web plan cloud-connect-wake-telemetry R28 as amended 2026-12-06).
   */
  private recordHeldRung(record: AgentRecord, granted: GrantedTool, args: Record<string, unknown>): void {
    const host = record.launch.ladders.get(granted.wire)?.host;
    const rung = this.ladderRung(record, granted, args);
    if (host === undefined || rung === undefined || rung.models.length === 0) return;
    this.props.modules.hostHoldings.completed({
      env: host.env,
      rung: rung.value,
      peakGiB: rung.peakGiB,
      floorGiB: host.floorGiB,
      command: granted.tool,
      name: rungName(rung.summary),
    });
  }

  /**
   * One module call, made (R8, R13, R14, R18b, R34): reserved against the meter when metered, audited before it is sent
   * and with its outcome when consequential, run by the host or the plugin runner, settled, its result cut (R10 (a)),
   * and logged `module.call` or `module.failed`.
   */
  private async makeModuleCall(
    record: AgentRecord,
    granted: GrantedTool,
    args: Record<string, unknown>,
    conversation: string,
    opts: {
      readonly consequential: boolean;
      readonly approval?: string;
      readonly abandon: AbortSignal;
      readonly onStep: (progress: StepProgress) => void;
    },
  ): Promise<ModuleCallResponse> {
    const { audit } = this.props.modules;
    const agent = present(record.handle, "the agent's handle");
    const started = Date.now();
    const argumentsSha256 = createHash('sha256').update(canonicalJson(args)).digest('hex');
    const fields = { agent, channel: record.channel.name, module: granted.module, tool: granted.tool };
    const reserved = await this.reserveModuleCall(granted, conversation, agent);
    if (!reserved.ok) return reserved.outcome;
    const { reservation, perCall } = reserved;
    const idempotencyKey = opts.consequential ? randomBytes(16).toString('hex') : undefined;
    const line = (outcome: string) => ({
      time: new Date().toISOString(),
      agent,
      conversation,
      module: granted.module,
      tool: granted.tool,
      argumentsSha256,
      approval: opts.approval ?? '',
      idempotencyKey: idempotencyKey ?? '',
      outcome,
    });
    if (opts.consequential) await audit.append(line('sending'));
    const outcome = await this.runModuleCall(record, granted, args, agent, opts, idempotencyKey);
    this.recordHeldRung(record, granted, args);
    if (opts.consequential) await audit.append(line(outcome.ok ? 'ok' : outcome.reason));
    await this.settleModuleCall(reservation, perCall, outcome, fields);
    if (!outcome.ok) return this.moduleCallFailure(outcome, granted, fields, started);
    this.props.logger.info('module.call', { ...fields, durationMs: Date.now() - started, outcome: 'ok' });
    return { ok: true, result: granted.kind === 'tool' ? cutResult(outcome.result) : outcome.result };
  }

  /** `GET /v1/approvals/<id>` (R12 (b)): the pending request with its tool's bound, or why its id is refused. */
  readApproval(
    id: string,
  ):
    | { readonly ok: true; readonly request: ApprovalRequest }
    | { readonly ok: false; readonly reason: ApprovalRefusal } {
    const read = this.props.modules.approvals.read(id);
    return read.ok ? { ok: true, request: read.request } : read;
  }

  /**
   * `POST /v1/approvals/<id>` after its checks (R12 (b)–(e)): the request taken at once — so it is performed at most
   * once — and `module.approved` logged; then `perform` makes exactly the approved call, and `deliver` gives its result
   * to the agent as asha's message in a new conversation, or says why it cannot.
   */
  approve(id: string):
    | { readonly ok: false; readonly reason: ApprovalRefusal }
    | {
        readonly ok: true;
        readonly request: ApprovalRequest;
        readonly perform: () => Promise<ApprovedCall['outcome']>;
        readonly deliver: (
          outcome: ApprovedCall['outcome'],
        ) =>
          | { readonly ok: true; readonly message: ConversationMessage; readonly channel: Channel }
          | { readonly ok: false; readonly reason: 'unknown_handle' | 'pending_full'; readonly detail: string };
      } {
    // Read and taken with no await between: of two approvals of one id at once, one takes it, the other finds it unknown.
    const read = this.props.modules.approvals.read(id);
    if (!read.ok) return read;
    const { request, token } = read;
    this.props.modules.approvals.take(id);
    this.props.logger.info('module.approved', {
      agent: request.agent,
      channel: request.channel,
      module: request.module,
      tool: request.tool,
      approval: id,
      sha256: request.sha256,
    });
    const record = this.records.get(token);
    const inFlight = new AbortController();
    return {
      ok: true,
      request,
      perform: async () => {
        if (record === undefined) return { ok: false, reason: 'module_unavailable' };
        const granted = record.modules.tools.get(`${request.module}__${request.tool}`);
        if (granted === undefined)
          throw new Error(
            `approval ${id} names ${request.module}/${request.tool}, which ${request.agent} is not granted`,
          );
        // Exactly the arguments shown: the request's RFC 8785 string, parsed (R12 (c)). No model is asked anything.
        const args = JSON.parse(request.arguments) as Record<string, unknown>;
        this.approvedInFlight.set(inFlight, {
          agent: request.agent,
          channel: request.channel,
          module: request.module,
          tool: request.tool,
          approval: id,
        });
        const call = this.performModuleCall(record, granted, args, request.conversation, {
          consequential: true,
          approval: id,
          abandon: inFlight.signal,
        });
        this.approvedCalls.add(call);
        try {
          const result = await call;
          return result.ok ? { ok: true, result: result.result } : { ok: false, reason: result.reason };
        } finally {
          this.approvedInFlight.delete(inFlight);
          this.approvedCalls.delete(call);
        }
      },
      deliver: (outcome) => {
        const why = (reason: 'unknown_handle' | 'pending_full', detail: string) => {
          const said = outcome.ok ? 'ok' : `failed (${outcome.reason})`;
          this.props.logger.warn('module.approval_undelivered', {
            agent: request.agent,
            channel: request.channel,
            module: request.module,
            tool: request.tool,
            approval: id,
            sha256: request.sha256,
            outcome: outcome.ok ? 'ok' : outcome.reason,
            reason: reason === 'unknown_handle' ? 'agent_gone' : 'pending_full',
          });
          return {
            ok: false as const,
            reason,
            detail: `${request.agent} could not be given the result of approval ${id} (${detail}); the call's outcome: ${said}`,
          };
        };
        const live = this.records.get(token);
        if (live === undefined || live.handle === undefined || this.closing)
          return why('unknown_handle', 'it has left');
        const outcomeText = outcome.ok ? 'ok' : `failed (${outcome.reason})`;
        const text = `asha made the approved call ${request.module}/${request.tool} (approval ${id}): ${outcomeText}`;
        try {
          const message = live.channel.postApproved({
            to: live.handle,
            user: request.user,
            text,
            approved: {
              approval: id,
              module: request.module,
              tool: request.tool,
              arguments: request.arguments,
              outcome,
            },
          });
          return { ok: true, message, channel: live.channel };
        } catch (error) {
          if (error instanceof UnknownHandle) return why('unknown_handle', 'it has left');
          // The refusal's own detail: its counts, its cause and what clears it (persisted-pending-over-bound).
          if (error instanceof PendingFull) return why('pending_full', error.message);
          throw error;
        }
      },
    };
  }

  /**
   * The stop's last wait for approved calls (R12 (e)): called after the reclaim, whose removal of their containers
   * ends each `unknown_outcome` unless its answer came first, so each is audited before the daemon exits. Bounded by
   * `ms`; a call still unsettled then is logged at error, its audit line missing.
   */
  async approvedSettled(ms: number): Promise<void> {
    const unsettled = await settledWithin([...this.approvedCalls], ms, realSetTimer);
    if (unsettled > 0)
      this.props.logger.error('module.audit_unsettled', {
        calls: unsettled,
        error: new Error(
          `${String(unsettled)} approved call(s) had not ended ${String(ms)} ms after the reclaim: their outcome is not audited`,
        ),
      });
  }

  /** The secrets `module` declares that the store does not hold ([] for an unknown module, which declares none). */
  private async missingSecrets(module: string): Promise<readonly string[]> {
    const declared = this.props.modules.installed.get(module)?.manifest.secrets ?? [];
    if (declared.length === 0) return [];
    const stored = await this.props.modules.secrets.names(module);
    return declared.filter((name) => !stored.includes(name));
  }

  /**
   * Whether an agent on `channel` was launched with `module` off, as not set up (docs/plans/chat.md, "Capabilities"):
   * such a team gets the module only when it starts again.
   */
  launchedWithout(channel: string, module: string): boolean {
    return [...this.records.values()].some((r) => r.channel.name === channel && r.modules.off.includes(module));
  }

  /**
   * One call of a module's tool for an application's setup page (docs/plans/chat.md, "Capabilities"): the owner's
   * "Test the key", made as an agent's call is, through the module's own container and egress proxy on a channel of its
   * own, `module-setup`, so the key just stored is the one read; metered as every call is, on the conversation
   * `module-setup`, a credit reserved before and settled to what the module reports after. Never throws for a module
   * that cannot be made ready: that is the outcome's `module_unavailable`, with the host's words.
   */
  async moduleSetupCall(module: string, tool: string, args: Readonly<Record<string, unknown>>): Promise<CallOutcome> {
    const installed = this.props.modules.installed.get(module);
    const declared =
      installed?.manifest.kind === 'ToolModule' ? installed.manifest.tools.find((t) => t.name === tool) : undefined;
    if (installed === undefined || declared === undefined)
      return { ok: false, reason: 'module_unavailable', detail: `module ${module} has no tool ${tool}` };
    const { manifest } = installed;
    const perCall =
      manifest.cost.model === 'metered' && manifest.kind === 'ToolModule' ? manifest.cost.perCall : undefined;
    const fields: CallFields = { agent: MODULE_SETUP, channel: MODULE_SETUP, module, tool };
    const reserved =
      perCall === undefined
        ? undefined
        : await this.props.modules.meter.reserve(module, MODULE_SETUP, perCall.units * perCall.unitUsd);
    if (reserved !== undefined && !reserved.ok)
      return {
        ok: false,
        reason: reserved.reason,
        detail: reservedRefusal(reserved, module),
      };
    const reservation = reserved?.reservation;
    const { host } = this.props.modules;
    try {
      await host.acquire(module, MODULE_SETUP);
    } catch (error) {
      // Nothing was sent to the vendor: the reservation is settled to nothing.
      if (reservation !== undefined) await this.props.modules.meter.settle(reservation, 0);
      if (!(error instanceof ModuleUnavailable)) throw error;
      this.props.logger.warn('module.setup_unavailable', { module, error });
      return { ok: false, reason: 'module_unavailable', detail: error.message.slice(0, 500) };
    }
    try {
      const outcome = await host.call({
        agent: MODULE_SETUP,
        module,
        channel: MODULE_SETUP,
        tool,
        arguments: args,
        timeoutMs: declared.timeoutMs,
        consequential: false,
        abandon: new AbortController().signal,
      });
      if (perCall !== undefined)
        await settleCall(
          { meter: this.props.modules.meter, logger: this.props.logger },
          reservation,
          fields,
          reportedUnits(outcome, perCall.unitUsd),
        );
      return outcome;
    } finally {
      await host.release(module, MODULE_SETUP);
    }
  }

  /** `POST /v1/modules/enable` (R18b, R36): a metered module's caps, checked against its approved cap. */
  async enableModule(
    id: string,
    caps: Caps,
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: EnableRefusal; readonly detail: string }> {
    const refusal = enableRefusal(this.props.modules.installed.get(id)?.manifest, caps);
    if (refusal !== undefined) return { ok: false, ...refusal };
    await this.props.modules.meter.enable(id, caps);
    this.props.logger.info('module.enabled', { module: id, caps });
    return { ok: true };
  }

  /** --status's spend lines (R21): each enabled metered module's day and month. */
  spend(): {
    readonly module: string;
    readonly day: number;
    readonly dayCap: number;
    readonly month: number;
    readonly monthCap: number;
  }[] {
    return [...this.props.modules.installed.keys()].flatMap((module) => {
      const s = this.props.modules.meter.status(module);
      return s === undefined ? [] : [{ module, ...s }];
    });
  }

  /** The notes service, or a defect: every daemon is built with one (compose.ts). */
  private notesService(): TeamNotesService {
    const notes = this.props.notes;
    if (notes === undefined) throw new Error('this supervisor was built without team notes');
    return notes;
  }

  /** The caller of a notes route, from its record alone (docs/plans/archive/team-notes.md R4, R5): never from the body. */
  private notesCaller(record: AgentRecord): NotesCaller {
    const handle = present(record.handle, "the agent's handle");
    return {
      handle,
      team: record.team,
      teamMember: record.launch.teamMember === true,
      member: record.launch.name,
      notes: record.launch.notes,
      channel: record.channel.name,
      held: record.channel.heldConversations(handle),
      askerOf: (conversation) => record.channel.askerOf(conversation),
    };
  }

  /** `POST /agent/v1/notes/read` (team-notes R6): the caller's team's notes, or a refusal. */
  notesRead(token: string, body: unknown): Promise<NotesAnswer<NotesReadResponse>> {
    const record = this.requireOnline(token);
    return this.notesService().read(this.notesCaller(record), body);
  }

  /** `POST /agent/v1/notes/write` (team-notes R6, R7): one note written as the caller, or a refusal. */
  notesWrite(token: string, body: unknown): Promise<NotesAnswer<NotesWriteResponse>> {
    const record = this.requireOnline(token);
    return this.notesService().write(this.notesCaller(record), body);
  }

  /** `GET /v1/notes` (team-notes R17): a team's notes, its query checked by the caller. */
  notesList(query: NotesListQuery): Promise<NotesListResponse> {
    return this.notesService().list(query);
  }

  /** The caller's channel's blackboard entries after `since` (docs/plans/archive/agent-tools.md R10). */
  blackboardRead(token: string, since: number): BlackboardReadResponse {
    const record = this.requireOnline(token);
    return this.blackboardOf(record.channel).read(since);
  }

  /** Appends to the caller's channel's blackboard, as the caller: the author is the token's handle, never the body's. */
  blackboardPost(token: string, text: string): BlackboardPostResult {
    const record = this.requireOnline(token);
    const posted = this.blackboardOf(record.channel).post(present(record.handle, "the agent's handle"), text);
    // A persisted board's bound lasts until reset: said once per channel per run (R14).
    if (!posted.ok && posted.reason === 'blackboard_full') this.persistedChannels.get(record.channel)?.boardFull();
    return posted;
  }

  /**
   * A channel's board as the control API reads it (docs/plans/archive/patterns-phase-4.md R1, R3): the same read as an agent's,
   * of the board the channel holds now — a resumed one included — and, for a channel with no board, an empty answer
   * without making one (a read never creates state).
   */
  channelBlackboard(channel: Channel, since: number): BlackboardReadResponse {
    return this.blackboards.get(channel)?.read(since) ?? { entries: [], more: false };
  }

  private blackboardOf(channel: Channel): Blackboard {
    let board = this.blackboards.get(channel);
    if (board === undefined) {
      board = new Blackboard({ channel: channel.name, clock: this.props.clock, logger: this.props.logger });
      this.blackboards.set(channel, board);
    }
    return board;
  }

  /** An agent's embedding call, through its recipe's embedding model. */
  async embed(token: string, body: unknown, parent: TraceParent): Promise<EmbedResponse> {
    const record = this.requireOnline(token);
    this.requireDeliveredTrace(record, parent);
    const request = parseEmbedRequest(body);
    const embedding = record.embedding;
    if (embedding === null) throw new AgentRequestInvalid(`recipe "${record.recipe.id}" names no embeddingModel`);
    const started = Date.now();
    const conversation = record.conversations.get(parent.traceId);
    if (conversation === undefined)
      throw new Error(
        `trace ${parent.traceId} is delivered to ${present(record.handle, "the agent's handle")} but maps to no conversation`,
      );
    const response = await this.modelCall(
      record,
      'asha.embed',
      parent,
      () =>
        embedding.kind === 'local'
          ? this.onLeased(
              embedding,
              { abandon: record.exited.signal },
              ({ endpoint }, waitedMs) =>
                embeddings({
                  fetch: this.props.fetch,
                  endpoint,
                  entry: embedding.entry,
                  request,
                  // Its bound counts from the call's start: the wait for its model's server comes off it (R2).
                  timeoutMs: Math.max(1, this.props.chatTimeoutMs - waitedMs),
                  abandon: record.exited.signal,
                }),
              (reason, detail): EmbedResponse => ({ ok: false, reason, detail }),
            )
          : providerEmbed(this.providerProps(record, embedding.ref, conversation, record.exited.signal), request),
      (r) => r,
    );
    const fields = {
      handle: record.handle,
      channel: record.channel.name,
      model: embedding.kind === 'local' ? embedding.entry.id : `${embedding.ref.module}/${embedding.ref.model.name}`,
      texts: request.texts.length,
      ms: Date.now() - started,
    };
    if (response.ok) {
      this.props.logger.info('model.embed', fields);
    } else if (record.exited.signal.aborted) {
      this.props.logger.warn('model.call_abandoned', { ...fields, call: 'embed', detail: response.detail });
    } else {
      this.props.logger.error('model.embed_failed', {
        ...fields,
        reason: response.reason,
        error: new Error(`${response.reason}: ${response.detail}`),
      });
    }
    return response;
  }

  /**
   * R2a: a model call belongs to a conversation delivered to the calling agent. Checked first, before the
   * body or the recipe, so a call outside the agent's conversations is refused for that, whatever else it is.
   */
  private requireDeliveredTrace(record: AgentRecord, parent: TraceParent): void {
    if (!record.traces.has(parent.traceId)) {
      throw new AgentRequestInvalid(
        `traceparent names trace ${parent.traceId}, which is no conversation delivered to ${present(record.handle, "the agent's handle")}`,
      );
    }
  }

  /**
   * `call` on a local model's endpoint, leased for the call's whole duration, so an idle unload never stops the model
   * under it, and a model unloaded since the launch is started again here (docs/plans/archive/idle-shutdown.md R1, R2). The
   * wait for the lease is part of the call's first-chunk bound, CHAT_QUEUE_BOUND_MS or the entry's own
   * firstChunkBoundMs (docs/plans/archive/model-builds.md R25): `call` is given how long it waited. A wait past that bound, or cut short by the agent's exit or its request closing, ends the call as `ended`
   * makes it, and so does a model that cannot be started again: data, not a throw. A lease that comes after its call
   * has given up is released at once, and a start that fails after it is logged, `model.start_failed`.
   */
  private async onLeased<T>(
    model: { readonly entry: ServedEntry; readonly cached: CachedModel },
    stops: { readonly abandon: AbortSignal; readonly requestClosed?: AbortSignal },
    call: (lease: ModelLease, waitedMs: number) => Promise<T>,
    ended: (reason: ModelFailureReason, detail: string) => T,
    /** How the lease may start its model: a remote caller's never evicts (cloud-connect-inference R40). */
    options?: LeaseOptions,
  ): Promise<T> {
    const started = Date.now();
    const leasing =
      options === undefined
        ? this.props.modelServer.lease(model.entry, model.cached)
        : this.props.modelServer.lease(model.entry, model.cached, options);
    let lease: ModelLease;
    try {
      // A chat entry's own first-chunk bound, in place of the gateway's (docs/plans/archive/model-builds.md R25).
      const boundMs =
        (model.entry.kind === 'chat' ? model.entry.serve.firstChunkBoundMs : undefined) ?? CHAT_QUEUE_BOUND_MS;
      const first = await leaseWithin(leasing, stops, boundMs);
      if (!('endpoint' in first)) {
        leasing.then(
          (late) => {
            late.release();
          },
          (error: unknown) => {
            this.props.logger.error('model.start_failed', { model: model.entry.id, error });
          },
        );
        return ended(first.reason, first.detail);
      }
      lease = first;
    } catch (error) {
      // R10: a start the scheduler refused is the memory's, R7's detail whole; any other failed start the server's.
      if (error instanceof ModelServerRefused) return ended('insufficient_resources', error.detail);
      if (error instanceof ModelServerFailed) return ended('unavailable', error.message);
      throw error;
    }
    try {
      return await call(lease, Date.now() - started);
    } finally {
      lease.release();
    }
  }

  /**
   * One model call through the gateway, as an asha.chat or asha.embed span:
   * refused before the model is called when the agent's span is not in a
   * conversation delivered to it (R2a); held in flight until the gateway
   * answers; ended with the answer's outcome.
   */

  private async modelCall<T>(
    record: AgentRecord,
    name: 'asha.chat' | 'asha.embed',
    parent: TraceParent,
    /** The call, given its span: a chat's `call` id is the span's (model-streaming R4). */
    call: (span: OpenSpan) => Promise<T>,
    /** What the agent receives from the call's result: its outcome ends the span. */
    responseOf: (result: T) => ChatResponse | EmbedResponse,
  ): Promise<T> {
    this.requireDeliveredTrace(record, parent);
    const span = this.props.tracer.start({
      name,
      traceId: parent.traceId,
      parentSpanId: parent.spanId,
      channel: record.channel.name,
      handle: present(record.handle, "the agent's handle"),
    });
    this.inFlight.add(span);
    try {
      const result = await call(span);
      const response = responseOf(result);
      span.end(response.ok ? { status: 'ok' } : { status: 'error', reason: traceReasonOf(response.reason) });
      return result;
    } catch (error) {
      // The gateway returns every expected failure as data; a throw is a harness defect (logged as
      // http.handler_failed by the server). The span still ends, saying no usable response came.
      span.end({ status: 'error', reason: 'bad_response' });
      throw error;
    } finally {
      this.inFlight.delete(span);
      if (this.inFlight.size === 0) for (const wake of this.idleWaiters.splice(0)) wake();
    }
  }

  /**
   * `restartAfter`'s one attempt: closing or over intensity ends the restart (`done: true`); otherwise started
   * again, its container rejoining the suspended member — online, `agent.restarted` and the channel re-sends what
   * the member held (`done: true`); failed, the next exit its failure stands for (`done: false`, to try again).
   */
  private async restartOnce(
    record: AgentRecord,
    channel: Channel,
    handle: string,
    policy: RestartPolicy,
    history: { begun: number[]; attempts: number },
    quiet: OnlineSink,
    exit: { readonly code: number | null; readonly at: number },
  ): Promise<
    | { readonly done: true; readonly agent?: OnlineAgent }
    | { readonly done: false; readonly exit: { readonly code: number | null; readonly at: number } }
  > {
    // The daemon stopping ends the restart: its suspended member goes with it (R14); so does its channel's stop.
    if (this.closing || this.channelStopDeadlines.has(channel.name)) {
      channel.leave(handle, this.closing ? 'the daemon is stopping' : `channel ${channel.name} is stopping`);
      return { done: true };
    }
    const recent = history.begun.filter((t) => exit.at - t < policy.withinMs);
    const resends = channel.mostResent(handle);
    if (recent.length >= policy.max || resends >= policy.max) {
      // Which limit it is: the restarts within the window, or else the held message's re-sends (the code review's round 3).
      this.restartLimit(channel, handle, recent.length, policy.withinMs, recent.length >= policy.max ? null : resends);
      return { done: true };
    }
    history.begun.push(exit.at);
    history.attempts += 1;
    const attempt = history.attempts;
    // Which of the restarts its policy allows in the window this is — counted as the limit counts them.
    const nth = recent.length + 1;
    channel.suspend(handle);
    // The chat says the supervisor is at work, the agent still down (docs/plans/archive/demo-scene-refresh.md R16).
    channel.failed(handle, restartingStatus(nth, policy.max, policy.withinMs));
    this.props.logger.warn('agent.restarting', {
      handle,
      attempt,
      max: policy.max,
      withinMs: policy.withinMs,
      code: exit.code,
    });
    let agent: OnlineAgent;
    try {
      agent = await this.start(record.launch, channel, quiet, handle);
    } catch (error) {
      return { done: false, exit: this.restartFailure(error, channel, { handle, attempt, nth }, exit) };
    }
    this.props.logger.info('agent.restarted', { handle, attempt, ms: Date.now() - exit.at });
    const resent = channel.resume(handle, attempt);
    if (resent > 0) channel.post({ from: handle, kind: 'status', text: resentStatus(resent) });
    return { done: true, agent };
  }

  /**
   * `restartOnce`'s failed attempt: the stop ended it (AgentStartFailed: "the daemon is stopping", or its container
   * stopped) — the stop's own, said by the stop, and the same exit tried again, which the loop's own top then ends.
   * Anything else is said here (`agent.restart_failed`), stopping or not, and the next exit it stands for: its code,
   * when the restart's container exited by itself; null when it was killed for its timeout.
   */
  private restartFailure(
    error: unknown,
    channel: Channel,
    which: { readonly handle: string; readonly attempt: number; readonly nth: number },
    exit: { readonly code: number | null; readonly at: number },
  ): { readonly code: number | null; readonly at: number } {
    const { handle, attempt, nth } = which;
    if ((this.isClosing() || this.channelStopDeadlines.has(channel.name)) && error instanceof AgentStartFailed)
      return exit;
    const detail = error instanceof Error ? error.message : String(error);
    if (!(error instanceof AgentStartFailed && /before coming online|container failed/.test(detail))) {
      this.props.logger.error('agent.restart_failed', {
        handle,
        attempt,
        reason: error instanceof AgentStartFailed ? detail.slice(detail.indexOf(': ') + 2) : classify(error),
        error,
      });
    }
    const { why, code } = restartFailureKind(error);
    // Said in the chat, the agent still down (R16), by what kept it from coming online.
    channel.failed(handle, restartFailedStatus(nth, why));
    return { code, at: Date.now() };
  }

  /**
   * An online agent whose recipe names `restart` exited on its own (patterns-phase-3 R12, R13): restarted under its
   * handle unless its intensity is spent — `max` restarts begun in the last `withinMs` ms (one begun exactly `withinMs`
   * ago no longer counts), or a delivery it holds already re-sent `max` times — or the daemon is stopping. Each attempt
   * logs `agent.restarting` and starts the same recipe again, its container rejoining the suspended member; online, it
   * logs `agent.restarted` and the channel re-sends what the member held. A restart that exits before it is online (its
   * own exit logged `agent.exited_unexpectedly`) or is not online within the recipe's startupTimeoutMs
   * (`agent.restart_failed`, its container killed) counts as the agent's next exit. A background job: its failure is
   * logged, never thrown into `gone`.
   */
  private restartAfter(record: AgentRecord, code: number, exitAt: number): void {
    const handle = present(record.handle, "the agent's handle");
    const channel = record.channel;
    const policy = present(record.recipe.restart, "a restartable agent's restart policy");
    const key = `${channel.name} ${handle}`;
    const history = this.restartHistory.get(key) ?? { begun: [], attempts: 0 };
    this.restartHistory.set(key, history);
    const quiet: OnlineSink = { phase: () => undefined, announced: () => undefined, resent: () => undefined };
    // Its models are held for the whole restart, waits between attempts included (portal-demo-stop R3).
    const models = localModels(record.launch);
    for (const m of models) count(this.modelHolds, m, 1);
    // ensureOnline waits on this while the restart is going on (the s1 review's R1-DESIGN-007).
    const recipeKey = `${channel.name}|${record.recipe.id}`;
    let settleRestart: ((agent: OnlineAgent) => void) | undefined;
    let failRestart: ((error: unknown) => void) | undefined;
    const settled = new Promise<OnlineAgent>((resolve, reject) => {
      settleRestart = resolve;
      failRestart = reject;
    });
    // Most restarts end with no recipe= waiter at all — a limit or a stop is no defect — so the deferred promise's
    // rejection is caught here once; ensureOnline's awaited copy carries the failure to whoever waits.
    settled.catch(() => undefined);
    this.restarting.set(recipeKey, { promise: settled });
    const job = (async () => {
      let exit: { readonly code: number | null; readonly at: number } = { code, at: exitAt };
      for (;;) {
        const outcome = await this.restartOnce(record, channel, handle, policy, history, quiet, exit);
        if (outcome.done) {
          // Settled with the agent when the restart brought it online; without, when the stop or the limit
          // ended it — the promise's rejection then tells ensureOnline's waiter why (the limit's reason).
          if (outcome.agent !== undefined) settleRestart?.(outcome.agent);
          else failRestart?.(new Error(`${handle} is not coming back: its restart ended without an agent`));
          return;
        }
        exit = outcome.exit;
      }
    })()
      .catch((error: unknown) => {
        // A defect in the restart itself: said, and the member taken off, so no conversation waits on it for ever.
        this.props.logger.error('agent.restart_failed', {
          handle,
          attempt: history.attempts,
          reason: 'internal',
          error,
        });
        channel.leave(handle, 'its restart failed');
        failRestart?.(error);
      })
      .finally(() => {
        this.restarting.delete(recipeKey);
      });
    this.restartJobs.set(job, channel.name);
    void job.finally(() => {
      this.restartJobs.delete(job);
      for (const m of models) count(this.modelHolds, m, -1);
    });
  }

  /** Settles once every restart going on now has ended (R14): stopAll waits for them, after its stops. */
  restartsSettled(): Promise<void> {
    return Promise.all([...this.restartJobs.keys()]).then(() => undefined);
  }

  /**
   * The restart limit (R13): `agent.restart_limit` at error, every conversation in which the agent held a delivery ended
   * `restart_limit`, then its member taken off the channel.
   */
  /**
   * An agent down once more than its restart policy allows (R12, R16): logged, said in the chat, its held conversations
   * ended and the agent taken off. `resent` is null when the window's restarts are the limit, and otherwise how many
   * times the message it held was sent again, the limit that was reached.
   */
  private restartLimit(
    channel: Channel,
    handle: string,
    restarts: number,
    withinMs: number,
    resent: number | null,
  ): void {
    const within = `${String(Math.round(withinMs / 1_000))} s`;
    this.props.logger.error('agent.restart_limit', {
      handle,
      restarts,
      withinMs,
      resent,
      error: new Error(
        resent === null
          ? `${handle} exited again after ${String(restarts)} restart(s) within ${String(withinMs)} ms: not restarted`
          : `${handle} exited again holding a message sent again ${String(resent)} time(s): not restarted`,
      ),
    });
    const detail =
      resent === null
        ? `${handle} exited ${String(restarts + 1)} times within ${within}; not restarted`
        : `${handle} exited again, its held message sent again ${String(resent)} times; not restarted`;
    // Said in the chat before it is taken off (R16), naming the limit reached.
    channel.failed(handle, resent === null ? restartLimitStatus(restarts, withinMs) : restartResentLimitStatus(resent));
    for (const conversation of channel.heldConversations(handle)) channel.end(conversation, 'restart_limit', detail);
    channel.leave(handle, 'restart limit reached');
  }

  /** Stops the agent with this handle on this channel (a delivery-timeout offender): killed, with no grace, since it is the work it would drain that overran. */
  async stopHandle(channel: string, handle: string, reason: string): Promise<void> {
    const record = [...this.records.values()].find((r) => r.channel.name === channel && r.handle === handle);
    if (record) await this.stopRecord(record, reason, 'kill');
  }

  /**
   * Stops every agent, each given its grace to finish the work it has started, and launches nothing more; a
   * persisted agent is released no delivery from now on, its ack awaited without a signal, checkpointed, then
   * drained with the grace left to the stop's container deadline — at least STATE_STOP_MIN_GRACE_MS — or killed
   * with no ack (agent-persistence R10). A persisted channel's final checkpoint starts once each of its persisted
   * agents is checkpointed or given up and its other agents have exited, or at the stop's deadline. `deadlines`: the
   * full stop's from now by default; persistent-macos R20's bounded stop passes its own. Resolves once every
   * container is gone and no model call is in flight: a call whose agent has exited is abandoned
   * (`model.call_abandoned`), every other chat is bounded by the gateway's queue and idle bounds, and every
   * embedding by `chatTimeoutMs`; and once no prompt-store request (storePromptOnce) is, each abandoned as the stop
   * begins.
   */
  async stopAll(reason: string, deadlines: StopDeadlines = fullStopDeadlines(Date.now())): Promise<void> {
    this.closing = true;
    // extension-modules R34: nothing released one by one from here (the reclaim removes every module object); the
    // approvals' expiry timers cleared; an approved call in flight abandoned (R12 (e)).
    this.props.modules.host.stop();
    this.props.modules.approvals.stop();
    for (const [call, fields] of this.approvedInFlight) {
      this.props.logger.error('module.failed', {
        ...fields,
        reason: 'abandoned',
        error: new Error(
          'the daemon is stopping: an approved call in flight is abandoned; its audit records its outcome, or unknown_outcome',
        ),
      });
      call.abort();
    }
    // Uploads and returns in flight end now, and no expiry's rollback runs: the channels' final checkpoints take the
    // spaces' locks at once (agent-files R3a), and the reclaim removes the volumes.
    this.props.files.stop();
    this.storesAbandoned.abort();
    this.remoteAbandoned.abort();
    this.engineBuildsAbandoned.abort(new Error('the daemon is stopping'));
    this.launchesAbandoned.abort(new Error('the daemon is stopping'));
    this.stopDeadlines = deadlines;
    const records = [...this.records.values()];
    // No delivery is released to a persisted agent from here on (R10).
    for (const record of records)
      if (record.persisted !== undefined && record.handle !== undefined) record.channel.freeze(record.handle);
    const stops = records.map((r) => this.stopRecord(r, reason, 'drain'));
    // A channel stopping on its own takes its own final checkpoint (portal-demo-stop R2): waited for, never run twice. Its
    // failure is its own stop's, logged there as agent.channel_stop_failed.
    const channelStops = [...this.channelStops.values()].map((run) =>
      run.done.then(
        () => undefined,
        () => undefined,
      ),
    );
    const finals = [...this.persistedChannels]
      .filter(([channel]) => !this.channelStopDeadlines.has(channel.name))
      .map(async ([channel, persisted]) => {
        const mine = records.filter((r) => r.channel === channel);
        // Every stop above began in this same turn, and stopRecord sets stopCheckpointed as a stop begins: its absence
        // would be a broken invariant, which fails here rather than reading as already settled (PRINCIPLES §9).
        const ready = Promise.all(mine.map(finalWaitFor));
        const latest = sleepUntil(deadlines.channelStartBy);
        await Promise.race([ready, latest.done]);
        latest.cancel();
        await persisted.final(deadlines);
      });
    await Promise.all([...stops, ...finals, ...channelStops]);
    // A restart begun before the stop ends now (R14): its start refuses to begin once the daemon is closing, or its
    // container was among the records stopped above; its suspended member is removed either way.
    await this.restartsSettled();
    // A launch still staging its image has no record, so none of the stops above reached it: it has been told to give up
    // (launchesAbandoned) and is waited for here, at its next step, so that nothing of it is written once this resolves
    // (leftover 17). Its model's download and its image's build write nowhere under the home, and are not waited for.
    await Promise.all(this.stagings);
    // A container whose exit was never seen (agent.stop_failed) is treated as gone: its calls are abandoned too.
    for (const record of this.records.values()) record.exited.abort();
    if (this.inFlight.size > 0) await new Promise<void>((resolve) => this.idleWaiters.push(resolve));
    // The prompt-store requests, abandoned above, have ended before the model servers stop.
    await Promise.all(this.stores);
  }

  /** The handles of the agents on a channel, a launching one by its member's or recipe's name (portal-demo-stop R1). */
  agentsOn(channel: string): string[] {
    return [...this.records.values()]
      .filter((r) => r.channel.name === channel)
      .map((r) => r.handle ?? r.baseName ?? r.recipe.id);
  }

  /**
   * Whether the channel has anything to stop (docs/plans/archive/portal-demo-stop.md R1): an agent on it, starting, online or
   * stopping; a launch onto it in progress, solo or a team's, from its entry; or a team's persistence published there,
   * which a stop finalises — the channel a reset is refused for as online (agent-persistence R5).
   */
  hasAgentsOn(channel: string): boolean {
    return (
      [...this.launchJobs.values()].includes(channel) ||
      [...this.records.values()].some((r) => r.channel.name === channel) ||
      [...this.persistedChannels.keys()].some((c) => c.name === channel)
    );
  }

  /**
   * Whether `channel` has a running persisted channel that saves its file space (agent-files R15): a live delete on it is
   * recorded in the saved state (docs/plans/archive/files-delete-rename.md R17; the short review of 2026-12-06, CR-M2), as one
   * on a channel whose promoted generation saved files is with none running (`SavedDownloads.recordLive`, D-M1).
   */
  persistsFiles(channel: string): boolean {
    const persisted = [...this.persistedChannels].find(([each]) => each.name === channel)?.[1];
    return persisted?.assets.includes('files') === true;
  }

  /**
   * A checkpoint asked of the channel's running persisted channel, after a returned file was deleted from its space
   * (docs/plans/archive/files-delete-rename.md R18), so the next whole save holds none of its bytes: false when the channel has
   * none running, and nothing is asked.
   */
  checkpointChannel(channel: string): boolean {
    const persisted = [...this.persistedChannels].find(([each]) => each.name === channel)?.[1];
    persisted?.request();
    return persisted !== undefined;
  }

  /**
   * Whether the agents have work, for the daemon's last-activity time (docs/plans/archive/idle-shutdown.md R3 as amended
   * 2026-12-05: never a stop): an agent in any phase —
   * launching, online, stopping — a launch or restart in progress, a channel's stop, an approved module call being
   * made, or a persisted identity in use or being erased.
   */
  busy(): boolean {
    return (
      this.records.size > 0 ||
      this.launching.size > 0 ||
      this.launchJobs.size > 0 ||
      this.restartJobs.size > 0 ||
      this.channelStops.size > 0 ||
      this.approvedCalls.size > 0 ||
      this.inUse.size > 0
    );
  }

  /**
   * Every local model an agent needs (portal-demo-stop R3): each record's, whether launching, online or stopping, and
   * each launch's or restart's in progress, by catalogue id.
   */
  modelsInUse(): ReadonlySet<string> {
    const used = new Set(this.modelHolds.keys());
    for (const r of this.records.values()) {
      if (r.chatModel.kind === 'local') used.add(r.chatModel.entry.id);
      if (r.embedding?.kind === 'local') used.add(r.embedding.entry.id);
    }
    return used;
  }

  /**
   * Stops every agent on one channel and leaves the rest of the daemon running (portal-demo-stop R2). The channel is
   * marked stopping first, so nothing launches or restarts onto it. Then:
   * - its agents' pending approvals are dropped, another channel's kept; its approved call in flight ends when its module
   *   is stopped with its last agent;
   * - each agent is drained as stopAll drains it, to stopAll's deadlines from now: a persisted agent's ack awaited,
   *   then its checkpoint, every container within its grace (AGENT_STOP_GRACE_MS; a persisted one's
   *   STATE_FULL_GRACE_MS); `stopped` told each handle as it is gone;
   * - the channel's final checkpoint, once its persisted agents are checkpointed and its others gone;
   * - its restarts ended, and its file space removed.
   * A second stop of the same channel joins the first. Logged `agent.channel_stopped`; a failure — a stop refused because
   * the daemon is stopping among them — is logged `agent.channel_stop_failed` and thrown as ChannelStopFailed. Resolves
   * with the handles stopped.
   */
  stopChannel(name: string, source: 'portal' | 'cli', stopped: (handle: string) => void): Promise<readonly string[]> {
    const running = this.channelStops.get(name);
    if (running !== undefined) {
      // A caller that joins hears the handles already stopped, then the rest as they go.
      for (const handle of running.told) stopped(handle);
      running.listeners.add(stopped);
      return running.done;
    }
    if (this.closing) {
      // A failure as any channel stop's, logged where it happens (PRINCIPLES §11; the cleanup review's R2-SEM-045): the
      // route's 503 check passed before the daemon's stop began, and that stop covers this channel.
      const error = new Error('the daemon is stopping');
      this.props.logger.error('agent.channel_stop_failed', {
        channel: name,
        handles: this.agentsOn(name),
        source,
        error,
      });
      return Promise.reject(new ChannelStopFailed(name, error.message, { cause: error }));
    }
    const told: string[] = [];
    const listeners = new Set([stopped]);
    const tell = (handle: string): void => {
      told.push(handle);
      for (const listener of listeners) listener(handle);
    };
    const done = this.runChannelStop(name, source, tell).finally(() => this.channelStops.delete(name));
    this.channelStops.set(name, { done, told, listeners });
    return done;
  }

  private async runChannelStop(
    name: string,
    source: 'portal' | 'cli',
    stopped: (handle: string) => void,
  ): Promise<readonly string[]> {
    const started = Date.now();
    const deadlines = fullStopDeadlines(started);
    this.channelStopDeadlines.set(name, deadlines);
    // From here no launch begins on the channel, and one in progress starts no container (start): each is awaited below.
    const launches = [...this.launchJobs].filter(([, channel]) => channel === name).map(([job]) => job);
    const records = [...this.records.values()].filter((r) => r.channel.name === name);
    const handleOf = (r: AgentRecord): string => r.handle ?? r.baseName ?? r.recipe.id;
    const handles = records.map(handleOf);
    try {
      // Its pending approvals go now. An approved call in flight ends when the channel's module is stopped with its last
      // agent (the host's teardown: module.failed abandoned, the outcome unknown_outcome), as when its agents leave.
      this.props.modules.approvals.dropFor(new Set(records.map((r) => r.token)));
      // No delivery is released to a persisted agent from here on (agent-persistence R10): its stop below freezes it as it
      // begins, in this same turn.
      // An agent still listed once its stop returns was not seen to exit (agent.stop_failed): its calls are abandoned,
      // as stopAll treats one, and the channel's stop fails naming it, its file space left for the reclaim.
      const unstopped: string[] = [];
      const stops = records.map(async (r) => {
        await this.stopRecord(r, `channel ${name} stopping`, 'drain', deadlines);
        if (this.records.has(r.token)) {
          unstopped.push(handleOf(r));
          r.exited.abort();
          return;
        }
        stopped(handleOf(r));
      });
      const persisted = [...this.persistedChannels].find(([channel]) => channel.name === name);
      const final =
        persisted === undefined
          ? Promise.resolve()
          : (async () => {
              const [channel, persistence] = persisted;
              // As stopAll's finals above: every stop began in this same turn (PRINCIPLES §9).
              const ready = Promise.all(records.map(finalWaitFor));
              const latest = sleepUntil(deadlines.channelStartBy);
              await Promise.race([ready, latest.done]);
              latest.cancel();
              await persistence.final(deadlines);
              this.persistedChannels.delete(channel);
            })();
      await Promise.all([...stops, final]);
      // An agent not seen to exit fails the stop below — but the channel's restarts and launches in flight are
      // awaited on this path too (the s1 review's R1-DESIGN-013): the deadline's removal in finally must not land
      // while one is still deciding, or its next check passes and it starts onto the stopped channel. Refused at
      // each of start's closing checks, each await is bounded.
      const waited = await Promise.allSettled([
        ...[...this.restartJobs].filter(([, channel]) => channel === name).map(([job]) => job.catch(() => undefined)),
        ...launches.map((job) => job.catch(() => undefined)),
      ]);
      if (unstopped.length > 0)
        throw new Error(
          `${unstopped.toSorted(byCodeUnit).join(', ')} still running after the stop` +
            (waited.some((r) => r.status === 'rejected') ? '; and a launch or restart failed during it' : ''),
        );
      for (const key of [...this.restartHistory.keys()])
        if (key.startsWith(`${name} `)) this.restartHistory.delete(key);
      this.forgetTeamOf(name);
      // Its run models go with its team (model-training-team R33), each stop seen or logged run_model.stop_failed.
      await this.props.runModels.removeChannel(name);
      // Its teams' workspace volumes go with them (coding-team R8), however each run ended: each run's install
      // stopped first, its stage containers killed and its fetch network closed.
      for (const run of this.props.workspaces?.runsOf(name) ?? []) await this.props.installs?.stop(run.run);
      await this.props.workspaces?.removeChannel(name);
      if (this.props.files.exists(name)) await this.props.files.remove(name);
      this.props.logger.info('agent.channel_stopped', { channel: name, handles, source, ms: Date.now() - started });
      return handles;
    } catch (error) {
      this.props.logger.error('agent.channel_stop_failed', { channel: name, handles, source, error });
      throw new ChannelStopFailed(name, error instanceof Error ? error.message : String(error), { cause: error });
    } finally {
      this.channelStopDeadlines.delete(name);
    }
  }

  /**
   * What a stopped channel's team gave it goes with it (helper of {@link runChannelStop}): its allowance (film-crew R32;
   * the space it sized is removed next) and the naming of its resumed member (R29a) — its resume record stays in its
   * state directory, for the relaunch.
   */
  private forgetTeamOf(name: string): void {
    this.allowances.forget((channel) => channel.name === name);
    this.resumables.forget((channel) => channel.name === name);
  }

  /** Releases the modules a record acquired, once (extension-modules R34). */
  private releaseModules(record: AgentRecord): void {
    const held = record.modulesHeld;
    if (held.length === 0) return;
    record.modulesHeld = [];
    for (const module of held) {
      void this.props.modules.host.release(module, record.channel.name).catch((error: unknown) => {
        this.props.logger.error('module.release_failed', { module, channel: record.channel.name, error });
      });
    }
  }

  /** What a provider call needs of a record (extension-modules R19). */
  private providerProps(
    record: AgentRecord,
    ref: ProviderModelRef,
    conversation: string,
    abandon: AbortSignal,
  ): ProviderCallProps {
    return {
      host: this.props.modules.host,
      meter: this.props.modules.meter,
      logger: this.props.logger,
      ref,
      agent: present(record.handle, "the agent's handle"),
      channel: record.channel.name,
      conversation,
      abandon,
      now: () => Date.now(),
    };
  }

  private online(): AgentRecord[] {
    return [...this.records.values()].filter((r) => r.announcement !== undefined);
  }

  private require(token: string): AgentRecord {
    const record = this.records.get(token);
    if (!record) throw new AgentRequestInvalid('token is not a running agent');
    return record;
  }

  private requireConnected(token: string): AgentRecord {
    const record = this.require(token);
    if (record.handle === undefined) throw new AgentRequestInvalid('connect to the channel before using it');
    return record;
  }

  private requireOnline(token: string): AgentRecord {
    const record = this.requireConnected(token);
    if (record.announcement === undefined)
      throw new AgentRequestInvalid('announce yourself with a status message first');
    return record;
  }

  /**
   * Stops an agent's container — SIGTERM, so it can finish the work it has started, then SIGKILL after the
   * runtime's grace — and waits, bounded, for it to be gone. Its exit handler takes it off the channel. One stop per
   * agent: a second stop joins the first (agent-persistence R10). A persisted agent being drained runs the persisted
   * stop: during the daemon's stop, to its deadlines; otherwise — a team's rollback — from now, with the full grace.
   */
  private stopRecord(record: AgentRecord, reason: string, mode: StopMode, deadlines?: StopDeadlines): Promise<void> {
    if (record.stopSequence !== undefined) return record.stopSequence;
    // A stop begun during the wait for a closed stream's exit ends the wait: this stop is the daemon's (R11, R14).
    clearTimeout(record.exitWait);
    record.exitWait = undefined;
    if (record.persisted !== undefined && mode === 'drain') {
      // A channel's stop passes its own deadlines, stopAll's from its start (portal-demo-stop R2); a rollback has none.
      const own = deadlines ?? this.stopDeadlines;
      record.stopSequence = this.persistedStop(record, reason, own ?? fullStopDeadlines(Date.now()), own === undefined);
      return record.stopSequence;
    }
    record.stopCheckpointed = Promise.resolve();
    record.stopSequence =
      mode === 'drain'
        ? this.stopContainer(record, reason, 'drain', AGENT_STOP_GRACE_MS / 1_000)
        : this.stopContainer(record, reason, 'kill');
    return record.stopSequence;
  }

  /**
   * A persisted agent's stop (R10): no signal until its delivery in hand is acknowledged — until the ack wait's
   * deadline — then its checkpoint (the one that ack began, or one at once with nothing in hand), bounded; then
   * `drain` with the whole seconds left to the container deadline, never fewer than STATE_STOP_MIN_GRACE_MS; with no
   * ack, `state.stop_unsaved` and `kill` at once. A rollback's drain is given the full stop's 70 s grace (STATE_FULL_GRACE_MS).
   */
  private async persistedStop(
    record: AgentRecord,
    reason: string,
    deadlines: StopDeadlines,
    rollback: boolean,
  ): Promise<void> {
    const persisted = present(record.persisted, "a persisted agent's persistence");
    let checkpointed!: () => void;
    record.stopCheckpointed = new Promise<void>((resolve) => {
      // A save request still waiting when the stop's checkpoint step has ended is told so: nothing answers it after (R51).
      checkpointed = () => {
        persisted.endSaves('stopping');
        resolve();
      };
    });
    persisted.beginStop();
    record.stopping = true;
    if (record.handle !== undefined) record.channel.freeze(record.handle);
    try {
      // Not yet online: nothing has changed since its restore, so there is nothing to save.
      if (record.announcement === undefined) {
        checkpointed();
        await this.stopContainer(
          record,
          reason,
          'drain',
          Math.max(STATE_STOP_MIN_GRACE_MS / 1_000, Math.floor((deadlines.containerBy - Date.now()) / 1_000)),
        );
        return;
      }
      this.props.logger.info('agent.stopping', {
        handle: record.handle ?? null,
        container: record.container,
        reason,
        mode: 'drain',
        persisted: true,
      });
      if (persisted.inHand !== undefined && !(await persisted.ackBy(deadlines.ackBy))) {
        await persisted.stopUnsaved();
        checkpointed();
        await this.stopContainer(record, reason, 'kill', undefined, false);
        return;
      }
      // The ack began its checkpoint, or one ran before the stop; with neither, one at once (R10); after one of a save's, its own (R62).
      await persisted.stopCheckpoint(deadlines);
      checkpointed();
      const graceS = rollback
        ? STATE_FULL_GRACE_MS / 1_000
        : Math.max(STATE_STOP_MIN_GRACE_MS / 1_000, Math.floor((deadlines.containerBy - Date.now()) / 1_000));
      await this.stopContainer(record, reason, 'drain', graceS, false);
    } finally {
      checkpointed();
    }
  }

  /**
   * `runtime.stop` with its mode and grace, then a bounded wait for the container to be gone; STOP_WAIT_MS starts
   * only once `runtime.stop` has returned, for every caller (R10). `log`: false when the persisted stop has logged
   * `agent.stopping` itself.
   */
  private async stopContainer(
    record: AgentRecord,
    reason: string,
    mode: StopMode,
    graceS?: number,
    log = true,
  ): Promise<void> {
    record.stopping = true;
    record.stopMode = mode;
    record.graceS = graceS;
    if (log)
      this.props.logger.info('agent.stopping', {
        handle: record.handle ?? record.rejoin ?? null,
        container: record.container,
        reason,
        mode,
      });
    try {
      if (mode === 'drain')
        await this.props.runtime.stop(record.container, 'drain', present(graceS, 'the drain grace period'));
      else await this.props.runtime.stop(record.container, 'kill');
    } catch (error) {
      this.props.logger.error('agent.stop_failed', { container: record.container, error });
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    const bound = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => {
        resolve('timeout');
      }, STOP_WAIT_MS);
    });
    const outcome = await Promise.race([record.gone, bound]);
    clearTimeout(timer);
    if (outcome === 'timeout') {
      this.props.logger.error('agent.stop_failed', {
        container: record.container,
        error: new Error(`container still running ${String(STOP_WAIT_MS)} ms after it was stopped`),
      });
    }
  }

  /**
   * A solo launch: refused in the turn it begins onto a stopping daemon or channel, and a launch job from then until it
   * settles, which the channel's stop waits for (portal-demo-stop R2; the cleanup review's R1-DESIGN-003).
   */
  private async launch(
    recipeName: string,
    channel: Channel,
    sink: OnlineSink,
    rungs: LaunchRungs,
  ): Promise<OnlineAgent> {
    const stopping = this.stoppingReason(channel.name);
    if (stopping !== undefined) throw new AgentStartFailed(recipeName, stopping);
    const end = this.beginLaunch(channel.name);
    try {
      return await this.launchSolo(recipeName, channel, sink, rungs);
    } finally {
      end();
    }
  }

  /** `launch`'s body: the recipe prepared and checked, then started. */
  private async launchSolo(
    recipeName: string,
    channel: Channel,
    sink: OnlineSink,
    rungs: LaunchRungs,
  ): Promise<OnlineAgent> {
    const { definitions } = this.props;
    const parsed = await definitions.recipe(recipeName);
    const recipe = await this.resolvedOne(
      parsed,
      channel.name,
      (p, detail) => {
        sink.phase(p, detail);
      },
      rungs,
    );
    await this.refuseUnagreed(recipe.id, { recipes: [recipe], team: null }, (line) => {
      sink.phase('modules', line);
    });
    const prepared = await this.prepare({
      recipe,
      recipeFile: join(definitions.recipesDir, `${recipeName}.json`),
      folder: definitions.recipesDir,
      name: null,
      team: null,
      teamRoots: [],
      spaces: [],
      teamEntry: null,
      isEntry: false,
      topics: [],
      launchable: [],
    });
    // A cloud-granted agent never joins a channel whose saved state held memory (R7).
    const refusal = egressRefusal(
      channel.name,
      prepared.modules.cloudGranted,
      prepared.modules.cloudGranted && (await this.channelTainted(channel)),
    );
    if (refusal !== undefined) throw refusal;
    // Nor one memory has been on in this run, nor sits beside an agent of the other kind (extension-modules R25).
    const separated = this.separation(channel, prepared);
    if (separated !== undefined) throw separated;
    return this.start(prepared, channel, sink);
  }

  /**
   * A launch's recipes with their models fixed (docs/plans/archive/model-ladder.md R5): each ladder given its one rung, said on
   * `phase` and logged, before the licence check, the module ensure and `prepare`.
   */
  private async resolved(
    recipes: readonly LaunchRecipe[],
    phase: (p: OnlinePhase, detail: string) => void,
    rungs: LaunchRungs,
  ): Promise<Recipe[]> {
    const { definitions, modules, logger } = this.props;
    return resolveLadders(
      {
        ladder: (id, recipeFile) => definitions.ladder(id, recipeFile),
        chatModel: (id) => definitions.chatModel(id),
        installed: modules.installed,
        machine: () => this.machine(),
        llamaServerVersion: this.props.llamaServerVersion,
        logger,
        phase,
      },
      recipes,
      rungs,
    );
  }

  /** A recipe launched alone on `channel`, resolved (R5), the rung its agent's saved pointer names taken (R8). */
  private async resolvedOne(
    parsed: ParsedRecipe,
    channel: string,
    phase: (p: OnlinePhase, detail: string) => void,
    rungs: LaunchRungs,
  ): Promise<Recipe> {
    const recipeFile = join(this.props.definitions.recipesDir, `${parsed.id}.json`);
    const identity = { channel, team: null, name: parsed.id };
    const [recipe] = await this.resolved([await this.launchRecipe(parsed, recipeFile, identity)], phase, rungs);
    return present(recipe, 'the resolved recipe of a launch of one');
  }

  /**
   * One recipe of a launch with the ladder rung its agent's saved pointer names (R8): read only for a recipe that
   * names a ladder and persists, so a launch of fixed models reads nothing more than before.
   */
  private async launchRecipe(recipe: ParsedRecipe, recipeFile: string, identity: AgentIdentity): Promise<LaunchRecipe> {
    if (recipe.modelLadder === null || recipe.persist.length === 0) return { recipe, recipeFile };
    await this.props.state.guard();
    const pointer = await this.props.state.readAgentPointer(identity);
    return pointer?.ladder === undefined ? { recipe, recipeFile } : { recipe, recipeFile, saved: pointer.ladder };
  }

  /**
   * Everything about a launch of one agent that can be checked before a container starts, the memory rule over what
   * it alone would hold resident among them (docs/plans/archive/nonneural-3d-modeler.md R11); throws, starting nothing, on the first
   * problem.
   */
  private async prepare(target: LaunchTarget): Promise<PreparedLaunch> {
    const prepared = await this.prepareMember(target);
    const machine = await this.machine();
    const refusal = memoryRuleRefusal(residentOf([prepared]), machine);
    if (refusal !== undefined) throw new ModuleRefused(`${target.recipeFile}: ${refusal}`);
    await this.askScheduler(`recipe ${target.recipe.id}`, residentOf([prepared]));
    return { ...prepared, ladders: await this.laddersOf(prepared, residentOf([prepared]), machine) };
  }

  /**
   * docs/plans/archive/resource-scheduler.md R9: the scheduler's one question for a launch, the sum of its residents it does not
   * hold already — evicting if that makes it fit, holding nothing; refused, the launch fails with R7's detail and
   * starts nothing. A launch that would newly hold nothing has nothing to ask.
   */
  private async askScheduler(what: string, resident: readonly MemoryContributor[]): Promise<void> {
    const needGiB = resident
      .filter((c) => !this.props.resources.holding(c.name))
      .reduce((sum, c) => sum + c.peakGiB, 0);
    if (needGiB === 0) return;
    const answer = await this.props.resources.check(what, needGiB);
    if (!answer.ok) throw new InsufficientResources(answer.detail);
  }

  /** The machine's memory and colima's VMs' allocations, as the memory rule reads them (asha-vm R10). */
  private async machine(): Promise<MachineMemory & { readonly otherVmsGiB: number }> {
    const hwMemsizeBytes = this.props.hwMemsizeBytes();
    const { allocatedGiB, otherVmsGiB } = await this.props.vmAllocations();
    return { hwMemsizeBytes, colimaGiB: allocatedGiB, otherVmsGiB };
  }

  /**
   * Each granted laddered command's fit at this launch (docs/plans/archive/image-generation.md R4, R6), by wire name: its
   * budget over every other contributor `resident` holds — the whole team's for a team's member — and the rungs whose
   * models this machine does not hold.
   */
  private async laddersOf(
    member: MemberLaunch,
    resident: readonly MemoryContributor[],
    machine: MachineMemory,
  ): Promise<ReadonlyMap<string, LaunchLadder>> {
    // R2's figure, read once for the member's ladders and only when it has one (resource-scheduler R11).
    let free: Promise<number> | undefined;
    const freeGiB = (): Promise<number> => {
      free ??= this.props.resources.free().then((f) => f.freeGiB);
      return free;
    };
    const found = await Promise.all(
      [...member.modules.tools.values()].map(async (granted) => {
        const ladder = await this.launchLadder(granted, resident, machine, freeGiB);
        return ladder === undefined ? [] : [[granted.wire, ladder] as const];
      }),
    );
    return new Map(found.flat());
  }

  /** One granted command's {@link LaunchLadder}, undefined when it declares no ladder (helper of {@link laddersOf}). */
  private async launchLadder(
    granted: GrantedTool,
    resident: readonly MemoryContributor[],
    machine: MachineMemory,
    freeGiB: () => Promise<number>,
  ): Promise<LaunchLadder | undefined> {
    const manifest = granted.installed.manifest;
    if (granted.kind !== 'command' || manifest.kind !== 'TeamPack') return undefined;
    const declared = manifest.commands.find((c) => c.name === granted.tool);
    const declaration = declared?.ladder;
    if (declared === undefined || declaration === undefined) return undefined;
    const env = present(
      manifest.python.find((e) => e.id === declared.env),
      "a pack command's environment (the parser checked it)",
    );
    // This host's times of the command's rungs (R26), read once at the launch: its offer does not change while it runs.
    const host = await this.props.modules.timings.estimates(manifest.id, granted.tool);
    if (env.mode === 'container') {
      // A container environment's budget is its own bound (R4): its limits, which the launch checked fit colima.
      const budget = present(env.limits, "a container environment's limits (the parser fills them)").memoryGiB;
      return {
        declaration,
        // A container's memory is inside colima's allocation, already counted (the lead's call, R11).
        offered: offeredLadder(declaration, budget, () => true, host, { freeGiB: await freeGiB(), container: true }),
        breakdown: `environment ${env.id}'s limits.memoryGiB`,
        absent: new Set(),
      };
    }
    const others = resident.filter((c) => c.name !== `${manifest.id}/${env.id}`);
    const served = await this.props.modules.servedModels(granted.installed, env.id);
    const absent = new Set(
      declaration.rungs.filter((rung) => !rung.models.every((m) => served.has(m))).map((rung) => rung.value),
    );
    return {
      declaration,
      offered: offeredLadder(declaration, ladderBudgetGiB(machine, others), (rung) => !absent.has(rung.value), host, {
        freeGiB: await freeGiB(),
        heldGiB: this.props.resources.heldGiB(`${manifest.id}/${env.id}`),
      }),
      breakdown: budgetBreakdown(machine, others),
      absent,
      host: {
        env: `${manifest.id}/${env.id}`,
        // An environment with no server holds no floor: a laddered job's is 0 (resource-scheduler R14, Answered 17).
        floorGiB:
          env.serve === undefined
            ? 0
            : present(env.memoryGiB, "a host environment's memoryGiB (the parser requires it)"),
      },
    };
  }

  /**
   * `prepare` but for the memory rule, which a team's launch applies to all its members together
   * (`refuseTeamOverTheMemoryRule`); throws, starting nothing, on the first problem.
   */
  private async prepareMember(target: LaunchTarget): Promise<MemberLaunch> {
    const { definitions } = this.props;
    const { recipe } = target;
    const image = await definitions.image(recipe.image);
    // The boot's tree-module ensure (docs/plans/archive/boot-module-ensure.md R2) has settled: the checks below read the
    // installed map the ensure's adoption rebuilds, so every entry waits for it before calling this — between its two
    // licence checks (agreedOnceEnsured), its progress in the launch's events where the caller has a sink.
    // The module checks read the runtime for a pack grant (a pack environment's image, a host venv): on a daemon
    // whose first launch this is the runtime's readiness, so a pack-granting launch awaits it here, before the
    // checks (3d-modeler R19's first launch of a pack-granting recipe hit exactly this on a cold daemon).
    if (
      recipe.modules.some(
        (grant) =>
          this.props.modules.installed.get(present(grant.split('/')[0], 'a granted module id'))?.manifest.kind ===
          'TeamPack',
      )
    )
      await this.props.runtime.ensureReady(this.props.daemonPort());
    // extension-modules R9, R18b, R18c, R19, R25, R29, R30, R34: the recipe's modules, provider models and roots, and
    // the memory rule, checked before anything is started (each refusal `module_refused`).
    const modules = await checkLaunchModules(
      {
        installed: this.props.modules.installed,
        meter: (m) => this.props.modules.meter.state(m),
        ashaHome: this.props.ashaHome,
        home: this.props.userHome,
        imagePresent: this.props.modules.imagePresent,
        vmResources: () => this.props.vmResources(),
        hostBundlePresent: this.props.modules.hostBundlePresent,
        installCommand: this.props.modules.installCommand,
        installFailure: this.props.modules.installFailure,
        loadRefusal: this.props.modules.loadRefusal,
        missingSecrets: (m) => this.missingSecrets(m),
      },
      recipe,
      target.recipeFile,
      target.teamRoots,
      image.manifest.keepsMemory,
      image.name,
    );
    // docs/plans/chat.md, "Capabilities": an optional module not set up is left out, and the launch goes on.
    if (modules.off.length > 0)
      this.props.logger.info('module.optional_off', {
        recipe: recipe.id,
        modules: modules.off,
        remedy: "set it up on the application's page, or with asha --set-secret and asha --enable-module",
      });
    if (modules.roots.length > 0 && (image.manifest.keepsMemory || modules.cloudGranted)) {
      const launched: ComparedRecipe = {
        file: target.recipeFile,
        keepsMemory: image.manifest.keepsMemory,
        cloudGranted: modules.cloudGranted,
        roots: modules.roots.map((r) => ({ name: r.name, host: r.host })),
      };
      const refusal = sharedRootRefusal(launched, await this.comparedRecipes());
      if (refusal !== undefined) throw new ModuleRefused(`${target.recipeFile}: ${refusal}`);
    }
    // agent-tools R1, R2, R13: the recipe's tools are checked before anything is started, its granted module tools
    // counted with its selected ones (extension-modules R9).
    const tools = resolveTools({
      recipe: recipe.id,
      selected: recipe.tools,
      image,
      granted: modules.grants,
      launch: recipe.launch !== undefined,
    });
    // agent-persistence R1, R12: what the recipe persists, against what its image declares.
    checkPersistence({ recipe, recipeFile: target.recipeFile, image, solo: target.name === null });
    // coding-agent R4: an image running its own loop needs the recipe's own bound under the header wait.
    checkChatTimeout({ recipe, recipeFile: target.recipeFile, image });
    // model-training-team R20: the dataset routes are granted to a scripted member alone.
    checkDatasets({ recipe, recipeFile: target.recipeFile, image });
    // coding-agent R14: a folder image's task bounds, required exactly where its image runs its own loop on a folder,
    // and fitted to the VM before anything starts.
    checkFolderTask({ recipe, recipeFile: target.recipeFile, image });
    // coding-team R11, R34: a workspace image's member only in a team that declares a workspace, with its memberTask.
    checkMemberTask({
      recipe,
      recipeFile: target.recipeFile,
      image,
      inWorkspaceTeam: target.inWorkspaceTeam === true,
    });
    if (recipe.folderTask !== undefined || recipe.memberTask !== undefined)
      checkFolderTaskFits({ recipe, recipeFile: target.recipeFile, vm: await this.props.vmResources() });
    // coding-agent R10, R11: a folder member's folder set, R11 in full on it, and no other launch holding it.
    if (image.manifest.folder === true) await this.checkLaunchFolder(target);
    // stage-e2e G3: a recipe that names no model runs only on a scripted image, whose script makes no chat call.
    if (recipe.model === null && image.manifest.scripted !== true)
      throw new ModuleRefused(
        `${target.recipeFile}: it names no model, and its image ${image.name} is not scripted: only a scripted image's agent, which makes no chat call, may run with none`,
      );
    const entry =
      recipe.model === null || modules.chat !== undefined ? undefined : await definitions.chatModel(recipe.model);
    const embeddingEntry =
      recipe.embeddingModel === null || modules.embedding !== undefined
        ? null
        : await definitions.embeddingModel(recipe.embeddingModel);
    this.refuseLookAtWithoutMmproj(target, recipe, entry);
    this.refuseListenToWithoutAudio(target, recipe, entry);
    this.refuseMaxTokensOverContext(target, recipe, entry);
    const resident = this.residentContributors(entry, modules);
    // collaborating-agents R2, R12: every named document read and checked, and the full-text ones decoded, now.
    const documents = await loadDocuments({ recipe, file: target.recipeFile, folder: target.folder });
    const guidance = guidanceOf(target.recipeFile, documents);
    return { ...target, image, tools, entry, embeddingEntry, documents, guidance, modules, resident };
  }

  /** The folder gate, or the refusal of a folder member's launch on a supervisor that has none (coding-agent R10). */
  private folderGate(recipeFile: string): Pick<FolderGate, 'check' | 'hold'> {
    const gate = this.props.folders;
    if (gate === undefined)
      throw new ModuleRefused(`${recipeFile}: its image works on a folder, and this daemon holds no folder settings`);
    return gate;
  }

  /** coding-agent R10, R11 before any container starts: refused, naming the rule, as a module refusal is. */
  private async checkLaunchFolder(target: LaunchTarget): Promise<void> {
    const checked = await this.folderGate(target.recipeFile).check(folderOwner(target));
    if (!checked.ok) throw new ModuleRefused(`${target.recipeFile}: ${checked.reason}`);
  }

  /** coding-agent R10 as the agent starts: its folder held until it is gone, or the launch refused naming the holder. */
  private async holdLaunchFolder(launch: PreparedLaunch, channel: Channel): Promise<HeldFolder | undefined> {
    if (launch.image.manifest.folder !== true) return undefined;
    const owner = folderOwner(launch);
    const held = await this.folderGate(launch.recipeFile).hold(
      owner,
      `${owner.kind} ${owner.id} on channel ${channel.name}`,
    );
    if (!held.ok) throw new ModuleRefused(`${launch.recipeFile}: ${held.reason}`);
    return { owner, path: held.folder, release: held.release };
  }

  /** docs/plans/archive/nonneural-3d-modeler.md R10: look_at shows the model images, which only an entry pinning an mmproj can take. */
  private refuseLookAtWithoutMmproj(target: LaunchTarget, recipe: Recipe, entry: ChatModelEntry | undefined): void {
    if (!recipe.tools.includes('look_at')) return;
    const hasMmproj = entry !== undefined && entry.mmproj !== undefined;
    if (hasMmproj) return;
    const model = entry === undefined ? (recipe.model ?? NO_MODEL) : entry.id;
    throw new ModuleRefused(
      `${target.recipeFile}: it selects look_at, and its model ${model} pins no mmproj (docs/plans/archive/nonneural-3d-modeler.md R10)`,
    );
  }

  /** docs/plans/archive/film-crew.md R35: listen_to lets the model hear, which only an entry naming serve.audio can. */
  private refuseListenToWithoutAudio(target: LaunchTarget, recipe: Recipe, entry: ChatModelEntry | undefined): void {
    if (!recipe.tools.includes('listen_to')) return;
    if (entry?.serve.audio === true) return;
    const model = entry === undefined ? (recipe.model ?? NO_MODEL) : entry.id;
    throw new ModuleRefused(
      `${target.recipeFile}: it selects listen_to, and its model ${model} has no serve.audio (docs/plans/archive/film-crew.md R35)`,
    );
  }

  /**
   * The R26 code review's R1-DESIGN-002: a recipe's `maxTokens` — the one it names, or DEFAULT_MAX_TOKENS, which
   * every call of a recipe naming none asks for (R2-DESIGN-004) — must be below its chat model entry's
   * `serve.contextSize`, which holds the prompt and the tokens a call asks for — refused at launch, naming both,
   * rather than failing mid-generation. A provider's model (no entry) declares no context here.
   */
  private refuseMaxTokensOverContext(target: LaunchTarget, recipe: Recipe, entry: ChatModelEntry | undefined): void {
    const maxTokens = recipe.maxTokens ?? DEFAULT_MAX_TOKENS;
    if (entry === undefined || maxTokens < entry.serve.contextSize) return;
    const named =
      recipe.maxTokens === undefined
        ? `the default maxTokens ${String(maxTokens)}, as it names none,`
        : `its maxTokens ${String(maxTokens)}`;
    throw new ModuleRefused(
      `${target.recipeFile}: ${named} is not below its model ${entry.id}'s serve.contextSize ${String(entry.serve.contextSize)}, which must hold the prompt and that many tokens (docs/architecture/recipes.md)`,
    );
  }

  /**
   * docs/plans/archive/nonneural-3d-modeler.md R11: what a launch of this agent would hold resident — its chat model's server at its
   * recorded peak (none for a provider's model), then each host environment a grant of it would run, at its declared
   * memory — for the memory rule to sum with the rest of its launch. Every chat entry records its peak: the definitions
   * refuse one that does not (resource-scheduler R6).
   */
  private residentContributors(entry: ChatModelEntry | undefined, modules: LaunchModules): MemoryContributor[] {
    const resident: MemoryContributor[] =
      entry === undefined ? [] : [{ name: entry.id, peakGiB: entry.serve.residentPeakGiB }];
    resident.push(...hostEnvironments(this.props.modules.installed, modules.grants));
    return resident;
  }

  /**
   * docs/plans/archive/nonneural-3d-modeler.md R11 for a team: the memory rule over what all its members would hold resident together —
   * each model server once, however many members chat with its model, and each host environment once — refused
   * before any member starts, naming the member whose start would take the sum over, the refusal the whole launch's.
   */
  private async refuseTeamOverTheMemoryRule(team: Team, prepared: readonly MemberLaunch[]): Promise<void> {
    const machine = await this.machine();
    const refusal = memoryRuleRefusal(residentOf(prepared), machine);
    if (refusal === undefined) return;
    const over = prepared.findIndex(
      (_, i) => memoryRuleRefusal(residentOf(prepared.slice(0, i + 1)), machine) !== undefined,
    );
    const member = present(prepared[over]?.name, 'the team member whose start takes the sum over');
    throw new TeamLaunchFailed(team.id, member, new ModuleRefused(`${team.file}: ${refusal}`));
  }

  /**
   * docs/plans/archive/team-notes.md R14: a team that declares notes is refused before any member starts when a member is
   * cloud-granted — team notes never leave the machine. The refusal is the whole launch's, `module_refused`, naming the
   * recipe file, the member and what it may send data to. A recipe a member's launch grant names needs no check of its
   * own: the team's load already holds it to its launcher's image and model, with no modules and no embedding model
   * (parseTeam's launch rule), so it is cloud-granted only when its launcher is.
   */
  private refuseTeamNotesOffTheMachine(team: Team, prepared: readonly MemberLaunch[]): void {
    if (team.notes === undefined) return;
    const refuse = (member: string, file: string, what: string, cloud: readonly string[]): never => {
      throw new TeamLaunchFailed(
        team.id,
        member,
        new ModuleRefused(
          `${file}: team ${team.id} keeps notes, and ${what} is cloud-granted (${cloud.join(', ')}): team notes never leave the machine (team-notes R14)`,
        ),
      );
    };
    for (const m of prepared) {
      const name = present(m.name, "a team member's name");
      if (m.modules.cloudGranted) refuse(name, m.recipeFile, `its member ${name}`, m.modules.cloud);
    }
  }

  /**
   * Every recipe that could be launched, as R25's shared-root rule compares them: whether its image keeps memory,
   * whether it is cloud-granted, and its roots resolved. One that does not load, or grants a module not installed, is
   * left out: it cannot launch.
   */
  private async comparedRecipes(): Promise<ComparedRecipe[]> {
    const out: ComparedRecipe[] = [];
    for (const { file, recipe, teamRoots } of await this.props.definitions.everyRecipe()) {
      let keepsMemory: boolean;
      try {
        keepsMemory = (await this.props.definitions.image(recipe.image)).manifest.keepsMemory;
      } catch (error) {
        if (error instanceof UnknownImage || error instanceof ImageManifestInvalid) continue;
        throw error;
      }
      const granted = recipe.modules.map((g) => present(g.split('/')[0], "a granted module reference's module id"));
      if (granted.some((m) => !this.props.modules.installed.has(m))) continue;
      const roots = [];
      for (const r of [...recipe.roots, ...teamRoots])
        roots.push({ name: r.name, host: await comparableRoot(r.path, this.props.userHome) });
      out.push({ file, keepsMemory, cloudGranted: isCloudGrantedRecipe(recipe, this.props.modules.installed), roots });
    }
    return out;
  }

  /**
   * `start`'s models: the recipe's chat model, local (staged and served) or a provider's; its embedding model, if any.
   * A stop of the daemon or the channel begun while a model downloads, while its engine is found or built, or while the
   * chat model's server starts refuses the launch before it serves the next model: a server it started then would
   * outlive the daemon's stop, which does not wait for a launch, and no daemon would stop it (the cleanup review's
   * R2-DESIGN-010). The daemon's stop also kills an engine build in flight (docs/plans/archive/model-builds.md R24).
   */
  private async prepareModels(
    launch: PreparedLaunch,
    channel: Channel,
    phase: (p: OnlinePhase, detail: string) => void,
  ): Promise<{
    readonly chatModel: AgentRecord['chatModel'];
    readonly embedding: AgentRecord['embedding'];
    readonly engineTools: AgentRecord['engineTools'];
  }> {
    const { entry, embeddingEntry, modules } = launch;
    // A provider's model has no model or model_server phase: nothing is downloaded or served (extension-modules R19);
    // nor has a recipe that names no model (stage-e2e G3).
    let chatModel: AgentRecord['chatModel'];
    let engineTools: AgentRecord['engineTools'];
    if (entry !== undefined) {
      // A large download's lines are this phase's events (docs/plans/archive/model-builds.md R17).
      const cached = await this.props.store.ensure(entry, {
        events: (detail) => {
          phase('model', detail);
        },
      });
      phase('model', `${entry.id} ${cached.status}`);
      this.refuseStartIfStopping(launch, channel);
      try {
        await this.ensureEngine(entry, phase);
        engineTools = await this.ensureToolEngines(launch, entry, phase);
      } catch (error) {
        // A build the daemon's stop killed ends the launch with the stop's reason; any other failure is its own.
        this.refuseStartIfStopping(launch, channel);
        throw error;
      }
      this.refuseStartIfStopping(launch, channel);
      // Served now, for the launch's phases; each call leases it again (idle-shutdown R2), so it may be unloaded later.
      await this.props.modelServer.ensureServing(entry, cached);
      phase('model_server', `${entry.id} serving`);
      chatModel = { kind: 'local', entry, cached };
    } else {
      // stage-e2e G3: a recipe that names no model has neither an entry nor a provider's model; nothing is fetched or served.
      chatModel = modules.chat === undefined ? { kind: 'none' } : { kind: 'provider', ref: modules.chat };
      try {
        engineTools = await this.ensureToolEngines(launch, undefined, phase);
      } catch (error) {
        this.refuseStartIfStopping(launch, channel);
        throw error;
      }
      this.refuseStartIfStopping(launch, channel);
    }
    let embedding: AgentRecord['embedding'] = null;
    if (embeddingEntry !== null) {
      const embeddingCached = await this.props.store.ensure(embeddingEntry);
      phase('model', `${embeddingEntry.id} ${embeddingCached.status}`);
      this.refuseStartIfStopping(launch, channel);
      await this.props.modelServer.ensureServing(embeddingEntry, embeddingCached);
      embedding = { kind: 'local', entry: embeddingEntry, cached: embeddingCached };
      phase('model_server', `${embeddingEntry.id} serving`);
    } else if (modules.embedding !== undefined) {
      embedding = { kind: 'provider', ref: modules.embedding };
    }
    return { chatModel, embedding, engineTools };
  }

  /**
   * A chat entry's engine, found or built before its model is served, as the phase `engine` (docs/plans/archive/model-builds.md
   * R11, R13): one event `<id> found`; or, for a build, one before its first command — the last build's seconds on this
   * machine, or none yet — and one once it is built. Nothing for an entry without one. A failure is the store's
   * EngineFailed, which classify answers `engine` (R9). The build is given the daemon's stop (R24).
   */
  private async ensureEngine(entry: ServedEntry, phase: (p: OnlinePhase, detail: string) => void): Promise<void> {
    if (entry.kind !== 'chat' || entry.engine === undefined) return;
    const engines = this.props.engines;
    if (engines === undefined)
      throw new ModelServerFailed(entry.id, `it names the engine ${entry.engine}, and this daemon serves no engine`);
    const engine = await engines.find(entry.engine);
    const made = await engines.store.ensure(
      engine,
      (last) => {
        phase(
          'engine',
          last === undefined
            ? `${engine.id}: building; no build yet on this machine`
            : `${engine.id}: building; the last build here took ${String(last)} s`,
        );
      },
      this.engineBuildsAbandoned.signal,
    );
    phase('engine', made.status === 'found' ? `${engine.id} found` : `${engine.id} built in ${String(made.seconds)} s`);
  }

  /**
   * The engine of every engineTool argument of a command the launch grants (docs/plans/archive/model-builds.md R13, R26, R27),
   * found or built in the phase `engine` with the chat model's engine's events: a harness engine by `ensure`, a pack's
   * own by `ensurePack`; each engine once, and the chat model's own not again. Returns each such command's arguments'
   * engines, by wire name, for its calls' checks. A launch granting none ensures nothing.
   */
  private async ensureToolEngines(
    launch: PreparedLaunch,
    entry: ServedEntry | undefined,
    phase: (p: OnlinePhase, detail: string) => void,
  ): Promise<AgentRecord['engineTools']> {
    const out = await this.engineToolRefsOf(launch);
    if (out.size === 0) return out;
    const engines = this.props.engines;
    if (engines === undefined)
      throw new ModuleRefused(
        `${launch.recipe.id} grants ${[...out.keys()].join(', ')}, whose engineTool arguments name engines, and this daemon builds no engine`,
      );
    const seen = new Set<string>(entry?.kind === 'chat' && entry.engine !== undefined ? [`/${entry.engine}`] : []);
    for (const ref of [...out.values()].flatMap((refs) => [...refs.values()])) {
      const key = `${ref.pack ?? ''}/${ref.engine.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      await this.ensureToolEngine(engines.store, ref, phase);
    }
    return out;
  }

  /** Each granted pack command's engineTool arguments, by wire name, read from its pack as the load reads them. */
  private async engineToolRefsOf(launch: PreparedLaunch): Promise<Map<string, ReadonlyMap<string, EngineToolRef>>> {
    const out = new Map<string, ReadonlyMap<string, EngineToolRef>>();
    for (const granted of launch.modules.tools.values()) {
      const manifest = granted.installed.manifest;
      if (granted.kind !== 'command' || manifest.kind !== 'TeamPack') continue;
      const declaration = granted.declaration as CommandDeclaration;
      if (!Object.values(declaration.arguments).some((a) => a.type === 'engineTool')) continue;
      const dir = granted.installed.dir;
      const harness = await this.props.definitions.engines();
      let all;
      try {
        all = packEngineTools(manifest, dir, packReader(dir), harness);
      } catch (error) {
        // The pack's engine files or the harness's engines changed since its load checked them: a refusal naming the
        // file, never a harness defect (the second short review's R1-RELIABILITY-001).
        if (!(error instanceof DefinitionError)) throw error;
        throw new ModuleRefused(
          `${error.message} — ${launch.recipe.id} grants ${granted.wire}, and its pack ${manifest.id}'s engines do not check`,
        );
      }
      out.set(granted.wire, present(all.get(granted.tool), `the engineTool arguments of ${granted.wire}`));
    }
    return out;
  }

  /** One engineTool argument's engine, found or built with R13's events; the build given the daemon's stop (R24). */
  private async ensureToolEngine(
    store: Pick<EngineStore, 'ensure' | 'ensurePack'>,
    ref: EngineToolRef,
    phase: (p: OnlinePhase, detail: string) => void,
  ): Promise<void> {
    const id = ref.engine.id;
    const onBuilding = (last: number | undefined): void => {
      phase(
        'engine',
        last === undefined
          ? `${id}: building; no build yet on this machine`
          : `${id}: building; the last build here took ${String(last)} s`,
      );
    };
    const signal = this.engineBuildsAbandoned.signal;
    const made =
      ref.pack === undefined
        ? await store.ensure(ref.engine, onBuilding, signal)
        : await store.ensurePack(ref.pack, ref.engine, onBuilding, signal);
    phase('engine', made.status === 'found' ? `${id} found` : `${id} built in ${String(made.seconds)} s`);
  }

  /** Each engineTool argument's tool path for one call, checked again (R26): EngineStore.tool, or packTool for a pack's. */
  private async engineToolPaths(refs: ReadonlyMap<string, EngineToolRef>): Promise<ReadonlyMap<string, string>> {
    const store = present(this.props.engines, 'the engines a launch granting an engineTool command ensured').store;
    const paths = new Map<string, string>();
    for (const [name, ref] of refs)
      paths.set(
        name,
        ref.pack === undefined
          ? await store.tool(ref.engine, ref.tool)
          : await store.packTool(ref.pack, ref.engine, ref.tool),
      );
    return paths;
  }

  /** A start whose daemon or channel is stopping goes no further (portal-demo-stop R2): AgentStartFailed, saying which. */
  private refuseStartIfStopping(launch: PreparedLaunch, channel: Channel): void {
    const stopping = this.stoppingReason(channel.name);
    if (stopping !== undefined) throw new AgentStartFailed(launch.name ?? launch.recipe.id, stopping);
  }

  /**
   * `wireExit`'s log of a container's exit, before `agent.restarted` or the next attempt is decided: killed by the
   * stop's own grace (whatever it held is lost), the stop's own plain exit, or unexpected.
   */
  private logExit(record: AgentRecord, container: string, code: number): void {
    const handle = record.handle ?? record.rejoin ?? null;
    if (record.stopping && record.stopMode === 'drain' && code === KILLED_EXIT_CODE) {
      this.props.logger.error('agent.stop_killed', {
        handle,
        container,
        code,
        logFile: record.logFile,
        error: new Error(
          `killed ${String(record.graceS ?? AGENT_STOP_GRACE_MS / 1_000)} s after SIGTERM, before it exited by itself; its log: ${record.logFile}`,
        ),
      });
    } else if (record.stopping) {
      this.props.logger.info('agent.exited', { handle, container, code });
    } else {
      this.props.logger.error('agent.exited_unexpectedly', {
        handle,
        container,
        code,
        logFile: record.logFile,
        error: new Error(`container exited with code ${String(code)}; its log: ${record.logFile}`),
      });
    }
  }

  /**
   * `start`'s exit handler: `gone` is what a stop waits on. `leave` takes the record off its channel — unless a
   * restart keeps it suspended, or a restart's own container not yet online owns it (patterns-phase-3 R12) — and
   * releases its exit wait; a restart is decided and begun as the exit is seen, before anything about the record
   * changes, as a job of its own that stopAll ends (R14), never awaited here.
   */
  private wireExit(
    record: AgentRecord,
    channel: Channel,
    container: string,
    exited: Promise<number>,
  ): Promise<{ readonly detail: string; readonly logTail: boolean }> {
    let restarting = false;
    const leave = (detail: string): void => {
      record.exited.abort();
      this.records.delete(record.token);
      if (record.identityKey !== null) this.inUse.delete(record.identityKey);
      clearTimeout(record.exitWait);
      record.exitWait = undefined;
      if (record.handle !== undefined && !restarting && !this.ownedByRestart(record))
        channel.leave(record.handle, detail);
    };
    return exited.then(
      (code) => {
        // An exit seen before the stream's close is a failure too, said once (demo-scene-refresh R6).
        if (record.stopSequence === undefined) this.sayFailed(record);
        restarting = this.restartable(record);
        const exitAt = Date.now();
        leave(`container exited with code ${String(code)}`);
        // The log file is named, never quoted: its lines hold model-written and users' text (agent-persistence R15).
        this.logExit(record, container, code);
        if (restarting) this.restartAfter(record, code, exitAt);
        // Its log's tail is read only by a launch that failed (below), never on the way to `gone`: a stop waits on
        // `gone`, and a stop's timeline must not wait on reading a file nobody uses.
        return {
          detail: `container exited with code ${String(code)} before coming online; its log: ${record.logFile}`,
          logTail: true,
        };
      },
      (error: unknown) => {
        // An online agent's container lost with no stop begun is a failure too, said first (R6; the code review's round 2).
        if (record.stopSequence === undefined) this.sayFailed(record);
        leave('container failed');
        // Stopped before it ever started (a startup timeout, a team's rollback, the daemon stopping): the stop's, not a failure.
        if (error instanceof ContainerStoppedBeforeStart && record.stopping)
          this.props.logger.info('agent.exited', { handle: null, container, code: null, detail: error.message });
        else this.props.logger.error('agent.container_failed', { container, error });
        return { detail: `container failed: ${(error as Error).message}`, logTail: false };
      },
    );
  }

  /**
   * `start`'s wait for the agent to come online, bounded by the recipe's startupTimeoutMs and ended early by a
   * caller that stopped waiting (patterns-phase-3 R30); throws the launch's failure (`AgentStartFailed`, or
   * `LaunchAbandoned` for an abandoned caller) when it does not come online in time, the container killed either way.
   */
  private async awaitOnline(
    online: Promise<void>,
    gone: Promise<{ readonly detail: string; readonly logTail: boolean }>,
    recipe: Recipe,
    abandon: AbortSignal | undefined,
    record: AgentRecord,
    container: string,
  ): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<{ detail: string; logTail: boolean }>((resolve) => {
      timer = setTimeout(() => {
        resolve({ detail: `not online within ${String(recipe.startupTimeoutMs)} ms`, logTail: false });
      }, recipe.startupTimeoutMs);
    });
    // A launch from a grant whose caller stopped waiting (patterns-phase-3 R30): killed, never left online.
    const abandoned =
      abandon === undefined
        ? []
        : [
            new Promise<'abandoned'>((resolve) => {
              if (abandon.aborted) resolve('abandoned');
              else
                abandon.addEventListener(
                  'abort',
                  () => {
                    resolve('abandoned');
                  },
                  { once: true },
                );
            }),
          ];
    try {
      const outcome = await Promise.race([online.then(() => undefined), gone, timedOut, ...abandoned]);
      if (outcome === 'abandoned') {
        await this.stopRecord(record, 'its launch was abandoned', 'kill');
        throw new LaunchAbandoned(container);
      }
      if (outcome !== undefined) {
        await this.stopRecord(record, 'failed to come online', 'kill');
        throw new AgentStartFailed(
          container,
          outcome.detail,
          outcome.logTail ? await logTail(record.logFile, this.props.logger) : '',
        );
      }
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * `start`'s image and channel space, readied before the container is created: staged, ensured, the channel's file
   * volume (agent-files R10, filled from a persisted team's saved files when its restore asked, R15), and every
   * granted module acquired on the channel — pushed onto `acquired` as each is, so the caller can release them if
   * the launch fails before its record holds them (extension-modules R34).
   */
  private async prepareImageAndSpace(
    launch: PreparedLaunch,
    channel: Channel,
    phase: (p: OnlinePhase, detail: string) => void,
    acquired: string[],
  ): Promise<{
    readonly ensured: EnsuredImage;
    readonly channelVolume: string;
    readonly spaces: readonly { readonly name: string; readonly volume: string }[];
  }> {
    const { runtime, logger } = this.props;
    const { image, modules } = launch;
    const stagingStarted = Date.now();
    const stopWatching = watchPauses();
    const staging = stageAgentImage({
      root: this.props.root,
      image,
      stagingParent: this.props.stagingDir,
      contexts: this.stagedContexts,
      ...(this.props.vendor === undefined ? {} : { vendor: this.props.vendor }),
      signal: this.launchesAbandoned.signal,
    });
    const settled = staging.then(
      () => undefined,
      () => undefined,
    );
    this.stagings.add(settled);
    void settled.then(() => this.stagings.delete(settled));
    const staged = await staging.catch((error: unknown) => {
      // The stop told the staging to give up: the launch is refused as at each of its closing checks.
      throw error === this.launchesAbandoned.signal.reason
        ? new AgentStartFailed(launch.name ?? launch.recipe.id, 'the daemon is stopping')
        : error;
    });
    const pauses = stopWatching();
    // Staging is paid at every launch, warm or cold: its time is on record (otel-traces R13, A10), each phase's
    // (copies, agent packages, vendored files, digest), the daemon's own event-loop delay and garbage collection over
    // it, and the host's 1, 5 and 15 minute load averages, so a slow one names its phase and can be told from a
    // paused daemon or a busy machine (debt D322).
    logger.info('image.staged', {
      image: image.name,
      ms: Date.now() - stagingStarted,
      phasesMs: staged.phasesMs,
      agentPackages: staged.agentPackages,
      eventLoopDelayMs: pauses.eventLoopDelayMs,
      gc: pauses.gc,
      loadavg: loadavg(),
    });
    let ensured: EnsuredImage;
    try {
      ensured = await runtime.ensureImage(staged.spec);
      phase('image', `${image.repository} ${ensured.status}`);
    } finally {
      await staged.cleanup();
    }
    const pendingFill = this.pendingFills.get(channel);
    this.pendingFills.delete(channel);
    const channelVolume = await this.props.files
      .ensure(channel.name, ensured.tag, pendingFill === undefined ? undefined : restoringIn(pendingFill, phase))
      .catch((error: unknown) => {
        throw error instanceof SpaceHoldsFiles ? new FilesSpaceInUse(channel.name) : error;
      });
    // Files restored as the space was made: re-indexed before any agent starts (film-crew R34 item 4).
    if (pendingFill !== undefined) await this.persistedChannels.get(channel)?.reindex();
    // The member's private spaces (model-training-team R29), each made once on the channel, by its first member.
    // A persisted team's saved space is its first content (R29), re-timed as it is made, as the channel's files are.
    const spaces: { readonly name: string; readonly volume: string }[] = [];
    for (const space of launch.spaces) {
      const saved = this.pendingSpaceFills.get(channel)?.get(space.name);
      this.pendingSpaceFills.get(channel)?.delete(space.name);
      const volume = await this.props.files
        .ensurePrivate(channel.name, space, ensured.tag, saved === undefined ? undefined : restoringIn(saved, phase))
        .catch((error: unknown) => {
          throw error instanceof SpaceHoldsFiles ? new FilesSpaceInUse(channel.name) : error;
        });
      if (saved !== undefined) await this.persistedChannels.get(channel)?.spaceRestored(space.name);
      spaces.push({ name: space.name, volume });
    }
    for (const module of modules.acquire) {
      await this.props.modules.host.acquire(module, channel.name);
      acquired.push(module);
    }
    return { ensured, channelVolume, spaces };
  }

  /**
   * `start`'s record, joined to the channel once nothing separates it (R25) — never between the check and the
   * join, so two launches of the other kind racing each other cannot both pass it (review of 2026-10-02, H3) —
   * its exit handler releasing the modules it holds once its exit is seen (extension-modules R34). Throws, handing
   * nothing over, when the join is refused.
   */
  private buildAgentRecord(props: {
    readonly launch: PreparedLaunch;
    readonly channel: Channel;
    readonly sink: OnlineSink;
    readonly rejoin: string | undefined;
    readonly chatModel: AgentRecord['chatModel'];
    readonly embedding: AgentRecord['embedding'];
    readonly engineTools: AgentRecord['engineTools'];
    readonly acquired: string[];
    readonly container: string;
    readonly restored: RestoredLaunch | undefined;
    readonly identity: AgentIdentity | null;
    readonly key: string | null;
    readonly folder: HeldFolder | undefined;
    readonly imageTag: string;
  }): { readonly record: AgentRecord; readonly online: Promise<void> } {
    const { launch, channel, sink, rejoin, chatModel, embedding, acquired, container, restored, identity, key } = props;
    const { engineTools } = props;
    let markOnline: () => void = () => undefined;
    const online = new Promise<void>((resolve) => {
      markOnline = resolve;
    });
    const record: AgentRecord = {
      token: randomBytes(32).toString('hex'),
      channel,
      recipe: launch.recipe,
      image: launch.image,
      chatModel,
      embedding,
      modules: launch.modules,
      engineTools,
      modulesHeld: acquired,
      container,
      logFile: join(this.props.agentLogsDir, `${container}.log`),
      tools: launch.tools,
      guidance: launch.guidance,
      baseName: launch.name,
      handle: undefined,
      announcement: undefined,
      gone: Promise.resolve(),
      exited: new AbortController(),
      stopMode: undefined,
      traces: new Set(),
      conversations: new Map(),
      stopping: false,
      markOnline,
      team: launch.team,
      identityKey: key,
      persisted: undefined,
      resumed: restored?.resumed,
      resendPlan: restored?.plan ?? { resends: [], skipped: 0 },
      held: launch.team !== null && identity !== null,
      sink,
      keepsMemory: launch.image.manifest.keepsMemory,
      stopSequence: undefined,
      stopCheckpointed: undefined,
      graceS: undefined,
      exposesFiles: false,
      launch,
      imageTag: props.imageTag,
      rejoin,
      exitWait: undefined,
      folder: props.folder,
    };
    if (restored !== undefined) record.persisted = restored.make(record);
    // R25 again, with no await between the check and the record joining the channel: two launches of the other kind
    // that both passed the first check (each awaited images, spaces and modules since) cannot both join — whichever
    // joins second sees the first (review of 2026-10-02, H3).
    const separatedNow = this.separation(channel, launch);
    if (separatedNow !== undefined) throw separatedNow;
    // The data folder's hold joined only past every check that can throw, with nothing between it and the exit
    // listener that leaves it: a record refused above never holds the folder (the short review's R1-RELIABILITY-001).
    launch.dataFolder?.hold.join();
    this.records.set(record.token, record);
    this.issued.add(record.token);
    // From here the record holds the identity and the modules it acquired; its exit handler releases them — the
    // modules once, when its exit is seen or treated as gone (extension-modules R34).
    record.exited.signal.addEventListener(
      'abort',
      () => {
        this.releaseModules(record);
        record.folder?.release();
        record.launch.dataFolder?.hold.leave();
      },
      { once: true },
    );
    return { record, online };
  }

  /**
   * `start`'s identity reservation (R2): a persisted agent's identity runs once — refused before anything starts —
   * and held from here until it is gone; null for a recipe launched alone, which has none.
   */
  private reserveIdentity(
    channel: Channel,
    launch: PreparedLaunch,
  ): { readonly identity: AgentIdentity | null; readonly key: string | null } {
    const identity: AgentIdentity | null =
      launch.recipe.persist.length === 0
        ? null
        : { channel: channel.name, team: launch.team, name: launch.name ?? launch.recipe.id };
    const key = identity === null ? null : identityKey(identity);
    if (key !== null) {
      if (this.inUse.has(key)) throw new IdentityInUse(key);
      this.inUse.set(key, 'agent');
    }
    return { identity, key };
  }

  /**
   * `start`'s container: named, logged `agent.starting`, started with its restore's archive streamed in when there
   * is one (R11, R13; otherwise its documents copied in as ever), and its exit wired (`wireExit`) — a restartable
   * agent's crash keeps its member, suspended, for its restart (patterns-phase-3 R12); a restart's container not
   * yet online leaves its member to the restart that started it.
   */
  private launchContainer(
    record: AgentRecord,
    channel: Channel,
    container: string,
    imageTag: string,
    launch: PreparedLaunch,
    restored: RestoredLaunch | undefined,
    volumes: {
      readonly channelVolume: string;
      readonly spaces: readonly { readonly name: string; readonly volume: string }[];
    },
  ): Promise<{ readonly detail: string; readonly logTail: boolean }> {
    const { runtime, logger } = this.props;
    const timeZone = containerTimeZone(hostResolvedTimeZone());
    if (!timeZone.host)
      logger.warn('agent.time_zone_unknown', {
        container,
        given: timeZone.zone,
        resolved: hostResolvedTimeZone() ?? null,
      });
    logger.info('agent.starting', {
      channel: channel.name,
      recipe: launch.recipe.id,
      image: launch.image.name,
      tag: imageTag,
      container,
      member: launch.name,
      documents: launch.documents.map((d) => d.path),
    });
    const { exited } = runtime.start({
      name: container,
      image: imageTag,
      env: {
        [AgentEnv.harnessUrl]: `http://${runtime.hostAddress}:${String(this.props.daemonPort())}`,
        [AgentEnv.agentToken]: record.token,
        // The host's zone, so the agent's clock reads the server's local date (time-zone.ts).
        [AgentEnv.timeZone]: timeZone.zone,
      },
      logFile: record.logFile,
      // A restore streams the documents in its own archive (R11, R13); otherwise they are copied in as ever.
      files: restored?.archive === undefined ? launch.documents.map((d) => ({ path: d.path, content: d.content })) : [],
      ...(restored?.archive === undefined ? {} : { archive: restored.archive }),
      channelVolume: volumes.channelVolume,
      // Its private spaces alone, each at /spaces/<name> (model-training-team R29).
      ...(volumes.spaces.length === 0 ? {} : { spaces: volumes.spaces }),
      // Its team's workspace at /repo in its mode (coding-team R8, R9).
      // The mount alone: the run names the runs' folder, not anything of the container (coding-team R3).
      ...(launch.workspace === undefined
        ? {}
        : {
            workspace: {
              volume: launch.workspace.volume,
              path: launch.workspace.path,
              readOnly: launch.workspace.readOnly,
            },
          }),
      // coding-agent R13: the single coding agent's container limits, from its recipe's folderTask; a coding team
      // member's the same, from its memberTask (coding-team R34); a workspace team's folder member, its director, R4's.
      ...(launch.image.manifest.folder === true && launch.workspace !== undefined
        ? { director: true as const }
        : containerLimits(record.recipe.folderTask ?? record.recipe.memberTask)),
    });
    return this.wireExit(record, channel, container, exited);
  }

  /**
   * `start`'s check, once its record has joined the channel: the daemon or its channel began to stop between the
   * join and here starts nothing (portal-demo-stop R2) — the stop has already listed the agents to stop — so the
   * record and its identity are given back and its modules released, as they would be by its own exit.
   */
  private checkNotClosingAfterHandover(
    record: AgentRecord,
    channel: Channel,
    key: string | null,
    container: string,
  ): void {
    if (!this.closing && !this.channelStopDeadlines.has(channel.name)) return;
    this.records.delete(record.token);
    if (key !== null) this.inUse.delete(key);
    this.releaseModules(record);
    record.folder?.release();
    record.launch.dataFolder?.hold.leave();
    throw new AgentStartFailed(
      container,
      this.closing ? 'the daemon is stopping' : `channel ${channel.name} is stopping`,
    );
  }

  /**
   * `start`'s finish, once the agent is online: `agent.resumed` logged when a restore found something, whether it
   * may send the channel's files off the machine decided (R7), the channel's memory taint recorded if it keeps
   * memory (R25), and its sink told it is online. A failure here leaves the agent online: caught, the record is
   * stopped at once and the stop awaited, so a throw from start always means no agent is online (the s1 review's
   * R1-DESIGN-014).
   */
  private async finishStart(
    record: AgentRecord,
    channel: Channel,
    key: string | null,
    modules: LaunchModules,
    restored: RestoredLaunch | undefined,
  ): Promise<void> {
    try {
      await this.finishStartInner(record, channel, key, modules, restored);
    } catch (error) {
      await this.stopRecord(record, 'failed after coming online', 'kill');
      throw error;
    }
  }

  private async finishStartInner(
    record: AgentRecord,
    channel: Channel,
    key: string | null,
    modules: LaunchModules,
    restored: RestoredLaunch | undefined,
  ): Promise<void> {
    if (record.persisted !== undefined && restored?.pointer !== undefined) {
      this.props.logger.info('agent.resumed', {
        identity: key,
        handle: record.handle,
        savedAt: restored.pointer.savedAt,
        generation: restored.pointer.generation,
        bytes: Object.values(restored.pointer.assets).reduce((n, a) => n + a.bytes, 0),
        files: Object.values(restored.pointer.assets).reduce((n, a) => n + a.files, 0),
        imageChanged: restored.imageChanged,
      });
    }
    // A cloud-granted agent onto a space holding any file may send those files off the machine (agent-files R7).
    record.exposesFiles = exposesFiles(
      modules.cloudGranted,
      modules.cloudGranted ? (await this.props.files.usage(channel.name)).entries : 0,
    );
    // A channel an agent that keeps memory has been on is memory-tainted until the daemon stops (extension-modules R25).
    if (record.keepsMemory) this.memoryChannels.add(channel);
    record.sink.announced(
      present(record.announcement, "the now-online record's first status message"),
      record.resumed,
      record.exposesFiles ? true : undefined,
    );
  }

  private async start(
    launch: PreparedLaunch,
    channel: Channel,
    sink: OnlineSink,
    rejoin?: string,
    abandon?: AbortSignal,
  ): Promise<OnlineAgent> {
    const phase = (p: OnlinePhase, detail: string): void => {
      sink.phase(p, detail);
    };
    const { runtime, logger } = this.props;
    const { recipe, modules } = launch;

    // A launch onto a channel that is stopping starts nothing (portal-demo-stop R2).
    if (this.channelStopDeadlines.has(channel.name))
      throw new AgentStartFailed(launch.name ?? recipe.id, `channel ${channel.name} is stopping`);
    const { identity, key } = this.reserveIdentity(channel, launch);
    let handedOver = false;
    let folder: HeldFolder | undefined;
    const acquired: string[] = [];
    // A launch in progress, and the models it will ask servers for, are counted from here (portal-demo-stop R1, R3), and
    // its channel's stop waits for it (R2).
    const models = localModels(launch);
    count(this.launchingOn, channel.name, 1);
    for (const m of models) count(this.modelHolds, m, 1);
    const endJob = this.beginLaunch(channel.name);
    try {
      // coding-agent R10: a folder member's folder held from here; given back below unless its record takes it.
      folder = await this.holdLaunchFolder(launch, channel);
      // Confines the container to the daemon's port before it exists; a runtime that cannot throws, and nothing starts.
      phase('container_runtime', await runtime.ensureReady(this.props.daemonPort()));
      if (this.isClosing()) throw new AgentStartFailed(launch.name ?? recipe.id, 'the daemon is stopping');

      const { chatModel, embedding, engineTools } = await this.prepareModels(launch, channel, phase);
      if (this.isClosing()) throw new AgentStartFailed(launch.name ?? recipe.id, 'the daemon is stopping');
      const { ensured, channelVolume, spaces } = await this.prepareImageAndSpace(launch, channel, phase, acquired);
      if (this.isClosing()) throw new AgentStartFailed(launch.name ?? recipe.id, 'the daemon is stopping');
      const imageTag = ensured.tag;

      // The container is named before the agent picks its handle; the daemon log
      // (agent.connected) maps one to the other.
      const container = `asha-${channel.name}-${recipe.id}-${randomBytes(3).toString('hex')}`;
      await mkdir(this.props.agentLogsDir, { recursive: true });

      // Saved state (agent-persistence R3, R11–R13): checked, then restored between create and start.
      const restored =
        identity === null ? undefined : await this.restoreFor(identity, launch, ensured, container, channel);
      if (this.isClosing()) throw new AgentStartFailed(launch.name ?? recipe.id, 'the daemon is stopping');

      const { record, online } = this.buildAgentRecord({
        launch,
        channel,
        sink,
        rejoin,
        chatModel,
        embedding,
        engineTools,
        acquired,
        container,
        restored,
        identity,
        key,
        folder,
        imageTag,
      });
      // From here the record holds the identity and the modules it acquired; its exit handler releases them — the
      // modules once, when its exit is seen or treated as gone (extension-modules R34).
      handedOver = true;
      this.checkNotClosingAfterHandover(record, channel, key, container);
      const gone = this.launchContainer(record, channel, container, imageTag, launch, restored, {
        channelVolume,
        spaces,
      });
      record.gone = gone;
      await this.awaitOnline(online, gone, recipe, abandon, record, container);
      logger.info('agent.online', { handle: record.handle, channel: channel.name, container });
      // What a solo agent may have written to the space is no failed team launch's to remove.
      if (launch.team === null) this.launchSpaces.delete(channel.name);
      await this.finishStart(record, channel, key, modules, restored);
      return describe(record);
    } finally {
      count(this.launchingOn, channel.name, -1);
      for (const m of models) count(this.modelHolds, m, -1);
      endJob();
      if (!handedOver && key !== null) this.inUse.delete(key);
      if (!handedOver) folder?.release();
      // Modules acquired before the record held them: released here, once each.
      if (!handedOver) for (const module of acquired) await this.props.modules.host.release(module, channel.name);
    }
  }

  /**
   * A persisted launch's saved state (R3, R9, R11–R13): its pointer checked against the image (another image refused,
   * another schema refused, another source resumed and said), the store walked and every asset's sha256 checked, the
   * record of unsaved deliveries sorted into what is re-sent, and the restore archive with the documents R13 adds.
   */
  private async restoreFor(
    identity: AgentIdentity,
    launch: PreparedLaunch,
    ensured: EnsuredImage,
    container: string,
    channel: Channel,
  ): Promise<RestoredLaunch> {
    const { state, logger } = this.props;
    const key = identityKey(identity);
    const schema = launch.image.manifest.stateSchema === null ? 'none' : String(launch.image.manifest.stateSchema);
    const source = ensured.labels[SOURCE_LABEL] ?? '';
    await state.guard();
    const pointer = await state.readAgentPointer(identity);
    const dir = state.agentDir(identity);
    let imageChanged = false;
    if (pointer !== undefined) {
      if (pointer.image !== launch.image.name)
        throw new StateImageMismatch(key, pointer.image, launch.image.name, resetCommand(identity));
      if (pointer.schema !== schema) throw new StateSchemaChanged(key, pointer.schema, schema, resetCommand(identity));
      imageChanged = pointer.source !== source;
      await state.verify(dir, pointer);
    }
    const pending = await state.pending(identity);
    const plan = await planResends({
      key,
      pending,
      lastDelivery: pointer?.lastDelivery ?? null,
      daemonStartedAt: this.props.daemonStartedAt,
      logger,
    });
    let archive: (() => AsyncIterable<Uint8Array>) | undefined;
    if (pointer !== undefined) {
      const restore = await restoreArchive({
        state,
        dir,
        pointer,
        documents: launch.documents,
        mtime: Math.floor(this.props.clock().getTime() / 1_000),
      });
      if (restore.added.length > 0) logger.info('state.documents_added', { identity: key, paths: restore.added });
      if (restore.skipped.length > 0)
        logger.warn('state.documents_skipped', { identity: key, paths: restore.skipped, reason: 'over_bound' });
      archive = restore.archive;
    }
    const make = (record: AgentRecord): PersistedAgent =>
      new PersistedAgent({
        identity,
        key,
        assets: launch.recipe.persist,
        state,
        runtime: this.props.runtime,
        logger,
        clock: this.props.clock,
        daemonStartedAt: this.props.daemonStartedAt,
        pending,
        pointer,
        recipe: launch.recipe.id,
        ladder:
          launch.recipe.ladder === null
            ? null
            : { id: launch.recipe.ladder.id, model: present(launch.recipe.model, "a laddered recipe's rung model") },
        image: { name: launch.image.name, source, schema },
        container,
        channel,
        handle: () => record.handle,
        closing: () => this.closing || this.channelStopDeadlines.has(channel.name),
        stopDeadlines: () => this.stopDeadlines ?? this.channelStopDeadlines.get(channel.name),
      });
    return {
      make,
      pointer,
      plan,
      archive,
      imageChanged,
      resumed: pointer === undefined ? undefined : { savedAt: pointer.savedAt, previousHandle: pointer.handle },
    };
  }
}

/** Why a reset or an erase was refused before anything was removed (R5, R16). */
export type StateRefusal = { readonly ok: false; readonly reason: StateRefusalReason; readonly detail: string };

/**
 * Saved state's routes, as the supervisor answers them (R5, R16): what is saved, a reset, and a per-user erase. A
 * reset or an erase naming an identity or a channel that is online — or an identity being erased — is refused,
 * removing nothing.
 */
export class StateOperations {
  constructor(
    private readonly props: AgentSupervisorProps,
    /**
     * Keys of identities in use (online, launching, stopping) or being erased; whether a channel is online — anything on
     * it or launching onto it, a persistence published there, or a reset of it running; and the channel's persistence
     * lock, taken for a reset while it runs (it is free whenever the channel is not online), its release returned.
     */
    private readonly usage: {
      readonly inUse: Map<string, 'agent' | 'erase'>;
      readonly channelBusy: (channel: string) => boolean;
      /** The first channel, by name, that is online as channelBusy reads one: what a reset of all is refused for. */
      readonly anyChannelBusy: () => string | undefined;
      readonly holdChannel: (channel: string) => () => void;
      /** The supervisor's staged contexts, which an erase's staging holds like a launch's (debt D322). */
      readonly stagedContexts: StagedContexts;
      /** The first channel, by name, a team is online on or launching onto (team-notes R15); undefined when none. */
      readonly teamOnline: (team: string) => string | undefined;
    },
  ) {}

  /**
   * What is saved, by identity and channel (`GET /v1/state`, R5), each agent workspace an erase of one user reaches
   * marked `erasable`, by the erase's own check (`erasedAssets`; ruling R197).
   */
  async list(): Promise<StateListResponse> {
    const listed = await this.props.state.list();
    const reached = await this.erasedAssets(listed.assets.filter((a) => a.kind === 'agent'));
    const erasable = new Set(reached.flatMap((a) => (a.asset === 'workspace' ? [a.identity] : [])));
    return {
      ...listed,
      assets: listed.assets.map((a) =>
        a.kind === 'agent' && a.asset === 'workspace' && erasable.has(a.identity) ? { ...a, erasable: true } : a,
      ),
    };
  }

  /** Removes exactly what the selector names, or refuses: `online`, `nothing_matches` (R5). */
  async reset(
    selector: StateSelector,
  ): Promise<{ readonly ok: true; readonly removed: readonly StateRemoved[] } | StateRefusal> {
    const { busy, agents, channels } = await this.busy(selector);
    if (busy !== undefined) return { ok: false, reason: 'online', detail: busy };
    // Held in use while it runs, set in the same tick as the check: a launch that starts meanwhile is refused
    // identity_in_use rather than reading a pointer the reset then deletes (the completion review, finding 7). Each
    // channel it names is held the same way, by its persistence lock: a team launched meanwhile waits for the reset to
    // end before it reads the channel's pointer (the cleanup review's R1-DESIGN-002).
    for (const identity of agents) this.usage.inUse.set(identity, 'erase');
    const released = channels.map((channel) => this.usage.holdChannel(channel));
    try {
      // R30: a channel's reset, or a whole one, removes its jobs too, first — a refusal names the job, nothing removed.
      let jobs: readonly StateRemoved[] = [];
      if ('all' in selector || selector.name === undefined) {
        const reset = await this.props.jobs.reset('all' in selector ? { all: true } : { channel: selector.channel });
        if (!reset.ok) return { ok: false, reason: 'online', detail: reset.detail };
        jobs = reset.removed.map((j) => ({
          kind: 'channel' as const,
          identity: `${j.channel}/${j.id}`,
          asset: 'job' as const,
          bytes: j.bytes,
        }));
      }
      await this.removeRunModels(selector);
      const removed = await this.props.state.reset(selector);
      if (removed === 'nothing_matches') {
        if (jobs.length > 0) return { ok: true, removed: jobs };
        return { ok: false, reason: 'nothing_matches', detail: `nothing saved matches ${describeSelector(selector)}` };
      }
      return { ok: true, removed: [...removed, ...jobs] };
    } finally {
      for (const identity of agents) if (this.usage.inUse.get(identity) === 'erase') this.usage.inUse.delete(identity);
      for (const release of released) release();
    }
  }

  /** A channel's run models go with its state (model-training-team R33), every channel's at a reset of all. */
  private async removeRunModels(selector: StateSelector): Promise<void> {
    if ('all' in selector) await this.props.runModels.removeAll();
    else if (selector.name === undefined) await this.props.runModels.removeChannel(selector.channel);
  }

  /**
   * R16's erase, checked before it begins: every identity the selector names whose saved state holds memory, and
   * every one whose saved /workspace its recorded image can erase (docs/plans/chat.md 5.13, ruling R74), each offline
   * and not being erased (else `online`, nothing erased for any), or `nothing_matches`. The returned run erases each
   * in turn, holding it in use until it finishes, and reports every event.
   */
  async prepareErase(
    selector: { readonly channel: string; readonly name?: string; readonly team?: string },
    user: string,
  ): Promise<
    StateRefusal | { readonly ok: true; readonly run: (write: (event: StateEraseEvent) => void) => Promise<void> }
  > {
    const listed = await this.props.state.list();
    const agentOf = (identity: string) => identity.split('/');
    const named = await this.erasedAssets(
      listed.assets.filter((a) => a.kind === 'agent' && matchesAgent(agentOf(a.identity), selector)),
    );
    const erasedWorkspaces = new Set(named.flatMap((a) => (a.asset === 'workspace' ? [a.identity] : [])));
    // The channel's transcript holds the user's lines whatever agent is named (docs/plans/archive/inspectable-logs.md R6 (c)).
    const transcribed = listed.assets.some(
      (a) => a.kind === 'channel' && a.asset === 'transcript' && a.identity === selector.channel,
    );
    // The user's notes file of the channel in every team, without name= (docs/plans/archive/team-notes.md R16).
    const noted = selector.name === undefined ? userNotesOf(listed.assets, selector.channel, user) : [];
    // Agents whose only saved state is a workspace the erase does not reach are answered with their `kept` lines,
    // not as nothing saved (ruling R197).
    const keptWorkspace = listed.assets.some(
      (a) =>
        a.kind === 'agent' &&
        a.asset === 'workspace' &&
        !erasedWorkspaces.has(a.identity) &&
        matchesAgent(agentOf(a.identity), selector),
    );
    if (named.length === 0 && !transcribed && noted.length === 0 && !keptWorkspace)
      return { ok: false, reason: 'nothing_matches', detail: `nothing saved matches ${describeSelector(selector)}` };
    const team = this.teamOnlineOf(noted.map(teamOfNotes));
    if (team !== undefined) return { ok: false, reason: 'online', detail: team };
    for (const a of named)
      if (this.usage.inUse.has(a.identity))
        return { ok: false, reason: 'online', detail: `${a.identity} is online; stop it first (asha --stop)` };
    // Held in use for the whole erase: a launch is refused identity_in_use, a reset or a second erase as online.
    for (const a of named) this.usage.inUse.set(a.identity, 'erase');
    // An unreadable identity is not erased and not "kept": a reset is its remedy, and --list-state shows it.
    // A transcript is not kept: the user's lines are erased from it (R6 (c)); nor a workspace the erase reaches.
    const kept = listed.assets.flatMap((a) =>
      a.asset !== 'unreadable' &&
      a.asset !== 'transcript' &&
      a.asset !== 'uploads' &&
      a.asset !== 'notes' &&
      ((a.kind === 'agent' &&
        a.asset === 'workspace' &&
        !erasedWorkspaces.has(a.identity) &&
        matchesAgent(agentOf(a.identity), selector)) ||
        (a.kind === 'channel' && selector.name === undefined && a.identity === selector.channel))
        ? [{ ...a, asset: a.asset }]
        : [],
    );
    return {
      ok: true,
      run: async (write) => {
        const eraseTranscript = () => {
          if (!transcribed) return;
          const erased = this.props.state.eraseTranscript(selector.channel, user);
          this.props.logger.info('state.transcript_erased', { channel: selector.channel, ...erased });
          write({ type: 'transcript_erased', channel: selector.channel, ...erased });
        };
        try {
          try {
            for (const a of named) {
              const [channel, team, name] = agentOf(a.identity) as [string, string, string];
              write(await this.eraseOne({ channel, team: team === '-' ? null : team, name }, user, a.asset));
              this.usage.inUse.delete(a.identity);
            }
          } catch (error) {
            // The transcript needs no container: a memory erase that throws (colima not ready, a build failing) still
            // takes the user's lines out of it, and the failure goes on to the caller (the completion review's F3). A
            // transcript erase that fails too is logged here, so neither failure is lost (unit-test review R1-SEM-002).
            try {
              eraseTranscript();
            } catch (transcriptError) {
              this.props.logger.error('state.transcript_erase_failed', {
                channel: selector.channel,
                error: transcriptError,
              });
            }
            throw error;
          }
          for (const k of kept) write({ type: 'kept', kind: k.kind, identity: k.identity, asset: k.asset });
          eraseTranscript();
          if (noted.length > 0)
            for (const r of await this.props.state.eraseNotes(selector.channel, user))
              write({ type: 'notes_erased', team: r.team, channel: selector.channel, notes: r.notes, bytes: r.bytes });
          write({ type: 'erase_done' });
        } finally {
          for (const a of named) if (this.usage.inUse.get(a.identity) === 'erase') this.usage.inUse.delete(a.identity);
        }
      },
    };
  }

  /**
   * Of an agent's saved assets the selector names, those an erase of one user reaches, one an identity: its memory,
   * or else its workspace when the image it was saved by declares `eraseUser` and does not keep memory
   * (docs/plans/chat.md 5.13, ruling R74; by ruling R170 a memory image's erase mode promises /memory alone, so its
   * workspace stays kept). Never throws for an image: one no longer defined, or whose definition does not read, is
   * named too, and `eraseOne` answers it `erase_unsupported`, as memory's is (the review of T7, I1 and I2): its
   * workspace may hold a person's data, and saying nothing of it would leave that data unmentioned.
   */
  private async erasedAssets(
    assets: readonly StateAsset[],
  ): Promise<{ readonly identity: string; readonly asset: AgentAsset }[]> {
    const memories = new Set(assets.flatMap((a) => (a.asset === 'memory' ? [a.identity] : [])));
    const out: { identity: string; asset: AgentAsset }[] = [];
    for (const a of assets) {
      if (a.asset === 'memory') out.push({ identity: a.identity, asset: 'memory' });
      else if (a.asset === 'workspace' && !memories.has(a.identity) && (await this.erasesWorkspace(a.identity)))
        out.push({ identity: a.identity, asset: 'workspace' });
    }
    return out;
  }

  /**
   * Whether the image an agent's saved state was recorded with erases one user's /workspace, or cannot be read (see
   * erasedAssets).
   */
  private async erasesWorkspace(identity: string): Promise<boolean> {
    const [channel, team, name] = identity.split('/') as [string, string, string];
    const pointer = await this.props.state.readAgentPointer({ channel, team: team === '-' ? null : team, name });
    if (pointer === undefined) return false;
    try {
      const image = await this.props.definitions.image(pointer.image);
      return image.manifest.eraseUser && !image.manifest.keepsMemory;
    } catch {
      // Its failure is the erase's to say, named and logged there (`erase_unsupported`).
      return true;
    }
  }

  /**
   * `eraseOne`'s generation: its erased asset, /memory or /workspace, copied out and checked, without knowing its
   * layout, to be the current generation less exactly what the erase reported; only then promoted, with the other
   * asset carried over unchanged. Anything else keeps the previous generation byte-identical (its discard logged, never
   * allowed to replace the erase's own outcome) and says why. The user's unsaved messages removed from the record
   * either way, counted into `pendingRemoved` as soon as they are, so a later failure here still reports them.
   */
  private async eraseGeneration(props: {
    readonly identity: AgentIdentity;
    readonly user: string;
    readonly key: string;
    readonly asset: AgentAsset;
    readonly dir: string;
    readonly pointer: AgentPointer;
    readonly before: readonly TarEntry[];
    readonly reported: { readonly files: number; readonly bytes: number };
    readonly oneShot: OneShot;
    readonly pendingRemoved: { count: number };
    readonly failed: (reason: EraseFailureReason, error: unknown) => StateEraseEvent;
    readonly cleanupFailed: (what: string) => (error: unknown) => void;
  }): Promise<StateEraseEvent> {
    const {
      identity,
      user,
      key,
      asset,
      dir,
      pointer,
      before,
      reported,
      oneShot,
      pendingRemoved,
      failed,
      cleanupFailed,
    } = props;
    const { state, logger } = this.props;
    // Which asset, said only of a workspace: an event or a log line without it is memory's, as before (ruling R170).
    const which = asset === 'memory' ? {} : { asset };
    const gen = await state.begin(dir);
    let promoted = false;
    try {
      let copied: CopyOutcome = { ok: true };
      const after = await gen.writeTar(asset, ASSET_BOUNDS[asset], async (push) => {
        copied = await oneShot.copyOut(`/${asset}`, async (chunk) =>
          (await push(chunk)) === undefined ? 'more' : 'stop',
        );
      });
      const c = copied as CopyOutcome;
      // A workspace's failure names no entry: a person's file is named by a hash of the user (the review of T7, M1).
      const check = ERASE_CHECKS[asset];
      if (!after.ok) return failed('save_failed', new Error(check.bound(after)));
      if (!c.ok) return failed('save_failed', new Error(c.detail));
      const problem = check.subset(before, after.entries, reported);
      if (problem !== undefined) return failed('erase_not_subset', new Error(problem));
      const pending = await state.pending(identity);
      const { removed, written } = pending.remove((e) => e.kind === 'input' && e.user === user);
      const w = await written;
      if (!w.ok) return failed('save_failed', w.error);
      pendingRemoved.count = removed.length;
      if (reported.files === 0 && reported.bytes === 0) {
        logger.info('state.user_erased', { identity: key, ...which, files: 0, bytes: 0 });
        return { type: 'no_memory', identity: key, ...which, pendingMessages: removed.length };
      }
      // An agent that persists both loses neither: the asset not erased goes into the new generation as it was.
      for (const other of AGENT_ASSETS) {
        const record = pointer.assets[other];
        if (other !== asset && record !== undefined)
          await gen.writeBytes(other, await state.readAsset(dir, pointer, other), record.files);
      }
      await gen.promote<AgentPointer>(
        {
          kind: 'agent',
          recipe: pointer.recipe,
          image: pointer.image,
          source: pointer.source,
          schema: pointer.schema,
          lastDelivery: pointer.lastDelivery,
          handle: pointer.handle,
          ...(pointer.ladder === undefined ? {} : { ladder: pointer.ladder }),
        },
        key,
      );
      promoted = true;
      // The smaller asset is under its bound again, whatever the last checkpoint said (the completion review, finding 8).
      await state.setFull(dir, asset, false).catch(cleanupFailed('full.json'));
      logger.info('state.user_erased', { identity: key, ...which, files: reported.files, bytes: reported.bytes });
      return {
        type: 'erased',
        identity: key,
        ...which,
        files: reported.files,
        bytes: reported.bytes,
        pendingMessages: removed.length,
      };
    } catch (error) {
      return failed('save_failed', error);
    } finally {
      // A clean-up that fails is logged, never allowed to replace the erase's own outcome.
      if (!promoted) await gen.discard().catch(cleanupFailed('generation'));
    }
  }

  /**
   * One identity's erase (R16): the recorded image built as a launch builds it and its erase label re-checked; run
   * once over a copy of its saved `asset` — /memory or, for an image that erases one user's /workspace, that
   * (docs/plans/chat.md 5.13, ruling R74) — with no network, no environment and no --rm, bounded at 60 s; its one
   * stdout line read (at most 4 KiB); the asset copied out and checked, without knowing its layout, to be the current
   * generation less exactly what it reported; only then promoted. Anything else keeps the previous generation
   * byte-identical and says why. The container is removed on every path. The user's inputs are removed from the
   * agent's record of unsaved deliveries too. No event carries the user ID.
   */
  private async eraseOne(identity: AgentIdentity, user: string, asset: AgentAsset): Promise<StateEraseEvent> {
    const { state, runtime, logger } = this.props;
    const key = identityKey(identity);
    const which = asset === 'memory' ? {} : { asset };
    // The user's unsaved messages removed so far: said even when the asset's erase then fails (the completion
    // review, finding 9) — a box, not a plain variable, so `eraseGeneration` can update it once it knows.
    const pendingRemoved = { count: 0 };
    const failed = (reason: EraseFailureReason, error: unknown): StateEraseEvent => {
      logger.error('state.erase_failed', { identity: key, asset, reason, error });
      return { type: 'erase_failed', identity: key, reason, pendingMessages: pendingRemoved.count };
    };
    const cleanupFailed = (what: string) => (error: unknown) => {
      logger.error('state.cleanup_failed', { identity: key, what, error });
    };
    const pointer = await state.readAgentPointer(identity);
    if (pointer?.assets[asset] === undefined)
      return failed('save_failed', new Error(`its saved ${asset} went while the erase was waiting`));
    const dir = state.agentDir(identity);
    await state.verify(dir, pointer);
    // The recorded image, as a launch builds it (R12): its erase label, and its state schema, must fit what is saved.
    let image;
    try {
      image = await this.props.definitions.image(pointer.image);
    } catch (error) {
      // A workspace's image is named whatever its definition's failure (erasesWorkspace): each is its erase's own.
      if (error instanceof UnknownImage || asset === 'workspace') return failed('erase_unsupported', error);
      throw error;
    }
    await runtime.ensureReady(this.props.daemonPort());
    const staged = await stageAgentImage({
      root: this.props.root,
      image,
      stagingParent: this.props.stagingDir,
      contexts: this.usage.stagedContexts,
      ...(this.props.vendor === undefined ? {} : { vendor: this.props.vendor }),
    });
    let ensured: EnsuredImage;
    try {
      ensured = await runtime.ensureImage(staged.spec);
    } finally {
      await staged.cleanup();
    }
    if (ensured.labels[ERASE_USER_LABEL] !== 'true')
      return failed('erase_unsupported', new Error(`image ${ensured.tag} carries no ${ERASE_USER_LABEL}=true`));
    if ((ensured.labels[STATE_SCHEMA_LABEL] ?? 'none') !== pointer.schema)
      return failed(
        'erase_unsupported',
        new Error(
          `image ${ensured.tag} keeps state schema ${ensured.labels[STATE_SCHEMA_LABEL] ?? 'none'}, not the saved ${pointer.schema}`,
        ),
      );
    const assetFile = state.assetPath(dir, pointer, asset);
    const assetSize = await state.fileSize(assetFile);
    const before = await readStoredEntries(assetFile, asset, (file) => state.stream(file));
    const name = `asha-erase-${identity.channel}-${randomBytes(3).toString('hex')}`;
    const oneShot = runtime.oneShot({
      name,
      image: ensured.tag,
      args: ['erase-user', '--channel', identity.channel, '--user', user],
      logFile: join(this.props.agentLogsDir, `${name}.log`),
      archive: async function* () {
        yield* state.stream(assetFile, { start: 0, end: assetSize - 2 * TAR_BLOCK - 1 });
        yield Buffer.alloc(2 * TAR_BLOCK);
      },
      timeoutMs: ERASE_TIMEOUT_MS,
      maxStdoutBytes: ERASE_MAX_STDOUT_BYTES,
    });
    logger.info('state.erase_started', { identity: key, ...which });
    try {
      const run = await oneShot.run();
      if (run.kind === 'timeout')
        return failed('timeout', new Error(`the erase did not finish within ${String(ERASE_TIMEOUT_MS)} ms`));
      if (run.code !== 0) {
        const logFile = join(this.props.agentLogsDir, `${name}.log`);
        return failed('exit_nonzero', new Error(`the erase exited ${String(run.code)}; its log: ${logFile}`));
      }
      const reported = run.overflow ? undefined : parseErased(run.stdout);
      // The line is never quoted: an image could echo what it was given.
      if (reported === undefined)
        return failed(
          'bad_output',
          new Error(
            `the erase did not print exactly one {"erased":{"files":<n>,"bytes":<b>}} line within ${String(ERASE_MAX_STDOUT_BYTES)} bytes`,
          ),
        );
      return await this.eraseGeneration({
        identity,
        user,
        key,
        asset,
        dir,
        pointer,
        before,
        reported,
        oneShot,
        pendingRemoved,
        failed,
        cleanupFailed,
      });
    } finally {
      // Left behind, the container carries this home's label: the next network set-up removes it (R16).
      await oneShot.remove().catch(cleanupFailed('container'));
    }
  }

  /**
   * The first identity or channel the selector names that is online or being erased, if any; and the agent identities
   * and the channels it names.
   */
  private async busy(selector: StateSelector): Promise<{
    readonly busy: string | undefined;
    readonly agents: readonly string[];
    readonly channels: readonly string[];
  }> {
    const listed = await this.props.state.list();
    const identities = [
      ...listed.assets.map((a) => ({ kind: a.kind, identity: a.identity })),
      ...listed.pending.map((p) => ({ kind: 'agent' as const, identity: p.identity })),
    ];
    const online = (what: string) => ({
      busy: `${what} is online; stop it first (asha --stop)`,
      agents: [],
      channels: [],
    });
    // A team whose notes the reset would remove, online, is checked first (team-notes R15).
    const teams = identities.flatMap(({ kind, identity }) =>
      kind === 'team' && namedBy(selector, kind, identity) ? [teamOfNotes(identity)] : [],
    );
    const team = this.teamOnlineOf(teams);
    if (team !== undefined) return { busy: team, agents: [], channels: [] };
    const agents = new Set<string>();
    const channels = new Set<string>();
    for (const { kind, identity } of identities) {
      if (!namedBy(selector, kind, identity)) continue;
      switch (kind) {
        case 'agent':
          if (this.usage.inUse.has(identity)) return online(identity);
          agents.add(identity);
          break;
        case 'channel':
          if (this.usage.channelBusy(identity)) return online(`channel ${identity}`);
          channels.add(identity);
          break;
        case 'team':
          // Its team was checked first, above.
          break;
        default: {
          const unknown: never = kind;
          throw new Error(`unknown saved state kind: ${String(unknown)}`);
        }
      }
    }
    const whole = this.wholeChannel(selector);
    if (whole.busy !== undefined) return online(whole.busy);
    if (whole.hold !== undefined) channels.add(whole.hold);
    return { busy: undefined, agents: [...agents], channels: [...channels] };
  }

  /**
   * The refusal's detail for the first of `teams`, by name, that is online or launching (docs/plans/archive/team-notes.md
   * R15): `team <team> is online on channel <c>; stop it first (asha --stop)`; undefined when none is.
   */
  private teamOnlineOf(teams: readonly string[]): string | undefined {
    for (const team of [...new Set(teams)].sort(byCodeUnit)) {
      const channel = this.usage.teamOnline(team);
      if (channel !== undefined) return `team ${team} is online on channel ${channel}; stop it first (asha --stop)`;
    }
    return undefined;
  }

  /**
   * `--reset-state notes=<team>` (team-notes R15): every notes file of the team, refused `online` while the team is,
   * `nothing_matches` when it has none.
   */
  async resetNotes(
    team: string,
  ): Promise<{ readonly ok: true; readonly removed: readonly StateRemoved[] } | StateRefusal> {
    const busy = this.teamOnlineOf([team]);
    if (busy !== undefined) return { ok: false, reason: 'online', detail: busy };
    const removed = await this.props.state.resetNotes(team);
    if (removed === 'nothing_matches')
      return { ok: false, reason: 'nothing_matches', detail: `nothing saved matches notes=${team}` };
    return { ok: true, removed };
  }

  /**
   * A channel named whole is online with nothing saved there too — an agent on it may start or resume the jobs the
   * reset removes (resource-scheduler R30) — and is held while the reset runs; a reset of all is refused while any
   * channel is online (the late short review's R1-RELIABILITY-001). The channel online, or the channel to hold.
   */
  private wholeChannel(selector: StateSelector): { readonly busy?: string; readonly hold?: string } {
    if ('all' in selector) {
      const online = this.usage.anyChannelBusy();
      return online === undefined ? {} : { busy: `channel ${online}` };
    }
    if (selector.name !== undefined) return {};
    if (this.usage.channelBusy(selector.channel)) return { busy: `channel ${selector.channel}` };
    return { hold: selector.channel };
  }
}

/**
 * Whether a saved identity, an agent's, a channel's or a team's notes file, is named by a reset's selector, as
 * StateStore.reset removes them (docs/plans/archive/team-notes.md R15 for the notes).
 */
function namedBy(selector: StateSelector, kind: StateAsset['kind'], identity: string): boolean {
  switch (kind) {
    case 'team': {
      // A team's notes (team-notes R15): every file by `all`, a channel's user files by `channel=`, none by `name=`.
      if ('all' in selector) return true;
      const [, scope, channel] = identity.split('/');
      return selector.name === undefined && scope === 'user' && channel === selector.channel;
    }
    case 'channel':
      return 'all' in selector || (selector.name === undefined && identity === selector.channel);
    case 'agent':
      return 'all' in selector || matchesAgent(identity.split('/'), selector);
    default: {
      const unknown: never = kind;
      throw new Error(`unknown saved state kind: ${String(unknown)}`);
    }
  }
}

/**
 * The identities of a user's notes files of a channel, one a team, among saved state's assets (team-notes R16): a
 * corrupt one, listed `unreadable`, too — the erase removes it whole (the completion review's CR-1).
 */
function userNotesOf(assets: readonly StateAsset[], channel: string, user: string): string[] {
  const key = userKey(channel, user);
  return assets.flatMap((a) =>
    a.kind === 'team' &&
    (a.asset === 'notes' || a.asset === 'unreadable') &&
    a.identity.endsWith(`/user/${channel}/${key}`)
      ? [a.identity]
      : [],
  );
}

/** The team of a notes file's identity, `<team>/server` or `<team>/user/<channel>/<key>` (team-notes R15). */
function teamOfNotes(identity: string): string {
  return present(identity.split('/')[0], `the team of notes ${identity}`);
}

/** Whether an agent identity's parts (`channel`, `team or -`, `name`) are named by a selector. */
function matchesAgent(parts: readonly string[], selector: StateSelector): boolean {
  if ('all' in selector) return true;
  const [channel, team, name] = parts;
  if (channel !== selector.channel) return false;
  if (selector.name === undefined) return true;
  return name === selector.name && team === (selector.team ?? '-');
}

/** A selector as the CLI would type it. */
function describeSelector(selector: StateSelector): string {
  if ('all' in selector) return 'all';
  return [
    `channel=${selector.channel}`,
    ...(selector.name === undefined ? [] : [`name=${selector.name}`]),
    ...(selector.team === undefined ? [] : [`team=${selector.team}`]),
  ].join(' ');
}

/** Bound on one erase's one-shot container (R16). */
const ERASE_TIMEOUT_MS = 60_000;
/** The most of a one-shot's stdout the daemon reads (R16). */
const ERASE_MAX_STDOUT_BYTES = 4 * 1024;

/** The messages of a launch's plan an erase dropped, when it dropped none. */
const NOTHING_DROPPED: ReadonlySet<string> = new Set();

/** What the offline part of an erase of a thread found: each record's outcome, and the records that could not be listed. */
interface OfflineErase {
  readonly outcomes: readonly (number | undefined)[];
  readonly unlisted: number;
}

/** The answer of an erase that waited THREAD_ERASE_MAX_MS for the erases before it, in vain: one record counted as failed. */
const EARLIER_ERASE_NOT_ENDED: OfflineErase = { outcomes: [], unlisted: 1 };

/** The erase mode's one line, `{"erased":{"files":<n>,"bytes":<b>}}` and its newline, exactly; undefined otherwise. */
export function parseErased(stdout: string): { readonly files: number; readonly bytes: number } | undefined {
  const m = /^\{"erased":\{"files":(0|[1-9]\d{0,9}),"bytes":(0|[1-9]\d{0,15})\}\}\n?$/.exec(stdout);
  return m === null ? undefined : { files: Number(m[1]), bytes: Number(m[2]) };
}

/** One entry of an erase's result that breaks the subset check, and which part of the check it breaks. */
interface SubsetFinding {
  readonly name: string;
  readonly check: 'new' | 'type' | 'mode' | 'changed';
  /** For `type`: what the entry was and is. */
  readonly types?: readonly [TarEntry['type'], TarEntry['type']];
}

/**
 * The entries of an erase's result that are not in the generation before it as they were: new, of another kind, a
 * file whose mode (its executable bit, all a normalised tar keeps of it) or sha256 changed. Times are not compared:
 * a copy may carry other mtimes for the same file (ruling R201).
 */
function subsetFindings(before: readonly TarEntry[], after: readonly TarEntry[]): SubsetFinding[] {
  const was = new Map(before.map((e) => [e.name, e]));
  return after.flatMap((e): SubsetFinding[] => {
    const b = was.get(e.name);
    if (b === undefined) return [{ name: e.name, check: 'new' }];
    if (b.type !== e.type) return [{ name: e.name, check: 'type', types: [b.type, e.type] }];
    if (b.type !== 'file' || e.type !== 'file') return [];
    if ((b.executable === true) !== (e.executable === true)) return [{ name: e.name, check: 'mode' }];
    return b.sha256 === e.sha256 ? [] : [{ name: e.name, check: 'changed' }];
  });
}

/** What the files and bytes gone from `before` are against what the image reported; undefined when equal. */
function removedProblem(
  before: readonly TarEntry[],
  after: readonly TarEntry[],
  reported: { readonly files: number; readonly bytes: number },
): string | undefined {
  const kept = new Set(after.map((e) => e.name));
  const gone = before.filter((e): e is Extract<TarEntry, { type: 'file' }> => e.type === 'file' && !kept.has(e.name));
  const files = gone.length;
  const bytes = gone.reduce((n, e) => n + e.size, 0);
  if (files !== reported.files || bytes !== reported.bytes)
    return `${String(files)} files and ${String(bytes)} bytes were removed, and the erase reported ${String(reported.files)} and ${String(reported.bytes)}`;
  return undefined;
}

/**
 * Checks an erase's result against the generation before it, knowing nothing of the image's layout (R16): every
 * entry after must be before, the same kind, a file with the same mode and sha256; and the files and bytes before
 * and not after must be exactly what the image reported. Undefined when it holds; else what does not, naming the
 * first entry that breaks it.
 */
export function subsetProblem(
  before: readonly TarEntry[],
  after: readonly TarEntry[],
  reported: { readonly files: number; readonly bytes: number },
): string | undefined {
  const [first] = subsetFindings(before, after);
  if (first !== undefined)
    switch (first.check) {
      case 'new':
        return `${first.name} is new`;
      case 'type':
        return `${first.name} changed from a ${first.types?.[0] ?? ''} to a ${first.types?.[1] ?? ''}`;
      case 'mode':
        return `${first.name} changed its mode`;
      case 'changed':
        return `${first.name} changed`;
      default: {
        const unknown: never = first.check;
        throw new Error(`unknown subset check: ${String(unknown)}`);
      }
    }
  return removedProblem(before, after, reported);
}

/**
 * subsetProblem's check, said without any entry's name: how many entries break which part of it. A workspace's file
 * is named by a hash of its user alone, the same on every channel (the review of T7, M1).
 */
function namelessSubsetProblem(
  before: readonly TarEntry[],
  after: readonly TarEntry[],
  reported: { readonly files: number; readonly bytes: number },
): string | undefined {
  const found = subsetFindings(before, after);
  if (found.length === 0) return removedProblem(before, after, reported);
  const count = (check: SubsetFinding['check']) => found.filter((f) => f.check === check).length;
  const parts = [
    [count('new'), 'entries are new'],
    [count('type'), 'entries changed kind'],
    [count('mode'), 'files changed their mode'],
    [count('changed'), 'files changed'],
  ] as const;
  const said = parts.flatMap(([n, what]) => (n === 0 ? [] : [`${String(n)} ${what}`])).join(', ');
  return `${said}: the copy is not the saved workspace less what the erase reported`;
}

/**
 * How an erase of each asset says a failed check: memory's names the entry (its directories are the image's own
 * keys); a workspace's names none, its files being named by a hash of their user (the review of T7, M1).
 */
const ERASE_CHECKS: Readonly<
  Record<
    AgentAsset,
    {
      readonly bound: (failure: { readonly entry: string; readonly detail: string }) => string;
      readonly subset: typeof subsetProblem;
    }
  >
> = {
  memory: { bound: (f) => `${f.entry}: ${f.detail}`, subset: subsetProblem },
  workspace: { bound: (f) => f.detail, subset: namelessSubsetProblem },
};

/** Resolves at `deadline` (ms since the epoch; never for +Infinity); cancelled with the returned function. */
function sleepUntil(deadline: number): { readonly done: Promise<void>; readonly cancel: () => void } {
  if (!Number.isFinite(deadline)) return { done: new Promise<void>(() => undefined), cancel: () => undefined };
  let timer: NodeJS.Timeout | undefined;
  const done = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, Math.max(0, deadline - Date.now()));
  });
  return {
    done,
    cancel: () => {
      clearTimeout(timer);
    },
  };
}

/** R7's refusal: a cloud-granted launch onto a channel whose saved state held memory; undefined otherwise. */
export function egressRefusal(
  channel: string,
  cloudGranted: boolean,
  tainted: boolean,
): MemoryEgressForbidden | undefined {
  if (cloudGranted && tainted) return new MemoryEgressForbidden(channel);
  return undefined;
}

/** A chat call's statistics when no request reached a model: its server could not be started again (idle-shutdown R2). */
/**
 * A remote caller's bound on generated tokens (the web plan cloud-connect-inference, R40): the entry's own, its output
 * figure `serve.output.tokens` (model-ladder R28), or DEFAULT_MAX_TOKENS when it records none. No recipe narrows it.
 */
function remoteMaxTokens(entry: ChatModelEntry): number {
  return entry.serve.output?.tokens ?? DEFAULT_MAX_TOKENS;
}

const NO_STATS: ChatStats = { ttfcMs: null, chunks: 0, promptTokens: null, completionTokens: null, cachedTokens: null };

/** Why a call stopped waiting for its model's server to start: the reason and detail it ends with (idle-shutdown R2). */
interface GaveUp {
  readonly reason: ModelFailureReason;
  readonly detail: string;
}

/**
 * `leasing`'s lease, or why the call gave up on it first — the agent's exit (`unavailable`, ABANDONED), its request
 * closing (`timeout`, REQUEST_CLOSED), or `boundMs` passing (`timeout`): CHAT_QUEUE_BOUND_MS, or a chat entry's own
 * firstChunkBoundMs (model-builds R25). The same reasons and order a chat call that reached its model ends with. A
 * failure to start rejects, as `leasing` does.
 */
async function leaseWithin(
  leasing: Promise<ModelLease>,
  stops: { readonly abandon: AbortSignal; readonly requestClosed?: AbortSignal },
  boundMs: number,
): Promise<ModelLease | GaveUp> {
  let timer: NodeJS.Timeout | undefined;
  let check: (() => void) | undefined;
  const gaveUp = new Promise<GaveUp>((resolve) => {
    check = () => {
      if (stops.abandon.aborted) resolve({ reason: 'unavailable', detail: ABANDONED });
      else if (stops.requestClosed?.aborted === true) resolve({ reason: 'timeout', detail: REQUEST_CLOSED });
    };
    stops.abandon.addEventListener('abort', check);
    stops.requestClosed?.addEventListener('abort', check);
    check();
    timer = setTimeout(() => {
      resolve({
        reason: 'timeout',
        detail: `its model's server did not start within the queue bound of ${String(boundMs)} ms`,
      });
    }, boundMs);
  });
  try {
    return await Promise.race([leasing, gaveUp]);
  } finally {
    clearTimeout(timer);
    const listener = present(check, 'the stop check');
    stops.abandon.removeEventListener('abort', listener);
    stops.requestClosed?.removeEventListener('abort', listener);
  }
}

/** How a module call ended, as its transcript line says it (inspectable-logs R3): ok and its result, or why not. */
function moduleCallEnd(ended: ModuleCallResponse | { readonly thrown: string }): {
  readonly outcome: string;
  readonly result?: unknown;
  readonly detail?: string;
} {
  if ('thrown' in ended) return { outcome: 'internal', detail: ended.thrown };
  if (ended.ok) return { outcome: 'ok', result: ended.result };
  return { outcome: ended.reason, detail: ended.detail };
}

/**
 * The model a record's chat calls go to, as a log line and the telemetry name it: a catalogue id, `<module>/<name>`,
 * or {@link NO_MODEL} for a recipe that names none (stage-e2e G3).
 */
function modelName(record: AgentRecord): string {
  const model = record.chatModel;
  if (model.kind === 'local') return model.entry.id;
  if (model.kind === 'provider') return `${model.ref.module}/${model.ref.model.name}`;
  return NO_MODEL;
}

/**
 * A record's chat model, local or a provider's; an agent whose recipe names no model (stage-e2e G3) is refused, naming
 * its recipe: its scripted image makes no chat call, and none is served for it.
 */
function requireChatModel(record: AgentRecord): Exclude<AgentRecord['chatModel'], { readonly kind: 'none' }> {
  const model = record.chatModel;
  if (model.kind === 'none')
    throw new AgentRequestInvalid(`recipe ${record.recipe.id} names no model: its agent makes no chat call`);
  return model;
}

function describe(record: AgentRecord): OnlineAgent {
  return {
    handle: present(record.handle, "the agent's handle"),
    channel: record.channel.name,
    recipe: record.recipe,
    image: record.image,
    container: record.container,
    logFile: record.logFile,
    tools: record.tools.selected,
    guidance: record.guidance,
    ...(record.persisted === undefined ? {} : { persist: record.persisted.assets }),
    ...(record.resumed === undefined ? {} : { resumed: record.resumed }),
    ...(record.exposesFiles ? { exposesFiles: true as const } : {}),
    modules: moduleOffers(record.modules, record.launch.ladders),
    ...(record.recipe.launch === undefined ? {} : { launch: record.recipe.launch }),
    ...(record.recipe.nestedCalls === true ? { nestedCalls: true as const } : {}),
    ...(record.recipe.singleConsult === true ? { singleConsult: true as const } : {}),
    ...(record.recipe.answerSchema === undefined ? {} : { answerSchema: record.recipe.answerSchema }),
    ...(record.recipe.noPass === true ? { noPass: true as const } : {}),
    ...(record.recipe.maxTokens === undefined ? {} : { maxTokens: record.recipe.maxTokens }),
    ...welcomeChatFields(record.recipe, record.chatModel, { loop: record.image.manifest.loopTools !== undefined }),
    // Its team's spaces mounted at /spaces/<name> (model-training-team R29), with the bounds its file tools hold.
    ...(record.launch.spaces.length === 0
      ? {}
      : { spaces: record.launch.spaces.map(({ name, bytes, entries }) => ({ name, bytes, entries })) }),
    // Its team's note kinds (team-notes R12), only for a member launched with a team that declares them.
    ...(record.launch.teamMember === true && record.launch.notes !== undefined && record.launch.name !== null
      ? { notes: welcomeNotes(record.launch.notes, record.launch.name) }
      : {}),
  };
}

/**
 * docs/plans/archive/coding-agent.md R4: the welcome's `chatTimeoutMs`, when the recipe names it, and its `contextSize`, the
 * `serve.contextSize` of the agent's chat model (the chosen rung's, for a ladder, whose recipe names that rung's
 * model), for every agent whose chat model is a catalogue entry; for an agent whose image declares `loopTools` on a
 * catalogue model, `firstChunkBoundMs` and `idleBoundMs`, the two silence bounds the gateway uses for that model (its
 * entry's own, model-builds R25, else CHAT_QUEUE_BOUND_MS and CHAT_IDLE_BOUND_MS); and R14's `folderTask`, when the
 * recipe names it.
 */
export function welcomeChatFields(
  recipe: Pick<Recipe, 'chatTimeoutMs' | 'folderTask' | 'memberTask'>,
  chatModel:
    | {
        readonly kind: 'local';
        readonly entry: {
          readonly serve: Pick<ChatModelEntry['serve'], 'contextSize' | 'firstChunkBoundMs' | 'idleBoundMs'>;
        };
      }
    | { readonly kind: 'provider' }
    | { readonly kind: 'none' },
  image: { readonly loop: boolean },
): {
  readonly chatTimeoutMs?: number;
  readonly contextSize?: number;
  readonly firstChunkBoundMs?: number;
  readonly idleBoundMs?: number;
  readonly folderTask?: FolderTask;
  readonly memberTask?: FolderTask;
} {
  return {
    ...(recipe.chatTimeoutMs === undefined ? {} : { chatTimeoutMs: recipe.chatTimeoutMs }),
    ...(chatModel.kind === 'local' ? { contextSize: chatModel.entry.serve.contextSize } : {}),
    ...(image.loop && chatModel.kind === 'local'
      ? {
          firstChunkBoundMs: chatModel.entry.serve.firstChunkBoundMs ?? CHAT_QUEUE_BOUND_MS,
          idleBoundMs: chatModel.entry.serve.idleBoundMs ?? CHAT_IDLE_BOUND_MS,
        }
      : {}),
    // coding-agent R14: a folder image's task bounds, for its task loop.
    ...(recipe.folderTask === undefined ? {} : { folderTask: recipe.folderTask }),
    // coding-team R34: a coding team member's session bounds, for its sessions.
    ...(recipe.memberTask === undefined ? {} : { memberTask: recipe.memberTask }),
  };
}

/** The root a data folder team's pack's jobs read its folder by (docs/plans/archive/model-training-team.md R21). */
const DATA_ROOT = 'job';

/** R21: a member of a data folder team names no root `job`, its team's data folder's; refused before anything starts. */
function refuseRootJob(team: Team, members: readonly MemberLaunch[]): void {
  const member = members.find((m) => m.modules.roots.some((r) => r.name === DATA_ROOT));
  if (member === undefined) return;
  const name = present(member.name, "a team member's name");
  throw new TeamLaunchFailed(
    team.id,
    name,
    new ModuleRefused(
      `${member.recipeFile}: root ${DATA_ROOT} is its team's data folder (model-training-team R21): a member of a team that says "dataFolder": true names no root ${DATA_ROOT}`,
    ),
  );
}

/** Each member's launch given its team's data folder (R21): the hold and the root; unchanged for a team with none. */
function withDataFolder(
  launches: readonly PreparedLaunch[],
  hold: DataFolderHold | undefined,
  root: DataRoot | undefined,
): readonly PreparedLaunch[] {
  if (hold === undefined || root === undefined) return launches;
  return launches.map((launch) => ({ ...launch, dataFolder: { hold, root } }));
}

/** A team member's launch target: its recipe as resolved, its team's roots, spaces, entry and workspace (R11). */
function memberTarget(team: Team, member: Team['members'][number], recipe: Recipe): LaunchTarget {
  return {
    recipe,
    recipeFile: member.recipeFile,
    folder: dirname(member.recipeFile),
    name: member.name,
    team: team.id,
    teamRoots: team.roots,
    ...(team.workspace === undefined ? {} : { inWorkspaceTeam: true as const }),
    spaces: team.spaces.filter((space) => space.members.includes(member.name)),
    teamEntry: team.entry,
    isEntry: member.name === team.entry,
    topics: member.topics,
    launchable: member.launchable.map((l) => ({
      recipe: launchedRecipe(l.recipe, recipe),
      recipeFile: l.recipeFile,
    })),
    // Launched with its team: the notes routes serve it, under its team's declaration (team-notes R4).
    teamMember: true,
    ...(team.notes === undefined ? {} : { notes: team.notes }),
  };
}

/** A container's folder limits (coding-agent R13, coding-team R34): a task's memory and CPUs, or none. */
function containerLimits(task: FolderTask | undefined): { readonly folder?: { memoryGiB: number; cpus: number } } {
  return task === undefined ? {} : { folder: { memoryGiB: task.memoryGiB, cpus: task.cpus } };
}

/**
 * A record's granted module tools as its welcome carries them, in its recipe's order (extension-modules R10), a
 * laddered command's with its fit at this launch (docs/plans/archive/image-generation.md R4).
 */
function moduleOffers(modules: LaunchModules, ladders: ReadonlyMap<string, LaunchLadder>): ModuleToolOffer[] {
  return [...modules.tools.values()].map((t) => {
    const ladder = ladders.get(t.wire)?.offered;
    return {
      name: t.wire,
      description: t.description,
      parameters: t.parameters as unknown as Readonly<Record<string, unknown>>,
      timeoutMs: t.timeoutMs,
      ...(ladder === undefined ? {} : { ladder }),
    };
  });
}

/** R7: an agent may send a channel's files off the machine when it is cloud-granted and the space holds any entry. */
export function exposesFiles(cloudGranted: boolean, entries: number): boolean {
  return cloudGranted && entries > 0;
}

/** Bound on texts in one embedding call. */
export const MAX_EMBED_TEXTS = 64;

/** An agent's embedding request body, checked: its texts (1 to MAX_EMBED_TEXTS) and their purpose; throws on anything else. */
export function parseEmbedRequest(body: unknown): EmbedRequest {
  if (typeof body !== 'object' || body === null) throw new AgentRequestInvalid('embed body must be an object');
  const { texts, purpose, ...rest } = body as { [key: string]: unknown };
  const extra = Object.keys(rest);
  if (extra.length > 0) throw new AgentRequestInvalid(`unknown embed field(s): ${extra.join(', ')}`);
  if (
    !Array.isArray(texts) ||
    texts.length === 0 ||
    texts.length > MAX_EMBED_TEXTS ||
    !texts.every((t) => typeof t === 'string' && t !== '')
  ) {
    throw new AgentRequestInvalid(`texts must be 1..${String(MAX_EMBED_TEXTS)} non-empty strings`);
  }
  if (purpose !== 'query' && purpose !== 'document')
    throw new AgentRequestInvalid('purpose must be "query" or "document"');
  return { texts, purpose };
}

/** An agent's chat request body, checked against the wire's shape; throws on anything else. */
/**
 * A provider model sees no images (docs/plans/archive/nonneural-3d-modeler.md R10) and hears no sound (film-crew R35): the
 * refusal, before the vendor is called.
 */
function providerMediaRefused(
  model: Extract<NonNullable<AgentRecord['chatModel']>, { kind: 'provider' }>,
  request: ChatRequest,
): ChatCompletion | undefined {
  if (request.images !== undefined)
    return {
      response: {
        ok: false,
        reason: 'images_unsupported',
        detail: `the request carries ${String(request.images.length)} image(s), and provider model ${model.ref.model.id} pins no mmproj (docs/plans/archive/nonneural-3d-modeler.md R10)`,
      },
      stats: NO_STATS,
    };
  if (request.audio !== undefined)
    return {
      response: {
        ok: false,
        reason: 'audio_unsupported',
        detail: `the request carries ${String(request.audio.length)} sound(s), and provider model ${model.ref.model.id} has no serve.audio (docs/plans/archive/film-crew.md R35)`,
      },
      stats: NO_STATS,
    };
  return undefined;
}

/**
 * What `launches` would hold resident together (docs/plans/archive/nonneural-3d-modeler.md R11): each contributor once by its name, in
 * the order first named — a model's one server, whichever agents chat with it, and a pack's one server per host
 * environment.
 */
function residentOf(launches: readonly { readonly resident: readonly MemoryContributor[] }[]): MemoryContributor[] {
  const byName = new Map<string, MemoryContributor>();
  for (const launch of launches) for (const c of launch.resident) if (!byName.has(c.name)) byName.set(c.name, c);
  return [...byName.values()];
}

/**
 * The launch's memory rule (docs/plans/archive/nonneural-3d-modeler.md R11, the owner's record `model-server-memory` applied to
 * environments): the peaks of the servers and environments the launch would hold resident, beside the allocation of
 * the colima VM asha runs in and of every other colima VM running (docs/plans/archive/asha-vm.md R10), against the machine's
 * memory less the system's 4 GiB. A refusal names the sum, each contributor and the machine — the other VMs after
 * colima's figure when there are any, and otherwise byte for byte what it was before them; undefined when the launch
 * fits.
 */
export function memoryRuleRefusal(
  contributors: readonly MemoryContributor[],
  machine: { readonly hwMemsizeBytes: number; readonly colimaGiB: number; readonly otherVmsGiB: number },
): string | undefined {
  const { hwMemsizeBytes, colimaGiB, otherVmsGiB } = machine;
  const limitBytes = hwMemsizeBytes - SYSTEM_MEMORY_GIB * 2 ** 30;
  const sumGiB = contributors.reduce((n, c) => n + c.peakGiB, 0) + colimaGiB + otherVmsGiB;
  if (sumGiB * 2 ** 30 <= limitBytes) return undefined;
  const each = contributors.map((c) => `${c.name} ${String(c.peakGiB)} GiB`).join(', ');
  const others = otherVmsGiB > 0 ? `, other colima VMs ${otherVmsGiB.toString()} GiB` : '';
  return `the launch would hold ${sumGiB.toString()} GiB resident (${each}, colima ${colimaGiB.toString()} GiB${others}), over the machine's ${(hwMemsizeBytes / 2 ** 30).toString()} GiB less the system's ${SYSTEM_MEMORY_GIB.toString()} GiB (docs/plans/archive/nonneural-3d-modeler.md R11)`;
}

/** A chat body, checked as data: `maxTokens` an integer in 1..`maxTokensCap` (the agent's recipe's bound), never clamped. */
export function parseChatRequest(body: unknown, maxTokensCap: number = DEFAULT_MAX_TOKENS): ChatRequest {
  if (typeof body !== 'object' || body === null) throw new AgentRequestInvalid('chat body must be an object');
  const { messages, maxTokens, tools, requireToolCall, images, audio, ...rest } = body as { [key: string]: unknown };
  const extra = Object.keys(rest);
  if (extra.length > 0) throw new AgentRequestInvalid(`unknown chat field(s): ${extra.join(', ')}`);
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new AgentRequestInvalid('messages must be a non-empty array');
  }
  const parsed: ChatMessage[] = messages.map((m: unknown, i) => parseChatMessage(m, i));
  if (typeof maxTokens !== 'number' || !Number.isInteger(maxTokens) || maxTokens <= 0 || maxTokens > maxTokensCap) {
    throw new AgentRequestInvalid(`maxTokens must be an integer in 1..${String(maxTokensCap)}`);
  }
  if (requireToolCall !== undefined && typeof requireToolCall !== 'boolean') {
    throw new AgentRequestInvalid('requireToolCall must be true or false');
  }
  if (requireToolCall === true && tools === undefined) throw new AgentRequestInvalid('requireToolCall needs tools');
  // A required call opens a new assistant turn (the gateway's toolCallStart); llama-server refuses two in a row.
  if (requireToolCall === true && parsed.at(-1)?.role === 'assistant') {
    throw new AgentRequestInvalid('requireToolCall needs messages that do not end with an assistant turn');
  }
  return {
    messages: parsed,
    maxTokens,
    ...(tools === undefined ? {} : { tools: parseTools(tools) }),
    ...(requireToolCall === undefined ? {} : { requireToolCall }),
    ...channelPaths('images', images, MAX_CHAT_IMAGES),
    ...channelPaths('audio', audio, MAX_CHAT_AUDIO),
  };
}

/**
 * A chat request's `images` (docs/plans/archive/nonneural-3d-modeler.md R10: 1 to 12) or `audio` (docs/plans/archive/film-crew.md R35:
 * 1 to 4): `/channel/…` paths by the file tools' path rule. The agent never sends the bytes; the gateway reads them
 * from the channel space.
 */
function channelPaths<K extends 'images' | 'audio'>(
  field: K,
  raw: unknown,
  max: number,
): { readonly [key in K]?: readonly string[] } {
  if (raw === undefined) return {};
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > max)
    throw new AgentRequestInvalid(`${field} must be an array of 1 to ${String(max)} paths`);
  const channelPrefix = '/channel/';
  for (const [i, path] of raw.entries()) {
    if (typeof path !== 'string' || !path.startsWith(channelPrefix))
      throw new AgentRequestInvalid(`${field}[${String(i)}] must be a /channel/… path`);
    const rel = path.slice(channelPrefix.length);
    if (rel === '' || rel.split('/').includes('..') || rel.includes('//'))
      throw new AgentRequestInvalid(`${field}[${String(i)}] must stay inside /channel`);
  }
  return { [field]: raw as readonly string[] } as { readonly [key in K]?: readonly string[] };
}

/** Every key of `o` must be in `allowed` — index.md's closed request bodies, at every depth (the s1 review's R1-DESIGN-015). */
function exactlyFields(o: { [key: string]: unknown }, allowed: readonly string[], bad: (what: string) => Error): void {
  const extra = Object.keys(o).filter((k) => !allowed.includes(k));
  if (extra.length > 0) throw bad(`unknown field(s): ${extra.join(', ')}`);
}

function parseChatMessage(raw: unknown, i: number): ChatMessage {
  const o = raw as { [key: string]: unknown } | null;
  const bad = (what: string) => new AgentRequestInvalid(`messages[${String(i)}] ${what}`);
  if (typeof o !== 'object' || o === null || typeof o['content'] !== 'string') throw bad('must have string content');
  const content = o['content'];
  switch (o['role']) {
    case 'system':
    case 'user': {
      exactlyFields(o, ['role', 'content'], bad);
      return { role: o['role'], content };
    }
    case 'assistant': {
      exactlyFields(o, ['role', 'content', 'toolCalls'], bad);
      if (o['toolCalls'] === undefined) return { role: 'assistant', content };
      if (!Array.isArray(o['toolCalls'])) throw bad('toolCalls must be an array');
      const toolCalls = o['toolCalls'].map((c: unknown) => {
        const call = c as { id?: unknown; name?: unknown; arguments?: unknown } | null;
        if (
          typeof call !== 'object' ||
          call === null ||
          typeof call['id'] !== 'string' ||
          call['id'] === '' ||
          typeof call['name'] !== 'string' ||
          typeof call['arguments'] !== 'object' ||
          call['arguments'] === null ||
          Array.isArray(call['arguments'])
        ) {
          throw bad('toolCalls entries must be {id, name, arguments: object}');
        }
        exactlyFields(call, ['id', 'name', 'arguments'], bad);
        return { id: call['id'], name: call['name'], arguments: call['arguments'] as Record<string, unknown> };
      });
      return { role: 'assistant', content, toolCalls };
    }
    case 'tool': {
      exactlyFields(o, ['role', 'toolCallId', 'content'], bad);
      if (typeof o['toolCallId'] !== 'string' || o['toolCallId'] === '')
        throw bad('a tool message needs its toolCallId');
      return { role: 'tool', toolCallId: o['toolCallId'], content };
    }
    default:
      throw bad('must have role system, user, assistant or tool');
  }
}

function parseTools(raw: unknown): ToolDefinition[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_TOOLS) {
    throw new AgentRequestInvalid(`tools must be an array of 1..${String(MAX_TOOLS)} tool definitions`);
  }
  const names = new Set<string>();
  return raw.map((t: unknown, i) => {
    const tool = t as { [key: string]: unknown } | null;
    const fn = tool?.['function'] as { [key: string]: unknown } | null | undefined;
    if (
      typeof tool !== 'object' ||
      tool === null ||
      tool['type'] !== 'function' ||
      typeof fn !== 'object' ||
      fn === null ||
      typeof fn['name'] !== 'string' ||
      !TOOL_NAME_PATTERN.test(fn['name']) ||
      typeof fn['description'] !== 'string' ||
      typeof fn['parameters'] !== 'object' ||
      fn['parameters'] === null ||
      Array.isArray(fn['parameters'])
    ) {
      throw new AgentRequestInvalid(
        `tools[${String(i)}] must be {type: "function", function: {name, description, parameters}}`,
      );
    }
    exactlyFields(tool, ['type', 'function'], (what) => new AgentRequestInvalid(`tools[${String(i)}] ${what}`));
    exactlyFields(
      fn,
      ['name', 'description', 'parameters'],
      (what) => new AgentRequestInvalid(`tools[${String(i)}] function ${what}`),
    );
    if (names.has(fn['name']))
      throw new AgentRequestInvalid(`tools[${String(i)}] names ${fn['name']} again; a tool's name is unique`);
    names.add(fn['name']);
    return {
      type: 'function' as const,
      function: {
        name: fn['name'],
        description: fn['description'],
        parameters: fn['parameters'] as Record<string, unknown>,
      },
    };
  });
}

/** `classify`'s table: the first test an error satisfies names its reason; data, not control flow, so a long chain of equally-weighted checks does not read as one intricate decision. */
const CLASSIFIERS: readonly (readonly [(error: unknown) => boolean, ConversationErrorReason])[] = [
  [(error) => error instanceof UnknownTeam, 'unknown_team'],
  [(error) => error instanceof UnknownImage, 'unknown_image'],
  [(error) => error instanceof UnknownRecipe, 'unknown_recipe'],
  [(error) => error instanceof PrerequisiteMissing || error instanceof ToolInstallFailed, 'prerequisite'],
  [(error) => error instanceof ContainerRuntimeError || error instanceof FileSpaceUnavailable, 'container_runtime'],
  // The engine store's lock, `<home>/engines/.lock-<id>`, held by a live process, is the engine's (R9), not a model's.
  [(error) => error instanceof LockHeld && basename(dirname(error.file)) === 'engines', 'engine'],
  [
    (error) =>
      error instanceof ModelFetchFailed ||
      error instanceof ModelDigestMismatch ||
      error instanceof ModelCacheCorrupt ||
      error instanceof LockHeld,
    'model_fetch',
  ],
  [(error) => error instanceof EngineFailed, 'engine'],
  // resource-scheduler R9: the launch's question refused, or a model server's start at the launch, R7's detail whole.
  [(error) => error instanceof InsufficientResources || error instanceof ModelServerRefused, 'insufficient_resources'],
  [(error) => error instanceof ModelServerFailed, 'model_server'],
  [(error) => error instanceof ImageBuildFailed || error instanceof ImageSourceMissing, 'image_build'],
  [(error) => error instanceof AgentStartFailed, 'agent_start'],
  [(error) => error instanceof IdentityInUse, 'identity_in_use'],
  [(error) => error instanceof StateImageMismatch, 'state_image_mismatch'],
  [(error) => error instanceof StateSchemaChanged, 'state_schema_changed'],
  [(error) => error instanceof MemoryEgressForbidden, 'memory_egress_forbidden'],
  [(error) => error instanceof ModuleRefused, 'module_refused'],
  [(error) => error instanceof ModuleUnavailable, 'module_unavailable'],
  [(error) => error instanceof PersistMismatch || error instanceof SavedAssetsDropped, 'persist_mismatch'],
  [(error) => error instanceof FilesSpaceInUse, 'files_space_in_use'],
  [(error) => error instanceof StateInsideGitTree, 'state_inside_git_tree'],
  [(error) => error instanceof PendingFull, 'pending_full'],
  [(error) => error instanceof UnknownHandle, 'unknown_handle'],
  [(error) => error instanceof ChannelNameInvalid, 'bad_request'],
];

/** Maps a failure to bring an agent online onto the wire's reason set. */
export function classify(error: unknown): ConversationErrorReason {
  // A team's failure is its member's: the reason is the cause's; the message names the member.
  if (error instanceof TeamLaunchFailed) return classify(error.cause);
  // An application's API that its agent does not serve says which way, `api_invalid` or `api_version` (chat R6).
  if (error instanceof ApiLaunchRefused) return error.reason;
  const matched = CLASSIFIERS.find(([test]) => test(error));
  // Anything else — a malformed checked-in definition included — is a harness
  // defect, not an expected failure.
  return matched === undefined ? 'internal' : matched[1];
}

/**
 * The tail of an agent's log, for a start failure's error; one that cannot be read is said in its place and logged
 * (agent.log_read_failed), never only said (PRINCIPLES §11; the code review's round 4, R4-DESIGN-007).
 */
async function logTail(logFile: string, logger: Logger): Promise<string> {
  try {
    return tail(await readFile(logFile, 'utf8'));
  } catch (error) {
    logger.warn('agent.log_read_failed', { logFile, error });
    return `(could not read ${logFile}: ${(error as Error).message})`;
  }
}
