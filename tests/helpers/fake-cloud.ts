// A fake of the SimplyAutonomous.AI cloud's host routes for Cloud Connect's tests (docs/plans/archive/cloud-connect-binding.md),
// at the CloudClient contract: each call recorded with what it was signed with, each answered from a script, else by
// the fake's own state — a host it bound keeps its token until it is unbound, after which every signed call is refused
// `unbound`, as the cloud's are (R13).

import { verify, createPublicKey } from 'node:crypto';

import type {
  BindStartRequest,
  BindStarted,
  CheckinAnswer,
  CheckinReport,
  CloudAnswer,
  CloudClient,
  PollAnswer,
  RequestSigner,
} from '../../src/daemon/cloud/client.js';
import { canonicalBytes } from '../../src/daemon/cloud/signature.js';

export interface CloudCall {
  readonly route: 'start' | 'poll' | 'checkin' | 'unbind';
  readonly cloud: string;
  readonly body: unknown;
  readonly token?: string;
  /** The signature's timestamp, for a signed call. */
  readonly timestamp?: string;
  /** Whether the signature verified against the key the host started with. */
  readonly signed?: boolean;
}

type Scripted<T> = CloudAnswer<T> | ((signal?: AbortSignal) => CloudAnswer<T> | Promise<CloudAnswer<T>>);

/**
 * A scripted answer that never comes: it settles only when the call's signal aborts, as the real client's fetch does,
 * with the client's no-answer failure carrying the abort's reason.
 */
export function hangsUntilAborted<T>(): (signal?: AbortSignal) => Promise<CloudAnswer<T>> {
  return (signal) =>
    new Promise((resolve) => {
      const settle = () => {
        resolve({ kind: 'unreachable', detail: String((signal?.reason as Error | undefined)?.message) });
      };
      if (signal?.aborted === true) settle();
      else signal?.addEventListener('abort', settle, { once: true });
    });
}

export const STARTED: BindStarted = {
  deviceCode: 'D'.repeat(43),
  userCode: 'BCDF-GHJK',
  verificationUri: 'https://test.simplyautonomous.ai/account/hosts/bind',
  expiresIn: 600,
  interval: 5,
};

export const BOUND = {
  status: 'bound',
  hostId: 'AAAAAAAAAAAAAAAAAAAAAA',
  token: 'host.token.value',
  expiresAt: '2026-12-26T12:00:00.000Z',
  userName: 'testuser2',
} as const;

export class FakeCloud implements CloudClient {
  readonly calls: CloudCall[] = [];
  readonly starts: Scripted<BindStarted>[] = [];
  readonly polls: Scripted<PollAnswer>[] = [];
  readonly checkins: Scripted<CheckinAnswer>[] = [];
  readonly unbinds: Scripted<null>[] = [];
  /** The public key `bind/start` was sent, base64url. */
  private publicKey: string | undefined;
  /** Tokens unbound: refused at every signed call. */
  readonly revoked = new Set<string>();

  private signed(signer: RequestSigner, path: string, body: string): { timestamp: string; signed: boolean } {
    const headers = signer.headers('POST', path, body);
    const timestamp = headers['x-sa-timestamp'] ?? '';
    const signature = headers['x-sa-signature'] ?? '';
    const key =
      this.publicKey === undefined
        ? undefined
        : createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: this.publicKey }, format: 'jwk' });
    const ok =
      key !== undefined &&
      verify(
        null,
        canonicalBytes({ method: 'POST', path, rawQuery: '', body, timestamp }),
        key,
        Buffer.from(signature, 'base64url'),
      );
    return { timestamp, signed: ok };
  }

  /** The public key a bound host signs with, when the test binds it some other way than `bind/start`. */
  knowKey(publicKey: string): void {
    this.publicKey = publicKey;
  }

  private static async answer<T>(
    script: Scripted<T>[],
    otherwise: () => CloudAnswer<T>,
    signal?: AbortSignal,
  ): Promise<CloudAnswer<T>> {
    const next = script.shift();
    if (next === undefined) return otherwise();
    return typeof next === 'function' ? next(signal) : next;
  }

  async bindStart(cloud: string, request: BindStartRequest): Promise<CloudAnswer<BindStarted>> {
    this.publicKey = request.publicKey;
    this.calls.push({ route: 'start', cloud, body: request });
    return FakeCloud.answer(this.starts, () => ({ kind: 'ok', value: STARTED }));
  }

  async bindPoll(cloud: string, signer: RequestSigner, deviceCode: string): Promise<CloudAnswer<PollAnswer>> {
    this.calls.push({
      route: 'poll',
      cloud,
      body: { deviceCode },
      ...this.signed(signer, '/hosts/bind/poll', JSON.stringify({ deviceCode })),
    });
    return FakeCloud.answer(this.polls, () => ({ kind: 'ok', value: { status: 'pending' } }));
  }

  async checkin(
    cloud: string,
    signer: RequestSigner,
    token: string,
    report: CheckinReport,
    signal?: AbortSignal,
  ): Promise<CloudAnswer<CheckinAnswer>> {
    this.calls.push({
      route: 'checkin',
      cloud,
      body: report,
      token,
      ...this.signed(signer, '/hosts/checkin', JSON.stringify(report)),
    });
    if (this.revoked.has(token)) return { kind: 'refused', status: 401, code: 'unbound' };
    return FakeCloud.answer(this.checkins, () => ({ kind: 'ok', value: { interval: 3600 } }), signal);
  }

  async unbind(cloud: string, signer: RequestSigner, token: string): Promise<CloudAnswer<null>> {
    this.calls.push({ route: 'unbind', cloud, body: null, token, ...this.signed(signer, '/hosts/unbind', '') });
    if (this.revoked.has(token)) return { kind: 'refused', status: 401, code: 'unbound' };
    return FakeCloud.answer(this.unbinds, () => {
      this.revoked.add(token);
      return { kind: 'ok', value: null };
    });
  }

  routes(): string[] {
    return this.calls.map((c) => c.route);
  }
}
