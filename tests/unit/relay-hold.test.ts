// A receiver's hold on authentic frames over their kind's rate (`src/daemon/cloud/relay-hold.ts`; the web plan
// cloud-connect-wake-telemetry.md R20 as amended 2026-12-06; the review
// .qa/reviews/2026-12-06-short-review-receivers-hold.md M1, M2, L1, L5). The hold alone, over a clock whose timers run
// only when the test says, so a timer that runs late is a test's choice: order within a kind, kinds apart, kinds held
// together as one line, kinds of one registry group (one bucket, one count, arrival order: an application's own API, the
// Part 2 list S1), `stop`, a throw from `deliver`, and the worst case it may hold, from the registry.

import { describe, expect, it } from 'vitest';

import {
  FRAME_KINDS,
  holdLimit,
  INFERENCE_SESSION_KINDS,
  KindRates,
  type FrameKind,
} from '../../src/daemon/cloud/relay-frames.js';
import { RateHold, type RateHoldDeps } from '../../src/daemon/cloud/relay-hold.js';
import { HEARTBEAT_SILENCE_MS, MAX_PER_CALLER, MAX_SESSIONS } from '../../src/daemon/cloud/relay-sessions.js';

/** A clock whose timers run only in `advance`, or never when the test moves time with `skip`. */
class Clock {
  at = 0;
  private timers: { at: number; run: () => void; cancelled: boolean; seq: number }[] = [];
  private seq = 0;
  readonly now = (): number => this.at;
  readonly schedule = (run: () => void, ms: number): (() => void) => {
    this.seq += 1;
    const timer = { at: this.at + ms, run, cancelled: false, seq: this.seq };
    this.timers.push(timer);
    return () => {
      timer.cancelled = true;
    };
  };

  /** Time moves and every timer due runs, in order. */
  advance(ms: number): void {
    const until = this.at + ms;
    for (;;) {
      const due = this.timers
        .filter((each) => !each.cancelled && each.at <= until)
        .sort((a, b) => a.at - b.at || a.seq - b.seq)[0];
      if (due === undefined) break;
      this.timers = this.timers.filter((each) => each !== due);
      this.at = due.at;
      due.run();
    }
    this.at = until;
  }

  /** Time moves and no timer runs: the timer due in it is late. */
  skip(ms: number): void {
    this.at += ms;
  }

  get pending(): number {
    return this.timers.filter((each) => !each.cancelled).length;
  }
}

function kind(name: string, burst: number, everySeconds: number): FrameKind {
  return {
    kind: name,
    direction: 'tab>host',
    burst,
    everySeconds,
    maxBytes: 100,
    whenFull: 'drop-oldest',
    roles: null,
  };
}

/** A kind of a registry group: the kinds of one group share a bucket, a hold count and a line. */
function grouped(name: string, group: string, burst: number, everySeconds: number): FrameKind {
  return { ...kind(name, burst, everySeconds), group };
}

const SLOW = kind('slow', 1, 10);
const FAST = kind('fast', 1, 1);
const REQ = kind('req', 1, 1);
const PART = kind('part', 10, 0.125);
const BYE = kind('bye', 1, 1);

interface Made {
  readonly clock: Clock;
  readonly hold: RateHold<string>;
  readonly delivered: string[];
  readonly flooded: string[];
  readonly failed: { kind: string; error: unknown }[];
}

/** A hold with no receive tolerance, so a kind takes its burst and then one a period. */
function made(extra: Partial<RateHoldDeps<string>> = {}, throwOn?: string): Made {
  const clock = new Clock();
  const delivered: string[] = [];
  const flooded: string[] = [];
  const failed: { kind: string; error: unknown }[] = [];
  const hold = new RateHold<string>({
    now: clock.now,
    schedule: clock.schedule,
    rates: new KindRates(),
    silenceMs: 10_000,
    deliver: (frame) => {
      if (frame === throwOn) throw new Error(`cannot act on ${frame}`);
      delivered.push(frame);
    },
    flooded: (each, limit) => {
      flooded.push(`${each.kind} ${String(limit)}`);
    },
    failed: (each, error) => {
      failed.push({ kind: each.kind, error });
    },
    ...extra,
  });
  return { clock, hold, delivered, flooded, failed };
}

