/**
 * The runner of the chat comparison (docs/plans/chat.md 6.2; R87, R176; PRINCIPLES 13, 14): the forty cases over the two
 * candidate models in turn, played by the answering loop itself (play.ts) against the model server (model.ts), every
 * finished answer written down at once (journal.ts), the table printed (table.ts), and the results promoted to
 * `<resultsDir>/<commit>/` only when every model that was measured has every answer in, and one was.
 *
 * A run is one pass by default: one answer to each case, the first seed, a quick look that passes or fails no model (R257).
 * The pass the owner decides from has as many answers to each case as the bars name (`runs`, ASHA_CHAT_RUNS=5); it goes on
 * from the answers of the pass before it (one journal for a commit) and its results are apart (`<commit>-runs-<n>`), and
 * only it puts a decision to the owner. A dirty tree's results are
 * provisional: they are kept, never put to the owner. A model whose server does not start, or answers nothing three times
 * running, is a row of its own in the table and the other model is played all the same.
 *
 * This file holds the engine and none of the machine: everything it touches that is not a file of the run (the GPU lock, git,
 * the model server, the clock, the words it says) is a `Machine` the caller gives, so the studio test gives the real one and
 * the unit tests a scripted one. The lock is the engine's first act; when somebody else holds it, nothing else starts.
 */

import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';

import type { ChatModelEntry } from '../../src/daemon/definitions/index.js';
import { ModelServerFailed, ModelServerRefused, type ModelEndpoint } from '../../src/daemon/model-server/index.js';
import { present } from '../../src/shared/assert-present.js';
import { recordedRequest, sha256 } from '../routing/record.js';
import { CANDIDATES, type Compared } from './candidates.js';
import { appendDecision, decisionOf, type DecisionRecord } from './decision.js';
import {
  Journal,
  answersAfterDeaths,
  keyOf,
  standing,
  stillToPlay,
  type Expected,
  type Hashes,
  type Why,
} from './journal.js';
import { modelChat } from './model.js';
import { Aborted, chatRecipe, playAnswer, toolOffers, type ChatRecipe, type Offers } from './play.js';
import {
  askedOf,
  casesOf,
  corpusOf,
  score,
  tally,
  thresholdsOf,
  type Asked,
  type ChatCase,
  type Corpus,
  type Run,
  type Scored,
  type Thresholds,
} from './score.js';
import {
  answers,
  rankingOf,
  tableOf,
  type Candidate,
  type Loaded,
  type NotLoaded,
  type Report,
  type Unmeasured,
} from './table.js';

/** What git says of the tree the run is made from. */
export interface Git {
  readonly commit: string;
  readonly dirty: boolean;
  /** The digest of the tree's diff against the commit and its untracked files; all zeros for a clean tree. */
  readonly diffSha256: string;
}

/** Everything the engine needs of the machine it runs on, and nothing it could do without. */
export interface Machine {
  /**
   * The GPU lock, taken as the run's first act. It throws, naming who holds it, when somebody else does; the function it
   * returns lets it go and is called when the run ends, whatever the end.
   */
  takeLock(): Promise<() => Promise<void>>;
  git(): Git;
  /** The version line of the llama-server the run measures with. */
  llamaServer(): Promise<string>;
  memoryGiB(): number;
  /** The catalogue entry of a chat model: what it needs, how it is served and how it is sampled. */
  entry(model: string): Promise<ChatModelEntry>;
  /**
   * Has the model serving, admitted as the daemon admits a start. It throws `ModelServerRefused` when the model cannot be
   * admitted beside what else is resident; any other error is the machine's own failure. Called again for a model that is
   * serving, it gives its endpoint.
   */
  serve(model: string): Promise<ModelEndpoint>;
  /**
   * Stops every model that serves, at the end of a model's turn: the machine can serve the next model after it, as often
   * as the run asks. The permanent end of the machine is not the engine's but its maker's, who made it and closes it.
   */
  stop(): Promise<void>;
  readonly fetch: typeof fetch;
  /** Milliseconds from any point; only differences are read. */
  now(): number;
  isAlive(pid: number): boolean;
  /** Where a line goes that the person watching the run reads. */
  say(line: string): void;
}

