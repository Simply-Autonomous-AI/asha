// The model training pack's `fuse` block's refusals before it loads anything (docs/plans/archive/model-training-team.md R16;
// Answered 91): a base whose architecture it packages no fuse for, an adapter job that left no adapter, and an adapter
// whose tensors are not LoRA halves of the profile's targets, each refused naming what is wrong, under the host's
// Python — the adapter's safetensors header is read with no package. The fuse itself is the studio's test,
// tests/train/model-training-fuse.test.ts.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { byCodeUnit } from '../../src/shared/order.js';
import { hostPython314 } from '../helpers/host-platform.js';
import { cleanUp, jobCopy, runBlock } from '../helpers/model-training-block-run.js';

afterEach(cleanUp);
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const BASE = 'synthetic-mistral3';
const TRAIN_JOB = '1a2b3c4d5e6f7081';
const FUSED = 21;
const TARGETS = {
  attention: ['self_attn.q_proj', 'self_attn.k_proj', 'self_attn.v_proj', 'self_attn.o_proj'],
  mlp: ['mlp.gate_proj', 'mlp.up_proj', 'mlp.down_proj'],
};
const HEADER_BYTES = 8;

/** A safetensors file holding only a header naming `names`, each an empty F32 tensor. */
function header(names: readonly string[]): Uint8Array {
  const head = Buffer.from(
    JSON.stringify(Object.fromEntries(names.map((n) => [n, { dtype: 'F32', shape: [0], data_offsets: [0, 0] }]))),
  );
  const size = Buffer.alloc(HEADER_BYTES);
  size.writeBigUInt64LE(BigInt(head.length));
  return Buffer.concat([size, head]);
}

const lora = (module: string): string[] => [
  `language_model.model.layers.0.${module}.lora_a`,
  `language_model.model.layers.0.${module}.lora_b`,
];

async function refused(
  adapter: Readonly<Record<string, string | Uint8Array>>,
  modelType = 'mistral3',
): Promise<readonly [number, readonly string[]]> {
  const ran = await runBlock('fuse', {
    files: Object.fromEntries(
      [...Object.entries(jobCopy(TRAIN_JOB, {})), ...Object.entries(adapter)].map(([p, v]) => [`adapter/${p}`, v]),
    ),
    args: (at) => ({ base: BASE, adapter: at('adapter') }),
    pack: { [`bases/${BASE}.json`]: JSON.stringify({ id: BASE, tensors: FUSED, loraTargets: TARGETS }) },
    models: { [BASE]: { 'config.json': JSON.stringify({ model_type: modelType }) } },
  });
  return [ran.code, ran.stderr];
}

const CONFIG = { 'adapter/adapter_config.json': '{}' };

describe('fuse refuses before loading anything (R16; Answered 91)', () => {
  it('refuses a base of an architecture it packages no fuse for', async () => {
    expect(
      await refused({ ...CONFIG, 'adapter/adapters.safetensors': header(lora('self_attn.q_proj')) }, 'llama'),
    ).toEqual([1, ['fuse: no packaging of a fuse is built for a llama base']]);
  });

  it('packages a qwen3 base (R11), so its adapter is read next', async () => {
    expect(await refused(CONFIG, 'qwen3')).toEqual([1, ['fuse: the adapter job left no adapter/adapters.safetensors']]);
  });

  it('refuses an adapter job that left no adapter file or no adapter config', async () => {
    expect(await refused(CONFIG)).toEqual([1, ['fuse: the adapter job left no adapter/adapters.safetensors']]);
    expect(await refused({ 'adapter/adapters.safetensors': header(lora('self_attn.q_proj')) })).toEqual([
      1,
      ['fuse: the adapter job left no adapter/adapter_config.json'],
    ]);
  });

  it('refuses an adapter tensor that is no LoRA half, one half alone, a module not targeted, and none at all', async () => {
    const at = (names: readonly string[]) => refused({ ...CONFIG, 'adapter/adapters.safetensors': header(names) });
    expect(await at(['language_model.model.norm.weight'])).toEqual([
      1,
      ['fuse: the adapter holds language_model.model.norm.weight, which is no LoRA tensor of a layer'],
    ]);
    expect(await at(['language_model.model.layers.0.self_attn.q_proj.lora_a'])).toEqual([
      1,
      ['fuse: the adapter holds one half of language_model.model.layers.0.self_attn.q_proj alone'],
    ]);
    expect(await at(lora('self_attn.qkv_proj'))).toEqual([
      1,
      [`fuse: the adapter trains self_attn.qkv_proj, which is not among the loraTargets of ${BASE}`],
    ]);
    expect(await at([])).toEqual([1, ['fuse: the adapter holds no LoRA tensor']]);
  });
});

