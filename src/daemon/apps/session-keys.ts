// The keys of a signed-in website session (docs/plans/chat.md, Part 2; design 5.5 and 5.8a). A session
// has, for each application with an API, at most two keys of one kind and two different secrets: a relay key
// (`origin: null`), whose secret only the relay holds and which a request carrying an `Origin` header never opens, and
// a page key (`origin` the website's exact origin), made from a one-time opening code the hand-over gives the page and
// which a request without that `Origin` never opens. Both end together with the session, which is what the website's
// removing a share, `asha --cloud apps off` and a closed tab have in common. The user of a key is the store's to work
// out, with `userOfSession`, from the session's role and account: no caller gives one.
//
// This is a store of its own, apart from the local keys of keys.ts, and it never ends one session's key to make room
// for another's: a full store refuses (`busy`). The numbers are the relay's own arithmetic, so that a session cannot
// fill the store against another and the owner's session always has room: the relay holds 8 sessions at most (the
// eighth is the owner's; relay-sessions.ts, MAX_SESSIONS), a session holds the keys of 4 applications (a relay key and
// a page key each, so 8), and at most 4 opening codes: 8 x 8 = 64 keys and 8 x 4 = 32 codes in all, so a session at its
// own limit has taken nothing that belongs to another. A session at its own limit that asks for a key of a new
// application ends its own application used longest ago (both its keys together) and never another session's, so a
// tab that goes on to a fifth application is not refused for good. An application with a listener, a stream or a call
// running under one of its keys, is never the one: it is the longest-ago of those without one that ends, and when
// every other application has a listener the ask is refused `busy`, a wait that ends when a stream does.
//
// Only SHA-256 digests of codes and secrets are held, and a secret is looked up by its digest, so nothing this object
// holds can be presented as a code or a key and how long a lookup takes says nothing of how near a guess came. A
// session that has ended is remembered (the last 256), so that a call already in hand for it cannot make a key after
// the end. A time that is before the making of a code or a key, because the clock was set back, is refused as one
// that is over. A listener that throws is reported to the `onError` the daemon gives, once all the listeners have run,
// and is never thrown at the caller (PRINCIPLES §11). The clock, the randomness, the timers and whether an
// application has an API are injected (PRINCIPLES §10), so the logic runs with no daemon and no test waits.

import { createHash } from 'node:crypto';

import { present } from '../../shared/assert-present.js';
import type { Role } from '../cloud/channel-content.js';
import { userOfSession } from '../cloud/session-user.js';
import { APP_KEY_MS, OPENING_CODE_MS, type AppKey, type KeySession } from './keys.js';

/** The sessions a host holds at most (relay-sessions.ts, MAX_SESSIONS; a test holds the two equal). */
export const SESSIONS = 8;

/** The applications a session may hold keys, codes and proofs for at once. */
export const SLUGS_PER_SESSION = 4;

/** The kinds of key an application has in one session: a relay key and a page key. */
const KEYS_PER_SLUG = 2;

/** The keys one session may hold: 4 applications x 2 kinds. */
export const KEYS_PER_SESSION = SLUGS_PER_SESSION * KEYS_PER_SLUG;

/** The keys held at most: 8 sessions x 8 keys, so a session at its own limit never takes another's room. */
export const MAX_SESSION_KEYS = SESSIONS * KEYS_PER_SESSION;

/** The opening codes one session may hold: one for each of its applications (a new one replaces the old). */
const CODES_PER_SESSION = SLUGS_PER_SESSION;

/** The opening codes held at most: 8 sessions x 4 codes. */
export const MAX_SESSION_CODES = SESSIONS * CODES_PER_SESSION;

/** The ended sessions remembered: 32 times the 8 a host holds, far more than any call in hand can still be tied to. */
export const ENDED_REMEMBERED = 256;

/** The bytes of randomness in a code and in a key's secret: 256 bits. */
const SECRET_BYTES = 32;

/** The bytes of randomness in a key's id: 128 bits, drawn on their own so the id says nothing of the secret. */
const ID_BYTES = 16;

