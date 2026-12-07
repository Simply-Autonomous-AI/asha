// Cloud Connect 4's two host routes and the S3 `PUT` (the web plan cloud-connect-artifacts.md, R5, R6, R9, R35; the
// wire contract the lead fixed on 2026-11-28): `POST /hosts/artifacts/upload` and `POST /hosts/artifacts/done`, signed
// with the host token and the request signature as every host route is, each bounded at 30 s and never following a
// redirect; and one `PUT` of a file's or a thumbnail's bytes to the address the cloud returned, with exactly the headers
// it was signed for, over HTTPS, only to the one bucket host the relay's mint named for the stage, exactly (R5, debt
// D280). Every answer is data.

import { request, type Agent } from 'node:https';
import type { IncomingMessage } from 'node:http';

import type { Schedule } from '../refusal-log/index.js';
import type { RequestSigner } from './client.js';
import { MS_PER_SECOND, isoTime, objectOf } from './fields.js';

const UPLOAD_PATH = '/hosts/artifacts/upload';
const DONE_PATH = '/hosts/artifacts/done';
const REQUEST_MS = 30_000;
const MAX_ANSWER_BYTES = 65_536;
const HTTP = { ok: 200, badRequest: 400, forbidden: 403, notFound: 404, conflict: 409, tooMany: 429 } as const;

/** What the upload route is asked: the contract's fields, exactly. */
export interface UploadRequest {
  /** 32 lower hex, from the system's random source. */
  readonly id: string;
  readonly size: number;
  readonly sha256: string;
  readonly name: string;
  readonly type: string;
  readonly channel: string;
  /** `owner` or a grant's `cal`. */
  readonly who: string;
  /** 0 for no thumbnail. */
  readonly thumbSize: number;
  /** 64 lower hex when `thumbSize` is above 0, else null (the lead's amendment, 2026-11-28). */
  readonly thumbSha256: string | null;
}

/** A presigned `PUT`: its address and the headers it was signed for. */
export interface Presigned {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
}

/** The codes a 403 of the upload route names. */
const UPLOAD_REFUSALS = [
  'too_large',
  'over_quota',
  'upload_limit',
  'stage_limit',
  'not_agreed',
  'not_allowed',
  'off',
] as const;
type UploadRefusal = (typeof UPLOAD_REFUSALS)[number];

/** Not now: a `429` with its `retry-after`, in whole seconds from 1 to 120, or undefined when missing or out of range. */
interface SlowDown {
  readonly kind: 'slow';
  readonly retryAfterSeconds: number | undefined;
}

/** No answer, or one outside the contract: a line for the log, never an address or a name. */
interface Failed {
  readonly kind: 'failed';
  readonly detail: string;
}

export type UploadAnswer =
  | { readonly kind: 'granted'; readonly file: Presigned; readonly thumb: Presigned | null }
  | { readonly kind: 'exists'; readonly id: string; readonly leavesAt: string }
  | { readonly kind: 'refused'; readonly code: UploadRefusal | 'invalid' | 'conflict' }
  | SlowDown
  | Failed;

export type DoneAnswer =
  | { readonly kind: 'stored'; readonly thumb: boolean }
  | {
      readonly kind: 'refused';
      readonly code: 'missing' | 'mismatch' | 'gave_up' | 'not_allowed' | 'unknown' | 'invalid';
    }
  | SlowDown
  | Failed;

/** The two host routes, as the uploader calls them; tests give a fake (PRINCIPLES §10). */
export interface ArtifactCloud {
  upload(request: UploadRequest, signal: AbortSignal): Promise<UploadAnswer>;
  done(id: string, who: string, gaveUp: boolean, signal: AbortSignal): Promise<DoneAnswer>;
}

/** How one `PUT` ended (R6). */
export type PutOutcome =
  | { readonly kind: 'ok' }
  /** S3 answered 412: an object is at the key already, perhaps from a try whose answer was lost. */
  | { readonly kind: 'precondition' }
  /** Every byte was sent and no answer came. */
  | { readonly kind: 'lost' }
  | { readonly kind: 'failed'; readonly detail: string };

