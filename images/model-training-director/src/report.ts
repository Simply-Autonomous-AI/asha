// The run's report (docs/plans/archive/model-training-team.md R17, R3c; A16): `report.html`, drawn from the ledger alone by a
// deterministic renderer. The same ledger gives the same bytes: nothing is read but the events, and no clock but
// theirs. Every text a member wrote is escaped.

import {
  endedWith,
  type LaunchEvent,
  type LedgerEvent,
  type ObjectiveEvent,
  type PreregistrationEvent,
  type VerdictEvent,
} from './ledger.js';
import { gapLine } from './gaps.js';
import { keyBound, keyBoundDays, objectivesInForce, standings, used } from './stall.js';
import type { Trained } from './vocabulary.js';

/**
 * What the report reads of the run besides its events: the base's trained recipe and weights (the `train` block's
 * defaults, `stall.ts`'s `base`), and whether the run has ended, so that an iteration still pending is settled
 * counted and the budget is counted in full (R3c).
 */
interface Run {
  readonly events: readonly LedgerEvent[];
  readonly base: Trained;
  readonly ending: boolean;
}

/** R3c's sentence, printed when the specification sets no ceiling. */
export const NO_CEILING = 'no ceiling: this run ends only by its objectives, by stalling, or by you';

const MS_A_DAY = 86_400_000;
/** Days are printed to a tenth. */
const TENTHS = 10;

const ESCAPES: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/**
 * Text as HTML: every character that could open markup or end an attribute, escaped. The pattern matches each of
 * `&`, `<`, `>`, `"` and `'` alone: in "a <b>" it matches "<" and ">"; "ab" holds no match. Tester:
 * https://regex101.com/?regex=%5B%26%3C%3E%22%27%5D&flags=g&testString=a%20%3Cb%3E%20%26%20%22c%22%20%27d%27
 */
