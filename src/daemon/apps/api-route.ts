// The two routes of an application's API (docs/plans/chat.md, step 7; design 5.6, 5.9, 5.11; R2, R17, R18, R29 to R32),
// and the join between an agent's stream and the registry of its calls (api-calls.ts):
//
// - `/v1/apps/<slug>/api/<path>`, the page's call: checked in the order that tells each caller only what it may know —
//   the caller and its slug (the server's own check, before this file), the request's size (before its body is held in
//   memory), the running team and its document, the operation, the parameters and the body, the limits, then the agent —
//   and answered with the agent's own status and body, or with design 5.11's `{ code, message, retryable }`;
// - `POST /agent/v1/api/<id>`, the agent's answer to a call it was sent: only the agent the id was given to, once;
// - for an operation that is a stream (step 8; R36), the page is answered 200 `text/event-stream` as soon as the agent
//   is sent the call, in the harness's one SSE format with its heartbeat: a frame for each event, one for a `reset`, and
//   one last `end`, with design 5.11's failure when it did not end well. Everything checked before that is an ordinary
//   answer. The agent posts the stream's events to `POST /agent/v1/api/<id>/events` (the same hold on the id), read to
//   65,536 bytes, and what is wrong with a batch ends the stream (api-streams.ts). A stream has no time limit: no timer of
//   15,000 ms, and the socket's own timeout is taken off; only its heartbeat is timed, and the page's hang-up and its
//   key's end end it. One line is logged when it opens and one when it ends, and never an event, a position or a user.
//
// Nothing the agent sends becomes a response header: an answer is a status and a JSON body, and the only headers this
// file writes are its own — `content-type` and `content-length`, `asha-failure: 1` on every failure the daemon answers
// itself (and on no answer of the agent's: chat R40, step 9), `retry-after` for `busy`, `www-authenticate` for a 401 and
// `connection: close` after a body it would not read. One line is logged for every call that reaches the route — the
// application, the operation, the status, the time and the sizes — and never a path value, a query value, a body, a key
// or a user.
//
// The page's hang-up and its key's end are listened for from the route's first line, and they end the read of a body
// too, so nothing is sent to the agent for a call whose page or key is gone before its body is in; a body that has not
// arrived within 15,000 ms of the request's start is answered `timeout`, a deadline of its own beside the call's.

import type { IncomingMessage, ServerResponse } from 'node:http';

import { matchOperation, parametersProblem, problemOf, type ApiOperation } from '../../shared/api-document.js';
import { present } from '../../shared/assert-present.js';
import { APP_SLUG_PATTERN } from '../../shared/modules.js';
import { API_ANSWER_MAX_BYTES, API_CALL_MAX_MS, type ApiEventLine } from '../../shared/protocol.js';
import { SSE_CONTENT_TYPE, SSE_HEARTBEAT, sseEvent } from '../../shared/sse.js';
import { cleaner, type Clean } from '../cloud/channel-content.js';
import type { Logger } from '../log.js';
import { redactValue } from '../modules/redact.js';
import {
  isApiFailure,
  statusOfFailure,
  type ApiAnswer,
  type ApiCalls,
  type ApiEvent,
  type ApiFailure,
} from './api-calls.js';
import { EVENTS_POST_MAX_BYTES, SLOW_PAGE, isPosition, type ApiStreams } from './api-streams.js';
import type { AppsServer } from './index.js';
import type { Caller } from './key-routes.js';
import type { KeyView } from './key-view.js';
import { appOfChannel, memberOf } from './run.js';
import { accessRefusal, sessionFailure, sessionKeyOf, type WebAccess } from './session-rules.js';
import type { SessionWrites } from './session-writes.js';

/** The most bytes a page's request body may hold (design 5.9): read no further, and never held past it. */
const REQUEST_MAX_BYTES = 32_768;

/**
 * The most bytes the agent's POST of an answer is read to: the answer's own body at most {@link API_ANSWER_MAX_BYTES}, and
 * its envelope, `{"status":599,"body":}`, a few bytes more. A body past it is refused, as too large an answer.
 */
const ENVELOPE_BYTES = 64;
const ANSWER_POST_MAX_BYTES = API_ANSWER_MAX_BYTES + ENVELOPE_BYTES;

/** A call id as the agent SDK takes one: 1 to 64 letters, digits, `_` and `-` (https://regex101.com/?regex=%5E%5BA-Za-z0-9_-%5D%7B1%2C64%7D%24&testString=7c1d0e9a). */
const CALL_ID = /^[A-Za-z0-9_-]{1,64}$/;

const MS_PER_SECOND = 1_000;

/** The time a request's body has to arrive, from the start of the request: a deadline apart from the call's own. */
const BODY_MAX_MS = API_CALL_MAX_MS;

/**
 * R39: the time the connection of a stream's page has, after the stream's last frame, to take what is left of what was
 * written to it. Then it is destroyed: what a page that stopped reading holds does not outlive the stream by more.
 */
const STREAM_DRAIN_MS = 5_000;

