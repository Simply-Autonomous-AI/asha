// The analyst's eval, its cases and its scoring (docs/plans/archive/image-generation.md R27, R28, A26): the cases file read
// strictly — each case's history its builds' records, each rendered by the director's own recordLine — each case's
// consult the director's own (analystAsk), and an answer scored as the user gets it: read by the director's own reader
// (analysisOf), then a redo corrected from the case's records by the director's own correctedRedo (the record's kind;
// a critic's b<n>e the message does not name taken as the user's own edit b<n>) and an edit by its own correctedEdit
// (the image's kind; a b<n>e the history does not hold, while it holds b<n>, taken as b<n>); CASE exactly, IMAGE as the
// director's `/channel` path and BASE as its build's name; CHANGE, the user's words in the analyst's, by whether it is
// `none`; a redo's MODEL by whether it is `other` (R32); an answer's REASON and FACT_ lines (R33, R34) ignored, as the director ignores
// it. The file holds A26's thirty cases and, as families of their own, R32's cases of "another model", at least six, four
// of them ambiguous or near misses, and R28's placement cases (as amended 2026-12-07, the owner's answer to
// image-team-correction-loop), at least three requests of several parts with where things go, each scored also by its
// items: every word group in one of the analyst's ITEM lines, so no part — above all no placement — is dropped. The bar
// is every one of them, every parameter right (R33, the owner, 2026-11-05: "The bar should be 100% pass rate"; A26's
// nine in ten withdrawn). Pure: tests/studio/image-analyst.studio.test.ts runs the
// real analyst on the studio, and tests/unit/image-analyst-eval.test.ts holds the cases and the scoring here.

import {
  analysisLines,
  analysisOf,
  analystAsk,
  buildNameOf,
  attachedEdit,
  correctedEdit,
  uploadNamedBuild,
  correctedRedo,
  imagePathOf,
  recordLine,
  type Analysis,
  type RecordCommand,
} from '../../images/image-generation-director/src/protocol.js';

/** One build of a case's channel: its name, its record's command, and its history line as the director gives it. */
export interface CaseBuild {
  readonly build: string;
  readonly command: RecordCommand;
  readonly line: string;
}

/** One case: the channel and the message as the director's classify consult carries them, and the lines expected. */
export interface AnalystCase {
  readonly id: string;
  readonly attached: readonly string[];
  readonly history: readonly CaseBuild[];
  readonly uploads: readonly string[];
  readonly message: string;
  readonly expect: Analysis;
  /** For an ambiguous case, the owner's most likely reading and why. */
  readonly ambiguous?: string;
  /** A family counted apart from A26's thirty: R32's "another model", or R28's placement (as amended 2026-12-07). */
  readonly family?: Family;
  /**
   * What the analyst's ITEM lines must hold (R28 as amended 2026-12-07): each group's words — each `a|b` any one of its
   * alternatives — all in one item, any case; undefined where the case scores no items.
   */
  readonly items?: readonly (readonly string[])[];
}

/** The families counted apart from A26's thirty. */
const FAMILIES = ['another-model', 'placement'] as const;
type Family = (typeof FAMILIES)[number];

/** The five cases, in R28's order. */
const CASES = ['new', 'edit-build', 'edit-upload', 'redo-generate', 'redo-edit'] as const;
/** How many of A26's cases of each kind the file holds, and how many of them are ambiguous (30, six each, a third). */
const PER_CASE = 6;
const AMBIGUOUS = 10;
/** R32's family: at least this many cases of "another model", and of them at least this many ambiguous or near misses. */
const ANOTHER_MODEL_MIN = 6;
const ANOTHER_MODEL_AMBIGUOUS_MIN = 4;
/** R28's placement family (as amended 2026-12-07): at least this many requests of several parts, each with its items. */
const PLACEMENT_MIN = 3;
/** A string array, or the problem. */
function strings(value: unknown, what: string): string[] {
  if (!Array.isArray(value) || !value.every((v) => typeof v === 'string'))
    throw new Error(`${what} is not a list of strings`);
  return value;
}

/** A build's name as its record's file gives it: matches "b2" and "b10e"; rejects "b2.json" and "b". Tester:
 * https://regex101.com/?regex=%5Eb%5Cd%2Be%3F%24&testString=b2%0Ab10e%0Ab2.json%0Ab */
