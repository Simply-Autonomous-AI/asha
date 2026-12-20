// An iteration's data steps (docs/plans/archive/model-training-team.md R13, R14; its build notes "The director", unit 5's
// **data**, and the answer forms' `data-curator` and `data-reviewer`), read from the ledger: where a data change
// stands — the change's line screened against the frozen sets, the parent's rows exported to the space `train`, the
// curator's rows, the reviewer's refusals and a second round when it refused any, then `import-rows`, `review-data`
// and `leak`. Pure: `dataStep` names the step, the turns do it, one a delivery. The readings this file makes where the
// notes are silent are the plan's Answered 56, the lead's call under the owner's 2026-11-26 instruction: every file a
// data member is given or writes is named by the director, in the space `train`; each answer is a `consulted` event of
// `rows` with its counts alone; and the reviewer's last refusals are `import-rows`' `refusals`, as `validate-evals`
// is given the eval-reviewer's.

import type { FormRead } from './consults.js';
import type { ConsultedEvent, LedgerEvent, PreregistrationEvent } from './ledger.js';

/** The two members who work on rows. */
export type DataMember = 'data-curator' | 'data-reviewer';

/** A round of the curator's rows: the reviewer's refusals may be rewritten once and reviewed once more. */
export type DataRound = 1 | 2;

/** What a `consulted` event of an iteration's rows is of. */
const OF_ROWS = 'rows';
/** The `of` of the screen of the change's line: clear, or matching a held-out item and its reason withheld. */
export const SCREENED_CLEAR = 'change';
export const SCREENED_WITHHELD = 'change:withheld';

/** The space `train` as a member's container mounts it (R29). */
const TRAIN_MOUNT = '/spaces/train';

/** A name of the space `train` as a member reads it. */
const inTrain = (name: string): string => `${TRAIN_MOUNT}/${name}`;
/** A name of the space `train` as a job's `path` argument gives it (R29). */
export const trainPath = (name: string): string => `space:train/${name}`;

/** The folder of the parent's rows exported for the curator (`export-rows`' `out`; a collect copies a write path only as a folder, R29). */
export const workingRows = (n: number): string => `working/iteration-${String(n)}`;
/** The curator's working copy, `rows.jsonl` in that folder (the set's own name). */
const workingRowsFile = (n: number): string => `${workingRows(n)}/rows.jsonl`;
/** The curator's file of round `round`: rows to add or replace, or the ids of rows to remove. */
export const curatorFile = (n: number, round: DataRound, removing: boolean): string =>
  `rows/iteration-${String(n)}-${String(round)}.${removing ? 'txt' : 'jsonl'}`;
/** The reviewer's refusals of round `round`, one line for each refused row. */
export const dataRefusals = (n: number, round: DataRound): string =>
  `reviews/iteration-${String(n)}-${String(round)}.txt`;

/** The change a data pre-registration names: its operation and its shape. */
export function operationOf(p: PreregistrationEvent): { readonly operation: string; readonly removing: boolean } {
  if (p.kind !== 'data') throw new Error(`iteration ${String(p.iteration)} is no data change`);
  const operation = p.target.split(':')[0] ?? '';
  return { operation, removing: operation === 'remove-rows' };
}

/** The step a data change is at; null once its `leak` job is recorded. */
export type DataStep =
  | { readonly step: 'screen' }
  | { readonly step: 'export' }
  | { readonly step: 'ask'; readonly member: DataMember; readonly round: DataRound; readonly withheld: boolean }
  | { readonly step: 'import'; readonly round: DataRound }
  | { readonly step: 'review-data' }
  | { readonly step: 'leak' };

const consultedOf = (
  events: readonly LedgerEvent[],
  n: number,
  member: DataMember,
  round: DataRound,
): ConsultedEvent | undefined =>
  events.find(
    (e): e is ConsultedEvent =>
      e.event === 'consulted' && e.iteration === n && e.of === OF_ROWS && e.member === member && e.round === round,
  );