/** What a call needs of the daemon: the applications, the keys' end, the registry, and the log. */
export interface ApiRouteProps {
  readonly apps: Pick<AppsServer, 'get'>;
  /** The keys' one view (key-view.ts): a call or stream under a key, local or a website session's, ends with it. */
  readonly appKeys: Pick<KeyView, 'onEnd'>;
  /**
   * What nothing given to a session key may hold (chat part 2, T7; R122): an answer's body, a stream's event and a
   * failure's words are taken through them. A local key's are passed as they are.
   */
  readonly secrets: () => readonly string[];
  readonly apiCalls: Pick<ApiCalls, 'serving' | 'documentDecided' | 'request' | 'now' | 'timer'>;
  /** The streams (step 8): a stream operation is opened here, and its heartbeat is timed on the registry's own timers. */
  readonly apiStreams: Pick<ApiStreams, 'open'>;
  /** How often an open stream is sent its heartbeat, in milliseconds. */
  readonly heartbeatMs: number;
  /**
   * The website's access now (session-rules.ts): a website session's key that ends while it is `off` was ended by the
   * switch, and its call or stream is told `switch_off`, as the relay's are (chat part 2, T11; R183, R195).
   */
  readonly webAccess: () => WebAccess;
  /**
   * The writes in flight under a website session's key (session-writes.ts): each call or stream that is not a GET is held
   * there while it runs, so the website's input or switch going ends it at once, told it may have run (R237).
   */
  readonly sessionWrites: Pick<SessionWrites, 'hold'>;
  readonly logger: Logger;
}

/** What the page's request names, as the server read it. */
export interface ApiRequest {
  /** The application's slug, as its path names it. */
  readonly slug: string;
  /** The path under `/v1/apps/<slug>/api`, still percent-encoded and without its query: `/counters/c1`. */
  readonly rest: string;
  readonly search: URLSearchParams;
  readonly caller: Caller;
  /** The user the server checked the caller may act as: undefined only for an application that has no API. */
  readonly user: string | undefined;
}

/** One answer: its status, its JSON body unless it has none, and the headers this file chose. */
interface Reply {
  readonly status: number;
  readonly body?: unknown;
  readonly headers?: Readonly<Record<string, string>>;
}

/** What the log line needs of a call that is not over: the operation it reached, and the bytes of the request it read. */
interface Seen {
  operation: string | null;
  requestBytes: number;
}

/** The marks an abort of a call carries: nothing is sent for the first, the second is the page's 401, the third its 504. */
const HUNG_UP: ApiFailure = { code: 'hung_up', message: 'the page hung up', retryable: false };
const KEY_ENDED: ApiFailure = { code: 'unauthenticated', message: 'the key ended', retryable: false };
/** The mark of a website session's key ended by the website's switch: its page is told `switch_off` (T11). */
const SWITCHED_OFF: ApiFailure = present(accessRefusal('off', 'GET'), "the failure of the website's access off");
const BODY_TIMEOUT: ApiFailure = {
  code: 'timeout',
  message: `the request body did not arrive within ${String(BODY_MAX_MS)} ms`,
  retryable: true,
};

/** What the log line says of a call nobody was left to answer, as the servers that name it call it: client closed request. */
const HUNG_UP_STATUS = 499;

/** The status below which a call's line is `info`: from here on, a failure the daemon or the agent had. */
const SERVER_ERROR = 500;

const unknownApp = (slug: string): ApiFailure => ({
  code: 'unknown_app',
  message: `no application ${slug}`,
  retryable: false,
});
const noApi = (slug: string): ApiFailure => ({
  code: 'no_api',
  message: `the application ${slug} serves no API`,
  retryable: false,
});
const UNKNOWN_OPERATION: ApiFailure = {
  code: 'unknown_operation',
  message: 'no operation of this application answers this request',
  retryable: false,
};
const TOO_LARGE_REQUEST: ApiFailure = {
  code: 'too_large',
  message: `a request holds at most ${String(REQUEST_MAX_BYTES)} bytes`,
  retryable: false,
};
const badRequest = (message: string): ApiFailure => ({ code: 'bad_request', message, retryable: false });

/** The status that asks for a credential, and the challenge a 401 answers with (the guard's own, R17). */
const UNAUTHENTICATED = 401;

/**
 * The header that says an answer on the API path is the daemon's own failure (chat R40, since step 9): `asha-failure: 1`.
 * It is on every answer {@link failureReply} makes and on no answer of a container, which can set no header, so a page
 * tells a 401 of the daemon's (its key ended) from a 401 or 403 that is the application's own to read.
 */
const FAILURE_HEADER = 'asha-failure';

/**
 * The 5.11 form of a failure and its status: marked as the daemon's own ({@link FAILURE_HEADER}), with `retry-after`, in
 * whole seconds, where the failure knows a delay, and with the challenge a 401 carries, whichever way the call came to it
 * (the guard's refusal, or its key ending meanwhile).
 */
function failureReply(failure: ApiFailure, status = statusOfFailure(failure)): Reply {
  const headers = {
    [FAILURE_HEADER]: '1',
    ...(failure.retryAfterMs === undefined
      ? {}
      : { 'retry-after': String(Math.ceil(failure.retryAfterMs / MS_PER_SECOND)) }),
    ...(status === UNAUTHENTICATED ? { 'www-authenticate': 'Bearer' } : {}),
  };
  return { status, body: failure, headers };
}

