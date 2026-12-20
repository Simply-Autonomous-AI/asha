// The training rows' blocks of the model training pack's `train` environment, `import-rows` and `export-rows`
// (docs/plans/archive/model-training-team.md R2, R13, R14, R36; its build notes "The blocks" and "The vocabulary of a change";
// Answered 46, 50, 56, 70 and 83), without a daemon: job.py run by the host's Python 3.14 as a job is run (the helper
// tests/helpers/model-training-block-run.ts), the base's tokenizer a fake `tokenizers` package. Every answer is
// compared whole; a row is named by its position and never by its id.

import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  cleanUp,
  FAKE_TOKENIZERS,
  JOB,
  jobCopy,
  lines,
  runBlock,
  type BlockCase,
  type BlockRan,
} from '../helpers/model-training-block-run.js';

afterEach(cleanUp);

const TWO = 2;
const THREE = 3;
const FIVE = 5;
const SEVEN = 7;
const BYTES_AT = 268_435_456;
const BYTES_OVER = 268_435_457;
const BASE = 'ministral-3-8b-instruct-2512-bf16';
const PARENT = '1111111111111111';
const SYSTEM = 'You are the support assistant.';
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/** The base's folder as a block opens it: a tokenizer.json and nothing the fake reads. */
const MODELS = { [BASE]: { 'tokenizer.json': '{}' } };

const TOOL = { name: 'lookup_order', description: 'Find an order.', inputSchema: { type: 'object' } };
const text = (t: string): Record<string, unknown> => ({ type: 'text', text: t });
const use = (id = 't1', input: Record<string, unknown> = { orderId: '8841' }): Record<string, unknown> => ({
  type: 'toolUse',
  toolUseId: id,
  name: 'lookup_order',
  input,
});
const result = (id = 't1', content = 'shipped'): Record<string, unknown> => ({
  type: 'toolResult',
  toolUseId: id,
  content,
});

type Row = Record<string, unknown>;
/** A training row of the Pico V3 form: its messages, then the target the model is trained to write. */
const row = (id: string, messages: readonly unknown[], target: readonly unknown[]): Row => ({
  id,
  systemPrompt: SYSTEM,
  messages,
  tools: [TOOL],
  target: { content: target, stopReason: 'end_turn' },
});
const ask = (user = 'where is order 8841'): Row => ({ role: 'user', content: [text(user)] });
/** The five shapes of a target (the vocabulary). */
const callRow = (id: string, user?: string): Row => row(id, [ask(user)], [use()]);
const startRow = (id: string, answer = 'It is out for delivery.'): Row => row(id, [ask()], [text(answer)]);
const afterRow = (id: string, answer = 'It shipped yesterday.'): Row =>
  row(id, [ask(), { role: 'assistant', content: [use()] }, { role: 'user', content: [result()] }], [text(answer)]);
const bothRow = (id: string): Row => row(id, [ask()], [text('Let me look.'), use()]);
const otherRow = (id: string): Row => row(id, [ask()], [use('t1'), use('t2')]);

/**
 * What the fake tokenizer counts of each fixture row, as the block renders one: the system prompt (5 words), the tool
 * (`lookup_order Find an order. {"type": "object"}`, 6), each message's text (`where is order 8841`, 4; a call as its
 * name and its input, `lookup_order {"orderId": "8841"}`, 3; a result, 1) and the target's.
 */
const WORDS_CALL = 18;
const WORDS_BOTH = 21;
const WORDS_OTHER = 21;
const WORDS_START = 20;
const WORDS_AFTER = 22;
const FIVE_ROWS_TOKENS = WORDS_CALL + WORDS_BOTH + WORDS_OTHER + WORDS_START + WORDS_AFTER;

const SHAPES = ['call', 'answer-at-start', 'answer-after-result', 'text-and-call', 'other'] as const;
const none = { added: 0, removed: 0, replaced: 0 };
/** A result's `shapes`: the counts given, every other shape unchanged. */
const shapes = (changed: Record<string, Partial<typeof none>>): Record<string, typeof none> =>
  Object.fromEntries(SHAPES.map((s) => [s, { ...none, ...changed[s] }]));

/** `import-rows` of what `args` names, the base's folder and the fake tokenizer given. */
function importRows(
  files: Readonly<Record<string, string>>,
  args: (at: (p: string) => string) => Record<string, unknown>,
  more: Partial<BlockCase> = {},
): Promise<BlockRan> {
  return runBlock('import-rows', {
    files,
    models: MODELS,
    fake: FAKE_TOKENIZERS,
    args: (at) => ({ base: BASE, ...args(at) }),
    ...more,
  });
}

