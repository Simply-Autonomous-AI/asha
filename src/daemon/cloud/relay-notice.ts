// The host's checks of what the cloud signs with the stage's relay key (Cloud Connect 2, the web plan's "Notices on the
// doorbell", "The relay token", R2, R19, R38): a doorbell notice (`ring` or `end`) and the tab's relay token, which the
// tab carries inside `open` and each heartbeat. Both are compact JWS objects, RS256 under a relay public key the mint
// gave this host (`POST /hosts/relay-token`'s `keys`), told apart by the header's `typ` and by the audience; each check
// refuses the other kind. The forms are `infra`'s `lib/relay-token.ts` (9cfc9df), read 2026-11-28:
//
// - header exactly `alg` `RS256`, `typ` and `kid`;
// - a notice: `typ` `sa-relay-notice+jwt`, claims `aud` `sa-relay-notice`, `knd`, `stg`, `acct`, `hst`, `iat`, `exp`
//   (30 seconds after `iat`) and `jti`; a `ring` adds `sid`, `cal`, `srol` and `tpk`, and `spur` `inference` when the mint
//   rang for a connector (Cloud Connect 6, the web plan cloud-connect-inference.md, R34); an `end` adds `scp`, and `cal` or
//   `sid` for those scopes;
// - a relay token: `typ` `sa-relay+jwt`, claims `aud` `sa-relay`, `rol`, `acct`, `hst`, `stg`, `iat`, `exp`, and `sid`
//   and `cal` for a `tab`;
// - a session proof (the security review's M1, 2026-11-30, infra `relay-token.ts`'s `signSessionProof`): `typ`
//   `sa-relay-proof+jwt`, claims exactly `aud` `sa-relay-proof`, `acct`, `hst`, `sid`, `cal`, `stg`, `iat` and `exp`,
//   those of the tab's token. The tab shows the host the proof and keeps the token, AppSync's credential, to itself:
//   AppSync refuses a proof, so a host cannot publish on `in` with what a tab showed it.
//
// The host acts on a notice only when every check holds and `acct` and `hst` are its own (R38); repeats of a `jti` or a
// `sid` are the session manager's to refuse, which keeps them. Every refusal is data (a reason, counted by the caller),
// never thrown: a notice from anywhere is untrusted input. Pure `node:crypto`: no I/O, no clock of its own.

import { createPublicKey, createVerify, type KeyObject } from 'node:crypto';

import { byCodeUnit } from '../../shared/order.js';
import { isPoint } from './relay-crypto.js';

const NOTICE_TYPE = 'sa-relay-notice+jwt';
const NOTICE_AUDIENCE = 'sa-relay-notice';
const TOKEN_TYPE = 'sa-relay+jwt';
const TOKEN_AUDIENCE = 'sa-relay';
/** The session proof (the security review's M1, 2026-11-30): what a tab shows a host in place of its relay token. */
const PROOF_TYPE = 'sa-relay-proof+jwt';
const PROOF_AUDIENCE = 'sa-relay-proof';
const ALGORITHM = 'RS256';
/** A notice lives 30 seconds after `iat`. */
const NOTICE_LIFETIME_SECONDS = 30;
/** The longest a `host` or `tab` token lives (R2); a stage's test accounts get less, which the host need not know. */
const TOKEN_LIFETIME_SECONDS = 300;
/** The clock skew allowed, as the cloud's verifiers allow it (Revocation). */
const SKEW_SECONDS = 5;
const MS_PER_SECOND = 1_000;
const SEGMENTS = 3;
const MIN_MODULUS_BITS = 2_048;
/**
 * A session role as a ring names it: a lower-case word. Matches `"owner"`; rejects `"Owner"` and `"a b"`.
 * https://regex101.com/?regex=%5E%5Ba-z%5D%7B1%2C16%7D%24&testString=owner
 */
const ROLE = /^[a-z]{1,16}$/;

/**
 * 40 lower-case hex characters: an `acct` or a `cal`. Matches 40 `"a"`s; rejects 39 and `"A"`.
 * https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B40%7D%24&testString=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
 */
const HEX40 = /^[0-9a-f]{40}$/;
/**
 * 32 lower-case hex characters: an `hst`, a `sid` or a `jti`. Matches 32 `"0"`s; rejects 31 and `"A"`.
 * https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B32%7D%24&testString=00000000000000000000000000000000
 */
