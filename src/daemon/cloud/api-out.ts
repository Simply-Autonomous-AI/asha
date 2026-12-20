// The relay's frames out for an application's own API (docs/plans/chat.md, design 5.9 to 5.11; the Part 2 list S1 with
// the review's S-c, S-e, S-f, S-h, S-n, N1, N4 and N10; R40, R103, R116, R122, R136): what the daemon answered a page's
// call, or streams to it, put to the session as `api_res` frames and one `api_end`, through a sink that is the channel
// relay's `queueApi`. One instance a session. It builds no event: it frames what the daemon wrote.
//
// - An answer or a stream (N10): a response of `content-type: text/event-stream` and status 200 is a stream, any other an
//   answer, so a container's 404 for a stream's path is an answer. A daemon answer marked `asha-failure: 1` (R40) is an
//   `api_end` with that failure and no `api_res`; a container's answer, whatever its status, is `api_res`.
// - An answer is cut into at most 4 parts of at most 16,384 bytes, each on a character; one that four such parts do not
//   hold ends `too_large`. A stream's part 0 is its head, `status` 200, sent at once; its events are packed by their
//   serialised size, at most 64 and 65,536 bytes a part, and a part leaves at most each 500 ms unless it is full, so a
//   stream takes at most two of the group's four frames a second and the answers beside it are not starved.
// - An event is the daemon's data line, parsed: `{id?, type, data}`, `id` the line's position `at` for an application's
//   `event` and `reset` lines and absent for every other (the daemon's SSE has no `id:` line). An event over 17,408 bytes
//   has its text cut at a character with the transcripts' marker (N4); each is checked with `apiEventProblem` before it is
//   packed, and one refused ends the call `api_failed` with a log line that names its type, after the events before it
//   (R136). A data line that is not JSON ends the call `api_failed`, not retryable.
// - What leaves (N1, R116, R122): every string of an answer, an event and a failure passes through `cleaner(secrets)`
//   again, before any cut, so a secret across a part's boundary is redacted whole. An answer is cleaned as its text, with
//   each secret also as JSON writes it inside a string. A model's text piece is redacted for whole secrets alone: its edges
//   are not the text's, and SessionContent already held back any half of a secret (T7a's second review). A reasoning or
//   tool-argument piece is never written by SessionContent; one that reached here would end the call, unsent.
// - It relies on SessionContent's PieceRedactor (N4 of review 2): a secret split across two text pieces is caught there,
//   which holds back a piece's tail while it could begin a secret; this redacts whole secrets in a piece, never halves.
// - Not dropped, never (S-h): frames waiting past the lane are at most 64 and 1 MiB, of which the frames of calls not
//   marked live may fill 60 and 782,336 bytes, so a live stream always has room for four of its largest parts. A call
//   whose frames would not fit ends `busy` (2 s), a stream at its next part; nothing that waits is dropped for another.
//   An `api_end` always gets in: one a call, after its last `api_res`. Live frames are handed first; at most 2 of each
//   mark wait in the relay at a time, which holds at most 4 of them in the lane.
// - A stream's joiner (I3, R184), where its caller gives one: two events waiting next to each other in its open part
//   that the joiner joins go as one, cleaned of whole secrets again and checked; a sealed part is never touched. It is
//   offered only two events with no `id` and neither a `reset` nor the `end`, as frozen copies; one that throws ends the
//   stream `api_failed`, not retryable, logged with none of its words (N1 and the Minor of review 2). The 250 ms look
//   runs only while a frame waits or an open part holds an event: none for an idle stream.
// - A call's id is taken once a session: a repeated one is refused while its call runs and after it ended (the last
//   1,024 kept). A cancel drops the call's frames not yet handed and ends it `hung_up`; the session's end, a sink that
//   refuses, or one that says the session is gone (asked at every chunk a stream reads, its heartbeats too), stops every
//   stream and sends nothing more.
// - The channels' off (R195): the relay drops every API frame it holds, sends the `ch_list` off, and latches what each
//   call lost until this looks, told at once. Then every open call ends with one bare `api_end` `switch_off`, not
//   retryable, its count the parts that left, and what waits here is dropped; a call whose end the relay held is ended so
//   by the relay itself. Nothing else of the API leaves while they are off: a call begun then is answered `switch_off` at
//   once (`begin` says `off`), and one after the next on is served. An off and on again before this looks ends the calls
//   of before at its next look, as if it had looked: the relay takes no frame of the session's until then.

import type { Logger } from '../log.js';
import { redact } from '../modules/redact.js';
import type { Schedule } from '../refusal-log/index.js';
import { cutString } from '../transcripts/index.js';
import { nestedDeeperThan } from '../../shared/api-document.js';
import { API_ANSWER_MAX_BYTES } from '../../shared/protocol.js';
import { SseDecoder, SseProtocolError } from '../../shared/sse.js';
import {
  API_LIMITS,
  apiEndBody,
  apiEndOk,
  apiEventProblem,
  apiResBody,
  type ApiEvent,
  type ApiFailure,
} from './api-frames.js';
import { cleaner, type Clean } from './channel-content.js';

