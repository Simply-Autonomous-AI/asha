// The connector's session client (the web plan cloud-connect-inference.md, R35, R46–R50; A17): the tab's side of a
// Cloud Connect 2 session, opened with the connector token, which carries each request of the local endpoint
// (server.ts) to the paired server as `inf_req` and `inf_part` frames and writes its `inf_out` items back.
//
// A start, in the tab's order (the website's `auth-src/console/live/session.ts`): `POST …/session` for a tab token;
// one AppSync connection; a subscription to the session's `out`; a fresh P-256 pair; `POST …/session/ring` with its
// public key; then 6 seconds for a `hello` that verifies against the paired server's key (relay-crypto.ts's
// `acceptHello`). Each mint call is bounded at 10 s and each start at 26 s, so three starts end within 78 s (R48). The
// first frame is `open`, naming the lost session it replaces, if any (R49).
//
// Live: a heartbeat every 60 s with the current token, the token renewed at 240 s, and `bye` 600 s after the last
// request ended with none in flight (R49). Frames leave in order, each when its kind's bucket has a token (a `KindRates`
// with no tolerance), at most 5 to a publish, one publish at a time. The host's frames are opened under the host-to-tab
// key with the `out` path as authenticated data, in the 64-counter window, and of the inference session's kinds; one over
// its kind's rate waits its turn in a `RateHold` (relay-hold.ts), never dropped, since the host's publish scheduler
// lands frames it sent at their rate together when a publish is slow or retried (the web plan's R20 as amended
// 2026-12-06), `inf_out` and `inf_state` in one line in the order they came, so an `inf_state` off never cuts a held
// answer short, and more of a kind waiting than its `holdLimit` with the 90 s silence ends the session, logged
// `connector.frames_flooded`; a frame whose reading throws ends it too, logged `connector.frame_failed`. The third that fails authentication, or 90 s without an authentic one, ends it too.
//
// Every refusal R48 names is answered to the tool at once, as data; nothing here retries what the mint refused. The
// log holds, for a request, only its id, model, status, duration and bytes each way (R50).
//
// A session lost (its connection dropped, logged `cloud.relay_connection_lost` with the close's code, or the host silent,
// or any other loss) is logged `connector.session_lost`, and a session ended for any other reason
// `connector.session_ended`. A request none of whose frames had been handed to a publish when its session was lost never
// reached the host, so it is carried to a new session, opened at once (the owner, 2026-12-09: "resilient to connections
// dropping and should reestablish them when they are needed"), at most twice (`MAX_MOVES`, within the three rings a
// minute R48 allows), logged `connector.request_moved`; a request any frame of which went to a publish may have reached
// the host, and is answered 502 `session_lost`, never sent twice.

import type { Logger } from '../daemon/log.js';
import { byCodeUnit } from '../shared/order.js';
import { hstOfHostId } from '../daemon/cloud/relay-api.js';
import {
  acceptHello,
  openEnvelope,
  readEnvelope,
  ReplayWindow,
  seal,
  type DirectionKeys,
  type HostSessionKey,
  type RelayStage,
} from '../daemon/cloud/relay-crypto.js';
import {
  KindRates,
  RECEIVE_TOLERANCE,
  kindIn,
  readInferenceSessionHostFrame,
  writeTabFrame,
  type ConnectorFrame,
  type FrameKind,
  type InferenceSessionHostFrame,
} from '../daemon/cloud/relay-frames.js';
import type { InferenceItem } from '../daemon/cloud/inference-frames.js';
import { RateHold } from '../daemon/cloud/relay-hold.js';
import { sessionTag } from '../daemon/cloud/relay-sessions.js';
import { retryCeilingMs, type Outcome, type RelayClock, type RelayHosts } from '../daemon/cloud/relay-socket.js';
import type { ConnectorAnswer, ConnectorApi, SessionGrant } from './api.js';
import type { InferenceLink, LinkSink } from './server.js';
import type { ConnectorRecord } from './store.js';

/** R48: each mint call. */
const MINT_CALL_MS = 10_000;
/** R48: the wait for a `hello` once the ring is answered. */
export const HELLO_WAIT_MS = 6_000;
/** R48: one start's whole bound, its two mint calls and its `hello`; three are 78 s. */
const START_MS = 2 * MINT_CALL_MS + HELLO_WAIT_MS;
const START_ATTEMPTS = 3;
/** R48: the rings in any minute. */
const RINGS_PER_MINUTE = 3;
/** R49. */
const HEARTBEAT_MS = 60_000;
const RENEW_MS = 240_000;
const IDLE_MS = 600_000;
/** R48: a request with no item for this long ends 504. */
const ITEM_SILENCE_MS = 150_000;
/** The tab's own bound on the host's silence: its heartbeat_ack comes every 60 s. */
const HOST_SILENCE_MS = 90_000;
/** R49: the connector token is renewed when it has less than this left. */
const CONNECTOR_RENEW_UNDER_MS = 604_800_000;
const AUTH_FAILURES_TO_END = 3;
/** R45: a body's pieces. */
const PIECE_BYTES = 98_304;
const FRAMES_PER_PUBLISH = 5;
const MAX_PUBLISH_ATTEMPTS = 6;
const REQUEST_ID_BYTES = 8;
/** The new sessions a request that never reached the host is carried to, at most: with its first, R48's three rings. */
export const MAX_MOVES = 2;
const RETRY_AFTER_S = 5;
const MINUTE_MS = 60_000;
const MS_PER_SECOND = 1_000;
const HTTP = { unauthorized: 401, tooMany: 429, badGateway: 502, unavailable: 503, timeout: 504 } as const;

