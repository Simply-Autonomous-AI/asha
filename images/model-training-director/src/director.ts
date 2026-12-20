// The director's job-calling half (docs/plans/archive/model-training-team.md R3, R3b, R4, R5, R6, R7; its build notes "The
// director"): one block's job from its start to its terminal state, the director's own bound on it, the restarts R4 and
// R6 allow, and what of a job's result may count. It is coded against the answers of resource-scheduler's jobs routes
// (that plan's R16, R24, R25, R29, R30 and its Routes table), behind `JobClient`, so that the agent SDK's
// `context.jobs` (its R32) slots in when it is built. Nothing here consults a model or reads a file.

import { argumentsOf, type ArgumentValue, type Command } from './arguments.js';
import { failureLine } from './blocks.js';
import { chunksOf } from './collect.js';
import { blockFailedLine, endedWith, type LedgerEvent } from './ledger.js';
import { changeOf, RECIPE_FIELDS, type Change, type Trained } from './vocabulary.js';

/** R24's wait bound: the director waits for a job in calls of at most this (R25 here). */
export const MAX_WAIT_MS = 240_000;
/** R3b: a bound of the director's is never less than this. */
const MIN_BOUND_MS = 600_000;
/** R3b: a job's bound is this many times its work at the slowest rate seen. */
const BOUND_FACTOR = 2.5;
/** R6: a block may end `stopped_low_memory` this many times and still be started again. */
const LOW_MEMORY_RESTARTS = 3;
/** R7: a lab result holds at most this many keys. */
const LAB_KEYS = 256;
/** R7: a lab result's key. Matches "m001", not "m1" or "tool_gate"; tester:
 * https://regex101.com/?regex=%5Em%5B0-9%5D%7B3%7D%24&testString=m001%0Am1%0Atool_gate */
const LAB_KEY = /^m\d{3}$/;

/** A job's state, as resource-scheduler R19 lists them. */
type JobState =
  'starting' | 'running' | 'succeeded' | 'failed' | 'timed_out' | 'stopped_low_memory' | 'cancelled' | 'interrupted';

/** The twelve public fields `GET /agent/v1/jobs/<id>` answers (resource-scheduler R24), and nothing else. */
export interface JobView {
  readonly id: string;
  readonly module: string;
  readonly command: string;
  readonly state: JobState;
  readonly attempt: number;
  readonly progress: { readonly step: number; readonly of: number; readonly at: string } | null;
  readonly startedAt: string;
  readonly endedAt: string | null;
  readonly result: Readonly<Record<string, unknown>> | null;
  readonly failure: {
    readonly exitCode: number | null;
    readonly signal: string | null;
    readonly stderrTail: string;
    readonly reason: string;
  } | null;
  readonly outputs: readonly { readonly path: string; readonly size: number; readonly sha256: string }[] | null;
  readonly discarded: boolean;
}

/** A jobs route's refusal (resource-scheduler's Routes table). */
export interface JobRefusal {
  readonly ok: false;
  readonly reason: string;
  readonly detail: string;
}

/** `POST /agent/v1/jobs`'s answer (resource-scheduler R16). */
export type StartAnswer = { readonly ok: true; readonly job: string; readonly state: 'starting' } | JobRefusal;

/** The jobs routes as the director calls them (resource-scheduler R32's `context.jobs`). */
export interface JobClient {
  start(body: {
    readonly module: string;
    readonly command: string;
    readonly arguments: Readonly<Record<string, unknown>>;
    readonly resume?: string;
  }): Promise<StartAnswer>;
  status(id: string): Promise<JobView | JobRefusal>;
  /** `GET /agent/v1/jobs/<id>?waitMs=`, `waitMs` 1..240,000. */
  wait(id: string, waitMs: number): Promise<JobView | JobRefusal>;
  cancel(id: string): Promise<JobView | JobRefusal>;
  collect(id: string): Promise<{ readonly ok: true; readonly paths: readonly string[] } | JobRefusal>;
  discard(id: string): Promise<{ readonly ok: true } | JobRefusal>;
}

/** One block to run as a job. */
export interface BlockRun {
  /**
   * The block's name, as `blocks.ts` lists it, or `lab` (R7, Answered 72); the job's command is that name with `_` for
   * `-` (Answered 39).
   */
  readonly block: Command;
  readonly module: string;
  /** Checked by `argumentsOf` inside `runBlock`, before any start (Answered 50): never a path for a job (R27). */
  readonly arguments: Readonly<Record<string, ArgumentValue>>;
  /** The pack's base profiles' ids, the enum a `base` argument is checked against. */
  readonly profiles: readonly string[];
  /** The manifest command's `job.resumable`. */
  readonly resumable: boolean;
  /** The director's own bound (R3b), or null when the manifest's bound alone holds. */
  readonly boundMs: number | null;
  /** An interrupted job of this block to resume (R4), from the ledger at a resume. */
  readonly resume?: string;
  /**
   * A job of this block already started, which a daemon's stop left in hand (R4): waited on before anything is
   * started, so that a completed block is never run again and an interrupted one is started again by its state.
   */
  readonly adopt?: string;
}

/** How a block's job ended: its succeeded view, or the run's result line (R3) and what caused it. */
export type BlockOutcome =
  | { readonly ok: true; readonly job: JobView; readonly started: readonly string[] }
  | { readonly ok: false; readonly result: string; readonly detail: string; readonly started: readonly string[] };