const BUILD = /^b\d+e?$/;

/** One build of a case's history, read strictly: an object naming its build, and a record the director reads. */
function caseBuildOf(value: unknown, what: string): CaseBuild {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${what} is not an object`);
  const entry = value as Record<string, unknown>;
  const build = entry['build'];
  if (typeof build !== 'string' || !BUILD.test(build)) throw new Error(`${what} names no build (b<n> or b<n>e)`);
  const read = recordLine(`${build}.json`, JSON.stringify(entry));
  if (!read.ok) throw new Error(`${what}, ${build}, is no record the director reads: ${read.reason}`);
  // recordLine reads only a record whose command is generate or edit.
  return { build, command: entry['command'] as RecordCommand, line: read.line };
}

/** A case's history, read strictly: a list of its builds' records. */
function historyOf(value: unknown, id: string): CaseBuild[] {
  if (!Array.isArray(value)) throw new Error(`${id}'s history is not a list`);
  return value.map((entry, i) => caseBuildOf(entry, `${id}'s history entry ${String(i + 1)}`));
}

/** Whether one item holds every word of a group, each by any of its `|` alternatives, any case. */
const holds = (item: string, group: readonly string[]): boolean =>
  group.every((word) => word.split('|').some((alternative) => item.toLowerCase().includes(alternative.toLowerCase())));

/** A case's item groups, read strictly: a list of word groups, each held by the case's own expected items; a
 * placement case must name them. */
function itemGroupsOf(
  items: unknown,
  id: string,
  family: unknown,
  expected: readonly string[] | undefined,
): string[][] | undefined {
  if (items === undefined) {
    if (family === 'placement') throw new Error(`${id}: a placement case names no items`);
    return undefined;
  }
  if (!Array.isArray(items) || items.length === 0) throw new Error(`${id}: its items are not a list of word groups`);
  const groups = items.map((g, i) => strings(g, `${id}'s item group ${String(i + 1)}`));
  if (groups.some((g) => g.length === 0)) throw new Error(`${id}: an item group of no words`);
  if (!groups.every((g) => (expected ?? []).some((item) => holds(item, g))))
    throw new Error(`${id}: its expected items do not hold its word groups`);
  return groups;
}

/** One case of the file, read strictly: its fields, its expected lines a reading the director accepts. */
function caseOf(value: unknown, at: number): AnalystCase {
  if (typeof value !== 'object' || value === null) throw new Error(`case ${String(at + 1)} is not an object`);
  const c = value as Record<string, unknown>;
  const id = c['id'];
  if (typeof id !== 'string' || id === '') throw new Error(`case ${String(at + 1)} has no id`);
  const message = c['message'];
  if (typeof message !== 'string' || message === '') throw new Error(`${id} has no message`);
  const expect = c['expect'];
  if (typeof expect !== 'object' || expect === null) throw new Error(`${id} has no expected reading`);
  const read = analysisOf(analysisLines(expect as Analysis).join('\n'));
  if (!read.ok) throw new Error(`${id}: its expected reading is not one the director accepts: ${read.why}`);
  const ambiguous = c['ambiguous'];
  if (ambiguous !== undefined && (typeof ambiguous !== 'string' || ambiguous === ''))
    throw new Error(`${id}: its ambiguous reading names no reason`);
  const family = c['family'];
  if (family !== undefined && !(FAMILIES as readonly unknown[]).includes(family))
    throw new Error(`${id}: its family is none of ${FAMILIES.join(', ')}`);
  const groups = itemGroupsOf(c['items'], id, family, read.analysis.items);
  return {
    id,
    attached: strings(c['attached'], `${id}'s attached`),
    history: historyOf(c['history'], id),
    uploads: strings(c['uploads'], `${id}'s uploads`),
    message,
    expect: read.analysis,
    ...(ambiguous === undefined ? {} : { ambiguous }),
    ...(family === undefined ? {} : { family: family as Family }),
    ...(groups === undefined ? {} : { items: groups }),
  };
}

