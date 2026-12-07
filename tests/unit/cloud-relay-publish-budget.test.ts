// The connection's publish budget under load, and its retries (Cloud Connect 2, the web plan's R41; A19's harness
// half). cloud-relay-socket.test.ts holds the budget's single clauses; this file holds what they do not: eight sessions
// each offered 12 frames a second, the budget counted in every sliding second with the retries inside it, the sessions
// served in turn, the retry delays drawn from a seeded random source and kept under their ceilings, the sixth failure
// of a request handed to the rule of the kinds it held, and the registry's 12 frames a second in both directions.

import { describe, expect, it } from 'vitest';

import { FRAME_KINDS, kindOf, registryProblems, type FrameKind } from '../../src/daemon/cloud/relay-frames.js';
import {
  FRAMES_PER_REQUEST,
  PublishScheduler,
  REQUESTS_PER_SECOND,
  retryCeilingMs,
  type Lane,
  type LaneHandle,
  type Outcome,
} from '../../src/daemon/cloud/relay-socket.js';

/** A clock whose timers run in time order as the test advances it. */
class FakeClock {
  at = 0;
  private timers: { at: number; run: () => void; cancelled: boolean; seq: number }[] = [];
  private seq = 0;
  readonly now = (): number => this.at;
  readonly elapsed = (): number => this.at;
  readonly schedule = (run: () => void, ms: number): (() => void) => {
    this.seq += 1;
    const timer = { at: this.at + ms, run, cancelled: false, seq: this.seq };
    this.timers.push(timer);
    return () => {
      timer.cancelled = true;
    };
  };

