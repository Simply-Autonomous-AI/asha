// A remote caller's chat (the web plan cloud-connect-inference.md R40, R41; A19's supervisor half): the gateway call an
// agent's chatCall makes, with no agent — the body reaches the model server, the lease is `evict: false`, nothing is
// written to a transcript, the span is an asha.chat at the root of its own trace with the caller `remote`, and no span,
// log line or transcript holds any text of the request or its answer. A model not installed, or whose licence is not
// agreed, is refused as the gateway refuses a model it cannot serve: `unavailable`, data, never a throw.

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AgentRequestInvalid, AgentSupervisor } from '../../src/daemon/agents/index.js';
import { Definitions } from '../../src/daemon/definitions/index.js';
import { ChannelFileSpaces } from '../../src/daemon/files/index.js';
import type { CallOutput } from '../../src/daemon/model-gateway/index.js';
import { ModelServerRefused } from '../../src/daemon/model-server/index.js';
import { StateStore, nodeStateFs } from '../../src/daemon/state/index.js';
import { DaemonTracer, type TraceRecord } from '../../src/daemon/traces/index.js';
import type { TranscriptSink } from '../../src/daemon/transcripts/index.js';
import { DEFAULT_MAX_TOKENS } from '../../src/shared/protocol.js';
import {
  FIXTURE_CHAT_DEFAULTS,
  FakeModelServer,
  FakeRuntime,
  FakeStore,
  fakeVmAllocations,
  fixtureRoot,
} from '../helpers/daemon-fakes.js';
import { FakeFetch, NO_JOBS_TO_RESET, RecordingLogger, RecordingRunModels } from '../helpers/fakes.js';
import { agreeToLicences } from '../helpers/licences.js';
import { sseResponse } from '../helpers/llama-stream.js';
import { testModules } from '../helpers/modules.js';
import { redact } from '../../src/daemon/modules/redact.js';

const CLOCK = (): Date => new Date('2026-09-26T00:00:00Z');
/** A string that must never leave the call: it is in the prompt and in the answer. */
const MARKER = 'zq-remote-marker-5d1c';
/** The fake model server's chat route. */
const MODEL_CHAT_URL = 'http://127.0.0.1:9999/v1/chat/completions';
/** The relayed body, as serveChatCompletion hands it on: one user turn holding the marker. */
const BODY = { messages: [{ role: 'user', content: `say ${MARKER}` }], maxTokens: 64 };
/** Nobody hangs up. */
const OPEN = new AbortController().signal;

/** Every transcript write, by kind: a remote call must make none. */
class RecordingTranscript implements TranscriptSink {
  readonly writes: string[] = [];
  channelEvent(channel: string): void {
    this.writes.push(`channelEvent ${channel}`);
  }
  conversationEnded(ended: { readonly channel: string }): void {
    this.writes.push(`conversationEnded ${ended.channel}`);
  }
  modelExchange(exchange: { readonly channel: string }): void {
    this.writes.push(`modelExchange ${exchange.channel}`);
  }
  moduleCall(call: { readonly channel: string }): void {
    this.writes.push(`moduleCall ${call.channel}`);
  }
}

/** Every log entry as text, an error's message and stack included (JSON drops an Error's own fields). */
function loggedText(logger: RecordingLogger): string {
  return JSON.stringify(logger.entries, (_key, value: unknown) =>
    value instanceof Error ? { message: value.message, stack: value.stack } : value,
  );
}

let root: string;
let home: string;

async function setup() {
  root = await fixtureRoot();
  home = await mkdtemp(join(tmpdir(), 'asha-remote-'));
  await agreeToLicences(home, root);
  const logger = new RecordingLogger();
  const runtime = new FakeRuntime();
  const store = new FakeStore();
  const modelServer = new FakeModelServer('http://127.0.0.1:9999');
  const modelFetch = new FakeFetch(() =>
    sseResponse({
      content: ['here: ', MARKER],
      usage: { prompt_tokens: 12, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 0 } },
    }),
  );
  const spans: TraceRecord[] = [];
  let spanIds = 0;
  const tracer = new DaemonTracer({
    clock: CLOCK,
    newSpanId: () => (++spanIds).toString(16).padStart(16, '0'),
    record: (r) => spans.push(r),
  });
  const files = new ChannelFileSpaces({
    runtime,
    logger,
    homeId: 'abcd1234',
    runId: '0123abcd',
    clock: CLOCK,
    ownSecrets: () => [],
  });
  const transcript = new RecordingTranscript();
  const supervisor = new AgentSupervisor({
    definitions: new Definitions(root, []),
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
    clock: CLOCK,
    state: new StateStore({
      dir: join(home, 'state'),
      fs: nodeStateFs,
      logger,
      clock: CLOCK,
      insideGitTree: () => Promise.resolve(false),
    }),
    daemonStartedAt: '2026-09-26T00:00:00.000Z',
    files,
    modules: testModules({ runtime, files, home, logger, root, installed: new Map(), now: () => CLOCK().getTime() }),
    userHome: home,
    vmResources: () => Promise.resolve({ memoryGiB: 8, cpus: 4 }),
    vmAllocations: () => Promise.resolve(fakeVmAllocations(8, 4)),
    hwMemsizeBytes: () => 48 * 2 ** 30,
    llamaServerVersion: () => Promise.resolve({ ok: true, line: 'version: 0.7.0', version: [0, 7, 0] }),
    ashaHome: home,
    resources: {
      check: () => Promise.resolve({ ok: true }),
      holding: () => false,
      heldGiB: () => 0,
      free: () => Promise.resolve({ freeGiB: 100 }),
    },
    jobs: NO_JOBS_TO_RESET,
    runModels: new RecordingRunModels(),
    // No secret is stored in this test's home: the daemon's redaction with none (R192).
    redacted: (text) => redact(text, []),
    transcript,
  });
  return { logger, store, modelServer, modelFetch, spans, transcript, supervisor };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'], now: 0 });
});
afterEach(async () => {
  vi.useRealTimers();
  for (const dir of [root, home]) await rm(dir, { recursive: true, force: true });
});

