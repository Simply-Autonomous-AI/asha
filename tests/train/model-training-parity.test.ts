// The model training pack's `parity` block on a synthetic model of the base's architecture (docs/plans/archive/model-training-team.md
// R10; Answered 91 and 92): mlx-lm 0.29.1's own LoRA initialisation and its own `fuse`, under the `train` environment's
// Python, on the studio alone (vitest.train.config.mts; it loads a model on the GPU). The synthetic model
// (tests/helpers/synthetic_mistral3.py) is the base's `Mistral3ForConditionalGeneration` with two decoder layers: 21
// language-model tensors and 5 of the vision tower and projector, which mlx-lm's fuse drops. The faults are mlx-lm's own
// behaviour on a base that carries what its sanitize changes, never a stand-in fuse.

import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { byCodeUnit } from '../../src/shared/order.js';
import { cleanUp, runBlock, type BlockRan } from '../helpers/model-training-block-run.js';
import { TRAIN_PYTHON_TIMEOUT_MS, trainPython } from '../helpers/train-python.js';

const exec = promisify(execFile);
const SYNTHETIC = join(import.meta.dirname, '..', 'helpers', 'synthetic_mistral3.py');
const BASE = 'synthetic-mistral3';
/** Two imports of mlx-lm and transformers and a fuse of a few hundred KB: under 20 s on the studio; bounded at 15 times. */
const RUN_MS = 300_000;
const MAKE_MS = 120_000;
/** The synthetic model's language-model tensors, the fused count; one more is a profile's count that is wrong. */
const FUSED = 21;
const WRONG = FUSED + 1;
/** mlx-lm's own LoRA defaults, which the empty adapter is made at. */
const RANK = 8;
const SCALE = 20;
const SHA_HEX = 64;
const ATTENTION = ['self_attn.q_proj', 'self_attn.k_proj', 'self_attn.v_proj', 'self_attn.o_proj'];
const MLP = ['mlp.gate_proj', 'mlp.up_proj', 'mlp.down_proj'];
/** The synthetic model's language-model tensors: each of two layers' nine, and the embedding, final norm and head. */
const LANGUAGE = [
  'language_model.lm_head.weight',
  'language_model.model.embed_tokens.weight',
  ...[0, 1].flatMap((n) =>
    [
      'input_layernorm.weight',
      'mlp.down_proj.weight',
      'mlp.gate_proj.weight',
      'mlp.up_proj.weight',
      'post_attention_layernorm.weight',
      'self_attn.k_proj.weight',
      'self_attn.o_proj.weight',
      'self_attn.q_proj.weight',
      'self_attn.v_proj.weight',
    ].map((t) => `language_model.model.layers.${String(n)}.${t}`),
  ),
  'language_model.model.norm.weight',
].sort(byCodeUnit);

let python = '';
const folders: string[] = [];
beforeAll(async () => {
  python = await trainPython();
}, TRAIN_PYTHON_TIMEOUT_MS);
afterEach(cleanUp);
afterAll(async () => {
  await Promise.all(folders.splice(0).map((f) => rm(f, { recursive: true, force: true })));
});

/** A synthetic base written by the train environment's Python, with the flags given. */
async function synthetic(...flags: string[]): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'asha-synthetic-'));
  folders.push(root);
  const folder = join(root, BASE);
  await exec(python, ['-I', '-B', SYNTHETIC, folder, ...flags], { timeout: MAKE_MS });
  return folder;
}

/** The base's profile as the pack holds it, with the fields given. */
function profile(fields: Readonly<Record<string, unknown>>): string {
  return JSON.stringify({
    id: BASE,
    chatTemplateSha256: '0'.repeat(SHA_HEX),
    toolCall: { start: '[TOOL_CALLS]', format: 'name[ARGS]json' },
    stop: ['</s>'],
    loraTargets: { attention: ATTENTION, mlp: MLP },
    tensors: FUSED,
    quantisations: ['Q8_0'],
    servedAs: 'none',
    ...fields,
  });
}

