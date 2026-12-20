// The fixed blocks' results as the director reads them (docs/plans/archive/model-training-team.md R5, R10, R13, R16, R26;
// its build notes "The blocks" and "out/result.json"): every block writes `out/result.json` last, and the director
// takes nothing of a job but that result, in the closed shape of its block, and the sealed `outputs` the daemon made.
// The notes give the common fields and the measuring blocks' example; the fields each other block adds are the lead's
// call under the owner's 2026-11-26 instruction (the plan's Answered 46), each the least the director's checks read.
// A result of another shape fails the block: `stopped: block <name> failed (result: <what is wrong>)`.

import { blockFailedLine, oneLine } from './ledger.js';
import type { Profile } from './profile.js';

/** The fixed blocks of the `train` environment, by the names the notes give them. */
export const BLOCKS = [
  'inspect',
  'import-rows',
  'export-rows',
  'review-data',
  'leak',
  'screen',
  'adapt-dataset',
  'export-evals',
  'validate-evals',
  'parity',
  'train',
  'fuse',
  'quantise',
  'measure',
  'score',
  'defects',
  'influence',
  'delta',
  'card',
] as const;
export type Block = (typeof BLOCKS)[number];

/** A block's manifest command: its name with `_` for `-`, since a command name matches `^[a-z][a-z0-9_]{0,31}$` (Answered 39). */
export const commandOf = (block: Block): string => block.replaceAll('-', '_');

/** The five row shapes `import-rows` counts (the build notes' vocabulary). */
const SHAPES = ['call', 'answer-at-start', 'answer-after-result', 'text-and-call', 'other'] as const;
type Shape = (typeof SHAPES)[number];

/** What `import-rows` did to one shape's rows. */
interface ShapeCounts {
  readonly added: number;
  readonly removed: number;
  readonly replaced: number;
}

/** A frozen set as a measuring block names it: the notes' `set`. */
interface SetRef {
  readonly id: string;
  readonly version: number;
  readonly sha256: string;
  readonly items: number;
}

/**
 * A measuring block's numbers by item position (R7; the plan's Answered 69), each list as long as the set's `items`:
 * whether the item passed (0 or 1), the block's code for its assertion's kind, its reply's tokens and milliseconds.
 */
interface ScorePositions {
  readonly passed: readonly number[];
  readonly assertion: readonly number[];
  readonly tokens: readonly number[];
  readonly ms: readonly number[];
}

/**
 * A row of `defects`' table by tool (R15; `scorer/defects.py`, made from `vfm_compare.py`'s `byBaseTool`): of the items
 * whose base reply called this tool first, how many the model's reply called first too (`same`), called nothing first
 * (`none`) or called another first (`other`). Keyed by a tool name of the job's own files, or `other`.
 */
interface ToolRow {
  readonly base: number;
  readonly same: number;
  readonly none: number;
  readonly other: number;
}

/** `defects`' number by item position (R7, Answered 69): 0 for none, else the block's code for the defect counted. */
interface DefectPositions {
  readonly defect: readonly number[];
}

/**
 * The fields every block's result holds (the notes' `out/result.json`): no `iteration`, which the director's own job
 * event records (Answered 80).
 */
interface Common {
  readonly block: Block;
  readonly version: '1';
  /** The id of each job whose output the block was given, by its argument's name. */
  readonly given: Readonly<Record<string, string>>;
  readonly peakGiB: number;
}

