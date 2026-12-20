// The HTTPS client for the SimplyAutonomous.AI cloud's host routes (Cloud Connect 1, docs/plans/archive/cloud-connect-binding.md;
// the web plan's "API contract"): `bind/start`, `bind/poll`, `checkin` and `unbind`, the four places the harness reaches
// the company's cloud, each bounded at 30 s (the web plan's R20) and none following a redirect. Every answer is data
// (PRINCIPLES §11): the contract's success, its named refusal, the clock skew, an answer outside the contract, or no
// answer at all. Callers depend on `CloudClient`; tests give a fake (PRINCIPLES §10).

import type { Schedule } from '../refusal-log/index.js';
import type { HostHardware } from './host-facts.js';
import { MS_PER_SECOND, accountName, hostToken, isoTime, objectOf, shown } from './fields.js';
import { signRequest } from './signature.js';
import type { KeyObject } from 'node:crypto';

/** The cloud a binding is made with unless `cloud=` names another (the web plan's R17): the Prod API. */
export const DEFAULT_CLOUD = 'https://api.simplyautonomous.ai';

/**
 * Each cloud's web origin, where its verification page is (the web plan's "API contract": `api-beta` is Beta's API and
 * `test.simplyautonomous.ai` its site, the apex Prod's). A verification address elsewhere is never opened.
 */
const WEB_ORIGINS: Readonly<Record<string, string>> = {
  'https://api.simplyautonomous.ai': 'https://simplyautonomous.ai',
  'https://api-beta.simplyautonomous.ai': 'https://test.simplyautonomous.ai',
};

/** The bound on each request, its body read included (R20). */
export const CLOUD_REQUEST_MS = 30_000;

/** The largest answer read, 64 KiB of decoded bytes: every answer of the contract is well under it. */
const MAX_ANSWER_BYTES = 65_536;

const MS_PER_MINUTE = 60_000;
/** The farthest a `clock_skew` answer's time may be from this machine's and still be learnt: about a day. */
const MAX_SKEW_MS = 86_400_000;

/** The statuses the contract reads. */
const HTTP = {
  ok: 200,
  noContent: 204,
  firstRedirect: 300,
  badRequest: 400,
  conflict: 409,
  tooMany: 429,
  serverError: 500,
} as const;

const START_PATH = '/hosts/bind/start';
const POLL_PATH = '/hosts/bind/poll';
const CHECKIN_PATH = '/hosts/checkin';
const UNBIND_PATH = '/hosts/unbind';

/**
 * Whether `http://127.0.0.1` is a cloud address (R17: "except `http://127.0.0.1` in tests"). False in every run of the
 * harness: no word, variable or file sets it; only a test does, through {@link allowLoopbackCloud}.
 */
let loopbackAllowed = false;

/** The tests' switch for a fake cloud on 127.0.0.1 (R17); never called outside `tests/`. */
export function allowLoopbackCloud(allowed: boolean): void {
  loopbackAllowed = allowed;
}

/** A parsed address's origin when it is one the cloud may be at: https, or the tests' loopback; else undefined. */
function permittedOrigin(url: URL): string | undefined {
  if (url.username !== '' || url.password !== '') return undefined;
  if (url.protocol === 'https:') return url.origin;
  return loopbackAllowed && url.protocol === 'http:' && url.hostname === '127.0.0.1' ? url.origin : undefined;
}

/**
 * The cloud address `cloud=` may name (R17, "Encryption"): an `https` origin, or `http://127.0.0.1` with a port in
 * tests; no user, path, query or fragment. The origin, or why it is refused.
 */
export function cloudAddress(text: string): { readonly origin: string } | { readonly problem: string } {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { problem: `${JSON.stringify(text)} is not an address` };
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '' || url.pathname !== '/')
    return { problem: `${JSON.stringify(text)} has more than a scheme, host and port` };
  const origin = permittedOrigin(url);
  return origin === undefined
    ? { problem: `${JSON.stringify(text)} is not https: the cloud is reached over HTTPS only` }
    : { origin };
}

