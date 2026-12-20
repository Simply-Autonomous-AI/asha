// The daemon's HTTP server on a loopback port with a real Channels and stand-ins for the supervisor's routes, so a
// route's validation and refusals can be asserted against the real wire contract and the real channel state
// (docs/plans/archive/agent-files.md A4: a refused conversation leaves no user online).

import { SessionWrites } from '../../src/daemon/apps/session-writes.js';
import { randomBytes } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { AgentSupervisor } from '../../src/daemon/agents/index.js';
import { Channels, type ChannelProps } from '../../src/daemon/channel/index.js';
import { diskFree } from '../../src/daemon/cloud/spool.js';
import { HeldUploads } from '../../src/daemon/files/held.js';
import { ChannelFileSpaces } from '../../src/daemon/files/index.js';
import { RefusalLog, timerSchedule } from '../../src/daemon/refusal-log/index.js';
import { createDaemonServer, type DaemonServerProps } from '../../src/daemon/server.js';
import { DaemonTracer, type TraceFileWriter } from '../../src/daemon/traces/index.js';
import { PortalErrorLog, PortalFiles } from '../../src/daemon/portal/index.js';
import { AppsServer } from '../../src/daemon/apps/index.js';
import { LicenceOffers } from '../../src/daemon/apps/key-routes.js';
import { ApiCalls } from '../../src/daemon/apps/api-calls.js';
import { ApiStreams } from '../../src/daemon/apps/api-streams.js';
import { Sends } from '../../src/daemon/apps/sends.js';
import { AppKeys } from '../../src/daemon/apps/keys.js';
import { memberHandles, teamRuns } from '../../src/daemon/apps/run.js';
import { portalStub } from './portal-folders.js';
import { FakeRuntime } from './daemon-fakes.js';
import { ManualSchedule, MemoryUserLedger, RecordingLogger, type LogEntry } from './fakes.js';

const CREDENTIAL = 'c'.repeat(64);
/** The relay's own credential (docs/plans/chat.md R4): another value, so a test tells it from the control credential. */
const RELAY_CREDENTIAL = 'e'.repeat(64);

/**
 * A RecordingLogger whose records a test can also await: for a record the server writes after its answer has gone (a
 * handler's failure once its client has hung up), which no response of the test's own marks.
 */
class AwaitedLogger extends RecordingLogger {
  private readonly waiting: { readonly event: string; readonly resolve: (entry: LogEntry) => void }[] = [];

  override info(...args: Parameters<RecordingLogger['info']>): void {
    super.info(...args);
    this.settle();
  }

  override warn(...args: Parameters<RecordingLogger['warn']>): void {
    super.warn(...args);
    this.settle();
  }

  override error(...args: Parameters<RecordingLogger['error']>): void {
    super.error(...args);
    this.settle();
  }

  /** The first record of `event`: at once if it is recorded already, else when it is. */
  logged(event: string): Promise<LogEntry> {
    const entry = this.entries.find((e) => e.event === event);
    if (entry !== undefined) return Promise.resolve(entry);
    return new Promise((resolve) => this.waiting.push({ event, resolve }));
  }

  private settle(): void {
    const entry = this.entries[this.entries.length - 1];
    if (entry === undefined) return;
    for (const waiter of this.waiting.filter((w) => w.event === entry.event)) {
      this.waiting.splice(this.waiting.indexOf(waiter), 1);
      waiter.resolve(entry);
    }
  }
}

export interface ServerHarness {
  readonly server: Server;
  readonly channels: Channels;
  /** The real file spaces over a fake Docker (`runtime`). */
  readonly files: ChannelFileSpaces;
  /** The real kept uploads, in a folder of their own (applications R81a). */
  readonly uploads: HeldUploads;
  readonly uploadsDir: string;
  readonly runtime: FakeRuntime;
  readonly logger: RecordingLogger;
  /** The harness's own registry of the calls to the agents that serve an application's API, over `channels` (a test that overrides `apiCalls` holds its own). */
  readonly apiCalls: ApiCalls;
  readonly base: string;
  /** The control credential request() sends: for a test that sends its own request (node:http), to own its connection. */
  readonly credential: string;
  /** Requests and streams begun and ended, as the daemon's idle clock counts them (idle-shutdown R3). */
  readonly activity: { readonly begun: number; readonly ended: number };
  /** Sends a control request with the credential. */
  request(path: string, init?: RequestInit): Promise<Response>;
  /**
   * The first log record of `event`, once `logger` holds one (at once if it does): for a record written after the
   * answer, or with no answer to await. Unbounded itself, as every await in a test is: the test's own timeout ends it.
   */
  logged(event: string): Promise<LogEntry>;
  close(): Promise<void>;
}