/** One `PUT` of `body` to a presigned address; `progress` is told the bytes S3 has accepted so far. */
export interface ObjectPut {
  put(
    target: Presigned,
    body: () => AsyncIterable<Uint8Array>,
    progress: (bytes: number) => void,
    signal: AbortSignal,
  ): Promise<PutOutcome>;
}

type Json = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A header name as a presigned address is signed with: lower-case token characters. Matches `"x-amz-checksum-sha256"`;
 * rejects `"Content-Type"` and `"a b"`.
 * https://regex101.com/?regex=%5E%5Ba-z0-9-%5D%7B1%2C64%7D%24&testString=x-amz-checksum-sha256
 */
const HEADER_NAME = /^[a-z0-9-]{1,64}$/;
/**
 * A header value: printable ASCII, at most 1,024. Matches `"AES256"`; rejects a value holding a line break.
 * https://regex101.com/?regex=%5E%5B%5Cx20-%5Cx7e%5D%7B1%2C1024%7D%24&testString=AES256
 */
const HEADER_VALUE = /^[\x20-\x7e]{1,1024}$/;
/** The six signed headers of R10, and the host's own `host`; no more is accepted. */
const MAX_HEADERS = 8;
const MAX_URL = 4_096;
/**
 * 32 lower hex: an artifact id. Matches 32 `"0"`s; rejects 31 and `"A"`.
 * https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B32%7D%24&testString=00000000000000000000000000000000
 */
const ARTIFACT_ID = /^[0-9a-f]{32}$/;

function presignedOf(value: unknown): Presigned | undefined {
  if (!isRecord(value)) return undefined;
  const { url, headers } = value;
  if (typeof url !== 'string' || url.length > MAX_URL || !isRecord(headers)) return undefined;
  const entries = Object.entries(headers);
  if (entries.length > MAX_HEADERS) return undefined;
  const ok = entries.every(
    ([key, each]) => HEADER_NAME.test(key) && key !== 'host' && typeof each === 'string' && HEADER_VALUE.test(each),
  );
  return ok ? { url, headers: Object.fromEntries(entries) as Record<string, string> } : undefined;
}

/**
 * A `retry-after` in whole seconds, at most three digits. Matches `"30"`; rejects `"1.5"` and a date.
 * https://regex101.com/?regex=%5E%5Cd%7B1%2C3%7D%24&testString=30
 */
const RETRY_SECONDS = /^\d{1,3}$/;

function retryAfter(response: Response): number | undefined {
  const raw = response.headers.get('retry-after');
  const seconds = raw === null || !RETRY_SECONDS.test(raw) ? Number.NaN : Number(raw);
  const MAX_RETRY_AFTER = 120;
  return Number.isInteger(seconds) && seconds >= 1 && seconds <= MAX_RETRY_AFTER ? seconds : undefined;
}

function grantedOf(json: Json): UploadAnswer {
  const file = presignedOf(json['file']);
  const thumb = json['thumb'] === null ? null : presignedOf(json['thumb']);
  return file === undefined || thumb === undefined
    ? { kind: 'failed', detail: 'the upload route granted with addresses outside the contract' }
    : { kind: 'granted', file, thumb };
}

function existsOf(json: Json): UploadAnswer {
  const id = json['id'];
  const leavesAt = isoTime(json['leavesAt']);
  return typeof id === 'string' && ARTIFACT_ID.test(id) && leavesAt !== undefined
    ? { kind: 'exists', id, leavesAt }
    : { kind: 'failed', detail: 'the upload route answered exists outside the contract' };
}

