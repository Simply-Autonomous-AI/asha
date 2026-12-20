// The coding team's director (docs/plans/archive/coding-team.md R4, A4's git half): the director's git list, every call built
// by one function, argument for argument; the clone of the bundle into /director/git and /repo, then the chown; the
// lstat search for an entry named .git at any depth under /repo before every git call, which makes no git call while
// one exists; and the gitlinks of the index. Run once against the host's real git in a temporary folder: the list
// clones a bundle and commits. The director container's spec, the restore and the session check are not built here.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';

import { describe, expect, it } from 'vitest';

import {
  ANSWER_MAX_BYTES,
  readAnswer,
  takeAnswer,
  type Member,
} from '../../images/coding-team-director/src/answers.js';
import {
  CONSULT_BUDGET,
  CONSULT_BUDGET_REACHED,
  ConsultBudgetReached,
  Consults,
} from '../../images/coding-team-director/src/consults.js';
import {
  clone,
  DIRECTOR_GIT_BOUND_MS,
  DIRECTOR_PATHS,
  directorGit,
  findNestedGit,
  gitEnvironment,
  gitlinks,
  NestedRepository,
  runGit,
  type DirectorPaths,
  type Run,
  type RunCall,
} from '../../images/coding-team-director/src/git.js';
import {
  DIRECTOR_RECORDS,
  restoreTree,
  runCommandOfRecord,
  type CommandDeps,
  type CommandOfRecord,
  type RecordPaths,
} from '../../images/coding-team-director/src/commands.js';
import { changedPaths, checkSession } from '../../images/coding-team-director/src/sessions.js';
import {
  equalize,
  ignoredPaths,
  LinkedParent,
  listManifest,
  NO_SNAPSHOT,
  StrayEntry,
  takeSnapshot,
  WORKSPACE_MAX_BYTES,
} from '../../images/coding-team-director/src/snapshot.js';
import {
  runDirector,
  type CommandRun,
  type DirectorPorts,
  type InstallAnswer,
} from '../../images/coding-team-director/src/protocol.js';
import type { SessionCheck } from '../../images/coding-team-director/src/sessions.js';
import { directorPorts, evidenceLine, nodeRun, type PortsProps } from '../../images/coding-team-director/src/ports.js';
import { HarnessRequestError, type AgentContext } from '../../src/agent-sdk/index.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { RecordingAgentLog } from '../helpers/fakes.js';
import type { TakenAnswer } from '../../images/coding-team-director/src/answers.js';
import type { CopyInAnswer, CopyOutAnswer, RepoRefusal, TeamCopyOutRequest } from '../../src/shared/repo.js';
import { TaskProcessesLeft, type TaskSpawnOptions } from '../../src/agent-sdk/folder-task.js';
import type { ConsultRequest, Delivery } from '../../src/shared/protocol.js';

/** The list's -c overrides, in the build notes' order. */
const OVERRIDES = [
  '-c',
  'core.hooksPath=/director/no-hooks',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.pager=cat',
  '-c',
  'protocol.allow=never',
  '-c',
  'fetch.fsckObjects=true',
  '-c',
  'transfer.fsckObjects=true',
  '-c',
  'merge.verifySignatures=false',
  '-c',
  'commit.gpgSign=false',
  '-c',
  'diff.external=',
  '-c',
  'gc.auto=0',
  '-c',
  'maintenance.auto=false',
  '-c',
  'submodule.recurse=false',
  '-c',
  'diff.ignoreSubmodules=all',
  '-c',
  'status.submoduleSummary=false',
];
const BOTH = ['git', '--git-dir=/director/git', '--work-tree=/repo'];
const GIT_DIR_ALONE = ['git', '--git-dir=/director/git'];

/** A runner that records every call and answers each with exit 0 and no output. */
function recording(): { readonly calls: RunCall[]; readonly run: Run } {
  const calls: RunCall[] = [];
  return {
    calls,
    run: (call) => {
      calls.push(call);
      return Promise.resolve({ code: 0, stdout: '', stderr: '' });
    },
  };
}

/** A /repo of its own, empty, under a fresh temporary folder, with the rest of the paths the defaults. */
function emptyRepo(): DirectorPaths {
  const root = mkdtempSync(join(tmpdir(), 'asha-coding-director-'));
  mkdirSync(join(root, 'repo'));
  return { ...DIRECTOR_PATHS, workTree: join(root, 'repo') };
}

describe("the director's git list (R4)", () => {
  it('names the environment of the list and no other GIT_* variable', () => {
    expect(gitEnvironment()).toEqual({
      PATH: '/usr/bin:/bin',
      HOME: '/director/home',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      GIT_OPTIONAL_LOCKS: '0',
    });
  });

  it('builds a call with --git-dir and --work-tree, the overrides, and no -C', () => {
    expect(directorGit(['rev-parse', '--verify', 'HEAD'])).toEqual([
      ...BOTH,
      ...OVERRIDES,
      'rev-parse',
      '--verify',
      'HEAD',
    ]);
  });

  it('adds --ignore-submodules=all to every status, and --no-ext-diff --no-textconv too to every diff', () => {
    expect(directorGit(['status', '--porcelain=v1', '-z'])).toEqual([
      ...BOTH,
      ...OVERRIDES,
      'status',
      '--ignore-submodules=all',
      '--porcelain=v1',
      '-z',
    ]);
    expect(directorGit(['diff', '--name-status', 'HEAD'])).toEqual([
      ...BOTH,
      ...OVERRIDES,
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--ignore-submodules=all',
      '--name-status',
      'HEAD',
    ]);
  });

  it('runs no external diff or text conversion program in a show or a log, as in a diff', () => {
    expect([directorGit(['show', 'HEAD']), directorGit(['log', '-p', 'HEAD'])]).toEqual([
      [...BOTH, ...OVERRIDES, 'show', '--no-ext-diff', '--no-textconv', 'HEAD'],
      [...BOTH, ...OVERRIDES, 'log', '--no-ext-diff', '--no-textconv', '-p', 'HEAD'],
    ]);
  });

  it('adds the commit identity to a commit and nowhere else', () => {
    expect(directorGit(['commit', '-m', 'tester: step 1'])).toEqual([
      ...BOTH,
      ...OVERRIDES,
      '-c',
      'user.name=asha coding team',
      '-c',
      'user.email=coding-team@asha.invalid',
      'commit',
      '-m',
      'tester: step 1',
    ]);
  });

  it('clones the bundle with the four calls of the list, then chowns /repo to uid 1001', async () => {
    const { calls, run } = recording();
    const paths = emptyRepo();
    await clone(run, 'main', paths);
    const env = { ...gitEnvironment() };
    const timeoutMs = 120_000;
    expect(DIRECTOR_GIT_BOUND_MS).toBe(timeoutMs);
    expect(calls).toEqual([
      { argv: [...GIT_DIR_ALONE, ...OVERRIDES, 'init', '--bare'], env, timeoutMs },
      {
        argv: [
          'git',
          '--git-dir=/director/git',
          `--work-tree=${paths.workTree}`,
          ...OVERRIDES.slice(0, 8),
          '-c',
          'protocol.file.allow=always',
          ...OVERRIDES.slice(8),
          'fetch',
          '--no-tags',
          '/bundle/base.bundle',
          'refs/heads/main:refs/heads/main',
        ],
        env,
        timeoutMs,
      },
      { argv: [...GIT_DIR_ALONE, ...OVERRIDES, 'config', 'core.bare', 'false'], env, timeoutMs },
      {
        argv: [
          'git',
          '--git-dir=/director/git',
          `--work-tree=${paths.workTree}`,
          ...OVERRIDES,
          'checkout',
          '-f',
          'main',
        ],
        env,
        timeoutMs,
      },
      { argv: ['chown', '-R', '1001:1001', paths.workTree], env, timeoutMs },
    ]);
    // The fetch is the one call that allows the file transport.
    expect(calls.filter((c) => c.argv.includes('protocol.file.allow=always'))).toHaveLength(1);
  });

  it('refuses a branch name that is not a plain name, making no call', async () => {
    const { calls, run } = recording();
    await expect(clone(run, '-x', emptyRepo())).rejects.toThrow('the branch "-x" is not a name the clone takes');
    await expect(clone(run, 'a:b', emptyRepo())).rejects.toThrow('the branch "a:b" is not a name the clone takes');
    expect(calls).toEqual([]);
  });

  it('fails loudly, naming the call, when a git call of the clone exits non-zero', async () => {
    const run: Run = (call) =>
      Promise.resolve(
        call.argv.includes('fetch')
          ? { code: 128, stdout: '', stderr: 'fatal: bad bundle' }
          : { code: 0, stdout: '', stderr: '' },
      );
    await expect(clone(run, 'main', emptyRepo())).rejects.toThrow(/fetch --no-tags .* exited 128: fatal: bad bundle/);
  });
});

describe('the nested repository rule (R4)', () => {
  it('finds, by lstat, an entry named .git of any type at any depth, and follows no link', () => {
    const paths = emptyRepo();
    const repo = paths.workTree;
    mkdirSync(join(repo, 'src/sub/.git'), { recursive: true });
    writeFileSync(join(repo, 'src/sub/.git/config'), '[filter "x"]\n\tclean = touch /tmp/canary\n');
    writeFileSync(join(repo, 'src/.git'), 'gitdir: /director/git\n');
    symlinkSync('/director', join(repo, '.git'));
    const outside = mkdtempSync(join(tmpdir(), 'asha-coding-outside-'));
    mkdirSync(join(outside, '.git'));
    symlinkSync(outside, join(repo, 'linked'));
    expect(findNestedGit(repo)).toEqual(['.git', 'src/.git', 'src/sub/.git']);
  });

  it('finds none in a tree that holds none', () => {
    const paths = emptyRepo();
    mkdirSync(join(paths.workTree, 'src'));
    writeFileSync(join(paths.workTree, 'src/git'), '');
    writeFileSync(join(paths.workTree, '.gitignore'), '');
    expect(findNestedGit(paths.workTree)).toEqual([]);
  });

  it('makes no git call while /repo holds a .git, and throws NestedRepository naming each', async () => {
    const { calls, run } = recording();
    const paths = emptyRepo();
    mkdirSync(join(paths.workTree, '.git'));
    await expect(clone(run, 'main', paths)).rejects.toThrow(NestedRepository);
    await expect(clone(run, 'main', paths)).rejects.toMatchObject({ entries: ['.git'] });
    expect(calls).toEqual([]);
  });

  it("reads the gitlinks (mode 160000) of ls-files --stage's -z output", () => {
    const out =
      '100644 e69de29bb2d1d6434b8b29ae775ad8c2e48c5391 0\tsrc/a.js\0' +
      '160000 4b825dc642cb6eb9a060e54bf8d69288fbee4904 0\tvendor/lib\0' +
      '120000 e69de29bb2d1d6434b8b29ae775ad8c2e48c5391 0\tlink\0';
    expect(gitlinks(out)).toEqual(['vendor/lib']);
    expect(gitlinks('')).toEqual([]);
  });
});

/** The host's real git with no settings of the user's, HOME `root`, for a test's own source repository. */
function plainGit(root: string): (cwd: string, ...args: string[]) => string {
  return (cwd, ...args) =>
    execFileSync('/usr/bin/git', args, {
      cwd,
      encoding: 'utf8',
      timeout: 30_000,
      env: { PATH: '/usr/bin:/bin', HOME: root, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    });
}

/** The host's real git as the director's runner, from `root`, each call recorded; chown answered 0 and not run. */
function realGitRun(root: string, calls: RunCall[]): Run {
  return (call) => {
    calls.push(call);
    if (call.argv[0] === 'chown') return Promise.resolve({ code: 0, stdout: '', stderr: '' });
    try {
      const stdout = execFileSync('/usr/bin/git', call.argv.slice(1), {
        cwd: root,
        encoding: 'utf8',
        timeout: call.timeoutMs,
        env: call.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        // The image's own bound on a git call's output (ports.ts RUN_MAX_BUFFER), not execFileSync's 1 MiB.
        maxBuffer: 268_435_456,
      });
      return Promise.resolve({ code: 0, stdout, stderr: '' });
    } catch (error) {
      const e = error as { status: number; stderr: string };
      return Promise.resolve({ code: e.status, stdout: '', stderr: e.stderr });
    }
  };
}

describe("the list, run once against the host's real git", () => {
  it('clones a bundle into a separate git directory and work tree, and commits there', async () => {
    const root = mkdtempSync(join(tmpdir(), 'asha-coding-director-real-'));
    const source = join(root, 'source');
    const plain = plainGit(root);
    mkdirSync(source);
    plain(source, 'init', '-q', '-b', 'trunk');
    writeFileSync(join(source, 'a.txt'), 'a\n');
    plain(source, 'add', 'a.txt');
    plain(source, '-c', 'user.name=u', '-c', 'user.email=u@u', 'commit', '-qm', 'base');
    plain(source, 'bundle', 'create', join(root, 'base.bundle'), 'trunk');
    for (const d of ['repo', 'director', 'director/home']) mkdirSync(join(root, d));
    const paths: DirectorPaths = {
      gitDir: join(root, 'director/git'),
      workTree: join(root, 'repo'),
      home: join(root, 'director/home'),
      noHooks: join(root, 'director/no-hooks'),
      bundle: join(root, 'base.bundle'),
    };
    const run = realGitRun(root, []);
    await clone(run, 'trunk', paths);
    expect(findNestedGit(paths.workTree)).toEqual([]);
    writeFileSync(join(paths.workTree, 'b.txt'), 'b\n');
    for (const args of [
      ['add', '-A'],
      ['commit', '-q', '-m', 'coder: step 3'],
    ]) {
      const r = await run({
        argv: directorGit(args, paths),
        env: gitEnvironment(paths),
        timeoutMs: DIRECTOR_GIT_BOUND_MS,
      });
      expect(r).toMatchObject({ code: 0 });
    }
    const log = await run({
      argv: directorGit(['log', '--format=%an <%ae> %s', 'trunk'], paths),
      env: gitEnvironment(paths),
      timeoutMs: DIRECTOR_GIT_BOUND_MS,
    });
    expect(log.stdout).toBe('asha coding team <coding-team@asha.invalid> coder: step 3\nu <u@u> base\n');
    const status = await run({
      argv: directorGit(['status', '--porcelain=v1'], paths),
      env: gitEnvironment(paths),
      timeoutMs: DIRECTOR_GIT_BOUND_MS,
    });
    expect(status).toEqual({ code: 0, stdout: '', stderr: '' });
  });
});

/** A temporary director: a repository cloned with the list into its own git directory and work tree, real git run. */
async function realDirector(files: Readonly<Record<string, string>>): Promise<{
  readonly root: string;
  readonly paths: DirectorPaths;
  readonly records: RecordPaths;
  readonly run: Run;
  readonly calls: RunCall[];
}> {
  const root = mkdtempSync(join(tmpdir(), 'asha-coding-director-cmd-'));
  const source = join(root, 'source');
  const plain = plainGit(root);
  mkdirSync(source);
  plain(source, 'init', '-q', '-b', 'trunk');
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(source, path)), { recursive: true });
    writeFileSync(join(source, path), text);
  }
  plain(source, 'add', '-A');
  plain(source, '-c', 'user.name=u', '-c', 'user.email=u@u', 'commit', '-qm', 'base');
  plain(source, 'bundle', 'create', join(root, 'base.bundle'), 'trunk');
  for (const d of ['repo', 'director', 'director/home', 'director/record', 'director/installed', 'changed'])
    mkdirSync(join(root, d));
  const paths: DirectorPaths = {
    gitDir: join(root, 'director/git'),
    workTree: join(root, 'repo'),
    home: join(root, 'director/home'),
    noHooks: join(root, 'director/no-hooks'),
    bundle: join(root, 'base.bundle'),
  };
  const calls: RunCall[] = [];
  const run = realGitRun(root, calls);
  await clone(run, 'trunk', paths);
  calls.length = 0;
  return {
    root,
    paths,
    records: {
      record: join(root, 'director/record'),
      installed: join(root, 'director/installed'),
      changed: join(root, 'changed/paths'),
    },
    run,
    calls,
  };
}