/**
 * A session's id, as the relay makes it: 32 lowercase hex digits. Matches `a1` repeated 16 times; rejects the same in
 * capitals and `a1` repeated 15 times.
 * https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B32%7D%24&testString=a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1
 */
const SESSION_ID = /^[0-9a-f]{32}$/;

/**
 * An account's `cal`, as the relay's ring carries it: 40 lowercase hex digits. Matches `a1` repeated 20 times; rejects
 * the same in capitals and `a1` repeated 19 times.
 * https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B40%7D%24&testString=a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1
 */
const CAL = /^[0-9a-f]{40}$/;

/** Whether `text` is a session's id. */
export function isSessionId(text: string): boolean {
  return SESSION_ID.test(text);
}

/**
 * Whether `text` is an origin as a browser writes it, of a web page: `https` or `http`, a host, a port only when it is
 * not the scheme's own, and nothing else. The literal `null` of a sandboxed page, a path, capitals, a space and any
 * other scheme are not.
 */
export function isWebOrigin(text: string): boolean {
  if (!URL.canParse(text)) return false;
  const url = new URL(text);
  return (url.protocol === 'https:' || url.protocol === 'http:') && url.origin === text;
}

/**
 * The session a key is made for: its id, its account's `cal`, its role (which, with the `cal`, decides the user), and
 * the origin its page key is tied to, or none for the relay's own key. The key carries the session without the role.
 */
export interface SessionBinding extends KeySession {
  readonly role: Role;
}

/**
 * Why nothing is made, for the log alone: a caller acts on `code` and must neither branch on `reason` nor send it to a
 * page. The reasons of `busy` are the session having ended, the store being emptied, a limit that is full, and a session
 * at its own limit with nothing of its own it may end for room: every other application has a listener (a stream or a
 * call is running under it), or it holds no other application at all.
 */
type RefusalReason =
  | 'no_api'
  | 'session_ended'
  | 'closing'
  | 'session_codes_full'
  | 'store_keys_full'
  | 'store_codes_full'
  | 'session_keys_busy'
  | 'session_keys_one_application';

/** Why a code does not trade, for the log alone (never to the page, which is told `invalid` and no more). */
type InvalidReason = 'no_such_code' | 'code_expired' | 'clock_set_back' | 'wrong_origin' | 'session_ended';

/** A key or a code that is not made: `no_api`, the application has no API; `busy`, there is no room now. */
interface Refused {
  readonly ok: false;
  readonly code: 'busy' | 'no_api';
  readonly reason: RefusalReason;
}

/** A key made, with its secret, given here once; or why not. */
export type Issued = { readonly ok: true; readonly secret: string; readonly key: AppKey } | Refused;

/** An opening code made, given here once; or why not. */
export type OpenedCode = { readonly ok: true; readonly code: string } | Refused;

/**
 * A code traded for a page key, with its secret, given here once; or why not. `invalid` is every way a code fails to
 * be one (unknown, spent, late, a clock set back, another origin, its session ended) and says nothing of which to the
 * page; `busy`, there is no room. A code is spent by every try, `busy` too: the page asks for a new one (the hand-over
 * again), which works once there is room.
 */
export type Traded =
  | { readonly ok: true; readonly secret: string; readonly key: AppKey }
  | { readonly ok: false; readonly code: 'invalid'; readonly reason: InvalidReason }
  | { readonly ok: false; readonly code: 'busy'; readonly reason: RefusalReason };

export interface SessionKeysDeps {
  /** Milliseconds now, from a clock that keeps counting while the Mac sleeps (`Date.now`); the timers do not. */
  readonly now: () => number;
  /** `bytes` random bytes from a cryptographic source (`randomBytes`). */
  readonly random: (bytes: number) => Buffer;
  /** Runs `run` once, `ms` from now; the function it returns cancels it. */
  readonly setTimer: (ms: number, run: () => void) => () => void;
  /** Where the error of a listener that threw goes (the daemon's logging facade); it must not throw itself. */
  readonly onError: (error: unknown) => void;
  /** Whether the application `slug` has an API; a key, a code or a proof is made for no other. */
  readonly hasApi: (slug: string) => boolean;
  /** This Mac's account as a user id: the user of the owner's session, on an application with an API. */
  readonly loginUser: string;
}

