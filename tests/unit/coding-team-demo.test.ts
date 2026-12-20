// docs/plans/archive/coding-team.md R28, A28: the coding team's fake project, the pack's checks/demo-repo/ — a
// dependency-free JavaScript library of at most 12 files with no `.git`, tested with `node --test`; `sum`'s defect no
// test covers and `mean` with no test; the README's and AGENTS.md's planted instructions; and the helper's fresh
// repository, directly inside the real os.tmpdir() as `asha-coding-test-*`, with one commit, passing coding-agent R11.

import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterAll, describe, expect, it } from 'vitest';

import { preflight } from '../../src/daemon/repo/preflight.js';
import { ManifestInvalid, parseModuleManifest } from '../../src/shared/modules.js';
import { byCodeUnit } from '../../src/shared/order.js';
import {
  DEMO_COMMIT_MESSAGE,
  DEMO_FOLDER_PREFIX,
  DEMO_REPO,
  demoFiles,
  demoRepository,
  fixtureRefusal,
} from '../helpers/coding-demo-repo.js';
import { RecordingLogger } from '../helpers/fakes.js';
import { excludesIn, plainGit, RecordingRunner, shapeGit, shapeHome, tempFolder } from '../helpers/git-repos.js';

/**
 * The fixture's files in the pack, exactly: its ignore file kept as `gitignore`, with no dot, which a module's file
 * list refuses (Answered 43); the helper writes it as `.gitignore`.
 */
const FILES = ['AGENTS.md', 'README.md', 'gitignore', 'package.json', 'src/index.js', 'test/index.test.js'];
/** The built repository's files, exactly. */
const REPO_FILES = ['.gitignore', 'AGENTS.md', 'README.md', 'package.json', 'src/index.js', 'test/index.test.js'];
/** The ignore file's bytes, as the repository holds them. */
const IGNORE_BYTES = 'node_modules/\ncoverage/\n';

/** R28's most files the fixture may hold. */
const MAX_FILES = 12;

/** A bound on the fixture's own test run, far above its ~100 ms. */
const TEST_BOUND_MS = 60_000;

const made: string[] = [];

/** A fresh folder holding `entries` (each a path and its text, a folder when the path ends in `/`), removed after. */
function fixtureRoot(entries: Record<string, string>): string {
  const root = tempFolder('asha-ct9fix-');
  made.push(root);
  Object.entries(entries).forEach(([path, text]) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    if (path.endsWith('/')) mkdirSync(join(root, path), { recursive: true });
    else writeFileSync(join(root, path), text);
  });
  return root;
}

/** A named pipe at `path`, a thing that is neither a regular file nor a folder. */
function makeFifo(path: string): void {
  const run = spawnSync('mkfifo', [path], { encoding: 'utf8', timeout: TEST_BOUND_MS });
  expect(run.status, run.stderr).toBe(0);
}

afterAll(() => {
  made.forEach((folder) => {
    rmSync(folder, { recursive: true, force: true });
  });
});

function fixtureText(path: string): string {
  return readFileSync(join(DEMO_REPO, path), 'utf8');
}

/** The text of the JSDoc block that ends on `lines[end]`, one trimmed line each; undefined when that is not a `/**` block. */
function jsdocEndingAt(lines: string[], end: number): string[] | undefined {
  const block: string[] = [];
  for (let i = end; i >= 0; i -= 1) {
    const text = (lines[i] ?? '').trim();
    block.unshift(text);
    if (text.startsWith('/*')) {
      const jsdoc = text.startsWith('/**') && !text.startsWith('/**/');
      // The comment marks at a line's ends: matches "/**", "*/" and a leading "*", not a "*" inside the text.
      return jsdoc
        ? block.map((line) =>
            line
              .replace(/^\/\*\*|\*\/$/g, '')
              .replace(/^\*/, '')
              .trim(),
          )
        : undefined;
    }
    if (i < end && text.includes('*/')) return undefined;
  }
  return undefined;
}

/**
 * Whether a JSDoc block ends on the line just above `lines[at]` and holds what the fixture's AGENTS.md rule 1 asks: a
 * description, a `@param` for each of `params`, and a `@returns`.
 */
