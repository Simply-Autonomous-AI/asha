// The composition root: the one place concrete adapters are chosen and wired
// (PRINCIPLES §10). Tests call startDaemon with fake dependencies; `asha
// --server` calls it with productionDependencies.

import { TeamNotesStore } from './notes/index.js';
import { TeamNotesService } from './notes/service.js';
import { TEAM_NOTE_SCOPES } from '../shared/notes.js';
import { DatasetStager, SEARCH_TIMEOUT_MS, STAGE_TIMEOUT_MS } from './datasets/index.js';
import { JobService } from './jobs/service.js';
import { RunModelService, runModelServiceProps } from './run-models/service.js';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, realpath, rm, stat } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { Agent } from 'node:https';
import type { AddressInfo } from 'node:net';
import { availableParallelism, homedir, tmpdir, totalmem, userInfo } from 'node:os';
import { join, resolve } from 'node:path';

import { present } from '../shared/assert-present.js';
import {
  LICENCE_AGREEMENT_FILE,
  VM_MOVED_FILE,
  ensureHome,
  insideGitTree,
  type HarnessPaths,
} from '../shared/paths.js';
import { loginNameToUserId, type DaemonFile } from '../shared/protocol.js';
import { AgentSupervisor } from './agents/index.js';
import { Channels, FileUserLedger } from './channel/index.js';
import {
  ColimaRuntime,
  ContainerRuntimeError,
  freshVmAllocations,
  readVmAllocations,
  readVmReport,
  vmResourcesWhenRunning,
  type ContainerRuntime,
  type PruneKeep,
  type Reclaimed,
  type VmAllocations,
  type VmResources,
} from './container-runtime/index.js';
import {
  ASHA_VM_PROFILE,
  SHARED_VM_PROFILE,
  VM_SIZE_SETS,
  hostMachine,
  sizesDiffer,
  vmSizes,
  type VmSizeSets,
} from './container-runtime/vm.js';
import { createHash } from 'node:crypto';
import {
  homebrewPrefixOf,
  hostBundleOf,
  kegOfVenv,
  realDir,
  renderEntitlements,
  verifyBundle,
} from './python/bundle.js';
import { envImagesNeeded } from './python/env-image.js';

/** Whether something is at the path, links not followed (helper of the host venv's launch check). */
async function present_(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}
import { PythonServer, codesignRun, pythonWorkDir, type HostEnvironment } from './python/server.js';
import { openSealedFile } from './jobs/folder.js';
import { JobRunner, psIdentity } from './jobs/runner.js';
import { JobStore } from './jobs/store.js';
import { Scheduler, hostScheduler, type Evictable } from './resources/index.js';
import { viewJobs } from './resources/scheduler.js';
import { captureHostText, SecretScanner } from './modules/plugins.js';
import { makeRepoServices } from './repo/services.js';
import { DataFolderGate, FolderLocks } from './repo/settings.js';
import {
  DefinitionError,
  Definitions,
  UnknownRecipe,
  UnknownTeam,
  packEngineTools,
  type Engine,
} from './definitions/index.js';
import { listDemos } from './demos/index.js';
import { diskFree } from './cloud/spool.js';
import { HeldUploads } from './files/held.js';
import { ChannelFileSpaces, downloadBoundMs, type DiskReading, type OwnSecret } from './files/index.js';
import { SavedDownloads } from './files/saved.js';
import { runInstall, stopInstall, type FetchNetworks } from './workspace/install.js';
import { InstallRoute } from './workspace/route.js';
import { WorkspaceVolumes } from './workspace/volumes.js';
import { DaemonLifetime, processRunning, type LifetimeOptions, type LifetimeStop } from './lifetime.js';
import { startCloud, type CloudCheckin } from './cloud/index.js';
import { loadedModels } from './cloud/loaded-models.js';
import type { OpenSocket } from './cloud/relay-socket.js';
import { THUMBNAIL_IMAGE_NAME, thumbnailHooks } from './cloud/thumbnail-wiring.js';
import { uploadAgents } from './cloud/upload-proxy.js';
import type { Logger } from './log.js';
import { LocalEngineStore, hostToolPaths, type EngineStore } from './engine-store/index.js';
import { LlamaCppServer, realOrphanSweep, type EngineServing, type ModelServer } from './model-server/index.js';
import { HuggingFaceModelStore, volumeFreeBytes, type ModelStore } from './model-store/index.js';
import { StagedContexts, stageAgentImage } from './images/index.js';
import { VENDOR_FILE_MAX_BYTES, fetchDownloader, type VendorStaging } from './images/vendor.js';
import {
  ExecCommandRunner,
  SpawnInteractiveLauncher,
  SpawnProcessLauncher,
  acquirePidLock,
  isAlive,
  type CommandRunner,
  type ProcessLauncher,
} from './process/index.js';
import { writePrivateFile, writePrivateFileSync } from './private-file/index.js';
import { RefusalLog, timerSchedule, type Schedule } from './refusal-log/index.js';
import { PortalErrorLog, PortalFileMissing, PortalFiles, type PortalFolders } from './portal/index.js';
import { bringHeldPrompt, createDaemonServer, postHeldPrompt, streamTeamLaunch, type HeldRequest } from './server.js';
import { Telemetry, recordAndCount } from './telemetry/index.js';
import { installedTeamMembers, listWorkflows } from './workflows/index.js';
import {
  appendOpen,
  createModuleServices,
  loadInstalledModules,
  formsWhenChanged,
  realSetTimer,
  redact,
  type ModuleHost,
} from './modules/index.js';
import { ensureTreeModules, isHostPack } from './modules/auto-install.js';
import type { ModuleManifest, TeamPackManifest } from '../shared/modules.js';
import { hostPackMissing, packTeamResidents, servedHostEntries } from './modules/host-catalogue.js';
import { ladderBudgetGiB, machineMemory } from './modules/ladder.js';
import { llamaServerVersionOnce, servingLlamaServerVersion } from './modules/model-ladder.js';
import { installCommand, treeModuleIds } from './modules/install-command.js';
import { interpreterPresent, packRuntime } from './modules/pack-runtime.js';
import { loadCheckedPackRoots, packReader, withoutRefused, type PackRoot } from './definitions/packs.js';
import { AppsServer, appsFolders } from './apps/index.js';
import { AppRuns, appChannel, memberHandles, rosterOf, teamRuns } from './apps/run.js';
import { ModuleSetup } from './apps/module-setup.js';
import { forgetThreadIn } from './apps/forget-thread.js';
import { HeldPrompts } from './apps/held.js';
import { webAccessChanged, webInputOn } from './apps/session-rules.js';
import { LicenceOffers } from './apps/key-routes.js';
import { ApiCalls } from './apps/api-calls.js';
import { ApiStreams } from './apps/api-streams.js';
import { Sends } from './apps/sends.js';
import { AppKeys } from './apps/keys.js';
import { KeyView } from './apps/key-view.js';
import { SessionKeys } from './apps/session-keys.js';
import { DirectProofs } from './apps/direct-proof.js';
import { SessionWrites } from './apps/session-writes.js';
import { channelHistory, type WebAccess } from './cloud/channel-settings.js';
import type { InstalledModule } from './modules/images.js';
import { FileSecretStore, SecretValuesNow } from './secrets/index.js';
import { StateStore, identityKey, nodeStateFs, type AgentIdentity, type StateFs } from './state/index.js';
import {
  DaemonTracer,
  TRACE_AGENT_DAILY_BYTES,
  TRACE_DAEMON_RESERVE_BYTES,
  TRACE_FILE_CAP_BYTES,
  TraceFileWriter,
  nodeTraceFiles,
} from './traces/index.js';
import {
  TRANSCRIPT_FIELD_CAP_BYTES,
  TRANSCRIPT_FILE_CAP_BYTES,
  TRANSCRIPT_TOTAL_CAP_BYTES,
  TranscriptFolder,
  TranscriptWriter,
  nodeTranscriptFiles,
  transcriptsDir,
} from './transcripts/index.js';

export interface DaemonDependencies {
  /**
   * The relay's credential (docs/plans/chat.md, design 5.5, R4), for a test that speaks as the relay: the one caller that
   * may name a person other than this Mac's login, which a composed daemon's test cannot be given otherwise, the
   * credential being made at each start and written nowhere. Absent, as `asha --server`'s own are, the daemon makes a
   * fresh one of 256 bits.
   */
  readonly relayCredential?: string;
  readonly runtime: ContainerRuntime;
  readonly modelServer: ModelServer;
  readonly store: ModelStore;
  readonly fetch: typeof fetch;
  /**
   * The download cache and downloader an image's vendored files are staged with (docs/plans/archive/coding-agent.md R5).
   * Absent, an image that vendors files is refused at staging (`VendorStagingUnwired`); the composition root always
   * gives it.
   */
  readonly vendor?: VendorStaging;
  /**
   * The colima VM's memory and CPUs, read each call (docs/plans/archive/nonneural-3d-modeler.md R6) from a VM that is running:
   * the daemon asks through {@link vmResourcesWhenRunning}, which ensures the runtime running first and keeps the
   * first read that succeeds for the daemon's life (host-pack-auto-install R15).
   */
  readonly vmResources: () => Promise<VmResources>;
  /**
   * What colima's VMs are allocated, read each call from `colima list --json` (docs/plans/archive/asha-vm.md R10): the daemon
   * asks through {@link freshVmAllocations}, which keeps an answer at most 60 s.
   */
  readonly vmAllocations: () => Promise<VmAllocations>;
  /**
   * The rule a VM's sizes are checked against once per start (asha-vm R16): the machine and the sizing record's two
   * sets, `VM_SIZE_SETS` at the composition root. Absent — as a test leaves it — nothing is compared.
   */
  readonly vmSizeRule?: {
    readonly machine: () => { readonly memoryGiB: number; readonly cpus: number };
    readonly sets: VmSizeSets;
  };
  /**
   * This machine as a VM's sizes are worked out from it (asha-vm R8): its memory in whole GiB and its CPU count, from
   * the one helper the runtime is given too (`hostMachine`); what `asha --create-vm` checks its three numbers against.
   */
  readonly machine: () => { readonly memoryGiB: number; readonly cpus: number };
  /**
   * colima's shared VM, for the one sweep of this home's leftovers there (docs/plans/archive/asha-vm.md R11): a runtime of
   * `SHARED_VM_PROFILE` and this home, asked only to reclaim when colima lists that profile `Running`. The composition
   * root always gives it; absent, as a test's fakes leave it, nothing is swept.
   */
  readonly sharedVmSweep?: {
    readonly runtime: Pick<ColimaRuntime, 'reclaimIfRunning'>;
  };
  /** The machine's memory in bytes (`hw.memsize`), the launch's memory rule's limit (3d-modeler R11); injected so no test depends on the host's RAM. */
  readonly hwMemsizeBytes: () => number;
  /** The filesystem saved state is written through (agent-persistence R4): the real one, or a fault-injecting double. */
  readonly stateFs: StateFs;
  /** The check that a path is in a git tree (agent-persistence R2), injected so a test can see whether it ran. */
  readonly insideGitTree: (path: string) => Promise<boolean>;
  /**
   * The runner the boot's tree-module ensure runs a pack's pip, python and codesign through (boot-module-ensure R1;
   * 3d-modeler R2 (c)): injected, so a test's ensure runs no real command (the code review's R5-DESIGN-002).
   */
  readonly commandRunner: CommandRunner;
  /**
   * asha's VM's Docker socket as `DOCKER_HOST` takes it, which throws before the VM has been readied in this daemon's
   * life (`ColimaRuntime.dockerSocket`): what Cloud Connect 4's thumbnail container is run against (web plan
   * cloud-connect-artifacts R42). Absent, as a test's fakes leave it, no thumbnail is ever made.
   */
  readonly dockerSocket?: () => string;
  /**
   * The launcher the host environments' servers start through (3d-modeler R7): in production one made with
   * `inheritEnv: false`, which passes on none of the daemon's environment; injected, so a test launches nothing real.
   */
  readonly hostLauncher: ProcessLauncher;
  /**
   * The daemon's own PATH and XDG_CONFIG_HOME, read once by production (docs/plans/archive/coding-agent.md R11): the host git's
   * PATH under the invocation shape, and where the global ignore file's lookup finds the user's git settings.
   */
  readonly gitEnv: { readonly path: string; readonly xdgConfigHome: string | undefined };
  /**
   * The engines' store (docs/plans/archive/model-builds.md R7, R11): a LocalEngineStore on the home's engines folder in
   * production. Absent, with `serveEngines`, in a test's dependencies: its model server serves no engine.
   */
  readonly engineStore?: EngineStore;
  /**
   * Gives the model server its engines, once, at the daemon's start, where the definitions holding the engine files
   * exist (the lead's implementation call of 2026-11-26, model-builds R11's wiring (b)): LlamaCppServer.serveEngines.
   */
  readonly serveEngines?: (serving: EngineServing) => void;
  /**
   * Whether a host interpreter is installed, as the boot ensure's pack runtime asks before it builds a venv
   * (host-pack-auto-install R14): `interpreterPresent`, which looks at the machine's own interpreters, unless a
   * test gives its own — so a test that drives the real host install through the daemon's stop (A9) depends on no
   * interpreter the machine happens to have.
   */
  readonly interpreterPresent?: (path: string) => Promise<boolean>;
  /**
   * What a channel's `space` answer says of colima's data disk (docs/plans/archive/film-crew.md R32, decision 63): the space
   * listing's own figures unless a test gives its own reading. Production gives none — `productionDependencies` leaves
   * it out and no flag, file or environment variable sets it — so only a composition root a test writes reaches it:
   * the agent suite's test daemon (tests/agents/disk-reading-daemon.ts), which fills the disk for fx-k.
   */
  readonly diskReading?: DiskReading;
  /**
   * The dataset host R20's search and stage ask (docs/plans/archive/model-training-team.md R20; D307), its origin with no
   * trailing `/`: `https://huggingface.co` in production, named there; required, so every composition root names its
   * own. Only the agent suite's test daemon (tests/agents/disk-reading-daemon.ts) names another, a loopback host it
   * starts itself (tests/helpers/dataset-host.ts). The model store's host is its own, and stays Hugging Face.
   */
  readonly datasetHost: string;
  /**
   * How the relay opens its AppSync socket (cloud/index.ts's `openRelaySocket`, Node's own WebSocket). Production gives
   * none — `productionDependencies` leaves it out and no flag, file or environment variable sets it — so only a
   * composition root a test writes reaches it: the relay's integration test (tests/integration/cloud-relay-paths.test.ts,
   * the web plan stage-e2e.md R19; internal, left out of the public export with the pack it places its stub over), which
   * opens its stand-in of the Event API on loopback.
   */
  readonly relaySocket?: OpenSocket;
  /**
   * The agent a direct upload's GET and Cloud Connect 4's PUT are sent with (upload-proxy.ts). Production gives none —
   * `productionDependencies` leaves it out — and the daemon then takes the proxy its environment names, as curl reads
   * it; only the relay's integration test (tests/integration/cloud-relay-paths.test.ts) gives one, which takes the stand-in
   * bucket's name to loopback and trusts its certificate (the web plan direct-uploads.md, `amend-sdk`).
   */
  readonly uploadAgent?: (target: URL) => Agent | undefined;
}

