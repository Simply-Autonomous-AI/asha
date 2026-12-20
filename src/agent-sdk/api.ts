// Routes in the SDK (docs/plans/chat.md, step 6; design 5.4, 5.6, 5.10, 5.11; R20 to R22, R24 to R26). An agent container
// has no open port: it holds one outbound stream to the daemon. An image that serves an application page writes its
// REST routes with `serveApi`, and the SDK does the rest: it builds the OpenAPI document the daemon asks for with the
// reserved operation `openapi`, answers the `api_call` events that arrive on that stream (each beside a delivery and
// beside the others, each ended by exactly one POST, or by none when the daemon cancelled it: R29), and feeds the
// events of a stream route through an `EventFeed`.
//
// An image exports its API as `api` from `images/<name>/src/api.ts`, with no side effect on import (R24): `api:check`
// (tools/apps/api-check.mts) loads that file under `node --experimental-strip-types`, so this module declares its class
// fields and imports its types with `import type`, as src/shared/api-document.ts does.
//
// What is logged: a call's id, its operation, a status or a code, a size and a place. Never a body, a query value, an
// event, a user or the message of an error a handler threw: those are the page's data (design 5.11).

import { randomBytes, randomInt } from 'node:crypto';

import {
  ApiDocumentInvalid,
  parametersProblem,
  parseApiDocument,
  problemOf,
  type ApiMethod,
  type ApiOperation,
} from '../shared/api-document.js';
import { present } from '../shared/assert-present.js';
import {
  API_ANSWER_MAX_BYTES,
  API_CALL_MAX_MS,
  API_EVENT_MAX_BYTES,
  type ApiAnswerRequest,
  type ApiCallEvent,
  type ApiCancelEvent,
  type ApiEventLine,
  type ApiEventsRequest,
} from '../shared/protocol.js';
import type { AgentContext } from './index.js';
import type { AgentLog } from './log.js';

// ---------------------------------------------------------------------------------------------------------------------
// What the SDK takes from its environment, injected as the rest of the SDK does (a test passes its own)

/** The clock, the ids and the timers the SDK needs. */
export interface ApiEnvironment {
  /** The time in ms: Date.now by default. */
  readonly now: () => number;
  /** A new id, 16 hex characters: a feed's, and a failure's that the page is given. */
  readonly id: () => string;
  /** Calls `fire` after `ms` and returns its cancel: setTimeout by default. */
  readonly timer: (ms: number, fire: () => void) => () => void;
  /** A whole number from 0 to `below` - 1, drawn at random: `randomInt` by default. A stream's log begins where it says. */
  readonly random: (below: number) => number;
}

const ID_BYTES = 8;

const NODE_ENVIRONMENT: ApiEnvironment = {
  now: () => Date.now(),
  id: () => randomBytes(ID_BYTES).toString('hex'),
  timer: (ms, fire) => {
    const timer = setTimeout(fire, ms);
    return () => {
      clearTimeout(timer);
    };
  },
  random: (below) => randomInt(below),
};

// ---------------------------------------------------------------------------------------------------------------------
// What an image writes

/** One call, as a handler receives it: checked against the route's shapes, and carrying the user the daemon named. */
export interface ApiRequest {
  /** From the daemon's authentication alone: no query and no body can state it (design 5.4). */
  readonly user: string;
  readonly params: Readonly<Record<string, string>>;
  readonly query: Readonly<Record<string, string>>;
  readonly body: unknown;
  /** Aborted when the daemon cancels the call, when its deadline passes and when the agent stops. */
  readonly signal: AbortSignal;
}

/** What a handler returns: status 200 and the body its route's `output` shape describes. A failure is thrown, as an {@link ApiError}. */
export interface ApiAnswer {
  readonly status: number;
  readonly body: unknown;
}

/**
 * A route that answers with one JSON body. `input` and `output` are shapes of the subset of src/shared/api-document.ts
 * (R20), objects; `params` and `query` are object shapes of the path's and the query's parameters, each a string, an
 * integer, a number, a boolean or an enum. A path parameter `params` leaves out is a string. `query` marks which of its
 * parameters are required with `required`, as an object shape does.
 */
export interface ApiRoute {
  readonly id: string;
  readonly method: ApiMethod;
  readonly path: string;
  readonly summary: string;
  readonly params?: unknown;
  readonly query?: unknown;
  readonly input?: unknown;
  readonly output?: unknown;
  /**
   * Answers one call. A route runs beside the deliveries, in none: `context.model.chat`, `context.model.embed` and
   * `context.post` belong to the delivery being handled, so they throw `NoDeliveryContext` here, and the page is
   * answered `api_failed`. Read and write what a route needs through the agent's own state, and let a delivery do the
   * model's work.
   */
  readonly handle: (request: ApiRequest, context: AgentContext) => Promise<ApiAnswer>;
}

/** A route that streams: a GET whose events `event` describes, read from `feed`. */
export interface ApiStreamRoute {
  readonly id: string;
  readonly path: string;
  readonly summary: string;
  readonly event: unknown;
  readonly feed: EventFeed;
}

const CODE_PATTERN = /^[a-z][a-z0-9_]{0,39}$/u;
const MIN_ERROR_STATUS = 400;
const MAX_ERROR_STATUS = 599;

/**
 * What a handler throws to refuse a call in the form design 5.11 gives every failure, `{ code, message, retryable }`:
 * `message` is for the page, and is shown as it is. Any other error a handler throws is `api_failed`, with an id and no detail.
 */
