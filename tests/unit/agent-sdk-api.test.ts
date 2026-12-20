// The agent SDK's routes (docs/plans/chat.md, step 6; design 5.4, 5.6, 5.10, 5.11; R25, R26): `serveApi` builds the
// document an image describes its API with, and refuses at construction whatever `parseApiDocument` refuses; the
// calls the daemon sends down the agent's one stream (`api_call`, `api_cancel`) are answered beside a delivery and
// beside each other, each by exactly one POST, its input checked before the handler and its answer before it leaves;
// `EventFeed` numbers, keeps and resumes a stream's events; the SIGTERM drain waits for a call within its bound; and a
// stream's collector is let go the moment the daemon cancels it, a cancel that comes after a stop still silencing the
// stream's end (R29).
// Everything runs through the real `HarnessClient` and `serveAgent` against a fake daemon (the stream a test feeds
// by hand, every POST recorded), with the clock, the ids and the timers the SDK needs injected.

import { getEventListeners } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { diag } from '@opentelemetry/api';
import { loggingErrorHandler, setGlobalErrorHandler } from '@opentelemetry/core';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

import {
  AgentTelemetry,
  ApiError,
  EventFeed,
  HarnessClient,
  HarnessRequestError,
  SIGTERM_EXIT_CODE,
  TRACE_LIMITS,
  serveAgent,
  serveApi,
  type AgentContext,
  type AgentProcess,
  type ApiAnswer,
  type ApiEnvironment,
  type ApiRequest,
  type ApiRoute,
  type ApiStreamRoute,
  type DeliveryHandler,
  type ServedApi,
} from '../../src/agent-sdk/index.js';
import { ApiDocumentInvalid, parseApiDocument } from '../../src/shared/api-document.js';
import { present } from '../../src/shared/assert-present.js';
import {
  API_ANSWER_MAX_BYTES,
  API_EVENT_MAX_BYTES,
  Routes,
  type ApiAnswerRequest,
  type ApiCallEvent,
  type ApiEventLine,
  type ApiEventsRequest,
} from '../../src/shared/protocol.js';
import { traceIdFor } from '../../src/shared/trace-id.js';
import { FakeFetch, RecordingAgentLog, json } from '../helpers/fakes.js';
import { until } from '../helpers/until.js';

// ---------------------------------------------------------------------------------------------------------------------
// The test's own clock, ids and timers: what the SDK is given in place of Date, randomBytes and setTimeout.

class TestEnvironment {
  now = 1_000_000;
  private serial = 0;
  private readonly timers: { readonly at: number; readonly fire: () => void; cancelled: boolean }[] = [];

  /** Ids are 16 hex characters, counted from 1: the first one asked for is `0000000000000001`. */
  readonly environment: ApiEnvironment = {
    now: () => this.now,
    id: () => (++this.serial).toString(16).padStart(16, '0'),
    timer: (ms, fire) => {
      const timer = { at: this.now + ms, fire, cancelled: false };
      this.timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    random: (below) => {
      this.asked.push(below);
      return this.draw(below);
    },
  };

  /** What `random` was asked for, each time: the number its answer must be below. */
  readonly asked: number[] = [];
  private serialDraw = 0;

  /** What `random` answers: 0, 1, 2 and so on, so that each log's base is the next one, until a test puts its own here. */
  draw: (below: number) => number = () => this.serialDraw++;

  /** The delays still waiting, in ms from now. */
  pending(): number[] {
    return this.timers.filter((t) => !t.cancelled).map((t) => t.at - this.now);
  }

  /** Moves the clock on and runs, in the order they were set, the timers that are due. */
  advance(ms: number): void {
    this.now += ms;
    for (const timer of this.timers.filter((t) => !t.cancelled && t.at <= this.now)) {
      timer.cancelled = true;
      timer.fire();
    }
  }
}

/** The id of the first feed a TestEnvironment makes. */
const FEED = '0000000000000001';
const MINUTE_MS = 60_000;
/** A position of the first feed a TestEnvironment makes: `<feed id>.<count>`, e.g. "0000000000000001.17". */
const POSITION = new RegExp(`^${FEED}\\.[0-9]+$`, 'u');

/** An environment whose ids are all `id`, so that a second feed has an id of its own. */
function environmentWithId(id: string): ApiEnvironment {
  const env = new TestEnvironment();
  return { ...env.environment, id: () => id };
}

// ---------------------------------------------------------------------------------------------------------------------
// Shapes and routes

const COUNTER = {
  type: 'object',
  properties: { id: { type: 'string', maxLength: 40 }, value: { type: 'integer' } },
  required: ['id', 'value'],
} as const;
const CREATE = {
  type: 'object',
  properties: {
    name: { type: 'string', minLength: 1, maxLength: 40 },
    start: { type: 'integer', minimum: 0, maximum: 1_000 },
  },
  required: ['name'],
} as const;
const LISTING = {
  type: 'object',
  properties: { counters: { type: 'array', maxItems: 50, items: COUNTER } },
  required: ['counters'],
} as const;

type Handle = ApiRoute['handle'];

const ok = (body: unknown): Promise<ApiAnswer> => Promise.resolve({ status: 200, body });
const aCounter: Handle = () => ok({ id: 'a', value: 1 });

function readRoute(handle: Handle = aCounter): ApiRoute {
  return {
    id: 'readCounter',
    method: 'GET',
    path: '/counters/{id}',
    summary: 'Read a counter',
    output: COUNTER,
    handle,
  };
}
function makeRoute(handle: Handle = aCounter): ApiRoute {
  return {
    id: 'makeCounter',
    method: 'POST',
    path: '/counters',
    summary: 'Make a counter',
    input: CREATE,
    output: COUNTER,
    handle,
  };
}
function listRoute(handle: Handle = () => ok({ counters: [] })): ApiRoute {
  return {
    id: 'listCounters',
    method: 'GET',
    path: '/counters',
    summary: 'List the counters',
    query: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 50 },
        order: { type: 'string', enum: ['up', 'down'] },
      },
    },
    output: LISTING,
    handle,
  };
}
function slowRoute(handle: Handle): ApiRoute {
  return {
    id: 'slowCounter',
    method: 'GET',
    path: '/slow',
    summary: 'A call that takes a while',
    output: COUNTER,
    handle,
  };
}
function streamRoute(feed: EventFeed): ApiStreamRoute {
  return { id: 'counterEvents', path: '/counters/events', summary: 'Changes to the counters', event: COUNTER, feed };
}

function served(env: TestEnvironment, ...routes: readonly (ApiRoute | ApiStreamRoute)[]): ServedApi {
  return serveApi({ title: 'Counters', version: '1.0.0', routes, environment: env.environment });
}

/** An `api_call` as the daemon sends it. */
function call(
  id: string,
  operation: string,
  over: Partial<Omit<ApiCallEvent, 'type' | 'id' | 'operation'>> = {},
): ApiCallEvent {
  return { type: 'api_call', id, operation, user: 'alice', params: {}, query: {}, deadlineMs: 15_000, ...over };
}

function gate(): { readonly wait: Promise<void>; readonly open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

/** A promise rejected with `value`, whatever it is: a handler may throw a value that is no Error, and the SDK must answer it. */
function rejected(value: unknown): Promise<never> {
  const reason = value as Error;
  return Promise.reject(reason);
}

/** What `run` throws, or `'nothing thrown'`. */
function thrownBy(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return 'nothing thrown';
}

// ---------------------------------------------------------------------------------------------------------------------
// The fake daemon: the one stream a test feeds by hand, and every POST the agent makes, recorded

const ENV = { harnessUrl: 'http://host.test:4321', agentToken: 'tok' };
const NAME = 'counter';
const WELCOME = {
  type: 'welcome',
  handle: 'counter-1',
  channel: 'main',
  run: '0123abcd',
  tools: [],
  prompt: 'you test.',
  guidance: [],
};

const strayLines: string[] = [];

function telemetry(): AgentTelemetry {
  return new AgentTelemetry({
    exporter: new InMemorySpanExporter(),
    writeLine: (line) => strayLines.push(line),
    maxQueueSize: TRACE_LIMITS.maxQueueSize,
    maxExportBatchSize: TRACE_LIMITS.maxExportBatchSize,
  });
}

function clientOver(transport: FakeFetch, t: AgentTelemetry = telemetry()): HarnessClient {
  return new HarnessClient({
    environment: ENV,
    chatTimeoutMs: 1_000,
    requestTimeoutMs: 3_000,
    filesRequestTimeoutMs: 30_000,
    streamIdleTimeoutMs: 1_000,
    fetch: transport.fetch,
    telemetry: t,
  });
}

const WORKSPACE = mkdtempSync(join(tmpdir(), 'asha-sdk-api-'));
afterAll(() => {
  rmSync(WORKSPACE, { recursive: true, force: true });
});
const NO_TOOLS = {
  imageTools: {
    manifest: { tools: [], answerTools: [], keepsMemory: false, eraseUser: false, stateSchema: null },
    handlers: {},
  },
  workspace: WORKSPACE,
  channelSpace: null,
  drainMs: 1_000,
} as const;
const NO_SIGNALS: AgentProcess = { onTerminate: () => () => undefined, exit: () => undefined };

// Each AgentTelemetry installs the process-wide OpenTelemetry error handler and diag logger: the defaults go back
// after every test, so nothing one test's exporter reports later reaches the next test's lines.
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  setGlobalErrorHandler(loggingErrorHandler());
  diag.disable();
  expect(strayLines.splice(0), 'export-failure lines a test did not expect').toEqual([]);
});

interface Post {
  readonly route: string;
  readonly body: unknown;
}

class FakeDaemon {
  readonly posts: Post[] = [];
  /** The status the daemon answers a call's POSTs with, in place of 200: a call it has given up on is 404. */
  readonly statuses = new Map<string, number>();
  /** A gate a call's POSTs wait at, until the test opens it. */
  readonly holds = new Map<string, Promise<void>>();
  readonly transport: FakeFetch;
  private controller: ReadableStreamDefaultController<Uint8Array> | undefined;

  /** `early`: events the stream opens with, right after the welcome. */
  constructor(private readonly early: readonly unknown[] = []) {
    this.transport = new FakeFetch((url, init) => this.answer(url, init));
  }

  private async answer(url: string, init: RequestInit | undefined): Promise<Response> {
    const path = new URL(url).pathname;
    if (path === Routes.agentChannel) {
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start: (controller) => {
          this.controller = controller;
          for (const event of [WELCOME, ...this.early])
            controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
          init?.signal?.addEventListener('abort', () => {
            controller.error(init.signal?.reason);
          });
        },
      });
      return new Response(body, { status: 200 });
    }
    if (path === Routes.agentMessages)
      return json(200, {
        message: { id: 'p1', channel: 'main', conversation: 'c1', from: 'counter-1', kind: 'status' },
      });
    if (path === Routes.agentAck) return json(200, { ok: true });
    if (path.startsWith(`${Routes.agentApi}/`)) {
      const text = init?.body;
      if (typeof text !== 'string') throw new Error('an API post with no JSON text');
      this.posts.push({ route: path, body: JSON.parse(text) as unknown });
      const id = decodeURIComponent(path.slice(Routes.agentApi.length + 1).split('/')[0] ?? '');
      await this.holds.get(id);
      const status = this.statuses.get(id) ?? 200;
      return status === 200 ? json(200, { ok: true }) : json(status, { error: `status ${String(status)}` });
    }
    throw new Error(`unexpected ${url}`);
  }

  send(event: unknown): void {
    present(this.controller, 'the open stream').enqueue(new TextEncoder().encode(`${JSON.stringify(event)}\n`));
  }

  close(): void {
    present(this.controller, 'the open stream').close();
  }

  /** The bodies posted to `/agent/v1/api/<id>`: a call's answer. */
  answersOf(id: string): ApiAnswerRequest[] {
    return this.posts.filter((p) => p.route === `${Routes.agentApi}/${id}`).map((p) => p.body as ApiAnswerRequest);
  }

  /** The bodies posted to `/agent/v1/api/<id>/events`: a stream's batches. */
  batchesOf(id: string): ApiEventsRequest[] {
    return this.posts
      .filter((p) => p.route === `${Routes.agentApi}/${id}/events`)
      .map((p) => p.body as ApiEventsRequest);
  }

  /** Every line of a stream's batches, in order. */
  linesOf(id: string): ApiEventLine[] {
    return this.batchesOf(id).flatMap((batch) => [...batch.events]);
  }

  acks(): number {
    return this.transport.requests.filter((r) => new URL(r.url).pathname === Routes.agentAck).length;
  }

  joined(): boolean {
    return this.transport.requests.some((r) => new URL(r.url).pathname === Routes.agentMessages);
  }
}

interface Running {
  readonly daemon: FakeDaemon;
  readonly log: RecordingAgentLog;
  readonly finished: Promise<void>;
  /** Settles once the agent has joined and its API is started: right after `onJoined`, in the same turn. */
  readonly joined: Promise<void>;
}

/** An agent serving `api` against a fake daemon; it runs until the test closes the stream (`finish`). */
function start(
  api: ServedApi,
  over: {
    readonly handler?: DeliveryHandler;
    readonly process?: AgentProcess;
    readonly drainMs?: number;
    readonly early?: readonly unknown[];
  } = {},
): Running {
  const daemon = new FakeDaemon(over.early);
  const log = new RecordingAgentLog();
  const t = telemetry();
  const joined = gate();
  const finished = serveAgent({
    client: clientOver(daemon.transport, t),
    telemetry: t,
    name: NAME,
    handler: over.handler ?? (() => Promise.resolve()),
    process: over.process ?? NO_SIGNALS,
    ...NO_TOOLS,
    ...(over.drainMs === undefined ? {} : { drainMs: over.drainMs }),
    log,
    api,
    onJoined: joined.open,
  });
  // A failure is the test's to see when it awaits `finished`; until then it is not an unhandled rejection.
  finished.catch(() => undefined);
  return { daemon, log, finished, joined: joined.wait };
}

