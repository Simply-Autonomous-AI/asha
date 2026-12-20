// The run's ledger (docs/plans/archive/model-training-team.md R17, R3c, R35; its build notes "The director", ledger.jsonl):
// one JSON line for each event, append-only. This module types the lines `stall.ts` and `report.ts` read and parses a ledger's text:
// every line is checked against its event's closed form, the build notes' example line with the fields this module
// adds (each recorded in the plan's Status), and a line that is not JSON, not an object or not of its form is a defect
// and throws, naming its line. No line holds a row's or an item's id, a
// transcript, a draft's file name or a line of any of them (R14): the types have no field for one.

import type { Compare } from './spec.js';
import { changeOf, RECIPE_FIELDS, WEIGHTS, type Change, type Trained } from './vocabulary.js';

export interface LaunchEvent {
  readonly event: 'launch';
  readonly at: string;
  readonly spec: { readonly sha256: string };
  readonly stallIterations: number;
  readonly ceiling: { readonly days: number | null; readonly iterations: number | null } | null;
  readonly budget: {
    readonly iterations: number | null;
    readonly wallClockHours: number | null;
    readonly gpuHours: number | null;
  } | null;
}

/**
 * An objective in force, its number resolved: `value` is the number to reach (the base's median plus the offset, for
 * an objective on the base) or, for `within`, the base's reading the distance is taken from, with its `tolerance`.
 */
export interface ObjectiveEvent {
  readonly event: 'objective';
  readonly at: string;
  readonly measure: string;
  readonly set: string;
  readonly version: number;
  readonly compare: Compare;
  readonly value: number;
  readonly tolerance: number | null;
  readonly threshold: number;
  readonly from:
    | 'job'
    | { readonly update: Readonly<Record<string, number>> }
    | { readonly iteration: number; readonly gap: string };
  readonly moved?: boolean;
  readonly band?: readonly [number, number];
  readonly bestOnIt?: number;
}

/** The thresholds of every number in force (R10), and of each set that joins (R32). */
interface ThresholdsEvent {
  readonly event: 'thresholds';
  readonly at: string;
  readonly values: Readonly<Record<string, number>>;
}

/**
 * The strategist's one change, verified, with the parent the director fixed (R13): the build notes' line, its change as
 * `kind`, `target` and `value`, its `predictions` by measure and set and its `text`, a member's; and `trained`, what
 * the iteration trains, which the notes' example does not show.
 */
export interface PreregistrationEvent {
  readonly event: 'preregistration';
  readonly at: string;
  readonly iteration: number;
  readonly parent: number;
  readonly kind: string;
  readonly target: string;
  readonly value: number | null;
  readonly actsOn: string | null;
  readonly predictions: Readonly<Record<string, 'up' | 'down' | 'same'>>;
  /**
   * A declared sweep (R3a), the lead's form (Answered 48): `over` `seed` or a recipe field, and each arm's value, in
   * the arms' order — the seeds 1 to n, or the field's values. A field sweep's `kind` is `recipe`, its `target` the
   * field; a seed sweep's are both `seed`; either's `value` is null, and `trained` is what every arm shares, the
   * parent's.
   */
  readonly sweep: { readonly over: string; readonly arms: number; readonly values: readonly number[] } | null;
  readonly text: string;
  readonly trained: Trained;
}

/**
 * The change a pre-registration names: for a field sweep (R3a, Answered 48), the field at the value of `arm`, the arm
 * its verdict names; for a seed sweep, none, since it changes nothing but chance. A change outside the vocabulary, a
 * sweep whose fields disagree, or a field sweep with no arm or one it has not, is a defect of the ledger, and throws.
 */