export class ApiError extends Error {
  readonly code: string;
  readonly status: number;
  readonly retryable: boolean;

  constructor(code: string, message: string, status: number, retryable = false) {
    super(message);
    this.name = 'ApiError';
    if (!Number.isInteger(status) || status < MIN_ERROR_STATUS || status > MAX_ERROR_STATUS)
      throw new RangeError(
        `an ApiError's status must be a whole number from ${String(MIN_ERROR_STATUS)} to ${String(MAX_ERROR_STATUS)}: ${String(status)}`,
      );
    if (!CODE_PATTERN.test(code))
      throw new RangeError(
        `an ApiError's code must be lower-case letters, digits and _, beginning with a letter, at most 40: ${JSON.stringify(code)}`,
      );
    if (message === '') throw new RangeError('an ApiError needs a message');
    this.code = code;
    this.status = status;
    this.retryable = retryable;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// EventFeed (design 5.10; R26)

/** Most events a user's log keeps. */
const KEPT_EVENTS = 256;
/** Most bytes of events a user's log keeps. */
const KEPT_BYTES = 1_048_576;
/** A user's log with no reader is dropped this long after it was last used. */
const IDLE_MS = 900_000;
/** The feed looks for logs to drop at most this often. */
const SWEEP_MS = 60_000;
/**
 * Each log's counts begin where no other log's of this feed did, or ever will, at a base drawn at random: a multiple of
 * this, below this times LOG_BASES. A user's log dropped for idleness and made again counts from another base, so a
 * position from the old one is older or newer than what the new one keeps and gets `reset`, never the wrong events; and
 * a position tells nothing about the logs the feed has made, or in what order: one user's first position and another's
 * are in no order. 2 ** 32 events a log and 2 ** 20 bases, so that every count is a safe integer.
 */
const LOG_SPAN = 2 ** 32;
/** How many bases there are, each a multiple of LOG_SPAN. */
const LOG_BASES = 2 ** 20;
/** How many times a base is drawn for a log before the feed says none is left: the bases nearly all used is the only way. */
const BASE_DRAWS = 1000;
/** The digits of a position's count: a whole number with no leading zero, and at most 16 digits. */
const COUNT_PATTERN = /^(?:0|[1-9]\d{0,15})$/u;

interface Stored {
  readonly text: string;
  readonly bytes: number;
}

interface Reader {
  /** The count of the last event this reader has had: the next one it is given is `cursor + 1`. */
  cursor: number;
  released: boolean;
  wake: (() => void) | undefined;
}

interface UserLog {
  /** The count before the first event this log ever held. */
  readonly base: number;
  /** The count of the newest event; `base` when it has held none. */
  last: number;
  /** The newest events, in order: counts `last - events.length + 1` to `last`. */
  readonly events: Stored[];
  bytes: number;
  touched: number;
  readonly readers: Set<Reader>;
}

function isExpired(log: UserLog, now: number): boolean {
  return log.readers.size === 0 && now - log.touched >= IDLE_MS;
}

/** An iterable with nothing in it. */
const NOTHING: AsyncIterable<ApiEventLine> = {
  [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve({ done: true, value: undefined }) }),
};

/**
 * One process's stream events, each user's apart (design 5.10). `publish` numbers an event for its user; `from` reads
 * a user's events from a position the reader names, or from now. `at` is `<feed id>.<count>`: the feed's random id,
 * made when the process starts, and a count of the user's own events, which begins at a multiple of 2 ** 32 drawn at
 * random from those no log of the feed has begun at. A position so shows nothing of how many logs the feed has made or
 * in what order, never another user's events or how many they had, and one user's position is no position of another's.
 * A log keeps the newest 256 events and at most 1 MB a user, and is dropped when no reader is open and 15 minutes have
 * passed since it was last used (R26): without a bound on users a long-lived container would grow without end.
 */
export class EventFeed {
  private readonly id: string;
  private readonly environment: ApiEnvironment;
  private readonly logs = new Map<string, UserLog>();
  /** The bases, as multiples of LOG_SPAN, that a log of this feed has begun at: those of logs dropped too. */
  private readonly basesUsed = new Set<number>();
  private swept: number;

  constructor(environment: ApiEnvironment = NODE_ENVIRONMENT) {
    this.environment = environment;
    this.id = environment.id();
    this.swept = environment.now();
  }

  /**
   * Keeps `event` for `user` and wakes the user's readers. The event is stored as JSON text, so each reader has a copy of
   * its own and later changes to `event` reach no one. Throws, to the handler that called it, for an event that is no
   * JSON data or holds more than 16,384 bytes (R25), and for no user.
   */
  publish(user: string, event: unknown): void {
    if (user === '') throw new TypeError('an event is published for a user, and none was named');
    const text = JSON.stringify(event) as string | undefined;
    if (text === undefined) throw new TypeError('an event must be JSON data, not undefined');
    const bytes = Buffer.byteLength(text);
    if (bytes > API_EVENT_MAX_BYTES)
      throw new RangeError(
        `an event holds ${String(bytes)} bytes, more than the ${String(API_EVENT_MAX_BYTES)} a stream event may hold`,
      );
    const log = this.logFor(user);
    log.events.push({ text, bytes });
    log.last += 1;
    log.bytes += bytes;
    while (log.events.length > KEPT_EVENTS || log.bytes > KEPT_BYTES)
      log.bytes -= present(log.events.shift(), 'the oldest event').bytes;
    for (const reader of log.readers) reader.wake?.();
  }