describe('RateHold: order within a kind', () => {
  it('holds a frame arriving after its kind refilled but before the late timer ran behind the ones held before it', () => {
    const { clock, hold, delivered } = made();
    hold.take(FAST, 'f1');
    hold.take(FAST, 'f2');
    expect(delivered).toEqual(['f1']);
    // f2's turn is at 1,000 ms; its timer has not run by 1,500 ms, and a token waits in the bucket.
    clock.skip(1_500);
    hold.take(FAST, 'f3');
    expect(delivered).toEqual(['f1']);
    expect(hold.size).toBe(2);
    clock.advance(0);
    expect(delivered).toEqual(['f1', 'f2']);
    clock.advance(999);
    expect(delivered).toEqual(['f1', 'f2']);
    clock.advance(1);
    expect(delivered).toEqual(['f1', 'f2', 'f3']);
    expect(hold.size).toBe(0);
  });
});

describe('RateHold: kinds apart', () => {
  it('hands on two kinds waiting at once each at its own turn: a slow one never holds up a fast one behind it', () => {
    const { clock, hold, delivered } = made();
    hold.take(SLOW, 's1');
    hold.take(SLOW, 's2');
    hold.take(FAST, 'f1');
    hold.take(FAST, 'f2');
    hold.take(FAST, 'f3');
    expect(delivered).toEqual(['s1', 'f1']);
    clock.advance(1_000);
    expect(delivered).toEqual(['s1', 'f1', 'f2']);
    clock.advance(1_000);
    expect(delivered).toEqual(['s1', 'f1', 'f2', 'f3']);
    clock.advance(7_999);
    expect(delivered).toEqual(['s1', 'f1', 'f2', 'f3']);
    clock.advance(1);
    expect(delivered).toEqual(['s1', 'f1', 'f2', 'f3', 's2']);
  });

  it('hands on the last kind only once every frame held before it was', () => {
    const { clock, hold, delivered } = made({ last: 'bye' });
    hold.take(SLOW, 's1');
    hold.take(SLOW, 's2');
    hold.take(BYE, 'bye');
    expect(delivered).toEqual(['s1']);
    clock.advance(9_999);
    expect(delivered).toEqual(['s1']);
    clock.advance(1);
    expect(delivered).toEqual(['s1', 's2', 'bye']);
  });
});

describe('RateHold: kinds held together (review M1)', () => {
  it('keeps a group in arrival order: pieces behind a held request wait for it, then follow at their own rate', () => {
    const { clock, hold, delivered } = made({ together: [['req', 'part']] });
    hold.take(REQ, 'r1');
    hold.take(REQ, 'r2');
    hold.take(PART, 'r2.p1');
    hold.take(PART, 'r2.p2');
    expect(delivered).toEqual(['r1']);
    clock.advance(999);
    expect(delivered).toEqual(['r1']);
    clock.advance(1);
    expect(delivered).toEqual(['r1', 'r2', 'r2.p1', 'r2.p2']);
    expect(hold.size).toBe(0);
  });

  it('without the group the pieces overtake the held request', () => {
    const { hold, delivered } = made();
    hold.take(REQ, 'r1');
    hold.take(REQ, 'r2');
    hold.take(PART, 'r2.p1');
    expect(delivered).toEqual(['r1', 'r2.p1']);
  });

  it('still bounds each kind of a group by its own holdLimit', () => {
    const { hold, flooded } = made({ together: [['req', 'part']] });
    const limit = holdLimit(REQ, 10_000);
    expect(limit).toBe(12);
    Array.from({ length: 1 + limit }).forEach((__, n) => {
      hold.take(REQ, `r${String(n)}`);
    });
    expect(flooded).toEqual([]);
    hold.take(REQ, 'one more');
    expect(flooded).toEqual([`req ${String(limit)}`]);
    expect(hold.size).toBe(0);
  });

  it('refuses a kind named in two groups, or the last kind in a group', () => {
    expect(() => made({ together: [['req', 'part'], ['part']] })).toThrow('two groups');
    expect(() => made({ last: 'bye', together: [['req', 'bye']] })).toThrow('last kind');
  });
});