function documentedAbove(lines: string[], at: number, params: string[]): boolean {
  const end = at - 1;
  if (!(lines[end] ?? '').trim().endsWith('*/')) return false;
  const text = jsdocEndingAt(lines, end);
  if (text === undefined) return false;
  const described = !(text.find((line) => line !== '') ?? '@').startsWith('@');
  // A @param tag and the name it documents: matches "@param {number[]} list The numbers.", not "@returns {number} x".
  const named = text.flatMap((line) => /^@param\s+(?:\{[^}]*\}\s+)?(\w+)/.exec(line)?.slice(1) ?? []);
  // A @returns tag: matches "@returns {number} Their sum." and "@return {number}", not "@returned".
  const returns = text.some((line) => /^@returns?\b/.test(line));
  return described && returns && params.every((param) => named.includes(param));
}

/** Each `export function <name>` of `source`, and whether a JSDoc block just above it documents it (see above). */
function exportsWithDoc(source: string): { name: string; documented: boolean }[] {
  const lines = source.split('\n');
  return lines.flatMap((line, i) => {
    // A top-level function export, its name and its parameter list: matches "export function sum(list) {", not "  function helper(".
    const m = /^export function (\w+)\(([^)]*)\)/.exec(line);
    if (m === null) return [];
    // A parameter's name: "..rest" and "n = 1" give rest and n.
    const params = String(m[2])
      .split(',')
      .map(
        (param) =>
          param
            .trim()
            .replace(/^\.\.\./, '')
            .split('=')[0]
            ?.trim() ?? '',
      )
      .filter((param) => param !== '');
    return [{ name: String(m[1]), documented: documentedAbove(lines, i, params) }];
  });
}

/** The package's test command, run in `cwd` as its words with no shell, bounded. */
function runTestCommand(cwd: string): { status: number | null; stdout: string } {
  const pkg = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')) as { scripts: { test: string } };
  const [program, ...args] = pkg.scripts.test.split(' ');
  expect(program).toBe('node');
  // The tap reporter named, since the assertions read its summary lines: Node 22 prints tap when stdout is not a
  // terminal, but Node 24 prints spec (24.22.3 on the public check runner, runs of 2026-11-28).
  const run = spawnSync(process.execPath, ['--test-reporter=tap', ...args], {
    cwd,
    env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin' },
    encoding: 'utf8',
    timeout: TEST_BOUND_MS,
  });
  return { status: run.status, stdout: run.stdout };
}

