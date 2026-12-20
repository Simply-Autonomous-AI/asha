// The agent SDK's calls that reach the daemon's state routes (docs/plans/chat.md, step 11; design 5.12, 5.13; R51, R55),
// through the real `HarnessClient` against a fake daemon (every request recorded) and through `serveAgent`'s context:
// `saveState` posts `{}` to `/agent/v1/state/save`, bounded, and resolves when the daemon answers 200; a refusal is a
// HarnessRequestError, and a save the daemon could not make or an agent being stopped is the `StateSaveError` that says
// why and whether trying again can work. `eraseThread(user, thread)` posts `{user, thread}` to
// `/agent/v1/channel/erase-thread`, bounded, resolves on 200 and throws the daemon's refusal (403, 400, 500) as a
// HarnessRequestError that carries neither the user nor the thread. `context.streamChat` hands its request, piece callback and
// abort signal to the client, and says so when the client cannot stream (the call itself is tested in agent-sdk-stream-chat.test.ts).

import { tmpdir } from 'node:os';

import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';
import { describe, expect, it } from 'vitest';

import {
  AgentTelemetry,
  HarnessClient,
  HarnessRequestError,
  StateSaveError,
  TRACE_LIMITS,
  serveAgent,
  type AgentContext,
  type AgentProcess,
  type BlackboardClient,
  type ChannelClient,
  type DeliveryHandler,
  type ModelClient,
  type ToolOutcomeLike,
} from '../../src/agent-sdk/index.js';
import type { ChatRequest } from '../../src/shared/protocol.js';
import { DEFAULT_SPACE_BOUNDS } from '../../src/shared/allowance.js';
import { present } from '../../src/shared/assert-present.js';
import {
  Routes,
  STATE_SAVE_MAX_MS,
  THREAD_ERASE_MAX_MS,
  type AgentInfo,
  type ChannelMessage,
  type ConversationMessage,
  type Delivery,
  type ModuleToolOffer,
  type PostRequest,
} from '../../src/shared/protocol.js';
import { traceIdFor } from '../../src/shared/trace-id.js';
import { FakeFetch, RecordingAgentLog, json } from '../helpers/fakes.js';

const telemetry = (): AgentTelemetry =>
  new AgentTelemetry({
    exporter: new InMemorySpanExporter(),
    writeLine: () => undefined,
    maxQueueSize: TRACE_LIMITS.maxQueueSize,
    maxExportBatchSize: TRACE_LIMITS.maxExportBatchSize,
  });

const clientOver = (transport: FakeFetch): HarnessClient =>
  new HarnessClient({
    environment: { harnessUrl: 'http://host.test:4321', agentToken: 'tok' },
    chatTimeoutMs: 1_000,
    requestTimeoutMs: 3_000,
    filesRequestTimeoutMs: 30_000,
    streamIdleTimeoutMs: 1_000,
    fetch: transport.fetch,
    telemetry: telemetry(),
  });

describe('HarnessClient.saveState: POST /agent/v1/state/save (R51)', () => {
  it('posts an empty body with the agent token to the save route and resolves on 200', async () => {
    const transport = new FakeFetch(() => json(200, { ok: true }));
    await expect(clientOver(transport).saveState()).resolves.toBeUndefined();
    expect(transport.requests.map((r) => [r.url, r.init?.method])).toEqual([
      [`http://host.test:4321${Routes.agentStateSave}`, 'POST'],
    ]);
    expect(transport.bodies()).toEqual([{}]);
    expect(new Headers(transport.requests[0]?.init?.headers).get('authorization')).toBe('Bearer tok');
  });

  it('is bounded: the request carries a signal, which the longest a save may wait ends', async () => {
    const transport = new FakeFetch(() => json(200, { ok: true }));
    await clientOver(transport).saveState();
    const signal = present(transport.requests[0]?.init?.signal, 'the request signal');
    expect([signal.aborted, STATE_SAVE_MAX_MS]).toEqual([false, 130_000]);
  });

  it.each([
    ['over_bound', true],
    ['write_failed', true],
    ['timeout', true],
    ['stopping', false],
    ['left', false],
  ])('a 503 for %s is a StateSaveError carrying the reason, retryable %s', async (reason, retryable) => {
    const body = { error: 'the save failed', reason, retryable };
    const transport = new FakeFetch(() => json(503, body));
    const error = await clientOver(transport)
      .saveState()
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StateSaveError);
    expect(error).toBeInstanceOf(HarnessRequestError);
    const refused = error as StateSaveError;
    expect([refused.status, refused.route, refused.reason, refused.retryable]).toEqual([
      503,
      Routes.agentStateSave,
      reason,
      retryable,
    ]);
  });

  it('any other refusal — a 400 for an agent that persists nothing, a 503 with no reason — is a plain HarnessRequestError', async () => {
    const refusal = JSON.stringify({ error: 'this agent persists nothing, so there is nothing to save' });
    const refused = await clientOver(new FakeFetch(() => new Response(refusal, { status: 400 })))
      .saveState()
      .catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(HarnessRequestError);
    expect(refused).not.toBeInstanceOf(StateSaveError);
    expect((refused as HarnessRequestError).status).toBe(400);
    const unreadable = await clientOver(new FakeFetch(() => new Response('<html>', { status: 503 })))
      .saveState()
      .catch((e: unknown) => e);
    expect(unreadable).toBeInstanceOf(HarnessRequestError);
    expect(unreadable).not.toBeInstanceOf(StateSaveError);
  });
});

