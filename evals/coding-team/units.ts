// A30 in five units (the owner, 2026-11-29 2:40 PM Central: "Can't you split that up into smaller tasks that can be
// completed in smaller units?"; the lead's call, docs/plans/coding-team.md Answered 68). One case's three runs on the
// studio write a unit record, `results/units/<model>/<case>.json`, holding what binds them: the commit, the listings
// model-ladder R14 binds a pass to (the eval folder, the recipes, and the pack's and both images' folders), the
// serving llama.cpp, the entry, the machine and both image tags the launches ran. The combiner, run on the Mac with no
// model, writes the rung's record through R14's writer only when all five cases have a 3-of-3 unit at one commit, one
// set of listings equal to the tree's, one llama.cpp, one entry, one machine and the same two tags; any difference is
// refused, naming it. The bar is unchanged: 15 of 15 at one commit and one pair of images. It lies in the eval's
// folder, so evalSha256 binds a pass to it.

import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';

import {
  evalListings,
  parseEvalDescription,
  writeEvalRecord,
  type EvalRecordEntry,
  type EvalRun,
} from '../../src/shared/eval-record.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { CODING_TEAM_CASES, type CaseId } from './score.js';

/** The eval's folder from the ladder's root. */
const EVAL_PATH = 'evals/coding-team';
/** A unit's three runs of its case (R30's repeats). */
const UNIT_REPEATS = 3;
/** The two images every launch of the team runs. */
const UNIT_IMAGES = ['coding-team-director', 'coding-team-member'] as const;
type UnitImage = (typeof UNIT_IMAGES)[number];

/** One case's three runs and what binds them. */
export interface UnitRecord {
  readonly case: CaseId;
  readonly model: string;
  readonly commit: string;
  readonly entry: EvalRecordEntry;
  readonly llamaServer: string;
  readonly machine: { readonly memoryGiB: number; readonly colimaGiB: number };
  readonly evalSha256: string;
  readonly recipesSha256: string;
  readonly inputsSha256: string;
  readonly images: Readonly<Record<UnitImage, string>>;
  readonly ranAt: string;
  readonly runs: readonly EvalRun[];
}

/** A unit record not written, read or combined, naming why. */
class UnitRefused extends Error {
  constructor(problem: string) {
    super(problem);
    this.name = 'UnitRefused';
  }
}

const UNIT_KEYS = [
  'case',
  'model',
  'commit',
  'entry',
  'llamaServer',
  'machine',
  'evalSha256',
  'recipesSha256',
  'inputsSha256',
  'images',
  'ranAt',
  'runs',
] as const;
/** The fields every unit of one record must share, each compared whole. */
const SHARED = [
  'commit',
  'entry',
  'llamaServer',
  'machine',
  'evalSha256',
  'recipesSha256',
  'inputsSha256',
  'images',
] as const;
/**
 * 40 lowercase hex, a git commit: matches "24abdc4026ca61a8188609751a83f9d304e2ce02", rejects "24abdc40" and "main".
 * https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B40%7D%24&testString=24abdc4026ca61a8188609751a83f9d304e2ce02
 */
const SHA1_HEX = /^[0-9a-f]{40}$/;
/**
 * 64 lowercase hex, a sha256: matches "f42f…1e42" written whole (64 digits), rejects "f42f" and upper-case "F42F…".
 * https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B64%7D%24&testString=f42f7f8ef98315f9f122e73c64537d7aee1f03eaba51ceed805c018726031e42
 */
const SHA256_HEX = /^[0-9a-f]{64}$/;
/**
 * An image's tag, its repository and 64 hex of its source digest: for coding-team-director it matches
 * "asha-image-coding-team-director:f42f7f8ef98315f9f122e73c64537d7aee1f03eaba51ceed805c018726031e42" and rejects
 * "asha-image-coding-team-director:latest".
 * https://regex101.com/?regex=%5Easha-image-coding-team-director%3A%5B0-9a-f%5D%7B64%7D%24&testString=asha-image-coding-team-director%3Alatest
 */
const TAG = (image: UnitImage): RegExp => new RegExp(`^asha-image-${image}:[0-9a-f]{64}$`);
/** The indent a unit record is written with, so a committed one diffs line by line. */
const JSON_INDENT = 2;

/** `<root>/evals/coding-team/results/units/<model>/<case>.json`. */
export const unitFile = (root: string, model: string, id: CaseId): string =>
  join(root, EVAL_PATH, 'results', 'units', model, `${id}.json`);

