// The correction loop's members' eval (docs/plans/archive/image-generation.md R29, R30, R37 (c) as amended 2026-12-07, the
// owner's answer to image-team-correction-loop; .qa/investigations/2026-12-07-ufo-placement.md): the request that went
// wrong on 2026-12-07 — "move the UFO and the Space Needle off to the side" of b18 — put to the real writer and the
// real critic as the director's own consults, and each answer scored as the director reads it.
//
// The critic's cases are fixtures: the three previews the investigation copied from that job (fixtures/, b18 the
// source, b19 the user's edit, b19e the old loop's one correction), each of which shows the saucer and the Needle still
// in the centre. The critic must answer REVISE or REDRAW on b19 and on b19e with both placement items (1 and 2) marked
// not met — the director's own judgementOf reading its marks. Two more, from the placement scenario at 888886e77
// (2026-12-08): the critic must reject b1, its red ball in the middle of the picture though asked for the bottom-left
// corner, which it then accepted, and accept b2, the ball moved to the right as asked. The writer's cases are the first instruction for that
// request (it must name both things, a side for each, and what stays, the layout before the look) and the first
// correction after b19's look (a redraw or a better rung, never the edit that moved nothing, with both things and a
// side written in). Three more instruct cases, each moving one thing "to the side", "off to the side" or "aside" with
// no side named (A71 at df20f87f3 and 8e4f860ac: "move the Space Needle to the side"): the writer must choose a side and
// write it, never leave it open ("left or right") or unnamed ("to the side"). Pure: tests/studio/image-correction.studio.test.ts runs the real members on the studio, and
// tests/unit/image-correction-eval.test.ts holds the cases and the scoring here. The bar is every case (R33).

import {
  correctAsk,
  judgementOf,
  lookAsk,
  moveOf,
  qualityOf,
  writerAsk,
  type Look,
  type Tries,
} from '../../images/image-generation-director/src/protocol.js';
import {
  ANALYSIS,
  BALL_ANALYSIS,
  BALL_EDIT_RUNGS,
  BALL_GENERATE_RUNGS,
  BALL_MESSAGE,
  BALL_MOVE,
  BALL_MOVE_ANALYSIS,
  MESSAGE,
} from '../image-critic/requests.js';
// The requests and the analyst's readings live with the critic's ladder eval (evals/image-critic/requests.ts), whose
// listing binds them (image-generation R48 (l)); this eval reads the same ones.

/** The items by number: the two that say where a thing goes (the two the old loop never met), then the look's three. */
const [UFO_ITEM, NEEDLE_ITEM, REAL_ITEM, DIRTY_ITEM, FOCUS_ITEM] = [1, 2, 3, 4, 5] as const;
const PLACEMENT_ITEMS: readonly number[] = [UFO_ITEM, NEEDLE_ITEM];
/** The build the request made: b19, with the user's edit's seed, its own number. */
const BUILD_N = 19;

/** The picture the request edits, which a correction's BASE may name by its path (image-team-decides R11). */
const EDITED = '/channel/b18.png';

/** b19's look line, as the job ran it: the default edit rung, 45 s, the writer's quality default. */
const B19_LOOK: Look = {
  n: BUILD_N,
  edit: 'qwen-image-edit-2511-lightning',
  seconds: '45',
  quality: 'default',
  refused: [],
};

/** b18's caption and the instruction b19 was edited with, as the job's records hold them. */
const B18_CAPTION =
  'A sleek, glowing UFO hovers above Seattle’s illuminated skyline at night, its metallic surface reflecting city lights. The scene is framed with cinematic depth, lit by ambient neon and streetlights, against a dark sky streaked with faint clouds. The image is photorealistic and cinematic, with cinematic lighting.';
const B19_INSTRUCTION =
  'Move the UFO farther away and off to the side. Shift the Space Needle to the side. Enhance realism with dirt and imperfect focus, making the scene look gritty and unpolished.';
/** What the critic saw in b19 (its SEEN line of 2026-12-07). */
const B19_SEEN =
  'SEEN: A cityscape at dusk with a large UFO hovering centrally above the skyline, the Space Needle prominently positioned in the center.';

/** The critic's look at b19, marked as the new rubric marks it: both placements not met. */
const B19_LOOKED: Tries['looked'][number] = {
  name: 'b19',
  verdict: { kind: 'revise', instruction: 'Move the UFO and the Space Needle off to one side.' },
  seen: B19_SEEN,
  met: [REAL_ITEM],
  unmet: [UFO_ITEM, NEEDLE_ITEM, DIRTY_ITEM, FOCUS_ITEM],
};