type Fields = Readonly<Record<string, unknown>>;

/** The two kinds this sends. */
type ApiOutKind = 'api_res' | 'api_end';

/** Where the frames go: the channel relay, for one session (T8b binds it). */
export interface ApiOutSink {
  /** `ChannelRelay.queueApi(sid, kind, body, live)`: false when the session is no longer open. */
  queue(kind: ApiOutKind, body: Fields, live: boolean): boolean;
  /**
   * `ChannelRelay.apiHeld(sid, live)`: the session's frames of this mark the relay holds and has not put in the lane;
   * undefined once the session is gone, and ApiOut then ends as at `close()`.
   */
  held(live: boolean): number | undefined;
  /**
   * `ChannelRelay.apiSwitch(sid)` (R195): whether the channels are off now, and what of each call the relay dropped at an
   * off since the last look, taken once; undefined once the session is gone.
   */
  look(): { readonly off: boolean; readonly cut: ReadonlyMap<string, number> | undefined } | undefined;
  /** `ChannelRelay.apiSwitchOff(sid, id, count, live)`: a call's bare `api_end` `switch_off`, the relay's own. */
  switchOff(id: string, count: number, live: boolean): boolean;
  /** `ChannelRelay.onApiCut(sid, watcher)`: told at once when the channels go off; returns its own stop. */
  onCut(watcher: () => void): () => void;
}

/**
 * What `begin` made of an id: `begun`, the call is ApiOut's and the caller asks the daemon; `repeated`, an id this session
 * already took, ignored; `off`, the channels are off and the call was answered `switch_off` (R195); `closed`, the
 * session ended. Only `begun` is asked of the daemon.
 */
export type ApiBegin = 'begun' | 'repeated' | 'off' | 'closed';

/**
 * A stream's joiner (I3, R184): the event that stands for `earlier` and then `later`, two events of the call waiting next
 * to each other in its open part, or undefined to keep them apart. ApiOut knows no kind of event; the caller (T8b) gives
 * one for the watch stream's model pieces. Its result is cleaned of whole secrets again, and taken only where it is an
 * event of the form within 17,408 bytes and its part still fits; otherwise both go as they are.
 */
export type ApiJoin = (earlier: ApiEvent, later: ApiEvent) => ApiEvent | undefined;

/**
 * The caller's stop of a call (T8b review 1, I2): told at once, with the reason's code, when ApiOut ends the call for
 * any reason but the daemon's own answer — an off (`switch_off`), a cancel (`hung_up`), the session's close (`closed`)
 * or a failure of the caller's or of its own (its code) — so the daemon's call ends then too, whether it waits for its
 * head or streams. Never told of a call that ends with the daemon's answer, nor more than once.
 */
export type ApiStop = (why: string) => void;

interface ApiOutClock {
  now(): number;
  readonly schedule: Schedule;
}

export interface ApiOutDeps {
  readonly sink: ApiOutSink;
  readonly clock: ApiOutClock;
  readonly logger: Logger;
  /** The harness's secrets, read at each write. */
  readonly secrets: () => readonly string[];
  /** The session's caller, for the log alone. */
  readonly cal: string;
}

/** A response's header names in lower case. */
type ApiHead = Readonly<Record<string, string>>;

/** What the daemon gave a call: its whole text, or its body as it arrives and a way to stop it. */
export type DaemonResponse =
  | { readonly status: number; readonly head: ApiHead; readonly text: string }
  | {
      readonly status: number;
      readonly head: ApiHead;
      readonly chunks: AsyncIterable<string>;
      /** Ends the daemon call: the body is not read further. */
      readonly stop: () => void;
    };

/** The widest character in UTF-8. */
const FOUR_BYTES = 4;
/** The most frames waiting past the lane, and their bytes (S-h). */
const API_WAITING_FRAMES = 64;
const API_WAITING_BYTES = 1_048_576;
/** A part's own fields round its events: `k`, `id`, `part` and `status`, well within this (the review's M3). */
const PART_FIELDS_BYTES = 1_024;
/** What of them the frames of a live call alone may use: four of its largest parts. */
const API_LIVE_ROOM_FRAMES = 4;
const API_LIVE_ROOM_BYTES = API_LIVE_ROOM_FRAMES * (API_LIMITS.eventsTotal + PART_FIELDS_BYTES);
/** The most frames of one mark the relay holds before it puts them in the lane. */
const API_RELAY_HELD = 2;
/** The call ids a session remembers, so a repeated one is refused. */
export const API_IDS_KEPT = 1_024;
/** A stream's part leaves at most this often, unless it is full. */
export const API_STREAM_PART_MS = 500;
/**
 * The longest answer that four parts cut on a character always hold (M1): each of the first three parts can end up to 3
 * bytes short of its 16,384, before a character of four bytes. Longer, up to 65,536, depends on the characters; the
 * text is the answer as it is cleaned.
 */