/** Whether the case's IMAGE or BASE is one its channel holds, of its case's kind (what the director checks, R28). */
function heldProblem(c: AnalystCase): string | undefined {
  const { expect } = c;
  if (expect.case === 'edit-build' && !c.history.some((b) => `/channel/${b.build}.png` === expect.image))
    return `${c.id}: its IMAGE ${expect.image} is no build in its history`;
  if (expect.case === 'edit-upload' && !c.uploads.includes(expect.image))
    return `${c.id}: its IMAGE ${expect.image} is none of its uploads`;
  if (expect.case === 'redo-generate' || expect.case === 'redo-edit') {
    const command = expect.case === 'redo-generate' ? 'generate' : 'edit';
    if (!c.history.some((b) => b.build === expect.base && b.command === command))
      return `${c.id}: its BASE ${expect.base} is no ${command} in its history`;
  }
  return undefined;
}

/** A26's thirty: six of each kind, ten ambiguous; and R32's family: at least six, four of them ambiguous. */
function countProblem(cases: readonly AnalystCase[]): string | undefined {
  const a26 = cases.filter((c) => c.family === undefined);
  const short = CASES.find((k) => a26.filter((c) => c.expect.case === k).length !== PER_CASE);
  if (short !== undefined) return `the file does not hold ${String(PER_CASE)} cases of ${short}`;
  const ambiguous = a26.filter((c) => c.ambiguous !== undefined).length;
  if (ambiguous !== AMBIGUOUS) return `the file holds ${String(ambiguous)} ambiguous cases, not ${String(AMBIGUOUS)}`;
  const another = cases.filter((c) => c.family === 'another-model');
  if (another.length < ANOTHER_MODEL_MIN)
    return `the file holds ${String(another.length)} cases of another model, fewer than ${String(ANOTHER_MODEL_MIN)}`;
  const near = another.filter((c) => c.ambiguous !== undefined).length;
  if (near < ANOTHER_MODEL_AMBIGUOUS_MIN)
    return `the file holds ${String(near)} ambiguous cases of another model, fewer than ${String(ANOTHER_MODEL_AMBIGUOUS_MIN)}`;
  const placement = cases.filter((c) => c.family === 'placement').length;
  if (placement < PLACEMENT_MIN)
    return `the file holds ${String(placement)} placement cases, fewer than ${String(PLACEMENT_MIN)}`;
  return undefined;
}

/** The cases file read strictly: A26's thirty and R32's family (countProblem), ids unique, each IMAGE or BASE held. */
export function casesOf(json: unknown): AnalystCase[] {
  const list = (json as { cases?: unknown } | null)?.cases;
  if (!Array.isArray(list)) throw new Error('the cases file has no cases list');
  const cases = list.map((c, i) => caseOf(c, i));
  const held = cases.map(heldProblem).find((p) => p !== undefined);
  if (held !== undefined) throw new Error(held);
  const ids = cases.map((c) => c.id);
  const twice = ids.find((id, i) => ids.indexOf(id) !== i);
  if (twice !== undefined) throw new Error(`the case id ${twice} is given twice`);
  const counted = countProblem(cases);
  if (counted !== undefined) throw new Error(counted);
  return cases;
}

/** The consult the director sends for a case: its own analystAsk, the history its own lines. */
export const consultOf = (c: AnalystCase): string =>
  analystAsk({ attached: c.attached, history: c.history.map((b) => b.line), uploads: c.uploads, message: c.message });

/** One answer scored: whether it parsed, its case right, and each parameter right (undefined where the case takes
 * none); the answer kept, and when it did not parse why, and when the director corrected a redo the events it logs. */
export interface Score {
  readonly id: string;
  readonly answer: string;
  readonly parsed: boolean;
  readonly why?: string;
  readonly corrected?: readonly string[];
  readonly case: boolean;
  readonly image?: boolean;
  readonly base?: boolean;
  readonly change?: boolean;
  /** A redo's MODEL line: whether it is `other` exactly when the case expects it (R32). */
  readonly model?: boolean;
  /** The ITEM lines: whether every word group of the case is in one of them (R28 as amended 2026-12-07). */
  readonly items?: boolean;
}

/** Whether the items hold every group of the case, each group in some one item; undefined for a case with none. */
export function itemsScore(c: AnalystCase, items: readonly string[] | undefined): boolean | undefined {
  if (c.items === undefined) return undefined;
  return c.items.every((group) => (items ?? []).some((item) => holds(item, group)));
}