/** The live connection the session uses: relay-socket.ts's `RelayConnection`, a fake in the tests. */
export type SessionConnection = Pick<
  import('../daemon/cloud/relay-socket.js').RelayConnection,
  'subscribe' | 'unsubscribe' | 'publish' | 'onLost' | 'close' | 'isOpen'
>;

export interface SessionDeps {
  /** The paired record as it stands: a renewed connector token replaces it through `saveRecord`. */
  readonly record: () => ConnectorRecord;
  readonly saveRecord: (record: ConnectorRecord) => Promise<void>;
  readonly api: Pick<ConnectorApi, 'start' | 'ring' | 'renew' | 'renewConnector'>;
  /** One AppSync connection, opened with the session's token (relay-socket.ts's `RelayConnection.connect`). */
  readonly connect: (hosts: RelayHosts, token: string) => Promise<SessionConnection>;
  readonly clock: RelayClock;
  readonly random: (size: number) => Buffer;
  /** A fresh P-256 pair per session (R35); the vectors' fixed one in a test. */
  readonly newKey: () => HostSessionKey;
  readonly log: Logger;
}

/** A failure as the tool sees it (R48). */
interface Answer {
  readonly status: number;
  readonly code: string;
  readonly message: string;
  readonly retryAfter?: number;
}

const ANSWERS = {
  revoked: {
    status: HTTP.unauthorized,
    code: 'connector_revoked',
    message: 'the cloud has revoked this connector: run asha --connector forget, then asha --connector pair',
  },
  connectorsOff: {
    status: HTTP.unavailable,
    code: 'connectors_off',
    message: "this stage's cloud offers no connectors",
  },
  relayOff: { status: HTTP.unavailable, code: 'relay_off', message: "this stage's live relay is off" },
  inferenceOff: {
    status: HTTP.unavailable,
    code: 'inference_off',
    message: 'remote inference is off on the server: asha --cloud inference on, run there, switches it on',
  },
  notResponding: {
    status: HTTP.unavailable,
    code: 'server_not_responding',
    message: 'the server did not answer three session starts',
    retryAfter: RETRY_AFTER_S,
  },
  lost: { status: HTTP.badGateway, code: 'session_lost', message: 'the session with the server was lost' },
  badAnswer: { status: HTTP.badGateway, code: 'bad_answer', message: "the server's answer was not of its form" },
  timeout: {
    status: HTTP.timeout,
    code: 'server_timeout',
    message: 'the server sent nothing for this request for 150 seconds',
  },
} as const satisfies Record<string, Answer>;

function capped(until: number, now: number): Answer {
  return {
    status: HTTP.tooMany,
    code: 'capped',
    message: `the live budget is used up; it resumes at ${new Date(until).toISOString()}`,
    retryAfter: Math.max(1, Math.ceil((until - now) / MS_PER_SECOND)),
  };
}

/** The next 00:00 UTC: when a publish refused `capped` resumes (Cloud Connect 2's cap). */
function nextUtcMidnight(now: number): number {
  const day = new Date(now);
  return Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() + 1);
}

/** The claims the tab side reads of its tab token, unverified (the mint gave it over TLS; the host verifies it). */
interface TabClaims {
  readonly stage: RelayStage;
  readonly acct: string;
  readonly hst: string;
  readonly sid: string;
  readonly cal: string;
}

/**
 * 40 lower-case hex characters, an `acct` or a `cal`. Matches 40 `"a"`s; rejects 39 and `"A"`.
 * https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B40%7D%24&testString=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
 */
const HEX40 = /^[0-9a-f]{40}$/;
/**
 * 32 lower-case hex characters, an `hst` or a `sid`. Matches 32 `"0"`s; rejects 31 and `"A"`.
 * https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B32%7D%24&testString=00000000000000000000000000000000
 */
const HEX32 = /^[0-9a-f]{32}$/;
const TAB_CLAIM_KEYS = 'acct,aud,cal,exp,hst,iat,rol,sid,stg';
const SEGMENTS = 3;

