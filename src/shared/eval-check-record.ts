// A re-qualification check's record (docs/plans/archive/model-ladder.md R14a; coding-team R30; the owner's answer (a) to
// `coding-team-requalify-after-change`, 2026-11-29): after a change to the team a rung's eval names under `recipes`
// or `inputs`, every case of the eval run once, on the rung, written to `<eval>/results/checks/<model>.json` in R14's
// shape with `repeats` 1 and bound to the three listings of the tree it ran at, whether it passed or not. The ladder's
// load reads it when a passed rung's record differs from the tree in those two listings alone (R3): a check at the
// current team that passed every case clears the rung's "changed since qualified" warning, and one that failed a case
// refuses the rung, naming this file (src/daemon/definitions/ladders.ts).

import { join } from 'node:path';

import { RESULTS_DIR, writeRecordAt, type EvalRecord, type EvalRecordProps } from './eval-record.js';

/** The folder under an eval's `results/` a check's record is written to. */
const CHECKS_DIR = 'checks';
/** A check runs each case once. */
export const CHECK_REPEATS = 1;

/** `<eval>/results/checks/<model>.json`, from the ladder's root: where a check's record is and is looked for. */
export function checkRecordPath(evalPath: string, model: string): string {
  return `${evalPath}/${RESULTS_DIR}/${CHECKS_DIR}/${model}.json`;
}

/**
 * Writes the check's record for `props.entry.id` (R14a), passing or not: every case of `eval.json` run once, the
 * entry, the serving llama.cpp, the machine and the tree's three listings as they are now, `passed` the runs that
 * passed over the cases. Refused, writing nothing, as R14's writer refuses: a dirty tree without `allowDirty`, a
 * run that does not read, the runs not each case once, a recipe or an `inputs` folder missing.
 */
export async function writeCheckRecord(
  props: EvalRecordProps,
): Promise<{ readonly file: string; readonly record: EvalRecord }> {
  const file = join(props.root, checkRecordPath(props.evalPath, props.entry.id));
  return writeRecordAt(props, file, () => CHECK_REPEATS);
}