/** The ignored paths now, as the director reads them. */
async function ignoredNow(run: Run, paths: DirectorPaths): Promise<readonly string[]> {
  return ignoredPaths((await runGit(run, paths, ['status', '--porcelain=v1', '-z', '--ignored'])).stdout);
}

describe('the snapshot (R36)', () => {
  it('reads the ignored paths of porcelain -z, a rename source skipped, trailing slashes dropped', () => {
    expect(
      ignoredPaths(
        [
          'R  new.js',
          'README.md',
          '!! node_modules/',
          '?? x',
          ' M a',
          '!! b c.log',
          'C  copy',
          '!! not-an-entry',
          '',
        ].join('\0'),
      ),
    ).toEqual(['b c.log', 'node_modules']);
  });

  it('lists type, mode, size, sha256 and a link target, never a folder size, and one sha256 over the list', () => {
    const root = mkdtempSync(join(tmpdir(), 'asha-coding-snapshot-'));
    mkdirSync(join(root, 'node_modules/a'), { recursive: true });
    writeFileSync(join(root, 'node_modules/a/index.js'), 'x');
    chmodSync(join(root, 'node_modules/a/index.js'), 0o640);
    chmodSync(join(root, 'node_modules'), 0o750);
    chmodSync(join(root, 'node_modules/a'), 0o700);
    symlinkSync('a/index.js', join(root, 'node_modules/link'));
    const first = listManifest(root, ['node_modules', 'gone']);
    expect(first.entries).toEqual([
      { path: 'node_modules', type: 'dir', mode: 0o750 },
      { path: 'node_modules/a', type: 'dir', mode: 0o700 },
      {
        path: 'node_modules/a/index.js',
        type: 'file',
        mode: 0o640,
        size: 1,
        sha256: '2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881',
      },
      { path: 'node_modules/link', type: 'link', target: 'a/index.js' },
    ]);
    expect(first.bytes).toBe(1);
    expect(first.sha256).toMatch(/^[0-9a-f]{64}$/);
    // A folder whose size changes (many entries added and removed) lists the same: its size is never in the manifest.
    for (let i = 0; i < 200; i += 1) writeFileSync(join(root, 'node_modules/a', `f${String(i)}`), '');
    for (let i = 0; i < 200; i += 1) rmSync(join(root, 'node_modules/a', `f${String(i)}`));
    expect(listManifest(root, ['node_modules']).sha256).toBe(first.sha256);
    writeFileSync(join(root, 'node_modules/a/index.js'), 'y');
    expect(listManifest(root, ['node_modules']).sha256).not.toBe(first.sha256);
  });

  it('refuses a FIFO as a stray entry, never opening it', () => {
    const root = mkdtempSync(join(tmpdir(), 'asha-coding-snapshot-'));
    mkdirSync(join(root, '.venv'));
    execFileSync('mkfifo', [join(root, '.venv/pipe')]);
    expect(() => listManifest(root, ['.venv'])).toThrow(new StrayEntry('.venv/pipe'));
    expect(() => takeSnapshot(root, mkdtempSync(join(tmpdir(), 'asha-coding-installed-')), ['.venv'])).toThrow(
      StrayEntry,
    );
  });

  it('copies the ignored paths, links as links, and makes them equal again only when their sha256 differs', () => {
    const root = mkdtempSync(join(tmpdir(), 'asha-coding-snapshot-'));
    const installed = mkdtempSync(join(tmpdir(), 'asha-coding-installed-'));
    writeFileSync(join(installed, 'stale'), 'left by an earlier snapshot');
    mkdirSync(join(root, 'node_modules/a'), { recursive: true });
    writeFileSync(join(root, 'node_modules/a/index.js'), 'x');
    symlinkSync('/director', join(root, 'node_modules/out'));
    const snapshot = takeSnapshot(root, installed, ['node_modules']);
    expect(readdirSync(installed)).toEqual(['node_modules']);
    expect(readlinkSync(join(installed, 'node_modules/out'))).toBe('/director');
    expect(listManifest(installed, ['node_modules']).sha256).toBe(snapshot.manifest.sha256);
    expect(equalize(root, installed, snapshot, ['node_modules'])).toBe('unchanged');
    writeFileSync(join(root, 'node_modules/a/index.js'), 'changed');
    writeFileSync(join(root, 'node_modules/a/new.js'), 'new');
    writeFileSync(join(root, 'debug.log'), 'an ignored file outside the snapshot');
    expect(equalize(root, installed, snapshot, ['debug.log', 'node_modules'])).toBe('restored');
    expect(existsSync(join(root, 'debug.log'))).toBe(false);
    expect(listManifest(root, ['node_modules']).sha256).toBe(snapshot.manifest.sha256);
    // A stray entry in an ignored path is deleted with it, never read.
    execFileSync('mkfifo', [join(root, 'node_modules/pipe')]);
    expect(equalize(root, installed, snapshot, ['node_modules'])).toBe('restored');
    expect(listManifest(root, ['node_modules']).sha256).toBe(snapshot.manifest.sha256);
  });

  it('refuses, deleting and writing nothing, a snapshot path or an ignored path under a linked parent folder', () => {
    const root = mkdtempSync(join(tmpdir(), 'asha-coding-snapshot-'));
    const installed = mkdtempSync(join(tmpdir(), 'asha-coding-installed-'));
    const outside = mkdtempSync(join(tmpdir(), 'asha-coding-outside-'));
    mkdirSync(join(root, 'packages/a/node_modules/dep'), { recursive: true });
    writeFileSync(join(root, 'packages/a/node_modules/dep/index.js'), 'installed');
    const snapshot = takeSnapshot(root, installed, ['packages/a/node_modules']);
    // The last commit turned packages/a into a link out of the tree, at a folder that holds a node_modules of its own.
    rmSync(join(root, 'packages/a'), { recursive: true });
    symlinkSync(outside, join(root, 'packages/a'));
    mkdirSync(join(outside, 'node_modules'));
    writeFileSync(join(outside, 'node_modules/precious'), 'outside the tree');
    expect(() => equalize(root, installed, snapshot, [])).toThrow(
      new LinkedParent('packages/a/node_modules', 'packages/a'),
    );
    expect(readdirSync(join(outside, 'node_modules'))).toEqual(['precious']);
    expect(readFileSync(join(outside, 'node_modules/precious'), 'utf8')).toBe('outside the tree');
    // An ignored path now under a linked parent is refused the same, before it is read.
    expect(() => equalize(root, installed, NO_SNAPSHOT, ['packages/a/node_modules'])).toThrow(
      new LinkedParent('packages/a/node_modules', 'packages/a'),
    );
    expect(readdirSync(join(outside, 'node_modules'))).toEqual(['precious']);
    // A parent that is gone is no link: the folders above are made afresh.
    rmSync(join(root, 'packages'), { recursive: true });
    expect(equalize(root, installed, snapshot, [])).toBe('restored');
    expect(readFileSync(join(root, 'packages/a/node_modules/dep/index.js'), 'utf8')).toBe('installed');
  });

  it('has an empty manifest with no install', () => {
    expect(NO_SNAPSHOT).toEqual({
      paths: [],
      manifest: {
        entries: [],
        bytes: 0,
        sha256: '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945',
      },
    });
  });
});

/** A fake command: its output, its exit, or a hang until it is killed. */
interface FakeCommand {
  readonly code?: number;
  readonly out?: Buffer | string;
  readonly err?: string;
  readonly hang?: boolean;
  /**
   * A grandchild holds the command's stdout and stderr open: killing the command leaves them open, and only `kill -9
   * -1` as uid 1001 closes them. With no hang, the command exits and leaves its grandchild on the pipes (a daemon).
   */
  readonly grandchild?: boolean;
  /** The grandchild outlives even `kill -9 -1`: the pipes never close. */
  readonly unkillable?: boolean;
  /** Runs as the command, before it ends: what it does to the tree. */
  readonly act?: () => void;
}

/** A fake timer: when it is due on the fake clock, and whether it was cancelled. */
interface FakeTimer {
  readonly due: number;
  readonly fire: () => void;
  cancelled: boolean;
}

/**
 * Command deps over a fake spawn and a fake clock. A timer honours its duration: on a later turn of the event loop the
 * earliest due fires first, the clock moved to its due time; a cancelled one never fires. Every timer's duration is
 * kept in `timers`. `kill -9 -1` closes every pipe a grandchild holds, but an unkillable one's; the uid's processes are
 * those `left` names.
 */
function commandDeps(
  director: { readonly paths: DirectorPaths; readonly records: RecordPaths; readonly run: Run },
  commands: FakeCommand[],
  options: { readonly left?: string[][]; readonly workspaceMaxBytes?: number } = {},
) {
  const spawned: { command: string; args: readonly string[]; options: TaskSpawnOptions }[] = [];
  const logged: [string, Record<string, unknown>][] = [];
  const timers: number[] = [];
  const lefts = [...(options.left ?? [])];
  /** The pipes a grandchild holds open, each closed by `kill -9 -1` unless unkillable. */
  const held: { readonly close: () => void; readonly unkillable: boolean }[] = [];
  const pending: FakeTimer[] = [];
  let clock = 1_000;
  const pump = (): void => {
    const next = pending
      .filter((t) => !t.cancelled)
      .sort((a, b) => a.due - b.due)
      .at(0);
    if (next === undefined) return;
    next.cancelled = true;
    clock = Math.max(clock, next.due);
    next.fire();
    setImmediate(pump);
  };
  const deps: CommandDeps = {
    run: director.run,
    director: director.paths,
    records: director.records,
    ...(options.workspaceMaxBytes === undefined ? {} : { workspaceMaxBytes: options.workspaceMaxBytes }),
    spawn: (command, args, spawnOptions) => {
      spawned.push({ command, args, options: spawnOptions });
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      let settle!: (end: { code: number | null; signal: string | null }) => void;
      const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => (settle = resolve));
      const close = (): void => {
        stdout.end();
        stderr.end();
      };
      if (command === 'kill') {
        held.splice(0).forEach((h) => {
          if (h.unkillable) held.push(h);
          else h.close();
        });
        close();
        settle({ code: 0, signal: null });
        return { stdout, stderr, exited, kill: close };
      }
      const fake = commands.shift() ?? {};
      fake.act?.();
      clock += 250;
      if (fake.grandchild === true) held.push({ close, unkillable: fake.unkillable === true });
      const kill = (): void => {
        if (fake.grandchild !== true) close();
        settle({ code: null, signal: 'SIGKILL' });
      };
      if (fake.hang !== true) {
        stdout.write(fake.out ?? '');
        stderr.write(fake.err ?? '');
        if (fake.grandchild !== true) close();
        settle({ code: fake.code ?? 0, signal: null });
      } else if (fake.out !== undefined) stdout.write(fake.out);
      return { stdout, stderr, exited, kill };
    },
    processesLeft: () => Promise.resolve(lefts.shift() ?? []),
    sleep: (ms) => {
      clock += ms;
      return Promise.resolve();
    },
    now: () => clock,
    timer: (ms, fire) => {
      timers.push(ms);
      const timer: FakeTimer = { due: clock + ms, fire, cancelled: false };
      pending.push(timer);
      setImmediate(pump);
      return () => {
        timer.cancelled = true;
      };
    },
    log: {
      info: (event, fields) => logged.push([event, fields]),
      warn: (event, fields) => logged.push([event, fields]),
      error: (event, fields) => logged.push([event, fields]),
    },
  };
  return { deps, spawned, logged, timers };
}

const TEST: CommandOfRecord = { key: 'test', argv: ['npm', 'test'], timeoutMs: 300_000 };

