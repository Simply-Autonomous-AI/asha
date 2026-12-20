// The model training pack's `parity` block's refusals before it loads anything (docs/plans/archive/model-training-team.md R10;
// its build notes "A base's profile"; Answered 91): a profile with no fused count, or LoRA targets that are not module
// paths, and a base with no folder or no index, each refused naming the base and the field, under the host's Python —
// no model, no GPU, no package of the `train` environment. The fuse itself is the studio's test,
// tests/train/model-training-parity.test.ts.

import { afterEach, describe, expect, it } from 'vitest';

import { cleanUp, runBlock } from '../helpers/model-training-block-run.js';

afterEach(cleanUp);

const BASE = 'synthetic-mistral3';
const TARGETS = {
  attention: ['self_attn.q_proj', 'self_attn.k_proj', 'self_attn.v_proj', 'self_attn.o_proj'],
  mlp: ['mlp.gate_proj', 'mlp.up_proj', 'mlp.down_proj'],
};
const FUSED = 309;

/** `parity` with a profile of `fields` and, unless `models` says otherwise, a base folder holding an index. */
async function refused(
  fields: Readonly<Record<string, unknown>>,
  models: Readonly<Record<string, Readonly<Record<string, string>>>> = {
    [BASE]: { 'model.safetensors.index.json': '{"weight_map": {}}' },
  },
): Promise<readonly [number, readonly string[]]> {
  const ran = await runBlock('parity', {
    args: () => ({ base: BASE }),
    pack: { [`bases/${BASE}.json`]: JSON.stringify({ id: BASE, tensors: FUSED, loraTargets: TARGETS, ...fields }) },
    models,
  });
  return [ran.code, ran.stderr];
}

describe('parity refuses before loading anything (R10; Answered 91)', () => {
  it('refuses a profile with no fused count, a count of 0 and a count that is a boolean', async () => {
    const no = [1, [`parity: the profile of ${BASE} has no tensors count`]];
    expect(await refused({ tensors: undefined })).toEqual(no);
    expect(await refused({ tensors: 0 })).toEqual(no);
    expect(await refused({ tensors: true })).toEqual(no);
  });

  it('refuses LoRA targets left as the example’s placeholder, a group missing, a bare name, a repeat and an overlap', async () => {
    expect(await refused({ loraTargets: { attention: ['<set by step 6>'], mlp: ['<set by step 6>'] } })).toEqual([
      1,
      [`parity: the loraTargets attention of ${BASE} is not a list of module paths`],
    ]);
    expect(await refused({ loraTargets: { attention: TARGETS.attention } })).toEqual([
      1,
      [`parity: the profile of ${BASE} has no loraTargets of attention and mlp`],
    ]);
    expect(await refused({ loraTargets: { attention: TARGETS.attention, mlp: ['down_proj'] } })).toEqual([
      1,
      [`parity: the loraTargets mlp of ${BASE} is not a list of module paths`],
    ]);
    expect(
      await refused({ loraTargets: { attention: TARGETS.attention, mlp: ['mlp.up_proj', 'mlp.up_proj'] } }),
    ).toEqual([1, [`parity: the loraTargets mlp of ${BASE} is not a list of module paths`]]);
    expect(
      await refused({ loraTargets: { attention: TARGETS.attention, mlp: ['mlp.up_proj', 'self_attn.q_proj'] } }),
    ).toEqual([1, [`parity: the loraTargets of ${BASE} name a module in both groups`]]);
  });

  it('refuses a base the daemon handed no folder, a folder with no weights, and a base of no known architecture', async () => {
    expect(await refused({}, {})).toEqual([1, [`parity: the base ${BASE} has no folder among the models given`]]);
    expect(await refused({}, { [BASE]: { 'config.json': '{}' } })).toEqual([
      1,
      [`parity: the base ${BASE}'s folder holds neither model.safetensors.index.json nor model.safetensors`],
    ]);
    expect(
      await refused({}, { [BASE]: { 'model.safetensors': '', 'config.json': '{"model_type": "llama"}' } }),
    ).toEqual([1, [`parity: no identity rule of a fuse is known for a llama base`]]);
  });
});
