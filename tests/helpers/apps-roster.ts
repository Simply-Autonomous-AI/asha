// The Image Generation team's roster as the daemon's `rosterOf` reads it from the tree (docs/plans/archive/applications.md,
// Version 1, R59, A43): the fake the applications' route tests serve (tests/unit/apps-run.test.ts), and what the internal
// twin, tests/unit/apps-run-tree.test.ts, proves the tree's own team gives.

import type { TeamRoster } from '../../src/daemon/apps/run.js';

/** The chat model each member of the image team names. */
const MODEL = 'qwen3-vl-8b-instruct-q4_k_m';

const GENERATE_RUNGS = [
  'flux-2-klein-4b',
  'z-image-turbo',
  'hidream-i1-fast',
  'z-image',
  'chroma1-hd',
  'qwen-image-2512',
  'hidream-o1',
  'hidream-i1-full',
];
const EDIT_RUNGS = [
  'omnigen-v1',
  'longcat-image-edit',
  'hidream-o1',
  'joyai-image-edit',
  'firered-image-edit-1-1',
  'qwen-image-edit-2511-lightning',
  'qwen-image-edit-2511',
];

/**
 * The image team's roster as the tree gives it, but for its artist (asserted exactly, the artist second, in
 * tests/unit/apps-run-tree.test.ts).
 */
export const ROSTER: TeamRoster = {
  members: [
    { member: 'director', entry: true, model: MODEL },
    { member: 'analyst', entry: false, model: MODEL },
    { member: 'writer', entry: false, model: MODEL },
    // The critic on the 27B since image-generation R48 (j)'s box measure (A75).
    { member: 'critic', entry: false, model: 'qwen3.8-27b-q8_0' },
  ],
  tools: [
    { module: 'image_generation', tool: 'generate', model: 'hidream-i1-fast', rungs: GENERATE_RUNGS },
    { module: 'image_generation', tool: 'edit', model: 'qwen-image-edit-2511-lightning', rungs: EDIT_RUNGS },
  ],
};
