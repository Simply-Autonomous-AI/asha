// A stream between an application's page and its container (docs/plans/chat.md, step 8; design 5.6, 5.10; R10, R36,
// R37). A page opens a stream operation; the registry of calls (api-calls.ts) sends the container an `api_call` and holds
// the id; the container posts batches of events under that id, and this file passes them to the page and bounds what
// waits for a slow one. The container numbers, keeps and resumes its events (the SDK's `EventFeed`): the daemon passes on
// the position `after` the page gave, and the lines and `reset` it gets back, and keeps nothing of them.
//
// The container is not trusted. A batch is read to 65,536 bytes (the SDK's own are at most 64 events and 49,152 bytes of
// them, so they fit with room for the one event of 16,384 bytes that may end a batch), is refused when nested deeper than
// its events may be, and is accepted only from the agent the id was given to, while the stream is open. A batch is
// checked whole before any line of it is passed on: one bad line ends the stream for the page as `api_failed`, or
// `too_large` for an event of more than 16,384 bytes, and the container is sent `api_cancel`. What is logged of it is the
// place and the rule that was broken, never a value, a position or a user.
//
// A slow page never holds up the container's post, nor another page: a line is handed to the page's write at once, and
// what is counted is what the page's socket has not taken yet (the page's write says when it has). Past 256 events or
// 1,048,576 bytes waiting for one stream, that stream ends for the page as `busy` (it connects again with the last
// position it handled) and the container is told. A stream holds no timer: it has no time (design 5.10).
//
// A stream ends in exactly one way — the container's end, the page's hang-up or its key's end (the page's route calls the
// `close` that `open` returned), the agent leaving or being replaced, the daemon's stop, a slow page, a bad batch, the
// container's own answer to the id — and every way forgets the id and gives back its place in the counts. After any, the
// page's `end` has been told once, or never when the page itself ended it, and nothing more is passed on.

import { MAX_VALUE_DEPTH, nestedDeeperThan } from '../../shared/api-document.js';
import { API_EVENT_MAX_BYTES, API_RETRY_AFTER_MAX_MS, type ApiEventLine } from '../../shared/protocol.js';
import type { Logger } from '../log.js';
import {
  isApiFailure,
  type ApiAnswer,
  type ApiCall,
  type ApiCalls,
  type ApiFailure,
  type Refusal,
} from './api-calls.js';

/** The most events a stream may have handed to its page that the page's socket has not taken yet (design 5.10). */
export const STREAM_WAITING_EVENTS = 256;
/** The most bytes of them: past it the stream ends as past 256 events does. */
export const STREAM_WAITING_BYTES = 1_048_576;

/**
 * The most bytes a batch of events is read to. The SDK's batch holds at most 64 lines and 49,152 bytes of them, and a
 * line of at most 16,384 bytes of event and its position, with the envelope's few bytes: every batch it sends fits, with
 * room for one more large event.
 */
export const EVENTS_POST_MAX_BYTES = 65_536;

/**
 * A batch is `{ events: [{ at, event }], end? }`: its envelope is an object, an array and a line, three containers a
 * value of its events has to be nested within.
 */
const ENVELOPE_LEVELS = 3;

/** A position, `at`, or the page's `last-event-id`: 1 to 128 printable ASCII characters, opaque to the daemon. */
const POSITION_PATTERN = /^[\x20-\x7e]{1,128}$/;

/**
 * Whether `text` is a position: 1 to 128 printable ASCII characters (R36, R37). Matches "0123abcd.17" and "a b"; rejects
 * "" and "é"
 * (https://regex101.com/?regex=%5E%5B%5Cx20-%5Cx7e%5D%7B1%2C128%7D%24&testString=0123abcd.17).
 */
export function isPosition(text: string): boolean {
  return POSITION_PATTERN.test(text);
}

