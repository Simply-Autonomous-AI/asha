// The model training pack's `influence` block (docs/plans/archive/model-training-team.md R7, R14; Status mt6x): its refusals
// before it loads a model — a profile with no stop string, an argument not given, an adapter job with no adapter, a set
// job with no rows, a positions set that is not a loop-gate set, a base with no folder or no chat template — each
// refused naming `influence`, under the host's Python; and row_influence.py's draw of rows, kept: a row's target shape,
// and up to so many rows of each shape, seeded and in the set's order, by place from 1. The gradients themselves are the
// studio's test, tests/train/model-training-influence.test.ts.

import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterEach, describe, expect, it } from 'vitest';

import { cleanUp, jobCopy, runBlock } from '../helpers/model-training-block-run.js';
import { hostPython314 } from '../helpers/host-platform.js';

afterEach(cleanUp);

const exec = promisify(execFile);
const TRAIN_DIR = join(import.meta.dirname, '..', '..', 'modules', 'model_training', 'python', 'train');
const BASE = 'synthetic-mistral3';
const TRAIN_JOB = '1a2b3c4d5e6f7081';
const SET_JOB = '6f708192a3b4c5d6';
const POSITIONS_JOB = '4d5e6f708192a3b4';
const PROFILE = { id: BASE, toolCall: { start: '[TOOL_CALLS]', format: 'name[ARGS]json' }, stop: ['</s>'] };
const ROW = JSON.stringify({
  id: 'r1',
  systemPrompt: '',
  tools: [],
  messages: [{ role: 'user', content: [{ type: 'text', text: 'w1' }] }],
  target: { role: 'assistant', content: [{ type: 'text', text: 'w2' }] },
});
const POSITION = JSON.stringify({
  id: 'p',
  group: 'stop',
  requestSha256: 'a',
  recorded: {},
  request: { messages: [{ role: 'user', content: 'w1 w2' }] },
  answer: 'w3',
});

const under = (dir: string, files: Readonly<Record<string, string>>): Record<string, string> =>
  Object.fromEntries(Object.entries(files).map(([p, v]) => [`${dir}/${p}`, v]));

const ADAPTER = under(
  'adapter',
  jobCopy(TRAIN_JOB, { 'adapter/adapters.safetensors': 'weights', 'adapter/adapter_config.json': '{}' }),
);
const SET = under('set', jobCopy(SET_JOB, { 'rows.jsonl': `${ROW}\n` }));
const positions = (kind = 'loop-gate'): Record<string, string> =>
  under(
    'positions',
    jobCopy(POSITIONS_JOB, {
      'result.json': JSON.stringify({ set: { id: 'positions', version: 0, kind, items: 1 } }),
      'set.jsonl': `${POSITION}\n`,
    }),
  );
const FILES = { ...ADAPTER, ...SET, ...positions() };
const ARGS = (at: (p: string) => string): Record<string, unknown> => ({
  base: BASE,
  adapter: at('adapter'),
  set: at('set'),
  positions: at('positions'),
});

interface Given {
  readonly files?: Readonly<Record<string, string>>;
  readonly args?: (at: (p: string) => string) => Record<string, unknown>;
  readonly profile?: Readonly<Record<string, unknown>>;
  readonly models?: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

async function refused(g: Given = {}): Promise<readonly [number, readonly string[]]> {
  const ran = await runBlock('influence', {
    files: g.files ?? FILES,
    args: g.args ?? ARGS,
    pack: { [`bases/${BASE}.json`]: JSON.stringify(g.profile ?? PROFILE) },
    models: g.models ?? { [BASE]: { 'config.json': '{}' } },
  });
  return [ran.code, ran.stderr];
}

describe('influence refuses before it loads a model (R7, R14)', () => {
  it('refuses a profile with no stop string, and each job argument not given', async () => {
    expect(await refused({ profile: { ...PROFILE, stop: [] } })).toEqual([
      1,
      [`influence: the profile of ${BASE} names no stop string`],
    ]);
    for (const name of ['adapter', 'set', 'positions']) {
      const args = (at: (p: string) => string): Record<string, unknown> =>
        Object.fromEntries(Object.entries(ARGS(at)).filter(([k]) => k !== name));
      expect(await refused({ args }), name).toEqual([1, [`influence: no ${name} was given`]]);
    }
  });

  it('refuses an adapter job with no adapter, a set with no rows, and positions of another kind', async () => {
    const bare = under('adapter', jobCopy(TRAIN_JOB, { 'adapter/adapters.safetensors': 'weights' }));
    expect(await refused({ files: { ...bare, ...SET, ...positions() } })).toEqual([
      1,
      ['influence: the adapter job left no adapter/adapter_config.json'],
    ]);
    const empty = under('set', jobCopy(SET_JOB, {}));
    expect(await refused({ files: { ...ADAPTER, ...empty, ...positions() } })).toEqual([
      1,
      ['influence: the set job left no rows.jsonl'],
    ]);
    expect(await refused({ files: { ...ADAPTER, ...SET, ...positions('behaviour') } })).toEqual([
      1,
      ['influence: a behaviour set is not measured by this block; it measures a loop-gate set'],
    ]);
  });

  it('refuses a base with no folder, and one whose folder holds no chat template', async () => {
    expect(await refused({ models: {} })).toEqual([
      1,
      [`influence: the base ${BASE} has no folder among the models given`],
    ]);
    expect(await refused()).toEqual([1, [`influence: the base ${BASE}'s folder holds no chat_template.jinja`]]);
  });
});

describe("influence: row_influence.py's draw of rows, kept", () => {
  /** `blocks.influence.<fn>(*args)` under the host's Python, its answer as JSON. */
  const call = async (fn: string, args: readonly unknown[]): Promise<unknown> => {
    const code = [
      'import json, sys',
      `sys.path.insert(0, ${JSON.stringify(TRAIN_DIR)})`,
      'from blocks import influence',
      `print(json.dumps(getattr(influence, sys.argv[1])(*json.loads(sys.argv[2]))))`,
    ].join('\n');
    const { stdout } = await exec(hostPython314(), ['-I', '-B', '-c', code, fn, JSON.stringify(args)]);
    return JSON.parse(stdout);
  };
  const text = { type: 'text', text: 'w' };
  const blank = { type: 'text', text: ' ' };
  const use = { type: 'toolUse', toolUseId: 't', name: 'f', input: {} };
  const row = (content: unknown): unknown => ({ target: { role: 'assistant', content } });

  it('names a target call, text+call or text, a blank text block counting as none', async () => {
    expect(
      await Promise.all(
        [[use], [text, use], [blank, use], [text], 'w', [blank]].map((c) => call('target_shape', [row(c)])),
      ),
    ).toEqual(['call', 'text+call', 'call', 'text', 'text', 'text']);
  });

  it('draws up to so many rows of each shape by a seeded shuffle, each shape’s in the set’s order, by place from 1', async () => {
    const rows = [[use], [text], [use], [text, use], [use], [text], [use]].map(row);
    const drawn = (await call('stratified', [rows, 2, 46])) as [number, unknown][];
    const again = (await call('stratified', [rows, 2, 46])) as [number, unknown][];
    expect(again).toEqual(drawn);
    // The calls' places 1, 3, 5, 7 shuffled under the seed 46:call give 1 and 7 first; the text+call one is 4; the
    // texts 2 and 6 — each shape's places in the set's order, the shapes in row_influence.py's order.
    expect(drawn).toEqual([1, 7, 4, 2, 6].map((p) => [p, rows[p - 1]]));
  });
});