const TERMINAL: ReadonlySet<JobState> = new Set([
  'succeeded',
  'failed',
  'timed_out',
  'stopped_low_memory',
  'cancelled',
  'interrupted',
]);

const isRefusal = (answer: object): answer is JobRefusal => 'ok' in answer && answer.ok === false;

/** A block's failure line (R3), its quoted reason one line of at most 200 characters. */
const failed = blockFailedLine;

/** What a terminal state asks of `runBlock`: an end, or a start again (with `resume`, or afresh when undefined). */
type Next =
  | { readonly end: BlockOutcome | { readonly result: string; readonly detail: string } }
  | { readonly again: string | undefined };

/** What a refused start ends the run with (R3, R4, R6). */
function refusedStart(block: string, answer: JobRefusal): { readonly result: string; readonly detail: string } {
  if (answer.reason === 'insufficient_resources')
    return { result: 'stopped: insufficient resources', detail: answer.detail };
  if (answer.reason === 'not_resumable') return { result: failed(block, 'not resumable'), detail: answer.detail };
  return { result: failed(block, `${answer.reason}: ${answer.detail}`), detail: answer.detail };
}

/** What follows a job's terminal state, `lowMemory` counting its block's `stopped_low_memory` ends so far with it. */
function nextAfter(run: BlockRun, ended: JobView, lowMemory: number, started: readonly string[]): Next {
  const { id, state } = ended;
  if (state === 'succeeded') return { end: { ok: true, job: ended, started } };
  if (state === 'timed_out')
    return { end: { result: `stopped: time (${run.block})`, detail: `job ${id} ended timed_out` } };
  if (state === 'stopped_low_memory')
    return lowMemory > LOW_MEMORY_RESTARTS
      ? {
          end: {
            result: 'stopped: memory',
            detail: `job ${id} ended stopped_low_memory, the fourth time for ${run.block}`,
          },
        }
      : { again: undefined };
  if (state === 'interrupted') return { again: run.resumable ? id : undefined };
  if (state === 'cancelled')
    return { end: { result: failed(run.block, 'cancelled'), detail: `job ${id} ended cancelled` } };
  const why = ended.failure === null ? state : failureWhy(ended.failure);
  return { end: { result: failureLine(run.block, why), detail: why } };
}

/**
 * Why a failed job failed, as R3's `block <name> failed (<why>)` names it: the block's own message, the last line its
 * job wrote to its output (a twin or pack block prints its failure there and exits 1), else the daemon's reason (an
 * exit with no output, a spawn failure). The daemon's reason alone is only the exit (`exited with code 1, signal null`).
 */
function failureWhy(failure: { readonly stderrTail: string; readonly reason: string }): string {
  const lines = failure.stderrTail.split('\n').filter((l) => l.trim() !== '');
  return lines.at(-1) ?? failure.reason;
}

/** What a wait's refusal ends the run with: the director's bound passed (R3b), or the route's refusal (R3). */
function refusedWait(block: string, answer: JobRefusal): { readonly result: string; readonly detail: string } {
  if (answer.reason === 'bound') return { result: `stopped: time (${block})`, detail: answer.detail };
  return { result: failed(block, `${answer.reason}: ${answer.detail}`), detail: answer.detail };
}

/**
 * One block's job, from its start to its terminal state, in waits of at most 240,000 ms (R25). A refused admission
 * ends the run `stopped: insufficient resources` with the detail unchanged and no retry (R6); a `stopped_low_memory`
 * end is started again through a new admission, at most three times (R6); an `interrupted` one again with `resume`
 * when the command is resumable and afresh otherwise (R4); a job past the director's bound is cancelled and, like one
 * the scheduler ends `timed_out`, ends the run `stopped: time (<block>)` (R3b). A job `adopt` names, one a daemon's
 * stop left in hand, is waited on first and judged by the same rules, so that a completed block is not run again
 * (R4). `clock` gives the time in ms. Its
 * arguments are checked by `argumentsOf` before the first start, and a misfit throws, nothing started.
 */
export async function runBlock(client: JobClient, clock: () => number, run: BlockRun): Promise<BlockOutcome> {
  // Every start's arguments are checked here, so nothing that starts a job can pass a path for one (R27; the short
  // review's R1-DESIGN-001): a misfit throws before any start, a defect of the director and not a run's result.
  const checked = argumentsOf(run.block, run.arguments, run.profiles);
  const started: string[] = [];
  const stop = (end: { readonly result: string; readonly detail: string }): BlockOutcome => ({
    ok: false,
    ...end,
    started,
  });
  let lowMemory = 0;
  let resume = run.resume;
  let adopted = run.adopt;
  for (;;) {
    const job = adopted ?? (await startOne(client, run, checked, resume));
    adopted = undefined;
    if (typeof job !== 'string') return stop(refusedStart(run.block, job));
    started.push(job);
    const ended = await untilEnded(client, clock, run, job);
    if (isRefusal(ended)) return stop(refusedWait(run.block, ended));
    if (ended.state === 'stopped_low_memory') lowMemory += 1;
    const next = nextAfter(run, ended, lowMemory, started);
    if ('end' in next) return 'ok' in next.end ? next.end : stop(next.end);
    resume = next.again;
  }
}