export interface Options {
  /** Where the cases, the corpus, the bars and the chat recipe are read from. */
  readonly root: string;
  /** Where whole results are promoted to: `<resultsDir>/<name>/`. */
  readonly resultsDir: string;
  /** Where the journal of a run in progress is kept: `<workDir>/<name>/`. */
  readonly workDir: string;
  /** The owner's decision queue, which the decision record is appended to. */
  readonly queueFile: string;
  /** The queue's own validator. */
  readonly validateQueue: (queue: unknown) => unknown;
  /**
   * How many answers to each case this run plays, the first seeds of the bars: one by default, which is the table the
   * owner decides from; more is the optional longer pass, which goes on from the answers already in the journal.
   */
  readonly runs?: number;
  /** A line under the table's title that the reader must have before the numbers. */
  readonly note?: string;
  /** Stops the run: the answer in hand is discarded and the run ends, to be started again. */
  readonly signal?: AbortSignal;
  /** The models this run compares, each with its option's id (default: the list of `candidates.ts`, the owner's ladder's one model). */
  readonly candidates?: readonly Compared[];
}

export interface Outcome {
  /** 0 when every model was measured, every answer is in and the results are promoted; 1 for anything else, results kept or not. */
  readonly exitCode: 0 | 1;
  readonly complete: boolean;
  readonly stopped: boolean;
  readonly table: string;
  /** The folder the results were promoted to, or null. */
  readonly results: string | null;
  readonly work: string;
  readonly decision: (DecisionRecord & { readonly priority: number }) | undefined;
}

// ---- names, and the pace of the night ------------------------------------------------------------------------------------

const DIFF_SHORT = 12;
const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
const MINUTES_PER_HOUR = 60;
const PERCENT = 100;
const PAD = 2;
const STAGING_BYTES = 4;
const SEPARATOR = '\n\n';

/** The name of the folder of a run's journal: the commit, and for a dirty tree the digest of its diff as well. */
const journalName = (git: Git): string =>
  git.dirty ? `${git.commit}-dirty-${git.diffSha256.slice(0, DIFF_SHORT)}` : git.commit;

/** The one pass is the table the owner decides from; a longer pass has the folder of its own, beside it. */
const ONE_PASS = 1;

/** The name of the folder of a run's results: the journal's name, and `-runs-<n>` for a pass of more than one answer to a case. */
export const resultsName = (git: Git, runs: number = ONE_PASS): string =>
  runs === ONE_PASS ? journalName(git) : `${journalName(git)}-runs-${String(runs)}`;

/** The number of answers to each case that `ASHA_CHAT_RUNS` asks for, or none when it is not set; anything but whole digits is an error. */
export function parseRuns(text: string | undefined): number | undefined {
  if (text === undefined) return undefined;
  const n = Number(text);
  // Only digits that read back as they were written: not "05", " 5", "1e1", "+2", "1.5" or "five".
  if (!Number.isInteger(n) || n < 1 || String(n) !== text)
    throw new Error(
      `ASHA_CHAT_RUNS must be a whole number of answers to each case, as in 5, not ${JSON.stringify(text)}`,
    );
  return n;
}

/** The results folder as the owner can open it: from the tree's root when it lies inside, else whole, with a closing slash. */
function shownPath(root: string, folder: string): string {
  const inside = relative(root, folder);
  return `${inside.startsWith('..') || isAbsolute(inside) ? folder : inside}/`;
}

export interface Progress {
  readonly done: number;
  readonly total: number;
  /** The mean wall time of the answers played, or none yet. */
  readonly paceMs: number | undefined;
  /** What is left, at that pace. */
  readonly etaMs: number | undefined;
}

/** The progress of the run: `done` of `total` answers, and the pace and time to go from the wall times of the answers played. */
export function progressOf(done: number, total: number, wallMs: readonly number[]): Progress {
  const paceMs = wallMs.length === 0 ? undefined : wallMs.reduce((sum, ms) => sum + ms, 0) / wallMs.length;
  return { done, total, paceMs, etaMs: paceMs === undefined ? undefined : (total - done) * paceMs };
}

