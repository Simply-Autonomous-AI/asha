// The comparison's journal (evals/chat/journal.ts; docs/plans/chat.md 6.2, R87, R176; PRINCIPLES 13): the file in which
// each finished answer of the run is written down at once, so a run that is stopped goes on from where it was when it is
// started again with the same commit. What is held: the header names the commit, the tree and the three files the answers
// are judged by, and a journal of another commit, another tree or other bars is refused, never carried on; a line stamped
// by another commit is refused when read and when written; a torn last line (the write a kill cut) is dropped and said,
// any other bad line is an error; one writer at a time; and the standing of an answer: an answer the runner voided is
// replaced by its rerun, at most three tries, and what is still to play is every case of every seed not yet answered, the
// first seed of every case before the second of any.

import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  JOURNAL_FILE,
  MAX_ATTEMPTS,
  Journal,
  JournalOfAnotherRun,
  answersAfterDeaths,
  standing,
  stillToPlay,
  type Answer,
  type Expected,
  type Line,
} from '../../evals/chat/journal.js';
import type { Run } from '../../evals/chat/score.js';
import { LockHeld } from '../../src/daemon/process/pid-lock.js';

const SHA_HEX = 64;
const FIRST_TEXT_MS = 10;
const TOTAL_MS = 20;
const WALL_MS = 1000;
const HEADER_AND_ONE = 2;
const HEADER_AND_TWO = 3;
const THIRD_LINE = 3;
const THIRD_TRY = 3;
const SECOND_TRY = 2;
const DEAD_PID = '2147483646';
const COMMIT = '0123456789abcdef0123456789abcdef01234567';
const OTHER_COMMIT = 'fedcba9876543210fedcba9876543210fedcba98';
const SHA = (letter: string): string => letter.repeat(SHA_HEX);
const EXPECTED: Expected = {
  commit: COMMIT,
  dirty: false,
  diffSha256: SHA('0'),
  hashes: { thresholds: SHA('a'), cases: SHA('b'), corpus: SHA('c') },
};
const alive = (): boolean => true;
const MODEL = 'model-a';

const folders: string[] = [];
const journals: Journal[] = [];
const said: string[] = [];
afterEach(async () => {
  // One after the other: two journals of one folder share a lock file, and each release removes it.
  await journals.splice(0).reduce(async (before, j) => {
    await before;
    await j.close();
  }, Promise.resolve());
  folders.splice(0).forEach((f) => {
    rmSync(f, { recursive: true, force: true });
  });
  said.length = 0;
});

function folder(): string {
  const made = mkdtempSync(join(tmpdir(), 'chat-eval-journal-'));
  folders.push(made);
  return join(made, 'run');
}

async function opened(where: string, expected: Expected = EXPECTED, isAlive = alive): Promise<Journal> {
  const journal = await Journal.open(where, expected, {
    isAlive,
    say: (line) => {
      said.push(line);
    },
  });
  journals.push(journal);
  return journal;
}

function run(seed: number, fault?: string): Run {
  return {
    seed,
    parts: ['An answer.'],
    state: 'done',
    sources: [],
    searches: [],
    reads: [],
    firstTextMs: FIRST_TEXT_MS,
    totalMs: TOTAL_MS,
    exposed: false,
    removed: 0,
    ...(fault === undefined ? {} : { fault: { by: 'runner' as const, reason: fault } }),
  };
}

function answer(id: string, seed: number, extra: Partial<Answer> = {}): Answer {
  return {
    kind: 'answer',
    commit: COMMIT,
    model: MODEL,
    id,
    seed,
    attempt: 1,
    wallMs: WALL_MS,
    requestSha256: SHA('d'),
    run: run(seed),
    ...extra,
  };
}

const voided = (id: string, seed: number, attempt: number): Answer =>
  answer(id, seed, { attempt, run: run(seed, 'the model server was not reached') });

const lines = (where: string): string[] =>
  readFileSync(join(where, JOURNAL_FILE), 'utf8')
    .split('\n')
    .filter((l) => l !== '');

async function failureOf(attempt: Promise<unknown>): Promise<unknown> {
  try {
    await attempt;
  } catch (error) {
    return error;
  }
  throw new Error('the attempt did not fail');
}

