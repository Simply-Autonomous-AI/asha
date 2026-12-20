// What an erase of a thread asks the applications to forget (docs/plans/chat.md, step 11; R61, R64): the one function the
// daemon's composition hands the supervisor, over the memory the applications keep of a person's words beyond a turn — the
// prompts not sent an application remembers for an hour (held.ts). Not the pages' posted sends by their key (sends.ts):
// they hold a SHA-256 and no text, and forgetting one would let a page's repeat of its send post the erased message again.
// Nothing is logged here: the supervisor logs the count, with the channel, and never the user or the thread.

import { appOfChannel } from './run.js';

/** The prompts' memory, as an erase asks it: `held` is read when asked, since it is composed after the supervisor. */
export type HeldMemory = () => { forgetThread(slug: string, user: string, thread: string): number };

/** What an erase of a thread forgot of what the applications keep. */
export interface Forgotten {
  readonly prompts: number;
}

/**
 * `user`'s `thread` forgotten on `channel`: the prompts not sent of the application whose channel it is — none for a
 * channel that is no application's.
 */
export function forgetThreadIn(held: HeldMemory): (channel: string, user: string, thread: string) => Forgotten {
  return (channel, user, thread) => {
    const slug = appOfChannel(channel);
    return { prompts: slug === undefined ? 0 : held().forgetThread(slug, user, thread) };
  };
}