  /**
   * `user`'s events after position `after`, then each one as it is published, until `signal` aborts. The reader is
   * registered when this is called, not at its first read, so an event published between the two is not lost. When
   * `after` is unknown (another feed's, malformed, ahead of the feed, or older than the log keeps) the first line is
   * `{ reset: true, at }`, with `at` the position the stream goes on from; with no `after` it goes on from now. A reader
   * that falls behind what the log keeps is told so the same way. An aborted reader leaves nothing behind.
   */
  from(user: string, after: string | undefined, signal: AbortSignal): AsyncIterable<ApiEventLine> {
    if (signal.aborted) return NOTHING;
    const log = this.logFor(user);
    const resumed = this.resume(log, after);
    const reader: Reader = { cursor: resumed.cursor, released: false, wake: undefined };
    const release = (): void => {
      if (reader.released) return;
      reader.released = true;
      signal.removeEventListener('abort', release);
      log.readers.delete(reader);
      log.touched = this.environment.now();
      reader.wake?.();
    };
    log.readers.add(reader);
    signal.addEventListener('abort', release, { once: true });
    return this.read(log, reader, resumed.reset, release);
  }

  /** How many users have a log, and how many readers are open: for a test to see that nothing is left behind. */
  stats(): { readonly users: number; readonly readers: number } {
    let readers = 0;
    for (const log of this.logs.values()) readers += log.readers.size;
    return { users: this.logs.size, readers };
  }

  private async *read(
    log: UserLog,
    reader: Reader,
    reset: boolean,
    release: () => void,
  ): AsyncGenerator<ApiEventLine, void> {
    try {
      if (reset) yield { reset: true, at: this.at(reader.cursor) };
      while (!reader.released) {
        const oldest = log.last - log.events.length;
        if (reader.cursor < oldest) {
          reader.cursor = log.last;
          yield { reset: true, at: this.at(log.last) };
        } else if (reader.cursor < log.last) {
          const stored = present(log.events[reader.cursor - oldest], 'the next event of the log');
          reader.cursor += 1;
          yield { at: this.at(reader.cursor), event: JSON.parse(stored.text) as unknown };
        } else
          await new Promise<void>((resolve) => {
            reader.wake = resolve;
          });
      }
    } finally {
      release();
    }
  }

  private at(count: number): string {
    return `${this.id}.${String(count)}`;
  }

  /** Where a reader named `after` goes on from, and whether it is told `reset` first. */
  private resume(log: UserLog, after: string | undefined): { readonly cursor: number; readonly reset: boolean } {
    if (after === undefined) return { cursor: log.last, reset: false };
    const count = this.countOf(after);
    const oldest = log.last - log.events.length;
    return count !== undefined && count >= oldest && count <= log.last
      ? { cursor: count, reset: false }
      : { cursor: log.last, reset: true };
  }

  /** The count of one of this feed's positions; undefined for any other text. */
  private countOf(position: string): number | undefined {
    const prefix = `${this.id}.`;
    if (!position.startsWith(prefix)) return undefined;
    const digits = position.slice(prefix.length);
    if (!COUNT_PATTERN.test(digits)) return undefined;
    const count = Number(digits);
    return Number.isSafeInteger(count) ? count : undefined;
  }

  /** The user's log, made when it is not there or has expired, and marked used. */
  private logFor(user: string): UserLog {
    const now = this.environment.now();
    this.sweep(now);
    const existing = this.logs.get(user);
    if (existing !== undefined && !isExpired(existing, now)) {
      existing.touched = now;
      return existing;
    }
    const base = this.newBase();
    const log: UserLog = { base, last: base, events: [], bytes: 0, touched: now, readers: new Set() };
    this.logs.set(user, log);
    return log;
  }

  /**
   * A base no log of this feed has begun at, drawn until one is found and then kept as used. After BASE_DRAWS draws that
   * found none (the feed has made about a million logs) it throws, to the handler that asked, rather than wait.
   */
  private newBase(): number {
    for (let draw = 0; draw < BASE_DRAWS; draw++) {
      const slot = this.environment.random(LOG_BASES);
      if (!this.basesUsed.has(slot)) {
        this.basesUsed.add(slot);
        return slot * LOG_SPAN;
      }
    }
    throw new RangeError(
      `no base is left for the log of a new user: ${String(BASE_DRAWS)} draws found only bases that are used`,
    );
  }

