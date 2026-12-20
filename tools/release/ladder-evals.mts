// The eval files a release ships with its model ladders (docs/plans/chat.md R269; docs/plans/archive/model-ladder.md R1,
// R3, R14, R14a). A ladder with a rung that has passed is checked at every load against the tree as loaded: its record
// `<eval>/results/<model>.json` by sha256, the listing of every file of its `eval` folder but `results/`, the recipes and
// inputs `eval.json` names, and, for a rung changed since qualified, its check record `<eval>/results/checks/<model>.json`.
// An installation is a release's tree, so the release ships exactly those files of each shipped ladder and nothing else of
// evals/: the same check holds where asha is installed as in this repository, with no second rule for an installation.
// The rest of an eval's results (a comparison's answers, a run's units) and every other eval stay out. evals/README.md, the
// folder's note, always ships, so the folder the formula installs is in every release, as ladders/README.md is.

import { byCodeUnit } from '../../src/shared/order.js';

/** The folder's note, shipped by every release, so that `evals/` is never missing from one. */
export const EVALS_NOTE = 'evals/README.md';

/** What `git ls-files` is asked, so that `ladderEvalFiles` is given every file it may choose from. */
export const LADDER_EVAL_PATHSPECS: readonly string[] = [':(glob)ladders/*.json', 'evals'];

/**
 * A tree ladder, `ladders/<id>.json` at the top of `ladders/` (only `<id>.json` there is a ladder): matches
 * "ladders/chat.json", rejects "ladders/README.md" and "ladders/x/chat.json".
 * https://regex101.com/?regex=%5Eladders%5C%2F%5B%5E%2F%5D%2B%5C.json%24&testString=ladders%2Fchat.json%0Aladders%2FREADME.md%0Aladders%2Fx%2Fchat.json
 */
const TREE_LADDER = /^ladders\/[^/]+\.json$/;

/** A ladder file that cannot be read as one: the release refuses rather than ship a ladder whose records it cannot find. */
export class LadderEvalsInvalid extends Error {
  override readonly name = 'LadderEvalsInvalid';
}

/** What of a ladder names the files a load reads: its `eval` folder, and each rung's model and passed record. */
interface LadderNames {
  readonly eval: string;
  readonly rungs: readonly { readonly model: string; readonly passed: string | undefined }[];
}

/** The fields of one ladder file a release needs, or LadderEvalsInvalid naming the file and what is wrong. */
function namesOf(file: string, text: string): LadderNames {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new LadderEvalsInvalid(`${file} is not JSON: ${(error as Error).message}`);
  }
  const o = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const evalPath = o['eval'];
  const rungs = o['rungs'];
  if (typeof evalPath !== 'string' || !evalPath.startsWith('evals/') || evalPath.includes('..'))
    throw new LadderEvalsInvalid(`${file}: eval is not a folder under evals/`);
  if (!Array.isArray(rungs)) throw new LadderEvalsInvalid(`${file}: rungs is not a list`);
  return {
    eval: evalPath.endsWith('/') ? evalPath.slice(0, -1) : evalPath,
    rungs: rungs.map((rung: unknown, i) => {
      const r = (typeof rung === 'object' && rung !== null ? rung : {}) as Record<string, unknown>;
      const passed = r['passed'];
      const passedFile =
        typeof passed === 'object' && passed !== null ? (passed as Record<string, unknown>)['file'] : undefined;
      if (typeof r['model'] !== 'string') throw new LadderEvalsInvalid(`${file}: rungs[${String(i)}] names no model`);
      if (passed !== null && typeof passedFile !== 'string')
        throw new LadderEvalsInvalid(`${file}: rungs[${String(i)}].passed is neither null nor {file, sha256}`);
      return { model: r['model'], passed: typeof passedFile === 'string' ? passedFile : undefined };
    }),
  };
}

/**
 * The eval files a release ships, sorted: from `tracked` (what `git ls-files -- LADDER_EVAL_PATHSPECS` lists, less what a
 * release leaves out), for each tree ladder with a rung that has passed, every file of its `eval` folder but `results/`,
 * each passed rung's record and its check record when one is tracked; and evals/README.md. `read` gives a ladder file's
 * text. A passed record that is not tracked refuses: an installation could not load the ladder.
 */
export function ladderEvalFiles(tracked: readonly string[], read: (path: string) => string): string[] {
  const has = new Set(tracked);
  const files = tracked
    .filter((path) => TREE_LADDER.test(path))
    .flatMap((ladder) => filesOfLadder(ladder, namesOf(ladder, read(ladder)), tracked, has));
  return [...new Set([...(has.has(EVALS_NOTE) ? [EVALS_NOTE] : []), ...files])].sort(byCodeUnit);
}

/** What one ladder's load reads of evals/, when a rung has passed; nothing for a ladder of candidates alone. */
function filesOfLadder(
  ladder: string,
  names: LadderNames,
  tracked: readonly string[],
  has: ReadonlySet<string>,
): string[] {
  const passed = names.rungs.flatMap((rung) => (rung.passed === undefined ? [] : [{ ...rung, record: rung.passed }]));
  if (passed.length === 0) return [];
  const folder = `${names.eval}/`;
  const evalFiles = tracked.filter((path) => path.startsWith(folder) && !path.startsWith(`${folder}results/`));
  const records = passed.flatMap((rung) => {
    if (!has.has(rung.record))
      throw new LadderEvalsInvalid(`${ladder}: the record ${rung.record} of the rung ${rung.model} is not committed`);
    const check = `${folder}results/checks/${rung.model}.json`;
    return has.has(check) ? [rung.record, check] : [rung.record];
  });
  return [...evalFiles, ...records];
}