/** `parity` of `folder` as the base, its profile with `fields`. */
function parity(folder: string, fields: Readonly<Record<string, unknown>> = {}): Promise<BlockRan> {
  return runBlock('parity', {
    args: () => ({ base: BASE }),
    pack: { [`bases/${BASE}.json`]: profile(fields) },
    modelDirs: { [BASE]: folder },
    python,
    boundMs: RUN_MS,
  });
}

const refusal = (faults: string): string => `parity: the empty fuse is not the base: ${faults}`;

describe('parity (R10; Answered 91): the base’s empty fuse, by mlx-lm’s own LoRA initialisation and fuse', () => {
  it(
    'gives back the base’s 21 language-model tensors unchanged, the vision tower dropped, and answers their count',
    async () => {
      const ran = await parity(await synthetic());
      expect([ran.code, ran.stderr, ran.result]).toEqual([
        0,
        [],
        { block: 'parity', version: '1', given: {}, tensors: FUSED },
      ]);
      expect(typeof ran.peakGiB === 'number' && ran.peakGiB > 0).toBe(true);
      const index = JSON.parse((await ran.read('fused/model.safetensors.index.json')) ?? 'null') as {
        weight_map: Record<string, string>;
      };
      expect(Object.keys(index.weight_map).sort(byCodeUnit)).toEqual(LANGUAGE);
      expect(JSON.parse((await ran.read('adapter/adapter_config.json')) ?? 'null')).toEqual({
        fine_tune_type: 'lora',
        lora_parameters: { dropout: 0, keys: [...ATTENTION, ...MLP], rank: RANK, scale: SCALE },
        num_layers: -1,
      });
      expect((await readFile(join(ran.out, 'adapter', 'adapters.safetensors'))).length).toBeGreaterThan(0);
    },
    RUN_MS,
  );

  it(
    'refuses a fuse that moves a norm: mlx-lm multiplies a weight_scale_inv into it and drops it',
    async () => {
      const ran = await parity(await synthetic('--norm-scale'));
      expect([ran.code, ran.stderr, ran.result]).toEqual([
        1,
        [
          refusal(
            '1 tensor(s) of the base missing from the fused model: ' +
              'language_model.model.layers.0.input_layernorm.weight_scale_inv; ' +
              '1 norm tensor(s) moved: language_model.model.layers.0.input_layernorm.weight',
          ),
        ],
        null,
      ]);
    },
    RUN_MS,
  );

  it(
    'refuses a fuse that drops a language-model tensor: mlx-lm drops a rotary inv_freq on load',
    async () => {
      const ran = await parity(await synthetic('--inv-freq'));
      expect([ran.code, ran.stderr, ran.result]).toEqual([
        1,
        [
          refusal(
            '1 tensor(s) of the base missing from the fused model: ' +
              'language_model.model.layers.0.self_attn.rotary_emb.inv_freq',
          ),
        ],
        null,
      ]);
    },
    RUN_MS,
  );

  it(
    'refuses a fused count that is not the profile’s',
    async () => {
      const ran = await parity(await synthetic(), { tensors: WRONG });
      expect([ran.code, ran.stderr, ran.result]).toEqual([
        1,
        [refusal('the fused model holds 21 tensors, the profile 22')],
        null,
      ]);
    },
    RUN_MS,
  );

  it(
    'refuses a LoRA target that matches no module of a layer, which would adapt nothing and fuse cleanly',
    async () => {
      const ran = await parity(await synthetic(), {
        loraTargets: { attention: [...ATTENTION, 'self_attn.qkv_proj'], mlp: MLP },
      });
      expect([ran.code, ran.stderr, ran.result]).toEqual([
        1,
        ['parity: the loraTargets self_attn.qkv_proj match no module of layer 0 of the base'],
        null,
      ]);
    },
    RUN_MS,
  );
});
