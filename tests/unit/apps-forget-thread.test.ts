// What an erase of a thread asks the applications to forget (docs/plans/chat.md, step 11; R61, R64): the prompts an
// application remembers as not sent, which are its own by its slug — and nothing else: the pages' sends by their key hold a
// hash and no text, and are not asked, so a repeat of a send does not post the erased message again. The glue the daemon's
// composition hands the supervisor (src/daemon/apps/forget-thread.ts), on a stand-in for the prompts' memory.

import { describe, expect, it, vi } from 'vitest';

import { forgetThreadIn } from '../../src/daemon/apps/forget-thread.js';

const THREAD = 'week-42';

function memory() {
  const held = { forgetThread: vi.fn<(slug: string, user: string, thread: string) => number>(() => 2) };
  return { held, forget: forgetThreadIn(() => held) };
}

describe('forgetThreadIn', () => {
  it('asks the application of an application’s channel for its prompts, and gives the count', () => {
    const { held, forget } = memory();
    expect(forget('app-chat', 'ivy', THREAD)).toEqual({ prompts: 2 });
    expect(held.forgetThread.mock.calls).toEqual([['chat', 'ivy', THREAD]]);
  });

  it('asks no application for a channel that is none’s: it remembers no prompts there', () => {
    const { held, forget } = memory();
    expect(forget('main', 'ivy', THREAD)).toEqual({ prompts: 0 });
    expect(held.forgetThread).not.toHaveBeenCalled();
  });
});
