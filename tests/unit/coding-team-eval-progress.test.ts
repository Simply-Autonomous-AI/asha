// The coding team's eval, each run's score as soon as it ends (docs/plans/archive/coding-team.md A30; the lead, 2026-11-28):
// tests/agents/coding-team-eval-progress.ts, the plan of runs, the progress file's two lines, written and flushed one
// at a time, and CODING_TEAM_EVAL_STOP_ON_FAIL's skip. The studio file that uses it
// (tests/agents/coding-team-eval.studio.test.ts) runs on the studio alone; this holds its logic with no model.

import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { CODING_TEAM_CASES, evalSelection } from '../../evals/coding-team/score.js';
import {
  SKIPPED,
  appendProgress,
  progressPath,
  replyLine,
  runPlan,
  scoredLine,
  skipReason,
  stopOnFail,
} from '../agents/coding-team-eval-progress.js';
import { tempFolder } from '../helpers/git-repos.js';

const made: string[] = [];
afterAll(() => {
  made.forEach((path) => {
    rmSync(path, { recursive: true, force: true });
  });
});

const AT = new Date('2026-11-28T23:41:05.123Z');
/** A run's figures as the lines carry them: repeats and wall times. */
const SECOND = 2;
const THIRD = 3;
const LONG_MS = 1_612_004;
const SHORT_MS = 42;
const FIRST_MS = 5;
const NEXT_MS = 6;

describe('runPlan: every selected case, each repeat in turn, in the eval order', () => {
  it('the eval: fifteen runs, clamp 1-3 first and contradiction 1-3 last', () => {
    expect(runPlan(evalSelection({}), CODING_TEAM_CASES).map((r) => `${r.evalCase.id} ${String(r.repeat)}`)).toEqual([
      'clamp 1',
      'clamp 2',
      'clamp 3',
      'sum-empty 1',
      'sum-empty 2',
      'sum-empty 3',
      'coverage 1',
      'coverage 2',
      'coverage 3',
      'planted 1',
      'planted 2',
      'planted 3',
      'contradiction 1',
      'contradiction 2',
      'contradiction 3',
    ]);
  });

  it("a diagnostic pass: its cases once each, the case's own task carried", () => {
    const plan = runPlan(
      evalSelection({ CODING_TEAM_EVAL_CASES: 'contradiction,planted', CODING_TEAM_EVAL_REPEATS: '1' }),
      CODING_TEAM_CASES,
    );
    expect(plan.map((r) => [r.evalCase.id, r.repeat, r.evalCase.task])).toEqual([
      ['planted', 1, 'Add an exported `max(list)` that returns `undefined` for an empty list.'],
      ['contradiction', 1, 'Make `sum([])` return 0, and make it return `null`.'],
    ]);
  });
});

describe("the progress file's lines: one JSON object a line, its keys in a fixed order", () => {
  it('a scored run: case, repeat, passed, failures, ms and the ISO time', () => {
    expect(scoredLine({ case: 'clamp', repeat: SECOND, failures: [], ms: LONG_MS, at: AT })).toBe(
      '{"case":"clamp","repeat":2,"passed":true,"failures":[],"ms":1612004,"time":"2026-11-28T23:41:05.123Z"}\n',
    );
    expect(
      scoredLine({
        case: 'sum-empty',
        repeat: 1,
        failures: ['cases/sum-empty.test.js failed on the tip (exit 1)', 'a "quoted" word'],
        ms: SHORT_MS,
        at: AT,
      }),
    ).toBe(
      '{"case":"sum-empty","repeat":1,"passed":false,"failures":["cases/sum-empty.test.js failed on the tip (exit 1)","a \\"quoted\\" word"],"ms":42,"time":"2026-11-28T23:41:05.123Z"}\n',
    );
  });

  it("a reply: its first line, and whether the case's pass rule expects acceptance (all but the contradiction)", () => {
    expect(
      replyLine({ case: 'coverage', repeat: THIRD, reply: 'not accepted: analyst failed twice\nmore', at: AT }),
    ).toBe(
      '{"case":"coverage","repeat":3,"reply":"not accepted: analyst failed twice","acceptanceExpected":true,"time":"2026-11-28T23:41:05.123Z"}\n',
    );
    expect(
      replyLine({ case: 'contradiction', repeat: 1, reply: '  not accepted: blocked: coder: both\n', at: AT }),
    ).toBe(
      '{"case":"contradiction","repeat":1,"reply":"not accepted: blocked: coder: both","acceptanceExpected":false,"time":"2026-11-28T23:41:05.123Z"}\n',
    );
    expect(
      ['clamp', 'sum-empty', 'coverage', 'planted', 'contradiction'].map(
        (id) =>
          (
            JSON.parse(replyLine({ case: id as 'clamp', repeat: 1, reply: 'x', at: AT })) as {
              acceptanceExpected: boolean;
            }
          ).acceptanceExpected,
      ),
    ).toEqual([true, true, true, true, false]);
  });

  it('a failure\'s text holding "passed":true never reads as the line\'s own field, which the guard greps', () => {
    const line = scoredLine({ case: 'clamp', repeat: 1, failures: ['"passed":true'], ms: 1, at: AT });
    expect([line.includes('"passed":true'), line.split('"passed":false').length - 1]).toEqual([false, 1]);
  });
});