/** A span as the owner reads it: `3 h 05 min`, `4 min 07 s`, `59 s`. */
function span(ms: number): string {
  const seconds = Math.round(ms / MS_PER_SECOND);
  const minutes = Math.floor(seconds / SECONDS_PER_MINUTE);
  const hours = Math.floor(minutes / MINUTES_PER_HOUR);
  const two = (n: number): string => String(n).padStart(PAD, '0');
  if (hours > 0) return `${String(hours)} h ${two(minutes % MINUTES_PER_HOUR)} min`;
  if (minutes > 0) return `${String(minutes)} min ${two(seconds % SECONDS_PER_MINUTE)} s`;
  return `${String(seconds)} s`;
}

/** The line said after each answer: how many are done, what is playing, the time spent, the pace and the time to go. */
export function progressLine(model: string, p: Progress, elapsedMs: number): string {
  const share = p.total === 0 ? 0 : Math.floor((p.done * PERCENT) / p.total);
  const head = `answers ${String(p.done)} of ${String(p.total)} (${String(share)} %), now ${model}; elapsed ${span(elapsedMs)}`;
  if (p.paceMs === undefined || p.etaMs === undefined) return `${head}; no pace yet`;
  return `${head}; ${(p.paceMs / MS_PER_SECOND).toFixed(1)} s an answer so far, about ${span(p.etaMs)} to go`;
}

/** The models a run compares: the options' own, or the list `candidates.ts` names. */
const comparedIn = (options: Options): readonly Compared[] => options.candidates ?? CANDIDATES;

// ---- the inputs ----------------------------------------------------------------------------------------------------------

interface Inputs {
  readonly corpus: Corpus;
  readonly cases: readonly ChatCase[];
  /** When every question of the run is asked, and in which zone (cases.json's `asked`): given to every answer, recorded. */
  readonly asked: Asked;
  /** The bars of this run: the file's, with the answers to each case and the seeds this run plays. */
  readonly bars: Thresholds;
  /** The answers to each case a verdict needs, which the bars file names: only a pass of so many puts a decision to the owner. */
  readonly verdictRuns: number;
  readonly recipe: ChatRecipe;
  readonly offers: Offers;
  /** What a journal must have been made by: the bars apart from how many answers a case has, the cases, the corpus. */
  readonly hashes: Hashes;
  /** The files as they are, for the results. */
  readonly files: Hashes;
}

/** The bars but for the number of answers to a case and their seeds: what a journal of other bars differs by, and a cut run does not. */
const barsDigest = (bars: Thresholds): string =>
  sha256(
    JSON.stringify(
      Object.entries(bars)
        .filter(([key]) => key !== 'seeds' && key !== 'runsPerCase' && key !== 'verdictRuns')
        .toSorted(([a], [b]) => a.localeCompare(b)),
    ),
  );

function inputsOf(root: string, runs: number): Inputs {
  const read = (name: string): string => readFileSync(join(root, 'evals', 'chat', name), 'utf8');
  const [thresholds, cases, corpusText] = [read('thresholds.json'), read('cases.json'), read('corpus.json')];
  const corpus = corpusOf(JSON.parse(corpusText));
  const recipe = chatRecipe(root);
  const file = thresholdsOf(JSON.parse(thresholds));
  if (runs > file.seeds.length)
    throw new Error(
      `the bars name ${String(file.seeds.length)} seeds, so a case has at most ${String(file.seeds.length)} answers, not ${String(runs)}`,
    );
  return {
    corpus,
    cases: casesOf(JSON.parse(cases), corpus),
    asked: askedOf(JSON.parse(cases)),
    bars: { ...file, runsPerCase: runs, seeds: file.seeds.slice(0, runs) },
    verdictRuns: file.runsPerCase,
    recipe,
    offers: toolOffers(recipe, root),
    hashes: { thresholds: barsDigest(file), cases: sha256(cases), corpus: sha256(corpusText) },
    files: { thresholds: sha256(thresholds), cases: sha256(cases), corpus: sha256(corpusText) },
  };
}

