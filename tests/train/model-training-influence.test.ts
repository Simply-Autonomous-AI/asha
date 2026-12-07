// The model training pack's `influence` block on a synthetic model of the base's architecture (docs/plans/model-
// training-team.md R7, R14; Status mt6x), on the studio alone (vitest.train.config.mts): an adapter trained by the
// `train` block on two rows, then each row's first-order influence on the loop gate's four numbers, read at one position
// of each group. The template is the train test's, which spaces every token, so a row is 8 tokens: a prompt of 5 and a
// target of 3 (tests/train/model-training-train.test.ts).

import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
const POSITIONS_JOB = '4d5e6f708192a3b4';
/** A training of 26 steps and two passes of influence on a model of a few hundred KB: under a minute; 10 times. */
const RUN_MS = 600_000;
const MAKE_MS = 120_000;
const ROW_TOKENS = 8;
const TARGET_TOKENS = 3;
const ROWS = 2;
const METRICS = ['callAfterV2Text', 'callAtCall', 'callAtStop', 'stopAtStop'];
const DIGITS = 4;
const ATTENTION = ['self_attn.q_proj', 'self_attn.k_proj', 'self_attn.v_proj', 'self_attn.o_proj'];
const SPACED =
  "{{ bos_token }}{% for m in messages %}{% if m['role'] == 'user' %} [INST] {{ m['content'] }} [/INST]" +
  "{% else %} {{ m['content'] }} {{ eos_token }}{% endif %}{% endfor %}";
const PROFILE = JSON.stringify({
  id: BASE,
  loraTargets: { attention: ATTENTION, mlp: ['mlp.gate_proj', 'mlp.up_proj', 'mlp.down_proj'] },
  toolCall: { start: '[TOOL_CALLS]', format: 'name[ARGS]json' },
  stop: ['</s>'],
});
const row = (id: string, words: string): string =>
  JSON.stringify({
    id,
    systemPrompt: '',
    tools: [],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'w1 w2' }] }],
    target: { role: 'assistant', content: [{ type: 'text', text: words }] },
  });
const REQUEST = { messages: [{ role: 'user', content: 'w1 w2' }] };
const position = (group: string, answer: string | null): string =>
  JSON.stringify({ id: `p-${group}`, group, requestSha256: 'a', recorded: {}, request: REQUEST, answer });
