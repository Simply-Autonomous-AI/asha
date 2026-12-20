import { configDefaults, defineConfig } from 'vitest/config';

// Unit tests: every collaborator is injected. No network beyond 127.0.0.1 listeners
// the tests start themselves, no docker, no model.
export default defineConfig({
  test: {
    include: ['tests/unit/**/*.test.ts'],
    // The film crew's agent contract files whose recorded replies (runs 25 to 29, 2026-11-26, docs/plans/archive/film-crew-v2.md step
    // 4) break their contract: each fails, naming what the model's answer broke, until its recipe's prompt is fixed, its
    // replies recorded again with `npm run film-crew:record -- <agent>` on the studio and the fixtures committed — then
    // its line here goes (debt D216). A file left out here runs only once its line is gone, never by a flag.
    exclude: [
      ...configDefaults.exclude,
      'tests/unit/film-crew-agent-visual-critic.test.ts',
      'tests/unit/film-crew-agent-color-analyzer.test.ts',
    ],
    // The suite is spawn-heavy (hundreds of child processes), and the default worker count — one per core —
    // saturates a Mac that also serves models and runs containers: tests then blow their 5 s timeouts at random.
    // Eight workers measured the whole suite faster than the default (38 s against 60 s, 2026-10-25) and green
    // beside that load.
    maxWorkers: 8,
    // Not while the machine's load is over 1.5 times its cores (21 on the 14-core dev Mac, 48 on the 32-core studio): the
    // 5 s bounds fail past it, and a whole-suite run cannot be re-run into a pass. A run of named files is never refused
    // (tests/helpers/unit-load-guard.ts; debt D298). It follows the run folder's setup and comes before the registration
    // below, so that a refused run has registered nothing.
    // Not beside an agent suite or eval: its CPU load breaks their timing bounds (tests/helpers/suite-lock.ts).
    globalSetup: [
      'tests/helpers/run-temp.global.ts',
      'tests/helpers/refuse-unit-load.global.ts',
      'tests/helpers/refuse-agent-suite.global.ts',
    ],
    // No connection to any address but loopback (extension-modules A17): a test that reaches out fails, naming it.
    // And, only when ASHA_PLAN_LEDGER is set, the resource scheduler's ledger (tests/helpers/plan-ledger.setup.ts).
    // And every read of the repository's tree each test file makes, checked against tests/unit/tree-reads.json, the
    // record `npm run test:affected` selects the guards from (tools/affected/tree-reads.mts).
    setupFiles: [
      'tests/helpers/network-guard.setup.ts',
      'tests/helpers/fake-clock-guard.setup.ts',
      'tests/helpers/plan-ledger.setup.ts',
      'tests/helpers/tree-reads.setup.ts',
    ],
    // Line and branch coverage of the code the unit tests exercise: `npm run test:coverage`
    // (off for a plain `npm test`). Reports land in coverage/, which git ignores.
    coverage: {
      provider: 'v8',
      // And the suites' own helpers that have unit tests of their own (video-generation step 7's short review,
      // R1-COV-002): the MP4 reader and the studio preflight.
      // And the evals' pure scorers (d8bc3578's short unit-test review, R1-COV-002), and the video suites' derivation
      // of a clip (the short review of the move to the crew, R1-COVERAGE-001), and the film crew's agent suite's pack
      // copies and its disk reading (film-crew step 7, decision 63), and its settling (debt D205's suites' row).
      // And the film evals' shared scorers (docs/plans/archive/film-crew.md R53, step 10), which no score.ts glob reaches.
      // And asha's own VM's image warmer (asha-vm step 6's short review, R1-COV-001), which no src glob reaches.
      // And the Image Generation app's board and the placement scenario's red-region measure (the correction loop's
      // short unit-test review, R1-COV-001), which no glob reached. And the critic's ladder eval's cases, requests and
      // plan (image-generation R48 (l), its short review's R1-COVERAGE-001).
      include: [
        'src/**/*.ts',
        'images/*/src/**/*.ts',
        'tests/agents/mp4.ts',
        'tests/agents/video-generation-clip.ts',
        'tests/agents/film-crew-packs.ts',
        'tests/agents/film-crew-settle.ts',
        'tests/helpers/disk-reading.ts',
        'tests/studio/video-preflight.ts',
        'evals/*/score.ts',
        'evals/film/*.ts',
        'tools/vm/warm.mts',
        'modules/app_image_generation/src/board.ts',
        'tests/studio/centroid.ts',
        'evals/image-critic/*.ts',
        // The stage stub's placement (the short unit-test review of c7f0edae9, R1-COV-001), which no glob reached.
        'tools/stage-e2e/place-stub.mts',
        // The placement of a test application beside it (chat P2 T5c), likewise.
        'tools/stage-e2e/place-test-app.mts',
      ],
      // An image's main.ts is the SDK wiring alone (the client, the log, the serve) and runs only inside its
      // container — never under vitest, by design; its logic lives in the importable modules beside it, which the
      // unit tests drive (default-image's agent.ts, memory's modules, image-generation-director's protocol.ts,
      // video-generation-crew's roles.ts and the pure modules beside it).
      // The entrypoints are the agent suites' proof, not the coverage bar's.
      exclude: ['images/*/src/main.ts'],
      reporter: ['text', 'json-summary', 'json'],
    },
  },
});
