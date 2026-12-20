// An iteration's data steps, read from the ledger (docs/plans/archive/model-training-team.md R13, R14; the build notes' unit 5
// **data** and the answer forms of the data-curator and the data-reviewer; Answered 56). The turns that start each
// block and consult each member are the director's; here is the pure half: the step each ledger stands at, the files
// the director names, each answer read by its form with every fault named, and what each member is asked.

import { describe, expect, it } from 'vitest';

import {
  curatedRows,
  curatorAsk,
  dataReviewerAsk,
  dataStep,
  operationOf,
  parseCurator,
  parseDataReviewer,
  trainPath,
  workingRows,
} from '../../images/model-training-director/src/datasteps.js';
import type { LedgerEvent, PreregistrationEvent } from '../../images/model-training-director/src/ledger.js';

/** The iteration of the change, its parent the one before. */
const N = 3;
const ROUND_2 = 2;
/** The curator's rows, the reviewer's accepted and refused of them, and a removal's ids. */
const ROWS = 40;
const ACCEPTED = 38;
const REFUSED = ROWS - ACCEPTED;
const REMOVED = 12;

const AT = '2026-11-27T00:00:00.000Z';

const prereg = (target: string, kind = 'data'): PreregistrationEvent => ({
  event: 'preregistration',
  at: AT,
  iteration: N,
  parent: N - 1,
  kind,
  target,
  value: null,
  actsOn: null,
  predictions: { 'loop-gate.stop.share@positions': 'up' },
  sweep: null,
  text: 'More answers after a result.',
  trained: {} as PreregistrationEvent['trained'],
});
const ADD = prereg('add-rows:answer-after-result');
const REMOVE = prereg('remove-rows:answer-at-start');

const job = (block: string, of?: string, iteration = N): LedgerEvent => ({
  event: 'job',
  at: AT,
  iteration,
  block,
  job: 'c000000000000001',
  state: 'succeeded',
  ...(of === undefined ? {} : { of }),
});
const consulted = (
  member: string,
  round: number,
  items: number,
  refused: number | null,
  iteration = N,
): LedgerEvent => ({
  event: 'consulted',
  at: AT,
  iteration,
  member,
  of: 'rows',
  round,
  items,
  refused,
});