export const API_PARTS_SURE_BYTES = API_LIMITS.parts * API_LIMITS.text - (API_LIMITS.parts - 1) * (FOUR_BYTES - 1);
/** How often what waits is looked at again. */
const TICK_MS = 250;
/** A stream's head: part 0's status. */
const STREAM_STATUS = 200;
const FAILURE_HEADER = 'asha-failure';
/** An id of the form, to check a failure alone with `apiEndOk`. */
const FAILURE_PROBE_ID = 'x';
const SSE_TYPE = 'text/event-stream';

/** How long a page waits before it asks again after `busy`. */
const BUSY_WAIT_MS = 2_000;
const BUSY: ApiFailure = {
  code: 'busy',
  message: 'the server has too many answers waiting for this page; try again shortly',
  retryable: true,
  retryAfterMs: BUSY_WAIT_MS,
};
const TOO_LARGE: ApiFailure = {
  code: 'too_large',
  message: 'the answer is larger than a page is sent',
  retryable: false,
};
/** The reasons the caller's stop is told at an off and at the session's close. */
const SWITCH_OFF_CODE = 'switch_off';
const CLOSED_CODE = 'closed';
const NOT_SSE: ApiFailure = { code: 'api_failed', message: 'the stream was not in its format', retryable: false };
const BAD_EVENT: ApiFailure = {
  code: 'api_failed',
  message: 'the stream held an event the relay does not carry',
  retryable: false,
};
const BROKE_OFF: ApiFailure = { code: 'api_failed', message: 'the stream broke off; connect again', retryable: true };
const NOT_FRAMED: ApiFailure = {
  code: 'api_failed',
  message: 'the server could not put its answer in frames',
  retryable: false,
};
const CANCELLED: ApiFailure = { code: 'hung_up', message: 'the page cancelled the call', retryable: false };
const JOIN_FAILED: ApiFailure = {
  code: 'api_failed',
  message: "the server could not join the stream's events",
  retryable: false,
};

/** Why a call failed, as its log line says it: a word of this file's, never the daemon's text. */
type FailedWhy = 'event' | 'format' | 'read' | 'piece' | 'failure' | 'frame' | 'too_large' | 'join';

interface Call {
  readonly id: string;
  readonly live: boolean;
  /** Its `api_res` frames made: waiting here, held by the relay, or sent. */
  made: number;
  /** Its end is made, or the session ended. */
  over: boolean;
  /** A stream's part being filled, and its serialised bytes; undefined for an answer. */
  open: ApiEvent[] | undefined;
  openBytes: number;
  /** When its last part was made. */
  partAt: number;
  /** Its `api_res` frames handed to the relay: at an off, those the relay dropped are taken from them (R195). */
  handed: number;
  stop: (() => void) | undefined;
  /** The caller's stop, where it gave one: see {@link ApiStop}. */
  readonly halt: ApiStop | undefined;
  /** A stream's joiner, where the caller gave one. */
  readonly join: ApiJoin | undefined;
}

/** Whether a call ended, read anew: a method called since the last look may have ended it. */
const overOf = (call: Call): boolean => call.over;

interface Waiting {
  readonly call: Call;
  readonly kind: ApiOutKind;
  readonly body: Fields;
  readonly bytes: number;
}

const bytesOf = (text: string): number => Buffer.byteLength(text, 'utf8');
const frameBytes = (kind: ApiOutKind, body: Fields): number => bytesOf(JSON.stringify({ k: kind, ...body }));

