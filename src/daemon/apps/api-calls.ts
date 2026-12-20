// The daemon's side of an application's API (docs/plans/chat.md, step 7; design 5.3, 5.6, 5.9, 5.11; R6, R29). An
// application's page calls `/v1/apps/<slug>/api/…`; the daemon finds the operation in the document the running
// container described its API with, sends an `api_call` down that container's own agent stream, and answers the page
// with what the container posts back. This file holds what the daemon knows of those calls: the document each
// application's agent gave, the calls in flight, and the one way each of them ends.
//
// The container is not trusted. Its document is parsed (`parseApiDocument`) and held to the manifest's major; its
// answer is at most 65,536 bytes, its status a whole number from 200 to 599 that is no redirect, its body JSON; it can
// answer only an id its own token was given, once, and what it sends never becomes a header (the route writes the
// answer's status and body and nothing else). A call's id is 128 random bits and belongs to one agent token (R29): no
// id is used twice, so nobody keeps a list of finished ones.
//
// A call ends in exactly one way — the agent's answer, 15,000 ms, the page hanging up, the agent leaving, the key
// ending, the daemon stopping — and every way forgets the id, cancels its timer, removes its listener and gives back
// its place in the counts. The clock, the randomness and the timers are injected (PRINCIPLES §10), so all of it runs
// with no daemon.
//
// A stream (step 8, design 5.10; R36, R37) is held beside the calls and ends the same ways, each leaving no id and no
// count: it is counted apart (2 for a page and 64 for an application, then `busy`), it holds no timer (no limit of time:
// not the 15,000 ms of a call), and the registry tells whoever opened it, once, how it ended when it is the registry that
// ended it (the agent leaving or being replaced, the daemon's stop, the agent's own answer to the id). What a stream
// passes on and bounds is api-streams.ts's.
//
// One agent serves an application (R33, R35, R38), and the channel's membership says which, not the streams. Of two
// handles of the API member on the channel, online or suspended for the daemon's restart of it, the lower number serves:
// an agent that opens its stream is refused while a lower handle is still a member, and accepted once none is. So a
// newcomer cannot take the API in the gap of a restart, a stop followed by a launch is never refused for an old stream
// that has not closed yet, and the restart, which rejoins the handle it had, takes the slug over from the stream it
// replaces and is never refused for a newcomer that is being let go beside it.

import {
  ApiDocumentInvalid,
  MAX_VALUE_DEPTH,
  nestedDeeperThan,
  parseApiDocument,
  type ApiDocument,
  type ApiOperation,
} from '../../shared/api-document.js';
import { present } from '../../shared/assert-present.js';
import {
  API_ANSWER_MAX_BYTES,
  API_CALL_MAX_MS,
  HARNESS_HANDLE,
  type ApiCallEvent,
  type ApiCancelEvent,
} from '../../shared/protocol.js';
import { ApiLaunchRefused } from '../agents/index.js';
import type { Logger } from '../log.js';
import { handleNumber } from './run.js';

/** Calls one page may have in flight at once, and one application: one more is `busy` (design 5.9). */
const PAGE_CALLS = 8;
const APP_CALLS = 32;
/** Streams one page may have open at once (design 5.9), and one application (R37: a bound on the daemon's memory): one more is `busy`. */
const PAGE_STREAMS = 2;
const APP_STREAMS = 64;

/** The bytes of randomness in a call's id: 128 bits. */
const ID_BYTES = 16;

/** The bytes in a failure's id, the one an unexpected failure is logged under and the page is given. */
const FAILURE_ID_BYTES = 8;

/** The status a successful answer has, and the statuses a container may answer with: 200 to 599, none of the redirects. */
const OK = 200;
const MIN_STATUS = 200;
const MAX_STATUS = 599;
const FIRST_REDIRECT = 300;
const LAST_REDIRECT = 399;
/** The two statuses whose HTTP answer has no body. */
const NO_CONTENT = 204;
const RESET_CONTENT = 205;

/** Every failure's one form (design 5.11), as the page reads it. `retryAfterMs` only where a delay is known. */
export interface ApiFailure {
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
}

/** What a container answers a call with: a status, and the whole JSON body unless the operation has no output. */
export interface ApiAnswer {
  readonly status: number;
  readonly body?: unknown;
}

/** Whether what a call came to is a failure of the daemon's (design 5.11's form) and not the container's own answer. */
export function isApiFailure(result: object): result is ApiFailure {
  return 'code' in result;
}

/**
 * The HTTP status of each failure the harness gives (design 5.11). A code the table does not hold is a defect, and
 * says so by throwing, never by an answer of some status nobody chose.
 */