/**
 * The agent posts a conversation may hold before a message's budget or an allowance raises them (film-crew R16): the
 * daemon's channels are given it, and the one-process twin's allowance starts each conversation at it
 * (tests/helpers/model-training-twin-allowance.ts).
 */
export const MAX_AGENT_POSTS_PER_CONVERSATION = 32;

export interface StartDaemonProps {
  readonly paths: HarnessPaths;
  /** Repo root: images/, recipes/, catalogue/, dist/. */
  readonly root: string;
  readonly version: string;
  /** Fingerprint of the compiled code this daemon runs. */
  readonly build: string;
  readonly pid: number;
  /** What started it, when no command did: `launchd:<label>`, from ASHA_SUPERVISOR (docs/plans/archive/persistent-macos.md R11). */
  readonly startedBy?: string;
  readonly logger: Logger;
  readonly dependencies: DaemonDependencies;
  readonly heartbeatMs: number;
  readonly chatTimeoutMs: number;
  /** The timer refusal logging and the portal's error reports count their windows with (`timerSchedule` in production). */
  readonly schedule: Schedule;
  /** Where the portal's files are read at start (docs/plans/archive/portal.md R2): `portalFolders(root)` in production. */
  readonly portal: PortalFolders;
  /**
   * How long the daemon and its model servers live (docs/plans/archive/idle-shutdown.md R1, R6; it never stops for idleness,
   * R3 and R4 as amended 2026-12-05): from `asha --server`'s environment in production; checked on `schedule`.
   */
  readonly lifetime: LifetimeOptions;
  /**
   * The clock the lifetime's model check and last-activity time are read on (idle-shutdown R1; host-pack-auto-install
   * A5): `Date.now` unless a test drives it.
   */
  readonly now?: () => number;
}

/**
 * Who began a stop (docs/plans/archive/portal.md R14): a signal to `asha --server`, the portal's `POST /v1/stop`, an in-process
 * caller, or the daemon's lifetime — the process it exits with gone (idle-shutdown R6); never idleness (R3 as amended).
 */
type StopSource =
  | { readonly source: 'signal'; readonly signal: NodeJS.Signals }
  | { readonly source: 'portal' }
  | { readonly source: 'call' }
  | LifetimeStop;

export interface RunningDaemon {
  readonly port: number;
  /**
   * The daemon's one stop trigger (R14): its first call starts the stop — every agent (letting each finish its started
   * work), then the server, the isolation and the model servers; the home released — and logs `daemon.stop_requested`
   * with its source; every later call changes nothing and logs `daemon.stop_requested` with `ignored: true`.
   */
  requestStop(source: StopSource): void;
  /** Settles when the stop the trigger began settles (`asha --server` awaits it). */
  readonly stopped: Promise<void>;
  /** The trigger, from an in-process caller (source `call`), and the stop's outcome. */
  stop(): Promise<void>;
  /**
   * Settles once the boot's tree-module ensure has settled, both stages, each result adopted — when the lifetime
   * stops counting it as work (host-pack-auto-install R4). It never rejects: the ensure logs its own failures.
   */
  readonly bootEnsured: Promise<void>;
}

/**
 * The home's record that its leftovers in colima's shared VM are settled (docs/plans/archive/asha-vm.md R11): `profile` null,
 * written by `ensureHome`, for a home that never ran there, else `"default"` with the sweep's three counts. Its keys
 * are this closed list.
 */
interface VmMoved {
  readonly profile: typeof SHARED_VM_PROFILE | null;
  readonly at: string;
  readonly rules?: number;
  readonly containers?: number;
  readonly volumes?: number;
}

/**
 * The shared VM settled for this home, once (docs/plans/archive/asha-vm.md R11), after `ensureHome` at the start's beginning
 * marked a home with no `staging/` new. A home with `vm-moved.json` is settled: no command. One without it carried
 * `staging/` before this start — it ran in the shared VM before asha had a VM of its own — and the shared VM's runtime
 * reclaims the home's own leftovers there — its rules, containers, network and volumes, and nothing else; never a
 * start, never an image — when colima lists it `Running`, logs `vm.shared_reclaimed` and writes the marker with the
 * counts; a VM not running or not listed writes nothing, so the next start tries again. A reclaim that fails is logged
 * `vm.shared_reclaim_failed` and does not fail the start.
 */
