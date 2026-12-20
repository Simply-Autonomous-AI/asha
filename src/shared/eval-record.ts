// The result record of an eval that qualifies a model ladder's rung (docs/plans/archive/model-ladder.md R14): its three
// listings — the eval's own files, the recipes it ran and the inputs it names — its parser, and the one writer every
// such eval writes it through. A rung's `passed` names one of these records, and the ladder's load checks it against
// the tree as loaded (R3, src/daemon/definitions/ladders.ts).

import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';

import { byCodeUnit } from './order.js';

/** The folder under an eval's folder its records are written to, and which its own listing leaves out. */
export const RESULTS_DIR = 'results';

/** An eval folder's description, `<eval>/eval.json`: the recipes it runs, its cases and repeats, and the inputs it names. */
export interface EvalDescription {
  /** Recipe files, each a path from the ladder's root. */
  readonly recipes: readonly string[];
  readonly cases: number;
  readonly repeats: number;
  /** Folders from the ladder's root whose every file binds the pass ([] when absent). */
  readonly inputs: readonly string[];
}

/** The catalogue entry an eval ran, as its record names it. */
export interface EvalRecordEntry {
  readonly id: string;
  readonly repo: string;
  readonly revision: string;
  /** The sha256 of the catalogue entry file's bytes. */
  readonly sha256: string;
  /** `sha256-<treeDigest of the entry's files>`, as the model cache names its folder. */
  readonly treeDigest: string;
}

/** One case run of the eval. */
export interface EvalRun {
  readonly case: string;
  readonly repeat: number;
  readonly passed: boolean;
  readonly ms: number;
}

/** R14's record, `<eval>/results/<model>.json`. */
export interface EvalRecord {
  readonly entry: EvalRecordEntry;
  /** The version line of the `llama-server` that served the model. */
  readonly llamaServer: string;
  readonly machine: { readonly memoryGiB: number; readonly colimaGiB: number };
  readonly evalSha256: string;
  readonly recipesSha256: string;
  readonly inputsSha256: string;
  readonly cases: number;
  readonly repeats: number;
  readonly commit: string;
  readonly dirty: boolean;
  readonly ranAt: string;
  /** `<passes>/<cases × repeats>`. */
  readonly passed: string;
  readonly runs: readonly EvalRun[];
}

/** A record or an eval description that does not read as R14 says, naming the file and the field. */
export class EvalRecordInvalid extends Error {
  constructor(file: string, problem: string) {
    super(`${file}: ${problem}`);
    this.name = 'EvalRecordInvalid';
  }
}

/**
 * The writer's refusal (R14): a dirty tree without `--allow-dirty`, a run that does not read, runs not each case
 * repeat once, a recipe or an `inputs` folder missing; nothing written.
 */
export class EvalRecordRefused extends Error {
  constructor(problem: string) {
    super(problem);
    this.name = 'EvalRecordRefused';
  }
}

/** 64 lowercase hex, a sha256: matches "3730…ce60" (64 digits), rejects "3730" and upper-case "ABCD…". */
const SHA256_HEX = /^[0-9a-f]{64}$/;
/** 40 lowercase hex, a git or Hugging Face commit: matches "501d…3960" (40 digits), rejects "main". */
const SHA1_HEX = /^[0-9a-f]{40}$/;
/** The model cache's folder name: matches "sha256-" and 64 lowercase hex, rejects the bare 64 hex. */
const TREE_DIGEST = /^sha256-[0-9a-f]{64}$/;
/** `<passes>/<runs>`: matches "15/15" and "14/15", rejects "15" and "15 of 15". */
const PASSED = /^(\d+)\/(\d+)$/;
/** The indent a record is written with, so a committed record diffs line by line. */
const JSON_INDENT = 2;
const EVAL_KEYS = ['recipes', 'cases', 'repeats', 'inputs'] as const;
const RECORD_KEYS = [
  'entry',
  'llamaServer',
  'machine',
  'evalSha256',
  'recipesSha256',
  'inputsSha256',
  'cases',
  'repeats',
  'commit',
  'dirty',
  'ranAt',
  'passed',
  'runs',
] as const;

type Obj = Record<string, unknown>;

/** The sha256 of a buffer or a string, as 64 lowercase hex. */
export function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Every file under `dir`, recursively, as absolute paths; `skip` names the sub-folders of `dir` itself left out. */
async function filesUnder(dir: string, skip: readonly string[] = []): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry): Promise<string[]> => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return skip.includes(entry.name) ? [] : filesUnder(path);
      return entry.isFile() ? [path] : [];
    }),
  );
  return nested.flat();
}