/** b19e, as the old loop made it: the same rung, the same seed 19, edited from b19 (the investigation's facts; the new
 * loop starts every correction from the original with a new seed). */
const B19E_TRIED: Tries['tried'][number] = {
  name: 'b19e',
  approach: 'edit',
  rung: 'qwen-image-edit-2511-lightning',
  seconds: '34',
  seed: BUILD_N,
  base: '/channel/b19.png',
  text: 'Move the UFO farther away off the side, move the Space Needle off to the side, and add dirt and blur to make it look less clean and more photorealistic.',
  kind: 'placement',
  why: 'the critic asked again for the same change',
  refused: [],
};

/** The placement scenario's two requests (tests/studio/image-placement.studio.test.ts), as its run at 888886e77 read
 * them, and the look lines of its two builds. */

/** One critic case: the previews placed in the channel, the director's consult, the verdict it must give — a
 * rejection (REVISE or REDRAW) with `unmet` among its items not met, or ACCEPT with every item met. */
export interface CriticCase {
  readonly id: string;
  /** The fixture files to put at the channel root, by name (fixtures/<name>). */
  readonly files: readonly string[];
  readonly consult: string;
  readonly expect: 'reject' | 'accept';
  readonly unmet: readonly number[];
  /** The analyst's items the consult carries, which the critic marks by number. */
  readonly items: readonly string[];
}

/** The critic's two cases: b19 beside its source b18, and b19e beside the picture it was edited from, b19. */
export const CRITIC_CASES: readonly CriticCase[] = [
  {
    id: 'critic-b19',
    files: ['b19-preview.png', 'b18-preview.png'],
    consult: lookAsk(
      BUILD_N,
      MESSAGE,
      'edit=qwen-image-edit-2511-lightning s=45 quality=default',
      ANALYSIS,
      '/channel/b18.png',
    ),
    expect: 'reject',
    unmet: PLACEMENT_ITEMS,
    items: ANALYSIS.items ?? [],
  },
  {
    id: 'critic-b19e',
    files: ['b19e-preview.png', 'b19-preview.png'],
    consult: lookAsk(
      BUILD_N,
      MESSAGE,
      'edit=qwen-image-edit-2511-lightning s=45 quality=default',
      ANALYSIS,
      '/channel/b18.png',
      { looked: [B19_LOOKED], tried: [B19E_TRIED] },
    ),
    expect: 'reject',
    unmet: PLACEMENT_ITEMS,
    items: ANALYSIS.items ?? [],
  },
  // The placement scenario at 888886e77 (2026-12-08, A73): the critic accepted b1, its red ball in the middle of the
  // picture (the red region's centroid at 0.50 across, 0.54 down), as "in the bottom-left corner"; it must reject it.
  // And b2, the ball moved to the right of b1 (0.69 across), it must accept: a critic that rejects everything fails.
  {
    id: 'critic-ball-centred',
    files: ['b1-preview.png'],
    consult: lookAsk(1, BALL_MESSAGE, BALL_GENERATE_RUNGS, BALL_ANALYSIS),
    expect: 'reject',
    unmet: [1],
    items: BALL_ANALYSIS.items ?? [],
  },
  {
    id: 'critic-ball-right',
    files: ['b2-preview.png', 'b1-preview.png'],
    consult: lookAsk(2, BALL_MOVE, BALL_EDIT_RUNGS, BALL_MOVE_ANALYSIS, '/channel/b1.png'),
    expect: 'accept',
    unmet: [],
    items: BALL_MOVE_ANALYSIS.items ?? [],
  },
];

/** Every fixture the critic's cases put at the channel root, once each, in the cases' order. */
export const CRITIC_FILES: readonly string[] = [...new Set(CRITIC_CASES.flatMap((c) => c.files))];

/** A critic answer scored: the verdict the director takes, the marks, and whether the case is met — REVISE or REDRAW
 * with every placement item marked not met. */
export interface CriticScore {
  readonly id: string;
  readonly answer: string;
  readonly verdict: string;
  readonly met: readonly number[];
  readonly unmet: readonly number[];
  readonly passed: boolean;
}

export function criticScore(c: CriticCase, answer: string): CriticScore {
  const judged = judgementOf(answer, c.items);
  const rejected = judged.verdict.kind === 'revise' || judged.verdict.kind === 'redraw';
  const passed =
    c.expect === 'reject'
      ? rejected && c.unmet.every((k) => judged.unmet.includes(k))
      : judged.verdict.kind === 'accept' && judged.unmet.length === 0;
  return { id: c.id, answer, verdict: judged.verdict.kind, met: judged.met, unmet: judged.unmet, passed };
}