export function changeOfPreregistration(p: PreregistrationEvent, arm: number | null = null): Change | null {
  const defect = (why: string): never => {
    throw new Error(`the pre-registration of iteration ${String(p.iteration)}: ${why}`);
  };
  const { sweep } = p;
  if (sweep !== null && (sweep.arms !== sweep.values.length || p.value !== null))
    defect(`its sweep of ${String(sweep.arms)} arms gives ${String(sweep.values.length)} values and a value`);
  if (sweep?.over === 'seed')
    return p.kind === 'seed' && p.target === 'seed' ? null : defect('a seed sweep is kind and target seed');
  if (sweep !== null) {
    if (p.kind !== 'recipe' || p.target !== sweep.over)
      defect(`a sweep over ${sweep.over} is kind recipe, target ${sweep.over}`);
    if (arm === null || !Number.isInteger(arm) || arm < 0 || arm >= sweep.arms)
      defect(`its sweep has no arm ${String(arm)}`);
  }
  const value = sweep === null || arm === null ? p.value : (sweep.values[arm] as number);
  const made = changeOf(p.kind, p.target, value);
  return made.ok ? made.change : defect(made.message);
}

/**
 * A frozen set (R2): the sealed output of one `validate-evals` job, by its id, version, kind and item count, with the
 * sha256 the daemon recorded for its file in that job's `outputs`; `written` when the team wrote it (R31).
 */
export interface FrozenEvent {
  readonly event: 'frozen';
  readonly at: string;
  readonly set: string;
  readonly version: number;
  readonly kind: string;
  readonly items: number;
  readonly sha256: string;
  readonly job: string;
  readonly written: boolean;
}

/**
 * A job of a fixed block, at its terminal state: its numbers, when it gives any, and its hours. Before the first
 * iteration (iteration 0) a job names what it was of — `spec`, `rows`, `input`, a supplied set's id, or a frozen set's
 * key — and a reading at `parity` which of the three it is; `inspect` of `input/` records how many files it listed
 * (the plan's Answered 52, the lead's call under the owner's 2026-11-26 instruction).
 */
export interface JobEvent {
  readonly event: 'job';
  readonly at: string;
  readonly iteration: number;
  readonly block: string;
  readonly job: string;
  readonly state: string;
  readonly numbers?: Readonly<Record<string, number>>;
  readonly hours?: number;
  readonly of?: string;
  readonly reading?: number;
  readonly files?: number;
  /** A `score` job's: the sha256 of the transcripts the daemon sealed in its outputs (R34). */
  readonly transcriptsSha256?: string;
  /** A sweep's arm, from 0, for each job and reading of that arm (R3a; the plan's Answered 63). */
  readonly arm?: number;
  /** A `train` job's: the steps it trained and whether stopAfter bound them, read from its result (Status mtE). */
  readonly steps?: number;
  readonly stopAfterBound?: boolean;
}

/** The preparation's end (R28): every frozen set by key, the public datasets frozen, and those left out. */
interface PreparedEvent {
  readonly event: 'prepared';
  readonly at: string;
  readonly sets: readonly string[];
  readonly datasets: readonly unknown[];
  readonly leftOut: readonly unknown[];
}

/**
 * A run model served for one reading of one set (R33, R34): its name, base, file, server and template; the set's key
 * and which reading it is (the plan's Answered 52). A later one for the same reading voids the one before it.
 */
export interface ServedEvent {
  readonly event: 'served';
  readonly at: string;
  readonly iteration: number;
  readonly model: string;
  readonly base: string;
  readonly sha256: string;
  readonly server: number;
  readonly chatTemplateSha256: string;
  readonly arguments: string;
  readonly set?: string;
  readonly reading?: number;
  readonly arm?: number;
}

/** One chunk of a served reading's collection (R34): its positions, the calls sent again, and its seconds. */
interface CollectedEvent {
  readonly event: 'collected';
  readonly at: string;
  readonly iteration: number;
  readonly set: string;
  readonly chunk: number;
  readonly of: number;
  readonly from: number;
  readonly to: number;
  readonly retried: number;
  readonly seconds: number;
  readonly reading?: number;
  readonly arm?: number;
}

