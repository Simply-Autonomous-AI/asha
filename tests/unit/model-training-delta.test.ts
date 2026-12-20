// The model training pack's `delta` block (docs/plans/archive/model-training-team.md, its build notes "The blocks" and "What is
// copied from the Pico V3 tools"): where and how much an adapter wrote, by layer, read from the `train` job's adapter
// alone, under the `train` environment's Python (numpy). Its arithmetic is the Pico V3 tools' `adapter_delta.py`,
// unchanged; each figure here is the one the dense product gives, worked by hand, and the dense check of that tool's
// own tests is run against the copy.

import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import { cleanUp, jobCopy, runBlock, type BlockRan } from '../helpers/model-training-block-run.js';
import { TRAIN_PYTHON_TIMEOUT_MS, trainPython } from '../helpers/train-python.js';

const exec = promisify(execFile);
const TRAIN_DIR = join(import.meta.dirname, '..', '..', 'modules', 'model_training', 'python', 'train');
/** The `train` job whose output is the adapter argument. */
const TRAIN_JOB = '1a2b3c4d5e6f7081';
const ADAPTER = 'adapter/adapters.safetensors';
const CONFIG = 'adapter/adapter_config.json';

type Matrix = readonly (readonly number[])[];
/** A tensor of a safetensors file: its dtype and its rows. */
interface Tensor {
  readonly dtype: 'F32' | 'BF16' | 'I8';
  readonly rows: Matrix;
}

/** Each dtype's bytes a value. */
const WIDTH: Readonly<Record<Tensor['dtype'], number>> = { F32: 4, BF16: 2, I8: 1 };

/** A safetensors file: an 8-byte little-endian header length, the JSON header, the tensors' bytes in order. */
function safetensors(tensors: Readonly<Record<string, Tensor>>): Uint8Array {
  const header: Record<string, unknown> = {};
  const blobs: Buffer[] = [];
  let offset = 0;
  for (const [name, { dtype, rows }] of Object.entries(tensors)) {
    const values = rows.flat();
    const width = WIDTH[dtype];
    const blob = Buffer.alloc(values.length * width);
    values.forEach((v, i) => {
      if (dtype === 'F32') blob.writeFloatLE(v, i * 4);
      else if (dtype === 'BF16') {
        const f = Buffer.alloc(4);
        f.writeFloatLE(v);
        blob.writeUInt16LE(f.readUInt16LE(2), i * 2);
      } else blob.writeInt8(v, i);
    });
    header[name] = { dtype, shape: [rows.length, rows[0]?.length ?? 0], data_offsets: [offset, offset + blob.length] };
    blobs.push(blob);
    offset += blob.length;
  }
  const head = Buffer.from(JSON.stringify(header));
  const size = Buffer.alloc(8);
  size.writeBigUInt64LE(BigInt(head.length));
  return Buffer.concat([size, head, ...blobs]);
}

/** Sorts text by its code points' collation. */
const byText = (x: string, y: string): number => x.localeCompare(y);

const key = (layer: number, proj: string, part: 'a' | 'b'): string =>
  `language_model.model.layers.${String(layer)}.self_attn.${proj}.lora_${part}`;

/**
 * Three modules, each lora_a [in 3, r 2] and lora_b [r 2, out 3], so dW = scale (A B)^T. With scale 2:
 * 0.q_proj: A B = diag(2, 3, 0), dW's singular values 6 and 4, |dW| = 2 sqrt 13;
 * 0.o_proj: A B holds one 4, so 8 and 0, |dW| = 8; 1.q_proj: A B holds one 1, so 2 and 0, |dW| = 2.
 */
function adapterTensors(dtype: 'F32' | 'BF16' = 'F32', zeroB = false): Record<string, Tensor> {
  const b = (rows: Matrix): Tensor => ({ dtype, rows: zeroB ? rows.map((r) => r.map(() => 0)) : rows });
  return {
    [key(0, 'q_proj', 'a')]: {
      dtype,
      rows: [
        [1, 0],
        [0, 1],
        [0, 0],
      ],
    },
    [key(0, 'q_proj', 'b')]: b([
      [2, 0, 0],
      [0, 3, 0],
    ]),
    [key(0, 'o_proj', 'a')]: {
      dtype,
      rows: [
        [1, 0],
        [0, 0],
        [0, 0],
      ],
    },
    [key(0, 'o_proj', 'b')]: b([
      [0, 0, 4],
      [0, 0, 0],
    ]),
    [key(1, 'q_proj', 'a')]: {
      dtype,
      rows: [
        [0, 0],
        [0, 0],
        [0, 1],
      ],
    },
    [key(1, 'q_proj', 'b')]: b([
      [0, 0, 0],
      [1, 0, 0],
    ]),
  };
}

const config = (scale: unknown): string => JSON.stringify({ lora_parameters: { rank: 2, scale, dropout: 0 } });

