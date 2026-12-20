// A30 in five units (the owner, 2026-11-29 2:40 PM Central; docs/plans/archive/coding-team.md Answered 68): one case's three
// runs write a unit record, and the combiner writes R14's record only from five 3-of-3 units at one commit, one set of
// listings equal to the tree's, one llama.cpp, entry and machine, and the same two image tags, naming any difference.
// evals/coding-team/units.ts.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  combineAndWrite,
  combineUnits,
  imageTags,
  parseUnitRecord,
  unitFile,
  writeUnitRecord,
  type UnitRecord,
} from '../../evals/coding-team/units.js';
import { CODING_TEAM_CASES, type CaseId } from '../../evals/coding-team/score.js';
import { evalListings, parseEvalDescription } from '../../src/shared/eval-record.js';
import { tempFolder } from '../helpers/git-repos.js';

const MODEL = 'deepseek-v4.1-flash-1017-ud-q4_k_xl';
const COMMIT = '24abdc4026ca61a8188609751a83f9d304e2ce02';
/** Digit counts: a sha256's hex and a git commit's. */
const SHA256_DIGITS = 64;
const SHA1_DIGITS = 40;
/** A unit's repeats, and the record's cases and runs (R30). */
const REPEATS = [1, 2, 3] as const;
const CASES = 5;
const RUNS = 15;
/** The studio's memory and asha's VM in GiB, a VM size that differs, and one run's milliseconds per repeat. */
const MEMORY_GIB = 512;
const VM_GIB = 40;
const OTHER_VM_GIB = 48;
const MS = 1000;
/** The repeat a failed unit fails. */
const FAILED_REPEAT = 2;
const hex = (c: string): string => c.repeat(SHA256_DIGITS);
const sha1 = (c: string): string => c.repeat(SHA1_DIGITS);
const DIRECTOR = `asha-image-coding-team-director:${hex('a')}`;
const MEMBER = `asha-image-coding-team-member:${hex('b')}`;
const ENTRY = { id: MODEL, repo: 'unsloth/x', revision: sha1('c'), sha256: hex('d'), treeDigest: `sha256-${hex('e')}` };
const LISTINGS = { evalSha256: hex('1'), recipesSha256: hex('2'), inputsSha256: hex('3') };

/** A 3-of-3 unit of `id`, every shared field as the others', `over` replacing any. */
const unit = (id: CaseId, over: Partial<UnitRecord> = {}): UnitRecord => ({
  case: id,
  model: MODEL,
  commit: COMMIT,
  entry: ENTRY,
  llamaServer: 'version: 7000 (abc)',
  machine: { memoryGiB: MEMORY_GIB, colimaGiB: VM_GIB },
  ...LISTINGS,
  images: { 'coding-team-director': DIRECTOR, 'coding-team-member': MEMBER },
  ranAt: `2026-11-29T2${String(CODING_TEAM_CASES.findIndex((c) => c.id === id))}:00:00.000Z`,
  runs: REPEATS.map((repeat) => ({ case: id, repeat, passed: true, ms: MS * repeat })),
  ...over,
});
const ALL = CODING_TEAM_CASES.map((c) => unit(c.id));

const starting = (image: string, tag: string): string =>
  JSON.stringify({ ts: 't', level: 'info', event: 'agent.starting', image, tag });

describe("a unit's image tags, from the daemon log's launches", () => {
  it("takes each image's one tag, whatever else the log holds", () => {
    const log = [
      starting('coding-team-director', DIRECTOR),
      JSON.stringify({ event: 'agent.online', image: 'coding-team-member', tag: 'x' }),
      starting('coding-team-member', MEMBER),
      starting('coding-team-member', MEMBER),
      '',
    ].join('\n');
    expect(imageTags(log)).toEqual({ 'coding-team-director': DIRECTOR, 'coding-team-member': MEMBER });
  });

  it.each([
    [[starting('coding-team-director', DIRECTOR)], 'no launch started coding-team-member'],
    [
      [
        starting('coding-team-director', DIRECTOR),
        starting('coding-team-director', `asha-image-coding-team-director:${hex('f')}`),
        starting('coding-team-member', MEMBER),
      ],
      `coding-team-director started under 2 tags: ${DIRECTOR}, asha-image-coding-team-director:${hex('f')}`,
    ],
  ])('refuses a log whose launches do not name one tag for each image: %#', (lines, message) => {
    expect(() => imageTags(lines.join('\n'))).toThrow(message);
  });
});

