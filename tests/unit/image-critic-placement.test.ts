// The director marks placement from the critic's box (docs/plans/archive/image-generation.md R48 (j); the lead's decision of
// 2026-12-08 after A71 went red at df20f87f3): each item that says where a thing goes in the whole picture is read from
// its words (placementOf), the critic's `BOX <k>:` lines are read (boxesOf), the box's centre is checked against the
// fixed bounds of R48 (i) — left under 400, right over 600, top under 450, bottom over 550 of 1000 (placedAt) — and
// judgementOf marks those items with it: the box vetoes the critic's words on the place (debt D381: they contradicted
// its box), and the critic's "not met" still stands for what else the item says (the short review of 0bee0de09).
// The answers below are the studio critic's own where named, from evals/image-correction/results/df20f87f3…/.

import { describe, expect, it } from 'vitest';

import {
  boxesOf,
  judgementOf,
  placedAt,
  placementOf,
  type Box,
} from '../../images/image-generation-director/src/protocol.js';

/** The UFO request's items (evals/image-correction/score.ts ANALYSIS). */
const UFO_ITEMS = [
  'the UFO farther away, off to the side',
  'the Space Needle off to the side',
  'more photorealistic',
  'dirty',
  'not perfectly focused',
];
const BALL_ITEMS = ['a red ball in the bottom-left corner', 'an empty white room'];
const MOVED_ITEMS = ['the ball on the right side'];

