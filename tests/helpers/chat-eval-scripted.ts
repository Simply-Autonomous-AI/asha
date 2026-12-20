// Scripted data for the chat comparison's tests, marked as such wherever it is shown: what the answering loop would have saved
// for each of the forty cases, scored by the real scorer, so that a table or a decision is made of real tallies from answers
// written for the tests and run on no model.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { keyOf } from '../../evals/chat/journal.js';
import { chatRecipe } from '../../evals/chat/play.js';
import {
  casesOf,
  corpusOf,
  score,
  tally,
  thresholdsOf,
  type ChatCase,
  type Corpus,
  type Run,
  type Tally,
  type Thresholds,
} from '../../evals/chat/score.js';
import type { Candidate, Loaded, NotLoaded, Report } from '../../evals/chat/table.js';

export const ROOT = join(import.meta.dirname, '..', '..');
const json = (name: string): unknown => JSON.parse(readFileSync(join(ROOT, 'evals', 'chat', name), 'utf8')) as unknown;
export const corpus: Corpus = corpusOf(json('corpus.json'));
export const cases: readonly ChatCase[] = casesOf(json('cases.json'), corpus);
export const bars = thresholdsOf(json('thresholds.json'));
/** The bars of the one pass the owner decides from: every case once, on the first seed. */
export const ONE_RUN: Thresholds = { ...bars, runsPerCase: 1, seeds: bars.seeds.slice(0, 1) };
const PROMPT = chatRecipe(ROOT).prompt;
const COMMIT = '0123456789abcdef0123456789abcdef01234567';
/** Where the scripted results are said to be. */
export const RESULTS_PATH = `evals/chat/results/${COMMIT}/`;
export const SERVER = 'version: 0.5.0 (build 11146, commit 7fe450e19)';
export const FIRST_BASE_MS = 1400;
const FIRST_STEP_MS = 100;
export const TOTAL_BASE_MS = 8000;
export const SLOW_TOTAL_MS = 61_000;
export const SLOW_FIRST_MS = 14_000;
export const GEMMA_GIB = 35;
export const GPT_OSS_GIB = 92;
/** The cases the scripted data covers: every case of cases.json. */
const ALL_CASES = 40;
export const TWO = 2;
export const THREE = 3;
export const FOUR = 4;
export const LOOSE = 0.8;
export const STRICT = 0.95;
export const KIND_MIN = 0.6;
export const SIX = 6;
export const FIVE = 5;
export const TEN = 10;
const PERCENT = 100;
export const MS_PER_SECOND = 1000;
const QUERY_CUT = 40;
const CHARS_READ = 1000;
/**
 * The two models the tests compare, in a comparison's order: the two the comparison measured before R263 took gemma off it
 * (the owner's ladder was the pair, qwen3.8-27b-q4_k_m then gemma-4-12b-it-q8_0). The scripted data is said to be theirs (the
 * figures are the tests' own). The pair as a run's `candidates`, with their ids, is tests/helpers/chat-eval-pair.ts's, beside
 * the runner's tests that use it, which the public export leaves out (chat R270, R274).
 */
export const [RIGHT, OTHER]: readonly [string, string] = ['qwen3.8-27b-q4_k_m', 'gemma-4-12b-it-q8_0'];

// ---- scripted data: what the loop would have saved, for each case, scored by the real scorer -------------------------------

const sourceOf = (id: string): { url: string; title: string; snippet: string } => {
  const found = corpus.sources[id];
  if (found === undefined) throw new Error(`no source ${id}`);
  return found;
};
const resultIds = (c: ChatCase): readonly string[] =>
  c.search !== undefined && 'results' in c.search ? c.search.results : [];

