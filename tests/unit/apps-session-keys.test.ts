// Chat part 2 (docs/plans/chat.md, design 5.5 and 5.8a): the keys of a signed-in website session.
// A relay key (no origin; its secret is the relay's alone) and a page key (the website's exact origin; made from an
// opening code the hand-over gives the page) for each session, application and user, in a store of their own that
// refuses when it is full and never ends another session's key. What these tests hold it to: a code works once, for
// 60,000 ms and not a millisecond more, and only with its origin; a key or a code is never made for a session that has
// ended; one session cannot fill the store against another (the arithmetic is pinned to the relay's own 8 sessions);
// a listener that throws, or ends another key, changes nothing for the others; a secret is looked up by its digest
// and appears in no field, no JSON form, no inspection and no error. The clock, the randomness and the timers are
// injected, so no test waits. Sessions are named, and a name gives the session's id and account (a hash of it).

import { createHash } from 'node:crypto';
import { inspect } from 'node:util';

import { describe, expect, it, vi } from 'vitest';

import { APP_KEY_MS, OPENING_CODE_MS, type AppKey } from '../../src/daemon/apps/keys.js';
import {
  ENDED_REMEMBERED,
  KEYS_PER_SESSION,
  MAX_SESSION_CODES,
  MAX_SESSION_KEYS,
  SESSIONS,
  SLUGS_PER_SESSION,
  SessionKeys,
  type SessionBinding,
} from '../../src/daemon/apps/session-keys.js';
import { sharedUserOf, type Role } from '../../src/daemon/cloud/channel-content.js';
import { MAX_SESSIONS } from '../../src/daemon/cloud/relay-sessions.js';
import { present } from '../../src/shared/assert-present.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { drawing } from '../helpers/fakes.js';
import { heldStrings } from '../helpers/held-strings.js';

/** An arbitrary start for the clock, in milliseconds. */
const START = 1_800_000_000_000;
const WEB = 'https://beta.example.org';
const OTHER_WEB = 'https://evil.example.org';

const SECRET_BYTES = 32;
const ID_BYTES = 16;
const SHORT_DRAW = 8;
const TWICE = 2;
const THRICE = 3;
const FORTY = 40;
const MINUTE_MS = 60_000;
/** The lengths of a session id and of an account's `cal`, in hex digits. */
const SID_LENGTH = 32;
const CAL_LENGTH = 40;
/** The totals the arithmetic of the bounds comes to (the test of it says why). */
const KEYS_IN_ALL = 64;
const CODES_IN_ALL = 32;
const ENDED_IN_ALL = 256;

/**
 * A secret or a code: exactly 64 lowercase hex digits. Matches `a1` repeated 32 times; rejects `A1` repeated 32 times
 * and `a1` repeated 31 times.
 * https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B64%7D%24&testString=a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1
 */
const HEX_64 = /^[0-9a-f]{64}$/;
/**
 * A key's id: exactly 32 lowercase hex digits. Matches `a1` repeated 16 times; rejects the 64 digits of a secret.
 * https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B32%7D%24&testString=a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1
 */
const HEX_32 = /^[0-9a-f]{32}$/;

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const bytesOf = (byte: string, count: number): string => byte.repeat(count);

/** A session's id and its account's `cal`, from its name, in the forms the relay gives them. */
const sid = (name: string): string => sha256(`session ${name}`).slice(0, SID_LENGTH);
const calOf = (name: string): string => sha256(`account ${name}`).slice(0, CAL_LENGTH);
const roleOf = (name: string): Role => (name === 'owner' ? 'owner' : 'operator');
const relay = (name: string): SessionBinding => ({
  sid: sid(name),
  cal: calOf(name),
  origin: null,
  role: roleOf(name),
});
const page = (name: string, origin: string = WEB): SessionBinding => ({
  sid: sid(name),
  cal: calOf(name),
  origin,
  role: roleOf(name),
});
/** This Mac's account as a user id: the owner's user on an application with an API. */
const LOGIN_USER = 'mac-user';
/** The user the store must work out for the session `name`: the Mac account for the owner, else the account's id. */
const userOf = (name: string): string => (roleOf(name) === 'owner' ? LOGIN_USER : sharedUserOf(calOf(name)));

/** What a refusal says: the code a caller acts on, and the reason only the log reads. */
const busy = (reason: string): { ok: false; code: 'busy'; reason: string } => ({ ok: false, code: 'busy', reason });
const invalid = (reason: string): { ok: false; code: 'invalid'; reason: string } => ({
  ok: false,
  code: 'invalid',
  reason,
});
const NO_API = { ok: false, code: 'no_api', reason: 'no_api' } as const;

/** The 8 sessions a host holds, the last the owner's (the relay admits an eighth only for the owner). */
const NAMES = ['alice', 'bob', 'carol', 'dave', 'erin', 'frank', 'grace', 'owner'];
const OWNER = present(NAMES.at(-1), 'the owner session');
const GREEDY = present(NAMES[0], 'the session that asks for more than its share');
/** The sessions between the greedy one and the owner. */
const OTHERS = NAMES.slice(1, -1);
/** A session beyond the relay's 8. */
const NINTH = 'ninth';
/** The applications of a session, as many as it may hold keys for. */
const SLUGS = Array.from({ length: SLUGS_PER_SESSION }, (_, index) => `app-${String(index)}`);
const FIRST_SLUG = present(SLUGS[0], 'the first application');
const endedName = (index: number): string => `ended-${String(index)}`;

interface Timer {
  readonly at: number;
  readonly ms: number;
  readonly run: () => void;
  cancelled: boolean;
}

/** What a test makes run in the middle of a call of the store, through its injected random source and timer. */
interface During {
  draw?: () => void;
  timer?: () => void;
}

const unexpected = (error: unknown): never => {
  throw error;
};

/**
 * A store over a clock the test moves and timers it runs by hand. `random` is a distinct run of bytes for each draw.
 * `hasApi` says which applications have an API.
 */
function world(hasApi: (slug: string) => boolean = () => true): {
  readonly keys: SessionKeys;
  readonly timers: readonly Timer[];
  readonly drawn: number[];
  readonly errors: unknown[];
  readonly during: During;
  advanceTo: (offset: number) => void;
  sleepTo: (offset: number) => void;
} {
  let time = START;
  let counter = 0;
  const timers: Timer[] = [];
  const ran = new Set<Timer>();
  const drawn: number[] = [];
  const errors: unknown[] = [];
  const during: During = {};
  const keys = new SessionKeys({
    now: () => time,
    random: (bytes) => {
      drawn.push(bytes);
      counter += 1;
      during.draw?.();
      return createHash('sha256')
        .update(`draw ${String(counter)}`)
        .digest()
        .subarray(0, bytes);
    },
    setTimer: (ms, run) => {
      const timer: Timer = { at: time + ms, ms, run, cancelled: false };
      timers.push(timer);
      during.timer?.();
      return () => {
        timer.cancelled = true;
      };
    },
    onError: (error) => {
      errors.push(error);
    },
    hasApi,
    loginUser: LOGIN_USER,
  });
  return {
    keys,
    timers,
    drawn,
    errors,
    during,
    advanceTo: (offset) => {
      time = START + offset;
      timers
        .filter((each) => !ran.has(each) && !each.cancelled && each.at <= time)
        .sort((a, b) => a.at - b.at)
        .forEach((timer) => {
          // One timer's run can cancel another, so each is asked again as its turn comes.
          if (ran.has(timer) || timer.cancelled) return;
          ran.add(timer);
          timer.run();
        });
    },
    sleepTo: (offset) => {
      time = START + offset;
    },
  };
}

type World = ReturnType<typeof world>;

/** A relay key for the session `name`, which the test requires to be made. */
function issued(w: World, name: string, slug = 'chat'): { secret: string; key: AppKey } {
  const result = w.keys.issue(relay(name), slug);
  if (!result.ok) throw new Error(`the relay key was refused: ${result.code}`);
  return result;
}

/** An opening code for the session `name`, which the test requires to be made. */
function opened(w: World, name: string, slug = 'chat', origin: string = WEB): string {
  const result = w.keys.openingCode(page(name, origin), slug);
  if (!result.ok) throw new Error(`the opening code was refused: ${result.code}`);
  return result.code;
}

