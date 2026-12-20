// The model training pack's `measure` block's refusals before it loads a model (docs/plans/archive/model-training-team.md R10,
// R16): a profile with no stop string, a set that is not a loop-gate set, a position of no group, with no request or
// with no answer its group needs, both an adapter and a fused model, an adapter job with no adapter, and a base folder
// with no chat template — each refused naming the position and never an id, under the host's Python. The readings
// themselves are the studio's test, tests/train/model-training-measure.test.ts.

import { afterEach, describe, expect, it } from 'vitest';

import { cleanUp, jobCopy, runBlock } from '../helpers/model-training-block-run.js';

afterEach(cleanUp);

const BASE = 'synthetic-mistral3';
const SET_JOB = '4d5e6f708192a3b4';
const OTHER_JOB = '5e6f708192a3b4c5';
const REQUEST = { messages: [{ role: 'user', content: 'w1 w2' }] };
const PROFILE = { id: BASE, toolCall: { start: '[TOOL_CALLS]', format: 'name[ARGS]json' }, stop: ['</s>'] };

const line = (o: Readonly<Record<string, unknown>>): string => `${JSON.stringify(o)}\n`;
const position = (fields: Readonly<Record<string, unknown>>): string =>
  line({ id: 'p', group: 'stop', requestSha256: 'a', recorded: {}, request: REQUEST, answer: 'w3', ...fields });

/** A `validate-evals` job's output of `lines`, under `set/`, its result naming `kind`. */
function setJob(lines: readonly string[], kind = 'loop-gate'): Record<string, string> {
  const files = jobCopy(SET_JOB, {
    'result.json': JSON.stringify({ set: { id: 'positions', version: 0, kind, items: lines.length } }),
    'set.jsonl': lines.join(''),
  });
  return Object.fromEntries(Object.entries(files).map(([p, v]) => [`set/${p}`, v]));
}

async function refused(
  files: Readonly<Record<string, string>>,
  args: (at: (p: string) => string) => Record<string, unknown> = (at) => ({ base: BASE, set: at('set') }),
  profile: Readonly<Record<string, unknown>> = PROFILE,
): Promise<readonly [number, readonly string[]]> {
  const ran = await runBlock('measure', {
    files,
    args,
    pack: { [`bases/${BASE}.json`]: JSON.stringify(profile) },
    models: { [BASE]: { 'config.json': '{}' } },
  });
  return [ran.code, ran.stderr];
}

describe('measure refuses before it loads a model (R10, R16)', () => {
  it('refuses a profile with no stop string, and a set of a served kind', async () => {
    expect(await refused(setJob([position({})]), undefined, { ...PROFILE, stop: [] })).toEqual([
      1,
      [`measure: the profile of ${BASE} names no stop string`],
    ]);
    expect(await refused(setJob([position({})], 'behaviour'))).toEqual([
      1,
      ['measure: a behaviour set is not measured by this block; it measures a loop-gate set'],
    ]);
  });

  it('refuses a position of no group, with no request, with no answer its group needs, or an answer at a call', async () => {
    const at = (fields: Readonly<Record<string, unknown>>) => refused(setJob([position({}), position(fields)]));
    expect(await at({ group: 'text' })).toEqual([1, ['measure: position 2 is of no group of stop, call, v2text']]);
    expect(await at({ request: { messages: [] } })).toEqual([
      1,
      ['measure: position 2 holds no request with messages'],
    ]);
    expect(await at({ request: { ...REQUEST, tools: {} } })).toEqual([
      1,
      ['measure: the request of position 2 has tools that are not a list'],
    ]);
    expect(await at({ group: 'v2text', answer: '' })).toEqual([
      1,
      ['measure: position 2 of group v2text holds no answer to force'],
    ]);
    expect(await at({ group: 'call' })).toEqual([
      1,
      ["measure: position 2 of group call holds an answer; a call is read at the reply's start"],
    ]);
  });

  it('refuses a count off the result’s, both an adapter and a fused model, and an adapter job with no adapter', async () => {
    const files = setJob([position({})]);
    const two = { ...files, 'set/set.jsonl': position({}) + position({}) };
    expect(await refused(two)).toEqual([1, ['measure: the set holds 2 positions, its result says 1']]);
    const other = Object.fromEntries(Object.entries(jobCopy(OTHER_JOB, {})).map(([p, v]) => [`other/${p}`, v]));
    expect(
      await refused({ ...files, ...other }, (at) => ({
        base: BASE,
        set: at('set'),
        adapter: at('other'),
        fused: at('other'),
      })),
    ).toEqual([1, ['measure: at most one of adapter and fused may be given']]);
    expect(
      await refused({ ...files, ...other }, (at) => ({ base: BASE, set: at('set'), adapter: at('other') })),
    ).toEqual([1, ['measure: the adapter job left no adapter/adapters.safetensors']]);
    expect(await refused({ ...files, ...other }, (at) => ({ base: BASE, set: at('set'), fused: at('other') }))).toEqual(
      [1, ['measure: the fused job left no fused/ model']],
    );
  });

  it('refuses a base folder with no chat template', async () => {
    expect(await refused(setJob([position({})]))).toEqual([
      1,
      [`measure: the base ${BASE}'s folder holds no chat_template.jinja`],
    ]);
  });
});
