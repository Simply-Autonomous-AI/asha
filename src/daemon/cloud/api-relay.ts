// The relay's calls in (docs/plans/chat.md, design 5.8 to 5.11; the Part 2 list S1 with the review's S-b, S-h and N24,
// S3; R92, R107, R116, R131, R163, R184, R191): an application's API call that a website's page sends inside its sealed
// session as `api_req`, made against this daemon's own loopback API under the relay key of that session and that
// application, its answer or its stream handed to the session's `ApiOut`, which frames it. It is the `ApiSink` the
// sessions hand each console session's `api_req`, `api_cancel` and close to (relay-sessions.ts).
//
// It is a boundary. A call acts for its own session alone: the key it is made with is the one this object asked the
// store for, for that session's id, account and role, never one a page named, and the store works out the person from
// them (R131). Nothing but the routes of {@link RELAY_API_ROUTES} and the relay's own (injected, answered here) is reached:
// a target is taken only as the URL parser keeps it, byte for byte (a dot-segment, plain or escaped, a backslash or a
// fragment would be rewritten, so it is refused), its route matched on its path, and anything else ends `forbidden`
// with nothing sent to the daemon. Who may call at all (the owner, a shared person, the switches) is not decided here:
// the sessions hand on what their roles admit, and the daemon holds the key to its rules (T7, T9).
//
// - The relay key of a session and an application is issued at its first call, checked with the store before each
//   later use and made anew when the store no longer holds it; it is held in use (a listener on its end) only while a
//   call or a stream runs under it, so the store never ends it to make room then (review 1, I1). An application
//   without an API is `no_api` and no key is made (S3, N2), a full store `busy`.
// - At most 16 calls of a session are in flight here (N24): the 17th ends `busy`. The daemon holds the rest of the bounds,
//   8 calls a page (`session:<sid>:<slug>`, both keys of a session) and 32 an application.
// - A call is bounded: its answer, or a stream's head, within {@link API_CALL_BOUND_MS} on the relay's clock, the daemon's
//   own wait for an agent's API document (R163) and its 15 s for an answer inside it; a stream, once its head is in, is
//   read for as long as it lasts, its end the daemon's, the page's cancel or the session's.
// - `GET /v1/channel` is the live stream (S-n), and its waiting model pieces of one call are joined (R184, R191).
// - A cancel, the channels' off, the session's close and every end of ApiOut's own end the call in the daemon at once,
//   waiting for its head or streaming (review 1, I2): its request is aborted, its place in the 16 freed, and its log
//   line names the reason. A cancel of an id never seen does nothing; a repeated id is ApiOut's to ignore (S-h). A
//   session's close ends its keys first; a request for a session closed lately is refused (review 1, m2, m3).
// - One log line a call, at its end: the session's `cal`, the route as `<method> <path>` with an API path as
//   `/v1/apps/<slug>/api/*`, the daemon's status, the relay's own failure, the time. Never a body, a key, a query or
//   a path's value.
// - It never throws (R155): a fault of its own is logged and ends the call `api_failed`.

import { APP_SLUG_PATTERN } from '../../shared/modules.js';
import { Routes } from '../../shared/protocol.js';
import { APP_API_ROUTE } from '../apps/key-routes.js';
import type { SessionKeys } from '../apps/session-keys.js';
import { appOfChannel } from '../apps/run.js';
import { sessionFailure } from '../apps/session-rules.js';
import type { Logger } from '../log.js';
import type { Schedule } from '../refusal-log/index.js';
import type { ApiEvent, ApiFailure, ApiMethod, ApiRequest, ApiSession, ApiSink, CloseReason } from './api-frames.js';
import { ApiOut, type ApiJoin, type ApiOutSink, type DaemonResponse } from './api-out.js';
import { cleaner, type Clean } from './channel-content.js';
import type { ChannelRelay } from './channel-relay.js';

type Fields = Readonly<Record<string, unknown>>;

/** The most calls of one session in flight in the relay at once (N24): one more ends `busy`. */
export const SESSION_CALLS = 16;