/** A page key for the session `name`: a code made and traded at once with its own origin. */
function paged(w: World, name: string, slug = 'chat', origin: string = WEB): { secret: string; key: AppKey } {
  const result = w.keys.trade(opened(w, name, slug, origin), origin);
  if (!result.ok) throw new Error(`the page key was refused: ${result.code}`);
  return result;
}

/** All the keys a session may hold: a relay key and a page key for each of its applications. */
function filled(w: World, name: string): { secret: string; key: AppKey }[] {
  return SLUGS.flatMap((slug) => [issued(w, name, slug), paged(w, name, slug)]);
}

/** How many arguments a method of the store takes: none of them is a user. */
const arity = (method: 'issue' | 'openingCode'): number =>
  (Reflect.get(SessionKeys.prototype, method) as { length: number }).length;

const flush = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

describe('the bounds', () => {
  it('are the relay’s 8 sessions, each with its own share of the 64 keys and 32 codes', () => {
    // relay-sessions.ts holds 8 sessions at most, the eighth for the owner. A session holds at most 4 applications'
    // keys, a relay key and a page key each (8), and 4 codes: 8 x 8 = 64 and 8 x 4 = 32, so no session can take
    // another's share and the owner's session always has room.
    expect(SESSIONS).toBe(MAX_SESSIONS);
    expect(NAMES).toHaveLength(SESSIONS);
    expect(KEYS_PER_SESSION).toBe(SLUGS_PER_SESSION * TWICE);
    expect(MAX_SESSION_KEYS).toBe(SESSIONS * KEYS_PER_SESSION);
    expect(MAX_SESSION_KEYS).toBe(KEYS_IN_ALL);
    expect(MAX_SESSION_CODES).toBe(SESSIONS * SLUGS_PER_SESSION);
    expect(MAX_SESSION_CODES).toBe(CODES_IN_ALL);
    expect(ENDED_REMEMBERED).toBe(ENDED_IN_ALL);
  });
});

describe('a relay key', () => {
  it('gives its secret once: 64 hex from 32 random bytes, a key tied to the session with no origin, and a separate id', () => {
    const w = world();
    const { secret, key } = issued(w, 'alice');
    expect(secret).toMatch(HEX_64);
    expect(key).toEqual({
      id: key.id,
      slug: 'chat',
      user: userOf('alice'),
      expiresAt: START + APP_KEY_MS,
      session: { sid: sid('alice'), cal: calOf('alice'), origin: null },
    });
    expect(key.id).toMatch(HEX_32);
    expect(key.id).not.toBe(secret);
    expect(key.id).not.toBe(sha256(secret));
    expect(w.drawn).toEqual([SECRET_BYTES, ID_BYTES]);
    expect(Object.isFrozen(key)).toBe(true);
    expect(Object.isFrozen(key.session)).toBe(true);
    expect(w.keys.find(secret)).toEqual(key);
    expect(w.keys.find(bytesOf('00', SECRET_BYTES))).toBeUndefined();
    expect(w.keys.find('')).toBeUndefined();
  });

  it('is refused for an application without an API, as no_api, before anything is drawn or held', () => {
    const asked: string[] = [];
    const w = world((slug) => {
      asked.push(slug);
      return slug === 'chat';
    });
    expect(w.keys.issue(relay('alice'), 'image-generation')).toEqual(NO_API);
    expect(w.keys.issue(relay('bob'), 'no-such-application')).toEqual(NO_API);
    expect(w.keys.openingCode(page('alice'), 'image-generation')).toEqual(NO_API);
    expect(asked).toEqual(['image-generation', 'no-such-application', 'image-generation']);
    expect(w.drawn).toEqual([]);
    expect(w.timers).toEqual([]);
    expect(w.keys.counts()).toEqual({ keys: 0, codes: 0 });
  });

  it.each([
    ['a session id that is not hex', { ...relay('alice'), sid: 'G'.repeat(SID_LENGTH) }, 'session id'],
    ['a session id in capitals', { ...relay('alice'), sid: 'A'.repeat(SID_LENGTH) }, 'session id'],
    ['a session id one too short', { ...relay('alice'), sid: 'a'.repeat(SID_LENGTH - 1) }, 'session id'],
    ['a cal that is not hex', { ...relay('alice'), cal: 'g'.repeat(CAL_LENGTH) }, 'cal'],
    ['a cal one too short', { ...relay('alice'), cal: 'a'.repeat(CAL_LENGTH - 1) }, 'cal'],
    ['an origin: a relay key has none', page('alice'), 'no origin'],
  ])('throws for %s', (_what, binding, words) => {
    const w = world();
    expect(() => w.keys.issue(binding, 'chat')).toThrow(words);
    expect(w.drawn).toEqual([]);
  });

  it('throws for an empty application, and for a role that is neither the owner nor an operator', () => {
    const w = world();
    expect(() => w.keys.issue(relay('alice'), '')).toThrow('application');
    expect(() => w.keys.issue({ ...relay('alice'), role: 'admin' as Role }, 'chat')).toThrow('role');
    expect(() => w.keys.openingCode({ ...page('alice'), role: 'admin' as Role }, 'chat')).toThrow('role');
    expect(w.drawn).toEqual([]);
  });

  it('throws for a login user that is empty, so no key can be made for a user of nothing', () => {
    expect(
      () =>
        new SessionKeys({
          now: () => START,
          random: () => Buffer.alloc(SECRET_BYTES),
          setTimer: () => () => undefined,
          onError: unexpected,
          hasApi: () => true,
          loginUser: '',
        }),
    ).toThrow('login user');
  });

  it('replaces the key of the same session, application and origin: the first ends once and its secret finds nothing', () => {
    const w = world();
    const first = issued(w, 'alice');
    const told = vi.fn();
    w.keys.onEnd(first.key.id, told);
    const second = issued(w, 'alice', 'chat');
    expect(told).toHaveBeenCalledTimes(1);
    expect(w.keys.find(first.secret)).toBeUndefined();
    expect(w.keys.find(second.secret)).toEqual(second.key);
    expect(second.key.user).toBe(first.key.user);
    expect(w.keys.holds(first.key.id)).toBe(false);
    expect(w.keys.holds(second.key.id)).toBe(true);
    expect(w.keys.counts()).toEqual({ keys: 1, codes: 0 });
    expect(w.timers.map((each) => each.cancelled)).toEqual([true, false]);
  });

  it('is told apart from another application’s, another session’s and a page key’s: none replaces another', () => {
    const w = world();
    const all = [
      issued(w, 'alice', 'chat'),
      issued(w, 'alice', 'notes'),
      issued(w, 'bob', 'chat'),
      paged(w, 'alice', 'chat'),
    ];
    all.forEach((each) => {
      expect(w.keys.find(each.secret)).toEqual(each.key);
    });
    expect(w.keys.counts()).toEqual({ keys: all.length, codes: 0 });
  });

  it('works at 43,199,999 ms and not at 43,200,000, though no timer has run', () => {
    const w = world();
    const { secret } = issued(w, 'alice');
    w.sleepTo(APP_KEY_MS - 1);
    expect(w.keys.find(secret)?.slug).toBe('chat');
    w.sleepTo(APP_KEY_MS);
    expect(w.keys.find(secret)).toBeUndefined();
    expect(w.keys.counts()).toEqual({ keys: 0, codes: 0 });
  });

  it('sets one timer for the 12 hours; the timer ends the key, and ending it first cancels the timer', () => {
    const f = world();
    const { secret } = issued(f, 'alice');
    expect(f.timers.map((each) => each.ms)).toEqual([APP_KEY_MS]);
    f.advanceTo(APP_KEY_MS);
    expect(f.keys.find(secret)).toBeUndefined();
    const g = world();
    g.keys.end(issued(g, 'alice').key.id);
    expect(g.timers.map((each) => each.cancelled)).toEqual([true]);
  });

  it('frees the room of a key the clock has ended though its timer never ran (a Mac that slept)', () => {
    const w = world();
    filled(w, 'alice');
    expect(w.keys.counts().keys).toBe(KEYS_PER_SESSION);
    w.sleepTo(APP_KEY_MS);
    expect(w.keys.issue(relay('alice'), FIRST_SLUG).ok).toBe(true);
    expect(w.keys.counts().keys).toBe(1);
  });
});

