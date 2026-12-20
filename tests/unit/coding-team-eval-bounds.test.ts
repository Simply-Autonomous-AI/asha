// The bounds the coding team's three studio files on the real pack share with their runner (docs/plans/archive/coding-team.md
// step 11, R30, R31; tests/agents/coding-team-eval-bounds.ts): one case is its launch, the eval's own 8 h (R27: the
// pack's director has no clock on the whole run), the CLI's wait and its calls; a suite is its runs' cases; and the runner names each suite's home by the
// name its test file gives agentSuite, so the model servers it stops after a run are that suite's — that last, a check
// of the probe's runner evals/probes/coding-team-2026-11-28/studio/lock.sh, is the internal
// tests/unit/coding-team-eval-bounds-lock.test.ts (the published tree holds no probe; docs/plans/archive/oss-release.md R2, R12).
import { describe, expect, it } from 'vitest';

import {
  DEMO_RUNS,
  EVAL_RUNS,
  EVAL_RUN_BOUND_MS,
  STEP11_RUNS,
  caseMs,
  runMs,
  suiteMs,
} from '../agents/coding-team-eval-bounds.js';

describe("the coding team's studio bounds (step 11, R30, R31)", () => {
  it("a case is the 1,800,000 ms launch, the eval's 28,800,000 and the CLI's 120,000, two CLI calls and two scoring containers", () => {
    expect([EVAL_RUN_BOUND_MS, runMs(), caseMs()]).toEqual([28_800_000, 28_920_000, 31_200_000]);
  });

  it('step 11 is three runs, the eval fifteen, the demo one, and a suite its runs’ cases', () => {
    expect([STEP11_RUNS, EVAL_RUNS, DEMO_RUNS]).toEqual([3, 15, 1]);
    expect([suiteMs(STEP11_RUNS), suiteMs(EVAL_RUNS), suiteMs(DEMO_RUNS)]).toEqual([
      93_600_000, 468_000_000, 31_200_000,
    ]);
  });
});
