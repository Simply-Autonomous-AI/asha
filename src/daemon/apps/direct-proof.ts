// How the daemon proves to a page that it is the same server (docs/plans/chat.md, design 5.8a),
// before the page sends it anything secret. The hand-over gives the page a proof (a public id, 32 hex) and a secret
// (256 random bits) through the sealed session. The page asks the local address, with no credential, for the answer to
// a challenge of its own: an HMAC-SHA-256 under the secret of a message that holds the proof, the challenge, the
// website's origin and the port the page called, so that another program on the port, another website, or another
// daemon on the same Mac cannot give it. A page that gets any other answer sends nothing more to that port.
//
// A proof the daemon does not know (never issued, replaced, or its session ended) is answered in the same shape and
// with the same work, under a key of this process's own, so the answer itself tells a caller nothing of which proofs
// are live. The limit below does: once the asks that name no proof held have had their 60 in a minute, a proof still
// held is answered and one that is not is refused 429, so a caller with no `Origin` or the website's can learn whether
// a proof is still held. That is kept (R131): a proof is a public id, and the limit is what keeps a flood of unknown
// asks from costing the page its answers. A proof is looked up by its digest and its secret is held only inside a key object, never as a string, so a
// secret appears in no field, no JSON form, no inspection and no error. The daemon answers at most 60 asks a minute
// for each proof it holds, and 60 more for every ask that names none it holds (an unknown proof, or an ask that is not
// well formed): an ask is put to its proof before any limit is charged, so no flood of unknown or malformed asks, from
// any program or website, costs a proof the page holds one answer, and a proof is 128 random bits, so a program that was
// not given it cannot guess it to spend its share. The route calls `answer` only for a request that passed its Host and Origin checks. A session at
// its own limit of proofs ends its own proof used longest ago for a new one, and never another session's. The clock and
// the randomness are injected (PRINCIPLES §10).

import { createHash, createHmac, createSecretKey, type KeyObject } from 'node:crypto';

import { present } from '../../shared/assert-present.js';
import { EndedSessions, SESSIONS, SLUGS_PER_SESSION, isSessionId, isWebOrigin } from './session-keys.js';

/** The proofs one session may hold: one for each of its applications. */
export const PROOFS_PER_SESSION = SLUGS_PER_SESSION;

/** The proofs held at most: 8 sessions x 4 proofs, so a session at its own limit never takes another's room. */
export const MAX_PROOFS = SESSIONS * PROOFS_PER_SESSION;

/** The asks answered in one minute, for each proof held and for all asks that name none. */
const ASKS_PER_MINUTE = 60;

const WINDOW_MS = 60_000;

/** The bytes of randomness in a proof's secret and in the key for unknown proofs: 256 bits. */
const SECRET_BYTES = 32;

/** The bytes of randomness in a proof: 128 bits. */
const PROOF_BYTES = 16;

const PORT_LOWEST = 1;
const PORT_HIGHEST = 65_535;

/** The line that starts the message, so that no other use of an HMAC under the same secret can be mistaken for it. */
const MESSAGE_START = 'asha-direct-proof/1\n';

/**
 * A secret or a challenge: 64 lowercase hex digits. Matches `a1` repeated 32 times; rejects the same in capitals and
 * `a1` repeated 31 times.
 * https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B64%7D%24&testString=a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1
 */
const HEX_64 = /^[0-9a-f]{64}$/;

/**
 * A proof: 32 lowercase hex digits. Matches `a1` repeated 16 times; rejects the same in capitals and a secret's 64.
 * https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B32%7D%24&testString=a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1
 */
const HEX_32 = /^[0-9a-f]{32}$/;

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Whether a proof, challenge, origin and port are what the message takes: the first thing refused, before any work. */
function askProblem(proof: unknown, challenge: unknown, origin: unknown, port: unknown): string | undefined {
  if (typeof proof !== 'string' || !HEX_32.test(proof)) return 'the proof is not 32 lowercase hex characters';
  if (typeof challenge !== 'string' || !HEX_64.test(challenge))
    return 'the challenge is not 64 lowercase hex characters';
  if (typeof origin !== 'string' || !isWebOrigin(origin)) return 'the origin is not a web origin';
  if (typeof port !== 'number' || !Number.isInteger(port) || port < PORT_LOWEST || port > PORT_HIGHEST)
    return `the port is not a whole number from ${String(PORT_LOWEST)} to ${String(PORT_HIGHEST)}`;
  return undefined;
}