describe('the user of a key', () => {
  it('is worked out by the store from the session, and no caller gives it: this Mac’s account for the owner, the id of the account for an operator', () => {
    const w = world();
    expect(arity('issue')).toBe(TWICE);
    expect(arity('openingCode')).toBe(TWICE);
    expect(issued(w, OWNER).key.user).toBe(LOGIN_USER);
    expect(paged(w, OWNER).key.user).toBe(LOGIN_USER);
    expect(issued(w, 'alice').key.user).toBe(sharedUserOf(calOf('alice')));
    expect(paged(w, 'alice').key.user).toBe(sharedUserOf(calOf('alice')));
  });

  it('gives two people two users, and an operator never the owner’s, for every application', () => {
    const w = world();
    const users = [OWNER, 'alice', 'bob'].flatMap((name) =>
      SLUGS.flatMap((slug) => [issued(w, name, slug).key.user, paged(w, name, slug).key.user]),
    );
    expect(new Set(users)).toEqual(new Set([LOGIN_USER, userOf('alice'), userOf('bob')]));
    const operators = ['alice', 'bob'].flatMap((name) => issued(w, name, 'extra').key.user);
    expect(operators).not.toContain(LOGIN_USER);
  });

  it('is the same user for the key a code is traded for as for the code’s session, though the trade is another call', () => {
    const w = world();
    const code = opened(w, 'bob', 'notes');
    const traded = w.keys.trade(code, WEB);
    expect(traded.ok && traded.key.user).toBe(userOf('bob'));
  });
});

describe('a session that ends while a key is being made for it', () => {
  it('is refused when the random source ends the session, and nothing is held and no timer is left running', () => {
    const w = world();
    w.during.draw = () => {
      w.during.draw = undefined;
      w.keys.endSession(sid('alice'));
    };
    expect(w.keys.issue(relay('alice'), 'chat')).toEqual(busy('session_ended'));
    expect(w.keys.counts()).toEqual({ keys: 0, codes: 0 });
    expect(w.timers.every((each) => each.cancelled)).toBe(true);
  });

  it('is refused an opening code when the random source ends the session, and no code is held', () => {
    const w = world();
    w.during.draw = () => {
      w.during.draw = undefined;
      w.keys.endSession(sid('alice'));
    };
    expect(w.keys.openingCode(page('alice'), 'chat')).toEqual(busy('session_ended'));
    expect(w.keys.counts()).toEqual({ keys: 0, codes: 0 });
  });

  it('is refused when the timer’s own setup ends the session', () => {
    const w = world();
    w.during.timer = () => {
      w.during.timer = undefined;
      w.keys.endSession(sid('alice'));
    };
    expect(w.keys.issue(relay('alice'), 'chat')).toEqual(busy('session_ended'));
    expect(w.keys.counts()).toEqual({ keys: 0, codes: 0 });
    expect(w.timers.map((each) => each.cancelled)).toEqual([true]);
  });

  it('is refused for a page key too: a code traded while its session ends makes no key', () => {
    const w = world();
    const code = opened(w, 'alice');
    w.during.timer = () => {
      w.during.timer = undefined;
      w.keys.endSession(sid('alice'));
    };
    expect(w.keys.trade(code, WEB)).toEqual(invalid('session_ended'));
    expect(w.keys.counts()).toEqual({ keys: 0, codes: 0 });
  });

  it('is refused when a listener of the session’s own ending asks for another key or code for it', () => {
    const w = world();
    const { key } = issued(w, 'alice', 'chat');
    let during: unknown;
    w.keys.onEnd(key.id, () => {
      during = [w.keys.issue(relay('alice'), 'notes'), w.keys.openingCode(page('alice'), 'notes')];
    });
    w.keys.endSession(sid('alice'));
    expect(during).toEqual([busy('session_ended'), busy('session_ended')]);
    expect(w.keys.counts()).toEqual({ keys: 0, codes: 0 });
  });

  it('stays refused after the end, for keys and codes, and does not touch any other session', () => {
    const w = world();
    issued(w, 'alice');
    w.keys.endSession(sid('alice'));
    expect(w.keys.issue(relay('alice'), 'chat')).toEqual(busy('session_ended'));
    expect(w.keys.openingCode(page('alice'), 'chat')).toEqual(busy('session_ended'));
    expect(w.keys.issue(relay('bob'), 'chat').ok).toBe(true);
  });

  it('is refused for a session that never held a key before it ended', () => {
    const w = world();
    w.keys.endSession(sid('never-held'));
    expect(w.keys.issue(relay('never-held'), 'chat')).toEqual(busy('session_ended'));
  });

  it('remembers the last 256 ended sessions and no more, so the memory is bounded', () => {
    const w = world();
    const first = endedName(0);
    const second = endedName(1);
    Array.from({ length: ENDED_REMEMBERED }, (_, index) => endedName(index)).forEach((name) => {
      w.keys.endSession(sid(name));
    });
    expect(w.keys.issue(relay(first), 'chat')).toEqual(busy('session_ended'));
    expect(w.keys.issue(relay(endedName(ENDED_REMEMBERED - 1)), 'chat')).toEqual({
      ok: false,
      code: 'busy',
      reason: 'session_ended',
    });
    w.keys.endSession(sid(endedName(ENDED_REMEMBERED)));
    // The oldest is forgotten, the next oldest and the newest 255 before it are not.
    expect(w.keys.issue(relay(first), 'chat').ok).toBe(true);
    expect(w.keys.issue(relay(second), 'chat')).toEqual(busy('session_ended'));
  });

  it('is not made by endAll: after endAll the same session may be given keys again', () => {
    const w = world();
    issued(w, 'alice');
    w.keys.endAll();
    expect(w.keys.issue(relay('alice'), 'chat').ok).toBe(true);
  });
});

describe('the limits', () => {
  it('refuse a 65th key as busy and end none, though the session asking is a ninth', () => {
    const w = world();
    const held = NAMES.flatMap((name) => filled(w, name));
    expect(held).toHaveLength(MAX_SESSION_KEYS);
    const ended = vi.fn();
    held.forEach((each) => w.keys.onEnd(each.key.id, ended));
    expect(w.keys.issue(relay(NINTH), 'chat')).toEqual(busy('store_keys_full'));
    expect(w.keys.trade(opened(w, NINTH), WEB)).toEqual(busy('store_keys_full'));
    expect(w.keys.counts().keys).toBe(MAX_SESSION_KEYS);
    expect(ended).not.toHaveBeenCalled();
    held.forEach((each) => {
      expect(w.keys.find(each.secret)).toEqual(each.key);
    });
    expect(w.timers.filter((each) => each.cancelled)).toEqual([]);
  });

  it('refuse a 33rd code as busy and drop none, though the session asking is a ninth', () => {
    const w = world();
    const held = NAMES.flatMap((name) => SLUGS.map((slug) => ({ code: opened(w, name, slug) })));
    expect(held).toHaveLength(MAX_SESSION_CODES);
    expect(w.keys.openingCode(page(NINTH), 'chat')).toEqual(busy('store_codes_full'));
    expect(w.keys.counts().codes).toBe(MAX_SESSION_CODES);
    held.forEach((each) => {
      expect(w.keys.trade(each.code, WEB).ok).toBe(true);
    });
  });

  it('still give the owner’s session its keys when one session asks for more than its share and the others hold theirs', () => {
    const w = world();
    const greedy = Array.from({ length: FORTY }, (_, index) => w.keys.issue(relay(GREEDY), `greedy-${String(index)}`));
    // Each ask beyond the session's own limit ends its own oldest key and takes its place: none is refused.
    expect(greedy.every((each) => each.ok)).toBe(true);
    expect(w.keys.counts().keys).toBe(KEYS_PER_SESSION);
    const others = OTHERS.flatMap((name) => filled(w, name));
    expect(others).toHaveLength(OTHERS.length * KEYS_PER_SESSION);
    const owner = filled(w, OWNER);
    expect(owner).toHaveLength(KEYS_PER_SESSION);
    expect(w.keys.counts().keys).toBe(MAX_SESSION_KEYS);
    owner.forEach((each) => {
      expect(w.keys.find(each.secret)).toEqual(each.key);
    });
  });

  it('let a key replace itself at the limit, and free room when a session ends or a key expires', () => {
    const w = world();
    const held = NAMES.flatMap((name) => filled(w, name));
    const again = issued(w, 'alice', FIRST_SLUG);
    expect(w.keys.find(again.secret)).toEqual(again.key);
    expect(w.keys.counts().keys).toBe(MAX_SESSION_KEYS);
    expect(w.keys.issue(relay(NINTH), 'chat')).toEqual(busy('store_keys_full'));
    w.keys.endSession(sid('bob'));
    expect(w.keys.issue(relay(NINTH), 'chat').ok).toBe(true);
    const replaced = present(held[0], 'the first key made');
    expect(w.keys.find(replaced.secret)).toBeUndefined();
  });

  it('count 32 codes and 4 a session: another session’s 40 codes never refuse the owner’s', () => {
    const w = world();
    const attempts = Array.from({ length: FORTY }, (_, index) =>
      w.keys.openingCode(page(GREEDY), `greedy-${String(index)}`),
    );
    expect(attempts.filter((each) => each.ok)).toHaveLength(SLUGS_PER_SESSION);
    expect(attempts.filter((each) => !each.ok && each.code === 'busy')).toHaveLength(FORTY - SLUGS_PER_SESSION);
    OTHERS.forEach((name) => {
      SLUGS.forEach((slug) => opened(w, name, slug));
    });
    const ownersCodes = SLUGS.map((slug) => opened(w, OWNER, slug));
    expect(w.keys.counts().codes).toBe(MAX_SESSION_CODES);
    ownersCodes.forEach((code) => {
      expect(w.keys.trade(code, WEB).ok).toBe(true);
    });
  });

  it('do not count an expired code, at exactly 60,000 ms, against a session’s 4', () => {
    const w = world();
    SLUGS.forEach((slug) => opened(w, 'alice', slug));
    expect(w.keys.openingCode(page('alice'), 'one-more')).toEqual(busy('session_codes_full'));
    w.sleepTo(OPENING_CODE_MS - 1);
    expect(w.keys.openingCode(page('alice'), 'one-more')).toEqual(busy('session_codes_full'));
    w.sleepTo(OPENING_CODE_MS);
    expect(w.keys.openingCode(page('alice'), 'one-more').ok).toBe(true);
    expect(w.keys.counts().codes).toBe(1);
  });
});