/**
 * How long a call's answer, or a stream's head, may take on the relay's clock: the daemon's own wait for an agent's API
 * document (R163, 15 s) and its limit on an answer (design 5.9, 15 s), with room for the loopback. The page's own limit
 * is 150 s from the moment the call is queued on a live line (R206), so the relay's end reaches it first.
 */
export const API_CALL_BOUND_MS = 40_000;

/** How long a page waits before it asks again after the relay's own `busy`. */
const BUSY_WAIT_MS = 2_000;

/**
 * The routes the relay carries (S-b), keyed as the daemon's dispatch is, `<method> <path>`, an API path by its pattern:
 * a subset of {@link SESSION_KEY_ROUTES} (a test holds it so). Left out of it: `GET /v1/health`, `GET /v1/apps` and
 * `POST /v1/portal/errors`, which a page on the relay does not ask the daemon for.
 */
export const RELAY_API_ROUTES: readonly string[] = [
  `GET ${Routes.appsRun}`,
  `POST ${Routes.appsRun}`,
  // The owner's yes to a licence agreement its start showed it (docs/plans/chat.md, "First run on the website"), its
  // application named as `?app=<slug>`: the daemon refuses a shared person's key, and any agreement that key's own start
  // did not show it.
  `POST ${Routes.licences}`,
  // An application's optional modules (docs/plans/chat.md, "Capabilities"), named as `?app=<slug>`: the state for any
  // key of it, the key, limits and test for the owner's alone (the daemon refuses a shared person's key before the body).
  `GET ${Routes.modulesSetup}`,
  `POST ${Routes.modulesSetup}`,
  `POST ${Routes.modulesTest}`,
  `POST ${Routes.conversations}`,
  `POST ${Routes.channelStop}`,
  `GET ${Routes.channel}`,
  `GET ${APP_API_ROUTE}`,
  `POST ${APP_API_ROUTE}`,
  `PATCH ${APP_API_ROUTE}`,
  `DELETE ${APP_API_ROUTE}`,
];

/** The one route that is the live stream (S-n): its frames go with the chat's, and its model pieces are joined. */
const LIVE_ROUTE = `GET ${Routes.channel}`;

/**
 * An application's API path (docs/plans/chat.md R8), as the daemon's dispatch matches it: `/v1/apps/<slug>/api` and
 * anything under it, the slug one segment. Matches "/v1/apps/chat/api/chats/7c1d" and "/v1/apps/chat/api"; rejects
 * "/v1/apps/run" and "/v1/apps/chat/apix".
 * https://regex101.com/?flavor=javascript&regex=%5E%2Fv1%2Fapps%2F(%5B%5E%2F%5D%2B)%2Fapi(%3F%3A%2F.*)%3F%24&testString=%2Fv1%2Fapps%2Fchat%2Fapi%2Fchats%2F7c1d%0A%2Fv1%2Fapps%2Frun%0A%2Fv1%2Fapps%2Fchat%2Fapix
 */
const APP_API = /^\/v1\/apps\/([^/]+)\/api(?:\/.*)?$/;

/** The origin a target is read against: only its path and query are ever sent. */
const BASE = 'http://127.0.0.1';

/** A call as the daemon is asked it: the page's own fields, nothing added. */
export interface RelayCall {
  readonly method: ApiMethod;
  /** The path and query, exactly as the page sent it and the URL parser keeps it. */
  readonly target: string;
  readonly body?: Fields;
  readonly after?: string;
}

/** What of the channel relay a session's ApiOut writes to (T8a). */
type ApiLane = Pick<ChannelRelay, 'queueApi' | 'apiHeld' | 'apiSwitch' | 'apiSwitchOff' | 'onApiCut'>;

/**
 * The sink of the session `sid`'s ApiOut, bound to the channel relay. Made at the session's first call, which comes only
 * once the channel relay has opened it (relay-sessions.ts: `channels.opened` before any `api_req` is acted on), so its
 * `onApiCut` binds and ApiOut is told of an off at once (T8a's third review, G4).
 */
