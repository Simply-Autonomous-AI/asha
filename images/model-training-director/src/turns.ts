// The director's turns (docs/plans/archive/model-training-team.md R2, R3, R4, R10, R13, R25, R27, R28; its build notes "The
// director"): each delivery does one step and hands the director its next with `continueWith`, having appended the
// step's event to the ledger — one job from its start to its terminal state, or one consult, whose answer comes back as
// a later delivery, a gather. Resuming is reading the ledger: the step is the first with no event. The turns' state
// between deliveries is the ledger alone; a consult's ask opens with a tag line naming its step and its try, so that a
// gather is matched to the step it answers. The readings this file makes where the notes are silent are the plan's
// Answered 51, 52, 54, 56 and 57, the lead's calls under the owner's 2026-11-26 instruction.
//
// Built here: the launch (unit 1: the specification's `inspect`, R1's refusal, the launch line, `resume(true)`, the
// inspects of the rows, of each supplied set and of `input/`); the rows and their review (unit 2), `leak` and the
// notes' `screen`; the preparation's supplied sets, its updates and its written sets (unit 3, `writing.ts`); `parity`, its quantise, the readings — an `mlx` set's
// `measure`, a `served` set's serve, collection in chunks, `score`, removal and `defects` (R33, R34, R15) — and the
// base's medians, thresholds and objectives (unit 4); an iteration's start (R2's check), its pre-registration (R13, through
// `consultStep`), sized first (R25), its `train`, `fuse` and `quantise` jobs, its readings of each set in force, the
// data steps (`datasteps.ts`: the change's line screened, the parent's rows exported, the curator and the reviewer,
// `import-rows`, `review-data` and `leak`), the analyst's cause and gap `screen`ed and its verdict with the report (`analyst.ts`), a new set written
// for its gap, read by the base and the best and joined as an objective, or recorded not measured (R32, `gaps.ts`),
// and the discards of R27 when an iteration
// is settled (unit 5); the release (unit 6, `release.ts` and `release-turns.ts`); the run's result (unit 7); and, for
// every job once launched, its `started` line, so that a step re-entered after a daemon's stop takes up its job (R4,
// `resume.ts`; Answered 55); and a sweep's arms, each trained, fused, quantised and read in turn, the arm that
// stands for the sweep its verdict's (R3a, Answered 63); and the intake (unit 1, R35, R36; `intake-steps.ts`, Answered
// 70): its consult, each file judged by its class, the `intake` event and the imported findings before anything is
// frozen, and its places given to `import-rows`, `validate-evals` and the notes' `screen`, its texts — an update's
// instruction, a target's three texts, a gap's own — read from their copies and joined (Answered 76), its branding
// given to `card` (Answered 77), and the screened notes given to the strategist and the analyst (Answered 78). The
// preparation's public datasets are `public.ts`'s steps (R28 (4), Answered 68).

import type { AgentDatasets, ModelClient } from '../../../src/agent-sdk/index.js';

import { argumentsOf, givenOf, type ArgumentValue } from './arguments.js';
import {
  failureLine,
  readResult,
  rowsFault,
  templateFault,
  tensorFault,
  type Block,
  type BlockResult,
} from './blocks.js';
import { checkSetFile, collectChunk, parseFrozenSet, reentry, servedKind, transcriptsText } from './collect.js';
import { consultStep, type ConsultStep, type ConsultTry, type FormRead } from './consults.js';
import {
  directorBoundMs,
  discardsOf,
  labNumbers,
  parseStrategist,
  readingPosts,
  runBlock,
  verifyChange,
  verifySweep,
  type DoneJob,
  type JobClient,
  type JobRefusal,
  type JobView,
} from './director.js';
import {
  changeOfPreregistration,
  endedWith,
  type FrozenEvent,
  type JobEvent,
  type LedgerEvent,
  type PreregistrationEvent,
  type ServedEvent,
  type VerdictEvent,
  blockFailedLine,
  oneLine,
  resultLineFault,
} from './ledger.js';
import { inJob, keyOf, PARITY_READINGS, parityInForce, preludeJobs, preludeStep, type PreludeStep } from './prelude.js';
import { noProfileRefusal, type Profile } from './profile.js';
import { baselineEvents, tooEasy } from './baseline.js';
import { readingJob, readingStep, transcriptsName, type ReadingStep } from './readings.js';
import { importedLine, type FileClass } from './intake.js';
import {
  acceptedOf,
  INPUT_CHANGED,
  INTAKE,
  intakeAsk,
  intakeContext,
  intakeEventOf,
  importedEvents,
  intakeOf,
  joinPlace,
  judgeEnd,
  judgeOf,
  judgesOf,
  judgeStart,
  LISTING,
  nextJudge,
  parseIntakeAnswer,
  parseListing,
  placeArguments,
  placeOf,
  readProposal,
  readsCopy,
  unreadCode,
  type Accepted,
  type Listed,
} from './intake-steps.js';
import { frozenSets, inForceOf, iterationStartFault, readingsAt, type SetReading } from './sets.js';
import { parseSpec, type Spec } from './spec.js';
import {
  bestIteration,
  keyBound,
  thresholdOf,
  objectivesInForce,
  parentOf,
  runEnd,
  standings,
  type Standing,
} from './stall.js';
import { NO_CEILING, renderReport } from './report.js';
import {
  adaptOf,
  decide,
  LICENCE_TEXT_MAX_BYTES,
  licenceAsk,
  licenceCopy,
  licenceFileOf,
  licenceOf,
  licenceWrite,
  parseCheck,
  parseReading,
  parseSelection,
  preparedDatasets,
  publicStep,
  refusalText,
  selectionAsk,
  stagedFolder,
  stagedWithLicence,
  type LicenceMember,
  type PublicStep,
} from './public.js';
import { parseAnalyst, verdictOf } from './analyst.js';
import type { Change, Trained } from './vocabulary.js';
import type { Compatible } from './card-prose.js';
import { candidateOf, RELEASE_READING } from './release.js';
import { releaseTurn, type ReleaseKit } from './release-turns.js';
import { argumentsDigest, openStart, recording } from './resume.js';
import {
  draftedItems,
  draftName,
  evalPath,
  parseReviewer,
  parseWriter,
  refusalsName,
  reviewerAsk,
  workingName,
  writerAsk,
  WRITTEN_VERSION,
  writtenKey,
  type EvalAnswer,
  type EvalMember,
  type Round,
  type SetToWrite,
  type WritingStep,
} from './writing.js';
import { BASE_READINGS, GAP_MEASURE, gapLine, gapsTried, gapStep, type GapStep } from './gaps.js';
import {
  HUNTER,
  huntStep,
  labAsk,
  measuringJobs,
  numbersFile,
  numbersName,
  ONE_AN_ITERATION,
  parseLab,
  parsePattern,
  patternAsk,
  SCRIPT_MAX_BYTES,
  type HuntStep,
  type MeasuredResult,
} from './hunt.js';
import {
  changeLine,
  curatedRows,
  curatorAsk,
  curatorFile,
  dataRefusals,
  dataReviewerAsk,
  dataStep,
  operationOf,
  parseCurator,
  parseDataReviewer,
  SCREENED_CLEAR,
  SCREENED_WITHHELD,
  trainPath,
  workingRows,
  type DataAnswer,
  type DataMember,
  type DataRound,
  type DataStep,
} from './datasteps.js';

/** What the turns do through the SDK and the channel's space: injected, so that a test holds every call. */
export interface TurnPorts {
  readonly jobs: JobClient;
  /** The time in ms (for the director's bounds) and as ISO 8601 (for the ledger's `at`). */
  readonly clock: () => number;
  /** `/channel/ledger.jsonl` as its events, none before a run. */
  readonly events: () => Promise<readonly LedgerEvent[]>;
  /** Appends one event to `/channel/ledger.jsonl` (R17), its line alone. */
  readonly append: (event: LedgerEvent) => Promise<void>;
  /** Writes `text` as the file `name` of the channel's space; its `/channel/…` path. */
  readonly writeText: (name: string, text: string) => Promise<string>;
  /** Writes `report.html` (R17) in the channel's space. */
  readonly report: (html: string) => Promise<void>;
  /**
   * Writes what iteration `iteration` trains — a sweep's arm `arm`, from 0 — as its recipe file in the channel's space;
   * its `/channel/…` path.
   */
  readonly writeRecipe: (iteration: number, trained: Trained, arm?: number) => Promise<string>;
  /** Opens a consult of `member` from the delivery in hand; a refusal is data (R3's `insufficient_resources`). */
  readonly consult: (
    member: string,
    text: string,
  ) => Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }>;
  readonly continueWith: (text: string) => Promise<void>;
  readonly resume: (on: boolean) => Promise<void>;
  /** `context.size` (R25): the units still to do, by name. */
  readonly size: (units: Readonly<Record<string, number>>) => Promise<void>;
  /** The specification `inspect` job `job` sealed, collected and read as JSON (R2); never a file of the job folder. */
  readonly readSpec: (job: string) => Promise<unknown>;
  /**
   * The text of a file the specification names (`path`, of the job folder), as the specification's `inspect` job `job`
   * sealed it with the specification (the notes' blocks table); never a file of the job folder read directly (R2).
   */
  readonly specFile: (job: string, path: string) => Promise<string>;
  /** Writes `text` as the file `name` of a space the director is a member of but `measure` (R29). */
  readonly writeSpace: (space: 'eval' | 'train' | 'intake', name: string, text: string) => Promise<void>;
  /** R20's routes (`context.datasets`): a search of the dataset host, and a stage into the data folder's `run/`. */
  readonly datasets: Pick<AgentDatasets, 'search' | 'stage'>;
  /** The text of the file `name` of the space `intake`, which the intake wrote (R36); null when it holds none. */
  readonly readSpace: (space: 'intake', name: string) => Promise<string | null>;
  /** R33's routes: a run model served, or removed. */
  readonly runModels: {
    readonly post: (body: RunModelRequest) => Promise<RunModelServed | RouteRefusal>;
    readonly delete: (model: string) => Promise<{ readonly ok: true } | RouteRefusal>;
  };
  /** The gateway, for a served reading's measurement calls (R34). */
  readonly gateway: ModelClient;
  /** The space `measure`, which the director alone mounts (R29): a frozen set's copy and a reading's transcripts. */
  readonly measure: {
    readonly read: (name: string) => Promise<Uint8Array>;
    readonly readText: (name: string) => Promise<string>;
    readonly write: (name: string, text: string) => Promise<void>;
    readonly remove: (name: string) => Promise<void>;
  };
  /** An output in the run's conversation. */
  readonly say: (text: string) => Promise<void>;
  /** The text of the file `name` of the channel's space, which a member wrote (the release-engineer's prose, R18). */
  readonly readText: (name: string) => Promise<string>;
  /** An output in the run's conversation with files of the channel's space (the card's, R18). */
  readonly post: (text: string, files: readonly string[]) => Promise<void>;
  /**
   * R14 (2): the channel's shared space around a consult of a member of a space. `mark` records its files, under the
   * consult's tag line, where no member can write (the space `measure`); `sweep`, for the gather of that same tag,
   * removes every file not in that record and names them, in path order; null when no record is of that tag.
   */
  readonly shared: {
    readonly mark: (tag: string) => Promise<void>;
    readonly sweep: (tag: string) => Promise<readonly string[] | null>;
  };
}

/**
 * The members of a space but the director (R29: this pack's `train`, `eval` and `intake`), after whose every consult
 * the director sweeps the channel's shared space (R14 (2)).
 */
const SPACE_MEMBERS: ReadonlySet<string> = new Set([
  'data-curator',
  'data-reviewer',
  'eval-writer',
  'eval-reviewer',
  'intake',
]);

/** What a run is, fixed at its launch: the pack, its base and its profile, and the commands' resumability. */
export interface RunFacts {
  readonly module: string;
  readonly profile: Profile;
  /** The pack's base profiles' ids, the enum a `base` argument is checked against. */
  readonly profiles: readonly string[];
  readonly resumable: (block: Block) => boolean;
  /** The `train` block's default recipe and weights, iteration 0's (step 4). */
  readonly defaults: Trained;
  /** The director's recipe's `chatTimeoutMs`, which sizes a served reading's chunks (R25, R34). */
  readonly chatTimeoutMs: number;
  /** The `servedAs` entry's `serve.residentPeakGiB`, which R33's request repeats. */
  readonly servedPeakGiB: number;
  /** The base's licence, and `licences/compatible.json`, which the card's licence pairs are checked against (R18). */
  readonly baseLicence: string;
  readonly compatible: Compatible;
}

/** R33's request (`src/daemon/run-models/index.ts` `RunModelRequest`). */
interface RunModelRequest {
  readonly job: string;
  readonly path: string;
  readonly sha256: string;
  readonly size: number;
  readonly base: string;
  readonly peakGiB: number;
  readonly chatTemplateSha256: string;
}

/** R33's POST served: the run model's name and its server's start. */
interface RunModelServed {
  readonly ok: true;
  readonly model: string;
  readonly server: number;
}

/** A route's refusal, as data. */
interface RouteRefusal {
  readonly ok: false;
  readonly reason: string;
  readonly detail: string;
}

/** One delivery as the turns take it: a hand-off to the next step, or a gather answering a consult. */
export type TurnInput =
  { readonly kind: 'next' } | { readonly kind: 'gather'; readonly tag: string; readonly tried: ConsultTry };

/** The self-delivery that hands the director its next step. */
export const NEXT = 'next step';
/** The specification as the blocks that read it name it, under the root `job` (R21). */
export const SPEC_TARGET = '/roots/job/spec.json';
/**
 * The job folder, which `inspect` is given as `spec` to seal the specification and every file it names (Answered 81):
 * a job's `in/` holds only the paths its arguments name.
 */
const JOB_FOLDER = '/roots/job';
/**
 * Where the specification's `inspect` also writes the specification and the files it names, a folder of the space
 * `measure`, which the director alone mounts (R29), and which a collect of that job copies (Answered 83): a collect
 * copies a job's write paths and nothing else of its sealed output (resource-scheduler R29).
 */
const SPEC_COPY = 'space:measure/spec';

/**
 * A consult's tag line, `training iteration <n> <member> try <1 or 2>`: "training iteration 3 strategist try 2" gives
 * "3", "strategist" and "2"; not "training iteration 3 strategist try 3". Tester:
 * https://regex101.com/?regex=%5Etraining%20iteration%20(%5Cd%2B)%20(%5Ba-z%5D%5Ba-z-%5D*)%20try%20(%5B12%5D)%24&testString=training%20iteration%203%20strategist%20try%202%0Atraining%20iteration%203%20strategist%20try%203
 */
const TAG = /^training iteration (\d+) ([a-z][a-z-]*) try ([12])$/;

/** R3's bound on a quoted detail, which a lab's reason in the ledger keeps to. */
const LAB_REASON_CHARS = 200;

/** The member who chooses the public datasets and reads their licences first (R20, R20a). */
const BUILDER = 'eval-builder';

/** A consult's try: its first, or the one more R3 allows. */
export type Attempt = 1 | 2;
const FIRST: Attempt = 1;
const SECOND: Attempt = 2;
const MS_PER_HOUR = 3_600_000;

export const tagOf = (iteration: number, member: string, attempt: Attempt): string =>
  `training iteration ${String(iteration)} ${member} try ${String(attempt)}`;

const isRefusal = (v: object): v is JobRefusal => 'ok' in v && v.ok === false;

/** The step an iteration is at, read from the ledger (R4: the first with no event). */
type IterationStep = 'inspect' | 'strategist' | 'data' | 'train' | 'fuse' | 'quantise' | 'readings' | 'analyst';

/** Iteration `iteration`'s job events; with `arm`, a sweep's arm's alone (Answered 63). */
const jobEvents = (events: readonly LedgerEvent[], iteration: number, arm?: number) =>
  events.filter(
    (e): e is Extract<LedgerEvent, { event: 'job' }> =>
      e.event === 'job' && e.iteration === iteration && (arm === undefined || e.arm === arm),
  );

/** Which reading of which set, at which iteration, of which arm when one is given. */
const readingOf = (iteration: number, set: string, reading: number, arm: number | undefined): ReadingOf =>
  arm === undefined ? { iteration, set, reading } : { iteration, set, reading, arm };

/** The arm that stands for sweep iteration `i`, its verdict's (Answered 48); `undefined` before it or for one change. */
const standingArm = (events: readonly LedgerEvent[], i: number): number | undefined =>
  events.find((e): e is VerdictEvent => e.event === 'verdict' && e.iteration === i)?.arm;