describe('a session at its own limit', () => {
  it('ends its own application that was used longest ago, both its keys, to make room for a new one', () => {
    const w = world();
    const mine = filled(w, 'alice');
    const theirs = filled(w, 'bob');
    const fresh = issued(w, 'alice', 'one-more');
    // The first application's two keys (the first two made) end; the others and the new one stand.
    expect(mine.map((each) => w.keys.holds(each.key.id))).toEqual([false, false, true, true, true, true, true, true]);
    expect(w.keys.find(present(mine[0], 'a key').secret)).toBeUndefined();
    expect(w.keys.find(fresh.secret)).toEqual(fresh.key);
    theirs.forEach((each) => {
      expect(w.keys.find(each.secret)).toEqual(each.key);
    });
    expect(w.keys.counts().keys).toBe(KEYS_PER_SESSION * TWICE - TWICE + 1);
    expect(w.timers.filter((each) => each.cancelled)).toHaveLength(TWICE);
  });

  it('takes the use of a key by a page as a use of its application, and keeps the one in use', () => {
    const w = world();
    const mine = filled(w, 'alice');
    w.keys.find(present(mine[0], 'a key').secret);
    issued(w, 'alice', 'one-more');
    expect(mine.map((each) => w.keys.holds(each.key.id))).toEqual([true, true, false, false, true, true, true, true]);
  });

  it('ends the oldest application, not the one asked for, when the page key of an application that has a relay key is made', () => {
    const w = world();
    filled(w, 'alice');
    const relayKey = issued(w, 'alice', 'one-more');
    const second = issued(w, 'alice', 'two-more');
    // Seven or eight keys held now: the page key of an application that already has a relay key must not end it.
    const pageKey = paged(w, 'alice', 'one-more');
    expect(w.keys.holds(relayKey.key.id)).toBe(true);
    expect(w.keys.holds(second.key.id)).toBe(true);
    expect(w.keys.find(pageKey.secret)).toEqual(pageKey.key);
    expect(w.keys.counts().keys).toBeLessThanOrEqual(KEYS_PER_SESSION);
  });

  it('takes the making of a key as a use too: a key found before the others were made is the oldest', () => {
    const w = world();
    const apps = Array.from({ length: KEYS_PER_SESSION }, (_, index) => `many-${String(index)}`);
    const mine = apps.map((slug, index) => {
      const each = issued(w, 'alice', slug);
      if (index === 0) w.keys.find(each.secret);
      return each;
    });
    issued(w, 'alice', 'one-more');
    expect(mine.map((each) => w.keys.holds(each.key.id))).toEqual([false, true, true, true, true, true, true, true]);
  });

  it('never ends a key of the application it makes one for, even when that application is the oldest', () => {
    const w = world();
    const apps = Array.from({ length: KEYS_PER_SESSION }, (_, index) => `many-${String(index)}`);
    const relays = apps.map((slug) => issued(w, 'alice', slug));
    const pageKey = paged(w, 'alice', present(apps[0], 'the first application'));
    expect(relays.map((each) => w.keys.holds(each.key.id))).toEqual([true, false, true, true, true, true, true, true]);
    expect(w.keys.find(pageKey.secret)).toEqual(pageKey.key);
    expect(w.keys.counts().keys).toBe(KEYS_PER_SESSION);
  });

  it('never ends another session’s key: with all 8 sessions full its own ask ends its own, and the others stand', () => {
    const w = world();
    const held = NAMES.map((name) => ({ name, keys: filled(w, name) }));
    expect(w.keys.counts().keys).toBe(MAX_SESSION_KEYS);
    const ended = vi.fn();
    held
      .filter(({ name }) => name !== OWNER)
      .forEach(({ keys }) => {
        keys.forEach((each) => w.keys.onEnd(each.key.id, ended));
      });
    const fresh = issued(w, OWNER, 'one-more');
    expect(ended).not.toHaveBeenCalled();
    held
      .filter(({ name }) => name !== OWNER)
      .forEach(({ keys }) => {
        keys.forEach((each) => {
          expect(w.keys.holds(each.key.id)).toBe(true);
        });
      });
    const owners = present(held.find(({ name }) => name === OWNER)?.keys, 'the owner’s keys');
    expect(owners.map((each) => w.keys.holds(each.key.id))).toEqual([false, false, true, true, true, true, true, true]);
    expect(w.keys.holds(fresh.key.id)).toBe(true);
    expect(w.keys.counts().keys).toBe(MAX_SESSION_KEYS - TWICE + 1);
  });

  it('ends only the replaced key when a key is made again at the limit, tells its listeners once, and ends no other application', () => {
    const w = world();
    const mine = filled(w, 'alice');
    const told = vi.fn();
    mine.forEach((each) => w.keys.onEnd(each.key.id, told));
    const again = issued(w, 'alice', FIRST_SLUG);
    expect(told).toHaveBeenCalledTimes(1);
    expect(w.keys.holds(again.key.id)).toBe(true);
    expect(w.keys.counts().keys).toBe(KEYS_PER_SESSION);
  });

  describe('with a stream or a call open under a key', () => {
    /** Whether each of the keys is held. */
    const heldOf = (w: World, keys: readonly { key: AppKey }[]): boolean[] =>
      keys.map((each) => w.keys.holds(each.key.id));

    it('ends first the application none of whose keys has a listener, though a listening one was used longer ago', () => {
      const w = world();
      const mine = filled(w, 'alice');
      const told = vi.fn();
      // A stream is open under the first application's relay key, the application used longest ago.
      w.keys.onEnd(present(mine[0], 'the first key').key.id, told);
      const fresh = issued(w, 'alice', 'one-more');
      expect(heldOf(w, mine)).toEqual([true, true, false, false, true, true, true, true]);
      expect(told).not.toHaveBeenCalled();
      expect(w.keys.holds(fresh.key.id)).toBe(true);
    });

    it('takes a listener on either key of an application as the application being in use', () => {
      const w = world();
      const mine = filled(w, 'alice');
      w.keys.onEnd(present(mine[1], 'the first page key').key.id, vi.fn());
      w.keys.onEnd(present(mine[3], 'the second page key').key.id, vi.fn());
      issued(w, 'alice', 'one-more');
      expect(heldOf(w, mine)).toEqual([true, true, true, true, false, false, true, true]);
    });

    it('ends the one without a listener that was used longest ago, among those without one', () => {
      const w = world();
      const mine = filled(w, 'alice');
      w.keys.onEnd(present(mine[0], 'the first key').key.id, vi.fn());
      w.keys.find(present(mine[2], 'the second relay key').secret);
      issued(w, 'alice', 'one-more');
      // The second application was found most recently, so the third, the oldest of the two without a listener, ends.
      expect(heldOf(w, mine)).toEqual([true, true, true, true, false, false, true, true]);
    });

    it('refuses busy, with a reason of its own, ends nothing and draws nothing when every other application has a listener', () => {
      const w = world();
      const mine = filled(w, 'alice');
      const told = vi.fn();
      const stops = SLUGS.map((_, index) => w.keys.onEnd(present(mine[index * TWICE], 'a relay key').key.id, told));
      const drawn = w.drawn.length;
      expect(w.keys.issue(relay('alice'), 'one-more')).toEqual(busy('session_keys_busy'));
      const code = opened(w, 'alice', 'one-more');
      expect(w.keys.trade(code, WEB)).toEqual(busy('session_keys_busy'));
      // The code is spent, as for any busy: the page asks for a new one.
      expect(w.keys.trade(code, WEB)).toEqual(invalid('no_such_code'));
      expect(heldOf(w, mine)).toEqual(mine.map(() => true));
      expect(w.keys.counts().keys).toBe(KEYS_PER_SESSION);
      expect(told).not.toHaveBeenCalled();
      expect(w.drawn).toHaveLength(drawn + 1);
      // A stream that ends frees its application: the next ask ends it.
      present(stops[0], 'the first stop')();
      issued(w, 'alice', 'one-more');
      expect(heldOf(w, mine)).toEqual([false, false, true, true, true, true, true, true]);
      expect(told).not.toHaveBeenCalled();
    });

    it('does not refuse another session for a listening session, and does not end a listening application of its own session for it', () => {
      const w = world();
      const mine = filled(w, 'alice');
      mine.forEach((each) => w.keys.onEnd(each.key.id, vi.fn()));
      expect(w.keys.issue(relay('alice'), 'one-more')).toEqual(busy('session_keys_busy'));
      expect(w.keys.issue(relay('bob'), 'chat').ok).toBe(true);
      expect(heldOf(w, mine)).toEqual(mine.map(() => true));
    });
  });

  describe('with the keys of one application under many origins', () => {
    const ORIGINS = Array.from({ length: KEYS_PER_SESSION }, (_, index) => `https://site-${String(index)}.example`);
    const EXTRA = 'https://site-extra.example';

    it('refuses, with a reason and without throwing, a key of that application when the session holds no other', () => {
      const w = world();
      const held = ORIGINS.map((origin) => paged(w, 'alice', 'chat', origin));
      expect(w.keys.counts().keys).toBe(KEYS_PER_SESSION);
      const code = opened(w, 'alice', 'chat', EXTRA);
      expect(w.keys.trade(code, EXTRA)).toEqual(busy('session_keys_one_application'));
      expect(w.keys.issue(relay('alice'), 'chat')).toEqual(busy('session_keys_one_application'));
      expect(w.keys.counts().keys).toBe(KEYS_PER_SESSION);
      expect(held.map((each) => w.keys.holds(each.key.id))).toEqual(held.map(() => true));
      expect(w.errors).toEqual([]);
    });

    it('lets another application take the room, ending all of the keys of that one', () => {
      const w = world();
      const held = ORIGINS.map((origin) => paged(w, 'alice', 'chat', origin));
      const fresh = issued(w, 'alice', 'notes');
      expect(held.map((each) => w.keys.holds(each.key.id))).toEqual(held.map(() => false));
      expect(w.keys.holds(fresh.key.id)).toBe(true);
    });
  });

  it('is told at once and not afterwards: a key ended for room finds nothing, and its onEnd runs once on the next tick', async () => {
    const w = world();
    const mine = filled(w, 'alice');
    const first = present(mine[0], 'the first key');
    issued(w, 'alice', 'one-more');
    expect(w.keys.find(first.secret)).toBeUndefined();
    const late = vi.fn();
    w.keys.onEnd(first.key.id, late);
    await flush();
    expect(late).toHaveBeenCalledTimes(1);
  });
});