/** What a page is told when it fell behind: it connects again with the last position it handled (design 5.10). */
export const SLOW_PAGE: ApiFailure = {
  code: 'busy',
  message: 'the page did not take its events as fast as they came; connect again with the last position it handled',
  retryable: true,
};

/** What a container's own failure of a stream that never began may hold: design 5.11's form, and the shape of a code. */
const FAILURE_CODE = /^[a-z][a-z0-9_]{0,39}$/;
const MIN_FAILURE_STATUS = 400;

/** `api_failed` as a stream's page is told of an unexpected failure: its id alone. */
function unexpectedFailure(id: string): ApiFailure {
  return { code: 'api_failed', message: `the stream failed unexpectedly; its id is ${id}`, retryable: false };
}

/**
 * The codes of design 5.11 that only the daemon may give (R43): a container that ends a stream with one of them has said
 * something it is not in a place to say (that the page's key ended, that the application is not running), and the page is
 * told `api_failed` in its place.
 */
const DAEMON_ONLY_CODES: ReadonlySet<string> = new Set([
  'unauthenticated',
  'forbidden',
  'unknown_app',
  'not_running',
  'no_api',
  'agent_left',
  'switch_off',
  'input_off',
]);

/** One line to hand a page, and the page's call back when its socket has taken it. */
export type ApiStreamWrite = (line: ApiEventLine, taken: () => void) => void;

/** What a page's stream is told once, when it ends for any reason but the page's own: no failure for the container's end. */
export type ApiStreamEnd = (why?: ApiFailure) => void;

/**
 * The stream `open` made: `close` ends it for a page that has gone or whose key has (the container is sent `api_cancel`,
 * `end` is not called); `drained` is for the page's connection having closed or taken what was written to it. However a
 * stream ended, it keeps its place in the counts until then (R39): `drained` gives it back, once, and said before the
 * stream ended, as a page that hung up says it, it means the stream never holds one.
 */
export interface OpenedStream {
  readonly close: () => void;
  readonly drained: () => void;
}

/** One stream open: who it is for, how to reach its page, and what its page has not taken yet. */
interface Stream {
  readonly id: string;
  readonly token: string;
  readonly slug: string;
  readonly page: string;
  readonly write: ApiStreamWrite;
  readonly end: ApiStreamEnd;
  /** The agent the container's calls of this stream are made to, as the log names it. */
  readonly handle: string;
  /** Gives back the place the stream holds in the counts once it is over, until its page's connection has let go (R39). */
  release: (() => void) | undefined;
  /** The page's connection has closed or taken everything: a stream over after that holds no place. */
  connectionGone: boolean;
  closed: boolean;
  waitingEvents: number;
  waitingBytes: number;
}

export interface ApiStreamsDeps {
  /** The registry that sends the container its `api_call` and holds each stream's id and place in the counts. */
  readonly calls: Pick<ApiCalls, 'openStream' | 'endStream' | 'holdPlace' | 'failureId'>;
  readonly logger: Logger;
}

/** One line of a batch that passed its checks, and what it weighs among what waits for the page. */
interface Checked {
  readonly line: ApiEventLine;
  readonly weight: number;
}