/** The claims of a tab token for this server (R2's form), or undefined: such a token is never sent anywhere. */
export function readTabClaims(token: string, hostId: string): TabClaims | undefined {
  const parts = token.split('.');
  if (parts.length !== SEGMENTS) return undefined;
  let claims: unknown;
  try {
    claims = JSON.parse(Buffer.from(parts[1] ?? '', 'base64url').toString('utf8'));
  } catch {
    return undefined;
  }
  if (typeof claims !== 'object' || claims === null || Array.isArray(claims)) return undefined;
  const record = claims as Readonly<Record<string, unknown>>;
  const { acct, hst, sid, cal, stg, iat, exp } = record;
  const ok =
    Object.keys(record).sort(byCodeUnit).join(',') === TAB_CLAIM_KEYS &&
    record['aud'] === 'sa-relay' &&
    record['rol'] === 'tab' &&
    (stg === 'beta' || stg === 'prod') &&
    typeof acct === 'string' &&
    HEX40.test(acct) &&
    typeof cal === 'string' &&
    HEX40.test(cal) &&
    typeof sid === 'string' &&
    HEX32.test(sid) &&
    typeof hst === 'string' &&
    hst === hstOfHostId(hostId) &&
    Number.isSafeInteger(iat) &&
    Number.isSafeInteger(exp);
  return ok ? { stage: stg, acct, hst, sid, cal } : undefined;
}

const outChannel = (claims: TabClaims): string => `/out/${claims.acct}/${claims.hst}/${claims.sid}`;
const inChannel = (claims: TabClaims): string => `/in/${claims.acct}/${claims.hst}/${claims.sid}`;

/** One request of the tool's, from its first frame to its end item. */
interface Request {
  readonly id: string;
  readonly op: 'chat' | 'models';
  readonly body: Buffer;
  readonly sink: LinkSink;
  readonly model: string | null;
  readonly startedAt: number;
  /** The next item's `n`. */
  next: number;
  headed: boolean;
  status: number | null;
  bytesOut: number;
  /** On the live session's `in`: an `inf_cancel` is owed when it ends early. */
  sent: boolean;
  /** A frame of it was handed to a publish: it may have reached the host, so it is never sent again. */
  left: boolean;
  /** The new sessions it has been carried to (MAX_MOVES). */
  moves: number;
  cancelSilence: () => void;
}

/** Why a session ended, for the log. */
type EndWhy =
  | 'connection_lost'
  | 'host_silent'
  | 'auth_failures'
  | 'flooded'
  | 'frame_failed'
  | 'renew_failed'
  | 'publish_refused'
  | 'inference_off'
  | 'idle'
  | 'closed';

/** How a session ends: `bye` said or not, lost (named `replaces` by the next) or not, why, and the close's code. */
interface EndHow {
  readonly bye: boolean;
  readonly lost: boolean;
  readonly why: EndWhy;
  readonly code?: number | null;
}

/** A live session: its connection, token, keys and timers. */
interface Live {
  readonly connection: SessionConnection;
  readonly claims: TabClaims;
  readonly keys: DirectionKeys;
  token: string;
  counter: number;
  readonly window: ReplayWindow;
  /** The host's authentic frames over their kind's rate, each read when its turn comes (R20 as amended 2026-12-06). */
  readonly hold: RateHold<InferenceSessionHostFrame>;
  readonly sending: KindRates;
  /** Frames waiting to be published, each with the request it carries, if any. */
  readonly queue: { readonly kind: FrameKind; readonly event: string; readonly request?: string }[];
  /** When it went live, and when the host was last heard (an authentic frame), by the session's clock. */
  readonly openedAt: number;
  heardAt: number;
  publishing: boolean;
  authFailures: number;
  ended: boolean;
  /** How it ended, once it has: a request that reaches it after is moved only when it was lost, else given its answer. */
  endedAs: { readonly answer: Answer; readonly lost: boolean } | undefined;
  readonly timers: Set<() => void>;
  silence: (() => void) | undefined;
}

type StartOutcome = { readonly ok: true; readonly live: Live } | { readonly ok: false; readonly answer: Answer };

/** A start that failed but may be tried again, or the answer that ends every start (R48). */
type Attempt = StartOutcome | { readonly ok: false; readonly again: string };

/** Why a mint call failed, for the log: its detail, its kind, or its bound. */
function whyOf(answer: ConnectorAnswer<unknown> | undefined): string {
  if (answer === undefined) return 'no answer within 10 s';
  return 'detail' in answer ? answer.detail : answer.kind;
}

/** The model a chat body names, for the log line only (R50); null for anything else. */
function modelOf(op: 'chat' | 'models', body: Buffer): string | null {
  if (op !== 'chat') return null;
  try {
    const parsed: unknown = JSON.parse(body.toString('utf8'));
    const model =
      typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>)['model'] : undefined;
    return typeof model === 'string' ? model : null;
  } catch {
    return null;
  }
}