/**
 * The web origin of a cloud: the table's, else the cloud's own origin. A cloud's verification page must be at it, and it
 * is the one origin a page of the website reaches this server's direct path from (docs/plans/chat.md 5.8a, S-m; R183).
 */
export function webOrigin(cloud: string): string {
  return WEB_ORIGINS[cloud] ?? cloud;
}

/** `bind/start`'s request (the contract's first row). */
export interface BindStartRequest {
  /** base64url of the 32-byte Ed25519 public key. */
  readonly publicKey: string;
  readonly name: string;
  readonly platform: string;
  readonly version: string;
  /** Cloud Connect 6's R26: `connector` for `asha --connector pair`; absent, a host (the default). */
  readonly kind?: 'connector';
}

/** `bind/start`'s answer. */
export interface BindStarted {
  readonly deviceCode: string;
  /** `XXXX-XXXX`. */
  readonly userCode: string;
  /** The page the person confirms the code on: always https (or the tests' 127.0.0.1). */
  readonly verificationUri: string;
  readonly expiresIn: number;
  readonly interval: number;
  /** The stage's relay is enabled (Cloud Connect 2's R27): present only when the answer says `true`. */
  readonly relay?: true;
  /** Cloud Connect 3's channels agreement is shown: present only when the answer says `true`. */
  readonly channels?: true;
  /** Cloud Connect 4's files agreement is shown (its R2): present only when the answer says `true`. */
  readonly artifacts?: true;
}

/** `bind/poll`'s answers. */
export type PollAnswer =
  | { readonly status: 'pending' }
  | { readonly status: 'slow_down'; readonly interval: number }
  | { readonly status: 'expired'; readonly reason: 'code' | 'approval' }
  | { readonly status: 'refused'; readonly reason: 'limit' | 'not_available' }
  | {
      readonly status: 'bound';
      readonly hostId: string;
      readonly token: string;
      readonly expiresAt: string;
      readonly userName: string;
    };

/**
 * What a check-in sends: exactly these six fields (R22), Cloud Connect 5's `sharing` where a relay runs (its R27), and
 * the machine's description for a binding made after the hardware notice (docs/plans/archive/host-facts.md R5).
 */
export interface CheckinReport {
  readonly version: string;
  readonly build: string;
  readonly uptime: number;
  readonly platform: string;
  /** `idle` without a relay (Cloud Connect 1); the relay's `listening` or `off` (Cloud Connect 2's R22). */
  readonly state: 'idle' | 'listening' | 'off';
  readonly usedInLast24h: boolean;
  readonly sharing?: boolean;
  readonly hardware?: HostHardware;
}

/** `checkin`'s answer: the next interval in seconds and, when renewed, the new token. */
export interface CheckinAnswer {
  readonly interval: number;
  readonly renewal?: { readonly token: string; readonly expiresAt: string };
}

/** Every way a request can fail, as data. */
export type CloudFailure =
  /** The contract's named refusal: `{"error": code}` at a 4xx. */
  | { readonly kind: 'refused'; readonly status: number; readonly code: string }
  /** 409 `clock_skew`: the cloud's own time, in ms. */
  | { readonly kind: 'clock_skew'; readonly serverTime: number }
  /** No answer: the network, a refused connection, or the 30 s bound. */
  | { readonly kind: 'unreachable'; readonly detail: string }
  /** Answered, but not now: 429 or 5xx. */
  | { readonly kind: 'unavailable'; readonly status: number }
  /**
   * Answered outside the contract: a status or a body it does not name. `clockMinutes` is set for a `clock_skew` answer
   * whose time is more than a day from this machine's (R52): not learnt, but how far off the clock is is still said.
   */
  | {
      readonly kind: 'unexpected';
      readonly status: number;
      readonly detail: string;
      readonly clockMinutes?: number;
    };

