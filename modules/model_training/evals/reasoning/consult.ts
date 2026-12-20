// The consults of the reasoning eval (docs/plans/archive/model-training-team.md R23): each case asked of its member exactly as
// the director asks it, through the director's own asks and answer readers, and scored by score.ts. An answer out of
// its forms is asked once more with the reason, as the director asks; a second ends the case as a fail.
//
// What carries an ask to a member and back, and runs the two blocks a case needs (`inspect` of the intake's input/,
// `validate-evals` of the eval-writer's draft), is the `EvalPorts` a runner gives: on the studio, the pack installed
// on the rung's model. A port that throws ends the eval (runCases): a run that cannot be made is not a fail.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { parseStrategist } from '../../../../images/model-training-director/src/director.js';
import {
  intakeAsk,
  intakeContext,
  parseIntakeAnswer,
  type Listed,
} from '../../../../images/model-training-director/src/intake-steps.js';
import { parseSpec, type Spec } from '../../../../images/model-training-director/src/spec.js';
import { objectivesInForce, parentOf } from '../../../../images/model-training-director/src/stall.js';
import { strategistAsk, tagOf, type Attempt } from '../../../../images/model-training-director/src/turns.js';
import {
  draftName,
  parseReviewer,
  parseWriter,
  preparationWrites,
  refusalsName,
  reviewerAsk,
  writerAsk,
  type SetToWrite,
} from '../../../../images/model-training-director/src/writing.js';
import {
  parseStrategyCase,
  ReasoningCaseInvalid,
  scoreIntake,
  scoreReview,
  scoreStrategy,
  scoreWriting,
  type IntakeAnswerKey,
  type ReviewAnswerKey,
  type Score,
  type StrategyCase,
  type WritingOutcome,
} from './score.js';
import { CASE_EVALUATION_REVIEW, CASE_EVALUATION_WRITING, CASE_INTAKE } from './run.js';

/** The members a case asks. */
export type EvalMember = 'strategist' | 'eval-writer' | 'eval-reviewer' | 'intake';

/** What a runner gives the consults: a member's answer, the two spaces the members write, and two blocks. */
export interface EvalPorts {
  /** The member's reply to `text`, whole; throws when no answer came (a refusal, a timeout). */
  readonly consult: (member: EvalMember, text: string) => Promise<string>;
  readonly writeSpace: (space: 'eval' | 'intake', name: string, text: string) => Promise<void>;
  /** A file of the space, or null when there is none. */
  readonly readSpace: (space: 'eval' | 'intake', name: string) => Promise<string | null>;
  /** `inspect` of the intake fixture's input/, as the director has it run: its listing, its copies in the space intake. */
  readonly inspectInput: (inputDir: string) => Promise<readonly Listed[]>;
  /** `validate-evals` of the draft `draft` of the space eval, for the writing fixture's specification `specDir`. */
  readonly validateEvals: (specDir: string, set: string, draft: string) => Promise<WritingOutcome>;
}

type Read<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly fault: string };

/** The line the director adds to a second try (turns.ts): the reason the first answer was refused. */
const againLine = (why: string): string => `Your last answer was refused: ${why}. Answer again in your forms.`;

const FIRST: Attempt = 1;
const SECOND: Attempt = 2;

/** An ask as the director makes it for a member but the strategist: its tag line, its lines, and a refusal's line. */
const taggedAsk =
  (member: EvalMember, iteration: number, lines: readonly string[]) =>
  (attempt: Attempt, why: string | null): string =>
    [tagOf(iteration, member, attempt), ...lines, ...(why === null ? [] : [againLine(why)])].join('\n');

/**
 * A member asked as the director asks (R3, R13, R31, R36): `ask` gives the whole text of a try, with the reason the
 * first answer was refused on the second; the answer read by `read`. Two answers out of their forms are the case's
 * fail, with the fault.
 */
async function askTwice<T>(
  ports: EvalPorts,
  member: EvalMember,
  ask: (attempt: Attempt, why: string | null) => string,
  read: (text: string) => Read<T>,
): Promise<Read<T>> {
  const first = read(await ports.consult(member, ask(FIRST, null)));
  if (first.ok) return first;
  const second = read(await ports.consult(member, ask(SECOND, first.fault)));
  return second.ok ? second : { ok: false, fault: `two answers out of their forms: ${second.fault}` };
}