/** The curator's count of round `round`, which the reviewer's answer must cover. */
export function curatedRows(events: readonly LedgerEvent[], n: number, round: DataRound): number {
  const c = consultedOf(events, n, 'data-curator', round);
  if (c === undefined) throw new Error(`iteration ${String(n)} has no rows of round ${String(round)}`);
  return c.items;
}

const FIRST: DataRound = 1;
const SECOND: DataRound = 2;

/** Round `round`'s first step with no event: the curator's rows, the reviewer's answer (not for a removal), else import. */
function roundStep(
  events: readonly LedgerEvent[],
  n: number,
  round: DataRound,
  removing: boolean,
  withheld: boolean,
): DataStep {
  if (consultedOf(events, n, 'data-curator', round) === undefined)
    return { step: 'ask', member: 'data-curator', round, withheld };
  if (!removing && consultedOf(events, n, 'data-reviewer', round) === undefined)
    return { step: 'ask', member: 'data-reviewer', round, withheld };
  return { step: 'import', round };
}

/**
 * Where iteration `n`'s data change stands (R4: the first step with no event): the change's line screened, the
 * parent's rows exported, the rounds of the curator and the reviewer (a removal is not reviewed: it adds no row), then
 * `import-rows` of the last round's file, `review-data` and `leak`. Null once `leak` is recorded.
 */
export function dataStep(events: readonly LedgerEvent[], n: number, p: PreregistrationEvent): DataStep | null {
  const jobs = events.filter((e) => e.event === 'job' && e.iteration === n);
  const has = (block: string): boolean => jobs.some((j) => j.event === 'job' && j.block === block);
  if (has('leak')) return null;
  if (has('review-data')) return { step: 'leak' };
  if (has('import-rows')) return { step: 'review-data' };
  const screen = jobs.find(
    (j) => j.event === 'job' && j.block === 'screen' && (j.of === SCREENED_CLEAR || j.of === SCREENED_WITHHELD),
  );
  if (screen === undefined) return { step: 'screen' };
  if (!has('export-rows')) return { step: 'export' };
  const withheld = screen.event === 'job' && screen.of === SCREENED_WITHHELD;
  const { removing } = operationOf(p);
  const first = roundStep(events, n, FIRST, removing, withheld);
  const refused = (consultedOf(events, n, 'data-reviewer', FIRST)?.refused ?? 0) > 0;
  if (first.step !== 'import' || !refused) return first;
  return roundStep(events, n, SECOND, removing, withheld);
}

/**
 * A form's count, a whole number in decimals with no leading zero: matches "40" and "0", not "04", "-1" or "1.5".
 * Tester: https://regex101.com/?regex=%5E(0%7C%5B1-9%5D%5Cd*)%24&testString=40%0A0%0A04%0A-1%0A1.5
 */
const COUNT = /^(0|[1-9]\d*)$/;

const countOf = (text: string, min: number): number | null =>
  COUNT.test(text) && Number(text) >= min ? Number(text) : null;

/** The answer's last line, trimmed; prose above it is read for nothing. */
const lastLine = (text: string): string =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .at(-1) ?? '';

/**
 * `ROWS <n> <file>` or `REMOVE <n> <file>`: "ROWS 40 /spaces/train/rows/iteration-3-1.jsonl" gives "ROWS", "40" and
 * the file; "ROWS 40" holds no match. Tester:
 * https://regex101.com/?regex=%5E(ROWS%7CREMOVE)%20(%5CS%2B)%20(%5CS%2B)%24&testString=ROWS%2040%20%2Fspaces%2Ftrain%2Frows%2Fiteration-3-1.jsonl%0AROWS%2040
 */
const CURATED = /^(ROWS|REMOVE) (\S+) (\S+)$/;
/**
 * `ACCEPT <n> REFUSE <m> <file>`: "ACCEPT 38 REFUSE 2 /spaces/train/reviews/iteration-3-1.txt" gives "38", "2" and the
 * file. Tester:
 * https://regex101.com/?regex=%5EACCEPT%20(%5CS%2B)%20REFUSE%20(%5CS%2B)%20(%5CS%2B)%24&testString=ACCEPT%2038%20REFUSE%202%20%2Fspaces%2Ftrain%2Freviews%2Fiteration-3-1.txt
 */