  /** Runs every timer due by `at + ms`, in time order, letting promises settle after each. */
  async advance(ms: number): Promise<void> {
    await settle();
    const until = this.at + ms;
    const due = this.timers
      .filter((each) => !each.cancelled && each.at <= until)
      .sort((a, b) => a.at - b.at || a.seq - b.seq)[0];
    if (due === undefined) {
      this.at = until;
      await settle();
      return;
    }
    this.timers = this.timers.filter((each) => each !== due);
    this.at = due.at;
    due.run();
    await settle();
    await this.advance(until - this.at);
  }
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

/** Runs `run` `count` times in turn. */
async function times(count: number, run: (index: number) => Promise<void> | void, index = 0): Promise<void> {
  if (index >= count) return;
  await run(index);
  await times(count, run, index + 1);
}

/** A deterministic random source in [0, 1) (mulberry32): the same seed, the same draws. */
function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

interface Sent {
  readonly at: number;
  readonly channel: string;
  readonly frames: number;
}

function kind(name: string): FrameKind {
  const found = kindOf(name);
  if (found === undefined) throw new Error(`the registry has no ${name}`);
  return found;
}

function plainLane(channel: string, stops: string[] = []): Lane {
  return {
    channel,
    token: () => 'tok',
    stop: (code) => {
      stops.push(code);
    },
  };
}

/** The most requests in any half-open second [t, t + 1000) that starts at a request. */
function busiestSecond(sent: readonly Sent[]): number {
  return Math.max(
    ...sent.map((each) => sent.filter((other) => other.at >= each.at && other.at < each.at + 1_000).length),
  );
}

describe('eight sessions each offered 12 frames a second (R41, A19)', () => {
  /** Offers 3 frames to each of `lanes` sessions every 250 ms for `seconds`, each publish taking `latencyMs`. */
  async function run(
    lanes: number,
    seconds: number,
    latencyMs: number,
  ): Promise<{ sent: Sent[]; offered: number; publish: PublishScheduler; stops: string[] }> {
    const clock = new FakeClock();
    const sent: Sent[] = [];
    const stops: string[] = [];
    const publish = new PublishScheduler({
      clock,
      random: () => 0,
      publish: (channel, events) => {
        sent.push({ at: clock.now(), channel, frames: events.length });
        return new Promise<Outcome>((resolve) => {
          clock.schedule(() => {
            resolve({ ok: true });
          }, latencyMs);
        });
      },
    });
    const handles: LaneHandle[] = Array.from({ length: lanes }, (_, index) =>
      publish.add(plainLane(`/out/${String(index)}`, stops)),
    );
    const kinds = [kind('heartbeat_ack'), kind('ch_event'), kind('ch_delta')];
    let offered = 0;
    await times(seconds * 4, async () => {
      handles.forEach((handle) => {
        kinds.forEach((each) => {
          handle.enqueue(each, `frame-${String(offered)}`);
          offered += 1;
        });
      });
      await clock.advance(250);
    });
    await clock.advance(10_000);
    return { sent, offered, publish, stops };
  }

  it('sends at most 20 requests in any second and at most 5 frames in one, all 8 sessions served alike', async () => {
    const { sent, offered, publish, stops } = await run(8, 10, 40);
    expect(REQUESTS_PER_SECOND).toBe(20);
    expect(FRAMES_PER_REQUEST).toBe(5);
    expect(busiestSecond(sent)).toBe(20);
    expect(Math.max(...sent.map((each) => each.frames))).toBe(5);
    expect(stops).toEqual([]);
    const perSession = Array.from({ length: 8 }, (_, index) =>
      sent.filter((each) => each.channel === `/out/${String(index)}`).reduce((sum, each) => sum + each.frames, 0),
    );
    expect([sent.length, offered, publish.counts]).toEqual([220, 960, { retried: 0, dropped: 0 }]);
    expect(perSession).toEqual(Array.from({ length: 8 }, () => 120));
    // Every frame offered was either published or counted dropped: none is lost silently.
    expect(perSession.reduce((sum, each) => sum + each, 0) + publish.counts.dropped).toBe(offered);
    // Eight identical sessions get the same service: none is starved while another runs ahead.
    expect(Math.max(...perSession) - Math.min(...perSession)).toBeLessThanOrEqual(FRAMES_PER_REQUEST);
    expect(Math.min(...perSession)).toBeGreaterThan(0);
  });

  it('still sends at most 20 requests in any second with 24 sessions offered the same, and serves every one', async () => {
    const { sent, offered, publish } = await run(24, 10, 40);
    expect(busiestSecond(sent)).toBe(20);
    expect(Math.max(...sent.map((each) => each.frames))).toBe(5);
    expect(new Set(sent.map((each) => each.channel)).size).toBe(24);
    // 24 sessions offer 288 frames a second against a ceiling of 100: what does not fit is counted, not lost.
    const published = sent.reduce((sum, each) => sum + each.frames, 0);
    expect([sent.length, offered, published, publish.counts]).toEqual([
      272,
      2_880,
      1_280,
      { retried: 0, dropped: 1_600 },
    ]);
  });

  it('serves the sessions in turn: with every session always waiting, the requests go 0 to 7 round after round', async () => {
    const clock = new FakeClock();
    const sent: Sent[] = [];
    const inFlight: ((outcome: Outcome) => void)[] = [];
    const publish = new PublishScheduler({
      clock,
      random: () => 0,
      publish: (channel, events) => {
        sent.push({ at: clock.now(), channel, frames: events.length });
        return new Promise<Outcome>((resolve) => inFlight.push(resolve));
      },
    });
    const handles = Array.from({ length: 8 }, (_, index) => publish.add(plainLane(`/out/${String(index)}`)));
    // One frame each goes out at once and stays in flight; the 10 more each then wait behind it.
    handles.forEach((handle) => handle.enqueue(kind('heartbeat_ack'), 'first'));
    handles.forEach((handle) => {
      [0, 1, 2, 3, 4].forEach((index) => handle.enqueue(kind('ch_event'), `event-${String(index)}`));
      [0, 1, 2, 3, 4].forEach((index) => handle.enqueue(kind('ch_delta'), `delta-${String(index)}`));
    });
    expect(sent).toHaveLength(8);
    // Round after round the answers come back in session order, and the next request goes to the next in turn.
    await times(3, async () => {
      inFlight.splice(0).forEach((answer) => {
        answer({ ok: true });
      });
      await clock.advance(0);
    });
    // 8 first requests and 2 rounds of 8 are 24; only 20 fit in the first second, and the other 4 wait for it to turn.
    expect(sent).toHaveLength(20);
    expect(sent.map((each) => each.at)).toEqual(Array.from({ length: 20 }, () => 0));
    await clock.advance(999);
    expect(sent).toHaveLength(20);
    await clock.advance(1);
    expect(sent.map((each) => each.channel)).toEqual(
      Array.from({ length: 24 }, (_, index) => `/out/${String(index % 8)}`),
    );
    expect(sent.map((each) => each.frames)).toEqual([
      ...Array.from({ length: 8 }, () => 1),
      ...Array.from({ length: 16 }, () => 5),
    ]);
    expect(sent.slice(20).map((each) => each.at)).toEqual([1_000, 1_000, 1_000, 1_000]);
  });

  it('carries the turn over to the next second: the sessions that waited for the budget go before those that were served', async () => {
    const clock = new FakeClock();
    const sent: Sent[] = [];
    const publish = new PublishScheduler({
      clock,
      random: () => 0,
      publish: (channel, events) => {
        sent.push({ at: clock.now(), channel, frames: events.length });
        return Promise.resolve<Outcome>({ ok: true });
      },
    });
    const handles = Array.from({ length: 25 }, (_, index) => publish.add(plainLane(`/out/${String(index)}`)));
    // Each session holds 10 frames, two kinds of 5, so one request does not empty it.
    handles.forEach((handle) => {
      [0, 1, 2, 3, 4].forEach((index) => handle.enqueue(kind('ch_event'), `event-${String(index)}`));
      [0, 1, 2, 3, 4].forEach((index) => handle.enqueue(kind('ch_delta'), `delta-${String(index)}`));
    });
    await clock.advance(999);
    expect(sent).toHaveLength(20);
    await clock.advance(1);
    const second = sent.filter((each) => each.at === 1_000).map((each) => each.channel);
    expect(second.slice(0, 5)).toEqual(['/out/20', '/out/21', '/out/22', '/out/23', '/out/24']);
    expect(second).toHaveLength(20);
  });

  it('counts a retry as one of the second 20 requests, so retries and new frames together stay at 20', async () => {
    const clock = new FakeClock();
    const sent: Sent[] = [];
    const publish = new PublishScheduler({
      clock,
      random: () => 0,
      publish: (channel, events) => {
        sent.push({ at: clock.now(), channel, frames: events.length });
        // The first 20 requests are throttled; every request after them is accepted.
        return Promise.resolve<Outcome>(sent.length <= 20 ? { ok: false, code: 'throttled' } : { ok: true });
      },
    });
    const handles = Array.from({ length: 30 }, (_, index) => publish.add(plainLane(`/out/${String(index)}`)));
    handles.forEach((handle) => handle.enqueue(kind('heartbeat_ack'), 'e'));
    await clock.advance(10_000);
    // 30 first attempts, 20 retried at a draw of 0 (no wait): 50 requests, never more than 20 in a second.
    expect(sent).toHaveLength(50);
    expect(publish.counts).toEqual({ retried: 20, dropped: 0 });
    expect(busiestSecond(sent)).toBeLessThanOrEqual(20);
    expect(sent.filter((each) => each.at === 0)).toHaveLength(20);
  });
});

describe('a throttled or meter_unavailable request, retried (R41, A19)', () => {
  it('draws each delay from a seeded source below its ceiling of 250 ms doubling, over 6 attempts, counting every retry', async () => {
    const draws: number[] = [];
    const source = seeded(20_261_129);
    const clock = new FakeClock();
    const calls: number[] = [];
    const publish = new PublishScheduler({
      clock,
      random: () => {
        const draw = source();
        draws.push(draw);
        return draw;
      },
      publish: () => {
        calls.push(clock.now());
        // Five refusals, alternately throttled and meter_unavailable, then the sixth attempt is accepted.
        const code = calls.length % 2 === 0 ? 'throttled' : 'meter_unavailable';
        return Promise.resolve<Outcome>(calls.length <= 5 ? { ok: false, code } : { ok: true });
      },
    });
    publish.add(plainLane('/out/a')).enqueue(kind('heartbeat_ack'), 'e');
    await clock.advance(30_000);
    expect(calls).toHaveLength(6);
    expect(draws).toHaveLength(5);
    const ceilings = [250, 500, 1_000, 2_000, 4_000];
    expect([1, 2, 3, 4, 5].map(retryCeilingMs)).toEqual(ceilings);
    const delays = calls.slice(1).map((at, index) => at - (calls[index] ?? 0));
    // The five delays seed 20_261_129 draws, written out: each the draw times its ceiling, rounded down.
    expect(delays).toEqual([132, 446, 763, 1_071, 1_505]);
    delays.forEach((delay, index) => {
      expect(delay).toBeGreaterThanOrEqual(0);
      expect(delay).toBeLessThan(ceilings[index] ?? 0);
    });
    expect(publish.counts).toEqual({ retried: 5, dropped: 0 });
  });

  it('keeps every delay of 40 seeded requests under its ceiling, the draw 0 retrying at once and a draw just under 1 a ms short', async () => {
    const clock = new FakeClock();
    let last = 0;
    let attempt = 0;
    const gaps: { failed: number; gap: number }[] = [];
    const publish = new PublishScheduler({
      clock,
      random: seeded(7),
      publish: () => {
        attempt += 1;
        if (attempt > 1) gaps.push({ failed: attempt - 1, gap: clock.now() - last });
        last = clock.now();
        return Promise.resolve<Outcome>(attempt < 6 ? { ok: false, code: 'throttled' } : { ok: true });
      },
    });
    const handle = publish.add(plainLane('/out/a'));
    await times(40, async (request) => {
      attempt = 0;
      handle.enqueue(kind('heartbeat_ack'), `e${String(request)}`);
      await clock.advance(20_000);
    });
    expect(gaps).toHaveLength(40 * 5);
    gaps.forEach(({ failed, gap }) => {
      expect(gap).toBeGreaterThanOrEqual(0);
      expect(gap).toBeLessThan(retryCeilingMs(failed));
    });

    const edge = async (draw: number): Promise<number[]> => {
      const own = new FakeClock();
      const at: number[] = [];
      const scheduler = new PublishScheduler({
        clock: own,
        random: () => draw,
        publish: () => {
          at.push(own.now());
          return Promise.resolve<Outcome>(at.length < 6 ? { ok: false, code: 'meter_unavailable' } : { ok: true });
        },
      });
      scheduler.add(plainLane('/out/a')).enqueue(kind('heartbeat_ack'), 'e');
      await own.advance(60_000);
      return at.slice(1).map((each, index) => each - (at[index] ?? 0));
    };
    await expect(edge(0)).resolves.toEqual([0, 0, 0, 0, 0]);
    await expect(edge(0.9999999)).resolves.toEqual([249, 499, 999, 1_999, 3_999]);
  });

  it('hands the frames of the sixth failure to their kinds rule for a full queue: a close kind ends the session', async () => {
    const clock = new FakeClock();
    const stops: string[] = [];
    let calls = 0;
    const publish = new PublishScheduler({
      clock,
      random: () => 0.5,
      publish: () => {
        calls += 1;
        return Promise.resolve<Outcome>({ ok: false, code: 'throttled' });
      },
    });
    expect(kind('open').whenFull).toBe('close');
    publish.add(plainLane('/out/a', stops)).enqueue(kind('open'), 'o1');
    await clock.advance(60_000);
    expect(calls).toBe(6);
    expect(stops).toEqual(['queue_full']);
    expect(publish.counts).toEqual({ retried: 5, dropped: 1 });
  });

  it('hands them to a drop-oldest rule otherwise: the frames are counted dropped, the session stays, the next frame goes', async () => {
    const clock = new FakeClock();
    const stops: string[] = [];
    const events: string[][] = [];
    let refusing = true;
    const publish = new PublishScheduler({
      clock,
      random: () => 0.5,
      publish: (_channel, sent) => {
        events.push([...sent]);
        return Promise.resolve<Outcome>(refusing ? { ok: false, code: 'meter_unavailable' } : { ok: true });
      },
    });
    const handle = publish.add(plainLane('/out/a', stops));
    expect(kind('heartbeat_ack').whenFull).toBe('drop-oldest');
    handle.enqueue(kind('heartbeat_ack'), 'h1');
    await clock.advance(60_000);
    expect(events).toEqual([['h1'], ['h1'], ['h1'], ['h1'], ['h1'], ['h1']]);
    expect(stops).toEqual([]);
    expect(publish.counts).toEqual({ retried: 5, dropped: 1 });
    refusing = false;
    expect(handle.enqueue(kind('heartbeat_ack'), 'h2')).toBe(true);
    await clock.advance(1);
    expect(events.at(-1)).toEqual(['h2']);
    expect(events).toHaveLength(7);
    expect(stops).toEqual([]);
    expect(publish.counts).toEqual({ retried: 5, dropped: 1 });
  });

  it('ends the session at the sixth failure when one of the frames held a close kind among drop-oldest ones', async () => {
    const clock = new FakeClock();
    const stops: string[] = [];
    const requests: { at: number; events: string[] }[] = [];
    const publish = new PublishScheduler({
      clock,
      random: () => 0,
      publish: (_channel, events) => {
        requests.push({ at: clock.now(), events: [...events] });
        return Promise.resolve<Outcome>({ ok: false, code: 'throttled' });
      },
    });
    const handle = publish.add(plainLane('/out/a', stops));
    // The heartbeat goes out alone at once; the bye and the open, waiting behind it, go together in the next request.
    handle.enqueue(kind('heartbeat'), 'h');
    handle.enqueue(kind('bye'), 'b');
    handle.enqueue(kind('open'), 'o');
    await clock.advance(60_000);
    expect(requests).toEqual([
      ...Array.from({ length: 6 }, () => ({ at: 0, events: ['h'] })),
      ...Array.from({ length: 6 }, () => ({ at: 0, events: ['b', 'o'] })),
    ]);
    expect(stops).toEqual(['queue_full']);
    // Ten retries; the heartbeat's one frame and the bye and open's two are each counted dropped.
    expect(publish.counts).toEqual({ retried: 10, dropped: 3 });
  });

  it.each([
    ['capped', 0],
    ['capped', 2],
    ['already_subscribed', 0],
    ['already_subscribed', 2],
  ] as const)(
    'never retries a publish refused %s after %i throttled attempts, and draws no delay for it',
    async (code, throttled) => {
      const clock = new FakeClock();
      const stops: string[] = [];
      let draws = 0;
      let calls = 0;
      const publish = new PublishScheduler({
        clock,
        random: () => {
          draws += 1;
          return 0.5;
        },
        publish: () => {
          calls += 1;
          return Promise.resolve<Outcome>(calls <= throttled ? { ok: false, code: 'throttled' } : { ok: false, code });
        },
      });
      publish.add(plainLane('/out/a', stops)).enqueue(kind('heartbeat_ack'), 'e');
      await clock.advance(120_000);
      expect(calls).toBe(throttled + 1);
      expect(draws).toBe(throttled);
      expect(stops).toEqual([code]);
      expect(publish.counts).toEqual({ retried: throttled, dropped: 1 });
    },
  );
});

describe('the registry holds a direction to 12 frames a second (R41, A19)', () => {
  /** `count` kinds of one frame a second each, in `direction`. */
  function kinds(count: number, direction: FrameKind['direction'], prefix = 'k'): FrameKind[] {
    return Array.from({ length: count }, (_, index) => ({
      kind: `${prefix}${String(index)}`,
      direction,
      burst: 1,
      everySeconds: 1,
      maxBytes: 64,
      whenFull: 'drop-oldest',
      roles: direction === 'tab>host' ? ['owner'] : null,
    }));
  }

  it.each(['tab>host', 'host>tab'] as const)(
    'passes 12 frames a second and fails 13 in the %s direction',
    (direction) => {
      expect(registryProblems(kinds(12, direction))).toEqual([]);
      expect(registryProblems(kinds(13, direction))).toEqual([
        `the ${direction} kinds add up to 13 frames a second, over 12`,
      ]);
    },
  );

  it('fails each direction on its own account, and the registry as shipped passes', () => {
    const both = [...kinds(13, 'tab>host'), ...kinds(13, 'host>tab', 'h')];
    expect(registryProblems(both)).toEqual([
      'the tab>host kinds add up to 13 frames a second, over 12',
      'the host>tab kinds add up to 13 frames a second, over 12',
    ]);
    expect(registryProblems(FRAME_KINDS)).toEqual([]);
  });
});
