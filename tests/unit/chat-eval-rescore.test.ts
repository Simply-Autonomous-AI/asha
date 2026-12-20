// The comparison scored again from its stored answers, offline (evals/chat/rescore.ts; the owner's answer of 17 December
// that let the bars be looked at again): a promoted results folder's answers are put to this tree's scorer, cases and bars
// with no model, and come out as the run scored them while nothing changed; a case that now asks something else is not
// scored and leaves the comparison incomplete; a case whose expectations alone changed is scored by them; and files that
// are not the ones the answers were made by are refused.

import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { journalOf, type Answer } from '../../evals/chat/journal.js';
import { askedAgain, rescoreFolder, type ReadAt } from '../../evals/chat/rescore.js';
import { score, tally, type ChatCase, type Scored } from '../../evals/chat/score.js';
import { ONE_RUN, ROOT, cases, corpus, runFor } from '../helpers/chat-eval-scripted.js';

const COMMIT = 'fedcba9876543210fedcba9876543210fedcba98';
const SHA_HEX = 64;
const COMMIT_HEX = 40;
const INDENT = 2;
const ZEROS = '0'.repeat(SHA_HEX);
const GOOD = 'model-that-answers-right';
const POOR = 'model-that-answers-wrong';
const GOOD_GIB = 35;
const POOR_GIB = 50;
const WALL_MS = 1000;

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
const file = (path: string): string => readFileSync(join(ROOT, path), 'utf8');
const CASES_TEXT = file('evals/chat/cases.json');
const CORPUS_TEXT = file('evals/chat/corpus.json');
const RECIPE_TEXT = file('modules/chat/chat.json');
const PROMPT = (JSON.parse(RECIPE_TEXT) as { prompt: string }).prompt;

/** What each model said: the first right answer of every case, or its first wrong one. */
const textOf = (c: ChatCase, model: string): string =>
  (model === GOOD ? c.trial.right[0] : (c.trial.wrong[0]?.text ?? c.trial.right[0])) ?? '';
const answerOf = (c: ChatCase, model: string): Answer => ({
  kind: 'answer',
  commit: COMMIT,
  model,
  id: c.id,
  seed: 1,
  attempt: 1,
  wallMs: WALL_MS,
  requestSha256: null,
  run: runFor(c, textOf(c, model)),
});

const folders: string[] = [];
afterEach(() => {
  folders.splice(0).forEach((f) => {
    rmSync(f, { recursive: true, force: true });
  });
});

/** A results folder as the runner promotes it, its journal made by `casesText` and stamped `commit` on every line. */
function storedRun(casesText: string, over: { readonly promptSha256?: string; readonly lines?: string } = {}): string {
  const folder = mkdtempSync(join(tmpdir(), 'chat-rescore-'));
  folders.push(folder);
  const header = {
    kind: 'header',
    schema: 1,
    commit: COMMIT,
    dirty: false,
    diffSha256: ZEROS,
    hashes: { thresholds: ZEROS, cases: sha(casesText), corpus: sha(CORPUS_TEXT) },
    startedAt: '2026-12-17T00:00:00.000Z',
  };
  const answers = [GOOD, POOR].flatMap((m) => cases.map((c) => JSON.stringify(answerOf(c, m))));
  writeFileSync(join(folder, 'answers.jsonl'), over.lines ?? `${[JSON.stringify(header), ...answers].join('\n')}\n`);
  writeFileSync(
    join(folder, 'results.json'),
    JSON.stringify({
      commit: COMMIT,
      dirty: false,
      llamaServer: 'version: 0.7.0',
      runs: 1,
      recipe: { promptSha256: over.promptSha256 ?? sha(PROMPT) },
      models: [
        { model: GOOD, loaded: true, residentPeakGiB: GOOD_GIB },
        { model: POOR, loaded: true, residentPeakGiB: POOR_GIB },
      ],
    }),
  );
  return folder;
}

/** `git show` of the answers' commit, as a map: the cases it is given, and this tree's corpus and recipe. */
const readAt =
  (casesText: string): ReadAt =>
  (commit, path) => {
    expect(commit).toBe(COMMIT);
    const files: Record<string, string> = {
      'evals/chat/cases.json': casesText,
      'evals/chat/corpus.json': CORPUS_TEXT,
      'modules/chat/chat.json': RECIPE_TEXT,
    };
    const found = files[path];
    if (found === undefined) throw new Error(`no ${path} at ${commit}`);
    return found;
  };

/** The cases file with one case changed by `change`. */
function casesWith(id: string, change: (c: Record<string, unknown>) => Record<string, unknown>): string {
  const parsed = JSON.parse(CASES_TEXT) as { about: unknown; cases: Record<string, unknown>[] };
  return JSON.stringify({ ...parsed, cases: parsed.cases.map((c) => (c['id'] === id ? change(c) : c)) }, null, INDENT);
}

