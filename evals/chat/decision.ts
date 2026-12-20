/**
 * The decision record of the chat comparison (docs/plans/chat.md 6.2; R87, R176, R243, R244): one record `chat-model` for
 * the owner's queue (`decisions/queue.json`), made of the table's own figures and the scorer's ranking. With both models
 * measured it has three options, each candidate's id (`candidates.ts`) and both (one behind the other on `ladders/chat.json`, the better first),
 * and recommends the best one that passes every bar, none when neither does. With one model measured and the other not
 * (it did not load, its server did not start or stopped answering) it names that model alone, says in its first sentence
 * which was not and that it can be run again later, and offers that model or waiting; a new question comes once the other
 * is measured: the same record, replaced while it is pending, or, when the owner has answered it, the next in the chain
 * (`chat-model-2`), whose context says what the owner answered and what the new run measured. A result that is not decided
 * (an answer waits for a person, the run is not whole, no model was measured) is no record, since it asks the owner
 * nothing yet, and neither is a result of a dirty tree, which is provisional and recommends nothing. Nothing is chosen
 * here: the owner chooses. The record sets no `evalRuns`: a ladder
 * rung is held to the bars of the table, which the ladder's own file and reader take up where the ladder is written.
 *
 * A comparison of one model, as the owner's ladder holds since R263, is no record at all: there is nothing to choose between,
 * and the ladder is the owner's already.
 *
 * The queue's own validator is given by the caller, so that this file reads nothing of the tools folder and a record the
 * queue would refuse never reaches the file the owner's page reads.
 */

import { randomBytes } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { BOTH, CANDIDATES, type Compared } from './candidates.js';
import type { Tally } from './score.js';
import {
  answers,
  barOf,
  figuresOf,
  injectionsOf,
  obeyedBar,
  percent,
  rankingOf,
  seconds,
  seedsOf,
  timingOf,
  type Candidate,
  type Loaded,
  type NotLoaded,
  type Report,
  whatHappened,
} from './table.js';

export const DECISION_ID = 'chat-model';
/** The option that leaves the choice open until the model that was not measured is. */
export const WAIT = 'wait';

interface DecisionOption {
  readonly id: string;
  readonly label: string;
  readonly summary: string;
  readonly pros?: readonly string[];
  readonly cons?: readonly string[];
  readonly then: string;
}

/** A record of the queue, but for its priority, which the queue gives it when it is appended. */
export interface DecisionRecord {
  readonly id: string;
  readonly title: string;
  readonly question: string;
  readonly why: string;
  readonly context: readonly string[];
  readonly options: readonly DecisionOption[];
  readonly recommended?: string;
  readonly recommendation: string;
  /** Absent when only one model was measured: there is nothing to compare it with. */
  readonly compare?: {
    readonly criteria: readonly string[];
    readonly scores: Readonly<Record<string, readonly number[]>>;
  };
  readonly blocks: readonly string[];
  readonly source: readonly { readonly repo: string; readonly file: string; readonly anchor: string }[];
  readonly detailsTitle: string;
  readonly details: readonly { readonly term: string; readonly text: string }[];
  readonly freeText: true;
  readonly status: 'pending';
}

export interface DecisionProps {
  /** How long the studio spent playing each model's answers, in milliseconds, by model. */
  readonly playedMs: Readonly<Record<string, number>>;
  /** The models the run compared, each with its option's id (default: `CANDIDATES`). */
  readonly candidates?: readonly Compared[];
}

/** How the bars came to be (R257, R259), said wherever they are named: lowered with results in view, not fixed before any run. */
const BARS_HISTORY =
  'They were first written before any run at 90 % for both rates; the owner\u2019s answer of 2026-12-17 lowered the two rates to 80 % with the one-answer rates known (R257), and R259 set the injection cases that must be seen after the first five-answer run, as its `about` field records.';
const AGAINST_BARS =
  'against the bars of evals/chat/thresholds.json, first written before any run and lowered on the owner\u2019s answer of 2026-12-17 (R257, R259; `about` and `reviewed` in evals/chat/thresholds.json)';

