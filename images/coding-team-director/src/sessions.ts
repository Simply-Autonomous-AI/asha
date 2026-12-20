// The check after every model member's session (docs/plans/archive/coding-team.md R14, R16, R4, R36, R8): before anything
// else, the tree is scanned by lstat, never by git, for an entry named `.git` at any depth and an entry that is no
// regular file, folder or link; then git's status names every path the session changed, each of which must be one R16
// allows the member (the tester's under the profile's test folders, the coder's outside them, no other member's at
// all) and none an install input, a frozen file, a command's evidence file or a rule file; and no changed file of 256
// bytes or more may have the sha256 of a file in the install manifest. A session that fails is restored to the commit
// before it, as a command of record is, and counted failed. One that passes has its ignored paths made equal to the
// snapshot and its changes committed by the director, one commit a session with the member's name and the step, after
// a last look for a gitlink (mode 160000) in the index; then /repo is given back to uid 1001.

import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { TASK_UID } from '../../../src/agent-sdk/folder-task.js';
import { byCodeUnit } from '../../../src/shared/order.js';
import { restoreTree, scanTree, type CommandDeps, type Restored } from './commands.js';
import { DIRECTOR_GIT_BOUND_MS, gitEnvironment, gitlinks, runGit } from './git.js';
import { under } from './rounds.js';
import { equalize, ignoredPaths, WORKSPACE_MAX_BYTES, type Manifest, type Snapshot } from './snapshot.js';

/** The smallest changed file R14 holds against the install manifest (R5, R14). */
const INSTALLED_MIN_BYTES = 256;

/** The members whose sessions may change the tree (R16): the tester inside the test folders, the coder outside. */
type Writer = 'tester' | 'coder';

/** What a session is checked against: whose it was, the profile's folders and protected files, and the install. */
export interface SessionRules {
  /** The member; any but the tester and the coder may change nothing. */
  readonly member: string;
  /** The step, as the commit message names it: "tests", "code", "repair", "fix R1-DESIGN-001". */
  readonly step: string;
  readonly testDirs: readonly string[];
  /** Each file no session may change, with why: install inputs, frozen files, evidence paths, rule files (R14). */
  readonly protectedPaths: ReadonlyMap<string, string>;
  /** The install manifest (R36): no changed file may hold one of its files' bytes. */
  readonly manifest: Manifest;
  readonly snapshot: Snapshot;
}

/** A session's check: committed (its commit, or null when it changed nothing), failed with why, or over 16 GiB. */
export type SessionCheck =
  | { readonly kind: 'committed'; readonly commit: string | null; readonly changed: readonly string[] }
  | { readonly kind: 'failed'; readonly reason: string; readonly restored: Restored }
  | { readonly kind: 'over-size' };

/** A porcelain v1 record's status names a rename or a copy, whose source is the next record. */
const carriesSource = (status: string): boolean => status.includes('R') || status.includes('C');

/** Where a porcelain v1 record's path begins, after its two status letters and a space; its status's length. */
const PATH_AT = 3;
const STATUS_LENGTH = 2;

/** Every path `git status --porcelain=v1 -z --untracked-files=all` names, a rename's source among them, sorted. */
export function changedPaths(statusZ: string): readonly string[] {
  // Read in order: a rename's or copy's source is the record after it, a path with no status of its own.
  const read = statusZ
    .split('\0')
    .filter((r) => r !== '')
    .reduce<{ readonly paths: readonly string[]; readonly source: boolean }>(
      (state, record) =>
        state.source
          ? { paths: [...state.paths, record], source: false }
          : { paths: [...state.paths, record.slice(PATH_AT)], source: carriesSource(record.slice(0, STATUS_LENGTH)) },
      { paths: [], source: false },
    );
  return [...new Set(read.paths)].sort(byCodeUnit);
}

/** Why `member` may not change `path` (R16), or undefined when it may. */
function outsideItsPaths(member: string, path: string, testDirs: readonly string[]): string | undefined {
  const writer: Writer | undefined = member === 'tester' || member === 'coder' ? member : undefined;
  if (writer === undefined) return `the ${member} may change no file, and it changed ${path}`;
  const inTests = under(path, testDirs);
  if (writer === 'tester' && !inTests) return `the tester changed ${path}, outside the profile's test folders`;
  if (writer === 'coder' && inTests) return `the coder changed ${path}, inside the profile's test folders`;
  return undefined;
}

