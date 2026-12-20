// The daemon's stop order (the stop-time race: docs/plans/archive/enterprise-targets.md, F2).
// An agent's work in flight when the daemon stops — here a background model call
// after its reply, as the memory image's remember makes — must complete: the
// daemon stops its agents first, while it still answers them and the model
// servers still run, and stops the model servers only once every agent has exited.

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ExportResultCode } from '@opentelemetry/core';
import type { SpanExporter } from '@opentelemetry/sdk-trace';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  AgentTelemetry,
  HarnessClient,
  TRACE_LIMITS,
  serveAgent,
  type AgentProcess,
} from '../../src/agent-sdk/index.js';
import { startDaemon } from '../../src/daemon/compose.js';
import type { ContainerSpec } from '../../src/daemon/container-runtime/index.js';
import { present } from '../../src/shared/assert-present.js';
import { harnessPaths } from '../../src/shared/paths.js';
import { SERVER_STOP_MS } from '../../src/shared/timing.js';
import {
  AGENT_CHAT_TIMEOUT_MS,
  AGENT_DRAIN_MS,
  AGENT_STOP_GRACE_MS,
  Routes,
  type ChatResponse,
} from '../../src/shared/protocol.js';
import {
  FakeModelServer,
  FakeRuntime,
  FakeStore,
  REAL_STATE,
  FAKE_VM,
  TEST_LIFETIME,
  fixtureRoot,
  FAKE_PROCESSES,
  NO_DATASET_HOST,
} from '../helpers/daemon-fakes.js';
import { ManualSchedule, RecordingAgentLog, RecordingLogger } from '../helpers/fakes.js';
import type { LogFields } from '../../src/daemon/log.js';
import { agreeToLicences } from '../helpers/licences.js';
import { llamaChunks, sseText } from '../helpers/llama-stream.js';
import { portalStub } from '../helpers/portal-folders.js';
import { httpFetch } from '../helpers/http-fetch.js';

/** What happened, in order, across the daemon, the agent and the model server. */
const order: string[] = [];

class OrderedModelServer extends FakeModelServer {
  override async stopAll(): Promise<void> {
    order.push('model servers stopped');
    await super.stopAll();
  }
}

/** Each request the model server was sent: its method, path, authorization and body, parsed. */
const modelRequests: { method: string; path: string; authorization: string; body: unknown }[] = [];
/**
 * The agent's span exports: each one's spans' names, and whether the agent had begun to drain, and had exited, when it
 * was sent; and every line the agent's telemetry wrote (a failed export's).
 */
const exported: { names: string[]; draining: boolean; exited: boolean }[] = [];
const telemetryLines: string[] = [];

/**
 * The agent's span exporter: it takes every span, records its name and answers at once (InMemorySpanExporter answers on
 * a setTimeout, which the stop's faked clock would hold, and the agent's flush with it).
 */
const answeringExporter: SpanExporter = {
  export: (spans, done) => {
    exported.push({
      names: spans.map((span) => span.name),
      draining: order.includes('agent draining'),
      exited: order.includes('container exited 143'),
    });
    done({ code: ExportResultCode.SUCCESS });
  },
  shutdown: () => Promise.resolve(),
};

/**
 * A RecordingLogger that also tells a waiter the moment an event is logged: the test awaits it, never polls. A warning
 * is put on the timeline, as it is logged, beside the model servers' stop.
 */
class AwaitingLogger extends RecordingLogger {
  private readonly waiters = new Map<string, () => void>();
  /** Settles once `event` has been logged: at once if it already was. */
  logged(event: string): Promise<void> {
    if (this.events().includes(event)) return Promise.resolve();
    return new Promise((resolve) => this.waiters.set(event, resolve));
  }
  override info(event: string, fields: LogFields = {}): void {
    super.info(event, fields);
    this.waiters.get(event)?.();
  }
  override warn(event: string, fields: LogFields = {}): void {
    super.warn(event, fields);
    order.push(`warn ${event}`);
    this.waiters.get(event)?.();
  }
}