/**
 * R14's listing: the sha256 of `<sha256>  <path>` lines, one a file, each path from `root` with `/` between its
 * parts, sorted by code unit, each line ended by a newline. No file at all is the listing of the empty text.
 */
async function listingSha256(root: string, files: readonly string[]): Promise<string> {
  const paths = files.map((f) => relative(root, f).split(sep).join('/')).sort(byCodeUnit);
  const lines = await Promise.all(
    paths.map(async (path) => `${sha256Hex(await readFile(join(root, path)))}  ${path}\n`),
  );
  return sha256Hex(lines.join(''));
}

/**
 * A folder or a file from the ladder's root that an eval names — an `inputs` folder or a recipe — refused naming it
 * when it does not exist or is not of that kind.
 */
async function named(
  root: string,
  path: string,
  kind: 'inputs folder' | 'recipe file',
  fail: (problem: string) => Error,
): Promise<string> {
  const full = join(root, path);
  let isKind: boolean;
  try {
    const found = await stat(full);
    isKind = kind === 'inputs folder' ? found.isDirectory() : found.isFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw fail(`${kind} ${path} does not exist`);
    throw error;
  }
  if (!isKind) throw fail(`${kind} ${path} is not a ${kind === 'inputs folder' ? 'folder' : 'file'}`);
  return full;
}

/** The three listings R14 binds a pass to, for the eval folder `evalPath` (from `root`) and its description. */
export async function evalListings(
  root: string,
  evalPath: string,
  description: EvalDescription,
  fail: (problem: string) => Error,
): Promise<{ readonly evalSha256: string; readonly recipesSha256: string; readonly inputsSha256: string }> {
  const evalFiles = await filesUnder(join(root, evalPath), [RESULTS_DIR]);
  const recipeFiles = await Promise.all(description.recipes.map((r) => named(root, r, 'recipe file', fail)));
  const folders = await Promise.all(description.inputs.map((folder) => named(root, folder, 'inputs folder', fail)));
  const inputFiles = (await Promise.all(folders.map((dir) => filesUnder(dir)))).flat();
  return {
    evalSha256: await listingSha256(root, evalFiles),
    recipesSha256: await listingSha256(root, recipeFiles),
    inputsSha256: await listingSha256(root, inputFiles),
  };
}

/** A positive whole number field, or the refusal naming it. */
function positive(o: Obj, key: string, fail: (problem: string) => Error, prefix = ''): number {
  const v = o[key];
  if (typeof v !== 'number' || !Number.isInteger(v) || v <= 0) throw fail(`${prefix}${key} must be a positive integer`);
  return v;
}

/** A non-empty string field, or the refusal naming it. */
function text(o: Obj, key: string, fail: (problem: string) => Error, prefix = ''): string {
  const v = o[key];
  if (typeof v !== 'string' || v.length === 0) throw fail(`${prefix}${key} must be a non-empty string`);
  return v;
}

/** A string field matching `pattern`, or the refusal naming it. */
function matching(o: Obj, key: string, pattern: RegExp, fail: (problem: string) => Error, prefix = ''): string {
  const v = text(o, key, fail, prefix);
  if (!pattern.test(v)) throw fail(`${prefix}${key} "${v}" does not match ${String(pattern)}`);
  return v;
}

/** An object with exactly `keys`, those in `optional` allowed absent, or the refusal naming the field. */
function closed(
  raw: unknown,
  keys: readonly string[],
  optional: readonly string[],
  fail: (problem: string) => Error,
  prefix = '',
): Obj {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    throw fail(`${prefix === '' ? 'top level' : prefix.replace(/\.$/, '')} must be an object`);
  const unknown = Object.keys(raw).find((key) => !keys.includes(key));
  if (unknown !== undefined) throw fail(`unknown field ${prefix}${unknown}`);
  const missing = keys.find((key) => !(key in raw) && !optional.includes(key));
  if (missing !== undefined) throw fail(`missing field ${prefix}${missing}`);
  return raw as Obj;
}

/** A list of non-empty strings, or the refusal naming the field. */
function paths(o: Obj, key: string, fail: (problem: string) => Error): string[] {
  const v = o[key];
  if (v === undefined) return [];
  if (!Array.isArray(v) || !v.every((p): p is string => typeof p === 'string' && p.length > 0))
    throw fail(`${key} must be a list of paths from the ladder's root`);
  return v;
}