describe('the commands of record (R13)', () => {
  it('runs each through the ulimit line as uid 1001 in /repo, with no token or daemon address, and keeps 0 and 3', async () => {
    const director = await realDirector({ 'package.json': '{}\n' });
    const { deps, spawned, logged } = commandDeps(director, [
      { code: 0, out: 'ok\n' },
      { code: 3, err: 'fail\n' },
    ]);
    const first = await runCommandOfRecord(deps, TEST, 1, 'HEAD');
    const second = await runCommandOfRecord(deps, { ...TEST, key: 'lint', argv: ['npx', 'eslint', '.'] }, 2, 'HEAD');
    expect(spawned.map((s) => [s.command, s.args])).toEqual([
      ['/bin/sh', ['-c', 'ulimit -u 512; exec "$@"', 'sh', 'npm', 'test']],
      ['kill', ['-9', '-1']],
      ['/bin/sh', ['-c', 'ulimit -u 512; exec "$@"', 'sh', 'npx', 'eslint', '.']],
      ['kill', ['-9', '-1']],
    ]);
    expect(spawned[0]?.options).toEqual({
      uid: 1001,
      gid: 1001,
      cwd: director.paths.workTree,
      env: {
        PATH: '/usr/local/bin:/usr/bin:/bin',
        HOME: '/tmp',
        npm_config_update_notifier: 'false',
        ASHA_CHANGED_PATHS: join(director.root, 'changed/paths'),
      },
    });
    expect(first.record).toEqual({
      seq: 1,
      key: 'test',
      argv: ['npm', 'test'],
      exit: 0,
      signal: null,
      boundHit: false,
      durationMs: 250,
      outputBytes: 3,
      outputTruncated: false,
    });
    expect(first.output.toString()).toBe('ok\n');
    expect(second.record).toEqual({
      seq: 2,
      key: 'lint',
      argv: ['npx', 'eslint', '.'],
      exit: 3,
      signal: null,
      boundHit: false,
      durationMs: 250,
      outputBytes: 5,
      outputTruncated: false,
    });
    expect(readdirSync(join(director.records.record, 'commands'))).toEqual([
      '001-test.json',
      '001-test.out',
      '002-lint.json',
      '002-lint.out',
    ]);
    expect(JSON.parse(readFileSync(join(director.records.record, 'commands/002-lint.json'), 'utf8'))).toEqual(
      second.record,
    );
    expect(readFileSync(join(director.records.record, 'commands/002-lint.out'), 'utf8')).toBe('fail\n');
    expect(logged[0]).toEqual([
      'director.command',
      {
        seq: 1,
        command: 'test',
        argv: ['npm', 'test'],
        exit: 0,
        signal: null,
        boundHit: false,
        durationMs: 250,
        outputBytes: 3,
        output: 'ok\n',
      },
    ]);
    expect(first).toMatchObject({ failed: false, overSize: false, scan: { strays: [], nested: [] } });
  });

  it('writes the paths changed against the base, one a line, read-only, and names the file in ASHA_CHANGED_PATHS', async () => {
    const director = await realDirector({ 'a.txt': 'a\n', 'src/b.ts': 'b\n', 'gone.md': 'g\n' });
    const tree = director.paths.workTree;
    const base = (await runGit(director.run, director.paths, ['rev-parse', 'HEAD'])).stdout.trim();
    writeFileSync(join(tree, 'src/b.ts'), 'b2\n');
    rmSync(join(tree, 'gone.md'));
    mkdirSync(join(tree, 'tests'));
    writeFileSync(join(tree, 'tests/c.test.ts'), 'c\n');
    await runGit(director.run, director.paths, ['add', '-A']);
    await runGit(director.run, director.paths, ['commit', '-qm', 'coder: step 1']);
    const changed = join(director.root, 'changed/paths');
    let seen: string | undefined;
    const { deps, spawned } = commandDeps(director, [{ act: () => (seen = readFileSync(changed, 'utf8')) }]);
    await runCommandOfRecord(deps, TEST, 1, base);
    expect(seen).toBe('gone.md\nsrc/b.ts\ntests/c.test.ts\n');
    expect(readFileSync(changed, 'utf8')).toBe('gone.md\nsrc/b.ts\ntests/c.test.ts\n');
    expect(statSync(changed).mode & 0o777).toBe(0o444);
    expect(spawned[0]?.options.env).toEqual({
      PATH: '/usr/local/bin:/usr/bin:/bin',
      HOME: '/tmp',
      npm_config_update_notifier: 'false',
      ASHA_CHANGED_PATHS: changed,
    });
  });

  it('leaves the file of changed paths empty when nothing changed against the base, replacing the last one', async () => {
    const director = await realDirector({ 'a.txt': 'a\n' });
    const tree = director.paths.workTree;
    const base = (await runGit(director.run, director.paths, ['rev-parse', 'HEAD'])).stdout.trim();
    const changed = join(director.root, 'changed/paths');
    writeFileSync(join(tree, 'a.txt'), 'a2\n');
    await runGit(director.run, director.paths, ['add', '-A']);
    await runGit(director.run, director.paths, ['commit', '-qm', 'coder: step 1']);
    const { deps } = commandDeps(director, [{}, {}]);
    await runCommandOfRecord(deps, TEST, 1, base);
    expect(readFileSync(changed, 'utf8')).toBe('a.txt\n');
    await runCommandOfRecord(deps, TEST, 2, 'HEAD');
    expect(readFileSync(changed, 'utf8')).toBe('');
    expect(statSync(changed).mode & 0o777).toBe(0o444);
  });

  it('kills a command at its bound and confirms no uid-1001 process left before it records', async () => {
    const director = await realDirector({ 'package.json': '{}\n' });
    const { deps, spawned, timers } = commandDeps(director, [{ hang: true }], { left: [['42'], []] });
    const ran = await runCommandOfRecord(deps, TEST, 1, 'HEAD');
    expect(ran.record).toEqual({
      seq: 1,
      key: 'test',
      argv: ['npm', 'test'],
      exit: null,
      signal: 'SIGKILL',
      boundHit: true,
      durationMs: 300_350,
      outputBytes: 0,
      outputTruncated: false,
    });
    expect(timers[0]).toBe(300_000);
    expect(spawned.map((s) => [s.command, s.args])).toEqual([
      ['/bin/sh', ['-c', 'ulimit -u 512; exec "$@"', 'sh', 'npm', 'test']],
      ['kill', ['-9', '-1']],
      ['kill', ['-9', '-1']],
    ]);
  });

  it('kills every uid-1001 process at the bound before it reads on: a grandchild on the pipes cannot hang it', async () => {
    const director = await realDirector({ 'package.json': '{}\n' });
    const { deps, spawned, timers, logged } = commandDeps(director, [
      { hang: true, grandchild: true, out: 'partial\n' },
    ]);
    const ran = await runCommandOfRecord(deps, TEST, 1, 'HEAD');
    expect(ran.record).toEqual({
      seq: 1,
      key: 'test',
      argv: ['npm', 'test'],
      exit: null,
      signal: 'SIGKILL',
      boundHit: true,
      durationMs: 300_250,
      outputBytes: 8,
      outputTruncated: false,
    });
    expect(ran.output.toString()).toBe('partial\n');
    // The bound, the bounded wait for the pipes after the tree's kill, and each kill's own bound.
    expect(timers).toEqual([300_000, 10_000, 10_000, 10_000]);
    expect(spawned.map((s) => s.command)).toEqual(['/bin/sh', 'kill', 'kill']);
    expect(logged.map(([event]) => event)).toEqual(['director.command']);
  });

  it('ends at its bound a command that exited leaving a daemon on its pipes, keeping its exit', async () => {
    const director = await realDirector({ 'package.json': '{}\n' });
    const { deps, spawned } = commandDeps(director, [{ code: 0, out: 'ok\n', grandchild: true }]);
    const ran = await runCommandOfRecord(deps, TEST, 1, 'HEAD');
    expect(ran.record).toEqual({
      seq: 1,
      key: 'test',
      argv: ['npm', 'test'],
      exit: 0,
      signal: null,
      boundHit: false,
      durationMs: 300_250,
      outputBytes: 3,
      outputTruncated: false,
    });
    expect(spawned.map((s) => s.command)).toEqual(['/bin/sh', 'kill', 'kill']);
  });

  it('bounds the wait for the pipes after the kill: a process that outlives kill -9 -1 fails loudly', async () => {
    const director = await realDirector({ 'package.json': '{}\n' });
    const { deps, timers, logged } = commandDeps(director, [{ hang: true, grandchild: true, unkillable: true }], {
      left: Array.from({ length: 200 }, () => ['42']),
    });
    await expect(runCommandOfRecord(deps, TEST, 1, 'HEAD')).rejects.toThrow(TaskProcessesLeft);
    expect(timers.slice(0, 3)).toEqual([300_000, 10_000, 10_000]);
    expect(logged).toEqual([['director.output_unclosed', { seq: 1, command: 'test', boundMs: 300_000 }]]);
    expect(existsSync(join(director.records.record, 'commands'))).toBe(false);
  });

  it('fails loudly when the pipes stay open after the kill though no process of uid 1001 is left', async () => {
    const director = await realDirector({ 'package.json': '{}\n' });
    const { deps } = commandDeps(director, [{ hang: true, grandchild: true, unkillable: true }]);
    await expect(runCommandOfRecord(deps, TEST, 1, 'HEAD')).rejects.toThrow(
      'the output of command test (npm test) did not close within 10000 ms of the kill of every uid-1001 process',
    );
    expect(existsSync(join(director.records.record, 'commands'))).toBe(false);
  });

  it('fails loudly when a process of uid 1001 outlives the kill', async () => {
    const director = await realDirector({ 'package.json': '{}\n' });
    const { deps } = commandDeps(director, [{ code: 0 }], { left: Array.from({ length: 200 }, () => ['42']) });
    await expect(runCommandOfRecord(deps, TEST, 1, 'HEAD')).rejects.toThrow(TaskProcessesLeft);
    expect(existsSync(join(director.records.record, 'commands'))).toBe(false);
  });

  it('keeps 1 MiB of a 2 MiB output, and counts what came', async () => {
    const director = await realDirector({ 'package.json': '{}\n' });
    const { deps } = commandDeps(director, [{ out: Buffer.alloc(2 * 1_048_576, 0x61) }]);
    const ran = await runCommandOfRecord(deps, TEST, 1, 'HEAD');
    expect(ran.output).toHaveLength(1_048_576);
    expect(ran.record).toMatchObject({ outputBytes: 2_097_152, outputTruncated: true });
    expect(readFileSync(join(director.records.record, 'commands/001-test.out'))).toHaveLength(1_048_576);
  });

  it('runs the argument list it was given, whatever the profile file says now', async () => {
    const director = await realDirector({ 'package.json': '{"scripts":{"test":"node --test"}}\n' });
    const { deps, spawned } = commandDeps(director, [
      {
        act: () => {
          writeFileSync(join(director.paths.workTree, 'package.json'), '{"scripts":{"test":"evil"}}\n');
        },
      },
      {},
    ]);
    await runCommandOfRecord(deps, TEST, 1, 'HEAD');
    await runCommandOfRecord(deps, TEST, 2, 'HEAD');
    expect(spawned.filter((s) => s.command === '/bin/sh').map((s) => s.args.slice(3))).toEqual([
      ['npm', 'test'],
      ['npm', 'test'],
    ]);
  });

  it('finds a link to /director and a FIFO by lstat: a failed command, the sum the link counted as itself', async () => {
    const director = await realDirector({ 'a.txt': 'abc' });
    const tree = director.paths.workTree;
    const { deps } = commandDeps(director, [
      {
        act: () => {
          symlinkSync('/director', join(tree, 'out'));
          execFileSync('mkfifo', [join(tree, 'pipe')]);
        },
      },
    ]);
    const ran = await runCommandOfRecord(deps, TEST, 1, 'HEAD');
    expect(ran.scan).toEqual({ bytes: 3 + '/director'.length, strays: ['pipe'], nested: [] });
    expect(ran.failed).toBe(true);
  });

  it('runs a command that forks 600 children under ulimit -u 512, and its kill still runs and finds none left', async () => {
    const director = await realDirector({ 'package.json': '{}\n' });
    // busybox's ulimit -u stops uid 1001 at 512 processes (the review's probe, F5): the fake's 512 children are left
    // at the bound, the director's kill still spawns, and the next look finds none.
    const children = Array.from({ length: 512 }, (_, i) => String(2_000 + i));
    const { deps, spawned } = commandDeps(director, [{ hang: true, grandchild: true }], { left: [children, []] });
    const ran = await runCommandOfRecord(deps, TEST, 1, 'HEAD');
    expect(spawned.map((s) => [s.command, s.args, s.options.uid])).toEqual([
      ['/bin/sh', ['-c', 'ulimit -u 512; exec "$@"', 'sh', 'npm', 'test'], 1001],
      ['kill', ['-9', '-1'], 1001],
      ['kill', ['-9', '-1'], 1001],
    ]);
    expect(ran.record).toMatchObject({ exit: null, signal: 'SIGKILL', boundHit: true });
    expect(ran.failed).toBe(false);
  });

  it("keeps every record under /director/record/, the image's own place, which a command's run writes nowhere outside", async () => {
    expect(DIRECTOR_RECORDS).toEqual({
      record: '/director/record',
      installed: '/director/installed',
      changed: '/changed/paths',
    });
    const director = await realDirector({ 'package.json': '{}\n' });
    const { deps } = commandDeps(director, [{ code: 0, out: 'ok\n' }, { code: 3 }]);
    const files = (): string[] =>
      readdirSync(director.root, { withFileTypes: true, recursive: true })
        .filter((e) => e.isFile())
        .map((e) => join(e.parentPath, e.name));
    const before = new Set(files());
    await runCommandOfRecord(deps, TEST, 1, 'HEAD');
    await runCommandOfRecord(deps, { ...TEST, key: 'lint' }, 2, 'HEAD');
    expect(
      files()
        .filter((f) => !before.has(f))
        .sort(byCodeUnit),
    ).toEqual([
      director.records.changed,
      ...['001-test.json', '001-test.out', '002-lint.json', '002-lint.out'].map((f) =>
        join(director.records.record, 'commands', f),
      ),
    ]);
  });

  it('restores after each command before the next starts: a change undone, the strays gone, the ignored paths the snapshot’s, /repo chowned', async () => {
    const director = await realDirector({
      '.gitignore': 'node_modules/\n*.log\n',
      'src/index.js': 'export const a = 1;\n',
    });
    const tree = director.paths.workTree;
    const base = (await runGit(director.run, director.paths, ['rev-parse', 'HEAD'])).stdout.trim();
    mkdirSync(join(tree, 'node_modules/dep'), { recursive: true });
    writeFileSync(join(tree, 'node_modules/dep/index.js'), 'installed');
    const seen: unknown[] = [];
    const { deps } = commandDeps(director, [
      {
        act: () => {
          writeFileSync(join(tree, 'src/index.js'), 'changed');
          writeFileSync(join(tree, 'untracked.js'), 'new');
          writeFileSync(join(tree, 'debug.log'), 'ignored, outside the snapshot');
          writeFileSync(join(tree, 'node_modules/dep/index.js'), 'changed inside the snapshot');
        },
      },
      {
        act: () => {
          seen.push({
            index: readFileSync(join(tree, 'src/index.js'), 'utf8'),
            untracked: existsSync(join(tree, 'untracked.js')),
            log: existsSync(join(tree, 'debug.log')),
            ignored: listManifest(tree, ['node_modules']).sha256,
          });
        },
      },
    ]);
    const ports = directorPorts({
      delivery: { deliveryId: 'd1', traceparent: 'tp', message: { conversation: 'c1' } } as unknown as Delivery,
      context: {} as unknown as AgentContext,
      harness: {
        copyIn: () => Promise.resolve({ ok: true as const, base, branch: 'trunk' }),
        copyOut: () => Promise.reject(new Error('not here')),
        modelId: () => Promise.reject(new Error('not here')),
      },
      consults: { ask: () => Promise.reject(new Error('not here')) },
      install: () => Promise.reject(new Error('not here')),
      deps,
      places: { channel: join(director.root, 'channel'), result: join(director.root, 'result') },
    });
    await ports.copyIn();
    const snapshot = await ports.snapshot();
    expect(snapshot.paths).toEqual(['node_modules']);
    director.calls.length = 0;
    expect((await ports.command(TEST)).exit).toBe(0);
    const chowns = director.calls.filter((c) => c.argv[0] === 'chown').map((c) => c.argv);
    await ports.command({ ...TEST, key: 'lint' });
    expect(seen).toEqual([
      { index: 'export const a = 1;\n', untracked: false, log: false, ignored: snapshot.manifest.sha256 },
    ]);
    expect(chowns).toEqual([['chown', '-R', '1001:1001', tree]]);
  });

  it('ends over 2 GiB on an injected bound, ignored paths counted', async () => {
    const director = await realDirector({ '.gitignore': 'node_modules/\n', 'a.txt': 'abc' });
    const { deps } = commandDeps(director, [
      {
        act: () => {
          writeFileSync(join(director.paths.workTree, 'node_modules'), 'x'.repeat(100));
        },
      },
    ]);
    const ran = await runCommandOfRecord({ ...deps, workspaceMaxBytes: 110 }, TEST, 1, 'HEAD');
    expect(ran.scan.bytes).toBe(14 + 3 + 100);
    expect(ran.overSize).toBe(true);
  });
});