/** A reading's run model removed (R33's DELETE answered, or the model gone with the daemon's stop). */
interface RemovedEvent {
  readonly event: 'removed';
  readonly at: string;
  readonly iteration: number;
  readonly set: string;
  readonly reading: number;
  readonly model: string;
  readonly arm?: number;
}

/**
 * One file of the intake's record (R36): its path and sha256, the class, slot and reason code the intake proposed, and
 * the director's `applied` (where it went) or `unused` (its code) — the plan's Answered 70.
 */
export interface IntakeFile {
  readonly path: string;
  readonly sha256: string;
  readonly class: string;
  readonly slot: string | null;
  readonly reason: string;
  readonly applied?: string;
  readonly unused?: string;
}

/** The intake's proposal and what the director did with each file (R36), and each finding left out with its rule (R35). */
export interface IntakeEvent {
  readonly event: 'intake';
  readonly at: string;
  readonly files: readonly IntakeFile[];
  readonly rejected: readonly { readonly path: string; readonly index: number; readonly rule: string }[];
}

/** The notes screened (R14 (4)): each file, and whether it was given to a member, else the code it was withheld by. */
interface NotesEvent {
  readonly event: 'notes';
  readonly at: string;
  readonly files: readonly { readonly path: string; readonly given: boolean; readonly code?: string }[];
}

/** An iteration's standing, settled (R3c): `by` the iteration whose pre-registration settled it. */
interface StandingEvent {
  readonly event: 'standing';
  readonly at: string;
  readonly iteration: number;
  readonly standing: string;
  readonly by: number;
}

/** A gap the analyst or the defect-hunter named, and what came of it (R32). */
interface GapEvent {
  readonly event: 'gap';
  readonly at: string;
  readonly iteration: number;
  readonly by: string;
  readonly set: string;
  readonly outcome: string;
  readonly tried: number;
  readonly of: number;
}

/**
 * A model member's answer the director used, by its counts alone (the plan's Answered 54): which member, of which set
 * being written (its key) or of which iteration's rows (`rows`), in which round, the items it wrote or accepted, and
 * for a reviewer the items it refused. Every file named in the consult is the director's, so none is recorded (R14).
 */
export interface ConsultedEvent {
  readonly event: 'consulted';
  readonly at: string;
  readonly iteration: number;
  readonly member: string;
  readonly of: string;
  readonly round: number;
  readonly items: number;
  readonly refused: number | null;
}

/** One repository a dataset search answered (R20; the plan's Answered 44): the host's closed fields alone. */
interface FoundDataset {
  readonly id: string;
  readonly licences: readonly string[];
  readonly size: number | null;
  readonly downloads: number;
}

/**
 * One step of the preparation's public datasets (R20, R20a, R28 (4); the plan's Answered 68): a search the eval-builder
 * asked, with the host's answer or its refusal; a dataset it named, staged as an entry with its licence file or refused;
 * its `DONE`; a licence's reading by the eval-builder (its identifier and the clause it quoted, both null for
 * `unclear`) or the analyst (the identifier it confirms, null for a rejection); and the decision, the licence used or
 * the reason it was left out. No member's free text is kept: a query, a rejection's line.
 */
/**
 * One step of the defect-hunter's turn of an iteration (R7, R32; the plan's Answered 72): its choice, a lab script of
 * the channel's space on one iteration's job of a block (all null for `NONE`); the `lab` job that ran it, with its
 * numbers or the reason none were taken; and its pattern and gap, null for `NONE` or none, `withheld` when `screen`
 * matched a held-out item.
 */
export type HuntEvent = { readonly event: 'hunt'; readonly at: string; readonly iteration: number } & (
  | {
      readonly step: 'lab';
      readonly script: string | null;
      readonly block: string | null;
      readonly on: number | null;
      readonly job: string | null;
    }
  | {
      readonly step: 'ran';
      readonly job: string | null;
      readonly numbers: Readonly<Record<string, number>> | null;
      readonly reason: string | null;
    }
  | {
      readonly step: 'pattern';
      readonly pattern: string | null;
      readonly gap: string | null;
      readonly withheld: boolean;
    }
);