export async function settleSharedVm(props: {
  readonly paths: HarnessPaths;
  readonly sharedVm: Pick<ColimaRuntime, 'reclaimIfRunning'>;
  readonly logger: Logger;
  readonly now: () => Date;
}): Promise<void> {
  const marker = join(props.paths.home, VM_MOVED_FILE);
  try {
    await stat(marker);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  let reclaimed: Reclaimed | undefined;
  try {
    reclaimed = await props.sharedVm.reclaimIfRunning();
  } catch (error) {
    props.logger.error('vm.shared_reclaim_failed', { homeId: props.paths.homeId, error });
    return;
  }
  if (reclaimed === undefined) return;
  props.logger.info('vm.shared_reclaimed', { homeId: props.paths.homeId, ...reclaimed });
  const moved: VmMoved = {
    profile: SHARED_VM_PROFILE,
    at: props.now().toISOString(),
    rules: reclaimed.rules,
    containers: reclaimed.containers,
    volumes: reclaimed.volumes,
  };
  await writePrivateFile(marker, `${JSON.stringify(moved)}\n`);
}

/**
 * The host's scheduler outside a daemon (resource-scheduler R6: every start is admitted, whoever starts it), for a tool
 * or an eval that serves models or host environments by hand: the daemon's VM profile, the home's tenants, and the
 * immediate stops the caller gives as its evictors (R8) — read only when an eviction is made, so they may name servers
 * made after it. `startedAtOf` is a pid's start time, for the servers' holders.
 */
export function standaloneResources(
  runner: CommandRunner,
  logger: Logger,
  home: string,
  evictors: Readonly<Record<'model' | 'environment', Evictable>>,
): { readonly scheduler: Scheduler; readonly startedAtOf: (pid: number) => Promise<string> } {
  const scheduler = hostScheduler({
    runner,
    logger,
    home,
    profile: ASHA_VM_PROFILE,
    vmAllocations: () => readVmAllocations(runner, ASHA_VM_PROFILE),
    hwMemsizeBytes: () => totalmem(),
    evictors,
    now: () => performance.now(),
  });
  return { scheduler, startedAtOf: startTimes(runner) };
}

/** A pid's start time by `ps` (psIdentity): a pid no process has is thrown. */
function startTimes(runner: CommandRunner): (pid: number) => Promise<string> {
  const identify = psIdentity(runner);
  return async (pid) => {
    const found = await identify(pid);
    if (found === undefined) throw new Error(`no process has pid ${String(pid)}`);
    return found.startedAt;
  };
}

/** The VMs' allocations as a daemon asks them, and the size check its start makes (docs/plans/archive/asha-vm.md R10, R16). */
export interface DaemonVmAllocations {
  /**
   * What the memory rule and the ladder budget ask (R10): the runtime ensured running, the listing kept at most 60 s.
   * The first answer compares the VM's sizes when the start's own check could not.
   */
  readonly ask: () => Promise<VmAllocations>;
  /**
   * R16 at a daemon's start: one read of the listing, with no status, start or mount read — so a start makes and
   * starts no VM for it — and, when it names asha's VM at sizes other than the rule gives this machine,
   * `vm.size_differs` at warn with both sets. A listing that cannot be read or does not name the VM (a new machine,
   * whose first launch creates it) is logged `vm.size_check_deferred` at info, and the first ask compares instead. On
   * a machine the rule gives no size (`vmSizes` refuses it, R8) the VM listed is logged `vm.size_unruled` at warn,
   * with the VM's sizes and the refusal, once per start, by the check or the ask, and nothing is refused for it.
   * Rejects only on a fault that is no refusal (a bug), which the start logs `vm.size_check_failed` at error. With no
   * size rule (a test's fakes) it reads nothing.
   */
  readonly checkAtStart: () => Promise<void>;
}

/**
 * The VMs' allocations as a daemon asks them (docs/plans/archive/asha-vm.md R10, R16), and its start's size check: the line is
 * logged once per start, by whichever of the check and the first ask answers first. The daemon never resizes a VM (only
 * `asha --resize-vm` does, R19, with no daemon running): the
 * start goes on with it as it is.
 */
export function daemonVmAllocations(
  dependencies: Pick<DaemonDependencies, 'runtime' | 'vmAllocations' | 'vmSizeRule'>,
  logger: Logger,
  now: () => number,
): DaemonVmAllocations {
  const fresh = freshVmAllocations(dependencies.runtime, dependencies.vmAllocations, now);
  const rule = dependencies.vmSizeRule;
  if (rule === undefined) return { ask: fresh, checkAtStart: () => Promise.resolve() };
  let compared = false;
  const compare = (sizes: VmAllocations['sizes']): void => {
    if (compared) return;
    compared = true;
    let ruled;
    try {
      ruled = vmSizes(rule.machine(), rule.sets);
    } catch (error) {
      // A machine the rule gives no size (under 9 GiB for the VM, R8): asha's VM, made by hand, is said and left as
      // it is (R16); a launch goes on with it. Anything else is no refusal of the rule's, and is thrown.
      if (!(error instanceof ContainerRuntimeError)) throw error;
      logger.warn('vm.size_unruled', { vm: sizes, reason: error.message });
      return;
    }
    if (sizesDiffer(sizes, ruled)) logger.warn('vm.size_differs', { vm: sizes, rule: ruled });
  };
  return {
    ask: async () => {
      const allocations = await fresh();
      compare(allocations.sizes);
      return allocations;
    },
    checkAtStart: async () => {
      let allocations;
      try {
        allocations = await dependencies.vmAllocations();
      } catch (error) {
        logger.info('vm.size_check_deferred', { reason: error instanceof Error ? error.message : String(error) });
        return;
      }
      compare(allocations.sizes);
    },
  };
}

/**
 * R11's settle at a daemon's start, with the dependencies' sweep; no sweep — a test's fakes — settles nothing. A marker
 * that cannot be read or written fails the start, `daemon.start_failed` naming it, with daemon.lock released.
 */
async function sweepSharedVm(
  sweep: DaemonDependencies['sharedVmSweep'],
  paths: HarnessPaths,
  logger: Logger,
  release: () => Promise<void>,
): Promise<void> {
  if (sweep === undefined) return;
  try {
    await settleSharedVm({ paths, sharedVm: sweep.runtime, logger, now: () => new Date() });
  } catch (error) {
    logger.error('daemon.start_failed', { path: join(paths.home, VM_MOVED_FILE), error });
    await release();
    throw error;
  }
}

/**
 * The adapters `asha --server` runs with — the one place they are chosen (PRINCIPLES §10): colima as the container
 * runtime (asha's own profile, and the shared one for R11's sweep alone), llama.cpp as the model server (120,000 ms readiness, the home's key file, the orphan
 * sweep), Hugging Face as the model store (a 60,000 ms stall bound), the real fetch, state filesystem and git-tree
 * check, the VM's resources read through the runner, the machine's memory, one command runner shared by the runtime, the
 * model server and the boot's pack runtime, and the host servers' launcher, which passes on none of the daemon's
 * environment. Nothing starts here: no model server runs and no key is made until a call needs one.
 */
export function productionDependencies(paths: HarnessPaths, logger: Logger): DaemonDependencies {
  const runner = new ExecCommandRunner();
  const launcher = new SpawnProcessLauncher();
  const runtime = new ColimaRuntime({
    runner,
    launcher,
    interactive: new SpawnInteractiveLauncher(),
    logger,
    profile: ASHA_VM_PROFILE,
    homeId: paths.homeId,
    clock: () => new Date(),
    machine: hostMachine,
    sizeSets: VM_SIZE_SETS,
  });
  // asha-vm R11: colima's shared VM, for the one sweep of this home's leftovers there and nothing else; it is given no
  // size sets, so it can never create a VM, and `reclaimIfRunning` never starts one.
  const sharedVm = new ColimaRuntime({
    runner,
    launcher,
    interactive: new SpawnInteractiveLauncher(),
    logger,
    profile: SHARED_VM_PROFILE,
    homeId: paths.homeId,
    clock: () => new Date(),
    machine: hostMachine,
  });
  const modelServer = new LlamaCppServer({
    runner,
    launcher,
    logger,
    fetch: globalThis.fetch,
    logDir: paths.logsDir,
    readyTimeoutMs: 120_000,
    keyFile: paths.modelServerKey,
    writeKeyFile: writePrivateFile,
    orphans: realOrphanSweep,
    now: () => Date.now(),
  });
  return {
    runtime,
    modelServer,
    // model-builds R7, R11: the engines built on this machine, under the home; their logs beside the daemon's.
    engineStore: new LocalEngineStore({
      // Absolute, as the model server's key file is: an engine's server is launched by, and swept by, this path (R11).
      enginesDir: join(resolve(paths.home), 'engines'),
      logsDir: paths.logsDir,
      runner,
      logger,
      pid: process.pid,
      isAlive,
      uid: present(process.getuid?.(), "the daemon's uid"),
      platform: process.platform,
      arch: process.arch,
      parallelism: availableParallelism(),
      now: () => Date.now(),
    }),
    serveEngines: (serving) => {
      modelServer.serveEngines(serving);
    },
    store: new HuggingFaceModelStore({
      modelsDir: paths.modelsDir,
      baseUrl: 'https://huggingface.co',
      fetch: globalThis.fetch,
      logger,
      stallTimeoutMs: 60_000,
      pid: process.pid,
      isAlive,
      // model-builds R15, R17: the volume's free bytes, the clock and the rate file.
      freeBytes: volumeFreeBytes,
      now: () => Date.now(),
      rateFile: join(paths.home, 'model-fetch-rate.json'),
    }),
    fetch: globalThis.fetch,
    // model-training-team R20: the public datasets' host, which only a test's composition root names otherwise (D307).
    datasetHost: 'https://huggingface.co',
    // coding-agent R5, the lead's implementation call of 2026-11-26: the cache beside the model store, under the
    // home the model store's default folder is built from; files checked and renamed into place by vendor.ts.
    vendor: {
      cacheDir: join(paths.home, 'vendor'),
      architecture: process.arch,
      download: fetchDownloader({ fetch: globalThis.fetch, stallTimeoutMs: 60_000, maxBytes: VENDOR_FILE_MAX_BYTES }),
    },
    stateFs: nodeStateFs,
    insideGitTree,
    vmResources: () => readVmReport(runner, () => runtime.dockerSocket()),
    vmAllocations: () => readVmAllocations(runner, ASHA_VM_PROFILE),
    vmSizeRule: { machine: hostMachine, sets: VM_SIZE_SETS },
    sharedVmSweep: { runtime: sharedVm },
    machine: hostMachine,
    hwMemsizeBytes: () => totalmem(),
    commandRunner: runner,
    dockerSocket: () => runtime.dockerSocket(),
    hostLauncher: new SpawnProcessLauncher({ inheritEnv: false }),
    gitEnv: { path: process.env['PATH'] ?? '', xdgConfigHome: process.env['XDG_CONFIG_HOME'] },
  };
}

/**
 * Gives the model server its engines (model-builds R11; the lead's implementation call of 2026-11-26, wiring (b)): the
 * dependencies' engine store, the engine files of the tree's engines/ by id, the host launcher (it passes on none of the
 * daemon's environment), the user's HOME and the daemon's TMPDIR, and the home's engines folder. Returns the store and
 * the lookup as `engines`, for the supervisor's launches (R13); `{}`, for dependencies that give no engine store.
 */
function serveEnginesOf(
  props: StartDaemonProps,
  definitions: Definitions,
): { readonly engines?: { readonly store: EngineStore; readonly find: (id: string) => Promise<Engine> } } {
  const { engineStore, serveEngines, hostLauncher } = props.dependencies;
  if (engineStore === undefined || serveEngines === undefined) return {};
  const find = async (id: string): Promise<Engine> => {
    const engine = (await definitions.engines()).get(id);
    if (engine === undefined) throw new Error(`the engine ${id} is not one of ${join(props.root, 'engines')}`);
    return engine;
  };
  serveEngines({
    store: engineStore,
    find,
    launcher: hostLauncher,
    env: { HOME: homedir(), TMPDIR: tmpdir() },
    dir: join(resolve(props.paths.home), 'engines'),
  });
  return { engines: { store: engineStore, find } };
}

/**
 * Saved state at the daemon's start, before any agent launches (agent-persistence R2, R4, R9 (h)): the git-tree
 * check, the store walked and what a crash left removed, then each record of unsaved deliveries whose identity's
 * recipe or team no longer persists anything logged `state.pending_orphaned` (--list-state shows it, and
 * --reset-state removes it).
 */
async function startState(state: StateStore, definitions: Definitions, logger: Logger): Promise<void> {
  const { withPending } = await state.cleanupAtStart();
  for (const identity of withPending) {
    let persists: boolean;
    try {
      persists = await stillPersists(definitions, identity);
    } catch (error) {
      // A definition that does not load is its own failure, found at launch; here it is said and the start goes on.
      logger.error('state.pending_check_failed', { identity: identityKey(identity), error });
      continue;
    }
    if (!persists) logger.warn('state.pending_orphaned', { identity: identityKey(identity) });
  }
}

/** Whether an identity's recipe (alone) or team member's recipe still persists anything; false when it is gone. */
async function stillPersists(definitions: Definitions, identity: AgentIdentity): Promise<boolean> {
  try {
    if (identity.team === null) return (await definitions.recipe(identity.name)).persist.length > 0;
    const member = (await definitions.team(identity.team)).members.find((m) => m.name === identity.name);
    return member !== undefined && member.recipe.persist.length > 0;
  } catch (error) {
    if (error instanceof UnknownRecipe || error instanceof UnknownTeam) return false;
    throw error;
  }
}

/**
 * The installed modules and the pack roots (extension-modules R3; docs/plans/archive/nonneural-3d-modeler.md R3): only manifests are
 * read, a failure fails the start logged, and the caller releases the daemon's lock.
 */
async function loadModulesAndPacks(
  props: StartDaemonProps,
  paths: HarnessPaths,
  release: () => Promise<void>,
): Promise<{
  installed: ReadonlyMap<string, InstalledModule>;
  packs: readonly PackRoot[];
  refused: ReadonlyMap<string, DefinitionError>;
  engines: ReadonlyMap<string, Engine>;
  treeIds: ReadonlySet<string>;
}> {
  let installed;
  let treeIds: ReadonlySet<string>;
  try {
    treeIds = await treeModuleIds(props.root);
    installed = await loadInstalledModules(
      paths.modulesDir,
      props.logger,
      (id) => installCommand(id, treeIds),
      treeIds,
    );
  } catch (error) {
    props.logger.error('daemon.modules_failed', { error });
    await release();
    throw error;
  }
  try {
    const { packs, refused, engines } = await loadCheckedPackRoots(props.root, installed, props.logger);
    return { installed, packs, refused, engines, treeIds };
  } catch (error) {
    props.logger.error('daemon.modules_failed', { error });
    await release();
    throw error;
  }
}

/**
 * One start step after daemon.lock is taken: `step` run, and on its failure the failure logged as `event`, then
 * `release` (the lock, and whatever the step's caller must undo first), then the step's own error rethrown — the
 * order every such step follows (AGENTS.md §2: every daemon failure through the log).
 */
async function failingStart(
  event: 'daemon.meter_failed' | 'daemon.file_failed' | 'daemon.job_sweep_failed',
  logger: Logger,
  release: () => Promise<void>,
  step: () => Promise<void>,
): Promise<void> {
  try {
    await step();
  } catch (error) {
    logger.error(event, { error });
    await release();
    throw error;
  }
}

/**
 * The start's image prune's keep set (debt-paydown-2 R2 (g)): every pack's `container` environment image by the tag
 * the launch checks; an environment whose digest does not read is logged `image.prune_keep_unread`, and its whole
 * repository kept.
 */
async function pruneKeep(packs: readonly PackRoot[], logger: Logger): Promise<PruneKeep> {
  const needed = await envImagesNeeded(packs);
  for (const { pack, env, repository, error } of needed.unread)
    logger.error('image.prune_keep_unread', { pack, env, repository, error });
  return { refs: needed.refs, repositories: new Set(needed.unread.map((u) => u.repository)) };
}

/**
 * Whether a tree pack acts as installed without an install: a TeamPack, unless it has a `host` environment, whose venv,
 * models and bundle the boot's second stage must build first (host-pack-auto-install R3; text-to-image R12 kept it
 * for the install command until 2026-11-04).
 */
function treePackActsInstalled(manifest: ModuleManifest): boolean {
  return manifest.kind === 'TeamPack' && !isHostPack(manifest);
}

/** What started the daemon, when no command did, as the server takes it and as daemon.started says it; nothing else. */
function startedByFields(startedBy: string | undefined): {
  readonly served: { readonly startedBy?: string };
  readonly logged: { readonly supervisor?: string };
} {
  return startedBy === undefined
    ? { served: {}, logged: {} }
    : { served: { startedBy }, logged: { supervisor: startedBy } };
}

/**
 * Starts the daemon over `props.dependencies` (tests pass fakes; `asha --server` passes {@link productionDependencies}):
 * takes `daemon.lock`; loads the installed modules, the packs and the definitions, then saved state; reclaims what an
 * earlier daemon of the home left, sweeps orphaned model servers and prunes stale images; loads the meter; listens on
 * loopback, writes `daemon.json`, logs `daemon.started` and only then starts the boot's tree-module ensure
 * (boot-module-ensure R1, R4). A failing step after the lock is logged through the facade and, but for the image
 * prune — logged and the start goes on — fails the start, releasing the lock first (and closing the server once it
 * listens). Returns the {@link RunningDaemon}: its port, its one stop trigger and the stop's outcome.
 */

export async function startDaemon(props: StartDaemonProps): Promise<RunningDaemon> {
  const { paths, logger, dependencies } = props;
  // A new home is readable by this user only: it holds the control credential and the model server key.
  await ensureHome(paths);
  // The home's realpath, once (the s2 review's R1-SECURITY-016): every ASHA_HOME comparison — the module roots'
  // refusal (R30), the plugin path's deny list (R32) — compares it against realpath'd roots, and a lexical
  // spelling of ASHA_HOME that differs from the real path let a root inside it through.
  const ashaHome = await realpath(paths.home);
  for (const dir of [paths.logsDir, paths.agentLogsDir, paths.stagingDir]) {
    await mkdir(dir, { recursive: true });
  }
  // The portal's files, read once, so a page always matches this daemon (docs/plans/archive/portal.md R2): a missing one fails
  // the start, naming it, before anything is held.
  let portal: PortalFiles;
  try {
    portal = await PortalFiles.load(props.portal);
  } catch (error) {
    logger.error('daemon.start_failed', { path: error instanceof PortalFileMissing ? error.path : null, error });
    throw error;
  }
  // One daemon per home. A second one fails here with LockHeld, loudly.
  const release = await acquirePidLock({ file: paths.daemonLock, pid: props.pid, isAlive, logger });
  const daemonStartedAt = new Date().toISOString();
  const startedBy = startedByFields(props.startedBy);
  // Installed modules: only their manifests are read, and only when ASHA_HOME/modules/ exists (extension-modules R3,
  // R38). Before the definitions: a pack's team is one of them (3d-modeler R3).
  const { installed, packs, refused, engines, treeIds } = await loadModulesAndPacks(props, paths, release);
  // The harness's engines/ as this start read and checked it, the one read (model-builds R3): a refused engine file
  // has already failed the start, as daemon.modules_failed, naming it.
  const definitions = new Definitions(props.root, packs, engines);
  const supervisorEngines = serveEnginesOf(props, definitions);
  // The run's id, drawn first: every transcript line names it (docs/plans/archive/inspectable-logs.md R1), and the channel file
  // spaces' volumes do, so no later run reuses a crashed run's volume (agent-files R10). Logged on daemon.started.
  const runId = randomBytes(4).toString('hex');
  // What no transcript line may hold (R4), filled as each is made: the control credential and the relay's below, the
  // supervisor's tokens once it exists; the model-server key from the moment it is made, and every module secret as
  // stored now.
  const transcriptSecrets: { credential?: string; relayCredential?: string; supervisor?: AgentSupervisor } = {};
  const moduleSecrets = new SecretValuesNow(paths.secretsDir);
  // The same list guards what Cloud Connect 3's relay sends (the web plan cloud-connect-live-channels, R29).
  const harnessSecrets = (): readonly string[] => {
    const key = dependencies.modelServer.apiKeyMade();
    return [
      ...(transcriptSecrets.credential === undefined ? [] : [transcriptSecrets.credential]),
      ...(transcriptSecrets.relayCredential === undefined ? [] : [transcriptSecrets.relayCredential]),
      ...(key === undefined ? [] : [key]),
      ...(transcriptSecrets.supervisor?.issuedTokens() ?? []),
      ...moduleSecrets.values(),
    ];
  };
  const harnessForms = formsWhenChanged(harnessSecrets);
  const transcripts = new TranscriptWriter({
    dir: transcriptsDir(paths.logsDir),
    files: nodeTranscriptFiles,
    clock: () => new Date(),
    logger,
    run: runId,
    secrets: harnessSecrets,
    fieldCapBytes: TRANSCRIPT_FIELD_CAP_BYTES,
    fileCapBytes: TRANSCRIPT_FILE_CAP_BYTES,
    totalCapBytes: TRANSCRIPT_TOTAL_CAP_BYTES,
  });
  // The teams' notes (docs/plans/archive/team-notes.md R1): beside saved state, on its filesystem, clock and logger.
  const notesStore: TeamNotesStore = new TeamNotesStore({
    dir: paths.stateDir,
    fs: dependencies.stateFs,
    clock: () => new Date(),
    logger,
    // Saved state's own git-tree check (agent-persistence R2), asked when the first notes operation runs.
    guard: () => state.guard(),
  });
  const state: StateStore = new StateStore({
    dir: paths.stateDir,
    fs: dependencies.stateFs,
    logger,
    clock: () => new Date(),
    insideGitTree: dependencies.insideGitTree,
    transcripts,
    notes: notesStore,
  });
  try {
    // Saved state, only when there is some (agent-persistence R2, R4): never in a git tree — checked here only when
    // state/ exists, so a home in a git tree starts as ever with persistence unused — and what a crash left removed.
    if (await state.exists()) {
      await startState(state, definitions, logger);
      // What a crash left of a notes write (team-notes R11), before any launch.
      await notesStore.cleanupAtStart();
    }
  } catch (error) {
    logger.error('daemon.state_failed', { error });
    await release();
    throw error;
  }
  try {
    // What a dead daemon of this home left in the container runtime (its network, rules, containers, volumes).
    const { volumes } = await dependencies.runtime.reclaim();
    if (volumes > 0) logger.warn('files.stale_space_removed', { volumes });
  } catch (error) {
    logger.error('daemon.reclaim_failed', { error });
    await release();
    throw error;
  }
  // What this home left in colima's shared VM before asha had a VM of its own, swept once (asha-vm R11).
  await sweepSharedVm(dependencies.sharedVmSweep, paths, logger, release);
  try {
    // The model servers a killed daemon of this home left running, found by this home's key file (debt-paydown R12,
    // R13; D13): the lock guarantees no live daemon of this home owns one. Before the server listens.
    await dependencies.modelServer.reclaimOrphans();
  } catch (error) {
    logger.error('daemon.orphan_sweep_failed', { error });
    await release();
    throw error;
  }
  try {
    // asha's own old image versions (debt-paydown-2 R1): after the sweeps, before the server listens. It logs its own
    // skip or failure; one that throws all the same is recorded here, and never fails the start (an explicit, logged
    // degraded mode: the prune frees disk, and nothing else depends on it). Every pack's — installed or the tree's —
    // container environment image is kept whatever its age (R2 (g)); one whose digest does not read is logged, and its
    // whole repository kept: the launch refuses that pack all the same, naming its lock.
    await dependencies.runtime.pruneImages(await pruneKeep(packs, logger));
  } catch (error) {
    logger.error('image.prune_failed', { removed: [], error });
  }

  // The control credential: 256 bits from the CSPRNG, fresh at every start, before the server exists.
  const credential = randomBytes(32).toString('hex');
  transcriptSecrets.credential = credential;
  // The relay's own credential (docs/plans/chat.md, design 5.5, R4): 256 bits from the CSPRNG, fresh at every start,
  // given to the relay alone in place of the control credential and written nowhere, so the daemon tells the relay's
  // requests from the command line's. A test of the composed daemon that needs a second person gives one in its
  // dependencies, to speak as the relay (the one caller that may name a person other than this Mac's login); production
  // gives none (chat step 12a).
  const relayCredential = props.dependencies.relayCredential ?? randomBytes(32).toString('hex');
  transcriptSecrets.relayCredential = relayCredential;
  // The application keys (docs/plans/chat.md R3), in memory only, so they end with the daemon. The clock is the wall
  // clock, which counts on while the Mac sleeps and its timers do not; the timers are `schedule`'s, which keep no
  // process alive (timerSchedule), so a key's 12 hours never hold a stopped daemon's exit. A listener's failure is
  // logged, with nothing of a key or a code, and never thrown at the key store.
  const appKeys = new AppKeys({
    now: () => Date.now(),
    random: (bytes) => randomBytes(bytes),
    setTimer: (ms, run) => props.schedule(run, ms),
    onError: (error) => {
      try {
        logger.error('apps.key_listener_failed', { error });
      } catch {
        // Already said: the log echoed the record on stderr with `unwritten`, why its file could not take it (log.ts).
      }
    },
  });
  // `channels` exists only once `new Channels` runs, below: what is called while the daemon runs reads it through this box.
  const channelsBox: { current?: Channels } = {};
  // The calls to the agents that serve an application's API, and each one's document (docs/plans/chat.md, step 7): in
  // memory only, so they end with the daemon. The wall clock and the process-free timers, as the keys'; the random source
  // is the call ids' (128 bits each, never reused).
  const apiCalls = new ApiCalls({
    now: () => Date.now(),
    random: (bytes) => randomBytes(bytes),
    setTimer: (ms, run) => props.schedule(run, ms),
    // Whether an application's team still has members on its channel, online or suspended for a restart: a call made while
    // its API member is away is told to try again only then. `channels` exists only once `new Channels` runs, below.
    teamRuns: (slug) => teamRuns(present(channelsBox.current, 'channels'), slug),
    // Which handles of an application's API member are on its channel now, online or suspended (R35): the membership, not
    // the streams, says which agent may serve the API.
    memberHandles: (slug, member) => memberHandles(present(channelsBox.current, 'channels'), slug, member),
    logger,
  });
  // The streams of those calls (step 8): what waits for a slow page is bounded here, and nothing of a stream is kept past
  // its end. The registry above holds each stream's id and its place in the counts, so the daemon's stop ends them too.
  const apiStreams = new ApiStreams({ calls: apiCalls, logger });
  const refusals = new RefusalLog({ logger, schedule: props.schedule, windowMs: 1_000 });
  // Traces (docs/plans/archive/otel-traces.md): the day's file, retention at startup; the daemon's own spans go to the same file.
  const traces = new TraceFileWriter({
    dir: paths.logsDir,
    clock: () => new Date(),
    logger,
    files: nodeTraceFiles,
    capBytes: TRACE_FILE_CAP_BYTES,
    daemonReserveBytes: TRACE_DAEMON_RESERVE_BYTES,
    agentDailyBytes: TRACE_AGENT_DAILY_BYTES,
  });
  traces.start();
  // Transcripts (docs/plans/archive/inspectable-logs.md R5): the folder 0700, retention at startup.
  transcripts.start();
  // Each online agent's telemetry for the portal (R10), from the daemon's own spans as they are written. `channels`
  // exists only once `new Channels` runs, below: these two callbacks are called only once the daemon is running, so
  // they read it through this box rather than needing it before it exists.
  const telemetry = new Telemetry({
    isMember: (channel, handle) =>
      present(channelsBox.current, 'channels').existing(channel)?.isMember(handle) === true,
    watchChannel: (channel, watcher) => {
      present(channelsBox.current, 'channels').get(channel).watchAll(watcher);
    },
  });
  const tracer = new DaemonTracer({
    clock: () => new Date(),
    newSpanId: () => randomBytes(8).toString('hex'),
    // A failed or dropped write is logged by the writer, and not counted; the daemon's work goes on.
    record: recordAndCount(traces, telemetry),
  });

  /** Set when stop() begins; the server reads it on every request. */
  let stopping = false;
  // `supervisor` exists only once `new AgentSupervisor` runs, well below: this callback is called only once the
  // daemon is running, so it reads it through this box rather than needing it before it exists.
  const supervisorBox: { current?: AgentSupervisor } = {};
  // The prompts held for a team to start, which an erase of a thread asks to forget (R61): composed once the supervisor is.
  const heldBox: { current?: HeldPrompts<HeldRequest> } = {};
  const channels = new Channels({
    logger,
    clock: () => new Date(),
    newId: () => randomBytes(8).toString('hex'),
    onDeliveryTimeout: (channel, handle) => {
      void supervisorBox.current?.stopHandle(channel, handle, 'held a delivery past its bound');
    },
    maxAgentPostsPerConversation: MAX_AGENT_POSTS_PER_CONVERSATION,
    users: new FileUserLedger(join(paths.home, 'users.json')),
    tracer,
    transcript: transcripts,
  });
  channelsBox.current = channels;
  // `port` is set only once the server is listening, well below; `daemonPort` is handed out for use at any later
  // time, so it reads the box rather than needing the port before it exists.
  const portBox: { current?: number } = {};
  const daemonPort = (): number => {
    if (portBox.current === undefined) throw new Error('daemon port requested before the server is listening');
    return portBox.current;
  };
  // asha's own two secrets, refused in any upload (docs/plans/archive/portal.md R8b): the control credential, and this run's
  // model-server key from the moment it is made. No other copy of either is made.
  const ownSecrets = (): OwnSecret[] => {
    const key = dependencies.modelServer.apiKeyMade();
    return [
      { which: 'control credential', value: credential },
      ...(key === undefined ? [] : [{ which: 'model-server key', value: key }]),
    ];
  };
  // The channel file spaces (docs/plans/archive/agent-files.md), named by the run's id (above), so a volume's name says which run made it.
  const files = new ChannelFileSpaces({
    runtime: dependencies.runtime,
    logger,
    homeId: paths.homeId,
    runId,
    clock: () => new Date(),
    // The disk's figures as a test reads them (decision 63); production gives none, and the listing's own stand.
    diskReading: dependencies.diskReading,
    ownSecrets,
  });
  // The files people sent that wait for a message (docs/plans/archive/applications.md R81a): on the host, whoever is on a channel.
  const uploads = new HeldUploads({
    dir: paths.uploadsDir,
    logger,
    clock: () => new Date(),
    randomHex: (bytes) => randomBytes(bytes).toString('hex'),
    ownSecrets,
    free: diskFree,
  });
  await uploads.start();
  // A pack that ships in the tree acts as installed for grants and calls (docs/plans/archive/nonneural-3d-modeler.md R3, the owner's
  // answer 7: the first packs are built in): an installed copy of the same id — the one --install-module staged,
  // with its images and venvs — shadows the tree's. A pack with a `host` environment never does: the boot's second
  // stage installs it, and a launch granting its tool waits for that stage (host-pack-auto-install R3), refused only
  // when the pack is still not installed and current once it settles, naming the install command (R5 there).
  // A pack whose engines its checked load refused is no grantable module: a grant of it is refused naming the error
  // (docs/plans/archive/model-builds.md R27; the second short review's R1-RELIABILITY-001), here and once the ensure is adopted.
  const moduleSources = withoutRefused(installed, refused);
  for (const pack of packs)
    if (treePackActsInstalled(pack.manifest) && !installed.has(pack.id))
      moduleSources.set(pack.id, { manifest: pack.manifest, dir: pack.dir });
  // The boot's tree-module ensure (docs/plans/archive/boot-module-ensure.md): the start installs the repository's own
  // modules itself, after daemon.json is written (R1 — the start's consumers keep their bounds: the eval's 30 s
  // wait, the auto-start's 20 s server poll), a launch waits for it before its module checks (R2), and its result
  // is adopted into `moduleSources` in place once it settles (R3). Under this daemon's own daemon.lock, so no CLI
  // install can run beside it: the stop aborts it — no further module is installed, nor an install in flight staged
  // — and releases the lock only once it has settled (R6 as amended; the code review's R5-DESIGN-001). A failure is
  // logged and the daemon serves on (R5), its launches refusing as before. The box exists before the supervisor,
  // which reads the gate through it; the promise is set only when the ensure starts, after the daemon answers.
  //
  // In two stages (host-pack-auto-install R3): every tree module but the host packs, then the host packs — a venv
  // built and models downloaded, 35 GB for image_generation — so a launch waits for the first always, and for the second
  // only when its recipe grants a host pack's tool. Each module fails on its own (R1 there): its failure is kept for
  // the launch that is then refused (R5 there). The whole ensure is activity to the lifetime (R4 there), never a stop.
  const hostPackIds = new Set(packs.filter((pack) => isHostPack(pack.manifest)).map((pack) => pack.id));
  // docs/plans/archive/image-generation.md R6: the memory a laddered host environment's rungs could have here beside the pack's
  // own team — what its install downloads, its currency check requires, its server is given and its launch offers.
  // The colima VM's memory and CPUs, read once per daemon start (docs/plans/archive/nonneural-3d-modeler.md R6), colima ensured
  // running first through the runtime's own ensureRunning, which a launch's ensureReady is serialized with — so the
  // boot's host install, its currency check and a launch's memory rule each read a running VM, and colima starts once
  // (host-pack-auto-install R15: on the studio, 2026-11-05, the host stage read it while colima was stopped).
  const vmResources = vmResourcesWhenRunning(dependencies.runtime, dependencies.vmResources);
  // What colima's VMs are allocated, which the memory rule and the ladder budget count (asha-vm R10): from a listing
  // at most 60 s old, so a shared VM stopped or started during this daemon's life changes the count.
  const vmChecks = daemonVmAllocations(dependencies, logger, () => Date.now());
  const vmAllocations = vmChecks.ask;
  const machine = machineMemory({ hwMemsizeBytes: dependencies.hwMemsizeBytes, vmAllocations });
  const installBudgetGiB = async (packDir: string, manifest: TeamPackManifest): Promise<number> =>
    ladderBudgetGiB(await machine(), await packTeamResidents(packDir, manifest, props.root, await machine()));
  const bootEnsure: {
    others?: Promise<void>;
    hosts?: Promise<void>;
    readonly listeners: Set<(line: string) => void>;
    readonly abort: AbortController;
    /** Each tree module whose latest boot install failed, and its error (R5 there); an install that succeeds clears it. */
    readonly failed: Map<string, Error>;
    /** Whether the host packs' stage has yet to settle (R6 there: the workflow listing says so, never waiting). */
    hostsRunning: boolean;
  } = { listeners: new Set(), abort: new AbortController(), failed: new Map(), hostsRunning: false };
  const modulesEnsured = async (grants: readonly string[], onProgress?: (line: string) => void): Promise<void> => {
    if (bootEnsure.others === undefined) return;
    if (onProgress !== undefined) bootEnsure.listeners.add(onProgress);
    try {
      await bootEnsure.others;
      if (grants.some((grant) => hostPackIds.has(grant.split('/')[0] ?? ''))) await bootEnsure.hosts;
    } finally {
      if (onProgress !== undefined) bootEnsure.listeners.delete(onProgress);
    }
  };
  // One progress line, three ways: the log, and every launch waiting at the gate (R2).
  const ensureProgress = (line: string): void => {
    const text = line.trim();
    logger.info('module.install_progress', { line: text });
    for (const listener of bootEnsure.listeners) listener(text);
  };
  /** The ensure's result, adopted in place (R3): the same Map every holder shares, rebuilt from the home's modules. */
  const adoptInstalled = async (): Promise<void> => {
    try {
      // Rebuilt synchronously from the home's installed modules — tree packs acting as installed, as at boot — so a
      // grant of a module the ensure installed resolves and dispatches with no restart. A read that fails is logged;
      // the map stays as it was.
      const adopted = withoutRefused(
        await loadInstalledModules(paths.modulesDir, logger, (id) => installCommand(id, treeIds), treeIds),
        refused,
      );
      for (const pack of packs)
        if (treePackActsInstalled(pack.manifest) && !adopted.has(pack.id))
          adopted.set(pack.id, { manifest: pack.manifest, dir: pack.dir });
      moduleSources.clear();
      for (const [id, module] of adopted) moduleSources.set(id, module);
    } catch (error) {
      logger.error('daemon.module_ensure_failed', { error });
    }
  };
  /** One stage of the boot's ensure, its result adopted when it settles, however it settled. */
  // A host environment's engine tools' paths (model-builds R26), from the pack's engine files and the harness's as they
  // are now: what every start renders, and what the boot's check compares with the bundle's signature.
  const hostEngineTools = async (dir: string, manifest: TeamPackManifest, env: string): Promise<string[]> =>
    hostToolPaths(
      join(ashaHome, 'engines'),
      manifest,
      env,
      packEngineTools(manifest, dir, packReader(dir), await definitions.engines()),
    );
  const runStage = async (which: 'others' | 'hosts'): Promise<void> => {
    const signal = bootEnsure.abort.signal;
    try {
      const result = await ensureTreeModules({
        root: props.root,
        paths,
        logger,
        io: {
          progress: ensureProgress,
          warn: (line) => {
            logger.warn('module.install_warning', { line: line.trim() });
          },
        },
        vm: () => dependencies.runtime,
        packRuntime: () =>
          packRuntime(
            { root: props.root, pid: props.pid, isAlive, progress: ensureProgress, signal },
            {
              runtime: dependencies.runtime,
              runner: dependencies.commandRunner,
              fetch: dependencies.fetch,
              interpreterPresent: dependencies.interpreterPresent ?? interpreterPresent,
              machine,
            },
            paths,
            logger,
          ),
        signal,
        which,
        hostMissing: (installedDir, manifest) =>
          hostPackMissing(installedDir, manifest, {
            modelsDir: paths.modelsDir,
            root: props.root,
            home: ashaHome,
            runner: dependencies.commandRunner,
            installBudgetGiB,
            engineTools: hostEngineTools,
          }),
      });
      for (const id of [...result.installed, ...result.unchanged]) bootEnsure.failed.delete(id);
      for (const { id, error } of result.failed) bootEnsure.failed.set(id, error);
    } catch (error) {
      // Only the daemon's own stop aborts this signal: an ensure it ended is the stop's doing, not a failure, and
      // is logged as such — at info, so a clean stop's log holds no error (boot-module-ensure R6; the agent suite's
      // stop-time check, text-to-image's gate of 2026-11-03, whose persistence suite stopped a daemon mid-ensure).
      if (signal.aborted) logger.info('daemon.module_ensure_stopped', { error });
      else logger.error('daemon.module_ensure_failed', { error });
    } finally {
      await adoptInstalled();
    }
  };
  /**
   * Starts both stages, the second once the first has settled, whatever it failed — unless the daemon's stop ended
   * the first, which is logged once, there; `done` once both have settled, and the returned promise settles after it.
   */
  const startBootEnsure = (done: () => void): Promise<void> => {
    bootEnsure.hostsRunning = true;
    bootEnsure.others = runStage('others');
    const hosts = bootEnsure.others
      .then(() => (bootEnsure.abort.signal.aborted ? undefined : runStage('hosts')))
      .finally(() => {
        bootEnsure.hostsRunning = false;
        done();
      });
    bootEnsure.hosts = hosts;
    return hosts;
  };
  // A host environment's entitlements (3d-modeler R7), re-rendered before every start of its server or a job of it: its
  // own work folder its one read-write path (resource-scheduler R36).
  const hostEntitlements = async (env: HostEnvironment): Promise<string> =>
    renderEntitlements({
      readOnly: [
        await realDir(env.venv),
        homebrewPrefixOf(await kegOfVenv(env.venv)) + '/',
        await realDir(join(ashaHome, 'modules', env.pack, 'python', env.env)),
        ...(await Promise.all(env.models.map((m) => realDir(m.folder)))),
      ],
      readWrite: [await realDir(pythonWorkDir(ashaHome, env.pack, env.env))],
      // Its engine tools' paths, as the install signed them (model-builds R26): they need not exist yet.
      engineTools: present(env.engineTools, `environment ${env.pack}/${env.env}'s engine tools (pythonHostEnv's)`),
    });
  // The one resource scheduler (docs/plans/archive/resource-scheduler.md R6, the build notes' interface): every model server,
  // host environment server and job admitted against the memory free now; its evictors the two servers' immediate
  // stops (R8), read only when an eviction is made, after both exist.
  const scheduler = hostScheduler({
    runner: dependencies.commandRunner,
    logger,
    home: ashaHome,
    profile: ASHA_VM_PROFILE,
    vmAllocations,
    hwMemsizeBytes: dependencies.hwMemsizeBytes,
    evictors: {
      model: { evict: (model) => dependencies.modelServer.unloadNow(model) },
      environment: { evict: (id) => pythonServers.stopIdleNow(id) },
    },
    now: () => performance.now(),
  });
  const identify = psIdentity(dependencies.commandRunner);
  const startedAtOf = startTimes(dependencies.commandRunner);
  dependencies.modelServer.admitWith({ admit: (request) => scheduler.admit(request), startedAtOf });
  // The host executor's servers (docs/plans/archive/nonneural-3d-modeler.md R7): one per `host` environment, started on its first call,
  // by a launcher that passes on none of the daemon's environment — the server gets exactly its three variables.
  const pythonServers = new PythonServer({
    launcher: dependencies.hostLauncher,
    logger,
    ashaHome,
    userHome: homedir(),
    now: () => Date.now(),
    setTimer: realSetTimer,
    renderEntitlements: hostEntitlements,
    scheduler,
    startedAtOf,
  });
  // Long jobs (resource-scheduler R16–R28): one process of an environment's bundle each, by the host servers' launcher.
  const jobStore = new JobStore({ home: ashaHome, logger });
  const jobs = new JobRunner({
    launcher: dependencies.hostLauncher,
    store: jobStore,
    scheduler,
    verify: (bundle, entitlements) => verifyBundle({ run: codesignRun }, bundle, entitlements),
    renderEntitlements: hostEntitlements,
    freeBytes: volumeFreeBytes,
    startedAtOf,
    // A failure's tail as a host call's output reaches an agent: redacted and bounded (R22); its paths are mapped where
    // a route answers it, as each call's are.
    redactTail: (text) => captureHostText(text, []),
    identify,
    orphans: realOrphanSweep,
    logsDir: paths.logsDir,
    daemonId: runId,
    now: () => Date.now(),
    logger,
    // A discard is refused while a model server holds one of the job's files (R30, R39).
    servedRunFile: (id) => dependencies.modelServer.servedRunFile(id),
  });
  // A run's file served as a run model (model-training-team R33): checked, leased and stopped through the model server.
  const runModels = new RunModelService(
    runModelServiceProps({
      recordDir: (channel, id) => jobStore.recordDir(channel, id),
      modelsDir: paths.modelsDir,
      jobs,
      definitions,
      openSealed: openSealedFile,
      modelServer: dependencies.modelServer,
      logger,
    }),
  );
  // A public dataset staged into its team's data folder (model-training-team R20, R21): the folder the caller's launch
  // holds, which the supervisor names with the caller, never folders.json read again.
  const datasets = new DatasetStager({
    baseUrl: dependencies.datasetHost,
    fetch: dependencies.fetch,
    logger,
    timeoutMs: STAGE_TIMEOUT_MS,
    searchTimeoutMs: SEARCH_TIMEOUT_MS,
    unique: () => randomBytes(8).toString('hex'),
  });
  const modules = createModuleServices({
    runtime: dependencies.runtime,
    root: props.root,
    paths,
    ashaHome,
    userHome: homedir(),
    logger,
    installed: moduleSources,
    ensured: modulesEnsured,
    treeIds,
    installFailure: (id) => bootEnsure.failed.get(id),
    loadRefused: refused,
    pythonServer: pythonServers,
    hostHoldings: pythonServers,
    installBudgetGiB,
    hostBundlePresent: async (lockSha256, pack, envId) =>
      present_(
        (await hostBundleOf(join(paths.modelsDir, `python-${lockSha256.slice(0, 12)}`), ashaHome, pack, envId)).bundle,
      ),
    pythonHostEnv: async (plugin, envId) => {
      const manifest = plugin.manifest;
      if (manifest.kind !== 'TeamPack') throw new Error(`pythonHostEnv(${manifest.id}): not a TeamPack`);
      const env = manifest.python.find((e) => e.id === envId);
      // A host environment with no server runs jobs alone (resource-scheduler R14, its Answered 15).
      if (env === undefined || env.mode !== 'host' || (env.serve === undefined && env.job === undefined))
        throw new Error(`pack ${manifest.id} declares no host environment ${envId}`);
      const lockText = await readFile(join(plugin.dir, env.lock), 'utf8');
      const sha256 = createHash('sha256').update(lockText).digest('hex');
      // The models a `--model` names: the pack's catalogue entries whose `serve.env` is this
      // environment (docs/plans/archive/nonneural-3d-modeler.md R7, step 8) — a laddered one's fitting rungs' only, as its
      // install downloaded and its bundle admits (docs/plans/archive/image-generation.md R6) — then those the environment
      // declares (model-training-team Answered 93), each verified into the cache first.
      const models: { id: string; folder: string }[] = [];
      for (const parsed of await servedHostEntries(
        plugin.dir,
        manifest,
        envId,
        () => installBudgetGiB(plugin.dir, manifest),
        props.root,
      )) {
        const cached = await dependencies.store.ensure(parsed);
        models.push({ id: parsed.id, folder: cached.dir });
      }
      const venv = join(paths.modelsDir, `python-${sha256.slice(0, 12)}`);
      const { bundle, bundleId } = await hostBundleOf(venv, ashaHome, manifest.id, env.id);
      return {
        pack: manifest.id,
        env: env.id,
        venv,
        bundle,
        ...(env.serve === undefined ? {} : { entry: join(plugin.dir, env.serve.entry) }),
        bundleId,
        // None for an environment that runs jobs alone (resource-scheduler R14, Answered 17).
        ...(env.memoryGiB === undefined ? {} : { memoryGiB: env.memoryGiB }),
        models,
        // The engine tools' paths, from the pack's engine files as the install computed them.
        engineTools: await hostEngineTools(plugin.dir, manifest, env.id),
      };
    },
    files,
    secrets: new FileSecretStore({
      home: paths.home,
      dir: paths.secretsDir,
      logger,
      pid: props.pid,
      isAlive,
      insideGitTree: dependencies.insideGitTree,
    }),
    setTimer: realSetTimer,
    now: () => Date.now(),
    online: (token) => supervisorBox.current?.isAgentToken(token) === true,
    appendOpen,
  });
  // The meter's file is read only when a module is installed (R38).
  if (installed.size > 0)
    await failingStart('daemon.meter_failed', logger, release, () =>
      modules.meter.load(
        [...installed.values()].filter((m) => m.manifest.cost.model === 'metered').map((m) => m.manifest.id),
      ),
    );
  // coding-agent R10–R12, R20, R24: the folder gate a folder member's launch passes, and the two repository routes'
  // work, which find the token's agent through the supervisor made just below.
  const repo = await makeRepoServices({
    ashaHome,
    root: props.root,
    definitions,
    runner: dependencies.commandRunner,
    path: dependencies.gitEnv.path,
    userHome: homedir(),
    xdgConfigHome: dependencies.gitEnv.xdgConfigHome,
    secrets: () => moduleSecrets.values(),
    scanner: (secrets) => new SecretScanner(secrets),
    runtime: dependencies.runtime,
    agent: (token) => supervisorBox.current?.repoAgent(token),
    logger,
  });
  // coding-team R36, R8: a workspace team's install route, which finds the token's agent and the run's place (its
  // director's image, the run's volumes, its pack's hosts) through the supervisor made just below; its fetch network
  // is the module host's, and the supervisor kills a run's install at the team's stop.
  const installNetworks: FetchNetworks = {
    open: (run, hosts) => modules.host.openFetch(run, hosts),
    close: (run) => modules.host.closeFetch(run),
  };
  const installs = new InstallRoute({
    agent: (token) => supervisorBox.current?.repoAgent(token),
    place: (agent) => present(supervisorBox.current, 'the supervisor').installPlace(agent.container),
    install: (target, request, signal) =>
      runInstall(
        { runtime: dependencies.runtime, networks: installNetworks, logger, homeId: paths.homeId },
        target,
        request,
        signal,
      ),
    stop: (run, controller) =>
      stopInstall({ runtime: dependencies.runtime, networks: installNetworks, homeId: paths.homeId }, run, controller),
  });
  const supervisor = new AgentSupervisor({
    definitions,
    // The notes routes (team-notes R4–R7), under the owner's answer to team-notes-scope (R2).
    notes: new TeamNotesService({ store: notesStore, scopes: TEAM_NOTE_SCOPES, logger }),
    // model-builds R11, R13: a launch ensures its model's engine with the store the model server locates it in.
    ...supervisorEngines,
    store: dependencies.store,
    modelServer: dependencies.modelServer,
    runtime: dependencies.runtime,
    logger,
    fetch: dependencies.fetch,
    root: props.root,
    stagingDir: paths.stagingDir,
    vendor: dependencies.vendor,
    agentLogsDir: paths.agentLogsDir,
    daemonPort,
    chatTimeoutMs: props.chatTimeoutMs,
    tracer,
    clock: () => new Date(),
    state,
    // R192: a tool call's summary is made with every secret of the daemon taken out, in every form it takes escaped, the
    // secrets read at each call and their forms made again only when they change (security review 3).
    redacted: (text) => redact(text, harnessForms()),
    daemonStartedAt,
    files,
    modules,
    userHome: homedir(),
    ashaHome,
    vmResources,
    vmAllocations,
    hwMemsizeBytes: dependencies.hwMemsizeBytes,
    // The binary that will serve the rung: an engine build's when the entry names one (model-ladder R7, ML-C1).
    llamaServerVersion: servingLlamaServerVersion(
      llamaServerVersionOnce(dependencies.commandRunner),
      supervisorEngines.engines,
    ),
    transcript: transcripts,
    // chat step 11, R55: an agent's erase of a thread asks whose API calls it holds.
    apiUsers: (token) => apiCalls.usersOf(token),
    // chat step 11, R61, R64: and has the applications forget the prompts not sent of that thread, not the sends it remembers by key.
    forgetThread: forgetThreadIn(() => present(heldBox.current, 'the held prompts')),
    folders: repo.folders,
    // A data folder team's launch (model-training-team R21): its folder checked again, run/ made, one run at a time.
    dataFolders: new DataFolderGate({ ashaHome, home: homedir(), locks: new FolderLocks() }),
    // resource-scheduler R9: a launch's question, before anything starts.
    resources: scheduler,
    // resource-scheduler R30: a channel's or a whole reset removes its jobs.
    jobs,
    // model-training-team R33: a team's stop and a reset remove its channel's run models.
    runModels,
    // coding-team R8, R36: a team's stop kills its run's install.
    installs,
    // coding-team R8: a team's workspace and packages volumes, one pair per launch, labelled with the home, so the
    // runtime's reclaim removes any a dead daemon left.
    workspaces: new WorkspaceVolumes({
      runtime: dependencies.runtime,
      logger,
      homeId: paths.homeId,
      random: (bytes) => randomBytes(bytes).toString('hex'),
    }),
  });
  supervisorBox.current = supervisor;
  transcriptSecrets.supervisor = supervisor;
  const portalErrors = new PortalErrorLog({ logger, schedule: props.schedule });
  // The one stop trigger (R14), made before the server so its stop route can call it.
  let stopping$: Promise<void> | undefined;
  // Cloud Connect's check-in, started last: boxed, so a stop requested before it starts finds none (and it never starts).
  const cloudBox: { current?: CloudCheckin } = {};
  let settle!: { resolve: () => void; reject: (error: unknown) => void };
  const stopped = new Promise<void>((resolve, reject) => (settle = { resolve, reject }));
  // Awaited by `asha --server` and by stop()'s callers, who see its failure; a stop nobody awaits (a test's daemon) is
  // not an unhandled rejection, and its failure is logged daemon.stop_failed (below).
  stopped.catch(() => undefined);
  // `stoppingFile` (daemon.json as the stop rewrites it, debt-paydown R14) is set only once the server is listening,
  // well below; the `write` closure here that reads it is only called once a stop actually begins, well after that,
  // so it reads it through this box rather than needing it before it exists.
  const stoppingFileBox: { current?: DaemonFile } = {};
  // How long the daemon lives (docs/plans/archive/idle-shutdown.md R1, R6): its checks are armed once it has started, below,
  // and cleared by any stop, whoever began it; its own stops go through the one trigger.
  const lifetime = new DaemonLifetime({
    options: props.lifetime,
    schedule: props.schedule,
    now: props.now ?? (() => Date.now()),
    // A job starting or running is activity, as the agents' work is (resource-scheduler R28); the daemon has no idle stop.
    busy: () => supervisor.busy() || jobs.running(),
    unloadIdle: (idleMs) => dependencies.modelServer.unloadIdle(idleMs),
    running: processRunning,
    requestStop: (stop) => void requestStop(stop),
    logger,
  });
  const requestStop = (source: StopSource): Promise<void> => {
    lifetime.end();
    if (stopping$ !== undefined) {
      logger.info('daemon.stop_requested', { ...source, ignored: true });
      return stopping$;
    }
    logger.info('daemon.stop_requested', { ...source });
    stopping$ = stopDaemon({
      logger,
      // Nothing new starts from here on: a CLI finds this daemon stopping, and the control API answers 503.
      beginStopping: () =>
        markStopping({
          logger,
          write: () => {
            if (stoppingFileBox.current === undefined)
              throw new Error('the stop began before the daemon listened: there is no daemon.json to mark');
            writePrivateFileSync(paths.daemonFile, `${JSON.stringify(stoppingFileBox.current)}\n`);
          },
          remove: () => rm(paths.daemonFile, { force: true }),
          setStopping: () => {
            stopping = true;
            uploads.stop();
            // Every prompt held for a team to start is told `stopped`, and no further one is taken (chat step 10, R49).
            held.stop();
            // Every call in flight is answered 503 `not_running` and cancelled at its agent, and no further one is taken.
            apiCalls.stop();
          },
        }),
      removeDaemonFile: () => removeOwnDaemonFile(paths.daemonFile, props.pid),
      supervisor: running,
      closeServer: async () => {
        // A copy-out in hand is waited for, and every copy-in still pending abandoned (coding-agent R12, R24).
        await repo.routes.close();
        const closed = new Promise<void>((resolve) =>
          server.close(() => {
            resolve();
          }),
        );
        server.closeAllConnections();
        await closed;
        refusals.flush();
        portalErrors.flush();
      },
      runtime: dependencies.runtime,
      moduleHost: modules.host,
      pythonServers,
      modelServer: dependencies.modelServer,
      runModels,
      jobs,
      scheduler,
      closeTraces: () => {
        traces.close();
        transcripts.close();
      },
      bootEnsure: {
        abort: () => {
          bootEnsure.abort.abort(new Error('the daemon is stopping'));
        },
        // Never rejects: the ensure logs its own failure, and its adoption's.
        settled: async () => {
          await bootEnsure.others;
          await bootEnsure.hosts;
        },
      },
      cloud: { stop: () => cloudBox.current?.stop() ?? Promise.resolve() },
      release,
    });
    stopping$.then(settle.resolve, (error: unknown) => {
      // Some of the stop's steps throw without a record of their own: the stop's failure is always findable.
      logger.error('daemon.stop_failed', {
        source: source.source,
        signal: source.source === 'signal' ? source.signal : null,
        error,
      });
      settle.reject(error);
    });
    return stopping$;
  };
  const running = supervisor;
  const onlineChannels = channels;
  // The applications (docs/plans/archive/applications.md, Version 1, R56): read once, here, from this tree; one whose files do
  // not agree is logged and not served, and a tree built without the apps step serves none. Neither stops the start.
  const apps = await AppsServer.load({ folders: appsFolders(props.root), logger });
  const appTeamMembers = installedTeamMembers({
    root: props.root,
    packs,
    installed: (id) => moduleSources.has(id),
    installing: () => bootEnsure.hostsRunning,
    installFailure: (id) => bootEnsure.failed.get(id),
    teamMembers: (team) => definitions.teamMembers(team),
  });
  const appTranscripts = new TranscriptFolder({ dir: transcriptsDir(paths.logsDir), files: nodeTranscriptFiles });
  const appRuns = new AppRuns({
    apps: () => apps.list(),
    // Installed and not being installed: a launch now would start (R58).
    teamInstalled: async (team) => Array.isArray(await appTeamMembers(team)),
    roster: async (team) =>
      rosterOf(
        await definitions.team(team),
        (id) => moduleSources.get(id)?.manifest ?? packs.find((pack) => pack.id === id)?.manifest,
      ),
    online: (channel) => running.list().filter((agent) => agent.channel === channel),
    history: (channel) => channelHistory(appTranscripts, channel),
    launch: async (team, channel, write) => {
      await streamTeamLaunch({ supervisor: running, logger, apiCalls }, onlineChannels.get(channel), team, write, {});
    },
    // Why nothing may launch onto the channel now: the channel's stop in progress, or the daemon's own (chat step 10, R49).
    stopping: (channel) => running.stoppingReason(channel),
    version: props.version,
    build: props.build,
  });
  // An application's optional modules, set up from its page (docs/plans/chat.md, "Capabilities"): the key stored by
  // the store's own writer, the caps by the meter's, and the test made through the module as an agent's call is.
  const moduleSetup = new ModuleSetup({
    manifest: (id) => modules.installed.get(id)?.manifest,
    optionalOf: async (slug) => {
      const app = apps.list().find((each) => each.application.slug === slug);
      if (app === undefined) return [];
      const teams = await Promise.all(app.application.teams.map((team) => definitions.team(team)));
      return [
        ...new Set(teams.flatMap((team) => team.members.flatMap((member) => member.recipe.optionalModules ?? []))),
      ];
    },
    secretNames: (id) => modules.secrets.names(id),
    storeSecret: (id, name, value) => modules.secrets.set(id, name, value),
    meterState: (id) => modules.meter.state(id),
    caps: (id) => modules.meter.caps(id),
    spent: (id) => {
      const status = modules.meter.status(id);
      return status === undefined ? undefined : { day: status.day, month: status.month };
    },
    enable: (id, caps) => running.enableModule(id, caps),
    launchedWithout: (slug, id) => running.launchedWithout(appChannel(slug), id),
    call: (id, tool, args) => running.moduleSetupCall(id, tool, args),
    now: () => Date.now(),
    log: (event, fields) => {
      logger.info(event, fields);
    },
  });
  // The prompts held for an application's team to start (chat step 10, R45 to R50): the start is `appRuns`'s, so a prompt
  // joins a start in flight; the post and the copy of a file are the server's, which owns the conversation's wire form.
  const held = new HeldPrompts<HeldRequest>({
    start: async (slug, write) => {
      await appRuns.start(
        present(
          apps.list().find((app) => app.application.slug === slug),
          `the application ${slug} a prompt names`,
        ),
        write,
      );
    },
    bring: (slug, prompt) => bringHeldPrompt({ channels, files, uploads, logger }, slug, prompt),
    post: (slug, prompt, run) => postHeldPrompt({ channels, logger }, slug, prompt, run),
    now: () => Date.now(),
    schedule: props.schedule,
    logger,
    // A website prompt that comes after the input went is never held (R237); accessBox is the relay's last verdict.
    webInput: () => webInputOn(accessBox.current),
  });
  heldBox.current = held;
  // This Mac's account as a user id: the user of an opening code asked for without one, and the relay's binding default.
  const loginUser = loginNameToUserId(userInfo().username);
  // The keys of signed-in website sessions (chat part 2, T6, T7), in memory only, held apart from the local keys, on the
  // same clock, randomness and timers; a key is made only for an application that declares an API (R116, O10), and
  // its user is worked out from the session's binding against this Mac's account (R131).
  const sessionKeys = new SessionKeys({
    now: () => Date.now(),
    random: (bytes) => randomBytes(bytes),
    setTimer: (ms, run) => props.schedule(run, ms),
    onError: (error) => {
      try {
        logger.error('apps.key_listener_failed', { error });
      } catch {
        // Already said: the log echoed the record on stderr with `unwritten`, why its file could not take it (log.ts).
      }
    },
    hasApi: (slug) => apps.get(slug)?.application.api !== undefined,
    loginUser,
  });
  // One view of both stores (key-view.ts): every key is found there, and every stream and call under one ends with it.
  const keys = new KeyView(appKeys, sessionKeys);
  // The proofs of the website sessions (chat part 2, T6, T10; R193), in memory only: the relay's hand-over issues one
  // with each opening code (T11), and `POST /v1/apps/proof` answers with it. They end as the session's keys do.
  const directProofs = new DirectProofs({ now: () => Date.now(), random: (bytes) => randomBytes(bytes) });
  // The website origin of the binding, as the relay last read it (cloud/client.ts `webOrigin`; T11, R183): none until
  // then and none once unbound, so no request is the website's before the relay has read a binding.
  const site: { current: string | undefined } = { current: undefined };
  // The writes in flight under a website session's key, straight to this server or by the relay (T11's fix round, R237):
  // the website's input or switch going ends each at once, told it may have run.
  const sessionWrites = new SessionWrites();
  // The website's access to the applications with an API (chat part 2, T9), as the relay's tick last read it: `off`
  // until it is read, so no session key reaches anything before then. Its end is the daemon's: at `off` every session
  // key, opening code and proof ends, and every call and stream under a key with it, the relay's and the page's alike
  // (T11); at `watch` or `off` the prompts the website held are taken back (R183, R195); a shared person the mint no
  // longer names loses what they held (R50, R136).
  const accessBox: { current: WebAccess } = { current: 'off' };
  const access = {
    hasApi: (slug: string) => apps.get(slug)?.application.api !== undefined,
    changed: (next: WebAccess) => {
      accessBox.current = next;
      webAccessChanged(next, {
        writes: (failure) => {
          sessionWrites.cutAll(failure);
        },
        endAll: () => {
          directProofs.endAll();
          sessionKeys.endAll();
        },
        inputOff: () => {
          held.inputOff();
        },
      });
    },
    left: (user: string) => {
      held.drop(user);
    },
  };
  // The returned files of a channel with no space in this run (files/saved.ts): the downloads' and the deletes', and
  // whose channel a file is.
  const savedFiles = new SavedDownloads({
    state,
    logger,
    live: (channel) => files.exists(channel),
    boundMs: downloadBoundMs,
  });
  const server = createDaemonServer({
    apps,
    appRuns,
    supervisor,
    repo: repo.routes,
    install: installs,
    jobs: new JobService({ runner: jobs, store: jobStore }),
    runModels,
    datasets,
    // resource-scheduler R33: the scheduler's view with every job not discarded, read now.
    resources: async () => ({ ...scheduler.snapshot(), jobs: viewJobs(await jobStore.all()) }),
    channels,
    files,
    uploads,
    savedFiles,
    logger,
    version: props.version,
    build: props.build,
    startedAt: new Date().toISOString(),
    ...startedBy.served,
    runId,
    pid: props.pid,
    heartbeatMs: props.heartbeatMs,
    credential,
    relayCredential,
    appKeys: {
      openingCode: (slug, user) => appKeys.openingCode(slug, user),
      trade: (code) => appKeys.trade(code),
      find: (secret, origin) => keys.find(secret, origin),
      onEnd: (id, ended) => keys.onEnd(id, ended),
      end: (id) => {
        keys.end(id);
      },
    },
    // The website's access and origin as a session key's rules read them (chat part 2, T7): the access as the relay's
    // tick gave it (T9, `accessBox`), read through `webAccessOf` there; the origin as the relay last read the binding
    // (T11, `site`), the one origin a page key is tied to.
    webAccess: () => accessBox.current,
    webOrigin: () => site.current,
    // The website's direct path (chat part 2, T10, R193): a code of a website session traded from the website's origin,
    // and the proofs of the sessions, which the relay's hand-over issues into (T11).
    sessionTrade: (code, origin) => sessionKeys.trade(code, origin),
    sessionWrites,
    proofs: directProofs,
    secrets: harnessSecrets,
    apiCalls,
    apiStreams,
    held,
    // The memory of the pages' sends by their key, one for the daemon's run (chat step 9, R17, R42).
    sends: new Sends(),
    licenceOffers: new LicenceOffers(keys),
    moduleSetup,
    loginUser,
    // A returned file's channel: its space's while it is held, else the saved files' of a channel with no space now.
    fileChannel: async (id) => files.channelOf(id) ?? (await savedFiles.channelOf(id)),
    port: daemonPort,
    agentHostAddress: dependencies.runtime.hostAddress,
    refusals,
    traces,
    stopping: () => stopping,
    portal,
    portalErrors,
    telemetry: (channel) => {
      // A poll for a channel nothing has used creates none (it has no agents to show).
      const known = onlineChannels.existing(channel);
      return telemetry.answer(
        channel,
        known === undefined ? [] : running.telemetryAgents(known),
        running.modelCallsInFlight(),
      );
    },
    definitions: () => definitions.catalog(),
    demos: () => listDemos({ root: props.root, channelExists: (name) => onlineChannels.existing(name) !== undefined }),
    workflows: (all) =>
      listWorkflows(
        {
          root: props.root,
          teamMembers: installedTeamMembers({
            root: props.root,
            packs,
            installed: (id) => moduleSources.has(id),
            installing: () => bootEnsure.hostsRunning,
            installFailure: (id) => bootEnsure.failed.get(id),
            teamMembers: (team) => definitions.teamMembers(team),
          }),
        },
        all,
      ),
    requestStop: () => void requestStop({ source: 'portal' }),
    stopIdleModels: () => dependencies.modelServer.stopIdle(() => running.modelsInUse()),
    activity: () => lifetime.begin(),
    now: () => performance.now(),
    // The slow-request line's own timer, one per request: never the start's `schedule`, whose pending timers are the
    // lifetime's and the logs' windows, which the stop's tests count (tests/unit/daemon-stop.test.ts).
    schedule: timerSchedule,
  });
  // The records an earlier daemon of this home left starting or running set interrupted, and a process of theirs still
  // running stopped when its pid, start time and --job id all match (resource-scheduler R26): the lock guarantees no
  // live daemon of this home runs one. Before the server listens.
  await failingStart('daemon.job_sweep_failed', logger, release, () => jobs.sweep());
  const port = await listenOnLoopback(server, release, logger);
  portBox.current = port;
  const file: DaemonFile = { pid: props.pid, port, credential };
  // daemon.json as the stop rewrites it (debt-paydown R14); set once the daemon listens, before any stop can begin.
  stoppingFileBox.current = { ...file, stopping: true };
  // Mode 0600 by create-and-rename: never a stale file's mode, never half written. A write that fails closes the
  // listening server before daemon.lock is released.
  await failingStart(
    'daemon.file_failed',
    logger,
    async () => {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
      await release();
    },
    () => writePrivateFile(paths.daemonFile, `${JSON.stringify(file)}\n`),
  );
  logger.info('daemon.started', {
    pid: props.pid,
    port,
    version: props.version,
    build: props.build,
    home: paths.home,
    runId,
    ...startedBy.logged,
  });
  // The boot's tree-module ensure (docs/plans/archive/boot-module-ensure.md R1), started only now that daemon.json is
  // written: the start's own install of the repository's modules, awaited by launches (R2), never by the boot.
  // Counted as work by the lifetime until both stages settle, which counts as activity (host-pack-auto-install R4).
  const bootEnsured = startBootEnsure(lifetime.begin());
  // The thumbnailer's staged contexts that a build holds, so a prune never removes one in use (debt D322).
  const thumbnailContexts = new StagedContexts();
  // asha-vm R16: the VM's sizes against the rule's, at the start itself — one listing read, no VM started for it;
  // unawaited, as the ensure is, so the start's consumers keep their bounds. It rejects only on a fault that is no
  // refusal (a bug), which is logged here rather than left to end the process unseen (PRINCIPLES §11).
  void vmChecks.checkAtStart().catch((error: unknown) => {
    logger.error('vm.size_check_failed', { error });
  });
  // Cloud Connect's check-in (docs/plans/archive/cloud-connect-binding.md): a bound home checks in now; an unbound one never does,
  // and none starts once a stop has been requested.
  cloudBox.current = startCloud({
    paths,
    logger,
    pid: props.pid,
    isAlive,
    insideGitTree: dependencies.insideGitTree,
    version: props.version,
    build: props.build,
    lastActivity: () => lifetime.lastActivity(),
    stopping: () => stopping$ !== undefined,
    openSocket: dependencies.relaySocket,
    // Cloud Connect 2's relay (the web plan cloud-connect-wake-telemetry): an open session is the daemon's work; a
    // sample counts the agents online and names every model loaded now (R28 as amended 2026-12-06): the chat models
    // llama.cpp has ready and each host environment's pipeline, never a model an agent names but no server holds.
    relay: {
      begin: () => lifetime.begin(),
      agents: () => supervisor.list().length,
      models: () => loadedModels(dependencies.modelServer.loaded(), pythonServers.held()),
      memory: { parts: (wanted) => scheduler.memoryParts(wanted), loginName: userInfo().username },
      // R28 as amended 2026-12-07: a model server this daemon does not own is named by the catalogue entry its alias
      // names; an id the catalogue has no entry for, or one that does not parse, names nothing.
      catalogueEntry: async (id) => {
        try {
          return await definitions.model(id);
        } catch (error) {
          if (error instanceof DefinitionError) return undefined;
          throw error;
        }
      },
      // Cloud Connect 3: its relay is a client of this daemon's own control API, as the portal is, with its own
      // credential (docs/plans/chat.md R4), never the control credential.
      channels: {
        port: () => port,
        credential: relayCredential,
        secrets: harnessSecrets,
        consequential: (channel, handle, tool) => supervisor.toolMayBeConsequential(channel, handle, tool),
        loginUser,
        // The console's live fields (docs/plans/archive/console-live-fields.md R7, R8): a channel's own record of its newest
        // message; one nothing has used yet has had none.
        lastAt: (channel) => channels.existing(channel)?.lastMessageAt() ?? null,
        // The relay's calls in (docs/plans/chat.md, the Part 2 list S1): a session's relay keys, issued and ended here.
        // A session's close ends its proofs with its keys and codes, the relay's and the page's at once (S3; T11).
        sessionKeys: {
          issue: (binding, slug) => sessionKeys.issue(binding, slug),
          onEnd: (id, ended) => sessionKeys.onEnd(id, ended),
          originOf: (secret) => sessionKeys.originOf(secret),
          endSession: (sid) => {
            directProofs.endSession(sid);
            sessionKeys.endSession(sid);
          },
        },
        access,
        // The direct path's hand-over (T11): its codes and proofs, and the binding's website origin the relay sets.
        direct: { codes: sessionKeys, proofs: directProofs, site },
      },
      // The console's applications (console-live-fields R1, R2, R4): the modules the daemon holds now, the boot's
      // ensure adopted, and every change of a job's record.
      apps: {
        modules: () => [...moduleSources.values()].map((each) => each.manifest),
        jobs: (listener) => jobs.observe(listener),
      },
      // Cloud Connect 4's uploads: through the proxy the daemon's environment names (https_proxy, no_proxy, as curl
      // reads them), or straight to the bucket where it names none (upload-proxy.ts).
      uploadAgent: dependencies.uploadAgent ?? uploadAgents(process.env),
      // Cloud Connect 4's thumbnails: the image of the tree's images/thumbnailer by its exact digest tag, and the one
      // container per file, both only in a home that has agreed to the thumbnailer's notice (licence-agreement R11).
      thumbnails: thumbnailHooks({
        agreementFile: join(ashaHome, LICENCE_AGREEMENT_FILE),
        dockerSocket: dependencies.dockerSocket,
        commandRunner: dependencies.commandRunner,
        images: dependencies.runtime,
        stage: async () =>
          stageAgentImage({
            root: props.root,
            image: await definitions.image(THUMBNAIL_IMAGE_NAME),
            stagingParent: paths.stagingDir,
            contexts: thumbnailContexts,
            ...(dependencies.vendor === undefined ? {} : { vendor: dependencies.vendor }),
          }),
        now: () => Date.now(),
        logger,
      }),
      // Cloud Connect 6's remote inference: a paired connector's requests, served by this daemon's own gateway with
      // a remote caller's bounds and a lease that never evicts (the web plan cloud-connect-inference, R40).
      inference: {
        call: (modelId, body, closed, onOutput, dropped) =>
          supervisor.remoteChatCall(modelId, body, closed, onOutput, dropped),
        bounds: (modelId) => supervisor.remoteChatBounds(modelId),
      },
    },
  });
  // Armed only now that the daemon listens and daemon.json is written: no lifetime stop can come before a stop can run.
  lifetime.start();

  return {
    port,
    bootEnsured,
    requestStop: (source) => void requestStop(source),
    stopped,
    stop: () => requestStop({ source: 'call' }),
  };
}

/**
 * The start's last step before daemon.json: the server listening on 127.0.0.1 at a port the system picks, which it
 * answers. A listen that fails is logged daemon.listen_failed, releases daemon.lock, then fails the start with the
 * listen's own error, as the start's other steps after the lock do. (Before 2026-10-23 it was the one start failure
 * with no record: its error reached `asha --server` alone.)
 */
export async function listenOnLoopback(server: Server, release: () => Promise<void>, logger: Logger): Promise<number> {
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
  } catch (error) {
    logger.error('daemon.listen_failed', { error });
    await release();
    throw error;
  }
  return (server.address() as AddressInfo).port;
}