/** What arm `arm` of `p` trains (Answered 63): a field sweep's field at its value, a seed sweep's seed; else `p`'s. */
function armTrained(p: PreregistrationEvent, arm: number | undefined): Trained {
  if (p.sweep === null || arm === undefined) return p.trained;
  const value = p.sweep.values[arm];
  if (value === undefined) throw new Error(`iteration ${String(p.iteration)}'s sweep has no arm ${String(arm)}`);
  return p.sweep.over === 'seed'
    ? { ...p.trained, seed: value }
    : { ...p.trained, recipe: { ...p.trained.recipe, [p.sweep.over]: value } };
}

const preregOf = (events: readonly LedgerEvent[], iteration: number): PreregistrationEvent | undefined =>
  events.find((e): e is PreregistrationEvent => e.event === 'preregistration' && e.iteration === iteration);

/** The iteration under way: the last pre-registered with no verdict, else the one after the last verdict, from 1. */
function currentIteration(events: readonly LedgerEvent[]): number {
  const verdicts = events.flatMap((e) => (e.event === 'verdict' ? [e.iteration] : []));
  return verdicts.length === 0 ? 1 : Math.max(...verdicts) + 1;
}

/** Where one arm of iteration `n` is — `undefined` for an iteration of one change: its train, fuse, quantise and readings. */
function armStep(
  events: readonly LedgerEvent[],
  n: number,
  arm: number | undefined,
  chatTimeoutMs: number,
): IterationStep | null {
  const blocks = new Set(jobEvents(events, n, arm).map((e) => e.block));
  if (!blocks.has('train')) return 'train';
  if (!blocks.has('fuse')) return 'fuse';
  if (!blocks.has('quantise')) return 'quantise';
  return iterationReading(events, n, chatTimeoutMs, arm) === null ? null : 'readings';
}

/** The arms of iteration `n`'s pre-registration: a sweep's 0 to arms − 1 (Answered 63), else the one, `undefined`. */
function armsOfPrereg(p: PreregistrationEvent): readonly (number | undefined)[] {
  return p.sweep === null ? [undefined] : Array.from({ length: p.sweep.arms }, (_, arm) => arm);
}

/**
 * The arm iteration `n` is at (R4, Answered 63): the first whose train, fuse, quantise or readings are not all
 * recorded, its arms in order; `undefined` for an iteration of one change, or once every arm is done.
 */
function armAt(events: readonly LedgerEvent[], n: number, chatTimeoutMs: number): number | undefined {
  const p = preregOf(events, n);
  if (p === undefined) return undefined;
  return armsOfPrereg(p).find((arm) => armStep(events, n, arm, chatTimeoutMs) !== null);
}

/** Where iteration `n` is (R4): the first of its steps with no event in the ledger; a sweep's arms one after another. */
export function iterationStep(events: readonly LedgerEvent[], n: number, chatTimeoutMs: number): IterationStep {
  const blocks = new Set(jobEvents(events, n).map((e) => e.block));
  if (!blocks.has('inspect')) return 'inspect';
  const prereg = preregOf(events, n);
  if (prereg === undefined) return 'strategist';
  if (prereg.kind === 'data' && !blocks.has('leak')) return 'data';
  for (const arm of armsOfPrereg(prereg)) {
    const step = armStep(events, n, arm, chatTimeoutMs);
    if (step !== null) return step;
  }
  return 'analyst';
}

/**
 * The next step of iteration `n`'s readings — of a sweep's arm `arm` — each set in force once (R16), its steps in
 * order (R34); null when done.
 */
function iterationReading(
  events: readonly LedgerEvent[],
  n: number,
  chatTimeoutMs: number,
  arm: number | undefined,
): {
  readonly set: SetReading;
  readonly frozen: FrozenEvent;
  readonly reading: number;
  readonly arm?: number;
  readonly at: ReadingStep;
} | null {
  const frozen = frozenSets(events);
  const steps = readingsAt('iteration', frozen, inForceOf(events)).flatMap((set) => {
    const of = frozen.find((f) => keyOf(f) === set.set) as FrozenEvent;
    const at = readingStep(events, readingOf(n, set.set, 1, arm), set, of.items, chatTimeoutMs);
    return at === null ? [] : [{ set, frozen: of, reading: 1, ...(arm === undefined ? {} : { arm }), at }];
  });
  return steps[0] ?? null;
}

/** What iteration `i` trained: the `train` block's defaults for the base, else its pre-registration's. */
function trainedOf(events: readonly LedgerEvent[], i: number, facts: RunFacts): Trained {
  if (i === 0) return facts.defaults;
  const p = preregOf(events, i);
  if (p === undefined) throw new Error(`iteration ${String(i)} has no pre-registration`);
  return armTrained(p, standingArm(events, i));
}

/** What `change` trains on `parent`: a recipe field or the weights changed, a data change the parent's own. */
function applied(change: Change, parent: Trained): Trained {
  if (change.kind === 'recipe') return { ...parent, recipe: { ...parent.recipe, [change.target]: change.value } };
  if (change.kind === 'weights') return { ...parent, weights: change.target };
  return parent;
}

/** The `import-rows` job whose set iteration `i` trains: its own for a data change, else its parent's, down to 0's. */
function setJobOf(events: readonly LedgerEvent[], i: number): string {
  const own = jobEvents(events, i).find((e) => e.block === 'import-rows');
  if (own !== undefined) return own.job;
  if (i === 0) throw new Error('the ledger has no import-rows job of iteration 0');
  const p = preregOf(events, i);
  if (p === undefined) throw new Error(`iteration ${String(i)} has no pre-registration`);
  return setJobOf(events, p.parent);
}

/**
 * The job event of `block` in iteration `i`, which an earlier step appended: of a sweep's arm `arm`, or, with none
 * given, of the arm that stands for the sweep (Answered 63); an iteration of one change has no arm.
 */
function jobOf(events: readonly LedgerEvent[], i: number, block: Block, arm = standingArm(events, i)): string {
  const e = events.find(
    (x): x is JobEvent => x.event === 'job' && x.iteration === i && x.block === block && x.arm === arm,
  );
  if (e === undefined) throw new Error(`iteration ${String(i)} has no ${block} job`);
  return e.job;
}

/**
 * Whether the run was continued from `stopped: time (<block>)` and no job of `block` has ended since: that job starts
 * again with the manifest's bound alone (R3b, R24).
 */
function boundLifted(events: readonly LedgerEvent[], block: Block): boolean {
  const at = events.findLastIndex((e) => e.event === 'continued');
  const from = events[at];
  if (from?.event !== 'continued' || from.result !== `stopped: time (${block})`) return false;
  return !events.slice(at + 1).some((e) => e.event === 'job' && e.block === block);
}

/** The ms a job took, from its view's start and end. */
const msOf = (view: JobView): number => Date.parse(view.endedAt ?? view.startedAt) - Date.parse(view.startedAt);

/** A file of notes the `notes` event gave, and its text. */
interface GivenNotes {
  readonly path: string;
  readonly text: string;
}

/** R36: the notes are given to the strategist and the analyst at most this many bytes in all (Answered 78). */
const NOTES_MOST = 65_536;
/** The code of a screened file of notes past that bound, or with no copy to give (Answered 78). */
const PAST_NOTES_BOUND = 'past-the-notes-bound';

/**
 * The notes in an ask (R36, Answered 78): each given file, in path order, under a line naming it, its text whole but
 * for the line breaks that end it.
 */
const notesLines = (notes: readonly GivenNotes[]): readonly string[] =>
  notes.flatMap((n) => [
    `notes ${n.path}, screened against every held-out set; ${INFLUENCE_UNITS}:`,
    shapeNamed(n.text),
  ]);

/**
 * The strategist's answer forms, every one, as a re-ask gives them (Status mtF: run 10's seed sweep was written out of
 * its form twice, the re-ask having named the fault and not the form); each `<…>` a placeholder, never a value.
 */
const CAUSE_FORM = 'CAUSE <n>: "<the words of iteration n\'s cause>"; <why the change does not repeat what it blames>';
const ANSWER_FORMS: readonly string[] = [
  'CHANGE <kind> <target> [= <value>, for a recipe field] [ON <finding id>]',
  "or, in that line's place and on a line of its own: SWEEP seed <number of arms> [ON <finding id>], or SWEEP " +
    '<recipe field> <v1>,<v2>,… [ON <finding id>]',
  'PREDICT <measure>@<set> <up, down or same>, one line for each objective above',
  '<one line of reason>',
];

/**
 * A row-influence figure's units, the `influence` block's and the Pico V3 tool's it is made from (blocks/influence.py):
 * the blind review of after-6 (2026-12-02, Status mtB) read +10.25 and +0.59 as of one scale with no unit given.
 */
const INFLUENCE_UNITS =
  "a row-influence figure in it is first order, -(grad loss(row) · grad metric) over the adapter's weights, the " +
  'metric a mean log probability, so a change per unit step, scaled by no learning rate';

/**
 * A note's words for a shape of row, each followed by the vocabulary's name for it (Status mtB). Text and no call is
 * the influence block's `text` group, which pools both answer shapes (blocks/influence.py `target_shape`), so its
 * figure is given as theirs together and never as one shape's (Status mtF: run 10's two `answer-at-start` misses each
 * took the pooled stop figure as that shape's). The note's own words are kept.
 */
const SHAPE_WORDS: readonly (readonly [RegExp, string])[] = [
  [/\btext then a call\b/g, '`text-and-call`'],
  [/\bcall alone\b/g, '`call`'],
  [
    /\btext alone\b/g,
    'rows of both shapes together, `answer-at-start` and `answer-after-result`; not measured per shape',
  ],
];

function shapeNamed(text: string): string {
  return SHAPE_WORDS.reduce((t, [words, name]) => t.replace(words, (m) => `${m} (${name})`), text.trimEnd());
}

/**
 * What a loop-gate objective's share and mean-gap are, as blocks/measure.py takes them: its TOLERANCE and its MEASURE's
 * signs, which the director's tests read from it (Status mtB).
 */
const LOOP_GATE_MEANING =
  "a loop-gate group's share is the percent of its positions in the bar, a position in it when its sign times the " +
  "model's reading less the base's is at least -0.02 (stop: P(stop), +1; call: P(call), +1; v2text: P(call), -1); its " +
  'mean-gap is the mean of that signed difference';

/** A train job's steps as the ask gives them, marked when stopAfter bound them: epochs then changes nothing. */
function trainedSteps(job: JobEvent): string {
  const bound = job.stopAfterBound === true ? ' (stopAfter bound; epochs inert)' : '';
  return `, ${String(job.steps)} steps${bound}`;
}

/** A pre-registration as the strategist's ask gives it: its change or sweep, its parent, and what it trained. */
function registeredLine(pre: PreregistrationEvent): string {
  const value = pre.value === null ? '' : ` = ${String(pre.value)}`;
  let change = `change ${pre.kind} ${pre.target}${value}`;
  if (pre.sweep !== null) {
    const arms = pre.sweep.over === 'seed' ? String(pre.sweep.arms) : pre.sweep.values.join(',');
    change = `SWEEP ${pre.sweep.over} ${arms}`;
  }
  const { recipe, weights, seed } = pre.trained;
  const seeded = seed === undefined ? '' : ` seed ${String(seed)}`;
  return `${change} on ${String(pre.parent)}; trained ${JSON.stringify(recipe)} weights ${weights}${seeded}`;
}

/**
 * The strategist's ask (the notes' team table): each iteration's change, parent and training, numbers, finding and
 * cause, the objectives and the notes. The reasoning eval's strategy cases ask through it, so a rung is judged on the
 * director's own ask (R23).
 */
export function strategistAsk(
  events: readonly LedgerEvent[],
  n: number,
  attempt: Attempt,
  why: string | null,
  notes: readonly GivenNotes[],
): string {
  // A `within` objective's tolerance is the bar a gap is read against (P4, 2026-12-01: the asks gave `within 0` alone).
  const objectives = objectivesInForce(events).map((o) => {
    const tolerance = o.tolerance === null ? '' : ' ± ' + String(o.tolerance);
    return `objective ${o.measure}@${o.set} ${o.compare} ${String(o.value)}${tolerance}, threshold ${String(o.threshold)}`;
  });
  const loopGate = objectivesInForce(events).some((o) => /^loop-gate\.[^.]+\.(share|mean-gap)$/.test(o.measure));
  if (loopGate) objectives.push(LOOP_GATE_MEANING);
  // Each iteration's change, parent and what it trained, from its pre-registration, its prose left out (the strategy
  // cases' fifth run, 2026-12-02: with none, the strategist could not see the recipe it changed).
  const registered = new Map(events.flatMap((e) => (e.event === 'preregistration' ? [[e.iteration, e] as const] : [])));
  // And the steps it trained, from its train job's result, never the recipe (the sixth run, 2026-12-02: the replies
  // read an epochs change as more training when stopAfter bound every iteration).
  const stepped = new Map(
    events.flatMap((e) =>
      e.event === 'job' && e.block === 'train' && e.steps !== undefined
        ? [[e.iteration, trainedSteps(e)] as const]
        : [],
    ),
  );
  const ledger = events.flatMap((e) => {
    if (e.event === 'verdict') {
      const finding = e.finding === null ? 'no finding' : `finding ${e.finding.id} ${e.finding.key}`;
      const pre = registered.get(e.iteration);
      const made = pre === undefined ? '' : `${registeredLine(pre)}${stepped.get(e.iteration) ?? ''}; `;
      const better = e.better ? 'better' : 'not better';
      return [
        `iteration ${String(e.iteration)}: ${made}${JSON.stringify(e.numbers)}; ${better}; ${finding}; cause: ${e.cause}`,
      ];
    }
    return e.event === 'imported' ? [importedLine(e.finding)] : [];
  });
  // R3a's best, by the function `parentOf` reads it with, so the ask and the director cannot disagree (the blind review
  // of after-6, 2026-12-02, Status mtN: a change without ON trained from an iteration the ask did not name).
  ledger.push(`best so far: ${String(bestIteration(events))} (the parent of a change without ON)`);
  const again =
    why === null
      ? []
      : [
          `Your last answer was refused: ${why}. Answer again in your forms; your last lines are exactly these, each <…> ` +
            'yours to fill:',
          ...(events.some((e) => e.event === 'verdict') ? [CAUSE_FORM] : []),
          ...ANSWER_FORMS,
        ];
  return [
    tagOf(n, 'strategist', attempt),
    `Pre-register iteration ${String(n)}: one change and its predictions.`,
    ...objectives,
    ...ledger,
    ...notesLines(notes),
    ...again,
  ].join('\n');
}

/** What a job event records beyond its job: what it was of, its reading, its numbers, its hours, its files listed. */
type JobExtra = Pick<JobEvent, 'of' | 'reading' | 'numbers' | 'hours' | 'files' | 'arm' | 'steps' | 'stopAfterBound'>;

/** Which reading of which set, at which iteration. */
interface ReadingOf {
  readonly iteration: number;
  readonly set: string;
  readonly reading: number;
  /** A sweep's arm, from 0 (Answered 63). */
  readonly arm?: number;
}

/** A reading's arm as an event's field: `{arm}` for a sweep's arm, nothing otherwise (Answered 63). */
const armOf = (of: ReadingOf): { readonly arm?: number } => (of.arm === undefined ? {} : { arm: of.arm });

/** The job of `block` the run's iteration 0 recorded. */
function preludeJob(events: readonly LedgerEvent[], block: Block): string {
  const job = preludeJobs(events).find((j) => j.block === block);
  if (job === undefined) throw new Error(`the ledger has no ${block} job of iteration 0`);
  return job.job;
}

/** A serve refused (R33): for memory, `stopped: insufficient resources`; otherwise `stopped: block serve failed`. */
function serveRefusal(answer: RouteRefusal): string {
  return answer.reason === 'insufficient_resources'
    ? 'stopped: insufficient resources'
    : failureLine('serve', `${answer.reason}: ${answer.detail}`);
}

/** The `import-rows` job of the run's first training set (unit 2). */
function rowsJob(events: readonly LedgerEvent[]): string {
  // A judge of the intake's is an import-rows job of iteration 0 too (Answered 70): the training set's is `of: rows`.
  const job = preludeJobs(events).find((j) => j.block === 'import-rows' && j.of === 'rows');
  if (job === undefined) throw new Error('the ledger has no import-rows job of the rows');
  return job.job;
}

/** The `validate-evals` job of frozen set `key`, `<id>.<version>` (R2). */
function frozenJob(events: readonly LedgerEvent[], key: string): string {
  const frozen = frozenSets(events).find((f) => keyOf(f) === key);
  if (frozen === undefined) throw new Error(`the ledger has no frozen set ${key}`);
  return frozen.job;
}