function isRecord(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const UTF8_ONE = 0x80;
const UTF8_TWO = 0x800;
const UTF8_THREE = 0x1_00_00;
const ONE = 1;
const TWO = 2;
const THREE = 3;
const FOUR = 4;

/** A code point's UTF-8 bytes (a lone surrogate is three, as Node writes it: U+FFFD). */
function utf8Size(char: string): number {
  const point = char.codePointAt(0) ?? 0;
  if (point < UTF8_ONE) return ONE;
  if (point < UTF8_TWO) return TWO;
  return point < UTF8_THREE ? THREE : FOUR;
}

/** `text` cut into pieces of at most `most` UTF-8 bytes each, never inside a character; one piece for an empty text. */
function partsOf(text: string, most: number): string[] {
  const parts: string[] = [];
  let start = 0;
  let size = 0;
  let at = 0;
  for (const char of text) {
    const width = utf8Size(char);
    if (size + width > most) {
      parts.push(text.slice(start, at));
      start = at;
      size = 0;
    }
    size += width;
    at += char.length;
  }
  parts.push(text.slice(start));
  return parts;
}

/** `text` within `most` bytes: cut on a character with the transcripts' marker, the marker inside the bound. */
function within(text: string, most: number): string {
  let cap = most;
  let out = cutString(text, cap);
  while (bytesOf(out) > most && cap > 0) {
    cap = Math.max(0, cap - (bytesOf(out) - most));
    out = cutString(text, cap);
  }
  return out;
}

/** Each secret, and each as JSON writes it inside a string where that differs: what an answer's text is cleaned of. */
function withEscaped(secrets: readonly string[]): string[] {
  return secrets.flatMap((secret) => {
    const escaped = JSON.stringify(secret).slice(1, -1);
    return escaped === secret ? [secret] : [secret, escaped];
  });
}

/** A copy of JSON data with each string and key passed through `clean`. Only for data no deeper than an event's. */
function cleanedValue(value: unknown, clean: (text: string) => string): unknown {
  if (typeof value === 'string') return clean(value);
  if (Array.isArray(value)) return value.map((each: unknown) => cleanedValue(each, clean));
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, each]) => [clean(key), cleanedValue(each, clean)]));
}

/** The record holding an event's long text, where the daemon writes one: a model piece's or a message's. */
function textHolder(data: Record<string, unknown>): Record<string, unknown> | undefined {
  if (typeof data['text'] === 'string') return data;
  const held = data['message'];
  return isRecord(held) && typeof held['text'] === 'string' ? held : undefined;
}

/**
 * S-e, N4: an event over its bound with its text cut on a character, with the marker, until it fits; the saved message
 * is whole in the application's own answer. `event`'s data is this file's own copy, so it is cut in place.
 */
function fitted(event: ApiEvent): ApiEvent {
  const size = (): number => bytesOf(JSON.stringify(event));
  if (size() <= API_LIMITS.event || !isRecord(event.data)) return event;
  const holder = textHolder(event.data);
  if (holder === undefined) return event;
  const whole = String(holder['text']);
  let cap = bytesOf(whole);
  while (size() > API_LIMITS.event && cap > 0) {
    cap = Math.max(0, cap - (size() - API_LIMITS.event));
    holder['text'] = cutString(whole, cap);
  }
  return event;
}

/** The Minor of review 2: an event a joiner may be offered, one with no position and neither a reset nor the end. */
const plain = (event: ApiEvent): boolean => event.id === undefined && event.type !== 'reset' && event.type !== 'end';

/** A deep copy that cannot be written to: what a joiner is given, so it changes nothing of ApiOut's. */
function frozenCopy(event: ApiEvent): ApiEvent {
  const freeze = (value: unknown): unknown => {
    if (typeof value === 'object' && value !== null) Object.values(value).forEach(freeze);
    return Object.freeze(value);
  };
  return freeze(structuredClone(event)) as ApiEvent;
}

/** Whether a head names a server-sent event stream: its content type, its parameters aside. */
function isStream(status: number, head: ApiHead): boolean {
  const type = (head['content-type'] ?? '').split(';')[0]?.trim().toLowerCase();
  return status === STREAM_STATUS && type === SSE_TYPE;
}

/** The serialised bytes of an array of events of these sizes. */
const arrayBytes = (count: number, sum: number): number => TWO + sum + Math.max(0, count - 1);

/** The frames of an application's own API of one session, out. */
export class ApiOut {
  private readonly calls = new Map<string, Call>();
  /** Every id taken, oldest first, the last {@link API_IDS_KEPT} kept. */
  private readonly seen = new Set<string>();
  private readonly list: Waiting[] = [];
  private listBytes = 0;
  private timer: (() => void) | undefined;
  private ended = false;
  private readonly clean: Clean;
  /** A model piece's cleaning, and a join's: whole secrets alone (T7a's M1). */
  private readonly whole: Clean;

  /** Stops the relay's word of an off. */
  private readonly unwatch: () => void;

  constructor(private readonly deps: ApiOutDeps) {
    this.clean = cleaner(deps.secrets);
    this.whole = (text: string): string => redact(text, deps.secrets(), { leading: false, trailing: false });
    // R195: at the off, at once, every open call ends.
    this.unwatch = deps.sink.onCut(() => {
      this.pump();
    });
  }

  /** The frames waiting past the lane, `api_end` frames among them, and the bytes of the rest. */
  get waiting(): { readonly frames: number; readonly bytes: number } {
    return { frames: this.list.length, bytes: this.listBytes };
  }

