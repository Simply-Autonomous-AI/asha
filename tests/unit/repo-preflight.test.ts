// The preflight (docs/plans/archive/coding-agent.md R11, A11): the host's real git under the full invocation shape, on
// temporary repositories, hostile ones included. Each case is refused naming its own rule, in the order 1, 2, 3, 8, 9,
// 5, 6, 7, 4; no program a repository's settings name runs; every call has exactly the shape's environment and
// overrides.

import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { CommandTimedOut, type StreamOptions } from '../../src/daemon/process/index.js';
import { GIT_BOUND_MS, GitCallRefused, GitTimedOut, lookupExcludesFile } from '../../src/daemon/repo/git.js';
import {
  INERT_KEYS,
  NOT_A_REPOSITORY,
  preflight,
  recheckSettingsAndClean,
  TREE_MAX_ENTRIES,
  type PreflightProps,
  type PreflightResult,
} from '../../src/daemon/repo/preflight.js';
import { RecordingLogger } from '../helpers/fakes.js';
import {
  appendConfig,
  commitAll,
  excludesIn,
  filterRepo,
  gitArguments,
  makeRepo,
  mark,
  plainGit,
  RecordingRunner,
  sentinelFolder,
  sentinels,
  shapeEnv,
  shapeGit,
  shapeHome,
  shapeOverrideArgs,
  statDirty,
  stubGitPath,
  tempFolder,
  writeFiles,
  type ShapeHome,
} from '../helpers/git-repos.js';

/** Real git spawns a dozen processes a case: a bound well past the slowest seen (about 0.4 s), never tight. */
const CASE_MS = 20_000;

interface Run {
  readonly result: PreflightResult;
  readonly runner: RecordingRunner;
  readonly logger: RecordingLogger;
  readonly place: ShapeHome;
}

async function run(
  folder: string,
  options: { readonly path?: string; readonly boundMs?: number; readonly userHome?: string } = {},
): Promise<Run> {
  const place = shapeHome();
  const runner = new RecordingRunner();
  const logger = new RecordingLogger();
  const props: PreflightProps = {
    git: shapeGit(place, runner, options),
    folder,
    lookupExcludes: excludesIn(place, options.userHome ?? tempFolder('asha-user-'), runner),
    logger,
    where: { recipe: 'coding', delivery: 'd-1' },
  };
  const r = { result: await preflight(props), runner, logger, place };
  // A11: every recorded git call of every case has exactly the shape's environment and overrides, and none is a
  // forbidden command, whichever check ends the run.
  expectShape(r, folder, options.path);
  return r;
}

/** The shape calls (the lookup aside) each have exactly the shape's environment, `-C <folder>` and overrides. */
function expectShape(r: Run, folder: string, path?: string): void {
  for (const call of r.runner.calls.filter((c) => !c.args.includes('--global'))) {
    expect(call.command).toBe('/usr/bin/env');
    const env = shapeEnv(r.place, path);
    expect(call.args.slice(0, env.length)).toEqual(env);
    expect(call.args.slice(env.length, env.length + 2)).toEqual(['-C', folder]);
    const overrides = shapeOverrideArgs(r.place);
    expect(call.args.slice(env.length + 2, env.length + 2 + overrides.length)).toEqual(overrides);
    expect(call.args.join(' ')).not.toContain('protocol.file.allow');
    expect(['push', 'pull', 'gc']).not.toContain(gitArguments(call.args)[0]);
  }
}

function refusal(r: Run): { readonly check: string; readonly reason: string } {
  expect(r.result.ok).toBe(false);
  if (r.result.ok) throw new Error('passed');
  return { check: r.result.check, reason: r.result.reason };
}

/** The reads R11 allows before check 8 passes. */
const BEFORE_EIGHT = new Set(['--version', 'rev-parse', 'config', 'ls-files', 'ls-tree', 'check-attr', 'cat-file']);

