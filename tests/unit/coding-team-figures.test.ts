// R27's rule after step 11 and step 11's outcome table (docs/plans/archive/coding-team.md R27, step 11;
// tests/helpers/coding-team-figures.ts): three times the most calls and the slowest session, the bound rounded up to a
// whole 60,000 ms, each never below coding-agent's figure; messageTimeoutMs the bound and 30,000; the worst case of 53
// consults, the install, the baseline, 23 test runs and three measurements against the 27,805,000 ms deadline; and each
// row of the outcome table selected by its own trigger.
import { describe, expect, it } from 'vitest';

import {
  memberFigures,
  outcomes,
  overDeadline,
  worstCaseMs,
  type MeasuredRun,
  type MemberSession,
} from '../helpers/coding-team-figures.js';
import { thrownBy } from '../helpers/thrown.js';

/** coding-agent's figures, the six recipes' memberTask until step 11. */
const FLOOR = { callLimit: 40, opencodeBoundMs: 660_000 };

const session = (over: Partial<MemberSession> = {}): MemberSession => ({
  member: 'coder',
  ms: 100_000,
  calls: 5,
  refusedForLength: false,
  refusedCallLimit: false,
  compacted: false,
  pastBound: false,
  answered: true,
  ...over,
});
const run = (sessions: readonly MemberSession[], over: Partial<MeasuredRun> = {}): MeasuredRun => ({
  wallMs: 3_600_000,
  consults: 20,
  result: 'accepted: converged',
  sessions,
  ...over,
});

describe("R27's member figures after step 11", () => {
  it('keeps the floor where three times the records is below it: 5 calls, 122,016 ms', () => {
    expect(memberFigures([run([session({ calls: 5, ms: 122_016 })])], FLOOR)).toEqual({
      callLimit: 40,
      opencodeBoundMs: 660_000,
      messageTimeoutMs: 690_000,
    });
  });

  it('takes three times the most calls, unrounded, and the slowest session over all runs', () => {
    const runs = [run([session({ calls: 15, ms: 300_000 })]), run([session({ calls: 2, ms: 10_000 })])];
    expect(memberFigures(runs, FLOOR)).toEqual({ callLimit: 45, opencodeBoundMs: 900_000, messageTimeoutMs: 930_000 });
  });

  it('rounds the bound up to a whole 60,000: 300,001 ms gives 960,000', () => {
    expect(memberFigures([run([session({ ms: 300_001 })])], FLOOR).opencodeBoundMs).toBe(960_000);
  });

  it('refuses records with no session, naming why', () => {
    expect((thrownBy(() => memberFigures([run([])], FLOOR)) as Error).message).toBe(
      'step 11 recorded no member session: no figure can be worked out (docs/plans/archive/coding-team.md R27)',
    );
  });
});

describe("R27's worst case", () => {
  it('is 53 consults, the install, the baseline, 23 test runs and three measurements', () => {
    expect(worstCaseMs({ messageTimeoutMs: 690_000, installMs: 0, baselineMs: 0, testMs: 0, measureMs: 0 })).toBe(
      36_570_000,
    );
    expect(
      worstCaseMs({
        messageTimeoutMs: 690_000,
        installMs: 1_800_000,
        baselineMs: 600_000,
        testMs: 60_000,
        measureMs: 120_000,
      }),
    ).toBe(36_570_000 + 1_800_000 + 600_000 + 23 * 60_000 + 3 * 120_000);
  });

  it('is over the deadline above 27,805,000 ms and not at it', () => {
    expect([overDeadline(27_805_000), overDeadline(27_805_001), overDeadline(36_570_000)]).toEqual([false, true, true]);
  });
});

describe("step 11's outcome table", () => {
  it('selects nothing changed when every session fits and answers', () => {
    expect(outcomes([run([session(), session({ member: 'tester' })])])).toEqual(['nothing changed']);
  });

  it('selects each row by its own trigger', () => {
    const cases: readonly (readonly [string, readonly MeasuredRun[]])[] = [
      ['shorten the workflows', [run([session({ refusedForLength: true })])]],
      ['shorten the workflows', [run([session({ compacted: true })])]],
      ['memberTask again', [run([session({ pastBound: true })])]],
      ['memberTask again', [run([session({ refusedCallLimit: true })])]],
      ['restate the answer file', [run([session({ answered: false }), session({ answered: false })])]],
      ['past the deadline', [run([session()], { wallMs: 27_805_001 })]],
      ['consult count defect', [run([session()], { consults: 54 })]],
    ];
    expect(cases.map(([, runs]) => outcomes(runs))).toEqual(cases.map(([row]) => [row]));
  });

  it('does not restate the answer file for one session without one, nor flag a run at the deadline or 53 consults', () => {
    expect(outcomes([run([session({ answered: false }), session()], { wallMs: 27_805_000, consults: 53 })])).toEqual([
      'nothing changed',
    ]);
  });
});