const FAILURE_STATUS: Readonly<Record<string, number>> = {
  unauthenticated: 401,
  forbidden: 403,
  unknown_app: 404,
  not_running: 409,
  no_api: 404,
  unknown_operation: 404,
  bad_request: 400,
  too_large: 413,
  busy: 429,
  timeout: 504,
  agent_left: 503,
  api_failed: 502,
  // A key of a website session while the website's access is off, or watch only for a call that changes something (chat
  // part 2, T7): the switch is the owner's, and the same call is answered again once it is on.
  switch_off: 503,
  input_off: 403,
};

/** What the daemon's own stop is answered with, for a call in flight as for a new one: it is going, and will be back. */
const STOPPING_STATUS = 503;

/** The HTTP status `failure` is answered with. */
export function statusOfFailure(failure: ApiFailure): number {
  if (failure === STOPPING) return STOPPING_STATUS;
  const status = Object.hasOwn(FAILURE_STATUS, failure.code) ? FAILURE_STATUS[failure.code] : undefined;
  if (status === undefined) throw new Error(`no HTTP status is chosen for the failure code ${failure.code}`);
  return status;
}

const TIMEOUT: ApiFailure = {
  code: 'timeout',
  message: `the agent did not answer within ${String(API_CALL_MAX_MS)} ms`,
  retryable: true,
};
const AGENT_LEFT: ApiFailure = {
  code: 'agent_left',
  message: 'the agent left before it answered',
  retryable: true,
};
/** What a stream's end is told when its own opener ended it: nobody is left to read it. */
const RELEASED: ApiFailure = { code: 'released', message: 'the stream was ended by its owner', retryable: false };
/** The daemon is stopping: every call in flight is answered with it, and so is every call that comes after. */
export const STOPPING: ApiFailure = { code: 'not_running', message: 'the daemon is stopping', retryable: false };

/** Why the daemon could not read the agent's answer to a call from its POST: it was too long, or it was not an answer. */
export type Refusal = { readonly tooLarge: true } | { readonly reason: string };

/** One call for the registry to send: who it is for and what it asks. `body` is absent for an operation with no input. */
export interface ApiCall {
  /** The caller that holds the call's place in the page's count: the application key's id, or the main key's or relay's own. */
  readonly page: string;
  /** The application the call is for: what a call says when the agent that serves it has left. */
  readonly slug: string;
  /** The agent's token that serves the application. */
  readonly token: string;
  readonly operation: ApiOperation;
  /** The user the daemon authenticated: nothing a page sends can state it. */
  readonly user: string;
  readonly params: Readonly<Record<string, string>>;
  readonly query: Readonly<Record<string, string>>;
  readonly body?: unknown;
}

/** What an agent's stream is sent: the calls and cancels of design 5.6. */
export type ApiEvent = ApiCallEvent | ApiCancelEvent;

/** The agent that serves an application's API, as the stream that opened it describes it. */
export interface ServedAgent {
  readonly slug: string;
  readonly channel: string;
  readonly handle: string;
  /** The team member the application's manifest names to serve its API: the handle is `<member>-<n>`. */
  readonly member: string;
  /** The API major the application's manifest names. */
  readonly major: number;
  /** Writes `event` to the agent's stream. */
  readonly write: (event: ApiEvent) => void;
}

export interface ApiCallsDeps {
  /** Milliseconds now: only differences are read, to say when a busy page may try again. */
  readonly now: () => number;
  /** `bytes` random bytes from a cryptographic source (`randomBytes`). */
  readonly random: (bytes: number) => Buffer;
  /** Runs `run` once, `ms` from now; the function it returns cancels it. */
  readonly setTimer: (ms: number, run: () => void) => () => void;
  /**
   * Whether the application `slug`'s team is running now: its channel has members, online or suspended for a restart.
   * A call made while its API member is away is worth trying again only then.
   */
  readonly teamRuns: (slug: string) => boolean;
  /**
   * The handles of `member` that are members of the application `slug`'s channel now, online or suspended for a
   * restart (R35): none once the member has left it, whatever its stream is doing.
   */
  readonly memberHandles: (slug: string, member: string) => readonly string[];
  readonly logger: Logger;
}

/** A place in the counts of streams that a stream over still holds (R39). */
interface Place {
  readonly slug: string;
  readonly page: string;
}

/** What a call or a stream in flight holds: its page, and the three things its end must undo. */
interface Held {
  readonly page: string;
  /** The user the call or stream is for (chat step 11, R55): what an erase of one of their threads asks the agent for. */
  readonly user: string;
  readonly cancelTimer: () => void;
  readonly forget: () => void;
  readonly settle: (result: ApiAnswer | ApiFailure) => void;
}