describe('preflight: check 1, git itself', () => {
  it(
    'refuses when no git is on the path',
    async () => {
      const repo = makeRepo();
      const empty = tempFolder('asha-empty-path-');
      // The detail is env's own words, which differ between macOS's (`env: git: No such file or directory`) and GNU's
      // (`env: 'git': ...`, in quotes of the locale's): what this machine's env says of the same empty PATH.
      const envSays = spawnSync('/usr/bin/env', ['git'], { env: { PATH: empty }, encoding: 'utf8' }).stderr.trim();
      expect(envSays).toMatch(/^env: .*git.*: No such file or directory$/);
      const r = await run(repo, { path: empty });
      expect(refusal(r)).toEqual({ check: '1', reason: 'git is not installed on this machine' });
      expectShape(r, repo, empty);
      expect(r.logger.entries).toEqual([
        {
          level: 'warn',
          event: 'repo.preflight_refused',
          fields: {
            recipe: 'coding',
            delivery: 'd-1',
            check: '1',
            rule: 'git is not installed on this machine',
            detail: envSays,
          },
        },
      ]);
    },
    CASE_MS,
  );

  it(
    'refuses a git older than 2.32 (a stub)',
    async () => {
      const repo = makeRepo();
      const stub = stubGitPath('echo "git version 2.31.8"');
      const r = await run(repo, { path: stub });
      expect(refusal(r)).toEqual({ check: '1', reason: 'git 2.32 or newer is needed' });
      expect(r.runner.calls.map((c) => gitArguments(c.args))).toEqual([['--version']]);
    },
    CASE_MS,
  );

  it(
    'refuses naming the bound when git runs past it (a stub)',
    async () => {
      const repo = makeRepo();
      const stub = stubGitPath('exec /bin/sleep 30');
      const r = await run(repo, { path: stub, boundMs: 300 });
      expect(refusal(r)).toEqual({ check: '1', reason: 'git --version ran past its bound (300 ms)' });
    },
    CASE_MS,
  );
});

describe('preflight: check 2, the folder is the top of a plain work tree', () => {
  it(
    'refuses a plain folder and a subfolder of a repository as a security violation, at error',
    async () => {
      const plain = tempFolder('asha-plain-');
      const repo = makeRepo({ 'sub/a.txt': 'a\n' });
      for (const folder of [plain, join(repo, 'sub')]) {
        const r = await run(folder);
        expect(refusal(r)).toEqual({ check: '2a', reason: NOT_A_REPOSITORY });
        expect(r.logger.entries.map((e) => [e.level, e.event, e.fields['violation']])).toEqual([
          ['error', 'repo.preflight_refused', 'not-a-repository'],
        ]);
        expect(r.logger.entries[0]?.fields['error']).toEqual(new Error(NOT_A_REPOSITORY));
        expectShape(r, folder);
      }
    },
    CASE_MS,
  );

  it(
    'refuses a bare repository, a second worktree, a git directory outside and alternates, each by its own rule',
    async () => {
      const bare = tempFolder('asha-bare-');
      plainGit(bare, ['init', '-q', '--bare']);
      const worktree = makeRepo();
      plainGit(worktree, ['worktree', 'add', '-q', '-b', 'other', join(tempFolder('asha-wt-'), 'wt')]);
      const outside = tempFolder('asha-outside-');
      plainGit(outside, ['init', '-q', '-b', 'main', '--separate-git-dir', join(tempFolder('asha-gitdir-'), 'g')]);
      writeFiles(outside, { 'a.txt': 'a\n' });
      commitAll(outside, 'base');
      const alternates = makeRepo();
      writeFileSync(join(alternates, '.git', 'objects', 'info', 'alternates'), '/elsewhere/objects\n');
      const cases: readonly (readonly [string, string])[] = [
        [bare, 'the repository is bare'],
        [worktree, 'the repository has a second linked worktree (wt)'],
        [outside, 'the repository does not keep its git directory as the real folder .git inside it'],
        [alternates, 'the repository borrows objects from another (objects/info/alternates)'],
      ];
      for (const [folder, reason] of cases) {
        const r = await run(folder);
        expect(refusal(r)).toEqual({ check: '2b', reason });
        expect(r.logger.events('error')).toEqual([]);
        expect(r.logger.events('warn')).toEqual(['repo.preflight_refused']);
        expectShape(r, folder);
      }
    },
    CASE_MS,
  );
});

describe('preflight: check 3, HEAD is a branch with a commit', () => {
  it(
    'refuses a detached HEAD and an unborn branch',
    async () => {
      const detached = makeRepo();
      plainGit(detached, ['checkout', '-q', '--detach']);
      const unborn = tempFolder('asha-unborn-');
      plainGit(unborn, ['init', '-q', '-b', 'main']);
      expect(refusal(await run(detached))).toEqual({ check: '3', reason: 'HEAD is detached, not a branch' });
      expect(refusal(await run(unborn))).toEqual({
        check: '3',
        reason: 'HEAD is a branch with no commit yet (unborn)',
      });
    },
    CASE_MS,
  );
});