  /**
   * Takes a call's id, `live` for a frame of `GET /v1/channel` (S-n), with a stream's joiner where it has one (I3), and
   * the caller's stop of it (T8b review 1, I2): see {@link ApiBegin}. A repeated id is ignored (S-h); while the channels
   * are off the call is answered `switch_off` at once and its id is taken (R195); `halt` is told of neither, the call
   * not being the caller's to make.
   */
  begin(id: string, live: boolean, join?: ApiJoin, halt?: ApiStop): ApiBegin {
    if (this.ended) return 'closed';
    if (this.calls.has(id) || this.seen.has(id)) return 'repeated';
    const off = this.look();
    if (off === undefined) return 'closed';
    this.seen.add(id);
    const oldest = this.seen.values().next();
    if (this.seen.size > API_IDS_KEPT && oldest.done !== true) this.seen.delete(oldest.value);
    if (off) {
      this.deps.sink.switchOff(id, 0, live);
      return 'off';
    }
    this.calls.set(id, {
      id,
      live,
      made: 0,
      over: false,
      open: undefined,
      openBytes: 0,
      partAt: 0,
      handed: 0,
      stop: undefined,
      halt,
      join,
    });
    return 'begun';
  }

  /** What the daemon gave a call begun here, framed; it settles once the response is read, and never rejects. */
  async respond(id: string, response: DaemonResponse): Promise<void> {
    const call = this.calls.get(id);
    const stop = 'chunks' in response ? response.stop : undefined;
    if (call === undefined || call.over) {
      stop?.();
      // A call ended meanwhile (cancelled, cut at an off, or the session) is no fault; one never begun is the caller's defect.
      if (call === undefined && !this.ended && !this.seen.has(id))
        this.deps.logger.error('cloud.api_unknown_call', {
          cal: this.deps.cal,
          error: new Error('a response for a call this session never began'),
        });
      return;
    }
    call.stop = stop;
    if (isStream(response.status, response.head)) {
      if (!('chunks' in response)) {
        this.startStream(call);
        this.streamText(call, new SseDecoder(), response.text);
        if (!overOf(call)) this.finish(call);
        return;
      }
      await this.readStream(call, response.chunks);
      return;
    }
    const text = 'chunks' in response ? await this.readAnswer(call, response.chunks) : response.text;
    if (text === undefined || overOf(call)) return;
    if (response.head[FAILURE_HEADER] === '1') this.daemonFailure(call, text);
    else this.answer(call, response.status, text);
  }

  /** Ends a call begun here with a failure of the caller's (T8b's): its message is cleaned and held to 200 bytes. */
  fail(id: string, failure: ApiFailure): void {
    const call = this.calls.get(id);
    if (call === undefined || call.over) return;
    this.end(call, this.failureOf({ ...failure }));
  }

  /**
   * The page cancelled a call: its frames not yet handed to the relay are dropped, an end already made with them, and it
   * ends `hung_up`, counting what the relay was given. An id with no call here (never begun, or its end already handed)
   * is no call.
   */
  cancel(id: string): void {
    const call = this.calls.get(id);
    if (call === undefined) return;
    for (let index = this.list.length - 1; index >= 0; index -= 1) {
      const each = this.list[index];
      if (each?.call !== call) continue;
      this.list.splice(index, 1);
      if (each.kind === 'api_res') {
        this.listBytes -= each.bytes;
        call.made -= 1;
      }
    }
    call.open = undefined;
    call.over = false;
    this.end(call, CANCELLED);
  }

  /** The session ended: every stream is stopped, nothing waits, and nothing more is sent or taken. */
  close(): void {
    if (this.ended) return;
    this.ended = true;
    this.unwatch();
    this.timer?.();
    this.timer = undefined;
    this.calls.forEach((call) => {
      const open = !call.over;
      call.over = true;
      call.open = undefined;
      call.stop?.();
      if (open) call.halt?.(CLOSED_CODE);
    });
    this.calls.clear();
    this.list.splice(0);
    this.listBytes = 0;
  }

  // ------------------------------------------------------------------ an answer

  /** The body of a response that is not a stream, read to its bound: undefined once the call ended over it. */
  private async readAnswer(call: Call, chunks: AsyncIterable<string>): Promise<string | undefined> {
    let text = '';
    try {
      for await (const chunk of chunks) {
        if (call.over) return undefined;
        text += chunk;
        if (bytesOf(text) > API_ANSWER_MAX_BYTES) {
          this.failed(call, 'too_large', TOO_LARGE);
          return undefined;
        }
      }
    } catch (error) {
      if (call.over) return undefined;
      this.deps.logger.error('cloud.api_call_failed', { cal: this.deps.cal, why: 'read', error });
      this.end(call, BROKE_OFF);
      return undefined;
    }
    return call.over ? undefined : text;
  }

  /** R40: the daemon's own failure, its named fields alone, its message cleaned and held to 200 bytes. */
  private daemonFailure(call: Call, text: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    // The daemon's own end: its call is over, and the caller's stop is not told.
    this.end(call, this.failureOf(isRecord(parsed) ? parsed : {}), false);
  }

