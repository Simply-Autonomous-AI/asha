// The model training pack's `quantise` block on the studio (docs/plans/archive/model-training-team.md R16, R26; Answered 92):
// `parity`'s empty fuse of a synthetic base, then the pack engine's converter and quantiser
// (modules/model_training/engines/llama-cpp-1.0.0-train.json, built by evals/probes/model-training-2026-11-29/engine.mts)
// to a Q8_0 GGUF whose chat template is read back. The synthetic base carries the pinned base's tokenizer, since
// llama.cpp's converter recognises a tokenizer by its digest: the lead's call of 2026-11-29 (Status mt6u). So it needs
// two folders of the studio, each named by the environment and never guessed:
//
//   ASHA_TRAIN_BASE_DIR     the pinned base's folder in asha's model cache (its tokenizer is read)
//   ASHA_TRAIN_ENGINE_DIR   the pack engine's folder (`<engines>/llama-cpp-1.0.0-train-<commit>`)

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { byCodeUnit } from '../../src/shared/order.js';
import { cleanUp, runBlock } from '../helpers/model-training-block-run.js';
import { TRAIN_PYTHON_TIMEOUT_MS, trainPython } from '../helpers/train-python.js';

const exec = promisify(execFile);
const HELPERS = join(import.meta.dirname, '..', 'helpers');
const BASE = 'synthetic-mistral3';
const PARITY_JOB = '2b3c4d5e6f708192';
/** A parity and a conversion of a model of about 35 MB: under a minute; bounded at 10 times. */
const RUN_MS = 600_000;
const MAKE_MS = 120_000;
const FUSED = 21;
const ENGINE_COMMIT = 'b1b770d90d94cad9e9ea5b993bdbc383a522fb28';

function folderOf(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') throw new Error(`${name} must name the folder this test reads`);
  return value;
}

let python = '';
const folders: string[] = [];
beforeAll(async () => {
  python = await trainPython();
}, TRAIN_PYTHON_TIMEOUT_MS);
afterEach(cleanUp);
afterAll(async () => {
  await Promise.all(folders.splice(0).map((f) => rm(f, { recursive: true, force: true })));
});

const PROFILE = JSON.stringify({
  id: BASE,
  loraTargets: {
    attention: ['self_attn.q_proj', 'self_attn.k_proj', 'self_attn.v_proj', 'self_attn.o_proj'],
    mlp: ['mlp.gate_proj', 'mlp.up_proj', 'mlp.down_proj'],
  },
  tensors: FUSED,
});

describe('quantise (R16, R26): a fused model to the GGUF a run serves, by the engine’s own two tools', () => {
  it(
    'converts parity’s empty fuse to one Q8_0 GGUF, the F16 removed, and answers its template, type and engine',
    async () => {
      const base = folderOf('ASHA_TRAIN_BASE_DIR');
      const engine = folderOf('ASHA_TRAIN_ENGINE_DIR');
      const root = await mkdtemp(join(tmpdir(), 'asha-synthetic-'));
      folders.push(root);
      const model = join(root, BASE);
      await exec(python, ['-I', '-B', join(HELPERS, 'synthetic_mistral3.py'), model, '--tokenizer-from', base], {
        timeout: MAKE_MS,
      });
      const parity = await runBlock('parity', {
        args: () => ({ base: BASE }),
        pack: { [`bases/${BASE}.json`]: PROFILE },
        modelDirs: { [BASE]: model },
        python,
        boundMs: RUN_MS,
      });
      expect([parity.code, parity.stderr]).toEqual([0, []]);
      const copy = join(root, 'parity-job');
      await mkdir(copy);
      await exec('cp', ['-R', join(parity.out, 'fused'), join(copy, 'fused')], { timeout: MAKE_MS });
      await writeFile(join(copy, 'job.json'), JSON.stringify({ job: PARITY_JOB }));
      const ran = await runBlock('quantise', {
        args: (at) => ({
          parity: at('parity'),
          convert: join(engine, 'convert', 'convert_hf_to_gguf.py'),
          quantize: join(engine, 'bin', 'llama-quantize'),
        }),
        links: { parity: copy },
        python,
        boundMs: RUN_MS,
      });
      const template = createHash('sha256')
        .update(await readFile(join(base, 'chat_template.jinja')))
        .digest('hex');
      expect([ran.code, ran.stderr, ran.result]).toEqual([
        0,
        [],
        {
          block: 'quantise',
          version: '1',
          given: { parity: PARITY_JOB },
          chatTemplateSha256: template,
          quantisation: 'Q8_0',
          engine: { id: 'llama-cpp-1.0.0-train', commit: ENGINE_COMMIT },
        },
      ]);
      expect((await readdir(ran.out)).sort(byCodeUnit)).toEqual(['job.json', 'model-q8_0.gguf', 'result.json']);
    },
    RUN_MS,
  );
});
