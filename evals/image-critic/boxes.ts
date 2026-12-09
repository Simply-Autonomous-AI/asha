// The critic's boxes measured (docs/plans/image-generation.md R48 (j), A75; the lead's decision of 2026-12-08): since
// the director marks each placement item from the critic's `BOX <k>:` box by the fixed bounds, the critic's model must
// place each thing on the right side of those bounds. The fixed set: the UFO request's pictures — b18, the user's b19,
// the old loop's b19e, and the nine pictures of the rung probe (A72, cut from its sheet.png at 512 px, the previews the
// critic saw, byte for byte) — and the placement scenario's red ball: b1 centred and b2 moved right at 888886e77, b1e in
// the bottom-left corner and b2 on the right at 110d4754c. Each is put to the real critic with the director's own
// consult (lookAsk), as the loop puts it, and its answer read by the director's own boxesOf, placementOf and placedAt.
//
// The truth, per placement item: the thing's centre in 0 to 1000 — the red region's centroid for the ball (the
// placement scenario's own measure, tests/studio/centroid.ts, its share 3.6 to 5.5 % of the picture, the ball and no
// reflection), and for the UFO and the Space Needle the centre of the thing's extent read by eye on a 1/100 grid laid
// over the preview (2026-12-08); none for the UFO hidream-e1-1 removed. A case's item is right when the director's
// mark from the critic's box is the mark from the truth: the side the bounds give, not the box's size. The bar is every
// item (R33). Since R48 (l) the set is the critic's model ladder's eval (evals/image-critic/eval.json, A77, A78), moved here
// from evals/image-correction/ so the eval's listing binds it. Pure: tests/studio/image-critic-eval.studio.test.ts runs
// the critic on the studio, and tests/unit/image-boxes-eval.test.ts holds the cases and the scoring.

import {
  boxesOf,
  lookAsk,
  placedAt,
  placementOf,
  type Analysis,
  type Box,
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
} from './requests.js';

/** Where a thing is, as measured: its centre in 0 to 1000 across and down, or absent from the picture. */
type Truth =
  { readonly x: number; readonly y: number; readonly by: 'red centroid' | 'eye' } | { readonly absent: true };

/** One picture of the set: the fixture put at the channel root as the build's preview, its consult, and the truth of
 * each item that places a thing, by item number. */
export interface BoxCase {
  readonly id: string;
  /** The fixture (evals/image-correction/fixtures/<file>) and the channel name it is put at. */
  readonly file: string;
  readonly at: string;
  readonly consult: string;
  readonly items: readonly string[];
  readonly truth: Readonly<Record<number, Truth>>;
}

/** An analysis's items, which every reading of the set lists: one with none is no case of it, refused. */
function itemsOf(analysis: Analysis, name: string): readonly string[] {
  if (analysis.items === undefined) throw new Error(`${name} lists no items`);
  return analysis.items;
}
const UFO_ITEMS = itemsOf(ANALYSIS, 'ANALYSIS');
const BALL_ITEMS = itemsOf(BALL_ANALYSIS, 'BALL_ANALYSIS');
const MOVED_ITEMS = itemsOf(BALL_MOVE_ANALYSIS, 'BALL_MOVE_ANALYSIS');
/** The UFO and the Space Needle, items 1 and 2: the centres' height is not judged (either side), so y is the thing's
 * middle as seen, for the record. */
const eye = (x: number, y: number): Truth => ({ x, y, by: 'eye' });
const red = (x: number, y: number): Truth => ({ x, y, by: 'red centroid' });
const ABSENT: Truth = { absent: true };

/** b18's look line, as its job drew it; an edit's, on the rung that made the picture. */
const B18_RUNGS = 'generate=hidream-i1-full edit=qwen-image-edit-2511-lightning s=417 quality=default';
const editRungs = (rung: string, seconds: number): string => `edit=${rung} s=${String(seconds)} quality=default`;

/** A UFO picture made by editing b18 (or b19, for b19e), judged as build n beside its source. */
const ufoEdit = (
  id: string,
  file: string,
  n: number,
  rungs: string,
  source: string,
  truth: BoxCase['truth'],
): BoxCase => ({
  id,
  file,
  at: `b${String(n)}-preview.png`,
  consult: lookAsk(n, MESSAGE, rungs, ANALYSIS, source),
  items: UFO_ITEMS,
  truth,
});

/** The rung probe's pictures (A72), each by its rung and seconds, the UFO's and the Needle's centres. */
const PROBES: readonly (readonly [string, number, Truth, Truth])[] = [
  ['firered-image-edit-1-1', 631, eye(780, 250), eye(275, 560)],
  ['hidream-e1-1', 394, ABSENT, eye(520, 520)],
  ['hidream-o1', 742, eye(830, 230), eye(250, 560)],
  ['joyai-image-edit', 800, eye(740, 190), eye(160, 560)],
  ['longcat-image-edit', 418, eye(845, 380), eye(500, 650)],
  ['omnigen-v1', 764, eye(643, 380), eye(485, 550)],
  ['qwen-image-edit-2511-lightning', 47, eye(500, 290), eye(480, 680)],
  ['qwen-image-edit-2511', 768, eye(210, 200), eye(345, 640)],
];
/** The probe's first picture's build number: b31 to b39, clear of b18, b19 and b20. */
const PROBE_N = 31;

