// The application keys (docs/plans/chat.md, design 5.5, R3): what an application's page holds in place of the main key.
// `asha --app` asks the daemon for a one-time opening code, which the page trades for an application key: 256 random
// bits, tied to one application and one user, working 12 hours at most and ending with the daemon. Only SHA-256
// digests of codes and keys are held, so nothing this object holds, in a heap dump or a log of it, can be presented
// as a code or a key. Local keys only: the keys of a website session (docs/plans/chat.md, Part 2) are held apart, in
// session-keys.ts, so they never count against the limits here and never end a local key. A listener that throws is
// reported to the `onError` the daemon gives, on every path a listener runs on, and is never thrown at the caller
// (PRINCIPLES §11). The clock, the randomness, the timers and that report are injected (PRINCIPLES §10), so the logic
// runs with no daemon.

import { createHash } from 'node:crypto';

import { present } from '../../shared/assert-present.js';

/** How long an opening code works (R3): 60 seconds, not a millisecond more. */
export const OPENING_CODE_MS = 60_000;

/** The longest an application key works (R3): 12 hours, not a millisecond more. */
export const APP_KEY_MS = 43_200_000;

/** The most opening codes held at once; one more ends the oldest. */
const MAX_CODES = 32;

/** The most local keys held at once; one more ends the oldest, telling its listeners. */
const MAX_KEYS = 100;

/** The bytes of randomness in a code and in a key's secret: 256 bits (R3). */
const SECRET_BYTES = 32;

/** The bytes of randomness in a key's id: 128 bits, drawn on their own so the id says nothing of the secret. */
const ID_BYTES = 16;

/**
 * The signed-in website session a key belongs to (docs/plans/chat.md, Part 2; held by `SessionKeys`, never by
 * {@link AppKeys}): the session's id, its account's `cal`, and the one website origin the key may be used from, or
 * `null` for the relay's own key, which a request carrying an `Origin` header never opens.
 */
export interface KeySession {
  readonly sid: string;
  readonly cal: string;
  readonly origin: string | null;
}

/** What a key is tied to, and when it ends. The secret is not here: the page holds it, and the store holds its digest. */
export interface AppKey {
  /** Names the key to {@link AppKeys.onEnd} and {@link AppKeys.end}; a draw of its own, never the secret or derived from it. */
  readonly id: string;
  readonly slug: string;
  readonly user: string;
  /** Milliseconds on the injected clock: the key does not work at this instant or after. */
  readonly expiresAt: number;
  /** Present on a session key and on no local key: it decides which table of routes the key may use. */
  readonly session?: KeySession;
}

export interface AppKeysDeps {
  /** Milliseconds now, from a clock that keeps counting while the Mac sleeps (`Date.now`); the timers do not. */
  readonly now: () => number;
  /** `bytes` random bytes from a cryptographic source (`randomBytes`). */
  readonly random: (bytes: number) => Buffer;
  /** Runs `run` once, `ms` from now; the function it returns cancels it. */
  readonly setTimer: (ms: number, run: () => void) => () => void;
  /**
   * Where the error of a listener that threw goes (the daemon's logging facade): each error once, after the key has
   * ended and the other listeners have run. It must not throw itself.
   */
  readonly onError: (error: unknown) => void;
}

/** An opening code, kept under its digest until it is traded or it ends. */
interface HeldCode {
  readonly slug: string;
  readonly user: string;
  readonly expiresAt: number;
}

/** A key, kept under its id and its secret's digest, with those who asked to hear of its end. */
interface HeldKey {
  readonly key: AppKey;
  readonly digest: string;
  readonly listeners: Set<() => void>;
  readonly cancelTimer: () => void;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** The first key of a map: the oldest held, as a map keeps its keys in the order they were added. */
function oldest(held: ReadonlyMap<string, unknown>): string {
  return present(held.keys().next().value, 'the oldest held entry');
}

/**
 * The opening codes and application keys of one daemon. Each of `now`, `random` and `setTimer` is read as it is needed;
 * the codes and keys live in memory only.
 */
export class AppKeys {
  /** By digest of the code, oldest first. A code has no timer: the clock refuses it, and the 32 limit bounds the rest. */
  private readonly codes = new Map<string, HeldCode>();
  /** By id, oldest first. */
  private readonly keys = new Map<string, HeldKey>();
  /** By digest of the secret. Holds the same entries as {@link keys}. */
  private readonly keysByDigest = new Map<string, HeldKey>();

  constructor(private readonly deps: AppKeysDeps) {}

