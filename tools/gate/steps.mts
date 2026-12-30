// The gate's steps (docs/plans/archive/gate-modes.md R1, R7, R8): listed once, here; `npm run check` runs them through the runner
// (gate.mts), and tests/unit/gate.test.ts asserts this list exactly.

import { FILM_CREW_TEAM_SUITES } from '../../tests/agents/film-crew-team-suites.js';

export interface GateStep {
  readonly name: string;
  // The exact command, from the repository root, split on single spaces to run it without a shell.
  readonly command: string;
  // A vitest step also gets the reporter (reporter.mts) and R11's progress file.
  readonly vitest: boolean;
  // The first five steps run at once, as one group (R10).
  readonly group: boolean;
  readonly boundMs: number;
  // The suite files a step runs, when it names them (the film crew team's step); a step whose every suite is parked
  // (tools/parked-apps.json) is shown parked by the gate and starts nothing.
  readonly suites?: readonly string[];
}

const MINUTE = 60_000;
const REPORTERS = '--reporter=default --reporter=./tools/gate/reporter.mts';

function plain(name: string, boundMinutes: number, group: boolean): GateStep {
  return { name, command: `npm run ${name}`, vitest: false, group, boundMs: boundMinutes * MINUTE };
}

function vitestStep(name: string, command: string, boundMinutes: number): GateStep {
  return { name, command: `${command} ${REPORTERS}`, vitest: true, group: false, boundMs: boundMinutes * MINUTE };
}

export const STEPS: readonly GateStep[] = [
  plain('lint', 10, true),
  plain('lint:unused', 10, true),
  plain('format:check', 10, true),
  plain('typecheck', 10, true),
  plain('scan:secrets', 10, true),
  // Each image's API against its committed document and its last released one (docs/plans/chat.md R6); it loads the
  // images' own source, so it does not wait for the build.
  plain('api:check', 10, false),
  vitestStep('test', 'npm test --', 15),
  vitestStep('test:integration', 'npm run test:integration --', 15),
  plain('build', 10, false),
  plain('demos:select', 10, false),
  // No build of their own: they run on the dist/ the build step made (R1).
  vitestStep('test:agents', 'node_modules/.bin/vitest run --config vitest.agents.config.mts', 120),
  // The film crew team's two suites, out of `test:agents`: three times their 103 min in studio run 24 (the owner's
  // answer to `crew-suites-gate-bound`, 2026-11-26; R7).
  {
    ...vitestStep('test:film-crew-team', 'node_modules/.bin/vitest run --config vitest.film-crew-team.config.mts', 310),
    suites: FILM_CREW_TEAM_SUITES,
  },
  vitestStep('eval', 'node_modules/.bin/vitest run --config vitest.eval.config.mts', 45),
  plain('eval:routing:gate', 30, false),
];

/**
 * The film crew's default check (docs/plans/archive/film-crew-v2.md R3, A3): lanes 1 and 2 — the unit and contract lane and
 * the mock integration lane — and the five static checks they need to mean anything. The five static ones run at
 * once, then the unit suite, then the integration suite. `npm run check` stays the repository's gate and still runs
 * every step of STEPS.
 *
 * A bound is a guard against a hang, never a target: sized at 2–3 times the slowest time observed on a supported
 * machine, never tight (the owner, 2026-11-18). R3's 20 minutes is the run's finish, which passing runs keep (6 m 40 s
 * to 8 m 02 s on 2026-11-27); it is not the sum of the bounds, which is 34 minutes (tests/unit/gate.test.ts).
 *
 * lint is 20 minutes (it was 5, set on 2026-11-22 when the tree had 790 source files; it has 1,067 now). Measured on
 * the dev Mac (14 cores) at ef89c651, `npm run lint` alone under the suite lock, three runs: 209 s at a load of 11–14,
 * 260 s at 14–25 and 499 s at 25–107 (CPU 222, 256 and 301 s); a builder's alone: 366 s; the studio's: 132 s. 5 minutes
 * was 0.6 times the slowest and was reached four times on 2026-11-26/27, at loads of 33–162; 20 is 2.4 times the slowest.
 * The other four static steps took 1.6–27 s in check:quick's logs of 2026-11-27, so their 5 minutes stays.
 */
export const QUICK_STEPS: readonly GateStep[] = [
  plain('lint', 20, true),
  plain('lint:unused', 5, true),
  plain('format:check', 5, true),
  plain('typecheck', 5, true),
  plain('scan:secrets', 5, true),
  vitestStep('test', 'npm test --', 8),
  vitestStep('test:integration', 'npm run test:integration --', 6),
];
