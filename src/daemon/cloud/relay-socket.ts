// The host's AppSync Events client (Cloud Connect 2, the web plan's "How a session starts", "Staying under 25 publishes
// a second"; R17, R23, R41, R52): one WebSocket for the doorbell and every session, `subscribe` and `publish` each with
// its own token, and one publish budget for the connection. The website's `auth-src/console/live/appsync.ts` is the
// tab's twin of this file; both speak the protocol as `infra`'s isolation suite does (`tests/support/relay-socket.mts`,
// read at AWS on 2026-11-28):
//
// connect to `wss://<realtime host>/event/realtime` with the subprotocols `aws-appsync-event-ws` and
// `header-<base64url of {"host": <http host>, "Authorization": <token>}>`; send `connection_init` and wait for
// `connection_ack`, whose `connectionTimeoutMs` bounds the silence between keep-alives (`ka`); `subscribe` and `publish`
// carry an `id`, a `channel` and an `authorization` object and are answered `subscribe_success` or `subscribe_error`,
// `publish_success` (with `failed`) or `publish_error`; a delivery is a `data` message with the subscription's `id`.
//
// AppSync sends a `ka` every 60 s (the protocol page above, read again 2026-12-09: "The keep-alive interval is 60
// seconds"). A route that drops a flow without a word (seen from the owner's machines, the infra suite's D48: losses
// after 139 s and more, each found only when AppSync next sent) leaves the client hearing nothing, so the watchdog's
// bound is `connectionTimeoutMs` (300 s) only until the first `ka`; from then it is 2.5 times the longest silence heard
// between two messages, and never under 150 s (2.5 keep-alives), so a dead connection is found within 150 s of its last
// message, not 300 s, and a cadence slower than the page states, up to 150 s, stretches the bound rather than cutting
// the connection (a cadence slower than 150 s would cut it at its first long gap: each loss logs the keep-alives heard
// and the longest silence, so a real cadence shows in the log).
// No client frame keeps the route warm: AppSync bills a ping as an operation (its pricing page, read 2026-12-09:
// "WebSockets operations, like client connection, subscription requests, and ping requests, are considered
// operations"), a recurring cost the owner has not approved.
//
// Every connection's open, close asked for and loss is logged (`cloud.relay_connection_opened`, `_closed`, `_lost`)
// with which socket it is, the close's code and reason, the failure's detail, and its opened, last-heard and longest
// silence times, so a loss is diagnosable from the log alone.
//
// Every wait is bounded (PRINCIPLES §11). Nothing here retries a subscribe (R52). A publish refused as throttled or
// `meter_unavailable` is retried with growing random delays and counted (R41); `capped`, `already_subscribed` and every
// other refusal is handed to its session and never retried.

import type { Logger } from '../log.js';
import type { Schedule } from '../refusal-log/index.js';
import type { FrameKind } from './relay-frames.js';

/**
 * The clock the client runs on: in the daemon the wall clock, a monotonic clock and `timerSchedule`; a fake in tests.
 * `now` is for a time compared with a signed `iat` or `exp`, or written down; `elapsed` is for every interval the plans
 * state as a duration, which a step of the wall clock must not stretch or shrink (CC5's R45; the security review's M2).
 */
export interface RelayClock {
  /** The wall clock, ms since the epoch. */
  now(): number;
  /** A monotonic clock, ms from an arbitrary origin: `performance.now()` in the daemon. */
  elapsed(): number;
  readonly schedule: Schedule;
}

/** A close as the socket tells it (WHATWG's CloseEvent): its code and reason; a fake in a test may give neither. */
export interface SocketClose {
  readonly data?: unknown;
  readonly code?: number;
  readonly reason?: string;
}

/** The part of Node's `WebSocket` the client uses. */
export interface SocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(type: 'open', listener: () => void): void;
  addEventListener(type: 'close', listener: (event: SocketClose) => void): void;
  /** An error's `data` is its detail (relay-websocket.ts's client gives a string). */
  addEventListener(type: 'error', listener: (event: { readonly data?: unknown }) => void): void;
  addEventListener(type: 'message', listener: (event: { readonly data: unknown }) => void): void;
}

export type OpenSocket = (url: string, protocols: string[]) => SocketLike;

