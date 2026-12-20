// The writer's choices (docs/plans/archive/image-team-decides.md A12): cases.json read strictly, and an answer scored from its
// text alone. Each case is one consult the director sends the writer, as data: which model a first picture starts on
// given what the team's notes count (R5, R6), and which correction follows a look (R10, R11). An answer passes when it
// does what the case says, when the director can use it — it reads, an edit starts from a picture there is, on a model
// that command has — and when its words pass the checks the correction eval makes of a writer's
// (evals/image-correction/score.ts), an instruction's length among them. What is wrong is named. Pure: the real writer
// answers in tests/studio/image-choice.studio.test.ts, and tests/unit/image-choice-eval.test.ts holds the cases and the
// scoring here. The bar is every case: 16 of 16.

import {
  analysisLines,
  analysisOf,
  captionHeader,
  commandText,
  correctAsk,
  correctAskOf,
  moveOf,
  orderTarget,
  placementOf,
  qualityOf,
  writerAsk,
  type Analysis,
  type CorrectAsk,
  type Look,
  type Move,
  type Quality,
  type Tries,
} from '../../images/image-generation-director/src/protocol.js';
import { kindsHeld, kindsOfItems, noteLines } from '../../images/image-generation-director/src/team-notes.js';
import type { OfferedLadder } from '../../src/shared/protocol.js';
import { paragraphMissing } from '../image-correction/score.js';

const STEPS = ['instruct', 'caption', 'correct'] as const;
const COMMANDS = ['generate', 'edit'] as const;
type Command = (typeof COMMANDS)[number];
const KINDS = ['placement', 'other'] as const;

/** What the team's notes count for one model (R4): the builds in which it made, or missed, that kind of thing. */
interface NoteCount {
  readonly command: Command;
  readonly rung: string;
  readonly kind: (typeof KINDS)[number];
  readonly made: number;
  readonly missed: number;
}

/** What an answer's words must hold: each thing by any of its `|` alternatives, and the side the request names. */
interface Says {
  readonly things: readonly string[];
  /** Where the request puts the first of `things`. */
  readonly side?: 'left' | 'right';
}

interface CaseBase {
  readonly id: string;
  readonly message: string;
  readonly analysis: Analysis;
  /** In the order their `Note:` lines stand (R5). */
  readonly notes: readonly NoteCount[];
  /** Why the consult is asked again (R10), when it is. */
  readonly askedAgain?: string;
  readonly says: Says;
}

/** A first picture's consult. `rung` lists the models its `RUNG:` line may name; none is no such line. */
interface FirstCase extends CaseBase {
  readonly step: 'instruct' | 'caption';
  readonly expect: { readonly rung: readonly string[]; readonly quality?: Quality };
}

/** A `correct` consult: the build so far, and the correction wanted — one the director can use (`usable`), or that and
 * none of those made (`new`, R11); an edit on another model than the last edit's; or an edit on `editOn`. */
interface CorrectCase extends CaseBase {
  readonly step: 'correct';
  readonly correct: {
    readonly look: Look;
    readonly edited?: string;
    readonly basis: CorrectAsk['basis'];
    readonly tries: Tries;
  };
  readonly expect: {
    readonly move: 'usable' | 'new';
    readonly anotherRung?: boolean;
    readonly editOn?: string;
  };
}

export type ChoiceCase = FirstCase | CorrectCase;

type Fields = Readonly<Record<string, unknown>>;

