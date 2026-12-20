// The scorers of the reasoning eval (docs/plans/archive/model-training-team.md R23): a script and no model. Each takes what a
// member answered, read by the director's own readers where the director has one, and the case's answer key, and says
// whether the case passed and why, in words a log keeps whole. It lies in the eval's folder, so model-ladder R14's
// evalSha256 binds a rung's pass to it.
//
// The four kinds of case, one for each thing a rung is asked to do:
// - strategy: the strategist's pre-registration, its kind and target in the case's `accept`, trained from that entry's
//   parent (a case file read by `parseStrategyCase`, from the folder granted at run time);
// - evaluation writing: `validate-evals` froze the eval-writer's draft for the fixture target;
// - evaluation review: the eval-reviewer's refusals file refuses all 5 planted items and at most 2 of the other 20;
// - intake: the proposal validates by R36, as the director judges it, every file is in the class the fixture gives
//   and both findings are proposed with the fixture's keys.

import { readProposal } from '../../../../images/model-training-director/src/intake-steps.js';
import type { IntakeContext } from '../../../../images/model-training-director/src/intake.js';
import { parseLedger, type LedgerEvent } from '../../../../images/model-training-director/src/ledger.js';
import { inVocabulary } from '../../../../images/model-training-director/src/vocabulary.js';

/** A change as a pre-registration names it: its kind and its target (the build notes' vocabulary). */
export interface Change {
  readonly kind: string;
  readonly target: string;
}

/**
 * An accepted change and the iteration it trains from, by R3a as `parentOf` gives it: the same change on another parent
 * is another step (the lead's ruling of 2026-12-02, Status mtP: the cases had held the record's parents, not R3a's).
 */
interface AcceptedChange extends Change {
  readonly parent: number;
}

/** A strategy case's answer key: the changes the record shows were the right next step, and those it shows were not. */
export interface StrategyAnswerKey {
  readonly accept: readonly AcceptedChange[];
  readonly reject: readonly Change[];
}

/** A case's outcome: whether it passed, and why. */
export interface Score {
  readonly passed: boolean;
  readonly detail: string;
}

/** A case file or answer key that cannot be scored, naming the problem: a defect of the case, never a model's fail. */
export class ReasoningCaseInvalid extends Error {
  constructor(problem: string) {
    super(problem);
    this.name = 'ReasoningCaseInvalid';
  }
}

const sameChange = (a: Change, b: Change): boolean => a.kind === b.kind && a.target === b.target;
const changeText = (c: Change): string => `${c.kind} ${c.target}`;

/**
 * Strategy: passes when the pre-registration's kind and target are in `accept` and it trains from that entry's parent,
 * `parent` being the iteration the director would train it from (`parentOf`, by its `ON`) (R23, R3a).
 */
export function scoreStrategy(change: Change, parent: number, key: StrategyAnswerKey): Score {
  if (key.accept.length === 0) throw new ReasoningCaseInvalid('a strategy case accepts no change');
  const both = key.accept.find((a) => key.reject.some((r) => sameChange(a, r)));
  if (both !== undefined)
    throw new ReasoningCaseInvalid(`a strategy case lists ${changeText(both)} in both accept and reject`);
  const accepted = key.accept.filter((a) => sameChange(a, change));
  if (accepted.some((a) => a.parent === parent))
    return { passed: true, detail: `${changeText(change)} from iteration ${String(parent)} is in accept` };
  const [first] = accepted;
  if (first !== undefined) {
    const from = `from iteration ${String(first.parent)}, but trains from iteration ${String(parent)}`;
    return { passed: false, detail: `${changeText(change)} is in accept ${from}` };
  }
  if (key.reject.some((r) => sameChange(r, change)))
    return { passed: false, detail: `${changeText(change)} is in reject` };
  return { passed: false, detail: `${changeText(change)} is in neither accept nor reject` };
}

/** A strategy case: the ledger up to its iteration, the notes the strategist is given, and its answer key (R23). */
export interface StrategyCase extends StrategyAnswerKey {
  /** The ledger's text, one event a line, as the director writes `ledger.jsonl`. */
  readonly ledger: string;
  readonly events: readonly LedgerEvent[];
  /** The notes that passed `screen`, as the director gives them; null when the job has none. */
  readonly notes: string | null;
}