export type DatasetEvent = { readonly event: 'dataset'; readonly at: string } & (
  | { readonly step: 'search'; readonly results: readonly FoundDataset[]; readonly refused: string | null }
  | {
      readonly step: 'stage';
      readonly repo: string;
      readonly measure: string;
      readonly entry: string | null;
      readonly revision: string | null;
      readonly licenceFile: string | null;
      readonly refused: string | null;
    }
  | { readonly step: 'done' }
  | {
      readonly step: 'reading';
      readonly entry: string;
      readonly member: 'eval-builder' | 'analyst';
      readonly licence?: string | null;
      readonly clause?: string | null;
      readonly confirmed?: string | null;
    }
  | {
      readonly step: 'decided';
      readonly entry: string;
      readonly licence: string | null;
      readonly reason: string | null;
    }
);

/**
 * The run's result line (R3) and its best iteration; with the detail of the refusal or failure that ended it, as the
 * daemon gave it, when a job ended it (R6: a refusal for memory recorded with the scheduler's detail unchanged).
 */
interface ResultEvent {
  readonly event: 'result';
  readonly at: string;
  readonly result: string;
  readonly best: number;
  readonly detail?: string;
}

/**
 * What an iteration's measurements gave, as the director judged them with `stall.ts`; each number keyed
 * `<measure>@<set>.<version>`, e.g. `tool-gate.score@select.0` (the build notes' "The measures").
 */
export interface VerdictEvent {
  readonly event: 'verdict';
  readonly at: string;
  readonly iteration: number;
  readonly numbers: Readonly<Record<string, number>>;
  readonly met: readonly string[];
  readonly missed: readonly string[];
  readonly better: boolean;
  /** R3c (a) and (b): an effect with a key new to the run, and not the reverse of its parent's change. */
  readonly finding: {
    readonly id: string;
    readonly key: string;
    /** The number's key, `<measure>@<set>.<version>`. */
    readonly measure: string;
    readonly moved: number;
    readonly threshold: number;
  } | null;
  /** The analyst's account of the iteration, a member's text. */
  readonly cause: string;
  /** For a sweep, the arm whose numbers these are and whose files stand for the iteration (R3a, Answered 48). */
  readonly arm?: number;
  /**
   * R32: the analyst's `GAP` line, when the iteration missed an objective and the line was screened clear with its
   * cause (Answered 57); the gap step reads it before the next iteration.
   */
  readonly gap?: string;
  readonly wallClockHours: number;
  readonly gpuHours: number;
}

/**
 * Numbers taken on an iteration's kept files outside its own measuring: the base's medians (iteration 0) and, when a
 * set joins, the base's and the best's readings on it (R32), with the hours those readings took. A reading after the
 * first pre-registration is charged to the budget's hours (R32: "the hours of the base's and the best's readings count
 * against a budget's hours"); the base's medians at `parity`, before any iteration, are charged to nothing (R3c).
 */
interface ReadingEvent {
  readonly event: 'reading';
  readonly at: string;
  readonly iteration: number;
  readonly numbers: Readonly<Record<string, number>>;
  readonly wallClockHours: number;
  readonly gpuHours: number;
}

/**
 * A run that ended with a result R24 allows taken up again by its user's `continue`: the result it continues from.
 * The lead's call under the owner's 2026-11-26 instruction (the plan's Answered 47).
 */
interface ContinuedEvent {
  readonly event: 'continued';
  readonly at: string;
  readonly result: string;
}

/**
 * A job started (R4): its block, its id and the sha256 of the arguments it was started with, appended once the
 * scheduler answers its start, so that a step re-entered after a daemon's stop takes up the job its last line names
 * (`resume.ts`; the plan's Answered 55, the lead's call under the owner's 2026-11-26 instruction).
 */
export interface StartedEvent {
  readonly event: 'started';
  readonly at: string;
  readonly block: string;
  readonly job: string;
  readonly arguments: string;
}