function apiOutSinkOf(lane: ApiLane, sid: string): ApiOutSink {
  return {
    queue: (kind, body, live) => lane.queueApi(sid, kind, body, live),
    held: (live) => lane.apiHeld(sid, live),
    look: () => lane.apiSwitch(sid),
    switchOff: (id, count, live) => lane.apiSwitchOff(sid, id, count, live),
    onCut: (watcher) => lane.onApiCut(sid, watcher),
  };
}

/** What the relay asks of the daemon (channel-control.ts's `LoopbackControl.callAs`). */
export interface ApiControl {
  /**
   * `call`, made with the key `secret` and no `Origin`, bounded by `signal` alone: the response's status, head and body as
   * it arrives, and a stop that ends it. Rejects when the daemon cannot be reached or `signal` aborts first.
   */
  callAs(secret: string, call: RelayCall, signal: AbortSignal): Promise<DaemonResponse>;
}

/** A call to one of the relay's own routes, which it answers itself (T11's hand-over). */
interface OwnCall {
  readonly session: ApiSession;
  readonly body: Fields | undefined;
  /** Aborted when the page cancels the call, the session closes, or its bound is up. */
  readonly signal: AbortSignal;
}

/** One of the relay's own routes: its answer, as the daemon's would be framed. */
export type OwnRoute = (call: OwnCall) => Promise<DaemonResponse>;

export interface ApiRelayDeps {
  /** The store of the website sessions' keys (session-keys.ts): a relay key is issued and ended there. */
  readonly keys: Pick<SessionKeys, 'issue' | 'onEnd' | 'endSession' | 'originOf'>;
  readonly control: ApiControl;
  /** The channel relay (T8a): each session's frames go to its lane, and its off is told there. */
  readonly lane: ApiLane;
  /** The relay's clock: a call's bound, and its frames' pace, run on it. */
  readonly clock: { now(): number; readonly schedule: Schedule };
  readonly logger: Logger;
  /** The harness's secrets, read at each write. */
  readonly secrets: () => readonly string[];
  /**
   * The relay's own routes, keyed `<method> <path>` (`POST /v1/apps/direct`, T11), answered here and never by the
   * daemon; none may be a route of {@link RELAY_API_ROUTES}.
   */
  readonly own?: ReadonlyMap<string, OwnRoute>;
}

/**
 * A call in flight here: what ends it in the daemon, why it ended when that was not the daemon's doing, and what is
 * given back when it is over here (its place in the 16, its hold on its key). It is over at its first stop, whether
 * the daemon's call has settled yet or not (review 1, m1), or once ApiOut has read the daemon's answer to its end.
 */
class Running {
  readonly controller = new AbortController();
  /** Its method: a call that is not a `GET` may change something, and is cut when the website's input goes (R237). */
  constructor(readonly method: ApiMethod) {}

  private why: string | null = null;
  private freed = false;
  private readonly frees: (() => void)[] = [];

  /** The relay's own failure of it, ApiOut's end of it, the page's cancel or the session's close: what its log line says. */
  get ended(): string | null {
    return this.why;
  }

  /** Runs `free` once the call is over here; at once if it is already. */
  onFree(free: () => void): void {
    if (this.freed) free();
    else this.frees.push(free);
  }

  /** Ends the call in the daemon, for `why`: its request is aborted, the first reason given is the one logged, and it is over here. */
  stop(why: string): void {
    this.why ??= why;
    this.controller.abort();
    this.free();
  }

  /** Records why the call ended, its request being over already. */
  mark(why: string): void {
    this.why ??= why;
  }

  /** The call is over here: what it held is given back, once. */
  free(): void {
    if (this.freed) return;
    this.freed = true;
    this.frees.splice(0).forEach((free) => {
      free();
    });
  }
}

/** A relay key made for one application of a session: its id and its secret, checked with the store before each use. */
interface HeldKey {
  readonly id: string;
  readonly secret: string;
}

/** What the relay holds of one session. */
interface Session {
  readonly who: ApiSession;
  readonly out: ApiOut;
  readonly running: Map<string, Running>;
  /** By application. */
  readonly keys: Map<string, HeldKey>;
}

/** A call as its log line and its bound name it: never its target's values or its body (review 1, I5). */
interface Followed {
  readonly id: string;
  readonly method: ApiMethod;
  readonly logged: string;
}