describe('a clock that is set back', () => {
  it('refuses a code made after the time it now is, and spends it', () => {
    const w = world();
    w.sleepTo(OPENING_CODE_MS);
    const code = opened(w, 'alice');
    w.sleepTo(OPENING_CODE_MS - 1);
    expect(w.keys.trade(code, WEB)).toEqual(invalid('clock_set_back'));
    w.sleepTo(OPENING_CODE_MS);
    expect(w.keys.trade(code, WEB)).toEqual(invalid('no_such_code'));
  });

  it('does not let an untried code work for its 60 s and the time the clock was set back, either', () => {
    const w = world();
    const code = opened(w, 'alice');
    w.sleepTo(-(MINUTE_MS * TWICE));
    expect(w.keys.trade(code, WEB)).toEqual(invalid('clock_set_back'));
    expect(w.keys.counts()).toEqual({ keys: 0, codes: 0 });
  });

  it('works at exactly the moment a code or a key was made', () => {
    const w = world();
    const code = opened(w, 'alice');
    const traded = w.keys.trade(code, WEB);
    expect(traded.ok).toBe(true);
    const { secret } = issued(w, 'bob');
    expect(w.keys.find(secret)?.slug).toBe('chat');
  });

  it('ends a key found before its making, telling its listeners once, and it does not come back with the clock', () => {
    const w = world();
    w.sleepTo(OPENING_CODE_MS);
    const { secret, key } = issued(w, 'alice');
    const told = vi.fn();
    w.keys.onEnd(key.id, told);
    w.sleepTo(OPENING_CODE_MS - 1);
    expect(w.keys.find(secret)).toBeUndefined();
    expect(told).toHaveBeenCalledTimes(1);
    w.sleepTo(OPENING_CODE_MS);
    expect(w.keys.find(secret)).toBeUndefined();
    expect(w.keys.counts().keys).toBe(0);
  });

  it('does not leave codes and keys of the future holding room: they are dropped before a new one is counted', () => {
    const w = world();
    w.sleepTo(OPENING_CODE_MS);
    SLUGS.forEach((slug) => opened(w, 'alice', slug));
    filled(w, 'bob');
    w.sleepTo(0);
    expect(w.keys.openingCode(page('alice'), 'one-more').ok).toBe(true);
    expect(w.keys.counts().codes).toBe(1);
    expect(w.keys.issue(relay('bob'), 'one-more').ok).toBe(true);
    expect(w.keys.counts().keys).toBe(1);
  });
});