/** Each block's own fields (Answered 46), beside the common ones. */
export type BlockResult = Common &
  (
    | { readonly block: 'inspect'; readonly bytes: number; readonly count: number }
    | {
        readonly block: 'import-rows';
        readonly rows: number;
        readonly tokens: number;
        readonly shapes: Readonly<Record<Shape, ShapeCounts>>;
      }
    | { readonly block: 'export-rows'; readonly rows: number }
    | { readonly block: 'review-data'; readonly checked: number; readonly refused: number }
    | { readonly block: 'leak'; readonly matches: number }
    | { readonly block: 'screen'; readonly match: boolean }
    | { readonly block: 'adapt-dataset'; readonly items: number; readonly leftOut: number }
    | { readonly block: 'export-evals'; readonly items: number }
    | {
        readonly block: 'validate-evals';
        readonly set: { readonly id: string; readonly version: number; readonly kind: string; readonly items: number };
        readonly dropped: Readonly<Record<string, number>>;
        readonly assertions: Readonly<Record<string, number>>;
      }
    | { readonly block: 'parity'; readonly tensors: number }
    | {
        readonly block: 'train';
        readonly tokens: number;
        readonly checkpoints: number;
        /** The steps trained and whether stopAfter bound them; a twin's row may leave both out (Status mtE). */
        readonly steps?: number;
        readonly stopAfterBound?: boolean;
      }
    | { readonly block: 'fuse'; readonly tensors: number; readonly chatTemplateSha256: string }
    | {
        readonly block: 'quantise';
        readonly chatTemplateSha256: string;
        readonly quantisation: string;
        readonly engine: { readonly id: string; readonly commit: string };
      }
    | {
        readonly block: 'measure' | 'score';
        readonly set: SetRef;
        readonly numbers: Readonly<Record<string, number>>;
        readonly model?: string;
        readonly positions: ScorePositions;
      }
    | {
        readonly block: 'defects';
        readonly set: SetRef;
        readonly numbers: Readonly<Record<string, number>>;
        readonly byTool: Readonly<Record<string, ToolRow>>;
        readonly positions: DefectPositions;
      }
    | { readonly block: 'influence' | 'delta'; readonly numbers: Readonly<Record<string, number>> }
    | { readonly block: 'card' }
  );

type Json = Readonly<Record<string, unknown>>;
type Check = (value: unknown) => string | null;

const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
/** A failure's quoted detail is at most this long (R3). */
const DETAIL_CHARS = 200;
/**
 * A sha256 of 64 lower-case hex characters: matches "9f8e" followed by 60 more hex characters, not "9F8E…" or one of
 * 63. Tester: https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B64%7D%24&testString=9f8e000000000000000000000000000000000000000000000000000000000000
 */
const SHA256 = /^[0-9a-f]{64}$/;
/**
 * A job id: 16 lower-case hex characters, matching "9f3c2a7b1d4e5f60", not "9F3C2A7B1D4E5F60" or "9f3c".
 * Tester: https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B16%7D%24&testString=9f3c2a7b1d4e5f60%0A9f3c
 */
const JOB_ID = /^[0-9a-f]{16}$/;
/**
 * An engine's commit: 7 to 40 lower-case hex characters, matching "620d2225c", not "620d22" or "620D2225C".
 * Tester: https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B7%2C40%7D%24&testString=620d2225c%0A620d22
 */
const COMMIT = /^[0-9a-f]{7,40}$/;

// A check's problem is either " <what is wrong>" of the value itself, or "<key>…" of a field inside it.
const whole: Check = (v) => (Number.isInteger(v) && (v as number) >= 0 ? null : ' is not a whole number');
const finite: Check = (v) => (typeof v === 'number' && Number.isFinite(v) ? null : ' is not a finite number');
const text: Check = (v) => (typeof v === 'string' && v !== '' ? null : ' is not a string');
const flag: Check = (v) => (typeof v === 'boolean' ? null : ' is not true or false');
const matching =
  (pattern: RegExp, what: string): Check =>
  (v) =>
    typeof v === 'string' && pattern.test(v) ? null : ` is not ${what}`;
/** A field's problem under its key: `engine` and " has no commit" give "engine has no commit", `engine` and
 * "commit is not …" give "engine.commit is not …". */
const under = (key: string, problem: string): string => (problem.startsWith(' ') ? key + problem : `${key}.${problem}`);
const sha = matching(SHA256, 'a sha256 of 64 lower-case hex characters');

/** A closed object: every key of `form` present and of its check, `optional` keys allowed, no other. */
const closed =
  (form: Readonly<Record<string, Check>>, optional: Readonly<Record<string, Check>> = {}): Check =>
  (v) => {
    if (!isObject(v)) return ' is not an object';
    const stray = Object.keys(v).find((k) => !(k in form) && !(k in optional));
    if (stray !== undefined) return ` holds ${stray}, which it has not`;
    const missing = Object.keys(form).find((key) => !(key in v));
    if (missing !== undefined) return ` has no ${missing}`;
    const problems = Object.entries({ ...form, ...optional })
      .filter(([key]) => key in v)
      .map(([key, check]) => [key, check(v[key])] as const);
    const bad = problems.find(([, problem]) => problem !== null);
    return bad === undefined ? null : under(bad[0], bad[1] as string);
  };

/** An object whose every value passes `check`, `min` keys at least. */
const recordOf =
  (check: Check, min = 0): Check =>
  (v) => {
    if (!isObject(v)) return ' is not an object';
    if (Object.keys(v).length < min) return ` holds fewer than ${String(min)} keys`;
    const bad = Object.entries(v).find(([, x]) => check(x) !== null);
    return bad === undefined ? null : under(bad[0], check(bad[1]) as string);
  };