/** The connector's link to its paired server (InferenceLink): one session at a time, opened on demand. */
export class ConnectorSession implements InferenceLink {
  private live: Live | undefined;
  private starting: Promise<StartOutcome> | undefined;
  /** The session lost last, which the next one names as `replaces` (R49). */
  private lostSid: string | undefined;
  private readonly requests = new Map<string, Request>();
  private readonly rings: number[] = [];
  private cancelIdle: (() => void) | undefined;
  /** What the session dropped, for the tests and the log. */
  readonly counts = { badHellos: 0, badFrames: 0, replayed: 0, authFailures: 0 };

  constructor(private readonly deps: SessionDeps) {}

  private now(): number {
    return this.deps.clock.now();
  }

  request(op: 'chat' | 'models', body: Buffer, sink: LinkSink, signal: AbortSignal): void {
    if (signal.aborted) return;
    const id = this.deps.random(REQUEST_ID_BYTES).toString('hex');
    const request: Request = {
      id,
      op,
      body,
      sink,
      model: modelOf(op, body),
      startedAt: this.now(),
      next: 0,
      headed: false,
      status: null,
      bytesOut: 0,
      sent: false,
      left: false,
      moves: 0,
      cancelSilence: () => undefined,
    };
    this.requests.set(id, request);
    this.cancelIdle?.();
    this.cancelIdle = undefined;
    this.armSilence(request);
    signal.addEventListener('abort', () => {
      this.cancel(request);
    });
    this.dispatch(request);
  }

  /** Sends a request on the live session, opening one when none is. */
  private dispatch(request: Request): void {
    void this.ensureLive().then((outcome) => {
      if (!this.requests.has(request.id)) return;
      if (!outcome.ok) {
        this.finish(request, outcome.answer);
        return;
      }
      const ended = outcome.live.endedAs;
      if (ended !== undefined) {
        // Ended between its start and this turn, nothing of the request sent: carried on when the session was lost
        // as such, as `end` carries its own; else given the answer the session ended with (a cap, inference off).
        if (ended.lost && ended.answer === ANSWERS.lost) this.move([request], outcome.live, ended.answer);
        else this.finish(request, ended.answer);
        return;
      }
      this.sendRequest(outcome.live, request);
    });
  }

  /** Closes the session, saying `bye` when it is live, and ends every request: the connector is stopping. */
  close(): void {
    this.cancelIdle?.();
    if (this.live !== undefined) this.end(this.live, ANSWERS.lost, { bye: true, lost: false, why: 'closed' });
  }

  // ---- requests ----

  /** R48: 150 s without an item ends a request 504 (an error event after its head) and cancels it at the host. */
  private armSilence(request: Request): void {
    request.cancelSilence();
    request.cancelSilence = this.deps.clock.schedule(() => {
      this.cancelAtHost(request);
      this.finish(request, ANSWERS.timeout);
    }, ITEM_SILENCE_MS);
  }

  /** R47: the tool hung up before the end item; the host is told at once. */
  private cancel(request: Request): void {
    if (!this.requests.has(request.id)) return;
    this.cancelAtHost(request);
    this.settle(request);
  }

  private cancelAtHost(request: Request): void {
    const { live } = this;
    if (request.sent && live !== undefined && !live.ended) this.send(live, { kind: 'inf_cancel', id: request.id });
  }

  /** Ends a request with a failure: its status and code before its head, one error event after it. */
  private finish(request: Request, answer: Answer): void {
    if (!this.requests.has(request.id)) return;
    request.sink.fail(
      answer.status,
      answer.code,
      answer.message,
      answer.retryAfter === undefined ? undefined : String(answer.retryAfter),
    );
    request.status ??= answer.status;
    this.settle(request);
  }

  /** Takes a request out, writes its log line (R50), and arms the idle `bye` when none is left (R49). */
  private settle(request: Request): void {
    request.cancelSilence();
    this.requests.delete(request.id);
    this.deps.log.info('connector.request', {
      id: request.id,
      model: request.model,
      status: request.status,
      durationMs: this.now() - request.startedAt,
      bytesIn: request.body.length,
      bytesOut: request.bytesOut,
    });
    this.armIdle();
  }

  /** R49: with no request left on the live session, its `bye` 600 s from now. */
  private armIdle(): void {
    if (this.requests.size > 0 || this.live === undefined || this.cancelIdle !== undefined) return;
    const live = this.live;
    this.cancelIdle = this.deps.clock.schedule(() => {
      this.cancelIdle = undefined;
      if (this.live === live) this.end(live, ANSWERS.lost, { bye: true, lost: false, why: 'idle' });
    }, IDLE_MS);
  }

