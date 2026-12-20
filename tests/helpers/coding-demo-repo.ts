// The coding team's fake project (docs/plans/archive/coding-team.md R28): its files are the pack's checks/demo-repo/, kept
// with no `.git`, and this helper turns them into a fresh repository with one commit on `main` in a folder
// `asha-coding-test-*` directly inside the real os.tmpdir(), the one test folder coding-agent R10 admits outside the
// home folder. Its unit test, the twin's agent suite and the studio's demo all start from it; no test or demo names any
// other repository.

import { copyFileSync, lstatSync, mkdirSync, readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { byCodeUnit } from '../../src/shared/order.js';
import { commitAll, plainGit, tempFolder } from './git-repos.js';

/** The fixture's folder in the tree. */
export const DEMO_REPO = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'modules',
  'coding_team',
  'checks',
  'demo-repo',
);

/** The prefix coding-agent R10 admits for a test folder directly inside the real os.tmpdir(). */
export const DEMO_FOLDER_PREFIX = 'asha-coding-test-';

/** The one commit's message. */
export const DEMO_COMMIT_MESSAGE = 'tally 1.0.0';

/**
 * The fixture's ignore file as the pack keeps it, with no dot, since a module's file list refuses a dot name
 * (docs/plans/archive/coding-team.md Answered 43), and the name the repository gives it.
 */
const PACK_IGNORE = 'gitignore';
const REPO_IGNORE = '.gitignore';

/** Where the fixture's `file` goes in the repository: the ignore file at the top as `.gitignore`, any other as itself. */
function repoPath(file: string): string {
  return file === PACK_IGNORE ? REPO_IGNORE : file;
}

/** Whether `name`, an entry of a folder, is a `.git` of any kind: a folder, a gitlink file or a link. */
function isGit(name: string): boolean {
  return name === '.git';
}

/** The paths under `root/prefix`, relative to `root`, unsorted. */
function walk(root: string, prefix: string): string[] {
  return readdirSync(join(root, prefix)).flatMap((name) => {
    const path = `${prefix}${name}`;
    return !isGit(name) && lstatSync(join(root, path)).isDirectory() ? walk(root, `${path}/`) : [path];
  });
}

/**
 * Every path under `root` (the fixture's folder, the caller's to name), relative, in code-unit order: each regular
 * file, and each entry that is not a regular file or a folder (a link, a pipe) or is a `.git` of any kind (a folder
 * empty or not, a gitlink file), at any depth, as itself and never read through, so a caller sees it.
 */
export function demoFiles(root: string): string[] {
  return walk(root, '').sort(byCodeUnit);
}

/**
 * Why the entry `file` of the fixture at `root`, a path `demoFiles` listed, cannot be copied into a repository: it is a
 * `.git` of any kind, or it is not a regular file. Undefined when it can. Decided here, apart from the copy, so a test
 * hands it a named pipe without a broken guard making the copy wait on that pipe.
 */
export function fixtureRefusal(root: string, file: string): string | undefined {
  if (isGit(basename(file)))
    return `the coding team's fixture holds ${file}, which is a .git, and R28's fixture holds none`;
  return lstatSync(join(root, file)).isFile()
    ? undefined
    : `the coding team's fixture holds ${file}, which is not a regular file`;
}

/**
 * A fresh repository of the fixture at `root`: a new folder `asha-coding-test-<random>` directly inside the real
 * os.tmpdir(), `git init -b main`, the fixture's files copied in (its `gitignore` as `.gitignore`), and one commit. Returns the folder's real path; the
 * caller removes it. Throws `fixtureRefusal`'s text for the first entry it refuses, before any folder is made.
 */
export function demoRepository(root: string): string {
  const files = demoFiles(root);
  const [refusal] = files.flatMap((file) => fixtureRefusal(root, file) ?? []);
  if (refusal !== undefined) throw new Error(refusal);
  const repo = tempFolder(DEMO_FOLDER_PREFIX);
  plainGit(repo, ['init', '-q', '-b', 'main']);
  files.forEach((file) => {
    mkdirSync(dirname(join(repo, repoPath(file))), { recursive: true });
    copyFileSync(join(root, file), join(repo, repoPath(file)));
  });
  commitAll(repo, DEMO_COMMIT_MESSAGE);
  return repo;
}