describe('the journal is written at once and a stopped run goes on from it', () => {
  it('creates its folder with a header naming the commit, the tree and the three files the bars come from', async () => {
    const where = folder();
    const journal = await opened(where);
    expect(journal.answers()).toEqual([]);
    const [header] = lines(where).map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(header).toMatchObject({ kind: 'header', schema: 1, ...EXPECTED });
    expect(typeof header?.['startedAt']).toBe('string');
  });

  it('has each answer on disk the moment it is appended, before the next is begun', async () => {
    const where = folder();
    const journal = await opened(where);
    journal.append(answer('case-a', 1));
    // Read with the journal still open: nothing is held back for a close or a flush.
    expect(lines(where)).toHaveLength(HEADER_AND_ONE);
    journal.append(answer('case-b', 1));
    expect(lines(where).map((l) => (JSON.parse(l) as { id?: string }).id)).toEqual([undefined, 'case-a', 'case-b']);
  });

  it('gives a stopped run its answers back, in order, when it is opened again with the same commit', async () => {
    const where = folder();
    const first = await opened(where);
    first.append(answer('case-a', 1));
    first.append(answer('case-b', 1));
    await first.close();
    const again = await opened(where);
    expect(again.answers().map((a) => [a.id, a.seed])).toEqual([
      ['case-a', 1],
      ['case-b', 1],
    ]);
    again.append(answer('case-c', 1));
    expect(again.answers().map((a) => a.id)).toEqual(['case-a', 'case-b', 'case-c']);
    // The header was written once, by the first open.
    expect(lines(where).filter((l) => l.includes('"kind":"header"'))).toHaveLength(1);
  });

  it('keeps a model that did not load with its words, and gives it back', async () => {
    const where = folder();
    const first = await opened(where);
    first.append({
      kind: 'did-not-load',
      commit: COMMIT,
      model: 'big',
      words: 'needs 92 GiB',
      at: '2026-12-17T01:00:00Z',
    });
    await first.close();
    const again = await opened(where);
    expect(again.notLoaded().map((n) => [n.model, n.words])).toEqual([['big', 'needs 92 GiB']]);
  });
});

const marker = (model: string, why?: 'refused' | 'failed-to-start' | 'died'): Line => ({
  kind: 'did-not-load',
  commit: COMMIT,
  model,
  words: 'the words',
  at: '2026-12-17T01:00:00Z',
  ...(why === undefined ? {} : { why }),
});

describe('what the journal says of how a model failed, and of the answers a death forgives', () => {
  it('gives every line back in the order it was written, answers and failures together', async () => {
    const where = folder();
    const first = await opened(where);
    first.append(answer('case-a', 1));
    first.append(marker('big', 'failed-to-start'));
    first.append(answer('case-b', 1));
    await first.close();
    const again = await opened(where);
    expect(again.lines().map((l) => (l.kind === 'answer' ? l.id : `${l.model} ${l.why ?? ''}`.trim()))).toEqual([
      'case-a',
      'big failed-to-start',
      'case-b',
    ]);
  });

  it.each(['refused', 'failed-to-start', 'died'] as const)('reads a failure that says why: %s', async (why) => {
    const where = folder();
    const first = await opened(where);
    first.append(marker('big', why));
    await first.close();
    expect((await opened(where)).notLoaded().map((n) => n.why)).toEqual([why]);
  });

  it('refuses a line that says why in words it does not know, naming its line', async () => {
    const where = folder();
    await (await opened(where)).close();
    appendFileSync(join(where, JOURNAL_FILE), `${JSON.stringify({ ...marker('big'), why: 'sulking' })}\n`);
    const error = await failureOf(opened(where));
    expect((error as Error).message).toContain(`${JOURNAL_FILE} line 2`);
    expect((error as Error).message).toContain('why');
  });

  it('forgives the voids a death of the model’s server ended, and keeps the good answers before them', () => {
    const lines: Line[] = [
      answer('case-a', 1),
      voided('case-b', 1, 1),
      voided('case-b', 1, SECOND_TRY),
      voided('case-b', 1, THIRD_TRY),
      marker(MODEL, 'died'),
    ];
    const kept = answersAfterDeaths(lines, MODEL);
    expect(kept.map((a) => [a.id, a.run.fault === undefined])).toEqual([['case-a', true]]);
    expect(stillToPlay(standing(kept, MODEL), ['case-a', 'case-b'], [1])).toEqual([{ id: 'case-b', seed: 1 }]);
  });

  it('forgives only the streak that ended in the death: an earlier void that a good answer followed stays', () => {
    const lines: Line[] = [
      voided('case-a', 1, 1),
      voided('case-a', 1, SECOND_TRY),
      voided('case-a', 1, THIRD_TRY),
      answer('case-b', 1),
      voided('case-c', 1, 1),
      marker(MODEL, 'died'),
    ];
    const kept = answersAfterDeaths(lines, MODEL);
    expect(kept.map((a) => [a.id, a.attempt])).toEqual([
      ['case-a', 1],
      ['case-a', SECOND_TRY],
      ['case-a', THIRD_TRY],
      ['case-b', 1],
    ]);
  });

  it('forgives nothing of a refusal or a launch that failed, nor anything of another model’s answers', () => {
    const lines: Line[] = [
      voided('case-a', 1, 1),
      marker(MODEL, 'refused'),
      voided('case-b', 1, 1),
      marker(MODEL, 'failed-to-start'),
      answer('case-c', 1, { model: 'other' }),
      voided('case-d', 1, 1),
      { ...marker('other', 'died') },
    ];
    expect(answersAfterDeaths(lines, MODEL).map((a) => a.id)).toEqual(['case-a', 'case-b', 'case-d']);
    expect(answersAfterDeaths(lines, 'other').map((a) => a.id)).toEqual(['case-c']);
  });

  it('forgives each death its own streak, and a voided answer after a death stands as any other', () => {
    const lines: Line[] = [
      voided('case-a', 1, 1),
      marker(MODEL, 'died'),
      voided('case-a', 1, 1),
      voided('case-b', 1, 1),
      marker(MODEL, 'died'),
      voided('case-c', 1, 1),
    ];
    expect(answersAfterDeaths(lines, MODEL).map((a) => a.id)).toEqual(['case-c']);
  });
});

