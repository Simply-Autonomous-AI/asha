// What a run does before its first iteration (docs/plans/archive/model-training-team.md R2, R10, R14, R28; its build notes "The
// director", units 1 to 4), read from the ledger: the first step with no event. Pure: `preludeStep` names the step and
// what it is given, and the turns do it, one a delivery. The readings this file makes where the notes are silent are the
// plan's Answered 52, the lead's call under the owner's 2026-11-26 instruction: a job of iteration 0 names what it was
// of (`of`: `spec`, `rows`, `input`, a supplied set's id, or a frozen set's key) and, at `parity`, which of the three
// readings it is (`reading`); `inspect` of `input/` is always run, and a listing of no file means no intake. The intake's
// steps — its consult, the judges of its files and its `intake` event — are Answered 70's (`intake-steps.ts`).

import type { FrozenEvent, IntakeEvent, JobEvent, LedgerEvent } from './ledger.js';
import { unfilledSlot, type FileClass } from './intake.js';
import { readingStep, type ReadingStep } from './readings.js';
import { frozenSets, readingsAt, type SetReading } from './sets.js';
import type { Spec } from './spec.js';
import { preparationWrites, writingStep, type SetToWrite, type WritingStep } from './writing.js';

/** The job folder, as the root `job` mounts it in a job (R21). */
const JOB_ROOT = '/roots/job';
/** `parity` reads every frozen set this many times (R10). */
export const PARITY_READINGS = 3;

/** A supplied set of the specification. */
type Supplied = Spec['evals']['supplied'][number];

/** The step a run is at before its first iteration, with what it is given; null once `parity` is done. */
export type PreludeStep =
  | { readonly step: 'inspect'; readonly of: string; readonly target: string; readonly intake?: string }
  /** The intake (R36): its consult, or, once its proposal is accepted, its files judged and its `intake` event. */
  | { readonly step: 'intake'; readonly at: 'ask' | 'judge' }
  /** A slot left to the intake that no file fills (R36): the run ends `stopped: preparation (no input was found for <slot>)`. */
  | { readonly step: 'unfilled'; readonly slot: string }
  /** The training set's `import-rows`: of the grant's folder, or, when null, of the intake's place `train` (R36). */
  | { readonly step: 'import-rows'; readonly rows: string | null }
  | { readonly step: 'review-data' }
  | { readonly step: 'validate'; readonly set: Supplied; readonly left: number }
  | { readonly step: 'writing'; readonly set: SetToWrite; readonly at: WritingStep; readonly left: number }
  | { readonly step: 'public' }
  | { readonly step: 'prepared' }
  | { readonly step: 'leak' }
  /** Each file of notes to `screen` (R14 (4)): the specification's own, or those the intake applied as notes (R36). */
  | { readonly step: 'notes'; readonly files: readonly { readonly path: string; readonly target: string }[] }
  | { readonly step: 'parity' }
  | { readonly step: 'quantise' }
  | {
      readonly step: 'reading';
      readonly set: SetReading;
      readonly frozen: FrozenEvent;
      readonly reading: number;
      readonly at: ReadingStep;
    }
  | { readonly step: 'baseline' };

/** The jobs of iteration 0, the run's before its first. */
export const preludeJobs = (events: readonly LedgerEvent[]): readonly JobEvent[] =>
  events.filter((e): e is JobEvent => e.event === 'job' && e.iteration === 0);

/** A path of the job folder: `heldout/select` gives `/roots/job/heldout/select`. */
export const inJob = (path: string): string => `${JOB_ROOT}/${path}`;

/** A frozen set's key, `<id>.<version>`. */
export const keyOf = (f: { readonly set: string; readonly version: number }): string => `${f.set}.${String(f.version)}`;

/**
 * The sets `parity` holds in force for `defects` (R10, R16): every frozen version of a set an objective of the
 * specification names, both versions of an updated set among them, since no objective is placed before `parity` ends.
 */
export function parityInForce(spec: Spec, frozen: readonly FrozenEvent[]): ReadonlySet<string> {
  const named = new Set(spec.objectives.map((o) => o.set));
  return new Set(frozen.filter((f) => named.has(f.set)).map(keyOf));
}

