// The model training pack's `fuse` block on a synthetic model of the base's architecture (docs/plans/archive/model-training-team.md
// R16; Answered 91 and 92): a `train` job's adapter fused by mlx-lm 0.29.1's own `fuse`, checked by parity's rule with
// the adapter's modules let move, and written text-only, under the `train` environment's Python, on the studio alone
// (vitest.train.config.mts). The adapter is mlx-lm's own LoRA layers with a random `lora_b`
// (tests/helpers/synthetic_adapter.py), so the fuse moves exactly the modules it adapts.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { byCodeUnit } from '../../src/shared/order.js';
import { cleanUp, runBlock, type BlockRan } from '../helpers/model-training-block-run.js';
import { TRAIN_PYTHON_TIMEOUT_MS, trainPython } from '../helpers/train-python.js';

const exec = promisify(execFile);
const HELPERS = join(import.meta.dirname, '..', 'helpers');
const BASE = 'synthetic-mistral3';
const TRAIN_JOB = '1a2b3c4d5e6f7081';
/** A fuse of a few hundred KB, a text-only rewrite and two imports of mlx-lm: under 30 s; bounded at 10 times. */
const RUN_MS = 300_000;
const MAKE_MS = 120_000;
const FUSED = 21;
const WRONG = FUSED + 1;
const SHA_HEX = 64;
const ATTENTION = ['self_attn.q_proj', 'self_attn.k_proj', 'self_attn.v_proj', 'self_attn.o_proj'];
const MLP = ['mlp.gate_proj', 'mlp.up_proj', 'mlp.down_proj'];
/** synthetic_mistral3.py's chat template. */
const TEMPLATE = "{{ bos_token }}{% for m in messages %}[INST]{{ m['content'] }}[/INST]{% endfor %}";
const LAYER = [
  'input_layernorm.weight',
  'mlp.down_proj.weight',
  'mlp.gate_proj.weight',
  'mlp.up_proj.weight',
  'post_attention_layernorm.weight',
  'self_attn.k_proj.weight',
  'self_attn.o_proj.weight',
  'self_attn.q_proj.weight',
  'self_attn.v_proj.weight',
];
/** The fused model's tensors, text-only: each of two layers' nine, and the embedding, final norm and head. */
const TEXT_ONLY = [
  'lm_head.weight',
  'model.embed_tokens.weight',
  ...[0, 1].flatMap((n) => LAYER.map((t) => `model.layers.${String(n)}.${t}`)),
  'model.norm.weight',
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

async function scratch(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'asha-synthetic-'));
  folders.push(root);
  return root;
}

/** A synthetic base with `flags`, and a `train` job's output holding an adapter of it over `modules`. */
async function made(modules: readonly string[], ...flags: string[]): Promise<{ base: string; job: string }> {
  const root = await scratch();
  const base = join(root, BASE);
  await exec(python, ['-I', '-B', join(HELPERS, 'synthetic_mistral3.py'), base, ...flags], { timeout: MAKE_MS });
  const job = join(root, 'train-job');
  await mkdir(job);
  await writeFile(join(job, 'job.json'), JSON.stringify({ job: TRAIN_JOB }));
  await exec(
    python,
    ['-I', '-B', join(HELPERS, 'synthetic_adapter.py'), base, join(job, 'adapter'), modules.join(',')],
    {
      timeout: MAKE_MS,
    },
  );
  return { base, job };
}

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

function fuse(m: { base: string; job: string }, fields: Readonly<Record<string, unknown>> = {}): Promise<BlockRan> {
  return runBlock('fuse', {
    args: (at) => ({ base: BASE, adapter: at('adapter') }),
    links: { adapter: m.job },
    pack: { [`bases/${BASE}.json`]: profile(fields) },
    modelDirs: { [BASE]: m.base },
    python,
    boundMs: RUN_MS,
  });
}

/** The tensors of `fused` (text-only names) whose values differ from the base's, by mlx. */
async function moved(base: string, fused: string): Promise<string[]> {
  const code = [
    'import json, sys',
    'from pathlib import Path',
    'import mlx.core as mx',
    'def load(d):',
    '    out = {}',
    '    for f in sorted(Path(d).glob("model*.safetensors")):',
    '        out.update(mx.load(str(f)))',
    '    return out',
    'b, f = load(sys.argv[1]), load(sys.argv[2])',
    'names = sorted(n for n in f if mx.any(f[n].astype(mx.float32) != b["language_model." + n].astype(mx.float32)).item())',
    'print(json.dumps(names))',
  ].join('\n');
  const { stdout } = await exec(python, ['-I', '-B', '-c', code, base, fused], { timeout: MAKE_MS });
  return JSON.parse(stdout) as string[];
}

const refusal = (faults: string): string =>
  `fuse: the fused model breaks the identity of what the adapter does not train: ${faults}`;

describe('fuse (R16; Answered 91): the adapter fused, its untrained tensors the base’s, the model written text-only', () => {
  it(
    'fuses an attention adapter, moving its projections alone, and writes a text-only model with the base’s template',
    async () => {
      const m = await made(ATTENTION);
      const ran = await fuse(m);
      const sha = createHash('sha256').update(TEMPLATE).digest('hex');
      expect([ran.code, ran.stderr, ran.result]).toEqual([
        0,
        [],
        { block: 'fuse', version: '1', given: { adapter: TRAIN_JOB }, tensors: FUSED, chatTemplateSha256: sha },
      ]);
      const fused = join(ran.out, 'fused');
      const index = JSON.parse(await readFile(join(fused, 'model.safetensors.index.json'), 'utf8')) as {
        weight_map: Record<string, string>;
      };
      expect(Object.keys(index.weight_map).sort(byCodeUnit)).toEqual(TEXT_ONLY);
      const config = JSON.parse(await readFile(join(fused, 'config.json'), 'utf8')) as Record<string, unknown>;
      expect([
        config['architectures'],
        config['model_type'],
        'vision_config' in config,
        'text_config' in config,
      ]).toEqual([['Ministral3ForCausalLM'], 'ministral3', false, false]);
      expect(await moved(m.base, fused)).toEqual(
        [0, 1].flatMap((n) => ATTENTION.map((t) => `model.layers.${String(n)}.${t}.weight`)).sort(byCodeUnit),
      );
      expect(await readFile(join(fused, 'tokenizer.json'))).toEqual(await readFile(join(m.base, 'tokenizer.json')));
      await expect(stat(join(ran.out, '.fused-mlx'))).rejects.toMatchObject({ code: 'ENOENT' });
    },
    RUN_MS,
  );

  it(
    'refuses a fuse that moves a norm the adapter does not train',
    async () => {
      const ran = await fuse(await made(ATTENTION, '--norm-scale'));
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
    'refuses a fused count that is not the profile’s',
    async () => {
      const ran = await fuse(await made(ATTENTION), { tensors: WRONG });
      expect([ran.code, ran.stderr, ran.result]).toEqual([
        1,
        [refusal('the fused model holds 21 tensors, the profile 22')],
        null,
      ]);
    },
    RUN_MS,
  );

  it(
    'refuses an adapter that trains a module the profile does not name, before it fuses',
    async () => {
      const ran = await fuse(await made([...ATTENTION, 'mlp.down_proj']), {
        loraTargets: { attention: ATTENTION, mlp: ['mlp.gate_proj', 'mlp.up_proj'] },
      });
      expect([ran.code, ran.stderr, ran.result]).toEqual([
        1,
        [`fuse: the adapter trains mlp.down_proj, which is not among the loraTargets of ${BASE}`],
        null,
      ]);
    },
    RUN_MS,
  );
});