/** One start of `run`'s block, with `resume` when it is a new attempt of an interrupted job: its id, or the refusal. */
async function startOne(
  client: JobClient,
  run: BlockRun,
  checked: Readonly<Record<string, unknown>>,
  resume: string | undefined,
): Promise<string | JobRefusal> {
  const answer = await client.start({
    module: run.module,
    // A manifest command's name has `_` where the block's has `-` (Answered 39).
    command: run.block.replaceAll('-', '_'),
    arguments: checked,
    ...(resume === undefined ? {} : { resume }),
  });
  return isRefusal(answer) ? answer : answer.job;
}

/**
 * Waits for job `id` to reach a terminal state, cancelling it once the director's bound has passed since its start
 * was answered: a refusal `bound` then, or the route's own refusal.
 */
async function untilEnded(
  client: JobClient,
  clock: () => number,
  run: BlockRun,
  id: string,
): Promise<JobView | JobRefusal> {
  const deadline = run.boundMs === null ? null : clock() + run.boundMs;
  for (;;) {
    const left = deadline === null ? MAX_WAIT_MS : deadline - clock();
    if (left <= 0) {
      const cancelled = await client.cancel(id);
      const passed = `job ${id} passed the director bound of ${String(run.boundMs)} ms`;
      const detail = isRefusal(cancelled)
        ? `${passed} (its cancel answered ${cancelled.reason}: ${cancelled.detail})`
        : passed;
      return { ok: false, reason: 'bound', detail };
    }
    const answer = await client.wait(id, Math.min(MAX_WAIT_MS, Math.ceil(left)));
    if (isRefusal(answer) || TERMINAL.has(answer.state)) return answer;
  }
}

/** What R3b counts a block's work in; a block absent here has the manifest's bound alone. */
const WORK: ReadonlyMap<string, 'tokens' | 'items' | 'rows'> = new Map([
  ['train', 'tokens'],
  ['measure', 'items'],
  ['score', 'items'],
  ['defects', 'items'],
  ['validate-evals', 'items'],
  ['export-evals', 'items'],
  ['import-rows', 'rows'],
  ['export-rows', 'rows'],
  ['review-data', 'rows'],
  ['leak', 'rows'],
  ['influence', 'rows'],
]);

/** A job of this run that succeeded: its block, the work it declared and the ms it took. */
export interface DoneJob {
  readonly block: string;
  readonly work: number;
  readonly ms: number;
}

/**
 * The director's bound on a job of `block` declaring `work` units (R3b): 2.5 times the work at the slowest time one
 * unit took in any succeeded job of that block in this run, and never under 600,000 ms; null for the first job of a
 * block and for a block whose work is not counted, which have the manifest's bound alone.
 */
export function directorBoundMs(block: string, work: number, done: readonly DoneJob[]): number | null {
  if (!Number.isInteger(work) || work < 1)
    throw new Error(`directorBoundMs: work ${String(work)} of ${block} is not a whole number from 1`);
  if (!WORK.has(block)) return null;
  const same = done.filter((d) => d.block === block);
  if (same.length === 0) return null;
  // The slowest unit, kept as its job's ms and work so that the product below is exact for whole figures.
  const slowest = same.reduce((a, b) => (b.ms * a.work > a.ms * b.work ? b : a), same[0] as DoneJob);
  return Math.max(MIN_BOUND_MS, Math.ceil((BOUND_FACTOR * work * slowest.ms) / slowest.work));
}

/** What the director knows of the jobs of its run (R5). */
export interface MeasurementContext {
  /** Every job id the director itself started. */
  readonly started: ReadonlySet<string>;
  /** The commands of the `lab` environment (R7). */
  readonly labCommands: ReadonlySet<string>;
}

export type Measurement =
  | {
      readonly ok: true;
      readonly numbers: Readonly<Record<string, number>>;
      /** Each output's sha256, from the daemon's sealed `outputs`, by its path under `out/` (R5). */
      readonly digests: Readonly<Record<string, string>>;
    }
  | { readonly ok: false; readonly refusal: string };

const isFiniteNumbers = (value: unknown): value is Readonly<Record<string, number>> =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  Object.values(value).every((n) => typeof n === 'number' && Number.isFinite(n));

/**
 * A job's result as a measurement (R5): only of a job the director started, of the `train` environment, in state
 * `succeeded`; its numbers its result's `numbers`, and every digest from the job's sealed `outputs`, never from
 * anything the result holds.
 */
export function measurementOf(job: JobView, context: MeasurementContext): Measurement {
  const refuse = (why: string): Measurement => ({ ok: false, refusal: `job ${job.id} ${why}: not a measurement` });
  if (context.labCommands.has(job.command)) return refuse('is a lab job');
  if (!context.started.has(job.id)) return refuse('was not started by the director');
  if (job.state !== 'succeeded') return refuse(`is ${job.state}, not succeeded`);
  const numbers = job.result?.['numbers'];
  if (!isFiniteNumbers(numbers)) return refuse('holds no numbers object of finite numbers');
  if (job.outputs === null) return refuse('has no sealed outputs');
  return {
    ok: true,
    numbers: { ...numbers },
    digests: Object.fromEntries(job.outputs.map((o) => [o.path, o.sha256])),
  };
}

