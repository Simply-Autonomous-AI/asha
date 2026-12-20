// R14a of docs/plans/archive/model-ladder.md (the owner's answer (a) to `coding-team-requalify-after-change`, 2026-11-29):
// the record of a re-qualification check — every case of the eval once, after a team change — written through R14's
// writer to `<eval>/results/checks/<model>.json`, passing or not, bound to the tree's three listings (A14a).

import { cp, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { entryIdentity } from '../../src/daemon/definitions/ladders.js';
import { parseCatalogueEntry } from '../../src/daemon/definitions/index.js';
import { checkRecordPath, writeCheckRecord } from '../../src/shared/eval-check-record.js';
import {
  EvalRecordRefused,
  evalListings,
  parseEvalDescription,
  parseEvalRecord,
  type EvalRecordProps,
  type EvalRun,
} from '../../src/shared/eval-record.js';

const FIXTURE = resolve(import.meta.dirname, '..', 'fixtures', 'ladders');
const VERSION_LINE = 'version: 0.7.0 (build 11669, commit 620d2225c)';
const CHECK = 'evals/coding-team/results/checks/small-model.json';

const roots: string[] = [];
afterEach(async () => {
  for (const dir of roots.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** A copy of the fixture tree in a new temporary folder. */
async function fixtureRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'eval-check-record-'));
  roots.push(root);
  await cp(FIXTURE, root, { recursive: true });
  return root;
}

/** The fixture eval's five cases once each, every one passing but the first `failing`. */
function checkRuns(failing = 0): EvalRun[] {
  return Array.from({ length: 5 }, (_, i) => ({
    case: `case-${String(i + 1)}`,
    repeat: 1,
    passed: i >= failing,
    ms: 2000 + i,
  }));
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
    tree: { commit: 'c'.repeat(40), dirty: false },
    allowDirty: false,
    ranAt: new Date('2026-11-30T01:02:03.000Z'),
    runs: checkRuns(),
    ...over,
  };
}

describe('a check record (R14a, A14a)', () => {
  it('names its path under the eval results/checks/', () => {
    expect(checkRecordPath('evals/coding-team', 'small-model')).toBe(CHECK);
  });

  it.each([
    [0, '5/5'],
    [1, '4/5'],
    [5, '0/5'],
  ])('writes every case once with %i failing, passed %s, the tree listings and repeats 1', async (failing, passed) => {
    const root = await fixtureRoot();
    const p = await props(root, { runs: checkRuns(failing) });
    const written = await writeCheckRecord(p);
    expect(written.file).toBe(join(root, CHECK));
    const description = parseEvalDescription(
      JSON.parse(await readFile(join(root, 'evals/coding-team/eval.json'), 'utf8')),
      'eval.json',
    );
    const listings = await evalListings(root, 'evals/coding-team', description, (m) => new Error(m));
    const expected = {
      entry: p.entry,
      llamaServer: VERSION_LINE,
      machine: { memoryGiB: 512, colimaGiB: 64 },
      ...listings,
      cases: 5,
      repeats: 1,
      commit: 'c'.repeat(40),
      dirty: false,
      ranAt: '2026-11-30T01:02:03.000Z',
      passed,
      runs: checkRuns(failing),
    };
    expect(written.record).toEqual(expected);
    expect(parseEvalRecord(JSON.parse(await readFile(join(root, CHECK), 'utf8')), CHECK)).toEqual(expected);
    // Renamed into place: nothing partial is left beside it.
    expect(await readdir(join(root, 'evals/coding-team/results/checks'))).toEqual(['small-model.json']);
  });

  it.each([
    [
      'a second repeat',
      [...checkRuns(), { case: 'case-1', repeat: 2, passed: true, ms: 1 }],
      'runs[5].repeat 2 is more than repeats 1',
    ],
    ['a case missing', checkRuns().slice(0, 4), 'runs name 4 cases, not 5'],
    [
      'the 15 runs of a qualification',
      Array.from({ length: 15 }, (_, i) => ({
        case: `case-${String(Math.floor(i / 3) + 1)}`,
        repeat: (i % 3) + 1,
        passed: true,
        ms: 1,
      })),
      'runs[1].repeat 2 is more than repeats 1',
    ],
  ])('refuses %s, writing nothing', async (_, runs, problem) => {
    const root = await fixtureRoot();
    await expect(writeCheckRecord(await props(root, { runs }))).rejects.toStrictEqual(new EvalRecordRefused(problem));
    await expect(readdir(join(root, 'evals/coding-team/results'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses a dirty tree without allowDirty, naming its path, and writes dirty: true with it', async () => {
    const root = await fixtureRoot();
    await expect(
      writeCheckRecord(await props(root, { tree: { commit: 'c'.repeat(40), dirty: true } })),
    ).rejects.toStrictEqual(
      new EvalRecordRefused(`the tree is dirty: ${CHECK} is written only from a clean tree, or with --allow-dirty`),
    );
    const written = await writeCheckRecord(
      await props(root, { tree: { commit: 'c'.repeat(40), dirty: true }, allowDirty: true }),
    );
    expect(written.record.dirty).toBe(true);
  });
});
