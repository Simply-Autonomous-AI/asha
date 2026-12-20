// The defect-hunter's turn of an iteration (docs/plans/archive/model-training-team.md R7, R32; the team table's forms), read
// from the ledger: after an iteration's verdict, the director writes its numbers by position into the channel's space
// (Answered 69), asks the defect-hunter for a lab script, runs it as one `lab` job on one iteration's `train`, `fuse`,
// `delta` or `influence` job, gives it the script's numbers alone, and takes its `PATTERN` and `GAP`, screened. Pure:
// `huntStep` names the step, the turns do it, one a delivery. The readings this file makes where the notes are silent
// are the plan's Answered 72, the lead's call under the owner's 2026-11-26 instruction.

import type { BlockResult } from './blocks.js';
import type { FormRead } from './consults.js';
import type { HuntEvent, JobEvent, LedgerEvent, VerdictEvent } from './ledger.js';

/** The member who writes lab scripts (R7). */
export const HUNTER = 'defect-hunter';
/** The blocks whose job a lab script may be given (R7: its `job` arguments). */
const LAB_BLOCKS: readonly string[] = ['train', 'fuse', 'delta', 'influence'];
/** R7: a lab script is a file of at most this many bytes. */
export const SCRIPT_MAX_BYTES = 262_144;
/** R32: the line a second gap of one iteration is recorded with; it settles nothing. */
export const ONE_AN_ITERATION = 'gap not measured: one set an iteration';

/**
 * A lab script's name in the channel's space: matches "lab/attn.py" and "lab/a-1_b.py", not "lab/../x.py",
 * "notes.md" or "lab/sub/x.py". Tester:
 * https://regex101.com/?regex=%5Elab%2F%5BA-Za-z0-9_-%5D%5BA-Za-z0-9._-%5D%7B0%2C63%7D%24&testString=lab%2Fattn.py%0Alab%2F..%2Fx.py%0Anotes.md%0Alab%2Fsub%2Fx.py
 */
