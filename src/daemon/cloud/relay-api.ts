// `POST /hosts/relay-token`, the host's one route of the mint (Cloud Connect 2, the web plan's R4, R23, R40, R42, R49):
// the host token and the request signature of Cloud Connect 1, no body, a 30 s bound and no redirect, as `infra`'s
// `lib/lambda/hosts-relay/token.ts` serves it (878c695, read 2026-11-28). Its answer: the `host` relay token, `acct`,
// `hst`, `ocal`, the relay public keys, the Event API's two names, `channels`, `artifacts` (Cloud Connect 4's R2), `bucket`
// (the stage's data bucket's host name, which file uploads are pinned to, debt D280), `uploads` (the web plan
// direct-uploads.md R1: a body field, never a claim, read leniently, so a missing or odd value is false) and `grants`.
// Every answer is data:
//
// - 200 and a body of the contract: the token, its stage and lifetime read from its own claims, which must name the
//   answer's `acct` and `hst` and this host's id; names that are not AppSync's in `us-west-2` are refused (R23), and so
//   is a `bucket` that is not the token's own stage's data bucket in `us-west-2`;
// - 404: the stage's relay is off (R40): the host holds no doorbell and asks again at each check-in;
// - 429 `capped`, with the scope and `until` (R49); any other 429 or a 5xx is unavailable;
// - 401 `unbound` or `expired`: the binding is gone (R25); 409 `clock_skew`, the cloud's time;
// - anything else, or no answer in 30 s: a failure with a line for the log, never a token or a key.

import { byCodeUnit } from '../../shared/order.js';
import type { Schedule } from '../refusal-log/index.js';
import type { RequestSigner } from './client.js';
import { MS_PER_SECOND, isoTime, objectOf } from './fields.js';
import { relayKeys, type RelayKeys } from './relay-notice.js';
import type { RelayHosts } from './relay-socket.js';

const PATH = '/hosts/relay-token';
const REQUEST_MS = 30_000;
const MAX_ANSWER_BYTES = 65_536;
const HTTP = { ok: 200, unauthorized: 401, notFound: 404, conflict: 409, tooMany: 429, serverError: 500 } as const;
const MAX_KEYS = 4;
const MAX_KID = 128;
const MAX_PEM = 4_096;
const MAX_GRANTS = 64;
const MAX_USER_NAME = 128;
const SEGMENTS = 3;

/**
 * 40 lower-case hex characters. Matches 40 `"a"`s; rejects 39 and `"A"`.
 * https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B40%7D%24&testString=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
 */
const HEX40 = /^[0-9a-f]{40}$/;
/**
 * 32 lower-case hex characters. Matches 32 `"0"`s; rejects 31 and `"A"`.
 * https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B32%7D%24&testString=00000000000000000000000000000000
 */
const HEX32 = /^[0-9a-f]{32}$/;
/**
 * An Event API's HTTP name in `us-west-2` (R23). Matches `"abcdefghijklmnopqrstuvwxyz.appsync-api.us-west-2.amazonaws.com"`;
 * rejects the same in `us-east-1` and `"evil.example/appsync-api.us-west-2.amazonaws.com"`.
 * https://regex101.com/?regex=%5E%5Ba-z0-9%5D%7B1%2C64%7D%5C.appsync-api%5C.us-west-2%5C.amazonaws%5C.com%24&testString=abcdefghijklmnopqrstuvwxyz.appsync-api.us-west-2.amazonaws.com
 */
const HTTP_HOST = /^[a-z0-9]{1,64}\.appsync-api\.us-west-2\.amazonaws\.com$/;
/**
 * An Event API's real-time name in `us-west-2` (R23). Matches
 * `"abcdefghijklmnopqrstuvwxyz.appsync-realtime-api.us-west-2.amazonaws.com"`; rejects the HTTP name.
 * https://regex101.com/?regex=%5E%5Ba-z0-9%5D%7B1%2C64%7D%5C.appsync-realtime-api%5C.us-west-2%5C.amazonaws%5C.com%24&testString=abcdefghijklmnopqrstuvwxyz.appsync-realtime-api.us-west-2.amazonaws.com
 */