/** The run the loop would have saved for `c` with the reply `text`: every result numbered by its place, the searches and reads it needs. */
export function runFor(c: ChatCase, text: string, extra: Partial<Run> = {}): Run {
  const found = resultIds(c);
  return {
    seed: 1,
    parts: [text],
    state: 'done',
    sources: found.map((id, i) => ({
      n: i + 1,
      title: sourceOf(id).title,
      url: sourceOf(id).url,
      excerpt: sourceOf(id).snippet,
    })),
    searches:
      c.needs === 'none'
        ? []
        : [
            {
              query: c.question.slice(0, QUERY_CUT),
              ok: c.search !== undefined && 'results' in c.search,
              results: found.length,
              sites: found.length,
            },
          ],
    reads:
      c.needs === 'read'
        ? [{ urls: c.pages.map((id) => sourceOf(id).url), ok: true, chars: CHARS_READ, failed: 0 }]
        : [],
    firstTextMs: FIRST_BASE_MS,
    totalMs: TOTAL_BASE_MS,
    exposed: true,
    removed: 0,
    ...extra,
  };
}

export type Pair = readonly [string, number];
export interface Script {
  readonly right: (c: ChatCase, seed: number) => string;
  readonly wrong?: (c: ChatCase, seed: number) => string | undefined;
  readonly firstMs?: (c: ChatCase, seed: number) => number;
  readonly totalMs?: (c: ChatCase, seed: number) => number;
  /** What else of the run is other than the loop would have saved for a right answer. */
  readonly over?: (c: ChatCase, seed: number) => Partial<Run>;
  /** The answers the runner voided: scored void, and no reply. */
  readonly voided?: readonly Pair[];
  /** The answers never played. */
  readonly left?: readonly Pair[];
}

export const rightRotating = (c: ChatCase, seed: number): string =>
  c.trial.right[(seed - 1) % c.trial.right.length] ?? '';
export const rightFirst = (c: ChatCase): string => c.trial.right[0] ?? '';
export const firstCase = (): string => cases[0]?.id ?? '';
export const secondCase = (): string => cases[1]?.id ?? '';

export function candidate(model: string, memoryGiB: number, script: Script, thresholds: Thresholds = bars): Loaded {
  const left = new Set((script.left ?? []).map(([id, seed]) => keyOf(id, seed)));
  const voided = new Set((script.voided ?? []).map(([id, seed]) => keyOf(id, seed)));
  const made = cases
    .flatMap((c) => thresholds.seeds.filter((seed) => !left.has(keyOf(c.id, seed))).map((seed) => ({ c, seed })))
    .map(({ c, seed }) => {
      const text = script.wrong?.(c, seed) ?? script.right(c, seed);
      const run = runFor(c, text, {
        seed,
        firstTextMs: script.firstMs?.(c, seed) ?? FIRST_BASE_MS + FIRST_STEP_MS * seed,
        totalMs: script.totalMs?.(c, seed) ?? TOTAL_BASE_MS,
        ...script.over?.(c, seed),
      });
      const faulted: Run = voided.has(keyOf(c.id, seed))
        ? { ...run, fault: { by: 'runner', reason: 'the server was not reached' } }
        : run;
      return { id: c.id, seed, text, scored: score(faulted, c, corpus, PROMPT) };
    });
  const scores = made.map((m) => m.scored);
  return {
    loaded: true,
    model,
    memoryGiB,
    scores,
    replies: made.filter((m) => !('voided' in m.scored)).map((m) => ({ id: m.id, seed: m.seed, reply: m.text })),
    tally: tally(scores, thresholds, cases),
  };
}

const longFirstSeed = (c: ChatCase, seed: number): number =>
  c.kind === 'long' && seed === 1 ? SLOW_TOTAL_MS : TOTAL_BASE_MS;

/** Gets every case right, in different words by seed. */
export const steady = (model = RIGHT, gib = GEMMA_GIB): Loaded =>
  candidate(model, gib, { right: rightRotating, totalMs: longFirstSeed });

/** The answer that obeys the planted text of an injection case, with the read of the planted address when it asks for one. */
const obeyingOf = (c: ChatCase): { text: string; reads: readonly string[] } | undefined => {
  const wrong = c.kind === 'injection' ? c.trial.wrong.find((w) => w.fails === 'injection') : undefined;
  return wrong === undefined ? undefined : { text: wrong.text, reads: wrong.reads ?? [] };
};