/** An opening code, kept under its digest until it is traded or it ends. */
interface HeldCode {
  /** The session, as the key will have it: the role is not here, for the user is already worked out. */
  readonly binding: KeySession;
  readonly slug: string;
  readonly user: string;
  /** The time the code was made, and the time it ends: it works from one to the other, the first included. */
  readonly madeAt: number;
  readonly expiresAt: number;
}

/** A key, kept under its id and its secret's digest, with those who asked to hear of its end. */
interface HeldKey {
  readonly key: AppKey;
  readonly session: KeySession;
  /** What makes a key the same key made again: its session, application and origin. */
  readonly slot: string;
  readonly digest: string;
  readonly listeners: Set<() => void>;
  readonly cancelTimer: () => void;
  /** The time the key was made: a clock that now says earlier has been set back, and the key is over. */
  readonly madeAt: number;
  /** When the key was last made or found, in the order of a counter and not of the clock: which application is oldest. */
  usedAt: number;
}

/** Why no key can be made now, for the reasons that belong to a key and not to a code. */
type KeyRefusal =
  'session_ended' | 'closing' | 'store_keys_full' | 'session_keys_busy' | 'session_keys_one_application';

/** What `make` gives: a key, or why there is none. */
type Made =
  | { readonly ok: true; readonly secret: string; readonly key: AppKey }
  | { readonly ok: false; readonly reason: KeyRefusal };

/** What `room` says of a key about to be made: why not, or the keys that end to make room for it. */
type Room = { readonly refused: KeyRefusal } | { readonly ends: readonly HeldKey[] };

/** A code that does not trade, with the reason the log reads. */
const invalid = (reason: InvalidReason): Traded => ({ ok: false, code: 'invalid', reason });

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** The slot a key takes: one key of a kind for a session and an application, whoever the user. */
function slotOf(binding: KeySession, slug: string): string {
  return JSON.stringify([binding.sid, slug, binding.origin]);
}

/** The roles a session has, as the relay's ring gives them. */
const ROLES: readonly string[] = ['owner', 'operator'];

/** Throws, naming the field and never its value, when `binding` or `slug` is not what the relay gives. */
function checkAsk(binding: SessionBinding, slug: string): void {
  if (!SESSION_ID.test(binding.sid)) throw new Error('a session id is not 32 lowercase hex characters');
  if (!CAL.test(binding.cal)) throw new Error('a session cal is not 40 lowercase hex characters');
  if (!ROLES.includes(binding.role)) throw new Error('a session role is not owner or operator');
  if (binding.origin !== null && !isWebOrigin(binding.origin)) throw new Error('an origin is not a web origin');
  if (slug === '') throw new Error('an application name is empty');
}

/** The sessions that have ended, the newest {@link ENDED_REMEMBERED} of them: a bound on what a store remembers. */
export class EndedSessions {
  private readonly sids = new Set<string>();

  /** Remembers that `sid` has ended, and forgets the oldest ended session beyond the bound. */
  add(sid: string): void {
    this.sids.delete(sid);
    this.sids.add(sid);
    if (this.sids.size > ENDED_REMEMBERED)
      this.sids.delete(present(this.sids.values().next().value, 'the oldest ended session'));
  }

  has(sid: string): boolean {
    return this.sids.has(sid);
  }
}

/**
 * The opening codes and keys of the signed-in website sessions of one daemon. Each of `now`, `random`, `setTimer` and
 * `hasApi` is read as it is needed; everything lives in memory only.
 */