const REALTIME_HOST = /^[a-z0-9]{1,64}\.appsync-realtime-api\.us-west-2\.amazonaws\.com$/;
/**
 * Each stage's data bucket's virtual-hosted name in `us-west-2`, in the shape infra gives it: `sa-<stage>-data-` and the
 * company's AWS account, 12 digits. The account is not in this source (the public export holds none,
 * docs/plans/archive/oss-release.md R9): the mint names the whole host, and this shape only refuses a name of another stage,
 * another region or another family. Matches `"sa-beta-data-123456789012.s3.us-west-2.amazonaws.com"` for beta; rejects
 * it for prod, and `"sa-beta-data-12345678901.s3.us-west-2.amazonaws.com"`.
 */
const BUCKET_HOSTS: Readonly<Record<'beta' | 'prod', RegExp>> = {
  beta: /^sa-beta-data-\d{12}\.s3\.us-west-2\.amazonaws\.com$/,
  prod: /^sa-prod-data-\d{12}\.s3\.us-west-2\.amazonaws\.com$/,
};
/**
 * A session role as a grant or a ring names it: a lower-case word. Matches `"owner"`; rejects `"Owner"` and `"a b"`.
 * https://regex101.com/?regex=%5E%5Ba-z%5D%7B1%2C16%7D%24&testString=owner
 */
const ROLE = /^[a-z]{1,16}$/;

/** An account a host is shared with (Cloud Connect 5); always none in this project. */
export interface Grant {
  readonly cal: string;
  readonly role: string;
  readonly userName: string;
}

/** What the mint gives a host. */
export interface RelayGrant {
  readonly token: string;
  readonly stage: 'beta' | 'prod';
  readonly acct: string;
  readonly hst: string;
  /** The `cal` of the host token's own account. */
  readonly ocal: string;
  /** The token's life in seconds, `exp - iat`, counted on this machine's clock from when it arrived. */
  readonly lifetimeSeconds: number;
  readonly keys: RelayKeys;
  readonly hosts: RelayHosts;
  readonly channels: boolean;
  /** Cloud Connect 4's file storage is allowed for this host's account (its R2); a missing field is false. */
  readonly artifacts: boolean;
  /**
   * Whether the stage offers this host's account direct uploads (the web plan direct-uploads.md R1): the body's
   * `uploads` exactly `true`; anything else, or none, is false.
   */
  readonly uploads: boolean;
  /**
   * The stage's data bucket's host name, as the mint named it (debt D280): the one host a file's or a thumbnail's
   * `PUT` may go to, compared exactly. Undefined when the mint named none, and then no file is uploaded.
   */
  readonly bucket: string | undefined;
  readonly grants: readonly Grant[];
}

export type RelayTokenAnswer =
  | { readonly kind: 'ok'; readonly grant: RelayGrant }
  | { readonly kind: 'off' }
  | { readonly kind: 'capped'; readonly scope: 'server' | 'account' | 'caller'; readonly until: string }
  | { readonly kind: 'unbound'; readonly code: 'unbound' | 'expired' }
  | { readonly kind: 'clock_skew'; readonly serverTime: number }
  | { readonly kind: 'unavailable'; readonly status: number }
  /** No answer: the network, a refused connection, or the 30 s bound; its message only. */
  | { readonly kind: 'unreachable'; readonly detail: string }
  | { readonly kind: 'failed'; readonly detail: string };

export interface RelayApiProps {
  readonly fetch: typeof fetch;
  readonly schedule: Schedule;
}

type Json = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The 16 bytes of a host id as lower-case hex: the `hst` the mint must name. */
export function hstOfHostId(hostId: string): string {
  return Buffer.from(hostId, 'base64url').toString('hex');
}

function claimsOf(token: string): Json | undefined {
  const parts = token.split('.');
  if (parts.length !== SEGMENTS) return undefined;
  const value = objectOf(Buffer.from(parts[1] ?? '', 'base64url').toString('utf8'));
  return value;
}

