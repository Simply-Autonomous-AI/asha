// The allowance the film crew's team will declare (docs/plans/archive/film-crew.md R32, Appendix A), as a fixture: the worst
// per-unit figures of phase 1, as evals/probes/film-crew-plan-2026-11-16/units.py's `unit_table(1)` gives them, and the
// worst counts of a 1-minute film, as its `film(60, 2, 2, 0, phase=1)` does. The daemon knows no unit's name: these are
// a team's own, used here so the tests of `size` assert the plan's own worked example.

import type { Allowance } from '../../src/shared/allowance.js';

/** Appendix A's per-unit table, the worst columns of phase 1; `partReel` is R32's `fileBytesPerCount` unit. */
export const FILM_ALLOWANCE: Allowance = {
  base: { posts: 6, bytes: 1_000_000, entries: 10, returned: 2 },
  units: {
    script: { posts: 35, bytes: 200_000, entries: 15, returned: 6 },
    board: { posts: 29, bytes: 300_000, entries: 18, returned: 6 },
    characterSheet: { posts: 30, bytes: 46_400_000, entries: 46, returned: 14 },
    // A 1-minute film's two distinctness deliveries post 8 in all (units.py: 2 × its consults + 2 × its deliveries).
    distinct: { posts: 4, bytes: 100_000, entries: 2, returned: 1 },
    locationSheet: { posts: 20, bytes: 29_900_000, entries: 31, returned: 10 },
    variant: { posts: 12, bytes: 13_200_000, entries: 13, returned: 3 },
    shot: { posts: 39, bytes: 132_500_000, entries: 145, returned: 12 },
    merge: { posts: 9, bytes: 22_000_000, entries: 8, returned: 3 },
    reel: { posts: 12, bytes: 28_000_000, entries: 10, returned: 2 },
    // A film part: its bytes are the reels it joins, 20 MB each at a 1-minute film's one reel a part.
    part: { posts: 2, bytes: 20_000_000, entries: 2, returned: 1 },
    // The reels of the largest part: what sets the largest returned file, 20,000,000 bytes a reel (R23).
    partReel: { posts: 0, bytes: 0, entries: 0, returned: 0, fileBytes: 20_000_000, fileBytesPerCount: true },
  },
};

/** The worst counts of a 1-minute film with two characters and two places (Appendix A's worked example, phase 1). */
export const ONE_MINUTE_UNITS = {
  script: 12,
  board: 6,
  characterSheet: 3,
  distinct: 2,
  locationSheet: 2,
  variant: 0,
  shot: 22,
  merge: 14,
  reel: 2,
  part: 2,
  partReel: 1,
};

/** What those counts come to beside the base, with nothing held: Appendix A's 1,750 posts, 3.52 GB, 3,828 entries, 486 returned. */
export const ONE_MINUTE_FIGURES = {
  posts: 1_750,
  bytes: 3_523_400_000,
  entries: 3_828,
  returned: 486,
  fileBytes: 25_000_000,
};
