// The blocks that make an evaluation set ready to freeze, `adapt-dataset` and `export-evals`, of the model training pack's
// `train` environment (docs/plans/archive/model-training-team.md R20, R29, R31, A34's adapt-dataset case; its build notes "The
// blocks"; Answered 30, 50, 54), without a daemon: job.py run by the host's Python 3.14 as a job is run (the helper
// tests/helpers/model-training-block-run.ts). Every answer is compared whole.

import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { cleanUp, jobCopy, lines, runBlock, type BlockRan } from '../helpers/model-training-block-run.js';

afterEach(cleanUp);

const TWO = 2;
const THREE = 3;
const BASE_UNITS = 10;
const HEIGHT_UNITS = 5;
const SERVED_MOST = 2000;
const GIVEN = 2500;
const BYTES_AT = 268_435_456;
const BYTES_OVER = 268_435_457;
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
const range = (n: number, from = 1): number[] => Array.from({ length: n }, (_, i) => i + from);

type Item = Record<string, unknown>;
const FACTORIAL = {
  name: 'math.factorial',
  description: 'Compute a factorial.',
  parameters: {
    type: 'dict',
    properties: { number: { type: 'integer', description: 'The number.' } },
    required: ['number'],
  },
};
const AREA = {
  name: 'calculate_triangle_area',
  description: 'Find the area of a triangle.',
  parameters: {
    type: 'dict',
    properties: { base: { type: 'integer' }, height: { type: 'integer' }, unit: { type: 'string' } },
  },
};
const question = (id: string, user: string, functions: readonly unknown[] = [FACTORIAL]): Item => ({
  id,
  question: [[{ role: 'user', content: user }]],
  function: functions,
});
const truth = (id: string, calls: readonly unknown[] = [{ 'math.factorial': { number: [THREE] } }]): Item => ({
  id,
  ground_truth: calls,
});
/** A benchmark file and the answer file beside it. */
const bench = (name: string, questions: readonly Item[], answers: readonly Item[]): Record<string, string> => ({
  [`dataset/${name}`]: lines(questions),
  [`dataset/${dirOf(name)}possible_answer/${baseOf(name)}`]: lines(answers),
});
const dirOf = (name: string): string => (name.includes('/') ? `${name.slice(0, name.lastIndexOf('/'))}/` : '');
const baseOf = (name: string): string => name.slice(name.lastIndexOf('/') + 1);
const STAGED = {
  'dataset/entry.json': JSON.stringify({ repo: 'acme/calls', revision: 'r', files: [] }),
  'dataset/LICENSE': 'Apache License',
  'dataset/README.md': '# Calls',
};

const adapt = (
  files: Readonly<Record<string, string>>,
  args: Item = {},
  links: Record<string, string> = {},
): Promise<BlockRan> =>
  runBlock('adapt-dataset', {
    files,
    links,
    args: (at) => ({ dataset: at('dataset'), measure: 'function-calling', ...args }),
  });
const itemsOf = async (ran: BlockRan): Promise<Item[]> =>
  ((await ran.read('items.jsonl')) ?? '')
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as Item);
const failed = (ran: BlockRan): readonly [number, readonly string[]] => [ran.code, ran.stderr];