/** The token's stage and life, from its own claims, which must be a `host` token for `acct` and `hst`. */
function tokenFacts(
  token: unknown,
  acct: string,
  hst: string,
): { readonly stage: 'beta' | 'prod'; readonly lifetimeSeconds: number } | undefined {
  if (typeof token !== 'string' || token.length > MAX_PEM) return undefined;
  const claims = claimsOf(token);
  if (claims === undefined) return undefined;
  const keys = Object.keys(claims).sort(byCodeUnit).join(',');
  const { stg, iat, exp } = claims;
  if (keys !== 'acct,aud,exp,hst,iat,rol,stg' || claims['aud'] !== 'sa-relay' || claims['rol'] !== 'host')
    return undefined;
  if (claims['acct'] !== acct || claims['hst'] !== hst || (stg !== 'beta' && stg !== 'prod')) return undefined;
  if (typeof iat !== 'number' || typeof exp !== 'number' || !Number.isInteger(exp - iat) || exp - iat <= 0)
    return undefined;
  return { stage: stg, lifetimeSeconds: exp - iat };
}

function keyList(value: unknown): RelayKeys | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_KEYS) return undefined;
  const list = value.filter(
    (each): each is { kid: string; publicKey: string } =>
      isRecord(each) &&
      typeof each['kid'] === 'string' &&
      each['kid'] !== '' &&
      each['kid'].length <= MAX_KID &&
      typeof each['publicKey'] === 'string' &&
      each['publicKey'].length <= MAX_PEM,
  );
  if (list.length !== value.length) return undefined;
  try {
    return relayKeys(list);
  } catch {
    return undefined;
  }
}

function grantList(value: unknown): readonly Grant[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_GRANTS) return undefined;
  const grants = value.filter(
    (each): each is Grant =>
      isRecord(each) &&
      typeof each['cal'] === 'string' &&
      HEX40.test(each['cal']) &&
      typeof each['role'] === 'string' &&
      ROLE.test(each['role']) &&
      typeof each['userName'] === 'string' &&
      each['userName'].length <= MAX_USER_NAME,
  );
  return grants.length === value.length
    ? grants.map(({ cal, role, userName }) => ({ cal, role, userName }))
    : undefined;
}

/** The two AppSync names a grant gives, each of the stage's literal form, or undefined. */
export function hostsOf(value: unknown): RelayHosts | undefined {
  if (!isRecord(value)) return undefined;
  const { http, realtime } = value;
  return typeof http === 'string' &&
    HTTP_HOST.test(http) &&
    typeof realtime === 'string' &&
    REALTIME_HOST.test(realtime)
    ? { http, realtime }
    : undefined;
}

export type ParsedGrant =
  { readonly ok: true; readonly grant: RelayGrant } | { readonly ok: false; readonly why: string };

/** A 200's body as the contract gives it, for this host, or why not. */
export function parseGrant(body: Json, hostId: string): ParsedGrant {
  const { token, acct, hst, ocal, channels, artifacts } = body;
  const no = (why: string): ParsedGrant => ({ ok: false, why });
  if (typeof acct !== 'string' || !HEX40.test(acct) || typeof ocal !== 'string' || !HEX40.test(ocal))
    return no('acct or ocal is not of its form');
  if (typeof hst !== 'string' || !HEX32.test(hst) || hst !== hstOfHostId(hostId)) return no("hst is not this host's");
  const facts = tokenFacts(token, acct, hst);
  if (facts === undefined || typeof token !== 'string') return no('the token is not a host token for this host');
  const keys = keyList(body['keys']);
  if (keys === undefined) return no('the relay public keys are not RSA keys of 2,048 bits or more');
  const hosts = hostsOf(body['hosts']);
  if (hosts === undefined) return no('the Event API names are not AppSync names in us-west-2');
  if (channels !== undefined && typeof channels !== 'boolean') return no('channels is not a boolean');
  if (artifacts !== undefined && typeof artifacts !== 'boolean') return no('artifacts is not a boolean');
  const bucket = body['bucket'];
  if (bucket !== undefined && (typeof bucket !== 'string' || !BUCKET_HOSTS[facts.stage].test(bucket)))
    return no("bucket is not the stage's own data bucket in us-west-2");
  const grants = grantList(body['grants']);
  if (grants === undefined) return no('grants is not a list of grants');
  return {
    ok: true,
    grant: {
      token,
      ...facts,
      acct,
      hst,
      ocal,
      keys,
      hosts,
      channels: channels === true,
      artifacts: artifacts === true,
      uploads: body['uploads'] === true,
      bucket,
      grants,
    },
  };
}