/** The sessions closed lately, remembered so a request that comes after its session's close is refused (review 1, m2). */
const CLOSED_KEPT = 1_024;

/** Where a call goes: the route it is, and which application it names, or why it goes nowhere. */
type Routed =
  | { readonly ok: true; readonly route: string; readonly slug: string | undefined; readonly logged: string }
  | { readonly ok: false; readonly code: 'forbidden' | 'bad_request' | 'no_api'; readonly logged: string | null };

/** A target's route, `<method> <path>` with an API path by its pattern, and its path and query as sent. */
interface Keyed {
  readonly route: string;
  readonly path: string;
  readonly query: URLSearchParams;
  /** Whether it is an application's API path. */
  readonly api: boolean;
}

/** The route of `method` and `target`, when the URL parser keeps the target exactly as it was sent; else undefined. */
function keyed(method: string, target: string): Keyed | undefined {
  if (!URL.canParse(target, BASE)) return undefined;
  const url = new URL(target, BASE);
  // A dot-segment, plain or escaped, a backslash, a fragment, a lone `?` or a character the parser escapes would all come
  // out other than they went in: what is sent is then what was matched, byte for byte.
  if (url.origin !== BASE || `${url.pathname}${url.search}` !== target) return undefined;
  const api = APP_API.test(url.pathname);
  return { route: `${method} ${api ? APP_API_ROUTE : url.pathname}`, path: url.pathname, query: url.searchParams, api };
}

/**
 * The route of {@link RELAY_API_ROUTES} that `method` and `target` are, or undefined for every other: what the loopback
 * client checks again before it names a target (channel-control.ts, `callAs`).
 */
export function relayedRoute(method: string, target: string): string | undefined {
  const route = keyed(method, target)?.route;
  return route !== undefined && RELAY_API_ROUTES.includes(route) ? route : undefined;
}

/** A string field of a body, or undefined. */
function textField(body: Fields | undefined, key: string): string | undefined {
  const value = body === undefined || !Object.hasOwn(body, key) ? undefined : body[key];
  return typeof value === 'string' ? value : undefined;
}

/**
 * What a route names: an application (its name as given, checked after), nothing, or a channel that is no
 * application's, which a session key reaches none of (`forbidden`).
 */
type Named =
  { readonly kind: 'app'; readonly slug: string } | { readonly kind: 'none' } | { readonly kind: 'other_channel' };

const NONE: Named = { kind: 'none' };

/** What a name given as an application's is: nothing when absent or empty. */
function appNamed(slug: string | null | undefined): Named {
  return slug === null || slug === undefined || slug === '' ? NONE : { kind: 'app', slug };
}

/** The setup routes, which name their application in the query, as the licences' does. */
const SETUP_ROUTES: readonly string[] = [
  `GET ${Routes.modulesSetup}`,
  `POST ${Routes.modulesSetup}`,
  `POST ${Routes.modulesTest}`,
];

/** The application a channel's name is, `chat` for `app-chat`. */
function channelNamed(channel: string | null | undefined): Named {
  if (channel === null || channel === undefined || channel === '') return NONE;
  const slug = appOfChannel(channel);
  return slug === undefined ? { kind: 'other_channel' } : appNamed(slug);
}

/** Which application each relayed route names, and where: its path, its query or its body. */
function namedSlug(route: string, path: string, query: URLSearchParams, body: Fields | undefined): Named {
  if (route.endsWith(APP_API_ROUTE)) return appNamed(APP_API.exec(path)?.[1]);
  if (route === `GET ${Routes.appsRun}`) return appNamed(query.get('app'));
  if (route === `POST ${Routes.appsRun}`) return appNamed(textField(body, 'app'));
  // The yes's body is closed (`{how, agreement}`), so the page names its application in the query, `?app=<slug>`: the key
  // that application's start was offered under is the one that may agree.
  if (route === `POST ${Routes.licences}`) return appNamed(query.get('app'));
  if (SETUP_ROUTES.includes(route)) return appNamed(query.get('app'));
  if (route === LIVE_ROUTE) return channelNamed(query.get('name'));
  return channelNamed(textField(body, 'channel'));
}