/** `<eval>/eval.json` as R14 and the build notes give it: `{recipes, cases, repeats, inputs?}`. */
export function parseEvalDescription(raw: unknown, file: string): EvalDescription {
  const fail = (problem: string): Error => new EvalRecordInvalid(file, problem);
  const o = closed(raw, EVAL_KEYS, ['inputs'], fail);
  if (o['recipes'] === undefined) throw fail('missing field recipes');
  return {
    recipes: paths(o, 'recipes', fail),
    cases: positive(o, 'cases', fail),
    repeats: positive(o, 'repeats', fail),
    inputs: paths(o, 'inputs', fail),
  };
}

/** One `runs` item. */
function evalRun(raw: unknown, i: number, fail: (problem: string) => Error): EvalRun {
  const prefix = `runs[${String(i)}].`;
  const o = closed(raw, ['case', 'repeat', 'passed', 'ms'], [], fail, prefix);
  if (typeof o['passed'] !== 'boolean') throw fail(`${prefix}passed must be true or false`);
  const ms = o['ms'];
  if (typeof ms !== 'number' || !Number.isInteger(ms) || ms < 0) throw fail(`${prefix}ms must be a whole number`);
  return { case: text(o, 'case', fail, prefix), repeat: positive(o, 'repeat', fail, prefix), passed: o['passed'], ms };
}

/**
 * The first way `runs` is not each of `cases` cases run at each repeat from 1 to `repeats` exactly once (R14: one run a
 * case run), or undefined: so a failed case and its passing retry, both recorded, never read as a full pass.
 */
function runsProblem(runs: readonly EvalRun[], cases: number, repeats: number): string | undefined {
  const seen = new Set<string>();
  for (const [i, run] of runs.entries()) {
    if (run.repeat > repeats)
      return `runs[${String(i)}].repeat ${String(run.repeat)} is more than repeats ${String(repeats)}`;
    const key = JSON.stringify([run.case, run.repeat]);
    if (seen.has(key)) return `runs[${String(i)}] is case "${run.case}" repeat ${String(run.repeat)} a second time`;
    seen.add(key);
  }
  const named = new Set(runs.map((r) => r.case)).size;
  if (named !== cases) return `runs name ${String(named)} cases, not ${String(cases)}`;
  if (runs.length !== cases * repeats)
    return `runs hold ${String(runs.length)} runs, not ${String(cases)} cases × ${String(repeats)} repeats`;
  return undefined;
}

/** `<passes>/<cases × repeats>` over `runs`. */
function passedOf(runs: readonly EvalRun[], cases: number, repeats: number): string {
  return `${String(runs.filter((r) => r.passed).length)}/${String(cases * repeats)}`;
}

/**
 * A record file's contents as R14's record, every field checked, its runs each case repeat once and its `passed` their
 * count; throws {@link EvalRecordInvalid} naming the field.
 */
export function parseEvalRecord(raw: unknown, file: string): EvalRecord {
  const fail = (problem: string): Error => new EvalRecordInvalid(file, problem);
  const o = closed(raw, RECORD_KEYS, [], fail);
  const e = closed(o['entry'], ['id', 'repo', 'revision', 'sha256', 'treeDigest'], [], fail, 'entry.');
  const m = closed(o['machine'], ['memoryGiB', 'colimaGiB'], [], fail, 'machine.');
  const notGiB = ['memoryGiB', 'colimaGiB'].find((key) => {
    const v = m[key];
    return typeof v !== 'number' || Number.isNaN(v) || v < 0;
  });
  if (notGiB !== undefined) throw fail(`machine.${notGiB} must be a number of GiB`);
  if (typeof o['dirty'] !== 'boolean') throw fail('dirty must be true or false');
  if (!Array.isArray(o['runs'])) throw fail('runs must be a list');
  const passed = matching(o, 'passed', PASSED, fail);
  const cases = positive(o, 'cases', fail);
  const repeats = positive(o, 'repeats', fail);
  const runs = o['runs'].map((r, i) => evalRun(r, i, fail));
  const problem = runsProblem(runs, cases, repeats);
  if (problem !== undefined) throw fail(problem);
  const counted = passedOf(runs, cases, repeats);
  if (passed !== counted) throw fail(`passed "${passed}" is not its runs' ${counted}`);
  return {
    entry: {
      id: text(e, 'id', fail, 'entry.'),
      repo: text(e, 'repo', fail, 'entry.'),
      revision: matching(e, 'revision', SHA1_HEX, fail, 'entry.'),
      sha256: matching(e, 'sha256', SHA256_HEX, fail, 'entry.'),
      treeDigest: matching(e, 'treeDigest', TREE_DIGEST, fail, 'entry.'),
    },
    llamaServer: text(o, 'llamaServer', fail),
    machine: { memoryGiB: m['memoryGiB'] as number, colimaGiB: m['colimaGiB'] as number },
    evalSha256: matching(o, 'evalSha256', SHA256_HEX, fail),
    recipesSha256: matching(o, 'recipesSha256', SHA256_HEX, fail),
    inputsSha256: matching(o, 'inputsSha256', SHA256_HEX, fail),
    cases,
    repeats,
    commit: matching(o, 'commit', SHA1_HEX, fail),
    dirty: o['dirty'],
    ranAt: text(o, 'ranAt', fail),
    passed,
    runs,
  };
}