/** How long an acknowledgement may take: the connection's, a subscribe's and a publish's. */
const ANSWER_TIMEOUT_MS = 10_000;
/**
 * How long an event of a channel left is still handed to the `late` handler its leaver gave (the stage run
 * stg-mxstckac-a6c4c4, S21): AppSync stops delivering once it has read the `unsubscribe`, and an event already on its way
 * arrives after; the same bound as a request's answer, so an event later than that is AppSync's to have lost.
 */
export const LATE_DELIVERY_MS = ANSWER_TIMEOUT_MS;
/** The most subscription ids a connection remembers having left, or having logged an unrouted event for. */
const UNROUTED_REMEMBERED = 256;

/** Adds `id` to `ids`, forgetting the oldest past UNROUTED_REMEMBERED. */
function remember(ids: Set<string>, id: string): void {
  ids.add(id);
  if (ids.size <= UNROUTED_REMEMBERED) return;
  const [oldest] = ids;
  if (oldest !== undefined) ids.delete(oldest);
}
/** AppSync's own bound on the silence between keep-alives, used until `connection_ack` gives its value. */
const DEFAULT_CONNECTION_TIMEOUT_MS = 300_000;
/** AppSync's keep-alive interval, as its protocol page states it (read 2026-12-09). */
const KEEP_ALIVE_MS = 60_000;
/** The watchdog's bound, as a multiple of the longest silence heard once a `ka` has come (the owner's 2-3x). */
const SILENCE_SHARE = 2.5;
/** The least the watchdog waits once a `ka` has come: 2.5 keep-alives. */
const SILENCE_FLOOR_MS = KEEP_ALIVE_MS * SILENCE_SHARE;
const OPEN = 1;
const ID_BYTES = 12;

/** Why AppSync refused a subscribe or a publish, as far as the client tells them apart. */
export type RefusalCode =
  'capped' | 'already_subscribed' | 'meter_unavailable' | 'throttled' | 'unauthorized' | 'no_answer' | 'lost' | 'other';
/** `accepted`: the events of a publish AppSync's `successful` names, only where its answer took some and not all. */
export type Outcome =
  | { readonly ok: true; readonly accepted?: number }
  | { readonly ok: false; readonly code: RefusalCode; readonly accepted?: number };

/** The codes the namespace handlers refuse with (R48, R52), which AppSync carries in the refusal's errors. */
const HANDLER_CODES: readonly RefusalCode[] = ['capped', 'already_subscribed', 'meter_unavailable'];

/**
 * AppSync's own throttling, by the words of its error type or message: which exact words a throttled publish carries
 * is not documented (the plan's unverified list), so any that say so. Matches `"ThrottlingException"` and
 * `"LimitExceededError"`; rejects `"UnauthorizedException"`.
 * https://regex101.com/?flags=i&regex=throttl%7Climit%20%3Fexceeded%7Ctoo%20many&testString=ThrottlingException
 */
const THROTTLED = /throttl|limit ?exceeded|too many/i;
/**
 * An authorizer's refusal. Matches `"UnauthorizedException"`; rejects `"ThrottlingException"`.
 * https://regex101.com/?flags=i&regex=unauthori%5Bsz%5Ded%7Cforbidden&testString=UnauthorizedException
 */
const UNAUTHORIZED = /unauthori[sz]ed|forbidden/i;

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The refusal's code from AppSync's `errors` (or `failed`) list. */
export function refusalCode(errors: unknown): RefusalCode {
  const words = (Array.isArray(errors) ? errors : [])
    .filter(isRecord)
    .flatMap((error) => [error['errorType'], error['message'], error['code']])
    .filter((word): word is string => typeof word === 'string');
  const handler = HANDLER_CODES.find((code) => words.some((word) => word.includes(code)));
  if (handler !== undefined) return handler;
  if (words.some((word) => THROTTLED.test(word))) return 'throttled';
  return words.some((word) => UNAUTHORIZED.test(word)) ? 'unauthorized' : 'other';
}

/** Which connection a log line is about: the host's doorbell (its sessions ride on it) or a connector's session. */
type SocketRole = 'doorbell' | 'connector';

export interface ConnectionDeps {
  readonly open: OpenSocket;
  readonly clock: RelayClock;
  /** Random bytes, for message ids. */
  readonly random: (size: number) => Buffer;
  /** Where the connection's open, close and loss are logged. */
  readonly logger: Logger;
  /** Which connection this is, for the log's `socket` field. */
  readonly role: SocketRole;
}

