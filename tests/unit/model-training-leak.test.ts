// The `leak` and `screen` blocks of the model training pack's `train` environment (docs/plans/archive/model-training-team.md
// R14, R36, A4's unit half; its build notes "The blocks" and "A written item"), without a daemon:
// modules/model_training/python/train/job.py run by the host's Python 3.14 as resource-scheduler R17 runs a job, in a
// job folder whose in/ holds each job argument's copy (with its job.json) as the daemon gives them. Every answer is
// compared whole; a row and an item are named by position, never by id.

import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

import { afterEach, describe, expect, it } from 'vitest';

import { hostPython314 } from '../helpers/host-platform.js';

const exec = promisify(execFile);
const JOB_PY = join(import.meta.dirname, '..', '..', 'modules', 'model_training', 'python', 'train', 'job.py');
const JOB = '9f3c2a7b1d4e5f60';
const RUN_BOUND_MS = 30_000;
/** Token counts that put a pair of texts at, and either side of, R14's token-overlap edges. */
const AT_85 = 17;
const AT_842 = 16;
const TOO_FEW = 7;
const ENOUGH = 9;
/** A conversation's halves: 9 tokens each, so 18 shared of a union of 20 with the 2 either side has. */
const HALF = 9;
const THIRD = 3;
const SECOND = 2;
const SEVEN = 7;
const EIGHT = 8;
const POSITIONS_VERSION = 3;
const SHA_LENGTH = 64;