  /** Drops the logs that have expired, at most once a minute. */
  private sweep(now: number): void {
    if (now - this.swept < SWEEP_MS) return;
    this.swept = now;
    for (const [user, log] of this.logs) if (isExpired(log, now)) this.logs.delete(user);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// The document (design 5.4)

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStream(route: ApiRoute | ApiStreamRoute): route is ApiStreamRoute {
  return 'feed' in route;
}

function escapePointer(text: string): string {
  return text.replaceAll('~', '~0').replaceAll('/', '~1');
}

/** Where an operation is in the document the routes build: `/paths/<path>/<method>`. */
function operationPointer(path: string, method: string): string {
  return `/paths/${escapePointer(path)}/${method.toLowerCase()}`;
}

interface ObjectShape {
  readonly properties: Readonly<Record<string, unknown>>;
  readonly required: readonly string[];
}

/** The properties of a `params` or `query` shape, which names only `type`, `properties` and `required`. */
function objectShapeOf(shape: unknown, place: string): ObjectShape {
  if (!isRecord(shape) || shape['type'] !== 'object') throw new ApiDocumentInvalid(place, 'must be an object shape');
  if (!Object.keys(shape).every((key) => key === 'type' || key === 'properties' || key === 'required'))
    throw new ApiDocumentInvalid(place, 'must hold only type, properties and required');
  const properties = shape['properties'] ?? {};
  if (!isRecord(properties)) throw new ApiDocumentInvalid(`${place}/properties`, 'must be an object');
  const required = shape['required'] ?? [];
  if (
    !Array.isArray(required) ||
    !required.every((name): name is string => typeof name === 'string' && Object.hasOwn(properties, name))
  )
    throw new ApiDocumentInvalid(`${place}/required`, 'must name properties of the shape');
  return { properties, required };
}

/** The names of a path template's parameters, `{name}`, in order. */
function pathNames(path: string): readonly string[] {
  return path
    .split('/')
    .filter((segment) => segment.startsWith('{') && segment.endsWith('}'))
    .map((segment) => segment.slice(1, -1));
}

/** The `parameters` of an operation: its path's, each a string unless `params` shapes it, then its query's. */
function parametersOf(route: ApiRoute | ApiStreamRoute, method: string): readonly unknown[] {
  const place = `${operationPointer(route.path, method)}/parameters`;
  const shaped = isStream(route) || route.params === undefined ? undefined : objectShapeOf(route.params, place);
  const named = pathNames(route.path);
  // A property of `params` the path has not got is declared too, so that parseApiDocument refuses it by its place.
  const names = [...named, ...Object.keys(shaped?.properties ?? {}).filter((name) => !named.includes(name))];
  const inPath = names.map((name) => ({
    name,
    in: 'path',
    required: true,
    schema: shaped?.properties[name] ?? { type: 'string' },
  }));
  const queried = isStream(route) || route.query === undefined ? undefined : objectShapeOf(route.query, place);
  const inQuery = Object.entries(queried?.properties ?? {}).map(([name, schema]) => ({
    name,
    in: 'query',
    required: queried?.required.includes(name) === true,
    schema,
  }));
  return [...inPath, ...inQuery];
}

const JSON_MEDIA = 'application/json';
const STREAM_MEDIA = 'text/event-stream';

function responseOf(route: ApiRoute | ApiStreamRoute): unknown {
  if (isStream(route))
    return { description: 'The event stream.', content: { [STREAM_MEDIA]: { itemSchema: route.event } } };
  return {
    description: 'The answer.',
    ...(route.output === undefined ? {} : { content: { [JSON_MEDIA]: { schema: route.output } } }),
  };
}

/** One route as an operation of the document. */
function operationOf(route: ApiRoute | ApiStreamRoute, method: string): Readonly<Record<string, unknown>> {
  const parameters = parametersOf(route, method);
  const input = isStream(route) ? undefined : route.input;
  return {
    operationId: route.id,
    summary: route.summary,
    ...(parameters.length === 0 ? {} : { parameters }),
    ...(input === undefined ? {} : { requestBody: { required: true, content: { [JSON_MEDIA]: { schema: input } } } }),
    responses: { '200': responseOf(route) },
  };
}

/** The OpenAPI document the routes describe: each path an object of its methods, in the order the routes are given. */
function documentOf(props: ServeApiProps): unknown {
  const paths = new Map<string, Record<string, unknown>>();
  for (const route of props.routes) {
    const method = isStream(route) ? 'GET' : route.method;
    const item = paths.get(route.path) ?? {};
    paths.set(route.path, item);
    const word = method.toLowerCase();
    if (Object.hasOwn(item, word))
      throw new ApiDocumentInvalid(operationPointer(route.path, method), 'is declared by two routes');
    item[word] = operationOf(route, method);
  }
  return {
    openapi: '3.2.0',
    info: { title: props.title, version: props.version },
    paths: Object.fromEntries(paths),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// serveApi

export interface ServeApiProps {
  /** The document's `info.title`, at most 80 characters. */
  readonly title: string;
  /** The document's `info.version`, `major.minor.patch`: `api:check` holds a change that breaks a released one to a higher major. */
  readonly version: string;
  readonly routes: readonly (ApiRoute | ApiStreamRoute)[];
  /** Test seam: the clock, the ids and the timers. */
  readonly environment?: ApiEnvironment;
}

/** What a started API is given: the agent's context for its handlers, its log, the way to answer and the drain's list of work. */
export interface ApiHost {
  readonly context: AgentContext;
  readonly log: AgentLog;
  readonly wire: ApiWire;
  /** Registers started work, by name, that a SIGTERM waits for within its bound. */
  readonly track: (name: string, task: Promise<unknown>) => void;
}

/** Whether the daemon took a post (`posted`) or has given up on the call and refused it with 404 (`gone`). */
export type ApiPosted = 'posted' | 'gone';

/** The two POSTs a call is answered with (design 5.6): HarnessClient's. Any refusal but 404 throws. */
export interface ApiWire {
  apiAnswer(id: string, answer: ApiAnswerRequest): Promise<ApiPosted>;
  apiEvents(id: string, batch: ApiEventsRequest): Promise<ApiPosted>;
  /** The longest one post may take, in ms: the request timeout. A stop waits no longer than this, in all. */
  readonly boundMs: number;
}

/** What arrives on the agent's stream for the API. */
export type ApiInbound = ApiCallEvent | ApiCancelEvent;

/** A served API running in one agent. */
export interface ApiSession {
  /** Takes an event of the stream. Never throws, and never waits for a handler. */
  receive(event: ApiInbound): void;
  /**
   * Ends every call not yet answered: a plain call is answered `agent_stopping` and its signal aborted, a stream is
   * ended; a call that arrives afterwards is answered `agent_stopping` at once. Resolves when those posts are done.
   * Idempotent.
   */
  stop(): Promise<void>;
}

export interface ServedApi {
  /** The OpenAPI document, checked and frozen: what the reserved operation `openapi` answers, and what `openapi.json` holds. */
  readonly document: unknown;
  start(host: ApiHost): ApiSession;
}

interface Served {
  readonly operation: ApiOperation;
  readonly route: ApiRoute | ApiStreamRoute;
}

/**
 * Builds the document the routes describe and checks it as the daemon will (parseApiDocument): whatever that refuses,
 * this refuses, at construction, with `ApiDocumentInvalid` naming the place and the rule. The returned API is given to
 * `serveAgent` as `api`.
 */
export function serveApi(props: ServeApiProps): ServedApi {
  const environment = props.environment ?? NODE_ENVIRONMENT;
  const parsed = parseApiDocument(documentOf(props));
  const routes = new Map(props.routes.map((route) => [route.id, route]));
  for (const route of props.routes) {
    if (isStream(route) ? !(route.feed instanceof EventFeed) : typeof route.handle !== 'function')
      throw new TypeError(`the route ${route.id} has no ${isStream(route) ? 'feed' : 'handle function'}`);
  }
  const operations = new Map<string, Served>(
    parsed.operations.map((operation) => [
      operation.id,
      { operation, route: present(routes.get(operation.id), `the route ${operation.id}`) },
    ]),
  );
  return {
    document: parsed.raw,
    start: (host) => new Session({ document: parsed.raw, operations }, host, environment),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// The answers a failure takes (design 5.11)

interface Failure {
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
}

function failureOf(status: number, failure: Failure): ApiAnswerRequest {
  return { status, body: failure };
}

const AGENT_STOPPING: Failure = { code: 'agent_stopping', message: 'the agent is stopping', retryable: true };
const UNKNOWN_OPERATION: Failure = {
  code: 'unknown_operation',
  message: 'the agent has no such operation',
  retryable: false,
};

/** The one answer for every failure the page is told nothing of: an id to find it in the log by, and no detail. */
function unexpected(failure: string): ApiAnswerRequest {
  return failureOf(500, {
    code: 'api_failed',
    message: `the call failed unexpectedly; its id is ${failure}`,
    retryable: false,
  });
}

type CutWhy = 'cancel' | 'deadline' | 'stop';

/** How a call that is cut ends: the signal's reason, the answer if there is one, and how loudly it is logged. */
const CUTS: Readonly<
  Record<
    CutWhy,
    {
      readonly reason: () => DOMException;
      /** What the call is answered; none for a call the daemon cancelled, which has given it up (R29). */
      readonly answer: ApiAnswerRequest | undefined;
      readonly level: 'info' | 'warn';
    }
  >
> = {
  cancel: {
    reason: () => new DOMException('The call was cancelled.', 'AbortError'),
    answer: undefined,
    level: 'info',
  },
  deadline: {
    reason: () => new DOMException('The call did not finish in time.', 'TimeoutError'),
    answer: failureOf(504, { code: 'timeout', message: 'the call did not finish in time', retryable: true }),
    level: 'warn',
  },
  stop: {
    reason: () => new DOMException('The agent is stopping.', 'AbortError'),
    answer: failureOf(503, AGENT_STOPPING),
    level: 'warn',
  },
};

// ---------------------------------------------------------------------------------------------------------------------
// Checking a call and its answer

/**
 * Why the daemon's event is not one an agent can serve, or undefined. The event is data from the daemon, checked as
 * any data from outside is.
 */
function callProblem(fields: Readonly<Record<string, unknown>>): string | undefined {
  const isText = (value: unknown): boolean =>
    isRecord(value) && Object.values(value).every((each) => typeof each === 'string');
  if (typeof fields['user'] !== 'string' || fields['user'] === '') return 'user is not a name';
  if (!isText(fields['params'])) return 'params is not text by name';
  if (!isText(fields['query'])) return 'query is not text by name';
  const deadline = fields['deadlineMs'];
  if (typeof deadline !== 'number' || !Number.isFinite(deadline) || deadline <= 0)
    return 'deadlineMs is not a number above zero';
  if (fields['after'] !== undefined && typeof fields['after'] !== 'string') return 'after is not text';
  return undefined;
}

/** Why a call's parameters, query and body do not fit what the operation declares, or undefined. */
function inputProblem(operation: ApiOperation, event: ApiCallEvent): string | undefined {
  const wire = parametersProblem(operation, event.params, event.query);
  if (wire !== undefined) return wire;
  if (operation.input === undefined) return event.body === undefined ? undefined : '/: this operation takes no body';
  return problemOf(operation.input, event.body);
}

/** Why an answer is not what the operation's document says, or undefined. */
function answerProblem(operation: ApiOperation, answer: unknown): string | undefined {
  if (!isRecord(answer)) return 'the handler returned no answer';
  if (answer['status'] !== 200)
    return `the status is ${String(answer['status'])}; an answer's status is 200, and a failure is thrown as an ApiError`;
  if (operation.output === undefined)
    return answer['body'] === undefined ? undefined : 'this operation answers with no body';
  const problem = problemOf(operation.output, answer['body']);
  if (problem !== undefined) return problem;
  const bytes = Buffer.byteLength(JSON.stringify(answer['body']));
  return bytes > API_ANSWER_MAX_BYTES
    ? `the answer holds ${String(bytes)} bytes, more than the ${String(API_ANSWER_MAX_BYTES)} an answer may hold`
    : undefined;
}

/**
 * A problem as the log shows it: a place and a rule, and not the name of a field the data had and the shape had not,
 * which could be anything the data held.
 */
function loggable(problem: string): string {
  return problem.replace(/\/[^/]*: unknown field$/u, '/*: unknown field');
}

const MAX_FRAMES = 8;

/** A call's id goes into a URL path: 1 to 64 letters, digits, `_` and `-`, so that `.`, `..` and `/` never leave their place. */
const CALL_ID = /^[A-Za-z0-9_-]{1,64}$/u;

/** The stack frames of a thrown value, the only part of an Error that holds no request data. */
function framesOf(thrown: unknown): string[] {
  if (!(thrown instanceof Error) || thrown.stack === undefined) return [];
  return thrown.stack
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('at '))
    .slice(0, MAX_FRAMES);
}

// ---------------------------------------------------------------------------------------------------------------------
// The calls of one agent

interface Call {
  readonly id: string;
  readonly operation: ApiOperation;
  readonly controller: AbortController;
  /** The answer is posted or on its way (a plain call), or the stream is over. */
  done: boolean;
  /** The daemon gave the call up with `api_cancel`: nothing more is posted for its id (R29). */
  cancelled: boolean;
  cancelTimer: (() => void) | undefined;
  /** Resolves when everything the call owes the daemon has been posted. */
  readonly settled: Promise<void>;
  readonly settle: () => void;
}

/**
 * The lines a stream has to send, and the wait for them. It holds two batches and no more (`room`): what a slow daemon
 * has not taken stays in the feed, whose bound (256 events, 1 MB a user: R26) then tells the reader it fell behind.
 */
class Outbox {
  private waiting: { readonly line: ApiEventLine; readonly bytes: number }[] = [];
  private held = 0;
  private woken: (() => void) | undefined;
  private roomed: (() => void) | undefined;
  private closed = false;

  push(line: ApiEventLine): void {
    const bytes = Buffer.byteLength(JSON.stringify(line));
    this.waiting.push({ line, bytes });
    this.held += bytes;
    this.woken?.();
  }

  /** Resolves when the outbox holds less than two batches, in lines and in bytes, or is closed. */
  async room(): Promise<void> {
    while (!this.closed && (this.waiting.length >= HOLD_EVENTS || this.held >= HOLD_BYTES))
      await new Promise<void>((resolve) => {
        this.roomed = resolve;
      });
    this.roomed = undefined;
  }

  close(): void {
    this.closed = true;
    this.woken?.();
    this.roomed?.();
  }

  /** The next batch, at most {@link BATCH_EVENTS} lines and {@link BATCH_BYTES} bytes, waiting for one; empty only once closed. */
  async next(): Promise<ApiEventLine[]> {
    while (this.waiting.length === 0 && !this.closed)
      await new Promise<void>((resolve) => {
        this.woken = resolve;
      });
    this.woken = undefined;
    let count = 0;
    let bytes = 0;
    for (const each of this.waiting) {
      if (count === BATCH_EVENTS || (count > 0 && bytes + each.bytes > BATCH_BYTES)) break;
      count += 1;
      bytes += each.bytes;
    }
    const taken = this.waiting.splice(0, count);
    this.held -= taken.reduce((sum, each) => sum + each.bytes, 0);
    this.roomed?.();
    return taken.map((each) => each.line);
  }
}

/** A batch of a stream holds at most this many events, and this many bytes of them (three of the largest event). */
const BATCH_EVENTS = 64;
const BATCH_BYTES = 49_152;
/** An outbox holds two batches, in lines and in bytes, before the stream stops reading the feed. */
const HOLD_EVENTS = 2 * BATCH_EVENTS;
const HOLD_BYTES = 2 * BATCH_BYTES;

class Session implements ApiSession {
  private readonly served: { readonly document: unknown; readonly operations: ReadonlyMap<string, Served> };
  private readonly host: ApiHost;
  private readonly environment: ApiEnvironment;
  private readonly calls = new Map<string, Call>();
  /** Every post on its way, so that `stop` waits for them. */
  private readonly posts = new Set<Promise<unknown>>();
  private stopped = false;
  private stopping: Promise<void> | undefined;

  constructor(
    served: { readonly document: unknown; readonly operations: ReadonlyMap<string, Served> },
    host: ApiHost,
    environment: ApiEnvironment,
  ) {
    this.served = served;
    this.host = host;
    this.environment = environment;
  }

  receive(event: ApiInbound): void {
    if (event.type === 'api_cancel') this.cancel(event.id);
    else this.begin(event);
  }

  stop(): Promise<void> {
    this.stopping ??= this.halt();
    return this.stopping;
  }

  /**
   * Ends every call, and waits for the posts that tell the daemon, for at most one request timeout (`wire.boundMs`) in
   * all: they run at once, but a stream in the middle of a batch posts its end after it, so a daemon that never answers
   * would otherwise be waited for twice. What is still waiting at the bound is logged, and the stop returns.
   */
  private async halt(): Promise<void> {
    this.stopped = true;
    const settled = [...this.calls.values()].map((call) => {
      this.cut(call, 'stop');
      return call.settled;
    });
    let cancelBound: () => void = () => undefined;
    const late = new Promise<'late'>((resolve) => {
      cancelBound = this.environment.timer(this.host.wire.boundMs, () => {
        resolve('late');
      });
    });
    const outcome = await Promise.race([Promise.all([...settled, ...this.posts]).then(() => 'done' as const), late]);
    cancelBound();
    if (outcome === 'late')
      this.host.log.error('api.stop_incomplete', {
        streams: this.calls.size,
        posts: this.posts.size,
        error: new Error('the daemon did not answer the last posts of the API within one request timeout'),
      });
  }

  private cancel(id: string): void {
    const call = this.calls.get(id);
    if (call !== undefined) this.cut(call, 'cancel');
  }

  /**
   * Ends a call that is still going: aborts its signal and, unless the daemon cancelled it (R29), answers it; a stream
   * is left to its reader, which ends it.
   */
  private cut(call: Call, why: CutWhy): void {
    if (call.done) return;
    if (call.controller.signal.aborted) {
      // A stream the stop has ended is left to its reader, which posts its end after the batch in hand. A cancel that
      // comes in the meantime is the daemon giving the stream up, and nothing more is posted for its id (R29).
      if (why === 'cancel') call.cancelled = true;
      return;
    }
    const cut = CUTS[why];
    call.cancelled = why === 'cancel';
    call.controller.abort(cut.reason());
    this.host.log[cut.level]('api.call_cut', { call: call.id, operation: call.operation.id, why });
    if (call.operation.stream) return;
    if (cut.answer === undefined) this.drop(call);
    else this.finish(call, cut.answer);
  }

  /** Ends a plain call the daemon gave up (R29): nothing is posted for its id, and what the handler returns later is ignored. */
  private drop(call: Call): void {
    call.done = true;
    call.cancelTimer?.();
    this.calls.delete(call.id);
    call.settle();
  }

  private begin(event: ApiCallEvent): void {
    const fields: Readonly<Record<string, unknown>> = { ...event };
    const id = fields['id'];
    if (typeof id !== 'string' || !CALL_ID.test(id)) {
      // Not the id itself: it is the daemon's to explain, and it may be anything.
      this.host.log.error('api.call_malformed', {
        error: new Error('the daemon sent a call whose id is not 1 to 64 letters, digits, _ and -'),
      });
      return;
    }
    if (this.stopped) {
      void this.send(id, undefined, 'answer', failureOf(503, AGENT_STOPPING));
      return;
    }
    if (this.calls.has(id)) {
      this.host.log.error('api.call_duplicate', {
        call: id,
        error: new Error('the daemon sent a call with the id of one in flight'),
      });
      return;
    }
    const operation = fields['operation'];
    if (operation === 'openapi') {
      void this.send(id, 'openapi', 'answer', { status: 200, body: this.served.document });
      return;
    }
    const served = typeof operation === 'string' ? this.served.operations.get(operation) : undefined;
    if (served === undefined) {
      this.refuse(id, undefined, 404, UNKNOWN_OPERATION);
      return;
    }
    const malformed = callProblem(fields);
    if (malformed !== undefined) {
      const failure = this.environment.id();
      this.host.log.error('api.call_malformed', {
        call: id,
        operation: served.operation.id,
        failure,
        error: new Error(`the daemon's call is malformed: ${malformed}`),
      });
      void this.send(id, served.operation.id, 'answer', unexpected(failure));
      return;
    }
    const problem = inputProblem(served.operation, event);
    if (problem !== undefined) {
      this.refuse(id, served.operation.id, 400, { code: 'bad_request', message: problem, retryable: false });
      return;
    }
    this.start(this.register(id, served.operation), served.route, event);
  }

  private register(id: string, operation: ApiOperation): Call {
    let settle!: () => void;
    const settled = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const call: Call = {
      id,
      operation,
      controller: new AbortController(),
      done: false,
      cancelled: false,
      cancelTimer: undefined,
      settled,
      settle,
    };
    this.calls.set(id, call);
    return call;
  }

  private start(call: Call, route: ApiRoute | ApiStreamRoute, event: ApiCallEvent): void {
    if (isStream(route)) {
      void this.pump(call, route.feed.from(event.user, event.after, call.controller.signal));
      return;
    }
    const request: ApiRequest = Object.freeze({
      user: event.user,
      params: Object.freeze({ ...event.params }),
      query: Object.freeze({ ...event.query }),
      body: event.body,
      signal: call.controller.signal,
    });
    call.cancelTimer = this.environment.timer(Math.min(event.deadlineMs, API_CALL_MAX_MS), () => {
      this.cut(call, 'deadline');
    });
    this.host.track(`api ${call.operation.id}`, call.settled);
    void this.execute(call, route, request);
  }

  private async execute(call: Call, route: ApiRoute, request: ApiRequest): Promise<void> {
    try {
      this.answered(call, await route.handle(request, this.host.context));
    } catch (error) {
      this.threw(call, error);
    }
  }

  /** A handler returned. Its answer is checked before it leaves (design 5.4). */
  private answered(call: Call, answer: ApiAnswer): void {
    if (call.done) return;
    const problem = answerProblem(call.operation, answer);
    if (problem === undefined) {
      this.finish(call, { status: 200, body: answer.body });
      return;
    }
    const failure = this.environment.id();
    this.host.log.error('api.answer_invalid', {
      call: call.id,
      operation: call.operation.id,
      failure,
      problem: loggable(problem),
      error: new Error('the answer is not what its document says'),
    });
    this.finish(call, unexpected(failure));
  }

  /** A handler threw: an ApiError is the answer it chose; anything else is `api_failed`, an id and no detail. */
  private threw(call: Call, error: unknown): void {
    const operation = call.operation.id;
    if (call.done) {
      // The call has been answered (cancelled, past its deadline, stopped): the abort the handler propagates is the
      // end of it, and any other failure is the handler's, said once.
      if (error !== call.controller.signal.reason)
        this.host.log.warn('api.late_failure', {
          call: call.id,
          operation,
          thrown: error instanceof Error ? error.name : typeof error,
        });
      return;
    }
    if (error instanceof ApiError) {
      this.host.log.info('api.call_refused', { call: call.id, operation, code: error.code, status: error.status });
      this.finish(
        call,
        failureOf(error.status, { code: error.code, message: error.message, retryable: error.retryable }),
      );
      return;
    }
    const failure = this.environment.id();
    this.host.log.error('api.call_failed', {
      call: call.id,
      operation,
      failure,
      thrown: error instanceof Error ? error.name : typeof error,
      frames: framesOf(error),
      error: new Error('a handler threw; its message is not logged'),
    });
    this.finish(call, unexpected(failure));
  }

  /** Answers a call refused before its handler: a refusal of the daemon's own, or the page's input. */
  private refuse(id: string, operation: string | undefined, status: number, failure: Failure): void {
    this.host.log.info('api.call_refused', {
      call: id,
      ...(operation === undefined ? {} : { operation }),
      code: failure.code,
      status,
    });
    void this.send(id, operation, 'answer', failureOf(status, failure));
  }

  /**
   * Ends a plain call with its one answer. Each caller has seen the call is not done: `cut` and `answered` and `threw`
   * return first for a call that is, and no two run between a check and this.
   */
  private finish(call: Call, answer: ApiAnswerRequest): void {
    call.done = true;
    call.cancelTimer?.();
    this.calls.delete(call.id);
    void this.send(call.id, call.operation.id, 'answer', answer).then(call.settle);
  }

  /** POSTs one answer or batch; a `gone` is the daemon having given up, said at info, and nothing is retried. */
  private send(
    id: string,
    operation: string | undefined,
    post: 'answer',
    answer: ApiAnswerRequest,
  ): Promise<ApiPosted | 'failed'>;
  private send(
    id: string,
    operation: string | undefined,
    post: 'events',
    answer: ApiEventsRequest,
  ): Promise<ApiPosted | 'failed'>;
  private send(
    id: string,
    operation: string | undefined,
    post: 'answer' | 'events',
    body: ApiAnswerRequest | ApiEventsRequest,
  ): Promise<ApiPosted | 'failed'> {
    const posting = this.post(id, operation, post, body);
    this.posts.add(posting);
    void posting.then(() => this.posts.delete(posting));
    return posting;
  }

  private async post(
    id: string,
    operation: string | undefined,
    post: 'answer' | 'events',
    body: ApiAnswerRequest | ApiEventsRequest,
  ): Promise<ApiPosted | 'failed'> {
    const where = { call: id, operation, post };
    try {
      const posted =
        post === 'answer'
          ? await this.host.wire.apiAnswer(id, body as ApiAnswerRequest)
          : await this.host.wire.apiEvents(id, body as ApiEventsRequest);
      if (posted === 'gone') this.host.log.info('api.answer_gone', where);
      return posted;
    } catch (error) {
      this.host.log.error('api.answer_failed', { call: id, operation, post, error });
      return 'failed';
    }
  }

  /** A stream: its lines go to the daemon in batches until the call is cut, the daemon is gone or the feed ends. */
  private async pump(call: Call, lines: AsyncIterable<ApiEventLine>): Promise<void> {
    const outbox = new Outbox();
    // The collector is let go as soon as the call is cut, not when the post in hand returns: it may be parked for room.
    const release = (): void => {
      outbox.close();
    };
    call.controller.signal.addEventListener('abort', release, { once: true });
    void this.collect(call, lines, outbox);
    let ended: ApiPosted | 'failed' = 'posted';
    try {
      for (;;) {
        const batch = await outbox.next();
        if (batch.length === 0 || call.controller.signal.aborted) break;
        ended = await this.send(call.id, call.operation.id, 'events', { events: batch });
        if (ended !== 'posted') break;
      }
      // The reader is let go whatever ended the stream, and the daemon told, unless it has said it is gone or has
      // cancelled the call (R29: nothing more is posted for its id).
      call.controller.abort(CUTS.stop.reason());
      if (ended !== 'gone' && !call.cancelled)
        await this.send(call.id, call.operation.id, 'events', { events: [], end: true });
    } finally {
      call.controller.signal.removeEventListener('abort', release);
      outbox.close();
      call.done = true;
      this.calls.delete(call.id);
      call.settle();
    }
  }

  /** Reads the feed into the outbox, holding each event to the route's event shape (R22: the SDK checks output). */
  private async collect(call: Call, lines: AsyncIterable<ApiEventLine>, outbox: Outbox): Promise<void> {
    try {
      for await (const line of lines) {
        const problem =
          'event' in line
            ? problemOf(present(call.operation.event, 'the stream route`s event'), line.event)
            : undefined;
        if (problem === undefined) {
          outbox.push(line);
          // Read no further while two batches wait: the feed holds the rest, and says `reset` when it overruns (R26).
          await outbox.room();
        } else
          this.host.log.error('api.event_invalid', {
            call: call.id,
            operation: call.operation.id,
            problem: loggable(problem),
            error: new Error('an event is not what its document says'),
          });
      }
    } catch (error) {
      this.host.log.error('api.stream_failed', { call: call.id, operation: call.operation.id, error });
    } finally {
      outbox.close();
    }
  }
}
