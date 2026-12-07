// The model training pack's `measure` block on a synthetic model of the base's architecture (docs/plans/model-training-
// team.md R10, R16; Answered 92), on the studio alone (vitest.train.config.mts): a loop-gate set of three positions, one
// of each group, read white-box on the base and on the model a reading names. The synthetic base's chat template is
// replaced by one that spaces every token, so each position's length is known by hand: `<s> [INST] w1 w2 [/INST]` is 5
// tokens of its word-level tokenizer, and an answer `w3 w4` 2 more.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { cleanUp, runBlock, type BlockRan } from '../helpers/model-training-block-run.js';
import { TRAIN_PYTHON_TIMEOUT_MS, trainPython } from '../helpers/train-python.js';

const exec = promisify(execFile);
const HELPERS = join(import.meta.dirname, '..', 'helpers');
const BASE = 'synthetic-mistral3';
const SET_JOB = '4d5e6f708192a3b4';
const TRAIN_JOB = '1a2b3c4d5e6f7081';
const PARITY_JOB = '2b3c4d5e6f708192';
/** Two loads of a model of a few hundred KB and six passes: under 30 s; bounded at 10 times. */
const RUN_MS = 300_000;
const MAKE_MS = 120_000;
const FUSED = 21;
const TOLERANCE = 0.02;
const POINTS = 100;
const SPACED = "{{ bos_token }}{% for m in messages %} [INST] {{ m['content'] }} [/INST]{% endfor %}";
const REQUEST = { messages: [{ role: 'user', content: 'w1 w2' }] };
const POSITIONS = [
  { id: 'stop-a', group: 'stop', requestSha256: 'a', recorded: {}, request: REQUEST, answer: 'w3 w4' },
  { id: 'call-a', group: 'call', requestSha256: 'b', recorded: {}, request: REQUEST },
  { id: 'v2text-a', group: 'v2text', requestSha256: 'c', recorded: {}, request: REQUEST, answer: 'w3 w4' },
];
const SET_TEXT = POSITIONS.map((p) => `${JSON.stringify(p)}\n`).join('');
const PROFILE = JSON.stringify({
  id: BASE,
  toolCall: { start: '[TOOL_CALLS]', format: 'name[ARGS]json' },
  stop: ['</s>'],
  loraTargets: {
    attention: ['self_attn.q_proj', 'self_attn.k_proj', 'self_attn.v_proj', 'self_attn.o_proj'],
    mlp: ['mlp.gate_proj', 'mlp.up_proj', 'mlp.down_proj'],
  },
  tensors: FUSED,
});
const SIGN: Readonly<Record<string, readonly ['pStop' | 'pCall', number]>> = {
  stop: ['pStop', 1],
  call: ['pCall', 1],
  v2text: ['pCall', -1],
};