/**
 * Each image's one tag in the daemon log's `agent.starting` records; refused when an image of the team started under
 * two tags, or did not start.
 */
export function imageTags(daemonLog: string): Record<UnitImage, string> {
  const started = daemonLog
    .split('\n')
    .filter((line) => line.includes('"agent.starting"'))
    .map((line) => JSON.parse(line) as { event?: unknown; image?: unknown; tag?: unknown })
    .filter((r) => r.event === 'agent.starting' && typeof r.image === 'string' && typeof r.tag === 'string');
  const tagsOf = (image: UnitImage): string => {
    const found = [...new Set(started.filter((r) => r.image === image).map((r) => String(r.tag)))];
    if (found.length === 1 && found[0] !== undefined) return found[0];
    throw new UnitRefused(
      found.length === 0
        ? `no launch started ${image}`
        : `${image} started under ${String(found.length)} tags: ${found.join(', ')}`,
    );
  };
  return { 'coding-team-director': tagsOf('coding-team-director'), 'coding-team-member': tagsOf('coding-team-member') };
}

/** The problem with a unit's runs: not its case's repeats 1 to 3 in order, each passed; or null. */
function runsProblem(id: string, runs: readonly EvalRun[]): string | null {
  const expected = Array.from({ length: UNIT_REPEATS }, (_, i) => i + 1);
  if (runs.length !== UNIT_REPEATS || runs.some((r, i) => r.case !== id || r.repeat !== expected[i]))
    return `${id}'s runs are not its repeats 1 to ${String(UNIT_REPEATS)}, in order`;
  const passes = runs.filter((r) => r.passed).length;
  return passes === UNIT_REPEATS ? null : `${id} has ${String(passes)} of ${String(UNIT_REPEATS)} passes`;
}

/** Writes a unit record at its place, through a run-unique path renamed into place; refused at fewer than 3 of 3. */
export async function writeUnitRecord(
  root: string,
  unit: UnitRecord,
  tree: { readonly dirty: boolean },
): Promise<string> {
  if (tree.dirty)
    throw new UnitRefused(`the tree is dirty: ${unit.case}'s unit record is written only from a clean tree`);
  parseUnitRecord(JSON.parse(JSON.stringify(unit)) as unknown, `${unit.case}'s unit record`);
  const file = unitFile(root, unit.model, unit.case);
  await mkdir(dirname(file), { recursive: true });
  const unique = `${file}.${randomUUID()}.partial`;
  try {
    await writeFile(unique, `${JSON.stringify(unit, null, JSON_INDENT)}\n`);
    await rename(unique, file);
  } catch (error) {
    await rm(unique, { force: true });
    throw error;
  }
  return file;
}

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A unit record as written, or the refusal naming the file and the field. */
export function parseUnitRecord(raw: unknown, file: string): UnitRecord {
  const fail = (problem: string): UnitRefused => new UnitRefused(`${file}: ${problem}`);
  if (!isObj(raw)) throw fail('top level must be an object');
  const extra = Object.keys(raw).find((k) => !(UNIT_KEYS as readonly string[]).includes(k));
  if (extra !== undefined) throw fail(`unknown field ${extra}`);
  const missing = UNIT_KEYS.find((k) => !(k in raw));
  if (missing !== undefined) throw fail(`missing field ${missing}`);
  const id = raw['case'];
  if (!CODING_TEAM_CASES.some((c) => c.id === id)) throw fail(`case "${String(id)}" is no case of the eval`);
  const str = (k: string, pattern?: RegExp): void => {
    const v = raw[k];
    if (typeof v !== 'string' || v === '' || (pattern !== undefined && !pattern.test(v))) {
      const what = pattern === undefined ? 'a non-empty string' : 'a match of ' + String(pattern);
      throw fail(`${k} is not ${what}`);
    }
  };
  str('model');
  str('commit', SHA1_HEX);
  str('llamaServer');
  str('ranAt');
  ['evalSha256', 'recipesSha256', 'inputsSha256'].forEach((k) => {
    str(k, SHA256_HEX);
  });
  if (!isObj(raw['entry'])) throw fail('entry must be an object');
  const machine = raw['machine'];
  if (!isObj(machine) || typeof machine['memoryGiB'] !== 'number' || typeof machine['colimaGiB'] !== 'number')
    throw fail('machine must be {memoryGiB, colimaGiB}');
  const images = raw['images'];
  if (!isObj(images) || Object.keys(images).sort(byCodeUnit).join() !== [...UNIT_IMAGES].sort(byCodeUnit).join())
    throw fail(`images must name ${UNIT_IMAGES.join(' and ')}`);
  const badTag = UNIT_IMAGES.find((image) => {
    const tag = images[image];
    return typeof tag !== 'string' || !TAG(image).test(tag);
  });
  if (badTag !== undefined) throw fail(`images.${badTag} is not ${badTag}'s tag`);
  const runs = raw['runs'];
  if (
    !Array.isArray(runs) ||
    !runs.every(
      (r) =>
        isObj(r) &&
        typeof r['case'] === 'string' &&
        typeof r['repeat'] === 'number' &&
        typeof r['passed'] === 'boolean' &&
        typeof r['ms'] === 'number',
    )
  )
    throw fail('runs must be a list of {case, repeat, passed, ms}');
  const problem = runsProblem(String(id), runs as EvalRun[]);
  if (problem !== null) throw fail(problem);
  return raw as unknown as UnitRecord;
}

