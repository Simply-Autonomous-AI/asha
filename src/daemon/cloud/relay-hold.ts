// A receiver's hold on authentic frames over their kind's rate (the web plan cloud-connect-wake-telemetry.md R20 as
// amended 2026-12-06; the review .qa/reviews/2026-12-06-delta-review-files-ux.md H1). A sender keeps each kind's rate,
// but its publish scheduler keeps one request of a session in flight and carries up to 5 waiting frames in the next,
// so a publish slower than the kind's period, a retry or a stall puts frames admitted apart on the wire together. A
// receiver that dropped the one past its bucket lost it for good: nothing asks again. The rate protects the receiver
// from a sender, whose frames are authentic because it holds the session's key, sending more than the receiver can
// take; forged, tampered and replayed frames are refused before this, by the seal and the replay window. So a frame
// past the seal and replay checks that is over its kind's rate is held, not dropped: each kind apart and in the order
// it came (a slow kind never holds up another), handed on when its kind's bucket next has a token, and the `last`
// kind, the sender's last word, only once every frame held before it was handed on. Kinds that depend on each other
// (`together`: an `inf_req` and its own `inf_part` pieces and `inf_cancel`) wait as one line in the order they came, so
// none overtakes a held one it depends on (the review .qa/reviews/2026-12-06-short-review-receivers-hold.md M1). The kinds
// of one registry group (`FrameKind.group`: `ch_action` with `api_req` and `api_cancel`, the Part 2 list S1) are one
// bucket in `KindRates`, one count here and one line, in the order they came. At most `holdLimit` frames of a kind, or of
// a group, wait; one more is a sender past any rate, and `flooded` ends the session, which logs why. A frame whose
// handing on throws stops the hold and is `failed`: the receiver logs it and ends the session (L5).
//
// The host's receive side of tab frames (`relay-sessions.ts`) and the connector's of host frames
// (`../../connector/session.ts`) each keep one per session; the website's `Session` does the same (web `1812be7`).

import type { Schedule } from '../refusal-log/index.js';
import { bucketOf, holdLimit, type FrameKind, type KindRates } from './relay-frames.js';

export interface RateHoldDeps<T> {
  readonly now: () => number;
  readonly schedule: Schedule;
  /** The receiver's buckets, with its receive tolerance. */
  readonly rates: KindRates;
  /** The quiet after which the receiver treats its sender as gone: the hold's bound (`holdLimit`). */
  readonly silenceMs: number;
  /** A kind handed on only once every frame held before it was: the sender's last word (`bye`). */
  readonly last?: string;
  /** Kinds that wait as one, in the order they came: a frame of a group waits while an earlier one of it is held. */
  readonly together?: readonly (readonly string[])[];
  /**
   * What a frame that must wait keeps of itself, a smaller form of the same type (never called for one handed on at once):
   * a request whose body would cost many times its bytes as objects waits as its text. `restore` makes it whole again.
   */
  readonly keep?: (frame: T) => T;
  /** A kept frame as it was, when its turn has come, just before `deliver`; a throw is a failure as `deliver`'s is. */
  readonly restore?: (frame: T) => T;
  /** A frame whose turn has come, in order. */
  readonly deliver: (frame: T, kind: FrameKind) => void;
  /** One more of `kind` than `limit` waiting: the receiver ends the session and logs why. */
  readonly flooded: (kind: FrameKind, limit: number) => void;
  /** `deliver` threw for a frame of `kind`: the hold has stopped; the receiver logs it and ends the session. */
  readonly failed: (kind: FrameKind, error: unknown) => void;
  /** A frame of `kind` now waits its turn, `waiting` of its kind (or its registry group) with it: the receiver logs it. */
  readonly held?: (frame: T, kind: FrameKind, waiting: number) => void;
}

interface Held<T> {
  readonly kind: FrameKind;
  readonly frame: T;
}

/** One session's frames waiting for their kinds' turns. */
export class RateHold<T> {
  private held: Held<T>[] = [];
  /** Held frames of each kind, or of each registry group: the bound. */
  private readonly heldOf = new Map<string, number>();
  /** Held frames of each line, a kind or its `together` group or its registry group: the order. */
  private readonly heldIn = new Map<string, number>();
  private readonly lineOf = new Map<string, string>();
  private cancelRelease: (() => void) | undefined;
  private stopped = false;

  constructor(private readonly deps: RateHoldDeps<T>) {
    (deps.together ?? []).forEach((group, at) => {
      group.forEach((kind) => {
        if (this.lineOf.has(kind) || kind === deps.last)
          throw new Error(`the kind ${kind} is in two groups, or is the last kind and in a group`);
        // A kind's name has no space, so a group's line is never a kind's.
        this.lineOf.set(kind, `group ${String(at)}`);
      });
    });
  }

  /** The frames waiting, of every kind. */
  get size(): number {
    return this.held.length;
  }

