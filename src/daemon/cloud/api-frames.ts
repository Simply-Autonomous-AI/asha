// An application's own API on the console's session (docs/plans/chat.md, design 5.9 and 5.11; the Part 2 list S1 with the
// review's S-c, S-d, S-e and S-f): four frames, `api_req` and `api_cancel` from the tab and `api_res` and `api_end` from
// the host, read and checked here with their exact keys. The registry's entries are in relay-frames.ts; what answers a
// request is a later task's, which plugs in through {@link ApiSink}.
//
// `api_req` `{k, id, method, target, body?, after?}`: `id` is 1 to 32 letters and digits, `method` one of GET, POST, PATCH
// and DELETE, `target` a path beginning `/v1/`, 1,536 printable ASCII characters at most, `body` an object of at most
// 32,768 serialised bytes and 32 levels, only with POST and PATCH, and `after` a position of 1 to 128 printable ASCII
// characters, only with GET. `api_cancel` `{k, id}`.
//
// `api_res` is a call's answer or its stream, in parts, each at most 16,384 bytes of text: an answer's part `{k, id,
// part, parts, status?, text}` (`parts` 1 to 4, so 65,536 bytes at most) or a stream's `{k, id, part, status?, events}`
// (0 to 64 events `{id?, type, data}`, each at most 17,408 serialised bytes (16,384 of an application's own event and
// 1,024 for what the daemon puts round it), all of them at most 65,536). `status`, a whole
// number from 100 to 599 (200 in a stream), is on part 0 and no other. `api_end` `{k, id, count, failure?}` closes a call;
// `count` is how many `api_res` frames it sent, so a page that took fewer knows what it missed, and `failure` is design
// 5.11's `{code, message, retryable, retryAfterMs?}`.
//
// The frames come from a web page and may be hostile, so a reader decides from bytes and types alone and throws nothing:
// a body nested deeper than 32 levels is refused before anything recursive reads it, a number that is not finite (which
// `JSON.stringify` would write as `null`) and a string that is not well-formed (a lone surrogate) are refused, and a
// prototype's key inside a body is data (an own key, as `JSON.parse` makes it); one beside the frame's own keys is an
// extra key. A body is never merged into another object. The shared vectors, tests/fixtures/cloud/relay-channel-vectors.json
// (`apiLimits`, `apiBoundaries`, `apiValid`, `apiInvalid`), hold the website's reader to the same limits.

import { MAX_VALUE_DEPTH, nestedDeeperThan } from '../../shared/api-document.js';
import { API_ANSWER_MAX_BYTES, API_EVENT_MAX_BYTES, API_RETRY_AFTER_MAX_MS } from '../../shared/protocol.js';
import { byCodeUnit } from '../../shared/order.js';
import type { Role } from './channel-content.js';

/** `api_req`'s largest plaintext, in bytes of its UTF-8 JSON: a body of 32,768 bytes and its target, with room. */
export const API_REQ_BYTES = 40_960;
/** `api_cancel`'s: `{"k":"api_cancel","id":` and 32 characters. */
export const API_CANCEL_BYTES = 128;
/** `api_res`'s: a part of 16,384 bytes of text that escapes to six each, or 64 events of 16,384, with room. */
export const API_RES_BYTES = 122_880;
/**
 * `api_end`'s: a message of 200 bytes of control characters, which JSON writes in 6 bytes each (1,200), a fractional wait
 * and the largest id, code and count make 1,407 bytes. The kind pads in the same 1 KB steps as at 1,024 (2,048 bytes), so
 * no sealed byte changed.
 */
export const API_END_BYTES = 1_536;

/** The most frames of `api_res` or `api_end` a session may have waiting to be published (design 5.9). */
export const API_HOST_QUEUE = 8;

const ID_CHARS = 32;
const TARGET_CHARS = 1_536;
const BODY_BYTES = 32_768;
const AFTER_CHARS = 128;
const PART_TEXT_BYTES = 16_384;
const MOST_PARTS = 4;
const MOST_EVENTS = 64;
const MESSAGE_BYTES = 200;
/**
 * What the daemon puts round an application's own event in its `data` line, `{"type":"event","at":<position>,"event":…}`,
 * with the frame's own `id` and `type` besides: at most 600 bytes, rounded up. The SDK takes an event of 16,384 bytes,
 * and that is what an application may send, so an event of the frame is that much and this more.
 */
const EVENT_WRAPPER_BYTES = 1_024;
/** A frame counter's own bound, the largest whole number a signed 32-bit integer holds: `part` and `count` stay within it. */
const WHOLE_NUMBER_MOST = 2_147_483_647;