export type CloudAnswer<T> = { readonly kind: 'ok'; readonly value: T } | CloudFailure;

/** Signs a request: the two headers `poll`, `checkin` and `unbind` carry. */
export interface RequestSigner {
  headers(method: string, path: string, body: string): Readonly<Record<string, string>>;
}

/** The cloud's four host routes, as the harness calls them. */
export interface CloudClient {
  bindStart(cloud: string, request: BindStartRequest): Promise<CloudAnswer<BindStarted>>;
  bindPoll(cloud: string, signer: RequestSigner, deviceCode: string): Promise<CloudAnswer<PollAnswer>>;
  checkin(
    cloud: string,
    signer: RequestSigner,
    token: string,
    report: CheckinReport,
    signal?: AbortSignal,
  ): Promise<CloudAnswer<CheckinAnswer>>;
  unbind(cloud: string, signer: RequestSigner, token: string): Promise<CloudAnswer<null>>;
}

/** The signer of a host's key: its timestamp is the clock plus the offset a `clock_skew` answer taught (R52). */
export class HostSigner implements RequestSigner {
  /** What to add to this machine's clock to read the cloud's, in ms: 0 until a `clock_skew` answer. */
  offsetMs = 0;

  constructor(
    private readonly key: KeyObject,
    private readonly now: () => number,
  ) {}

  /** Learns the cloud's clock from a `clock_skew` answer. */
  correct(serverTime: number): void {
    this.offsetMs = serverTime - this.now();
  }

  headers(method: string, path: string, body: string): Readonly<Record<string, string>> {
    const timestamp = String(Math.floor((this.now() + this.offsetMs) / MS_PER_SECOND));
    return {
      'x-sa-timestamp': timestamp,
      'x-sa-signature': signRequest(this.key, { method, path, rawQuery: '', body, timestamp }),
    };
  }
}

/** How many whole minutes the clock is off, from the offset a skew answer gives: at least 1, as a person reads it. */
export function skewMinutes(offsetMs: number): number {
  return Math.max(1, Math.round(Math.abs(offsetMs) / MS_PER_MINUTE));
}

/** R52's words for a clock `minutes` off, without their final full stop: each caller ends the sentence its own way. */
export function clockOffWords(minutes: number): string {
  return `This machine's clock is ${String(minutes)} minutes off. Set the clock and it will connect`;
}

/** The request was abandoned at its 30 s bound (R20). */
class CloudTimeout extends Error {
  constructor() {
    super(`no answer within ${String(CLOUD_REQUEST_MS / MS_PER_SECOND)} s`);
    this.name = 'CloudTimeout';
  }
}

export interface HttpsCloudClientProps {
  readonly fetch: typeof fetch;
  /** The 30 s bound's timer: `timerSchedule` in production, never keeping the process alive. */
  readonly schedule: Schedule;
  /** The wall clock, ms: a `clock_skew` time far from it is outside the contract. */
  readonly now: () => number;
}

type Json = Readonly<Record<string, unknown>>;

/** A positive whole number, or undefined. */
function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}

/** A non-empty string, or undefined. */
function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/**
 * The user code's form: two groups of four of the cloud's 20 consonants. Matches `"BCDF-GHJK"`; rejects `"bcdf-ghjk"`
 * and `"BCDFGHJK"`.
 * https://regex101.com/?regex=%5E%5BBCDFGHJKLMNPQRSTVWXZ%5D%7B4%7D-%5BBCDFGHJKLMNPQRSTVWXZ%5D%7B4%7D%24&testString=BCDF-GHJK
 */
const USER_CODE = /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/;

/**
 * A refusal's error code as the contract names them: lowercase words joined by underscores, at most 40. Matches
 * `"clock_skew"`; rejects `"Unbound"` and `"x\u001b[2J"`.
 * https://regex101.com/?regex=%5E%5Ba-z_%5D%7B1%2C40%7D%24&testString=clock_skew
 */