/** Runs `delta` on a train job's output holding `files`. */
const runDelta = (files: Readonly<Record<string, string | Uint8Array>>, given = true): Promise<BlockRan> =>
  runBlock('delta', {
    python,
    files: Object.fromEntries(Object.entries({ ...files, ...jobCopy(TRAIN_JOB) }).map(([p, v]) => [`adapter/${p}`, v])),
    args: (at) => (given ? { adapter: at('adapter') } : {}),
  });

/** Each number of `numbers` to 12 places, the keys exactly. */
function expectNumbers(got: unknown, want: Readonly<Record<string, number>>): void {
  const numbers = got as Record<string, number>;
  expect(Object.keys(numbers).sort(byText)).toEqual(Object.keys(want).sort(byText));
  for (const [name, value] of Object.entries(want)) expect(numbers[name], name).toBeCloseTo(value, 12);
}

const WORKED = {
  'delta.modules': 3,
  'delta.total': Math.sqrt(120),
  'delta.layer.0': Math.sqrt(116),
  'delta.layer.1': 2,
  'delta.o_proj': 8,
  'delta.q_proj': Math.sqrt(56),
};

/** The `train` environment's interpreter, built from the offline wheel cache before the first test. */
let python = '';
beforeAll(async () => {
  python = await trainPython();
}, TRAIN_PYTHON_TIMEOUT_MS);

afterEach(cleanUp);

describe('the delta block', () => {
  it("answers where and how much the adapter wrote, by layer and projection, at the adapter's own scale", async () => {
    const ran = await runDelta({ [ADAPTER]: safetensors(adapterTensors()), [CONFIG]: config(2) });
    expect(ran.stderr).toEqual([]);
    expect(ran.code).toBe(0);
    const { numbers, ...rest } = ran.result ?? {};
    expect(rest).toEqual({ block: 'delta', version: '1', given: { adapter: TRAIN_JOB } });
    expectNumbers(numbers, WORKED);
  });

  it("writes the tool's whole report to out/delta.json, each module's singular values and effective rank in it", async () => {
    const ran = await runDelta({ [ADAPTER]: safetensors(adapterTensors()), [CONFIG]: config(2) });
    const report = JSON.parse((await ran.read('delta.json')) ?? 'null') as {
      adapters: { adapter: { perModule: Record<string, { singular: number[]; effectiveRank: number; frob: number }> } };
    } & Record<string, unknown>;
    expect(Object.keys(report).sort(byText)).toEqual(['adapters', 'baseDir', 'pairs', 'scale', 'sources', 'tool']);
    expect(report['tool']).toBe('adapter_delta.py');
    expect(report['sources']).toEqual({ adapter: `in/adapter/${ADAPTER}` });
    expect(report['baseDir']).toBeNull();
    expect(report['scale']).toBe(2);
    expect(report['pairs']).toEqual({});
    const per = report.adapters.adapter.perModule;
    expect(Object.keys(per).sort(byText)).toEqual(['0.o_proj', '0.q_proj', '1.q_proj']);
    expect(per['0.q_proj']?.singular).toEqual([6, 4]);
    // (6^2 + 4^2)^2 / (6^4 + 4^4) = 2704 / 1552, to three places.
    expect(per['0.q_proj']?.effectiveRank).toBeCloseTo(1.742, 9);
    expect(per['0.o_proj']?.singular).toEqual([8, 0]);
    expect(per['0.o_proj']?.effectiveRank).toBe(1);
    expect(per['1.q_proj']?.frob).toBeCloseTo(2, 12);
  });

  it('reads BF16 factors as the floats they encode', async () => {
    const ran = await runDelta({ [ADAPTER]: safetensors(adapterTensors('BF16')), [CONFIG]: config(2) });
    expect(ran.code).toBe(0);
    expectNumbers(ran.result?.['numbers'], WORKED);
  });

  it('reads an untrained adapter, its lora_b all zero, as no change at all', async () => {
    const ran = await runDelta({ [ADAPTER]: safetensors(adapterTensors('F32', true)), [CONFIG]: config(2) });
    expect(ran.code).toBe(0);
    expectNumbers(ran.result?.['numbers'], {
      'delta.modules': 3,
      'delta.total': 0,
      'delta.layer.0': 0,
      'delta.layer.1': 0,
      'delta.o_proj': 0,
      'delta.q_proj': 0,
    });
  });

  it('scales every figure by the scale the adapter was trained at', async () => {
    const ran = await runDelta({ [ADAPTER]: safetensors(adapterTensors()), [CONFIG]: config(0.5) });
    expectNumbers(
      ran.result?.['numbers'],
      Object.fromEntries(Object.entries(WORKED).map(([k, v]) => [k, k === 'delta.modules' ? v : v / 4])),
    );
  });

  it("keeps the tool's arithmetic: each module's size and singular values are the dense product's", async () => {
    // The Pico V3 tool's own dense check (its test_size_and_singular_values_match_the_dense_product and
    // test_scale_multiplies_the_change), run against the copy with random factors of a real shape's ratio.
    const code = [
      'import sys, numpy as np',
      `sys.path.insert(0, ${JSON.stringify(TRAIN_DIR)})`,
      'from blocks import delta',
      'rng = np.random.default_rng(0)',
      'worst = 0.0',
      'for out in (24, 8):',
      '    a, b = rng.normal(size=(24, 3)), rng.normal(size=(3, out))',
      '    dense = 2.5 * (a @ b).T',
      '    s = delta.module_stats(a, b, 2.5, None)',
      '    want = np.linalg.svd(dense, compute_uv=False)[:3]',
      '    worst = max(worst, abs(s["frob"] / np.linalg.norm(dense) - 1), abs(delta.frob(a, b, 2.5) / np.linalg.norm(dense) - 1))',
      '    worst = max(worst, max(abs(x / y - 1) for x, y in zip(s["singular"], want)) / 1e4)',
      'print(worst < 1e-9)',
    ].join('\n');
    const { stdout } = await exec(python, ['-I', '-B', '-c', code], { timeout: 30_000 });
    expect(stdout.trim()).toBe('True');
  });
});