let model: Server | undefined;

afterEach(async () => {
  vi.useRealTimers();
  order.length = 0;
  modelRequests.length = 0;
  exported.length = 0;
  telemetryLines.length = 0;
  const server = model;
  // Its connections closed with it: a keep-alive one the daemon left would otherwise hold the close for its timeout.
  // A close that fails (a server not open) fails the hook, never passes as done.
  if (server !== undefined)
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error === undefined) resolve();
        else reject(error);
      });
      server.closeAllConnections();
    });
  model = undefined;
});

/** A daemon with one in-process agent that has replied and has a background model call held at the model. */
async function replied(drainMs: number) {
  // Every bound set from here — the agent's drain (a setTimeout in serveAgent), its client's and the daemon's call
  // bounds, the launch's startup bound — passes only when the test moves the clock: no outcome depends on how fast this
  // machine runs.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  // The model: the reply turn answers at once; the background call is held until the test releases it.
  let releaseBackground!: () => void;
  const backgroundHeld = new Promise<void>((r) => (releaseBackground = r));
  let backgroundAsked!: () => void;
  const asked = new Promise<void>((r) => (backgroundAsked = r));
  model = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      modelRequests.push({
        method: String(req.method),
        path: String(req.url),
        authorization: String(req.headers.authorization),
        body: JSON.parse(body) as unknown,
      });
      const background = body.includes('remember this');
      void (async () => {
        if (background) {
          order.push('model call begun');
          backgroundAsked();
          await backgroundHeld;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(sseText(llamaChunks({ content: [background ? 'remembered' : 'hi'] })));
      })();
    });
  });
  const server = model;
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  const home = await mkdtemp(join(tmpdir(), 'asha-stop-'));
  const logger = new AwaitingLogger();
  const runtime = new FakeRuntime('127.0.0.1');
  const agentLog = new RecordingAgentLog();
  const agentLogInfo = agentLog.info.bind(agentLog);
  let draining!: () => void;
  const drainBegun = new Promise<void>((resolve) => (draining = resolve));
  agentLog.info = (event, fields) => {
    agentLogInfo(event, fields);
    if (event === 'agent.draining') {
      order.push('agent draining');
      draining();
    }
  };
  const terminators = new Map<string, () => void>();
  const agentRuns: Promise<unknown>[] = [];
  /** Each container the daemon started, its whole spec. */
  const started: ContainerSpec[] = [];
  let background: Promise<ChatResponse> | undefined;
  // The "container": the real agent SDK in-process. SIGTERM (runtime.stop) reaches serveAgent's listener; its exit is the container's.
  runtime.onStart = (spec) => {
    started.push(spec);
    const environment = {
      harnessUrl: present(spec.env['ASHA_URL'], 'ASHA_URL'),
      agentToken: present(spec.env['ASHA_AGENT_TOKEN'], 'ASHA_AGENT_TOKEN'),
    };
    const telemetry = new AgentTelemetry({
      exporter: answeringExporter,
      writeLine: (line) => {
        telemetryLines.push(line);
      },
      maxQueueSize: TRACE_LIMITS.maxQueueSize,
      maxExportBatchSize: TRACE_LIMITS.maxExportBatchSize,
    });
    const client = new HarnessClient({
      environment,
      chatTimeoutMs: 5_000,
      requestTimeoutMs: 5_000,
      filesRequestTimeoutMs: 30_000,
      streamIdleTimeoutMs: 5_000,
      fetch: httpFetch,
      telemetry,
    });
    const proc: AgentProcess = {
      onTerminate: (listener) => {
        terminators.set(spec.name, listener);
        return () => undefined;
      },
      exit: (code) => {
        order.push(`container exited ${String(code)}`);
        runtime.exit(spec.name, code);
      },
    };
    // After its exit (a real process's end) the daemon closes the stream, which this in-process agent sees as an error.
    agentRuns.push(
      serveAgent({
        client,
        telemetry,
        name: 'greeter',
        process: proc,
        imageTools: {
          manifest: { tools: [], answerTools: [], keepsMemory: false, eraseUser: false, stateSchema: null },
          handlers: {},
        },
        workspace: home,
        channelSpace: null,
        log: agentLog,
        drainMs,
        handler: async (delivery, context) => {
          await context.post({ conversation: delivery.message.conversation, kind: 'output', text: 'Hello World.' });
          background = context.model.chat({ messages: [{ role: 'user', content: 'remember this' }], maxTokens: 8 });
          context.background('memory.remember', background);
        },
      }).then(
        () => 'returned',
        (error: unknown) => (order.includes('container exited 143') ? 'stream closed after exit' : error),
      ),
    );
  };
  runtime.onStop = (name) => {
    order.push('SIGTERM');
    present(terminators.get(name), `a terminator for ${name}`)();
    return Promise.resolve();
  };
  const modelServer = new OrderedModelServer(`http://127.0.0.1:${String((model.address() as AddressInfo).port)}`);
  const store = new FakeStore();
  const paths = harnessPaths({ ASHA_HOME: home });
  const schedule = new ManualSchedule();
  const root = await fixtureRoot();
  // The home agrees to the tree's licences through the production writer (licence-agreement R7).
  await agreeToLicences(home, root);
  const daemon = await startDaemon({
    paths,
    root,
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
      ...REAL_STATE,
      ...FAKE_VM,
      fetch: httpFetch,
    },
    heartbeatMs: 1_000,
    chatTimeoutMs: 5_000,
    schedule: schedule.schedule,
    lifetime: TEST_LIFETIME,
    portal: await portalStub(),
  });
  const { credential } = JSON.parse(await readFile(paths.daemonFile, 'utf8')) as { credential: string };
  // Channel main's file space: asha-<home id>-<run id>-main (agent-files R10), the run id daemon.started logged.
  const runId = String(
    present(
      logger.entries.find((e) => e.event === 'daemon.started'),
      'daemon.started',
    ).fields['runId'],
  );
  const space = `asha-${paths.homeId}-${runId}-main`;

  const hangUp = new AbortController();
  const answer = await httpFetch(`http://127.0.0.1:${String(daemon.port)}${Routes.conversations}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}` },
    body: JSON.stringify({ channel: 'main', recipe: 'greeter', message: 'Please say: Hello World.' }),
    signal: hangUp.signal,
  });
  expect(answer.status).toBe(200);
  // The conversation streams until the caller hangs up: read until the agent has acked (working is empty again).
  let seen = '';
  const decoder = new TextDecoder();
  for await (const chunk of answer.body as AsyncIterable<Uint8Array>) {
    seen += decoder.decode(chunk, { stream: true });
    if (seen.includes('Hello World.') && /"type":"status","conversation":"[^"]+","working":\[\]/.test(seen)) break;
  }
  // Hang up as the CLI does, and see the daemon log it before the stop begins: the record's place in the log is then
  // fixed, not wherever the socket happened to close (conversation.closed, written since 2026-09-30).
  hangUp.abort();
  await logger.logged('conversation.closed');
  // The reply is out and acked, and the background model call is in flight when the daemon is told to stop.
  await asked;

  return {
    daemon,
    schedule,
    home,
    paths,
    credential,
    logger,
    agentLog,
    runtime,
    modelServer,
    store,
    started,
    space,
    agentRuns,
    drainBegun,
    releaseBackground,
    background: () => background,
  };
}