/** A finding earlier work reached (R35): its id, its key and its source. It holds no number and no text. */
interface ImportedEvent {
  readonly event: 'imported';
  readonly at: string;
  readonly finding: {
    readonly id: string;
    readonly key: string;
    readonly source: { readonly path: string; readonly sha256: string };
  };
}

export type LedgerEvent =
  | LaunchEvent
  | ObjectiveEvent
  | ThresholdsEvent
  | PreregistrationEvent
  | VerdictEvent
  | ReadingEvent
  | ImportedEvent
  | FrozenEvent
  | JobEvent
  | StandingEvent
  | GapEvent
  | ResultEvent
  | ContinuedEvent
  | PreparedEvent
  | NotesEvent
  | IntakeEvent
  | ServedEvent
  | CollectedEvent
  | RemovedEvent
  | StartedEvent
  | ConsultedEvent
  | DatasetEvent
  | HuntEvent;

/** A check of one field's value. */
type Check = (value: unknown) => boolean;

/** An event's or an object's closed form: its required fields and its optional ones, each with its check. */
interface Form {
  readonly required: Readonly<Record<string, Check>>;
  readonly optional?: Readonly<Record<string, Check>>;
  /** Keys beyond these are not checked: only for an event whose form the notes do not give. */
  readonly open?: true;
}

type Json = Readonly<Record<string, unknown>>;

const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const str: Check = (v) => typeof v === 'string';
const num: Check = (v) => typeof v === 'number' && Number.isFinite(v);
const whole: Check = (v) => Number.isInteger(v) && (v as number) >= 0;
const bool: Check = (v) => typeof v === 'boolean';
const time: Check = (v) => typeof v === 'string' && Number.isFinite(Date.parse(v));
const orNull =
  (c: Check): Check =>
  (v) =>
    v === null || c(v);
const oneOf =
  (values: readonly unknown[]): Check =>
  (v) =>
    values.includes(v);
const listOf =
  (c: Check): Check =>
  (v) =>
    Array.isArray(v) && v.every((x) => c(x));
const recordOf =
  (c: Check): Check =>
  (v) =>
    isObject(v) && Object.values(v).every((x) => c(x));
const numbers = recordOf(num);
const strings = listOf(str);

/** The first problem of `value` against `form`, or null: a stray key, a missing field, or a field not of its form. */
function problemOf(value: unknown, form: Form): string | null {
  if (!isObject(value)) return ' is not an object';
  const optional = form.optional ?? {};
  const stray =
    form.open === true ? undefined : Object.keys(value).find((k) => !(k in form.required) && !(k in optional));
  if (stray !== undefined) return ` holds the key ${stray}, which it has not`;
  for (const [key, check] of Object.entries(form.required)) {
    if (!(key in value)) return ` has no ${key}`;
    if (!check(value[key])) return `'s ${key} is not of its form`;
  }
  const bad = Object.entries(optional).find(([key, check]) => key in value && !check(value[key]));
  return bad === undefined ? null : `'s ${bad[0]} is not of its form`;
}

const shape =
  (form: Form): Check =>
  (v) =>
    problemOf(v, form) === null;
const fields = (required: Readonly<Record<string, Check>>, optional?: Readonly<Record<string, Check>>): Form => {
  const all = { event: str, at: time, ...required };
  return optional === undefined ? { required: all } : { required: all, optional };
};

const limits = (keys: readonly string[]): Check =>
  orNull(shape({ required: Object.fromEntries(keys.map((k) => [k, orNull(whole)])) }));

/** A `dataset` event's form, by its step (Answered 68). */
/** A `hunt` event's form, by its step (Answered 72). */
const HUNT: Readonly<Record<string, Form>> = {
  lab: fields({
    iteration: whole,
    step: str,
    script: orNull(str),
    block: orNull(str),
    on: orNull(whole),
    job: orNull(str),
  }),
  ran: fields({ iteration: whole, step: str, job: orNull(str), numbers: orNull(numbers), reason: orNull(str) }),
  pattern: fields({ iteration: whole, step: str, pattern: orNull(str), gap: orNull(str), withheld: bool }),
};