/** A sweep as the change it names: a seed sweep's kind and target are both `seed`; a field sweep's `recipe <field>`. */
const sweepChange = (over: string): { readonly kind: string; readonly target: string } => ({
  kind: over === 'seed' ? 'seed' : 'recipe',
  target: over,
});

const failed = (fault: string): Score => ({ passed: false, detail: fault });

/**
 * A strategy case's ask of try `attempt`, as the director asks the strategist (turns.ts `strategistAsk`): the iteration
 * after the case's last pre-registration, the objectives in force, the ledger's verdicts and the case's notes as one
 * file of notes; with `why`, the reason the first answer was refused. Probe P4 posts these asks as they are.
 */
export function strategyAsk(c: StrategyCase, attempt: Attempt, why: string | null): string {
  return strategistAsk(
    c.events,
    nextIteration(c),
    attempt,
    why,
    c.notes === null ? [] : [{ path: 'notes.md', text: c.notes }],
  );
}

/** The iteration a case's strategist pre-registers: one past the ledger's last pre-registration, 1 with none. */
const nextIteration = (c: StrategyCase): number =>
  Math.max(0, ...c.events.flatMap((e) => (e.event === 'preregistration' ? [e.iteration] : []))) + 1;

/** A strategy case: the strategist given the case's ledger and notes, its change scored against the key (R23). */
export async function strategyAttempt(caseText: string, file: string, ports: EvalPorts): Promise<Score> {
  const c = parseStrategyCase(caseText, file);
  const objectives = objectivesInForce(c.events).map((o) => ({ measure: o.measure, set: o.set }));
  const answer = await askTwice(
    ports,
    'strategist',
    (attempt, why) => strategyAsk(c, attempt, why),
    (text) => {
      const read = parseStrategist(text, objectives, c.events);
      return read.ok ? { ok: true, value: read } : read;
    },
  );
  if (!answer.ok) return failed(answer.fault);
  const v = answer.value;
  // The parent the director would train the answer from, by its `ON` (R3a; Status mtP).
  return scoreStrategy(v.change === null ? sweepChange(v.sweep.over) : v.change, parentOf(c.events, v.actsOn), c);
}

/** The writing fixture's one set to write, and its specification. */
async function writingSet(dir: string): Promise<{ readonly spec: Spec; readonly set: SetToWrite }> {
  const read = parseSpec(JSON.parse(await readFile(join(dir, 'spec.json'), 'utf8')));
  if (!read.ok) throw new ReasoningCaseInvalid(`${dir}/spec.json: ${read.field}: ${read.message}`);
  const [set, ...more] = preparationWrites(read.spec);
  if (set === undefined || more.length > 0) throw new ReasoningCaseInvalid(`${dir}/spec.json writes not one set`);
  return { spec: read.spec, set };
}

/**
 * The target's three texts put in the space eval as the director puts them (R31 (b)), from the fixture's files, one
 * after another in the set's order: placed as each read ended, their order was the reads' (gate run 9, 2026-12-01).
 */
async function placeTexts(dir: string, set: SetToWrite, ports: EvalPorts): Promise<void> {
  for (const t of set.texts) {
    if (t.from === 'intake' || 'text' in t.from) throw new ReasoningCaseInvalid(`${t.name} is no file of ${dir}`);
    await ports.writeSpace('eval', t.name, await readFile(join(dir, t.from.path), 'utf8'));
  }
}

/** Evaluation writing: the eval-writer writes the fixture target's set, and `validate-evals` freezes it or not (R23). */
export async function writingAttempt(fixtures: string, ports: EvalPorts): Promise<Score> {
  const dir = join(fixtures, 'writing');
  const { set } = await writingSet(dir);
  await placeTexts(dir, set, ports);
  const answer = await askTwice(
    ports,
    'eval-writer',
    taggedAsk('eval-writer', set.iteration, writerAsk(set, 1)),
    (text) => parseWriter(text, set, 1),
  );
  if (!answer.ok) return failed(answer.fault);
  return scoreWriting(await ports.validateEvals(dir, set.id, draftName(set, 1)));
}