describe('what the delta block refuses', () => {
  const refusal = async (ran: BlockRan, line: string): Promise<void> => {
    expect(ran.stderr).toEqual([line]);
    expect(ran.code).toBe(1);
    expect(ran.result).toBeNull();
    expect(await ran.read('delta.json')).toBeNull();
  };
  const good = { [CONFIG]: config(2) };

  it('a job given no adapter', async () => {
    await refusal(
      await runDelta({ [ADAPTER]: safetensors(adapterTensors()), ...good }, false),
      'delta: no adapter argument',
    );
  });

  it('an adapter job that left no adapter file', async () => {
    await refusal(await runDelta(good), `delta: the adapter job left no ${ADAPTER}`);
  });

  for (const [what, file] of [
    ['no adapter_config.json', undefined],
    ['a config that is not JSON', '{'],
    ['a config with no lora_parameters', '{}'],
    ['a scale that is a string', config('2')],
    ['a scale of 0', config(0)],
    ['a negative scale', config(-1)],
    ['a scale that is true', config(true)],
  ] as const) {
    it(what, async () => {
      const files: Record<string, string | Uint8Array> = { [ADAPTER]: safetensors(adapterTensors()) };
      if (file !== undefined) files[CONFIG] = file;
      await refusal(
        await runDelta(files),
        `delta: the adapter job's ${CONFIG} holds no lora_parameters.scale that is a positive number`,
      );
    });
  }

  it('half a module: a lora_a with no lora_b', async () => {
    const half = key(1, 'q_proj', 'b');
    const tensors = Object.fromEntries(Object.entries(adapterTensors()).filter(([name]) => name !== half));
    const ran = await runDelta({ [ADAPTER]: safetensors(tensors), ...good });
    await refusal(ran, `delta: ${join(ran.dir, 'in', 'adapter', ADAPTER)}: (1, 'q_proj') has lora_a only`);
  });

  it('an adapter of no attention projection', async () => {
    const ran = await runDelta({
      [ADAPTER]: safetensors({ 'language_model.model.layers.0.mlp.up_proj.lora_a': { dtype: 'F32', rows: [[1]] } }),
      ...good,
    });
    await refusal(ran, `delta: ${join(ran.dir, 'in', 'adapter', ADAPTER)}: no self_attn lora_a/lora_b tensors found`);
  });

  it('a factor holding a value that is not finite, named by its module', async () => {
    const tensors = adapterTensors();
    tensors[key(0, 'o_proj', 'b')] = {
      dtype: 'F32',
      rows: [
        [0, 0, Number.NaN],
        [0, 0, 0],
      ],
    };
    await refusal(
      await runDelta({ [ADAPTER]: safetensors(tensors), ...good }),
      'delta: the adapter holds a value that is not finite, in 0.o_proj',
    );
  });

  it('a factor of a dtype it does not read', async () => {
    const tensors = adapterTensors();
    tensors[key(0, 'q_proj', 'a')] = {
      dtype: 'I8',
      rows: [
        [1, 0],
        [0, 1],
        [0, 0],
      ],
    };
    await refusal(
      await runDelta({ [ADAPTER]: safetensors(tensors), ...good }),
      'delta: the adapter holds a tensor of dtype I8, which it does not read',
    );
  });

  it('a file too short to be safetensors', async () => {
    await refusal(
      await runDelta({ [ADAPTER]: new Uint8Array([1, 2, 3]), ...good }),
      'delta: the adapter file could not be read: unpack requires a buffer of 8 bytes',
    );
  });
});
