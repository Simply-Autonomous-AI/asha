// The channel's lock (docs/plans/archive/agent-files.md R3a): first come, first served; a waiter gives up after its own bound
// or when its signal aborts, having never held it; a release is once-only and hands the lock to the next waiter
// still waiting. Its holder is named as it was granted, and it can be taken now only when free (the supervisor's
// persistence lock, the cleanup review's R1-DESIGN-002 and R1-DESIGN-005).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ChannelLock, type Acquired } from '../../src/daemon/files/lock.js';
import { present } from '../../src/shared/assert-present.js';

/** The release of a granted lock; a refusal fails the test. */
function releaseOf(acquired: Acquired): () => void {
  if (!acquired.ok) throw new Error(`the lock was not granted: ${acquired.why}`);
  return acquired.release;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('ChannelLock', () => {
  it('grants a free lock at once, then its waiters in order, each once the one before releases', async () => {
    const lock = new ChannelLock();
    const first = releaseOf(await lock.acquire(undefined));
    const order: string[] = [];
    const second = lock.acquire(1_000).then((a) => {
      order.push('second');
      return a;
    });
    const third = lock.acquire(1_000).then((a) => {
      order.push('third');
      return a;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect([order, vi.getTimerCount()]).toEqual([[], 2]);
    first();
    // A second release of the same grant hands nothing on.
    first();
    const secondRelease = releaseOf(await second);
    await vi.advanceTimersByTimeAsync(0);
    // The grant cleared the second's bound; the third's still runs.
    expect([order, vi.getTimerCount()]).toEqual([['second'], 1]);
    secondRelease();
    releaseOf(await third)();
    expect([order, vi.getTimerCount()]).toEqual([['second', 'third'], 0]);
  });

  it("gives up after its own bound, 'timeout', never holding it; the next release skips it", async () => {
    const lock = new ChannelLock();
    const holder = releaseOf(await lock.acquire(undefined));
    const timedOut = lock.acquire(500);
    const after = lock.acquire(10_000);
    await vi.advanceTimersByTimeAsync(500);
    expect([await timedOut, vi.getTimerCount()]).toEqual([{ ok: false, why: 'timeout' }, 1]);
    holder();
    // The hand-off cleared the next waiter's bound: no timer is left.
    expect([(await after).ok, vi.getTimerCount()]).toEqual([true, 0]);
  });

  it('names each holder as it is granted — at once, from the queue, or taken now — and none once it is free', async () => {
    const lock = new ChannelLock();
    expect([lock.busy, lock.holder]).toEqual([false, undefined]);
    const first = releaseOf(await lock.acquire(undefined, undefined, 'solo'));
    expect([lock.busy, lock.holder]).toEqual([true, 'solo']);
    // A waiter that gives up is never named: the holder after `solo` is `pair`, the next one still waiting.
    const gaveUp = lock.acquire(500, undefined, 'gave-up');
    const second = lock.acquire(1_000, undefined, 'pair');
    await vi.advanceTimersByTimeAsync(500);
    expect(await gaveUp).toEqual({ ok: false, why: 'timeout' });
    first();
    expect([lock.busy, lock.holder]).toEqual([true, 'pair']);
    releaseOf(await second)();
    expect([lock.busy, lock.holder]).toEqual([false, undefined]);
    // Unnamed, it is held by no one it can name.
    const unnamed = releaseOf(await lock.acquire(undefined));
    expect([lock.busy, lock.holder]).toEqual([true, undefined]);
    unnamed();
  });

  it('tryAcquire takes a free lock now, named, and takes nothing while it is held; its release hands it on as acquire does', async () => {
    const lock = new ChannelLock();
    const taken = lock.tryAcquire('--reset-state');
    expect([typeof taken, lock.busy, lock.holder]).toEqual(['function', true, '--reset-state']);
    expect(lock.tryAcquire('solo')).toBeUndefined();
    expect(lock.holder).toBe('--reset-state');
    const waiting = lock.acquire(1_000, undefined, 'solo');
    present(taken, 'the taken release')();
    expect(lock.holder).toBe('solo');
    releaseOf(await waiting)();
    expect([lock.busy, lock.holder]).toEqual([false, undefined]);
  });

  it("gives up when its signal aborts, 'aborted', whether already aborted or while waiting; the next release skips it", async () => {
    const lock = new ChannelLock();
    const holder = releaseOf(await lock.acquire(undefined));
    const done = new AbortController();
    done.abort();
    expect(await lock.acquire(undefined, done.signal)).toEqual({ ok: false, why: 'aborted' });
    const stop = new AbortController();
    const waiting = lock.acquire(10_000, stop.signal);
    const after = lock.acquire(10_000);
    expect(vi.getTimerCount()).toBe(2);
    stop.abort();
    // The aborted waiter's bound was cleared at its abort: only the next waiter's still runs.
    expect([await waiting, vi.getTimerCount()]).toEqual([{ ok: false, why: 'aborted' }, 1]);
    holder();
    expect([(await after).ok, vi.getTimerCount()]).toEqual([true, 0]);
  });
});