const made: string[] = [];
afterEach(async () => {
  await Promise.all(made.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

interface Ran {
  readonly code: number;
  readonly stderr: readonly string[];
  readonly result: Record<string, unknown> | null;
  readonly matches: unknown;
}

const lines = (rows: readonly unknown[]): string => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';

/** A Pico row: one user message, then the reply it trains on. */
const row = (id: string, user: string, reply = 'Done.'): Record<string, unknown> => ({
  id,
  systemPrompt: 'You are the support assistant.',
  messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
  tools: [{ name: 'lookup_order', description: 'Find an order.', inputSchema: { type: 'object' } }],
  target: { content: [{ type: 'text', text: reply }], stopReason: 'end_turn' },
});

/** A written item of a behaviour set. */
const item = (
  id: string,
  user: string,
  expect: Record<string, unknown> = { type: 'answer' },
): Record<string, unknown> => ({
  id,
  system: 'You are the support assistant.',
  tools: [{ name: 'lookup_order', description: 'Find an order.', parameters: { type: 'object' } }],
  messages: [{ role: 'user', content: user }],
  expect,
  source: { by: 'eval-writer', target: 'checkout', revises: null },
});

/** A frozen set's output: its set.jsonl and the result.json naming it, the job.json the daemon's copy holds. */
const frozen = (
  id: string,
  kind: string,
  items: readonly unknown[],
  version = 0,
): Readonly<Record<string, string>> => ({
  'set.jsonl': lines(items),
  'result.json': JSON.stringify({ block: 'validate-evals', set: { id, version, kind, items: items.length } }),
  'job.json': JSON.stringify({ job: '2222222222222222' }),
});

/** Runs one block in a job folder: `files` are paths under in/, `args` is built from the folder's in/ path. */
async function run(
  command: string,
  files: Readonly<Record<string, string>>,
  args: (at: (p: string) => string) => Record<string, unknown>,
): Promise<Ran> {
  const root = await mkdtemp(join(tmpdir(), 'asha-leak-'));
  made.push(root);
  const dir = join(root, 'jobs', JOB);
  await mkdir(join(dir, 'out'), { recursive: true });
  await Promise.all(
    Object.entries(files).map(async ([path, text]) => {
      await mkdir(dirname(join(dir, 'in', path)), { recursive: true });
      await writeFile(join(dir, 'in', path), text);
    }),
  );
  await writeFile(join(dir, 'args.json'), JSON.stringify(args((p) => join(dir, 'in', p))));
  const argv = ['--job', JOB, '--command', command, '--dir', dir, '--attempt', '1'];
  const outcome = await exec(hostPython314(), ['-I', '-B', JOB_PY, ...argv], { timeout: RUN_BOUND_MS }).then(
    (r) => ({ code: 0, stderr: r.stderr }),
    (error: unknown) => {
      const exited = error as { code?: unknown; stderr?: unknown };
      if (typeof exited.code !== 'number' || typeof exited.stderr !== 'string') throw error;
      return { code: exited.code, stderr: exited.stderr };
    },
  );
  const read = async (name: string): Promise<unknown> => {
    try {
      return JSON.parse(await readFile(join(dir, 'out', name), 'utf8')) as unknown;
    } catch {
      return null;
    }
  };
  const result = (await read('result.json')) as Record<string, unknown> | null;
  if (result !== null) delete result.peakGiB;
  const stderr = outcome.stderr.trimEnd();
  return {
    code: outcome.code,
    stderr: stderr === '' ? [] : stderr.split('\n'),
    result,
    matches: await read('matches.json'),
  };
}

const SET_JOB = { 'set/job.json': JSON.stringify({ job: '1111111111111111' }) };

/** `leak` of the rows against one behaviour set's items, the set and the rows given as files. */
function leak(
  rows: readonly unknown[],
  items: readonly unknown[],
  more: Readonly<Record<string, string>> = {},
  input = false,
): Promise<Ran> {
  const files: Record<string, string> = {
    ...SET_JOB,
    'set/rows.jsonl': lines(rows),
    ...Object.fromEntries(Object.entries(frozen('checkout', 'behaviour', items)).map(([k, v]) => [`f1/${k}`, v])),
    ...more,
  };
  return run('leak', files, (at) => ({ set: at('set'), frozen: [at('f1')], ...(input ? { input: at('input') } : {}) }));
}

/** `n` tokens a1 … a<n>, each a distinct word of 2 or 3 characters. */
const tokens = (from: number, to: number): string =>
  Array.from({ length: to - from + 1 }, (_, i) => `a${String(from + i)}`).join(' ');

const MATCH = (rule: string, row = 1, item = 1): readonly string[] => [
  `leak: 1 row matches: row ${String(row)} (item ${String(item)} of checkout.0, ${rule})`,
];
const NONE = {
  block: 'leak',
  version: '1',
  given: { set: '1111111111111111', 'frozen.1': '2222222222222222' },
  matches: 0,
};

describe('leak: R14 (3)’s three rules, at their edges', () => {
  it('matches 12 equal characters and not 11, once both are normalised', async () => {
    const eq12 = await leak([row('r', 'Order 884, OK!')], [item('i', 'order  884   ok')]);
    expect([eq12.code, eq12.stderr]).toEqual([1, MATCH('exact')]);
    const eq11 = await leak([row('r', 'Order 88, OK!')], [item('i', 'order  88   ok')]);
    expect([eq11.code, eq11.stderr, eq11.result]).toEqual([0, [], NONE]);
  });

  it('matches one text containing the other at 40 characters of the shorter and not 39', async () => {
    const forty = 'abcdefghijklmnopqrstuvwxyzabcdefghijklmn';
    const long = await leak([row('r', `please ${forty} thanks`)], [item('i', forty)]);
    expect([long.code, long.stderr]).toEqual([1, MATCH('contains')]);
    const short = await leak([row('r', `please ${forty.slice(1)} thanks`)], [item('i', forty.slice(1))]);
    expect([short.code, short.stderr, short.result]).toEqual([0, [], NONE]);
  });

  it('matches a token overlap of 0.85 with at least 8 shared, and not 0.842, and not 7 of 8 shared', async () => {
    const at85 = await leak([row('r', `${tokens(1, AT_85)} x1`)], [item('i', `${tokens(1, AT_85)} y1 y2`)]);
    expect([at85.code, at85.stderr]).toEqual([1, MATCH('jaccard')]);
    const at842 = await leak([row('r', `${tokens(1, AT_842)} x1`)], [item('i', `${tokens(1, AT_842)} y1 y2`)]);
    expect([at842.code, at842.stderr, at842.result]).toEqual([0, [], NONE]);
    const few = await leak([row('r', `${tokens(1, TOO_FEW)} x1`)], [item('i', tokens(1, TOO_FEW))]);
    expect([few.code, few.stderr, few.result]).toEqual([0, [], NONE]);
    const nine = await leak([row('r', `${tokens(1, ENOUGH)} x1`)], [item('i', tokens(1, ENOUGH))]);
    expect([nine.code, nine.stderr]).toEqual([1, MATCH('jaccard')]);
  });
});

describe('leak: what is compared', () => {
  it('matches a reworded user message whose whole conversation shares 18 of a union of 20 tokens', async () => {
    // The opening words differ (`zebra`, `yak`), the calls and results after them share a1 … a18: 18 of 20 tokens, and
    // neither normal form contains the other.
    const reworded = {
      ...row('r', 'zebra', ''),
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'zebra' }] },
        { role: 'assistant', content: [{ type: 'text', text: tokens(1, HALF) }] },
        {
          role: 'user',
          content: [{ type: 'toolResult', toolUseId: 't', content: [{ text: tokens(HALF + 1, 2 * HALF) }] }],
        },
      ],
    };
    const original = {
      ...item('i', 'yak'),
      messages: [
        { role: 'user', content: 'yak' },
        { role: 'assistant', content: tokens(1, HALF) },
        { role: 'tool', toolCallId: 'c', content: tokens(HALF + 1, 2 * HALF) },
      ],
    };
    const ran = await leak([reworded], [original]);
    expect([ran.code, ran.stderr]).toEqual([1, MATCH('jaccard')]);
  });

  it('matches a row holding an item’s expected argument of 40 characters', async () => {
    // 40 characters once normalised, as the rule's others are: `items` would make 39.
    const argument = 'the customer asked to refund both orders!';
    const expected = item('i', 'unrelated request', {
      type: 'call',
      tool: 'lookup_order',
      arguments: { contains: { note: argument } },
    });
    const ran = await leak([row('r', `quoted: ${argument}, as above`)], [expected]);
    expect([ran.code, ran.stderr]).toEqual([1, MATCH('contains')]);
    const short = await leak(
      [row('r', 'quoted: the customer asked to refund both items, as above')],
      [
        item('i', 'unrelated request', {
          type: 'call',
          tool: 'lookup_order',
          arguments: { equals: { note: 'the customer asked to refund both items!' } },
        }),
      ],
    );
    expect([short.code, short.stderr]).toEqual([0, []]);
  });

  it('does not match a row that shares only an item’s system prompt and tools', async () => {
    const sameSystem = {
      ...item('i', 'where is my parcel today'),
      system: 'You are the support assistant, and you never guess.',
    };
    const sameTools = { ...row('r', 'cancel my subscription please'), systemPrompt: sameSystem.system };
    const ran = await leak([sameTools], [sameSystem]);
    expect([ran.code, ran.stderr, ran.result]).toEqual([0, [], NONE]);
  });

  it('names each row and item by position and never an id, nothing but positions in its record', async () => {
    const rows = [
      row('row-secret-1', 'one unrelated opening'),
      row('row-secret-2', 'two unrelated opening'),
      row('row-secret-3', 'Refund Order, now!'),
    ];
    const ran = await leak(rows, [item('item-secret-1', 'nothing alike'), item('item-secret-2', 'refund order now')]);
    expect([ran.code, ran.stderr]).toEqual([1, MATCH('exact', THIRD, SECOND)]);
    expect(ran.matches).toEqual({ matches: [{ item: SECOND, row: THIRD, rule: 'exact', set: 'checkout.0' }] });
    // The word every fixture id holds and no position or rule does: "row-secret-1" matches it, "row 3" does not.
    expect(JSON.stringify([ran.stderr, ran.matches])).not.toMatch(/secret/);
  });

  it('names at most five rows and counts the rest', async () => {
    const same = 'Refund Order, now!';
    const ran = await leak(
      Array.from({ length: SEVEN }, (_, i) => row(`r${String(i)}`, same)),
      [item('i', same)],
    );
    expect([ran.code, ran.stderr]).toEqual([
      1,
      [
        'leak: 7 rows match: row 1 (item 1 of checkout.0, exact), row 2 (item 1 of checkout.0, exact), ' +
          'row 3 (item 1 of checkout.0, exact), row 4 (item 1 of checkout.0, exact), ' +
          'row 5 (item 1 of checkout.0, exact), and 2 more',
      ],
    ]);
  });

  it('compares a tool-gate item’s request and reference, and a loop-gate position’s answer', async () => {
    const turn = {
      id: 't1',
      agentId: 'a',
      request: {
        systemPrompt: 'x',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'where is order 8841 and when does it arrive' }] }],
        tools: [],
      },
      reference: { content: [{ type: 'text', text: 'It shipped.' }], stopReason: 'end_turn' },
    };
    // A second recorded turn whose reference reply is what a row's last turn repeats: the row's opening and the
    // item's differ (`zz`, `yy`), the conversation after them and the reply share 16 tokens of 18.
    const second = {
      id: 't2',
      agentId: 'a',
      request: {
        systemPrompt: 'x',
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'yy' }] },
          { role: 'assistant', content: [{ type: 'text', text: tokens(1, EIGHT) }] },
        ],
        tools: [],
      },
      reference: { content: [{ type: 'text', text: tokens(EIGHT + 1, 2 * EIGHT) }], stopReason: 'end_turn' },
    };
    const echoing = {
      ...row('r4', 'zz', tokens(EIGHT + 1, 2 * EIGHT)),
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'zz' }] },
        { role: 'assistant', content: [{ type: 'text', text: tokens(1, EIGHT) }] },
      ],
    };
    const position = {
      id: 'p1',
      group: 'stop',
      requestSha256: 'a'.repeat(SHA_LENGTH),
      recorded: { did: 'stop', calls: [] },
      answer: 'Your favourite colour is blue, as you said.',
    };
    const files = {
      ...SET_JOB,
      'set/rows.jsonl': lines([
        row('r1', 'unrelated'),
        row('r2', 'Where is order 8841 and when does it arrive'),
        row('r3', 'unrelated again', 'Your favourite colour is blue, as you said.'),
        echoing,
      ]),
      ...Object.fromEntries(
        Object.entries(frozen('select', 'tool-gate', [turn, second])).map(([k, v]) => [`f1/${k}`, v]),
      ),
      ...Object.fromEntries(
        Object.entries(frozen('positions', 'loop-gate', [position], POSITIONS_VERSION)).map(([k, v]) => [`f2/${k}`, v]),
      ),
    };
    const ran = await run('leak', files, (at) => ({ set: at('set'), frozen: [at('f1'), at('f2')] }));
    expect([ran.code, ran.stderr]).toEqual([
      1,
      [
        'leak: 3 rows match: row 2 (item 1 of select.0, exact), row 3 (item 1 of positions.3, contains), ' +
          'row 4 (item 2 of select.0, jaccard)',
      ],
    ]);
  });

  it('compares the user message of a function-calling item and each long value it expects, as it does a written item', async () => {
    const long = 'a quite long string of text that a row can hold wholly and an item expects';
    const call = (id: string, user: string, value: string): Record<string, unknown> => ({
      id,
      tools: [{ name: 'f', description: 'd', parameters: {} }],
      messages: [{ role: 'user', content: user }],
      expect: { type: 'calls', calls: [{ tool: 'f', arguments: { text: [value] } }] },
    });
    const files = {
      ...SET_JOB,
      'set/rows.jsonl': lines([
        row('r1', 'Where is order 8841 and when does it arrive'),
        row('r2', 'unrelated', long),
        row('r3', 'unrelated again'),
      ]),
      ...Object.fromEntries(
        Object.entries(
          frozen('public-1', 'function-calling', [
            call('c1', 'Where is order 8841 and when does it arrive', 'short'),
            call('c2', 'something else entirely different', long),
          ]),
        ).map(([k, v]) => [`f1/${k}`, v]),
      ),
    };
    const ran = await run('leak', files, (at) => ({ set: at('set'), frozen: [at('f1')] }));
    expect([ran.code, ran.stderr]).toEqual([
      1,
      ['leak: 2 rows match: row 1 (item 1 of public-1.0, exact), row 2 (item 2 of public-1.0, contains)'],
    ]);
  });
});