/** How an API path is logged: its method, and its application's name only when it is one an application can have. */
function loggedApi(method: string, named: Named): string {
  const slug = named.kind === 'app' && APP_SLUG_PATTERN.test(named.slug) ? named.slug : '<slug>';
  return `${method} ${Routes.apps}/${slug}/api/*`;
}

/** The route of `request`, the application it names, and its log's name; or why it is not carried. */
function routeOf(request: ApiRequest, own: ReadonlyMap<string, OwnRoute>): Routed {
  const target = keyed(request.method, request.target);
  if (target === undefined) return { ok: false, code: 'forbidden', logged: null };
  const { route } = target;
  if (own.has(route)) return { ok: true, route, slug: undefined, logged: route };
  if (!RELAY_API_ROUTES.includes(route)) return { ok: false, code: 'forbidden', logged: null };
  const named = namedSlug(route, target.path, target.query, request.body);
  const logged = target.api ? loggedApi(request.method, named) : route;
  if (named.kind === 'other_channel') return { ok: false, code: 'forbidden', logged };
  if (named.kind === 'none') return { ok: false, code: 'bad_request', logged };
  // A name that no application can have is no application's with an API: nothing is asked of the store for it.
  if (!APP_SLUG_PATTERN.test(named.slug)) return { ok: false, code: 'no_api', logged };
  return { ok: true, route, slug: named.slug, logged };
}

/** The status a stream's head has, and its content type. */
const STREAM_STATUS = 200;
const STREAM_TYPE = 'text/event-stream';

/** Whether a response is a stream: a 200 of `text/event-stream`, as ApiOut reads it (N10). */
function isStream(response: DaemonResponse): boolean {
  const type = (response.head['content-type'] ?? '').split(';')[0]?.trim().toLowerCase();
  return response.status === STREAM_STATUS && type === STREAM_TYPE;
}

/** Whether two of a piece's fields are the same: a value of JSON's that is no container, and equal. */
const sameValue = (a: unknown, b: unknown): boolean => (typeof a !== 'object' || a === null) && a === b;

/**
 * The watch stream's joiner (R184, R191): two waiting model pieces of the reply's text become one whose text is the
 * first's and then the second's, only when they are of the same call (`call`, a non-empty id) and every other field is
 * the same, the agent, the conversation, the message and the thread among them, and no field is in one alone. No other
 * event is joined.
 */
export const joinPieces: ApiJoin = (earlier: ApiEvent, later: ApiEvent): ApiEvent | undefined => {
  if (earlier.type !== 'model_delta' || later.type !== 'model_delta') return undefined;
  const { data: first } = earlier;
  const { data: second } = later;
  if (typeof first !== 'object' || first === null || typeof second !== 'object' || second === null) return undefined;
  const a = first as Fields;
  const b = second as Fields;
  if (a['part'] !== 'text' || typeof a['text'] !== 'string' || typeof b['text'] !== 'string') return undefined;
  if (typeof a['call'] !== 'string' || a['call'] === '') return undefined;
  const keys = Object.keys(a).filter((key) => key !== 'text');
  const others = Object.keys(b).filter((key) => key !== 'text');
  if (keys.length !== others.length || !keys.every((key) => Object.hasOwn(b, key) && sameValue(a[key], b[key])))
    return undefined;
  return { type: 'model_delta', data: { ...a, text: `${a['text']}${b['text']}` } };
};

/** The relay's calls in, one instance a daemon: the sessions' `ApiSink`. */
export class ApiRelay implements ApiSink {
  private readonly sessions = new Map<string, Session>();
  /** Oldest first, at most {@link CLOSED_KEPT}. */
  private readonly closedSids = new Set<string>();
  private readonly own: ReadonlyMap<string, OwnRoute>;
  private readonly clean: Clean;

  constructor(private readonly deps: ApiRelayDeps) {
    this.own = deps.own ?? new Map<string, OwnRoute>();
    const taken = [...this.own.keys()].filter((route) => RELAY_API_ROUTES.includes(route));
    if (taken.length > 0) throw new Error(`a route of the relay's own is a relayed route: ${taken.join(', ')}`);
    this.clean = cleaner(deps.secrets);
  }

