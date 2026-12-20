// A supervisor with persisted agents, for the model-free tests of docs/plans/archive/agent-persistence.md: a fixture repo
// holding a recipe that persists memory and /workspace on an image declaring keepsMemory, eraseUser and a state
// schema, and teams persisting their board; FakeRuntime as the containers, each "agent" driven by the test through
// the supervisor's agent API; and the real state store, on a real or an in-memory filesystem. A "restart" is a new
// supervisor and channels on the same store, with a later daemonStartedAt.

import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ChannelFileSpaces } from '../../src/daemon/files/index.js';
import {
  AgentSupervisor,
  type AgentSupervisorProps,
  type OnlineAgent,
  type OnlineSink,
  type TeamSink,
} from '../../src/daemon/agents/index.js';
import { Channels, type Channel } from '../../src/daemon/channel/index.js';
import { Definitions } from '../../src/daemon/definitions/index.js';
import type { PackRoot } from '../../src/daemon/definitions/packs.js';
import {
  StateStore,
  TAR_BLOCK,
  nodeStateFs,
  tarDirectory,
  tarFile,
  type StateFs,
} from '../../src/daemon/state/index.js';
import type { TranscriptArchive, TranscriptSink } from '../../src/daemon/transcripts/index.js';
import { DaemonTracer } from '../../src/daemon/traces/index.js';
import { present } from '../../src/shared/assert-present.js';
import type {
  ChannelMessage,
  ConversationEvent,
  ConversationMessage,
  Delivery,
  OnlinePhase,
  ResumedFrom,
  SpaceBounds,
} from '../../src/shared/protocol.js';
import {
  FIXTURE_RECIPE,
  FakeModelServer,
  FakeRuntime,
  FakeStore,
  fakeVmAllocations,
  fixtureRoot,
} from './daemon-fakes.js';
import {
  FakeFetch,
  FITS_EVERY_LAUNCH,
  MemoryUserLedger,
  NO_JOBS_TO_RESET,
  RecordingLogger,
  RecordingRunModels,
} from './fakes.js';
import { agreeToLicences } from './licences.js';
import { testModules } from './modules.js';
import type { InstalledModule } from '../../src/daemon/modules/index.js';
import { TeamNotesStore } from '../../src/daemon/notes/index.js';
import { TeamNotesService } from '../../src/daemon/notes/service.js';
import { TEAM_NOTE_SCOPES } from '../../src/shared/notes.js';
import { redact } from '../../src/daemon/modules/redact.js';

/** The image a persisted memory recipe needs (R1, R12). */
export const KEEPER_MANIFEST = { tools: [], keepsMemory: true, eraseUser: true, stateSchema: 1 };
/**
 * A recipe persisting both of an agent's assets, launched alone: its identity is `<channel>/-/keeper`. Its delivery
 * bound is 120 s, as recipes/memory.json's: longer than R10's 65 s ack wait, so a stop's wait is never cut short by it.
 */
export const KEEPER = {
  ...FIXTURE_RECIPE,
  id: 'keeper',
  image: 'keeper-image',
  description: 'Keeps things.',
  persist: ['memory', 'workspace'],
  messageTimeoutMs: 120_000,
};

/** A snapshot tar of one asset, as docker cp gives it: its directory, then each file. */
export function assetTar(root: 'memory' | 'workspace', files: Record<string, string>): Buffer {
  const parts = [tarDirectory(root, 1)];
  const dirs = new Set<string>();
  for (const [name, content] of Object.entries(files)) {
    const segments = name.split('/');
    for (let i = 1; i < segments.length; i += 1) {
      const dir = `${root}/${segments.slice(0, i).join('/')}`;
      if (!dirs.has(dir)) {
        dirs.add(dir);
        parts.push(tarDirectory(dir, 1));
      }
    }
    parts.push(tarFile(`${root}/${name}`, Buffer.from(content), 1));
  }
  parts.push(Buffer.alloc(2 * TAR_BLOCK));
  return Buffer.concat(parts);
}