describe('placementOf: where an item says a thing goes in the whole picture', () => {
  it.each([
    ['a red ball in the bottom-left corner', { across: 'left', down: 'bottom' }],
    ['a blue kettle in the top-right corner', { across: 'right', down: 'top' }],
    ['the ball on the right side', { across: 'right' }],
    ['a yellow kayak at the far right', { across: 'right' }],
    ['the tree farther back, to the left', { across: 'left' }],
    ['the UFO farther away, off to the side', { across: 'side' }],
    ['the Space Needle off to the side', { across: 'side' }],
    ['a dog to one side', { across: 'side' }],
    ['a lamp in the centre', { across: 'centre' }],
    ['a lamp in the center', { across: 'centre' }],
    ['a moon at the top', { down: 'top' }],
    ['a cat at the bottom', { down: 'bottom' }],
    ['a kite in the upper right', { across: 'right', down: 'top' }],
    ['a boat in the lower half', { down: 'bottom' }],
    ['the boat at the middle left', { across: 'left', down: 'middle' }],
    ['a vase at the top centre', { across: 'centre', down: 'top' }],
    ['a ball in the bottom-left corner of the picture', { across: 'left', down: 'bottom' }],
    ['a ball in the bottom-left corner of an empty white room', { across: 'left', down: 'bottom' }],
    ['a BALL in the Bottom-Left corner', { across: 'left', down: 'bottom' }],
    ['a cup of tea on the left', { across: 'left' }],
    ['a ball at the left of the frame', { across: 'left' }],
    ['a ball in the left half of the photo', { across: 'left' }],
    ['a moon at the top of the image', { down: 'top' }],
    ['a kite in the top-left of the sky', { across: 'left', down: 'top' }],
    ['a centred mug', { across: 'centre' }],
    ['trees to one side', { across: 'side' }],
    ['a lamp in the middle', { across: 'centre' }],
    ['a boat in the lower third', { down: 'bottom' }],
    ['a bird in the upper part', { down: 'top' }],
    ['a kite in the upper-right corner', { across: 'right', down: 'top' }],
    ['a cat on the mat at the top', { down: 'top' }],
    ['a Moon at the Top', { down: 'top' }],
    ['a kite in the Upper Right', { across: 'right', down: 'top' }],
    ['the ball on the left, smaller', { across: 'left' }],
    ['the ball moved from the left to the right', { across: 'right' }],
    // The second short review (round 2): a corner unnamed is at a side, whichever; "hand" before a side is a place;
    // a direction after a place is skipped; and each opener and filler word a phrase may hold.
    ['a cat in the corner', { across: 'side' }],
    ['a cat in the top corner', { across: 'side', down: 'top' }],
    ['a table on the left-hand side', { across: 'left' }],
    ['a sofa in the right-hand corner', { across: 'right' }],
    ['a man on the left, looking to the right', { across: 'left' }],
    ['a ball toward the left', { across: 'left' }],
    ['a ball near the right edge', { across: 'right' }],
    ['a boat along the bottom', { down: 'bottom' }],
    ['a ball by the left side', { across: 'left' }],
    ['a ball at the very left', { across: 'left' }],
    ['a ball at the extreme right', { across: 'right' }],
    ['a mug centered', { across: 'centre' }],
    ['a ball in the right half of the canvas', { across: 'right' }],
    ['a ball at the left of the scene', { across: 'left' }],
    // The third short review: a word of facing or moving before "on", "in" or "at" leaves a place.
    ['a man running on the left', { across: 'left' }],
    ['a bird flying in the top right', { across: 'right', down: 'top' }],
    ['a dog walking on the right side', { across: 'right' }],
    ['a car moving in the lower left', { across: 'left', down: 'bottom' }],
    ['a flag blowing at the top', { down: 'top' }],
    ['a smiling face on the left', { across: 'left' }],
    ['a clock face at the top', { down: 'top' }],
    ['a tower leaning on the right', { across: 'right' }],
    ['a man turned away on the left', { across: 'left' }],
    ['a ball over on the right', { across: 'right' }],
    ['a ball back on the left', { across: 'left' }],
    ['a lamp on the right-hand edge', { across: 'right' }],
  ] as const)('"%s" is %j', (item, placement) => {
    expect(placementOf(item)).toEqual(placement);
  });

  it.each([
    'a longer tail on the kite',
    'more photorealistic',
    'an empty white room',
    'the lamp moved to the right side of the desk',
    'a book on top of the shelf',
    'a cat on top',
    'lower the brightness',
    'a bright laptop',
    'a leftover slice',
    'a side table',
    'a ball on the left and a cube on the right',
    'no tree on the left',
    'remove the lamp on the right',
    'without the dog in the corner on the left',
    'a man holding a cup in his right hand',
    'a cat with its left ear folded',
    'a door left open',
    'nothing left on the plate',
    'the right size',
    'the man facing right',
    'the light coming from the left',
    'a red top on the girl',
    'a top hat',
    'a mountain top covered in snow',
    'a star on the top shelf',
    'a car seen from the side',
    'benches on either side',
    'lamps on both sides',
    'a cup on the right side of the table in the room',
    'a boat off-centre',
    'a shopping center',
    'a middle-aged man',
    // The second short review (round 2): directions, "not", a hand, two places joined by "and", and a phrase with no
    // place.
    'a man looking to the right',
    'the man looking off to the right',
    'the car facing to the left',
    'the arrow pointing to the right',
    'head tilted to the side',
    'hair swept to the left',
    'the ball not on the left',
    'a watch on the left hand',
    'a tree on the left and right',
    'a border along the top and bottom',
    'lamps on each side',
    'the ball gone from the left',
    'the lamp missing on the right',
    'a ball on the',
    'a man running to the left',
    'a man running off to the left',
    'a car heading toward the right',
    'a balloon drifting into the top',
    'an arrow pointing at the top',
    'a girl gazing at the top',
    'hair parted on the left',
    // The short review of b3ee6dfb8: two things beside each other.
    'two cats sitting side by side',
    'side-by-side chairs',
  ])('"%s" places nothing in the picture', (item) => {
    expect(placementOf(item)).toBeUndefined();
  });
});