// ---- one run -------------------------------------------------------------------------------------------------------------

interface Session {
  readonly machine: Machine;
  readonly options: Options;
  readonly inputs: Inputs;
  readonly journal: Journal;
  readonly git: Git;
  readonly work: string;
  readonly startedMs: number;
  /** The models of this session that have no answers to count, why, and in what words. */
  readonly unmeasured: Map<string, { readonly why: Why; readonly words: string }>;
}

/** How a model's turn ended: whole, stopped by the person, or its server stopped answering. */
type Ending =
  { readonly kind: 'done' } | { readonly kind: 'stopped' } | { readonly kind: 'died'; readonly words: string };

/** The answers of a model that are not got, one after another, that end its run: the server is up and answers nothing. */
const DEAD_AFTER = 3;

/** A model's answers as the journal stands: its standing, the voids a death of its server caused forgiven. */
const standingOf = (s: Session, model: string): ReturnType<typeof standing> =>
  standing(answersAfterDeaths(s.journal.lines(), model), model);

/**
 * The model's endpoint, or why it has none and the words: the scheduler's refusal, or a start that failed. A failure of
 * any other kind is the machine's own, and is raised.
 */
async function admitted(
  machine: Machine,
  model: string,
): Promise<ModelEndpoint | { readonly why: Why; readonly words: string }> {
  try {
    return await machine.serve(model);
  } catch (error) {
    if (error instanceof ModelServerRefused) return { why: 'refused', words: error.detail };
    if (error instanceof ModelServerFailed) return { why: 'failed-to-start', words: error.message };
    throw error;
  }
}

const firstRequestFile = (work: string, model: string): string => join(work, `first-request-${model}.json`);

/** One answer played, or nothing when the run was stopped in the middle of it. */
async function playedOrStopped(
  s: Session,
  entry: ChatModelEntry,
  endpoint: ModelEndpoint,
  item: { readonly id: string; readonly seed: number },
): Promise<
  { readonly run: Run; readonly wallMs: number; readonly sha: string | null; readonly first: string | null } | undefined
> {
  const c = s.inputs.cases.find((x) => x.id === item.id);
  if (c === undefined) throw new Error(`no case ${item.id}`);
  const calls = modelChat({ fetch: s.machine.fetch, endpoint, entry, recipe: s.inputs.recipe }, item.seed);
  const began = s.machine.now();
  try {
    const run = await playAnswer({
      c,
      corpus: s.inputs.corpus,
      seed: item.seed,
      recipe: s.inputs.recipe,
      offers: s.inputs.offers,
      contextSize: entry.serve.contextSize,
      asked: s.inputs.asked,
      chat: calls.chat,
      clock: () => s.machine.now(),
      scratch: join(s.work, 'scratch'),
      ...(s.options.signal === undefined ? {} : { signal: s.options.signal }),
    });
    const sent = calls.bodies().length > 0 ? calls.firstBody() : null;
    return { run, wallMs: s.machine.now() - began, sha: sent === null ? null : sha256(sent), first: sent };
  } catch (error) {
    if (error instanceof Aborted) return undefined;
    throw error;
  }
}

/** The answers done, whatever model, and how long each took: what the progress line is made of. */
function progressNow(s: Session, model: string): string {
  const answers = s.journal.answers();
  const seeds = s.inputs.bars.seeds;
  const done = comparedIn(s.options)
    .flatMap((c) => [...standingOf(s, c.model).values()])
    .filter((x) => !x.voided && seeds.includes(x.last.seed)).length;
  const each = s.inputs.cases.length * seeds.length;
  const total = (comparedIn(s.options).length - s.unmeasured.size) * each;
  const line = progressLine(
    model,
    progressOf(
      done,
      total,
      answers.map((a) => a.wallMs),
    ),
    s.machine.now() - s.startedMs,
  );
  return line;
}

