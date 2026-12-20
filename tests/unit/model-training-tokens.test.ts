// The base's tokenizer of the `train` environment's blocks, `modules/model_training/python/train/blocks/tokens.py`
// (docs/plans/archive/model-training-team.md R3b, R31; its build notes "A base's profile"), under the environment's own Python
// and its pinned `tokenizers` 0.22.2, the venv built offline from the test wheel cache (tests/helpers/train-python.ts).
// The host-3.14 tests of `import-rows` and `validate-evals` stand a fake of the package first on `sys.path`
// (FAKE_TOKENIZERS: a text's tokens its white-space separated words, two more with the special tokens); this file
// proves the fake counts as the real package does, on a word-level tokenizer.json made to the fake's rule.

import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { TRAIN_PYTHON_TIMEOUT_MS, trainPython } from '../helpers/train-python.js';

const exec = promisify(execFile);
const TRAIN_DIR = join(import.meta.dirname, '..', '..', 'modules', 'model_training', 'python', 'train');
const BASE = 'base';

/** A word-level tokenizer.json: white-space splitting, every word unknown but one token, `<s> … </s>` added. */
const TOKENIZER = {
  version: '1.0',
  truncation: null,
  padding: null,
  added_tokens: [
    { id: 1, content: '<s>', single_word: false, lstrip: false, rstrip: false, normalized: false, special: true },
    { id: 2, content: '</s>', single_word: false, lstrip: false, rstrip: false, normalized: false, special: true },
  ],
  normalizer: null,
  pre_tokenizer: { type: 'WhitespaceSplit' },
  post_processor: {
    type: 'TemplateProcessing',
    single: [
      { SpecialToken: { id: '<s>', type_id: 0 } },
      { Sequence: { id: 'A', type_id: 0 } },
      { SpecialToken: { id: '</s>', type_id: 0 } },
    ],
    pair: [{ Sequence: { id: 'A', type_id: 0 } }],
    special_tokens: {
      '<s>': { id: '<s>', ids: [1], tokens: ['<s>'] },
      '</s>': { id: '</s>', ids: [2], tokens: ['</s>'] },
    },
  },
  decoder: null,
  model: { type: 'WordLevel', vocab: { '[UNK]': 0, '<s>': 1, '</s>': 2 }, unk_token: '[UNK]' },
};

/** Texts with their words, as the fake counts them: `str.split()`. */
const TEXTS: readonly (readonly [string, number])[] = [
  ['', 0],
  ['one', 1],
  ['  two   words  ', 2],
  ['line one\nline two\ttabbed', 5],
  ['{"orderId": "8841"} [TOOL_CALLS]lookup_order', 3],
  ['café naïve 東京', 3],
];

let python = '';
let models = '';

beforeAll(async () => {
  python = await trainPython();
  models = await mkdtemp(join(tmpdir(), 'asha-tokens-'));
  await writeFile(join(models, 'tokenizer.json'), JSON.stringify(TOKENIZER));
}, TRAIN_PYTHON_TIMEOUT_MS);

afterAll(async () => {
  await rm(models, { recursive: true, force: true });
});

/** Runs `code` under the environment's Python with the blocks importable and `TOKENIZER_DIR` the folder. */
async function inTrain(code: string): Promise<string> {
  const program = [
    'import sys',
    `sys.path.insert(0, ${JSON.stringify(TRAIN_DIR)})`,
    `TOKENIZER_DIR = ${JSON.stringify(models)}`,
    code,
  ].join('\n');
  const { stdout } = await exec(python, ['-I', '-B', '-c', program], { timeout: 30_000 });
  return stdout.trim();
}

describe('the base tokenizer under the pinned tokenizers package', () => {
  it('is the package the lock pins', async () => {
    expect(await inTrain('import tokenizers; print(tokenizers.__version__)')).toBe('0.22.2');
  });

  it('counts a text as the fake does: its white-space separated words, no special token added', async () => {
    const out = await inTrain(
      [
        'import json',
        'from blocks.tokens import Tokenizer',
        `t = Tokenizer("import-rows", "${BASE}", {"${BASE}": TOKENIZER_DIR})`,
        `print(json.dumps([t.count(x) for x in ${JSON.stringify(TEXTS.map(([text]) => text))}]))`,
      ].join('\n'),
    );
    expect(JSON.parse(out)).toEqual(TEXTS.map(([, words]) => words));
  });

  it('adds the fake’s two special tokens when asked, so the fake’s other branch is the package’s too', async () => {
    const out = await inTrain(
      [
        'import json',
        'from tokenizers import Tokenizer',
        'import os',
        't = Tokenizer.from_file(os.path.join(TOKENIZER_DIR, "tokenizer.json"))',
        `print(json.dumps([len(t.encode(x).ids) for x in ${JSON.stringify(TEXTS.map(([text]) => text))}]))`,
      ].join('\n'),
    );
    expect(JSON.parse(out)).toEqual(TEXTS.map(([, words]) => words + 2));
  });
});