const HEX32 = /^[0-9a-f]{32}$/;
/**
 * A compact JWS segment: base64url without padding. Matches `"eyJhIjoxfQ"`; rejects `"eyJ="` and `"a.b"`.
 * https://regex101.com/?regex=%5E%5BA-Za-z0-9_-%5D%2B%24&testString=eyJhIjoxfQ
 */
const SEGMENT = /^[A-Za-z0-9_-]+$/;

/** Why a notice or a token was refused, for the caller's counts. */
type SignedProblem =
  | 'malformed'
  | 'wrong-type'
  | 'unknown-key'
  | 'bad-signature'
  | 'wrong-audience'
  | 'wrong-stage'
  | 'bad-claims'
  | 'expired'
  | 'not-mine';

/** The relay public keys the mint gave, by `kid`: only RSA keys of 2,048 bits or more are kept. */
export type RelayKeys = ReadonlyMap<string, KeyObject>;

/** The mint's `keys` list made a key map; a key that is not an RSA public key of 2,048 bits or more throws. */
export function relayKeys(list: readonly { readonly kid: string; readonly publicKey: string }[]): RelayKeys {
  return new Map(
    list.map(({ kid, publicKey }) => {
      const key = createPublicKey(publicKey);
      if (key.asymmetricKeyType !== 'rsa' || (key.asymmetricKeyDetails?.modulusLength ?? 0) < MIN_MODULUS_BITS)
        throw new Error(`the relay public key ${kid} is not an RSA key of 2,048 bits or more`);
      return [kid, key] as const;
    }),
  );
}

type Claims = Readonly<Record<string, unknown>>;
/** A refusal, as data. */
export interface Refused {
  readonly problem: SignedProblem;
}

function refused(problem: SignedProblem): Refused {
  return { problem };
}

type Opened = { readonly claims: Claims } | Refused;

function decode(segment: string): Claims | undefined {
  if (!SEGMENT.test(segment)) return undefined;
  try {
    const value: unknown = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Claims) : undefined;
  } catch {
    return undefined;
  }
}

function exactly(value: Claims, names: readonly string[]): boolean {
  return Object.keys(value).sort(byCodeUnit).join(',') === [...names].sort(byCodeUnit).join(',');
}

/** The header and signature of one compact object, checked; its payload. */
function open(compact: string, typ: string, keys: RelayKeys): Opened {
  const parts = compact.split('.');
  if (parts.length !== SEGMENTS) return { problem: 'malformed' };
  const [encodedHeader = '', encodedPayload = '', signature = ''] = parts;
  const header = decode(encodedHeader);
  // Exactly three fields: a `jwk`, `jku`, `x5u` or any other is refused (R2).
  if (header === undefined || !exactly(header, ['alg', 'kid', 'typ'])) return { problem: 'malformed' };
  if (header['typ'] !== typ) return { problem: 'wrong-type' };
  if (header['alg'] !== ALGORITHM) return { problem: 'wrong-type' };
  const kid = header['kid'];
  const key = typeof kid === 'string' ? keys.get(kid) : undefined;
  if (key === undefined) return { problem: 'unknown-key' };
  if (!SEGMENT.test(signature)) return { problem: 'malformed' };
  const verified = createVerify('RSA-SHA256')
    .update(`${encodedHeader}.${encodedPayload}`, 'utf8')
    .verify(key, signature, 'base64url');
  if (!verified) return { problem: 'bad-signature' };
  const claims = decode(encodedPayload);
  return claims === undefined ? { problem: 'malformed' } : { claims };
}

function hex(claims: Claims, name: string, pattern: RegExp): string | undefined {
  const value = claims[name];
  return typeof value === 'string' && pattern.test(value) ? value : undefined;
}

/** `iat` and `exp`, whole seconds, within their life; `expired` past `exp` and its skew. */
function times(claims: Claims, nowMs: number, life: (seconds: number) => boolean): { readonly exp: number } | Refused {
  const { iat, exp } = claims;
  if (typeof iat !== 'number' || typeof exp !== 'number' || !Number.isInteger(iat) || !Number.isInteger(exp))
    return refused('bad-claims');
  if (!life(exp - iat)) return refused('bad-claims');
  const now = Math.floor(nowMs / MS_PER_SECOND);
  if (iat > now + SKEW_SECONDS) return refused('bad-claims');
  return exp + SKEW_SECONDS <= now ? refused('expired') : { exp };
}

/** What a host knows itself as, from the mint's answer: its stage, `acct` and `hst`. */
export interface Own {
  readonly stage: RelayStageName;
  readonly acct: string;
  readonly hst: string;
}