describe('preflight: check 8, the repository settings are inert', () => {
  it(
    'refuses each setting that may run a program, before status runs the filter beside it, naming the key',
    async () => {
      const folder = sentinelFolder();
      const keys: readonly (readonly [string, string])[] = [
        ['diff.t.textconv', '[diff "t"]\n\ttextconv = touch ' + folder + '/textconv\n'],
        ['include.path', '[include]\n\tpath = ' + join(folder, 'none.config') + '\n'],
        ['core.sshcommand', '[core]\n\tsshCommand = touch ' + folder + '/ssh\n'],
        ['extensions.worktreeconfig', '[extensions]\n\tworktreeConfig = true\n'],
        ['alias.st', '[alias]\n\tst = status\n'],
      ];
      for (const [key, text] of keys) {
        const repo = makeRepo({ '.gitattributes': '*.txt filter=x\n', 'a.txt': 'one\n' });
        appendConfig(repo, `${text}[filter "x"]\n\tclean = ${mark(folder, 'filter.x.clean')}\n`);
        statDirty(repo, ['a.txt']);
        const r = await run(repo);
        expect(refusal(r)).toEqual({
          check: '8',
          reason: `the repository's setting ${key} may run a program; remove it to give asha this folder`,
        });
        expect(r.runner.calls.every((c) => BEFORE_EIGHT.has(gitArguments(c.args)[0] ?? ''))).toBe(true);
        expectShape(r, repo);
      }
      const filtered = filterRepo(folder);
      const r = await run(filtered);
      expect(refusal(r)).toEqual({
        check: '8',
        reason: "the repository's setting filter.x.clean may run a program; remove it to give asha this folder",
      });
      expect(sentinels(folder)).toEqual([]);
    },
    CASE_MS,
  );

  it(
    'refuses a .git/config.worktree, a repository format 1 and the probes hostile repository, running nothing',
    async () => {
      const folder = sentinelFolder();
      const worktree = makeRepo();
      writeFileSync(join(worktree, '.git', 'config.worktree'), '[core]\n\tfilemode = true\n');
      const format = makeRepo();
      plainGit(format, ['config', 'core.repositoryformatversion', '1']);
      const hostile = (await import('../helpers/git-repos.js')).hostileRepo(folder);
      expect(refusal(await run(worktree))).toEqual({
        check: '8',
        reason: "the repository's setting .git/config.worktree may run a program; remove it to give asha this folder",
      });
      expect(refusal(await run(format))).toEqual({
        check: '8',
        reason:
          "the repository's setting core.repositoryformatversion may run a program; remove it to give asha this folder",
      });
      // The hostile repository's version is 0 here: its first unlisted key is the filter's.
      expect(refusal(await run(hostile))).toEqual({
        check: '8',
        reason: "the repository's setting filter.x.clean may run a program; remove it to give asha this folder",
      });
      expect(sentinels(folder)).toEqual([]);
    },
    CASE_MS,
  );

  it(
    'passes a repository that sets every key the shape overrides to a program, and none of them runs',
    async () => {
      const folder = sentinelFolder();
      const repo = makeRepo({ 'a.txt': 'one\n' });
      const evil = tempFolder('asha-evil-hooks-');
      writeFileSync(join(evil, 'post-checkout'), `#!/bin/sh\ntouch ${folder}/hook\n`, { mode: 0o755 });
      writeFileSync(join(folder, '..', 'fsmonitor.sh'), `#!/bin/sh\ntouch ${folder}/fsmonitor\n`, { mode: 0o755 });
      appendConfig(
        repo,
        [
          '[core]',
          `\thooksPath = ${evil}`,
          `\tfsmonitor = ${join(folder, '..', 'fsmonitor.sh')}`,
          `\tpager = touch ${folder}/pager; cat`,
          '[protocol]\n\tallow = always',
          '[fetch]\n\tfsckObjects = false',
          '[transfer]\n\tfsckObjects = false',
          '[merge]\n\tverifySignatures = true',
          '[commit]\n\tgpgSign = true',
          `[diff]\n\texternal = touch ${folder}/external`,
          '[gc]\n\tauto = 1',
          '[maintenance]\n\tauto = true',
          '',
        ].join('\n'),
      );
      statDirty(repo, ['a.txt']);
      const r = await run(repo);
      expect(r.result.ok).toBe(true);
      expect(sentinels(folder)).toEqual([]);
      expectShape(r, repo);
    },
    CASE_MS,
  );

  it(
    'refuses sparse checkout at check 8, by the keys it writes, before check 4 could see it',
    async () => {
      // A11 lists sparse checkout among check 4's cases, but turning it on writes extensions.worktreeConfig to
      // .git/config and core.sparseCheckout to .git/config.worktree (git 2.50.1), neither on check 8's lists, and check
      // 8 runs first: the plan's order makes a sparse rule of check 4's unreachable.
      const repo = makeRepo({ 'a/x.txt': 'x\n', 'b/y.txt': 'y\n' });
      plainGit(repo, ['sparse-checkout', 'set', '--no-cone', '/a/']);
      expect(refusal(await run(repo))).toEqual({
        check: '8',
        reason:
          "the repository's setting extensions.worktreeconfig may run a program; remove it to give asha this folder",
      });
    },
    CASE_MS,
  );
});

