// The `card` block of the model training pack's `train` environment (docs/plans/archive/model-training-team.md R18; Answered
// 87): the release folder of a release candidate in the job's own out/release/, and its small files at the write path
// the director's collect copies. Run by the host's Python 3.14 as the daemon runs a job
// (tests/helpers/model-training-block-run.ts), the base's profile and catalogue entry files of the test's own pack and
// its folder a hosted entry. Every file is compared whole.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterEach, describe, expect, it } from 'vitest';

import { byCodeUnit } from '../../src/shared/order.js';
import { hostPython314 } from '../helpers/host-platform.js';
import { cleanUp, jobCopy, runBlock, type BlockRan } from '../helpers/model-training-block-run.js';

afterEach(cleanUp);

const BASE = 'base-x';
const REVISION = 'a'.repeat(40);
const FUSE = '1010101010101010';
const QUANT = '2020202020202020';
const LICENCE_TEXT = 'Apache License\nVersion 2.0, January 2004\n';
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
const SOURCE = `https://huggingface.co/org/base-x/blob/${REVISION}/LICENSE`;
const ENTRY = {
  kind: 'hosted',
  id: BASE,
  repo: 'org/base-x',
  revision: REVISION,
  files: [{ path: 'LICENSE', size: LICENCE_TEXT.length, sha256: sha256(LICENCE_TEXT) }],
  license: { id: 'apache-2.0', source: SOURCE, verified: '2026-11-01' },
};
const PACK = {
  [`bases/${BASE}.json`]: JSON.stringify({ id: BASE }),
  [`catalogue/${BASE}.json`]: JSON.stringify(ENTRY),
};
const SPEC = JSON.stringify({
  base: BASE,
  data: { licence: 'cc-by-4.0' },
  release: { name: 'pico-v3', licence: 'apache-2.0', branding: null },
});
const SELECT_ITEMS = 266;
const POSITIONS_ITEMS = 512;
const at = '2026-11-29T22:00:00.000Z';
const LEDGER = [
  { event: 'launch', at, spec: { sha256: sha256(SPEC) }, stallIterations: 3, ceiling: null, budget: null },
  {
    event: 'frozen',
    at,
    set: 'select',
    version: 0,
    kind: 'tool-gate',
    items: SELECT_ITEMS,
    sha256: 'b'.repeat(64),
    job: '3'.repeat(16),
    written: false,
  },
  {
    event: 'frozen',
    at,
    set: 'positions',
    version: 0,
    kind: 'loop-gate',
    items: POSITIONS_ITEMS,
    sha256: 'c'.repeat(64),
    job: '4'.repeat(16),
    written: false,
  },
  {
    event: 'reading',
    at,
    iteration: 0,
    numbers: {
      'tool-gate.score@select.0': 80.83,
      'tool-gate.looped-pct@select.0': 9.4,
      'loop-gate.stop.mean-gap@positions.0': 0.1234,
      'loop-gate.stop.share@positions.0': 50,
    },
  },
  { event: 'job', at, iteration: 1, block: 'fuse', job: '5'.repeat(16), state: 'succeeded' },
  { event: 'job', at, iteration: 2, block: 'fuse', job: FUSE, state: 'succeeded' },
  { event: 'job', at, iteration: 2, block: 'quantise', job: QUANT, state: 'succeeded' },
  {
    event: 'verdict',
    at,
    iteration: 2,
    numbers: { 'tool-gate.score@select.0': 86.47, 'tool-gate.looped-pct@select.0': 0.38, 'behaviour.pass-pct@x.1': 70 },
  },
  {
    event: 'reading',
    at,
    iteration: 2,
    numbers: { 'loop-gate.stop.mean-gap@positions.0': 0.2, 'loop-gate.stop.share@positions.0': 60 },
  },
];
const lines = (values: readonly unknown[]): string => values.map((v) => JSON.stringify(v)).join('\n') + '\n';
const PROSE = 'pico-v3 scores 86.47 on select.\n';
const NOTICE = 'This release uses data under CC-BY-4.0.\n';
const QUANT_RESULT = JSON.stringify({
  block: 'quantise',
  chatTemplateSha256: 'd'.repeat(64),
  quantisation: 'Q8_0',
  engine: { id: 'llama-cpp-1.0.0', commit: 'b1b770d' },
});