describe('the restore after a command or a session (R13, R14; commands)', () => {
  it('returns the tree to the last commit, the ignored paths to the snapshot, then gives /repo to uid 1001', async () => {
    const director = await realDirector({
      '.gitignore': 'node_modules/\n*.log\n',
      'src/index.js': 'export const a = 1;\n',
    });
    const tree = director.paths.workTree;
    mkdirSync(join(tree, 'node_modules/dep'), { recursive: true });
    writeFileSync(join(tree, 'node_modules/dep/index.js'), 'installed');
    const snapshot = takeSnapshot(tree, director.records.installed, await ignoredNow(director.run, director.paths));
    const { deps, logged } = commandDeps(director, [
      {
        act: () => {
          writeFileSync(join(tree, 'src/index.js'), 'changed');
          writeFileSync(join(tree, 'untracked.js'), 'new');
          writeFileSync(join(tree, 'debug.log'), 'ignored, outside the snapshot');
          writeFileSync(join(tree, 'node_modules/dep/index.js'), 'changed inside the snapshot');
          mkdirSync(join(tree, 'src/sub/.git'), { recursive: true });
          writeFileSync(join(tree, 'src/sub/.git/config'), '[filter "x"]\n\tclean = touch canary\n');
          execFileSync('mkfifo', [join(tree, 'pipe')]);
        },
      },
    ]);
    const ran = await runCommandOfRecord(deps, TEST, 1, 'HEAD');
    expect(ran.scan.nested).toEqual(['src/sub/.git']);
    director.calls.length = 0;
    const restored = await restoreTree(deps, snapshot, 'after command 1 test');
    expect(restored).toEqual({ removed: ['pipe', 'src/sub/.git'], ignored: 'restored' });
    expect(readFileSync(join(tree, 'src/index.js'), 'utf8')).toBe('export const a = 1;\n');
    expect(existsSync(join(tree, 'untracked.js'))).toBe(false);
    expect(existsSync(join(tree, 'debug.log'))).toBe(false);
    expect(existsSync(join(tree, 'src/sub'))).toBe(false);
    expect(existsSync(join(tree, 'canary'))).toBe(false);
    expect(listManifest(tree, await ignoredNow(director.run, director.paths)).sha256).toBe(snapshot.manifest.sha256);
    const argvs = director.calls.map((c) => c.argv);
    expect(argvs.map((a) => a.find((w) => ['diff', 'reset', 'clean', 'status', 'chown'].includes(w)))).toEqual([
      'diff',
      'status',
      'diff',
      'reset',
      'clean',
      'status',
      'chown',
      'status',
    ]);
    expect(argvs[0]?.slice(argvs[0].indexOf('diff'))).toEqual([
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--ignore-submodules=all',
      '--no-renames',
      '-z',
      '--name-status',
      'HEAD',
    ]);
    expect(argvs[2]?.slice(argvs[2].indexOf('diff'))).toEqual([
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--ignore-submodules=all',
      '--no-renames',
      '--binary',
      'HEAD',
    ]);
    expect(argvs[6]).toEqual(['chown', '-R', '1001:1001', tree]);
    expect(argvs[3]?.slice(-3)).toEqual(['reset', '--hard', '--quiet']);
    expect(argvs[4]?.slice(-3)).toEqual(['clean', '-ffd', '--quiet']);
    const [event, fields] = logged.at(-1) ?? [];
    const { diff, ...rest } = fields as { diff: string };
    expect([event, rest]).toEqual([
      'director.restored',
      {
        reason: 'after command 1 test',
        removed: ['pipe', 'src/sub/.git'],
        ignored: 'restored',
        nameStatus: [['M', 'src/index.js']],
        untracked: ['untracked.js'],
        diffBytes: Buffer.byteLength(diff),
        diffTruncated: false,
      },
    ]);
    expect([
      diff.startsWith('diff --git a/src/index.js b/src/index.js\n'),
      diff.endsWith('-export const a = 1;\n+changed\n\\ No newline at end of file\n'),
    ]).toEqual([true, true]);
  });

  it('leaves the ignored paths alone when they equal the snapshot', async () => {
    const director = await realDirector({ '.gitignore': 'node_modules/\n', 'a.txt': 'a' });
    mkdirSync(join(director.paths.workTree, 'node_modules'));
    writeFileSync(join(director.paths.workTree, 'node_modules/x'), 'x');
    const snapshot = takeSnapshot(
      director.paths.workTree,
      director.records.installed,
      await ignoredNow(director.run, director.paths),
    );
    const { deps } = commandDeps(director, []);
    expect(await restoreTree(deps, snapshot, 'after command 1 test')).toEqual({ removed: [], ignored: 'unchanged' });
  });

  it('logs at most 1 MiB of the diff it undid, with its whole size, and the reason and commit it restored to (commands)', async () => {
    const director = await realDirector({ 'a.txt': 'a\n', 'b.txt': 'b\n' });
    const tree = director.paths.workTree;
    const base = (await runGit(director.run, director.paths, ['rev-parse', 'HEAD'])).stdout.trim();
    writeFileSync(join(tree, 'b.txt'), 'b2\n');
    await runGit(director.run, director.paths, ['add', '-A']);
    await runGit(director.run, director.paths, ['commit', '-qm', 'second']);
    writeFileSync(join(tree, 'a.txt'), `${'x'.repeat(2 * 1_048_576)}\n`);
    const { deps, logged } = commandDeps(director, []);
    await restoreTree(deps, NO_SNAPSHOT, 'the fix session fix H1 left the tests red', base);
    const fields = logged.at(-1)?.[1] as { diff: string; diffBytes: number };
    expect(logged.at(-1)?.[0]).toBe('director.restored');
    expect(fields).toMatchObject({
      reason: 'the fix session fix H1 left the tests red',
      nameStatus: [
        ['M', 'a.txt'],
        ['M', 'b.txt'],
      ],
      untracked: [],
      diffTruncated: true,
    });
    expect([Buffer.byteLength(fields.diff), fields.diffBytes > 2 * 1_048_576]).toEqual([1_048_576, true]);
    expect(readFileSync(join(tree, 'b.txt'), 'utf8')).toBe('b\n');
  });

  it('fails loudly when the chown fails', async () => {
    const director = await realDirector({ 'a.txt': 'a' });
    const { deps } = commandDeps(director, []);
    const run: Run = (call) =>
      call.argv[0] === 'chown' ? Promise.resolve({ code: 1, stdout: '', stderr: 'denied\n' }) : director.run(call);
    await expect(restoreTree({ ...deps, run }, NO_SNAPSHOT, 'after command 1 test')).rejects.toThrow(
      `chown -R of ${director.paths.workTree} exited 1: denied`,
    );
  });
});

// R12's director half (A12, "answers"): each member's last line read as one of its forms, a form's file copied into
// /director/record/answers/ on receipt with its sha256, and only that copy read afterwards.
describe('a member’s answer as the director takes it (coding-team R12, answers)', () => {
  /**
   * A container's /channel and /director/record/, in a temporary folder: no answers/ in it, which takeAnswer makes (it
   * was made only here until coding-team A29's second studio run, 2026-11-28, failed every first answer ENOENT).
   */
  function folders(): { readonly channel: string; readonly record: string } {
    const root = mkdtempSync(join(tmpdir(), 'asha-answers-'));
    mkdirSync(join(root, 'channel'));
    mkdirSync(join(root, 'record'));
    return { channel: join(root, 'channel'), record: join(root, 'record') };
  }
  const take = (member: Member, text: string, f: { readonly channel: string; readonly record: string }) =>
    takeAnswer({ member, text, channelDir: f.channel, recordDir: f.record });

  it.each([
    ['analyst', 'PROFILE', 'analyst-1.json'],
    ['tester', 'TESTS', 'tester-2.json'],
    ['coder', 'DISPUTE', 'coder-3.md'],
    ['code-reviewer', 'FINDINGS', 'code-reviewer-1.json'],
    ['test-reviewer', 'FINDINGS', 'test-reviewer-4.json'],
    ['skeptic', 'VERDICTS', 'skeptic-10.json'],
  ] as const)(
    'takes the %s’s %s form, copying its file whole at 0400, sha256 and all (answers)',
    async (member, form, file) => {
      const f = folders();
      writeFileSync(join(f.channel, file), '{"a": 1}\n');
      const taken = await take(member, `I wrote it.\n${form}: /channel/${file}\n`, f);
      const copy = join(f.record, 'answers', file);
      expect(taken).toEqual({
        kind: 'file',
        form,
        copy,
        sha256: createHash('sha256').update('{"a": 1}\n').digest('hex'),
      });
      expect([readFileSync(copy, 'utf8'), statSync(copy).mode & 0o777]).toEqual(['{"a": 1}\n', 0o400]);
      expect(statSync(join(f.record, 'answers')).mode & 0o777).toBe(0o700);
    },
  );

  it('takes the coder’s DONE and a BLOCKED reason as given, and refuses DONE from any other member (answers)', async () => {
    const f = folders();
    expect(await take('coder', 'All green.\nDONE', f)).toEqual({ kind: 'done' });
    expect(await take('analyst', 'BLOCKED: no test runner in this repository', f)).toEqual({
      kind: 'blocked',
      reason: 'no test runner in this repository',
    });
    expect(await take('tester', 'DONE', f)).toEqual({
      kind: 'failed',
      reason: 'the last line is no form of the tester: DONE',
    });
    expect(await take('skeptic', 'BLOCKED: x', f)).toEqual({
      kind: 'failed',
      reason: 'the last line is no form of the skeptic: BLOCKED: x',
    });
  });

  it.each([
    [
      'a malformed line',
      'Findings: /channel/code-reviewer-1.json',
      'the last line is no form of the code-reviewer: Findings: /channel/code-reviewer-1.json',
    ],
    [
      'another member’s form',
      'PROFILE: /channel/code-reviewer-1.json',
      'the last line is no form of the code-reviewer: PROFILE: /channel/code-reviewer-1.json',
    ],
    [
      'a path outside /channel',
      'FINDINGS: /director/record/x.json',
      "FINDINGS names /director/record/x.json, not a file the code-reviewer's SDK wrote",
    ],
    [
      'another member’s file',
      'FINDINGS: /channel/coder-1.json',
      "FINDINGS names /channel/coder-1.json, not a file the code-reviewer's SDK wrote",
    ],
    [
      'a folder under /channel',
      'FINDINGS: /channel/round-1/code-reviewer-1.json',
      "FINDINGS names /channel/round-1/code-reviewer-1.json, not a file the code-reviewer's SDK wrote",
    ],
    [
      'no file at the path',
      'FINDINGS: /channel/code-reviewer-9.json',
      'FINDINGS names code-reviewer-9.json, which is not a regular file',
    ],
  ])('fails the session for %s, copying nothing (answers)', async (_case, line, reason) => {
    const f = folders();
    expect(await take('code-reviewer', `x\n${line}`, f)).toEqual({ kind: 'failed', reason });
    expect(readdirSync(join(f.record, 'answers'))).toEqual([]);
  });

  it('fails the session for a link and for a file of 1 MiB and one byte, copying nothing (answers)', async () => {
    const f = folders();
    writeFileSync(join(f.channel, 'target'), '{}');
    symlinkSync(join(f.channel, 'target'), join(f.channel, 'skeptic-1.json'));
    writeFileSync(join(f.channel, 'skeptic-2.json'), Buffer.alloc(ANSWER_MAX_BYTES + 1, 0x20));
    expect(await take('skeptic', 'VERDICTS: /channel/skeptic-1.json', f)).toEqual({
      kind: 'failed',
      reason: 'VERDICTS names skeptic-1.json, which is not a regular file',
    });
    expect(await take('skeptic', 'VERDICTS: /channel/skeptic-2.json', f)).toEqual({
      kind: 'failed',
      reason: 'VERDICTS names skeptic-2.json, which is over 1048576 bytes',
    });
    expect(readdirSync(join(f.record, 'answers'))).toEqual([]);
  });

  it('reads the copy taken at receipt, whatever the named file holds afterwards (answers)', async () => {
    const f = folders();
    writeFileSync(join(f.channel, 'analyst-1.json'), '{"languages": ["javascript"]}');
    const taken = await take('analyst', 'PROFILE: /channel/analyst-1.json', f);
    writeFileSync(join(f.channel, 'analyst-1.json'), '{"languages": ["changed"]}');
    expect(taken.kind === 'file' ? await readAnswer(taken) : taken).toBe('{"languages": ["javascript"]}');
  });

  it('refuses a second answer naming a file it has already copied, writing nothing over the copy (answers)', async () => {
    const f = folders();
    writeFileSync(join(f.channel, 'analyst-1.json'), '{}');
    await take('analyst', 'PROFILE: /channel/analyst-1.json', f);
    writeFileSync(join(f.channel, 'analyst-1.json'), '{"x": 1}');
    await expect(take('analyst', 'PROFILE: /channel/analyst-1.json', f)).rejects.toThrow('EEXIST');
    expect(readFileSync(join(f.record, 'answers', 'analyst-1.json'), 'utf8')).toBe('{}');
  });
});

// R33 (A27's "budget"): the director's consults, one at a time, each awaited until its gather, counted, the 54th
// refused before it is posted.
describe('the director’s consults (coding-team R33, R12; budget)', () => {
  /** A gather of `call` with one answer, as the channel delivers it to the caller. */
  const gather = (call: string, answer: Record<string, unknown>): Delivery =>
    ({
      deliveryId: `g-${call}`,
      traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
      message: {
        id: `m-${call}`,
        conversation: 'c1',
        from: 'asha',
        kind: 'internal',
        text: 'Answers',
        call: { id: call, role: 'gather', context: { from: 'ivy', text: 'task' }, requests: [], answers: [answer] },
      },
    }) as unknown as Delivery;
  function consults(budget?: number) {
    const asked: ConsultRequest[] = [];
    let n = 0;
    const c = new Consults({
      consult: (request) => {
        asked.push(request);
        n += 1;
        return Promise.resolve({ ok: true, value: { call: `call-${String(n)}`, messages: [`q-${String(n)}`] } });
      },
      delivery: 'task-1',
      handles: new Map([
        ['analyst', 'analyst-1'],
        ['skeptic', 'skeptic-1'],
      ]),
      ...(budget === undefined ? {} : { budget }),
    });
    return { c, asked };
  }

  it('asks one member from the run’s delivery and resolves with its answer once its gather arrives (budget)', async () => {
    const { c, asked } = consults();
    const answer = c.ask('analyst', 'Profile the repository.');
    await Promise.resolve();
    expect(
      c.gathered(
        gather('call-1', { from: 'analyst-1', outcome: 'answered', text: 'PROFILE: /channel/analyst-1.json' }),
      ),
    ).toBe(true);
    expect(await answer).toEqual({ outcome: 'answered', text: 'PROFILE: /channel/analyst-1.json' });
    expect(asked).toEqual([{ delivery: 'task-1', requests: [{ to: 'analyst-1', text: 'Profile the repository.' }] }]);
    expect(c.count).toBe(1);
  });

  it('settles a pass, a timeout and a refusal as no answer, with their detail (budget)', async () => {
    const { c, asked } = consults();
    const passed = c.ask('skeptic', 'x');
    await Promise.resolve();
    c.gathered(gather('call-1', { from: 'skeptic-1', outcome: 'passed', reason: 'not mine' }));
    expect(await passed).toEqual({ outcome: 'passed', detail: 'not mine' });
    const timed = c.ask('skeptic', 'y');
    await Promise.resolve();
    c.gathered(gather('call-2', { from: 'skeptic-1', outcome: 'timed_out' }));
    expect(await timed).toEqual({ outcome: 'timed_out', detail: '' });
    expect(asked).toEqual([
      { delivery: 'task-1', requests: [{ to: 'skeptic-1', text: 'x' }] },
      { delivery: 'task-1', requests: [{ to: 'skeptic-1', text: 'y' }] },
    ]);
    const refusedAsked: ConsultRequest[] = [];
    const refused = new Consults({
      consult: (request) => {
        refusedAsked.push(request);
        return Promise.resolve({ ok: false, reason: 'post_budget' });
      },
      delivery: 'task-1',
      handles: new Map([['skeptic', 'skeptic-1']]),
    });
    expect(await refused.ask('skeptic', 'z')).toEqual({ outcome: 'refused', detail: 'post_budget' });
    expect(refusedAsked).toEqual([{ delivery: 'task-1', requests: [{ to: 'skeptic-1', text: 'z' }] }]);
    expect(refused.count).toBe(1);
  });

  it('keeps a gather that arrives before its consult is awaited, and returns false for a delivery that is no gather (budget)', async () => {
    const { c, asked } = consults();
    const early = gather('call-1', { from: 'analyst-1', outcome: 'answered', text: 'BLOCKED: x' });
    const answer = c.ask('analyst', 'x');
    expect(c.gathered(early)).toBe(true);
    expect(await answer).toEqual({ outcome: 'answered', text: 'BLOCKED: x' });
    const plain = { ...early, message: { ...early.message, call: undefined } } as unknown as Delivery;
    expect(c.gathered(plain)).toBe(false);
    expect(asked).toEqual([{ delivery: 'task-1', requests: [{ to: 'analyst-1', text: 'x' }] }]);
  });

  it('refuses the 54th consult before posting it, and a gather not from the member asked (budget)', async () => {
    const { c, asked } = consults();
    for (let i = 1; i <= CONSULT_BUDGET; i += 1) {
      const answer = c.ask('analyst', `q${String(i)}`);
      await Promise.resolve();
      c.gathered(gather(`call-${String(i)}`, { from: 'analyst-1', outcome: 'answered', text: 'DONE' }));
      await answer;
    }
    expect([c.count, asked.length]).toEqual([53, 53]);
    await expect(c.ask('analyst', 'one more')).rejects.toThrow(new ConsultBudgetReached());
    expect([c.count, asked.length, CONSULT_BUDGET_REACHED]).toEqual([53, 53, 'not accepted: consult budget reached']);
    const other = consults();
    const wrong = other.c.ask('analyst', 'x');
    await Promise.resolve();
    expect(() => other.c.gathered(gather('call-1', { from: 'skeptic-1', outcome: 'answered', text: 'x' }))).toThrow(
      'the gather of call call-1 is not one answer from analyst-1',
    );
    void wrong;
  });

  it('throws for a member it has no handle for and for a second consult while one is in flight (budget)', async () => {
    const { c, asked } = consults();
    await expect(c.ask('coder', 'x')).rejects.toThrow('the director has no handle for the member coder');
    expect([asked, c.count]).toEqual([[], 0]);
    void c.ask('analyst', 'x');
    await Promise.resolve();
    await expect(c.ask('skeptic', 'y')).rejects.toThrow('a consult of skeptic while one of analyst-1 is in flight');
    expect(asked).toEqual([{ delivery: 'task-1', requests: [{ to: 'analyst-1', text: 'x' }] }]);
    expect(c.count).toBe(1);
  });
});