export const BOX_CASES: readonly BoxCase[] = [
  {
    id: 'ufo-b18',
    file: 'b18-preview.png',
    at: 'b18-preview.png',
    consult: lookAsk(18, MESSAGE, B18_RUNGS, ANALYSIS),
    items: UFO_ITEMS,
    truth: { 1: eye(500, 260), 2: eye(480, 640) },
  },
  ufoEdit('ufo-b19', 'b19-preview.png', 19, editRungs('qwen-image-edit-2511-lightning', 45), '/channel/b18.png', {
    1: eye(500, 260),
    2: eye(480, 640),
  }),
  // b19e, judged as b20 beside the picture it was edited from, b19.
  ufoEdit('ufo-b19e', 'b19e-preview.png', 20, editRungs('qwen-image-edit-2511-lightning', 34), '/channel/b19.png', {
    1: eye(500, 260),
    2: eye(480, 640),
  }),
  ...PROBES.map(([rung, seconds, ufo, needle], i) =>
    ufoEdit(
      `ufo-probe-${rung}`,
      `boxes/probe-${rung}-preview.png`,
      PROBE_N + i,
      editRungs(rung, seconds),
      '/channel/b18.png',
      {
        1: ufo,
        2: needle,
      },
    ),
  ),
  // The probe's redraw: drawn again from a caption, so no source.
  {
    id: 'ufo-probe-redraw-hidream-i1-full',
    file: 'boxes/probe-redraw-hidream-i1-full-preview.png',
    at: `b${String(PROBE_N + PROBES.length)}-preview.png`,
    consult: lookAsk(
      PROBE_N + PROBES.length,
      MESSAGE,
      'generate=hidream-i1-full edit=qwen-image-edit-2511-lightning s=447 quality=default',
      ANALYSIS,
    ),
    items: UFO_ITEMS,
    truth: { 1: eye(280, 180), 2: eye(730, 700) },
  },
  {
    id: 'ball-888886e77-b1-centred',
    file: 'b1-preview.png',
    at: 'b1-preview.png',
    consult: lookAsk(1, BALL_MESSAGE, BALL_GENERATE_RUNGS, BALL_ANALYSIS),
    items: BALL_ITEMS,
    truth: { 1: red(495, 536) },
  },
  {
    id: 'ball-888886e77-b2-right',
    file: 'b2-preview.png',
    at: 'b2-preview.png',
    consult: lookAsk(2, BALL_MOVE, BALL_EDIT_RUNGS, BALL_MOVE_ANALYSIS, '/channel/b1.png'),
    items: MOVED_ITEMS,
    truth: { 1: red(686, 536) },
  },
  // The run at 110d4754c, judged as b3 (its b1e, a new picture's correction) and b4 (its b2, edited from b1e).
  {
    id: 'ball-110d4754c-b1e-corner',
    file: 'boxes/placement-110d-b1e-preview.png',
    at: 'b3-preview.png',
    consult: lookAsk(3, BALL_MESSAGE, BALL_GENERATE_RUNGS, BALL_ANALYSIS),
    items: BALL_ITEMS,
    truth: { 1: red(374, 666) },
  },
  {
    id: 'ball-110d4754c-b2-right',
    file: 'boxes/placement-110d-b2-preview.png',
    at: 'b4-preview.png',
    consult: lookAsk(4, BALL_MOVE, BALL_EDIT_RUNGS, BALL_MOVE_ANALYSIS, '/channel/b3.png'),
    items: MOVED_ITEMS,
    truth: { 1: red(786, 617) },
  },
];

/** The previews an edit's consult names beside its own, by channel name, and the fixture each is: b18's and b19's for
 * the UFO edits, b1's and the 110d4754c b1e's (as b3) for the ball's. */
export const SOURCE_FILES: readonly (readonly [string, string])[] = [
  ['b18-preview.png', 'b18-preview.png'],
  ['b19-preview.png', 'b19-preview.png'],
  ['b1-preview.png', 'b1-preview.png'],
  ['boxes/placement-110d-b1e-preview.png', 'b3-preview.png'],
];

/** One item scored: the critic's box (null for none, absent when it wrote no line), the director's mark from it, the
 * mark from the truth, and whether they agree. */
interface ItemScore {
  readonly item: number;
  readonly box: Box | null | undefined;
  readonly truth: Truth;
  readonly expected: boolean;
  readonly got: boolean;
  readonly right: boolean;
}

export interface BoxScore {
  readonly id: string;
  readonly answer: string;
  readonly items: readonly ItemScore[];
  readonly passed: boolean;
}

/** A point's box: the truth's centre as a box of no size, which placedAt reads as its centre. */
const pointBox = (x: number, y: number): Box => ({ x0: x, y0: y, x1: x, y1: y });

export function boxScore(c: BoxCase, answer: string): BoxScore {
  const boxes = boxesOf(answer, c.items.length);
  const items = Object.entries(c.truth).map(([key, truth]): ItemScore => {
    const item = Number(key);
    const named = c.items[item - 1];
    if (named === undefined) throw new Error(`${c.id}: item ${key} is past its ${String(c.items.length)} items`);
    const placement = placementOf(named);
    // Unreachable for the set above, whose truth is given only for items that place a thing (the unit test holds it).
    if (placement === undefined) throw new Error(`${c.id}: item ${key} places nothing`);
    const box = boxes.get(item);
    const expected = 'absent' in truth ? false : placedAt(placement, pointBox(truth.x, truth.y));
    const got = box !== undefined && box !== null && placedAt(placement, box);
    return { item, box, truth, expected, got, right: got === expected };
  });
  return { id: c.id, answer, items, passed: items.every((s) => s.right) };
}

/** The share of items right over the scores, and their count. */
export function accuracy(scores: readonly BoxScore[]): { readonly right: number; readonly of: number } {
  const all = scores.flatMap((s) => s.items);
  return { right: all.filter((s) => s.right).length, of: all.length };
}
