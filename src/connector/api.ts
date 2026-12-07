// The connector's calls to the cloud (the web plan cloud-connect-inference.md, R31, R32, R48, R54): each with
// `Authorization: Connector <token>` and the request signature of the connector's own Ed25519 key, in the host's
// scheme (signature.ts, HostSigner), each bounded at 10 seconds (R48). Every answer the contract names is data; any
// other is `failed`, naming the route and the status and never the body, which may hold a token.

import { boundedSignal } from '../shared/abort.js';
import { HostSigner } from '../daemon/cloud/client.js';
import { hostsOf } from '../daemon/cloud/relay-api.js';
import type { RelayHosts } from '../daemon/cloud/relay-socket.js';
import { importHostKey } from '../daemon/cloud/signature.js';
import type { ConnectorRecord } from './store.js';

/** R48: every call to the mint is bounded at 10 s. */
const CALL_MS = 10_000;
const FORGET_PATH = '/hosts/connector/forget';
const RENEW_PATH = '/hosts/connector/renew';
const HTTP = {
  ok: 200,
  noContent: 204,
  badRequest: 400,
  unauthorized: 401,
  notFound: 404,
  tooMany: 429,
  serverError: 500,
} as const;

/** What a call came to. */
export type ConnectorAnswer<T> =
  | { readonly kind: 'ok'; readonly value: T }
  /** 401 `connector_revoked`: the record is gone, the server unbound, or the account closed (R33). */
  | { readonly kind: 'revoked' }
  /** 404 `connectors_off`: the stage offers no connectors (R25). */
  | { readonly kind: 'off' }
  /** 404 `relay_off`: the stage's relay is off (R48). */
  | { readonly kind: 'relay_off' }
  /** 429 `capped`: a live budget is used up until `until`, epoch ms (R48; Cloud Connect 2's cap). */
  | { readonly kind: 'capped'; readonly until: number }
  /** No answer within the bound, or the network failed: its message only. */
  | { readonly kind: 'unreachable'; readonly detail: string }
  | { readonly kind: 'failed'; readonly detail: string };

/** What `POST /hosts/{id}/session` gives a connector (R34): a tab token, the owner's role, the host's key, AppSync's names. */
export interface SessionGrant {
  readonly token: string;
  readonly role: 'owner';
  /** The host's bound Ed25519 key, base64url of 32 bytes: the one the record was paired with. */
  readonly hostPublicKey: string;
  readonly hosts: RelayHosts;
}

/** A renewed connector token, or `not_yet` while it has 7 days or more left (R32, R49). */
export type ConnectorRenewal =
  { readonly kind: 'renewed'; readonly token: string; readonly expiresAt: string } | { readonly kind: 'not_yet' };

export interface ConnectorApi {
  /** `POST /hosts/connector/forget`: the cloud deletes this connector's record (R32, R54). */
  forget(record: ConnectorRecord): Promise<ConnectorAnswer<null>>;
  /** `POST /hosts/{id}/session` with the connector token (R34). */
  start(record: ConnectorRecord): Promise<ConnectorAnswer<SessionGrant>>;
  /** `POST /hosts/{id}/session/ring`: the signed ring, with `spur` `inference`, for the session `token` names. */
  ring(record: ConnectorRecord, token: string, tpk: string): Promise<ConnectorAnswer<null>>;
  /** `POST /hosts/{id}/session/renew`: a new tab token for the same session. */
  renew(record: ConnectorRecord, token: string): Promise<ConnectorAnswer<string>>;
  /** `POST /hosts/connector/renew` (R32, R49). */
  renewConnector(record: ConnectorRecord): Promise<ConnectorAnswer<ConnectorRenewal>>;
}

export interface ConnectorApiProps {
  readonly fetch: typeof fetch;
  readonly now: () => number;
}

type Json = Readonly<Record<string, unknown>>;

async function bodyOf(response: Response): Promise<Json | undefined> {
  try {
    const body: unknown = await response.json();
    return typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Json) : undefined;
  } catch {
    // A body that is not JSON is read as none: the status alone is reported.
    return undefined;
  }
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