/** Writes `reply`: its status, `content-type` and `content-length`, its own headers, and its body. Returns the bytes written. */
function send(res: ServerResponse, reply: Reply): number {
  const text = reply.body === undefined ? '' : JSON.stringify(reply.body);
  const bytes = Buffer.byteLength(text);
  res.writeHead(reply.status, {
    ...(reply.body === undefined ? {} : { 'content-type': 'application/json' }),
    'content-length': String(bytes),
    ...reply.headers,
  });
  res.end(text);
  return bytes;
}

/**
 * Answers `failure` in design 5.11's form: at its own status unless `status` says another, with the `headers` given
 * beside those the failure itself needs. What every answer of the API path that is not the agent's is sent with, the
 * guard's refusals and the server's last line among them (R17).
 */
export function sendFailure(
  res: ServerResponse,
  failure: ApiFailure,
  options: { readonly status?: number; readonly headers?: Readonly<Record<string, string>> } = {},
): void {
  const reply = failureReply(failure, options.status);
  send(res, { ...reply, headers: { ...reply.headers, ...options.headers } });
}

/** `reply` with the connection closed after it: the rest of a body that was refused is not read. */
function closing(reply: Reply): Reply {
  return { ...reply, headers: { ...reply.headers, connection: 'close' } };
}

/** The request's declared size, or undefined for a request that declares none (a chunked one). */
function declaredBytes(req: IncomingMessage): number | undefined {
  const declared = req.headers['content-length'];
  return declared === undefined ? undefined : Number(declared);
}

/** What reading a body comes to: its bytes, `over` the most it may hold, or `aborted` before its end. */
type Read = Buffer | 'over' | 'aborted';

/**
 * The request's body, read no further than `max` and never held past it: `over` once it is longer (what arrives after
 * that is dropped, and the answer closes the connection), `aborted` when the client went away first or `signal`, if one is
 * given, aborted.
 */
function readBody(req: IncomingMessage, max: number, signal?: AbortSignal): Promise<Read> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    function finish(result: Read): void {
      if (done) return;
      done = true;
      chunks.length = 0;
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    }
    function onAbort(): void {
      finish('aborted');
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted === true) finish('aborted');
    req.on('data', (chunk: Buffer) => {
      size += chunk.byteLength;
      if (done) return;
      if (size > max) finish('over');
      else chunks.push(chunk);
    });
    req.on('end', () => {
      finish(Buffer.concat(chunks));
    });
    req.on('close', () => {
      finish('aborted');
    });
    req.on('error', () => {
      finish('aborted');
    });
  });
}

const UTF8 = new TextDecoder('utf-8', { fatal: true });

/** The text of `bytes`, or undefined when they are not UTF-8: a body is JSON, and so UTF-8. */
function textOf(bytes: Buffer): string | undefined {
  try {
    return UTF8.decode(bytes);
  } catch (error) {
    if (error instanceof TypeError) return undefined;
    throw error;
  }
}

/** The query as text by name, or undefined for a name given twice: which of two values a call means is no one's to guess. */
function queryOf(search: URLSearchParams): Readonly<Record<string, string>> | undefined {
  const names = [...search.keys()];
  if (new Set(names).size !== names.length) return undefined;
  return Object.fromEntries(search.entries());
}

/**
 * What the request's body is: nothing for an operation that takes none and is sent none, JSON for one that takes it, or
 * the failure that says why it is no body, naming the place and never a value.
 */
function bodyOf(bytes: Buffer, takesBody: boolean): { readonly value: unknown } | ApiFailure {
  if (!takesBody) return bytes.byteLength === 0 ? { value: undefined } : badRequest('/: this operation takes no body');
  if (bytes.byteLength === 0) return badRequest('/: a body is required');
  const text = textOf(bytes);
  if (text === undefined) return badRequest('/: the body is not UTF-8');
  try {
    return { value: JSON.parse(text) as unknown };
  } catch (error) {
    if (error instanceof SyntaxError) return badRequest('/: the body is not JSON');
    throw error;
  }
}

/**
 * The page's place in the registry's counts: a website session's for its application, whichever of its keys calls
 * (the relay's and the page's count against the same 8, S3), its key's own for a local key, or the main key's or the
 * relay's user's.
 */
function pageOf(caller: Caller, user: string, slug: string): string {
  if (caller.kind === 'app')
    return caller.key.session === undefined ? caller.key.id : `session:${caller.key.session.sid}:${slug}`;
  return caller.kind === 'relay' ? `relay:${user}` : caller.kind;
}

/** The call as the agent is sent it, the registry's own to send. */
interface Prepared {
  readonly page: string;
  readonly slug: string;
  readonly token: string;
  readonly operation: ApiOperation;
  readonly params: Readonly<Record<string, string>>;
  readonly query: Readonly<Record<string, string>>;
  readonly user: string;
  readonly body: unknown;
}

/**
 * Why a call or stream under `caller`'s key ends at the key's end: `switch_off` for a website session's key while the
 * website's access is off, since the switch ended it (the daemon ends every session key at the off, before anything
 * else reads the access), else that the key ended.
 */
function keyEnd(props: ApiRouteProps, caller: Caller): ApiFailure {
  return sessionKeyOf(caller) !== undefined && props.webAccess() === 'off' ? SWITCHED_OFF : KEY_ENDED;
}

