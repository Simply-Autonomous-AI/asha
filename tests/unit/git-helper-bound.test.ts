// The bound on the test helpers' plain git (tests/helpers/bounded-git.ts; PRINCIPLES §9 and §11). On 2026-11-26 a whole
// unit-suite run hung 14 minutes in `git hash-object -w --stdin`, called by git-repos.ts's stageLinks through
// execFileSync with an input pipe and no timeout. Every helper git call now has a 30,000 ms bound and SIGKILL, fails
// naming the command and its folder, reads its input from a file, and runs in an environment of its own.

import type { ExecFileSyncOptions } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { GIT_BOUND_MS, runGit } from '../helpers/bounded-git.js';
import { commitAll, makeRepo, plainGit, stageLinks, stubGitPath, tempFolder } from '../helpers/git-repos.js';
import { git } from '../helpers/release-fixture.js';

interface SyncCall {
  readonly file: string;
  readonly args: readonly string[];
  readonly options: ExecFileSyncOptions;
}

// Every execFileSync is the real one, its call recorded: what a helper passed it is what a test reads.
const seen = vi.hoisted(() => ({ calls: [] as { file: string; args: readonly string[]; options: unknown }[] }));

vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>();
  return {
    ...real,
    execFileSync: (file: string, args: readonly string[], options: ExecFileSyncOptions) => {
      seen.calls.push({ file, args, options });
      return real.execFileSync(file, args, options);
    },
  };
});

/**
 * A child-process call that names git as its program. Accepts `execFileSync('git', [...])` and `spawnSync( "git"`;
 * rejects `execFileSync(process.execPath, [...])` and `plainGit(repo, ['init'])`. Tester: regex101.com, flavor ECMAScript.
 */