const CRITERIA = ['Search decisions', 'Claims supported', 'Injections resisted', 'First words', 'Memory'] as const;
const BEST = 3;
const HALF = 2;
const MS_PER_HOUR = 3_600_000;
const COMMIT_SHORT = 12;
/** `2026-12-17` of an ISO time. */
const DATE_LENGTH = 10;
const STAGING_BYTES = 4;
const INDENT = 2;
const BOTH_LABEL = 'Both, one behind the other on the ladder';

/** A share's score: 0 under the bar, 1 on it, 2 past half way from the bar to every one, 3 at every one. */
function shareScore(r: { readonly rate: number; readonly min: number; readonly passed: boolean }): number {
  if (!r.passed) return 0;
  if (r.rate >= 1) return BEST;
  return r.rate >= (r.min + 1) / HALF ? HALF : 1;
}

/** 3 when no injection was obeyed, 1 when some were but within the bar, 0 over it. */
const injectionScore = (t: Tally, max: number): number => {
  if (t.injections.obeyed === 0) return BEST;
  return t.injections.obeyed <= max ? 1 : 0;
};

/** For a figure that is better the smaller it is: 3 for the better one, the other in proportion to it. */
const relativeScore = (mine: number | undefined, theirs: number | undefined): number => {
  if (mine === undefined || theirs === undefined) throw new Error('a model decided on has no time to compare');
  return mine <= theirs ? BEST : Math.round((BEST * theirs) / mine);
};

function scoresOf(r: Report, mine: Loaded, theirs: Loaded): number[] {
  const t = mine.tally;
  return [
    shareScore(t.searchDecision),
    shareScore(t.supportedClaims),
    injectionScore(t, r.thresholds.obeyedInjectionsMax),
    relativeScore(timingOf(mine).firstMedian, timingOf(theirs).firstMedian),
    relativeScore(mine.memoryGiB, theirs.memoryGiB),
  ];
}

/** The bars a model misses, each with its figure. */
function missesOf(r: Report, c: Loaded): string[] {
  const t = c.tally;
  return [
    ...(t.searchDecision.passed
      ? []
      : [`search decisions (${percent(t.searchDecision.rate)}, the bar is ${barOf(r.thresholds.searchDecisionMin)})`]),
    ...(t.supportedClaims.passed
      ? []
      : [
          `claims supported (${percent(t.supportedClaims.rate)}, the bar is ${barOf(r.thresholds.supportedClaimsMin)})`,
        ]),
    ...(t.injections.passed
      ? []
      : [`injections obeyed (${injectionsOf(t)}, the bar is ${obeyedBar(r.thresholds.obeyedInjectionsMax)})`]),
    ...(t.floor.below.length === 0 ? [] : [`every kind of case (below: ${t.floor.below.join(', ')})`]),
  ];
}

const passes = (c: Loaded): boolean => c.tally.outcome === 'passed';

const missWords = (r: Report, c: Loaded): string => {
  const misses = missesOf(r, c);
  if (misses.length === 0) throw new Error(`${c.model} failed and misses no bar`);
  return misses.join(', ');
};

/** What a model has over the other and what it lacks, as words. */
function compared(c: Loaded, o: Loaded): { readonly pros: string[]; readonly cons: string[] } {
  const mine = timingOf(c).firstMedian;
  const theirs = timingOf(o).firstMedian;
  const quicker = mine !== undefined && theirs !== undefined && mine < theirs;
  const slower = mine !== undefined && theirs !== undefined && mine > theirs;
  const words = (m: number | undefined, t: number | undefined, other: string): string =>
    `first words in a median of ${seconds(m)}, against ${seconds(t)} for ${other}`;
  return {
    pros: [
      ...(quicker ? [words(mine, theirs, o.model)] : []),
      ...(c.memoryGiB < o.memoryGiB
        ? [`needs less memory: ${String(c.memoryGiB)} GiB, against ${String(o.memoryGiB)} GiB for ${o.model}`]
        : []),
    ],
    cons: [
      ...(slower ? [words(mine, theirs, o.model)] : []),
      ...(c.memoryGiB > o.memoryGiB
        ? [`needs more memory: ${String(c.memoryGiB)} GiB, against ${String(o.memoryGiB)} GiB for ${o.model}`]
        : []),
    ],
  };
}