/**
 * Every bound of the four frames, the shared vectors' `apiLimits` exactly (the test holds them equal). Characters for a
 * `target`, an `after` and an `id`; UTF-8 bytes for a `text`, an event and a message; bytes of `JSON.stringify` for a
 * `body`, an event and the events together; levels of containers for a body and an event's data.
 */
export const API_LIMITS = {
  id: ID_CHARS,
  target: TARGET_CHARS,
  body: BODY_BYTES,
  after: AFTER_CHARS,
  text: PART_TEXT_BYTES,
  parts: MOST_PARTS,
  events: MOST_EVENTS,
  event: API_EVENT_MAX_BYTES + EVENT_WRAPPER_BYTES,
  eventsTotal: API_ANSWER_MAX_BYTES,
  message: MESSAGE_BYTES,
  retryAfterMs: API_RETRY_AFTER_MAX_MS,
  bodyDepth: MAX_VALUE_DEPTH,
  dataDepth: MAX_VALUE_DEPTH,
  part: WHOLE_NUMBER_MOST,
  count: WHOLE_NUMBER_MOST,
} as const;

const STATUS_LOWEST = 100;
const STATUS_HIGHEST = 599;
/** The status a stream's first part carries: the daemon answers a stream 200 or refuses it before one starts. */
const STATUS_STREAM = 200;

/** The methods a call may have, as the wire writes them. */
export type ApiMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';
const METHODS: readonly string[] = ['GET', 'POST', 'PATCH', 'DELETE'];
/** The methods that carry a body, and the one that carries a position. */
const BODY_METHODS: readonly string[] = ['POST', 'PATCH'];

type Fields = Readonly<Record<string, unknown>>;

/**
 * A call's id: 1 to 32 letters and digits. Matches "r1" and 32 "a"s; rejects "", "r-1" and 33 "a"s.
 * https://regex101.com/?flavor=javascript&regex=%5E%5BA-Za-z0-9%5D%7B1%2C32%7D%24&testString=r1%0Ar-1
 */
const ID_RE = /^[A-Za-z0-9]{1,32}$/;

/**
 * A call's target: `/v1/` and then printable ASCII, 1,536 characters in all. Matches "/v1/apps/notes/api/notes?x=1";
 * rejects "/v10/x" and "/v1".
 * https://regex101.com/?flavor=javascript&regex=%5E%2Fv1%2F%5B%5Cx20-%5Cx7e%5D%7B0%2C1532%7D%24&testString=%2Fv1%2Fapps%2Fnotes%2Fapi%2Fnotes%3Fx%3D1%0A%2Fv10%2Fx%0A%2Fv1
 */
const TARGET_RE = /^\/v1\/[\x20-\x7e]{0,1532}$/;

/**
 * A position, an `after` or an event's `id`: 1 to 128 printable ASCII characters. Matches "p.17" and "a b"; rejects ""
 * and "é".
 * https://regex101.com/?flavor=javascript&regex=%5E%5B%5Cx20-%5Cx7e%5D%7B1%2C128%7D%24&testString=p.17%0A
 */
const POSITION_RE = /^[\x20-\x7e]{1,128}$/;

/**
 * A failure's code and an event's type: a lower-case letter, then lower-case letters, digits and underscores, 40 at
 * most. Matches "busy" and "model_delta"; rejects "Busy" and "a-b".
 * https://regex101.com/?flavor=javascript&regex=%5E%5Ba-z%5D%5Ba-z0-9_%5D%7B0%2C39%7D%24&testString=busy%0Amodel_delta%0ABusy%0Aa-b
 */
const NAME_RE = /^[a-z][a-z0-9_]{0,39}$/;

/** A request, as the host takes it from the tab: `k` is the kind and is not kept. */
export interface ApiRequest {
  readonly id: string;
  readonly method: ApiMethod;
  readonly target: string;
  /** An object, only with POST and PATCH. A body is data: never merged into another object. */
  readonly body?: Readonly<Record<string, unknown>>;
  /** The position a GET resumes from, only with GET. */
  readonly after?: string;
}

/** A stream's event, the one form of it (the Part 2 review's S-c). */
export interface ApiEvent {
  /** Only where the daemon's line had one. */
  readonly id?: string;
  readonly type: string;
  /** The parsed JSON of the daemon's `data` line. */
  readonly data: unknown;
}

/** A call's failure, design 5.11's. */
export interface ApiFailure {
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
}