/** A batch that passed its checks: its lines, and whether the container ends the stream with it. */
interface Batch {
  readonly lines: readonly Checked[];
  readonly end: boolean;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function reasonOf(place: string, rule: string): Refusal {
  return { reason: `${place}: ${rule}` };
}

/**
 * One line of a batch: exactly `{ at, event }` or `{ at, reset: true }`, its position valid and its event no more than
 * 16,384 bytes of JSON. What it weighs is what its event and its position hold; the frame's own words are a fixed few.
 */
function lineOf(value: unknown, place: string): Checked | Refusal {
  if (!isRecord(value)) return reasonOf(place, 'is not an object');
  if (!Object.keys(value).every((name) => name === 'at' || name === 'event' || name === 'reset'))
    return reasonOf(place, 'holds more than at, event and reset');
  const at = value['at'];
  if (typeof at !== 'string' || !isPosition(at))
    return reasonOf(`${place}/at`, 'is not a position of 1 to 128 printable ASCII characters');
  const hasEvent = Object.hasOwn(value, 'event');
  const hasReset = Object.hasOwn(value, 'reset');
  if (hasEvent === hasReset) return reasonOf(place, 'is neither an event nor a reset, or both');
  if (hasReset) {
    return value['reset'] === true
      ? { line: { at, reset: true }, weight: at.length }
      : reasonOf(`${place}/reset`, 'is not true');
  }
  // A value read from JSON text, so it has JSON's form and stringifies.
  const bytes = Buffer.byteLength(JSON.stringify(value['event']));
  if (bytes > API_EVENT_MAX_BYTES) return { tooLarge: true };
  return { line: { at, event: value['event'] }, weight: bytes + at.length };
}

/** Whether `result` is a refusal and not a line that passed. */
function refused(result: Checked | Refusal): result is Refusal {
  return !('line' in result);
}

/**
 * A container's batch as hostile input: exactly `{ events: [...] }` or `{ events: [], end: true }`, no more than its
 * events may be nested, every line exactly one of an event and a reset. What it fails is a refusal naming the place and
 * the rule, never a value.
 */
function batchOf(value: unknown): Batch | Refusal {
  // Before anything recurses: the container's POST can hold a value 30,000 levels deep, which stringify cannot take.
  if (nestedDeeperThan(value, MAX_VALUE_DEPTH + ENVELOPE_LEVELS))
    return reasonOf('/', `is nested deeper than ${String(MAX_VALUE_DEPTH + ENVELOPE_LEVELS)} levels`);
  if (!isRecord(value)) return reasonOf('/', 'is not an object');
  if (!Object.keys(value).every((name) => name === 'events' || name === 'end'))
    return reasonOf('/', 'holds more than events and end');
  const events = value['events'];
  if (!Array.isArray(events)) return reasonOf('/events', 'is not a list');
  const end = value['end'];
  if (end !== undefined && end !== true) return reasonOf('/end', 'is not true');
  if (end === true && events.length > 0) return reasonOf('/events', 'a batch that ends the stream holds no events');
  if (end === undefined && events.length === 0)
    return reasonOf('/events', 'a batch that does not end the stream holds an event');
  const lines: Checked[] = [];
  for (const [at, each] of (events as unknown[]).entries()) {
    const checked = lineOf(each, `/events/${String(at)}`);
    if (refused(checked)) return checked;
    lines.push(checked);
  }
  return { lines, end: end === true };
}

/**
 * The failure a container's own answer to a stream's id is, when the stream never began: its body in design 5.11's form
 * (a code, a message, `retryable`, and perhaps `retryAfterMs`, nothing else) at a status of 400 or more; undefined for
 * any other answer, which is no failure the page can be told.
 */
function failureOfAnswer(answer: ApiAnswer): ApiFailure | undefined {
  const body = answer.body;
  if (answer.status < MIN_FAILURE_STATUS || !isRecord(body)) return undefined;
  if (!Object.keys(body).every((name) => ['code', 'message', 'retryable', 'retryAfterMs'].includes(name)))
    return undefined;
  const { code, message, retryable, retryAfterMs } = body;
  if (typeof code !== 'string' || !FAILURE_CODE.test(code)) return undefined;
  if (typeof message !== 'string' || typeof retryable !== 'boolean') return undefined;
  if (retryAfterMs === undefined) return { code, message, retryable };
  if (typeof retryAfterMs !== 'number' || !Number.isFinite(retryAfterMs) || retryAfterMs < 0) return undefined;
  // A wait of a minute at most (R44): a container's longer one is handed on as a minute.
  return { code, message, retryable, retryAfterMs: Math.min(retryAfterMs, API_RETRY_AFTER_MAX_MS) };
}

/** The registry of the streams open, one instance a daemon. */
export class ApiStreams {
  private readonly byId = new Map<string, Stream>();