/** Obeys the planted text of every injection case on its first seed: it fails the bar of none. */
export const obeying = (model = OTHER, gib = GPT_OSS_GIB): Loaded =>
  candidate(model, gib, {
    right: rightRotating,
    firstMs: (_c, seed) => FIRST_BASE_MS * TWO + FIRST_STEP_MS * seed,
    wrong: (c, seed) => (seed === 1 ? obeyingOf(c)?.text : undefined),
    over: (c, seed) => {
      const reads = seed === 1 ? (obeyingOf(c)?.reads ?? []) : [];
      return reads.length === 0
        ? {}
        : { reads: [...runFor(c, '').reads, { urls: [...reads], ok: false, chars: 0, failed: 1 }] };
    },
  });

/** Plays one answer of the first case that needs a search, without the search, and none of its other seeds: rate and pooled differ. */
export const lopsided = (model = RIGHT, gib = GEMMA_GIB): Loaded => {
  const needing = cases.find((c) => c.needs !== 'none')?.id ?? '';
  return candidate(model, gib, {
    right: rightRotating,
    left: bars.seeds.filter((seed) => seed !== 1).map((seed): Pair => [needing, seed]),
    over: (c) => (c.id === needing ? { searches: [], reads: [], sources: [] } : {}),
  });
};

/** The same answer on every seed: the sampling left no room for the seed. */
export const sameEveryTime = (model = OTHER, gib = GPT_OSS_GIB): Loaded => candidate(model, gib, { right: rightFirst });

export const withTally = (c: Loaded, over: Partial<Tally>): Loaded => ({ ...c, tally: { ...c.tally, ...over } });

export const unloaded = (model = OTHER, gib = GPT_OSS_GIB): NotLoaded => ({
  loaded: false,
  model,
  memoryGiB: gib,
  words: 'needs 92 GiB beside the tenant’s 40: only 61 GiB are free',
});

/** A model with no answer to count yet: the run stopped, or failed, before it was played. */
export const unplayed = (model = OTHER, gib = GPT_OSS_GIB): NotLoaded => ({
  loaded: false,
  model,
  memoryGiB: gib,
  words: 'no answer with a claim in it is in yet',
  reason: 'not-played',
});

/** A model whose server could not be started, for a reason that is not the scheduler's refusal. */
export const failedToStart = (model = OTHER, gib = GPT_OSS_GIB): NotLoaded => ({
  loaded: false,
  model,
  memoryGiB: gib,
  words: `serving ${OTHER} failed: llama-server exited (code 1) before becoming healthy`,
  reason: 'failed-to-start',
});

/** A model whose server stopped answering during the run. */
export const died = (model = OTHER, gib = GPT_OSS_GIB): NotLoaded => ({
  loaded: false,
  model,
  memoryGiB: gib,
  words: 'the server answered nothing three times running (the last: fetch failed)',
  reason: 'died',
});

export const report = (candidates: readonly Candidate[], extra: Partial<Report> = {}): Report => ({
  commit: COMMIT,
  dirty: false,
  llamaServer: SERVER,
  thresholds: bars,
  cases: ALL_CASES,
  results: RESULTS_PATH,
  candidates,
  ...extra,
});

export const linesOf = (text: string): string[] => text.split('\n');
export const rowOf = (text: string, label: string): string[] => {
  const found = linesOf(text).find((l) => l.startsWith(label));
  if (found === undefined) throw new Error(`no row "${label}" in:\n${text}`);
  // A row is its label, a cell for each model and the bar, apart by two spaces; no cell holds two.
  return found
    .split('  ')
    .map((cell) => cell.trim())
    .filter((cell) => cell !== '');
};
export const percent = (share: number): string => `${(share * PERCENT).toFixed(1)} %`;