// ---------------------------------------------------------------- the context

const message = (): ConversationMessage => ({
  id: 'm1',
  channel: 'main',
  conversation: 'm1',
  user: 'alice',
  from: 'alice',
  to: 'keep-1',
  kind: 'input',
  text: 'hello',
  at: '2026-12-16T00:00:00.000Z',
});
const delivery = (): Delivery => ({
  deliveryId: 'd1',
  message: message(),
  traceparent: `00-${traceIdFor('m1')}-${'a'.repeat(16)}-01`,
});

/** A scripted harness client: one delivery, then the stream's end; what the context hands on is recorded. */
class Client implements ModelClient, ChannelClient, BlackboardClient {
  readonly requestTimeoutMs = 1_000;
  readonly acks: string[] = [];
  /** How many times the context asked for a save. */
  saves = 0;
  /** Each erase the context asked for, as (user, thread). */
  readonly erases: [string, string][] = [];
  constructor(
    private readonly saveOutcome: 'saved' | Error | 'absent',
    private readonly eraseOutcome: 'erased' | Error | 'absent' = 'erased',
    private readonly streamOutcome: 'streamed' | Error | 'absent' = 'streamed',
  ) {}
  /** Each streaming call the context asked for: its request, and whether its signal was the one it was given. */
  readonly streams: { readonly request: ChatRequest; readonly signal: AbortSignal }[] = [];
  get streamChat(): ModelClient['streamChat'] {
    const outcome = this.streamOutcome;
    if (outcome === 'absent') return undefined;
    return (request, onText, signal) => {
      this.streams.push({ request, signal });
      onText('Hel');
      onText('lo');
      return outcome === 'streamed'
        ? Promise.resolve({ ok: true, text: 'Hello', toolCalls: [] })
        : Promise.reject(outcome);
    };
  }
  get eraseThread(): ((user: string, thread: string) => Promise<void>) | undefined {
    const outcome = this.eraseOutcome;
    if (outcome === 'absent') return undefined;
    return (user, thread) => {
      this.erases.push([user, thread]);
      return outcome === 'erased' ? Promise.resolve() : Promise.reject(outcome);
    };
  }
  get saveState(): (() => Promise<void>) | undefined {
    const outcome = this.saveOutcome;
    if (outcome === 'absent') return undefined;
    return () => {
      this.saves += 1;
      return outcome === 'saved' ? Promise.resolve() : Promise.reject(outcome);
    };
  }
  moduleCall(): Promise<ToolOutcomeLike> {
    return Promise.reject(new Error('unused'));
  }
  open() {
    let done = false;
    const modules: ModuleToolOffer[] = [];
    return Promise.resolve({
      handle: 'keep-1',
      channel: 'main',
      run: '0123abcd',
      tools: [],
      prompt: 'x',
      guidance: [],
      modules,
      bounds: () => DEFAULT_SPACE_BOUNDS,
      deliveries: {
        [Symbol.asyncIterator]: () => ({
          next: (): Promise<IteratorResult<Delivery>> => {
            if (done) return Promise.resolve({ done: true, value: undefined });
            done = true;
            return Promise.resolve({ done: false, value: delivery() });
          },
        }),
      },
    });
  }
  post(request: PostRequest): Promise<ChannelMessage> {
    return Promise.resolve({ ...message(), kind: request.kind, text: request.text });
  }
  postFiles(): Promise<never> {
    return Promise.reject(new Error('unused'));
  }
  ack(deliveryId: string): Promise<void> {
    this.acks.push(deliveryId);
    return Promise.resolve();
  }
  consult(): Promise<never> {
    return Promise.reject(new Error('unused'));
  }
  answerCall(): Promise<never> {
    return Promise.reject(new Error('unused'));
  }
  size(): Promise<never> {
    return Promise.reject(new Error('unused'));
  }
  space(): Promise<never> {
    return Promise.reject(new Error('unused'));
  }
  resume(): Promise<never> {
    return Promise.reject(new Error('unused'));
  }
  roster(): Promise<AgentInfo[]> {
    return Promise.resolve([]);
  }
  blackboardRead(): Promise<never> {
    return Promise.reject(new Error('unused'));
  }
  blackboardPost(): Promise<never> {
    return Promise.reject(new Error('unused'));
  }
  chat(): Promise<never> {
    return Promise.reject(new Error('unused'));
  }
}