/** A call in flight, with when its time is up. */
interface Call extends Held {
  readonly kind: 'call';
  readonly due: number;
}

/** A stream in flight: it has no time, so no `due`, and its timer undoes nothing. */
interface OpenStream extends Held {
  readonly kind: 'stream';
}

type Flight = Call | OpenStream;

/** The request for the document, in flight: its id, its timer, when that is up, and the end of the launch that waits for it. */
interface Ask {
  readonly id: string;
  /** When the ask's own timer is up: the latest the document is decided by, one way or the other. */
  readonly due: number;
  readonly cancelTimer: () => void;
}

/** A place in the counts of calls: its page, and when it is surely over. */
interface Placed {
  readonly page: string;
  readonly due: number;
}

/** A call or a stream of a page that waits for the agent's document, and counts as a call in flight until it is decided (R163). */
type Waiter = Placed;

/** What the daemon holds of one agent that serves an application's API. */
interface Served extends ServedAgent {
  readonly token: string;
  document: ApiDocument | undefined;
  ask: Ask | undefined;
  /** Settles once, when the document is checked: undefined for a good one, else why not. Never rejects. */
  readonly outcome: Promise<ApiLaunchRefused | undefined>;
  readonly decided: (refusal: ApiLaunchRefused | undefined) => void;
  /** The calls and the streams in flight, by id. */
  readonly calls: Map<string, Flight>;
  /** The calls and the streams that wait for `ask`'s document (R163): only while it is being asked for. */
  readonly waiters: Set<Waiter>;
}