const fieldsOf = (value: unknown, what: string): Fields => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${what} is not an object`);
  return value as Fields;
};

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const isTexts = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((v) => typeof v === 'string' && v !== '');

function noteOf(value: unknown, id: string): NoteCount {
  const n = fieldsOf(value, `${id}: a note`);
  const known =
    (COMMANDS as readonly unknown[]).includes(n['command']) && (KINDS as readonly unknown[]).includes(n['kind']);
  if (!known || typeof n['rung'] !== 'string' || !isCount(n['made']) || !isCount(n['missed']))
    throw new Error(`${id}: a note is not a command, rung, kind and two counts`);
  return n as unknown as NoteCount;
}

/** The build a `correct` case has made so far, held to what the director itself would write and read back. */
function correctOf(value: unknown, message: string, analysis: Analysis, id: string): CorrectCase['correct'] {
  const c = fieldsOf(value, `${id}: its correct`);
  const correct = {
    look: c['look'] as Look,
    ...(c['edited'] === undefined ? {} : { edited: c['edited'] as string }),
    basis: c['basis'] as CorrectAsk['basis'],
    tries: { looked: c['looked'], tried: c['tried'] } as Tries,
  };
  const { look, basis, ...body } = correct;
  const ask = { look, basis, notes: [], body: { message, analysis, ...body } };
  const back = correctAskOf(correctAsk(ask));
  if (JSON.stringify(back.body.tries) !== JSON.stringify(correct.tries) || back.body.edited !== correct.edited)
    throw new Error(`${id}: its correct is not one the director reads back`);
  return correct;
}

function saysOf(value: unknown, id: string): Says {
  const s = fieldsOf(value, `${id}: its says`);
  if (!isTexts(s['things']) || s['things'].length === 0) throw new Error(`${id}: its says names no thing`);
  if (s['side'] !== undefined && s['side'] !== 'left' && s['side'] !== 'right')
    throw new Error(`${id}: its says names no side there is`);
  return s as unknown as Says;
}

function caseOf(value: unknown, at: number): ChoiceCase {
  const c = fieldsOf(value, `case ${String(at + 1)}`);
  const { id, message, step, askedAgain, notes } = c;
  if (typeof id !== 'string' || id === '') throw new Error(`case ${String(at + 1)} has no id`);
  if (typeof message !== 'string' || message === '') throw new Error(`${id}: it has no message`);
  if (!(STEPS as readonly unknown[]).includes(step)) throw new Error(`${id}: its step is none of ${STEPS.join(', ')}`);
  if (askedAgain !== undefined && (typeof askedAgain !== 'string' || askedAgain === ''))
    throw new Error(`${id}: it is asked again for no reason`);
  if (!Array.isArray(notes)) throw new Error(`${id}: its notes are not a list`);
  const read = analysisOf(analysisLines(c['analysis'] as Analysis).join('\n'));
  if (!read.ok) throw new Error(`${id}: its reading is not one the director accepts: ${read.why}`);
  const head = {
    id,
    message,
    analysis: read.analysis,
    notes: notes.map((n) => noteOf(n, id)),
    ...(askedAgain === undefined ? {} : { askedAgain }),
    says: saysOf(c['says'], id),
  };
  const expect = fieldsOf(c['expect'], `${id}: its expect`);
  if (step === 'correct') {
    if (expect['move'] !== 'usable' && expect['move'] !== 'new') throw new Error(`${id}: it expects no move`);
    const correct = correctOf(c['correct'], message, read.analysis, id);
    return { ...head, step, correct, expect: expect as unknown as CorrectCase['expect'] };
  }
  if (!isTexts(expect['rung'])) throw new Error(`${id}: it expects no list of rungs`);
  return { ...head, step: step as FirstCase['step'], expect: expect as unknown as FirstCase['expect'] };
}

/** The cases file read strictly: every case whole, each id once. */
export function casesOf(json: unknown): ChoiceCase[] {
  const list = fieldsOf(json, 'the cases file')['cases'];
  if (!Array.isArray(list)) throw new Error('the cases file has no cases list');
  const cases = list.map(caseOf);
  const ids = cases.map((c) => c.id);
  const twice = ids.find((id, i) => ids.indexOf(id) !== i);
  if (twice !== undefined) throw new Error(`the case id ${twice} is given twice`);
  return cases;
}

/** The consult the director sends for a case, by its own functions: the Note lines R5 takes from the case's counts. */
export function consultOf(c: ChoiceCase): string {
  const { analysis, message } = c;
  const kinds = (analysis.items ?? []).map((item) => (placementOf(item) === undefined ? 'other' : 'placement'));
  const again = c.askedAgain === undefined ? {} : { again: c.askedAgain };
  if (c.step === 'correct') {
    const { look, basis, ...body } = c.correct;
    const missed = kindsOfItems(kinds, body.tries.looked.at(-1)?.unmet ?? []);
    const notes = noteLines(c.notes, COMMANDS, missed);
    return correctAsk({ look, basis, notes, body: { message, analysis, ...body }, ...again });
  }
  const notes = noteLines(c.notes, [c.step === 'caption' ? 'generate' : 'edit'], kindsHeld(kinds));
  const image = 'image' in analysis ? { image: analysis.image } : {};
  return writerAsk({ analysis, message, ...image, ...(notes.length === 0 ? {} : { notes }), ...again });
}

/** The writer's prompt with a draft's edits (writer-draft.json): each `find` stands in it exactly once. */
export function draftedPrompt(prompt: string, draft: unknown): string {
  const edits = fieldsOf(draft, 'the draft')['edits'] as readonly { readonly find: string; readonly put: string }[];
  return edits.reduce((text, { find, put }) => {
    const parts = text.split(find);
    if (parts.length !== 2)
      throw new Error(`the draft's "${find}" stands ${String(parts.length - 1)} times in the prompt`);
    return parts.join(put);
  }, prompt);
}