describe('adapt-dataset: a staged dataset in the function-calling benchmark’s format (R20)', () => {
  const simple = [
    question('simple_python_0', 'Find the area of a triangle with a base of 10 units and height of 5 units.', [AREA]),
    question('simple_python_1', 'Calculate the factorial of 3.'),
  ];
  const answers = [
    truth('simple_python_0', [
      { calculate_triangle_area: { base: [BASE_UNITS], height: [HEIGHT_UNITS], unit: ['units', ''] } },
    ]),
    truth('simple_python_1'),
  ];

  it('makes an item of each question with its answer: one user message, the tools, the calls with each parameter’s accepted values', async () => {
    const ran = await adapt({ ...STAGED, ...bench('BFCL_v4_simple_python.json', simple, answers) });
    expect(ran.stderr).toEqual([]);
    expect(ran.result).toEqual({ block: 'adapt-dataset', version: '1', given: {}, items: TWO, leftOut: 0 });
    const area = {
      id: 'simple_python_0',
      tools: [AREA],
      messages: [
        { role: 'user', content: 'Find the area of a triangle with a base of 10 units and height of 5 units.' },
      ],
      expect: {
        type: 'calls',
        calls: [
          {
            tool: 'calculate_triangle_area',
            arguments: { base: [BASE_UNITS], height: [HEIGHT_UNITS], unit: ['units', ''] },
          },
        ],
      },
    };
    // A function named math.factorial is requested as math_factorial, and expected so (bfcl_local.py's underscore_to_dot).
    const factorial = {
      id: 'simple_python_1',
      tools: [{ ...FACTORIAL, name: 'math_factorial' }],
      messages: [{ role: 'user', content: 'Calculate the factorial of 3.' }],
      expect: { type: 'calls', calls: [{ tool: 'math_factorial', arguments: { number: [THREE] } }] },
    };
    const byHash = [area, factorial].sort((a, b) => sha256(a.id).localeCompare(sha256(b.id)));
    expect(await itemsOf(ran)).toEqual(byHash);
  });

  it('expects every call of a parallel answer, and reads each question file with the answer file beside it, in any folder', async () => {
    const parallel = [question('p0', 'Factorials of 3 and 4 and the area.', [FACTORIAL, AREA])];
    const calls = [{ 'math.factorial': { number: [THREE] } }, { calculate_triangle_area: { base: [1] } }];
    const ran = await adapt({
      ...STAGED,
      ...bench('sub/BFCL_a.json', parallel, [truth('p0', calls)]),
      ...bench('BFCL_b.jsonl', [question('b0', 'Factorial of 3.')], [truth('b0')]),
    });
    expect(ran.stderr).toEqual([]);
    expect(ran.result).toMatchObject({ items: TWO, leftOut: 0 });
    const made = (await itemsOf(ran)).find((i) => i['id'] === 'p0');
    expect((made?.['expect'] as Item)['calls']).toEqual([
      { tool: 'math_factorial', arguments: { number: [THREE] } },
      { tool: 'calculate_triangle_area', arguments: { base: [1] } },
    ]);
  });

  it('keeps the 2,000 items whose ids’ sha256 sort first of 2,500, in that order, and records 500 left out', async () => {
    const ids = range(GIVEN).map((n) => `fc-${String(n)}`);
    const ran = await adapt({
      ...STAGED,
      ...bench(
        'BFCL_v4_big.json',
        ids.map((id) => question(id, `Factorial of ${id}.`)),
        ids.map((id) => truth(id)),
      ),
    });
    expect(ran.stderr).toEqual([]);
    expect(ran.result).toEqual({
      block: 'adapt-dataset',
      version: '1',
      given: {},
      items: SERVED_MOST,
      leftOut: GIVEN - SERVED_MOST,
    });
    const first = [...ids].sort((a, b) => sha256(a).localeCompare(sha256(b))).slice(0, SERVED_MOST);
    expect((await itemsOf(ran)).map((i) => i['id'])).toEqual(first);
  });

  it('leaves none out at 2,000 and one at 2,001', async () => {
    const make = (n: number): Record<string, string> => {
      const ids = range(n).map((i) => `fc-${String(i)}`);
      return bench(
        'BFCL_v4_big.json',
        ids.map((id) => question(id, `Factorial of ${id}.`)),
        ids.map((id) => truth(id)),
      );
    };
    const at = await adapt({ ...STAGED, ...make(SERVED_MOST) });
    expect(at.result).toMatchObject({ items: SERVED_MOST, leftOut: 0 });
    const over = await adapt({ ...STAGED, ...make(SERVED_MOST + 1) });
    expect(over.result).toMatchObject({ items: SERVED_MOST, leftOut: 1 });
  });

  it('counts the items of every question file toward the 2,000, a licence file and a readme of any name case being none', async () => {
    const files = {
      ...bench('BFCL_a.json', [question('a0', 'Factorial of 3.')], [truth('a0')]),
      'dataset/COPYING': 'GPL',
      'dataset/licence': 'MIT',
      'dataset/notes.txt': 'notes',
    };
    const ran = await adapt(files);
    expect(ran.result).toMatchObject({ items: 1 });
  });

  const base = bench('BFCL_a.json', [question('a0', 'Factorial of 3.')], [truth('a0')]);
  const refusals: readonly (readonly [string, Record<string, string>, string])[] = [
    [
      'a dataset of no question file',
      { ...STAGED },
      'the dataset holds no question file of the function-calling benchmark',
    ],
    [
      'a file of a format it does not read',
      { ...base, 'dataset/data.parquet': 'PAR1' },
      "data.parquet is a file the function-calling adapter does not read: it reads the benchmark's JSON lines",
    ],
    [
      'a csv file',
      { ...base, 'dataset/data.csv': 'a,b' },
      "data.csv is a file the function-calling adapter does not read: it reads the benchmark's JSON lines",
    ],
    [
      'a question file with no answer file',
      { 'dataset/BFCL_a.json': lines([question('a0', 'q')]) },
      'BFCL_a.json has no answer file possible_answer/BFCL_a.json',
    ],
    [
      'a question file in a folder with no answer file beside it',
      { 'dataset/sub/BFCL_a.json': lines([question('a0', 'q')]) },
      'sub/BFCL_a.json has no answer file sub/possible_answer/BFCL_a.json',
    ],
    [
      'an answer file of no question file',
      { ...base, 'dataset/possible_answer/BFCL_b.json': lines([truth('b0')]) },
      'possible_answer/BFCL_b.json is the answer of no question file',
    ],
    [
      'a question file in a folder whose name only ends in possible_answer',
      { 'dataset/not_possible_answer/BFCL_a.json': lines([question('a0', 'q')]) },
      'not_possible_answer/BFCL_a.json has no answer file not_possible_answer/possible_answer/BFCL_a.json',
    ],
    [
      'a question file that is not JSON lines',
      { ...base, 'dataset/BFCL_a.json': 'not json' },
      'BFCL_a.json is not a file of JSON objects, one a line',
    ],
    [
      'a question of two turns',
      bench(
        'BFCL_a.json',
        [{ ...question('a0', 'q'), question: [[{ role: 'user', content: 'q' }], [{ role: 'user', content: 'r' }]] }],
        [truth('a0')],
      ),
      'item 1 of BFCL_a.json is not one turn of one user message',
    ],
    [
      'a question of two messages',
      bench(
        'BFCL_a.json',
        [
          {
            ...question('a0', 'q'),
            question: [
              [
                { role: 'user', content: 'q' },
                { role: 'assistant', content: 'a' },
              ],
            ],
          },
        ],
        [truth('a0')],
      ),
      'item 1 of BFCL_a.json is not one turn of one user message',
    ],
    [
      'a question from the assistant',
      bench(
        'BFCL_a.json',
        [{ ...question('a0', 'q'), question: [[{ role: 'assistant', content: 'q' }]] }],
        [truth('a0')],
      ),
      'item 1 of BFCL_a.json is not one turn of one user message',
    ],
    [
      'a question with no text',
      bench('BFCL_a.json', [{ ...question('a0', 'q'), question: [[{ role: 'user', content: [] }]] }], [truth('a0')]),
      'item 1 of BFCL_a.json is not one turn of one user message',
    ],
    [
      'a question that is no list',
      bench('BFCL_a.json', [{ ...question('a0', 'q'), question: 'q' }], [truth('a0')]),
      'item 1 of BFCL_a.json is not one turn of one user message',
    ],
    [
      'an item with no id',
      bench('BFCL_a.json', [{ ...question('a0', 'q'), id: undefined }], [truth('a0')]),
      'item 1 of BFCL_a.json has no id',
    ],
    [
      'an item with an empty id',
      bench('BFCL_a.json', [question('', 'q')], [truth('')]),
      'item 1 of BFCL_a.json has no id',
    ],
    [
      'an item that offers no function',
      bench('BFCL_a.json', [question('a0', 'q', [])], [truth('a0')]),
      'item 1 of BFCL_a.json offers no function',
    ],
    [
      'an item whose functions are no list',
      bench('BFCL_a.json', [{ ...question('a0', 'q'), function: 'f' }], [truth('a0')]),
      'item 1 of BFCL_a.json offers no function',
    ],
    [
      'a function with no description',
      bench('BFCL_a.json', [question('a0', 'q', [{ name: 'f', parameters: {} }])], [truth('a0', [{ f: {} }])]),
      'item 1 of BFCL_a.json has a function with no name, description and parameters',
    ],
    [
      'a function with no parameters',
      bench('BFCL_a.json', [question('a0', 'q', [{ name: 'f', description: 'd' }])], [truth('a0', [{ f: {} }])]),
      'item 1 of BFCL_a.json has a function with no name, description and parameters',
    ],
    [
      'a function with no name',
      bench('BFCL_a.json', [question('a0', 'q', [{ description: 'd', parameters: {} }])], [truth('a0')]),
      'item 1 of BFCL_a.json has a function with no name, description and parameters',
    ],
    [
      'a function that is no object',
      bench('BFCL_a.json', [question('a0', 'q', ['f'])], [truth('a0')]),
      'item 1 of BFCL_a.json has a function with no name, description and parameters',
    ],
    [
      'an id used twice in a file',
      bench('BFCL_a.json', [question('a0', 'q'), question('a0', 'r')], [truth('a0')]),
      'item 2 of BFCL_a.json repeats the id of item 1 of BFCL_a.json',
    ],
    [
      'an id used in two files',
      { ...base, ...bench('BFCL_b.json', [question('a0', 'r')], [truth('a0')]) },
      'item 1 of BFCL_b.json repeats the id of item 1 of BFCL_a.json',
    ],
    [
      'a question with no answer',
      bench('BFCL_a.json', [question('a0', 'q'), question('a1', 'r')], [truth('a0')]),
      'item 2 of BFCL_a.json has no answer in the answer file',
    ],
    [
      'an answer with no ground truth',
      bench('BFCL_a.json', [question('a0', 'q')], [{ id: 'a0' }]),
      'item 1 of possible_answer/BFCL_a.json is not an id and its ground_truth',
    ],
    [
      'an answer with no id',
      bench('BFCL_a.json', [question('a0', 'q')], [{ ground_truth: [] }]),
      'item 1 of possible_answer/BFCL_a.json is not an id and its ground_truth',
    ],
    [
      'an id answered twice',
      bench('BFCL_a.json', [question('a0', 'q')], [truth('a0'), truth('a0')]),
      'item 2 of possible_answer/BFCL_a.json repeats an id of its own',
    ],
    [
      'an empty ground truth',
      bench('BFCL_a.json', [question('a0', 'q')], [truth('a0', [])]),
      'item 1 of BFCL_a.json has no ground truth',
    ],
    [
      'a ground truth that is no list',
      bench('BFCL_a.json', [question('a0', 'q')], [{ id: 'a0', ground_truth: 'f' }]),
      'item 1 of BFCL_a.json has no ground truth',
    ],
    [
      'a call of two functions',
      bench('BFCL_a.json', [question('a0', 'q')], [truth('a0', [{ 'math.factorial': {}, other: {} }])]),
      'item 1 of BFCL_a.json has a ground truth that is not one function a call',
    ],
    [
      'a call that is no object',
      bench('BFCL_a.json', [question('a0', 'q')], [truth('a0', ['math.factorial'])]),
      'item 1 of BFCL_a.json has a ground truth that is not one function a call',
    ],
    [
      'a parameter that lists no values',
      bench('BFCL_a.json', [question('a0', 'q')], [truth('a0', [{ 'math.factorial': { number: THREE } }])]),
      'item 1 of BFCL_a.json has a ground truth whose parameters do not list their accepted values',
    ],
    [
      'a call to a function it does not offer',
      bench('BFCL_a.json', [question('a0', 'q')], [truth('a0', [{ cube: {} }])]),
      'item 1 of BFCL_a.json expects a function it does not offer',
    ],
  ];
  it.each(refusals)('refuses %s, naming the file and the item by position', async (_name, files, message) => {
    const ran = await adapt({ ...STAGED, ...files });
    expect(failed(ran)).toEqual([1, [`adapt-dataset: ${message}`]]);
    expect(await ran.read('items.jsonl')).toBeNull();
  });

  it('refuses a measure it has no adapter for, an argument it does not take, a missing one and what is no folder', async () => {
    const files = { ...STAGED, ...base };
    expect(failed(await adapt(files, { measure: 'tool-gate' }))).toEqual([
      1,
      ['adapt-dataset: no adapter for the measure tool-gate: it adapts function-calling'],
    ]);
    expect(failed(await adapt(files, { colour: 'red' }))).toEqual([
      1,
      ['adapt-dataset: an argument it does not take: colour'],
    ]);
    expect(failed(await adapt(files, { measure: undefined }))).toEqual([1, ['adapt-dataset: no measure argument']]);
    expect(failed(await adapt(files, { dataset: undefined }))).toEqual([1, ['adapt-dataset: no dataset argument']]);
    const file = await runBlock('adapt-dataset', {
      files: { 'dataset.json': '{}' },
      args: (at) => ({ dataset: at('dataset.json'), measure: 'function-calling' }),
    });
    expect(failed(file)).toEqual([1, ['adapt-dataset: the dataset dataset.json is not a folder']]);
  });

  it('refuses a link to a file or a folder anywhere in the dataset', async () => {
    const file = await adapt({ ...STAGED, ...base }, {}, { 'dataset/BFCL_b.json': '/etc/hosts' });
    expect(failed(file)).toEqual([1, ['adapt-dataset: BFCL_b.json is not a regular file']]);
    const folder = await adapt({ ...STAGED, ...base }, {}, { 'dataset/more': '/etc' });
    expect(failed(folder)).toEqual([1, ['adapt-dataset: more is not a regular file']]);
  });
});