const ERROR_CODE = /^[a-z_]{1,40}$/;

/** The longest device code accepted: the contract's is 43 characters. */
const MAX_DEVICE_CODE = 256;
/** The longest verification address accepted: the contract's is about 50 characters. */
const MAX_PAGE = 2_048;

/** `bind/start`'s answer parser for a cloud: its verification page must be at that cloud's web origin. */
function parseStarted(cloud: string): (body: Json) => BindStarted | undefined {
  return (body) => {
    const deviceCode = shown(body['deviceCode'], MAX_DEVICE_CODE);
    const userCode = text(body['userCode']);
    const expiresIn = count(body['expiresIn']);
    const interval = count(body['interval']);
    const verificationUri = verificationPage(cloud, body['verificationUri']);
    if (
      deviceCode === undefined ||
      userCode === undefined ||
      !USER_CODE.test(userCode) ||
      verificationUri === undefined ||
      expiresIn === undefined ||
      interval === undefined
    )
      return undefined;
    return {
      deviceCode,
      userCode,
      verificationUri,
      expiresIn,
      interval,
      ...(body['relay'] === true ? { relay: true as const } : {}),
      ...(body['channels'] === true ? { channels: true as const } : {}),
      ...(body['artifacts'] === true ? { artifacts: true as const } : {}),
    };
  };
}

/**
 * The verification address, as a string, when it is at the cloud's web origin (the table's, or the cloud's own): it is
 * opened in a browser and printed, so nothing else the answer says is accepted. Else undefined.
 */
function verificationPage(cloud: string, value: unknown): string | undefined {
  const address = shown(value, MAX_PAGE);
  if (address === undefined) return undefined;
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return undefined;
  }
  return permittedOrigin(url) === webOrigin(cloud) ? url.href : undefined;
}

/** Each poll status's parser: the reason or fields its answer must carry. */
const POLL_ANSWERS: Readonly<Record<string, (body: Json) => PollAnswer | undefined>> = {
  pending: () => ({ status: 'pending' }),
  slow_down: (body) => {
    const interval = count(body['interval']);
    return interval === undefined ? undefined : { status: 'slow_down', interval };
  },
  expired: (body) => {
    const reason = body['reason'];
    return reason === 'code' || reason === 'approval' ? { status: 'expired', reason } : undefined;
  },
  refused: (body) => {
    const reason = body['reason'];
    return reason === 'limit' || reason === 'not_available' ? { status: 'refused', reason } : undefined;
  },
  bound: (body) => {
    const hostId = shown(body['hostId']);
    const token = hostToken(body['token']);
    const expiresAt = isoTime(body['expiresAt']);
    const userName = accountName(body['userName']);
    return hostId === undefined || token === undefined || expiresAt === undefined || userName === undefined
      ? undefined
      : { status: 'bound', hostId, token, expiresAt, userName };
  },
};

/** What `bind/poll` gives a connector once approved (Cloud Connect 6's R29). */
interface ConnectorPaired {
  readonly status: 'bound';
  readonly connectorToken: string;
  readonly connectorId: string;
  readonly hostId: string;
  readonly hostName: string;
  /** The server's Ed25519 identity key, base64url of 32 bytes. */
  readonly hostPublicKey: string;
  readonly expiresAt: string;
}

/** `bind/poll`'s answers to a connector: a host's, but for what `bound` carries. */
export type ConnectorPollAnswer = Exclude<PollAnswer, { readonly status: 'bound' }> | ConnectorPaired;

/**
 * 32 lower-case hex characters, a connector id. Matches `"0123456789abcdef0123456789abcdef"`; rejects upper case.
 * https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B32%7D%24&testString=0123456789abcdef0123456789abcdef
 */