  /**
   * A request the website's access refuses (`ChannelRelay.apiRefusal`, T9; R220), ended through the session's own ApiOut,
   * so its end keeps to the lane's bounds (S-h): nothing is asked of the daemon and no key is made. While the channels are
   * off ApiOut answers it `switch_off` itself (R195). A repeated id is ignored, as for any request.
   */
  refuse(who: ApiSession, request: ApiRequest, failure: ApiFailure): void {
    try {
      if (this.closedSids.has(who.sid)) {
        this.deps.logger.info('cloud.api_after_close', { cal: who.cal });
        return;
      }
      const session = this.sessionOf(who);
      if (session.out.begin(request.id, false) !== 'begun') return;
      this.refused(session, request, null, failure);
    } catch (error) {
      this.deps.logger.error('cloud.api_relay_failed', { cal: who.cal, error });
    }
  }

  /**
   * The website's input is turned off (`watch`; R183, R237): every call in flight that is not a `GET`, in every session,
   * is ended at once. Its request to the daemon is aborted, so a write not yet done is not done; the page is told
   * `failure`, whose words say that what it asked may already have been done, since one that reached the application
   * cannot be taken back. A `GET` goes on.
   */
  cutWrites(failure: ApiFailure): void {
    this.sessions.forEach((session) => {
      [...session.running.entries()]
        .filter(([, running]) => running.method !== 'GET')
        .forEach(([id]) => {
          session.out.fail(id, failure);
        });
    });
  }

  /** How many calls of `sid` are in flight here now. */
  inFlight(sid: string): number {
    return this.sessions.get(sid)?.running.size ?? 0;
  }

  request(who: ApiSession, request: ApiRequest): void {
    try {
      if (this.closedSids.has(who.sid)) {
        // A session that was closed is not built again, and nothing is made for it (review 1, m2).
        this.deps.logger.info('cloud.api_after_close', { cal: who.cal });
        return;
      }
      this.take(who, request);
    } catch (error) {
      // R155: the sink never throws; a fault of this file's ends the call, if it was begun, and is logged.
      this.deps.logger.error('cloud.api_relay_failed', { cal: who.cal, error });
      this.sessions.get(who.sid)?.out.fail(request.id, this.failure('api_failed', false));
    }
  }

  cancel(sid: string, id: string): void {
    const session = this.sessions.get(sid);
    if (session === undefined) return;
    // ApiOut ends the call `hung_up`, drops its frames not yet handed and, through the call's stop, ends it here and in
    // the daemon; an id it never took is nothing.
    session.out.cancel(id);
  }

  closed(sid: string, reason: CloseReason): void {
    // The session's keys end first, the page's among them (S3; review 1, m3): nothing after can keep them alive. A
    // store that throws there still leaves no call running and no place held (review 2, N1).
    try {
      this.deps.keys.endSession(sid);
    } catch (error) {
      this.deps.logger.error('cloud.api_relay_failed', { cal: this.sessions.get(sid)?.who.cal ?? null, error });
    } finally {
      this.endCalls(sid, reason);
    }
  }

  /** The rest of a session's close, once its keys are ended: its calls stopped, its ApiOut closed, its sid remembered. */
  private endCalls(sid: string, reason: CloseReason): void {
    this.closedSids.delete(sid);
    this.closedSids.add(sid);
    const oldest = this.closedSids.values().next();
    if (this.closedSids.size > CLOSED_KEPT && oldest.done !== true) this.closedSids.delete(oldest.value);
    const session = this.sessions.get(sid);
    this.sessions.delete(sid);
    if (session === undefined) return;
    try {
      const calls = session.running.size;
      // Stopped here before ApiOut is closed, so a fault in that close leaves no call running in the daemon.
      [...session.running.values()].forEach((running) => {
        running.stop('closed');
      });
      session.out.close();
      this.deps.logger.info('cloud.api_session_closed', { cal: session.who.cal, reason, calls });
    } catch (error) {
      this.deps.logger.error('cloud.api_relay_failed', { cal: session.who.cal, error });
    }
  }