describe("preflight: a repository's own opencode configuration (check 9, withdrawn by the owner, 2026-11-28)", () => {
  it(
    'passes a tree with a root opencode.json and a .opencode/plugin/x.js',
    async () => {
      const r = await run(
        makeRepo({ 'opencode.json': '{"instructions": ["PRINCIPLES.md"]}\n', '.opencode/plugin/x.js': '\n' }),
      );
      expect(r.result.ok).toBe(true);
    },
    CASE_MS,
  );
});

describe('preflight: check 5, nothing in progress', () => {
  it(
    'refuses a merge, a rebase-merge/, a rebase-apply/, a cherry-pick, a revert, a bisect and a sequencer/, each alone',
    async () => {
      const cases: readonly (readonly [string, 'file' | 'folder', string])[] = [
        ['MERGE_HEAD', 'file', 'a merge is in progress (MERGE_HEAD)'],
        ['rebase-merge', 'folder', 'a rebase is in progress (rebase-merge)'],
        ['rebase-apply', 'folder', 'a rebase is in progress (rebase-apply)'],
        ['CHERRY_PICK_HEAD', 'file', 'a cherry-pick is in progress (CHERRY_PICK_HEAD)'],
        ['REVERT_HEAD', 'file', 'a revert is in progress (REVERT_HEAD)'],
        ['BISECT_LOG', 'file', 'a bisect is in progress (BISECT_LOG)'],
        ['sequencer', 'folder', 'a sequence is in progress (sequencer)'],
      ];
      for (const [name, kind, reason] of cases) {
        const repo = makeRepo();
        const head = plainGit(repo, ['rev-parse', 'HEAD']);
        if (kind === 'file') writeFileSync(join(repo, '.git', name), head);
        else mkdirSync(join(repo, '.git', name));
        expect(refusal(await run(repo))).toEqual({ check: '5', reason });
      }
    },
    CASE_MS,
  );
});

describe('preflight: check 6, not shallow, no submodules, no LFS', () => {
  it(
    'refuses a shallow clone, a .gitmodules and a filter=lfs attribute',
    async () => {
      const source = makeRepo({ 'a.txt': 'a\n' });
      writeFiles(source, { 'b.txt': 'b\n' });
      commitAll(source, 'second');
      const shallow = join(tempFolder('asha-shallow-'), 'clone');
      plainGit(source, ['clone', '-q', '--depth', '1', `file://${source}`, shallow]);
      const modules = makeRepo({ '.gitmodules': '[submodule "x"]\n\tpath = x\n\turl = ../x\n' });
      const lfs = makeRepo({ '.gitattributes': '*.bin filter=lfs diff=lfs merge=lfs -text\n', 'a.bin': 'x\n' });
      expect(refusal(await run(shallow))).toEqual({ check: '6', reason: 'the repository is shallow' });
      expect(refusal(await run(modules))).toEqual({ check: '6', reason: "HEAD's tree has a .gitmodules" });
      expect(refusal(await run(lfs))).toEqual({ check: '6', reason: "HEAD's tree has a filter=lfs attribute (a.bin)" });
    },
    CASE_MS,
  );
});