const TRAIN = resolve(import.meta.dirname, '..', '..', 'modules', 'model_training', 'python', 'train');
const PY_BOUND_MS = 30_000;

/** `code` run under the host's Python with the train environment's blocks importable; its JSON output, or a fault. */
function python(code: string, ...args: readonly string[]): unknown {
  const ran = spawnSync(
    hostPython314(),
    // No bytecode is written: the pack's folder is held to its exact files (tests/helpers/module-folders.ts).
    ['-I', '-B', '-c', [`import json, sys`, `sys.path.insert(0, ${JSON.stringify(TRAIN)})`, code].join('\n'), ...args],
    { encoding: 'utf8', timeout: PY_BOUND_MS },
  );
  if (ran.status !== 0) throw new Error(`python exited ${String(ran.status)}: ${ran.stderr}`);
  return JSON.parse(ran.stdout) as unknown;
}

async function folder(files: Readonly<Record<string, string | Uint8Array>>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'mt-fuse-qwen-'));
  dirs.push(dir);
  await Promise.all(
    Object.entries(files).map(async ([p, v]) => {
      await mkdir(join(dir, p, '..'), { recursive: true });
      await writeFile(join(dir, p), v);
    }),
  );
  return dir;
}

const sha = (b: string | Uint8Array): string => createHash('sha256').update(b).digest('hex');
const QWEN_NAMES = ['model.embed_tokens.weight', 'model.layers.0.self_attn.q_proj.weight', 'model.norm.weight'];
/** The Qwen3 base's chat template is its tokenizer_config.json's `chat_template` (it ships no chat_template.jinja). */
const TEMPLATE = "{%- for message in messages %}{{ '<|im_start|>' + message.role }}{%- endfor %}";
const BASE_FILES = {
  'config.json': '{"model_type": "qwen3", "tie_word_embeddings": true}\n',
  'tokenizer_config.json': JSON.stringify({ chat_template: TEMPLATE, eos_token: '<|endoftext|>' }),
  'tokenizer.json': '{"version": "1.0"}',
  'vocab.json': '{"a": 0}',
  'merges.txt': '#version: 0.2\n',
  'generation_config.json': '{"eos_token_id": 151643}',
  LICENSE: 'Apache License',
  'README.md': '# Qwen3-0.6B-Base',
  'model.safetensors': header(QWEN_NAMES),
};