const CONNECTOR_ID = /^[0-9a-f]{32}$/;
/**
 * base64url of 32 bytes, unpadded: an Ed25519 public key. Matches 43 `"A"`s; rejects 42 and `"="`.
 * https://regex101.com/?regex=%5E%5BA-Za-z0-9_-%5D%7B43%7D%24&testString=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
 */
const ED25519_PUBLIC = /^[A-Za-z0-9_-]{43}$/;

function parseConnectorPoll(body: Json): ConnectorPollAnswer | undefined {
  if (body['status'] !== 'bound') {
    const answer = parsePoll(body);
    return answer?.status === 'bound' ? undefined : answer;
  }
  const connectorToken = hostToken(body['connectorToken']);
  const connectorId = body['connectorId'];
  const hostId = shown(body['hostId']);
  const hostName = shown(body['hostName']);
  const hostPublicKey = body['hostPublicKey'];
  const expiresAt = isoTime(body['expiresAt']);
  if (
    connectorToken === undefined ||
    typeof connectorId !== 'string' ||
    !CONNECTOR_ID.test(connectorId) ||
    hostId === undefined ||
    hostName === undefined ||
    typeof hostPublicKey !== 'string' ||
    !ED25519_PUBLIC.test(hostPublicKey) ||
    expiresAt === undefined
  )
    return undefined;
  return { status: 'bound', connectorToken, connectorId, hostId, hostName, hostPublicKey, expiresAt };
}

function parsePoll(body: Json): PollAnswer | undefined {
  const status = body['status'];
  const parse = typeof status === 'string' && Object.hasOwn(POLL_ANSWERS, status) ? POLL_ANSWERS[status] : undefined;
  return parse?.(body);
}

/** The interval while the host was used or its owner looked in the last 24 hours (R38), in seconds. */
export const ACTIVE_INTERVAL_S = 3_600;
/** The interval otherwise (R38), and after 24 hours without an answered check-in (R20), in seconds. */
export const IDLE_INTERVAL_S = 14_400;
/** The two intervals the cloud gives. */
const INTERVALS: readonly number[] = [ACTIVE_INTERVAL_S, IDLE_INTERVAL_S];

function parseCheckin(body: Json): CheckinAnswer | undefined {
  const interval = count(body['interval']);
  if (interval === undefined || !INTERVALS.includes(interval)) return undefined;
  const token = body['token'];
  const expiresAt = body['expiresAt'];
  if (token === undefined && expiresAt === undefined) return { interval };
  const renewed = hostToken(token);
  const until = isoTime(expiresAt);
  return renewed === undefined || until === undefined
    ? undefined
    : { interval, renewal: { token: renewed, expiresAt: until } };
}

/** How one route's answer is read: its body's parser, or a route answered by 204 with no body. */
type Reading<T> = { readonly parse: (body: Json) => T | undefined } | { readonly empty: T };

/** An answer's status and body as the contract reads them; `now` judges a `clock_skew` time. */
function decode<T>(status: number, body: string, reading: Reading<T>, now: number): CloudAnswer<T> {
  if (status === HTTP.tooMany || status >= HTTP.serverError) return { kind: 'unavailable', status };
  const json = objectOf(body);
  if (status >= HTTP.ok && status < HTTP.firstRedirect) return decodeOk(status, json, reading);
  return decodeRefusal(status, json, now);
}

/** A 2xx answer: 204 for a route with no body, else a body the route's parser accepts. */
function decodeOk<T>(status: number, json: Json | undefined, reading: Reading<T>): CloudAnswer<T> {
  if ('empty' in reading)
    return status === HTTP.noContent ? { kind: 'ok', value: reading.empty } : unexpected(status, 'not 204');
  const value = json === undefined ? undefined : reading.parse(json);
  return value === undefined ? unexpected(status, 'a body outside the contract') : { kind: 'ok', value };
}