/** What `signal`'s abort has to say for a call that has not been sent: nothing for a hang-up, else its failure, the body unread. */
function abortedReply(signal: AbortSignal): Reply | undefined {
  const reason = signal.reason as ApiFailure;
  return reason === HUNG_UP ? undefined : closing(failureReply(reason));
}

/** The call sent to the agent, ended by `signal` (the page's hang-up or its key's end) when it aborts. */
async function callAgent(props: ApiRouteProps, call: Prepared, signal: AbortSignal): Promise<Reply | undefined> {
  const result = await props.apiCalls.request(
    {
      page: call.page,
      slug: call.slug,
      token: call.token,
      operation: call.operation,
      user: call.user,
      params: call.params,
      query: call.query,
      ...(call.body === undefined ? {} : { body: call.body }),
    },
    signal,
  );
  if (result === HUNG_UP) return undefined;
  if (isApiFailure(result)) return failureReply(result);
  return { status: result.status, ...(result.body === undefined ? {} : { body: result.body }) };
}

/**
 * The body of the request, read within {@link BODY_MAX_MS} of the request's start: the bytes, `over` when it is longer
 * than `max`, or what `life` aborted with — its page's hang-up, its key's end, or the deadline, which aborts it.
 */
async function readWithin(props: ApiRouteProps, req: IncomingMessage, life: AbortController): Promise<Read> {
  const stopTimer = props.apiCalls.timer(BODY_MAX_MS, () => {
    life.abort(BODY_TIMEOUT);
  });
  try {
    return await readBody(req, REQUEST_MAX_BYTES, life.signal);
  } finally {
    stopTimer();
  }
}

/** What the request's own line and query settle, before its body is read: the operation, the parameters, and the agent. */
interface Matched {
  readonly operation: ApiOperation;
  readonly params: Readonly<Record<string, string>>;
  readonly query: Readonly<Record<string, string>>;
  readonly token: string;
  readonly user: string;
}

/**
 * The first checks of a call, in the order that tells each caller only what it may know, none of which reads the body:
 * the application, its API, the size the request declares, the running team and its document, the document itself, the
 * operation and the query. What the request is, or the answer that ends it, or nothing for a page that hung up.
 *
 * R163: an agent's document that is still being asked for (it joined and has not described its API yet) is not an answer
 * to give a page that asks now: the order of its two first posts is the agent's, and a team that reads as up may have no
 * document for a moment. The call waits for the document to be decided, once, bounded by the ask's own 15 s, and `serving`
 * is asked again; a call that is not to be tried again (a team that is not running, a document that was refused) is
 * answered at once, as it was. Calls and streams pass here alike.
 */
async function matchedCall(
  props: ApiRouteProps,
  req: IncomingMessage,
  input: ApiRequest,
  seen: Seen,
  signal: AbortSignal,
): Promise<Matched | Reply | undefined> {
  const { slug, rest } = input;
  const application = props.apps.get(slug);
  if (application === undefined) return failureReply(unknownApp(slug));
  if (application.application.api === undefined) return failureReply(noApi(slug));
  const user = present(input.user, 'the user of a call on an application with an API');
  // The request's size, before any of its body is held: a client that says it is over is refused unread.
  const declared = declaredBytes(req);
  if (declared !== undefined && declared > REQUEST_MAX_BYTES) return closing(failureReply(TOO_LARGE_REQUEST));
  let serving = props.apiCalls.serving(slug);
  if (isApiFailure(serving) && serving.retryable) {
    const full = await props.apiCalls.documentDecided(slug, signal, pageOf(input.caller, user, slug));
    if (full !== undefined) return failureReply(full);
    // The page hung up or its key ended while it waited: nothing is sent, and a page that is there is told why.
    if (signal.aborted) return abortedReply(signal);
    serving = props.apiCalls.serving(slug);
  }
  if (isApiFailure(serving)) return failureReply(serving);
  const method = present(req.method, 'the request method');
  // The daemon's own path, which no operation can shadow: the document as it was checked, never the agent's bytes (R32).
  // No operation of a document that was accepted can match it either (R34), so a path that only decodes to it is none.
  if (method === 'GET' && rest === '/openapi.json') {
    seen.operation = 'openapi';
    return { status: 200, body: serving.document.raw };
  }
  const matched = matchOperation(serving.document, method, rest);
  if (matched === undefined) return failureReply(UNKNOWN_OPERATION);
  seen.operation = matched.operation.id;
  const query = queryOf(input.search);
  if (query === undefined) return failureReply(badRequest('/query: a name is given more than once'));
  return { operation: matched.operation, params: matched.params, query, token: serving.token, user };
}

/** The page's position in the stream, as header `last-event-id` gives it (R36): 1 to 128 printable ASCII characters. */
function lastEventId(req: IncomingMessage): string | ApiFailure | undefined {
  const header = req.headers['last-event-id'];
  if (header === undefined) return undefined;
  const given = Array.isArray(header) ? header.join(', ') : header;
  return isPosition(given) ? given : badRequest('/header/last-event-id: is not 1 to 128 printable ASCII characters');
}