/** What a log line of an acknowledged connection carries, besides a loss's own fields. */
interface ConnectionFacts {
  readonly socket: SocketRole;
  readonly openedAt: string;
  readonly lastHeardAt: string;
  readonly openMs: number;
  readonly sinceHeardMs: number;
  readonly longestSilenceMs: number;
  readonly keepAlives: number;
  readonly silenceBoundMs: number;
  readonly subscriptions: number;
  readonly waiting: number;
}

/** How a connection was lost: told to its `onLost` listeners, and logged as `cloud.relay_connection_lost`. */
export interface ConnectionLoss {
  /** `closed`: the socket closed (by AppSync or the route); `silent`: nothing heard within the watchdog's bound. */
  readonly why: 'closed' | 'silent';
  /** The close's code (1006 for a connection that ended with no Close frame), or null when the socket gave none. */
  readonly code: number | null;
  readonly reason: string | null;
  /** The socket's error detail, when it failed before it closed. */
  readonly detail: string | null;
  /** When the handshake was acknowledged, and when AppSync was last heard, ISO 8601. */
  readonly openedAt: string;
  readonly lastHeardAt: string;
  /** Since the acknowledgement, and since AppSync was last heard, ms. */
  readonly openMs: number;
  readonly sinceHeardMs: number;
}

interface Message {
  readonly type: string;
  readonly id?: string;
  readonly event?: unknown;
  readonly errors?: unknown;
  readonly failed?: unknown;
  /** A `publish_success`'s events taken, `{identifier, index}` each. */
  readonly successful?: unknown;
  readonly connectionTimeoutMs?: unknown;
}

function parse(data: unknown): Message | undefined {
  if (typeof data !== 'string') return undefined;
  try {
    const value: unknown = JSON.parse(data);
    return isRecord(value) && typeof value['type'] === 'string' ? (value as unknown as Message) : undefined;
  } catch {
    return undefined;
  }
}