async function ready(running: Running): Promise<void> {
  await running.joined;
}

async function finish(running: Running): Promise<void> {
  running.daemon.close();
  await running.finished;
}

/** A process that can be sent SIGTERM by hand, and records its exit codes. */
function terminable(): {
  readonly process: AgentProcess;
  readonly terminate: () => void;
  readonly exits: number[];
  readonly exited: Promise<void>;
} {
  let listener: (() => void) | undefined;
  const exits: number[] = [];
  const done = gate();
  return {
    process: {
      onTerminate: (heard) => {
        listener = heard;
        return () => undefined;
      },
      exit: (code) => {
        exits.push(code);
        done.open();
      },
    },
    terminate: () => {
      present(listener, 'the SIGTERM listener')();
    },
    exits,
    exited: done.wait,
  };
}

function deliveryEvent(deliveryId: string): unknown {
  const conversation = `c-${deliveryId}`;
  return {
    type: 'delivery',
    delivery: {
      deliveryId,
      message: {
        id: conversation,
        channel: 'main',
        conversation,
        user: 'user-1',
        from: 'user',
        to: null,
        kind: 'input',
        text: 'hello',
        at: '2026-12-15T00:00:00.000Z',
      },
      traceparent: `00-${traceIdFor(conversation)}-00000000000000aa-01`,
    },
  };
}

/** Lets every promise already settled, and the work it started, run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
}

/** The log's entries as text, with each Error as the facade writes it (name, message, cause) and its stack: what a reader of the log sees. */
function loggedText(entries: readonly unknown[]): string {
  return JSON.stringify(entries, (_key, value: unknown) =>
    value instanceof Error ? { name: value.name, message: value.message, stack: value.stack } : value,
  );
}

const INFO = 'info';
const WARN = 'warn';
const ERROR = 'error';

// ---------------------------------------------------------------------------------------------------------------------

describe('ApiError', () => {
  it('carries its code, message, status and whether the call may be tried again (not, unless said)', () => {
    const error = new ApiError('not_found', 'no such counter', 404);
    expect(error).toBeInstanceOf(Error);
    expect([error.name, error.code, error.message, error.status, error.retryable]).toEqual([
      'ApiError',
      'not_found',
      'no such counter',
      404,
      false,
    ]);
    expect(new ApiError('busy', 'try again soon', 503, true).retryable).toBe(true);
  });

  it('refuses a status that is no error status, a code that is no name and an empty message, where it is made', () => {
    expect(thrownBy(() => new ApiError('not_found', 'no such counter', 200))).toStrictEqual(
      new RangeError("an ApiError's status must be a whole number from 400 to 599: 200"),
    );
    expect(thrownBy(() => new ApiError('not_found', 'no such counter', 404.5))).toStrictEqual(
      new RangeError("an ApiError's status must be a whole number from 400 to 599: 404.5"),
    );
    expect(thrownBy(() => new ApiError('Not Found', 'no such counter', 404))).toStrictEqual(
      new RangeError(
        'an ApiError\'s code must be lower-case letters, digits and _, beginning with a letter, at most 40: "Not Found"',
      ),
    );
    expect(thrownBy(() => new ApiError('not_found', '', 404))).toStrictEqual(
      new RangeError('an ApiError needs a message'),
    );
  });
});

// ---------------------------------------------------------------------------------------------------------------------

describe('serveApi: the document (design 5.4)', () => {
  const env = new TestEnvironment();
  const handle: Handle = aCounter;

  it('builds, from the routes, the OpenAPI 3.2 document an image describes itself with: query and path parameters, bodies, a stream`s item', () => {
    const api = serveApi({
      title: 'Counters',
      version: '1.2.3',
      environment: env.environment,
      routes: [
        listRoute(),
        {
          id: 'readCounter',
          method: 'GET',
          path: '/counters/{id}',
          summary: 'Read a counter',
          params: { type: 'object', properties: { id: { type: 'integer', minimum: 1 } }, required: ['id'] },
          output: COUNTER,
          handle,
        },
        makeRoute(),
        streamRoute(new EventFeed(env.environment)),
      ],
    });
    const answer = (schema: unknown): unknown => ({
      description: 'The answer.',
      content: { 'application/json': { schema } },
    });
    expect(api.document).toEqual({
      openapi: '3.2.0',
      info: { title: 'Counters', version: '1.2.3' },
      paths: {
        '/counters': {
          get: {
            operationId: 'listCounters',
            summary: 'List the counters',
            parameters: [
              { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 50 } },
              { name: 'order', in: 'query', required: false, schema: { type: 'string', enum: ['up', 'down'] } },
            ],
            responses: { '200': answer(LISTING) },
          },
          post: {
            operationId: 'makeCounter',
            summary: 'Make a counter',
            requestBody: { required: true, content: { 'application/json': { schema: CREATE } } },
            responses: { '200': answer(COUNTER) },
          },
        },
        '/counters/{id}': {
          get: {
            operationId: 'readCounter',
            summary: 'Read a counter',
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer', minimum: 1 } }],
            responses: { '200': answer(COUNTER) },
          },
        },
        '/counters/events': {
          get: {
            operationId: 'counterEvents',
            summary: 'Changes to the counters',
            responses: {
              '200': {
                description: 'The event stream.',
                content: { 'text/event-stream': { itemSchema: COUNTER } },
              },
            },
          },
        },
      },
    });
    const parsed = parseApiDocument(api.document);
    expect(parsed.major).toBe(1);
    expect(parsed.operations.map((o) => `${o.method} ${o.path} ${o.id} ${String(o.stream)}`)).toEqual([
      'GET /counters listCounters false',
      'POST /counters makeCounter false',
      'GET /counters/{id} readCounter false',
      'GET /counters/events counterEvents true',
    ]);
  });

  it('declares a path parameter nobody shaped as a string, and marks a required query parameter required', () => {
    const api = serveApi({
      title: 'Counters',
      version: '1.0.0',
      environment: env.environment,
      routes: [
        readRoute(),
        {
          ...listRoute(),
          query: { type: 'object', properties: { limit: { type: 'integer' } }, required: ['limit'] },
        },
      ],
    });
    const operations = parseApiDocument(api.document).operations;
    expect(operations.find((o) => o.id === 'readCounter')?.params).toEqual({
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
    });
    expect(operations.find((o) => o.id === 'listCounters')?.query).toEqual({
      type: 'object',
      properties: { limit: { type: 'integer' } },
      required: ['limit'],
    });
  });

  const refusing = (routes: readonly (ApiRoute | ApiStreamRoute)[], version = '1.0.0'): unknown =>
    thrownBy(() => serveApi({ title: 'Counters', version, routes, environment: env.environment }));

  it.each([
    {
      what: 'two routes with one id',
      routes: [readRoute(), { ...makeRoute(), id: 'readCounter' }],
      pointer: '/paths/~1counters/post/operationId',
      rule: 'is already used by /paths/~1counters~1{id}/get',
    },
    {
      what: 'a body on a GET',
      routes: [{ ...readRoute(), input: CREATE }],
      pointer: '/paths/~1counters~1{id}/get/requestBody',
      rule: 'is only allowed on POST and PATCH',
    },
    {
      what: 'the reserved id',
      routes: [{ ...readRoute(), id: 'openapi' }],
      pointer: '/paths/~1counters~1{id}/get/operationId',
      rule: 'is reserved for the document itself',
    },
    {
      what: "a GET at the daemon's own /openapi.json (R34)",
      routes: [{ ...readRoute(), path: '/openapi.json' }],
      pointer: '/paths/~1openapi.json',
      rule: 'is reserved for the document itself',
    },
    {
      what: 'a GET of one parameter segment, which could match /openapi.json (R34)',
      routes: [{ ...readRoute(), path: '/{id}' }],
      pointer: '/paths/~1{id}/get',
      rule: 'could match /openapi.json, which the daemon answers itself',
    },
    {
      what: 'one method and path twice',
      routes: [readRoute(), { ...readRoute(), id: 'readAgain' }],
      pointer: '/paths/~1counters~1{id}/get',
      rule: 'is declared by two routes',
    },
    {
      what: 'a path parameter the path has not got',
      routes: [{ ...readRoute(), params: { type: 'object', properties: { other: { type: 'string' } } } }],
      pointer: '/paths/~1counters~1{id}/get/parameters/1',
      rule: 'is not a parameter of the path',
    },
    {
      what: 'a query that is no object',
      routes: [{ ...listRoute(), query: { type: 'string' } }],
      pointer: '/paths/~1counters/get/parameters',
      rule: 'must be an object shape',
    },
    {
      what: 'a required query parameter nobody declared',
      routes: [{ ...listRoute(), query: { type: 'object', properties: { a: { type: 'integer' } }, required: ['b'] } }],
      pointer: '/paths/~1counters/get/parameters/required',
      rule: 'must name properties of the shape',
    },
    {
      what: 'a query shape that names more than type, properties and required',
      routes: [{ ...listRoute(), query: { type: 'object', properties: {}, additionalProperties: true } }],
      pointer: '/paths/~1counters/get/parameters',
      rule: 'must hold only type, properties and required',
    },
    {
      what: 'a query parameter that is an object',
      routes: [{ ...listRoute(), query: { type: 'object', properties: { a: { type: 'object', properties: {} } } } }],
      pointer: '/paths/~1counters/get/parameters/0/schema/type',
      rule: 'must be a string, an integer, a number, a boolean or an enum',
    },
  ])('refuses at construction, naming where, $what', ({ routes, pointer, rule }) => {
    const error = refusing(routes);
    expect(error).toBeInstanceOf(ApiDocumentInvalid);
    expect(error).toMatchObject({ pointer, rule });
  });

  it('refuses a route with no handle function and a stream route whose feed is no EventFeed, naming the route', () => {
    const noHandle = { ...readRoute(), handle: undefined as unknown as Handle };
    expect(refusing([noHandle])).toStrictEqual(new TypeError('the route readCounter has no handle function'));
    const noFeed = { ...streamRoute(new EventFeed(env.environment)), feed: {} as EventFeed };
    expect(refusing([noFeed])).toStrictEqual(new TypeError('the route counterEvents has no feed'));
  });

  it('refuses a version that is not major.minor.patch, and a 65th operation', () => {
    expect(refusing([readRoute()], '1.0')).toMatchObject({
      pointer: '/info/version',
      rule: 'must be major.minor.patch',
    });
    const many = Array.from({ length: 65 }, (_, i) => ({
      ...readRoute(),
      id: `read${String(i)}`,
      path: `/r${String(i)}`,
    }));
    expect(refusing(many)).toMatchObject({
      pointer: '/paths/~1r64/get',
      rule: 'is operation 65; at most 64 are allowed',
    });
    expect(refusing(many.slice(0, 64))).toBe('nothing thrown');
  });
});

// ---------------------------------------------------------------------------------------------------------------------