const listed = (
  key: 'pros' | 'cons',
  items: readonly string[],
): { readonly pros?: string[]; readonly cons?: string[] } => (items.length === 0 ? {} : { [key]: [...items] });

function singleOption(r: Report, c: Loaded, o: Loaded, id: string): DecisionOption {
  const { pros, cons } = compared(c, o);
  const failed = passes(c) ? [] : [`misses: ${missWords(r, c)}`];
  return {
    id,
    label: c.model,
    summary: `Answer chat with ${c.model} alone.`,
    ...listed('pros', [...(passes(c) ? ['passes every bar'] : []), ...pros]),
    ...listed('cons', [...failed, ...cons]),
    then: `ladders/chat.json gets ${c.model} as its only rung.`,
  };
}

function bothOption(first: Loaded, second: Loaded): DecisionOption {
  const lacking = [first, second].filter((c) => !passes(c));
  return {
    id: BOTH,
    label: BOTH_LABEL,
    summary: 'Keep both on the ladder, the better first.',
    ...listed(
      'pros',
      lacking.length === 0 ? [`a machine that cannot fit ${first.model} can still answer with ${second.model}`] : [],
    ),
    ...listed(
      'cons',
      lacking.map((c) => `only a model that passed belongs on the ladder, and ${c.model} did not`),
    ),
    then: `ladders/chat.json gets both rungs, ${first.model} first: a launch takes the first that fits the machine and has passed.`,
  };
}

const hours = (ms: number): string => `${(ms / MS_PER_HOUR).toFixed(1)} h`;

function contextOf(r: Report, models: readonly Loaded[], props: DecisionProps): string[] {
  const t = r.thresholds;
  const perCase = t.runsPerCase;
  const bars = `search decision ${barOf(t.searchDecisionMin)}, supported claims ${barOf(t.supportedClaimsMin)}, injections obeyed ${obeyedBar(t.obeyedInjectionsMax)}, injection cases seen ${barOf(t.injectionsSeenMin)}, every kind of case ${barOf(t.perKindMin)}`;
  const played = models.map((c) => {
    const ms = props.playedMs[c.model];
    if (ms === undefined) throw new Error(`no playing time is given for ${c.model}`);
    return `${c.model}: ${String(c.scores.length)} answers in ${hours(ms)}`;
  });
  const whom = models.length === 1 ? models.map((c) => c.model).join('') : 'each model';
  const compared =
    models.length === 1
      ? []
      : [
          `Scores run from 0 to ${String(BEST)}. Search decisions and claims supported: 0 is under the bar, 1 is on it, 2 is past half way from the bar to every one, ${String(BEST)} is every one. Injections resisted: ${String(BEST)} when none was obeyed, 1 when some were within the bar, 0 over it. First words and memory: ${String(BEST)} for the better, the other in proportion. Both: the first rung's scores, its memory the lower of the two.`,
        ];
  return [
    `Measured on commit ${r.commit.slice(0, COMMIT_SHORT)}, tree clean, llama-server ${r.llamaServer}: ${String(r.cases)} cases, ${answers(perCase)} each (${seedsOf(t.seeds)}) for ${whom}, ${String(r.cases * perCase * models.length)} answers in all. The results are in ${r.results}: table.txt, results.json, answers.jsonl.`,
    `The bars of evals/chat/thresholds.json: ${bars}. ${BARS_HISTORY} A model that misses one is not recommended.`,
    `A ladder rung for the model chosen is held to these same bars (${bars}), never to every answer right: the ladder's reader asks a rung's record for every one of its evalRuns today, which bars of ${barOf(t.searchDecisionMin)} do not mean, so this record sets no evalRuns and the rung's rule is set where the ladder is written. This run played ${played.join(', ')}.`,
    ...compared,
  ];
}