/** A delivered event: AppSync sends each as JSON text; one that is not JSON is passed on as undefined, to be dropped. */
function eventOf(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

/** One WebSocket to the stage's Event API. */
export class RelayConnection {
  private readonly waiting = new Map<string, (message: Message | undefined) => void>();
  private readonly deliveries = new Map<string, (event: unknown) => void>();
  /**
   * Subscription ids an event came for that this connection does not route, logged once each (the stage run
   * stg-mxsuaig2-0c3319: no drop goes unsaid); the ids it left, so the line says which. Each holds at most
   * UNROUTED_REMEMBERED ids, then forgets the oldest.
   */
  private readonly unroutedLogged = new Set<string>();
  private readonly left = new Set<string>();
  /** The `late` handlers of channels left within LATE_DELIVERY_MS, by subscription id. */
  private readonly lateDeliveries = new Map<string, (event: unknown) => void>();
  /** Each subscribed channel's id, for its `unsubscribe`. */
  private readonly subscribed = new Map<string, string>();
  private readonly lostListeners: ((loss: ConnectionLoss) => void)[] = [];
  private cancelWatchdog: (() => void) | undefined;
  /** The bound `connection_ack` named, or AppSync's 300 s until it does. */
  private ackTimeoutMs = DEFAULT_CONNECTION_TIMEOUT_MS;
  private silenceMs = DEFAULT_CONNECTION_TIMEOUT_MS;
  private closed = false;
  /** Set at `connection_ack`: only an acknowledged connection is logged as closed or lost. */
  private acked = false;
  /** When the connection was asked for and acknowledged, and last heard, by the wall clock and the monotonic one. */
  private readonly askedAt: number;
  private openedAt = 0;
  private openedElapsed = 0;
  private heardAt = 0;
  private heardElapsed = 0;
  /** The longest silence between two messages from AppSync, ms, and the keep-alives heard. */
  private longestSilenceMs = 0;
  private keepAlives = 0;
  /** The socket's error detail, kept for the close that follows it. */
  private detail: string | null = null;

  private constructor(
    private readonly socket: SocketLike,
    private readonly hosts: RelayHosts,
    private readonly deps: ConnectionDeps,
  ) {
    this.askedAt = deps.clock.elapsed();
  }

  /** Opens the connection with `token` at the handshake; rejects when AppSync does not acknowledge it within 10 s. */
  static connect(deps: ConnectionDeps, hosts: RelayHosts, token: string): Promise<RelayConnection> {
    const header = Buffer.from(JSON.stringify({ host: hosts.http, Authorization: token }), 'utf8').toString(
      'base64url',
    );
    const socket = deps.open(`wss://${hosts.realtime}/event/realtime`, ['aws-appsync-event-ws', `header-${header}`]);
    return new RelayConnection(socket, hosts, deps).handshake();
  }

  private get httpHost(): string {
    return this.hosts.http;
  }

  private handshake(): Promise<RelayConnection> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const settle = (error: Error | undefined): void => {
        if (settled) return;
        settled = true;
        cancel();
        if (error === undefined) resolve(this);
        else {
          this.close();
          reject(error);
        }
      };
      const cancel = this.deps.clock.schedule(() => {
        settle(new Error('AppSync did not acknowledge the connection within 10 s'));
      }, ANSWER_TIMEOUT_MS);
      this.socket.addEventListener('open', () => {
        this.socket.send(JSON.stringify({ type: 'connection_init' }));
      });
      this.socket.addEventListener('message', (event) => {
        const message = parse(event.data);
        if (message === undefined) return;
        if (settled) {
          this.receive(message);
          return;
        }
        if (message.type === 'connection_ack') {
          this.acknowledged(message.connectionTimeoutMs);
          settle(undefined);
        } else if (message.type === 'connection_error' || message.type === 'error')
          settle(new Error('AppSync refused the connection'));
      });
      // An error's detail is kept for the close that follows it (the WebSocket closes after every error); before the
      // acknowledgement either ends the handshake, its cause in the message.
      this.socket.addEventListener('error', (event) => {
        this.detail = typeof event.data === 'string' ? event.data : this.detail;
        settle(
          new Error(`the connection to AppSync failed before it was acknowledged (${this.detail ?? 'no detail'})`),
        );
      });
      this.socket.addEventListener('close', (event) => {
        settle(
          new Error(`the connection to AppSync closed before it was acknowledged (${closeText(event, this.detail)})`),
        );
        this.lose('closed', event);
      });
    });
  }

  /** `connection_ack`: the connection is open, its bound read, and logged. */
  private acknowledged(timeout: unknown): void {
    if (typeof timeout === 'number' && Number.isFinite(timeout) && timeout > 0) this.ackTimeoutMs = timeout;
    this.silenceMs = this.ackTimeoutMs;
    this.acked = true;
    this.openedAt = this.deps.clock.now();
    this.openedElapsed = this.deps.clock.elapsed();
    this.heardAt = this.openedAt;
    this.heardElapsed = this.openedElapsed;
    this.watch();
    this.deps.logger.info('cloud.relay_connection_opened', {
      socket: this.deps.role,
      realtime: this.hosts.realtime,
      handshakeMs: this.openedElapsed - this.askedAt,
      connectionTimeoutMs: typeof timeout === 'number' ? timeout : null,
      silenceBoundMs: this.silenceMs,
    });
  }

  /** Any message shows the connection is alive: the silence before it measured, and the watchdog set again. */
  private heard(message: Message): void {
    const now = this.deps.clock.elapsed();
    this.longestSilenceMs = Math.max(this.longestSilenceMs, now - this.heardElapsed);
    this.heardElapsed = now;
    this.heardAt = this.deps.clock.now();
    if (message.type === 'ka') this.keepAlives += 1;
    if (this.keepAlives > 0)
      this.silenceMs = Math.min(
        this.ackTimeoutMs,
        Math.max(SILENCE_FLOOR_MS, Math.ceil(this.longestSilenceMs * SILENCE_SHARE)),
      );
    this.watch();
  }

  /** A silence longer than the bound is a lost connection. */
  private watch(): void {
    this.cancelWatchdog?.();
    this.cancelWatchdog = this.deps.clock.schedule(() => {
      this.lose('silent', {});
      this.socket.close();
    }, this.silenceMs);
  }

  private receive(message: Message): void {
    // A connection closed or lost hears nothing more: no watchdog is set again for it.
    if (this.closed) return;
    this.heard(message);
    if (message.type === 'broadcast_error') this.undelivered(message);
    if (message.id === undefined) return;
    if (message.type === 'data') this.deliver(message.id, message.event);
    else this.waiting.get(message.id)?.(message);
  }

  /**
   * An event to its subscription's handler, or a channel left's `late` one; one for neither is logged once for its id,
   * with whether it is one this connection left, never the event.
   */
  private deliver(id: string, event: unknown): void {
    const handler = this.deliveries.get(id) ?? this.lateDeliveries.get(id);
    if (handler !== undefined) {
      handler(eventOf(event));
      return;
    }
    if (this.unroutedLogged.has(id)) return;
    remember(this.unroutedLogged, id);
    this.deps.logger.warn('cloud.relay_event_unrouted', { socket: this.deps.role, left: this.left.has(id) });
  }

  /**
   * AppSync's own word that an event published to a channel this host subscribes to could not be delivered to it (its
   * protocol page, read 2026-12-11): a ring or a tab's frame lost on the way, which nothing else says.
   */
  private undelivered(message: Message): void {
    const errors = (Array.isArray(message.errors) ? message.errors : [])
      .filter(isRecord)
      .map((error) => String(error['errorType']));
    this.deps.logger.warn('cloud.relay_broadcast_error', { socket: this.deps.role, errors });
  }

  /** The times since the acknowledgement and since AppSync was last heard. */
  private times(): Pick<ConnectionLoss, 'openedAt' | 'lastHeardAt' | 'openMs' | 'sinceHeardMs'> {
    const now = this.deps.clock.elapsed();
    return {
      openedAt: new Date(this.openedAt).toISOString(),
      lastHeardAt: new Date(this.heardAt).toISOString(),
      openMs: now - this.openedElapsed,
      sinceHeardMs: now - this.heardElapsed,
    };
  }

  /** What every log line of an acknowledged connection carries: which socket, its times, its silences and its load. */
  private facts(): ConnectionFacts {
    return {
      socket: this.deps.role,
      ...this.times(),
      longestSilenceMs: this.longestSilenceMs,
      keepAlives: this.keepAlives,
      silenceBoundMs: this.silenceMs,
      subscriptions: this.subscribed.size,
      waiting: this.waiting.size,
    };
  }

  /** The connection is lost (closed by AppSync or the route, or silent): logged once, and its listeners told once. */
  private lose(why: ConnectionLoss['why'], event: SocketClose): void {
    if (this.closed) return;
    this.closed = true;
    this.cancelWatchdog?.();
    this.cancelWatchdog = undefined;
    const loss: ConnectionLoss = {
      why,
      code: event.code ?? null,
      reason: event.reason ?? null,
      detail: this.detail,
      ...this.times(),
    };
    // Only an acknowledged connection is lost: one that never was is its handshake's rejection, logged by its caller.
    if (this.acked) {
      const facts = this.facts();
      this.deps.logger.warn('cloud.relay_connection_lost', {
        socket: facts.socket,
        openedAt: facts.openedAt,
        lastHeardAt: facts.lastHeardAt,
        openMs: facts.openMs,
        sinceHeardMs: facts.sinceHeardMs,
        longestSilenceMs: facts.longestSilenceMs,
        keepAlives: facts.keepAlives,
        silenceBoundMs: facts.silenceBoundMs,
        subscriptions: facts.subscriptions,
        waiting: facts.waiting,
        why,
        code: loss.code,
        reason: loss.reason,
        detail: loss.detail,
      });
    }
    const answers = [...this.waiting.values()];
    this.waiting.clear();
    this.deliveries.clear();
    answers.forEach((answer) => {
      answer(undefined);
    });
    this.lostListeners.splice(0).forEach((listener) => {
      listener(loss);
    });
  }

  /** Called once when the connection is lost, closed by AppSync, or silent past its bound; told how. */
  onLost(listener: (loss: ConnectionLoss) => void): void {
    this.lostListeners.push(listener);
  }

  get isOpen(): boolean {
    return !this.closed && this.socket.readyState === OPEN;
  }

  private newId(): string {
    return this.deps.random(ID_BYTES).toString('hex');
  }

  private ask(
    body: Readonly<Record<string, unknown>> & { readonly id: string },
    ok: string,
    events = 0,
  ): Promise<Outcome> {
    if (!this.isOpen) return Promise.resolve({ ok: false, code: 'lost' });
    const { id } = body;
    return new Promise((resolve) => {
      const cancel = this.deps.clock.schedule(() => {
        this.waiting.delete(id);
        resolve({ ok: false, code: 'no_answer' });
      }, ANSWER_TIMEOUT_MS);
      this.waiting.set(id, (message) => {
        cancel();
        this.waiting.delete(id);
        resolve(outcomeOf(message, ok, events));
      });
      this.socket.send(JSON.stringify(body));
    });
  }

  /** Subscribes to `channel` with `token`, once (R52): deliveries go to `onEvent` from AppSync's confirmation. */
  async subscribe(channel: string, token: string, onEvent: (event: unknown) => void): Promise<Outcome> {
    const id = this.newId();
    this.deliveries.set(id, onEvent);
    const outcome = await this.ask(
      { type: 'subscribe', id, channel, authorization: { Authorization: token, host: this.httpHost } },
      'subscribe_success',
    );
    if (outcome.ok) this.subscribed.set(channel, id);
    else this.deliveries.delete(id);
    return outcome;
  }

  /**
   * Leaves a channel's subscription, unanswered: nothing more is delivered to its handler. An event of it that arrives
   * within LATE_DELIVERY_MS goes to `late`, when given, so its leaver can say it came; then it goes nowhere.
   */
  unsubscribe(channel: string, late?: (event: unknown) => void): void {
    const id = this.subscribed.get(channel);
    if (id === undefined) return;
    this.subscribed.delete(channel);
    this.deliveries.delete(id);
    remember(this.left, id);
    if (late !== undefined) {
      this.lateDeliveries.set(id, late);
      this.deps.clock.schedule(() => {
        this.lateDeliveries.delete(id);
      }, LATE_DELIVERY_MS);
    }
    if (this.isOpen) this.socket.send(JSON.stringify({ type: 'unsubscribe', id }));
  }

  publish(channel: string, events: readonly string[], token: string): Promise<Outcome> {
    return this.ask(
      {
        type: 'publish',
        id: this.newId(),
        channel,
        events,
        authorization: { Authorization: token, host: this.httpHost },
      },
      'publish_success',
      events.length,
    );
  }

  /** Closes the socket, logged when it was open; the lost listeners are not called for a close asked for. */
  close(): void {
    if (this.closed) return;
    if (this.acked) {
      const facts = this.facts();
      this.deps.logger.info('cloud.relay_connection_closed', {
        socket: facts.socket,
        openedAt: facts.openedAt,
        lastHeardAt: facts.lastHeardAt,
        openMs: facts.openMs,
        sinceHeardMs: facts.sinceHeardMs,
        longestSilenceMs: facts.longestSilenceMs,
        keepAlives: facts.keepAlives,
        silenceBoundMs: facts.silenceBoundMs,
        subscriptions: facts.subscriptions,
        waiting: facts.waiting,
      });
    }
    this.closed = true;
    this.lostListeners.length = 0;
    this.cancelWatchdog?.();
    this.socket.close();
  }
}