/**
 * A `lab` job's numbers (R7): a flat object of at most 256 keys `^m[0-9]{3}$` whose values are finite numbers, or the
 * job's use fails and nothing of it is passed on.
 */
export function labNumbers(
  job: JobView,
):
  | { readonly ok: true; readonly numbers: Readonly<Record<string, number>> }
  | { readonly ok: false; readonly reason: string } {
  const fail = (why: string): { readonly ok: false; readonly reason: string } => ({
    ok: false,
    reason: `lab job ${job.id}'s result: ${why}`,
  });
  if (job.state !== 'succeeded' || job.result === null) return fail(`the job is ${job.state}`);
  const keys = Object.keys(job.result);
  if (keys.length > LAB_KEYS) return fail(`holds ${String(keys.length)} keys, more than ${String(LAB_KEYS)}`);
  const numbers: Record<string, number> = {};
  for (const key of keys) {
    if (!LAB_KEY.test(key)) return fail(`the key ${key} is not ^m[0-9]{3}$`);
    const value = job.result[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) return fail(`${key} is not a finite number`);
    numbers[key] = value;
  }
  return { ok: true, numbers };
}

/** A job of the run, as the ledger's `job` events name it. */
export interface RunJob {
  readonly iteration: number;
  readonly block: string;
  readonly job: string;
}

/** The blocks whose jobs R27 discards: an iteration's fused file and its quantised one. */
const DISCARDED: ReadonlySet<string> = new Set(['fuse', 'quantise']);

/**
 * What the director discards once an iteration is settled and its run model removed (R27): its `fuse` and `quantise`
 * jobs, unless it is the best, a parent of a pending iteration or the release candidate. Never a `train` job (every
 * adapter is kept, Answered 28), the base's quantised file (iteration 0's, which a set written later is measured on),
 * a `validate-evals` job or the `card` job; nothing of an iteration still pending.
 */
export function discardsOf(props: {
  readonly iteration: number;
  readonly standing: 'better' | 'informative' | 'pending' | 'counted';
  readonly jobs: readonly RunJob[];
  readonly best: number;
  readonly pendingParents: ReadonlySet<number>;
  readonly candidate: number | null;
}): readonly string[] {
  const { iteration, standing, jobs, best, pendingParents, candidate } = props;
  if (iteration === 0 || standing === 'pending') return [];
  if (iteration === best || pendingParents.has(iteration) || iteration === candidate) return [];
  return jobs.filter((j) => j.iteration === iteration && DISCARDED.has(j.block)).map((j) => j.job);
}

/** A frozen set to be read, as R25 counts its posts. */
export interface SetToRead {
  readonly runtime: 'served' | 'mlx';
  readonly items: number;
  /** Whether `defects` covers the set (a `tool-gate` or `behaviour` set in force). */
  readonly defects: boolean;
}

/** R25: a served reading's posts besides its chunks: its serve, its `score` and its removal. */
const SERVED_POSTS = 3;

/**
 * The `reading` units R25 sizes before `readings` readings of each of `sets`: for one reading of one set, 3 and one
 * for each chunk of its collection (R34) when its kind is `served`, 1 when it is `mlx`, and 1 more when `defects`
 * covers it.
 */
export function readingPosts(sets: readonly SetToRead[], readings: number, chatTimeoutMs: number): number {
  const once = sets.reduce(
    (sum, set) =>
      sum +
      (set.runtime === 'served' ? SERVED_POSTS + chunksOf(set.items, chatTimeoutMs).length : 1) +
      (set.defects ? 1 : 0),
    0,
  );
  return once * readings;
}

/** An objective in force, as a prediction names it: `<measure>@<set id>`. */
interface Predicted {
  readonly measure: string;
  readonly set: string;
}

/** A declared sweep (R3a; Answered 48): `seed` or a recipe field, and each arm's value — the seeds 1 to n. */
interface Sweep {
  readonly over: string;
  readonly values: readonly number[];
}

interface Answered {
  readonly ok: true;
  readonly actsOn: string | null;
  readonly predictions: Readonly<Record<string, Prediction>>;
  readonly text: string;
}

export type StrategistAnswer =
  | (Answered & { readonly change: Change })
  | (Answered & { readonly change: null; readonly sweep: Sweep })
  | { readonly ok: false; readonly fault: string };

/**
 * `CHANGE <kind> <target>`, with `= <value>` for a recipe field and `ON <finding id>` optional. In
 * "CHANGE recipe learningRate = 0.00005 ON f-2" the groups are "recipe", "learningRate", "0.00005" and "f-2"; in
 * "CHANGE weights mlp" "weights" and "mlp". Tester:
 * https://regex101.com/?regex=%5ECHANGE%20(%5CS%2B)%20(%5CS%2B)(%3F%3A%20%3D%20(%5CS%2B))%3F(%3F%3A%20ON%20(%5CS%2B))%3F%24&testString=CHANGE%20recipe%20learningRate%20%3D%200.00005%20ON%20f-2%0ACHANGE%20weights%20mlp
 */