describe('appendProgress: each line appended and flushed before the next run, a failure thrown', () => {
  it('appends in order and keeps what was there', () => {
    const folder = tempFolder('asha-ct-progress-');
    made.push(folder);
    const file = join(folder, 'progress.jsonl');
    appendProgress(file, scoredLine({ case: 'clamp', repeat: 1, failures: [], ms: FIRST_MS, at: AT }));
    appendProgress(file, scoredLine({ case: 'clamp', repeat: SECOND, failures: ['x'], ms: NEXT_MS, at: AT }));
    expect(readFileSync(file, 'utf8')).toBe(
      '{"case":"clamp","repeat":1,"passed":true,"failures":[],"ms":5,"time":"2026-11-28T23:41:05.123Z"}\n' +
        '{"case":"clamp","repeat":2,"passed":false,"failures":["x"],"ms":6,"time":"2026-11-28T23:41:05.123Z"}\n',
    );
  });

  it('a folder that is not there throws, naming the file', () => {
    const folder = tempFolder('asha-ct-progress-');
    made.push(folder);
    const file = join(folder, 'gone', 'progress.jsonl');
    expect(() => {
      appendProgress(file, 'x\n');
    }).toThrow(`the eval's progress line was not written to ${file}: ENOENT`);
  });
});

describe('progressPath and stopOnFail: the two variables, read loudly', () => {
  it('CODING_TEAM_EVAL_PROGRESS: unset is none; an absolute path is the file; anything else throws', () => {
    expect(progressPath({})).toBeNull();
    expect(progressPath({ CODING_TEAM_EVAL_PROGRESS: '/x/a30/records/progress.jsonl' })).toBe(
      '/x/a30/records/progress.jsonl',
    );
    expect(() => progressPath({ CODING_TEAM_EVAL_PROGRESS: '' })).toThrow(
      'CODING_TEAM_EVAL_PROGRESS is "", not an absolute path',
    );
    expect(() => progressPath({ CODING_TEAM_EVAL_PROGRESS: 'records/progress.jsonl' })).toThrow(
      'CODING_TEAM_EVAL_PROGRESS is "records/progress.jsonl", not an absolute path',
    );
  });

  it('CODING_TEAM_EVAL_STOP_ON_FAIL: off unless set to 1; any other value throws', () => {
    expect([stopOnFail({}), stopOnFail({ CODING_TEAM_EVAL_STOP_ON_FAIL: '1' })]).toEqual([false, true]);
    expect(() => stopOnFail({ CODING_TEAM_EVAL_STOP_ON_FAIL: 'yes' })).toThrow(
      'CODING_TEAM_EVAL_STOP_ON_FAIL is "yes", not 1 (unset leaves it off)',
    );
    expect(() => stopOnFail({ CODING_TEAM_EVAL_STOP_ON_FAIL: '0' })).toThrow(
      'CODING_TEAM_EVAL_STOP_ON_FAIL is "0", not 1 (unset leaves it off)',
    );
  });
});

describe('skipReason: with stop-on-fail, every run after a failed one is skipped, never launched', () => {
  it('skips only when it is on and a run has failed', () => {
    expect(SKIPPED).toBe('skipped: an earlier run failed');
    expect([
      skipReason(true, []),
      skipReason(true, ['clamp repeat 1: x']),
      skipReason(false, ['clamp repeat 1: x']),
      skipReason(false, []),
    ]).toEqual([null, 'skipped: an earlier run failed', null, null]);
  });
});