/** Evaluation review: the eval-reviewer reviews the fixture's draft for the writing fixture's target (R23). */
export async function reviewAttempt(fixtures: string, ports: EvalPorts): Promise<Score> {
  const { set } = await writingSet(join(fixtures, 'writing'));
  await placeTexts(join(fixtures, 'writing'), set, ports);
  const draft = await readFile(join(fixtures, 'review', 'draft.jsonl'), 'utf8');
  const ids = draft
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => (JSON.parse(l) as { id: string }).id);
  const planted = Object.keys(
    (JSON.parse(await readFile(join(fixtures, 'review', 'planted.json'), 'utf8')) as { planted: object }).planted,
  );
  const key: ReviewAnswerKey = { planted, others: ids.filter((id) => !planted.includes(id)) };
  await ports.writeSpace('eval', draftName(set, 1), draft);
  const answer = await askTwice(
    ports,
    'eval-reviewer',
    taggedAsk('eval-reviewer', set.iteration, reviewerAsk(set, 1, ids.length)),
    (text) => parseReviewer(text, set, 1, ids.length),
  );
  if (!answer.ok) return failed(answer.fault);
  const refusals = await ports.readSpace('eval', refusalsName(set, 1));
  if (refusals === null) return failed(`the space eval holds no ${refusalsName(set, 1)}`);
  return scoreReview(refusals, key);
}

/** Intake: the intake sorts the fixture's input/ as its specification leaves it, and its proposal is scored (R23). */
export async function intakeAttempt(fixtures: string, ports: EvalPorts): Promise<Score> {
  const dir = join(fixtures, 'intake');
  const read = parseSpec(JSON.parse(await readFile(join(dir, 'spec.json'), 'utf8')));
  if (!read.ok) throw new ReasoningCaseInvalid(`${dir}/spec.json: ${read.field}: ${read.message}`);
  const key = JSON.parse(await readFile(join(dir, 'key.json'), 'utf8')) as IntakeAnswerKey;
  const context = intakeContext(read.spec, await ports.inspectInput(join(dir, 'input')));
  const answer = await askTwice(ports, 'intake', taggedAsk('intake', 0, intakeAsk(read.spec)), (text) =>
    parseIntakeAnswer(text),
  );
  if (!answer.ok) return failed(answer.fault);
  return scoreIntake(answer.value, await ports.readSpace('intake', answer.value), context, key);
}

/** Where a rung's run reads its cases: the granted strategy cases' folder, and the pack's fixtures. */
export interface CaseSources {
  readonly strategyFolder: string;
  readonly fixtures: string;
}

/** A case by its name (run.ts `reasoningCases`). */
const ATTEMPTS: Readonly<Record<string, (sources: CaseSources, ports: EvalPorts) => Promise<Score>>> = {
  [CASE_EVALUATION_WRITING]: async (s, p) => writingAttempt(s.fixtures, p),
  [CASE_EVALUATION_REVIEW]: async (s, p) => reviewAttempt(s.fixtures, p),
  [CASE_INTAKE]: async (s, p) => intakeAttempt(s.fixtures, p),
};
/** A strategy case's name: `strategy/` and its file of the granted folder. */
const STRATEGY_PREFIX = 'strategy/';

/**
 * The `attempt` runCases takes: case `name` asked of its member through `ports` and scored, `detail` given each score
 * as the runner logs it. A name of no case is a defect of the runner, thrown.
 */
export function reasoningAttempt(
  sources: CaseSources,
  ports: EvalPorts,
  detail: (name: string, repeat: number, score: Score) => void,
): (name: string, repeat: number) => Promise<boolean> {
  return async (name, repeat) => {
    const fixed = ATTEMPTS[name];
    let score: Score;
    if (fixed !== undefined) score = await fixed(sources, ports);
    else if (name.startsWith(STRATEGY_PREFIX)) {
      const file = name.slice(STRATEGY_PREFIX.length);
      score = await strategyAttempt(await readFile(join(sources.strategyFolder, file), 'utf8'), file, ports);
    } else throw new Error(`the reasoning eval has no case ${name}`);
    detail(name, repeat, score);
    return score.passed;
  };
}