const CHANGE_LINE = /^CHANGE (\S+) (\S+)(?: = (\S+))?(?: ON (\S+))?$/;
/**
 * `SWEEP seed <n>` or `SWEEP <recipe field> <v1>,<v2>,…`, with `ON <finding id>` optional: in "SWEEP rank 8,16,32 ON
 * f-2" the groups are "rank", "8,16,32" and "f-2"; "SWEEP seed" holds no match. Tester:
 * https://regex101.com/?regex=%5ESWEEP%20(%5CS%2B)%20(%5CS%2B)(%3F%3A%20ON%20(%5CS%2B))%3F%24&testString=SWEEP%20rank%208%2C16%2C32%20ON%20f-2%0ASWEEP%20seed
 */
const SWEEP_LINE = /^SWEEP (\S+) (\S+)(?: ON (\S+))?$/;
/** A sweep trains 2 to 32 arms (R3a: at most 32; one arm is a change, not a sweep — Answered 48). */
const SWEEP_ARMS = { min: 2, max: 32 } as const;
/**
 * One value of a field sweep, a decimal number: matches "0.00005", "16", "-1" and "5e-05", not "x", "" or "0x10".
 * Tester: https://regex101.com/?regex=%5E-%3F%5Cd%2B(%3F%3A%5C.%5Cd%2B)%3F(%3F%3Ae-%3F%5Cd%2B)%3F%24&testString=0.00005%0A16%0A5e-05%0A0x10
 */
const SWEEP_VALUE = /^-?\d+(?:\.\d+)?(?:e-?\d+)?$/;

/** `PREDICT <measure>@<set> up|down|same`: "PREDICT tool-gate.score@select up" gives "tool-gate.score@select", "up". */
const PREDICT_LINE = /^PREDICT (\S+) (up|down|same)$/;

type Prediction = 'up' | 'down' | 'same';
type Predictions =
  | { readonly ok: true; readonly predictions: Readonly<Record<string, Prediction>> }
  | { readonly ok: false; readonly fault: string };

/** The `PREDICT` lines, one for every objective in force and no other, or the fault. */
function predictionsOf(lines: readonly string[], objectives: readonly Predicted[]): Predictions {
  const wanted = new Set(objectives.map((o) => `${o.measure}@${o.set}`));
  const predictions: Record<string, 'up' | 'down' | 'same'> = {};
  for (const line of lines) {
    const p = PREDICT_LINE.exec(line);
    if (p === null) return { ok: false, fault: `"${line}" is not PREDICT <measure>@<set> up, down or same` };
    const [, key = '', direction] = p;
    if (!wanted.has(key)) return { ok: false, fault: `PREDICT ${key} names no objective in force` };
    if (key in predictions) return { ok: false, fault: `PREDICT ${key} is given twice` };
    predictions[key] = direction as 'up' | 'down' | 'same';
  }
  const missing = [...wanted].find((key) => !(key in predictions));
  return missing === undefined ? { ok: true, predictions } : { ok: false, fault: `no PREDICT line for ${missing}` };
}

/**
 * The answer's closing block (the build notes' answer forms: "the last lines of each model member's answer are exactly
 * these"): its last line, the reason; the run of `PREDICT` lines above it; the form line above them; and how many lines
 * of a whole `CHANGE` form stand directly above that one, each a second change. Every line above is prose, read for
 * nothing, so a line of prose that starts with a form's word never matches.
 */
function closingBlock(lines: readonly string[]): {
  readonly reason: string | undefined;
  readonly head: string | undefined;
  readonly predicts: readonly string[];
  readonly extraChanges: number;
  readonly cited: string | undefined;
} {
  const reason = lines.at(-1);
  let top = lines.length - 1;
  while (top > 0 && (lines[top - 1] as string).startsWith('PREDICT ')) top -= 1;
  const predicts = lines.slice(top, -1);
  const head = top > 0 ? lines[top - 1] : undefined;
  let extraChanges = 0;
  const isForm = (line: string): boolean => CHANGE_LINE.test(line) || SWEEP_LINE.test(line);
  while (top - 2 - extraChanges >= 0 && isForm(lines[top - 2 - extraChanges] as string)) extraChanges += 1;
  return { reason, head, predicts, extraChanges, cited: top >= 2 ? lines[top - 2] : undefined };
}

/** The closing block's fault before its form line is read: no reason, no change or several, or no cause cited. */
function blockFault(block: ReturnType<typeof closingBlock>, events: readonly LedgerEvent[]): string | null {
  const { reason, head, extraChanges, cited } = block;
  if (reason === undefined || /^(CHANGE|PREDICT|SWEEP) /.test(reason)) return 'the answer ends with no line of reason';
  if (head?.startsWith('CHANGE ') !== true && head?.startsWith('SWEEP ') !== true)
    return 'the answer names 0 changes, not one';
  if (extraChanges > 0) return `the answer names ${String(extraChanges + 1)} changes, not one`;
  return causeFault(cited, events);
}

/** `CAUSE <n>: <the cause's words>; <why the change does not repeat it>`, the line directly above the change. */
const CAUSE_LINE = /^CAUSE (\d+): \S/;

/**
 * Once the ledger holds a verdict, the line above the change cites the cause bearing most on its target (the strategy
 * cases' seventh run, 2026-12-02, Status mtC: the misses read past the cause the ledger gave for the shape they chose).
 * Its iteration is one with a verdict; what it quotes is read by no check, as a reason is not.
 */