/**
 * Any other answer: a 4xx with an error code of the contract's form is a refusal (409 `clock_skew` with the cloud's
 * time, within a day of this machine's); else unexpected, the code never quoted. A `clock_skew` time more than a day
 * off is not learnt (its offset would overflow the timestamp) but, being the cloud's own word that the clock is wrong,
 * says by how many minutes (R52).
 */
function decodeRefusal(status: number, json: Json | undefined, now: number): CloudFailure {
  const raw = json?.['error'];
  if (status < HTTP.badRequest || status >= HTTP.serverError || raw === undefined)
    return unexpected(status, raw === undefined ? 'no error code' : 'an error code outside the contract');
  const code = typeof raw === 'string' && ERROR_CODE.test(raw) ? raw : undefined;
  if (code === undefined) return unexpected(status, 'an error code outside the contract');
  if (status !== HTTP.conflict || code !== 'clock_skew') return { kind: 'refused', status, code };
  const serverTime = isoTime(json?.['serverTime']);
  if (serverTime === undefined) return unexpected(status, 'clock_skew without serverTime');
  const ms = Date.parse(serverTime);
  if (Math.abs(ms - now) <= MAX_SKEW_MS) return { kind: 'clock_skew', serverTime: ms };
  const clockMinutes = skewMinutes(ms - now);
  return { kind: 'unexpected', status, detail: clockOffWords(clockMinutes), clockMinutes };
}

function unexpected(status: number, detail: string): CloudFailure {
  return { kind: 'unexpected', status, detail };
}

/** A request's error as no answer: its message only, never a header or body. */
function unreachable(error: unknown): CloudFailure {
  const cause = error instanceof Error && error.cause instanceof Error ? `: ${error.cause.message}` : '';
  return { kind: 'unreachable', detail: error instanceof Error ? `${error.message}${cause}` : String(error) };
}

/** What `fetch` would refuse to send: said without the value, which may be the token (`Headers` quotes it). */
const HEADER_REFUSED = 'a request header holds a character no header may: the token or key is not of the contract';

/** An answer over the bound, said by its route as outside the contract. */
const TOO_BIG = Symbol('too big');

/**
 * An answer's body, read as a stream and counted in decoded bytes (a compressed body is counted after `fetch` has
 * decoded it): TOO_BIG at once when its `content-length` says it is over 64 KiB, or as soon as the bytes read pass it,
 * the rest left unread.
 */