  /**
   * A failure as it is sent: `code`, `message`, `retryable` and `retryAfterMs` copied by name, the message cleaned and
   * within 200 bytes. One not of design 5.11's form ends the call `api_failed`, with a log line.
   */
  private failureOf(given: Fields): ApiFailure {
    const { code, message, retryable, retryAfterMs } = given;
    if (
      typeof code === 'string' &&
      typeof message === 'string' &&
      typeof retryable === 'boolean' &&
      (retryAfterMs === undefined || typeof retryAfterMs === 'number')
    ) {
      const failure: ApiFailure = {
        code,
        message: within(this.clean(message), API_LIMITS.message),
        retryable,
        ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      };
      if (apiEndOk({ k: 'api_end', id: FAILURE_PROBE_ID, count: 0, failure })) return failure;
    }
    this.deps.logger.warn('cloud.api_call_failed', { cal: this.deps.cal, why: 'failure' });
    return NOT_FRAMED;
  }

  /** An answer: cleaned whole, then cut into at most 4 parts, all of them let in together or the call ends `busy`. */
  private answer(call: Call, status: number, text: string): void {
    const cleaned = cleaner(() => withEscaped(this.deps.secrets()))(text);
    const parts = partsOf(cleaned, API_LIMITS.text);
    if (parts.length > API_LIMITS.parts) {
      this.failed(call, 'too_large', TOO_LARGE);
      return;
    }
    let bodies: Fields[];
    try {
      bodies = parts.map((part, index) =>
        apiResBody({
          id: call.id,
          part: index,
          parts: parts.length,
          ...(index === 0 ? { status } : {}),
          text: part,
        }),
      );
    } catch (error) {
      this.deps.logger.error('cloud.api_call_failed', { cal: this.deps.cal, why: 'frame', error });
      this.end(call, NOT_FRAMED);
      return;
    }
    const frames = bodies.map((body) => ({ call, kind: 'api_res' as const, body, bytes: frameBytes('api_res', body) }));
    if (!this.fits(frames, call.live)) {
      this.end(call, BUSY);
      return;
    }
    frames.forEach((frame) => {
      this.put(frame);
    });
    call.made = frames.length;
    this.end(call);
  }

  // ------------------------------------------------------------------ a stream

  private startStream(call: Call): void {
    call.open = [];
    call.openBytes = arrayBytes(0, 0);
    this.pump();
  }

  /** Reads a stream to its end, its own end line, a fault or the call's end, whichever comes first. */
  private async readStream(call: Call, chunks: AsyncIterable<string>): Promise<void> {
    this.startStream(call);
    const decoder = new SseDecoder();
    try {
      for await (const chunk of chunks) {
        if (call.over) return;
        this.streamText(call, decoder, chunk);
        if (overOf(call)) return;
        this.pump();
      }
    } catch (error) {
      if (call.over) return;
      this.deps.logger.error('cloud.api_call_failed', { cal: this.deps.cal, why: 'read', error });
      this.finish(call, BROKE_OFF);
      return;
    }
    if (!call.over) this.finish(call);
  }

  /**
   * One chunk of a stream's text, a line at a time, so the events a line before a fault completed are kept: each event
   * packed, and a line that breaks the format ends the call after them.
   */
  private streamText(call: Call, decoder: SseDecoder, text: string): void {
    for (const piece of text.split(/(?<=\n)/)) {
      let lines: unknown[];
      try {
        lines = decoder.push(piece);
      } catch (error) {
        if (!(error instanceof SseProtocolError)) throw error;
        this.failed(call, 'format', NOT_SSE, undefined, true);
        return;
      }
      for (const line of lines) {
        this.take(call, line);
        if (call.over) return;
      }
    }
  }

  /** One of the daemon's data lines, parsed: an event cleaned, fitted, checked and packed. */
  private take(call: Call, line: unknown): void {
    if (!isRecord(line) || typeof line['type'] !== 'string') {
      this.failed(call, 'format', NOT_SSE, undefined, true);
      return;
    }
    const type = line['type'];
    if (type === 'model_delta' && line['part'] !== 'text') {
      this.failed(call, 'piece', BAD_EVENT, undefined, true);
      return;
    }
    const piece = type === 'model_delta';
    // A model's piece: whole secrets alone (T7a's M1). Any other string: the cleaner, as the saved text was.
    const clean = piece ? this.whole : this.clean;
    const data = nestedDeeperThan(line, API_LIMITS.dataDepth) ? line : cleanedValue(line, clean);
    const at = isRecord(data) ? data['at'] : undefined;
    const positioned = (type === 'event' || type === 'reset') && typeof at === 'string';
    const event = fitted({ ...(positioned ? { id: at } : {}), type, data });
    const problem = apiEventProblem(event);
    if (problem !== undefined) {
      this.failed(call, 'event', BAD_EVENT, problem, true);
      return;
    }
    this.pack(call, event);
    // The stream's own end passes through as an event; the call's end follows it (S-f).
    if (type === 'end') this.finish(call);
  }

