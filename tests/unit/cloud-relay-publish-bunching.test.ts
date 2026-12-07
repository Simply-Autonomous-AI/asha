// When the host's file_info frames reach a tab, as the shared file tests/fixtures/cloud/publish-bunching-vectors.json
// records them (the review .qa/reviews/2026-12-06-delta-review-files-ux.md H1; the web plan's R20 and R41). The host
// admits one file_info a second, exactly its kind's rate, but its PublishScheduler keeps one request of a session in
// flight and carries up to FRAMES_PER_REQUEST waiting frames in the next: a publish slower than a second, or one
// retried, puts frames admitted a second apart on the wire together. This file runs the real scheduler for each of the
// file's scenarios and holds its arrivals to them; the website replays the same arrivals into its Session
// (web tests/unit/live-session-bunching.test.ts) and must deliver every frame. A change to the scheduler that moves an
// arrival fails here, and the file, rewritten in both repositories, carries the new timing to the tab's test.

import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { KindRates, kindOf, type FrameKind } from '../../src/daemon/cloud/relay-frames.js';
import { FRAMES_PER_REQUEST, PublishScheduler, type Outcome } from '../../src/daemon/cloud/relay-socket.js';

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

interface Vectors {
  readonly kind: string;
  readonly admitEveryMs: number;
  readonly frames: number;
  readonly latencyMs: number;
  readonly random: number;
  readonly scenarios: readonly Scenario[];
}

const MS_PER_SECOND = 1_000;
/** AppSync's batch limit, which the host's scheduler keeps (R41). */
const APPSYNC_BATCH = 5;
/** The most frames that reach the tab at one instant, scenario by scenario: none bunched on time, two when slow. */
const MOST_AT_ONE_INSTANT = [1, 1, 2, 2];

const VECTORS = JSON.parse(
  readFileSync(path.join(import.meta.dirname, '..', 'fixtures', 'cloud', 'publish-bunching-vectors.json'), 'utf8'),
) as Vectors;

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

/** Runs the scheduler for one scenario: the time each frame reached the tab, frame by frame. */
async function arrivalsOf(scenario: Scenario): Promise<number[]> {
  const clock = new FakeClock();
  const kind = registered(VECTORS.kind);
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
  const lane = scheduler.add({ channel: '/out/a/h/s', token: () => 'tok', stop: (code) => stops.push(code) });
  // The host's own bucket for the kind: every admission below is within its rate exactly (R20's sender).
  const sender = new KindRates();
  const admitAt = async (index: number): Promise<void> => {
    if (index >= VECTORS.frames) return;
    await clock.runUntil(index * VECTORS.admitEveryMs);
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

describe("the host's file_info on the wire, as the tab receives it (R20, R41; H1 of 2026-12-06)", () => {
  it('is a kind of burst 1, one a second, sent in requests of up to 5 frames', () => {
    const kind = registered(VECTORS.kind);
    expect([kind.burst, kind.everySeconds * MS_PER_SECOND]).toEqual([1, VECTORS.admitEveryMs]);
    expect(FRAMES_PER_REQUEST).toBe(APPSYNC_BATCH);
  });

  it.each(VECTORS.scenarios.map((each) => [each.name, each] as const))(
    '%s: arrives exactly as the shared file says',
    async (_, scenario) => {
      expect(await arrivalsOf(scenario)).toEqual(scenario.arrivals);
    },
  );

  it('puts frames admitted a second apart on the wire at one instant when a publish is slow or retried', () => {
    const together = (arrivals: readonly number[]): number =>
      Math.max(...arrivals.map((at) => arrivals.filter((other) => other === at).length));
    expect(VECTORS.scenarios.map((each) => together(each.arrivals))).toEqual(MOST_AT_ONE_INSTANT);
  });
});