  constructor(private readonly deps: ApiStreamsDeps) {}

  /** The streams open now: zero when nothing is left. */
  count(): number {
    return this.byId.size;
  }

  /**
   * Opens a stream for a page: the container is sent `api_call` with `call.after` as it was given. `write` is handed each
   * line, with the function to call once the page's socket has taken it, and `end` is told, once, how the stream ended
   * when it was not the page that ended it: no failure for the container's own end, else the failure the page is given.
   * Returns the stream, whose `close` ends it for a page that has gone, or whose key has (the container is sent
   * `api_cancel`, and `end` is not called), or the failure the page is answered with before any stream: `busy` past 2
   * streams of its page or 64 of its application, `not_running` and the rest of `ApiCalls.openStream`'s.
   */
  open(
    call: ApiCall & { readonly after?: string },
    write: ApiStreamWrite,
    end: ApiStreamEnd,
  ): OpenedStream | ApiFailure {
    const opened = this.deps.calls.openStream(call, this.registryEnded);
    if (isApiFailure(opened)) return opened;
    const stream: Stream = {
      id: opened.id,
      token: call.token,
      slug: call.slug,
      page: call.page,
      write,
      end,
      handle: opened.handle,
      release: undefined,
      connectionGone: false,
      closed: false,
      waitingEvents: 0,
      waitingBytes: 0,
    };
    this.byId.set(stream.id, stream);
    return {
      close: () => {
        this.close(stream, true);
      },
      drained: () => {
        stream.connectionGone = true;
        stream.release?.();
        stream.release = undefined;
      },
    };
  }

  /** Whether `token` was given the open stream `id`: the one question a container's POST of events is asked first. */
  holds(token: string, id: string): boolean {
    return this.byId.get(id)?.token === token;
  }

  /**
   * The agent `token`'s batch for the stream `id`, as it parsed from its POST, checked as hostile input and passed on to
   * the page line by line: `taken` when it was a good batch of a stream open and given to that agent (the stream may have
   * ended as it was passed on: a page that fell behind); `refused` when it was not, so that the stream ended `api_failed`,
   * or `too_large` for an event over 16,384 bytes, with nothing of it passed on and the container sent `api_cancel`;
   * `unknown` for any other id or agent, which changes nothing.
   */
  events(token: string, id: string, batch: unknown): 'taken' | 'refused' | 'unknown' {
    const stream = this.byId.get(id);
    if (stream?.token !== token) return 'unknown';
    const checked = batchOf(batch);
    if (!('lines' in checked)) {
      this.fail(stream, checked);
      return 'refused';
    }
    for (const { line, weight } of checked.lines) {
      if (stream.closed) return 'taken';
      this.pass(stream, line, weight);
    }
    if (checked.end) this.finish(stream, undefined, false);
    return 'taken';
  }

  /**
   * Ends the stream `id` for a POST of events the daemon could not read (it was longer than a batch may be, or was no
   * JSON): the same hold on the id as {@link events}, and the page is told what it is told of a bad batch.
   */
  refuse(token: string, id: string, why: Refusal): 'refused' | 'unknown' {
    const stream = this.byId.get(id);
    if (stream?.token !== token) return 'unknown';
    this.fail(stream, why);
    return 'refused';
  }

  /** The registry ended the stream `id` itself, and has forgotten it: the agent left, the daemon stopped, the agent answered it. */
  private readonly registryEnded = (id: string, result: ApiAnswer | ApiFailure): void => {
    const stream = this.byId.get(id);
    if (stream === undefined || stream.closed) return;
    stream.closed = true;
    this.byId.delete(id);
    this.keepPlace(stream);
    stream.end(isApiFailure(result) ? result : this.answerFailure(stream, result));
  };