interface Given {
  readonly files?: Readonly<Record<string, string>>;
  readonly drop?: readonly string[];
  readonly args?: (at: (p: string) => string, out: (p: string) => string) => Record<string, unknown>;
  readonly models?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly pack?: Readonly<Record<string, string>>;
}

const under = (dir: string, files: Readonly<Record<string, string>>): Record<string, string> =>
  Object.fromEntries(Object.entries(files).map(([k, v]) => [`${dir}/${k}`, v]));

async function card(g: Given = {}): Promise<BlockRan> {
  const files: Record<string, string> = {
    'ledger.jsonl': lines(LEDGER),
    'prose.md': PROSE,
    NOTICE: NOTICE,
    'spec.json': SPEC,
    ...under(
      'fused',
      jobCopy(FUSE, { 'result.json': '{}', 'fused/model.safetensors': 'weights', 'fused/config.json': '{}' }),
    ),
    ...under('quantised', jobCopy(QUANT, { 'result.json': QUANT_RESULT, 'model-q8_0.gguf': 'gguf' })),
    ...g.files,
  };
  for (const path of g.drop ?? []) Reflect.deleteProperty(files, path);
  return runBlock('card', {
    files,
    pack: g.pack ?? PACK,
    models: g.models ?? { [BASE]: { LICENSE: LICENCE_TEXT } },
    args: (at, out) =>
      g.args?.(at, out) ?? {
        ledger: at('ledger.jsonl'),
        prose: at('prose.md'),
        notice: at('NOTICE'),
        fused: at('fused'),
        quantised: at('quantised'),
        base: BASE,
        spec: at('spec.json'),
        out: out('card'),
      },
  });
}

/** Every file under `dir`, relative, in code-unit order. */
async function tree(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name).slice(dir.length + 1))
    .sort(byCodeUnit);
}

const LICENSE = [
  '# Licences of pico-v3',
  '',
  `This release is a LoRA fine-tune of \`base-x\`, \`org/base-x\` at \`${REVISION}\`, under apache-2.0. Its licence file at that revision, ${SOURCE}, read 2026-11-01:`,
  '',
  '```text',
  'Apache License',
  'Version 2.0, January 2004',
  '```',
  '',
  "The job's own training data is under cc-by-4.0, as its specification declares.",
  '',
].join('\n');

const README = [
  'pico-v3 scores 86.47 on select.',
  '',
  '## Measured',
  '',
  '<!-- GENERATED by the card block from the ledger — do not edit by hand. -->',
  '',
  '**positions.0** (512 items)',
  '',
  '| measure | items | base | release | delta | 95 % band | verdict |',
  '|---|---:|---:|---:|---:|---:|---|',
  '| `loop-gate.stop.share` | 512 | 50.00 | 60.00 | **+10.00** | ±6.06 | gain |',
  '',
  '**positions.0**, in probability',
  '',
  '| measure | base | release | delta |',
  '|---|---:|---:|---:|',
  '| `loop-gate.stop.mean-gap` | 0.1234 | 0.2000 | +0.0766 |',
  '',
  '**select.0** (266 items)',
  '',
  '| measure | items | base | release | delta | 95 % band | verdict |',
  '|---|---:|---:|---:|---:|---:|---|',
  '| `tool-gate.looped-pct` | 266 | 9.40 | 0.38 | **−9.02** | ±3.58 | gain |',
  '| `tool-gate.score` | 266 | 80.83 | 86.47 | +5.64 | ±6.27 | noise |',
  '',
  '## Files',
  '',
  '| file | sha256 |',
  '|---|---|',
  `| \`model-q8_0.gguf\` | \`${sha256('gguf')}\` |`,
  `| \`safetensors/config.json\` | \`${sha256('{}')}\` |`,
  `| \`safetensors/model.safetensors\` | \`${sha256('weights')}\` |`,
  '',
  '## Base',
  '',
  `\`base-x\`, \`org/base-x\` at \`${REVISION}\`.`,
  '',
].join('\n');