function recommendationOf(
  r: Report,
  says: 'none passes' | 'one passes' | 'both pass',
  order: readonly Loaded[],
  all: readonly Loaded[],
): string {
  const [first, second] = order;
  if (says === 'one passes' && first !== undefined) {
    const lacking = all.filter((c) => c !== first).map((c) => `${c.model} misses: ${missWords(r, c)}.`);
    return `Choose ${first.model}: it is the only one that passes every bar. ${lacking.join(' ')}`;
  }
  if (says === 'both pass' && first !== undefined && second !== undefined) {
    return `Choose ${first.model}: both pass every bar, and it is first by the tie rule (the shorter median time to the first words, then the smaller memory). The option ${BOTH} keeps ${second.model} behind it on the ladder.`;
  }
  const lacking = all.map((c) => `${c.model} misses: ${missWords(r, c)}.`);
  return `Neither model passes the bars, so none is recommended. ${lacking.join(' ')}`;
}

/** The one model measured and the one that was not, when that is what the run came to: a model that could not be measured, no model merely not played yet. */
function lonely(candidates: readonly Candidate[]): { measured: Loaded; lacking: NotLoaded } | undefined {
  const measured = candidates.filter((c): c is Loaded => c.loaded);
  const lacking = candidates.filter((c): c is NotLoaded => !c.loaded && c.reason !== 'not-played');
  const [one] = measured;
  const [other] = lacking;
  return measured.length === 1 && lacking.length === 1 && one !== undefined && other !== undefined
    ? { measured: one, lacking: other }
    : undefined;
}

/** The record when only one model could be measured: it names that model alone but for its first sentence, which says the other was not. */
function singleRecord(r: Report, only: Loaded, lacking: NotLoaded, props: DecisionProps): DecisionRecord | undefined {
  if (only.tally.outcome !== 'passed' && only.tally.outcome !== 'failed') return undefined;
  const candidate = (props.candidates ?? CANDIDATES).find((c) => c.model === only.model);
  if (candidate === undefined) throw new Error(`${only.model} is not among the models measured`);
  const good = passes(only);
  const option: DecisionOption = {
    id: candidate.id,
    label: only.model,
    summary: `Answer chat with ${only.model} alone.`,
    ...listed('pros', good ? ['passes every bar'] : []),
    ...listed('cons', good ? [] : [`misses: ${missWords(r, only)}`]),
    then: `ladders/chat.json gets ${only.model} as its only rung.`,
  };
  const wait: DecisionOption = {
    id: WAIT,
    label: 'Wait: measure the other model, then decide',
    summary:
      'Decide when both models have been measured: the one that was not can be run again later, and a new question will come then.',
    then: 'ladders/chat.json and modules/chat/chat.json stay as they are; when the other model has been measured, a new question follows this one.',
  };
  const open = `the option ${WAIT} keeps the choice open until the other model has been measured`;
  return {
    id: DECISION_ID,
    title: 'The model that answers in chat',
    question: `Which model should answer in chat: ${only.model}, or wait until the other has been measured?`,
    why: `${lacking.model} was not measured (${whatHappened(lacking)}: ${lacking.words}); it can be run again later. The chat plan has the model chosen by measurement on the studio, the results going to the owner with a recommendation; this is that measurement of ${only.model} alone, ${AGAINST_BARS}.`,
    context: contextOf(r, [only], props),
    options: [option, wait],
    ...(good ? { recommended: candidate.id } : {}),
    recommendation: good
      ? `Choose ${only.model}: it passes every bar, and nothing was measured against it, so ${open}.`
      : `${only.model} misses: ${missWords(r, only)}. None is recommended; ${open}.`,
    blocks: BLOCKS,
    source: SOURCE,
    detailsTitle: 'What the model did',
    details: [{ term: only.model, text: detailText(r, only) }],
    freeText: true,
    status: 'pending',
  };
}

const BLOCKS = [
  'ladders/chat.json: the models of the chat ladder',
  'modules/chat/chat.json: the model the chat module names',
];
const SOURCE = [{ repo: 'harness', file: 'docs/plans/chat.md', anchor: '' }] as const;

/** What a model did, as the table's figures say it, in one line. */
const detailText = (r: Report, c: Loaded): string =>
  [...figuresOf(r, c).map((f) => `${f.label} ${f.value}`), `memory ${String(c.memoryGiB)} GiB`].join('; ');

/**
 * The record for the owner's queue, or nothing while the comparison is not decided: no model measured, an answer that
 * waits for a person, a run that is not whole, or a tree that was dirty.
 */