const setRef = closed({ id: text, version: whole, sha256: sha, items: whole });
/** A list of whole numbers. */
const wholes: Check = (v) => {
  if (!Array.isArray(v)) return ' is not a list';
  const at = v.findIndex((x) => whole(x) !== null);
  return at === -1 ? null : `${String(at)} is not a whole number`;
};
const scorePositions = closed({ passed: wholes, assertion: wholes, tokens: wholes, ms: wholes });
const defectPositions = closed({ defect: wholes });
const toolRow = closed({ base: whole, same: whole, none: whole, other: whole });
const numbers = recordOf(finite, 1);
const counts = closed({ added: whole, removed: whole, replaced: whole });

/** Each block's own fields and their checks; the optional ones apart. */
const OWN: Readonly<
  Record<Block, { readonly form: Readonly<Record<string, Check>>; readonly optional?: Readonly<Record<string, Check>> }>
> = {
  inspect: { form: { bytes: whole, count: whole } },
  'import-rows': {
    form: { rows: whole, tokens: whole, shapes: closed(Object.fromEntries(SHAPES.map((s) => [s, counts]))) },
  },
  'export-rows': { form: { rows: whole } },
  'review-data': { form: { checked: whole, refused: whole } },
  leak: { form: { matches: whole } },
  screen: { form: { match: flag } },
  'adapt-dataset': { form: { items: whole, leftOut: whole } },
  'export-evals': { form: { items: whole } },
  'validate-evals': {
    form: {
      set: closed({ id: text, version: whole, kind: text, items: whole }),
      dropped: recordOf(whole),
      assertions: recordOf(whole),
    },
  },
  parity: { form: { tensors: whole } },
  train: { form: { tokens: whole, checkpoints: whole }, optional: { steps: whole, stopAfterBound: flag } },
  fuse: { form: { tensors: whole, chatTemplateSha256: sha } },
  quantise: {
    form: {
      chatTemplateSha256: sha,
      quantisation: text,
      engine: closed({ id: text, commit: matching(COMMIT, 'a commit of 7 to 40 lower-case hex characters') }),
    },
  },
  measure: { form: { set: setRef, numbers, positions: scorePositions }, optional: { model: text } },
  score: { form: { set: setRef, numbers, positions: scorePositions }, optional: { model: text } },
  defects: { form: { set: setRef, numbers, byTool: recordOf(toolRow), positions: defectPositions } },
  influence: { form: { numbers } },
  delta: { form: { numbers } },
  card: { form: {} },
};

const COMMON: Readonly<Record<string, Check>> = {
  block: text,
  version: (v) => (v === '1' ? null : ' is not "1"'),
  given: recordOf(matching(JOB_ID, 'a job id')),
  peakGiB: finite,
};

export type ResultRead =
  | { readonly ok: true; readonly result: BlockResult }
  | { readonly ok: false; readonly result: string; readonly detail: string };

/**
 * R7 (Answered 69): a measuring result's every list by position as long as its set's `items`, and `passed` 0 or 1;
 * null when it is so, or the result is of no measuring block.
 */
function positionsFault(result: Json): string | null {
  const positions = result['positions'];
  if (!isObject(positions)) return null;
  const items = (result['set'] as SetRef).items;
  const long = Object.entries(positions).find(([, list]) => (list as readonly number[]).length !== items);
  if (long !== undefined)
    return `positions.${long[0]} holds ${String((long[1] as readonly number[]).length)} numbers, not the set's ${String(items)}`;
  const passed = positions['passed'] as readonly number[] | undefined;
  const at = passed?.findIndex((x) => x > 1) ?? -1;
  return at === -1 ? null : `positions.passed.${String(at)} is not 0 or 1`;
}

/**
 * The result of a succeeded job of `block`, in its closed shape, given exactly the jobs `given` names (R5): a result of
 * another block, another shape, or given other jobs than the director passed fails the block, naming what is wrong.
 */