/** The sha256 of every file in the manifest. */
function manifestFiles(manifest: Manifest): ReadonlySet<string> {
  return new Set(manifest.entries.flatMap((e) => (e.type === 'file' ? [e.sha256] : [])));
}

/** Why a changed path breaks R14 (its member's paths, a protected file, an installed file's bytes), or undefined. */
function brokenRule(
  root: string,
  path: string,
  rules: SessionRules,
  installed: ReadonlySet<string>,
): string | undefined {
  const own = outsideItsPaths(rules.member, path, rules.testDirs);
  if (own !== undefined) return own;
  const protectedReason = rules.protectedPaths.get(path);
  if (protectedReason !== undefined) return `the ${rules.member} changed ${path}, ${protectedReason}`;
  let stat;
  try {
    stat = lstatSync(join(root, path));
  } catch (error) {
    // A deleted path holds no bytes to compare.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  if (!stat.isFile() || stat.size < INSTALLED_MIN_BYTES || installed.size === 0) return undefined;
  const digest = createHash('sha256')
    .update(readFileSync(join(root, path)))
    .digest('hex');
  return installed.has(digest) ? `the ${rules.member} added ${path}, which holds an installed package file` : undefined;
}

/** The session failed: restored to the commit before it and logged with why (R14, R32). */
async function failed(deps: CommandDeps, rules: SessionRules, reason: string): Promise<SessionCheck> {
  const restored = await restoreTree(deps, rules.snapshot, reason);
  deps.log.warn('director.session_failed', { member: rules.member, step: rules.step, reason });
  return { kind: 'failed', reason, restored };
}

/**
 * Checks the session `rules` names and commits what it changed (R14). The tree's commit before the session is HEAD:
 * the director commits after every session that passes, and nothing else moves HEAD.
 */
export async function checkSession(deps: CommandDeps, rules: SessionRules): Promise<SessionCheck> {
  const root = deps.director.workTree;
  const scan = scanTree(root);
  const left = [...scan.nested, ...scan.strays].sort(byCodeUnit);
  if (left.length > 0) return failed(deps, rules, `the ${rules.member}'s session left ${left.join(', ')}`);
  if (scan.bytes > (deps.workspaceMaxBytes ?? WORKSPACE_MAX_BYTES)) return { kind: 'over-size' };
  const status = await runGit(deps.run, deps.director, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  const changed = changedPaths(status.stdout);
  const installed = manifestFiles(rules.manifest);
  const broken = changed.map((path) => brokenRule(root, path, rules, installed)).find((r) => r !== undefined);
  if (broken !== undefined) return failed(deps, rules, broken);
  const ignored = await runGit(deps.run, deps.director, ['status', '--porcelain=v1', '-z', '--ignored']);
  equalize(root, deps.records.installed, rules.snapshot, ignoredPaths(ignored.stdout));
  let commit: string | null = null;
  if (changed.length > 0) {
    await runGit(deps.run, deps.director, ['add', '-A']);
    const links = gitlinks((await runGit(deps.run, deps.director, ['ls-files', '--stage', '-z'])).stdout);
    if (links.length > 0) return failed(deps, rules, `the ${rules.member}'s session left gitlinks ${links.join(', ')}`);
    await runGit(deps.run, deps.director, ['commit', '-q', '-m', `${rules.member}: ${rules.step}`]);
    commit = (await runGit(deps.run, deps.director, ['rev-parse', 'HEAD'])).stdout.trim();
  }
  const chown = await deps.run({
    argv: ['chown', '-R', `${String(TASK_UID)}:${String(TASK_UID)}`, root],
    env: gitEnvironment(deps.director),
    timeoutMs: DIRECTOR_GIT_BOUND_MS,
  });
  if (chown.code !== 0) throw new Error(`chown -R of ${root} exited ${String(chown.code)}: ${chown.stderr.trim()}`);
  deps.log.info('director.session', { member: rules.member, step: rules.step, changed, commit });
  return { kind: 'committed', commit, changed };
}