const NO_SIGNALS: AgentProcess = { onTerminate: () => () => undefined, exit: () => undefined };

/** Serves the client's one delivery to `handler`, which is given the agent's context. */
async function serve(client: Client, handler: DeliveryHandler): Promise<void> {
  await serveAgent({
    client,
    telemetry: telemetry(),
    name: 'keep',
    handler,
    process: NO_SIGNALS,
    imageTools: {
      manifest: { tools: [], answerTools: [], keepsMemory: false, eraseUser: false, stateSchema: null },
      handlers: {},
    },
    workspace: tmpdir(),
    channelSpace: null,
    log: new RecordingAgentLog(),
    drainMs: 1_000,
  });
}

describe("context.saveState (R51, R52): the client's save, asked from a handler", () => {
  it('asks the client once and resolves when it does', async () => {
    const client = new Client('saved');
    let result = 'not run';
    await serve(client, async (_delivery: Delivery, context: AgentContext) => {
      await context.saveState();
      result = 'resolved';
    });
    expect([result, client.saves, client.acks]).toEqual(['resolved', 1, ['d1']]);
  });

  it("a save the daemon refused is the handler's error, as it came: nothing is swallowed", async () => {
    const failure = new StateSaveError(Routes.agentStateSave, 503, '{}', 'over_bound', true);
    const client = new Client(failure);
    let caught: unknown;
    await serve(client, async (_delivery: Delivery, context: AgentContext) => {
      caught = await context.saveState().catch((e: unknown) => e);
    });
    expect(caught).toBe(failure);
  });

  it('with a client that cannot save, says so loudly rather than answering as if it had', async () => {
    const client = new Client('absent');
    let caught: unknown;
    await serve(client, async (_delivery: Delivery, context: AgentContext) => {
      caught = await Promise.resolve()
        .then(() => context.saveState())
        .catch((e: unknown) => e);
    });
    expect((caught as Error).message).toBe('saveState: this client cannot save: a defect in the agent');
  });
});

describe('HarnessClient.eraseThread: POST /agent/v1/channel/erase-thread (R14, R55)', () => {
  it('posts the user and the thread with the agent token to the erase route and resolves on 200', async () => {
    const transport = new FakeFetch(() => json(200, { ok: true, lines: 4, bytes: 120 }));
    await expect(clientOver(transport).eraseThread('alice', 'week-42')).resolves.toBeUndefined();
    expect(transport.requests.map((r) => [r.url, r.init?.method])).toEqual([
      [`http://host.test:4321${Routes.agentEraseThread}`, 'POST'],
    ]);
    expect(transport.bodies()).toEqual([{ user: 'alice', thread: 'week-42' }]);
    expect(new Headers(transport.requests[0]?.init?.headers).get('authorization')).toBe('Bearer tok');
  });

  it('is bounded: the request carries a signal, which the longest an erase may take ends', async () => {
    const transport = new FakeFetch(() => json(200, { ok: true, lines: 0, bytes: 0 }));
    await clientOver(transport).eraseThread('alice', 'week-42');
    const signal = present(transport.requests[0]?.init?.signal, 'the request signal');
    expect([signal.aborted, THREAD_ERASE_MAX_MS]).toEqual([false, 60_000]);
  });

  it.each([
    [403, 'forbidden: this agent holds no call or delivery of that user'],
    [400, 'thread must be 1 to 64 of A-Z a-z 0-9 _ -'],
    [500, 'the erase failed in 1 of 2 files; 5 lines were erased from the others'],
  ])(
    'a %s is a HarnessRequestError with the route, the status and the daemon’s words, and no user or thread',
    async (status, error) => {
      const body = JSON.stringify({ error });
      const refused = await clientOver(new FakeFetch(() => new Response(body, { status })))
        .eraseThread('alice', 'week-42')
        .catch((e: unknown) => e);
      expect(refused).toBeInstanceOf(HarnessRequestError);
      const failure = refused as HarnessRequestError;
      expect([failure.route, failure.status]).toEqual([Routes.agentEraseThread, status]);
      expect(failure.message).toContain(error);
      expect(failure.message).not.toMatch(/alice|week-42/);
    },
  );
});