const DATASET: Readonly<Record<string, Form>> = {
  search: fields({
    step: str,
    results: listOf(shape({ required: { id: str, licences: strings, size: orNull(whole), downloads: whole } })),
    refused: orNull(str),
  }),
  stage: fields({
    step: str,
    repo: str,
    measure: str,
    entry: orNull(str),
    revision: orNull(str),
    licenceFile: orNull(str),
    refused: orNull(str),
  }),
  done: fields({ step: str }),
  reading: fields(
    { step: str, entry: str, member: oneOf(['eval-builder', 'analyst']) },
    { licence: orNull(str), clause: orNull(str), confirmed: orNull(str) },
  ),
  decided: fields({ step: str, entry: str, licence: orNull(str), reason: orNull(str) }),
};

/** Every event of the ledger, each with its form. */
const READ: Readonly<Record<string, Form>> = {
  frozen: fields({ set: str, version: whole, kind: str, items: whole, sha256: str, job: str, written: bool }),
  launch: fields({
    spec: shape({ required: { sha256: str } }),
    stallIterations: whole,
    ceiling: limits(['days', 'iterations']),
    budget: limits(['iterations', 'wallClockHours', 'gpuHours']),
  }),
  objective: fields(
    {
      measure: str,
      set: str,
      version: whole,
      compare: oneOf(['above', 'at least', 'at most', 'within']),
      value: num,
      tolerance: orNull(num),
      threshold: num,
      from: (v) =>
        v === 'job' ||
        shape({ required: { update: numbers } })(v) ||
        shape({ required: { iteration: whole, gap: str } })(v),
    },
    { moved: bool, band: (v) => listOf(whole)(v) && (v as unknown[]).length === 2, bestOnIt: num },
  ),
  thresholds: fields({ values: numbers }),
  preregistration: fields({
    iteration: whole,
    parent: whole,
    kind: str,
    target: str,
    value: orNull(num),
    actsOn: orNull(str),
    predictions: recordOf(oneOf(['up', 'down', 'same'])),
    sweep: orNull(shape({ required: { over: str, arms: whole, values: listOf(num) } })),
    text: str,
    trained: shape({
      required: {
        recipe: shape({ required: Object.fromEntries(RECIPE_FIELDS.map((k) => [k, num])) }),
        weights: oneOf(WEIGHTS),
      },
      optional: { seed: whole },
    }),
  }),
  verdict: fields(
    {
      iteration: whole,
      numbers,
      met: strings,
      missed: strings,
      better: bool,
      finding: orNull(shape({ required: { id: str, key: str, measure: str, moved: num, threshold: num } })),
      cause: str,
      wallClockHours: num,
      gpuHours: num,
    },
    { arm: whole, gap: str },
  ),
  reading: fields({ iteration: whole, numbers, wallClockHours: num, gpuHours: num }),
  imported: fields({
    finding: shape({
      required: { id: str, key: str, source: shape({ required: { path: str, sha256: str } }) },
    }),
  }),
  job: fields(
    { iteration: whole, block: str, job: str, state: str },
    {
      numbers,
      hours: num,
      transcriptsSha256: str,
      of: str,
      reading: whole,
      files: whole,
      arm: whole,
      steps: whole,
      stopAfterBound: bool,
    },
  ),
  standing: fields({
    iteration: whole,
    standing: oneOf(['better', 'informative', 'pending', 'counted']),
    by: whole,
  }),
  gap: fields({
    iteration: whole,
    by: oneOf(['analyst', 'defect-hunter']),
    set: str,
    outcome: str,
    tried: whole,
    of: whole,
  }),
  result: fields({ result: str, best: whole }, { detail: str }),
  continued: fields({ result: str }),
  started: fields({ block: str, job: str, arguments: str }),
  prepared: fields({ sets: strings, datasets: listOf(() => true), leftOut: listOf(() => true) }),
  notes: fields({
    files: listOf(shape({ required: { path: str, given: bool }, optional: { code: str } })),
  }),
  served: fields(
    { iteration: whole, model: str, base: str, sha256: str, server: whole, chatTemplateSha256: str, arguments: str },
    { set: str, reading: whole, arm: whole },
  ),
  collected: fields(
    { iteration: whole, set: str, chunk: whole, of: whole, from: whole, to: whole, retried: whole, seconds: num },
    { reading: whole, arm: whole },
  ),
  removed: fields({ iteration: whole, set: str, reading: whole, model: str }, { arm: whole }),
  consulted: fields({ iteration: whole, member: str, of: str, round: whole, items: whole, refused: orNull(whole) }),
  // Answered 70: each file applied somewhere or unused with its code, never both.
  intake: fields({
    files: listOf(
      (v) =>
        shape({
          required: { path: str, sha256: str, class: str, slot: orNull(str), reason: str },
          optional: { applied: str, unused: str },
        })(v) &&
        isObject(v) &&
        'applied' in v !== 'unused' in v,
    ),
    rejected: listOf(shape({ required: { path: str, index: whole, rule: str } })),
  }),
};