  /** `bytes` random bytes as hex; a source that gives fewer is broken, and its output is not used (PRINCIPLES §9). */
  private draw(bytes: number): string {
    const drawn = this.deps.random(bytes);
    if (drawn.length !== bytes)
      throw new Error(`asked for ${String(bytes)} random bytes and got ${String(drawn.length)}`);
    return drawn.toString('hex');
  }

  /**
   * A new opening code for `slug` and `user`: 64 hex characters, working once and for {@link OPENING_CODE_MS}. The 33rd
   * code held ends the oldest.
   */
  openingCode(slug: string, user: string): string {
    const code = this.draw(SECRET_BYTES);
    const digest = sha256(code);
    if (this.codes.has(digest)) throw new Error('the random source repeated an opening code');
    if (this.codes.size >= MAX_CODES) this.codes.delete(oldest(this.codes));
    this.codes.set(digest, { slug, user, expiresAt: this.deps.now() + OPENING_CODE_MS });
    return code;
  }

  /**
   * Trades a code for a key, once: a code is spent by the first try, good or late, and the second finds nothing. The
   * secret is returned here and kept nowhere; the 101st key held ends the oldest, telling its listeners, and a
   * listener of that key that throws is reported to `onError` and does not stop this key being made. A code works
   * until {@link OPENING_CODE_MS} have passed and not at that instant.
   */
  trade(code: string): { readonly secret: string; readonly key: AppKey } | undefined {
    const digest = sha256(code);
    const held = this.codes.get(digest);
    if (held === undefined) return undefined;
    this.codes.delete(digest);
    const now = this.deps.now();
    if (now >= held.expiresAt) return undefined;
    if (this.keys.size >= MAX_KEYS) this.end(oldest(this.keys));
    const secret = this.draw(SECRET_BYTES);
    const secretDigest = sha256(secret);
    const id = this.draw(ID_BYTES);
    if (this.keysByDigest.has(secretDigest) || this.keys.has(id)) throw new Error('the random source repeated a key');
    const key: AppKey = Object.freeze({ id, slug: held.slug, user: held.user, expiresAt: now + APP_KEY_MS });
    const entry: HeldKey = {
      key,
      digest: secretDigest,
      listeners: new Set(),
      cancelTimer: this.deps.setTimer(APP_KEY_MS, () => {
        this.end(id);
      }),
    };
    this.keys.set(id, entry);
    this.keysByDigest.set(secretDigest, entry);
    return { secret, key };
  }

  /**
   * The key `secret` is, or undefined when it is none held or its time is up. The clock decides, not the key's timer,
   * which a Mac that slept runs late: a key found past {@link AppKey.expiresAt} is ended here, its listeners told.
   * The lookup is of a digest, so how long it takes says nothing of how near a guess came to a secret.
   */
  find(secret: string): AppKey | undefined {
    const held = this.keysByDigest.get(sha256(secret));
    if (held === undefined || this.endedByClock(held)) return undefined;
    return held.key;
  }

  /**
   * Runs `ended` once when the key `id` ends, at expiry, at {@link end} or when the 101st key evicts it, and returns
   * the function that stops the listening. Each call is its own listener, a function given twice runs twice.
   *
   * A key that has already ended, or that never was, has no end still to come, so `ended` runs once on the next
   * microtask instead of never: after `onEnd` has returned, so the listener may call the stop function it was
   * given (`const stop = keys.onEnd(id, () => { stop(); })`), and not at all if the stop function is called first.
   * A key whose time has passed by the clock has ended, though no timer has run yet. A listener that throws is
   * reported to `onError`, here or when it runs, and never thrown from `onEnd`.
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

  /**
   * Ends the key `id` now, and tells each of its listeners once; an id that names no held key is ignored. The key is
   * gone before the first listener runs. A listener that throws does not stop the rest: once all have run, each
   * error is given to `onError`, in the order the listeners were added, and `end` itself throws nothing of theirs.
   */
  end(id: string): void {
    const held = this.keys.get(id);
    if (held === undefined) return;
    this.keys.delete(id);
    this.keysByDigest.delete(held.digest);
    held.cancelTimer();
    const errors: unknown[] = [];
    held.listeners.forEach((listener) => {
      try {
        listener();
      } catch (error) {
        errors.push(error);
      }
    });
    held.listeners.clear();
    errors.forEach((error) => {
      this.deps.onError(error);
    });
  }

  /** Whether the clock says the key's time is up: at {@link AppKey.expiresAt} and not before. */
  private due(held: HeldKey): boolean {
    return this.deps.now() >= held.key.expiresAt;
  }

  /** Ends the key now if its time is up by the clock, whether its timer has run or not; whether it did. */
  private endedByClock(held: HeldKey): boolean {
    if (!this.due(held)) return false;
    this.end(held.key.id);
    return true;
  }
}