describe('RateHold: the kinds of one registry group (the Part 2 list S1: ch_action with api_req and api_cancel, ch_event with api_res and api_end)', () => {
  const ACT = grouped('act_a', 'act', 2, 1);
  const REQUEST = grouped('act_b', 'act', 2, 1);

  it('hands on a group at one bucket: any member spends the burst, then they follow in the order they came', () => {
    const { clock, hold, delivered } = made();
    hold.take(ACT, 'a1');
    hold.take(REQUEST, 'b1');
    hold.take(ACT, 'a2');
    hold.take(REQUEST, 'b2');
    hold.take(ACT, 'a3');
    expect(delivered).toEqual(['a1', 'b1']);
    expect(hold.size).toBe(3);
    clock.advance(999);
    expect(delivered).toEqual(['a1', 'b1']);
    clock.advance(1);
    expect(delivered).toEqual(['a1', 'b1', 'a2']);
    clock.advance(1_000);
    expect(delivered).toEqual(['a1', 'b1', 'a2', 'b2']);
    clock.advance(1_000);
    expect(delivered).toEqual(['a1', 'b1', 'a2', 'b2', 'a3']);
    expect(hold.size).toBe(0);
  });

  it('without a group each kind has its own bucket and its own line, so the second kind overtakes the first', () => {
    const { hold, delivered } = made();
    const first = kind('act_a', 2, 1);
    const second = kind('act_b', 2, 1);
    [first, first, first].forEach((each, n) => {
      hold.take(each, `a${String(n)}`);
    });
    hold.take(second, 'b0');
    expect(delivered).toEqual(['a0', 'a1', 'b0']);
  });

  it('bounds the group by one holdLimit however its members mix, and names the frame that was one over', () => {
    const { hold, flooded } = made();
    const limit = holdLimit(ACT, 10_000);
    expect(limit).toBe(13);
    // The burst of 2 goes at once; then the limit waits, the members taking turns, none of them near its own limit alone.
    Array.from({ length: ACT.burst + limit }).forEach((__, n) => {
      hold.take(n % 2 === 0 ? ACT : REQUEST, `f${String(n)}`);
    });
    expect(flooded).toEqual([]);
    expect(hold.size).toBe(limit);
    hold.take(REQUEST, 'one more');
    expect(flooded).toEqual([`act_b ${String(limit)}`]);
    expect(hold.size).toBe(0);
  });

  it('holds back no kind outside the group: a frame of another group or of none goes at its own turn', () => {
    const { hold, delivered } = made();
    [ACT, ACT, ACT].forEach((each, n) => {
      hold.take(each, `a${String(n)}`);
    });
    hold.take(FAST, 'f1');
    hold.take(grouped('other', 'other', 1, 1), 'o1');
    expect(delivered).toEqual(['a0', 'a1', 'f1', 'o1']);
    expect(hold.size).toBe(1);
  });

  it("holds the last kind back behind a group's held frames, as behind any", () => {
    const { clock, hold, delivered } = made({ last: 'bye' });
    [ACT, ACT, ACT, REQUEST].forEach((each, n) => {
      hold.take(each, `a${String(n)}`);
    });
    hold.take(BYE, 'bye');
    expect(delivered).toEqual(['a0', 'a1']);
    clock.advance(2_000);
    expect(delivered).toEqual(['a0', 'a1', 'a2', 'a3', 'bye']);
  });
});

describe('RateHold: a held frame withdrawn (the Part 2 review of T3, I6)', () => {
  it('removes the held frames a predicate names, hands on none of them, and the rest follow in their order', () => {
    const { clock, hold, delivered } = made();
    hold.take(FAST, 'f1');
    hold.take(FAST, 'f2');
    hold.take(FAST, 'f3');
    hold.take(FAST, 'f4');
    expect(hold.drop((frame) => frame === 'f2')).toEqual(['f2']);
    expect(hold.size).toBe(2);
    clock.advance(1_000);
    expect(delivered).toEqual(['f1', 'f3']);
    clock.advance(1_000);
    expect(delivered).toEqual(['f1', 'f3', 'f4']);
    expect(hold.drop(() => true)).toEqual([]);
  });

  it('counts what it removes against the bound and the line: one more is no flood, and an emptied line hands on at once', () => {
    const { clock, hold, delivered, flooded } = made();
    const limit = holdLimit(FAST, 10_000);
    hold.take(FAST, 'first');
    Array.from({ length: limit }, (_, n) => `w${String(n)}`).forEach((frame) => {
      hold.take(FAST, frame);
    });
    expect(hold.drop((frame) => frame !== 'w0')).toHaveLength(limit - 1);
    hold.take(FAST, 'again');
    expect(flooded).toEqual([]);
    expect(hold.size).toBe(2);
    clock.advance(2_000);
    expect(delivered).toEqual(['first', 'w0', 'again']);
    // The line is empty and the bucket refilled: a new frame goes at once.
    clock.advance(1_000);
    hold.take(FAST, 'late');
    expect(delivered.at(-1)).toBe('late');
  });

  it('leaves no timer when nothing is held any more, and removes nothing from a stopped hold', () => {
    const { clock, hold, delivered } = made();
    hold.take(FAST, 'f1');
    hold.take(FAST, 'f2');
    expect(clock.pending).toBe(1);
    expect(hold.drop((frame) => frame === 'f2')).toEqual(['f2']);
    expect(clock.pending).toBe(0);
    clock.advance(10_000);
    expect(delivered).toEqual(['f1']);
    hold.take(FAST, 'f3');
    hold.take(FAST, 'f4');
    hold.stop();
    expect(hold.drop(() => true)).toEqual([]);
  });

  it('reaches a held frame of any kind of a group, as the group is one line', () => {
    const { clock, hold, delivered } = made();
    const act = grouped('act_a', 'act', 1, 1);
    const request = grouped('act_b', 'act', 1, 1);
    hold.take(act, 'a1');
    hold.take(request, 'b1');
    hold.take(act, 'a2');
    expect(hold.drop((frame) => frame === 'b1')).toEqual(['b1']);
    clock.advance(1_000);
    expect(delivered).toEqual(['a1', 'a2']);
  });
});