describe('preflight: check 7, at most 100,000 entries', () => {
  /** A repository whose HEAD's tree has makeRepo's README.md and `extra` more entries, not in the work tree. */
  function wideRepo(extra: number): string {
    const repo = makeRepo();
    const blob = plainGit(repo, ['hash-object', '-w', '--stdin'], 'x\n').trim();
    const entries = Array.from({ length: extra }, (_, i) => `100644 ${blob}\tf${String(i)}\n`).join('');
    plainGit(repo, ['update-index', '--index-info'], entries);
    plainGit(repo, ['commit', '-q', '-m', 'many']);
    return repo;
  }

  it(
    'passes a tree of 100,000 entries and refuses one of 100,001',
    async () => {
      expect(TREE_MAX_ENTRIES).toBe(100_000);
      // 100,000 entries: check 7 passes, so the next check, 4, sees the work tree lacks the files.
      expect(refusal(await run(wideRepo(99_999))).check).toBe('4');
      // The work tree lacks the files, which check 4 would see; check 7 runs first.
      expect(refusal(await run(wideRepo(100_000)))).toEqual({
        check: '7',
        reason: "HEAD's tree has more than 100,000 entries (100001)",
      });
    },
    CASE_MS,
  );
});

describe('preflight: check 4, the folder is clean', () => {
  it(
    'refuses a modified, an untracked, a staged file, a skip-worktree and an assume-unchanged entry',
    async () => {
      const modified = makeRepo({ 'a.txt': 'a\n' });
      writeFileSync(join(modified, 'a.txt'), 'changed\n');
      const untracked = makeRepo();
      writeFileSync(join(untracked, 'new.txt'), 'new\n');
      const staged = makeRepo();
      writeFileSync(join(staged, 'new.txt'), 'new\n');
      plainGit(staged, ['add', 'new.txt']);
      const skip = makeRepo({ 'a.txt': 'a\n' });
      plainGit(skip, ['update-index', '--skip-worktree', 'a.txt']);
      const assume = makeRepo({ 'a.txt': 'a\n' });
      plainGit(assume, ['update-index', '--assume-unchanged', 'a.txt']);
      expect(refusal(await run(modified))).toEqual({
        check: '4',
        reason: 'the folder has changed or untracked files: a.txt',
      });
      expect(refusal(await run(untracked))).toEqual({
        check: '4',
        reason: 'the folder has changed or untracked files: new.txt',
      });
      expect(refusal(await run(staged))).toEqual({
        check: '4',
        reason: 'the folder has changed or untracked files: new.txt',
      });
      expect(refusal(await run(skip))).toEqual({ check: '4', reason: 'the folder has a skip-worktree entry (a.txt)' });
      expect(refusal(await run(assume))).toEqual({
        check: '4',
        reason: 'the folder has an assume-unchanged entry (a.txt)',
      });
    },
    CASE_MS,
  );

  it(
    'passes an untracked .DS_Store ignored only by a global ignore file, named or at the default path',
    async () => {
      for (const form of ['named', 'default'] as const) {
        const user = tempFolder('asha-user-');
        if (form === 'named') {
          writeFileSync(join(user, '.gitconfig'), '[core]\n\texcludesFile = ~/.gitignore_global\n');
          writeFileSync(join(user, '.gitignore_global'), '.DS_Store\n');
        } else writeFiles(user, { '.config/git/ignore': '.DS_Store\n' });
        const repo = makeRepo();
        writeFileSync(join(repo, '.DS_Store'), 'x');
        const r = await run(repo, { userHome: user });
        expect(r.result.ok).toBe(true);
        const ignore = form === 'named' ? join(user, '.gitignore_global') : join(user, '.config/git/ignore');
        const withExcludes = r.runner.calls.filter((c) => c.args.includes(`core.excludesFile=${ignore}`));
        expect(withExcludes.map((c) => gitArguments(c.args)[0])).toEqual(['status']);
        expect(r.runner.calls.filter((c) => c.args.join(' ').includes('excludesFile='))).toEqual(withExcludes);
      }
    },
    CASE_MS,
  );
});