/** A fixture repo root with the greeter recipe, the keeper recipe and image, and teams: `pair` (two keepers, persisting the board) and `plain`. */
export async function persistenceRoot(extra: Record<string, string> = {}): Promise<string> {
  const root = await fixtureRoot();
  const member = (id: string, persist: string[]) => JSON.stringify({ ...KEEPER, id, persist });
  const files: Record<string, string> = {
    'images/keeper-image/Dockerfile': 'FROM scratch\n',
    'images/keeper-image/image.json': JSON.stringify(KEEPER_MANIFEST),
    'dist/images/keeper-image/src/main.js': '// agent\n',
    'recipes/keeper.json': JSON.stringify(KEEPER),
    'teams/pair/team.json': JSON.stringify({
      id: 'pair',
      description: 'Two keepers.',
      persist: ['board'],
      entry: 'ann',
      members: [
        { name: 'ann', recipe: 'ann.json' },
        { name: 'bea', recipe: 'bea.json' },
      ],
    }),
    'teams/pair/ann.json': member('ann', ['memory', 'workspace']),
    'teams/pair/bea.json': member('bea', ['workspace']),
    'teams/solo/team.json': JSON.stringify({
      id: 'solo',
      description: 'One keeper.',
      persist: ['board'],
      entry: 'kim',
      members: [{ name: 'kim', recipe: 'kim.json' }],
    }),
    'teams/solo/kim.json': member('kim', ['memory', 'workspace']),
    'teams/plain/team.json': JSON.stringify({
      id: 'plain',
      description: 'Nothing kept.',
      entry: 'pat',
      members: [{ name: 'pat', recipe: 'pat.json' }],
    }),
    'teams/plain/pat.json': JSON.stringify({ ...FIXTURE_RECIPE, id: 'pat' }),
    // A persisted member beside one that persists nothing, on a channel whose board is kept (A8a case 7).
    'teams/mixed/team.json': JSON.stringify({
      id: 'mixed',
      description: 'One keeper, one not.',
      persist: ['board'],
      entry: 'lee',
      members: [
        { name: 'lee', recipe: 'lee.json' },
        { name: 'pat', recipe: 'pat.json' },
      ],
    }),
    'teams/mixed/lee.json': member('lee', ['memory', 'workspace']),
    // pat's deliveries are left unacknowledged across a test's own steps, so its bound is one no test reaches, as the
    // keeper's is: with FIXTURE_RECIPE's 2 s, a test slowed past 2 s by a loaded Mac saw pat stopped and its
    // conversation settled under it (the code review's round 3 on demo-scene-refresh, R3-RELIABILITY-001).
    'teams/mixed/pat.json': JSON.stringify({ ...FIXTURE_RECIPE, id: 'pat', messageTimeoutMs: KEEPER.messageTimeoutMs }),
    ...extra,
  };
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), content);
  }
  return root;
}

export interface Harness {
  readonly root: string;
  readonly home: string;
  readonly logger: RecordingLogger;
  readonly runtime: FakeRuntime;
  /** The model store, the model server and the fetch the supervisor was given: a test asserts what each was asked. */
  readonly store: FakeStore;
  readonly modelServer: FakeModelServer;
  readonly fetch: FakeFetch;
  readonly state: StateStore;
  /** The teams' notes store over the same state folder, when the options asked for it (team-notes R15, R16). */
  readonly notes: TeamNotesStore | undefined;
  /** The filesystem the state store runs on: a test reads back what it holds through it. */
  readonly fs: StateFs;
  readonly supervisor: AgentSupervisor;
  /** The channel file spaces over the fake runtime (docs/plans/archive/agent-files.md). */
  readonly files: ChannelFileSpaces;
  readonly channels: Channels;
  readonly main: Channel;
  /** Each container's deliveries, by container name. */
  readonly inbox: Map<string, Delivery[]>;
  /** Each container's token, by name. */
  readonly tokens: Map<string, string>;
  /** What each container's connect answered, its welcome's source, by name (docs/plans/archive/team-notes.md R12). */
  readonly welcomes: Map<string, OnlineAgent>;
  /** Each `bounds` event a container's stream was sent, by container name, in order (docs/plans/archive/film-crew.md R32). */
  readonly boundsHeard: Map<string, SpaceBounds[]>;
  /** Every report to `sink` and `teamSink`: members, phases, announcements (with resumed), resent conversations, launched. */
  readonly reports: string[];
  readonly sink: OnlineSink;
  readonly teamSink: TeamSink;
  /**
   * Sinks of one launch's own, reporting into their own list as `sink` and `teamSink` do into `reports`: what each of
   * two launches in progress at once tells its client, whose reports the event loop would interleave in one list.
   */
  sinks(): LaunchSinks;
  /** Events of every conversation watched with watch(). */
  readonly events: ConversationEvent[];
  watch(conversation: string): void;
  /** The container of the n-th start. */
  container(i?: number): string;
  /** Acks the delivery `delivery` as the agent in `container` does. */
  ack(container: string, delivery: Delivery): void;
  /** A user's input, from an online user, on `channel` (main by default). */
  input(text: string, user?: string, to?: string): ConversationMessage;
}