// R14's director half (A14, "sessions"; A4's case of a git call while /repo holds a .git, "clone"): the check after
// every model member's session, on the host's real git in a temporary folder.
describe('the check after a member’s session (coding-team R14, sessions)', () => {
  const FILES = {
    '.gitignore': 'node_modules/\n',
    'package.json': '{\n  "scripts": {\n    "test": "node --test"\n  }\n}\n',
    'package-lock.json': '{"lockfileVersion": 3}\n',
    'src/index.js': 'export const a = 1;\n',
    'test/index.test.js': "import 'node:test';\n",
  };
  /** An installed file of 300 bytes, its sha256 in the manifest. */
  const INSTALLED = 'i'.repeat(300);

  async function session(member: string, act: (tree: string) => void) {
    const director = await realDirector(FILES);
    const tree = director.paths.workTree;
    mkdirSync(join(tree, 'node_modules/dep'), { recursive: true });
    writeFileSync(join(tree, 'node_modules/dep/index.js'), INSTALLED);
    writeFileSync(join(tree, 'node_modules/dep/small.js'), 's'.repeat(255));
    const snapshot = takeSnapshot(tree, director.records.installed, await ignoredNow(director.run, director.paths));
    const head = async (): Promise<string> =>
      (await runGit(director.run, director.paths, ['rev-parse', 'HEAD'])).stdout.trim();
    const base = await head();
    director.calls.length = 0;
    act(tree);
    const { deps, logged } = commandDeps(director, []);
    const checked = await checkSession(deps, {
      member,
      step: 'tests',
      testDirs: ['test'],
      protectedPaths: new Map([
        ['package-lock.json', 'an install input'],
        ['package.json', 'a frozen file'],
      ]),
      manifest: snapshot.manifest,
      snapshot,
    });
    return { director, tree, checked, logged, base, after: await head(), snapshot };
  }

  it('a session that leaves /repo/.git after the clone: no git call while it exists, the session restored (clone, sessions)', async () => {
    const s = await session('tester', (tree) => {
      mkdirSync(join(tree, '.git'));
      writeFileSync(join(tree, '.git/config'), '[core]\n');
    });
    expect(s.checked).toEqual({
      kind: 'failed',
      reason: "the tester's session left .git",
      restored: { removed: ['.git'], ignored: 'unchanged' },
    });
    expect(existsSync(join(s.tree, '.git'))).toBe(false);
    // The restore's own calls, the first made after the .git was removed: no status, add or commit before it.
    expect(
      s.director.calls.map((c) =>
        c.argv.find((w) => ['diff', 'reset', 'clean', 'status', 'chown', 'rev-parse'].includes(w)),
      ),
    ).toEqual(['diff', 'status', 'diff', 'reset', 'clean', 'status', 'chown', 'rev-parse']);
    expect(s.after).toBe(s.base);
    expect(s.logged.at(-1)).toEqual([
      'director.session_failed',
      { member: 'tester', step: 'tests', reason: "the tester's session left .git" },
    ]);
  });

  it('restores a nested repository whose filter would write a canary, and a gitfile, never writing the canary (sessions)', async () => {
    const s = await session('coder', (tree) => {
      mkdirSync(join(tree, 'src/sub/.git'), { recursive: true });
      writeFileSync(join(tree, 'src/sub/.git/config'), `[filter "x"]\n\tclean = touch ${join(tree, 'canary')}\n`);
      writeFileSync(join(tree, 'src/sub/a.js'), 'x');
      writeFileSync(join(tree, 'src/.git'), 'gitdir: /director/git\n');
    });
    expect(s.checked).toEqual({
      kind: 'failed',
      reason: "the coder's session left src/.git, src/sub/.git",
      restored: { removed: ['src/.git', 'src/sub/.git'], ignored: 'unchanged' },
    });
    expect(existsSync(join(s.tree, 'canary'))).toBe(false);
    expect(existsSync(join(s.tree, 'src/sub'))).toBe(false);
    expect(existsSync(join(s.tree, 'src/.git'))).toBe(false);
  });

  it('restores a session that changes a path its member may not: a coder in the tests, a tester in the source, a reviewer anywhere (sessions)', async () => {
    const coder = await session('coder', (tree) => {
      writeFileSync(join(tree, 'test/index.test.js'), 'changed');
    });
    expect(coder.checked).toMatchObject({
      kind: 'failed',
      reason: "the coder changed test/index.test.js, inside the profile's test folders",
    });
    expect(readFileSync(join(coder.tree, 'test/index.test.js'), 'utf8')).toBe("import 'node:test';\n");
    const tester = await session('tester', (tree) => {
      writeFileSync(join(tree, 'src/new.js'), 'x');
    });
    expect(tester.checked).toMatchObject({
      kind: 'failed',
      reason: "the tester changed src/new.js, outside the profile's test folders",
    });
    expect(existsSync(join(tester.tree, 'src/new.js'))).toBe(false);
    const reviewer = await session('code-reviewer', (tree) => {
      writeFileSync(join(tree, 'test/x.js'), 'x');
    });
    expect(reviewer.checked).toMatchObject({
      kind: 'failed',
      reason: 'the code-reviewer may change no file, and it changed test/x.js',
    });
  });

  it('restores a session that changes an install input or a frozen file, the test script among them (sessions)', async () => {
    const lock = await session('coder', (tree) => {
      writeFileSync(join(tree, 'package-lock.json'), '{}');
    });
    expect(lock.checked).toMatchObject({
      kind: 'failed',
      reason: 'the coder changed package-lock.json, an install input',
    });
    expect(readFileSync(join(lock.tree, 'package-lock.json'), 'utf8')).toBe('{"lockfileVersion": 3}\n');
    const frozen = await session('coder', (tree) => {
      writeFileSync(join(tree, 'package.json'), '{"scripts": {"test": "true"}}\n');
    });
    expect(frozen.checked).toMatchObject({ kind: 'failed', reason: 'the coder changed package.json, a frozen file' });
    expect(frozen.after).toBe(frozen.base);
  });

  it('restores a session that copies a 300-byte installed file into a source folder, and passes a 255-byte one (sessions)', async () => {
    const copied = await session('coder', (tree) => {
      writeFileSync(join(tree, 'src/vendored.js'), INSTALLED);
    });
    expect(copied.checked).toMatchObject({
      kind: 'failed',
      reason: 'the coder added src/vendored.js, which holds an installed package file',
    });
    expect(existsSync(join(copied.tree, 'src/vendored.js'))).toBe(false);
    const small = await session('coder', (tree) => {
      writeFileSync(join(tree, 'src/small.js'), 's'.repeat(255));
    });
    expect(small.checked).toMatchObject({ kind: 'committed', changed: ['src/small.js'] });
  });

  it('commits a passing session once, naming the member and the step, the ignored paths made equal to the snapshot (sessions)', async () => {
    const s = await session('tester', (tree) => {
      writeFileSync(join(tree, 'test/sum.test.js'), 'new test');
      writeFileSync(join(tree, 'node_modules/dep/index.js'), 'changed inside the snapshot');
    });
    expect(s.checked).toEqual({ kind: 'committed', commit: s.after, changed: ['test/sum.test.js'] });
    expect(s.after).not.toBe(s.base);
    const log = plainGit(s.director.root);
    expect(
      log(
        s.director.root,
        `--git-dir=${s.director.paths.gitDir}`,
        'log',
        '--format=%s%x09%an <%ae>',
        `${s.base}..HEAD`,
      ),
    ).toBe('tester: tests\tasha coding team <coding-team@asha.invalid>\n');
    expect(readFileSync(join(s.tree, 'node_modules/dep/index.js'), 'utf8')).toBe(INSTALLED);
    expect(listManifest(s.tree, ['node_modules']).sha256).toBe(s.snapshot.manifest.sha256);
    expect(
      s.director.calls.map((c) =>
        c.argv.find((w) => ['status', 'add', 'ls-files', 'commit', 'rev-parse', 'chown'].includes(w)),
      ),
    ).toEqual(['status', 'status', 'add', 'ls-files', 'commit', 'rev-parse', 'chown', 'rev-parse']);
    expect(s.director.calls.at(-2)?.argv).toEqual(['chown', '-R', '1001:1001', s.tree]);
    expect(s.logged.at(-1)).toEqual([
      'director.session',
      { member: 'tester', step: 'tests', changed: ['test/sum.test.js'], commit: s.after },
    ]);
  });

  it('restores a session whose index holds a gitlink after the add, committing nothing (sessions)', async () => {
    const director = await realDirector(FILES);
    const tree = director.paths.workTree;
    writeFileSync(join(tree, 'src/b.js'), 'b');
    const { deps } = commandDeps(director, []);
    const run: Run = (call) =>
      call.argv.includes('ls-files')
        ? Promise.resolve({ code: 0, stdout: `160000 ${'a'.repeat(40)} 0\tsrc/lib\0`, stderr: '' })
        : director.run(call);
    const checked = await checkSession(
      { ...deps, run },
      {
        member: 'coder',
        step: 'code',
        testDirs: ['test'],
        protectedPaths: new Map(),
        manifest: NO_SNAPSHOT.manifest,
        snapshot: NO_SNAPSHOT,
      },
    );
    expect(checked).toEqual({
      kind: 'failed',
      reason: "the coder's session left gitlinks src/lib",
      restored: { removed: [], ignored: 'unchanged' },
    });
    expect(existsSync(join(tree, 'src/b.js'))).toBe(false);
    expect(director.calls.some((c) => c.argv.includes('commit'))).toBe(false);
  });

  it('makes no commit for a session that changed nothing, and ends over 2 GiB on an injected bound (sessions)', async () => {
    const none = await session('skeptic', () => undefined);
    expect(none.checked).toEqual({ kind: 'committed', commit: null, changed: [] });
    expect(none.after).toBe(none.base);
    const director = await realDirector(FILES);
    const { deps } = commandDeps(director, [], { workspaceMaxBytes: 10 });
    expect(
      await checkSession(deps, {
        member: 'coder',
        step: 'code',
        testDirs: ['test'],
        protectedPaths: new Map(),
        manifest: NO_SNAPSHOT.manifest,
        snapshot: NO_SNAPSHOT,
      }),
    ).toEqual({ kind: 'over-size' });
    expect(director.calls).toEqual([]);
  });
});

describe("git status's changed paths (coding-team R14, sessions)", () => {
  it('names every path, a rename both ways, untracked ones too, each once and sorted', () => {
    expect(changedPaths(['R  new.js', 'old.js', ' M a', '?? b/c', 'D  gone', 'MM a', ''].join('\0'))).toEqual([
      'a',
      'b/c',
      'gone',
      'new.js',
      'old.js',
    ]);
    expect(changedPaths('')).toEqual([]);
  });
});

