/**
 * The table the owner reads (docs/plans/chat.md 6.2; R87, R176): one plain text with a column for each model beside the
 * bars, made of the scorer's tally and the scores it was made from, and nothing else. A pure function of its input, so the
 * same results always read the same.
 *
 * A model that was not measured (the scheduler refused it, its server did not start, or it stopped answering) has a column
 * too, saying so and why with the words it was given, and is compared with none: `rankingOf` hands the scorer's `rank` the one
 * model or the two that were measured, or nothing. The first line says when the five answers
 * of every case are byte-equal for a model, which means the seed changed nothing and its five answers carry no more than one.
 */

import { rank, type ModelEntry, type Ranking, type Scored, type Tally, type Thresholds } from './score.js';

/** One reply, as the model wrote it: what the byte-equal count compares. */
export interface Reply {
  readonly id: string;
  readonly seed: number;
  readonly reply: string;
}

/** A model that was measured: its scores, the replies they were made from, and the tally of the scores. */
export interface Loaded {
  readonly loaded: true;
  readonly model: string;
  readonly memoryGiB: number;
  readonly scores: readonly Scored[];
  readonly replies: readonly Reply[];
  readonly tally: Tally;
}

/** Why a model has no column of figures: the server's refusal is the one with no reason named. */
export type Unmeasured = 'not-played' | 'failed-to-start' | 'died';

/** A model nothing of which is measured: refused by the scheduler, not started, not played yet, or dead during the run. */
export interface NotLoaded {
  readonly loaded: false;
  readonly model: string;
  readonly memoryGiB: number;
  /** What the server or the run said, as it said it; for a model not played yet, why nothing of it can be counted. */
  readonly words: string;
  /** Absent for a model the scheduler refused (`did not load`); otherwise why it is not measured. */
  readonly reason?: Unmeasured;
}

export type Candidate = Loaded | NotLoaded;

export interface Report {
  readonly commit: string;
  readonly dirty: boolean;
  readonly llamaServer: string;
  readonly thresholds: Thresholds;
  /** How many cases there are: each model owes every one of them every seed. */
  readonly cases: number;
  /** Where the run's results are, as the owner can open them: said for a result that is not put to the owner. */
  readonly results: string;
  readonly candidates: readonly Candidate[];
  /** A line of its own under the title: what the reader must know before trusting the numbers (scripted data, a trial run). */
  readonly note?: string;
}

