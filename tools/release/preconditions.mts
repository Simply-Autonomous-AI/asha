// The release's preconditions, in their order (docs/plans/archive/brew-install.md R11; debt-paydown-2 R9): Homebrew's trust
// of the local tap first, then a clean working tree, the tag v<version> at HEAD, no owner decision answered and not
// applied, no shipped pack with a notice the licence agreement cannot show, every engine verified against upstream (model-builds R5), and no release of
// this version already written. Apart from pack.mts, which cuts a release when it is imported, and with its child
// processes and its reads injected, so that its tests run the sequence in-process with exact call lists
// (tests/unit/release.test.ts; the unit-test review's R1-LAT-004). It only reads: a refusal leaves nothing written.

import { basename, join } from 'node:path';

import {
  ReleaseRefused,
  checkEnginesVerified,
  checkTagMatchesHead,
  checkTapTrust,
  engineVerifier,
  run,
} from './checks.mjs';
import type { SpawnText } from './checks.mjs';
import { DECISION_QUEUE, unappliedDecisionsRefusal } from './decisions.mjs';
import { LICENCE_AGREEMENT, noticeCheck } from '../oss/notices.mjs';

/**
 * Committed but not shipped: the agent suite's fixture teams, two of them broken on purpose (tests/agents/teams.test.ts),
 * its test-only images (images/suite-*: agent-persistence A17's image that fails erase-user on purpose, agent-files'
 * scripted image), the eval's test-only recipes (recipes/suite-*: agent-files A9's), and a product team's demo suite
 * pack (modules/suite_*, such as modules/suite_image_generation: docs/plans/nonneural-3d-modeler.md R19 — the shipped
 * tree keeps the reference pack modules/image_generation, the suite installs its own variant).
 */
export const NOT_SHIPPED: readonly string[] = [
  ':(exclude)teams/suite-*',
  ':(exclude)images/suite-*',
  ':(exclude)recipes/suite-*',
  ':(exclude)modules/suite_*',
];

/** What the preconditions run and read: node's spawnSync, readFileSync and existsSync in a release. */
export interface PreconditionDeps {
  readonly spawn: SpawnText;
  /** A file's text; a missing file throws an error whose `code` is `ENOENT`, as readFileSync's does. */
  readonly readFile: (path: string) => string;
  readonly exists: (path: string) => boolean;
}

/** What a release that may go ahead is cut as: its version, HEAD's commit, and where it is written. */
export interface Preconditions {
  readonly version: string;
  readonly commit: string;
  /** build/release/ under the root: the run directory goes here. */
  readonly releases: string;
  /** build/release/v<version>/: the run directory is promoted to it. */
  readonly out: string;
}

/**
 * Refuses while the committed decision queue holds an owner decision answered and not applied (the v0.2.7 escape's
 * earliest check; tools/release/decisions.mts). A tree with no queue, as the public export is, has none to apply; any
 * other read failure is thrown as it is.
 */
function checkDecisionsApplied(root: string, readFile: PreconditionDeps['readFile']): void {
  let text: string | undefined;
  try {
    text = readFile(join(root, DECISION_QUEUE));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const refusal = unappliedDecisionsRefusal(text);
  if (refusal !== undefined) throw new ReleaseRefused(refusal);
}

/** Checks each precondition in order, throwing ReleaseRefused at the first that does not hold; writes nothing. */
export function checkPreconditions(root: string, deps: PreconditionDeps): Preconditions {
  // Before any other check (debt-paydown-2 R9).
  checkTapTrust(root, deps.spawn);

  const { version } = JSON.parse(deps.readFile(join(root, 'package.json'))) as { version: string };
  const git = (...args: string[]): string => run('git', args, root, process.env, deps.spawn);

  const status = git('status', '--porcelain');
  if (status !== '')
    throw new ReleaseRefused(`the working tree is not clean (git status --porcelain):\n${status.trimEnd()}`);

  const commit = checkTagMatchesHead(root, version, deps.spawn);
  // The committed queue, read once the tree is clean and HEAD is the tagged commit: what the release is cut from.
  checkDecisionsApplied(root, deps.readFile);
  // A shipped pack with a notice ships with the licence agreement that shows it (tools/oss/notices.mts), as the export
  // checks: the pack manifests and the agreement's source, in the tree the tarball's dist/ is built from (the tarball
  // itself holds no src/: its build is checked by tarballProblem).
  const shippedPaths = git('ls-files', '--', 'modules/*/module.json', LICENCE_AGREEMENT, ...NOT_SHIPPED)
    .split('\n')
    .filter((p) => p !== '');
  const notices = noticeCheck(shippedPaths, (path) => git('show', `HEAD:${path}`));
  if (!notices.ok) throw new ReleaseRefused(notices.refusal);
  // Every engine the harness ships, verified against upstream as it is now (model-builds R5): the one step that
  // reaches the network, after the local checks; a failure, or no answer, refuses.
  // `:(glob)`, so that `*` matches no `/`: the top level alone, as readEngines reads it (the short review's R1-DESIGN-003).
  const engines = git('ls-files', '--', ':(glob)engines/*.json')
    .split('\n')
    .filter((p) => p !== '')
    .map((p) => basename(p, '.json'));
  checkEnginesVerified(engines, engineVerifier(root, deps.spawn));

  const releases = join(root, 'build', 'release');
  const out = join(releases, `v${version}`);
  if (deps.exists(out)) throw new ReleaseRefused(`${out} already exists; a release is never overwritten`);
  return { version, commit, releases, out };
}