describe('dataStep: the first step of a data change with no event (R4, R13, R14)', () => {
  const SCREENED = [job('screen', 'change'), job('export-rows', 'rows')];

  it('screens, exports, asks the curator then the reviewer, and imports round 1 when the reviewer refused nothing', () => {
    expect(dataStep([], N, ADD)).toEqual({ step: 'screen' });
    // A screen of another iteration, or of the cause, is not this change's.
    expect(dataStep([job('screen', 'change', N - 1), job('screen', 'cause')], N, ADD)).toEqual({ step: 'screen' });
    expect(dataStep([job('screen', 'change')], N, ADD)).toEqual({ step: 'export' });
    expect(dataStep(SCREENED, N, ADD)).toEqual({ step: 'ask', member: 'data-curator', round: 1, withheld: false });
    const curated = [...SCREENED, consulted('data-curator', 1, ROWS, null)];
    expect(dataStep(curated, N, ADD)).toEqual({ step: 'ask', member: 'data-reviewer', round: 1, withheld: false });
    expect(dataStep([...curated, consulted('data-reviewer', 1, ROWS, 0)], N, ADD)).toEqual({
      step: 'import',
      round: 1,
    });
  });

  it('takes a second round when the reviewer refused any, and imports round 2 whatever its second review refused', () => {
    const refused = [
      ...SCREENED,
      consulted('data-curator', 1, ROWS, null),
      consulted('data-reviewer', 1, ACCEPTED, REFUSED),
    ];
    expect(dataStep(refused, N, ADD)).toEqual({ step: 'ask', member: 'data-curator', round: ROUND_2, withheld: false });
    const rewritten = [...refused, consulted('data-curator', ROUND_2, ROWS, null)];
    expect(dataStep(rewritten, N, ADD)).toEqual({
      step: 'ask',
      member: 'data-reviewer',
      round: ROUND_2,
      withheld: false,
    });
    expect(dataStep([...rewritten, consulted('data-reviewer', ROUND_2, ROWS - 1, 1)], N, ADD)).toEqual({
      step: 'import',
      round: ROUND_2,
    });
    // Another iteration's answers are not this one's.
    expect(dataStep([...SCREENED, consulted('data-curator', 1, ROWS, null, N - 1)], N, ADD)).toEqual({
      step: 'ask',
      member: 'data-curator',
      round: 1,
      withheld: false,
    });
  });

  it('carries a withheld screen to every ask, reviews no removal, and runs review-data and leak after import-rows', () => {
    const withheld = [job('screen', 'change:withheld'), job('export-rows', 'rows')];
    expect(dataStep(withheld, N, ADD)).toEqual({ step: 'ask', member: 'data-curator', round: 1, withheld: true });
    expect(dataStep([...withheld, consulted('data-curator', 1, REMOVED, null)], N, REMOVE)).toEqual({
      step: 'import',
      round: 1,
    });
    const imported = [...SCREENED, job('import-rows', 'rows')];
    expect(dataStep(imported, N, ADD)).toEqual({ step: 'review-data' });
    expect(dataStep([...imported, job('review-data', 'rows')], N, ADD)).toEqual({ step: 'leak' });
    expect(dataStep([...imported, job('review-data', 'rows'), job('leak', 'rows')], N, ADD)).toBeNull();
  });

  it("reads the curator's count a review must cover, and names a file of the space train as a job's path", () => {
    const events = [consulted('data-curator', 1, ROWS, null), consulted('data-curator', 1, REMOVED, null, N - 1)];
    expect(curatedRows(events, N, 1)).toBe(ROWS);
    expect(() => curatedRows(events, N, ROUND_2)).toThrow('iteration 3 has no rows of round 2');
    // export-rows' out is a folder, its rows.jsonl inside: a collect copies a write path only as a folder (R29).
    expect(trainPath(workingRows(N))).toBe('space:train/working/iteration-3');
  });

  it('names the operation of the change and refuses a change that is not of data', () => {
    expect(operationOf(ADD)).toEqual({ operation: 'add-rows', removing: false });
    expect(operationOf(REMOVE)).toEqual({ operation: 'remove-rows', removing: true });
    expect(() => operationOf(prereg('learningRate', 'recipe'))).toThrow('iteration 3 is no data change');
  });
});

