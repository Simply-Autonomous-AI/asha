// `AgentSupervisor` (`ensureOnline`, lifecycle, the `asha.chat` and `asha.embed` spans and the `traceparent` check),
// `parseChatRequest`, `classify`; a chat's deltas and `model_done` on the conversation and the channel, its stream
// figures in the log, and the request-closed race (model-streaming A3, A6); each local model call on a lease
// (`docs/plans/archive/idle-shutdown.md` R2): a model unloaded idle started again by the next call and its new server
// given its own prompt store, a store whose server is gone skipped without starting one, a model that cannot start
// again `unavailable`, the lease released however the call ends, the wait for a start bounded by the queue bound and
// cut short by the request closing or the agent's exit, a late lease released and a late failure logged; since
// demo-scene-refresh, a launcher's status as a granted launch begins, before the new agent joins, and its second when
// the launch fails while it is on the channel; none from a launcher down for its restart; an agent's own post of a
// status only the harness posts refused; a launcher down for its restart, or on a channel stopping, launching nothing;
// a `ToolModule` tool's integer above its manifest's maximum answered `400` naming the tool and the bound, never
// reaching the module; `parseChatRequest`'s bounds taken at their limits, `maxTokens` 1 and sixteen tools, and refused
// one past each, with a `maxTokens` of 0 or one that is not an integer and assistant tool calls that are not an array
// refused; `classify`'s mapping of eleven more refusals, each by its message; a channel stream refused for a token no
// running agent holds; an agent joined as a channel member carrying its recipe's `singleConsult`
// (`docs/plans/archive/nonneural-3d-modeler.md` R15a); a launch granting a pack command readying the runtime before its
// environment image is looked up (R4, R19); the launch's memory rule (R11) — peaks that fit, one byte over, the
// reference Mac's 33.9 and 45.9 GiB, a solo launch refused before anything starts, and a team summed as one launch: two
// models that each fit alone refused together naming the member whose start takes the sum over, two members on one
// model counted once at exactly the bound, and the reference Mac's team refused at 45.9 once a member grants a 12 GiB
// host environment; a launch granting a pack command acquiring no module slot — no network, egress proxy or module
// container (R4–R6); a launch waiting at the boot's tree-module ensure before its module checks, the ensure's progress
// among its events, the checks run only once it settles, and one arriving after it settles not waiting at all
// (`docs/plans/archive/boot-module-ensure.md` R2); `chatCall` and `chatBounds` for the OpenAI-compatible route
// (`openai-compatible-endpoint.md` R2, R5, R12): the span id, the figures and llama-server's finish reason, a
// provider's none; each delta to the route's sink after the channel's watchers.; a module tool call's `tool_start` and
// `tool_done` on the channel's watchers — an ok call, a module's `{ok: false}`, a plugin command, a reservation
// refused, an approved consequential call's empty summary — and none for a call refused before it is made
// (`docs/plans/archive/portal-agent-activity.md` A3, A4); a laddered pack command (`docs/plans/archive/image-generation.md` R4–R6;
// A2–A5): the offer's ladder whole, its budget on fake machine sizes solo and over a team, a container environment's
// its `limits.memoryGiB`, a rung whose models are absent or the install did not take offered `fits: false`, a call over
// the budget refused `insufficient_resources` with R5's detail and logged once, nothing run, one not downloaded refused
// `module_unavailable`, and the memory rule at the floor one byte either side; a laddered call's `tool_start` carrying
// its rung's `seconds` and its server's steps as `tool_progress`, at most one a second, none after its `tool_done`
// (`docs/plans/archive/image-generation.md` R25, A20); the transcript's model exchange — an answered call's thinking and finish
// reason, a failed one's streamed text, thinking and tool arguments — and its module calls
// (`docs/plans/archive/inspectable-logs.md` R2, R3; A2, A3) A recipe that names no model (the web plan stage-e2e.md,
// G3): refused on an image that is not scripted, before any container starts; on a scripted one launched with no model
// fetched or served and its model shown `none`; its agent's chat call and chat bounds refused, naming the recipe. A team
// launch an application's API document fails (chat step 7, finding 11), as the real supervisor fails it with the
// refusal as the cause of its `TeamLaunchFailed`: one error line in all, the registry's, with the rollback said at warn
// and `launch.failed` not logged, none at error for the daemon's stop, and the lines of any other failure as before.

import { appendFile, cp, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import {
  AgentRequestInvalid,
  ChannelStopFailed,
  AgentStartFailed,
  AgentSupervisor,
  type AgentSupervisorProps,
  ApiLaunchRefused,
  IdentityInUse,
  InsufficientResources,
  PersistMismatch,
  StateImageMismatch,
  StateSchemaChanged,
  TeamLaunchFailed,
  classify,
  parseChatRequest,
  parseEmbedRequest,
  MAX_EMBED_TEXTS,
  MemoryEgressForbidden,
  memoryRuleRefusal,
  exposesFiles,
  type OnlineSink,
  type TeamSink,
} from '../../src/daemon/agents/index.js';
import {
  CallRefused,
  ChannelNameInvalid,
  Channels,
  PendingFull,
  UnknownHandle,
} from '../../src/daemon/channel/index.js';
import { ChannelFileSpaces, FileSpaceUnavailable, SpaceBusy } from '../../src/daemon/files/index.js';
import { EngineFailed } from '../../src/daemon/engine-store/index.js';
import type { JobRecord } from '../../src/daemon/jobs/record.js';
import {
  ContainerIsolationFailed,
  ContainerRuntimeError,
  ImageBuildFailed,
  ImageGone,
  type ContainerSpec,
} from '../../src/daemon/container-runtime/index.js';
import {
  DefinitionError,
  Definitions,
  type ChatModelEntry,
  type Engine,
  DocumentMissing,
  DocumentsNeedFileTools,
  TeamDefinitionError,
  ToolSelectionInvalid,
  UnknownImage,
  UnknownRecipe,
  UnknownTeam,
} from '../../src/daemon/definitions/index.js';
import {
  MAX_PENDING_APPROVALS,
  ModuleRefused,
  ModuleUnavailable,
  requestSha256,
  TURN_OVERHEAD_MS,
  type Caps,
  type InstalledModule,
} from '../../src/daemon/modules/index.js';
import { PrerequisiteMissing, ToolInstallFailed } from '../../src/daemon/host-tools/index.js';
import { ImageSourceMissing } from '../../src/daemon/images/index.js';
import {
  ABANDONED,
  CHAT_QUEUE_BOUND_MS,
  flatToolParameters,
  REQUEST_CLOSED,
} from '../../src/daemon/model-gateway/index.js';
import { ModelServerFailed, ModelServerRefused } from '../../src/daemon/model-server/index.js';
import { ApiCalls } from '../../src/daemon/apps/api-calls.js';
import { streamTeamLaunch } from '../../src/daemon/server.js';
import { ModelCacheCorrupt, ModelDigestMismatch, ModelFetchFailed } from '../../src/daemon/model-store/index.js';
import { LockHeld } from '../../src/daemon/process/pid-lock.js';
import { formsWhenChanged, redact } from '../../src/daemon/modules/redact.js';
import { present } from '../../src/shared/assert-present.js';
import { byCodeUnit } from '../../src/shared/order.js';
import {
  type ChannelMessage,
  type ApiCallEvent,
  type Delivery,
  type EmbedResponse,
  type LaunchEvent,
  type ModuleToolOffer,
  type OnlinePhase,
  type TraceParent,
  type ToolDoneEvent,
  type ToolProgressEvent,
  type ToolStartEvent,
  type WatchEvent,
  AGENT_FAILURE_STATUS,
  DEFAULT_MAX_TOKENS,
  HARNESS_HANDLE,
} from '../../src/shared/protocol.js';
import { harnessPaths } from '../../src/shared/paths.js';
import { parseModuleManifest, type TeamPackManifest } from '../../src/shared/modules.js';
import type { PackRoot } from '../../src/daemon/definitions/packs.js';
import { RunModelsRefused } from '../../src/daemon/run-models/index.js';
import { PythonServerRefused, type HostEnvironment } from '../../src/daemon/python/server.js';
import type { HostHoldings } from '../../src/daemon/modules/ladder.js';
import type { PythonCaller } from '../../src/daemon/modules/plugins.js';
import { treeDigest } from '../../src/daemon/model-store/index.js';
import { traceIdFor } from '../../src/shared/trace-id.js';
import type { AgentPointer, ChannelPointer } from '../../src/daemon/state/index.js';
import { DaemonTracer, type TraceRecord } from '../../src/daemon/traces/index.js';
import type { ModelExchange, ModuleCallRecord, TranscriptSink } from '../../src/daemon/transcripts/index.js';
import { StateInsideGitTree, StateStore, nodeStateFs } from '../../src/daemon/state/index.js';
import {
  FIXTURE_CHAT_DEFAULTS,
  FIXTURE_RECIPE,
  FIXTURE_TOOL_CALL_START,
  FakeModelServer,
  FakeRuntime,
  FakeStore,
  fakeVmAllocations,
  fixtureRoot,
  type FakeAttached,
} from '../helpers/daemon-fakes.js';
import type { VmAllocations } from '../../src/daemon/container-runtime/index.js';
import {
  FITS_EVERY_LAUNCH,
  NO_JOBS_TO_RESET,
  RecordingRunModels,
  FakeFetch,
  MemoryUserLedger,
  RecordingLogger,
  hangUntilAborted,
  json,
  type LogEntry,
} from '../helpers/fakes.js';
import { LicenceAgreementInvalid, LicencesNotAgreed } from '../../src/daemon/licences/index.js';
import { THUMBNAILER_NOTICE } from '../../src/daemon/licences/thumbnailer.js';
import { agreeToLicences } from '../helpers/licences.js';
import { writeFixtureLadder } from '../helpers/ladders.js';
import type { LlamaServerVersion } from '../../src/daemon/modules/model-ladder.js';
import { DataFolderGate, FolderGate, FolderLocks } from '../../src/daemon/repo/settings.js';
import { DataFolderHold, jobRoots } from '../../src/daemon/agents/data-folder-hold.js';
import { llamaChunks, sseResponse, sseText } from '../helpers/llama-stream.js';
import { refusalWithNoOtherVm } from '../helpers/memory-rule.js';
import { KEEPER_MANIFEST, until } from '../helpers/persistence.js';
import {
  cloudToolManifest,
  FakeHostHoldings,
  fixtureSecret,
  installedModule,
  writeModuleDir,
  PLUGIN_DOCKERFILE,
  pythonEnv,
  pluginManifest,
  providerManifest,
  sha256,
  storeSecrets,
  testModules,
  toolModuleManifest,
} from '../helpers/modules.js';

/**
 * A model server: `chat` answers the chat route; the prompt-store requests (D44) are answered as llama-server 0.5.0
 * answers them — `/tokenize` with a token id, `/completion` with its one token.
 */
function llamaServer(chat: (url: string, init: RequestInit | undefined) => Promise<Response> | Response): FakeFetch {
  return new FakeFetch((url, init) => {
    if (url.endsWith('/tokenize')) return json(200, { tokens: [13] });
    if (url.endsWith('/completion')) return json(200, { content: ' x' });
    return chat(url, init);
  });
}

/**
 * Lets the prompt-store request, which the chat does not wait for, run to its end against a fake server: every fake
 * answers at once, so 50 turns of the event loop are more than it takes (it finishes in under ten).
 */
async function storeSettled(): Promise<void> {
  for (let turn = 0; turn < 50; turn += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** The fake model server's chat route, then its two prompt-store routes (D44). */
const MODEL_CHAT_URL = 'http://127.0.0.1:9999/v1/chat/completions';
const MODEL_TOKENIZE_URL = 'http://127.0.0.1:9999/tokenize';
const MODEL_STORE_URL = 'http://127.0.0.1:9999/completion';
/** The body of greeter's chat of one user message 'hi' at maxTokens 8, as the daemon sends it to the fixture model. */
const HI_CHAT_BODY = {
  temperature: 0,
  chat_template_kwargs: FIXTURE_CHAT_DEFAULTS.chat_template_kwargs,
  model: 'tiny-model',
  messages: [{ role: 'user', content: 'hi' }],
  max_tokens: 8,
  stream: true,
  stream_options: { include_usage: true },
  return_progress: true,
};
/** The bodies of the two prompt-store requests, as llamaServer answers them. */
const STORE_BODIES = [{ content: '.' }, { prompt: [13], n_predict: 1 }];

/** The agent's request to the daemon, still open: nobody hangs up (model-streaming R2). */
const OPEN = new AbortController().signal;

/**
 * Every logged entry for `event`, whole — its level, event and fields — in the order logged: compared with a list,
 * it checks how many lines there were and at which level, as well as what each says (a line said twice fails).
 */
function logged(logger: RecordingLogger, event: string): LogEntry[] {
  return logger.entries.filter((e) => e.event === event);
}

/**
 * Every FakeRuntime call of one agent's launch onto a channel whose file space this run has not made yet, in order: the
 * runtime confined to the daemon's port, the space created (its volume, the label it drew, its holder from the agent's
 * exact tag, its empty fill, measured), then the container `spec` started.
 */
function firstLaunchCalls(channel: string, spec: ContainerSpec): string[] {
  const volume = `asha-abcd1234-0123abcd-${channel}`;
  return [
    'ensureReady 4321',
    `createVolume ${volume}`,
    `volumeLabel ${volume} asha.space`,
    `createHolder ${volume}-files ${spec.image} ${volume}`,
    `copyIn ${volume}-files`,
    `copyIn ${volume}-files input ended, end blocks present`,
    `copyIn ${volume}-files exit 0`,
    `copyOut ${volume}-files /channel`,
    `start ${spec.name}`,
  ];
}

async function setup(
  recipe: typeof FIXTURE_RECIPE & {
    modules?: string[];
    singleConsult?: true;
    selfDelivery?: true;
    progressBound?: true;
    maxTokens?: number;
  } = FIXTURE_RECIPE,
  manifest: unknown = { tools: [] },
  options: {
    readonly installed?: ReadonlyMap<string, InstalledModule>;
    readonly home?: string;
    /** A fixture root the test made and changed first; fixtureRoot(recipe, manifest) unless given. */
    readonly root?: string;
    readonly hwMemsizeBytes?: () => number;
    readonly hostBundlePresent?: (lockSha256: string, pack: string, env: string) => Promise<boolean>;
    readonly ensured?: (grants: readonly string[], onProgress?: (line: string) => void) => Promise<void>;
    readonly installBudgetGiB?: (packDir: string, manifest: TeamPackManifest) => Promise<number>;
    readonly pythonHostEnv?: (plugin: InstalledModule, envId: string) => Promise<HostEnvironment>;
    readonly pythonServer?: PythonCaller;
    readonly transcript?: TranscriptSink;
    /** The daemon's secrets as they are at each ask, which the supervisor's `redacted` reads; none unless given. */
    readonly secrets?: () => readonly string[];
    /** colima's memory in GiB; 8 unless a test says otherwise. */
    readonly vmMemoryGiB?: number;
    /** Other colima VMs running beside asha's, in GiB (asha-vm R10); none unless given. */
    readonly otherVmsGiB?: number;
    /** The listing's answer itself, for a test that counts or changes its reads. */
    readonly vmAllocations?: () => Promise<VmAllocations>;
    /** `llama-server --version` as read (model-ladder R7); 0.7.0 unless a test says otherwise. */
    readonly llamaServerVersion?: () => Promise<LlamaServerVersion>;
    /** What the host servers hold (docs/plans/archive/film-crew.md R33); the test modules' own fake, unless a test keeps one. */
    readonly hostHoldings?: HostHoldings;
    /** The engines' store and lookup (model-builds R11, R13); none unless a test gives them. */
    readonly engines?: NonNullable<AgentSupervisorProps['engines']>;
    /** A folder member's launch gate (coding-agent R10); none unless a test gives one. */
    readonly folders?: NonNullable<AgentSupervisorProps['folders']>;
    /** A data folder team's launch gate (model-training-team R21); none unless a test gives one. */
    readonly dataFolders?: NonNullable<AgentSupervisorProps['dataFolders']>;
    /** The scheduler a launch asks (resource-scheduler R9); one that fits every launch and holds nothing, unless given. */
    readonly resources?: AgentSupervisorProps['resources'];
    /** The packs the definitions resolve from (3d-modeler R1); none unless given. */
    readonly packs?: readonly PackRoot[];
  } = {},
) {
  const root = options.root ?? (await fixtureRoot(recipe, manifest));
  const home = options.home ?? (await mkdtemp(join(tmpdir(), 'asha-home-')));
  // The home agrees to the tree's licences through the production writer (licence-agreement R7).
  await agreeToLicences(home, root, options.installed);
  const logger = new RecordingLogger();
  const runtime = new FakeRuntime();
  const store = new FakeStore();
  const modelServer = new FakeModelServer('http://127.0.0.1:9999');
  const modelFetch = llamaServer(() =>
    sseResponse({
      content: ['hel', 'lo'],
      usage: { prompt_tokens: 1893, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 1790 } },
    }),
  );
  let n = 0;
  const spans: TraceRecord[] = [];
  let spanIds = 0;
  const tracer = new DaemonTracer({
    clock: () => new Date('2026-09-26T00:00:00Z'),
    newSpanId: () => (++spanIds).toString(16).padStart(16, '0'),
    record: (r) => spans.push(r),
  });
  const channels = new Channels({
    logger,
    clock: () => new Date('2026-09-26T00:00:00Z'),
    newId: () => `m${String(++n)}`,
    onDeliveryTimeout: () => undefined,
    maxAgentPostsPerConversation: 32,
    users: new MemoryUserLedger(),
    tracer,
  });
  const main = channels.get('main');
  main.claimUser();
  const files = new ChannelFileSpaces({
    runtime,
    logger,
    homeId: 'abcd1234',
    runId: '0123abcd',
    clock: () => new Date('2026-09-26T00:00:00Z'),
    ownSecrets: () => [],
  });
  // The module services' clock is the test's, as every other clock here is: the meter keys spend by its UTC day and
  // month, so a reservation and the spend() that reads it can never fall either side of midnight (R18b).
  const modules = testModules({
    runtime,
    files,
    home,
    logger,
    root,
    installed: options.installed ?? new Map(),
    now: () => Date.parse('2026-09-26T00:00:00Z'),
    ...(options.hostBundlePresent === undefined ? {} : { hostBundlePresent: options.hostBundlePresent }),
    ...(options.ensured === undefined ? {} : { ensured: options.ensured }),
    ...(options.installBudgetGiB === undefined ? {} : { installBudgetGiB: options.installBudgetGiB }),
    ...(options.pythonHostEnv === undefined ? {} : { pythonHostEnv: options.pythonHostEnv }),
    ...(options.pythonServer === undefined ? {} : { pythonServer: options.pythonServer }),
    ...(options.hostHoldings === undefined ? {} : { hostHoldings: options.hostHoldings }),
  });
  const runModels = new RecordingRunModels();
  // As the composition root makes it: every form of the secrets held now, made again only when they change.
  const forms = formsWhenChanged(() => options.secrets?.() ?? []);
  const supervisor = new AgentSupervisor({
    definitions: new Definitions(root, options.packs ?? []),
    store,
    modelServer,
    runtime,
    logger,
    fetch: modelFetch.fetch,
    root,
    stagingDir: join(home, 'staging'),
    agentLogsDir: join(home, 'logs', 'agents'),
    daemonPort: () => 4321,
    chatTimeoutMs: 1_000,
    tracer,
    clock: () => new Date('2026-09-26T00:00:00Z'),
    state: new StateStore({
      dir: join(home, 'state'),
      fs: nodeStateFs,
      logger,
      clock: () => new Date('2026-09-26T00:00:00Z'),
      insideGitTree: () => Promise.resolve(false),
    }),
    daemonStartedAt: '2026-09-26T00:00:00.000Z',
    files,
    modules,
    userHome: home,
    vmResources: () => Promise.resolve({ memoryGiB: options.vmMemoryGiB ?? 8, cpus: 4 }),
    vmAllocations:
      options.vmAllocations ??
      (() => Promise.resolve(fakeVmAllocations(options.vmMemoryGiB ?? 8, 4, options.otherVmsGiB))),
    hwMemsizeBytes: options.hwMemsizeBytes ?? (() => 48 * 2 ** 30),
    llamaServerVersion:
      options.llamaServerVersion ?? (() => Promise.resolve({ ok: true, line: 'version: 0.7.0', version: [0, 7, 0] })),
    ashaHome: home,
    resources: options.resources ?? FITS_EVERY_LAUNCH,
    jobs: NO_JOBS_TO_RESET,
    runModels,
    redacted: (text) => redact(text, forms()),
    ...(options.transcript === undefined ? {} : { transcript: options.transcript }),
    ...(options.engines === undefined ? {} : { engines: options.engines }),
    ...(options.folders === undefined ? {} : { folders: options.folders }),
    ...(options.dataFolders === undefined ? {} : { dataFolders: options.dataFolders }),
  });
  const phases: [OnlinePhase, string][] = [];
  const announcements: ChannelMessage[] = [];
  const sink = {
    phase: (phase: OnlinePhase, detail: string) => phases.push([phase, detail]),
    announced: (message: ChannelMessage) => announcements.push(message),
    resent: () => undefined,
  };
  const quiet = { phase: () => undefined, announced: () => undefined, resent: () => undefined };
  const inbox: Delivery[] = [];
  /** Scripts each "container" to connect as `base` and announce itself as soon as it starts, as the SDK does. */
  const connectOnStart = (base = 'greet') => {
    runtime.onStart = (spec) => {
      queueMicrotask(() => {
        const token = present(spec.env['ASHA_AGENT_TOKEN'], 'ASHA_AGENT_TOKEN env var');
        supervisor.connect(token, base, (d) => inbox.push(d));
        supervisor.post(token, { kind: 'status', text: 'Hi' });
      });
    };
  };
  const token = (i = 0) => {
    const start = present(runtime.starts[i], 'runtime.starts[i]');
    return present(start.env['ASHA_AGENT_TOKEN'], 'ASHA_AGENT_TOKEN env var');
  };
  /** A user message delivered to the agents on main; returns the agent's (chat) span in its trace, as its traceparent would name it. */
  const delivered = (): TraceParent => {
    const input = main.postToConversation({ from: 'user-1', kind: 'input', text: 'hi' });
    return { traceId: traceIdFor(input.conversation), spanId: 'c'.repeat(16) };
  };
  return {
    root,
    home,
    logger,
    runtime,
    store,
    modelServer,
    modelFetch,
    runModels,
    channels,
    main,
    modules,
    files,
    supervisor,
    phases,
    announcements,
    sink,
    quiet,
    inbox,
    connectOnStart,
    token,
    delivered,
    spans,
  };
}

// Every test runs on vitest's fake clock, from the instant every clock above names: the timers the supervisor, the
// channel and the gateway arm — an agent's startup bound and each delivery's bound (FIXTURE_RECIPE's 2 s), the wait for
// a lost agent's exit, the stop's waits, the queue bound — fire only when a test moves the clock, so a test slowed by
// a loaded machine never sees a bound pass under it. The bounds withTimeout arms (src/shared/abort.ts) — an embedding
// call's (chatTimeoutMs, 1 s here) and a prompt store's — are AbortSignal.timeout, a platform timer fake timers do
// not move: here each is a signal aborted by a fake-clock timer, with the platform's own TimeoutError, so it too fires
// only when a test moves the clock. The fake-clock guard (tests/helpers/fake-clock-guard.ts) keeps a timed-out test
// from moving the next one's. setImmediate and performance.now stay real: until() and storeSettled() wait in
// event-loop turns, never on a timer.
let timeouts: MockInstance<typeof AbortSignal.timeout>;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: new Date('2026-09-26T00:00:00Z') });
  timeouts = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(() => {
      controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
    }, ms);
    return controller.signal;
  });
});
afterEach(() => {
  timeouts.mockRestore();
  vi.useRealTimers();
});

describe("a launch's engine and download events (docs/plans/archive/model-builds.md R9, R13, R17)", () => {
  /** The tree's engine files, copied into a fixture root, and its tiny model made to name llama-cpp-1.0.0. */
  async function withEngine(root: string): Promise<Engine> {
    await cp(fileURLToPath(new URL('../../engines', import.meta.url)), join(root, 'engines'), { recursive: true });
    const file = join(root, 'catalogue', 'tiny-model.json');
    const tiny = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
    await writeFile(file, JSON.stringify({ ...tiny, engine: 'llama-cpp-1.0.0' }));
    return present((await new Definitions(root).engines()).get('llama-cpp-1.0.0'), 'the engine file');
  }
  /** An engine store answering `answer`, recording each ensure and the phases seen when its build would begin. */
  function engineStore(
    answer: (
      onBuilding?: (last: number | undefined) => void,
      signal?: AbortSignal,
    ) => Promise<{ status: 'built' | 'found'; seconds: number }>,
  ) {
    const ensured: Engine[] = [];
    const signals: (AbortSignal | undefined)[] = [];
    const store = {
      ensure: async (engine: Engine, onBuilding?: (last: number | undefined) => void, signal?: AbortSignal) => {
        ensured.push(engine);
        signals.push(signal);
        return { path: '/home/u/engines/x', ...(await answer(onBuilding, signal)) };
      },
      ensurePack: () => Promise.reject(new Error('these launches grant no pack engine')),
      tool: () => Promise.reject(new Error('these launches call no engine tool')),
      packTool: () => Promise.reject(new Error('these launches call no engine tool')),
    };
    return { ensured, signals, store };
  }
  it('engine phase: an engine already built is one event, <id> found, between model and model_server', async () => {
    const root = await fixtureRoot();
    const engine = await withEngine(root);
    const e = engineStore(() => Promise.resolve({ status: 'found', seconds: 0 }));
    const t = await setup(FIXTURE_RECIPE, { tools: [] }, { root, engines: { store: e.store, find: findIn(root) } });
    t.connectOnStart();
    await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    expect(t.phases).toEqual([
      ['container_runtime', 'ready'],
      ['model', 'tiny-model cached'],
      ['engine', 'llama-cpp-1.0.0 found'],
      ['model_server', 'tiny-model serving'],
      ['image', 'asha-image-greeter-image built'],
    ]);
    expect(e.ensured).toEqual([engine]);
  });

  it('engine phase: one that must be built says so before the build begins, with or without a last build, and once built', async () => {
    for (const [last, first] of [
      [undefined, 'llama-cpp-1.0.0: building; no build yet on this machine'],
      [325, 'llama-cpp-1.0.0: building; the last build here took 325 s'],
    ] as const) {
      const root = await fixtureRoot();
      await withEngine(root);
      const seen: unknown[] = [];
      const box: { t?: Awaited<ReturnType<typeof setup>> } = {};
      const e = engineStore((onBuilding) => {
        onBuilding?.(last);
        // What the launch had said by the time the first build command would run.
        seen.push(box.t?.phases.at(-1));
        return Promise.resolve({ status: 'built', seconds: 325 });
      });
      const t = await setup(FIXTURE_RECIPE, { tools: [] }, { root, engines: { store: e.store, find: findIn(root) } });
      box.t = t;
      t.connectOnStart();
      await t.supervisor.ensureOnline('greeter', t.main, t.sink);
      expect([seen, t.phases.filter(([p]) => p === 'engine')]).toEqual([
        [['engine', first]],
        [
          ['engine', first],
          ['engine', 'llama-cpp-1.0.0 built in 325 s'],
        ],
      ]);
    }
  });

  it("engine reason: a launch whose engine ensure throws ends with the reason engine, its detail the store's reason first", async () => {
    const root = await fixtureRoot();
    await withEngine(root);
    const e = engineStore(() => Promise.reject(new EngineFailed('engine_build_failed', 'cmake --build exited 2')));
    const t = await setup(FIXTURE_RECIPE, { tools: [] }, { root, engines: { store: e.store, find: findIn(root) } });
    t.connectOnStart();
    const error = await t.supervisor.ensureOnline('greeter', t.main, t.sink).catch((caught: unknown) => caught);
    expect([classify(error), (error as Error).message]).toEqual([
      'engine',
      'engine_build_failed: cmake --build exited 2',
    ]);
    expect(t.modelServer.served).toEqual([]);
  });

  it("engine stop: a daemon stop during a build aborts the store's signal, and the launch ends with the stop's reason, nothing served (R24)", async () => {
    const root = await fixtureRoot();
    await withEngine(root);
    const box: { t?: Awaited<ReturnType<typeof setup>>; stopping?: Promise<void> } = {};
    // As LocalEngineStore over the real runner: the signal's abort kills the build's group and rejects with its reason.
    const e = engineStore(
      (_onBuilding, signal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            reject(signal.reason as Error);
          });
          box.stopping = box.t?.supervisor.stopAll('daemon stopping');
        }),
    );
    const t = await setup(FIXTURE_RECIPE, { tools: [] }, { root, engines: { store: e.store, find: findIn(root) } });
    box.t = t;
    t.connectOnStart();
    const error = await t.supervisor.ensureOnline('greeter', t.main, t.sink).catch((caught: unknown) => caught);
    await box.stopping;
    expect(error).toEqual(new AgentStartFailed('greeter', 'the daemon is stopping'));
    expect(e.signals.map((signal) => [signal?.aborted, (signal?.reason as Error | undefined)?.message])).toEqual([
      [true, 'the daemon is stopping'],
    ]);
    expect(t.modelServer.served).toEqual([]);
    expect(t.phases.filter(([p]) => p === 'model_server')).toEqual([]);
  });

  it('engine stop: a stop begun while an engine is ensured, which then resolves, serves nothing: the launch ends with the stop', async () => {
    const root = await fixtureRoot();
    await withEngine(root);
    const box: { t?: Awaited<ReturnType<typeof setup>>; stopping?: Promise<void> } = {};
    // A store that finishes regardless of the signal: only the launch's own check after the engine refuses the start.
    const e = engineStore(() => {
      box.stopping = box.t?.supervisor.stopAll('daemon stopping');
      return Promise.resolve({ status: 'found', seconds: 0 });
    });
    const t = await setup(FIXTURE_RECIPE, { tools: [] }, { root, engines: { store: e.store, find: findIn(root) } });
    box.t = t;
    t.connectOnStart();
    const error = await t.supervisor.ensureOnline('greeter', t.main, t.sink).catch((caught: unknown) => caught);
    await box.stopping;
    expect(error).toEqual(new AgentStartFailed('greeter', 'the daemon is stopping'));
    expect(t.modelServer.served).toEqual([]);
    expect(t.phases.filter(([p]) => p === 'engine' || p === 'model_server')).toEqual([
      ['engine', 'llama-cpp-1.0.0 found'],
    ]);
  });

  it("download events: the store's lines are the launch's model events, in order, before the model is cached", async () => {
    const t = await setup();
    t.store.events = [
      'tiny-model: downloading 30 GiB in 2 files; 100 GiB free; no estimate yet',
      'tiny-model: 1 of 30 GiB',
    ];
    t.connectOnStart();
    await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    expect(t.phases.filter(([p]) => p === 'model')).toEqual([
      ['model', 'tiny-model: downloading 30 GiB in 2 files; 100 GiB free; no estimate yet'],
      ['model', 'tiny-model: 1 of 30 GiB'],
      ['model', 'tiny-model cached'],
    ]);
  });
});

// docs/plans/archive/model-builds.md R13, R26, R27 (A23's launch case, A28's call, A29's launch half): a launch granting a pack
// command with engineTool arguments ensures each argument's engine in its engine phase, the harness's by ensure and
// the pack's own by ensurePack; each call checks the tools again, its paths reaching the host server.
describe("a launch's and a call's engineTool engines (docs/plans/archive/model-builds.md R13, R26, R27)", () => {
  const FIXTURES = fileURLToPath(new URL('../fixtures/engines', import.meta.url));
  const fixture = async (name: string): Promise<Record<string, unknown>> =>
    JSON.parse(await readFile(join(FIXTURES, name), 'utf8')) as Record<string, unknown>;
  const RECORD_PATH = join(FIXTURES, 'analyses', 'fixture-release.md');
  /** The harness's engine `fixture-release`, listing the quantiser, beside the tree's own engines in `root`. */
  async function harnessEngines(root: string): Promise<void> {
    await cp(fileURLToPath(new URL('../../engines', import.meta.url)), join(root, 'engines'), { recursive: true });
    await writeFile(
      join(root, 'engines', 'fixture-release.json'),
      JSON.stringify({ ...(await fixture('fixture-release.json')), tools: ['quantize'] }),
    );
    await writeFile(join(root, 'engines', 'analyses', 'fixture-release.md'), await readFile(RECORD_PATH, 'utf8'));
  }
  /** The pack `trainer`: one host command, `quantise`, with one engineTool argument for each engine named. */
  async function trainer(home: string, args: Readonly<Record<string, string>>): Promise<InstalledModule> {
    const release = await fixture('fixture-release.json');
    const own = {
      ...release,
      id: 'tools-1.0.0',
      tools: ['quantize'],
      analysis: { ...(release['analysis'] as Record<string, unknown>), record: 'engines/analyses/tools-1.0.0.md' },
    };
    const lock = `torch==2.9.0 \\\n  --hash=sha256:${'a'.repeat(64)}\n`;
    const licences = [
      {
        distribution: 'torch',
        version: '2.9.0',
        licence: 'BSD-3-Clause',
        url: 'https://example.com/t',
        read: '2026-11-26',
      },
    ];
    return installedModule(
      home,
      {
        id: 'trainer',
        kind: 'TeamPack',
        version: '0.1.0',
        licence: { id: 'Apache-2.0', url: 'https://example.com/license', read: '2026-11-26' },
        hosts: [],
        secrets: [],
        cost: { model: 'local' },
        python: [
          {
            id: 'quant',
            mode: 'host',
            python: '3.14',
            lock: 'python/quant/requirements.lock',
            licences: 'python/quant/licences.json',
            memoryGiB: 4,
            serve: { entry: 'python/quant/serve.py' },
            job: { entry: 'python/quant/job.py' },
          },
        ],
        commands: [
          {
            name: 'quantise',
            description: 'Quantises.',
            classes: [],
            timeoutMs: 60_000,
            env: 'quant',
            prefix: [],
            arguments: Object.fromEntries(
              Object.entries(args).map(([name, engine]) => [
                name,
                { type: 'engineTool', engine, tool: 'quantize', description: `The quantiser of ${engine}.` },
              ]),
            ),
          },
          {
            // resource-scheduler R14, R16: a job command, started with jobs and never called.
            name: 'calibrate',
            description: 'Calibrates.',
            classes: [],
            // A job's own bound, 72 h (resource-scheduler R14): never a turn's, so extension-modules R34's message
            // bound does not apply to it; a recipe granting it still launches.
            timeoutMs: 259_200_000,
            env: 'quant',
            prefix: [],
            job: { gpu: false, resumable: true, diskGiB: 1, floorGiB: 2, peakGiB: 6 },
            arguments: {},
          },
        ],
      },
      {
        'team.json': '{}',
        'python/quant/requirements.lock': lock,
        'python/quant/licences.json': JSON.stringify(licences),
        'python/quant/serve.py': 'serve',
        'python/quant/job.py': 'job',
        'engines/tools-1.0.0.json': JSON.stringify(own),
        'engines/analyses/tools-1.0.0.md': await readFile(RECORD_PATH, 'utf8'),
      },
    );
  }
  /**
   * A store recording each call, `<what> <pack>/<engine>`, answering each ensure as `found` or a build of 12 s (its
   * last build `last` s, when given); `ensurePackFails` rejects every ensurePack; `building` runs as a pack engine's
   * build begins and makes it wait, as LocalEngineStore does over the real runner, until the signal it was given aborts.
   * Every ensure must be given a signal, the supervisor's, recorded in `signals`.
   */
  function toolStore(
    answer: {
      readonly built?: readonly string[];
      readonly last?: number;
      readonly toolFails?: EngineFailed;
      readonly ensurePackFails?: EngineFailed;
      readonly building?: () => void;
    } = {},
  ) {
    const calls: string[] = [];
    const signals: AbortSignal[] = [];
    const made = (id: string, onBuilding?: (last: number | undefined) => void) => {
      if (!(answer.built ?? []).includes(id)) return { path: `/e/${id}`, status: 'found' as const, seconds: 0 };
      onBuilding?.(answer.last);
      return { path: `/e/${id}`, status: 'built' as const, seconds: 12 };
    };
    const given = (signal: AbortSignal | undefined): AbortSignal => {
      if (signal === undefined) throw new Error('an ensure given no signal: the daemon stop would not reach its build');
      signals.push(signal);
      return signal;
    };
    const store = {
      ensure: (engine: Engine, onBuilding?: (last: number | undefined) => void, signal?: AbortSignal) => {
        calls.push(`ensure /${engine.id}`);
        given(signal);
        return Promise.resolve(made(engine.id, onBuilding));
      },
      ensurePack: async (
        pack: string,
        engine: Engine,
        onBuilding?: (last: number | undefined) => void,
        signal?: AbortSignal,
      ) => {
        calls.push(`ensurePack ${pack}/${engine.id}`);
        const stop = given(signal);
        if (answer.ensurePackFails !== undefined) throw answer.ensurePackFails;
        if (answer.building !== undefined) {
          onBuilding?.(undefined);
          await new Promise((_resolve, reject) => {
            stop.addEventListener('abort', () => {
              reject(stop.reason as Error);
            });
            answer.building?.();
          });
        }
        return made(engine.id, onBuilding);
      },
      tool: (engine: Engine, name: 'quantize' | 'convert') => {
        calls.push(`tool /${engine.id} ${name}`);
        return Promise.resolve(`/e/${engine.id}/bin/llama-${name}`);
      },
      packTool: (pack: string, engine: Engine, name: 'quantize' | 'convert') => {
        calls.push(`packTool ${pack}/${engine.id} ${name}`);
        return answer.toolFails === undefined
          ? Promise.resolve(`/e/${pack}.${engine.id}/bin/llama-${name}`)
          : Promise.reject(answer.toolFails);
      },
    };
    return { calls, signals, store };
  }
  /**
   * A launch of `modules` granted, its store `e`, its host server recording each call's arguments in `served`. With
   * `noEngines` the daemon builds none; with `provider` the chat model is the enabled fixture_provider's; with
   * `chatEngine` the local chat model names that engine.
   */
  async function launching(
    e: ReturnType<typeof toolStore>,
    grant: readonly string[],
    args: Readonly<Record<string, string>> = { own: 'tools-1.0.0', shipped: 'fixture-release' },
    options: {
      readonly noEngines?: boolean;
      readonly provider?: boolean;
      readonly chatEngine?: string;
      readonly dataFolders?: NonNullable<AgentSupervisorProps['dataFolders']>;
    } = {},
  ) {
    const recipe = {
      ...FIXTURE_RECIPE,
      ...(options.provider === true ? { model: 'fixture_provider/small' } : {}),
      modules: [...grant],
      messageTimeoutMs: 60_000 + TURN_OVERHEAD_MS,
    };
    const root = await fixtureRoot(recipe);
    await harnessEngines(root);
    if (options.chatEngine !== undefined) {
      const file = join(root, 'catalogue', 'tiny-model.json');
      const tiny = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
      await writeFile(file, JSON.stringify({ ...tiny, engine: options.chatEngine }));
    }
    const home = await mkdtemp(join(tmpdir(), 'asha-engine-tools-'));
    const installed = new Map([['trainer', await trainer(home, args)]]);
    if (options.provider === true) {
      installed.set('fixture_provider', await installedModule(home, providerManifest()));
      await storeSecrets(home, 'fixture_provider', ['VENDOR_KEY']);
    }
    const served: unknown[] = [];
    const t = await setup(
      recipe,
      { tools: [] },
      {
        root,
        home,
        installed,
        hostBundlePresent: () => Promise.resolve(true),
        ...(options.noEngines === true ? {} : { engines: { store: e.store, find: findIn(root) } }),
        ...(options.dataFolders === undefined ? {} : { dataFolders: options.dataFolders }),
        pythonHostEnv: (plugin, envId) =>
          Promise.resolve({
            pack: plugin.manifest.id,
            env: envId,
            venv: '/venv',
            bundle: '/venv/Python.app',
            entry: '/serve.py',
            bundleId: 'fixture.bundle',
            memoryGiB: 4,
            models: [],
          }),
        pythonServer: {
          call: (_env, command, callArgs) => {
            served.push([command, callArgs]);
            return Promise.resolve({ exit_code: 0, stdout: '', stderr: '' });
          },
        },
      },
    );
    if (options.provider === true)
      expect(await t.supervisor.enableModule('fixture_provider', { conversation: 1, day: 5, month: 5 })).toEqual({
        ok: true,
      });
    t.connectOnStart();
    return { t, served };
  }
  /** The error a launch of `t`'s greeter ends with, and what it classifies as. */
  async function launchFailure(t: Awaited<ReturnType<typeof setup>>): Promise<[string, string]> {
    const error = await t.supervisor.ensureOnline('greeter', t.main, t.sink).then(
      () => new Error('the launch came online'),
      (caught: unknown) => caught as Error,
    );
    return [classify(error), error.message];
  }

  it("engine phase: a launch granting an engineTool command ensures each engine, the harness's by ensure and the pack's own by ensurePack, once each, after model and before model_server", async () => {
    const e = toolStore({ built: ['tools-1.0.0'] });
    const { t } = await launching(e, ['trainer/quantise']);
    await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    expect(t.phases.slice(0, 6)).toEqual([
      ['container_runtime', 'ready'],
      ['model', 'tiny-model cached'],
      ['engine', 'tools-1.0.0: building; no build yet on this machine'],
      ['engine', 'tools-1.0.0 built in 12 s'],
      ['engine', 'fixture-release found'],
      ['model_server', 'tiny-model serving'],
    ]);
    expect(e.calls).toEqual(['ensurePack trainer/tools-1.0.0', 'ensure /fixture-release']);
  });

  it("engine phase: each engine is ensured once, the chat model's own not again, and a build with a last one says how long it took", async () => {
    const e = toolStore({ built: ['tools-1.0.0'], last: 40 });
    const { t } = await launching(
      e,
      ['trainer/quantise'],
      { own: 'tools-1.0.0', shipped: 'fixture-release', again: 'fixture-release', mine: 'tools-1.0.0' },
      { chatEngine: 'fixture-release' },
    );
    await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    expect([e.calls, t.phases.filter(([p]) => p === 'engine')]).toEqual([
      ['ensure /fixture-release', 'ensurePack trainer/tools-1.0.0'],
      [
        ['engine', 'fixture-release found'],
        ['engine', 'tools-1.0.0: building; the last build here took 40 s'],
        ['engine', 'tools-1.0.0 built in 12 s'],
      ],
    ]);
  });

  it("engine stop: a daemon stop during a tool engine's build aborts the supervisor's signal ensurePack was given, and the launch ends with the stop's reason, nothing served (R24)", async () => {
    const box: { t?: Awaited<ReturnType<typeof setup>>; stopping?: Promise<void> } = {};
    const e = toolStore({
      building: () => {
        box.stopping = box.t?.supervisor.stopAll('daemon stopping');
      },
    });
    const { t } = await launching(e, ['trainer/quantise'], { own: 'tools-1.0.0' });
    box.t = t;
    const failure = await launchFailure(t);
    await box.stopping;
    expect(failure).toEqual(['agent_start', 'agent greeter did not come online: the daemon is stopping']);
    expect([e.calls, e.signals.map((signal) => [signal.aborted, (signal.reason as Error).message])]).toEqual([
      ['ensurePack trainer/tools-1.0.0'],
      [[true, 'the daemon is stopping']],
    ]);
    expect(t.modelServer.served).toEqual([]);
  });

  it("engine reason: a tool engine whose build fails ends the launch with the reason engine, the store's reason first, nothing served", async () => {
    const e = toolStore({ ensurePackFails: new EngineFailed('engine_build_failed', 'cmake --build exited 2') });
    const { t } = await launching(e, ['trainer/quantise'], { own: 'tools-1.0.0' });
    expect(await launchFailure(t)).toEqual(['engine', 'engine_build_failed: cmake --build exited 2']);
    expect(t.modelServer.served).toEqual([]);
  });

  it("engine phase: a launch whose chat model is a provider's ensures its tool engines too, with no model phase before them; and fails engine when one fails", async () => {
    const e = toolStore({ built: ['tools-1.0.0'] });
    const { t } = await launching(e, ['trainer/quantise'], undefined, { provider: true });
    await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    expect([e.calls, t.phases.filter(([p]) => p !== 'image')]).toEqual([
      ['ensurePack trainer/tools-1.0.0', 'ensure /fixture-release'],
      [
        ['container_runtime', 'ready'],
        ['engine', 'tools-1.0.0: building; no build yet on this machine'],
        ['engine', 'tools-1.0.0 built in 12 s'],
        ['engine', 'fixture-release found'],
      ],
    ]);
    const failing = toolStore({ ensurePackFails: new EngineFailed('engine_build_failed', 'cmake --build exited 2') });
    const { t: second } = await launching(failing, ['trainer/quantise'], undefined, { provider: true });
    expect(await launchFailure(second)).toEqual(['engine', 'engine_build_failed: cmake --build exited 2']);
  });

  it('module refused: a launch granting an engineTool command on a daemon that builds no engine is refused, naming the command', async () => {
    const e = toolStore();
    const { t } = await launching(e, ['trainer/quantise'], undefined, { noEngines: true });
    expect(await launchFailure(t)).toEqual([
      'module_refused',
      'greeter grants trainer__quantise, whose engineTool arguments name engines, and this daemon builds no engine',
    ]);
    expect(e.calls).toEqual([]);
  });

  it("module refused: a pack whose engines no longer check when the launch reads them is refused naming the pack and the file, never internal (the second short review's R1-RELIABILITY-001)", async () => {
    const e = toolStore();
    // llama-cpp-1.0.0, which the harness ships, lists no quantiser.
    const { t } = await launching(e, ['trainer/quantise'], { own: 'tools-1.0.0', bad: 'llama-cpp-1.0.0' });
    const [reason, message] = await launchFailure(t);
    expect([reason, message.replace(/^.*\/modules\/trainer\//, '<pack>/')]).toEqual([
      'module_refused',
      "<pack>/module.json: commands[0].arguments.bad.tool: the engine llama-cpp-1.0.0 lists no tool quantize (model-builds R26) — greeter grants trainer__quantise, and its pack trainer's engines do not check",
    ]);
    expect(e.calls).toEqual([]);
  });

  it('engine phase: a launch that does not grant the command ensures no engine and runs no build', async () => {
    const e = toolStore({ built: ['tools-1.0.0'] });
    const { t } = await launching(e, []);
    await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    expect([e.calls, t.phases.filter(([p]) => p === 'engine')]).toEqual([[], []]);
  });

  it("first need: with two engines in engines/, a launch whose model names one ensures that one alone (R21, A23's launch case)", async () => {
    const e = toolStore();
    const { t } = await launching(e, []);
    // The tree's llama-cpp-1.0.0 and llama-cpp-deepseek41-draft and the fixture's fixture-release are all in engines/;
    // the model names the first.
    expect([...(await new Definitions(t.root).engines()).keys()].sort(byCodeUnit)).toEqual([
      'fixture-release',
      'llama-cpp-1.0.0',
      'llama-cpp-deepseek41-draft',
    ]);
    const file = join(t.root, 'catalogue', 'tiny-model.json');
    const tiny = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
    await writeFile(file, JSON.stringify({ ...tiny, engine: 'llama-cpp-1.0.0' }));
    await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    expect(e.calls).toEqual(['ensure /llama-cpp-1.0.0']);
  });

  it("call: each engineTool argument's tool is checked again at the call, and its path is the host server's argument at its name", async () => {
    const e = toolStore();
    const { t, served } = await launching(e, ['trainer/quantise']);
    await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    e.calls.length = 0;
    const response = await t.supervisor.moduleCall(
      t.token(),
      { tool: 'trainer__quantise', arguments: {} },
      t.delivered(),
    );
    expect(response).toEqual({ status: 200, body: { ok: true, result: { exit_code: 0, stdout: '', stderr: '' } } });
    expect(e.calls).toEqual(['packTool trainer/tools-1.0.0 quantize', 'tool /fixture-release quantize']);
    expect(served).toEqual([
      [
        'quantise',
        { own: '/e/trainer.tools-1.0.0/bin/llama-quantize', shipped: '/e/fixture-release/bin/llama-quantize' },
      ],
    ]);
  });

  it('jobStart: a granted job is prepared with its environment and entry; a command not granted is 403, one not a job invalid_arguments (resource-scheduler R16)', async () => {
    const { t } = await launching(toolStore(), ['trainer/quantise', 'trainer/calibrate']);
    await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    const started = await t.supervisor.jobStart(t.token(), { module: 'trainer', command: 'calibrate', arguments: {} });
    if (!('prepared' in started)) throw new Error(JSON.stringify(started));
    expect([
      started.prepared.start.jobEntry.endsWith(join('trainer', 'python', 'quant', 'job.py')),
      started.prepared.start,
    ]).toEqual([
      true,
      {
        channel: t.main.name,
        startedBy: { recipe: 'greeter', handle: expect.any(String) as unknown },
        environment: {
          pack: 'trainer',
          env: 'quant',
          venv: '/venv',
          bundle: '/venv/Python.app',
          entry: '/serve.py',
          bundleId: 'fixture.bundle',
          memoryGiB: 4,
          models: [],
        },
        jobEntry: started.prepared.start.jobEntry,
        command: 'calibrate',
        timeoutMs: 259_200_000,
        gpu: false,
        peakGiB: 6,
        floorGiB: 2,
        diskGiB: 1,
        resumable: true,
        argumentsSha256: sha256('{}'),
        argumentsJson: '{}',
      },
    ]);
    expect(await t.supervisor.jobStart(t.token(), { module: 'trainer', command: 'quantise', arguments: {} })).toEqual({
      status: 200,
      body: { ok: false, reason: 'invalid_arguments', detail: 'quantise is not a job: call it with modules/call' },
    });
    expect(await t.supervisor.jobStart(t.token(), { module: 'trainer', command: 'fuse', arguments: {} })).toEqual({
      status: 403,
      body: { error: 'trainer/fuse is not a command recipe greeter grants', reason: 'module_forbidden' },
    });
  });

  it('call: a job command called through modules/call is refused invalid_arguments, nothing run (resource-scheduler R16)', async () => {
    const { t, served } = await launching(toolStore(), ['trainer/calibrate']);
    await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    expect(
      await t.supervisor.moduleCall(t.token(), { tool: 'trainer__calibrate', arguments: {} }, t.delivered()),
    ).toEqual({
      status: 200,
      body: { ok: false, reason: 'invalid_arguments', detail: 'calibrate is a job: start it with jobs' },
    });
    expect(served).toEqual([]);
  });

  it("jobCaller: the agent's channel, and its grant of a pack's command by module and command (resource-scheduler R24)", async () => {
    const { t } = await launching(toolStore(), ['trainer/quantise']);
    await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    const caller = t.supervisor.jobCaller(t.token());
    expect([
      caller.channel,
      caller.granted('trainer', 'quantise'),
      caller.granted('trainer', 'train'),
      caller.granted('other', 'quantise'),
    ]).toEqual([t.main.name, true, false, false]);
    expect(() => t.supervisor.jobCaller('not-a-token')).toThrow(AgentRequestInvalid);
  });

  it("jobCaller's collect: the job's command's write paths by the agent's own grant, logged job.collected (resource-scheduler R29)", async () => {
    const { t, served } = await launching(toolStore(), ['trainer/calibrate']);
    await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    const outputs = [{ path: 'roots/work/out/r.txt', size: 2, sha256: 'a'.repeat(64) }];
    const record = { id: '9f3c2a7b1d4e5f60', channel: t.main.name, module: 'trainer', command: 'calibrate', outputs };
    const asked = vi.spyOn(t.modules.plugins, 'collectJob');
    const sealedOut = join(tmpdir(), 'no-sealed-out');
    const collected = await t.supervisor.jobCaller(t.token()).collect(record as unknown as JobRecord, {}, sealedOut);
    expect(collected).toEqual({ ok: true, paths: [] });
    expect(served).toEqual([]);
    // The request R29 names: this agent's handle, channel and grant of the job's command, its own roots, the
    // arguments given, the sealed output and the record's outputs (the late review's R1-TEST-001).
    const online = present(t.supervisor.list()[0], 'the greeter online');
    expect(asked.mock.calls).toHaveLength(1);
    const request = present(asked.mock.calls[0], 'the collect asked')[0];
    expect({
      ...request,
      plugin: request.plugin.manifest.id,
      command: request.command.name,
      abandon: request.abandon.aborted,
    }).toEqual({
      agent: online.handle,
      channel: t.main.name,
      plugin: 'trainer',
      command: 'calibrate',
      arguments: {},
      roots: [],
      // A recipe launched alone is a member of no team space (model-training-team R29).
      spaces: [],
      consequential: false,
      abandon: false,
      sealedOut,
      outputs,
    });
    expect(logged(t.logger, 'job.collected').map((e) => [e.level, e.fields])).toEqual([
      ['info', { job: record.id, channel: t.main.name, paths: [] }],
    ]);
  });

  // The unit-test review of 0fc6b33e, R1-01: a member's call, job start and collect carry its own team spaces, read
  // from its launch — never [] for all, never every space of the team (model-training-team R29).
  it("a team member's call, job start and collect carry exactly its own team spaces, never another member's (model-training-team R29)", async () => {
    const { t } = await launching(toolStore({ built: ['tools-1.0.0'] }), ['trainer/quantise', 'trainer/calibrate']);
    const recipe = await readFile(join(t.root, 'recipes', 'greeter.json'), 'utf8');
    const dir = join(t.root, 'teams', 'crew');
    await mkdir(dir, { recursive: true });
    const members = [
      { name: 'red', recipe: 'red.json' },
      { name: 'blue', recipe: 'blue.json' },
    ];
    await writeFile(
      join(dir, 'team.json'),
      JSON.stringify({
        id: 'crew',
        description: 'A crew.',
        entry: 'red',
        members,
        spaces: [
          { name: 'train', members: ['red'], bytes: 4_096, entries: 10 },
          { name: 'eval', members: ['red'], bytes: 2_048, entries: 5 },
          { name: 'intake', members: ['blue'], bytes: 1_024, entries: 3 },
        ],
      }),
    );
    for (const m of members)
      await writeFile(join(dir, m.recipe), JSON.stringify({ ...JSON.parse(recipe), id: m.name }));
    await t.supervisor.launchTeam('crew', t.main, {
      member: () => undefined,
      phase: () => undefined,
      announced: () => undefined,
      launched: () => undefined,
      teamLaunched: () => undefined,
      resent: () => undefined,
    });
    const call = vi.spyOn(t.modules.plugins, 'call');
    const job = vi.spyOn(t.modules.plugins, 'jobArguments');
    const collect = vi.spyOn(t.modules.plugins, 'collectJob');
    const record = (channel: string) => ({
      id: '9f3c2a7b1d4e5f60',
      channel,
      module: 'trainer',
      command: 'calibrate',
      outputs: [],
    });
    for (const i of [0, 1]) {
      await t.supervisor.moduleCall(t.token(i), { tool: 'trainer__quantise', arguments: {} }, t.delivered());
      await t.supervisor.jobStart(t.token(i), { module: 'trainer', command: 'calibrate', arguments: {} });
      await t.supervisor
        .jobCaller(t.token(i))
        .collect(record(t.main.name) as unknown as JobRecord, {}, join(tmpdir(), 'no-sealed-out'));
    }
    const spacesOf = (spy: { mock: { calls: readonly (readonly [{ readonly spaces?: readonly string[] }])[] } }) =>
      spy.mock.calls.map(([request]) => request.spaces);
    // In team.json's order of the spaces the member is in, and only those.
    expect([spacesOf(call), spacesOf(job), spacesOf(collect)]).toEqual([
      [['train', 'eval'], ['intake']],
      [['train', 'eval'], ['intake']],
      [['train', 'eval'], ['intake']],
    ]);
  });

  // The unit-test review of R20/R21, R1-SEM-002: a data folder team member's job start and collect are given the
  // folder's root job for a job of its team's own pack's command, and no such root for a job of another pack's.
  it("a data folder team member's job start and collect carry the folder's root job for its own pack's command alone (model-training-team R21)", async () => {
    const gateHome = await realpath(await mkdtemp(join(tmpdir(), 'asha-gate-home-')));
    const userHome = await realpath(await mkdtemp(join(tmpdir(), 'asha-user-home-')));
    const folder = await realpath(await mkdtemp(join(tmpdir(), 'asha-job-folder-')));
    await writeFile(
      join(gateHome, 'folders.json'),
      `${JSON.stringify({ recipes: {}, teams: {}, dataFolders: { crew: folder } })}\n`,
      { mode: 0o600 },
    );
    const gate = new DataFolderGate({ ashaHome: gateHome, home: userHome, locks: new FolderLocks() });
    const { t } = await launching(toolStore({ built: ['tools-1.0.0'] }), ['trainer/calibrate'], undefined, {
      dataFolders: gate,
    });
    const recipe = await readFile(join(t.root, 'recipes', 'greeter.json'), 'utf8');
    const dir = join(t.root, 'teams', 'crew');
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, 'team.json'),
      JSON.stringify({
        id: 'crew',
        description: 'A crew.',
        entry: 'red',
        members: [{ name: 'red', recipe: 'red.json' }],
        dataFolder: true,
      }),
    );
    await writeFile(join(dir, 'red.json'), JSON.stringify({ ...JSON.parse(recipe), id: 'red' }));
    // The team's pack as the definitions name it: trainer, whose command the job runs, then another pack.
    let packId = 'trainer';
    const packOfTeam = vi
      .spyOn(Definitions.prototype, 'packOfTeam')
      .mockImplementation(() => ({ id: packId, manifest: { kind: 'TeamPack' }, dir }) as unknown as PackRoot);
    const job = vi.spyOn(t.modules.plugins, 'jobArguments');
    const collect = vi.spyOn(t.modules.plugins, 'collectJob');
    const sink = {
      member: () => undefined,
      phase: () => undefined,
      announced: () => undefined,
      launched: () => undefined,
      teamLaunched: () => undefined,
      resent: () => undefined,
    };
    const run = async (i: number): Promise<void> => {
      await t.supervisor.jobStart(t.token(i), { module: 'trainer', command: 'calibrate', arguments: {} });
      const record = { id: '9f3c2a7b1d4e5f60', channel: t.main.name, module: 'trainer', command: 'calibrate' };
      await t.supervisor
        .jobCaller(t.token(i))
        .collect({ ...record, outputs: [] } as unknown as JobRecord, {}, join(tmpdir(), 'no-sealed-out'));
    };
    try {
      await t.supervisor.launchTeam('crew', t.main, sink);
      await run(0);
      await t.supervisor.stopChannel('main', 'cli', () => undefined);
      packId = 'other_pack';
      await t.supervisor.launchTeam('crew', t.main, sink);
      await run(1);
    } finally {
      packOfTeam.mockRestore();
    }
    const rootsOf = (spy: { mock: { calls: readonly (readonly [{ readonly roots: readonly unknown[] }])[] } }) =>
      spy.mock.calls.map(([request]) => request.roots);
    const own = [{ name: 'job', host: folder, mode: 'read' }];
    expect([rootsOf(job), rootsOf(collect)]).toEqual([
      [own, []],
      [own, []],
    ]);
  });

  it('call: a tool that fails its check answers engine before anything runs; a call giving the argument a value is refused', async () => {
    const e = toolStore({
      toolFails: new EngineFailed('engine_binary_mismatch', 'the quantiser of tools-1.0.0 has another sha256'),
    });
    const { t, served } = await launching(e, ['trainer/quantise'], { own: 'tools-1.0.0' });
    await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    const parent = t.delivered();
    expect(await t.supervisor.moduleCall(t.token(), { tool: 'trainer__quantise', arguments: {} }, parent)).toEqual({
      status: 200,
      body: {
        ok: false,
        reason: 'engine',
        detail: 'engine_binary_mismatch: the quantiser of tools-1.0.0 has another sha256',
      },
    });
    expect(
      await t.supervisor.moduleCall(
        t.token(),
        { tool: 'trainer__quantise', arguments: { own: '/usr/bin/true' } },
        parent,
      ),
    ).toEqual({
      status: 400,
      body: {
        error:
          "trainer__quantise: argument own is an engineTool argument: its value is the daemon's, never a call's (model-builds R26)",
        reason: 'bad_request',
      },
    });
    expect(served).toEqual([]);
  });
});

/** The engine files of `root`'s engines/ by id, as the daemon's start composes it. */
function findIn(root: string): (id: string) => Promise<Engine> {
  const definitions = new Definitions(root);
  return async (id) => present((await definitions.engines()).get(id), `the engine ${id}`);
}

describe('AgentSupervisor.ensureOnline', () => {
  let t: Awaited<ReturnType<typeof setup>>;
  beforeEach(async () => {
    t = await setup();
  });

  it('runs every phase in order and resolves once the agent has joined and announced itself', async () => {
    t.connectOnStart();

    const agent = await t.supervisor.ensureOnline('greeter', t.main, t.sink);

    expect(agent.handle).toBe('greet-1');
    expect(agent.channel).toBe('main');
    expect(t.phases).toEqual([
      ['container_runtime', 'ready'],
      ['model', 'tiny-model cached'],
      ['model_server', 'tiny-model serving'],
      ['image', 'asha-image-greeter-image built'],
    ]);
    // The greeting is the channel's first message: the injected counter's m1.
    expect(t.announcements).toEqual([
      {
        id: 'm1',
        channel: 'main',
        conversation: null,
        from: 'greet-1',
        to: null,
        kind: 'status',
        text: 'Hi',
        at: '2026-09-26T00:00:00.000Z',
      },
    ]);
    expect(t.store.ensured).toEqual(['tiny-model']);
    expect(t.modelServer.served).toEqual(['tiny-model']);
    expect(t.runtime.images.map((i) => i.repository)).toEqual(['asha-image-greeter-image']);
    expect(t.runtime.starts).toHaveLength(1);
    const spec = present(t.runtime.starts[0], 't.runtime.starts[0]');
    expect(spec.name).toMatch(/^asha-main-greeter-[0-9a-f]{6}$/);
    expect(agent.container).toBe(spec.name);
    // The container runs the exact tag ensureImage made sure of: the repository and the source digest (D23).
    const image0 = present(t.runtime.images[0], 't.runtime.images[0]');
    expect(spec.image).toBe(`asha-image-greeter-image:${image0.sourceDigest.slice('sha256:'.length)}`);
    expect(spec.image).toMatch(/^asha-image-greeter-image:[0-9a-f]{64}$/);
    expect(spec.logFile).toBe(join(t.home, 'logs', 'agents', `${spec.name}.log`));
    expect(Object.keys(spec.env).sort(byCodeUnit)).toEqual(['ASHA_AGENT_TOKEN', 'ASHA_URL', 'TZ']);
    expect(spec.env['ASHA_URL']).toBe('http://host.test:4321');
    // The host's zone, so the agent's clock reads the server's local date (the owner, 2026-12-19; time-zone.ts).
    expect(spec.env['TZ']).toBe(new Intl.DateTimeFormat('en-US').resolvedOptions().timeZone);
    expect(spec.env['ASHA_AGENT_TOKEN']).toMatch(/^[0-9a-f]{64}$/);
    expect(t.supervisor.isAgentToken(t.token())).toBe(true);
    expect(t.supervisor.list()).toEqual([
      { handle: 'greet-1', channel: 'main', recipe: 'greeter', image: 'greeter-image' },
    ]);
    expect(t.main.handles()).toEqual(['greet-1']);
    // Everything the runtime was asked, in order, and nothing else: one launch, its container started, none stopped.
    const volume = 'asha-abcd1234-0123abcd-main';
    expect(t.runtime.calls).toEqual(firstLaunchCalls('main', spec));
    expect(t.runtime.stops).toEqual([]);
    // Every line the launch logged, whole and in order, and none at warn or error. The staging's time and each of
    // its phases' is 0 on the file's fake clock; the host's load when it staged is os.loadavg()'s three averages, the
    // host's own; the daemon's event-loop delay and garbage collection over the staging are its own, and the fakes
    // stage no agent packages (debt D322).
    expect(t.logger.entries).toEqual([
      { level: 'info', event: 'channel.user_online', fields: { channel: 'main', user: 'user-1' } },
      {
        level: 'info',
        event: 'image.staged',
        fields: {
          image: 'greeter-image',
          ms: 0,
          phasesMs: { sources: 0, digest: 0, materialize: 0 },
          agentPackages: { files: 0, bytes: 0 },
          eventLoopDelayMs: { max: expect.any(Number) as number, mean: expect.any(Number) as number },
          gc: { count: expect.any(Number) as number, ms: expect.any(Number) as number },
          loadavg: [expect.any(Number), expect.any(Number), expect.any(Number)],
        },
      },
      { level: 'info', event: 'files.space_created', fields: { channel: 'main', volume } },
      {
        level: 'info',
        event: 'agent.starting',
        fields: {
          channel: 'main',
          recipe: 'greeter',
          image: 'greeter-image',
          tag: spec.image,
          container: spec.name,
          member: null,
          documents: [],
        },
      },
      { level: 'info', event: 'channel.joined', fields: { channel: 'main', handle: 'greet-1' } },
      {
        level: 'info',
        event: 'agent.connected',
        fields: { handle: 'greet-1', asked: 'greet', channel: 'main', container: spec.name, logFile: spec.logFile },
      },
      {
        level: 'info',
        event: 'channel.status',
        fields: { channel: 'main', from: 'greet-1', conversation: null, text: 'Hi' },
      },
      { level: 'info', event: 'agent.online', fields: { handle: 'greet-1', channel: 'main', container: spec.name } },
    ]);
    const staged = present(logged(t.logger, 'image.staged')[0], 'the image.staged line').fields['loadavg'];
    expect((staged as number[]).every((n) => Number.isFinite(n) && n >= 0)).toBe(true);
  });

  it('reuses the agent already online for the recipe on that channel', async () => {
    t.connectOnStart();
    const first = await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    t.phases.length = 0;
    const calls = [...t.runtime.calls];
    const entries = t.logger.entries.length;

    const second = await t.supervisor.ensureOnline('greeter', t.main, t.sink);

    expect(second).toEqual(first);
    expect(t.phases).toEqual([['agent', 'greet-1 already online on main']]);
    expect(t.runtime.starts).toHaveLength(1);
    expect(t.runtime.readyCalls).toBe(1);
    // Reused, nothing else: no call on the runtime, no model or image made sure of again, no line logged.
    expect(t.runtime.calls).toEqual(calls);
    expect([t.store.ensured, t.modelServer.served, t.runtime.images.length]).toEqual([
      ['tiny-model'],
      ['tiny-model'],
      1,
    ]);
    expect(t.logger.entries.slice(entries)).toEqual([]);
  });

  it('brings a separate agent online for the same recipe on another channel', async () => {
    t.connectOnStart();
    await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    const lab = await t.supervisor.ensureOnline('greeter', t.channels.get('lab'), t.sink);

    expect(lab.handle).toBe('greet-1');
    expect(lab.channel).toBe('lab');
    expect(t.runtime.starts.map((s) => s.name)).toEqual([
      expect.stringMatching(/^asha-main-greeter-/),
      expect.stringMatching(/^asha-lab-greeter-/),
    ]);
    expect(t.supervisor.list().map((a) => `${a.channel}/${a.handle}`)).toEqual(['lab/greet-1', 'main/greet-1']);
    // Two launches, each its own, each with its channel's own space; none stopped, no line at warn or error.
    const start = (i: number) => present(t.runtime.starts[i], `t.runtime.starts[${String(i)}]`);
    expect(t.runtime.calls).toEqual([...firstLaunchCalls('main', start(0)), ...firstLaunchCalls('lab', start(1))]);
    expect([t.runtime.stops, t.logger.events('warn'), t.logger.events('error')]).toEqual([[], [], []]);
  });

  it('shares one launch between concurrent requests for the same recipe and channel', async () => {
    t.connectOnStart();
    const [a, b] = await Promise.all([
      t.supervisor.ensureOnline('greeter', t.main, t.sink),
      t.supervisor.ensureOnline('greeter', t.main, t.quiet),
    ]);
    expect(b).toEqual(a);
    expect(t.runtime.starts).toHaveLength(1);
    // One launch, whole: the runtime made ready once, one model, one image, one space, one container, nothing stopped.
    expect(t.runtime.calls).toEqual(firstLaunchCalls('main', present(t.runtime.starts[0], 't.runtime.starts[0]')));
    expect([t.store.ensured, t.modelServer.served, t.runtime.images.length]).toEqual([
      ['tiny-model'],
      ['tiny-model'],
      1,
    ]);
    expect([t.runtime.stops, t.logger.events('warn'), t.logger.events('error')]).toEqual([[], [], []]);
    expect(t.logger.events('info').filter((e) => e === 'agent.starting' || e === 'agent.online')).toEqual([
      'agent.starting',
      'agent.online',
    ]);
  });

  it("says a log it cannot read in the tail's place, and logs agent.log_read_failed (the code review's round 4, R4-DESIGN-007)", async () => {
    t.runtime.onStart = (spec) => {
      queueMicrotask(() => {
        t.runtime.exit(spec.name, 1);
      });
    };
    const error = await t.supervisor.ensureOnline('greeter', t.main, t.sink).catch((e: unknown) => e);
    const { name, logFile } = present(t.runtime.starts[0], 't.runtime.starts[0]');
    // The start's own failure, whole — its class, container, message and tail: the unread log said in the tail's place.
    expect(error).toEqual(
      new AgentStartFailed(
        name,
        `container exited with code 1 before coming online; its log: ${logFile}`,
        `(could not read ${logFile}: ENOENT: no such file or directory, open '${logFile}')`,
      ),
    );
    const read = t.logger.entries.filter((e) => e.event === 'agent.log_read_failed');
    expect(read.map((e) => [e.level, e.fields['logFile'], String(e.fields['error'])])).toEqual([
      ['warn', logFile, `Error: ENOENT: no such file or directory, open '${logFile}'`],
    ]);
    // The failed container killed, once, after its start: nothing else asked of the runtime.
    expect(t.runtime.calls).toEqual([
      ...firstLaunchCalls('main', present(t.runtime.starts[0], 't.runtime.starts[0]')),
      `stop ${name} kill`,
    ]);
    expect([t.runtime.stops, t.runtime.stopModes]).toEqual([[name], ['kill']]);
  });

  it('fails naming the log file when the container exits before connecting; the tail rides on the error for the launching command alone (agent-persistence R15)', async () => {
    t.runtime.onStart = (spec) => {
      queueMicrotask(() => {
        void (async () => {
          await appendFile(spec.logFile, 'pass: zora asked\n');
          t.runtime.exit(spec.name, 1);
        })();
      });
    };

    const error = await t.supervisor.ensureOnline('greeter', t.main, t.sink).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(AgentStartFailed);
    const start0 = present(t.runtime.starts[0], 't.runtime.starts[0]');
    const logFile = start0.logFile;
    expect((error as Error).message).toBe(
      `agent ${start0.name} did not come online: container exited with code 1 before coming online; its log: ${logFile}`,
    );
    // The tail is the launching command's to show (its ✗ line), in a field of its own: no log event embeds it.
    expect((error as AgentStartFailed).tail).toBe('pass: zora asked');
    expect(classify(error)).toBe('agent_start');
    expect(t.supervisor.list()).toEqual([]);
    expect(t.logger.events('error')).toEqual(['agent.exited_unexpectedly']);
    // Said once, at error, whole: no handle (it never connected), its container, its exit code and log, never quoted.
    expect(logged(t.logger, 'agent.exited_unexpectedly')).toEqual([
      {
        level: 'error',
        event: 'agent.exited_unexpectedly',
        fields: {
          handle: null,
          container: start0.name,
          code: 1,
          logFile,
          error: new Error(`container exited with code 1; its log: ${logFile}`),
        },
      },
    ]);
    expect(JSON.stringify(t.logger.entries)).not.toContain('zora');
    // The failed container killed, once, after its start: nothing else asked of the runtime.
    expect(t.runtime.calls).toEqual([...firstLaunchCalls('main', start0), `stop ${start0.name} kill`]);
    expect([t.runtime.stops, t.runtime.stopModes]).toEqual([[start0.name], ['kill']]);
  });

  it('stops a container that does not connect within the recipe bound', async () => {
    const quick = await setup({ ...FIXTURE_RECIPE, startupTimeoutMs: 50 });

    let settled = false;
    const failing = quick.supervisor
      .ensureOnline('greeter', quick.main, quick.sink)
      .catch((e: unknown) => e)
      .finally(() => (settled = true));
    await until(() => {
      expect(quick.runtime.starts).toHaveLength(1);
    });
    // The bound counts on the fake clock from the container's start: 1 ms short of it, the container still runs.
    await vi.advanceTimersByTimeAsync(49);
    expect([settled, quick.runtime.stops]).toEqual([false, []]);
    await vi.advanceTimersByTimeAsync(1);
    const error = await failing;

    const name = present(quick.runtime.starts[0], 'quick.runtime.starts[0]').name;
    // Its failure whole, no tail: a bound passed has no log worth showing. The container is killed, not drained:
    // awaitOnline kills it either way (it never came online, so there is no work of its own to finish).
    expect(error).toEqual(new AgentStartFailed(name, 'not online within 50 ms'));
    expect([quick.runtime.stops, quick.runtime.stopModes]).toEqual([[name], ['kill']]);
  });

  it('confines the container to the daemon port before starting it: ensureReady gets that port (R10)', async () => {
    t.connectOnStart();
    await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    expect(t.runtime.readyPorts).toEqual([4321]);
    expect(t.runtime.starts).toHaveLength(1);
    // Confined first: ensureReady is the launch's first call on the runtime, before its space and its start.
    expect(t.runtime.calls).toEqual(firstLaunchCalls('main', present(t.runtime.starts[0], 't.runtime.starts[0]')));
    expect([t.runtime.stops, t.logger.events('error')]).toEqual([[], []]);
  });

  it('a launch whose image was pruned between ensureImage and its create fails once, naming ImageGone, and never retries: one ensureImage, one start (debt-paydown-2 R5, A4)', async () => {
    t.connectOnStart();
    const tag = `asha-image-greeter:${'a'.repeat(64)}`;
    t.runtime.failStartWith = new ImageGone(tag);

    const error = await t.supervisor.ensureOnline('greeter', t.main, t.sink).catch((e: unknown) => e);

    expect(error).toEqual(
      new AgentStartFailed(
        present(t.runtime.starts[0], 't.runtime.starts[0]').name,
        `container failed: image ${tag} was removed while this launch was starting (an image prune of another asha server); launch again to rebuild it`,
      ),
    );
    expect(t.runtime.images).toHaveLength(1);
    expect(t.runtime.starts).toHaveLength(1);
    expect(t.supervisor.list()).toEqual([]);
    const start = present(t.runtime.starts[0], 't.runtime.starts[0]');
    // The failed container killed, once, after its start: nothing else asked of the runtime.
    expect(t.runtime.calls).toEqual([...firstLaunchCalls('main', start), `stop ${start.name} kill`]);
    expect([t.runtime.stops, t.runtime.stopModes]).toEqual([[start.name], ['kill']]);
  });

  it('fails the launch and starts no container when the runtime cannot confine it (A13)', async () => {
    t.connectOnStart();
    t.runtime.readyError = new ContainerIsolationFailed('rule install', 'iptables-restore: line 2 failed');

    const error = await t.supervisor.ensureOnline('greeter', t.main, t.sink).catch((e: unknown) => e);

    expect(error).toBe(t.runtime.readyError);
    expect(classify(error)).toBe('container_runtime');
    expect(t.runtime.readyPorts).toEqual([4321]);
    expect(t.runtime.starts).toEqual([]);
    expect(t.runtime.images).toEqual([]);
    expect(t.modelServer.served).toEqual([]);
    expect(t.phases).toEqual([]);
    expect(t.supervisor.list()).toEqual([]);
  });

  it('delivers the tools its recipe selects with the agent, for its welcome event (agent-tools R1, A1)', async () => {
    const two = [
      {
        name: 'count_words',
        description: 'Counts words.',
        parameters: { type: 'object', properties: {} },
        class: 'files',
        timeoutMs: 50,
      },
      {
        name: 'summarise',
        description: 'Summarises.',
        parameters: { type: 'object', properties: {} },
        class: 'files',
        timeoutMs: 50,
      },
    ];
    const u = await setup({ ...FIXTURE_RECIPE, tools: ['count_words', 'read_file'] }, { tools: two });
    let connected: unknown;
    u.runtime.onStart = (spec) => {
      queueMicrotask(() => {
        const token = present(spec.env['ASHA_AGENT_TOKEN'], 'ASHA_AGENT_TOKEN env var');
        connected = u.supervisor.connect(token, 'greet', () => undefined);
        u.supervisor.post(token, { kind: 'status', text: 'Hi' });
      });
    };

    const agent = await u.supervisor.ensureOnline('greeter', u.main, u.sink);

    expect(agent.tools).toEqual(['count_words', 'read_file']);
    expect((connected as { tools: string[] }).tools).toEqual(['count_words', 'read_file']);
    // The selection travels in the welcome, never the environment (enterprise-targets R12).
    expect(Object.keys(present(u.runtime.starts[0], 'u.runtime.starts[0]').env).sort(byCodeUnit)).toEqual([
      'ASHA_AGENT_TOKEN',
      'ASHA_URL',
      'TZ',
    ]);
    // One launch, whole, and nothing else: no container stopped, no line at warn or error.
    expect(u.runtime.calls).toEqual(firstLaunchCalls('main', present(u.runtime.starts[0], 'u.runtime.starts[0]')));
    expect([u.runtime.stops, u.logger.events('warn'), u.logger.events('error')]).toEqual([[], [], []]);
  });

  it.each([
    [
      'an unknown tool',
      ['read_file', 'nope'],
      [],
      'unknown_tool',
      'selects tool "nope", which neither image "greeter-image" (images/greeter-image/image.json), the common tools, the selectable channel tools nor the decide tool declare',
    ],
    [
      'an image tool named like a common tool',
      ['read_file'],
      [
        {
          name: 'read_file',
          description: 'x',
          parameters: { type: 'object', properties: {} },
          class: 'files',
          timeoutMs: 50,
        },
      ],
      'name_conflict',
      'tool "read_file" is declared by both the common tools (the agent SDK) and image "greeter-image" (images/greeter-image/image.json)',
    ],
    [
      'a command tool',
      ['run'],
      [
        {
          name: 'run',
          description: 'x',
          parameters: { type: 'object', properties: {} },
          class: 'command',
          timeoutMs: 50,
        },
      ],
      'class_forbidden',
      'selects tool "run", which image "greeter-image" (images/greeter-image/image.json) declares with class "command": a tool that runs a command or reaches a network is never an image tool; make it a harness plugin module (docs/plans/archive/extension-modules.md R28–R33) and grant it',
    ],
    [
      'a network tool',
      ['fetch_url'],
      [
        {
          name: 'fetch_url',
          description: 'x',
          parameters: { type: 'object', properties: {} },
          class: 'network',
          timeoutMs: 50,
        },
      ],
      'class_forbidden',
      'selects tool "fetch_url", which image "greeter-image" (images/greeter-image/image.json) declares with class "network": a tool that runs a command or reaches a network is never an image tool; make it a harness plugin module (docs/plans/archive/extension-modules.md R28–R33) and grant it',
    ],
    [
      'twelve tools',
      [
        'list_files',
        'read_file',
        'write_file',
        'append_file',
        'blackboard_read',
        'blackboard_post',
        't1',
        't2',
        't3',
        't4',
        't5',
        't6',
      ],
      ['t1', 't2', 't3', 't4', 't5', 't6'].map((name) => ({
        name,
        description: 'x',
        parameters: { type: 'object', properties: {} },
        class: 'files',
        timeoutMs: 50,
      })),
      'too_many_tools',
      'selects 12 tools and grants 0 module tools: 12, over the limit of 11 (16 per model request, less 5 reserved for the 5 channel tools)',
    ],
  ])(
    'refuses %s in the recipe before anything starts: no runtime, model, image or container (A1, A2, A12)',
    async (_, tools, manifestTools, problem, detail) => {
      const u = await setup({ ...FIXTURE_RECIPE, tools }, { tools: manifestTools });
      u.connectOnStart();

      const error = await u.supervisor.ensureOnline('greeter', u.main, u.sink).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ToolSelectionInvalid);
      expect((error as ToolSelectionInvalid).problem).toBe(problem);
      expect((error as Error).message).toBe(`recipes/greeter.json: ${detail}`);
      expect(u.runtime.calls).toEqual([]);
      expect(u.runtime.images).toEqual([]);
      expect(u.store.ensured).toEqual([]);
      expect(u.modelServer.served).toEqual([]);
      expect(u.phases).toEqual([]);
    },
  );

  it('reports an unknown recipe without touching the runtime', async () => {
    const error = await t.supervisor.ensureOnline('nope', t.main, t.sink).catch((e: unknown) => e);
    expect(error).toEqual(new UnknownRecipe('nope'));
    expect((error as Error).message).toBe('no recipe named "nope" (no recipes/nope.json)');
    expect(t.runtime.readyCalls).toBe(0);
    expect(t.runtime.calls).toEqual([]);
  });
});

describe('AgentSupervisor lifecycle', () => {
  it.each([
    ['names singleConsult', { ...FIXTURE_RECIPE, singleConsult: true as const }, true, false, false, undefined],
    ['does not name it', FIXTURE_RECIPE, false, false, false, undefined],
    // docs/plans/archive/film-crew.md R3a: the member record carries selfDelivery, as it carries singleConsult.
    ['names selfDelivery', { ...FIXTURE_RECIPE, selfDelivery: true as const }, false, true, false, undefined],
    // docs/plans/archive/coding-team.md R27: and progressBound, so its statuses restart its bound.
    ['names progressBound', { ...FIXTURE_RECIPE, progressBound: true as const }, false, false, true, undefined],
    // The teams audit's PAT-0: and maxConsultsPerCallee, which the channel counts its consults by; absent otherwise.
    ['names maxConsultsPerCallee', { ...FIXTURE_RECIPE, maxConsultsPerCallee: 3 }, false, false, false, 3],
  ])(
    'joins an agent whose recipe %s as a channel member with that flag, beside nestedCalls, and describes it so (3d-modeler R15a)',
    async (_, recipe, singleConsult, selfDelivery, progressBound, maxConsultsPerCallee) => {
      const t = await setup(recipe);
      const join = vi.spyOn(t.main, 'join');
      t.connectOnStart();
      const agent = await t.supervisor.ensureOnline('greeter', t.main, t.sink);

      expect(join.mock.calls).toEqual([
        [
          'greet',
          {
            deliver: expect.any(Function) as (delivery: Delivery) => void,
            deliveryTimeoutMs: 2_000,
            topics: [],
            nestedCalls: false,
            singleConsult,
            selfDelivery,
            progressBound,
            noPass: false,
            ...(maxConsultsPerCallee === undefined ? {} : { maxConsultsPerCallee }),
          },
          { held: false },
        ],
      ]);
      // The cap is a key only when the recipe names one (toEqual alone would take an undefined one as absent).
      expect('maxConsultsPerCallee' in present(join.mock.calls[0], 'the join')[1]).toBe(
        maxConsultsPerCallee !== undefined,
      );
      expect(agent.singleConsult).toBe(singleConsult ? true : undefined);
      expect('singleConsult' in agent).toBe(singleConsult);
    },
  );

  it('takes an agent off the channel when its stream closes, and stops its container once no exit has come within RESTART_EXIT_WAIT_MS (patterns-phase-3 R11)', async () => {
    const t = await setup();
    t.connectOnStart();
    const agent = await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    const token = t.token();
    t.supervisor.disconnect(token);
    await vi.advanceTimersByTimeAsync(0);
    // Off the channel at once, as before; its container is not stopped before the wait for its exit has passed.
    expect(t.main.isMember(agent.handle)).toBe(false);
    expect(t.runtime.stops).toEqual([]);
    await vi.advanceTimersByTimeAsync(2_000);
    await new Promise((resolve) => setImmediate(resolve));

    expect(t.main.isMember(agent.handle)).toBe(false);
    expect(t.runtime.stops).toEqual([agent.container]);
    // It is ending already: it gets its grace to finish.
    expect(t.runtime.stopModes).toEqual(['drain']);
    expect(t.supervisor.list()).toEqual([]);
    expect(t.supervisor.isAgentToken(token)).toBe(false);
    expect(t.logger.events('error')).toEqual([]);
  });

  it('does not count a connected agent as online until it announces itself, and refuses other posts until then', async () => {
    const t = await setup();
    let token = '';
    let connected!: () => void;
    const joined = new Promise<void>((resolve) => (connected = resolve));
    t.runtime.onStart = (spec) => {
      queueMicrotask(() => {
        token = present(spec.env['ASHA_AGENT_TOKEN'], 'ASHA_AGENT_TOKEN env var');
        t.supervisor.connect(token, 'greet', () => undefined);
        connected();
      });
    };
    const pending = t.supervisor.ensureOnline('greeter', t.main, t.sink);
    await joined;

    expect(t.supervisor.list()).toEqual([]);
    expect(() => t.supervisor.post(token, { conversation: 'c', kind: 'output', text: 'x' })).toThrow(
      new AgentRequestInvalid('announce yourself with a status message before posting'),
    );
    t.supervisor.post(token, { kind: 'status', text: 'Hi' });
    // The agent it resolves to, whole: its handle and channel, the recipe and image as loaded, its container and log,
    // and an empty selection, guidance and grant (FIXTURE_RECIPE selects, documents and grants nothing).
    const { name, logFile } = present(t.runtime.starts[0], 't.runtime.starts[0]');
    expect(await pending).toEqual({
      handle: 'greet-1',
      channel: 'main',
      recipe: {
        ...FIXTURE_RECIPE,
        ladder: null,
        embeddingModel: null,
        documents: [],
        persist: [],
        modules: [],
        roots: [],
      },
      image: {
        name: 'greeter-image',
        dir: join(t.root, 'images', 'greeter-image'),
        repository: 'asha-image-greeter-image',
        manifest: { tools: [], answerTools: [], keepsMemory: false, eraseUser: false, stateSchema: null },
      },
      container: name,
      logFile,
      tools: [],
      guidance: [],
      modules: [],
      // Its chat model's window, which its welcome carries (docs/plans/archive/coding-agent.md R4).
      contextSize: 8192,
    });
    expect(t.supervisor.list()).toEqual([
      { handle: 'greet-1', channel: 'main', recipe: 'greeter', image: 'greeter-image' },
    ]);
  });

  it('refuses a second channel stream for the same agent, a token no running agent holds, and channel use before connecting', async () => {
    const t = await setup();
    t.connectOnStart();
    await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    expect(() => t.supervisor.connect(t.token(), 'greet', () => undefined)).toThrow(
      new AgentRequestInvalid('greet-1 already has a channel stream open'),
    );
    expect(() => t.supervisor.post('not-a-token', { conversation: 'c', kind: 'output', text: 'x' })).toThrow(
      new AgentRequestInvalid('token is not a running agent'),
    );
    // A running agent whose container has started and not yet connected: its token is a running agent's, and its
    // first post, the status that would announce it, is refused until it connects.
    t.runtime.onStart = () => undefined;
    const launching = t.supervisor.launchNew('greeter', t.main, t.quiet).catch((error: unknown) => error);
    await until(() => {
      expect(t.runtime.starts).toHaveLength(2);
    });
    expect(t.supervisor.isAgentToken(t.token(1))).toBe(true);
    expect(() => t.supervisor.post(t.token(1), { kind: 'status', text: 'Hi' })).toThrow(
      new AgentRequestInvalid('connect to the channel before using it'),
    );
    expect(t.main.handles()).toEqual(['greet-1']);
    await t.supervisor.stopAll('test done');
    await launching;
  });

  it("posts and acks on the agent's own channel under its handle", async () => {
    const t = await setup();
    t.connectOnStart();
    await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    const user = t.main.postToConversation({ from: 'user-1', kind: 'input', text: 'hi' });

    const reply = t.supervisor.post(
      t.token(),
      { conversation: user.conversation, kind: 'output', text: 'hello' },
      'd'.repeat(16),
    );
    t.supervisor.ack(t.token(), present(t.inbox[0], 't.inbox[0]').deliveryId);

    // The reply whole: the channel's ids count from m1 — the greeting, the user's input (its conversation, m2), its
    // delivery (m3) — so it is m4, to the user who asked and in that user's conversation, at the fixed clock's instant.
    expect(reply).toEqual({
      id: 'm4',
      channel: 'main',
      conversation: user.conversation,
      from: 'greet-1',
      to: 'user-1',
      user: 'user-1',
      kind: 'output',
      text: 'hello',
      at: '2026-09-26T00:00:00.000Z',
    });
    expect(user.conversation).toBe('m2');
    // The agent was handed the user's input once, and nothing else: in the conversation's trace, under its delivery's
    // span — the tracer's second span id, after the conversation's own.
    expect(t.inbox).toEqual([
      { deliveryId: 'm3', message: user, traceparent: `00-${traceIdFor(user.conversation)}-0000000000000002-01` },
    ]);
    expect(t.main.working(user.conversation)).toEqual([]);
  });

  it('stopHandle stops the agent with that handle on that channel only', async () => {
    const t = await setup();
    t.connectOnStart();
    const main = await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    await t.supervisor.ensureOnline('greeter', t.channels.get('lab'), t.sink);
    const before = t.runtime.calls.length;

    await t.supervisor.stopHandle('main', 'greet-1', 'held a delivery past its bound');

    // The one stop, and nothing else asked of the runtime: no start, no space removed, the lab agent untouched.
    expect(t.runtime.calls.slice(before)).toEqual([`stop ${main.container} kill`]);
    expect(t.runtime.stops).toEqual([main.container]);
    // A delivery-timeout offender is killed at once: the work a drain would wait for is what overran.
    expect(t.runtime.stopModes).toEqual(['kill']);
    // The stop's own exit, whole: the handle, its container and the kill's exit code.
    expect(logged(t.logger, 'agent.exited')).toEqual([
      { level: 'info', event: 'agent.exited', fields: { handle: 'greet-1', container: main.container, code: 137 } },
    ]);
    expect(t.logger.events('error')).toEqual([]);
    expect(t.supervisor.list().map((a) => `${a.channel}/${a.handle}`)).toEqual(['lab/greet-1']);
  });

  it('stopAll drains every running agent, then launches nothing more', async () => {
    const t = await setup();
    t.connectOnStart();
    const agent = await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    const before = t.runtime.calls.length;
    await t.supervisor.stopAll('daemon stopping');
    // The one drain, with AGENT_STOP_GRACE_MS, 2,230 s, and nothing else.
    expect(t.runtime.calls.slice(before)).toEqual([`stop ${agent.container} drain 2230`]);
    expect(t.runtime.stops).toEqual([agent.container]);
    expect(t.runtime.stopModes).toEqual(['drain']);

    // A launch reaching the container step after the stop began starts no container.
    await expect(t.supervisor.launchNew('greeter', t.main, t.quiet)).rejects.toThrow(
      new AgentStartFailed('greeter', 'the daemon is stopping'),
    );
    expect(t.runtime.starts).toHaveLength(1);
    // The refused launch asked the runtime nothing more after the drain.
    expect(t.runtime.calls.slice(before)).toEqual([`stop ${agent.container} drain 2230`]);
    expect(t.supervisor.list()).toEqual([]);
  });

  it('logs at error an agent killed at the end of its stop grace, naming its grace and its log file, never quoting it: it neither finished nor reported its work', async () => {
    const t = await setup();
    t.connectOnStart();
    const agent = await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    await appendFile(agent.logFile, 'pass: zora asked\n');
    t.runtime.onStop = (name) => {
      t.runtime.exit(name, 137);
      return Promise.resolve();
    };
    const before = t.runtime.calls.length;

    await t.supervisor.stopAll('daemon stopping');

    // The one drain, with AGENT_STOP_GRACE_MS, 2,230 s, and nothing else asked of the runtime.
    expect([t.runtime.calls.slice(before), t.runtime.stops, t.runtime.stopModes]).toEqual([
      [`stop ${agent.container} drain 2230`],
      [agent.container],
      ['drain'],
    ]);
    // The one error line, whole: its handle, container, the kill's exit code, its log file and why.
    expect(t.logger.entries.filter((e) => e.level === 'error')).toEqual([
      {
        level: 'error',
        event: 'agent.stop_killed',
        fields: {
          handle: 'greet-1',
          container: agent.container,
          code: 137,
          logFile: agent.logFile,
          error: new Error(`killed 2230 s after SIGTERM, before it exited by itself; its log: ${agent.logFile}`),
        },
      },
    ]);
    expect(JSON.stringify(t.logger.entries)).not.toContain('zora');
  });

  it('forwards a chat to the model endpoint with the merged sampling settings and logs it', async () => {
    const t = await setup();
    t.connectOnStart();
    await t.supervisor.ensureOnline('greeter', t.main, t.sink);

    const response = await t.supervisor.chat(
      t.token(),
      { messages: [{ role: 'user', content: 'hi' }], maxTokens: 8 },
      t.delivered(),
      OPEN,
    );
    await storeSettled();

    expect(response).toEqual({ ok: true, text: 'hello', toolCalls: [] });
    // The chat, then — the recipe's first answered call on this server — the prompt-store request (D44).
    expect(t.modelFetch.requests.map((r) => r.url)).toEqual([
      'http://127.0.0.1:9999/v1/chat/completions',
      'http://127.0.0.1:9999/tokenize',
      'http://127.0.0.1:9999/completion',
    ]);
    expect(t.modelFetch.bodies()).toEqual([
      // The recipe's temperature 0 wins over the catalogue's 0.5; the rest of the catalogue defaults stay.
      {
        temperature: 0,
        chat_template_kwargs: FIXTURE_CHAT_DEFAULTS.chat_template_kwargs,
        model: 'tiny-model',
        messages: [{ role: 'user', content: 'hi' }],
        max_tokens: 8,
        stream: true,
        stream_options: { include_usage: true },
        return_progress: true,
      },
      { content: '.' },
      { prompt: [13], n_predict: 1 },
    ]);
    // One model.chat per successful call, carrying the server's prompt token counts (prompt-prefix R10, A6) and the
    // stream's own figures (model-streaming R8): the opening, two content, the finish and the usage chunk.
    // Its duration and first chunk are 0: every clock here is the file's fake one, which no await moves.
    expect(logged(t.logger, 'model.chat')).toEqual([
      {
        level: 'info',
        event: 'model.chat',
        fields: {
          handle: 'greet-1',
          channel: 'main',
          model: 'tiny-model',
          ms: 0,
          ttfcMs: 0,
          chunks: 5,
          promptTokens: 1893,
          completionTokens: 2,
          cachedTokens: 1790,
          images: 0,
          audio: 0,
          toolCalls: [],
        },
      },
    ]);
    // The counts stay in the daemon: the agent's ChatResponse carries neither.
    expect(Object.keys(response)).toEqual(['ok', 'text', 'toolCalls']);
  });

  it('fails a 2xx chat without the prompt token counts as bad_response, logged as a failure, not model.chat (prompt-prefix R10)', async () => {
    const t = await setup();
    t.connectOnStart();
    await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    const unpinned = new FakeFetch(() =>
      sseResponse({ content: ['hello'], usage: { prompt_tokens: 12, completion_tokens: 1 } }),
    );
    (t.supervisor as unknown as { props: { fetch: typeof fetch } }).props.fetch = unpinned.fetch;

    const response = await t.supervisor.chat(
      t.token(),
      { messages: [{ role: 'user', content: 'hi' }], maxTokens: 8 },
      t.delivered(),
      OPEN,
    );

    expect(response).toEqual({
      ok: false,
      reason: 'bad_response',
      detail: 'usage.prompt_tokens_details.cached_tokens is not a non-negative integer: null',
    });
    // One chat request, and no prompt-store request after it: a failed call stores nothing (D44).
    expect(unpinned.requests.map((r) => r.url)).toEqual(['http://127.0.0.1:9999/v1/chat/completions']);
    expect(unpinned.bodies()).toEqual([HI_CHAT_BODY]);
    expect(t.logger.events('error')).toEqual(['model.chat_failed']);
    // The failure, whole: the call's handle, channel and model, the stream's figures as far as it got — the opening,
    // one content, the finish and the usage chunk, whose counts the server gave without the cached ones — its reason
    // and the failure itself; its duration and first chunk 0 on the file's fake clock.
    expect(logged(t.logger, 'model.chat_failed')).toEqual([
      {
        level: 'error',
        event: 'model.chat_failed',
        fields: {
          handle: 'greet-1',
          channel: 'main',
          model: 'tiny-model',
          ms: 0,
          ttfcMs: 0,
          chunks: 4,
          promptTokens: null,
          completionTokens: null,
          cachedTokens: null,
          reason: 'bad_response',
          error: new Error(
            'bad_response: usage.prompt_tokens_details.cached_tokens is not a non-negative integer: null',
          ),
        },
      },
    ]);
    expect(t.logger.entries.filter((e) => e.event === 'model.chat')).toEqual([]);
  });

  it('bounds a chat’s maxTokens by its recipe’s, and its welcome record carries it (nonneural-3d-modeler R26(e))', async () => {
    const t = await setup({ ...FIXTURE_RECIPE, maxTokens: 16 });
    t.connectOnStart();
    const agent = await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    expect(agent.maxTokens).toBe(16);
    const ask = (maxTokens: number) =>
      t.supervisor.chat(t.token(), { messages: [{ role: 'user', content: 'hi' }], maxTokens }, t.delivered(), OPEN);
    const error = await ask(17).catch((e: unknown) => e);
    expect(error).toStrictEqual(new AgentRequestInvalid('maxTokens must be an integer in 1..16'));
    expect(t.modelFetch.requests).toEqual([]);
    expect(await ask(16)).toEqual({ ok: true, text: 'hello', toolCalls: [] });
    await storeSettled();
    // The model server got the accepted chat bounded at 16 — the bound this test is about — then the prompt-store
    // request (D44), as the neighbours check (the R26 unit-test review's R1-MCK-002).
    expect(t.modelFetch.requests.map((r) => r.url)).toEqual([
      'http://127.0.0.1:9999/v1/chat/completions',
      'http://127.0.0.1:9999/tokenize',
      'http://127.0.0.1:9999/completion',
    ]);
    expect(t.modelFetch.bodies()).toEqual([
      {
        temperature: 0,
        chat_template_kwargs: FIXTURE_CHAT_DEFAULTS.chat_template_kwargs,
        model: 'tiny-model',
        messages: [{ role: 'user', content: 'hi' }],
        max_tokens: 16,
        stream: true,
        stream_options: { include_usage: true },
        return_progress: true,
      },
      { content: '.' },
      { prompt: [13], n_predict: 1 },
    ]);
    // One model.chat, for the accepted chat only; the refused one logged no model call and no error.
    expect(logged(t.logger, 'model.chat')).toEqual([
      {
        level: 'info',
        event: 'model.chat',
        fields: {
          handle: 'greet-1',
          channel: 'main',
          model: 'tiny-model',
          ms: 0,
          ttfcMs: 0,
          chunks: 5,
          promptTokens: 1893,
          completionTokens: 2,
          cachedTokens: 1790,
          images: 0,
          audio: 0,
          toolCalls: [],
        },
      },
    ]);
    expect(t.logger.events('error')).toEqual([]);
  });

  it("refuses, with no model call, a chat offering a tool outside the agent's channel, selected and granted tools (agent-tools R1)", async () => {
    const t = await setup({ ...FIXTURE_RECIPE, tools: ['read_file'] });
    t.connectOnStart();
    await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    const tool = (name: string) => ({
      type: 'function',
      function: { name, description: 'x', parameters: { type: 'object', properties: {} } },
    });

    const error = await t.supervisor
      .chat(
        t.token(),
        {
          messages: [{ role: 'user', content: 'hi' }],
          maxTokens: 8,
          tools: [tool('reply'), tool('read_file'), tool('write_file')],
        },
        t.delivered(),
        OPEN,
      )
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(AgentRequestInvalid);
    expect((error as Error).message).toBe(
      'tools "write_file" are not among greet-1\'s channel, selected, granted and answer tools',
    );
    expect(t.modelFetch.requests).toEqual([]);
    // Its own selection and the channel tools are served (the chat, then the recipe's one prompt-store request).
    const served = [tool('reply'), tool('pass'), tool('read_file')];
    expect(
      await t.supervisor.chat(
        t.token(),
        { messages: [{ role: 'user', content: 'hi' }], maxTokens: 8, tools: served },
        t.delivered(),
        OPEN,
      ),
    ).toEqual({ ok: true, text: 'hello', toolCalls: [] });
    await storeSettled();
    expect(t.modelFetch.requests.map((r) => r.url)).toEqual([
      'http://127.0.0.1:9999/v1/chat/completions',
      'http://127.0.0.1:9999/tokenize',
      'http://127.0.0.1:9999/completion',
    ]);
    // The tools offered reach the model as offered, every one of them and in order.
    expect(t.modelFetch.bodies()[0]).toEqual({
      temperature: 0,
      chat_template_kwargs: FIXTURE_CHAT_DEFAULTS.chat_template_kwargs,
      model: 'tiny-model',
      messages: [{ role: 'user', content: 'hi' }],
      tools: served,
      max_tokens: 8,
      stream: true,
      stream_options: { include_usage: true },
      return_progress: true,
    });
  });

  it('names in model.chat the tools the model called, in order, and never their arguments (agent-tools A10)', async () => {
    const t = await setup({ ...FIXTURE_RECIPE, tools: ['read_file', 'write_file'] });
    t.connectOnStart();
    await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    const call = (id: string, name: string, args: string) => ({
      id,
      name,
      fragments: [args.slice(0, 10), args.slice(10)],
    });
    const withCalls = llamaServer(() =>
      sseResponse({
        toolCalls: [
          call('w', 'write_file', '{"path":"notes.txt","content":"secret line"}'),
          call('r', 'read_file', '{"path":"notes.txt"}'),
        ],
        usage: { prompt_tokens: 1865, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 0 } },
      }),
    );
    (t.supervisor as unknown as { props: { fetch: typeof fetch } }).props.fetch = withCalls.fetch;
    const tool = (name: string) => ({
      type: 'function',
      function: { name, description: 'x', parameters: { type: 'object', properties: {} } },
    });

    const offered = [tool('reply'), tool('read_file'), tool('write_file')];
    const response = await t.supervisor.chat(
      t.token(),
      { messages: [{ role: 'user', content: 'hi' }], maxTokens: 8, tools: offered },
      t.delivered(),
      OPEN,
    );
    await storeSettled();

    // The calls the agent acts on, whole and in order: each id, and its arguments parsed from the streamed fragments.
    expect(response).toEqual({
      ok: true,
      text: '',
      toolCalls: [
        { id: 'w', name: 'write_file', arguments: { path: 'notes.txt', content: 'secret line' } },
        { id: 'r', name: 'read_file', arguments: { path: 'notes.txt' } },
      ],
    });
    // The chat, its tools forwarded as offered, then the recipe's one prompt-store request: nothing more was sent.
    expect(withCalls.requests.map((r) => r.url)).toEqual([
      'http://127.0.0.1:9999/v1/chat/completions',
      'http://127.0.0.1:9999/tokenize',
      'http://127.0.0.1:9999/completion',
    ]);
    expect(withCalls.bodies().slice(1)).toEqual([{ content: '.' }, { prompt: [13], n_predict: 1 }]);
    expect(withCalls.bodies()[0]).toEqual({
      temperature: 0,
      chat_template_kwargs: FIXTURE_CHAT_DEFAULTS.chat_template_kwargs,
      model: 'tiny-model',
      messages: [{ role: 'user', content: 'hi' }],
      tools: offered,
      max_tokens: 8,
      stream: true,
      stream_options: { include_usage: true },
      return_progress: true,
    });
    const chats = logged(t.logger, 'model.chat');
    expect(chats).toEqual([
      {
        level: 'info',
        event: 'model.chat',
        fields: {
          handle: 'greet-1',
          channel: 'main',
          model: 'tiny-model',
          ms: 0,
          ttfcMs: 0,
          chunks: 7,
          promptTokens: 1865,
          completionTokens: 30,
          cachedTokens: 0,
          images: 0,
          audio: 0,
          toolCalls: ['write_file', 'read_file'],
        },
      },
    ]);
    expect(JSON.stringify(chats)).not.toContain('secret line');
  });

  it('sends a required answer tool flattened when the catalogue entry says toolParameters "flat" (video-generation R12)', async () => {
    const t = await setup(FIXTURE_RECIPE, { tools: [], answerTools: ['save_facts'] });
    const file = join(t.root, 'catalogue', 'tiny-model.json');
    const tiny = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
    await writeFile(file, JSON.stringify({ ...tiny, toolParameters: 'flat' }));
    t.connectOnStart();
    await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    const word = { type: 'string', minLength: 1 };
    const save = {
      type: 'function' as const,
      function: {
        name: 'save_facts',
        description: 'x',
        parameters: {
          type: 'object',
          anyOf: [
            { type: 'object', properties: { verdict: { type: 'string', enum: ['accept'] } }, required: ['verdict'] },
            {
              type: 'object',
              properties: { verdict: { type: 'string', enum: ['truncate'] }, keep: word },
              required: ['verdict', 'keep'],
            },
          ],
        },
      },
    };
    expect(
      await t.supervisor.chat(
        t.token(),
        { messages: [{ role: 'user', content: 'hi' }], maxTokens: 8, tools: [save], requireToolCall: true },
        t.delivered(),
        OPEN,
      ),
    ).toEqual({ ok: true, text: 'hello', toolCalls: [] });
    await storeSettled();
    // One chat request, then the prompt store's two: no repeated call.
    expect(t.modelFetch.requests.map((r) => r.url)).toEqual([
      'http://127.0.0.1:9999/v1/chat/completions',
      'http://127.0.0.1:9999/tokenize',
      'http://127.0.0.1:9999/completion',
    ]);
    // The body as without the key but for the tool's parameters, merged into one object; the prefill and the required
    // tool choice unchanged.
    expect(t.modelFetch.bodies()[0]).toEqual({
      temperature: 0,
      chat_template_kwargs: FIXTURE_CHAT_DEFAULTS.chat_template_kwargs,
      model: 'tiny-model',
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: FIXTURE_TOOL_CALL_START },
      ],
      tools: [
        {
          ...save,
          function: {
            ...save.function,
            parameters: {
              type: 'object',
              properties: { verdict: { type: 'string', enum: ['accept', 'truncate'] }, keep: word },
              required: ['verdict'],
            },
          },
        },
      ],
      tool_choice: 'required',
      max_tokens: 8,
      stream: true,
      stream_options: { include_usage: true },
      return_progress: true,
    });
  });

  it("admits an image's answer tools only from that image's agents (the memory image's extraction calls)", async () => {
    const t = await setup(FIXTURE_RECIPE, { tools: [], answerTools: ['save_facts'] });
    t.connectOnStart();
    await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    const save = {
      type: 'function',
      function: { name: 'save_facts', description: 'x', parameters: { type: 'object', properties: {} } },
    };
    expect(
      await t.supervisor.chat(
        t.token(),
        { messages: [{ role: 'user', content: 'hi' }], maxTokens: 8, tools: [save], requireToolCall: true },
        t.delivered(),
        OPEN,
      ),
    ).toEqual({ ok: true, text: 'hello', toolCalls: [] });
    await storeSettled();
    expect(t.modelFetch.requests.map((r) => r.url)).toEqual([
      'http://127.0.0.1:9999/v1/chat/completions',
      'http://127.0.0.1:9999/tokenize',
      'http://127.0.0.1:9999/completion',
    ]);
    // The answer tool reaches the model as offered, and the required call opens the assistant's turn at the catalogue's
    // toolCallStart, its tool choice required (the gateway's requireToolCall).
    expect(t.modelFetch.bodies()[0]).toEqual({
      temperature: 0,
      chat_template_kwargs: FIXTURE_CHAT_DEFAULTS.chat_template_kwargs,
      model: 'tiny-model',
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: FIXTURE_TOOL_CALL_START },
      ],
      tools: [save],
      tool_choice: 'required',
      max_tokens: 8,
      stream: true,
      stream_options: { include_usage: true },
      return_progress: true,
    });

    const u = await setup();
    u.connectOnStart();
    await u.supervisor.ensureOnline('greeter', u.main, u.sink);
    await expect(
      u.supervisor.chat(
        u.token(),
        { messages: [{ role: 'user', content: 'hi' }], maxTokens: 8, tools: [save] },
        u.delivered(),
        OPEN,
      ),
    ).rejects.toThrow(
      new AgentRequestInvalid(
        'tools "save_facts" are not among greet-1\'s channel, selected, granted and answer tools',
      ),
    );
    expect(u.modelFetch.requests).toEqual([]);
  });

  it('logs a failed model call as an error and returns the failure as data', async () => {
    const t = await setup();
    t.connectOnStart();
    await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    const failing = new FakeFetch(() => json(503, { error: 'loading' }));
    (t.supervisor as unknown as { props: { fetch: typeof fetch } }).props.fetch = failing.fetch;

    const response = await t.supervisor.chat(
      t.token(),
      { messages: [{ role: 'user', content: 'hi' }], maxTokens: 8 },
      t.delivered(),
      OPEN,
    );

    expect(response).toEqual({ ok: false, reason: 'upstream_error', detail: 'HTTP 503: {"error":"loading"}' });
    // One chat request, and no prompt-store request after it: a failed call stores nothing (D44).
    expect(failing.requests.map((r) => r.url)).toEqual(['http://127.0.0.1:9999/v1/chat/completions']);
    expect(failing.bodies()).toEqual([HI_CHAT_BODY]);
    expect(t.logger.events('error')).toEqual(['model.chat_failed']);
    // The failure whole: the call's handle, channel and model, no stream figures (the server answered 503 before any
    // chunk), its reason and the failure itself; its duration 0 on the file's fake clock.
    expect(logged(t.logger, 'model.chat_failed')).toEqual([
      {
        level: 'error',
        event: 'model.chat_failed',
        fields: {
          handle: 'greet-1',
          channel: 'main',
          model: 'tiny-model',
          ms: 0,
          ttfcMs: null,
          chunks: 0,
          promptTokens: null,
          completionTokens: null,
          cachedTokens: null,
          reason: 'upstream_error',
          error: new Error('upstream_error: HTTP 503: {"error":"loading"}'),
        },
      },
    ]);
  });
});

describe('AgentSupervisor model-call spans (docs/plans/archive/otel-traces.md R2a, R5, A8)', () => {
  const CHAT = { messages: [{ role: 'user', content: 'hi' }], maxTokens: 8 };
  const modelCalls = (spans: readonly TraceRecord[]) => spans.filter((r) => r.kind === 'model_call');

  it("ends asha.chat ok as a child of the agent's chat span, handle and channel from the token", async () => {
    const t = await setup();
    t.connectOnStart();
    await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    const parent = t.delivered();
    expect(await t.supervisor.chat(t.token(), CHAT, parent, OPEN)).toEqual({ ok: true, text: 'hello', toolCalls: [] });
    await storeSettled();
    // The one chat, then the recipe's first answered call's prompt store: nothing else was sent.
    expect(t.modelFetch.requests.map((r) => r.url)).toEqual([MODEL_CHAT_URL, MODEL_TOKENIZE_URL, MODEL_STORE_URL]);
    expect(t.modelFetch.bodies()).toEqual([HI_CHAT_BODY, ...STORE_BODIES]);
    // The tracer's span ids count from 1 in hex: the conversation's span, its delivery's, then the call's own, the third.
    expect(modelCalls(t.spans)).toEqual([
      {
        traceId: parent.traceId,
        spanId: '0000000000000003',
        parentSpanId: parent.spanId,
        name: 'asha.chat',
        kind: 'model_call',
        channel: 'main',
        handle: 'greet-1',
        start: '2026-09-26T00:00:00.000Z',
        end: '2026-09-26T00:00:00.000Z',
        status: 'ok',
        reason: null,
      },
    ]);
    expect(t.supervisor.modelCallsInFlight()).toEqual([]);
  });

  it('ends asha.chat error with the failure reason: timeout', async () => {
    const t = await setup();
    t.connectOnStart();
    await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    // A model server that never answers, and an agent whose request closes: its bound passed (model-streaming R2).
    const hanging = new FakeFetch((_url, init) => hangUntilAborted(init));
    (t.supervisor as unknown as { props: { fetch: typeof fetch } }).props.fetch = hanging.fetch;
    const closed = new AbortController();
    const parent = t.delivered();
    const pending = t.supervisor.chat(t.token(), CHAT, parent, closed.signal);
    closed.abort();
    const response = await pending;
    expect(response).toEqual({ ok: false, reason: 'timeout', detail: REQUEST_CLOSED });
    expect(hanging.requests.map((r) => r.url)).toEqual(['http://127.0.0.1:9999/v1/chat/completions']);
    expect(hanging.bodies()).toEqual([HI_CHAT_BODY]);
    expect(modelCalls(t.spans)).toEqual([
      {
        traceId: parent.traceId,
        spanId: '0000000000000003',
        parentSpanId: parent.spanId,
        name: 'asha.chat',
        kind: 'model_call',
        channel: 'main',
        handle: 'greet-1',
        start: '2026-09-26T00:00:00.000Z',
        end: '2026-09-26T00:00:00.000Z',
        status: 'error',
        reason: 'timeout',
      },
    ]);
  });

  it('holds a model call in flight until the gateway answers', async () => {
    const t = await setup();
    t.connectOnStart();
    await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    let answer!: (r: Response) => void;
    // The chat is held until the test answers it; the prompt store's requests after it are answered at once.
    const held = llamaServer(() => new Promise<Response>((resolve) => (answer = resolve)));
    (t.supervisor as unknown as { props: { fetch: typeof fetch } }).props.fetch = held.fetch;
    const parent = t.delivered();
    const call = t.supervisor.chat(t.token(), CHAT, parent, OPEN);
    await new Promise((resolve) => setImmediate(resolve));
    // The call in flight, whole: the third span id (after the conversation's and its delivery's), started at the clock's
    // instant.
    expect(t.supervisor.modelCallsInFlight()).toEqual([
      {
        name: 'asha.chat',
        traceId: parent.traceId,
        spanId: '0000000000000003',
        channel: 'main',
        handle: 'greet-1',
        start: '2026-09-26T00:00:00.000Z',
      },
    ]);
    // A read-only view: a reader cannot end the span (PRINCIPLES §10).
    expect(Object.keys(present(t.supervisor.modelCallsInFlight()[0], 'modelCallsInFlight()[0]'))).toEqual([
      'name',
      'traceId',
      'spanId',
      'channel',
      'handle',
      'start',
    ]);
    expect(modelCalls(t.spans)).toEqual([]);
    answer(sseResponse({ content: ['hello'] }));
    await call;
    await storeSettled();
    // The one chat, then — its first answered call — the recipe's prompt-store request (D44).
    expect(held.requests.map((r) => r.url)).toEqual([
      'http://127.0.0.1:9999/v1/chat/completions',
      'http://127.0.0.1:9999/tokenize',
      'http://127.0.0.1:9999/completion',
    ]);
    expect(held.bodies()).toEqual([HI_CHAT_BODY, ...STORE_BODIES]);
    expect(t.supervisor.modelCallsInFlight()).toEqual([]);
    // Ended once the gateway answered, whole: ok, as a child of the agent's chat span.
    expect(modelCalls(t.spans)).toEqual([
      {
        traceId: parent.traceId,
        spanId: '0000000000000003',
        parentSpanId: parent.spanId,
        name: 'asha.chat',
        kind: 'model_call',
        channel: 'main',
        handle: 'greet-1',
        start: '2026-09-26T00:00:00.000Z',
        end: '2026-09-26T00:00:00.000Z',
        status: 'ok',
        reason: null,
      },
    ]);
  });

  it('refuses a chat or embed whose trace is no conversation delivered to the agent, and never calls the model', async () => {
    const t = await setup();
    t.connectOnStart();
    await t.supervisor.ensureOnline('rememberer', t.main, t.sink);
    const foreign = { traceId: traceIdFor('not-delivered'), spanId: 'c'.repeat(16) };
    const refusal = new AgentRequestInvalid(
      `traceparent names trace ${foreign.traceId}, which is no conversation delivered to greet-1`,
    );
    await expect(t.supervisor.chat(t.token(), CHAT, foreign, OPEN)).rejects.toThrow(refusal);
    await expect(t.supervisor.embed(t.token(), { texts: ['a'], purpose: 'query' }, foreign)).rejects.toThrow(refusal);
    // The trace is checked first: a malformed body in a foreign trace is refused for its trace.
    await expect(t.supervisor.chat(t.token(), { messages: [] }, foreign, OPEN)).rejects.toThrow(refusal);
    await expect(t.supervisor.embed(t.token(), { texts: [], purpose: 'guess' }, foreign)).rejects.toThrow(refusal);
    expect(t.modelFetch.requests).toEqual([]);
    expect(modelCalls(t.spans)).toEqual([]);
  });

  it("logs a failed embedding call as model.embed_failed with its reason, and returns the failure as data (the code review's round 4, R4-COVERAGE-001)", async () => {
    const t = await setup();
    t.connectOnStart();
    await t.supervisor.ensureOnline('rememberer', t.main, t.sink);
    const failing = new FakeFetch(() => json(500, { error: 'out of memory' }));
    (t.supervisor as unknown as { props: { fetch: typeof fetch } }).props.fetch = failing.fetch;
    const response = await t.supervisor.embed(t.token(), { texts: ['a'], purpose: 'query' }, t.delivered());
    expect(response).toEqual({ ok: false, reason: 'upstream_error', detail: 'HTTP 500: {"error":"out of memory"}' });
    // One request, to the recipe's embedding model's server, naming that model, the query written with its template.
    expect(failing.requests.map((r) => r.url)).toEqual(['http://127.0.0.1:9999/v1/embeddings']);
    expect(failing.bodies()).toEqual([{ model: 'tiny-embed', input: ['Q: a'] }]);
    // The failure whole: the call's handle, channel, embedding model and count of texts, its duration 0 on the file's
    // fake clock, its reason and the failure itself.
    expect(logged(t.logger, 'model.embed_failed')).toEqual([
      {
        level: 'error',
        event: 'model.embed_failed',
        fields: {
          handle: 'greet-1',
          channel: 'main',
          model: 'tiny-embed',
          texts: 1,
          ms: 0,
          reason: 'upstream_error',
          error: new Error('upstream_error: HTTP 500: {"error":"out of memory"}'),
        },
      },
    ]);
  });

  it("logs an embedding call whose agent's container exited during it as model.call_abandoned, never model.embed_failed (the code review's round 4, R4-COVERAGE-001)", async () => {
    const t = await setup();
    t.connectOnStart();
    await t.supervisor.ensureOnline('rememberer', t.main, t.sink);
    const hanging = new FakeFetch((_url, init) => hangUntilAborted(init));
    (t.supervisor as unknown as { props: { fetch: typeof fetch } }).props.fetch = hanging.fetch;
    const pending = t.supervisor.embed(t.token(), { texts: ['a'], purpose: 'query' }, t.delivered());
    await new Promise((resolve) => setImmediate(resolve));
    t.runtime.exit(present(t.runtime.starts[0], 't.runtime.starts[0]').name, 137);
    expect(await pending).toEqual({ ok: false, reason: 'unavailable', detail: 'abandoned: the calling agent exited' });
    expect(hanging.requests.map((r) => r.url)).toEqual(['http://127.0.0.1:9999/v1/embeddings']);
    expect(hanging.bodies()).toEqual([{ model: 'tiny-embed', input: ['Q: a'] }]);
    expect(t.logger.entries.filter((e) => e.event === 'model.embed_failed')).toEqual([]);
    // Abandoned, whole, at warn: the call's handle, channel, embedding model and count of texts, and why.
    expect(logged(t.logger, 'model.call_abandoned')).toEqual([
      {
        level: 'warn',
        event: 'model.call_abandoned',
        fields: {
          handle: 'greet-1',
          channel: 'main',
          model: 'tiny-embed',
          texts: 1,
          ms: 0,
          call: 'embed',
          detail: 'abandoned: the calling agent exited',
        },
      },
    ]);
  });

  it("bounds an embedding call at chatTimeoutMs on the test's clock: still waiting at 999 ms, timeout at 1,000 ms, logged model.embed_failed", async () => {
    const t = await setup();
    t.connectOnStart();
    await t.supervisor.ensureOnline('rememberer', t.main, t.sink);
    const hanging = new FakeFetch((_url, init) => hangUntilAborted(init));
    (t.supervisor as unknown as { props: { fetch: typeof fetch } }).props.fetch = hanging.fetch;
    const before = timeouts.mock.calls.length;
    let settled: EmbedResponse | undefined;
    const pending = t.supervisor.embed(t.token(), { texts: ['a'], purpose: 'query' }, t.delivered()).then((r) => {
      settled = r;
      return r;
    });
    await until(() => {
      expect(hanging.requests).toHaveLength(1);
    });
    // The call's one bound, asked of the platform: setup's chatTimeoutMs, nothing waited for its model.
    expect(timeouts.mock.calls.slice(before)).toEqual([[1_000]]);
    await vi.advanceTimersByTimeAsync(999);
    expect(settled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    // Settled by the fake clock's move alone, within one event-loop turn: no real second passes for it.
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toEqual({ ok: false, reason: 'timeout', detail: 'no response within 1000 ms' });
    expect(await pending).toEqual(settled);
    expect(hanging.bodies()).toEqual([{ model: 'tiny-embed', input: ['Q: a'] }]);
    expect(logged(t.logger, 'model.embed_failed')).toEqual([
      {
        level: 'error',
        event: 'model.embed_failed',
        fields: {
          handle: 'greet-1',
          channel: 'main',
          model: 'tiny-embed',
          texts: 1,
          ms: 1_000,
          reason: 'timeout',
          error: new Error('timeout: no response within 1000 ms'),
        },
      },
    ]);
  });

  it('ends asha.embed ok for an embedding call in a delivered conversation', async () => {
    const t = await setup();
    t.connectOnStart();
    await t.supervisor.ensureOnline('rememberer', t.main, t.sink);
    const vectors = new FakeFetch(() => json(200, { data: [{ index: 0, embedding: [1, 0, 0, 0] }] }));
    (t.supervisor as unknown as { props: { fetch: typeof fetch } }).props.fetch = vectors.fetch;
    const parent = t.delivered();
    expect(await t.supervisor.embed(t.token(), { texts: ['a'], purpose: 'document' }, parent)).toEqual({
      ok: true,
      vectors: [[1, 0, 0, 0]],
    });
    expect(await t.supervisor.embed(t.token(), { texts: ['b'], purpose: 'query' }, parent)).toEqual({
      ok: true,
      vectors: [[1, 0, 0, 0]],
    });
    // Both calls' spans, whole: children of the agent's span, the third and fourth span ids, ok.
    const embedSpan = (spanId: string) => ({
      traceId: parent.traceId,
      spanId,
      parentSpanId: parent.spanId,
      name: 'asha.embed',
      kind: 'model_call',
      channel: 'main',
      handle: 'greet-1',
      start: '2026-09-26T00:00:00.000Z',
      end: '2026-09-26T00:00:00.000Z',
      status: 'ok',
      reason: null,
    });
    expect(modelCalls(t.spans)).toEqual([embedSpan('0000000000000003'), embedSpan('0000000000000004')]);
    // Each call leases the recipe's embedding model and is sent to it, by its id: a document as it is, a query written
    // with the model's queryTemplate (docs/architecture/models.md).
    expect(t.modelServer.leased).toEqual(['tiny-embed', 'tiny-embed']);
    expect(vectors.requests.map((r) => r.url)).toEqual([
      'http://127.0.0.1:9999/v1/embeddings',
      'http://127.0.0.1:9999/v1/embeddings',
    ]);
    expect(vectors.bodies()).toEqual([
      { model: 'tiny-embed', input: ['a'] },
      { model: 'tiny-embed', input: ['Q: b'] },
    ]);
    expect(logged(t.logger, 'model.embed')).toEqual([
      {
        level: 'info',
        event: 'model.embed',
        fields: { handle: 'greet-1', channel: 'main', model: 'tiny-embed', texts: 1, ms: 0 },
      },
      {
        level: 'info',
        event: 'model.embed',
        fields: { handle: 'greet-1', channel: 'main', model: 'tiny-embed', texts: 1, ms: 0 },
      },
    ]);
  });

  it('says whose spans a token sends, and which traces it may send: those of the conversations delivered to it', async () => {
    const t = await setup();
    t.connectOnStart();
    await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    expect(t.supervisor.traceScope(t.token())).toEqual({ handle: 'greet-1', channel: 'main', traces: new Set() });
    const parent = t.delivered();
    expect(t.supervisor.traceScope(t.token())).toEqual({
      handle: 'greet-1',
      channel: 'main',
      traces: new Set([parent.traceId]),
    });
    expect(() => t.supervisor.traceScope('not-a-token')).toThrow(
      new AgentRequestInvalid('token is not a running agent'),
    );
  });
});

describe("a chat model server stores a recipe's prompt after its first answered call (D44, prompt-prefix amendment 2)", () => {
  const CHAT_URL = 'http://127.0.0.1:9999/v1/chat/completions';
  const TOKENIZE_URL = 'http://127.0.0.1:9999/tokenize';
  const STORE_URL = 'http://127.0.0.1:9999/completion';
  const ask = (t: Awaited<ReturnType<typeof setup>>, i = 0) =>
    t.supervisor.chat(t.token(i), { messages: [{ role: 'user', content: 'hi' }], maxTokens: 8 }, t.delivered(), OPEN);
  const stored = (t: Awaited<ReturnType<typeof setup>>) =>
    t.logger.entries.filter((e) => e.event.startsWith('model.prompt_store'));

  it('sends one store request per server and recipe, after the first answered call, and logs it', async () => {
    const t = await setup();
    t.connectOnStart();
    await t.supervisor.ensureOnline('greeter', t.main, t.sink);

    await ask(t);
    await storeSettled();
    await ask(t);
    await storeSettled();

    expect(t.modelFetch.requests.map((r) => r.url)).toEqual([CHAT_URL, TOKENIZE_URL, STORE_URL, CHAT_URL]);
    expect(t.modelFetch.bodies()).toEqual([HI_CHAT_BODY, ...STORE_BODIES, HI_CHAT_BODY]);
    expect(present(t.modelFetch.requests[2], 'requests[2]').init?.headers).toEqual(
      present(t.modelFetch.requests[0], 'requests[0]').init?.headers,
    );
    // Its duration is 0: the store runs on the file's fake clock, which no await moves.
    expect(stored(t)).toEqual([
      { level: 'info', event: 'model.prompt_stored', fields: { model: 'tiny-model', recipe: 'greeter', ms: 0 } },
    ]);
    expect(t.logger.events('error')).toEqual([]);
  });

  it("stores again for another recipe's first answered call on the same server, and for no failed call", async () => {
    const t = await setup();
    t.connectOnStart();
    await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    await t.supervisor.ensureOnline('rememberer', t.main, t.sink);
    const failing = new FakeFetch(() => json(503, { error: 'loading' }));
    const props = (t.supervisor as unknown as { props: { fetch: typeof fetch } }).props;
    props.fetch = failing.fetch;

    expect(await ask(t, 1)).toEqual({ ok: false, reason: 'upstream_error', detail: 'HTTP 503: {"error":"loading"}' });
    expect(failing.requests.map((r) => r.url)).toEqual([CHAT_URL]);
    expect(failing.bodies()).toEqual([HI_CHAT_BODY]);
    props.fetch = t.modelFetch.fetch;
    await ask(t, 0);
    await storeSettled();
    await ask(t, 1);
    await storeSettled();
    await ask(t, 1);
    await storeSettled();

    expect(t.modelFetch.requests.map((r) => r.url)).toEqual([
      CHAT_URL,
      TOKENIZE_URL,
      STORE_URL,
      CHAT_URL,
      TOKENIZE_URL,
      STORE_URL,
      CHAT_URL,
    ]);
    // Both recipes send the same request to the same model: greeter's chat and store, rememberer's, its second chat.
    expect(t.modelFetch.bodies()).toEqual([HI_CHAT_BODY, ...STORE_BODIES, HI_CHAT_BODY, ...STORE_BODIES, HI_CHAT_BODY]);
    expect(stored(t)).toEqual([
      { level: 'info', event: 'model.prompt_stored', fields: { model: 'tiny-model', recipe: 'greeter', ms: 0 } },
      { level: 'info', event: 'model.prompt_stored', fields: { model: 'tiny-model', recipe: 'rememberer', ms: 0 } },
    ]);
  });

  it('logs a failed store at error, leaves the reply as it was, and does not retry it', async () => {
    const t = await setup();
    t.connectOnStart();
    await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    const chat = new FakeFetch((url) => {
      if (url.endsWith('/tokenize')) return json(200, { tokens: [13] });
      if (url.endsWith('/completion')) return new Response('slots busy', { status: 503 });
      return sseResponse({
        content: ['hello'],
        usage: { prompt_tokens: 12, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 0 } },
      });
    });
    (t.supervisor as unknown as { props: { fetch: typeof fetch } }).props.fetch = chat.fetch;

    expect(await ask(t)).toEqual({ ok: true, text: 'hello', toolCalls: [] });
    await storeSettled();
    expect(await ask(t)).toEqual({ ok: true, text: 'hello', toolCalls: [] });
    await storeSettled();

    expect(chat.requests.map((r) => r.url)).toEqual([CHAT_URL, TOKENIZE_URL, STORE_URL, CHAT_URL]);
    expect(chat.bodies()).toEqual([HI_CHAT_BODY, ...STORE_BODIES, HI_CHAT_BODY]);
    expect(stored(t)).toEqual([
      {
        level: 'error',
        event: 'model.prompt_store_failed',
        fields: {
          model: 'tiny-model',
          recipe: 'greeter',
          ms: 0,
          reason: 'upstream_error',
          error: new Error('upstream_error: /completion: HTTP 503: slots busy'),
        },
      },
    ]);
    expect(t.logger.events('error')).toEqual(['model.prompt_store_failed']);
  });

  it('abandons a store request still waiting when the stop begins, logs it as a warning, and stopAll resolves once it has ended', async () => {
    const t = await setup();
    t.connectOnStart();
    await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    let aborted = 0;
    const held = new FakeFetch((url, init) => {
      if (url.endsWith('/tokenize')) return json(200, { tokens: [13] });
      if (!url.endsWith('/completion'))
        return sseResponse({
          content: ['hello'],
          usage: { prompt_tokens: 12, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 0 } },
        });
      return new Promise<Response>((_resolve, reject) => {
        present(present(init, 'init').signal, 'init.signal').addEventListener('abort', () => {
          aborted += 1;
          // The connection ends a turn of the event loop after the abort, as a socket's does: stopAll must wait for it.
          setImmediate(() => {
            reject(new DOMException('aborted', 'AbortError'));
          });
        });
      });
    });
    (t.supervisor as unknown as { props: { fetch: typeof fetch } }).props.fetch = held.fetch;
    await ask(t);
    while (held.requests.length < 3) await new Promise((resolve) => setImmediate(resolve));
    expect(aborted).toBe(0);

    await t.supervisor.stopAll('daemon stopping');

    expect(aborted).toBe(1);
    expect(held.requests.map((r) => r.url)).toEqual([CHAT_URL, TOKENIZE_URL, STORE_URL]);
    expect(held.bodies()).toEqual([HI_CHAT_BODY, ...STORE_BODIES]);
    expect(stored(t)).toEqual([
      {
        level: 'warn',
        event: 'model.prompt_store_abandoned',
        fields: { model: 'tiny-model', recipe: 'greeter', ms: 0 },
      },
    ]);
    expect(t.logger.events('error')).toEqual([]);
  });
});

describe('a model unloaded idle is started again by the next call that needs it (idle-shutdown R1, R2)', () => {
  const CHAT_URL = 'http://127.0.0.1:9999/v1/chat/completions';
  const TOKENIZE_URL = 'http://127.0.0.1:9999/tokenize';
  const STORE_URL = 'http://127.0.0.1:9999/completion';
  const REQUEST = { messages: [{ role: 'user' as const, content: 'hi' }], maxTokens: 8 };
  type T = Awaited<ReturnType<typeof setup>>;
  const ask = (t: T) => t.supervisor.chat(t.token(), REQUEST, t.delivered(), OPEN);
  const stored = (t: T) => t.logger.entries.filter((e) => e.event.startsWith('model.prompt_store'));
  const setFetch = (t: T, fetch: typeof globalThis.fetch) => {
    (t.supervisor as unknown as { props: { fetch: typeof globalThis.fetch } }).props.fetch = fetch;
  };
  async function online() {
    const t = await setup();
    t.connectOnStart();
    const agent = await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    return { t, agent };
  }
  async function unload(t: T) {
    t.modelServer.unloadNext = ['tiny-model'];
    expect(await t.modelServer.unloadIdle(900_000)).toEqual(['tiny-model']);
  }

  it('a chat call after an unload starts the model again and is answered; the new server gets a prompt store of its own', async () => {
    const { t } = await online();
    expect(await ask(t)).toEqual({ ok: true, text: 'hello', toolCalls: [] });
    await storeSettled();
    await unload(t);

    expect(await ask(t)).toEqual({ ok: true, text: 'hello', toolCalls: [] });
    await storeSettled();

    // Started for the launch, then again by the call after the unload: server 1, then server 2.
    expect(t.modelServer.served).toEqual(['tiny-model', 'tiny-model']);
    expect(t.modelServer.holds).toEqual([
      ['tiny-model', 1],
      ['tiny-model', 2],
    ]);
    expect(t.modelServer.held).toBe(0);
    expect(t.modelFetch.requests.map((r) => r.url)).toEqual([
      CHAT_URL,
      TOKENIZE_URL,
      STORE_URL,
      CHAT_URL,
      TOKENIZE_URL,
      STORE_URL,
    ]);
    expect(t.modelFetch.bodies()).toEqual([HI_CHAT_BODY, ...STORE_BODIES, HI_CHAT_BODY, ...STORE_BODIES]);
    expect(stored(t)).toEqual([
      { level: 'info', event: 'model.prompt_stored', fields: { model: 'tiny-model', recipe: 'greeter', ms: 0 } },
      { level: 'info', event: 'model.prompt_stored', fields: { model: 'tiny-model', recipe: 'greeter', ms: 0 } },
    ]);
  });

  it("skips the prompt store, starting no server, when the server the call reached is no longer the model's", async () => {
    const { t } = await online();
    // By the time the store runs, the model has another server: the one the call reached is gone.
    setFetch(
      t,
      new FakeFetch(async (url, init) => {
        const response = await t.modelFetch.fetch(url, init);
        t.modelServer.servers.set('tiny-model', 7);
        return response;
      }).fetch,
    );

    expect(await ask(t)).toEqual({ ok: true, text: 'hello', toolCalls: [] });
    await storeSettled();

    expect(t.modelFetch.requests.map((r) => r.url)).toEqual([CHAT_URL]);
    expect(t.modelFetch.bodies()).toEqual([HI_CHAT_BODY]);
    expect(t.modelServer.holds).toEqual([['tiny-model', 1]]);
    expect(t.modelServer.served).toEqual(['tiny-model']);
    expect(t.modelServer.held).toBe(0);
    expect(stored(t)).toEqual([
      { level: 'info', event: 'model.prompt_store_skipped', fields: { model: 'tiny-model', recipe: 'greeter', ms: 0 } },
    ]);
  });

  it("answers a call whose model's start the scheduler refuses as insufficient_resources with R7's detail, at once and never retried (resource-scheduler R10)", async () => {
    const { t } = await online();
    await unload(t);
    const detail =
      "insufficient resources: tiny-model needs 41.0 GiB and 22.8 GiB is free (512 GiB less the system's 4, colima's 64, job 9f3c2a7b1d4e5f60 354.0 GiB; 141.5 GiB measured available)";
    t.modelServer.startFailure = new ModelServerRefused('tiny-model', detail);
    const leased = t.modelServer.leased.length;
    expect(await ask(t)).toEqual({ ok: false, reason: 'insufficient_resources', detail });
    // One lease asked, its start refused, none again (a retry would lease twice: the review of 6db51e04, R1-ASR-001);
    // nothing sent to a server; nothing held.
    expect([t.modelServer.leased.slice(leased), t.modelFetch.requests, t.modelServer.held]).toEqual([
      ['tiny-model'],
      [],
      0,
    ]);
    expect(logged(t.logger, 'model.chat_failed').map((e) => (e.fields as { reason: string }).reason)).toEqual([
      'insufficient_resources',
    ]);
  });

  it('answers a call whose model cannot be started again as unavailable, logged, holding nothing', async () => {
    const { t } = await online();
    await unload(t);
    t.modelServer.startFailure = new ModelServerFailed('tiny-model', 'not healthy within 120000 ms');

    expect(await ask(t)).toEqual({
      ok: false,
      reason: 'unavailable',
      detail: 'serving tiny-model failed: not healthy within 120000 ms',
    });

    expect(t.modelServer.held).toBe(0);
    expect(t.modelFetch.requests).toEqual([]);
    expect(t.logger.events('error')).toEqual(['model.chat_failed']);
    // The failure whole: the call's handle, channel and model, no stream figures (it reached no server), its reason
    // and the failure itself; its duration 0 on the file's fake clock.
    expect(logged(t.logger, 'model.chat_failed')).toEqual([
      {
        level: 'error',
        event: 'model.chat_failed',
        fields: {
          handle: 'greet-1',
          channel: 'main',
          model: 'tiny-model',
          ms: 0,
          ttfcMs: null,
          chunks: 0,
          promptTokens: null,
          completionTokens: null,
          cachedTokens: null,
          reason: 'unavailable',
          error: new Error('unavailable: serving tiny-model failed: not healthy within 120000 ms'),
        },
      },
    ]);
  });

  it("releases a call's lease whatever ends it: a failed answer, a closed request, the agent's exit", async () => {
    const { t, agent } = await online();
    const failing = new FakeFetch(() => json(503, { error: 'loading' }));
    setFetch(t, failing.fetch);
    expect(await ask(t)).toEqual({ ok: false, reason: 'upstream_error', detail: 'HTTP 503: {"error":"loading"}' });
    expect(t.modelServer.held).toBe(0);

    const hanging = new FakeFetch((_url, init) => hangUntilAborted(init));
    setFetch(t, hanging.fetch);
    const closed = new AbortController();
    const closing = t.supervisor.chat(t.token(), REQUEST, t.delivered(), closed.signal);
    await until(() => {
      expect(t.modelServer.held).toBe(1);
    });
    closed.abort();
    expect(await closing).toEqual({ ok: false, reason: 'timeout', detail: REQUEST_CLOSED });
    expect(t.modelServer.held).toBe(0);

    const exiting = t.supervisor.chat(t.token(), REQUEST, t.delivered(), OPEN);
    await until(() => {
      expect(t.modelServer.held).toBe(1);
    });
    t.runtime.exit(agent.container, 1);
    expect(await exiting).toEqual({ ok: false, reason: 'unavailable', detail: ABANDONED });
    expect(t.modelServer.held).toBe(0);
    // Each call reached its server once, and no failed call was followed by a prompt store (D44).
    expect(failing.requests.map((r) => r.url)).toEqual([CHAT_URL]);
    expect(failing.bodies()).toEqual([HI_CHAT_BODY]);
    expect(hanging.requests.map((r) => r.url)).toEqual([CHAT_URL, CHAT_URL]);
    expect(hanging.bodies()).toEqual([HI_CHAT_BODY, HI_CHAT_BODY]);
    expect(t.modelServer.leased).toEqual(['tiny-model', 'tiny-model', 'tiny-model']);
  });

  /** A start the test lets finish (or fail) when it chooses: the model's server is starting until then. */
  function gate(t: T) {
    let open!: () => void;
    t.modelServer.startGate = new Promise<void>((resolve) => {
      open = resolve;
    });
    return open;
  }

  describe('the wait for a model that must start is part of the call, and bounded with it', () => {
    it('gives up at the queue bound, naming it; the lease that comes later is released at once', async () => {
      const { t } = await online();
      await unload(t);
      const open = gate(t);
      let settled = false;
      const pending = ask(t).then((r) => {
        settled = true;
        return r;
      });
      await vi.advanceTimersByTimeAsync(CHAT_QUEUE_BOUND_MS - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await pending).toEqual({
        ok: false,
        reason: 'timeout',
        detail: "its model's server did not start within the queue bound of 102000 ms",
      });
      expect(t.modelFetch.requests).toEqual([]);
      // The failure whole: no stream figures (it reached no server), its duration the queue bound it waited out on the
      // fake clock, its reason and the failure itself.
      expect(logged(t.logger, 'model.chat_failed')).toEqual([
        {
          level: 'error',
          event: 'model.chat_failed',
          fields: {
            handle: 'greet-1',
            channel: 'main',
            model: 'tiny-model',
            ms: CHAT_QUEUE_BOUND_MS,
            ttfcMs: null,
            chunks: 0,
            promptTokens: null,
            completionTokens: null,
            cachedTokens: null,
            reason: 'timeout',
            error: new Error("timeout: its model's server did not start within the queue bound of 102000 ms"),
          },
        },
      ]);
      // The start finishes after: its lease is taken and released, never held by nobody.
      open();
      await until(() => {
        expect(t.modelServer.served).toEqual(['tiny-model', 'tiny-model']);
      });
      expect(t.modelServer.held).toBe(0);
    });

    it("waits an entry's own firstChunkBoundMs for its server, and gives the call its own two bounds (model-builds R25, A27)", async () => {
      const t = await setup();
      const file = join(t.root, 'catalogue', 'tiny-model.json');
      const tiny = JSON.parse(await readFile(file, 'utf8')) as { serve: object };
      await writeFile(
        file,
        JSON.stringify({ ...tiny, serve: { ...tiny.serve, firstChunkBoundMs: 250_000, idleBoundMs: 200_000 } }),
      );
      t.connectOnStart();
      await t.supervisor.ensureOnline('greeter', t.main, t.sink);
      await unload(t);
      const open = gate(t);
      let settled = false;
      const pending = ask(t).then((r) => {
        settled = true;
        return r;
      });
      await vi.advanceTimersByTimeAsync(250_000 - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await pending).toEqual({
        ok: false,
        reason: 'timeout',
        detail: "its model's server did not start within the queue bound of 250000 ms",
      });
      open();
      await until(() => {
        expect(t.modelServer.held).toBe(0);
      });
      // A server that answers nothing: the call's own first-chunk bound, named.
      setFetch(t, new FakeFetch((_url, init) => hangUntilAborted(init)).fetch);
      const hanging = ask(t);
      await vi.advanceTimersByTimeAsync(250_000);
      expect(await hanging).toEqual({
        ok: false,
        reason: 'timeout',
        detail: 'no chunk within the queue bound of 250000 ms after the request was sent',
      });
      // A server that sends one chunk and then nothing: the call's own idle bound, named.
      setFetch(
        t,
        new FakeFetch((_url, init) => {
          const signal = present(init?.signal ?? undefined, "the call's signal");
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(sseText(llamaChunks({ content: ['He'] }).slice(0, 2))));
              signal.addEventListener('abort', () => {
                controller.error(signal.reason);
              });
            },
          });
          return Promise.resolve(new Response(body, { headers: { 'content-type': 'text/event-stream' } }));
        }).fetch,
      );
      const stalling = ask(t);
      await vi.advanceTimersByTimeAsync(200_000);
      expect(await stalling).toEqual({
        ok: false,
        reason: 'timeout',
        detail: 'no chunk within the idle bound of 200000 ms after the previous chunk',
      });
    });

    it("stops waiting when the agent's request closes, or the agent exits, each as a call that reached its model would", async () => {
      const { t, agent } = await online();
      await unload(t);
      const open = gate(t);
      const closed = new AbortController();
      const closing = t.supervisor.chat(t.token(), REQUEST, t.delivered(), closed.signal);
      await until(() => {
        expect(t.modelServer.leased).toEqual(['tiny-model']);
      });
      closed.abort();
      expect(await closing).toEqual({ ok: false, reason: 'timeout', detail: REQUEST_CLOSED });

      const exiting = ask(t);
      await until(() => {
        expect(t.modelServer.leased).toEqual(['tiny-model', 'tiny-model']);
      });
      t.runtime.exit(agent.container, 1);
      expect(await exiting).toEqual({ ok: false, reason: 'unavailable', detail: ABANDONED });

      expect(t.modelFetch.requests).toEqual([]);
      open();
      await until(() => {
        expect(t.modelServer.served).toEqual(['tiny-model', 'tiny-model']);
      });
      expect(t.modelServer.held).toBe(0);
    });

    it('logs a start that fails after its call gave up on it, model.start_failed', async () => {
      const { t } = await online();
      await unload(t);
      const open = gate(t);
      const closed = new AbortController();
      const closing = t.supervisor.chat(t.token(), REQUEST, t.delivered(), closed.signal);
      await until(() => {
        expect(t.modelServer.leased).toEqual(['tiny-model']);
      });
      closed.abort();
      expect(await closing).toEqual({ ok: false, reason: 'timeout', detail: REQUEST_CLOSED });
      const failure = new ModelServerFailed('tiny-model', 'not healthy within 120000 ms');
      t.modelServer.startFailure = failure;
      open();
      await until(() => {
        expect(logged(t.logger, 'model.start_failed')).not.toEqual([]);
      });
      // Logged once, at error, naming the model and carrying the start's own failure; nothing else failed after the call.
      expect(logged(t.logger, 'model.start_failed')).toEqual([
        { level: 'error', event: 'model.start_failed', fields: { model: 'tiny-model', error: failure } },
      ]);
      expect(t.logger.events('error')).toEqual(['model.chat_failed', 'model.start_failed']);
      expect(t.modelServer.held).toBe(0);
    });

    it("an embedding call whose model must start again: the wait comes off its bound, chatTimeoutMs from the call's start (R2; the completion review's F2)", async () => {
      const t = await setup();
      t.connectOnStart();
      await t.supervisor.ensureOnline('rememberer', t.main, t.sink);
      t.modelServer.unloadNext = ['tiny-embed'];
      expect(await t.modelServer.unloadIdle(900_000)).toEqual(['tiny-embed']);
      const vectors = new FakeFetch(() => json(200, { data: [{ index: 0, embedding: [1, 0, 0, 0] }] }));
      setFetch(t, vectors.fetch);
      const open = gate(t);
      const before = timeouts.mock.calls.length;
      const pending = t.supervisor.embed(t.token(), { texts: ['a'], purpose: 'query' }, t.delivered());
      // Leased at once, its server still starting: nothing sent yet.
      expect([t.modelServer.leased, vectors.requests]).toEqual([['tiny-embed'], []]);
      // 400 ms of the call's 1,000 pass while its model's server starts; the request it then sends has the 600 left.
      await vi.advanceTimersByTimeAsync(400);
      open();
      expect(await pending).toEqual({ ok: true, vectors: [[1, 0, 0, 0]] });
      expect(timeouts.mock.calls.slice(before)).toEqual([[600]]);
      expect(vectors.requests.map((r) => r.url)).toEqual(['http://127.0.0.1:9999/v1/embeddings']);
      expect(vectors.bodies()).toEqual([{ model: 'tiny-embed', input: ['Q: a'] }]);
      // The launch served both models; only the embedding model was started again, and only it leased.
      expect(t.modelServer.served).toEqual(['tiny-model', 'tiny-embed', 'tiny-embed']);
      expect(t.modelServer.leased).toEqual(['tiny-embed']);
      expect(t.modelServer.held).toBe(0);
      expect(logged(t.logger, 'model.embed')).toEqual([
        {
          level: 'info',
          event: 'model.embed',
          fields: { handle: 'greet-1', channel: 'main', model: 'tiny-embed', texts: 1, ms: 400 },
        },
      ]);
      expect(t.logger.events('error')).toEqual([]);
    });
  });
});

describe('parseChatRequest', () => {
  /** The refusal of a maxTokens outside 1..DEFAULT_MAX_TOKENS (4096), the bound of a recipe that names none. */
  const MAX_TOKENS = 'maxTokens must be an integer in 1..4096';
  /** The refusal of a tools that is not 1..MAX_TOOLS (16) definitions. */
  const TOOLS = 'tools must be an array of 1..16 tool definitions';
  /** `n` well-formed tools, each named for its place: t1, t2, … */
  const namedTools = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      type: 'function',
      function: { name: `t${String(i + 1)}`, description: 'd', parameters: { type: 'object' } },
    }));

  it('accepts assistant tool calls and tool results', () => {
    const messages = [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'l1', name: 'list_agents', arguments: {} }] },
      { role: 'tool', toolCallId: 'l1', content: '[]' },
    ];
    expect(parseChatRequest({ messages, maxTokens: 1 })).toEqual({ messages, maxTokens: 1 });
  });

  it('accepts well-formed tools', () => {
    const tools = [
      { type: 'function', function: { name: 'send_message', description: 'd', parameters: { type: 'object' } } },
    ];
    expect(parseChatRequest({ messages: [{ role: 'user', content: 'x' }], maxTokens: 1, tools })).toEqual({
      messages: [{ role: 'user', content: 'x' }],
      maxTokens: 1,
      tools,
    });
  });

  it('bounds maxTokens by the cap it is given — the recipe’s own maxTokens (nonneural-3d-modeler R26(e))', () => {
    const body = (maxTokens: number) => ({ messages: [{ role: 'user', content: 'x' }], maxTokens });
    expect(parseChatRequest(body(32_000), 32_000)).toEqual(body(32_000));
    const refusal = (act: () => unknown): unknown => {
      try {
        act();
      } catch (error) {
        return error;
      }
      return undefined;
    };
    expect(refusal(() => parseChatRequest(body(32_001), 32_000))).toStrictEqual(
      new AgentRequestInvalid('maxTokens must be an integer in 1..32000'),
    );
    // No cap given is the default, 4,096: a recipe naming no maxTokens keeps the bound it had.
    expect(refusal(() => parseChatRequest(body(4_097)))).toStrictEqual(new AgentRequestInvalid(MAX_TOKENS));
  });

  it('accepts a well-formed request', () => {
    expect(parseChatRequest({ messages: [{ role: 'system', content: 's' }], maxTokens: 4096 })).toEqual({
      messages: [{ role: 'system', content: 's' }],
      maxTokens: 4096,
    });
  });

  it('accepts each bound at its limit: maxTokens 1, and sixteen tools (MAX_TOOLS)', () => {
    const tools = namedTools(16);
    expect(tools.map((t) => t.function.name)).toEqual([
      't1',
      't2',
      't3',
      't4',
      't5',
      't6',
      't7',
      't8',
      't9',
      't10',
      't11',
      't12',
      't13',
      't14',
      't15',
      't16',
    ]);
    expect(parseChatRequest({ messages: [{ role: 'user', content: 'x' }], maxTokens: 1, tools })).toEqual({
      messages: [{ role: 'user', content: 'x' }],
      maxTokens: 1,
      tools,
    });
  });

  it('accepts a trailing assistant turn when no call is required', () => {
    const messages = [
      { role: 'user', content: 'x' },
      { role: 'assistant', content: 'partial' },
    ];
    expect(parseChatRequest({ messages, maxTokens: 1 })).toEqual({ messages, maxTokens: 1 });
  });

  it.each([
    ['a non-object', null, 'chat body must be an object'],
    [
      'an unknown field',
      { messages: [{ role: 'user', content: 'x' }], maxTokens: 1, temperature: 2 },
      'unknown chat field(s): temperature',
    ],
    ['no messages', { messages: [], maxTokens: 1 }, 'messages must be a non-empty array'],
    [
      'a bad role',
      { messages: [{ role: 'robot', content: 'x' }], maxTokens: 1 },
      'messages[0] must have role system, user, assistant or tool',
    ],
    [
      'non-string content',
      { messages: [{ role: 'user', content: 1 }], maxTokens: 1 },
      'messages[0] must have string content',
    ],
    [
      'a tool result with no call id',
      { messages: [{ role: 'tool', content: 'x' }], maxTokens: 1 },
      'messages[0] a tool message needs its toolCallId',
    ],
    [
      'requireToolCall without tools',
      { messages: [{ role: 'user', content: 'x' }], maxTokens: 1, requireToolCall: true },
      'requireToolCall needs tools',
    ],
    [
      'requireToolCall after a trailing assistant turn',
      {
        messages: [
          { role: 'user', content: 'x' },
          { role: 'assistant', content: 'partial' },
        ],
        maxTokens: 1,
        requireToolCall: true,
        tools: [{ type: 'function', function: { name: 'f', description: 'd', parameters: {} } }],
      },
      'requireToolCall needs messages that do not end with an assistant turn',
    ],
    [
      'a non-boolean requireToolCall',
      { messages: [{ role: 'user', content: 'x' }], maxTokens: 1, requireToolCall: 'yes' },
      'requireToolCall must be true or false',
    ],
    [
      'a malformed assistant tool call',
      { messages: [{ role: 'assistant', content: '', toolCalls: [{ name: 'f' }] }], maxTokens: 1 },
      'messages[0] toolCalls entries must be {id, name, arguments: object}',
    ],
    [
      'assistant tool calls that are not an array',
      { messages: [{ role: 'assistant', content: '', toolCalls: {} }], maxTokens: 1 },
      'messages[0] toolCalls must be an array',
    ],
    ['maxTokens over the cap', { messages: [{ role: 'user', content: 'x' }], maxTokens: 4097 }, MAX_TOKENS],
    // maxTokens is an integer in 1..MAX_TOKENS_CAP, refused outside it and never clamped (docs/architecture/index.md).
    ['a maxTokens of 0, under the bound', { messages: [{ role: 'user', content: 'x' }], maxTokens: 0 }, MAX_TOKENS],
    ['a maxTokens that is not an integer', { messages: [{ role: 'user', content: 'x' }], maxTokens: 1.5 }, MAX_TOKENS],
    ['a missing maxTokens', { messages: [{ role: 'user', content: 'x' }] }, MAX_TOKENS],
    ['tools that are not an array', { messages: [{ role: 'user', content: 'x' }], maxTokens: 1, tools: {} }, TOOLS],
    ['an empty tools array', { messages: [{ role: 'user', content: 'x' }], maxTokens: 1, tools: [] }, TOOLS],
    // At most MAX_TOOLS tools a request: one more is refused (docs/architecture/index.md).
    [
      'seventeen tools, one over the bound',
      { messages: [{ role: 'user', content: 'x' }], maxTokens: 1, tools: namedTools(17) },
      TOOLS,
    ],
    [
      'a tool without parameters',
      {
        messages: [{ role: 'user', content: 'x' }],
        maxTokens: 1,
        tools: [{ type: 'function', function: { name: 'f', description: 'd' } }],
      },
      'tools[0] must be {type: "function", function: {name, description, parameters}}',
    ],
    [
      'a tool with a bad name',
      {
        messages: [{ role: 'user', content: 'x' }],
        maxTokens: 1,
        tools: [{ type: 'function', function: { name: 'a b', description: 'd', parameters: {} } }],
      },
      'tools[0] must be {type: "function", function: {name, description, parameters}}',
    ],
    // Closed nested objects (index.md's closed request bodies; the s1 review's R1-DESIGN-015).
    [
      'a message with an unknown nested field (the OpenAI tool_calls shape)',
      { messages: [{ role: 'assistant', content: 'x', tool_calls: [] }], maxTokens: 1 },
      'messages[0] unknown field(s): tool_calls',
    ],
    [
      'a tool call with an unknown field',
      {
        messages: [
          { role: 'assistant', content: '', toolCalls: [{ id: 'l1', name: 'f', arguments: {}, strict: true }] },
        ],
        maxTokens: 1,
      },
      'messages[0] unknown field(s): strict',
    ],
    [
      'a tool call with an empty id',
      {
        messages: [{ role: 'assistant', content: '', toolCalls: [{ id: '', name: 'f', arguments: {} }] }],
        maxTokens: 1,
      },
      'messages[0] toolCalls entries must be {id, name, arguments: object}',
    ],
    [
      'a tool result with an unknown field',
      { messages: [{ role: 'tool', toolCallId: 'l1', content: 'x', name: 'f' }], maxTokens: 1 },
      'messages[0] unknown field(s): name',
    ],
    [
      'a tool call on a user turn',
      { messages: [{ role: 'user', content: 'x', toolCalls: [] }], maxTokens: 1 },
      'messages[0] unknown field(s): toolCalls',
    ],
    [
      'a tool definition with an unknown field',
      {
        messages: [{ role: 'user', content: 'x' }],
        maxTokens: 1,
        tools: [{ type: 'function', strict: true, function: { name: 'f', description: 'd', parameters: {} } }],
      },
      'tools[0] unknown field(s): strict',
    ],
    [
      'a tool function with an unknown field',
      {
        messages: [{ role: 'user', content: 'x' }],
        maxTokens: 1,
        tools: [{ type: 'function', function: { name: 'f', description: 'd', parameters: {}, strict: true } }],
      },
      'tools[0] function unknown field(s): strict',
    ],
    [
      'a duplicate tool name',
      {
        messages: [{ role: 'user', content: 'x' }],
        maxTokens: 1,
        tools: [
          { type: 'function', function: { name: 'f', description: 'd', parameters: {} } },
          { type: 'function', function: { name: 'f', description: 'e', parameters: {} } },
        ],
      },
      "tools[1] names f again; a tool's name is unique",
    ],
  ])('rejects %s', (_, body, message) => {
    // Its class and its whole message: toThrow given an error compares both.
    expect(() => parseChatRequest(body)).toThrow(new AgentRequestInvalid(message));
  });
});

describe('classify', () => {
  it.each([
    [new UnknownRecipe('r'), 'unknown_recipe'],
    [new UnknownImage('i'), 'unknown_image'],
    [new PrerequisiteMissing('Homebrew', 'install it'), 'prerequisite'],
    [new ToolInstallFailed('colima', 'out'), 'prerequisite'],
    [new ContainerRuntimeError('x'), 'container_runtime'],
    [new ContainerIsolationFailed('rule install', 'x'), 'container_runtime'],
    [new ModelFetchFailed('u', 'network', 'x'), 'model_fetch'],
    // resource-scheduler R9: the launch's question refused, or a model server's start at the launch.
    [new InsufficientResources('insufficient resources: x'), 'insufficient_resources'],
    [new ModelServerRefused('m', 'insufficient resources: x'), 'insufficient_resources'],
    [new ModelDigestMismatch('p', 'a', 'b'), 'model_fetch'],
    [new ModelCacheCorrupt('/m/sha256-x', 'model.gguf', 2, 1), 'model_fetch'],
    [new LockHeld('/l', 1), 'model_fetch'],
    [new LockHeld('/h/models/.lock-tiny-model', 1), 'model_fetch'],
    // The engine store's lock, in the home's engines folder, is the engine's (R9).
    [new LockHeld('/h/my home/engines/.lock-llama-cpp-1.0.0', 1), 'engine'],
    [new ModelServerFailed('m', 'x'), 'model_server'],
    [new ImageBuildFailed('t', 'x'), 'image_build'],
    [new ImageSourceMissing('/p'), 'image_build'],
    [new AgentStartFailed('a', 'x'), 'agent_start'],
    [new UnknownHandle('main', 'ghost-1'), 'unknown_handle'],
    [new ChannelNameInvalid('Bad'), 'bad_request'],
    [new DefinitionError('f', 'x'), 'internal'],
    [new UnknownTeam('t'), 'unknown_team'],
    [new TeamDefinitionError('f', 'm', 'x'), 'internal'],
    // The launch refusals of saved state, memory and modules, each from its own class (agent-persistence R2, R7, R12,
    // R14; extension-modules R25, R34).
    [new IdentityInUse('main/-/greet'), 'identity_in_use'],
    [new StateImageMismatch('main/-/greet', 'old-image', 'new-image', 'asha --reset-state'), 'state_image_mismatch'],
    [new StateSchemaChanged('main/-/greet', '1', '2', 'asha --reset-state'), 'state_schema_changed'],
    [new MemoryEgressForbidden('main'), 'memory_egress_forbidden'],
    [new ModuleRefused('x'), 'module_refused'],
    [new ModuleUnavailable('fixture_tool', 'x'), 'module_unavailable'],
    [new PersistMismatch('main', ['board'], 't', []), 'persist_mismatch'],
    [new StateInsideGitTree('/opt/asha/state'), 'state_inside_git_tree'],
    [new PendingFull('x'), 'pending_full'],
    [new FileSpaceUnavailable('main', 'volume', 'x'), 'container_runtime'],
    // A team's failure is its member's: the reason is the cause's.
    [new TeamLaunchFailed('t', 'm', new AgentStartFailed('a', 'x')), 'agent_start'],
    [new TeamLaunchFailed('t', 'm', new UnknownImage('i')), 'unknown_image'],
    // An application's API member whose document the daemon would not take (docs/plans/chat.md, step 7), by its own reason.
    [new ApiLaunchRefused('api_invalid', 'x'), 'api_invalid'],
    [new ApiLaunchRefused('api_version', 'x'), 'api_version'],
    [new TeamLaunchFailed('t', 'm', new ApiLaunchRefused('api_version', 'x')), 'api_version'],
    [new TypeError('boom'), 'internal'],
  ])('maps %s to %s', (error, reason) => {
    expect(classify(error)).toBe(reason);
  });
});

const FILE_TOOLS = ['list_files', 'read_file', 'write_file', 'append_file'];

describe("a recipe's documents at launch (collaborating-agents R2, R3; A1)", () => {
  it("places every document in the container's /workspace at its path, and hands the full-text ones to the agent in its welcome", async () => {
    const t = await setup({
      ...FIXTURE_RECIPE,
      tools: FILE_TOOLS,
      documents: [
        { path: 'greeting.md', fullText: true },
        { path: 'more/notes.md', fullText: false },
      ],
    } as typeof FIXTURE_RECIPE);
    await mkdir(join(t.root, 'recipes', 'more'), { recursive: true });
    await writeFile(join(t.root, 'recipes', 'greeting.md'), '1. Greet.\n');
    await writeFile(join(t.root, 'recipes', 'more', 'notes.md'), 'notes\n');
    t.connectOnStart();
    const agent = await t.supervisor.launchNew('greeter', t.main, t.quiet);
    expect(t.runtime.starts).toHaveLength(1);
    const spec = present(t.runtime.starts[0], 't.runtime.starts[0]');
    expect(spec.files).toEqual([
      { path: 'greeting.md', content: Buffer.from('1. Greet.\n') },
      { path: 'more/notes.md', content: Buffer.from('notes\n') },
    ]);
    expect(agent.guidance).toEqual([{ path: 'greeting.md', text: '1. Greet.\n' }]);
    // Its start, said once and whole, names every document it placed, in the recipe's order.
    expect(logged(t.logger, 'agent.starting')).toEqual([
      {
        level: 'info',
        event: 'agent.starting',
        fields: {
          channel: 'main',
          recipe: 'greeter',
          image: 'greeter-image',
          tag: spec.image,
          container: spec.name,
          member: null,
          documents: ['greeting.md', 'more/notes.md'],
        },
      },
    ]);
    // One launch, whole, and nothing else: the documents ride on the container's start, no call of their own.
    expect(t.runtime.calls).toEqual(firstLaunchCalls('main', spec));
    expect([t.runtime.stops, t.logger.events('warn'), t.logger.events('error')]).toEqual([[], [], []]);
  });

  it('a recipe with no documents starts its container with no files', async () => {
    const t = await setup();
    t.connectOnStart();
    await t.supervisor.launchNew('greeter', t.main, t.quiet);
    const spec = present(t.runtime.starts[0], 't.runtime.starts[0]');
    expect(spec.files).toEqual([]);
    expect(t.runtime.calls).toEqual(firstLaunchCalls('main', spec));
    expect([t.runtime.stops, t.logger.events('warn'), t.logger.events('error')]).toEqual([[], [], []]);
  });

  it('a missing document fails the launch naming it, before the runtime is touched or any container runs', async () => {
    const t = await setup({
      ...FIXTURE_RECIPE,
      tools: FILE_TOOLS,
      documents: [{ path: 'gone.md', fullText: true }],
    } as typeof FIXTURE_RECIPE);
    const error = await t.supervisor.launchNew('greeter', t.main, t.quiet).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DocumentMissing);
    expect((error as Error).message).toBe(
      `${join(t.root, 'recipes', 'greeter.json')}: document "gone.md" does not exist in the recipe's folder`,
    );
    expect(t.runtime.calls).toEqual([]);
  });

  it('documents without the four file tools fail the launch naming the recipe, before any container runs', async () => {
    const t = await setup({
      ...FIXTURE_RECIPE,
      tools: ['read_file'],
      documents: [{ path: 'greeting.md', fullText: true }],
    } as typeof FIXTURE_RECIPE);
    const error = await t.supervisor.launchNew('greeter', t.main, t.quiet).catch((e: unknown) => e);
    // Whole: its class, the recipe file it names, the recipe, and the file tools it does not select, in their order.
    const file = join(t.root, 'recipes', 'greeter.json');
    expect(error).toEqual(new DocumentsNeedFileTools(file, 'greeter', ['list_files', 'write_file', 'append_file']));
    expect((error as Error).message).toBe(
      `${file}: recipe greeter names documents, so it must select the four file tools; it does not select list_files, write_file, append_file`,
    );
    expect(t.runtime.calls).toEqual([]);
  });
});

describe("a pack team's run-models right at its launch (model-training-team R33)", () => {
  /** A pack `pack_rm` in the root's modules/: its director on its own image, scripted unless `scripted` is false. */
  async function runModelsPack(
    root: string,
    scripted: boolean,
    bases = ['tiny-model'],
    datasets = false,
    data: {
      readonly dataFolder?: true;
      readonly roots?: readonly unknown[];
      readonly restart?: { readonly max: number; readonly withinMs: number };
    } = {},
  ): Promise<PackRoot> {
    const raw = {
      id: 'pack_rm',
      kind: 'TeamPack',
      version: '0.1.0',
      licence: { id: 'Apache-2.0', url: 'https://example.com/license', read: '2026-11-26' },
      hosts: [],
      secrets: [],
      cost: { model: 'local' },
      python: [
        {
          id: 'train',
          mode: 'host',
          python: '3.14',
          lock: 'python/train/requirements.lock',
          licences: 'python/train/licences.json',
          memoryGiB: 4,
          serve: { entry: 'python/train/serve.py' },
          job: { entry: 'python/train/job.py' },
        },
      ],
      commands: [
        {
          name: 'quantise',
          description: 'Quantises.',
          classes: [],
          timeoutMs: 7_200_000,
          env: 'train',
          prefix: [],
          job: { gpu: true, resumable: false, diskGiB: 1, floorGiB: 2, peakGiB: 6 },
          arguments: {},
        },
        ...(datasets
          ? [
              {
                name: 'adapt_dataset',
                description: 'Adapts a staged dataset.',
                classes: [],
                timeoutMs: 600_000,
                env: 'train',
                prefix: [],
                job: { gpu: false, resumable: false, diskGiB: 1, floorGiB: 1, peakGiB: 1 },
                arguments: { measure: { type: 'enum', values: ['function-calling'], description: 'The measure.' } },
              },
            ]
          : []),
      ],
      runModels: { member: 'director', commands: ['quantise'], bases },
    };
    const written = await writeModuleDir(
      raw,
      {
        'team.json': JSON.stringify({
          id: 'pack_rm',
          description: 'A run-models pack.',
          entry: 'director',
          members: [{ name: 'director', recipe: 'director.json' }],
          ...(data.dataFolder === undefined ? {} : { dataFolder: true }),
        }),
        'director.json': JSON.stringify({
          ...FIXTURE_RECIPE,
          id: 'director',
          image: 'rm-director',
          ...(datasets ? { datasets: true } : {}),
          ...(data.roots === undefined ? {} : { roots: data.roots }),
          ...(data.restart === undefined ? {} : { restart: data.restart }),
        }),
        'images/rm-director/image.json': JSON.stringify(scripted ? { tools: [], scripted: true } : { tools: [] }),
        'images/rm-director/Dockerfile': 'FROM scratch\n',
        'python/train/requirements.lock': `torch==2.9.0 \\\n  --hash=sha256:${'a'.repeat(64)}\n`,
        'python/train/licences.json': '[]',
        'python/train/serve.py': 'serve',
        'python/train/job.py': 'job',
      },
      join(root, 'modules'),
    );
    const manifest = parseModuleManifest(
      JSON.parse(await readFile(join(written, 'module.json'), 'utf8')),
      join(written, 'module.json'),
      'pack_rm',
    );
    return { id: 'pack_rm', manifest, dir: written };
  }
  const phases = () => {
    const lines: string[] = [];
    const sink = {
      member: () => undefined,
      phase: (p: string, detail: string) => lines.push(`${p}: ${detail}`),
      announced: () => undefined,
      launched: () => undefined,
      teamLaunched: () => undefined,
      resent: () => undefined,
    };
    return { lines, sink };
  };

  it('prints the right as the install summary does, one line for each base, before any member is prepared', async () => {
    const root = await fixtureRoot();
    const pack = await runModelsPack(root, true);
    const t = await setup(FIXTURE_RECIPE, { tools: [] }, { root, packs: [pack] });
    const { lines, sink } = phases();
    await t.supervisor.launchTeam('pack_rm', t.main, sink).catch(() => undefined);
    const line =
      'modules: run models: director may have asha serve files its command quantise writes, as tiny-model (1 GiB)';
    expect(lines.filter((l) => l.includes('run models'))).toEqual([line]);
    expect(lines.indexOf(line)).toBe(0);
  });

  it('a right its pack could not be installed with fails the launch naming the field, and no container runs', async () => {
    const root = await fixtureRoot();
    const pack = await runModelsPack(root, false);
    const t = await setup(FIXTURE_RECIPE, { tools: [] }, { root, packs: [pack] });
    const { lines, sink } = phases();
    const error = await t.supervisor.launchTeam('pack_rm', t.main, sink).catch((e: unknown) => e);
    expect(error).toStrictEqual(
      new RunModelsRefused(
        'runModels.member',
        '"director" runs image "rm-director", which is not scripted: no model is given the run-model routes',
      ),
    );
    expect([lines, t.runtime.starts]).toEqual([[], []]);
  });

  /** A second chat entry of the tree, `base-model`, with a recorded peak: a base no member's recipe names. */
  async function withBaseEntry(root: string): Promise<void> {
    await writeFile(
      join(root, 'catalogue', 'base-model.json'),
      JSON.stringify({
        kind: 'chat',
        id: 'base-model',
        repo: 'Org/Base-GGUF',
        revision: 'c'.repeat(40),
        weights: 'base.gguf',
        files: [{ path: 'base.gguf', size: 1, sha256: 'd'.repeat(64) }],
        license: {
          id: 'apache-2.0',
          source: `https://huggingface.co/Org/Base-GGUF/blob/${'c'.repeat(40)}/README.md`,
          verified: '2026-11-26',
        },
        serve: { contextSize: 8_192, residentPeakGiB: 17.9 },
        chat: FIXTURE_CHAT_DEFAULTS,
        toolCallStart: FIXTURE_TOOL_CALL_START,
      }),
    );
    // A pack image's built source, as `npm run build` stages it.
    await mkdir(join(root, 'dist', 'images', 'rm-director'), { recursive: true });
    await writeFile(join(root, 'dist', 'images', 'rm-director', 'Dockerfile'), 'FROM scratch\n');
  }

  it('downloads and verifies each base before any container starts, its progress the phase model (Answered 37)', async () => {
    const root = await fixtureRoot();
    await withBaseEntry(root);
    const pack = await runModelsPack(root, true, ['base-model']);
    const t = await setup(FIXTURE_RECIPE, { tools: [] }, { root, packs: [pack] });
    t.store.events = ['1 of 2 GiB'];
    const startsAtBase: number[] = [];
    const ensure = t.store.ensure.bind(t.store);
    vi.spyOn(t.store, 'ensure').mockImplementation((entry, options) => {
      startsAtBase.push(t.runtime.starts.length);
      return ensure(entry, options);
    });
    t.connectOnStart('director');
    const { lines, sink } = phases();
    await t.supervisor.launchTeam('pack_rm', t.main, sink);
    // The base first, with no container yet; then the director's own model, as its start ensures it.
    expect(t.store.ensured).toEqual(['base-model', 'tiny-model']);
    expect(startsAtBase[0]).toBe(0);
    expect(lines.filter((l) => l.startsWith('model: '))).toEqual([
      'model: 1 of 2 GiB',
      'model: base-model cached',
      'model: 1 of 2 GiB',
      'model: tiny-model cached',
    ]);
  });

  it("a base whose download fails fails the launch with the store's error, and no container starts (Answered 37)", async () => {
    const root = await fixtureRoot();
    await withBaseEntry(root);
    const pack = await runModelsPack(root, true, ['base-model']);
    const t = await setup(FIXTURE_RECIPE, { tools: [] }, { root, packs: [pack] });
    const failed = new ModelFetchFailed(
      'https://huggingface.co/Org/Base-GGUF/resolve/x/base.gguf',
      'http_status',
      'HTTP 503',
    );
    vi.spyOn(t.store, 'ensure').mockRejectedValue(failed);
    const error = await t.supervisor.launchTeam('pack_rm', t.main, phases().sink).catch((e: unknown) => e);
    expect(error).toBe(failed);
    expect(t.runtime.starts).toEqual([]);
  });

  /** A pack team that says "dataFolder": true, its data folder granted in folders.json, and a real gate over it. */
  async function dataFolderTeam(roots?: readonly unknown[]) {
    const root = await fixtureRoot();
    const pack = await runModelsPack(root, true, ['tiny-model'], false, {
      dataFolder: true,
      ...(roots === undefined ? {} : { roots }),
    });
    await mkdir(join(root, 'dist', 'images', 'rm-director'), { recursive: true });
    await writeFile(join(root, 'dist', 'images', 'rm-director', 'Dockerfile'), 'FROM scratch\n');
    // The gate's ASHA_HOME and the user's home apart from the daemon's test home, the data folder in neither.
    const gateHome = await realpath(await mkdtemp(join(tmpdir(), 'asha-gate-home-')));
    const userHome = await realpath(await mkdtemp(join(tmpdir(), 'asha-user-home-')));
    const folder = await realpath(await mkdtemp(join(tmpdir(), 'asha-job-folder-')));
    await writeFile(
      join(gateHome, 'folders.json'),
      `${JSON.stringify({ recipes: {}, teams: {}, dataFolders: { pack_rm: folder } })}\n`,
      { mode: 0o600 },
    );
    const gate = new DataFolderGate({ ashaHome: gateHome, home: userHome, locks: new FolderLocks() });
    const asked: string[][] = [];
    const dataFolders = {
      hold: (team: string, launch: string) => {
        asked.push([team, launch]);
        return gate.hold(team, launch);
      },
    };
    const t = await setup(FIXTURE_RECIPE, { tools: [] }, { root, packs: [pack], dataFolders });
    return { t, folder, gate, gateHome, asked };
  }

  it('a data folder team with none set fails naming --set-data-folder, before any base or container (R21, A19)', async () => {
    const { t, gateHome, asked } = await dataFolderTeam();
    await writeFile(join(gateHome, 'folders.json'), `${JSON.stringify({ recipes: {}, teams: {} })}\n`, { mode: 0o600 });
    const error = await t.supervisor.launchTeam('pack_rm', t.main, phases().sink).catch((e: unknown) => e);
    expect(error).toStrictEqual(
      new ModuleRefused(
        'team pack_rm: team pack_rm has no data folder: set one with asha --set-data-folder team=pack_rm path=<path>',
      ),
    );
    expect([asked, t.store.ensured, t.runtime.starts]).toEqual([[['pack_rm', 'team pack_rm on channel main']], [], []]);
  });

  it('holds its folder while the team is online, makes run/, mounts nothing of it, and refuses a second launch naming the first (R21, A19)', async () => {
    const { t, folder, gate } = await dataFolderTeam();
    t.connectOnStart('director');
    await t.supervisor.launchTeam('pack_rm', t.main, phases().sink);
    expect((await stat(join(folder, 'run'))).isDirectory()).toBe(true);
    expect(JSON.stringify(t.runtime.starts).includes(folder)).toBe(false);
    const second = await t.supervisor
      .launchTeam('pack_rm', t.channels.get('other'), phases().sink)
      .catch((e: unknown) => e);
    expect(second).toStrictEqual(
      new ModuleRefused(`team pack_rm: the folder ${folder} is held by the launch team pack_rm on channel main`),
    );
    expect(t.runtime.starts).toHaveLength(1);
    await t.supervisor.stopChannel('main', 'cli', () => undefined);
    // Its last member gone: the folder is free again.
    const again = await gate.hold('pack_rm', 'team pack_rm on channel other');
    expect(again).toEqual({ ok: true, folder, release: expect.any(Function) as unknown });
  });

  it('a launch that fails after the hold gives the folder back (R21)', async () => {
    const { t, folder, gate } = await dataFolderTeam();
    vi.spyOn(t.store, 'ensure').mockRejectedValue(new Error('no base'));
    const error = await t.supervisor.launchTeam('pack_rm', t.main, phases().sink).catch((e: unknown) => e);
    expect([error, t.runtime.starts]).toEqual([new Error('no base'), []]);
    expect(await gate.hold('pack_rm', 'team pack_rm on channel other')).toEqual({
      ok: true,
      folder,
      release: expect.any(Function) as unknown,
    });
  });

  it("a member refused at the record's last separation check leaves the folder free, never held (the short review's R1-RELIABILITY-001)", async () => {
    const { t, folder, gate } = await dataFolderTeam();
    t.connectOnStart('director');
    const refused = new MemoryEgressForbidden('main', 'director is cloud-granted, and a keeper on it keeps memory');
    // R25's check again as the record is made (buildAgentRecord), with no await before it joins the channel: refused
    // there, as a launch of the other kind that joined first would refuse it; every earlier check passes.
    const separation = vi
      .spyOn(
        AgentSupervisor.prototype as unknown as { separation: () => MemoryEgressForbidden | undefined },
        'separation',
      )
      .mockImplementation(() => (new Error().stack?.includes('buildAgentRecord') === true ? refused : undefined));
    try {
      const error = await t.supervisor.launchTeam('pack_rm', t.main, phases().sink).catch((e: unknown) => e);
      expect([error, (error as TeamLaunchFailed).cause]).toEqual([expect.any(TeamLaunchFailed), refused]);
    } finally {
      separation.mockRestore();
    }
    expect([t.runtime.starts, t.supervisor.list()]).toEqual([[], []]);
    expect(await gate.hold('pack_rm', 'team pack_rm on channel other')).toEqual({
      ok: true,
      folder,
      release: expect.any(Function) as unknown,
    });
  });

  it("datasetCaller names the folder the launch holds, not the one folders.json names after a --set-data-folder (the short review's R1-DESIGN-001)", async () => {
    const { t, folder, gateHome } = await dataFolderTeam();
    t.connectOnStart('director');
    await t.supervisor.launchTeam('pack_rm', t.main, phases().sink);
    const caller = { granted: false, team: 'pack_rm', measures: [], dataFolder: folder };
    expect(await t.supervisor.datasetCaller(t.token())).toStrictEqual(caller);
    // The team re-pointed mid-run, as --set-data-folder writes it: the run's stages still go to the folder it holds.
    const elsewhere = await realpath(await mkdtemp(join(tmpdir(), 'asha-job-folder-')));
    await writeFile(
      join(gateHome, 'folders.json'),
      `${JSON.stringify({ recipes: {}, teams: {}, dataFolders: { pack_rm: elsewhere } })}\n`,
      { mode: 0o600 },
    );
    expect(await t.supervisor.datasetCaller(t.token())).toStrictEqual(caller);
  });

  it("a member of a data folder team whose recipe names a root job is refused, the name being the data folder's (R21)", async () => {
    const elsewhere = await realpath(await mkdtemp(join(tmpdir(), 'asha-root-')));
    const { t } = await dataFolderTeam([{ name: 'job', path: elsewhere, mode: 'read' }]);
    const error = await t.supervisor.launchTeam('pack_rm', t.main, phases().sink).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TeamLaunchFailed);
    expect((error as Error).message).toMatch(
      /^team pack_rm: member "director" did not start: .*director\.json: root job is its team's data folder \(model-training-team R21\): a member of a team that says "dataFolder": true names no root job$/,
    );
    expect(t.runtime.starts).toEqual([]);
  });

  it("runModelCaller names a pack team member's channel, pack, member name and its pack's runModels", async () => {
    const root = await fixtureRoot();
    const pack = await runModelsPack(root, true);
    // A pack image's built source, as `npm run build` stages it.
    await mkdir(join(root, 'dist', 'images', 'rm-director'), { recursive: true });
    await writeFile(join(root, 'dist', 'images', 'rm-director', 'Dockerfile'), 'FROM scratch\n');
    const t = await setup(FIXTURE_RECIPE, { tools: [] }, { root, packs: [pack] });
    t.connectOnStart('director');
    await t.supervisor.launchTeam('pack_rm', t.main, phases().sink);
    expect(await t.supervisor.runModelCaller(t.token())).toEqual({
      channel: 'main',
      module: 'pack_rm',
      member: 'director',
      grant: { member: 'director', commands: ['quantise'], bases: ['tiny-model'] },
    });
  });

  it("runModelCaller names the same caller for the member's restarted container, by its new token alone (A36)", async () => {
    const root = await fixtureRoot();
    const pack = await runModelsPack(root, true, ['tiny-model'], false, { restart: { max: 2, withinMs: 60_000 } });
    await mkdir(join(root, 'dist', 'images', 'rm-director'), { recursive: true });
    await writeFile(join(root, 'dist', 'images', 'rm-director', 'Dockerfile'), 'FROM scratch\n');
    const t = await setup(FIXTURE_RECIPE, { tools: [] }, { root, packs: [pack] });
    t.connectOnStart('director');
    await t.supervisor.launchTeam('pack_rm', t.main, phases().sink);
    const first = t.token(0);
    const caller = await t.supervisor.runModelCaller(first);
    t.runtime.exit(present(t.runtime.starts[0], 'the first start').name, 1);
    // The restart's container, online under a token of its own.
    await until(async () => {
      await t.supervisor.runModelCaller(t.token(1));
    });
    // The service keys a run model by channel, pack and member (run-model-service), so this caller's run models,
    // and its calls, are the restarted container's.
    expect([t.token(1) === first, await t.supervisor.runModelCaller(t.token(1))]).toEqual([false, caller]);
    expect(caller).toEqual({
      channel: 'main',
      module: 'pack_rm',
      member: 'director',
      grant: { member: 'director', commands: ['quantise'], bases: ['tiny-model'] },
    });
    await expect(t.supervisor.runModelCaller(first)).rejects.toThrow(AgentRequestInvalid);
  });

  it("datasetCaller names a datasets: true member's grant, team and its pack's adapt_dataset measures (R20, Answered 30)", async () => {
    const root = await fixtureRoot();
    const pack = await runModelsPack(root, true, ['tiny-model'], true);
    await mkdir(join(root, 'dist', 'images', 'rm-director'), { recursive: true });
    await writeFile(join(root, 'dist', 'images', 'rm-director', 'Dockerfile'), 'FROM scratch\n');
    const t = await setup(FIXTURE_RECIPE, { tools: [] }, { root, packs: [pack] });
    t.connectOnStart('director');
    await t.supervisor.launchTeam('pack_rm', t.main, phases().sink);
    expect(await t.supervisor.datasetCaller(t.token())).toStrictEqual({
      granted: true,
      team: 'pack_rm',
      measures: ['function-calling'],
      dataFolder: undefined,
    });
  });

  it('datasetCaller: an agent of no team is not granted and has no measures; a token not online is refused', async () => {
    const t = await setup();
    t.connectOnStart();
    await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    expect(await t.supervisor.datasetCaller(t.token())).toStrictEqual({
      granted: false,
      team: null,
      measures: [],
      dataFolder: undefined,
    });
    await expect(t.supervisor.datasetCaller('not-a-token')).rejects.toThrow(AgentRequestInvalid);
  });

  it('an agent of no team is named with no member and no grant; a token not online is refused', async () => {
    const t = await setup();
    t.connectOnStart();
    await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    expect(await t.supervisor.runModelCaller(t.token())).toEqual({
      channel: 'main',
      module: 'greeter',
      member: null,
      grant: undefined,
    });
    await expect(t.supervisor.runModelCaller('not-a-token')).rejects.toThrow(AgentRequestInvalid);
  });

  describe('a measurement call (R33 "The call", R37; A40\'s unit half)', () => {
    const RUN = 'job 9f3c2a7b1d4e5f60/model-q8_0.gguf';
    /** A base entry whose chat holds sampling fields and kwargs: only the kwargs are sent (A40). */
    const BASE_ENTRY = {
      id: 'qwen3-8b-q8_0',
      kind: 'chat',
      toolCallStart: '<tool_call>\n',
      chat: {
        temperature: 0.7,
        top_p: 0.8,
        top_k: 20,
        min_p: 0,
        presence_penalty: 1.5,
        chat_template_kwargs: { enable_thinking: false },
      },
      serve: { contextSize: 8192, residentPeakGiB: 17.9 },
    } as unknown as ChatModelEntry;
    const SERVED = {
      ok: true as const,
      endpoint: { baseUrl: 'http://127.0.0.1:9999', model: 'run-9f3c2a7b1d4e5f60-cccccccccccccccc', apiKey: 'k' },
      server: 3,
      base: BASE_ENTRY,
    };
    async function measuring(options: Parameters<typeof setup>[2] = {}) {
      // The calling recipe's chat, which a measurement call ignores whole (A40).
      const t = await setup(
        {
          ...FIXTURE_RECIPE,
          chat: { temperature: 0.2, chat_template_kwargs: { enable_thinking: true } },
        } as typeof FIXTURE_RECIPE,
        undefined,
        options,
      );
      t.connectOnStart();
      await t.supervisor.ensureOnline('greeter', t.main, t.sink);
      t.runModels.serving.set(RUN, SERVED);
      return t;
    }
    const ask = { messages: [{ role: 'user' as const, content: 'hi' }], maxTokens: 8, model: RUN };

    it("is sent with the base entry's kwargs and no sampling field, answered with its measurement, spent nowhere, no prompt stored", async () => {
      const t = await measuring();
      const spent = vi.spyOn(t.main, 'spend');
      const response = await t.supervisor.chat(t.token(), ask, t.delivered(), OPEN);
      await storeSettled();
      expect(response).toEqual({
        ok: true,
        text: 'hello',
        toolCalls: [],
        measurement: { finishReason: 'stop', promptTokens: 1893, completionTokens: 2, server: 3 },
      });
      expect(t.modelFetch.requests.map((r) => r.url)).toEqual(['http://127.0.0.1:9999/v1/chat/completions']);
      expect(t.modelFetch.bodies()).toEqual([
        {
          chat_template_kwargs: { enable_thinking: false },
          model: 'run-9f3c2a7b1d4e5f60-cccccccccccccccc',
          messages: [{ role: 'user', content: 'hi' }],
          max_tokens: 8,
          stream: true,
          stream_options: { include_usage: true },
          return_progress: true,
        },
      ]);
      expect([spent.mock.calls, t.runModels.asked]).toEqual([[], [`main null ${RUN}`]]);
    });

    it("ten measurement calls: each answered with its server's number, none spent, no /tokenize or /completion asked (A40)", async () => {
      const t = await measuring();
      // The number the service names, as its POST answered it (run-model-service "names its endpoint, server…").
      t.runModels.serving.set(RUN, { ...SERVED, server: 7 });
      const spent = vi.spyOn(t.main, 'spend');
      const servers: unknown[] = [];
      for (let i = 0; i < 10; i += 1) {
        const response = await t.supervisor.chat(t.token(), ask, t.delivered(), OPEN);
        servers.push(response.ok ? response.measurement?.server : response);
      }
      await storeSettled();
      expect(servers).toEqual(Array.from({ length: 10 }, () => 7));
      expect(t.modelFetch.requests.map((r) => r.url)).toEqual(
        Array.from({ length: 10 }, () => 'http://127.0.0.1:9999/v1/chat/completions'),
      );
      expect(spent.mock.calls).toEqual([]);
      // The same spy sees a call of the recipe's own model spent: the ten above were spent nowhere, not unobserved.
      await t.supervisor.chat(t.token(), { messages: ask.messages, maxTokens: 8 }, t.delivered(), OPEN);
      expect(spent.mock.calls).toHaveLength(1);
    });

    it.each(['requireToolCall', 'images', 'temperature'])(
      'a call holding %s is refused naming it, nothing sent',
      async (field) => {
        const t = await measuring();
        const refused = t.supervisor.chat(t.token(), { ...ask, [field]: true }, t.delivered(), OPEN);
        await expect(refused).rejects.toThrow(
          new AgentRequestInvalid(`a measurement call takes messages, maxTokens, tools and model alone, not ${field}`),
        );
        expect(t.modelFetch.requests).toEqual([]);
      },
    );

    it('logs model.chat under the run model and its server, sends the key, and publishes its deltas then model_done', async () => {
      const t = await measuring();
      const events: unknown[] = [];
      t.main.watchAll((e) => events.push(e));
      await t.supervisor.chat(t.token(), ask, t.delivered(), OPEN);
      await storeSettled();
      expect(logged(t.logger, 'model.chat')).toEqual([
        {
          level: 'info',
          event: 'model.chat',
          fields: {
            handle: 'greet-1',
            channel: 'main',
            model: RUN,
            server: 3,
            ms: 0,
            ttfcMs: 0,
            chunks: 5,
            promptTokens: 1893,
            completionTokens: 2,
            cachedTokens: 1790,
            images: 0,
            audio: 0,
            toolCalls: [],
          },
        },
      ]);
      const headers = new Headers(present(t.modelFetch.requests[0], 'the request').init?.headers);
      expect(headers.get('authorization')).toBe('Bearer k');
      const call = present(
        t.spans.find((r) => r.name === 'asha.chat'),
        "span named 'asha.chat'",
      ).spanId;
      const models = events.filter((e) => (e as { type: string }).type.startsWith('model_'));
      const conversation = (models[0] as { conversation: string }).conversation;
      const base = { type: 'model_delta', handle: 'greet-1', conversation, call, part: 'text' };
      expect(models).toEqual([
        // applications R125: the call begun, to the channel's watchers, before its first piece; image-generation R45:
        // its start and end name the run model it reaches.
        { type: 'model_start', handle: 'greet-1', conversation, call, model: RUN },
        { ...base, seq: 0, text: 'hel' },
        { ...base, seq: 1, text: 'lo' },
        { type: 'model_done', handle: 'greet-1', conversation, call, outcome: 'ok', model: RUN },
      ]);
    });

    it('a failed call is answered as its failure, published model_done with its reason, logged model.chat_failed, spent nowhere', async () => {
      const t = await measuring();
      const error = { error: { code: 500, message: 'slot unavailable', type: 'server_error' } };
      (t.supervisor as unknown as { props: { fetch: typeof fetch } }).props.fetch = new FakeFetch(
        () =>
          new Response(`data: ${JSON.stringify(error)}\n\n`, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          }),
      ).fetch;
      const spent = vi.spyOn(t.main, 'spend');
      const events: unknown[] = [];
      t.main.watchAll((e) => events.push(e));
      const detail = `the stream reported an error: ${JSON.stringify(error)}`;
      expect(await t.supervisor.chat(t.token(), ask, t.delivered(), OPEN)).toEqual({
        ok: false,
        reason: 'upstream_error',
        detail,
      });
      expect(
        events
          .filter((e) => (e as { type: string }).type.startsWith('model_'))
          .map((e) => [
            (e as { type: string }).type,
            (e as { outcome?: string }).outcome,
            (e as { model: string }).model,
          ]),
      ).toEqual([
        ['model_start', undefined, RUN],
        ['model_done', 'upstream_error', RUN],
      ]);
      expect(
        logged(t.logger, 'model.chat_failed').map((e) => [e.level, e.fields['model'], e.fields['reason']]),
      ).toEqual([['error', RUN, 'upstream_error']]);
      expect(spent.mock.calls).toEqual([]);
    });

    it("sends the item's tools in the base entry's toolParameters form", async () => {
      const t = await measuring();
      t.runModels.serving.set(RUN, { ...SERVED, base: { ...BASE_ENTRY, toolParameters: 'flat' } });
      const parameters = {
        type: 'object',
        anyOf: [
          { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] },
          { type: 'object', properties: { b: { type: 'string' } }, required: ['b'] },
        ],
      };
      const tool = { type: 'function' as const, function: { name: 'pick', description: 'Picks.', parameters } };
      await t.supervisor.chat(t.token(), { ...ask, tools: [tool] }, t.delivered(), OPEN);
      const flat = flatToolParameters(parameters);
      expect(flat).not.toEqual(parameters);
      expect(t.modelFetch.bodies().map((b) => (b as { tools?: unknown }).tools)).toEqual([
        [{ ...tool, function: { ...tool.function, parameters: flat } }],
      ]);
    });

    it("is bounded by the base entry's own firstChunkBoundMs and idleBoundMs (R33), each named, not the defaults", async () => {
      const t = await measuring();
      // Each longer than its default (102,000 and 33,000 ms), so a call that took the defaults ends sooner.
      const serve = { ...BASE_ENTRY.serve, firstChunkBoundMs: 140_000, idleBoundMs: 45_000 };
      t.runModels.serving.set(RUN, { ...SERVED, base: { ...BASE_ENTRY, serve } });
      const setFetch = (fetch: typeof globalThis.fetch) => {
        (t.supervisor as unknown as { props: { fetch: typeof globalThis.fetch } }).props.fetch = fetch;
      };
      const settling = () => {
        const state = { settled: false };
        const pending = t.supervisor.chat(t.token(), ask, t.delivered(), OPEN).then((r) => {
          state.settled = true;
          return r;
        });
        return { state, pending };
      };
      // A server that answers nothing: the base's first-chunk bound.
      setFetch(new FakeFetch((_url, init) => hangUntilAborted(init)).fetch);
      const hanging = settling();
      await vi.advanceTimersByTimeAsync(140_000 - 1);
      expect(hanging.state.settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await hanging.pending).toEqual({
        ok: false,
        reason: 'timeout',
        detail: 'no chunk within the queue bound of 140000 ms after the request was sent',
      });
      // A server that sends one chunk and then nothing: the base's idle bound.
      setFetch(
        new FakeFetch((_url, init) => {
          const signal = present(init?.signal ?? undefined, "the call's signal");
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(sseText(llamaChunks({ content: ['He'] }).slice(0, 2))));
              signal.addEventListener('abort', () => {
                controller.error(signal.reason);
              });
            },
          });
          return Promise.resolve(new Response(body, { headers: { 'content-type': 'text/event-stream' } }));
        }).fetch,
      );
      const stalling = settling();
      await vi.advanceTimersByTimeAsync(45_000 - 1);
      expect(stalling.state.settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await stalling.pending).toEqual({
        ok: false,
        reason: 'timeout',
        detail: 'no chunk within the idle bound of 45000 ms after the previous chunk',
      });
    });

    it("a maxTokens over the recipe's bound is refused, nothing sent", async () => {
      const t = await measuring();
      await expect(t.supervisor.chat(t.token(), { ...ask, maxTokens: 4_097 }, t.delivered(), OPEN)).rejects.toThrow(
        AgentRequestInvalid,
      );
      expect(t.modelFetch.requests).toEqual([]);
    });

    it("sends the measured item's tools, none of them the agent's own (R34 (2)), and writes the run model in its transcript line", async () => {
      const recorded: ModelExchange[] = [];
      const t = await measuring({
        transcript: {
          channelEvent: () => undefined,
          conversationEnded: () => undefined,
          modelExchange: (exchange) => recorded.push(exchange),
          moduleCall: () => undefined,
        },
      });
      const lookup = {
        type: 'function' as const,
        function: { name: 'lookup_order', description: 'Finds an order.', parameters: { type: 'object' } },
      };
      const response = await t.supervisor.chat(t.token(), { ...ask, tools: [lookup] }, t.delivered(), OPEN);
      expect(response).toMatchObject({ ok: true, toolCalls: [] });
      expect(t.modelFetch.bodies().map((b) => (b as { tools?: unknown }).tools)).toEqual([[lookup]]);
      expect(recorded.map((e) => [e.model, e.recipe])).toEqual([[RUN, 'greeter']]);
    });

    it('a run model whose server has ended answers unavailable, nothing sent', async () => {
      const t = await measuring();
      const ended = { ok: false as const, reason: 'unavailable' as const, detail: `${RUN}'s server 3 has ended` };
      t.runModels.serving.set(RUN, ended);
      expect(await t.supervisor.chat(t.token(), ask, t.delivered(), OPEN)).toEqual(ended);
      expect(t.modelFetch.requests).toEqual([]);
    });

    it('a name the service does not serve to this caller is refused as an unknown model, nothing sent', async () => {
      const t = await measuring();
      t.runModels.admits = () => false;
      await expect(t.supervisor.chat(t.token(), ask, t.delivered(), OPEN)).rejects.toThrow(
        new AgentRequestInvalid(`model "${RUN}" is unknown: no run model greet-1 may call`),
      );
      expect(t.modelFetch.requests).toEqual([]);
    });
  });

  it("a channel's stop removes its run models once its agents are gone, before its file space", async () => {
    const t = await setup();
    t.connectOnStart();
    await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    const volume = 'removeVolume asha-abcd1234-0123abcd-main';
    const atRemoval: unknown[] = [];
    t.runModels.onRemove = (channel) =>
      atRemoval.push([channel, t.supervisor.list().length, t.runtime.calls.includes(volume)]);
    await t.supervisor.stopChannel('main', 'cli', () => undefined);
    // No agent left, the file space not yet removed; then it is.
    expect([atRemoval, t.runtime.calls.includes(volume), t.supervisor.list()]).toEqual([
      [['main', 0, false]],
      true,
      [],
    ]);
  });

  it("a channel's stop that fails, an agent's exit never seen, removes no run model", async () => {
    const t = await setup();
    t.connectOnStart();
    const agent = await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    t.runtime.onStop = () => Promise.resolve(undefined);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const stopping = t.supervisor.stopChannel('main', 'cli', () => undefined).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await stopping).toStrictEqual(new ChannelStopFailed('main', `${agent.handle} still running after the stop`));
    expect(t.runModels.removed).toEqual([]);
  });
});

describe('launching a team (collaborating-agents R5, R11; A9)', () => {
  const member = (id: string, over: Record<string, unknown> = {}) =>
    JSON.stringify({ ...FIXTURE_RECIPE, id, description: `The ${id}.`, prompt: `you are the ${id}.`, ...over });
  async function teamSetup(
    members: readonly { name: string; recipe: string }[],
    files: Record<string, string>,
    options: Parameters<typeof setup>[2] = {},
  ) {
    const t = await setup(FIXTURE_RECIPE, { tools: [] }, options);
    const dir = join(t.root, 'teams', 'crew');
    await mkdir(dir, { recursive: true });
    // Its first member is its entry (team-default-recipient R1).
    const entry = members[0]?.name;
    await writeFile(join(dir, 'team.json'), JSON.stringify({ id: 'crew', description: 'A crew.', entry, members }));
    for (const [path, content] of Object.entries(files)) await writeFile(join(dir, path), content);
    const events: string[] = [];
    const sink = {
      member: (name: string, recipe: string) => events.push(`member ${name} ${recipe}`),
      phase: () => undefined,
      announced: (m: ChannelMessage) => events.push(`announced ${m.from}`),
      launched: (a: { handle: string }) => events.push(`launched ${a.handle}`),
      teamLaunched: () => events.push('team launched'),
      resent: () => undefined,
    };
    return { ...t, dir, events, sink };
  }

  it('a team putting a member whose image keeps memory beside a cloud-granted one is refused before any member starts (extension-modules R25)', async () => {
    // A cloud module granted (a module that lists a host, its secret set) to scout; memo on an image keeping memory.
    const home = await mkdtemp(join(tmpdir(), 'asha-mix-'));
    const search = await installedModule(home, cloudToolManifest());
    await storeSecrets(home, 'fixture_search', ['SEARCH_KEY']);
    const t = await teamSetup(
      [
        { name: 'memo', recipe: 'memo.json' },
        { name: 'scout', recipe: 'scout.json' },
      ],
      {
        'memo.json': member('memo', { image: 'keeper-image' }),
        'scout.json': member('scout', {
          messageTimeoutMs: 5_000 + TURN_OVERHEAD_MS,
          modules: ['fixture_search/search'],
        }),
      },
      { installed: new Map([['fixture_search', search]]), home },
    );
    await mkdir(join(t.root, 'images', 'keeper-image'), { recursive: true });
    await mkdir(join(t.root, 'dist', 'images', 'keeper-image', 'src'), { recursive: true });
    await writeFile(join(t.root, 'images', 'keeper-image', 'Dockerfile'), 'FROM scratch\n');
    await writeFile(join(t.root, 'images', 'keeper-image', 'image.json'), JSON.stringify(KEEPER_MANIFEST));
    await writeFile(join(t.root, 'dist', 'images', 'keeper-image', 'src', 'main.js'), '// agent\n');
    t.connectOnStart();
    const error = await t.supervisor.launchTeam('crew', t.main, t.sink).catch((e: unknown) => e);
    // Whole: the team, the cloud-granted member it names, and R25's refusal naming both members as its cause.
    expect(error).toEqual(
      new TeamLaunchFailed(
        'crew',
        'scout',
        new MemoryEgressForbidden(
          'main',
          'team crew puts memo, whose image keeps memory, beside scout, which is cloud-granted',
        ),
      ),
    );
    expect((error as Error).message).toBe(
      'team crew: member "scout" did not start: channel main: team crew puts memo, whose image keeps memory, beside scout, which is cloud-granted: memory never leaves the machine, so the two never share a channel (extension-modules R25)',
    );
    // Refused before any member starts: no container, no agent, no member announced.
    expect(t.runtime.starts).toEqual([]);
    expect(t.supervisor.list()).toEqual([]);
    expect(t.events.filter((e) => !e.startsWith('member '))).toEqual([]);
  });

  describe('team notes cloud (docs/plans/archive/team-notes.md R4, R12, R14; A17, A18)', () => {
    const NOTES = { kinds: [{ kind: 'fact', scope: 'server', writers: ['memo'] }] };
    /** memo and scout, scout granting a module that lists a host; team.json with `notes` when given. */
    async function cloudTeam(notes: unknown) {
      const home = await mkdtemp(join(tmpdir(), 'asha-notes-'));
      const search = await installedModule(home, cloudToolManifest());
      await storeSecrets(home, 'fixture_search', ['SEARCH_KEY']);
      const members = [
        { name: 'memo', recipe: 'memo.json' },
        { name: 'scout', recipe: 'scout.json' },
      ];
      const t = await teamSetup(
        members,
        {
          'memo.json': member('memo'),
          'scout.json': member('scout', {
            messageTimeoutMs: 5_000 + TURN_OVERHEAD_MS,
            modules: ['fixture_search/search'],
          }),
        },
        { installed: new Map([['fixture_search', search]]), home },
      );
      if (notes !== undefined)
        await writeFile(
          join(t.dir, 'team.json'),
          JSON.stringify({ id: 'crew', description: 'A crew.', entry: 'memo', members, notes }),
        );
      t.connectOnStart();
      return t;
    }

    it('a team with notes whose member grants a module listing a host is refused module_refused before any member starts', async () => {
      const t = await cloudTeam(NOTES);
      const error = await t.supervisor.launchTeam('crew', t.main, t.sink).catch((e: unknown) => e);
      expect(error).toEqual(
        new TeamLaunchFailed(
          'crew',
          'scout',
          new ModuleRefused(
            `${join(t.dir, 'scout.json')}: team crew keeps notes, and its member scout is cloud-granted (fixture_search): team notes never leave the machine (team-notes R14)`,
          ),
        ),
      );
      expect(classify(error)).toBe('module_refused');
      expect(t.runtime.starts).toEqual([]);
      expect(t.supervisor.list()).toEqual([]);
    });

    it("a team with notes whose member's launch grant names a hosted model is refused at its load: a launched recipe runs on its launcher's model", async () => {
      const home = await mkdtemp(join(tmpdir(), 'asha-notes-'));
      const provider = await installedModule(home, providerManifest());
      await storeSecrets(home, 'fixture_provider', ['VENDOR_KEY']);
      const members = [{ name: 'memo', recipe: 'memo.json' }];
      const t = await teamSetup(
        members,
        {
          'memo.json': member('memo', { launch: { recipes: ['scoutling'], maxPerConversation: 1 } }),
          'scoutling.json': member('scoutling', { model: 'fixture_provider/small' }),
        },
        { installed: new Map([['fixture_provider', provider]]), home },
      );
      await writeFile(
        join(t.dir, 'team.json'),
        JSON.stringify({ id: 'crew', description: 'A crew.', entry: 'memo', members, notes: NOTES }),
      );
      t.connectOnStart();
      const error = await t.supervisor.launchTeam('crew', t.main, t.sink).catch((e: unknown) => e);
      expect(error).toEqual(
        new TeamDefinitionError(
          join(t.dir, 'team.json'),
          'memo',
          'launch names "scoutling": a launched recipe runs on the granting recipe\'s image "greeter-image" and model "tiny-model", not "greeter-image" and "fixture_provider/small"',
        ),
      );
      expect(t.runtime.starts).toEqual([]);
    });

    it('the same team without notes launches', async () => {
      const t = await cloudTeam(undefined);
      const agents = await t.supervisor.launchTeam('crew', t.main, t.sink);
      expect(agents.map((a) => [a.handle, 'notes' in a])).toEqual([
        ['memo-1', false],
        ['scout-1', false],
      ]);
    });

    it("a team with notes and nothing cloud-granted launches, each member's welcome naming the kinds and whether it writes them", async () => {
      const t = await teamSetup(
        [
          { name: 'memo', recipe: 'memo.json' },
          { name: 'scout', recipe: 'scout.json' },
        ],
        { 'memo.json': member('memo'), 'scout.json': member('scout') },
      );
      await writeFile(
        join(t.dir, 'team.json'),
        JSON.stringify({
          id: 'crew',
          description: 'A crew.',
          entry: 'memo',
          members: [
            { name: 'memo', recipe: 'memo.json' },
            { name: 'scout', recipe: 'scout.json' },
          ],
          notes: NOTES,
        }),
      );
      t.connectOnStart();
      const agents = await t.supervisor.launchTeam('crew', t.main, t.sink);
      expect(agents.map((a) => [a.handle, a.notes])).toEqual([
        ['memo-1', { kinds: [{ kind: 'fact', scope: 'server', write: true }] }],
        ['scout-1', { kinds: [{ kind: 'fact', scope: 'server', write: false }] }],
      ]);
    });
  });

  it('a failed team launch leaves no persistence behind: a solo launch after it gets no board entry (agent-persistence R1; the s1 review R1-DESIGN-008)', async () => {
    // A team persisting its board, its only member failing before coming online.
    const t = await teamSetup([{ name: 'solo', recipe: 'boss.json' }], { 'boss.json': member('boss') });
    await writeFile(
      join(t.root, 'teams', 'crew', 'team.json'),
      JSON.stringify({
        id: 'crew',
        description: 'Persists its board.',
        persist: ['board'],
        entry: 'solo',
        members: [{ name: 'solo', recipe: 'boss.json' }],
      }),
    );
    // A saved channel pointer with a board entry, from an earlier run: the whole team restores it before any
    // member starts — and a solo launch afterwards must see none of it.
    const props = (t.supervisor as unknown as { props: { state: StateStore } }).props;
    const board = await props.state.begin(props.state.channelDir('main'));
    await board.writeJson(
      'board',
      {
        session: 1,
        entries: [{ id: 1, author: 'user-1', ts: '2026-10-01T00:00:00.000Z', text: 'kept over', session: 1 }],
      },
      0,
    );
    await board.promote<ChannelPointer>(
      { kind: 'channel', team: 'crew', lastDelivery: null, memoryTainted: false },
      'main',
    );
    t.runtime.onStart = (spec) => {
      queueMicrotask(() => {
        if (t.runtime.starts.length === 1) t.runtime.exit(spec.name, 1);
        else {
          const token = present(spec.env['ASHA_AGENT_TOKEN'], 'ASHA_AGENT_TOKEN env var');
          t.supervisor.connect(token, 'greet', () => undefined);
          t.supervisor.post(token, { kind: 'status', text: 'Hi' });
        }
      });
    };
    const error = await t.supervisor.launchTeam('crew', t.main, t.sink).catch((e: unknown) => e);
    expect(t.runtime.starts).toHaveLength(1);
    // Whole: the team, its member, and the member's own start failure as its cause — the container's exit, its log
    // named; the log never written, so its tail says it could not be read.
    const { name, logFile } = present(t.runtime.starts[0], 't.runtime.starts[0]');
    expect(error).toEqual(
      new TeamLaunchFailed(
        'crew',
        'solo',
        new AgentStartFailed(
          name,
          `container exited with code 1 before coming online; its log: ${logFile}`,
          `(could not read ${logFile}: ENOENT: no such file or directory, open '${logFile}')`,
        ),
      ),
    );
    expect((error as Error).message).toBe(
      `team crew: member "solo" did not start: agent ${name} did not come online: container exited with code 1 before coming online; its log: ${logFile}`,
    );
    expect(t.supervisor.list()).toEqual([]);
    // The failed member's container killed, once, after its start, and the space made for the launch removed with it.
    const space = 'asha-abcd1234-0123abcd-main';
    expect(t.runtime.calls).toEqual([
      ...firstLaunchCalls('main', present(t.runtime.starts[0], 't.runtime.starts[0]')),
      `stop ${name} kill`,
      `removeContainer ${space}-files`,
      `removeVolume ${space}`,
    ]);
    expect([t.runtime.stops, t.runtime.stopModes]).toEqual([[name], ['kill']]);
    // A solo launch after the failed team: the restored board is gone — its read sees no entries.
    await t.supervisor.launchNew('greeter', t.main, t.quiet);
    expect(t.supervisor.channelBlackboard(t.main, 0)).toEqual({ entries: [], more: false });
  });

  it("launches every member on one channel in team.json's order, each joining under its own name whatever its image asks for", async () => {
    const t = await teamSetup(
      [
        { name: 'supervisor', recipe: 'boss.json' },
        { name: 'fact-red', recipe: 'fact.json' },
        { name: 'fact-blue', recipe: 'fact.json' },
      ],
      { 'boss.json': member('boss'), 'fact.json': member('fact') },
    );
    // Every "container" asks to join as greet: the team file's names win (R11).
    t.connectOnStart('greet');
    const agents = await t.supervisor.launchTeam('crew', t.main, t.sink);
    expect(agents.map((a) => [a.handle, a.recipe.id, a.channel])).toEqual([
      ['supervisor-1', 'boss', 'main'],
      ['fact-red-1', 'fact', 'main'],
      ['fact-blue-1', 'fact', 'main'],
    ]);
    expect(t.events).toEqual([
      'member supervisor boss',
      'announced supervisor-1',
      'launched supervisor-1',
      'member fact-red fact',
      'announced fact-red-1',
      'launched fact-red-1',
      'member fact-blue fact',
      'announced fact-blue-1',
      'launched fact-blue-1',
      'team launched',
    ]);
    expect(t.supervisor.list().map((a) => a.handle)).toEqual(['fact-blue-1', 'fact-red-1', 'supervisor-1']);
    // Each member's connection, whole: joined under its team name though it asked for greet, with its container and log.
    expect(logged(t.logger, 'agent.connected')).toEqual(
      ['supervisor-1', 'fact-red-1', 'fact-blue-1'].map((handle, i) => ({
        level: 'info',
        event: 'agent.connected',
        fields: {
          handle,
          asked: 'greet',
          channel: 'main',
          container: present(t.runtime.starts[i], `start ${String(i)}`).name,
          logFile: present(t.runtime.starts[i], `start ${String(i)}`).logFile,
        },
      })),
    );
    expect(logged(t.logger, 'team.launched')).toEqual([
      {
        level: 'info',
        event: 'team.launched',
        fields: { team: 'crew', channel: 'main', handles: ['supervisor-1', 'fact-red-1', 'fact-blue-1'] },
      },
    ]);
    // Each member's container got its own recipe's prompt through its welcome: its recipe.
    expect(agents.map((a) => a.recipe.prompt)).toEqual(['you are the boss.', 'you are the fact.', 'you are the fact.']);
    // The runtime made ready and the channel's space created once, before the first member; then each member's own
    // ensureReady and start, in team.json's order; nothing stopped, no line at warn or error.
    const start = (i: number) => present(t.runtime.starts[i], `t.runtime.starts[${String(i)}]`);
    expect(t.runtime.calls).toEqual([
      ...firstLaunchCalls('main', start(0)),
      'ensureReady 4321',
      `start ${start(1).name}`,
      'ensureReady 4321',
      `start ${start(2).name}`,
    ]);
    expect([t.runtime.stops, t.logger.events('warn'), t.logger.events('error')]).toEqual([[], [], []]);
  });

  it("makes each of the team's spaces once and mounts it in its members' containers alone (model-training-team R29)", async () => {
    const t = await teamSetup(
      [
        { name: 'supervisor', recipe: 'boss.json' },
        { name: 'fact-red', recipe: 'fact.json' },
        { name: 'fact-blue', recipe: 'fact.json' },
      ],
      { 'boss.json': member('boss'), 'fact.json': member('fact') },
    );
    await writeFile(
      join(t.dir, 'team.json'),
      JSON.stringify({
        id: 'crew',
        description: 'A crew.',
        entry: 'supervisor',
        members: [
          { name: 'supervisor', recipe: 'boss.json' },
          { name: 'fact-red', recipe: 'fact.json' },
          { name: 'fact-blue', recipe: 'fact.json' },
        ],
        spaces: [
          { name: 'train', members: ['supervisor', 'fact-red'], bytes: 4_294_967_296, entries: 10_000 },
          { name: 'eval', members: ['fact-red'], bytes: 268_435_456, entries: 2_000 },
        ],
      }),
    );
    t.connectOnStart('greet');
    const agents = await t.supervisor.launchTeam('crew', t.main, t.sink);
    // Each member's welcome names its own spaces with their bounds, and none for a member of none.
    expect(agents.map((a) => a.spaces)).toEqual([
      [{ name: 'train', bytes: 4_294_967_296, entries: 10_000 }],
      [
        { name: 'train', bytes: 4_294_967_296, entries: 10_000 },
        { name: 'eval', bytes: 268_435_456, entries: 2_000 },
      ],
      undefined,
    ]);
    const volume = (name: string) => `asha-abcd1234-0123abcd-main.${name}`;
    expect(t.runtime.starts.map((s) => s.spaces)).toEqual([
      [{ name: 'train', volume: volume('train') }],
      [
        { name: 'train', volume: volume('train') },
        { name: 'eval', volume: volume('eval') },
      ],
      undefined,
    ]);
    // Each made once, before the first member that has it starts, labelled with the channel.
    expect(t.runtime.calls.filter((c) => c.startsWith('createVolume'))).toEqual([
      'createVolume asha-abcd1234-0123abcd-main',
      `createVolume ${volume('train')}`,
      `createVolume ${volume('eval')}`,
    ]);
    expect(present(t.runtime.volumes.get(volume('eval')), 'the eval volume').labels['asha.channel']).toBe('main');
    expect([t.logger.events('warn'), t.logger.events('error')]).toEqual([[], []]);
  });

  it("telemetryAgents carries the team's entry to every member and marks the member it names, whatever its place (team-default-recipient R2, A3)", async () => {
    const t = await teamSetup(
      [
        { name: 'supervisor', recipe: 'boss.json' },
        { name: 'fact-red', recipe: 'fact.json' },
      ],
      { 'boss.json': member('boss'), 'fact.json': member('fact') },
    );
    // The entry named second, not first: the flag follows the name, never the order.
    await writeFile(
      join(t.dir, 'team.json'),
      JSON.stringify({
        id: 'crew',
        description: 'A crew.',
        entry: 'fact-red',
        members: [
          { name: 'supervisor', recipe: 'boss.json' },
          { name: 'fact-red', recipe: 'fact.json' },
        ],
      }),
    );
    t.connectOnStart('greet');
    await t.supervisor.launchTeam('crew', t.main, t.sink);
    expect(t.supervisor.telemetryAgents(t.main)).toEqual([
      {
        handle: 'supervisor-1',
        recipe: 'boss',
        team: 'crew',
        teamEntry: 'fact-red',
        entry: false,
        model: 'tiny-model',
      },
      { handle: 'fact-red-1', recipe: 'fact', team: 'crew', teamEntry: 'fact-red', entry: true, model: 'tiny-model' },
    ]);
    await t.supervisor.stopAll('test done');
  });

  it('a team.json that breaks a rule fails naming the file, the member and the rule, and no container runs', async () => {
    const t = await teamSetup([{ name: 'user', recipe: 'boss.json' }], { 'boss.json': member('boss') });
    const error = await t.supervisor.launchTeam('crew', t.main, t.sink).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TeamDefinitionError);
    expect((error as Error).message).toBe(
      `${join(t.dir, 'team.json')}: member "user": name must not be "user", "asha" or "everyone"`,
    );
    expect(t.runtime.calls).toEqual([]);
  });

  it("a later member's missing document fails the whole team before any container runs, naming the member", async () => {
    const t = await teamSetup(
      [
        { name: 'supervisor', recipe: 'boss.json' },
        { name: 'helper', recipe: 'helper.json' },
      ],
      {
        'boss.json': member('boss'),
        'helper.json': member('helper', { tools: FILE_TOOLS, documents: [{ path: 'gone.md', fullText: true }] }),
      },
    );
    const error = await t.supervisor.launchTeam('crew', t.main, t.sink).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TeamLaunchFailed);
    expect((error as TeamLaunchFailed).cause).toBeInstanceOf(DocumentMissing);
    expect((error as Error).message).toBe(
      `team crew: member "helper" did not start: ${join(t.dir, 'helper.json')}: document "gone.md" does not exist in the recipe's folder`,
    );
    expect(t.runtime.calls).toEqual([]);
    expect(t.events).toEqual([]);
  });

  it('a member that does not come online stops the members already started, and the failure names it', async () => {
    const t = await teamSetup(
      [
        { name: 'first', recipe: 'boss.json' },
        { name: 'second', recipe: 'boss.json' },
      ],
      { 'boss.json': member('boss') },
    );
    let n = 0;
    t.runtime.onStart = (spec) => {
      queueMicrotask(() => {
        n += 1;
        if (n === 2) {
          t.runtime.exit(spec.name, 1);
          return;
        }
        const token = present(spec.env['ASHA_AGENT_TOKEN'], 'ASHA_AGENT_TOKEN env var');
        t.supervisor.connect(token, 'greet', () => undefined);
        t.supervisor.post(token, { kind: 'status', text: 'Hi' });
      });
    };
    const error = await t.supervisor.launchTeam('crew', t.main, t.sink).catch((e: unknown) => e);
    // Whole: the team, the member, and its own start failure as the cause — the container's exit, its log named (and,
    // never written, its tail saying so).
    const { name, logFile } = present(t.runtime.starts[1], 't.runtime.starts[1]');
    const cause = new AgentStartFailed(
      name,
      `container exited with code 1 before coming online; its log: ${logFile}`,
      `(could not read ${logFile}: ENOENT: no such file or directory, open '${logFile}')`,
    );
    expect(error).toEqual(new TeamLaunchFailed('crew', 'second', cause));
    expect((error as Error).message).toBe(
      `team crew: member "second" did not start: agent ${name} did not come online: container exited with code 1 before coming online; its log: ${logFile}`,
    );
    expect(classify(error)).toBe('agent_start');
    // The second, which never came online, was killed; then the first, already online, was stopped with its grace:
    // the team is on the channel whole or not at all.
    expect(t.runtime.stops).toEqual([
      present(t.runtime.starts[1], 't.runtime.starts[1]').name,
      present(t.runtime.starts[0], 't.runtime.starts[0]').name,
    ]);
    expect(t.runtime.stopModes).toEqual(['kill', 'drain']);
    expect(t.supervisor.list()).toEqual([]);
    // Said once, at error, whole: the team, its channel, the member, the members it stops, and the member's failure.
    expect(logged(t.logger, 'team.launch_failed')).toEqual([
      {
        level: 'error',
        event: 'team.launch_failed',
        fields: { team: 'crew', channel: 'main', member: 'second', stopping: ['first-1'], error: cause },
      },
    ]);
  });

  // An application's API member is whole only once the daemon has taken its API document (docs/plans/chat.md, step 7,
  // design 5.3): the team's launch waits for the sink's `joined`, and a refusal rolls the team back as any member's
  // failure does, naming the member and classed by its own reason.
  it("a member whose API document the sink refuses stops the members already started, and the launch fails with the refusal's own reason", async () => {
    const t = await teamSetup(
      [
        { name: 'first', recipe: 'boss.json' },
        { name: 'second', recipe: 'boss.json' },
      ],
      { 'boss.json': member('boss') },
    );
    t.connectOnStart('greet');
    const refusal = new ApiLaunchRefused('api_version', 'its manifest names API major 1 and its agent serves major 2');
    const asked: string[] = [];
    const sink = {
      ...t.sink,
      joined: (agent: { handle: string }) => {
        asked.push(agent.handle);
        return agent.handle === 'second-1' ? Promise.reject(refusal) : Promise.resolve();
      },
    };
    const error = await t.supervisor.launchTeam('crew', t.main, sink).catch((e: unknown) => e);
    expect(error).toEqual(new TeamLaunchFailed('crew', 'second', refusal));
    expect(classify(error)).toBe('api_version');
    // Each member was asked, in order, once it was online; the refused one was never launched, and the first, launched,
    // was rolled back with it.
    expect(asked).toEqual(['first-1', 'second-1']);
    expect(t.events).toEqual([
      'member first boss',
      'announced first-1',
      'launched first-1',
      'member second boss',
      'announced second-1',
    ]);
    // Both were online, so both are drained: the refused member is stopped as every member the team had started.
    expect(t.runtime.stops).toEqual([
      present(t.runtime.starts[0], 't.runtime.starts[0]').name,
      present(t.runtime.starts[1], 't.runtime.starts[1]').name,
    ]);
    expect(t.runtime.stopModes).toEqual(['drain', 'drain']);
    expect(t.supervisor.list()).toEqual([]);
    // Said, with the members it stops, but not as a second error: the registry that refused the document logged that, once.
    expect(logged(t.logger, 'team.launch_failed')).toEqual([
      {
        level: 'warn',
        event: 'team.launch_failed',
        fields: { team: 'crew', channel: 'main', member: 'second', stopping: ['first-1', 'second-1'], error: refusal },
      },
    ]);
  });

  // One failed launch is one error line, in the shape the supervisor really produces (chat step 7, finding 11): its
  // rollback fails the team with a `TeamLaunchFailed` whose cause is the refusal, after logging `team.launch_failed`,
  // and the launch's stream logs `launch.failed` for what it was thrown. Here the real supervisor, the real registry as
  // its sink's gate and the real stream of the launch share one logger.
  describe('a launch an API document fails, as the supervisor fails it (chat step 7, finding 11)', () => {
    async function apiLaunch(onAsked: (apiCalls: ApiCalls, ask: ApiCallEvent, token: string) => void): Promise<{
      readonly t: Awaited<ReturnType<typeof teamSetup>>;
      readonly events: LaunchEvent[];
      readonly launched: boolean;
    }> {
      const t = await teamSetup([{ name: 'chat', recipe: 'boss.json' }], { 'boss.json': member('boss') });
      const apiCalls = new ApiCalls({
        now: () => 0,
        random: (bytes) => Buffer.alloc(bytes, 7),
        setTimer: () => () => undefined,
        teamRuns: () => true,
        memberHandles: () => [],
        logger: t.logger,
      });
      t.runtime.onStart = (spec) => {
        queueMicrotask(() => {
          const token = present(spec.env['ASHA_AGENT_TOKEN'], 'ASHA_AGENT_TOKEN env var');
          const agent = t.supervisor.connect(token, 'chat', () => undefined);
          // As the daemon's stream for an agent does: its API member is attached once it has connected.
          apiCalls.attach(token, {
            slug: 'chat',
            channel: agent.channel,
            handle: agent.handle,
            member: 'chat',
            major: 1,
            write: (event) => {
              if (event.type === 'api_call') onAsked(apiCalls, event, token);
            },
          });
          t.supervisor.post(token, { kind: 'status', text: 'Hi' });
        });
      };
      const events: LaunchEvent[] = [];
      const launched = await streamTeamLaunch(
        { supervisor: t.supervisor, logger: t.logger, apiCalls },
        t.main,
        'crew',
        (event) => events.push(event),
        {},
      );
      return { t, events, launched };
    }

    const errorLines = (t: { readonly logger: RecordingLogger }): string[] =>
      t.logger.entries.filter((entry) => entry.level === 'error').map((entry) => entry.event);

    it("is one error line when the agent describes an API that is no good: the registry's, and the caller is told why", async () => {
      const { t, events, launched } = await apiLaunch((apiCalls, ask, token) => {
        queueMicrotask(() => apiCalls.answer(token, ask.id, { status: 500 }));
      });
      expect(launched).toBe(false);
      expect(errorLines(t)).toEqual(['api.document_refused']);
      // The rollback is still said, with whom it stopped, and not as an error; the launch logs nothing more.
      expect(logged(t.logger, 'team.launch_failed').map((entry) => [entry.level, entry.fields['stopping']])).toEqual([
        ['warn', ['chat-1']],
      ]);
      expect(logged(t.logger, 'launch.failed')).toEqual([]);
      expect(events.at(-1)).toEqual({
        type: 'error',
        reason: 'api_invalid',
        detail:
          'team crew: member "chat" did not start: the application chat: its agent answered the request for its API with status 500',
      });
      expect(t.supervisor.list()).toEqual([]);
    });

    it('is no error line at all when the daemon stops while the document is asked for: the caller is told, and the rollback is said below an error', async () => {
      const { t, events, launched } = await apiLaunch((apiCalls) => {
        queueMicrotask(() => {
          apiCalls.stop();
        });
      });
      expect(launched).toBe(false);
      expect(errorLines(t)).toEqual([]);
      expect(logged(t.logger, 'team.launch_failed').map((entry) => entry.level)).toEqual(['warn']);
      expect(logged(t.logger, 'launch.failed')).toEqual([]);
      expect(events.at(-1)).toMatchObject({
        type: 'error',
        reason: 'api_invalid',
        detail: 'team crew: member "chat" did not start: the application chat: the daemon is stopping',
      });
      expect(t.supervisor.list()).toEqual([]);
    });

    it("keeps the error lines it has for a failure that is no API refusal: the exit, the supervisor's rollback and the launch's", async () => {
      const t = await teamSetup([{ name: 'chat', recipe: 'boss.json' }], { 'boss.json': member('boss') });
      t.runtime.onStart = (spec) => {
        queueMicrotask(() => {
          t.runtime.exit(spec.name, 1);
        });
      };
      const apiCalls = new ApiCalls({
        now: () => 0,
        random: (bytes) => Buffer.alloc(bytes, 7),
        setTimer: () => () => undefined,
        teamRuns: () => true,
        memberHandles: () => [],
        logger: t.logger,
      });
      const events: LaunchEvent[] = [];
      expect(
        await streamTeamLaunch(
          { supervisor: t.supervisor, logger: t.logger, apiCalls },
          t.main,
          'crew',
          (event) => events.push(event),
          {},
        ),
      ).toBe(false);
      // What it has always logged: the exit it saw, the rollback and the launch.
      expect(errorLines(t)).toEqual(['agent.exited_unexpectedly', 'team.launch_failed', 'launch.failed']);
      expect(events.at(-1)).toMatchObject({ type: 'error', reason: 'agent_start' });
    });
  });

  it('a sink with no `joined`, and a `joined` that answers nothing for a member, launch as they always did', async () => {
    const t = await teamSetup(
      [
        { name: 'first', recipe: 'boss.json' },
        { name: 'second', recipe: 'boss.json' },
      ],
      { 'boss.json': member('boss') },
    );
    t.connectOnStart('greet');
    const asked: string[] = [];
    const sink = {
      ...t.sink,
      joined: (agent: { handle: string }) => {
        asked.push(agent.handle);
        return undefined;
      },
    };
    await t.supervisor.launchTeam('crew', t.main, sink);
    expect(asked).toEqual(['first-1', 'second-1']);
    expect(t.supervisor.list().map((agent) => agent.handle)).toEqual(['first-1', 'second-1']);
    await t.supervisor.stopAll('test done');
  });

  it('a rollback that cannot stop a member names it in the failure, still online (review finding 16)', async () => {
    const t = await teamSetup(
      [
        { name: 'first', recipe: 'boss.json' },
        { name: 'second', recipe: 'boss.json' },
      ],
      { 'boss.json': member('boss') },
    );
    let n = 0;
    t.runtime.onStart = (spec) => {
      queueMicrotask(() => {
        n += 1;
        if (n === 2) {
          t.runtime.exit(spec.name, 1);
          return;
        }
        const token = present(spec.env['ASHA_AGENT_TOKEN'], 'ASHA_AGENT_TOKEN env var');
        t.supervisor.connect(token, 'greet', () => undefined);
        t.supervisor.post(token, { kind: 'status', text: 'Hi' });
      });
    };
    const first = () => present(t.runtime.starts[0], 't.runtime.starts[0]').name;
    t.runtime.onStop = (name, mode) => {
      if (name === first()) return Promise.reject(new Error('docker stop failed: permission denied'));
      t.runtime.exit(name, mode === 'drain' ? 143 : 137);
      return Promise.resolve();
    };
    const error = await t.supervisor.launchTeam('crew', t.main, t.sink).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TeamLaunchFailed);
    expect((error as TeamLaunchFailed).stillOnline).toEqual(['first-1']);
    const { name, logFile } = present(t.runtime.starts[1], 't.runtime.starts[1]');
    expect((error as Error).message).toBe(
      `team crew: member "second" did not start: agent ${name} did not come online: container exited with code 1 before coming online; its log: ${logFile}; and the rollback could not stop first-1, still online`,
    );
    // The error whole: its team, member and the members still online, and the second's own start failure as its cause.
    expect([(error as TeamLaunchFailed).team, (error as TeamLaunchFailed).member]).toEqual(['crew', 'second']);
    const cause = (error as TeamLaunchFailed).cause;
    expect(cause).toBeInstanceOf(AgentStartFailed);
    expect((cause as AgentStartFailed).message).toBe(
      `agent ${name} did not come online: container exited with code 1 before coming online; its log: ${logFile}`,
    );
    // The failed stop, said once, at error, whole: the first's container and the runtime's own error.
    expect(logged(t.logger, 'agent.stop_failed')).toEqual([
      {
        level: 'error',
        event: 'agent.stop_failed',
        fields: { container: first(), error: new Error('docker stop failed: permission denied') },
      },
    ]);
    // The rollback itself: the second, never online, killed; then the first's drain attempted, which failed.
    expect(t.runtime.stops).toEqual([name, first()]);
    expect(t.runtime.stopModes).toEqual(['kill', 'drain']);
    expect(t.runtime.calls.slice(t.runtime.calls.indexOf(`start ${name}`))).toEqual([
      `start ${name}`,
      `stop ${name} kill`,
      `stop ${first()} drain 2230`,
    ]);
  });

  it('an unknown team: UnknownTeam, and nothing runs', async () => {
    const t = await setup();
    const sink = {
      member: () => undefined,
      phase: () => undefined,
      announced: () => undefined,
      launched: () => undefined,
      teamLaunched: () => undefined,
      resent: () => undefined,
    };
    await expect(t.supervisor.launchTeam('nobody', t.main, sink)).rejects.toThrow(new UnknownTeam('nobody'));
    expect(t.runtime.calls).toEqual([]);
  });
});

describe('AgentSupervisor.launchFor: an agent launches a recipe its grant names (patterns-phase-3 R29, R30, R32)', () => {
  const GRANT = { recipes: ['helper'], maxPerConversation: 1 };
  const member = (id: string, over: Record<string, unknown> = {}) =>
    JSON.stringify({ ...FIXTURE_RECIPE, id, description: `The ${id}.`, prompt: `you are the ${id}.`, ...over });

  /** The crew team: `boss`, granting `launch`, and `helper`, the recipe it may launch. */
  async function crewSetup(
    launch: { recipes: string[]; maxPerConversation: number } = GRANT,
    bossOver: Record<string, unknown> = {},
    options: {
      readonly helperOver?: Record<string, unknown>;
      readonly before?: (t: Awaited<ReturnType<typeof setup>>) => Promise<void>;
    } = {},
  ) {
    const t = await setup();
    await options.before?.(t);
    const dir = join(t.root, 'teams', 'crew');
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, 'team.json'),
      JSON.stringify({
        id: 'crew',
        description: 'A crew.',
        entry: 'boss',
        members: [{ name: 'boss', recipe: 'boss.json' }],
      }),
    );
    await writeFile(join(dir, 'boss.json'), member('boss', { launch, ...bossOver }));
    await writeFile(join(dir, 'helper.json'), member('helper', options.helperOver));
    const sink = {
      member: () => undefined,
      phase: () => undefined,
      announced: () => undefined,
      launched: () => undefined,
      teamLaunched: () => undefined,
      resent: () => undefined,
    };
    t.connectOnStart('greet');
    await t.supervisor.launchTeam('crew', t.main, sink);
    const bossToken = t.token(0);
    /** A fresh delivery to the boss, held (never acked): its conversation and the delivery's id. */
    const hold = (): { readonly conversation: string; readonly delivery: string } => {
      const input = t.main.postToConversation({ from: 'user-1', kind: 'input', text: 'hi' });
      return { conversation: input.conversation, delivery: present(t.inbox.at(-1), 't.inbox.at(-1)').deliveryId };
    };
    return { ...t, bossToken, hold };
  }

  it('stopping: refused once the daemon has begun to close, before its delivery is even checked', async () => {
    const t = await crewSetup();
    const boss = present(t.runtime.starts[0], "the boss's start").name;
    const calls = t.runtime.calls.length;
    const stopping = t.supervisor.stopAll('daemon stopping');
    // A delivery the boss does not hold: were it checked first, the answer would be not_holding_delivery.
    const outcome = await t.supervisor.launchFor(t.bossToken, { delivery: 'no-such-delivery', recipe: 'helper' }, OPEN);
    expect(outcome).toEqual({ ok: false, reason: 'stopping', detail: 'the daemon is stopping' });
    await stopping;
    // Nothing started: the runtime's one call since is the daemon's stop of the boss, given its grace.
    expect(t.runtime.starts.map((s) => s.name)).toEqual([boss]);
    expect(t.runtime.calls.slice(calls)).toEqual([`stop ${boss} drain 2230`]);
  });

  it('not_holding_delivery: a delivery id it does not hold', async () => {
    const t = await crewSetup();
    const calls = [...t.runtime.calls];
    const entries = t.logger.entries.length;
    const outcome = await t.supervisor.launchFor(t.bossToken, { delivery: 'no-such-delivery', recipe: 'helper' }, OPEN);
    expect(outcome).toEqual({
      ok: false,
      reason: 'not_holding_delivery',
      detail: 'boss-1 holds no delivery no-such-delivery',
    });
    // Refused with nothing started: no call on the runtime, no line logged.
    expect(t.runtime.calls).toEqual(calls);
    expect(t.logger.entries.slice(entries)).toEqual([]);
  });

  it("not_granted: the launcher's recipe grants no launch at all", async () => {
    const t = await setup();
    t.connectOnStart();
    await t.supervisor.launchNew('greeter', t.main, t.quiet);
    t.main.postToConversation({ from: 'user-1', kind: 'input', text: 'hi' });
    const delivery = present(t.inbox.at(-1), 't.inbox.at(-1)').deliveryId;
    const calls = [...t.runtime.calls];
    const entries = t.logger.entries.length;
    const outcome = await t.supervisor.launchFor(t.token(), { delivery, recipe: 'helper' }, OPEN);
    expect(outcome).toEqual({ ok: false, reason: 'not_granted', detail: 'recipe greeter grants no launch' });
    expect(t.runtime.calls).toEqual(calls);
    expect(t.logger.entries.slice(entries)).toEqual([]);
  });

  it('not_granted: a recipe its grant does not name, though its recipe holds a launch grant', async () => {
    const t = await crewSetup();
    const { delivery } = t.hold();
    const calls = [...t.runtime.calls];
    const entries = t.logger.entries.length;
    const outcome = await t.supervisor.launchFor(t.bossToken, { delivery, recipe: 'other' }, OPEN);
    expect(outcome).toEqual({
      ok: false,
      reason: 'not_granted',
      detail: "recipe boss's launch grant names helper, not other",
    });
    expect(t.runtime.calls).toEqual(calls);
    expect(t.logger.entries.slice(entries)).toEqual([]);
  });

  it("an agent a member launched carries its team's entry and is not it (team-default-recipient R2; the short unit-test review's R1-SEM-001)", async () => {
    const t = await crewSetup();
    const { delivery } = t.hold();
    expect(await t.supervisor.launchFor(t.bossToken, { delivery, recipe: 'helper' }, OPEN)).toEqual({
      ok: true,
      handle: 'helper-1',
    });
    expect(t.supervisor.telemetryAgents(t.main)).toEqual([
      { handle: 'boss-1', recipe: 'boss', team: 'crew', teamEntry: 'boss', entry: true, model: 'tiny-model' },
      { handle: 'helper-1', recipe: 'helper', team: 'crew', teamEntry: 'boss', entry: false, model: 'tiny-model' },
    ]);
  });

  it("a launched recipe naming its granter's ladder runs on the granter's rung, and the ladder is chosen once (model-ladder R5, A8)", async () => {
    const ladder = { model: undefined, modelLadder: 'coding' };
    const t = await crewSetup(GRANT, ladder, {
      helperOver: ladder,
      before: async (u) => {
        await writeFixtureLadder(u.root, 'coding', [
          { model: 'big-model', peakGiB: 340, passed: true },
          { model: 'mid-model', peakGiB: 41, passed: true },
          { model: 'small-model', peakGiB: 20, passed: true },
        ]);
        await agreeToLicences(u.home, u.root);
      },
    });
    const { delivery } = t.hold();
    expect(await t.supervisor.launchFor(t.bossToken, { delivery, recipe: 'helper' }, OPEN)).toEqual({
      ok: true,
      handle: 'helper-1',
    });
    expect(t.supervisor.telemetryAgents(t.main).map((a) => [a.handle, a.model])).toEqual([
      ['boss-1', 'small-model'],
      ['helper-1', 'small-model'],
    ]);
    expect(t.logger.entries.filter((e) => e.event.startsWith('ladder.')).map((e) => e.event)).toEqual([
      'ladder.chosen',
    ]);
  });

  it("launch_cap: a second launch for the same conversation once the grant's maxPerConversation is reached", async () => {
    const t = await crewSetup({ recipes: ['helper'], maxPerConversation: 1 });
    const { conversation, delivery } = t.hold();
    const first = await t.supervisor.launchFor(t.bossToken, { delivery, recipe: 'helper' }, OPEN);
    expect(first).toEqual({ ok: true, handle: 'helper-1' });
    const calls = [...t.runtime.calls];
    const entries = t.logger.entries.length;
    const second = await t.supervisor.launchFor(t.bossToken, { delivery, recipe: 'helper' }, OPEN);
    expect(second).toEqual({
      ok: false,
      reason: 'launch_cap',
      detail: `boss-1 has launched 1 of its 1 agents for conversation ${conversation}`,
    });
    // The first launch's two containers, and nothing more: the refusal started none and logged nothing.
    expect(t.runtime.starts).toHaveLength(2);
    expect(t.runtime.calls).toEqual(calls);
    expect(t.logger.entries.slice(entries)).toEqual([]);
  });

  it('launch_failed: a start failure is classified and logged with its cause', async () => {
    const t = await crewSetup();
    const { conversation, delivery } = t.hold();
    const tag = `asha-image-helper:${'a'.repeat(64)}`;
    t.runtime.failStartWith = new ImageGone(tag);
    const before = t.runtime.calls.length;
    const outcome = await t.supervisor.launchFor(t.bossToken, { delivery, recipe: 'helper' }, OPEN);
    const container = present(t.runtime.starts.at(-1), 't.runtime.starts.at(-1)').name;
    const cause = `container failed: image ${tag} was removed while this launch was starting (an image prune of another asha server); launch again to rebuild it`;
    expect(outcome).toEqual({
      ok: false,
      reason: 'launch_failed',
      detail: `agent ${container} did not come online: ${cause}`,
    });
    // One line, at error, carrying the start's failure itself: its class, its container and the runtime's cause.
    expect(t.logger.entries.filter((e) => e.event === 'agent.launch_failed')).toEqual([
      {
        level: 'error',
        event: 'agent.launch_failed',
        fields: {
          by: 'boss-1',
          recipe: 'helper',
          conversation,
          reason: 'AgentStartFailed',
          error: new AgentStartFailed(container, cause),
        },
      },
    ]);
    // What the runtime was asked for the failed launch: the runtime confined, the start that failed, then that container
    // killed as one that failed to come online (the channel's space is the boss's, made already); and nothing else.
    expect(t.runtime.calls.slice(before)).toEqual(['ensureReady 4321', `start ${container}`, `stop ${container} kill`]);
    expect(t.runtime.stops).toEqual([container]);
    expect(t.runtime.stopModes).toEqual(['kill']);
  });

  it('abandoned: the caller stopped waiting before the launched agent ever came online', async () => {
    const t = await crewSetup();
    const { delivery } = t.hold();
    // The helper's container never connects: it never comes online.
    t.runtime.onStart = () => undefined;
    const { conversation } = present(t.inbox.at(-1), 't.inbox.at(-1)').message;
    const controller = new AbortController();
    const pending = t.supervisor.launchFor(t.bossToken, { delivery, recipe: 'helper' }, controller.signal);
    controller.abort();
    const outcome = await pending;
    const helper = present(t.runtime.starts.at(-1), "the helper's start").name;
    expect(helper).toMatch(/^asha-main-helper-[0-9a-f]{6}$/);
    expect(outcome).toEqual({
      ok: false,
      reason: 'abandoned',
      detail: `agent ${helper}'s launch was abandoned: the agent that asked for it stopped waiting`,
    });
    // The helper's container, and only it, killed once: the boss still runs.
    expect([t.runtime.stops, t.runtime.stopModes]).toEqual([[helper], ['kill']]);
    // Said once, at warn, whole: who launched what, for which conversation, and the container killed (R30).
    expect(logged(t.logger, 'agent.launch_abandoned')).toEqual([
      {
        level: 'warn',
        event: 'agent.launch_abandoned',
        fields: { by: 'boss-1', recipe: 'helper', conversation, container: helper },
      },
    ]);
  });

  it('abandoned: the caller stopped waiting exactly as the launched agent came online (R30)', async () => {
    const t = await crewSetup();
    const { delivery } = t.hold();
    t.connectOnStart('help');
    const controller = new AbortController();
    // awaitOnline's race, already won by the agent coming online, logs agent.online synchronously with no await
    // after it; aborting from inside that very log call lands the abort after that race, before launchFor's own
    // abandon.aborted check just below it — the narrow window lines 924-934 cover.
    const originalInfo = t.logger.info.bind(t.logger);
    t.logger.info = (event, fields) => {
      originalInfo(event, fields);
      if (event === 'agent.online') controller.abort();
    };
    const outcome = await t.supervisor.launchFor(t.bossToken, { delivery, recipe: 'helper' }, controller.signal);
    const container = present(
      t.logger.entries.filter((e) => e.event === 'agent.online').at(-1),
      "the helper's agent.online log entry",
    ).fields['container'];
    expect(outcome).toEqual({
      ok: false,
      reason: 'abandoned',
      detail: `agent ${String(container)}'s launch was abandoned`,
    });
    const helper = present(t.runtime.starts.at(-1), "the helper's start").name;
    expect(container).toBe(helper);
    // The helper's container, and only it, killed once, though it came online: no agent is left that the model was
    // told failed (R30).
    expect([t.runtime.stops, t.runtime.stopModes]).toEqual([[helper], ['kill']]);
    // R30's line, said once at warn, whole: who launched what, for which conversation, and the container killed.
    const { conversation } = present(
      t.inbox.find((d) => d.deliveryId === delivery),
      "the boss's delivery",
    ).message;
    expect(logged(t.logger, 'agent.launch_abandoned')).toEqual([
      {
        level: 'warn',
        event: 'agent.launch_abandoned',
        fields: { by: 'boss-1', recipe: 'helper', conversation, container: helper },
      },
    ]);
  });

  /** The channel's statuses, joins and leaves as its watchers see them: `<from>: <text>`, `+<agent>`, `-<agent>`. */
  const watchLines = (channel: { watchAll: (w: (e: WatchEvent) => void) => () => void }): string[] => {
    const lines: string[] = [];
    channel.watchAll((e) => {
      if (e.type === 'message' && e.message.kind === 'status') lines.push(`${e.message.from}: ${e.message.text}`);
      if (e.type === 'agent_joined') lines.push(`+${e.agent}`);
      if (e.type === 'agent_left') lines.push(`-${e.agent}`);
    });
    return lines;
  };

  /** Scripts `container`'s stop to be taken without its exiting of it; every other container's stop is as before. */
  const holdDrainOf = (runtime: FakeRuntime, container: string): void => {
    const stop = runtime.onStop;
    runtime.onStop = (name, mode) => (name === container ? Promise.resolve() : stop(name, mode));
  };

  /** The launched helper's agent.stopping lines, whole: its stop's reason names what stopped it (R32). */
  const helperStops = (t: { readonly logger: RecordingLogger }) =>
    t.logger.entries.filter((e) => e.event === 'agent.stopping' && e.fields['handle'] === 'helper-1');

  it("a granted launch: the launcher's status, before the new agent joins and greets (demo-scene-refresh R14, A10)", async () => {
    const t = await crewSetup();
    const lines = watchLines(t.main);
    const { delivery } = t.hold();
    const before = t.runtime.calls.length;
    const outcome = await t.supervisor.launchFor(t.bossToken, { delivery, recipe: 'helper' }, OPEN);
    expect(outcome).toEqual({ ok: true, handle: 'helper-1' });
    expect(lines).toEqual(['boss-1: launching a new helper agent', '+helper-1', 'helper-1: Hi']);
    // The helper's one start, after the runtime's readiness, and nothing stopped.
    const helper = present(t.runtime.starts[1], "the helper's start").name;
    expect([t.runtime.calls.slice(before), t.runtime.starts.length, t.runtime.stops]).toEqual([
      ['ensureReady 4321', `start ${helper}`],
      2,
      [],
    ]);
  });

  it('a launch refused — not granted, or past its cap — says nothing (R14, A10)', async () => {
    const t = await crewSetup({ recipes: ['helper'], maxPerConversation: 1 });
    const { conversation, delivery } = t.hold();
    expect(await t.supervisor.launchFor(t.bossToken, { delivery, recipe: 'helper' }, OPEN)).toEqual({
      ok: true,
      handle: 'helper-1',
    });
    const lines = watchLines(t.main);
    const calls = [...t.runtime.calls];
    expect(await t.supervisor.launchFor(t.bossToken, { delivery, recipe: 'other' }, OPEN)).toEqual({
      ok: false,
      reason: 'not_granted',
      detail: "recipe boss's launch grant names helper, not other",
    });
    expect(await t.supervisor.launchFor(t.bossToken, { delivery, recipe: 'helper' }, OPEN)).toEqual({
      ok: false,
      reason: 'launch_cap',
      detail: `boss-1 has launched 1 of its 1 agents for conversation ${conversation}`,
    });
    expect(lines).toEqual([]);
    expect(t.runtime.calls).toEqual(calls);
  });

  it("a launch that fails to start: the launcher's second status names its reason (R14, A10)", async () => {
    const t = await crewSetup();
    const lines = watchLines(t.main);
    const { delivery } = t.hold();
    const before = t.runtime.calls.length;
    const tag = `asha-image-helper:${'a'.repeat(64)}`;
    t.runtime.failStartWith = new ImageGone(tag);
    const outcome = await t.supervisor.launchFor(t.bossToken, { delivery, recipe: 'helper' }, OPEN);
    expect(outcome).toEqual({
      ok: false,
      reason: 'launch_failed',
      detail: `agent ${present(t.runtime.starts.at(-1), "the helper's start").name} did not come online: container failed: image ${tag} was removed while this launch was starting (an image prune of another asha server); launch again to rebuild it`,
    });
    expect(lines).toEqual([
      'boss-1: launching a new helper agent',
      'boss-1: could not launch a helper agent: launch_failed',
    ]);
    const helper = present(t.runtime.starts.at(-1), "the helper's start").name;
    // The failed helper's container killed, once, after its start: nothing else asked of the runtime.
    expect(t.runtime.calls.slice(before)).toEqual(['ensureReady 4321', `start ${helper}`, `stop ${helper} kill`]);
    expect([t.runtime.stops, t.runtime.stopModes]).toEqual([[helper], ['kill']]);
  });

  it("a launch that fails while its launcher is down for its restart says nothing more: its failure's mark stays (R14; R1-DESIGN-002)", async () => {
    const t = await crewSetup(GRANT, { restart: { max: 2, withinMs: 60_000 } });
    const lines = watchLines(t.main);
    const { delivery } = t.hold();
    const before = t.runtime.calls.length;
    // The helper's container never connects.
    t.runtime.onStart = () => undefined;
    const controller = new AbortController();
    const pending = t.supervisor.launchFor(t.bossToken, { delivery, recipe: 'helper' }, controller.signal);
    t.supervisor.disconnect(t.bossToken);
    expect(t.main.isSuspended('boss-1')).toBe(true);
    controller.abort();
    const outcome = await pending;
    const helper = present(t.runtime.starts[1], "the helper's start").name;
    expect(helper).toMatch(/^asha-main-helper-[0-9a-f]{6}$/);
    expect(outcome).toEqual({
      ok: false,
      reason: 'abandoned',
      detail: `agent ${helper}'s launch was abandoned: the agent that asked for it stopped waiting`,
    });
    expect(lines).toEqual(['boss-1: launching a new helper agent', `boss-1: ${AGENT_FAILURE_STATUS}`]);
    // The abandoned helper's container killed, once, after its start; the boss, down for its restart, left as it is.
    expect(t.runtime.calls.slice(before)).toEqual(['ensureReady 4321', `start ${helper}`, `stop ${helper} kill`]);
    expect([t.runtime.stops, t.runtime.stopModes]).toEqual([[helper], ['kill']]);
    await t.supervisor.stopAll('test done');
  });

  it("a launcher down for its restart, or on a channel stopping, launches nothing and says nothing (the code review's round 2)", async () => {
    const t = await crewSetup(GRANT, { restart: { max: 2, withinMs: 60_000 } });
    const lines = watchLines(t.main);
    const { delivery } = t.hold();
    t.supervisor.disconnect(t.bossToken);
    const beforeLaunch = t.runtime.calls.length;
    expect(await t.supervisor.launchFor(t.bossToken, { delivery, recipe: 'helper' }, OPEN)).toEqual({
      ok: false,
      reason: 'stopping',
      detail: 'boss-1 is down for its restart',
    });
    expect(lines).toEqual([`boss-1: ${AGENT_FAILURE_STATUS}`]);
    // Nothing asked of the runtime by the refused launch: no call at all; only the boss ever started, none stopped.
    expect(t.runtime.calls.slice(beforeLaunch)).toEqual([]);
    const boss = present(t.runtime.starts[0], "the boss's start").name;
    expect([t.runtime.starts.map((r) => r.name), t.runtime.stops]).toEqual([[boss], []]);
    const beforeStop = t.runtime.calls.length;
    await t.supervisor.stopAll('test done');
    expect([t.runtime.calls.slice(beforeStop), t.runtime.stopModes]).toEqual([[`stop ${boss} drain 2230`], ['drain']]);

    const u = await crewSetup();
    const quiet = watchLines(u.main);
    const held = u.hold();
    const uBoss = present(u.runtime.starts[0], "the boss's start").name;
    const uBefore = u.runtime.calls.length;
    const stopping = u.supervisor.stopChannel('main', 'cli', () => undefined);
    expect(await u.supervisor.launchFor(u.bossToken, { delivery: held.delivery, recipe: 'helper' }, OPEN)).toEqual({
      ok: false,
      reason: 'stopping',
      detail: 'channel main is stopping',
    });
    // Only the boss ever started, and it said nothing: the stop's own leave is the channel's one line.
    await stopping;
    expect(quiet).toEqual(['-boss-1']);
    // The channel's stop drained the boss, its one stop; the refused launch asked the runtime nothing.
    expect([u.runtime.starts.map((r) => r.name), u.runtime.calls.slice(uBefore), u.runtime.stopModes]).toEqual([
      [uBoss],
      [
        `stop ${uBoss} drain 2230`,
        'removeContainer asha-abcd1234-0123abcd-main-files',
        'removeVolume asha-abcd1234-0123abcd-main',
      ],
      ['drain'],
    ]);
  });

  it("a launch its channel's stop interrupts is `stopping`, logged as no failure and said by no line, as the daemon's stop (R14; the code review's round 3)", async () => {
    const t = await crewSetup();
    const lines = watchLines(t.main);
    const { delivery } = t.hold();
    // The helper's container starts and never connects; the channel's stop begins while its launch waits.
    t.runtime.onStart = () => undefined;
    const before = t.runtime.calls.length;
    const pending = t.supervisor.launchFor(t.bossToken, { delivery, recipe: 'helper' }, OPEN);
    await until(() => {
      expect(t.runtime.starts).toHaveLength(2);
    });
    const stopping = t.supervisor.stopChannel('main', 'cli', () => undefined);
    expect(await pending).toEqual({ ok: false, reason: 'stopping', detail: 'channel main is stopping' });
    expect(t.logger.entries.filter((e) => e.event === 'agent.launch_failed')).toEqual([]);
    expect(lines.filter((l) => l.startsWith('boss-1: '))).toEqual(['boss-1: launching a new helper agent']);
    await stopping;
    // The helper's one start, then the channel's stop of both containers, each in its mode.
    const [bossStart, helperStart] = t.runtime.starts.map((r) => r.name);
    const boss = present(bossStart, "the boss's start");
    const helper = present(helperStart, "the helper's start");
    expect([t.runtime.calls.slice(before), t.runtime.stops, t.runtime.stopModes]).toEqual([
      [
        'ensureReady 4321',
        `start ${helper}`,
        `stop ${boss} drain 2230`,
        `stop ${helper} drain 2230`,
        'removeContainer asha-abcd1234-0123abcd-main-files',
        'removeVolume asha-abcd1234-0123abcd-main',
      ],
      [boss, helper],
      ['drain', 'drain'],
    ]);
  });

  it("a launch still preparing its recipe when its channel's stop begins is waited for by the stop, and answered stopping (the cleanup review R1-DESIGN-003)", async () => {
    const t = await crewSetup();
    const { delivery } = t.hold();
    const definitions = (t.supervisor as unknown as { readonly props: { readonly definitions: Definitions } }).props
      .definitions;
    let reached!: () => void;
    const preparing = new Promise<void>((resolve) => (reached = resolve));
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const load = definitions.image.bind(definitions);
    vi.spyOn(definitions, 'image').mockImplementationOnce(async (name) => {
      reached();
      await held;
      return load(name);
    });
    const order: string[] = [];
    const before = t.runtime.calls.length;
    const pending = t.supervisor
      .launchFor(t.bossToken, { delivery, recipe: 'helper' }, OPEN)
      .finally(() => order.push('launch settled'));
    await preparing;
    const stopping = t.supervisor.stopChannel('main', 'cli', () => undefined).finally(() => order.push('stopped'));
    await until(() => {
      expect(t.runtime.stops).toHaveLength(1);
    });
    // Every step the stop can take without the launch has been taken, its boss stopped: it waits for the launch.
    await new Promise((resolve) => setImmediate(resolve));
    expect(order).toEqual([]);
    release();
    expect(await pending).toEqual({ ok: false, reason: 'stopping', detail: 'channel main is stopping' });
    expect(await stopping).toEqual(['boss-1']);
    expect(order).toEqual(['launch settled', 'stopped']);
    // Only the boss ever started, and the stop drained it, its one stop; the released launch asked the runtime
    // nothing — no ensureReady, no start — before it was answered stopping.
    const boss = present(t.runtime.starts[0], "the boss's start").name;
    expect([t.runtime.starts.map((r) => r.name), t.runtime.stops, t.runtime.stopModes]).toEqual([
      [boss],
      [boss],
      ['drain'],
    ]);
    expect(t.runtime.calls.slice(before)).toEqual([
      `stop ${boss} drain 2230`,
      'removeContainer asha-abcd1234-0123abcd-main-files',
      'removeVolume asha-abcd1234-0123abcd-main',
    ]);
  });

  it('a genuine start failure inside its channel-stop window is said once, at warn, still answered stopping (R1-DESIGN-001)', async () => {
    const t = await crewSetup();
    const { conversation, delivery } = t.hold();
    const before = t.runtime.calls.length;
    // The helper starts and waits to connect; the channel's stop begins; then its container dies of a real failure.
    t.runtime.onStart = () => undefined;
    const pending = t.supervisor.launchFor(t.bossToken, { delivery, recipe: 'helper' }, OPEN);
    await until(() => {
      expect(t.runtime.starts).toHaveLength(2);
    });
    const container = present(t.runtime.starts.at(-1), 't.runtime.starts.at(-1)').name;
    // The stop's drain of the helper is taken and its container does not exit of it: the failure that ends it is its
    // own, the lost container below, not the stop's SIGTERM (whose exit 143 would otherwise come first).
    holdDrainOf(t.runtime, container);
    const stopping = t.supervisor.stopChannel('main', 'cli', () => undefined);
    const tag = `asha-image-helper:${'b'.repeat(64)}`;
    t.runtime.lose(container, new ImageGone(tag));
    expect(await pending).toEqual({ ok: false, reason: 'stopping', detail: 'channel main is stopping' });
    // Said once, at warn, whole: who launched what, for which conversation, the failure's class and the failure itself.
    expect(logged(t.logger, 'agent.launch_failed_in_stop')).toEqual([
      {
        level: 'warn',
        event: 'agent.launch_failed_in_stop',
        fields: {
          by: 'boss-1',
          recipe: 'helper',
          conversation,
          reason: 'AgentStartFailed',
          error: new AgentStartFailed(
            container,
            `container failed: image ${tag} was removed while this launch was starting (an image prune of another asha server); launch again to rebuild it`,
          ),
        },
      },
    ]);
    expect(t.logger.entries.filter((e) => e.event === 'agent.launch_failed')).toEqual([]);
    await stopping;
    const boss = present(t.runtime.starts[0], "the boss's start").name;
    // Each container stopped once, by the stop's drain: the helper's own failure after it kills nothing a second time.
    expect(t.runtime.calls.slice(before)).toEqual([
      'ensureReady 4321',
      `start ${container}`,
      `stop ${boss} drain 2230`,
      `stop ${container} drain 2230`,
      // The channel's stop then removes its file space.
      'removeContainer asha-abcd1234-0123abcd-main-files',
      'removeVolume asha-abcd1234-0123abcd-main',
    ]);
    expect([t.runtime.stops, t.runtime.stopModes]).toEqual([
      [boss, container],
      ['drain', 'drain'],
    ]);
  });

  it('a genuine start failure inside the daemon-stop window is said once, at warn, still answered stopping (R1-DESIGN-001)', async () => {
    const t = await crewSetup();
    const { conversation, delivery } = t.hold();
    const before = t.runtime.calls.length;
    t.runtime.onStart = () => undefined;
    const pending = t.supervisor.launchFor(t.bossToken, { delivery, recipe: 'helper' }, OPEN);
    await until(() => {
      expect(t.runtime.starts).toHaveLength(2);
    });
    const container = present(t.runtime.starts.at(-1), 't.runtime.starts.at(-1)').name;
    // As above: the helper's drain is taken and it does not exit of it, so its own failure is what ends it.
    holdDrainOf(t.runtime, container);
    // The daemon's stop is begun, not awaited: closing is set at once, its drains beside the launch's wait.
    const stopping = t.supervisor.stopAll('daemon stopping');
    const tag = `asha-image-helper:${'c'.repeat(64)}`;
    t.runtime.lose(container, new ImageGone(tag));
    expect(await pending).toEqual({ ok: false, reason: 'stopping', detail: 'the daemon is stopping' });
    expect(logged(t.logger, 'agent.launch_failed_in_stop')).toEqual([
      {
        level: 'warn',
        event: 'agent.launch_failed_in_stop',
        fields: {
          by: 'boss-1',
          recipe: 'helper',
          conversation,
          reason: 'AgentStartFailed',
          error: new AgentStartFailed(
            container,
            `container failed: image ${tag} was removed while this launch was starting (an image prune of another asha server); launch again to rebuild it`,
          ),
        },
      },
    ]);
    expect(t.logger.entries.filter((e) => e.event === 'agent.launch_failed')).toEqual([]);
    await stopping;
    const boss = present(t.runtime.starts[0], "the boss's start").name;
    // Each container stopped once, by the stop's drain: the helper's own failure after it kills nothing a second time.
    expect(t.runtime.calls.slice(before)).toEqual([
      'ensureReady 4321',
      `start ${container}`,
      `stop ${boss} drain 2230`,
      `stop ${container} drain 2230`,
    ]);
    expect([t.runtime.stops, t.runtime.stopModes]).toEqual([
      [boss, container],
      ['drain', 'drain'],
    ]);
  });

  it('an agent may not post a status only the harness posts (R6, R14, R16; R1-SECURITY-001)', async () => {
    const t = await crewSetup();
    for (const text of [
      AGENT_FAILURE_STATUS,
      'launching a new helper agent',
      'could not launch a helper agent: abandoned',
      'restarting (1 of 2 within 60 s)',
      'restart 1 failed: its container exited before coming online',
      'restart limit reached (2 within 60 s): removed',
      'restart 1 failed: it could not be started',
      'restart limit reached (the message it held sent again 2 times): removed',
      'sent again the message it held',
    ])
      expect(() => t.supervisor.post(t.bossToken, { kind: 'status', text }), text).toThrow(
        new AgentRequestInvalid(`"${text}" is a status only the harness posts`),
      );
    // Its own status is posted, whole: from the boss, on no conversation; the channel's ids count on from the launch's.
    const posted = t.supervisor.post(t.bossToken, { kind: 'status', text: 'Hi again' });
    expect(posted).toEqual({
      id: posted.id,
      channel: 'main',
      conversation: null,
      from: 'boss-1',
      to: null,
      kind: 'status',
      text: 'Hi again',
      at: '2026-09-26T00:00:00.000Z',
    });
    expect(posted.id).toBe('m2');
  });

  it('a launch that fails after its launcher left says nothing more: the launcher is not there to say it (R14, A10)', async () => {
    const t = await crewSetup();
    const lines = watchLines(t.main);
    const { delivery } = t.hold();
    const before = t.runtime.calls.length;
    // The helper's container never connects.
    t.runtime.onStart = () => undefined;
    const controller = new AbortController();
    const pending = t.supervisor.launchFor(t.bossToken, { delivery, recipe: 'helper' }, controller.signal);
    await t.supervisor.stopHandle('main', 'boss-1', 'test done');
    controller.abort();
    const outcome = await pending;
    const helper = present(t.runtime.starts.at(-1), "the helper's start").name;
    expect(outcome).toEqual({
      ok: false,
      reason: 'abandoned',
      detail: `agent ${helper}'s launch was abandoned: the agent that asked for it stopped waiting`,
    });
    expect(lines).toEqual(['boss-1: launching a new helper agent', '-boss-1']);
    const boss = present(t.runtime.starts[0], "the boss's start").name;
    // The boss stopped first, then the abandoned helper's container killed, once, after its start.
    expect(t.runtime.calls.slice(before)).toEqual([
      `stop ${boss} kill`,
      'ensureReady 4321',
      `start ${helper}`,
      `stop ${helper} kill`,
    ]);
    expect([t.runtime.stops, t.runtime.stopModes]).toEqual([
      [boss, helper],
      ['kill', 'kill'],
    ]);
  });

  it("a launch abandoned as its agent came online: the launcher's second status, after the agent's leave (R14, A10)", async () => {
    const t = await crewSetup();
    const lines = watchLines(t.main);
    const { delivery } = t.hold();
    const before = t.runtime.calls.length;
    t.connectOnStart('help');
    const controller = new AbortController();
    const originalInfo = t.logger.info.bind(t.logger);
    t.logger.info = (event, fields) => {
      originalInfo(event, fields);
      if (event === 'agent.online') controller.abort();
    };
    const outcome = await t.supervisor.launchFor(t.bossToken, { delivery, recipe: 'helper' }, controller.signal);
    expect(outcome).toEqual({
      ok: false,
      reason: 'abandoned',
      detail: `agent ${present(t.runtime.starts.at(-1), "the helper's start").name}'s launch was abandoned`,
    });
    expect(lines).toEqual([
      'boss-1: launching a new helper agent',
      '+helper-1',
      'helper-1: Hi',
      '-helper-1',
      'boss-1: could not launch a helper agent: abandoned',
    ]);
    const helper = present(t.runtime.starts.at(-1), "the helper's start").name;
    // The helper's container killed, once, though it came online: no agent is left of an abandoned launch.
    expect(t.runtime.calls.slice(before)).toEqual(['ensureReady 4321', `start ${helper}`, `stop ${helper} kill`]);
    expect([t.runtime.stops, t.runtime.stopModes]).toEqual([[helper], ['kill']]);
  });

  it("ok: the launched agent joins under the launchable recipe's id, and is stopped once its launcher leaves the channel (R32)", async () => {
    const t = await crewSetup();
    const { conversation, delivery } = t.hold();
    const outcome = await t.supervisor.launchFor(t.bossToken, { delivery, recipe: 'helper' }, OPEN);
    expect(outcome).toEqual({ ok: true, handle: 'helper-1' });
    const before = t.runtime.calls.length;
    expect(logged(t.logger, 'agent.launched')).toEqual([
      {
        level: 'info',
        event: 'agent.launched',
        fields: { by: 'boss-1', handle: 'helper-1', recipe: 'helper', conversation, team: 'crew' },
      },
    ]);
    await t.supervisor.stopHandle('main', 'boss-1', 'test done');
    await until(() => {
      expect(t.logger.entries.some((e) => e.event === 'agent.exited' && e.fields['handle'] === 'helper-1')).toBe(true);
    });
    // The boss's leave also settles the conversation it held: the stop's reason says which came first, its leave (R32).
    expect(helperStops(t)).toEqual([
      {
        level: 'info',
        event: 'agent.stopping',
        fields: {
          handle: 'helper-1',
          container: present(t.runtime.starts[1], "the helper's start").name,
          reason: 'its launcher boss-1 left the channel',
          mode: 'drain',
        },
      },
    ]);
    // The runtime's side: the boss killed by stopHandle, then the helper it launched drained, and nothing else.
    const boss = present(t.runtime.starts[0], "the boss's start").name;
    const helper = present(t.runtime.starts[1], "the helper's start").name;
    expect(t.runtime.stops).toEqual([boss, helper]);
    expect(t.runtime.stopModes).toEqual(['kill', 'drain']);
    expect(t.runtime.calls.slice(before)).toEqual([`stop ${boss} kill`, `stop ${helper} drain 2230`]);
  });

  it('ok: the launched agent is stopped once the conversation it was launched for settles, even with its launcher still on the channel (R32)', async () => {
    const t = await crewSetup();
    const { conversation, delivery } = t.hold();
    const outcome = await t.supervisor.launchFor(t.bossToken, { delivery, recipe: 'helper' }, OPEN);
    expect(outcome).toEqual({ ok: true, handle: 'helper-1' });
    const before = t.runtime.calls.length;
    t.supervisor.post(t.bossToken, { conversation, kind: 'output', text: 'done' }, 'c'.repeat(16));
    t.supervisor.ack(t.bossToken, delivery);
    expect(t.main.isSettled(conversation)).toBe(true);
    await until(() => {
      expect(t.logger.entries.some((e) => e.event === 'agent.exited' && e.fields['handle'] === 'helper-1')).toBe(true);
    });
    expect(helperStops(t)).toEqual([
      {
        level: 'info',
        event: 'agent.stopping',
        fields: {
          handle: 'helper-1',
          container: present(t.runtime.starts[1], "the helper's start").name,
          reason: `the conversation ${conversation} it was launched for settled`,
          mode: 'drain',
        },
      },
    ]);
    // Boss itself is untouched: only the agent its grant launched was stopped.
    expect(t.supervisor.list().map((a) => a.handle)).toEqual(['boss-1']);
    const helper = present(t.runtime.starts[1], "the helper's start").name;
    expect(t.runtime.stops).toEqual([helper]);
    expect(t.runtime.stopModes).toEqual(['drain']);
    expect(t.runtime.calls.slice(before)).toEqual([`stop ${helper} drain 2230`]);
  });
});

describe('the module call pipeline: moduleCall, approvals, metering and enableModule (extension-modules R8, R12, R18b, R36)', () => {
  /** An online agent granted no module, holding a delivery for moduleCall's trace. */
  async function plainSetup() {
    const t = await setup();
    t.connectOnStart();
    await t.supervisor.launchNew('greeter', t.main, t.quiet);
    return { ...t, parent: t.delivered() };
  }

  /** A greeter granted `fixture_tool/lookup` (free unless `manifestExtra` says otherwise), its module container captured. */
  async function toolSetup(manifestExtra: Record<string, unknown> = {}, secrets: () => readonly string[] = () => []) {
    const home = await mkdtemp(join(tmpdir(), 'asha-modulecall-'));
    const local = await installedModule(home, toolModuleManifest(manifestExtra));
    const t = await setup(
      { ...FIXTURE_RECIPE, messageTimeoutMs: 5_000 + TURN_OVERHEAD_MS, modules: ['fixture_tool/lookup'] },
      { tools: [] },
      { installed: new Map([['fixture_tool', local]]), home, secrets },
    );
    let container: FakeAttached | undefined;
    t.runtime.onAttached = (c) => {
      if (c.spec.labels['asha.role'] !== 'egress-proxy') container = c;
    };
    t.connectOnStart();
    await t.supervisor.launchNew('greeter', t.main, t.quiet);
    return { ...t, home, container: () => present(container, 'the module container'), parent: t.delivered() };
  }

  /** A greeter granted `fixture_cli/get_state`, a command (plugin) tool rather than a ToolModule's own tool. */
  async function pluginSetup() {
    const home = await mkdtemp(join(tmpdir(), 'asha-moduleplugin-'));
    const archive = 'a fixture cli archive\n';
    const local = await installedModule(
      home,
      pluginManifest({
        executable: {
          ...(pluginManifest()['executable'] as object),
          archives: {
            aarch64: { url: 'https://example.test/cli-aarch64.tar', sha256: sha256(archive), file: 'cli-aarch64.tar' },
          },
        },
      }),
      { Dockerfile: PLUGIN_DOCKERFILE },
    );
    await writeFile(join(local.dir, 'cli-aarch64.tar'), archive);
    await writeFile(
      join(local.dir, '.asha-install.json'),
      JSON.stringify({ architecture: 'aarch64', archive: { file: 'cli-aarch64.tar', sha256: sha256(archive) } }),
    );
    await storeSecrets(home, 'fixture_cli', ['PIPELINE_KEY']);
    const t = await setup(
      {
        ...FIXTURE_RECIPE,
        messageTimeoutMs: 35_000 + TURN_OVERHEAD_MS,
        modules: ['fixture_cli/get_state', 'fixture_cli/retry_stage'],
      },
      { tools: [] },
      { installed: new Map([['fixture_cli', local]]), home },
    );
    t.connectOnStart();
    await t.supervisor.launchNew('greeter', t.main, t.quiet);
    return {
      ...t,
      home,
      plugin: () => present(t.runtime.plugins.at(-1), 'the plugin container'),
      parent: t.delivered(),
    };
  }

  /** Every message asha posts on `channel` from now on, whole, as its watchers get them: R12 (a)'s notices. */
  const harnessNotices = (channel: { watchAll: (w: (e: WatchEvent) => void) => () => void }): ChannelMessage[] => {
    const messages: ChannelMessage[] = [];
    channel.watchAll((e) => {
      if (e.type === 'message' && e.message.from === HARNESS_HANDLE) messages.push(e.message);
    });
    return messages;
  };

  /** Every tool call event on `channel` from now on, whole, as its watchers get them (portal-agent-activity R3). */
  const toolEvents = (channel: {
    watchAll: (w: (e: WatchEvent) => void) => () => void;
  }): (ToolStartEvent | ToolDoneEvent)[] => {
    const events: (ToolStartEvent | ToolDoneEvent)[] = [];
    channel.watchAll((e) => {
      if (e.type === 'tool_start' || e.type === 'tool_done') events.push(e);
    });
    return events;
  };

  /** A tool call's two events, whole, as R3 says: the same ids in both, at the file's fake clock's time. */
  const toolCall = (
    module: string,
    tool: string,
    summary: string,
    outcome: string,
    call: string,
  ): (ToolStartEvent | ToolDoneEvent)[] => {
    const ids = { handle: 'greet-1', conversation: 'm2', call, module, tool };
    return [
      { type: 'tool_start', ...ids, summary, at: '2026-09-26T00:00:00.000Z' },
      { type: 'tool_done', ...ids, at: '2026-09-26T00:00:00.000Z', durationMs: 0, outcome },
    ];
  };

  /** `fixture_tool/lookup` classed consequential, so a call is held for approval rather than sent (R12). */
  const CONSEQUENTIAL = {
    hosts: ['api.fixture.example'],
    tools: [
      {
        name: 'lookup',
        description: 'Look a word up.',
        classes: ['consequential', 'egress'],
        timeoutMs: 5_000,
        parameters: {
          type: 'object',
          properties: { word: { type: 'string', description: 'The word' } },
          required: ['word'],
        },
      },
    ],
  };

  it('400 bad_request: a malformed body or arguments, before any grant is looked at', async () => {
    const t = await plainSetup();
    for (const [body, error] of [
      [null, 'the body is not a JSON object {tool, arguments}'],
      [[], 'the body is not a JSON object {tool, arguments}'],
      [{ tool: 'fixture_tool__lookup', arguments: { word: 'x' }, extra: 1 }, 'unknown field(s): extra'],
      [{ tool: 123, arguments: {} }, 'the body is {tool: <wire name>, arguments: {…}}'],
      [{ tool: 'fixture_tool__lookup', arguments: [] }, 'the body is {tool: <wire name>, arguments: {…}}'],
    ] as const) {
      const response = await t.supervisor.moduleCall(t.token(), body, t.parent);
      expect(response).toEqual({ status: 400, body: { error, reason: 'bad_request' } });
    }
  });

  it('403 module_forbidden: a tool the recipe does not grant, logged', async () => {
    const t = await plainSetup();
    const response = await t.supervisor.moduleCall(
      t.token(),
      { tool: 'fixture_tool__lookup', arguments: { word: 'x' } },
      t.parent,
    );
    expect(response).toEqual({
      status: 403,
      body: { error: 'fixture_tool__lookup is not a tool recipe greeter grants', reason: 'module_forbidden' },
    });
    // Said once, at error, whole: the agent, its channel, the tool it named and the refusal's cause.
    expect(logged(t.logger, 'module.failed')).toEqual([
      {
        level: 'error',
        event: 'module.failed',
        fields: {
          agent: 'greet-1',
          channel: 'main',
          tool: 'fixture_tool__lookup',
          reason: 'module_forbidden',
          error: new Error("greet-1's recipe greeter grants no fixture_tool__lookup"),
        },
      },
    ]);
  });

  it('a schema-refused call: 400 naming the tool and the problem, never reaching the module', async () => {
    const t = await toolSetup();
    const response = await t.supervisor.moduleCall(
      t.token(),
      { tool: 'fixture_tool__lookup', arguments: {} },
      t.parent,
    );
    expect(response).toEqual({
      status: 400,
      body: { error: 'fixture_tool__lookup: missing required argument "word"', reason: 'bad_request' },
    });
    expect(t.container().requests()).toEqual([]);
  });

  it("a ToolModule tool's integer above its manifest's maximum: 400 naming the tool and the bound, never reaching the module; one at its maximum is sent (the cleanup review's R2-SEM-104)", async () => {
    const t = await toolSetup({
      tools: [
        {
          name: 'lookup',
          description: 'Look a word up.',
          classes: [],
          timeoutMs: 5_000,
          parameters: {
            type: 'object',
            properties: {
              word: { type: 'string', description: 'The word' },
              limit: { type: 'integer', minimum: 1, maximum: 3, description: 'How many' },
            },
            required: ['word'],
          },
        },
      ],
    });
    const container = t.container();
    // The module answers every call it is sent at once, so a call let through is answered rather than left waiting.
    container.onLine = (line) => {
      const request = JSON.parse(line) as Record<string, unknown>;
      queueMicrotask(() => {
        container.respond({ id: request['id'], ok: true, result: 'three harbor towns' });
      });
    };
    const call = (limit: number) =>
      t.supervisor.moduleCall(
        t.token(),
        { tool: 'fixture_tool__lookup', arguments: { word: 'harbor', limit } },
        t.parent,
      );
    expect(await call(4)).toEqual({
      status: 400,
      body: { error: 'fixture_tool__lookup: argument "limit" must be at most 3', reason: 'bad_request' },
    });
    expect(container.requests()).toEqual([]);
    expect(await call(3)).toEqual({ status: 200, body: { ok: true, result: 'three harbor towns' } });
    expect(container.requests()).toStrictEqual([
      {
        id: expect.stringMatching(/^[0-9a-f]{32}$/) as string,
        tool: 'lookup',
        arguments: { word: 'harbor', limit: 3 },
      },
    ]);
  });

  it('a granted free tool call runs on its module container and its result reaches the agent, logged module.call', async () => {
    const t = await toolSetup();
    const promise = t.supervisor.moduleCall(
      t.token(),
      { tool: 'fixture_tool__lookup', arguments: { word: 'harbor' } },
      t.parent,
    );
    await until(() => {
      expect(t.container().requests()).toHaveLength(1);
    });
    const request = present(t.container().requests()[0], "the module's request");
    t.container().respond({ id: request['id'], ok: true, result: 'a harbor town' });
    expect(await promise).toEqual({ status: 200, body: { ok: true, result: 'a harbor town' } });
    // The module's one request, whole (R34): its tool and the call's arguments under an id of the host's, and no
    // idempotency key — only a consequential call carries one (R13).
    expect(t.container().requests()).toStrictEqual([
      { id: request['id'], tool: 'lookup', arguments: { word: 'harbor' } },
    ]);
    expect(request['id']).toMatch(/^[0-9a-f]{32}$/);
    // Said once, at info, whole: the agent, its channel, the module and tool, its duration (0 on the file's fake
    // clock) and its outcome.
    expect(logged(t.logger, 'module.call')).toEqual([
      {
        level: 'info',
        event: 'module.call',
        fields: {
          agent: 'greet-1',
          channel: 'main',
          module: 'fixture_tool',
          tool: 'lookup',
          durationMs: 0,
          outcome: 'ok',
        },
      },
    ]);
  });

  it("a module's own {ok: false} answer reaches the agent as data, logged module.failed", async () => {
    const t = await toolSetup();
    const promise = t.supervisor.moduleCall(
      t.token(),
      { tool: 'fixture_tool__lookup', arguments: { word: 'nowhere' } },
      t.parent,
    );
    await until(() => {
      expect(t.container().requests()).toHaveLength(1);
    });
    const request = present(t.container().requests()[0], "the module's request");
    t.container().respond({ id: request['id'], ok: false, reason: 'not_found', detail: 'no such word' });
    expect(await promise).toEqual({ status: 200, body: { ok: false, reason: 'not_found', detail: 'no such word' } });
    expect(t.container().requests()).toStrictEqual([
      { id: request['id'], tool: 'lookup', arguments: { word: 'nowhere' } },
    ]);
    // Said once, at error, by the supervisor, whole: the call's fields, the module's reason, its duration (0 on the
    // fake clock) and the module's detail as the failure.
    expect(logged(t.logger, 'module.failed')).toEqual([
      {
        level: 'error',
        event: 'module.failed',
        fields: {
          agent: 'greet-1',
          channel: 'main',
          module: 'fixture_tool',
          tool: 'lookup',
          reason: 'not_found',
          durationMs: 0,
          error: new Error('no such word'),
        },
      },
    ]);
  });

  it('gives the transcript each call made, whole: an ok one with its result, a failed one with its detail; none refused before it is made (inspectable-logs R3, A3)', async () => {
    const recorded: ModuleCallRecord[] = [];
    const t = await toolSetup();
    (t.supervisor as unknown as { props: { transcript: Partial<TranscriptSink> } }).props.transcript = {
      moduleCall: (call) => recorded.push(call),
    };
    const events = toolEvents(t.main);
    const answer = async (word: string, reply: Record<string, unknown>) => {
      const promise = t.supervisor.moduleCall(
        t.token(),
        { tool: 'fixture_tool__lookup', arguments: { word } },
        t.parent,
      );
      const before = t.container().requests().length;
      await until(() => {
        expect(t.container().requests()).toHaveLength(before + 1);
      });
      const request = present(t.container().requests().at(-1), "the module's request");
      t.container().respond({ id: request['id'], ...reply });
      return promise;
    };
    await t.supervisor.moduleCall(t.token(), { tool: 'fixture_tool__lookup', arguments: {} }, t.parent);
    await answer('harbor', { ok: true, result: 'a harbor town' });
    await answer('two words', { ok: false, reason: 'not_found', detail: 'no such word' });
    const calls = events.filter((e) => e.type === 'tool_start').map((e) => e.call);
    const ids = { channel: 'main', conversation: 'm2', user: 'user-1', handle: 'greet-1' };
    const tool = { module: 'fixture_tool', tool: 'lookup', kind: 'tool', consequential: false } as const;
    expect(recorded).toEqual([
      {
        ...ids,
        call: calls[0],
        ...tool,
        arguments: { word: 'harbor' },
        outcome: 'ok',
        result: 'a harbor town',
        durationMs: 0,
      },
      {
        ...ids,
        call: calls[1],
        ...tool,
        arguments: { word: 'two words' },
        outcome: 'not_found',
        detail: 'no such word',
        durationMs: 0,
      },
    ]);
  });

  it("gives its conversation's thread to the line of each module call, and none when the conversation has none (chat step 11, R53)", async () => {
    const recorded: ModuleCallRecord[] = [];
    const t = await toolSetup();
    (t.supervisor as unknown as { props: { transcript: Partial<TranscriptSink> } }).props.transcript = {
      moduleCall: (call) => recorded.push(call),
    };
    const call = async (thread: string | undefined) => {
      const input = t.main.postToConversation({
        from: 'user-1',
        kind: 'input',
        text: 'hi',
        ...(thread === undefined ? {} : { thread }),
      });
      const parent = { traceId: traceIdFor(input.conversation), spanId: 'c'.repeat(16) };
      const before = t.container().requests().length;
      const done = t.supervisor.moduleCall(
        t.token(),
        { tool: 'fixture_tool__lookup', arguments: { word: 'harbor' } },
        parent,
      );
      await until(() => {
        expect(t.container().requests()).toHaveLength(before + 1);
      });
      const request = present(t.container().requests().at(-1), "the module's request");
      t.container().respond({ id: request['id'], ok: true, result: 'a harbor town' });
      await done;
      return input.conversation;
    };
    const threaded = await call('week-42');
    const plain = await call(undefined);
    expect(recorded.map((c) => [c.conversation, c.thread])).toEqual([
      [threaded, 'week-42'],
      [plain, undefined],
    ]);
    expect('thread' in present(recorded[1], 'the second call')).toBe(false);
  });

  it("publishes a tool_start, then one tool_done, for each call to the channel's watchers: an ok call, then a module's {ok: false} (portal-agent-activity R3, R4)", async () => {
    const t = await toolSetup();
    const events = toolEvents(t.main);
    const answer = async (word: string, reply: Record<string, unknown>) => {
      const promise = t.supervisor.moduleCall(
        t.token(),
        { tool: 'fixture_tool__lookup', arguments: { word } },
        t.parent,
      );
      const before = t.container().requests().length;
      await until(() => {
        expect(t.container().requests()).toHaveLength(before + 1);
      });
      // Begun before the module answers: the start is out, its end not yet.
      expect(events.map((e) => e.type)).toEqual([...events.slice(0, -1).map((e) => e.type), 'tool_start']);
      const request = present(t.container().requests().at(-1), "the module's request");
      t.container().respond({ id: request['id'], ...reply });
      return promise;
    };
    await answer('harbor', { ok: true, result: 'a harbor town' });
    await answer('two words', { ok: false, reason: 'not_found', detail: 'no such word' });
    const calls = events.map((e) => e.call);
    expect(calls[0]).toMatch(/^[0-9a-f]{16}$/);
    expect(calls[2]).toMatch(/^[0-9a-f]{16}$/);
    expect(calls[2]).not.toBe(calls[0]);
    expect(events).toEqual([
      ...toolCall('fixture_tool', 'lookup', 'word harbor', 'ok', present(calls[0], 'the first call')),
      ...toolCall('fixture_tool', 'lookup', 'word "two words"', 'not_found', present(calls[2], 'the second call')),
    ]);
  });

  describe("a tool call's summary is made from its arguments with the daemon's secrets taken out first (chat part 2, T7; R192)", () => {
    /** A quote, a backslash, three lines, letters past ASCII: each is changed by the summary's flattening or quoting. */
    const ESCAPED = 'pass"wo\\rd-line-one\nline-two-of-it\nline-three-clé-über-長い';
    /** Longer than the summary's 80 characters for one string: cut in its middle today. */
    const LONG = `long-${'0123456789abcdef'.repeat(6)}-end`;
    /** Short, and put just before the cut. */
    const NEAR = 'near-secret-9f8e7d6c';
    /** Lookup's arguments widened by a list of words: a nested value. */
    const WITH_WORDS = {
      tools: [
        {
          name: 'lookup',
          description: 'Look a word up.',
          classes: [],
          timeoutMs: 5_000,
          parameters: {
            type: 'object',
            properties: {
              word: { type: 'string', description: 'The word' },
              words: { type: 'array', items: { type: 'string' }, description: 'More words' },
              pin: { type: 'integer', description: 'A number' },
            },
            required: ['word'],
          },
        },
      ],
    };

    /** The `tool_start` summary of one ok call of lookup with `args`. */
    async function summaryOf(t: Awaited<ReturnType<typeof toolSetup>>, args: Record<string, unknown>): Promise<string> {
      const events = toolEvents(t.main);
      const promise = t.supervisor.moduleCall(t.token(), { tool: 'fixture_tool__lookup', arguments: args }, t.parent);
      const before = t.container().requests().length;
      await until(() => {
        expect(t.container().requests()).toHaveLength(before + 1);
      });
      const request = present(t.container().requests().at(-1), "the module's request");
      t.container().respond({ id: request['id'], ok: true, result: 'found' });
      await promise;
      const start = present(
        events.find((e) => e.type === 'tool_start'),
        'the tool_start',
      );
      return start.summary;
    }

    it('takes a secret out of a top-level string whole, however the summary would flatten, quote or cut it, and shows a list only by its count', async () => {
      const secrets: string[] = [];
      const t = await toolSetup(WITH_WORDS, () => secrets);
      // Set after the supervisor is made: the summary reads the secrets as they are at the call.
      secrets.push(ESCAPED, LONG, NEAR);
      const seen: WatchEvent[] = [];
      t.main.watchAll((e) => {
        seen.push(e);
      });
      expect(await summaryOf(t, { word: ESCAPED })).toBe('word "[redacted]"');
      expect(await summaryOf(t, { word: `see ${LONG} now` })).toBe('word "see [redacted] now"');
      // The near one begins four characters before the 80-character cut.
      const lead = 'x'.repeat(75);
      expect(await summaryOf(t, { word: `${lead}${NEAR}` })).toBe(`word "${lead}[red…"`);
      expect(await summaryOf(t, { word: 'harbor', words: [ESCAPED, LONG] })).toBe('word harbor, words [2 items]');
      // Written JSON-escaped inside a string, and a secret of digits alone as a number (security review 3).
      expect(await summaryOf(t, { word: `args ${JSON.stringify({ k: ESCAPED })}` })).toBe(
        'word "args {\\"k\\":\\"[redacted]\\"}"',
      );
      secrets.push('73519046');
      expect(await summaryOf(t, { word: 'harbor', pin: 73519046 })).toBe('word harbor, pin [redacted]');
      for (const secret of [ESCAPED, LONG, NEAR])
        for (const part of secret.split('\n'))
          expect(JSON.stringify([seen, t.logger.entries])).not.toContain(part.slice(0, 6));
    });

    it("refuses a secret as an argument's key before any tool event, naming it only to the agent that sent it", async () => {
      const t = await toolSetup(WITH_WORDS, () => [NEAR]);
      const events = toolEvents(t.main);
      const response = await t.supervisor.moduleCall(
        t.token(),
        { tool: 'fixture_tool__lookup', arguments: { word: 'harbor', [NEAR]: 'x' } },
        t.parent,
      );
      expect(response).toEqual({
        status: 400,
        body: { error: `fixture_tool__lookup: unknown argument "${NEAR}"`, reason: 'bad_request' },
      });
      expect(events).toEqual([]);
      expect(JSON.stringify(t.logger.entries)).not.toContain(NEAR);
    });

    it("logs a tool name that holds a secret with the secret taken out (module.failed's tool and error)", async () => {
      const t = await toolSetup({}, () => [NEAR]);
      await t.supervisor.moduleCall(t.token(), { tool: `x_${NEAR}`, arguments: {} }, t.parent);
      const failed = logged(t.logger, 'module.failed');
      expect(failed.map((e) => e.fields['tool'])).toEqual(['x_[redacted]']);
      expect(JSON.stringify(failed)).not.toContain(NEAR.slice(0, 8));
      expect(String(failed[0]?.fields['error'])).toContain('grants no x_[redacted]');
    });
  });

  it('publishes no tool event for a call refused before it is made: a bad body, a tool not granted, a schema refusal', async () => {
    const t = await toolSetup();
    const events = toolEvents(t.main);
    for (const body of [
      null,
      { tool: 'fixture_tool__other', arguments: {} },
      { tool: 'fixture_tool__lookup', arguments: {} },
    ])
      await t.supervisor.moduleCall(t.token(), body, t.parent);
    expect(events).toEqual([]);
  });

  it('a granted command (plugin) tool dispatches through plugins.call, not host.call, and its exit reaches the agent', async () => {
    const t = await pluginSetup();
    t.runtime.onPlugin = (p) => {
      p.run = () =>
        Promise.resolve({
          kind: 'exited',
          code: 0,
          stdout: Buffer.from('running\n'),
          stderr: Buffer.alloc(0),
          stdoutBytes: 8,
          stderrBytes: 0,
        });
    };
    const before = t.runtime.calls.length;
    const events = toolEvents(t.main);
    const response = await t.supervisor.moduleCall(
      t.token(),
      { tool: 'fixture_cli__get_state', arguments: { name: 'alpha' } },
      t.parent,
    );
    expect(response).toEqual({
      status: 200,
      body: { ok: true, result: { exit_code: 0, stdout: 'running\n', stderr: '' } },
    });
    // A plugin command is told to the watchers as a module tool is (portal-agent-activity R3).
    expect(events).toEqual(
      toolCall('fixture_cli', 'get_state', 'name alpha', 'ok', present(events[0], 'the start').call),
    );
    // One plugin container, its spec whole: the plugin's image by its exact tag, on the module's network for the
    // channel, its command line built from the declaration, its secret and config in its environment, its labels.
    expect(t.runtime.plugins).toHaveLength(1);
    const { spec } = t.plugin();
    const image = present(
      t.runtime.images.find((i) => i.repository === 'asha-plugin-fixture_cli'),
      "the plugin's image",
    );
    const network = present(
      [...t.runtime.networks.keys()].find((n) => n.endsWith('-fixture_cli-main')),
      "the plugin's network on main",
    );
    expect(spec).toEqual({
      name: spec.name,
      image: `asha-plugin-fixture_cli:${image.sourceDigest.slice('sha256:'.length)}`,
      network,
      entrypoint: 'fixture-cli',
      args: ['pipeline', 'get-state', '--region', 'us-east-1', '--name', 'alpha'],
      env: { CLI_CONFIG_FILE: '/dev/null', PIPELINE_KEY: fixtureSecret('PIPELINE_KEY') },
      labels: { 'asha.channel': 'main', 'asha.module': 'fixture_cli' },
    });
    // The network and the egress bridge are named by this home's id, known from its path; the container's name ends in
    // a random part, known only by form.
    const { homeId } = harnessPaths({ ASHA_HOME: t.home });
    expect([spec.name, network]).toEqual([
      expect.stringMatching(/^asha-plugin-fixture_cli-[0-9a-f]{12}$/),
      `asha-m-${homeId}-fixture_cli-main`,
    ]);
    // Everything the call did to the runtime, whole: the egress bridge's rules verified (R6 (d)), then the plugin
    // container created, given its files, run and removed, once each — and no module container started or called
    // (host.call is not the path).
    expect(t.runtime.calls.slice(before)).toEqual([
      `verifyEgressRules ashae${homeId}`,
      `plugin create ${spec.name}`,
      `plugin copyIn ${spec.name}`,
      `plugin run ${spec.name}`,
      `plugin remove ${spec.name}`,
    ]);
    // Said once, at info, whole: who called which command, the arguments' sha256 (never the arguments), no paths in or
    // back, its duration (0 on the test's clock), its exit and outcome.
    expect(logged(t.logger, 'plugin.call')).toEqual([
      {
        level: 'info',
        event: 'plugin.call',
        fields: {
          agent: 'greet-1',
          plugin: 'fixture_cli',
          command: 'get_state',
          // sha256 of the arguments' RFC 8785 form, {"name":"alpha"}.
          argumentsSha256: '81d9c646b64c5230d25130c815da06bda4aadc9cb422610b2c7f7f23e792ffca',
          pathsIn: [],
          pathsBack: [],
          durationMs: 0,
          exitCode: 0,
          outcome: 'ok',
        },
      },
    ]);
  });

  it('a command (plugin) tool refused by argument validation never creates a container (R31)', async () => {
    const t = await pluginSetup();
    const response = await t.supervisor.moduleCall(
      t.token(),
      { tool: 'fixture_cli__retry_stage', arguments: { name: 'alpha', stage: 'not-a-stage' } },
      t.parent,
    );
    expect(response).toEqual({
      status: 400,
      body: { error: 'fixture_cli__retry_stage: argument stage must be one of build, deploy', reason: 'bad_request' },
    });
    expect(t.runtime.plugins).toEqual([]);
  });

  it("toolMayBeConsequential: a granted tool's classes decide, and an unknown agent or tool counts as one (Cloud Connect 3, R29)", async () => {
    const plain = await toolSetup();
    const held = await toolSetup(CONSEQUENTIAL);
    expect([
      plain.supervisor.toolMayBeConsequential('main', 'greet-1', 'fixture_tool__lookup'),
      held.supervisor.toolMayBeConsequential('main', 'greet-1', 'fixture_tool__lookup'),
      plain.supervisor.toolMayBeConsequential('main', 'greet-1', 'fixture_tool__other'),
      plain.supervisor.toolMayBeConsequential('main', 'nobody-1', 'fixture_tool__lookup'),
    ]).toEqual([false, true, true, true]);
    await plain.supervisor.stopAll('test done');
    await held.supervisor.stopAll('test done');
  });

  it('toolMayBeConsequential matches the channel as well as the handle: greet-1 on two channels, granted differently (the security review of 2026-11-30, L2)', async () => {
    const t = await toolSetup();
    // The same handle on another channel, from the recipe without the tool: launched after main's, so a lookup by
    // handle alone would find main's record first and judge the other channel's call by main's grant.
    await writeFile(join(t.root, 'recipes', 'greeter.json'), JSON.stringify({ ...FIXTURE_RECIPE, modules: [] }));
    const other = await t.supervisor.launchNew('greeter', t.channels.get('other'), t.quiet);
    expect([other.handle, other.channel]).toEqual(['greet-1', 'other']);
    expect([
      t.supervisor.toolMayBeConsequential('main', 'greet-1', 'fixture_tool__lookup'),
      t.supervisor.toolMayBeConsequential('other', 'greet-1', 'fixture_tool__lookup'),
      t.supervisor.toolMayBeConsequential('nowhere', 'greet-1', 'fixture_tool__lookup'),
    ]).toEqual([false, true, true]);
    await t.supervisor.stopAll('test done');
  });

  it('a consequential call is held for approval: approval_required, a channel notice, GET reads it back by id', async () => {
    const t = await toolSetup(CONSEQUENTIAL);
    const notices = harnessNotices(t.main);
    const response = await t.supervisor.moduleCall(
      t.token(),
      { tool: 'fixture_tool__lookup', arguments: { word: 'dock' } },
      t.parent,
    );
    // The approval's id is the store's own random 16 hex (randomBytes(8)): the one value here no fake fixes.
    expect(response).toEqual({
      status: 200,
      body: {
        ok: false,
        reason: 'approval_required',
        detail: expect.stringMatching(/^approval [0-9a-f]{16}$/) as string,
      },
    });
    if (response.status !== 200 || response.body.ok) throw new Error('expected a held approval');
    const id = response.body.detail.slice('approval '.length);
    // R12 (a)'s pending request, whole: the agent and its channel, the user who asked, the tool, the arguments as their
    // RFC 8785 string, its sha256, the call's conversation, when it was made and when it expires, and the tool's bound.
    expect(t.supervisor.readApproval(id)).toEqual({
      ok: true,
      request: {
        id,
        agent: 'greet-1',
        channel: 'main',
        user: 'user-1',
        module: 'fixture_tool',
        tool: 'lookup',
        arguments: '{"word":"dock"}',
        // sha256 of {"agent":"greet-1","arguments":{"word":"dock"},"conversation":"m2","module":"fixture_tool","tool":"lookup"}.
        sha256: '43aec99d312acf9ffa5584f04fa7fce8a47b1ef6d665411524c01172cc4f881c',
        conversation: 'm2',
        at: '2026-09-26T00:00:00.000Z',
        expiresAt: '2026-09-26T00:10:00.000Z',
        timeoutMs: 5_000,
      },
    });
    // The same sha256 the CLI computes from what it printed (requestSha256), from the literal fields.
    expect(
      requestSha256({
        agent: 'greet-1',
        conversation: 'm2',
        module: 'fixture_tool',
        tool: 'lookup',
        arguments: '{"word":"dock"}',
      }),
    ).toBe('43aec99d312acf9ffa5584f04fa7fce8a47b1ef6d665411524c01172cc4f881c');
    expect(t.supervisor.readApproval('0000000000000000')).toEqual({ ok: false, reason: 'unknown' });
    expect(t.container().requests()).toEqual([]);
    // The request logged once, at info: the agent, channel, module and tool, the approval's id and the sha256 above.
    expect(logged(t.logger, 'module.approval_requested')).toEqual([
      {
        level: 'info',
        event: 'module.approval_requested',
        fields: {
          agent: 'greet-1',
          channel: 'main',
          module: 'fixture_tool',
          tool: 'lookup',
          approval: id,
          sha256: '43aec99d312acf9ffa5584f04fa7fce8a47b1ef6d665411524c01172cc4f881c',
        },
      },
    ]);
    // R12 (a)'s notice, on the call's conversation, from asha: the arguments' sha256 by its first 12 hex, never the
    // arguments. The channel's ids count from m1: greet-1's greeting, the input (the conversation, m2), its delivery,
    // then the notice.
    expect(notices).toEqual([
      {
        id: 'm4',
        channel: 'main',
        from: HARNESS_HANDLE,
        to: null,
        kind: 'status',
        conversation: 'm2',
        user: 'user-1',
        text: `⚠ greet-1 asks to call fixture_tool/lookup (arguments sha256 43aec99d312a); see and approve with: asha --approve id=${id}`,
        at: '2026-09-26T00:00:00.000Z',
      },
    ]);
  });

  it('approval_required: once MAX_PENDING_APPROVALS are pending, one more is refused, nothing recorded or sent (R12 (a))', async () => {
    const t = await toolSetup(CONSEQUENTIAL);
    const ids: string[] = [];
    for (let i = 0; i < MAX_PENDING_APPROVALS; i += 1) {
      const response = await t.supervisor.moduleCall(
        t.token(),
        { tool: 'fixture_tool__lookup', arguments: { word: `w${String(i)}` } },
        t.parent,
      );
      expect(response).toEqual({
        status: 200,
        body: {
          ok: false,
          reason: 'approval_required',
          detail: expect.stringMatching(/^approval [0-9a-f]{16}$/) as string,
        },
      });
      if (response.status !== 200 || response.body.ok) throw new Error('expected a held approval');
      ids.push(response.body.detail.slice('approval '.length));
    }
    const notices = harnessNotices(t.main);
    const response = await t.supervisor.moduleCall(
      t.token(),
      { tool: 'fixture_tool__lookup', arguments: { word: 'one-too-many' } },
      t.parent,
    );
    expect(response).toEqual({
      status: 200,
      body: { ok: false, reason: 'approval_required', detail: 'too many pending approvals' },
    });
    // Said once, at error, whole: the call's fields, its reason, and that nothing was recorded.
    expect(logged(t.logger, 'module.failed')).toEqual([
      {
        level: 'error',
        event: 'module.failed',
        fields: {
          agent: 'greet-1',
          channel: 'main',
          module: 'fixture_tool',
          tool: 'lookup',
          reason: 'approval_required',
          error: new Error('too many pending approvals: the call was refused, nothing recorded'),
        },
      },
    ]);
    expect(t.container().requests()).toEqual([]);
    // Nothing recorded: the 64 requests are still the only ones pending, each still read back by its id.
    expect(t.modules.approvals.pendingCount).toBe(MAX_PENDING_APPROVALS);
    expect(new Set(ids).size).toBe(MAX_PENDING_APPROVALS);
    expect(ids.filter((id) => !t.supervisor.readApproval(id).ok)).toEqual([]);
    // R12 (a)'s refusal notice, on the call's conversation (m2), in the place of a request's: the 64 requests' notices
    // took m4 to m67.
    expect(notices).toEqual([
      {
        id: 'm68',
        channel: 'main',
        from: HARNESS_HANDLE,
        to: null,
        kind: 'status',
        conversation: 'm2',
        user: 'user-1',
        text: "⚠ greet-1's call to fixture_tool/lookup was refused: too many approvals are pending",
        at: '2026-09-26T00:00:00.000Z',
      },
    ]);
  });

  it('approve: an unknown id is refused, nothing performed', async () => {
    const t = await plainSetup();
    expect(t.supervisor.approve('0000000000000000')).toEqual({ ok: false, reason: 'unknown' });
  });

  it('approve: perform makes exactly the approved call once, and deliver posts its outcome (R12 (b)–(e))', async () => {
    const t = await toolSetup(CONSEQUENTIAL);
    const events = toolEvents(t.main);
    const response = await t.supervisor.moduleCall(
      t.token(),
      { tool: 'fixture_tool__lookup', arguments: { word: 'dock' } },
      t.parent,
    );
    if (response.status !== 200 || response.body.ok) throw new Error('expected a held approval');
    const id = response.body.detail.slice('approval '.length);
    const approved = t.supervisor.approve(id);
    if (!approved.ok) throw new Error('expected ok');
    const performing = approved.perform();
    await until(() => {
      expect(t.container().requests()).toHaveLength(1);
    });
    const request = present(t.container().requests()[0], "the module's request");
    t.container().respond({ id: request['id'], ok: true, result: 'a dock town' });
    const outcome = await performing;
    expect(outcome).toEqual({ ok: true, result: 'a dock town' });
    // The held request made no call, so told nothing; the approved call is told with no arguments: a consequential
    // call's stay off the channel (portal-agent-activity R4; R12 (a)).
    expect(events).toEqual(toolCall('fixture_tool', 'lookup', '', 'ok', present(events[0], 'the start').call));
    const delivered = approved.deliver(outcome);
    // R12 (d)'s message, whole: asha's, to the agent, in a conversation of its own, carrying the approval, the module
    // and tool, the arguments it approved and the call's outcome.
    // Its ids count on from the call's: the greeting (m1), the input (m2), its delivery (m3), the notice (m4).
    expect(delivered).toEqual({
      ok: true,
      channel: t.main,
      message: {
        id: 'm5',
        channel: 'main',
        conversation: 'm5',
        from: HARNESS_HANDLE,
        to: 'greet-1',
        user: 'user-1',
        kind: 'internal',
        text: `asha made the approved call fixture_tool/lookup (approval ${id}): ok`,
        approved: {
          approval: id,
          module: 'fixture_tool',
          tool: 'lookup',
          arguments: '{"word":"dock"}',
          outcome: { ok: true, result: 'a dock town' },
        },
        at: '2026-09-26T00:00:00.000Z',
      },
    });
    // Taken at once, before it was performed: a second approval of the same id finds it unknown.
    expect(t.supervisor.approve(id)).toEqual({ ok: false, reason: 'unknown' });
    // Exactly the approved call, once (R12 (c)): its tool and the request's arguments, under the harness's own
    // idempotency key (R13) — the module's only request, its outcome delivered and its id approved again.
    expect(JSON.parse(approved.request.arguments)).toEqual({ word: 'dock' });
    expect(t.container().requests()).toStrictEqual([
      {
        id: request['id'],
        tool: 'lookup',
        arguments: { word: 'dock' },
        idempotencyKey: expect.stringMatching(/^[0-9a-f]{32}$/) as string,
      },
    ]);
    // R35's module.approved, at info, whole: the request's fields and its sha256, as module.approval_requested says.
    expect(logged(t.logger, 'module.approved')).toEqual([
      {
        level: 'info',
        event: 'module.approved',
        fields: {
          agent: 'greet-1',
          channel: 'main',
          module: 'fixture_tool',
          tool: 'lookup',
          approval: id,
          sha256: '43aec99d312acf9ffa5584f04fa7fce8a47b1ef6d665411524c01172cc4f881c',
        },
      },
    ]);
  });

  it('perform: module_unavailable once the agent has left before the approved call is performed', async () => {
    const t = await toolSetup(CONSEQUENTIAL);
    const response = await t.supervisor.moduleCall(
      t.token(),
      { tool: 'fixture_tool__lookup', arguments: { word: 'dock' } },
      t.parent,
    );
    if (response.status !== 200 || response.body.ok) throw new Error('expected a held approval');
    const id = response.body.detail.slice('approval '.length);
    await t.supervisor.stopHandle('main', 'greet-1', 'gone before approve');
    const approved = t.supervisor.approve(id);
    if (!approved.ok) throw new Error('expected ok');
    expect(await approved.perform()).toEqual({ ok: false, reason: 'module_unavailable' });
    expect(t.container().requests()).toEqual([]);
  });

  it('deliver: unknown_handle once the agent has left before the outcome is given to it, logged module.approval_undelivered', async () => {
    const t = await toolSetup(CONSEQUENTIAL);
    const response = await t.supervisor.moduleCall(
      t.token(),
      { tool: 'fixture_tool__lookup', arguments: { word: 'dock' } },
      t.parent,
    );
    if (response.status !== 200 || response.body.ok) throw new Error('expected a held approval');
    const id = response.body.detail.slice('approval '.length);
    const approved = t.supervisor.approve(id);
    if (!approved.ok) throw new Error('expected ok');
    const performing = approved.perform();
    await until(() => {
      expect(t.container().requests()).toHaveLength(1);
    });
    const request = present(t.container().requests()[0], "the module's request");
    t.container().respond({ id: request['id'], ok: true, result: 'a dock town' });
    const outcome = await performing;
    // The approved call, made once, whole: its tool and arguments under the harness's idempotency key (R13).
    expect(t.container().requests()).toStrictEqual([
      {
        id: request['id'],
        tool: 'lookup',
        arguments: { word: 'dock' },
        idempotencyKey: expect.stringMatching(/^[0-9a-f]{32}$/) as string,
      },
    ]);
    await t.supervisor.stopHandle('main', 'greet-1', 'gone before delivery');
    const delivered = approved.deliver(outcome);
    expect(delivered).toEqual({
      ok: false,
      reason: 'unknown_handle',
      detail: `greet-1 could not be given the result of approval ${id} (it has left); the call's outcome: ok`,
    });
    expect(logged(t.logger, 'module.approval_undelivered')).toEqual([
      {
        level: 'warn',
        event: 'module.approval_undelivered',
        fields: {
          agent: 'greet-1',
          channel: 'main',
          module: 'fixture_tool',
          tool: 'lookup',
          approval: id,
          sha256: '43aec99d312acf9ffa5584f04fa7fce8a47b1ef6d665411524c01172cc4f881c',
          outcome: 'ok',
          reason: 'agent_gone',
        },
      },
    ]);
  });

  describe('enableModule (R18b, R36)', () => {
    const CAPPED = {
      cost: {
        model: 'metered',
        perCall: { unit: 'credit', units: 1, unitUsd: 0.01, url: 'https://x.example/p', read: '2026-10-01' },
        approved: { by: 'the owner', date: '2026-10-01', capUsd: 5 },
      },
    };

    it('ok: enables a metered module at caps within its approved capUsd, logged and reflected by spend()', async () => {
      const home = await mkdtemp(join(tmpdir(), 'asha-enable-'));
      const local = await installedModule(home, toolModuleManifest(CAPPED));
      const t = await setup(FIXTURE_RECIPE, { tools: [] }, { installed: new Map([['fixture_tool', local]]), home });
      const outcome = await t.supervisor.enableModule('fixture_tool', { conversation: 1, day: 5, month: 5 });
      expect(outcome).toEqual({ ok: true });
      expect(logged(t.logger, 'module.enabled')).toEqual([
        {
          level: 'info',
          event: 'module.enabled',
          fields: { module: 'fixture_tool', caps: { conversation: 1, day: 5, month: 5 } },
        },
      ]);
      expect(t.supervisor.spend()).toEqual([{ module: 'fixture_tool', day: 0, dayCap: 5, month: 0, monthCap: 5 }]);
    });

    it('not_installed: no such module', async () => {
      const t = await setup();
      const outcome = await t.supervisor.enableModule('nope', { conversation: 1, day: 1, month: 1 });
      expect(outcome).toEqual({ ok: false, reason: 'not_installed', detail: 'no such module is installed' });
      // A refusal leaves the meter as it was: nothing enabled, nothing logged.
      expect(t.modules.meter.status('nope')).toBeUndefined();
      expect(t.supervisor.spend()).toEqual([]);
      expect(logged(t.logger, 'module.enabled')).toEqual([]);
    });

    it('not_metered: a free module has nothing to enable', async () => {
      const home = await mkdtemp(join(tmpdir(), 'asha-enable-'));
      const local = await installedModule(home, toolModuleManifest());
      const t = await setup(FIXTURE_RECIPE, { tools: [] }, { installed: new Map([['fixture_tool', local]]), home });
      const outcome = await t.supervisor.enableModule('fixture_tool', { conversation: 1, day: 1, month: 1 });
      expect(outcome).toEqual({
        ok: false,
        reason: 'not_metered',
        detail: "module fixture_tool's cost model is free: there is nothing to enable",
      });
      expect(t.modules.meter.status('fixture_tool')).toBeUndefined();
      expect(t.supervisor.spend()).toEqual([]);
      expect(logged(t.logger, 'module.enabled')).toEqual([]);
    });

    it('over_cap: a cap above the approved capUsd is refused, naming it', async () => {
      const home = await mkdtemp(join(tmpdir(), 'asha-enable-'));
      const local = await installedModule(home, toolModuleManifest(CAPPED));
      const t = await setup(FIXTURE_RECIPE, { tools: [] }, { installed: new Map([['fixture_tool', local]]), home });
      const outcome = await t.supervisor.enableModule('fixture_tool', { conversation: 10, day: 5, month: 5 });
      expect(outcome).toEqual({
        ok: false,
        reason: 'over_cap',
        detail: "conversation=10 over module fixture_tool's approved cap of 5 USD",
      });
      // Not enabled at any cap: the over-cap request is not clamped to the approved one.
      expect(t.modules.meter.status('fixture_tool')).toBeUndefined();
      expect(t.supervisor.spend()).toEqual([]);
      expect(logged(t.logger, 'module.enabled')).toEqual([]);
    });
  });

  describe('metering a granted tool call (R18b, R36)', () => {
    async function meteredSetup(caps: Caps) {
      const home = await mkdtemp(join(tmpdir(), 'asha-metered-'));
      const manifest = toolModuleManifest({
        cost: {
          model: 'metered',
          perCall: { unit: 'credit', units: 1, unitUsd: 0.01, url: 'https://x.example/p', read: '2026-10-01' },
          approved: { by: 'the owner', date: '2026-10-01', capUsd: 5 },
        },
      });
      const local = await installedModule(home, manifest);
      const t = await setup(
        { ...FIXTURE_RECIPE, messageTimeoutMs: 5_000 + TURN_OVERHEAD_MS, modules: ['fixture_tool/lookup'] },
        { tools: [] },
        { installed: new Map([['fixture_tool', local]]), home },
      );
      const enabled = await t.supervisor.enableModule('fixture_tool', caps);
      let container: FakeAttached | undefined;
      t.runtime.onAttached = (c) => {
        if (c.spec.labels['asha.role'] !== 'egress-proxy') container = c;
      };
      t.connectOnStart();
      await t.supervisor.launchNew('greeter', t.main, t.quiet);
      return { ...t, enabled, container: () => present(container, 'the module container'), parent: t.delivered() };
    }

    it('capability_off: an optional metered module not enabled is offered with its words, answered by the daemon, never started (docs/plans/chat.md, "Capabilities")', async () => {
      const home = await mkdtemp(join(tmpdir(), 'asha-off-'));
      const manifest = toolModuleManifest({
        cost: {
          model: 'metered',
          perCall: { unit: 'credit', units: 1, unitUsd: 0.01, url: 'https://x.example/p', read: '2026-10-01' },
          approved: { by: 'the owner', date: '2026-10-01', capUsd: 5 },
        },
      });
      const local = await installedModule(home, manifest);
      const t = await setup(
        {
          ...FIXTURE_RECIPE,
          messageTimeoutMs: 5_000 + TURN_OVERHEAD_MS,
          modules: ['fixture_tool/lookup'],
          // Read by the recipe parser like any field; the fixture's type does not list it.
          ...({ optionalModules: ['fixture_tool'] } as object),
        },
        { tools: [] },
        { installed: new Map([['fixture_tool', local]]), home },
      );
      const started: string[] = [];
      t.runtime.onAttached = (c) => {
        if (c.spec.labels['asha.module'] !== undefined) started.push(c.spec.labels['asha.module']);
      };
      t.connectOnStart();
      await t.supervisor.launchNew('greeter', t.main, t.quiet);
      const response = await t.supervisor.moduleCall(
        t.token(),
        { tool: 'fixture_tool__lookup', arguments: { word: 'x' } },
        t.delivered(),
      );
      expect(response).toEqual({
        status: 200,
        body: {
          ok: false,
          reason: 'capability_off',
          detail:
            "This tool is disabled on this server: its provider is not set up. Tell the person it is disabled, and that the server's owner can turn it on from the application's page.",
        },
      });
      expect(started).toEqual([]);
      expect(t.supervisor.launchedWithout(t.main.name, 'fixture_tool')).toBe(true);
      expect(t.supervisor.spend()).toEqual([]);
    });

    it('budget_exceeded: reserved and refused before the module is ever called', async () => {
      const t = await meteredSetup({ conversation: 0, day: 5, month: 5 });
      const events = toolEvents(t.main);
      expect(t.enabled).toEqual({ ok: true });
      const response = await t.supervisor.moduleCall(
        t.token(),
        { tool: 'fixture_tool__lookup', arguments: { word: 'x' } },
        t.parent,
      );
      expect(response).toEqual({
        status: 200,
        body: { ok: false, reason: 'budget_exceeded', detail: 'the conversation cap of 0 USD would be passed' },
      });
      expect(t.container().requests()).toEqual([]);
      // The refusal is the call's end, told to the watchers (portal-agent-activity R3).
      expect(events).toEqual(
        toolCall('fixture_tool', 'lookup', 'word x', 'budget_exceeded', present(events[0], 'the start').call),
      );
      // The meter's refusal logged once, at warn: the cap passed, its limit, what was spent and the call's 0.01 USD.
      expect(logged(t.logger, 'budget.exceeded')).toEqual([
        {
          level: 'warn',
          event: 'budget.exceeded',
          fields: { module: 'fixture_tool', cap: 'conversation', limit: 0, spent: 0, reservation: 0.01 },
        },
      ]);
      // Nothing reserved: the day's and the month's spend stay 0.
      expect(t.supervisor.spend()).toEqual([{ module: 'fixture_tool', day: 0, dayCap: 5, month: 0, monthCap: 5 }]);
    });

    it('a metered call settles to the vendor-reported usage, spend() updated', async () => {
      const t = await meteredSetup({ conversation: 1, day: 5, month: 5 });
      const promise = t.supervisor.moduleCall(
        t.token(),
        { tool: 'fixture_tool__lookup', arguments: { word: 'x' } },
        t.parent,
      );
      await until(() => {
        expect(t.container().requests()).toHaveLength(1);
      });
      const request = present(t.container().requests()[0], "the module's request");
      t.container().respond({ id: request['id'], ok: true, result: 'x', usage: { units: 2 } });
      expect(await promise).toEqual({ status: 200, body: { ok: true, result: 'x' } });
      // The module's one request, whole: a metered call is no consequential one, so it carries no idempotency key.
      expect(t.container().requests()).toStrictEqual([{ id: request['id'], tool: 'lookup', arguments: { word: 'x' } }]);
      expect(t.supervisor.spend()).toEqual([
        { module: 'fixture_tool', day: 0.02, dayCap: 5, month: 0.02, monthCap: 5 },
      ]);
    });

    /** The module.failed lines logged so far, whole. */
    const failures = (t: { readonly logger: RecordingLogger }) =>
      t.logger.entries.filter((e) => e.event === 'module.failed');
    /** A metered call's module.failed line: an agent's call (R35). */
    const failedLine = (reason: string, message: string, extra: Record<string, unknown> = {}) => ({
      level: 'error',
      event: 'module.failed',
      fields: {
        agent: 'greet-1',
        channel: 'main',
        module: 'fixture_tool',
        tool: 'lookup',
        reason,
        ...extra,
        error: new Error(message),
      },
    });
    /** One call to fixture_tool/lookup, its request answered with `line(id)` on the module's stdout. */
    async function answered(
      t: Awaited<ReturnType<typeof meteredSetup>>,
      line: (id: string) => string,
    ): Promise<unknown> {
      const before = t.container().requests().length;
      const promise = t.supervisor.moduleCall(
        t.token(),
        { tool: 'fixture_tool__lookup', arguments: { word: 'x' } },
        t.parent,
      );
      await until(() => {
        expect(t.container().requests()).toHaveLength(before + 1);
      });
      const request = present(t.container().requests()[before], "the module's request");
      t.container().stdout(`${line(String(request['id']))}\n`);
      const answer = await promise;
      // This call's one request, whole, and no other sent after it.
      expect(t.container().requests().slice(before)).toStrictEqual([
        { id: request['id'], tool: 'lookup', arguments: { word: 'x' } },
      ]);
      return answer;
    }

    it('a metered call reporting no usage is charged its whole reservation, logged module.failed no_usage once', async () => {
      const t = await meteredSetup({ conversation: 1, day: 5, month: 5 });
      expect(await answered(t, (id) => JSON.stringify({ id, ok: true, result: 'x' }))).toEqual({
        status: 200,
        body: { ok: true, result: 'x' },
      });
      expect(t.supervisor.spend()).toEqual([
        { module: 'fixture_tool', day: 0.01, dayCap: 5, month: 0.01, monthCap: 5 },
      ]);
      expect(failures(t)).toEqual([
        failedLine('no_usage', 'the call reported no usage: charged its whole reservation'),
      ]);
    });

    it("a metered call reporting a usage that is not {units}, a finite number of at least 0, or one costing more than the meter holds, is charged its whole reservation, logged module.failed bad_usage once each (the provider fix's leftovers)", async () => {
      const t = await meteredSetup({ conversation: 1, day: 5, month: 5 });
      // 1e400 is what a module may write; JSON.parse makes it Infinity.
      for (const usage of ['{"units":1e400}', '{"units":-1}', '{"units":"2"}', 'null', '{"units":1e300}'])
        expect(
          await answered(t, (id) => `{"id":${JSON.stringify(id)},"ok":true,"result":"x","usage":${usage}}`),
        ).toEqual({
          status: 200,
          body: { ok: true, result: 'x' },
        });
      // Five reservations of 1 unit × $0.01, each kept whole.
      expect(t.supervisor.spend()).toEqual([
        { module: 'fixture_tool', day: 0.05, dayCap: 5, month: 0.05, monthCap: 5 },
      ]);
      const notUnits = failedLine(
        'bad_usage',
        'the call reported a usage that is not {units}, a finite number of at least 0: charged its whole reservation',
      );
      expect(failures(t)).toEqual([
        notUnits,
        notUnits,
        notUnits,
        notUnits,
        failedLine(
          'bad_usage',
          "the call's usage of 1e+300 units costs 1.0000000000000001e+298 USD, more than the meter holds (9007199.25474099 USD): charged its whole reservation",
        ),
      ]);
    });

    it("a metered call the module answers {ok: false} is charged its whole reservation and logged module.failed once, by the supervisor (the provider fix's leftovers)", async () => {
      const t = await meteredSetup({ conversation: 1, day: 5, month: 5 });
      // The supervisor's line names the call's duration: the file's fake clock stands still, so it is 0.
      expect(
        await answered(t, (id) =>
          JSON.stringify({ id, ok: false, reason: 'timeout', detail: 'the vendor took too long' }),
        ),
      ).toEqual({ status: 200, body: { ok: false, reason: 'timeout', detail: 'the vendor took too long' } });
      expect(t.supervisor.spend()).toEqual([
        { module: 'fixture_tool', day: 0.01, dayCap: 5, month: 0.01, monthCap: 5 },
      ]);
      expect(failures(t)).toEqual([failedLine('timeout', 'the vendor took too long', { durationMs: 0 })]);
    });

    it("a metered call ended by its container's exit is charged its whole reservation and logged module.failed once, by the host (the provider fix's leftovers)", async () => {
      const t = await meteredSetup({ conversation: 1, day: 5, month: 5 });
      const promise = t.supervisor.moduleCall(
        t.token(),
        { tool: 'fixture_tool__lookup', arguments: { word: 'x' } },
        t.parent,
      );
      await until(() => {
        expect(t.container().requests()).toHaveLength(1);
      });
      t.container().exit(1);
      expect(await promise).toEqual({
        status: 200,
        body: { ok: false, reason: 'module_unavailable', detail: 'its container exited with code 1' },
      });
      expect(t.container().requests()).toStrictEqual([
        {
          id: expect.stringMatching(/^[0-9a-f]{32}$/) as string,
          tool: 'lookup',
          arguments: { word: 'x' },
        },
      ]);
      expect(t.supervisor.spend()).toEqual([
        { module: 'fixture_tool', day: 0.01, dayCap: 5, month: 0.01, monthCap: 5 },
      ]);
      // The container's own failure, naming no agent; then the call's, the host's line naming the agent (the cleanup
      // review R2-DESIGN-007, R2-DOCS-014).
      expect(failures(t)).toEqual([
        {
          level: 'error',
          event: 'module.failed',
          fields: {
            module: 'fixture_tool',
            channel: 'main',
            container: t.container().spec.name,
            reason: 'module_unavailable',
            error: new Error('module fixture_tool on main: its container exited with code 1'),
          },
        },
        failedLine('module_unavailable', 'its container exited with code 1'),
      ]);
    });
  });

  describe("a hosted model's call through its provider (R18b, R19, R35)", () => {
    /** A greeter whose model is the metered fixture_provider's, enabled, its provider container captured. */
    async function hostedSetup() {
      const home = await mkdtemp(join(tmpdir(), 'asha-hosted-'));
      const provider = await installedModule(home, providerManifest());
      await storeSecrets(home, 'fixture_provider', ['VENDOR_KEY']);
      const t = await setup(
        { ...FIXTURE_RECIPE, model: 'fixture_provider/small' },
        { tools: [] },
        { installed: new Map([['fixture_provider', provider]]), home },
      );
      expect(await t.supervisor.enableModule('fixture_provider', { conversation: 1, day: 5, month: 5 })).toEqual({
        ok: true,
      });
      let container: FakeAttached | undefined;
      t.runtime.onAttached = (c) => {
        if (c.spec.labels['asha.role'] !== 'egress-proxy') container = c;
      };
      t.connectOnStart();
      await t.supervisor.launchNew('greeter', t.main, t.quiet);
      const parent = t.delivered();
      return { ...t, container: () => present(container, 'the provider container'), parent };
    }
    const CHAT = { messages: [{ role: 'user', content: 'hi' }], maxTokens: 8 };
    /** CHAT as the provider's chat tool is sent it: the vendor's model id, and the recipe's settings. */
    const PROVIDER_CHAT = {
      model: 'vendor.small-model-v1',
      messages: [{ role: 'user', content: 'hi' }],
      maxTokens: 8,
      settings: { temperature: 0 },
    };
    /** The chat's reservation kept whole: 32 bytes of messages and 8 tokens at $0.15 per million each. */
    const CHARGED = [{ module: 'fixture_provider', day: 0.000006, dayCap: 5, month: 0.000006, monthCap: 5 }];

    it('a chat carrying images is refused images_unsupported before the vendor: no request, nothing charged (3d-modeler R10)', async () => {
      const t = await hostedSetup();
      const response = await t.supervisor.chat(t.token(), { ...CHAT, images: ['/channel/a.png'] }, t.parent, OPEN);
      expect(response).toEqual({
        ok: false,
        reason: 'images_unsupported',
        detail:
          'the request carries 1 image(s), and provider model vendor.small-model-v1 pins no mmproj (docs/plans/archive/nonneural-3d-modeler.md R10)',
      });
      // Refused before the vendor: the provider's container sent nothing, and nothing reserved or charged.
      expect(t.container().requests()).toEqual([]);
      expect(t.supervisor.spend()).toEqual([{ module: 'fixture_provider', day: 0, dayCap: 5, month: 0, monthCap: 5 }]);
      // The refusal logged once, at error, whole: no output, so no counts, on the file's fake clock.
      expect(logged(t.logger, 'model.chat_failed')).toEqual([
        {
          level: 'error',
          event: 'model.chat_failed',
          fields: {
            handle: 'greet-1',
            channel: 'main',
            model: 'fixture_provider/small',
            ms: 0,
            ttfcMs: null,
            chunks: 0,
            promptTokens: null,
            completionTokens: null,
            cachedTokens: null,
            reason: 'images_unsupported',
            error: new Error(
              'images_unsupported: the request carries 1 image(s), and provider model vendor.small-model-v1 pins no mmproj (docs/plans/archive/nonneural-3d-modeler.md R10)',
            ),
          },
        },
      ]);
    });

    it('a chat carrying sound is refused audio_unsupported before the vendor: no request, nothing charged (film-crew R35)', async () => {
      const t = await hostedSetup();
      const response = await t.supervisor.chat(t.token(), { ...CHAT, audio: ['/channel/a.wav'] }, t.parent, OPEN);
      const detail =
        'the request carries 1 sound(s), and provider model vendor.small-model-v1 has no serve.audio (docs/plans/archive/film-crew.md R35)';
      expect(response).toEqual({ ok: false, reason: 'audio_unsupported', detail });
      expect(t.container().requests()).toEqual([]);
      expect(t.supervisor.spend()).toEqual([{ module: 'fixture_provider', day: 0, dayCap: 5, month: 0, monthCap: 5 }]);
      expect(logged(t.logger, 'model.chat_failed')).toEqual([
        {
          level: 'error',
          event: 'model.chat_failed',
          fields: {
            handle: 'greet-1',
            channel: 'main',
            model: 'fixture_provider/small',
            ms: 0,
            ttfcMs: null,
            chunks: 0,
            promptTokens: null,
            completionTokens: null,
            cachedTokens: null,
            reason: 'audio_unsupported',
            error: new Error(`audio_unsupported: ${detail}`),
          },
        },
      ]);
    });

    it('chatCall and chatBounds through a provider: the model named module/model, no finish reason (openai-compatible-endpoint R5, R12)', async () => {
      const t = await hostedSetup();
      expect(t.supervisor.chatBounds(t.token())).toEqual({
        model: 'fixture_provider/small',
        maxTokens: DEFAULT_MAX_TOKENS,
        // A hosted model's template is not asha's to read: taken as thinking (openai-compatible-endpoint R7).
        thinking: true,
      });
      const outputs: unknown[] = [];
      const chat = t.supervisor.chatCall(t.token(), CHAT, t.parent, OPEN, (delta, call) => outputs.push([delta, call]));
      await until(() => {
        expect(t.container().requests()).toHaveLength(1);
      });
      const request = present(t.container().requests()[0], "the provider's request");
      t.container().respond({ id: request['id'], delta: { part: 'text', text: 'hi' } });
      t.container().respond({
        id: request['id'],
        ok: true,
        result: { text: 'hi', toolCalls: [] },
        usage: { inputTokens: 3, outputTokens: 2 },
      });
      const done = await chat;
      // The span is recorded as it ends, with the call.
      const call = present(
        t.spans.find((r) => r.name === 'asha.chat'),
        "span named 'asha.chat'",
      ).spanId;
      expect(done).toEqual({
        response: { ok: true, text: 'hi', toolCalls: [] },
        call,
        stats: { ttfcMs: 0, chunks: 1, promptTokens: 3, completionTokens: 2, cachedTokens: null },
        finishReason: null,
      });
      // begin before the provider's call, then its one delta (openai-compatible-endpoint R20).
      expect(outputs).toEqual([
        [{ part: 'begin' }, call],
        [{ part: 'text', text: 'hi' }, call],
      ]);
    });

    it("logs a provider's own {ok: false} once, module.failed naming the agent, and charges its whole reservation", async () => {
      const t = await hostedSetup();
      const chat = t.supervisor.chat(t.token(), CHAT, t.parent, OPEN);
      await until(() => {
        expect(t.container().requests()).toHaveLength(1);
      });
      const request = present(t.container().requests()[0], "the provider's request");
      t.container().respond({
        id: request['id'],
        ok: false,
        reason: 'upstream_error',
        detail: 'the vendor answered 500',
      });
      expect(await chat).toEqual({ ok: false, reason: 'upstream_error', detail: 'the vendor answered 500' });
      // The provider's one request, whole (R19): its chat tool, the vendor's id for the recipe's model, the agent's
      // messages and bound, and the recipe's sampling settings.
      expect(t.container().requests()).toStrictEqual([{ id: request['id'], tool: 'chat', arguments: PROVIDER_CHAT }]);
      expect(t.supervisor.spend()).toEqual(CHARGED);
      expect(t.logger.entries.filter((e) => e.event === 'module.failed')).toEqual([
        {
          level: 'error',
          event: 'module.failed',
          fields: {
            agent: 'greet-1',
            channel: 'main',
            module: 'fixture_provider',
            tool: 'chat',
            reason: 'upstream_error',
            error: new Error('the vendor answered 500'),
          },
        },
      ]);
    });

    it('logs a chat its container ended once, by the host, never a second module.failed from the provider path; its reservation charged whole', async () => {
      const t = await hostedSetup();
      const chat = t.supervisor.chat(t.token(), CHAT, t.parent, OPEN);
      await until(() => {
        expect(t.container().requests()).toHaveLength(1);
      });
      t.container().exit(1);
      expect(await chat).toEqual({ ok: false, reason: 'unavailable', detail: 'its container exited with code 1' });
      expect(t.container().requests()).toStrictEqual([
        { id: expect.stringMatching(/^[0-9a-f]{32}$/) as string, tool: 'chat', arguments: PROVIDER_CHAT },
      ]);
      expect(t.supervisor.spend()).toEqual(CHARGED);
      // The container's own failure, naming no agent; then the chat's, the host's line naming the agent (the cleanup
      // review R2-DESIGN-007, R2-DOCS-014).
      expect(t.logger.entries.filter((e) => e.event === 'module.failed')).toEqual([
        {
          level: 'error',
          event: 'module.failed',
          fields: {
            module: 'fixture_provider',
            channel: 'main',
            container: t.container().spec.name,
            reason: 'module_unavailable',
            error: new Error('module fixture_provider on main: its container exited with code 1'),
          },
        },
        {
          level: 'error',
          event: 'module.failed',
          fields: {
            agent: 'greet-1',
            channel: 'main',
            module: 'fixture_provider',
            tool: 'chat',
            reason: 'module_unavailable',
            error: new Error('its container exited with code 1'),
          },
        },
      ]);
    });
  });

  describe("approvedSettled: the stop's bounded wait for approved calls in flight (R12 (e))", () => {
    it('nothing pending: resolves at once, nothing logged', async () => {
      const t = await plainSetup();
      await t.supervisor.approvedSettled(10);
      expect(t.logger.entries.filter((e) => e.event === 'module.audit_unsettled')).toEqual([]);
    });

    it('a call still in flight past the bound is logged module.audit_unsettled, once', async () => {
      const t = await toolSetup(CONSEQUENTIAL);
      const response = await t.supervisor.moduleCall(
        t.token(),
        { tool: 'fixture_tool__lookup', arguments: { word: 'dock' } },
        t.parent,
      );
      if (response.status !== 200 || response.body.ok) throw new Error('expected a held approval');
      const id = response.body.detail.slice('approval '.length);
      const approved = t.supervisor.approve(id);
      if (!approved.ok) throw new Error('expected ok');
      const performing = approved.perform();
      await until(() => {
        expect(t.container().requests()).toHaveLength(1);
      });
      const unsettled = () => t.logger.entries.filter((e) => e.event === 'module.audit_unsettled');
      let waited = false;
      const waiting = t.supervisor.approvedSettled(10).then(() => (waited = true));
      // The bound is the fake clock's: 1 ms short of it, the wait goes on and nothing is logged.
      await vi.advanceTimersByTimeAsync(9);
      expect([waited, unsettled()]).toEqual([false, []]);
      await vi.advanceTimersByTimeAsync(1);
      await waiting;
      const line = {
        level: 'error',
        event: 'module.audit_unsettled',
        fields: {
          calls: 1,
          error: new Error('1 approved call(s) had not ended 10 ms after the reclaim: their outcome is not audited'),
        },
      };
      expect(unsettled()).toEqual([line]);
      // Cleaned up so nothing is left in flight once the test ends; the call ending later logs no second line.
      const request = present(t.container().requests()[0], "the module's request");
      t.container().respond({ id: request['id'], ok: true, result: 'a dock town' });
      expect(await performing).toEqual({ ok: true, result: 'a dock town' });
      await new Promise((resolve) => setImmediate(resolve));
      expect(unsettled()).toEqual([line]);
      // The approved call, made once, whole: its tool and arguments under the harness's idempotency key (R13).
      expect(t.container().requests()).toStrictEqual([
        {
          id: request['id'],
          tool: 'lookup',
          arguments: { word: 'dock' },
          idempotencyKey: expect.stringMatching(/^[0-9a-f]{32}$/) as string,
        },
      ]);
    });
  });
});

describe('a chat streams its output to the conversation and the channel (model-streaming R3, R4, R8; A3, A6)', () => {
  const CHAT = { messages: [{ role: 'user', content: 'hi' }], maxTokens: 8 };
  /** A distinctive string no log record may carry (R8). */
  const SECRET = 'zebra-quartz-7731';

  /** An agent online on main, the model streaming `script`, and every event its conversation's and the channel's watchers get. */
  async function streaming(script: Parameters<typeof sseResponse>[0]) {
    const t = await setup();
    t.connectOnStart();
    await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    const modelFetch = llamaServer(() => sseResponse(script));
    (t.supervisor as unknown as { props: { fetch: typeof fetch } }).props.fetch = modelFetch.fetch;
    const input = t.main.postToConversation({ from: 'user-1', kind: 'input', text: 'hi' });
    const conversation: unknown[] = [];
    const channel: unknown[] = [];
    t.main.watch(input.conversation, (e) => conversation.push(e));
    t.main.watchAll((e) => channel.push(e));
    const parent = { traceId: traceIdFor(input.conversation), spanId: 'c'.repeat(16) };
    return { t, modelFetch, input, parent, conversation, channel };
  }

  it('publishes each piece as model_delta, seq from 0 and the asha.chat span id as call, then one model_done ok, to both', async () => {
    const s = await streaming({
      reasoning: ['Hm'],
      toolCalls: [{ id: 'c1', name: 'reply', fragments: ['{"text":', `"${SECRET}"}`] }],
    });
    const response = await s.t.supervisor.chat(s.t.token(), CHAT, s.parent, OPEN);
    expect(response).toEqual({
      ok: true,
      text: '',
      toolCalls: [{ id: 'c1', name: 'reply', arguments: { text: SECRET } }],
    });
    const call = present(
      s.t.spans.find((r) => r.name === 'asha.chat'),
      "span named 'asha.chat'",
    ).spanId;
    const base = { type: 'model_delta', handle: 'greet-1', conversation: s.input.conversation, call };
    const expected = [
      { ...base, seq: 0, part: 'thinking', text: 'Hm' },
      { ...base, seq: 1, part: 'tool_args', index: 0, name: 'reply', text: '{"text":' },
      { ...base, seq: 2, part: 'tool_args', index: 0, name: 'reply', text: `"${SECRET}"}` },
      // image-generation R45: the call's end names the agent's chat model, as its start does.
      {
        type: 'model_done',
        handle: 'greet-1',
        conversation: s.input.conversation,
        call,
        outcome: 'ok',
        model: 'tiny-model',
      },
    ];
    expect(s.conversation).toEqual(expected);
    // The channel's watchers hear the call begun first (applications R125); the conversation's stream does not.
    expect(s.channel).toEqual([
      { type: 'model_start', handle: 'greet-1', conversation: s.input.conversation, call, model: 'tiny-model' },
      ...expected,
    ]);
    await storeSettled();
    // The one chat, whole, then the recipe's prompt store: nothing else reached the model server.
    expect(s.modelFetch.requests.map((r) => r.url)).toEqual([MODEL_CHAT_URL, MODEL_TOKENIZE_URL, MODEL_STORE_URL]);
    expect(s.modelFetch.bodies()).toEqual([HI_CHAT_BODY, ...STORE_BODIES]);
    // R8: no log record carries the model's output.
    expect(JSON.stringify(s.t.logger.entries)).not.toContain(SECRET);
    // The call's one model.chat line, whole: the opening, one reasoning and two argument chunks, the finish and the
    // usage chunk; the fake's default usage (STREAM_USAGE); 0 ms and first chunk on the fake clock; the call's tool.
    expect(logged(s.t.logger, 'model.chat')).toEqual([
      {
        level: 'info',
        event: 'model.chat',
        fields: {
          handle: 'greet-1',
          channel: 'main',
          model: 'tiny-model',
          ms: 0,
          ttfcMs: 0,
          chunks: 6,
          promptTokens: 42,
          completionTokens: 7,
          cachedTokens: 40,
          images: 0,
          audio: 0,
          toolCalls: ['reply'],
        },
      },
    ]);
  });

  it("chatCall (openai-compatible-endpoint R2, R12): /model/chat's call, with its span id, its figures, llama-server's finish reason; each delta to onOutput after the channel's watchers", async () => {
    const s = await streaming({ content: ['Hel', 'lo'], finishReason: 'stop' });
    const order: string[] = [];
    s.t.main.watchAll(() => order.push('channel'));
    const outputs: unknown[] = [];
    const done = await s.t.supervisor.chatCall(
      s.t.token(),
      CHAT,
      s.parent,
      OPEN,
      (delta, call) => {
        order.push('output');
        outputs.push([delta, call]);
      },
      2,
    );
    const call = present(
      s.t.spans.find((r) => r.name === 'asha.chat'),
      "span named 'asha.chat'",
    ).spanId;
    expect(done).toEqual({
      response: { ok: true, text: 'Hello', toolCalls: [] },
      call,
      // The opening, two content, the finish and the usage chunk; the fake's default usage.
      stats: { ttfcMs: 0, chunks: 5, promptTokens: 42, completionTokens: 7, cachedTokens: 40 },
      finishReason: 'stop',
    });
    expect(outputs).toEqual([
      [{ part: 'begin' }, call],
      [{ part: 'text', text: 'Hel' }, call],
      [{ part: 'text', text: 'lo' }, call],
    ]);
    // begin first (R20), then the call begun to the channel (applications R125); each delta is published first, then
    // handed on; model_done last, to the channel alone.
    expect(order).toEqual(['output', 'channel', 'channel', 'output', 'channel', 'output', 'channel']);
    await storeSettled();
    // The route's count of dropped reasoning_content rides on the call's line (openai-compatible-endpoint R7).
    expect(logged(s.t.logger, 'model.chat').map((e) => [e.fields['model'], e.fields['reasoningDropped']])).toEqual([
      ['tiny-model', 2],
    ]);
  });

  it('chatCall, progress signal (openai-compatible-endpoint R20, A9): begin once its checks pass, then each progress chunk in order with the deltas, to onOutput alone', async () => {
    const s = await streaming({ progress: 2, reasoning: ['Hm'], content: ['Hi'] });
    const outputs: unknown[] = [];
    const done = await s.t.supervisor.chatCall(s.t.token(), CHAT, s.parent, OPEN, (output, call) => {
      outputs.push([output, call]);
    });
    const call = present(
      s.t.spans.find((r) => r.name === 'asha.chat'),
      "span named 'asha.chat'",
    ).spanId;
    expect(done.response).toEqual({ ok: true, text: 'Hi', toolCalls: [] });
    expect(outputs).toEqual([
      [{ part: 'begin' }, call],
      [{ part: 'progress' }, call],
      [{ part: 'progress' }, call],
      [{ part: 'thinking', text: 'Hm' }, call],
      [{ part: 'text', text: 'Hi' }, call],
    ]);
    // The channel's watchers hear the call begun (applications R125) and the output: no begin, no progress.
    const base = { type: 'model_delta', handle: 'greet-1', conversation: s.input.conversation, call };
    expect(s.channel).toEqual([
      { type: 'model_start', handle: 'greet-1', conversation: s.input.conversation, call, model: 'tiny-model' },
      { ...base, seq: 0, part: 'thinking', text: 'Hm' },
      { ...base, seq: 1, part: 'text', text: 'Hi' },
      {
        type: 'model_done',
        handle: 'greet-1',
        conversation: s.input.conversation,
        call,
        outcome: 'ok',
        model: 'tiny-model',
      },
    ]);
    await storeSettled();
  });

  it('chatCall, progress signal (R18, R20): a call refused by its checks never begins', async () => {
    const s = await streaming({ content: ['Hi'] });
    const outputs: unknown[] = [];
    await expect(
      s.t.supervisor.chatCall(s.t.token(), { messages: [] }, s.parent, OPEN, (output) => outputs.push(output)),
    ).rejects.toThrow();
    expect(outputs).toEqual([]);
    expect(s.modelFetch.bodies()).toEqual([]);
  });

  it("chatCall: llama-server's own finish reason (length), and none on a failed answer (R12)", async () => {
    const cut = await streaming({ content: ['Hel'], finishReason: 'length' });
    expect(await cut.t.supervisor.chatCall(cut.t.token(), CHAT, cut.parent, OPEN)).toEqual({
      response: { ok: true, text: 'Hel', toolCalls: [] },
      call: present(
        cut.t.spans.find((r) => r.name === 'asha.chat'),
        "span named 'asha.chat'",
      ).spanId,
      stats: { ttfcMs: 0, chunks: 4, promptTokens: 42, completionTokens: 7, cachedTokens: 40 },
      finishReason: 'length',
    });
    await storeSettled();
    const failed = await streaming({ content: ['Hel'], usage: null });
    const done = await failed.t.supervisor.chatCall(failed.t.token(), CHAT, failed.parent, OPEN);
    // The failure whole: its reason, the stream's figures as far as it got (no usage), and no finish reason.
    expect(done).toEqual({
      response: { ok: false, reason: 'bad_response', detail: 'the stream has no usage chunk' },
      call: present(
        failed.t.spans.find((r) => r.name === 'asha.chat'),
        "span named 'asha.chat'",
      ).spanId,
      stats: { ttfcMs: 0, chunks: 3, promptTokens: null, completionTokens: null, cachedTokens: null },
      finishReason: null,
    });
  });

  it("chatBounds (R5, R6, R7): the agent's model as model.chat names it, its recipe's bound, the default when it names none, and its thinking from the merged chat settings; online only", async () => {
    const s = await streaming({ content: ['x'] });
    expect(s.t.supervisor.chatBounds(s.t.token())).toEqual({
      model: 'tiny-model',
      maxTokens: DEFAULT_MAX_TOKENS,
      thinking: false,
    });
    const bounded = await setup({ ...FIXTURE_RECIPE, maxTokens: 16 });
    bounded.connectOnStart();
    await bounded.supervisor.ensureOnline('greeter', bounded.main, bounded.sink);
    expect(bounded.supervisor.chatBounds(bounded.token())).toEqual({
      model: 'tiny-model',
      maxTokens: 16,
      thinking: false,
    });
    // The recipe's chat settings win over the entry's enable_thinking false, as the gateway merges them.
    const thinking = await setup({
      ...FIXTURE_RECIPE,
      chat: { temperature: 0, chat_template_kwargs: { enable_thinking: true } } as (typeof FIXTURE_RECIPE)['chat'],
    });
    thinking.connectOnStart();
    await thinking.supervisor.ensureOnline('greeter', thinking.main, thinking.sink);
    expect(thinking.supervisor.chatBounds(thinking.token())).toEqual({
      model: 'tiny-model',
      maxTokens: DEFAULT_MAX_TOKENS,
      thinking: true,
    });
    await thinking.supervisor.stopAll('test done');
    expect(() => s.t.supervisor.chatBounds('f'.repeat(64))).toThrow(
      new AgentRequestInvalid('token is not a running agent'),
    );
    // Online only: a container that connects and never announces is refused as a chat is.
    const quiet = await setup();
    quiet.runtime.onStart = (spec) => {
      queueMicrotask(() => {
        quiet.supervisor.connect(present(spec.env['ASHA_AGENT_TOKEN'], 'its token'), 'greet', () => undefined);
      });
    };
    const launching = quiet.supervisor.launchNew('greeter', quiet.main, quiet.quiet).catch((error: unknown) => error);
    await until(() => {
      expect(quiet.main.isMember('greet-1')).toBe(true);
    });
    expect(() => quiet.supervisor.chatBounds(quiet.token())).toThrow(
      new AgentRequestInvalid('announce yourself with a status message first'),
    );
    await quiet.supervisor.stopAll('test done');
    await launching;
  });

  it('serves and streams a call in a conversation delivered earlier, after its delivery is acked (the memory extraction)', async () => {
    const s = await streaming({ content: ['noted'] });
    const [delivery] = s.t.inbox;
    s.t.supervisor.ack(s.t.token(), present(delivery, 's.t.inbox[0]').deliveryId);
    const response = await s.t.supervisor.chat(s.t.token(), CHAT, s.parent, OPEN);
    await storeSettled();
    expect(response).toEqual({ ok: true, text: 'noted', toolCalls: [] });
    expect(s.modelFetch.requests.map((r) => r.url)).toEqual([MODEL_CHAT_URL, MODEL_TOKENIZE_URL, MODEL_STORE_URL]);
    expect(s.modelFetch.bodies()).toEqual([HI_CHAT_BODY, ...STORE_BODIES]);
    // The ack left nobody working, so the harness answered the user first; then the extraction's output streams,
    // whole, under the asha.chat span's id — the tracer's third, after the conversation's and its delivery's.
    const conversation = s.input.conversation;
    const answer = {
      type: 'message',
      message: {
        id: 'm4',
        channel: 'main',
        conversation,
        from: HARNESS_HANDLE,
        to: 'user-1',
        user: 'user-1',
        kind: 'output',
        text: 'No agent could answer this:\n- greet-1 received it but said nothing',
        at: '2026-09-26T00:00:00.000Z',
      },
    };
    const call = '0000000000000003';
    const streamed = [
      { type: 'model_delta', handle: 'greet-1', conversation, call, seq: 0, part: 'text', text: 'noted' },
      { type: 'model_done', handle: 'greet-1', conversation, call, outcome: 'ok', model: 'tiny-model' },
    ];
    // The channel's watchers hear the call begun first (applications R125); the conversation's do not.
    expect(s.channel).toEqual([
      answer,
      { type: 'model_start', handle: 'greet-1', conversation, call, model: 'tiny-model' },
      ...streamed,
    ]);
    // The conversation's own watchers see the answer with who is still working on it — nobody — and that status.
    expect(s.conversation).toEqual([
      { ...answer, working: [] },
      { type: 'status', conversation, working: [] },
      ...streamed,
    ]);
  });

  it("publishes nothing for a call refused before the model: a foreign trace, or a tool outside the agent's own", async () => {
    const s = await streaming({ content: ['x'] });
    const foreign = { traceId: traceIdFor('not-delivered'), spanId: 'c'.repeat(16) };
    await expect(s.t.supervisor.chat(s.t.token(), CHAT, foreign, OPEN)).rejects.toThrow(
      new AgentRequestInvalid(
        `traceparent names trace ${foreign.traceId}, which is no conversation delivered to greet-1`,
      ),
    );
    const outside = {
      ...CHAT,
      tools: [{ type: 'function', function: { name: 'write_file', description: 'x', parameters: { type: 'object' } } }],
    };
    await expect(s.t.supervisor.chat(s.t.token(), outside, s.parent, OPEN)).rejects.toThrow(
      new AgentRequestInvalid(
        'tools "write_file" are not among greet-1\'s channel, selected, granted and answer tools',
      ),
    );
    expect(s.conversation).toEqual([]);
    expect(s.channel).toEqual([]);
    // Refused before the model: no request reached it.
    expect(s.modelFetch.requests).toEqual([]);
  });

  it('publishes model_done with the failure reason after the deltas of a failed call, and logs the stream figures it reached', async () => {
    const s = await streaming({ content: [SECRET], usage: null });
    const response = await s.t.supervisor.chat(s.t.token(), CHAT, s.parent, OPEN);
    await storeSettled();
    expect(response).toEqual({ ok: false, reason: 'bad_response', detail: 'the stream has no usage chunk' });
    // The one chat, and no prompt store after a failed call (D44).
    expect(s.modelFetch.requests.map((r) => r.url)).toEqual([MODEL_CHAT_URL]);
    expect(s.modelFetch.bodies()).toEqual([HI_CHAT_BODY]);
    // The delta the stream reached, then model_done with the failure's reason, whole, under the asha.chat span's id.
    const call = present(
      s.t.spans.find((r) => r.name === 'asha.chat'),
      "span named 'asha.chat'",
    ).spanId;
    const conversation = s.input.conversation;
    expect(s.channel).toEqual([
      { type: 'model_start', handle: 'greet-1', conversation, call, model: 'tiny-model' },
      { type: 'model_delta', handle: 'greet-1', conversation, call, seq: 0, part: 'text', text: SECRET },
      { type: 'model_done', handle: 'greet-1', conversation, call, outcome: 'bad_response', model: 'tiny-model' },
    ]);
    // The failure whole: the stream's figures as far as it got — the opening, one content and the finish, and no usage —
    // its duration and first chunk 0 on the file's fake clock, its reason and the failure itself.
    expect(logged(s.t.logger, 'model.chat_failed')).toEqual([
      {
        level: 'error',
        event: 'model.chat_failed',
        fields: {
          handle: 'greet-1',
          channel: 'main',
          model: 'tiny-model',
          ms: 0,
          ttfcMs: 0,
          chunks: 3,
          promptTokens: null,
          completionTokens: null,
          cachedTokens: null,
          reason: 'bad_response',
          error: new Error('bad_response: the stream has no usage chunk'),
        },
      },
    ]);
    expect(JSON.stringify(s.t.logger.entries)).not.toContain(SECRET);
  });

  it('logs model.chat_failed with null figures for a call whose agent hung up before any chunk, and publishes model_done timeout', async () => {
    const s = await streaming({ content: ['x'] });
    const hanging = new FakeFetch((_url, init) => hangUntilAborted(init));
    (s.t.supervisor as unknown as { props: { fetch: typeof fetch } }).props.fetch = hanging.fetch;
    const closed = new AbortController();
    const pending = s.t.supervisor.chat(s.t.token(), CHAT, s.parent, closed.signal);
    closed.abort();
    expect(await pending).toEqual({
      ok: false,
      reason: 'timeout',
      detail: "the agent's request closed before the answer",
    });
    await storeSettled();
    // The one chat, aborted with the agent's request; no prompt store after it.
    expect(hanging.requests.map((r) => r.url)).toEqual([MODEL_CHAT_URL]);
    expect(hanging.bodies()).toEqual([HI_CHAT_BODY]);
    expect(s.modelFetch.requests).toEqual([]);
    expect(s.t.logger.events('error')).toEqual(['model.chat_failed']);
    expect(logged(s.t.logger, 'model.chat_failed')).toEqual([
      {
        level: 'error',
        event: 'model.chat_failed',
        fields: {
          handle: 'greet-1',
          channel: 'main',
          model: 'tiny-model',
          ms: 0,
          ttfcMs: null,
          chunks: 0,
          promptTokens: null,
          completionTokens: null,
          cachedTokens: null,
          reason: 'timeout',
          error: new Error("timeout: the agent's request closed before the answer"),
        },
      },
    ]);
    // The call begun, no delta, and the one model_done, whole: timeout, under the asha.chat span's id.
    const call = present(
      s.t.spans.find((r) => r.name === 'asha.chat'),
      "span named 'asha.chat'",
    ).spanId;
    expect(s.channel).toEqual([
      { type: 'model_start', handle: 'greet-1', conversation: s.input.conversation, call, model: 'tiny-model' },
      {
        type: 'model_done',
        handle: 'greet-1',
        conversation: s.input.conversation,
        call,
        outcome: 'timeout',
        model: 'tiny-model',
      },
    ]);
  });

  it('logs a call whose request closed while the daemon stops its agent as abandoned, before the exit is seen (amendment 2)', async () => {
    const s = await streaming({ content: ['x'] });
    const hanging = new FakeFetch((_url, init) => hangUntilAborted(init));
    (s.t.supervisor as unknown as { props: { fetch: typeof fetch } }).props.fetch = hanging.fetch;
    // The container is told to stop and has not exited yet.
    s.t.runtime.onStop = () => new Promise<void>(() => undefined);
    const closed = new AbortController();
    const pending = s.t.supervisor.chat(s.t.token(), CHAT, s.parent, closed.signal);
    void s.t.supervisor.stopHandle('main', 'greet-1', 'test stop');
    closed.abort();
    expect(await pending).toEqual({ ok: false, reason: 'timeout', detail: REQUEST_CLOSED });
    await storeSettled();
    expect(hanging.requests.map((r) => r.url)).toEqual([MODEL_CHAT_URL]);
    expect(hanging.bodies()).toEqual([HI_CHAT_BODY]);
    expect(s.modelFetch.requests).toEqual([]);
    expect(s.t.logger.events('error')).toEqual([]);
    // Abandoned, once, at warn, whole: the call's fields, no stream figures, and why.
    expect(logged(s.t.logger, 'model.call_abandoned')).toEqual([
      {
        level: 'warn',
        event: 'model.call_abandoned',
        fields: {
          handle: 'greet-1',
          channel: 'main',
          model: 'tiny-model',
          ms: 0,
          ttfcMs: null,
          chunks: 0,
          promptTokens: null,
          completionTokens: null,
          cachedTokens: null,
          call: 'chat',
          detail: REQUEST_CLOSED,
        },
      },
    ]);
  });
});

describe('the channel file space of a launch (docs/plans/archive/agent-files.md R4, R10; A3)', () => {
  it("is created before the channel's first agent starts, from that agent's exact image tag, and mounted on every agent of the channel and on no other", async () => {
    const t = await setup();
    t.connectOnStart();
    await t.supervisor.launchNew('greeter', t.main, t.quiet);
    await t.supervisor.launchNew('greeter', t.main, t.quiet);
    await t.supervisor.launchNew('greeter', t.channels.get('other'), t.quiet);
    const start = (i: number) => present(t.runtime.starts[i], `t.runtime.starts[${String(i)}]`);
    const [start0, start1, start2] = [start(0), start(1), start(2)];
    const volume = 'asha-abcd1234-0123abcd-main';
    const other = 'asha-abcd1234-0123abcd-other';
    // The space's steps come before the first start, and only once for the channel: its volume, then its holder from
    // the image tag that channel's first agent runs, then the agents' starts.
    expect(t.runtime.calls.filter((c) => /^(createVolume|createHolder|start) /.test(c))).toEqual([
      `createVolume ${volume}`,
      `createHolder ${volume}-files ${start0.image} ${volume}`,
      `start ${start0.name}`,
      `start ${start1.name}`,
      `createVolume ${other}`,
      `createHolder ${other}-files ${start2.image} ${other}`,
      `start ${start2.name}`,
    ]);
    expect(t.runtime.starts.map((s) => s.channelVolume)).toEqual([volume, volume, other]);
    expect(t.logger.entries.filter((e) => e.event === 'files.space_created').map((e) => e.fields)).toEqual([
      { channel: 'main', volume },
      { channel: 'other', volume: 'asha-abcd1234-0123abcd-other' },
    ]);
  });

  it('a space that cannot be created fails the launch loudly, naming the space, and starts no container', async () => {
    const t = await setup();
    const cause = new Error('docker volume create failed:\ndisk full');
    t.runtime.failSpace.volumeCreate = cause;
    const error = await t.supervisor.launchNew('greeter', t.main, t.quiet).catch((e: unknown) => e);
    // Whole: its class, the channel and step it names, its message, and the runtime's failure as its cause.
    expect(error).toBeInstanceOf(FileSpaceUnavailable);
    expect([(error as FileSpaceUnavailable).channel, (error as FileSpaceUnavailable).step]).toEqual(['main', 'volume']);
    expect((error as Error).message).toBe(
      'the file space of channel main could not be created (volume): docker volume create failed:\ndisk full',
    );
    expect((error as Error).cause).toBe(cause);
    expect(classify(error)).toBe('container_runtime');
    expect(t.runtime.starts).toEqual([]);
  });
});

describe('AgentSupervisor.prepareSpace (agent-files R3a, R7)', () => {
  // The owner, 2026-12-11: "Uploading files ... should NOT require that any team is running." (applications R81a): the
  // daemon keeps a person's file itself, so the route that is asked before it makes no space.
  it.each([
    ['nobody on the channel', undefined],
    ['a recipe whose agent the message launches', 'greeter'],
  ] as const)(
    'with no space, and %s: nothing held, the default bounds, and nothing made, built or started',
    async (_name, recipe) => {
      const t = await setup();
      expect(await t.supervisor.prepareSpace(t.main, recipe, t.quiet)).toEqual({
        bytes: 0,
        entries: 0,
        cloudAgents: [],
        bounds: { bytes: 256_000_000, entries: 1_000, fileBytes: 25_000_000, returnMs: 20_000 },
      });
      expect([t.runtime.calls, t.runtime.images, t.store.ensured, t.files.exists('main')]).toEqual([[], [], [], false]);
    },
  );

  it("answers nothing held for a space a team's start or stop holds past the lock's wait, or that goes meanwhile; any other failure is thrown", async () => {
    const t = await setup();
    t.connectOnStart();
    await t.supervisor.ensureOnline('greeter', t.main, t.quiet);
    const usage = vi.spyOn(t.files, 'usage');
    const held = async () => {
      const { bytes, entries } = await t.supervisor.prepareSpace(t.main, undefined, t.quiet);
      return [bytes, entries];
    };
    usage.mockRejectedValueOnce(new SpaceBusy('main', 60_000));
    expect(await held()).toEqual([0, 0]);
    const broken = new Error('docker went away');
    usage.mockRejectedValueOnce(broken);
    await expect(held()).rejects.toBe(broken);
    usage.mockRejectedValueOnce(broken);
    vi.spyOn(t.files, 'exists').mockReturnValueOnce(true).mockReturnValueOnce(false);
    expect(await held()).toEqual([0, 0]);
  });

  it('with an agent online and a space: measured only, no phase', async () => {
    const t = await setup();
    t.connectOnStart();
    await t.supervisor.launchNew('greeter', t.main, t.quiet);
    present(t.runtime.volumes.get('asha-abcd1234-0123abcd-main'), "volume 'asha-abcd1234-0123abcd-main'").entries.set(
      'notes.txt',
      { type: 'file', content: Buffer.from('12345'), owner: '1000:1000', mode: 0o644 },
    );
    t.runtime.calls.length = 0;
    const phases: unknown[] = [];
    expect(await t.supervisor.prepareSpace(t.main, undefined, { phase: (p, d) => phases.push([p, d]) })).toEqual({
      bytes: 5,
      entries: 1,
      cloudAgents: [],
      bounds: { bytes: 256_000_000, entries: 1_000, fileBytes: 25_000_000, returnMs: 20_000 },
    });
    expect(phases).toEqual([]);
    expect(t.runtime.calls).toEqual(['listSpace asha-abcd1234-0123abcd-main "" 10000']);
  });

  it('a cloud-granted launch onto a space holding a file is launched and announced with exposesFiles; onto an empty one without; and prepareSpace names it among cloudAgents (R7; completion review, finding 5)', async () => {
    // A cloud module granted (extension-modules R25): a module that lists a host, its secret set.
    const home = await mkdtemp(join(tmpdir(), 'asha-cloud-'));
    const search = await installedModule(home, cloudToolManifest());
    await storeSecrets(home, 'fixture_search', ['SEARCH_KEY']);
    const t = await setup(
      { ...FIXTURE_RECIPE, messageTimeoutMs: 5_000 + TURN_OVERHEAD_MS, modules: ['fixture_search/search'] },
      { tools: [] },
      { installed: new Map([['fixture_search', search]]), home },
    );
    t.connectOnStart();
    const announced: unknown[] = [];
    const sink = {
      phase: () => undefined,
      announced: (_m: unknown, _r: unknown, exposes?: true) => announced.push(exposes),
      resent: () => undefined,
    };
    const first = await t.supervisor.launchNew('greeter', t.main, sink);
    expect(first.exposesFiles).toBeUndefined();
    present(t.runtime.volumes.get('asha-abcd1234-0123abcd-main'), "volume 'asha-abcd1234-0123abcd-main'").entries.set(
      'notes.txt',
      { type: 'file', content: Buffer.from('n'), owner: '1000:1000', mode: 0o644 },
    );
    const second = await t.supervisor.launchNew('greeter', t.main, sink);
    expect(second.exposesFiles).toBe(true);
    expect(announced).toEqual([undefined, true]);
    expect([...(await t.supervisor.prepareSpace(t.main, undefined, t.quiet)).cloudAgents].sort(byCodeUnit)).toEqual(
      [first.handle, second.handle].sort(byCodeUnit),
    );
    // Every runtime call, whole: the space made, the cloud module's egress and its network (named by this home's id,
    // known from its path) and its container (a random part, known only by form), the two starts onto the one space,
    // each measuring it; nothing stopped.
    const tagOf = (repository: string) => {
      const image = present(
        t.runtime.images.find((i) => i.repository === repository),
        `the image ${repository}`,
      );
      return `${repository}:${image.sourceDigest.slice('sha256:'.length)}`;
    };
    const network = present(
      [...t.runtime.networks.keys()].find((n) => n.endsWith('-fixture_search-main')),
      "the module's network on main",
    );
    const { homeId } = harnessPaths({ ASHA_HOME: home });
    expect(network).toBe(`asha-m-${homeId}-fixture_search-main`);
    const [greeter1, greeter2] = t.runtime.starts.map((r) => r.name);
    const volume = 'asha-abcd1234-0123abcd-main';
    expect([t.runtime.calls, t.runtime.starts.length, t.runtime.stops]).toEqual([
      [
        'ensureReady 4321',
        `createVolume ${volume}`,
        `volumeLabel ${volume} asha.space`,
        `createHolder ${volume}-files ${tagOf('asha-image-greeter-image')} ${volume}`,
        `copyIn ${volume}-files`,
        `copyIn ${volume}-files input ended, end blocks present`,
        `copyIn ${volume}-files exit 0`,
        `copyOut ${volume}-files /channel`,
        'engineVersion',
        `createNetwork asha-egress-${homeId}`,
        `installEgressRules ashae${homeId}`,
        `verifyEgressRules ashae${homeId}`,
        `runAttached asha-egress-${homeId} ${tagOf('asha-harness-egress-proxy')} asha-egress-${homeId}`,
        `createNetwork ${network} internal`,
        `connectNetwork ${network} asha-egress-${homeId} asha-egress`,
        `verifyEgressRules ashae${homeId}`,
        expect.stringMatching(
          new RegExp(
            `^runAttached asha-mod-fixture_search-main-[0-9a-f]{8} ${tagOf('asha-module-fixture_search')} ${network}$`,
          ),
        ),
        `start ${present(greeter1, 'the first start')}`,
        `listSpace ${volume} "" 10000`,
        'ensureReady 4321',
        `start ${present(greeter2, 'the second start')}`,
        `listSpace ${volume} "" 10000`,
        `listSpace ${volume} "" 10000`,
      ],
      2,
      [],
    ]);
  });

  it('an output with files from an agent whose recipe does not select reply_with_files is refused, copying nothing; one that selects it is posted with the file (R12; completion review, finding 11)', async () => {
    for (const [tools, expected] of [
      [[] as string[], 'refused'],
      [['reply_with_files'], 'posted'],
    ] as const) {
      const t = await setup({ ...FIXTURE_RECIPE, tools: [...tools] });
      t.connectOnStart();
      await t.supervisor.launchNew('greeter', t.main, t.quiet);
      present(t.runtime.volumes.get('asha-abcd1234-0123abcd-main'), "volume 'asha-abcd1234-0123abcd-main'").entries.set(
        'out.txt',
        { type: 'file', content: Buffer.from('o'), owner: '1000:1000', mode: 0o644 },
      );
      const input = t.main.postToConversation({ from: 'user-1', kind: 'input', text: 'hi' });
      t.runtime.calls.length = 0;
      const answer = await t.supervisor.postWithFiles(
        t.token(),
        { conversation: input.conversation, text: 'here', files: ['/channel/out.txt'] },
        'c'.repeat(16),
      );
      if (expected === 'refused') {
        expect(answer).toEqual({
          ok: false,
          file: '/channel/out.txt',
          rule: 'recipe greeter does not select reply_with_files',
        });
        expect(t.runtime.calls).toEqual([]);
        // Said once, at error, whole: the channel, the reason, the file's name and the rule that refused it.
        expect(logged(t.logger, 'files.refused')).toEqual([
          {
            level: 'error',
            event: 'files.refused',
            fields: {
              channel: 'main',
              reason: 'file_refused',
              name: 'out.txt',
              error: new Error('recipe greeter does not select reply_with_files'),
            },
          },
        ]);
      } else {
        // The output whole: the agent's reply to the user in their conversation, m4 after the greeting, the input and
        // its delivery, carrying the file it returned — its random id (the file space draws it), name, size and sha256.
        expect(answer).toEqual({
          ok: true,
          message: {
            id: 'm4',
            channel: 'main',
            conversation: input.conversation,
            from: 'greet-1',
            to: 'user-1',
            user: 'user-1',
            kind: 'output',
            text: 'here',
            files: [
              {
                id: expect.stringMatching(/^[0-9a-f]{32}$/) as string,
                name: 'out.txt',
                size: 1,
                // sha256 of its one byte, "o".
                sha256: '65c74c15a686187bb6bbf9958f494fc6b80068034a659a9ad44991b08c58f2d2',
              },
            ],
            at: '2026-09-26T00:00:00.000Z',
          },
        });
      }
    }
  });

  it('an ask from an agent whose recipe does not select ask_user is refused, nothing posted; one that selects it is posted carrying asks (patterns-phase-3 R23, R24)', async () => {
    for (const [tools, expected] of [
      [[] as string[], 'refused'],
      [['ask_user'], 'posted'],
    ] as const) {
      const t = await setup({ ...FIXTURE_RECIPE, tools: [...tools] });
      t.connectOnStart();
      const launched = await t.supervisor.launchNew('greeter', t.main, t.quiet);
      const input = t.main.postToConversation({ from: 'user-1', kind: 'input', text: 'hi' });
      const posted = () => t.logger.entries.filter((e) => e.event === 'channel.posted').length;
      const before = posted();
      const ask = () =>
        t.supervisor.post(
          t.token(),
          { conversation: input.conversation, kind: 'output', text: 'Shall I?', asks: true },
          'c'.repeat(16),
        );
      if (expected === 'refused') {
        expect(ask).toThrow(new AgentRequestInvalid('recipe greeter does not select ask_user'));
        expect(posted()).toBe(before);
        expect(t.main.waitingOn(input.conversation)).toBeUndefined();
      } else {
        // The ask whole: the agent's output to the user in their conversation, marked as asking; and the conversation
        // waits on it.
        expect(ask()).toEqual({
          id: 'm4',
          channel: 'main',
          conversation: input.conversation,
          from: launched.handle,
          to: 'user-1',
          user: 'user-1',
          kind: 'output',
          text: 'Shall I?',
          asks: true,
          at: '2026-09-26T00:00:00.000Z',
        });
        expect(t.main.waitingOn(input.conversation)).toEqual({
          agent: launched.handle,
          message: 'm4',
          text: 'Shall I?',
        });
      }
    }
  });

  it('onto a channel whose saved state is memory-tainted: a recipe granting only a host-less module is not cloud-granted — it launches, without exposesFiles beside a file; a hosted-model recipe is, and is refused memory_egress_forbidden and named in cloudAgents (extension-modules R25; A22)', async () => {
    const home = await mkdtemp(join(tmpdir(), 'asha-taint-'));
    const local = await installedModule(home, toolModuleManifest());
    const provider = await installedModule(home, providerManifest({ id: 'free_provider', cost: { model: 'free' } }));
    await storeSecrets(home, 'free_provider', ['VENDOR_KEY']);
    // The channel's saved state, written while an agent that keeps memory was online (agent-persistence R7).
    const state = new StateStore({
      dir: join(home, 'state'),
      fs: nodeStateFs,
      logger: new RecordingLogger(),
      clock: () => new Date('2026-09-26T00:00:00Z'),
      insideGitTree: () => Promise.resolve(false),
    });
    const board = await state.begin(state.channelDir('main'));
    await board.writeJson('board', { session: 1, entries: [] }, 0);
    await board.promote<ChannelPointer>(
      { kind: 'channel', team: 'duo', lastDelivery: null, memoryTainted: true },
      'main',
    );
    const t = await setup(
      { ...FIXTURE_RECIPE, messageTimeoutMs: 5_000 + TURN_OVERHEAD_MS, modules: ['fixture_tool/lookup'] },
      { tools: [] },
      {
        installed: new Map([
          ['fixture_tool', local],
          ['free_provider', provider],
        ]),
        home,
      },
    );
    await writeFile(
      join(t.root, 'recipes', 'hosted.json'),
      JSON.stringify({ ...FIXTURE_RECIPE, id: 'hosted', model: 'free_provider/small' }),
    );
    t.connectOnStart();
    const first = await t.supervisor.launchNew('greeter', t.main, t.quiet);
    present(t.runtime.volumes.get('asha-abcd1234-0123abcd-main'), "volume 'asha-abcd1234-0123abcd-main'").entries.set(
      'notes.txt',
      { type: 'file', content: Buffer.from('n'), owner: '1000:1000', mode: 0o644 },
    );
    const second = await t.supervisor.launchNew('greeter', t.main, t.quiet);
    expect([first.exposesFiles, second.exposesFiles]).toEqual([undefined, undefined]);
    // The hosted model's recipe is cloud-granted: named among cloudAgents before its launch, then refused.
    expect((await t.supervisor.prepareSpace(t.main, 'hosted', t.quiet)).cloudAgents).toEqual(['hosted']);
    const starts = t.runtime.starts.length;
    const calls = [...t.runtime.calls];
    const refused = await t.supervisor.launchNew('hosted', t.main, t.quiet).catch((e: unknown) => e);
    expect(refused).toEqual(new MemoryEgressForbidden('main'));
    expect(t.runtime.starts).toHaveLength(starts);
    // Refused before the runtime: it was asked nothing more.
    expect(t.runtime.calls).toEqual(calls);
  });

  it.each(['stopHandle', 'disconnect'] as const)(
    "releases a module container once when its channel's last granting agent leaves by %s; a second stop of that agent releases nothing more (extension-modules R34; A32)",
    async (way) => {
      const home = await mkdtemp(join(tmpdir(), 'asha-release-'));
      const local = await installedModule(home, toolModuleManifest());
      const t = await setup(
        { ...FIXTURE_RECIPE, messageTimeoutMs: 5_000 + TURN_OVERHEAD_MS, modules: ['fixture_tool/lookup'] },
        { tools: [] },
        { installed: new Map([['fixture_tool', local]]), home },
      );
      t.connectOnStart();
      const a = await t.supervisor.launchNew('greeter', t.main, t.quiet);
      const b = await t.supervisor.launchNew('greeter', t.main, t.quiet);
      // Every removal of an attached container and of a network, whatever its name, so a wrong one shows too.
      const removed = () => t.runtime.calls.filter((c) => c.startsWith('removeAttached '));
      const networks = () => t.runtime.calls.filter((c) => c.startsWith('removeNetwork '));
      const leave = async (handle: string, i: number) => {
        if (way === 'stopHandle') await t.supervisor.stopHandle('main', handle, 'held a delivery past its bound');
        else {
          // The container is stopped once RESTART_EXIT_WAIT_MS has passed with no exit: on the fake clock, not 2 s of real
          // time each (two waited 4 s of the test's 5 s bound, and a loaded full run passed it, 2026-10-03).
          t.supervisor.disconnect(t.token(i));
          await vi.advanceTimersByTimeAsync(2_000);
        }
        const container = present(t.runtime.starts[i], 't.runtime.starts[i]').name;
        await until(() => {
          expect(
            t.logger.entries.some((e) => /^agent\.(exited|stop)/.test(e.event) && e.fields['container'] === container),
          ).toBe(true);
        });
        await new Promise((resolve) => setImmediate(resolve));
      };
      await leave(a.handle, 0);
      expect([removed(), networks()]).toEqual([[], []]);
      await leave(b.handle, 1);
      await until(() => {
        expect(removed()).toHaveLength(1);
      });
      // The channel's one module container and its network, each removed once, by its full name.
      const container = present(
        t.runtime.attached.find((c) => c.spec.labels['asha.role'] !== 'egress-proxy'),
        'the module container',
      ).spec;
      const released = [[`removeAttached ${container.name}`], [`removeNetwork ${container.network}`]];
      expect([removed(), networks()]).toEqual(released);
      expect([container.name, container.network]).toEqual([
        expect.stringMatching(/^asha-mod-fixture_tool-/),
        expect.stringMatching(/^asha-m-[0-9a-f]{8}-fixture_tool-main$/),
      ]);
      // A second stop of an agent already gone releases nothing more: the runtime is not touched at all.
      const settled = t.runtime.calls.length;
      if (way === 'stopHandle') await t.supervisor.stopHandle('main', b.handle, 'again');
      else t.supervisor.disconnect(t.token(1));
      await new Promise((resolve) => setImmediate(resolve));
      expect(t.runtime.calls.slice(settled)).toEqual([]);
      expect([removed(), networks()]).toEqual(released);
      expect(logged(t.logger, 'module.released')).toEqual([
        { level: 'info', event: 'module.released', fields: { module: 'fixture_tool', channel: 'main' } },
      ]);
      expect(t.logger.events('error')).toEqual([]);
    },
  );

  it('exposesFiles (R7) holds exactly when an agent is cloud-granted and the space holds an entry', () => {
    expect([exposesFiles(true, 1), exposesFiles(true, 0), exposesFiles(false, 5), exposesFiles(false, 0)]).toEqual([
      true,
      false,
      false,
      false,
    ]);
  });
});

describe("a conversation's tokens budget (patterns-phase-3 R17, A10)", () => {
  /** A user's message with a tokens budget, delivered to the agents on main; the agent's chat span in its trace. */
  const budgeted = (
    t: Awaited<ReturnType<typeof setup>>,
    tokens: number,
  ): { readonly parent: TraceParent; readonly conversation: string } => {
    const input = t.main.postToConversation({ from: 'user-1', kind: 'input', text: 'hi', budget: { tokens } });
    t.main.watch(input.conversation, (e) => events.push(e));
    return {
      parent: { traceId: traceIdFor(input.conversation), spanId: 'c'.repeat(16) },
      conversation: input.conversation,
    };
  };
  let events: { type: string; reason?: string; detail?: string }[] = [];
  beforeEach(() => {
    events = [];
  });

  it("tokens 1: the first call's usage — its prompt and completion tokens — ends the conversation budget_exceeded, and its result is still returned", async () => {
    const t = await setup();
    t.connectOnStart();
    await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    const { parent, conversation } = budgeted(t, 1);

    const response = await t.supervisor.chat(
      t.token(),
      { messages: [{ role: 'user', content: 'hi' }], maxTokens: 8 },
      parent,
      OPEN,
    );
    await storeSettled();

    expect(response).toEqual({ ok: true, text: 'hello', toolCalls: [] });
    expect(t.modelFetch.requests.map((r) => r.url)).toEqual([MODEL_CHAT_URL, MODEL_TOKENIZE_URL, MODEL_STORE_URL]);
    expect(t.modelFetch.bodies()).toEqual([HI_CHAT_BODY, ...STORE_BODIES]);
    expect(t.main.isEnded(conversation)).toBe(true);
    // 1,893 prompt and 2 completion tokens (the fake's usage), against a budget of 1.
    expect(events.filter((e) => e.type === 'error')).toEqual([
      {
        type: 'error',
        reason: 'budget_exceeded',
        detail: `conversation ${conversation} used 1895 tokens of its budget of 1`,
      },
    ]);
    expect(t.logger.events('error')).toEqual(['channel.conversation_ended']);
  });

  it('a budget the call does not pass leaves the conversation open; the next call that passes it ends it', async () => {
    const t = await setup();
    t.connectOnStart();
    await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    const { parent, conversation } = budgeted(t, 3_000);
    const answered = { ok: true, text: 'hello', toolCalls: [] };

    expect(
      await t.supervisor.chat(t.token(), { messages: [{ role: 'user', content: 'hi' }], maxTokens: 8 }, parent, OPEN),
    ).toEqual(answered);
    await storeSettled();
    expect(t.main.isEnded(conversation)).toBe(false);
    expect(
      await t.supervisor.chat(t.token(), { messages: [{ role: 'user', content: 'hi' }], maxTokens: 8 }, parent, OPEN),
    ).toEqual(answered);
    await storeSettled();
    expect(t.main.isEnded(conversation)).toBe(true);
    // Two chats, and the one prompt store after the first: the second call, past the budget, still went to the model.
    expect(t.modelFetch.requests.map((r) => r.url)).toEqual([
      MODEL_CHAT_URL,
      MODEL_TOKENIZE_URL,
      MODEL_STORE_URL,
      MODEL_CHAT_URL,
    ]);
    expect(t.modelFetch.bodies()).toEqual([HI_CHAT_BODY, ...STORE_BODIES, HI_CHAT_BODY]);
    expect(events.filter((e) => e.type === 'error').map((e) => e.detail)).toEqual([
      `conversation ${conversation} used 3790 tokens of its budget of 3000`,
    ]);
  });

  it('a call whose usage chunk never came adds 0', async () => {
    const t = await setup();
    t.connectOnStart();
    await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    const { parent, conversation } = budgeted(t, 1);
    const noUsage = new FakeFetch(() => sseResponse({ content: ['hello'], usage: null }));
    (t.supervisor as unknown as { props: { fetch: typeof fetch } }).props.fetch = noUsage.fetch;

    const spend = vi.spyOn(t.main, 'spend');

    const response = await t.supervisor.chat(
      t.token(),
      { messages: [{ role: 'user', content: 'hi' }], maxTokens: 8 },
      parent,
      OPEN,
    );

    await storeSettled();

    expect(response).toEqual({ ok: false, reason: 'bad_response', detail: 'the stream has no usage chunk' });
    // The one chat, and no prompt store after a failed call (D44).
    expect(noUsage.requests.map((r) => r.url)).toEqual([MODEL_CHAT_URL]);
    expect(noUsage.bodies()).toEqual([HI_CHAT_BODY]);
    expect(t.modelFetch.requests).toEqual([]);
    // Spent, and spent as 0: neither left out nor NaN.
    expect(spend.mock.calls).toEqual([[conversation, 0]]);
    expect(t.main.isEnded(conversation)).toBe(false);
  });

  it('a conversation with no tokens budget is never ended by its calls', async () => {
    const t = await setup();
    t.connectOnStart();
    await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    const input = t.main.postToConversation({ from: 'user-1', kind: 'input', text: 'hi' });
    const parent = { traceId: traceIdFor(input.conversation), spanId: 'c'.repeat(16) };
    for (let i = 0; i < 3; i += 1) {
      expect(
        await t.supervisor.chat(t.token(), { messages: [{ role: 'user', content: 'hi' }], maxTokens: 8 }, parent, OPEN),
      ).toEqual({ ok: true, text: 'hello', toolCalls: [] });
      await storeSettled();
    }
    // 3 × 1,895 tokens, and no budget to end it.
    expect(t.main.isEnded(input.conversation)).toBe(false);
    expect(t.modelFetch.requests.map((r) => r.url)).toEqual([
      MODEL_CHAT_URL,
      MODEL_TOKENIZE_URL,
      MODEL_STORE_URL,
      MODEL_CHAT_URL,
      MODEL_CHAT_URL,
    ]);
    expect(t.modelFetch.bodies()).toEqual([HI_CHAT_BODY, ...STORE_BODIES, HI_CHAT_BODY, HI_CHAT_BODY]);
    expect(t.logger.events('error')).toEqual([]);
  });
});

describe("the supervisor's queries of who is on a channel (the code review's round 4, R4-COVERAGE-001)", () => {
  it("roster: the caller's channel's other online agents, by handle, with their recipe and its description; refused before it connects", async () => {
    const t = await setup();
    t.connectOnStart();
    for (let i = 0; i < 3; i += 1) await t.supervisor.launchNew('greeter', t.main, t.quiet);
    await t.supervisor.launchNew('greeter', t.channels.get('other'), t.quiet);
    const entry = (handle: string) => ({ handle, recipe: 'greeter', description: FIXTURE_RECIPE.description });
    expect(t.supervisor.roster(t.token(1))).toEqual([entry('greet-1'), entry('greet-3')]);
    expect(t.supervisor.roster(t.token(0))).toEqual([entry('greet-2'), entry('greet-3')]);
    expect(t.supervisor.roster(t.token(3))).toEqual([]);
    t.runtime.onStart = () => undefined;
    const launching = t.supervisor.launchNew('greeter', t.main, t.quiet).catch((error: unknown) => error);
    await until(() => {
      expect(t.runtime.starts).toHaveLength(5);
    });
    expect(() => t.supervisor.roster(t.token(4))).toThrow(
      new AgentRequestInvalid('connect to the channel before using it'),
    );
    await t.supervisor.stopAll('test done');
    await launching;
  });

  it("telemetryAgents, agentsOn and hasAgentsOn: a channel's agents, each with its recipe, team and model", async () => {
    const t = await setup();
    expect([t.supervisor.agentsOn('main'), t.supervisor.hasAgentsOn('main')]).toEqual([[], false]);
    t.connectOnStart();
    await t.supervisor.launchNew('greeter', t.main, t.quiet);
    await t.supervisor.launchNew('greeter', t.main, t.quiet);
    expect(t.supervisor.telemetryAgents(t.main)).toEqual([
      { handle: 'greet-1', recipe: 'greeter', team: null, teamEntry: null, entry: false, model: 'tiny-model' },
      { handle: 'greet-2', recipe: 'greeter', team: null, teamEntry: null, entry: false, model: 'tiny-model' },
    ]);
    expect(t.supervisor.telemetryAgents(t.channels.get('other'))).toEqual([]);
    expect([
      t.supervisor.agentsOn('main'),
      t.supervisor.hasAgentsOn('main'),
      t.supervisor.hasAgentsOn('other'),
    ]).toEqual([['greet-1', 'greet-2'], true, false]);
  });

  it('busy: false with no agent, true while one is on, false again once every agent is stopped (idle-shutdown R3)', async () => {
    const t = await setup();
    expect(t.supervisor.busy()).toBe(false);
    t.connectOnStart();
    await t.supervisor.launchNew('greeter', t.main, t.quiet);
    expect(t.supervisor.busy()).toBe(true);
    await t.supervisor.stopAll('test done');
    expect(t.supervisor.busy()).toBe(false);
  });

  it("issuedTokens: every token issued in the run, an exited agent's kept after it is gone (inspectable-logs R4; its completion review's F4)", async () => {
    const t = await setup();
    expect(t.supervisor.issuedTokens()).toEqual([]);
    t.connectOnStart();
    await t.supervisor.launchNew('greeter', t.main, t.quiet);
    await t.supervisor.launchNew('greeter', t.main, t.quiet);
    const [first, second] = [t.token(0), t.token(1)];
    expect(first).not.toBe(second);
    expect(t.supervisor.issuedTokens()).toEqual([first, second]);
    await t.supervisor.stopAll('test done');
    // Both agents gone, neither token accepted, both still named: a transcript line carrying either is scrubbed.
    expect([t.supervisor.list(), t.supervisor.isAgentToken(first), t.supervisor.isAgentToken(second)]).toEqual([
      [],
      false,
      false,
    ]);
    expect(t.supervisor.issuedTokens()).toEqual([first, second]);
  });

  // One fixture per clause (idle-shutdown A3; its completion review's F1): each kind of work alone makes the daemon
  // busy. A real launch, restart, channel stop or approved call holds a record too, so the clause each one alone
  // keeps alive is shown by its own collection, entered here and removed again.
  it.each([
    ['records', 'an agent in any phase'],
    ['launching', 'a launch in progress'],
    ['launchJobs', 'a launch job'],
    ['restartJobs', 'a restart in progress'],
    ['channelStops', "a channel's stop"],
    ['approvedCalls', 'an approved module call being made'],
    ['inUse', 'a persisted identity in use or being erased'],
  ])('busy: true with only %s (%s), false once it is gone (idle-shutdown R3, A3)', async (field) => {
    const t = await setup();
    const work = (t.supervisor as unknown as Record<string, unknown>)[field];
    // A renamed or retyped field fails here, by name, never as a case that passes without its clause.
    if (!(work instanceof Map || work instanceof Set))
      throw new Error(`the supervisor's ${field} is not a Map or a Set`);
    expect(t.supervisor.busy()).toBe(false);
    const key = {};
    if (work instanceof Map) work.set(key, undefined);
    else work.add(key);
    expect(t.supervisor.busy()).toBe(true);
    work.delete(key);
    expect(t.supervisor.busy()).toBe(false);
  });

  it("heldConversation: the conversation of a delivery the agent holds; another's delivery refused; refused before it announces", async () => {
    const t = await setup();
    t.connectOnStart();
    await t.supervisor.launchNew('greeter', t.main, t.quiet);
    const input = t.main.postToConversation({ from: 'user-1', kind: 'input', text: 'hi' });
    const held = present(t.inbox[0], 'the delivery');
    expect(t.supervisor.heldConversation(t.token(), held.deliveryId)).toBe(input.conversation);
    // The channel's own refusal, passed through whole: its class, its reason and its message.
    expect(() => t.supervisor.heldConversation(t.token(), 'no-such-delivery')).toThrow(
      new CallRefused('not_holding_delivery', 'greet-1 holds no delivery no-such-delivery'),
    );
    // A container that connects and never announces.
    t.runtime.onStart = (spec) => {
      queueMicrotask(() => {
        t.supervisor.connect(present(spec.env['ASHA_AGENT_TOKEN'], 'its token'), 'greet', () => undefined);
      });
    };
    const launching = t.supervisor.launchNew('greeter', t.main, t.quiet).catch((error: unknown) => error);
    await until(() => {
      expect(t.main.isMember('greet-2')).toBe(true);
    });
    expect(() => t.supervisor.heldConversation(t.token(1), held.deliveryId)).toThrow(
      new AgentRequestInvalid('announce yourself with a status message first'),
    );
    await t.supervisor.stopAll('test done');
    await launching;
  });
});

describe('an embedding request, checked (parseEmbedRequest)', () => {
  it('is its texts and purpose; anything else is refused, naming what is wrong', () => {
    expect(parseEmbedRequest({ texts: ['a', 'b'], purpose: 'query' })).toEqual({ texts: ['a', 'b'], purpose: 'query' });
    expect(parseEmbedRequest({ texts: ['a'], purpose: 'document' })).toEqual({ texts: ['a'], purpose: 'document' });
    const refused = (body: unknown): string => {
      try {
        parseEmbedRequest(body);
      } catch (error) {
        expect(error).toBeInstanceOf(AgentRequestInvalid);
        return (error as Error).message;
      }
      throw new Error(`accepted ${JSON.stringify(body)}`);
    };
    const texts = `texts must be 1..${String(MAX_EMBED_TEXTS)} non-empty strings`;
    expect([
      refused(null),
      refused('a'),
      refused({ texts: ['a'], purpose: 'query', model: 'x', other: 1 }),
      refused({ texts: 'a', purpose: 'query' }),
      refused({ texts: [], purpose: 'query' }),
      refused({ texts: Array.from({ length: MAX_EMBED_TEXTS + 1 }, () => 'a'), purpose: 'query' }),
      refused({ texts: ['a', ''], purpose: 'query' }),
      refused({ texts: ['a', 1], purpose: 'query' }),
      refused({ texts: ['a'] }),
      refused({ texts: ['a'], purpose: 'search' }),
    ]).toEqual([
      'embed body must be an object',
      'embed body must be an object',
      'unknown embed field(s): model, other',
      texts,
      texts,
      texts,
      texts,
      texts,
      'purpose must be "query" or "document"',
      'purpose must be "query" or "document"',
    ]);
    const most = Array.from({ length: MAX_EMBED_TEXTS }, () => 'a');
    expect(parseEmbedRequest({ texts: most, purpose: 'query' })).toEqual({ texts: most, purpose: 'query' });
  });
});

describe('a recipe selecting look_at (docs/plans/archive/nonneural-3d-modeler.md R10; A10)', () => {
  it('fails the launch naming both, when its model pins no mmproj, before anything starts', async () => {
    const u = await setup({ ...FIXTURE_RECIPE, tools: ['look_at'] });
    u.connectOnStart();
    const error = await u.supervisor.ensureOnline('greeter', u.main, u.sink).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ModuleRefused);
    expect((error as Error).message).toBe(
      `${join(u.root, 'recipes', 'greeter.json')}: it selects look_at, and its model tiny-model pins no mmproj (docs/plans/archive/nonneural-3d-modeler.md R10)`,
    );
    expect(u.runtime.calls).toEqual([]);
    expect(u.modelServer.served).toEqual([]);
  });

  it('launches when the model pins an mmproj', async () => {
    const u = await setup({ ...FIXTURE_RECIPE, tools: ['look_at'] });
    const catalogue = join(u.root, 'catalogue', `${FIXTURE_RECIPE.model}.json`);
    const entry = JSON.parse(await readFile(catalogue, 'utf8')) as Record<string, unknown>;
    await writeFile(
      catalogue,
      JSON.stringify({
        ...entry,
        files: [...(entry['files'] as unknown[]), { path: 'mmproj.gguf', size: 1, sha256: 'd'.repeat(64) }],
        mmproj: 'mmproj.gguf',
        serve: { ...(entry['serve'] as Record<string, unknown>), contextReason: 'the fixture context is tiny' },
      }),
    );
    u.connectOnStart();
    const agent = await u.supervisor.ensureOnline('greeter', u.main, u.sink);
    // Past the refusal, the whole launch: every phase, the model served once, the container started and online with
    // look_at among the tools its welcome carries.
    const spec = present(u.runtime.starts[0], 'u.runtime.starts[0]');
    expect(u.phases).toEqual([
      ['container_runtime', 'ready'],
      ['model', 'tiny-model cached'],
      ['model_server', 'tiny-model serving'],
      ['image', 'asha-image-greeter-image built'],
    ]);
    expect(u.modelServer.served).toEqual(['tiny-model']);
    expect(u.runtime.calls).toEqual(firstLaunchCalls('main', spec));
    expect([agent.handle, agent.channel, agent.container, agent.tools]).toEqual([
      'greet-1',
      'main',
      spec.name,
      ['look_at'],
    ]);
    expect(u.logger.events('error')).toEqual([]);
  });
});

describe('a recipe selecting listen_to (docs/plans/archive/film-crew.md R35; A8)', () => {
  /** The fixture's tiny-model entry with an mmproj, and `serve` over its own, in `u`'s catalogue. */
  async function withProjector(u: Awaited<ReturnType<typeof setup>>, serve: Record<string, unknown>): Promise<void> {
    const catalogue = join(u.root, 'catalogue', `${FIXTURE_RECIPE.model}.json`);
    const entry = JSON.parse(await readFile(catalogue, 'utf8')) as Record<string, unknown>;
    await writeFile(
      catalogue,
      JSON.stringify({
        ...entry,
        files: [...(entry['files'] as unknown[]), { path: 'mmproj.gguf', size: 1, sha256: 'd'.repeat(64) }],
        mmproj: 'mmproj.gguf',
        serve: {
          ...(entry['serve'] as Record<string, unknown>),
          contextReason: 'the fixture context is tiny',
          ...serve,
        },
      }),
    );
  }

  it.each([
    ['pins no mmproj', false],
    ['pins an mmproj but has no serve.audio', true],
  ])('fails the launch naming both, when its model %s, before anything starts', async (_, projector) => {
    const u = await setup({ ...FIXTURE_RECIPE, tools: ['listen_to'] });
    if (projector) await withProjector(u, {});
    u.connectOnStart();
    const error = await u.supervisor.ensureOnline('greeter', u.main, u.sink).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ModuleRefused);
    expect((error as Error).message).toBe(
      `${join(u.root, 'recipes', 'greeter.json')}: it selects listen_to, and its model tiny-model has no serve.audio (docs/plans/archive/film-crew.md R35)`,
    );
    expect(u.runtime.calls).toEqual([]);
    expect(u.modelServer.served).toEqual([]);
  });

  it('a chat carrying sound to a local model whose entry has no serve.audio is refused audio_unsupported, naming it, the model server never asked', async () => {
    const u = await setup();
    u.connectOnStart();
    await u.supervisor.ensureOnline('greeter', u.main, u.sink);
    const response = await u.supervisor.chat(
      u.token(),
      { messages: [{ role: 'user', content: 'hi' }], maxTokens: 8, audio: ['/channel/w1v1l1.wav'] },
      u.delivered(),
      OPEN,
    );
    expect(response).toEqual({
      ok: false,
      reason: 'audio_unsupported',
      detail:
        "the request carries 1 sound(s), and tiny-model's catalogue entry has no serve.audio (docs/plans/archive/film-crew.md R35)",
    });
    expect(u.modelFetch.requests).toEqual([]);
  });

  it('a chat carrying sound to a local model with serve.audio reads it from the channel space: a path holding nothing is invalid_arguments, the model server never asked', async () => {
    const u = await setup();
    await withProjector(u, { audio: true });
    u.connectOnStart();
    await u.supervisor.ensureOnline('greeter', u.main, u.sink);
    const response = await u.supervisor.chat(
      u.token(),
      { messages: [{ role: 'user', content: 'hi' }], maxTokens: 8, audio: ['/channel/w1v1l1.wav'] },
      u.delivered(),
      OPEN,
    );
    // The space's own read of the path under /channel, through the runtime's copy, and its refusal named.
    expect(response).toEqual({
      ok: false,
      reason: 'invalid_arguments',
      detail:
        'w1v1l1.wav: docker cp asha-abcd1234-0123abcd-main-files:/channel/w1v1l1.wav - exited 1: Error response from daemon: Could not find the file /channel/w1v1l1.wav in container asha-abcd1234-0123abcd-main-files',
    });
    expect(u.modelFetch.requests).toEqual([]);
  });

  it('launches when the model has serve.audio, listen_to among the tools its welcome carries', async () => {
    const u = await setup({ ...FIXTURE_RECIPE, tools: ['listen_to'] });
    await withProjector(u, { audio: true });
    u.connectOnStart();
    const agent = await u.supervisor.ensureOnline('greeter', u.main, u.sink);
    const spec = present(u.runtime.starts[0], 'u.runtime.starts[0]');
    expect(u.modelServer.served).toEqual(['tiny-model']);
    expect(u.runtime.calls).toEqual(firstLaunchCalls('main', spec));
    expect([agent.handle, agent.channel, agent.container, agent.tools]).toEqual([
      'greet-1',
      'main',
      spec.name,
      ['listen_to'],
    ]);
    expect(u.logger.events('error')).toEqual([]);
  });
});

describe('a recipe’s maxTokens against its model’s context (the R26 code review’s R1-DESIGN-002)', () => {
  /** The fixture's tiny-model entry, its serve.contextSize set to `contextSize`, in `u`'s catalogue. */
  async function tinyContext(u: Awaited<ReturnType<typeof setup>>, contextSize: number): Promise<void> {
    const path = join(u.root, 'catalogue', 'tiny-model.json');
    const tiny = JSON.parse(await readFile(path, 'utf8')) as { serve: object };
    await writeFile(path, JSON.stringify({ ...tiny, serve: { ...tiny.serve, contextSize } }));
  }

  it.each([8_192, 32_768])(
    'fails the launch naming both when maxTokens %i is not below the entry’s serve.contextSize 8,192, before anything starts',
    async (maxTokens) => {
      const u = await setup({ ...FIXTURE_RECIPE, maxTokens });
      u.connectOnStart();
      const error = await u.supervisor.ensureOnline('greeter', u.main, u.sink).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ModuleRefused);
      expect((error as Error).message).toBe(
        `${join(u.root, 'recipes', 'greeter.json')}: its maxTokens ${String(maxTokens)} is not below its model tiny-model's serve.contextSize 8192, which must hold the prompt and that many tokens (docs/architecture/recipes.md)`,
      );
      expect(u.runtime.calls).toEqual([]);
      expect(u.modelServer.served).toEqual([]);
    },
  );

  it('launches with maxTokens one below the context', async () => {
    const u = await setup({ ...FIXTURE_RECIPE, maxTokens: 8_191 });
    u.connectOnStart();
    const agent = await u.supervisor.ensureOnline('greeter', u.main, u.sink);
    expect([agent.handle, agent.maxTokens]).toEqual(['greet-1', 8_191]);
    expect(u.modelServer.served).toEqual(['tiny-model']);
    expect(u.logger.events('error')).toEqual([]);
  });

  // A recipe naming no maxTokens asks for DEFAULT_MAX_TOKENS, 4,096, on every call (recipes.md): that is what its
  // entry's context must hold (the R26 code review's R2-DESIGN-004; the unit-test review's R2-SEM-001).
  it('fails the launch of a recipe naming no maxTokens on an entry whose serve.contextSize is 4,096, naming the default', async () => {
    const u = await setup(FIXTURE_RECIPE);
    await tinyContext(u, 4_096);
    u.connectOnStart();
    const error = await u.supervisor.ensureOnline('greeter', u.main, u.sink).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ModuleRefused);
    expect((error as Error).message).toBe(
      `${join(u.root, 'recipes', 'greeter.json')}: the default maxTokens 4096, as it names none, is not below its model tiny-model's serve.contextSize 4096, which must hold the prompt and that many tokens (docs/architecture/recipes.md)`,
    );
    expect(u.runtime.calls).toEqual([]);
    expect(u.modelServer.served).toEqual([]);
  });

  it('launches a recipe naming no maxTokens on an entry whose serve.contextSize is 4,097, one over the default', async () => {
    const u = await setup(FIXTURE_RECIPE);
    await tinyContext(u, 4_097);
    u.connectOnStart();
    const agent = await u.supervisor.ensureOnline('greeter', u.main, u.sink);
    expect([agent.handle, agent.maxTokens]).toEqual(['greet-1', undefined]);
    expect(u.modelServer.served).toEqual(['tiny-model']);
    expect(u.logger.events('error')).toEqual([]);
  });

  it('launches a recipe on a provider’s model, which declares no context here, at maxTokens 32,768 (R2-SEM-001)', async () => {
    const home = await mkdtemp(join(tmpdir(), 'asha-hosted-'));
    const provider = await installedModule(home, providerManifest());
    await storeSecrets(home, 'fixture_provider', ['VENDOR_KEY']);
    const t = await setup(
      { ...FIXTURE_RECIPE, model: 'fixture_provider/small', maxTokens: 32_768 },
      { tools: [] },
      { installed: new Map([['fixture_provider', provider]]), home },
    );
    expect(await t.supervisor.enableModule('fixture_provider', { conversation: 1, day: 5, month: 5 })).toEqual({
      ok: true,
    });
    t.connectOnStart();
    const agent = await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    expect([agent.handle, agent.maxTokens]).toEqual(['greet-1', 32_768]);
    // No model of its own served: its calls go through the provider's container.
    expect(t.modelServer.served).toEqual([]);
    expect(t.logger.events('error')).toEqual([]);
  });
});

// The Video Generation team's case reads its pack's module.json: tests/unit/agents-tree.test.ts, since the public
// export leaves the pack out (docs/plans/archive/oss-release.md R12).
describe('the launch memory rule (docs/plans/archive/nonneural-3d-modeler.md R11; A11)', () => {
  const G = 2 ** 30;
  it('other colima VMs running beside asha’s are counted in the sum and named after colima’s figure (asha-vm R10; A16)', () => {
    const vision = [{ name: 'vision', peakGiB: 12 }];
    // 12 GiB of peaks beside asha's 9 and 8 of other VMs: 29, on a machine that holds 4 + 29 less one byte.
    expect(memoryRuleRefusal(vision, { colimaGiB: 9, otherVmsGiB: 8, hwMemsizeBytes: (4 + 29) * G - 1 })).toBe(
      `the launch would hold 29 GiB resident (vision 12 GiB, colima 9 GiB, other colima VMs 8 GiB), over the machine's ${String(33 - 1 / G)} GiB less the system's 4 GiB (docs/plans/archive/nonneural-3d-modeler.md R11)`,
    );
    // Exactly fitting with them counted; and the same launch with none fits a machine 8 GiB smaller.
    expect(memoryRuleRefusal(vision, { colimaGiB: 9, otherVmsGiB: 8, hwMemsizeBytes: 33 * G })).toBeUndefined();
    expect(memoryRuleRefusal(vision, { colimaGiB: 9, otherVmsGiB: 0, hwMemsizeBytes: 25 * G })).toBeUndefined();
    expect(memoryRuleRefusal(vision, { colimaGiB: 9, otherVmsGiB: 8, hwMemsizeBytes: 25 * G })).toBe(
      "the launch would hold 29 GiB resident (vision 12 GiB, colima 9 GiB, other colima VMs 8 GiB), over the machine's 25 GiB less the system's 4 GiB (docs/plans/archive/nonneural-3d-modeler.md R11)",
    );
  });

  it('with no other colima VMs the refusal is, byte for byte, what it was', () => {
    expect(
      memoryRuleRefusal([{ name: 'vision', peakGiB: 12 }], {
        colimaGiB: 8,
        otherVmsGiB: 0,
        hwMemsizeBytes: 24 * G - 1,
      }),
    ).toBe(
      `the launch would hold 20 GiB resident (vision 12 GiB, colima 8 GiB), over the machine's ${String(24 - 1 / G)} GiB less the system's 4 GiB (docs/plans/archive/nonneural-3d-modeler.md R11)`,
    );
  });

  it('a launch whose peaks fit proceeds', () => {
    expect(refusalWithNoOtherVm([{ name: 'qwen3-8b-q4_k_m', peakGiB: 14.9 }], 8, 48 * G)).toBeUndefined();
  });

  it('peaks one byte over the machine less the system share are refused, naming the sum, each contributor and the machine', () => {
    // 12 GiB of peaks beside colima's 8: the machine holds 4 + 8 + 12 GiB less one byte.
    const refusal = refusalWithNoOtherVm([{ name: 'vision', peakGiB: 12 }], 8, (4 + 8 + 12) * G - 1);
    // The machine named by its hw.memsize in GiB, exactly: one byte under 24 GiB, not rounded up to the 24 that fits.
    expect(refusal).toBe(
      "the launch would hold 20 GiB resident (vision 12 GiB, colima 8 GiB), over the machine's 23.999999999068677 GiB less the system's 4 GiB (docs/plans/archive/nonneural-3d-modeler.md R11)",
    );
  });

  it('the reference Mac: the two servers fit at 33.9; a 12 GiB mesh environment added is refused at 45.9', () => {
    const two = refusalWithNoOtherVm(
      [
        { name: 'qwen3-8b-q4_k_m', peakGiB: 14.9 },
        { name: 'qwen3-vl-8b-instruct-q4_k_m', peakGiB: 11 },
      ],
      8,
      48 * G,
    );
    expect(two).toBeUndefined();
    const withMesh = refusalWithNoOtherVm(
      [
        { name: 'qwen3-8b-q4_k_m', peakGiB: 14.9 },
        { name: 'qwen3-vl-8b-instruct-q4_k_m', peakGiB: 11 },
        { name: 'modeler_3d/mesh', peakGiB: 12 },
      ],
      8,
      48 * G,
    );
    expect(withMesh).toBe(
      "the launch would hold 45.9 GiB resident (qwen3-8b-q4_k_m 14.9 GiB, qwen3-vl-8b-instruct-q4_k_m 11 GiB, modeler_3d/mesh 12 GiB, colima 8 GiB), over the machine's 48 GiB less the system's 4 GiB (docs/plans/archive/nonneural-3d-modeler.md R11)",
    );
  });

  it('two model servers beside a 50 GiB host environment: refused on the 48 GiB reference Mac naming the sum, accepted on the 512 GiB studio, the boundary one byte (text-to-image R8; A8)', () => {
    // A resident set of three: two chat servers (an 8B at 14.9 GiB and a vision model at 19) and a host environment at
    // memoryGiB 50 (text-to-image P1's ru_maxrss 49.68 GiB), as the launch names them. This was the text-to-image team's
    // first set; the Image Generation team's own today (its floor 27 beside one resident at 19, 58 GiB) is read from its
    // pack in agents-tree.test.ts (image-generation A2).
    const team = [
      { name: 'qwen3-8b-q4_k_m', peakGiB: 14.9 },
      { name: 'qwen3-vl-8b-instruct-q4_k_m', peakGiB: 19 },
      { name: 'image_generation/images', peakGiB: 50 },
    ];
    expect(refusalWithNoOtherVm(team, 8, 48 * G)).toBe(
      "the launch would hold 91.9 GiB resident (qwen3-8b-q4_k_m 14.9 GiB, qwen3-vl-8b-instruct-q4_k_m 19 GiB, image_generation/images 50 GiB, colima 8 GiB), over the machine's 48 GiB less the system's 4 GiB (docs/plans/archive/nonneural-3d-modeler.md R11)",
    );
    // The studio: hw.memsize 549755813888 (512 GiB), colima at 96 GiB.
    expect(refusalWithNoOtherVm(team, 96, 549_755_813_888)).toBeUndefined();
    // 179.9 GiB of peaks and colima, so the least machine that holds them is 197,461,121,434 bytes (4 GiB more, rounded up).
    expect(refusalWithNoOtherVm(team, 96, 197_461_121_434)).toBeUndefined();
    expect(refusalWithNoOtherVm(team, 96, 197_461_121_433)).toBe(
      "the launch would hold 179.9 GiB resident (qwen3-8b-q4_k_m 14.9 GiB, qwen3-vl-8b-instruct-q4_k_m 19 GiB, image_generation/images 50 GiB, colima 96 GiB), over the machine's 183.8999999994412 GiB less the system's 4 GiB (docs/plans/archive/nonneural-3d-modeler.md R11)",
    );
  });

  it('a launch is refused before anything starts when the sum exceeds, and names each contributor', async () => {
    const u = await setup({ ...FIXTURE_RECIPE }, { tools: [] }, { hwMemsizeBytes: () => (4 + 8 + 1) * G - 1 });
    u.connectOnStart();
    const error = await u.supervisor.ensureOnline('greeter', u.main, u.sink).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ModuleRefused);
    expect((error as Error).message).toBe(
      `${join(u.root, 'recipes', 'greeter.json')}: the launch would hold 9 GiB resident (tiny-model 1 GiB, colima 8 GiB), over the machine's 12.999999999068677 GiB less the system's 4 GiB (docs/plans/archive/nonneural-3d-modeler.md R11)`,
    );
    expect(u.runtime.calls).toEqual([]);
    expect(u.modelServer.served).toEqual([]);
  });

  it('a launch that fits beside asha’s VM alone is refused beside other colima VMs running, which the refusal names; the listing is asked, not the VM’s report (asha-vm R10; A16)', async () => {
    // 1 GiB of model and asha's 9: 14 GiB holds it with the system's 4, and not with 8 GiB of other VMs beside.
    const asked: string[] = [];
    const allocations = (otherVmsGiB: number) => () => {
      asked.push('listing');
      return Promise.resolve(fakeVmAllocations(9, 4, otherVmsGiB));
    };
    const alone = await setup(
      { ...FIXTURE_RECIPE },
      { tools: [] },
      { hwMemsizeBytes: () => 14 * G, vmMemoryGiB: 96, vmAllocations: allocations(0) },
    );
    alone.connectOnStart();
    await alone.supervisor.ensureOnline('greeter', alone.main, alone.sink);
    expect(asked).toEqual(['listing']);

    const beside = await setup(
      { ...FIXTURE_RECIPE },
      { tools: [] },
      { hwMemsizeBytes: () => 14 * G, vmMemoryGiB: 96, vmAllocations: allocations(8) },
    );
    beside.connectOnStart();
    const error = await beside.supervisor.ensureOnline('greeter', beside.main, beside.sink).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ModuleRefused);
    expect((error as Error).message).toBe(
      `${join(beside.root, 'recipes', 'greeter.json')}: the launch would hold 18 GiB resident (tiny-model 1 GiB, colima 9 GiB, other colima VMs 8 GiB), over the machine's 14 GiB less the system's 4 GiB (docs/plans/archive/nonneural-3d-modeler.md R11)`,
    );
    expect(beside.runtime.calls).toEqual([]);
  });

  describe("the scheduler's question at a launch (resource-scheduler R9)", () => {
    const detail =
      "insufficient resources: recipe greeter needs 1.0 GiB and 0.4 GiB is free (512 GiB less the system's 4, colima's 64; 300.0 GiB measured available)";
    /** A scheduler that answers `answer` to every check, recording each, and holds the names in `held`. */
    const asking = (
      answer: { readonly ok: true } | { readonly ok: false; readonly detail: string },
      held: string[] = [],
    ) => {
      const asked: [string, number][] = [];
      const resources: AgentSupervisorProps['resources'] = {
        ...FITS_EVERY_LAUNCH,
        check: (what, needGiB) => {
          asked.push([what, needGiB]);
          return Promise.resolve(
            answer.ok ? answer : { ok: false, reason: 'insufficient_resources', detail: answer.detail },
          );
        },
        holding: (name) => held.includes(name),
      };
      return { asked, resources };
    };

    it("asks for what the launch would newly hold after the memory rule and, refused, fails insufficient_resources with R7's detail, starting nothing", async () => {
      const { asked, resources } = asking({ ok: false, detail });
      const u = await setup({ ...FIXTURE_RECIPE }, { tools: [] }, { hwMemsizeBytes: () => 48 * G, resources });
      u.connectOnStart();
      const error = await u.supervisor.ensureOnline('greeter', u.main, u.sink).catch((e: unknown) => e);
      expect([error, classify(error)]).toEqual([new InsufficientResources(detail), 'insufficient_resources']);
      expect([asked, u.runtime.calls, u.modelServer.served]).toEqual([[['recipe greeter', 1]], [], []]);
    });

    it('counts nothing the scheduler already holds: with the model served it asks nothing and launches', async () => {
      const { asked, resources } = asking({ ok: false, detail }, ['tiny-model']);
      const u = await setup({ ...FIXTURE_RECIPE }, { tools: [] }, { hwMemsizeBytes: () => 48 * G, resources });
      u.connectOnStart();
      await u.supervisor.ensureOnline('greeter', u.main, u.sink);
      expect([asked, u.modelServer.served]).toEqual([[], ['tiny-model']]);
    });

    it("asks a team's question once, for every model its members would newly hold, before any member starts", async () => {
      const { asked, resources } = asking({ ok: false, detail });
      const t = await setup(FIXTURE_RECIPE, { tools: [] }, { hwMemsizeBytes: () => 48 * G, resources });
      await memoryTeam(t, { 'big-model': 2 }, [
        { name: 'small', model: 'tiny-model' },
        { name: 'big', model: 'big-model' },
      ]);
      t.connectOnStart();
      const error = await t.supervisor.launchTeam('crew', t.main, TEAM_SINK).catch((e: unknown) => e);
      expect([error, classify(error)]).toEqual([new InsufficientResources(detail), 'insufficient_resources']);
      expect([asked, t.runtime.calls, t.modelServer.served]).toEqual([[['team crew', 3]], [], []]);
    });

    it("a model server's start refused at the launch fails it insufficient_resources with R7's detail", async () => {
      const u = await setup({ ...FIXTURE_RECIPE }, { tools: [] }, { hwMemsizeBytes: () => 48 * G });
      u.modelServer.startFailure = new ModelServerRefused('tiny-model', detail);
      u.connectOnStart();
      const error = await u.supervisor.ensureOnline('greeter', u.main, u.sink).catch((e: unknown) => e);
      expect([classify(error), (error as Error).message]).toEqual(['insufficient_resources', detail]);
    });
  });

  it("a team's launch counts other colima VMs too, and names them (asha-vm R10; A16)", async () => {
    const t = await setup(FIXTURE_RECIPE, { tools: [] }, { hwMemsizeBytes: () => 22 * G, otherVmsGiB: 8 });
    const teamFile = await memoryTeam(t, { 'big-model': 2 }, [
      { name: 'small', model: 'tiny-model' },
      { name: 'big', model: 'big-model' },
    ]);
    t.connectOnStart();
    const error = await t.supervisor.launchTeam('crew', t.main, TEAM_SINK).catch((e: unknown) => e);
    // 1 + 8 + 8 fits 22 less 4; with the big model's 2 the sum is 19.
    expect(error).toEqual(
      new TeamLaunchFailed(
        'crew',
        'big',
        new ModuleRefused(
          `${teamFile}: the launch would hold 19 GiB resident (tiny-model 1 GiB, big-model 2 GiB, colima 8 GiB, other colima VMs 8 GiB), over the machine's 22 GiB less the system's 4 GiB (docs/plans/archive/nonneural-3d-modeler.md R11)`,
        ),
      ),
    );
  });

  it('a recipe naming a model ladder is resolved first: a ladder with no passed rung refuses before any licence check or start (model-ladder R5, R6)', async () => {
    const u = await setup({ ...FIXTURE_RECIPE }, { tools: [] }, { hwMemsizeBytes: () => 48 * G });
    const laddered = { ...FIXTURE_RECIPE, model: undefined };
    await writeFile(join(u.root, 'recipes', 'greeter.json'), JSON.stringify({ ...laddered, modelLadder: 'coding' }));
    await mkdir(join(u.root, 'ladders'));
    const ladderFile = join(u.root, 'ladders', 'coding.json');
    await writeFile(
      ladderFile,
      JSON.stringify({
        id: 'coding',
        description: 'x',
        eval: 'evals/coding-team',
        evalRuns: 15,
        minContextSize: 8192,
        rungs: [{ model: 'tiny-model', passed: null }],
      }),
    );
    u.connectOnStart();
    const error = await u.supervisor.ensureOnline('greeter', u.main, u.sink).catch((e: unknown) => e);
    expect(error).toEqual(
      new ModuleRefused(`${ladderFile}: model ladder coding has no rung that has passed evals/coding-team`),
    );
    expect([u.runtime.starts, u.phases]).toEqual([[], []]);
    expect(u.logger.entries.filter((e) => e.event.startsWith('ladder.') || e.event.startsWith('licence'))).toEqual([
      {
        level: 'warn',
        event: 'ladder.no_rung',
        fields: {
          ladder: 'coding',
          needsGiB: null,
          hasGiB: null,
          detail: 'model ladder coding has no rung that has passed evals/coding-team',
        },
      },
    ]);
  });

  it('a launch whose chat model records no resident peak is refused before anything starts, by the definitions (resource-scheduler R6)', async () => {
    const u = await setup({ ...FIXTURE_RECIPE }, { tools: [] }, { hwMemsizeBytes: () => 48 * G });
    // The fixture's tiny model, its catalogue entry without serve.residentPeakGiB, which every chat entry records.
    const entryFile = join(u.root, 'catalogue', 'tiny-model.json');
    const tiny = JSON.parse(await readFile(entryFile, 'utf8')) as { serve: Record<string, unknown> };
    const { residentPeakGiB, ...serve } = tiny.serve;
    expect(residentPeakGiB).toBe(1);
    await writeFile(entryFile, JSON.stringify({ ...tiny, serve }));
    u.connectOnStart();
    const error = await u.supervisor.ensureOnline('greeter', u.main, u.sink).catch((e: unknown) => e);
    expect(error).toEqual(
      new DefinitionError(
        entryFile,
        'serve.residentPeakGiB is missing: every chat and embedding entry records its measured peak (docs/plans/archive/resource-scheduler.md R6)',
      ),
    );
    expect(error).toBeInstanceOf(DefinitionError);
    expect(u.runtime.calls).toEqual([]);
    expect(u.modelServer.served).toEqual([]);
    expect(u.supervisor.list()).toEqual([]);
  });

  /** A team sink that keeps nothing: these tests read the launch's outcome, not its events. */
  const TEAM_SINK = {
    member: () => undefined,
    phase: () => undefined,
    announced: () => undefined,
    launched: () => undefined,
    teamLaunched: () => undefined,
    resent: () => undefined,
  };

  /**
   * Team `crew` on `t`'s root — each member a recipe on its model, granting `modules` — beside a catalogue entry for
   * each of `models` (its id and resident peak, otherwise the fixture's tiny model); returns team.json's path.
   */
  async function memoryTeam(
    t: Awaited<ReturnType<typeof setup>>,
    models: Readonly<Record<string, number>>,
    members: readonly { readonly name: string; readonly model: string; readonly modules?: readonly string[] }[],
  ): Promise<string> {
    const tiny = JSON.parse(await readFile(join(t.root, 'catalogue', 'tiny-model.json'), 'utf8')) as object;
    for (const [id, peak] of Object.entries(models))
      await writeFile(
        join(t.root, 'catalogue', `${id}.json`),
        JSON.stringify({ ...tiny, id, serve: { contextSize: 8_192, residentPeakGiB: peak } }),
      );
    // The models added since the home agreed are agreed to, as a user's next launch would ask (licence-agreement R7).
    await agreeToLicences(t.home, t.root);
    const dir = join(t.root, 'teams', 'crew');
    await mkdir(dir, { recursive: true });
    const team = members.map((m) => ({ name: m.name, recipe: `${m.name}.json` }));
    await writeFile(
      join(dir, 'team.json'),
      JSON.stringify({ id: 'crew', description: 'A crew.', entry: team[0]?.name, members: team }),
    );
    for (const m of members)
      await writeFile(
        join(dir, `${m.name}.json`),
        JSON.stringify({
          ...FIXTURE_RECIPE,
          id: m.name,
          description: `The ${m.name}.`,
          model: m.model,
          ...(m.modules === undefined ? {} : { modules: m.modules, messageTimeoutMs: 60_000 + TURN_OVERHEAD_MS }),
        }),
      );
    return join(dir, 'team.json');
  }

  it("a team's members are summed as one launch: two models that each fit alone are refused together, naming the sum, each server and the machine", async () => {
    const t = await setup(FIXTURE_RECIPE, { tools: [] }, { hwMemsizeBytes: () => 14 * G });
    const teamFile = await memoryTeam(t, { 'big-model': 2 }, [
      { name: 'small', model: 'tiny-model' },
      { name: 'big', model: 'big-model' },
      { name: 'helper', model: 'tiny-model' },
    ]);
    t.connectOnStart();
    const error = await t.supervisor.launchTeam('crew', t.main, TEAM_SINK).catch((e: unknown) => e);
    // Alone each fits the machine's 14 GiB less the system's 4 — 1 + 8 and 2 + 8 GiB — and together they hold 11, the
    // tiny model's server once: the member named is big, whose start would take the sum over, not the last.
    expect(error).toEqual(
      new TeamLaunchFailed(
        'crew',
        'big',
        new ModuleRefused(
          `${teamFile}: the launch would hold 11 GiB resident (tiny-model 1 GiB, big-model 2 GiB, colima 8 GiB), over the machine's 14 GiB less the system's 4 GiB (docs/plans/archive/nonneural-3d-modeler.md R11)`,
        ),
      ),
    );
    expect([t.runtime.calls, t.modelServer.served]).toEqual([[], []]);
  });

  it('two members on one model share its one server: counted once, the team fits at exactly the bound', async () => {
    // 1 GiB once beside colima's 8 is the machine's 13 less 4; counted for each member it would be 10, refused.
    const t = await setup(FIXTURE_RECIPE, { tools: [] }, { hwMemsizeBytes: () => 13 * G });
    await memoryTeam(t, {}, [
      { name: 'first', model: 'tiny-model' },
      { name: 'second', model: 'tiny-model' },
    ]);
    t.connectOnStart();
    const agents = await t.supervisor.launchTeam('crew', t.main, TEAM_SINK);
    expect(agents.map((a) => a.handle)).toEqual(['first-1', 'second-1']);
    // One server for both: each member's launch asked for the model, and the second found it serving (server 1).
    expect(t.modelServer.served).toEqual(['tiny-model', 'tiny-model']);
    expect([...t.modelServer.servers]).toEqual([['tiny-model', 1]]);
    // The runtime asked for the space and the first start, then the second start, and nothing else.
    expect(t.runtime.calls).toEqual([
      ...firstLaunchCalls('main', present(t.runtime.starts[0], 'the first start')),
      'ensureReady 4321',
      `start ${present(t.runtime.starts[1], 'the second start').name}`,
    ]);
    expect(t.runtime.stops).toEqual([]);
  });

  /** A TeamPack whose one command runs in its `mesh` host environment, declaring 12 GiB (R11), installed into `home`. */
  const meshPack = (home: string): Promise<InstalledModule> => {
    const lock = `torch==2.9.0 \\\n  --hash=sha256:${'a'.repeat(64)}\n`;
    const licences = [
      {
        distribution: 'torch',
        version: '2.9.0',
        licence: 'BSD-3-Clause',
        url: 'https://example.com/t',
        read: '2026-10-26',
      },
    ];
    return installedModule(
      home,
      {
        id: 'pack_test',
        kind: 'TeamPack',
        version: '0.1.0',
        licence: { id: 'Apache-2.0', url: 'https://example.com/license', read: '2026-10-26' },
        hosts: [],
        secrets: [],
        cost: { model: 'local' },
        python: [
          {
            id: 'mesh',
            mode: 'host',
            python: '3.14',
            lock: 'python/mesh/requirements.lock',
            licences: 'python/mesh/licences.json',
            memoryGiB: 12,
            serve: { entry: 'python/mesh/serve.py' },
          },
        ],
        commands: [
          {
            name: 'mesh_gen',
            description: 'Builds a mesh.',
            classes: [],
            timeoutMs: 60_000,
            env: 'mesh',
            prefix: [],
            arguments: { out: { type: 'path', mode: 'write', description: 'The output folder.' } },
          },
        ],
      },
      {
        'team.json': '{}',
        'designer.json': '{}',
        'python/mesh/requirements.lock': lock,
        'python/mesh/licences.json': JSON.stringify(licences),
        'python/mesh/serve.py': 'serve',
      },
    );
  };

  it("the reference Mac (48 GiB, colima 8): the team's two servers fit at 33.9; a member granting a 12 GiB host environment is refused at 45.9", async () => {
    const models = { 'qwen3-8b-q4_k_m': 14.9, 'qwen3-vl-8b-instruct-q4_k_m': 11 };
    const twoServers = [
      { name: 'designer', model: 'qwen3-8b-q4_k_m' },
      { name: 'reviewer', model: 'qwen3-vl-8b-instruct-q4_k_m' },
    ];
    const fits = await setup(FIXTURE_RECIPE, { tools: [] }, { hwMemsizeBytes: () => 48 * G });
    await memoryTeam(fits, models, twoServers);
    fits.connectOnStart();
    const agents = await fits.supervisor.launchTeam('crew', fits.main, TEAM_SINK);
    expect(agents.map((a) => a.handle)).toEqual(['designer-1', 'reviewer-1']);

    const home = await mkdtemp(join(tmpdir(), 'asha-memory-'));
    const t = await setup(
      FIXTURE_RECIPE,
      { tools: [] },
      {
        hwMemsizeBytes: () => 48 * G,
        installed: new Map([['pack_test', await meshPack(home)]]),
        home,
        hostBundlePresent: () => Promise.resolve(true),
      },
    );
    // The mesher's own sum, 14.9 + 12 + 8 = 34.9 GiB, fits; the launch's, every server and environment once, does not.
    const teamFile = await memoryTeam(t, models, [
      ...twoServers,
      { name: 'mesher', model: 'qwen3-8b-q4_k_m', modules: ['pack_test/mesh_gen'] },
    ]);
    t.connectOnStart();
    const error = await t.supervisor.launchTeam('crew', t.main, TEAM_SINK).catch((e: unknown) => e);
    expect(error).toEqual(
      new TeamLaunchFailed(
        'crew',
        'mesher',
        new ModuleRefused(
          `${teamFile}: the launch would hold 45.9 GiB resident (qwen3-8b-q4_k_m 14.9 GiB, qwen3-vl-8b-instruct-q4_k_m 11 GiB, pack_test/mesh 12 GiB, colima 8 GiB), over the machine's 48 GiB less the system's 4 GiB (docs/plans/archive/nonneural-3d-modeler.md R11)`,
        ),
      ),
    );
    // Refused before anything starts: only the pack grant's readiness of the runtime ran (R19).
    expect([t.runtime.calls, t.runtime.starts, t.modelServer.served]).toEqual([['ensureReady 4321'], [], []]);
  });
});

describe("a launch granting a pack command awaits the runtime's readiness before its module checks (3d-modeler R4, R19)", () => {
  const LOCK = `manifold3d==3.5.4 \\\n  --hash=sha256:${'a'.repeat(64)}\n`;
  const LICENCES = JSON.stringify([
    {
      distribution: 'manifold3d',
      version: '3.5.4',
      licence: 'Apache-2.0',
      url: 'https://example.com/m',
      read: '2026-10-25',
    },
  ]);
  /** A TeamPack whose one command runs in its `csg` container environment, installed into `home`. */
  const pack = (home: string): Promise<InstalledModule> =>
    installedModule(
      home,
      {
        id: 'pack_test',
        kind: 'TeamPack',
        version: '0.1.0',
        licence: { id: 'Apache-2.0', url: 'https://example.com/license', read: '2026-10-25' },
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
        ],
        commands: [
          {
            name: 'spec_write',
            description: 'Validates and writes the build spec.',
            classes: [],
            timeoutMs: 60_000,
            env: 'csg',
            prefix: ['python', '-I', '-B', '/opt/asha/checks/spec.py'],
            arguments: { build: { type: 'path', mode: 'write', description: 'The build folder.' } },
          },
        ],
      },
      {
        'team.json': '{}',
        'designer.json': '{}',
        'python/csg/requirements.lock': LOCK,
        'python/csg/licences.json': LICENCES,
        'checks/spec.py': 'x',
      },
    );

  it('readies the runtime, then looks the environment image up — on a cold daemon, the lookup needs colima up', async () => {
    const home = await mkdtemp(join(tmpdir(), 'asha-packlaunch-'));
    const t = await setup(
      { ...FIXTURE_RECIPE, messageTimeoutMs: 60_000 + TURN_OVERHEAD_MS, modules: ['pack_test/spec_write'] },
      { tools: [] },
      { installed: new Map([['pack_test', await pack(home)]]), home },
    );
    // Each lookup recorded among the runtime's calls, in the order they ran; no image is built, so the launch is refused.
    t.runtime.imagePresent = (repository) => {
      t.runtime.calls.push(`imagePresent ${repository}`);
      return Promise.resolve(false);
    };

    const error = await t.supervisor.ensureOnline('greeter', t.main, t.sink).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ModuleRefused);
    expect((error as Error).message).toBe(
      `${join(t.root, 'recipes', 'greeter.json')}: it grants pack_test/spec_write, and environment csg of pack pack_test has no built image: asha --install-module path=<the folder holding module pack_test> --yes builds it (docs/plans/archive/nonneural-3d-modeler.md R4)`,
    );
    expect(t.runtime.calls).toEqual(['ensureReady 4321', 'imagePresent asha-env-pack_test-csg']);
  });

  it("a launch granting a pack command acquires no module slot: no engine check, network, egress proxy or module container — a pack's calls need none (R4–R6)", async () => {
    const home = await mkdtemp(join(tmpdir(), 'asha-packlaunch-'));
    const t = await setup(
      { ...FIXTURE_RECIPE, messageTimeoutMs: 60_000 + TURN_OVERHEAD_MS, modules: ['pack_test/spec_write'] },
      { tools: [] },
      { installed: new Map([['pack_test', await pack(home)]]), home },
    );
    t.runtime.imagePresent = (repository) => {
      t.runtime.calls.push(`imagePresent ${repository}`);
      return Promise.resolve(true);
    };
    t.connectOnStart();

    const agent = await t.supervisor.ensureOnline('greeter', t.main, t.sink);

    expect(agent.handle).toBe('greet-1');
    // The agent's own launch, and nothing of a module's: a pack command runs in its environment's image on
    // --network none, per call (plugins.ts), so the launch makes no slot, and holds none to release.
    expect(t.runtime.calls).toEqual([
      'ensureReady 4321',
      'imagePresent asha-env-pack_test-csg',
      ...firstLaunchCalls('main', present(t.runtime.starts[0], 'the agent started')),
    ]);
  });
});

describe("a launch waits for the boot's tree-module ensure (docs/plans/archive/boot-module-ensure.md R2)", () => {
  const granting = { ...FIXTURE_RECIPE, messageTimeoutMs: 5_000 + TURN_OVERHEAD_MS, modules: ['fixture_tool/lookup'] };

  it('the module checks run only after the ensure settles, its progress among the launch events', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const asked: string[][] = [];
    const u = await setup(
      granting,
      { tools: [] },
      {
        ensured: (grants, onProgress) => {
          // The recipe's grants, so the gate can tell whether the launch needs the host packs' stage (R3 there).
          asked.push([...grants]);
          onProgress?.("module fixture_tool: not installed; installing the repository's copy");
          return held;
        },
      },
    );
    const launching = u.supervisor.ensureOnline('greeter', u.main, u.sink).catch((e: unknown) => e);
    // The gate's progress reached this launch's events while the ensure is in flight.
    await until(() => {
      if (!u.phases.some(([phase]) => phase === 'modules')) throw new Error('no modules phase yet');
    });
    expect(u.phases).toEqual([['modules', "module fixture_tool: not installed; installing the repository's copy"]]);
    // Still held: the checks have not run — fixture_tool is not installed, and they would have refused at once.
    // A few real event-loop turns (setImmediate stays real; this file's beforeEach fakes setTimeout), then the
    // launch is still where it was: waiting at the gate.
    let settled = false;
    void launching.then(() => (settled = true));
    for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    release();
    const error = await launching;
    expect(asked).toEqual([['fixture_tool/lookup']]);
    expect(error).toBeInstanceOf(ModuleRefused);
    expect((error as Error).message).toBe(
      `${join(u.root, 'recipes', 'greeter.json')}: it grants fixture_tool/lookup, and module fixture_tool is not installed: asha --install-module path=<the folder holding module fixture_tool> --yes installs it (docs/plans/archive/host-pack-auto-install.md R5)`,
    );
    expect(u.runtime.calls).toEqual([]);
  });

  it('a launch after the ensure settled does not wait', async () => {
    const asked: string[][] = [];
    const u = await setup(
      granting,
      { tools: [] },
      {
        ensured: (grants) => {
          asked.push([...grants]);
          return Promise.resolve();
        },
      },
    );
    const error = await u.supervisor.ensureOnline('greeter', u.main, u.sink).catch((e: unknown) => e);
    expect(asked).toEqual([['fixture_tool/lookup']]);
    expect(error).toStrictEqual(
      new ModuleRefused(
        `${join(u.root, 'recipes', 'greeter.json')}: it grants fixture_tool/lookup, and module fixture_tool is not installed: asha --install-module path=<the folder holding module fixture_tool> --yes installs it (docs/plans/archive/host-pack-auto-install.md R5)`,
      ),
    );
    // Refused before the runtime: nothing started.
    expect(u.runtime.calls).toEqual([]);
  });
});

describe('the licence agreement at every launch (docs/plans/archive/licence-agreement.md R3; A2)', () => {
  const NOT_AGREED_TAIL = ': launch from the portal or a terminal to agree, or add --accept-all-licenses';
  const recipeOf = (id: string, over: Record<string, unknown> = {}) =>
    JSON.stringify({ ...FIXTURE_RECIPE, id, description: `The ${id}.`, prompt: `you are the ${id}.`, ...over });
  /** A model of the fixture tree (tests/helpers/daemon-fakes.ts), as R2 lists it: an apache-2.0 card at its revision. */
  const card = (id: string, repo: string, revision: string) => ({
    id,
    source: `https://huggingface.co/${repo}/blob/${revision}/README.md`,
    fingerprint: revision,
  });
  const only = (model: ReturnType<typeof card>) => ({ licences: [{ id: 'apache-2.0', models: [model] }], notices: [] });
  const TINY_EMBED = card('tiny-embed', 'Org/Tiny-Embed-GGUF', 'e'.repeat(40));
  const TINY_MODEL = card('tiny-model', 'Org/Tiny-GGUF', 'a'.repeat(40));
  /**
   * Every item the fixture tree knows (R2), written out: its two models and the harness's own thumbnail container
   * notice (licence-agreement R11); the digest computed once by hand, by a script of its own on 2026-11-29 (it gave
   * a3754c4c… for the lists without the notice).
   */
  const EVERY = {
    licences: [{ id: 'apache-2.0', models: [TINY_EMBED, TINY_MODEL] }],
    notices: [THUMBNAILER_NOTICE],
  };
  const EVERY_DIGEST = '2a095cf24bd75ff9ff172c831301dd5ce2e4c0e202608b0b7e7ff0636ab90fb6';
  /** new-model, a copy of tiny-model added after the home agreed, alone; and its digest, computed by hand. */
  const NEW_MODEL = only(card('new-model', 'Org/Tiny-GGUF', 'a'.repeat(40)));
  const NEW_MODEL_DIGEST = 'b364c7e193bafa591a75632eb09530c0f264e031a63dfbdfdb57eabc1f5f56c8';
  /** The refusal a launch using only tiny-model gets in a home with no agreement. */
  const unagreedRefusal = (target: string) =>
    new LicencesNotAgreed(target, { ...EVERY, digest: EVERY_DIGEST }, only(TINY_MODEL));

  /**
   * Sinks recording every call, by method, in order (the unit-test review's R1-MCK-001): a refused launch sends its
   * client nothing — no phase, member, announcement — before its one error.
   */
  function recordingSinks() {
    const calls: unknown[][] = [];
    const record =
      (method: string) =>
      (...args: unknown[]): void => {
        calls.push([method, ...args]);
      };
    const team: TeamSink = {
      member: record('member'),
      phase: record('phase'),
      announced: record('announced'),
      launched: record('launched'),
      teamLaunched: record('teamLaunched'),
      resent: record('resent'),
    };
    return { calls, team, solo: team as OnlineSink };
  }

  /** The progress line the ensure double gives a wait for `grants`: a launch with a sink shows it as a modules phase. */
  const ensureLine = (grants: readonly string[]) => `ensure for [${grants.join(', ')}]`;

  /**
   * A home of the fixture tree, every ensure wait recorded — and its one progress line, ensureLine, given to the wait's
   * onProgress (the unit-test review's R2-MCK-001) — and what happened since it was set up: the runtime's calls, models
   * fetched and served, ensure waits, and log records.
   */
  async function home(options: { readonly agreed: boolean }) {
    const ensures: string[][] = [];
    const t = await setup(
      FIXTURE_RECIPE,
      { tools: [] },
      {
        ensured: (grants, onProgress) => {
          ensures.push([...grants]);
          onProgress?.(ensureLine(grants));
          return Promise.resolve();
        },
      },
    );
    if (!options.agreed) await rm(join(t.home, 'licence-agreement.json'));
    return { ...t, ensures, happened: happenedSince({ ...t, ensures }), sinks: recordingSinks() };
  }

  /** What happens on `t` from now on: the runtime's calls, models fetched and served, ensure waits, log records. */
  function happenedSince(
    t: Pick<Awaited<ReturnType<typeof setup>>, 'runtime' | 'store' | 'modelServer' | 'logger'> & {
      readonly ensures: string[][];
    },
  ) {
    const since = {
      calls: t.runtime.calls.length,
      ensured: t.store.ensured.length,
      served: t.modelServer.served.length,
      ensures: t.ensures.length,
      entries: t.logger.entries.length,
    };
    return () => ({
      calls: t.runtime.calls.slice(since.calls),
      ensured: t.store.ensured.slice(since.ensured),
      served: t.modelServer.served.slice(since.served),
      ensures: t.ensures.slice(since.ensures),
      entries: t.logger.entries.slice(since.entries),
    });
  }

  /**
   * An agreed home whose tree has team crew — boss, granted to launch helper — the boss online and holding a delivery;
   * then, unless `agreed`, the agreement removed, as a home that never agreed has none.
   */
  async function crewOnline(options: { readonly agreed: boolean }) {
    const t = await home({ agreed: true });
    const dir = join(t.root, 'teams', 'crew');
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, 'team.json'),
      JSON.stringify({
        id: 'crew',
        description: 'A crew.',
        entry: 'boss',
        members: [{ name: 'boss', recipe: 'boss.json' }],
      }),
    );
    await writeFile(
      join(dir, 'boss.json'),
      recipeOf('boss', { launch: { recipes: ['helper'], maxPerConversation: 1 } }),
    );
    await writeFile(join(dir, 'helper.json'), recipeOf('helper'));
    t.connectOnStart('greet');
    await t.supervisor.launchTeam('crew', t.main, recordingSinks().team);
    const input = t.main.postToConversation({ from: 'user-1', kind: 'input', text: 'hi' });
    const delivery = present(t.inbox.at(-1), 't.inbox.at(-1)').deliveryId;
    if (!options.agreed) await rm(join(t.home, 'licence-agreement.json'));
    return { ...t, delivery, conversation: input.conversation, happened: happenedSince(t) };
  }

  /** new-model's catalogue entry, a copy of tiny-model's, added to `root`'s tree after its home agreed. */
  async function addNewModel(root: string): Promise<void> {
    const tiny = JSON.parse(await readFile(join(root, 'catalogue', 'tiny-model.json'), 'utf8')) as object;
    await writeFile(join(root, 'catalogue', 'new-model.json'), JSON.stringify({ ...tiny, id: 'new-model' }));
  }

  /** The boss's status `text` on main, as the launcher's word around its launch (demo-scene-refresh R14) is logged. */
  const said = (text: string) => ({
    level: 'info',
    event: 'channel.status',
    fields: { channel: 'main', conversation: null, from: 'boss-1', text },
  });

  /** Nothing started, nothing waited for, and the refusal logged once, at info, naming `target`. */
  const NOTHING_BUT = (target: string) => ({
    calls: [],
    ensured: [],
    served: [],
    ensures: [],
    entries: [{ level: 'info', event: 'agent.licences_not_agreed', fields: { target } }],
  });

  it.each([
    ['ensureOnline', 'greeter'],
    ['launchNew', 'greeter'],
    ['launchTeam', 'crew'],
  ] as const)(
    '%s in a home with no agreement is refused with every known item, before anything starts or is sent',
    async (entry, target) => {
      const t = await crewOnline({ agreed: false });
      const { calls, solo, team } = recordingSinks();
      const call = {
        ensureOnline: () => t.supervisor.ensureOnline('greeter', t.main, solo),
        launchNew: () => t.supervisor.launchNew('greeter', t.main, solo),
        launchTeam: () => t.supervisor.launchTeam('crew', t.main, team),
      }[entry];
      const refusal = await call().catch((e: unknown) => e);
      expect(refusal).toStrictEqual(unagreedRefusal(target));
      expect((refusal as Error).message).toBe(`licences not agreed: apache-2.0 (tiny-model)${NOT_AGREED_TAIL}`);
      expect([t.happened(), calls]).toEqual([NOTHING_BUT(target), []]);
    },
  );

  it('launchFor in a home with no agreement answers licences_not_agreed, gives its reservation back, and starts nothing', async () => {
    const t = await crewOnline({ agreed: false });
    const request = { delivery: t.delivery, recipe: 'helper' };
    const outcome = await t.supervisor.launchFor(t.token(0), request, OPEN);
    expect(outcome).toEqual({
      ok: false,
      reason: 'licences_not_agreed',
      detail: `licences not agreed: apache-2.0 (tiny-model)${NOT_AGREED_TAIL}`,
    });
    // The launcher's word that it is launching, and that it could not (demo-scene-refresh R14): said, though nothing
    // started between them.
    expect(t.happened()).toEqual({
      ...NOTHING_BUT('helper'),
      entries: [
        said('launching a new helper agent'),
        NOTHING_BUT('helper').entries[0],
        said('could not launch a helper agent: licences_not_agreed'),
      ],
    });
    // The reservation was given back: agreed now, the same delivery may launch its one helper — once the boot's
    // module ensure settled, waited for the helper's grants (none) and its launcher's team (the unit-test review's
    // R2-SEM-002).
    await agreeToLicences(t.home, t.root);
    const relaunch = happenedSince(t);
    expect(await t.supervisor.launchFor(t.token(0), request, OPEN)).toEqual({ ok: true, handle: 'helper-1' });
    expect(relaunch().ensures).toEqual([['crew']]);
  });

  // The unit-test review's R1-SEM-003 (a): A2's agreed-home case of an agent's own launch. A launched recipe runs on its
  // launcher's model and names no other (patterns-phase-3 R29), so what is new to it is that model re-pinned since its
  // launcher started — a restart reuses its launch unchecked (R3), the helper's launch does not.
  it("launchFor, in an agreed home, after its model's fingerprint changes answers licences_not_agreed naming it alone", async () => {
    const t = await crewOnline({ agreed: true });
    const file = join(t.root, 'catalogue', 'tiny-model.json');
    const tiny = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
    const revision = 'd'.repeat(40);
    await writeFile(
      file,
      JSON.stringify({
        ...tiny,
        revision,
        license: {
          id: 'apache-2.0',
          source: `https://huggingface.co/Org/Tiny-GGUF/blob/${revision}/README.md`,
          verified: '2026-11-04',
        },
      }),
    );
    const after = happenedSince(t);
    const outcome = await t.supervisor.launchFor(t.token(0), { delivery: t.delivery, recipe: 'helper' }, OPEN);
    expect(outcome).toEqual({
      ok: false,
      reason: 'licences_not_agreed',
      detail: `licences not agreed: apache-2.0 (tiny-model)${NOT_AGREED_TAIL}`,
    });
    expect(after()).toEqual({
      ...NOTHING_BUT('helper'),
      entries: [
        said('launching a new helper agent'),
        NOTHING_BUT('helper').entries[0],
        said('could not launch a helper agent: licences_not_agreed'),
      ],
    });
  });

  it('prepareSpace on a channel with no agent online, in a home with no agreement, is refused before anything starts or is sent', async () => {
    const t = await home({ agreed: false });
    const refusal = await t.supervisor.prepareSpace(t.main, 'greeter', t.sinks.solo).catch((e: unknown) => e);
    expect(refusal).toStrictEqual(unagreedRefusal('greeter'));
    // No ensure waited for either (the unit-test review's R1-SEM-003 (c)).
    expect([t.happened(), t.sinks.calls]).toEqual([NOTHING_BUT('greeter'), []]);
  });

  // The step-2 code review's R1-DESIGN-003: the message after the space launches greeter whenever no greeter is online
  // — another recipe's agent being online does not make it go to that one.
  it("prepareSpace with another recipe's agent online, in a home with no agreement, is refused before anything starts", async () => {
    const t = await crewOnline({ agreed: false });
    const { calls, solo } = recordingSinks();
    const refusal = await t.supervisor.prepareSpace(t.main, 'greeter', solo).catch((e: unknown) => e);
    expect(refusal).toStrictEqual(unagreedRefusal('greeter'));
    expect([t.happened(), calls]).toEqual([NOTHING_BUT('greeter'), []]);
  });

  it('prepareSpace with its own agent already online goes ahead unchecked: the message goes to that agent', async () => {
    const t = await home({ agreed: true });
    t.connectOnStart();
    await t.supervisor.ensureOnline('greeter', t.main, t.quiet);
    await rm(join(t.home, 'licence-agreement.json'));
    const after = happenedSince(t);
    await expect(t.supervisor.prepareSpace(t.main, 'greeter', t.sinks.solo)).resolves.toEqual({
      bytes: 0,
      entries: 0,
      cloudAgents: [],
      bounds: { bytes: 256_000_000, entries: 1_000, fileBytes: 25_000_000, returnMs: 20_000 },
    });
    // Unchecked, yet the boot's module ensure was waited for, its progress in the space's events (the unit-test
    // review's R2-SEM-002, R2-MCK-001).
    expect([after(), t.sinks.calls]).toEqual([
      {
        calls: ['listSpace asha-abcd1234-0123abcd-main "" 10000'],
        ensured: [],
        served: [],
        ensures: [[]],
        entries: [],
      },
      [['phase', 'modules', ensureLine([])]],
    ]);
  });

  // The unit-test review's R2-SEM-002 and R2-MCK-001: with no agent of the recipe online, the space waits for the boot's
  // module ensure, its progress among its events, before the recipe's module checks — fixture_tool is not installed,
  // so the checks refuse once the wait has settled, and would have refused with no wait recorded had they run first.
  it("prepareSpace on a channel with no agent online, in an agreed home, waits for the boot's module ensure before its module checks", async () => {
    const t = await home({ agreed: true });
    await writeFile(
      join(t.root, 'recipes', 'granter.json'),
      recipeOf('granter', { messageTimeoutMs: 5_000 + TURN_OVERHEAD_MS, modules: ['fixture_tool/lookup'] }),
    );
    const error = await t.supervisor.prepareSpace(t.main, 'granter', t.sinks.solo).catch((e: unknown) => e);
    expect(error).toStrictEqual(
      new ModuleRefused(
        `${join(t.root, 'recipes', 'granter.json')}: it grants fixture_tool/lookup, and module fixture_tool is not installed: asha --install-module path=<the folder holding module fixture_tool> --yes installs it (docs/plans/archive/host-pack-auto-install.md R5)`,
      ),
    );
    expect([t.happened(), t.sinks.calls]).toEqual([
      { calls: [], ensured: [], served: [], ensures: [['fixture_tool/lookup']], entries: [] },
      [['phase', 'modules', ensureLine(['fixture_tool/lookup'])]],
    ]);
  });

  it('in an agreed home, after a model is added, a launch using it is refused naming it alone; one not using it goes ahead', async () => {
    const t = await home({ agreed: true });
    await addNewModel(t.root);
    await writeFile(join(t.root, 'recipes', 'newer.json'), recipeOf('newer', { model: 'new-model' }));
    const refusal = await t.supervisor.launchNew('newer', t.main, t.sinks.solo).catch((e: unknown) => e);
    expect(refusal).toStrictEqual(
      new LicencesNotAgreed('newer', { ...NEW_MODEL, digest: NEW_MODEL_DIGEST }, NEW_MODEL),
    );
    expect((refusal as Error).message).toBe(`licences not agreed: apache-2.0 (new-model)${NOT_AGREED_TAIL}`);
    expect([t.happened(), t.sinks.calls]).toEqual([NOTHING_BUT('newer'), []]);
    t.connectOnStart();
    const agent = await t.supervisor.launchNew('greeter', t.main, t.quiet);
    expect([agent.handle, agent.container, t.supervisor.list()]).toEqual([
      'greet-1',
      present(t.runtime.starts[0], 'the greeter started').name,
      [{ handle: 'greet-1', channel: 'main', recipe: 'greeter', image: 'greeter-image' }],
    ]);
  });

  // The unit-test review's R1-SEM-003 (b): a team is checked for every member's models, not its first member's alone.
  it('in an agreed home, a team whose second member uses a model added since is refused naming it alone', async () => {
    const t = await home({ agreed: true });
    await addNewModel(t.root);
    const dir = join(t.root, 'teams', 'duo');
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, 'team.json'),
      JSON.stringify({
        id: 'duo',
        description: 'A duo.',
        entry: 'first',
        members: [
          { name: 'first', recipe: 'first.json' },
          { name: 'second', recipe: 'second.json' },
        ],
      }),
    );
    await writeFile(join(dir, 'first.json'), recipeOf('first'));
    await writeFile(join(dir, 'second.json'), recipeOf('second', { model: 'new-model' }));
    const refusal = await t.supervisor.launchTeam('duo', t.main, t.sinks.team).catch((e: unknown) => e);
    expect(refusal).toStrictEqual(new LicencesNotAgreed('duo', { ...NEW_MODEL, digest: NEW_MODEL_DIGEST }, NEW_MODEL));
    expect([t.happened(), t.sinks.calls]).toEqual([NOTHING_BUT('duo'), []]);
  });

  it("in an agreed home, after a model's fingerprint changes, a launch using it is refused naming it alone; one not using it goes ahead", async () => {
    const t = await home({ agreed: true });
    const file = join(t.root, 'catalogue', 'tiny-embed.json');
    const embed = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
    const revision = 'd'.repeat(40);
    const changed = only(card('tiny-embed', 'Org/Tiny-Embed-GGUF', revision));
    await writeFile(
      file,
      JSON.stringify({
        ...embed,
        revision,
        license: { id: 'apache-2.0', source: changed.licences[0]?.models[0]?.source, verified: '2026-11-04' },
      }),
    );
    const refusal = await t.supervisor.launchNew('rememberer', t.main, t.sinks.solo).catch((e: unknown) => e);
    expect(refusal).toStrictEqual(
      new LicencesNotAgreed(
        'rememberer',
        { ...changed, digest: '9f0d351e4f5e37d57bddb107a4a42033e39dce4e8635cc8154624c1622e1f0e7' },
        changed,
      ),
    );
    expect((refusal as Error).message).toBe(`licences not agreed: apache-2.0 (tiny-embed)${NOT_AGREED_TAIL}`);
    expect([t.happened(), t.sinks.calls]).toEqual([NOTHING_BUT('rememberer'), []]);
    t.connectOnStart();
    const agent = await t.supervisor.launchNew('greeter', t.main, t.quiet);
    expect([agent.handle, t.supervisor.list()]).toEqual([
      'greet-1',
      [{ handle: 'greet-1', channel: 'main', recipe: 'greeter', image: 'greeter-image' }],
    ]);
  });

  it('an agreement file that does not parse fails the launch with its line, and is left as it is', async () => {
    const t = await home({ agreed: true });
    const file = join(t.home, 'licence-agreement.json');
    await writeFile(file, '{"agreements":[]}');
    await expect(t.supervisor.launchNew('greeter', t.main, t.sinks.solo)).rejects.toStrictEqual(
      new LicenceAgreementInvalid(file, 'agreements holds no agreement'),
    );
    // Read first: nothing waited for, started or logged (the unit-test review's R2-ASR-010).
    expect([t.happened(), await readFile(file, 'utf8'), t.sinks.calls]).toEqual([
      { calls: [], ensured: [], served: [], ensures: [], entries: [] },
      '{"agreements":[]}',
      [],
    ]);
  });

  // The step-2 code review's R1-DESIGN-004: the boot's module ensure may reinstall a pack while a launch waits for it;
  // the launch is checked again once the ensure settles, against the pack now installed, before the runtime.
  it("a launch waiting on the boot's module ensure is checked again once it settles: a pack's notice it reinstalled is asked", async () => {
    const notePack = async (dir: string, notice: string): Promise<InstalledModule> =>
      installedModule(
        dir,
        {
          id: 'pack_note',
          kind: 'TeamPack',
          version: '0.1.0',
          licence: { id: 'Apache-2.0', url: 'https://example.com/license', read: '2026-10-25' },
          hosts: [],
          secrets: [],
          cost: { model: 'local' },
          python: [pythonEnv('csg', 'container')],
          commands: [
            {
              name: 'spec_write',
              description: 'Writes the spec.',
              classes: [],
              timeoutMs: 60_000,
              env: 'csg',
              prefix: ['python', '-I', '-B', '/opt/asha/spec.py'],
              arguments: {},
            },
          ],
          notice,
        },
        {
          'team.json': '{}',
          'python/csg/requirements.lock': 'x\n',
          'python/csg/licences.json': '[]',
        },
      );
    const dir = await mkdtemp(join(tmpdir(), 'asha-notepack-'));
    const installed = new Map([['pack_note', await notePack(dir, 'The old notice.')]]);
    const reinstalled = await notePack(await mkdtemp(join(tmpdir(), 'asha-notepack-')), 'The new notice.');
    const ensures: string[][] = [];
    const t = await setup(
      { ...FIXTURE_RECIPE, messageTimeoutMs: 60_000 + TURN_OVERHEAD_MS, modules: ['pack_note/spec_write'] },
      { tools: [] },
      {
        installed,
        home: dir,
        ensured: (grants) => {
          ensures.push([...grants]);
          installed.set('pack_note', reinstalled);
          return Promise.resolve();
        },
      },
    );
    const entries = t.logger.entries.length;
    const { calls, solo } = recordingSinks();
    const refusal = await t.supervisor.ensureOnline('greeter', t.main, solo).catch((e: unknown) => e);
    const asked = {
      licences: [],
      notices: [
        {
          pack: 'pack_note',
          text: 'The new notice.',
          fingerprint: 'ac206b55593644598338a0fb40d0c92458533d1b2d7017abfffca63210705a0a',
        },
      ],
    };
    expect(refusal).toStrictEqual(
      new LicencesNotAgreed(
        'greeter',
        { ...asked, digest: 'a93e9a2c267fcd6b758f3ee853e7912e82a0d1beb07e36afee21982a22f79646' },
        asked,
      ),
    );
    expect([ensures, t.runtime.calls, t.logger.entries.slice(entries), calls]).toEqual([
      [['pack_note/spec_write']],
      [],
      [{ level: 'info', event: 'agent.licences_not_agreed', fields: { target: 'greeter' } }],
      [],
    ]);
  });

  // The unit-test review's R2-SEM-001 and R2-MCK-001: two members, each granting its own module, and the team's own
  // name — one wait for all of them, in member order, its progress among the team's events; then the module checks,
  // which refuse the first member's grant (neither module is installed), so the wait came first.
  it("a team's launch waits on the boot's module ensure once, for its members' grants and its own pack", async () => {
    const t = await home({ agreed: true });
    const dir = join(t.root, 'teams', 'pair');
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, 'team.json'),
      JSON.stringify({
        id: 'pair',
        description: 'A pair.',
        entry: 'looker',
        members: [
          { name: 'looker', recipe: 'looker.json' },
          { name: 'finder', recipe: 'finder.json' },
        ],
      }),
    );
    await writeFile(
      join(dir, 'looker.json'),
      recipeOf('looker', { messageTimeoutMs: 5_000 + TURN_OVERHEAD_MS, modules: ['fixture_tool/lookup'] }),
    );
    await writeFile(
      join(dir, 'finder.json'),
      recipeOf('finder', { messageTimeoutMs: 5_000 + TURN_OVERHEAD_MS, modules: ['other_tool/find'] }),
    );
    const error = await t.supervisor.launchTeam('pair', t.main, t.sinks.team).catch((e: unknown) => e);
    expect(error).toStrictEqual(
      new TeamLaunchFailed(
        'pair',
        'looker',
        new ModuleRefused(
          `${join(dir, 'looker.json')}: it grants fixture_tool/lookup, and module fixture_tool is not installed: asha --install-module path=<the folder holding module fixture_tool> --yes installs it (docs/plans/archive/host-pack-auto-install.md R5)`,
        ),
      ),
    );
    const grants = ['fixture_tool/lookup', 'other_tool/find', 'pair'];
    expect([t.happened(), t.sinks.calls]).toEqual([
      { calls: [], ensured: [], served: [], ensures: [grants], entries: [] },
      [['phase', 'modules', ensureLine(grants)]],
    ]);
  });
});

describe("a laddered pack command at launch and at call (docs/plans/archive/image-generation.md R4–R6; A2's launch half, A3, A4, A5's launch half)", () => {
  const G = 2 ** 30;
  const TEAM_SINK = {
    member: () => undefined,
    phase: () => undefined,
    announced: () => undefined,
    launched: () => undefined,
    teamLaunched: () => undefined,
    resent: () => undefined,
  };

  /** A hosted catalogue entry of a pack's `env` environment (`o1`, unless said) holding one 4-byte file. */
  const hostedEntry = (id: string, env = 'o1') => {
    const revision = 'f'.repeat(40);
    return {
      kind: 'hosted',
      id,
      repo: `fixture/${id}`,
      revision,
      weights: 'w.safetensors',
      files: [
        { path: 'README.md', size: 2, sha256: sha256('r\n') },
        { path: 'w.safetensors', size: 4, sha256: sha256(id.slice(0, 4)) },
      ],
      license: {
        id: 'mit',
        source: `https://huggingface.co/fixture/${id}/blob/${revision}/README.md`,
        verified: '2026-11-05',
      },
      serve: { env },
    };
  };

  /** One laddered command of a host environment (`o1`, unless said), its `pipeline` the rungs' values. */
  const laddered = (
    name: string,
    rungs: readonly { value: string; peakGiB: number; models: string[] }[],
    env = 'o1',
    classes: readonly string[] = [],
  ) => ({
    name,
    description: `The ${name} command.`,
    classes,
    timeoutMs: 60_000,
    env,
    prefix: [],
    arguments: {
      pipeline: { type: 'enum', values: rungs.map((r) => r.value), description: 'The rung.' },
      out: { type: 'path', mode: 'write', description: 'The output folder.' },
      // A command that sends local content off the machine reads a path (extension-modules R15).
      ...(classes.includes('egress')
        ? { src: { type: 'path', mode: 'read', recursive: true, description: 'A folder it sends.' } }
        : {}),
    },
    ladder: {
      argument: 'pipeline',
      default: present(rungs[0], 'the first rung').value,
      rungs: rungs.map((r) => ({ ...r, benchmarkSeconds: 30, steps: 4, summary: `${r.value}, a fixture pipeline` })),
    },
  });

  const MODELS = ['m-small', 'm-mid', 'm-big', 'm-esmall'];

  /**
   * A TeamPack installed into `home`: `generate` (small 9.6, mid 20, big 51 GiB) and `edit` (esmall 14.2 GiB) in its
   * `o1` host environment, whose floor is ceil(max(9.6, 14.2)) = 15.
   */
  const ladderPack = (home: string, jobOnly = false, classes: readonly string[] = []): Promise<InstalledModule> => {
    const lock = `torch==2.9.0 \\\n  --hash=sha256:${'a'.repeat(64)}\n`;
    const licences = [
      {
        distribution: 'torch',
        version: '2.9.0',
        licence: 'BSD-3-Clause',
        url: 'https://example.com/t',
        read: '2026-11-05',
      },
    ];
    return installedModule(
      home,
      {
        id: 'pack_test',
        kind: 'TeamPack',
        version: '0.1.0',
        licence: { id: 'Apache-2.0', url: 'https://example.com/license', read: '2026-11-05' },
        hosts: [],
        secrets: [],
        cost: { model: 'local' },
        python: [
          {
            id: 'o1',
            mode: 'host',
            python: '3.14',
            lock: 'python/o1/requirements.lock',
            licences: 'python/o1/licences.json',
            // An environment that runs jobs alone has no server and declares no memoryGiB (resource-scheduler Answered 17).
            ...(jobOnly
              ? { job: { entry: 'python/o1/job.py' } }
              : { memoryGiB: 15, serve: { entry: 'python/o1/serve.py' } }),
          },
        ],
        commands: [
          laddered(
            'generate',
            [
              { value: 'small', peakGiB: 9.6, models: ['m-small'] },
              { value: 'mid', peakGiB: 20, models: ['m-mid'] },
              { value: 'big', peakGiB: 51, models: ['m-big'] },
            ],
            'o1',
            classes,
          ),
          laddered('edit', [{ value: 'esmall', peakGiB: 14.2, models: ['m-esmall'] }]),
        ].map((c) => (jobOnly ? { ...c, job: { gpu: false, resumable: false, diskGiB: 1, floorGiB: 1 } } : c)),
      },
      {
        'team.json': '{}',
        'designer.json': '{}',
        'python/o1/requirements.lock': lock,
        'python/o1/licences.json': JSON.stringify(licences),
        'python/o1/serve.py': 'serve',
        'python/o1/job.py': 'job',
        ...Object.fromEntries(MODELS.map((id) => [`catalogue/${id}.json`, JSON.stringify(hostedEntry(id))])),
      },
    );
  };

  /** Each of `ids`' folders in `home`'s model cache, whole, as the store promotes them. */
  const cache = async (home: string, ids: readonly string[]): Promise<void> => {
    for (const id of ids) {
      const entry = hostedEntry(id);
      const dir = join(harnessPaths({ ASHA_HOME: home }).modelsDir, `sha256-${treeDigest(entry.files)}`);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'README.md'), 'r\n');
      await writeFile(join(dir, 'w.safetensors'), id.slice(0, 4));
    }
  };

  /**
   * A supervisor on a `hw` GiB machine (colima 8) with the pack installed and every model but `uncached` cached; with
   * `pythonServer`, its `o1` environment's calls go to it, else the environment is refused.
   */
  async function ladderSetup(
    hw: number,
    budgetGiB: number,
    uncached: readonly string[] = [],
    pythonServer?: PythonCaller,
    resources?: AgentSupervisorProps['resources'],
    jobOnly = false,
    generateClasses: readonly string[] = [],
  ) {
    const home = await mkdtemp(join(tmpdir(), 'asha-ladder-'));
    const pack = await ladderPack(home, jobOnly, generateClasses);
    await cache(
      home,
      MODELS.filter((m) => !uncached.includes(m)),
    );
    const budgets: string[] = [];
    const hostEnvs: string[][] = [];
    const t = await setup(
      {
        ...FIXTURE_RECIPE,
        messageTimeoutMs: 60_000 + TURN_OVERHEAD_MS,
        modules: ['pack_test/generate', 'pack_test/edit'],
      },
      { tools: [] },
      {
        hwMemsizeBytes: () => hw * G,
        installed: new Map([['pack_test', pack]]),
        home,
        hostBundlePresent: () => Promise.resolve(true),
        installBudgetGiB: (dir, manifest) => {
          budgets.push(`${manifest.id} ${dir}`);
          return Promise.resolve(budgetGiB);
        },
        pythonHostEnv: (plugin, envId) => {
          hostEnvs.push([plugin.manifest.id, envId]);
          return pythonServer === undefined
            ? Promise.reject(new Error('no host server in this test'))
            : Promise.resolve({
                pack: plugin.manifest.id,
                env: envId,
                venv: '/venv',
                bundle: '/venv/Python.app',
                entry: '/serve.py',
                bundleId: 'fixture.bundle',
                memoryGiB: 4,
                models: [],
              });
        },
        ...(pythonServer === undefined ? {} : { pythonServer }),
        ...(resources === undefined ? {} : { resources }),
      },
    );
    return { ...t, pack, budgets, hostEnvs };
  }

  /** The offered rungs' values and fits, and the budget, of an online agent's `pack_test__<command>`. */
  const fitsOf = (agent: { readonly modules: readonly ModuleToolOffer[] }, command: string) => {
    const ladder = present(
      agent.modules.find((m) => m.name === `pack_test__${command}`)?.ladder,
      `the ${command} offer's ladder`,
    );
    return { budgetGiB: ladder.budgetGiB, fits: ladder.rungs.map((r) => [r.value, r.fits]) };
  };

  it("a solo launch's offer carries each ladder whole, its budget the machine's less the system's, colima's and the agent's model, never the environment's own floor", async () => {
    // 64 GiB: 64 − 4 − 8 − the tiny model's 1 = 51; the launch rule's 1 + 15 + 8 = 24 fits 60.
    const t = await ladderSetup(64, 51);
    t.connectOnStart();
    const agent = await t.supervisor.launchNew('greeter', t.main, t.quiet);
    expect(agent.modules.map((m) => [m.name, m.ladder])).toEqual([
      [
        'pack_test__generate',
        {
          argument: 'pipeline',
          default: 'small',
          budgetGiB: 51,
          freeGiB: 1024,
          rungs: [
            {
              value: 'small',
              peakGiB: 9.6,
              benchmarkSeconds: 30,
              steps: 4,
              summary: 'small, a fixture pipeline',
              fits: true,
              fitsNow: true,
            },
            {
              value: 'mid',
              peakGiB: 20,
              benchmarkSeconds: 30,
              steps: 4,
              summary: 'mid, a fixture pipeline',
              fits: true,
              fitsNow: true,
            },
            {
              value: 'big',
              peakGiB: 51,
              benchmarkSeconds: 30,
              steps: 4,
              summary: 'big, a fixture pipeline',
              fits: true,
              fitsNow: true,
            },
          ],
        },
      ],
      [
        'pack_test__edit',
        {
          argument: 'pipeline',
          default: 'esmall',
          budgetGiB: 51,
          freeGiB: 1024,
          rungs: [
            {
              value: 'esmall',
              peakGiB: 14.2,
              benchmarkSeconds: 30,
              steps: 4,
              summary: 'esmall, a fixture pipeline',
              fits: true,
              fitsNow: true,
            },
          ],
        },
      ],
    ]);
    // The served set asked once per laddered command, each at the install's budget over the installed folder.
    expect(t.budgets).toEqual([`pack_test ${t.pack.dir}`, `pack_test ${t.pack.dir}`]);
    expect(t.logger.events('error')).toEqual([]);
  });

  it("a team computes each member's budget over the whole team: on 96/8 beside 14.9 and 19 GiB it is 50.1, and big (51) does not fit", async () => {
    const t = await ladderSetup(96, 50.1);
    const tiny = JSON.parse(await readFile(join(t.root, 'catalogue', 'tiny-model.json'), 'utf8')) as object;
    for (const [id, peak] of [
      ['qwen3-8b-q4_k_m', 14.9],
      ['qwen3-vl-8b-instruct-q4_k_m', 19],
    ] as const)
      await writeFile(
        join(t.root, 'catalogue', `${id}.json`),
        JSON.stringify({ ...tiny, id, serve: { contextSize: 8_192, residentPeakGiB: peak } }),
      );
    await agreeToLicences(t.home, t.root, new Map([['pack_test', t.pack]]));
    const dir = join(t.root, 'teams', 'crew');
    await mkdir(dir, { recursive: true });
    const members = [
      { name: 'writer', model: 'qwen3-8b-q4_k_m' },
      { name: 'critic', model: 'qwen3-vl-8b-instruct-q4_k_m' },
      { name: 'director', model: 'qwen3-8b-q4_k_m', modules: ['pack_test/generate'] },
    ];
    await writeFile(
      join(dir, 'team.json'),
      JSON.stringify({
        id: 'crew',
        description: 'A crew.',
        entry: 'critic',
        members: members.map((m) => ({ name: m.name, recipe: `${m.name}.json` })),
      }),
    );
    for (const m of members)
      await writeFile(
        join(dir, `${m.name}.json`),
        JSON.stringify({
          ...FIXTURE_RECIPE,
          id: m.name,
          description: `The ${m.name}.`,
          model: m.model,
          ...(m.modules === undefined ? {} : { modules: m.modules, messageTimeoutMs: 60_000 + TURN_OVERHEAD_MS }),
        }),
      );
    t.connectOnStart();
    const agents = await t.supervisor.launchTeam('crew', t.main, TEAM_SINK);
    // The director's own sum would leave 96 − 4 − 8 − 14.9 = 69.1; the team's leaves 50.1, the critic's 19 counted.
    expect(fitsOf(present(agents[2], 'the director'), 'generate')).toEqual({
      budgetGiB: 50.1,
      fits: [
        ['small', true],
        ['mid', true],
        ['big', false],
      ],
    });
    expect(agents.slice(0, 2).map((a) => a.modules)).toEqual([[], []]);
  });

  it('the launch rule counts the floor: the team refused one byte short of 4 + 8 + 33.9 + 15 GiB naming the sum, accepted at exactly it (A2)', () => {
    const team = [
      { name: 'qwen3-8b-q4_k_m', peakGiB: 14.9 },
      { name: 'qwen3-vl-8b-instruct-q4_k_m', peakGiB: 19 },
      { name: 'pack_test/o1', peakGiB: 15 },
    ];
    // 4 + 8 + 33.9 + 15 = 60.9 GiB: 65,390,877,081.6 bytes, so 65,390,877,082 holds it and one byte less does not.
    expect(refusalWithNoOtherVm(team, 8, 65_390_877_082)).toBeUndefined();
    expect(refusalWithNoOtherVm(team, 8, 65_390_877_081)).toBe(
      "the launch would hold 56.9 GiB resident (qwen3-8b-q4_k_m 14.9 GiB, qwen3-vl-8b-instruct-q4_k_m 19 GiB, pack_test/o1 15 GiB, colima 8 GiB), over the machine's 60.89999999944121 GiB less the system's 4 GiB (docs/plans/archive/nonneural-3d-modeler.md R11)",
    );
    expect(refusalWithNoOtherVm(team, 8, 48 * G)).toBe(
      "the launch would hold 56.9 GiB resident (qwen3-8b-q4_k_m 14.9 GiB, qwen3-vl-8b-instruct-q4_k_m 19 GiB, pack_test/o1 15 GiB, colima 8 GiB), over the machine's 48 GiB less the system's 4 GiB (docs/plans/archive/nonneural-3d-modeler.md R11)",
    );
    expect(refusalWithNoOtherVm(team, 96, 512 * G)).toBeUndefined();
  });

  it("free now: the offer carries R2's figure at launch as freeGiB, and each rung fitsNow within it plus what its environment's holder already is (resource-scheduler R11, A11)", async () => {
    const asked: string[] = [];
    const resources: AgentSupervisorProps['resources'] = {
      ...FITS_EVERY_LAUNCH,
      free: () => Promise.resolve({ freeGiB: 15 }),
      heldGiB: (name) => {
        asked.push(name);
        return name === 'pack_test/o1' ? 6 : 0;
      },
    };
    const t = await ladderSetup(64, 51, [], undefined, resources);
    t.connectOnStart();
    const agent = await t.supervisor.launchNew('greeter', t.main, t.quiet);
    const offer = (command: string) => {
      const ladder = present(
        agent.modules.find((m) => m.name === `pack_test__${command}`)?.ladder,
        `the ${command} offer's ladder`,
      );
      return [ladder.freeGiB, ladder.rungs.map((r) => [r.value, r.fits, r.fitsNow])];
    };
    // 9.6 and 20 are within 15 + 6; big's 51 fits the budget, not the memory free now; esmall's 14.2 is within.
    expect([offer('generate'), offer('edit')]).toEqual([
      [
        15,
        [
          ['small', true, true],
          ['mid', true, true],
          ['big', true, false],
        ],
      ],
      [15, [['esmall', true, true]]],
    ]);
    expect(asked).toEqual(['pack_test/o1', 'pack_test/o1']);
  });

  it('an environment that runs jobs alone, with no memoryGiB, is launched and offered its ladders, adding nothing to the launch and its floor 0 (resource-scheduler R14, Answered 17; A30)', async () => {
    const t = await ladderSetup(64, 51, [], undefined, undefined, true);
    t.connectOnStart();
    const agent = await t.supervisor.launchNew('greeter', t.main, t.quiet);
    // 64 − 4 − 8 − the tiny model's 1 = 51, as beside a server: the environment's own figure is never in its budget.
    expect([fitsOf(agent, 'generate'), fitsOf(agent, 'edit')]).toEqual([
      {
        budgetGiB: 51,
        fits: [
          ['small', true],
          ['mid', true],
          ['big', true],
        ],
      },
      { budgetGiB: 51, fits: [['esmall', true]] },
    ]);
    expect(t.logger.events('error')).toEqual([]);
  });

  it('a rung whose models are not in the cache is offered fits: false with the budget unchanged (R6)', async () => {
    const t = await ladderSetup(64, 51, ['m-mid']);
    t.connectOnStart();
    const agent = await t.supervisor.launchNew('greeter', t.main, t.quiet);
    expect(fitsOf(agent, 'generate')).toEqual({
      budgetGiB: 51,
      fits: [
        ['small', true],
        ['mid', false],
        ['big', true],
      ],
    });
  });

  it("a rung the install's budget does not take is offered fits: false though its models are cached: its server would not be given them (R6)", async () => {
    // The launch has 51 GiB, the install had 18.1: only small (9.6) and esmall (14.2) are the server's.
    const t = await ladderSetup(64, 18.1);
    t.connectOnStart();
    const agent = await t.supervisor.launchNew('greeter', t.main, t.quiet);
    expect([fitsOf(agent, 'generate'), fitsOf(agent, 'edit')]).toEqual([
      {
        budgetGiB: 51,
        fits: [
          ['small', true],
          ['mid', false],
          ['big', false],
        ],
      },
      { budgetGiB: 51, fits: [['esmall', true]] },
    ]);
  });

  it("a call naming a rung over the budget is refused insufficient_resources with R5's detail, logged once at warn, and nothing runs (A4)", async () => {
    // 60 GiB: 60 − 4 − 8 − 1 = 47, so big's 51 does not fit.
    const t = await ladderSetup(60, 47);
    t.connectOnStart();
    await t.supervisor.launchNew('greeter', t.main, t.quiet);
    const parent = t.delivered();
    const call = (pipeline: string) =>
      t.supervisor.moduleCall(
        t.token(),
        { tool: 'pack_test__generate', arguments: { pipeline, out: '/channel/' } },
        parent,
      );
    expect(await call('big')).toEqual({
      status: 200,
      body: {
        ok: false,
        reason: 'insufficient_resources',
        detail:
          "pipeline big needs 51 GiB resident; this launch has 47 GiB for it (60 GiB less the system's 4, colima's 8, tiny-model 1 GiB)",
      },
    });
    expect(t.logger.entries.filter((e) => e.event.startsWith('module.'))).toEqual([
      {
        level: 'warn',
        event: 'module.insufficient_resources',
        fields: {
          module: 'pack_test',
          command: 'generate',
          pipeline: 'big',
          needsGiB: 51,
          hasGiB: 47,
          // The record carries the refusal's own detail (docs/plans/archive/film-crew.md R33): a scripted agent is told only the reason.
          detail:
            "pipeline big needs 51 GiB resident; this launch has 47 GiB for it (60 GiB less the system's 4, colima's 8, tiny-model 1 GiB)",
        },
      },
    ]);
    // Nothing ran: the host environment was never asked for.
    expect(t.hostEnvs).toEqual([]);
    // A fitting rung goes on to the host executor, which this test's environment refuses.
    const fitting = await call('small');
    expect(fitting).toEqual({
      status: 200,
      body: { ok: false, reason: 'module_unavailable', detail: 'no host server in this test' },
    });
    expect(t.hostEnvs).toEqual([['pack_test', 'o1']]);
    // Neither the refused call nor the failed one is a time of this host's (R26): nothing is recorded.
    await expect(readFile(harnessPaths({ ASHA_HOME: t.home }).timingsFile, 'utf8')).rejects.toThrow('ENOENT');
  });

  it('free now: a rung within the budget that the memory free cannot hold is refused insufficient_resources naming both figures, its peak given to the server (resource-scheduler R11, A11)', async () => {
    const free =
      'insufficient resources: pack_test/o1 needs 5.6 GiB and 2.0 GiB is free (…; 2.0 GiB measured available)';
    const peaks: (number | undefined)[] = [];
    const server: PythonCaller = {
      call: (_env, _command, _args, _dir, _timeoutMs, _onStep, rungPeakGiB) => {
        peaks.push(rungPeakGiB);
        return Promise.reject(new PythonServerRefused(free, 'rung'));
      },
    };
    const t = await ladderSetup(64, 51, [], server);
    t.connectOnStart();
    await t.supervisor.launchNew('greeter', t.main, t.quiet);
    const answer = await t.supervisor.moduleCall(
      t.token(),
      { tool: 'pack_test__generate', arguments: { pipeline: 'small', out: '/channel/' } },
      t.delivered(),
    );
    expect(answer).toEqual({
      status: 200,
      body: {
        ok: false,
        reason: 'insufficient_resources',
        detail: `pipeline small needs 9.6 GiB resident and fits this launch's 51 GiB for it (64 GiB less the system's 4, colima's 8, tiny-model 1 GiB), but not the memory free now: ${free}`,
      },
    });
    expect(peaks).toEqual([9.6]);
  });

  it("a container environment's budget is its limits.memoryGiB, whatever the machine: a rung over it offered fits: false and its call refused naming the limits (R4, R5)", async () => {
    const home = await mkdtemp(join(tmpdir(), 'asha-ladder-container-'));
    const rungs = [
      { value: 'fixture-small', peakGiB: 0.5, benchmarkSeconds: 1, steps: 1, summary: 'Small.', models: [] },
      { value: 'fixture-big', peakGiB: 2, benchmarkSeconds: 1, steps: 1, summary: 'Big.', models: [] },
    ];
    const pack = await installedModule(
      home,
      {
        id: 'pack_box',
        kind: 'TeamPack',
        version: '0.1.0',
        licence: { id: 'Apache-2.0', url: 'https://example.com/license', read: '2026-11-05' },
        hosts: [],
        secrets: [],
        cost: { model: 'local' },
        python: [pythonEnv('box', 'container')],
        commands: [
          {
            name: 'generate',
            description: 'Draws.',
            classes: [],
            timeoutMs: 60_000,
            env: 'box',
            prefix: ['python', '-I', '-B', '/opt/asha/checks/fixture.py'],
            arguments: {
              pipeline: { type: 'enum', values: rungs.map((r) => r.value), description: 'The rung.' },
            },
            ladder: { argument: 'pipeline', default: 'fixture-small', rungs },
          },
        ],
      },
      {
        'team.json': '{}',
        'python/box/requirements.lock': `torch==2.9.0 \\\n  --hash=sha256:${'a'.repeat(64)}\n`,
        'python/box/licences.json': JSON.stringify([
          {
            distribution: 'torch',
            version: '2.9.0',
            licence: 'BSD-3-Clause',
            url: 'https://example.com/t',
            read: '2026-11-05',
          },
        ]),
      },
    );
    const t = await setup(
      { ...FIXTURE_RECIPE, messageTimeoutMs: 60_000 + TURN_OVERHEAD_MS, modules: ['pack_box/generate'] },
      { tools: [] },
      { hwMemsizeBytes: () => 512 * G, installed: new Map([['pack_box', pack]]), home },
    );
    t.runtime.imagePresent = () => Promise.resolve(true);
    t.connectOnStart();
    const agent = await t.supervisor.launchNew('greeter', t.main, t.quiet);
    expect(agent.modules.map((m) => [m.ladder?.budgetGiB, m.ladder?.rungs.map((r) => r.fits)])).toEqual([
      [1, [true, false]],
    ]);
    const response = await t.supervisor.moduleCall(
      t.token(),
      { tool: 'pack_box__generate', arguments: { pipeline: 'fixture-big' } },
      t.delivered(),
    );
    expect(response).toEqual({
      status: 200,
      body: {
        ok: false,
        reason: 'insufficient_resources',
        detail:
          "pipeline fixture-big needs 2 GiB resident; this launch has 1 GiB for it (environment box's limits.memoryGiB)",
      },
    });
  });

  /** A TeamPack `id` installed into `home` with one host environment `env` at `memoryGiB` and one laddered command. */
  const hostPack = (
    home: string,
    id: string,
    env: string,
    memoryGiB: number,
    command: string,
    rungs: readonly { value: string; peakGiB: number; modelFree?: true }[],
  ): Promise<InstalledModule> =>
    installedModule(
      home,
      {
        id,
        kind: 'TeamPack',
        version: '0.1.0',
        licence: { id: 'Apache-2.0', url: 'https://example.com/license', read: '2026-11-16' },
        hosts: [],
        secrets: [],
        cost: { model: 'local' },
        python: [
          {
            id: env,
            mode: 'host',
            python: '3.14',
            lock: `python/${env}/requirements.lock`,
            licences: `python/${env}/licences.json`,
            memoryGiB,
            serve: { entry: `python/${env}/serve.py` },
          },
        ],
        commands: [
          laddered(
            command,
            rungs.map(({ modelFree, ...r }) => ({ ...r, models: modelFree === true ? [] : [`m-${r.value}`] })),
            env,
          ),
        ],
      },
      {
        'team.json': '{}',
        'designer.json': '{}',
        [`python/${env}/requirements.lock`]: `torch==2.9.0 \\\n  --hash=sha256:${'a'.repeat(64)}\n`,
        [`python/${env}/licences.json`]: JSON.stringify([
          {
            distribution: 'torch',
            version: '2.9.0',
            licence: 'BSD-3-Clause',
            url: 'https://example.com/t',
            read: '2026-11-16',
          },
        ]),
        [`python/${env}/serve.py`]: 'serve',
        ...Object.fromEntries(
          rungs
            .filter((r) => r.modelFree !== true)
            .map((r) => [`catalogue/m-${r.value}.json`, JSON.stringify(hostedEntry(`m-${r.value}`, env))]),
        ),
      },
    );

  // docs/plans/archive/film-crew.md R33, on a host environment's ladder (P3 (v) refused a container environment's rung, whose
  // budget is its own limits): the studio's figures, faked.
  it("a host rung is refused when another host environment's server holds its last rung over its floor, with the exact breakdown in the refusal and the log; one that fits beside it is admitted; and the first is admitted once that server has exited (film-crew R33)", async () => {
    const home = await mkdtemp(join(tmpdir(), 'asha-ladder-held-'));
    // The image environment's floor is 27 (its least rung), the video environment's 199.
    const image = await hostPack(home, 'image_generation', 'images', 27, 'edit', [
      { value: 'small-edit', peakGiB: 27 },
      { value: 'joyai-image-edit', peakGiB: 95.9 },
    ]);
    const video = await hostPack(home, 'video_generation', 'video', 199, 'extend', [
      { value: 'svi', peakGiB: 199 },
      { value: 'vace', peakGiB: 312 },
      // A model-free rung, as video_generation's `cpu`: it loads nothing and leaves the pipeline resident.
      { value: 'cpu', peakGiB: 199, modelFree: true },
    ]);
    const installed = new Map([
      ['image_generation', image],
      ['video_generation', video],
    ]);
    await cache(home, ['m-small-edit', 'm-joyai-image-edit', 'm-svi', 'm-vace']);
    const holdings = new FakeHostHoldings();
    const served: string[] = [];
    const heldDuring: string[][] = [];
    /** The exit code of each call the fake server answers, in order; 0 once they are used up. */
    const exitCodes: number[] = [];
    const t = await setup(
      FIXTURE_RECIPE,
      { tools: [] },
      {
        hwMemsizeBytes: () => 512 * G,
        vmMemoryGiB: 96,
        installed,
        home,
        hostBundlePresent: () => Promise.resolve(true),
        // Every rung is the server's: the install's budget is the launch's own, 325 for video and more for images.
        installBudgetGiB: () => Promise.resolve(500),
        pythonHostEnv: (plugin, envId) =>
          Promise.resolve({
            pack: plugin.manifest.id,
            env: envId,
            venv: '/venv',
            bundle: '/venv/Python.app',
            entry: '/serve.py',
            bundleId: 'fixture.bundle',
            memoryGiB: 4,
            models: [],
          }),
        pythonServer: {
          call: (env, command, args) => {
            served.push(`${env.pack}/${env.env} ${command} ${String(args['pipeline'])}`);
            // What is held while the call runs: its own rung is recorded only after it has returned.
            heldDuring.push(holdings.held().map((h) => `${h.env} ${h.rung}`));
            holdings.answered(`${env.pack}/${env.env}`);
            return Promise.resolve({ exit_code: exitCodes.shift() ?? 0, stdout: '', stderr: '' });
          },
        },
        hostHoldings: holdings,
      },
    );
    // Two chat models, 19 and 41 GiB resident, as the crew's writers' and judges' are.
    const tiny = JSON.parse(await readFile(join(t.root, 'catalogue', 'tiny-model.json'), 'utf8')) as object;
    for (const [id, peak] of [
      ['chat-a', 19],
      ['chat-b', 41],
    ] as const)
      await writeFile(
        join(t.root, 'catalogue', `${id}.json`),
        JSON.stringify({ ...tiny, id, serve: { contextSize: 8_192, residentPeakGiB: peak } }),
      );
    await agreeToLicences(t.home, t.root, installed);
    const dir = join(t.root, 'teams', 'crew');
    await mkdir(dir, { recursive: true });
    // The lead last, as the crew's packs' grants follow its chat members: the launch names each resident in the
    // order first met, so the two chat models come before the environments in every breakdown.
    const members = [
      { name: 'writer', model: 'chat-a', modules: undefined },
      { name: 'judge', model: 'chat-b', modules: undefined },
      { name: 'lead', model: 'chat-a', modules: ['image_generation/edit', 'video_generation/extend'] },
    ];
    await writeFile(
      join(dir, 'team.json'),
      JSON.stringify({
        id: 'crew',
        description: 'A crew.',
        entry: 'lead',
        members: members.map((m) => ({ name: m.name, recipe: `${m.name}.json` })),
      }),
    );
    for (const m of members)
      await writeFile(
        join(dir, `${m.name}.json`),
        JSON.stringify({
          ...FIXTURE_RECIPE,
          id: m.name,
          description: `The ${m.name}.`,
          model: m.model,
          ...(m.modules === undefined ? {} : { modules: m.modules, messageTimeoutMs: 60_000 + TURN_OVERHEAD_MS }),
        }),
      );
    t.connectOnStart();
    const agents = await t.supervisor.launchTeam('crew', t.main, TEAM_SINK);
    // The launch's own budgets, unchanged by anything a server holds: 512 − 4 − 96 − 19 − 41 less the other
    // environment's floor.
    const lead = present(agents[2], 'the lead');
    expect(lead.modules.map((m) => [m.name, m.ladder?.budgetGiB])).toEqual([
      ['image_generation__edit', 153],
      ['video_generation__extend', 325],
    ]);
    const parent = t.delivered();
    const call = (tool: string, pipeline: string) =>
      t.supervisor.moduleCall(t.token(2), { tool, arguments: { pipeline, out: '/channel/' } }, parent);
    const ok = { status: 200, body: { ok: true, result: { exit_code: 0, stdout: '', stderr: '' } } };
    const DETAIL =
      "pipeline vace needs 312 GiB resident; this launch has 256.1 GiB for it (512 GiB less the system's 4, colima's 96, chat-a 19 GiB, chat-b 41 GiB, image_generation/images 27 GiB, image_generation/images running joyai-image-edit 68.9 GiB over its floor)";

    expect(await call('image_generation__edit', 'joyai-image-edit')).toEqual(ok);
    expect(holdings.held()).toEqual([
      {
        env: 'image_generation/images',
        rung: 'joyai-image-edit',
        peakGiB: 95.9,
        floorGiB: 27,
        command: 'edit',
        name: 'joyai-image-edit',
      },
    ]);
    // 325 − (95.9 − 27) = 256.1 < 312: refused, nothing run.
    expect(await call('video_generation__extend', 'vace')).toEqual({
      status: 200,
      body: { ok: false, reason: 'insufficient_resources', detail: DETAIL },
    });
    expect(t.logger.entries.filter((e) => e.event === 'module.insufficient_resources')).toEqual([
      {
        level: 'warn',
        event: 'module.insufficient_resources',
        fields: {
          module: 'video_generation',
          command: 'extend',
          pipeline: 'vace',
          needsGiB: 312,
          hasGiB: 256.1,
          detail: DETAIL,
        },
      },
    ]);
    expect(served).toEqual(['image_generation/images edit joyai-image-edit']);
    // 199 ≤ 256.1: admitted beside it. Its own rung is then held too, and never counted against its own next call.
    expect(await call('video_generation__extend', 'svi')).toEqual(ok);
    expect(holdings.held()).toEqual([
      {
        env: 'image_generation/images',
        rung: 'joyai-image-edit',
        peakGiB: 95.9,
        floorGiB: 27,
        command: 'edit',
        name: 'joyai-image-edit',
      },
      { env: 'video_generation/video', rung: 'svi', peakGiB: 199, floorGiB: 199, command: 'extend', name: 'svi' },
    ]);
    // The image server exits: 325 ≥ 312, admitted; the welcome's offer was never changed.
    holdings.exited('image_generation/images');
    expect(await call('video_generation__extend', 'vace')).toEqual(ok);
    expect(served).toEqual([
      'image_generation/images edit joyai-image-edit',
      'video_generation/video extend svi',
      'video_generation/video extend vace',
    ]);
    // Each call's rung was recorded after it returned, never before: during the first nothing was held, during the
    // second only the image server's, during the third the video server's own earlier rung.
    expect(heldDuring).toEqual([[], ['image_generation/images joyai-image-edit'], ['video_generation/video svi']]);
    expect(holdings.held()).toEqual([
      { env: 'video_generation/video', rung: 'vace', peakGiB: 312, floorGiB: 199, command: 'extend', name: 'vace' },
    ]);
    expect(t.logger.entries.filter((e) => e.event === 'module.insufficient_resources')).toHaveLength(1);
    expect(t.logger.events('error')).toEqual([]);

    // A call refused before it reaches the server — its write path in no root — never loaded its rung: the video
    // server still holds vace, so the image environment's 153 less vace's 113 over its floor is 40, and 95.9 is
    // refused (the short review's R1-DESIGN-001: the refused svi was recorded, and the edit admitted against 153).
    expect(
      await t.supervisor.moduleCall(
        t.token(2),
        { tool: 'video_generation__extend', arguments: { pipeline: 'svi', out: '/roots/none/x' } },
        parent,
      ),
    ).toEqual({
      status: 200,
      body: {
        ok: false,
        reason: 'path_refused',
        detail: 'argument out: /roots/none/x is in no allowed root (its recipe names no root "none")',
      },
    });
    expect(served).toHaveLength(3);
    expect(holdings.held()).toEqual([
      { env: 'video_generation/video', rung: 'vace', peakGiB: 312, floorGiB: 199, command: 'extend', name: 'vace' },
    ]);
    expect(await call('image_generation__edit', 'joyai-image-edit')).toEqual({
      status: 200,
      body: {
        ok: false,
        reason: 'insufficient_resources',
        detail:
          "pipeline joyai-image-edit needs 95.9 GiB resident; this launch has 40 GiB for it (512 GiB less the system's 4, colima's 96, chat-a 19 GiB, chat-b 41 GiB, video_generation/video 199 GiB, video_generation/video running vace 113 GiB over its floor)",
      },
    });
    // Whatever its outcome: a call the server answered with a failing exit code ran there, and its rung is held.
    exitCodes.push(2);
    expect(await call('video_generation__extend', 'svi')).toEqual({
      status: 200,
      body: { ok: true, result: { exit_code: 2, stdout: '', stderr: '' } },
    });
    expect(holdings.held()).toEqual([
      { env: 'video_generation/video', rung: 'svi', peakGiB: 199, floorGiB: 199, command: 'extend', name: 'svi' },
    ]);
    // A model-free rung's call the server answered leaves what it holds as it was (web plan cloud-connect-wake-telemetry
    // R28 as amended 2026-12-06): it loaded nothing, so svi is still the pipeline resident and the one the sample names.
    expect(await call('video_generation__extend', 'cpu')).toEqual(ok);
    expect(served.at(-1)).toBe('video_generation/video extend cpu');
    expect(holdings.held()).toEqual([
      { env: 'video_generation/video', rung: 'svi', peakGiB: 199, floorGiB: 199, command: 'extend', name: 'svi' },
    ]);
  });

  /**
   * The fake server of R25's and R26's cases: a step at 1.5 s, one 0.5 s after (dropped by the rate bound), one 0.6 s
   * after that, then its answer — 2.6 s in all; the step callback kept, to play a line once the call has ended.
   */
  const steppingServer = () => {
    const late: { onStep?: (p: { step: number; total: number }) => void } = {};
    const server: PythonCaller = {
      call: (_env, _command, _args, _dir, _timeoutMs, onStep) => {
        late.onStep = onStep;
        const step = (ms: number, n: number) => {
          vi.setSystemTime(Date.now() + ms);
          onStep?.({ step: n, total: 4 });
        };
        step(1_500, 1);
        step(500, 2);
        step(600, 3);
        return Promise.resolve({ exit_code: 0, stdout: 'GENERATED 64x64 3s\n', stderr: '' });
      },
    };
    return { late, server };
  };

  it("a laddered call's server steps are tool_progress events, at most one a second, none after its tool_done; its first run here carries no estimate, and its time is recorded (R25, R26; A20, A21)", async () => {
    const { late, server } = steppingServer();
    const t = await ladderSetup(64, 51, [], server);
    t.connectOnStart();
    await t.supervisor.launchNew('greeter', t.main, t.quiet);
    const parent = t.delivered();
    const events: WatchEvent[] = [];
    t.main.watchAll((e) => {
      if (e.type === 'tool_start' || e.type === 'tool_progress' || e.type === 'tool_done') events.push(e);
    });
    const begun = Date.now();
    await t.supervisor.moduleCall(
      t.token(),
      { tool: 'pack_test__generate', arguments: { pipeline: 'small', out: '/channel/' } },
      parent,
    );
    // A step line 5 s after the call ended, well past the rate bound: dropped, the call over.
    vi.setSystemTime(Date.now() + 5_000);
    present(late.onStep, "the call's step callback")({ step: 4, total: 4 });
    const at = (ms: number) => new Date(begun + ms).toISOString();
    const call = (present(events[0], 'the start') as ToolStartEvent).call;
    expect(call).toMatch(/^[0-9a-f]{16}$/);
    const ids = { handle: 'greet-1', conversation: 'm2', call, module: 'pack_test', tool: 'generate' };
    expect(events).toEqual([
      // The rung's first run on this host: no estimate — never the studio's benchmark (30 s) — and so none at step 1.
      // Its rung, whole, the model it runs on (image-generation R39).
      {
        type: 'tool_start',
        ...ids,
        summary: 'pipeline small, out /channel/',
        at: at(0),
        firstRunHere: true,
        rung: 'small',
      },
      { type: 'tool_progress', ...ids, step: 1, total: 4, elapsedMs: 1_500, at: at(1_500) },
      // The rate since the first step: 1.1 s ÷ 2 steps × 1 step left.
      { type: 'tool_progress', ...ids, step: 3, total: 4, elapsedMs: 2_600, leftMs: 550, at: at(2_600) },
      { type: 'tool_done', ...ids, at: at(2_600), durationMs: 2_600, outcome: 'ok' },
    ]);
    // Its wall time, tool_start to result, is this host's first time of the rung.
    expect(JSON.parse(await readFile(harnessPaths({ ASHA_HOME: t.home }).timingsFile, 'utf8'))).toEqual({
      modules: { pack_test: { generate: { small: [2_600] } } },
    });
  });

  it("a consequential laddered call's tool_start carries no rung and an empty summary: its arguments stay off the channel (image-generation R42; portal-agent-activity R4)", async () => {
    const { server } = steppingServer();
    // A pack lists no host, so none of its commands is classed consequential (R11); one is consequential by R15: in a
    // recipe granting an untrusted-input tool, a call that reads a local path and carries egress.
    const t = await ladderSetup(64, 51, [], server, undefined, false, ['egress', 'untrusted-input']);
    t.connectOnStart();
    await t.supervisor.launchNew('greeter', t.main, t.quiet);
    const parent = t.delivered();
    const starts: ToolStartEvent[] = [];
    t.main.watchAll((e) => {
      if (e.type === 'tool_start') starts.push(e);
    });
    const response = await t.supervisor.moduleCall(
      t.token(),
      { tool: 'pack_test__generate', arguments: { pipeline: 'small', out: '/channel/', src: '/channel/' } },
      parent,
    );
    if (response.status !== 200 || response.body.ok) throw new Error('expected a held approval');
    // Held: no call is made, so none is told.
    expect(starts).toEqual([]);
    const approved = t.supervisor.approve(response.body.detail.slice('approval '.length));
    if (!approved.ok) throw new Error('expected ok');
    const begun = Date.now();
    expect(await approved.perform()).toEqual({
      ok: true,
      result: { exit_code: 0, stdout: 'GENERATED 64x64 3s\n', stderr: '' },
    });
    const call = present(starts[0], 'the start').call;
    // Whole: no summary, no rung — the rung is the call's `pipeline` argument. Its timing hint stays (L6, debt).
    expect(starts).toEqual([
      {
        type: 'tool_start',
        handle: 'greet-1',
        conversation: 'm2',
        call,
        module: 'pack_test',
        tool: 'generate',
        summary: '',
        at: new Date(begun).toISOString(),
        firstRunHere: true,
      },
    ]);
  });

  it("a rung that has run here carries this host's estimate: the next call's tool_start the median, its first step that estimate's share (R26; A21)", async () => {
    const { server } = steppingServer();
    const t = await ladderSetup(64, 51, [], server);
    // Two earlier runs here, 2 s and 5 s: with this call's 2.6 s their median is 2.6, about 3 s.
    await writeFile(
      harnessPaths({ ASHA_HOME: t.home }).timingsFile,
      JSON.stringify({ modules: { pack_test: { generate: { small: [2_000, 5_000] } } } }),
    );
    t.connectOnStart();
    await t.supervisor.launchNew('greeter', t.main, t.quiet);
    const parent = t.delivered();
    const events: WatchEvent[] = [];
    t.main.watchAll((e) => {
      if (e.type === 'tool_start' || e.type === 'tool_progress') events.push(e);
    });
    const call = () =>
      t.supervisor.moduleCall(
        t.token(),
        { tool: 'pack_test__generate', arguments: { pipeline: 'small', out: '/channel/' } },
        parent,
      );
    await call();
    await call();
    const starts = events.filter((e) => e.type === 'tool_start').map((e) => [e.estimateSeconds, e.firstRunHere]);
    const firstSteps = events
      .filter((e): e is ToolProgressEvent => e.type === 'tool_progress' && e.step === 1)
      .map((e) => e.leftMs);
    // The median of 2 and 5 s is 3.5, rounded to 4; then of 2, 5 and 2.6 s, 2.6, rounded to 3.
    expect([starts, firstSteps]).toEqual([
      [
        [4, undefined],
        [3, undefined],
      ],
      [3_000, 2_250],
    ]);
    expect(JSON.parse(await readFile(harnessPaths({ ASHA_HOME: t.home }).timingsFile, 'utf8'))).toEqual({
      modules: { pack_test: { generate: { small: [2_000, 5_000, 2_600, 2_600] } } },
    });
  });

  it("the offer carries each rung's time on this host and the runs it is from, beside the benchmark; a rung not run here, the benchmark alone (R26; A21)", async () => {
    const t = await ladderSetup(64, 51);
    await writeFile(
      harnessPaths({ ASHA_HOME: t.home }).timingsFile,
      JSON.stringify({
        modules: {
          pack_test: { generate: { mid: [61_000, 59_000, 75_000] }, edit: { esmall: [12_400] } },
          other_pack: { generate: { small: [1_000] } },
        },
      }),
    );
    t.connectOnStart();
    const agent = await t.supervisor.launchNew('greeter', t.main, t.quiet);
    const times = (command: string) =>
      present(agent.modules.find((m) => m.name === `pack_test__${command}`)?.ladder, command).rungs.map((r) => [
        r.value,
        r.benchmarkSeconds,
        r.hostSeconds,
        r.hostRuns,
      ]);
    expect([times('generate'), times('edit')]).toEqual([
      [
        ['small', 30, undefined, undefined],
        ['mid', 30, 61, 3],
        ['big', 30, undefined, undefined],
      ],
      [['esmall', 30, 12, 1]],
    ]);
    expect(t.logger.events('error')).toEqual([]);
  });

  it('a timings file that does not parse is logged at error, never read as empty: the launch offers no host time, the call no estimate, and it is left as it was (R26; A21)', async () => {
    const { server } = steppingServer();
    const t = await ladderSetup(64, 51, [], server);
    const file = harnessPaths({ ASHA_HOME: t.home }).timingsFile;
    await writeFile(file, '{"modules": ');
    t.connectOnStart();
    const agent = await t.supervisor.launchNew('greeter', t.main, t.quiet);
    expect(
      agent.modules.flatMap((m) => m.ladder?.rungs.filter((r) => 'hostSeconds' in r || 'hostRuns' in r) ?? []),
    ).toEqual([]);
    const parent = t.delivered();
    const starts: ToolStartEvent[] = [];
    t.main.watchAll((e) => {
      if (e.type === 'tool_start') starts.push(e);
    });
    const response = await t.supervisor.moduleCall(
      t.token(),
      { tool: 'pack_test__generate', arguments: { pipeline: 'small', out: '/channel/' } },
      parent,
    );
    // The call itself is untouched: it ran and answered ok.
    expect([response.status, 'ok' in response.body && response.body.ok]).toEqual([200, true]);
    expect(starts.map((e) => [e.estimateSeconds, e.firstRunHere])).toEqual([[undefined, true]]);
    expect(await readFile(file, 'utf8')).toBe('{"modules": ');
    // Each read is said where it happened: the launch's two laddered commands, the call's estimate, its record.
    expect(
      t.logger.entries
        .filter((e) => e.level === 'error')
        .map((e) => [e.event, e.fields['file'], (e.fields['error'] as Error).message]),
    ).toEqual(
      [
        'module.timings_unreadable',
        'module.timings_unreadable',
        'module.timings_unreadable',
        'module.timing_unrecorded',
      ].map((event) => [
        event,
        file,
        `${file} does not parse as the rung timings' file: this host's times are not read or recorded until it is repaired or removed`,
      ]),
    );
  });

  it("a call naming a rung whose models are not here is refused module_unavailable with R6's detail, and nothing runs", async () => {
    const t = await ladderSetup(64, 51, ['m-mid']);
    t.connectOnStart();
    await t.supervisor.launchNew('greeter', t.main, t.quiet);
    const response = await t.supervisor.moduleCall(
      t.token(),
      { tool: 'pack_test__generate', arguments: { pipeline: 'mid', out: '/channel/' } },
      t.delivered(),
    );
    expect(response).toEqual({
      status: 200,
      body: {
        ok: false,
        reason: 'module_unavailable',
        detail: "pipeline mid's models are not downloaded on this machine; restart the daemon to install them",
      },
    });
    expect([t.logger.entries.filter((e) => e.event.startsWith('module.')), t.hostEnvs]).toEqual([
      [
        {
          level: 'warn',
          event: 'module.pipeline_not_downloaded',
          fields: { module: 'pack_test', command: 'generate', pipeline: 'mid' },
        },
      ],
      [],
    ]);
  });
});

describe('the model exchange the transcript gets (docs/plans/archive/inspectable-logs.md R2, A2)', () => {
  async function exchanged(script: Parameters<typeof sseResponse>[0]): Promise<{
    readonly recorded: ModelExchange[];
    readonly response: unknown;
    /** The call's `asha.chat` span id: the exchange's `call` (R2). */
    readonly chatSpan: string;
  }> {
    const recorded: ModelExchange[] = [];
    const transcript: TranscriptSink = {
      channelEvent: () => undefined,
      conversationEnded: () => undefined,
      modelExchange: (exchange) => recorded.push(exchange),
      moduleCall: () => undefined,
    };
    const t = await setup(FIXTURE_RECIPE, { tools: [] }, { transcript });
    t.connectOnStart();
    await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    (t.supervisor as unknown as { props: { fetch: typeof fetch } }).props.fetch = llamaServer(() =>
      sseResponse(script),
    ).fetch;
    const response = await t.supervisor.chat(
      t.token(),
      {
        messages: [
          { role: 'system', content: 'You greet.' },
          { role: 'user', content: 'hi' },
        ],
        maxTokens: 8,
      },
      t.delivered(),
      OPEN,
    );
    await storeSettled();
    const chatSpan = present(
      t.spans.find((r) => r.name === 'asha.chat'),
      "span named 'asha.chat'",
    ).spanId;
    return { recorded, response, chatSpan };
  }

  it('a chat refused before the model is called is not an exchange: nothing recorded (R2)', async () => {
    const recorded: ModelExchange[] = [];
    const transcript: TranscriptSink = {
      channelEvent: () => undefined,
      conversationEnded: () => undefined,
      modelExchange: (exchange) => recorded.push(exchange),
      moduleCall: () => undefined,
    };
    const t = await setup(FIXTURE_RECIPE, { tools: [] }, { transcript });
    t.connectOnStart();
    await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    const refused = (body: unknown) => t.supervisor.chat(t.token(), body, t.delivered(), OPEN);
    await expect(refused({ messages: [], maxTokens: 8 })).rejects.toThrow(
      new AgentRequestInvalid('messages must be a non-empty array'),
    );
    await expect(refused({ messages: [{ role: 'user', content: 'hi' }], maxTokens: 0 })).rejects.toThrow(
      new AgentRequestInvalid(`maxTokens must be an integer in 1..${String(DEFAULT_MAX_TOKENS)}`),
    );
    await expect(
      refused({
        messages: [{ role: 'user', content: 'hi' }],
        maxTokens: 8,
        tools: [
          {
            type: 'function',
            function: { name: 'write_file', description: 'x', parameters: { type: 'object', properties: {} } },
          },
        ],
      }),
    ).rejects.toThrow(
      new AgentRequestInvalid(
        'tools "write_file" are not among greet-1\'s channel, selected, granted and answer tools',
      ),
    );
    await storeSettled();
    expect(recorded).toEqual([]);
    expect(t.modelFetch.requests).toEqual([]);
  });

  it("gives its conversation's thread to the exchange, and none when the conversation has none (chat step 11, R53)", async () => {
    const recorded: ModelExchange[] = [];
    const transcript: TranscriptSink = {
      channelEvent: () => undefined,
      conversationEnded: () => undefined,
      modelExchange: (exchange) => recorded.push(exchange),
      moduleCall: () => undefined,
    };
    const t = await setup(FIXTURE_RECIPE, { tools: [] }, { transcript });
    t.connectOnStart();
    await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    (t.supervisor as unknown as { props: { fetch: typeof fetch } }).props.fetch = llamaServer(() =>
      sseResponse({ content: ['hello'] }),
    ).fetch;
    const chat = async (thread: string | undefined) => {
      const input = t.main.postToConversation({
        from: 'user-1',
        kind: 'input',
        text: 'hi',
        ...(thread === undefined ? {} : { thread }),
      });
      const parent = { traceId: traceIdFor(input.conversation), spanId: 'c'.repeat(16) };
      await t.supervisor.chat(t.token(), { messages: [{ role: 'user', content: 'hi' }], maxTokens: 8 }, parent, OPEN);
      return input.conversation;
    };
    const threaded = await chat('week-42');
    const plain = await chat(undefined);
    await storeSettled();
    expect(recorded.map((e) => [e.conversation, e.thread])).toEqual([
      [threaded, 'week-42'],
      [plain, undefined],
    ]);
    expect('thread' in present(recorded[1], 'the second exchange')).toBe(false);
  });

  const IDS = {
    channel: 'main',
    conversation: 'm2',
    user: 'user-1',
    handle: 'greet-1',
    recipe: 'greeter',
    model: 'tiny-model',
  };
  const REQUEST = {
    messages: [
      { role: 'system', content: 'You greet.' },
      { role: 'user', content: 'hi' },
    ],
    maxTokens: 8,
  };

  it('an answered call: its request, the streamed thinking and a <think> block joined, its text unchanged, finish reason and tokens', async () => {
    const { recorded, response, chatSpan } = await exchanged({
      reasoning: ['weighing ', 'it'],
      content: ['<think>still</think>', 'hello'],
      usage: { prompt_tokens: 30, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 10 } },
    });
    expect(response).toEqual({ ok: true, text: '<think>still</think>hello', toolCalls: [] });
    expect(recorded).toEqual([
      {
        ...IDS,
        call: chatSpan,
        request: REQUEST,
        response: {
          ok: true,
          text: '<think>still</think>hello',
          thinking: 'weighing it\n\nstill',
          toolCalls: [],
          finishReason: 'stop',
        },
        tokens: { prompt: 30, completion: 4, cached: 10 },
        ms: 0,
      },
    ]);
  });

  it('a failed call: its reason and detail, the text, thinking and tool arguments streamed before it, and the finish reason', async () => {
    const { recorded, response, chatSpan } = await exchanged({
      reasoning: ['hmm'],
      content: ['part'],
      toolCalls: [{ id: 'c1', name: 'reply', fragments: ['{"text":', '"He'] }],
      finishReason: 'length',
    });
    // The half-written arguments fail the stream before its length does: bad_response, naming them.
    expect(response).toEqual({
      ok: false,
      reason: 'bad_response',
      detail: 'tool call reply has arguments that are not JSON: {"text":"He',
    });
    expect(recorded).toEqual([
      {
        ...IDS,
        call: chatSpan,
        request: REQUEST,
        response: {
          ok: false,
          reason: 'bad_response',
          detail: 'tool call reply has arguments that are not JSON: {"text":"He',
          text: 'part',
          thinking: 'hmm',
          toolArgs: [{ name: 'reply', arguments: '{"text":"He' }],
          finishReason: 'length',
        },
        tokens: { prompt: 42, completion: 7, cached: 40 },
        ms: 0,
      },
    ]);
  });
});

describe('a model ladder at a launch (docs/plans/archive/model-ladder.md R4, R5, R7, R8; A5, A7, A8)', () => {
  const RUNGS = [
    { model: 'big-model', peakGiB: 340, passed: true },
    { model: 'mid-model', peakGiB: 41, passed: true },
    { model: 'small-model', peakGiB: 20, passed: true },
  ];
  const CHOSEN = 'coding: mid-model (rung 2 of 3, 41 GiB of 83 GiB); skipped big-model (needs 340 GiB)';
  const G = 2 ** 30;
  const LADDERED = { ...FIXTURE_RECIPE, model: undefined, modelLadder: 'coding' };
  const TEAM_SINK = {
    member: () => undefined,
    phase: () => undefined,
    announced: () => undefined,
    launched: () => undefined,
    teamLaunched: () => undefined,
    resent: () => undefined,
  };

  /** A 96 GiB machine with a VM of 9 (83 GiB for a rung, A4's second machine) whose greeter names ladder coding; agreed unless `agree` is false. */
  async function laddered(agree = true, llamaServerVersion?: () => Promise<LlamaServerVersion>) {
    const t = await setup(
      { ...FIXTURE_RECIPE },
      { tools: [] },
      {
        hwMemsizeBytes: () => 96 * G,
        vmMemoryGiB: 9,
        ...(llamaServerVersion === undefined ? {} : { llamaServerVersion }),
      },
    );
    await writeFixtureLadder(t.root, 'coding', RUNGS);
    await writeFile(join(t.root, 'recipes', 'greeter.json'), JSON.stringify(LADDERED));
    if (agree) await agreeToLicences(t.home, t.root);
    return t;
  }
  const ladderRecords = (t: Awaited<ReturnType<typeof setup>>) =>
    t.logger.entries.filter((e) => e.event.startsWith('ladder.'));

  it('model_ladder: the choice said first, before any licence check or model phase, logged ladder.chosen, and served', async () => {
    const t = await laddered();
    t.connectOnStart();
    const agent = await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    expect(t.phases[0]).toEqual(['model_ladder', CHOSEN]);
    expect(t.phases.findIndex(([p]) => p === 'model')).toBeGreaterThan(0);
    expect([agent.recipe.model, agent.recipe.ladder]).toEqual([
      'mid-model',
      { id: 'coding', rung: 2, rungs: 3, forced: false },
    ]);
    expect(t.modelServer.served).toEqual(['mid-model']);
    expect(ladderRecords(t)).toEqual([
      {
        level: 'info',
        event: 'ladder.chosen',
        fields: {
          ladder: 'coding',
          model: 'mid-model',
          rung: 2,
          rungs: 3,
          peakGiB: 41,
          budgetGiB: 83,
          skipped: ['big-model (needs 340 GiB)'],
        },
      },
    ]);
  });

  it('a forced rung (rung=) is taken and logged ladder.forced at warn; one that does not fit is refused (R9)', async () => {
    const t = await laddered();
    t.connectOnStart();
    const agent = await t.supervisor.launchNew('greeter', t.main, t.sink, { coding: 'mid-model' });
    expect(agent.recipe.ladder).toEqual({ id: 'coding', rung: 2, rungs: 3, forced: true });
    expect(t.phases[0]).toEqual(['model_ladder', 'coding: mid-model (rung 2 of 3, 41 GiB of 83 GiB), forced']);
    expect(ladderRecords(t).map((e) => [e.level, e.event])).toEqual([['warn', 'ladder.forced']]);
    const error = await t.supervisor
      .launchNew('greeter', t.main, t.sink, { coding: 'big-model' })
      .catch((e: unknown) => e);
    expect((error as Error).message).toBe(
      `${join(t.root, 'ladders', 'coding.json')}: no rung of model ladder coding fits this machine: big-model, the least of them, needs 340 GiB resident and this launch has 83 GiB for it (96 GiB less the system's 4, colima's 9)`,
    );
  });

  it('a ladder three members name holds one resident server, the chosen rung, each member on it', async () => {
    const t = await laddered();
    const dir = join(t.root, 'teams', 'crew');
    await mkdir(dir, { recursive: true });
    const names = ['lead', 'coder', 'reviewer'];
    await writeFile(
      join(dir, 'team.json'),
      JSON.stringify({
        id: 'crew',
        description: 'A crew.',
        entry: 'lead',
        members: names.map((name) => ({ name, recipe: `${name}.json` })),
      }),
    );
    for (const name of names)
      await writeFile(
        join(dir, `${name}.json`),
        JSON.stringify({ ...LADDERED, id: name, description: `The ${name}.` }),
      );
    t.connectOnStart();
    const agents = await t.supervisor.launchTeam('crew', t.main, TEAM_SINK);
    expect(agents.map((a) => a.recipe.model)).toEqual(['mid-model', 'mid-model', 'mid-model']);
    // One server for the three: started once, the later members' asks finding it live.
    expect([...t.modelServer.servers]).toEqual([['mid-model', 1]]);
    expect(ladderRecords(t).map((e) => e.event)).toEqual(['ladder.chosen']);
  });

  it("a home that has not agreed to the chosen rung's licence is refused, naming it, after the choice is said", async () => {
    const t = await laddered(false);
    t.connectOnStart();
    const error = await t.supervisor.ensureOnline('greeter', t.main, t.sink).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LicencesNotAgreed);
    // Round 2's R2-ASR-001: the whole message, which names only the mid-model's licence.
    expect((error as Error).message).toBe(
      'licences not agreed: apache-2.0 (mid-model): launch from the portal or a terminal to agree, or add --accept-all-licenses',
    );
    expect(t.phases[0]).toEqual(['model_ladder', CHOSEN]);
    expect(t.runtime.starts).toEqual([]);
  });

  it("output figure (R28, A27): a laddered recipe naming no maxTokens is given its rung's 50,000 at a 65,536 window in the welcome, chatBounds and each call's bound; a fixed one keeps 4,096", async () => {
    const t = await setup({ ...FIXTURE_RECIPE }, { tools: [] }, { hwMemsizeBytes: () => 96 * G, vmMemoryGiB: 9 });
    const output = {
      tokens: 50_000,
      stated: 50_000,
      source: 'https://huggingface.co/fixture/mid-model',
      verified: '2026-11-27',
    };
    await writeFixtureLadder(t.root, 'coding', [
      RUNGS[0] as (typeof RUNGS)[number],
      {
        model: 'mid-model',
        peakGiB: 41,
        passed: true,
        serve: { contextSize: 65_536, trainedContext: 131_072, contextReason: 'a fixture window', output },
      },
      RUNGS[2] as (typeof RUNGS)[number],
    ]);
    await writeFile(join(t.root, 'recipes', 'greeter.json'), JSON.stringify(LADDERED));
    await agreeToLicences(t.home, t.root);
    t.connectOnStart();
    const agent = await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    expect([agent.recipe.model, agent.recipe.maxTokens, agent.maxTokens]).toEqual(['mid-model', 50_000, 50_000]);
    expect(t.supervisor.chatBounds(t.token())).toEqual({ model: 'mid-model', maxTokens: 50_000, thinking: false });
    const ask = (maxTokens: number) =>
      t.supervisor.chat(t.token(), { messages: [{ role: 'user', content: 'hi' }], maxTokens }, t.delivered(), OPEN);
    expect(await ask(50_001).catch((e: unknown) => e)).toStrictEqual(
      new AgentRequestInvalid('maxTokens must be an integer in 1..50000'),
    );
    expect(t.modelFetch.requests).toEqual([]);
    expect(await ask(49_999)).toMatchObject({ ok: true });
    expect(await ask(50_000)).toMatchObject({ ok: true });
    await storeSettled();
    expect(
      t.modelFetch
        .bodies()
        .filter((b) => 'max_tokens' in (b as object))
        .map((b) => (b as { max_tokens: number }).max_tokens),
    ).toEqual([49_999, 50_000]);
    // A fixed-model recipe naming none still gets DEFAULT_MAX_TOKENS.
    const fixed = await setup();
    fixed.connectOnStart();
    const plain = await fixed.supervisor.ensureOnline('greeter', fixed.main, fixed.sink);
    expect([plain.maxTokens, fixed.supervisor.chatBounds(fixed.token()).maxTokens]).toEqual([
      undefined,
      DEFAULT_MAX_TOKENS,
    ]);
  });

  it('llama.cpp version: an older one refuses the launch before any licence check or container, no lower rung tried; a newer one notes it and goes on (R7; A25)', async () => {
    const older = await laddered(false, () =>
      Promise.resolve({ ok: true, line: 'version: 0.5.0 (build 11146, commit 7fe450e19)', version: [0, 5, 0] }),
    );
    older.connectOnStart();
    const error = await older.supervisor.ensureOnline('greeter', older.main, older.sink).catch((e: unknown) => e);
    // The home agreed to nothing: a licence check would have refused LicencesNotAgreed instead.
    expect(error).toBeInstanceOf(ModuleRefused);
    expect((error as Error).message).toBe(
      `${join(older.root, 'ladders', 'coding.json')}: model ladder coding: mid-model passed evals/coding-team with llama.cpp 0.7.0; this machine has llama.cpp 0.5.0, which is older`,
    );
    expect(ladderRecords(older).map((e) => [e.level, e.event])).toEqual([['warn', 'ladder.engine_older']]);
    expect([older.runtime.starts, older.modelServer.served]).toEqual([[], []]);

    const newer = await laddered(true, () =>
      Promise.resolve({ ok: true, line: 'version: 0.10.0 (build 13000, commit 0123abcde)', version: [0, 10, 0] }),
    );
    newer.connectOnStart();
    await newer.supervisor.ensureOnline('greeter', newer.main, newer.sink);
    expect(newer.phases[0]).toEqual([
      'model_ladder',
      `${CHOSEN}; evaluated with llama.cpp 0.7.0, served here with the newer 0.10.0`,
    ]);
    expect(ladderRecords(newer).map((e) => [e.level, e.event])).toEqual([
      ['warn', 'ladder.engine_newer'],
      ['info', 'ladder.chosen'],
    ]);
  });

  it('look_at on a chosen rung that pins no mmproj is refused as for a fixed model, naming the rung', async () => {
    const t = await laddered();
    await writeFile(join(t.root, 'recipes', 'greeter.json'), JSON.stringify({ ...LADDERED, tools: ['look_at'] }));
    t.connectOnStart();
    const error = await t.supervisor.ensureOnline('greeter', t.main, t.sink).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ModuleRefused);
    expect((error as Error).message).toBe(
      `${join(t.root, 'recipes', 'greeter.json')}: it selects look_at, and its model mid-model pins no mmproj (docs/plans/archive/nonneural-3d-modeler.md R10)`,
    );
    expect([t.runtime.starts, t.modelServer.served]).toEqual([[], []]);
  });

  it('a machine no rung fits: ladder.no_rung at warn, ModuleRefused naming the ladder file, nothing started or served', async () => {
    const t = await setup({ ...FIXTURE_RECIPE }, { tools: [] }, { hwMemsizeBytes: () => 24 * G, vmMemoryGiB: 9 });
    await writeFixtureLadder(t.root, 'coding', RUNGS);
    await writeFile(join(t.root, 'recipes', 'greeter.json'), JSON.stringify(LADDERED));
    await agreeToLicences(t.home, t.root);
    t.connectOnStart();
    const error = await t.supervisor.ensureOnline('greeter', t.main, t.sink).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ModuleRefused);
    expect((error as Error).message).toMatch(
      new RegExp(
        `^${join(t.root, 'ladders', 'coding.json').replaceAll(/[.*+?^${}()|[\]\\/]/g, '\\$&')}: no rung of model ladder coding fits`,
      ),
    );
    expect(ladderRecords(t).map((e) => [e.level, e.event])).toEqual([['warn', 'ladder.no_rung']]);
    expect([t.runtime.starts, t.modelServer.served]).toEqual([[], []]);
  });

  /** A saved pointer for greeter on main naming `model` of ladder coding, as an earlier run's checkpoint left it (R8). */
  async function savedOn(t: Awaited<ReturnType<typeof setup>>, model: string): Promise<void> {
    await writeFile(join(t.root, 'recipes', 'greeter.json'), JSON.stringify({ ...LADDERED, persist: ['workspace'] }));
    const { state } = (t.supervisor as unknown as { props: { state: StateStore } }).props;
    const saved = await state.begin(state.agentDir({ channel: 'main', team: null, name: 'greeter' }));
    await saved.promote<AgentPointer>(
      {
        kind: 'agent',
        recipe: 'greeter',
        image: 'greeter-image',
        source: 's',
        schema: 'none',
        lastDelivery: null,
        handle: 'greeter-1',
        ladder: { id: 'coding', model },
      },
      'main/-/greeter',
    );
  }
  const RESUMED = 'coding: small-model (rung 3 of 3, 20 GiB of 83 GiB)';
  const RESUMED_RECORD = {
    level: 'info',
    event: 'ladder.chosen',
    fields: { ladder: 'coding', model: 'small-model', rung: 3, rungs: 3, peakGiB: 20, budgetGiB: 83, skipped: [] },
  };

  it("a launch takes the rung its agent's saved pointer names in place of the walk, said and logged as chosen (R8)", async () => {
    const t = await laddered();
    await savedOn(t, 'small-model');
    t.connectOnStart();
    const agent = await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    expect([agent.recipe.model, agent.recipe.ladder]).toEqual([
      'small-model',
      { id: 'coding', rung: 3, rungs: 3, forced: false },
    ]);
    expect(t.phases[0]).toEqual(['model_ladder', RESUMED]);
    expect(ladderRecords(t)).toEqual([RESUMED_RECORD]);
    expect(t.modelServer.served).toEqual(['small-model']);
  });

  // The short review's R1-DESIGN-003: the space before a message's own launch resolves the rung that launch resumes.
  it("prepareSpace resolves the rung the agent's saved pointer names, as the message's launch after it does (R8)", async () => {
    const t = await laddered();
    await savedOn(t, 'small-model');
    const phases: [string, string][] = [];
    await t.supervisor.prepareSpace(t.main, 'greeter', { phase: (p, d) => phases.push([p, d]) });
    expect(phases[0]).toEqual(['model_ladder', RESUMED]);
    expect(ladderRecords(t)).toEqual([RESUMED_RECORD]);
    expect(t.runtime.starts).toEqual([]);
  });

  it("prepareSpace in a home that has not agreed asks for the saved rung's licence, not the walk's (R8)", async () => {
    const t = await laddered(false);
    await savedOn(t, 'small-model');
    const error = await t.supervisor
      .prepareSpace(t.main, 'greeter', { phase: () => undefined })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LicencesNotAgreed);
    // Round 2's R2-ASR-001: the whole message, which names only the small-model's licence.
    expect((error as Error).message).toBe(
      'licences not agreed: apache-2.0 (small-model): launch from the portal or a terminal to agree, or add --accept-all-licenses',
    );
  });

  it('rungs reach the resolution through ensureOnline and prepareSpace: the forced rung said and logged ladder.forced (R9)', async () => {
    const forced = 'coding: small-model (rung 3 of 3, 20 GiB of 83 GiB), forced';
    const FORCED_RECORD = {
      level: 'warn',
      event: 'ladder.forced',
      fields: {
        ladder: 'coding',
        model: 'small-model',
        rung: 3,
        rungs: 3,
        peakGiB: 20,
        budgetGiB: 83,
        skipped: [],
      },
    };
    const online = await laddered();
    online.connectOnStart();
    const agent = await online.supervisor.ensureOnline('greeter', online.main, online.sink, { coding: 'small-model' });
    expect([agent.recipe.model, agent.recipe.ladder]).toEqual([
      'small-model',
      { id: 'coding', rung: 3, rungs: 3, forced: true },
    ]);
    expect(online.phases[0]).toEqual(['model_ladder', forced]);
    expect(ladderRecords(online)).toEqual([FORCED_RECORD]);

    const space = await laddered();
    const phases: [string, string][] = [];
    await space.supervisor.prepareSpace(
      space.main,
      'greeter',
      { phase: (p, d) => phases.push([p, d]) },
      {
        coding: 'small-model',
      },
    );
    expect(phases[0]).toEqual(['model_ladder', forced]);
    expect(ladderRecords(space)).toEqual([FORCED_RECORD]);
  });

  it('the ladder is chosen once: a model server that does not start fails the launch with its own error, no lower rung tried', async () => {
    const t = await laddered();
    const failure = new Error('llama-server did not become ready');
    t.modelServer.startFailure = failure;
    t.connectOnStart();
    const error = await t.supervisor.ensureOnline('greeter', t.main, t.sink).catch((e: unknown) => e);
    expect(error).toBe(failure);
    expect(ladderRecords(t).map((e) => e.event)).toEqual(['ladder.chosen']);
    expect(t.modelServer.served).toEqual([]);
  });
});

// docs/plans/archive/coding-agent.md R13, R14, A9, A14: a recipe on a folder image with loopTools names its folderTask; its
// container is given the task's memory and CPUs, its welcome carries the task; a launch whose task does not fit the VM,
// or whose image is not a loop folder image, is refused before anything starts.
describe("a recipe's datasets key at launch (model-training-team R20)", () => {
  it('refuses datasets: true on an image that is not scripted before any container starts, and launches it on one that is', async () => {
    const DATASETS = { ...FIXTURE_RECIPE, datasets: true } as typeof FIXTURE_RECIPE;
    const model = await setup(DATASETS, { tools: [] });
    await expect(model.supervisor.ensureOnline('greeter', model.main, model.quiet)).rejects.toThrow(
      'recipes/greeter.json: datasets is only for a recipe whose image says "scripted": true; image "greeter-image" does not: no model is offered the dataset routes (docs/plans/archive/model-training-team.md R20)',
    );
    expect(model.runtime.starts).toEqual([]);
    const scripted = await setup(DATASETS, { tools: [], scripted: true });
    scripted.connectOnStart();
    await scripted.supervisor.ensureOnline('greeter', scripted.main, scripted.quiet);
    expect(scripted.runtime.starts).toHaveLength(1);
  });
});

// The web repository's plan stage-e2e.md, G3: a recipe that names no model launches only on a scripted image, and
// then fetches, builds and serves none; its agent's chat calls are refused, naming the recipe.
describe('a recipe that names no model (stage-e2e G3)', () => {
  const NO_MODEL_RECIPE = Object.fromEntries(
    Object.entries(FIXTURE_RECIPE).filter(([key]) => key !== 'model'),
  ) as unknown as typeof FIXTURE_RECIPE;

  it('is refused on an image that is not scripted, before any container starts or model is fetched', async () => {
    const t = await setup(NO_MODEL_RECIPE, { tools: [] });
    await expect(t.supervisor.ensureOnline('greeter', t.main, t.quiet)).rejects.toStrictEqual(
      new ModuleRefused(
        `${join(t.root, 'recipes', 'greeter.json')}: it names no model, and its image greeter-image is not scripted: only a scripted image's agent, which makes no chat call, may run with none`,
      ),
    );
    expect([t.runtime.starts, t.store.ensured, t.modelServer.served]).toEqual([[], [], []]);
  });

  it('launches on a scripted image with no model fetched or served, and shows its model as none', async () => {
    const t = await setup(NO_MODEL_RECIPE, { tools: [], scripted: true });
    t.connectOnStart();
    const agent = await t.supervisor.ensureOnline('greeter', t.main, t.sink);
    expect([agent.recipe.model, agent.recipe.ladder]).toEqual([null, null]);
    expect([t.runtime.starts.length, t.store.ensured, t.modelServer.served]).toEqual([1, [], []]);
    expect(t.phases.filter(([phase]) => phase === 'model' || phase === 'model_server')).toEqual([]);
    expect(agent.contextSize).toBeUndefined();
    expect(t.supervisor.telemetryAgents(t.main).map((a) => a.model)).toEqual(['none']);
  });

  it("refuses its agent's chat call and its chat bounds, naming the recipe, and asks no model", async () => {
    const t = await setup(NO_MODEL_RECIPE, { tools: [], scripted: true });
    t.connectOnStart();
    await t.supervisor.ensureOnline('greeter', t.main, t.quiet);
    const refusal = new AgentRequestInvalid('recipe greeter names no model: its agent makes no chat call');
    await expect(
      t.supervisor.chat(t.token(), { messages: [{ role: 'user', content: 'hi' }] }, t.delivered(), OPEN),
    ).rejects.toStrictEqual(refusal);
    expect(() => t.supervisor.chatBounds(t.token())).toThrow(refusal);
    expect([t.modelFetch.requests, t.store.ensured, t.modelServer.served]).toEqual([[], [], []]);
  });
});

describe('a folder task at launch (coding-agent R13, R14)', () => {
  const TASK = { callLimit: 2, opencodeBoundMs: 60_000, memoryGiB: 2, cpus: 1 };
  const LOOP_IMAGE = { tools: [], folder: true, loopTools: [{ name: 'read', class: 'files' }] };
  const CODER = {
    ...FIXTURE_RECIPE,
    messageTimeoutMs: 60_000 + 1_890_000,
    folderTask: TASK,
  } as typeof FIXTURE_RECIPE;
  /** A gate whose every launch has the folder /u/repo, held and released as asked (coding-agent R10). */
  const OPEN_GATE: NonNullable<AgentSupervisorProps['folders']> = {
    check: () => Promise.resolve({ ok: true, folder: '/u/repo' }),
    hold: () => Promise.resolve({ ok: true, folder: '/u/repo', release: () => undefined }),
  };

  it("starts the container with the task's memory and CPUs, and the welcome carries the task", async () => {
    const t = await setup(CODER, LOOP_IMAGE, { folders: OPEN_GATE });
    // A folder image stages its opencode.json (coding-agent R8).
    await writeFile(join(t.root, 'images', 'greeter-image', 'opencode.json'), '{}\n');
    let welcome: unknown;
    t.runtime.onStart = (spec) => {
      queueMicrotask(() => {
        const token = present(spec.env['ASHA_AGENT_TOKEN'], 'ASHA_AGENT_TOKEN env var');
        welcome = t.supervisor.connect(token, 'greet', () => undefined);
        t.supervisor.post(token, { kind: 'status', text: 'Hi' });
      });
    };
    await t.supervisor.ensureOnline('greeter', t.main, t.quiet);
    expect(t.runtime.starts.map((s) => s.folder)).toEqual([{ memoryGiB: 2, cpus: 1 }]);
    // The container's environment whole (coding-agent R6, A9): the daemon's own address, the run's token and the host's
    // time zone (time-zone.ts), and no model server's address, port or key.
    const start = present(t.runtime.starts[0], 't.runtime.starts[0]');
    // The token is the run's own, issued at random: 32 bytes of hex, the one the supervisor holds for this agent.
    const issued = present(start.env['ASHA_AGENT_TOKEN'], 'the token');
    expect(issued).toMatch(/^[0-9a-f]{64}$/);
    expect(t.supervisor.isAgentToken(issued)).toBe(true);
    expect(start.env).toStrictEqual({
      ASHA_URL: 'http://host.test:4321',
      ASHA_AGENT_TOKEN: issued,
      TZ: new Intl.DateTimeFormat('en-US').resolvedOptions().timeZone,
    });
    const container = start.name;
    // The welcome whole: the task beside the context size and the model's two silence bounds, the gateway's for an
    // entry naming neither (coding-agent R4), no chatTimeoutMs, and the recipe carrying the task too.
    expect(welcome).toStrictEqual({
      channel: 'main',
      container,
      handle: 'greet-1',
      contextSize: 8_192,
      firstChunkBoundMs: 102_000,
      idleBoundMs: 33_000,
      folderTask: TASK,
      guidance: [],
      modules: [],
      tools: [],
      logFile: join(t.home, 'logs', 'agents', `${container}.log`),
      image: {
        dir: join(t.root, 'images', 'greeter-image'),
        name: 'greeter-image',
        repository: 'asha-image-greeter-image',
        manifest: {
          answerTools: [],
          eraseUser: false,
          folder: true,
          keepsMemory: false,
          loopTools: [{ name: 'read', class: 'files' }],
          stateSchema: null,
          tools: [],
        },
      },
      recipe: {
        id: 'greeter',
        image: 'greeter-image',
        description: 'Greets whoever asks.',
        prompt: 'you greet whoever asks.',
        model: 'tiny-model',
        startupTimeoutMs: 2_000,
        messageTimeoutMs: 60_000 + 1_890_000,
        chat: { temperature: 0 },
        documents: [],
        embeddingModel: null,
        folderTask: TASK,
        ladder: null,
        modules: [],
        persist: [],
        roots: [],
        tools: [],
      },
    });
  });

  it("gives any other agent's container no folder limits", async () => {
    const t = await setup();
    t.connectOnStart();
    await t.supervisor.ensureOnline('greeter', t.main, t.quiet);
    expect(t.runtime.starts.map((s) => 'folder' in s)).toEqual([false]);
  });

  it("refuses a task over the VM's memory, naming memoryGiB, before any container starts", async () => {
    const t = await setup({ ...CODER, folderTask: { ...TASK, memoryGiB: 8 } } as typeof FIXTURE_RECIPE, LOOP_IMAGE, {
      vmMemoryGiB: 7,
      folders: OPEN_GATE,
    });
    await expect(t.supervisor.ensureOnline('greeter', t.main, t.quiet)).rejects.toThrow(
      "recipes/greeter.json: folderTask asks for memoryGiB 8 and cpus 1, over the colima VM's 7 GiB and 4 CPUs (docs/plans/archive/coding-agent.md R14)",
    );
    expect(t.runtime.starts).toEqual([]);
  });

  it("refuses a folderTask on an image that is not a loop folder image, and a loop folder image's recipe with none", async () => {
    const plain = await setup(CODER, { tools: [] });
    await expect(plain.supervisor.ensureOnline('greeter', plain.main, plain.quiet)).rejects.toThrow(
      'recipes/greeter.json: folderTask is only for a recipe whose image says "folder": true and declares loopTools; image "greeter-image" does not (docs/plans/archive/coding-agent.md R14)',
    );
    const bare = await setup({ ...CODER, folderTask: undefined } as unknown as typeof FIXTURE_RECIPE, LOOP_IMAGE, {
      folders: OPEN_GATE,
    });
    await expect(bare.supervisor.ensureOnline('greeter', bare.main, bare.quiet)).rejects.toThrow(
      'recipes/greeter.json: names no folderTask: its image "greeter-image" says "folder": true and declares loopTools (docs/plans/archive/coding-agent.md R14)',
    );
    expect([plain.runtime.starts, bare.runtime.starts]).toEqual([[], []]);
  });
});

// docs/plans/archive/coding-agent.md R10, R11, A10's launch half, known gap 15: a folder member's launch fails naming
// --set-folder when it has no folder and on a supervisor with no folder gate, before any container starts; while one
// launch holds the folder a second launch naming it is refused naming the first, until the first is gone; and the
// repository routes see the agent's container, its exit, the deliveries it holds and its folder.
describe("a folder member's launch (coding-agent R10, R11, A10)", () => {
  const TASK = { callLimit: 2, opencodeBoundMs: 60_000, memoryGiB: 2, cpus: 1 };
  const LOOP_IMAGE = { tools: [], folder: true, loopTools: [{ name: 'read', class: 'files' }] };
  const CODER = {
    ...FIXTURE_RECIPE,
    messageTimeoutMs: 60_000 + 1_890_000,
    folderTask: TASK,
  } as typeof FIXTURE_RECIPE;

  /**
   * The real gate on the test's home, R10's places a stand-in user home holding the folder `repo`, R11 standing in as
   * passed; folders.json names `repo` as the folder of each recipe and team `set` names.
   */
  async function folderSetup(set: { readonly recipes?: readonly string[]; readonly teams?: readonly string[] } = {}) {
    const home = await mkdtemp(join(tmpdir(), 'asha-home-'));
    const userHome = await realpath(await mkdtemp(join(tmpdir(), 'asha-user-')));
    const repo = join(userHome, 'repo');
    await mkdir(repo);
    const named = (ids: readonly string[] = []) => Object.fromEntries(ids.map((id) => [id, repo]));
    await writeFile(
      join(home, 'folders.json'),
      JSON.stringify({ recipes: named(set.recipes), teams: named(set.teams) }),
    );
    const preflights: [string, unknown][] = [];
    const locks = new FolderLocks();
    const box: { root?: string } = {};
    const folders = new FolderGate({
      ashaHome: home,
      locks,
      target: (owner) =>
        Promise.resolve(
          owner.kind === 'recipe'
            ? { kind: 'recipe', id: owner.id, folderImage: true, localChatModels: true }
            : { kind: 'team', id: owner.id, folderMembers: ['coder'] },
        ),
      places: async () => ({
        home: userHome,
        ashaHome: await realpath(home),
        ashaRoot: await realpath(present(box.root, 'the tree')),
        tmpdir: await realpath(tmpdir()),
        definitionRoots: [],
      }),
      preflight: (path, where) => {
        preflights.push([path, where]);
        return Promise.resolve({ ok: true });
      },
      settled: () => Promise.resolve(),
    });
    const t = await setup(CODER, LOOP_IMAGE, { home, folders });
    box.root = t.root;
    await writeFile(join(t.root, 'images', 'greeter-image', 'opencode.json'), '{}\n');
    return { t, preflights, repo, locks };
  }

  it('refuses a launch on a supervisor with no folder gate, before any container starts', async () => {
    const t = await setup(CODER, LOOP_IMAGE);
    await expect(t.supervisor.ensureOnline('greeter', t.main, t.quiet)).rejects.toThrow(
      new ModuleRefused(
        `${join(t.root, 'recipes', 'greeter.json')}: its image works on a folder, and this daemon holds no folder settings`,
      ),
    );
    expect(t.runtime.starts).toEqual([]);
  });

  it('fails a launch with no folder set naming --set-folder, before any container starts', async () => {
    const { t, preflights } = await folderSetup();
    await expect(t.supervisor.ensureOnline('greeter', t.main, t.quiet)).rejects.toThrow(
      new ModuleRefused(
        `${join(t.root, 'recipes', 'greeter.json')}: recipe greeter has no folder: set one with asha --set-folder recipe=greeter path=<path>`,
      ),
    );
    expect([t.runtime.starts, preflights]).toEqual([[], []]);
  });

  it('runs R11 on the folder, holds it for the launch, and refuses a second launch naming the first until it is gone', async () => {
    const { t, preflights, repo } = await folderSetup({ recipes: ['greeter'] });
    t.connectOnStart();
    const first = await t.supervisor.ensureOnline('greeter', t.main, t.quiet);
    expect(preflights).toEqual([[repo, { recipe: 'greeter' }]]);
    const lab = t.channels.get('lab');
    await expect(t.supervisor.ensureOnline('greeter', lab, t.quiet)).rejects.toThrow(
      new ModuleRefused(
        `${join(t.root, 'recipes', 'greeter.json')}: the folder ${repo} is held by the launch recipe greeter on channel main`,
      ),
    );
    expect(t.runtime.starts.map((s) => s.name)).toEqual([first.container]);
    await t.supervisor.stopHandle('main', 'greet-1', 'done');
    const second = await t.supervisor.ensureOnline('greeter', lab, t.quiet);
    expect(t.runtime.starts.map((s) => s.name)).toEqual([first.container, second.container]);
  });

  it("gives the repository routes the agent's container, its exit, the deliveries it holds and its folder", async () => {
    const { t, repo } = await folderSetup({ recipes: ['greeter'] });
    t.connectOnStart();
    const agent = await t.supervisor.ensureOnline('greeter', t.main, t.quiet);
    const token = t.token();
    expect(t.supervisor.repoAgent('no-such-token')).toBeUndefined();
    const idle = present(t.supervisor.repoAgent(token), 'repoAgent');
    expect([idle.container, idle.held, idle.folder, idle.gone.aborted]).toEqual([
      agent.container,
      [],
      { owner: { kind: 'recipe', id: 'greeter' }, path: repo },
      false,
    ]);
    t.delivered();
    const d = present(t.inbox.at(-1), 'the delivery');
    expect(present(t.supervisor.repoAgent(token), 'repoAgent').held).toEqual([
      { deliveryId: d.deliveryId, traceparent: d.traceparent },
    ]);
    await t.supervisor.stopHandle('main', 'greet-1', 'done');
    expect([idle.gone.aborted, t.supervisor.repoAgent(token)]).toEqual([true, undefined]);
  });

  it("gives a team's one folder member the team's folder, R11 run naming the team, the hold naming it", async () => {
    const { t, preflights, repo, locks } = await folderSetup({ teams: ['crew'] });
    const dir = join(t.root, 'teams', 'crew');
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, 'team.json'),
      JSON.stringify({
        id: 'crew',
        description: 'A crew.',
        entry: 'coder',
        members: [{ name: 'coder', recipe: 'coder.json' }],
      }),
    );
    await writeFile(join(dir, 'coder.json'), JSON.stringify({ ...CODER, id: 'coder', description: 'The coder.' }));
    t.connectOnStart('coder');
    const sink = { ...t.quiet, member: () => undefined, launched: () => undefined, teamLaunched: () => undefined };
    const [agent] = await t.supervisor.launchTeam('crew', t.main, sink);
    expect(agent?.handle).toBe('coder-1');
    expect(preflights).toEqual([[repo, { team: 'crew' }]]);
    expect(locks.holder(repo)).toBe('team crew on channel main');
    expect(present(t.supervisor.repoAgent(t.token()), 'repoAgent').folder).toEqual({
      owner: { kind: 'team', id: 'crew' },
      path: repo,
    });
  });

  it('gives the folder back when the launch fails after the hold, so the next launch takes it', async () => {
    const { t, repo, locks } = await folderSetup({ recipes: ['greeter'] });
    t.connectOnStart();
    const tag = `asha-image-greeter:${'a'.repeat(64)}`;
    t.runtime.failStartWith = new ImageGone(tag);
    await expect(t.supervisor.ensureOnline('greeter', t.main, t.quiet)).rejects.toThrow(AgentStartFailed);
    await Promise.resolve();
    expect(locks.holder(repo)).toBeUndefined();
    const agent = await t.supervisor.ensureOnline('greeter', t.main, t.quiet);
    expect(t.runtime.starts.map((s) => s.name)).toHaveLength(2);
    expect(present(t.supervisor.repoAgent(t.token(1)), 'repoAgent').container).toBe(agent.container);
    expect(locks.holder(repo)).toBe('recipe greeter on channel main');
  });

  it('refuses the launch, naming the holder, when the hold finds the folder taken since the check, before any container starts', async () => {
    const reason = 'the folder /h/repo is held by the launch recipe greeter on channel lab';
    const holds: [unknown, string][] = [];
    const folders: NonNullable<AgentSupervisorProps['folders']> = {
      check: () => Promise.resolve({ ok: true, folder: '/h/repo' }),
      hold: (owner, launch) => {
        holds.push([owner, launch]);
        return Promise.resolve({ ok: false, reason });
      },
    };
    const t = await setup(CODER, LOOP_IMAGE, { folders });
    await writeFile(join(t.root, 'images', 'greeter-image', 'opencode.json'), '{}\n');
    await expect(t.supervisor.ensureOnline('greeter', t.main, t.quiet)).rejects.toThrow(
      new ModuleRefused(`${join(t.root, 'recipes', 'greeter.json')}: ${reason}`),
    );
    expect(holds).toEqual([[{ kind: 'recipe', id: 'greeter' }, 'recipe greeter on channel main']]);
    expect(t.runtime.starts).toEqual([]);
  });

  it('gives a recipe on another image no folder', async () => {
    const t = await setup();
    t.connectOnStart();
    await t.supervisor.ensureOnline('greeter', t.main, t.quiet);
    expect(present(t.supervisor.repoAgent(t.token()), 'repoAgent').folder).toBeUndefined();
  });
});

// A data folder team's hold on its folder and its jobs' roots (docs/plans/archive/model-training-team.md R21, A19's launch
// half): given back once its launch has settled and its last member is gone, and once only; the root job for its team's
// own pack's jobs alone.

function folderHold() {
  const released: string[] = [];
  const h = new DataFolderHold('/data/run', () => released.push('released'));
  return { h, released };
}

describe("a data folder team's hold (R21)", () => {
  it('a whole launch keeps the folder until its last member is gone', () => {
    const { h, released } = folderHold();
    h.join();
    h.join();
    h.settle();
    expect(released).toEqual([]);
    h.leave();
    expect(released).toEqual([]);
    h.leave();
    expect(released).toEqual(['released']);
  });

  it('a launch that failed before any member gives the folder back as it settles', () => {
    const { h, released } = folderHold();
    h.settle();
    expect(released).toEqual(['released']);
  });

  it('members gone before the launch settles give it back only at the settle, and once', () => {
    const { h, released } = folderHold();
    h.join();
    h.leave();
    expect(released).toEqual([]);
    h.settle();
    h.settle();
    expect([released, h.folder]).toEqual([['released'], '/data/run']);
  });

  it('a member leaving that never joined is an error, nothing released', () => {
    const { h, released } = folderHold();
    h.settle();
    const { h: h2, released: r2 } = folderHold();
    expect(() => {
      h2.leave();
    }).toThrow(new Error('a member left the hold on /data/run that none had joined'));
    expect([released, r2]).toEqual([['released'], []]);
  });
});

describe("a job's roots (R21)", () => {
  const own = { name: 'notes', host: '/notes', mode: 'read' as const };
  const job = { name: 'job', host: '/data', mode: 'read' as const };

  it("adds the data folder's root job to a job of its team's own pack's command alone", () => {
    expect(jobRoots([own], { pack: 'model_training', root: job }, 'model_training')).toEqual([own, job]);
    expect(jobRoots([own], { pack: 'model_training', root: job }, 'image_generation')).toEqual([own]);
    expect(jobRoots([own], { pack: undefined, root: job }, 'model_training')).toEqual([own]);
    expect(jobRoots([own], undefined, 'model_training')).toEqual([own]);
  });
});