const SCRIPT = /^lab\/[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$/;
/**
 * An iteration's number: matches "0" and "12", not "-1", "1.5" or "a". Tester:
 * https://regex101.com/?regex=%5E%5Cd%2B%24&testString=0%0A12%0A-1%0A1.5%0Aa
 */
const WHOLE = /^\d+$/;
/** `LAB <script> ON <block> <iteration>`'s words. */
const LAB_WORDS = 5;

/** The step the defect-hunter's turn of iteration `iteration` is at. */
export type HuntStep =
  | { readonly step: 'ask-lab'; readonly iteration: number }
  | {
      readonly step: 'run';
      readonly iteration: number;
      readonly script: string;
      readonly block: string;
      readonly on: number;
      readonly job: string;
    }
  | { readonly step: 'ask-pattern'; readonly iteration: number; readonly numbers: Readonly<Record<string, number>> };

type Of<S extends HuntEvent['step']> = Extract<HuntEvent, { readonly step: S }>;

const huntsOf = <S extends HuntEvent['step']>(events: readonly LedgerEvent[], n: number, step: S): readonly Of<S>[] =>
  events.filter((e): e is Of<S> => e.event === 'hunt' && e.iteration === n && e.step === step);

/** The numbers file of iteration `n` in the channel's space (Answered 69). */
export const numbersName = (n: number): string => `lab/iteration-${String(n)}.json`;

/**
 * Where the defect-hunter's turn of the last verdict's iteration stands; null when there is no verdict or the turn is
 * over: it answered `NONE`, its lab job failed or gave no numbers, or its pattern is recorded.
 */
export function huntStep(events: readonly LedgerEvent[]): HuntStep | null {
  const verdict = events.findLast((e): e is VerdictEvent => e.event === 'verdict');
  if (verdict === undefined) return null;
  const n = verdict.iteration;
  const lab = huntsOf(events, n, 'lab')[0];
  if (lab === undefined) return { step: 'ask-lab', iteration: n };
  if (lab.script === null || lab.block === null || lab.on === null || lab.job === null) return null;
  const ran = huntsOf(events, n, 'ran')[0];
  if (ran === undefined)
    return { step: 'run', iteration: n, script: lab.script, block: lab.block, on: lab.on, job: lab.job };
  if (ran.numbers === null) return null;
  return huntsOf(events, n, 'pattern').length === 0
    ? { step: 'ask-pattern', iteration: n, numbers: ran.numbers }
    : null;
}

/** The defect-hunter's `GAP` of iteration `n`, screened and not withheld; null when it named none. */
export function hunterGap(events: readonly LedgerEvent[], n: number): string | null {
  const pattern = huntsOf(events, n, 'pattern')[0];
  return pattern === undefined || pattern.withheld ? null : pattern.gap;
}

/** The job of `block` iteration `n` ran, of the arm that stands for it; undefined when it ran none. */
function jobOfBlock(events: readonly LedgerEvent[], n: number, block: string): JobEvent | undefined {
  const arm = events.find((e): e is VerdictEvent => e.event === 'verdict' && e.iteration === n)?.arm;
  return events.find(
    (e): e is JobEvent =>
      e.event === 'job' && e.iteration === n && e.block === block && e.arm === arm && e.state === 'succeeded',
  );
}

/** The defect-hunter's first answer: a lab script to run on one iteration's job, or nothing. */
export type LabChoice =
  | { readonly form: 'lab'; readonly script: string; readonly block: string; readonly on: number; readonly job: string }
  | { readonly form: 'none' };

/**
 * The defect-hunter's first answer by its form (the team table): its last line `LAB <script> ON <block> <iteration>`
 * or `NONE`. The script is a file under `lab/` of the channel's space; the block one of {@link LAB_BLOCKS}, of an
 * iteration up to `n` that ran a job of it (the standing arm's, for a sweep).
 */
export function parseLab(text: string, events: readonly LedgerEvent[], n: number): FormRead<LabChoice> {
  const last =
    text
      .split('\n')
      .map((l) => l.trim())
      .findLast((l) => l !== '') ?? '';
  if (last === 'NONE') return { ok: true, value: { form: 'none' } };
  const words = last.split(' ');
  const [lab, script, on, block, iteration] = words;
  if (words.length !== LAB_WORDS || lab !== 'LAB' || on !== 'ON' || script === undefined || block === undefined)
    return { ok: false, fault: 'the answer does not end LAB <script> ON <block> <iteration> or NONE' };
  if (!SCRIPT.test(script)) return { ok: false, fault: `${script} is not a file under lab/ of the channel's space` };
  if (!LAB_BLOCKS.includes(block)) return { ok: false, fault: `${block} is not one of ${LAB_BLOCKS.join(', ')}` };
  const at = Number(iteration);
  if (!WHOLE.test(iteration ?? '') || at > n)
    return { ok: false, fault: `${String(iteration)} is not an iteration up to ${String(n)}` };
  const job = jobOfBlock(events, at, block);
  if (job === undefined) return { ok: false, fault: `iteration ${String(at)} ran no ${block} job` };
  return { ok: true, value: { form: 'lab', script, block, on: at, job: job.job } };
}

/** The defect-hunter's second answer: its pattern, or none, and its gap, or none. */
export interface PatternAnswer {
  readonly pattern: string | null;
  readonly gap: string | null;
}

/** The defect-hunter's second answer by its form: `PATTERN <one line>` or `NONE`, optionally followed by `GAP <one line>`. */
export function parsePattern(text: string): FormRead<PatternAnswer> {
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '');
  const gap = lines.at(-1)?.startsWith('GAP ') === true ? (lines.pop() ?? '').slice('GAP '.length) : null;
  const said = lines.at(-1) ?? '';
  if (said === 'NONE') return { ok: true, value: { pattern: null, gap } };
  if (!said.startsWith('PATTERN '))
    return {
      ok: false,
      fault: 'the answer does not end PATTERN <one line> or NONE, optionally followed by GAP <one line>',
    };
  return { ok: true, value: { pattern: said.slice('PATTERN '.length), gap } };
}