describe("the data members' answers, read by their forms", () => {
  it("reads the curator's ROWS or REMOVE on the file the director named, the last line alone", () => {
    expect(parseCurator('I added forty.\nROWS 40 /spaces/train/rows/iteration-3-1.jsonl\n', N, 1, false)).toEqual({
      ok: true,
      value: { items: ROWS, refused: null },
    });
    expect(parseCurator('REMOVE 12 /spaces/train/rows/iteration-3-2.txt', N, ROUND_2, true)).toEqual({
      ok: true,
      value: { items: REMOVED, refused: null },
    });
    expect(parseCurator('ROWS 40 /spaces/train/rows/iteration-3-1.jsonl\nDone.', N, 1, false)).toEqual({
      ok: false,
      fault: 'the answer does not end ROWS <n> /spaces/train/rows/iteration-3-1.jsonl',
    });
    expect(parseCurator('REMOVE 4 /spaces/train/rows/iteration-3-1.jsonl', N, 1, false)).toEqual({
      ok: false,
      fault: 'the answer does not end ROWS <n> /spaces/train/rows/iteration-3-1.jsonl',
    });
    expect(parseCurator('ROWS 0 /spaces/train/rows/iteration-3-1.jsonl', N, 1, false)).toEqual({
      ok: false,
      fault: 'ROWS 0 is not a whole number of rows from 1',
    });
    expect(parseCurator('ROWS 040 /spaces/train/rows/iteration-3-1.jsonl', N, 1, false)).toEqual({
      ok: false,
      fault: 'ROWS 040 is not a whole number of rows from 1',
    });
    expect(parseCurator('ROWS 40 /spaces/train/rows/iteration-3-2.jsonl', N, 1, false)).toEqual({
      ok: false,
      fault: 'ROWS names /spaces/train/rows/iteration-3-2.jsonl, not /spaces/train/rows/iteration-3-1.jsonl',
    });
  });

  it("reads the reviewer's ACCEPT and REFUSE, covering the curator's count, on its refusals file", () => {
    const file = '/spaces/train/reviews/iteration-3-1.txt';
    expect(parseDataReviewer(`ACCEPT 38 REFUSE 2 ${file}`, N, 1, ROWS)).toEqual({
      ok: true,
      value: { items: ACCEPTED, refused: REFUSED },
    });
    expect(parseDataReviewer(`ACCEPT 0 REFUSE 40 ${file}`, N, 1, ROWS)).toEqual({
      ok: true,
      value: { items: 0, refused: ROWS },
    });
    expect(parseDataReviewer('ACCEPT 40', N, 1, ROWS)).toEqual({
      ok: false,
      fault: `the answer does not end ACCEPT <n> REFUSE <m> ${file}`,
    });
    expect(parseDataReviewer(`ACCEPT 38 REFUSE -2 ${file}`, N, 1, ROWS)).toEqual({
      ok: false,
      fault: 'ACCEPT 38 REFUSE -2 are not whole numbers',
    });
    expect(parseDataReviewer(`ACCEPT 30 REFUSE 9 ${file}`, N, 1, ROWS)).toEqual({
      ok: false,
      fault: "ACCEPT 30 REFUSE 9 covers 39 rows, not the curator's 40",
    });
    expect(parseDataReviewer('ACCEPT 38 REFUSE 2 /spaces/train/reviews/iteration-3-2.txt', N, 1, ROWS)).toEqual({
      ok: false,
      fault: `ACCEPT names /spaces/train/reviews/iteration-3-2.txt, not the refusals file ${file}`,
    });
  });
});

describe('what each data member is asked', () => {
  it("gives the curator the change, its reason unless withheld, the parent's rows and its file; round 2 its refusals", () => {
    expect(curatorAsk(ADD, 1, false)).toEqual([
      'Iteration 3 makes the change CHANGE data add-rows:answer-after-result.',
      'Its reason: More answers after a result.',
      'The rows it changes: /spaces/train/working/iteration-3/rows.jsonl.',
      'Write the rows to /spaces/train/rows/iteration-3-1.jsonl and answer ROWS <n> /spaces/train/rows/iteration-3-1.jsonl.',
    ]);
    expect(curatorAsk(ADD, ROUND_2, true)).toEqual([
      'Iteration 3 makes the change CHANGE data add-rows:answer-after-result.',
      'The rows it changes: /spaces/train/working/iteration-3/rows.jsonl.',
      'Rewrite the rows the reviewer refused, each listed with its reason in /spaces/train/reviews/iteration-3-1.txt, in /spaces/train/rows/iteration-3-1.jsonl, and write the whole file again.',
      'Write the rows to /spaces/train/rows/iteration-3-2.jsonl and answer ROWS <n> /spaces/train/rows/iteration-3-2.jsonl.',
    ]);
    expect(curatorAsk(REMOVE, 1, false).at(-1)).toBe(
      'Write the ids of the rows to remove, one a line, to /spaces/train/rows/iteration-3-1.txt and answer REMOVE <n> /spaces/train/rows/iteration-3-1.txt.',
    );
  });

  it("gives the reviewer the round's rows, their count and its refusals file", () => {
    expect(dataReviewerAsk(ADD, ROUND_2, ROWS)).toEqual([
      'Review the 40 rows of /spaces/train/rows/iteration-3-2.jsonl for the change CHANGE data add-rows:answer-after-result.',
      'Write one line for each row you refuse, its position and its reason, to /spaces/train/reviews/iteration-3-2.txt, and answer ACCEPT <n> REFUSE <m> /spaces/train/reviews/iteration-3-2.txt.',
    ]);
  });
});
