// TEST-ONLY IMAGE — never shipped (docs/plans/chat.md, step 12; R112). The one long call Notes serves: a person waits for the
// next change of their notes, and the call is held open until one comes or its caller goes away. It is what proves, through
// the real daemon, a slow route that ends when its caller does (the signal a handler is given is aborted, R9, R29), and an
// application's own failure marked retryable (a second wait while one is held).
//
// Loaded by `node --experimental-strip-types` through src/api.ts (tools/apps/api-check.mts): no parameter property, no
// enum, types imported with `import type`.

import { ApiError } from '../../../src/agent-sdk/api.js';

/** What a change of a person's notes is, as the feed tells it. */
export interface Change {
  readonly op: string;
  readonly key: string;
  readonly tag?: string;
}

/** What a person's waits have come to: the one held now, and how each ended. */
export interface WaitCounts {
  readonly waiting: boolean;
  readonly started: number;
  readonly answered: number;
  readonly cancelled: number;
}

const CONFLICT = 409;

interface Held {
  /** Answers the wait with the change. */
  readonly answer: (change: Change) => void;
}

interface Counts {
  started: number;
  answered: number;
  cancelled: number;
}

export class Waits {
  private readonly held = new Map<string, Held>();
  private readonly counted = new Map<string, Counts>();

  /**
   * Holds the person's one wait until {@link tell} gives it a change, or until `signal` aborts, which ends it with the
   * signal's own reason (the SDK knows that as the end of a call that is gone). A person with a wait already held is
   * refused `already_waiting`, marked retryable: it is theirs to try again once the first has ended.
   */
  hold(user: string, signal: AbortSignal): Promise<Change> {
    if (this.held.has(user))
      return Promise.reject(
        new ApiError(
          'already_waiting',
          'a call of yours is already waiting for the next change; try again when it has ended',
          CONFLICT,
          true,
        ),
      );
    const counts = this.countsOf(user);
    counts.started += 1;
    return new Promise<Change>((resolve, reject) => {
      const gone = (): void => {
        this.held.delete(user);
        counts.cancelled += 1;
        reject(signal.reason as Error);
      };
      if (signal.aborted) {
        gone();
        return;
      }
      signal.addEventListener('abort', gone, { once: true });
      this.held.set(user, {
        answer: (change) => {
          signal.removeEventListener('abort', gone);
          this.held.delete(user);
          counts.answered += 1;
          resolve(change);
        },
      });
    });
  }

  /** A change of the person's notes: it answers the wait they hold, if they hold one. */
  tell(user: string, change: Change): void {
    this.held.get(user)?.answer(change);
  }

  counts(user: string): WaitCounts {
    const { started, answered, cancelled } = this.countsOf(user);
    return { waiting: this.held.has(user), started, answered, cancelled };
  }

  private countsOf(user: string): Counts {
    const found = this.counted.get(user);
    if (found !== undefined) return found;
    const made: Counts = { started: 0, answered: 0, cancelled: 0 };
    this.counted.set(user, made);
    return made;
  }
}

let held: Waits | undefined;

/** The agent's one set of waits: made at first use, so importing this file does nothing. */
export function waits(): Waits {
  held ??= new Waits();
  return held;
}