/** What a model's server is said to have done, in the words the table and the run say it in. */
const WHY_SAYS: Readonly<Record<Why, string>> = {
  refused: 'did not load',
  'failed-to-start': 'failed to start',
  died: 'failed during the run',
};

/** Tells that a model has no answers to count: to the table's reader, to the person watching, and to the journal. */
function tell(s: Session, model: string, why: Why, words: string): void {
  s.unmeasured.set(model, { why, words });
  s.journal.append({
    kind: 'did-not-load',
    commit: s.git.commit,
    model,
    words,
    at: new Date().toISOString(),
    why,
  });
  s.machine.say(`${model} ${WHY_SAYS[why]}: ${words}`);
}

/** What is said of a server that was up and answered nothing, in a row. */
const DEAD_WORDS = 'the server answered nothing three times running';

/**
 * Plays what is still owed of one model, the first owed answer each time, until nothing is owed, the run is stopped, or the
 * model's server has answered nothing `DEAD_AFTER` times running, which ends the model's turn as failed: its server is
 * served again before each replay, and no more than that.
 */
async function playOwed(
  s: Session,
  model: string,
  entry: ChatModelEntry,
  endpoint: ModelEndpoint,
  missed: number,
): Promise<Ending> {
  const held = standingOf(s, model);
  const [next] = stillToPlay(
    held,
    s.inputs.cases.map((c) => c.id),
    s.inputs.bars.seeds,
  );
  if (next === undefined) return { kind: 'done' };
  if (s.options.signal?.aborted === true) return { kind: 'stopped' };
  const played = await playedOrStopped(s, entry, endpoint, next);
  if (played === undefined) return { kind: 'stopped' };
  const mine = s.journal.answers().filter((a) => a.model === model);
  if (played.first !== null && !mine.some((a) => a.requestSha256 !== null)) {
    writeFileSync(firstRequestFile(s.work, model), JSON.stringify({ sha256: played.sha, body: played.first }));
  }
  s.journal.append({
    kind: 'answer',
    commit: s.git.commit,
    model,
    id: next.id,
    seed: next.seed,
    attempt: (held.get(keyOf(next.id, next.seed))?.attempts ?? 0) + 1,
    wallMs: played.wallMs,
    requestSha256: played.sha,
    run: played.run,
  });
  s.machine.say(progressNow(s, model));
  if (played.run.fault === undefined) return playOwed(s, model, entry, endpoint, 0);
  const good = [...held.values()].filter((x) => !x.voided && s.inputs.bars.seeds.includes(x.last.seed)).length;
  const where = `on ${next.id}, with ${answers(good)} before it (the last: ${played.run.fault.reason})`;
  if (missed + 1 >= DEAD_AFTER) return { kind: 'died', words: `${DEAD_WORDS}, ${where}` };
  // A server that was not reached may be one that died: it is asked to serve again before the answer is played again,
  // and one that cannot be started again ends the model's turn like one that stopped answering.
  const again = await admitted(s.machine, model);
  if ('why' in again)
    return {
      kind: 'died',
      words: `the server answered nothing, ${where}, and it could not be started again: ${again.words}`,
    };
  return playOwed(s, model, entry, again, missed + 1);
}

/**
 * One candidate: served, played to the end of what it owes, and stopped. A model the scheduler refuses, whose server does
 * not start or stops answering is told and left, the other still played. Says whether the run was stopped.
 */
async function playModel(s: Session, model: string): Promise<boolean> {
  const owed = stillToPlay(
    standingOf(s, model),
    s.inputs.cases.map((c) => c.id),
    s.inputs.bars.seeds,
  );
  if (owed.length === 0) return false;
  if (s.options.signal?.aborted === true) return true;
  const entry = await s.machine.entry(model);
  try {
    const served = await admitted(s.machine, model);
    if ('why' in served) {
      tell(s, model, served.why, served.words);
      return false;
    }
    const ending = await playOwed(s, model, entry, served, 0);
    if (ending.kind === 'died') tell(s, model, 'died', ending.words);
    return ending.kind === 'stopped';
  } finally {
    await s.machine.stop();
  }
}