/** A close's code and reason, and the error before it, for a handshake's rejection. */
function closeText(event: SocketClose, detail: string | null): string {
  return `code ${event.code === undefined ? 'none' : String(event.code)}, reason ${JSON.stringify(event.reason ?? '')}, detail ${detail ?? 'none'}`;
}

/** A subscribe's or a publish's answer as an outcome; `events` is how many events a publish carried. */
function outcomeOf(message: Message | undefined, ok: string, events: number): Outcome {
  if (message === undefined) return { ok: false, code: 'lost' };
  if (message.type !== ok) return { ok: false, code: refusalCode(message.errors) };
  const named = Array.isArray(message.successful) ? message.successful.length : undefined;
  if (Array.isArray(message.failed) && message.failed.length > 0) {
    const code = refusalCode(message.failed);
    return named === undefined || named === 0 ? { ok: false, code } : { ok: false, code, accepted: named };
  }
  const accepted = named ?? events;
  return accepted < events ? { ok: true, accepted } : { ok: true };
}

/** The Event API's two names, as the mint gave them (R23). */
export interface RelayHosts {
  readonly http: string;
  readonly realtime: string;
}

/** The most publish requests a connection sends in any second, shared by its sessions in turn (R41). */
export const REQUESTS_PER_SECOND = 20;
/** The most frames of one session in one request: AppSync's batch limit. */
export const FRAMES_PER_REQUEST = 5;
const FIRST_CEILING_MS = 250;
const MAX_CEILING_MS = 8_000;
/** The attempts a request gets before its frames follow their kinds' rule for a full queue (R41). */
const MAX_ATTEMPTS = 6;
/** The frames of one kind a session keeps waiting before its rule for a full queue applies. */
const QUEUE_PER_KIND = 5;
/** The refusals a request is tried again after (R41). */
const RETRIED: ReadonlySet<RefusalCode> = new Set(['throttled', 'meter_unavailable']);
const MS_PER_SECOND = 1_000;
const DOUBLING = 2;