type RelayStageName = 'beta' | 'prod';

const NOTICE_COMMON = ['aud', 'knd', 'stg', 'acct', 'hst', 'iat', 'exp', 'jti'] as const;

export interface Ring {
  readonly knd: 'ring';
  readonly jti: string;
  readonly sid: string;
  readonly cal: string;
  /** `owner` in this project; a later project's roles are read and left to the session manager (R16). */
  readonly srol: string;
  /** The tab's 65-byte ECDH public point. */
  readonly tpk: Buffer;
  readonly exp: number;
  /**
   * Cloud Connect 6 (the web plan cloud-connect-inference.md, R34, R36): `inference` when the mint rang for a
   * connector, whose session then carries only the inference kinds; absent for every other ring.
   */
  readonly spur?: 'inference';
}

type EndScope =
  | { readonly scp: 'all' }
  | { readonly scp: 'cal'; readonly cal: string }
  | { readonly scp: 'sid'; readonly sid: string };
export type End = { readonly knd: 'end'; readonly jti: string; readonly exp: number } & EndScope;

export type Notice = Ring | End;

/** A checked notice's `iat`, in whole seconds: its `exp` less the 30 seconds every notice lives (CC5's R44). */
export function noticeIat(notice: { readonly exp: number }): number {
  return notice.exp - NOTICE_LIFETIME_SECONDS;
}

function ringOf(claims: Claims, jti: string, exp: number): Ring | Refused {
  const spur = claims['spur'];
  const keys = [...NOTICE_COMMON, 'sid', 'cal', 'srol', 'tpk', ...(spur === undefined ? [] : ['spur'])];
  if (!exactly(claims, keys) || (spur !== undefined && spur !== 'inference')) return refused('bad-claims');
  const sid = hex(claims, 'sid', HEX32);
  const cal = hex(claims, 'cal', HEX40);
  const srol = claims['srol'];
  const tpk = claims['tpk'];
  const point = typeof tpk === 'string' && SEGMENT.test(tpk) ? Buffer.from(tpk, 'base64url') : undefined;
  if (sid === undefined || cal === undefined || typeof srol !== 'string' || !ROLE.test(srol))
    return refused('bad-claims');
  if (point === undefined || point.toString('base64url') !== tpk || !isPoint(point)) return refused('bad-claims');
  return { knd: 'ring', jti, sid, cal, srol, tpk: point, exp, ...(spur === undefined ? {} : { spur }) };
}

function endOf(claims: Claims, jti: string, exp: number): End | Refused {
  const scp = claims['scp'];
  if (scp === 'all')
    return exactly(claims, [...NOTICE_COMMON, 'scp']) ? { knd: 'end', jti, exp, scp } : refused('bad-claims');
  const cal = hex(claims, 'cal', HEX40);
  if (scp === 'cal')
    return exactly(claims, [...NOTICE_COMMON, 'scp', 'cal']) && cal !== undefined
      ? { knd: 'end', jti, exp, scp, cal }
      : refused('bad-claims');
  const sid = hex(claims, 'sid', HEX32);
  if (scp === 'sid')
    return exactly(claims, [...NOTICE_COMMON, 'scp', 'sid']) && sid !== undefined
      ? { knd: 'end', jti, exp, scp, sid }
      : refused('bad-claims');
  return refused('bad-claims');
}

/**
 * A doorbell notice, checked as R38 says: signed by a relay key the mint gave, of the notice's type, audience and
 * stage, unexpired, and naming this host's own `acct` and `hst`. A notice of any kind but `ring` and `end` is refused
 * (R42). The notice, or why it was refused.
 */
export function checkNotice(notice: unknown, keys: RelayKeys, own: Own, nowMs: number): Notice | Refused {
  if (typeof notice !== 'string') return refused('malformed');
  const opened = open(notice, NOTICE_TYPE, keys);
  if ('problem' in opened) return opened;
  const { claims } = opened;
  if (claims['aud'] !== NOTICE_AUDIENCE) return refused('wrong-audience');
  if (claims['stg'] !== own.stage) return refused('wrong-stage');
  const acct = hex(claims, 'acct', HEX40);
  const hst = hex(claims, 'hst', HEX32);
  const jti = hex(claims, 'jti', HEX32);
  if (acct === undefined || hst === undefined || jti === undefined) return refused('bad-claims');
  const when = times(claims, nowMs, (life) => life === NOTICE_LIFETIME_SECONDS);
  if ('problem' in when) return when;
  if (acct !== own.acct || hst !== own.hst) return refused('not-mine');
  if (claims['knd'] === 'ring') return ringOf(claims, jti, when.exp);
  if (claims['knd'] === 'end') return endOf(claims, jti, when.exp);
  return refused('bad-claims');
}

