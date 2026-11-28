import { defineConfig } from 'vitest/config';

import { FILM_CREW_TEAM_SUITES } from './tests/agents/film-crew-team-suites.js';
import { HOOK_MS, TEST_MS } from './tests/agents/suite-bounds.js';

// The film crew team's suites (tests/agents/film-crew-team-suites.ts): the gate's step `test:film-crew-team`, after
// `test:agents`, which leaves them out (the owner's answer to `crew-suites-gate-bound`, 2026-11-26). The agent suite's
// setup (vitest.agents.config.mts): real agents in their real containers through ./asha, each file its own daemon, so
// one file at a time; each scenario keeps its own cap (tests/agents/film-crew-fixture.test.ts), which fires before the
// step's bound.
export default defineConfig({
  test: {
    include: [...FILM_CREW_TEAM_SUITES],
    // One agent suite or eval at a time on this machine, and no unit or integration run beside it (tests/helpers/suite-lock.ts).
    globalSetup: [
      'tests/helpers/run-temp.global.ts',
      'tests/helpers/take-agent-suite-lock.global.ts',
      'tests/helpers/warm-host-cache.global.ts',
    ],
    fileParallelism: false,
    // A test's and a hook's bound when they name none (tests/agents/suite-bounds.ts), as in vitest.agents.config.mts.
    testTimeout: TEST_MS,
    hookTimeout: HOOK_MS,
  },
});
