import { defineConfig } from 'vitest/config';

import { HOOK_MS, TEST_MS } from './tests/agents/suite-bounds.js';

// The studio's suites (docs/plans/archive/text-to-image.md R9, R10; docs/plans/archive/workflows.md A7; docs/plans/archive/image-generation.md
// R18, R19; docs/plans/archive/video-generation.md R18, R19): the real Image Generation and Video Generation teams through
// ./asha, their pipelines drawing, editing and filming on the host. `npm run
// eval:studio`, on a Mac whose launch memory rule admits the team — the studio, never the 48 GiB reference Mac, which
// refuses its launch by design (text-to-image R8) — so no gate step runs it. Like the eval suite, each file starts its
// own daemon on the real models. It also runs a studio test outside tests/studio/, a `tests/agents/*.studio.test.ts`
// file, by the owner's answer (b) to `resource-scheduler-sandbox-test-location` (2026-11-27): "A new file outside that
// folder, run on the studio the same way"; the agent step's config leaves those out.
export default defineConfig({
  test: {
    include: ['tests/studio/**/*.test.ts', 'tests/agents/**/*.studio.test.ts'],
    // One agent suite or eval at a time on this machine, and no unit or integration run beside it (tests/helpers/suite-lock.ts).
    globalSetup: [
      'tests/helpers/run-temp.global.ts',
      'tests/helpers/take-agent-suite-lock.global.ts',
      'tests/helpers/warm-host-cache.global.ts',
    ],
    // One file at a time: each loads its pack's image or video models and the team's chat models.
    fileParallelism: false,
    // A test's and a hook's bound when they name none (tests/agents/suite-bounds.ts): a hook's covers a suite's finish,
    // whose `./asha --stop` waits up to the CLI's own 2,250 s (film-crew decision 86).
    testTimeout: TEST_MS,
    hookTimeout: HOOK_MS,
  },
});