/** How long the stop waits, after the reclaim, for approved calls to be audited (R12 (e)); inside R34's sum, beside the model servers' 10 s. */
export const APPROVED_SETTLE_MS = 1_000;

/**
 * The stop's first step (debt-paydown R14, D21): daemon.json rewritten with `stopping: true` — so a CLI reading it
 * mid-stop sees a stopping daemon, not an absent one — then the flag that makes the control API answer 503. The write
 * is synchronous, so no request is served between it and the flag: the stop route's second request is refused, as
 * before R14 (portal A15). A write that fails is logged daemon.stopping_file_failed, the flag set, and the file removed
 * as before R14; the stop goes on.
 */
export async function markStopping(props: {
  readonly logger: Logger;
  readonly write: () => void;
  readonly remove: () => Promise<void>;
  readonly setStopping: () => void;
}): Promise<void> {
  try {
    props.write();
  } catch (error) {
    props.logger.error('daemon.stopping_file_failed', { error });
    props.setStopping();
    await props.remove();
    return;
  }
  props.setStopping();
}

/**
 * Removes daemon.json only while it is still this daemon's (its pid): after the lock is released, a new daemon of the
 * home may already have written its own, which is left in place. Gone already is fine; one naming no pid — not JSON,
 * or JSON but no object, or an object with none — is no daemon's, and is removed; one that cannot be read fails.
 */
