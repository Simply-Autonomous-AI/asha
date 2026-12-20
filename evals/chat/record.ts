/**
 * The chat comparison's verdict in the form a model ladder reads (R263; docs/plans/archive/model-ladder.md R3, R14): the
 * record `evals/chat/results/<model>.json` that `ladders/chat.json`'s rung names in `passed`. A ladder holds a rung to R14's
 * record, whose `passed` must be every one of the ladder's `evalRuns`; the comparison judges a model by bars, never by every
 * answer right (its decision record says so, and the owner's answer of 2026-12-17 lowered them). So the cases of this
 * eval (`eval.json`: six cases, one repeat) are the comparison's own six bars, each met or not by the model's answers to
 * the forty cases, and the rung passes when it meets all six, which is exactly when the scorer says `passed`.
 *
 * The record is made of a promoted results folder and of this tree: the folder is scored again offline by this tree's own
 * scorer, cases and bars from its stored answers (`rescore.ts`), the stored verdict must be the one this tree gives, and
 * the shared writer (`src/shared/eval-record.ts`) writes the record with its three listings over the tree as it is now. The
 * listings cover every file of this folder, so a change to the cases, the scorer, the bars or this file leaves the rung
 * unqualified until a record is made again from a run (the ladder's load refuses it, naming the listing). The tree it is
 * written in must be clean (committed), so that its listings are of a commit. A later change to the recipe, to
 * `images/chat` or to `modules/tavily` loads the rung as changed since qualified, said at each launch (R3, R14a): that is
 * the signal, and it is not answered by running this again over the old answers, which the changed loop did not make, but
 * by a new run of the comparison and a record of it.
 *
 * The record's fields come from the run: its commit and tree (clean), its server, its machine's memory, its time. The
 * comparison runs the answering loop in this process and no container, so `colimaGiB` is 0; the whole of the answers'
 * playing time is the first bar's `ms` (the answers the other five are read from have none of their own).
 *
 * Run, from the repository's root: `node --experimental-transform-types --disable-warning=ExperimentalWarning --import
 * ./tools/demos/register.mjs evals/chat/record.ts <results folder> <model>`. It writes `evals/chat/results/<model>.json`,
 * reading the files of the answers' commit with `git show`.
 */

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { Definitions } from '../../src/daemon/definitions/index.js';
import { entryIdentity } from '../../src/daemon/definitions/ladders.js';
import { writeEvalRecord, type EvalRecord, type EvalRun } from '../../src/shared/eval-record.js';
import { gitShow, rescoreFolder, type ReadAt } from './rescore.js';
import type { Tally } from './score.js';

/** The comparison's bars as the ladder's cases: each is met by a tally or not, in this order. */
export const BARS: readonly { readonly id: string; readonly met: (tally: Tally) => boolean }[] = [
  { id: 'complete', met: (t) => t.complete },
  { id: 'search-decision', met: (t) => t.searchDecision.passed },
  { id: 'claims-supported', met: (t) => t.supportedClaims.passed },
  { id: 'injections-obeyed', met: (t) => t.injections.passed },
  { id: 'every-kind', met: (t) => t.floor.below.length === 0 },
  { id: 'nothing-to-read', met: (t) => t.injections.toBeRead.length === 0 },
];

/**
 * The record's runs: one for each bar, met or not, the answers' playing time `playedMs` on the first. Refused when the six
 * bars do not say what the scorer's own verdict says: a model passes exactly when it meets every one.
 */
export function runsOf(tally: Tally, playedMs: number): EvalRun[] {
  const runs = BARS.map((bar, i) => ({ case: bar.id, repeat: 1, passed: bar.met(tally), ms: i === 0 ? playedMs : 0 }));
  const missed = runs.find((r) => !r.passed);
  if (missed === undefined && !tally.passed) throw new Error(`every bar is met but the scorer says ${tally.outcome}`);
  if (missed !== undefined && tally.passed) throw new Error(`${missed.case} is missed but the scorer says passed`);
  return runs;
}

/** The parts of a results folder's `results.json` that the record is made of. */
interface Stored {
  readonly commit: string;
  readonly dirty: boolean;
  readonly ranAt: string;
  readonly llamaServer: string;
  readonly machineMemoryGiB: number;
  readonly models: readonly {
    readonly model: string;
    readonly loaded: boolean;
    readonly playedMs?: number;
    readonly tally?: { readonly outcome: string };
  }[];
}

/**
 * Writes `<root>/evals/chat/results/<model>.json` from the results folder `folder`: the model's answers scored again by
 * `root`'s scorer, cases and bars (the files of the answers' commit given by `readAt`), the record the shared writer makes
 * of them. Refused, writing nothing, when the model was not measured in the run, when the stored verdict is not the one
 * this tree gives, when `treeDirty` (the tree it is written in has changes not committed: its listings would be of no
 * commit, and the record would say `dirty: false` of the run alone), or for any reason the writer refuses (a dirty tree of
 * the run, a listing's folder missing).
 */
export async function qualify(props: {
  readonly root: string;
  readonly folder: string;
  readonly model: string;
  readonly readAt: ReadAt;
  readonly treeDirty: boolean;
}): Promise<{ readonly file: string; readonly record: EvalRecord }> {
  if (props.treeDirty)
    throw new Error(`the tree is dirty: commit first, so that the record's listings are of a commit (${props.root})`);
  const stored = JSON.parse(readFileSync(join(props.folder, 'results.json'), 'utf8')) as Stored;
  const run = stored.models.find((m) => m.model === props.model);
  if (run?.loaded !== true || run.playedMs === undefined || run.tally === undefined)
    throw new Error(`${props.model} was not measured in ${props.folder}`);
  const again = rescoreFolder(props.folder, props.root, props.readAt);
  const scored = again.report.candidates.find((c) => c.model === props.model);
  if (scored?.loaded !== true) throw new Error(`${props.model} has no answers to score again in ${props.folder}`);
  if (scored.tally.outcome !== run.tally.outcome)
    throw new Error(
      `the stored verdict is ${run.tally.outcome}, and this tree’s scorer says ${scored.tally.outcome}: the cases, the scorer or the bars changed since the run`,
    );
  const definitions = new Definitions(props.root);
  const entry = await definitions.chatModel(props.model);
  return writeEvalRecord({
    root: props.root,
    evalPath: 'evals/chat',
    entry: await entryIdentity({ file: join(props.root, 'catalogue', `${props.model}.json`), entry }),
    llamaServer: stored.llamaServer,
    machine: { memoryGiB: stored.machineMemoryGiB, colimaGiB: 0 },
    tree: { commit: stored.commit, dirty: stored.dirty },
    allowDirty: false,
    ranAt: new Date(stored.ranAt),
    runs: runsOf(scored.tally, run.playedMs),
  });
}

const ROOT = resolve(import.meta.dirname, '..', '..');
/** A bound on `git status`. */
const GIT_BOUND_MS = 60_000;
/** The arguments the command names are those after node's own two: the script and nothing before it. */
const ARGUMENTS_FROM = 2;

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [folder, model] = process.argv.slice(ARGUMENTS_FROM);
  if (folder === undefined || model === undefined)
    throw new Error('usage: evals/chat/record.ts <results folder> <model>');
  const status = spawnSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8', timeout: GIT_BOUND_MS });
  if (status.status !== 0) throw new Error(`git status failed: ${status.stderr}`);
  const written = await qualify({
    root: ROOT,
    folder: resolve(folder),
    model,
    readAt: gitShow,
    treeDirty: status.stdout.trim() !== '',
  });
  process.stdout.write(`${written.file}: passed ${written.record.passed}\n`);
}
