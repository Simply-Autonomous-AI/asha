// When a sender's frames reach this repository's receivers bunched, as tests/fixtures/cloud/receive-bunching-vectors.json
// records them (the web plan cloud-connect-wake-telemetry.md R20 as amended 2026-12-06, R41; the review
// .qa/reviews/2026-12-06-delta-review-files-ux.md H1). A sender keeps each kind's rate exactly, but its
// PublishScheduler keeps one request of a session in flight and carries up to 5 waiting frames in the next, so a
// publish slower than the kind's period, or one retried, lands frames admitted apart at one instant. The tab's
// scheduler (web auth-src/console/live/appsync.ts) is the host's algorithm with the host's constants, which the file
// lists and this test holds the host's to; this file runs the host's real scheduler for each stream and scenario and
// holds the file's arrivals to it. The host's receiver (cloud-relay-sessions.test.ts) and the connector's
// (connector-session.test.ts) replay the same arrivals and must act on every frame, in order.

import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { KindRates, kindOf, type FrameKind } from '../../src/daemon/cloud/relay-frames.js';
import {
  FRAMES_PER_REQUEST,
  PublishScheduler,
  REQUESTS_PER_SECOND,
  retryCeilingMs,
  type Outcome,
} from '../../src/daemon/cloud/relay-socket.js';

interface Answer {
  readonly call: number;
  readonly afterMs: number;
  readonly code: 'ok' | 'throttled';
}

interface Scenario {
  readonly name: string;
  readonly answers: readonly Answer[];
  readonly arrivals: readonly number[];
}

interface Stream {
  readonly kinds: readonly string[];
  readonly admittedMs: readonly number[];
  readonly scenarios: readonly Scenario[];
}

interface Vectors {
  readonly scheduler: {
    readonly requestsPerSecond: number;
    readonly framesPerRequest: number;
    readonly firstCeilingMs: number;
    readonly maxCeilingMs: number;
  };
  readonly latencyMs: number;
  readonly random: number;
  readonly streams: readonly Stream[];
}

const VECTORS = JSON.parse(
  readFileSync(path.join(import.meta.dirname, '..', 'fixtures', 'cloud', 'receive-bunching-vectors.json'), 'utf8'),
) as Vectors;

/** Enough attempts for the ceiling to reach its most: 250 ms doubled five times is past 8 s. */
const MANY_ATTEMPTS = 10;
/** The most frames at one instant, stream by stream and scenario by scenario. */
const MOST_AT_ONE_INSTANT = [
  [1, 1, 2, 2],
  [3, 4, 3],
];

/** A clock whose timers run in time order as the test advances it. */
class FakeClock {
  at = 0;
  private timers: { at: number; run: () => void; seq: number }[] = [];
  private seq = 0;
  readonly now = (): number => this.at;
  readonly elapsed = (): number => this.at;
  readonly schedule = (run: () => void, ms: number): (() => void) => {
    this.seq += 1;
    const timer = { at: this.at + ms, run, seq: this.seq };
    this.timers.push(timer);
    return () => {
      this.timers = this.timers.filter((each) => each !== timer);
    };
  };

  /** Runs every timer due by `until`, in time order, letting promises settle after each. */
  async runUntil(until: number): Promise<void> {
    await settle();
    const due = this.timers.filter((each) => each.at <= until).sort((a, b) => a.at - b.at || a.seq - b.seq)[0];
    if (due === undefined) {
      this.at = until;
      await settle();
      return;
    }
    this.timers = this.timers.filter((each) => each !== due);
    this.at = due.at;
    due.run();
    await this.runUntil(until);
  }
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

function registered(name: string): FrameKind {
  const found = kindOf(name);
  if (found === undefined) throw new Error(`the registry has no ${name}`);
  return found;
}

/** Runs the scheduler for one stream's scenario: the time each frame reached the receiver, frame by frame. */
async function arrivalsOf(stream: Stream, scenario: Scenario): Promise<number[]> {
  const clock = new FakeClock();
  const kind = registered(stream.kinds[0] ?? '');
  const arrivals: number[] = [];
  let calls = 0;
  const scheduler = new PublishScheduler({
    clock,
    random: () => VECTORS.random,
    publish: (_channel, events) => {
      const answer = scenario.answers.find((each) => each.call === calls) ?? {
        call: calls,
        afterMs: VECTORS.latencyMs,
        code: 'ok',
      };
      calls += 1;
      return new Promise<Outcome>((resolve) => {
        clock.schedule(() => {
          if (answer.code === 'ok') {
            events.forEach((event) => {
              arrivals[Number(event)] = clock.now();
            });
            resolve({ ok: true });
          } else {
            resolve({ ok: false, code: answer.code });
          }
        }, answer.afterMs);
      });
    },
  });
  const stops: string[] = [];
  const lane = scheduler.add({ channel: '/in/a/h/s', token: () => 'tok', stop: (code) => stops.push(code) });
  // The sender's own bucket for the kind: every admission below is within its rate exactly (R20's sender).
  const sender = new KindRates();
  const admitAt = async (index: number): Promise<void> => {
    const at = stream.admittedMs[index];
    if (at === undefined) return;
    await clock.runUntil(at);
    expect(sender.admit(kind, clock.now())).toBe(true);
    expect(lane.enqueue(kind, String(index))).toBe(true);
    await admitAt(index + 1);
  };
  await admitAt(0);
  const QUIET_MS = 60_000;
  await clock.runUntil(clock.now() + QUIET_MS);
  expect(stops).toEqual([]);
  expect(scheduler.counts.dropped).toBe(0);
  return arrivals;
}

const cases = VECTORS.streams.flatMap((stream) =>
  stream.scenarios.map((scenario) => [`${stream.kinds.join(', ')}: ${scenario.name}`, stream, scenario] as const),
);

describe("a sender's frames on the wire, as this repository's receivers get them (R20, R41; H1 of 2026-12-06)", () => {
  it("lists the scheduler's constants as the host's are, the tab's being the same (web appsync.ts)", () => {
    expect({
      requestsPerSecond: REQUESTS_PER_SECOND,
      framesPerRequest: FRAMES_PER_REQUEST,
      firstCeilingMs: retryCeilingMs(1),
      maxCeilingMs: retryCeilingMs(MANY_ATTEMPTS),
    }).toEqual(VECTORS.scheduler);
  });

  it("stands each stream for kinds of one rate, the senders' each admitted within it", () => {
    const rates = VECTORS.streams.map((stream) =>
      stream.kinds.map((name) => {
        const kind = registered(name);
        return [kind.burst, kind.everySeconds];
      }),
    );
    expect(rates).toEqual([
      [[1, 1]],
      // `up_part` stood beside `inf_out` at this rate until it was retired on 2026-12-09.
      [[4, 0.25]],
    ]);
  });

  it.each(cases)('%s: arrives exactly as the shared file says', async (_, stream, scenario) => {
    expect(await arrivalsOf(stream, scenario)).toEqual(scenario.arrivals);
  });

  it('puts frames admitted apart on the wire at one instant when a publish is slow or retried', () => {
    const together = (arrivals: readonly number[]): number =>
      Math.max(...arrivals.map((at) => arrivals.filter((other) => other === at).length));
    expect(VECTORS.streams.map((stream) => stream.scenarios.map((each) => together(each.arrivals)))).toEqual(
      MOST_AT_ONE_INSTANT,
    );
  });
});
