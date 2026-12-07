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
// Every wait is bounded (PRINCIPLES §11). Nothing here retries a subscribe (R52). A publish refused as throttled or
// `meter_unavailable` is retried with growing random delays and counted (R41); `capped`, `already_subscribed` and every
// other refusal is handed to its session and never retried.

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

/** The part of Node's `WebSocket` the client uses. */
export interface SocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(type: 'open' | 'close' | 'error', listener: () => void): void;
  addEventListener(type: 'message', listener: (event: { readonly data: unknown }) => void): void;
}

export type OpenSocket = (url: string, protocols: string[]) => SocketLike;

/** How long an acknowledgement may take: the connection's, a subscribe's and a publish's. */
const ANSWER_TIMEOUT_MS = 10_000;
/** AppSync's own bound on the silence between keep-alives, used until `connection_ack` gives its value. */
const DEFAULT_CONNECTION_TIMEOUT_MS = 300_000;
const OPEN = 1;
const ID_BYTES = 12;

/** Why AppSync refused a subscribe or a publish, as far as the client tells them apart. */
export type RefusalCode =
  'capped' | 'already_subscribed' | 'meter_unavailable' | 'throttled' | 'unauthorized' | 'no_answer' | 'lost' | 'other';
export type Outcome = { readonly ok: true } | { readonly ok: false; readonly code: RefusalCode };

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

export interface ConnectionDeps {
  readonly open: OpenSocket;
  readonly clock: RelayClock;
  /** Random bytes, for message ids. */
  readonly random: (size: number) => Buffer;
}

interface Message {
  readonly type: string;
  readonly id?: string;
  readonly event?: unknown;
  readonly errors?: unknown;
  readonly failed?: unknown;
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
  /** Each subscribed channel's id, for its `unsubscribe`. */
  private readonly subscribed = new Map<string, string>();
  private readonly lostListeners: (() => void)[] = [];
  private cancelWatchdog: (() => void) | undefined;
  private silenceMs = DEFAULT_CONNECTION_TIMEOUT_MS;
  private closed = false;

  private constructor(
    private readonly socket: SocketLike,
    private readonly httpHost: string,
    private readonly deps: ConnectionDeps,
  ) {}

