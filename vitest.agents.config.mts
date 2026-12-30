import { configDefaults, defineConfig } from 'vitest/config';

import { FILM_CREW_TEAM_SUITES } from './tests/agents/film-crew-team-suites.js';
import { buildingExcluded, readBuilding } from './tests/agents/patterns/building.js';
import { HOOK_MS, TEST_MS } from './tests/agents/suite-bounds.js';
import { parkedFiles, readParked } from './tools/parked-apps.mjs';

// Agent tests: real agents in their real containers, through ./asha — the
// daemon, colima, the pinned model on llama-server, the agent image and the
// channel. Single-agent and multi-agent scenarios, each recording its full
// transcript for the report (npm run report). Files run one at a time: each
// starts its own daemon, and two would load the 5 GB model twice. The bounds
// are guards: a cold run downloads the model; a run that hits one is a failed
// run (PRINCIPLES §14.5), never a flaky one. A pattern demo still being built —
// listed in tests/agents/patterns/building.json — is left out, unless a recorded
// run names it in ASHA_RECORDED_RUN (docs/plans/archive/patterns-phase-3.md R5). The film crew team's suites run in a step of
// their own, vitest.film-crew-team.config.mts (the owner's answer to `crew-suites-gate-bound`, 2026-11-26). The parked
// applications' suites (tools/parked-apps.json) are left out unless ASHA_ALL_APPS=1 runs everything. A
// `*.studio.test.ts` file here runs on the studio alone, by vitest.studio.config.mts, and never in this step (the
// owner's answer (b) to `resource-scheduler-sandbox-test-location`, 2026-11-27).
export default defineConfig({
  test: {
    include: ['tests/agents/**/*.test.ts'],
    exclude: [
      ...configDefaults.exclude,
      ...buildingExcluded(readBuilding(import.meta.dirname), process.env),
      ...FILM_CREW_TEAM_SUITES,
      ...parkedFiles(readParked(import.meta.dirname), process.env).filter(
        (file) => !FILM_CREW_TEAM_SUITES.includes(file),
      ),
      'tests/agents/**/*.studio.test.ts',
    ],
    // One agent suite or eval at a time on this machine, and no unit or integration run beside it (tests/helpers/suite-lock.ts).
    globalSetup: [
      'tests/helpers/run-temp.global.ts',
      'tests/helpers/take-agent-suite-lock.global.ts',
      'tests/helpers/warm-host-cache.global.ts',
      'tools/parked-apps.mts',
    ],
    fileParallelism: false,
    // A test's and a hook's bound when they name none (tests/agents/suite-bounds.ts): a hook's covers a suite's finish,
    // whose `./asha --stop` waits up to the CLI's own 2,250 s (film-crew decision 86).
    testTimeout: TEST_MS,
    hookTimeout: HOOK_MS,
  },
});