/** What an eval hands the writer (R14). */
export interface EvalRecordProps {
  /** The ladder's root: the tree, or the pack's folder. */
  readonly root: string;
  /** The ladder's `eval`, a path from the root beginning `evals/`. */
  readonly evalPath: string;
  readonly entry: EvalRecordEntry;
  readonly llamaServer: string;
  readonly machine: { readonly memoryGiB: number; readonly colimaGiB: number };
  /** The tree's commit and whether it is dirty, as `git` reads them. */
  readonly tree: { readonly commit: string; readonly dirty: boolean };
  /** `--allow-dirty`: a dirty tree's record is written, with `dirty: true`, which a ladder's load refuses (R3). */
  readonly allowDirty: boolean;
  readonly ranAt: Date;
  readonly runs: readonly EvalRun[];
}

/**
 * Writes `<eval>/results/<model>.json` (R14) and returns its path and record: the entry, the serving llama.cpp, the
 * machine, the three listings over the tree as it is now, the cases and repeats from `eval.json`, and `passed` as
 * the runs that passed over `cases × repeats`. Refused, writing nothing, when the tree is dirty without `allowDirty`,
 * a run's fields do not read as the parser reads them, the runs are not each case repeat exactly once, a recipe
 * `eval.json` names does not exist or is not a file, or a folder `inputs` names does not exist or is not a folder.
 * The record is written to a run-unique path beside it and renamed into place.
 */
export async function writeEvalRecord(
  props: EvalRecordProps,
): Promise<{ readonly file: string; readonly record: EvalRecord }> {
  const file = join(props.root, props.evalPath, RESULTS_DIR, `${props.entry.id}.json`);
  return writeRecordAt(props, file, (description) => description.repeats);
}

/**
 * The writer of {@link writeEvalRecord} and of a re-qualification check's record (src/shared/eval-check-record.ts):
 * the record of `props` at `file`, its repeats `repeatsOf(eval.json)`, each run checked as the parser checks it,
 * refused writing nothing as {@link writeEvalRecord} says, and renamed into place from a run-unique path.
 */
export async function writeRecordAt(
  props: EvalRecordProps,
  file: string,
  repeatsOf: (description: EvalDescription) => number,
): Promise<{ readonly file: string; readonly record: EvalRecord }> {
  if (props.tree.dirty && !props.allowDirty)
    throw new EvalRecordRefused(
      `the tree is dirty: ${relative(props.root, file).split(sep).join('/')} is written only from a clean tree, or with --allow-dirty`,
    );
  const descriptionFile = join(props.root, props.evalPath, 'eval.json');
  const description = parseEvalDescription(JSON.parse(await readFile(descriptionFile, 'utf8')), descriptionFile);
  const repeats = repeatsOf(description);
  // Each run as the parser reads it, so the writer never writes a record `parseEvalRecord` refuses.
  for (const [i, run] of props.runs.entries()) evalRun(run, i, (p) => new EvalRecordRefused(p));
  const problem = runsProblem(props.runs, description.cases, repeats);
  if (problem !== undefined) throw new EvalRecordRefused(problem);
  const listings = await evalListings(props.root, props.evalPath, description, (p) => new EvalRecordRefused(p));
  const record: EvalRecord = {
    entry: props.entry,
    llamaServer: props.llamaServer,
    machine: props.machine,
    ...listings,
    cases: description.cases,
    repeats,
    commit: props.tree.commit,
    dirty: props.tree.dirty,
    ranAt: props.ranAt.toISOString(),
    passed: passedOf(props.runs, description.cases, repeats),
    runs: props.runs,
  };
  await mkdir(dirname(file), { recursive: true });
  // Written to a run-unique path beside it and renamed into place (PRINCIPLES §13): an interrupted write leaves no
  // half record at `file`; the results folder is outside every listing, so the passing file changes none.
  const unique = `${file}.${randomUUID()}.partial`;
  try {
    await writeFile(unique, `${JSON.stringify(record, null, JSON_INDENT)}\n`);
    await rename(unique, file);
  } catch (error) {
    await rm(unique, { force: true });
    throw error;
  }
  return { file, record };
}