const direct = (model: string): Scored[] => cases.map((c) => score(answerOf(c, model).run, c, corpus, PROMPT));
const loaded = (r: ReturnType<typeof rescoreFolder>, i: number) => {
  const c = r.report.candidates[i];
  if (c?.loaded !== true) throw new Error(`candidate ${String(i)} is not measured`);
  return c;
};
const SECOND_CASE = cases[1]?.id ?? '';

describe('the stored answers scored again, offline', () => {
  it('come out as the scorer scores the same answers, model by model, while nothing changed', () => {
    const r = rescoreFolder(storedRun(CASES_TEXT), ROOT, readAt(CASES_TEXT));
    expect(r.again).toEqual([]);
    expect(loaded(r, 0).scores).toEqual(direct(GOOD));
    expect(loaded(r, 1).scores).toEqual(direct(POOR));
    expect(loaded(r, 0).tally).toEqual(tally(direct(GOOD), ONE_RUN, cases));
    expect(loaded(r, 1).tally.supportedClaims.rate).toBeLessThan(loaded(r, 0).tally.supportedClaims.rate);
    expect(r.table).toContain('every case asks what it asked then');
  });

  it('leave a case that asks something else now unscored, and the comparison incomplete', () => {
    const then = casesWith(SECOND_CASE, (c) => ({ ...c, question: `${String(c['question'])} Be brief.` }));
    const r = rescoreFolder(storedRun(then), ROOT, readAt(then));
    expect(r.again).toEqual([SECOND_CASE]);
    const good = loaded(r, 0);
    expect(good.scores.map((s) => s.id)).not.toContain(SECOND_CASE);
    expect(good.tally.missing).toEqual([{ id: SECOND_CASE, seed: 1 }]);
    expect(good.tally.outcome).toBe('incomplete');
    expect(r.table).toContain(`1 asked differently now, so not scored until played again: ${SECOND_CASE}`);
  });

  it('score a case whose claims alone changed by the claims it has now', () => {
    const then = casesWith(SECOND_CASE, (c) => ({ ...c, finds: 'what it found out before the claims were reworded' }));
    expect(rescoreFolder(storedRun(then), ROOT, readAt(then)).again).toEqual([]);
  });

  it('count what a search returns and a read opens as asked: a page changed is a case asked again', () => {
    const now = { cases, corpus };
    const page = cases.find((c) => c.pages.length > 0);
    const id = page?.pages[0] ?? '';
    const source = corpus.sources[id];
    if (page === undefined || source === undefined) throw new Error('no case reads a page');
    const then = {
      cases,
      corpus: { ...corpus, sources: { ...corpus.sources, [id]: { ...source, text: 'Another page.' } } },
    };
    expect(askedAgain(now, then)).toContain(page.id);
    expect(askedAgain(now, now)).toEqual([]);
  });

  it('refuse cases, a corpus or a prompt that are not the ones the answers were made by', () => {
    const other = casesWith(SECOND_CASE, (c) => ({ ...c, question: 'Something else?' }));
    expect(() => rescoreFolder(storedRun(CASES_TEXT), ROOT, readAt(other))).toThrow(
      'is not the file the answers were made by',
    );
    expect(() => rescoreFolder(storedRun(CASES_TEXT, { promptSha256: ZEROS }), ROOT, readAt(CASES_TEXT))).toThrow(
      'is not the one the run used',
    );
  });
});

describe('a finished journal, read and nothing more', () => {
  const header = JSON.stringify({
    kind: 'header',
    schema: 1,
    commit: COMMIT,
    dirty: false,
    diffSha256: ZEROS,
    hashes: { thresholds: ZEROS, cases: ZEROS, corpus: ZEROS },
    startedAt: '2026-12-17T00:00:00.000Z',
  });
  const first = cases[0];
  if (first === undefined) throw new Error('no case');
  const line = JSON.stringify(answerOf(first, GOOD));

  it('gives its header and its lines', () => {
    const read = journalOf(Buffer.from(`${header}\n${line}\n`));
    expect(read.header.commit).toBe(COMMIT);
    expect(read.lines).toHaveLength(1);
  });

  it('refuses a torn last line, a line of another commit and a header that names no digests', () => {
    expect(() => journalOf(Buffer.from(`${header}\n${line}`))).toThrow('is torn');
    expect(() => journalOf(Buffer.from(`${header}\n${line.replace(COMMIT, ZEROS.slice(0, COMMIT_HEX))}\n`))).toThrow(
      'was written by commit',
    );
    expect(() => journalOf(Buffer.from(`${header.replace('"cases"', '"kases"')}\n`))).toThrow('names no commit');
    expect(() => journalOf(Buffer.from(''))).toThrow('is missing');
  });
});
