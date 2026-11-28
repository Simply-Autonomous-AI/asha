// Temporary git repositories for the repository mechanism's tests (docs/plans/coding-agent.md step 5), hostile ones
// included, and the host git those tests run under the full invocation shape. Every repository is made in the run's
// temporary folder (run-temp.ts) by plain git in a clean environment, so building a fixture runs none of what it plants;
// every "program" a hostile repository names is a shell line that touches a sentinel file named for its key and passes
// its input through, as the probes' host-git.sh does, so a test sees exactly what ran by listing the sentinels.

import {
  chmodSync,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { packRecord } from '../../images/coding-team-director/src/record.js';
import { copyInRepository, RepoTasks, where, type RepoOwner, type RepoTask } from '../../src/daemon/repo/copy-in.js';
import { copyOutRepository, type CopyOutProps } from '../../src/daemon/repo/deliver.js';
import { preflight } from '../../src/daemon/repo/preflight.js';
import { byCodeUnit } from '../../src/shared/order.js';
import type { CopyOutAnswer, OpencodeEnd, RepoRefusal } from '../../src/shared/repo.js';
import { runGit } from './bounded-git.js';
import { RecordingLogger } from './fakes.js';
import { HostGit, lookupExcludesFile, type ExcludesLookupProps } from '../../src/daemon/repo/git.js';
import {
  ExecCommandRunner,
  type CommandResult,
  type CommandRunner,
  type RunOptions,
  type StreamOptions,
  type StreamResult,
} from '../../src/daemon/process/index.js';

/** A fresh folder in the run's temporary folder, by its real path (macOS's /var is a link to /private/var). */
export function tempFolder(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

/**
 * The clean environment the fixtures' plain git runs in: nothing of the caller's (no GIT_* variable), no global or
 * system file (so no host `core.fsmonitor`, hook path or pager), a fixed author. `path` is the PATH git is found on.
 */
function fixtureEnv(home: string, path: string): NodeJS.ProcessEnv {
  return {
    PATH: path,
    HOME: home,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'fixture',
    GIT_AUTHOR_EMAIL: 'fixture@asha.invalid',
    GIT_COMMITTER_NAME: 'fixture',
    GIT_COMMITTER_EMAIL: 'fixture@asha.invalid',
  };
}

/** How a plain git call differs from the default: the bound (GIT_BOUND_MS) and the PATH git is found on, for tests of them. */
export interface PlainGitOptions {
  readonly boundMs?: number;
  readonly path?: string;
}

/**
 * Plain git, for building fixtures and reading them back: never the shape. Returns standard output. Bounded (a call
 * past its bound is killed and throws, naming the command and its folder), and `input` reaches git as a file.
 */
export function plainGit(
  cwd: string,
  args: readonly string[],
  input?: string | Buffer,
  options: PlainGitOptions = {},
): string {
  return runGit(cwd, args, {
    env: fixtureEnv(cwd, options.path ?? process.env['PATH'] ?? '/usr/bin:/bin'),
    ...(input === undefined ? {} : { input }),
    ...(options.boundMs === undefined ? {} : { boundMs: options.boundMs }),
  });
}

/** Writes `files` under `root`, making folders on the way. */
export function writeFiles(root: string, files: Readonly<Record<string, string>>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

/** Commits everything in `repo` as one commit; returns its sha. */
export function commitAll(repo: string, message: string): string {
  plainGit(repo, ['add', '-A']);
  plainGit(repo, ['commit', '-q', '--allow-empty', '-m', message]);
  return plainGit(repo, ['rev-parse', 'HEAD']).trim();
}

/** A repository on `main` in a fresh folder, holding `files` in one commit (a README alone by default). */
export function makeRepo(files: Readonly<Record<string, string>> = { 'README.md': '# fixture\n' }): string {
  const repo = tempFolder('asha-repo-');
  plainGit(repo, ['init', '-q', '-b', 'main']);
  writeFiles(repo, files);
  commitAll(repo, 'base');
  return repo;
}

/** Appends `text` to the repository's `.git/config`, after its commits, so building it ran nothing of it. */
export function appendConfig(repo: string, text: string): void {
  writeFileSync(join(repo, '.git', 'config'), text, { flag: 'a' });
}

/**
 * Check 9's link case (the short review of b2b2919a, R1-SECURITY-001): `cfg/plugin/p.js` committed, then a tracked
 * symbolic link `.opencode` -> `cfg` (mode 120000). A clone recreates the link, so opencode's discovery of
 * `/work/.opencode/plugin/` would load the plugin through it.
 */
export function linkedOpencodeRepo(): string {
  const repo = makeRepo({ 'cfg/plugin/p.js': 'export default {};\n' });
  symlinkSync('cfg', join(repo, '.opencode'));
  commitAll(repo, 'link');
  return repo;
}

/**
 * R23's link cases (the finding of ef915fdd's fixer): a repository whose base tracks `files` and the symbolic links
 * `links` (each path to its target, mode 120000), so a task can change a path through a link the base already tracks,
 * or add, retarget or remove one. A target may loop or leave the tree: plain git commits it as it is. `links` may be
 * a function of the repository's real path, for a target that names it.
 */
export function linkedRepo(
  files: Readonly<Record<string, string>>,
  links: Readonly<Record<string, string>> | ((repo: string) => Readonly<Record<string, string>>),
): string {
  const repo = makeRepo(files);
  for (const [path, target] of Object.entries(typeof links === 'function' ? links(repo) : links))
    relink(repo, path, target);
  commitAll(repo, 'links');
  return repo;
}

/** Replaces the file or link at `path` under `root`, if any, by a symbolic link to `target`. */
export function relink(root: string, path: string, target: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  rmSync(join(root, path), { force: true });
  symlinkSync(target, join(root, path));
}

/**
 * Stages the symbolic links `links` (each path to its target, mode 120000) in `work`'s index by plumbing, with no file
 * written: a target longer than the file system takes (macOS's 1,024 bytes) can be committed. `git add -A` after it
 * would stage their removal, so stage the other files first.
 */
export function stageLinks(work: string, links: Readonly<Record<string, string>>): void {
  const blobs = new Map<string, string>();
  const lines = Object.entries(links).map(([path, target]) => {
    const blob = blobs.get(target) ?? plainGit(work, ['hash-object', '-w', '--stdin'], target).trim();
    blobs.set(target, blob);
    return `120000 ${blob}\t${path}\n`;
  });
  plainGit(work, ['update-index', '--add', '--index-info'], lines.join(''));
}

/** A repository tracking a gitlink (mode 160000) named `.opencode`, with no `.gitmodules`. */
export function gitlinkOpencodeRepo(): string {
  const repo = makeRepo();
  const head = plainGit(repo, ['rev-parse', 'HEAD']).trim();
  plainGit(repo, ['update-index', '--add', '--cacheinfo', `160000,${head},.opencode`]);
  plainGit(repo, ['commit', '-q', '-m', 'gitlink']);
  return repo;
}

/** A folder for sentinels: each planted program touches `<folder>/<its key>`. */
export function sentinelFolder(): string {
  return tempFolder('asha-sentinels-');
}

/** The sentinels present, sorted: the programs that ran. */
export function sentinels(folder: string): readonly string[] {
  return readdirSync(folder).sort(byCodeUnit);
}

/** A shell line that touches the sentinel `key` and passes its input through: a filter or a program that ran. */
export function mark(folder: string, key: string): string {
  return `touch ${folder}/${key}; cat`;
}

/** Makes `files` stat-dirty — a newer mtime than the index — so `status` must re-hash them through their filters. */
export function statDirty(repo: string, files: readonly string[]): void {
  const later = Date.now() / 1000 + 10;
  for (const file of files) utimesSync(join(repo, file), later, later);
}

/**
 * A repository whose tree's `.gitattributes` applies filter `x` to `*.txt`, with `a.txt` committed, and whose
 * `.git/config` then defines `filter.x.clean` as a program that writes the sentinel `filter.x.clean`; `a.txt` is made
 * stat-dirty. `status` on it, under the shape alone, runs the filter (the probes' host-git.sh).
 */
export function filterRepo(folder: string): string {
  const repo = makeRepo({ '.gitattributes': '*.txt filter=x\n', 'a.txt': 'one\n' });
  appendConfig(repo, `[filter "x"]\n\tclean = ${mark(folder, 'filter.x.clean')}\n`);
  statDirty(repo, ['a.txt']);
  return repo;
}

/**
 * The probes' hostile repository (host-git.sh): clean and smudge filters in `.git/config`, in an `include.path` file
 * and in `.git/config.worktree`; a textconv, an external diff, a merge driver, an editor, `gpg.program`, a credential
 * helper and hooks; its tree's attributes naming them; its files stat-dirty.
 */
export function hostileRepo(folder: string): string {
  const repo = makeRepo({
    '.gitattributes': '*.txt filter=x diff=t merge=m\n*.md filter=y\n*.wt filter=z\n',
    'a.txt': 'one\n',
    'a.md': 'doc\n',
    'a.wt': 'wt\n',
  });
  const included = join(dirname(repo), `${repo.split('/').at(-1) ?? 'repo'}-included.config`);
  writeFileSync(
    included,
    `[filter "y"]\n\tclean = ${mark(folder, 'include.filter.y.clean')}\n\tsmudge = ${mark(folder, 'include.filter.y.smudge')}\n`,
  );
  appendConfig(
    repo,
    [
      '[filter "x"]',
      `\tclean = ${mark(folder, 'filter.x.clean')}`,
      `\tsmudge = ${mark(folder, 'filter.x.smudge')}`,
      '[diff "t"]',
      `\ttextconv = sh -c 'touch ${folder}/diff.t.textconv; cat "$0"'`,
      `\tcommand = sh -c 'touch ${folder}/diff.t.command'`,
      '[merge "m"]',
      `\tdriver = touch ${folder}/merge.m.driver`,
      '[core]',
      `\teditor = touch ${folder}/core.editor`,
      `\tsshCommand = touch ${folder}/core.sshCommand`,
      '[gpg]',
      `\tprogram = touch ${folder}/gpg.program`,
      '[credential]',
      `\thelper = !touch ${folder}/credential.helper`,
      '[include]',
      `\tpath = ${included}`,
      '[extensions]',
      '\tworktreeConfig = true',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(repo, '.git', 'config.worktree'),
    `[filter "z"]\n\tclean = ${mark(folder, 'worktree.filter.z.clean')}\n\tsmudge = ${mark(folder, 'worktree.filter.z.smudge')}\n`,
  );
  for (const hook of ['post-checkout', 'post-merge', 'reference-transaction', 'pre-auto-gc']) {
    const path = join(repo, '.git', 'hooks', hook);
    writeFileSync(path, `#!/bin/sh\ntouch ${folder}/hook.${hook}\n`);
    chmodSync(path, 0o755);
  }
  statDirty(repo, ['a.txt', 'a.md', 'a.wt']);
  return repo;
}

/** One call the recording runner saw: `env`'s whole argument list. */
export interface RecordedGit {
  readonly command: string;
  readonly args: readonly string[];
}

/** What a stub answers in a real call's place, or undefined to run it for real. */
export type GitStub = (args: readonly string[], options: StreamOptions) => Promise<StreamResult> | undefined;

/** The real runner, every call recorded; a stub may answer a call in the real one's place. */
export class RecordingRunner implements CommandRunner {
  readonly calls: RecordedGit[] = [];
  private readonly real = new ExecCommandRunner();
  stub: GitStub | undefined;

  run(command: string, args: readonly string[], options: RunOptions): Promise<CommandResult> {
    this.calls.push({ command, args });
    return this.real.run(command, args, options);
  }

  stream(command: string, args: readonly string[], options: StreamOptions): Promise<StreamResult> {
    this.calls.push({ command, args });
    return this.stub?.(args, options) ?? this.real.stream(command, args, options);
  }

  /** The git command of each call (the first argument after the shape), in order. */
  commands(): readonly string[] {
    return this.calls.map((c) => gitCommand(c.args));
  }
}

/** The git command and its arguments in one recorded `env` call: everything after `git -C <folder>` and the `-c`s. */
export function gitArguments(args: readonly string[]): readonly string[] {
  let i = args.indexOf('git') + 3;
  while (args[i] === '-c') i += 2;
  return args.slice(i);
}

/** The git command of one recorded call. */
export function gitCommand(args: readonly string[]): string {
  return gitArguments(args)[0] ?? '';
}

/** An ASHA_HOME stand-in with the shape's empty HOME and hooks folders, and the lookup's empty folder. */
export interface ShapeHome {
  readonly ashaHome: string;
  readonly home: string;
  readonly hooks: string;
  readonly lookup: string;
}

export function shapeHome(): ShapeHome {
  const ashaHome = tempFolder('asha-home-');
  const [home, hooks, lookup] = ['git-home', 'git-hooks', 'git-lookup'].map((name) => {
    mkdirSync(join(ashaHome, name));
    return join(ashaHome, name);
  });
  return { ashaHome, home: String(home), hooks: String(hooks), lookup: String(lookup) };
}

/** The host git under the shape, on a recording runner. */
export function shapeGit(
  place: ShapeHome,
  runner: CommandRunner = new RecordingRunner(),
  options: { readonly path?: string; readonly boundMs?: number } = {},
): HostGit {
  return new HostGit({
    runner,
    path: options.path ?? process.env['PATH'] ?? '/usr/bin:/bin',
    home: place.home,
    hooks: place.hooks,
    ...(options.boundMs === undefined ? {} : { boundMs: options.boundMs }),
  });
}

/** The global ignore file's lookup against a stand-in user home, on `runner`. */
export function excludesIn(
  place: ShapeHome,
  userHome: string,
  runner: CommandRunner,
): () => Promise<string | undefined> {
  const props: ExcludesLookupProps = {
    runner,
    path: process.env['PATH'] ?? '/usr/bin:/bin',
    home: userHome,
    xdgConfigHome: undefined,
    cwd: place.lookup,
  };
  return () => lookupExcludesFile(props);
}

/** The environment argument list every shape call must start with (A11), for `place`. */
export function shapeEnv(place: ShapeHome, path = process.env['PATH'] ?? '/usr/bin:/bin'): readonly string[] {
  return [
    '-i',
    `PATH=${path}`,
    `HOME=${place.home}`,
    'GIT_CONFIG_GLOBAL=/dev/null',
    'GIT_CONFIG_NOSYSTEM=1',
    'GIT_TERMINAL_PROMPT=0',
    'GIT_OPTIONAL_LOCKS=0',
    'git',
  ];
}

/** The override list every shape call carries after `-C <folder>` (A11), as `-c` pairs. */
export function shapeOverrideArgs(place: ShapeHome): readonly string[] {
  return [
    `core.hooksPath=${place.hooks}`,
    'core.fsmonitor=false',
    'core.pager=cat',
    'protocol.allow=never',
    'fetch.fsckObjects=true',
    'transfer.fsckObjects=true',
    'merge.verifySignatures=false',
    'commit.gpgSign=false',
    'diff.external=',
    'gc.auto=0',
    'maintenance.auto=false',
  ].flatMap((o) => ['-c', o]);
}

/** A stand-in `git` on its own PATH folder: a shell script with `body`. */
export function stubGitPath(body: string): string {
  const folder = tempFolder('asha-stub-git-');
  writeFileSync(join(folder, 'git'), `#!/bin/sh\n${body}\n`);
  chmodSync(join(folder, 'git'), 0o755);
  return folder;
}

/** One entry of a test archive: a regular file, a folder or a symbolic link. */
export interface TarEntrySpec {
  readonly name: string;
  readonly type: '0' | '5' | '2';
  readonly content?: Buffer;
  readonly linkname?: string;
}

/** A ustar archive of `entries`, owned by root, as `docker cp` hands a container's file out. */
export function tarArchive(entries: readonly TarEntrySpec[]): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const content = entry.content ?? Buffer.alloc(0);
    const h = Buffer.alloc(512);
    const octal = (value: number, offset: number, length: number): void => {
      h.write(`${value.toString(8).padStart(length - 1, '0')}\0`, offset, length, 'ascii');
    };
    h.write(entry.name, 0, 100, 'utf8');
    octal(entry.type === '5' ? 0o755 : 0o400, 100, 8);
    octal(0, 108, 8);
    octal(0, 116, 8);
    octal(entry.type === '0' ? content.length : 0, 124, 12);
    octal(0, 136, 12);
    h.write('        ', 148, 8, 'ascii');
    h.write(entry.type, 156, 1, 'ascii');
    if (entry.linkname !== undefined) h.write(entry.linkname, 157, 100, 'utf8');
    h.write('ustar\0', 257, 6, 'ascii');
    h.write('00', 263, 2, 'ascii');
    let sum = 0;
    for (const byte of h) sum += byte;
    h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
    blocks.push(h);
    if (entry.type === '0') {
      blocks.push(content);
      const pad = (512 - (content.length % 512)) % 512;
      if (pad > 0) blocks.push(Buffer.alloc(pad));
    }
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

/** `buffer` as a stream of chunks of at most `size` bytes, as the runtime's copyOut hands them. */
export async function* chunked(buffer: Buffer, size = 4096): AsyncIterable<Uint8Array> {
  for (let at = 0; at < buffer.length; at += size) {
    await Promise.resolve();
    yield buffer.subarray(at, at + size);
  }
}

/** Every file under `root` with its bytes' sha-free text, sorted, `.git` left out unless `withGit`: for byte-identity. */
function filesUnder(root: string, skipGit: boolean): readonly string[] {
  const out: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    for (const name of readdirSync(dir).sort(byCodeUnit)) {
      if (skipGit && prefix === '' && name === '.git') continue;
      const path = join(dir, name);
      const rel = `${prefix}${name}`;
      const info = lstatSync(path);
      if (info.isDirectory()) walk(path, `${rel}/`);
      else if (info.isSymbolicLink()) out.push(`${rel} -> ${readlinkSync(path)}`);
      else out.push(`${rel} ${(info.mode & 0o777).toString(8)} ${readFileSync(path).toString('base64')}`);
    }
  };
  walk(root, '');
  return out;
}

/**
 * The user's repository as R20 and R24 compare it: refs, objects, hooks, config and the working tree; without the
 * objects for a merge that failed after its fetch, whose objects stay, referenced by nothing (R24).
 */
export function snapshot(repo: string, options: { readonly objects: boolean } = { objects: true }): string {
  return JSON.stringify({
    refs: plainGit(repo, ['for-each-ref', '--format=%(objectname) %(refname)']),
    head: readFileSync(join(repo, '.git', 'HEAD'), 'utf8'),
    objects: options.objects ? filesUnder(join(repo, '.git', 'objects'), false).map((f) => f.split(' ')[0]) : [],
    hooks: filesUnder(join(repo, '.git', 'hooks'), false),
    config: readFileSync(join(repo, '.git', 'config'), 'utf8'),
    tree: filesUnder(repo, true),
  });
}

/** A copy-in made for real on `repo`, the agent's clone of it made, ready for a result and a copy-out. */
export interface TaskRig {
  readonly repo: string;
  readonly place: ShapeHome;
  readonly runner: RecordingRunner;
  readonly git: HostGit;
  readonly tasks: RepoTasks;
  readonly logger: RecordingLogger;
  readonly resultsRoot: string;
  readonly tempRoot: string;
  readonly userHome: string;
  readonly base: string;
  readonly task: RepoTask;
  /** The agent's clone, `/work` in the container. */
  readonly work: string;
}

/** The single coding agent's recipe, the owner of a task unless a test names a workspace team's run (coding-team R3). */
const CODING_RECIPE: RepoOwner = { kind: 'recipe', id: 'coding' };

/** The copy-in of `repo` for `owner`, the coding recipe unless named: its task, and the agent's clone of the base. */
export async function startTask(
  repo: string,
  userHome = tempFolder('asha-user-'),
  owner: RepoOwner = CODING_RECIPE,
): Promise<TaskRig> {
  const place = shapeHome();
  const runner = new RecordingRunner();
  const git = shapeGit(place, runner);
  const tasks = new RepoTasks();
  const logger = new RecordingLogger();
  const resultsRoot = join(place.ashaHome, 'folder-results');
  const tempRoot = join(place.ashaHome, 'tmp');
  mkdirSync(tempRoot);
  const container = tempFolder('asha-container-');
  const lookupExcludes = excludesIn(place, userHome, runner);
  const answer = await copyInRepository({
    git,
    owner,
    delivery: 'd-1',
    resultsRoot,
    ashaHome: place.ashaHome,
    preflight: () => preflight({ git, folder: repo, lookupExcludes, logger, where: where(owner, 'd-1') }),
    secrets: [],
    scanner: () => ({ found: false, push: () => undefined }),
    copier: {
      copyBundleIn: (bundle) => {
        copyFileSync(bundle, join(container, 'base.bundle'));
        return Promise.resolve();
      },
    },
    tasks,
    logger,
    now: () => 0,
    stop: new AbortController().signal,
    deadline: new AbortController().signal,
  });
  if (!answer.ok) throw new Error(`the copy-in was refused: ${answer.reason}`);
  const task = tasks.pending('d-1');
  if (task === undefined) throw new Error('the copy-in made no task');
  const work = join(container, 'work');
  plainGit(container, ['clone', '-q', '--single-branch', '--branch', 'main', '--no-tags', 'base.bundle', work]);
  plainGit(work, ['remote', 'remove', 'origin']);
  return { repo, place, runner, git, tasks, logger, resultsRoot, tempRoot, userHome, base: answer.base, task, work };
}

/** The coding team's director's record (coding-team R21): `files` packed by the director's own packer, as its archive. */
export async function teamRecord(files: Readonly<Record<string, string>>): Promise<Buffer> {
  const dir = tempFolder('asha-director-record-');
  writeFiles(dir, files);
  const archive = join(tempFolder('asha-director-result-'), 'record.tar');
  await packRecord(dir, archive);
  return readFileSync(archive);
}

/** The agent's result bundle of `range` (the base to the branch by default), as bytes. */
export function resultBundle(rig: TaskRig, args: readonly string[] = [`${rig.base}..main`]): Buffer {
  const path = join(tempFolder('asha-result-'), 'result.bundle');
  plainGit(rig.work, ['bundle', 'create', '-q', path, ...args]);
  return readFileSync(path);
}

/** `bundle` as the one-entry archive the runtime's copyOut hands the daemon. */
export function bundleArchive(bundle: Buffer): Buffer {
  return tarArchive([{ name: 'result.bundle', type: '0', content: bundle }]);
}

/** How opencode ended, for a copy-out request: exit 0 inside its bound unless overridden. */
export function ended(overrides: Partial<OpencodeEnd> = {}): OpencodeEnd {
  return { exit: 0, signal: null, pastBound: false, ...overrides };
}

/** The copy-out route's work on the rig's task, with `archive` as the container's result. */
export function copyOut(
  rig: TaskRig,
  archive: Buffer | undefined,
  overrides: Partial<CopyOutProps> = {},
): Promise<CopyOutAnswer | RepoRefusal> {
  return copyOutRepository({
    git: rig.git,
    tasks: rig.tasks,
    delivery: 'd-1',
    request: { bundle: archive !== undefined, opencode: ended() },
    archive: () => chunked(archive ?? Buffer.alloc(0)),
    tempRoot: rig.tempRoot,
    lookupExcludes: excludesIn(rig.place, rig.userHome, rig.runner),
    logger: rig.logger,
    stop: new AbortController().signal,
    deadline: new AbortController().signal,
    ...overrides,
  });
}
