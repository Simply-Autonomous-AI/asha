// The coding team's result lines (docs/plans/coding-team.md R17, A17's line half; R5's accepted forms): each line of
// R17's table character for character, BLOCKED's reason cut at 200 characters, the copy-out's refusal line, and the
// daemon's reading of a run's `result`, accepted only as one of R17's three `accepted:` forms with whole numbers.
// Deciding which line a run ends with, from /director/record/ alone, is the director's protocol (step 7), not built.

import { describe, expect, it } from 'vitest';

import {
  copyOutRefusedLine,
  isAcceptedResult,
  resultLine,
  type RunResult,
} from '../../src/shared/coding-team-result.js';

describe("R17's result lines", () => {
  const lines: readonly [RunResult, string][] = [
    [{ kind: 'converged', lows: 0 }, 'accepted: converged'],
    [{ kind: 'converged', lows: 3 }, 'accepted: converged with 3 lows listed'],
    [{ kind: 'capped', mediums: 2, lows: 5 }, 'accepted: capped at round 3 with 2 mediums and 5 lows listed'],
    [{ kind: 'capped', mediums: 0, lows: 0 }, 'accepted: capped at round 3 with 0 mediums and 0 lows listed'],
    [{ kind: 'command-failed', command: 'test', exit: 1 }, 'not accepted: test failed at the end (exit 1)'],
    [{ kind: 'command-failed', command: 'lint', exit: 2 }, 'not accepted: lint failed at the end (exit 2)'],
    [{ kind: 'command-failed', command: 'typecheck', exit: 3 }, 'not accepted: typecheck failed at the end (exit 3)'],
    [{ kind: 'command-failed', command: 'coverage', exit: 4 }, 'not accepted: coverage failed at the end (exit 4)'],
    [{ kind: 'highs-open', highs: 2 }, 'not accepted: 2 highs open at round 3'],
    [{ kind: 'incomplete', round: 2 }, 'not accepted: round 2 incomplete'],
    [
      { kind: 'blocked', member: 'analyst', reason: 'no package.json' },
      'not accepted: blocked: analyst: no package.json',
    ],
    [{ kind: 'coder-sessions' }, 'not accepted: the coder did not make the tests pass in 5 sessions'],
    [{ kind: 'failed-twice', member: 'tester' }, 'not accepted: tester failed twice'],
    [{ kind: 'reason', reason: 'workspace over 16 GiB' }, 'not accepted: workspace over 16 GiB'],
    [{ kind: 'reason', reason: 'no test procedure found' }, 'not accepted: no test procedure found'],
    [
      { kind: 'reason', reason: 'the new tests pass before the change' },
      'not accepted: the new tests pass before the change',
    ],
    [{ kind: 'reason', reason: 'time budget reached' }, 'not accepted: time budget reached'],
    [
      { kind: 'reason', reason: 'the post budget could not be raised' },
      'not accepted: the post budget could not be raised',
    ],
    [{ kind: 'reason', reason: 'consult budget reached' }, 'not accepted: consult budget reached'],
    [{ kind: 'reason', reason: 'install failed' }, 'not accepted: install failed'],
    [
      { kind: 'reason', reason: 'install wrote outside ignored paths' },
      'not accepted: install wrote outside ignored paths',
    ],
    [{ kind: 'reason', reason: 'installed files over 1 GiB' }, 'not accepted: installed files over 1 GiB'],
  ];

  it.each(lines)('writes %j as %j', (result, line) => {
    expect(resultLine(result)).toBe(line);
  });

  it("cuts BLOCKED's reason at 200 characters, and keeps one of 200 whole", () => {
    expect(resultLine({ kind: 'blocked', member: 'coder', reason: 'x'.repeat(201) })).toBe(
      `not accepted: blocked: coder: ${'x'.repeat(200)}`,
    );
    expect(resultLine({ kind: 'blocked', member: 'coder', reason: 'y'.repeat(200) })).toBe(
      `not accepted: blocked: coder: ${'y'.repeat(200)}`,
    );
  });

  it('cuts by characters, not UTF-16 units, so no surrogate pair or joined emoji is split', () => {
    const line = resultLine({ kind: 'blocked', member: 'coder', reason: '😀'.repeat(201) });
    expect(line).toBe(`not accepted: blocked: coder: ${'😀'.repeat(200)}`);
    const family = '👩\u200D👩\u200D👧';
    expect(resultLine({ kind: 'blocked', member: 'coder', reason: family.repeat(201) })).toBe(
      `not accepted: blocked: coder: ${family.repeat(200)}`,
    );
  });

  it("writes the daemon's line for a refused copy-out", () => {
    expect(copyOutRefusedLine('the result holds installed package files')).toBe(
      'not accepted: copy-out refused: the result holds installed package files',
    );
  });
});

describe("the daemon's reading of a run's result (R5)", () => {
  it.each([
    'accepted: converged',
    'accepted: converged with 3 lows listed',
    'accepted: converged with 0 lows listed',
    'accepted: capped at round 3 with 2 mediums and 5 lows listed',
    'accepted: capped at round 3 with 10 mediums and 0 lows listed',
  ])('accepts %j', (line) => {
    expect(isAcceptedResult(line)).toBe(true);
  });

  it.each([
    undefined,
    null,
    3,
    '',
    'accepted: maybe',
    'accepted: converged ',
    ' accepted: converged',
    'accepted: converged\n',
    'accepted: converged with -1 lows listed',
    'accepted: converged with 1.5 lows listed',
    'accepted: converged with 01 lows listed',
    'accepted: converged with 3 lows',
    'accepted: capped at round 2 with 2 mediums and 5 lows listed',
    'accepted: capped at round 3 with 2 mediums and five lows listed',
    'not accepted: blocked: coder: x',
    'not accepted: test failed at the end (exit 1)',
  ])('refuses %j', (line) => {
    expect(isAcceptedResult(line)).toBe(false);
  });
});