describe('preflight: a clean repository passes', () => {
  it(
    'passes with an ignored file and every inert key set, in the order 1, 2, 3, 8, 5, 6, 7, 4',
    async () => {
      const folder = sentinelFolder();
      const repo = makeRepo({ '.gitignore': 'build/\n', '.gitattributes': '*.txt filter=x\n', 'a.txt': 'a\n' });
      writeFiles(repo, { 'build/out.js': 'x\n' });
      const values: Readonly<Record<string, string>> = {
        'core.filemode': 'true',
        'core.logallrefupdates': 'true',
        'core.ignorecase': 'false',
        'core.precomposeunicode': 'true',
        'core.symlinks': 'true',
        'core.autocrlf': 'false',
        'core.eol': 'lf',
        'core.safecrlf': 'false',
        'core.quotepath': 'true',
        'remote.<n>.tagopt': '--no-tags',
        'remote.<n>.prune': 'true',
        'branch.<n>.rebase': 'false',
        'pull.rebase': 'false',
        'pull.ff': 'only',
        'push.default': 'simple',
        'push.autosetupremote': 'true',
        'fetch.prune': 'true',
      };
      for (const key of INERT_KEYS.filter((k) => !['core.repositoryformatversion', 'core.bare'].includes(k)))
        plainGit(repo, ['config', key.replace('<n>', 'n'), values[key] ?? 'x']);
      statDirty(repo, ['a.txt']);
      const r = await run(repo);
      const head = plainGit(repo, ['rev-parse', 'HEAD']).trim();
      expect(r.result).toEqual({ ok: true, folder: repo, branch: 'main', base: head, excludesFile: undefined });
      expect(sentinels(folder)).toEqual([]);
      expectShape(r, repo);
      expect(r.runner.calls.map((c) => gitArguments(c.args))).toEqual([
        ['--version'],
        ['rev-parse', '--is-bare-repository'],
        ['rev-parse', '--show-toplevel'],
        ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'],
        ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'],
        ['rev-parse', '--symbolic-full-name', 'HEAD'],
        ['config', '--file', '.git/config', '--no-includes', '--list', '--null'],
        ['ls-tree', '-r', '-z', '--full-tree', 'HEAD'],
        [
          'rev-parse',
          '--git-path',
          'MERGE_HEAD',
          '--git-path',
          'CHERRY_PICK_HEAD',
          '--git-path',
          'REVERT_HEAD',
          '--git-path',
          'BISECT_LOG',
          '--git-path',
          'rebase-merge',
          '--git-path',
          'rebase-apply',
          '--git-path',
          'sequencer',
        ],
        ['rev-parse', '--is-shallow-repository'],
        ['check-attr', '--cached', '--stdin', '-z', 'filter'],
        ['config', '--global', '--get', '--path', 'core.excludesFile'],
        ['status', '--porcelain=v2', '--untracked-files=all', '-z'],
        ['ls-files', '-v', '-z'],
      ]);
      const lookup = r.runner.calls.find((c) => c.args.includes('--global'));
      expect(lookup?.args.slice(0, 5)).toEqual([
        '-i',
        expect.stringMatching(/^PATH=/),
        expect.stringMatching(/^HOME=/),
        'GIT_CONFIG_NOSYSTEM=1',
        'git',
      ]);
      expect(r.logger.entries).toEqual([]);
    },
    CASE_MS,
  );

  it('refuses to build a forbidden call, and bounds each call at 120,000 ms', () => {
    const git = shapeGit(shapeHome());
    expect(git.boundMs).toBe(GIT_BOUND_MS);
    expect(GIT_BOUND_MS).toBe(120_000);
    for (const args of [['push'], ['pull'], ['gc'], ['config', 'core.bare', 'true'], ['config', '--list']])
      expect(() => git.argv('/r', { args })).toThrow(GitCallRefused);
    expect(() => git.argv('/r', { args: ['status'], fileProtocol: true })).toThrow(GitCallRefused);
    expect(() => git.argv('/r', { args: ['ls-files'], excludesFile: '/x' })).toThrow(GitCallRefused);
    expect(git.argv('/r', { args: ['diff', 'a', 'b'] }).slice(-5)).toEqual([
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      'a',
      'b',
    ]);
  });

  it(
    'refuses a folder that is not there as not a repository',
    async () => {
      const gone = tempFolder('asha-gone-');
      rmSync(gone, { recursive: true });
      expect(refusal(await run(gone))).toEqual({ check: '2a', reason: NOT_A_REPOSITORY });
    },
    CASE_MS,
  );

  it(
    'R24 re-checks 8 then 4: passes a clean repository, refuses a filter added meanwhile running nothing, then dirt',
    async () => {
      const folder = sentinelFolder();
      const place = shapeHome();
      const runner = new RecordingRunner();
      const logger = new RecordingLogger();
      const props = (repo: string): PreflightProps => ({
        git: shapeGit(place, runner),
        folder: repo,
        lookupExcludes: excludesIn(place, tempFolder('asha-user-'), runner),
        logger,
        where: { team: 'coding_team', delivery: 'd-2' },
      });
      expect(await recheckSettingsAndClean(props(makeRepo()))).toEqual({ ok: true });
      expect(await recheckSettingsAndClean(props(filterRepo(folder)))).toEqual({
        ok: false,
        check: '8',
        reason: "the repository's setting filter.x.clean may run a program; remove it to give asha this folder",
        detail: '',
      });
      expect(sentinels(folder)).toEqual([]);
      const dirty = makeRepo();
      writeFileSync(join(dirty, 'new.txt'), 'x');
      expect(await recheckSettingsAndClean(props(dirty))).toEqual({
        ok: false,
        check: '4',
        reason: 'the folder has changed or untracked files: new.txt',
        detail: '',
      });
      expect(logger.entries.map((e) => [e.level, e.event, e.fields['team'], e.fields['check']])).toEqual([
        ['warn', 'repo.preflight_refused', 'coding_team', '8'],
        ['warn', 'repo.preflight_refused', 'coding_team', '4'],
      ]);
    },
    CASE_MS,
  );
});