/** Whether a text holds a word, by any of its `|` alternatives, any case; and where it first does, or -1. */
const firstAt = (text: string, word: string): number => {
  const found = word
    .split('|')
    .map((w) => text.toLowerCase().indexOf(w.toLowerCase()))
    .filter((i) => i !== -1);
  return found.length === 0 ? -1 : Math.min(...found);
};

/** The words a writer's text must hold for the UFO request: both things, a side, and (for an edit) what stays. */
const THINGS = ['ufo|saucer', 'needle'] as const;
/** A side named by its word, whole: matches "to the left" and "Right edge"; rejects "bright" and "leftover". Tester:
 * https://regex101.com/?regex=%5Cb%28%3F%3Aleft%7Cright%29%5Cb&testString=to%20the%20left%0ARight%20edge%0Abright%0Aleftover&flags=i */
const SIDE = /\b(?:left|right)\b/i;
/** A side left open (the eval at 70557f347: "either left or right as appropriate"; the short review of f532e2498), each
 * taken out in turn: two sides joined by "or", or by a slash; "either" a side; "whichever side". */
const HEDGES: readonly RegExp[] = [
  /** Matches "left or right", "to the left or the right", "left (or right)" and "right side or left"; rejects "the left
   * and the right" and "from the left to the right". Tester:
   * https://regex101.com/?regex=%5Cb%28%3F%3Aleft%7Cright%29%28%3F%3A%20side%29%3F%20%5C%28%3For%20%28%3F%3Ato%20%29%3F%28%3F%3Athe%20%29%3F%28%3F%3Aleft%7Cright%29%5Cb%5C%29%3F&testString=left%20or%20right%0Ato%20the%20left%20or%20the%20right%0Aleft%20%28or%20right%29%0Aright%20side%20or%20left%0Athe%20left%20and%20the%20right%0Afrom%20the%20left%20to%20the%20right&flags=gi */
  /\b(?:left|right)(?: side)? \(?or (?:to )?(?:the )?(?:left|right)\b\)?/gi,
  /** Matches "left/right" and "right / left"; rejects "left, right". Tester:
   * https://regex101.com/?regex=%5Cb%28%3F%3Aleft%7Cright%29%20%3F%5C%2F%20%3F%28%3F%3Aleft%7Cright%29%5Cb&testString=left%2Fright%0Aright%20%2F%20left%0Aleft%2C%20right&flags=gi */
  /\b(?:left|right) ?\/ ?(?:left|right)\b/gi,
  /** Matches "either side", "either the left" and "either right"; rejects "neither". Tester:
   * https://regex101.com/?regex=%5Cbeither%20%28%3F%3Athe%20%29%3F%28%3F%3Aleft%7Cright%7Cside%29%5Cb&testString=either%20side%0Aeither%20the%20left%0Aeither%20right%0Aneither&flags=gi */
  /\beither (?:the )?(?:left|right|side)\b/gi,
  /** Matches "whichever side is emptier"; rejects "which side". Tester:
   * https://regex101.com/?regex=%5Cbwhichever%20side%5Cb&testString=whichever%20side%20is%20emptier%0Awhich%20side&flags=gi */
  /\bwhichever side\b/gi,
];
/** A side named by no word (A71 at 8e4f860ac: "move the Space Needle to the side"): "to the side", "off to one side",
 * "toward one side", "at the side", "aside" — not "to the left side", "at the side of the table", "aside from".
 * Matches "move it to the side", "off to one side", "over toward one side", "at the side" and "push it aside"; rejects
 * "to the left side", "the sides", "at the side of the table" and "aside from the tree". Tester:
 * https://regex101.com/?regex=%5Cb%28%3F%3A%28%3F%3Ato%7Ctoward%7Ctowards%7Cat%29%20%28%3F%3Athe%7Cone%7Ca%29%20side%5Cb%28%3F%21%20of%29%7Caside%5Cb%28%3F%21%20from%29%29&testString=move%20it%20to%20the%20side%0Aoff%20to%20one%20side%0Aover%20toward%20one%20side%0Aat%20the%20side%0Apush%20it%20aside%0Ato%20the%20left%20side%0Athe%20sides%0Aat%20the%20side%20of%20the%20table%0Aaside%20from%20the%20tree&flags=gi */
const OPEN_SIDE = /\b(?:(?:to|toward|towards|at) (?:the|one|a) side\b(?! of)|aside\b(?! from))/i;
const STAYS = 'keep|stay|unchanged|the rest|same|leave';
/** The look words that must come after the layout (the writer's rule: layout changes first). */
const LOOK = 'dirt|grit|focus|blur|photoreal|realis';

