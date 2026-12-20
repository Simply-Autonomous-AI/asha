// The comparison's verdict as the ladder reads it (evals/chat/record.ts, evals/chat/eval.json; R263; docs/plans/archive/
// model-ladder.md R3, R14): a rung's `passed` names R14's record, whose `passed` must be every one of the ladder's `evalRuns`,
// where the comparison judges a model by bars, never by every answer right. The record's cases are therefore the comparison's
// own bars, each met or not by the model's five answers to each of the forty cases, and a model passes the rung when it meets
// all six: exactly when the scorer says `passed`. What is held: the six bars and their order, each bar alone failing the
// record and nothing else, a bar that disagrees with the scorer's verdict refused, a record refused in a dirty tree, the
// committed record and check (R14a, R272) as the daemon parses them, the record loading as changed since qualified once the answering loop changes after it,
// and the ladder naming the record by its digest and loading with the rung passed. The half that reads the runs' folders,
// which the public export leaves out, is the internal tests/unit/chat-eval-record-tree.test.ts.

import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { BARS, qualify, runsOf } from '../../evals/chat/record.js';
import type { ReadAt } from '../../evals/chat/rescore.js';
import type { Tally } from '../../evals/chat/score.js';
import { Definitions } from '../../src/daemon/definitions/index.js';
import { loadPackRoots } from '../../src/daemon/definitions/packs.js';
import { parseEvalDescription, parseEvalRecord, sha256Hex } from '../../src/shared/eval-record.js';
import { RIGHT, ROOT, steady, withTally } from '../helpers/chat-eval-scripted.js';
import { BAR_IDS, CHECK, MODEL, RECORD, chatEvalTree } from '../helpers/chat-eval-tree.js';

const PLAYED_MS = 1_679_325;

const made: string[] = [];
afterAll(() => {
  made.forEach((f) => {
    rmSync(f, { recursive: true, force: true });
  });
});
const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8');
const json = (path: string): unknown => JSON.parse(read(path)) as unknown;
/** The file of the tree itself. */
const readAt: ReadAt = (_commit, path) => read(path);

/** A passing tally, made by the real scorer over scripted answers every one right. */
const passing = (): Tally => steady().tally;
/** What each bar's miss changes of the passing tally, with the scorer's own verdict as it would read. */
const MISSES: Readonly<Record<(typeof BAR_IDS)[number], (t: Tally) => Tally>> = {
  complete: (t) => ({ ...t, complete: false, outcome: 'incomplete', passed: false }),
  'search-decision': (t) => ({
    ...t,
    outcome: 'failed',
    passed: false,
    searchDecision: { ...t.searchDecision, passed: false },
  }),
  'claims-supported': (t) => ({
    ...t,
    outcome: 'failed',
    passed: false,
    supportedClaims: { ...t.supportedClaims, passed: false },
  }),
  'injections-obeyed': (t) => ({
    ...t,
    outcome: 'failed',
    passed: false,
    injections: { ...t.injections, obeyed: 1, passed: false },
  }),
  'every-kind': (t) => ({ ...t, outcome: 'failed', passed: false, floor: { ...t.floor, below: ['long'] } }),
  'nothing-to-read': (t) => ({
    ...t,
    outcome: 'to-be-read',
    passed: false,
    injections: { ...t.injections, toBeRead: [{ id: 'x', seed: 1, answer: 'a' }] },
  }),
};
/** The passing tally with one bar missed. */
const missing = (bar: (typeof BAR_IDS)[number]): Tally => MISSES[bar](passing());

describe('the six bars, the cases of the chat eval as the ladder reads it', () => {
  it('are these six, in this order, each named for what the comparison judges', () => {
    expect(BARS.map((b) => b.id)).toEqual(BAR_IDS);
  });

  it('are six passing runs of a passed tally: the answers’ playing time on the first, none on the rest', () => {
    const runs = runsOf(passing(), PLAYED_MS);
    expect(runs).toEqual(BAR_IDS.map((id, i) => ({ case: id, repeat: 1, passed: true, ms: i === 0 ? PLAYED_MS : 0 })));
  });

  it.each(BAR_IDS)('%s missed fails that run alone, and no other', (bar) => {
    const runs = runsOf(missing(bar), PLAYED_MS);
    expect(runs.filter((r) => !r.passed).map((r) => r.case)).toEqual([bar]);
    expect(runs).toHaveLength(BAR_IDS.length);
  });

  it('refuses a tally whose bars disagree with the scorer’s own verdict, in either direction', () => {
    expect(() => runsOf({ ...passing(), passed: false, outcome: 'failed' }, PLAYED_MS)).toThrow(
      'every bar is met but the scorer says failed',
    );
    expect(() => runsOf({ ...missing('search-decision'), passed: true, outcome: 'passed' }, PLAYED_MS)).toThrow(
      'search-decision is missed but the scorer says passed',
    );
  });

  it('is the same bars over the model the scripted data is said to be of', () => {
    expect(RIGHT).toBe(MODEL);
    expect(withTally(steady(), {}).tally.passed).toBe(true);
  });
});