describe('RateHold: what a frame keeps while it waits (the Part 2 review of T3, I2)', () => {
  const kept = (frame: string): string => `kept(${frame})`;
  const restored = (frame: string): string => frame.slice('kept('.length, -1);

  it('keeps a frame that waits in its other form and restores it as its turn comes, never one handed on at once', () => {
    const seen: string[] = [];
    const { clock, hold, delivered } = made({
      keep: (frame) => {
        seen.push(`keep ${frame}`);
        return kept(frame);
      },
      restore: (frame) => {
        seen.push(`restore ${frame}`);
        return restored(frame);
      },
    });
    hold.take(FAST, 'f1');
    hold.take(FAST, 'f2');
    hold.take(FAST, 'f3');
    expect(seen).toEqual(['keep f2', 'keep f3']);
    expect(delivered).toEqual(['f1']);
    clock.advance(1_000);
    clock.advance(1_000);
    expect(delivered).toEqual(['f1', 'f2', 'f3']);
    expect(seen).toEqual(['keep f2', 'keep f3', 'restore kept(f2)', 'restore kept(f3)']);
  });

  it('names a held frame to a predicate by its kept form, and keeps nothing of one that was removed', () => {
    const { clock, hold, delivered } = made({ keep: kept, restore: restored });
    hold.take(FAST, 'f1');
    hold.take(FAST, 'f2');
    hold.take(FAST, 'f3');
    expect(hold.drop((frame) => frame === 'kept(f2)')).toEqual(['kept(f2)']);
    clock.advance(1_000);
    expect(delivered).toEqual(['f1', 'f3']);
  });

  it('is a failure of the hold when a kept frame cannot be restored: stopped, reported with its kind, nothing after', () => {
    const { clock, hold, delivered, failed } = made({
      keep: kept,
      restore: (frame) => {
        if (frame === 'kept(f2)') throw new Error('cannot read f2 again');
        return restored(frame);
      },
    });
    hold.take(FAST, 'f1');
    hold.take(FAST, 'f2');
    hold.take(FAST, 'f3');
    expect(() => {
      clock.advance(1_000);
    }).not.toThrow();
    expect(failed).toEqual([{ kind: 'fast', error: new Error('cannot read f2 again') }]);
    expect(hold.size).toBe(0);
    clock.advance(10_000);
    expect(delivered).toEqual(['f1']);
  });
});

describe('RateHold: stop', () => {
  it('discards what waits, cancels its timer, and hands on nothing after', () => {
    const { clock, hold, delivered } = made();
    hold.take(FAST, 'f1');
    hold.take(FAST, 'f2');
    hold.take(FAST, 'f3');
    expect(clock.pending).toBe(1);
    hold.stop();
    expect(hold.size).toBe(0);
    expect(clock.pending).toBe(0);
    clock.advance(60_000);
    hold.take(FAST, 'f4');
    clock.advance(60_000);
    expect(delivered).toEqual(['f1']);
  });
});

describe('RateHold: a throw from deliver (review L5)', () => {
  it('in the release timer: stops the hold, reports the kind and the error, and nothing more is handed on', () => {
    const { clock, hold, delivered, failed } = made({}, 'f2');
    hold.take(FAST, 'f1');
    hold.take(FAST, 'f2');
    hold.take(FAST, 'f3');
    expect(() => {
      clock.advance(1_000);
    }).not.toThrow();
    expect(failed).toEqual([{ kind: 'fast', error: new Error('cannot act on f2') }]);
    expect(hold.size).toBe(0);
    expect(clock.pending).toBe(0);
    clock.advance(10_000);
    hold.take(FAST, 'f4');
    expect(delivered).toEqual(['f1']);
  });

  it('on arrival: the same, the throw never reaching the receive', () => {
    const { hold, delivered, failed } = made({}, 'f1');
    expect(() => {
      hold.take(FAST, 'f1');
    }).not.toThrow();
    expect(failed).toEqual([{ kind: 'fast', error: new Error('cannot act on f1') }]);
    hold.take(FAST, 'f2');
    expect(delivered).toEqual([]);
  });
});

