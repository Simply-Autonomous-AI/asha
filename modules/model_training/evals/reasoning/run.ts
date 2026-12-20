// The runner of the reasoning eval (docs/plans/archive/model-training-team.md R23), its parts that load no model: the check of
// the strategy cases' folder, granted at run time, against the committed strategy-cases.sha256; the cases' names; the
// runs, each case at each repeat once; and each rung's record, written through model-ladder's shared writer
// (src/shared/eval-record.ts, its R14) as evals/reasoning/results/<model>.json. The scorers are score.ts's.
//
// The consults, the `attempt` runCases takes, are consult.ts's: each member asked by the director's own ask over the
// `EvalPorts` a runner gives. Not here yet: those ports on a rung's model — the members run by their recipes, with the
// pack installed — which wait for the pack's module.json, fixed by probes P3, P4 and P6 (the plan's Answered 75; P4 runs
// on a probe-only manifest in its studio run folder). The strategy cases are made from the Pico V3 records, at their
// tools' commit 5b885f55, in a granted folder outside the repo; strategy-cases.sha256 lists them.

import { lstat, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { parseCatalogueEntry } from '../../../../src/daemon/definitions/index.js';
import { entryIdentity } from '../../../../src/daemon/definitions/ladders.js';
import { sha256Hex, writeEvalRecord, type EvalRecord, type EvalRun } from '../../../../src/shared/eval-record.js';
import { byCodeUnit } from '../../../../src/shared/order.js';

/** The eval's folder, from the pack's root: the ladder's `eval`. */
const EVAL_PATH = 'evals/reasoning';
/** The committed list of the strategy cases' files, one `<sha256>  <path>` line each. */
const STRATEGY_LIST = 'strategy-cases.sha256';
/** R23: "there MUST be at least three" strategy cases. */
const LEAST_STRATEGY_CASES = 3;
/** One line of the list: 64 lowercase hex, two spaces, a path. Matches "<64 hex>  after-3.json"; rejects "abc a.json". */
const LIST_LINE = /^([0-9a-f]{64}) {2}(\S.*)$/;

export const CASE_EVALUATION_WRITING = 'evaluation-writing';
export const CASE_EVALUATION_REVIEW = 'evaluation-review';
export const CASE_INTAKE = 'intake';

/** The runner's refusal to start, naming what is wrong. */
export class ReasoningEvalRefused extends Error {
  constructor(problem: string) {
    super(`${EVAL_PATH}: ${problem}`);
    this.name = 'ReasoningEvalRefused';
  }
}

/** strategy-cases.sha256 read: each path, from the granted folder, with its sha256; refused when malformed. */
async function strategyList(evalDir: string): Promise<Map<string, string>> {
  const text = await readFile(join(evalDir, STRATEGY_LIST), 'utf8');
  const listed = text
    .split('\n')
    .filter((l) => l.length > 0)
    .reduce((so, line, i) => {
      const match = LIST_LINE.exec(line);
      const [sha, path] = [match?.[1], match?.[2]];
      if (sha === undefined || path === undefined)
        throw new ReasoningEvalRefused(`${STRATEGY_LIST} line ${String(i + 1)} is not "<sha256>  <path>": ${line}`);
      if (so.has(path))
        throw new ReasoningEvalRefused(`${STRATEGY_LIST} line ${String(i + 1)} lists ${path} a second time`);
      return so.set(path, sha);
    }, new Map<string, string>());
  if (listed.size < LEAST_STRATEGY_CASES)
    throw new ReasoningEvalRefused(
      `${STRATEGY_LIST} lists ${String(listed.size)} cases; R23 needs at least ${String(LEAST_STRATEGY_CASES)}`,
    );
  return listed;
}

/** Every file under `dir`, as paths from `top` with `/` between parts; a link or other non-file refused, named. */
async function filesUnder(top: string, dir = ''): Promise<string[]> {
  const entries = await readdir(join(top, dir), { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry): Promise<string[]> => {
      const path = dir === '' ? entry.name : `${dir}/${entry.name}`;
      if (entry.isDirectory()) return filesUnder(top, path);
      if (entry.isFile()) return [path];
      throw new ReasoningEvalRefused(`the strategy cases' folder holds ${path}, which is not a file`);
    }),
  );
  return nested.flat();
}

