/**
 * The comparison scored again from its stored answers, offline: no model, no server, nothing played (the owner's answer of
 * 17 December that let the bars be looked at again, after no model of four cleared them). A promoted results folder holds
 * every answer as the loop saved it (`answers.jsonl`), so the scorer, the cases and the bars of this tree can be put to the
 * same answers, and a change to any of them is measured on what the models already said, never on a run of its own.
 *
 * An answer is scored again only when the case still asks what it asked then: the question, the chat before it, what a
 * search returns and what a read opens are the same, byte for byte, as in the cases and the corpus the answers were made
 * by (each read at the answers' commit and checked against the journal's digests). A case asked differently now has no
 * answer to it yet: it is listed as asked again, left out of every rate, and the tally says the comparison is incomplete,
 * as it says of any case not yet played. What a case expects of the answer (its claims, what it needs to decide) may
 * change, and is what the stored answers are scored by.
 *
 * Run, from the repository's root: `node --experimental-transform-types --disable-warning=ExperimentalWarning --import
 * ./tools/demos/register.mjs evals/chat/rescore.ts <results folder>`. It prints the table and writes nothing; the files of
 * the answers' commit are read with `git show`.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { answersAfterDeaths, journalOf, keyOf, standing, type Line } from './journal.js';
import {
  casesOf,
  corpusOf,
  extractContent,
  historyOf,
  score,
  searchContent,
  sourceOf,
  tally,
  thresholdsOf,
  type ChatCase,
  type Corpus,
  type Scored,
  type Thresholds,
} from './score.js';
import { tableOf, type Candidate, type Reply, type Report } from './table.js';

/** The cases and the corpus that go together: those of the answers' commit, or this tree's. */
export interface CaseSet {
  readonly cases: readonly ChatCase[];
  readonly corpus: Corpus;
}

const SEPARATOR = '\n\n';
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
/** The query the digest asks the stand-in search with: the tool answers every query alike but for echoing it. */
const ANY_QUERY = '';

/** What the model is shown of a case, as a digest: the question, the chat before it, the search's answer and the pages. */
function askedOf(c: ChatCase, corpus: Corpus): string {
  const pages = c.pages.map((id) => sourceOf(corpus, id, c.id).url);
  return sha256(
    JSON.stringify([
      c.question,
      historyOf(c, corpus),
      searchContent(c, corpus, ANY_QUERY),
      extractContent(c, corpus, pages),
    ]),
  );
}

/** The ids of the cases this tree asks differently from the cases the answers were made by, or did not have then. */
export function askedAgain(now: CaseSet, then: CaseSet): string[] {
  const before = new Map(then.cases.map((c) => [c.id, askedOf(c, then.corpus)] as const));
  return now.cases.filter((c) => before.get(c.id) !== askedOf(c, now.corpus)).map((c) => c.id);
}

/** One model's stored answers scored by this tree: every case and seed it answered, but the cases asked again. */
function rescoreModel(p: {
  readonly lines: readonly Line[];
  readonly model: string;
  readonly now: CaseSet;
  readonly bars: Thresholds;
  readonly again: readonly string[];
  readonly prompt: string;
}): { readonly scores: Scored[]; readonly replies: Reply[] } {
  const held = standing(answersAfterDeaths(p.lines, p.model), p.model);
  const kept = p.now.cases
    .filter((c) => !p.again.includes(c.id))
    .flatMap((c) =>
      p.bars.seeds.flatMap((seed) => {
        const found = held.get(keyOf(c.id, seed));
        return found === undefined ? [] : [{ c, found }];
      }),
    );
  return {
    scores: kept.map((k) => score(k.found.last.run, k.c, p.now.corpus, p.prompt)),
    replies: kept
      .filter((k) => !k.found.voided)
      .map((k) => ({ id: k.c.id, seed: k.found.last.seed, reply: k.found.last.run.parts.join(SEPARATOR) })),
  };
}

/** What a results folder says of itself: the run's commit and tree, the server, how many answers a case has, the models. */
interface Stored {
  readonly commit: string;
  readonly dirty: boolean;
  readonly llamaServer: string;
  readonly runs: number;
  readonly recipe: { readonly promptSha256: string };
  readonly models: readonly { readonly model: string; readonly loaded: boolean; readonly residentPeakGiB?: number }[];
}

