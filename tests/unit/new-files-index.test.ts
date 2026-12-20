// What lets a guard see a file nobody has added yet (tools/affected/new-files.mts; tests/helpers/new-files.ts): about
// fifteen unit tests list the tree with `git ls-files`, which names tracked files alone, so `npm run test:affected` ran
// shipped-files over a new test file, passed it, and the commit that added the file left main red (687f33907,
// 2026-12-11). Its guards are given a copy of the index that lists the new files, in a real temporary repository here;
// and only a listing of the checkout, `git ls-files` or `git grep`, reads it, on a fake child_process.

import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

import { afterEach, describe, expect, it } from 'vitest';

import { NEW_FILES_INDEX, indexWithNewFiles } from '../../tools/affected/new-files.mjs';
import { runSteps } from '../../tools/affected/run-steps.mjs';
import { selection } from '../../tools/affected/select.mjs';
import { runGit } from '../helpers/bounded-git.js';
import { BROWSERS, browsersPath, requireBrowser } from '../helpers/browser.js';
import { makeRepo } from '../helpers/git-repos.js';
import { giveNewFiles } from '../helpers/new-files.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('the index with the new files (test:affected)', () => {
  it('lists each new file beside the tracked ones, and leaves the repository’s own index as it was', () => {
    const repo = makeRepo({ 'a.txt': 'one\n' });
    const scratch = mkdtempSync(join(tmpdir(), 'asha-new-files-'));
    dirs.push(scratch);
    writeFileSync(join(repo, 'new "file".ts'), 'x\n');
    writeFileSync(join(repo, 'other.ts'), 'x\n');
    const env = { PATH: process.env['PATH'] };
    const list = (index?: string) =>
      runGit(repo, ['ls-files', '-z'], { env: { ...env, ...(index === undefined ? {} : { GIT_INDEX_FILE: index }) } })
        .split('\0')
        .filter((f) => f !== '');
    const before = readFileSync(join(repo, '.git', 'index'));

    const index = indexWithNewFiles(repo, scratch, ['new "file".ts', 'other.ts'], env);

    expect(index).toBe(join(scratch, 'index'));
    expect(list(index)).toEqual(['a.txt', 'new "file".ts', 'other.ts']);
    expect(list()).toEqual(['a.txt']);
    expect(readFileSync(join(repo, '.git', 'index')).equals(before)).toBe(true);
  });

  it('makes none when nothing is new', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'asha-new-files-'));
    dirs.push(scratch);
    expect(indexWithNewFiles('/no/such/repo', scratch, [], {})).toBeUndefined();
    expect(existsSync(join(scratch, 'index'))).toBe(false);
  });

  // Another agent working in the checkout may remove its file between the listing and the copy.
  it('leaves out a new file that has gone since it was listed', () => {
    const repo = makeRepo({ 'a.txt': 'one\n' });
    const scratch = mkdtempSync(join(tmpdir(), 'asha-new-files-'));
    dirs.push(scratch);
    const env = { PATH: process.env['PATH'] };
    writeFileSync(join(repo, 'here.ts'), 'x\n');
    const index = indexWithNewFiles(repo, scratch, ['gone.ts', 'here.ts'], env);
    expect(runGit(repo, ['ls-files'], { env: { ...env, GIT_INDEX_FILE: index } })).toBe('a.txt\nhere.ts\n');
    expect(indexWithNewFiles(repo, scratch, ['gone.ts'], env)).toBeUndefined();
  });

  it('fails loudly when git does, naming the command', () => {
    const none = mkdtempSync(join(tmpdir(), 'asha-no-repo-'));
    dirs.push(none);
    writeFileSync(join(none, 'x.ts'), '');
    expect(() =>
      indexWithNewFiles(none, none, ['x.ts'], { PATH: process.env['PATH'], GIT_CEILING_DIRECTORIES: tmpdir() }),
    ).toThrow('git rev-parse --git-path index exited 128');
  });
});