async function readBody(response: Response): Promise<string | typeof TOO_BIG> {
  const declared = Number(response.headers.get('content-length') ?? '0');
  if (declared > MAX_ANSWER_BYTES) {
    await response.body?.cancel();
    return TOO_BIG;
  }
  if (response.body === null) return '';
  const reader: ReadableStreamDefaultReader<Uint8Array> = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const read = await reader.read();
    if (read.done) break;
    total += read.value.byteLength;
    if (total > MAX_ANSWER_BYTES) {
      await reader.cancel();
      return TOO_BIG;
    }
    chunks.push(read.value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** The production client: `fetch` to the cloud's address, each request bounded at 30 s. */
export class HttpsCloudClient implements CloudClient {
  constructor(private readonly props: HttpsCloudClientProps) {}

  async bindStart(cloud: string, request: BindStartRequest): Promise<CloudAnswer<BindStarted>> {
    const body = JSON.stringify(request);
    const ready = this.prepare(body, { 'content-type': 'application/json' });
    if ('kind' in ready) return ready;
    return this.answer(this.props.fetch(`${cloud}${START_PATH}`, ready.init), ready, { parse: parseStarted(cloud) });
  }

  async bindPoll(cloud: string, signer: RequestSigner, deviceCode: string): Promise<CloudAnswer<PollAnswer>> {
    const body = JSON.stringify({ deviceCode });
    const ready = this.prepare(body, {
      'content-type': 'application/json',
      ...signer.headers('POST', POLL_PATH, body),
    });
    if ('kind' in ready) return ready;
    return this.answer(this.props.fetch(`${cloud}${POLL_PATH}`, ready.init), ready, { parse: parsePoll });
  }

  /** `bind/poll` for a connector's code (Cloud Connect 6's R26, R29): the host's answers, but for `bound`'s fields. */
  async bindPollConnector(
    cloud: string,
    signer: RequestSigner,
    deviceCode: string,
  ): Promise<CloudAnswer<ConnectorPollAnswer>> {
    const body = JSON.stringify({ deviceCode });
    const ready = this.prepare(body, {
      'content-type': 'application/json',
      ...signer.headers('POST', POLL_PATH, body),
    });
    if ('kind' in ready) return ready;
    return this.answer(this.props.fetch(`${cloud}${POLL_PATH}`, ready.init), ready, { parse: parseConnectorPoll });
  }

  async checkin(
    cloud: string,
    signer: RequestSigner,
    token: string,
    report: CheckinReport,
    signal?: AbortSignal,
  ): Promise<CloudAnswer<CheckinAnswer>> {
    const body = JSON.stringify(report);
    const headers = {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
      ...signer.headers('POST', CHECKIN_PATH, body),
    };
    const ready = this.prepare(body, headers, signal);
    if ('kind' in ready) return ready;
    return this.answer(this.props.fetch(`${cloud}${CHECKIN_PATH}`, ready.init), ready, { parse: parseCheckin });
  }

  async unbind(cloud: string, signer: RequestSigner, token: string): Promise<CloudAnswer<null>> {
    const ready = this.prepare(undefined, {
      authorization: `Bearer ${token}`,
      ...signer.headers('POST', UNBIND_PATH, ''),
    });
    if ('kind' in ready) return ready;
    return this.answer(this.props.fetch(`${cloud}${UNBIND_PATH}`, ready.init), ready, { empty: null });
  }

  /**
   * A request's init with its 30 s bound armed, or the failure of one `fetch` would refuse to send — a header holding a
   * newline or a NUL — said without the value (`Headers` quotes it, and it may be the token).
   */
  private prepare(
    body: string | undefined,
    headers: Readonly<Record<string, string>>,
    outer?: AbortSignal,
  ): { readonly init: RequestInit; readonly done: () => void } | CloudFailure {
    try {
      new Headers(headers);
    } catch {
      return { kind: 'unreachable', detail: HEADER_REFUSED };
    }
    const bound = this.bounded(outer);
    const init: RequestInit = {
      method: 'POST',
      headers,
      ...(body === undefined ? {} : { body }),
      signal: bound.signal,
      redirect: 'error',
    };
    return { init, done: bound.done };
  }

  /** The answer of one request: no answer when the fetch or its body read fails or passes 30 s; else decoded. */
  private async answer<T>(
    response: Promise<Response>,
    bound: { readonly done: () => void },
    reading: Reading<T>,
  ): Promise<CloudAnswer<T>> {
    let status: number;
    let text: string | typeof TOO_BIG;
    try {
      const answered = await response;
      status = answered.status;
      text = await readBody(answered);
    } catch (error) {
      return unreachable(error);
    } finally {
      bound.done();
    }
    if (text === TOO_BIG) return unexpected(status, 'an answer over 64 KiB');
    return decode(status, text, reading, this.props.now());
  }

  /** A signal aborted at the 30 s bound, or when `outer` aborts; `done` clears the bound. */
  private bounded(outer?: AbortSignal): { readonly signal: AbortSignal; readonly done: () => void } {
    const controller = new AbortController();
    const cancel = this.props.schedule(() => {
      controller.abort(new CloudTimeout());
    }, CLOUD_REQUEST_MS);
    const onOuter = (): void => {
      controller.abort(outer?.reason);
    };
    if (outer?.aborted === true) onOuter();
    else outer?.addEventListener('abort', onOuter, { once: true });
    return {
      signal: controller.signal,
      done: () => {
        cancel();
        outer?.removeEventListener('abort', onOuter);
      },
    };
  }
}