const PARENT_COPY = (rows: readonly unknown[]): Record<string, string> =>
  Object.fromEntries(
    Object.entries(jobCopy(PARENT, { 'rows.jsonl': lines(rows) })).map(([k, v]) => [`parent/${k}`, v]),
  );

const ids = async (ran: BlockRan): Promise<unknown[]> =>
  ((await ran.read('rows.jsonl')) ?? '')
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => (JSON.parse(l) as Row)['id']);

const failed = (ran: BlockRan): readonly [number, readonly string[]] => [ran.code, ran.stderr];

describe('import-rows: a first training set (R2, R13)', () => {
  it('reads every .jsonl file of the rows folder in path order, counts each shape added and the base tokenizer’s tokens', async () => {
    const files = {
      'train/b.jsonl': lines([startRow('b1'), afterRow('b2')]),
      'train/a.jsonl': lines([callRow('a1'), bothRow('a2'), otherRow('a3')]).trimEnd(),
      'train/.DS_Store': 'not rows',
    };
    const ran = await importRows(files, (at) => ({ rows: at('train') }));
    expect(failed(ran)).toEqual([0, []]);
    expect(await ids(ran)).toEqual(['a1', 'a2', 'a3', 'b1', 'b2']);
    expect(ran.result).toEqual({
      block: 'import-rows',
      version: '1',
      given: {},
      rows: FIVE,
      tokens: FIVE_ROWS_TOKENS,
      shapes: shapes(Object.fromEntries(SHAPES.map((s) => [s, { added: 1 }]))),
    });
    expect(JSON.parse((await ran.read('manifest.json')) ?? 'null')).toEqual({
      rows: FIVE,
      tokens: FIVE_ROWS_TOKENS,
      operation: null,
      refused: 0,
      inSet: Object.fromEntries(SHAPES.map((s) => [s, 1])),
    });
  });

  it('names a target of a call and a blank text a call, and writes each row with its keys sorted, one set one digest', async () => {
    const blank = row('b1', [ask()], [text('  '), use()]);
    const ran = await importRows({ 'r.jsonl': lines([blank]) }, (at) => ({ rows: at('r.jsonl') }));
    expect(ran.result).toMatchObject({ shapes: shapes({ call: { added: 1 } }) });
    const written = JSON.parse(((await ran.read('rows.jsonl')) ?? '').trim()) as Row;
    expect(Object.keys(written)).toEqual(['id', 'messages', 'systemPrompt', 'target', 'tools']);
  });

  it('refuses what is not a set of rows, naming the position of the row and never its id', async () => {
    const noId = { ...startRow('secret-id'), id: undefined };
    const cases: readonly [string, string][] = [
      [`${lines([callRow('r1')])}{nope\n`, 'import-rows: row 2 is not a training row: not a JSON object'],
      [lines([callRow('r1'), noId]), 'import-rows: row 2 is not a training row: has no id'],
      [lines([callRow('r1'), { ...startRow('r2'), id: FIVE }]), 'import-rows: row 2 is not a training row: has no id'],
      [lines([callRow('r1'), { ...startRow('r2'), id: '' }]), 'import-rows: row 2 is not a training row: has no id'],
      [
        lines([callRow('r1'), { ...startRow('r2'), messages: 'hi' }]),
        'import-rows: row 2 is not a training row: has no messages list',
      ],
      [lines([{ ...callRow('r1'), tools: null }]), 'import-rows: row 1 is not a training row: has no tools list'],
      [
        lines([{ ...callRow('r1'), target: {} }]),
        'import-rows: row 1 is not a training row: has no target content list',
      ],
      [lines([callRow('r1'), startRow('r2'), callRow('r1')]), 'import-rows: row 3 repeats the id of row 1'],
      ['\n\n', 'import-rows: the rows hold no row'],
    ];
    const ran = await Promise.all(
      cases.map(([rows]) => importRows({ 'rows.jsonl': rows }, (at) => ({ rows: at('rows.jsonl') }))),
    );
    expect(ran.map(failed)).toEqual(cases.map(([, why]) => [1, [why]]));
    expect(ran.map((r) => r.stderr.join('\n')).join('\n')).not.toContain('secret');
    expect(ran.map((r) => r.result)).toEqual(cases.map(() => null));
  });

  it('refuses a folder with a file that is not .jsonl, a folder with no .jsonl file and a path that is not there', async () => {
    const mixed = await importRows({ 'train/a.jsonl': lines([callRow('a1')]), 'train/notes.txt': 'x' }, (at) => ({
      rows: at('train'),
    }));
    expect(failed(mixed)).toEqual([1, ['import-rows: train holds notes.txt, which is not a .jsonl file']]);
    const empty = await importRows({ 'train/.keep': '' }, (at) => ({ rows: at('train') }));
    expect(failed(empty)).toEqual([1, ['import-rows: train holds no .jsonl file']]);
    const missing = await importRows({}, (at) => ({ rows: at('train') }));
    expect(failed(missing)).toEqual([1, ['import-rows: train is not there']]);
  });

  it('refuses the arguments it does not take, a missing one, and a base with no folder or no tokenizer', async () => {
    const file = { 'r.jsonl': lines([callRow('r1')]) };
    const cases: readonly [Partial<BlockCase>, (at: (p: string) => string) => Record<string, unknown>, string][] = [
      [{}, (at) => ({ rows: at('r.jsonl'), colour: 'red' }), 'import-rows: an argument it does not take: colour'],
      [{}, () => ({}), 'import-rows: no rows argument'],
      [{}, (at) => ({ rows: at('r.jsonl'), base: undefined }), 'import-rows: no base argument'],
      [
        { models: {} },
        (at) => ({ rows: at('r.jsonl') }),
        `import-rows: the base ${BASE} has no folder among the models given`,
      ],
      [
        { models: { [BASE]: { 'config.json': '{}' } } },
        (at) => ({ rows: at('r.jsonl') }),
        `import-rows: the base ${BASE}'s folder holds no tokenizer.json`,
      ],
    ];
    const ran = await Promise.all(cases.map(([more, args]) => importRows(file, args, more)));
    expect(ran.map(failed)).toEqual(cases.map(([, , why]) => [1, [why]]));
  });

  it('refuses to count tokens without the tokenizers package, naming it', async () => {
    const ran = await importRows({ 'r.jsonl': lines([callRow('r1')]) }, (at) => ({ rows: at('r.jsonl') }), {
      fake: undefined,
    });
    expect(failed(ran)).toEqual([1, ['import-rows: the tokenizers package is not installed in this environment']]);
  });
});