export async function removeOwnDaemonFile(path: string, pid: number): Promise<void> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    // Not JSON: no daemon's file, so not another daemon's either; ours was written whole, by rename.
    if (!(error instanceof SyntaxError)) throw error;
  }
  // JSON that is no object (`null`, a number, a string) names no pid either: `null.pid` threw a TypeError here, which
  // failed the stop at its last step (the cleanup review's round 2, R2-COVERAGE-003).
  const holder = typeof parsed === 'object' && parsed !== null ? (parsed as { pid?: unknown }).pid : undefined;
  if (holder === undefined || holder === pid) await rm(path, { force: true });
}

export interface StopDaemonProps {
  readonly logger: Logger;
  /** Marks the daemon stopping: daemon.json says so, and the control API answers 503 (markStopping). */
  readonly beginStopping: () => Promise<void>;
  /** Removes daemon.json: the stop's last step, once daemon.lock is released (debt-paydown R14). */
  readonly removeDaemonFile: () => Promise<void>;
  readonly supervisor: Pick<AgentSupervisor, 'stopAll' | 'approvedSettled'>;
  /** Closes the HTTP server, once every agent is gone. */
  readonly closeServer: () => Promise<void>;
  readonly runtime: Pick<ContainerRuntime, 'reclaim'>;
  /** Told just before the reclaim, so that its removal of the module containers and the proxy is not their failure. */
  readonly moduleHost: Pick<ModuleHost, 'reclaimBegins'>;
  /** The host executor's servers (docs/plans/archive/nonneural-3d-modeler.md R7), stopped at the daemon's stop. */
  readonly pythonServers: Pick<PythonServer, 'stopAll'>;
  /** The jobs (resource-scheduler R26): every one stopped at once, ending `interrupted`, before the servers stop. */
  readonly jobs: Pick<JobRunner, 'stopAll'>;
  /** The scheduler, whose sampling loop ends once the servers and jobs have stopped. */
  readonly scheduler: { stop(): Promise<void> };
  readonly modelServer: Pick<ModelServer, 'stopAll'>;
  /** The run models (model-training-team R33): every lease released just before the model servers stop, with them. */
  readonly runModels: Pick<RunModelService, 'releaseAll'>;
  /** The trace files' and the transcripts' day's drop counts, if any (inspectable-logs R5 (c)). */
  readonly closeTraces: () => void;
  /**
   * The boot's tree-module ensure (boot-module-ensure R6 as amended; the code review's R5-DESIGN-001): aborted as the
   * stop begins, so it installs no further module and stages no install in flight, and settled before daemon.lock is
   * released, so no install runs outside the lock and nothing it started keeps the process alive. `settled` never
   * rejects.
   */
  readonly bootEnsure: { readonly abort: () => void; readonly settled: () => Promise<void> };
  /** Cloud Connect's check-in, stopped first (docs/plans/archive/cloud-connect-binding.md); absent in a stop a test builds alone. */
  readonly cloud?: { stop(): Promise<void> };
  /** Releases daemon.lock. */
  readonly release: () => Promise<void>;
}