/**
 * Starts the server with `supervisor` standing in for the agent supervisor (only the methods a test's routes call
 * need exist) and any other props a test overrides; the channels' user ledger is `users` (a FileUserLedger, for a
 * test of what reaches `users.json`).
 */
export async function serverHarness(
  supervisor: Partial<AgentSupervisor>,
  overrides: Partial<DaemonServerProps> = {},
  users: ChannelProps['users'] = new MemoryUserLedger(),
): Promise<ServerHarness> {
  const logger = new AwaitedLogger();
  let n = 0;
  const tracer = new DaemonTracer({
    clock: () => new Date(),
    newSpanId: () => (++n).toString(16).padStart(16, '0'),
    record: () => undefined,
  });
  const channels = new Channels({
    logger,
    clock: () => new Date(),
    newId: () => `id${String(++n)}`,
    onDeliveryTimeout: () => undefined,
    maxAgentPostsPerConversation: 32,
    users,
    tracer,
  });
  let port = 0;
  /** Requests and streams begun and ended, as the daemon's idle clock counts them (idle-shutdown R3). */
  const activity = { begun: 0, ended: 0 };
  const runtime = new FakeRuntime();
  const files = new ChannelFileSpaces({
    runtime,
    logger,
    homeId: 'abcd1234',
    runId: '0123abcd',
    clock: () => new Date(),
    ownSecrets: () => [],
  });
  const uploadsDir = await mkdtemp(join(tmpdir(), 'asha-server-uploads-'));
  const uploads = new HeldUploads({
    dir: uploadsDir,
    logger,
    clock: () => new Date(),
    randomHex: (bytes) => randomBytes(bytes).toString('hex'),
    ownSecrets: () => [],
    free: diskFree,
  });
  // Not started: its hourly sweep would be one more timer of a test that counts them.
  await uploads.load();
  // The real key store on the wall clock, its timers keeping no process alive, as the daemon's (compose.ts); a test of
  // the keys themselves gives its own (tests/unit/server-app-keys.test.ts).
  const appKeys = new AppKeys({
    now: () => Date.now(),
    random: (bytes) => randomBytes(bytes),
    setTimer: (ms, run) => timerSchedule(run, ms),
    onError: (error) => {
      logger.error('apps.key_listener_failed', { error });
    },
  });
  // The real registry of the calls to the agents that serve an application's API, on the wall clock, its timers keeping
  // no process alive, as the daemon's (compose.ts); a test of the calls themselves gives its own, with clock and timers it
  // drives (tests/unit/apps-api-route.test.ts).
  const apiCalls = new ApiCalls({
    now: () => Date.now(),
    random: (bytes) => randomBytes(bytes),
    setTimer: (ms, run) => timerSchedule(run, ms),
    // The real answers over this harness's own channels, as the daemon's are over its own (compose.ts): an agent a test
    // joins to `app-<slug>` is a team that runs and a handle that serves, so a test of an attach sees what the daemon would.
    teamRuns: (slug) => teamRuns(channels, slug),
    memberHandles: (slug, member) => memberHandles(channels, slug, member),
    logger,
  });
  const server = createDaemonServer({
    supervisor: supervisor as AgentSupervisor,
    channels,
    files,
    uploads,
    // No saved state behind this server: an id no space knows is unknown (files/saved.ts).
    savedFiles: {
      download: (id) => Promise.resolve({ ok: false, reason: 'unknown', rule: `no returned file ${id}` }),
      delete: (id) => Promise.resolve({ ok: false, reason: 'unknown', rule: `no returned file ${id}` }),
      recordLive: () => Promise.resolve(false),
      knows: () => Promise.resolve(false),
    },
    logger,
    version: 't',
    build: 't',
    startedAt: new Date().toISOString(),
    runId: '0123abcd',
    pid: process.pid,
    heartbeatMs: 60_000,
    credential: CREDENTIAL,
    relayCredential: RELAY_CREDENTIAL,
    appKeys,
    apiCalls,
    // The streams of that registry, on the same log; a test that overrides `apiCalls` overrides this with its own.
    apiStreams: new ApiStreams({ calls: apiCalls, logger }),
    // The memory of the pages' sends by their key (chat step 9); a test of its own memory overrides this with it.
    sends: new Sends(),
    licenceOffers: new LicenceOffers(appKeys),
    // No application has a capability: every setup route answers none; a test of the routes gives its own
    // (tests/unit/apps-module-setup-route.test.ts).
    moduleSetup: {
      status: () => Promise.resolve({ status: 200, body: { owner: true, capabilities: [] } }),
      save: () => Promise.resolve({ status: 404, body: { error: 'no capability', reason: 'unknown_capability' } }),
      test: () => Promise.resolve({ status: 404, body: { error: 'no capability', reason: 'unknown_capability' } }),
    },
    loginUser: 'mac-user',
    // A website session's rules (chat part 2, T7): its access on and no origin, and no secret; a test of a session key
    // gives its own (tests/unit/daemon-session-key.test.ts).
    webAccess: () => 'on',
    sessionWrites: new SessionWrites(),
    webOrigin: () => undefined,
    secrets: () => [],
    // No website origin, so the proof is never reached; the trade is, to spend a code shown to it with no Origin
    // (R205), and holds none, as a store with no website session. A test of the direct guard gives its own of each
    // (daemon-direct-guard.test.ts).
    sessionTrade: () => ({ ok: false, code: 'invalid', reason: 'no_such_code' }),
    proofs: {
      answer: () => {
        throw new Error('this harness holds no proofs');
      },
    },
    fileChannel: (id) => Promise.resolve(files.channelOf(id)),
    port: () => port,
    agentHostAddress: 'host.test',
    refusals: new RefusalLog({ logger, schedule: new ManualSchedule().schedule, windowMs: 1_000 }),
    traces: {} as TraceFileWriter,
    stopping: () => false,
    portal: await PortalFiles.load(await portalStub()),
    portalErrors: new PortalErrorLog({ logger, schedule: new ManualSchedule().schedule }),
    // No application: a test of the applications overrides both (tests/unit/apps-serve.test.ts, apps-run.test.ts).
    apps: AppsServer.none(),
    appRuns: {
      list: () => Promise.reject(new Error('this harness serves no applications')),
      run: () => Promise.reject(new Error('this harness serves no applications')),
      check: () => Promise.reject(new Error('this harness serves no applications')),
      start: () => Promise.reject(new Error('this harness serves no applications')),
      cancel: () => false,
    },
    // No prompt is held: a test of the prompts overrides this with its own (tests/unit/apps-held-route.test.ts).
    held: {
      accept: () => {
        throw new Error('this harness holds no prompts');
      },
      follow: () => undefined,
      forget: () => undefined,
      stopped: () => false,
      of: () => [],
    },
    telemetry: () => {
      throw new Error('this harness serves no telemetry');
    },
    resources: () => Promise.reject(new Error('this harness serves no resources')),
    definitions: () => {
      throw new Error('this harness serves no definitions');
    },
    demos: () => {
      throw new Error('this harness serves no demos');
    },
    workflows: () => {
      throw new Error('this harness serves no workflows');
    },
    stopIdleModels: () => {
      throw new Error('this harness stops no model servers');
    },
    requestStop: () => {
      throw new Error('this harness has no stop trigger');
    },
    install: {
      install: () => {
        throw new Error('this harness serves no install route');
      },
    },
    repo: {
      copyIn: () => {
        throw new Error('this harness serves no repository route');
      },
      copyOut: () => {
        throw new Error('this harness serves no repository route');
      },
    },
    datasets: {
      stage: () => {
        throw new Error('this harness stages no datasets');
      },
      search: () => {
        throw new Error('this harness searches no datasets');
      },
    },
    runModels: {
      post: () => {
        throw new Error('this harness serves no run models');
      },
      delete: () => {
        throw new Error('this harness serves no run models');
      },
    },
    jobs: {
      start: () => {
        throw new Error('this harness serves no jobs');
      },
      status: () => {
        throw new Error('this harness serves no jobs');
      },
      cancel: () => {
        throw new Error('this harness serves no jobs');
      },
      collect: () => {
        throw new Error('this harness serves no jobs');
      },
      discard: () => {
        throw new Error('this harness serves no jobs');
      },
      controlCancel: () => {
        throw new Error('this harness serves no jobs');
      },
    },
    now: () => performance.now(),
    schedule: timerSchedule,
    activity: () => {
      activity.begun += 1;
      return () => {
        activity.ended += 1;
      };
    },
    ...overrides,
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${String(port)}`;
  return {
    server,
    channels,
    files,
    uploads,
    uploadsDir,
    runtime,
    logger,
    apiCalls,
    base,
    credential: CREDENTIAL,
    activity,
    request: (path, init = {}) =>
      fetch(`${base}${path}`, {
        ...init,
        headers: { authorization: `Bearer ${CREDENTIAL}`, ...(init.headers as Record<string, string> | undefined) },
      }),
    logged: (event) => logger.logged(event),
    close: async () => {
      uploads.stop();
      server.closeAllConnections();
      await new Promise<void>((resolve) =>
        server.close(() => {
          resolve();
        }),
      );
    },
  };
}
