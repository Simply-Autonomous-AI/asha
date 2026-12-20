// The composition root's own decisions (src/daemon/compose.ts), each on a real startDaemon with the daemon fakes: the
// start's check of saved state (agent-persistence R2, R4, R9 (h)), each start failure's record and what it leaves
// held, the meter's read at start (extension-modules R38), the control API's routes as compose.ts wires them
// (definitions, demos, telemetry, the portal's stop, a channel's stop, the upload's secrets), the lifetime's stop
// (idle-shutdown R1, R3), the stop's failure record, the stopping file that cannot be written, the listen, the
// production adapters `asha --server` is given, and the API registry's wiring to the daemon's own channels (a member
// of an application's channel is a team that runs and a handle that serves; chat steps 7 and 8).

import { Scheduler } from '../../src/daemon/resources/index.js';
import { createHash } from 'node:crypto';
import { chmodSync } from 'node:fs';
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { availableParallelism, cpus, homedir, tmpdir, totalmem } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import {
  daemonVmAllocations,
  listenOnLoopback,
  MAX_AGENT_POSTS_PER_CONVERSATION,
  productionDependencies,
  settleSharedVm,
  startDaemon,
  stopDaemon,
  type StartDaemonProps,
} from '../../src/daemon/compose.js';
import { runCli } from '../../src/cli/commands.js';
import { cliContext, serverSpawner, type CliAdapters } from '../../src/cli/process-context.js';
import { VM_SIZE_SETS } from '../../src/daemon/container-runtime/vm.js';
import { AgentStartFailed, AgentSupervisor } from '../../src/daemon/agents/index.js';
import type { ApiCalls } from '../../src/daemon/apps/api-calls.js';
import type { Channels } from '../../src/daemon/channel/index.js';
import {
  ColimaRuntime,
  ContainerRuntimeError,
  DockerSocketUnknown,
  freshVmAllocations,
  readVmAllocations,
  readVmReport,
  reclaimScript,
  VmReportUnread,
  type Reclaimed,
  type VmAllocations,
} from '../../src/daemon/container-runtime/index.js';
import { DefinitionError, Definitions } from '../../src/daemon/definitions/index.js';
import type { ChannelFileSpaces, DiskReading } from '../../src/daemon/files/index.js';
import { SEARCH_TIMEOUT_MS, STAGE_TIMEOUT_MS, type DatasetStager } from '../../src/daemon/datasets/index.js';
import type { LifetimeOptions } from '../../src/daemon/lifetime.js';
import type { LogFields } from '../../src/daemon/log.js';
import { LlamaCppServer, type EngineServing } from '../../src/daemon/model-server/index.js';
import { LocalEngineStore, type EngineStore } from '../../src/daemon/engine-store/index.js';
import { HuggingFaceModelStore, volumeFreeBytes } from '../../src/daemon/model-store/index.js';
import { realSetTimer, type InstalledModule, type ModuleServicesProps } from '../../src/daemon/modules/index.js';
import { InstallRefused } from '../../src/daemon/modules/install.js';
import { ModuleRefused } from '../../src/daemon/modules/launch.js';
import { realOrphanSweep } from '../../src/daemon/model-server/index.js';
import { PortalFileMissing, PortalFiles, type PortalFolders } from '../../src/daemon/portal/index.js';
import { writePrivateFile } from '../../src/daemon/private-file/index.js';
import {
  ExecCommandRunner,
  SpawnInteractiveLauncher,
  SpawnProcessLauncher,
  isAlive,
} from '../../src/daemon/process/index.js';
import { bundleKeyFor, type BundlePaths } from '../../src/daemon/python/bundle.js';
import { installedEnvDigest } from '../../src/daemon/python/env-image.js';
import type { PythonServer, PythonServerProps } from '../../src/daemon/python/server.js';
import { StateInsideGitTree, nodeStateFs } from '../../src/daemon/state/index.js';
import { present } from '../../src/shared/assert-present.js';
import { ManifestInvalid, parseModuleManifest } from '../../src/shared/modules.js';
import { EXIT } from '../../src/shared/lines.js';
import { ensureHome, harnessPaths, insideGitTree, type HarnessPaths } from '../../src/shared/paths.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { Routes, type Delivery } from '../../src/shared/protocol.js';
import { sseEvents } from '../../src/shared/sse.js';
import {
  FIXTURE_RECIPE,
  FAKE_VM,
  FakeModelServer,
  FakeRuntime,
  FakeStore,
  TEST_LIFETIME,
  fixtureRoot,
  FAKE_PROCESSES,
  fakeVmAllocations,
  NO_DATASET_HOST,
} from '../helpers/daemon-fakes.js';
import {
  FakeInteractive,
  FakeLauncher,
  FakeRunner,
  ManualSchedule,
  RecordingLogger,
  fail,
  ok,
} from '../helpers/fakes.js';
import { agreeToLicences } from '../helpers/licences.js';
import {
  installedModule,
  providerManifest,
  pythonEnv,
  pythonPackFiles,
  pythonPackManifest,
  toolModuleManifest,
  writeModuleDir,
} from '../helpers/modules.js';
import { persistenceRoot } from '../helpers/persistence.js';
import { portalStub } from '../helpers/portal-folders.js';
import { colimaBreaks, dockerBreaks } from '../helpers/r4-calls.js';
import { homebrewPythonKeg, skipOffMacOS } from '../helpers/host-platform.js';

/** The Homebrew-shaped Python keg the venvs below were made from (a Linux machine has no /opt/homebrew). */
const brewKeg = homebrewPythonKeg();

/**
 * What compose.ts hands the adapters and services it builds, recorded by the mocks below: each is the real class or
 * function, called with the same props, so a daemon runs as ever. These props are the composition root's own decisions
 * (docs/plans/archive/nonneural-3d-modeler.md R3, R7; the adapters' production configuration), compared whole by the tests that read them.
 */
const built = vi.hoisted(() => ({
  colima: [] as ConstructorParameters<typeof ColimaRuntime>[0][],
  llamaCpp: [] as ConstructorParameters<typeof LlamaCppServer>[0][],
  huggingFace: [] as ConstructorParameters<typeof HuggingFaceModelStore>[0][],
  /** The engines each AgentSupervisor compose.ts made was given (model-builds R13). */
  supervisorEngines: [] as unknown[],
  /** The redaction each AgentSupervisor compose.ts made was given (chat part 2, T7; R192). */
  supervisorRedacted: [] as ((text: string) => string)[],
  /** The props of each LocalEngineStore compose.ts made (model-builds R11). */
  engineStores: [] as ConstructorParameters<typeof LocalEngineStore>[0][],
  python: [] as PythonServerProps[],
  /** The PythonServer each props built. */
  pythonServers: [] as PythonServer[],
  moduleServices: [] as ModuleServicesProps[],
  /** The props of each Channels compose.ts made. */
  channels: [] as ConstructorParameters<typeof Channels>[0][],
  /** Each Channels compose.ts made, the one its other parts read (chat step 8: the API registry's membership). */
  channelsMade: [] as Channels[],
  /** The props of each ApiCalls compose.ts made (chat step 8). */
  apiCalls: [] as ConstructorParameters<typeof ApiCalls>[0][],
  /** Each renderEntitlements call's paths, and what it rendered. */
  entitlements: [] as { readonly paths: BundlePaths; readonly rendered: Promise<string> }[],
  /** The props of each ChannelFileSpaces compose.ts made (film-crew decision 63: its disk reading). */
  fileSpaces: [] as ConstructorParameters<typeof ChannelFileSpaces>[0][],
  /** The props of each DatasetStager compose.ts made (model-training-team R20: its dataset host). */
  datasetStagers: [] as ConstructorParameters<typeof DatasetStager>[0][],
  /** Every 32-byte value `randomBytes` gave, as hex, in order: the credentials a daemon makes are among them (chat step 12a). */
  randomValues: [] as string[],
}));

// `randomBytes` as ever, each 32-byte value it gives also recorded: a daemon's credentials are unknown to a test but for
// these, and the one that the relay holds is found as the one the daemon accepts.
vi.mock('node:crypto', async (original) => {
  const actual = await original<typeof import('node:crypto')>();
  const recording = ((size: number) => {
    const bytes = actual.randomBytes(size);
    if (size === 32) built.randomValues.push(bytes.toString('hex'));
    return bytes;
  }) as typeof actual.randomBytes;
  return { ...actual, randomBytes: recording, default: { ...actual, randomBytes: recording } };
});

vi.mock('../../src/daemon/container-runtime/index.js', async (original) => {
  const actual = await original<typeof import('../../src/daemon/container-runtime/index.js')>();
  class RecordedColimaRuntime extends actual.ColimaRuntime {
    constructor(props: ConstructorParameters<typeof actual.ColimaRuntime>[0]) {
      super(props);
      built.colima.push(props);
    }
  }
  return { ...actual, ColimaRuntime: RecordedColimaRuntime };
});
vi.mock('../../src/daemon/model-server/index.js', async (original) => {
  const actual = await original<typeof import('../../src/daemon/model-server/index.js')>();
  class RecordedLlamaCppServer extends actual.LlamaCppServer {
    constructor(props: ConstructorParameters<typeof actual.LlamaCppServer>[0]) {
      super(props);
      built.llamaCpp.push(props);
    }
  }
  return { ...actual, LlamaCppServer: RecordedLlamaCppServer };
});
vi.mock('../../src/daemon/model-store/index.js', async (original) => {
  const actual = await original<typeof import('../../src/daemon/model-store/index.js')>();
  class RecordedHuggingFaceModelStore extends actual.HuggingFaceModelStore {
    constructor(props: ConstructorParameters<typeof actual.HuggingFaceModelStore>[0]) {
      super(props);
      built.huggingFace.push(props);
    }
  }
  return { ...actual, HuggingFaceModelStore: RecordedHuggingFaceModelStore };
});
vi.mock('../../src/daemon/agents/index.js', async (original) => {
  const actual = await original<typeof import('../../src/daemon/agents/index.js')>();
  class RecordedAgentSupervisor extends actual.AgentSupervisor {
    constructor(props: ConstructorParameters<typeof actual.AgentSupervisor>[0]) {
      super(props);
      built.supervisorEngines.push(props.engines);
      built.supervisorRedacted.push(props.redacted);
    }
  }
  return { ...actual, AgentSupervisor: RecordedAgentSupervisor };
});
vi.mock('../../src/daemon/engine-store/index.js', async (original) => {
  const actual = await original<typeof import('../../src/daemon/engine-store/index.js')>();
  class RecordedLocalEngineStore extends actual.LocalEngineStore {
    constructor(props: ConstructorParameters<typeof actual.LocalEngineStore>[0]) {
      super(props);
      built.engineStores.push(props);
    }
  }
  return { ...actual, LocalEngineStore: RecordedLocalEngineStore };
});
vi.mock('../../src/daemon/python/server.js', async (original) => {
  const actual = await original<typeof import('../../src/daemon/python/server.js')>();
  class RecordedPythonServer extends actual.PythonServer {
    constructor(props: PythonServerProps) {
      super(props);
      built.python.push(props);
      built.pythonServers.push(this);
    }
  }
  return { ...actual, PythonServer: RecordedPythonServer };
});
vi.mock('../../src/daemon/python/bundle.js', async (original) => {
  const actual = await original<typeof import('../../src/daemon/python/bundle.js')>();
  return {
    ...actual,
    renderEntitlements: (paths: BundlePaths, present?: (path: string) => Promise<boolean>) => {
      const rendered = actual.renderEntitlements(paths, present);
      built.entitlements.push({ paths, rendered });
      return rendered;
    },
  };
});
vi.mock('../../src/daemon/modules/index.js', async (original) => {
  const actual = await original<typeof import('../../src/daemon/modules/index.js')>();
  return {
    ...actual,
    createModuleServices: (props: ModuleServicesProps) => {
      built.moduleServices.push(props);
      return actual.createModuleServices(props);
    },
  };
});

vi.mock('../../src/daemon/channel/index.js', async (original) => {
  const actual = await original<typeof import('../../src/daemon/channel/index.js')>();
  class RecordedChannels extends actual.Channels {
    constructor(props: ConstructorParameters<typeof actual.Channels>[0]) {
      super(props);
      built.channels.push(props);
      built.channelsMade.push(this);
    }
  }
  return { ...actual, Channels: RecordedChannels };
});

vi.mock('../../src/daemon/apps/api-calls.js', async (original) => {
  const actual = await original<typeof import('../../src/daemon/apps/api-calls.js')>();
  class RecordedApiCalls extends actual.ApiCalls {
    constructor(deps: ConstructorParameters<typeof actual.ApiCalls>[0]) {
      super(deps);
      built.apiCalls.push(deps);
    }
  }
  return { ...actual, ApiCalls: RecordedApiCalls };
});

/**
 * The host's sizes the composition root's `hostMachine` reads: the real ones unless a test sets a machine, so a test of
 * the composed runtime's create sizes its VM the same on every host (the public runner has 7 GiB and 3 CPUs, under
 * the 9 GiB floor and the base set's 4 CPUs).
 */
const hostSizes = vi.hoisted(() => ({ machine: undefined as { memoryGiB: number; cpus: number } | undefined }));
vi.mock('../../src/daemon/container-runtime/vm.js', async (original) => {
  const actual = await original<typeof import('../../src/daemon/container-runtime/vm.js')>();
  return { ...actual, hostMachine: () => hostSizes.machine ?? actual.hostMachine() };
});

vi.mock('../../src/daemon/files/index.js', async (original) => {
  const actual = await original<typeof import('../../src/daemon/files/index.js')>();
  class RecordedChannelFileSpaces extends actual.ChannelFileSpaces {
    constructor(props: ConstructorParameters<typeof actual.ChannelFileSpaces>[0]) {
      super(props);
      built.fileSpaces.push(props);
    }
  }
  return { ...actual, ChannelFileSpaces: RecordedChannelFileSpaces };
});

vi.mock('../../src/daemon/datasets/index.js', async (original) => {
  const actual = await original<typeof import('../../src/daemon/datasets/index.js')>();
  class RecordedDatasetStager extends actual.DatasetStager {
    constructor(props: ConstructorParameters<typeof actual.DatasetStager>[0]) {
      super(props);
      built.datasetStagers.push(props);
    }
  }
  return { ...actual, DatasetStager: RecordedDatasetStager };
});

/** One command a runner was asked to run: its program, its arguments and its options. */
type RanCommand = readonly [
  command: string,
  args: readonly string[],
  options?: { readonly stdin?: unknown; readonly env?: Readonly<Record<string, string | undefined>> },
];

/** The reclaim script's own summary line, by which R11's one sweep's `colima ssh` into the shared VM is known. */
const RECLAIM_SUMMARY = 'echo "asha-isolation: reclaimed rules=';

/** colima's Docker socket for asha's VM, as its status reports it: what asha's docker commands take as DOCKER_HOST. */
const ASHA_SOCKET = 'unix:///Users/u/.colima/asha/docker.sock';

/**
 * The commands among `calls` that asha-vm R4 forbids, read as colima and docker read them (`tests/helpers/r4-calls.ts`):
 * a `colima` `stop`, `restart` or `delete`; a `colima` command that does not name exactly the profile `asha`, in any
 * spelling (`--profile`, `--profile=`, `-p`, a positional profile, `COLIMA_PROFILE`), or names none and so acts on
 * `default`, but `colima list --json` and R11's one sweep — `colima status --profile default --json`, and
 * `colima ssh --profile default -- sudo sh -s` given the reclaim script; and a `docker` command that does not reach
 * asha's VM alone, by `DOCKER_HOST` its socket (`…/asha/docker.sock`) or the context `colima-asha`, but
 * `docker --version`, which reaches no daemon.
 */
function r4Breaches(calls: readonly RanCommand[]): string[] {
  const sweep = ([command, args, options]: RanCommand): boolean => {
    const line = [command, ...args].join(' ');
    if (line === 'colima status --profile default --json') return true;
    const stdin = options?.stdin;
    return (
      line === 'colima ssh --profile default -- sudo sh -s' &&
      typeof stdin === 'string' &&
      stdin.includes(RECLAIM_SUMMARY)
    );
  };
  return calls
    .filter((ran) => {
      const [command, args, options] = ran;
      const call = { command, args, ...(options?.env === undefined ? {} : { env: options.env }) };
      if (command === 'docker') return dockerBreaks(call, 'asha');
      return command === 'colima' && colimaBreaks(call, 'asha') && !sweep(ran);
    })
    .map(([command, args]) => [command, ...args].join(' '));
}

/**
 * Every FakeRunner's and every real runner's runs in the running test (asha-vm A6), through a spy on each prototype
 * that calls the real method. With the runs of each runner a ColimaRuntime of this file was built with whose `run` a
 * test spied on, they are every command this file's scenarios ran.
 */
let fakeRuns: MockInstance<FakeRunner['run']> | undefined;
let execRuns: MockInstance<ExecCommandRunner['run']> | undefined;
let fakeStreams: MockInstance<FakeRunner['stream']> | undefined;
let execStreams: MockInstance<ExecCommandRunner['stream']> | undefined;
beforeEach(() => {
  fakeRuns = vi.spyOn(FakeRunner.prototype, 'run');
  execRuns = vi.spyOn(ExecCommandRunner.prototype, 'run');
  // A streamed command too: ColimaRuntime streams `colima ssh --profile <p>` (the short review's low 1).
  fakeStreams = vi.spyOn(FakeRunner.prototype, 'stream');
  execStreams = vi.spyOn(ExecCommandRunner.prototype, 'stream');
});

/** Every command the running test's runners ran: the FakeRunners' and the spied runners of the runtimes built. */
function ranThisTest(): RanCommand[] {
  // Each runner once (the composition root gives its two runtimes one), and only a spy a test set on it: a FakeRunner's
  // `run` is the prototype's spy, whose calls are already counted, and so is an unspied ExecCommandRunner's.
  const spied = [...new Set(built.colima.map(({ runner }) => runner))].flatMap((runner) => {
    const own: unknown = Object.getOwnPropertyDescriptor(runner, 'run')?.value;
    return vi.isMockFunction(own) ? (own.mock.calls as unknown as RanCommand[]) : [];
  });
  return [
    ...(fakeRuns?.mock.calls ?? []),
    ...(execRuns?.mock.calls ?? []),
    ...((fakeStreams?.mock.calls ?? []) as RanCommand[]),
    ...((execStreams?.mock.calls ?? []) as RanCommand[]),
    ...spied,
  ];
}

// asha-vm A6, across every scenario of this file: whatever a test drove, no runner ran a colima stop, restart or
// delete, or a colima or docker command against a VM other than asha's but R11's one sweep. Read before the cleanup,
// which empties `built` and restores the spies, and asserted after it, so a breach fails its own test alone.
afterEach(() => {
  const breaches = r4Breaches(ranThisTest());
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const list of Object.values(built)) list.length = 0;
  expect(breaches).toEqual([]);
});

interface StartOptions {
  readonly home?: string;
  readonly logger?: RecordingLogger;
  readonly root?: string;
  readonly runtime?: FakeRuntime;
  readonly modelServer?: FakeModelServer;
  readonly insideGitTree?: (path: string) => Promise<boolean>;
  readonly lifetime?: LifetimeOptions;
  readonly portal?: PortalFolders;
  /** The machine's memory the launch's rule (3d-modeler R11) sums against; the fakes' roomy host when omitted. */
  readonly hwMemsizeBytes?: () => number;
  /** The lifetime's clock (idle-shutdown R3); `Date.now` when omitted. */
  readonly now?: () => number;
}

/** A daemon's start props over the fakes, and the fakes, for a test that starts it itself (a start that fails). */
async function setUp(options: StartOptions = {}) {
  const home = options.home ?? (await mkdtemp(join(tmpdir(), 'asha-start-')));
  const paths = harnessPaths({ ASHA_HOME: home });
  const logger = options.logger ?? new RecordingLogger();
  const runtime = options.runtime ?? new FakeRuntime('127.0.0.1');
  const modelServer = options.modelServer ?? new FakeModelServer('http://127.0.0.1:1');
  const store = new FakeStore();
  const schedule = new ManualSchedule();
  const props: StartDaemonProps = {
    paths,
    root: options.root ?? (await fixtureRoot()),
    version: 't',
    build: 't',
    pid: process.pid,
    logger,
    dependencies: {
      ...FAKE_PROCESSES,
      datasetHost: NO_DATASET_HOST,
      runtime,
      modelServer,
      store,
      ...FAKE_VM,
      hwMemsizeBytes: options.hwMemsizeBytes ?? FAKE_VM.hwMemsizeBytes,
      stateFs: nodeStateFs,
      insideGitTree: options.insideGitTree ?? insideGitTree,
      fetch,
    },
    heartbeatMs: 1_000,
    chatTimeoutMs: 1_000,
    schedule: schedule.schedule,
    lifetime: options.lifetime ?? TEST_LIFETIME,
    portal: options.portal ?? (await portalStub()),
    ...(options.now === undefined ? {} : { now: options.now }),
  };
  return { home, paths, root: props.root, logger, runtime, modelServer, store, schedule, props };
}

/**
 * A started daemon over the fakes, and a control-API request carrying the credential its daemon.json holds — once
 * the boot's tree-module ensure has settled (docs/plans/archive/boot-module-ensure.md): the start begins it unawaited, and it
 * logs, installs and adopts the home's modules on its own; a test reads the log and the doubles after it, never
 * beside it (boot-module-ensure.test.ts covers the ensure in flight).
 */
async function start(options: StartOptions = {}) {
  const s = await setUp(options);
  // The home agrees to the tree's licences through the production writer before the daemon's first launch
  // (licence-agreement R7); made as the start makes a new home, readable by this user only.
  await mkdir(s.home, { recursive: true, mode: 0o700 });
  await agreeToLicences(s.home, s.root);
  const daemon = await startDaemon(s.props);
  await daemon.bootEnsured;
  const { credential } = JSON.parse(await readFile(s.paths.daemonFile, 'utf8')) as { credential: string };
  const api = (path: string, init: RequestInit = {}): Promise<Response> =>
    fetch(`http://127.0.0.1:${String(daemon.port)}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${credential}`, ...(init.headers as Record<string, string> | undefined) },
    });
  return { ...s, daemon, credential, api };
}

/** Each double's record: the runtime's calls, the model servers' (swept, served, leased, held, unloaded, stopped) and the store's fetches. */
const doubles = (runtime: FakeRuntime, modelServer: FakeModelServer, store: FakeStore) => ({
  calls: runtime.calls,
  reclaimed: modelServer.reclaimed,
  served: modelServer.served,
  leased: modelServer.leased,
  holds: modelServer.holds,
  held: modelServer.held,
  unloadCalls: modelServer.unloadCalls,
  stoppedIdle: modelServer.stoppedIdle,
  stopped: modelServer.stopped,
  ensured: store.ensured,
});

/** A started daemon's doubles before anything is asked of it: the runtime's reclaim and prune, the orphan sweep. */
const STARTED = {
  calls: ['reclaim', 'pruneImages'],
  reclaimed: 1,
  served: [],
  leased: [],
  holds: [],
  held: 0,
  unloadCalls: [],
  stoppedIdle: [],
  stopped: 0,
  ensured: [],
};

/** A start that failed before it touched the runtime or swept a model server. */
const UNTOUCHED = { ...STARTED, calls: [], reclaimed: 0 };

/** greeter's image, tagged by the digest of the fixture tree it is staged from (fixtureRoot's, unchanged across runs). */
const GREETER_IMAGE = 'asha-image-greeter-image:8b74a62341a0f0cbc4f6d4f77606c81080452876047f0db2ed8722a58d0ba63b';

