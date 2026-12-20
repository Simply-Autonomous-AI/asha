// The release's preconditions, in their order (docs/plans/archive/brew-install.md R11; debt-paydown-2 R9): Homebrew's trust
// of the local tap first, then a clean working tree, the tag v<version> at HEAD, no owner decision answered and not
// applied, no shipped pack with a notice the licence agreement cannot show, no image with an API whose document is not
// recorded as the one it is held to (chat R27), no shipped image that includes an image the release leaves out
// (image.json `includes`), every engine verified against upstream (model-builds R5), and no release
// of this version already written. Apart from pack.mts, which cuts a release when it is imported, and with its child
// processes and its reads injected, so that its tests run the sequence in-process with exact call lists
// (tests/unit/release.test.ts; the unit-test review's R1-LAT-004). It only reads: a refusal leaves nothing written.

import { basename, join } from 'node:path';

import {
  ENTRIES,
  ReleaseRefused,
  checkEnginesVerified,
  checkTagMatchesHead,
  checkTapTrust,
  engineVerifier,
  run,
} from './checks.mjs';
import type { SpawnText } from './checks.mjs';
import { API_RECORD_PATHSPECS, apiRecordsRefusal } from './api-records.mjs';
import { DECISION_QUEUE, unappliedDecisionsRefusal } from './decisions.mjs';
import { HELD_BACK, heldBackPathspecs } from './held-back.mjs';
import { IMAGE_MANIFEST_PATHSPECS, imageIncludesRefusal } from './image-includes.mjs';
import { LADDER_EVAL_PATHSPECS, ladderEvalFiles } from './ladder-evals.mjs';
import { LICENCE_AGREEMENT, noticeCheck } from '../oss/notices.mjs';

/**
 * Committed but not shipped: the agent suite's fixture teams, two of them broken on purpose (tests/agents/teams.test.ts),
 * its test-only images (images/suite-*: agent-persistence A17's image that fails erase-user on purpose, agent-files'
 * scripted image), the eval's test-only recipes (recipes/suite-*: agent-files A9's), and a product team's demo suite
 * pack (modules/suite_*, such as modules/suite_image_generation: docs/plans/archive/nonneural-3d-modeler.md R19 — the shipped
 * tree keeps the reference pack modules/image_generation, the suite installs its own variant).
 */
const SUITE_NOT_SHIPPED: readonly string[] = [
  ':(exclude)teams/suite-*',
  ':(exclude)images/suite-*',
  ':(exclude)recipes/suite-*',
  ':(exclude)modules/suite_*',
];

/**
 * What a release leaves out of every git listing and archive it makes: the agent suite's fixtures, then each path the
 * list of what is held back holds (tools/release/held-back.mts: Chat's image, packs and application until it works,
 * R115, R119). `held` is that list, which a test plants.
 */
export const notShipped = (held: readonly string[]): string[] => [...SUITE_NOT_SHIPPED, ...heldBackPathspecs(held)];

/** The release's own: the suite's fixtures, and `HELD_BACK`. */
export const NOT_SHIPPED: readonly string[] = notShipped(HELD_BACK);

/** Entries not tracked in git: dist/ from the build, node_modules/ from copyAgentPackages over the build's dist/agent-packages/. */
const UNTRACKED: readonly string[] = ['dist', 'node_modules'];

/** An entry archived file by file, not whole: evals/, of which a release ships only its ladders' files (ladder-evals.mts). */
const BY_FILE: readonly string[] = ['evals'];

/**
 * The arguments of the `git archive` that writes the tracked entries of the release from the commit itself, so an
 * ignored file in the checkout (a .DS_Store, a stray node_modules) never ships (PRINCIPLES §13): every entry that is
 * tracked, less `notShipped(held)`, and of evals/ exactly `evalFiles` (`ladderEvalFiles`: what the shipped ladders' loads
 * read; chat R269), each a literal path. A path of the list that does not exist is no matter to git.
 */
export const archiveArgs = (archive: string, held: readonly string[], evalFiles: readonly string[] = []): string[] => [
  'archive',
  '--format=tar',
  `--output=${archive}`,
  'HEAD',
  '--',
  ...ENTRIES.filter((entry) => !UNTRACKED.includes(entry) && !BY_FILE.includes(entry)),
  ...evalFiles.map((path) => `:(literal)${path}`),
  ...notShipped(held),
];

/**
 * The `git archive` arguments of a release cut from `root` at HEAD: archiveArgs with the eval files of the ladders HEAD
 * holds (chat R269), read through `git`, which runs git in `root` and returns its output. pack.mts writes the release's
 * tree with it, and tests/unit/release-ladders.test.ts loads the ladders over the tree it writes.
 */
export function releaseArchiveArgs(
  archive: string,
  held: readonly string[],
  git: (...args: string[]) => string,
): string[] {
  const tracked = git('ls-files', '--', ...LADDER_EVAL_PATHSPECS, ...notShipped(held))
    .split('\n')
    .filter((path) => path !== '');
  return archiveArgs(
    archive,
    held,
    ladderEvalFiles(tracked, (path) => git('show', `HEAD:${path}`)),
  );
}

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
export function checkPreconditions(
  root: string,
  deps: PreconditionDeps,
  held: readonly string[] = HELD_BACK,
): Preconditions {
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
  const shippedPaths = git('ls-files', '--', 'modules/*/module.json', LICENCE_AGREEMENT, ...notShipped(held))
    .split('\n')
    .filter((p) => p !== '');
  const notices = noticeCheck(shippedPaths, (path) => git('show', `HEAD:${path}`));
  if (!notices.ok) throw new ReleaseRefused(notices.refusal);
  // An image with an API is released with its document recorded (docs/plans/chat.md R27): read from HEAD, which the
  // clean tree and the tag have made the tree the tarball is cut from, and before the engines' network step. The
  // test-only images are left out as everywhere else in a release (R28).
  const apiRefusal = apiRecordsRefusal(
    git('ls-files', '--', ...API_RECORD_PATHSPECS, ...notShipped(held))
      .split('\n')
      .filter((p) => p !== ''),
    (path) => git('show', `HEAD:${path}`),
  );
  if (apiRefusal !== undefined) throw new ReleaseRefused(apiRefusal);
  // An image that ships includes only images that ship (image.json `includes`; tools/release/image-includes.mts): the
  // manifests of the shipped images, and of the images of the shipped packs, read from HEAD with the same exclusions, so
  // an included test-only or held-back image, whose compiled folder the tarball would not hold, refuses the release
  // before it builds.
  const includesRefusal = imageIncludesRefusal(
    git('ls-files', '--', ...IMAGE_MANIFEST_PATHSPECS, ...notShipped(held))
      .split('\n')
      .filter((p) => p !== ''),
    (path) => git('show', `HEAD:${path}`),
  );
  if (includesRefusal !== undefined) throw new ReleaseRefused(includesRefusal);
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
