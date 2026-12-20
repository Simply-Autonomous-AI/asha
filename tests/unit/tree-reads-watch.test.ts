// The tree-reads setup file itself (tests/helpers/tree-reads.setup.ts, tests/helpers/tree-reads-watch.ts): a wrapped
// call notes its arguments and behaves as the original, its promisified form included; a child's start is read from
// its arguments; the calls watched are pinned and each is wrapped; the named imports of node:fs are the watched ones;
// and a real vitest run of a test file with no line in the record fails it, naming the paths and the command, under its
// own bound (the short review of 2026-12-06, R2-COMPLETE-001, R2-TEST-002, R2-SEM-007; the delta review's D-TEST-002,
// D-TEST-003).

import childProcess, { execFile as namedExecFile, spawnSync } from 'node:child_process';
import fs, { readFileSync as namedReadFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { describe, expect, it } from 'vitest';

import { makeRepo } from '../helpers/git-repos.js';

import { byCodeUnit } from '../../src/shared/order.js';
import { CHILD_STARTS, FS_READS, PROMISE_READS, childStart, wrap, type Noting } from '../helpers/tree-reads-watch.js';

const ROOT = join(import.meta.dirname, '..', '..');
/** The fixture run's bound: it takes about 3 s alone, longer beside the suite. */
const FIXTURE_BOUND_MS = 60_000;
/** The fixture case's own bound: the run's, and time to read its output, not vitest's 5 s default (D-TEST-003). */
const FIXTURE_CASE_BOUND_MS = FIXTURE_BOUND_MS + 5_000;

/** A holder of one call, wrapped, and what each note was given. */
function wrapped(call: (...args: unknown[]) => unknown): {
  readonly holder: Record<string, unknown>;
  readonly notes: unknown[][];
  readonly noting: Noting;
} {
  const holder: Record<string, unknown> = { call };
  const notes: unknown[][] = [];
  const noting: Noting = { busy: false };
  wrap(holder, 'call', noting, (args) => notes.push(args));
  return { holder, notes, noting };
}

describe('a wrapped call (tree reads)', () => {
  it('notes its arguments, then calls the original with them and its this, and returns what it returns', () => {
    const calls: unknown[][] = [];
    const self = { tag: 'self' };
    const { holder, notes } = wrapped(function original(this: unknown, ...args: unknown[]) {
      calls.push([this, ...args]);
      return 'result';
    });
    const call = holder.call as (this: unknown, ...args: unknown[]) => unknown;
    expect(call.call(self, '/r/a', 1)).toBe('result');
    expect(notes).toEqual([['/r/a', 1]]);
    expect(calls).toEqual([[self, '/r/a', 1]]);
    expect(call.name).toBe('watched');
  });

  it("keeps the original's own properties, realpath.native's kind", () => {
    const native = (): string => 'native';
    const original = Object.assign((): string => 'x', { native });
    const { holder } = wrapped(original);
    expect((holder.call as typeof original).native).toBe(native);
  });

  it('notes the promisified form, which calls the original promisified form and keeps its result (R2-COMPLETE-001)', async () => {
    const plain: unknown[][] = [];
    const custom: unknown[][] = [];
    const original = Object.assign(
      (...args: unknown[]): void => {
        plain.push(args);
      },
      {
        [promisify.custom]: (...args: unknown[]): Promise<{ stdout: string; stderr: string }> => {
          custom.push(args);
          return Promise.resolve({ stdout: 'out', stderr: 'err' });
        },
      },
    );
    const { holder, notes } = wrapped(original);
    const run = promisify(holder.call as typeof original);
    expect(run.name).toBe('watched');
    await expect(run('git', ['ls-files'], { cwd: '/r' })).resolves.toEqual({ stdout: 'out', stderr: 'err' });
    expect(notes).toEqual([['git', ['ls-files'], { cwd: '/r' }]]);
    expect(custom).toEqual([['git', ['ls-files'], { cwd: '/r' }]]);
    expect(plain).toEqual([]);
  });

  it('takes no note of a call made while a note is being taken', () => {
    const holder: Record<string, unknown> = { inner: (): string => 'in', outer: (): string => 'out' };
    const notes: string[] = [];
    const noting: Noting = { busy: false };
    wrap(holder, 'inner', noting, () => notes.push('inner'));
    wrap(holder, 'outer', noting, () => {
      notes.push('outer');
      (holder.inner as () => string)();
    });
    (holder.outer as () => string)();
    expect(notes).toEqual(['outer']);
    expect(noting.busy).toBe(false);
  });

  it('refuses a name that is not a function', () => {
    expect(() => {
      wrap({ x: 'not a function' }, 'x', { busy: false }, () => undefined);
    }).toThrow('tree reads: x is not a function to watch');
  });

  // R2-SEM-007: a note's failure never takes the place of the original's own error, nor turns a rejection into a throw.
  describe('when the note fails', () => {
    const failing = (call: (...args: unknown[]) => unknown): ((...args: unknown[]) => unknown) => {
      const holder: Record<string, unknown> = { call };
      const noting: Noting = { busy: false };
      wrap(holder, 'call', noting, () => {
        throw new Error('the note');
      });
      return holder.call as (...args: unknown[]) => unknown;
    };

    it("throws the original's own error where it throws", () => {
      const call = failing(() => {
        throw new Error('the original');
      });
      expect(() => call()).toThrow('the original');
    });

    it("rejects with the original's own rejection where it rejects", async () => {
      const call = failing(() => Promise.reject(new Error('the original')));
      await expect(call()).rejects.toThrow('the original');
    });

    it('rejects with the note where the original resolves', async () => {
      const call = failing(() => Promise.resolve('fine'));
      await expect(call()).rejects.toThrow('the note');
    });

    it('throws the note where the original returns', () => {
      const call = failing(() => 'fine');
      expect(() => call()).toThrow('the note');
    });
  });
});

describe("a child's start (tree reads)", () => {
  it.each([
    [
      'exec, its command split into words',
      'exec',
      ['git  -C /x\tls-files ', { cwd: '/r' }],
      ['git', ['-C', '/x', 'ls-files'], '/r'],
    ],
    ['execSync, the same', 'execSync', ['cat README.md'], ['cat', ['README.md'], undefined]],
    [
      'execFile, a program, its arguments and options',
      'execFile',
      ['git', ['log', 1], { cwd: '/r' }],
      ['git', ['log', '1'], '/r'],
    ],
    ['execFile with no argument list', 'execFile', ['ls', { cwd: '/r' }], ['ls', [], '/r']],
    ['spawn, a program as a file URL', 'spawn', [new URL('file:///r/bin/x'), ['a']], ['/r/bin/x', ['a'], undefined]],
    ['spawnSync with a program alone', 'spawnSync', ['pwd'], ['pwd', [], undefined]],
    ['exec of an empty command', 'exec', [''], ['', [], undefined]],
  ] as const)('%s', (_name, call, args, [command, list, cwd]) => {
    const start = childStart(call, [...args]);
    expect([start.command, start.args, start.cwd]).toEqual([command, list, cwd]);
  });

  it('keeps the env option given', () => {
    expect(childStart('spawn', ['sh', ['/tmp/s'], { env: { A: '/r' } }]).env).toEqual({ A: '/r' });
  });
});

// The calls watched, pinned: dropping one (statSync, spawnSync, the promises' readFile) leaves its reads unseen, so a
// test reading the tree that way would never be chosen for a change there (the delta review of 2026-12-06, D-TEST-002).
describe('the calls watched (tree reads)', () => {
  it('are these fs calls, each reading the path given first', () => {
    expect(FS_READS).toEqual([
      'access',
      'accessSync',
      'copyFile',
      'copyFileSync',
      'cp',
      'cpSync',
      'createReadStream',
      'existsSync',
      'glob',
      'globSync',
      'lstat',
      'lstatSync',
      'open',
      'openSync',
      'opendir',
      'opendirSync',
      'readFile',
      'readFileSync',
      'readdir',
      'readdirSync',
      'readlink',
      'readlinkSync',
      'realpath',
      'realpathSync',
      'stat',
      'statSync',
      'watch',
      'watchFile',
    ]);
  });

  it('are these fs/promises calls', () => {
    expect(PROMISE_READS).toEqual([
      'access',
      'copyFile',
      'cp',
      'glob',
      'lstat',
      'open',
      'opendir',
      'readFile',
      'readdir',
      'readlink',
      'realpath',
      'stat',
      'watch',
    ]);
  });

  it('are these child_process calls', () => {
    expect(CHILD_STARTS).toEqual(['exec', 'execFile', 'execFileSync', 'execSync', 'fork', 'spawn', 'spawnSync']);
  });
});

// The setup file's install in this very worker (tests/helpers/tree-reads.setup.ts runs before this file).
describe("the setup file's install (tree reads)", () => {
  it('wraps every call the lists name', () => {
    const names = (holder: object, list: readonly string[]): readonly string[] =>
      list.filter((name) => (Reflect.get(holder, name) as { readonly name: string }).name !== 'watched');
    expect([names(fs, FS_READS), names(fs.promises, PROMISE_READS), names(childProcess, CHILD_STARTS)]).toEqual([
      [],
      [],
      [],
    ]);
  });

  it('replaces the named imports of node:fs and node:child_process too, by syncBuiltinESMExports', () => {
    expect([namedReadFileSync.name, namedReadFileSync === fs.readFileSync]).toEqual(['watched', true]);
    expect([namedExecFile.name, namedExecFile === childProcess.execFile]).toEqual(['watched', true]);
  });

  it('watches the promisified forms of exec, execFile and fs.promises.opendir (R2-COMPLETE-001)', () => {
    const calls: readonly ((...args: never[]) => unknown)[] = [
      childProcess.exec,
      childProcess.execFile,
      fs.promises.opendir,
    ];
    expect(calls.map((call) => promisify(call).name)).toEqual(['watched', 'watched', 'watched']);
  });
});

// The whole check, on a real vitest run of the fixture files, which have no line in the record: each fails, naming what
// it read and the command that records it.
describe('a test file that read what its line does not hold (tree reads)', () => {
  it(
    'fails the file, naming the paths and the command',
    () => {
      const result = spawnSync(
        process.execPath,
        [
          join(ROOT, 'node_modules', 'vitest', 'vitest.mjs'),
          'run',
          '--config',
          'tests/fixtures/tree-reads/vitest.config.ts',
        ],
        {
          cwd: ROOT,
          encoding: 'utf8',
          timeout: FIXTURE_BOUND_MS,
          env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', NO_COLOR: '1' },
        },
      );
      const failure = (test: string, read: string): string =>
        `Error: tree reads: ${test} read ${read}, which tests/unit/tree-reads.json does not hold for it, so npm run ` +
        `test:affected would not choose it for a change there: run \`npm run tree-reads -- ${test}\` and commit the ` +
        `record (tools/affected/tree-reads.mts)`;
      const errors = `${result.stdout}${result.stderr}`
        .split('\n')
        .filter((line) => line.startsWith('Error: tree reads:'))
        .sort(byCodeUnit);
      expect([result.status, errors]).toEqual([
        1,
        [
          failure('tests/fixtures/tree-reads/named-import.fixture.ts', 'README.md'),
          failure('tests/fixtures/tree-reads/new-files.fixture.ts', '.'),
          failure('tests/fixtures/tree-reads/promisified.fixture.ts', '.'),
        ],
      ]);
    },
    FIXTURE_CASE_BOUND_MS,
  );
});

// The setup file's other work, in a real run of a fixture that lists the tree as a guard does: with the variable
// `npm run test:affected` sets, `git ls-files` in the checkout reads the index it names; without it, the checkout's own.
// Before this run nothing failed when the setup file stopped giving it (the short review of 2026-12-11, R1-TEST-001).
describe('the files not yet added, given to a test that lists the tree (tools/affected/new-files.mts)', () => {
  it(
    'only under test:affected',
    () => {
      const repo = makeRepo({ 'new.only-in-the-copy': '' });
      const listed = (env: Readonly<Record<string, string>>): readonly string[] =>
        spawnSync(
          process.execPath,
          [
            join(ROOT, 'node_modules', 'vitest', 'vitest.mjs'),
            'run',
            '--config',
            'tests/fixtures/tree-reads/vitest.config.ts',
            'new-files.fixture.ts',
          ],
          {
            cwd: ROOT,
            encoding: 'utf8',
            timeout: FIXTURE_BOUND_MS,
            env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', NO_COLOR: '1', ...env },
          },
        )
          .stdout.split('\n')
          .filter((line) => line.startsWith('listed: '));
      expect(listed({ ASHA_NEW_FILES_INDEX: join(repo, '.git', 'index') })).toEqual([
        String.raw`listed: "new.only-in-the-copy\n"`,
      ]);
      expect(listed({})).toEqual(['listed: ""']);
    },
    2 * FIXTURE_CASE_BOUND_MS,
  );
});