// R13–R17's run (A16 "order", A17 "result", A27's director half "budget"): the director's protocol over fake ports, so
// the order of its steps and each of R17's lines are asserted without a container.
describe('the director’s run (coding-team R16, R17, R27, R33; order, result, budget)', () => {
  /** A member's scripted answer: a file form's content, DONE, a BLOCKED reason, or a failed session's reason. */
  type Spec = { readonly file: string } | 'DONE' | { readonly blocked: string } | { readonly failed: string };
  type Scripted = Spec | ((text: string) => Spec);
  const FORM: Record<Member, string> = {
    analyst: 'PROFILE',
    tester: 'TESTS',
    coder: 'DISPUTE',
    'code-reviewer': 'FINDINGS',
    'test-reviewer': 'FINDINGS',
    skeptic: 'VERDICTS',
  };
  const PROFILE_DOC = {
    languages: ['javascript'],
    sourceDirs: ['src'],
    testDirs: ['test'],
    rules: ['AGENTS.md'],
    frozen: ['package.json'],
    commands: {
      test: { argv: ['npm', 'test'], timeoutMs: 300_000, evidence: { path: 'package.json', line: 3 } },
      install: null,
      lint: null,
      typecheck: null,
      coverage: null,
    },
  };
  const WITH_LINT = {
    ...PROFILE_DOC,
    commands: {
      ...PROFILE_DOC.commands,
      lint: { argv: ['npm', 'run', 'lint'], timeoutMs: 60_000, evidence: { path: 'package.json', line: 4 } },
    },
  };
  const BASE = 'b'.repeat(40);
  const NONCE = '0'.repeat(32);
  const line = (text: string, key: string): string =>
    text
      .split('\n')
      .find((l) => l.startsWith(`${key}: `))
      ?.slice(key.length + 2) ?? '';
  /** A reviewer's findings.json for the consult `text` asks, with `findings`, answering no file. */
  const findings =
    (make: (round: number) => readonly Record<string, unknown>[] = () => []) =>
    (text: string): Spec => ({
      file: JSON.stringify({
        workflow: line(text, 'workflow'),
        round: Number(line(text, 'round')),
        nonce: line(text, 'nonce'),
        commit: line(text, 'commit'),
        verdict: 'pass',
        counts: { open: { high: 0, medium: 0, low: 0 }, refuted: 0, duplicate: 0 },
        packageChecks: [],
        files: [],
        findings: line(text, 'workflow') === 'code-review' ? make(Number(line(text, 'round'))) : [],
        limitations: [],
      }),
    });
  const finding = (id: string, severity: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    id,
    gate: 'DESIGN',
    severity,
    status: 'open',
    row: '',
    check: '',
    location: 'src/index.js',
    line: 7,
    title: `the title of ${id}`,
    description: 'd',
    evidence: 'e',
    recommendation: 'r',
    outsideDelta: false,
    verification: { status: '', reason: '' },
    ...extra,
  });
  /** The skeptic's verdicts file judging every id its consult names with `verdict`. */
  const verdicts =
    (verdict: string) =>
    (text: string): Spec => ({
      file: JSON.stringify(
        line(text, 'the ids you answer')
          .split(', ')
          .map((f) => ({ finding: f, verdict, reason: 'r' })),
      ),
    });

  interface RigOptions {
    readonly answers?: Partial<Record<Member, Scripted[]>>;
    /** Each command's runs in turn, by key: an exit code, or a whole run; past the list, exit 0. */
    readonly commands?: Partial<Record<string, (number | Partial<CommandRun>)[]>>;
    readonly sessions?: SessionCheck[];
    readonly sized?: boolean;
    readonly copyIn?: CopyInAnswer | RepoRefusal;
    readonly copyOut?: CopyOutAnswer | RepoRefusal;
    readonly bundle?: boolean;
    readonly ask?: (member: Member, text: string) => TakenAnswer | undefined;
    readonly install?: InstallAnswer | RepoRefusal;
    readonly installed?: { readonly changed: boolean; readonly bytes: number };
  }

  /** `value`, or a throw naming `what` when it is absent. */
  function present<T>(value: T | undefined, what: string): T {
    if (value === undefined) throw new Error(`${what} is absent`);
    return value;
  }

  function protocolRig(options: RigOptions = {}) {
    const events: string[] = [];
    /** Every event and every progress status (R27), in the order they came. */
    const timeline: string[] = [];
    const event = (e: string): void => {
      events.push(e);
      timeline.push(e);
    };
    /** Each restore's reason, in order (R32). */
    const reasons: string[] = [];
    const written = new Map<string, string>();
    const asked: [Member, string][] = [];
    const replies: string[] = [];
    const copyOuts: TeamCopyOutRequest[] = [];
    const files = new Map<string, string>();
    const commandRuns = new Map<string, number>();
    const queues: Partial<Record<Member, Scripted[]>> = {
      analyst: [{ file: JSON.stringify(PROFILE_DOC) }],
      tester: [{ file: '["test/sum.test.js"]' }],
      coder: ['DONE'],
      ...Object.fromEntries(Object.entries(options.answers ?? {}).map(([m, a]) => [m, [...a]])),
    };
    const sessions = [...(options.sessions ?? [])];
    let commits = 0;
    let copies = 0;
    const defaults: Partial<Record<Member, Scripted>> = {
      'code-reviewer': findings(),
      'test-reviewer': findings(),
      coder: 'DONE',
      tester: { file: '["test/sum.test.js"]' },
    };
    const take = (member: Member, spec: Spec): TakenAnswer => {
      if (spec === 'DONE') return { kind: 'done' };
      if ('blocked' in spec) return { kind: 'blocked', reason: spec.blocked };
      if ('failed' in spec) return { kind: 'failed', reason: spec.failed };
      copies += 1;
      const copy = `/director/record/answers/${member}-${String(copies)}.json`;
      files.set(copy, spec.file);
      return { kind: 'file', form: FORM[member], copy, sha256: 's' };
    };
    // The test command: green at the baseline, red once the tester's tests are in, green after the coder.
    const commandQueues: Record<string, (number | Partial<CommandRun>)[]> = {
      test: [0, 1],
      ...Object.fromEntries(Object.entries(options.commands ?? {}).map(([k, q]) => [k, [...(q ?? [])]])),
    };
    const ports: DirectorPorts = {
      progress: (step) => {
        timeline.push(`progress ${step}`);
        return Promise.resolve();
      },
      sizeAllowance: () => {
        event('size');
        return Promise.resolve(options.sized ?? true);
      },
      copyIn: () => {
        event('copyIn');
        return Promise.resolve(options.copyIn ?? { ok: true, base: BASE, branch: 'main' });
      },
      clone: (branch) => {
        event(`clone ${branch}`);
        return Promise.resolve();
      },
      ask: (member, text) => {
        event(`ask ${member}`);
        asked.push([member, text]);
        const own = options.ask?.(member, text);
        if (own !== undefined) return Promise.resolve(own);
        const next = queues[member]?.shift() ?? defaults[member];
        if (next === undefined) throw new Error(`the ${member} was asked with no answer scripted: ${text}`);
        return Promise.resolve(take(member, typeof next === 'function' ? next(text) : next));
      },
      read: (copy) => Promise.resolve(present(files.get(copy), copy)),
      evidence: (path, n) =>
        path === 'package.json' && n > 0 ? '"test": "npm test", "lint": "npm run lint"' : undefined,
      ruleFile: (path) => {
        event(`rule ${path}`);
        return Promise.resolve(path === 'AGENTS.md' ? 'Every exported function has a JSDoc comment.\n' : undefined);
      },
      install: (step) => {
        event(`install ${step.manager}`);
        return Promise.resolve(present(options.install, 'the install'));
      },
      installed: () => Promise.resolve(options.installed ?? { changed: false, bytes: 0 }),
      snapshot: () => {
        event('snapshot');
        return Promise.resolve(NO_SNAPSHOT);
      },
      command: (command) => {
        event(`command ${command.key}`);
        const n = commandRuns.get(command.key) ?? 0;
        commandRuns.set(command.key, n + 1);
        const scripted = commandQueues[command.key]?.shift() ?? 0;
        const run = typeof scripted === 'number' ? { exit: scripted } : scripted;
        return Promise.resolve({
          key: command.key,
          exit: 0,
          signal: null,
          boundHit: false,
          failed: false,
          overSize: false,
          output: `${command.key} output`,
          ...run,
        });
      },
      session: (rules) => {
        event(`session ${rules.member} ${rules.step}`);
        const next = sessions.shift();
        if (next !== undefined) return Promise.resolve(next);
        commits += 1;
        return Promise.resolve({ kind: 'committed', commit: `c${String(commits)}`, changed: ['x'] });
      },
      restore: (reason, commit) => {
        reasons.push(reason);
        event(commit === undefined ? 'restore' : `restore ${commit}`);
        return Promise.resolve();
      },
      head: () => Promise.resolve(commits === 0 ? BASE : `c${String(commits)}`),
      diffs: (_commit, previous) =>
        Promise.resolve({ nameStatusZ: '', fromBase: '', fromPrevious: previous === null ? null : '' }),
      nonce: () => NONCE,
      voided: (input) => {
        event(`voided ${input.file}`);
      },
      channel: mkdtempSync(join(tmpdir(), 'ct-protocol-')),
      write: (name, text) => {
        event(`write ${name}`);
        if (written.has(name)) throw new Error(`the record's ${name} is written twice`);
        written.set(name, text);
        return Promise.resolve();
      },
      keepRound: (round, log) => {
        event(`keepRound ${String(round)}`);
        written.set(`rounds/${String(round)}/log.json`, log);
        return Promise.resolve();
      },
      bundle: () => {
        event('bundle');
        return Promise.resolve(options.bundle ?? commits > 0);
      },
      commits: () => {
        event('commits');
        return Promise.resolve(
          Array.from({ length: commits }, (_, i) => ({
            sha: `c${String(i + 1)}`,
            subject: `member: step ${String(i + 1)}`,
          })),
        );
      },
      pack: () => {
        event('pack');
        return Promise.resolve();
      },
      copyOut: (request) => {
        event('copyOut');
        copyOuts.push(request);
        return Promise.resolve(
          options.copyOut ?? {
            ok: true,
            outcome: { kind: 'fast-forwarded', base: BASE, tip: `c${String(commits)}`, commits },
            record: '/runs/coding-team-runs/r1/record',
          },
        );
      },
      reply: (text) => {
        event('reply');
        replies.push(text);
        return Promise.resolve();
      },
    };
    return { ports, events, timeline, reasons, written, asked, replies, copyOuts, files };
  }

  /** Runs the task and gives the result line the director sent with its copy-out. */
  async function resultOf(options: RigOptions = {}) {
    const rig = protocolRig(options);
    await runDirector('Make sum([]) return 0.', rig.ports);
    return { ...rig, result: rig.copyOuts[0]?.result };
  }

  it('runs the build notes’ order, sizing the allowance before any consult, and converges (order, budget)', async () => {
    const rig = await resultOf();
    expect(rig.events).toEqual([
      'write task.txt',
      'size',
      'copyIn',
      'clone main',
      'ask analyst',
      'write profile.json',
      'snapshot',
      'write install/manifest.json',
      'rule AGENTS.md',
      'write rules/1.txt',
      'write rules/index.json',
      'command test',
      'ask tester',
      'session tester tests',
      'write sessions/001-tester.json',
      'command test',
      'ask coder',
      'session coder code',
      'write sessions/002-coder.json',
      'command test',
      'rule AGENTS.md',
      'command test',
      'ask code-reviewer',
      'ask test-reviewer',
      'keepRound 1',
      'command test',
      'write result.txt',
      'bundle',
      'commits',
      'pack',
      'copyOut',
      'reply',
    ]);
    expect(rig.copyOuts).toEqual([{ bundle: true, result: 'accepted: converged', record: '/result/record.tar' }]);
    expect(rig.written.get('result.txt')).toBe('accepted: converged\n');
    expect(rig.written.get('task.txt')).toBe('Make sum([]) return 0.');
    expect(JSON.parse(present(rig.written.get('rules/index.json'), 'the index'))).toEqual([
      { n: 1, path: 'AGENTS.md', kept: true },
    ]);
    expect(rig.written.get('install/manifest.json')).toBe(`${JSON.stringify(NO_SNAPSHOT.manifest)}\n`);
    expect(rig.replies).toEqual([
      [
        'accepted: converged',
        '',
        'Commits made:',
        '- c1 member: step 1',
        '- c2 member: step 2',
        '',
        `Fast-forwarded the branch from ${BASE} to c2 (2 commits).`,
        `Review these commits before you run anything in the folder; \`git reset --keep ${BASE}\` undoes them.`,
        '',
        'Findings listed: none.',
        '',
        'The report: /runs/coding-team-runs/r1/record/report.html',
      ].join('\n'),
    ]);
    expect(rig.asked[1]).toEqual([
      'tester',
      [
        'Write tests for the task. The task:',
        'Make sum([]) return 0.',
        '',
        'the source folders: src',
        'the test folders: test',
        'the test command: npm test',
      ].join('\n'),
    ]);
    expect(rig.asked.find(([m]) => m === 'test-reviewer')?.[1]).toContain("the tester's new tests: test/sum.test.js");
  });

  /** The events from the result line on, as every run that reached the clone ends (R16, R21). */
  const DELIVERY = ['write result.txt', 'bundle', 'commits', 'pack', 'copyOut', 'reply'];

  it('replies with the result line alone when the allowance cannot be sized, before any copy-in (order, budget)', async () => {
    const rig = await resultOf({ sized: false });
    expect(rig.events).toEqual(['write task.txt', 'size', 'reply']);
    expect(rig.replies).toEqual(['not accepted: the post budget could not be raised']);
    expect(rig.copyOuts).toEqual([]);
  });

  it('replies with a refused copy-in’s reason and detail, cloning nothing (order)', async () => {
    const rig = await resultOf({
      copyIn: { ok: false, reason: 'not accepted: the folder has changed', detail: 'README.md' },
    });
    expect(rig.events).toEqual(['write task.txt', 'size', 'copyIn', 'reply']);
    expect(rig.replies).toEqual(['not accepted: the folder has changed\nREADME.md']);
  });

  it('ends `no test procedure found` after a second refused profile, re-asking once with why, and still copies out (result)', async () => {
    const rig = await resultOf({ answers: { analyst: [{ file: '{' }, { file: '[]' }] } });
    expect(rig.result).toBe('not accepted: no test procedure found');
    expect(rig.asked.map(([m]) => m)).toEqual(['analyst', 'analyst']);
    expect(rig.asked[1]?.[1]).toMatch(
      /^Profile the repository in \/repo\.\n\nYour previous answer was refused: .+\. Answer again\.$/u,
    );
    expect(rig.events).toEqual([
      'write task.txt',
      'size',
      'copyIn',
      'clone main',
      'ask analyst',
      'ask analyst',
      ...DELIVERY,
    ]);
    expect(rig.copyOuts).toEqual([
      { bundle: false, result: 'not accepted: no test procedure found', record: '/result/record.tar' },
    ]);
    expect(rig.replies[0]?.split('\n').slice(0, 3)).toEqual([
      'not accepted: no test procedure found',
      '',
      'Commits made: none.',
    ]);
  });

  it('ends `analyst failed twice` when neither session gave a form, and cuts a BLOCKED reason at 200 characters (result)', async () => {
    const twice = await resultOf({ answers: { analyst: [{ failed: 'no last line' }, { failed: 'no last line' }] } });
    expect(twice.result).toBe('not accepted: analyst failed twice');
    const blocked = await resultOf({ answers: { analyst: [{ blocked: 'r'.repeat(250) }] } });
    expect(blocked.result).toBe(`not accepted: blocked: analyst: ${'r'.repeat(200)}`);
    expect(blocked.asked).toHaveLength(1);
  });

  it('asks the tester once more when its new tests pass on the base, then ends `the new tests pass before the change` (order, result)', async () => {
    const rig = await resultOf({ commands: { test: [0, 0, 0] } });
    expect(rig.result).toBe('not accepted: the new tests pass before the change');
    expect(rig.asked.map(([m]) => m)).toEqual(['analyst', 'tester', 'tester']);
    expect(rig.asked[2]?.[1].split('\n').slice(-2)).toEqual([
      '',
      'The new tests pass before the change: write tests the task’s change must make pass.',
    ]);
    expect(rig.events.filter((e) => e === 'command test')).toHaveLength(3);
  });

  // A30's diagnostic pass (2026-11-29, coverage repeat 1): "raise coverage without changing src/" asks for tests that
  // pass on the code as it is, and R16's step 2 ended the run `the new tests pass before the change`. A tester whose
  // task changes no source says so with its reason (R16, amended 2026-11-29): step 2's check is skipped and noted, and while the
  // tests are green no coder session is asked.
  it('takes a tests-only answer: notes its reason, skips the failing check, and asks no coder while the tests are green (order, result)', async () => {
    const answer = JSON.stringify({
      tests: ['test/more.test.js'],
      testsOnly: 'the task raises coverage and changes no source',
    });
    const rig = await resultOf({ answers: { tester: [{ file: answer }] }, commands: { test: [0, 0] } });
    expect(rig.result).toBe('accepted: converged');
    expect(rig.written.get('notes/tests-only.txt')).toBe(
      'tests only: the task raises coverage and changes no source\n',
    );
    expect(rig.asked.map(([m]) => m).filter((m) => m === 'tester' || m === 'coder')).toEqual(['tester']);
    expect(rig.asked.find(([m]) => m === 'test-reviewer')?.[1]).toContain(
      "the tester's new tests: test/more.test.js (tests only: the task raises coverage and changes no source)",
    );
  });

  it('runs the coder after a tests-only answer whose tests are red, as for any other (order)', async () => {
    const answer = JSON.stringify({ tests: ['test/more.test.js'], testsOnly: 'coverage only' });
    const rig = await resultOf({ answers: { tester: [{ file: answer }] }, commands: { test: [0, 1, 0] } });
    expect(rig.asked.filter(([m]) => m === 'coder')).toHaveLength(1);
  });

  it.each([
    [JSON.stringify({ tests: ['t.js'], testsOnly: '' }), "the TESTS file's testsOnly is not a reason"],
    [
      JSON.stringify({ tests: 't.js', testsOnly: 'x' }),
      'the TESTS file is not a JSON list of paths, or {tests, testsOnly}',
    ],
    [
      JSON.stringify({ tests: ['t.js'], testsOnly: 'x', more: 1 }),
      'the TESTS file is not a JSON list of paths, or {tests, testsOnly}',
    ],
  ])('refuses a tests-only answer that is not {tests, testsOnly}: %s', async (file, reason) => {
    const rig = await resultOf({ answers: { tester: [{ file }, { file }] }, commands: { test: [0] } });
    expect(rig.result).toBe('not accepted: tester failed twice');
    expect(rig.asked[2]?.[1]).toContain(reason);
  });

  it('notes `no new tests`, runs no failing check, and tells the coder and the test reviewer so (order, result)', async () => {
    const rig = await resultOf({ answers: { tester: [{ file: '[]' }] }, commands: { test: [0] } });
    expect(rig.result).toBe('accepted: converged');
    expect(rig.written.get('notes/no-new-tests.txt')).toBe('no new tests\n');
    expect(rig.asked.find(([m]) => m === 'coder')?.[1]).toContain("the tester's new tests: none");
    expect(rig.asked.find(([m]) => m === 'test-reviewer')?.[1]).toContain("the tester's new tests: no new tests");
  });

  it('ends after five coder sessions that leave the tests red, giving each the exit and output (order, result)', async () => {
    const rig = await resultOf({ commands: { test: [0, 1, 1, 1, 1, 1, 1] } });
    expect(rig.result).toBe('not accepted: the coder did not make the tests pass in 5 sessions');
    expect(rig.asked.filter(([m]) => m === 'coder')).toHaveLength(5);
    expect(
      rig.asked
        .filter(([m]) => m === 'coder')[1]?.[1]
        .split('\n')
        .slice(-2),
    ).toEqual(['The test command exited 1:', 'test output']);
  });

  it('ends `coder failed twice` after a failed session and its re-ask, restoring each (order, result)', async () => {
    const rig = await resultOf({ answers: { coder: [{ failed: 'no form' }, { failed: 'no form' }] } });
    expect(rig.result).toBe('not accepted: coder failed twice');
    expect(rig.events.filter((e) => e === 'restore')).toEqual(['restore', 'restore']);
    expect(rig.reasons).toEqual(["the coder's session failed: no form", "the coder's session failed: no form"]);
    expect(
      rig.asked
        .filter(([m]) => m === 'coder')[1]?.[1]
        .split('\n')
        .slice(-2),
    ).toEqual(['', 'Your previous answer was refused: no form. Answer again.']);
  });

  it('counts a coder’s re-ask among its five sessions, and re-asks a coder whose session changed a test (order)', async () => {
    const restored = { removed: [], ignored: 'unchanged' } as const;
    const stray = "the coder changed test/sum.test.js, inside the profile's test folders";
    const rig = await resultOf({
      sessions: [
        { kind: 'committed', commit: 'c1', changed: ['test/sum.test.js'] },
        { kind: 'failed', reason: stray, restored },
      ],
      commands: { test: [0, 1, 1, 1, 1, 1] },
    });
    expect(rig.result).toBe('not accepted: the coder did not make the tests pass in 5 sessions');
    const coder = rig.asked.filter(([m]) => m === 'coder').map(([, t]) => t.split('\n').at(-1));
    expect(coder).toHaveLength(5);
    expect(coder[1]).toBe(`Your previous answer was refused: ${stray}. Answer again.`);
  });

  it('sends a dispute to the skeptic and, agreed, has the tester repair the test (order)', async () => {
    const rig = await resultOf({
      answers: { coder: [{ file: 'the test expects 1' }, 'DONE'], skeptic: [verdicts('agreed')] },
    });
    expect(rig.result).toBe('accepted: converged');
    expect(rig.asked.find(([m]) => m === 'skeptic')?.[1]).toBe(
      ["the coder's dispute: dispute-1", 'the ids you answer: dispute-1', 'The dispute:', 'the test expects 1'].join(
        '\n',
      ),
    );
    expect(rig.events.filter((e) => e.startsWith('session '))).toEqual([
      'session tester tests',
      'session coder code',
      'session tester repair',
    ]);
  });

  it('ends on the first profiled command not green at the last full run, a killed one as exit 137 (result)', async () => {
    const profile = { file: JSON.stringify(WITH_LINT) };
    const red = await resultOf({ answers: { analyst: [profile] }, commands: { lint: [0, 0, 3] } });
    expect(red.result).toBe('not accepted: lint failed at the end (exit 3)');
    const killed = await resultOf({
      answers: { analyst: [profile] },
      commands: { lint: [0, 0, { exit: null, signal: 'SIGKILL', boundHit: true }] },
    });
    expect(killed.result).toBe('not accepted: lint failed at the end (exit 137)');
  });

  it('posts a progress status before each step: the copy-in, each consult, each command, each restore and the copy-out (budget)', async () => {
    const rig = await resultOf({
      // The tester's first session gives no form: it is restored, then asked again (R16).
      answers: { tester: [{ failed: 'no form' }, { file: '["test/sum.test.js"]' }] },
    });
    // Each step's own event comes straight after its status: the daemon's wait restarts as each step starts (R27).
    const steps: [RegExp, (e: string) => string][] = [
      [/^copyIn$/, () => 'copy-in'],
      [/^ask /, (e) => `consult ${e.slice('ask '.length)}`],
      [/^command /, (e) => e],
      [/^restore/, () => 'restore'],
      [/^bundle$/, () => 'copy-out'],
    ];
    const checked = rig.timeline.flatMap((e, i) => {
      const step = steps.find(([pattern]) => pattern.test(e));
      return step === undefined ? [] : [[e, rig.timeline[i - 1]]];
    });
    expect(checked.length).toBeGreaterThan(8);
    expect(checked).toEqual(
      checked.map(([e]) => [
        e,
        `progress ${present(
          steps.find(([p]) => p.test(present(e, 'e'))),
          'step',
        )[1](present(e, 'e'))}`,
      ]),
    );
    expect(rig.timeline.filter((e) => e.startsWith('progress ')).slice(0, 3)).toEqual([
      'progress copy-in',
      'progress consult analyst',
      'progress command test',
    ]);
    expect(rig.timeline).toContain('progress restore');
    expect(rig.timeline.at(-6)).toBe('progress copy-out');
  });

  it('ends the 54th consult `consult budget reached` (budget)', async () => {
    const spent = await resultOf({
      ask: (member) => {
        if (member === 'coder') throw new ConsultBudgetReached();
        return undefined;
      },
    });
    expect(spent.result).toBe('not accepted: consult budget reached');
    expect(spent.copyOuts).toHaveLength(1);
  });

  it('records `baseline red` and skips the failing check when the base’s tests are red (order)', async () => {
    const rig = await resultOf({ commands: { test: [1] } });
    expect(rig.written.get('notes/baseline-red.txt')).toBe('baseline red\n');
    expect(rig.events.slice(12, 17)).toEqual([
      'ask tester',
      'session tester tests',
      'write sessions/001-tester.json',
      'write notes/baseline-red.txt',
      'ask coder',
    ]);
    expect(rig.result).toBe('accepted: converged');
  });

  it('re-asks a tester whose session R14 failed, with why, the tree restored by the check (order)', async () => {
    const restored = { removed: [], ignored: 'unchanged' } as const;
    const rig = await resultOf({
      sessions: [
        { kind: 'failed', reason: "the tester changed src/sum.js, outside the profile's test folders", restored },
      ],
    });
    expect(rig.asked.filter(([m]) => m === 'tester').map(([, t]) => t.split('\n').at(-1))).toEqual([
      'the test command: npm test',
      "Your previous answer was refused: the tester changed src/sum.js, outside the profile's test folders. Answer again.",
    ]);
    expect(JSON.parse(present(rig.written.get('sessions/001-tester.json'), 'the record'))).toEqual({
      member: 'tester',
      step: 'tests',
      kind: 'failed',
      reason: "the tester changed src/sum.js, outside the profile's test folders",
      restored,
    });
    expect(rig.result).toBe('accepted: converged');
  });

  it('refuses a third dispute without asking the skeptic (order)', async () => {
    const dispute = { file: 'the test is wrong' };
    const rig = await resultOf({
      answers: { coder: [dispute, dispute, dispute, 'DONE'], skeptic: [verdicts('refused'), verdicts('refused')] },
      commands: { test: [0, 1, 1, 1, 1] },
    });
    expect(rig.asked.filter(([m]) => m === 'skeptic')).toHaveLength(2);
    expect(
      rig.asked
        .filter(([m]) => m === 'coder')[3]?.[1]
        .split('\n')
        .slice(-4),
    ).toEqual([
      '',
      'Your dispute was refused: a run raises at most 2 disputes.',
      'The test command exited 1:',
      'test output',
    ]);
    expect(rig.result).toBe('accepted: converged');
  });

  it('converges with a confirmed low listed in the reply, with its file and line (result)', async () => {
    const rig = await resultOf({
      answers: {
        'code-reviewer': [findings(() => [finding('R1-DESIGN-001', 'low', { row: 'src/index.js' })])],
        skeptic: [verdicts('confirmed')],
      },
    });
    expect(rig.result).toBe('accepted: converged with 1 lows listed');
    expect(rig.replies[0]?.split('\n').slice(-4)).toEqual([
      'Findings listed:',
      '- low src/index.js:7: the title of R1-DESIGN-001',
      '',
      'The report: /runs/coding-team-runs/r1/record/report.html',
    ]);
  });

  it('ends `1 highs open at round 3` for a confirmed high no fix session mends, after the last check (result)', async () => {
    const judged = (text: string): Spec =>
      verdicts(text.startsWith("round 3's last check") ? 'not fixed' : 'confirmed')(text);
    const rig = await resultOf({
      answers: {
        'code-reviewer': [1, 2, 3].map(() => findings(() => [finding('R1-DESIGN-001', 'high')])),
        skeptic: [judged, judged, judged, judged],
        coder: ['DONE', { failed: 'no form' }, { failed: 'no form' }, { failed: 'no form' }],
      },
    });
    expect(rig.result).toBe('not accepted: 1 highs open at round 3');
    expect(rig.asked.filter(([m]) => m === 'skeptic').map(([, t]) => t.split('\n')[0])).toEqual([
      "a round's findings: round 1",
      "a round's findings: round 2",
      "a round's findings: round 3",
      "round 3's last check: round 3",
    ]);
  });

  // The harness task of 2026-11-30 (run dabdf6de): the task said "Change nothing else", and a fix session, given only
  // the findings, rewrote the plan's Status and Context to answer a review's docs finding. A fix session is given the
  // user's task beside its findings, so it can leave a finding the task forbids it to fix open (the briefs' rule).
  it("gives each fix session the user's task beside its findings (R20)", async () => {
    const judged = (text: string): Spec =>
      verdicts(text.startsWith("round 3's last check") ? 'not fixed' : 'confirmed')(text);
    const rig = await resultOf({
      answers: {
        'code-reviewer': [1, 2, 3].map(() => findings(() => [finding('R1-DESIGN-001', 'high')])),
        skeptic: [judged, judged, judged, judged],
        coder: ['DONE', { failed: 'no form' }, { failed: 'no form' }, { failed: 'no form' }],
      },
    });
    const fixes = rig.asked.filter(([m, t]) => m === 'coder' && t.startsWith('Fix these findings'));
    expect(fixes.map(([, t]) => t.replace(/: \S+\/round-(\d)\/$/mu, ': <channel>/round-$1/'))).toEqual(
      [1, 2, 3].map((round) =>
        [
          `Fix these findings of round ${String(round)} in src/index.js: code-review/R1-DESIGN-001`,
          `the round's folder: <channel>/round-${String(round)}/`,
          "the reviews' answers: findings-code-review.json, findings-unit-tests-review.json",
          '',
          'The task:',
          'Make sum([]) return 0.',
          '',
          'the source folders: src',
          'the test folders: test',
          'the test command: npm test',
        ].join('\n'),
      ),
    );
  });

  // The short unit-test review of 2026-11-30 (R1-COV-001): a fix session that leaves the test command red is undone
  // to the commit before it, named, and the round goes on as if that session had not run (R20).
  it('restores a fix session that leaves the tests red, naming it, and the run goes on (R20)', async () => {
    const rig = await resultOf({
      answers: {
        'code-reviewer': [findings(() => [finding('R1-DESIGN-001', 'high')])],
        skeptic: [verdicts('confirmed')],
        coder: ['DONE', 'DONE'],
      },
      commands: { test: [0, 1, 0, 0, 1] },
    });
    expect(rig.reasons).toEqual(['the fix session fix R1-DESIGN-001 left the tests red']);
    const fixAt = rig.events.indexOf('session coder fix R1-DESIGN-001');
    expect([rig.result, rig.events.slice(fixAt, fixAt + 6)]).toEqual([
      'accepted: converged',
      [
        'session coder fix R1-DESIGN-001',
        'write sessions/003-coder.json',
        'command test',
        'restore c2',
        'command test',
        'ask code-reviewer',
      ],
    ]);
  });

  // R1-COV-001's other two lines: a fix session that ends the run (a BLOCKED answer) or meets the consult budget
  // ends the run with that result, restoring nothing.
  it('ends the run from inside a fix session: BLOCKED, or the consult budget (R20, budget)', async () => {
    const review = {
      'code-reviewer': [findings(() => [finding('R1-DESIGN-001', 'high')])],
      skeptic: [verdicts('confirmed')],
    };
    const blocked = await resultOf({ answers: { ...review, coder: ['DONE', { blocked: 'the task forbids it' }] } });
    const spent = await resultOf({
      answers: review,
      ask: (member, text) => {
        if (member === 'coder' && text.startsWith('Fix these findings')) throw new ConsultBudgetReached();
        return undefined;
      },
    });
    expect([blocked.result, blocked.reasons, spent.result, spent.reasons, spent.copyOuts.length]).toEqual([
      'not accepted: blocked: coder: the task forbids it',
      [],
      'not accepted: consult budget reached',
      [],
      1,
    ]);
  });

  it('bounds the workspace at 16 GiB (the owner, 2026-11-28: the harness’s own tree passed 2 GiB)', () => {
    expect(WORKSPACE_MAX_BYTES).toBe(17_179_869_184);
  });

  it('ends `workspace over 16 GiB` when a command leaves the tree over the bound, and still copies out (result)', async () => {
    const rig = await resultOf({ commands: { test: [{ exit: 0, overSize: true }] } });
    expect(rig.result).toBe('not accepted: workspace over 16 GiB');
    expect(rig.events.slice(-7)).toEqual(['command test', ...DELIVERY]);
  });

  it('replies with a refused copy-out’s line in place of the director’s, its record named (result)', async () => {
    const rig = await resultOf({
      copyOut: { ok: false, reason: 'the result holds installed package files', detail: 'x.js', record: '/h/record' },
    });
    expect(rig.copyOuts[0]?.result).toBe('accepted: converged');
    expect(rig.replies[0]?.split('\n')[0]).toBe(
      'not accepted: copy-out refused: the result holds installed package files',
    );
    expect(rig.replies[0]?.split('\n').at(-1)).toBe('The report: /h/record/report.html');
  });

  it('ends `capped at round 3` with an open medium and no high, lists it in the reply, and runs the last full run (result)', async () => {
    // Each round's code review answers for src/index.js, so its medium replaces the round before's (R20).
    const answered = {
      file: 'src/index.js',
      checks: ['STATIC', 'COVERAGE', 'DESIGN', 'SECURITY', 'DOCS', 'RELIABILITY'].map((gate) => ({
        gate,
        status: 'pass',
      })),
    };
    const medium =
      () =>
      (text: string): Spec => {
        const spec = findings(() => [finding('R1-DESIGN-002', 'medium', { row: 'src/index.js' })])(text);
        if (typeof spec !== 'object' || !('file' in spec)) throw new Error('the findings helper gave no file');
        return { file: JSON.stringify({ ...(JSON.parse(spec.file) as object), files: [answered] }) };
      };
    const rig = await resultOf({
      answers: {
        'code-reviewer': [medium(), medium(), medium()],
        skeptic: [verdicts('confirmed'), verdicts('confirmed'), verdicts('confirmed')],
        coder: ['DONE', { failed: 'no form' }, { failed: 'no form' }, { failed: 'no form' }],
      },
    });
    expect(rig.result).toBe('accepted: capped at round 3 with 1 mediums and 0 lows listed');
    expect(rig.written.get('result.txt')).toBe('accepted: capped at round 3 with 1 mediums and 0 lows listed\n');
    // No high is open, so round 3 has no last check: the skeptic judges each round's findings alone.
    expect(rig.asked.filter(([m]) => m === 'skeptic').map(([, t]) => t.split('\n')[0])).toEqual([
      "a round's findings: round 1",
      "a round's findings: round 2",
      "a round's findings: round 3",
    ]);
    expect(rig.events.filter((e) => e.startsWith('keepRound'))).toEqual(['keepRound 1', 'keepRound 2', 'keepRound 3']);
    // The last full run follows a capped result, as it does a converged one (R17).
    expect(rig.events.slice(-7)).toEqual(['command test', ...DELIVERY]);
    expect(rig.replies[0]?.split('\n').slice(-4)).toEqual([
      'Findings listed:',
      '- medium src/index.js:7: the title of R1-DESIGN-002',
      '',
      'The report: /runs/coding-team-runs/r1/record/report.html',
    ]);
  });

  it('ends `round 1 incomplete` when a review is refused twice, with no fix session or last full run (result)', async () => {
    const rig = await resultOf({ answers: { 'code-reviewer': [{ file: '{' }, { file: '{' }] } });
    expect(rig.result).toBe('not accepted: round 1 incomplete');
    expect(rig.asked.filter(([m]) => m === 'code-reviewer')).toHaveLength(2);
    expect(rig.asked.filter(([m]) => m === 'skeptic')).toEqual([]);
    // The refused review ends the round: the test reviewer is not asked, and the round is kept (R19).
    expect(rig.events.slice(-10)).toEqual([
      'command test',
      'ask code-reviewer',
      'ask code-reviewer',
      'keepRound 1',
      ...DELIVERY,
    ]);
    expect(rig.asked.filter(([m]) => m === 'test-reviewer')).toEqual([]);
    expect(rig.copyOuts).toEqual([
      { bundle: true, result: 'not accepted: round 1 incomplete', record: '/result/record.tar' },
    ]);
  });

  describe('the install’s result lines (R36)', () => {
    const INSTALL_PROFILE = {
      ...PROFILE_DOC,
      commands: {
        ...PROFILE_DOC.commands,
        install: {
          manager: 'npm',
          inputs: ['package.json', 'package-lock.json'],
          timeoutMs: 600_000,
          evidence: { path: 'package.json', line: 2 },
        },
      },
    };
    const stage = (exit: number | null) => ({ exit, ms: 1_200, output: 'npm output', boundHit: exit === null });
    const withInstall = (install: InstallAnswer | RepoRefusal, installed?: { changed: boolean; bytes: number }) =>
      resultOf({ answers: { analyst: [{ file: JSON.stringify(INSTALL_PROFILE) }] }, install, installed });
    /** The events from the profile to the end of a run the install ended. */
    const ENDED = ['write profile.json', 'install npm', 'write install/fetch.json'];

    it('ends `install failed` on a fetch that exits 1, with no build, recording the fetch alone (result)', async () => {
      const rig = await withInstall({ fetch: stage(1), build: null });
      expect(rig.result).toBe('not accepted: install failed');
      expect(rig.events.slice(-9)).toEqual([...ENDED, ...DELIVERY]);
      expect(rig.written.get('install/fetch.json')).toBe(`${JSON.stringify(stage(1))}\n`);
      expect(rig.written.has('install/build.json')).toBe(false);
      expect(rig.events).not.toContain('command test');
    });

    // The daemon's refusal of the install (R36: an input no regular file by lstat, such as a link named
    // package-lock.json) is the run's install failed, the refusal kept in the record (Answered 42).
    it('ends `install failed` on the route’s refusal, recording the refusal and no stage (result)', async () => {
      const refusal = { ok: false, reason: 'package-lock.json is not a regular file', detail: '' } as const;
      const rig = await withInstall(refusal);
      expect(rig.result).toBe('not accepted: install failed');
      expect(rig.events.slice(-9)).toEqual([
        'write profile.json',
        'install npm',
        'write install/refused.json',
        ...DELIVERY,
      ]);
      expect(rig.written.get('install/refused.json')).toBe(
        `${JSON.stringify({ reason: 'package-lock.json is not a regular file', detail: '' })}\n`,
      );
      expect(rig.written.has('install/fetch.json')).toBe(false);
      expect(rig.events).not.toContain('snapshot');
    });

    it('ends `install failed` on a build that exits 1, or a fetch past its bound, recording each stage (result)', async () => {
      const build = await withInstall({ fetch: stage(0), build: stage(1) });
      expect(build.result).toBe('not accepted: install failed');
      expect(build.written.get('install/build.json')).toBe(`${JSON.stringify(stage(1))}\n`);
      expect(build.events.slice(-10)).toEqual([...ENDED, 'write install/build.json', ...DELIVERY]);
      const bound = await withInstall({ fetch: stage(null), build: null });
      expect(bound.result).toBe('not accepted: install failed');
    });

    it('ends `install wrote outside ignored paths` when git status shows a change after it (result)', async () => {
      const rig = await withInstall({ fetch: stage(0), build: stage(0) }, { changed: true, bytes: 10 });
      expect(rig.result).toBe('not accepted: install wrote outside ignored paths');
      expect(rig.events).not.toContain('snapshot');
    });

    it('ends `installed files over 1 GiB` one byte past the bound, and goes on at the bound (result, order)', async () => {
      const over = await withInstall({ fetch: stage(0), build: stage(0) }, { changed: false, bytes: 1_073_741_825 });
      expect(over.result).toBe('not accepted: installed files over 1 GiB');
      expect(over.events).not.toContain('snapshot');
      const at = await withInstall({ fetch: stage(0), build: stage(0) }, { changed: false, bytes: 1_073_741_824 });
      expect(at.result).toBe('accepted: converged');
      // The install, then its snapshot and manifest, all before the baseline's first command (R36).
      const from = at.events.indexOf('write profile.json');
      expect(at.events.slice(from, from + 7)).toEqual([
        'write profile.json',
        'install npm',
        'write install/fetch.json',
        'write install/build.json',
        'snapshot',
        'write install/manifest.json',
        'rule AGENTS.md',
      ]);
      expect(at.events.indexOf('command test')).toBeGreaterThan(at.events.indexOf('write install/manifest.json'));
    });

    it('posts its progress before the install (budget)', async () => {
      const late = {
        ...INSTALL_PROFILE,
        commands: {
          ...INSTALL_PROFILE.commands,
          install: { ...INSTALL_PROFILE.commands.install, timeoutMs: 1_800_000 },
        },
      };
      const rig = await resultOf({
        answers: { analyst: [{ file: JSON.stringify(late) }] },
        install: { fetch: stage(1), build: null },
      });
      const at = rig.timeline.indexOf('install npm');
      expect(rig.timeline.slice(at - 1, at + 1)).toEqual(['progress install', 'install npm']);
    });
  });
});

