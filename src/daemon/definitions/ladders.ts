// A model ladder (docs/plans/archive/model-ladder.md R1, R3): `ladders/<id>.json`, in the tree beside `catalogue/` or in a
// pack, an ordered list of catalogue chat models best first, each a candidate or bound to the committed result of
// its team's eval. The file's shape is checked here, then each rung's catalogue entry and each passed rung's record
// against the tree as loaded; anything else refuses the ladder, naming the file, the field or the rung, and the
// difference. A ladder is read from its root — the tree, or the pack's folder — and so is its eval.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  EvalRecordInvalid,
  RESULTS_DIR,
  evalListings,
  parseEvalDescription,
  parseEvalRecord,
  sha256Hex,
  type EvalDescription,
  type EvalRecord,
  type EvalRecordEntry,
} from '../../shared/eval-record.js';
import { CHECK_REPEATS, checkRecordPath } from '../../shared/eval-check-record.js';
import { treeDigest } from '../model-store/index.js';
import { llamaVersion } from '../modules/model-ladder.js';
import { DefinitionError, PROVIDER_MODEL_REF, type CatalogueEntry } from './index.js';

/** The fewest and the most rungs a ladder holds (R1). */
const RUNGS_MIN = 1;
const RUNGS_MAX = 8;
/** The case runs a passing record may show, at least and at most (R1). */
const EVAL_RUNS_MIN = 1;
const EVAL_RUNS_MAX = 1_000;
/** The least window a ladder may state, and the most (R1). */
const CONTEXT_MIN = 8_192;
const CONTEXT_MAX = 1_048_576;

/** A ladder's, a catalogue id's, and a ladder id's shape: matches "coding" and "qwen3.8-27b-q8_0", rejects "Coding". */
const ID = /^[a-z0-9][a-z0-9._-]*$/;
/** 64 lowercase hex, a sha256: matches "3730…ce60" (64 digits), rejects "3730". */
const SHA256_HEX = /^[0-9a-f]{64}$/;

const LADDER_KEYS = ['id', 'description', 'eval', 'evalRuns', 'minContextSize', 'rungs'] as const;

/** A rung's `passed`, when it is no candidate: the record's path from the ladder's root and its sha256 (R3). */
interface RungPass {
  readonly file: string;
  readonly sha256: string;
}

/** One rung as the file gives it. */
interface RungSpec {
  readonly model: string;
  readonly passed: RungPass | null;
}

/** One rung of a loaded ladder: its model, its entry's peak, and — passed — the llama.cpp line its eval ran on. */
interface ModelLadderRung {
  readonly model: string;
  /** The entry's `serve.residentPeakGiB`, at its `serve.contextSize`. */
  readonly peakGiB: number;
  /** Null: a candidate (R3). */
  readonly passed: RungPass | null;
  /** The record's `llamaServer`, for R7's comparison; null for a candidate. */
  readonly llamaServer: string | null;
  /** The entry's output figure, `serve.output.tokens` (R28); absent when its entry gives none. */
  readonly outputTokens?: number;
  /** The entry's engine build (model-builds), whose `llama-server` serves it and R7 reads; absent for the stock one. */
  readonly engine?: string;
  /**
   * Present when the rung's record differs from the tree only in the team its eval names (`recipesSha256`,
   * `inputsSha256`) and no check at the current team has passed every case (R3, R14a): why, which the launch says
   * and logs as "changed since qualified". Absent for a candidate and for a rung as qualified or checked.
   */
  readonly changedSinceQualified?: string;
}

/** A ladder file, its rungs' entries and records checked (R1, R3). */
export interface ModelLadder {
  readonly id: string;
  readonly description: string;
  /** A path from the ladder's root, beginning `evals/`. */
  readonly eval: string;
  readonly evalRuns: number;
  readonly minContextSize: number;
  /** Best first. */
  readonly rungs: readonly ModelLadderRung[];
  /** The ladder's file, absolute. */
  readonly file: string;
  /** The folder its paths resolve from: the tree, or the pack's. */
  readonly root: string;
}

/** A catalogue entry found from a ladder's root, with its file (for R3's sha256 of its bytes). */
export interface FoundEntry {
  readonly file: string;
  readonly entry: CatalogueEntry;
}

type Obj = Record<string, unknown>;

