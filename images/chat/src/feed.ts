// Chat's stream of events (docs/plans/chat.md; part 3 tasks, 1.5): one feed for every person, each person's own events
// apart (EventFeed keeps a log for each user). `publish` is what the loop and the routes call after a change is saved: a
// sentence of the stream that cannot be published (an event over 16,384 bytes, which EventFeed refuses with a
// RangeError) is logged and never thrown, since the change it tells of is already made and saved, and a page that
// misses an event refetches the list at its next `reset`.
//
// Importing this file does nothing but make the feed; it loads under `node --experimental-strip-types`.

import { EventFeed } from '../../../src/agent-sdk/api.js';
import type { ChatEvent, Usage } from './types.js';

export const feed = new EventFeed();

/** Writes one line of the agent's log: stdout, as every agent's log is read from. */
const writeLine = (line: string): void => {
  process.stdout.write(line);
};

/**
 * Tells `user`'s stream of `event`. Returns whether it was published: false when the feed refused it, after one line of
 * the log naming why (the event's `t`, never its content), so that a failure is discoverable and no change is undone by it.
 */
export function publish(user: string, event: ChatEvent, write: (line: string) => void = writeLine): boolean {
  try {
    feed.publish(user, event);
    return true;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    write(
      `${JSON.stringify({ ts: new Date().toISOString(), level: 'error', event: 'chat.publish_failed', t: event.t, reason })}\n`,
    );
    return false;
  }
}

/** A person is near their limit at six sevenths of it (R171): `bytes × 7 ≥ limit × 6`, in whole numbers. */
const NEAR_PARTS = 6;
const NEAR_WHOLE = 7;

const isNear = (usage: Usage): boolean => usage.bytes * NEAR_WHOLE >= usage.limit * NEAR_PARTS;

/**
 * The `usage` event of `after` when a write took the person across six sevenths of their limit, either way; else undefined.
 * A writer does not call this: `usageTeller` remembers what each person was last told, which a repeated write needs.
 */
export function usageEvent(before: Usage, after: Usage): ChatEvent | undefined {
  return isNear(before) === isNear(after) ? undefined : { t: 'usage', usage: after };
}

/**
 * What a writer says of a person's usage, so that the stream tells every change across the line once and a change a write
 * could not tell is told by the next.
 */
export interface UsageTeller {
  /**
   * Before a write changes the person's data: `usage` is what the store says then. It is the first value only for a
   * person this process has not written for yet, so a start tells nothing by itself and a repeat of a write that failed
   * after its change does not take the changed figure for the first.
   */
  readonly before: (user: string, usage: Usage) => void;
  /**
   * After the write is saved: `usage` is what the store says then. When it is on the other side of the line from the
   * last state told (or the first value), tells the stream; when the feed refuses the event the state stays, so the next
   * call that saves tells it again. Throws for a person no `before` was said for: that is a writer's mistake, not a case.
   */
  readonly after: (user: string, usage: Usage) => void;
}

/** A teller whose events go to `tell`, which says whether it told (`publish`, below). One keeps its states apart from another's. */
export function makeUsageTeller(tell: (user: string, event: ChatEvent) => boolean): UsageTeller {
  const last = new Map<string, Usage>();
  return {
    before: (user, usage) => {
      if (!last.has(user)) last.set(user, usage);
    },
    after: (user, usage) => {
      const was = last.get(user);
      if (was === undefined) throw new Error(`the usage of ${user} was not read before this write`);
      const event = usageEvent(was, usage);
      if (event !== undefined && !tell(user, event)) return;
      last.set(user, usage);
    },
  };
}

/**
 * The process's teller: the one T8's routes and T18's loop share, over `publish`. Each calls `before` with `store.usage(user)`
 * before it changes anything of the person's, and `after` with `store.usage(user)` once the change is flushed and saved.
 */
export const usageTeller: UsageTeller = makeUsageTeller((user, event) => publish(user, event));