/**
 * The strategy cases' files of the granted `folder`, sorted, once the folder holds exactly the files
 * `<evalDir>/strategy-cases.sha256` lists, each with its sha256 (R23); refused, naming the folder or the file, when
 * no folder was given, it does not exist, or it holds a file the list lacks, lacks one, or has one changed.
 */
export async function strategyCaseFiles(evalDir: string, folder: string | undefined): Promise<string[]> {
  if (folder === undefined) throw new ReasoningEvalRefused("no strategy cases' folder was given");
  const listed = await strategyList(evalDir);
  try {
    if (!(await lstat(folder)).isDirectory())
      throw new ReasoningEvalRefused(`the strategy cases' folder ${folder} is not a folder`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw new ReasoningEvalRefused(`the strategy cases' folder ${folder} does not exist`);
    throw error;
  }
  const found = (await filesUnder(folder)).sort(byCodeUnit);
  const extra = found.find((path) => !listed.has(path));
  if (extra !== undefined)
    throw new ReasoningEvalRefused(`the strategy cases' folder holds ${extra}, which ${STRATEGY_LIST} does not list`);
  const lacking = [...listed.keys()].sort(byCodeUnit).find((path) => !found.includes(path));
  if (lacking !== undefined) throw new ReasoningEvalRefused(`the strategy cases' folder lacks ${lacking}`);
  const digests = await Promise.all(found.map(async (path) => sha256Hex(await readFile(join(folder, path)))));
  const changed = found.findIndex((path, i) => listed.get(path) !== digests[i]);
  const path = found[changed];
  if (path !== undefined)
    throw new ReasoningEvalRefused(
      `${path} has sha256 ${String(digests[changed])}, not the ${String(listed.get(path))} ${STRATEGY_LIST} gives`,
    );
  return found;
}

/** The eval's cases: one for each strategy file, then one for each of the three fixture kinds. */
export function reasoningCases(strategyFiles: readonly string[]): string[] {
  return [...strategyFiles.map((f) => `strategy/${f}`), CASE_EVALUATION_WRITING, CASE_EVALUATION_REVIEW, CASE_INTAKE];
}

/**
 * Runs each case at each repeat from 1 to `repeats` once, in order, timed by `now` (ms); `attempt` says whether the
 * run passed. An attempt that throws ends the eval: a run that cannot be made is not a fail.
 */
export async function runCases(
  cases: readonly string[],
  repeats: number,
  attempt: (c: string, repeat: number) => Promise<boolean>,
  now: () => number,
): Promise<EvalRun[]> {
  const order = cases.flatMap((c) => Array.from({ length: repeats }, (_, i) => ({ c, repeat: i + 1 })));
  return order.reduce<Promise<EvalRun[]>>(async (done, { c, repeat }) => {
    const runs = await done;
    const start = now();
    const passed = await attempt(c, repeat);
    return [...runs, { case: c, repeat, passed, ms: Math.round(now() - start) }];
  }, Promise.resolve([]));
}

/** What a rung's run hands the record, beside its runs: the pack's root, the catalogue entry it ran, and the rest of R14. */
export interface RungRecordProps {
  readonly root: string;
  readonly entryFile: string;
  readonly llamaServer: string;
  readonly machine: { readonly memoryGiB: number; readonly colimaGiB: number };
  readonly tree: { readonly commit: string; readonly dirty: boolean };
  readonly allowDirty: boolean;
  readonly ranAt: Date;
  readonly runs: readonly EvalRun[];
}

/** Writes `evals/reasoning/results/<model>.json` under the pack's root through the shared writer (model-ladder R14). */
export async function writeRungRecord(
  props: RungRecordProps,
): Promise<{ readonly file: string; readonly record: EvalRecord }> {
  const entry = parseCatalogueEntry(JSON.parse(await readFile(props.entryFile, 'utf8')), props.entryFile);
  return writeEvalRecord({
    root: props.root,
    evalPath: EVAL_PATH,
    entry: await entryIdentity({ file: props.entryFile, entry }),
    llamaServer: props.llamaServer,
    machine: props.machine,
    tree: props.tree,
    allowDirty: props.allowDirty,
    ranAt: props.ranAt,
    runs: props.runs,
  });
}