function bytesOf(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

/** Why a container's answer cannot be passed on, or undefined when it can. */
function answerProblem(answer: ApiAnswer): string | undefined {
  const { status, body } = answer;
  if (!Number.isInteger(status) || status < MIN_STATUS || status > MAX_STATUS)
    return `the status is not a whole number from ${String(MIN_STATUS)} to ${String(MAX_STATUS)}`;
  if (status >= FIRST_REDIRECT && status <= LAST_REDIRECT) return 'the status is a redirect';
  if ((status === NO_CONTENT || status === RESET_CONTENT) && body !== undefined)
    return `a status of ${String(status)} has no body`;
  // Before anything stringifies it: that recurses, and the agent's POST can hold a body 30,000 levels deep.
  if (nestedDeeperThan(body, MAX_VALUE_DEPTH))
    return `the body is nested deeper than ${String(MAX_VALUE_DEPTH)} levels`;
  return undefined;
}

/** The registry of the calls to the agents that serve an application's API, one instance a daemon. */
export class ApiCalls {
  private readonly byToken = new Map<string, Served>();
  /** The agent that serves each application: the newest to join, which is the one a restart made or a launch after a stop. */
  private readonly bySlug = new Map<string, Served>();
  /** The places held for streams that are over, their pages' connections not yet closed or drained (R39). */
  private readonly draining = new Set<Place>();
  private readonly byAgent = new Map<string, Served>();
  private stopped = false;

  constructor(private readonly deps: ApiCallsDeps) {}

  /** Milliseconds on the registry's clock: what a route measures a call's time by. */
  now(): number {
    return this.deps.now();
  }

  /** Runs `run` once, `ms` from now, on the registry's timers; the function it returns cancels it. */
  timer(ms: number, run: () => void): () => void {
    return this.deps.setTimer(ms, run);
  }

  /** A fresh id for a failure the page is told nothing of but this: it is logged under it, with the detail. */
  failureId(): string {
    return this.draw(FAILURE_ID_BYTES);
  }

  /**
   * An agent that serves `slug`'s API has opened its stream: it is asked for its document at once (design 5.3), and
   * until it answers a call is `not_running`. A second attach of one token is a defect. Refused, with why, while a lower
   * handle of its member is a member of the application's channel (R33, R35, R38), online or suspended for its restart;
   * accepted once none is, whether that handle's old stream has closed or not. A higher one does not count: it is a
   * newcomer that was refused and is being let go, and the restart that meets it is not refused for it. The daemon's own
   * restart rejoins the handle it had, so it is no other handle, and takes the slug over from the stream it replaces.
   */
  attach(token: string, agent: ServedAgent): string | undefined {
    if (this.byToken.has(token)) throw new Error('the agent is attached already');
    const mine = handleNumber(agent.handle);
    const lower = this.deps.memberHandles(agent.slug, agent.member).filter((handle) => handleNumber(handle) < mine);
    if (lower.length > 0) {
      this.deps.logger.warn('api.attach_refused', {
        application: agent.slug,
        handle: agent.handle,
        servedBy: lower,
      });
      return `the application ${agent.slug} is served by ${lower.join(', ')} already`;
    }
    let decided!: (refusal: ApiLaunchRefused | undefined) => void;
    const outcome = new Promise<ApiLaunchRefused | undefined>((resolve) => {
      decided = resolve;
    });
    const served: Served = {
      ...agent,
      token,
      document: undefined,
      ask: undefined,
      outcome,
      decided,
      calls: new Map(),
      waiters: new Set(),
    };
    const replaced = this.bySlug.get(agent.slug);
    this.byToken.set(token, served);
    this.bySlug.set(agent.slug, served);
    this.byAgent.set(agentKey(agent.channel, agent.handle), served);
    // The streams of the agent this one replaces are over, whether or not its own stream has closed yet: nothing more
    // reaches them, and their pages read again from where they were.
    if (replaced !== undefined) this.endStreams(replaced, AGENT_LEFT);
    if (this.stopped) this.abandonDocument(served, 'the daemon is stopping');
    else this.askForDocument(served);
    return undefined;
  }

  /**
   * The wait of a team's launch for the member `handle` on `channel`: a promise that resolves once its API document is
   * good and rejects with {@link ApiLaunchRefused} when it is not, or undefined for an agent that serves no API.
   */
  joined(channel: string, handle: string): Promise<void> | undefined {
    const served = this.byAgent.get(agentKey(channel, handle));
    return served === undefined ? undefined : this.documentOf(served);
  }

  /** What {@link joined} waits for: the document checked, or the refusal it ended in, thrown. */
  private async documentOf(served: Served): Promise<void> {
    const refusal = await served.outcome;
    if (refusal !== undefined) throw refusal;
  }

  /** The agent's stream closed: every call it held is answered `agent_left` at once, and nothing of it is kept. */
  left(token: string): void {
    const served = this.byToken.get(token);
    if (served === undefined) return;
    this.byToken.delete(token);
    // Its restart may have taken the slug and the handle over already: what is the newer agent's is not taken back.
    if (this.bySlug.get(served.slug) === served) this.bySlug.delete(served.slug);
    const key = agentKey(served.channel, served.handle);
    if (this.byAgent.get(key) === served) this.byAgent.delete(key);
    for (const [id, call] of [...served.calls]) this.finish(served, id, call, AGENT_LEFT);
    if (served.ask !== undefined) this.refuseDocument(served, 'its agent left before it described its API');
  }

  /**
   * The daemon is stopping: every call in flight is answered `not_running` and told to its agent as `api_cancel`, the
   * document being asked for is given up (to its launch, as a refusal that is no error), and no agent that joins from
   * now on is asked. The agents' streams go on to close, each through {@link left}.
   */
  stop(): void {
    this.stopped = true;
    for (const served of this.byToken.values()) {
      for (const [id, call] of [...served.calls]) this.cut(served, id, call, STOPPING);
      if (served.ask !== undefined) this.abandonDocument(served, 'the daemon is stopping');
    }
  }

  /**
   * What serves `slug`: the agent's token and its checked document, or why there is none: its team is not running, or
   * its agent has not yet described its API (a restart asks again), which is a call to try again.
   */
  serving(slug: string): { readonly token: string; readonly document: ApiDocument } | ApiFailure {
    const served = this.bySlug.get(slug);
    if (served?.document === undefined) return this.notRunning(slug, served);
    return { token: served.token, document: served.document };
  }

  /**
   * R163: the wait of a call or a stream of `page` that found the agent's document being asked for ({@link serving} says
   * `not_running`, to be tried again, for it), until the document is decided: checked or refused, or the ask's own 15 s
   * are up (its timer refuses it), or the agent leaves (its ask is given up), or the daemon stops. Settles with undefined
   * then, and the caller asks {@link serving} again, which tells what is true now: the agent that serves, or the answers
   * it gave before there was a wait. It settles with undefined at once when no document is being asked for (a team that
   * is not running is refused at once, as before), and when `signal` aborts (a page that hung up or whose key ended),
   * whose place and listener are gone then and nothing is sent. The wait counts among the calls in flight of its page and
   * its application (8 and 32, as {@link request} counts them; it cannot know yet whether it is a stream, which has its
   * own limits when it opens), so a flood of waits is held to them: a wait that would be the 9th of its page or the 33rd
   * of its application settles with the `busy` failure a call is answered with, and holds no place.
   */
  documentDecided(slug: string, signal: AbortSignal, page: string): Promise<ApiFailure | undefined> {
    const served = this.bySlug.get(slug);
    if (served?.ask === undefined || signal.aborted) return Promise.resolve(undefined);
    const busy = this.busy(served, page);
    if (busy !== undefined) return Promise.resolve(busy);
    const waiter: Waiter = { page, due: served.ask.due };
    served.waiters.add(waiter);
    return new Promise((resolve) => {
      const end = (): void => {
        served.waiters.delete(waiter);
        signal.removeEventListener('abort', end);
        resolve(undefined);
      };
      signal.addEventListener('abort', end, { once: true });
      // The outcome settles once and never rejects: the ask's timer, the agent's answer, its leaving and the stop all end it.
      void served.outcome.then(end);
    });
  }

  /** The calls and streams that wait for a document now, of every agent: zero when nothing is left. */
  waitingForDocument(): number {
    return [...this.byToken.values()].reduce((sum, served) => sum + served.waiters.size, 0);
  }

  /** Whether `token` holds the call or the request for the document `id`: the one question a stranger's answer is asked. */
  holds(token: string, id: string): boolean {
    const served = this.byToken.get(token);
    return served !== undefined && (served.calls.has(id) || served.ask?.id === id);
  }

  /**
   * The users the calls and streams in flight of agent `token` are for, each once (chat step 11, R55): none for an agent
   * that holds none, or that is not attached. The request for its document is no user's and is not among them.
   */
  usersOf(token: string): readonly string[] {
    const flights = [...(this.byToken.get(token)?.calls.values() ?? [])];
    return [...new Set(flights.map((flight) => flight.user))];
  }

  /** The calls in flight, the agents attached and the documents being asked for: all of them zero when nothing is left. */
  counts(): { readonly agents: number; readonly calls: number; readonly asks: number } {
    const all = [...this.byToken.values()];
    return {
      agents: all.length,
      calls: all.reduce((sum, served) => sum + plainCalls(served).length, 0),
      asks: all.filter((served) => served.ask !== undefined).length,
    };
  }

  /** Places still held for streams that are over, their pages' connections not yet closed or drained (R39): zero when nothing is left. */
  drainingStreams(): number {
    return this.draining.size;
  }

  /**
   * A place in the counts of streams, for a stream that is over but whose page's connection may still hold what the
   * daemon wrote and the page did not read (R39): the place is not free until the connection has closed or taken it.
   * Counted with the streams of its application and its page, so the bound on what waits for pages holds for the
   * daemon and not only for one stream, whichever agent serves meanwhile. Returns the release: once, and any more of it
   * does nothing.
   */
  holdPlace(slug: string, page: string): () => void {
    const place: Place = { slug, page };
    this.draining.add(place);
    return () => {
      this.draining.delete(place);
    };
  }

  /** The streams open now, of every agent: zero when nothing is left. */
  openStreams(): number {
    return [...this.byToken.values()].reduce((sum, served) => sum + streamsOf(served).length, 0);
  }

  /**
   * Sends `call` to its agent and settles with what the agent answers or with the failure that ends it first: `busy`
   * past 8 calls of its page or 32 of its application, `timeout` at 15,000 ms, `agent_left`, the daemon's stop, or
   * `signal`'s reason (the failure the caller aborts with) when it aborts. The signal's listener, the timer and the
   * place in the counts are gone however it ends.
   */
  async request(call: ApiCall, signal: AbortSignal): Promise<ApiAnswer | ApiFailure> {
    if (signal.aborted) return signal.reason as ApiFailure;
    if (this.stopped) return STOPPING;
    const served = this.byToken.get(call.token);
    // The agent was found before the body was read, and a restart may have replaced it since: it is found again here, and
    // a call goes to the agent that serves the application now or to none (the page tries again, and finds the new one).
    if (this.bySlug.get(call.slug) !== served) return this.replaced(call.slug);
    if (served?.document === undefined) return this.notRunning(call.slug, served);
    const busy = this.busy(served, call.page);
    if (busy !== undefined) return busy;
    const id = this.newId();
    return new Promise<ApiAnswer | ApiFailure>((resolve) => {
      const onAbort = (): void => {
        this.cut(served, id, present(served.calls.get(id), 'the call its signal aborts'), signal.reason as ApiFailure);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      served.calls.set(id, {
        kind: 'call',
        page: call.page,
        user: call.user,
        due: this.deps.now() + API_CALL_MAX_MS,
        cancelTimer: this.deps.setTimer(API_CALL_MAX_MS, () => {
          this.cut(served, id, present(served.calls.get(id), 'the call its timer ends'), TIMEOUT);
        }),
        forget: () => {
          signal.removeEventListener('abort', onAbort);
        },
        settle: resolve,
      });
      served.write({
        type: 'api_call',
        id,
        operation: call.operation.id,
        user: call.user,
        params: call.params,
        query: call.query,
        ...(call.body === undefined ? {} : { body: call.body }),
        deadlineMs: API_CALL_MAX_MS,
      });
    });
  }

  /**
   * Sends `call` to its agent as a stream (design 5.10; R36, R37): `api_call` with `after`, the position the page
   * resumes from, as it was given. The checks are `request`'s, then `busy` past 2 streams of its page or 64 of its
   * application (streams are counted apart from calls); each is the failure the page is answered with, before any
   * stream. A stream holds no timer and no listener: it has no time. `ended` is told, with the id, once, when the registry
   * ends it: `agent_left` when its agent leaves or another takes its application, the daemon's stop, or the agent's own
   * answer to the id (a stream that failed before it began, or an answer that cannot be used). Ended by {@link
   * endStream}, it is told nothing.
   */
  openStream(
    call: ApiCall & { readonly after?: string },
    ended: (id: string, result: ApiAnswer | ApiFailure) => void,
  ): { readonly id: string; readonly handle: string } | ApiFailure {
    if (this.stopped) return STOPPING;
    const served = this.byToken.get(call.token);
    if (this.bySlug.get(call.slug) !== served) return this.replaced(call.slug);
    if (served?.document === undefined) return this.notRunning(call.slug, served);
    const busy = this.streamsFull(served, call.page);
    if (busy !== undefined) return busy;
    const id = this.newId();
    served.calls.set(id, {
      kind: 'stream',
      page: call.page,
      user: call.user,
      cancelTimer: () => undefined,
      forget: () => undefined,
      settle: (result) => {
        ended(id, result);
      },
    });
    served.write({
      type: 'api_call',
      id,
      operation: call.operation.id,
      user: call.user,
      params: call.params,
      query: call.query,
      ...(call.body === undefined ? {} : { body: call.body }),
      ...(call.after === undefined ? {} : { after: call.after }),
      deadlineMs: API_CALL_MAX_MS,
    });
    return { id, handle: served.handle };
  }

  /**
   * The stream `id` of agent `token` is over, ended by whoever opened it: gone from every count, and its agent told
   * `api_cancel` when `tell` (its page hung up or its key ended, it fell behind or sent a bad line) and not when the
   * agent itself ended it. Nothing for a stream that is gone already.
   */
  endStream(token: string, id: string, tell: boolean): void {
    const served = this.byToken.get(token);
    const flight = served?.calls.get(id);
    if (served === undefined || flight?.kind !== 'stream') return;
    if (tell) this.cut(served, id, flight, RELEASED);
    else this.finish(served, id, flight, RELEASED);
  }

  /**
   * The agent `token`'s answer to `id`, from its POST: `taken` when `id` was a call or the request for the document it
   * was given and had not answered, ended by this answer; `refused` when it was, and the answer cannot be passed on (an
   * odd status, a body past 65,536 bytes), so that the call ended in a failure; `unknown` for any other id of any
   * other agent, which changes nothing.
   */
  answer(token: string, id: string, answer: ApiAnswer): 'taken' | 'refused' | 'unknown' {
    const served = this.byToken.get(token);
    if (served === undefined) return 'unknown';
    if (served.ask?.id === id) return this.answerForDocument(served, answer);
    const call = served.calls.get(id);
    if (call === undefined) return 'unknown';
    const problem = answerProblem(answer);
    if (problem !== undefined) {
      this.finish(served, id, call, this.unusable(served, problem));
      return 'refused';
    }
    const bytes = answer.body === undefined ? 0 : bytesOf(answer.body);
    if (bytes > API_ANSWER_MAX_BYTES) {
      this.finish(served, id, call, this.tooLarge(served, bytes));
      return 'refused';
    }
    this.finish(served, id, call, answer);
    return 'taken';
  }

  /**
   * Ends `id` for an answer the daemon could not read from the agent's POST (it was longer than an answer may be, or it
   * was no answer): the same one-time hold on the id as {@link answer}, and the page is told what it is told of an
   * answer that cannot be passed on.
   */
  refuse(token: string, id: string, why: Refusal): 'refused' | 'unknown' {
    const served = this.byToken.get(token);
    if (served === undefined) return 'unknown';
    if (served.ask?.id === id) {
      this.refuseDocument(
        served,
        'tooLarge' in why
          ? `its API document holds more than the ${String(API_ANSWER_MAX_BYTES)} bytes an answer may hold`
          : `its agent's answer to the request for its API cannot be used: ${why.reason}`,
      );
      return 'refused';
    }
    const call = served.calls.get(id);
    if (call === undefined) return 'unknown';
    this.finish(served, id, call, 'tooLarge' in why ? this.tooLarge(served) : this.unusable(served, why.reason));
    return 'refused';
  }

  /** `busy` for a call that would be the 9th of its page or the 33rd of its application, with when a place is surely free. */
  private busy(served: Served, page: string): ApiFailure | undefined {
    // The waits for the document count with the calls: a call that waits is a call in flight to its page (R163).
    const calls: readonly Placed[] = [...plainCalls(served), ...served.waiters];
    const own = calls.filter((each) => each.page === page);
    if (own.length >= PAGE_CALLS) return this.full(`this page has ${String(PAGE_CALLS)}`, own);
    if (calls.length >= APP_CALLS) return this.full(`this application has ${String(APP_CALLS)}`, calls);
    return undefined;
  }

  /**
   * `busy` for a stream that would be the 3rd of its page or the 65th of its application: no time says when a place is
   * free. The streams over whose pages have not yet let go of their connections (R39) count as open.
   */
  private streamsFull(served: Served, page: string): ApiFailure | undefined {
    const places: Place[] = [...this.draining].filter((each) => each.slug === served.slug);
    const own =
      streamsOf(served).filter((each) => each.page === page).length +
      places.filter((each) => each.page === page).length;
    const all = streamsOf(served).length + places.length;
    const full = (who: string): ApiFailure => ({
      code: 'busy',
      message: `${who} streams open already`,
      retryable: true,
    });
    if (own >= PAGE_STREAMS) return full(`this page has ${String(PAGE_STREAMS)}`);
    if (all >= APP_STREAMS) return full(`this application has ${String(APP_STREAMS)}`);
    return undefined;
  }

  /** `served`'s streams are over, each told `failure` and its agent told `api_cancel`. */
  private endStreams(served: Served, failure: ApiFailure): void {
    for (const [id, flight] of [...served.calls]) if (flight.kind === 'stream') this.cut(served, id, flight, failure);
  }

  /** The soonest any of `held` is surely over is when its time is up: a place is free by then, and often much sooner. */
  private full(who: string, held: readonly Placed[]): ApiFailure {
    const soonest = Math.min(...held.map((each) => each.due));
    return {
      code: 'busy',
      message: `${who} calls in flight already`,
      retryable: true,
      retryAfterMs: Math.max(1, soonest - this.deps.now()),
    };
  }

  private askForDocument(served: Served): void {
    const id = this.newId();
    served.ask = {
      id,
      due: this.deps.now() + API_CALL_MAX_MS,
      cancelTimer: this.deps.setTimer(API_CALL_MAX_MS, () => {
        this.refuseDocument(served, `its agent did not describe its API within ${String(API_CALL_MAX_MS)} ms`);
      }),
    };
    // Not a user's call: the daemon asks, and no user id can be the harness's own handle.
    served.write({
      type: 'api_call',
      id,
      operation: 'openapi',
      user: HARNESS_HANDLE,
      params: {},
      query: {},
      deadlineMs: API_CALL_MAX_MS,
    });
  }

  /** The agent's answer to the request for its document: checked, and kept or refused. */
  private answerForDocument(served: Served, answer: ApiAnswer): 'taken' | 'refused' {
    if (answer.status !== OK) {
      this.refuseDocument(served, `its agent answered the request for its API with status ${String(answer.status)}`);
      return 'refused';
    }
    if (nestedDeeperThan(answer.body, MAX_VALUE_DEPTH)) {
      this.refuseDocument(served, `its API document is nested deeper than ${String(MAX_VALUE_DEPTH)} levels`);
      return 'refused';
    }
    const bytes = answer.body === undefined ? 0 : bytesOf(answer.body);
    if (bytes > API_ANSWER_MAX_BYTES) {
      this.refuseDocument(
        served,
        `its API document holds ${String(bytes)} bytes, more than the ${String(API_ANSWER_MAX_BYTES)} an answer may hold`,
      );
      return 'refused';
    }
    let document: ApiDocument;
    try {
      document = parseApiDocument(answer.body);
    } catch (error) {
      if (!(error instanceof ApiDocumentInvalid)) throw error;
      this.refuseDocument(served, `its API document is invalid: ${error.message}`);
      return 'refused';
    }
    if (document.major !== served.major) {
      this.refuseDocument(
        served,
        `its manifest names API major ${String(served.major)} and its agent serves major ${String(document.major)}`,
        'api_version',
      );
      return 'refused';
    }
    this.endAsk(served);
    served.document = document;
    this.deps.logger.info('api.document_ready', {
      application: served.slug,
      major: document.major,
      operations: document.operations.length,
    });
    served.decided(undefined);
    return 'taken';
  }

  /**
   * The document is not to be had: logged here, once, as the one error of that failure, `reason` saying how. The launch
   * waiting for it fails with the refusal and tells its caller, and logs nothing more of it (`streamTeamLaunch`).
   */
  private refuseDocument(served: Served, detail: string, reason: 'api_invalid' | 'api_version' = 'api_invalid'): void {
    const refusal = this.abandonDocument(served, detail, reason);
    this.deps.logger.error('api.document_refused', { application: served.slug, handle: served.handle, error: refusal });
  }

  /** The document is no longer wanted, and nothing is wrong: a stop. The launch waiting for it fails, and nothing is logged. */
  private abandonDocument(
    served: Served,
    detail: string,
    reason: 'api_invalid' | 'api_version' = 'api_invalid',
  ): ApiLaunchRefused {
    this.endAsk(served);
    const refusal = new ApiLaunchRefused(reason, `the application ${served.slug}: ${detail}`);
    served.decided(refusal);
    return refusal;
  }

  private endAsk(served: Served): void {
    served.ask?.cancelTimer();
    served.ask = undefined;
  }

  /** `call` ended by `failure` or by an answer: gone from every count, its timer and listener undone, its page told. */
  private finish(served: Served, id: string, call: Flight, result: ApiAnswer | ApiFailure): void {
    served.calls.delete(id);
    call.cancelTimer();
    call.forget();
    call.settle(result);
  }

  /** {@link finish} for a call the daemon gives up on while its agent is still there: the agent is told to stop it. */
  private cut(served: Served, id: string, call: Flight, failure: ApiFailure): void {
    this.finish(served, id, call, failure);
    served.write({ type: 'api_cancel', id });
  }

  private unusable(served: Served, problem: string): ApiFailure {
    const failure = this.failureId();
    this.deps.logger.warn('api.answer_refused', { application: served.slug, failure, reason: problem });
    return {
      code: 'api_failed',
      message: `the call failed unexpectedly; its id is ${failure}`,
      retryable: false,
    };
  }

  /** `too_large`, for an answer of `bytes` bytes, or, when it was not read to its end, of more than an answer may hold. */
  private tooLarge(served: Served, bytes?: number): ApiFailure {
    const message =
      bytes === undefined
        ? `the answer is longer than the ${String(API_ANSWER_MAX_BYTES)} bytes an answer may hold`
        : `the answer holds ${String(bytes)} bytes, more than the ${String(API_ANSWER_MAX_BYTES)} an answer may hold`;
    this.deps.logger.warn('api.answer_refused', { application: served.slug, reason: message });
    return { code: 'too_large', message, retryable: false };
  }

  /**
   * `not_running` for an application whose agent serves no API now, and whether to try again: its agent has not
   * described its API since it restarted (`served` is asking), or has gone while its team still runs (a restart is on
   * its way); never for a team that is not running, nor for an agent whose document was refused.
   */
  private notRunning(slug: string, served: Served | undefined): ApiFailure {
    const who = `the application ${slug}`;
    if (served?.ask !== undefined)
      return { code: 'not_running', message: `${who}'s API is being asked for again`, retryable: true };
    if (served === undefined && this.deps.teamRuns(slug))
      return { code: 'not_running', message: `${who}'s agent is not serving its API yet`, retryable: true };
    return { code: 'not_running', message: `${who}'s team is not running`, retryable: false };
  }

  /** `not_running`, to be tried again, for a call whose agent was replaced by a restart or a launch since it was found. */
  private replaced(slug: string): ApiFailure {
    return {
      code: 'not_running',
      message: `the application ${slug}'s agent was replaced; the call is to be tried again`,
      retryable: true,
    };
  }

  /**
   * A fresh id no call, stream or request of any agent holds: a source that repeats one is broken, and its output is not
   * used. No two agents hold one id either, so a stream is found by its id alone.
   */
  private newId(): string {
    const id = this.draw(ID_BYTES);
    if ([...this.byToken.values()].some((each) => each.calls.has(id) || each.ask?.id === id))
      throw new Error('the random source repeated a call id');
    return id;
  }

  /** `bytes` random bytes as hex; a source that gives fewer is broken, and its output is not used (PRINCIPLES §9). */
  private draw(bytes: number): string {
    const drawn = this.deps.random(bytes);
    if (drawn.length !== bytes)
      throw new Error(`asked for ${String(bytes)} random bytes and got ${String(drawn.length)}`);
    return drawn.toString('hex');
  }
}

/** The calls of `served` in flight, apart from its streams. */
function plainCalls(served: Served): Call[] {
  return [...served.calls.values()].filter((each): each is Call => each.kind === 'call');
}

/** The streams of `served` open. */
function streamsOf(served: Served): OpenStream[] {
  return [...served.calls.values()].filter((each): each is OpenStream => each.kind === 'stream');
}

function agentKey(channel: string, handle: string): string {
  return `${channel}\n${handle}`;
}