function uploadAnswer(status: number, json: Json | undefined): UploadAnswer {
  const error = json?.['error'];
  if (status === HTTP.ok && json?.['state'] === 'granted') return grantedOf(json);
  if (status === HTTP.ok && json?.['state'] === 'exists') return existsOf(json);
  if (status === HTTP.badRequest && error === 'invalid') return { kind: 'refused', code: 'invalid' };
  if (status === HTTP.conflict && error === 'conflict') return { kind: 'refused', code: 'conflict' };
  const refusal = UPLOAD_REFUSALS.find((each) => each === error);
  if (status === HTTP.forbidden && refusal !== undefined) return { kind: 'refused', code: refusal };
  return { kind: 'failed', detail: `the upload route answered ${String(status)} outside its contract` };
}

const DONE_REFUSALS: Readonly<Record<number, readonly string[]>> = {
  [HTTP.conflict]: ['missing', 'mismatch', 'gave_up'],
  [HTTP.forbidden]: ['not_allowed'],
  [HTTP.notFound]: ['unknown'],
  [HTTP.badRequest]: ['invalid'],
};

function doneAnswer(status: number, json: Json | undefined): DoneAnswer {
  if (status === HTTP.ok && json?.['state'] === 'stored' && typeof json['thumb'] === 'boolean')
    return { kind: 'stored', thumb: json['thumb'] };
  const error = json?.['error'];
  const known = DONE_REFUSALS[status]?.find((each) => each === error) as
    Extract<DoneAnswer, { kind: 'refused' }>['code'] | undefined;
  return known === undefined
    ? { kind: 'failed', detail: `the done route answered ${String(status)} outside its contract` }
    : { kind: 'refused', code: known };
}

export interface HttpsArtifactCloudProps {
  readonly fetch: typeof fetch;
  readonly schedule: Schedule;
  /** The bound cloud's origin, the host's signer and its token, read at each call. */
  readonly host: () => Promise<{ readonly cloud: string; readonly signer: RequestSigner; readonly token: string }>;
}

/** The production client of the two routes: `fetch` to the bound cloud, bounded at 30 s, no redirect. */
export class HttpsArtifactCloud implements ArtifactCloud {
  constructor(private readonly props: HttpsArtifactCloudProps) {}

  async upload(body: UploadRequest, signal: AbortSignal): Promise<UploadAnswer> {
    return this.call(UPLOAD_PATH, JSON.stringify(body), signal, uploadAnswer);
  }

  async done(id: string, who: string, gaveUp: boolean, signal: AbortSignal): Promise<DoneAnswer> {
    const body = JSON.stringify(gaveUp ? { id, who, gaveUp: true } : { id, who });
    return this.call(DONE_PATH, body, signal, doneAnswer);
  }

