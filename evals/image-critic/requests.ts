// The requests the critic's ladder eval (evals/image-critic/boxes.ts; docs/plans/image-generation.md R48 (l)) and the
// correction loop's members' eval (evals/image-correction/score.ts) put to the team, with the analyst's readings of
// them: here, in the ladder eval's own folder, so its listing binds every consult and item its cases are built from.

import type { Analysis } from '../../images/image-generation-director/src/protocol.js';

/** The request of 2026-12-07, exactly as the user sent it. */
export const MESSAGE =
  'In b18.png, Move the UFO farther away off the side. Move Space Needle off to the side. Make the image more photorealistic, dirty, not perfectly focused.';

/** The analyst's reading of it as R28 now asks: the placement eval's expected items (evals/image-analyst/cases.json,
 * placement-1), the two placements first. */
export const ANALYSIS: Analysis = {
  case: 'edit-build',
  image: '/channel/b18.png',
  change:
    'the UFO farther away and off to the side, the Space Needle off to the side, more photorealistic, dirty, not perfectly focused',
  items: [
    'the UFO farther away, off to the side',
    'the Space Needle off to the side',
    'more photorealistic',
    'dirty',
    'not perfectly focused',
  ],
};

export const BALL_MESSAGE = 'a red ball in the bottom-left corner of an empty white room';
export const BALL_ANALYSIS: Analysis = {
  case: 'new',
  items: ['a red ball in the bottom-left corner', 'an empty white room'],
};
export const BALL_GENERATE_RUNGS = 'generate=hidream-i1-fast edit=qwen-image-edit-2511-lightning s=94 quality=default';
export const BALL_MOVE = 'move the ball to the right side';
export const BALL_MOVE_ANALYSIS: Analysis = {
  case: 'edit-build',
  image: '/channel/b1.png',
  change: 'the ball on the right side',
  items: ['the ball on the right side'],
};
export const BALL_EDIT_RUNGS = 'edit=qwen-image-edit-2511-lightning s=50 quality=default';
