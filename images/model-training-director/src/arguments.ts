// The blocks' arguments as the director passes them (docs/plans/archive/model-training-team.md R2, R14, R15, R16, R26, R27,
// R31, R34; its build notes "The blocks"): the notes say what each block reads, never under which argument names. The
// names, their types and which are required are the lead's call under the owner's 2026-11-26 instruction (the plan's
// Answered 50), the manifest's commands to declare exactly these. An input from an earlier job is a `job` argument —
// or `jobs`, a list of 1 to 64 (resource-scheduler R15a) — which the daemon delivers as a copy of that job's sealed
// output, never a path (R27); an input of the job folder is a `path` under the root `job` (R21), of a space a
// `space:<name>/…` path (R29), of the channel's space a `/channel/…` path.

import type { Block } from './blocks.js';

/**
 * A job id, as the jobs routes give one: matches "9f3c2a7b1d4e5f60", not "/roots/job/train" or "9F3C". Tester:
 * https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B16%7D%24&testString=9f3c2a7b1d4e5f60%0A%2Froots%2Fjob%2Ftrain%0A9F3C
 */
const JOB_ID = /^[0-9a-f]{16}$/;
/** resource-scheduler R15a's bound on a `jobs` argument (Answered 49). */
const MAX_JOBS = 64;

/** One argument a block's manifest command declares (`src/shared/modules.ts` `CommandArgument`, by its type alone). */
type ArgumentDeclaration =
  | { readonly type: 'job'; readonly command: string }
  | { readonly type: 'jobs'; readonly command: string }
  | { readonly type: 'path'; readonly mode: 'read' | 'write'; readonly recursive: boolean }
  | { readonly type: 'enum'; readonly values: 'profiles' | readonly string[] }
  | { readonly type: 'string' }
  | { readonly type: 'integer' }
  | { readonly type: 'engineTool'; readonly tool: 'convert' | 'quantize' };

interface Declared {
  readonly arguments: Readonly<Record<string, ArgumentDeclaration>>;
  readonly required: readonly string[];
}

const job = (block: Block): ArgumentDeclaration => ({ type: 'job', command: block.replaceAll('-', '_') });
const jobs = (block: Block): ArgumentDeclaration => ({ type: 'jobs', command: block.replaceAll('-', '_') });
/**
 * A read path is read recursively (Answered 82): the daemon refuses a folder named by an argument that is not
 * (`src/daemon/modules/plugins.ts` `walkRoot`), and the rows, a supplied set, input/ and the job folder are folders,
 * while a file is read as itself either way. A write path cannot be (`src/shared/modules.ts`).
 */
const read: ArgumentDeclaration = { type: 'path', mode: 'read', recursive: true };
const write: ArgumentDeclaration = { type: 'path', mode: 'write', recursive: false };
const profile: ArgumentDeclaration = { type: 'enum', values: 'profiles' };
const sha256: ArgumentDeclaration = { type: 'string' };
const OPERATIONS = ['add-rows', 'remove-rows', 'replace-rows'] as const;

/**
 * Each block's arguments and the ones it requires (Answered 50). `profiles` stands for the pack's base profiles' ids,
 * the manifest's enum. A `jobs` argument is named in a result's `given` once for each of its jobs, `<name>.<n>`
 * from 1 ({@link givenOf}).
 */
