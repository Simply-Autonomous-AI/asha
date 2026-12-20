// A file nobody has added yet, shown to the guards `npm run test:affected` runs (run.mts). A guard that lists the tree
// with `git ls-files` or `git grep` sees tracked files alone: on 2026-12-11 shipped-files was chosen for a new test file, ran, passed
// it, and went red once the commit (687f33907) added the file. So the guards get a copy of the index that lists the new
// files as well; the repository's own index, which others working in the checkout commit from, is only read. The unit
// config's setup file gives the copy to those two in the checkout and to nothing else (tests/helpers/new-files.ts).

import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** The variable that names the copy to the setup file. Not git's own, which every test's git would read. */
export const NEW_FILES_INDEX = 'ASHA_NEW_FILES_INDEX';

const GIT_BOUND_MS = 120_000;

/**
 * A copy, in the folder `scratch`, of the index of the repository at `root`, listing `added` too: its path, or undefined
 * when nothing is new. `env` is git's whole environment.
 */
export function indexWithNewFiles(
  root: string,
  scratch: string,
  added: readonly string[],
  env: NodeJS.ProcessEnv,
): string | undefined {
  // One removed since it was listed, as by another agent in the checkout, is no longer a file to show.
  const present = added.filter((path) => existsSync(join(root, path)));
  if (present.length === 0) return undefined;
  const git = (args: readonly string[], extra: NodeJS.ProcessEnv = {}, input?: string): string => {
    const result = spawnSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      timeout: GIT_BOUND_MS,
      env: { ...env, ...extra },
      ...(input === undefined ? {} : { input }),
    });
    if (result.error !== undefined) throw result.error;
    if (result.status !== 0) throw new Error(`git ${args.join(' ')} exited ${String(result.status)}: ${result.stderr}`);
    return result.stdout;
  };
  const index = join(scratch, 'index');
  copyFileSync(resolve(root, git(['rev-parse', '--git-path', 'index']).trimEnd()), index);
  // Listed, their content not stored: the repository gains at most git's empty object, and its index nothing. Each name is taken as it is, never a pattern.
  git(
    ['--literal-pathspecs', 'add', '--intent-to-add', '--pathspec-from-file=-', '--pathspec-file-nul'],
    { GIT_INDEX_FILE: index },
    present.join('\0'),
  );
  return index;
}