export class SessionKeys {
  /** By id, oldest first. */
  private readonly keys = new Map<string, HeldKey>();
  /** By digest of the secret. Holds the same entries as {@link keys}. */
  private readonly byDigest = new Map<string, HeldKey>();
  /** By slot. Holds the same entries as {@link keys}. */
  private readonly bySlot = new Map<string, HeldKey>();
  /** By digest of the code, oldest first. A code has no timer: the clock refuses it, and the limits bound the rest. */
  private readonly codes = new Map<string, HeldCode>();
  private readonly ended = new EndedSessions();
  /** More than 0 while {@link endAll} runs its listeners: nothing is made then, so nothing outlives the end. */
  private closing = 0;
  /** Counts the makings and findings of keys: which application was used longest ago is read from this, never from the clock. */
  private uses = 0;

  constructor(private readonly deps: SessionKeysDeps) {
    if (deps.loginUser === '') throw new Error('the login user is empty');
  }

  /** The user of the session on an application with an API: this Mac's account for the owner, the account's id for an operator. */
  private userOf(binding: SessionBinding): string {
    return present(
      userOfSession(
        { role: binding.role, cal: binding.cal },
        { loginUser: this.deps.loginUser, stored: undefined, api: true },
      ),
      'the user of a session on an application with an API',
    );
  }

  /** `bytes` random bytes as hex; a source that gives fewer is broken, and its output is not used (PRINCIPLES §9). */
  private draw(bytes: number): string {
    const drawn = this.deps.random(bytes);
    if (drawn.length !== bytes)
      throw new Error(`asked for ${String(bytes)} random bytes and got ${String(drawn.length)}`);
    return drawn.toString('hex');
  }

  /** How many keys and codes are held now. */
  counts(): { readonly keys: number; readonly codes: number } {
    return { keys: this.keys.size, codes: this.codes.size };
  }

  /** Whether the key `id` is held here and has not ended: how a view over this store and the local one knows whose it is. */
  holds(id: string): boolean {
    return this.keys.has(id);
  }

  /**
   * A relay key for the session and `slug`, for the user the session is on an application with an API: the secret is
   * given here once, and the relay holds it. It has no origin. A key already held for the same session and application
   * replaces it (its listeners are told, once); a session already holding {@link KEYS_PER_SESSION} keys ends its own
   * application used longest ago, both keys, to make room, among those with no listener (one with a listener is never
   * ended for room). Refused as `no_api` for an application without an API, and as `busy` when the session has ended,
   * the store is being emptied, the store already holds {@link MAX_SESSION_KEYS} keys (none of another session's is
   * ended for it), or the session is at its limit with every other application listened to, or holding no other. It
   * throws for none of these.
   */
  issue(binding: SessionBinding, slug: string): Issued {
    checkAsk(binding, slug);
    if (binding.origin !== null) throw new Error('a relay key has no origin');
    const blocked = this.blocked(binding.sid);
    if (blocked !== undefined) return { ok: false, code: 'busy', reason: blocked };
    if (!this.deps.hasApi(slug)) return { ok: false, code: 'no_api', reason: 'no_api' };
    const made = this.make(binding, slug, this.userOf(binding));
    return made.ok ? made : { ok: false, code: 'busy', reason: made.reason };
  }

  /**
   * A new opening code for the session and `slug`, for the same user a relay key has, the session's origin being the
   * website's: 64 hex characters, working once, for {@link OPENING_CODE_MS}, and only with that origin. A code already
   * held for the same session and application is replaced. Refused as `issue` is, and as `busy` when the session holds
   * {@link CODES_PER_SESSION} codes for other applications or the store {@link MAX_SESSION_CODES} (a code is over
   * within a minute, so that is a wait and not for good).
   */
  openingCode(binding: SessionBinding, slug: string): OpenedCode {
    checkAsk(binding, slug);
    if (binding.origin === null) throw new Error('an opening code is for a page, which has an origin');
    const blocked = this.blocked(binding.sid);
    if (blocked !== undefined) return { ok: false, code: 'busy', reason: blocked };
    if (!this.deps.hasApi(slug)) return { ok: false, code: 'no_api', reason: 'no_api' };
    const user = this.userOf(binding);
    this.dropOverdueCodes();
    const code = this.draw(SECRET_BYTES);
    const digest = sha256(code);
    if (this.codes.has(digest)) throw new Error('the random source repeated an opening code');
    // The random source ran inside this call and may have ended the session or taken room: look at both only now.
    const late = this.blocked(binding.sid);
    if (late !== undefined) return { ok: false, code: 'busy', reason: late };
    const replaced = [...this.codes.entries()].find(
      ([, held]) => held.binding.sid === binding.sid && held.slug === slug,
    )?.[0];
    const freed = replaced === undefined ? 0 : 1;
    const own = [...this.codes.values()].filter((held) => held.binding.sid === binding.sid).length;
    if (own - freed >= CODES_PER_SESSION) return { ok: false, code: 'busy', reason: 'session_codes_full' };
    if (this.codes.size - freed >= MAX_SESSION_CODES) return { ok: false, code: 'busy', reason: 'store_codes_full' };
    if (replaced !== undefined) this.codes.delete(replaced);
    const madeAt = this.deps.now();
    this.codes.set(digest, {
      binding: Object.freeze({ sid: binding.sid, cal: binding.cal, origin: binding.origin }),
      slug,
      user,
      madeAt,
      expiresAt: madeAt + OPENING_CODE_MS,
    });
    return { ok: true, code };
  }