describe('export-evals: a set to update, as the eval-writer’s working copy (R29, R31)', () => {
  const FROZEN_JOB = '2222222222222222';
  const run = (
    files: Record<string, string>,
    args: (at: (p: string) => string, out: (p: string) => string) => Item,
  ): Promise<BlockRan> => runBlock('export-evals', { files, args });

  it('copies a supplied folder’s lines, in path order, each as it is, to set.jsonl inside the write path, a folder', async () => {
    const files = {
      'heldout/b.jsonl': '{"id": "b1"}\n\n  {"id": "b2"}  \r\n',
      'heldout/a.jsonl': '{"id": "a1"}',
    };
    const ran = await run(files, (at, out) => ({ supplied: at('heldout'), out: out('updates/support/working') }));
    expect(ran.stderr).toEqual([]);
    expect(ran.result).toEqual({ block: 'export-evals', version: '1', given: {}, items: THREE });
    // A write path is a folder: the daemon's collect refuses one the block left as a file (resource-scheduler R29).
    expect((await stat(join(ran.out, 'updates/support/working'))).isDirectory()).toBe(true);
    expect(await ran.read('updates/support/working/set.jsonl')).toBe('{"id": "a1"}\n{"id": "b1"}\n{"id": "b2"}\n');
  });

  it('refuses a frozen set whose set.jsonl is a link', async () => {
    const ran = await runBlock('export-evals', {
      files: { 'f/job.json': JSON.stringify({ job: FROZEN_JOB }), 'f/real.jsonl': '{"id": "f1"}\n' },
      links: { 'f/set.jsonl': 'real.jsonl' },
      args: (at, out) => ({ set: at('f'), out: out('w') }),
    });
    expect(failed(ran)).toEqual([1, ["export-evals: the set's set.jsonl is not a regular file"]]);
  });

  it('copies one file as the supplied set, and a frozen set’s set.jsonl', async () => {
    const one = await run({ 'one.jsonl': '{"id": "x"}\n' }, (at, out) => ({
      supplied: at('one.jsonl'),
      out: out('w'),
    }));
    expect(await one.read('w/set.jsonl')).toBe('{"id": "x"}\n');
    const frozen = await run(
      Object.fromEntries(
        Object.entries(jobCopy(FROZEN_JOB, { 'set.jsonl': lines([{ id: 'f1' }, { id: 'f2' }]) })).map(([k, v]) => [
          `f/${k}`,
          v,
        ]),
      ),
      (at, out) => ({ set: at('f'), out: out('w') }),
    );
    expect(frozen.result).toEqual({ block: 'export-evals', version: '1', given: { set: FROZEN_JOB }, items: TWO });
    expect(await frozen.read('w/set.jsonl')).toBe('{"id":"f1"}\n{"id":"f2"}\n');
  });

  it('takes a working copy of 268,435,456 bytes and refuses one of a byte more, naming both', async () => {
    const copy = (n: number): Promise<BlockRan> =>
      run({ 'one.jsonl': 'x'.repeat(n) }, (at, out) => ({ supplied: at('one.jsonl'), out: out('w') }));
    expect((await copy(BYTES_AT - 1)).result).toMatchObject({ items: 1 });
    expect(failed(await copy(BYTES_AT))).toEqual([
      1,
      [`export-evals: the set is ${String(BYTES_OVER)} bytes, over the ${String(BYTES_AT)} a working copy may be`],
    ]);
  });

  it.each([
    [
      'an argument it does not take',
      (at: (p: string) => string, out: (p: string) => string) => ({
        supplied: at('one.jsonl'),
        out: out('w'),
        colour: 'red',
      }),
      'an argument it does not take: colour',
    ],
    ['no out', (at: (p: string) => string) => ({ supplied: at('one.jsonl') }), 'no out argument'],
    [
      'neither a supplied set nor a frozen one',
      (_at: (p: string) => string, out: (p: string) => string) => ({ out: out('w') }),
      'given both supplied and set, or neither; it copies exactly one',
    ],
    [
      'both a supplied set and a frozen one',
      (at: (p: string) => string, out: (p: string) => string) => ({
        supplied: at('one.jsonl'),
        set: at('bare'),
        out: out('w'),
      }),
      'given both supplied and set, or neither; it copies exactly one',
    ],
    [
      'a supplied set that is not there',
      (at: (p: string) => string, out: (p: string) => string) => ({ supplied: at('none.jsonl'), out: out('w') }),
      'none.jsonl is not there',
    ],
    [
      'a supplied folder with a file that is not .jsonl',
      (at: (p: string) => string, out: (p: string) => string) => ({ supplied: at('mixed'), out: out('w') }),
      'mixed holds notes.md, which is not a .jsonl file',
    ],
    [
      'a set with no set.jsonl',
      (at: (p: string) => string, out: (p: string) => string) => ({ set: at('bare'), out: out('w') }),
      'the set holds no set.jsonl',
    ],
    [
      'a set with no item',
      (at: (p: string) => string, out: (p: string) => string) => ({ supplied: at('blank.jsonl'), out: out('w') }),
      'the set holds no item',
    ],
  ])('refuses %s', async (_name, args, message) => {
    const files = {
      'one.jsonl': '{"id": "x"}\n',
      'blank.jsonl': '\n  \n',
      'mixed/a.jsonl': '{}\n',
      'mixed/notes.md': 'notes',
      'bare/job.json': JSON.stringify({ job: FROZEN_JOB }),
    };
    const ran = await run(files, args);
    expect(failed(ran)).toEqual([1, [`export-evals: ${message}`]]);
  });
});