/** The ceiling of the random delay before attempt `attempt + 1`, after `attempt` failures (R41). */
export function retryCeilingMs(attempt: number): number {
  return Math.min(MAX_CEILING_MS, FIRST_CEILING_MS * DOUBLING ** (attempt - 1));
}

/** How one publish request of a session ended, for its log. */
export interface PublishReport {
  /** Its frames' kinds, in the order they were sent. */
  readonly kinds: readonly string[];
  /** The frames AppSync took: all of an accepted request's and none of a refused one's, unless its answer named others. */
  readonly accepted: number;
  /** The refusal, or null for an accepted request. */
  readonly code: RefusalCode | null;
  readonly attempt: number;
  /** From its send to its answer. */
  readonly ms: number;
  /** Whether a refused request's frames are lost; false when it will be tried again. */
  readonly dropped: boolean;
}

/** A session's place in the scheduler: its channel, its current token, and what to do when its publishing ends. */
export interface Lane {
  readonly channel: string;
  token(): string;
  /** A refusal that is not retried, or a frame whose kind closes the session when its queue is full. */
  stop(code: RefusalCode | 'queue_full'): void;
  /** Told of each of its requests as it is sent. */
  asked?(): void;
  /** Told how each of its requests ended, one answered after the session was taken out among them. */
  answered?(report: PublishReport): void;
  /** Told the events a request carried once nothing more is done with them: AppSync took them, or they were given up. */
  settled?(events: readonly string[]): void;
}