/** The run's result when it has ended: its last `result` event with no `continued` after it (R24); else null. */
export function endedWith(events: readonly LedgerEvent[]): Extract<LedgerEvent, { event: 'result' }> | null {
  const last = events.findLast((e) => e.event === 'result' || e.event === 'continued');
  return last?.event === 'result' ? last : null;
}

/** The message an imported record carrying anything but its key and source is refused with (R35, A38). */
export const NOT_A_MEASUREMENT = 'an imported finding is not a measurement';

/** One line of the ledger, as it is appended. */
export function ledgerLine(event: LedgerEvent): string {
  return `${JSON.stringify(event)}\n`;
}

/** Whether an imported line holds a key beyond its id, key and source, at any depth: a number carried in (R35). */
function carriesMore(line: Json): boolean {
  const finding = line.finding;
  const source = isObject(finding) ? finding.source : undefined;
  const beyond = (v: unknown, keys: readonly string[]): boolean =>
    isObject(v) && Object.keys(v).some((k) => !keys.includes(k));
  return (
    beyond(line, ['event', 'at', 'finding']) ||
    beyond(finding, ['id', 'key', 'source']) ||
    beyond(source, ['path', 'sha256'])
  );
}

function lineOf(raw: string, n: number): Json {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`ledger line ${String(n)}: not JSON (${(error as Error).message})`, { cause: error });
  }
  if (!isObject(parsed)) throw new Error(`ledger line ${String(n)}: not an object`);
  return parsed;
}

/** One line, checked against its event's form. */
function eventOf(raw: string, n: number): LedgerEvent {
  const line = lineOf(raw, n);
  const name = line.event;
  const stepped = name === 'dataset' || name === 'hunt' ? { dataset: DATASET, hunt: HUNT }[name] : null;
  const key = stepped === null ? name : line.step;
  const form = typeof key === 'string' ? (stepped ?? READ)[key] : undefined;
  if (form === undefined)
    throw new Error(
      stepped === null
        ? `ledger line ${String(n)}: ${JSON.stringify(name)} is no event of the ledger`
        : `ledger line ${String(n)}: ${JSON.stringify(line.step)} is no step of a ${String(name)} event`,
    );
  if (name === 'imported' && carriesMore(line)) throw new Error(`ledger line ${String(n)}: ${NOT_A_MEASUREMENT}`);
  const problem = problemOf(line, form);
  if (problem !== null) throw new Error(`ledger line ${String(n)}: the ${String(name)} event${problem}`);
  if (name === 'result' || name === 'continued') {
    const fault = resultLineFault(line.result as string);
    if (fault !== null)
      throw new Error(
        `ledger line ${String(n)}: result ${JSON.stringify(line.result)} is not a result line of R3 (${fault})`,
      );
  }
  return line as unknown as LedgerEvent;
}