/** How a measuring block's `set` differs from the frozen set it was given, or null when it is that set (R2, R5). */
function setMismatch(
  got: { readonly id: string; readonly version: number; readonly sha256: string; readonly items: number },
  frozen: FrozenEvent,
): string | null {
  const want = { id: frozen.set, version: frozen.version, sha256: frozen.sha256, items: frozen.items };
  const same =
    got.id === want.id && got.version === want.version && got.sha256 === want.sha256 && got.items === want.items;
  return same ? null : `its set is ${JSON.stringify(got)}, not ${JSON.stringify(want)}`;
}

/**
 * Why the launch refuses a specification (R1), naming the field; a base no profile names, listing the profiles there
 * are (R9); a profiled base other than this run's, naming it. Null when it is accepted for this run's base.
 */
function refusalOf(parsed: ReturnType<typeof parseSpec>, facts: RunFacts): string | null {
  if (!parsed.ok) return `${parsed.field}: ${parsed.message}`;
  const base = facts.profile.id;
  const unprofiled = noProfileRefusal(parsed.spec.base, facts.profiles);
  if (unprofiled !== null) return unprofiled;
  return parsed.spec.base === base ? null : `base: ${parsed.spec.base} is not the base this team trains, ${base}`;
}

/**
 * The launch line (R3c): the bound on keys of the specification's objectives; first, when no ceiling is set, the
 * sentence that says so.
 */
function launchLine(spec: Spec): string {
  const keys = keyBound(spec.objectives.map((o) => ({ measure: o.measure, set: o.set })));
  const line = `launched: ${spec.base}, ${String(spec.objectives.length)} objectives; at most ${String(keys)} keys an iteration can teach`;
  return spec.ceiling === null ? `${NO_CEILING}\n${line}` : line;
}

/**
 * The space `measure`'s copy of a frozen set, `validate-evals`' `measure` path: the folder `<key>` (Answered 52), since a
 * collect copies a write path only as a folder (resource-scheduler R29), holding `set.jsonl` as the frozen job does.
 */
const measureCopy = (key: string): string => `space:measure/${key}`;
/** The copy's file, as the director reads it in the space `measure`: `<key>/set.jsonl`. */
const measureCopyFile = (key: string): string => `${key}/set.jsonl`;

/** A cause that matched a held-out item, withheld whole (R14 (4)). */
const WITHHELD = 'withheld: matches-a-held-out-item';

/** An hour's seconds, for a collection's hours. */
const SECONDS_AN_HOUR = 3_600;
/** The characters of a job's failure a result line quotes. */
const DETAIL_CUT = 200;

/** A gap set's number, the n of `gap-<n>`: the sets the run has tried with it (R32). */
const gapNumber = (id: string): number => Number(id.slice('gap-'.length));

/** A recipe change's ` = <value>`, or nothing. */
const valueOf = (value: number | null): string => (value === null ? '' : ` = ${String(value)}`);

/** The analyst's ask (the notes' team table): an iteration's numbers beside its predictions. */
function analystAsk(
  events: readonly LedgerEvent[],
  n: number,
  attempt: Attempt,
  why: string | null,
  notes: readonly GivenNotes[],
): string {
  const prereg = preregOf(events, n);
  if (prereg === undefined) throw new Error(`iteration ${String(n)} has no pre-registration`);
  const numbers = verdictOf(events, n, '').numbers;
  const again = why === null ? [] : [`Your last answer was refused: ${why}. Answer again in your forms.`];
  const { sweep } = prereg;
  const arm = verdictOf(events, n, '').arm;
  const did =
    sweep === null || arm === undefined
      ? `Iteration ${String(n)} changed ${prereg.kind} ${prereg.target}${valueOf(prereg.value)}.`
      : `Iteration ${String(n)} swept ${sweep.over} ${sweep.values.join(',')}; arm ${String(arm)}, ${sweep.over} ${String(sweep.values[arm])}, stands for it.`;
  return [
    tagOf(n, 'analyst', attempt),
    did,
    ...Object.entries(prereg.predictions).map(([key, d]) => `predicted ${key} ${d}`),
    ...Object.entries(numbers).map(([key, x]) => `measured ${key} ${String(x)}`),
    ...notesLines(notes),
    'Answer CAUSE <one line>, optionally followed by GAP <one line>.',
    ...again,
  ].join('\n');
}

/** The turns of one run over `ports`. */
export class Turns {
  readonly #ports: TurnPorts;
  readonly #facts: RunFacts;