/**
 * What everything given to a session key is taken through (R122): a copy of a JSON value with every string in it, keys
 * included, redacted of the server's secrets, the value itself and never its JSON text, where a secret holding a quote, a
 * backslash, a newline or a control character is escaped and would not be found (security review 1, issue 1); and a
 * failure as the session's rules tell it (session-rules.ts). An answer and an event are at most MAX_VALUE_DEPTH (32)
 * levels deep, refused past it for every key (api-calls.ts, api-streams.ts), so redactValue's own bound (128) is never
 * met here: a RangeError from it is a fault of the daemon's, thrown as any other.
 */
interface SessionShape {
  readonly frame: <T>(value: T) => T;
  readonly failure: (failure: ApiFailure) => ApiFailure;
}

function sessionShape(secrets: () => readonly string[]): SessionShape {
  const clean: Clean = cleaner(secrets);
  return {
    frame: <T>(value: T): T => redactValue(structuredClone(value), secrets()) as T,
    failure: (failure) => sessionFailure(failure, clean),
  };
}

/**
 * An answer as a session key is given it: the daemon's own failure in the session's words (marked `asha-failure`), any
 * other body with the server's secrets taken out of it.
 */
function sessionReply(shape: SessionShape, reply: Reply): Reply {
  if (reply.headers?.[FAILURE_HEADER] === '1') return { ...reply, body: shape.failure(reply.body as ApiFailure) };
  return reply.body === undefined ? reply : { ...reply, body: shape.frame(reply.body) };
}

/** What the two log lines of a stream name it by: its application (`<slug>` for a name that is none), and its operation. */
interface Named {
  readonly application: string;
  readonly operation: string;
}

/** How a stream came to its end, and what it carried: the lines of events and the bytes of their frames written to the page. */
interface StreamSummary {
  /** `container`, `hang_up`, `key_ended`, `slow_page`, or the code of the failure that ended it: `agent_left`, `not_running`, `too_large`, `api_failed`. */
  readonly ended: string;
  readonly events: number;
  readonly bytes: number;
}

/** The ends of a stream that are a failure to be found in the log, not only a stream that was over: warn, and the rest info. */
const STREAM_FAILURES: ReadonlySet<string> = new Set(['slow_page', 'too_large', 'api_failed']);

/** The one line a stream logs when it ends (its opening's is {@link PageStream.start}'s): how it ended, and its time and counts. */
function logStreamEnd(
  props: ApiRouteProps,
  named: { readonly application: string; readonly operation: string | null },
  done: StreamSummary,
  started: number,
): void {
  const fields = {
    application: named.application,
    operation: named.operation,
    ended: done.ended,
    ms: props.apiCalls.now() - started,
    events: done.events,
    bytes: done.bytes,
  };
  if (STREAM_FAILURES.has(done.ended)) props.logger.warn('api.stream_end', fields);
  else props.logger.info('api.stream_end', fields);
}

/**
 * One stream, from the page's side: the 200 it is answered with and the frames written after it, its heartbeat, and its
 * one end whichever way it comes — the container's end or failure (api-streams.ts tells `ended`), the page's hang-up,
 * or its key's end (`life` aborts). Each way undoes the heartbeat and the listener on `life`, and `over` settles once
 * with how it ended. A line is written at once, never waited for: what the socket has not taken is counted by the
 * registry, which ends the stream for a page that falls behind.
 */
class PageStream {
  /** Settles, once, with how the stream ended: after its last frame is written and everything of it is undone. */
  readonly over: Promise<StreamSummary>;
  private settle: (ended: string) => void = () => undefined;
  private done = false;
  private events = 0;
  private bytes = 0;
  private cancelBeat: () => void = () => undefined;
  private close: (() => void) | undefined;
  /** Gives back the place a stream keeps in the counts for a page that fell behind (R39): the registry's, once. */
  private letGo: (() => void) | undefined;

  constructor(
    private readonly props: ApiRouteProps,
    private readonly res: ServerResponse,
    private readonly life: AbortController,
    private readonly named: Named,
    /** For a session key (R122): what every frame and failure written to its page is taken through; none for any other. */
    private readonly session?: SessionShape,
  ) {
    this.over = new Promise((resolve) => {
      this.settle = (ended) => {
        resolve({ ended, events: this.events, bytes: this.bytes });
      };
    });
  }

  /**
   * Opens the stream: the answer 200 and its headers at once, when the registry took the call. Otherwise the ordinary
   * answer that says why it did not (`busy`, `not_running`), and nothing of the stream is left.
   */
  start(call: Prepared & { readonly after?: string }): Reply | undefined {
    const opened = this.props.apiStreams.open(
      call,
      (line, taken) => {
        this.write(line, taken);
      },
      (why) => {
        this.ended(why);
      },
    );
    if (isApiFailure(opened)) return failureReply(opened);
    this.close = opened.close;
    this.letGo = opened.drained;
    this.res.writeHead(200, { 'content-type': SSE_CONTENT_TYPE, 'cache-control': 'no-store' });
    this.res.flushHeaders();
    // No time limit (design 5.10): not the server's own timeout of an idle socket either.
    this.res.socket?.setTimeout(0);
    this.res.socket?.setKeepAlive(true);
    this.props.logger.info('api.stream_open', { ...this.named });
    this.life.signal.addEventListener('abort', this.hungUpOrKeyEnded, { once: true });
    this.beat();
    return undefined;
  }

  private get open(): boolean {
    return !this.done && !this.res.destroyed && !this.res.writableEnded;
  }