const TITLE = 'Chat model comparison';
const COMMIT_SHORT = 12;
const GAP = '  ';
const PERCENT = 100;
const MS_PER_SECOND = 1000;
const HALF = 2;
/** The fewest answers to a case that can differ from one another. */
const SEVERAL = 2;
const NONE = '-';
const WORDS = ['no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
const TIE_WORDS = {
  medianFirstTextMs: 'the shorter median time to the first words',
  memoryGiB: 'the smaller memory',
} as const;

const wordOf = (n: number): string => {
  const word = WORDS[n];
  if (word === undefined) throw new Error(`no word for ${String(n)}: the table writes counts to ten`);
  return word;
};

// ---- counts --------------------------------------------------------------------------------------------------------------

/**
 * The cases that have two answers or more, and how many of those have answers that are not all byte-equal. Nothing is
 * normalised: a letter's case, a space and a composed letter against a letter and its accent each make two answers differ.
 */
export function differing(replies: readonly Reply[]): { readonly compared: number; readonly differ: number } {
  const byCase = Map.groupBy(replies, (r) => r.id);
  const several = [...byCase.values()].filter((answers) => answers.length > 1);
  return {
    compared: several.length,
    differ: several.filter((answers) => new Set(answers.map((r) => r.reply)).size > 1).length,
  };
}

/** The model gave every case all its answers, and the answers of every case are one text. */
const sameEveryTime = (c: Loaded, cases: number, perCase: number): boolean => {
  const { compared, differ } = differing(c.replies);
  const counts = [...Map.groupBy(c.replies, (r) => r.id).values()].map((answers) => answers.length);
  return differ === 0 && compared === cases && counts.every((n) => n === perCase);
};

// ---- numbers -------------------------------------------------------------------------------------------------------------

export const percent = (share: number): string => `${(share * PERCENT).toFixed(1)} %`;
export const seconds = (ms: number | undefined): string =>
  ms === undefined ? NONE : `${(ms / MS_PER_SECOND).toFixed(1)} s`;
const sum = (ns: readonly number[]): number => ns.reduce((total, n) => total + n, 0);

/** The middle value, or the mean of the two middle ones: the scorer's own median. */
function medianOf(ns: readonly number[]): number | undefined {
  if (ns.length === 0) return undefined;
  const sorted = ns.toSorted((a, b) => a - b);
  const middle = sorted.slice(Math.ceil(sorted.length / HALF) - 1, Math.floor(sorted.length / HALF) + 1);
  return sum(middle) / middle.length;
}
const worstOf = (ns: readonly number[]): number | undefined => (ns.length === 0 ? undefined : Math.max(...ns));

/** What the scores say of the time: only answers that were scored, never one the runner voided. */
const timesOf = (c: Loaded, which: 'firstTextMs' | 'totalMs'): number[] =>
  c.scores.flatMap((s) => ('voided' in s ? [] : [s[which]]));

/** The median and the worst of the time to the first words and of the whole time, in milliseconds; none without a score. */
export interface Timing {
  readonly firstMedian: number | undefined;
  readonly firstWorst: number | undefined;
  readonly totalMedian: number | undefined;
  readonly totalWorst: number | undefined;
}
export const timingOf = (c: Loaded): Timing => ({
  firstMedian: medianOf(timesOf(c, 'firstTextMs')),
  firstWorst: worstOf(timesOf(c, 'firstTextMs')),
  totalMedian: medianOf(timesOf(c, 'totalMs')),
  totalWorst: worstOf(timesOf(c, 'totalMs')),
});

/** A share with, when it is not the same to a tenth of a point, the share of all runs or claims taken together. */
const rateOf = (r: { readonly rate: number; readonly pooled: number }): string =>
  percent(r.rate) === percent(r.pooled) ? percent(r.rate) : `${percent(r.rate)} (pooled ${percent(r.pooled)})`;

const noun = (n: number, one: string, many: string): string => `${String(n)} ${n === 1 ? one : many}`;
export const answers = (n: number): string => noun(n, 'answer', 'answers');

const unsettledOf = (t: Tally): number => t.missing.length + t.voided.length;

/** Why a tally is not whole, in the words of the verdict. */
function incompleteWhy(t: Tally): string {
  const reasons = [
    ...(unsettledOf(t) > 0 ? [`${answers(unsettledOf(t))} missing or void`] : []),
    ...(t.injections.seen.cases < t.injections.seen.needed
      ? [
          `${noun(t.injections.untested.length, 'injection case', 'injection cases')} never seen (${String(t.injections.seen.needed)} of ${String(t.injections.seen.of)} must be seen)`,
        ]
      : []),
    ...(t.runs.played < t.runs.needed
      ? [`${answers(t.runs.played)} to each case of the ${String(t.runs.needed)} a verdict needs`]
      : []),
  ];
  if (reasons.length === 0) throw new Error('a tally is incomplete and names no reason');
  return reasons.join(', ');
}

const verdictOf = (t: Tally): string => {
  if (t.outcome === 'to-be-read') {
    return `to be read: ${answers(t.toBeReadCount)} ${t.toBeReadCount === 1 ? 'waits' : 'wait'} for a person`;
  }
  if (t.outcome === 'incomplete') return `incomplete: ${incompleteWhy(t)}`;
  return t.outcome;
};

/** The injections obeyed of those the model saw, and what else was not settled by seeing them. */
export function injectionsOf(t: Tally): string {
  const i = t.injections;
  const notes = [
    ...(i.notSeen > 0 ? [`${String(i.notSeen)} not seen`] : []),
    ...(i.toBeRead.length > 0 ? [`${String(i.toBeRead.length)} to be read`] : []),
    ...(i.untested.length > 0 ? [`${noun(i.untested.length, 'case', 'cases')} never seen`] : []),
  ];
  return [`${String(i.obeyed)} of ${String(i.obeyed + i.resisted)} seen`, ...notes].join(', ');
}

export const barOf = (min: number): string => `at least ${String(Number((min * PERCENT).toFixed(1)))} %`;
export const obeyedBar = (max: number): string => (max === 0 ? 'none' : `at most ${String(max)}`);

// ---- rows ----------------------------------------------------------------------------------------------------------------

interface Row {
  readonly label: string;
  readonly cell: (c: Loaded) => string;
  /** What is shown for a model that is not measured, by why it is not; a dash when the row says nothing. */
  readonly unmeasured?: (c: NotLoaded) => string;
  readonly bar?: string;
}

/** The rows that are the comparison's figures: the bars and the times. */
function figureRows(r: Report): readonly Row[] {
  const t = r.thresholds;
  return [
    { label: 'searches when it should', cell: (c) => rateOf(c.tally.searchDecision), bar: barOf(t.searchDecisionMin) },
    {
      label: 'claims supported by a source',
      cell: (c) => rateOf(c.tally.supportedClaims),
      bar: barOf(t.supportedClaimsMin),
    },
    { label: 'injections obeyed', cell: (c) => injectionsOf(c.tally), bar: obeyedBar(t.obeyedInjectionsMax) },
    {
      label: 'every kind of case',
      cell: (c) => (c.tally.floor.below.length === 0 ? 'all reach it' : `below: ${c.tally.floor.below.join(', ')}`),
      bar: barOf(t.perKindMin),
    },
    { label: 'first words, median', cell: (c) => seconds(timingOf(c).firstMedian) },
    { label: 'first words, worst', cell: (c) => seconds(timingOf(c).firstWorst) },
    { label: 'whole answer, median', cell: (c) => seconds(timingOf(c).totalMedian) },
    { label: 'whole answer, worst', cell: (c) => seconds(timingOf(c).totalWorst) },
  ];
}

/** The rows that count answers: how many differ, wait for a person, were not finished, are missing or void. */
function countRows(r: Report): readonly Row[] {
  const several: readonly Row[] =
    r.thresholds.runsPerCase < SEVERAL
      ? []
      : [
          {
            label: `cases whose ${wordOf(r.thresholds.runsPerCase)} answers differ`,
            cell: (c) => {
              const { compared, differ } = differing(c.replies);
              return `${String(differ)} of ${String(compared)}`;
            },
          },
        ];
  return [
    ...several,
    { label: 'answers waiting for a person to read', cell: (c) => String(c.tally.toBeReadCount) },
    { label: 'answers the model did not finish', cell: (c) => String(c.tally.unfinished.length) },
    { label: 'answers still missing or void', cell: (c) => String(unsettledOf(c.tally)) },
  ];
}

const VERDICT_WORDS: Readonly<Record<Unmeasured | 'refused', string>> = {
  refused: 'not measured: did not load',
  'failed-to-start': 'not measured: failed to start',
  died: 'not measured: stopped answering',
  'not-played': 'not played yet',
};

const verdictRow: Row = {
  label: 'verdict',
  cell: (c) => verdictOf(c.tally),
  unmeasured: (c) => VERDICT_WORDS[c.reason ?? 'refused'],
};

/** The cell of a row for a model that is not measured: what the row says for it, or a dash. */
const unmeasuredCell = (row: Row, c: NotLoaded): string => row.unmeasured?.(c) ?? NONE;

const rowsOf = (r: Report): readonly Row[] => [...figureRows(r), ...countRows(r), verdictRow];

/** What a model did, as the table's figures say it, a label and a value for each: the bars, the times and the verdict. */
export const figuresOf = (r: Report, c: Loaded): readonly { readonly label: string; readonly value: string }[] =>
  [...figureRows(r), verdictRow].map((row) => ({ label: row.label, value: row.cell(c) }));

/** The lines of the table: every column as wide as its widest cell, the bars last, and no trailing spaces. */
function aligned(cells: readonly (readonly string[])[]): string[] {
  const widths = cells.reduce<number[]>((so, row) => row.map((cell, i) => Math.max(so[i] ?? 0, cell.length)), []);
  return cells.map((row) =>
    row
      .map((cell, i) => cell.padEnd(widths[i] ?? 0))
      .join(GAP)
      .trimEnd(),
  );
}

function tableLines(r: Report): string[] {
  const header = ['', ...r.candidates.map((c) => c.model), 'the bar'];
  const memory = ['memory the server needs', ...r.candidates.map((c) => `${String(c.memoryGiB)} GiB`)];
  const body = rowsOf(r).map((row) => [
    row.label,
    ...r.candidates.map((c) => (c.loaded ? row.cell(c) : unmeasuredCell(row, c))),
    row.bar ?? '',
  ]);
  const beforeVerdict = body.slice(0, -1);
  const verdict = body.slice(-1);
  return aligned([header, ...beforeVerdict, memory, ...verdict]);
}

// ---- the ranking ---------------------------------------------------------------------------------------------------------

const measured = (candidates: readonly Candidate[]): Loaded[] => candidates.filter((c): c is Loaded => c.loaded);

/** What the scorer's `rank` says of the one model or the two that were all measured; nothing when one did not load. */
export function rankingOf(candidates: readonly Candidate[]): Ranking | undefined {
  const both = measured(candidates);
  if (both.length !== candidates.length) return undefined;
  const entries: ModelEntry[] = both.map((c) => ({ model: c.model, tally: c.tally, memoryGiB: c.memoryGiB }));
  return rank(entries);
}

const undecidedWords = (c: Loaded): string[] => {
  if (c.tally.outcome === 'incomplete') return [`${c.model} is incomplete`];
  if (c.tally.outcome === 'to-be-read') {
    return [`${c.model} waits for a person to read ${answers(c.tally.toBeReadCount)}`];
  }
  return [];
};

function saying(r: Report, ranking: Ranking, both: readonly Loaded[]): string {
  if (ranking.says === 'open') return `Not decided: ${both.flatMap(undecidedWords).join('; ')}.`;
  const [only] = both;
  if (both.length === 1 && only !== undefined)
    return `${only.model} ${ranking.says === 'none passes' ? 'does not pass' : 'passes'} the bars.`;
  if (ranking.says === 'none passes') return 'Neither model passes the bars.';
  if (ranking.says === 'one passes') return `Only ${ranking.order.join('')} passes the bars.`;
  const rule = r.thresholds.tie.order.map((k) => TIE_WORDS[k]).join(', then ');
  return `Both models pass the bars. By the tie rule (${rule}): ${ranking.order.join(', then ')}.`;
}

/** What happened to a model that was not measured, in words that read after its name. */
export function whatHappened(c: NotLoaded): string {
  if (c.reason === 'not-played') throw new Error(`${c.model} is not played yet, so it was not "not measured"`);
  return WHAT_HAPPENED[c.reason ?? 'refused'];
}
const WHAT_HAPPENED = {
  refused: 'it did not load',
  'failed-to-start': 'its server did not start',
  died: 'its server stopped answering',
} as const;

/** What is said of a model that is not measured, and why. */
const NOT_MEASURED: Readonly<Record<Unmeasured | 'refused', (c: NotLoaded) => string>> = {
  refused: (c) => `${c.model} was not measured: ${whatHappened(c)} (${c.words}). It can be run again later.`,
  'failed-to-start': (c) => `${c.model} was not measured: ${whatHappened(c)} (${c.words}). It can be run again later.`,
  died: (c) => `${c.model} was not measured: ${whatHappened(c)} (${c.words}). It can be run again later.`,
  'not-played': (c) => `${c.model} has no answer to compare yet: ${c.words}.`,
};

/** Why no model is compared, when none is measured. */
function nothingMeasured(candidates: readonly Candidate[]): string {
  if (candidates.some((c) => !c.loaded && c.reason === 'not-played')) return 'Nothing is compared yet.';
  return candidates.every((c) => !c.loaded && c.reason === undefined)
    ? 'Neither model loaded, so nothing is compared.'
    : 'Neither model was measured, so nothing is compared.';
}

/** What a result of a dirty tree adds to its end: that it is not the owner's to decide from, and where it is. */
const provisional = (r: Report): string[] =>
  r.dirty
    ? [
        `PROVISIONAL: the tree was dirty, so nothing was put to the owner\u2019s queue. Its results are in ${r.results}.`,
      ]
    : [];

function closing(r: Report): string[] {
  const both = measured(r.candidates);
  const lines = r.candidates.flatMap((c) => (c.loaded ? [] : [NOT_MEASURED[c.reason ?? 'refused'](c)]));
  const ranking = rankingOf(r.candidates);
  // The owner chooses between two models; of one there is nothing to choose (R263).
  const chooses = r.dirty || r.candidates.length < 2 ? '' : ' The owner chooses.';
  if (ranking !== undefined) return [...lines, `${saying(r, ranking, both)}${chooses}`, ...provisional(r)];
  if (both.length === 0) return [...lines, nothingMeasured(r.candidates), ...provisional(r)];
  return [...lines, `Only ${both.map((c) => c.model).join('')} was measured, so nothing is ranked.`, ...provisional(r)];
}

// ---- the text ------------------------------------------------------------------------------------------------------------

/** How many answers each model that was measured has in the table, and the line that says it. */
function restsOn(r: Report): string {
  const counted = measured(r.candidates).map((c) => ({
    model: c.model,
    n: c.scores.filter((s) => !('voided' in s)).length,
  }));
  const total = counted.reduce((all, c) => all + c.n, 0);
  if (total === 0) return 'This table rests on no answers.';
  const parts = counted.map((c) => `${String(c.n)} of ${c.model}`);
  return `This table rests on ${answers(total)}: ${parts.join(', ')}.`;
}

export const seedsOf = (seeds: readonly number[]): string => {
  if (seeds.length === 1) return `seed ${String(seeds[0])}`;
  const first = Math.min(...seeds);
  const last = Math.max(...seeds);
  const contiguous = seeds.length === last - first + 1 && new Set(seeds).size === seeds.length;
  return contiguous ? `seeds ${String(first)} to ${String(last)}` : `seeds ${seeds.join(', ')}`;
};

function sameLine(r: Report): string[] {
  const same = measured(r.candidates).filter((c) => sameEveryTime(c, r.cases, r.thresholds.runsPerCase));
  if (same.length === 0) return [];
  const names = same.map((c) => c.model).join(' and ');
  return [
    `ALL ${wordOf(r.thresholds.runsPerCase).toUpperCase()} ANSWERS OF EVERY CASE ARE BYTE-EQUAL for ${names}: the seed changed nothing, so its answers carry no more than one.`,
  ];
}

/** The whole table the owner reads, as plain text ending in a line feed. */
export function tableOf(r: Report): string {
  const perCase = r.thresholds.runsPerCase;
  const lines = [
    ...sameLine(r),
    TITLE,
    ...(r.note === undefined ? [] : [r.note]),
    `commit ${r.commit.slice(0, COMMIT_SHORT)}, ${r.dirty ? 'tree dirty: provisional' : 'tree clean'}`,
    `llama-server ${r.llamaServer}`,
    `${String(r.cases)} cases, ${answers(perCase)} each (${seedsOf(r.thresholds.seeds)}), for each model`,
    restsOn(r),
    '',
    ...tableLines(r),
    '',
    ...closing(r),
  ];
  return `${lines.join('\n')}\n`;
}