export const BLOCK_ARGUMENTS: Readonly<Record<Block, Declared>> = {
  // The specification is read as the job folder whole, `spec` (Answered 81); anything else of it as `target`. `copy`,
  // given with `spec` alone, is the folder the specification and the files it names are also written to, so that a
  // collect, which copies a job's write paths and nothing else (resource-scheduler R29), gives the director them to
  // read (Answered 83).
  inspect: { arguments: { spec: read, target: read, intake: write, copy: write }, required: [] },
  'import-rows': {
    arguments: {
      rows: read,
      sha256,
      parent: job('import-rows'),
      operation: { type: 'enum', values: OPERATIONS },
      base: profile,
      // The data-reviewer's last refusals, the rows import-rows leaves out (Answered 56, as validate-evals' refusals).
      refusals: read,
      // A place of several files of input/, joined in path order, each checked against its sha256 (Answered 24, 70).
      place: read,
    },
    required: ['rows', 'base'],
  },
  'export-rows': { arguments: { set: job('import-rows'), out: write }, required: ['set', 'out'] },
  'review-data': { arguments: { set: job('import-rows') }, required: ['set'] },
  leak: {
    arguments: { set: job('import-rows'), frozen: jobs('validate-evals'), input: read },
    required: ['set', 'frozen'],
  },
  screen: {
    arguments: { text: read, frozen: jobs('validate-evals'), train: job('import-rows') },
    required: ['text'],
  },
  'adapt-dataset': {
    arguments: { dataset: read, measure: { type: 'enum', values: ['function-calling'] } },
    required: ['dataset', 'measure'],
  },
  'export-evals': { arguments: { supplied: read, set: job('validate-evals'), out: write }, required: ['out'] },
  'validate-evals': {
    arguments: {
      spec: read,
      set: { type: 'string' },
      version: { type: 'integer' },
      draft: read,
      sha256,
      adapted: job('adapt-dataset'),
      refusals: read,
      frozen: jobs('validate-evals'),
      revises: job('validate-evals'),
      train: job('import-rows'),
      base: profile,
      dropped: write,
      measure: write,
      // A place of several files of input/, as import-rows' (Answered 70).
      place: read,
    },
    required: ['spec', 'set', 'version', 'base', 'dropped'],
  },
  parity: { arguments: { base: profile }, required: ['base'] },
  train: { arguments: { base: profile, set: job('import-rows'), recipe: read }, required: ['base', 'set', 'recipe'] },
  fuse: { arguments: { base: profile, adapter: job('train') }, required: ['base', 'adapter'] },
  quantise: {
    arguments: {
      fused: job('fuse'),
      parity: job('parity'),
      convert: { type: 'engineTool', tool: 'convert' },
      quantize: { type: 'engineTool', tool: 'quantize' },
    },
    required: [],
  },
  measure: {
    arguments: { base: profile, set: job('validate-evals'), adapter: job('train'), fused: job('fuse') },
    required: ['base', 'set'],
  },
  score: {
    arguments: { base: profile, set: job('validate-evals'), transcripts: read },
    required: ['base', 'set', 'transcripts'],
  },
  defects: { arguments: { score: job('score'), base: job('score') }, required: ['score', 'base'] },
  // The base, whose folder the adapter is loaded on (Status mt6x, the lead's call: row_influence.py loads the base).
  influence: {
    arguments: { base: profile, adapter: job('train'), set: job('import-rows'), positions: job('validate-evals') },
    required: ['base', 'adapter', 'set', 'positions'],
  },
  delta: { arguments: { adapter: job('train') }, required: ['adapter'] },
  card: {
    arguments: {
      ledger: read,
      prose: read,
      notice: read,
      fused: job('fuse'),
      quantised: job('quantise'),
      branding: read,
      // The intake's branding of several files, as import-rows' place (Answered 77).
      place: read,
      // The base, whose folder holds the licence file the release's LICENSE quotes; the specification, for the
      // release's name and the data's licence; the write path the director's collect copies (Answered 87).
      base: profile,
      spec: read,
      out: write,
    },
    required: ['ledger', 'prose', 'notice', 'fused', 'quantised', 'base', 'spec', 'out'],
  },
};

/** An argument value the director passes: a job id, a list of them, a path, an enum or string value, a whole number. */
export type ArgumentValue = string | number | readonly string[];

const isJobId = (value: unknown): boolean => typeof value === 'string' && JOB_ID.test(value);

/** Why `value` does not fit `declaration`, or null. */
const PROBLEM: {
  readonly [T in ArgumentDeclaration['type']]: (
    declaration: Extract<ArgumentDeclaration, { readonly type: T }>,
    value: ArgumentValue,
    profiles: readonly string[],
  ) => string | null;
} = {
  job: (_, value) => (isJobId(value) ? null : `must be a job id, not ${JSON.stringify(value)}`),
  jobs: (_, value) => {
    if (!Array.isArray(value) || value.length < 1 || value.length > MAX_JOBS)
      return `must be a list of 1 to ${String(MAX_JOBS)} job ids`;
    const ids = value as readonly string[];
    const bad = ids.find((id) => !isJobId(id));
    if (bad !== undefined) return `must hold job ids alone, not ${JSON.stringify(bad)}`;
    return new Set(ids).size === ids.length ? null : 'names a job twice';
  },
  path: (_, value) =>
    typeof value === 'string' && (value.startsWith('/') || value.startsWith('space:'))
      ? null
      : `must be a path, not ${JSON.stringify(value)}`,
  enum: (declaration, value, profiles) => {
    const values = declaration.values === 'profiles' ? profiles : declaration.values;
    return typeof value === 'string' && values.includes(value) ? null : `must be one of ${values.join(', ')}`;
  },
  string: (_, value) => (typeof value === 'string' ? null : 'must be a string'),
  integer: (_, value) => (Number.isInteger(value) ? null : 'must be a whole number'),
  engineTool: () => "is the daemon's to supply (model-builds R26), never the director's",
};

const problemOf = (
  declaration: ArgumentDeclaration,
  value: ArgumentValue,
  profiles: readonly string[],
): string | null =>
  (PROBLEM[declaration.type] as (d: ArgumentDeclaration, v: ArgumentValue, p: readonly string[]) => string | null)(
    declaration,
    value,
    profiles,
  );