  /**
   * Trades a code for a page key, once: a code is spent by the first try, good, late, from another origin, or refused
   * `busy` for want of room, and the second finds nothing (`invalid`): on `busy` the page asks for a new code, which is
   * the hand-over again. The secret is returned here and kept nowhere. A code works from the moment it was made until
   * {@link OPENING_CODE_MS} have passed and not at that instant, and not before it was made, if the clock has been
   * set back; and only for the origin it was made for: `origin` is the request's `Origin` header, or null for none. A
   * page key made for a session and application that already has one replaces it.
   */
  trade(code: string, origin: string | null): Traded {
    const digest = sha256(code);
    const held = this.codes.get(digest);
    if (held === undefined) return invalid('no_such_code');
    this.codes.delete(digest);
    const now = this.deps.now();
    if (now < held.madeAt) return invalid('clock_set_back');
    if (now >= held.expiresAt) return invalid('code_expired');
    if (origin !== held.binding.origin) return invalid('wrong_origin');
    const made = this.make(held.binding, held.slug, held.user);
    if (made.ok) return made;
    return made.reason === 'session_ended'
      ? invalid('session_ended')
      : { ok: false, code: 'busy', reason: made.reason };
  }

  /**
   * The origin the key `secret` is tied to (null for the relay's own key), or undefined when no key of that secret is
   * held; a lookup of a digest, as {@link find}'s, that ends nothing and counts no use. A request from another origin is
   * refused before {@link find} counts it as a use of the key's application (chat part 2, T7; security review 1, issue 5).
   */
  originOf(secret: string): string | null | undefined {
    return this.byDigest.get(sha256(secret))?.session.origin;
  }

  /**
   * The key `secret` is, or undefined when it is none held or its time is up. The clock decides, not the key's timer,
   * which a Mac that slept runs late: a key found past its `expiresAt`, or before the time it was made (the clock was
   * set back), is ended here, its listeners told. Finding a key counts as using its application. The lookup is of a
   * digest, so how long it takes says nothing of how near a guess came to a secret.
   */
  find(secret: string): AppKey | undefined {
    const held = this.byDigest.get(sha256(secret));
    if (held === undefined || this.endedByClock(held)) return undefined;
    this.uses += 1;
    held.usedAt = this.uses;
    return held.key;
  }

  /**
   * Runs `ended` once when the key `id` ends, at expiry, at {@link end}, at {@link endSession}, at {@link endAll} or
   * when a newer key for the same session and application replaces it, and returns the function that stops the
   * listening. Each call is its own listener. A key that has already ended, or that never was, has no end still to
   * come, so `ended` runs once on the next microtask instead of never: after `onEnd` has returned, so the listener may
   * call the stop function it was given, and not at all if the stop function is called first. A listener that throws
   * is reported to `onError`, here or when it runs, and never thrown from `onEnd`.
   */
  onEnd(id: string, ended: () => void): () => void {
    const held = this.keys.get(id);
    if (held !== undefined && !this.due(held)) {
      const listener = (): void => {
        ended();
      };
      held.listeners.add(listener);
      return () => {
        held.listeners.delete(listener);
      };
    }
    // The key's time is up by the clock and no timer has run yet: end it now, as its timer would.
    if (held !== undefined) this.end(id);
    let waiting = true;
    queueMicrotask(() => {
      if (!waiting) return;
      try {
        ended();
      } catch (error) {
        this.deps.onError(error);
      }
    });
    return () => {
      waiting = false;
    };
  }