describe("context.eraseThread (R14, R55): the client's erase, asked from a handler", () => {
  it('asks the client with the user and the thread, and resolves when it does', async () => {
    const client = new Client('saved', 'erased');
    let result = 'not run';
    await serve(client, async (_delivery: Delivery, context: AgentContext) => {
      await context.eraseThread('alice', 'week-42');
      result = 'resolved';
    });
    expect([result, client.erases, client.acks]).toEqual(['resolved', [['alice', 'week-42']], ['d1']]);
  });

  it("an erase the daemon refused is the handler's error, as it came: nothing is swallowed", async () => {
    const failure = new HarnessRequestError(Routes.agentEraseThread, 403, '{}');
    const client = new Client('saved', failure);
    let caught: unknown;
    await serve(client, async (_delivery: Delivery, context: AgentContext) => {
      caught = await context.eraseThread('alice', 'week-42').catch((e: unknown) => e);
    });
    expect(caught).toBe(failure);
  });

  it('with a client that cannot erase, says so loudly rather than answering as if it had', async () => {
    const client = new Client('saved', 'absent');
    let caught: unknown;
    await serve(client, async (_delivery: Delivery, context: AgentContext) => {
      caught = await Promise.resolve()
        .then(() => context.eraseThread('alice', 'week-42'))
        .catch((e: unknown) => e);
    });
    expect((caught as Error).message).toBe('eraseThread: this client cannot erase: a defect in the agent');
  });
});

describe("context.streamChat (R13): the client's streaming call, asked from a handler", () => {
  const ASK: ChatRequest = { messages: [{ role: 'user', content: 'say hello' }], maxTokens: 8 };

  it('hands the request, the piece callback and the abort signal to the client, and answers what it answers', async () => {
    const client = new Client('saved', 'erased', 'streamed');
    const abort = new AbortController();
    const pieces: string[] = [];
    let answer: unknown;
    await serve(client, async (_delivery: Delivery, context: AgentContext) => {
      answer = await context.streamChat(
        ASK,
        (piece) => {
          pieces.push(piece);
        },
        abort.signal,
      );
    });
    expect(answer).toEqual({ ok: true, text: 'Hello', toolCalls: [] });
    expect(pieces).toEqual(['Hel', 'lo']);
    expect(client.streams).toEqual([{ request: ASK, signal: abort.signal }]);
  });

  it("a call the client failed is the handler's error, as it came: nothing is swallowed", async () => {
    const failure = new HarnessRequestError(Routes.agentChatCompletions, 400, '{}');
    const client = new Client('saved', 'erased', failure);
    let caught: unknown;
    await serve(client, async (_delivery: Delivery, context: AgentContext) => {
      caught = await context.streamChat(ASK, () => undefined, new AbortController().signal).catch((e: unknown) => e);
    });
    expect(caught).toBe(failure);
  });

  it('with a client that cannot stream, says so loudly rather than answering as if it had', async () => {
    const client = new Client('saved', 'erased', 'absent');
    let caught: unknown;
    await serve(client, async (_delivery: Delivery, context: AgentContext) => {
      caught = await Promise.resolve()
        .then(() => context.streamChat(ASK, () => undefined, new AbortController().signal))
        .catch((e: unknown) => e);
    });
    expect((caught as Error).message).toBe('streamChat: this client cannot stream: a defect in the agent');
  });
});