describe('remoteChatCall (cloud-connect-inference R40, R41)', () => {
  it('sends the body to the gateway with the entry’s own settings, and answers the model’s reply', async () => {
    const t = await setup();
    const done = await t.supervisor.remoteChatCall('tiny-model', BODY, OPEN);
    expect(done.response).toEqual({ ok: true, text: `here: ${MARKER}`, toolCalls: [] });
    expect(done.finishReason).toBe('stop');
    expect(done.stats).toMatchObject({ promptTokens: 12, completionTokens: 3, cachedTokens: 0 });
    expect(t.modelFetch.requests.map((r) => r.url)).toEqual([MODEL_CHAT_URL]);
    expect(t.modelFetch.bodies()[0]).toMatchObject({
      ...FIXTURE_CHAT_DEFAULTS,
      model: 'tiny-model',
      messages: [{ role: 'user', content: `say ${MARKER}` }],
      max_tokens: 64,
      stream: true,
    });
  });

  it('leases the model with evict: false, and releases the lease when the call ends', async () => {
    const t = await setup();
    await t.supervisor.remoteChatCall('tiny-model', BODY, OPEN);
    expect(t.modelServer.leased).toEqual(['tiny-model']);
    expect(t.modelServer.leaseOptions).toEqual([{ evict: false }]);
    expect(t.modelServer.held).toBe(0);
    expect(t.store.asked).toEqual(['tiny-model']);
    expect(t.store.ensured).toEqual([]);
  });

  it('writes nothing to any transcript', async () => {
    const t = await setup();
    await t.supervisor.remoteChatCall('tiny-model', BODY, OPEN);
    expect(t.transcript.writes).toEqual([]);
  });

  it('opens one asha.chat, the root of a fresh trace, in no channel, its handle remote, and ends it ok', async () => {
    const t = await setup();
    const done = await t.supervisor.remoteChatCall('tiny-model', BODY, OPEN);
    expect(t.spans).toEqual([
      {
        traceId: expect.any(String) as unknown,
        spanId: '0000000000000001',
        parentSpanId: null,
        name: 'asha.chat',
        kind: 'model_call',
        channel: '',
        handle: 'remote',
        start: '2026-09-26T00:00:00.000Z',
        end: '2026-09-26T00:00:00.000Z',
        status: 'ok',
        reason: null,
      },
    ]);
    // 32 lowercase hex: matches "4bf92f3577b34da6a3ce929d0e0e4736", rejects "4BF92F35" (https://regex101.com/r/7fQp2D/1).
    expect(t.spans[0]?.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(done.call).toBe('0000000000000001');
    expect(t.supervisor.modelCallsInFlight()).toEqual([]);
  });

  it('puts no text of the request or the answer in any span, log line or transcript', async () => {
    const t = await setup();
    await t.supervisor.remoteChatCall('tiny-model', BODY, OPEN);
    expect(JSON.stringify(t.spans)).not.toContain(MARKER);
    expect(loggedText(t.logger)).not.toContain(MARKER);
    expect(t.transcript.writes.join('\n')).not.toContain(MARKER);
    expect(t.logger.entries.filter((e) => e.event === 'model.chat')).toEqual([
      {
        level: 'info',
        event: 'model.chat',
        fields: {
          caller: 'remote',
          model: 'tiny-model',
          ms: 0,
          ttfcMs: 0,
          chunks: expect.any(Number) as unknown,
          promptTokens: 12,
          completionTokens: 3,
          cachedTokens: 0,
          toolCallCount: 0,
        },
      },
    ]);
  });

  it('tells onOutput begin first, then each delta under the span id', async () => {
    const t = await setup();
    const outputs: [CallOutput, string][] = [];
    await t.supervisor.remoteChatCall('tiny-model', BODY, OPEN, (output, call) => outputs.push([output, call]));
    expect(outputs[0]).toEqual([{ part: 'begin' }, '0000000000000001']);
    expect(outputs.slice(1).filter(([o]) => o.part === 'text')).toEqual([
      [{ part: 'text', text: 'here: ' }, '0000000000000001'],
      [{ part: 'text', text: MARKER }, '0000000000000001'],
    ]);
  });

  it('answers a model that is not installed unavailable, as data: no download, no lease, no model call, no span', async () => {
    const t = await setup();
    t.store.missing.add('tiny-model');
    const done = await t.supervisor.remoteChatCall('tiny-model', BODY, OPEN);
    expect(done).toEqual({
      response: {
        ok: false,
        reason: 'unavailable',
        detail: 'model tiny-model is not installed on this machine: a remote caller never downloads one',
      },
      call: '',
      stats: { ttfcMs: null, chunks: 0, promptTokens: null, completionTokens: null, cachedTokens: null },
      finishReason: null,
    });
    expect([t.store.ensured, t.modelServer.leased, t.modelFetch.requests, t.spans]).toEqual([[], [], [], []]);
    expect(t.logger.entries.filter((e) => e.event === 'model.chat_failed').map((e) => e.fields['reason'])).toEqual([
      'unavailable',
    ]);
  });

  it('answers a model whose licence is not agreed unavailable, naming the licence, leasing nothing', async () => {
    const t = await setup();
    // Agreed at revision a…a; the entry now pins c…c, a new fingerprint the home has not agreed to (licence-agreement R1).
    const file = join(root, 'catalogue', 'tiny-model.json');
    const entry = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
    const revision = 'c'.repeat(40);
    await writeFile(
      file,
      JSON.stringify({
        ...entry,
        revision,
        license: {
          id: 'apache-2.0',
          source: `https://huggingface.co/Org/Tiny-GGUF/blob/${revision}/README.md`,
          verified: '2026-09-26',
        },
      }),
    );
    const done = await t.supervisor.remoteChatCall('tiny-model', BODY, OPEN);
    expect(done.response).toEqual({
      ok: false,
      reason: 'unavailable',
      detail:
        'licences not agreed: apache-2.0 (tiny-model): launch from the portal or a terminal to agree, or add --accept-all-licenses',
    });
    expect([t.store.asked, t.modelServer.leased, t.modelFetch.requests, t.spans]).toEqual([[], [], [], []]);
  });

  it('answers a start the scheduler refuses insufficient_resources, with its detail, the span ended so', async () => {
    const t = await setup();
    t.modelServer.startFailure = new ModelServerRefused('tiny-model', 'insufficient resources: tiny-model needs 1 GiB');
    const done = await t.supervisor.remoteChatCall('tiny-model', BODY, OPEN);
    expect(done.response).toEqual({
      ok: false,
      reason: 'insufficient_resources',
      detail: 'insufficient resources: tiny-model needs 1 GiB',
    });
    expect(t.modelServer.leaseOptions).toEqual([{ evict: false }]);
    expect(t.spans.map((s) => [s.status, s.reason])).toEqual([['error', 'insufficient_resources']]);
    expect(t.modelFetch.requests).toEqual([]);
  });

  it('refuses a body naming images or sounds before anything is asked: a relayed request names no file', async () => {
    const t = await setup();
    for (const extra of [{ images: ['/channel/a.png'] }, { audio: ['/channel/a.wav'] }])
      await expect(t.supervisor.remoteChatCall('tiny-model', { ...BODY, ...extra }, OPEN)).rejects.toThrow(
        new AgentRequestInvalid('a remote call carries no images or sounds: it may name no file'),
      );
    expect([t.store.asked, t.modelServer.leased, t.spans]).toEqual([[], [], []]);
  });
});

describe('remoteChatBounds (cloud-connect-inference R40)', () => {
  it('gives the entry’s id, DEFAULT_MAX_TOKENS when it records no output figure, and its chat settings’ thinking', async () => {
    const t = await setup();
    expect(await t.supervisor.remoteChatBounds('tiny-model')).toEqual({
      model: 'tiny-model',
      maxTokens: DEFAULT_MAX_TOKENS,
      thinking: false,
      lowersMaxTokens: true,
    });
  });

  it('gives the entry’s own output figure, and thinking when its chat settings turn it on', async () => {
    const t = await setup();
    const file = join(root, 'catalogue', 'tiny-model.json');
    const entry = JSON.parse(await readFile(file, 'utf8')) as { serve: object };
    await writeFile(
      file,
      JSON.stringify({
        ...entry,
        chat: { temperature: 0.5, chat_template_kwargs: { enable_thinking: true } },
        serve: {
          ...entry.serve,
          output: { tokens: 6_000, stated: 6_000, source: 'https://example.invalid/card', verified: '2026-09-26' },
        },
      }),
    );
    expect(await t.supervisor.remoteChatBounds('tiny-model')).toEqual({
      model: 'tiny-model',
      maxTokens: 6_000,
      thinking: true,
      lowersMaxTokens: true,
    });
  });
});