export function readResult(
  block: Block,
  result: Readonly<Record<string, unknown>> | null,
  given: Readonly<Record<string, string>>,
): ResultRead {
  const fail = (why: string): ResultRead => {
    return { ok: false, result: blockFailedLine(block, `result: ${why}`), detail: why };
  };
  if (result === null) return fail('there is none');
  const own = OWN[block];
  const problem = closed({ ...COMMON, ...own.form }, own.optional)(result);
  if (problem !== null) return fail(problem.startsWith(' ') ? `the result${problem}` : problem);
  if (result['block'] !== block) return fail(`the result names the block ${String(result['block'])}`);
  const short = positionsFault(result);
  if (short !== null) return fail(short);
  const named = result['given'] as Readonly<Record<string, string>>;
  const same =
    Object.keys(named).length === Object.keys(given).length &&
    Object.entries(given).every(([name, id]) => named[name] === id);
  if (!same) return fail(`the result was given ${JSON.stringify(named)}, not ${JSON.stringify(given)}`);
  return { ok: true, result: result as unknown as BlockResult };
}

/**
 * The line a failed job of `block` ends the run with (R3): `parity`'s own failure is `stopped: parity (<detail>)`
 * (R10), `leak`'s `stopped: leak` (R14 (3)), any other block's `stopped: block <name> failed (<detail>)`, the detail at
 * most 200 characters.
 */
export function failureLine(block: string, why: string): string {
  if (block === 'parity') return `stopped: parity (${oneLine(why).slice(0, DETAIL_CHARS)})`;
  if (block === 'leak') return 'stopped: leak';
  return blockFailedLine(block, why);
}

/** Where a chat template is checked against the profile's (R16): at `parity`, at an iteration, at the release check. */
export type TemplateStage = 'parity' | 'iteration' | 'release';

/**
 * R16's check of a written file's chat template against the profile's `chatTemplateSha256`: null when they agree;
 * otherwise the run's line — `stopped: parity (chat template <found> against <the profile's>)` at `parity`,
 * `stopped: block <quantise or fuse> failed (chat template <found> against <the profile's>)` at an iteration, and
 * `stopped: release check (chat template)` at the release check.
 */
export function templateFault(
  stage: TemplateStage,
  result: Extract<BlockResult, { block: 'quantise' | 'fuse' }>,
  profile: Pick<Profile, 'chatTemplateSha256'>,
): string | null {
  const found = result.chatTemplateSha256;
  const wanted = profile.chatTemplateSha256;
  if (found === wanted) return null;
  const pair = `chat template ${found} against ${wanted}`;
  if (stage === 'parity') return `stopped: parity (${pair})`;
  if (stage === 'release') return 'stopped: release check (chat template)';
  return `stopped: block ${result.block} failed (${pair})`;
}

/**
 * R10 and R16's check of a fused file's tensor count against the profile's: null when equal; otherwise
 * `stopped: parity (<n> tensors against <m>)` for `parity`'s empty fuse, `stopped: block fuse failed (<n> tensors
 * against <m>)` for an iteration's.
 */
export function tensorFault(
  result: Extract<BlockResult, { block: 'parity' | 'fuse' }>,
  profile: Pick<Profile, 'tensors'>,
): string | null {
  if (result.tensors === profile.tensors) return null;
  const why = `${String(result.tensors)} tensors against ${String(profile.tensors)}`;
  return failureLine(result.block, why);
}

/**
 * R13's rows half: a data change `<operation>:<shape>` is what `import-rows` reports only when the target's shape alone
 * changed, in the target's direction — rows added and none removed or replaced for `add-rows`, removed alone for
 * `remove-rows`, replaced alone for `replace-rows` — and every other shape is unchanged. Null when it holds, else the
 * fault, which refuses the change before training.
 */
export function rowsFault(target: string, result: Extract<BlockResult, { block: 'import-rows' }>): string | null {
  const [operation, shape] = target.split(':') as [string, Shape];
  const field = { 'add-rows': 'added', 'remove-rows': 'removed', 'replace-rows': 'replaced' }[operation] as
    keyof ShapeCounts | undefined;
  if (field === undefined || !SHAPES.includes(shape)) throw new Error(`rowsFault: ${target} is not a data target`);
  const faultOf = (s: Shape): string | null => {
    const c = result.shapes[s];
    const moved = (['added', 'removed', 'replaced'] as const).filter((k) => c[k] > 0);
    if (s !== shape)
      return moved.length === 0
        ? null
        : `import-rows changed rows of the shape ${s} (${moved.join(', ')}), not ${shape} alone`;
    if (moved.length === 1 && moved[0] === field) return null;
    return `import-rows ${moved.length === 0 ? 'changed no row' : moved.join(', ')} of the shape ${shape}, not ${field} alone`;
  };
  return SHAPES.map(faultOf).find((f) => f !== null) ?? null;
}
