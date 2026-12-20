// The film crew team's suites: its fixture, the whole crew from brief to clip, and the video generation fixture beneath
// it. They run in the gate's step `test:film-crew-team` (vitest.film-crew-team.config.mts), bounded at three times
// their 103 min in studio run 24, and are left out of `test:agents`, whose other files fit its 120 min (the owner's
// answer to `crew-suites-gate-bound`, 2026-11-26; docs/plans/archive/gate-modes.md R7). A team added later names its own
// suites and step the same way, as `coding-team` or `3d-model-team`.

export const FILM_CREW_TEAM_SUITES: readonly string[] = [
  'tests/agents/film-crew-fixture.test.ts',
  'tests/agents/video-generation-fixture.test.ts',
];
