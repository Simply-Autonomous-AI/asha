// The model training pack's `train` block on a synthetic model of the base's architecture (docs/plans/model-training-
// team.md R13, R16, R3b; Answered 92), on the studio alone (vitest.train.config.mts): two rows of the set's own form,
// trained by mlx-lm 0.29.1's own trainer, then fused by the `fuse` block. The synthetic base's chat template is replaced
// by one that spaces every token and closes an assistant turn with the end-of-sequence token, so each row's length is
// known by hand: the prompt `<s> [INST] w1 w2 [/INST]` is 5 tokens of its word-level tokenizer and the target
// ` w3 w4 </s>` 3 more, 8 a row.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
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
const SET_JOB = '6f708192a3b4c5d6';
const TRAIN_JOB = '1a2b3c4d5e6f7081';
/** Two loads of a model of a few hundred KB and 26 steps of a row of 8 tokens: under a minute; bounded at 10 times. */
const RUN_MS = 600_000;
const MAKE_MS = 120_000;
const FUSED = 21;
const ROW_TOKENS = 8;
const RANK = 4;
const ALPHA = 8;
/** 13 epochs of 2 rows at a batch of 1 is 26 steps, past mlx-lm's one save at step 25. */
const EPOCHS = 13;
const STOP_AFTER = 600;
const MAX_SEQ_TOKENS = 4096;
const SEED = 7;
const LEARNING_RATE = 0.001;
const ROW_COUNT = 2;
/** One step short of mlx-lm's first save. */
const SHORT = 24;
const HEADER_BYTES = 8;
/** The record's MLX buffer-cache limit (the notes' table; `measure` and `influence` set the same), 8 GiB. */
const CACHE_LIMIT_BYTES = 8 * 1024 ** 3;
const ATTENTION = ['self_attn.q_proj', 'self_attn.k_proj', 'self_attn.v_proj', 'self_attn.o_proj'];
const MLP = ['mlp.gate_proj', 'mlp.up_proj', 'mlp.down_proj'];
const SPACED =
  "{{ bos_token }}{% for m in messages %}{% if m['role'] == 'user' %} [INST] {{ m['content'] }} [/INST]" +
  "{% else %} {{ m['content'] }} {{ eos_token }}{% endif %}{% endfor %}";
/** SPACED with a generation prompt the assistant's render does not begin with. */
const PROMPTED = `${SPACED}{% if add_generation_prompt %} [A]{% endif %}`;
const PROFILE = JSON.stringify({ id: BASE, loraTargets: { attention: ATTENTION, mlp: MLP }, tensors: FUSED });

const row = (id: string): string =>
  JSON.stringify({
    id,
    systemPrompt: '',
    tools: [],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'w1 w2' }] }],
    target: { role: 'assistant', content: [{ type: 'text', text: 'w3 w4' }] },
  });
const ROWS = `${row('r1')}\n${row('r2')}\n`;
const RECIPE = {
  learningRate: LEARNING_RATE,
  rank: RANK,
  alpha: ALPHA,
  dropout: 0,
  epochs: EPOCHS,
  stopAfter: STOP_AFTER,
  maxSeqTokens: MAX_SEQ_TOKENS,
  gradAccum: 1,
};

let python = '';
const folders: string[] = [];
beforeAll(async () => {
  python = await trainPython();
}, TRAIN_PYTHON_TIMEOUT_MS);
afterEach(cleanUp);
afterAll(async () => {
  await Promise.all(folders.splice(0).map((f) => rm(f, { recursive: true, force: true })));
});

/** A synthetic base with `template`, and an `import-rows` job's output of ROWS, in a fresh folder. */
async function made(template = SPACED): Promise<{ base: string; set: string }> {
  const root = await mkdtemp(join(tmpdir(), 'asha-synthetic-'));
  folders.push(root);
  const base = join(root, BASE);
  await exec(python, ['-I', '-B', join(HELPERS, 'synthetic_mistral3.py'), base], { timeout: MAKE_MS });
  await writeFile(join(base, 'chat_template.jinja'), template);
  const set = join(root, 'set-job');
  await mkdir(set);
  await writeFile(join(set, 'job.json'), JSON.stringify({ job: SET_JOB }));
  await writeFile(join(set, 'rows.jsonl'), ROWS);
  return { base, set };
}

function train(m: { base: string; set: string }, fields: Readonly<Record<string, unknown>> = {}): Promise<BlockRan> {
  return runBlock('train', {
    files: { 'recipe.json': JSON.stringify({ recipe: { ...RECIPE, ...fields }, weights: 'attention', seed: SEED }) },
    args: (at) => ({ base: BASE, set: at('set'), recipe: at('recipe.json') }),
    links: { set: m.set },
    pack: { [`bases/${BASE}.json`]: PROFILE },
    modelDirs: { [BASE]: m.base },
    python,
    boundMs: RUN_MS,
  });
}