  /** R45: `inf_req` with the first piece, then each `inf_part` in order. */
  private sendRequest(live: Live, request: Request): void {
    const pieces: Buffer[] = [];
    for (let at = 0; at < request.body.length; at += PIECE_BYTES)
      pieces.push(request.body.subarray(at, at + PIECE_BYTES));
    if (pieces.length === 0) pieces.push(Buffer.alloc(0));
    const [first = Buffer.alloc(0), ...rest] = pieces;
    request.sent = true;
    this.send(
      live,
      { kind: 'inf_req', id: request.id, op: request.op, parts: pieces.length, data: first.toString('base64') },
      request.id,
    );
    rest.forEach((piece, index) => {
      this.send(live, { kind: 'inf_part', id: request.id, n: index + 1, data: piece.toString('base64') }, request.id);
    });
  }

  /** One `inf_out` item, in order (R46): a keep-alive before the head is accepted; anything out of form ends it. */
  private item(item: InferenceItem): void {
    const request = this.requests.get(item.id);
    if (request === undefined) return;
    const keepAlive = item.head === undefined && item.text === undefined && item.end === undefined;
    if (item.n !== request.next || (item.head !== undefined && request.headed)) {
      this.cancelAtHost(request);
      this.finish(request, ANSWERS.badAnswer);
      return;
    }
    request.next += 1;
    this.armSilence(request);
    if (item.head !== undefined) {
      request.headed = true;
      request.status = item.head.status;
      request.sink.head(item.head.status, item.head.stream, {
        ...(item.head.retryAfter === undefined ? {} : { retryAfter: item.head.retryAfter }),
        ...(item.head.noRetry === undefined ? {} : { noRetry: item.head.noRetry }),
      });
    }
    if (!keepAlive && !request.headed) {
      this.cancelAtHost(request);
      this.finish(request, ANSWERS.badAnswer);
      return;
    }
    if (item.text !== undefined) {
      request.bytesOut += Buffer.byteLength(item.text, 'utf8');
      request.sink.chunk(item.text);
    }
    if (item.end !== undefined) {
      request.sink.end();
      this.settle(request);
    }
  }

  // ---- the session's start ----

  private ensureLive(): Promise<StartOutcome> {
    if (this.live !== undefined && !this.live.ended) return Promise.resolve({ ok: true, live: this.live });
    this.starting ??= this.start().finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  /** A value, or undefined once `ms` has passed on the session's clock. */
  private bounded<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
    return new Promise((resolve) => {
      const cancel = this.deps.clock.schedule(() => {
        resolve(undefined);
      }, ms);
      void promise.then((value) => {
        cancel();
        resolve(value);
      });
    });
  }

  /** The seconds until a ring is free, or 0 when one is (R48). */
  private ringWait(): number {
    const now = this.now();
    while (this.rings.length > 0 && (this.rings[0] ?? 0) <= now - MINUTE_MS) this.rings.shift();
    const oldest = this.rings[0];
    return this.rings.length < RINGS_PER_MINUTE || oldest === undefined
      ? 0
      : Math.max(1, Math.ceil((oldest + MINUTE_MS - now) / MS_PER_SECOND));
  }

  private async start(): Promise<StartOutcome> {
    await this.renewConnector();
    for (let attempt = 1; attempt <= START_ATTEMPTS; attempt += 1) {
      const wait = this.ringWait();
      if (wait > 0) return { ok: false, answer: { ...ANSWERS.notResponding, retryAfter: wait } };
      let abandoned = false;
      const tried = await this.bounded(
        this.attempt(() => abandoned),
        START_MS,
      );
      if (tried === undefined) abandoned = true;
      const outcome = tried ?? { ok: false, again: 'the start passed its 26 s' };
      if (outcome.ok || 'answer' in outcome) return outcome;
      this.deps.log.warn('connector.session_start_failed', { attempt, why: outcome.again });
    }
    return { ok: false, answer: ANSWERS.notResponding };
  }

  /** A mint refusal as R48's answer, or undefined for one a new start may get past. */
  private refused(answer: ConnectorAnswer<unknown>): Answer | undefined {
    if (answer.kind === 'revoked') return ANSWERS.revoked;
    if (answer.kind === 'off') return ANSWERS.connectorsOff;
    if (answer.kind === 'relay_off') return ANSWERS.relayOff;
    if (answer.kind === 'capped') return capped(answer.until, this.now());
    return undefined;
  }

  private mintFailure(answer: ConnectorAnswer<unknown> | undefined, call: string): Attempt {
    if (answer === undefined) return { ok: false, again: `${call} did not answer within 10 s` };
    const known = this.refused(answer);
    if (known !== undefined) return { ok: false, answer: known };
    return { ok: false, again: 'detail' in answer ? answer.detail : `${call} failed` };
  }