describe('import-rows: a file of input/ and a place of several (R36; Answered 24 and 70)', () => {
  const ROWS = lines([callRow('r1'), startRow('r2')]);

  it('reads a file with the sha256 its listing gave, and fails `input changed: <path>` on a difference', async () => {
    const files = { 'job/input/rows-nov.jsonl': ROWS };
    const ok = await importRows(files, (at) => ({ rows: at('job/input/rows-nov.jsonl'), sha256: sha256(ROWS) }));
    expect([ok.code, ok.result?.['rows']]).toEqual([0, TWO]);
    const changed = await importRows(files, (at) => ({ rows: at('job/input/rows-nov.jsonl'), sha256: sha256('x') }));
    expect([changed.code, changed.stderr, changed.result]).toEqual([1, ['input changed: input/rows-nov.jsonl'], null]);
    const folder = await importRows(files, (at) => ({ rows: at('job/input'), sha256: sha256(ROWS) }));
    expect(failed(folder)).toEqual([1, ['import-rows: a sha256 is given with a file, and input is a folder']]);
  });

  it('joins a place’s files line by line in path order, each checked against its sha256', async () => {
    const a = lines([callRow('a1')]).trimEnd();
    const b = lines([startRow('b1'), afterRow('b2')]);
    const files = { 'job/input/a.jsonl': a, 'job/input/b.jsonl': b, 'job/input/c.jsonl': 'unlisted' };
    const place = (list: readonly { path: string; sha256: string }[]): Record<string, string> => ({
      'space/place.json': JSON.stringify({ files: list }),
    });
    const args = (at: (p: string) => string): Record<string, unknown> => ({
      rows: at('job/input'),
      place: at('space/place.json'),
    });
    const listed = [
      { path: 'input/b.jsonl', sha256: sha256(b) },
      { path: 'input/a.jsonl', sha256: sha256(a) },
    ];
    const ran = await importRows({ ...files, ...place(listed) }, args);
    expect([ran.code, ran.stderr, ran.result?.['rows']]).toEqual([0, [], THREE]);
    expect(await ids(ran)).toEqual(['a1', 'b1', 'b2']);
    const stale = [{ path: 'input/b.jsonl', sha256: sha256('other') }, ...listed.slice(1)];
    const changed = await importRows({ ...files, ...place(stale) }, args);
    expect(failed(changed)).toEqual([1, ['input changed: input/b.jsonl']]);
    const gone = [...listed, { path: 'input/d.jsonl', sha256: sha256('d') }];
    const missing = await importRows({ ...files, ...place(gone) }, args);
    expect(failed(missing)).toEqual([1, ['input changed: input/d.jsonl']]);
  });

  it('refuses a place that is not a list of files of input/, with a sha256 beside it, or with a file for rows', async () => {
    const file = { 'job/input/a.jsonl': ROWS };
    const hash = sha256(ROWS);
    const entry = (path: string): string => JSON.stringify({ files: [{ path, sha256: hash }] });
    const bad: readonly [string, string][] = [
      ['{"files": []}', 'import-rows: the place names no file'],
      [entry('train/a.jsonl'), 'import-rows: the place names train/a.jsonl, which is not a file of input/'],
      [entry('input/../a.jsonl'), 'import-rows: the place names input/../a.jsonl, which is not a file of input/'],
      [entry('input'), 'import-rows: the place names input, which is not a file of input/'],
      ['[1]', 'import-rows: the place is not {"files": [{"path", "sha256"}]}'],
      [
        `{"files": [{"path": 1, "sha256": "${hash}"}]}`,
        'import-rows: the place is not {"files": [{"path", "sha256"}]}',
      ],
      [
        '{"files": [{"path": "input/a.jsonl", "sha256": 7}]}',
        'import-rows: the place is not {"files": [{"path", "sha256"}]}',
      ],
    ];
    const ran = await Promise.all(
      bad.map(([place]) =>
        importRows({ ...file, 'p.json': place }, (at) => ({ rows: at('job/input'), place: at('p.json') })),
      ),
    );
    expect(ran.map(failed)).toEqual(bad.map(([, why]) => [1, [why]]));
    const both = await importRows({ ...file, 'p.json': '{"files": []}' }, (at) => ({
      rows: at('job/input'),
      place: at('p.json'),
      sha256: hash,
    }));
    expect(failed(both)).toEqual([1, ['import-rows: a place and a sha256 are not given together']]);
    const single = await importRows({ ...file, 'p.json': '{"files": []}' }, (at) => ({
      rows: at('job/input/a.jsonl'),
      place: at('p.json'),
    }));
    expect(failed(single)).toEqual([1, ['import-rows: a place is given with a folder, and a.jsonl is a file']]);
  });
});

