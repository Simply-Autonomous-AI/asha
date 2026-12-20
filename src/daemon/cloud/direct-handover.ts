// The hand-over of the website's direct path (docs/plans/chat.md, design 5.8a steps 2 and 4; Part 2, T11; S3, N2, N9,
// R131, R183, R193): a page of the website on this Mac asks, inside its sealed session, `POST /v1/apps/direct {app}`, and
// the relay answers it itself, never the daemon's HTTP server: this daemon's loopback port, a one-time opening code of
// the session for that application, and a proof with its secret. The page then asks the port for the proof's answer
// before it sends anything (DirectProofs), and trades the code there for a page key (`POST /v1/apps/key`).
//
// It is a boundary, and it holds four rules:
// - The session is the relay's own, its sid, account and role (ApiRelay hands them on); the store works out the person
//   from them (R131). The code's origin is the binding's website origin as the relay last read it (`webOrigin`), never
//   one a page or a frame names, and with no binding there is none: `switch_off`.
// - An application without an API, Image Generation among them, is `no_api` for both roles, and nothing is made (N2).
// - One live code and one proof a session and application: a second hand-over replaces both and leaves a page key
//   already traded (N9); the code's own store and the proofs' each replace their own.
// - The secrets leave in the answer alone. A log line names the account, the application when its name can be one, and
//   the outcome, and never the code, the proof or the secret.
//
// Who may ask at all is decided before this: the sessions admit only the owner and the people the server is shared
// with, and the gate in front of the relay's calls (cloud/index.ts `accessGated`) refuses it `switch_off` while the
// website's access is off and lets it through under `watch` (a read: the key it leads to reads only, the daemon's rule).
// Everything here runs in the turn the gate decided in, with nothing awaited, so no switch can turn between the two.

import { APP_SLUG_PATTERN } from '../../shared/modules.js';
import { statusOfFailure, type ApiFailure } from '../apps/api-calls.js';
import type { DirectProofs } from '../apps/direct-proof.js';
import { OPENING_CODE_MS } from '../apps/keys.js';
import type { SessionKeys } from '../apps/session-keys.js';
import { sessionFailure } from '../apps/session-rules.js';
import type { Logger } from '../log.js';
import type { ApiSession } from './api-frames.js';
import type { DaemonResponse } from './api-out.js';
import type { OwnRoute } from './api-relay.js';

/** The hand-over's path, which the daemon's HTTP server answers for no one: the relay alone carries it. */
const HAND_OVER_PATH = '/v1/apps/direct';

/** The relay's own route the hand-over is, as ApiRelay keys its own routes. */
export const HAND_OVER_ROUTE = `POST ${HAND_OVER_PATH}`;

/** What a page is given: the port to call, the code to trade there, and the proof with its secret. */
interface DirectHandOver {
  readonly port: number;
  /** 64 lowercase hex digits: works once, at the binding's website origin, for {@link OPENING_CODE_MS}. */
  readonly code: string;
  /** 32 lowercase hex digits: the public id of the proof. */
  readonly proof: string;
  /** 64 lowercase hex digits: the key the port's answer to a challenge is an HMAC under. */
  readonly secret: string;
  readonly expiresInMs: number;
}

export interface HandOverDeps {
  /** The daemon's loopback port. */
  readonly port: () => number;
  /**
   * The website origin of this server's binding as the relay last read it (cloud/client.ts `webOrigin`), or undefined
   * with none: the one origin a code is tied to, and the one the daemon's server admits.
   */
  readonly site: { readonly current: string | undefined };
  readonly codes: Pick<SessionKeys, 'openingCode'>;
  readonly proofs: Pick<DirectProofs, 'issue'>;
  readonly logger: Logger;
}

/** How long a page is told to wait after `busy`: the relay's own wait for it (api-relay.ts). */
const BUSY_WAIT_MS = 2_000;
const MS_PER_SECOND = 1_000;
const OK = 200;

/** The one field a hand-over's body has. */
const BODY_FIELDS = ['app'];

type Fields = Readonly<Record<string, unknown>>;

/** What a refusal is, for the page (`code`) and for the log alone (`reason`, never sent). */
type Refusal = 'bad_request' | 'no_api' | 'switch_off' | 'busy';

/** The application a body names, when it is exactly `{app: <text>}`; undefined for any other body. */
function appOf(body: Fields | undefined): string | undefined {
  if (body === undefined) return undefined;
  const names = Object.keys(body);
  if (names.length !== BODY_FIELDS.length || !BODY_FIELDS.every((name) => names.includes(name))) return undefined;
  const app = body['app'];
  return typeof app === 'string' ? app : undefined;
}

/** The text of a refusal of `code`, in its fixed sentence: every code here has one, so nothing is ever cleaned. */
function failureOf(code: Refusal): ApiFailure {
  const busy = code === 'busy';
  return sessionFailure({ code, message: '', retryable: busy, ...(busy ? { retryAfterMs: BUSY_WAIT_MS } : {}) }, () => {
    throw new Error(`the hand-over's failure ${code} has no fixed sentence`);
  });
}

/** A refusal as the daemon would answer it (design 5.11): marked as the daemon's own, at its status, with its wait. */
function refusalOf(code: Refusal): DaemonResponse {
  const failure = failureOf(code);
  return {
    status: statusOfFailure(failure),
    head: {
      'content-type': 'application/json',
      'asha-failure': '1',
      ...(failure.retryAfterMs === undefined ? {} : { 'retry-after': String(failure.retryAfterMs / MS_PER_SECOND) }),
    },
    text: JSON.stringify(failure),
  };
}

/** The hand-over for `session`'s page: made, or refused, and logged without a secret. */
function handOver(deps: HandOverDeps, session: ApiSession, body: Fields | undefined): DaemonResponse {
  const app = appOf(body);
  const logged = app !== undefined && APP_SLUG_PATTERN.test(app) ? app : null;
  const refuse = (code: Refusal, reason: string): DaemonResponse => {
    deps.logger.info('cloud.direct_handover', { cal: session.cal, app: logged, outcome: code, reason });
    return refusalOf(code);
  };
  if (app === undefined) return refuse('bad_request', 'body');
  if (!APP_SLUG_PATTERN.test(app)) return refuse('no_api', 'no_api');
  const origin = deps.site.current;
  if (origin === undefined) return refuse('switch_off', 'unbound');
  const code = deps.codes.openingCode({ sid: session.sid, cal: session.cal, role: session.role, origin }, app);
  if (!code.ok) return refuse(code.code, code.reason);
  const proof = deps.proofs.issue(session.sid, app);
  if (!proof.ok) return refuse(proof.code, proof.reason);
  deps.logger.info('cloud.direct_handover', { cal: session.cal, app, outcome: 'given' });
  const given: DirectHandOver = {
    port: deps.port(),
    code: code.code,
    proof: proof.proof,
    secret: proof.secret,
    expiresInMs: OPENING_CODE_MS,
  };
  return {
    status: OK,
    head: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    text: JSON.stringify(given),
  };
}

/** The hand-over as one of the relay's own routes (ApiRelay's `own`, keyed {@link HAND_OVER_ROUTE}). */
export function handOverRoute(deps: HandOverDeps): OwnRoute {
  return ({ session, body }) => Promise.resolve(handOver(deps, session, body));
}

/**
 * Whether `target`, a relayed request's own, is the hand-over's path: a read for the website's access, since what it
 * gives reads only under `watch`. A target ApiRelay would not keep byte for byte is refused there whatever this says.
 */
export function isHandOver(method: string, target: string): boolean {
  return method === 'POST' && target.split('?')[0] === HAND_OVER_PATH;
}