  constructor(ports: TurnPorts, facts: RunFacts) {
    // R14 (2): before each consult of a member of a space, the channel's shared space as it stands, under its tag line.
    this.#ports = {
      ...ports,
      consult: async (member, text) => {
        if (SPACE_MEMBERS.has(member)) await ports.shared.mark(text.split('\n', 1)[0] ?? '');
        return ports.consult(member, text);
      },
    };
    this.#facts = facts;
  }

  /**
   * R14 (2): a gather of a member of a space, once the director has removed from the channel's shared space every file
   * it did not put there; an answer after which it removed any is malformed (`left`), whatever it says.
   */
  async #swept(input: TurnInput): Promise<TurnInput> {
    if (input.kind !== 'gather') return input;
    const member = TAG.exec(input.tag)?.[2];
    if (member === undefined || !SPACE_MEMBERS.has(member)) return input;
    const left = await this.#ports.shared.sweep(input.tag);
    if (left === null || left.length === 0 || input.tried.kind !== 'answer') return input;
    return { ...input, tried: { kind: 'left', files: left } };
  }

  /** One delivery: the step the ledger is at, or the step a gather answers; a gather for another step changes nothing. */
  async turn(given: TurnInput): Promise<void> {
    const events = await this.#ports.events();
    if (endedWith(events) !== null) throw new Error('the run has its result: no step follows it');
    const input = await this.#swept(given);
    // No step before the iterations consults a member yet, so a gather there answers nothing the ledger waits for.
    if (!events.some((e) => e.event === 'launch')) {
      if (input.kind === 'next') await this.#launch();
      return;
    }
    if (!events.some((e) => e.event === 'thresholds') && (await this.#preludeTurn(events, input))) return;
    const candidate = candidateOf(events);
    if (candidate !== null) {
      await releaseTurn(this.#kit(), events, candidate, input);
      return;
    }
    // R7: the defect-hunter's turn of the iteration just settled, before its gap (Answered 72).
    const hunt = huntStep(events);
    if (hunt !== null) {
      await this.#huntTurn(hunt, events, input);
      return;
    }
    // R32: a gap the last verdict named is written, read and joined, or recorded not measured, before the next iteration.
    const gap = await this.#gapAt(events);
    if (gap !== null) {
      await this.#gapTurn(gap.step, gap.spec, events, input);
      return;
    }
    const n = currentIteration(events);
    const step = iterationStep(events, n, this.#facts.chatTimeoutMs);
    if (input.kind === 'gather') {
      await this.#gathered(events, n, step, input);
      return;
    }
    await this.#steps[step](events, n);
  }

  /**
   * One delivery before the base's thresholds (units 1 to 4): the step the ledger is at, or the consult a gather
   * answers — the intake's or a set writer's; true while a step before the first iteration is left.
   */
  async #preludeTurn(events: readonly LedgerEvent[], input: TurnInput): Promise<boolean> {
    const spec = await this.#spec(events);
    const step = preludeStep(spec, events, this.#facts.chatTimeoutMs);
    if (step === null) return false;
    if (input.kind === 'next') await this.#prelude(step, spec, events);
    else if (step.step === 'writing' && step.at.step === 'ask')
      await this.#writingGathered(events, spec, step.set, step.at, input);
    else if (step.step === 'intake' && step.at === 'ask') await this.#intakeGathered(events, spec, input);
    else if (step.step === 'public') await this.#publicGathered(events, spec, input);
    return true;
  }

  /** A gather of iteration `n`, at `step`: the strategist's answer, or one of an earlier try or step, which is nothing. */
  async #gathered(
    events: readonly LedgerEvent[],
    n: number,
    step: IterationStep,
    input: Extract<TurnInput, { kind: 'gather' }>,
  ): Promise<void> {
    if (step === 'data') {
      await this.#dataGathered(events, n, input);
      return;
    }
    const tag = TAG.exec(input.tag);
    // A gather of an earlier try or step (a restart's) answers nothing the ledger waits for: R4 re-enters by the ledger.
    if (tag === null) return;
    const [, at, member, attempt] = tag;
    if (Number(at) !== n || member !== step) return;
    const tried = attempt === '1' ? FIRST : SECOND;
    if (step === 'analyst') await this.#analystTried(events, n, tried, input.tried);
    else await this.#strategistTried(events, n, tried, input.tried);
  }

  /** The pre-registration of data change `n` and where it stands (`datasteps.ts`). */
  #dataAt(events: readonly LedgerEvent[], n: number): { readonly p: PreregistrationEvent; readonly at: DataStep } {
    const p = preregOf(events, n);
    if (p === undefined) throw new Error(`iteration ${String(n)} has no pre-registration`);
    const at = dataStep(events, n, p);
    if (at === null) throw new Error(`iteration ${String(n)} has no data step left to take`);
    return { p, at };
  }

  /**
   * One data step of iteration `n` (R13, R14; unit 5's **data**): the change's line screened against the frozen sets,
   * a match withholding its reason; the parent's rows exported into the space `train` and collected; a consult of the
   * curator or the reviewer; `import-rows` of the last round's file with the reviewer's last refusals, R13's check of
   * the rows it changed; `review-data`; and `leak` against every frozen set (and `input/`), a match `stopped: leak`.
   */
  async #data(events: readonly LedgerEvent[], n: number): Promise<void> {
    const { p, at } = this.#dataAt(events, n);
    const parentSet = setJobOf(events, p.parent);
    switch (at.step) {
      case 'screen': {
        const text = await this.#ports.writeText(`changes/iteration-${String(n)}.txt`, `${changeLine(p)}\n${p.text}`);
        const ran = await this.#block('screen', { text, frozen: frozenSets(events).map((f) => f.job) }, null);
        if (ran === null) return;
        const { match } = ran.result as Extract<BlockResult, { block: 'screen' }>;
        await this.#job(n, 'screen', ran.view, { of: match ? SCREENED_WITHHELD : SCREENED_CLEAR });
        return this.#ports.continueWith(NEXT);
      }
      case 'export': {
        const ran = await this.#block('export-rows', { set: parentSet, out: trainPath(workingRows(n)) }, null);
        if (ran === null) return;
        await this.#collected(ran.view.id);
        await this.#job(n, 'export-rows', ran.view, { of: 'rows' });
        return this.#ports.continueWith(NEXT);
      }
      case 'ask':
        return this.#askData(events, p, at.member, at.round, at.withheld, FIRST, null);
      case 'import':
        return this.#importRows(p, parentSet, at.round);
      case 'review-data':
        return this.#then(n, 'review-data', { set: jobOf(events, n, 'import-rows') }, { of: 'rows' });
      case 'leak':
        return this.#leakOf(events, n, jobOf(events, n, 'import-rows'));
    }
  }

  /** The curator or the reviewer consulted on iteration `n`'s rows, round `round`. */
  async #askData(
    events: readonly LedgerEvent[],
    p: PreregistrationEvent,
    member: DataMember,
    round: DataRound,
    withheld: boolean,
    attempt: Attempt,
    why: string | null,
  ): Promise<void> {
    const n = p.iteration;
    const lines =
      member === 'data-curator'
        ? curatorAsk(p, round, withheld)
        : dataReviewerAsk(p, round, curatedRows(events, n, round));
    const again = why === null ? [] : [`Your last answer was refused: ${why}. Answer again in your forms.`];
    const opened = await this.#ports.consult(member, [tagOf(n, member, attempt), ...lines, ...again].join('\n'));
    if (!opened.ok)
      await this.#dataTried(events, p, { member, round, withheld }, attempt, {
        kind: 'refused',
        reason: opened.reason,
      });
  }

  /** A gather at an iteration's data step: the answer of the consult the ledger waits for, or nothing. */
  async #dataGathered(
    events: readonly LedgerEvent[],
    n: number,
    input: Extract<TurnInput, { kind: 'gather' }>,
  ): Promise<void> {
    const { p, at } = this.#dataAt(events, n);
    const tag = TAG.exec(input.tag);
    if (tag === null || at.step !== 'ask') return;
    const [, iteration, member, attempt] = tag;
    if (Number(iteration) !== n || member !== at.member) return;
    await this.#dataTried(events, p, at, attempt === '1' ? FIRST : SECOND, input.tried);
  }

  /** R3 through `consultStep`: a data member's answer read by its forms and recorded, asked once more, or the end. */
  async #dataTried(
    events: readonly LedgerEvent[],
    p: PreregistrationEvent,
    at: { readonly member: DataMember; readonly round: DataRound; readonly withheld: boolean },
    attempt: Attempt,
    tried: ConsultTry,
  ): Promise<void> {
    const n = p.iteration;
    const { member, round } = at;
    const { removing } = operationOf(p);
    const read = (text: string): FormRead<DataAnswer> =>
      member === 'data-curator'
        ? parseCurator(text, n, round, removing)
        : parseDataReviewer(text, n, round, curatedRows(events, n, round));
    const step = consultStep(member, attempt, tried, read);
    if (step.next === 'end') {
      await this.end(step.result);
      return;
    }
    if (step.next === 'ask-again') {
      await this.#askData(events, p, member, round, at.withheld, SECOND, step.why);
      return;
    }
    const { items, refused } = step.value;
    await this.#ports.append({
      event: 'consulted',
      at: this.#at(),
      iteration: n,
      member,
      of: 'rows',
      round,
      items,
      refused,
    });
    await this.#ports.continueWith(NEXT);
  }

  /**
   * `import-rows` of round `round`'s file on the parent's set, with the operation and, for rows the reviewer saw, its
   * last refusals; R13's check that the target's shape alone changed, in its direction, else `stopped: block
   * import-rows failed (result: <the fault>)` (Answered 56).
   */
  async #importRows(p: PreregistrationEvent, parent: string, round: DataRound): Promise<void> {
    const n = p.iteration;
    const { operation, removing } = operationOf(p);
    const args = {
      rows: trainPath(curatorFile(n, round, removing)),
      parent,
      operation,
      base: this.#facts.profile.id,
      ...(removing ? {} : { refusals: trainPath(dataRefusals(n, round)) }),
    };
    const ran = await this.#block('import-rows', args, null);
    if (ran === null) return;
    const fault = rowsFault(p.target, ran.result as Extract<BlockResult, { block: 'import-rows' }>);
    if (fault !== null) {
      await this.end(blockFailedLine('import-rows', `result: ${fault}`));
      return;
    }
    await this.#job(n, 'import-rows', ran.view, { of: 'rows' });
    await this.#ports.continueWith(NEXT);
  }

  /** Unit 7: the result line (R3), the director's last message, and `resume(false)` (R4, R24). */
  async end(result: string, detail?: string): Promise<void> {
    const fault = resultLineFault(result);
    if (fault !== null) throw new Error(`not a result line of R3: ${JSON.stringify(result)} (${fault})`);
    const events = await this.#ports.events();
    const best = bestIteration(events);
    await this.#ports.append({
      event: 'result',
      at: this.#at(),
      result,
      best,
      ...(detail === undefined ? {} : { detail }),
    });
    await this.#ports.say(
      result.startsWith('objectives not met') ? `${result}; best iteration ${String(best)}` : result,
    );
    await this.#ports.resume(false);
  }

  /**
   * A reading answered by another server than its own is void (R34): served again — `event` when the POST has just
   * answered — its transcripts emptied, and collected again from its first chunk.
   */
  async #void(of: ReadingOf, name: string, event: ServedEvent | null): Promise<void> {
    const served =
      event === null
        ? await this.#served(of.iteration, await this.#ports.events(), of.arm)
        : { ok: true as const, event };
    if (!served.ok) {
      await this.end(served.result);
      return;
    }
    await this.#ports.measure.write(name, '');
    await this.#ports.append({ ...served.event, set: of.set, reading: of.reading, ...armOf(of) });
    await this.#ports.continueWith(NEXT);
  }

  /**
   * R34 (3): `score` of the reading's transcripts against the frozen set; its numbers, the sha256 of the transcripts the
   * daemon sealed in its outputs, and its hours; then the transcripts file removed from the space.
   */
  async #score(of: ReadingOf, frozen: FrozenEvent): Promise<void> {
    const name = transcriptsName(of);
    const args = { base: this.#facts.profile.id, set: frozen.job, transcripts: `space:measure/${name}` };
    const ran = await this.#measuring('score', args, of, frozen);
    if (ran === null) return;
    const sealed = ran.view.outputs?.find((o) => o.path === 'transcripts.jsonl');
    if (sealed === undefined) {
      await this.end('stopped: block score failed (result: it sealed no transcripts.jsonl)');
      return;
    }
    await this.#ports.append({
      event: 'job',
      at: this.#at(),
      iteration: of.iteration,
      block: 'score',
      job: ran.view.id,
      state: ran.view.state,
      of: of.set,
      reading: of.reading,
      numbers: ran.numbers,
      hours: msOf(ran.view) / MS_PER_HOUR,
      transcriptsSha256: sealed.sha256,
      ...armOf(of),
    });
    await this.#ports.measure.remove(name);
    await this.#ports.continueWith(NEXT);
  }

  /**
   * R33's DELETE once the reading is scored: `unavailable` ends the run `stopped: block serve failed (the run model did
   * not stop)`; a model the channel no longer holds — the daemon's stop removes every run model — is removed already.
   */
  async #remove(of: ReadingOf, served: ServedEvent): Promise<void> {
    const answer = await this.#ports.runModels.delete(served.model);
    const gone = !answer.ok && answer.reason === 'invalid_arguments';
    if (!answer.ok && !gone) {
      await this.end(
        answer.reason === 'unavailable'
          ? 'stopped: block serve failed (the run model did not stop)'
          : failureLine('serve', `${answer.reason}: ${answer.detail}`),
      );
      return;
    }
    await this.#ports.append({ event: 'removed', at: this.#at(), ...of, model: served.model });
    await this.#ports.continueWith(NEXT);
  }

  /** R15: `defects` of the reading's `score` job against the base's first `score` job of the same set. */
  async #defects(
    n: number,
    events: readonly LedgerEvent[],
    of: ReadingOf,
    frozen: FrozenEvent,
    score: string,
  ): Promise<void> {
    const base = readingJob(events, { iteration: 0, set: of.set, reading: 1 }, 'score');
    if (base === undefined) throw new Error(`the base has no score job of ${of.set}`);
    const ran = await this.#measuring('defects', { score, base: base.job }, of, frozen);
    if (ran === null) return;
    const hours = msOf(ran.view) / MS_PER_HOUR;
    await this.#job(n, 'defects', ran.view, {
      of: of.set,
      reading: of.reading,
      numbers: ran.numbers,
      hours,
      ...armOf(of),
    });
    await this.#ports.continueWith(NEXT);
  }

  /** The analyst consulted on iteration `n`'s numbers beside its predictions (unit 5's verdict). */
  async #askAnalyst(events: readonly LedgerEvent[], n: number, attempt: Attempt, why: string | null): Promise<void> {
    const opened = await this.#ports.consult(
      'analyst',
      analystAsk(events, n, attempt, why, await this.#givenNotes(events)),
    );
    if (!opened.ok) await this.#analystTried(events, n, attempt, { kind: 'refused', reason: opened.reason });
  }

  /**
   * The analyst's answer through `consultStep` (R3): asked once more, or the end; then its cause `screen`ed against
   * every frozen set, a match withholding it (R14), and the verdict appended with the report (R17). A gap the
   * specification lets a set be written for (R32) is a new set, not built.
   */
  async #analystTried(events: readonly LedgerEvent[], n: number, attempt: Attempt, tried: ConsultTry): Promise<void> {
    const step = consultStep('analyst', attempt, tried, parseAnalyst);
    if (step.next === 'end') {
      await this.end(step.result);
      return;
    }
    if (step.next === 'ask-again') {
      await this.#askAnalyst(events, n, SECOND, step.why);
      return;
    }
    const verdict = verdictOf(events, n, this.#at());
    const { cause, gap } = step.value;
    // R14: the gap is the analyst's text too, screened with the cause and withheld with it (Answered 57).
    const said = gap === null ? cause : `${cause}\n${gap}`;
    const text = await this.#ports.writeText(`causes/iteration-${String(n)}.txt`, said);
    const ran = await this.#block('screen', { text, frozen: frozenSets(events).map((f) => f.job) }, null);
    if (ran === null) return;
    const { match } = ran.result as Extract<BlockResult, { block: 'screen' }>;
    await this.#job(n, 'screen', ran.view, { of: 'cause' });
    await this.#ports.append({
      ...verdict,
      cause: match ? WITHHELD : cause,
      ...(match || gap === null ? {} : { gap }),
    });
    await this.#ports.report(renderReport(await this.#ports.events(), this.#facts.defaults));
    await this.#ports.continueWith(NEXT);
  }

  /**
   * R27: a settled iteration's `fuse` and `quantise` jobs discarded, unless it is the best or a parent of a pending
   * iteration (`discardsOf`); never a `train` job. A refused discard is a harness defect and throws.
   */
  async #discard(events: readonly LedgerEvent[], iteration: number, standing: Standing): Promise<void> {
    const all = standings(events, false, this.#facts.defaults);
    const pendingParents = new Set(
      all.flatMap((s) => (s.standing === 'pending' ? [preregOf(events, s.iteration)?.parent ?? -1] : [])),
    );
    // A sweep's arms but the one that stands for it are no iteration's files: their fuse and quantise always go.
    const arm = standingArm(events, iteration);
    const others = new Set(
      jobEvents(events, iteration).flatMap((e) =>
        e.arm !== undefined && e.arm !== arm && (e.block === 'fuse' || e.block === 'quantise') ? [e.job] : [],
      ),
    );
    const jobs = events.flatMap((e) =>
      e.event === 'job' && !others.has(e.job) ? [{ iteration: e.iteration, block: e.block, job: e.job }] : [],
    );
    const own = new Set(
      discardsOf({ iteration, standing, jobs, best: bestIteration(events), pendingParents, candidate: null }),
    );
    const ids = jobEvents(events, iteration).flatMap((e) => (others.has(e.job) || own.has(e.job) ? [e.job] : []));
    for (const id of ids) {
      const answer = await this.#ports.jobs.discard(id);
      if (!answer.ok) throw new Error(`the discard of job ${id} was refused ${answer.reason}: ${answer.detail}`);
    }
  }

  /** Each step of an iteration, as a delivery that hands the director its next does it. */
  readonly #steps: Readonly<Record<IterationStep, (events: readonly LedgerEvent[], n: number) => Promise<void>>> = {
    inspect: (events, n) => this.#inspect(events, n),
    strategist: (events, n) => this.#ask(events, n, FIRST, null),
    data: (events, n) => this.#data(events, n),
    train: (events, n) => this.#train(events, n, armAt(events, n, this.#facts.chatTimeoutMs)),
    fuse: (events, n) => this.#fuse(events, n, armAt(events, n, this.#facts.chatTimeoutMs)),
    quantise: (events, n) => this.#quantise(events, n, armAt(events, n, this.#facts.chatTimeoutMs)),
    readings: (events, n) => {
      const step = iterationReading(events, n, this.#facts.chatTimeoutMs, armAt(events, n, this.#facts.chatTimeoutMs));
      if (step === null) throw new Error(`iteration ${String(n)} has no reading left to take`);
      return this.#reading(n, events, step);
    },
    analyst: (events, n) => this.#askAnalyst(events, n, FIRST, null),
  };

  #at(): string {
    return new Date(this.#ports.clock()).toISOString();
  }

  /** What the release's turns (`release-turns.ts`, unit 6) do through these turns' own steps. */
  #kit(): ReleaseKit {
    return {
      ports: this.#ports,
      facts: this.#facts,
      at: () => this.#at(),
      spec: (events) => this.#spec(events),
      block: (block, args) => this.#block(block, args, null),
      job: (n, block, view, extra) => this.#job(n, block, view, extra),
      reading: (n, events, step) => this.#reading(n, events, step),
      end: (result) => this.end(result),
      tag: (n, member, attempt) => tagOf(n, member, attempt),
      tried: (tag, n, member) => {
        const got = TAG.exec(tag);
        if (got === null || Number(got[1]) !== n || got[2] !== member) return null;
        return got[3] === '1' ? FIRST : SECOND;
      },
    };
  }

  /** The specification the launch accepted: its `inspect` job's sealed copy, read again (R2). */
  async #spec(events: readonly LedgerEvent[]): Promise<Spec> {
    const job = preludeJobs(events).find((j) => j.block === 'inspect' && j.of === 'spec');
    if (job === undefined) throw new Error('the ledger has a launch and no inspect job of the specification');
    const parsed = parseSpec(await this.#ports.readSpec(job.job));
    if (!parsed.ok) throw new Error(`the specification the launch accepted is refused now: ${parsed.field}`);
    return parsed.spec;
  }

  /**
   * Unit 1's start (R1, R2, R3c, R4): the specification's `inspect`, its sha256 the one the daemon sealed; a
   * specification R1 refuses is said, naming the field, and nothing is recorded, so the user's next message is a task
   * again; else the `launch` event, the launch line and `resume(true)`.
   */
  async #launch(): Promise<void> {
    const ran = await this.#block('inspect', { spec: JOB_FOLDER, copy: SPEC_COPY }, null);
    if (ran === null) return;
    const sealed = ran.view.outputs?.find((o) => o.path === 'spec.json');
    if (sealed === undefined) throw new Error(`inspect job ${ran.view.id} sealed no spec.json`);
    const parsed = parseSpec(await this.#ports.readSpec(ran.view.id));
    const refused = refusalOf(parsed, this.#facts);
    if (refused !== null || !parsed.ok) {
      await this.#ports.say(`the specification is refused (${refused ?? ''})`);
      return;
    }
    const { spec } = parsed;
    await this.#job(0, 'inspect', ran.view, { of: 'spec' });
    await this.#ports.append({
      event: 'launch',
      at: this.#at(),
      spec: { sha256: sealed.sha256 },
      stallIterations: spec.stallIterations,
      ceiling: spec.ceiling,
      budget: spec.budget,
    });
    await this.#ports.say(launchLine(spec));
    await this.#ports.resume(true);
    await this.#ports.continueWith(NEXT);
  }

  /** One step before the first iteration (units 1 to 4), as `preludeStep` names it. */
  async #prelude(step: PreludeStep, spec: Spec, events: readonly LedgerEvent[]): Promise<void> {
    switch (step.step) {
      case 'inspect':
        return this.#inspectOf(step.of, step.target, step.intake);
      case 'import-rows':
        return this.#firstRows(step.rows, events);
      case 'review-data':
        return this.#then(0, 'review-data', { set: rowsJob(events) }, { of: 'rows' });
      case 'validate':
        return this.#validate(step.set, step.left, events);
      case 'prepared':
        return this.#prepared(events);
      case 'leak':
        return this.#leak(events);
      case 'notes':
        return this.#notes(step.files, events);
      case 'parity':
        return this.#parity(spec, events);
      case 'quantise':
        return this.#parityQuantise(events);
      case 'reading':
        return this.#reading(0, events, step);
      case 'baseline':
        return this.#baseline(spec, events);
      case 'intake':
        return step.at === 'ask' ? this.#askIntake(events, spec, FIRST, null) : this.#judge(events, spec);
      case 'unfilled':
        return this.end(`stopped: preparation (no input was found for ${step.slot})`);
      case 'writing':
        return this.#writing(step.set, step.at, step.left, spec, events);
      case 'public':
        return this.#public(spec, events);
    }
  }

  /**
   * `parity`'s end (R10, R28): the base's medians, each objective placed and the thresholds; or, when a written set is
   * too easy for the base (`tooEasy`), its medians alone and the run's end, so no objective is placed and no `train`
   * runs.
   */
  async #baseline(spec: Spec, events: readonly LedgerEvent[]): Promise<void> {
    const baseline = baselineEvents(this.#at(), spec, events);
    const [reading] = baseline;
    if (reading?.event !== 'reading') throw new Error('the baseline begins with no reading of the base');
    const easy = tooEasy(spec, reading.numbers);
    if (easy !== null) {
      await this.#ports.append(reading);
      return this.end(`stopped: preparation (${easy} is too easy for the base)`);
    }
    for (const e of baseline) await this.#ports.append(e);
    return this.#ports.continueWith(NEXT);
  }

  /** One block's job of iteration `n`, recorded with `extra`, and the next step handed on; or the run's end. */
  async #then(
    n: number,
    block: Block,
    args: Readonly<Record<string, ArgumentValue>>,
    extra: JobExtra = {},
  ): Promise<void> {
    const ran = await this.#block(block, args, null);
    if (ran === null) return;
    await this.#job(n, block, ran.view, extra);
    await this.#ports.continueWith(NEXT);
  }

  /** R36: why the listing `inspect` job `job` wrote is not of its form, or listed other than `count` files; else null. */
  async #listingFault(job: string, count: number): Promise<string | null> {
    let raw: unknown;
    try {
      raw = JSON.parse(await this.#ports.specFile(job, LISTING));
    } catch {
      return `${LISTING} is not JSON`;
    }
    const listing = parseListing(raw);
    if (!listing.ok) return `${LISTING}: ${listing.fault}`;
    return listing.value.length === count
      ? null
      : `${LISTING} lists ${String(listing.value.length)} files of the ${String(count)} counted`;
  }

  /** The `inspect` job of `input/`, whose sealed output holds the listing and the copies (R36). */
  #inputJob(events: readonly LedgerEvent[]): string {
    const job = preludeJobs(events).find((j) => j.block === 'inspect' && j.of === 'input');
    if (job === undefined) throw new Error('the ledger has no inspect job of input/');
    return job.job;
  }

  /** The listing of `input/`, as its `inspect` job wrote it and the launch checked it (R36). */
  async #listing(events: readonly LedgerEvent[]): Promise<readonly Listed[]> {
    const listing = parseListing(JSON.parse(await this.#ports.specFile(this.#inputJob(events), LISTING)));
    if (!listing.ok) throw new Error(`the listing of input/ is refused now: ${listing.fault}`);
    return listing.value;
  }

  /** The copy `inspect` made of a file of `input/`, or null when it made none (R36: past its bounds, or not text). */
  async #copyOf(events: readonly LedgerEvent[], listing: readonly Listed[], path: string): Promise<string | null> {
    const listed = listing.find((l) => l.path === path);
    if (listed === undefined) throw new Error(`the listing of input/ has no file ${path}`);
    return listed.copy === null ? null : this.#ports.specFile(this.#inputJob(events), listed.copy);
  }

  /**
   * The text of an intake's place of class `cls` in `slot` (R28, R31, R36; Answered 76): its applied files' copies in
   * path order, joined by `joinPlace`. A place with no file, or a file with no copy, is a defect here: the slot was
   * checked filled, and a file with no copy left unused, before the preparation.
   */
  async #intakeText(events: readonly LedgerEvent[], cls: FileClass, slot: string): Promise<string> {
    const intake = intakeOf(events);
    if (intake === undefined) throw new Error(`the ledger has no intake event for ${cls} ${slot}`);
    const files = placeOf(intake, cls, slot);
    if (files.length === 0) throw new Error(`no file of input/ was applied to ${cls} ${slot}`);
    const listing = await this.#listing(events);
    const texts: string[] = [];
    for (const f of files) {
      const copy = await this.#copyOf(events, listing, f.path);
      if (copy === null) throw new Error(`${f.path} of ${cls} ${slot} has no copy in the space intake`);
      texts.push(copy);
    }
    return joinPlace(cls, texts);
  }

  /** R36: the intake consulted once — asked once more on an answer out of its form — with the listing, slots and sets. */
  async #askIntake(events: readonly LedgerEvent[], spec: Spec, attempt: Attempt, why: string | null): Promise<void> {
    const again = why === null ? [] : [`Your last answer was refused: ${why}. Answer again in your forms.`];
    const opened = await this.#ports.consult(
      INTAKE,
      [tagOf(0, INTAKE, attempt), ...intakeAsk(spec), ...again].join('\n'),
    );
    if (!opened.ok) await this.#intakeTried(events, spec, attempt, { kind: 'refused', reason: opened.reason });
  }

  /** A gather of the intake's consult: its answer, or one of another member or step, which is nothing. */
  async #intakeGathered(
    events: readonly LedgerEvent[],
    spec: Spec,
    input: Extract<TurnInput, { kind: 'gather' }>,
  ): Promise<void> {
    const tag = TAG.exec(input.tag);
    if (tag === null || tag[1] !== '0' || tag[2] !== INTAKE) return;
    await this.#intakeTried(events, spec, tag[3] === '1' ? FIRST : SECOND, input.tried);
  }

  /**
   * R3, R36 through `consultStep`: the intake's answer read by its form, its proposal file read from the space intake
   * and judged; accepted, a `consulted` event naming the file (Answered 70); else asked once more, or the run's end.
   */
  async #intakeTried(events: readonly LedgerEvent[], spec: Spec, attempt: Attempt, tried: ConsultTry): Promise<void> {
    const read =
      tried.kind === 'answer'
        ? await this.#proposal(events, spec, tried.text)
        : ({ ok: false, fault: '' } as FormRead<{ readonly name: string; readonly accepted: Accepted }>);
    const step = consultStep(INTAKE, attempt, tried, () => read);
    if (step.next === 'end') {
      await this.end(step.result, step.detail);
      return;
    }
    if (step.next === 'ask-again') {
      await this.#askIntake(events, spec, SECOND, step.why);
      return;
    }
    const { name, accepted } = step.value;
    await this.#ports.append({
      event: 'consulted',
      at: this.#at(),
      iteration: 0,
      member: INTAKE,
      of: name,
      round: 1,
      items: accepted.files.length,
      refused: null,
    });
    await this.#ports.continueWith(NEXT);
  }

  /** The intake's answer read: its proposal file of the space intake, judged by R35 and R36. */
  async #proposal(
    events: readonly LedgerEvent[],
    spec: Spec,
    text: string,
  ): Promise<FormRead<{ readonly name: string; readonly accepted: Accepted }>> {
    const answer = parseIntakeAnswer(text);
    if (!answer.ok) return answer;
    const name = answer.value;
    const read = readProposal(
      name,
      await this.#ports.readSpace('intake', name),
      intakeContext(spec, await this.#listing(events)),
    );
    return read.ok ? { ok: true, value: { name, accepted: read.value } } : read;
  }

  /**
   * R36: the next file of the accepted proposal judged by its block — its job event, succeeded or failed, naming it
   * (Answered 70) — a file changed since the listing ending the run `stopped: specification changed`; once every one
   * is judged, the `intake` event and the imported findings (R35).
   */
  async #judge(events: readonly LedgerEvent[], spec: Spec): Promise<void> {
    const consulted = acceptedOf(events);
    if (consulted === undefined) throw new Error('the intake has no accepted proposal in the ledger');
    const read = readProposal(
      consulted.of,
      await this.#ports.readSpace('intake', consulted.of),
      intakeContext(spec, await this.#listing(events)),
    );
    if (!read.ok) throw new Error(`the intake's accepted proposal ${consulted.of} is refused now: ${read.fault}`);
    const judges = judgesOf(read.value);
    const next = nextJudge(judges, events);
    if (next === null) {
      const unread = await this.#unread(events, spec, read.value);
      await this.#ports.append(intakeEventOf(this.#at(), read.value, events, unread));
      for (const imported of importedEvents(this.#at(), read.value)) await this.#ports.append(imported);
      await this.#ports.continueWith(NEXT);
      return;
    }
    const { block, args } = judgeStart(next, judges.indexOf(next), this.#facts.profile.id);
    const ran = await this.#block(block, args, null, async (result, detail, started) => {
      const end = judgeEnd(result, detail, failureLine(block, detail));
      if (end === 'changed') return this.end('stopped: specification changed', detail);
      if (end === 'other') return this.end(result, detail);
      const job = started.at(-1);
      if (job === undefined) throw new Error(`the judge of ${next.path} failed with no job started`);
      await this.#ports.append({
        event: 'job',
        at: this.#at(),
        iteration: 0,
        block,
        job,
        state: 'failed',
        of: judgeOf(next.path),
      });
      await this.#ports.continueWith(NEXT);
    });
    if (ran === null) return;
    await this.#job(0, block, ran.view, { of: judgeOf(next.path) });
    await this.#ports.continueWith(NEXT);
  }

  /**
   * The files of an accepted proposal the director judges itself before the intake event (R36; Answered 76 and 77):
   * an eval-side text with no copy, a tool set that does not parse as tools, and a branding file when the specification
   * names its own branding, each with its code.
   */
  async #unread(events: readonly LedgerEvent[], spec: Spec, accepted: Accepted): Promise<ReadonlyMap<string, string>> {
    const listing = await this.#listing(events);
    const unread = new Map<string, string>();
    for (const f of accepted.files) {
      const copy = readsCopy(f) ? await this.#copyOf(events, listing, f.path) : null;
      const code = unreadCode(f, copy, spec.release.branding !== null);
      if (code !== null) unread.set(f.path, code);
    }
    return unread;
  }

  /** A place's block failed (R36): a file changed since the listing ends `stopped: specification changed`. */
  async #placeFailed(result: string, detail: string): Promise<void> {
    await (detail.startsWith(INPUT_CHANGED)
      ? this.end('stopped: specification changed', detail)
      : this.end(result, detail));
  }

  /** A place's arguments (Answered 24, 70): its one file, or `input/` and its place file, written first. */
  async #placed(
    events: readonly LedgerEvent[],
    cls: 'training-rows' | 'evaluation-set',
    slot: string,
    argument: 'rows' | 'draft',
  ): Promise<Readonly<Record<string, ArgumentValue>>> {
    const intake = intakeOf(events);
    if (intake === undefined) throw new Error(`the ledger has no intake event for ${cls} ${slot}`);
    const place = placeArguments(placeOf(intake, cls, slot), argument, cls, slot);
    if (place.name !== null && place.text !== null) await this.#ports.writeSpace('intake', place.name, place.text);
    return place.args;
  }

  /** Unit 2's `import-rows` (R36): of the grant's rows folder, or of the intake's place `train`. */
  async #firstRows(rows: string | null, events: readonly LedgerEvent[]): Promise<void> {
    const base = this.#facts.profile.id;
    const args: Readonly<Record<string, ArgumentValue>> =
      rows === null ? { ...(await this.#placed(events, 'training-rows', 'train', 'rows')), base } : { rows, base };
    const ran = await this.#block('import-rows', args, null, (result, detail) => this.#placeFailed(result, detail));
    if (ran === null) return;
    await this.#job(0, 'import-rows', ran.view, { of: 'rows' });
    await this.#ports.continueWith(NEXT);
  }

  /** R2's `inspect` of the rows, of a supplied set or of `input/`, which records how many files it listed (R36). */
  async #inspectOf(of: string, target: string, intake: string | undefined): Promise<void> {
    const ran = await this.#block('inspect', intake === undefined ? { target } : { target, intake }, null);
    if (ran === null) return;
    const { count } = ran.result as Extract<BlockResult, { block: 'inspect' }>;
    if (of === 'input' && count > 0) {
      // R36: the listing and the copies collected into the space intake, the listing checked before the intake sees it.
      await this.#collected(ran.view.id);
      const fault = await this.#listingFault(ran.view.id, count);
      if (fault !== null) {
        await this.end(failureLine('inspect', `result: ${fault}`));
        return;
      }
    }
    await this.#job(0, 'inspect', ran.view, of === 'input' ? { of, files: count } : { of });
    await this.#ports.continueWith(NEXT);
  }

  /**
   * R28 (1): a supplied set validated as it stands and frozen as version 0 (R2), the sha256 of its `set.jsonl` the one
   * the daemon sealed; given every set frozen so far and the training set (R31), and, for a `served` kind, the copy the
   * director measures from written into the space `measure`.
   */
  async #validate(set: Spec['evals']['supplied'][number], left: number, events: readonly LedgerEvent[]): Promise<void> {
    await this.#ports.size({ evalset: left });
    const key = `${set.id}.0`;
    const frozen = frozenSets(events).map((f) => f.job);
    const served = set.kind !== 'loop-gate';
    const ran = await this.#block(
      'validate-evals',
      {
        spec: SPEC_TARGET,
        set: set.id,
        version: 0,
        ...(set.folder === 'intake'
          ? await this.#placed(events, 'evaluation-set', set.id, 'draft')
          : { draft: inJob(set.folder.path) }),
        ...(frozen.length === 0 ? {} : { frozen }),
        train: rowsJob(events),
        base: this.#facts.profile.id,
        dropped: `space:eval/dropped/${key}`,
        ...(served ? { measure: measureCopy(key) } : {}),
      },
      null,
      (result, detail) => this.#placeFailed(result, detail),
    );
    if (ran === null) return;
    await this.#freeze(ran, { iteration: 0, id: set.id, version: 0, kind: set.kind, minItems: null });
  }

  /**
   * R2: a `validate-evals` job's frozen set recorded — the `validate-evals` job event and the `frozen` event, the
   * sha256 of its `set.jsonl` the one the daemon sealed — once its result is the set it was asked for, of its kind, with
   * an item and, for a written set, at least its `minItems` (R28: `stopped: preparation (<set> has <n> items of the
   * <min> it needs)`); then the next step handed on. Otherwise the run ends.
   */
  async #freeze(
    ran: { readonly view: JobView; readonly result: BlockResult },
    want: {
      readonly iteration: number;
      readonly id: string;
      readonly version: number;
      readonly kind: string;
      readonly minItems: number | null;
    },
    notMade: (reason: string) => Promise<void> = (reason) =>
      this.end(`stopped: preparation (${want.id} has ${reason})`),
  ): Promise<void> {
    const key = `${want.id}.${String(want.version)}`;
    const made = (ran.result as Extract<BlockResult, { block: 'validate-evals' }>).set;
    const file = ran.view.outputs?.find((o) => o.path === 'set.jsonl');
    const other = made.id !== want.id || made.version !== want.version || made.kind !== want.kind;
    if (other || file === undefined) {
      const wrong = other
        ? `it froze ${made.id}.${String(made.version)} of kind ${made.kind}, not ${key} of kind ${want.kind}`
        : 'it sealed no set.jsonl';
      await this.end(blockFailedLine('validate-evals', `result: ${wrong}`));
      return;
    }
    if (made.items === 0) {
      await notMade('no item');
      return;
    }
    if (want.minItems !== null && made.items < want.minItems) {
      await notMade(`${String(made.items)} items of the ${String(want.minItems)} it needs`);
      return;
    }
    // R29, R34 (2): its `write` paths collected — the dropped ids to the eval side, a served set's copy to `measure`.
    await this.#collected(ran.view.id);
    await this.#job(want.iteration, 'validate-evals', ran.view, { of: key });
    await this.#ports.append({
      event: 'frozen',
      at: this.#at(),
      set: want.id,
      version: want.version,
      kind: want.kind,
      items: made.items,
      sha256: file.sha256,
      job: ran.view.id,
      written: want.version !== 0,
    });
    await this.#ports.continueWith(NEXT);
  }

  /**
   * One step of a set the team writes (R28 (2) and (3), R31; `writing.ts`): an update's working copy exported and
   * collected into the space `eval`; the eval-writer's or the eval-reviewer's consult, the texts it is given placed in
   * the space `eval` first; or the validation that freezes the last draft with the last refusals.
   */
  async #writing(
    set: SetToWrite,
    at: WritingStep,
    left: number,
    spec: Spec,
    events: readonly LedgerEvent[],
  ): Promise<void> {
    switch (at.step) {
      case 'export':
        return this.#exportWorking(set, events);
      case 'ask':
        return this.#askEval(events, spec, set, at.member, at.round, FIRST, null);
      case 'validate':
        return this.#validateWritten(set, at.round, left, events);
    }
  }

  /** R31 (a): version 0 exported as the eval-writer's working copy, a `write` path of the space `eval`, collected. */
  async #exportWorking(set: SetToWrite, events: readonly LedgerEvent[]): Promise<void> {
    if (set.supplied === null) throw new Error(`the set ${set.id} to write has no supplied version 0 to export`);
    // A set the intake placed has no folder of its own: its version 0 is exported from its frozen set (R36, Answered 70).
    const source: Readonly<Record<string, ArgumentValue>> =
      set.supplied === 'intake' ? { set: frozenJob(events, `${set.id}.0`) } : { supplied: inJob(set.supplied.path) };
    const args = { ...source, out: evalPath(workingName(set)) };
    const ran = await this.#block('export-evals', args, null);
    if (ran === null) return;
    await this.#collected(ran.view.id);
    await this.#job(set.iteration, 'export-evals', ran.view, { of: writtenKey(set) });
    await this.#ports.continueWith(NEXT);
  }

  /** R29: a job's `write` paths copied into their spaces; a refused collect is a harness defect and throws. */
  async #collected(id: string): Promise<void> {
    const answer = await this.#ports.jobs.collect(id);
    if (!answer.ok) throw new Error(`the collect of job ${id} was refused ${answer.reason}: ${answer.detail}`);
  }

  /** The specification's `inspect` job of the launch, whose sealed output holds the files the specification names. */
  #specJob(events: readonly LedgerEvent[]): string {
    const job = preludeJobs(events).find((j) => j.block === 'inspect' && j.of === 'spec');
    if (job === undefined) throw new Error('the ledger has a launch and no inspect job of the specification');
    return job.job;
  }

  /** The eval-writer or the eval-reviewer consulted on `set`'s round `round`, its texts placed in the space `eval`. */
  async #askEval(
    events: readonly LedgerEvent[],
    spec: Spec,
    set: SetToWrite,
    member: EvalMember,
    round: Round,
    attempt: Attempt,
    why: string | null,
  ): Promise<void> {
    const specJob = this.#specJob(events);
    for (const text of set.texts) {
      const { from, place } = text;
      let body: string;
      if (from !== 'intake') body = 'text' in from ? from.text : await this.#ports.specFile(specJob, from.path);
      else if (place === undefined) throw new Error(`the text ${text.name} is the intake's and names no place`);
      else body = await this.#intakeText(events, place.class, place.slot);
      await this.#ports.writeSpace('eval', text.name, body);
    }
    const lines =
      member === 'eval-writer' ? writerAsk(set, round) : reviewerAsk(set, round, draftedItems(events, set, round));
    const again = why === null ? [] : [`Your last answer was refused: ${why}. Answer again in your forms.`];
    const ask = [tagOf(set.iteration, member, attempt), ...lines, ...again].join('\n');
    const opened = await this.#ports.consult(member, ask);
    if (!opened.ok)
      await this.#evalTried(events, spec, set, { member, round }, attempt, { kind: 'refused', reason: opened.reason });
  }

  /** A gather of the preparation's writing: the answer of the consult the ledger waits for, or nothing. */
  async #writingGathered(
    events: readonly LedgerEvent[],
    spec: Spec,
    set: SetToWrite,
    at: { readonly member: EvalMember; readonly round: Round },
    input: Extract<TurnInput, { kind: 'gather' }>,
  ): Promise<void> {
    const tag = TAG.exec(input.tag);
    if (tag === null) return;
    const [, iteration, member, attempt] = tag;
    if (Number(iteration) !== set.iteration || member !== at.member) return;
    await this.#evalTried(events, spec, set, at, attempt === '1' ? FIRST : SECOND, input.tried);
  }

  /** R3 through `consultStep`: an eval member's answer read by its forms and recorded, asked once more, or the end. */
  async #evalTried(
    events: readonly LedgerEvent[],
    spec: Spec,
    set: SetToWrite,
    at: { readonly member: EvalMember; readonly round: Round },
    attempt: Attempt,
    tried: ConsultTry,
  ): Promise<void> {
    const { member, round } = at;
    const read = (text: string): FormRead<EvalAnswer> =>
      member === 'eval-writer'
        ? parseWriter(text, set, round)
        : parseReviewer(text, set, round, draftedItems(events, set, round));
    const step = consultStep(member, attempt, tried, read);
    if (step.next === 'end') {
      await this.end(step.result);
      return;
    }
    if (step.next === 'ask-again') {
      await this.#askEval(events, spec, set, member, round, SECOND, step.why);
      return;
    }
    const { items, refused } = step.value;
    const of = writtenKey(set);
    await this.#ports.append({
      event: 'consulted',
      at: this.#at(),
      iteration: set.iteration,
      member,
      of,
      round,
      items,
      refused,
    });
    await this.#ports.continueWith(NEXT);
  }

  /**
   * R31's validation of a written set's last draft, with the reviewer's last refusals: given every set frozen so far
   * but the version 0 an update revises, which it is given as `revises`; frozen as version 1. A validation that fails
   * is a set that cannot be made (R28): `stopped: preparation (<key>: <its failure>)`.
   */
  async #validateWritten(set: SetToWrite, round: Round, left: number, events: readonly LedgerEvent[]): Promise<void> {
    await this.#ports.size({ evalset: left });
    const key = writtenKey(set);
    const all = frozenSets(events);
    const revised = set.how === 'update' ? all.find((f) => f.set === set.id && f.version === 0) : undefined;
    if (set.how === 'update' && revised === undefined) throw new Error(`the update of ${set.id} has no version 0`);
    const frozen = all.filter((f) => f !== revised).map((f) => f.job);
    const ran = await this.#block(
      'validate-evals',
      {
        spec: SPEC_TARGET,
        set: set.id,
        version: WRITTEN_VERSION,
        draft: evalPath(draftName(set, round)),
        refusals: evalPath(refusalsName(set, round)),
        ...(frozen.length === 0 ? {} : { frozen }),
        ...(revised === undefined ? {} : { revises: revised.job }),
        train: rowsJob(events),
        base: this.#facts.profile.id,
        dropped: `space:eval/dropped/${key}`,
        ...(set.kind === 'loop-gate' ? {} : { measure: measureCopy(key) }),
      },
      null,
      async (result, detail) => {
        const failed = result === failureLine('validate-evals', detail);
        const cut = detail.slice(0, DETAIL_CUT);
        if (failed && set.how === 'gap') await this.#gapNotMade(set.iteration, set.id, `its validation failed: ${cut}`);
        else await this.end(failed ? `stopped: preparation (${key}: ${oneLine(cut)})` : result);
      },
    );
    if (ran === null) return;
    const want = {
      iteration: set.iteration,
      id: set.id,
      version: WRITTEN_VERSION,
      kind: set.kind,
      minItems: set.minItems,
    };
    if (set.how !== 'gap') {
      await this.#freeze(ran, want);
      return;
    }
    await this.#freeze(ran, want, (reason) => this.#gapNotMade(set.iteration, set.id, `it has ${reason}`));
  }

  /** The step of the gap the last verdict named, with the specification; null when there is none to take (R32). */
  async #gapAt(events: readonly LedgerEvent[]): Promise<{ readonly step: GapStep; readonly spec: Spec } | null> {
    const verdict = events.findLast((e): e is VerdictEvent => e.event === 'verdict');
    if (verdict === undefined || gapLine(events, verdict) === undefined) return null;
    const spec = await this.#spec(events);
    const step = gapStep(spec, events, this.#facts.chatTimeoutMs);
    return step === null ? null : { step, spec };
  }

  /** One delivery at a gap's step (R32; `gaps.ts`): the step itself, or the writer's or the reviewer's answer. */
  async #gapTurn(step: GapStep, spec: Spec, events: readonly LedgerEvent[], input: TurnInput): Promise<void> {
    if (input.kind === 'next') {
      await this.#gap(step, spec, events);
      return;
    }
    if (step.step === 'writing' && step.at.step === 'ask')
      await this.#writingGathered(events, spec, step.set, step.at, input);
  }

  /** One delivery of the defect-hunter's turn (R7; `hunt.ts`): its step, or the answer of the consult it waits for. */
  async #huntTurn(step: HuntStep, events: readonly LedgerEvent[], input: TurnInput): Promise<void> {
    const n = step.iteration;
    if (input.kind === 'gather') {
      const tag = TAG.exec(input.tag);
      if (tag === null || Number(tag[1]) !== n || tag[2] !== HUNTER) return;
      const attempt = tag[3] === '1' ? FIRST : SECOND;
      if (step.step === 'ask-lab') await this.#labTried(events, n, attempt, input.tried);
      else if (step.step === 'ask-pattern') await this.#patternTried(events, step, attempt, input.tried);
      return;
    }
    if (step.step === 'ask-lab') await this.#askLab(events, n, FIRST, null);
    else if (step.step === 'run') await this.#lab(events, step);
    else await this.#askPattern(events, step, FIRST, null);
  }

  /**
   * The defect-hunter asked for a lab script (R7): on its first try, iteration `n`'s numbers by position written into
   * the channel's space from its measuring jobs' results (Answered 69), read through the scheduler.
   */
  async #askLab(events: readonly LedgerEvent[], n: number, attempt: Attempt, why: string | null): Promise<void> {
    if (attempt === FIRST) {
      const results = await Promise.all(
        measuringJobs(events, n).map(async (j): Promise<MeasuredResult> => {
          const view = await this.#ports.jobs.status(j.job);
          if ('ok' in view) throw new Error(`the status of job ${j.job} was refused ${view.reason}: ${view.detail}`);
          if (view.result === null) throw new Error(`job ${j.job} has no result`);
          return { of: j.of as string, result: view.result as unknown as MeasuredResult['result'] };
        }),
      );
      await this.#ports.writeText(numbersName(n), numbersFile(results));
    }
    const opened = await this.#ports.consult(HUNTER, labAsk(events, n, tagOf(n, HUNTER, attempt), why));
    if (!opened.ok) await this.#labTried(events, n, attempt, { kind: 'refused', reason: opened.reason });
  }

  /**
   * R3 through `consultStep`: the defect-hunter's choice read by its forms — a script it wrote, at most 262,144 bytes,
   * that the channel's space holds — asked once more, or the end; then recorded, its `NONE` ending its turn.
   */
  async #labTried(events: readonly LedgerEvent[], n: number, attempt: Attempt, tried: ConsultTry): Promise<void> {
    const step = consultStep(HUNTER, attempt, tried, (text) => parseLab(text, events, n));
    if (step.next === 'end') return this.end(step.result, step.detail);
    if (step.next === 'ask-again') return this.#askLab(events, n, SECOND, step.why);
    const chosen = step.value;
    const at = this.#at();
    if (chosen.form === 'none') {
      await this.#ports.append({
        event: 'hunt',
        at,
        iteration: n,
        step: 'lab',
        script: null,
        block: null,
        on: null,
        job: null,
      });
      return this.#ports.continueWith(NEXT);
    }
    const fault = await this.#scriptFault(chosen.script);
    if (fault !== null)
      return attempt === FIRST
        ? this.#askLab(events, n, SECOND, fault)
        : this.end(`stopped: consult ${HUNTER} (malformed)`, fault);
    const { script, block, on, job } = chosen;
    await this.#ports.append({ event: 'hunt', at, iteration: n, step: 'lab', script, block, on, job });
    return this.#ports.continueWith(NEXT);
  }

  /** Why the channel's file `script` is no lab script (R7): unreadable, or over 262,144 bytes; null when it is one. */
  async #scriptFault(script: string): Promise<string | null> {
    let text: string;
    try {
      text = await this.#ports.readText(script);
    } catch (error) {
      return `${script} cannot be read from the channel's space (${error instanceof Error ? error.message : String(error)})`;
    }
    const bytes = Buffer.byteLength(text, 'utf8');
    return bytes > SCRIPT_MAX_BYTES
      ? `${script} is ${String(bytes)} bytes, over the ${String(SCRIPT_MAX_BYTES)} a lab script may be`
      : null;
  }

  /**
   * R7: the defect-hunter's script run as one `lab` job on the job it named, given the numbers file; its result's
   * numbers taken by `labNumbers` and nothing else. A lab is never a measurement, so a refused start, a failed job or a
   * result of another shape ends no run: it is recorded with its reason, and the turn is over.
   */
  async #lab(events: readonly LedgerEvent[], step: Extract<HuntStep, { step: 'run' }>): Promise<void> {
    const n = step.iteration;
    const args = { script: `/channel/${step.script}`, numbers: `/channel/${numbersName(n)}`, [step.block]: step.job };
    const digest = argumentsDigest(args);
    const jobs = recording(this.#ports.jobs, (job) =>
      this.#ports.append({ event: 'started', at: this.#at(), block: 'lab', job, arguments: digest }),
    );
    const adopt = openStart(events, 'lab', digest);
    const outcome = await runBlock(jobs, this.#ports.clock, {
      block: 'lab',
      module: this.#facts.module,
      arguments: args,
      profiles: this.#facts.profiles,
      resumable: false,
      boundMs: null,
      ...(adopt === null ? {} : { adopt }),
    });
    const read = outcome.ok ? labNumbers(outcome.job) : { ok: false as const, reason: outcome.detail };
    await this.#ports.append({
      event: 'hunt',
      at: this.#at(),
      iteration: n,
      step: 'ran',
      job: outcome.ok ? outcome.job.id : (outcome.started.at(-1) ?? null),
      numbers: read.ok ? read.numbers : null,
      reason: read.ok ? null : read.reason.slice(0, LAB_REASON_CHARS),
    });
    await this.#ports.continueWith(NEXT);
  }

  /** The defect-hunter given its script's numbers alone (R7). */
  async #askPattern(
    events: readonly LedgerEvent[],
    step: Extract<HuntStep, { step: 'ask-pattern' }>,
    attempt: Attempt,
    why: string | null,
  ): Promise<void> {
    const opened = await this.#ports.consult(HUNTER, patternAsk(step, tagOf(step.iteration, HUNTER, attempt), why));
    if (!opened.ok) await this.#patternTried(events, step, attempt, { kind: 'refused', reason: opened.reason });
  }

  /**
   * R3 through `consultStep`: the defect-hunter's pattern and gap, asked once more, or the end; then `screen`ed against
   * every frozen set, a match withholding both (R14), and recorded; a gap beside the analyst's is the one R32 records
   * `gap not measured: one set an iteration`.
   */
  async #patternTried(
    events: readonly LedgerEvent[],
    step: Extract<HuntStep, { step: 'ask-pattern' }>,
    attempt: Attempt,
    tried: ConsultTry,
  ): Promise<void> {
    const n = step.iteration;
    const read = consultStep(HUNTER, attempt, tried, parsePattern);
    if (read.next === 'end') return this.end(read.result, read.detail);
    if (read.next === 'ask-again') return this.#askPattern(events, step, SECOND, read.why);
    const { pattern, gap } = read.value;
    const said = [pattern, gap].filter((x): x is string => x !== null);
    let withheld = false;
    if (said.length > 0) {
      const text = await this.#ports.writeText(`lab/pattern-${String(n)}.txt`, said.join('\n'));
      const ran = await this.#block('screen', { text, frozen: frozenSets(events).map((f) => f.job) }, null);
      if (ran === null) return;
      withheld = (ran.result as Extract<BlockResult, { block: 'screen' }>).match;
      await this.#job(n, 'screen', ran.view, { of: 'pattern' });
    }
    const at = this.#at();
    await this.#ports.append({
      event: 'hunt',
      at,
      iteration: n,
      step: 'pattern',
      pattern: withheld ? null : pattern,
      gap: withheld ? null : gap,
      withheld,
    });
    const verdict = events.find((e): e is VerdictEvent => e.event === 'verdict' && e.iteration === n);
    if (!withheld && gap !== null && verdict?.gap !== undefined) {
      const spec = await this.#spec(events);
      await this.#ports.append({
        event: 'gap',
        at,
        iteration: n,
        by: HUNTER,
        set: 'none',
        outcome: ONE_AN_ITERATION,
        tried: gapsTried(events),
        of: spec.evals.maxNewSets,
      });
    }
    return this.#ports.continueWith(NEXT);
  }

  /** R32's `gap` event: what came of iteration `n`'s gap, and how many sets the run has tried of how many. */
  async #gapEvent(n: number, id: string, tried: number, outcome: string): Promise<void> {
    const events = await this.#ports.events();
    const spec = await this.#spec(events);
    const verdict = events.find((e): e is VerdictEvent => e.event === 'verdict' && e.iteration === n);
    const by = verdict === undefined ? undefined : gapLine(events, verdict)?.by;
    if (by === undefined) throw new Error(`iteration ${String(n)} named no gap`);
    await this.#ports.append({
      event: 'gap',
      at: this.#at(),
      iteration: n,
      by,
      set: id,
      outcome,
      tried,
      of: spec.evals.maxNewSets,
    });
  }

  /** R32: a gap set that cannot be made, or would show nothing, joins nothing; the try counts, and the run goes on. */
  async #gapNotMade(n: number, id: string, reason: string): Promise<void> {
    await this.#gapEvent(n, id, gapNumber(id), `gap not measured: ${id} (${reason})`);
    await this.#ports.continueWith(NEXT);
  }

  /** One step of a gap's new set (R32; `gaps.ts`). */
  async #gap(step: GapStep, spec: Spec, events: readonly LedgerEvent[]): Promise<void> {
    const n = events.findLast((e) => e.event === 'verdict')?.iteration ?? 0;
    switch (step.step) {
      case 'bound': {
        const max = String(spec.evals.maxNewSets);
        await this.#gapEvent(
          n,
          step.id,
          step.tried,
          `gap not measured: ${String(step.tried)} of ${max} new sets written`,
        );
        return this.#ports.continueWith(NEXT);
      }
      case 'screen':
        return this.#screenGap(events, n, step.id, step.line);
      case 'writing':
        return this.#writing(step.set, step.at, 1, spec, events);
      case 'reading': {
        if (step.sized) {
          const sets = [{ runtime: step.set.runtime, items: step.frozen.items, defects: false }];
          await this.#ports.size({ reading: readingPosts(sets, BASE_READINGS + 1, this.#facts.chatTimeoutMs) });
        }
        return this.#reading(step.iteration, events, step);
      }
      case 'outside': {
        const [least, most] = step.band;
        const passes = `the base passes ${step.median.toFixed(1)}, outside ${String(least)} to ${String(most)}`;
        return this.#gapNotMade(n, step.id, passes);
      }
      case 'join':
        return this.#join(events, n, step);
    }
  }

  /** R14 (3), R32: the gap's line screened against the training set before an evaluation member is given it. */
  async #screenGap(events: readonly LedgerEvent[], n: number, id: string, line: string): Promise<void> {
    const text = await this.#ports.writeText(`gaps/iteration-${String(n)}.txt`, line);
    const ran = await this.#block('screen', { text, train: rowsJob(events) }, null);
    if (ran === null) return;
    const { match } = ran.result as Extract<BlockResult, { block: 'screen' }>;
    await this.#job(n, 'screen', ran.view, { of: id });
    if (match) {
      await this.#gapNotMade(n, id, 'its line matches a training row');
      return;
    }
    await this.#ports.continueWith(NEXT);
  }

  /**
   * R32's join: the base's median on the new set and the best's number, as `reading` events with their hours; the
   * threshold of its measure beside the earlier ones; and its objective, `behaviour.pass-pct` above the base's median,
   * from the next iteration on. Nothing earlier is moved or removed.
   */
  async #join(events: readonly LedgerEvent[], n: number, step: Extract<GapStep, { step: 'join' }>): Promise<void> {
    const key = `${step.id}.${String(WRITTEN_VERSION)}`;
    const measure = `${GAP_MEASURE}@${key}`;
    const best = bestIteration(events);
    const scoreOf = (iteration: number, reading: number): number => {
      const x = readingJob(events, { iteration, set: key, reading }, 'score')?.numbers?.[measure];
      if (x === undefined)
        throw new Error(`iteration ${String(iteration)} has no ${measure} of reading ${String(reading)}`);
      return x;
    };
    const hoursOf = (iteration: number, readings: number): { wallClockHours: number; gpuHours: number } => {
      const of = (e: LedgerEvent): boolean =>
        'iteration' in e && e.iteration === iteration && 'reading' in e && (e.reading ?? 0) <= readings;
      const gpu = events.reduce(
        (sum, e) => (e.event === 'collected' && e.set === key && of(e) ? sum + e.seconds / SECONDS_AN_HOUR : sum),
        0,
      );
      const jobs = events.reduce(
        (sum, e) => (e.event === 'job' && e.of === key && of(e) ? sum + (e.hours ?? 0) : sum),
        0,
      );
      return { wallClockHours: jobs + gpu, gpuHours: gpu };
    };
    const base = Array.from({ length: BASE_READINGS }, (_, i) => scoreOf(0, i + 1)) as [number, number, number];
    const reading = (iteration: number, x: number, readings: number): LedgerEvent => ({
      event: 'reading',
      at: this.#at(),
      iteration,
      numbers: { [measure]: x },
      ...hoursOf(iteration, readings),
    });
    await this.#ports.append(reading(0, step.median, BASE_READINGS));
    const bestOnIt = best === 0 ? step.median : scoreOf(best, 1);
    if (best !== 0) await this.#ports.append(reading(best, bestOnIt, 1));
    const threshold = thresholdOf(base, step.frozen.items, null);
    const earlier = events.findLast((e) => e.event === 'thresholds')?.values ?? {};
    await this.#ports.append({ event: 'thresholds', at: this.#at(), values: { ...earlier, [measure]: threshold } });
    const spec = await this.#spec(events);
    const band = spec.evals.gap?.basePassPct;
    if (band === undefined) throw new Error('a gap set joined with no evals.gap in the specification');
    await this.#ports.append({
      event: 'objective',
      at: this.#at(),
      measure: GAP_MEASURE,
      set: step.id,
      version: WRITTEN_VERSION,
      compare: 'above',
      value: step.median,
      tolerance: null,
      threshold,
      from: { iteration: n, gap: step.line },
      band: [band[0], band[1]],
      bestOnIt,
    });
    await this.#ports.continueWith(NEXT);
  }

  /** The preparation's end (R28): the `prepared` event, every frozen set by key. */
  async #prepared(events: readonly LedgerEvent[]): Promise<void> {
    const sets = frozenSets(events).map(keyOf);
    await this.#ports.append({ event: 'prepared', at: this.#at(), sets, ...preparedDatasets(events) });
    await this.#ports.continueWith(NEXT);
  }

  /**
   * R28 (4), one step of the public datasets (`public.ts`; the plan's Answered 68): the eval-builder asked for its next
   * choice; a staged dataset's licence file read by `inspect` into the space `measure`; one of its two readings asked;
   * its `adapt-dataset`; its `validate-evals`, frozen as a reported set (Answered 26); or, once none is left, the
   * `prepared` event.
   */
  async #public(spec: Spec, events: readonly LedgerEvent[]): Promise<void> {
    const at = publicStep(events);
    if (at === null) return this.#prepared(events);
    switch (at.step) {
      case 'select':
        return this.#askBuilder(events, spec, FIRST, null);
      case 'licence-text':
        return this.#licenceText(at.entry, at.file);
      case 'read':
        return this.#askLicence(events, spec, at.entry, at.member, FIRST, null);
      case 'adapt':
        return this.#adapt(at.entry, at.measure);
      case 'validate':
        return this.#validatePublic(at, events);
    }
  }

  /** A gather of the public datasets: the answer of the consult the ledger waits for, or nothing. */
  async #publicGathered(
    events: readonly LedgerEvent[],
    spec: Spec,
    input: Extract<TurnInput, { kind: 'gather' }>,
  ): Promise<void> {
    const at = publicStep(events);
    const tag = TAG.exec(input.tag);
    if (at === null || tag === null || Number(tag[1]) !== 0) return;
    const attempt = tag[3] === '1' ? FIRST : SECOND;
    if (at.step === 'select' && tag[2] === BUILDER) await this.#builderTried(events, spec, attempt, input.tried);
    else if (at.step === 'read' && tag[2] === at.member)
      await this.#licenceTried(events, spec, at.entry, at.member, attempt, input.tried);
  }

  /** The eval-builder asked for its next choice, the channel sized for it (R25). */
  async #askBuilder(events: readonly LedgerEvent[], spec: Spec, attempt: Attempt, why: string | null): Promise<void> {
    await this.#ports.size({ evalset: 1 });
    const opened = await this.#ports.consult(BUILDER, selectionAsk(events, tagOf(0, BUILDER, attempt), why));
    if (!opened.ok) await this.#builderTried(events, spec, attempt, { kind: 'refused', reason: opened.reason });
  }

  /**
   * R3 through `consultStep`: the eval-builder's choice read by its forms, asked once more, or the end; then the search
   * or the stage made through the daemon's routes and recorded with its answer, or its `DONE` (R20, R28 (4)).
   */
  async #builderTried(events: readonly LedgerEvent[], spec: Spec, attempt: Attempt, tried: ConsultTry): Promise<void> {
    const step = consultStep(BUILDER, attempt, tried, (text) => parseSelection(text, events));
    if (step.next === 'end') return this.end(step.result);
    if (step.next === 'ask-again') return this.#askBuilder(events, spec, SECOND, step.why);
    const chosen = step.value;
    const at = this.#at();
    if (chosen.form === 'done') await this.#ports.append({ event: 'dataset', at, step: 'done' });
    else if (chosen.form === 'search') {
      const got = await this.#ports.datasets.search(chosen.query);
      await this.#ports.append(
        got.ok
          ? { event: 'dataset', at, step: 'search', results: got.results, refused: null }
          : { event: 'dataset', at, step: 'search', results: [], refused: refusalText(got.reason, got.detail) },
      );
    } else {
      const { repo, measure } = chosen;
      const got = await this.#ports.datasets.stage({ repo, measure });
      await this.#ports.append(
        got.ok
          ? {
              event: 'dataset',
              at,
              step: 'stage',
              repo,
              measure,
              entry: got.entry,
              revision: got.revision,
              licenceFile: licenceFileOf(got.files),
              refused: null,
            }
          : {
              event: 'dataset',
              at,
              step: 'stage',
              repo,
              measure,
              entry: null,
              revision: null,
              licenceFile: null,
              refused: refusalText(got.reason, got.detail),
            },
      );
    }
    return this.#ports.continueWith(NEXT);
  }

  /**
   * A staged dataset's licence file read by `inspect` (R20a: "the licence file's text"), copied into the space
   * `measure`, which the director alone mounts; one over 65,536 bytes is left out, since no member is given more.
   */
  async #licenceText(entry: string, file: string): Promise<void> {
    const ran = await this.#block(
      'inspect',
      { target: inJob(`${stagedFolder(entry)}/${file}`), intake: licenceWrite(entry) },
      null,
    );
    if (ran === null) return;
    await this.#collected(ran.view.id);
    await this.#job(0, 'inspect', ran.view, { of: licenceOf(entry) });
    const { bytes } = ran.result as Extract<BlockResult, { block: 'inspect' }>;
    if (bytes > LICENCE_TEXT_MAX_BYTES)
      await this.#ports.append({
        event: 'dataset',
        at: this.#at(),
        step: 'decided',
        entry,
        licence: null,
        reason: `its licence file is ${String(bytes)} bytes, over the ${String(LICENCE_TEXT_MAX_BYTES)} a member is given`,
      });
    await this.#ports.continueWith(NEXT);
  }

  /** The text of `entry`'s licence file, as `inspect` copied it into the space `measure`. */
  async #licence(events: readonly LedgerEvent[], entry: string): Promise<string> {
    const staged = stagedWithLicence(events).find((s) => s.entry === entry);
    if (staged === undefined) throw new Error(`the dataset ${entry} was not staged with a licence file`);
    return this.#ports.measure.readText(licenceCopy(entry, staged.licenceFile));
  }

  /** One of a licence's two readers asked (R20a), the channel sized for it (R25). */
  async #askLicence(
    events: readonly LedgerEvent[],
    spec: Spec,
    entry: string,
    member: LicenceMember,
    attempt: Attempt,
    why: string | null,
  ): Promise<void> {
    await this.#ports.size({ evalset: 1 });
    const text = await this.#licence(events, entry);
    const ask = licenceAsk({ events, entry, member, text, tag: tagOf(0, member, attempt), why });
    const opened = await this.#ports.consult(member, ask);
    if (!opened.ok)
      await this.#licenceTried(events, spec, entry, member, attempt, { kind: 'refused', reason: opened.reason });
  }

  /**
   * R3 through `consultStep`: a licence reader's answer read by its forms and recorded, asked once more, or the end;
   * then, once the reading that decides is in — the eval-builder's `LICENCE unclear`, or the analyst's check — R20a's
   * decision, the licence used or the reason the dataset is left out.
   */
  async #licenceTried(
    events: readonly LedgerEvent[],
    spec: Spec,
    entry: string,
    member: LicenceMember,
    attempt: Attempt,
    tried: ConsultTry,
  ): Promise<void> {
    const at = this.#at();
    let reading: LedgerEvent;
    if (member === 'eval-builder') {
      const step = consultStep(member, attempt, tried, parseReading);
      if (step.next === 'end') return this.end(step.result);
      if (step.next === 'ask-again') return this.#askLicence(events, spec, entry, member, SECOND, step.why);
      reading = { event: 'dataset', at, step: 'reading', entry, member, ...step.value };
    } else {
      const step = consultStep(member, attempt, tried, parseCheck);
      if (step.next === 'end') return this.end(step.result);
      if (step.next === 'ask-again') return this.#askLicence(events, spec, entry, member, SECOND, step.why);
      reading = { event: 'dataset', at, step: 'reading', entry, member, ...step.value };
    }
    await this.#ports.append(reading);
    const after = [...events, reading];
    const unclear = member === 'eval-builder' && 'licence' in reading && reading.licence === null;
    if (member === 'analyst' || unclear) {
      const decision = decide(after, entry, await this.#licence(events, entry), spec.data.publicLicences);
      await this.#ports.append({ event: 'dataset', at, step: 'decided', entry, ...decision });
    }
    return this.#ports.continueWith(NEXT);
  }

  /** R20, R31: a dataset decided used adapted to its measure's items, at most 2,000, the count left out recorded. */
  async #adapt(entry: string, measure: string): Promise<void> {
    const ran = await this.#block('adapt-dataset', { dataset: inJob(stagedFolder(entry)), measure }, null);
    if (ran === null) return;
    const { items, leftOut } = ran.result as Extract<BlockResult, { block: 'adapt-dataset' }>;
    await this.#job(0, 'adapt-dataset', ran.view, { of: adaptOf(entry), numbers: { items, leftOut } });
    await this.#ports.continueWith(NEXT);
  }

  /**
   * R2, R31: a dataset's adapted items validated and frozen as version 0 of its public set, given every set frozen so far
   * and the training set, its served copy written into the space `measure`; a reported set (Answered 26).
   */
  async #validatePublic(at: Extract<PublicStep, { step: 'validate' }>, events: readonly LedgerEvent[]): Promise<void> {
    const key = `${at.set}.0`;
    const frozen = frozenSets(events).map((f) => f.job);
    const ran = await this.#block(
      'validate-evals',
      {
        spec: SPEC_TARGET,
        set: at.set,
        version: 0,
        adapted: at.adapted,
        ...(frozen.length === 0 ? {} : { frozen }),
        train: rowsJob(events),
        base: this.#facts.profile.id,
        dropped: `space:eval/dropped/${key}`,
        measure: measureCopy(key),
      },
      null,
    );
    if (ran === null) return;
    await this.#freeze(ran, { iteration: 0, id: at.set, version: 0, kind: at.kind, minItems: null });
  }

  /** R14 (3): `leak` of the training set against every frozen set and, when it lists any file, `input/`. */
  async #leak(events: readonly LedgerEvent[]): Promise<void> {
    return this.#leakOf(events, 0, rowsJob(events));
  }

  /** R14 (3): `leak` of iteration `n`'s training set `set` before its training block; a match ends `stopped: leak`. */
  async #leakOf(events: readonly LedgerEvent[], n: number, set: string): Promise<void> {
    const listed = preludeJobs(events).find((j) => j.block === 'inspect' && j.of === 'input')?.files ?? 0;
    const ran = await this.#block(
      'leak',
      {
        set,
        frozen: frozenSets(events).map((f) => f.job),
        ...(listed > 0 ? { input: inJob('input') } : {}),
      },
      null,
    );
    if (ran === null) return;
    if ((ran.result as Extract<BlockResult, { block: 'leak' }>).matches > 0) {
      await this.end('stopped: leak');
      return;
    }
    await this.#job(n, 'leak', ran.view, { of: 'rows' });
    await this.#ports.continueWith(NEXT);
  }

  /**
   * R14 (4), R36: each file of notes — the specification's own, or those the intake applied — `screen`ed against every
   * frozen set in path order, a match withholding the file whole, `matches-a-held-out-item`; then the `notes` event.
   */
  async #notes(
    files: readonly { readonly path: string; readonly target: string }[],
    events: readonly LedgerEvent[],
  ): Promise<void> {
    const screened: { readonly path: string; readonly given: boolean; readonly code?: string }[] = [];
    let bytes = 0;
    for (const { path, target } of files) {
      const ran = await this.#block('screen', { text: target, frozen: frozenSets(events).map((f) => f.job) }, null);
      if (ran === null) return;
      const { match } = ran.result as Extract<BlockResult, { block: 'screen' }>;
      await this.#job(0, 'screen', ran.view, { of: 'notes' });
      if (match) {
        screened.push({ path, given: false, code: 'matches-a-held-out-item' });
        continue;
      }
      // R36: at most 65,536 bytes of notes in all, in path order, each file whole (Answered 78).
      const text = await this.#notesText(events, path);
      const size = text === null ? null : new TextEncoder().encode(text).length;
      if (size === null || bytes + size > NOTES_MOST) {
        screened.push({ path, given: false, code: PAST_NOTES_BOUND });
        continue;
      }
      bytes += size;
      screened.push({ path, given: true });
    }
    await this.#ports.append({ event: 'notes', at: this.#at(), files: screened });
    await this.#ports.continueWith(NEXT);
  }

  /**
   * A file of notes as text (R36): the specification's own from its `inspect` job's sealed output, one the intake
   * applied from its copy in the space `intake`, null when `inspect` made none.
   */
  async #notesText(events: readonly LedgerEvent[], path: string): Promise<string | null> {
    const intake = intakeOf(events);
    const applied = intake?.files.some((f) => f.path === path && f.class === 'notes' && f.applied !== undefined);
    if (applied !== true) return this.#ports.specFile(this.#specJob(events), path);
    return this.#copyOf(events, await this.#listing(events), path);
  }

  /** The notes given to the strategist and the analyst (R36, Answered 78): each file the `notes` event gave, in order. */
  async #givenNotes(
    events: readonly LedgerEvent[],
  ): Promise<readonly { readonly path: string; readonly text: string }[]> {
    const notes = events.find((e) => e.event === 'notes');
    if (notes?.event !== 'notes') return [];
    const given: { readonly path: string; readonly text: string }[] = [];
    for (const f of notes.files) {
      if (!f.given) continue;
      const text = await this.#notesText(events, f.path);
      if (text === null) throw new Error(`the notes file ${f.path} was given and has no text now`);
      given.push({ path: f.path, text });
    }
    return given;
  }

  /** R10: the posts of the three readings sized (R25), then `parity`, its fused file's tensor count checked (R16). */
  async #parity(spec: Spec, events: readonly LedgerEvent[]): Promise<void> {
    const frozen = frozenSets(events);
    const sets = readingsAt('parity', frozen, parityInForce(spec, frozen));
    const items = new Map(frozen.map((f) => [keyOf(f), f.items]));
    const posts = readingPosts(
      sets.map((r) => ({ runtime: r.runtime, items: items.get(r.set) as number, defects: r.defects })),
      PARITY_READINGS,
      this.#facts.chatTimeoutMs,
    );
    await this.#ports.size({ reading: posts });
    const ran = await this.#block('parity', { base: this.#facts.profile.id }, null);
    if (ran === null) return;
    const fault = tensorFault(ran.result as Extract<BlockResult, { block: 'parity' }>, this.#facts.profile);
    if (fault !== null) {
      await this.end(fault);
      return;
    }
    await this.#job(0, 'parity', ran.view);
    await this.#ports.continueWith(NEXT);
  }

  /** R10: the quantise of `parity`'s empty fuse, its chat template checked at `parity` (R16). */
  async #parityQuantise(events: readonly LedgerEvent[]): Promise<void> {
    const ran = await this.#block('quantise', { parity: preludeJob(events, 'parity') }, null);
    if (ran === null) return;
    const result = ran.result as Extract<BlockResult, { block: 'quantise' }>;
    const fault = templateFault('parity', result, this.#facts.profile);
    if (fault !== null) {
      await this.end(fault);
      return;
    }
    await this.#job(0, 'quantise', ran.view);
    await this.#ports.continueWith(NEXT);
  }

  /** One step of one reading of a frozen set (R10, R34), at iteration `n`: 0 for the base at `parity`. */
  async #reading(
    n: number,
    events: readonly LedgerEvent[],
    step: {
      readonly set: SetReading;
      readonly frozen: FrozenEvent;
      readonly reading: number;
      readonly arm?: number;
      readonly at: ReadingStep;
    },
  ): Promise<void> {
    const of = readingOf(n, step.set.set, step.reading, step.arm);
    const at = step.at;
    switch (at.step) {
      case 'measure':
        return this.#measured(n, events, of, step.frozen);
      case 'serve':
        return this.#serve(n, events, of);
      case 'collect':
        return this.#collect(of, step.frozen, at);
      case 'score':
        return this.#score(of, step.frozen);
      case 'remove':
        return this.#remove(of, at.served);
      case 'defects':
        return this.#defects(n, events, of, step.frozen, at.score);
    }
  }

  /** A measuring block's numbers, its set checked against the frozen one, keyed `<measure>@<set>.<version>`. */
  async #measuring(
    block: 'measure' | 'score' | 'defects',
    args: Readonly<Record<string, ArgumentValue>>,
    of: ReadingOf,
    frozen: FrozenEvent,
  ): Promise<{ readonly view: JobView; readonly numbers: Readonly<Record<string, number>> } | null> {
    const ran = await this.#block(block, args, null);
    if (ran === null) return null;
    const result = ran.result as Extract<BlockResult, { block: 'measure' | 'score' | 'defects' }>;
    const wrong = setMismatch(result.set, frozen);
    if (wrong !== null) {
      await this.end(blockFailedLine(block, `result: ${wrong}`));
      return null;
    }
    const numbers = Object.fromEntries(Object.entries(result.numbers).map(([m, x]) => [`${m}@${of.set}`, x]));
    return { view: ran.view, numbers };
  }

  /** An `mlx` reading (R10, R16): the `measure` block on the base, with the iteration's adapter after iteration 0. */
  async #measured(n: number, events: readonly LedgerEvent[], of: ReadingOf, frozen: FrozenEvent): Promise<void> {
    // The release check takes an `mlx` measure from the fused safetensors alone (R16); an iteration, with its adapter.
    const from = (): Readonly<Record<string, ArgumentValue>> =>
      of.reading === RELEASE_READING
        ? { fused: jobOf(events, n, 'fuse') }
        : { adapter: jobOf(events, n, 'train', of.arm ?? standingArm(events, n)) };
    const adapter: Readonly<Record<string, ArgumentValue>> = n === 0 ? {} : from();
    const ran = await this.#measuring(
      'measure',
      { base: this.#facts.profile.id, set: frozen.job, ...adapter },
      of,
      frozen,
    );
    if (ran === null) return;
    const hours = msOf(ran.view) / MS_PER_HOUR;
    await this.#job(n, 'measure', ran.view, {
      of: of.set,
      reading: of.reading,
      numbers: ran.numbers,
      hours,
      ...armOf(of),
    });
    await this.#ports.continueWith(NEXT);
  }

  /** R33, R34 (1): the iteration's quantised file served as the profile's `servedAs`, its server recorded. */
  async #serve(n: number, events: readonly LedgerEvent[], of: ReadingOf): Promise<void> {
    const served = await this.#served(n, events, of.arm);
    if (!served.ok) {
      await this.end(served.result);
      return;
    }
    await this.#ports.append({ ...served.event, set: of.set, reading: of.reading, ...armOf(of) });
    await this.#ports.continueWith(NEXT);
  }

  /** R33's POST for iteration `n`'s quantised file: the `served` event it answers, or the run's line. */
  async #served(
    n: number,
    events: readonly LedgerEvent[],
    arm?: number,
  ): Promise<{ readonly ok: true; readonly event: ServedEvent } | { readonly ok: false; readonly result: string }> {
    const quantised =
      n === 0 ? preludeJob(events, 'quantise') : jobOf(events, n, 'quantise', arm ?? standingArm(events, n));
    const view = await this.#ports.jobs.status(quantised);
    if (isRefusal(view)) throw new Error(`the quantise job ${quantised} could not be read: ${view.reason}`);
    const files = (view.outputs ?? []).filter((o) => o.path.endsWith('.gguf'));
    const file = files[0];
    if (files.length !== 1 || file === undefined)
      throw new Error(`the quantise job ${quantised} sealed ${String(files.length)} .gguf files, not one`);
    const { profile, servedPeakGiB } = this.#facts;
    const answer = await this.#ports.runModels.post({
      job: quantised,
      path: file.path,
      sha256: file.sha256,
      size: file.size,
      base: profile.servedAs,
      peakGiB: servedPeakGiB,
      chatTemplateSha256: profile.chatTemplateSha256,
    });
    if (!answer.ok) return { ok: false, result: serveRefusal(answer) };
    return {
      ok: true,
      event: {
        event: 'served',
        at: this.#at(),
        iteration: n,
        model: answer.model,
        base: profile.servedAs,
        sha256: file.sha256,
        server: answer.server,
        chatTemplateSha256: profile.chatTemplateSha256,
        arguments: 'R37',
      },
    };
  }

  /**
   * R34 (2): one chunk of a served reading. Its serve is asked again first, so that a resumed reading re-enters at its
   * first chunk with no event only on the server it recorded (`reentry`), and a reading answered by another server is
   * void and served again; before the first chunk the space `measure`'s copy of the set is checked against the frozen
   * set's sha256.
   */
  async #collect(of: ReadingOf, frozen: FrozenEvent, at: Extract<ReadingStep, { step: 'collect' }>): Promise<void> {
    const events = await this.#ports.events();
    const again = await this.#served(of.iteration, events, of.arm);
    if (!again.ok) {
      await this.end(again.result);
      return;
    }
    const name = transcriptsName(of);
    const bytes = await this.#ports.measure.read(measureCopyFile(of.set));
    const checked = checkSetFile(bytes, frozen.sha256);
    if (!checked.ok) {
      await this.end(checked.result);
      return;
    }
    if (again.event.server !== at.served.server) {
      await this.#void(of, name, again.event);
      return;
    }
    const kept = reentry({
      served: at.served.server,
      posted: again.event.server,
      collectedTo: at.collectedTo,
      transcripts: at.collectedTo === 0 ? '' : await this.#ports.measure.readText(name),
    });
    const items = parseFrozenSet(new TextDecoder().decode(bytes), servedKind(frozen.kind));
    const outcome = await collectChunk({
      gateway: this.#ports.gateway,
      clock: this.#ports.clock,
      set: of.set,
      items,
      from: at.chunk.from,
      to: at.chunk.to,
      model: at.served.model,
      server: at.served.server,
    });
    if (!outcome.ok && outcome.void) {
      await this.#void(of, name, null);
      return;
    }
    if (!outcome.ok) {
      await this.end(outcome.result);
      return;
    }
    await this.#ports.measure.write(name, kept.transcripts + transcriptsText(outcome.lines));
    await this.#ports.append({
      event: 'collected',
      at: this.#at(),
      iteration: of.iteration,
      set: of.set,
      ...at.chunk,
      retried: outcome.retried,
      seconds: outcome.seconds,
      reading: of.reading,
      ...armOf(of),
    });
    await this.#ports.continueWith(NEXT);
  }

  async #job(n: number, block: Block, view: JobView, extra: JobExtra = {}): Promise<void> {
    await this.#ports.append({
      event: 'job',
      at: this.#at(),
      iteration: n,
      block,
      job: view.id,
      state: view.state,
      ...extra,
    });
  }

  /** One block's job; its read result, or the run ended with its line (null). */
  async #block(
    block: Block,
    args: Readonly<Record<string, ArgumentValue>>,
    boundMs: number | null,
    failed: (result: string, detail: string, started: readonly string[]) => Promise<void> = (result, detail) =>
      this.end(result, detail),
  ): Promise<{ readonly view: JobView; readonly result: BlockResult } | null> {
    // R4: once launched, each start is a `started` line, and a step re-entered after a daemon's stop waits on the job
    // its line names (resume.ts); before the launch nothing is recorded, so a refused specification leaves no line.
    const ledger = await this.#ports.events();
    const launched = ledger.some((e) => e.event === 'launch');
    const digest = argumentsDigest(args);
    const adopt = launched ? openStart(ledger, block, digest) : null;
    const jobs = launched
      ? recording(this.#ports.jobs, (job) =>
          this.#ports.append({ event: 'started', at: this.#at(), block, job, arguments: digest }),
        )
      : this.#ports.jobs;
    const outcome = await runBlock(jobs, this.#ports.clock, {
      block,
      module: this.#facts.module,
      arguments: args,
      profiles: this.#facts.profiles,
      resumable: this.#facts.resumable(block),
      boundMs,
      ...(adopt === null ? {} : { adopt }),
    });
    if (!outcome.ok) {
      await failed(outcome.result, outcome.detail, outcome.started);
      return null;
    }
    const read = readResult(block, outcome.job.result, givenOf(block, argumentsOf(block, args, this.#facts.profiles)));
    if (!read.ok) {
      await this.end(read.result);
      return null;
    }
    return { view: outcome.job, result: read.result };
  }

  /** R2: the specification's `inspect` again, and the specification and every frozen set as the ledger recorded them. */
  async #inspect(events: readonly LedgerEvent[], n: number): Promise<void> {
    // R25: the iteration and its readings sized before it starts; a sweep's other arms once it is pre-registered.
    await this.#ports.size({ iteration: 1, reading: this.#readingPosts(events) });
    const ran = await this.#block('inspect', { spec: JOB_FOLDER, copy: SPEC_COPY }, null);
    if (ran === null) return;
    const spec = ran.view.outputs?.find((o) => o.path === 'spec.json');
    if (spec === undefined) throw new Error(`inspect job ${ran.view.id} sealed no spec.json`);
    const fault = await iterationStartFault({
      events,
      specSha256: spec.sha256,
      status: (id) => this.#ports.jobs.status(id),
    });
    if (fault !== null) {
      await this.end(fault.result);
      return;
    }
    await this.#job(n, 'inspect', ran.view);
    await this.#ports.continueWith(NEXT);
  }

  /** R25: the `reading` posts one reading of every set in force needs. */
  #readingPosts(events: readonly LedgerEvent[]): number {
    const frozen = frozenSets(events);
    const items = new Map(frozen.map((f) => [keyOf(f), f.items]));
    const sets = readingsAt('iteration', frozen, inForceOf(events)).map((r) => ({
      runtime: r.runtime,
      items: items.get(r.set) as number,
      defects: r.defects,
    }));
    return readingPosts(sets, 1, this.#facts.chatTimeoutMs);
  }

  async #ask(events: readonly LedgerEvent[], n: number, attempt: Attempt, why: string | null): Promise<void> {
    const opened = await this.#ports.consult(
      'strategist',
      strategistAsk(events, n, attempt, why, await this.#givenNotes(events)),
    );
    if (!opened.ok) await this.#strategistTried(events, n, attempt, { kind: 'refused', reason: opened.reason });
  }

  /** R13 through `consultStep`: an answer read by the strategist's forms and verified, asked once more, or the end. */
  async #strategistTried(
    events: readonly LedgerEvent[],
    n: number,
    attempt: Attempt,
    tried: ConsultTry,
  ): Promise<void> {
    const objectives = objectivesInForce(events).map((o) => ({ measure: o.measure, set: o.set }));
    const step: ConsultStep<PreregistrationEvent> = consultStep('strategist', attempt, tried, (text) => {
      const answer = parseStrategist(text, objectives, events);
      if (!answer.ok) return answer;
      const parent = parentOf(events, answer.actsOn);
      const was = trainedOf(events, parent, this.#facts);
      const onParent = events.filter(
        (e): e is PreregistrationEvent => e.event === 'preregistration' && e.parent === parent,
      );
      if (answer.change === null) {
        // R3a, R13 (Answered 48, 63): each arm checked before any trains, the same sweep not tried on this parent.
        const { over, values } = answer.sweep;
        const sweep = { over, arms: values.length, values };
        const draft: PreregistrationEvent = {
          event: 'preregistration',
          at: this.#at(),
          iteration: n,
          parent,
          kind: over === 'seed' ? 'seed' : 'recipe',
          target: over,
          value: null,
          actsOn: answer.actsOn,
          predictions: answer.predictions,
          sweep,
          text: answer.text,
          trained: was,
        };
        const swept = onParent.flatMap((e) => (e.sweep === null ? [] : [e.sweep]));
        const verified = verifySweep(
          answer.sweep,
          was,
          values.map((_, arm) => armTrained(draft, arm)),
          swept,
        );
        return verified.ok ? { ok: true, value: draft } : verified;
      }
      const trained = applied(answer.change, was);
      // A change already tried on the parent: an iteration's own, or each arm of a field sweep (Answered 63).
      const tried = onParent.flatMap((e) =>
        armsOfPrereg(e)
          .map((arm) => (e.sweep?.over === 'seed' ? null : changeOfPreregistration(e, arm ?? null)))
          .filter((c) => c !== null),
      );
      const verified = verifyChange(answer.change, was, trained, tried);
      if (!verified.ok) return verified;
      const value = answer.change.kind === 'recipe' ? answer.change.value : null;
      const { kind, target } = answer.change;
      return {
        ok: true,
        value: {
          event: 'preregistration',
          at: this.#at(),
          iteration: n,
          parent,
          kind,
          target,
          value,
          actsOn: answer.actsOn,
          predictions: answer.predictions,
          sweep: null,
          text: answer.text,
          trained,
        },
      };
    });
    if (step.next === 'end') {
      await this.end(step.result);
      return;
    }
    if (step.next === 'ask-again') {
      await this.#ask(events, n, SECOND, step.why);
      return;
    }
    await this.#ports.append(step.value);
    // R13: the previous iteration's standing settled, and the stall, the budget and the ceiling checked, before going on.
    const after = [...events, step.value];
    const previous = standings(after, false, this.#facts.defaults).find((s) => s.iteration === n - 1);
    if (previous !== undefined && previous.standing !== 'pending') {
      await this.#ports.append({
        event: 'standing',
        at: this.#at(),
        iteration: n - 1,
        standing: previous.standing,
        by: n,
      });
      await this.#discard(await this.#ports.events(), n - 1, previous.standing);
    }
    const ends = runEnd(await this.#ports.events(), this.#ports.clock(), this.#facts.defaults);
    if (ends !== null) {
      await this.end(ends.result);
      return;
    }
    // R25: the iteration's inspect sized one arm; a sweep's other arms, and their readings, are sized now (Answered 63).
    if (step.value.sweep !== null) {
      const others = step.value.sweep.arms - 1;
      await this.#ports.size({ iteration: others, reading: this.#readingPosts(events) * others });
    }
    await this.#ports.continueWith(NEXT);
  }

  /** R3b: the director's own bound on a job of `block` declaring `work`, from this run's succeeded jobs of it. */
  async #boundOf(events: readonly LedgerEvent[], block: Block, work: number, workOf: (r: BlockResult) => number) {
    const ids = events.flatMap((x) =>
      x.event === 'job' && x.block === block && x.state === 'succeeded' ? [x.job] : [],
    );
    const done = await Promise.all(
      ids.map(async (id): Promise<DoneJob> => {
        const view = await this.#ports.jobs.status(id);
        if (isRefusal(view)) throw new Error(`the ${block} job ${id} could not be read: ${view.reason}`);
        return { block, work: workOf(view.result as unknown as BlockResult), ms: msOf(view) };
      }),
    );
    return directorBoundMs(block, work, done);
  }

  /** Iteration `n`'s `train` — a sweep's arm `arm`'s, its recipe the arm's (Answered 63) — with R3b's own bound. */
  async #train(events: readonly LedgerEvent[], n: number, arm: number | undefined): Promise<void> {
    const prereg = preregOf(events, n);
    if (prereg === undefined) throw new Error(`iteration ${String(n)} has no pre-registration`);
    const set = setJobOf(events, n);
    const rows = await this.#ports.jobs.status(set);
    if (isRefusal(rows)) throw new Error(`the import-rows job ${set} could not be read: ${rows.reason}`);
    const tokens = (rows.result as { readonly tokens: number } | null)?.tokens;
    if (typeof tokens !== 'number') throw new Error(`the import-rows job ${set} holds no tokens`);
    // R3b, R24: a train job that passed a bound starts again, once continued, with the manifest's bound alone.
    const bound = boundLifted(events, 'train')
      ? null
      : await this.#boundOf(events, 'train', tokens, (r) => (r as { readonly tokens: number }).tokens);
    const trained = armTrained(prereg, arm);
    const recipe = await (arm === undefined
      ? this.#ports.writeRecipe(n, trained)
      : this.#ports.writeRecipe(n, trained, arm));
    const ran = await this.#block('train', { base: this.#facts.profile.id, set, recipe }, bound);
    if (ran === null) return;
    const { steps, stopAfterBound } = ran.result as Extract<BlockResult, { block: 'train' }>;
    await this.#job(n, 'train', ran.view, {
      hours: msOf(ran.view) / MS_PER_HOUR,
      ...(arm === undefined ? {} : { arm }),
      ...(steps === undefined ? {} : { steps }),
      ...(stopAfterBound === undefined ? {} : { stopAfterBound }),
    });
    await this.#ports.continueWith(NEXT);
  }

  /** The fuse of iteration `n`'s adapter, given as a `job` argument (R27, A30); its tensor count checked (R16). */
  async #fuse(events: readonly LedgerEvent[], n: number, arm: number | undefined): Promise<void> {
    const adapter = jobOf(events, n, 'train', arm);
    const ran = await this.#block('fuse', { base: this.#facts.profile.id, adapter }, null);
    if (ran === null) return;
    const fault = tensorFault(ran.result as Extract<BlockResult, { block: 'fuse' }>, this.#facts.profile);
    if (fault !== null) {
      await this.end(fault);
      return;
    }
    await this.#job(n, 'fuse', ran.view, arm === undefined ? {} : { arm });
    await this.#ports.continueWith(NEXT);
  }

  /** The quantise of iteration `n`'s fused file; its chat template checked against the profile's (R16, A41). */
  async #quantise(events: readonly LedgerEvent[], n: number, arm: number | undefined): Promise<void> {
    const ran = await this.#block('quantise', { fused: jobOf(events, n, 'fuse', arm) }, null);
    if (ran === null) return;
    const fault = templateFault(
      'iteration',
      ran.result as Extract<BlockResult, { block: 'quantise' }>,
      this.#facts.profile,
    );
    if (fault !== null) {
      await this.end(fault);
      return;
    }
    await this.#job(n, 'quantise', ran.view, arm === undefined ? {} : { arm });
    await this.#ports.continueWith(NEXT);
  }
}