/** The tensor names of a safetensors file's header, in code-unit order. */
async function names(file: string): Promise<string[]> {
  const data = await readFile(file);
  const size = Number(data.readBigUInt64LE(0));
  const header = JSON.parse(data.subarray(HEADER_BYTES, HEADER_BYTES + size).toString('utf8')) as Record<
    string,
    unknown
  >;
  return Object.keys(header)
    .filter((k) => k !== '__metadata__')
    .sort(byCodeUnit);
}

const sha = async (file: string): Promise<string> =>
  createHash('sha256')
    .update(await readFile(file))
    .digest('hex');

describe('train (R13, R16): an adapter trained on the set by the recipe, then fused', () => {
  it(
    'trains the attention projections of every layer, saves one checkpoint at step 25, and the fuse takes it',
    async () => {
      const m = await made();
      const ran = await train(m);
      expect([ran.code, ran.stderr, ran.result]).toEqual([
        0,
        [],
        {
          block: 'train',
          version: '1',
          given: { set: SET_JOB },
          tokens: ROW_COUNT * ROW_TOKENS,
          checkpoints: 1,
          // 13 epochs of 2 rows, stopAfter 600 not reached (Status mtE).
          steps: EPOCHS * ROW_COUNT,
          stopAfterBound: false,
        },
      ]);
      // runBlock takes `peakGiB` out of the result (tests/helpers/model-training-block-run.ts), as parity's test reads it.
      // job.py counts MLX's cache bound and its peak in peakGiB (Status mtP): at least the bound, on any model.
      expect(typeof ran.peakGiB === 'number' && ran.peakGiB >= CACHE_LIMIT_BYTES / 1024 ** 3).toBe(true);
      // P3's run of 2026-12-01 (Status mtP3): with no limit, MLX's cache took free memory from 274 GiB to 12 GiB. The
      // block reads the limit back from MLX and writes it as its log's first line.
      expect((await readFile(join(ran.out, 'train.log'), 'utf8')).split('\n')[0]).toBe(
        `MLX cache limit ${String(CACHE_LIMIT_BYTES)} bytes`,
      );
      const adapter = join(ran.out, 'adapter');
      expect((await readdir(adapter)).sort(byCodeUnit)).toEqual([
        '0000025_adapters.safetensors',
        'adapter_config.json',
        'adapters.safetensors',
      ]);
      expect(JSON.parse(await readFile(join(adapter, 'adapter_config.json'), 'utf8'))).toEqual({
        fine_tune_type: 'lora',
        num_layers: -1,
        lora_parameters: { rank: RANK, scale: ALPHA / RANK, dropout: 0, keys: ATTENTION },
      });
      expect(await names(join(adapter, 'adapters.safetensors'))).toEqual(
        [0, 1]
          .flatMap((n) =>
            ATTENTION.flatMap((t) =>
              [`lora_a`, `lora_b`].map((h) => `language_model.model.layers.${String(n)}.${t}.${h}`),
            ),
          )
          .sort(byCodeUnit),
      );
      const job = join(m.set, '..', 'train-job');
      await mkdir(job);
      await exec('cp', ['-R', adapter, join(job, 'adapter')], { timeout: MAKE_MS });
      await writeFile(join(job, 'job.json'), JSON.stringify({ job: TRAIN_JOB }));
      const fused = await runBlock('fuse', {
        args: (at) => ({ base: BASE, adapter: at('adapter') }),
        links: { adapter: job },
        pack: { [`bases/${BASE}.json`]: PROFILE },
        modelDirs: { [BASE]: m.base },
        python,
        boundMs: RUN_MS,
      });
      expect([fused.code, fused.stderr, fused.result]).toMatchObject([0, [], { tensors: FUSED }]);
    },
    RUN_MS,
  );

  it(
    'trains the same adapter twice from one seed, and a stopAfter under the steps saves none',
    async () => {
      const m = await made();
      const first = await train(m);
      const second = await train(m);
      expect([first.code, second.code]).toEqual([0, 0]);
      expect(await sha(join(second.out, 'adapter', 'adapters.safetensors'))).toBe(
        await sha(join(first.out, 'adapter', 'adapters.safetensors')),
      );
      const short = await train(m, { stopAfter: SHORT });
      expect([short.code, short.stderr, short.result]).toMatchObject([
        0,
        [],
        { checkpoints: 0, steps: SHORT, stopAfterBound: true },
      ]);
    },
    RUN_MS,
  );

  it(
    'refuses a row over maxSeqTokens, and a template whose generation prompt the target does not extend',
    async () => {
      const over = await train(await made(), { maxSeqTokens: ROW_TOKENS - 1 });
      expect([over.code, over.stderr]).toEqual([
        1,
        [`train: row 1 is ${String(ROW_TOKENS)} tokens, over the recipe's maxSeqTokens of ${String(ROW_TOKENS - 1)}`],
      ]);
      const prompted = await train(await made(PROMPTED));
      expect([prompted.code, prompted.stderr]).toEqual([
        1,
        ["train: row 1's render is not its prompt's extension, so its target cannot be masked"],
      ]);
    },
    RUN_MS,
  );
});