/** A whole number in `min..max`, or the refusal naming the field. */
function wholeIn(o: Obj, file: string, key: string, min: number, max: number): number {
  const v = o[key];
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max)
    throw new DefinitionError(file, `${key} must be an integer from ${String(min)} to ${String(max)}`);
  return v;
}

/** A non-empty string, or the refusal naming the field. */
function text(o: Obj, file: string, key: string, prefix = ''): string {
  const v = o[key];
  if (typeof v !== 'string' || v.length === 0)
    throw new DefinitionError(file, `${prefix}${key} must be a non-empty string`);
  return v;
}

/** An object with exactly `keys`, or the refusal naming the unknown or missing field. */
function closed(raw: unknown, file: string, keys: readonly string[], prefix = ''): Obj {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    throw new DefinitionError(file, `${prefix || 'top level'} must be an object`);
  const unknown = Object.keys(raw).find((key) => !keys.includes(key));
  if (unknown !== undefined) throw new DefinitionError(file, `unknown field ${prefix}${unknown}`);
  const missing = keys.find((key) => !(key in raw));
  if (missing !== undefined) throw new DefinitionError(file, `missing field ${prefix}${missing}`);
  return raw as Obj;
}

/** A rung's `passed`: null, or `{file, sha256}`, `file` under the eval folder's `results/` (R3). */
function rungPass(raw: unknown, file: string, prefix: string, evalPath: string): RungPass | null {
  if (raw === null) return null;
  const o = closed(raw, file, ['file', 'sha256'], `${prefix}passed.`);
  const path = text(o, file, 'file', `${prefix}passed.`);
  const results = `${evalPath}/${RESULTS_DIR}/`;
  if (!path.startsWith(results) || path.includes('..'))
    throw new DefinitionError(file, `${prefix}passed.file "${path}" is not under ${results}`);
  const sha256 = text(o, file, 'sha256', `${prefix}passed.`);
  if (!SHA256_HEX.test(sha256))
    throw new DefinitionError(file, `${prefix}passed.sha256 "${sha256}" does not match ${String(SHA256_HEX)}`);
  return { file: path, sha256 };
}

/** One rung's shape (R1): `{model, passed}`, its model a catalogue id and never a provider's `<module>/<name>`. */
function rungSpec(raw: unknown, file: string, i: number, evalPath: string): RungSpec {
  const prefix = `rungs[${String(i)}].`;
  const o = closed(raw, file, ['model', 'passed'], prefix);
  const model = text(o, file, 'model', prefix);
  if (PROVIDER_MODEL_REF.test(model))
    throw new DefinitionError(
      file,
      `${prefix}model "${model}" is a provider's model; a rung is a catalogue chat entry`,
    );
  if (!ID.test(model)) throw new DefinitionError(file, `${prefix}model "${model}" does not match ${String(ID)}`);
  return { model, passed: rungPass(o['passed'], file, prefix, evalPath) };
}

/** A ladder file's shape (R1), before its entries and records are read: refused naming the field. */
function parseLadderFile(
  raw: unknown,
  file: string,
  name: string,
): Omit<ModelLadder, 'rungs' | 'file' | 'root'> & { readonly rungs: readonly RungSpec[] } {
  const o = closed(raw, file, LADDER_KEYS);
  const id = text(o, file, 'id');
  if (id !== name) throw new DefinitionError(file, `id "${id}" does not match its file name "${name}"`);
  const evalPath = text(o, file, 'eval');
  if (!evalPath.startsWith('evals/') || evalPath.includes('..'))
    throw new DefinitionError(file, `eval "${evalPath}" must be a path beginning evals/`);
  const evalRuns = wholeIn(o, file, 'evalRuns', EVAL_RUNS_MIN, EVAL_RUNS_MAX);
  const minContextSize = wholeIn(o, file, 'minContextSize', CONTEXT_MIN, CONTEXT_MAX);
  const rawRungs = o['rungs'];
  if (!Array.isArray(rawRungs) || rawRungs.length < RUNGS_MIN || rawRungs.length > RUNGS_MAX)
    throw new DefinitionError(file, `rungs must be ${String(RUNGS_MIN)} to ${String(RUNGS_MAX)} rungs`);
  const rungs = rawRungs.map((r, i) => rungSpec(r, file, i, evalPath));
  const twice = rungs.findIndex((r, i) => rungs.findIndex((s) => s.model === r.model) !== i);
  if (twice !== -1)
    throw new DefinitionError(file, `rungs[${String(twice)}].model "${rungs[twice]?.model ?? ''}" is named twice`);
  return { id, description: text(o, file, 'description'), eval: evalPath, evalRuns, minContextSize, rungs };
}