/** A launch's sinks and what they were told, each report a line: see `Harness.sinks`. */
interface LaunchSinks {
  readonly reports: string[];
  readonly sink: OnlineSink;
  readonly teamSink: TeamSink;
}

/** Sinks that report into a list of their own: `member <name> <recipe>`, `phase <phase> <detail>`, `announced <handle>[ resumed <savedAt> <previous>]`, `resent <conversation> <savedAt>`, `launched <handle>`, `team launched <handles>`. */
function recordingSinks(): LaunchSinks {
  const reports: string[] = [];
  const sink: OnlineSink = {
    phase: (phase: OnlinePhase, detail: string) => reports.push(`phase ${phase} ${detail}`),
    announced: (message: ChannelMessage, resumed?: ResumedFrom) => {
      const resumedPart = resumed === undefined ? '' : ` resumed ${resumed.savedAt} ${resumed.previousHandle}`;
      reports.push(`announced ${message.from}${resumedPart}`);
    },
    resent: (conversation: string, savedAt: string) => reports.push(`resent ${conversation} ${savedAt}`),
  };
  const teamSink: TeamSink = {
    ...sink,
    member: (name: string, recipe: string) => reports.push(`member ${name} ${recipe}`),
    launched: (agent: OnlineAgent) => reports.push(`launched ${agent.handle}`),
    teamLaunched: (agents: readonly OnlineAgent[]) =>
      reports.push(`team launched ${agents.map((a) => a.handle).join(' ')}`),
  };
  return { reports, sink, teamSink };
}

export interface HarnessOptions {
  readonly root?: string;
  readonly home?: string;
  readonly fs?: StateFs;
  readonly daemonStartedAt?: string;
  /** The runtime (a restart keeps the fake's contents in a test that wants it). */
  readonly runtime?: FakeRuntime;
  readonly clock?: () => Date;
  /** The base name each container connects under: the recipe's image asks for it. */
  readonly base?: string;
  /** Connect and announce each container as it starts (default true). */
  readonly autoConnect?: boolean;
  /** The file spaces' run id (a restart draws another, as the daemon does). */
  readonly runId?: string;
  /** The channels' transcripts the state store lists, resets and erases (docs/plans/archive/inspectable-logs.md R6). */
  readonly transcripts?: TranscriptArchive;
  /** The users an agent's API calls in flight are for, by its token (chat step 11, R55); none by default. */
  readonly apiUsers?: (token: string) => readonly string[];
  /** What the channels write their events to (inspectable-logs R1): a real writer to see what an erase leaves of a restart's lines. */
  readonly transcript?: TranscriptSink;
  /** What an erase of a thread asks the applications' remembered prompts and sends to forget (chat step 11, R61). */
  readonly forgetThread?: NonNullable<AgentSupervisorProps['forgetThread']>;
  /** The prefix of every id the channels mint (`id` by default): a restart's harness gives another, so two runs' ids differ, as the daemon's random ones do. */
  readonly idPrefix?: string;
  /** Modules installed ahead of the run, beside the fixture tool (extension-modules): a recipe may grant them. */
  readonly installed?: ReadonlyMap<string, InstalledModule>;
  /**
   * The folder the module host stages the harness's own images from (extension-modules R37), the fixture root holding
   * them: a launch granted a module starts only with it. The home by default, which holds none.
   */
  readonly moduleRoot?: string;
  /** The jobs a channel's or a whole reset removes (resource-scheduler R30); none by default. */
  readonly jobs?: AgentSupervisorProps['jobs'];
  /** The channels' run models a stop or a reset removes (model-training-team R33); a recorder by default. */
  readonly runModels?: AgentSupervisorProps['runModels'];
  /** A team's workspace volumes (docs/plans/archive/coding-team.md R8): none wired by default, as before the team. */
  readonly workspaces?: (runtime: FakeRuntime, logger: RecordingLogger) => AgentSupervisorProps['workspaces'];
  /** The colima VM's memory and CPUs a launch's task is fitted to (docs/plans/archive/coding-agent.md R14); 8 GiB and 4 CPUs by default, the most a task may ask. */
  readonly vm?: { readonly memoryGiB: number; readonly cpus: number };
  /** The folder gate a folder member's launch passes (docs/plans/archive/coding-agent.md R10, R11): none by default. */
  readonly folders?: NonNullable<AgentSupervisorProps['folders']>;
  /** The packs the definitions resolve from (3d-modeler R1; coding-team R35's hosts); none unless given. */
  readonly packs?: readonly PackRoot[];
  /** A workspace team's install stops (coding-team R8, R36); none unless given. */
  readonly installs?: NonNullable<AgentSupervisorProps['installs']>;
  /** The teams' notes, listed, reset and erased with saved state (docs/plans/archive/team-notes.md R15, R16); none unless true. */
  readonly notes?: boolean;
}