function causeFault(cited: string | undefined, events: readonly LedgerEvent[]): string | null {
  const caused = [...new Set(events.flatMap((e) => (e.event === 'verdict' ? [e.iteration] : [])))];
  if (caused.length === 0) return null;
  const parts = cited === undefined ? null : CAUSE_LINE.exec(cited);
  if (parts === null)
    return (
      'no CAUSE <iteration>: line directly above the change, quoting the cause of the ledger that bears most on its ' +
      'target and saying why the change does not repeat it'
    );
  const n = Number(parts[1]);
  return caused.includes(n)
    ? null
    : `CAUSE ${String(n)} names no iteration with a cause in the ledger: ${caused.join(', ')}`;
}

/**
 * The strategist's answer (R13; the build notes' answer forms): its last lines one `CAUSE` line once the ledger holds
 * a verdict, one `CHANGE` line, one `PREDICT` line for every objective in force and one line of reason, in that order; prose above them is read for nothing. A `SWEEP`
 * form in the `CHANGE` line's place declares a sweep (R3a; Answered 48). A fault is asked once more, then ends the run
 * (R13).
 */
export function parseStrategist(
  answer: string,
  objectives: readonly Predicted[],
  events: readonly LedgerEvent[],
): StrategistAnswer {
  const fault = (why: string): StrategistAnswer => ({ ok: false, fault: why });
  const lines = answer
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
  const block = closingBlock(lines);
  const { reason, head, predicts } = block;
  const wrong = blockFault(block, events);
  if (wrong !== null) return fault(wrong);
  if (reason === undefined || head === undefined) throw new Error('blockFault passed an answer with no reason or form');
  if (head.startsWith('SWEEP ')) {
    const sweep = sweepOf(head);
    if (!sweep.ok) return sweep;
    const predicted = predictionsOf(predicts, objectives);
    if (!predicted.ok) return predicted;
    const { predictions } = predicted;
    return { ok: true, change: null, sweep: sweep.sweep, actsOn: sweep.actsOn, predictions, text: reason };
  }
  // A sweep written as a change's target (the strategy cases' tenth run, 2026-12-02, Status mtF).
  if (/^CHANGE (\S+ )?SWEEP\b/.test(head)) return fault(`"${head}": SWEEP is its own line, not a CHANGE target`);
  const parts = CHANGE_LINE.exec(head);
  if (parts === null) {
    // A data target with a space for its colon (the strategy cases' third run, 2026-12-01): the re-ask names its form.
    const form = head.startsWith('CHANGE data ') ? ': a data target is one word, <operation>:<shape>' : '';
    return fault(`"${head}" is not CHANGE <kind> <target> [= <value>] [ON <finding>]${form}`);
  }
  const [, kind = '', target = '', value, actsOn] = parts;
  const made = changeOf(kind, target, value === undefined ? null : Number(value));
  if (!made.ok) return fault(made.message);
  const predicted = predictionsOf(predicts, objectives);
  if (!predicted.ok) return predicted;
  const { predictions } = predicted;
  return { ok: true, change: made.change, actsOn: actsOn ?? null, predictions, text: reason };
}

/** A `SWEEP` form's sweep and finding, or its fault (R3a; Answered 48). */
function sweepOf(
  line: string,
):
  | { readonly ok: true; readonly sweep: Sweep; readonly actsOn: string | null }
  | { readonly ok: false; readonly fault: string } {
  const fault = (why: string): { readonly ok: false; readonly fault: string } => ({ ok: false, fault: why });
  const parts = SWEEP_LINE.exec(line);
  if (parts === null)
    return fault(`"${line}" is not SWEEP seed <n> or SWEEP <recipe field> <v1>,<v2>,… [ON <finding>]`);
  const [, over = '', given = '', actsOn] = parts;
  const arms = (n: number): string | null =>
    n >= SWEEP_ARMS.min && n <= SWEEP_ARMS.max
      ? null
      : `SWEEP ${over} trains ${String(n)} arms, not ${String(SWEEP_ARMS.min)} to ${String(SWEEP_ARMS.max)}`;
  if (over === 'seed') {
    const n = /^\d+$/.test(given) ? Number(given) : Number.NaN;
    if (Number.isNaN(n)) return fault(`SWEEP seed ${given} is not a whole number of arms`);
    const wrong = arms(n);
    if (wrong !== null) return fault(wrong);
    return { ok: true, sweep: { over, values: Array.from({ length: n }, (_, i) => i + 1) }, actsOn: actsOn ?? null };
  }
  if (!(RECIPE_FIELDS as readonly string[]).includes(over)) return fault(`SWEEP ${over}: ${over} is no recipe field`);
  const raw = given.split(',');
  const bad = raw.find((v) => !SWEEP_VALUE.test(v));
  if (bad !== undefined) return fault(`SWEEP ${over}: "${bad}" is not a number`);
  const values = raw.map(Number);
  const wrong = arms(values.length);
  if (wrong !== null) return fault(wrong);
  const twice = values.find((v, i) => values.indexOf(v) !== i);
  if (twice !== undefined) return fault(`SWEEP ${over} gives the value ${String(twice)} twice`);
  return { ok: true, sweep: { over, values }, actsOn: actsOn ?? null };
}