describe('import-rows: a change on a parent set (R13)', () => {
  const PARENT_ROWS = [callRow('c1'), startRow('s1'), afterRow('f1'), callRow('c2'), startRow('s2')];
  const FILE = 'rows/iteration-3-1.jsonl';
  /** One change of the parent: the curator's `file` (rows, or ids for a removal), its refusals when given. */
  const change = (operation: string, file: string, refusals: string | null = null, name = FILE): Promise<BlockRan> =>
    importRows(
      { ...PARENT_COPY(PARENT_ROWS), [name]: file, ...(refusals === null ? {} : { 'reviews/r.txt': refusals }) },
      (at) => ({
        rows: at(name),
        parent: at('parent'),
        operation,
        ...(refusals === null ? {} : { refusals: at('reviews/r.txt') }),
      }),
    );

  it('add-rows appends the new rows after the parent’s, counting the shapes added and naming the parent in given', async () => {
    const ran = await change('add-rows', lines([callRow('c3'), bothRow('t1')]));
    expect(failed(ran)).toEqual([0, []]);
    expect(await ids(ran)).toEqual(['c1', 's1', 'f1', 'c2', 's2', 'c3', 't1']);
    expect(ran.result).toMatchObject({
      given: { parent: PARENT },
      rows: SEVEN,
      shapes: shapes({ call: { added: 1 }, 'text-and-call': { added: 1 } }),
    });
  });

  it('add-rows refuses a row whose id the parent has, and leaves out the rows the reviewer refused, by position', async () => {
    const dup = await change('add-rows', lines([callRow('c3'), callRow('c2')]));
    expect(failed(dup)).toEqual([1, ['import-rows: row 2 of the file has the id of a row of the parent set']]);
    const four = lines([callRow('n1'), callRow('n2'), startRow('n3'), startRow('n4')]);
    const ran = await change('add-rows', four, '2 calls a tool the row does not offer\n4 answers before calling\n');
    expect(await ids(ran)).toEqual(['c1', 's1', 'f1', 'c2', 's2', 'n1', 'n3']);
    expect(ran.result).toMatchObject({
      rows: SEVEN,
      shapes: shapes({ call: { added: 1 }, 'answer-at-start': { added: 1 } }),
    });
    expect(JSON.parse((await ran.read('manifest.json')) ?? 'null')).toMatchObject({
      refused: TWO,
      operation: 'add-rows',
    });
  });

  it('remove-rows takes the ids of a file, one a line, out of the parent, counting the shapes removed', async () => {
    const txt = 'rows/iteration-3-1.txt';
    const ran = await change('remove-rows', 'c1\n\nf1\n', null, txt);
    expect(failed(ran)).toEqual([0, []]);
    expect(await ids(ran)).toEqual(['s1', 'c2', 's2']);
    expect(ran.result).toMatchObject({
      rows: THREE,
      shapes: shapes({ call: { removed: 1 }, 'answer-after-result': { removed: 1 } }),
    });
    const unknown = await change('remove-rows', 'c1\nsecret-unknown\n', null, txt);
    expect(failed(unknown)).toEqual([1, ['import-rows: line 2 names no row of the parent set']]);
    const again = await change('remove-rows', 'c1\ns1\nc1\n', null, txt);
    expect(failed(again)).toEqual([1, ['import-rows: line 3 repeats line 1']]);
    const empty = await change('remove-rows', '\n', null, txt);
    expect(failed(empty)).toEqual([1, ['import-rows: the file names no id']]);
  });

  it('replace-rows puts each row in the place of the parent’s of its id, counting both shapes when they differ', async () => {
    const ran = await change('replace-rows', lines([callRow('c2', 'where is order 9'), startRow('c1')]));
    expect(failed(ran)).toEqual([0, []]);
    expect(await ids(ran)).toEqual(['c1', 's1', 'f1', 'c2', 's2']);
    const first = ((await ran.read('rows.jsonl')) ?? '').split('\n')[0] ?? '';
    expect(JSON.parse(first)).toEqual(JSON.parse(JSON.stringify(startRow('c1'))));
    // c2 stays a call (replaced in one shape); c1 was a call and is now an answer at the start (replaced in both).
    expect(ran.result).toMatchObject({
      rows: FIVE,
      shapes: shapes({ call: { replaced: TWO }, 'answer-at-start': { replaced: 1 } }),
    });
    const unknown = await change('replace-rows', lines([callRow('zzz')]));
    expect(failed(unknown)).toEqual([1, ['import-rows: row 1 of the file names no row of the parent set']]);
  });

  it('refuses an operation with no parent, a parent with no operation, an operation it has not, and refusals it cannot use', async () => {
    const one = { 'r.jsonl': lines([callRow('n1')]), 'rv.txt': '1 no\n' };
    const lone = await importRows(one, (at) => ({ rows: at('r.jsonl'), operation: 'add-rows' }));
    expect(failed(lone)).toEqual([1, ['import-rows: add-rows needs a parent set']]);
    const withParent = { ...one, ...PARENT_COPY(PARENT_ROWS) };
    const noOp = await importRows(withParent, (at) => ({ rows: at('r.jsonl'), parent: at('parent') }));
    expect(failed(noOp)).toEqual([1, ['import-rows: a parent set needs an operation']]);
    const other = await importRows(withParent, (at) => ({
      rows: at('r.jsonl'),
      parent: at('parent'),
      operation: 'rotate-rows',
    }));
    expect(failed(other)).toEqual([
      1,
      ['import-rows: rotate-rows is not an operation: add-rows, remove-rows or replace-rows'],
    ]);
    const unusable = ['import-rows: refusals are given with add-rows or replace-rows on a parent set'];
    const first = await importRows(one, (at) => ({ rows: at('r.jsonl'), refusals: at('rv.txt') }));
    expect(failed(first)).toEqual([1, unusable]);
    const removal = await importRows(withParent, (at) => ({
      rows: at('r.jsonl'),
      parent: at('parent'),
      operation: 'remove-rows',
      refusals: at('rv.txt'),
    }));
    expect(failed(removal)).toEqual([1, unusable]);
  });

  it('refuses refusals that are not a position and a reason, name a row the file lacks, or name one twice', async () => {
    const cases: readonly [string, string][] = [
      ['seven\n', 'import-rows: refusals line 1 is not "<position> <reason>"'],
      ['one no\n', 'import-rows: refusals line 1 is not "<position> <reason>"'],
      ['-1 no\n', 'import-rows: refusals line 1 is not "<position> <reason>"'],
      ['1\n', 'import-rows: refusals line 1 is not "<position> <reason>"'],
      ['1 ok\n3 no\n', 'import-rows: refusals line 2 names row 3, and the file holds 2'],
      ['0 no\n', 'import-rows: refusals line 1 names row 0, and the file holds 2'],
      ['2 no\n\n2 again\n', 'import-rows: refusals line 3 repeats row 2'],
    ];
    const two = lines([callRow('n1'), callRow('n2')]);
    const ran = await Promise.all(cases.map(([refusals]) => change('add-rows', two, refusals)));
    expect(ran.map(failed)).toEqual(cases.map(([, why]) => [1, [why]]));
    const empty = await change('add-rows', two, '');
    expect([empty.code, empty.result?.['rows']]).toEqual([0, SEVEN]);
  });
});