  /** The next heartbeat, on the registry's own timers; each re-arms the next, and none is left once the stream is over. */
  private beat(): void {
    this.cancelBeat = this.props.apiCalls.timer(this.props.heartbeatMs, () => {
      if (!this.open) return;
      // A socket that needs a drain has not taken what it was given: a beat on top of it would only grow the buffer.
      if (!this.res.writableNeedDrain) this.res.write(SSE_HEARTBEAT);
      this.beat();
    });
  }

  /** A line of the container's, written at once; `taken` once the page's socket has it (and at once when nothing is written). */
  private write(line: ApiEventLine, taken: () => void): void {
    if (!this.open) {
      taken();
      return;
    }
    const shown = 'reset' in line ? { type: 'reset', at: line.at } : { type: 'event', at: line.at, event: line.event };
    const frame = sseEvent(this.session === undefined ? shown : this.session.frame(shown));
    if (!('reset' in line)) this.events += 1;
    this.bytes += Buffer.byteLength(frame);
    this.res.write(frame, () => {
      taken();
    });
  }

  /** The registry ended the stream (it is closed there already): its last frame, with the failure it ended with, if any. */
  private ended(why: ApiFailure | undefined): void {
    this.conclude(why === undefined ? 'container' : howOf(why), why);
  }

  /** The page hung up, or its key ended: the container is told `api_cancel`, and a page that is still there is told why. */
  private readonly hungUpOrKeyEnded = (): void => {
    if (this.done) return;
    const reason = this.life.signal.reason as ApiFailure;
    if (reason === HUNG_UP) this.conclude('hang_up', undefined);
    else if (reason === KEY_ENDED) this.conclude('key_ended', KEY_ENDED);
    // The key ended by the switch, or a write cut in flight by the input or the switch going (R237): its own code.
    else this.conclude(reason.code, reason);
    this.close?.();
  };

  /**
   * R39: after the last frame the page's connection has `STREAM_DRAIN_MS` to take what is left, then it is destroyed; the
   * place a page that fell behind holds in the counts is given back when the connection has taken it or has closed,
   * whichever comes first, and only then. A page that reads is done at once, and nothing of this is left.
   */
  private untilDrained(): void {
    const { res } = this;
    let cancel: () => void = () => undefined;
    const done = (): void => {
      cancel();
      res.off('finish', done);
      res.off('close', done);
      this.letGo?.();
    };
    res.once('finish', done);
    res.once('close', done);
    cancel = this.props.apiCalls.timer(STREAM_DRAIN_MS, () => {
      res.destroy();
    });
  }

  private conclude(how: string, failure: ApiFailure | undefined): void {
    if (this.done) return;
    const writable = this.open;
    this.done = true;
    // A page that hung up has nothing to be told; any other that is still there is told how it ended, and the response ends.
    if (writable) {
      const told = failure === undefined || this.session === undefined ? failure : this.session.failure(failure);
      this.res.end(sseEvent({ type: 'end', ...(told === undefined ? {} : { failure: told }) }));
      this.untilDrained();
    } else {
      this.letGo?.();
    }
    this.cancelBeat();
    this.life.signal.removeEventListener('abort', this.hungUpOrKeyEnded);
    this.settle(how);
  }
}

/** How an end that is a failure is named in the log: a page that fell behind, else the failure's own code. */
function howOf(failure: ApiFailure): string {
  return failure === SLOW_PAGE ? 'slow_page' : failure.code;
}

/** Everything of one call but its log line: the answer to send, or undefined when the page is gone and none is to be sent. */
async function answerCall(
  props: ApiRouteProps,
  req: IncomingMessage,
  res: ServerResponse,
  life: AbortController,
  input: ApiRequest,
  seen: Seen,
): Promise<Reply | StreamSummary | undefined> {
  const matched = await matchedCall(props, req, input, seen, life.signal);
  if (matched === undefined || 'status' in matched) return matched;
  const { operation, params, query, user } = matched;
  const read = await readWithin(props, req, life);
  // The page or its key went, or the deadline passed, while the body was coming: nothing is sent, whatever was read.
  if (life.signal.aborted) return abortedReply(life.signal);
  if (read === 'aborted') return undefined;
  if (read === 'over') return closing(failureReply(TOO_LARGE_REQUEST));
  seen.requestBytes = read.byteLength;
  const problem = parametersProblem(operation, params, query);
  if (problem !== undefined) return failureReply(badRequest(problem));
  const body = bodyOf(read, operation.input !== undefined);
  if (isApiFailure(body)) return failureReply(body);
  const wrong = operation.input === undefined ? undefined : problemOf(operation.input, body.value);
  if (wrong !== undefined) return failureReply(badRequest(wrong));
  const prepared: Prepared = {
    page: pageOf(input.caller, user, input.slug),
    slug: input.slug,
    token: matched.token,
    operation,
    params,
    query,
    user,
    body: body.value,
  };
  if (!operation.stream) return callAgent(props, prepared, life.signal);
  const after = lastEventId(req);
  if (typeof after === 'object') return failureReply(after);
  const stream = new PageStream(
    props,
    res,
    life,
    { application: loggedSlug(input.slug), operation: operation.id },
    sessionKeyOf(input.caller) === undefined ? undefined : sessionShape(props.secrets),
  );
  const refused = stream.start(after === undefined ? prepared : { ...prepared, after });
  return refused ?? stream.over;
}