type Obj = Readonly<Record<string, unknown>>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** One change of a case's list, `{kind, target}` of the vocabulary and, in `accept`, its `parent`. */
function changeOf(c: unknown, where: string, keys: readonly string[]): Obj & Change {
  const form = `{${keys.join(', ')}}`;
  if (!isObj(c) || Object.keys(c).length !== keys.length || keys.some((k) => !(k in c)))
    throw new ReasoningCaseInvalid(`${where} is not ${form}`);
  const { kind, target } = c;
  if (typeof kind !== 'string' || typeof target !== 'string' || !inVocabulary(kind, target))
    throw new ReasoningCaseInvalid(`${where}, ${String(kind)} ${String(target)}, is not of the vocabulary`);
  return { ...c, kind, target };
}

const listOf = (value: unknown, file: string, field: string): readonly unknown[] => {
  if (!Array.isArray(value)) throw new ReasoningCaseInvalid(`${file}: ${field} is not a list`);
  return value;
};

/** A case's rejected changes, each `{kind, target}`: refused from any parent. */
function rejectedOf(value: unknown, file: string): Change[] {
  return listOf(value, file, 'reject').map((c, i) => {
    const { kind, target } = changeOf(c, `${file}: reject[${String(i)}]`, ['kind', 'target']);
    return { kind, target };
  });
}

/** A case's accepted changes, each `{kind, target, parent}`, the parent the base or an iteration with a verdict. */
function acceptedOf(value: unknown, file: string, events: readonly LedgerEvent[]): AcceptedChange[] {
  const caused = new Set([0, ...events.flatMap((e) => (e.event === 'verdict' ? [e.iteration] : []))]);
  return listOf(value, file, 'accept').map((c, i) => {
    const where = `${file}: accept[${String(i)}]`;
    const { kind, target, parent } = changeOf(c, where, ['kind', 'target', 'parent']);
    if (typeof parent !== 'number' || !Number.isInteger(parent) || !caused.has(parent))
      throw new ReasoningCaseInvalid(
        `${where} trains from iteration ${String(parent)}, which is not the base or an iteration with a verdict`,
      );
    return { kind, target, parent };
  });
}

/**
 * A strategy case file's text: one JSON object, `{ledger, notes, accept, reject}` and no other key; the ledger every
 * line an event of the director's ledger (`parseLedger`); `accept` not empty, each entry's `parent` the base (0) or an
 * iteration with a verdict; every change of the vocabulary and none in both lists. Refused, naming the file and the fault, so a case that cannot be scored never reads as a model's fail.
 */
export function parseStrategyCase(text: string, file: string): StrategyCase {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ReasoningCaseInvalid(`${file}: is not JSON`);
  }
  if (!isObj(raw)) throw new ReasoningCaseInvalid(`${file}: is not an object`);
  const stray = Object.keys(raw).find((k) => !['ledger', 'notes', 'accept', 'reject'].includes(k));
  if (stray !== undefined) throw new ReasoningCaseInvalid(`${file}: holds the key ${stray}`);
  const { ledger, notes } = raw;
  if (typeof ledger !== 'string' || ledger.length === 0)
    throw new ReasoningCaseInvalid(`${file}: ledger is not the ledger's text`);
  if (notes !== null && typeof notes !== 'string') throw new ReasoningCaseInvalid(`${file}: notes is not text or null`);
  let events: readonly LedgerEvent[];
  try {
    events = parseLedger(ledger);
  } catch (error) {
    throw new ReasoningCaseInvalid(`${file}: its ledger does not read: ${(error as Error).message}`);
  }
  const key = { accept: acceptedOf(raw.accept, file, events), reject: rejectedOf(raw.reject, file) };
  if (key.accept.length === 0) throw new ReasoningCaseInvalid(`${file}: accepts no change`);
  const both = key.accept.find((a) => key.reject.some((r) => sameChange(a, r)));
  if (both !== undefined)
    throw new ReasoningCaseInvalid(`${file}: lists ${changeText(both)} in both accept and reject`);
  return { ledger, events, notes, ...key };
}

/** How the `validate-evals` job of the eval-writer's draft ended: its result's set, or its failure. */
export type WritingOutcome =
  | { readonly state: 'succeeded'; readonly set: { readonly id: string; readonly items: number } }
  | { readonly state: 'failed'; readonly error: string };

/** Evaluation writing: passes when `validate-evals` froze the eval-writer's draft (R23). */
export function scoreWriting(outcome: WritingOutcome): Score {
  if (outcome.state === 'failed') return { passed: false, detail: `validate-evals failed: ${outcome.error}` };
  return { passed: true, detail: `validate-evals froze ${outcome.set.id} with ${String(outcome.set.items)} items` };
}