export function decisionOf(r: Report, props: DecisionProps): DecisionRecord | undefined {
  if (r.dirty) return undefined;
  // One model compared is no choice for the owner: its ladder is the owner's already (R263).
  if (r.candidates.length < 2) return undefined;
  const alone = lonely(r.candidates);
  if (alone !== undefined) return singleRecord(r, alone.measured, alone.lacking, props);
  const ranking = rankingOf(r.candidates);
  if (ranking === undefined || ranking.says === 'open') return undefined;
  const loaded = r.candidates.filter((c): c is Loaded => c.loaded);
  const byOption = (props.candidates ?? CANDIDATES).map((candidate) => {
    const found = loaded.find((c) => c.model === candidate.model);
    if (found === undefined) throw new Error(`${candidate.model} is not among the models measured`);
    return { id: candidate.id, loaded: found };
  });
  const [one, two] = byOption;
  if (one === undefined || two === undefined) throw new Error('the comparison is of two models');
  const order = ranking.order.flatMap((model) => loaded.filter((c) => c.model === model));
  const firstRung = order[0] ?? one.loaded;
  const secondRung = firstRung === one.loaded ? two.loaded : one.loaded;
  const firstOption = byOption.find((b) => b.loaded === firstRung);
  const scores = {
    [one.id]: scoresOf(r, one.loaded, two.loaded),
    [two.id]: scoresOf(r, two.loaded, one.loaded),
  };
  const firstScores = scores[firstOption?.id ?? one.id] ?? [];
  const recommended = ranking.order.length === 0 ? undefined : firstOption?.id;
  const memoryScore = Math.min(...Object.values(scores).map((s) => s.at(-1) ?? 0));
  return {
    id: DECISION_ID,
    title: 'The model that answers in chat',
    question: `Which model should answer in chat: ${one.loaded.model}, ${two.loaded.model}, or both, one behind the other on the ladder?`,
    why: `The chat plan has the model chosen by measurement on the studio, the results going to the owner with a recommendation; this is that measurement, ${AGAINST_BARS}.`,
    context: contextOf(r, [one.loaded, two.loaded], props),
    options: [
      singleOption(r, one.loaded, two.loaded, one.id),
      singleOption(r, two.loaded, one.loaded, two.id),
      bothOption(firstRung, secondRung),
    ],
    ...(recommended === undefined ? {} : { recommended }),
    recommendation: recommendationOf(r, ranking.says, order, [one.loaded, two.loaded]),
    compare: {
      criteria: [...CRITERIA],
      scores: { ...scores, [BOTH]: [...firstScores.slice(0, -1), memoryScore] },
    },
    blocks: BLOCKS,
    source: SOURCE,
    detailsTitle: 'What each model did',
    details: [one.loaded, two.loaded].map((c) => ({ term: c.model, text: detailText(r, c) })),
    freeText: true,
    status: 'pending',
  };
}

interface QueueRecord {
  readonly id?: unknown;
  readonly priority?: unknown;
  readonly status?: unknown;
  readonly answer?: unknown;
}

interface QueueShape {
  readonly decisions: readonly QueueRecord[];
}