describe('the steps run with it (runSteps)', () => {
  const GUARDS = 'vitest:guards';
  const CHOSEN = selection(['new.ts'], () => true, { treeReads: { 'tests/unit/docs.test.ts': ['.'] } });
  /** The steps run over a repository with one tracked and one new file, each step's listing of it as a guard makes it. */
  function steps(added: readonly string[], fails = false) {
    const repo = makeRepo({ 'a.ts': 'one\n' });
    writeFileSync(join(repo, 'new.ts'), 'x\n');
    const env = { PATH: process.env['PATH'] };
    const seen: [string, string | undefined][] = [];
    const indexes: string[] = [];
    const run = () =>
      runSteps({ root: repo, chosen: CHOSEN, changed: { added }, env }, (step, given) => {
        const index = given[NEW_FILES_INDEX];
        if (index !== undefined) indexes.push(index);
        const listed = index === undefined ? {} : { GIT_INDEX_FILE: index };
        seen.push([step.name, runGit(repo, ['ls-files'], { env: { ...env, ...listed } })]);
        if (fails && step.name === GUARDS) throw new Error('the run ended');
        return { status: step.name === 'eslint' ? 1 : 0, signal: null };
      });
    return { run, seen, indexes };
  }

  it('shows the guards alone the new file, returns what failed, and leaves no copy', () => {
    const s = steps(['new.ts']);
    expect(s.run()).toEqual(['eslint (exit 1)']);
    expect(s.seen.find(([name]) => name === GUARDS)).toEqual([GUARDS, 'a.ts\nnew.ts\n']);
    expect(s.seen.filter(([name]) => name !== GUARDS).map(([, listed]) => listed)).toEqual(
      s.seen.slice(1).map(() => 'a.ts\n'),
    );
    expect(s.indexes.map((index) => existsSync(dirname(index)))).toEqual([false]);
  });

  // The stop that depends on no recognising of a browser test (the short review of 2026-12-11, M1): a browser reached some
  // way test-graph.mts does not read finds none installed, by the helper's own check and by Playwright's.
  it('gives every step an empty browsers folder, whatever the environment named, so none can start', () => {
    const repo = makeRepo({ 'a.ts': 'one\n' });
    const folders: string[] = [];
    const held: unknown[] = [];
    const thrown: unknown[] = [];
    const env = { PATH: process.env['PATH'], PLAYWRIGHT_BROWSERS_PATH: '/browsers' };
    runSteps({ root: repo, chosen: CHOSEN, changed: { added: [] }, env }, (_, given) => {
      folders.push(given['PLAYWRIGHT_BROWSERS_PATH'] ?? '');
      held.push(readdirSync(browsersPath(given)));
      for (const name of BROWSERS) {
        try {
          requireBrowser(name, browsersPath(given));
        } catch (error) {
          thrown.push((error as Error).message.includes(browsersPath(given)));
        }
      }
      return { status: 0, signal: null };
    });
    expect(folders.length).toBeGreaterThan(1);
    expect(new Set(folders).size).toBe(1);
    expect(held).toEqual(folders.map(() => []));
    expect(thrown).toEqual(folders.flatMap(() => BROWSERS.map(() => true)));
  });

  it('leaves no copy when a step throws', () => {
    const s = steps(['new.ts'], true);
    expect(s.run).toThrow('the run ended');
    expect(s.indexes.map((index) => existsSync(dirname(index)))).toEqual([false]);
  });

  it('gives none when nothing is new', () => {
    const s = steps([]);
    s.run();
    expect(s.indexes).toEqual([]);
  });
});