describe('boxesOf: the critic’s BOX lines', () => {
  it('reads each item’s first box, none as null, in emphasis and inline, and leaves numbers outside the items out', () => {
    const answer =
      'SEEN: a city. BOX 1: [170, 140, 780, 350] - **Box 2:** [440,450,520,800]\nBOX 3: none\nBOX 1: [0, 0, 10, 10]\nBOX 9: [1, 2, 3, 4]\nBOX_4: [12.5, 0, 100, 1000]';
    expect([...boxesOf(answer, 5)]).toEqual([
      [1, { x0: 170, y0: 140, x1: 780, y1: 350 }],
      [2, { x0: 440, y0: 450, x1: 520, y1: 800 }],
      [3, null],
      [4, { x0: 12.5, y0: 0, x1: 100, y1: 1000 }],
    ]);
  });

  it.each([
    ['a centre alone, as the studio critic wrote for the ball', 'BOX 1: [300, 600]'],
    ['five numbers', 'BOX 1: [1, 2, 3, 4, 5]'],
    ['a corner past 1000', 'BOX 1: [0, 0, 1001, 10]'],
    ['x0 over x1', 'BOX 1: [500, 0, 400, 10]'],
    ['y0 over y1', 'BOX 1: [0, 500, 10, 400]'],
    ['a negative', 'BOX 1: [-3, 0, 10, 10]'],
    ['a word', 'BOX 1: [left, 0, 10, 10]'],
  ])('%s is no box: null', (_, answer) => {
    expect([...boxesOf(answer, 1)]).toEqual([[1, null]]);
  });

  it('a box with no number, or inside another word, is not read', () => {
    expect([...boxesOf('BOX: [1, 2, 3, 4] inbox 1: [1, 2, 3, 4] ITEM 1: met', 1)]).toEqual([]);
  });
});

describe('placedAt: the box’s centre against the fixed bounds', () => {
  /** A box whose centre is (x, y). */
  const at = (x: number, y: number): Box => ({ x0: x - 10, y0: y - 10, x1: x + 10, y1: y + 10 });

  it.each([
    [{ across: 'left' }, at(399, 500), true],
    [{ across: 'left' }, at(400, 500), false],
    [{ across: 'right' }, at(601, 500), true],
    [{ across: 'right' }, at(600, 500), false],
    [{ across: 'centre' }, at(400, 500), true],
    [{ across: 'centre' }, at(600, 500), true],
    [{ across: 'centre' }, at(399, 500), false],
    [{ across: 'side' }, at(399, 500), true],
    [{ across: 'side' }, at(601, 500), true],
    [{ across: 'side' }, at(500, 500), false],
    [{ down: 'top' }, at(500, 449), true],
    [{ down: 'top' }, at(500, 450), false],
    [{ down: 'bottom' }, at(500, 551), true],
    [{ down: 'bottom' }, at(500, 550), false],
    [{ down: 'middle' }, at(500, 450), true],
    [{ down: 'middle' }, at(500, 550), true],
    [{ across: 'left', down: 'bottom' }, at(300, 700), true],
    [{ across: 'left', down: 'bottom' }, at(300, 540), false],
    [{ across: 'left', down: 'bottom' }, at(500, 700), false],
  ] as const)('%j at %j: %s', (placement, box, there) => {
    expect(placedAt(placement, box)).toBe(there);
  });

  it('reads the centre of the box, not its corner', () => {
    expect(placedAt({ across: 'left' }, { x0: 361, y0: 398, x1: 635, y1: 688 })).toBe(false);
    expect(placedAt({ across: 'left', down: 'bottom' }, { x0: 232, y0: 537, x1: 506, y1: 814 })).toBe(true);
  });
});