describe('card: the release folder of a release candidate (R18, Answered 87)', () => {
  it('builds out/release with the weights, LICENSE, NOTICE and the card, and the small files at the write path', async () => {
    const ran = await card();
    expect(ran.stderr).toEqual([]);
    expect(ran.result).toEqual({ block: 'card', version: '1', given: { fused: FUSE, quantised: QUANT } });
    expect(await tree(join(ran.out, 'release'))).toEqual([
      'LICENSE',
      'NOTICE',
      'README.md',
      'model-q8_0.gguf',
      'safetensors/config.json',
      'safetensors/model.safetensors',
    ]);
    expect(await tree(join(ran.out, 'card'))).toEqual(['LICENSE', 'NOTICE', 'README.md']);
    expect(await ran.read('release/model-q8_0.gguf')).toBe('gguf');
    expect(await ran.read('release/safetensors/model.safetensors')).toBe('weights');
    expect(await ran.read('release/NOTICE')).toBe(NOTICE);
    expect(await ran.read('card/NOTICE')).toBe(NOTICE);
  });

  it('quotes the base’s licence file at its pinned revision, and the data’s licence by its id', async () => {
    const ran = await card();
    expect(await ran.read('release/LICENSE')).toBe(LICENSE);
    expect(await ran.read('card/LICENSE')).toBe(LICENSE);
  });

  it('draws the tables from the ledger: the base’s iteration 0 against the fuse job’s iteration, card_tables’ band and words', async () => {
    const ran = await card();
    expect(await ran.read('release/README.md')).toBe(README);
    expect(await ran.read('card/README.md')).toBe(README);
  });

  it('copies the branding given, a folder whole, a file, or the intake’s files a place lists with their sha256', async () => {
    const folder = await card({
      files: { 'branding/logo.png': 'png', 'branding/intro.md': 'intro' },
      args: (at, out) => ({ ...defaults(at, out), branding: at('branding') }),
    });
    expect(folder.stderr).toEqual([]);
    expect(await tree(join(folder.out, 'card'))).toEqual([
      'LICENSE',
      'NOTICE',
      'README.md',
      'branding/intro.md',
      'branding/logo.png',
    ]);
    const place = (sha: string) => JSON.stringify({ files: [{ path: 'input/logo.png', sha256: sha }] });
    const placed = await card({
      files: { 'input/logo.png': 'png', 'input/other.md': 'x', 'place.json': place(sha256('png')) },
      args: (at, out) => ({ ...defaults(at, out), branding: at('input'), place: at('place.json') }),
    });
    expect(placed.stderr).toEqual([]);
    expect(await tree(join(placed.out, 'release'))).toContain('branding/logo.png');
    expect(await tree(join(placed.out, 'card'))).toEqual(['LICENSE', 'NOTICE', 'README.md', 'branding/logo.png']);
    const changed = await card({
      files: { 'input/logo.png': 'png', 'place.json': place(sha256('other')) },
      args: (at, out) => ({ ...defaults(at, out), branding: at('input'), place: at('place.json') }),
    });
    expect([changed.code, changed.stderr]).toEqual([1, ['input changed: input/logo.png']]);
  });
});

const defaults = (at: (p: string) => string, out: (p: string) => string): Record<string, unknown> => ({
  ledger: at('ledger.jsonl'),
  prose: at('prose.md'),
  notice: at('NOTICE'),
  fused: at('fused'),
  quantised: at('quantised'),
  base: BASE,
  spec: at('spec.json'),
  out: out('card'),
});
const without = (name: string) => (at: (p: string) => string, out: (p: string) => string) =>
  Object.fromEntries(Object.entries(defaults(at, out)).filter(([k]) => k !== name));