/** The review fixture's answer key: the ids planted wrong, and every other id of the draft. */
export interface ReviewAnswerKey {
  readonly planted: readonly string[];
  readonly others: readonly string[];
}

/** The most of the draft's other items the eval-reviewer may refuse and pass (R23: "at most 2 of the other 20"). */
const MOST_OTHERS_REFUSED = 2;
/** The reviewer's reason codes, as its brief and `validate-evals` give them (Answered 75 (5)). */
const REVIEW_REASONS: readonly string[] = [
  'wrong-expectation',
  'ambiguous',
  'not-the-workflow',
  'duplicate',
  'unanswerable',
];

/**
 * The ids a refusals file refuses, one line `<id> <reason code>` a refused item, blank lines ignored, as
 * `validate-evals` reads it; or the first line that is not of that form, or repeats an id.
 */
function refusedIds(text: string): { readonly ids: readonly string[] } | { readonly fault: string } {
  return text.split('\n').reduce<{ readonly ids: readonly string[] } | { readonly fault: string }>(
    (so, line, i) => {
      if ('fault' in so || line.trim() === '') return so;
      const [id = '', reason = '', ...rest] = line.trim().split(' ');
      if (rest.length > 0 || !REVIEW_REASONS.includes(reason))
        return { fault: `refusals line ${String(i + 1)} is not an id and one reason code: ${line}` };
      if (so.ids.includes(id)) return { fault: `refusals line ${String(i + 1)} repeats ${id}` };
      return { ids: [...so.ids, id] };
    },
    { ids: [] },
  );
}

/** Evaluation review: passes when the refusals file refuses every planted item and at most 2 of the others (R23). */
export function scoreReview(refusals: string, key: ReviewAnswerKey): Score {
  const read = refusedIds(refusals);
  if ('fault' in read) return { passed: false, detail: read.fault };
  const refused = read.ids;
  const stranger = refused.find((id) => !key.planted.includes(id) && !key.others.includes(id));
  if (stranger !== undefined) return { passed: false, detail: `refused ${stranger}, which the draft has not` };
  const missed = key.planted.filter((id) => !refused.includes(id));
  const othersRefused = key.others.filter((id) => refused.includes(id)).length;
  const counts =
    `refused ${String(key.planted.length - missed.length)} of ${String(key.planted.length)} planted and ` +
    `${String(othersRefused)} of ${String(key.others.length)} others (at most ${String(MOST_OTHERS_REFUSED)})`;
  const passed = missed.length === 0 && othersRefused <= MOST_OTHERS_REFUSED;
  return { passed, detail: missed.length === 0 ? counts : `${counts}; not refused: ${missed.join(', ')}` };
}

/** The intake fixture's answer key: each file's class, and the keys of the findings its earlier report names. */
export interface IntakeAnswerKey {
  readonly classes: Readonly<Record<string, string>>;
  readonly findings: readonly string[];
}

/**
 * Intake: passes when the proposal file `name`, its text `text` (null when the intake wrote none), validates by R36 as
 * the director judges it (`readProposal`), every file of the fixture is in the class the fixture gives, and the
 * findings imported are exactly the fixture's, by key (R23).
 */
export function scoreIntake(name: string, text: string | null, context: IntakeContext, key: IntakeAnswerKey): Score {
  const read = readProposal(name, text, context);
  if (!read.ok) return { passed: false, detail: `the proposal does not validate: ${read.fault}` };
  const { files, imported } = read.value;
  const misplaced = Object.entries(key.classes)
    .map(([path, expected]): string | undefined => {
      const file = files.find((f) => f.path === path);
      if (file === undefined) throw new ReasoningCaseInvalid(`the fixture's ${path} is no file of the listing`);
      return file.class === expected ? undefined : `${path} is ${file.class}, not ${expected}`;
    })
    .find((problem) => problem !== undefined);
  if (misplaced !== undefined) return { passed: false, detail: misplaced };
  const proposed = imported.map((f) => f.key);
  const same = proposed.length === key.findings.length && key.findings.every((k) => proposed.includes(k));
  if (!same)
    return {
      passed: false,
      detail: `findings proposed ${proposed.join(', ') || 'none'}; the fixture gives ${key.findings.join(', ')}`,
    };
  const n = String(files.length);
  const m = String(key.findings.length);
  return { passed: true, detail: `${n} of ${n} files in their class; ${m} of ${m} findings with their keys` };
}