describe("the most the host's holds may keep, from the registry (review L1)", () => {
  /**
   * A session's worst case: every kind its role may send, `holdLimit` of each at its largest; the kinds of a group
   * share one count, so a group is `holdLimit` frames of the largest of its members.
   */
  function sessionBytes(kinds: readonly FrameKind[], role: 'owner' | 'operator'): number {
    const sent = kinds.filter((each) => each.direction === 'tab>host' && each.roles?.includes(role) === true);
    const largest = new Map<string, { kind: FrameKind; maxBytes: number }>();
    sent.forEach((each) => {
      const key = each.group ?? each.kind;
      const before = largest.get(key);
      if (before === undefined || each.maxBytes > before.maxBytes)
        largest.set(key, { kind: each, maxBytes: each.maxBytes });
    });
    return [...largest.values()].reduce(
      (sum, each) => sum + holdLimit(each.kind, HEARTBEAT_SILENCE_MS) * each.maxBytes,
      0,
    );
  }

  it('is the figures docs/architecture/cloud-relay.md states, under a host-wide ceiling of 900 MB', () => {
    const owner = Math.max(sessionBytes(FRAME_KINDS, 'owner'), sessionBytes(INFERENCE_SESSION_KINDS, 'owner'));
    const operator = Math.max(sessionBytes(FRAME_KINDS, 'operator'), sessionBytes(INFERENCE_SESSION_KINDS, 'operator'));
    const largest = Object.fromEntries(
      ['inf_part', 'ch_action', 'file_req'].map((name) => {
        const found = INFERENCE_SESSION_KINDS.concat(FRAME_KINDS).find((each) => each.kind === name);
        if (found === undefined) throw new Error(`${name} is not registered`);
        return [name, holdLimit(found, HEARTBEAT_SILENCE_MS)];
      }),
    );
    expect(largest).toEqual({ inf_part: 1_211, ch_action: 303, file_req: 152 });
    const figures = {
      consoleOwner: sessionBytes(FRAME_KINDS, 'owner'),
      consoleOperator: sessionBytes(FRAME_KINDS, 'operator'),
      inferenceOwner: sessionBytes(INFERENCE_SESSION_KINDS, 'owner'),
      oneInvited: MAX_PER_CALLER * operator,
      allInvited: (MAX_SESSIONS - 1) * operator,
      ownersOwn: MAX_PER_CALLER * owner,
      host: MAX_PER_CALLER * owner + (MAX_SESSIONS - MAX_PER_CALLER) * operator,
    };
    expect(figures).toEqual(PINNED);
    expect(figures.host).toBeLessThanOrEqual(HOST_CEILING_BYTES);
  });
});

/** The host's worst case across its sessions may not pass this without a change to the document and this test. */
const HOST_CEILING_BYTES = 900_000_000;

/**
 * In bytes of plaintext: the review's table (87.9 MB, 21.3 MB, 184.4 MB; 85, 149, 738 and 823 MB), the owner's console
 * session 88.2 MB since `up_s3` (the web plan direct-uploads.md R3: 153 held frames of 2,048 bytes), both console
 * sessions 36,864 bytes more since `trace` (upload-10mb-failure instrumentation: 18 held frames of 2,048 bytes), and the
 * owner's console session 21.7 MB since `up_part` was retired (2026-12-09: 605 held frames of 110,000 bytes fewer), and both
 * 17,408 bytes more since `again` (the web plan live-resilience R18: 34 held frames of 512 bytes). An invited person's
 * console session is 4,096 bytes more since `app_req` was opened to the operator (an application's own API, the Part 2
 * list S1: 8 held frames of 512 bytes); the owner's is unchanged, and the group of `ch_action` with `api_req` and
 * `api_cancel` holds 303 frames of the largest of them, as `ch_action` alone did.
 */
const PINNED = {
  consoleOwner: 21_695_504,
  consoleOperator: 21_382_160,
  inferenceOwner: 184_442_640,
  oneInvited: 85_528_640,
  allInvited: 149_675_120,
  ownersOwn: 737_770_560,
  host: 823_299_200,
};