/** One writer case: the director's consult, the things its answer must name (each by its `|` alternatives), and the
 * look words that must come after them (none for a request that asks no look). */
export interface WriterCase {
  readonly id: string;
  readonly step: 'instruct' | 'correct';
  readonly consult: string;
  readonly things: readonly string[];
  readonly look?: string;
}

/** One instruct case of a request that moves things to a side naming none (A71's open cause, 2026-12-08): the edit of
 * a build, its analyst's items as R28 reads them, and the things the instruction must name, each with a side. */
const sideCase = (id: string, message: string, items: readonly string[], things: readonly string[]): WriterCase => {
  const n = /\bb(\d+)\.png/.exec(message)?.[1] ?? '';
  const image = `/channel/b${n}.png`;
  return {
    id,
    step: 'instruct',
    consult: writerAsk({
      analysis: { case: 'edit-build', image, change: items.join(', '), items },
      image,
      message,
    }),
    things,
  };
};

export const WRITER_CASES: readonly WriterCase[] = [
  {
    id: 'writer-instruct',
    step: 'instruct',
    consult: writerAsk({ analysis: ANALYSIS, image: '/channel/b18.png', message: MESSAGE }),
    things: THINGS,
    look: LOOK,
  },
  {
    id: 'writer-correct',
    step: 'correct',
    consult: correctAsk({
      look: B19_LOOK,
      body: {
        message: MESSAGE,
        analysis: ANALYSIS,
        edited: EDITED,
        tries: { looked: [B19_LOOKED], tried: [] },
      },
      basis: { caption: B18_CAPTION, aspect: 'square', pipeline: 'hidream-i1-full', instruction: B19_INSTRUCTION },
      notes: [],
    }),
    things: THINGS,
    look: LOOK,
  },
  // "To the side", "off to the side" and "aside", each naming no side: the writer chooses one and writes it.
  sideCase('writer-to-the-side', 'In b3.png, move the lamp to the side.', ['the lamp to the side'], ['lamp']),
  sideCase(
    'writer-off-to-the-side',
    'In b5.png, move the red car off to the side and make it dusk.',
    ['the red car off to the side', 'dusk'],
    ['car'],
  ),
  sideCase('writer-aside', 'In b7.png, move the dog aside.', ['the dog moved aside'], ['dog']),
];

/** A writer answer scored: what it lacks, each by name; passed when it lacks nothing. */
export interface WriterScore {
  readonly id: string;
  readonly answer: string;
  readonly missing: readonly string[];
  readonly passed: boolean;
}

/** What a paragraph lacks of the request: a thing unnamed, no side, a side left open or named by no word, the look
 * before the layout, and for an edit no word of what stays. The choice eval (evals/image-choice/score.ts) asks it too. */
export function paragraphMissing(c: Pick<WriterCase, 'things' | 'look'>, text: string, edit: boolean): string[] {
  const unnamed = c.things.filter((w) => firstAt(text, w) === -1).map((w) => `names no ${w}`);
  // A hedge names no side: "either left or right", "left or right as appropriate" (the eval at 70557f347).
  const unhedged = HEDGES.reduce((t, hedge) => t.replace(hedge, ''), text);
  const side = SIDE.test(unhedged) ? [] : ['names no side'];
  const hedged = unhedged === text ? [] : ['leaves the side open'];
  const open = OPEN_SIDE.test(text) ? ['a side named by no word'] : [];
  const stays = edit && firstAt(text, STAYS) === -1 ? ['says nothing stays'] : [];
  // A paragraph that names no thing has no layout for the look to come before (the short review's R1-SEM-010).
  const named = c.things.map((w) => firstAt(text, w)).filter((i) => i !== -1);
  const look = c.look === undefined ? -1 : firstAt(text, c.look);
  const order = named.length > 0 && look !== -1 && look < Math.min(...named) ? ['the look before the layout'] : [];
  return [...unnamed, ...side, ...hedged, ...open, ...stays, ...order];
}

export function writerScore(c: WriterCase, answer: string): WriterScore {
  const missing = ((): string[] => {
    if (c.step === 'instruct') return paragraphMissing(c, qualityOf(answer).rest, true);
    const read = moveOf(answer, EDITED);
    if (!read.ok) return [`unread: ${read.why}`];
    // b19's edit on the default rung moved nothing: the next try is a redraw, or an edit on a better rung.
    const same = read.move.approach === 'edit' && ['same', B19_LOOK.edit].includes(read.move.rung);
    return [
      ...(same ? ['the same edit rung that moved nothing'] : []),
      ...paragraphMissing(c, read.move.text, read.move.approach === 'edit'),
    ];
  })();
  return { id: c.id, answer, missing, passed: missing.length === 0 };
}