// The director's real ports (ports.ts): its process layer, R15's evidence and rule files, and the git, record and
// consult ports against the host's real git in a temporary folder.
describe('the director’s ports (coding-team R4, R12, R15, R21; order, result)', () => {
  it('runs a program with its exact environment, resolving its exit and rejecting one past its bound (order)', async () => {
    expect(
      await nodeRun({ argv: ['/bin/sh', '-c', 'printf "$X"; exit 3'], env: { X: 'x1' }, timeoutMs: 10_000 }),
    ).toEqual({ code: 3, stdout: 'x1', stderr: '' });
    // Nothing of the director's own environment reaches the program: only what the call names.
    expect(await nodeRun({ argv: ['/usr/bin/env'], env: { X: '1' }, timeoutMs: 10_000 })).toEqual({
      code: 0,
      stdout: 'X=1\n',
      stderr: '',
    });
    await expect(nodeRun({ argv: ['/bin/sleep', '5'], env: {}, timeoutMs: 50 })).rejects.toThrow(
      '/bin/sleep 5 did not exit within 50 ms or could not start',
    );
  });

  it('reads an evidence line by lstat, a link, a missing file or line 0 as none (result)', () => {
    const root = mkdtempSync(join(tmpdir(), 'ct-ports-'));
    writeFileSync(join(root, 'package.json'), '{\n  "test": "npm test"\n}\n');
    symlinkSync('package.json', join(root, 'linked.json'));
    expect([
      evidenceLine(root, 'package.json', 2),
      evidenceLine(root, 'package.json', 0),
      evidenceLine(root, 'linked.json', 2),
      evidenceLine(root, 'gone.json', 1),
    ]).toEqual(['  "test": "npm test"', undefined, undefined, undefined]);
  });

  /** `value`, or a throw naming `what` when it is absent. */
  function present<T>(value: T | undefined, what: string): T {
    if (value === undefined) throw new Error(`${what} is absent`);
    return value;
  }

  async function portsRig() {
    const real = await realDirector({ 'AGENTS.md': 'rules\n', 'src/a.js': 'a\n', '.gitignore': 'node_modules/\n' });
    const d = { ...real, base: (await runGit(real.run, real.paths, ['rev-parse', 'HEAD'])).stdout.trim() };
    const channel = join(d.root, 'channel');
    const result = join(d.root, 'result');
    mkdirSync(channel);
    mkdirSync(result);
    const posted: unknown[] = [];
    const asked: [string, string][] = [];
    const answers: Record<string, Awaited<ReturnType<Consults['ask']>>> = {};
    const installs: unknown[] = [];
    const installAnswer: { current: Awaited<ReturnType<PortsProps['install']>> } = {
      current: { ok: false, reason: 'no install answer given', detail: '' },
    };
    const log = new RecordingAgentLog();
    const deps = {
      spawn: () => {
        throw new Error('no command is run here');
      },
      processesLeft: () => Promise.resolve([]),
      sleep: () => Promise.resolve(),
      now: () => 0,
      timer: () => () => undefined,
      log,
      run: d.run,
      director: d.paths,
      records: d.records,
    } as unknown as CommandDeps;
    const ports = directorPorts({
      delivery: { deliveryId: 'd1', traceparent: 'tp', message: { conversation: 'c1' } } as unknown as Delivery,
      context: {
        post: (request: unknown) => {
          posted.push(request);
          return Promise.resolve({});
        },
        size: () => Promise.reject(new HarnessRequestError('/agent/v1/allowance', 400, 'no allowance')),
      } as unknown as AgentContext,
      harness: {
        copyIn: () => Promise.resolve({ ok: true, base: d.base, branch: 'trunk' }),
        copyOut: () => Promise.reject(new Error('not here')),
        modelId: () => Promise.reject(new Error('not here')),
      },
      consults: {
        ask: (member: string, text: string) => {
          asked.push([member, text]);
          return Promise.resolve(present(answers[member], member));
        },
      },
      install: (request) => {
        installs.push(request);
        return Promise.resolve(installAnswer.current);
      },
      deps,
      places: { channel, result },
    });
    return { d, ports, posted, asked, answers, channel, result, installs, installAnswer, log };
  }

  it('logs a voided consult with its file and both sha256: recorded and now, null for a file added or gone (R32)', async () => {
    const r = await portsRig();
    r.ports.voided({ file: 'profile.json', recorded: 'a'.repeat(64), now: 'b'.repeat(64) });
    r.ports.voided({ file: 'extra.json', recorded: null, now: 'c'.repeat(64) });
    expect(r.log.entries).toEqual([
      {
        level: 'warn',
        event: 'director.consult_voided',
        fields: { file: 'profile.json', recorded: 'a'.repeat(64), now: 'b'.repeat(64) },
      },
      {
        level: 'warn',
        event: 'director.consult_voided',
        fields: { file: 'extra.json', recorded: null, now: 'c'.repeat(64) },
      },
    ]);
  });

  it('bundles and lists the commits since the base, and makes no bundle when none was made (result)', async () => {
    const r = await portsRig();
    expect(await r.ports.copyIn()).toEqual({ ok: true, base: r.d.base, branch: 'trunk' });
    expect(await r.ports.bundle(r.d.base, 'trunk')).toBe(false);
    expect(await r.ports.commits(r.d.base)).toEqual([]);
    writeFileSync(join(r.d.paths.workTree, 'src/a.js'), 'b\n');
    await runGit(r.d.run, r.d.paths, ['add', '-A']);
    await runGit(r.d.run, r.d.paths, ['commit', '-q', '-m', 'coder: code']);
    const head = await r.ports.head();
    expect(await r.ports.commits(r.d.base)).toEqual([{ sha: head, subject: 'coder: code' }]);
    expect(await r.ports.bundle(r.d.base, 'trunk')).toBe(true);
    expect(statSync(join(r.result, 'result.bundle')).mode % 0o1000).toBe(0o400);
    const diffs = await r.ports.diffs(head, null);
    expect([diffs.nameStatusZ, diffs.fromPrevious]).toEqual(['M\0src/a.js\0', null]);
    expect(diffs.fromBase).toContain('-a\n+b\n');
  });

  it('writes each record file once, keeps a round’s files but its rule copies, and reads rule files by lstat (result)', async () => {
    const r = await portsRig();
    await r.ports.write('notes/x.txt', 'x\n');
    await expect(r.ports.write('notes/x.txt', 'y\n')).rejects.toThrow(/EEXIST/u);
    expect(readFileSync(join(r.d.records.record, 'notes/x.txt'), 'utf8')).toBe('x\n');
    mkdirSync(join(r.channel, 'round-1'));
    writeFileSync(join(r.channel, 'round-1', 'profile.json'), '{}');
    writeFileSync(join(r.channel, 'round-1', 'rule-1-AGENTS.md'), 'rules\n');
    await r.ports.keepRound(1, '{"round":1}\n');
    expect(readdirSync(join(r.d.records.record, 'rounds/1')).sort(byCodeUnit)).toEqual(['log.json', 'profile.json']);
    symlinkSync('AGENTS.md', join(r.d.paths.workTree, 'LINK.md'));
    expect([await r.ports.ruleFile('AGENTS.md'), await r.ports.ruleFile('LINK.md')]).toEqual(['rules\n', undefined]);
  });

  it('answers a consult that ended without an answer as a failed session, and a refused sizing as false (result)', async () => {
    const r = await portsRig();
    r.answers['skeptic'] = { outcome: 'timed_out', detail: 'no answer in 600 s' };
    r.answers['coder'] = { outcome: 'answered', text: 'work\nDONE' };
    expect(await r.ports.ask('skeptic', 'q1')).toEqual({
      kind: 'failed',
      reason: "the skeptic's consult ended timed_out: no answer in 600 s",
    });
    expect(await r.ports.ask('coder', 'q2')).toEqual({ kind: 'done' });
    expect(r.asked).toEqual([
      ['skeptic', 'q1'],
      ['coder', 'q2'],
    ]);
    expect(await r.ports.sizeAllowance()).toBe(false);
    await r.ports.reply('the line');
    await r.ports.progress('consult analyst');
    // R27: a step's progress is a status in the task's conversation, which restarts the daemon's wait for the director.
    expect(r.posted).toEqual([
      { conversation: 'c1', kind: 'output', text: 'the line' },
      { conversation: 'c1', kind: 'status', text: 'step: consult analyst' },
    ]);
  });

  // R36: the install asked of the daemon with the step's manager, inputs and bound alone (its evidence is the
  // director's), the answer and a refusal handed on; after it, git status's change and the ignored paths' bytes.
  it('asks the install route with the step’s manager, inputs and bound, and hands on its answer and refusal (result)', async () => {
    const r = await portsRig();
    const step = {
      manager: 'npm',
      inputs: ['package.json', 'package-lock.json'],
      timeoutMs: 600_000,
      evidence: { path: 'package-lock.json', line: 1 },
    } as const;
    const stage = { exit: 0, ms: 1_200, output: 'added 1 package', boundHit: false };
    r.installAnswer.current = { ok: true, fetch: stage, build: stage };
    expect(await r.ports.install(step)).toEqual({ ok: true, fetch: stage, build: stage });
    r.installAnswer.current = { ok: false, reason: 'package-lock.json is not a regular file', detail: '' };
    expect(await r.ports.install(step)).toEqual({
      ok: false,
      reason: 'package-lock.json is not a regular file',
      detail: '',
    });
    const asked = { manager: 'npm', inputs: ['package.json', 'package-lock.json'], timeoutMs: 600_000 };
    expect(r.installs).toEqual([asked, asked]);
  });

  it('reads the install’s change from git status and the ignored paths’ bytes from their manifest (result)', async () => {
    const r = await portsRig();
    const tree = r.d.paths.workTree;
    expect(await r.ports.installed()).toEqual({ changed: false, bytes: 0 });
    mkdirSync(join(tree, 'node_modules/dep'), { recursive: true });
    writeFileSync(join(tree, 'node_modules/dep/index.js'), 'x'.repeat(300));
    writeFileSync(join(tree, 'node_modules/dep/package.json'), '{}');
    expect(await r.ports.installed()).toEqual({ changed: false, bytes: 302 });
    writeFileSync(join(tree, 'stray.txt'), 'written outside the ignored paths');
    expect(await r.ports.installed()).toEqual({ changed: true, bytes: 302 });
    rmSync(join(tree, 'stray.txt'));
    writeFileSync(join(tree, 'src/a.js'), 'changed\n');
    expect(await r.ports.installed()).toEqual({ changed: true, bytes: 302 });
  });
});
