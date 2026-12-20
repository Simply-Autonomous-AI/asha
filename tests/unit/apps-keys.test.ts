// A2 (docs/plans/chat.md, R3; step 2): the application keys. An opening code works once and for 60 s; the key it trades
// for works for 12 hours at most, and not a millisecond later; either end, at expiry, at `end` or for the 101st key,
// tells each listener once, and a listener's error goes to `onError` and nowhere else; the store keeps digests, never a
// code or a secret. The clock and the timers are injected, so a test moves time and decides whether any timer runs (a
// Mac that slept runs none until it wakes).

import { createHash } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import { APP_KEY_MS, AppKeys, OPENING_CODE_MS } from '../../src/daemon/apps/keys.js';
import { present } from '../../src/shared/assert-present.js';
import { drawing } from '../helpers/fakes.js';

/** An arbitrary start for the clock, in milliseconds. */
const START = 1_800_000_000_000;

/** What the store holds at most: its own limits (docs/plans/chat.md step 2). */
const CODE_LIMIT = 32;
const KEY_LIMIT = 100;

/** The bytes in a code or a secret, and in an id. */
const SECRET_BYTES = 32;
const ID_BYTES = 16;

const TWICE = 2;
const SHORT_DRAW = 8;

/**
 * A code or a secret: exactly 64 lowercase hex digits. `a1` repeated 32 times matches; `A1` repeated 32 times and `a1`
 * repeated 31 times do not.
 * https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B64%7D%24&testString=a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1
 */
const HEX_64 = /^[0-9a-f]{64}$/;

/**
 * A key's id: exactly 32 lowercase hex digits. `a1` repeated 16 times matches; the 64 digits of a secret do not.
 * https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B32%7D%24&testString=a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1
 */
const HEX_32 = /^[0-9a-f]{32}$/;

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/** `byte`, two hex digits, repeated `count` times: the hex of a draw of `count` equal bytes. */
const bytesOf = (byte: string, count: number): string => byte.repeat(count);

interface Timer {
  readonly at: number;
  readonly ms: number;
  readonly run: () => void;
  cancelled: boolean;
  /** Set by the fixture when it runs the timer, as a real timer runs once, whatever the code under test does. */
  ran: boolean;
}

/** The `onError` of a store no listener of which should fail: any error it is given fails the test. */
const unexpected = (error: unknown): never => {
  throw error;
};

/**
 * The store over a clock the test moves and timers it runs by hand. `random` is a distinct run of bytes for each draw
 * (the digest of a counter), so no two codes, secrets or ids repeat.
 */