describe('an opening code', () => {
  it('is 64 hex from 32 random bytes, and no two are alike', () => {
    const w = world();
    const first = opened(w, 'alice', 'chat');
    const second = opened(w, 'alice', 'notes');
    expect(first).toMatch(HEX_64);
    expect(second).toMatch(HEX_64);
    expect(second).not.toBe(first);
    expect(w.drawn).toEqual([SECRET_BYTES, SECRET_BYTES]);
  });

  it('throws when it is asked for without an origin, naming no code', () => {
    const w = world();
    expect(() => w.keys.openingCode(relay('alice'), 'chat')).toThrow('origin');
    expect(w.drawn).toEqual([]);
  });

  it.each([
    'null',
    'https://beta.example.org/',
    'https://beta.example.org/path',
    'ftp://beta.example.org',
    '',
    ' https://beta.example.org',
  ])('throws for the origin %j, which is not a web origin', (origin) => {
    const w = world();
    expect(() => w.keys.openingCode(page('alice', origin), 'chat')).toThrow('web origin');
  });

  it('trades once for a page key tied to its session and origin, for its slug and user, then for nothing', () => {
    const w = world();
    const code = opened(w, 'alice', 'chat');
    const traded = w.keys.trade(code, WEB);
    if (!traded.ok) throw new Error('the code did not trade');
    expect(traded.secret).toMatch(HEX_64);
    expect(traded.key).toEqual({
      id: traded.key.id,
      slug: 'chat',
      user: userOf('alice'),
      expiresAt: START + APP_KEY_MS,
      session: { sid: sid('alice'), cal: calOf('alice'), origin: WEB },
    });
    expect(traded.key.id).toMatch(HEX_32);
    expect(w.keys.find(traded.secret)).toEqual(traded.key);
    expect(w.keys.trade(code, WEB)).toEqual(invalid('no_such_code'));
    expect(w.keys.find(code)).toBeUndefined();
  });

  it('works once when two ask for it at the same moment: one gets the key and the other nothing', async () => {
    const w = world();
    const code = opened(w, 'alice');
    const both = await Promise.all([
      Promise.resolve().then(() => w.keys.trade(code, WEB)),
      Promise.resolve().then(() => w.keys.trade(code, WEB)),
    ]);
    expect(both.filter((each) => each.ok)).toHaveLength(1);
    expect(both.filter((each) => !each.ok)).toEqual([invalid('no_such_code')]);
    expect(w.keys.counts()).toEqual({ keys: 1, codes: 0 });
  });

  it('works at 59,999 ms, and the key has the expiry of its trade, not of its code', () => {
    const w = world();
    const code = opened(w, 'alice');
    w.sleepTo(OPENING_CODE_MS - 1);
    const traded = w.keys.trade(code, WEB);
    expect(traded.ok && traded.key.expiresAt).toBe(START + OPENING_CODE_MS - 1 + APP_KEY_MS);
  });

  it('does not work at 60,000 ms, and is spent by the try, even if the clock goes back', () => {
    const w = world();
    const code = opened(w, 'alice');
    w.sleepTo(OPENING_CODE_MS);
    expect(w.keys.trade(code, WEB)).toEqual(invalid('code_expired'));
    w.sleepTo(0);
    expect(w.keys.trade(code, WEB)).toEqual(invalid('no_such_code'));
    expect(w.keys.counts()).toEqual({ keys: 0, codes: 0 });
  });

  it.each([
    ['no origin', null],
    ['another website', OTHER_WEB],
    ['the literal null of a sandboxed page', 'null'],
    ['the same host over http', 'http://beta.example.org'],
    ['the same host with a port', 'https://beta.example.org:8443'],
    ['the same origin with a trailing slash', 'https://beta.example.org/'],
    ['the same origin in capitals', 'HTTPS://BETA.EXAMPLE.ORG'],
    ['the origin with a space after it', 'https://beta.example.org '],
    ['an empty origin', ''],
  ])(
    'works only with its origin: %s makes no key, and spends the code, so the right origin then fails too',
    (_what, origin) => {
      const w = world();
      const code = opened(w, 'alice');
      expect(w.keys.trade(code, origin)).toEqual(invalid('wrong_origin'));
      expect(w.keys.trade(code, WEB)).toEqual(invalid('no_such_code'));
      expect(w.keys.counts()).toEqual({ keys: 0, codes: 0 });
    },
  );

  it('stays spent when its trade is refused for want of room: the page asks for a new code, which works once there is room', () => {
    const w = world();
    NAMES.forEach((name) => filled(w, name));
    const code = opened(w, NINTH);
    expect(w.keys.trade(code, WEB)).toEqual(busy('store_keys_full'));
    w.keys.endSession(sid('bob'));
    expect(w.keys.trade(code, WEB)).toEqual(invalid('no_such_code'));
    expect(w.keys.trade(opened(w, NINTH), WEB).ok).toBe(true);
  });

  it('is not a key, and a key is not a code', () => {
    const w = world();
    const code = opened(w, 'alice');
    const { secret } = issued(w, 'alice');
    expect(w.keys.find(code)).toBeUndefined();
    expect(w.keys.trade(secret, WEB)).toEqual(invalid('no_such_code'));
    expect(w.keys.trade(bytesOf('00', SECRET_BYTES), WEB)).toEqual(invalid('no_such_code'));
    expect(w.keys.trade('', WEB)).toEqual(invalid('no_such_code'));
    expect(w.keys.trade(code, WEB).ok).toBe(true);
  });

  it('is replaced by a second code for the same session and application: the first trades for nothing', () => {
    const w = world();
    const first = opened(w, 'alice', 'chat');
    const other = opened(w, 'alice', 'notes');
    const second = opened(w, 'alice', 'chat');
    expect(w.keys.counts().codes).toBe(TWICE);
    expect(w.keys.trade(first, WEB)).toEqual(invalid('no_such_code'));
    expect(w.keys.trade(second, WEB).ok).toBe(true);
    expect(w.keys.trade(other, WEB).ok).toBe(true);
  });

  it('keeps the first code when the draw for its replacement is faulty', () => {
    const draws = drawing(
      bytesOf('11', SECRET_BYTES), // the first code
      bytesOf('11', SECRET_BYTES), // the second code, a repeat
      bytesOf('22', SECRET_BYTES), // the secret of the key the first code trades for
      bytesOf('33', ID_BYTES), // its id
    );
    const keys = new SessionKeys({
      now: () => START,
      random: (bytes) => Buffer.from(draws(bytes), 'hex'),
      setTimer: () => () => undefined,
      onError: unexpected,
      hasApi: () => true,
      loginUser: LOGIN_USER,
    });
    const first = keys.openingCode(page('alice'), 'chat');
    if (!first.ok) throw new Error('the first code was refused');
    // The second draw repeats the first code: the source is broken, the ask throws, and the first code still trades.
    expect(() => keys.openingCode(page('alice'), 'chat')).toThrow('repeated an opening code');
    expect(keys.trade(first.code, WEB).ok).toBe(true);
  });

  it('is gone when its session ends, and the other sessions’ codes stay', () => {
    const w = world();
    const mine = opened(w, 'alice');
    const theirs = opened(w, 'bob');
    w.keys.endSession(sid('alice'));
    expect(w.keys.counts().codes).toBe(1);
    expect(w.keys.trade(mine, WEB)).toEqual(invalid('no_such_code'));
    expect(w.keys.trade(theirs, WEB).ok).toBe(true);
  });

  it('makes a page key that replaces the page key the same session already holds for the application, once', () => {
    const w = world();
    const first = paged(w, 'alice');
    const relayKey = issued(w, 'alice');
    const told = vi.fn();
    w.keys.onEnd(first.key.id, told);
    const second = paged(w, 'alice');
    expect(told).toHaveBeenCalledTimes(1);
    expect(w.keys.find(first.secret)).toBeUndefined();
    expect(w.keys.find(second.secret)).toEqual(second.key);
    expect(w.keys.find(relayKey.secret)).toEqual(relayKey.key);
  });
});