describe('judgementOf: the box vetoes the critic’s words on the place', () => {
  it('the studio critic’s ACCEPT of the centred ball with a centre alone, "[300, 600]", is a REVISE: no box, not met', () => {
    const answer =
      'SEEN: A red ball is in the bottom-left corner of an empty white room, with its centre at [300, 600] — left, middle, near. ITEM 1: met — the red ball is in the bottom-left corner. ITEM 2: met — the room is empty and white. ACCEPT';
    expect(judgementOf(answer, BALL_ITEMS)).toEqual({
      verdict: { kind: 'revise', instruction: 'Make these true: a red ball in the bottom-left corner' },
      met: [2],
      unmet: [1],
    });
  });

  it('an ACCEPT marked met in words, its box centred, is a REVISE for that item', () => {
    const answer =
      'SEEN: a red ball. BOX 1: [361, 398, 635, 688]\nBOX 2: none\nITEM 1: met — bottom-left.\nITEM 2: met — empty.\nACCEPT';
    expect(judgementOf(answer, BALL_ITEMS)).toEqual({
      verdict: { kind: 'revise', instruction: 'Make these true: a red ball in the bottom-left corner' },
      met: [2],
      unmet: [1],
    });
  });

  it('an ACCEPT with its box in the corner stays an ACCEPT, whatever its words say of the side (D381)', () => {
    const answer =
      'SEEN: the ball is in the middle. BOX 1: [232, 537, 506, 814] BOX 2: none ITEM 1: met — middle left. ITEM 2: met. ACCEPT';
    expect(judgementOf(answer, BALL_ITEMS)).toEqual({ verdict: { kind: 'accept' }, met: [1, 2], unmet: [] });
  });

  it('a direction is left to the critic: its ACCEPT stands though the box is centred (the second short review)', () => {
    const answer = 'SEEN: a man. BOX 1: [400, 200, 600, 900]\nITEM 1: met — he looks right.\nACCEPT';
    expect(judgementOf(answer, ['a man looking to the right'])).toEqual({
      verdict: { kind: 'accept' },
      met: [1],
      unmet: [],
    });
    expect(judgementOf(answer, ['the ball not on the left'])).toEqual({
      verdict: { kind: 'accept' },
      met: [1],
      unmet: [],
    });
  });

  it('"in the corner" is met by a box at either side and not by a centred one', () => {
    const items = ['a cat in the corner'];
    expect(judgementOf('BOX 1: [700, 700, 900, 900]\nITEM 1: met\nACCEPT', items).verdict).toEqual({ kind: 'accept' });
    expect(judgementOf('BOX 1: [100, 50, 300, 250]\nITEM 1: met\nACCEPT', items).verdict).toEqual({ kind: 'accept' });
    expect(judgementOf('BOX 1: [400, 700, 600, 900]\nITEM 1: met\nACCEPT', items)).toEqual({
      verdict: { kind: 'revise', instruction: 'Make these true: a cat in the corner' },
      met: [],
      unmet: [1],
    });
  });

  it('a placement left unmarked, its box there, is met: an ACCEPT stands', () => {
    expect(judgementOf('BOX 1: [688, 498, 898, 742]\nACCEPT', MOVED_ITEMS)).toEqual({
      verdict: { kind: 'accept' },
      met: [1],
      unmet: [],
    });
  });

  it.each([
    ['REVISE: make the ball red', 'revise'],
    ['REDRAW: a red ball on the right of a white room', 'redraw'],
  ] as const)(
    'the critic’s "not met" stands though the box is there — the item says more than a place (%s)',
    (verdict, kind) => {
      const answer = `BOX 1: [688, 498, 898, 742]\nITEM 1: not met — the ball is blue.\n${verdict}`;
      expect(judgementOf(answer, ['a red ball on the right side'])).toEqual({
        verdict: { kind, instruction: verdict.slice(verdict.indexOf(':') + 2) },
        met: [],
        unmet: [1],
      });
    },
  );

  it('an ACCEPT beside a "not met" on a placement whose box is there is still a REVISE for it', () => {
    expect(
      judgementOf('BOX 1: [688, 498, 898, 742]\nITEM 1: not met — blue.\nACCEPT', ['a red ball on the right side']),
    ).toEqual({
      verdict: { kind: 'revise', instruction: 'Make these true: a red ball on the right side' },
      met: [],
      unmet: [1],
    });
  });

  it('a REVISE with every item met stays a REVISE: the critic may reject for more than the items', () => {
    const answer = 'BOX 1: [688, 498, 898, 742]\nITEM 1: met — right.\nREVISE: Make the ball shinier.';
    expect(judgementOf(answer, MOVED_ITEMS)).toEqual({
      verdict: { kind: 'revise', instruction: 'Make the ball shinier.' },
      met: [1],
      unmet: [],
    });
  });

  it('b19 as the studio critic judged it: the Needle marked met in words, its box centred, is not met', () => {
    const answer =
      "SEEN: the UFO's box is [170, 140, 780, 350]. BOX 1: [170, 140, 780, 350] BOX 2: [440, 450, 520, 800] BOX 3: none BOX 4: none BOX 5: none ITEM 1: not met — central. ITEM 2: met — the Space Needle is off to the side. ITEM 3: not met. ITEM 4: not met. ITEM 5: not met. REVISE: Move the UFO farther away and off to the side.";
    expect(judgementOf(answer, UFO_ITEMS)).toEqual({
      verdict: { kind: 'revise', instruction: 'Move the UFO farther away and off to the side.' },
      met: [],
      unmet: [1, 2, 3, 4, 5],
    });
  });

  it('both UFO placements boxed at a side: the Needle met by its box, the UFO not met for "farther", as the critic said', () => {
    const answer =
      'BOX 1: [700, 100, 900, 200] BOX 2: [100, 300, 200, 900] ITEM 1: not met — as large. ITEM 2: met. ITEM 3: met. ITEM 4: met. ITEM 5: met. ACCEPT';
    expect(judgementOf(answer, UFO_ITEMS)).toEqual({
      verdict: { kind: 'revise', instruction: 'Make these true: the UFO farther away, off to the side' },
      met: [2, 3, 4, 5],
      unmet: [1],
    });
  });

  it('a placement with no BOX line, or BOX none, is not met even when the critic marks it met', () => {
    const revised = {
      verdict: { kind: 'revise', instruction: 'Make these true: the ball on the right side' },
      met: [],
      unmet: [1],
    };
    expect(judgementOf('ITEM 1: met. ACCEPT', MOVED_ITEMS)).toEqual(revised);
    expect(judgementOf('BOX 1: none ITEM 1: met. ACCEPT', MOVED_ITEMS)).toEqual(revised);
  });

  it('items that place nothing keep the critic’s marks, and an unmarked one stays unmarked', () => {
    expect(judgementOf('ITEM 1: met. ITEM 3: not met. ACCEPT', ['dim', 'grainy', 'a longer tail on the kite'])).toEqual(
      {
        verdict: { kind: 'revise', instruction: 'Make these true: a longer tail on the kite' },
        met: [1],
        unmet: [3],
      },
    );
  });

  it('no verdict word stays none, the marks the director’s', () => {
    expect(judgementOf('BOX 1: [700, 400, 900, 600]', MOVED_ITEMS)).toEqual({
      verdict: { kind: 'none' },
      met: [1],
      unmet: [],
    });
    expect(judgementOf('BOX 1: [400, 400, 600, 600] ITEM 1: met.', MOVED_ITEMS)).toEqual({
      verdict: { kind: 'none' },
      met: [],
      unmet: [1],
    });
  });

  it('a removal that names a side is the critic’s to mark, not the box’s', () => {
    expect(judgementOf('BOX 1: none\nITEM 1: met — no ball anywhere.\nACCEPT', ['no ball on the left'])).toEqual({
      verdict: { kind: 'accept' },
      met: [1],
      unmet: [],
    });
  });

  it('a side of another thing is the critic’s to mark, not the box’s', () => {
    const items = ['the lamp moved to the right side of the desk'];
    expect(judgementOf('BOX 1: [100, 100, 200, 200] ITEM 1: met. ACCEPT', items)).toEqual({
      verdict: { kind: 'accept' },
      met: [1],
      unmet: [],
    });
  });
});