  /** One start (R35, R48): the grant, the connection, the subscription, the ring and the `hello`. */
  private async attempt(abandoned: () => boolean): Promise<Attempt> {
    const record = this.deps.record();
    const started = await this.bounded(this.deps.api.start(record), MINT_CALL_MS);
    if (started?.kind !== 'ok') return this.mintFailure(started, 'the session start');
    const grant: SessionGrant = started.value;
    const claims = readTabClaims(grant.token, record.hostId);
    if (claims === undefined || grant.hostPublicKey !== record.hostPublicKey)
      return { ok: false, again: "the mint's grant is not for the paired server" };
    let connection: SessionConnection;
    try {
      connection = await this.deps.connect(grant.hosts, grant.token);
    } catch (error) {
      return { ok: false, again: error instanceof Error ? error.message : String(error) };
    }
    const key = this.deps.newKey();
    const tab = { ...claims, role: 'owner' as const, key, identity: Buffer.from(record.hostPublicKey, 'base64url') };
    let hello: ((keys: DirectionKeys | 'busy') => void) | undefined;
    const heard = new Promise<DirectionKeys | 'busy'>((resolve) => {
      hello = resolve;
    });
    const went: { live?: Live } = {};
    const subscribed = await connection.subscribe(outChannel(claims), grant.token, (event) => {
      if (went.live !== undefined) {
        this.receive(went.live, event);
        return;
      }
      const outcome = acceptHello(tab, event);
      if (outcome.kind === 'dropped') this.counts.badHellos += 1;
      else hello?.(outcome.kind === 'busy' ? 'busy' : outcome.keys);
    });
    const giveUp = (again: string): Attempt => {
      connection.close();
      return { ok: false, again };
    };
    if (!subscribed.ok) return giveUp(`the subscription was refused (${subscribed.code})`);
    if (abandoned()) return giveUp('abandoned');
    this.rings.push(this.now());
    const rung = await this.bounded(
      this.deps.api.ring(record, grant.token, key.publicKey.toString('base64url')),
      MINT_CALL_MS,
    );
    if (rung?.kind !== 'ok') {
      connection.close();
      return this.mintFailure(rung, 'the ring');
    }
    const keys = await this.bounded(heard, HELLO_WAIT_MS);
    if (keys === undefined || keys === 'busy' || abandoned())
      return giveUp(keys === 'busy' ? 'the server answered busy' : 'no valid hello within 6 s');
    // Lost after the hello (logged by the connection, cloud.relay_connection_lost): a new start, never a live session
    // on a dead connection, whose loss its listener, registered in goLive, would never hear.
    if (!connection.isOpen) return giveUp('the connection was lost before the session went live');
    went.live = this.goLive(connection, claims, keys, grant.token);
    return { ok: true, live: went.live };
  }

  /** The session is live: `open` first, then the heartbeat, the renewal and the host's silence watched (R49). */
  private goLive(connection: SessionConnection, claims: TabClaims, keys: DirectionKeys, token: string): Live {
    const live: Live = {
      connection,
      claims,
      keys,
      token,
      counter: 0,
      window: new ReplayWindow(),
      hold: new RateHold<InferenceSessionHostFrame>({
        now: () => this.now(),
        schedule: this.deps.clock.schedule,
        rates: new KindRates(RECEIVE_TOLERANCE),
        silenceMs: HOST_SILENCE_MS,
        // An `inf_state` off ends the session: it waits behind the answers the host sent before it (review L6).
        together: [['inf_out', 'inf_state']],
        deliver: (frame) => {
          this.hostFrame(live, frame);
        },
        flooded: (kind, limit) => {
          this.deps.log.warn('connector.frames_flooded', { kind: kind.kind, limit });
          this.end(live, ANSWERS.lost, { bye: true, lost: true, why: 'flooded' });
        },
        failed: (kind, error) => {
          this.deps.log.error('connector.frame_failed', { kind: kind.kind, error });
          this.end(live, ANSWERS.lost, { bye: true, lost: true, why: 'frame_failed' });
        },
      }),
      sending: new KindRates(),
      queue: [],
      openedAt: this.now(),
      heardAt: this.now(),
      publishing: false,
      authFailures: 0,
      ended: false,
      endedAs: undefined,
      timers: new Set(),
      silence: undefined,
    };
    this.live = live;
    connection.onLost((loss) => {
      this.end(live, ANSWERS.lost, { bye: false, lost: true, why: 'connection_lost', code: loss.code });
    });
    const replaces = this.lostSid;
    this.lostSid = undefined;
    this.deps.log.info('connector.session_opened', {
      session: sessionTag(claims.sid),
      replaces: replaces === undefined ? null : sessionTag(replaces),
    });
    this.send(live, replaces === undefined ? { kind: 'open', token } : { kind: 'open', token, replaces });
    // Lost as its `open` went (its connection dropped as the frame was written): nothing more is set up for it.
    if (live.ended) return live;
    this.hearFromHost(live);
    this.every(live, HEARTBEAT_MS, () => {
      this.send(live, { kind: 'heartbeat', token: live.token });
    });
    this.every(live, RENEW_MS, () => {
      void this.renew(live);
    });
    // Every request that asked for it may have gone while it started (hung up): the idle `bye` then starts now.
    this.armIdle();
    return live;
  }