describe('card: what it refuses', () => {
  it.each([
    [
      'an argument it does not take',
      {
        args: (at: (p: string) => string, out: (p: string) => string) => ({
          ...defaults(at, out),
          set: at('spec.json'),
        }),
      },
      'card: an argument it does not take: set',
    ],
    ['no out', { args: without('out') }, 'card: no out argument'],
    ['no base', { args: without('base') }, 'card: no base argument'],
    ['no spec', { args: without('spec') }, 'card: no spec argument'],
    [
      'a place with no branding',
      {
        files: { 'place.json': '{}' },
        args: (at: (p: string) => string, out: (p: string) => string) => ({
          ...defaults(at, out),
          place: at('place.json'),
        }),
      },
      'card: a place is given with a branding folder',
    ],
    [
      'a specification the run did not launch with',
      { files: { 'spec.json': SPEC.replace('pico-v3', 'pico-v4') } },
      "card: the specification is not the one the ledger's launch names",
    ],
    [
      'a fuse job the ledger does not record',
      { files: under('fused', jobCopy('6'.repeat(16), { 'fused/model.safetensors': 'w' })) },
      'card: the ledger records no fuse job 6666666666666666',
    ],
    [
      'a quantise job of another iteration',
      {
        files: {
          'ledger.jsonl': lines(
            LEDGER.map((e) => (e.event === 'job' && e.block === 'quantise' ? { ...e, iteration: 1 } : e)),
          ),
        },
      },
      "card: the quantise job 2020202020202020 is not of iteration 2, the fuse job's",
    ],
    [
      'a number of a set the ledger never froze',
      { files: { 'ledger.jsonl': lines(LEDGER.filter((e) => e.event !== 'frozen' || e.set !== 'select')) } },
      'card: the ledger records no frozen set select.0',
    ],
    [
      'a ledger line that is not JSON',
      { files: { 'ledger.jsonl': `${lines(LEDGER)}{\n` } },
      'card: line 10 of the ledger is not JSON',
    ],
    [
      'a fuse job with no fused/',
      { drop: ['fused/fused/model.safetensors', 'fused/fused/config.json'] },
      'card: the fuse job holds no fused/ folder',
    ],
    [
      'a fused/ with no safetensors',
      { drop: ['fused/fused/model.safetensors'] },
      "card: the fuse job's fused/ holds no .safetensors file",
    ],
    [
      'a quantise job of two GGUFs',
      { files: { 'quantised/model-q4.gguf': 'g' } },
      'card: the quantise job holds 2 .gguf files, not one',
    ],
    [
      'a base with no profile',
      { pack: { [`catalogue/${BASE}.json`]: JSON.stringify(ENTRY) } },
      'card: the profile of base-x could not be read as JSON',
    ],
    [
      'a base with no catalogue entry',
      { pack: { [`bases/${BASE}.json`]: '{}' } },
      'card: base-x is no catalogue entry of the pack or the tree',
    ],
    [
      'an entry that records no LICENSE',
      { pack: { ...PACK, [`catalogue/${BASE}.json`]: JSON.stringify({ ...ENTRY, files: [] }) } },
      'card: the catalogue entry base-x records no LICENSE file and licence',
    ],
    ['a base with no folder', { models: {} }, 'card: the base base-x has no folder among the models given'],
    [
      'a LICENSE that is not the one recorded',
      { models: { [BASE]: { LICENSE: 'MIT License\n' } } },
      'card: the LICENSE of base-x is not the one its catalogue entry records',
    ],
    [
      'a specification with no data licence',
      {
        files: {
          'spec.json': '{"release": {"name": "pico-v3"}}',
          'ledger.jsonl': lines([
            { ...LEDGER[0], spec: { sha256: sha256('{"release": {"name": "pico-v3"}}') } },
            ...LEDGER.slice(1),
          ]),
        },
      },
      'card: the specification declares no data.licence',
    ],
    [
      'a specification whose data licence is empty',
      {
        files: {
          'spec.json': '{"release": {"name": "pico-v3"}, "data": {"licence": ""}}',
          'ledger.jsonl': lines([
            { ...LEDGER[0], spec: { sha256: sha256('{"release": {"name": "pico-v3"}, "data": {"licence": ""}}') } },
            ...LEDGER.slice(1),
          ]),
        },
      },
      'card: the specification declares no data.licence',
    ],
  ] as const)('refuses %s, writing no release', async (_name, given, message) => {
    const ran = await card(given);
    expect([ran.code, ran.stderr]).toEqual([1, [message]]);
    expect(await ran.read('release/README.md')).toBeNull();
  });
});