describe('a journal of another run is refused, never carried on', () => {
  it.each([
    ['commit', { ...EXPECTED, commit: OTHER_COMMIT }],
    ['dirty', { ...EXPECTED, dirty: true }],
    ['diffSha256', { ...EXPECTED, diffSha256: SHA('9') }],
    ['thresholds', { ...EXPECTED, hashes: { ...EXPECTED.hashes, thresholds: SHA('9') } }],
    ['cases', { ...EXPECTED, hashes: { ...EXPECTED.hashes, cases: SHA('9') } }],
    ['corpus', { ...EXPECTED, hashes: { ...EXPECTED.hashes, corpus: SHA('9') } }],
  ])('when its %s is not the one this run has', async (field, other) => {
    const where = folder();
    const first = await opened(where);
    await first.close();
    // Only its header was written: no line of its own gives the other run away, so the header must.
    const error = await failureOf(opened(where, other));
    expect(error).toBeInstanceOf(JournalOfAnotherRun);
    expect((error as Error).message).toContain(`${field} was`);
    // Nothing was written by the refused open.
    expect(lines(where)).toHaveLength(1);
  });

  it('when a line in it was written by another commit, said with the number of its line', async () => {
    const where = folder();
    const first = await opened(where);
    first.append(answer('case-a', 1));
    await first.close();
    appendFileSync(join(where, JOURNAL_FILE), `${JSON.stringify(answer('case-b', 1, { commit: OTHER_COMMIT }))}\n`);
    const error = await failureOf(opened(where));
    expect(error).toBeInstanceOf(JournalOfAnotherRun);
    expect((error as Error).message).toContain(`line ${String(THIRD_LINE)}`);
    expect((error as Error).message).toContain(OTHER_COMMIT);
  });

  it('and writes no answer of another commit', async () => {
    const journal = await opened(folder());
    expect(() => {
      journal.append(answer('case-a', 1, { commit: OTHER_COMMIT }));
    }).toThrow(JournalOfAnotherRun);
    expect(journal.answers()).toEqual([]);
  });

  it.each([
    ['a file with no header', () => `${JSON.stringify(answer('case-a', 1))}\n`, 'header'],
    ['a line of no kind', (text: string) => `${text}{"kind":"mystery"}\n`, 'mystery'],
    [
      'a line that is not JSON',
      (text: string) => `${text}not json\n{"kind":"answer"}\n`,
      `line ${String(HEADER_AND_ONE)}: is not JSON`,
    ],
    [
      'an answer with no run',
      (text: string) => `${text}${JSON.stringify({ ...answer('case-a', 1), run: undefined })}\n`,
      'run',
    ],
  ])('when it holds %s', async (_name, rewrite, mentioned) => {
    const where = folder();
    const first = await opened(where);
    await first.close();
    writeFileSync(join(where, JOURNAL_FILE), rewrite(readFileSync(join(where, JOURNAL_FILE), 'utf8')));
    const error = await failureOf(opened(where));
    expect((error as Error).message).toContain(mentioned);
  });

  it('but drops a torn last line, the write a kill cut, says so, and writes the next line whole', async () => {
    const where = folder();
    const first = await opened(where);
    first.append(answer('case-a', 1));
    await first.close();
    appendFileSync(join(where, JOURNAL_FILE), '{"kind":"answer","commit":"01234');
    const again = await opened(where);
    expect(again.answers().map((a) => a.id)).toEqual(['case-a']);
    expect(said.at(-1)).toContain('torn last line');
    again.append(answer('case-b', 1));
    // Every line parses: the torn bytes are gone, and the new line begins on a line of its own.
    expect(lines(where).map((l) => (JSON.parse(l) as { kind: string }).kind)).toEqual(['header', 'answer', 'answer']);
    expect(lines(where)).toHaveLength(HEADER_AND_TWO);
  });
});