function escape(text: string): string {
  return text.replaceAll(/[&<>"']/g, (c) => ESCAPES[c] ?? c);
}

const tenths = (x: number): string => String(Math.round(x * TENTHS) / TENTHS);
const cells = (values: readonly string[]): string => values.map((v) => `<td>${escape(v)}</td>`).join('');
const keyOf = (o: ObjectiveEvent): string => `${o.measure}@${o.set}.${String(o.version)}`;
const numbersText = (numbers: Readonly<Record<string, number>>): string =>
  Object.entries(numbers)
    .map(([key, n]) => `${key} ${String(n)}`)
    .join(', ');

function comparison(o: ObjectiveEvent): string {
  return o.compare === 'within'
    ? `within ${String(o.tolerance)} of ${String(o.value)}`
    : `${o.compare} ${String(o.value)}`;
}

function origin(o: ObjectiveEvent): string {
  if (o.from === 'job') return 'the job';
  if ('update' in o.from) return `an update, from ${numbersText(o.from.update)}`;
  return `the gap of iteration ${String(o.from.iteration)}: ${o.from.gap}`;
}

function launchOf(events: readonly LedgerEvent[]): LaunchEvent {
  const launch = events.find((e) => e.event === 'launch');
  if (launch === undefined) throw new Error('the ledger has no launch event');
  return launch;
}

/** The bound on keys (R3c) and, from the first iteration on, its days at the last iteration's hours. */
function keysLine(events: readonly LedgerEvent[]): string {
  const keys = keyBound(objectivesInForce(events));
  const last = events.findLast((e): e is VerdictEvent => e.event === 'verdict');
  const days = last === undefined ? '' : `, ${String(keyBoundDays(keys, last.wallClockHours))} days`;
  return `<p class="keys">${String(keys)} keys${days}</p>`;
}

/** The ceiling used and left, or R3c's sentence when there is none; days counted to the ledger's last event. */
function ceilingLine(run: Run, launch: LaunchEvent): string {
  const { events } = run;
  const { ceiling } = launch;
  if (ceiling === null) return `<p class="ceiling">${NO_CEILING}</p>`;
  const parts: string[] = [];
  if (ceiling.iterations !== null) {
    const all = used(events, run.ending, run.base).all;
    parts.push(
      `${String(all)} of ${String(ceiling.iterations)} iterations used, ${String(ceiling.iterations - all)} left`,
    );
  }
  if (ceiling.days !== null) {
    const last = events.at(-1) ?? launch;
    const days = (Date.parse(last.at) - Date.parse(launch.at)) / MS_A_DAY;
    parts.push(`${tenths(days)} of ${String(ceiling.days)} days used, ${tenths(ceiling.days - days)} left`);
  }
  return `<p class="ceiling">ceiling: ${parts.join('; ')}</p>`;
}

function budgetLine(run: Run, launch: LaunchEvent): string {
  const settled = used(run.events, run.ending, run.base);
  const stall = `stall: ${String(settled.stall)} of ${String(launch.stallIterations)}`;
  const { budget } = launch;
  if (budget === null) return `<p class="budget">${stall}; no budget</p>`;
  const parts = (
    [
      ['iterations', budget.iterations, settled.iterations],
      ['wall-clock hours', budget.wallClockHours, settled.wallClockHours],
      ['GPU hours', budget.gpuHours, settled.gpuHours],
    ] as const
  )
    .flatMap(([name, most, spent]) => (most === null ? [] : [[name, most, spent] as const]))
    .map(([name, most, spent]) => `${tenths(spent)} of ${String(most)} ${name} used, ${tenths(most - spent)} left`);
  return `<p class="budget">${stall}; budget: ${parts.join('; ')}</p>`;
}

/** The blocks whose jobs give a set's readings: a `served` kind's `score`, an `mlx` kind's `measure` (R10). */
const READING_BLOCKS: readonly string[] = ['score', 'measure'];

/**
 * Each threshold in force with the base's three readings: the numbers of iteration 0's `score` and `measure` jobs, in
 * the ledger's order.
 */
function thresholdsTable(events: readonly LedgerEvent[]): string {
  const values = Object.fromEntries(
    events.flatMap((e) => (e.event === 'thresholds' ? Object.entries(e.values) : [])),
  ) as Readonly<Record<string, number>>;
  const rows = Object.entries(values).map(([key, threshold]) => {
    const readings = events.flatMap((e) =>
      e.event === 'job' && e.iteration === 0 && READING_BLOCKS.includes(e.block) && e.numbers?.[key] !== undefined
        ? [String(e.numbers[key])]
        : [],
    );
    return `<tr>${cells([key, String(threshold), readings.join(', ')])}</tr>`;
  });
  return `<table class="thresholds"><tr><th>number</th><th>threshold</th><th>the base's readings</th></tr>${rows.join('')}</table>`;
}

function objectivesTable(events: readonly LedgerEvent[]): string {
  const rows = objectivesInForce(events).map((o) => `<tr>${cells([keyOf(o), comparison(o), origin(o)])}</tr>`);
  return `<table class="objectives"><tr><th>objective</th><th>to reach</th><th>from</th></tr>${rows.join('')}</table>`;
}

/** The sets in force, those an objective names, and the reported sets, the others the thresholds hold (R16). */
function setsLine(events: readonly LedgerEvent[]): string {
  const inForce = [...new Set(objectivesInForce(events).map((o) => `${o.set}.${String(o.version)}`))];
  const all = new Set(
    events.flatMap((e) =>
      e.event === 'thresholds' ? Object.keys(e.values).map((key) => key.split('@')[1] ?? key) : [],
    ),
  );
  const reported = [...all].filter((s) => !inForce.includes(s));
  const text = `sets in force: ${inForce.join(', ')}; reported: ${reported.join(', ') || 'none'}`;
  return `<p class="sets">${escape(text)}</p>`;
}

function verdictText(v: VerdictEvent): string {
  const missed = v.missed.length === 0 ? '' : `; missed ${v.missed.join(', ')}`;
  return `${v.better ? 'better' : 'not better'}${missed}`;
}

/**
 * An iteration's change (R17). A sweep (R3a, Answered 48) shows its arms' values and, once its verdict names one, the
 * arm that stands for the iteration with that arm's value: `SWEEP rank 8,32,64; arm 1: rank 32`, `SWEEP seed 1,2,3,4;
 * arm 2: seed 3`. An arm its sweep lacks is a defect of the ledger and throws.
 */
function changeText(p: PreregistrationEvent, v: VerdictEvent | undefined): string {
  const { sweep } = p;
  if (sweep === null) return [p.kind, p.target, ...(p.value === null ? [] : [String(p.value)])].join(' ');
  const arms = `SWEEP ${sweep.over} ${sweep.values.join(',')}`;
  const arm = v?.arm;
  if (arm === undefined) return arms;
  const value = sweep.values[arm];
  if (value === undefined)
    throw new Error(
      `the verdict of iteration ${String(p.iteration)} names arm ${String(arm)}, which its sweep of ${String(sweep.arms)} arms lacks`,
    );
  return `${arms}; arm ${String(arm)}: ${sweep.over} ${String(value)}`;
}

function iterationRow(p: PreregistrationEvent, v: VerdictEvent | undefined, standing: string): string {
  const change = changeText(p, v);
  const predictions = Object.entries(p.predictions)
    .map(([key, direction]) => `${key} ${direction}`)
    .join(', ');
  const finding =
    v?.finding == null
      ? 'none'
      : `${v.finding.id} ${v.finding.key} moved ${String(v.finding.moved)} against ${String(v.finding.threshold)}`;
  const values = [
    String(p.iteration),
    String(p.parent),
    change,
    predictions,
    v === undefined ? '' : numbersText(v.numbers),
    v === undefined ? 'not measured' : verdictText(v),
    finding,
    standing,
    p.text,
    v?.cause ?? '',
  ];
  return `<tr id="iteration-${String(p.iteration)}">${cells(values)}</tr>`;
}

function iterationsTable(run: Run): string {
  const { events } = run;
  const standing = new Map(standings(events, run.ending, run.base).map((s) => [s.iteration, s.standing]));
  const verdicts = new Map(
    events.filter((e): e is VerdictEvent => e.event === 'verdict').map((v) => [v.iteration, v] as const),
  );
  const rows = events
    .filter((e): e is PreregistrationEvent => e.event === 'preregistration')
    .map((p) => iterationRow(p, verdicts.get(p.iteration), standing.get(p.iteration) ?? 'running'));
  const head = [
    'iteration',
    'parent',
    'change',
    'predictions',
    'results',
    'verdict',
    'finding',
    'standing',
    'why',
    'cause',
  ];
  const heads = head.map((h) => '<th>' + h + '</th>').join('');
  return `<table class="iterations"><tr>${heads}</tr>${rows.join('')}</table>`;
}

/**
 * The intake's table (R36): each file of the `intake` event, its class, slot and reason, and where it went — `applied`'s
 * place, or `unused` with its code — a file of notes the `notes` event withheld shown withheld with its code; then each
 * finding left out with its rule (R35). Nothing when the run had no intake.
 */
function intakeTable(events: readonly LedgerEvent[]): string {
  const intake = events.find((e) => e.event === 'intake');
  if (intake?.event !== 'intake') return '';
  const notes = events.find((e) => e.event === 'notes');
  const withheld = new Map(
    notes?.event === 'notes' ? notes.files.flatMap((f) => (f.given ? [] : [[f.path, f.code ?? ''] as const])) : [],
  );
  const rows = intake.files.map((f) => {
    const code = f.applied === undefined ? undefined : withheld.get(f.path);
    let went = f.applied === undefined ? `unused: ${f.unused ?? ''}` : `applied: ${f.applied}`;
    if (code !== undefined) went = `withheld: ${code}`;
    return `<tr>${cells([f.path, f.class, f.slot ?? '', f.reason, went])}</tr>`;
  });
  const left = intake.rejected.map(
    (r) => `<tr>${cells([r.path, 'finding', String(r.index), r.rule, 'left out'])}</tr>`,
  );
  return `<table class="intake"><tr><th>file</th><th>class</th><th>slot</th><th>reason</th><th>where it went</th></tr>${[...rows, ...left].join('')}</table>`;
}

/**
 * The run's gaps (R32): what came of each, as its `gap` event says; then each gap of an iteration that met every
 * objective in force, which writes no set and is carried as named and not measured.
 */
function gapsList(events: readonly LedgerEvent[]): string {
  const tried = events.flatMap((e) =>
    e.event === 'gap' ? [`iteration ${String(e.iteration)}, ${e.by}: ${e.outcome}`] : [],
  );
  const named = events.flatMap((e) => {
    if (e.event !== 'verdict' || e.missed.length > 0) return [];
    const gap = gapLine(events, e);
    if (gap === undefined) return [];
    const n = String(e.iteration);
    return [`iteration ${n}, ${gap.by}: gap named and not measured: ${gap.line} (it met every objective)`];
  });
  const items = [...tried, ...named].map((line) => `<li>${escape(line)}</li>`);
  return items.length === 0 ? '' : `<ul class="gaps">${items.join('')}</ul>`;
}

/**
 * `report.html` for the ledger's events (R17), the base having trained `base`; a ledger whose last `result` no
 * `continued` follows is a run that has ended (R24).
 */
export function renderReport(events: readonly LedgerEvent[], base: Trained): string {
  const launch = launchOf(events);
  const result = endedWith(events);
  const run: Run = { events, base, ending: result !== null };
  const head =
    result === null
      ? ''
      : '<p class="result">' + escape(`${result.result}; best iteration ${String(result.best)}`) + '</p>';
  return [
    '<!doctype html>',
    '<html lang="en"><head><meta charset="utf-8"><title>Training run</title></head><body>',
    '<h1>Training run</h1>',
    head,
    keysLine(events),
    ceilingLine(run, launch),
    budgetLine(run, launch),
    setsLine(events),
    ...[intakeTable(events)].filter((t) => t !== ''),
    objectivesTable(events),
    thresholdsTable(events),
    iterationsTable(run),
    gapsList(events),
    '</body></html>',
    '',
  ].join('\n');
}