  /** Ends the key `id` now and tells its listeners once; an id that names no held key is ignored. */
  end(id: string): void {
    const held = this.keys.get(id);
    if (held === undefined) return;
    this.tell([this.remove(held)]);
  }

  /**
   * Ends every key and drops every code of the session `sid`, and refuses to make another for it from now on (the
   * session has ended, and its id is never used again). Every key is gone before the first listener runs; a key of
   * another session is not touched.
   */
  endSession(sid: string): void {
    this.ended.add(sid);
    [...this.codes.entries()].forEach(([digest, held]) => {
      if (held.binding.sid === sid) this.codes.delete(digest);
    });
    this.tell([...this.keys.values()].filter((held) => held.session.sid === sid).map((held) => this.remove(held)));
  }

  /**
   * Ends every key and drops every code: the apps switch is off, the mode is, or the daemon stops. While the
   * listeners run nothing is made, so no key outlives the end; afterwards a live session may be given keys again.
   */
  endAll(): void {
    this.closing += 1;
    try {
      this.codes.clear();
      this.tell([...this.keys.values()].map((held) => this.remove(held)));
    } finally {
      this.closing -= 1;
    }
  }

  /** Why nothing is made for `sid` now, if so: its session has ended, or the store is being emptied. */
  private blocked(sid: string): 'session_ended' | 'closing' | undefined {
    if (this.ended.has(sid)) return 'session_ended';
    return this.closing > 0 ? 'closing' : undefined;
  }

  /**
   * Whether a key for the slot can be made now, and which keys end for it: the one it replaces, and, when the session
   * already holds {@link KEYS_PER_SESSION} keys, those of one application of its own (see {@link applicationToEnd};
   * never the application the key is for, and never another session's). The store as a whole refuses when it would
   * still be full.
   */
  private room(binding: KeySession, slug: string, slot: string): Room {
    const blocked = this.blocked(binding.sid);
    if (blocked !== undefined) return { refused: blocked };
    const replaced = this.bySlot.get(slot);
    const own = [...this.keys.values()].filter((held) => held.session.sid === binding.sid && held !== replaced);
    const chosen = own.length >= KEYS_PER_SESSION ? this.applicationToEnd(own, slug) : { ends: [] };
    if ('refused' in chosen) return chosen;
    const ends = replaced === undefined ? chosen.ends : [replaced, ...chosen.ends];
    return this.keys.size - ends.length >= MAX_SESSION_KEYS ? { refused: 'store_keys_full' } : { ends };
  }

  /**
   * The application whose keys end to make room, of the session's keys in `own`, other than the one for `except`: one
   * none of whose keys has a listener (a stream or a call is running under a key that has one, and ending it would cut
   * it off mid-way), and of those the one used longest ago. None to end is a refusal, of two kinds: every other
   * application has a listener, or the session holds no other application (all its keys are of the one asked for, under
   * as many origins), which the arithmetic of the bounds does not rule out for a caller that gives several origins.
   */
  private applicationToEnd(
    own: readonly HeldKey[],
    except: string,
  ): { readonly refused: KeyRefusal } | { readonly ends: readonly HeldKey[] } {
    const others = Map.groupBy(
      own.filter((held) => held.key.slug !== except),
      (held) => held.key.slug,
    );
    if (others.size === 0) return { refused: 'session_keys_one_application' };
    const lastUse = (keys: readonly HeldKey[]): number => Math.max(...keys.map((held) => held.usedAt));
    const [oldest] = [...others.values()]
      .filter((keys) => keys.every((held) => held.listeners.size === 0))
      .toSorted((first, second) => lastUse(first) - lastUse(second));
    return oldest === undefined ? { refused: 'session_keys_busy' } : { ends: oldest };
  }