/**
 * The one request the model server is sent: the agent's background call, as the daemon forwards it to tiny-model's
 * server with that server's key (the reply turn makes no model call: greeter's handler posts its reply itself).
 */
const BACKGROUND_REQUEST = {
  method: 'POST',
  path: '/v1/chat/completions',
  authorization: 'Bearer fake-model-server-key',
  body: {
    model: 'tiny-model',
    messages: [{ role: 'user', content: 'remember this' }],
    max_tokens: 8,
    temperature: 0,
    stream: true,
    stream_options: { include_usage: true },
    return_progress: true,
    chat_template_kwargs: { enable_thinking: false },
  },
};

/**
 * The daemon's records from its stop's first to its last, whole, for greeter-1 in `container`, drained (agent.stopping),
 * exiting 143 (SIGTERM's code) with nothing abandoned on the channel; `call` is the background call's own record, logged
 * where the stop reached it. The clock decides only a call's ms and ttfcMs.
 */
const stopRecords = (container: string, call: Record<string, unknown>, callAfterExit: boolean) => {
  const agent = { handle: 'greeter-1', container };
  const records: Record<string, unknown>[] = [
    { level: 'info', event: 'agent.stopping', fields: { ...agent, reason: 'daemon stopping', mode: 'drain' } },
    {
      level: 'info',
      event: 'channel.left',
      fields: { channel: 'main', handle: 'greeter-1', detail: 'container exited with code 143', abandoned: [] },
    },
    { level: 'info', event: 'agent.exited', fields: { ...agent, code: 143 } },
  ];
  records.splice(callAfterExit ? 3 : 1, 0, call);
  return [
    { level: 'info', event: 'daemon.stopping', fields: {} },
    ...records,
    { level: 'info', event: 'daemon.stopped', fields: {} },
  ];
};