describe('find and onEnd', () => {
  it('looks a secret up only by its digest, so a guess one character off takes the same path as one far away', () => {
    const w = world();
    const { secret } = issued(w, 'alice');
    const near = `${secret.slice(0, -1)}${secret.endsWith('0') ? '1' : '0'}`;
    const far = bytesOf('00', SECRET_BYTES);
    const get = vi.spyOn(Map.prototype, 'get');
    const has = vi.spyOn(Map.prototype, 'has');
    let lookups: unknown[];
    try {
      w.keys.find(near);
      w.keys.find(far);
      w.keys.find(secret);
      lookups = [...get.mock.calls, ...has.mock.calls].map((call): unknown => call[0]);
    } finally {
      get.mockRestore();
      has.mockRestore();
    }
    const strings = lookups.filter((each): each is string => typeof each === 'string');
    expect(strings.toSorted(byCodeUnit)).toEqual([sha256(near), sha256(far), sha256(secret)].toSorted(byCodeUnit));
    expect(strings.some((each) => each.includes(secret) || each === near || each === far)).toBe(false);
  });

  it('ends an overdue key when it is found, telling its listeners once', () => {
    const w = world();
    const { secret, key } = issued(w, 'alice');
    const told = vi.fn();
    w.keys.onEnd(key.id, told);
    w.sleepTo(APP_KEY_MS);
    expect(w.keys.find(secret)).toBeUndefined();
    expect(told).toHaveBeenCalledTimes(1);
    w.advanceTo(APP_KEY_MS);
    expect(told).toHaveBeenCalledTimes(1);
  });

  it('tells a listener once at the timer, at end, at endSession and at endAll, whichever comes first', () => {
    const w = world();
    const byEnd = issued(w, 'alice');
    const bySession = issued(w, 'bob');
    const byTimer = issued(w, 'carol');
    const byAll = issued(w, 'dave');
    const told = [byEnd, bySession, byTimer, byAll].map((each) => {
      const listener = vi.fn();
      w.keys.onEnd(each.key.id, listener);
      return listener;
    });
    w.keys.end(byEnd.key.id);
    w.keys.endSession(sid('bob'));
    w.advanceTo(APP_KEY_MS);
    w.keys.endAll();
    w.keys.end(byEnd.key.id);
    w.keys.endSession(sid('bob'));
    w.keys.endAll();
    told.forEach((each) => {
      expect(each).toHaveBeenCalledTimes(1);
    });
  });

  it('tells every listener, one for each call, and not one whose stop function ran', () => {
    const w = world();
    const { key } = issued(w, 'alice');
    const ended = vi.fn();
    const stopped = vi.fn();
    w.keys.onEnd(key.id, ended);
    w.keys.onEnd(key.id, ended);
    w.keys.onEnd(key.id, stopped)();
    w.keys.end(key.id);
    expect(ended).toHaveBeenCalledTimes(TWICE);
    expect(stopped).not.toHaveBeenCalled();
  });

  describe('for a key that has already ended', () => {
    it.each<[string, (w: World, id: string) => void]>([
      [
        'ended by `end`',
        (w, id) => {
          w.keys.end(id);
        },
      ],
      [
        'ended with its session',
        (w) => {
          w.keys.endSession(sid('alice'));
        },
      ],
      [
        'ended by endAll',
        (w) => {
          w.keys.endAll();
        },
      ],
      [
        'expired by its timer',
        (w) => {
          w.advanceTo(APP_KEY_MS);
        },
      ],
      [
        'replaced by a newer key',
        (w) => {
          issued(w, 'alice');
        },
      ],
    ])('runs the listener once, after onEnd returns, for a key %s', async (_how, finish) => {
      const w = world();
      const { key } = issued(w, 'alice');
      finish(w, key.id);
      const ended = vi.fn();
      w.keys.onEnd(key.id, ended);
      expect(ended).not.toHaveBeenCalled();
      await flush();
      expect(ended).toHaveBeenCalledTimes(1);
    });

    it('runs the listener for a key the clock has ended but nothing yet noticed, and for an id no key ever had', async () => {
      const w = world();
      const { secret, key } = issued(w, 'alice');
      w.sleepTo(APP_KEY_MS);
      const slept = vi.fn();
      const never = vi.fn();
      w.keys.onEnd(key.id, slept);
      w.keys.onEnd('never made', never);
      await flush();
      expect(slept).toHaveBeenCalledTimes(1);
      expect(never).toHaveBeenCalledTimes(1);
      expect(w.keys.find(secret)).toBeUndefined();
    });

    it('does not run a listener whose stop function was called first, and lets a listener call its own', async () => {
      const w = world();
      const { key } = issued(w, 'alice');
      w.keys.end(key.id);
      const ended = vi.fn();
      w.keys.onEnd(key.id, ended)();
      const calls: string[] = [];
      const stop = w.keys.onEnd(key.id, () => {
        stop();
        calls.push('ended');
      });
      await flush();
      expect(ended).not.toHaveBeenCalled();
      expect(calls).toEqual(['ended']);
    });
  });
});

describe('endSession, endAll and end', () => {
  it('endSession ends only that session’s keys and codes, each listener once, and no other session’s', () => {
    const w = world();
    const mine = [issued(w, 'alice', 'chat'), paged(w, 'alice', 'chat'), issued(w, 'alice', 'notes')];
    const theirs = [issued(w, 'bob', 'chat'), paged(w, 'bob', 'chat')];
    const myCode = opened(w, 'alice', 'tasks');
    const theirCode = opened(w, 'bob', 'tasks');
    const listen = (each: { key: AppKey }): ReturnType<typeof vi.fn> => {
      const listener = vi.fn();
      w.keys.onEnd(each.key.id, listener);
      return listener;
    };
    const mineTold = mine.map(listen);
    const theirsTold = theirs.map(listen);
    w.keys.endSession(sid('alice'));
    w.keys.endSession(sid('alice'));
    mineTold.forEach((each) => {
      expect(each).toHaveBeenCalledTimes(1);
    });
    theirsTold.forEach((each) => {
      expect(each).not.toHaveBeenCalled();
    });
    mine.forEach((each) => {
      expect(w.keys.find(each.secret)).toBeUndefined();
    });
    theirs.forEach((each) => {
      expect(w.keys.find(each.secret)).toEqual(each.key);
    });
    expect(w.keys.trade(myCode, WEB)).toEqual(invalid('no_such_code'));
    expect(w.keys.trade(theirCode, WEB).ok).toBe(true);
    expect(w.timers.filter((each) => each.cancelled)).toHaveLength(mine.length);
  });

  it('endAll ends every key and code, each listener once, and while it runs no key or code is made', () => {
    const w = world();
    const held = [issued(w, 'alice'), issued(w, 'bob'), paged(w, 'carol')];
    const code = opened(w, 'dave');
    const during: unknown[] = [];
    const told = vi.fn();
    held.forEach((each, index) => {
      w.keys.onEnd(each.key.id, () => {
        told();
        if (index === 0)
          during.push(
            w.keys.issue(relay('erin'), 'chat'),
            w.keys.openingCode(page('erin'), 'chat'),
            w.keys.trade(code, WEB),
          );
      });
    });
    w.keys.endAll();
    expect(told).toHaveBeenCalledTimes(held.length);
    expect(during).toEqual([busy('closing'), busy('closing'), invalid('no_such_code')]);
    expect(w.keys.counts()).toEqual({ keys: 0, codes: 0 });
    expect(w.keys.issue(relay('erin'), 'chat').ok).toBe(true);
  });

  it('end names one key by id and ignores an id that names none', () => {
    const w = world();
    const mine = issued(w, 'alice');
    const theirs = issued(w, 'bob');
    const mineTold = vi.fn();
    const theirsTold = vi.fn();
    w.keys.onEnd(mine.key.id, mineTold);
    w.keys.onEnd(theirs.key.id, theirsTold);
    w.keys.end('no such key');
    w.keys.end(mine.key.id);
    expect(mineTold).toHaveBeenCalledTimes(1);
    expect(theirsTold).not.toHaveBeenCalled();
    expect(w.keys.find(theirs.secret)).toEqual(theirs.key);
  });

  it('holds says which ids are held now, and no other store’s', () => {
    const w = world();
    const { key } = issued(w, 'alice');
    expect(w.keys.holds(key.id)).toBe(true);
    expect(w.keys.holds(bytesOf('ab', ID_BYTES))).toBe(false);
    w.keys.end(key.id);
    expect(w.keys.holds(key.id)).toBe(false);
  });

  it('has every key gone before the first listener runs, so a listener finds none of the session’s keys', () => {
    const w = world();
    const first = issued(w, 'alice', 'chat');
    const second = issued(w, 'alice', 'notes');
    let seen: (AppKey | undefined)[] = [];
    w.keys.onEnd(first.key.id, () => {
      seen = [w.keys.find(first.secret), w.keys.find(second.secret)];
    });
    w.keys.endSession(sid('alice'));
    expect(seen).toEqual([undefined, undefined]);
  });
});