describe('one writer at a time', () => {
  it('refuses a second open of the same run while the first is alive', async () => {
    const where = folder();
    await opened(where);
    await expect(opened(where)).rejects.toBeInstanceOf(LockHeld);
  });

  it('takes the lock of a writer that is dead', async () => {
    const where = folder();
    const first = await opened(where);
    first.append(answer('case-a', 1));
    // The first process died without closing: its lock file names a pid that is gone, and nobody closes or releases it.
    journals.splice(journals.indexOf(first), 1);
    writeFileSync(join(where, 'answers.lock'), DEAD_PID);
    const again = await Journal.open(where, EXPECTED, { isAlive: (pid) => pid === process.pid, say: () => undefined });
    journals.push(again);
    expect(again.answers().map((a) => a.id)).toEqual(['case-a']);
  });
});

describe('the standing of an answer: a voided one is replaced by its rerun', () => {
  it('takes the last answer that is not void, and counts the tries', () => {
    const map = standing(
      [voided('c', 1, 1), voided('c', 1, SECOND_TRY), answer('c', 1, { attempt: THIRD_TRY })],
      MODEL,
    );
    const held = map.get('c seed 1');
    expect(held?.attempts).toBe(THIRD_TRY);
    expect(held?.last.attempt).toBe(THIRD_TRY);
    expect(held?.voided).toBe(false);
  });

  it('keeps a void answer as the standing one while no rerun has answered, and then says it is void', () => {
    const held = standing([voided('c', 1, 1), voided('c', 1, SECOND_TRY)], MODEL).get('c seed 1');
    expect(held?.voided).toBe(true);
    expect(held?.attempts).toBe(SECOND_TRY);
  });

  it('keeps an answer that was good before a later one that was void: the void one is never the rerun of a good one', () => {
    const held = standing([answer('c', 1), voided('c', 1, SECOND_TRY)], MODEL).get('c seed 1');
    expect(held?.voided).toBe(false);
    expect(held?.last.attempt).toBe(1);
  });

  it('counts only the model it is asked for', () => {
    const map = standing([answer('c', 1), answer('c', 1, { model: 'model-b' })], MODEL);
    expect(map.size).toBe(1);
    expect(map.get('c seed 1')?.attempts).toBe(1);
  });
});

describe('what is still to play', () => {
  const cases = ['c1', 'c2', 'c3'];
  const seeds = [1, SECOND_TRY];
  const names = (plays: readonly { id: string; seed: number }[]): string[] =>
    plays.map((p) => `${p.id}/${String(p.seed)}`);

  it('is every case of every seed, the first seed of every case before the second of any', () => {
    expect(names(stillToPlay(standing([], MODEL), cases, seeds))).toEqual([
      'c1/1',
      'c2/1',
      'c3/1',
      'c1/2',
      'c2/2',
      'c3/2',
    ]);
  });

  it('leaves out what is answered, whatever its place', () => {
    const done = [answer('c2', 1), answer('c1', SECOND_TRY)];
    expect(names(stillToPlay(standing(done, MODEL), cases, seeds))).toEqual(['c1/1', 'c3/1', 'c2/2', 'c3/2']);
  });

  it(`plays a void answer again, up to ${String(MAX_ATTEMPTS)} tries, and no more`, () => {
    const rest = [
      answer('c2', 1),
      answer('c3', 1),
      answer('c1', SECOND_TRY),
      answer('c2', SECOND_TRY),
      answer('c3', SECOND_TRY),
    ];
    const tries = [voided('c1', 1, 1), voided('c1', 1, SECOND_TRY), voided('c1', 1, THIRD_TRY)];
    const left = (count: number): string[] =>
      names(stillToPlay(standing([...tries.slice(0, count), ...rest], MODEL), cases, seeds));
    expect(left(1)).toEqual(['c1/1']);
    expect(left(SECOND_TRY)).toEqual(['c1/1']);
    expect(left(THIRD_TRY)).toEqual([]);
  });

  it('counts the first void answer as one try', () => {
    expect(standing([voided('c1', 1, 1)], MODEL).get('c1 seed 1')?.attempts).toBe(1);
  });
});