/** The answer to a challenge under `key`: lowercase hex of the HMAC-SHA-256 of the message the vectors file gives. */
function hmacHex(key: KeyObject | Buffer, proof: string, challenge: string, origin: string, port: number): string {
  return createHmac('sha256', key)
    .update(`${MESSAGE_START}${proof}\n${challenge}\n${origin}\n${String(port)}`, 'utf8')
    .digest('hex');
}

/**
 * The answer to a challenge, as the page works it out and as the daemon gives it (docs/plans/chat.md, design 5.8a):
 * `secret` is 64 lowercase hex digits (the 32 bytes of the key), `proof` 32, `challenge` 64, `origin` the website's
 * origin as a browser writes it, `port` a whole number from 1 to 65,535. The message is
 * `"asha-direct-proof/1\n" + proof + "\n" + challenge + "\n" + origin + "\n" + port`, so no field can end where another
 * begins. Anything else throws a `RangeError` naming the field and never its value, before any work is done.
 */
export function answerOf(secret: string, proof: string, challenge: string, origin: string, port: number): string {
  if (!HEX_64.test(secret)) throw new RangeError('the secret is not 64 lowercase hex characters');
  const problem = askProblem(proof, challenge, origin, port);
  if (problem !== undefined) throw new RangeError(problem);
  return hmacHex(Buffer.from(secret, 'hex'), proof, challenge, origin, port);
}

export interface DirectProofsDeps {
  /** Milliseconds now: the clock the rate is counted on. */
  readonly now: () => number;
  /** `bytes` random bytes from a cryptographic source (`randomBytes`). */
  readonly random: (bytes: number) => Buffer;
}

/** A proof made for the hand-over: the page is given both once, and the daemon keeps the secret in a key object. */
export type IssuedProof =
  | { readonly ok: true; readonly proof: string; readonly secret: string }
  | { readonly ok: false; readonly code: 'busy'; readonly reason: 'session_ended' | 'store_full' };

/** What a page asks: the proof it was given, its own challenge, the website's origin, and the port it called. */
export interface ProofAsk {
  readonly proof: string;
  readonly challenge: string;
  readonly origin: string;
  readonly port: number;
}

/**
 * What the daemon says to an ask: the answer; `limited`, with how long until a place is free (the route answers 429
 * with `retry-after`) and a `reason` for the log alone, which must not reach the page, for it says whether the proof
 * is held; or `malformed`, for an ask the route should have refused (400) and that no answer was worked out for.
 */
export type ProofAnswer =
  | { readonly kind: 'answer'; readonly answer: string }
  | { readonly kind: 'limited'; readonly retryAfterMs: number; readonly reason: 'proof_limit' | 'shared_limit' }
  | { readonly kind: 'malformed' };

/** The asks answered in the last minute by one limit: when each was made, oldest first. */
class AskRate {
  private asks: readonly number[] = [];

  /**
   * How long until an ask would be answered, or undefined when it is, and then the ask is counted. A place taken at a
   * moment is free from 60,000 ms later, not before; a clock that has gone back cannot say how long is left, so the
   * count begins again.
   */
  charge(now: number): number | undefined {
    const last = this.asks.at(-1);
    const fresh = last !== undefined && now < last ? [] : this.asks.filter((at) => now - at < WINDOW_MS);
    if (fresh.length >= ASKS_PER_MINUTE) {
      this.asks = fresh;
      return present(fresh[0], 'the oldest ask of the minute') + WINDOW_MS - now;
    }
    this.asks = [...fresh, now];
    return undefined;
  }
}

/** A proof held: whose it is, the key it answers under, its own limit, and when it was last issued or answered. */
interface HeldProof {
  readonly sid: string;
  readonly slug: string;
  readonly key: KeyObject;
  readonly rate: AskRate;
  usedAt: number;
}

/**
 * The proofs of the signed-in website sessions of one daemon: one for each session and application, kept until the
 * session ends or the next hand-over for the same application replaces it. A session at its own limit ends its own
 * proof used longest ago; the store never ends one session's proof to make room for another's: a full store refuses
 * (`busy`).
 */
export class DirectProofs {
  /** By digest of the proof. */
  private readonly proofs = new Map<string, HeldProof>();
  private readonly ended = new EndedSessions();
  /** What an unknown proof is answered under: made with this process and held nowhere else. */
  private readonly unknownKey: KeyObject;
  /** The limit of the asks that name no proof held: unknown proofs and asks that are not well formed. */
  private readonly shared = new AskRate();
  /** Counts the issuings and answers of proofs, so that which was used longest ago does not depend on the clock. */
  private uses = 0;