/** A supervisor with persisted agents; see the file's comment. */
export async function harness(options: HarnessOptions = {}): Promise<Harness> {
  const root = options.root ?? (await persistenceRoot());
  const home = options.home ?? (await mkdtemp(join(tmpdir(), 'asha-persist-')));
  // The home agrees to the tree's licences through the production writer (licence-agreement R7).
  await agreeToLicences(home, root, options.installed);
  const logger = new RecordingLogger();
  const runtime = options.runtime ?? new FakeRuntime();
  const clock = options.clock ?? (() => new Date());
  let n = 0;
  const tracer = new DaemonTracer({
    clock,
    newSpanId: () => (++n).toString(16).padStart(16, '0'),
    record: () => undefined,
  });
  const fs = options.fs ?? nodeStateFs;
  // The notes ask saved state's own git-tree check, as the daemon wires them (docs/plans/archive/team-notes.md R1).
  const notes: TeamNotesStore | undefined =
    options.notes === true
      ? new TeamNotesStore({ dir: join(home, 'state'), fs, clock, logger, guard: () => state.guard() })
      : undefined;
  const state: StateStore = new StateStore({
    dir: join(home, 'state'),
    fs,
    logger,
    clock,
    insideGitTree: () => Promise.resolve(false),
    ...(options.transcripts === undefined ? {} : { transcripts: options.transcripts }),
    ...(notes === undefined ? {} : { notes }),
  });
  const files = new ChannelFileSpaces({
    runtime,
    logger,
    homeId: 'abcd1234',
    runId: options.runId ?? '0123abcd',
    clock,
    ownSecrets: () => [],
  });
  const store = new FakeStore();
  const modelServer = new FakeModelServer('http://127.0.0.1:9');
  const fakeFetch = new FakeFetch(() => new Response('{}'));
  // Built before `channels` (which only needs it inside a callback fired well after this function returns) so it
  // can be a `const`, never reassigned, rather than a `let` declared ahead of its one assignment.
  const supervisor = new AgentSupervisor({
    definitions: new Definitions(root, options.packs ?? []),
    store,
    modelServer,
    runtime,
    logger,
    fetch: fakeFetch.fetch,
    root,
    stagingDir: join(home, 'staging'),
    agentLogsDir: join(home, 'logs', 'agents'),
    daemonPort: () => 4321,
    chatTimeoutMs: 1_000,
    resources: FITS_EVERY_LAUNCH,
    jobs: options.jobs ?? NO_JOBS_TO_RESET,
    runModels: options.runModels ?? new RecordingRunModels(),
    // No secret is stored in this test's home: the daemon's redaction with none (R192).
    redacted: (text) => redact(text, []),
    ...(options.workspaces === undefined ? {} : { workspaces: options.workspaces(runtime, logger) }),
    ...(options.installs === undefined ? {} : { installs: options.installs }),
    ...(options.folders === undefined ? {} : { folders: options.folders }),
    tracer,
    clock,
    state,
    daemonStartedAt: options.daemonStartedAt ?? new Date().toISOString(),
    files,
    modules: testModules({ runtime, files, home, logger, installed: options.installed, root: options.moduleRoot }),
    userHome: home,
    vmResources: () => Promise.resolve(options.vm ?? { memoryGiB: 8, cpus: 4 }),
    vmAllocations: () => Promise.resolve(fakeVmAllocations(options.vm?.memoryGiB ?? 8, options.vm?.cpus ?? 4)),
    hwMemsizeBytes: () => 48 * 2 ** 30,
    llamaServerVersion: () =>
      Promise.resolve({ ok: true, line: 'version: 0.7.0 (build 1, commit 0)', version: [0, 7, 0] }),
    ashaHome: home,
    ...(options.apiUsers === undefined ? {} : { apiUsers: options.apiUsers }),
    ...(options.forgetThread === undefined ? {} : { forgetThread: options.forgetThread }),
    // The notes routes over the same store, as compose.ts builds them (docs/plans/archive/team-notes.md R4–R7).
    ...(notes === undefined ? {} : { notes: new TeamNotesService({ store: notes, scopes: TEAM_NOTE_SCOPES, logger }) }),
  });
  let ids = 0;
  const channels = new Channels({
    logger,
    clock,
    newId: () => `${options.idPrefix ?? 'id'}${(++ids).toString().padStart(4, '0')}`,
    onDeliveryTimeout: (channel, handle) =>
      void supervisor.stopHandle(channel, handle, 'held a delivery past its bound'),
    maxAgentPostsPerConversation: 32,
    users: new MemoryUserLedger(),
    tracer,
    ...(options.transcript === undefined ? {} : { transcript: options.transcript }),
  });
  const inbox = new Map<string, Delivery[]>();
  const tokens = new Map<string, string>();
  const welcomes = new Map<string, OnlineAgent>();
  const boundsHeard = new Map<string, SpaceBounds[]>();
  const { reports, sink, teamSink } = recordingSinks();
  const events: ConversationEvent[] = [];
  if (options.autoConnect !== false) {
    runtime.onStart = (spec) => {
      queueMicrotask(() => {
        const token = present(spec.env['ASHA_AGENT_TOKEN'], 'ASHA_AGENT_TOKEN env var');
        tokens.set(spec.name, token);
        inbox.set(spec.name, []);
        boundsHeard.set(spec.name, []);
        const welcome = supervisor.connect(
          token,
          options.base ?? 'keep',
          (d) => present(inbox.get(spec.name), `the inbox entry for ${spec.name}`).push(d),
          (bounds) => present(boundsHeard.get(spec.name), `the bounds heard by ${spec.name}`).push(bounds),
        );
        welcomes.set(spec.name, welcome);
        supervisor.post(token, { kind: 'status', text: 'Hi' });
      });
    };
  }
  const main = channels.get('main');
  return {
    root,
    home,
    logger,
    runtime,
    store,
    modelServer,
    fetch: fakeFetch,
    state,
    notes,
    fs,
    supervisor,
    files,
    channels,
    main,
    inbox,
    tokens,
    welcomes,
    boundsHeard,
    reports,
    sink,
    teamSink,
    sinks: recordingSinks,
    events,
    watch: (conversation) => {
      main.watch(conversation, (e) => events.push(e));
    },
    container: (i = 0) => present(runtime.starts[i], `runtime.starts[${String(i)}]`).name,
    ack: (container, delivery) => {
      supervisor.ack(present(tokens.get(container), `the token for ${container}`), delivery.deliveryId);
    },
    input: (text, user = 'ivy', to) => {
      const claimed = main.claimUser(user);
      return main.postToConversation({ from: claimed.id, kind: 'input', text, ...(to === undefined ? {} : { to }) });
    },
  };
}