/** The two commands' ladders from a pack's module.json, every rung fitting, as on the studio. */
export type Ladders = Readonly<Record<Command, OfferedLadder>>;

export function laddersOf(moduleJson: unknown): Ladders {
  const commands = fieldsOf(moduleJson, 'module.json')['commands'] as readonly {
    readonly name: string;
    readonly ladder?: Omit<OfferedLadder, 'budgetGiB' | 'rungs'> & {
      readonly rungs: readonly Omit<OfferedLadder['rungs'][number], 'fits'>[];
    };
  }[];
  const ladderOf = (name: Command): OfferedLadder => {
    const ladder = commands.find((c) => c.name === name)?.ladder;
    if (ladder === undefined) throw new Error(`module.json has no ${name} ladder`);
    const budgetGiB = Math.max(...ladder.rungs.map((r) => r.peakGiB));
    return { ...ladder, budgetGiB, rungs: ladder.rungs.map((r) => ({ ...r, fits: true })) };
  };
  return { generate: ladderOf('generate'), edit: ladderOf('edit') };
}

/** An answer scored: what is wrong with it, each by name; passed when nothing is. `read` is what it chose. */
export interface ChoiceScore {
  readonly id: string;
  readonly answer: string;
  readonly read: Readonly<Record<string, string>>;
  readonly missing: readonly string[];
  readonly passed: boolean;
}

/** An instruction's longest, as the writer's prompt asks (modules/image_generation/writer.json). */
const INSTRUCTION_MAX = 300;

/** The words that say where a thing goes, and those that say where one is. */
const GOING = new Set(['to', 'toward', 'towards', 'into']);
const STANDING = new Set(['at', 'on', 'in']);
/** What ends the phrase before its side: a mark, or a word that makes the side another thing's ("with the bench to its
 * right"). */
const ENDS = new Set([',', '.', ';', ':', 'its', 'his', 'her', 'their']);
/** The most words between such a word and its side: "to the far edge on the left". */
const REACH = 6;
/** A word, or a mark that ends a phrase. Matches "bottom", "left" and "," in "bottom-left,"; rejects "-". Tester:
 * https://regex101.com/?regex=%5Ba-z%5D%2B%7C%5B%2C.%3B%3A%5D&testString=bottom-left%2C&flags=g */
const WORD = /[a-z]+|[,.;:]/g;
/** What ends a sentence, or a clause that stands alone. Matches "." and ";"; rejects ",". Tester:
 * https://regex101.com/?regex=%5B.%3B%5D&testString=.%0A%3B%0A%2C&flags=g */
const SENTENCE_END = /[.;]/;
const isSide = (word: string | undefined): word is 'left' | 'right' => word === 'left' || word === 'right';

/** A side a text places something at: the word before it, and where the phrase starts and ends among its words. */
interface PlacedSide {
  readonly by: string;
  readonly side: 'left' | 'right';
  readonly from: number;
  readonly to: number;
}

function placedSides(words: readonly string[]): PlacedSide[] {
  return words.flatMap((by, from) => {
    if (!GOING.has(by) && !STANDING.has(by)) return [];
    const after = words.slice(from + 1, from + 1 + REACH);
    const at = after.findIndex((w) => isSide(w) || ENDS.has(w));
    const side = after[at];
    return isSide(side) ? [{ by, side, from, to: from + 1 + at }] : [];
  });
}