/** The slug as a log line names it: itself when it is one, `<slug>` for whatever a caller put there (the rule of the server's `loggedPath`). */
export function loggedSlug(slug: string): string {
  return APP_SLUG_PATTERN.test(slug) ? slug : '<slug>';
}

/**
 * `/v1/apps/<slug>/api/<path>` for a caller the server has checked (the key's own application, the user it may act as):
 * answered, and one line logged after the answer has gone — the application, the operation it reached (null when none),
 * the status, the time in ms and the bytes of the request and of the answer.
 */
export async function serveApiCall(
  props: ApiRouteProps,
  req: IncomingMessage,
  res: ServerResponse,
  input: ApiRequest,
): Promise<void> {
  const started = props.apiCalls.now();
  const seen: Seen = { operation: null, requestBytes: 0 };
  // Listened for before anything is read: the page's hang-up and its key's end, each of which ends the call wherever it
  // is, the read of its body included. Both are taken back however the call ends.
  const life = new AbortController();
  const onClose = (): void => {
    life.abort(HUNG_UP);
  };
  res.once('close', onClose);
  // A page that is gone already has closed already: its close will not be said again.
  if (res.destroyed) life.abort(HUNG_UP);
  const stopListening =
    input.caller.kind === 'app'
      ? props.appKeys.onEnd(input.caller.key.id, () => {
          life.abort(keyEnd(props, input.caller));
        })
      : undefined;
  // A write under a website session's key is held while it runs: the website's input or switch going ends it (R237).
  const letGoWrite =
    sessionKeyOf(input.caller) !== undefined && req.method !== 'GET'
      ? props.sessionWrites.hold((failure) => {
          life.abort(failure);
        })
      : undefined;
  let outcome: Reply | StreamSummary | undefined;
  try {
    outcome = await answerCall(props, req, res, life, input, seen);
  } finally {
    res.off('close', onClose);
    stopListening?.();
    letGoWrite?.();
  }
  // A stream that was opened is over, and logged its own two lines; this call has nothing more to say.
  if (outcome !== undefined && 'ended' in outcome) {
    logStreamEnd(props, { application: loggedSlug(input.slug), operation: seen.operation }, outcome, started);
    return;
  }
  // A session key's answer, whoever made it, holds none of the server's secrets and none of its own words (R122, R135).
  const reply =
    outcome === undefined || sessionKeyOf(input.caller) === undefined
      ? outcome
      : sessionReply(sessionShape(props.secrets), outcome);
  const responseBytes = reply === undefined ? 0 : send(res, reply);
  const status = reply === undefined ? HUNG_UP_STATUS : reply.status;
  const fields = {
    application: loggedSlug(input.slug),
    operation: seen.operation,
    status,
    ms: props.apiCalls.now() - started,
    requestBytes: seen.requestBytes,
    responseBytes,
  };
  if (status >= SERVER_ERROR) props.logger.warn('api.call', fields);
  else props.logger.info('api.call', fields);
}

// ---------------------------------------------------------------------------------------------------------------------
// The agent's side

/** What the agent's answers need of the daemon: the registry's holds and its ends. */
export interface ApiAnswerProps {
  readonly apiCalls: Pick<ApiCalls, 'holds' | 'answer' | 'refuse'>;
}

/** A JSON answer to the agent on `res`: its status, body, and any header of its own beside the content type. */
function jsonTo(res: ServerResponse): (status: number, body: unknown, headers?: Record<string, string>) => void {
  return (status, body, headers = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  };
}

/** An agent's answer to a call that is not its own, or is over: the same for each, so it tells the agent nothing. */
const NO_SUCH_CALL = { error: 'no call of this agent has this id', reason: 'unknown_call' };

/** What an agent's POST is: an answer, or why it is none. */
type Parsed = { readonly answer: ApiAnswer } | { readonly problem: string };

/** `value` as an answer, or why it is none: exactly a status that is a number and, when the operation has one, a body. */
function answerOf(value: unknown): Parsed {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return { problem: 'the answer is not an object' };
  const fields = value as { readonly status?: unknown; readonly body?: unknown };
  if (Object.keys(value).some((name) => name !== 'status' && name !== 'body'))
    return { problem: 'the answer holds more than a status and a body' };
  if (typeof fields.status !== 'number') return { problem: 'the status is not a number' };
  return {
    answer: Object.hasOwn(value, 'body') ? { status: fields.status, body: fields.body } : { status: fields.status },
  };
}

/**
 * `POST /agent/v1/api/<id>`, an agent's answer to a call (design 5.6; R29): 404 for an id this agent was not given or
 * has answered or whose call is over, the same body for each; otherwise its body read to at most the answer's limit and
 * the envelope, and the call ended with it. 200 when the answer was passed on, 400 when it was refused (it is no
 * answer, or no usable one, and the page was told so) and 413 when it is longer than it may be.
 */