  constructor(private readonly deps: DirectProofsDeps) {
    this.unknownKey = createSecretKey(Buffer.from(this.draw(SECRET_BYTES), 'hex'));
  }

  /** `bytes` random bytes as hex; a source that gives fewer is broken, and its output is not used (PRINCIPLES §9). */
  private draw(bytes: number): string {
    const drawn = this.deps.random(bytes);
    if (drawn.length !== bytes)
      throw new Error(`asked for ${String(bytes)} random bytes and got ${String(drawn.length)}`);
    return drawn.toString('hex');
  }

  /** How many proofs are held now. */
  count(): number {
    return this.proofs.size;
  }

  /**
   * A new proof and secret for the session `sid` and the application `slug`, given here once; the one the session
   * held for that application, if any, is replaced and answers as an unknown proof from now on. The caller has
   * checked that the application has an API. A session already holding {@link PROOFS_PER_SESSION} proofs ends its own
   * used longest ago, an issuing or an answer being a use. Refused as `busy` when the session has ended, or the store
   * already holds {@link MAX_PROOFS}.
   */
  issue(sid: string, slug: string): IssuedProof {
    if (!isSessionId(sid)) throw new Error('a session id is not 32 lowercase hex characters');
    if (slug === '') throw new Error('an application name is empty');
    const proof = this.draw(PROOF_BYTES);
    const secret = this.draw(SECRET_BYTES);
    const digest = sha256(proof);
    if (this.proofs.has(digest)) throw new Error('the random source repeated a proof');
    // The random source ran inside this call and may have ended the session: look at it only now.
    if (this.ended.has(sid)) return { ok: false, code: 'busy', reason: 'session_ended' };
    const replaced = [...this.proofs.entries()].find(([, held]) => held.sid === sid && held.slug === slug)?.[0];
    const own = [...this.proofs.entries()].filter(([each, held]) => held.sid === sid && each !== replaced);
    const [oldest] = own.toSorted(([, first], [, second]) => first.usedAt - second.usedAt);
    const victim = own.length >= PROOFS_PER_SESSION ? oldest?.[0] : undefined;
    const freed = (replaced === undefined ? 0 : 1) + (victim === undefined ? 0 : 1);
    if (this.proofs.size - freed >= MAX_PROOFS) return { ok: false, code: 'busy', reason: 'store_full' };
    [replaced, victim].forEach((each) => {
      if (each !== undefined) this.proofs.delete(each);
    });
    this.uses += 1;
    this.proofs.set(digest, {
      sid,
      slug,
      key: createSecretKey(Buffer.from(secret, 'hex')),
      rate: new AskRate(),
      usedAt: this.uses,
    });
    return { ok: true, proof, secret };
  }

  /**
   * The answer to a page's ask. The ask is put to its proof first, by the digest of the proof (nothing is looked up by
   * the proof itself), and charged to that proof's own limit of {@link ASKS_PER_MINUTE} a minute; an ask that names no
   * proof held, whether the proof is unknown or the ask is not well formed, is charged to the one limit all such asks
   * share. An ask refused for the rate is not counted, so asking on does not lengthen the wait. A proof that is
   * unknown is answered under a key of the process's own, with the same work as a known one; an ask with a proof that
   * is held and a field that is not well formed is `malformed`, and no answer is worked out for it.
   */
  answer(ask: ProofAsk): ProofAnswer {
    const now = this.deps.now();
    const held =
      typeof ask.proof === 'string' && HEX_32.test(ask.proof) ? this.proofs.get(sha256(ask.proof)) : undefined;
    const wait = (held?.rate ?? this.shared).charge(now);
    if (wait !== undefined)
      return { kind: 'limited', retryAfterMs: wait, reason: held === undefined ? 'shared_limit' : 'proof_limit' };
    if (askProblem(ask.proof, ask.challenge, ask.origin, ask.port) !== undefined) return { kind: 'malformed' };
    if (held !== undefined) {
      this.uses += 1;
      held.usedAt = this.uses;
    }
    return {
      kind: 'answer',
      answer: hmacHex(held?.key ?? this.unknownKey, ask.proof, ask.challenge, ask.origin, ask.port),
    };
  }

  /** Forgets the proofs of the session `sid`, and refuses to make another for it from now on: the session has ended. */
  endSession(sid: string): void {
    this.ended.add(sid);
    [...this.proofs.entries()].forEach(([digest, held]) => {
      if (held.sid === sid) this.proofs.delete(digest);
    });
  }

  /** Forgets every proof: the apps switch is off, the mode is, or the daemon stops. A live session may be given one again. */
  endAll(): void {
    this.proofs.clear();
  }
}