  private async call<T>(
    path: string,
    body: string,
    signal: AbortSignal,
    read: (status: number, json: Json | undefined) => T,
  ): Promise<T | SlowDown | Failed> {
    const { cloud, signer, token } = await this.props.host();
    const controller = new AbortController();
    const cancel = this.props.schedule(() => {
      controller.abort(new Error(`no answer within ${String(REQUEST_MS / MS_PER_SECOND)} s`));
    }, REQUEST_MS);
    const onOuter = (): void => {
      controller.abort(signal.reason);
    };
    signal.addEventListener('abort', onOuter, { once: true });
    try {
      const response = await this.props.fetch(`${cloud}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
          ...signer.headers('POST', path, body),
        },
        body,
        signal: controller.signal,
        redirect: 'error',
      });
      if (response.status === HTTP.tooMany) {
        await response.body?.cancel();
        return { kind: 'slow', retryAfterSeconds: retryAfter(response) };
      }
      const text = await response.text();
      if (Buffer.byteLength(text, 'utf8') > MAX_ANSWER_BYTES)
        return { kind: 'failed', detail: 'an answer over 64 KiB' };
      return read(response.status, objectOf(text));
    } catch (error) {
      return { kind: 'failed', detail: error instanceof Error ? error.message : String(error) };
    } finally {
      cancel();
      signal.removeEventListener('abort', onOuter);
    }
  }
}

/** A DNS name's longest, in characters: a refused host is named in the log no longer than this. */
const MAX_HOST_NAME = 253;

/** Why an address is refused: a code, and the host it named (cut at 253 characters), or undefined when it is no address. */
export interface AddressProblem {
  readonly code: 'not_an_address' | 'not_https' | 'not_bucket';
  readonly host: string | undefined;
}

/**
 * Why an address is refused before a byte is sent (R5, debt D280), or undefined when it is on `bucket` over HTTPS: the
 * one host name the relay's mint gave this host for the stage (`RelayGrant.bucket`), compared exactly, with no port and
 * no credentials. The host is named in a refusal, the path and the signature never: an address holds a secret.
 */
export function addressProblem(url: string, bucket: string): AddressProblem | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { code: 'not_an_address', host: undefined };
  }
  const host = parsed.hostname.slice(0, MAX_HOST_NAME);
  if (parsed.protocol !== 'https:') return { code: 'not_https', host };
  if (parsed.username !== '' || parsed.password !== '' || parsed.port !== '') return { code: 'not_bucket', host };
  return parsed.hostname === bucket ? undefined : { code: 'not_bucket', host };
}

const HTTPS_OK_FIRST = 200;
const HTTPS_OK_LAST = 299;
const PRECONDITION_FAILED = 412;

/** The production `PUT`: node's HTTPS client, the signed headers exactly, the body streamed and counted. */
export interface HttpsObjectPutProps {
  /**
   * The agent an upload address is sent with: `undefined` for Node's own, straight to the bucket; a proxy's tunnel
   * agent where the environment names one (upload-proxy.ts).
   */
  readonly agentFor: (target: URL) => Agent | undefined;
}

export class HttpsObjectPut implements ObjectPut {
  constructor(private readonly props: HttpsObjectPutProps) {}

  put(
    target: Presigned,
    body: () => AsyncIterable<Uint8Array>,
    progress: (bytes: number) => void,
    signal: AbortSignal,
  ): Promise<PutOutcome> {
    return new Promise<PutOutcome>((resolve) => {
      let sentAll = false;
      let settled = false;
      const end = (outcome: PutOutcome): void => {
        if (settled) return;
        settled = true;
        resolve(outcome);
      };
      const agent = this.props.agentFor(new URL(target.url));
      const options = { method: 'PUT', headers: target.headers, signal, ...(agent === undefined ? {} : { agent }) };
      const req = request(target.url, options, (res: IncomingMessage) => {
        const status = res.statusCode ?? 0;
        res.resume();
        if (status >= HTTPS_OK_FIRST && status <= HTTPS_OK_LAST) end({ kind: 'ok' });
        else if (status === PRECONDITION_FAILED) end({ kind: 'precondition' });
        else end({ kind: 'failed', detail: `S3 answered ${String(status)}` });
      });
      // Lost only once the bytes can have reached the bucket: the body all written over a socket that connected. A
      // failure before any connection (a proxy that refused or never answered the CONNECT) is a failure, not a loss.
      let connected = false;
      req.on('socket', (socket) => {
        if (!socket.connecting) connected = true;
        else socket.once('connect', () => (connected = true));
      });
      req.on('error', (error) => {
        end(sentAll && connected && !signal.aborted ? { kind: 'lost' } : { kind: 'failed', detail: error.message });
      });
      const iterator = body()[Symbol.asyncIterator]();
      const send = async (bytes: number): Promise<void> => {
        const next = await iterator.next();
        if (next.done === true) {
          sentAll = true;
          req.end();
          return;
        }
        if (!req.write(next.value)) await new Promise((drained) => req.once('drain', drained));
        progress(bytes + next.value.byteLength);
        await send(bytes + next.value.byteLength);
      };
      send(0).catch((error: unknown) => {
        req.destroy(error instanceof Error ? error : new Error(String(error)));
      });
    });
  }
}