export interface LaneHandle {
  /** Queues one sealed frame of `kind`; false when the kind's rule for a full queue closed the session. */
  enqueue(kind: FrameKind, event: string): boolean;
  /** The frames of `kind` queued and not yet sent in a request. */
  waiting(kind: string): number;
  /** Takes the session out: its waiting frames are dropped and it is never served again. */
  remove(): void;
}

/** What the scheduler counts: retries and frames dropped. */
export interface SchedulerCounts {
  retried: number;
  dropped: number;
}

export interface SchedulerDeps {
  readonly clock: RelayClock;
  /** A number in [0, 1): `Math.random` in the daemon, a seeded one in tests. */
  readonly random: () => number;
  readonly publish: (channel: string, events: readonly string[], token: string) => Promise<Outcome>;
}

interface Waiting {
  readonly kind: FrameKind;
  readonly event: string;
}

interface LaneState {
  readonly lane: Lane;
  readonly queue: Waiting[];
}

/**
 * The connection's one publish budget (R41): at most 20 requests in any second, each up to 5 frames of one session,
 * the sessions served in turn, one request in flight for a session at a time; a retry is one of the second's 20 too.
 */
export class PublishScheduler {
  private readonly lanes: LaneState[] = [];
  private readonly busy = new Set<LaneState>();
  private readonly removed = new Set<LaneState>();
  private sentAt: number[] = [];
  private turn = 0;
  private waking = false;
  readonly counts: SchedulerCounts = { retried: 0, dropped: 0 };

  constructor(private readonly deps: SchedulerDeps) {}

  add(lane: Lane): LaneHandle {
    const state: LaneState = { lane, queue: [] };
    this.lanes.push(state);
    return {
      enqueue: (kind, event) => this.enqueue(state, kind, event),
      waiting: (kind) => state.queue.filter((each) => each.kind.kind === kind).length,
      remove: () => {
        this.counts.dropped += state.queue.length;
        state.queue.length = 0;
        this.takeOut(state);
      },
    };
  }

  private takeOut(state: LaneState): void {
    if (this.removed.has(state)) return;
    this.removed.add(state);
    this.busy.delete(state);
    this.lanes.splice(this.lanes.indexOf(state), 1);
  }

  private enqueue(state: LaneState, kind: FrameKind, event: string): boolean {
    if (this.removed.has(state)) return false;
    const sameKind = state.queue.filter((each) => each.kind.kind === kind.kind);
    const oldest = sameKind[0];
    if (sameKind.length >= (kind.queue ?? QUEUE_PER_KIND) && oldest !== undefined) {
      if (kind.whenFull === 'close') {
        state.lane.stop('queue_full');
        return false;
      }
      state.queue.splice(state.queue.indexOf(oldest), 1);
      this.counts.dropped += 1;
      // Given up, so a page that asks for it is answered (relay-sessions.ts).
      state.lane.settled?.([oldest.event]);
    }
    state.queue.push({ kind, event });
    this.pump();
    return true;
  }