/** The side a caption's text puts its thing at: the one nearest the thing's name, of those it stands at, else of those
 * it goes to ("a UFO hovers far off to the left"); undefined when the text names no thing or places nothing. */
function sideStoodAt(names: readonly string[], text: string): 'left' | 'right' | undefined {
  const words: readonly string[] = text.toLowerCase().match(WORD) ?? [];
  const thing = words.findIndex((w) => names.some((n) => w.includes(n)));
  if (thing === -1) return undefined;
  const placed = placedSides(words);
  const standing = placed.filter((p) => STANDING.has(p.by));
  const distance = (p: PlacedSide): number => (p.from > thing ? p.from - thing : thing - p.to);
  return [...(standing.length > 0 ? standing : placed)].sort((a, b) => distance(a) - distance(b))[0]?.side;
}

/**
 * The side the first thing goes to (A12, ruled 2026-12-11), or undefined when the words name none. An instruction's:
 * after its last `to`, `toward` or `into`, else its last `at`, `on` or `in`, so neither "from the far left to the far
 * right" nor "now at the left, to the right" names left; with none of them its last side ("shift the lamp right"). A
 * caption moves nothing: its is where the sentence naming the thing puts it, whatever else is at the other side.
 */
function sideGoneTo(says: Says, text: string, edit: boolean): 'left' | 'right' | undefined {
  const words: readonly string[] = text.toLowerCase().match(WORD) ?? [];
  const last = words.findLast(isSide);
  if (edit) {
    const placed = placedSides(words);
    return (placed.findLast((p) => GOING.has(p.by)) ?? placed.at(-1))?.side ?? last;
  }
  const names = (says.things[0] ?? '').split('|');
  const own = text.split(SENTENCE_END).map((sentence) => sideStoodAt(names, sentence));
  return own.find((side) => side !== undefined) ?? sideStoodAt(names, text) ?? last;
}

/** What the correction eval says of a side unnamed or left open. */
const SIDE_CHECKS = new Set(['names no side', 'leaves the side open', 'a side named by no word']);

/** What an answer's words lack: the correction eval's checks, the request's own side, and an instruction's length. */
function wordsMissing(says: Says, text: string, edit: boolean): string[] {
  const { side } = says;
  const missing = paragraphMissing({ things: says.things }, text, edit);
  const named = side === undefined || sideGoneTo(says, text, edit) === side;
  return [
    // A request that places nothing needs no side, and may say "one on either side of the first".
    ...(side === undefined ? missing.filter((m) => !SIDE_CHECKS.has(m)) : missing),
    ...(named || missing.includes('names no side') ? [] : [`not the side asked, ${side}`]),
    ...(edit && text.length > INSTRUCTION_MAX
      ? [`an instruction of ${String(text.length)} characters, past ${String(INSTRUCTION_MAX)}`]
      : []),
  ];
}

/** A line of a correction's form (R10). Matches "MOVE: edit", "**Base:** b2" and "kind: colour MOVE: redraw"; rejects
 * "Move the boat". Tester:
 * https://regex101.com/?regex=%5E%5Cs*%5B*_%60%5D*(%3F%3Akind%7Cmove%7Cbase)%5B*_%60%5D*%5Cs*%3A&testString=MOVE%3A%20edit%0A**Base%3A**%20b2%0Akind%3A%20colour%20MOVE%3A%20redraw%0AMove%20the%20boat&flags=gim */
const CORRECTION_LINE = /^\s*[*_`]*(?:kind|move|base)[*_`]*\s*:/i;
/** A `RUNG:` line, read as tolerantly as `QUALITY:` is (R6). Matches "RUNG: x" and "**Rung:** `x`."; rejects "RUNGS: x".
 * Tester:
 * https://regex101.com/?regex=%5E%5Cs*%5B*_%60%5D*RUNG%5B*_%60%5D*%5Cs*%3A(.*)%24&testString=RUNG%3A%20x%0A**Rung%3A**%20%60x%60.%0ARUNGS%3A%20x&flags=gim */