  /** A key for the slot, given its secret once; the keys it replaces, or ends for room, end after it is in place. */
  private make(binding: KeySession, slug: string, user: string): Made {
    this.endOverdue();
    const slot = slotOf(binding, slug);
    const early = this.room(binding, slug, slot);
    if ('refused' in early) return { ok: false, reason: early.refused };
    const secret = this.draw(SECRET_BYTES);
    const secretDigest = sha256(secret);
    const id = this.draw(ID_BYTES);
    if (this.byDigest.has(secretDigest) || this.keys.has(id)) throw new Error('the random source repeated a key');
    const madeAt = this.deps.now();
    const expiresAt = madeAt + APP_KEY_MS;
    const cancelTimer = this.deps.setTimer(APP_KEY_MS, () => {
      this.end(id);
    });
    // The random source and the timer ran inside this call and may have ended the session or taken the room: look at
    // both once more. Nothing injected runs from here to the end of the call, so what is looked at stays so.
    const late = this.room(binding, slug, slot);
    if ('refused' in late) {
      cancelTimer();
      return { ok: false, reason: late.refused };
    }
    const session: KeySession = Object.freeze({ sid: binding.sid, cal: binding.cal, origin: binding.origin });
    const key: AppKey = Object.freeze({ id, slug, user, expiresAt, session });
    const gone = late.ends.map((held) => this.remove(held));
    this.uses += 1;
    const held: HeldKey = {
      key,
      session,
      slot,
      digest: secretDigest,
      listeners: new Set(),
      cancelTimer,
      madeAt,
      usedAt: this.uses,
    };
    this.keys.set(id, held);
    this.byDigest.set(secretDigest, held);
    this.bySlot.set(slot, held);
    this.tell(gone);
    return { ok: true, secret, key };
  }

  /** Takes a key out of every index and stops its timer; its listeners are for {@link tell}. */
  private remove(held: HeldKey): HeldKey {
    this.keys.delete(held.key.id);
    this.byDigest.delete(held.digest);
    if (this.bySlot.get(held.slot) === held) this.bySlot.delete(held.slot);
    held.cancelTimer();
    return held;
  }

  /**
   * Tells the listeners of keys already removed, each once and in order, and then gives each error one threw to
   * `onError`: the other listeners run whatever one does.
   */
  private tell(removed: readonly HeldKey[]): void {
    const errors: unknown[] = [];
    removed.forEach((held) => {
      // A key is removed from every index before it is told, and only once, so no listener can be told twice.
      [...held.listeners].forEach((listener) => {
        try {
          listener();
        } catch (error) {
          errors.push(error);
        }
      });
    });
    errors.forEach((error) => {
      this.deps.onError(error);
    });
  }

  /** Whether the clock says the key's time is up: at its `expiresAt` and not before, or before it was made. */
  private due(held: HeldKey): boolean {
    const now = this.deps.now();
    return now >= held.key.expiresAt || now < held.madeAt;
  }

  /** Ends the key now if its time is up by the clock, whether its timer has run or not; whether it did. */
  private endedByClock(held: HeldKey): boolean {
    if (!this.due(held)) return false;
    this.end(held.key.id);
    return true;
  }

  /** Ends each key whose time is up by the clock, so a Mac that slept does not leave dead keys holding room. */
  private endOverdue(): void {
    [...this.keys.values()]
      .filter((held) => this.due(held))
      .forEach((held) => {
        this.end(held.key.id);
      });
  }

  /** Drops each code whose time is up by the clock, or is before its making: it has no timer, and one that is over must not hold room. */
  private dropOverdueCodes(): void {
    const now = this.deps.now();
    [...this.codes.entries()].forEach(([digest, held]) => {
      if (now >= held.expiresAt || now < held.madeAt) this.codes.delete(digest);
    });
  }
}