  /** The requests sent in the last second, as of now. */
  private recent(): number {
    const now = this.deps.clock.elapsed();
    this.sentAt = this.sentAt.filter((at) => at > now - MS_PER_SECOND);
    return this.sentAt.length;
  }

  /** The wait until the budget next has room, ms. */
  private untilRoom(): number {
    const now = this.deps.clock.elapsed();
    return Math.max(1, (this.sentAt[0] ?? now) + MS_PER_SECOND - now);
  }

  /** Sends what the budget allows now, and wakes again when it next allows more. */
  private pump(): void {
    if (this.recent() < REQUESTS_PER_SECOND) {
      const next = this.nextLane();
      if (next === undefined) return;
      this.sentAt.push(this.deps.clock.elapsed());
      void this.send(next, next.queue.splice(0, FRAMES_PER_REQUEST), 1);
      this.pump();
      return;
    }
    if (this.waking) return;
    this.waking = true;
    this.deps.clock.schedule(() => {
      this.waking = false;
      this.pump();
    }, this.untilRoom());
  }

  /** The next session in turn that has frames waiting and nothing in flight. */
  private nextLane(): LaneState | undefined {
    const count = this.lanes.length;
    const order = Array.from({ length: count }, (_, step) => (this.turn + step) % count);
    const index = order.find((each) => {
      const state = this.lanes[each];
      return state !== undefined && !this.busy.has(state) && state.queue.length > 0;
    });
    if (index === undefined) return undefined;
    this.turn = (index + 1) % count;
    return this.lanes[index];
  }

  private async send(state: LaneState, frames: readonly Waiting[], attempt: number): Promise<void> {
    this.busy.add(state);
    const at = this.deps.clock.elapsed();
    state.lane.asked?.();
    const outcome = await this.deps.publish(
      state.lane.channel,
      frames.map((frame) => frame.event),
      state.lane.token(),
    );
    const removed = this.removed.has(state);
    const again = !outcome.ok && !removed && attempt < MAX_ATTEMPTS && RETRIED.has(outcome.code);
    state.lane.answered?.({
      kinds: frames.map((frame) => frame.kind.kind),
      accepted: outcome.accepted ?? (outcome.ok ? frames.length : 0),
      code: outcome.ok ? null : outcome.code,
      attempt,
      ms: this.deps.clock.elapsed() - at,
      dropped: !outcome.ok && !again,
    });
    if (!again) state.lane.settled?.(frames.map((frame) => frame.event));
    if (removed) return;
    if (outcome.ok) {
      this.busy.delete(state);
      this.pump();
      return;
    }
    if (RETRIED.has(outcome.code)) {
      this.retry(state, frames, attempt);
      return;
    }
    if (outcome.code === 'no_answer') {
      // Nothing is known of it: AppSync may have taken it, and its answer been lost on a connection that lives. The frames
      // are given up and the session goes on; its page asks for what never came (the web plan live-resilience R18).
      this.giveUp(state, frames, outcome.code);
      return;
    }
    this.counts.dropped += frames.length;
    this.busy.delete(state);
    state.lane.stop(outcome.code);
  }

  /** Frames that will not be sent: the session goes on without them, unless one is of a kind it cannot do without. */
  private giveUp(state: LaneState, frames: readonly Waiting[], why: 'no_answer' | 'queue_full'): void {
    this.counts.dropped += frames.length;
    this.busy.delete(state);
    if (frames.some((frame) => frame.kind.whenFull === 'close')) state.lane.stop(why);
    else this.pump();
  }

  /** A throttled or `meter_unavailable` request, retried after a random delay under a doubling ceiling (R41). */
  private retry(state: LaneState, frames: readonly Waiting[], attempt: number): void {
    if (attempt >= MAX_ATTEMPTS) {
      this.giveUp(state, frames, 'queue_full');
      return;
    }
    this.counts.retried += 1;
    const delay = Math.floor(this.deps.random() * retryCeilingMs(attempt));
    this.deps.clock.schedule(() => {
      this.inBudget(() => {
        if (!this.removed.has(state)) void this.send(state, frames, attempt + 1);
      });
    }, delay);
  }

  /** Runs `send` as one of the second's 20 requests (R41): now if one is free, else as soon as one is. */
  private inBudget(send: () => void): void {
    if (this.recent() < REQUESTS_PER_SECOND) {
      this.sentAt.push(this.deps.clock.elapsed());
      send();
      return;
    }
    this.deps.clock.schedule(() => {
      this.inBudget(send);
    }, this.untilRoom());
  }
}