/** The refusals every route shares (R48), or undefined for an answer the route reads itself. */
function refusal(path: string, status: number, body: Json | undefined): ConnectorAnswer<never> | undefined {
  const code = body?.['error'];
  if (status === HTTP.unauthorized && code === 'connector_revoked') return { kind: 'revoked' };
  if (status === HTTP.notFound && code === 'connectors_off') return { kind: 'off' };
  if (status === HTTP.notFound && code === 'relay_off') return { kind: 'relay_off' };
  if (status === HTTP.tooMany && code === 'capped') {
    const until = Date.parse(typeof body?.['until'] === 'string' ? body['until'] : '');
    if (!Number.isNaN(until)) return { kind: 'capped', until };
  }
  if (status >= HTTP.ok && status < HTTP.badRequest) return undefined;
  return {
    kind: 'failed',
    detail: `POST ${path} answered HTTP ${String(status)}`,
  };
}

function outside(path: string, status: number): ConnectorAnswer<never> {
  return { kind: 'failed', detail: `POST ${path} answered HTTP ${String(status)} outside the contract` };
}

/** The connector's calls over HTTPS to the cloud its record names. */
export function httpsConnectorApi(props: ConnectorApiProps): ConnectorApi {
  const post = async (
    record: ConnectorRecord,
    path: string,
    body: string,
  ): Promise<ConnectorAnswer<{ status: number; body: Json | undefined }>> => {
    const signer = new HostSigner(importHostKey(record.privateKey).privateKey, props.now);
    try {
      const response = await props.fetch(`${record.cloud}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Connector ${record.token}`,
          ...signer.headers('POST', path, body),
        },
        body,
        signal: boundedSignal(CALL_MS),
      });
      return { kind: 'ok', value: { status: response.status, body: await bodyOf(response) } };
    } catch (error) {
      return { kind: 'unreachable', detail: error instanceof Error ? error.message : String(error) };
    }
  };
  /** One call: the shared refusals, then `read` of a 2xx's body, which is outside the contract when it gives nothing. */
  const call = async <T>(
    record: ConnectorRecord,
    path: string,
    body: string,
    read: (status: number, json: Json | undefined) => T | undefined,
  ): Promise<ConnectorAnswer<T>> => {
    const sent = await post(record, path, body);
    if (sent.kind !== 'ok') return sent;
    const { status, body: json } = sent.value;
    if (json?.['error'] === 'not_yet' && path === RENEW_PATH && status < HTTP.serverError) {
      const value = read(status, json);
      return value === undefined ? outside(path, status) : { kind: 'ok', value };
    }
    const refused = refusal(path, status, json);
    if (refused !== undefined) return refused;
    const value = read(status, json);
    return value === undefined ? outside(path, status) : { kind: 'ok', value };
  };
  const session = (record: ConnectorRecord): string => `/hosts/${encodeURIComponent(record.hostId)}/session`;
  return {
    forget: (record) =>
      call(record, FORGET_PATH, '', (status) => (status === HTTP.ok || status === HTTP.noContent ? null : undefined)),
    start: (record) =>
      call(record, session(record), '', (status, json) => {
        const hosts = hostsOf(json?.['hosts']);
        const token = json?.['token'];
        const hostPublicKey = json?.['hostPublicKey'];
        if (status !== HTTP.ok || json?.['role'] !== 'owner' || hosts === undefined) return undefined;
        return nonEmpty(token) && nonEmpty(hostPublicKey) ? { token, role: 'owner', hostPublicKey, hosts } : undefined;
      }),
    ring: (record, token, tpk) =>
      call(record, `${session(record)}/ring`, JSON.stringify({ token, tpk }), (status, json) =>
        status === HTTP.ok && json?.['rung'] === true ? null : undefined,
      ),
    renew: (record, token) =>
      call(record, `${session(record)}/renew`, JSON.stringify({ token }), (status, json) => {
        const renewed = json?.['token'];
        return status === HTTP.ok && nonEmpty(renewed) ? renewed : undefined;
      }),
    renewConnector: (record) =>
      call(record, RENEW_PATH, '', (status, json): ConnectorRenewal | undefined => {
        if (json?.['error'] === 'not_yet') return { kind: 'not_yet' };
        const token = json?.['connectorToken'];
        const expiresAt = json?.['expiresAt'];
        return status === HTTP.ok && nonEmpty(token) && nonEmpty(expiresAt) && !Number.isNaN(Date.parse(expiresAt))
          ? { kind: 'renewed', token, expiresAt }
          : undefined;
      }),
  };
}