describe('leak: input/ and what it refuses', () => {
  const setFile = lines([item('i', 'Refund Order, now!')]);

  it('matches a row against a file of input/ that reads as an evaluation set, and only one that does', async () => {
    const rows = [row('r', 'Refund Order, now!')];
    const none = [item('other', 'nothing alike at all, really')];
    const hit = await leak(
      rows,
      none,
      { 'input/evals.jsonl': setFile, 'input/notes.md': 'Refund Order, now!\n' },
      true,
    );
    expect([hit.code, hit.stderr]).toEqual([1, ['leak: 1 row matches: row 1 (item 1 of input/evals.jsonl, exact)']]);
    const notes = await leak(rows, none, { 'input/notes.md': 'Refund Order, now!\n' }, true);
    expect([notes.code, notes.stderr, notes.result]).toEqual([0, [], NONE]);
  });

  it('refuses an argument it does not take, a missing one, and a row or an item of another form', async () => {
    const base = { ...SET_JOB, 'set/rows.jsonl': lines([row('r', 'x')]) };
    const withSet = {
      ...base,
      ...Object.fromEntries(Object.entries(frozen('checkout', 'behaviour', [])).map(([k, v]) => [`f1/${k}`, v])),
    };
    const stray = await run('leak', withSet, (at) => ({ set: at('set'), frozen: [at('f1')], extra: 1 }));
    expect([stray.code, stray.stderr]).toEqual([1, ['leak: an argument it does not take: extra']]);
    const missing = await run('leak', base, (at) => ({ set: at('set') }));
    expect([missing.code, missing.stderr]).toEqual([1, ['leak: no frozen argument']]);
    const badRow = await leak([row('r', 'fine'), { id: 'x' }], []);
    expect([badRow.code, badRow.stderr]).toEqual([1, ['leak: row 2 is not a training row']]);
    const badItem = await leak([row('r', 'fine')], [item('i', 'ok'), { id: 'x' }]);
    expect([badItem.code, badItem.stderr]).toEqual([
      1,
      ['leak: item 2 of checkout.0 is not an item of the kind behaviour'],
    ]);
    const odd = await run(
      'leak',
      {
        ...SET_JOB,
        'set/rows.jsonl': lines([row('r', 'x')]),
        ...Object.fromEntries(Object.entries(frozen('checkout', 'poem', [])).map(([k, v]) => [`f1/${k}`, v])),
      },
      (at) => ({ set: at('set'), frozen: [at('f1')] }),
    );
    expect([odd.code, odd.stderr]).toEqual([1, ['leak: checkout.0 is a set of the kind poem, which has no reader']]);
    const noKind = await run(
      'leak',
      {
        ...SET_JOB,
        'set/rows.jsonl': lines([row('r', 'x')]),
        'f1/job.json': JSON.stringify({ job: '2222222222222222' }),
      },
      (at) => ({ set: at('set'), frozen: [at('f1')] }),
    );
    expect([noKind.code, noKind.stderr[0]?.startsWith('leak: frozen.1 holds no result.json naming its set')]).toEqual([
      1,
      true,
    ]);
  });
});