function fixture(): {
  readonly keys: AppKeys;
  readonly timers: readonly Timer[];
  readonly drawn: number[];
  /** Each error the store gave its `onError`, in order. */
  readonly errors: unknown[];
  /** Moves the clock to `START + offset` and runs, once and in order, each timer that came due and was not cancelled. */
  advanceTo: (offset: number) => void;
  /** Moves the clock to `START + offset` and runs no timer: a Mac that slept through them. */
  sleepTo: (offset: number) => void;
} {
  let time = START;
  let counter = 0;
  const timers: Timer[] = [];
  const drawn: number[] = [];
  const errors: unknown[] = [];
  const keys = new AppKeys({
    now: () => time,
    random: (bytes) => {
      drawn.push(bytes);
      counter += 1;
      return createHash('sha256')
        .update(`draw ${String(counter)}`)
        .digest()
        .subarray(0, bytes);
    },
    setTimer: (ms, run) => {
      const timer: Timer = { at: time + ms, ms, run, cancelled: false, ran: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    onError: (error) => {
      errors.push(error);
    },
  });
  return {
    keys,
    timers,
    drawn,
    errors,
    advanceTo: (offset) => {
      time = START + offset;
      timers
        .filter((each) => !each.ran && !each.cancelled && each.at <= time)
        .sort((a, b) => a.at - b.at)
        .forEach((timer) => {
          // One timer's run can cancel another (an eviction), so each is asked again as its turn comes.
          if (timer.ran || timer.cancelled) return;
          timer.ran = true;
          timer.run();
        });
    },
    sleepTo: (offset) => {
      time = START + offset;
    },
  };
}

type Fixture = ReturnType<typeof fixture>;

/** A key made now: its code traded at once. */
function made(f: Fixture, slug = 'chat', user = 'alice'): { secret: string; id: string } {
  const traded = f.keys.trade(f.keys.openingCode(slug, user));
  const { secret, key } = present(traded, 'the key the fixture traded its own code for');
  return { secret, id: key.id };
}

/** Trades `code`, made for chat and alice now, and holds that it gave a key for them whose secret finds that key again. */
function expectTradedForAlice(f: Fixture, code: string): void {
  const traded = present(f.keys.trade(code), 'the trade of a code the store made');
  expect(traded.key).toMatchObject({ slug: 'chat', user: 'alice', expiresAt: START + APP_KEY_MS });
  expect(f.keys.find(traded.secret)).toEqual(traded.key);
}

/** The keys made now, `count` of them, the oldest first. */
const madeMany = (f: Fixture, count: number): { secret: string; id: string }[] =>
  Array.from({ length: count }, () => made(f));

/** Waits for the microtasks queued so far. */
const flush = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

/**
 * Every string a value holds, found by walking its own properties, its maps' keys and values, its sets' members and its
 * arrays, with each buffer's bytes as hex and as text. A closure's captured variables are not reachable here.
 */
function strings(root: unknown): string[] {
  const seen = new Set<unknown>();
  const found: string[] = [];
  const visit = (value: unknown): void => {
    if (typeof value === 'string') found.push(value);
    if (ArrayBuffer.isView(value)) {
      const bytes = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      found.push(bytes.toString('hex'), bytes.toString('utf8'));
    }
    if (typeof value !== 'object' || value === null || seen.has(value) || ArrayBuffer.isView(value)) return;
    seen.add(value);
    if (value instanceof Map) {
      value.forEach((each, name) => {
        visit(name);
        visit(each);
      });
    } else if (value instanceof Set) {
      value.forEach((each) => {
        visit(each);
      });
    } else {
      Reflect.ownKeys(value).forEach((name) => {
        visit(name);
        visit(Reflect.get(value, name));
      });
    }
  };
  visit(root);
  return found;
}

describe('opening codes', () => {
  it('is 64 lowercase hex characters from 32 random bytes, and no two are alike', () => {
    const f = fixture();
    const first = f.keys.openingCode('chat', 'alice');
    const second = f.keys.openingCode('chat', 'alice');
    expect(first).toMatch(HEX_64);
    expect(second).toMatch(HEX_64);
    expect(second).not.toBe(first);
    expect(f.drawn).toEqual([SECRET_BYTES, SECRET_BYTES]);
  });

  it('trades for a key once, then for nothing', () => {
    const f = fixture();
    const code = f.keys.openingCode('chat', 'alice');
    const traded = f.keys.trade(code);
    expect(traded?.secret).toMatch(HEX_64);
    expect(traded?.key).toEqual({ id: traded?.key.id, slug: 'chat', user: 'alice', expiresAt: START + APP_KEY_MS });
    expect(traded?.key.id).toMatch(HEX_32);
    expect(f.keys.trade(code)).toBeUndefined();
  });

  it('works at 59,999 ms, for the slug and user its own code named', () => {
    const f = fixture();
    f.keys.openingCode('chat', 'alice');
    const theirs = f.keys.openingCode('image-generation', 'bob');
    f.sleepTo(OPENING_CODE_MS - 1);
    const traded = present(f.keys.trade(theirs), 'the key the second code trades for');
    expect(traded.key).toEqual({
      id: traded.key.id,
      slug: 'image-generation',
      user: 'bob',
      expiresAt: START + OPENING_CODE_MS - 1 + APP_KEY_MS,
    });
    expect(f.keys.find(traded.secret)).toEqual(traded.key);
  });

  it('does not work at 60,000 ms, and is spent by the try', () => {
    const f = fixture();
    const code = f.keys.openingCode('chat', 'alice');
    f.sleepTo(OPENING_CODE_MS);
    expect(f.keys.trade(code)).toBeUndefined();
    f.sleepTo(0);
    expect(f.keys.trade(code)).toBeUndefined();
  });

  it('gives a key the expiry of its trade, not of its code', () => {
    const f = fixture();
    const code = f.keys.openingCode('chat', 'alice');
    f.sleepTo(OPENING_CODE_MS - 1);
    expect(f.keys.trade(code)?.key.expiresAt).toBe(START + OPENING_CODE_MS - 1 + APP_KEY_MS);
  });

  it('is refused when it is not one this store made, and is not a key', () => {
    const f = fixture();
    const code = f.keys.openingCode('chat', 'alice');
    expect(f.keys.trade(bytesOf('00', SECRET_BYTES))).toBeUndefined();
    expect(f.keys.trade('')).toBeUndefined();
    expect(f.keys.find(code)).toBeUndefined();
    f.keys.trade(code);
    expect(f.keys.find(code)).toBeUndefined();
  });

  it('keeps the newest 32: the 33rd ends the oldest', () => {
    const f = fixture();
    const codes = Array.from({ length: CODE_LIMIT + 1 }, () => f.keys.openingCode('chat', 'alice'));
    expect(f.keys.trade(present(codes[0], 'the first code'))).toBeUndefined();
    codes.slice(1).forEach((code) => {
      expectTradedForAlice(f, code);
    });
  });

  it('does not count a spent code against the 32', () => {
    const f = fixture();
    f.keys.trade(f.keys.openingCode('chat', 'alice'));
    const codes = Array.from({ length: CODE_LIMIT }, () => f.keys.openingCode('chat', 'alice'));
    codes.forEach((code) => {
      expectTradedForAlice(f, code);
    });
  });
});

describe('application keys', () => {
  it('finds a key by its secret, for the slug and user its code named', () => {
    const f = fixture();
    const mine = made(f, 'chat', 'alice');
    const theirs = made(f, 'image-generation', 'bob');
    expect(f.keys.find(mine.secret)).toEqual({
      id: mine.id,
      slug: 'chat',
      user: 'alice',
      expiresAt: START + APP_KEY_MS,
    });
    expect(f.keys.find(theirs.secret)).toEqual({
      id: theirs.id,
      slug: 'image-generation',
      user: 'bob',
      expiresAt: START + APP_KEY_MS,
    });
    expect(f.keys.find(bytesOf('00', SECRET_BYTES))).toBeUndefined();
    expect(f.keys.find('')).toBeUndefined();
  });

  it('is 256 random bits, and its id is a separate draw, neither the secret nor derived from it', () => {
    const f = fixture();
    const { secret, id } = made(f);
    expect(secret).toMatch(HEX_64);
    expect(f.drawn).toEqual([SECRET_BYTES, SECRET_BYTES, ID_BYTES]);
    expect(id).toMatch(HEX_32);
    expect(id).not.toBe(secret);
    expect(secret).not.toContain(id);
    expect(id).not.toBe(sha256(secret));
    expect(sha256(secret)).not.toContain(id);
    expect(made(f).id).not.toBe(id);
  });

  it('cannot be changed through what find returns', () => {
    const f = fixture();
    const { secret } = made(f, 'chat', 'alice');
    const key = f.keys.find(secret);
    expect(Object.isFrozen(key)).toBe(true);
    expect(() => {
      (key as { user: string }).user = 'bob';
    }).toThrow(TypeError);
    expect(f.keys.find(secret)?.user).toBe('alice');
  });

  it('works at 43,199,999 ms, each secret for its own key', () => {
    const f = fixture();
    const mine = made(f, 'chat', 'alice');
    const theirs = made(f, 'image-generation', 'bob');
    f.sleepTo(APP_KEY_MS - 1);
    expect(f.keys.find(theirs.secret)).toEqual({
      id: theirs.id,
      slug: 'image-generation',
      user: 'bob',
      expiresAt: START + APP_KEY_MS,
    });
    expect(f.keys.find(mine.secret)).toEqual({
      id: mine.id,
      slug: 'chat',
      user: 'alice',
      expiresAt: START + APP_KEY_MS,
    });
  });

  it('does not work at 43,200,000 ms, though no timer has run', () => {
    const f = fixture();
    const { secret } = made(f);
    f.sleepTo(APP_KEY_MS);
    expect(f.keys.find(secret)).toBeUndefined();
  });

  it('sets one timer for the 12 hours, and cancels it when the key ends before', () => {
    const f = fixture();
    const { id } = made(f);
    expect(f.timers.map((each) => each.ms)).toEqual([APP_KEY_MS]);
    f.keys.end(id);
    expect(f.timers.map((each) => each.cancelled)).toEqual([true]);
  });

  it('is ended by its timer at 12 hours, and refused from then on', () => {
    const f = fixture();
    const { secret } = made(f);
    f.advanceTo(APP_KEY_MS);
    expect(f.timers.map((each) => each.ran)).toEqual([true]);
    expect(f.keys.find(secret)).toBeUndefined();
  });

  it('keeps the newest 100: the 101st ends the oldest, and the others stay', () => {
    const f = fixture();
    const first100 = madeMany(f, KEY_LIMIT);
    const newest = made(f);
    const [oldest, ...rest] = first100;
    expect(f.keys.find(present(oldest, 'the oldest key').secret)).toBeUndefined();
    [...rest, newest].forEach((each) => {
      expect(f.keys.find(each.secret)?.id).toBe(each.id);
    });
    expect(f.timers.filter((each) => each.cancelled)).toHaveLength(1);
  });
});

describe('onEnd', () => {
  it('runs once at expiry, whether the timer or the clock gets there first', () => {
    const byTimer = fixture();
    const timed = vi.fn();
    byTimer.keys.onEnd(made(byTimer).id, timed);
    byTimer.advanceTo(APP_KEY_MS - 1);
    expect(timed).not.toHaveBeenCalled();
    byTimer.advanceTo(APP_KEY_MS);
    expect(timed).toHaveBeenCalledTimes(1);

    const byClock = fixture();
    const slept = vi.fn();
    const { secret, id } = made(byClock);
    byClock.keys.onEnd(id, slept);
    byClock.sleepTo(APP_KEY_MS);
    expect(slept).not.toHaveBeenCalled();
    expect(byClock.keys.find(secret)).toBeUndefined();
    expect(slept).toHaveBeenCalledTimes(1);
    byClock.advanceTo(APP_KEY_MS);
    byClock.keys.end(id);
    expect(slept).toHaveBeenCalledTimes(1);
  });

  it('runs once at end, and ending twice or ending an unknown id does nothing more', () => {
    const f = fixture();
    const { id } = made(f);
    const ended = vi.fn();
    f.keys.onEnd(id, ended);
    f.keys.end(id);
    expect(ended).toHaveBeenCalledTimes(1);
    f.keys.end(id);
    f.keys.end('no such key');
    f.advanceTo(APP_KEY_MS);
    expect(ended).toHaveBeenCalledTimes(1);
  });

  it('ends only the key it names, and tells only that key’s listeners', () => {
    const f = fixture();
    const mine = made(f);
    const theirs = made(f);
    const mineEnded = vi.fn();
    const theirsEnded = vi.fn();
    f.keys.onEnd(mine.id, mineEnded);
    f.keys.onEnd(theirs.id, theirsEnded);
    f.keys.end(mine.id);
    expect(mineEnded).toHaveBeenCalledTimes(1);
    expect(theirsEnded).not.toHaveBeenCalled();
    expect(f.keys.find(mine.secret)).toBeUndefined();
    expect(f.keys.find(theirs.secret)?.id).toBe(theirs.id);
  });

  it('tells the listeners of a key the 101st evicted, once, and no other key’s', () => {
    const f = fixture();
    const [first, second] = madeMany(f, KEY_LIMIT);
    const evicted = vi.fn();
    const kept = vi.fn();
    f.keys.onEnd(present(first, 'the oldest key').id, evicted);
    f.keys.onEnd(present(second, 'the second key').id, kept);
    made(f);
    expect(evicted).toHaveBeenCalledTimes(1);
    expect(kept).not.toHaveBeenCalled();
    f.advanceTo(APP_KEY_MS);
    expect(evicted).toHaveBeenCalledTimes(1);
  });

  it('tells every listener, one for each call even of the same function, and not one whose stop function ran', () => {
    const f = fixture();
    const { id } = made(f);
    const ended = vi.fn();
    const other = vi.fn();
    const stopped = vi.fn();
    f.keys.onEnd(id, ended);
    f.keys.onEnd(id, ended);
    f.keys.onEnd(id, other);
    f.keys.onEnd(id, stopped)();
    f.keys.end(id);
    expect(ended).toHaveBeenCalledTimes(TWICE);
    expect(other).toHaveBeenCalledTimes(1);
    expect(stopped).not.toHaveBeenCalled();
  });

  it('stops one of two registrations of the same function and leaves the other', () => {
    const f = fixture();
    const { id } = made(f);
    const ended = vi.fn();
    f.keys.onEnd(id, ended);
    f.keys.onEnd(id, ended)();
    f.keys.end(id);
    expect(ended).toHaveBeenCalledTimes(1);
  });

  describe('for a key that has already ended', () => {
    // The listener runs once, on the next microtask: never before `onEnd` returns, so the caller has the stop function
    // in hand (`const stop = keys.onEnd(id, () => { stop(); })` works), and never not at all.
    it.each<[string, (f: Fixture, id: string) => void]>([
      [
        'ended by `end`',
        (f, id) => {
          f.keys.end(id);
        },
      ],
      [
        'expired by its timer',
        (f) => {
          f.advanceTo(APP_KEY_MS);
        },
      ],
      ['evicted by the 101st', (f) => made(f)],
    ])('runs the listener once after onEnd returns, for a key %s', async (_how, finish) => {
      const f = fixture();
      const [first] = madeMany(f, KEY_LIMIT);
      const { id } = present(first, 'the oldest key');
      finish(f, id);
      const ended = vi.fn();
      f.keys.onEnd(id, ended);
      expect(ended).not.toHaveBeenCalled();
      await flush();
      expect(ended).toHaveBeenCalledTimes(1);
      f.advanceTo(APP_KEY_MS);
      await flush();
      expect(ended).toHaveBeenCalledTimes(1);
    });

    it('runs the listener for a key the clock has ended but nothing yet noticed', async () => {
      const f = fixture();
      const { secret, id } = made(f);
      f.sleepTo(APP_KEY_MS);
      const ended = vi.fn();
      f.keys.onEnd(id, ended);
      await flush();
      expect(ended).toHaveBeenCalledTimes(1);
      expect(f.keys.find(secret)).toBeUndefined();
    });

    it('runs the listener for an id no key ever had', async () => {
      const f = fixture();
      const ended = vi.fn();
      f.keys.onEnd('never made', ended);
      await flush();
      expect(ended).toHaveBeenCalledTimes(1);
    });

    it('does not run a listener whose stop function was called first', async () => {
      const f = fixture();
      const { id } = made(f);
      f.keys.end(id);
      const ended = vi.fn();
      const stop = f.keys.onEnd(id, ended);
      stop();
      await flush();
      expect(ended).not.toHaveBeenCalled();
    });

    it('lets the listener call its own stop function', async () => {
      const f = fixture();
      const { id } = made(f);
      f.keys.end(id);
      const calls: string[] = [];
      const stop = f.keys.onEnd(id, () => {
        stop();
        calls.push('ended');
      });
      await flush();
      expect(calls).toEqual(['ended']);
    });
  });
});

describe('a listener that throws', () => {
  // R8: its error goes to the store's `onError` on every path a listener runs on, and no call throws it: the other
  // listeners still run, the key is gone, and what the call was for is done.
  const boom = new Error('boom');
  const bang = new Error('bang');

  /** A key whose first listener throws `boom` and whose second runs: `after` counts the second's runs. */
  function withFailingListener(f: Fixture): { secret: string; id: string; after: () => number } {
    const key = made(f);
    const after = vi.fn();
    f.keys.onEnd(key.id, () => {
      throw boom;
    });
    f.keys.onEnd(key.id, after);
    return { ...key, after: () => after.mock.calls.length };
  }

  it('is not reported when no listener throws, on any path', async () => {
    const f = fixture();
    const [first, second, third] = madeMany(f, KEY_LIMIT);
    const oldest = present(first, 'the oldest key');
    [oldest, present(second, 'the second key'), present(third, 'the third key')].forEach((each) => {
      f.keys.onEnd(each.id, vi.fn());
    });
    f.keys.end(oldest.id);
    made(f);
    made(f);
    f.advanceTo(APP_KEY_MS);
    f.keys.onEnd(oldest.id, vi.fn());
    await flush();
    expect(f.errors).toEqual([]);
  });

  it('reaches onError at end, which does not throw, runs the other listeners and ends the key', () => {
    const f = fixture();
    const { secret, id, after } = withFailingListener(f);
    f.keys.onEnd(id, () => {
      throw bang;
    });
    expect(() => {
      f.keys.end(id);
    }).not.toThrow();
    expect(f.errors).toEqual([boom, bang]);
    expect(after()).toBe(1);
    expect(f.keys.find(secret)).toBeUndefined();
  });

  it('reaches onError only after the other listeners have run, so a failing report cannot stop them', () => {
    const f = fixture();
    const { id } = made(f);
    const reportedWhenRun: number[] = [];
    f.keys.onEnd(id, () => {
      throw boom;
    });
    f.keys.onEnd(id, () => {
      reportedWhenRun.push(f.errors.length);
    });
    f.keys.end(id);
    expect(reportedWhenRun).toEqual([0]);
    expect(f.errors).toEqual([boom]);
  });

  it('reaches onError when the key’s timer ends it, and the timer’s run does not throw', () => {
    const f = fixture();
    const { secret, after } = withFailingListener(f);
    expect(() => {
      f.advanceTo(APP_KEY_MS);
    }).not.toThrow();
    expect(f.timers.map((each) => each.ran)).toEqual([true]);
    expect(f.errors).toEqual([boom]);
    expect(after()).toBe(1);
    expect(f.keys.find(secret)).toBeUndefined();
  });

  it('reaches onError when find ends an overdue key, and find answers undefined', () => {
    const f = fixture();
    const { secret, after } = withFailingListener(f);
    f.sleepTo(APP_KEY_MS);
    expect(f.keys.find(secret)).toBeUndefined();
    expect(f.errors).toEqual([boom]);
    expect(after()).toBe(1);
  });

  it('reaches onError when the 101st key evicts the key, and the 101st key is made all the same', () => {
    const f = fixture();
    const [first, ...rest] = madeMany(f, KEY_LIMIT);
    const oldest = present(first, 'the oldest key');
    const after = vi.fn();
    f.keys.onEnd(oldest.id, () => {
      throw boom;
    });
    f.keys.onEnd(oldest.id, after);
    const code = f.keys.openingCode('chat', 'alice');
    const traded = present(f.keys.trade(code), 'the 101st key');
    expect(f.errors).toEqual([boom]);
    expect(after).toHaveBeenCalledTimes(1);
    expect(f.keys.find(oldest.secret)).toBeUndefined();
    expect(f.keys.find(traded.secret)).toEqual(traded.key);
    expect(rest.every((each) => f.keys.find(each.secret)?.id === each.id)).toBe(true);
    expect(f.keys.trade(code)).toBeUndefined();
    expect(f.timers.filter((each) => each.cancelled)).toHaveLength(1);
  });

  it('reaches onError when onEnd finds the key overdue, and onEnd still returns its stop function and runs its listener', async () => {
    const f = fixture();
    const { id } = withFailingListener(f);
    f.sleepTo(APP_KEY_MS);
    const ended = vi.fn();
    let stop: (() => void) | undefined;
    expect(() => {
      stop = f.keys.onEnd(id, ended);
    }).not.toThrow();
    expect(typeof stop).toBe('function');
    expect(f.errors).toEqual([boom]);
    await flush();
    expect(ended).toHaveBeenCalledTimes(1);
  });

  it('reaches onError when the listener of a key that has already ended throws, and nothing is uncaught', async () => {
    const f = fixture();
    const { id } = made(f);
    f.keys.end(id);
    const after = vi.fn();
    f.keys.onEnd(id, () => {
      throw boom;
    });
    f.keys.onEnd(id, after);
    expect(f.errors).toEqual([]);
    await flush();
    expect(f.errors).toEqual([boom]);
    expect(after).toHaveBeenCalledTimes(1);
  });

  it('reaches onError once for each error, whichever path ran the listener', async () => {
    const f = fixture();
    const { id } = withFailingListener(f);
    f.keys.end(id);
    f.keys.end(id);
    f.advanceTo(APP_KEY_MS);
    f.keys.onEnd(id, () => {
      throw bang;
    });
    await flush();
    expect(f.errors).toEqual([boom, bang]);
  });
});

describe('what the store keeps', () => {
  it('finds a code or secret in a structure that holds one, so the search below can fail', () => {
    const secret = bytesOf('a1', SECRET_BYTES);
    const asMapKey = { byName: new Map([[secret, { slug: 'chat' }]]) };
    const asBytes = { list: [{ bytes: Buffer.from(secret, 'hex') }] };
    const insideText = { set: new Set([`bearer ${secret}`]) };
    const asPropertyName = { [secret]: 1 };
    [asMapKey, asBytes, insideText, asPropertyName].forEach((structure) => {
      expect(strings(structure).some((each) => each.includes(secret))).toBe(true);
    });
    expect(strings({ byName: new Map([['other', { slug: 'chat' }]]) }).some((each) => each.includes(secret))).toBe(
      false,
    );
  });

  it('holds no code and no secret, a live one or a spent one, only their SHA-256 digests', () => {
    const f = fixture();
    const live = f.keys.openingCode('chat', 'alice');
    const spent = f.keys.openingCode('chat', 'alice');
    const { secret, key } = present(f.keys.trade(spent), 'the key the fixture traded its own code for');
    const held = strings(f.keys);
    [live, spent, secret].forEach((hidden) => {
      expect(held.filter((each) => each.includes(hidden))).toEqual([]);
    });
    expect(held).toContain(sha256(live));
    expect(held).toContain(sha256(secret));
    expect(strings(key)).not.toContain(secret);
  });

  it('holds no secret after the key has ended', () => {
    const f = fixture();
    const code = f.keys.openingCode('chat', 'alice');
    const { secret, key } = present(f.keys.trade(code), 'the key the fixture traded its own code for');
    f.keys.end(key.id);
    const held = strings(f.keys);
    expect(held.filter((each) => each.includes(secret) || each.includes(code))).toEqual([]);
    expect(held).not.toContain(sha256(secret));
  });
});

describe('a faulty random source', () => {
  it('is refused when it gives fewer bytes than asked', () => {
    const keys = new AppKeys({
      now: () => START,
      random: () => Buffer.alloc(SHORT_DRAW, 1),
      setTimer: () => () => undefined,
      onError: unexpected,
    });
    expect(() => keys.openingCode('chat', 'alice')).toThrow('asked for 32 random bytes and got 8');
  });

  it('is refused when it repeats a code, and the first code still works', () => {
    const draws = drawing(
      bytesOf('11', SECRET_BYTES), // the first code
      bytesOf('11', SECRET_BYTES), // the second code, a repeat
      bytesOf('22', SECRET_BYTES), // the secret of the key the first code trades for
      bytesOf('33', ID_BYTES), // its id
    );
    const keys = new AppKeys({
      now: () => START,
      random: (bytes) => Buffer.from(draws(bytes), 'hex'),
      setTimer: () => () => undefined,
      onError: unexpected,
    });
    const code = keys.openingCode('chat', 'alice');
    expect(() => keys.openingCode('chat', 'bob')).toThrow('repeated an opening code');
    expect(keys.trade(code)?.key.user).toBe('alice');
  });

  it.each([
    ['secret', '03', '05'],
    ['id', '05', '04'],
  ])(
    'is refused when it repeats a key’s %s, and the first key still works and is not overwritten',
    (_what, secret, id) => {
      const draws = drawing(
        bytesOf('01', SECRET_BYTES), // the first code
        bytesOf('03', SECRET_BYTES), // the first key's secret
        bytesOf('04', ID_BYTES), // the first key's id
        bytesOf('02', SECRET_BYTES), // the second code
        bytesOf(secret, SECRET_BYTES), // the second key's secret: a repeat, or not
        bytesOf(id, ID_BYTES), // the second key's id: a repeat, or not
      );
      const keys = new AppKeys({
        now: () => START,
        random: (bytes) => Buffer.from(draws(bytes), 'hex'),
        setTimer: () => () => undefined,
        onError: unexpected,
      });
      const first = present(keys.trade(keys.openingCode('chat', 'alice')), 'the first key');
      const secondCode = keys.openingCode('chat', 'bob');
      expect(() => keys.trade(secondCode)).toThrow('repeated a key');
      expect(keys.find(first.secret)?.user).toBe('alice');
      expect(keys.find(first.secret)?.id).toBe(bytesOf('04', ID_BYTES));
    },
  );
});