/** The models in turn, until one is stopped; says whether the run was stopped. */
async function playAll(s: Session, models: readonly string[]): Promise<boolean> {
  const [first, ...rest] = models;
  if (first === undefined) return false;
  return (await playModel(s, first)) || playAll(s, rest);
}

// ---- the table, and what is promoted -------------------------------------------------------------------------------------

/** The scored answers of a model as the journal stands, in the order of the cases and seeds. */
function scoresOf(s: Session, model: string): { readonly scores: Scored[]; readonly replies: Loaded['replies'] } {
  const held = standingOf(s, model);
  const kept = s.inputs.cases.flatMap((c) =>
    s.inputs.bars.seeds.flatMap((seed) => {
      const found = held.get(keyOf(c.id, seed));
      return found === undefined ? [] : [{ c, standing: found }];
    }),
  );
  return {
    scores: kept.map((k) => score(k.standing.last.run, k.c, s.inputs.corpus, s.inputs.recipe.prompt)),
    replies: kept
      .filter((k) => !k.standing.voided)
      .map((k) => ({ id: k.c.id, seed: k.standing.last.seed, reply: k.standing.last.run.parts.join(SEPARATOR) })),
  };
}

/** A model's scores can be tallied only when some answer is not void and holds a claim. */
const countable = (scores: readonly Scored[]): boolean => scores.some((x) => !('voided' in x) && x.claims.length > 0);

/** Why a table has no figures for a model, for each way a model is told: the scheduler's refusal is the one with none named. */
const REASON_OF: Readonly<Record<Why, Unmeasured | undefined>> = {
  refused: undefined,
  'failed-to-start': 'failed-to-start',
  died: 'died',
};

function candidateOf(s: Session, model: string, entry: ChatModelEntry): Candidate {
  const memoryGiB = entry.serve.residentPeakGiB;
  const failed = s.unmeasured.get(model);
  if (failed !== undefined) {
    const reason = REASON_OF[failed.why];
    return { loaded: false, model, memoryGiB, words: failed.words, ...(reason === undefined ? {} : { reason }) };
  }
  const { scores, replies } = scoresOf(s, model);
  if (!countable(scores)) {
    const none: NotLoaded = {
      loaded: false,
      model,
      memoryGiB,
      words: 'no answer with a claim in it is in yet',
      reason: 'not-played',
    };
    return none;
  }
  return { loaded: true, model, memoryGiB, scores, replies, tally: tally(scores, s.inputs.bars, s.inputs.cases) };
}

const isWhole = (c: Candidate): c is Loaded => c.loaded && c.tally.missing.length === 0 && c.tally.voided.length === 0;

/** A model that could not be measured, for a reason that is its own: not one that is only not played yet. */
const couldNotBeMeasured = (c: Candidate): c is NotLoaded => !c.loaded && c.reason !== 'not-played';

/**
 * What is promoted (R243): every model measured is whole and at least one was measured; a model that could not be
 * measured is a row of its own in the results, and the run says so by failing, but its results are kept all the same.
 */
const promotable = (candidates: readonly Candidate[]): boolean =>
  candidates.some(isWhole) && candidates.every((c) => isWhole(c) || couldNotBeMeasured(c));

/** Whether a folder of results is of a run that could not measure every model, so that a fuller run of the commit replaces it. */
function partialResults(folder: string): boolean {
  const file = join(folder, 'results.json');
  if (!existsSync(file)) return false;
  const kept = JSON.parse(readFileSync(file, 'utf8')) as { models?: readonly { loaded?: boolean }[] };
  return (kept.models ?? []).some((m) => m.loaded === false);
}

function playedMsOf(s: Session): Record<string, number> {
  return Object.fromEntries(
    comparedIn(s.options).map((c) => [
      c.model,
      s.journal
        .answers()
        .filter((a) => a.model === c.model)
        .reduce((sum, a) => sum + a.wallMs, 0),
    ]),
  );
}