describe('screen: a text against what its receiver must not see', () => {
  const forty = 'abcdefghijklmnopqrstuvwxyzabcdefghijklmn';
  const heldOut = Object.fromEntries(
    Object.entries(frozen('checkout', 'behaviour', [item('i', `where is order 8841 ${forty} today`)])).map(([k, v]) => [
      `f1/${k}`,
      v,
    ]),
  );
  const screen = (
    text: string,
    files: Readonly<Record<string, string>>,
    args: (at: (p: string) => string) => Record<string, unknown>,
  ): Promise<Ran> => run('screen', { 'text.md': text, ...files }, (at) => ({ text: at('text.md'), ...args(at) }));

  it('finds a line holding an item of a frozen set, and not a line that merely shares words', async () => {
    const hit = await screen(`Add more rows like: where is order 8841 ${forty} today`, heldOut, (at) => ({
      frozen: [at('f1')],
    }));
    expect([hit.code, hit.stderr, hit.result]).toEqual([
      0,
      [],
      { block: 'screen', version: '1', given: { 'frozen.1': '2222222222222222' }, match: true },
    ]);
    const miss = await screen('Add more rows about orders and refunds.', heldOut, (at) => ({ frozen: [at('f1')] }));
    expect([miss.code, miss.result?.match]).toEqual([0, false]);
  });

  it('finds a whole file of notes that holds an item, and a line that holds a training row', async () => {
    const notes = `# Notes\n\nSome history.\n\nThe item was: ${forty} (kept for reference).\n`;
    const itemWithNotes = Object.fromEntries(
      Object.entries(frozen('checkout', 'behaviour', [item('i', forty)])).map(([k, v]) => [`f1/${k}`, v]),
    );
    const held = await screen(notes, itemWithNotes, (at) => ({ frozen: [at('f1')] }));
    expect(held.result?.match).toBe(true);
    const files = { ...SET_JOB, 'set/rows.jsonl': lines([row('r', `how do I get a refund for ${forty}`)]) };
    const toWriter = await screen(`Write items such as: how do I get a refund for ${forty}`, files, (at) => ({
      train: at('set'),
    }));
    expect([toWriter.code, toWriter.result]).toEqual([
      0,
      { block: 'screen', version: '1', given: { train: '1111111111111111' }, match: true },
    ]);
    const clean = await screen('Write items about parcels.', files, (at) => ({ train: at('set') }));
    expect(clean.result?.match).toBe(false);
  });

  it('refuses both of frozen and train, neither, a stray argument, and a text that is not a file', async () => {
    const files = { ...SET_JOB, 'set/rows.jsonl': lines([row('r', 'x')]), ...heldOut };
    const both = await screen('t', files, (at) => ({ frozen: [at('f1')], train: at('set') }));
    expect(both.stderr).toEqual(['screen: given both frozen and train, or neither; it screens against exactly one']);
    const neither = await screen('t', files, () => ({}));
    expect(neither.stderr).toEqual(['screen: given both frozen and train, or neither; it screens against exactly one']);
    const stray = await screen('t', files, (at) => ({ train: at('set'), extra: 1 }));
    expect(stray.stderr).toEqual(['screen: an argument it does not take: extra']);
    const folder = await run('screen', files, (at) => ({ text: at('set'), train: at('set') }));
    expect(folder.stderr[0]?.endsWith('is not a file')).toBe(true);
  });
});