/** The units before the preparation, in order (unit 1's inspects; units 1 and 2's intake, rows and review). */
function intakeAndRows(spec: Spec, events: readonly LedgerEvent[], jobs: readonly JobEvent[]): PreludeStep | null {
  const done = (block: string, of?: string): boolean =>
    jobs.some((j) => j.block === block && (of === undefined || j.of === of));
  const { train } = spec.data;
  if (train !== 'intake' && !done('inspect', 'rows')) return { step: 'inspect', of: 'rows', target: inJob(train.path) };
  const toInspect = spec.evals.supplied.find((s) => s.folder !== 'intake' && !done('inspect', s.id));
  if (toInspect !== undefined && toInspect.folder !== 'intake')
    return { step: 'inspect', of: toInspect.id, target: inJob(toInspect.folder.path) };
  if (!done('inspect', 'input'))
    return { step: 'inspect', of: 'input', target: inJob('input'), intake: 'space:intake/listing' };
  const intake = events.find((e): e is IntakeEvent => e.event === 'intake');
  if (listedFiles(jobs) > 0 && intake === undefined) {
    const accepted = events.some((e) => e.event === 'consulted' && e.member === 'intake');
    return { step: 'intake', at: accepted ? 'judge' : 'ask' };
  }
  // R36: with no file in input/, a slot left to the intake has nothing to fill it; with an intake, its event says.
  // The event's classes are the proposal's, which the director checked against the closed list before it wrote it.
  const applied = (intake?.files ?? []).filter((f) => f.applied !== undefined) as readonly {
    readonly class: FileClass;
    readonly slot: string | null;
  }[];
  const unfilled = unfilledSlot(spec.intake, applied);
  if (unfilled !== null) return { step: 'unfilled', slot: unfilled };
  if (!done('import-rows', 'rows')) return { step: 'import-rows', rows: train === 'intake' ? null : inJob(train.path) };
  return done('review-data') ? null : { step: 'review-data' };
}

/** How many files the `inspect` of `input/` listed: its result's `count`, recorded as its job event's `files`. */
function listedFiles(jobs: readonly JobEvent[]): number {
  const input = jobs.find((j) => j.block === 'inspect' && j.of === 'input');
  if (input?.files === undefined) throw new Error('the inspect job of input/ recorded no count of files');
  return input.files;
}

/** Unit 3, the preparation (R28), in its order: the supplied sets, the updates, the written sets, the public ones. */
function preparation(spec: Spec, events: readonly LedgerEvent[]): PreludeStep | null {
  const frozen = new Set(frozenSets(events).map(keyOf));
  const { supplied, update, write } = spec.evals;
  const left = supplied.length + update.length + write.length - frozen.size;
  const next = supplied.find((s) => !frozen.has(`${s.id}.0`));
  if (next !== undefined) return { step: 'validate', set: next, left };
  // R28 (2) then (3): each update, then each set to write, to its frozen version 1 (writing.ts).
  const writing = preparationWrites(spec)
    .map((set) => ({ set, at: writingStep(events, set) }))
    .find((w) => w.at !== null);
  if (writing !== undefined && writing.at !== null) return { step: 'writing', set: writing.set, at: writing.at, left };
  const prepared = events.some((e) => e.event === 'prepared');
  if (spec.evals.public && !prepared) return { step: 'public' };
  return prepared ? null : { step: 'prepared' };
}

/** Unit 4's readings (R10): each frozen set three times, set by set, each reading's steps in order (R34). */
function readings(
  spec: Spec,
  events: readonly LedgerEvent[],
  chatTimeoutMs: number,
): Extract<PreludeStep, { step: 'reading' }> | null {
  const frozen = frozenSets(events);
  const sets = readingsAt('parity', frozen, parityInForce(spec, frozen));
  const steps = sets.flatMap((set) => {
    const of = frozen.find((f) => keyOf(f) === set.set) as FrozenEvent;
    return Array.from({ length: set.readings }, (_, i) => {
      const at = readingStep(events, { iteration: 0, set: set.set, reading: i + 1 }, set, of.items, chatTimeoutMs);
      return at === null ? [] : [{ step: 'reading' as const, set, frozen: of, reading: i + 1, at }];
    }).flat();
  });
  return steps[0] ?? null;
}

/**
 * The step the run is at before its first iteration (R4: the first with no event), or null once the base's medians,
 * the objectives and the thresholds are recorded. The launch itself, the specification's `inspect` and the `launch`
 * event, comes before any of these and is the turns' own.
 */
export function preludeStep(spec: Spec, events: readonly LedgerEvent[], chatTimeoutMs: number): PreludeStep | null {
  if (events.some((e) => e.event === 'thresholds')) return null;
  const jobs = preludeJobs(events);
  const done = (block: string): boolean => jobs.some((j) => j.block === block);
  const before = intakeAndRows(spec, events, jobs) ?? preparation(spec, events);
  if (before !== null) return before;
  if (!done('leak')) return { step: 'leak' };
  if (!events.some((e) => e.event === 'notes')) {
    const { notes } = spec;
    if (notes !== 'intake')
      return { step: 'notes', files: notes === null ? [] : [{ path: notes.path, target: inJob(notes.path) }] };
    const intake = events.find((e): e is IntakeEvent => e.event === 'intake');
    const applied = (intake?.files ?? []).filter((f) => f.class === 'notes' && f.applied !== undefined);
    return { step: 'notes', files: applied.map((f) => ({ path: f.path, target: inJob(f.path) })) };
  }
  if (!done('parity')) return { step: 'parity' };
  if (!done('quantise')) return { step: 'quantise' };
  return readings(spec, events, chatTimeoutMs) ?? { step: 'baseline' };
}