/** greeter's image, tagged by the digest of the fixture tree it is staged from (fixtureRoot's, unchanged across runs). */
const GREETER_IMAGE = 'asha-image-greeter-image:8b74a62341a0f0cbc4f6d4f77606c81080452876047f0db2ed8722a58d0ba63b';

/**
 * greeter's image, the one the launch ensured: its repository, the digest of the fixture tree staged into its digest's
 * folder in the home's staging (`ctx-<image>-<hex>`, debt D322), and no labels (greeter's image.json asks for none).
 */
const greeterImage = (home: string) => ({
  repository: 'asha-image-greeter-image',
  contextDir: join(home, 'staging', `ctx-greeter-image-${GREETER_IMAGE.slice(GREETER_IMAGE.indexOf(':') + 1)}`),
  sourceDigest: `sha256:${GREETER_IMAGE.slice(GREETER_IMAGE.indexOf(':') + 1)}`,
  labels: {},
});

/** The lifetime's model check a start arms (TEST_LIFETIME's), every LIFETIME_CHECK_MS: the stop cancels it. */
const ARMED = [60_000];

/**
 * greeter's container spec, whole, as the daemon started it on channel main: its env the daemon's address as the
 * container reaches it and its agent token (32 random bytes, so only its form is knowable; the daemon accepted every
 * call the agent made with it), its log file under the home's agent logs, no workspace files, and channel main's space.
 */
const greeterSpec = (port: number, home: string, container: string, space: string) => ({
  name: container,
  image: GREETER_IMAGE,
  env: {
    ASHA_URL: `http://127.0.0.1:${String(port)}`,
    ASHA_AGENT_TOKEN: expect.stringMatching(/^[0-9a-f]{64}$/) as unknown,
    // The host's zone (src/daemon/agents/time-zone.ts).
    TZ: new Intl.DateTimeFormat('en-US').resolvedOptions().timeZone,
  },
  logFile: join(home, 'logs', 'agents', `${container}.log`),
  files: [],
  channelVolume: space,
});

/**
 * The runtime's calls for the daemon's start, one launch of greeter as `container`, and the stop: the port the daemon's,
 * and channel main's file space (agent-files R10) made first — `space`, its volume, named by the home and the run —
 * its holder filled with the space's empty archive and read back before the agent starts.
 */