/** A JSON body's POST. */
const posting = (body: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

/** Every event of an SSE answer, read to its end. */
async function eventsOf(response: Response): Promise<unknown[]> {
  const events: unknown[] = [];
  for await (const event of sseEvents(response.body as ReadableStream<Uint8Array>, () => undefined)) events.push(event);
  return events;
}

/** Whether a file is there: daemon.lock and daemon.json, after a start or a stop. */
const exists = (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    (error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    },
  );

/** daemon.started, whole, for the daemon of `home` listening on `port`: its runId is 8 random hex (only its form is knowable). */
const startedRecord = (home: string, port: number) => ({
  level: 'info',
  event: 'daemon.started',
  fields: {
    pid: process.pid,
    port,
    version: 't',
    build: 't',
    home,
    runId: expect.stringMatching(/^[0-9a-f]{8}$/) as unknown,
  },
});

/** `text` with every regular-expression metacharacter escaped, to match it literally. */
const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A stop's records from its request to its end, begun by `source`, that went as ever. */
const stopRecords = (source: Record<string, unknown>) => [
  { level: 'info', event: 'daemon.stop_requested', fields: source },
  { level: 'info', event: 'daemon.stopping', fields: {} },
  { level: 'info', event: 'daemon.stopped', fields: {} },
];

/** A record of unsaved deliveries for `<channel>/<team or ->/<name>`, as a crash leaves one (agent-persistence R9). */
async function pendingRecord(home: string, team: string, name: string): Promise<void> {
  const dir = join(home, 'state', 'agents', 'main', team, name);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const entry = {
    messageId: 'orig1',
    conversation: 'conv1',
    deliveryId: 'd1',
    daemonStartedAt: '2026-09-28T00:00:00.000Z',
    afterGeneration: 0,
    attempts: 0,
    savedAt: '2026-09-28T09:00:00.000Z',
    kind: 'input',
    user: 'ivy',
    text: 'do task 3',
    to: null,
  };
  await writeFile(join(dir, 'pending.json'), JSON.stringify({ entries: [entry] }), { mode: 0o600 });
}

describe("the start's check of saved state (agent-persistence R2, R4, R9 (h))", () => {
  it('logs state.pending_orphaned for each record whose recipe or team member persists nothing or is gone, state.pending_check_failed for one whose recipe does not load, keeps every record, and starts', async () => {
    // keeper and pair/ann persist; greeter and plain/pat persist nothing; gone, nope and pair/zed do not exist; broken's
    // file names another id, so it does not load.
    const root = await persistenceRoot({ 'recipes/broken.json': JSON.stringify({ ...FIXTURE_RECIPE, id: 'other' }) });
    const home = await mkdtemp(join(tmpdir(), 'asha-start-'));
    const identities: [string, string][] = [
      ['-', 'broken'],
      ['-', 'gone'],
      ['-', 'greeter'],
      ['-', 'keeper'],
      ['nope', 'x'],
      ['pair', 'ann'],
      ['pair', 'zed'],
      ['plain', 'pat'],
    ];
    for (const [team, name] of identities) await pendingRecord(home, team, name);
    const checked: string[] = [];
    const { daemon, logger, runtime, modelServer, store } = await start({
      root,
      home,
      insideGitTree: (path) => {
        checked.push(path);
        return Promise.resolve(false);
      },
    });
    try {
      // The whole log: the state's records first, then the start as ever; the runtime asked only for the start's sweeps.
      expect(runtime.calls).toEqual(['reclaim', 'pruneImages']);
      expect(logger.entries).toEqual([
        {
          level: 'error',
          event: 'state.pending_check_failed',
          fields: {
            identity: 'main/-/broken',
            error: new DefinitionError(
              join(root, 'recipes', 'broken.json'),
              'id "other" does not match its file name "broken"',
            ),
          },
        },
        { level: 'warn', event: 'state.pending_orphaned', fields: { identity: 'main/-/gone' } },
        { level: 'warn', event: 'state.pending_orphaned', fields: { identity: 'main/-/greeter' } },
        { level: 'warn', event: 'state.pending_orphaned', fields: { identity: 'main/nope/x' } },
        { level: 'warn', event: 'state.pending_orphaned', fields: { identity: 'main/pair/zed' } },
        { level: 'warn', event: 'state.pending_orphaned', fields: { identity: 'main/plain/pat' } },
        startedRecord(home, daemon.port),
      ]);
      // The git-tree check ran once, on state/, because state/ exists.
      expect(checked).toEqual([join(home, 'state')]);
      // Nothing is removed: --list-state shows an orphaned record, and --reset-state removes it.
      for (const [team, name] of identities)
        expect(await exists(join(home, 'state', 'agents', 'main', team, name, 'pending.json'))).toBe(true);
      // Every double's record, nothing asked of them beyond what this test names.
      expect(doubles(runtime, modelServer, store)).toEqual(STARTED);
    } finally {
      await daemon.stop();
    }
  });

  it('with no state/ the git-tree check never runs, and nothing is logged state.*', async () => {
    const checked: string[] = [];
    const { daemon, logger, home, runtime, modelServer, store } = await start({
      insideGitTree: (path) => {
        checked.push(path);
        return Promise.resolve(true);
      },
    });
    try {
      expect([checked, logger.entries]).toEqual([[], [startedRecord(home, daemon.port)]]);
      // Every double's record, nothing asked of them beyond what this test names.
      expect(doubles(runtime, modelServer, store)).toEqual(STARTED);
    } finally {
      await daemon.stop();
    }
  });
});

describe("the start's failures: each logged, then thrown, daemon.lock released once taken", () => {
  it('a portal file missing fails the start with daemon.start_failed naming it, before daemon.lock is taken or the runtime touched', async () => {
    const portal = await portalStub();
    const missing = join(portal.staticDir, 'index.html');
    await rm(missing);
    const s = await setUp({ portal });
    // daemon.lock held by a live process (this one's parent): a start that took the lock before reading the portal fails
    // LockHeld, and one that took and released it leaves its own file's draw or changes the lock.
    await writeFile(s.paths.daemonLock, String(process.ppid));

    const failure = await startDaemon(s.props).then(
      () => undefined,
      (error: unknown) => error,
    );

    // The read's own failure, ENOENT on open, as its cause; the path named in the message and on the error.
    const cause = Object.assign(new Error(`ENOENT: no such file or directory, open '${missing}'`), {
      errno: -2,
      code: 'ENOENT',
      syscall: 'open',
      path: missing,
    });
    expect(failure).toStrictEqual(new PortalFileMissing(missing, { cause }));
    expect([(failure as PortalFileMissing).path, (failure as PortalFileMissing).cause]).toStrictEqual([missing, cause]);
    expect(s.logger.entries).toEqual([
      { level: 'error', event: 'daemon.start_failed', fields: { path: missing, error: failure } },
    ]);
    // The lock never touched: still the holder's, and no file of the start's own beside it (acquirePidLock's
    // daemon.lock.<pid>.<hex>); no daemon.json, and the runtime never asked.
    expect([
      await readFile(s.paths.daemonLock, 'utf8'),
      (await readdir(s.home)).filter((name) => name.startsWith('daemon.')),
      await exists(s.paths.daemonFile),
      s.runtime.calls,
    ]).toEqual([String(process.ppid), ['daemon.lock'], false, []]);
    expect(doubles(s.runtime, s.modelServer, s.store)).toEqual(UNTOUCHED);
  });

  it('a portal load that fails with something other than a missing file is logged daemon.start_failed with path null, before daemon.lock is taken', async () => {
    const failure = new Error("the portal's file /x/app.bin has no content type");
    const load = vi.spyOn(PortalFiles, 'load').mockRejectedValue(failure);
    const s = await setUp();
    await writeFile(s.paths.daemonLock, String(process.ppid));

    await expect(startDaemon(s.props)).rejects.toBe(failure);

    expect(load.mock.calls).toEqual([[s.props.portal]]);
    expect(s.logger.entries).toEqual([
      { level: 'error', event: 'daemon.start_failed', fields: { path: null, error: failure } },
    ]);
    expect([
      await readFile(s.paths.daemonLock, 'utf8'),
      (await readdir(s.home)).filter((name) => name.startsWith('daemon.')),
      s.runtime.calls,
    ]).toEqual([String(process.ppid), ['daemon.lock'], []]);
    expect(doubles(s.runtime, s.modelServer, s.store)).toEqual(UNTOUCHED);
  });

  it('saved state in a git tree fails the start with daemon.state_failed, daemon.lock released, the runtime untouched', async () => {
    const home = await mkdtemp(join(tmpdir(), 'asha-start-'));
    await mkdir(join(home, 'state'));
    const checked: string[] = [];
    const s = await setUp({
      home,
      insideGitTree: (path) => {
        checked.push(path);
        return Promise.resolve(true);
      },
    });
    const refused = new StateInsideGitTree(join(home, 'state'));

    await expect(startDaemon(s.props)).rejects.toThrow(refused);

    expect(s.logger.entries).toEqual([{ level: 'error', event: 'daemon.state_failed', fields: { error: refused } }]);
    // The git-tree check asked of state/ alone, once (R2).
    expect(checked).toEqual([join(home, 'state')]);
    expect([await exists(s.paths.daemonLock), await exists(s.paths.daemonFile), s.runtime.calls]).toEqual([
      false,
      false,
      [],
    ]);
    expect(doubles(s.runtime, s.modelServer, s.store)).toEqual(UNTOUCHED);
  });

  it('an installed module whose manifest does not parse fails the start with daemon.modules_failed, daemon.lock released, the runtime untouched', async () => {
    const home = await mkdtemp(join(tmpdir(), 'asha-start-'));
    const manifest = join(home, 'modules', 'broken', 'module.json');
    await mkdir(join(home, 'modules', 'broken'), { recursive: true });
    await writeFile(manifest, '{');
    const s = await setUp({ home });

    const failure = await startDaemon(s.props).then(
      () => undefined,
      (error: unknown) => error,
    );

    // The module and the field named, and the parse's own words (V8's for '{', Node 22.13.1).
    const refused = new ManifestInvalid(
      'broken',
      'module.json',
      `${manifest} does not read as JSON (Expected property name or '}' in JSON at position 1 (line 1 column 2))`,
    );
    expect(failure).toStrictEqual(refused);
    expect([(failure as ManifestInvalid).module, (failure as ManifestInvalid).field]).toEqual([
      'broken',
      'module.json',
    ]);
    expect(s.logger.entries).toEqual([{ level: 'error', event: 'daemon.modules_failed', fields: { error: refused } }]);
    expect([await exists(s.paths.daemonLock), await exists(s.paths.daemonFile), s.runtime.calls]).toEqual([
      false,
      false,
      [],
    ]);
    expect(doubles(s.runtime, s.modelServer, s.store)).toEqual(UNTOUCHED);
  });

  it('a tree pack whose module.json does not parse fails the start with daemon.modules_failed naming the file, daemon.lock released, the runtime untouched (3d-modeler R3)', async () => {
    const root = await fixtureRoot();
    const file = join(root, 'modules', 'broken_pack', 'module.json');
    await mkdir(join(root, 'modules', 'broken_pack'), { recursive: true });
    await writeFile(file, '{');
    const s = await setUp({ root });

    const failure = await startDaemon(s.props).then(
      () => undefined,
      (error: unknown) => error,
    );

    // The file named, the parse's own words (V8's for '{', Node 22.13.1), and the parse's error as the cause.
    const parse = "Expected property name or '}' in JSON at position 1 (line 1 column 2)";
    const refused = new Error(`${file} does not read as JSON: ${parse}`, { cause: new SyntaxError(parse) });
    expect(failure).toStrictEqual(refused);
    expect((failure as Error).cause).toStrictEqual(new SyntaxError(parse));
    expect(s.logger.entries).toEqual([{ level: 'error', event: 'daemon.modules_failed', fields: { error: refused } }]);
    expect([await exists(s.paths.daemonLock), await exists(s.paths.daemonFile), s.runtime.calls]).toEqual([
      false,
      false,
      [],
    ]);
    expect(doubles(s.runtime, s.modelServer, s.store)).toEqual(UNTOUCHED);
  });

  // docs/plans/archive/model-builds.md R3 and its Enforcement row: the harness's engines/ is read once, at the daemon's start,
  // so a refused engine file fails the start naming it, not the first launch or entry load that touches it.
  it('an engine file of the tree that parseEngine refuses fails the start with daemon.modules_failed naming the file, daemon.lock released, the runtime untouched (model-builds R3)', async () => {
    const root = await fixtureRoot();
    const file = join(root, 'engines', 'broken.json');
    await mkdir(join(root, 'engines'));
    await writeFile(file, '{');
    const s = await setUp({ root });

    const failure = await startDaemon(s.props).then(
      () => undefined,
      (error: unknown) => error,
    );

    // The file named, and the parse's own words (V8's for '{', Node 22.13.1).
    const refused = new DefinitionError(
      file,
      "not valid JSON: Expected property name or '}' in JSON at position 1 (line 1 column 2)",
    );
    expect(failure).toStrictEqual(refused);
    // Read by the start's checked pack load (loadCheckedPackRoots), whose failure is the modules' (R27, cb2a2d97).
    expect(s.logger.entries).toEqual([{ level: 'error', event: 'daemon.modules_failed', fields: { error: refused } }]);
    expect([await exists(s.paths.daemonLock), await exists(s.paths.daemonFile), s.runtime.calls]).toEqual([
      false,
      false,
      [],
    ]);
    expect(doubles(s.runtime, s.modelServer, s.store)).toEqual(UNTOUCHED);
  });

  it('a runtime reclaim that fails fails the start with daemon.reclaim_failed, daemon.lock released, before the orphan sweep', async () => {
    const runtime = new FakeRuntime('127.0.0.1');
    const failure = new Error('isolation reclaim failed: the VM did not answer');
    runtime.reclaim = () => Promise.reject(failure);
    const s = await setUp({ runtime });

    await expect(startDaemon(s.props)).rejects.toBe(failure);

    expect(s.logger.entries).toEqual([{ level: 'error', event: 'daemon.reclaim_failed', fields: { error: failure } }]);
    expect([await exists(s.paths.daemonLock), await exists(s.paths.daemonFile), s.modelServer.reclaimed]).toEqual([
      false,
      false,
      0,
    ]);
    // The failing reclaim replaced FakeRuntime's own, so nothing reached runtime.calls: no prune, no sweep, no stop.
    expect(doubles(s.runtime, s.modelServer, s.store)).toEqual(UNTOUCHED);
  });
});

describe("listenOnLoopback: the start's listen", () => {
  it('listens on 127.0.0.1 at a port the system picks, answers that port, and releases and logs nothing', async () => {
    const server = createServer();
    const released: string[] = [];
    const logger = new RecordingLogger();
    const port = await listenOnLoopback(
      server,
      () => {
        released.push('daemon.lock');
        return Promise.resolve();
      },
      logger,
    );
    try {
      const address = server.address() as AddressInfo;
      expect([address.address, address.family, address.port, released, logger.entries]).toEqual([
        '127.0.0.1',
        'IPv4',
        port,
        [],
        [],
      ]);
      expect(port).toBeGreaterThan(0);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("a listen that fails is logged daemon.listen_failed, then releases daemon.lock once, then fails with the listen's own error", async () => {
    const server = createServer();
    const failure = Object.assign(new Error('listen EADDRNOTAVAIL: address not available 127.0.0.1'), {
      code: 'EADDRNOTAVAIL',
    });
    // As a bind that fails does: no listening, and an 'error' event, after the call returns.
    server.listen = (() => {
      queueMicrotask(() => server.emit('error', failure));
      return server;
    }) as typeof server.listen;
    const logger = new RecordingLogger();
    // What was logged when daemon.lock was released: the record comes first, as for the start's other failures.
    const released: string[][] = [];

    await expect(
      listenOnLoopback(
        server,
        () => {
          released.push(logger.events());
          return Promise.resolve();
        },
        logger,
      ),
    ).rejects.toBe(failure);

    expect([released, logger.entries, server.listening]).toEqual([
      [['daemon.listen_failed']],
      [{ level: 'error', event: 'daemon.listen_failed', fields: { error: failure } }],
      false,
    ]);
  });
});

describe("the meter's read at start (extension-modules R38)", () => {
  /** A metering.json that does not parse as the meter's file. */
  const corrupt = (home: string) => writeFile(join(home, 'metering.json'), '{"not": "the meter"');

  it('with no module installed metering.json is not read: one that does not parse is never reported', async () => {
    const home = await mkdtemp(join(tmpdir(), 'asha-start-'));
    await corrupt(home);
    const { daemon, logger, runtime, modelServer, store } = await start({ home });
    try {
      expect(logger.entries).toEqual([startedRecord(home, daemon.port)]);
      // Every double's record, nothing asked of them beyond what this test names.
      expect(doubles(runtime, modelServer, store)).toEqual(STARTED);
    } finally {
      await daemon.stop();
    }
  });

  it('with modules installed it is read at start, and one that does not parse is logged budget.meter_failed naming the metered modules alone', async () => {
    const home = await mkdtemp(join(tmpdir(), 'asha-start-'));
    await installedModule(home, toolModuleManifest());
    await installedModule(home, providerManifest());
    await corrupt(home);
    const file = join(home, 'metering.json');
    const { daemon, logger, runtime, modelServer, store } = await start({ home });
    try {
      expect(logger.entries).toEqual([
        { level: 'info', event: 'modules.loaded', fields: { modules: ['fixture_provider', 'fixture_tool'] } },
        {
          level: 'error',
          event: 'budget.meter_failed',
          fields: {
            modules: ['fixture_provider'],
            file,
            error: new Error(
              `${file} does not parse as the meter's file: every metered call is refused until it is repaired or removed`,
            ),
          },
        },
        startedRecord(home, daemon.port),
        // The boot ensure's two stages, settled: the tree has no module, and each stage's adoption read the home again.
        { level: 'info', event: 'modules.loaded', fields: { modules: ['fixture_provider', 'fixture_tool'] } },
        { level: 'info', event: 'modules.loaded', fields: { modules: ['fixture_provider', 'fixture_tool'] } },
      ]);
      // Every double's record, nothing asked of them beyond what this test names.
      expect(doubles(runtime, modelServer, store)).toEqual(STARTED);
    } finally {
      await daemon.stop();
    }
  });
});

describe("the supervisor's redaction, as the composition root wires it (chat part 2, T7; R192)", () => {
  it('takes out the credential, and a module secret stored after the start in every form it takes escaped, a number of digits alone too', async () => {
    const { daemon, credential, paths } = await start();
    try {
      const redacted = present(built.supervisorRedacted[0], "the supervisor's redaction");
      expect(redacted(`x ${credential} y`)).toBe('x [redacted] y');
      // Stored after the start: read at the next call.
      const quoted = 'pass"wo\\rd-clé';
      await mkdir(paths.secretsDir, { recursive: true, mode: 0o700 });
      await writePrivateFile(
        join(paths.secretsDir, 'fixture_tool.json'),
        `${JSON.stringify({ TOOL_KEY: quoted, TOOL_PIN: '73519046' })}\n`,
      );
      expect(redacted(`said ${quoted}`)).toBe('said [redacted]');
      expect(redacted(`json ${JSON.stringify({ k: quoted })}`)).toBe('json {"k":"[redacted]"}');
      expect(redacted('73519046')).toBe('[redacted]');
    } finally {
      await daemon.stop();
    }
  });
});

describe('the start fails after daemon.lock is taken: logged, then released (AGENTS.md §2, §11)', () => {
  it('a meter file that cannot be read for any reason but its absence fails the start with daemon.meter_failed, daemon.lock released', async () => {
    const s = await setUp();
    await installedModule(s.home, toolModuleManifest());
    // A folder where metering.json belongs: the read fails EISDIR, not ENOENT.
    await mkdir(join(s.home, 'metering.json'));
    const failure = await startDaemon(s.props).then(
      () => undefined,
      (error: unknown) => error,
    );
    // The meter's own read of the folder, whole: no other error, wrapped or rethrown in its place.
    const read = failure as NodeJS.ErrnoException;
    expect([read.constructor, read.message, { ...read }]).toEqual([
      Error,
      'EISDIR: illegal operation on a directory, read',
      { errno: -21, code: 'EISDIR', syscall: 'read' },
    ]);
    expect(s.logger.entries).toEqual([
      { level: 'info', event: 'modules.loaded', fields: { modules: ['fixture_tool'] } },
      { level: 'error', event: 'daemon.meter_failed', fields: { error: failure } },
    ]);
    expect([await exists(s.paths.daemonLock), await exists(s.paths.daemonFile)]).toEqual([false, false]);
    // Every double's record: nothing asked of them beyond what the start does before the meter's read.
    expect(doubles(s.runtime, s.modelServer, s.store)).toEqual(STARTED);
  });

  it('a daemon.json that cannot be written fails the start with daemon.file_failed, its server closed, daemon.lock released', async () => {
    const s = await setUp();
    // A non-empty folder where daemon.json belongs: the create-and-rename's rename onto it fails.
    await mkdir(join(s.paths.daemonFile, 'held'), { recursive: true });
    const servers = () => process.getActiveResourcesInfo().filter((r) => r === 'TCPServerWrap').length;
    const before = servers();
    const failure = await startDaemon(s.props).then(
      () => undefined,
      (error: unknown) => error,
    );
    // rename(2) of a file onto a directory: EISDIR (macOS and Linux alike).
    // The rename's own error, whole: the temporary file (its pid and random part known only by form) onto daemon.json.
    const renamed = failure as NodeJS.ErrnoException & { dest?: string };
    const temporary = present(renamed.path, "the rename's source");
    expect(temporary).toMatch(
      new RegExp(`^${escaped(join(s.home, '.daemon.json.'))}${String(process.pid)}\\.[0-9a-f]{16}\\.tmp$`),
    );
    expect([renamed.constructor, renamed.message, { ...renamed }]).toEqual([
      Error,
      `EISDIR: illegal operation on a directory, rename '${temporary}' -> '${s.paths.daemonFile}'`,
      { errno: -21, code: 'EISDIR', syscall: 'rename', path: temporary, dest: s.paths.daemonFile },
    ]);
    expect(s.logger.entries).toEqual([{ level: 'error', event: 'daemon.file_failed', fields: { error: failure } }]);
    // The server that listened is closed: no listening server is left behind.
    expect([servers() - before, await exists(s.paths.daemonLock)]).toEqual([0, false]);
    // Every double's record: nothing asked of them beyond what the start does before daemon.json.
    expect(doubles(s.runtime, s.modelServer, s.store)).toEqual(STARTED);
  });
});

describe("the control API's routes, as the composition root wires them", () => {
  /** A demo page, P5, whose channel is the first p05-<k> the daemon has not used (portal-scene-chat R16). */
  const DEMO_PAGE =
    '---\ntitle: T\n---\n\n# P5 · X\n\n```asha-run\n./asha --launch team=crew\n# bound: 20000 ms\n# p05-a\n./asha to=lead-1 user=alice message="hi"\n```\n';

  it("a telemetry poll answers no agents and creates no channel; a channel the daemon has is skipped by the demos' fresh channel", async () => {
    const root = await fixtureRoot();
    await mkdir(join(root, 'docs', 'patterns'), { recursive: true });
    await writeFile(join(root, 'docs', 'patterns', 'p05-x.md'), DEMO_PAGE);
    const { daemon, api, runtime, logger, home, modelServer, store } = await start({ root });
    const demoChannel = async () => {
      const answer = (await (await api(Routes.demos)).json()) as { demos: { channel: string }[] };
      return answer.demos.map((d) => d.channel);
    };
    try {
      const unused = await api(`${Routes.telemetry}?channel=p05-1`);
      expect([unused.status, await unused.json()]).toEqual([200, { channel: 'p05-1', agents: [] }]);
      // The poll made no channel: p05-1 is still the demo's.
      expect(await demoChannel()).toEqual(['p05-1']);

      // A watch makes the channel (GET /v1/channel): the demos then skip it, and its telemetry is its agents', none.
      const hangUp = new AbortController();
      const watch = await api(`${Routes.channel}?name=p05-1`, { signal: hangUp.signal });
      expect(watch.status).toBe(200);
      const used = await api(`${Routes.telemetry}?channel=p05-1`);
      expect([used.status, await used.json()]).toEqual([200, { channel: 'p05-1', agents: [] }]);
      expect(await demoChannel()).toEqual(['p05-2']);
      hangUp.abort();
      // Routes alone: the runtime asked for nothing after the start's sweeps, and the log is the start's and the watch's.
      expect(runtime.calls).toEqual(['reclaim', 'pruneImages']);
      expect(logger.entries).toEqual([startedRecord(home, daemon.port)]);
      // Every double's record, nothing asked of them beyond what this test names.
      expect(doubles(runtime, modelServer, store)).toEqual(STARTED);
    } finally {
      await daemon.stop();
    }
  });

  it('gives no cross-origin answer while no website origin is wired (chat part 2, T10, R193): from either stage a preflight, the proof, a trade and a keyed request are origin_forbidden with none of the headers, and the proof is no route', async () => {
    const { daemon, api } = await start();
    try {
      const base = `http://127.0.0.1:${String(daemon.port)}`;
      const ask = JSON.stringify({ proof: 'ab'.repeat(16), challenge: '5c'.repeat(32) });
      const corsOf = (answer: Response): (string | number | null)[] => [
        answer.status,
        answer.headers.get('access-control-allow-origin'),
        answer.headers.get('vary'),
        answer.headers.get('access-control-allow-methods'),
      ];
      for (const origin of ['https://simplyautonomous.ai', 'https://test.simplyautonomous.ai']) {
        const answers = await Promise.all([
          fetch(`${base}${Routes.health}`, {
            method: 'OPTIONS',
            headers: { origin, 'access-control-request-method': 'GET' },
          }),
          fetch(`${base}${Routes.appsProof}`, {
            method: 'POST',
            headers: { origin, 'content-type': 'application/json' },
            body: ask,
          }),
          fetch(`${base}${Routes.appsKey}`, {
            method: 'POST',
            headers: { origin, authorization: `Bearer ${'a'.repeat(64)}` },
          }),
          api(Routes.health, { headers: { origin } }),
        ]);
        expect(answers.map(corsOf)).toEqual(Array.from({ length: 4 }, () => [403, null, null, null]));
      }
      // With no Origin the proof is no route: no key is 401, the main key finds none.
      const bare = await fetch(`${base}${Routes.appsProof}`, { method: 'POST', body: ask });
      const keyed = await api(Routes.appsProof, { method: 'POST', body: ask });
      expect([bare.status, keyed.status]).toEqual([401, 404]);
    } finally {
      await daemon.stop();
    }
  });

  it("GET /v1/definitions answers the root's recipes and teams", async () => {
    const { daemon, api, runtime, logger, home, modelServer, store } = await start();
    try {
      const answer = await api(Routes.definitions);
      expect([answer.status, await answer.json()]).toEqual([
        200,
        {
          recipes: [
            { id: 'greeter', description: 'Greets whoever asks.', model: 'tiny-model', modelLadder: null },
            { id: 'rememberer', description: 'Remembers things.', model: 'tiny-model', modelLadder: null },
          ],
          teams: [],
        },
      ]);
      expect([runtime.calls, logger.entries]).toEqual([['reclaim', 'pruneImages'], [startedRecord(home, daemon.port)]]);
      // Every double's record, nothing asked of them beyond what this test names.
      expect(doubles(runtime, modelServer, store)).toEqual(STARTED);
    } finally {
      await daemon.stop();
    }
  });

  it("POST /v1/stop answers 202 with the daemon's pid, then stops it through the one trigger, source portal", async () => {
    const { daemon, api, logger, paths, home, runtime, modelServer, store } = await start();
    const answer = await api(Routes.stop, { method: 'POST' });
    expect([answer.status, await answer.json()]).toEqual([202, { pid: process.pid }]);
    await daemon.stopped;
    expect(logger.entries).toEqual([startedRecord(home, daemon.port), ...stopRecords({ source: 'portal' })]);
    expect([await exists(paths.daemonLock), await exists(paths.daemonFile)]).toEqual([false, false]);
    // Every double's record: the stop's reclaim and its one stop of the model servers, nothing else asked of them.
    expect(doubles(runtime, modelServer, store)).toEqual({
      ...STARTED,
      calls: ['reclaim', 'pruneImages', 'reclaim'],
      stopped: 1,
    });
  });

  it('POST /v1/channel/stop stops a launch in progress, then the model servers no agent needs', async () => {
    const runtime = new FakeRuntime('127.0.0.1');
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    // The launch tells the test the moment it reaches the container runtime, then waits there until released.
    let arrived!: () => void;
    const reached = new Promise<void>((resolve) => (arrived = resolve));
    runtime.onEnsureReady = () => {
      arrived();
      return held;
    };
    const { daemon, api, modelServer, logger, home, store } = await start({ runtime });
    // A model server left from an earlier channel, which no agent needs.
    modelServer.live.add('tiny-embed');
    try {
      // The launch waits at the container runtime: on the channel, with nothing started.
      const launching = api(Routes.agents, posting({ channel: 'p05-1', recipe: 'greeter' }));
      await reached;
      // The memory rule's VM read ensured colima running first (host-pack-auto-install R15), then the readiness.
      expect(runtime.calls).toEqual(['reclaim', 'pruneImages', 'ensureRunning', `ensureReady ${String(daemon.port)}`]);
      // The stop's answer begins once the channel is stopping; only then does the launch go on, and it starts nothing.
      const stopped = await api(Routes.channelStop, posting({ channel: 'p05-1', source: 'cli' }));
      release();
      expect([stopped.status, await eventsOf(stopped)]).toEqual([
        200,
        [
          { type: 'stopping', channel: 'p05-1', handles: [] },
          { type: 'model_server_stopped', model: 'tiny-embed' },
          { type: 'stopped', channel: 'p05-1', handles: [], modelServers: ['tiny-embed'] },
        ],
      ]);
      // The launch found the channel stopping before it served its model or started a container.
      expect(await eventsOf(await launching)).toEqual([
        { type: 'phase', phase: 'container_runtime', detail: 'ready' },
        { type: 'phase', phase: 'model', detail: 'tiny-model cached' },
        {
          type: 'error',
          reason: 'agent_start',
          detail: 'agent greeter did not come online: channel p05-1 is stopping',
        },
      ]);
      expect([modelServer.stoppedIdle, modelServer.served, runtime.starts]).toEqual([[['tiny-embed']], [], []]);
      // Nothing after the runtime's readiness: no space, no image, no container.
      expect(runtime.calls).toEqual(['reclaim', 'pruneImages', 'ensureRunning', `ensureReady ${String(daemon.port)}`]);
      // The whole log: the start, the channel's stop and the launch's failure, whole — its channel, recipe and reason,
      // and the error that stopped it — then the channel's stop, its time the one field the clock decides.
      expect(logger.entries).toEqual([
        startedRecord(home, daemon.port),
        {
          level: 'error',
          event: 'launch.failed',
          fields: {
            channel: 'p05-1',
            recipe: 'greeter',
            reason: 'agent_start',
            error: new AgentStartFailed('greeter', 'channel p05-1 is stopping'),
          },
        },
        {
          level: 'info',
          event: 'agent.channel_stopped',
          fields: { channel: 'p05-1', handles: [], source: 'cli', ms: expect.any(Number) as unknown },
        },
      ]);
      // Every double's record, nothing asked of them beyond what this test names.
      // The launch reached the cache (tiny-model ensured) and the runtime's readiness, no further; the idle model server
      // stopped by the channel's stop.
      expect(doubles(runtime, modelServer, store)).toEqual({
        ...STARTED,
        calls: ['reclaim', 'pruneImages', 'ensureRunning', `ensureReady ${String(daemon.port)}`],
        stoppedIdle: [['tiny-embed']],
        ensured: ['tiny-model'],
      });
    } finally {
      await daemon.stop();
    }
  });

  it("a space made ready for a recipe the injected machine's memory cannot hold is refused naming that machine, not the host's, before anything is started (3d-modeler R11)", async () => {
    const { daemon, api, root, runtime, modelServer, store, logger, home } = await start({
      hwMemsizeBytes: () => 8 * 2 ** 30,
    });
    try {
      // The space route makes the space ready as a launch would (prepareSpace), the memory rule among its checks.
      const space = await api(Routes.channelSpace, posting({ channel: 'main', recipe: 'greeter' }));
      // The fake VM's 64 GiB and tiny-model's 1 GiB, against the injected 8 GiB less the system's 4: the whole refusal.
      const detail = `${join(root, 'recipes', 'greeter.json')}: the launch would hold 65 GiB resident (tiny-model 1 GiB, colima 64 GiB), over the machine's 8 GiB less the system's 4 GiB (docs/plans/archive/nonneural-3d-modeler.md R11)`;
      expect(await eventsOf(space)).toEqual([{ type: 'error', reason: 'module_refused', detail }]);
      // Nothing started: after the start's sweeps the runtime was asked only to be running, for the VM's memory the rule
      // reads (host-pack-auto-install R15) — no readiness, image, volume or container — no model served or fetched; and
      // the refusal logged whole, at error.
      expect(doubles(runtime, modelServer, store)).toEqual({ ...STARTED, calls: [...STARTED.calls, 'ensureRunning'] });
      expect(logger.entries).toEqual([
        startedRecord(home, daemon.port),
        {
          level: 'error',
          event: 'files.space_failed',
          fields: { channel: 'main', recipe: 'greeter', reason: 'module_refused', error: new ModuleRefused(detail) },
        },
      ]);
    } finally {
      await daemon.stop();
    }
  });

  it("an upload holding the control credential, or the model server's key once it is made, is refused naming which", async () => {
    const { daemon, api, credential, modelServer, runtime, logger, paths, home, store } = await start();
    // 64 lowercase hex, as the real key is: the sha256 of a label, so no literal a secret scanner would match.
    const key = createHash('sha256').update('the fake model-server key').digest('hex');
    /** One upload of one file holding `held`, and its answer: the status and the body. */
    const upload = async (held: string) => {
      const content = Buffer.from(`notes: ${held}\n`);
      const sha256 = createHash('sha256').update(content).digest('hex');
      const manifest = [{ name: 'notes.txt', size: content.length, sha256 }];
      const answer = await api(`${Routes.channelFiles}?channel=main&user=ivy`, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: Buffer.concat([Buffer.from(`${JSON.stringify(manifest)}\n`), content]),
      });
      return { status: answer.status, body: (await answer.json()) as Record<string, unknown>, sha256 };
    };
    try {
      // The credential is refused from the start.
      const refused = await upload(credential);
      expect([refused.status, refused.body]).toEqual([
        400,
        { error: "notes.txt holds asha's control credential", reason: 'holds_asha_secret' },
      ]);
      // The model server has made no key yet: the same 64 hex digits are no secret of asha's, and are taken.
      const taken = await upload(key);
      const id = String(taken.body['upload']);
      expect([taken.status, taken.body]).toEqual([
        200,
        { upload: id, files: [{ name: 'notes.txt', size: 72, sha256: taken.sha256 }] },
      ]);
      expect(id).toMatch(/^[0-9a-f]{32}$/);
      // Once it has made one, that key is refused.
      modelServer.key = key;
      const refusedKey = await upload(key);
      expect([refusedKey.status, refusedKey.body]).toEqual([
        400,
        { error: "notes.txt holds asha's model-server key", reason: 'holds_asha_secret' },
      ]);

      // Nothing is left of a refused one; the accepted one waits whole on the host (applications R81a).
      const kept = join(paths.uploadsDir, 'main');
      expect(await readdir(kept)).toEqual([id]);
      expect(await readFile(join(kept, id, '0'), 'utf8')).toBe(`notes: ${key}\n`);
      // The whole log: each refusal at error, naming the file and which secret, and its body's drain (the small body was
      // read whole before the refusal: nothing left to drain); the accepted upload's line names no file.
      const refusedRecord = (secret: string) => ({
        level: 'error',
        event: 'files.refused',
        fields: {
          channel: 'main',
          reason: 'holds_asha_secret',
          name: 'notes.txt',
          error: new Error(`notes.txt holds asha's ${secret}`),
        },
      });
      const drained = {
        level: 'info',
        event: 'files.body_drained',
        fields: { channel: 'main', status: 400, bytes: 0, outcome: 'ended' },
      };
      expect(logger.entries).toEqual([
        startedRecord(home, daemon.port),
        refusedRecord('control credential'),
        drained,
        { level: 'info', event: 'files.held', fields: { channel: 'main', files: 1, bytes: 72 } },
        refusedRecord('model-server key'),
        drained,
      ]);
      // Every double's record: nothing is asked of any of them, the runtime and its VM among them, for an upload.
      expect(doubles(runtime, modelServer, store)).toEqual(STARTED);
    } finally {
      await daemon.stop();
    }
  });
});

/** A host environment's lock (3d-modeler R7); its sha256, from `printf 'trimesh==4.8.3\n' | shasum -a 256` (2026-10-27). */
const LOCK = 'trimesh==4.8.3\n';
const LOCK_SHA256 = 'cd2903d791d9477ab2861ffea981aabd4939f342e3ef76c38821283f5a32ee1e';

/**
 * A container environment's lock, hash-pinned as an install requires (3d-modeler R8): the start reads its digest for
 * the image prune's keep set (debt-paydown-2 R2 (g)), and a lock that does not parse is logged.
 */
const CONTAINER_LOCK = `numpy==2.3.4 \\\n  --hash=sha256:${'a'.repeat(64)}\n`;

/** A TeamPack's files (3d-modeler R1): a container environment `csg`, a host environment `mesh` and its server. */
const PACK_FILES: Record<string, string> = {
  'team.json': '{}\n',
  'checks/spec.py': '# spec\n',
  'python/csg/requirements.lock': CONTAINER_LOCK,
  'python/csg/licences.json': '{}\n',
  'python/mesh/requirements.lock': LOCK,
  'python/mesh/licences.json': '{}\n',
  'python/mesh/serve.py': '# serve\n',
};

/** A TeamPack's manifest `id`, its files listed by writeModuleDir: environments `csg` (container) and `mesh` (host). */
function packManifest(id: string): Record<string, unknown> {
  return {
    id,
    kind: 'TeamPack',
    version: '0.1.0',
    licence: { id: 'Apache-2.0', url: 'https://example.test/LICENSE', read: '2026-10-25' },
    hosts: [],
    secrets: [],
    cost: { model: 'local' },
    python: [
      {
        id: 'csg',
        mode: 'container',
        python: '3.14',
        lock: 'python/csg/requirements.lock',
        licences: 'python/csg/licences.json',
        limits: { memoryGiB: 4, cpus: 2 },
      },
      {
        id: 'mesh',
        mode: 'host',
        python: '3.14',
        lock: 'python/mesh/requirements.lock',
        licences: 'python/mesh/licences.json',
        memoryGiB: 6,
        serve: { entry: 'python/mesh/serve.py' },
      },
    ],
    commands: [
      {
        name: 'spec_write',
        env: 'csg',
        description: 'Writes the spec.',
        classes: [],
        timeoutMs: 60_000,
        prefix: ['python', '-I', '-B', '/opt/asha/checks/spec.py'],
        fixed: [],
        arguments: { spec: { type: 'string', pattern: '^\\{[\\s\\S]{0,5999}$', description: 'The spec.' } },
        required: ['spec'],
      },
    ],
  };
}

/** A pack written into `parent` (the tree's modules/ or ASHA_HOME/modules/), and how the daemon reads it. */
async function writtenPack(id: string, parent: string): Promise<InstalledModule> {
  const dir = await writeModuleDir(packManifest(id), PACK_FILES, parent);
  const file = join(dir, 'module.json');
  return { manifest: parseModuleManifest(JSON.parse(await readFile(file, 'utf8')), file, id), dir };
}

/**
 * A TeamPack `id` with one container environment and no host one, written into `parent`: the kind of tree pack that
 * acts as installed (a pack with a host environment never does: the boot's second stage installs it first,
 * host-pack-auto-install R3).
 */
async function writtenContainerPack(id: string, parent: string): Promise<InstalledModule> {
  const dir = await writeModuleDir(
    pythonPackManifest(id, [pythonEnv('c', 'container')]),
    { ...pythonPackFiles(['c']), 'python/c/requirements.lock': CONTAINER_LOCK },
    parent,
  );
  const file = join(dir, 'module.json');
  return { manifest: parseModuleManifest(JSON.parse(await readFile(file, 'utf8')), file, id), dir };
}

/** An embedding model's catalogue entry: no host environment serves it. */
const EMBED_ENTRY = JSON.stringify({
  kind: 'embedding',
  id: 'tiny-embed',
  repo: 'Org/Tiny-Embed-GGUF',
  revision: 'e'.repeat(40),
  weights: 'embed.gguf',
  files: [{ path: 'embed.gguf', size: 1, sha256: 'e'.repeat(64) }],
  license: {
    id: 'apache-2.0',
    source: `https://huggingface.co/Org/Tiny-Embed-GGUF/blob/${'e'.repeat(40)}/README.md`,
    verified: '2026-09-26',
  },
  serve: { contextSize: 512, pooling: 'last', residentPeakGiB: 1 },
  embed: { dimensions: 4, queryTemplate: 'Q: {text}' },
});

/** A mesh model's catalogue entry (3d-modeler R7) served by host environment `env`. */
const meshEntry = (id: string, env: string) =>
  JSON.stringify({
    kind: 'hosted',
    id,
    repo: `Org/${id}`,
    revision: 'c'.repeat(40),
    weights: 'model.safetensors',
    files: [{ path: 'model.safetensors', size: 1, sha256: 'd'.repeat(64) }],
    license: {
      id: 'mit',
      source: `https://huggingface.co/Org/${id}/blob/${'c'.repeat(40)}/README.md`,
      verified: '2026-10-26',
    },
    serve: { env },
  });

/**
 * The boot ensure's records for tree pack `id` it tried to install, `why` it did, and refused: these fixtures' team.json
 * names no id, so the install stops at the team's load, before it fetches, builds or stages anything.
 */
const ensureFailedRecords = (root: string, id: string, why: string) => [
  { level: 'info', event: 'module.install_progress', fields: { line: `module ${id}: ${why}` } },
  {
    level: 'error',
    event: 'module.install_failed',
    fields: {
      id,
      error: new InstallRefused(
        `✗ pack ${id}: its team does not load: ${join(root, 'modules', id, 'team.json')}: missing field id`,
      ),
    },
  },
];

describe('the module sources and the host executor, as the composition root wires them (3d-modeler R3, R7)', () => {
  /** The module services' props of the one daemon a test started. */
  const services = () => {
    expect(built.moduleServices).toHaveLength(1);
    return present(built.moduleServices[0], "the module services' props");
  };

  it('a TeamPack in the tree acts as installed: it is a module source, from its tree folder — unless it has a host environment, which the second stage of the boot ensure installs (host-pack-auto-install R3)', async () => {
    const root = await fixtureRoot();
    const pack = await writtenContainerPack('pack_tree', join(root, 'modules'));
    await writtenPack('pack_host', join(root, 'modules'));
    const { daemon, runtime, logger, home, modelServer, store } = await start({ root });
    try {
      expect(services().installed).toEqual(new Map([['pack_tree', pack]]));
      expect(services().installed.get('pack_tree')?.dir).toBe(join(root, 'modules', 'pack_tree'));
      // The boot's ensure, settled: neither pack is installed in this home, so each stage tried to install its own —
      // pack_tree with the others, pack_host with the host packs — and each failed at the fixture's team, logged, the
      // daemon serving on (boot-module-ensure R5). The home holds no module, so its adoptions logged none loaded.
      expect([runtime.calls, logger.entries]).toEqual([
        ['reclaim', 'pruneImages'],
        [
          startedRecord(home, daemon.port),
          ...ensureFailedRecords(root, 'pack_tree', "not installed; installing the repository's copy"),
          ...ensureFailedRecords(root, 'pack_host', "not installed; installing the repository's copy"),
        ],
      ]);
      // Every double's record, nothing asked of them beyond what this test names.
      expect(doubles(runtime, modelServer, store)).toEqual(STARTED);
    } finally {
      await daemon.stop();
    }
  });

  it("an installed TeamPack shadows the tree's copy of the same id; another tree pack, and an installed module of another kind, are sources beside it", async () => {
    const root = await fixtureRoot();
    const home = await mkdtemp(join(tmpdir(), 'asha-start-'));
    await writtenPack('pack_both', join(root, 'modules'));
    const tree = await writtenContainerPack('pack_tree', join(root, 'modules'));
    const installed = await writtenPack('pack_both', join(home, 'modules'));
    const tool = await installedModule(home, toolModuleManifest());
    const { daemon, runtime, logger, modelServer, store } = await start({ root, home });
    try {
      // The installed ones first, as ASHA_HOME/modules/ lists them; then the tree's own pack. pack_both is the copy
      // --install-module staged, from ASHA_HOME, never the tree's.
      expect([...services().installed]).toEqual([
        ['fixture_tool', tool],
        ['pack_both', installed],
        ['pack_tree', tree],
      ]);
      expect(services().installed.get('pack_both')?.dir).toBe(join(home, 'modules', 'pack_both'));
      // The installed modules alone are logged loaded: the tree's packs are the tree's. Then the boot's ensure,
      // settled: the others' stage tried pack_tree, not installed here, and the host packs' stage pack_both, whose venv
      // this home lacks; each failed at the fixture's team, logged, and each stage's adoption read the home again.
      const loaded = { level: 'info', event: 'modules.loaded', fields: { modules: ['fixture_tool', 'pack_both'] } };
      const venv = join(home, 'models', `python-${LOCK_SHA256.slice(0, 12)}`);
      expect([runtime.calls, logger.entries]).toEqual([
        ['reclaim', 'pruneImages'],
        [
          loaded,
          startedRecord(home, daemon.port),
          ...ensureFailedRecords(root, 'pack_tree', "not installed; installing the repository's copy"),
          loaded,
          ...ensureFailedRecords(root, 'pack_both', `environment mesh's venv ${venv} is missing; installing it again`),
          loaded,
        ],
      ]);
      // Every double's record, nothing asked of them beyond what this test names.
      expect(doubles(runtime, modelServer, store)).toEqual(STARTED);
    } finally {
      await daemon.stop();
    }
  });

  it("the start's image prune keeps every pack's container environment image, installed or the tree's, by the tag the launch checks (debt-paydown-2 R2 (g); the film-crew suite fx-g, 2026-11-26)", async () => {
    const root = await fixtureRoot();
    const home = await mkdtemp(join(tmpdir(), 'asha-start-'));
    const tree = await writtenContainerPack('pack_tree', join(root, 'modules'));
    const installed = await writtenPack('pack_inst', join(home, 'modules'));
    const { daemon, runtime, logger } = await start({ root, home });
    try {
      // The tags as the launch's check names them: envRepository and installedEnvDigest's hex. Host environments
      // (pack_inst's mesh) have no image.
      const hex = async (dir: string, lock: string) => (await installedEnvDigest(dir, lock)).slice('sha256:'.length);
      const treeTag = await hex(tree.dir, 'python/c/requirements.lock');
      const installedTag = await hex(installed.dir, 'python/csg/requirements.lock');
      expect([treeTag, installedTag].map((t) => /^[0-9a-f]{64}$/.test(t))).toEqual([true, true]);
      expect(runtime.pruneKeeps).toEqual([
        {
          refs: new Set([`asha-env-pack_tree-c:${treeTag}`, `asha-env-pack_inst-csg:${installedTag}`]),
          repositories: new Set(),
        },
      ]);
      expect(logger.entries.filter((e) => e.event.startsWith('image.'))).toEqual([]);
    } finally {
      await daemon.stop();
    }
  });

  it("a pack whose container environment's digest does not read: logged image.prune_keep_unread, and its whole repository kept, never pruned by age (R2 (g))", async () => {
    const root = await fixtureRoot();
    const home = await mkdtemp(join(tmpdir(), 'asha-start-'));
    const installed = await writtenPack('pack_inst', join(home, 'modules'));
    await rm(join(installed.dir, 'python/csg/requirements.lock'));
    const { daemon, runtime, logger } = await start({ root, home });
    try {
      expect(runtime.pruneKeeps).toEqual([{ refs: new Set(), repositories: new Set(['asha-env-pack_inst-csg']) }]);
      const unread = logger.entries.filter((e) => e.event.startsWith('image.'));
      expect(unread).toEqual([
        {
          level: 'error',
          event: 'image.prune_keep_unread',
          fields: {
            pack: 'pack_inst',
            env: 'csg',
            repository: 'asha-env-pack_inst-csg',
            error: expect.objectContaining({ code: 'ENOENT' }) as Error,
          },
        },
      ]);
      expect(runtime.calls.slice(0, 2)).toEqual(['reclaim', 'pruneImages']);
    } finally {
      await daemon.stop();
    }
  });

  it("the host environment's servers: the dependencies' host launcher, the home's realpath, the user's home, the real clock and timer; handed to the module services, and stopped once at the daemon's stop", async () => {
    const { daemon, home, logger, runtime, modelServer, store } = await start();
    expect([built.python.length, built.pythonServers.length]).toEqual([1, 1]);
    const props = present(built.python[0], "PythonServer's props");
    const server = present(built.pythonServers[0], 'the PythonServer');
    const stopAll = vi.spyOn(server, 'stopAll');
    try {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-10-27T03:07:00.000Z'));
      expect({ ...props, now: props.now() }).toStrictEqual({
        launcher: FAKE_PROCESSES.hostLauncher,
        logger,
        ashaHome: await realpath(home),
        userHome: homedir(),
        now: 1_793_070_420_000,
        setTimer: realSetTimer,
        renderEntitlements: expect.any(Function) as unknown,
        // The one scheduler every start is admitted by (resource-scheduler R6), and a pid's start time for its holder.
        scheduler: expect.any(Scheduler) as unknown,
        startedAtOf: expect.any(Function) as unknown,
      });
      // The module services are handed that server, the same timer, the real clock and the user's home (which a plugin
      // call's failure names `~` to the agent, R3-SECURITY-001).
      const modules = services();
      expect([modules.pythonServer === server, modules.setTimer, modules.now(), modules.userHome]).toEqual([
        true,
        realSetTimer,
        1_793_070_420_000,
        homedir(),
      ]);
      expect(stopAll.mock.calls).toEqual([]);
      expect([runtime.calls, logger.entries]).toEqual([['reclaim', 'pruneImages'], [startedRecord(home, daemon.port)]]);
      // Every double's record, nothing asked of them beyond what this test names.
      expect(doubles(runtime, modelServer, store)).toEqual(STARTED);
    } finally {
      vi.useRealTimers();
      await daemon.stop();
    }
    expect(stopAll.mock.calls).toEqual([[]]);
  });

  it("a host environment's entitlements: read-only the venv, the Homebrew prefix, the pack's python/<env>/ folder and each model folder, read-write its work folder, each a realpath ending in /", async () => {
    const { daemon, home, paths, runtime, logger, modelServer, store } = await start();
    try {
      const ashaHome = await realpath(home);
      // Every path the entitlements name is handed (or found) by a spelling through a symlink, so each entry shows the
      // realpath compose resolved, never the spelling it was given.
      const elsewhere = await realpath(await mkdtemp(join(tmpdir(), 'asha-real-')));
      const linked = await realpath(await mkdtemp(join(tmpdir(), 'asha-links-')));
      /** A real folder `name` under `elsewhere`, and a symlink to it at `link`. */
      const behindLink = async (name: string, link: string) => {
        const real = join(elsewhere, name);
        await mkdir(real, { recursive: true });
        await mkdir(dirname(link), { recursive: true });
        await symlink(real, link);
        return real;
      };
      // A Homebrew keg under <prefix>/Cellar/, its prefix reached through a link; and a venv, itself a link, made from it
      // (its pyvenv.cfg names the keg's bin folder by the linked spelling).
      const prefix = await behindLink('homebrew', join(linked, 'brew'));
      const keg = join('Cellar', 'python@3.14', '3.14.0');
      await mkdir(join(prefix, keg, 'bin'), { recursive: true });
      const venvReal = await behindLink('venv', join(paths.modelsDir, `python-${LOCK_SHA256.slice(0, 12)}`));
      await writeFile(join(venvReal, 'pyvenv.cfg'), `home = ${join(linked, 'brew', keg, 'bin')}\nversion = 3.14.0\n`);
      // The pack's folder in the home, and its work folder's parent, each a link.
      const pack = await behindLink('pack_x', join(ashaHome, 'modules', 'pack_x'));
      await mkdir(join(pack, 'python', 'mesh'), { recursive: true });
      const work = await behindLink('work_x', join(ashaHome, 'python-work', 'pack_x'));
      await mkdir(join(work, 'mesh'));
      // The model folders, named through a linked parent.
      const models = await behindLink('models', join(linked, 'models'));
      await mkdir(join(models, 'mesh-a'));
      await mkdir(join(models, 'mesh-b'));

      const rendered = await present(built.python[0], "PythonServer's props").renderEntitlements({
        pack: 'pack_x',
        env: 'mesh',
        venv: join(paths.modelsDir, `python-${LOCK_SHA256.slice(0, 12)}`),
        bundle: join(paths.modelsDir, `python-${LOCK_SHA256.slice(0, 12)}`, 'Python-6f86e1882dc8.app'),
        entry: join(ashaHome, 'modules', 'pack_x', 'python', 'mesh', 'serve.py'),
        bundleId: `ai.simplyautonomous.asha.python.6f86e1882dc8`,
        memoryGiB: 4,
        models: [
          { id: 'mesh-a', folder: join(linked, 'models', 'mesh-a') },
          { id: 'mesh-b', folder: join(linked, 'models', 'mesh-b') },
        ],
        engineTools: [],
      });

      expect(built.entitlements.map((e) => e.paths)).toEqual([
        {
          readOnly: [
            `${venvReal}/`,
            `${prefix}/`,
            `${join(pack, 'python', 'mesh')}/`,
            `${join(models, 'mesh-a')}/`,
            `${join(models, 'mesh-b')}/`,
          ],
          readWrite: [`${join(work, 'mesh')}/`],
          engineTools: [],
        },
      ]);
      expect(rendered).toBe(await present(built.entitlements[0], 'the rendered entitlements').rendered);
      expect([runtime.calls, logger.entries]).toEqual([['reclaim', 'pruneImages'], [startedRecord(home, daemon.port)]]);
      // Every double's record, nothing asked of them beyond what this test names.
      expect(doubles(runtime, modelServer, store)).toEqual(STARTED);
    } finally {
      await daemon.stop();
    }
  });

  it("one environment, one read-write folder (resource-scheduler R36, A24): of a pack's two host environments each rendered entitlements file names its own work folder alone as read-write, and neither names the other's work folder, a job's folder in it or ASHA_HOME/jobs/", async () => {
    const { daemon, home } = await start();
    try {
      const ashaHome = await realpath(home);
      const venv = await realpath(await mkdtemp(join(tmpdir(), 'asha-venv-')));
      await writeFile(join(venv, 'pyvenv.cfg'), `home = ${brewKeg.pyvenvHome}\nversion = 3.14.0\n`);
      const work = (env: string) => join(ashaHome, 'python-work', 'pack_x', env);
      for (const env of ['mesh', 'lab']) {
        await mkdir(join(ashaHome, 'modules', 'pack_x', 'python', env), { recursive: true });
        // A job's folder inside each environment's work folder, as the job runner makes it (jobs/folder.ts).
        await mkdir(join(work(env), 'jobs', 'ch', '9f3c2a7b1d4e5f60', 'out'), { recursive: true });
      }
      // The daemon's own job records and sealed outputs (R18, R35).
      await mkdir(join(ashaHome, 'jobs', 'ch', '9f3c2a7b1d4e5f60', 'out'), { recursive: true });
      const render = present(built.python[0], "PythonServer's props").renderEntitlements;
      const environment = (env: string) => ({
        pack: 'pack_x',
        env,
        venv,
        bundle: join(venv, 'Python-6f86e1882dc8.app'),
        entry: join(ashaHome, 'modules', 'pack_x', 'python', env, 'serve.py'),
        bundleId: 'ai.simplyautonomous.asha.python.6f86e1882dc8',
        memoryGiB: 4,
        models: [],
        engineTools: [],
      });
      const mesh = await render(environment('mesh'));
      const lab = await render(environment('lab'));
      /** The rendered file's read-write array, and every path any of its lists names. */
      const lists = (plist: string) => ({
        readWrite: [
          ...(/absolute-path\.read-write<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(plist)?.[1] ?? '').matchAll(
            /<string>([^<]*)<\/string>/g,
          ),
        ].map((m) => m[1]),
        all: [...plist.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1] ?? ''),
      });
      // A list names a folder when one of its paths is the folder, inside it, or a folder above it.
      const names = (plist: string, path: string) =>
        lists(plist).all.some((p) => p.startsWith(`${path}/`) || `${path}/`.startsWith(p));
      expect([lists(mesh).readWrite, lists(lab).readWrite]).toEqual([[`${work('mesh')}/`], [`${work('lab')}/`]]);
      expect([
        names(mesh, work('lab')),
        names(lab, work('mesh')),
        names(mesh, join(ashaHome, 'jobs')),
        names(lab, join(ashaHome, 'jobs')),
      ]).toEqual([false, false, false, false]);
    } finally {
      await daemon.stop();
    }
  });

  it("a host environment's identity: its venv by the lock's sha256, this home's bundle in it and its id, its server's entry, and one --model per catalogue entry it serves, each ensured in the cache, in name order", async () => {
    const { daemon, paths, store, runtime, logger, home, modelServer } = await start();
    try {
      const pack = await writtenPack('pack_x', await mkdtemp(join(tmpdir(), 'asha-pack-')));
      const catalogue = join(pack.dir, 'catalogue');
      await mkdir(catalogue);
      await writeFile(join(catalogue, 'b-mesh.json'), meshEntry('mesh-b', 'mesh'));
      await writeFile(join(catalogue, 'a-other.json'), meshEntry('mesh-other', 'other'));
      await writeFile(join(catalogue, 'a-mesh.json'), meshEntry('mesh-a', 'mesh'));
      await writeFile(join(catalogue, 'c-embed.json'), EMBED_ENTRY);
      await writeFile(join(catalogue, 'notes.txt'), 'not an entry\n');

      // The home's key (host-pack-auto-install R10): over the home's real path, the pack and the environment.
      const key = bundleKeyFor(await realpath(paths.home), 'pack_x', 'mesh');
      expect(key).toMatch(/^[0-9a-f]{12}$/);
      expect(await services().pythonHostEnv(pack, 'mesh')).toEqual({
        pack: 'pack_x',
        env: 'mesh',
        venv: join(paths.modelsDir, 'python-cd2903d791d9'),
        bundle: join(paths.modelsDir, 'python-cd2903d791d9', `Python-${key}.app`),
        entry: join(pack.dir, 'python', 'mesh', 'serve.py'),
        bundleId: `ai.simplyautonomous.asha.python.${key}`,
        memoryGiB: 6,
        models: [
          { id: 'mesh-a', folder: '/models/mesh-a' },
          { id: 'mesh-b', folder: '/models/mesh-b' },
        ],
        // No command of the environment names an engine tool (model-builds R26).
        engineTools: [],
      });
      // Only the entries this environment serves were ensured, in name order: not the other environment's, not the
      // embedding model.
      expect(store.ensured).toEqual(['mesh-a', 'mesh-b']);
      expect([runtime.calls, logger.entries]).toEqual([['reclaim', 'pruneImages'], [startedRecord(home, daemon.port)]]);
      // Every double's record, nothing asked of them beyond what this test names.
      expect(doubles(runtime, modelServer, store)).toEqual({ ...STARTED, ensured: ['mesh-a', 'mesh-b'] });
    } finally {
      await daemon.stop();
    }
  });

  // model-training-team Answered 93: a host job environment's declared models reach its jobs as --model arguments.
  it("a host job environment's identity gives its own entries' models, then each it declares — the tree's here — ensured in the cache", async () => {
    const { daemon, store, runtime, logger, home, modelServer } = await start();
    try {
      const written = await writtenPack('pack_x', await mkdtemp(join(tmpdir(), 'asha-pack-')));
      await mkdir(join(written.dir, 'catalogue'));
      await writeFile(join(written.dir, 'catalogue', 'a-mesh.json'), meshEntry('mesh-a', 'mesh'));
      const manifest = written.manifest as Extract<InstalledModule['manifest'], { kind: 'TeamPack' }>;
      const pack: InstalledModule = {
        ...written,
        manifest: {
          ...manifest,
          python: manifest.python.map((e) =>
            e.id === 'mesh' ? { ...e, job: { entry: 'python/mesh/serve.py' }, models: ['tiny-embed'] } : e,
          ),
        },
      };
      expect((await services().pythonHostEnv(pack, 'mesh')).models).toEqual([
        { id: 'mesh-a', folder: '/models/mesh-a' },
        { id: 'tiny-embed', folder: '/models/tiny-embed' },
      ]);
      expect(store.ensured).toEqual(['mesh-a', 'tiny-embed']);
      expect([runtime.calls, logger.entries]).toEqual([['reclaim', 'pruneImages'], [startedRecord(home, daemon.port)]]);
      expect(doubles(runtime, modelServer, store)).toEqual({ ...STARTED, ensured: ['mesh-a', 'tiny-embed'] });
    } finally {
      await daemon.stop();
    }
  });

  // docs/plans/archive/model-builds.md R26, the owner's answer (d) to `model-builds-engine-sandbox-path`: every start computes the
  // engine tools' paths from the pack's engine files, as the install signed them, and renders them though no engine is
  // built — so the signed list and every start's are the same.
  it("a host environment's engine tools: each engineTool argument's <real home>/engines/<pack>.<id>-<commit12>/bin/llama-quantize or convert/, rendered read-only before the engine is built, the same at every start", async () => {
    const { daemon, home, runtime, logger, modelServer, store } = await start();
    try {
      const fixtures = fileURLToPath(new URL('../fixtures/engines', import.meta.url));
      const release = JSON.parse(await readFile(join(fixtures, 'fixture-release.json'), 'utf8')) as Record<
        string,
        unknown
      >;
      const engine = JSON.stringify({
        ...release,
        id: 'tools-1.0.0',
        tools: ['quantize', 'convert'],
        analysis: { ...(release['analysis'] as Record<string, unknown>), record: 'engines/analyses/tools-1.0.0.md' },
      });
      const base = packManifest('pack_t');
      const tool = (name: string) => ({
        type: 'engineTool',
        engine: 'tools-1.0.0',
        tool: name,
        description: 'A tool.',
      });
      const command = (name: string, args: Record<string, unknown>) => ({
        name,
        env: 'mesh',
        description: 'Runs.',
        classes: [],
        timeoutMs: 60_000,
        prefix: [],
        arguments: args,
      });
      const dir = await writeModuleDir(
        {
          ...base,
          commands: [
            ...(base['commands'] as unknown[]),
            command('quantise', { quantizer: tool('quantize') }),
            command('convert', { converter: tool('convert') }),
          ],
        },
        {
          ...PACK_FILES,
          'engines/tools-1.0.0.json': engine,
          'engines/analyses/tools-1.0.0.md': await readFile(join(fixtures, 'analyses', 'fixture-release.md'), 'utf8'),
        },
        await mkdtemp(join(tmpdir(), 'asha-pack-')),
      );
      const file = join(dir, 'module.json');
      const pack: InstalledModule = {
        manifest: parseModuleManifest(JSON.parse(await readFile(file, 'utf8')), file, 'pack_t'),
        dir,
      };
      const folder = join(
        await realpath(home),
        'engines',
        `pack_t.tools-1.0.0-${String(release['commit']).slice(0, 12)}`,
      );
      const tools = [join(folder, 'bin', 'llama-quantize'), `${join(folder, 'convert')}/`];
      const env = await services().pythonHostEnv(pack, 'mesh');
      expect(env.engineTools).toEqual(tools);
      // The folders the renderer is given exist; the tools' do not, and are rendered all the same, twice alike.
      const venv = await realpath(await mkdtemp(join(tmpdir(), 'asha-venv-')));
      await writeFile(join(venv, 'pyvenv.cfg'), `home = ${brewKeg.pyvenvHome}\nversion = 3.14.0\n`);
      await mkdir(join(await realpath(home), 'modules', 'pack_t', 'python', 'mesh'), { recursive: true });
      await mkdir(join(await realpath(home), 'python-work', 'pack_t', 'mesh'), { recursive: true });
      const render = present(built.python[0], "PythonServer's props").renderEntitlements;
      const first = await render({ ...env, venv });
      expect([await render({ ...env, venv }), built.entitlements.map((e) => e.paths.engineTools)]).toEqual([
        first,
        [tools, tools],
      ]);
      expect(tools.map((path) => first.includes(`<string>${path}</string>`))).toEqual([true, true]);
      await expect(stat(join(await realpath(home), 'engines'))).rejects.toThrow('ENOENT');
      // Answered 15's reading: a HostEnvironment handed to the start without its engineTools is refused by its
      // entitlements, never rendered with none; the renderer is not reached.
      const bare = Object.fromEntries(
        Object.entries({ ...env, venv }).filter(([key]) => key !== 'engineTools'),
      ) as Omit<typeof env, 'engineTools'>;
      await expect(render(bare)).rejects.toEqual(
        new Error(
          "environment pack_t/mesh's engine tools (pythonHostEnv's) is missing (received undefined); the caller's invariant does not hold",
        ),
      );
      expect(built.entitlements).toHaveLength(2);
      expect([runtime.calls, logger.entries]).toEqual([['reclaim', 'pruneImages'], [startedRecord(home, daemon.port)]]);
      expect(doubles(runtime, modelServer, store)).toEqual(STARTED);
    } finally {
      await daemon.stop();
    }
  });

  it("a pack with no catalogue/ folder serves no model; one whose catalogue cannot be listed fails with the listing's error", async () => {
    const { daemon, store, runtime, logger, home, modelServer } = await start();
    try {
      const pack = await writtenPack('pack_x', await mkdtemp(join(tmpdir(), 'asha-pack-')));
      expect((await services().pythonHostEnv(pack, 'mesh')).models).toEqual([]);
      // catalogue a file, not a folder: its listing fails ENOTDIR, never taken as "no models".
      await writeFile(join(pack.dir, 'catalogue'), 'not a folder\n');
      const failure = (await services()
        .pythonHostEnv(pack, 'mesh')
        .then(
          () => undefined,
          (error: unknown) => error,
        )) as NodeJS.ErrnoException;
      expect([failure.code, failure.syscall, failure.path]).toEqual([
        'ENOTDIR',
        'scandir',
        join(pack.dir, 'catalogue'),
      ]);
      expect(store.ensured).toEqual([]);
      expect([runtime.calls, logger.entries]).toEqual([['reclaim', 'pruneImages'], [startedRecord(home, daemon.port)]]);
      // Every double's record, nothing asked of them beyond what this test names.
      expect(doubles(runtime, modelServer, store)).toEqual(STARTED);
    } finally {
      await daemon.stop();
    }
  });

  it('refuses an environment that is not a host one with a server, and a module that is no TeamPack, naming each', async () => {
    const { daemon, home, runtime, logger, modelServer, store } = await start();
    try {
      const pack = await writtenPack('pack_x', await mkdtemp(join(tmpdir(), 'asha-pack-')));
      const manifest = pack.manifest as Extract<InstalledModule['manifest'], { kind: 'TeamPack' }>;
      const serveless = {
        ...pack,
        manifest: {
          ...manifest,
          python: manifest.python.map((e) => (e.id === 'mesh' ? { ...e, serve: undefined } : e)),
        },
      };
      const tool = await installedModule(home, toolModuleManifest());
      const refusal = (plugin: InstalledModule, env: string) =>
        services()
          .pythonHostEnv(plugin, env)
          .then(
            () => undefined,
            (error: unknown) => error,
          );
      expect([
        await refusal(pack, 'nope'),
        await refusal(pack, 'csg'),
        await refusal(serveless, 'mesh'),
        await refusal(tool, 'mesh'),
      ]).toStrictEqual([
        new Error('pack pack_x declares no host environment nope'),
        new Error('pack pack_x declares no host environment csg'),
        new Error('pack pack_x declares no host environment mesh'),
        new Error('pythonHostEnv(fixture_tool): not a TeamPack'),
      ]);
      expect([runtime.calls, logger.entries]).toEqual([['reclaim', 'pruneImages'], [startedRecord(home, daemon.port)]]);
      // Every double's record, nothing asked of them beyond what this test names.
      expect(doubles(runtime, modelServer, store)).toEqual(STARTED);
    } finally {
      await daemon.stop();
    }
  });

  it('a host environment with job code and no server is described with no server entry and no memoryGiB, one --model per hosted entry naming it (resource-scheduler R14, Answered 15 and 17, A30)', async () => {
    const { daemon, home, runtime, logger, modelServer, store } = await start();
    try {
      const pack = await writtenPack('pack_x', await mkdtemp(join(tmpdir(), 'asha-pack-')));
      // Its hosted entries go to its jobs alone (R14, R17's --model elements): the one naming it, not another's.
      const catalogue = join(pack.dir, 'catalogue');
      await mkdir(catalogue);
      await writeFile(join(catalogue, 'a-mesh.json'), meshEntry('mesh-a', 'mesh'));
      await writeFile(join(catalogue, 'b-other.json'), meshEntry('mesh-other', 'other'));
      const manifest = pack.manifest as Extract<InstalledModule['manifest'], { kind: 'TeamPack' }>;
      const jobOnly = {
        ...pack,
        manifest: {
          ...manifest,
          python: manifest.python.map((e) =>
            // As the parser gives it (Answered 17): no serve and no memoryGiB, the keys absent.
            e.id === 'mesh'
              ? {
                  id: e.id,
                  mode: e.mode,
                  python: e.python,
                  lock: e.lock,
                  licences: e.licences,
                  job: { entry: 'python/mesh/job.py' },
                }
              : e,
          ),
        },
      };
      const env = await services().pythonHostEnv(jobOnly, 'mesh');
      // No server entry and no memoryGiB, the keys absent; every other field as a served environment's.
      expect(['entry' in env, 'memoryGiB' in env, env.pack, env.env, env.models]).toEqual([
        false,
        false,
        'pack_x',
        'mesh',
        [{ id: 'mesh-a', folder: '/models/mesh-a' }],
      ]);
      expect(Object.keys(env).toSorted(byCodeUnit)).toEqual(
        Object.keys(await services().pythonHostEnv(pack, 'mesh'))
          .filter((key) => key !== 'entry' && key !== 'memoryGiB')
          .toSorted(byCodeUnit),
      );
      // Its one entry ensured in the cache, by each of the two descriptions; the other environment's never.
      expect(store.ensured).toEqual(['mesh-a', 'mesh-a']);
      expect([runtime.calls, logger.entries]).toEqual([['reclaim', 'pruneImages'], [startedRecord(home, daemon.port)]]);
      expect(doubles(runtime, modelServer, store)).toEqual({ ...STARTED, ensured: ['mesh-a', 'mesh-a'] });
    } finally {
      await daemon.stop();
    }
  });

  it("a host environment's bundle is present when this home's <models>/python-<12 hex>/Python-<key>.app is — the venv alone, or another home's bundle, is not; a models folder that cannot be looked in fails with its error", async () => {
    const { daemon, paths, runtime, logger, home, modelServer, store } = await start();
    try {
      const present12 = (lock: string) => services().hostBundlePresent(lock, 'pack_x', 'mesh');
      const key = bundleKeyFor(await realpath(paths.home), 'pack_x', 'mesh');
      expect(await present12(LOCK_SHA256)).toBe(false);
      await mkdir(join(paths.modelsDir, 'python-cd2903d791d9', 'Python-b519143fc50f.app'), { recursive: true });
      expect(await present12(LOCK_SHA256)).toBe(false);
      await mkdir(join(paths.modelsDir, 'python-cd2903d791d9', `Python-${key}.app`));
      expect(await present12(LOCK_SHA256)).toBe(true);
      // A file where the models folder should be: the look fails ENOTDIR, never taken as "no venv".
      await rm(paths.modelsDir, { recursive: true });
      await writeFile(paths.modelsDir, 'not a folder\n');
      const failure = (await present12(LOCK_SHA256).then(
        () => undefined,
        (error: unknown) => error,
      )) as NodeJS.ErrnoException;
      expect([failure.code, failure.syscall, failure.path]).toEqual([
        'ENOTDIR',
        'stat',
        join(paths.modelsDir, 'python-cd2903d791d9', `Python-${key}.app`),
      ]);
      expect([runtime.calls, logger.entries]).toEqual([['reclaim', 'pruneImages'], [startedRecord(home, daemon.port)]]);
      // Every double's record, nothing asked of them beyond what this test names.
      expect(doubles(runtime, modelServer, store)).toEqual(STARTED);
    } finally {
      await daemon.stop();
    }
  });
});

describe("compose's callbacks into the supervisor", () => {
  it("the module services' online check: true for the token of an agent the supervisor started, false for any other and once it has gone", async () => {
    const runtime = new FakeRuntime('127.0.0.1');
    // The token handed the agent's container: the supervisor knows it from before the start (AgentSupervisor's records).
    let begun!: (token: string) => void;
    const token = new Promise<string>((resolve) => (begun = resolve));
    runtime.onStart = (spec) => {
      begun(present(spec.env['ASHA_AGENT_TOKEN'], 'ASHA_AGENT_TOKEN'));
    };
    const { daemon, api, modelServer, store, logger, paths } = await start({ runtime });
    const { online } = present(built.moduleServices[0], "the module services' props");
    const hangUp = new AbortController();
    // The launch waits for its agent, which never comes online here; the daemon's stop ends it.
    const launching = api(Routes.agents, { ...posting({ channel: 'main', recipe: 'greeter' }), signal: hangUp.signal });
    const agentToken = await token;
    expect([agentToken, online(agentToken), online('f'.repeat(64)), online('')]).toEqual([
      expect.stringMatching(/^[0-9a-f]{64}$/),
      true,
      false,
      false,
    ]);
    // The launch's way to its container: readiness, the model cached and served, channel main's space made (named by
    // the home and the run daemon.started logged), greeter's container started (its 6 hex drawn at random).
    const runId = String(
      present(
        logger.entries.find((e) => e.event === 'daemon.started'),
        'daemon.started',
      ).fields['runId'],
    );
    const space = `asha-${paths.homeId}-${runId}-main`;
    const container = present(runtime.starts[0], "greeter's container").name;
    expect([runtime.starts.length, container]).toEqual([1, expect.stringMatching(/^asha-main-greeter-[0-9a-f]{6}$/)]);
    expect(doubles(runtime, modelServer, store)).toEqual({
      ...STARTED,
      calls: [
        'reclaim',
        'pruneImages',
        // The memory rule's VM read, colima ensured running first (host-pack-auto-install R15).
        'ensureRunning',
        `ensureReady ${String(daemon.port)}`,
        `createVolume ${space}`,
        `volumeLabel ${space} asha.space`,
        `createHolder ${space}-files ${GREETER_IMAGE} ${space}`,
        `copyIn ${space}-files`,
        `copyIn ${space}-files input ended, end blocks present`,
        `copyIn ${space}-files exit 0`,
        `copyOut ${space}-files /channel`,
        `start ${container}`,
      ],
      served: ['tiny-model'],
      ensured: ['tiny-model'],
    });
    hangUp.abort();
    await launching.catch((error: unknown) => {
      if (!(error instanceof DOMException) || error.name !== 'AbortError') throw error;
    });
    await daemon.stop();
    expect(online(agentToken)).toBe(false);
  });

  it("the channels' delivery timeout stops exactly that agent, killed, with the reason 'held a delivery past its bound'", async () => {
    const stopHandle = vi.spyOn(AgentSupervisor.prototype, 'stopHandle').mockResolvedValue(undefined);
    const { daemon, runtime, modelServer, store } = await start();
    try {
      expect(built.channels).toHaveLength(1);
      // The delivery hewo-2 held past its bound (the stop does not depend on which).
      const held: Delivery = {
        deliveryId: 'd1',
        message: {
          id: 'm1',
          channel: 'lab',
          conversation: 'm1',
          user: 'ivy',
          from: 'user',
          to: null,
          kind: 'input',
          text: 'hi',
          at: '2026-10-27T03:07:00.000Z',
        },
        traceparent: '00-db33d0ce51b19461b270c0a65653ccb0-00000000000000aa-01',
      };
      present(built.channels[0], "the channels' props").onDeliveryTimeout('lab', 'hewo-2', held);
      expect(stopHandle.mock.calls).toEqual([['lab', 'hewo-2', 'held a delivery past its bound']]);
      expect(stopHandle.mock.contexts).toEqual([expect.any(AgentSupervisor)]);
      // Every double's record, nothing asked of them beyond what this test names.
      expect(doubles(runtime, modelServer, store)).toEqual(STARTED);
    } finally {
      await daemon.stop();
    }
  });

  // docs/plans/archive/coding-team.md R8 (A8): the composition root gives the supervisor the team's workspace volumes, named by
  // the home and a run of 16 random hex, so a team that declares a workspace launches with its volume at /repo.
  it("gives the supervisor the workspace volumes: a team declaring a workspace launches with its home's volume at /repo (coding-team R8, workspace)", async () => {
    const root = await fixtureRoot();
    await mkdir(join(root, 'teams', 'coders'), { recursive: true });
    await writeFile(
      join(root, 'teams', 'coders', 'team.json'),
      JSON.stringify({
        id: 'coders',
        description: 'Codes in a workspace.',
        entry: 'lead',
        workspace: { path: '/repo' },
        members: [{ name: 'lead', recipe: 'lead.json', workspace: 'read-write' }],
      }),
    );
    await writeFile(join(root, 'teams', 'coders', 'lead.json'), JSON.stringify({ ...FIXTURE_RECIPE, id: 'lead' }));
    const { daemon, api, runtime, paths, logger } = await start({ root });
    const hangUp = new AbortController();
    // The launch waits for its member, which never comes online here; the daemon's stop ends it.
    const launching = api(Routes.agents, { ...posting({ channel: 'main', team: 'coders' }), signal: hangUp.signal });
    try {
      await vi.waitFor(
        () => {
          expect(runtime.starts).toHaveLength(1);
        },
        { timeout: 10_000 },
      );
      const created = present(
        logger.entries.find((e) => e.event === 'workspace.created'),
        'workspace.created',
      ).fields;
      const run = String(created['run']);
      const volume = `asha-${paths.homeId}-run-${run}-workspace`;
      expect([run, created['volumes']]).toEqual([
        expect.stringMatching(/^[0-9a-f]{16}$/),
        [volume, `asha-${paths.homeId}-run-${run}-packages`],
      ]);
      // Every call on the run's volumes: both made, each label read back, none removed while the launch waits.
      expect(runtime.calls.filter((call) => call.includes('-run-'))).toEqual([
        `createVolume ${volume}`,
        `volumeLabel ${volume} asha.workspace`,
        `createVolume asha-${paths.homeId}-run-${run}-packages`,
        `volumeLabel asha-${paths.homeId}-run-${run}-packages asha.workspace`,
      ]);
      expect(present(runtime.starts[0], "lead's container").workspace).toEqual({
        volume,
        path: '/repo',
        readOnly: false,
      });
    } finally {
      hangUp.abort();
      await launching.catch((error: unknown) => {
        if (!(error instanceof DOMException) || error.name !== 'AbortError') throw error;
      });
      await daemon.stop();
    }
  });
});

describe("compose's wiring of the API registry to the daemon's channels (chat steps 7 and 8, R35)", () => {
  it("tells whether an application's team runs, and which handles of its API member serve, from the channels the daemon made: a member of `app-chat` is both, and none after it left", async () => {
    const { daemon } = await start();
    try {
      expect(built.apiCalls).toHaveLength(1);
      expect(built.channelsMade).toHaveLength(1);
      const deps = present(built.apiCalls[0], "the API registry's deps");
      const channel = present(built.channelsMade[0], 'the channels').get('app-chat');
      const member = { deliver: () => undefined, deliveryTimeoutMs: 60_000 };
      expect([deps.teamRuns('chat'), deps.memberHandles('chat', 'chat')]).toEqual([false, []]);
      const handle = channel.join('chat', member);
      // Online, and suspended for its restart: a member of the channel in both.
      expect([deps.teamRuns('chat'), deps.memberHandles('chat', 'chat')]).toEqual([true, [handle]]);
      channel.suspend(handle);
      expect([deps.teamRuns('chat'), deps.memberHandles('chat', 'chat')]).toEqual([true, [handle]]);
      // Another application's channel and another member are not this one's.
      expect([
        deps.teamRuns('other'),
        deps.memberHandles('chat', 'critic'),
        deps.memberHandles('other', 'chat'),
      ]).toEqual([false, [], []]);
      channel.leave(handle, 'the team stopped');
      expect([deps.teamRuns('chat'), deps.memberHandles('chat', 'chat')]).toEqual([false, []]);
    } finally {
      await daemon.stop();
    }
  });
});

describe("the relay's credential (docs/plans/chat.md, design 5.5, R4; chat step 12a's seam for two people)", () => {
  // The relay's credential is the one caller that may name a person other than this Mac's login, and the daemon makes it
  // fresh at every start and writes it nowhere, so a test of the composed daemon that wants a second person (two people
  // who never see each other's data) has no way to speak as the relay: its dependencies may give one, and production's
  // give none.
  const RELAY = 'r'.repeat(64);

  async function statusOf(daemon: { readonly port: number }, credential: string): Promise<number> {
    const answer = await fetch(`http://127.0.0.1:${String(daemon.port)}${Routes.apps}`, {
      headers: { authorization: `Bearer ${credential}` },
    });
    await answer.arrayBuffer();
    return answer.status;
  }

  it("a credential the dependencies give is the relay's: it reaches the control routes, and a start that is given none makes its own, which is not that one", async () => {
    const given = await setUp();
    const own = await setUp();
    try {
      for (const s of [given, own]) {
        await mkdir(s.home, { recursive: true, mode: 0o700 });
        await agreeToLicences(s.home, s.root);
      }
      const withOne = await startDaemon({
        ...given.props,
        dependencies: { ...given.props.dependencies, relayCredential: RELAY },
      });
      const withNone = await startDaemon(own.props);
      try {
        await Promise.all([withOne.bootEnsured, withNone.bootEnsured]);
        expect([await statusOf(withOne, RELAY), await statusOf(withOne, 'x'.repeat(64))]).toEqual([200, 401]);
        expect(await statusOf(withNone, RELAY)).toBe(401);
      } finally {
        await Promise.all([withOne.stop(), withNone.stop()]);
      }
    } finally {
      await Promise.all([
        rm(given.home, { recursive: true, force: true }),
        rm(own.home, { recursive: true, force: true }),
      ]);
    }
  });

  it("a start that is given none makes the relay's credential of its own from 32 random bytes, each start's different, and no other start's is taken", async () => {
    const first = await setUp();
    const second = await setUp();
    try {
      for (const s of [first, second]) {
        await mkdir(s.home, { recursive: true, mode: 0o700 });
        await agreeToLicences(s.home, s.root);
      }
      const from = built.randomValues.length;
      const daemons = [await startDaemon(first.props), await startDaemon(second.props)];
      try {
        await Promise.all(daemons.map((daemon) => daemon.bootEnsured));
        const made = built.randomValues.slice(from);
        // Each daemon takes the credential of its control file and one more of the values made: the relay's.
        const relays: string[] = [];
        for (const [daemon, s] of [
          [daemons[0], first],
          [daemons[1], second],
        ] as const) {
          const control = (JSON.parse(await readFile(s.paths.daemonFile, 'utf8')) as { credential: string }).credential;
          const accepted: string[] = [];
          for (const value of made)
            if ((await statusOf(present(daemon, 'a started daemon'), value)) === 200) accepted.push(value);
          expect(accepted.filter((value) => value !== control)).toHaveLength(1);
          relays.push(...accepted.filter((value) => value !== control));
        }
        const [one, other] = relays;
        expect(one).not.toBe(other);
        // The first one's relay is none of the second's: a credential is of its start alone.
        expect(await statusOf(present(daemons[1], 'a started daemon'), present(one, 'the first relay'))).toBe(401);
      } finally {
        await Promise.all(daemons.map((daemon) => daemon.stop()));
      }
    } finally {
      await Promise.all([
        rm(first.home, { recursive: true, force: true }),
        rm(second.home, { recursive: true, force: true }),
      ]);
    }
  });

  it("productionDependencies gives none: the relay's credential is made fresh at each start and written nowhere", async () => {
    const home = await mkdtemp(join(tmpdir(), 'asha-start-'));
    try {
      const deps = productionDependencies(harnessPaths({ ASHA_HOME: home }), new RecordingLogger());
      expect(['relayCredential' in deps, deps.relayCredential]).toEqual([false, undefined]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("the daemon's lifetime (idle-shutdown R1, R3 as amended 2026-12-05)", () => {
  it('thirty idle days never stop it, the model check having asked the model servers to unload with its bound; only a caller stops it', async () => {
    // The lifetime's own clock, driven here: the boot's ensure is work until it settles (host-pack-auto-install R4),
    // so the check fires only once it has (start() awaits it).
    let clock = Date.parse('2026-10-23T12:00:00.000Z');
    const { daemon, logger, modelServer, schedule, home, runtime, store } = await start({
      lifetime: { modelIdleMs: 900_000 },
      now: () => clock,
    });
    expect(schedule.pending()).toEqual([60_000]);
    clock = Date.parse('2026-11-22T12:00:00.000Z');
    schedule.fire();
    await new Promise((resolve) => setImmediate(resolve));
    // Still running, nothing logged but its start: the model check re-armed, its one unload asked with its bound.
    expect([logger.entries, schedule.pending()]).toEqual([[startedRecord(home, daemon.port)], [60_000]]);
    await daemon.stop();
    expect(doubles(runtime, modelServer, store)).toEqual({
      ...STARTED,
      calls: ['reclaim', 'pruneImages', 'reclaim'],
      unloadCalls: [900_000],
      stopped: 1,
    });
    expect(logger.entries).toEqual([startedRecord(home, daemon.port), ...stopRecords({ source: 'call' })]);
    expect(schedule.pending()).toEqual([]);
  });
});

/** Every step of a stop that goes as ever, recorded in order (as daemon-files.test.ts's reclaim-failure test records them). */
const FULL_STOP_ORDER = [
  'stopping',
  'boot ensure aborted',
  'agents: daemon stopping',
  'server',
  'jobs',
  'run models released',
  'model servers',
  'python servers',
  'reclaim begins',
  'reclaim',
  'approved 1000',
  'scheduler',
  'traces',
  'boot ensure settled',
  'lock',
  'daemon file',
];

/**
 * stopDaemon's props but the logger, every double recording its step into `order`, once, as it is called; the reclaim,
 * the model servers' stop, the host servers' stop and the approved calls' wait do what the test says after recording.
 */
function recordedStop(steps: {
  readonly reclaim?: () => Promise<Reclaimed>;
  readonly modelStop?: () => Promise<void>;
  readonly pythonStop?: () => Promise<void>;
  readonly settle?: () => Promise<void>;
}) {
  const order: string[] = [];
  const step =
    (name: string, then: () => Promise<void> = () => Promise.resolve()) =>
    () => {
      order.push(name);
      return then();
    };
  const props = {
    beginStopping: step('stopping'),
    removeDaemonFile: step('daemon file'),
    supervisor: {
      stopAll: (reason: string) => step(`agents: ${reason}`)(),
      approvedSettled: (ms: number) => step(`approved ${String(ms)}`, steps.settle)(),
    },
    closeServer: step('server'),
    runtime: {
      reclaim: () => {
        order.push('reclaim');
        return (
          steps.reclaim ?? (() => Promise.resolve({ rules: 0, containers: 0, network: false, volumes: 0, networks: 0 }))
        )();
      },
    },
    moduleHost: {
      reclaimBegins: () => {
        order.push('reclaim begins');
      },
    },
    modelServer: { stopAll: step('model servers', steps.modelStop) },
    pythonServers: { stopAll: step('python servers', steps.pythonStop) },
    jobs: { stopAll: step('jobs') },
    runModels: {
      releaseAll: () => {
        order.push('run models released');
      },
    },
    scheduler: { stop: step('scheduler') },
    closeTraces: () => {
      order.push('traces');
    },
    bootEnsure: {
      abort: () => {
        order.push('boot ensure aborted');
      },
      settled: step('boot ensure settled'),
    },
    release: step('lock'),
  };
  return { props, order };
}

describe("the stop's failure (portal R14)", () => {
  it('a stop that fails is logged daemon.stop_failed with its source, and stop() rejects with the failure, the rest of the stop done', async () => {
    const { daemon, logger, runtime, modelServer, home, paths, store } = await start();
    const failure = new Error('isolation reclaim failed: the VM did not answer');
    runtime.reclaim = () => Promise.reject(failure);

    await expect(daemon.stop()).rejects.toBe(failure);
    await expect(daemon.stopped).rejects.toBe(failure);

    expect(logger.entries).toEqual([
      startedRecord(home, daemon.port),
      { level: 'info', event: 'daemon.stop_requested', fields: { source: 'call' } },
      { level: 'info', event: 'daemon.stopping', fields: {} },
      { level: 'error', event: 'daemon.reclaim_failed', fields: { error: failure } },
      { level: 'error', event: 'daemon.stop_failed', fields: { source: 'call', signal: null, error: failure } },
    ]);
    // The failed reclaim still let the rest stop (compose.ts's stopDaemon): the model servers stopped once, daemon.lock
    // released, daemon.json removed; the runtime saw only the start's reclaim and prune (the stop's reclaim is the
    // failing double above).
    expect([await exists(paths.daemonLock), await exists(paths.daemonFile)]).toEqual([false, false]);
    // Every double's record: the model servers stopped once, nothing else asked of them.
    expect(doubles(runtime, modelServer, store)).toEqual({ ...STARTED, stopped: 1 });
  });

  it('one a signal began names the signal', async () => {
    const { daemon, logger, runtime, modelServer, home, paths, store } = await start();
    const failure = new Error('isolation reclaim failed: the VM did not answer');
    runtime.reclaim = () => Promise.reject(failure);

    daemon.requestStop({ source: 'signal', signal: 'SIGTERM' });
    await expect(daemon.stopped).rejects.toBe(failure);

    expect(logger.entries).toEqual([
      startedRecord(home, daemon.port),
      { level: 'info', event: 'daemon.stop_requested', fields: { source: 'signal', signal: 'SIGTERM' } },
      { level: 'info', event: 'daemon.stopping', fields: {} },
      { level: 'error', event: 'daemon.reclaim_failed', fields: { error: failure } },
      { level: 'error', event: 'daemon.stop_failed', fields: { source: 'signal', signal: 'SIGTERM', error: failure } },
    ]);
    expect([await exists(paths.daemonLock), await exists(paths.daemonFile)]).toEqual([false, false]);
    // Every double's record: the model servers stopped once, nothing else asked of them.
    expect(doubles(runtime, modelServer, store)).toEqual({ ...STARTED, stopped: 1 });
  });

  it('a stop whose daemon.json cannot be rewritten logs daemon.stopping_file_failed and removes the file at once, before the reclaim and the lock, then stops', async () => {
    const home = await mkdtemp(join(tmpdir(), 'asha-start-'));
    /** Puts the home's mode back the moment the failed rewrite is logged, so the removal that follows can write. */
    class RestoringLogger extends RecordingLogger {
      override error(event: string, fields: LogFields & { readonly error: unknown }): void {
        super.error(event, fields);
        if (event === 'daemon.stopping_file_failed') chmodSync(home, 0o700);
      }
    }
    const logger = new RestoringLogger();
    const { daemon, runtime, modelServer, paths, store } = await start({ home, logger });
    // At the reclaim, after the stop's first step: whether daemon.json and daemon.lock are there.
    const atReclaim: boolean[] = [];
    const reclaim = runtime.reclaim.bind(runtime);
    runtime.reclaim = async () => {
      atReclaim.push(await exists(paths.daemonFile), await exists(paths.daemonLock));
      return reclaim();
    };
    // The home takes no new file: the rewrite's temporary file cannot be made.
    // A permission refusal holds only for a user that is not root: a root run fails here, saying so (the unit-test
    // review's R2-REL-002).
    expect(process.getuid?.(), 'this EACCES case needs a user that is not root').not.toBe(0);
    await chmod(home, 0o500);

    await daemon.stop();

    // The whole log: the rewrite's failure, and the stop then went as ever.
    expect(logger.entries).toEqual([
      startedRecord(home, daemon.port),
      { level: 'info', event: 'daemon.stop_requested', fields: { source: 'call' } },
      { level: 'info', event: 'daemon.stopping', fields: {} },
      { level: 'error', event: 'daemon.stopping_file_failed', fields: { error: expect.any(Error) as unknown } },
      { level: 'info', event: 'daemon.stopped', fields: {} },
    ]);
    // That failure, whole: EACCES on opening the rewrite's temporary file in the home, named by this pid and 16 random hex
    // (the one part not knowable), with the fields Node gives a failed open(2) and no other.
    const temporary = new RegExp(`^${escaped(home)}/\\.daemon\\.json\\.${String(process.pid)}\\.[0-9a-f]{16}\\.tmp$`);
    const logged = present(logger.entries[3], 'the failed rewrite').fields['error'] as NodeJS.ErrnoException;
    expect([
      logged.name,
      logged.message,
      logged.errno,
      logged.code,
      logged.syscall,
      logged.path,
      Object.keys(logged).toSorted(byCodeUnit),
    ]).toEqual([
      'Error',
      `EACCES: permission denied, open '${String(logged.path)}'`,
      -13,
      'EACCES',
      'open',
      expect.stringMatching(temporary),
      ['code', 'errno', 'path', 'syscall'],
    ]);
    expect(atReclaim).toEqual([false, true]);
    expect([await exists(paths.daemonLock), await exists(paths.daemonFile)]).toEqual([false, false]);
    // Every double's record: the stop's reclaim and its one stop of the model servers, nothing else asked of them.
    expect(doubles(runtime, modelServer, store)).toEqual({
      ...STARTED,
      calls: ['reclaim', 'pruneImages', 'reclaim'],
      stopped: 1,
    });
  });

  it('a step that rejects with something not an Error fails the stop with a TypeError naming the step', async () => {
    const logger = new RecordingLogger();
    // Shaped as an Error, so its type says one, but no instance of it: what a foreign realm or a careless library throws.
    const notAnError: Error = { name: 'Fault', message: 'the VM did not answer' };
    const { props, order } = recordedStop({ reclaim: () => Promise.reject(notAnError) });
    const stopped = stopDaemon({ ...props, logger });
    await expect(stopped).rejects.toStrictEqual(new TypeError('the reclaim was caught as a non-Error (object)'));
    // The rest of the stop still ran, in the success path's order — daemon.lock released, daemon.json removed — and
    // only then did the stop fail.
    expect(order).toEqual(FULL_STOP_ORDER);
    expect(logger.entries).toEqual([
      { level: 'info', event: 'daemon.stopping', fields: {} },
      { level: 'error', event: 'daemon.reclaim_failed', fields: { error: notAnError } },
    ]);
  });

  it("a host environment's servers that fail to stop are logged daemon.python_servers_stop_failed and fail the stop once the reclaim and the approved wait are done, at the point the model servers' failure does (3d-modeler R7)", async () => {
    const logger = new RecordingLogger();
    const failure = new Error('the server of pack_x/mesh did not exit after SIGKILL');
    const { props, order } = recordedStop({ pythonStop: () => Promise.reject(failure) });
    await expect(stopDaemon({ ...props, logger })).rejects.toBe(failure);
    // As the model servers' failure is (compose.ts: "logged, then thrown first"): logged and thrown once the reclaim and
    // the approved wait are done, so no step after that point runs.
    expect(order).toEqual([
      'stopping',
      'boot ensure aborted',
      'agents: daemon stopping',
      'server',
      'jobs',
      'run models released',
      'model servers',
      'python servers',
      'reclaim begins',
      'reclaim',
      'approved 1000',
      'scheduler',
    ]);
    expect(logger.entries).toEqual([
      { level: 'info', event: 'daemon.stopping', fields: {} },
      { level: 'error', event: 'daemon.python_servers_stop_failed', fields: { error: failure } },
    ]);
  });

  /** The steps up to the point a server's failure is thrown: the traces, daemon.lock and daemon.json are kept. */
  const UNTIL_THROWN = FULL_STOP_ORDER.slice(0, FULL_STOP_ORDER.indexOf('scheduler') + 1);

  it("the model servers' failure to stop is thrown first, when the host environment's servers fail too: each logged", async () => {
    const logger = new RecordingLogger();
    const models = new Error('llama-server 4242 did not exit');
    const python = new Error('the server of pack_x/mesh did not exit after SIGKILL');
    const { props, order } = recordedStop({
      modelStop: () => Promise.reject(models),
      pythonStop: () => Promise.reject(python),
    });
    await expect(stopDaemon({ ...props, logger })).rejects.toBe(models);
    expect(order).toEqual(UNTIL_THROWN);
    // Both failures logged (PRINCIPLES §11: neither dropped), the model servers' first, as it is the one thrown.
    expect(logger.entries).toEqual([
      { level: 'info', event: 'daemon.stopping', fields: {} },
      { level: 'error', event: 'daemon.model_servers_stop_failed', fields: { error: models } },
      { level: 'error', event: 'daemon.python_servers_stop_failed', fields: { error: python } },
    ]);
  });

  it("an approved calls' wait that fails beside a server's failure to stop is logged daemon.approved_settle_failed, the server's failure thrown; alone, it is thrown and left to the stop's caller to log", async () => {
    const settle = new Error('the audit log could not be written');
    const python = new Error('the server of pack_x/mesh did not exit after SIGKILL');
    // Beside the host servers' failure: each logged, the host servers' thrown.
    const beside = new RecordingLogger();
    const both = recordedStop({ pythonStop: () => Promise.reject(python), settle: () => Promise.reject(settle) });
    await expect(stopDaemon({ ...both.props, logger: beside })).rejects.toBe(python);
    expect(both.order).toEqual(UNTIL_THROWN);
    expect(beside.entries).toEqual([
      { level: 'info', event: 'daemon.stopping', fields: {} },
      { level: 'error', event: 'daemon.python_servers_stop_failed', fields: { error: python } },
      { level: 'error', event: 'daemon.approved_settle_failed', fields: { error: settle } },
    ]);
    // Alone: thrown, and logged once, as daemon.stop_failed by the stop's caller (compose.ts's requestStop).
    const alone = new RecordingLogger();
    const one = recordedStop({ settle: () => Promise.reject(settle) });
    await expect(stopDaemon({ ...one.props, logger: alone })).rejects.toBe(settle);
    expect(one.order).toEqual(UNTIL_THROWN);
    expect(alone.entries).toEqual([{ level: 'info', event: 'daemon.stopping', fields: {} }]);
  });
});

describe('the disk reading (docs/plans/archive/film-crew.md decision 63): composed only where a composition root gives one', () => {
  it('startDaemon hands the channel file spaces the dependencies’ diskReading, and none when they give none', async () => {
    const asked: unknown[] = [];
    const reading: DiskReading = (request) => {
      asked.push(request);
      return Promise.resolve({ free: 1, volumeBytes: 2 });
    };
    for (const given of [undefined, reading]) {
      const s = await setUp();
      try {
        await mkdir(s.home, { recursive: true, mode: 0o700 });
        await agreeToLicences(s.home, s.root);
        const dependencies =
          given === undefined ? s.props.dependencies : { ...s.props.dependencies, diskReading: given };
        const daemon = await startDaemon({ ...s.props, dependencies });
        try {
          await daemon.bootEnsured;
        } finally {
          await daemon.stop();
        }
      } finally {
        await rm(s.home, { recursive: true, force: true });
      }
    }
    expect(built.fileSpaces.map((props) => ['diskReading' in props, props.diskReading])).toEqual([
      [true, undefined],
      [true, reading],
    ]);
    // Composing it reads nothing: only a space's usage asks it.
    expect(asked).toEqual([]);
  });

  it('productionDependencies gives none: `asha --server` reads the listing’s own figures', async () => {
    const home = await mkdtemp(join(tmpdir(), 'asha-start-'));
    try {
      const deps = productionDependencies(harnessPaths({ ASHA_HOME: home }), new RecordingLogger());
      expect(['diskReading' in deps, deps.diskReading]).toEqual([false, undefined]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe('a daemon launchd started (docs/plans/archive/persistent-macos.md R5, R11)', () => {
  it('says what started it in daemon.started and in its health', async () => {
    const s = await setUp();
    const startedBy = 'launchd:ai.simplyautonomous.asha.0a1b2c3d';
    const daemon = await startDaemon({ ...s.props, startedBy });
    try {
      const { credential } = JSON.parse(await readFile(s.paths.daemonFile, 'utf8')) as { credential: string };
      const health = await fetch(`http://127.0.0.1:${String(daemon.port)}/v1/health`, {
        headers: { authorization: `Bearer ${credential}` },
      });
      expect(((await health.json()) as { supervisor?: string }).supervisor).toBe(startedBy);
      const started = startedRecord(s.home, daemon.port);
      expect(s.logger.entries.filter((entry) => entry.event === 'daemon.started')).toEqual([
        { ...started, fields: { ...started.fields, supervisor: startedBy } },
      ]);
    } finally {
      await daemon.stop();
    }
  });
});

describe('the dataset host (model-training-team R20, D307): the one the dependencies name, and Hugging Face in production', () => {
  it('startDaemon builds its one DatasetStager on the dependencies’ datasetHost, with the stage’s and the search’s bounds', async () => {
    const s = await setUp();
    try {
      await mkdir(s.home, { recursive: true, mode: 0o700 });
      await agreeToLicences(s.home, s.root);
      const dependencies = { ...s.props.dependencies, datasetHost: 'http://127.0.0.1:4321' };
      const daemon = await startDaemon({ ...s.props, dependencies });
      try {
        await daemon.bootEnsured;
      } finally {
        await daemon.stop();
      }
      expect(built.datasetStagers).toHaveLength(1);
      const props = present(built.datasetStagers[0], "the dataset stager's props");
      expect([props.baseUrl, props.fetch === dependencies.fetch, props.timeoutMs, props.searchTimeoutMs]).toEqual([
        'http://127.0.0.1:4321',
        true,
        STAGE_TIMEOUT_MS,
        SEARCH_TIMEOUT_MS,
      ]);
    } finally {
      await rm(s.home, { recursive: true, force: true });
    }
  });

  it('productionDependencies names https://huggingface.co', async () => {
    const home = await mkdtemp(join(tmpdir(), 'asha-start-'));
    try {
      const deps = productionDependencies(harnessPaths({ ASHA_HOME: home }), new RecordingLogger());
      expect(deps.datasetHost).toBe('https://huggingface.co');
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("a conversation's post budget (film-crew R16): the daemon's default, exported for the twin's allowance", () => {
  it('is 32 agent posts, and startDaemon hands it to its channels', async () => {
    expect(MAX_AGENT_POSTS_PER_CONVERSATION).toBe(32);
    const s = await setUp();
    try {
      await mkdir(s.home, { recursive: true, mode: 0o700 });
      await agreeToLicences(s.home, s.root);
      const daemon = await startDaemon(s.props);
      try {
        await daemon.bootEnsured;
      } finally {
        await daemon.stop();
      }
      expect(built.channels.map((props) => props.maxAgentPostsPerConversation)).toEqual([32]);
    } finally {
      await rm(s.home, { recursive: true, force: true });
    }
  });
});

describe("an engine's serving, composed at the daemon's start (model-builds R11; the lead's wiring call (b), 2026-11-26)", () => {
  it("productionDependencies gives the engine store, built on the home's engines and logs folders, and the model server's serveEngines", async () => {
    const home = await mkdtemp(join(tmpdir(), 'asha-start-'));
    try {
      const logger = new RecordingLogger();
      const deps = productionDependencies(harnessPaths({ ASHA_HOME: home }), logger);
      const colima = present(built.colima[0], "ColimaRuntime's props");
      expect([deps.engineStore instanceof LocalEngineStore, typeof deps.serveEngines]).toEqual([true, 'function']);
      // serveEngines gives the model server its engines: a second call is the server's own refusal, so no no-op passes.
      const serving: EngineServing = {
        store: present(deps.engineStore, 'the engine store'),
        find: () => Promise.reject(new Error('unused')),
        launcher: deps.hostLauncher,
        env: { HOME: home, TMPDIR: home },
        dir: join(home, 'engines'),
      };
      present(deps.serveEngines, 'serveEngines')(serving);
      expect(() => {
        present(deps.serveEngines, 'serveEngines')(serving);
      }).toThrow(new Error('the model server was given its engines already'));
      expect(built.engineStores.at(-1)).toStrictEqual({
        enginesDir: join(home, 'engines'),
        logsDir: join(home, 'logs'),
        runner: colima.runner,
        logger,
        pid: process.pid,
        isAlive,
        uid: process.getuid?.(),
        platform: process.platform,
        arch: process.arch,
        parallelism: availableParallelism(),
        now: expect.any(Function) as unknown,
      });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("startDaemon gives the model server its engines once: the store, the definitions' engine files, the host launcher, HOME and TMPDIR, and the engines folder", async () => {
    const s = await setUp();
    try {
      await mkdir(s.home, { recursive: true, mode: 0o700 });
      await agreeToLicences(s.home, s.root);
      const given: EngineServing[] = [];
      const engineStore = { locate: () => Promise.reject(new Error('not located here')) } as unknown as EngineStore;
      // The tree's engines/, copied into the fixture root: the lookup must answer its engine by its id.
      await cp(fileURLToPath(new URL('../../engines', import.meta.url)), join(s.root, 'engines'), { recursive: true });
      const dependencies = {
        ...s.props.dependencies,
        engineStore,
        serveEngines: (serving: EngineServing) => {
          given.push(serving);
        },
      };
      const daemon = await startDaemon({ ...s.props, dependencies });
      try {
        await daemon.bootEnsured;
      } finally {
        await daemon.stop();
      }
      const serving = present(given[0], 'the engines given');
      expect([given.length, serving]).toStrictEqual([
        1,
        {
          store: engineStore,
          find: expect.any(Function) as unknown,
          launcher: s.props.dependencies.hostLauncher,
          env: { HOME: homedir(), TMPDIR: tmpdir() },
          dir: join(s.props.paths.home, 'engines'),
        },
      ]);
      // The supervisor ensures with the same store and lookup (R13): the store's ensure is called by the launch alone.
      expect(built.supervisorEngines.at(-1)).toStrictEqual({ store: engineStore, find: serving.find });
      // The tree's engine, whole, for its id (compose.ts serveEnginesOf's find).
      const engine = present((await new Definitions(s.root).engines()).get('llama-cpp-1.0.0'), 'the engine file');
      // R3: engines/ is read once, at the daemon's start: a file changed after the start, before any lookup, is not
      // read again — the lookup answers the engine the start parsed.
      await writeFile(join(s.root, 'engines', 'llama-cpp-1.0.0.json'), '{');
      expect([engine.id, await serving.find('llama-cpp-1.0.0')]).toStrictEqual(['llama-cpp-1.0.0', engine]);
      // An id the tree's engines/ does not hold is refused, naming it.
      await expect(serving.find('llama-cpp-0.0.0')).rejects.toThrow(
        new Error(`the engine llama-cpp-0.0.0 is not one of ${join(s.root, 'engines')}`),
      );
    } finally {
      await rm(s.home, { recursive: true, force: true });
    }
  });
});

describe('productionDependencies: the adapters `asha --server` is given', () => {
  it('colima, llama.cpp and Hugging Face, the real fetch, state filesystem and git-tree check; no model server running', async () => {
    const home = await mkdtemp(join(tmpdir(), 'asha-start-'));
    const logger = new RecordingLogger();
    const deps = productionDependencies(harnessPaths({ ASHA_HOME: home }), logger);
    expect({
      runtime: deps.runtime instanceof ColimaRuntime,
      modelServer: deps.modelServer instanceof LlamaCppServer,
      store: deps.store instanceof HuggingFaceModelStore,
      fetch: deps.fetch === globalThis.fetch,
      stateFs: deps.stateFs === nodeStateFs,
      insideGitTree: deps.insideGitTree === insideGitTree,
      commandRunner: deps.commandRunner instanceof ExecCommandRunner,
    }).toEqual({
      runtime: true,
      modelServer: true,
      store: true,
      fetch: true,
      stateFs: true,
      insideGitTree: true,
      commandRunner: true,
    });
    // The host servers' launcher passes on none of the daemon's environment (3d-modeler R7; R5-DESIGN-002).
    expect(deps.hostLauncher).toStrictEqual(new SpawnProcessLauncher({ inheritEnv: false }));
    // Nothing is served yet: no key made, and an idle unload, which reads the clock, has nothing to stop.
    expect([deps.modelServer.apiKeyMade(), await deps.modelServer.unloadIdle(0)]).toEqual([undefined, []]);
    // Building the adapters and the idle unload logged nothing.
    expect(logger.entries).toEqual([]);
  });

  it("builds each adapter with the home's paths and the production bounds: asha's own colima profile with the sizing record's sets, the shared profile for its sweep alone, llama.cpp's 120 s readiness and key file, Hugging Face's 60 s stall bound", async () => {
    const home = await mkdtemp(join(tmpdir(), 'asha-start-'));
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-27T03:07:00.000Z'));
    const paths = harnessPaths({ ASHA_HOME: home });
    const logger = new RecordingLogger();
    const deps = productionDependencies(paths, logger);

    const colima = present(built.colima[0], "ColimaRuntime's props");
    const llamaCpp = present(built.llamaCpp[0], "LlamaCppServer's props");
    const huggingFace = present(built.huggingFace[0], "HuggingFaceModelStore's props");
    expect([built.colima.length, built.llamaCpp.length, built.huggingFace.length]).toEqual([2, 1, 1]);
    // asha's own VM (docs/plans/archive/asha-vm.md R1), created from the sizing record's sets when it is missing (R8, R17).
    expect(colima).toStrictEqual({
      runner: expect.any(ExecCommandRunner) as unknown,
      launcher: new SpawnProcessLauncher(),
      interactive: new SpawnInteractiveLauncher(),
      logger,
      profile: 'asha',
      homeId: paths.homeId,
      clock: expect.any(Function) as unknown,
      machine: expect.any(Function) as unknown,
      sizeSets: VM_SIZE_SETS,
    });
    // The shared VM, for R11's one sweep: the same runner, launcher, home and machine, and no size sets, so it can
    // never create a VM; the dependencies hold it as the sweep's runtime and nothing else.
    const shared = present(built.colima[1], "the shared VM's ColimaRuntime props");
    expect(shared).toStrictEqual({
      runner: colima.runner,
      launcher: colima.launcher,
      interactive: new SpawnInteractiveLauncher(),
      logger,
      profile: 'default',
      homeId: paths.homeId,
      clock: expect.any(Function) as unknown,
      machine: colima.machine,
    });
    const sweep = present(deps.sharedVmSweep, 'the shared VM sweep');
    expect(sweep.runtime).not.toBe(deps.runtime);
    expect(sweep.runtime).toBeInstanceOf(ColimaRuntime);
    expect(Object.keys(sweep)).toEqual(['runtime']);
    // R16: the start compares the VM with the sizing record's sets for this machine.
    expect(deps.vmSizeRule).toStrictEqual({ machine: colima.machine, sets: VM_SIZE_SETS });
    // The machine a created VM is sized from (asha-vm R8): this host's memory in whole GiB, rounded down, and its CPUs.
    expect(colima.machine()).toEqual({ memoryGiB: Math.floor(totalmem() / 2 ** 30), cpus: cpus().length });
    // One helper for both (asha-vm R8): what `asha --create-vm` checks its ranges against is the very function the
    // runtime sizes a created VM from, in whole GiB.
    expect(deps.machine).toBe(colima.machine);
    expect(deps.machine()).toEqual({ memoryGiB: Math.floor(totalmem() / 2 ** 30), cpus: cpus().length });
    expect(llamaCpp).toStrictEqual({
      runner: colima.runner,
      launcher: colima.launcher,
      logger,
      fetch: globalThis.fetch,
      logDir: join(home, 'logs'),
      readyTimeoutMs: 120_000,
      keyFile: join(home, 'model-server.key'),
      writeKeyFile: writePrivateFile,
      orphans: realOrphanSweep,
      now: expect.any(Function) as unknown,
    });
    expect(huggingFace).toStrictEqual({
      modelsDir: join(home, 'models'),
      baseUrl: 'https://huggingface.co',
      fetch: globalThis.fetch,
      logger,
      stallTimeoutMs: 60_000,
      pid: process.pid,
      isAlive,
      // The free bytes of the models folder's volume, the clock and the rate file in the home (model-builds R15, R17).
      freeBytes: volumeFreeBytes,
      now: expect.any(Function) as unknown,
      rateFile: join(home, 'model-fetch-rate.json'),
    });
    // One runner and one launcher, shared; the launcher passes the daemon's environment on (inheritEnv: true).
    expect([llamaCpp.runner === colima.runner, llamaCpp.launcher === colima.launcher]).toEqual([true, true]);
    // Their clocks are the system's: the runtime's a Date, the model server's milliseconds, both at the faked now.
    expect([colima.clock(), llamaCpp.now()]).toEqual([new Date('2026-10-27T03:07:00.000Z'), 1_793_070_420_000]);
    // Building the adapters logged nothing.
    expect(logger.entries).toEqual([]);
  });

  it("reads the VM's report at each ask through the socket the runtime holds, `docker info` with DOCKER_HOST and no Docker context (asha-vm R9; A15), and the machine's memory from the host (R11)", async () => {
    const home = await mkdtemp(join(tmpdir(), 'asha-start-'));
    try {
      const logger = new RecordingLogger();
      const deps = productionDependencies(harnessPaths({ ASHA_HOME: home }), logger);
      // The runner the adapters share, answering as asha's running VM, whose mount table holds no host folder, and
      // which reports 9,347,000,000 bytes and 8 CPUs.
      const socket = 'unix:///Users/u/.colima/asha/docker.sock';
      const runner = present(built.colima[0], "ColimaRuntime's props").runner;
      const run = vi.spyOn(runner, 'run').mockImplementation((command, args) => {
        const line = [command, ...args].join(' ');
        if (line.startsWith('colima status')) {
          return Promise.resolve({
            code: 0,
            stdout: JSON.stringify({ runtime: 'docker', docker_socket: socket }),
            stderr: '',
          });
        }
        if (line.startsWith('docker info')) return Promise.resolve({ code: 0, stdout: '9347000000 8\n', stderr: '' });
        if (line.startsWith('colima ssh --profile asha -- sh -c'))
          return Promise.resolve({ code: 0, stdout: 'boot-1\n/dev/root / ext4 rw 0 0\n', stderr: '' });
        return Promise.resolve({ code: 0, stdout: '', stderr: '' });
      });

      // Before a readiness check has succeeded the runtime holds no socket: the read throws, and runs nothing.
      const early = (await deps.vmResources().catch((e: unknown) => e)) as Error;
      expect([early.constructor, early.message]).toEqual([
        DockerSocketUnknown,
        'ColimaRuntime used before ensureReady(); the docker socket is unknown',
      ]);
      expect(run.mock.calls).toEqual([]);

      await deps.runtime.ensureRunning();
      run.mockClear();
      // No read is kept here: a failed one kept would fail every later ask (the studio, 2026-11-05); the composition root
      // keeps the first that succeeds, after ensuring colima running (vmResourcesWhenRunning). 9,347,000,000 bytes is
      // 8.7 GiB, read as 8: what a pack environment's limits must fit.
      expect(await Promise.all([deps.vmResources(), deps.vmResources()])).toEqual([
        { memoryGiB: 8, cpus: 8 },
        { memoryGiB: 8, cpus: 8 },
      ]);
      const info = [
        'docker',
        ['info', '--format', '{{.MemTotal}} {{.NCPU}}'],
        { timeoutMs: 30_000, env: { DOCKER_HOST: socket } },
      ];
      expect(run.mock.calls).toEqual([info, info]);
      expect(run.mock.calls.filter(([, args]) => args.includes('--context'))).toEqual([]);
      expect(deps.hwMemsizeBytes()).toBe(totalmem());
      // The read logged nothing but the readiness check's own line.
      expect(logger.entries.map((e) => e.event)).toEqual(['colima.ready']);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("reads colima VMs' allocations at each ask from colima list --json, for the profile the runtime is built with (asha-vm R10)", async () => {
    const home = await mkdtemp(join(tmpdir(), 'asha-start-'));
    try {
      const deps = productionDependencies(harnessPaths({ ASHA_HOME: home }), new RecordingLogger());
      const colima = present(built.colima[0], "ColimaRuntime's props");
      const listing = [
        {
          name: colima.profile,
          status: 'Running',
          arch: 'aarch64',
          cpus: 4,
          memory: 9_663_676_416,
          disk: 107_374_182_400,
        },
        { name: 'other', status: 'Running', arch: 'aarch64', cpus: 2, memory: 8_589_934_592, disk: 21_474_836_480 },
      ]
        .map((vm) => JSON.stringify(vm))
        .join('\n');
      const run = vi.spyOn(colima.runner, 'run').mockResolvedValue({ code: 0, stdout: `${listing}\n`, stderr: '' });

      expect(await deps.vmAllocations()).toEqual({
        allocatedGiB: 9,
        otherVmsGiB: 8,
        sizes: { cpus: 4, memoryGiB: 9, diskGiB: 100 },
      });
      expect(run.mock.calls).toEqual([['colima', ['list', '--json'], { timeoutMs: 30_000 }]]);
      // The size rule is the sizing record's sets (asha-vm R16, R17).
      expect(deps.vmSizeRule?.sets).toBe(VM_SIZE_SETS);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

/** One line of `colima list --json`. */
const listedVm = (name: string, status: string, memory: number, cpus = 4, disk = 107_374_182_400): string =>
  `${JSON.stringify({ name, status, arch: 'aarch64', cpus, memory, disk, runtime: 'docker' })}\n`;
const LIST_CALL = { command: 'colima', args: ['list', '--json'], options: { timeoutMs: 30_000 } };

describe("colima VMs counted by allocation, from colima's listing (docs/plans/archive/asha-vm.md R10; A16)", () => {
  it("colima VMs: asha's at 9,663,676,416 bytes counts 9 and one other Running at 8,589,934,592 counts 8", async () => {
    const runner = new FakeRunner().on(
      'colima list',
      ok(
        listedVm('default', 'Running', 8_589_934_592) + listedVm('asha', 'Running', 9_663_676_416, 16, 322_122_547_200),
      ),
    );
    expect(await readVmAllocations(runner, 'asha')).toEqual({
      allocatedGiB: 9,
      otherVmsGiB: 8,
      sizes: { cpus: 16, memoryGiB: 9, diskGiB: 300 },
    });
    expect(runner.calls).toEqual([LIST_CALL]);
  });

  it('colima VMs: both figures are rounded up to a whole GiB, the others summed in bytes first', async () => {
    const half = 2 ** 29;
    const runner = new FakeRunner().on(
      'colima list',
      ok(
        listedVm('asha', 'Running', 8 * 2 ** 30 + 1) +
          listedVm('a', 'Running', half) +
          listedVm('b', 'Running', half) +
          listedVm('c', 'Running', 1),
      ),
    );
    const read = await readVmAllocations(runner, 'asha');
    // 8 GiB and a byte is 9; half and half and a byte is 2, not the 3 that rounding each up would give.
    expect([read.allocatedGiB, read.otherVmsGiB]).toEqual([9, 2]);
  });

  it.each([['Stopped'], ['Broken']])('colima VMs: another profile that is %s adds nothing', async (status) => {
    const runner = new FakeRunner().on(
      'colima list',
      ok(listedVm('asha', 'Running', 9_663_676_416) + listedVm('default', status, 68_719_476_736)),
    );
    expect((await readVmAllocations(runner, 'asha')).otherVmsGiB).toBe(0);
  });

  it.each([
    ['exits non-zero', fail(1, 'boom'), 'colima list --json failed:\n\nboom'],
    [
      'does not name the profile',
      ok(listedVm('default', 'Running', 1)),
      'colima list --json does not list the profile asha',
    ],
    [
      'holds a line that does not read',
      ok('{"name":"asha"}\n'),
      'colima list --json printed a line that is not an object with a name and a status: {"name":"asha"}',
    ],
  ])('colima VMs: a listing that %s fails naming colima list --json', async (_, listing, message) => {
    const error = (await readVmAllocations(new FakeRunner().on('colima list', listing), 'asha').catch(
      (e: unknown) => e,
    )) as Error;
    expect([error.constructor, error.message]).toEqual([ContainerRuntimeError, message]);
  });

  /** freshVmAllocations over a runtime and a read that count their calls, on a clock the test moves. */
  function fresh(answers: (() => Promise<VmAllocations>)[]) {
    const calls: string[] = [];
    let now = 1_000_000;
    const ask = freshVmAllocations(
      {
        ensureRunning: () => {
          calls.push('ensureRunning');
          return Promise.resolve('ready' as const);
        },
      },
      () => {
        calls.push('read');
        return present(answers.shift(), 'the next listing')();
      },
      () => now,
    );
    return { calls, ask, at: (ms: number) => (now = 1_000_000 + ms) };
  }
  const A = fakeVmAllocations(9, 4);
  const B = fakeVmAllocations(9, 4, 8);

  it('colima VMs: an evaluation 59,999 ms and one 60,000 ms after the last listing read none, and one at 60,001 reads one', async () => {
    const t = fresh([() => Promise.resolve(A), () => Promise.resolve(B)]);
    expect(await t.ask()).toBe(A);
    t.at(59_999);
    expect(await t.ask()).toBe(A);
    t.at(60_000);
    expect(await t.ask()).toBe(A);
    expect(t.calls).toEqual(['ensureRunning', 'read']);
    t.at(60_001);
    // The shared VM was started meanwhile: the count changes.
    expect(await t.ask()).toBe(B);
    expect(t.calls).toEqual(['ensureRunning', 'read', 'ensureRunning', 'read']);
    // The age is from the last listing, not the first.
    t.at(120_001);
    expect(await t.ask()).toBe(B);
    expect(t.calls).toHaveLength(4);
  });

  it('colima VMs: asks at once share one read, the runtime ensured running before it; a read that fails is not kept', async () => {
    const down = new Error('colima list --json failed');
    const t = fresh([() => Promise.reject(down), () => Promise.resolve(A)]);
    const [first, second] = await Promise.allSettled([t.ask(), t.ask()]);
    expect([first, second]).toEqual([
      { status: 'rejected', reason: down },
      { status: 'rejected', reason: down },
    ]);
    expect(t.calls).toEqual(['ensureRunning', 'read']);
    expect(await t.ask()).toBe(A);
    expect(t.calls).toEqual(['ensureRunning', 'read', 'ensureRunning', 'read']);
  });
});

describe("the shared VM's one sweep of a home's leftovers, settled once (docs/plans/archive/asha-vm.md R11; A17)", () => {
  const AT = new Date('2026-11-26T18:00:00.000Z');
  /**
   * A root of the CLI's own for cliContext, which reads its package.json and fingerprints its dist/: never this
   * checkout's, whose dist/ a fresh worktree lacks and a build beside the suite empties (a gate failed so, 2026-11-26:
   * ENOENT scandir '<worktree>/dist').
   */
  async function builtRoot(parent: string): Promise<string> {
    const root = join(parent, 'asha');
    await mkdir(join(root, 'dist', 'src'), { recursive: true });
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'asha', version: '0.0.0' }));
    await writeFile(join(root, 'dist', 'src', 'main.js'), 'export {};\n');
    return root;
  }
  /** Adapters no case here may call. */
  const unexpectedSpawn: CliAdapters['spawn'] = () => {
    throw new Error('spawn called by a case that spawns nothing');
  };
  const unexpectedExecFile: CliAdapters['execFile'] = () => {
    throw new Error('execFile called by a case that runs nothing');
  };
  /** A spawn that starts nothing: the CLI's auto-start's serverSpawner, short of a daemon's process. */
  const fakeSpawn: CliAdapters['spawn'] = () => {
    const child = Object.assign(new EventEmitter(), { pid: 4242, unref: () => undefined, kill: () => true });
    setImmediate(() => child.emit('spawn'));
    return child;
  };
  const RECLAIMED = 'asha-isolation: reclaimed rules=2 containers=1 network=1 volumes=3 networks=0\n';
  const RUNNING = JSON.stringify({ runtime: 'docker', docker_socket: 'unix:///Users/u/.colima/default/docker.sock' });
  /** The three lines of one sweep in a running shared VM. */
  const SWEPT = [
    'colima list --json',
    'colima status --profile default --json',
    'colima ssh --profile default -- sudo sh -s',
  ];

  /** colima's shared VM listed `Running`, its status answering and the home's reclaim answering with its counts. */
  const runningDefault = (): FakeRunner =>
    new FakeRunner()
      .on('colima list', ok(listedVm('default', 'Running', 8 * 2 ** 30) + listedVm('asha', 'Running', 9 * 2 ** 30)))
      .on('colima status', ok(RUNNING))
      .on('colima ssh', ok(RECLAIMED));

  /** A real runtime of the shared VM for the home `homeId`, on `runner`. */
  const sharedVmOn = (runner: FakeRunner, logger: RecordingLogger, homeId: string): ColimaRuntime =>
    new ColimaRuntime({
      runner,
      launcher: new FakeLauncher(),
      interactive: new FakeInteractive(),
      logger,
      profile: 'default',
      homeId,
      clock: () => AT,
      machine: () => ({ memoryGiB: 64, cpus: 8 }),
    });

  /** A daemon start over the fakes with the shared VM's sweep on `runner`: started, its boot settled, then stopped. */
  async function startAndStop(s: Awaited<ReturnType<typeof setUp>>, runner: FakeRunner): Promise<void> {
    const sharedVm = sharedVmOn(runner, s.logger, s.paths.homeId);
    const daemon = await startDaemon({
      ...s.props,
      dependencies: { ...s.props.dependencies, sharedVmSweep: { runtime: sharedVm } },
    });
    try {
      await daemon.bootEnsured;
    } finally {
      await daemon.stop();
    }
  }

  /** The start props over the fakes for a home at a path nothing has made yet. */
  async function unmadeHome() {
    const parent = await mkdtemp(join(tmpdir(), 'asha-shared-vm-'));
    const s = await setUp({ home: join(parent, 'home') });
    await expect(stat(s.home)).rejects.toMatchObject({ code: 'ENOENT' });
    return { s, parent };
  }

  /** The home's vm-moved.json, parsed; its keys in their order. */
  async function markerOf(home: string): Promise<{ readonly moved: Record<string, unknown>; readonly keys: string[] }> {
    const moved = JSON.parse(await readFile(join(home, 'vm-moved.json'), 'utf8')) as Record<string, unknown>;
    return { moved, keys: Object.keys(moved) };
  }

  /**
   * A home from before step 7 (R11's evidence of a run in the shared VM): no vm-moved.json, and `staging/`, which
   * every daemon's start has made, before it touched colima, since the first slice. `logged` files in its logs.
   */
  async function oldHome(runner: FakeRunner, logged: readonly string[] = []) {
    const home = await mkdtemp(join(tmpdir(), 'asha-shared-vm-'));
    const paths = harnessPaths({ ASHA_HOME: home });
    await mkdir(paths.stagingDir, { recursive: true });
    for (const file of logged) {
      await mkdir(dirname(join(paths.logsDir, file)), { recursive: true });
      await writeFile(join(paths.logsDir, file), 'a line\n');
    }
    const logger = new RecordingLogger();
    const sharedVm = sharedVmOn(runner, logger, paths.homeId);
    const settle = () => settleSharedVm({ paths, sharedVm, logger, now: () => AT });
    const marker = join(home, 'vm-moved.json');
    return { home, paths, logger, settle, marker };
  }
  /** No call removes an image or starts a VM: matches " rmi x" and "docker image rm x"; rejects "docker images". */
  const IMAGE_REMOVAL = / rmi\b|image rm/;
  const neverImages = (runner: FakeRunner): void => {
    expect(runner.lines().filter((line) => IMAGE_REMOVAL.test(line) || line.includes('colima start'))).toEqual([]);
  };

  it('never stops: the check every test of this file ends with finds each forbidden call, and passes the calls asha makes (asha-vm R4; A6)', () => {
    const swept = reclaimScript('abcd1234');
    const calls: RanCommand[] = [
      ['colima', ['stop', '--profile', 'asha']],
      ['colima', ['restart', '--profile', 'asha']],
      ['colima', ['delete', '--profile', 'asha', '--force']],
      ['colima', ['start', '--profile', 'default']],
      ['colima', ['ssh', '--profile', 'default', '--', 'uname', '-m']],
      ['colima', ['ssh', '--profile', 'default', '--', 'sudo', 'sh', '-s'], { stdin: 'iptables -A x' }],
      ['colima', ['status', '--profile', 'pico-v3-eval', '--json']],
      ['docker', ['--context', 'colima', 'ps']],
      ['docker', ['--context', 'colima-default', 'image', 'ls']],
      // Each other spelling colima and docker accept (tests/helpers/r4-calls.ts): a colima command naming no profile
      // acts on `default`, and a profile is `-p x`, `-px`, `-p=x`, `--profile=x`, positional or COLIMA_PROFILE.
      ['colima', ['version']],
      ['colima', ['status', '--json']],
      ['colima', ['status', '-p', 'default', '--json']],
      ['colima', ['status', '-pdefault', '--json']],
      ['colima', ['status', '-p=default', '--json']],
      ['colima', ['status', '--profile=default', '--json']],
      ['colima', ['status', 'default', '--json']],
      ['colima', ['--very-verbose', 'start', '--cpus', '4', 'default']],
      ['colima', ['status', '--json'], { env: { COLIMA_PROFILE: 'default' } }],
      ['colima', ['status', '--profile', 'asha', '--json'], { env: { COLIMA_PROFILE: 'default' } }],
      ['colima', ['status', '--profile', 'asha', '-p', 'default']],
      ['colima', ['--profile', 'asha', 'stop']],
      ['colima', ['-vp', 'asha', 'delete', '--force']],
      ['colima', ['list', '--json', '--profile', 'default']],
      ['colima', ['ssh', '--profile=default', '--', 'sudo', 'sh', '-s'], { stdin: swept }],
      // docker reaches a daemon by DOCKER_HOST, DOCKER_CONTEXT, -H/--host or -c/--context; naming none, the current
      // context's; a socket other than asha's VM's, default's or the legacy one colima links at ~/.colima.
      ['docker', ['ps']],
      ['docker', ['ps'], { env: { DOCKER_HOST: 'unix:///Users/u/.colima/default/docker.sock' } }],
      ['docker', ['ps'], { env: { DOCKER_HOST: 'unix:///Users/u/.colima/docker.sock' } }],
      ['docker', ['ps'], { env: { DOCKER_CONTEXT: 'colima' } }],
      ['docker', ['-H', 'unix:///Users/u/.colima/default/docker.sock', 'ps']],
      ['docker', ['--host=unix:///Users/u/.colima/default/docker.sock', 'ps']],
      ['docker', ['-ccolima', 'ps']],
      ['docker', ['--context=colima', 'ps']],
      [
        'docker',
        ['--context', 'colima-asha', 'ps'],
        { env: { DOCKER_HOST: 'unix:///Users/u/.colima/default/docker.sock' } },
      ],
      // What asha runs: its own VM, the listing, the sweep's two commands, docker through the socket or its context.
      ['colima', ['status', '--profile', 'asha', '--json']],
      ['colima', ['status', '-p', 'asha', '--json']],
      ['colima', ['start', '--profile', 'asha', '--mount', 'none', '--activate=false', '--ssh-config=false']],
      ['colima', ['list', '--json']],
      ['colima', ['version', '--profile', 'asha']],
      ['colima', ['ssh', '--profile', 'asha', '--', 'colima', 'status', '--profile', 'default']],
      ['colima', ['status', '--profile', 'default', '--json']],
      ['colima', ['ssh', '--profile', 'default', '--', 'sudo', 'sh', '-s'], { stdin: swept }],
      ['docker', ['info', '--format', '{{.MemTotal}} {{.NCPU}}'], { env: { DOCKER_HOST: ASHA_SOCKET } }],
      ['docker', ['run', '-c', '512', 'x'], { env: { DOCKER_HOST: ASHA_SOCKET } }],
      ['docker', ['--context', 'colima-asha', 'image', 'inspect', 'x']],
      ['docker', ['--version']],
      ['llama-server', ['--profile', 'default']],
    ];
    expect(swept).toContain(RECLAIM_SUMMARY);
    expect(r4Breaches(calls)).toEqual([
      'colima stop --profile asha',
      'colima restart --profile asha',
      'colima delete --profile asha --force',
      'colima start --profile default',
      'colima ssh --profile default -- uname -m',
      'colima ssh --profile default -- sudo sh -s',
      'colima status --profile pico-v3-eval --json',
      'docker --context colima ps',
      'docker --context colima-default image ls',
      'colima version',
      'colima status --json',
      'colima status -p default --json',
      'colima status -pdefault --json',
      'colima status -p=default --json',
      'colima status --profile=default --json',
      'colima status default --json',
      'colima --very-verbose start --cpus 4 default',
      'colima status --json',
      'colima status --profile asha --json',
      'colima status --profile asha -p default',
      'colima --profile asha stop',
      'colima -vp asha delete --force',
      'colima list --json --profile default',
      'colima ssh --profile=default -- sudo sh -s',
      'docker ps',
      'docker ps',
      'docker ps',
      'docker ps',
      'docker -H unix:///Users/u/.colima/default/docker.sock ps',
      'docker --host=unix:///Users/u/.colima/default/docker.sock ps',
      'docker -ccolima ps',
      'docker --context=colima ps',
      'docker --context colima-asha ps',
    ]);
  });

  it("never stops: the composed runtime's create and mount read, and an old home's daemon starts with its sweep, run none of them (asha-vm R4; A6)", async () => {
    // The composition root's runtime of asha's VM, finding no VM: the listing, the create, the status and the table.
    const home = await mkdtemp(join(tmpdir(), 'asha-start-'));
    const runner = runningDefault();
    const s = await setUp();
    // A host roomy enough for the base set, whatever this one is: the create below is sized from it.
    hostSizes.machine = { memoryGiB: 64, cpus: 8 };
    try {
      const deps = productionDependencies(harnessPaths({ ASHA_HOME: home }), new RecordingLogger());
      const composed = present(built.colima[0], "ColimaRuntime's props").runner;
      let statuses = 0;
      vi.spyOn(composed, 'run').mockImplementation((command, args) => {
        const line = [command, ...args].join(' ');
        if (line.startsWith('colima status') && statuses++ === 0)
          return Promise.resolve({ code: 1, stdout: '', stderr: 'colima [profile=asha] is not running' });
        if (line.startsWith('colima status'))
          return Promise.resolve({ code: 0, stdout: RUNNING.replace('default', 'asha'), stderr: '' });
        if (line.startsWith('colima ssh --profile asha -- sh -c'))
          return Promise.resolve({ code: 0, stdout: 'boot-1\n/dev/root / ext4 rw 0 0\n', stderr: '' });
        return Promise.resolve({ code: 0, stdout: '', stderr: '' });
      });
      expect(await deps.runtime.ensureRunning()).toBe('started');

      // An old home, swept once through startDaemon, then started again: the sweep's three lines, and nothing more.
      await mkdir(s.paths.stagingDir, { recursive: true });
      await agreeToLicences(s.home, s.root);
      await startAndStop(s, runner);
      await startAndStop(s, runner);

      const ran = ranThisTest();
      expect(r4Breaches(ran)).toEqual([]);
      // And they did run colima, listed runner by runner (not in time): the sweep's FakeRunner, the shared VM's three
      // lines once; then the composed runner, the create in asha's VM, each command once.
      expect(
        ran.map(([command, args]) => [command, ...args].join(' ')).filter((line) => line.startsWith('colima ')),
      ).toEqual([
        ...SWEPT,
        'colima version --profile asha',
        'colima status --profile asha --json',
        'colima list --json',
        'colima start --profile asha --cpus 4 --memory 9 --disk 100 --runtime docker --vm-type vz --mount-type virtiofs --mount none --vz-rosetta=false --activate=false --ssh-config=false',
        'colima status --profile asha --json',
        'colima ssh --profile asha -- sh -c cat /proc/sys/kernel/random/boot_id; cat /proc/mounts',
      ]);
      // The sweep's ssh was given this home's reclaim script, by its summary line and its home's network name.
      const stdin = String(runner.calls[2]?.options.stdin);
      expect([stdin.includes(RECLAIM_SUMMARY), stdin.includes(`asha-${s.paths.homeId}`)]).toEqual([true, true]);
    } finally {
      hostSizes.machine = undefined;
      await rm(home, { recursive: true, force: true });
      await rm(s.home, { recursive: true, force: true });
    }
  });

  it('shared VM: ensureHome marks the home it makes new — vm-moved.json, profile null, mode 0600 — and an existing home with no marker and no staging/ too; one with staging/ or a marker is left as it is', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'asha-shared-vm-'));
    try {
      const marker = (paths: HarnessPaths) => join(paths.home, 'vm-moved.json');
      // Made here, with its parents: marked at once.
      const made = harnessPaths({ ASHA_HOME: join(dir, 'a', 'made') });
      await ensureHome(made, () => AT);
      expect(JSON.parse(await readFile(marker(made), 'utf8'))).toStrictEqual({ profile: null, at: AT.toISOString() });
      expect((await stat(marker(made))).mode & 0o777).toBe(0o600);
      // Marked once: the next call changes nothing.
      await ensureHome(made, () => new Date(0));
      expect(JSON.parse(await readFile(marker(made), 'utf8'))).toStrictEqual({ profile: null, at: AT.toISOString() });
      // An existing home with no marker and no staging/ — logs of any age in it — is new: no run ever reached colima.
      const bare = harnessPaths({ ASHA_HOME: join(dir, 'bare') });
      await mkdir(join(bare.logsDir, 'agents'), { recursive: true });
      await writeFile(bare.serverLog, 'a line\n');
      await writeFile(join(bare.logsDir, 'daemon.jsonl'), 'a line\n');
      await ensureHome(bare, () => AT);
      expect(JSON.parse(await readFile(marker(bare), 'utf8'))).toStrictEqual({ profile: null, at: AT.toISOString() });
      // A home with staging/ and no marker carries the evidence: left unmarked, for the daemon's sweep.
      const old = harnessPaths({ ASHA_HOME: join(dir, 'old') });
      await mkdir(old.stagingDir, { recursive: true });
      await ensureHome(old, () => AT);
      await expect(stat(marker(old))).rejects.toMatchObject({ code: 'ENOENT' });
      // A marker already there, of a sweep, is never rewritten.
      const swept = harnessPaths({ ASHA_HOME: join(dir, 'swept') });
      await mkdir(swept.home);
      const sweptMarker = `${JSON.stringify({ profile: 'default', at: AT.toISOString(), rules: 0, containers: 0, volumes: 0 })}\n`;
      await writeFile(marker(swept), sweptMarker);
      await ensureHome(swept, () => new Date(0));
      expect(await readFile(marker(swept), 'utf8')).toBe(sweptMarker);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("shared VM: a new home whose first start fails after its logs are written and before the sweep, then a second start — nothing runs in default (the delta review's R2-DESIGN-001)", async () => {
    const runner = runningDefault();
    const { s, parent } = await unmadeHome();
    try {
      // The CLI's auto-start: serverSpawner makes the home, logs/ and logs/server.log before the spawn; the ensure's
      // log beside it.
      expect(await serverSpawner(fakeSpawn, process.execPath, 'main.js')(s.paths, { ASHA_HOME: s.home })).toBe(4242);
      await writeFile(join(s.paths.logsDir, 'daemon.jsonl'), '{"event":"module.installed"}\n');
      await agreeToLicences(s.home, s.root);
      // The first start fails before the sweep: a portal file missing. No marker of a sweep is written.
      const broken = await portalStub();
      await rm(join(broken.staticDir, 'index.html'));
      await expect(
        startDaemon({
          ...s.props,
          portal: broken,
          dependencies: {
            ...s.props.dependencies,
            sharedVmSweep: { runtime: sharedVmOn(runner, s.logger, s.paths.homeId) },
          },
        }),
      ).rejects.toBeInstanceOf(PortalFileMissing);
      expect((await readdir(s.paths.logsDir)).sort(byCodeUnit)).toEqual(['agents', 'daemon.jsonl', 'server.log']);
      // The user fixes it and starts again.
      await startAndStop(s, runner);
      expect(runner.calls).toEqual([]);
      const { moved, keys } = await markerOf(s.home);
      expect([keys, moved['profile']]).toEqual([['profile', 'at'], null]);
      expect(s.logger.entries.map((e) => e.event).filter((e) => e.startsWith('vm.shared'))).toEqual([]);
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  it('shared VM: a home an offline command made (--set-tenant, its log in logs/daemon.jsonl), then a daemon start — nothing runs in default', async () => {
    const runner = runningDefault();
    const { s, parent } = await unmadeHome();
    try {
      const ctx = cliContext(
        {
          env: { ASHA_HOME: s.home },
          stdout: { write: () => true, isTTY: false },
          stderr: { write: () => true, isTTY: false },
          stdin: process.stdin,
          execPath: process.execPath,
          pid: process.pid,
          kill: () => undefined,
          once: () => undefined,
          on: () => undefined,
          off: () => undefined,
          cwd: () => s.root,
          getActiveResourcesInfo: () => [],
          exit: () => undefined,
        },
        { self: 'main.js', root: await builtRoot(parent) },
        { spawn: unexpectedSpawn, execFile: unexpectedExecFile, isatty: () => false },
      );
      expect(await runCli(['--set-tenant', 'name=other', 'path=/bin/sh', 'claimGiB=1'], ctx)).toBe(EXIT.ok);
      ctx.createLogger(s.paths).info('tenant.set', { name: 'other' });
      await agreeToLicences(s.home, s.root);
      await startAndStop(s, runner);
      expect(runner.calls).toEqual([]);
      const { moved, keys } = await markerOf(s.home);
      expect([keys, moved['profile']]).toEqual([['profile', 'at'], null]);
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  it("shared VM: a crash between making the home and writing its marker, then the CLI's auto-start's logs and a start — nothing runs in default", async () => {
    const runner = runningDefault();
    const { s, parent } = await unmadeHome();
    try {
      // The process that made the home died before the marker: a bare 0700 home.
      await mkdir(s.home, { mode: 0o700 });
      // Later, the CLI's auto-start makes logs/server.log before the daemon's process.
      expect(await serverSpawner(fakeSpawn, process.execPath, 'main.js')(s.paths, { ASHA_HOME: s.home })).toBe(4242);
      await agreeToLicences(s.home, s.root);
      await startAndStop(s, runner);
      expect(runner.calls).toEqual([]);
      const { moved, keys } = await markerOf(s.home);
      expect([keys, moved['profile']]).toEqual([['profile', 'at'], null]);
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  it("shared VM: asha --server run by hand with its output redirected into a logs/ made by hand — nothing runs in default (the delta review's R2-LOW-001)", async () => {
    const runner = runningDefault();
    const { s, parent } = await unmadeHome();
    try {
      // `mkdir -p "$ASHA_HOME/logs"; ./asha --server >> "$ASHA_HOME/logs/server.log"`: the shell makes both first.
      await mkdir(s.paths.logsDir, { recursive: true, mode: 0o700 });
      await writeFile(s.paths.serverLog, '');
      await agreeToLicences(s.home, s.root);
      await startAndStop(s, runner);
      expect(runner.calls).toEqual([]);
      expect((await markerOf(s.home)).moved['profile']).toBeNull();
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  it.skipIf(skipOffMacOS('apfsBirthtime'))(
    "shared VM: a new home whose log files' times read years old — a clock stepped back — is still new (the delta review's R2-LOW-003)",
    async () => {
      const runner = runningDefault();
      const { s, parent } = await unmadeHome();
      try {
        expect(await serverSpawner(fakeSpawn, process.execPath, 'main.js')(s.paths, { ASHA_HOME: s.home })).toBe(4242);
        const stepped = new Date('2020-01-01T00:00:00.000Z');
        await utimes(s.paths.serverLog, stepped, stepped);
        expect((await stat(s.paths.serverLog)).birthtimeMs).toBe(stepped.getTime());
        await agreeToLicences(s.home, s.root);
        await startAndStop(s, runner);
        expect(runner.calls).toEqual([]);
        expect((await markerOf(s.home)).moved['profile']).toBeNull();
      } finally {
        await rm(parent, { recursive: true, force: true });
      }
    },
  );

  it.each([
    ['no logs — the user removed them (the delta review R2-LOW-004)', []],
    ['its logs', ['server.log', 'daemon.jsonl', 'agents/worker.log']],
  ] as const)(
    'shared VM: an old home — staging/, no marker — with %s is swept once through startDaemon: the three lines, vm.shared_reclaimed, the marker profile default; the next start runs nothing',
    async (_, logged) => {
      const runner = runningDefault();
      const s = await setUp();
      try {
        await mkdir(s.paths.stagingDir, { recursive: true });
        for (const file of logged) {
          await mkdir(dirname(join(s.paths.logsDir, file)), { recursive: true });
          await writeFile(join(s.paths.logsDir, file), 'an earlier start\n');
        }
        await agreeToLicences(s.home, s.root);
        await startAndStop(s, runner);
        expect(runner.lines()).toEqual(SWEPT);
        const counts = { rules: 2, containers: 1, network: true, volumes: 3, networks: 0 };
        expect(s.logger.entries.filter((e) => e.event === 'vm.shared_reclaimed')).toEqual([
          { level: 'info', event: 'vm.shared_reclaimed', fields: { homeId: s.paths.homeId, ...counts } },
        ]);
        const { moved, keys } = await markerOf(s.home);
        expect([keys, moved['profile']]).toEqual([['profile', 'at', 'rules', 'containers', 'volumes'], 'default']);
        await startAndStop(s, runner);
        expect(runner.calls).toHaveLength(3);
        neverImages(runner);
      } finally {
        await rm(s.home, { recursive: true, force: true });
      }
    },
  );

  it('shared VM: an old home with default Running gets one reclaim with --profile default, vm.shared_reclaimed with the five counts and a marker of exactly profile, at, rules, containers, volumes; the next start runs no command', async () => {
    const runner = runningDefault();
    const t = await oldHome(runner, ['server.log']);
    try {
      await t.settle();
      expect(runner.lines()).toEqual(SWEPT);
      const counts = { rules: 2, containers: 1, network: true, volumes: 3, networks: 0 };
      expect(t.logger.entries).toEqual([
        { level: 'info', event: 'isolation.reclaimed', fields: { homeId: t.paths.homeId, ...counts } },
        { level: 'info', event: 'vm.shared_reclaimed', fields: { homeId: t.paths.homeId, ...counts } },
      ]);
      const moved = JSON.parse(await readFile(t.marker, 'utf8')) as Record<string, unknown>;
      expect(Object.keys(moved)).toEqual(['profile', 'at', 'rules', 'containers', 'volumes']);
      expect(moved).toStrictEqual({ profile: 'default', at: AT.toISOString(), rules: 2, containers: 1, volumes: 3 });
      expect((await stat(t.marker)).mode & 0o777).toBe(0o600);
      // The next start: the marker is there, so nothing names the shared VM again.
      await t.settle();
      expect(runner.calls).toHaveLength(3);
      neverImages(runner);
    } finally {
      await rm(t.home, { recursive: true, force: true });
    }
  });

  it.each([
    ['Stopped', listedVm('default', 'Stopped', 8 * 2 ** 30)],
    ['absent', listedVm('asha', 'Running', 9 * 2 ** 30)],
  ])(
    'shared VM: default %s — only the listing is read, nothing is written and no colima start is run; the next start lists again',
    async (_, listing) => {
      const runner = new FakeRunner().on('colima list', ok(listing));
      const t = await oldHome(runner, ['agents/worker.log']);
      try {
        await t.settle();
        await t.settle();
        expect(runner.lines()).toEqual(['colima list --json', 'colima list --json']);
        await expect(stat(t.marker)).rejects.toMatchObject({ code: 'ENOENT' });
        expect(t.logger.entries).toEqual([]);
        neverImages(runner);
      } finally {
        await rm(t.home, { recursive: true, force: true });
      }
    },
  );

  it('shared VM: a reclaim that fails is logged vm.shared_reclaim_failed at error, writes nothing, and the settle resolves', async () => {
    const runner = new FakeRunner()
      .on('colima list', ok(listedVm('default', 'Running', 8 * 2 ** 30)))
      .on('colima status', ok(RUNNING))
      .on('colima ssh', fail(1, 'ssh: the VM did not answer'));
    const t = await oldHome(runner);
    try {
      await expect(t.settle()).resolves.toBeUndefined();
      const failed = t.logger.entries.filter((e) => e.level === 'error');
      expect(failed.map((e) => [e.event, e.fields['homeId']])).toEqual([['vm.shared_reclaim_failed', t.paths.homeId]]);
      expect((failed[0]?.fields['error'] as Error).message).toContain('the VM did not answer');
      await expect(stat(t.marker)).rejects.toMatchObject({ code: 'ENOENT' });
      neverImages(runner);
    } finally {
      await rm(t.home, { recursive: true, force: true });
    }
  });

  it("shared VM: default listed Running but its status then fails — vm.shared_reclaim_failed, no marker, no ssh, and the next start tries again (the short review's R1-DESIGN-002)", async () => {
    const runner = new FakeRunner()
      .on('colima list', ok(listedVm('default', 'Running', 8 * 2 ** 30)))
      .on('colima status', fail(1, 'FATA[0000] user: unknown userid 501'));
    const t = await oldHome(runner);
    try {
      await expect(t.settle()).resolves.toBeUndefined();
      await t.settle();
      expect(runner.lines()).toEqual([
        'colima list --json',
        'colima status --profile default --json',
        'colima list --json',
        'colima status --profile default --json',
      ]);
      expect(t.logger.entries.map((e) => [e.level, e.event, e.fields['homeId']])).toEqual([
        ['error', 'vm.shared_reclaim_failed', t.paths.homeId],
        ['error', 'vm.shared_reclaim_failed', t.paths.homeId],
      ]);
      expect((t.logger.entries[0]?.fields['error'] as Error).message).toContain('unknown userid 501');
      await expect(stat(t.marker)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await rm(t.home, { recursive: true, force: true });
    }
  });

  it('shared VM: a marker that cannot be written rejects with its error, so the start fails loudly, never unsettled', async () => {
    const runner = runningDefault();
    const t = await oldHome(runner);
    try {
      await chmod(t.home, 0o500);
      await expect(t.settle()).rejects.toMatchObject({ code: 'EACCES' });
      expect(runner.lines()).toEqual(SWEPT);
    } finally {
      await chmod(t.home, 0o700);
      await rm(t.home, { recursive: true, force: true });
    }
  });

  it('shared VM: startDaemon settles the home after its own reclaim, and a sweep that fails does not fail the start', async () => {
    const runner = new FakeRunner()
      .on('colima list', ok(listedVm('default', 'Running', 8 * 2 ** 30)))
      .on('colima status', ok(RUNNING))
      .on('colima ssh', fail(1, 'ssh: the VM did not answer'));
    // One order log of the home's own reclaim (FakeRuntime's) and the sweep's colima lines (the runner's), so the test
    // sees which came first (the short review's R1-SEM-001).
    const runtime = new FakeRuntime('127.0.0.1');
    const order: string[] = [];
    let merged = 0;
    const mergeLines = (): void => {
      order.push(...runner.lines().slice(merged));
      merged = runner.calls.length;
    };
    const ownReclaim = runtime.reclaim.bind(runtime);
    runtime.reclaim = () => {
      mergeLines();
      order.push('runtime.reclaim');
      return ownReclaim();
    };
    const s = await setUp({ runtime });
    try {
      await mkdir(s.paths.stagingDir, { recursive: true });
      await agreeToLicences(s.home, s.root);
      await startAndStop(s, runner);
      mergeLines();
      // The start's reclaim of the home's own, then the sweep's three lines, then the stop's reclaim.
      expect(order).toEqual(['runtime.reclaim', ...SWEPT, 'runtime.reclaim']);
      const events = s.logger.entries.map((e) => e.event);
      expect(events.indexOf('vm.shared_reclaim_failed')).toBeGreaterThan(-1);
      expect(events.indexOf('daemon.started')).toBeGreaterThan(events.indexOf('vm.shared_reclaim_failed'));
      expect(runner.lines()).toEqual(SWEPT);
      await expect(stat(join(s.home, 'vm-moved.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await rm(s.home, { recursive: true, force: true });
    }
  });

  /** A start of an old home with `sweep` as the shared VM's runtime; what it rejected with. */
  async function failedStart(
    s: Awaited<ReturnType<typeof setUp>>,
    sweep: Pick<ColimaRuntime, 'reclaimIfRunning'>,
  ): Promise<unknown> {
    try {
      await startDaemon({ ...s.props, dependencies: { ...s.props.dependencies, sharedVmSweep: { runtime: sweep } } });
    } catch (error) {
      return error;
    }
    throw new Error('the start resolved');
  }

  it("shared VM: a marker that cannot be read (its stat fails with anything but ENOENT) fails startDaemon with daemon.start_failed naming vm-moved.json, daemon.lock released and no sweep run (the short review's R1-SEM-002)", async () => {
    const runner = new FakeRunner();
    const s = await setUp();
    try {
      await mkdir(s.paths.stagingDir, { recursive: true });
      await agreeToLicences(s.home, s.root);
      const marker = join(s.home, 'vm-moved.json');
      // A link to itself: its stat fails ELOOP, which is no "not yet written".
      await symlink('vm-moved.json', marker);
      const failure = await failedStart(s, sharedVmOn(runner, s.logger, s.paths.homeId));
      expect(failure).toMatchObject({ code: 'ELOOP' });
      expect(s.logger.entries).toEqual([
        { level: 'error', event: 'daemon.start_failed', fields: { path: marker, error: failure } },
      ]);
      expect([await exists(s.paths.daemonLock), await exists(s.paths.daemonFile), runner.calls]).toEqual([
        false,
        false,
        [],
      ]);
      expect(s.runtime.calls).toEqual(['reclaim']);
    } finally {
      await rm(s.home, { recursive: true, force: true });
    }
  });

  it("shared VM: a marker that cannot be written fails startDaemon with daemon.start_failed naming vm-moved.json, after vm.shared_reclaimed, daemon.lock released (the short review's R1-SEM-002)", async () => {
    const s = await setUp();
    const marker = join(s.home, 'vm-moved.json');
    const counts = { rules: 2, containers: 1, network: true, volumes: 3, networks: 0 };
    const sweep: Pick<ColimaRuntime, 'reclaimIfRunning'> = {
      // The reclaim answers, and a folder that is not empty now holds the marker's path, so its rename fails.
      reclaimIfRunning: async () => {
        await mkdir(join(marker, 'held'), { recursive: true });
        return counts;
      },
    };
    try {
      await mkdir(s.paths.stagingDir, { recursive: true });
      await agreeToLicences(s.home, s.root);
      const failure = await failedStart(s, sweep);
      expect(failure).toMatchObject({ code: 'EISDIR' });
      expect(s.logger.entries).toEqual([
        { level: 'info', event: 'vm.shared_reclaimed', fields: { homeId: s.paths.homeId, ...counts } },
        { level: 'error', event: 'daemon.start_failed', fields: { path: marker, error: failure } },
      ]);
      expect([await exists(s.paths.daemonLock), await exists(s.paths.daemonFile)]).toEqual([false, false]);
      // The write's temporary file did not outlive it: the home holds only the folder in the marker's place.
      expect((await readdir(s.home)).filter((name) => name.includes('vm-moved'))).toEqual(['vm-moved.json']);
      expect(s.runtime.calls).toEqual(['reclaim']);
    } finally {
      await rm(s.home, { recursive: true, force: true });
    }
  });
});

describe("a VM whose sizes are not the rule's is said once and left as it is (docs/plans/archive/asha-vm.md R16; A13)", () => {
  const SOCKET = 'unix:///Users/u/.colima/asha/docker.sock';
  const SETS = { full: { cpus: 16, memoryGiB: 48, diskGiB: 300 }, base: { cpus: 4, memoryGiB: 9, diskGiB: 100 } };
  const GIB = 2 ** 30;

  /** A real runtime of asha's VM, running, on a fake runner that lists it at the sizes given; and the daemon's ask. */
  function daemonOn(
    listed: { cpus: number; memoryGiB: number; diskGiB: number },
    rule: boolean,
    host: { memoryGiB: number; cpus: number } = { memoryGiB: 512, cpus: 32 },
  ) {
    const runner = new FakeRunner()
      .on('colima version', ok())
      .on('docker --version', ok())
      .on('colima status', ok(JSON.stringify({ runtime: 'docker', docker_socket: SOCKET })))
      .on('colima ssh --profile asha -- sh -c', ok('boot-1\n/dev/root / ext4 rw 0 0\n'))
      .on('colima list', ok(listedVm('asha', 'Running', listed.memoryGiB * GIB, listed.cpus, listed.diskGiB * GIB)));
    const logger = new RecordingLogger();
    const machine = () => host;
    const runtime = new ColimaRuntime({
      runner,
      launcher: new FakeLauncher(),
      interactive: new FakeInteractive(),
      logger,
      profile: 'asha',
      homeId: 'abcd1234',
      clock: () => new Date(),
      machine,
      sizeSets: SETS,
    });
    const vm = daemonVmAllocations(
      {
        runtime,
        vmAllocations: () => readVmAllocations(runner, 'asha'),
        ...(rule ? { vmSizeRule: { machine, sets: SETS } } : {}),
      },
      logger,
      () => 0,
    );
    return { runner, logger, vm, ask: vm.ask };
  }
  const warned = (logger: RecordingLogger) => logger.entries.filter((e) => e.level !== 'info');
  /**
   * The rule's machine adapter, and a promise it resolves when the size check calls it. The start's check is
   * unawaited (R16), so a test awaits this signal, never the clock (the short review's R1-LAT-001).
   */
  function signalledMachine(machine: () => { memoryGiB: number; cpus: number }) {
    let called: () => void = () => undefined;
    const checked = new Promise<void>((resolve) => {
      called = resolve;
    });
    return {
      checked,
      machine: () => {
        called();
        return machine();
      },
    };
  }

  it('size differs: a VM listed at 4 CPUs, 8 GiB and 100 GiB on a machine whose rule gives {16, 48, 300} logs one vm.size_differs at warn with both sets, and the start goes on', async () => {
    const t = daemonOn({ cpus: 4, memoryGiB: 8, diskGiB: 100 }, true);

    const read = await t.ask();
    await t.ask();

    expect(read).toEqual({ allocatedGiB: 8, otherVmsGiB: 0, sizes: { cpus: 4, memoryGiB: 8, diskGiB: 100 } });
    expect(warned(t.logger)).toEqual([
      {
        level: 'warn',
        event: 'vm.size_differs',
        fields: { vm: { cpus: 4, memoryGiB: 8, diskGiB: 100 }, rule: { cpus: 16, memoryGiB: 48, diskGiB: 300 } },
      },
    ]);
    // No colima call but the probe, the status, the mount read and the listing: nothing is started, stopped or resized.
    expect(t.runner.lines()).toEqual([
      'colima version --profile asha',
      'docker --version',
      'colima status --profile asha --json',
      'colima ssh --profile asha -- sh -c cat /proc/sys/kernel/random/boot_id; cat /proc/mounts',
      'colima list --json',
    ]);
  });

  it.each([
    ['its CPUs', { cpus: 8, memoryGiB: 48, diskGiB: 300 }],
    ['its memory', { cpus: 16, memoryGiB: 64, diskGiB: 300 }],
    ['its disk', { cpus: 16, memoryGiB: 48, diskGiB: 400 }],
  ])('size differs: in %s alone is said too', async (_, listed) => {
    const t = daemonOn(listed, true);
    await t.ask();
    expect(warned(t.logger)).toEqual([
      {
        level: 'warn',
        event: 'vm.size_differs',
        fields: { vm: listed, rule: { cpus: 16, memoryGiB: 48, diskGiB: 300 } },
      },
    ]);
  });

  it('size differs: with equal sizes there is no such line, and none when the dependencies carry no rule', async () => {
    const equal = daemonOn({ cpus: 16, memoryGiB: 48, diskGiB: 300 }, true);
    await equal.ask();
    expect(warned(equal.logger)).toEqual([]);

    const unruled = daemonOn({ cpus: 4, memoryGiB: 8, diskGiB: 100 }, false);
    await unruled.ask();
    expect(warned(unruled.logger)).toEqual([]);
    expect(unruled.runner.lines()).toEqual([
      'colima version --profile asha',
      'docker --version',
      'colima status --profile asha --json',
      'colima ssh --profile asha -- sh -c cat /proc/sys/kernel/random/boot_id; cat /proc/mounts',
      'colima list --json',
    ]);
    // With no rule the start reads nothing: there is nothing to compare.
    const quiet = daemonOn({ cpus: 4, memoryGiB: 8, diskGiB: 100 }, false);
    await quiet.vm.checkAtStart();
    expect([quiet.runner.lines(), quiet.logger.entries]).toEqual([[], []]);
  });

  it("size differs: the start's check reads the listing alone — no status, no start, no mount read — logs the line, and a later ask logs no second", async () => {
    const t = daemonOn({ cpus: 4, memoryGiB: 8, diskGiB: 100 }, true);

    await t.vm.checkAtStart();
    expect(t.runner.lines()).toEqual(['colima list --json']);
    await t.ask();

    expect(warned(t.logger)).toEqual([
      {
        level: 'warn',
        event: 'vm.size_differs',
        fields: { vm: { cpus: 4, memoryGiB: 8, diskGiB: 100 }, rule: { cpus: 16, memoryGiB: 48, diskGiB: 300 } },
      },
    ]);
  });

  it("size differs: a start whose listing does not name asha's VM (a new machine) logs vm.size_check_deferred at info, and the first ask compares", async () => {
    const t = daemonOn({ cpus: 4, memoryGiB: 8, diskGiB: 100 }, true);
    // The start's listing names no VM; the ask's, after its create, names it at the sizes listed.
    t.runner.first('colima list', ok(''), ok(listedVm('asha', 'Running', 8 * GIB, 4, 100 * GIB)));

    await t.vm.checkAtStart();
    expect(t.logger.entries).toEqual([
      {
        level: 'info',
        event: 'vm.size_check_deferred',
        fields: { reason: 'colima list --json does not list the profile asha' },
      },
    ]);
    expect(warned(t.logger)).toEqual([]);

    await t.ask();
    expect(warned(t.logger)).toEqual([
      {
        level: 'warn',
        event: 'vm.size_differs',
        fields: { vm: { cpus: 4, memoryGiB: 8, diskGiB: 100 }, rule: { cpus: 16, memoryGiB: 48, diskGiB: 300 } },
      },
    ]);
  });

  it("size differs: at a daemon's start, before anything asks the allocations, the listing is read once and vm.size_differs logged; the start goes on", async () => {
    const s = await setUp();
    const reads: string[] = [];
    const { checked, machine } = signalledMachine(() => ({ memoryGiB: 512, cpus: 32 }));
    const daemon = await startDaemon({
      ...s.props,
      dependencies: {
        ...s.props.dependencies,
        vmAllocations: () => {
          reads.push('listing');
          return Promise.resolve({ allocatedGiB: 8, otherVmsGiB: 0, sizes: { cpus: 4, memoryGiB: 8, diskGiB: 100 } });
        },
        vmSizeRule: { machine, sets: SETS },
      },
    });
    try {
      await daemon.bootEnsured;
      // The comparison logs in the same turn as its call of the machine, so the line is there once this resolves.
      await checked;
      expect(s.logger.entries.filter((e) => e.event === 'vm.size_differs')).toEqual([
        {
          level: 'warn',
          event: 'vm.size_differs',
          fields: { vm: { cpus: 4, memoryGiB: 8, diskGiB: 100 }, rule: { cpus: 16, memoryGiB: 48, diskGiB: 300 } },
        },
      ]);
      // Read once, by the start: no launch or install asked the allocations.
      expect(reads).toEqual(['listing']);
      const started = s.logger.entries.findIndex((e) => e.event === 'daemon.started');
      const said = s.logger.entries.findIndex((e) => e.event === 'vm.size_differs');
      expect(started).toBeGreaterThanOrEqual(0);
      expect(said).toBeGreaterThan(started);
    } finally {
      await daemon.stop();
      await rm(s.home, { recursive: true, force: true });
    }
  });
  it("size differs: on a machine of 12 GiB, whose rule gives no size, a start whose listing names asha's VM logs vm.size_unruled at warn with the VM's sizes and the reason, the daemon stays up, and the first ask goes on with the VM as it is", async () => {
    const s = await setUp();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    const reads: string[] = [];
    const { checked, machine } = signalledMachine(() => ({ memoryGiB: 12, cpus: 8 }));
    const daemon = await startDaemon({
      ...s.props,
      dependencies: {
        ...s.props.dependencies,
        vmAllocations: () => {
          reads.push('listing');
          return Promise.resolve({ allocatedGiB: 9, otherVmsGiB: 0, sizes: { cpus: 4, memoryGiB: 9, diskGiB: 100 } });
        },
        vmSizeRule: { machine, sets: SETS },
      },
    });
    try {
      await daemon.bootEnsured;
      const unruled = {
        level: 'warn',
        event: 'vm.size_unruled',
        fields: {
          vm: { cpus: 4, memoryGiB: 9, diskGiB: 100 },
          reason: "this machine has 12 GiB of memory; asha's VM needs 9",
        },
      };
      // The refusal is caught and logged in the same turn as the machine's call, so the line is there once this resolves.
      await checked;
      expect(s.logger.entries.filter((e) => e.event.startsWith('vm.size'))).toEqual([unruled]);
      expect(reads).toEqual(['listing']);
      const started = s.logger.entries.findIndex((e) => e.event === 'daemon.started');
      const said = s.logger.entries.findIndex((e) => e.event === 'vm.size_unruled');
      expect(started).toBeGreaterThanOrEqual(0);
      expect(said).toBeGreaterThan(started);
      // A tick for any rejection left unhandled to surface; none is, and the daemon still answers.
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
      expect(s.logger.entries.filter((e) => e.event === 'daemon.stopping' || e.event === 'daemon.stopped')).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await daemon.stop();
      await rm(s.home, { recursive: true, force: true });
    }
  });

  it("size differs: a start check that faults with anything but the rule's refusal is logged vm.size_check_failed at error, and no rejection is left unhandled", async () => {
    const s = await setUp();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    const fault = new TypeError('machine unreadable');
    const { checked, machine } = signalledMachine(() => {
      throw fault;
    });
    const daemon = await startDaemon({
      ...s.props,
      dependencies: {
        ...s.props.dependencies,
        vmAllocations: () =>
          Promise.resolve({ allocatedGiB: 9, otherVmsGiB: 0, sizes: { cpus: 4, memoryGiB: 9, diskGiB: 100 } }),
        vmSizeRule: { machine, sets: SETS },
      },
    });
    try {
      await daemon.bootEnsured;
      await checked;
      // The fault reaches the start's catch through promise reactions alone; a macrotask runs after every one of them.
      await new Promise((resolve) => setImmediate(resolve));
      expect(s.logger.entries.filter((e) => e.event.startsWith('vm.size'))).toEqual([
        { level: 'error', event: 'vm.size_check_failed', fields: { error: fault } },
      ]);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await daemon.stop();
      await rm(s.home, { recursive: true, force: true });
    }
  });

  it('size differs: on a machine of 12 GiB, an ask with no start check before it answers the allocations and logs vm.size_unruled once; a second ask logs none', async () => {
    const t = daemonOn({ cpus: 4, memoryGiB: 9, diskGiB: 100 }, true, { memoryGiB: 12, cpus: 8 });
    const allocations = { allocatedGiB: 9, otherVmsGiB: 0, sizes: { cpus: 4, memoryGiB: 9, diskGiB: 100 } };
    expect(await t.ask()).toEqual(allocations);
    expect(await t.ask()).toEqual(allocations);
    expect(warned(t.logger)).toEqual([
      {
        level: 'warn',
        event: 'vm.size_unruled',
        fields: {
          vm: { cpus: 4, memoryGiB: 9, diskGiB: 100 },
          reason: "this machine has 12 GiB of memory; asha's VM needs 9",
        },
      },
    ]);
  });
});

describe("the VM's report, read through the socket (docs/plans/archive/asha-vm.md R9; A15)", () => {
  it("VM's report: docker info with DOCKER_HOST the socket given, 9,347,000,000 bytes read as 8 GiB, and no --context", async () => {
    const runner = new FakeRunner().on('docker info', ok('9347000000 6\n'));
    expect(await readVmReport(runner, () => ASHA_SOCKET)).toEqual({ memoryGiB: 8, cpus: 6 });
    expect(runner.calls).toEqual([
      {
        command: 'docker',
        args: ['info', '--format', '{{.MemTotal}} {{.NCPU}}'],
        options: { timeoutMs: 30_000, env: { DOCKER_HOST: ASHA_SOCKET } },
      },
    ]);
  });

  it("VM's report: a docker info that fails, or prints anything else, throws with what it said; a socket not yet known throws before docker runs", async () => {
    const failing = new FakeRunner().on('docker info', fail(1, 'Cannot connect to the Docker daemon'));
    const failed = (await readVmReport(failing, () => ASHA_SOCKET).catch((e: unknown) => e)) as Error;
    expect([failed.constructor, failed.message]).toEqual([
      VmReportUnread,
      'docker info failed: Cannot connect to the Docker daemon',
    ]);
    const odd = new FakeRunner().on('docker info', ok('lots\n'));
    const unread = (await readVmReport(odd, () => ASHA_SOCKET).catch((e: unknown) => e)) as Error;
    expect([unread.constructor, unread.message]).toEqual([
      VmReportUnread,
      'docker info\'s output does not read as "MemTotal NCPU": "lots\\n"',
    ]);
    const unknown = new Error('the docker socket is unknown');
    const unasked = new FakeRunner();
    await expect(
      readVmReport(unasked, () => {
        throw unknown;
      }),
    ).rejects.toBe(unknown);
    expect(unasked.calls).toEqual([]);
  });
});