  private every(live: Live, ms: number, run: () => void): void {
    const cancel = this.deps.clock.schedule(() => {
      live.timers.delete(cancel);
      if (live.ended) return;
      run();
      this.every(live, ms, run);
    }, ms);
    live.timers.add(cancel);
  }

  private hearFromHost(live: Live): void {
    live.heardAt = this.now();
    live.silence?.();
    live.silence = this.deps.clock.schedule(() => {
      this.end(live, ANSWERS.lost, { bye: true, lost: true, why: 'host_silent' });
    }, HOST_SILENCE_MS);
  }

  /** R49: a new tab token for the same session at 240 s, and a heartbeat with it at once. */
  private async renew(live: Live): Promise<void> {
    const renewed = await this.bounded(this.deps.api.renew(this.deps.record(), live.token), MINT_CALL_MS);
    if (live.ended) return;
    const claims = renewed?.kind === 'ok' ? readTabClaims(renewed.value, this.deps.record().hostId) : undefined;
    if (renewed?.kind !== 'ok' || claims?.sid !== live.claims.sid) {
      const known = renewed === undefined ? undefined : this.refused(renewed);
      this.deps.log.warn('connector.session_renew_failed', { why: whyOf(renewed) });
      this.end(live, known ?? ANSWERS.lost, { bye: true, lost: known === undefined, why: 'renew_failed' });
      return;
    }
    live.token = renewed.value;
    this.send(live, { kind: 'heartbeat', token: live.token });
  }

  /** R49: the connector token renewed when it has under 7 days left; a failure is logged and the start goes on. */
  private async renewConnector(): Promise<void> {
    const record = this.deps.record();
    if (Date.parse(record.expiresAt) - this.now() >= CONNECTOR_RENEW_UNDER_MS) return;
    const answer = await this.bounded(this.deps.api.renewConnector(record), MINT_CALL_MS);
    if (answer?.kind === 'ok' && answer.value.kind === 'renewed') {
      await this.deps.saveRecord({ ...record, token: answer.value.token, expiresAt: answer.value.expiresAt });
      this.deps.log.info('connector.token_renewed', { expiresAt: answer.value.expiresAt });
      return;
    }
    if (answer?.kind !== 'ok') this.deps.log.warn('connector.token_renew_failed', { why: whyOf(answer) });
  }

  /**
   * Ends the session: `bye` when asked, its timers and connection closed, and every request on it answered, but one a
   * lost session never sent any frame of, which is carried to a new session (`move`). Logged either way.
   */
  private end(live: Live, answer: Answer, how: EndHow): void {
    if (live.ended) return;
    if (how.bye) {
      const kind = kindIn('bye', 'inference');
      // The `bye` goes at once, past the queue: the session is over whatever is waiting in it.
      if (kind !== undefined)
        void live.connection.publish(inChannel(live.claims), [this.seal(live, { kind: 'bye' })], live.token);
    }
    live.ended = true;
    live.endedAs = { answer, lost: how.lost };
    live.timers.forEach((cancel) => {
      cancel();
    });
    live.silence?.();
    live.hold.stop();
    live.queue.length = 0;
    live.connection.unsubscribe(outChannel(live.claims));
    live.connection.close();
    if (this.live === live) this.live = undefined;
    if (how.lost) this.lostSid = live.claims.sid;
    this.cancelIdle?.();
    this.cancelIdle = undefined;
    const on = [...this.requests.values()].filter((each) => each.sent);
    // Only a session lost as such carries its requests on; one ended by the host, a cap or the connector answers them.
    const moving = how.lost && answer === ANSWERS.lost ? on.filter((each) => !each.left && each.moves < MAX_MOVES) : [];
    const answered = on.filter((each) => !moving.includes(each));
    const fields = {
      session: sessionTag(live.claims.sid),
      why: how.why,
      code: how.code ?? null,
      openMs: this.now() - live.openedAt,
      sinceHeardMs: this.now() - live.heardAt,
      answered: answered.length,
      moved: moving.length,
      answer: answer.code,
    };
    if (how.lost) this.deps.log.warn('connector.session_lost', fields);
    else this.deps.log.info('connector.session_ended', fields);
    answered.forEach((each) => {
      this.finish(each, answer);
    });
    this.move(moving, live, answer);
  }