/**
 * R13's check of a sweep before its arms train (R3a; Answered 48): one arm for each value, in order; a field sweep's
 * arm `i` differs from the parent's recipe in the field alone, at `values[i]`, with the parent's weights, and no value
 * is the parent's own; a seed sweep's arms train the parent's recipe and weights, the seed alone changed; and the same
 * sweep — its field and its values, in any order — was not tried on that parent.
 */
export function verifySweep(
  sweep: Sweep,
  parent: Trained,
  arms: readonly Trained[],
  tried: readonly Sweep[],
): { readonly ok: true } | { readonly ok: false; readonly fault: string } {
  const fault = (why: string): { readonly ok: false; readonly fault: string } => ({ ok: false, fault: why });
  const key = (s: Sweep): string => `${s.over} ${[...s.values].sort((a, b) => a - b).join(',')}`;
  if (tried.some((t) => key(t) === key(sweep))) return fault(`SWEEP ${key(sweep)} was tried on this parent already`);
  if (arms.length !== sweep.values.length)
    return fault(`the sweep passes ${String(arms.length)} arms, not ${String(sweep.values.length)}`);
  const field = sweep.over === 'seed' ? null : (sweep.over as (typeof RECIPE_FIELDS)[number]);
  if (field !== null && sweep.values.includes(parent.recipe[field]))
    return fault(`the sweep's value ${String(parent.recipe[field])} is the parent's ${field}`);
  const armFault = (arm: Trained, i: number): string | null => {
    const differs = [
      ...RECIPE_FIELDS.filter((f) => parent.recipe[f] !== arm.recipe[f]),
      ...(parent.weights === arm.weights ? [] : ['weights']),
    ];
    const wanted = field === null ? [] : [field];
    if (differs.join(',') !== wanted.join(','))
      return `arm ${String(i + 1)} differs from the parent in ${differs.length === 0 ? 'nothing' : differs.join(', ')}, not ${field ?? 'the seed'} alone`;
    if (field !== null && arm.recipe[field] !== sweep.values[i])
      return `arm ${String(i + 1)} passes ${field} ${String(arm.recipe[field])}, not ${String(sweep.values[i])}`;
    return null;
  };
  const why = arms.map(armFault).find((f) => f !== null);
  return why === undefined ? { ok: true } : fault(why);
}

/** Whether two changes are one: the same kind and target, and for a recipe field the same value. */
const sameChange = (a: Change, b: Change): boolean =>
  a.kind === b.kind && a.target === b.target && (a.kind !== 'recipe' || (b.kind === 'recipe' && a.value === b.value));

/** R13 for a recipe change: the recipe passed differs from the parent's in that field alone, to the change's value. */
function recipeFault(
  change: Change & { readonly kind: 'recipe' },
  passed: Trained,
  differs: readonly string[],
): string | null {
  if (differs.length !== 1 || differs[0] !== change.target)
    return `the recipe passed differs from the parent in ${differs.length === 0 ? 'nothing' : differs.join(', ')}, not ${change.target} alone`;
  if (passed.recipe[change.target] !== change.value)
    return `the recipe passes ${change.target} ${String(passed.recipe[change.target])}, not ${String(change.value)}`;
  return null;
}

/** R13 for a weights change: the trained weights alone differ from the parent's, to the change's. */
function weightsFault(
  change: Change & { readonly kind: 'weights' },
  parent: Trained,
  passed: Trained,
  fields: readonly string[],
): string | null {
  if (parent.weights === change.target) return `the parent already trains ${change.target}`;
  if (fields.length > 0)
    return `the weights change ${change.target} passes a recipe that differs from the parent in ${fields.join(', ')}`;
  if (passed.weights !== change.target) return `the weights passed are ${passed.weights}, not ${change.target}`;
  return null;
}

/**
 * R13's check before training: the change was not tried on that parent; for a recipe change, the recipe passed differs
 * from the parent's in that field alone, to the change's value, with the parent's weights; for a weights change, the
 * weights alone differ; for a data change, the recipe and weights are the parent's. The rows' half, that `import-rows`
 * reports a change of the target's shape alone, is `rowsFault` of `blocks.ts`, on that job's result.
 */
export function verifyChange(
  change: Change,
  parent: Trained,
  passed: Trained,
  tried: readonly Change[],
): { readonly ok: true } | { readonly ok: false; readonly fault: string } {
  const fault = (why: string): { readonly ok: false; readonly fault: string } => ({ ok: false, fault: why });
  if (tried.some((t) => sameChange(t, change)))
    return fault(`${change.kind} ${change.target} was tried on this parent already`);
  const fields = RECIPE_FIELDS.filter((f) => parent.recipe[f] !== passed.recipe[f]);
  const differs = [...fields, ...(parent.weights === passed.weights ? [] : ['weights'])];
  let why: string | null = null;
  if (change.kind === 'recipe') why = recipeFault(change, passed, differs);
  if (change.kind === 'weights') why = weightsFault(change, parent, passed, fields);
  if (why !== null) return fault(why);
  if (change.kind !== 'data') return { ok: true };
  if (differs.length > 0)
    return fault(`the data change ${change.target} passes a recipe or weights that differ in ${differs.join(', ')}`);
  return { ok: true };
}

/** R24: the reasons a stopped serve or collect may be continued from; a refused check is none of them. */
const CONTINUED_REASONS: ReadonlySet<string> = new Set([
  'timeout',
  'unavailable',
  'upstream_error',
  'bad_response',
  'the run model did not stop',
]);