/** Whether a CHANGE is `none`, in any case. */
const isNone = (change: string): boolean => change.trim().toLowerCase() === 'none';

/**
 * The analyst's reading as the director takes it for the case, with the events the director logs: an edit corrected
 * from the case's attachment (attachedEdit, R35), then an upload named as a build's picture no upload holds as that
 * build's (uploadNamedBuild), then from its image and the history's builds' images (correctedEdit, the channel's root
 * holding each build's image); a
 * redo whose BASE names a build of the case's history, by its name, corrected from the history's records
 * (correctedRedo); anything else as read — the director refuses a BASE it does not hold, which the expected base never
 * is.
 */
function takenOf(c: AnalystCase, analysis: Analysis): { readonly analysis: Analysis; readonly events: string[] } {
  if (analysis.case === 'new') return { analysis, events: [] };
  if ('image' in analysis) {
    const attached = attachedEdit(analysis, c.attached, c.message);
    const held = new Set(c.history.map((b) => `${b.build}.png`));
    const named = uploadNamedBuild(attached.analysis, held, new Set(c.uploads));
    const edit = correctedEdit(named.analysis, held);
    return {
      analysis: edit.analysis,
      events: [...attached.corrections, ...named.corrections, ...edit.corrections].map((k) => k.event),
    };
  }
  const name = buildNameOf(analysis.base);
  const commands = new Map(c.history.map((b) => [b.build, b.command]));
  if (name === undefined || !commands.has(name)) return { analysis, events: [] };
  const corrected = correctedRedo({ ...analysis, base: name }, c.message, commands);
  return { analysis: corrected.analysis, events: corrected.corrections.map((k) => k.event) };
}

/** An answer scored against its case (A26) as the user gets it: the director's reading, then its corrections; a
 * parameter scored only where that reading's case is the expected one, IMAGE by its `/channel` path. */
export function scoreOf(c: AnalystCase, answer: string): Score {
  const read = analysisOf(answer);
  if (!read.ok) return { id: c.id, answer, parsed: false, why: read.why, case: false };
  const taken = takenOf(c, read.analysis);
  const got = taken.analysis;
  const head = { id: c.id, answer, parsed: true, ...(taken.events.length === 0 ? {} : { corrected: taken.events }) };
  const expected = c.expect;
  if (got.case !== expected.case) return { ...head, case: false };
  const scored = itemsScore(c, got.items);
  const items = scored === undefined ? {} : { items: scored };
  if (got.case === 'new') return { ...head, case: true, ...items };
  const change = isNone(got.change) === isNone('change' in expected ? expected.change : '');
  if ('image' in got && 'image' in expected)
    return { ...head, case: true, image: imagePathOf(got.image) === imagePathOf(expected.image), change, ...items };
  if ('base' in got && 'base' in expected)
    return {
      ...head,
      case: true,
      base: got.base === expected.base,
      change,
      model: (got.model ?? 'none') === (expected.model ?? 'none'),
      ...items,
    };
  throw new Error(`${c.id}: the case ${got.case} carries neither IMAGE nor BASE`);
}

/** The run's totals (A26): cases right, the bar — every case (R33) — parameters wrong where the case is right, and
 * whether the bar is met: every case right and no parameter wrong. */
export interface Totals {
  readonly cases: number;
  readonly caseRight: number;
  readonly bar: number;
  readonly paramsWrong: readonly string[];
  readonly misses: readonly string[];
  readonly passed: boolean;
}

/** The totals of a run's scores: the misses listed by id (a wrong case, or a wrong parameter by its name). */
export function totalsOf(scores: readonly Score[]): Totals {
  const caseRight = scores.filter((s) => s.case).length;
  const paramsWrong = scores.flatMap((s) =>
    (['image', 'base', 'change', 'model', 'items'] as const)
      .filter((k) => s[k] === false)
      .map((k) => `${s.id} ${k.toUpperCase()}`),
  );
  const misses = scores.filter((s) => !s.case).map((s) => `${s.id} CASE`);
  return {
    cases: scores.length,
    caseRight,
    bar: scores.length,
    paramsWrong,
    misses: [...misses, ...paramsWrong],
    passed: caseRight === scores.length && paramsWrong.length === 0,
  };
}