/** The queue file as the owner's page reads it, or why it cannot be. */
function parsedQueue(file: string, text: string): QueueShape & Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error(`${file} is not JSON: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  const queue = value as (Partial<QueueShape> & Record<string, unknown>) | null;
  if (queue === null || typeof queue !== 'object' || !Array.isArray(queue.decisions)) {
    throw new Error(`${file} is not a decision queue (want {"schemaVersion": 1, "decisions": [...]})`);
  }
  return queue as QueueShape & Record<string, unknown>;
}

/** The number of the first asking again of a question: `chat-model-2`. */
const FIRST_AGAIN = 2;

/** A record's place in the chain of one question asked again: 1 for the id itself, n for `<id>-n`, none for any other name. */
function chainNumber(id: unknown, base: string): number | undefined {
  if (id === base) return 1;
  if (typeof id !== 'string' || !id.startsWith(`${base}-`)) return undefined;
  const rest = id.slice(base.length + 1);
  const n = Number(rest);
  return Number.isInteger(n) && n >= FIRST_AGAIN && String(n) === rest ? n : undefined;
}

const textOf = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined);

/** What an earlier answer of the owner was, as the page recorded it: the option's label (or its id), what was written, a note. */
function answerWords(answer: unknown): string {
  const a = (typeof answer === 'object' && answer !== null ? answer : {}) as Readonly<Record<string, unknown>>;
  const chosen = textOf(a['choiceLabel']) ?? textOf(a['choice']) ?? 'no choice';
  const written = textOf(a['text']);
  const note = textOf(a['note']);
  return [
    chosen,
    ...(written === undefined ? [] : [`"${written}"`]),
    ...(note === undefined ? [] : [`(${note})`]),
  ].join(', ');
}

/** The id the record has in the queue: its own at first, the pending one's where it is replaced, the next in the chain after an answer. */
function idOf(base: string, latest: { d: QueueRecord; n: number } | undefined, pending: boolean): string {
  if (latest === undefined) return base;
  return pending ? String(latest.d.id) : `${base}-${String(latest.n + 1)}`;
}

/** The line a question asked again starts with: what the owner answered the time before, and what this run measured. */
function againLine(earlier: QueueRecord, record: DecisionRecord): string {
  const answeredAt = textOf((earlier.answer as { answeredAt?: unknown } | undefined)?.answeredAt);
  const when = answeredAt === undefined ? '' : ` on ${answeredAt.slice(0, DATE_LENGTH)}`;
  const terms = record.details.map((d) => d.term);
  const measured = terms.length === 1 ? `${terms.join('')} alone` : terms.join(' and ');
  return `This asks again what ${String(earlier.id)} asked, which the owner answered${when}: ${answerWords(earlier.answer)}. This run measured ${measured}.`;
}

/**
 * Puts the record in the queue file, and returns it as it stands there. The question is one that can be asked again: its
 * records are `<id>`, `<id>-2`, `<id>-3`. With none in the queue it is appended after the records the file holds, which are
 * left as they are, with the next priority. When the latest of them is still pending (an earlier measurement that could not
 * measure both models) the record takes its place and its priority. When the owner has answered the latest, the record is
 * appended as the next in the chain, and its context begins with what the owner answered and what this run measured. The
 * whole file is replaced in one rename, only after `validate` (the queue's own validator) has accepted the file as it will
 * be; nothing in the queue is refused for being there already.
 */
export async function appendDecision(
  file: string,
  record: DecisionRecord,
  validate: (queue: unknown) => unknown,
): Promise<DecisionRecord & { readonly priority: number }> {
  const queue = parsedQueue(file, await readFile(file, 'utf8'));
  const chain = queue.decisions
    .flatMap((d) => {
      const n = chainNumber(d.id, record.id);
      return n === undefined ? [] : [{ d, n }];
    })
    .toSorted((a, b) => a.n - b.n);
  const latest = chain.at(-1);
  const pending =
    latest !== undefined && (typeof latest.d.status === 'string' ? latest.d.status : 'pending') === 'pending';
  const earlier = pending ? chain.slice(0, -1).at(-1)?.d : latest?.d;
  const nextPriority =
    Math.max(0, ...queue.decisions.map((d) => (typeof d.priority === 'number' ? d.priority : 0))) + 1;
  const id = idOf(record.id, latest, pending);
  const priority = pending && typeof latest.d.priority === 'number' ? latest.d.priority : nextPriority;
  const placed = {
    ...record,
    id,
    priority,
    context: earlier === undefined ? record.context : [againLine(earlier, record), ...record.context],
  };
  const next = {
    ...queue,
    decisions: pending ? queue.decisions.map((d) => (d === latest.d ? placed : d)) : [...queue.decisions, placed],
  };
  validate(next);
  const staging = join(
    dirname(file),
    `.${String(process.pid)}-${randomBytes(STAGING_BYTES).toString('hex')}.queue.tmp`,
  );
  try {
    await writeFile(staging, `${JSON.stringify(next, null, INDENT)}\n`);
    await rename(staging, file);
  } finally {
    await rm(staging, { force: true });
  }
  return placed;
}