describe("host git: the output cap and the global ignore file's lookup", () => {
  /** The lookup's props on `runner`, in a fresh empty folder, with no XDG_CONFIG_HOME. */
  const lookupOn = (runner: RecordingRunner): Parameters<typeof lookupExcludesFile>[0] => ({
    runner,
    path: '/usr/bin:/bin',
    home: tempFolder('asha-user-'),
    xdgConfigHome: undefined,
    cwd: tempFolder('asha-lookup-'),
  });

  it('collects up to 64 MiB of output, stops at the byte past it, and throws naming the command', async () => {
    const runner = new RecordingRunner();
    const answers: string[] = [];
    runner.stub = async (_args, options: StreamOptions) => {
      const onStdout = options.onStdout;
      if (onStdout === undefined) throw new Error('no collector');
      answers.push(await onStdout(Buffer.alloc(67_108_864)), await onStdout(Buffer.alloc(1)));
      return { code: 0, stderr: '', stopped: true };
    };
    const git = shapeGit(shapeHome(), runner);
    await expect(git.run('/r', { args: ['rev-list', '--objects', 'HEAD'] })).rejects.toThrow(
      new Error('git rev-list wrote more than 67108864 bytes of output'),
    );
    expect(answers).toEqual(['more', 'stop']);
  });

  it('bounds the lookup at 10,000 ms, a timeout thrown as GitTimedOut naming it', async () => {
    const runner = new RecordingRunner();
    const bounds: number[] = [];
    runner.stub = (args, options) => {
      bounds.push(options.timeoutMs);
      return Promise.reject(new CommandTimedOut('/usr/bin/env', args, options.timeoutMs));
    };
    const failure = lookupExcludesFile(lookupOn(runner));
    await expect(failure).rejects.toThrow(GitTimedOut);
    await expect(failure).rejects.toThrow('git config --global ran past its bound (10,000 ms)');
    expect(bounds).toEqual([10_000]);
  });

  it("throws on an exit other than 0 or 1, naming the exit and git's answer", async () => {
    const runner = new RecordingRunner();
    runner.stub = () => Promise.resolve({ code: 128, stderr: 'fatal: bad config line 3\n', stopped: false });
    await expect(lookupExcludesFile(lookupOn(runner))).rejects.toThrow(
      new Error("the global ignore file's lookup failed (exit 128): fatal: bad config line 3"),
    );
  });

  it('rethrows a failure to resolve the named file other than its absence (a link loop: ELOOP)', async () => {
    const loop = join(tempFolder('asha-loop-'), 'ignore');
    symlinkSync(loop, loop);
    const runner = new RecordingRunner();
    runner.stub = async (_args, options) => {
      await options.onStdout?.(Buffer.from(`${loop}\n`));
      return { code: 0, stderr: '', stopped: false };
    };
    await expect(lookupExcludesFile(lookupOn(runner))).rejects.toMatchObject({ code: 'ELOOP', path: loop });
  });
});