  /**
   * Requests that never reached the host, carried to a new session, opened now; one carried MAX_MOVES times already is
   * answered `answer` instead, so a host that keeps losing sessions ends it.
   */
  private move(requests: readonly Request[], from: Live, answer: Answer): void {
    requests.forEach((request) => {
      if (request.moves >= MAX_MOVES) {
        this.finish(request, answer);
        return;
      }
      request.sent = false;
      request.moves += 1;
      this.deps.log.info('connector.request_moved', {
        id: request.id,
        moves: request.moves,
        from: sessionTag(from.claims.sid),
      });
      this.dispatch(request);
    });
  }

  // ---- frames ----

  private seal(live: Live, frame: ConnectorFrame): string {
    const counter = live.counter;
    live.counter += 1;
    return seal(live.keys.tabToHost, counter, inChannel(live.claims), writeTabFrame(frame));
  }

  /** Queues a frame in order, with the request it carries; it leaves when its kind's bucket has a token (R37). */
  private send(live: Live, frame: ConnectorFrame, request?: string): void {
    const kind = kindIn(frame.kind, 'inference');
    if (live.ended || kind === undefined) return;
    const event = this.seal(live, frame);
    live.queue.push(request === undefined ? { kind, event } : { kind, event, request });
    this.pump(live);
  }

  /** Publishes what the rates allow now, in order, at most 5 frames at a time; wakes when the head's kind has a token. */
  private pump(live: Live): void {
    if (live.publishing || live.ended) return;
    const batch: string[] = [];
    while (batch.length < FRAMES_PER_PUBLISH) {
      const head = live.queue[0];
      if (head === undefined || !live.sending.admit(head.kind, this.now())) break;
      live.queue.shift();
      batch.push(head.event);
      // Handed to a publish: whatever its answer, the host may have it.
      const carried = head.request === undefined ? undefined : this.requests.get(head.request);
      if (carried !== undefined) carried.left = true;
    }
    const waiting = live.queue[0];
    if (batch.length === 0) {
      if (waiting !== undefined) {
        live.publishing = true;
        const cancel = this.deps.clock.schedule(() => {
          live.timers.delete(cancel);
          live.publishing = false;
          this.pump(live);
        }, waiting.kind.everySeconds * MS_PER_SECOND);
        live.timers.add(cancel);
      }
      return;
    }
    live.publishing = true;
    void this.publish(live, batch, 1);
  }

  private async publish(live: Live, events: readonly string[], attempt: number): Promise<void> {
    const outcome: Outcome = await live.connection.publish(inChannel(live.claims), events, live.token);
    if (live.ended) return;
    if (outcome.ok) {
      live.publishing = false;
      this.pump(live);
      return;
    }
    if ((outcome.code === 'throttled' || outcome.code === 'meter_unavailable') && attempt < MAX_PUBLISH_ATTEMPTS) {
      const cancel = this.deps.clock.schedule(
        () => {
          live.timers.delete(cancel);
          void this.publish(live, events, attempt + 1);
        },
        Math.floor(this.deps.random(1)[0] ?? 0) % retryCeilingMs(attempt),
      );
      live.timers.add(cancel);
      return;
    }
    this.deps.log.warn('connector.publish_refused', { code: outcome.code });
    const answer = outcome.code === 'capped' ? capped(nextUtcMidnight(this.now()), this.now()) : ANSWERS.lost;
    this.end(live, answer, { bye: false, lost: outcome.code !== 'capped', why: 'publish_refused' });
  }

  /** One event on `out` once live (R12, R20, R36). */
  private receive(live: Live, event: unknown): void {
    if (live.ended) return;
    const envelope = readEnvelope(event);
    if (envelope === undefined) {
      this.counts.badFrames += 1;
      return;
    }
    if (live.window.check(envelope.counter) !== 'fresh') {
      this.counts.replayed += 1;
      return;
    }
    const plain = openEnvelope(live.keys.hostToTab, outChannel(live.claims), envelope);
    if (plain === undefined) {
      this.counts.authFailures += 1;
      live.authFailures += 1;
      if (live.authFailures >= AUTH_FAILURES_TO_END)
        this.end(live, ANSWERS.lost, { bye: true, lost: true, why: 'auth_failures' });
      return;
    }
    live.window.accept(envelope.counter);
    const read = readInferenceSessionHostFrame(plain);
    if (read === undefined) {
      this.counts.badFrames += 1;
      return;
    }
    // Authentic, so the host is heard; over its kind's rate it waits its turn, never dropped (R20).
    this.hearFromHost(live);
    live.hold.take(read.kind, read.frame);
  }

  /** A host frame whose turn has come (R36): `inf_state` off ends the session; `inf_out`'s items go to their requests. */
  private hostFrame(live: Live, frame: InferenceSessionHostFrame): void {
    if (frame.kind === 'inf_state') {
      if (!frame.on) this.end(live, ANSWERS.inferenceOff, { bye: true, lost: false, why: 'inference_off' });
      return;
    }
    if (frame.kind === 'inf_out')
      frame.items.forEach((item) => {
        this.item(item);
      });
  }
}
