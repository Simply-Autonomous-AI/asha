// The daemon's HTTP server on a loopback port with a real Channels and stand-ins for the supervisor's routes, so a
// route's validation and refusals can be asserted against the real wire contract and the real channel state
// (docs/plans/archive/agent-files.md A4: a refused conversation leaves no user online).

import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

import type { AgentSupervisor } from '../../src/daemon/agents/index.js';
import { Channels, type ChannelProps } from '../../src/daemon/channel/index.js';
import { ChannelFileSpaces } from '../../src/daemon/files/index.js';
import { RefusalLog } from '../../src/daemon/refusal-log/index.js';
import { createDaemonServer, type DaemonServerProps } from '../../src/daemon/server.js';
import { DaemonTracer, type TraceFileWriter } from '../../src/daemon/traces/index.js';
import { PortalErrorLog, PortalFiles } from '../../src/daemon/portal/index.js';
import { AppsServer } from '../../src/daemon/apps/index.js';
import { portalStub } from './portal-folders.js';
import { FakeRuntime } from './daemon-fakes.js';
import { ManualSchedule, MemoryUserLedger, RecordingLogger, type LogEntry } from './fakes.js';

const CREDENTIAL = 'c'.repeat(64);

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
  readonly runtime: FakeRuntime;
  readonly logger: RecordingLogger;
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
  const server = createDaemonServer({
    supervisor: supervisor as AgentSupervisor,
    channels,
    files,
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
    runtime,
    logger,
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
      server.closeAllConnections();
      await new Promise<void>((resolve) =>
        server.close(() => {
          resolve();
        }),
      );
    },
  };
}