const REVIEWED = /^ACCEPT (\S+) REFUSE (\S+) (\S+)$/;

/** What a data member's answer gives the director: the counts a `consulted` event records. */
export interface DataAnswer {
  readonly items: number;
  readonly refused: number | null;
}

/**
 * The curator's answer to round `round` (the answer forms): `ROWS <n> <file>` for rows to add or to replace, `REMOVE
 * <n> <file>` for a removal, `n` at least 1 and the file the one the director named.
 */
export function parseCurator(text: string, n: number, round: DataRound, removing: boolean): FormRead<DataAnswer> {
  const word = removing ? 'REMOVE' : 'ROWS';
  const want = inTrain(curatorFile(n, round, removing));
  const parts = CURATED.exec(lastLine(text));
  if (parts?.[1] !== word) return { ok: false, fault: `the answer does not end ${word} <n> ${want}` };
  const [, , k = '', file] = parts;
  const items = countOf(k, 1);
  if (items === null) return { ok: false, fault: `${word} ${k} is not a whole number of rows from 1` };
  if (file !== want) return { ok: false, fault: `${word} names ${String(file)}, not ${want}` };
  return { ok: true, value: { items, refused: null } };
}

/** The reviewer's answer to round `round`'s `curated` rows: `ACCEPT <n> REFUSE <m> <file>`, covering every row. */
export function parseDataReviewer(text: string, n: number, round: DataRound, curated: number): FormRead<DataAnswer> {
  const want = inTrain(dataRefusals(n, round));
  const parts = REVIEWED.exec(lastLine(text));
  if (parts === null) return { ok: false, fault: `the answer does not end ACCEPT <n> REFUSE <m> ${want}` };
  const [, a = '', r = '', file] = parts;
  const accepted = countOf(a, 0);
  const refused = countOf(r, 0);
  if (accepted === null || refused === null)
    return { ok: false, fault: `ACCEPT ${a} REFUSE ${r} are not whole numbers` };
  if (accepted + refused !== curated)
    return {
      ok: false,
      fault: `ACCEPT ${a} REFUSE ${r} covers ${String(accepted + refused)} rows, not the curator's ${String(curated)}`,
    };
  if (file !== want) return { ok: false, fault: `ACCEPT names ${String(file)}, not the refusals file ${want}` };
  return { ok: true, value: { items: accepted, refused } };
}

/** The change's line, as the curator and the reviewer are given it: built by fixed code from closed fields (R14 (4)). */
export const changeLine = (p: PreregistrationEvent): string => `CHANGE data ${p.target}`;

/** What is asked of the curator in round `round`, below its tag line. */
export function curatorAsk(p: PreregistrationEvent, round: DataRound, withheld: boolean): readonly string[] {
  const n = p.iteration;
  const { removing } = operationOf(p);
  const file = inTrain(curatorFile(n, round, removing));
  const word = removing ? 'REMOVE' : 'ROWS';
  const what = removing ? 'the ids of the rows to remove, one a line,' : 'the rows';
  return [
    `Iteration ${String(n)} makes the change ${changeLine(p)}.`,
    ...(withheld ? [] : [`Its reason: ${p.text}`]),
    `The rows it changes: ${inTrain(workingRowsFile(n))}.`,
    ...(round === 1
      ? []
      : [
          `Rewrite the rows the reviewer refused, each listed with its reason in ${inTrain(dataRefusals(n, 1))}, in ${inTrain(curatorFile(n, 1, removing))}, and write the whole file again.`,
        ]),
    `Write ${what} to ${file} and answer ${word} <n> ${file}.`,
  ];
}

/** What is asked of the reviewer in round `round`, below its tag line. */
export function dataReviewerAsk(p: PreregistrationEvent, round: DataRound, curated: number): readonly string[] {
  const n = p.iteration;
  const refusals = inTrain(dataRefusals(n, round));
  return [
    `Review the ${String(curated)} rows of ${inTrain(curatorFile(n, round, false))} for the change ${changeLine(p)}.`,
    `Write one line for each row you refuse, its position and its reason, to ${refusals}, and answer ACCEPT <n> REFUSE <m> ${refusals}.`,
  ];
}