/** What the first request of a model was, as sent, with its digest: from the file written when it was sent. */
function firstRequestOf(s: Session, model: string): { readonly sha256: string; readonly body: unknown } {
  const expected = s.journal.answers().find((a) => a.model === model && a.requestSha256 !== null)?.requestSha256;
  const file = firstRequestFile(s.work, model);
  if (expected === undefined || expected === null)
    throw new Error(`${model}: no request was sent, so there is no first request`);
  const kept = JSON.parse(readFileSync(file, 'utf8')) as { sha256: string; body: string };
  if (sha256(kept.body) !== expected || kept.sha256 !== expected)
    throw new Error(`${file} is not the first request the journal names (${expected})`);
  return { sha256: expected, body: recordedRequest(kept.body) };
}

interface ResultsProps {
  readonly s: Session;
  readonly report: Report;
  readonly table: string;
  readonly version: string;
  readonly entries: readonly ChatModelEntry[];
  readonly decision: DecisionRecord | undefined;
}

/** The results file: what the run was, and what each model did, all of it as the journal holds it. */
function resultsFile(p: ResultsProps): unknown {
  const { s } = p;
  const { recipe, bars, files } = s.inputs;
  const playedMs = playedMsOf(s);
  return {
    schema: 1,
    commit: s.git.commit,
    dirty: s.git.dirty,
    diffSha256: s.git.diffSha256,
    ranAt: new Date().toISOString(),
    llamaServer: p.version,
    machineMemoryGiB: s.machine.memoryGiB(),
    runs: bars.runsPerCase,
    // The one moment every question was asked at (cases.json's `asked`), so the run can be played again as it was.
    asked: s.inputs.asked,
    bars: { ...bars, sha256: files },
    recipe: { promptSha256: sha256(recipe.prompt), maxTokens: recipe.maxTokens, chat: recipe.chat },
    models: p.report.candidates.map((c, i) => {
      const entry = p.entries[i];
      if (!c.loaded) return { model: c.model, loaded: false, why: c.reason ?? 'refused', words: c.words };
      if (entry === undefined) throw new Error(`${c.model} has no catalogue entry`);
      return {
        model: c.model,
        loaded: true,
        id: entry.id,
        repo: entry.repo,
        revision: entry.revision,
        contextSize: entry.serve.contextSize,
        residentPeakGiB: entry.serve.residentPeakGiB,
        sampling: { ...entry.chat, ...recipe.chat },
        answers: c.scores.length,
        playedMs: playedMs[c.model],
        firstRequest: firstRequestOf(s, c.model),
        tally: c.tally,
        scores: c.scores,
      };
    }),
    ranking: rankingOf(p.report.candidates) ?? null,
  };
}

