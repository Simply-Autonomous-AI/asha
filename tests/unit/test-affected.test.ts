// `npm run test:affected` (CONTRIBUTING.md): where its changed paths come from, and what it runs on them.

import { describe, expect, it } from 'vitest';

import {
  FALLBACK_NOTE,
  changedPaths,
  missingTests,
  plan,
  selection,
  type AffectedSources,
} from '../../tools/affected/select.mjs';

/** A source of the changed paths, recording each git call. */
function sources(
  env: Readonly<Record<string, string>>,
  files: Readonly<Record<string, string>> = {},
): AffectedSources & { readonly gitCalls: string[][] } {
  const gitCalls: string[][] = [];
  return {
    env,
    readFile: (path) => {
      const text = files[path];
      if (text === undefined) throw new Error(`ENOENT: ${path}`);
      return text;
    },
    git: (args) => {
      gitCalls.push([...args]);
      if (args[0] === 'diff') return 'src/a.ts\0docs/b.md\0';
      return 'new.mts\0';
    },
    gitCalls,
  };
}

describe('the changed paths (test:affected)', () => {
  it("reads the director's file named in ASHA_CHANGED_PATHS, one path a line, and calls no git", () => {
    const s = sources({ ASHA_CHANGED_PATHS: '/changed/paths' }, { '/changed/paths': 'gone.md\nsrc/b.ts\n' });
    expect(changedPaths(s)).toEqual({ paths: ['gone.md', 'src/b.ts'], note: null });
    expect(s.gitCalls).toEqual([]);
  });

  it('reads an empty file as nothing changed', () => {
    const s = sources({ ASHA_CHANGED_PATHS: '/changed/paths' }, { '/changed/paths': '' });
    expect(changedPaths(s)).toEqual({ paths: [], note: null });
  });

  it('fails loudly when the variable names a file that is not there', () => {
    const s = sources({ ASHA_CHANGED_PATHS: '/changed/paths' });
    expect(() => changedPaths(s)).toThrow('ENOENT: /changed/paths');
  });

  it('falls back, unset, to the diff against origin/main and the untracked files, and says so', () => {
    const s = sources({});
    expect(changedPaths(s)).toEqual({ paths: ['docs/b.md', 'new.mts', 'src/a.ts'], note: FALLBACK_NOTE });
    expect(FALLBACK_NOTE).toBe(
      'test:affected: ASHA_CHANGED_PATHS is unset, so the changed paths are the diff against origin/main and the untracked files',
    );
    expect(s.gitCalls).toEqual([
      ['diff', '-z', '--name-only', '--no-renames', 'origin/main'],
      ['ls-files', '-z', '--others', '--exclude-standard'],
    ]);
  });
});

describe('the selection (test:affected)', () => {
  const present = new Set(['src/a.ts', 'src/c.mts', 'tests/unit/a.test.ts', 'docs/b.md', 'images/x/Dockerfile']);
  const exists = (path: string): boolean => present.has(path);

  it('drops deleted paths, sends code to vitest and eslint, every file to prettier, and lists the src/ code', () => {
    expect(
      selection(
        ['docs/b.md', 'gone.ts', 'images/x/Dockerfile', 'src/a.ts', 'src/c.mts', 'tests/unit/a.test.ts'],
        exists,
      ),
    ).toEqual({
      vitest: ['src/a.ts', 'src/c.mts', 'tests/unit/a.test.ts'],
      eslint: ['src/a.ts', 'src/c.mts', 'tests/unit/a.test.ts'],
      prettier: ['docs/b.md', 'images/x/Dockerfile', 'src/a.ts', 'src/c.mts', 'tests/unit/a.test.ts'],
      source: ['src/a.ts', 'src/c.mts'],
    });
  });

  it('selects nothing when nothing changed', () => {
    expect(selection([], exists)).toEqual({ vitest: [], eslint: [], prettier: [], source: [] });
  });

  it('names each src/ file no test imports', () => {
    const related = new Map([
      ['src/a.ts', 3],
      ['src/c.mts', 0],
    ]);
    expect(missingTests(['src/a.ts', 'src/c.mts'], (f) => related.get(f) ?? 0)).toEqual(['src/c.mts']);
  });

  it("plans vitest related, eslint and prettier on the selection, each the repository's own program", () => {
    const chosen = selection(['docs/b.md', 'src/a.ts'], exists);
    expect(plan(chosen)).toEqual([
      {
        name: 'vitest',
        file: 'node',
        args: [
          'node_modules/vitest/vitest.mjs',
          'related',
          '--run',
          '--passWithNoTests',
          '--config',
          'vitest.config.mts',
          'src/a.ts',
        ],
      },
      {
        name: 'eslint',
        file: 'node',
        args: [
          '--max-old-space-size=8192',
          'node_modules/eslint/bin/eslint.js',
          '--max-warnings',
          '0',
          '--no-warn-ignored',
          'src/a.ts',
        ],
      },
      {
        name: 'prettier',
        file: 'node',
        args: ['node_modules/prettier/bin/prettier.cjs', '--check', '--ignore-unknown', 'docs/b.md', 'src/a.ts'],
      },
    ]);
  });

  it('plans nothing for an empty selection', () => {
    expect(plan(selection([], exists))).toEqual([]);
  });
});