/** What a later task builds an `api_res` frame's body from: an answer's part (`parts`, `text`) or a stream's (`events`). */
export type ApiResInput =
  | {
      readonly id: string;
      readonly part: number;
      readonly parts: number;
      readonly status?: number;
      readonly text: string;
    }
  | { readonly id: string; readonly part: number; readonly status?: number; readonly events: readonly ApiEvent[] };

/** What a later task builds an `api_end` frame's body from. */
export interface ApiEndInput {
  readonly id: string;
  /** The `api_res` frames the call sent. */
  readonly count: number;
  readonly failure?: ApiFailure;
}

/**
 * Why a session closed, as the sink is told it (the Part 2 list O15): five, so that a session ended from outside
 * (`revoked`, `sharing-off`) is told apart from a tab that went (`bye`, `silence`) or whose token ended (`expired`).
 * `revoked` does not say that anyone's access is gone (an `end` of every session of the owner's, or of a recovered
 * sign-in, ends sessions and leaves the share): whose access ended is for the grants to say. The sessions' own, wider
 * `CloseReason` maps onto these in relay-sessions.ts (`apiCloseReason`).
 */
export type CloseReason = 'bye' | 'silence' | 'revoked' | 'sharing-off' | 'expired';

/** The session a request came from, as the sink is told it. */
export interface ApiSession {
  readonly sid: string;
  readonly role: Role;
  readonly cal: string;
}

/**
 * Where the sessions hand a console session's API frames, once they are read, their role checked, and their turn in the
 * session's hold has come (the Part 2 list S1). A later task answers them; until one does, a host with no sink counts
 * each frame `no-api` and drops it.
 */
export interface ApiSink {
  /**
   * A request of its exact form, from an open session. The sink answers it with `api_res` frames and an `api_end`. It must
   * not throw: a throw ends the session as failed, as any frame's does (`cloud.frame_failed`).
   */
  request(session: ApiSession, frame: ApiRequest): void;
  /**
   * The page cancelled a call. A request whose cancel came before it was never handed on, and one that was still waiting
   * for its turn when its cancel came was taken out of the hold: so a cancel may name a call the sink never saw, and is a
   * no-op then. It must not throw either.
   */
  cancel(sid: string, id: string): void;
  /**
   * The session closed, whatever closed it: its calls end with it. Not told of a session that never opened. The reason
   * is one of five, a session ended from outside told apart from a tab that went (O15); never read from it whose access
   * ended. It must not throw; one that does is logged `cloud.close_hook_failed` and the close goes on.
   */
  closed(sid: string, reason: CloseReason): void;
}