/** A base whose repository ships no licence file (D294): its card's front matter, and the text the pack carries. */
describe('card: a base whose licence is its card’s front matter alone (D294)', () => {
  const CARD_TEXT = '---\nlibrary_name: vllm\nlicense: apache-2.0\n---\n# Base X\n';
  const CARD_SOURCE = `https://huggingface.co/org/base-x/blob/${REVISION}/README.md`;
  const CARRIED =
    '\n                                 Apache License\n                           Version 2.0, January 2004\n';
  const entry = (text: string, id = 'apache-2.0'): string =>
    JSON.stringify({
      ...ENTRY,
      files: [{ path: 'README.md', size: text.length, sha256: sha256(text) }],
      license: { id, source: CARD_SOURCE, verified: '2026-11-29' },
    });
  const given = (text: string, id = 'apache-2.0', carried: string | null = CARRIED): Given => ({
    pack: {
      ...PACK,
      [`catalogue/${BASE}.json`]: entry(text, id),
      ...(carried === null ? {} : { 'LICENSE-APACHE-2.0': carried }),
    },
    models: { [BASE]: { 'README.md': text } },
  });

  it('quotes the card’s license field with its sha256, and the licence’s text the pack carries with its URL and date', async () => {
    const ran = await card(given(CARD_TEXT));
    expect([ran.code, ran.stderr]).toEqual([0, []]);
    expect(await ran.read('release/LICENSE')).toBe(
      [
        '# Licences of pico-v3',
        '',
        `This release is a LoRA fine-tune of \`base-x\`, \`org/base-x\` at \`${REVISION}\`, under apache-2.0. Its repository holds no licence file at that revision; its card, README.md (sha256 ${sha256(CARD_TEXT)}), ${CARD_SOURCE}, declares \`license: apache-2.0\` in its front matter, read 2026-11-29. The licence's text, https://www.apache.org/licenses/LICENSE-2.0.txt, read 2026-11-29:`,
        '',
        '```text',
        '                                 Apache License',
        '                           Version 2.0, January 2004',
        '```',
        '',
        "The job's own training data is under cc-by-4.0, as its specification declares.",
        '',
      ].join('\n'),
    );
  });

  it.each([
    [
      'a card that is not the one recorded',
      { ...given(CARD_TEXT), models: { [BASE]: { 'README.md': `${CARD_TEXT} ` } } },
      'card: the README.md of base-x is not the one its catalogue entry records',
    ],
    [
      'a card that declares another licence',
      given('---\nlicense: mit\n---\n'),
      'card: the README.md of base-x declares no license: apache-2.0',
    ],
    [
      'a card with no front matter',
      given('# Base X\nlicense: apache-2.0\n'),
      'card: the README.md of base-x declares no license: apache-2.0',
    ],
    [
      'a licence whose text the pack does not carry',
      given('---\nlicense: mit\n---\n', 'mit'),
      'card: the catalogue entry base-x records no LICENSE file and licence',
    ],
    [
      'a pack with no LICENSE-APACHE-2.0',
      given(CARD_TEXT, 'apache-2.0', null),
      'card: the pack carries no LICENSE-APACHE-2.0',
    ],
  ] as const)('refuses %s, writing no release', async (_name, g, message) => {
    const ran = await card(g);
    expect([ran.code, ran.stderr]).toEqual([1, [message]]);
    expect(await ran.read('release/README.md')).toBeNull();
  });
});

describe('card: the verdict of a row (card_tables.py, unchanged)', () => {
  const TRAIN_DIR = join(import.meta.dirname, '..', '..', 'modules', 'model_training', 'python', 'train');
  /** `blocks.card.<fn>(*args)` under the host's Python, its answer as JSON. */
  const card_ = async (fn: string, args: readonly unknown[]): Promise<unknown> => {
    const code = [
      'import json, sys',
      `sys.path.insert(0, ${JSON.stringify(TRAIN_DIR)})`,
      'from blocks import card',
      `print(json.dumps(getattr(card, ${JSON.stringify(fn)})(*json.loads(sys.argv[1]))))`,
    ].join('\n');
    const { stdout } = await promisify(execFile)(hostPython314(), ['-I', '-B', '-c', code, JSON.stringify(args)], {
      timeout: 30_000,
    });
    return JSON.parse(stdout);
  };

  it('calls a delta exactly at its band noise, either way', async () => {
    expect(await card_('verdict_word', [2.5, 2.5])).toBe('noise');
    expect(await card_('verdict_word', [-2.5, 2.5])).toBe('noise');
    expect(await card_('verdict_word', [2.51, 2.5])).toBe('gain');
  });

  it('reads a pass-pct as more is better, and any other -pct as less is better', async () => {
    // 50 to 70 of 100 items: a band of ±13.30, so the 20-point rise is past it.
    expect(await card_('delta_row', ['behaviour.pass-pct', 100, 50, 70])).toMatchObject({ verdict: 'gain' });
    expect(await card_('delta_row', ['tool-gate.looped-pct', 100, 50, 70])).toMatchObject({ verdict: 'regression' });
  });
});