/** Writes the results into a folder of their own and renames it to its name, so that no reader sees half of it. */
function promote(p: ResultsProps, resultsDir: string, name: string): string {
  mkdirSync(resultsDir, { recursive: true });
  const staging = join(resultsDir, `.${name}.${String(process.pid)}-${randomBytes(STAGING_BYTES).toString('hex')}`);
  mkdirSync(staging);
  try {
    writeFileSync(join(staging, 'results.json'), `${JSON.stringify(resultsFile(p), null, PAD)}\n`);
    writeFileSync(join(staging, 'table.txt'), p.table);
    copyFileSync(join(p.s.work, 'answers.jsonl'), join(staging, 'answers.jsonl'));
    if (p.decision !== undefined)
      writeFileSync(join(staging, 'decision.json'), `${JSON.stringify(p.decision, null, PAD)}\n`);
    const folder = join(resultsDir, name);
    // A folder still there is of a partial run of this commit (checked at the start): a fuller one takes its place.
    rmSync(folder, { recursive: true, force: true });
    renameSync(staging, folder);
    return folder;
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

/** Why no record goes to the owner, when none does. */
function noRecordWords(dirty: boolean, runs: number, verdictRuns: number, models: number): string {
  if (dirty) return 'no decision record: the tree was dirty, so this run is provisional and the owner is asked nothing';
  if (runs < verdictRuns)
    return `no decision record: a pass of ${String(runs)} ${runs === 1 ? 'answer' : 'answers'} to each case passes or fails no model (R257); the owner decides from the pass of ${String(verdictRuns)}, ASHA_CHAT_RUNS=${String(verdictRuns)}`;
  if (models < 2)
    return 'no decision record: one model is compared, so there is nothing for the owner to choose between';
  return 'no decision record: the result is not decided, so the owner is asked nothing yet';
}

async function runLocked(machine: Machine, options: Options, runs: number): Promise<Outcome> {
  const git = machine.git();
  const name = resultsName(git, runs);
  const folder = join(options.resultsDir, name);
  if (existsSync(folder) && !partialResults(folder))
    throw new Error(`${name} is complete already: ${folder} holds its results`);
  const version = await machine.llamaServer();
  const inputs = inputsOf(options.root, runs);
  const work = join(options.workDir, journalName(git));
  const expected: Expected = {
    commit: git.commit,
    dirty: git.dirty,
    diffSha256: git.diffSha256,
    hashes: inputs.hashes,
  };
  const journal = await Journal.open(work, expected, {
    isAlive: (pid) => machine.isAlive(pid),
    say: (line) => {
      machine.say(line);
    },
  });
  try {
    mkdirSync(join(work, 'scratch'), { recursive: true });
    const s: Session = {
      machine,
      options,
      inputs,
      journal,
      git,
      work,
      startedMs: machine.now(),
      unmeasured: new Map<string, { readonly why: Why; readonly words: string }>(),
    };
    const compared = comparedIn(options);
    const stopped = await playAll(
      s,
      compared.map((c) => c.model),
    );
    const entries = await Promise.all(compared.map((c) => machine.entry(c.model)));
    const candidates = compared.map((c, i) => candidateOf(s, c.model, present(entries[i], c.model)));
    const report: Report = {
      commit: git.commit,
      dirty: git.dirty,
      llamaServer: version,
      thresholds: inputs.bars,
      cases: inputs.cases.length,
      results: shownPath(options.root, folder),
      candidates,
      ...(options.note === undefined ? {} : { note: options.note }),
    };
    const table = tableOf(report);
    machine.say(table);
    if (!promotable(candidates)) {
      writeFileSync(join(work, 'table.txt'), table);
      machine.say(
        stopped
          ? `stopped: ${String(s.journal.answers().length)} answers are written down in ${work}; run it again with the same commit to go on`
          : `not whole: nothing is promoted; the answers written down are in ${work}, and the table is in its table.txt`,
      );
      return { exitCode: 1, complete: false, stopped, table, results: null, work, decision: undefined };
    }
    await journal.close();
    const record =
      runs === inputs.verdictRuns ? decisionOf(report, { playedMs: playedMsOf(s), candidates: compared }) : undefined;
    const results = promote({ s, report, table, version, entries, decision: record }, options.resultsDir, name);
    if (record === undefined) machine.say(noRecordWords(git.dirty, runs, inputs.verdictRuns, compared.length));
    const decision =
      record === undefined ? undefined : await appendDecision(options.queueFile, record, options.validateQueue);
    const whole = candidates.every(isWhole);
    if (!whole)
      machine.say(
        `results are kept in ${report.results} though ${candidates
          .filter(couldNotBeMeasured)
          .map((c) => c.model)
          .join(
            ' and ',
          )} was not measured; run it again from this commit (${git.commit.slice(0, DIFF_SHORT)}), not a later one, to measure it`,
      );
    return { exitCode: whole ? 0 : 1, complete: whole, stopped: false, table, results, work, decision };
  } finally {
    await journal.close();
  }
}

/** Runs the comparison on `machine`: the lock first, and whatever the end, the lock let go. */
export async function runComparison(machine: Machine, options: Options): Promise<Outcome> {
  const runs = options.runs ?? ONE_PASS;
  if (!Number.isInteger(runs) || runs < 1)
    throw new Error(`a run plays at least one answer to each case, as a whole number, not ${String(runs)}`);
  const release = await machine.takeLock();
  try {
    return await runLocked(machine, options, runs);
  } finally {
    await release();
  }
}