  /** One `api_req`: begun, refused or made. */
  private take(who: ApiSession, request: ApiRequest): void {
    const session = this.sessionOf(who);
    const routed = routeOf(request, this.own);
    const live = routed.ok && routed.route === LIVE_ROUTE;
    const running = new Running(request.method);
    // ApiOut's ends that are not the daemon's (an off, a cancel, the close, its own failures) stop the call here at once (I2).
    const begun = session.out.begin(request.id, live, live ? joinPieces : undefined, (why) => {
      running.stop(why);
    });
    if (begun === 'repeated') this.deps.logger.info('cloud.api_call_repeated', { cal: who.cal });
    if (begun !== 'begun') return;
    if (!routed.ok) {
      this.refused(session, request, routed.logged, this.failure(routed.code, false));
      return;
    }
    if (session.running.size >= SESSION_CALLS) {
      this.refused(session, request, routed.logged, this.failure('busy', true, BUSY_WAIT_MS));
      return;
    }
    const followed: Followed = { id: request.id, method: request.method, logged: routed.logged };
    const ownRoute = this.own.get(routed.route);
    if (ownRoute !== undefined) {
      this.place(session, request.id, running);
      const answer = attempt(() => ownRoute({ session: who, body: request.body, signal: running.controller.signal }));
      this.followed(session, followed, running, answer);
      return;
    }
    const key = this.keyOf(session, present(routed.slug));
    if (!key.ok) {
      this.refused(session, request, routed.logged, key.failure);
      return;
    }
    this.place(session, request.id, running);
    running.onFree(key.unhold);
    const call: RelayCall = {
      method: request.method,
      target: request.target,
      ...(request.body === undefined ? {} : { body: request.body }),
      ...(request.after === undefined ? {} : { after: request.after }),
    };
    // The body is the daemon's from here: what follows the call holds its id, its method and its log's name alone (I5).
    this.followed(
      session,
      followed,
      running,
      attempt(() => this.deps.control.callAs(key.secret, call, running.controller.signal)),
    );
  }

  /** The relay's state of a session, made at its first call. */
  private sessionOf(who: ApiSession): Session {
    const held = this.sessions.get(who.sid);
    if (held !== undefined) return held;
    const session: Session = {
      who: { sid: who.sid, role: who.role, cal: who.cal },
      out: new ApiOut({
        sink: apiOutSinkOf(this.deps.lane, who.sid),
        clock: this.deps.clock,
        logger: this.deps.logger,
        secrets: this.deps.secrets,
        cal: who.cal,
      }),
      running: new Map(),
      keys: new Map(),
    };
    this.sessions.set(who.sid, session);
    return session;
  }

  /**
   * The session's relay key for `slug`, held in use for one call (review 1, I1): its secret, and the stop of the hold.
   * The hold is a listener on the key's end, which the store reads as a call running under it, so the key is never the
   * one ended to make room while the call runs; nothing listens between calls, so an application not in use can be
   * ended for room as any other. A key made before is checked with the store before it is used again: one the store no
   * longer holds (ended for room, by its time, or by the session's end) is made anew. A key is issued at an
   * application's first call: the store works out the person from the session's id, account and role. A failure when
   * none is made: `no_api` for an application without an API, `busy` for a store with no room (its reason is for the
   * log alone, R131).
   */
  private keyOf(
    session: Session,
    slug: string,
  ):
    | { readonly ok: true; readonly secret: string; readonly unhold: () => void }
    | { readonly ok: false; readonly failure: ApiFailure } {
    const cached = session.keys.get(slug);
    if (cached !== undefined) {
      const unhold = this.hold(session, slug, cached.id);
      // The hold is taken first: a key whose time is up by the clock is ended by it, and is then no longer held. It is
      // let go unless the key is found alive, a store that throws included (review 2, N4).
      let alive = false;
      try {
        alive = this.deps.keys.originOf(cached.secret) === null;
      } finally {
        if (!alive) unhold();
      }
      if (alive) return { ok: true, secret: cached.secret, unhold };
      session.keys.delete(slug);
    }
    const { sid, cal, role } = session.who;
    const issued = this.deps.keys.issue({ sid, cal, role, origin: null }, slug);
    if (!issued.ok) {
      this.deps.logger.info('cloud.api_key_refused', { cal, code: issued.code, reason: issued.reason });
      return {
        ok: false,
        failure: issued.code === 'no_api' ? this.failure('no_api', false) : this.failure('busy', true, BUSY_WAIT_MS),
      };
    }
    const { id } = issued.key;
    session.keys.set(slug, { id, secret: issued.secret });
    return { ok: true, secret: issued.secret, unhold: this.hold(session, slug, id) };
  }