  /**
   * An authentic frame of a registered kind: handed on now when none of its line waits and its kind's rate allows it
   * (and, for the `last` kind, nothing waits at all), else held behind its line's; past `holdLimit`, `flooded`.
   */
  take(kind: FrameKind, frame: T): void {
    if (this.stopped) return;
    const waiting = this.heldOf.get(bucketOf(kind)) ?? 0;
    const line = this.line(kind);
    if (
      (this.heldIn.get(line) ?? 0) === 0 &&
      (kind.kind !== this.deps.last || this.held.length === 0) &&
      this.deps.rates.admit(kind, this.deps.now())
    ) {
      this.hand(frame, kind);
      return;
    }
    const limit = holdLimit(kind, this.deps.silenceMs);
    if (waiting >= limit) {
      this.stop();
      this.deps.flooded(kind, limit);
      return;
    }
    const kept = this.kept(frame, kind);
    if (kept === undefined) return;
    this.held.push({ kind, frame: kept.frame });
    this.heldOf.set(bucketOf(kind), waiting + 1);
    this.heldIn.set(line, (this.heldIn.get(line) ?? 0) + 1);
    this.deps.held?.(frame, kind, waiting + 1);
    this.releaseLater();
  }

  /**
   * Takes out the held frames `wanted` names (it is given each as it is kept) and returns them, in the order they waited:
   * a request whose cancel came. They count no more against the bound, and their line goes on without them.
   */
  drop(wanted: (frame: T) => boolean): T[] {
    if (this.stopped) return [];
    const gone = this.held.filter((each) => wanted(each.frame));
    if (gone.length === 0) return [];
    this.held = this.held.filter((each) => !gone.includes(each));
    gone.forEach(({ kind }) => {
      this.heldOf.set(bucketOf(kind), (this.heldOf.get(bucketOf(kind)) ?? 1) - 1);
      this.heldIn.set(this.line(kind), (this.heldIn.get(this.line(kind)) ?? 1) - 1);
    });
    this.releaseLater();
    return gone.map((each) => each.frame);
  }

  /** The session ended: nothing more is handed on, and the timer is cancelled. */
  stop(): void {
    this.stopped = true;
    this.held = [];
    this.heldOf.clear();
    this.heldIn.clear();
    this.cancelRelease?.();
    this.cancelRelease = undefined;
  }

  /** A kind's line: its `together` group, or its registry group, or the kind itself. */
  private line(kind: FrameKind): string {
    return this.lineOf.get(kind.kind) ?? bucketOf(kind);
  }

  /** What a frame keeps while it waits: itself, or what `keep` makes of it. Undefined when `keep` threw: the hold has failed. */
  private kept(frame: T, kind: FrameKind): { readonly frame: T } | undefined {
    try {
      return { frame: this.deps.keep === undefined ? frame : this.deps.keep(frame) };
    } catch (error) {
      this.stop();
      this.deps.failed(kind, error);
      return undefined;
    }
  }

  /**
   * Hands a frame on, restored first when it waited; a throw stops the hold and is the receiver's to log, never a timer's
   * uncaught exception (L5).
   */
  private hand(frame: T, kind: FrameKind, waited = false): void {
    try {
      this.deps.deliver(waited && this.deps.restore !== undefined ? this.deps.restore(frame) : frame, kind);
    } catch (error) {
      this.stop();
      this.deps.failed(kind, error);
    }
  }

  /** The held frames that may go next, with their places, in order: each line's first, the `last` kind's only first of all. */
  private firsts(): { readonly at: number; readonly held: Held<T> }[] {
    const seen = new Set<string>();
    return this.held.flatMap((held, at) => {
      const line = this.line(held.kind);
      if (seen.has(line) || (held.kind.kind === this.deps.last && at > 0)) return [];
      seen.add(line);
      return [{ at, held }];
    });
  }

  /** The place of the first held frame whose turn has come now, its token taken. */
  private nextDue(): number | undefined {
    const now = this.deps.now();
    return this.firsts().find(({ held }) => this.deps.rates.admit(held.kind, now))?.at;
  }

  /** Hands on each held frame whose turn has come, then waits for the next one's. */
  private release(): void {
    this.cancelRelease = undefined;
    const at = this.stopped ? undefined : this.nextDue();
    if (at === undefined) {
      this.releaseLater();
      return;
    }
    const [due] = this.held.splice(at, 1);
    if (due === undefined) throw new Error('a held frame was not where its place said');
    this.heldOf.set(bucketOf(due.kind), (this.heldOf.get(bucketOf(due.kind)) ?? 1) - 1);
    const line = this.line(due.kind);
    this.heldIn.set(line, (this.heldIn.get(line) ?? 1) - 1);
    this.hand(due.frame, due.kind, true);
    this.release();
  }

  /** Waits until the soonest turn of a line's first held frame. */
  private releaseLater(): void {
    this.cancelRelease?.();
    this.cancelRelease = undefined;
    if (this.stopped || this.held.length === 0) return;
    const now = this.deps.now();
    const wait = Math.min(...this.firsts().map(({ held }) => this.deps.rates.waitMs(held.kind, now)));
    this.cancelRelease = this.deps.schedule(() => {
      this.release();
    }, wait);
  }
}
