// The model training pack's `train` block's refusals before it loads a model (docs/plans/archive/model-training-team.md R13,
// R3b): a recipe missing a field, a field that is no whole number or out of its range, weights of no group, a seed that
// is not whole, a set job with no rows, and a base folder with no chat template — each refused naming the field, under
// the host's Python. The training itself is the studio's test, tests/train/model-training-train.test.ts.

import { afterEach, describe, expect, it } from 'vitest';

import { cleanUp, jobCopy, runBlock } from '../helpers/model-training-block-run.js';

afterEach(cleanUp);

const BASE = 'synthetic-mistral3';
const SET_JOB = '6f708192a3b4c5d6';
const TARGETS = {
  attention: ['self_attn.q_proj', 'self_attn.k_proj', 'self_attn.v_proj', 'self_attn.o_proj'],
  mlp: ['mlp.gate_proj', 'mlp.up_proj', 'mlp.down_proj'],
};
const LEARNING_RATE = 0.0001;
const RANK = 4;
const ALPHA = 8;
const STOP_AFTER = 600;
const MAX_SEQ_TOKENS = 4096;
const HALF_EPOCH = 1.5;
/** The twin's default recipe (modules/suite_model_training/run-facts.md) at a smaller rank. */
const RECIPE = {
  learningRate: LEARNING_RATE,
  rank: RANK,
  alpha: ALPHA,
  dropout: 0,
  epochs: 1,
  stopAfter: STOP_AFTER,
  maxSeqTokens: MAX_SEQ_TOKENS,
  gradAccum: 1,
};
const ROW = JSON.stringify({
  id: 'r1',
  systemPrompt: '',
  tools: [],
  messages: [{ role: 'user', content: [{ type: 'text', text: 'w1' }] }],
  target: { role: 'assistant', content: [{ type: 'text', text: 'w2' }] },
});

function setJob(rows: string | null): Record<string, string> {
  const files = jobCopy(SET_JOB, rows === null ? {} : { 'rows.jsonl': rows });
  return Object.fromEntries(Object.entries(files).map(([p, v]) => [`set/${p}`, v]));
}

async function refused(
  recipe: unknown,
  rows: string | null = `${ROW}\n`,
): Promise<readonly [number, readonly string[]]> {
  const ran = await runBlock('train', {
    files: { ...setJob(rows), 'recipe.json': JSON.stringify(recipe) },
    args: (at) => ({ base: BASE, set: at('set'), recipe: at('recipe.json') }),
    pack: { [`bases/${BASE}.json`]: JSON.stringify({ id: BASE, loraTargets: TARGETS }) },
    models: { [BASE]: { 'config.json': '{}' } },
  });
  return [ran.code, ran.stderr];
}

const good = (
  fields: Readonly<Record<string, unknown>> = {},
  rest: Readonly<Record<string, unknown>> = {},
): unknown => ({
  recipe: { ...RECIPE, ...fields },
  weights: 'attention',
  ...rest,
});

describe('train refuses before it loads a model (R13, R3b)', () => {
  it('refuses a recipe that is no {recipe, weights}, and a field missing or no whole number', async () => {
    expect(await refused([])).toEqual([1, ['train: the recipe is not {recipe, weights}']]);
    const missing = Object.fromEntries(Object.entries(RECIPE).filter(([k]) => k !== 'gradAccum'));
    expect(await refused({ recipe: missing, weights: 'attention' })).toEqual([
      1,
      ["train: the recipe's gradAccum is not a whole number of at least 1"],
    ]);
    expect(await refused(good({ rank: 0 }))).toEqual([
      1,
      ["train: the recipe's rank is not a whole number of at least 1"],
    ]);
    expect(await refused(good({ epochs: HALF_EPOCH }))).toEqual([
      1,
      ["train: the recipe's epochs is not a whole number of at least 1"],
    ]);
    expect(await refused(good({ learningRate: '1e-4' }))).toEqual([
      1,
      ["train: the recipe's learningRate is not a number"],
    ]);
  });

  it('refuses a learning rate, alpha or dropout out of range, weights of no group, and a seed not whole', async () => {
    expect(await refused(good({ learningRate: 0 }))).toEqual([1, ["train: the recipe's learningRate is not above 0"]]);
    expect(await refused(good({ alpha: -1 }))).toEqual([1, ["train: the recipe's alpha is not above 0"]]);
    expect(await refused(good({ dropout: 1 }))).toEqual([
      1,
      ["train: the recipe's dropout is not at least 0 and under 1"],
    ]);
    expect(await refused(good({}, { weights: 'all' }))).toEqual([
      1,
      ["train: the recipe's weights are none of attention, mlp, attention+mlp"],
    ]);
    expect(await refused(good({}, { seed: -1 }))).toEqual([1, ["train: the recipe's seed is not a whole number"]]);
  });

  it('refuses a set job with no rows, and a base folder with no chat template', async () => {
    expect(await refused(good(), null)).toEqual([1, ['train: the set job left no rows.jsonl']]);
    expect(await refused(good())).toEqual([1, [`train: the base ${BASE}'s folder holds no chat_template.jinja`]]);
  });
});