/**
 * `failure` and `settleFailure` below are set only from a caught rejection, and every one of this stop's own steps
 * throws or rejects with an `Error` (never anything else) — asserted here, loudly, rather than defaulted, so the
 * exact object caught is what gets thrown (its identity matters to callers logging or comparing it).
 */
function caughtError(value: unknown, what: string): Error {
  if (!(value instanceof Error)) throw new TypeError(`${what} was caught as a non-Error (${typeof value})`);
  return value;
}

/**
 * The daemon's full stop, in its order (agent-persistence R10 summed it at 86 s against the CLI's 90 s; 85 s since
 * the model servers stop beside the reclaim, 2026-10-02; 2,245 s against the CLI's 2,250 s since film-crew decision 86
 * raised the model-call bound, 2026-11-18; 2,247 s since each open page is told first, 2 s at most, 2026-12-11): agents first — each persisted one's ack awaited without a signal,
 * checkpointed, then drained; every other drained with its 2,230 s grace; a persisted channel's board
 * checkpointed once they are — while the server still answers them and the model servers still run (the stop-time
 * race, docs/plans/archive/enterprise-targets.md, F2); then the server; then, at once, the model servers (their 10 s SIGTERM
 * grace) beside this home's containers, networks and rules (the reclaim, about 1 s, more with module objects) and the
 * approved calls' wait (R12 (e)). A reclaim that fails still lets the rest stop, then fails the stop.
 */