describe('export-rows: a working copy for the curator (R14; Answered 56)', () => {
  const ROWS = lines([callRow('c1'), startRow('s1')]);
  const exportRows = (rows = ROWS, more: Record<string, unknown> = {}): Promise<BlockRan> =>
    runBlock('export-rows', {
      files: Object.fromEntries(
        Object.entries(jobCopy(PARENT, { 'rows.jsonl': rows })).map(([k, v]) => [`set/${k}`, v]),
      ),
      args: (at, out) => ({ set: at('set'), out: out('working/iteration-3'), ...more }),
    });

  it('writes the set’s rows, whole, as rows.jsonl inside the write path, a folder, and counts them', async () => {
    const ran = await exportRows();
    expect(failed(ran)).toEqual([0, []]);
    // A write path is a folder: the daemon's collect refuses one the block left as a file (resource-scheduler R29).
    expect((await stat(join(ran.out, 'working/iteration-3'))).isDirectory()).toBe(true);
    expect(await ran.read('working/iteration-3/rows.jsonl')).toBe(ROWS);
    expect(ran.result).toEqual({ block: 'export-rows', version: '1', given: { set: PARENT }, rows: TWO });
  });

  it('takes a set of 268,435,456 bytes and refuses one over, a missing out and an argument it does not take', async () => {
    const at = await exportRows('x'.repeat(BYTES_AT));
    expect([at.code, at.result?.['rows']]).toEqual([0, 1]);
    const over = await exportRows('x'.repeat(BYTES_OVER));
    expect(failed(over)).toEqual([
      1,
      [`export-rows: the set is ${String(BYTES_OVER)} bytes, over the ${String(BYTES_AT)} a working copy may be`],
    ]);
    const extra = await exportRows(ROWS, { colour: 'red' });
    expect(failed(extra)).toEqual([1, ['export-rows: an argument it does not take: colour']]);
    const blanks = await exportRows(`\n${ROWS}\n\n`);
    expect([blanks.code, blanks.result?.['rows']]).toEqual([0, TWO]);
    const noRows = await runBlock('export-rows', {
      files: { 'set/job.json': JSON.stringify({ job: PARENT }) },
      args: (at, out) => ({ set: at('set'), out: out('w') }),
    });
    expect(failed(noRows)).toEqual([1, ['export-rows: the set holds no rows.jsonl']]);
    const noOut = await runBlock('export-rows', {
      files: Object.fromEntries(
        Object.entries(jobCopy(PARENT, { 'rows.jsonl': ROWS })).map(([k, v]) => [`set/${k}`, v]),
      ),
      args: (at) => ({ set: at('set') }),
    });
    expect(failed(noOut)).toEqual([1, ['export-rows: no out argument']]);
  });
});

describe('a block that was built', () => {
  it('names its job in out/job.json first and reports the size of the process', async () => {
    const ran = await importRows({ 'r.jsonl': lines([callRow('r1')]) }, (at) => ({ rows: at('r.jsonl') }));
    expect(JSON.parse((await ran.read('job.json')) ?? 'null')).toEqual({ job: JOB });
    expect(ran.peakGiB).toBeGreaterThan(0);
  });
});
