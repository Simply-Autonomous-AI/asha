// run.mts's wiring (tools/affected/run.mts; the short review of 2026-12-06, R1-TEST-007): pairs of a path and a unit test
// that reads it from disk, each a change the review found escaping its guards. The real record, ladders and markers, read
// by inputs.mts as run.mts reads them, must choose the test for a change to the path. The pairs the public export ships
// both halves of are asserted by tests/unit/test-affected.test.ts, the rest by its internal twin,
// tests/unit/test-affected-tree.test.ts (R2-EXPORT-004), split by the export's manifest.

import { internalOnly } from './oss-tree.js';

/** Each path and the unit test, by its name under tests/unit/, that a change to it must run. */
const PAIRS: readonly (readonly [path: string, test: string])[] = [
  ['images/default-image/Dockerfile', 'vm-warm'],
  ['images/default-image/Dockerfile', 'dependencies-tree'],
  ['harness-images/plugin-base/Dockerfile', 'base-image-pins'],
  ['tests/agents/patterns/fixture.ts', 'agent-addresses'],
  ['tests/eval/hello-world.eval.test.ts', 'test-daemons'],
  ['src/daemon/log.ts', 'resources-scheduler'],
  ['modules/aws_cli/module.json', 'modules-manifest-tree'],
  ['modules/aws_cli/module.json', 'reference-modules-tree'],
  ['modules/aws_cli/module.json', 'install-command-tree'],
  ['images/default-image/src/main.ts', 'images-tree'],
  ['tests/studio/video-generation.studio.test.ts', 'gate'],
  ['tests/helpers/git-repos.ts', 'git-helper-bound'],
  ['src/daemon/cloud/channel-content.ts', 'cloud-channels-acceptance'],
  ['docs/patterns/p01-delegation.md', 'pattern-coverage-tree'],
  ['teams/rainbow/team.json', 'teams-tree'],
  ['teams/rainbow/team.json', 'agent-colour-tree'],
  ['catalogue/qwen3-8b-q4_k_m.json', 'agent-transcript-tree'],
  ['catalogue/qwen3-8b-q4_k_m.json', 'licence-agreement-tree'],
  ['README.md', 'readme'],
  ['README.md', 'secret-scan'],
  ['modules/video_generation/module.json', 'agents-tree'],
  ['modules/video_generation/module.json', 'video-preflight-tree'],
  ['vitest.config.mts', 'fake-clock-guard'],
  ['sdlc/long-reviews.json', 'reviews-owed'],
  ['workflows/image-generation/workflow.json', 'boot-module-ensure-tree'],
  ['evals/routing/run.ts', 'routing'],
  ['package.json', 'gate'],
  ['decisions/queue.json', 'decision-queue'],
  ['docs/plans/debt.md', 'docs'],
  ['images/default-image/Dockerfile', 'node-version'],
];

/** Whether the export leaves out the path or the test of a pair. */
const internalPair = ([path, test]: readonly [string, string]): boolean =>
  internalOnly(path) || internalOnly(`tests/unit/${test}.test.ts`);

/**
 * The pairs whose path and test the public export both ships (`shipped`), or whose path or test only this repository
 * holds (`internal`). One export for both halves, so that each half of the published tree uses it: the internal half
 * alone would be an export nothing in the export imports (knip, in oss:check's clone).
 */
export const wiring = (half: 'shipped' | 'internal'): (readonly [string, string])[] =>
  PAIRS.filter((pair) => internalPair(pair) === (half === 'internal'));

/**
 * What to do when the record names a test file that is gone (the short review of 2026-12-06, R2-DOC-010): any run of
 * the recorder drops the line of every test no longer on disk.
 */
export const GONE_TESTS =
  'tests/unit/tree-reads.json names a test file that is gone: run `npm run tree-reads -- tests/unit/test-affected.test.ts` ' +
  'and commit the record, which drops its line';