describe('EventFeed (design 5.10; R26)', () => {
  /** `count` events for `user`, `{ n }`, from `first`. */
  function publishN(feed: EventFeed, user: string, count: number, first = 1): void {
    for (let n = first; n < first + count; n++) feed.publish(user, { n });
  }

  /** The first `count` lines of a reader, which is then let go. */
  async function take<T>(lines: AsyncIterable<T>, count: number): Promise<T[]> {
    const taken: T[] = [];
    if (count === 0) return taken;
    for await (const line of lines) {
      taken.push(line);
      if (taken.length === count) break;
    }
    return taken;
  }

  const forever = new AbortController().signal;

  it('numbers a user`s events from the feed`s id, and resumes after one with no repeat and no gap', async () => {
    const env = new TestEnvironment();
    const feed = new EventFeed(env.environment);
    publishN(feed, 'alice', 5);
    expect(await take(feed.from('alice', undefined, forever), 0)).toEqual([]);
    const resumed = await take(feed.from('alice', `${FEED}.2`, forever), 3);
    expect(resumed).toEqual([
      { at: `${FEED}.3`, event: { n: 3 } },
      { at: `${FEED}.4`, event: { n: 4 } },
      { at: `${FEED}.5`, event: { n: 5 } },
    ]);
    // And what is published after it, once, in its turn.
    const live = new AbortController();
    const reader = feed.from('alice', `${FEED}.4`, live.signal)[Symbol.asyncIterator]();
    expect(await reader.next()).toEqual({ done: false, value: { at: `${FEED}.5`, event: { n: 5 } } });
    const waiting = reader.next();
    publishN(feed, 'alice', 2, 6);
    expect(await waiting).toEqual({ done: false, value: { at: `${FEED}.6`, event: { n: 6 } } });
    expect(await reader.next()).toEqual({ done: false, value: { at: `${FEED}.7`, event: { n: 7 } } });
    live.abort();
  });

  it('a position at the newest event resumes with nothing to repeat: the next one is the next event', async () => {
    const feed = new EventFeed(new TestEnvironment().environment);
    publishN(feed, 'alice', 3);
    const live = new AbortController();
    const reader = feed.from('alice', `${FEED}.3`, live.signal)[Symbol.asyncIterator]();
    const next = reader.next();
    publishN(feed, 'alice', 1, 4);
    expect(await next).toEqual({ done: false, value: { at: `${FEED}.4`, event: { n: 4 } } });
    live.abort();
  });

  it('sends reset first, at the position it goes on from, when after is another feed`s id, malformed, ahead of the feed or older than it keeps', async () => {
    const env = new TestEnvironment();
    const feed = new EventFeed(env.environment);
    publishN(feed, 'alice', 300);
    const other = new EventFeed(environmentWithId('feedb'));
    other.publish('alice', { n: 1 });
    const stranger = await take(other.from('alice', undefined, forever), 0).then(() => `feedb.1`);
    const resets = [
      stranger,
      '',
      'garbage',
      FEED,
      `${FEED}.`,
      `.5`,
      `${FEED}.x`,
      `${FEED}.-1`,
      `${FEED}.01`,
      `${FEED}.1e2`,
      `${FEED}.1.2`,
      ` ${FEED}.5`,
      `${FEED}.99999999999999999999`,
      `${FEED}.301`,
      `${FEED}.1`,
      `${FEED}.43`,
    ];
    for (const after of resets) {
      const lines = await take(feed.from('alice', after, forever), 1);
      expect(lines, JSON.stringify(after)).toEqual([{ reset: true, at: `${FEED}.300` }]);
    }
    // The 256 newest are 45 to 300: after 44 resumes with all of them, 43 does not.
    const kept = await take(feed.from('alice', `${FEED}.44`, forever), 256);
    expect(kept.map((line) => ('at' in line ? line.at : ''))).toEqual(
      Array.from({ length: 256 }, (_, i) => `${FEED}.${String(45 + i)}`),
    );
  });

  it('goes on from the reset: what is published after it is delivered, and a position of its own resumes', async () => {
    const feed = new EventFeed(new TestEnvironment().environment);
    publishN(feed, 'alice', 3);
    const live = new AbortController();
    const reader = feed.from('alice', 'junk', live.signal)[Symbol.asyncIterator]();
    expect(await reader.next()).toEqual({ done: false, value: { reset: true, at: `${FEED}.3` } });
    const next = reader.next();
    publishN(feed, 'alice', 1, 4);
    expect(await next).toEqual({ done: false, value: { at: `${FEED}.4`, event: { n: 4 } } });
    live.abort();
    expect(await take(feed.from('alice', `${FEED}.3`, forever), 1)).toEqual([{ at: `${FEED}.4`, event: { n: 4 } }]);
  });

  it('is the user`s alone: a user never receives another`s event, and a position ahead of a user`s own log is no position of his', async () => {
    const feed = new EventFeed(new TestEnvironment().environment);
    const aliceStop = new AbortController();
    const bobStop = new AbortController();
    const alice = feed.from('alice', undefined, aliceStop.signal)[Symbol.asyncIterator]();
    const bob = feed.from('bob', undefined, bobStop.signal)[Symbol.asyncIterator]();
    const aliceFirst = alice.next();
    const bobFirst = bob.next();
    feed.publish('alice', { for: 'alice' });
    feed.publish('bob', { for: 'bob' });
    feed.publish('alice', { for: 'alice again' });
    expect((await aliceFirst).value).toMatchObject({ event: { for: 'alice' } });
    expect((await bobFirst).value).toMatchObject({ event: { for: 'bob' } });
    expect((await alice.next()).value).toMatchObject({ event: { for: 'alice again' } });
    const bobMore = bob.next();
    feed.publish('bob', { for: 'bob again' });
    expect((await bobMore).value).toMatchObject({ event: { for: 'bob again' } });
    // A position counts one user's own events, from a base of its own log: alice has had 2 events, and carol, who has
    // had none, is given alice's position and is sent no one's event, only `reset`.
    const lines = await take(feed.from('carol', `${FEED}.2`, forever), 1);
    expect(lines).toEqual([{ reset: true, at: expect.stringMatching(POSITION) as string }]);
    aliceStop.abort();
    bobStop.abort();
  });

  /** The count of the first event `user` has, from a feed of its own: what a position of that user's first event says. */
  async function firstCount(feed: EventFeed, user: string): Promise<number> {
    const live = new AbortController();
    const reader = feed.from(user, undefined, live.signal)[Symbol.asyncIterator]();
    const next = reader.next();
    feed.publish(user, { first: user });
    const line = (await next).value as { readonly at: string } | undefined;
    live.abort();
    return Number(present(line, `the first line of ${user}`).at.split('.')[1]);
  }

  it('begins each user`s log at a base the environment draws below 2 ** 20 times 2 ** 32, so that two users` first positions give no order (final review, Minor 1)', async () => {
    const env = new TestEnvironment();
    env.draw = (() => {
      const slots = [5, 3, 8];
      return () => present(slots.shift(), 'a slot to draw');
    })();
    const feed = new EventFeed(env.environment);
    const counts = [await firstCount(feed, 'alice'), await firstCount(feed, 'bob'), await firstCount(feed, 'carol')];
    // The logs were made alice, bob, carol; their first positions are in the order of what was drawn, not of that.
    expect(counts).toEqual([5 * 2 ** 32 + 1, 3 * 2 ** 32 + 1, 8 * 2 ** 32 + 1]);
    expect(env.asked).toEqual([2 ** 20, 2 ** 20, 2 ** 20]);
  });

  it('begins no two logs at one base, a log dropped for idleness included: a base drawn that a log has had is drawn again', async () => {
    const env = new TestEnvironment();
    const slots = [5, 5, 7, 7, 5, 9];
    env.draw = () => present(slots.shift(), 'a slot to draw');
    const feed = new EventFeed(env.environment);
    expect(await firstCount(feed, 'alice')).toBe(5 * 2 ** 32 + 1);
    // Bob's first draw, 5, is alice's: his log begins at the next one, 7.
    expect(await firstCount(feed, 'bob')).toBe(7 * 2 ** 32 + 1);
    // Alice's log goes after 15 minutes with no reader, and made again it does not take 5 back, or 7, which is bob's.
    env.advance(15 * MINUTE_MS);
    expect(await firstCount(feed, 'alice')).toBe(9 * 2 ** 32 + 1);
    expect(slots).toEqual([]);
  });

  it('says so, rather than waiting for ever, when the environment finds no base that is not used', async () => {
    const env = new TestEnvironment();
    env.draw = () => 4;
    const feed = new EventFeed(env.environment);
    feed.publish('alice', { n: 1 });
    expect(() => {
      feed.publish('bob', { n: 1 });
    }).toThrow(new RangeError('no base is left for the log of a new user: 1000 draws found only bases that are used'));
    expect(() => feed.from('bob', undefined, forever)).toThrow(RangeError);
    // Alice's own log is untouched, and the failed ones left nothing behind.
    expect(feed.stats()).toEqual({ users: 1, readers: 0 });
    expect(await take(feed.from('alice', `${FEED}.${String(4 * 2 ** 32)}`, forever), 1)).toEqual([
      { at: `${FEED}.${String(4 * 2 ** 32 + 1)}`, event: { n: 1 } },
    ]);
  });

  it('with the real random: 40 users` first positions are in no order the logs were made in, and each is a position the daemon and the page take', async () => {
    const feed = new EventFeed();
    const counts: number[] = [];
    for (let user = 0; user < 40; user++) counts.push(await firstCount(feed, `user-${String(user)}`));
    expect(counts).not.toEqual(counts.toSorted((a, b) => a - b));
    expect(counts).not.toEqual(counts.toSorted((a, b) => b - a));
    for (const count of counts) {
      expect(Number.isSafeInteger(count)).toBe(true);
      expect(count % 2 ** 32).toBe(1);
      expect(String(count)).toMatch(/^[1-9]\d{0,15}$/u);
    }
    expect(new Set(counts).size).toBe(counts.length);
  });

  it('keeps users apart by name alone: `__proto__`, `constructor` and names that begin alike are users like any other', async () => {
    const feed = new EventFeed(new TestEnvironment().environment);
    const names = ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'al', 'alice', 'alice2', 'alice '];
    const stops = names.map(() => new AbortController());
    const readers = names.map((name, at) => feed.from(name, undefined, present(stops[at], 'a stop').signal));
    for (const name of names) {
      feed.publish(name, { for: name, n: 1 });
      feed.publish(name, { for: name, n: 2 });
    }
    for (const [at, name] of names.entries()) {
      const lines = await take(present(readers[at], 'a reader'), 2);
      expect(lines.map((line) => ('event' in line ? line.event : line))).toEqual([
        { for: name, n: 1 },
        { for: name, n: 2 },
      ]);
    }
    // Each reader let go when its consumer stopped; no name shares a log with another.
    expect(feed.stats()).toEqual({ users: names.length, readers: 0 });
    for (const stop of stops) stop.abort();
  });

  it('loses no event published between `from` and its first read: for a new reader, a resuming one, and one given a position it cannot resume', async () => {
    const feed = new EventFeed(new TestEnvironment().environment);
    publishN(feed, 'alice', 300);
    const fresh = feed.from('alice', undefined, forever);
    const resuming = feed.from('alice', `${FEED}.299`, forever);
    const unknown = feed.from('alice', `${FEED}.2`, forever);
    publishN(feed, 'alice', 2, 301);
    expect(await take(fresh, 2)).toEqual([
      { at: `${FEED}.301`, event: { n: 301 } },
      { at: `${FEED}.302`, event: { n: 302 } },
    ]);
    expect(await take(resuming, 3)).toEqual([
      { at: `${FEED}.300`, event: { n: 300 } },
      { at: `${FEED}.301`, event: { n: 301 } },
      { at: `${FEED}.302`, event: { n: 302 } },
    ]);
    // The reset is at the position `from` found, and what came after it follows: nothing between the two is skipped.
    expect(await take(unknown, 3)).toEqual([
      { reset: true, at: `${FEED}.300` },
      { at: `${FEED}.301`, event: { n: 301 } },
      { at: `${FEED}.302`, event: { n: 302 } },
    ]);
  });

  it('keeps the newest 256 events a user and at most 1 MB a user, and tells a reader that fell behind them with a reset', async () => {
    const feed = new EventFeed(new TestEnvironment().environment);
    const event = { text: 'x'.repeat(15_000) };
    const size = Buffer.byteLength(JSON.stringify(event));
    for (let i = 0; i < 100; i++) feed.publish('alice', event);
    const kept = Math.floor(1_048_576 / size);
    expect(kept).toBeLessThan(256);
    const oldest = 100 - kept + 1;
    expect(await take(feed.from('alice', `${FEED}.${String(oldest - 1)}`, forever), kept)).toHaveLength(kept);
    expect(await take(feed.from('alice', `${FEED}.${String(oldest - 2)}`, forever), 1)).toEqual([
      { reset: true, at: `${FEED}.100` },
    ]);
    // A reader that has not read when 300 more come loses the oldest of them, and is told so, not left with a gap.
    const live = new AbortController();
    const slow = feed.from('alice', `${FEED}.100`, live.signal)[Symbol.asyncIterator]();
    publishN(feed, 'alice', 300, 101);
    expect(await slow.next()).toEqual({ done: false, value: { reset: true, at: `${FEED}.400` } });
    live.abort();
  });

  it('refuses an event over 16,384 bytes, one that is no JSON and a user with no name, to the caller of publish', () => {
    const feed = new EventFeed(new TestEnvironment().environment);
    const padding = API_EVENT_MAX_BYTES - Buffer.byteLength(JSON.stringify({ t: '' }));
    expect(
      thrownBy(() => {
        feed.publish('alice', { t: 'x'.repeat(padding) });
      }),
    ).toBe('nothing thrown');
    expect(
      thrownBy(() => {
        feed.publish('alice', { t: 'x'.repeat(padding + 1) });
      }),
    ).toStrictEqual(new RangeError('an event holds 16385 bytes, more than the 16384 a stream event may hold'));
    expect(
      thrownBy(() => {
        feed.publish('alice', undefined);
      }),
    ).toStrictEqual(new TypeError('an event must be JSON data, not undefined'));
    const loop: Record<string, unknown> = {};
    loop['self'] = loop;
    expect(
      thrownBy(() => {
        feed.publish('alice', loop);
      }),
    ).toBeInstanceOf(TypeError);
    expect(
      thrownBy(() => {
        feed.publish('', { n: 1 });
      }),
    ).toStrictEqual(new TypeError('an event is published for a user, and none was named'));
  });

  it('gives each reader a copy of its own: what one reader does to an event no other sees', async () => {
    const feed = new EventFeed(new TestEnvironment().environment);
    const published = { list: [1] };
    feed.publish('alice', published);
    published.list.push(2);
    const [first] = await take(feed.from('alice', `${FEED}.0`, forever), 1);
    (first as { event: { list: number[] } }).event.list.push(3);
    const [second] = await take(feed.from('alice', `${FEED}.0`, forever), 1);
    expect(second).toEqual({ at: `${FEED}.1`, event: { list: [1] } });
  });

  it('leaves nothing behind when a reader is aborted: waiting, before its first read, already aborted, or let go by its consumer', async () => {
    const feed = new EventFeed(new TestEnvironment().environment);
    // Waiting for an event.
    const waiting = new AbortController();
    const reader = feed.from('alice', undefined, waiting.signal)[Symbol.asyncIterator]();
    const pending = reader.next();
    expect(feed.stats()).toEqual({ users: 1, readers: 1 });
    expect(getEventListeners(waiting.signal, 'abort')).toHaveLength(1);
    waiting.abort();
    expect(await pending).toEqual({ done: true, value: undefined });
    expect(feed.stats().readers).toBe(0);
    expect(getEventListeners(waiting.signal, 'abort')).toHaveLength(0);
    // Never read at all.
    const unread = new AbortController();
    feed.from('alice', undefined, unread.signal);
    expect(feed.stats().readers).toBe(1);
    unread.abort();
    expect(feed.stats().readers).toBe(0);
    expect(getEventListeners(unread.signal, 'abort')).toHaveLength(0);
    // Already aborted: nothing registered.
    const gone = new AbortController();
    gone.abort();
    expect(await take(feed.from('alice', undefined, gone.signal), 1)).toEqual([]);
    expect(feed.stats().readers).toBe(0);
    expect(getEventListeners(gone.signal, 'abort')).toHaveLength(0);
    // The consumer stops reading.
    const stopped = new AbortController();
    feed.publish('alice', { n: 1 });
    expect(await take(feed.from('alice', `${FEED}.0`, stopped.signal), 1)).toHaveLength(1);
    expect(feed.stats().readers).toBe(0);
    expect(getEventListeners(stopped.signal, 'abort')).toHaveLength(0);
    // And a publish after all of them wakes and keeps no one.
    feed.publish('alice', { n: 2 });
    expect(feed.stats().readers).toBe(0);
  });

  it('drops a user`s events once no reader is open and 15 minutes have passed since it was last used, never while a reader is', async () => {
    const env = new TestEnvironment();
    const feed = new EventFeed(env.environment);
    publishN(feed, 'alice', 2);
    publishN(feed, 'bob', 2);
    publishN(feed, 'carol', 2);
    const open = new AbortController();
    feed.from('carol', undefined, open.signal);
    env.advance(15 * MINUTE_MS - 1);
    // Not yet 15 minutes: alice resumes from her last event.
    const touched = feed.from('alice', `${FEED}.1`, forever);
    expect(await take(touched, 1)).toEqual([{ at: `${FEED}.2`, event: { n: 2 } }]);
    // The sweep runs when the feed is next used: bob (idle 15 minutes) goes, alice (used a minute ago) and carol (a reader) stay.
    env.advance(MINUTE_MS);
    feed.publish('dave', { n: 1 });
    expect(feed.stats()).toEqual({ users: 3, readers: 1 });
    // Bob's position from before it was dropped is no position now, even though a log of his is made again.
    publishN(feed, 'bob', 3);
    expect(await take(feed.from('bob', `${FEED}.1`, forever), 1)).toEqual([
      { reset: true, at: expect.stringMatching(POSITION) as string },
    ]);
    open.abort();
  });

  it('drops a user not touched for exactly 15 minutes when that user is next asked for, whatever the sweep did', async () => {
    const env = new TestEnvironment();
    const feed = new EventFeed(env.environment);
    publishN(feed, 'alice', 2);
    env.advance(15 * MINUTE_MS - 1);
    expect(await take(feed.from('alice', `${FEED}.1`, forever), 1)).toEqual([{ at: `${FEED}.2`, event: { n: 2 } }]);
    env.advance(15 * MINUTE_MS);
    expect(await take(feed.from('alice', `${FEED}.1`, forever), 1)).toEqual([
      { reset: true, at: expect.stringMatching(POSITION) as string },
    ]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------

describe('serveAgent with an API: calls (design 5.4, 5.6, 5.11)', () => {
  const answerOf = (running: Running, id: string): ApiAnswerRequest | undefined => running.daemon.answersOf(id)[0];

  it('answers the reserved operation openapi with its document, for a call that came before the agent was ready too', async () => {
    const env = new TestEnvironment();
    const api = served(env, readRoute());
    const running = start(api, { early: [call('c0', 'openapi')] });
    await until(() => {
      expect(running.daemon.answersOf('c0')).toEqual([{ status: 200, body: api.document }]);
    });
    await ready(running);
    running.daemon.send(call('c1', 'openapi'));
    await until(() => {
      expect(running.daemon.answersOf('c1')).toEqual([{ status: 200, body: api.document }]);
    });
    await finish(running);
    expect(running.log.entries).toEqual([]);
  });

  it('answers a call while a delivery is in hand, and neither waits for the other', async () => {
    const env = new TestEnvironment();
    const held = gate();
    let inHand = false;
    const running = start(served(env, readRoute()), {
      handler: async () => {
        inHand = true;
        await held.wait;
      },
    });
    await ready(running);
    running.daemon.send(deliveryEvent('d1'));
    await until(() => {
      expect(inHand).toBe(true);
    });
    running.daemon.send(call('c1', 'readCounter', { params: { id: 'a' } }));
    await until(() => {
      expect(running.daemon.answersOf('c1')).toEqual([{ status: 200, body: { id: 'a', value: 1 } }]);
    });
    expect(running.daemon.acks()).toBe(0);
    held.open();
    await until(() => {
      expect(running.daemon.acks()).toBe(1);
    });
    await finish(running);
  });

  it('a call that is slow delays neither a delivery nor another call', async () => {
    const env = new TestEnvironment();
    const slow = gate();
    const handled: string[] = [];
    const running = start(
      served(
        env,
        slowRoute(async () => {
          await slow.wait;
          return { status: 200, body: { id: 'slow', value: 1 } };
        }),
        readRoute(),
      ),
      {
        handler: () => {
          handled.push('delivery');
          return Promise.resolve();
        },
      },
    );
    await ready(running);
    running.daemon.send(call('slow', 'slowCounter'));
    running.daemon.send(deliveryEvent('d1'));
    running.daemon.send(call('fast', 'readCounter', { params: { id: 'a' } }));
    await until(() => {
      expect(running.daemon.acks()).toBe(1);
      expect(running.daemon.answersOf('fast')).toHaveLength(1);
    });
    expect(handled).toEqual(['delivery']);
    expect(running.daemon.answersOf('slow')).toEqual([]);
    slow.open();
    await until(() => {
      expect(running.daemon.answersOf('slow')).toEqual([{ status: 200, body: { id: 'slow', value: 1 } }]);
    });
    await finish(running);
  });

  it('gives the handler the checked call, and the agent`s context: user, params and query as the daemon sent them, the body, a signal', async () => {
    const env = new TestEnvironment();
    const seen: { request: ApiRequest; context: AgentContext }[] = [];
    const running = start(
      served(
        env,
        makeRoute((request, context) => {
          seen.push({ request, context });
          return ok({ id: 'new', value: 3 });
        }),
        listRoute((request, context) => {
          seen.push({ request, context });
          return ok({ counters: [] });
        }),
      ),
    );
    await ready(running);
    running.daemon.send(call('c1', 'makeCounter', { user: 'bob', body: { name: 'hits', start: 3 } }));
    running.daemon.send(call('c2', 'listCounters', { query: { limit: '5', order: 'up' } }));
    await until(() => {
      expect(seen).toHaveLength(2);
    });
    const [made, listed] = seen as [(typeof seen)[number], (typeof seen)[number]];
    expect(made.request).toMatchObject({ user: 'bob', params: {}, query: {}, body: { name: 'hits', start: 3 } });
    expect(made.request.signal).toBeInstanceOf(AbortSignal);
    expect(made.request.signal.aborted).toBe(false);
    expect(Object.isFrozen(made.request)).toBe(true);
    expect(listed.request).toMatchObject({ user: 'alice', query: { limit: '5', order: 'up' }, body: undefined });
    expect(made.context.handle).toBe('counter-1');
    expect(made.context).toBe(listed.context);
    await until(() => {
      expect(answerOf(running, 'c1')).toEqual({ status: 200, body: { id: 'new', value: 3 } });
    });
    await finish(running);
  });

  it('takes the user from the daemon`s event alone: a user in the query or the body is a field of the call, never who is asking', async () => {
    const env = new TestEnvironment();
    const route: ApiRoute = {
      id: 'whoAmI',
      method: 'POST',
      path: '/who',
      summary: 'Say who is asking',
      query: { type: 'object', properties: { user: { type: 'string' } } },
      input: { type: 'object', properties: { user: { type: 'string' } } },
      output: {
        type: 'object',
        properties: { user: { type: 'string' }, queryUser: { type: 'string' }, bodyUser: { type: 'string' } },
        required: ['user', 'queryUser', 'bodyUser'],
      },
      handle: (request) =>
        ok({
          user: request.user,
          queryUser: request.query['user'] ?? '',
          bodyUser: (request.body as { user: string }).user,
        }),
    };
    const running = start(served(env, route));
    await ready(running);
    running.daemon.send(call('c1', 'whoAmI', { user: 'alice', query: { user: 'mallory' }, body: { user: 'mallory' } }));
    await until(() => {
      expect(answerOf(running, 'c1')).toEqual({
        status: 200,
        body: { user: 'alice', queryUser: 'mallory', bodyUser: 'mallory' },
      });
    });
    await finish(running);
  });

  it('runs two users` calls at once without one reaching the other: each handler sees its own request, and each answer is its own', async () => {
    const env = new TestEnvironment();
    const arrived: ApiRequest[] = [];
    const both = gate();
    const running = start(
      served(
        env,
        readRoute(async (request) => {
          arrived.push(request);
          if (arrived.length === 2) both.open();
          // Neither answers until both are in the handler.
          await both.wait;
          return {
            status: 200,
            body: { id: `${request.user}:${request.params['id'] ?? ''}`, value: request.user === 'alice' ? 1 : 2 },
          };
        }),
      ),
    );
    await ready(running);
    running.daemon.send(call('c1', 'readCounter', { user: 'alice', params: { id: 'a1' } }));
    running.daemon.send(call('c2', 'readCounter', { user: 'bob', params: { id: 'b1' } }));
    await until(() => {
      expect(answerOf(running, 'c1')).toBeDefined();
      expect(answerOf(running, 'c2')).toBeDefined();
    });
    expect(answerOf(running, 'c1')).toEqual({ status: 200, body: { id: 'alice:a1', value: 1 } });
    expect(answerOf(running, 'c2')).toEqual({ status: 200, body: { id: 'bob:b1', value: 2 } });
    const [first, second] = arrived as [ApiRequest, ApiRequest];
    expect(first).not.toBe(second);
    expect(first.params).not.toBe(second.params);
    expect(first.query).not.toBe(second.query);
    expect(first.signal).not.toBe(second.signal);
    await finish(running);
  });

  it('`api_cancel` aborts that call`s signal and no other`s, and nothing more is posted for that id, not even an answer (R29)', async () => {
    const env = new TestEnvironment();
    const signals = new Map<string, AbortSignal>();
    const release = gate();
    const running = start(
      served(
        env,
        readRoute(async (request) => {
          signals.set(request.user, request.signal);
          await release.wait;
          return { status: 200, body: { id: request.user, value: 1 } };
        }),
      ),
    );
    await ready(running);
    running.daemon.send(call('c1', 'readCounter', { user: 'alice', params: { id: 'a' } }));
    running.daemon.send(call('c2', 'readCounter', { user: 'bob', params: { id: 'b' } }));
    await until(() => {
      expect(signals.size).toBe(2);
    });
    running.daemon.send({ type: 'api_cancel', id: 'c1' });
    await until(() => {
      expect(signals.get('alice')?.aborted).toBe(true);
    });
    expect(signals.get('bob')?.aborted).toBe(false);
    // The cancelled call holds no deadline timer any more: only bob's is left.
    expect(env.pending()).toEqual([15_000]);
    // The daemon gave the call up: it is told nothing, now or when the handler finishes. Bob's goes out as it should.
    release.open();
    await until(() => {
      expect(answerOf(running, 'c2')).toEqual({ status: 200, body: { id: 'bob', value: 1 } });
    });
    await settle();
    expect(running.daemon.posts.filter((post) => post.route.endsWith('/c1'))).toEqual([]);
    expect(running.daemon.posts).toHaveLength(1);
    expect(running.log.entries).toEqual([
      { level: INFO, event: 'api.call_cut', fields: { call: 'c1', operation: 'readCounter', why: 'cancel' } },
    ]);
    await finish(running);
  });

  it('does not wait, on SIGTERM, for a call the daemon cancelled, though its handler never returns', async () => {
    const env = new TestEnvironment();
    const exit = terminable();
    let signal: AbortSignal | undefined;
    const running = start(
      served(
        env,
        slowRoute((request) => {
          signal = request.signal;
          return new Promise<ApiAnswer>(() => undefined);
        }),
      ),
      { process: exit.process, drainMs: 50 },
    );
    await ready(running);
    running.daemon.send(call('c1', 'slowCounter'));
    await until(() => {
      expect(signal).toBeDefined();
    });
    running.daemon.send({ type: 'api_cancel', id: 'c1' });
    await until(() => {
      expect(signal?.aborted).toBe(true);
    });
    exit.terminate();
    await exit.exited;
    expect(exit.exits).toEqual([SIGTERM_EXIT_CODE]);
    expect(running.log.entries.map((e) => e.event)).toEqual(['api.call_cut']);
    expect(running.daemon.posts).toEqual([]);
    await finish(running);
  });

  it('a cancel for a call that has ended, or never was, posts and logs nothing', async () => {
    const env = new TestEnvironment();
    const running = start(served(env, readRoute()));
    await ready(running);
    running.daemon.send(call('c1', 'readCounter', { params: { id: 'a' } }));
    await until(() => {
      expect(running.daemon.answersOf('c1')).toHaveLength(1);
    });
    running.daemon.send({ type: 'api_cancel', id: 'c1' });
    running.daemon.send({ type: 'api_cancel', id: 'never' });
    await settle();
    expect(running.daemon.posts).toHaveLength(1);
    expect(running.log.entries).toEqual([]);
    await finish(running);
  });

  it('ends a call at its deadline, with `timeout` and an aborted signal, and answers once however late the handler finishes', async () => {
    const env = new TestEnvironment();
    let signal: AbortSignal | undefined;
    const late = gate();
    const running = start(
      served(
        env,
        slowRoute(async (request) => {
          signal = request.signal;
          await late.wait;
          return { status: 200, body: { id: 'late', value: 1 } };
        }),
      ),
    );
    await ready(running);
    running.daemon.send(call('c1', 'slowCounter', { deadlineMs: 15_000 }));
    await until(() => {
      expect(signal).toBeDefined();
    });
    expect(env.pending()).toEqual([15_000]);
    env.advance(14_999);
    expect(signal?.aborted).toBe(false);
    expect(running.daemon.answersOf('c1')).toEqual([]);
    env.advance(1);
    await until(() => {
      expect(answerOf(running, 'c1')).toEqual({
        status: 504,
        body: { code: 'timeout', message: 'the call did not finish in time', retryable: true },
      });
    });
    expect(signal?.aborted).toBe(true);
    expect((signal?.reason as Error).name).toBe('TimeoutError');
    expect(env.pending()).toEqual([]);
    late.open();
    await settle();
    expect(running.daemon.answersOf('c1')).toHaveLength(1);
    expect(running.log.entries).toEqual([
      { level: WARN, event: 'api.call_cut', fields: { call: 'c1', operation: 'slowCounter', why: 'deadline' } },
    ]);
    await finish(running);
  });

  it('holds a call to 15 seconds whatever deadline the daemon names', async () => {
    const env = new TestEnvironment();
    const running = start(
      served(
        env,
        slowRoute(() => new Promise<ApiAnswer>(() => undefined)),
      ),
    );
    await ready(running);
    running.daemon.send(call('c1', 'slowCounter', { deadlineMs: 60_000 }));
    await until(() => {
      expect(env.pending()).toEqual([15_000]);
    });
    running.daemon.send(call('c2', 'slowCounter', { deadlineMs: 2_000 }));
    await until(() => {
      expect(env.pending()).toEqual([15_000, 2_000]);
    });
    await finish(running);
  });

  it('cancels the deadline timer of a call that has answered', async () => {
    const env = new TestEnvironment();
    const running = start(served(env, readRoute()));
    await ready(running);
    running.daemon.send(call('c1', 'readCounter', { params: { id: 'a' } }));
    await until(() => {
      expect(running.daemon.answersOf('c1')).toHaveLength(1);
    });
    expect(env.pending()).toEqual([]);
    await finish(running);
  });

  describe('input is checked before the handler, and a refusal is design 5.11`s `bad_request`', () => {
    const cases: readonly {
      readonly what: string;
      readonly event: ApiCallEvent;
      readonly message: string;
    }[] = [
      {
        what: 'an unknown query field',
        event: call('c', 'listCounters', { query: { x: '1' } }),
        message: '/query/x: unknown field',
      },
      {
        what: 'a query value that is no integer',
        event: call('c', 'listCounters', { query: { limit: 'abc' } }),
        message: '/query/limit: must be an integer',
      },
      {
        what: 'a query value over its maximum',
        event: call('c', 'listCounters', { query: { limit: '51' } }),
        message: '/query/limit: must be at most 50',
      },
      {
        what: 'a query value outside its enum',
        event: call('c', 'listCounters', { query: { order: 'sideways' } }),
        message: '/query/order: must be one of the listed values',
      },
      { what: 'a missing path parameter', event: call('c', 'readCounter'), message: '/params/id: is required' },
      { what: 'a missing body', event: call('c', 'makeCounter'), message: '/: must be an object' },
      {
        what: 'a field of the wrong type',
        event: call('c', 'makeCounter', { body: { name: 5 } }),
        message: '/name: must be a string',
      },
      {
        what: 'an unknown field',
        event: call('c', 'makeCounter', { body: { name: 'a', extra: 1 } }),
        message: '/extra: unknown field',
      },
      {
        what: 'a value over its length',
        event: call('c', 'makeCounter', { body: { name: 'x'.repeat(41) } }),
        message: '/name: must be at most 40 characters long',
      },
      {
        what: 'a missing required field',
        event: call('c', 'makeCounter', { body: { start: 1 } }),
        message: '/name: is required',
      },
      {
        what: 'a body on an operation that takes none',
        event: call('c', 'readCounter', { params: { id: 'a' }, body: { a: 1 } }),
        message: '/: this operation takes no body',
      },
    ];
    it.each(cases)('never reaches the handler: $what', async ({ event, message }) => {
      const env = new TestEnvironment();
      const reached: string[] = [];
      const hit: Handle = () => {
        reached.push('handler');
        return ok({ id: 'a', value: 1 });
      };
      const running = start(served(env, listRoute(hit), readRoute(hit), makeRoute(hit)));
      await ready(running);
      running.daemon.send({ ...event, id: 'c1' });
      await until(() => {
        expect(running.daemon.answersOf('c1')).toHaveLength(1);
      });
      await settle();
      expect(running.daemon.answersOf('c1')).toEqual([
        { status: 400, body: { code: 'bad_request', message, retryable: false } },
      ]);
      expect(reached).toEqual([]);
      expect(running.log.entries).toEqual([
        {
          level: INFO,
          event: 'api.call_refused',
          fields: { call: 'c1', operation: event.operation, code: 'bad_request', status: 400 },
        },
      ]);
      await finish(running);
    });

    it('answers an operation the document has not got with unknown_operation', async () => {
      const env = new TestEnvironment();
      const running = start(served(env, readRoute()));
      await ready(running);
      running.daemon.send(call('c1', 'noSuchThing'));
      await until(() => {
        expect(running.daemon.answersOf('c1')).toHaveLength(1);
      });
      expect(answerOf(running, 'c1')).toEqual({
        status: 404,
        body: { code: 'unknown_operation', message: 'the agent has no such operation', retryable: false },
      });
      expect(running.log.entries).toEqual([
        { level: INFO, event: 'api.call_refused', fields: { call: 'c1', code: 'unknown_operation', status: 404 } },
      ]);
      await finish(running);
    });
  });

  describe('a handler that throws', () => {
    it('answers its ApiError as the code, message and retryable flag it gave, at its status, and logs the refusal', async () => {
      const env = new TestEnvironment();
      const running = start(
        served(
          env,
          readRoute(() => Promise.reject(new ApiError('not_found', 'no such counter', 404))),
          slowRoute(() => Promise.reject(new ApiError('overloaded', 'try again soon', 503, true))),
        ),
      );
      await ready(running);
      running.daemon.send(call('c1', 'readCounter', { params: { id: 'a' } }));
      running.daemon.send(call('c2', 'slowCounter'));
      await until(() => {
        expect(running.daemon.answersOf('c1')).toHaveLength(1);
        expect(running.daemon.answersOf('c2')).toHaveLength(1);
      });
      expect(answerOf(running, 'c1')).toEqual({
        status: 404,
        body: { code: 'not_found', message: 'no such counter', retryable: false },
      });
      expect(answerOf(running, 'c2')).toEqual({
        status: 503,
        body: { code: 'overloaded', message: 'try again soon', retryable: true },
      });
      expect(running.log.entries).toEqual([
        {
          level: INFO,
          event: 'api.call_refused',
          fields: { call: 'c1', operation: 'readCounter', code: 'not_found', status: 404 },
        },
        {
          level: INFO,
          event: 'api.call_refused',
          fields: { call: 'c2', operation: 'slowCounter', code: 'overloaded', status: 503 },
        },
      ]);
      await finish(running);
    });

    it.each([
      { what: 'an Error', thrown: (): unknown => new TypeError('SECRET-detail of the failure') },
      { what: 'a value that is no Error', thrown: (): unknown => 'SECRET-detail of the failure' },
    ])(
      'answers $what with an id and no detail, and logs the id with where it came from and never its message',
      async ({ thrown }) => {
        const env = new TestEnvironment();
        const running = start(
          served(
            env,
            readRoute(() => rejected(thrown())),
          ),
        );
        await ready(running);
        running.daemon.send(call('c1', 'readCounter', { params: { id: 'a' } }));
        await until(() => {
          expect(running.daemon.answersOf('c1')).toHaveLength(1);
        });
        const failure = (answerOf(running, 'c1')?.body as { message: string }).message.split(' ').at(-1) ?? '';
        expect(failure).toMatch(/^[0-9a-f]{16}$/);
        expect(answerOf(running, 'c1')).toEqual({
          status: 500,
          body: { code: 'api_failed', message: `the call failed unexpectedly; its id is ${failure}`, retryable: false },
        });
        expect(running.log.entries).toHaveLength(1);
        expect(running.log.entries[0]).toMatchObject({
          level: ERROR,
          event: 'api.call_failed',
          fields: { call: 'c1', operation: 'readCounter', failure },
        });
        expect(loggedText(running.log.entries)).not.toContain('SECRET');
        expect(JSON.stringify(running.daemon.posts)).not.toContain('SECRET');
        await finish(running);
      },
    );

    it('answers a route that makes a model call, which belongs to a delivery, `api_failed` with an id, and logs the error`s name', async () => {
      const env = new TestEnvironment();
      const running = start(
        served(
          env,
          readRoute(async (_request, context) => {
            await context.model.chat({ messages: [{ role: 'user', content: 'hi' }], maxTokens: 1 });
            return { status: 200, body: { id: 'a', value: 1 } };
          }),
        ),
      );
      await ready(running);
      running.daemon.send(call('c1', 'readCounter', { params: { id: 'a' } }));
      await until(() => {
        expect(running.daemon.answersOf('c1')).toHaveLength(1);
      });
      expect(answerOf(running, 'c1')).toEqual({
        status: 500,
        body: {
          code: 'api_failed',
          message: 'the call failed unexpectedly; its id is 0000000000000001',
          retryable: false,
        },
      });
      expect(running.log.entries).toHaveLength(1);
      expect(running.log.entries[0]).toMatchObject({
        level: ERROR,
        event: 'api.call_failed',
        fields: { call: 'c1', operation: 'readCounter', failure: '0000000000000001', thrown: 'NoDeliveryContext' },
      });
      await finish(running);
    });

    it('answers a handler that throws before it returns a promise, the same way', async () => {
      const env = new TestEnvironment();
      const running = start(
        served(
          env,
          readRoute(() => {
            throw new Error('SECRET');
          }),
        ),
      );
      await ready(running);
      running.daemon.send(call('c1', 'readCounter', { params: { id: 'a' } }));
      await until(() => {
        expect(running.daemon.answersOf('c1')).toHaveLength(1);
      });
      expect(answerOf(running, 'c1')).toMatchObject({ status: 500, body: { code: 'api_failed' } });
      await finish(running);
    });

    it('logs a failure that comes after the call ended, unless it is the abort that ended it', async () => {
      const env = new TestEnvironment();
      const fails = new Map<string, () => void>();
      const handle: Handle = (request) =>
        new Promise<ApiAnswer>((_resolve, reject) => {
          fails.set(request.user, () => {
            reject(request.user === 'alice' ? (request.signal.reason as Error) : new Error('SECRET late failure'));
          });
        });
      const running = start(served(env, readRoute(handle)));
      await ready(running);
      running.daemon.send(call('c1', 'readCounter', { user: 'alice', params: { id: 'a' } }));
      running.daemon.send(call('c2', 'readCounter', { user: 'bob', params: { id: 'b' } }));
      await until(() => {
        expect(fails.size).toBe(2);
      });
      running.daemon.send({ type: 'api_cancel', id: 'c1' });
      running.daemon.send({ type: 'api_cancel', id: 'c2' });
      await until(() => {
        expect(running.log.entries.filter((e) => e.event === 'api.call_cut')).toHaveLength(2);
      });
      present(fails.get('alice'), 'the handler of alice`s call')();
      present(fails.get('bob'), 'the handler of bob`s call')();
      await settle();
      expect(running.log.entries.map((e) => [e.level, e.event, e.fields['call']])).toEqual([
        [INFO, 'api.call_cut', 'c1'],
        [INFO, 'api.call_cut', 'c2'],
        [WARN, 'api.late_failure', 'c2'],
      ]);
      expect(loggedText(running.log.entries)).not.toContain('SECRET');
      expect(running.daemon.posts).toEqual([]);
      await finish(running);
    });
  });

  describe('an answer is checked before it leaves: one that is not as its document says is `api_failed`, logged with no body', () => {
    const wide = { type: 'object', properties: { text: { type: 'string', maxLength: 65_536 } }, required: ['text'] };
    const bad: readonly { readonly what: string; readonly answer: ApiAnswer; readonly problem: string }[] = [
      {
        what: 'a field of the wrong type',
        answer: { status: 200, body: { id: 'a', value: 'SECRET' } },
        problem: '/value: must be an integer',
      },
      {
        what: 'a field the shape has not got, which the log does not name',
        answer: { status: 200, body: { id: 'a', value: 1, SECRET: 1 } },
        problem: '/*: unknown field',
      },
      { what: 'a missing field', answer: { status: 200, body: { id: 'a' } }, problem: '/value: is required' },
      { what: 'no body', answer: { status: 200, body: undefined }, problem: '/: must be an object' },
      {
        what: 'a status that is not 200',
        answer: { status: 201, body: { id: 'a', value: 1 } },
        problem: "the status is 201; an answer's status is 200, and a failure is thrown as an ApiError",
      },
    ];
    it.each(bad)('$what', async ({ answer, problem }) => {
      const env = new TestEnvironment();
      const running = start(
        served(
          env,
          readRoute(() => Promise.resolve(answer)),
        ),
      );
      await ready(running);
      running.daemon.send(call('c1', 'readCounter', { params: { id: 'a' } }));
      await until(() => {
        expect(running.daemon.answersOf('c1')).toHaveLength(1);
      });
      const message = (answerOf(running, 'c1')?.body as { message: string }).message;
      const failure = message.split(' ').at(-1) ?? '';
      expect(answerOf(running, 'c1')).toEqual({
        status: 500,
        body: { code: 'api_failed', message: `the call failed unexpectedly; its id is ${failure}`, retryable: false },
      });
      expect(running.log.entries).toEqual([
        {
          level: ERROR,
          event: 'api.answer_invalid',
          fields: {
            call: 'c1',
            operation: 'readCounter',
            failure,
            problem,
            error: new Error('the answer is not what its document says'),
          },
        },
      ]);
      expect(loggedText(running.log.entries)).not.toContain('SECRET');
      await finish(running);
    });

    it('a body where the document declares none', async () => {
      const env = new TestEnvironment();
      const noOutput: ApiRoute = { ...readRoute(), output: undefined, handle: () => ok({ id: 'a' }) };
      const running = start(served(env, noOutput));
      await ready(running);
      running.daemon.send(call('c1', 'readCounter', { params: { id: 'a' } }));
      await until(() => {
        expect(running.daemon.answersOf('c1')).toHaveLength(1);
      });
      expect(answerOf(running, 'c1')).toMatchObject({ status: 500, body: { code: 'api_failed' } });
      expect(running.log.entries[0]?.fields['problem']).toBe('this operation answers with no body');
      await finish(running);
    });

    it('answers an operation with no body with none, status 200', async () => {
      const env = new TestEnvironment();
      const noOutput: ApiRoute = { ...readRoute(), output: undefined, handle: () => ok(undefined) };
      const running = start(served(env, noOutput));
      await ready(running);
      running.daemon.send(call('c1', 'readCounter', { params: { id: 'a' } }));
      await until(() => {
        expect(running.daemon.answersOf('c1')).toHaveLength(1);
      });
      expect(running.daemon.posts[0]?.body).toEqual({ status: 200 });
      await finish(running);
    });

    it('holds an answer to 65,536 bytes: that many go, one more is api_failed with its size in the log and not its text', async () => {
      const env = new TestEnvironment();
      const overhead = Buffer.byteLength(JSON.stringify({ text: '' }));
      const text = (length: number): ApiAnswer => ({ status: 200, body: { text: 'x'.repeat(length) } });
      const route: ApiRoute = {
        id: 'bigAnswer',
        method: 'POST',
        path: '/big',
        summary: 'An answer of the size asked for',
        input: {
          type: 'object',
          properties: { length: { type: 'integer', minimum: 0, maximum: 65_536 } },
          required: ['length'],
        },
        output: wide,
        handle: (request) => Promise.resolve(text((request.body as { length: number }).length)),
      };
      const running = start(served(env, route));
      await ready(running);
      running.daemon.send(call('fits', 'bigAnswer', { body: { length: API_ANSWER_MAX_BYTES - overhead } }));
      running.daemon.send(call('over', 'bigAnswer', { body: { length: API_ANSWER_MAX_BYTES - overhead + 1 } }));
      await until(() => {
        expect(running.daemon.answersOf('fits')).toHaveLength(1);
        expect(running.daemon.answersOf('over')).toHaveLength(1);
      });
      expect(answerOf(running, 'fits')?.status).toBe(200);
      expect(Buffer.byteLength(JSON.stringify(answerOf(running, 'fits')?.body))).toBe(API_ANSWER_MAX_BYTES);
      expect(answerOf(running, 'over')).toMatchObject({ status: 500, body: { code: 'api_failed' } });
      expect(running.log.entries).toHaveLength(1);
      expect(running.log.entries[0]?.fields['problem']).toBe(
        'the answer holds 65537 bytes, more than the 65536 an answer may hold',
      );
      expect(loggedText(running.log.entries)).not.toContain('xxxx');
      await finish(running);
    });
  });

  describe('every call ends with exactly one answer, and the daemon`s refusal of it is not an error', () => {
    it('does not retry an answer the daemon refused with 404, because it gave up, and does not call it an error', async () => {
      const env = new TestEnvironment();
      const running = start(served(env, readRoute()));
      await ready(running);
      running.daemon.statuses.set('c1', 404);
      running.daemon.send(call('c1', 'readCounter', { params: { id: 'a' } }));
      await until(() => {
        expect(running.log.entries).toHaveLength(1);
      });
      await settle();
      expect(running.daemon.answersOf('c1')).toHaveLength(1);
      expect(running.log.entries).toEqual([
        { level: INFO, event: 'api.answer_gone', fields: { call: 'c1', operation: 'readCounter', post: 'answer' } },
      ]);
      await finish(running);
    });

    it('logs any other refusal as an error, once, and does not retry it either', async () => {
      const env = new TestEnvironment();
      const running = start(served(env, readRoute()));
      await ready(running);
      running.daemon.statuses.set('c1', 500);
      running.daemon.send(call('c1', 'readCounter', { params: { id: 'a' } }));
      await until(() => {
        expect(running.log.entries).toHaveLength(1);
      });
      await settle();
      expect(running.daemon.answersOf('c1')).toHaveLength(1);
      expect(running.log.entries).toEqual([
        {
          level: ERROR,
          event: 'api.answer_failed',
          fields: {
            call: 'c1',
            operation: 'readCounter',
            post: 'answer',
            error: new HarnessRequestError(Routes.agentApi, 500, JSON.stringify({ error: 'status 500' })),
          },
        },
      ]);
      await finish(running);
    });

    it('answers a second call with the id of one in flight with neither: it is logged, and the first call goes on', async () => {
      const env = new TestEnvironment();
      const release = gate();
      const running = start(
        served(
          env,
          slowRoute(async () => {
            await release.wait;
            return { status: 200, body: { id: 'a', value: 1 } };
          }),
        ),
      );
      await ready(running);
      running.daemon.send(call('c1', 'slowCounter'));
      running.daemon.send(call('c1', 'slowCounter'));
      await until(() => {
        expect(running.log.entries).toHaveLength(1);
      });
      release.open();
      await until(() => {
        expect(running.daemon.answersOf('c1')).toHaveLength(1);
      });
      await settle();
      expect(running.daemon.answersOf('c1')).toHaveLength(1);
      expect(running.log.entries).toEqual([
        {
          level: ERROR,
          event: 'api.call_duplicate',
          fields: { call: 'c1', error: new Error('the daemon sent a call with the id of one in flight') },
        },
      ]);
      await finish(running);
    });

    it.each([
      { what: 'no user', over: { user: '' } },
      { what: 'a deadline that is no number above zero', over: { deadlineMs: 0 } },
      { what: 'a deadline that is no number', over: { deadlineMs: '15000' as unknown as number } },
      { what: 'a parameter that is no text', over: { params: { id: 5 } as unknown as Record<string, string> } },
      { what: 'a query that is no object', over: { query: 'x' as unknown as Record<string, string> } },
      { what: 'an after that is no text', over: { after: 5 as unknown as string } },
    ])('answers a call with $what api_failed, and logs it as the daemon`s defect', async ({ over }) => {
      const env = new TestEnvironment();
      const reached: string[] = [];
      const running = start(
        served(
          env,
          readRoute(() => {
            reached.push('handler');
            return ok({ id: 'a', value: 1 });
          }),
        ),
      );
      await ready(running);
      running.daemon.send(call('c1', 'readCounter', { params: { id: 'a' }, ...over }));
      await until(() => {
        expect(running.daemon.answersOf('c1')).toHaveLength(1);
      });
      expect(answerOf(running, 'c1')).toMatchObject({ status: 500, body: { code: 'api_failed' } });
      expect(reached).toEqual([]);
      expect(running.log.entries).toHaveLength(1);
      expect(running.log.entries[0]).toMatchObject({
        level: ERROR,
        event: 'api.call_malformed',
        fields: { call: 'c1', operation: 'readCounter' },
      });
      await finish(running);
    });

    it.each([
      { what: 'two dots', id: '..' },
      { what: 'one dot', id: '.' },
      { what: '65 characters', id: 'a'.repeat(65) },
      { what: 'a slash', id: 'a/b' },
      { what: 'a space', id: 'a b' },
      { what: 'a percent sign', id: '%2e%2e' },
    ])(
      'refuses a call whose id is $what as malformed, and posts nothing: an id goes into a URL path',
      async ({ id }) => {
        const env = new TestEnvironment();
        const reached: string[] = [];
        const running = start(
          served(
            env,
            readRoute(() => {
              reached.push(id);
              return ok({ id: 'a', value: 1 });
            }),
          ),
        );
        await ready(running);
        running.daemon.send(call(id, 'readCounter', { params: { id: 'a' } }));
        await until(() => {
          expect(running.log.entries).toHaveLength(1);
        });
        await settle();
        expect(running.daemon.posts).toEqual([]);
        expect(reached).toEqual([]);
        expect(running.log.entries[0]).toMatchObject({ level: ERROR, event: 'api.call_malformed' });
        expect(Object.keys(running.log.entries[0]?.fields ?? {})).toEqual(['error']);
        await finish(running);
      },
    );

    it('serves a call whose id is the longest allowed, 64 letters, digits, `_` and `-`', async () => {
      const env = new TestEnvironment();
      const id = `${'aZ09_-'.repeat(10)}abcd`;
      expect(id).toHaveLength(64);
      const running = start(served(env, readRoute()));
      await ready(running);
      running.daemon.send(call(id, 'readCounter', { params: { id: 'a' } }));
      await until(() => {
        expect(running.daemon.posts).toEqual([
          { route: `${Routes.agentApi}/${id}`, body: { status: 200, body: { id: 'a', value: 1 } } },
        ]);
      });
      await finish(running);
    });

    it('can answer a call with no id to nobody: it is logged and nothing is posted', async () => {
      const env = new TestEnvironment();
      const running = start(served(env, readRoute()));
      await ready(running);
      running.daemon.send({
        type: 'api_call',
        operation: 'readCounter',
        user: 'alice',
        params: {},
        query: {},
        deadlineMs: 1,
      });
      await until(() => {
        expect(running.log.entries).toHaveLength(1);
      });
      expect(running.daemon.posts).toEqual([]);
      expect(running.log.entries[0]).toMatchObject({ level: ERROR, event: 'api.call_malformed' });
      await finish(running);
    });
  });

  it('logs an error thrown while an API event is taken, and the stream goes on: the deliveries after it are handled', async () => {
    const api: ServedApi = {
      document: {},
      start: () => ({
        receive: () => {
          throw new Error('receive broke');
        },
        stop: () => Promise.resolve(),
      }),
    };
    const handled: string[] = [];
    const running = start(api, {
      handler: (delivery) => {
        handled.push(delivery.deliveryId);
        return Promise.resolve();
      },
    });
    await ready(running);
    running.daemon.send(call('c1', 'readCounter'));
    running.daemon.send({ type: 'api_cancel', id: 'c1' });
    running.daemon.send(deliveryEvent('d1'));
    await until(() => {
      expect(handled).toEqual(['d1']);
    });
    expect(running.log.entries.map((e) => [e.level, e.event])).toEqual([
      [ERROR, 'api.receive_failed'],
      [ERROR, 'api.receive_failed'],
    ]);
    expect(running.log.entries[0]?.fields['error']).toEqual(new Error('receive broke'));
    await finish(running);
  });

  it('takes a call and its cancel that both arrived before the agent was ready, in order: the handler is aborted and nothing is posted for the id', async () => {
    const env = new TestEnvironment();
    let signal: AbortSignal | undefined;
    const running = start(
      served(
        env,
        slowRoute((request) => {
          signal = request.signal;
          return new Promise<ApiAnswer>(() => undefined);
        }),
      ),
      { early: [call('c1', 'slowCounter'), { type: 'api_cancel', id: 'c1' }] },
    );
    await ready(running);
    await until(() => {
      expect(signal?.aborted).toBe(true);
    });
    await settle();
    expect(running.daemon.posts).toEqual([]);
    expect(running.log.entries).toEqual([
      { level: INFO, event: 'api.call_cut', fields: { call: 'c1', operation: 'slowCounter', why: 'cancel' } },
    ]);
    await finish(running);
  });

  it('keeps no body, query value or event out of its log: every path of a call, with a secret in each', async () => {
    const env = new TestEnvironment();
    const feed = new EventFeed(env.environment);
    const echo: ApiRoute = {
      id: 'echo',
      method: 'POST',
      path: '/echo',
      summary: 'Echo',
      query: { type: 'object', properties: { q: { type: 'string' } } },
      input: { type: 'object', properties: { text: { type: 'string', maxLength: 10 } }, required: ['text'] },
      output: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      handle: (request) => {
        const text = (request.body as { text: string }).text;
        if (request.query['q'] === 'throw') throw new Error(`SECRET-${text}`);
        if (request.query['q'] === 'wrong') return ok({ text: 5, SECRET: text });
        return ok({ text });
      },
    };
    const running = start(served(env, echo, streamRoute(feed)));
    await ready(running);
    running.daemon.send(call('a', 'echo', { query: { q: 'SECRET-query' }, body: { text: 'SECRET-a' } }));
    running.daemon.send(call('b', 'echo', { query: { q: 'ok' }, body: { text: 'SECRET-body-too-long' } }));
    running.daemon.send(call('c', 'echo', { query: { q: 'throw' }, body: { text: 'SECRET-c' } }));
    running.daemon.send(call('d', 'echo', { query: { q: 'wrong' }, body: { text: 'SECRET-d' } }));
    running.daemon.send(call('e', 'echo', { query: { SECRET: 'x' }, body: { text: 'ok' } }));
    running.daemon.send(call('s', 'counterEvents', { query: { SECRET: 'x' } }));
    for (const id of ['a', 'b', 'c', 'd', 'e', 's'])
      await until(() => {
        expect(running.daemon.answersOf(id)).toHaveLength(1);
      });
    const events = running.log.entries.map((e) => e.event);
    expect(events).toEqual(expect.arrayContaining(['api.call_refused', 'api.call_failed', 'api.answer_invalid']));
    // The place a refusal names is a name the call used, never a value it held.
    expect(loggedText(running.log.entries)).not.toMatch(/SECRET-/);
    await finish(running);
  });

  it('refuses to serve with a client that cannot post answers, before it joins the channel', async () => {
    const env = new TestEnvironment();
    const daemon = new FakeDaemon();
    const t = telemetry();
    const real = clientOver(daemon.transport, t);
    const client = Object.create(real, { apiAnswer: { value: undefined } }) as HarnessClient;
    await expect(
      serveAgent({
        client,
        telemetry: t,
        name: NAME,
        handler: () => Promise.resolve(),
        process: NO_SIGNALS,
        ...NO_TOOLS,
        log: new RecordingAgentLog(),
        api: served(env, readRoute()),
      }),
    ).rejects.toThrow('serveAgent was given an API and a client that cannot post its answers: a defect in the agent');
    expect(daemon.joined()).toBe(false);
  });

  it('answers a call still running when the stream ends with `agent_stopping`, once, before serveAgent returns', async () => {
    const env = new TestEnvironment();
    let signal: AbortSignal | undefined;
    const running = start(
      served(
        env,
        slowRoute((request) => {
          signal = request.signal;
          return new Promise<ApiAnswer>(() => undefined);
        }),
      ),
    );
    await ready(running);
    running.daemon.send(call('c1', 'slowCounter'));
    await until(() => {
      expect(signal).toBeDefined();
    });
    await finish(running);
    expect(running.daemon.answersOf('c1')).toEqual([
      { status: 503, body: { code: 'agent_stopping', message: 'the agent is stopping', retryable: true } },
    ]);
    expect(signal?.aborted).toBe(true);
    expect(env.pending()).toEqual([]);
  });

  describe('on SIGTERM (design 5.6: a call is work the agent has started)', () => {
    it('waits, within the drain bound, for a call in flight, names it in agent.draining, and answers it', async () => {
      const env = new TestEnvironment();
      const exit = terminable();
      const held = gate();
      let started = false;
      const running = start(
        served(
          env,
          slowRoute(async () => {
            started = true;
            await held.wait;
            return { status: 200, body: { id: 'a', value: 1 } };
          }),
        ),
        { process: exit.process, drainMs: 5_000 },
      );
      await ready(running);
      running.daemon.send(call('c1', 'slowCounter'));
      await until(() => {
        expect(started).toBe(true);
      });
      exit.terminate();
      await until(() => {
        expect(running.log.entries).toHaveLength(1);
      });
      expect(running.log.entries).toEqual([
        { level: INFO, event: 'agent.draining', fields: { work: ['api slowCounter'], drainMs: 5_000 } },
      ]);
      expect(exit.exits).toEqual([]);
      expect(running.daemon.answersOf('c1')).toEqual([]);
      held.open();
      await exit.exited;
      expect(running.daemon.answersOf('c1')).toEqual([{ status: 200, body: { id: 'a', value: 1 } }]);
      expect(exit.exits).toEqual([SIGTERM_EXIT_CODE]);
      expect(running.log.entries.map((e) => e.event)).toEqual(['agent.draining', 'agent.drained']);
      await finish(running);
    });

    it('answers a call still running at the drain bound with `agent_stopping`, once, and logs it unfinished', async () => {
      const env = new TestEnvironment();
      const exit = terminable();
      let signal: AbortSignal | undefined;
      const running = start(
        served(
          env,
          slowRoute((request) => {
            signal = request.signal;
            return new Promise<ApiAnswer>(() => undefined);
          }),
        ),
        { process: exit.process, drainMs: 50 },
      );
      await ready(running);
      running.daemon.send(call('c1', 'slowCounter'));
      await until(() => {
        expect(signal).toBeDefined();
      });
      vi.useFakeTimers();
      exit.terminate();
      await vi.advanceTimersByTimeAsync(49);
      expect(exit.exits).toEqual([]);
      expect(running.daemon.answersOf('c1')).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      await exit.exited;
      expect(running.daemon.answersOf('c1')).toEqual([
        { status: 503, body: { code: 'agent_stopping', message: 'the agent is stopping', retryable: true } },
      ]);
      expect(signal?.aborted).toBe(true);
      expect(exit.exits).toEqual([SIGTERM_EXIT_CODE]);
      expect(running.log.entries.map((e) => [e.level, e.event])).toEqual([
        [INFO, 'agent.draining'],
        [ERROR, 'agent.drain_incomplete'],
        [WARN, 'api.call_cut'],
      ]);
      expect(running.log.entries[1]?.fields['unfinished']).toEqual(['api slowCounter']);
      vi.useRealTimers();
      await finish(running);
    });

    it('returns within one request timeout from a daemon that never answers: a stream in the middle of a batch and a call, each held', async () => {
      const env = new TestEnvironment();
      const exit = terminable();
      const feed = new EventFeed(env.environment);
      const started = gate();
      const running = start(
        served(
          env,
          streamRoute(feed),
          slowRoute(() => {
            started.open();
            return new Promise<ApiAnswer>(() => undefined);
          }),
        ),
        { process: exit.process, drainMs: 10 },
      );
      await ready(running);
      const never = gate();
      running.daemon.holds.set('s1', never.wait);
      running.daemon.holds.set('c1', never.wait);
      running.daemon.send(call('s1', 'counterEvents'));
      await until(() => {
        expect(feed.stats().readers).toBe(1);
      });
      feed.publish('alice', { id: 'a', value: 1 });
      await until(() => {
        expect(running.daemon.batchesOf('s1')).toHaveLength(1);
      });
      running.daemon.send(call('c1', 'slowCounter'));
      await started.wait;
      exit.terminate();
      // The client's request timeout is 3,000 ms: the stop is given that long, in all, for every post it is waiting for.
      await until(() => {
        expect(env.pending()).toEqual([3_000]);
      });
      expect(exit.exits).toEqual([]);
      env.advance(2_999);
      await settle();
      expect(exit.exits).toEqual([]);
      env.advance(1);
      await exit.exited;
      expect(exit.exits).toEqual([SIGTERM_EXIT_CODE]);
      const incomplete = running.log.entries.find((e) => e.event === 'api.stop_incomplete');
      expect(incomplete).toMatchObject({ level: ERROR, fields: { streams: 1, posts: 2 } });
      never.open();
      await finish(running);
    });

    it('answers a call that arrives after the agent has stopped with `agent_stopping` at once, and starts no handler', async () => {
      const env = new TestEnvironment();
      const exit = terminable();
      const reached: string[] = [];
      const running = start(
        served(
          env,
          readRoute(() => {
            reached.push('handler');
            return ok({ id: 'a', value: 1 });
          }),
        ),
        { process: exit.process },
      );
      await ready(running);
      exit.terminate();
      await exit.exited;
      running.daemon.send(call('late', 'readCounter', { params: { id: 'a' } }));
      await until(() => {
        expect(running.daemon.answersOf('late')).toHaveLength(1);
      });
      expect(answerOf(running, 'late')).toMatchObject({ status: 503, body: { code: 'agent_stopping' } });
      expect(reached).toEqual([]);
      await finish(running);
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------------

describe('serveAgent with an API: streams (design 5.10)', () => {
  const lineOf = (n: number, event: unknown): ApiEventLine => ({ at: `${FEED}.${String(n)}`, event });

  async function streaming(over: { readonly drainMs?: number; readonly process?: AgentProcess } = {}): Promise<{
    env: TestEnvironment;
    feed: EventFeed;
    running: Running;
  }> {
    const env = new TestEnvironment();
    const feed = new EventFeed(env.environment);
    const running = start(served(env, streamRoute(feed), readRoute()), over);
    await ready(running);
    return { env, feed, running };
  }

  async function opened(feed: EventFeed, readers = 1): Promise<void> {
    await until(() => {
      expect(feed.stats().readers).toBe(readers);
    });
  }

  it('posts a user`s events as they are published, in batches, each at its position, and no other user`s', async () => {
    const { feed, running } = await streaming();
    running.daemon.send(call('s1', 'counterEvents'));
    await opened(feed);
    feed.publish('alice', { id: 'a', value: 1 });
    feed.publish('bob', { id: 'b', value: 9 });
    feed.publish('alice', { id: 'a', value: 2 });
    await until(() => {
      expect(running.daemon.linesOf('s1')).toEqual([
        lineOf(1, { id: 'a', value: 1 }),
        lineOf(2, { id: 'a', value: 2 }),
      ]);
    });
    expect(running.daemon.answersOf('s1')).toEqual([]);
    await finish(running);
  });

  it('resumes after the position the daemon passes, and starts with reset when it cannot', async () => {
    const { feed, running } = await streaming();
    feed.publish('alice', { id: 'a', value: 1 });
    feed.publish('alice', { id: 'a', value: 2 });
    running.daemon.send(call('s1', 'counterEvents', { after: `${FEED}.1` }));
    running.daemon.send(call('s2', 'counterEvents', { after: 'junk' }));
    await until(() => {
      expect(running.daemon.linesOf('s1')).toEqual([lineOf(2, { id: 'a', value: 2 })]);
      expect(running.daemon.linesOf('s2')).toEqual([{ reset: true, at: `${FEED}.2` }]);
    });
    await finish(running);
  });

  it('combines the events that wait while a batch is on its way into the next one', async () => {
    const { feed, running } = await streaming();
    const hold = gate();
    running.daemon.holds.set('s1', hold.wait);
    running.daemon.send(call('s1', 'counterEvents'));
    await opened(feed);
    feed.publish('alice', { id: 'a', value: 1 });
    await until(() => {
      expect(running.daemon.batchesOf('s1')).toHaveLength(1);
    });
    feed.publish('alice', { id: 'a', value: 2 });
    feed.publish('alice', { id: 'a', value: 3 });
    feed.publish('alice', { id: 'a', value: 4 });
    await settle();
    expect(running.daemon.batchesOf('s1')).toHaveLength(1);
    hold.open();
    await until(() => {
      expect(running.daemon.batchesOf('s1').map((batch) => batch.events.length)).toEqual([1, 3]);
    });
    await finish(running);
  });

  describe('a daemon that takes events slower than they are published (R26: what the feed keeps is the bound)', () => {
    /** Publishes `count` events for alice, giving the stream's reader its turn after every `every`. */
    async function publishing(
      feed: EventFeed,
      count: number,
      event: (n: number) => unknown,
      every: number,
    ): Promise<void> {
      for (let n = 1; n <= count; n++) {
        feed.publish('alice', event(n));
        if (n % every === 0) await settle();
      }
    }
    const value = (n: number): unknown => ({ id: 'a', value: n });
    const BIG = {
      type: 'object',
      properties: { text: { type: 'string', maxLength: 12_000 } },
      required: ['text'],
    } as const;
    const bigRoute = (feed: EventFeed): ApiStreamRoute => ({
      id: 'bigEvents',
      path: '/big/events',
      summary: 'Large events',
      event: BIG,
      feed,
    });
    const texts = (lines: readonly ApiEventLine[]): unknown[] =>
      lines.map((line) => ('event' in line ? line.event : line));

    it('reads no more of the feed than two batches while its post is held, so that it falls behind inside the feed: it is sent `reset`, and the newest events after it, in order', async () => {
      const { feed, running } = await streaming();
      const hold = gate();
      running.daemon.holds.set('s1', hold.wait);
      running.daemon.send(call('s1', 'counterEvents'));
      await opened(feed);
      feed.publish('alice', value(0));
      await until(() => {
        expect(running.daemon.batchesOf('s1')).toHaveLength(1);
      });
      await publishing(feed, 1_000, value, 25);
      hold.open();
      await until(() => {
        expect(running.daemon.linesOf('s1').some((line) => 'reset' in line)).toBe(true);
      });
      // What the agent held while the post was on its way: the batch in hand and two more, not 1,000 events.
      const lines = running.daemon.linesOf('s1');
      const resetAt = lines.findIndex((line) => 'reset' in line);
      const before = lines.slice(0, resetAt);
      expect(before.length).toBeLessThanOrEqual(1 + 2 * 64);
      expect(texts(before)).toEqual(before.map((_line, n) => value(n)));
      expect(lines[resetAt]).toEqual({ reset: true, at: `${FEED}.1001` });
      // The reader goes on from the reset: what is published after it is sent, in order, and nothing is missing.
      for (const n of [1_001, 1_002, 1_003]) feed.publish('alice', value(n));
      await until(() => {
        expect(running.daemon.linesOf('s1').slice(resetAt + 1)).toEqual([
          lineOf(1_002, value(1_001)),
          lineOf(1_003, value(1_002)),
          lineOf(1_004, value(1_003)),
        ]);
      });
      await finish(running);
    });

    it('holds what it has read to two batches in bytes too: events of about 10,000 bytes fill them after a few', async () => {
      const env = new TestEnvironment();
      const feed = new EventFeed(env.environment);
      const running = start(served(env, bigRoute(feed)));
      await ready(running);
      const hold = gate();
      running.daemon.holds.set('s1', hold.wait);
      running.daemon.send(call('s1', 'bigEvents'));
      await opened(feed);
      const big = (n: number): unknown => ({ text: `${String(n)}:`.padEnd(10_000, 'x') });
      feed.publish('alice', big(0));
      await until(() => {
        expect(running.daemon.batchesOf('s1')).toHaveLength(1);
      });
      await publishing(feed, 150, big, 10);
      hold.open();
      await until(() => {
        expect(running.daemon.linesOf('s1').some((line) => 'reset' in line)).toBe(true);
      });
      const lines = running.daemon.linesOf('s1');
      const before = lines.slice(
        0,
        lines.findIndex((line) => 'reset' in line),
      );
      // 150 events of 10,000 bytes are 1.5 MB: far past what two batches of 48 KB hold, and past what the feed keeps.
      expect(before.length).toBeLessThanOrEqual(16);
      expect(before.length).toBeGreaterThan(4);
      await finish(running);
    });

    it('lets go of its reader and its outbox when the daemon cancels the call while it waits for room, and posts nothing more', async () => {
      const { feed, running } = await streaming();
      const hold = gate();
      running.daemon.holds.set('s1', hold.wait);
      running.daemon.send(call('s1', 'counterEvents'));
      await opened(feed);
      feed.publish('alice', value(0));
      await until(() => {
        expect(running.daemon.batchesOf('s1')).toHaveLength(1);
      });
      await publishing(feed, 300, value, 25);
      running.daemon.send({ type: 'api_cancel', id: 's1' });
      await until(() => {
        expect(feed.stats().readers).toBe(0);
      });
      hold.open();
      await settle();
      expect(running.daemon.batchesOf('s1')).toHaveLength(1);
      await finish(running);
    });
  });

  it('ends on api_cancel: its reader is let go and nothing more is posted for it, the end of the stream included (R29)', async () => {
    const { feed, running } = await streaming();
    running.daemon.send(call('s1', 'counterEvents'));
    await opened(feed);
    running.daemon.send({ type: 'api_cancel', id: 's1' });
    await until(() => {
      expect(feed.stats().readers).toBe(0);
    });
    await settle();
    expect(running.daemon.posts).toEqual([]);
    expect(running.log.entries).toEqual([
      { level: INFO, event: 'api.call_cut', fields: { call: 's1', operation: 'counterEvents', why: 'cancel' } },
    ]);
    await finish(running);
  });

  it('is not cut by a deadline: it is open at five minutes and holds no timer', async () => {
    const { env, feed, running } = await streaming();
    running.daemon.send(call('s1', 'counterEvents', { deadlineMs: 15_000 }));
    await opened(feed);
    expect(env.pending()).toEqual([]);
    env.advance(5 * MINUTE_MS + 1_000);
    feed.publish('alice', { id: 'a', value: 1 });
    await until(() => {
      expect(running.daemon.linesOf('s1')).toEqual([lineOf(1, { id: 'a', value: 1 })]);
    });
    expect(running.daemon.batchesOf('s1').some((batch) => batch.end === true)).toBe(false);
    await finish(running);
  });

  it('stops at once, with no error, when the daemon refuses a batch with 404: it has given up, so nothing more is posted', async () => {
    const { feed, running } = await streaming();
    running.daemon.statuses.set('s1', 404);
    running.daemon.send(call('s1', 'counterEvents'));
    await opened(feed);
    feed.publish('alice', { id: 'a', value: 1 });
    await until(() => {
      expect(feed.stats().readers).toBe(0);
    });
    feed.publish('alice', { id: 'a', value: 2 });
    await settle();
    expect(running.daemon.batchesOf('s1')).toEqual([{ events: [lineOf(1, { id: 'a', value: 1 })] }]);
    expect(running.log.entries).toEqual([
      { level: INFO, event: 'api.answer_gone', fields: { call: 's1', operation: 'counterEvents', post: 'events' } },
    ]);
    await finish(running);
  });

  it('logs a batch the daemon refused otherwise as an error, lets go of its reader, and tries to end the stream once', async () => {
    const { feed, running } = await streaming();
    running.daemon.statuses.set('s1', 500);
    running.daemon.send(call('s1', 'counterEvents'));
    await opened(feed);
    feed.publish('alice', { id: 'a', value: 1 });
    await until(() => {
      expect(running.daemon.batchesOf('s1')).toHaveLength(2);
    });
    expect(running.daemon.batchesOf('s1')[1]).toEqual({ events: [], end: true });
    expect(feed.stats().readers).toBe(0);
    await settle();
    expect(running.daemon.batchesOf('s1')).toHaveLength(2);
    expect(running.log.entries.map((e) => [e.level, e.event, e.fields['post']])).toEqual([
      [ERROR, 'api.answer_failed', 'events'],
      [ERROR, 'api.answer_failed', 'events'],
    ]);
    await finish(running);
  });

  it('checks each event against the route`s event shape before it leaves: one that does not fit is logged, with no value, and not sent', async () => {
    const { feed, running } = await streaming();
    running.daemon.send(call('s1', 'counterEvents'));
    await opened(feed);
    feed.publish('alice', { id: 'a', value: 'SECRET' });
    feed.publish('alice', { id: 'a', value: 2 });
    await until(() => {
      expect(running.daemon.linesOf('s1')).toEqual([lineOf(2, { id: 'a', value: 2 })]);
    });
    expect(running.log.entries).toEqual([
      {
        level: ERROR,
        event: 'api.event_invalid',
        fields: {
          call: 's1',
          operation: 'counterEvents',
          problem: '/value: must be an integer',
          error: new Error('an event is not what its document says'),
        },
      },
    ]);
    expect(loggedText(running.log.entries)).not.toContain('SECRET');
    await finish(running);
  });

  it('checks a stream call`s query like any call`s: a refusal is an ordinary answer, and no reader is opened', async () => {
    const { feed, running } = await streaming();
    running.daemon.send(call('s1', 'counterEvents', { query: { x: '1' } }));
    await until(() => {
      expect(running.daemon.answersOf('s1')).toHaveLength(1);
    });
    expect(answerBody(running, 's1')).toEqual({
      code: 'bad_request',
      message: '/query/x: unknown field',
      retryable: false,
    });
    expect(feed.stats().readers).toBe(0);
    expect(running.daemon.batchesOf('s1')).toEqual([]);
    await finish(running);
  });

  it('feeds two streams of one user, and ends one without the other', async () => {
    const { feed, running } = await streaming();
    running.daemon.send(call('s1', 'counterEvents'));
    running.daemon.send(call('s2', 'counterEvents'));
    await opened(feed, 2);
    running.daemon.send({ type: 'api_cancel', id: 's1' });
    await until(() => {
      expect(feed.stats().readers).toBe(1);
    });
    feed.publish('alice', { id: 'a', value: 1 });
    await until(() => {
      expect(running.daemon.linesOf('s2')).toEqual([lineOf(1, { id: 'a', value: 1 })]);
    });
    expect(running.daemon.linesOf('s1')).toEqual([]);
    await finish(running);
  });

  it('is ended on SIGTERM without holding the drain: no `agent.draining` for it, and its end is posted before the agent exits', async () => {
    const exit = terminable();
    const { feed, running } = await streaming({ process: exit.process });
    running.daemon.send(call('s1', 'counterEvents'));
    await opened(feed);
    exit.terminate();
    await exit.exited;
    expect(running.daemon.batchesOf('s1')).toEqual([{ events: [], end: true }]);
    expect(feed.stats().readers).toBe(0);
    expect(running.log.entries).toEqual([
      { level: WARN, event: 'api.call_cut', fields: { call: 's1', operation: 'counterEvents', why: 'stop' } },
    ]);
    await finish(running);
  });

  it('posts nothing for an id once the daemon has cancelled it, though the stop that ended the stream came first: no end of the stream (R29)', async () => {
    const exit = terminable();
    const { feed, running } = await streaming({ process: exit.process });
    const hold = gate();
    running.daemon.holds.set('s1', hold.wait);
    running.daemon.send(call('s1', 'counterEvents'));
    await opened(feed);
    feed.publish('alice', { id: 'a', value: 1 });
    await until(() => {
      expect(running.daemon.batchesOf('s1')).toHaveLength(1);
    });
    // The stop ends the stream while its batch is on its way; the daemon's cancel of the same id arrives after it.
    exit.terminate();
    running.daemon.send({ type: 'api_cancel', id: 's1' });
    await settle();
    hold.open();
    await exit.exited;
    expect(running.daemon.batchesOf('s1')).toEqual([{ events: [lineOf(1, { id: 'a', value: 1 })] }]);
    expect(running.daemon.answersOf('s1')).toEqual([]);
    expect(feed.stats().readers).toBe(0);
    await finish(running);
  });

  it('ends the stream with its end as before when the stop is not followed by a cancel: the cancel is what silences it, and only the daemon sends one', async () => {
    const exit = terminable();
    const { feed, running } = await streaming({ process: exit.process });
    const hold = gate();
    running.daemon.holds.set('s1', hold.wait);
    running.daemon.send(call('s1', 'counterEvents'));
    await opened(feed);
    feed.publish('alice', { id: 'a', value: 1 });
    await until(() => {
      expect(running.daemon.batchesOf('s1')).toHaveLength(1);
    });
    exit.terminate();
    await settle();
    hold.open();
    await exit.exited;
    expect(running.daemon.batchesOf('s1')).toEqual([
      { events: [lineOf(1, { id: 'a', value: 1 })] },
      { events: [], end: true },
    ]);
    await finish(running);
  });

  describe('the reader that fills the stream`s outbox (the stream`s collector)', () => {
    /** A feed that counts the readers that were read to their end: the collector's loop over them is over then. */
    class WatchedFeed extends EventFeed {
      ended = 0;

      override from(user: string, after: string | undefined, signal: AbortSignal): AsyncIterable<ApiEventLine> {
        const inner = super.from(user, after, signal);
        return {
          [Symbol.asyncIterator]: () => {
            const iterator = inner[Symbol.asyncIterator]();
            return {
              next: async () => {
                const result = await iterator.next();
                if (result.done === true) this.ended += 1;
                return result;
              },
            };
          },
        };
      }
    }

    it('is released at once when the daemon cancels the call, while a batch is still on its way and the outbox is full: it is not left parked until that post returns', async () => {
      const env = new TestEnvironment();
      const feed = new WatchedFeed(env.environment);
      const running = start(served(env, streamRoute(feed), readRoute()));
      await ready(running);
      const hold = gate();
      running.daemon.holds.set('s1', hold.wait);
      running.daemon.send(call('s1', 'counterEvents'));
      await opened(feed);
      feed.publish('alice', { id: 'a', value: 0 });
      await until(() => {
        expect(running.daemon.batchesOf('s1')).toHaveLength(1);
      });
      // Past two batches waiting: the collector is parked, waiting for room, while the post is held.
      for (let n = 1; n <= 300; n++) {
        feed.publish('alice', { id: 'a', value: n });
        if (n % 25 === 0) await settle();
      }
      expect(feed.ended).toBe(0);
      running.daemon.send({ type: 'api_cancel', id: 's1' });
      await until(() => {
        expect(feed.ended).toBe(1);
      });
      expect(feed.stats().readers).toBe(0);
      // Nothing more was posted for the id, before or after the held post returned.
      hold.open();
      await settle();
      expect(running.daemon.batchesOf('s1')).toHaveLength(1);
      await finish(running);
    });
  });

  /** The body of a call's answer. */
  function answerBody(running: Running, id: string): unknown {
    return running.daemon.answersOf(id)[0]?.body;
  }
});

// ---------------------------------------------------------------------------------------------------------------------

describe('HarnessClient: the answer and the events of a call (design 5.6)', () => {
  const HEADERS = { 'content-type': 'application/json', authorization: 'Bearer tok' };

  it('posts an answer to /agent/v1/api/<id> with the agent`s token, bounded by the request timeout, and is told it was taken', async () => {
    const transport = new FakeFetch(() => json(200, { ok: true }));
    const bound = vi.spyOn(AbortSignal, 'timeout');
    await expect(clientOver(transport).apiAnswer('abc123', { status: 200, body: { a: 1 } })).resolves.toBe('posted');
    expect(transport.requests).toHaveLength(1);
    expect(transport.requests[0]?.url).toBe('http://host.test:4321/agent/v1/api/abc123');
    expect(transport.requests[0]?.init?.method).toBe('POST');
    expect(transport.requests[0]?.init?.headers).toEqual(HEADERS);
    expect(transport.bodies()).toEqual([{ status: 200, body: { a: 1 } }]);
    expect(bound.mock.calls.map(([ms]) => ms)).toEqual([3_000]);
  });

  it('posts a batch of events to /agent/v1/api/<id>/events, and an id cannot leave its place in the path', async () => {
    const transport = new FakeFetch(() => json(200, { ok: true }));
    const client = clientOver(transport);
    const batch = {
      events: [
        { at: 'f.1', event: { n: 1 } },
        { at: 'f.1', reset: true as const },
      ],
    };
    await expect(client.apiEvents('abc123', batch)).resolves.toBe('posted');
    await expect(client.apiEvents('../x', { events: [], end: true })).resolves.toBe('posted');
    await expect(client.apiAnswer('../x', { status: 200, body: {} })).resolves.toBe('posted');
    expect(transport.requests.map((r) => r.url)).toEqual([
      'http://host.test:4321/agent/v1/api/abc123/events',
      'http://host.test:4321/agent/v1/api/..%2Fx/events',
      'http://host.test:4321/agent/v1/api/..%2Fx',
    ]);
    expect(transport.bodies()).toEqual([batch, { events: [], end: true }, { status: 200, body: {} }]);
  });

  it('says `gone` for a 404, and throws a HarnessRequestError for any other refusal', async () => {
    const gone = new FakeFetch(() => json(404, { error: 'unknown call' }));
    await expect(clientOver(gone).apiAnswer('abc', { status: 200, body: {} })).resolves.toBe('gone');
    await expect(clientOver(gone).apiEvents('abc', { events: [] })).resolves.toBe('gone');
    const refused = new FakeFetch(() => json(401, { error: 'no' }));
    await expect(clientOver(refused).apiAnswer('abc', { status: 200, body: {} })).rejects.toStrictEqual(
      new HarnessRequestError(Routes.agentApi, 401, JSON.stringify({ error: 'no' })),
    );
    await expect(clientOver(refused).apiEvents('abc', { events: [] })).rejects.toStrictEqual(
      new HarnessRequestError(Routes.agentApi, 401, JSON.stringify({ error: 'no' })),
    );
  });
});

describe('the wire (protocol.ts)', () => {
  it('names the route the answers and events go to, and the limits both sides hold', () => {
    expect(Routes.agentApi).toBe('/agent/v1/api');
    expect(API_ANSWER_MAX_BYTES).toBe(65_536);
    expect(API_EVENT_MAX_BYTES).toBe(16_384);
  });
});
