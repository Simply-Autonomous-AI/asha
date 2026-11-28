// The CLI's one bound on a stream that goes quiet (src/cli/idle-abort.ts; the round-1 code review of 2026-11-05,
// R1-DESIGN-002): every stream the CLI follows — a message's conversation, a launch, a watch, a stop, a file space,
// a download, an erase — is bounded by this, so its timer, its reset and its outer signal are asserted here once.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { idleAbort } from '../../src/cli/idle-abort.js';

/** The bound every case uses, and one millisecond short of it. */
const IDLE_MS = 200;
const JUST_SHORT = IDLE_MS - 1;

describe('idleAbort', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('aborts once idleMs pass with no reset, and not a millisecond before', () => {
    const idle = idleAbort(IDLE_MS, undefined);
    vi.advanceTimersByTime(JUST_SHORT);
    const before = idle.controller.signal.aborted;
    vi.advanceTimersByTime(1);
    expect({ before, after: idle.controller.signal.aborted }).toEqual({ before: false, after: true });
    idle.dispose();
  });

  it('each reset restarts the whole bound', () => {
    const idle = idleAbort(IDLE_MS, undefined);
    const seen: boolean[] = [];
    for (let resets = 0; resets < 3; resets += 1) {
      vi.advanceTimersByTime(JUST_SHORT);
      seen.push(idle.controller.signal.aborted);
      idle.reset();
    }
    vi.advanceTimersByTime(JUST_SHORT);
    seen.push(idle.controller.signal.aborted);
    vi.advanceTimersByTime(1);
    seen.push(idle.controller.signal.aborted);
    expect(seen).toEqual([false, false, false, false, true]);
    idle.dispose();
  });

  it('aborts at once when the outer signal does, before its bound', () => {
    const outer = new AbortController();
    const idle = idleAbort(IDLE_MS, outer.signal);
    outer.abort();
    expect(idle.controller.signal.aborted).toBe(true);
    idle.dispose();
  });

  it('dispose leaves no timer and no listener: neither the bound nor the outer signal aborts it after', () => {
    const outer = new AbortController();
    const idle = idleAbort(IDLE_MS, outer.signal);
    idle.reset();
    idle.dispose();
    const timers = vi.getTimerCount();
    vi.advanceTimersByTime(IDLE_MS * 2);
    outer.abort();
    expect({ timers, aborted: idle.controller.signal.aborted }).toEqual({ timers: 0, aborted: false });
  });

  it('with no outer signal, only its bound aborts it', () => {
    const idle = idleAbort(IDLE_MS, undefined);
    const timers = vi.getTimerCount();
    vi.advanceTimersByTime(IDLE_MS);
    expect({ timers, aborted: idle.controller.signal.aborted }).toEqual({ timers: 1, aborted: true });
    idle.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });
});