const launchAndStopCalls = (port: number, container: string, space: string): string[] => [
  'reclaim',
  'pruneImages',
  // The memory rule's VM read, colima ensured running first (host-pack-auto-install R15).
  'ensureRunning',
  `ensureReady ${String(port)}`,
  `createVolume ${space}`,
  `volumeLabel ${space} asha.space`,
  `createHolder ${space}-files ${GREETER_IMAGE} ${space}`,
  `copyIn ${space}-files`,
  `copyIn ${space}-files input ended, end blocks present`,
  `copyIn ${space}-files exit 0`,
  `copyOut ${space}-files /channel`,
  `start ${container}`,
  `stop ${container} drain 2230`,
  'reclaim',
];

describe('the daemon stop order', () => {
  it("bounds an agent's model call at three times the slowest write observed, its drain to cover one whole call and its span flush, inside its container's stop grace", () => {
    // The owner, 2026-11-18 (film-crew decision 86): every agent timeout three times the slowest observed time for
    // what it bounds. The longest call an agent may make is the 27B's normal write, a 4,096-token prompt and 4,096
    // tokens out (record film-crew-writers-call-bound); the slowest rates a 27B call was seen at are 138 prompt tokens
    // a second and 5.80 generated in an answered call (evals/probes/first-call-timeouts-2026-11-18/README.md):
    // 735.9 s, three times 2,207.7 s, up to the whole minute.
    const writeS = 4_096 / 138 + 4_096 / 5.8;
    expect(AGENT_CHAT_TIMEOUT_MS).toBe(Math.ceil((3 * writeS) / 60) * 60_000);
    expect([AGENT_CHAT_TIMEOUT_MS, AGENT_DRAIN_MS, AGENT_STOP_GRACE_MS]).toEqual([2_220_000, 2_225_000, 2_230_000]);
    // The CLI's and the portal's stop wait: the grace, the reclaim and a model server's 10 s, as before.
    expect(SERVER_STOP_MS).toBe(AGENT_STOP_GRACE_MS + 20_000);
    // A call begun just before SIGTERM can finish at its own bound, and its span be flushed.
    expect(AGENT_DRAIN_MS).toBeGreaterThanOrEqual(AGENT_CHAT_TIMEOUT_MS + TRACE_LIMITS.flushTimeoutMs);
    // The agent exits by itself, having logged what it left, before it is killed.
    expect(AGENT_DRAIN_MS).toBeLessThan(AGENT_STOP_GRACE_MS);
  });

  it("stops model servers only after every agent has exited, serves an agent's in-flight model call to completion meanwhile, and starts nothing new", async () => {
    const {
      daemon,
      schedule,
      paths,
      credential,
      logger,
      agentLog,
      runtime,
      modelServer,
      store,
      started,
      space,
      agentRuns,
      drainBegun,
      releaseBackground,
      background,
    } = await replied(5_000);
    // The start armed the lifetime's model check.
    expect(schedule.pending()).toEqual(ARMED);

    const stopped = daemon.stop();
    await drainBegun;
    // Draining: the agent still has its model server, and nothing new starts — the control API answers 503.
    expect(modelServer.stopped).toBe(0);
    const late = await httpFetch(`http://127.0.0.1:${String(daemon.port)}${Routes.conversations}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}` },
      body: JSON.stringify({ channel: 'main', message: 'Please say: Hello World.' }),
    });
    expect(late.status).toBe(503);
    expect(await late.json()).toEqual({ error: 'the daemon is stopping', reason: 'stopping' });
    // The board's read too (docs/plans/archive/patterns-phase-4.md R2): answered 503 before its handler.
    const board = await httpFetch(`http://127.0.0.1:${String(daemon.port)}${Routes.blackboard}?channel=main`, {
      headers: { authorization: `Bearer ${credential}` },
    });
    expect([board.status, await board.json()]).toEqual([503, { error: 'the daemon is stopping', reason: 'stopping' }]);
    releaseBackground();
    await stopped;

    expect(await background()).toEqual({ ok: true, text: 'remembered', toolCalls: [] });
    expect(order).toEqual([
      'model call begun',
      'SIGTERM',
      'agent draining',
      'container exited 143',
      'model servers stopped',
    ]);
    expect(modelServer.stopped).toBe(1);
    expect(await Promise.all(agentRuns)).toEqual(['stream closed after exit']);
    // One container started, greeter's, and nothing after the stop began: the late request started none.
    const container = present(started[0], 'the started container').name;
    expect(started).toEqual([greeterSpec(daemon.port, paths.home, container, space)]);
    expect(container).toMatch(/^asha-main-greeter-[0-9a-f]{6}$/);
    // One image ensured, greeter's; the agent's whole log: its drain began with the call in flight and ended with it
    // done; and no timer of the daemon's left armed.
    expect([runtime.images, agentLog.entries, schedule.pending()]).toEqual([
      [greeterImage(paths.home)],
      [
        { level: 'info', event: 'agent.draining', fields: { drainMs: 5_000, work: ['memory.remember'] } },
        { level: 'info', event: 'agent.drained', fields: { work: ['memory.remember'] } },
      ],
      [],
    ]);
    expect(runtime.calls).toEqual(
      launchAndStopCalls(daemon.port, present(started[0], 'the started container').name, space),
    );
    expect({
      ensured: store.ensured,
      served: modelServer.served,
      leased: modelServer.leased,
      holds: modelServer.holds,
      held: modelServer.held,
      reclaimed: modelServer.reclaimed,
      unloadCalls: modelServer.unloadCalls,
      stoppedIdle: modelServer.stoppedIdle,
    }).toEqual({
      ensured: ['tiny-model'],
      served: ['tiny-model'],
      leased: ['tiny-model'],
      holds: [],
      held: 0,
      reclaimed: 1,
      unloadCalls: [],
      stoppedIdle: [],
    });
    expect(logger.entries.filter((e) => e.level === 'error')).toEqual([]);
    expect(agentLog.entries.filter((e) => e.level === 'error')).toEqual([]);
    expect(modelRequests).toEqual([BACKGROUND_REQUEST]);
    // The agent's spans: the reply turn's, flushed before its ack; then, as it drained, before it exited, the background
    // call's, finished meanwhile (the drain covers the span flush); none failed to export (no telemetry line).
    expect([exported, telemetryLines]).toEqual([
      [
        { names: ['post', 'delivery'], draining: false, exited: false },
        { names: ['chat'], draining: true, exited: false },
      ],
      [],
    ]);
    // The stop's records, whole: the background call completed while greeter drained, its usage the stub's stream's.
    const entries = logger.entries;
    expect(entries.slice(entries.findIndex((e) => e.event === 'daemon.stopping'))).toEqual(
      stopRecords(
        present(started[0], 'the started container').name,
        {
          level: 'info',
          event: 'model.chat',
          fields: {
            handle: 'greeter-1',
            channel: 'main',
            model: 'tiny-model',
            ms: expect.any(Number) as unknown,
            ttfcMs: expect.any(Number) as unknown,
            chunks: 4,
            promptTokens: 42,
            completionTokens: 7,
            cachedTokens: 40,
            images: 0,
            audio: 0,
            toolCalls: [],
          },
        },
        false,
      ),
    );
  });

  it('when the drain bound passes first, the agent names the lost work at error, and the daemon abandons its call (warn) before it stops the model servers', async () => {
    const {
      daemon,
      schedule,
      paths,
      logger,
      agentLog,
      runtime,
      modelServer,
      store,
      started,
      space,
      agentRuns,
      drainBegun,
      releaseBackground,
      background,
    } = await replied(100);
    expect(schedule.pending()).toEqual(ARMED);

    const stopped = daemon.stop();
    await drainBegun;
    // 1 ms short of the drain bound the agent still waits for its call: nothing is given up, and it has not exited.
    await vi.advanceTimersByTimeAsync(99);
    expect([agentLog.entries.filter((e) => e.level === 'error'), order]).toEqual([
      [],
      ['model call begun', 'SIGTERM', 'agent draining'],
    ]);
    // The drain bound passes, the call still held at the model.
    await vi.advanceTimersByTimeAsync(1);
    await stopped;
    releaseBackground();

    // The agent's own record of what it left undone, whole.
    expect(agentLog.entries.filter((e) => e.level === 'error')).toEqual([
      {
        level: 'error',
        event: 'agent.drain_incomplete',
        fields: {
          drainMs: 100,
          unfinished: ['memory.remember'],
          error: new Error('stopping with work unfinished after 100 ms: memory.remember'),
        },
      },
    ]);
    expect(order).toEqual([
      'model call begun',
      'SIGTERM',
      'agent draining',
      'container exited 143',
      'warn model.call_abandoned',
      'model servers stopped',
    ]);
    expect(modelServer.stopped).toBe(1);
    expect(await Promise.all(agentRuns)).toEqual(['stream closed after exit']);
    const container = present(started[0], 'the started container').name;
    expect(started).toEqual([greeterSpec(daemon.port, paths.home, container, space)]);
    expect(container).toMatch(/^asha-main-greeter-[0-9a-f]{6}$/);
    // One image ensured, greeter's; the agent's whole log: its drain began with the call in flight, and its bound passed
    // with the call unfinished; and no timer of the daemon's left armed.
    expect([runtime.images, agentLog.entries, schedule.pending()]).toEqual([
      [greeterImage(paths.home)],
      [
        { level: 'info', event: 'agent.draining', fields: { drainMs: 100, work: ['memory.remember'] } },
        {
          level: 'error',
          event: 'agent.drain_incomplete',
          fields: {
            drainMs: 100,
            unfinished: ['memory.remember'],
            error: new Error('stopping with work unfinished after 100 ms: memory.remember'),
          },
        },
      ],
      [],
    ]);
    expect(runtime.calls).toEqual(
      launchAndStopCalls(daemon.port, present(started[0], 'the started container').name, space),
    );
    expect({
      ensured: store.ensured,
      served: modelServer.served,
      leased: modelServer.leased,
      holds: modelServer.holds,
      held: modelServer.held,
      reclaimed: modelServer.reclaimed,
      unloadCalls: modelServer.unloadCalls,
      stoppedIdle: modelServer.stoppedIdle,
    }).toEqual({
      ensured: ['tiny-model'],
      served: ['tiny-model'],
      leased: ['tiny-model'],
      holds: [],
      held: 0,
      reclaimed: 1,
      unloadCalls: [],
      stoppedIdle: [],
    });
    // The daemon's call for it ended when the agent exited, named as abandoned — not a model failure after the stop.
    expect(logger.entries.filter((e) => e.level === 'error')).toEqual([]);
    expect(modelRequests).toEqual([BACKGROUND_REQUEST]);
    // The agent's spans: the reply turn's, flushed before its ack; the background call's never ended, so none is sent at
    // the drain; none failed to export.
    expect([exported, telemetryLines]).toEqual([[{ names: ['post', 'delivery'], draining: false, exited: false }], []]);
    // The stop's records, whole: the call abandoned once greeter had exited, at warn — its handle, channel and model, no
    // output and no usage (the call ended before any), and how long it ran (the one field the clock decides).
    const entries = logger.entries;
    expect(entries.slice(entries.findIndex((e) => e.event === 'daemon.stopping'))).toEqual(
      stopRecords(
        present(started[0], 'the started container').name,
        {
          level: 'warn',
          event: 'model.call_abandoned',
          fields: {
            handle: 'greeter-1',
            channel: 'main',
            model: 'tiny-model',
            ms: expect.any(Number) as unknown,
            ttfcMs: null,
            chunks: 0,
            promptTokens: null,
            completionTokens: null,
            cachedTokens: null,
            call: 'chat',
            detail: 'abandoned: the calling agent exited',
          },
        },
        true,
      ),
    );
    // What the agent's own call got back, had it still been there to read it: the daemon's answer, whole.
    expect(await present(background(), 'the background call')).toEqual({
      ok: false,
      reason: 'unavailable',
      detail: 'abandoned: the calling agent exited',
    });
  });
});