/** Reads a file of the tree at a commit: `git show <commit>:<path>` for the command, a fixed map for a test. */
export type ReadAt = (commit: string, path: string) => string;

/** A file read at the answers' commit, refused when it is not the one the journal names by its digest. */
function checkedAt(readAt: ReadAt, commit: string, path: string, digest: string): string {
  const text = readAt(commit, path);
  if (sha256(text) !== digest)
    throw new Error(`${path} at ${commit} is not the file the answers were made by (its digest is not ${digest})`);
  return text;
}

export interface Rescore {
  readonly table: string;
  readonly report: Report;
  /** The cases this tree asks differently: their stored answers are not scored. */
  readonly again: readonly string[];
}

/**
 * The results folder `folder` scored again by the tree at `root`: its cases, corpus, scorer and bars (cut to the answers a
 * case had in that run), with the system prompt the run used, read at the answers' commit and checked by its digest.
 */
export function rescoreFolder(folder: string, root: string, readAt: ReadAt): Rescore {
  const stored = JSON.parse(readFileSync(join(folder, 'results.json'), 'utf8')) as Stored;
  const { header, lines } = journalOf(readFileSync(join(folder, 'answers.jsonl')));
  if (header.commit !== stored.commit)
    throw new Error(`answers.jsonl is of commit ${header.commit}, results.json of ${stored.commit}`);
  const at = (path: string, digest: string): string => checkedAt(readAt, header.commit, path, digest);
  const thenCorpus = corpusOf(JSON.parse(at('evals/chat/corpus.json', header.hashes.corpus)));
  const then: CaseSet = {
    corpus: thenCorpus,
    cases: casesOf(JSON.parse(at('evals/chat/cases.json', header.hashes.cases)), thenCorpus),
  };
  const prompt = (JSON.parse(readAt(header.commit, 'modules/chat/chat.json')) as { prompt: string }).prompt;
  if (sha256(prompt) !== stored.recipe.promptSha256)
    throw new Error(`the prompt at ${header.commit} is not the one the run used (${stored.recipe.promptSha256})`);
  const read = (name: string): unknown =>
    JSON.parse(readFileSync(join(root, 'evals', 'chat', name), 'utf8')) as unknown;
  const corpus = corpusOf(read('corpus.json'));
  const now: CaseSet = { corpus, cases: casesOf(read('cases.json'), corpus) };
  const file = thresholdsOf(read('thresholds.json'));
  const bars: Thresholds = { ...file, runsPerCase: stored.runs, seeds: file.seeds.slice(0, stored.runs) };
  const again = askedAgain(now, then);
  const candidates = stored.models.map((m): Candidate => {
    if (!m.loaded || m.residentPeakGiB === undefined)
      throw new Error(`${m.model} was not measured in the stored run: it has no answers to score again`);
    const { scores, replies } = rescoreModel({ lines, model: m.model, now, bars, again, prompt });
    const memoryGiB = m.residentPeakGiB;
    return { loaded: true, model: m.model, memoryGiB, scores, replies, tally: tally(scores, bars, now.cases) };
  });
  const asked =
    again.length === 0
      ? 'every case asks what it asked then'
      : `${String(again.length)} asked differently now, so not scored until played again: ${again.join(', ')}`;
  const report: Report = {
    commit: header.commit,
    dirty: stored.dirty,
    llamaServer: stored.llamaServer,
    thresholds: bars,
    cases: now.cases.length,
    results: folder,
    candidates,
    note: `Scored again offline from the stored answers, by this tree's scorer, cases and bars; of its cases, ${asked}.`,
  };
  return { table: tableOf(report), report, again };
}

const ROOT = resolve(import.meta.dirname, '..', '..');
/** git's bound: a `git show` of one file. */
const GIT_BOUND_MS = 60_000;

/** A file of the tree at a commit, by `git show`. */
export function gitShow(commit: string, path: string): string {
  const result = spawnSync('git', ['show', `${commit}:${path}`], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: GIT_BOUND_MS,
  });
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0)
    throw new Error(`git show ${commit}:${path} exited ${String(result.status)}: ${result.stderr}`);
  return result.stdout;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [folder] = process.argv.slice(2);
  if (folder === undefined) throw new Error('usage: evals/chat/rescore.ts <results folder>');
  process.stdout.write(rescoreFolder(resolve(folder), ROOT, gitShow).table);
}