interface Reading {
  readonly pStop: number;
  readonly pCall: number;
}
interface Line {
  readonly position: number;
  readonly group: string;
  readonly base: Reading;
  readonly model: Reading;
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

/** A synthetic base with the spaced template, and a frozen loop-gate set of POSITIONS, in a fresh folder. */
async function made(): Promise<{ root: string; base: string; set: string }> {
  const root = await mkdtemp(join(tmpdir(), 'asha-synthetic-'));
  folders.push(root);
  const base = join(root, BASE);
  await exec(python, ['-I', '-B', join(HELPERS, 'synthetic_mistral3.py'), base], { timeout: MAKE_MS });
  await writeFile(join(base, 'chat_template.jinja'), SPACED);
  const set = join(root, 'set-job');
  await mkdir(set);
  await writeFile(join(set, 'job.json'), JSON.stringify({ job: SET_JOB }));
  await writeFile(
    join(set, 'result.json'),
    JSON.stringify({ set: { id: 'positions', version: 0, kind: 'loop-gate', items: POSITIONS.length } }),
  );
  await writeFile(join(set, 'set.jsonl'), SET_TEXT);
  return { root, base, set };
}

function measure(m: { base: string; set: string }, from: Readonly<Record<string, string>> = {}): Promise<BlockRan> {
  return runBlock('measure', {
    args: (at) => ({ base: BASE, set: at('set'), ...Object.fromEntries(Object.keys(from).map((k) => [k, at(k)])) }),
    links: { set: m.set, ...from },
    pack: { [`bases/${BASE}.json`]: PROFILE },
    modelDirs: { [BASE]: m.base },
    python,
    boundMs: RUN_MS,
  });
}

async function readings(ran: BlockRan): Promise<Line[]> {
  const text = await readFile(join(ran.out, 'readings.jsonl'), 'utf8');
  return text
    .trimEnd()
    .split('\n')
    .map((l) => JSON.parse(l) as Line);
}

/** decision_set_report.py's arithmetic, done again here from the readings: each group's share and mean gap. */
function expected(lines: readonly Line[]): { numbers: Record<string, number>; passed: number[] } {
  const gapOf = (l: Line): number => {
    const [key, sign] = SIGN[l.group] ?? ['pStop', 0];
    return sign * (l.model[key] - l.base[key]);
  };
  const gaps = lines.map((l) => [l.group, gapOf(l)] as const);
  const groups = [...new Set(lines.map((l) => l.group))];
  const numbers = Object.fromEntries(
    groups.flatMap((group) => {
      const g = gaps.filter(([at]) => at === group).map(([, x]) => x);
      return [
        [`loop-gate.${group}.share`, (POINTS * g.filter((x) => x >= -TOLERANCE).length) / g.length],
        [`loop-gate.${group}.mean-gap`, g.reduce((a, b) => a + b, 0) / g.length],
      ];
    }),
  );
  return { numbers, passed: gaps.map(([, x]) => (x >= -TOLERANCE ? 1 : 0)) };
}

const SAME = Object.fromEntries(
  ['stop', 'call', 'v2text'].flatMap((g) => [
    [`loop-gate.${g}.share`, POINTS],
    [`loop-gate.${g}.mean-gap`, 0],
  ]),
);
/** The groups' codes, in the set's order: stop, call, v2text. */
const ASSERTION = [1, 2, 3] as const;
/** `<s> [INST] w1 w2 [/INST]` is 5 tokens; an answer `w3 w4` 2 more. */
const PROMPT_TOKENS = 5;
const ANSWER_TOKENS = 2;
const TOKENS = [PROMPT_TOKENS + ANSWER_TOKENS, PROMPT_TOKENS, PROMPT_TOKENS + ANSWER_TOKENS];
const ALL_PASSED = [1, 1, 1] as const;

describe('measure (R10, R16): the loop gate read white-box on the base and on the model a reading names', () => {
  it(
    'reads the base alone at iteration 0: every group a share of 100 and a gap of 0, each position its length',
    async () => {
      const m = await made();
      const ran = await measure(m);
      expect([ran.code, ran.stderr]).toEqual([0, []]);
      const sha = createHash('sha256').update(SET_TEXT).digest('hex');
      expect(ran.result).toMatchObject({
        block: 'measure',
        version: '1',
        given: { set: SET_JOB },
        set: { id: 'positions', version: 0, sha256: sha, items: POSITIONS.length },
        numbers: SAME,
        positions: { passed: ALL_PASSED, assertion: ASSERTION, tokens: TOKENS },
      });
      const lines = await readings(ran);
      expect(lines.map((l) => [l.position, l.group, l.model])).toEqual(lines.map((l) => [l.position, l.group, l.base]));
      expect(lines.map((l) => l.group)).toEqual(['stop', 'call', 'v2text']);
    },
    RUN_MS,
  );

  it(
    'reads an adapter against the base: the base’s readings unchanged, the numbers decision_set_report’s',
    async () => {
      const m = await made();
      const alone = await readings(await measure(m));
      const job = join(m.root, 'train-job');
      await mkdir(job);
      await writeFile(join(job, 'job.json'), JSON.stringify({ job: TRAIN_JOB }));
      await exec(
        python,
        [
          '-I',
          '-B',
          join(HELPERS, 'synthetic_adapter.py'),
          m.base,
          join(job, 'adapter'),
          'self_attn.o_proj,mlp.down_proj',
        ],
        { timeout: MAKE_MS },
      );
      const ran = await measure(m, { adapter: job });
      expect([ran.code, ran.stderr]).toEqual([0, []]);
      const lines = await readings(ran);
      expect(lines.map((l) => l.base)).toEqual(alone.map((l) => l.base));
      expect(lines.filter((l) => l.model.pStop !== l.base.pStop)).toHaveLength(lines.length);
      const { numbers, passed } = expected(lines);
      expect(ran.result).toMatchObject({
        given: { set: SET_JOB, adapter: TRAIN_JOB },
        numbers,
        positions: { passed, assertion: ASSERTION, tokens: TOKENS },
      });
    },
    RUN_MS,
  );

  it(
    'reads parity’s empty fuse as the base itself: every reading equal, a share of 100 and a gap of 0',
    async () => {
      const m = await made();
      const parity = await runBlock('parity', {
        args: () => ({ base: BASE }),
        pack: { [`bases/${BASE}.json`]: PROFILE },
        modelDirs: { [BASE]: m.base },
        python,
        boundMs: RUN_MS,
      });
      expect([parity.code, parity.stderr]).toEqual([0, []]);
      const job = join(m.root, 'parity-job');
      await mkdir(job);
      await exec('cp', ['-R', join(parity.out, 'fused'), join(job, 'fused')], { timeout: MAKE_MS });
      await writeFile(join(job, 'job.json'), JSON.stringify({ job: PARITY_JOB }));
      const ran = await measure(m, { fused: job });
      expect([ran.code, ran.stderr]).toEqual([0, []]);
      expect(ran.result).toMatchObject({ given: { set: SET_JOB, fused: PARITY_JOB }, numbers: SAME });
      const lines = await readings(ran);
      expect(lines.map((l) => l.model)).toEqual(lines.map((l) => l.base));
    },
    RUN_MS,
  );
});