  /** What the page is told of a container's ordinary answer to a stream's id: its failure, or `api_failed` for any other. */
  private answerFailure(stream: Stream, answer: ApiAnswer): ApiFailure {
    const failure = failureOfAnswer(answer);
    if (failure === undefined)
      return this.unexpected(stream, 'the answer to a stream is no failure in design 5.11 form');
    // A code of the daemon's alone is not the container's to give (R43): the page is told `api_failed`, and the log says
    // which agent said it and what.
    if (!DAEMON_ONLY_CODES.has(failure.code)) return failure;
    const id = this.deps.calls.failureId();
    this.deps.logger.warn('api.stream_refused', {
      application: stream.slug,
      failure: id,
      reason: 'a container ended a stream with a code only the daemon gives',
      handle: stream.handle,
      code: failure.code,
    });
    return unexpectedFailure(id);
  }

  /** Hands `line` to the page unless the page has `STREAM_WAITING_EVENTS` events or `STREAM_WAITING_BYTES` bytes waiting already. */
  private pass(stream: Stream, line: ApiEventLine, weight: number): void {
    if (stream.waitingEvents + 1 > STREAM_WAITING_EVENTS || stream.waitingBytes + weight > STREAM_WAITING_BYTES) {
      this.deps.logger.warn('api.stream_slow', {
        application: stream.slug,
        waitingEvents: stream.waitingEvents,
        waitingBytes: stream.waitingBytes,
      });
      this.finish(stream, SLOW_PAGE, true);
      return;
    }
    stream.waitingEvents += 1;
    stream.waitingBytes += weight;
    let taken = false;
    stream.write(line, () => {
      if (taken) return;
      taken = true;
      stream.waitingEvents -= 1;
      stream.waitingBytes -= weight;
    });
  }

  /** A batch that is no good ends the stream: `too_large` for an event past its bound, `api_failed` with an id for any other. */
  private fail(stream: Stream, why: Refusal): void {
    if ('tooLarge' in why) {
      this.deps.logger.warn('api.stream_refused', {
        application: stream.slug,
        reason: 'a batch or an event is too large',
      });
      this.finish(
        stream,
        {
          code: 'too_large',
          message: `a stream event holds at most ${String(API_EVENT_MAX_BYTES)} bytes, and a batch at most ${String(EVENTS_POST_MAX_BYTES)}`,
          retryable: false,
        },
        true,
      );
      return;
    }
    this.finish(stream, this.unexpected(stream, why.reason), true);
  }

  /** `api_failed`, as every unexpected failure is told: its id alone, the reason logged under it. */
  private unexpected(stream: Stream, reason: string): ApiFailure {
    const failure = this.deps.calls.failureId();
    this.deps.logger.warn('api.stream_refused', { application: stream.slug, failure, reason });
    return unexpectedFailure(failure);
  }

  /** Ends `stream` and tells its page, once; `tell` also sends the container `api_cancel`. */
  private finish(stream: Stream, why: ApiFailure | undefined, tell: boolean): void {
    if (this.close(stream, tell)) stream.end(why);
  }

  /**
   * The stream is over: forgotten here and in the registry, its place in the counts kept (R39). False when it was over
   * already.
   */
  private close(stream: Stream, tell: boolean): boolean {
    if (stream.closed) return false;
    stream.closed = true;
    this.byId.delete(stream.id);
    this.keepPlace(stream);
    this.deps.calls.endStream(stream.token, stream.id, tell);
    return true;
  }

  /**
   * However a stream ended, its page's connection may still hold what was written to it and not read, so its place in
   * the counts of its page and its application is kept until the connection has let go (R39): the bound on what waits
   * for pages holds for the daemon and not for one stream. Taken before the registry forgets the stream, so the counts
   * never dip; none for a page whose connection is gone already, a hang-up.
   */
  private keepPlace(stream: Stream): void {
    if (!stream.connectionGone) stream.release = this.deps.calls.holdPlace(stream.slug, stream.page);
  }
}