/** A rung's entry checked (R1): a chat entry (whose peak the definitions require, resource-scheduler R6), at a window of at least `minContextSize`. */
function rungPeak(
  found: FoundEntry | undefined,
  file: string,
  i: number,
  model: string,
  minContextSize: number,
): number {
  const prefix = `rungs[${String(i)}].model "${model}"`;
  if (found === undefined) throw new DefinitionError(file, `${prefix} is no catalogue entry`);
  const { entry } = found;
  if (entry.kind !== 'chat')
    throw new DefinitionError(
      file,
      `${prefix} is ${/^[aeiou]/.test(entry.kind) ? 'an' : 'a'} ${entry.kind} entry, not a chat entry`,
    );
  if (entry.serve.contextSize < minContextSize)
    throw new DefinitionError(
      file,
      `${prefix} serves a window of ${String(entry.serve.contextSize)} tokens, below minContextSize ${String(minContextSize)}`,
    );
  return entry.serve.residentPeakGiB;
}

/** A file's bytes, or undefined when it does not exist. */
async function bytesOf(path: string): Promise<Buffer | undefined> {
  try {
    return await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** The eval's `eval.json`, read once a rung has passed; refused when it is missing or its runs differ from `evalRuns`. */
async function evalDescription(
  root: string,
  evalPath: string,
  file: string,
  evalRuns: number,
): Promise<EvalDescription> {
  const path = join(root, evalPath, 'eval.json');
  const bytes = await bytesOf(path);
  if (bytes === undefined)
    throw new DefinitionError(file, `a rung has passed and ${evalPath}/eval.json does not exist`);
  let description: EvalDescription;
  try {
    description = parseEvalDescription(JSON.parse(bytes.toString('utf8')), path);
  } catch (error) {
    throw new DefinitionError(file, `${evalPath}/eval.json: ${(error as Error).message}`);
  }
  if (description.cases * description.repeats !== evalRuns)
    throw new DefinitionError(
      file,
      `evalRuns ${String(evalRuns)} is not ${evalPath}/eval.json's ${String(description.cases)} cases × ${String(description.repeats)} repeats`,
    );
  return description;
}

/** What the record must equal, from the tree as loaded (R3). */
interface Expected {
  readonly evalRuns: number;
  /** `eval.json`'s cases: a check's runs (R14a). */
  readonly cases: number;
  readonly listings: { readonly evalSha256: string; readonly recipesSha256: string; readonly inputsSha256: string };
}

/** The first difference of a passed rung's record from what R3 requires, or undefined when it has none. */
async function recordDifference(
  record: EvalRecord,
  model: string,
  found: FoundEntry,
  expected: Expected,
): Promise<string | undefined> {
  const entryBytes = await readFile(found.file);
  const runs = `${String(expected.evalRuns)}/${String(expected.evalRuns)}`;
  const checks: readonly (readonly [boolean, () => string])[] = [
    [record.entry.id !== model, () => `its entry.id is "${record.entry.id}", not "${model}"`],
    [
      record.entry.sha256 !== sha256Hex(entryBytes),
      () => `its entry.sha256 is not the sha256 of ${found.entry.id}'s catalogue file as it is now`,
    ],
    [
      record.entry.treeDigest !== `sha256-${treeDigest(found.entry.files)}`,
      () => `its entry.treeDigest is not the tree digest of ${found.entry.id}'s files`,
    ],
    [record.evalSha256 !== expected.listings.evalSha256, () => "its evalSha256 is not the eval folder's as it is now"],
    [record.dirty, () => 'it was written from a dirty tree'],
    [llamaVersion(record.llamaServer) === undefined, () => `its llamaServer "${record.llamaServer}" holds no version`],
    [record.passed !== runs, () => `it passed ${record.passed}, not ${runs}`],
  ];
  return checks.find(([differs]) => differs)?.[1]();
}

/**
 * How a record's team differs from the tree's (R3): its recipes' and its inputs' listings, each named; empty when it
 * was earned with the team as it is now. A difference here alone leaves the rung loaded, changed since qualified.
 */
function teamDifferences(record: EvalRecord, expected: Expected): string[] {
  return [
    ...(record.recipesSha256 === expected.listings.recipesSha256
      ? []
      : ["its recipesSha256 is not the eval's recipes' as they are now"]),
    ...(record.inputsSha256 === expected.listings.inputsSha256
      ? []
      : ["its inputsSha256 is not the eval's inputs' as they are now"]),
  ];
}

/**
 * The check record of a rung changed since qualified (R14a), at `<eval>/results/checks/<model>.json`: undefined when
 * a check at the current team passed every case; why it clears nothing when it is absent or was run at another tree;
 * refused, naming it, when it does not read as a check or when it was run at the current team and failed a case.
 */
async function checkStanding(
  props: { readonly root: string; readonly file: string; readonly evalPath: string; readonly rung: string },
  record: EvalRecord,
  expected: Expected,
): Promise<string | undefined> {
  const path = checkRecordPath(props.evalPath, record.entry.id);
  const bytes = await bytesOf(join(props.root, path));
  if (bytes === undefined) return `${path} does not exist`;
  let checked: EvalRecord;
  try {
    checked = parseEvalRecord(JSON.parse(bytes.toString('utf8')), path);
  } catch (error) {
    if (!(error instanceof EvalRecordInvalid || error instanceof SyntaxError)) throw error;
    throw new DefinitionError(props.file, `${props.rung}: ${path} is no check record: ${error.message}`);
  }
  const shape = [
    ...(checked.repeats === CHECK_REPEATS
      ? []
      : [`its repeats is ${String(checked.repeats)}, not ${String(CHECK_REPEATS)}`]),
    ...(checked.cases === expected.cases
      ? []
      : [`its cases is ${String(checked.cases)}, not ${String(expected.cases)}`]),
  ];
  if (shape.length > 0)
    throw new DefinitionError(props.file, `${props.rung}: ${path} is no check record: ${shape.join('; ')}`);
  const stale: readonly (readonly [boolean, string])[] = [
    [
      checked.entry.id !== record.entry.id ||
        checked.entry.sha256 !== record.entry.sha256 ||
        checked.entry.treeDigest !== record.entry.treeDigest,
      'was run on another catalogue entry',
    ],
    [checked.evalSha256 !== expected.listings.evalSha256, 'was run at another eval'],
    [
      checked.recipesSha256 !== expected.listings.recipesSha256 ||
        checked.inputsSha256 !== expected.listings.inputsSha256,
      'was run at another team',
    ],
    [checked.dirty, 'was written from a dirty tree'],
  ];
  const why = stale.find(([differs]) => differs)?.[1];
  if (why !== undefined) return `${path} ${why}`;
  const all = `${String(expected.cases)}/${String(expected.cases)}`;
  if (checked.passed !== all)
    throw new DefinitionError(
      props.file,
      `${props.rung}: ${path}: the check at the current team passed ${checked.passed}, not ${all}`,
    );
  return undefined;
}

/** A passed rung's record read and checked (R3), or the refusal naming the rung and the difference. */
async function passedRecord(
  pass: RungPass,
  props: {
    readonly root: string;
    readonly file: string;
    readonly model: string;
    readonly i: number;
    readonly evalPath: string;
  },
  found: FoundEntry,
  expected: Expected,
): Promise<{ readonly record: EvalRecord; readonly changedSinceQualified?: string }> {
  const rung = `rung ${String(props.i + 1)}, ${props.model}`;
  const bytes = await bytesOf(join(props.root, pass.file));
  if (bytes === undefined)
    throw new DefinitionError(props.file, `${rung}: its passed file ${pass.file} does not exist`);
  if (sha256Hex(bytes) !== pass.sha256)
    throw new DefinitionError(props.file, `${rung}: ${pass.file} does not have the sha256 its passed names`);
  let record: EvalRecord;
  try {
    record = parseEvalRecord(JSON.parse(bytes.toString('utf8')), pass.file);
  } catch (error) {
    if (!(error instanceof EvalRecordInvalid || error instanceof SyntaxError)) throw error;
    throw new DefinitionError(props.file, `${rung}: ${pass.file} is no eval record: ${error.message}`);
  }
  const difference = await recordDifference(record, props.model, found, expected);
  if (difference !== undefined) throw new DefinitionError(props.file, `${rung}: ${pass.file}: ${difference}`);
  const team = teamDifferences(record, expected);
  if (team.length === 0) return { record };
  const standing = await checkStanding({ ...props, rung }, record, expected);
  if (standing === undefined) return { record };
  return {
    record,
    changedSinceQualified: `${pass.file}: ${team.join('; ')}, and no check at the current team has passed: ${standing}`,
  };
}

/**
 * A ladder file read and checked whole (R1, R3): its shape, each rung's entry found from its root by `entryOf` (a
 * pack's own catalogue first, then the tree's), and each passed rung's record against the tree as loaded.
 */
export async function loadLadder(props: {
  readonly raw: unknown;
  readonly file: string;
  readonly name: string;
  readonly root: string;
  readonly entryOf: (model: string) => Promise<FoundEntry | undefined>;
}): Promise<ModelLadder> {
  const { file, root } = props;
  const spec = parseLadderFile(props.raw, file, props.name);
  const found = await Promise.all(spec.rungs.map((r) => props.entryOf(r.model)));
  const peaks = spec.rungs.map((r, i) => rungPeak(found[i], file, i, r.model, spec.minContextSize));
  const anyPassed = spec.rungs.some((r) => r.passed !== null);
  const description = anyPassed ? await evalDescription(root, spec.eval, file, spec.evalRuns) : undefined;
  const expected: Expected | undefined =
    description === undefined
      ? undefined
      : {
          evalRuns: spec.evalRuns,
          cases: description.cases,
          listings: await evalListings(root, spec.eval, description, (problem) => new DefinitionError(file, problem)),
        };
  const rungs = await Promise.all(
    spec.rungs.map(async (r, i): Promise<ModelLadderRung> => {
      const peakGiB = peaks[i] ?? 0;
      const entry = found[i];
      // rungPeak has refused a rung whose entry is missing or no chat entry.
      const output = entry?.entry.kind === 'chat' ? entry.entry.serve.output : undefined;
      const outputTokens = {
        ...(output === undefined ? {} : { outputTokens: output.tokens }),
        ...(entry?.entry.kind === 'chat' && entry.entry.engine !== undefined ? { engine: entry.entry.engine } : {}),
      };
      if (r.passed === null || expected === undefined)
        return { model: r.model, peakGiB, passed: null, llamaServer: null, ...outputTokens };
      if (entry === undefined)
        throw new DefinitionError(file, `rungs[${String(i)}].model "${r.model}" is no catalogue entry`);
      const read = await passedRecord(
        r.passed,
        { root, file, model: r.model, i, evalPath: spec.eval },
        entry,
        expected,
      );
      return {
        model: r.model,
        peakGiB,
        passed: r.passed,
        llamaServer: read.record.llamaServer,
        ...outputTokens,
        ...(read.changedSinceQualified === undefined ? {} : { changedSinceQualified: read.changedSinceQualified }),
      };
    }),
  );
  return { ...spec, rungs, file, root };
}

/**
 * The catalogue entry an eval ran, as its record names it (R14): its id, repo and revision, the sha256 of its file's
 * bytes, and its files' tree digest — what R3 compares again at every load.
 */
export async function entryIdentity(found: FoundEntry): Promise<EvalRecordEntry> {
  return {
    id: found.entry.id,
    repo: found.entry.repo,
    revision: found.entry.revision,
    sha256: sha256Hex(await readFile(found.file)),
    treeDigest: `sha256-${treeDigest(found.entry.files)}`,
  };
}

/**
 * The rung models of ladder `id`, from the first of `dirs` whose `ladders/<id>.json` exists (a pack's folder, then the
 * tree's): what an eval's model listing adds for a member that names a ladder (docs/plans/archive/model-ladder.md R12). Reads
 * the ids alone; the daemon's load checks the rest. Throws when no folder holds it, or a rung's model is not a string.
 */
export async function ladderRungModels(dirs: readonly string[], id: string): Promise<string[]> {
  for (const dir of dirs) {
    const file = join(dir, 'ladders', `${id}.json`);
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    const rungs = (JSON.parse(text) as { rungs?: unknown }).rungs;
    if (!Array.isArray(rungs)) throw new DefinitionError(file, 'rungs must be a list');
    return rungs.map((rung: unknown, i) => {
      const model = (rung as { model?: unknown } | null)?.model;
      if (typeof model !== 'string') throw new DefinitionError(file, `rungs[${String(i)}].model must be a string`);
      return model;
    });
  }
  throw new Error(`model ladder "${id}" does not exist: no ladders/${id}.json in ${dirs.join(' or ')}`);
}