function isRecord(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether `value` has these keys and no others (an own key of any name counts, `__proto__` too). */
function keysAre(value: Fields, keys: readonly string[]): boolean {
  return Object.keys(value).sort(byCodeUnit).join(',') === [...keys].sort(byCodeUnit).join(',');
}

const isWhole = (value: unknown, most: number): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= most;

const bytesOf = (text: string): number => Buffer.byteLength(text, 'utf8');

/** Whether `value` is a string that matches `pattern`. */
const matches = (value: unknown, pattern: RegExp): value is string => typeof value === 'string' && pattern.test(value);

/** Whether `value` is a well-formed string of at most `most` bytes of UTF-8. */
const textOk = (value: unknown, most: number): value is string =>
  typeof value === 'string' && value.isWellFormed() && bytesOf(value) <= most;

/**
 * Whether `value` is the JSON data `JSON.parse` makes: null, a boolean, a finite number, a well-formed string, an array
 * of such or an object of such with a plain prototype, its keys well-formed. Recursive, so only for a value
 * {@link nestedDeeperThan} found no deeper than {@link MAX_VALUE_DEPTH}.
 */
function jsonDataOk(value: unknown): boolean {
  if (value === null || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string') return value.isWellFormed();
  if (Array.isArray(value)) {
    // Read by index, so a hole is `undefined` and refused.
    return Array.from({ length: value.length }, (_, at) => value[at] as unknown).every(jsonDataOk);
  }
  if (typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  if (prototype !== Object.prototype && prototype !== null) return false;
  return Object.entries(value).every(([key, each]) => key.isWellFormed() && jsonDataOk(each));
}

/** Whether `value` is JSON data of at most `depth` levels of containers and no more bytes than `most` once serialised. */
function jsonWithin(value: unknown, depth: number, most: number): boolean {
  return (
    !nestedDeeperThan(value, depth) &&
    jsonDataOk(value) &&
    // Only a value `jsonDataOk` took is serialised, so this cannot throw and cannot overflow the stack: it is at most 32 deep.
    bytesOf(JSON.stringify(value)) <= most
  );
}

/** A body: an object (never an array or null) of JSON data within the body's bounds. */
function bodyOk(value: unknown): value is Readonly<Record<string, unknown>> {
  return isRecord(value) && jsonWithin(value, API_LIMITS.bodyDepth, API_LIMITS.body);
}

const REQUEST_KEYS: ReadonlySet<string> = new Set(['k', 'id', 'method', 'target', 'body', 'after']);

/**
 * An `api_req` of its exact form, `k` included (S1); undefined for any other key, a missing one, or a field outside its
 * bound. The target is checked as text and not read: a later task matches its route on the parsed path and refuses
 * dot-segments, encoded or not.
 */
export function readApiRequest(value: Fields): ApiRequest | undefined {
  const { k, id, method, target } = value;
  if (k !== 'api_req' || !Object.keys(value).every((key) => REQUEST_KEYS.has(key))) return undefined;
  if (!matches(id, ID_RE) || !matches(target, TARGET_RE)) return undefined;
  if (typeof method !== 'string' || !METHODS.includes(method)) return undefined;
  const hasBody = Object.hasOwn(value, 'body');
  const hasAfter = Object.hasOwn(value, 'after');
  if (hasBody && !(BODY_METHODS.includes(method) && bodyOk(value['body']))) return undefined;
  if (hasAfter && !(method === 'GET' && matches(value['after'], POSITION_RE))) return undefined;
  return {
    id,
    method: method as ApiMethod,
    target,
    ...(hasBody ? { body: value['body'] as Readonly<Record<string, unknown>> } : {}),
    ...(hasAfter ? { after: value['after'] as string } : {}),
  };
}

/** An `api_cancel` of its exact form, `k` included: the call's id, or undefined. */
export function readApiCancel(value: Fields): { readonly id: string } | undefined {
  const { k, id } = value;
  return k === 'api_cancel' && keysAre(value, ['k', 'id']) && matches(id, ID_RE) ? { id } : undefined;
}

/** A name as a sentence quotes it: its first 48 characters in JSON's escapes, so no control character or lone surrogate. */
const NAME_SHOWN = 48;
const quoted = (name: string): string =>
  JSON.stringify(name.length > NAME_SHOWN ? `${name.slice(0, NAME_SHOWN)}...` : name);

/**
 * Why `value` is not a stream's event, in words, or undefined when it is one: `{id?, type, data}` and nothing else, its
 * type a name, its data JSON of at most 32 levels, the whole at most 17,408 serialised bytes. The words name the type
 * where the type is the fault, so the call that carried it can end and say which. Throws nothing, whatever it is given.
 */
export function apiEventProblem(value: unknown): string | undefined {
  if (!isRecord(value)) return 'an event is not an object of the form {id?, type, data}';
  const keys = Object.hasOwn(value, 'id') ? ['id', 'type', 'data'] : ['type', 'data'];
  if (!keysAre(value, keys)) return 'an event holds other keys than {id?, type, data}';
  if (Object.hasOwn(value, 'id') && !matches(value['id'], POSITION_RE))
    return 'an event id is not 1 to 128 printable ASCII characters';
  const { type } = value;
  if (!matches(type, NAME_RE)) {
    return typeof type === 'string'
      ? `the event type ${quoted(type)} is not a lower-case letter and up to 39 lower-case letters, digits and underscores`
      : 'the event type is not a string';
  }
  const named = `an event of type ${quoted(type)}`;
  // Only a value of at most 33 levels is read by anything recursive, and only data JSON can hold is serialised.
  if (nestedDeeperThan(value, API_LIMITS.dataDepth + 1))
    return `${named} is nested deeper than ${String(API_LIMITS.dataDepth)} levels`;
  if (!jsonDataOk(value))
    return `${named} holds what JSON cannot (a number that is not finite, a string that is not well-formed, or no data)`;
  return bytesOf(JSON.stringify(value)) > API_LIMITS.event
    ? `${named} is over ${String(API_LIMITS.event)} serialised bytes`
    : undefined;
}

const eventOk = (value: unknown): boolean => apiEventProblem(value) === undefined;

/** A status: a whole number from 100 to 599. */
const statusOk = (value: unknown): boolean =>
  typeof value === 'number' && Number.isInteger(value) && value >= STATUS_LOWEST && value <= STATUS_HIGHEST;

/** An answer's part: `parts` and `text`, the part below `parts`, its status on part 0 alone. */
function answerPartOk(body: Fields, part: number): boolean {
  const { parts, text } = body;
  return (
    keysAre(body, part === 0 ? ['k', 'id', 'part', 'parts', 'status', 'text'] : ['k', 'id', 'part', 'parts', 'text']) &&
    typeof parts === 'number' &&
    Number.isInteger(parts) &&
    parts >= 1 &&
    parts <= API_LIMITS.parts &&
    part < parts &&
    (part !== 0 || statusOk(body['status'])) &&
    textOk(text, API_LIMITS.text)
  );
}

/** A stream's part: its events, its status on part 0 alone, and 200 there. */
function streamPartOk(body: Fields, part: number): boolean {
  const { events } = body;
  return (
    keysAre(body, part === 0 ? ['k', 'id', 'part', 'status', 'events'] : ['k', 'id', 'part', 'events']) &&
    (part !== 0 || body['status'] === STATUS_STREAM) &&
    Array.isArray(events) &&
    events.length <= API_LIMITS.events &&
    events.every(eventOk) &&
    // Only events `eventOk` took are serialised: each is at most 17,408 bytes and 33 deep.
    bytesOf(JSON.stringify(events)) <= API_LIMITS.eventsTotal
  );
}

/**
 * Whether an `api_res` frame's body, `k` included, is of its form: an answer's part or a stream's, exactly one of `text`
 * and `events`. The writer holds every frame to it, and the shared vectors test it as the website's reader does.
 */
export function apiResOk(body: Fields): boolean {
  const { id, part } = body;
  if (body['k'] !== 'api_res' || !matches(id, ID_RE) || !isWhole(part, API_LIMITS.part)) return false;
  const hasText = Object.hasOwn(body, 'text');
  const hasEvents = Object.hasOwn(body, 'events');
  if (hasText === hasEvents) return false;
  return hasText ? answerPartOk(body, part) : streamPartOk(body, part);
}

/** A failure: `{code, message, retryable, retryAfterMs?}` of design 5.11, its message at most 200 bytes. */
function failureOk(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const withWait = Object.hasOwn(value, 'retryAfterMs');
  if (!keysAre(value, withWait ? ['code', 'message', 'retryable', 'retryAfterMs'] : ['code', 'message', 'retryable']))
    return false;
  const wait = value['retryAfterMs'];
  return (
    matches(value['code'], NAME_RE) &&
    textOk(value['message'], API_LIMITS.message) &&
    typeof value['retryable'] === 'boolean' &&
    (!withWait || (typeof wait === 'number' && Number.isFinite(wait) && wait >= 0 && wait <= API_LIMITS.retryAfterMs))
  );
}

/** Whether an `api_end` frame's body, `k` included, is of its form: `{k, id, count, failure?}`. */
export function apiEndOk(body: Fields): boolean {
  const withFailure = Object.hasOwn(body, 'failure');
  return (
    body['k'] === 'api_end' &&
    keysAre(body, withFailure ? ['k', 'id', 'count', 'failure'] : ['k', 'id', 'count']) &&
    matches(body['id'], ID_RE) &&
    isWhole(body['count'], API_LIMITS.count) &&
    (!withFailure || failureOk(body['failure']))
  );
}

/** A body of what a builder was given, with each field it left `undefined` left out, as a frame is written. */
function withoutUndefined(fields: object): Record<string, unknown> {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}

/** The first fault of an event in a body's `events`, in words, or undefined. */
function firstEventProblem(body: Fields): string | undefined {
  const { events } = body;
  return Array.isArray(events) ? events.map(apiEventProblem).find((problem) => problem !== undefined) : undefined;
}

/**
 * An `api_res` frame's fields, without `k`; a defect (a body not of its form) throws, never a frame sent. An event that is
 * the fault is named in the error, its type where the type is.
 */
export function apiResBody(input: ApiResInput): Fields {
  const body = withoutUndefined(input);
  if (!apiResOk({ k: 'api_res', ...body })) {
    const problem = firstEventProblem(body);
    throw new Error(
      problem === undefined ? 'an api_res body is not of its form' : `an api_res body is not of its form: ${problem}`,
    );
  }
  return body;
}

/** An `api_end` frame's fields, without `k`; a defect throws. */
export function apiEndBody(input: ApiEndInput): Fields {
  const body = withoutUndefined(input);
  if (!apiEndOk({ k: 'api_end', ...body })) throw new Error('an api_end body is not of its form');
  return body;
}