describe('a listener that throws, or ends another key', () => {
  const boom = new Error('boom');
  const bang = new Error('bang');

  it('reaches onError after every listener of every key has run, in order, and endSession throws nothing', () => {
    const w = world();
    const first = issued(w, 'alice', 'chat');
    const second = issued(w, 'alice', 'notes');
    const order: string[] = [];
    w.keys.onEnd(first.key.id, () => {
      order.push(`first ${String(w.errors.length)}`);
      throw boom;
    });
    w.keys.onEnd(first.key.id, () => {
      order.push(`first again ${String(w.errors.length)}`);
    });
    w.keys.onEnd(second.key.id, () => {
      order.push(`second ${String(w.errors.length)}`);
      throw bang;
    });
    expect(() => {
      w.keys.endSession(sid('alice'));
    }).not.toThrow();
    expect(order).toEqual(['first 0', 'first again 0', 'second 0']);
    expect(w.errors).toEqual([boom, bang]);
    expect(w.keys.counts().keys).toBe(0);
  });

  it('reaches onError at the timer, at find, at replacement and at end, and each throw never leaves the call that ran it', async () => {
    const w = world();
    const viaTimer = issued(w, 'alice', 'chat');
    w.keys.onEnd(viaTimer.key.id, () => {
      throw boom;
    });
    const viaFind = issued(w, 'bob', 'chat');
    w.keys.onEnd(viaFind.key.id, () => {
      throw boom;
    });
    const viaReplacement = issued(w, 'carol', 'chat');
    w.keys.onEnd(viaReplacement.key.id, () => {
      throw boom;
    });
    expect(() => issued(w, 'carol', 'chat')).not.toThrow();
    expect(w.errors).toEqual([boom]);
    const viaEnded = issued(w, 'dave', 'chat');
    w.keys.end(viaEnded.key.id);
    w.keys.onEnd(viaEnded.key.id, () => {
      throw bang;
    });
    expect(w.errors).toEqual([boom]);
    await flush();
    expect(w.errors).toEqual([boom, bang]);
    w.sleepTo(APP_KEY_MS);
    expect(w.keys.find(viaFind.secret)).toBeUndefined();
    expect(w.errors).toEqual([boom, bang, boom]);
    w.advanceTo(APP_KEY_MS);
    expect(w.errors).toEqual([boom, bang, boom, boom]);
  });

  it('may end another session’s key from its listener: that key ends once, its listeners run once, and the rest go on', () => {
    const w = world();
    const mine = issued(w, 'alice');
    const mineToo = issued(w, 'alice', 'notes');
    const theirs = issued(w, 'bob');
    const theirsTold = vi.fn();
    const after = vi.fn();
    w.keys.onEnd(mine.key.id, () => {
      w.keys.end(theirs.key.id);
      w.keys.end(mineToo.key.id);
      w.keys.endSession(sid('bob'));
    });
    w.keys.onEnd(theirs.key.id, theirsTold);
    w.keys.onEnd(mineToo.key.id, after);
    w.keys.endSession(sid('alice'));
    expect(theirsTold).toHaveBeenCalledTimes(1);
    expect(after).toHaveBeenCalledTimes(1);
    expect(w.errors).toEqual([]);
    expect(w.keys.counts().keys).toBe(0);
    expect(w.keys.find(theirs.secret)).toBeUndefined();
  });

  it('may make a key for another session from its listener, which then stands', () => {
    const w = world();
    const mine = issued(w, 'alice');
    let made: ReturnType<SessionKeys['issue']> | undefined;
    w.keys.onEnd(mine.key.id, () => {
      made = w.keys.issue(relay('bob'), 'chat');
    });
    w.keys.endSession(sid('alice'));
    expect(made?.ok).toBe(true);
    expect(w.keys.counts().keys).toBe(1);
  });
});

describe('what the store keeps and says', () => {
  it('holds no code and no secret, a live one, a spent one or an ended one, only their SHA-256 digests', () => {
    const w = world();
    const live = opened(w, 'alice', 'chat');
    const spentCode = opened(w, 'alice', 'notes');
    const spent = w.keys.trade(spentCode, WEB);
    if (!spent.ok) throw new Error('the code did not trade');
    const relayKey = issued(w, 'bob');
    const ended = issued(w, 'carol');
    w.keys.endSession(sid('carol'));
    const held = heldStrings(w.keys);
    [live, spentCode, spent.secret, relayKey.secret, ended.secret].forEach((hidden) => {
      expect(held.filter((each) => each.includes(hidden))).toEqual([]);
    });
    expect(held).toContain(sha256(live));
    expect(held).toContain(sha256(spent.secret));
    expect(held).toContain(sha256(relayKey.secret));
    expect(held).not.toContain(sha256(ended.secret));
    expect(held).not.toContain(sha256(spentCode));
  });

  it('shows no secret or code in its string, JSON or inspected form, nor in a key’s, nor in a clone of a key', () => {
    const w = world();
    const code = opened(w, 'alice', 'chat');
    const relayKey = issued(w, 'bob');
    const pageKey = paged(w, 'carol');
    const hidden = [code, relayKey.secret, pageKey.secret];
    const forms = [
      Object.prototype.toString.call(w.keys),
      JSON.stringify(w.keys),
      inspect(w.keys, { depth: null, showHidden: true }),
      Object.prototype.toString.call(relayKey.key),
      JSON.stringify(relayKey.key),
      inspect(relayKey.key, { depth: null, showHidden: true }),
      JSON.stringify(structuredClone(pageKey.key)),
      inspect(structuredClone(pageKey.key), { depth: null, showHidden: true }),
    ];
    forms.forEach((form) => {
      hidden.forEach((secret) => {
        expect(form).not.toContain(secret);
      });
    });
  });

  it('says in no refusal or thrown error which secret or code it held', () => {
    const w = world((slug) => slug !== 'bare');
    const code = opened(w, 'alice', 'chat');
    const relayKey = issued(w, 'bob');
    const attempts: (() => unknown)[] = [
      () => w.keys.issue(relay('carol'), 'bare'),
      () => w.keys.trade(code, OTHER_WEB),
      () => w.keys.trade(relayKey.secret, WEB),
      () => w.keys.issue({ ...relay('bob'), sid: relayKey.secret }, 'chat'),
      () => w.keys.issue({ ...relay('bob'), cal: relayKey.secret }, 'chat'),
      () => w.keys.openingCode({ ...page('bob'), origin: relayKey.secret }, 'chat'),
      () => w.keys.issue({ ...relay('bob'), role: relayKey.secret as Role }, 'chat'),
    ];
    const messages = attempts.map((attempt) => {
      try {
        return JSON.stringify(attempt());
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    });
    messages.forEach((message) => {
      expect(message).not.toContain(code);
      expect(message).not.toContain(relayKey.secret);
    });
    expect(messages).toHaveLength(attempts.length);
  });

  it('is refused when the random source gives fewer bytes than asked, and says only the counts', () => {
    const keys = new SessionKeys({
      now: () => START,
      random: () => Buffer.alloc(SHORT_DRAW, 1),
      setTimer: () => () => undefined,
      onError: unexpected,
      hasApi: () => true,
      loginUser: LOGIN_USER,
    });
    expect(() => keys.issue(relay('alice'), 'chat')).toThrow('asked for 32 random bytes and got 8');
    expect(() => keys.openingCode(page('alice'), 'chat')).toThrow('asked for 32 random bytes and got 8');
    expect(keys.counts()).toEqual({ keys: 0, codes: 0 });
  });

  it.each([
    ['secret', '03', '05'],
    ['id', '05', '04'],
  ])(
    'is refused when it repeats a key’s %s: the first key stands, nothing is half made, and the error holds no value',
    (_what, secret, id) => {
      const draws = drawing(
        bytesOf('03', SECRET_BYTES), // the first key's secret
        bytesOf('04', ID_BYTES), // its id
        bytesOf(secret, SECRET_BYTES), // the second key's secret: a repeat, or not
        bytesOf(id, ID_BYTES), // its id: a repeat, or not
      );
      const timers: { cancelled: boolean }[] = [];
      const keys = new SessionKeys({
        now: () => START,
        random: (bytes) => Buffer.from(draws(bytes), 'hex'),
        setTimer: () => {
          const timer = { cancelled: false };
          timers.push(timer);
          return () => {
            timer.cancelled = true;
          };
        },
        onError: unexpected,
        hasApi: () => true,
        loginUser: LOGIN_USER,
      });
      const first = keys.issue(relay('alice'), 'chat');
      if (!first.ok) throw new Error('the first key was refused');
      let message = '';
      try {
        keys.issue(relay('bob'), 'chat');
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).toContain('repeated a key');
      expect(message).not.toContain(bytesOf(secret, SECRET_BYTES));
      expect(message).not.toContain(bytesOf(id, ID_BYTES));
      expect(keys.find(first.secret)).toEqual(first.key);
      expect(keys.counts()).toEqual({ keys: 1, codes: 0 });
      expect(timers.filter((each) => each.cancelled)).toHaveLength(timers.length - 1);
    },
  );

  it('keeps a third of its work for nobody: three sessions, three keys, three listeners, each once', () => {
    const w = world();
    const three = ['alice', 'bob', 'carol'].map((name) => issued(w, name));
    const told = three.map((each) => {
      const listener = vi.fn();
      w.keys.onEnd(each.key.id, listener);
      return listener;
    });
    w.keys.endAll();
    expect(told.map((each) => each.mock.calls.length)).toEqual([1, 1, 1]);
    expect(three).toHaveLength(THRICE);
  });
});