function decode(status: number, body: string, hostId: string): RelayTokenAnswer {
  const json = objectOf(body);
  if (status === HTTP.ok) return granted(json, hostId);
  if (status === HTTP.notFound) return { kind: 'off' };
  const error = json?.['error'];
  if (status === HTTP.tooMany && error === 'capped') return cappedAnswer(json);
  if (status === HTTP.tooMany || status >= HTTP.serverError) return { kind: 'unavailable', status };
  if (status === HTTP.unauthorized && (error === 'unbound' || error === 'expired'))
    return { kind: 'unbound', code: error };
  const serverTime = isoTime(json?.['serverTime']);
  if (status === HTTP.conflict && error === 'clock_skew' && serverTime !== undefined)
    return { kind: 'clock_skew', serverTime: Date.parse(serverTime) };
  return { kind: 'failed', detail: `the mint answered ${String(status)} outside its contract` };
}

function granted(json: Json | undefined, hostId: string): RelayTokenAnswer {
  if (json === undefined) return { kind: 'failed', detail: 'the mint answered 200 with no JSON object' };
  const parsed = parseGrant(json, hostId);
  return parsed.ok
    ? { kind: 'ok', grant: parsed.grant }
    : { kind: 'failed', detail: `the mint's answer: ${parsed.why}` };
}

const CAPPED_SCOPES = ['server', 'account', 'caller'] as const;

function cappedAnswer(json: Json | undefined): RelayTokenAnswer {
  const scope = CAPPED_SCOPES.find((each) => each === json?.['scope']);
  const until = isoTime(json?.['until']);
  return scope === undefined || until === undefined
    ? { kind: 'failed', detail: 'the mint answered capped without a scope and a time' }
    : { kind: 'capped', scope, until };
}

/** The body, read as a stream and cut at 64 KiB: undefined over it. */
async function readBody(response: Response): Promise<string | undefined> {
  if (response.body === null) return '';
  return readChunks(response.body.getReader(), [], 0);
}

async function readChunks(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  chunks: readonly Uint8Array[],
  total: number,
): Promise<string | undefined> {
  const read = await reader.read();
  if (read.done) return Buffer.concat(chunks).toString('utf8');
  const next = total + read.value.byteLength;
  if (next > MAX_ANSWER_BYTES) {
    await reader.cancel();
    return undefined;
  }
  return readChunks(reader, [...chunks, read.value], next);
}

/** The relay-token request, as the relay calls it. */
export type RequestRelayToken = (
  cloud: string,
  hostId: string,
  signer: RequestSigner,
  hostToken: string,
  signal: AbortSignal,
) => Promise<RelayTokenAnswer>;

/** The production request: `fetch` to the bound cloud, bounded at 30 s, never following a redirect. */
export function relayTokenRequest(props: RelayApiProps): RequestRelayToken {
  return async (cloud, hostId, signer, hostToken, signal) => {
    const controller = new AbortController();
    const cancel = props.schedule(() => {
      controller.abort(new Error(`no answer within ${String(REQUEST_MS / MS_PER_SECOND)} s`));
    }, REQUEST_MS);
    const onOuter = (): void => {
      controller.abort(signal.reason);
    };
    signal.addEventListener('abort', onOuter, { once: true });
    try {
      const response = await props.fetch(`${cloud}${PATH}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${hostToken}`, ...signer.headers('POST', PATH, '') },
        signal: controller.signal,
        redirect: 'error',
      });
      const body = await readBody(response);
      return body === undefined
        ? { kind: 'failed', detail: 'the mint answered over 64 KiB' }
        : decode(response.status, body, hostId);
    } catch (error) {
      return { kind: 'unreachable', detail: error instanceof Error ? error.message : String(error) };
    } finally {
      cancel();
      signal.removeEventListener('abort', onOuter);
    }
  };
}