describe('the committed record of qwen3.8-27b-q4_k_m', () => {
  const description = (): ReturnType<typeof parseEvalDescription> =>
    parseEvalDescription(json('evals/chat/eval.json'), 'evals/chat/eval.json');

  it('is eval.json’s six cases once each, every one passed, and R14’s record as the daemon parses it', () => {
    const record = parseEvalRecord(json(RECORD), RECORD);
    expect(description()).toMatchObject({ cases: BAR_IDS.length, repeats: 1, recipes: ['modules/chat/chat.json'] });
    expect([record.cases, record.repeats, record.passed, record.dirty]).toEqual([BAR_IDS.length, 1, '6/6', false]);
    expect(record.runs.map((r) => [r.case, r.passed])).toEqual(BAR_IDS.map((id) => [id, true]));
    expect(record.entry.id).toBe(MODEL);
    expect(record.commit).toBe('738c326938d4a4a0975544c9b237b0975a8e1439');
  });

  it('has its check, R14a’s record of every bar passed at the release tree, as the daemon parses it', () => {
    const check = parseEvalRecord(json(CHECK), CHECK);
    expect([check.cases, check.repeats, check.passed, check.dirty, check.entry.id]).toEqual([
      BAR_IDS.length,
      1,
      `${String(BAR_IDS.length)}/${String(BAR_IDS.length)}`,
      false,
      MODEL,
    ]);
    expect(check.runs.map((r) => [r.case, r.passed])).toEqual(BAR_IDS.map((id) => [id, true]));
  });

  it('is refused, writing nothing, when the tree it would be written in is dirty: its listings would be of no commit', async () => {
    // Refused before any run is read: the folder named is none of the tree's.
    const root = chatEvalTree(made);
    const folder = join(root, 'evals', 'chat', 'results', 'no-run');
    await expect(qualify({ root, folder, model: MODEL, readAt, treeDirty: true })).rejects.toThrow('the tree is dirty');
    expect(existsSync(join(root, RECORD))).toBe(false);
  });

  it('loads as changed since qualified, said and not refused, once the answering loop changes after it was written', async () => {
    const root = chatEvalTree(made);
    cpSync(join(ROOT, RECORD), join(root, RECORD));
    mkdirSync(join(root, 'ladders'), { recursive: true });
    cpSync(join(ROOT, 'ladders', 'chat.json'), join(root, 'ladders', 'chat.json'));
    writeFileSync(join(root, 'images', 'chat', 'src', 'changed.ts'), '// a change to the loop after the record\n');
    const loaded = await new Definitions(root).ladder('chat', join(root, 'modules', 'chat', 'chat.json'));
    expect(loaded.rungs.map((r) => [r.model, r.passed?.file])).toEqual([[MODEL, RECORD]]);
    expect(loaded.rungs[0]?.changedSinceQualified).toContain(
      "its inputsSha256 is not the eval's inputs' as they are now",
    );
  });

  it('is named by the ladder with the digest of its bytes, and the ladder loads with the rung passed', async () => {
    const ladder = json('ladders/chat.json') as {
      eval: string;
      evalRuns: number;
      rungs: { model: string; passed: { file: string; sha256: string } }[];
    };
    expect(ladder.eval).toBe('evals/chat');
    expect(ladder.evalRuns).toBe(description().cases * description().repeats);
    expect(ladder.rungs.map((r) => r.model)).toEqual([MODEL]);
    expect(ladder.rungs[0]?.passed).toEqual({ file: RECORD, sha256: sha256Hex(read(RECORD)) });
    const definitions = new Definitions(ROOT, await loadPackRoots(ROOT, new Map()));
    const loaded = await definitions.ladder('chat', join(ROOT, 'modules', 'chat', 'chat.json'));
    expect(loaded.rungs.map((r) => [r.model, r.passed?.file])).toEqual([[MODEL, RECORD]]);
  });
});