/** The most characters of a job's failure that `stopped: block <name> failed (…)` quotes (R3). */
const FAILURE_QUOTED = 200;

/** A block's or a member's name in a result line: `import-rows`, `defect-hunter`. */
const NAME = '[a-z][a-z0-9-]*';

/** A detail in parentheses: one line, not empty. */
const DETAIL = '[^\\n]+';

/**
 * A block's failure line, its quoted failure captured: matches "stopped: block import-rows failed (result: it
 * imported 0 rows)", not "stopped: block Train failed (gone)" nor "stopped: block fuse failed ()".
 */
const BLOCK_FAILED = new RegExp(`^stopped: block ${NAME} failed \\((${DETAIL})\\)$`);

/**
 * R3's lines, each a whole-line pattern, so no other text ever ends a run. A detail is one line; a block's quoted
 * failure is checked for its length apart, so its refusal can say so. In order:
 * - "release candidate", not "release candidate.";
 * - "objectives not met: stalled" or "… ceiling", not "… stalled; best iteration 2";
 * - "objectives not met: budget (GPU hours)", not "… budget (days)";
 * - "stopped: leak" and the four other bare stops, not "stopped: something else";
 * - "stopped: parity (530 tensors against 531)", not "stopped: parity ()" nor a detail holding a newline;
 * - a block's failure, as `BLOCK_FAILED`;
 * - "stopped: time (score)", not "stopped: time ()";
 * - "stopped: consult defect-hunter (timeout)", not "stopped: consult strategist (late)";
 * - "stopped: release check (loop-gate.stop.share)" or "… (chat template)", not "stopped: release check ()".
 */
const RESULT_FORMS: readonly RegExp[] = [
  /^release candidate$/,
  /^objectives not met: (stalled|ceiling)$/,
  /^objectives not met: budget \((iterations|wall-clock hours|GPU hours)\)$/,
  /^stopped: (specification changed|held-out set changed|leak|memory|insufficient resources)$/,
  new RegExp(`^stopped: (preparation|parity) \\(${DETAIL}\\)$`),
  BLOCK_FAILED,
  new RegExp(`^stopped: time \\(${NAME}\\)$`),
  new RegExp(`^stopped: consult ${NAME} \\((malformed|timeout)\\)$`),
  /^stopped: release check \((chat template|[a-z][a-z0-9.-]*)\)$/,
];

/** Why `line` is not one of R3's result lines, or null when it is one. */
export function resultLineFault(line: string): string | null {
  if (line === '') return 'is empty';
  if (!RESULT_FORMS.some((form) => form.test(line))) return 'is none of its forms';
  const quoted = BLOCK_FAILED.exec(line)?.[1];
  if (quoted !== undefined && quoted.length > FAILURE_QUOTED)
    return `quotes a failure of ${String(quoted.length)} characters, past ${String(FAILURE_QUOTED)}`;
  return null;
}

/** `text` as one line: each run of whitespace holding a line break made one space, so a detail fits R3's forms. */
export function oneLine(text: string): string {
  // Splits on each run of line breaks: "a\r\n  b" gives "a" and "  b"; "a b" is left whole.
  const parts = text.split(/[\r\n]+/);
  return parts.length === 1 ? text : parts.map((part) => part.trim()).join(' ');
}

/** `stopped: block <name> failed (<why>)`, `why` made one line and cut to the 200 characters R3 quotes. */
export function blockFailedLine(block: string, why: string): string {
  return `stopped: block ${block} failed (${oneLine(why).slice(0, FAILURE_QUOTED)})`;
}

/** The ledger's events, in order; every line checked against its event's form, and a fault throws. */
export function parseLedger(text: string): readonly LedgerEvent[] {
  return text.split('\n').flatMap((raw, index) => (raw === '' ? [] : [eventOf(raw, index + 1)]));
}