/** Waits until a check passes, bounded in real time: here for a real filesystem's writes (until.ts). */
export { until } from './until.js';

/**
 * The test timeout of the persistence files that keep vitest's 5 s otherwise (persistence, -channel, -erase, -kept and
 * -stop; persistence-files names its own): their writes and fsyncs are real, so a case's time is the disk's and the
 * CPU's under load, not its own. Measured 2026-11-30 with three or four copies of the persistence files, cli-folders and
 * the audio probe run at once (load 12 to 43): no case hung, and the slowest, persistence-kept's settle while stopping,
 * took 7,204 ms (0.9 s alone); whole-suite runs had failed such cases at 5 s. 15 s is 2.1 times that slowest, and
 * until()'s default bound follows it (14 s).
 */
export const DISK_LOAD_TIMEOUT_MS = 15_000;

/**
 * Lets the work in flight finish: a real filesystem's writes and fsyncs, a fake agent's connect. Waits `ms` of real
 * time in event-loop turns, so what a test then asserts has not happened had every chance to. It proves nothing
 * positive: a test first waits with until() for a state that makes the absence certain (a held copy, a record
 * written), then settles.
 */
export async function settle(ms = 60): Promise<void> {
  const end = performance.now() + ms;
  while (performance.now() < end) await new Promise((resolve) => setImmediate(resolve));
}
