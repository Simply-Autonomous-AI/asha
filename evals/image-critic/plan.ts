// The critic's ladder eval, its parts that load no model (docs/plans/image-generation.md R48 (l), A77, A78): which rung a
// run measures, which cases at how many repeats, and whether it may write the rung's record. The studio runner is
// tests/studio/image-critic-eval.studio.test.ts; the cases and their scoring are ./boxes.ts.
//
// IMAGE_CRITIC_RUNG=<model> names the rung, one of ladders/image-critic.json's; the run launches the team with
// `rung=image-critic:<model>` (model-ladder R9), so the critic's recipe must name the ladder. Every case at eval.json's
// repeats is the eval, and at 48 of 48 it writes evals/image-critic/results/<model>.json through model-ladder R14's
// writer. IMAGE_CRITIC_EVAL_CASES (case ids, comma-separated), or IMAGE_CRITIC_EVAL_REPEATS other than eval.json's,
// make it a diagnostic pass, which writes no record.

/** What a run measures and may write. */
export interface CriticEvalPlan {
  readonly model: string;
  readonly cases: readonly string[];
  readonly repeats: number;
  /** `record`: the whole eval, which writes the rung's record at every run passed; `none`: a diagnostic pass. */
  readonly writes: 'record' | 'none';
}

/** A run that cannot start, every reason named. */
export class CriticEvalRefused extends Error {
  constructor(problems: readonly string[]) {
    super(`the critic's ladder eval cannot start:\n- ${problems.join('\n- ')}`);
    this.name = 'CriticEvalRefused';
  }
}

/** A positive whole number written in decimal digits: matches "1" and "12", rejects "0", "01", "1.5" and "x". */
const POSITIVE = /^[1-9]\d*$/;

/**
 * The run's plan from its environment, the ladder's rungs, the critic recipe's `modelLadder`, the box set's case ids
 * and eval.json's repeats; refused, naming every problem, when no rung or another model is named, the recipe does not
 * name the ladder, a chosen case is no case of the set or named twice, or the repeats are no positive whole number.
 */
export function criticEvalPlan(
  env: Readonly<Record<string, string | undefined>>,
  facts: {
    readonly rungs: readonly string[];
    readonly recipeLadder: string | null;
    readonly caseIds: readonly string[];
    readonly repeats: number;
  },
): CriticEvalPlan {
  const problems: string[] = [];
  const model = env['IMAGE_CRITIC_RUNG'];
  if (model === undefined || model === '')
    problems.push(`IMAGE_CRITIC_RUNG must name a rung of ladders/image-critic.json: ${facts.rungs.join(' or ')}`);
  else if (!facts.rungs.includes(model))
    problems.push(`IMAGE_CRITIC_RUNG ${model} is no rung of ladders/image-critic.json: ${facts.rungs.join(' or ')}`);
  if (facts.recipeLadder !== 'image-critic') {
    const named = facts.recipeLadder === null ? 'no model ladder' : `model ladder ${facts.recipeLadder}`;
    problems.push(
      `modules/image_generation/critic.json names ${named}, not image-critic, so rung=image-critic:<model> launches nothing`,
    );
  }
  const chosen = env['IMAGE_CRITIC_EVAL_CASES'];
  const cases = chosen === undefined ? facts.caseIds : chosen.split(',').map((c) => c.trim());
  const unknown = cases.filter((c) => !facts.caseIds.includes(c));
  if (unknown.length > 0) problems.push(`IMAGE_CRITIC_EVAL_CASES names no case of the box set: ${unknown.join(', ')}`);
  const twice = cases.filter((c, i) => cases.indexOf(c) !== i);
  if (twice.length > 0) problems.push(`IMAGE_CRITIC_EVAL_CASES names a case twice: ${twice.join(', ')}`);
  const givenRepeats = env['IMAGE_CRITIC_EVAL_REPEATS'];
  if (givenRepeats !== undefined && !POSITIVE.test(givenRepeats))
    problems.push(`IMAGE_CRITIC_EVAL_REPEATS must be a positive whole number, not ${JSON.stringify(givenRepeats)}`);
  if (problems.length > 0) throw new CriticEvalRefused(problems);
  const repeats = givenRepeats === undefined ? facts.repeats : Number(givenRepeats);
  const whole = chosen === undefined && repeats === facts.repeats;
  return { model: model ?? '', cases, repeats, writes: whole ? 'record' : 'none' };
}