/** One measuring job's result as the numbers file reads it, by the set it measured. */
export interface MeasuredResult {
  readonly of: string;
  readonly result: Extract<BlockResult, { block: 'measure' | 'score' | 'defects' }>;
}

/**
 * Iteration `n`'s numbers by position (R7, Answered 69): for each set it measured, in the order the ledger records its
 * `score` or `measure` job, the lists `passed`, `assertion`, `tokens` and `ms`, and `defect` when a `defects` job read
 * that set; no set id, item id or text. Each result is the one its job event names.
 */
export function numbersFile(results: readonly MeasuredResult[]): string {
  const read = results.filter((r) => r.result.block !== 'defects');
  const sets = read.map(({ of, result }) => {
    if (!('passed' in result.positions)) throw new Error(`the ${result.block} result of ${of} has no positions`);
    const defects = results.find((r) => r.of === of && r.result.block === 'defects');
    const defect = defects === undefined || !('defect' in defects.result.positions) ? {} : defects.result.positions;
    return { ...result.positions, ...defect };
  });
  return JSON.stringify({ sets });
}

/** Iteration `n`'s measuring jobs whose results the numbers file reads: its standing arm's, of its reading 1. */
export function measuringJobs(events: readonly LedgerEvent[], n: number): readonly JobEvent[] {
  const arm = events.find((e): e is VerdictEvent => e.event === 'verdict' && e.iteration === n)?.arm;
  return events.filter(
    (e): e is JobEvent =>
      e.event === 'job' &&
      e.iteration === n &&
      (e.block === 'score' || e.block === 'measure' || e.block === 'defects') &&
      e.arm === arm &&
      e.reading === 1 &&
      e.of !== undefined,
  );
}

/** A refusal again, in the member's ask. */
const again = (why: string | null): readonly string[] =>
  why === null ? [] : [`Your last answer was refused: ${why}. Answer again in your forms.`];

/** The defect-hunter's first ask (the team table): the iteration's numbers, its numbers file, and its forms. */
export function labAsk(events: readonly LedgerEvent[], n: number, tag: string, why: string | null): string {
  const verdict = events.find((e): e is VerdictEvent => e.event === 'verdict' && e.iteration === n);
  if (verdict === undefined) throw new Error(`iteration ${String(n)} has no verdict`);
  return [
    tag,
    `Iteration ${String(n)}'s numbers, by measure and set:`,
    ...Object.entries(verdict.numbers).map(([key, x]) => `measured ${key} ${String(x)}`),
    `Its numbers by item position are /channel/${numbersName(n)}: for each set it measured, in order, the lists passed (0 or 1), assertion, tokens and ms, and defect where a defects job read the set.`,
    `To look for what the defect numbers miss, write a script of at most ${String(SCRIPT_MAX_BYTES)} bytes under lab/ of the channel's space; it runs as python <script> <numbers file> <job output folder> <result file>, given that file and a copy of one job's output, and writes the result file as one JSON object of at most 256 keys m001 to m256 of finite numbers.`,
    `Answer LAB <script> ON <block> <iteration>, the block one of ${LAB_BLOCKS.join(', ')} of an iteration up to ${String(n)}, or NONE.`,
    ...again(why),
  ].join('\n');
}

/** The defect-hunter's second ask: its script's numbers alone (R7), and its forms. */
export function patternAsk(step: Extract<HuntStep, { step: 'ask-pattern' }>, tag: string, why: string | null): string {
  return [
    tag,
    `Your lab script's numbers for iteration ${String(step.iteration)}:`,
    ...Object.entries(step.numbers).map(([key, x]) => `${key} ${String(x)}`),
    'Answer PATTERN <one line> or NONE, optionally followed by GAP <one line>, a behaviour the sets do not measure.',
    ...again(why),
  ].join('\n');
}
