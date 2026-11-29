// `npm run test:affected` (CONTRIBUTING.md), its pure half: where the changed paths come from and what runs on them.
// The coding team's director names the run's changed paths in ASHA_CHANGED_PATHS for every command of record
// (docs/plans/coding-team.md R13); a person running it has no such file, and the paths are then taken from git.

import { byCodeUnit } from '../../src/shared/order.js';

/** The variable the coding team's director sets (coding-team R13). */
const CHANGED_PATHS_VARIABLE = 'ASHA_CHANGED_PATHS';

/** What a person sees when the paths come from git, not the director's file. */
export const FALLBACK_NOTE = `test:affected: ${CHANGED_PATHS_VARIABLE} is unset, so the changed paths are the diff against origin/main and the untracked files`;

/** Where the changed paths are read from: the environment, a file read and git's output, injected for the tests. */
export interface AffectedSources {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly readFile: (path: string) => string;
  readonly git: (args: readonly string[]) => string;
}

/** The changed paths, sorted, and the note to print when they came from git. */
interface Changed {
  readonly paths: readonly string[];
  readonly note: string | null;
}

/** The files each program is given, and the code under src/ that must have a test. */
export interface Selection {
  readonly vitest: readonly string[];
  readonly eslint: readonly string[];
  readonly prettier: readonly string[];
  readonly source: readonly string[];
}

/** One program to run, from the repository's root. */
interface Step {
  readonly name: 'vitest' | 'eslint' | 'prettier';
  readonly file: string;
  readonly args: readonly string[];
}

/** The code files vitest and eslint are given: TypeScript and JavaScript, any module kind. */
const CODE = /\.(?:[cm]?ts|tsx|[cm]?js)$/;

/** Sorted by code unit, duplicates dropped. */
function sorted(paths: readonly string[]): readonly string[] {
  return [...new Set(paths)].sort(byCodeUnit);
}

/** The paths of a NUL-separated list. */
function nulList(text: string): readonly string[] {
  return text.split('\0').filter((p) => p !== '');
}

/** The changed paths: the director's file when the variable is set (a missing file fails loudly), else git's. */
export function changedPaths(sources: AffectedSources): Changed {
  const file = sources.env[CHANGED_PATHS_VARIABLE];
  if (file !== undefined && file !== '') {
    const paths = sources
      .readFile(file)
      .split('\n')
      .filter((p) => p !== '');
    return { paths: sorted(paths), note: null };
  }
  const diff = nulList(sources.git(['diff', '-z', '--name-only', '--no-renames', 'origin/main']));
  const untracked = nulList(sources.git(['ls-files', '-z', '--others', '--exclude-standard']));
  return { paths: sorted([...diff, ...untracked]), note: FALLBACK_NOTE };
}

/** What each program is given: deleted paths dropped, code to vitest and eslint, every file to prettier. */
export function selection(paths: readonly string[], exists: (path: string) => boolean): Selection {
  const present = paths.filter(exists);
  const code = present.filter((p) => CODE.test(p));
  return {
    vitest: code,
    eslint: code,
    prettier: present,
    source: code.filter((p) => p.startsWith('src/') && !p.endsWith('.d.ts')),
  };
}

/** The src/ files no test of the unit suite imports, directly or not. */
export function missingTests(source: readonly string[], relatedTests: (path: string) => number): readonly string[] {
  return source.filter((p) => relatedTests(p) === 0);
}

/** The programs to run on a selection, each the repository's own, as `npm test`, `npm run lint` and Prettier run. */
export function plan(chosen: Selection): readonly Step[] {
  const steps: Step[] = [];
  if (chosen.vitest.length > 0)
    steps.push({
      name: 'vitest',
      file: 'node',
      args: [
        'node_modules/vitest/vitest.mjs',
        'related',
        '--run',
        '--passWithNoTests',
        '--config',
        'vitest.config.mts',
        ...chosen.vitest,
      ],
    });
  if (chosen.eslint.length > 0)
    steps.push({
      name: 'eslint',
      file: 'node',
      args: [
        '--max-old-space-size=8192',
        'node_modules/eslint/bin/eslint.js',
        '--max-warnings',
        '0',
        '--no-warn-ignored',
        ...chosen.eslint,
      ],
    });
  if (chosen.prettier.length > 0)
    steps.push({
      name: 'prettier',
      file: 'node',
      args: ['node_modules/prettier/bin/prettier.cjs', '--check', '--ignore-unknown', ...chosen.prettier],
    });
  return steps;
}