/** The tree's three listings, which every unit's must equal. */
type Listings = Pick<UnitRecord, 'evalSha256' | 'recipesSha256' | 'inputsSha256'>;

/**
 * The five units combined: their runs in the eval's case order, or the refusal naming every case without a unit and
 * every shared field whose values differ, each case's value given.
 */
export function combineUnits(
  units: readonly UnitRecord[],
  tree: Listings,
): { readonly first: UnitRecord; readonly runs: EvalRun[]; readonly ranAt: string } {
  const problems: string[] = [];
  const byCase = new Map(units.map((u) => [u.case, u]));
  CODING_TEAM_CASES.filter((c) => !byCase.has(c.id)).forEach((c) => problems.push(`no unit record for ${c.id}`));
  SHARED.forEach((field) => {
    const values = new Map(units.map((u) => [u.case, JSON.stringify(u[field])]));
    if (new Set(values.values()).size > 1)
      problems.push(`${field} differs: ${[...values].map(([id, v]) => id + ' ' + v).join('; ')}`);
  });
  (['evalSha256', 'recipesSha256', 'inputsSha256'] as const).forEach((field) => {
    const differs = units.filter((u) => u[field] !== tree[field]).map((u) => u.case);
    if (differs.length > 0) problems.push(`${field} of ${differs.join(', ')} is not the tree's ${tree[field]}`);
  });
  const first = units[0];
  if (problems.length > 0 || first === undefined)
    throw new UnitRefused(`the units do not make A30's record:\n- ${problems.join('\n- ')}`);
  const ordered = CODING_TEAM_CASES.map((c) => byCase.get(c.id)).filter((u): u is UnitRecord => u !== undefined);
  const ranAt =
    ordered
      .map((u) => u.ranAt)
      .sort(byCodeUnit)
      .at(-1) ?? first.ranAt;
  return { first, runs: ordered.flatMap((u) => u.runs), ranAt };
}

/** Reads `model`'s five unit records under `root`; a missing one is left to combineUnits to name. */
async function readUnits(root: string, model: string): Promise<UnitRecord[]> {
  const read = await Promise.all(
    CODING_TEAM_CASES.map(async ({ id }): Promise<UnitRecord | null> => {
      const file = unitFile(root, model, id);
      try {
        return parseUnitRecord(JSON.parse(await readFile(file, 'utf8')) as unknown, file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      }
    }),
  );
  return read.filter((u): u is UnitRecord => u !== null);
}

/** The combiner: `model`'s five units under `root`, checked against the tree's listings, written as R14's record. */
export async function combineAndWrite(root: string, model: string): Promise<string> {
  const description = parseEvalDescription(
    JSON.parse(await readFile(join(root, EVAL_PATH, 'eval.json'), 'utf8')) as unknown,
    join(root, EVAL_PATH, 'eval.json'),
  );
  const tree = await evalListings(root, EVAL_PATH, description, (p) => new UnitRefused(p));
  const units = await readUnits(root, model);
  const { first, runs, ranAt } = combineUnits(units, tree);
  if (first.entry.id !== model) throw new UnitRefused(`the units' entry is ${first.entry.id}, not ${model}`);
  const written = await writeEvalRecord({
    root,
    evalPath: EVAL_PATH,
    entry: first.entry,
    llamaServer: first.llamaServer,
    machine: first.machine,
    tree: { commit: first.commit, dirty: false },
    allowDirty: false,
    ranAt: new Date(ranAt),
    runs,
  });
  return written.file;
}
