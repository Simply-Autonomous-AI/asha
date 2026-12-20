// R14 of docs/plans/archive/model-ladder.md: the record an eval that qualifies a rung writes, through one shared writer — its
// fields, its three listings, and its refusals (A14).

import { cp, link, mkdir, mkdtemp, readFile, rm, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { entryIdentity } from '../../src/daemon/definitions/ladders.js';
import { parseCatalogueEntry } from '../../src/daemon/definitions/index.js';
import {
  EvalRecordInvalid,
  EvalRecordRefused,
  evalListings,
  parseEvalDescription,
  parseEvalRecord,
  sha256Hex,
  writeEvalRecord,
  type EvalRecordProps,
  type EvalRun,
} from '../../src/shared/eval-record.js';

const FIXTURE = resolve(import.meta.dirname, '..', 'fixtures', 'ladders');
const COMMIT = 'c'.repeat(40);
const RAN_AT = new Date('2026-11-25T00:00:00.000Z');
const VERSION_LINE = 'version: 0.7.0 (build 11669, commit 620d2225c)';

const roots: string[] = [];
afterEach(async () => {
  for (const dir of roots.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** A copy of the fixture tree in a new temporary folder. */
async function fixtureRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'eval-record-'));
  roots.push(root);
  await cp(FIXTURE, root, { recursive: true });
  return root;
}

/** The fixture eval's 5 cases × 3 repeats, every run passing but those `failing` names as `<case>:<repeat>`. */
function runs(failing: readonly string[] = []): EvalRun[] {
  return Array.from({ length: 15 }, (_, i) => {
    const c = `case-${String(Math.floor(i / 3) + 1)}`;
    const repeat = (i % 3) + 1;
    return { case: c, repeat, passed: !failing.includes(`${c}:${String(repeat)}`), ms: 1000 + i };
  });
}

/** The writer's props for `small-model` from `root`, a clean tree unless `over` says otherwise. */
async function props(root: string, over: Partial<EvalRecordProps> = {}): Promise<EvalRecordProps> {
  const file = join(root, 'catalogue', 'small-model.json');
  const entry = parseCatalogueEntry(JSON.parse(await readFile(file, 'utf8')), file);
  return {
    root,
    evalPath: 'evals/coding-team',
    entry: await entryIdentity({ file, entry }),
    llamaServer: VERSION_LINE,
    machine: { memoryGiB: 512, colimaGiB: 64 },
    tree: { commit: COMMIT, dirty: false },
    allowDirty: false,
    ranAt: RAN_AT,
    runs: runs(),
    ...over,
  };
}

/** What `fn` threw, so a test compares its class and its whole message (toStrictEqual), not its message alone. */
function thrown(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error('it did not throw');
}

/** The three listings of the fixture eval as the tree is now. */
async function listings(root: string): Promise<Awaited<ReturnType<typeof evalListings>>> {
  const file = join(root, 'evals', 'coding-team', 'eval.json');
  const description = parseEvalDescription(JSON.parse(await readFile(file, 'utf8')), file);
  return evalListings(root, 'evals/coding-team', description, (p) => new Error(p));
}

describe('the eval record (R14)', () => {
  it('writes every field R14 lists, read from the entry and the eval, 15/15 for 5 cases and 3 repeats', async () => {
    const root = await fixtureRoot();
    const given = await props(root);
    const { file, record } = await writeEvalRecord(given);
    expect(file).toBe(join(root, 'evals', 'coding-team', 'results', 'small-model.json'));
    const entryBytes = await readFile(join(root, 'catalogue', 'small-model.json'));
    expect(record).toEqual({
      entry: {
        id: 'small-model',
        repo: 'fixture/small-model',
        revision: `${'0'.repeat(39)}1`,
        sha256: sha256Hex(entryBytes),
        treeDigest: expect.stringMatching(/^sha256-[0-9a-f]{64}$/) as unknown,
      },
      llamaServer: VERSION_LINE,
      machine: { memoryGiB: 512, colimaGiB: 64 },
      ...(await listings(root)),
      cases: 5,
      repeats: 3,
      commit: COMMIT,
      dirty: false,
      ranAt: '2026-11-25T00:00:00.000Z',
      passed: '15/15',
      runs: given.runs,
    });
    // The file is the record, and it parses back as itself.
    const written = JSON.parse(await readFile(file, 'utf8')) as unknown;
    expect(written).toEqual(record);
    expect(parseEvalRecord(written, file)).toEqual(record);
  });

  it('counts the runs that passed over cases × repeats', async () => {
    const root = await fixtureRoot();
    const { record } = await writeEvalRecord(await props(root, { runs: runs(['case-2:3']) }));
    expect(record.passed).toBe('14/15');
  });

  it('changes each listing when one of its files changes by one byte, and none when a result changes', async () => {
    const root = await fixtureRoot();
    const before = await listings(root);
    await writeFile(join(root, 'evals', 'coding-team', 'results-note.txt'), 'x');
    const withCase = await listings(root);
    expect(withCase.evalSha256).not.toBe(before.evalSha256);
    expect(withCase.recipesSha256).toBe(before.recipesSha256);
    expect(withCase.inputsSha256).toBe(before.inputsSha256);

    const root2 = await fixtureRoot();
    const base = await listings(root2);
    const caseFile = join(root2, 'evals', 'coding-team', 'cases', 'case-1.json');
    await writeFile(caseFile, `${await readFile(caseFile, 'utf8')} `);
    expect((await listings(root2)).evalSha256).not.toBe(base.evalSha256);

    const root3 = await fixtureRoot();
    const base3 = await listings(root3);
    const recipe = join(root3, 'recipes', 'coder.json');
    await writeFile(recipe, `${await readFile(recipe, 'utf8')} `);
    const after3 = await listings(root3);
    expect(after3.recipesSha256).not.toBe(base3.recipesSha256);
    expect(after3.evalSha256).toBe(base3.evalSha256);

    const root4 = await fixtureRoot();
    const base4 = await listings(root4);
    const input = join(root4, 'inputs', 'coding', 'pack.txt');
    await writeFile(input, `${await readFile(input, 'utf8')}x`);
    const after4 = await listings(root4);
    expect(after4.inputsSha256).not.toBe(base4.inputsSha256);
    expect(after4.evalSha256).toBe(base4.evalSha256);
    expect(after4.recipesSha256).toBe(base4.recipesSha256);

    const root5 = await fixtureRoot();
    await writeEvalRecord(await props(root5));
    const base5 = await listings(root5);
    await writeFile(join(root5, 'evals', 'coding-team', 'results', 'small-model.json'), '{}');
    await writeFile(join(root5, 'evals', 'coding-team', 'results', 'other.json'), '{}');
    expect(await listings(root5)).toEqual(base5);
  });

  it('lists no file for an eval that names no inputs, the sha256 of the empty listing', async () => {
    const root = await fixtureRoot();
    await writeFile(
      join(root, 'evals', 'coding-team', 'eval.json'),
      JSON.stringify({ recipes: ['recipes/coder.json'], cases: 5, repeats: 3 }),
    );
    expect((await listings(root)).inputsSha256).toBe(sha256Hex(''));
  });

  it('refuses an inputs folder that does not exist, or is a file, naming it, and writes nothing', async () => {
    const root = await fixtureRoot();
    const description = join(root, 'evals', 'coding-team', 'eval.json');
    await writeFile(
      description,
      JSON.stringify({ recipes: ['recipes/coder.json'], cases: 5, repeats: 3, inputs: ['inputs/gone'] }),
    );
    await expect(writeEvalRecord(await props(root))).rejects.toStrictEqual(
      new EvalRecordRefused('inputs folder inputs/gone does not exist'),
    );
    await writeFile(
      description,
      JSON.stringify({ recipes: ['recipes/coder.json'], cases: 5, repeats: 3, inputs: ['inputs/coding/pack.txt'] }),
    );
    await expect(writeEvalRecord(await props(root))).rejects.toStrictEqual(
      new EvalRecordRefused('inputs folder inputs/coding/pack.txt is not a folder'),
    );
    await expect(readdir(join(root, 'evals', 'coding-team'))).resolves.not.toContain('results');
  });

  it('refuses a dirty tree without --allow-dirty, writing nothing; with it, writes dirty: true', async () => {
    const root = await fixtureRoot();
    await expect(writeEvalRecord(await props(root, { tree: { commit: COMMIT, dirty: true } }))).rejects.toThrow(
      new EvalRecordRefused(
        'the tree is dirty: evals/coding-team/results/small-model.json is written only from a clean tree, or with --allow-dirty',
      ),
    );
    await expect(readdir(join(root, 'evals', 'coding-team'))).resolves.not.toContain('results');
    const { record } = await writeEvalRecord(
      await props(root, { tree: { commit: COMMIT, dirty: true }, allowDirty: true }),
    );
    expect(record.dirty).toBe(true);
  });

  // The short review's R1-DESIGN-001: a failed case and its passing retry, both recorded, must not read as 15/15.
  it.each([
    [
      'a retried case recorded twice, the failure and its passing retry',
      [...runs(['case-2:2']), { case: 'case-2', repeat: 2, passed: true, ms: 9 }],
      'runs[15] is case "case-2" repeat 2 a second time',
    ],
    ['a run missing', runs().slice(1), 'runs hold 14 runs, not 5 cases × 3 repeats'],
    [
      'a repeat beyond repeats',
      [...runs().slice(0, 14), { case: 'case-5', repeat: 4, passed: true, ms: 9 }],
      'runs[14].repeat 4 is more than repeats 3',
    ],
    [
      'a sixth case in place of a run of the fifth',
      [...runs().slice(0, 14), { case: 'case-6', repeat: 3, passed: true, ms: 9 }],
      'runs name 6 cases, not 5',
    ],
  ])('refuses runs that are not each case repeat once: %s, and writes nothing', async (_, given, problem) => {
    const root = await fixtureRoot();
    await expect(writeEvalRecord(await props(root, { runs: given }))).rejects.toStrictEqual(
      new EvalRecordRefused(problem),
    );
    await expect(readdir(join(root, 'evals', 'coding-team'))).resolves.not.toContain('results');
  });

  it('refuses to read a record whose runs are not each case repeat once, or whose passed is not its runs', async () => {
    const root = await fixtureRoot();
    const { record } = await writeEvalRecord(await props(root, { runs: runs(['case-2:2']) }));
    expect(parseEvalRecord(JSON.parse(JSON.stringify(record)), 'r.json')).toEqual(record);
    const retried = { ...record, runs: [...record.runs, { case: 'case-2', repeat: 2, passed: true, ms: 9 }] };
    expect(thrown(() => parseEvalRecord({ ...retried, passed: '15/15' }, 'r.json'))).toStrictEqual(
      new EvalRecordInvalid('r.json', 'runs[15] is case "case-2" repeat 2 a second time'),
    );
    expect(thrown(() => parseEvalRecord({ ...record, passed: '15/15' }, 'r.json'))).toStrictEqual(
      new EvalRecordInvalid('r.json', 'passed "15/15" is not its runs\' 14/15'),
    );
    expect(
      thrown(() => parseEvalRecord({ ...record, runs: record.runs.slice(0, 14), passed: '14/14' }, 'r.json')),
    ).toStrictEqual(new EvalRecordInvalid('r.json', 'runs hold 14 runs, not 5 cases × 3 repeats'));
  });

  // The short review's R1-SEM-003: every refusal of the parser, each field malformed alone in a record that reads.
  it('refuses a record with a field missing or malformed, naming it', async () => {
    const root = await fixtureRoot();
    const { record } = await writeEvalRecord(await props(root));
    const good = JSON.parse(JSON.stringify(record)) as Record<string, unknown>;
    const run0 = (over: Record<string, unknown>): unknown[] => [
      { ...record.runs[0], ...over },
      ...record.runs.slice(1),
    ];
    const cases: [string, unknown, string][] = [
      ['a list', [], 'top level must be an object'],
      ['no entry', Object.fromEntries(Object.entries(good).filter(([key]) => key !== 'entry')), 'missing field entry'],
      ['an unknown field', { ...good, more: 1 }, 'unknown field more'],
      ['entry not an object', { ...good, entry: 'small-model' }, 'entry must be an object'],
      ['entry with an unknown field', { ...good, entry: { ...record.entry, more: 1 } }, 'unknown field entry.more'],
      ['entry.id empty', { ...good, entry: { ...record.entry, id: '' } }, 'entry.id must be a non-empty string'],
      [
        'entry.repo a number',
        { ...good, entry: { ...record.entry, repo: 1 } },
        'entry.repo must be a non-empty string',
      ],
      [
        'entry.revision a branch',
        { ...good, entry: { ...record.entry, revision: 'main' } },
        'entry.revision "main" does not match /^[0-9a-f]{40}$/',
      ],
      [
        'entry.sha256 upper-case',
        { ...good, entry: { ...record.entry, sha256: 'A'.repeat(64) } },
        `entry.sha256 "${'A'.repeat(64)}" does not match /^[0-9a-f]{64}$/`,
      ],
      [
        'entry.treeDigest with no sha256- prefix',
        { ...good, entry: { ...record.entry, treeDigest: 'a'.repeat(64) } },
        `entry.treeDigest "${'a'.repeat(64)}" does not match /^sha256-[0-9a-f]{64}$/`,
      ],
      ['llamaServer empty', { ...good, llamaServer: '' }, 'llamaServer must be a non-empty string'],
      ['machine not an object', { ...good, machine: 512 }, 'machine must be an object'],
      ['machine.colimaGiB missing', { ...good, machine: { memoryGiB: 512 } }, 'missing field machine.colimaGiB'],
      [
        'machine.memoryGiB negative',
        { ...good, machine: { memoryGiB: -1, colimaGiB: 64 } },
        'machine.memoryGiB must be a number of GiB',
      ],
      [
        'machine.colimaGiB a string',
        { ...good, machine: { memoryGiB: 512, colimaGiB: '64' } },
        'machine.colimaGiB must be a number of GiB',
      ],
      ['evalSha256 short', { ...good, evalSha256: 'abc' }, 'evalSha256 "abc" does not match /^[0-9a-f]{64}$/'],
      ['recipesSha256 short', { ...good, recipesSha256: 'abc' }, 'recipesSha256 "abc" does not match /^[0-9a-f]{64}$/'],
      ['inputsSha256 short', { ...good, inputsSha256: 'abc' }, 'inputsSha256 "abc" does not match /^[0-9a-f]{64}$/'],
      ['cases 0', { ...good, cases: 0 }, 'cases must be a positive integer'],
      ['repeats 1.5', { ...good, repeats: 1.5 }, 'repeats must be a positive integer'],
      ['commit a branch', { ...good, commit: 'main' }, 'commit "main" does not match /^[0-9a-f]{40}$/'],
      ['dirty a string', { ...good, dirty: 'no' }, 'dirty must be true or false'],
      ['ranAt empty', { ...good, ranAt: '' }, 'ranAt must be a non-empty string'],
      ['passed with no slash', { ...good, passed: '15' }, 'passed "15" does not match /^(\\d+)\\/(\\d+)$/'],
      ['runs not a list', { ...good, runs: {} }, 'runs must be a list'],
      ['runs[0] not an object', { ...good, runs: [1, ...record.runs.slice(1)] }, 'runs[0] must be an object'],
      ['runs[0] with an unknown field', { ...good, runs: run0({ more: 1 }) }, 'unknown field runs[0].more'],
      ['runs[0].passed a string', { ...good, runs: run0({ passed: 'yes' }) }, 'runs[0].passed must be true or false'],
      ['runs[0].ms negative', { ...good, runs: run0({ ms: -1 }) }, 'runs[0].ms must be a whole number'],
      ['runs[0].ms a fraction', { ...good, runs: run0({ ms: 1.5 }) }, 'runs[0].ms must be a whole number'],
      ['runs[0].case empty', { ...good, runs: run0({ case: '' }) }, 'runs[0].case must be a non-empty string'],
      ['runs[0].repeat 0', { ...good, runs: run0({ repeat: 0 }) }, 'runs[0].repeat must be a positive integer'],
    ];
    expect(cases.map(([what, raw]) => [what, thrown(() => parseEvalRecord(raw, 'r.json'))])).toStrictEqual(
      cases.map(([what, , problem]) => [what, new EvalRecordInvalid('r.json', problem)]),
    );
  });

  it('refuses an eval.json with a field missing or malformed, naming it', () => {
    const cases: [unknown, string][] = [
      [[], 'top level must be an object'],
      [{ recipes: [], cases: 0, repeats: 3 }, 'cases must be a positive integer'],
      [{ recipes: [], cases: 5, repeats: 1.5 }, 'repeats must be a positive integer'],
      [{ cases: 5, repeats: 3 }, 'missing field recipes'],
      [{ recipes: [], cases: 5, repeats: 3, more: 1 }, 'unknown field more'],
      [{ recipes: [''], cases: 5, repeats: 3 }, "recipes must be a list of paths from the ladder's root"],
      [
        { recipes: 'recipes/coder.json', cases: 5, repeats: 3 },
        "recipes must be a list of paths from the ladder's root",
      ],
      [{ recipes: [], cases: 5, repeats: 3, inputs: [1] }, "inputs must be a list of paths from the ladder's root"],
    ];
    expect(cases.map(([raw]) => thrown(() => parseEvalDescription(raw, 'e.json')))).toStrictEqual(
      cases.map(([, problem]) => new EvalRecordInvalid('e.json', problem)),
    );
  });

  // The short review's R1-DESIGN-005 (PRINCIPLES §13): the record is written beside itself and renamed into place, so
  // an interrupted write never leaves a half record at results/<model>.json; a link to the old file keeps the old bytes.
  it('writes the record to a run-unique path and renames it into place, leaving nothing else', async () => {
    const root = await fixtureRoot();
    const { file } = await writeEvalRecord(await props(root));
    const before = await readFile(file, 'utf8');
    const kept = join(root, 'kept.json');
    await link(file, kept);
    const { record } = await writeEvalRecord(await props(root, { runs: runs(['case-2:3']) }));
    expect(record.passed).toBe('14/15');
    expect(await readFile(kept, 'utf8')).toBe(before);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(record);
    expect(await readdir(join(root, 'evals', 'coding-team', 'results'))).toEqual(['small-model.json']);
  });

  it('removes its run-unique file when the rename fails, rejecting with the rename error', async () => {
    const root = await fixtureRoot();
    const results = join(root, 'evals', 'coding-team', 'results');
    // A folder holding a file where the record goes: the rename of a file over it fails.
    await mkdir(join(results, 'small-model.json', 'inside'), { recursive: true });
    await expect(writeEvalRecord(await props(root))).rejects.toMatchObject({ code: 'EISDIR', syscall: 'rename' });
    expect(await readdir(results)).toEqual(['small-model.json']);
  });

  // The short review's R1-DESIGN-006: a recipe eval.json names that is gone is refused naming it, not a raw ENOENT.
  it('refuses a recipe eval.json names that does not exist, or is a folder, naming it, and writes nothing', async () => {
    const root = await fixtureRoot();
    await writeFile(
      join(root, 'evals', 'coding-team', 'eval.json'),
      JSON.stringify({ recipes: ['recipes/coder.json', 'recipes/gone.json'], cases: 5, repeats: 3 }),
    );
    await expect(writeEvalRecord(await props(root))).rejects.toStrictEqual(
      new EvalRecordRefused('recipe file recipes/gone.json does not exist'),
    );
    await writeFile(
      join(root, 'evals', 'coding-team', 'eval.json'),
      JSON.stringify({ recipes: ['recipes'], cases: 5, repeats: 3 }),
    );
    await expect(writeEvalRecord(await props(root))).rejects.toStrictEqual(
      new EvalRecordRefused('recipe file recipes is not a file'),
    );
    await expect(readdir(join(root, 'evals', 'coding-team'))).resolves.not.toContain('results');
  });

  // Round 2's R2-DESIGN-002: the writer refuses a run the parser would refuse, so it never writes a record it cannot read.
  it.each([
    ['repeat 0', { repeat: 0 }, 'runs[0].repeat must be a positive integer'],
    ['repeat 1.5', { repeat: 1.5 }, 'runs[0].repeat must be a positive integer'],
    ['ms negative', { ms: -1 }, 'runs[0].ms must be a whole number'],
    ['case empty', { case: '' }, 'runs[0].case must be a non-empty string'],
    ['passed a string', { passed: 'yes' }, 'runs[0].passed must be true or false'],
  ])('refuses a run whose fields do not read: %s, and writes nothing', async (_, over, problem) => {
    const root = await fixtureRoot();
    const given = [{ ...runs()[0], ...over } as EvalRun, ...runs().slice(1)];
    await expect(writeEvalRecord(await props(root, { runs: given }))).rejects.toStrictEqual(
      new EvalRecordRefused(problem),
    );
    await expect(readdir(join(root, 'evals', 'coding-team'))).resolves.not.toContain('results');
  });
});