const RECIPE = {
  recipe: {
    learningRate: 0.001,
    rank: 4,
    alpha: 8,
    dropout: 0,
    epochs: 13,
    stopAfter: 600,
    maxSeqTokens: 4096,
    gradAccum: 1,
  },
  weights: 'attention',
  seed: 7,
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

interface Made {
  readonly base: string;
  readonly set: string;
  readonly adapter: string;
  readonly positions: string;
}

/** A synthetic base, an `import-rows` job of two rows, a `train` job's adapter of them and a loop-gate set. */
async function made(): Promise<Made> {
  const root = await mkdtemp(join(tmpdir(), 'asha-synthetic-'));
  folders.push(root);
  const base = join(root, BASE);
  await exec(python, ['-I', '-B', join(HELPERS, 'synthetic_mistral3.py'), base], { timeout: MAKE_MS });
  await writeFile(join(base, 'chat_template.jinja'), SPACED);
  const set = join(root, 'set-job');
  await mkdir(set);
  await writeFile(join(set, 'job.json'), JSON.stringify({ job: SET_JOB }));
  await writeFile(join(set, 'rows.jsonl'), `${row('r1', 'w3 w4')}\n${row('r2', 'w4 w3')}\n`);
  const trained = await runBlock('train', {
    files: { 'recipe.json': JSON.stringify(RECIPE) },
    args: (at) => ({ base: BASE, set: at('set'), recipe: at('recipe.json') }),
    links: { set },
    pack: { [`bases/${BASE}.json`]: PROFILE },
    modelDirs: { [BASE]: base },
    python,
    boundMs: RUN_MS,
  });
  expect([trained.code, trained.stderr]).toEqual([0, []]);
  const adapter = join(root, 'train-job');
  await mkdir(adapter);
  await exec('cp', ['-R', join(trained.out, 'adapter'), join(adapter, 'adapter')], { timeout: MAKE_MS });
  await writeFile(join(adapter, 'job.json'), JSON.stringify({ job: TRAIN_JOB }));
  const positions = join(root, 'positions-job');
  await mkdir(positions);
  const lines = [position('stop', 'w3'), position('call', null), position('v2text', 'w3')];
  await writeFile(join(positions, 'job.json'), JSON.stringify({ job: POSITIONS_JOB }));
  await writeFile(
    join(positions, 'result.json'),
    JSON.stringify({ set: { id: 'positions', version: 0, kind: 'loop-gate', items: lines.length } }),
  );
  await writeFile(join(positions, 'set.jsonl'), `${lines.join('\n')}\n`);
  return { base, set, adapter, positions };
}

function influence(m: Made): Promise<BlockRan> {
  return runBlock('influence', {
    args: (at) => ({ base: BASE, adapter: at('adapter'), set: at('set'), positions: at('positions') }),
    links: { adapter: m.adapter, set: m.set, positions: m.positions },
    pack: { [`bases/${BASE}.json`]: PROFILE },
    modelDirs: { [BASE]: m.base },
    python,
    boundMs: RUN_MS,
  });
}

interface Report {
  readonly metrics: Readonly<Record<string, { positions: number; meanValue: number; gradNorm: number }>>;
  readonly rows: readonly {
    readonly row: number;
    readonly shape: string;
    readonly tokens: number;
    readonly targetTokens: number;
    readonly gradNorm: number;
    readonly influence: Readonly<Record<string, number>>;
    readonly cosine: Readonly<Record<string, number>>;
  }[];
  readonly passedOver: unknown;
}

describe('influence (R7, R14): each row’s first-order influence on the loop gate’s numbers', () => {
  it(
    'answers the four numbers of each row, the same twice, each cosine its influence over the two norms',
    async () => {
      const m = await made();
      const first = await influence(m);
      expect([first.code, first.stderr, first.result]).toEqual([
        0,
        [],
        {
          block: 'influence',
          version: '1',
          given: { adapter: TRAIN_JOB, set: SET_JOB, positions: POSITIONS_JOB },
          numbers: expect.any(Object) as object,
        },
      ]);
      // runBlock takes `peakGiB` out of the result (tests/helpers/model-training-block-run.ts), as parity's test reads it.
      expect(typeof first.peakGiB === 'number' && first.peakGiB > 0).toBe(true);
      const numbers = (first.result as { numbers: Record<string, number> }).numbers;
      expect(Object.keys(numbers).sort(byCodeUnit)).toEqual(
        METRICS.flatMap((metric) => [1, 2].map((n) => `${metric}.row-${String(n)}`)).sort(byCodeUnit),
      );
      expect(Object.values(numbers).filter((v) => !Number.isFinite(v) || v === 0)).toEqual([]);
      const report = JSON.parse(await readFile(join(first.out, 'influence.json'), 'utf8')) as Report;
      expect(Object.keys(report.metrics).sort(byCodeUnit)).toEqual(METRICS);
      expect(Object.values(report.metrics).map((x) => x.positions)).toEqual([1, 1, 1, 1]);
      expect(report.passedOver).toEqual({ positions: 0, rows: 0 });
      expect(report.rows.map((r) => [r.row, r.shape, r.tokens, r.targetTokens])).toEqual(
        Array.from({ length: ROWS }, (_, i) => [i + 1, 'text', ROW_TOKENS, TARGET_TOKENS]),
      );
      for (const r of report.rows)
        for (const metric of METRICS) {
          expect(r.influence[metric], `${metric}.row-${String(r.row)}`).toBe(numbers[`${metric}.row-${String(r.row)}`]);
          expect((r.cosine[metric] ?? 0) * r.gradNorm * (report.metrics[metric]?.gradNorm ?? 0)).toBeCloseTo(
            r.influence[metric] ?? 0,
            DIGITS,
          );
        }
      const second = await influence(m);
      expect([second.code, (second.result as { numbers: unknown } | null)?.numbers]).toEqual([0, numbers]);
    },
    RUN_MS,
  );
});