export async function answerApiCall(
  props: ApiAnswerProps,
  req: IncomingMessage,
  res: ServerResponse,
  token: string,
  id: string,
): Promise<void> {
  const json = jsonTo(res);
  // Only the agent the id was given to may make the daemon read anything.
  if (!CALL_ID.test(id) || !props.apiCalls.holds(token, id)) {
    json(404, NO_SUCH_CALL);
    return;
  }
  const read = await readBody(req, ANSWER_POST_MAX_BYTES);
  if (read === 'aborted') return;
  const settled = (outcome: 'taken' | 'refused' | 'unknown'): void => {
    if (outcome === 'taken') json(200, { ok: true });
    else if (outcome === 'unknown') json(404, NO_SUCH_CALL);
    else json(400, { error: 'the answer was refused; the call has ended with it', reason: 'refused' });
  };
  if (read === 'over') {
    const outcome = props.apiCalls.refuse(token, id, { tooLarge: true });
    if (outcome === 'unknown') json(404, NO_SUCH_CALL);
    else
      json(
        413,
        { error: `an answer holds at most ${String(API_ANSWER_MAX_BYTES)} bytes`, reason: 'too_large' },
        { connection: 'close' },
      );
    return;
  }
  const parsed = parsedAnswer(read);
  if ('problem' in parsed) settled(props.apiCalls.refuse(token, id, { reason: parsed.problem }));
  else settled(props.apiCalls.answer(token, id, parsed.answer));
}

/** The answer a POST's bytes are, or why they are none. */
function parsedAnswer(bytes: Buffer): Parsed {
  const text = textOf(bytes);
  if (text === undefined) return { problem: 'the answer is not UTF-8' };
  try {
    return answerOf(JSON.parse(text));
  } catch (error) {
    if (error instanceof SyntaxError) return { problem: 'the answer is not JSON' };
    throw error;
  }
}

/** What the agent's batches of a stream's events need of the daemon: the streams' holds and ends. */
export interface ApiEventsProps {
  readonly apiStreams: Pick<ApiStreams, 'holds' | 'events' | 'refuse'>;
}

/**
 * `POST /agent/v1/api/<id>/events`, an agent's batch of a stream's events, or its end (design 5.6; R36): 404 for an id
 * this agent was not given or whose stream is over, the same body as for an answer; otherwise the body is read to
 * 65,536 bytes at most and checked whole before any line of it is passed on (api-streams.ts). 200 when it was taken, 400
 * when the stream ended with it (it is no batch, or one with a bad line: the page was told so, and the agent is sent
 * `api_cancel`) and 413, the connection closed, when it was longer than a batch may be.
 */
export async function answerApiEvents(
  props: ApiEventsProps,
  req: IncomingMessage,
  res: ServerResponse,
  token: string,
  id: string,
): Promise<void> {
  const json = jsonTo(res);
  // Only the agent the stream was opened for may make the daemon read anything.
  if (!CALL_ID.test(id) || !props.apiStreams.holds(token, id)) {
    json(404, NO_SUCH_CALL);
    return;
  }
  const read = await readBody(req, EVENTS_POST_MAX_BYTES);
  if (read === 'aborted') return;
  const settled = (outcome: 'taken' | 'refused' | 'unknown'): void => {
    if (outcome === 'taken') json(200, { ok: true });
    else if (outcome === 'unknown') json(404, NO_SUCH_CALL);
    else json(400, { error: 'the batch was refused; the stream has ended with it', reason: 'refused' });
  };
  if (read === 'over') {
    const outcome = props.apiStreams.refuse(token, id, { tooLarge: true });
    if (outcome === 'unknown') json(404, NO_SUCH_CALL);
    else
      json(
        413,
        { error: `a batch of events holds at most ${String(EVENTS_POST_MAX_BYTES)} bytes`, reason: 'too_large' },
        { connection: 'close' },
      );
    return;
  }
  const text = textOf(read);
  if (text === undefined) {
    settled(props.apiStreams.refuse(token, id, { reason: 'the batch is not UTF-8' }));
    return;
  }
  let batch: unknown;
  try {
    batch = JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    settled(props.apiStreams.refuse(token, id, { reason: 'the batch is not JSON' }));
    return;
  }
  settled(props.apiStreams.events(token, id, batch));
}

// ---------------------------------------------------------------------------------------------------------------------
// An agent's stream and the registry

/** What attaching an agent needs of the daemon: the applications, and the registry. */
export interface ApiAttachProps {
  readonly apps: Pick<AppsServer, 'get'>;
  readonly apiCalls: Pick<ApiCalls, 'attach'>;
}

/**
 * An agent's stream opened under `token`: if it is the member its application names to serve its API (and only then;
 * an application without an API, an agent of another member and an agent of another channel are none), it is attached
 * to the registry, which asks it for its document at once. `write` sends its stream an event. Returns why the registry
 * refused it, while another handle of the member is a member of the application's channel (R33, R35): the stream is
 * then to be ended, and no call is ever sent to it.
 */
export function attachApiMember(
  props: ApiAttachProps,
  token: string,
  agent: { readonly handle: string; readonly channel: string },
  write: (event: ApiEvent) => void,
): string | undefined {
  const slug = appOfChannel(agent.channel);
  const api = slug === undefined ? undefined : props.apps.get(slug)?.application.api;
  if (slug === undefined || api === undefined || memberOf(agent.handle) !== api.member) return undefined;
  return props.apiCalls.attach(token, {
    slug,
    channel: agent.channel,
    handle: agent.handle,
    member: api.member,
    major: api.major,
    write,
  });
}