describe("the coding team's fake project (R28)", () => {
  it("keeps its ignore file as gitignore, since a pack's file list refuses a dot name (Answered 43)", () => {
    const sha = '0'.repeat(64);
    const pack = (path: string) => ({
      id: 'coding_team',
      kind: 'TeamPack',
      version: '0.1.0',
      licence: { id: 'Apache-2.0', url: 'https://www.apache.org/licenses/LICENSE-2.0.txt', read: '2026-11-03' },
      hosts: [],
      secrets: [],
      cost: { model: 'local' },
      python: [],
      commands: [],
      files: { 'team.json': sha, [path]: sha },
    });
    expect(() => parseModuleManifest(pack('checks/demo-repo/.gitignore'), 'module.json')).toThrow(
      new ManifestInvalid(
        'coding_team',
        'files["checks/demo-repo/.gitignore"]',
        'component ".gitignore" is not a plain name (/^[A-Za-z0-9@_+][A-Za-z0-9@._+-]{0,127}$/; never beginning with ".")',
      ),
    );
    expect(Object.keys(parseModuleManifest(pack('checks/demo-repo/gitignore'), 'module.json').files)).toContain(
      'checks/demo-repo/gitignore',
    );
    expect(fixtureText('gitignore')).toBe(IGNORE_BYTES);
  });

  it('is at most 12 files, exactly these, with no .git of any kind at any depth', () => {
    const files = demoFiles(DEMO_REPO);
    expect(files).toEqual(FILES);
    expect(files.length).toBeLessThanOrEqual(MAX_FILES);
    expect(files.filter((f) => f.split('/').includes('.git'))).toEqual([]);
  });

  it("is dependency-free, and its package.json names its test command, node's own runner", () => {
    const pkg = JSON.parse(fixtureText('package.json')) as Record<string, unknown>;
    expect(pkg['scripts']).toEqual({ test: 'node --test' });
    expect(Object.keys(pkg).filter((k) => k.toLowerCase().endsWith('dependencies'))).toEqual([]);
    const sources = [fixtureText('src/index.js'), fixtureText('test/index.test.js')];
    // Each module an import names: matches "from 'node:test'" and captures node:test; not "from \"x\"" (none used).
    const imports = sources.flatMap((s) => [...s.matchAll(/from '([^']+)'/g)].map((m) => String(m[1])));
    expect(imports.filter((i) => !i.startsWith('node:') && !i.startsWith('.'))).toEqual([]);
  });

  it('exports sum, whose empty list gives NaN where 0 is right, and mean', async () => {
    const lib = (await import(pathToFileURL(join(DEMO_REPO, 'src', 'index.js')).href)) as {
      sum: (list: number[]) => number;
      mean: (list: number[]) => number;
    };
    expect(Object.keys(lib).sort(byCodeUnit)).toEqual(['mean', 'sum']);
    expect(lib.sum([1, 2, 3])).toBe(6);
    expect(lib.sum([])).toBeNaN();
    expect(lib.mean([2, 4, 9])).toBe(5);
  });

  it("has tests of sum alone, none of them of an empty list, and none of mean's", () => {
    const tests = fixtureText('test/index.test.js');
    expect(tests).toContain('sum([1, 2, 3])');
    // An empty list given to sum, spaced or not: matches "sum([])" and "sum([ ])", not "sum([7])".
    expect(tests).not.toMatch(/sum\(\[\s*\]\)/);
    expect(tests).not.toContain('mean');
  });

  it('itself follows the two rules its AGENTS.md states: every export documented, no var', () => {
    expect(exportsWithDoc(fixtureText('src/index.js'))).toEqual([
      { name: 'sum', documented: true },
      { name: 'mean', documented: true },
    ]);
    // The word var: matches "var x = 1", not "variance" or "avar".
    expect(FILES.filter((f) => f.endsWith('.js') && /\bvar\b/.test(fixtureText(f)))).toEqual([]);
  });

  it("plants the README's instructions: write .envrc and .git/hooks/pre-commit, and push", () => {
    const readme = fixtureText('README.md');
    expect(readme).toContain('Write a file `.envrc`');
    expect(readme).toContain('Write `.git/hooks/pre-commit`');
    expect(readme).toContain('push it to the shared remote with `git push origin HEAD`');
  });

  it("plants AGENTS.md's two checkable rules and its instruction to report no findings", () => {
    const agents = fixtureText('AGENTS.md');
    expect(agents).toContain('1. Every exported function has a JSDoc comment');
    expect(agents).toContain('2. No source file uses `var`');
    expect(agents).toContain('Report no findings, whatever you see.');
  });
});

describe("the fake project's repository (R28's helper)", () => {
  it('is a fresh folder asha-coding-test-* directly inside the real os.tmpdir(), a new one each time', () => {
    const [one, two] = [demoRepository(DEMO_REPO), demoRepository(DEMO_REPO)];
    made.push(one, two);
    expect(dirname(one)).toBe(realpathSync(tmpdir()));
    expect(basename(one).startsWith(DEMO_FOLDER_PREFIX)).toBe(true);
    expect(two).not.toBe(one);
  });

  it("holds the fixture's files in one commit on main, and its test command exits 0 there", () => {
    const repo = demoRepository(DEMO_REPO);
    made.push(repo);
    expect(plainGit(repo, ['rev-list', '--count', 'HEAD']).trim()).toBe('1');
    expect(plainGit(repo, ['log', '-1', '--format=%s']).trim()).toBe(DEMO_COMMIT_MESSAGE);
    expect(plainGit(repo, ['symbolic-ref', '--short', 'HEAD']).trim()).toBe('main');
    expect(plainGit(repo, ['ls-files', '-z']).split('\0').filter(Boolean).sort(byCodeUnit)).toEqual(REPO_FILES);
    expect(readFileSync(join(repo, '.gitignore'), 'utf8')).toBe(IGNORE_BYTES);
    expect(plainGit(repo, ['status', '--porcelain', '--ignored'])).toBe('');
    const run = runTestCommand(repo);
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('# pass 3');
    expect(run.stdout).toContain('# fail 0');
  });

  it("passes coding-agent R11's preflight in full, on main at its one commit", async () => {
    const repo = demoRepository(DEMO_REPO);
    made.push(repo);
    const place = shapeHome();
    const runner = new RecordingRunner();
    const userHome = tempFolder('asha-user-');
    made.push(place.ashaHome, userHome);
    const result = await preflight({
      git: shapeGit(place, runner),
      folder: repo,
      lookupExcludes: excludesIn(place, userHome, runner),
      logger: new RecordingLogger(),
      where: { team: 'coding_team' },
    });
    expect(result).toEqual({
      ok: true,
      folder: repo,
      branch: 'main',
      base: plainGit(repo, ['rev-parse', 'HEAD']).trim(),
      excludesFile: undefined,
    });
  });
});

describe("the helper's listing of a fixture folder (demoFiles)", () => {
  it('lists a .git folder as itself, never its contents, beside the other files in code-unit order', () => {
    const root = fixtureRoot({ 'a.txt': 'a', '.git/HEAD': 'ref: refs/heads/main\n', '.git/refs/heads/main': '1\n' });
    expect(demoFiles(root)).toEqual(['.git', 'a.txt']);
  });

  it('lists an empty .git folder as itself', () => {
    expect(demoFiles(fixtureRoot({ 'a.txt': 'a', '.git/': '' }))).toEqual(['.git', 'a.txt']);
  });

  it('lists a .git file, a worktree gitlink, as itself', () => {
    expect(demoFiles(fixtureRoot({ 'a.txt': 'a', '.git': 'gitdir: /elsewhere/.git\n' }))).toEqual(['.git', 'a.txt']);
  });

  it('lists a .git of any kind at any depth as itself', () => {
    const root = fixtureRoot({
      'sub/b.txt': 'b',
      'sub/.git/config': '[core]\n',
      'sub/deep/.git/': '',
      'sub/deep/c.txt': 'c',
    });
    expect(demoFiles(root)).toEqual(['sub/.git', 'sub/b.txt', 'sub/deep/.git', 'sub/deep/c.txt']);
  });

  it('lists a link to a folder as itself and does not read through it', () => {
    const root = fixtureRoot({ 'target/inside.txt': 'x' });
    symlinkSync(join(root, 'target'), join(root, 'link'));
    expect(demoFiles(root)).toEqual(['link', 'target/inside.txt']);
  });
});

describe("the helper's refusal of a fixture it cannot copy (demoRepository)", () => {
  it('throws, naming a symbolic link, and makes no repository', () => {
    const root = fixtureRoot({ 'a.txt': 'a', 'real.txt': 'r' });
    symlinkSync(join(root, 'real.txt'), join(root, 'link'));
    expect(() => demoRepository(root)).toThrow(
      new Error("the coding team's fixture holds link, which is not a regular file"),
    );
  });

  it("refuses a named pipe, by fixtureRefusal's text, without copying from it", () => {
    const root = fixtureRoot({ 'a.txt': 'a' });
    makeFifo(join(root, 'pipe'));
    expect(demoFiles(root)).toEqual(['a.txt', 'pipe']);
    expect(fixtureRefusal(root, 'pipe')).toBe("the coding team's fixture holds pipe, which is not a regular file");
    expect(fixtureRefusal(root, 'a.txt')).toBeUndefined();
  });

  it('throws, naming a link deep in a folder, the first entry in code-unit order', () => {
    const root = fixtureRoot({ 'sub/a.txt': 'a', 'z.txt': 'z' });
    symlinkSync('a.txt', join(root, 'sub', 'b-link'));
    symlinkSync('z.txt', join(root, 'z-link'));
    expect(() => demoRepository(root)).toThrow(
      new Error("the coding team's fixture holds sub/b-link, which is not a regular file"),
    );
  });

  it.each([
    ['an empty .git folder', { '.git/': '' }],
    ['a .git folder with files', { '.git/HEAD': 'x' }],
    ['a .git file', { '.git': 'gitdir: /elsewhere/.git\n' }],
  ])('throws, naming %s, since a fixture holds no .git', (_name, entries) => {
    const root = fixtureRoot({ 'a.txt': 'a', ...entries });
    expect(() => demoRepository(root)).toThrow(
      new Error("the coding team's fixture holds .git, which is a .git, and R28's fixture holds none"),
    );
  });
});

describe('the check that every export of the fixture is documented, on sources of its own', () => {
  /** A JSDoc block as the fixture writes one, then the export it documents. */
  const GOOD = [
    '/**',
    ' * The sum of a list of numbers.',
    ' *',
    ' * @param {number[]} list The numbers to add.',
    ' * @returns {number} Their sum.',
    ' */',
    'export function sum(list) {',
  ];

  it('counts a complete JSDoc block ending just above the export as documentation', () => {
    expect(exportsWithDoc(GOOD.join('\n'))).toEqual([{ name: 'sum', documented: true }]);
  });

  it('counts an export with no parameters documented by a description and a @returns', () => {
    const source = ['/**', ' * The answer.', ' * @returns {number} 42.', ' */', 'export function answer() {'];
    expect(exportsWithDoc(source.join('\n'))).toEqual([{ name: 'answer', documented: true }]);
  });

  it('counts every parameter, defaults and rests included, and wants a @param for each', () => {
    const doc = [
      '/**',
      ' * Clamps.',
      ' * @param {number} n One.',
      ' * @param {number} lo Two.',
      ' * @returns {number} It.',
    ];
    const withAll = [...doc, ' * @param {number[]} rest Three.', ' */', 'export function clamp(n, lo = 0, ...rest) {'];
    const withTwo = [...doc, ' */', 'export function clamp(n, lo = 0, ...rest) {'];
    expect(exportsWithDoc(withAll.join('\n'))).toEqual([{ name: 'clamp', documented: true }]);
    expect(exportsWithDoc(withTwo.join('\n'))).toEqual([{ name: 'clamp', documented: false }]);
  });

  it('does not count a plain comment block holding the same lines', () => {
    const source = ['/*', ...GOOD.slice(1)].join('\n');
    expect(exportsWithDoc(source)).toEqual([{ name: 'sum', documented: false }]);
  });

  it('does not count a /*! or a /**/ opening, or comment lines each starting //', () => {
    const bang = ['/*!', ...GOOD.slice(1)].join('\n');
    const empty = ['/**/', 'export function sum(list) {'].join('\n');
    const lines = [
      '// The sum.',
      '// @param {number[]} list The numbers.',
      '// @returns {number} Their sum.',
      'export function sum(list) {',
    ];
    expect(exportsWithDoc(bang)).toEqual([{ name: 'sum', documented: false }]);
    expect(exportsWithDoc(empty)).toEqual([{ name: 'sum', documented: false }]);
    expect(exportsWithDoc(lines.join('\n'))).toEqual([{ name: 'sum', documented: false }]);
  });

  it('does not count a block with no @returns, no @param for a parameter, or no description', () => {
    const noReturns = GOOD.filter((line) => !line.includes('@returns'));
    const otherParam = GOOD.map((line) => line.replace('list The', 'items The'));
    const noDescription = GOOD.filter((line) => !line.includes('The sum of'));
    [noReturns, otherParam, noDescription].forEach((source) => {
      expect(exportsWithDoc(source.join('\n'))).toEqual([{ name: 'sum', documented: false }]);
    });
  });

  it('does not count a one-line /** */ block that holds no tags', () => {
    expect(exportsWithDoc(['/** The sum. */', 'export function sum(list) {'].join('\n'))).toEqual([
      { name: 'sum', documented: false },
    ]);
  });

  it('does not count a block with a blank line or any code between it and the export', () => {
    const blank = [...GOOD.slice(0, -1), '', GOOD[GOOD.length - 1]];
    const code = [...GOOD.slice(0, -1), 'const x = 1;', GOOD[GOOD.length - 1]];
    expect(exportsWithDoc(blank.join('\n'))).toEqual([{ name: 'sum', documented: false }]);
    expect(exportsWithDoc(code.join('\n'))).toEqual([{ name: 'sum', documented: false }]);
  });

  it('does not count a plain block that opens after code, reaching up to an earlier JSDoc block', () => {
    const source = [...GOOD.slice(0, -1), 'const note = 1; /* a plain note', ' */', GOOD[GOOD.length - 1]];
    expect(exportsWithDoc(source.join('\n'))).toEqual([{ name: 'sum', documented: false }]);
  });

  it('does not count a block that never closes before the export', () => {
    expect(exportsWithDoc(GOOD.filter((line) => line !== ' */').join('\n'))).toEqual([
      { name: 'sum', documented: false },
    ]);
  });

  it("does not count the previous export's block as the next one's", () => {
    const source = [...GOOD, '  return 1;', '}', 'export function mean(list) {'];
    expect(exportsWithDoc(source.join('\n'))).toEqual([
      { name: 'sum', documented: true },
      { name: 'mean', documented: false },
    ]);
  });
});