/** The `lab` environment's one command (R7; the plan's Answered 72), beside the blocks of `train`. */
export type Command = Block | 'lab';

/** The blocks whose job a `lab` job may read, one of them (R7). */
const LAB_JOBS = ['train', 'fuse', 'delta', 'influence'] as const;

/**
 * R7's `lab` command (Answered 72): the defect-hunter's script and the director's numbers file, both of the channel's
 * space, and one job of `train`, `fuse`, `delta` or `influence` — so the daemon refuses any other job offered as one.
 */
const LAB_ARGUMENTS: Declared = {
  arguments: { script: read, numbers: read, ...Object.fromEntries(LAB_JOBS.map((b) => [b, job(b)])) },
  required: ['script', 'numbers'],
};

const declarationOf = (block: Command): Declared => (block === 'lab' ? LAB_ARGUMENTS : BLOCK_ARGUMENTS[block]);

/**
 * Why an `inspect` start's arguments do not fit, as the argument and the reason, or null: exactly one of `spec` and
 * `target`, never `spec` with `intake`, and `copy` with `spec` and only then (Answered 81, 83).
 */
function inspectFault(has: (name: string) => boolean): readonly [string, string] | null {
  if (has('spec') === has('target'))
    return ['spec', 'or target must be given, exactly one: the job folder for the specification, or one thing of it'];
  if (has('spec') && has('intake'))
    return ['intake', 'is not given with spec: the specification is read with no intake'];
  if (has('spec') !== has('copy'))
    return [
      'copy',
      'is given with spec and with spec alone: the folder a collect gives the director the specification in (Answered 83)',
    ];
  return null;
}

/**
 * The arguments of one start of `block`, checked against its declaration (Answered 50) before any start: every
 * required one given, none undeclared, a `job` value one job id and never a path (R27), a `jobs` value 1 to 64 distinct
 * ids, a `path` value a path, an `enum` value one of its values, `engineTool` never given (the daemon supplies it,
 * model-builds R26), an `inspect` given exactly one of `spec` and `target`, never `spec` with `intake`, and `copy` with `spec` alone (Answered 83), a `quantise` given exactly one of `fused` and `parity`, an `export-evals` exactly one of
 * `supplied` and `set`, and a `measure` at most one of `adapter` and `fused` (the base alone at `parity`). Throws naming the block and the
 * argument: a director that builds another is a defect, not a run's result.
 */
export function argumentsOf(
  block: Command,
  given: Readonly<Record<string, ArgumentValue>>,
  profiles: readonly string[],
): Readonly<Record<string, ArgumentValue>> {
  const declared = declarationOf(block);
  const wrong = (name: string, why: string): Error => new Error(`${block}'s argument ${name} ${why}`);
  const missing = declared.required.find((name) => !Object.hasOwn(given, name));
  if (missing !== undefined) throw wrong(missing, 'is required');
  const faults = Object.entries(given).flatMap(([name, value]) => {
    const declaration = declared.arguments[name];
    if (declaration === undefined) return [wrong(name, 'is not declared')];
    const problem = problemOf(declaration, value, profiles);
    return problem === null ? [] : [wrong(name, problem)];
  });
  if (faults[0] !== undefined) throw faults[0];
  const has = (name: string): boolean => Object.hasOwn(given, name);
  if (block === 'quantise' && has('fused') === has('parity'))
    throw wrong('fused', "or parity must be given, exactly one: an iteration's fused file or parity's empty fuse");
  const inspect = block === 'inspect' ? inspectFault(has) : null;
  if (inspect !== null) throw wrong(inspect[0], inspect[1]);
  if (block === 'export-evals' && has('supplied') === has('set'))
    throw wrong('supplied', 'or set must be given, exactly one: a supplied set or a frozen set');
  if (block === 'lab' && LAB_JOBS.filter(has).length !== 1)
    throw wrong('train', 'fuse, delta or influence must be given, exactly one: the job a lab script reads');
  if (block === 'measure' && has('adapter') && has('fused'))
    throw wrong('adapter', 'and fused are not given together: the base with an adapter, or a fused file');
  return given;
}

/** The `given` a block's result must name for these arguments (R5): each `job` by its name, each of a `jobs` list `<name>.<n>`. */
export function givenOf(
  block: Command,
  args: Readonly<Record<string, ArgumentValue>>,
): Readonly<Record<string, string>> {
  const declared = declarationOf(block).arguments;
  return Object.fromEntries(
    Object.entries(args).flatMap(([name, value]): [string, string][] => {
      const type = declared[name]?.type;
      if (type === 'job') return [[name, value as string]];
      if (type === 'jobs') return (value as readonly string[]).map((id, i) => [`${name}.${String(i + 1)}`, id]);
      return [];
    }),
  );
}
