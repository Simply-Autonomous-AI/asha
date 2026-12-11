// A receiver's hold on authentic frames over their kind's rate (`src/daemon/cloud/relay-hold.ts`; the web plan
// cloud-connect-wake-telemetry.md R20 as amended 2026-12-06; the review
// .qa/reviews/2026-12-06-short-review-receivers-hold.md M1, M2, L1, L5). The hold alone, over a clock whose timers run
// only when the test says, so a timer that runs late is a test's choice: order within a kind, kinds apart, kinds held
// together as one line, `stop`, a throw from `deliver`, and the worst case it may hold, from the registry.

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
  /** A session's worst case: every kind its role may send, `holdLimit` of each at its largest. */
  function sessionBytes(kinds: readonly FrameKind[], role: 'owner' | 'operator'): number {
    return kinds
      .filter((each) => each.direction === 'tab>host' && each.roles?.includes(role) === true)
      .reduce((sum, each) => sum + holdLimit(each, HEARTBEAT_SILENCE_MS) * each.maxBytes, 0);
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
 * owner's console session 21.7 MB since `up_part` was retired (2026-12-09: 605 held frames of 110,000 bytes fewer).
 */
const PINNED = {
  consoleOwner: 21_678_096,
  consoleOperator: 21_360_656,
  inferenceOwner: 184_442_640,
  oneInvited: 85_442_624,
  allInvited: 149_524_592,
  ownersOwn: 737_770_560,
  host: 823_213_184,
};