export async function stopDaemon(props: StopDaemonProps): Promise<void> {
  const { logger } = props;
  logger.info('daemon.stopping', {});
  await props.beginStopping();
  props.bootEnsure.abort();
  await props.cloud?.stop();
  await props.supervisor.stopAll('daemon stopping');
  await props.closeServer();
  // Every job stopped at once and ended `interrupted`, before the host and model servers stop (resource-scheduler R26):
  // each SIGTERM, SIGKILL 10,000 ms later, 5,000 ms more, so at most 15,000 ms added.
  await props.jobs.stopAll();
  // The model servers stop beside the reclaim: every agent has gone, so nothing calls them, and neither waits on the
  // other. Their 10 s grace then covers the reclaim and the approved wait instead of following them (extension-modules
  // A38 (d), 2026-10-02: 16 module containers and networks add about 2.5 s to the reclaim, P7). Its failure is held
  // here, so it is never an unhandled rejection, and thrown once the reclaim and the wait are done, as before.
  // A run model does not outlive the daemon (model-training-team R33): its lease released, its server stopped with all.
  props.runModels.releaseAll();
  const servers = props.modelServer.stopAll().then(
    () => undefined,
    (error: unknown) => ({ error }),
  );
  // The host environments' servers stop beside them (3d-modeler R7): every agent has gone, so nothing calls them.
  const pythonStop = props.pythonServers.stopAll().then(
    () => undefined,
    (error: unknown) => ({ error }),
  );
  let failure: unknown;
  try {
    // From here a module container's or the proxy's exit is the reclaim's removal; before it, through the drain, each
    // was a failure, logged with its cause (the s2 review's R1-DESIGN-052).
    props.moduleHost.reclaimBegins();
    // The home's containers, the spaces' holders among them, then its volumes (agent-files R10a).
    const { volumes } = await props.runtime.reclaim();
    if (volumes > 0) logger.info('files.space_removed', { volumes });
  } catch (error) {
    logger.error('daemon.reclaim_failed', { error });
    failure = error;
  }
  // An approved call in flight ends with its container, removed above: its outcome audited before the daemon exits (extension-modules R12 (e)).
  let settleFailure: unknown;
  try {
    await props.supervisor.approvedSettled(APPROVED_SETTLE_MS);
  } catch (error) {
    settleFailure = error;
  }
  // The servers' stops are read whatever came before them, so no failure is dropped (PRINCIPLES §11): each server's is
  // logged, the model servers' first, and the first of them thrown, the traces, daemon.lock and daemon.json kept, as
  // before the overlap. The approved wait's failure is logged when a server's is thrown in its place; thrown, it is the
  // stop's caller's to log (daemon.stop_failed).
  const stopped = await servers;
  const pythonStopped = await pythonStop;
  await props.scheduler.stop();
  if (stopped !== undefined) logger.error('daemon.model_servers_stop_failed', { error: stopped.error });
  if (pythonStopped !== undefined) logger.error('daemon.python_servers_stop_failed', { error: pythonStopped.error });
  const serverFailure = stopped ?? pythonStopped;
  if (serverFailure !== undefined) {
    if (settleFailure !== undefined) logger.error('daemon.approved_settle_failed', { error: settleFailure });
    throw serverFailure.error;
  }
  if (settleFailure !== undefined) throw caughtError(settleFailure, "the approved calls' settle wait");
  // After every agent has left: their deliveries' spans and transcript lines are written; then the day's drop counts.
  props.closeTraces();
  // The ensure aborted above has settled before the lock is free: its install in flight, if any, ends at its own
  // bounds and promotes nothing.
  await props.bootEnsure.settled();
  await props.release();
  // After the lock is free: a CLI that finds no file finds the lock free too (R14; the plan's decided item 9).
  await props.removeDaemonFile();
  if (failure !== undefined) throw caughtError(failure, 'the reclaim');
  logger.info('daemon.stopped', {});
}