  /** Opens the connection with `token` at the handshake; rejects when AppSync does not acknowledge it within 10 s. */
  static connect(deps: ConnectionDeps, hosts: RelayHosts, token: string): Promise<RelayConnection> {
    const header = Buffer.from(JSON.stringify({ host: hosts.http, Authorization: token }), 'utf8').toString(
      'base64url',
    );
    const socket = deps.open(`wss://${hosts.realtime}/event/realtime`, ['aws-appsync-event-ws', `header-${header}`]);
    return new RelayConnection(socket, hosts.http, deps).handshake();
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
          const timeout = message.connectionTimeoutMs;
          if (typeof timeout === 'number' && Number.isFinite(timeout) && timeout > 0) this.silenceMs = timeout;
          this.touch();
          settle(undefined);
        } else if (message.type === 'connection_error' || message.type === 'error')
          settle(new Error('AppSync refused the connection'));
      });
      const lost = (): void => {
        settle(new Error('the connection to AppSync closed before it was acknowledged'));
        this.lose();
      };
      this.socket.addEventListener('close', lost);
      this.socket.addEventListener('error', lost);
    });
  }

  /** Any message shows the connection is alive; a silence longer than its bound is a lost connection. */
  private touch(): void {
    this.cancelWatchdog?.();
    this.cancelWatchdog = this.deps.clock.schedule(() => {
      this.lose();
      this.socket.close();
    }, this.silenceMs);
  }

  private receive(message: Message): void {
    this.touch();
    if (message.id === undefined) return;
    if (message.type === 'data') this.deliveries.get(message.id)?.(eventOf(message.event));
    else this.waiting.get(message.id)?.(message);
  }

  private lose(): void {
    this.closed = true;
    this.cancelWatchdog?.();
    this.cancelWatchdog = undefined;
    const answers = [...this.waiting.values()];
    this.waiting.clear();
    this.deliveries.clear();
    answers.forEach((answer) => {
      answer(undefined);
    });
    this.lostListeners.splice(0).forEach((listener) => {
      listener();
    });
  }

  /** Called once when the connection is lost, closed by AppSync, or silent past its bound. */
  onLost(listener: () => void): void {
    this.lostListeners.push(listener);
  }

  get isOpen(): boolean {
    return !this.closed && this.socket.readyState === OPEN;
  }

  private newId(): string {
    return this.deps.random(ID_BYTES).toString('hex');
  }

  private ask(body: Readonly<Record<string, unknown>> & { readonly id: string }, ok: string): Promise<Outcome> {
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
        resolve(outcomeOf(message, ok));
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

  /** Leaves a channel's subscription, unanswered: nothing more is delivered for it. */
  unsubscribe(channel: string): void {
    const id = this.subscribed.get(channel);
    if (id === undefined) return;
    this.subscribed.delete(channel);
    this.deliveries.delete(id);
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
    );
  }

  /** Closes the socket; the lost listeners are not called for a close asked for. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.lostListeners.length = 0;
    this.cancelWatchdog?.();
    this.socket.close();
  }
}

/** A subscribe's or a publish's answer as an outcome. */
function outcomeOf(message: Message | undefined, ok: string): Outcome {
  if (message === undefined) return { ok: false, code: 'lost' };
  if (message.type !== ok) return { ok: false, code: refusalCode(message.errors) };
  if (Array.isArray(message.failed) && message.failed.length > 0)
    return { ok: false, code: refusalCode(message.failed) };
  return { ok: true };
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
const MS_PER_SECOND = 1_000;
const DOUBLING = 2;

/** The ceiling of the random delay before attempt `attempt + 1`, after `attempt` failures (R41). */
export function retryCeilingMs(attempt: number): number {
  return Math.min(MAX_CEILING_MS, FIRST_CEILING_MS * DOUBLING ** (attempt - 1));
}

/** A session's place in the scheduler: its channel, its current token, and what to do when its publishing ends. */
export interface Lane {
  readonly channel: string;
  token(): string;
  /** A refusal that is not retried, or a frame whose kind closes the session when its queue is full. */
  stop(code: RefusalCode | 'queue_full'): void;
}

export interface LaneHandle {
  /** Queues one sealed frame of `kind`; false when the kind's rule for a full queue closed the session. */
  enqueue(kind: FrameKind, event: string): boolean;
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
    if (sameKind.length >= QUEUE_PER_KIND && oldest !== undefined) {
      if (kind.whenFull === 'close') {
        state.lane.stop('queue_full');
        return false;
      }
      state.queue.splice(state.queue.indexOf(oldest), 1);
      this.counts.dropped += 1;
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
    const outcome = await this.deps.publish(
      state.lane.channel,
      frames.map((frame) => frame.event),
      state.lane.token(),
    );
    if (this.removed.has(state)) return;
    if (outcome.ok) {
      this.busy.delete(state);
      this.pump();
      return;
    }
    if (outcome.code === 'throttled' || outcome.code === 'meter_unavailable') {
      this.retry(state, frames, attempt);
      return;
    }
    this.counts.dropped += frames.length;
    this.busy.delete(state);
    state.lane.stop(outcome.code);
  }

  /** A throttled or `meter_unavailable` request, retried after a random delay under a doubling ceiling (R41). */
  private retry(state: LaneState, frames: readonly Waiting[], attempt: number): void {
    if (attempt >= MAX_ATTEMPTS) {
      this.counts.dropped += frames.length;
      this.busy.delete(state);
      if (frames.some((frame) => frame.kind.whenFull === 'close')) state.lane.stop('queue_full');
      else this.pump();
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