  /** An event into the call's open part, joined with the one before it where the call's joiner says; a part that cannot take it is made first. */
  private pack(call: Call, event: ApiEvent): void {
    const open = call.open;
    if (open === undefined || this.joined(call, open, event) !== 'apart') return;
    const size = bytesOf(JSON.stringify(event));
    const after = arrayBytes(open.length + 1, call.openBytes - arrayBytes(open.length, 0) + arrayBytes(0, 0) + size);
    if (open.length >= API_LIMITS.events || after > API_LIMITS.eventsTotal) {
      if (!this.makePart(call)) return;
    }
    const now = call.open ?? [];
    const sum = call.openBytes - arrayBytes(now.length, 0) + size;
    now.push(event);
    call.openBytes = arrayBytes(now.length, sum);
  }

  /**
   * I3: `event` and the open part's last event made one, as the call's joiner says: false where it has none, says no,
   * or gives what is not an event of the form within its bound, or past the part's bytes. A sealed part is never
   * touched: only what waits in the open part is joined, so the order stays.
   */
  private joined(call: Call, open: ApiEvent[], event: ApiEvent): 'joined' | 'apart' | 'failed' {
    const last = open.at(-1);
    if (call.join === undefined || last === undefined || !plain(last) || !plain(event)) return 'apart';
    let given: ApiEvent | undefined;
    try {
      given = call.join(frozenCopy(last), frozenCopy(event));
    } catch {
      // N1: the joiner's own defect; its words are never logged, as they may hold what it was given.
      this.failed(call, 'join', JOIN_FAILED, undefined, true);
      return 'failed';
    }
    if (given === undefined || nestedDeeperThan(given.data, API_LIMITS.dataDepth)) return 'apart';
    const joined: ApiEvent = { ...given, data: cleanedValue(given.data, this.whole) };
    const size = bytesOf(JSON.stringify(joined));
    const sum = call.openBytes - arrayBytes(open.length, 0) - bytesOf(JSON.stringify(last)) + size;
    // apiEventProblem holds the join to an event's 17,408 bytes, as it holds every event.
    if (arrayBytes(open.length, sum) > API_LIMITS.eventsTotal || apiEventProblem(joined) !== undefined) return 'apart';
    open[open.length - 1] = joined;
    call.openBytes = arrayBytes(open.length, sum);
    return 'joined';
  }

  /** The call's open part made a frame and put in the list; false when it would not fit, and the call ended `busy`. */
  private makePart(call: Call): boolean {
    const events = call.open ?? [];
    let body: Fields;
    try {
      body = apiResBody({
        id: call.id,
        part: call.made,
        ...(call.made === 0 ? { status: STREAM_STATUS } : {}),
        events,
      });
    } catch (error) {
      this.deps.logger.error('cloud.api_call_failed', { cal: this.deps.cal, why: 'frame', error });
      call.open = undefined;
      this.end(call, NOT_FRAMED);
      return false;
    }
    const frame = { call, kind: 'api_res' as const, body, bytes: frameBytes('api_res', body) };
    if (!this.fits([frame], call.live)) {
      call.open = undefined;
      this.end(call, BUSY);
      return false;
    }
    this.put(frame);
    call.made += 1;
    call.partAt = this.deps.clock.now();
    call.open = [];
    call.openBytes = arrayBytes(0, 0);
    return true;
  }

  /** A stream that ended: what it holds goes out, its head too if it is all, then its end. */
  private finish(call: Call, failure?: ApiFailure): void {
    if (call.over) return;
    const open = call.open;
    if (open !== undefined && (open.length > 0 || call.made === 0) && !this.makePart(call)) return;
    call.open = undefined;
    this.end(call, failure);
  }

  /** A call that failed over what the daemon wrote: one log line, then its end; a stream's good events go first. */
  private failed(call: Call, why: FailedWhy, failure: ApiFailure, problem?: string, stream = false): void {
    // Two literal calls, so the log-privacy guard (A15) reads every field of each.
    if (problem === undefined) this.deps.logger.warn('cloud.api_call_failed', { cal: this.deps.cal, why });
    else this.deps.logger.warn('cloud.api_call_failed', { cal: this.deps.cal, why, problem });
    if (stream) this.finish(call, failure);
    else this.end(call, failure);
  }

  // ------------------------------------------------------------------ the list and the lane

  /** Whether `frames` fit what waits: a live call's in the whole list, any other's in what the live frames leave. */
  private fits(frames: readonly { readonly bytes: number }[], live: boolean): boolean {
    const most = live ? API_WAITING_FRAMES : API_WAITING_FRAMES - API_LIVE_ROOM_FRAMES;
    const mostBytes = live ? API_WAITING_BYTES : API_WAITING_BYTES - API_LIVE_ROOM_BYTES;
    const frameCount = this.list.filter((each) => each.kind === 'api_res').length;
    const bytes = frames.reduce((sum, each) => sum + each.bytes, 0);
    return frameCount + frames.length <= most && this.listBytes + bytes <= mostBytes;
  }