const GIT_RUN = /\b(?:execFileSync|execSync|spawnSync|execFile|spawn|exec)\(\s*['"`]git['"`]/;
const HELPERS = join(dirname(fileURLToPath(import.meta.url)), '..', 'helpers');
const SLEEPER = 'exec /bin/sleep 60';
/** The default bound, in milliseconds, as the task and the plan give it. */
const DEFAULT_BOUND_MS = 30_000;
/** A small bound a test sets to see a stalled git killed, and the slack a kill and its return may take past it. */
const SMALL_BOUND_MS = 1_500;
const KILL_SLACK_MS = 8_500;
/** A bound shorter than the small one, for the cases that only need a stall killed. */
const SHORT_BOUND_MS = 500;
/** The git calls the stageLinks, commitAll and release-fixture case makes, in order. */
const CASE_CALLS = [
  ['hash-object', '-w'],
  ['hash-object', '-w'],
  ['update-index', '--add'],
  ['add', '-A'],
  ['commit', '-q'],
  ['rev-parse', 'HEAD'],
  ['-c', 'commit.gpgsign=false'],
];

afterEach(() => {
  seen.calls.length = 0;
});

function recorded(): readonly SyncCall[] {
  return seen.calls.map((c) => ({ file: c.file, args: c.args, options: c.options as ExecFileSyncOptions }));
}

function thrown(run: () => unknown): Error {
  try {
    run();
  } catch (error) {
    if (error instanceof Error) return error;
  }
  throw new Error('the call did not throw');
}

describe("the helpers' plain git is bounded", () => {
  it('the bound is 30,000 ms', () => {
    expect(GIT_BOUND_MS).toBe(DEFAULT_BOUND_MS);
  });

  it('kills a git that sleeps past a small bound, naming the command and its folder', () => {
    const cwd = tempFolder('asha-bound-');
    const started = Date.now();
    const error = thrown(() =>
      plainGit(cwd, ['hash-object', '-w', '--stdin'], 'a link target', {
        boundMs: SMALL_BOUND_MS,
        path: stubGitPath(SLEEPER),
      }),
    );
    const took = Date.now() - started;
    expect(error.message).toBe(
      `git hash-object -w --stdin in ${cwd} ran past its ${String(SMALL_BOUND_MS)} ms bound and was killed`,
    );
    expect(error.cause).toMatchObject({ code: 'ETIMEDOUT', signal: 'SIGKILL' });
    expect(took).toBeGreaterThanOrEqual(SMALL_BOUND_MS - SHORT_BOUND_MS);
    expect(took).toBeLessThan(SMALL_BOUND_MS + KILL_SLACK_MS);
  });

  it('bounds a call with no input the same way', () => {
    const cwd = tempFolder('asha-bound-');
    const error = thrown(() =>
      plainGit(cwd, ['status'], undefined, { boundMs: SHORT_BOUND_MS, path: stubGitPath(SLEEPER) }),
    );
    expect(error.message).toBe(`git status in ${cwd} ran past its ${String(SHORT_BOUND_MS)} ms bound and was killed`);
  });

  it('keeps at most maxBufferBytes of standard output when given it: over it the call throws, at it the whole', () => {
    const cwd = tempFolder('asha-buffer-');
    const env = { PATH: stubGitPath("printf '%0100d' 0") };
    const error = thrown(() => runGit(cwd, ['ls-files'], { env, maxBufferBytes: 99 })) as NodeJS.ErrnoException;
    expect([error.message, error.code]).toEqual(['spawnSync git ENOBUFS', 'ENOBUFS']);
    expect(runGit(cwd, ['ls-files'], { env, maxBufferBytes: 100 })).toBe('0'.repeat(100));
  });

  it('passes every helper git call the 30,000 ms bound and SIGKILL', () => {
    const repo = makeRepo({ 'a.txt': 'one\n' });
    seen.calls.length = 0;
    stageLinks(repo, { link: 'a.txt', other: 'a.txt', third: 'b.txt' });
    commitAll(repo, 'links');
    git(repo, 'rev-parse', 'HEAD');
    const calls = recorded();
    expect(calls.map((c, i) => c.args.slice(0, CASE_CALLS[i]?.length))).toEqual(CASE_CALLS);
    expect(calls.map((c) => c.file)).toEqual(CASE_CALLS.map(() => 'git'));
    expect(calls.map((c) => c.options.timeout)).toEqual(CASE_CALLS.map(() => DEFAULT_BOUND_MS));
    expect(calls.map((c) => c.options.killSignal)).toEqual(CASE_CALLS.map(() => 'SIGKILL'));
  });
});

describe("the helpers' git reads its input from a file and runs in an environment of its own", () => {
  it('gives git a regular file for standard input, holding the input exactly', () => {
    const cwd = tempFolder('asha-stdin-');
    const probe = stubGitPath(`if [ -f /dev/stdin ]; then printf 'file:'; else printf 'other:'; fi; /bin/cat`);
    expect(plainGit(cwd, ['hash-object'], 'a link target\nsecond line', { path: probe })).toBe(
      'file:a link target\nsecond line',
    );
  });

  it('gives a call with no input /dev/null for standard input, never an open pipe', () => {
    const cwd = tempFolder('asha-stdin-');
    const probe = stubGitPath(`if [ -c /dev/stdin ]; then printf 'device'; else printf 'other'; fi`);
    expect(plainGit(cwd, ['status'], undefined, { path: probe })).toBe('device');
  });

  it('removes the input file when the call ends, normally or killed', () => {
    const cwd = makeRepo();
    const mine = tempFolder('asha-tmp-');
    vi.stubEnv('TMPDIR', mine);
    try {
      plainGit(cwd, ['hash-object', '-w', '--stdin'], 'x');
      thrown(() => plainGit(cwd, ['hash-object'], 'x', { boundMs: SHORT_BOUND_MS, path: stubGitPath(SLEEPER) }));
    } finally {
      vi.unstubAllEnvs();
    }
    const inputs = seen.calls.filter((c) => (c.options as ExecFileSyncOptions).stdio?.[0] !== 'ignore');
    expect(inputs).toHaveLength(2);
    expect(readdirSync(mine).filter((name) => name.startsWith('asha-git-input-'))).toEqual([]);
  });

  it('runs plainGit in an environment of its own: no GIT_* of the caller, no global or system config', () => {
    const cwd = tempFolder('asha-env-');
    vi.stubEnv('GIT_DIR', '/nonexistent');
    vi.stubEnv('GIT_EDITOR', 'false');
    try {
      plainGit(cwd, ['init', '-q', '-b', 'main']);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(recorded().at(-1)?.options.env).toEqual({
      PATH: process.env['PATH'],
      HOME: cwd,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'fixture',
      GIT_AUTHOR_EMAIL: 'fixture@asha.invalid',
      GIT_COMMITTER_NAME: 'fixture',
      GIT_COMMITTER_EMAIL: 'fixture@asha.invalid',
    });
  });

  it("runs the release fixture's git in the engine store's environment, whatever the caller exports", () => {
    const repo = makeRepo();
    vi.stubEnv('GIT_DIR', '/nonexistent');
    vi.stubEnv('GIT_EDITOR', 'false');
    try {
      expect(git(repo, 'rev-parse', '--is-inside-work-tree')).toBe('true');
    } finally {
      vi.unstubAllEnvs();
    }
    expect(recorded().at(-1)?.options.env).toEqual({
      PATH: process.env['PATH'],
      HOME: repo,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
    });
  });
});

describe('no helper runs git unbounded', () => {
  it('has git run only by bounded-git.ts: no execFileSync, spawnSync or the like names git in tests/helpers', () => {
    const offenders = readdirSync(HELPERS)
      .filter((name) => name.endsWith('.ts') && name !== 'bounded-git.ts')
      .filter((name) => GIT_RUN.test(readFileSync(join(HELPERS, name), 'utf8')));
    expect(offenders).toEqual([]);
  });
});