/** The session a tab token must be for (R19): this host's, and the session's own `sid` and `cal`. */
export interface TabSession extends Own {
  readonly sid: string;
  readonly cal: string;
}

const TAB_CLAIMS = ['aud', 'rol', 'acct', 'hst', 'stg', 'iat', 'exp', 'sid', 'cal'] as const;

/**
 * A tab's relay token from `open` or a heartbeat, as tabs sent it before M1, checked as R19 says: it verifies under the relay public keys, has
 * `rol` `tab`, the session's `acct`, `hst`, `sid` and `cal`, and has not expired. Its expiry in whole seconds, or why it
 * was refused.
 */
export function checkRelayTabToken(
  token: string,
  keys: RelayKeys,
  session: TabSession,
  nowMs: number,
): { readonly exp: number } | Refused {
  const opened = open(token, TOKEN_TYPE, keys);
  if ('problem' in opened) return opened;
  const { claims } = opened;
  if (claims['aud'] !== TOKEN_AUDIENCE) return refused('wrong-audience');
  if (claims['rol'] !== 'tab' || !exactly(claims, TAB_CLAIMS)) return refused('bad-claims');
  if (claims['stg'] !== session.stage) return refused('wrong-stage');
  const when = times(claims, nowMs, (life) => life > 0 && life <= TOKEN_LIFETIME_SECONDS);
  if ('problem' in when) return when;
  const mine =
    claims['acct'] === session.acct &&
    claims['hst'] === session.hst &&
    claims['sid'] === session.sid &&
    claims['cal'] === session.cal;
  return mine ? when : refused('not-mine');
}

const PROOF_CLAIMS = ['aud', 'acct', 'hst', 'sid', 'cal', 'stg', 'iat', 'exp'] as const;

/**
 * A tab's session proof from `open` or a heartbeat (M1), checked as R19 checks a tab token: it verifies under the relay
 * public keys, carries exactly its claims, the session's `acct`, `hst`, `sid` and `cal`, and has not expired. Its
 * expiry in whole seconds, or why it was refused.
 */
export function checkSessionProof(
  proof: string,
  keys: RelayKeys,
  session: TabSession,
  nowMs: number,
): { readonly exp: number } | Refused {
  const opened = open(proof, PROOF_TYPE, keys);
  if ('problem' in opened) return opened;
  const { claims } = opened;
  if (claims['aud'] !== PROOF_AUDIENCE) return refused('wrong-audience');
  if (!exactly(claims, PROOF_CLAIMS)) return refused('bad-claims');
  if (claims['stg'] !== session.stage) return refused('wrong-stage');
  const when = times(claims, nowMs, (life) => life > 0 && life <= TOKEN_LIFETIME_SECONDS);
  if ('problem' in when) return when;
  const mine =
    claims['acct'] === session.acct &&
    claims['hst'] === session.hst &&
    claims['sid'] === session.sid &&
    claims['cal'] === session.cal;
  return mine ? when : refused('not-mine');
}

/**
 * The `exp` a proof or token claims, read without checking it, for the log alone: what the session manager says of one
 * it refused (the stage run stg-mxsrrnb1-a03c87, 2026-12-18). Null when it has no payload or no whole-number `exp`.
 */
export function claimedExp(shown: string): number | null {
  const parts = shown.split('.');
  const claims = parts.length === SEGMENTS ? decode(parts[1] ?? '') : undefined;
  const exp = claims?.['exp'];
  return typeof exp === 'number' && Number.isSafeInteger(exp) ? exp : null;
}

/**
 * What a tab shows in `open` or a heartbeat (R19), as the session manager checks it: a session proof (M1), or, until
 * every tab and connector sends one, the tab's relay token as before (harness debt D316). Taking the token harms
 * nothing here; the defect was the tab's handing it over, which the website and the connector stop.
 */
export function checkTabToken(
  shown: string,
  keys: RelayKeys,
  session: TabSession,
  nowMs: number,
): { readonly exp: number } | Refused {
  const proof = checkSessionProof(shown, keys, session, nowMs);
  if (!('problem' in proof) || proof.problem !== 'wrong-type') return proof;
  return checkRelayTabToken(shown, keys, session, nowMs);
}