  private put(frame: Waiting): void {
    this.list.push(frame);
    if (frame.kind === 'api_res') this.listBytes += frame.bytes;
  }

  /**
   * The call's end, once: after its last `api_res`, whatever the list holds. One with a failure that is not the daemon's
   * own answer (`halt` false) tells the caller's stop, with the failure's code.
   */
  private end(call: Call, failure?: ApiFailure, halt = true): void {
    if (call.over) return;
    call.over = true;
    call.open = undefined;
    call.stop?.();
    if (failure !== undefined && halt) call.halt?.(failure.code);
    const body = apiEndBody({ id: call.id, count: call.made, ...(failure === undefined ? {} : { failure }) });
    this.list.push({ call, kind: 'api_end', body, bytes: frameBytes('api_end', body) });
    this.pump();
  }

  /**
   * Hands the relay what it may hold now, live frames first: a stream's open part is made when nothing of its call
   * waits and its pace allows, and the list is looked at again each 250 ms while anything waits or is open.
   */
  private pump(): void {
    if (this.ended) return;
    const off = this.look();
    if (off === undefined || off) return;
    const now = this.deps.clock.now();
    this.calls.forEach((call) => {
      const open = call.open;
      if (open === undefined || call.over || this.list.some((each) => each.call === call)) return;
      const head = call.made === 0;
      if (head || (open.length > 0 && now - call.partAt >= API_STREAM_PART_MS)) this.makePart(call);
    });
    if (!this.hand(true) || !this.hand(false)) return;
    this.arm();
  }

  /**
   * The list's frames of one mark to the relay while it holds fewer than 2 of them; false once the sink refused or says
   * the session is gone (M5: asked at every chunk a stream reads, its heartbeats among them, so an idle stream ends too).
   */
  private hand(live: boolean): boolean {
    for (;;) {
      const held = this.deps.sink.held(live);
      if (held === undefined) {
        this.deps.logger.info('cloud.api_session_gone', { cal: this.deps.cal });
        this.close();
        return false;
      }
      if (held >= API_RELAY_HELD) return true;
      const index = this.list.findIndex((each) => each.call.live === live);
      const frame = this.list[index];
      if (frame === undefined) return true;
      this.list.splice(index, 1);
      if (frame.kind === 'api_res') this.listBytes -= frame.bytes;
      if (!this.deps.sink.queue(frame.kind, frame.body, live)) {
        this.deps.logger.warn('cloud.api_sink_refused', { cal: this.deps.cal });
        this.close();
        return false;
      }
      if (frame.kind === 'api_res') frame.call.handed += 1;
      else this.calls.delete(frame.call.id);
    }
  }

  /**
   * R195: the relay's word on the channels: undefined once the session is gone (ApiOut has closed); else whether they
   * are off. What an off cut is taken here: each open call ends with a bare `switch_off` counting its parts that left,
   * and what waits here is dropped. ApiOut stays: a call after the next on is served.
   */
  private look(): boolean | undefined {
    const look = this.deps.sink.look();
    if (look === undefined) {
      this.deps.logger.info('cloud.api_session_gone', { cal: this.deps.cal });
      this.close();
      return undefined;
    }
    if (look.cut !== undefined) this.cut(look.cut);
    return look.off;
  }

  private cut(lost: ReadonlyMap<string, number>): void {
    this.list.splice(0);
    this.listBytes = 0;
    this.timer?.();
    this.timer = undefined;
    [...this.calls.values()].forEach((call) => {
      this.calls.delete(call.id);
      if (!call.over) {
        call.stop?.();
        call.halt?.(SWITCH_OFF_CODE);
      }
      call.over = true;
      call.open = undefined;
      this.deps.sink.switchOff(call.id, call.handed - (lost.get(call.id) ?? 0), call.live);
    });
  }

  /**
   * The next look: in 250 ms while a frame waits, else when the first open part with an event may leave at its pace;
   * none for an idle stream (M4). A part behind its call's waiting frames goes at a 250 ms look, never sooner.
   */
  private arm(): void {
    if (this.timer !== undefined || this.ended) return;
    const now = this.deps.clock.now();
    const due = [...this.calls.values()]
      .filter((call) => (call.open?.length ?? 0) > 0 && !this.list.some((each) => each.call === call))
      .map((call) => call.partAt + API_STREAM_PART_MS - now);
    if (this.list.length > 0) due.push(TICK_MS);
    if (due.length === 0) return;
    this.timer = this.deps.clock.schedule(
      () => {
        this.timer = undefined;
        this.pump();
      },
      Math.max(1, Math.min(...due)),
    );
  }
}