const RUNG_LINE = /^\s*[*_`]*RUNG[*_`]*\s*:(.*)$/i;
/** A line that may stand before a `RUNG:` line. Matches "QUALITY: default" and "**Shape:** square"; rejects "A boat".
 * Tester:
 * https://regex101.com/?regex=%5E%5Cs*(%3F%3A%5B*_%60%5D*(%3F%3Ashape%7Cquality)%5B*_%60%5D*%5Cs*%3A%7C%24)&testString=QUALITY%3A%20default%0A**Shape%3A**%20square%0AA%20boat&flags=gim */
const HEAD_LINE = /^\s*(?:[*_`]*(?:shape|quality)[*_`]*\s*:|$)/i;
/** `RUNG:` inside a line. Matches "QUALITY: default RUNG: x"; rejects "a rung of the ladder". Tester:
 * https://regex101.com/?regex=%5CbRUNG%5B*_%60%5D*%5Cs*%3A&testString=QUALITY%3A%20default%20RUNG%3A%20x%0Aa%20rung%20of%20the%20ladder&flags=gi */
const RUNG_INSIDE = /\bRUNG[*_`]*\s*:/i;
/** Emphasis, a code span and the spaces around a value. Matches " **`" in " **`x`**"; rejects "x". Tester:
 * https://regex101.com/?regex=%5B*_%60%5Cs%5D%2B&testString=%20**%60x%60**%0Ax&flags=g */
const EMPHASIS = /[*_`\s]+/g;
/** One full stop at the end. Matches "." in "x."; rejects "x.y". Tester:
 * https://regex101.com/?regex=%5C.%24&testString=x.%0Ax.y&flags=gm */
const FULL_STOP = /\.$/;

/** A `RUNG:` line's value: its one word without emphasis or a full stop, or its words as written. */
const rungSaid = (value: string): string =>
  value.replace(EMPHASIS, ' ').trim().replace(FULL_STOP, '').trim().toLowerCase();

/** What is wrong with a first picture's `RUNG:` lines: none where the case wants a model, a line where it wants none. */
function rungMissing(expected: readonly string[], said: readonly string[]): string[] {
  if (said.length > 1) return [`${String(said.length)} RUNG: lines`];
  const [rung] = said;
  if (expected.length === 0) return rung === undefined ? [] : [`a RUNG: line, ${rung}`];
  if (rung === undefined) return ['no RUNG: line'];
  return expected.includes(rung) ? [] : [`RUNG: ${rung}, not ${expected.join(' or ')}`];
}

function firstMissing(
  c: FirstCase,
  answer: string,
): { readonly read: Readonly<Record<string, string>>; readonly missing: readonly string[] } {
  const lines = answer.split('\n');
  if (lines.some((l) => CORRECTION_LINE.test(l)))
    return { read: {}, missing: ['unread: it answers a correction, and this consult asks for no such thing'] };
  const said = lines.flatMap((l) => RUNG_LINE.exec(l)?.[1] ?? []).map(rungSaid);
  const at = lines.findIndex((l) => RUNG_LINE.test(l));
  const rest = lines.filter((l) => !RUNG_LINE.test(l)).join('\n');
  const header = c.step === 'caption' ? captionHeader(rest) : { ...qualityOf(rest), caption: qualityOf(rest).rest };
  if (header === undefined) return { read: {}, missing: ['unread: no SHAPE: line'] };
  const text = commandText(header.caption);
  if (text === '') return { read: {}, missing: [`unread: no ${c.step === 'caption' ? 'caption' : 'instruction'}`] };
  const { quality } = c.expect;
  // A quality asked wins over the notes (R8), so the model named beside one would not run.
  const unrun = c.expect.rung.length > 0 && header.quality !== 'default';
  return {
    read: { quality: header.quality, rung: said.join(', ') || 'none' },
    missing: [
      ...rungMissing(c.expect.rung, said),
      ...(lines.slice(0, Math.max(at, 0)).every((l) => HEAD_LINE.test(l)) ? [] : ['its RUNG: line after its words']),
      ...(RUNG_INSIDE.test(text) ? ['a RUNG: inside its words'] : []),
      ...(unrun ? [`refused: QUALITY: ${header.quality}, under which no named model runs`] : []),
      ...(quality === undefined || quality === header.quality ? [] : [`QUALITY: ${header.quality}, not ${quality}`]),
      ...wordsMissing(c.says, text, c.step === 'instruct'),
    ],
  };
}

/** Words compared as R11 compares them: trimmed, spaces joined, lower case. */
const plain = (text: string): string => text.trim().split(/\s+/).join(' ').toLowerCase();

/** The model a move runs on (R11): its token resolved from the last picture of its approach, as the artist does; or
 * undefined for one its command has not. The gate's own consult is on a fixture's models, held by its look line. */
function rungOf(c: CorrectCase, move: Move, ladders: Ladders): { readonly from?: string; readonly rung?: string } {
  const { look, basis, tries } = c.correct;
  const last = tries.tried.filter((a) => a.approach === move.approach).at(-1)?.rung;
  const first = move.approach === 'edit' ? look.edit : (look.generate ?? basis.pipeline);
  const from = last ?? first;
  const ladder = ladders[move.approach === 'edit' ? 'edit' : 'generate'];
  const own = from !== undefined && (move.rung === 'same' || move.rung === from);
  const rung = own ? from : orderTarget(ladder, move.rung, from);
  return { ...(from === undefined ? {} : { from }), ...(rung === undefined ? {} : { rung }) };
}

/** The picture a build's corrections start from: the one its edit was made of, or the one it drew. */
const originalOf = ({ correct: { edited, look } }: CorrectCase): string => edited ?? `/channel/b${String(look.n)}.png`;

/** The correction already made that a move repeats (R11): its approach, model, picture and words; by number from 1. */
function repeated(c: CorrectCase, move: Move, rung: string | undefined): number | undefined {
  const { tries } = c.correct;
  const started = move.base === 'original' ? originalOf(c) : `/channel/${move.base}.png`;
  const base = move.approach === 'edit' ? started : undefined;
  const at = tries.tried.findIndex(
    (a) => a.approach === move.approach && a.rung === rung && a.base === base && plain(a.text) === plain(move.text),
  );
  return at === -1 ? undefined : at + 1;
}

function correctMissing(
  c: CorrectCase,
  answer: string,
  ladders: Ladders,
): { readonly read: Readonly<Record<string, string>>; readonly missing: readonly string[] } {
  // Read as the director reads it: a BASE naming the picture its consult gives as the original is the original (R11).
  const given = moveOf(answer, originalOf(c));
  if (!given.ok) return { read: {}, missing: [`unread: ${given.why}`] };
  const { move } = given;
  const { from, rung } = rungOf(c, move, ladders);
  const edit = move.approach === 'edit';
  const held = !edit || move.base === 'original' || c.correct.tries.tried.some((a) => a.name === move.base);
  const again = c.expect.move === 'new' ? repeated(c, move, rung) : undefined;
  const { anotherRung, editOn } = c.expect;
  return {
    read: { move: move.approach, rung: rung ?? move.rung, base: edit ? move.base : 'none' },
    missing: [
      ...(held ? [] : [`refused: ${move.base} is no correction made so far`]),
      ...(rung === undefined ? [`refused: ${move.rung} is no ${edit ? 'edit' : 'generate'} model`] : []),
      ...(again === undefined ? [] : [`refused: the same move as correction ${String(again)}`]),
      ...(anotherRung === true && edit && rung === from ? [`an edit on ${rung ?? ''}, which just missed`] : []),
      ...(editOn === undefined || (edit && rung === editOn)
        ? []
        : [`${move.approach} on ${rung ?? move.rung}, not edit on ${editOn}`]),
      ...(move.why === '' ? ['gives no WHY'] : []),
      ...wordsMissing(c.says, move.text, edit),
    ],
  };
}

/** An answer scored against its case, from its text alone. */
export function scoreOf(c: ChoiceCase, answer: string, ladders: Ladders): ChoiceScore {
  const { read, missing } = c.step === 'correct' ? correctMissing(c, answer, ladders) : firstMissing(c, answer);
  return { id: c.id, answer, read, missing, passed: missing.length === 0 };
}