/**
 * `stopped: time (<block>)`: "stopped: time (score)" gives "score"; not "stopped: time ()".
 * Tester: https://regex101.com/?regex=%5Estopped%3A%20time%20%5C((%5Ba-z%5D%5Ba-z-%5D*)%5C)%24&testString=stopped%3A%20time%20(score)%0Astopped%3A%20time%20()
 */
const TIME_LINE = /^stopped: time \(([a-z][a-z-]*)\)$/;
/**
 * `stopped: consult <member> (timeout)`: matches "stopped: consult analyst (timeout)", not "… (malformed)".
 * Tester: https://regex101.com/?regex=%5Estopped%3A%20consult%20%5Ba-z%5D%5Ba-z-%5D*%20%5C(timeout%5C)%24&testString=stopped%3A%20consult%20analyst%20(timeout)%0Astopped%3A%20consult%20analyst%20(malformed)
 */
const CONSULT_TIMEOUT_LINE = /^stopped: consult [a-z][a-z-]* \(timeout\)$/;
/**
 * `stopped: block serve failed (<reason>)`: "stopped: block serve failed (the run model did not stop)" gives the
 * reason "the run model did not stop". Tester:
 * https://regex101.com/?regex=%5Estopped%3A%20block%20serve%20failed%20%5C((.%2B)%5C)%24&testString=stopped%3A%20block%20serve%20failed%20(the%20run%20model%20did%20not%20stop)
 */
const SERVE_LINE = /^stopped: block serve failed \((.+)\)$/;
/**
 * `stopped: block collect failed (<set> item <position>: <reason>)`: "stopped: block collect failed (select.0 item 7:
 * timeout)" gives "select.0" and "timeout". Tester:
 * https://regex101.com/?regex=%5Estopped%3A%20block%20collect%20failed%20%5C((%5CS%2B)%20item%20%5Cd%2B%3A%20(.%2B)%5C)%24&testString=stopped%3A%20block%20collect%20failed%20(select.0%20item%207%3A%20timeout)
 */
const COLLECT_LINE = /^stopped: block collect failed \((\S+) item \d+: (.+)\)$/;

/**
 * Where a run that ended `result` re-enters on its user's `continue` (R24), or null when that result is not one R24
 * continues: a job past a bound starts again with the manifest's bound alone (`job`, R3b); a stopped serve is served
 * again (`serve`); a stopped collection is served again and collected from its set's first chunk, its transcripts so
 * far removed (`collect`); a refusal for memory and a consult past its bound re-enter the unit that stopped, as R4's
 * resume does (`unit`).
 */
export function reentryOf(
  result: string,
):
  | { readonly at: 'job'; readonly block: string }
  | { readonly at: 'serve' }
  | { readonly at: 'collect'; readonly set: string }
  | { readonly at: 'unit' }
  | null {
  if (result === 'stopped: insufficient resources' || result === 'stopped: memory') return { at: 'unit' };
  if (CONSULT_TIMEOUT_LINE.test(result)) return { at: 'unit' };
  const time = TIME_LINE.exec(result);
  if (time !== null) return { at: 'job', block: time[1] as string };
  const serve = SERVE_LINE.exec(result);
  if (serve !== null) return CONTINUED_REASONS.has(serve[1] as string) ? { at: 'serve' } : null;
  const collect = COLLECT_LINE.exec(result);
  if (collect !== null)
    return CONTINUED_REASONS.has(collect[2] as string) ? { at: 'collect', set: collect[1] as string } : null;
  return null;
}

/** What the director does with a user's message (R4, R24). */
export type MessageTurn =
  /** The run's task: no run is on the channel's ledger. */
  | { readonly turn: 'start' }
  /** R4: the resume message of a run the daemon's stop left unfinished. */
  | { readonly turn: 'resume' }
  /** R24: a run that ended a result it allows, taken up again. */
  | { readonly turn: 'continue'; readonly from: string; readonly at: NonNullable<ReturnType<typeof reentryOf>> }
  /** Anything else: the answer posted, and nothing changed. */
  | { readonly turn: 'answer'; readonly text: string };

/**
 * The director's turn for a message `text` from its user (R4, R24), given the channel's ledger and whether this
 * director has a run's units in hand. `continue` — the one word, which is also the team's `resume.text` — takes up a
 * run the daemon's stop left unfinished (R4) or one that ended a result R24 allows; sent while a run is under way it is
 * answered `this run is under way`, and after any other result `this run ended <result>; launch the team again`. Any
 * other message once a run is on the ledger is answered `this run has its task`.
 */
export function messageTurn(text: string, events: readonly LedgerEvent[], inHand: boolean): MessageTurn {
  const isContinue = text.trim() === 'continue';
  const answer = (said: string): MessageTurn => ({ turn: 'answer', text: said });
  const launched = events.some((e) => e.event === 'launch');
  if (!launched && !inHand) return { turn: 'start' };
  if (!isContinue) return answer('this run has its task');
  if (inHand) return answer('this run is under way');
  const ended = endedWith(events);
  if (ended === null) return { turn: 'resume' };
  const at = reentryOf(ended.result);
  return at === null
    ? answer(`this run ended ${ended.result}; launch the team again`)
    : { turn: 'continue', from: ended.result, at };
}