describe('who reads it (giveNewFiles)', () => {
  const INDEX = '/scratch/index';
  /** A child_process of one call, wrapped for a checkout at `/repo`, run in `/repo/tests`; the arguments it was given. */
  function child(name: 'execFileSync' | 'execSync' | 'execFile' | 'spawn') {
    const calls: unknown[][] = [];
    const call = (...args: unknown[]): string => {
      calls.push(args);
      return 'out';
    };
    Object.assign(call, { [promisify.custom]: (...args: unknown[]) => Promise.resolve(call(...args)) });
    const holder: Record<string, unknown> = { [name]: call };
    giveNewFiles(holder, name, { root: '/repo', cwd: () => '/repo/tests', env: { A: '1' }, index: INDEX });
    return { calls, run: holder[name] as ((...args: unknown[]) => unknown) & Record<symbol, unknown> };
  }
  const given = { A: '1', GIT_INDEX_FILE: INDEX };
  const done = (): void => undefined;

  it.each<[string, 'execFileSync' | 'execSync' | 'execFile' | 'spawn', unknown[], unknown[]]>([
    ['with no options', 'execFileSync', ['git', ['ls-files']], ['git', ['ls-files'], { env: given }]],
    [
      'with its own cwd and env',
      'execFileSync',
      ['git', ['ls-files', '-z'], { cwd: '/repo', env: { B: '2' } }],
      ['git', ['ls-files', '-z'], { cwd: '/repo', env: { B: '2', GIT_INDEX_FILE: INDEX } }],
    ],
    [
      'through -C and -c',
      'spawn',
      ['/usr/bin/git', ['-C', '/repo', '-c', 'a=b', 'ls-files'], { cwd: '/tmp' }],
      ['/usr/bin/git', ['-C', '/repo', '-c', 'a=b', 'ls-files'], { cwd: '/tmp', env: given }],
    ],
    ['as a shell line', 'execSync', ['git ls-files -z'], ['git ls-files -z', { env: given }]],
    [
      'git grep, which reads the tracked files alone too (secret-scan.test.ts)',
      'spawn',
      ['git', ['grep', '-l', 'x']],
      ['git', ['grep', '-l', 'x'], { env: given }],
    ],
    [
      'with no options said',
      'execFile',
      ['git', ['ls-files'], undefined, done],
      ['git', ['ls-files'], { env: given }, done],
    ],
    ['with a callback', 'execFile', ['git', ['ls-files'], done], ['git', ['ls-files'], { env: given }, done]],
  ])('a listing of the checkout, %s', (_, name, args, expected) => {
    const { calls, run } = child(name);
    expect(run(...args)).toBe('out');
    expect(calls).toEqual([expected]);
  });

  // A test's own repository written through the copy would lose both (54 guards failed when a whole run was given it).
  it.each<[string, unknown[]]>([
    ['git ls-files in another repository', ['git', ['ls-files'], { cwd: '/tmp/repo' }]],
    ['git ls-files in another repository, by -C', ['git', ['-C', '/tmp/repo', 'ls-files']]],
    ['git ls-files of another repository, by --git-dir', ['git', ['--git-dir=/tmp/repo/.git', 'ls-files']]],
    ['git ls-files of another repository, by GIT_DIR', ['git', ['ls-files'], { env: { GIT_DIR: '/tmp/repo/.git' } }]],
    ['git ls-files of another repository, by a second -C', ['git', ['-C', '/repo', '-C', '/tmp/repo', 'ls-files']]],
    ['another git command in the checkout', ['git', ['add', 'ls-files']]],
    ['another program', ['node', ['ls-files']]],
    ['an index of its own', ['git', ['ls-files'], { env: { GIT_INDEX_FILE: '/own' } }]],
  ])('leaves %s as it was', (_, args) => {
    const { calls, run } = child('execFileSync');
    run(...args);
    expect(calls).toEqual([args]);
  });

  it('reaches util.promisify’s own form too', async () => {
    const { calls, run } = child('execFile');
    await (run[promisify.custom] as (...args: unknown[]) => Promise<unknown>)('git', ['ls-files']);
    expect(calls).toEqual([['git', ['ls-files'], { env: given }]]);
  });
});

it('the variable test:affected names it by is its own, never git’s', () => {
  expect(NEW_FILES_INDEX).toBe('ASHA_NEW_FILES_INDEX');
});