describe("a unit record's reading and writing", () => {
  it('writes a 3-of-3 unit at its place, read back whole', async () => {
    const root = tempFolder('ct-units-');
    const file = await writeUnitRecord(root, unit('coverage'), { dirty: false });
    expect(file).toBe(join(root, 'evals/coding-team/results/units', MODEL, 'coverage.json'));
    expect(parseUnitRecord(JSON.parse(readFileSync(file, 'utf8')) as unknown, file)).toEqual(unit('coverage'));
  });

  it.each([
    [
      unit('coverage', {
        runs: REPEATS.map((repeat) => ({ case: 'coverage', repeat, passed: repeat !== FAILED_REPEAT, ms: MS })),
      }),
      'coverage has 2 of 3 passes',
    ],
    [
      unit('coverage', {
        runs: REPEATS.slice(0, -1).map((repeat) => ({ case: 'coverage', repeat, passed: true, ms: MS })),
      }),
      "coverage's runs are not its repeats 1 to 3, in order",
    ],
    [
      unit('coverage', { images: { 'coding-team-director': DIRECTOR, 'coding-team-member': 'asha-image-x:latest' } }),
      "images.coding-team-member is not coding-team-member's tag",
    ],
    [unit('coverage', { commit: 'main' }), 'commit is not a match of'],
  ])('refuses a unit that is not 3 of 3 of its case at one commit and two tags: %#', async (bad, message) => {
    const root = tempFolder('ct-units-');
    await expect(writeUnitRecord(root, bad, { dirty: false })).rejects.toThrow(message);
  });

  it('refuses a unit from a dirty tree, writing nothing', async () => {
    const root = tempFolder('ct-units-');
    await expect(writeUnitRecord(root, unit('coverage'), { dirty: true })).rejects.toThrow(
      "the tree is dirty: coverage's unit record is written only from a clean tree",
    );
    expect(() => readFileSync(unitFile(root, MODEL, 'coverage'))).toThrow('ENOENT');
  });
});

describe("the combiner: five units into R14's record, or the refusal naming what differs", () => {
  it("gives the fifteen runs in the eval's case order and the latest unit's time", () => {
    const { runs, ranAt } = combineUnits([...ALL].reverse(), LISTINGS);
    expect(runs.map((r) => `${r.case} ${String(r.repeat)}`)).toEqual(
      CODING_TEAM_CASES.flatMap((c) => REPEATS.map((n) => `${c.id} ${String(n)}`)),
    );
    expect(ranAt).toBe('2026-11-29T24:00:00.000Z');
  });

  it('refuses when a case has no unit, naming it', () => {
    expect(() => combineUnits(ALL.slice(1), LISTINGS)).toThrow('no unit record for clamp');
  });

  it.each([
    ['commit', { commit: sha1('f') }],
    [
      'images',
      {
        images: { 'coding-team-director': `asha-image-coding-team-director:${hex('9')}`, 'coding-team-member': MEMBER },
      },
    ],
    ['llamaServer', { llamaServer: 'version: 7001 (def)' }],
    ['inputsSha256', { inputsSha256: hex('4') }],
    ['machine', { machine: { memoryGiB: MEMORY_GIB, colimaGiB: OTHER_VM_GIB } }],
    ['entry', { entry: { ...ENTRY, revision: sha1('f') } }],
  ])("refuses units whose %s differs, giving each case's value", (field, over) => {
    const units = ALL.map((u) => (u.case === 'planted' ? { ...u, ...over } : u));
    expect(() => combineUnits(units, LISTINGS)).toThrow(`${field} differs: clamp `);
    expect(() => combineUnits(units, LISTINGS)).toThrow(`planted ${JSON.stringify(Object.values(over)[0])}`);
  });

  it("refuses units whose listings are not the tree's, naming the listing", () => {
    expect(() => combineUnits(ALL, { ...LISTINGS, recipesSha256: hex('5') })).toThrow(
      `recipesSha256 of clamp, sum-empty, coverage, planted, contradiction is not the tree's ${hex('5')}`,
    );
  });

  it("writes R14's record from five units on a tree whose listings are theirs, and refuses one that differs", async () => {
    const root = tempFolder('ct-units-');
    mkdirSync(join(root, 'evals/coding-team'), { recursive: true });
    mkdirSync(join(root, 'pack'), { recursive: true });
    writeFileSync(join(root, 'pack/r.json'), '{}\n');
    const description = { recipes: ['pack/r.json'], cases: CASES, repeats: REPEATS.length, inputs: ['pack'] };
    writeFileSync(join(root, 'evals/coding-team/eval.json'), JSON.stringify(description));
    const listings = await evalListings(
      root,
      'evals/coding-team',
      parseEvalDescription(description, 'eval.json'),
      (p) => new Error(p),
    );
    await Promise.all(CODING_TEAM_CASES.map((c) => writeUnitRecord(root, unit(c.id, listings), { dirty: false })));
    const file = await combineAndWrite(root, MODEL);
    const record = JSON.parse(readFileSync(file, 'utf8')) as { passed: string; commit: string; runs: unknown[] };
    expect([file, record.passed, record.commit, record.runs.length]).toEqual([
      join(root, 'evals/coding-team/results', `${MODEL}.json`),
      '15/15',
      COMMIT,
      RUNS,
    ]);
    writeFileSync(join(root, 'pack/r.json'), '{"changed":1}\n');
    await expect(combineAndWrite(root, MODEL)).rejects.toThrow('recipesSha256 of clamp');
  });
});