describe("a Qwen3 base (R11; the Pico V3 tools' repair_fused.py: the base's own copies are the fused model's)", () => {
  it('reads the tensors of a single-file checkpoint, which has no index, from its header', async () => {
    const dir = await folder({ 'model.safetensors': header(QWEN_NAMES) });
    expect(
      python(
        'from blocks.fusecheck import weight_map\nfrom pathlib import Path\nprint(json.dumps(weight_map(Path(sys.argv[1]))))',
        dir,
      ),
    ).toStrictEqual(Object.fromEntries(QWEN_NAMES.map((n) => [n, 'model.safetensors'])));
  });

  it('refuses a folder with neither an index nor a single model.safetensors, naming both', async () => {
    const dir = await folder({ 'config.json': '{}' });
    const read = python(
      'from blocks.fusecheck import weight_map\nfrom pathlib import Path\ntry:\n    weight_map(Path(sys.argv[1]))\n    print(json.dumps(None))\nexcept FileNotFoundError as e:\n    print(json.dumps(str(e)))',
      dir,
    );
    expect(read).toBe(`${dir} holds neither model.safetensors.index.json nor model.safetensors`);
  });

  it('drops nothing of a qwen3 base and the vision tower and projector of a mistral3 one', () => {
    const code = [
      'from blocks.fusecheck import DROPPED_BY_TYPE, Drift, faults',
      'drift = Drift(missing_from_fused=["vision_tower.a.weight"])',
      'print(json.dumps({t: faults(drift, 2, 2, DROPPED_BY_TYPE[t]) for t in sorted(DROPPED_BY_TYPE)}))',
    ].join('\n');
    expect(python(code)).toStrictEqual({
      mistral3: [],
      qwen3: ['1 tensor(s) of the base missing from the fused model: vision_tower.a.weight'],
    });
  });

  const asBase = (src: string, out: string, base: string): unknown =>
    python(
      [
        'from pathlib import Path',
        'from blocks import Refused',
        'from blocks.asbase import as_base',
        'try:',
        '    print(json.dumps(as_base(Path(sys.argv[1]), Path(sys.argv[2]), Path(sys.argv[3]))))',
        'except Refused as e:',
        '    print(json.dumps(str(e)))',
      ].join('\n'),
      src,
      out,
      base,
    );

  it("packages the fuse as the base is published: its shards and index, and the base's config, tokenizer and template", async () => {
    const shard = header(['model.layers.0.self_attn.q_proj.weight']);
    const index = JSON.stringify({
      metadata: {},
      weight_map: { 'model.layers.0.self_attn.q_proj.weight': 'model.safetensors' },
    });
    const src = await folder({
      'model.safetensors': shard,
      'model.safetensors.index.json': index,
      'config.json': '{"model_type": "qwen3", "written_by": "mlx"}',
      'tokenizer_config.json': '{"rewritten": true}',
    });
    const base = await folder(BASE_FILES);
    const out = join(await folder({}), 'fused');
    expect(asBase(src, out, base)).toBe(1);
    expect((await readdir(out)).sort(byCodeUnit)).toStrictEqual([
      'chat_template.jinja',
      'config.json',
      'generation_config.json',
      'merges.txt',
      'model.safetensors',
      'model.safetensors.index.json',
      'tokenizer.json',
      'tokenizer_config.json',
      'vocab.json',
    ]);
    expect(sha(await readFile(join(out, 'model.safetensors')))).toBe(sha(shard));
    expect(await readFile(join(out, 'model.safetensors.index.json'), 'utf8')).toBe(index);
    for (const f of ['config.json', 'tokenizer_config.json', 'tokenizer.json', 'vocab.json', 'merges.txt'])
      expect(await readFile(join(out, f), 'utf8')).toBe(BASE_FILES[f as keyof typeof BASE_FILES]);
    expect(sha(await readFile(join(out, 'chat_template.jinja')))).toBe(sha(TEMPLATE));
  });

  it('refuses a base with no chat template, and an output folder that exists', async () => {
    const src = await folder({ 'model.safetensors': header(QWEN_NAMES) });
    const bare = await folder({ ...BASE_FILES, 'tokenizer_config.json': '{"eos_token": "<|endoftext|>"}' });
    expect(asBase(src, join(await folder({}), 'fused'), bare)).toBe(
      'fuse: the base has no chat_template.jinja and its tokenizer_config.json no chat_template',
    );
    const taken = await folder({});
    expect(asBase(src, taken, await folder(BASE_FILES))).toBe(`fuse: ${taken} exists; refusing to write over it`);
  });
});