  /** A listener on the end of the key `id` for as long as a call runs under it: at the key's end it is forgotten. */
  private hold(session: Session, slug: string, id: string): () => void {
    return this.deps.keys.onEnd(id, () => {
      if (session.keys.get(slug)?.id === id) session.keys.delete(slug);
    });
  }

  /** A call made: in flight from now, its place given back when it is over here. */
  private place(session: Session, id: string, running: Running): void {
    session.running.set(id, running);
    running.onFree(() => {
      if (session.running.get(id) === running) session.running.delete(id);
    });
  }

  /** {@link follow}, run on its own: a fault in it (a log that throws at the call's end) is logged, never a loose rejection (R155). */
  private followed(session: Session, followed: Followed, running: Running, answer: Promise<DaemonResponse>): void {
    this.follow(session, followed, running, answer).catch((error: unknown) => {
      this.deps.logger.error('cloud.api_relay_failed', { cal: session.who.cal, error });
    });
  }

  /**
   * What the daemon, or the relay's own route, gave a call, handed to ApiOut: its answer within the bound, or a stream's
   * head within it and then the stream as long as it lasts. The call is over here once ApiOut has read it, or at its
   * first stop.
   */
  private async follow(
    session: Session,
    followed: Followed,
    running: Running,
    answer: Promise<DaemonResponse>,
  ): Promise<void> {
    const { id, method, logged } = followed;
    const startedAt = this.deps.clock.now();
    let status: number | null = null;
    // ApiOut's end of the call tells its stop, which aborts it in the daemon and frees its place.
    const stopBound = this.deps.clock.schedule(() => {
      session.out.fail(id, this.failure('timeout', method === 'GET'));
    }, API_CALL_BOUND_MS);
    try {
      const response = await answer;
      status = response.status;
      if (isStream(response)) stopBound();
      await session.out.respond(id, response);
    } catch (error) {
      if (!running.controller.signal.aborted) {
        running.mark('api_failed');
        // The page is told first, so a log that throws cannot leave it waiting (review 2, N2).
        session.out.fail(id, this.failure('api_failed', method === 'GET'));
        this.deps.logger.error('cloud.api_call_unreached', { cal: session.who.cal, route: logged, error });
      }
    } finally {
      stopBound();
      running.free();
      this.deps.logger.info('cloud.api_call', {
        cal: session.who.cal,
        route: logged,
        status,
        ended: running.ended,
        ms: this.deps.clock.now() - startedAt,
      });
    }
  }

  /** A call ended by the relay before anything was asked of the daemon: its failure, and its log line. */
  private refused(session: Session, request: ApiRequest, logged: string | null, failure: ApiFailure): void {
    session.out.fail(request.id, failure);
    this.deps.logger.info('cloud.api_call', {
      cal: session.who.cal,
      route: logged ?? `${request.method} <refused>`,
      status: null,
      ended: failure.code,
      ms: 0,
    });
  }

  /** The relay's own failure of `code`, in the daemon's fixed sentence for it (session-rules.ts). */
  private failure(code: string, retryable: boolean, retryAfterMs?: number): ApiFailure {
    const fixed = sessionFailure({ code, message: '', retryable }, this.clean);
    return retryAfterMs === undefined ? fixed : { ...fixed, retryAfterMs };
  }
}

/** What `call` gives, or its throw as a rejection: a call that throws at once is followed, and ended, as one that fails. */
async function attempt<T>(call: () => Promise<T>): Promise<T> {
  // An async function runs to its first wait at once, so the call is made now; a throw in it is the promise's rejection.
  return await call();
}

/** A value the caller has made sure of. */
function present<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a relayed call has no application');
  return value;
}
