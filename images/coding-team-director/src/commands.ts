// The coding team director's commands of record (docs/plans/archive/coding-team.md R13, R34, R8, R4). The director alone runs
// the repository's test, lint, type-check and coverage commands, each with the argument list the accepted profile gave,
// held in memory and never re-read: as uid 1001, in /repo, with an environment holding no token and no daemon address,
// standard input closed, started through `/bin/sh -c 'ulimit -u 512; exec "$@"' sh <argv>` so uid 1001's processes
// stop at 512 of the container's 1,024 and the director can always spawn its kill, and bounded whole at the profile's
// `timeoutMs`: at the bound every process of uid 1001 is killed before the output is read on, so no grandchild holding
// the pipes keeps the director waiting, and the wait after that kill is bounded too. However it ends, every process of uid 1001 is then killed and none confirmed left (coding-agent R14's
// kill-and-confirm). Its exit code, duration and at most 1 MiB of its output are kept in /director/record/, which uid
// 1001 can neither read nor write, and logged. After each command the tree is scanned by lstat (a `.git`, an entry
// that is no regular file, folder or link, the size against 16 GiB) and restored to the last commit: tracked files
// reset, untracked paths removed, the ignored paths made equal to the install's snapshot, and /repo given back to uid
// 1001. Wired into nothing yet: the director's protocol is this plan's step 7.

import { constants, lstatSync, readdirSync, rmSync } from 'node:fs';
import { mkdir, open, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { KILL_CONFIRM_MS, Task, TASK_UID, type TaskChild, type TaskDeps } from '../../../src/agent-sdk/folder-task.js';
import { byCodeUnit } from '../../../src/shared/order.js';
import { DIRECTOR_GIT_BOUND_MS, findNestedGit, gitEnvironment, runGit, type DirectorPaths, type Run } from './git.js';
import { equalize, ignoredPaths, WORKSPACE_MAX_BYTES, type Equalized, type Snapshot } from './snapshot.js';

/** uid 1001's processes a command of record may hold, of the container's 1,024 (R13). */
const COMMAND_PROCESSES = 512;
/** The most bytes of a command's output kept and logged (R13, R32). */
const COMMAND_OUTPUT_MAX_BYTES = 1_048_576;
/** The shell line every command of record starts through (R13). */
const ULIMIT_LINE = `ulimit -u ${String(COMMAND_PROCESSES)}; exec "$@"`;

/**
 * A command of record's whole environment (R13): a PATH that finds Node's and Alpine's programs, a HOME uid 1001 can
 * write and npm's update check off, and nothing else, so no token and no daemon address. The builder's call: R13 names
 * what it must not hold. npm asks the registry for its own manifest on every run unless told not to (model-ladder
 * E2's run2; coding-agent R8 sets it for opencode's commands, model-ladder Answered 24), and a run makes no network call.
 */
const COMMAND_ENVIRONMENT: Readonly<Record<string, string>> = {
  PATH: '/usr/local/bin:/usr/bin:/bin',
  HOME: '/tmp',
  npm_config_update_notifier: 'false',
};

/**
 * The variable that names, for every command of record, the file of the paths the run changed against the base (R13):
 * one a line, sorted as git sorts them, deleted paths included, empty when nothing changed. A repository's own command
 * may read it to run only what a change affects; a command that ignores it runs as before.
 */
const CHANGED_PATHS_VARIABLE = 'ASHA_CHANGED_PATHS';

/** The file of changed paths' mode: anyone may read it, nobody but root replace it (its folder is root's). */
const CHANGED_FILE_MODE = 0o444;

/** A profiled command's key (R15). */
type CommandKey = 'test' | 'lint' | 'typecheck' | 'coverage';

/** A command of record as the accepted profile gave it: its argument list and its bound (R13, R15). */
export interface CommandOfRecord {
  readonly key: CommandKey;
  readonly argv: readonly string[];
  readonly timeoutMs: number;
}

/** What the director keeps of one run of a command (R13): no output here, which is kept beside it. */
interface CommandRecord {
  readonly seq: number;
  readonly key: CommandKey;
  readonly argv: readonly string[];
  readonly exit: number | null;
  readonly signal: string | null;
  readonly boundHit: boolean;
  readonly durationMs: number;
  readonly outputBytes: number;
  readonly outputTruncated: boolean;
}

/** What one run left in the tree, found by lstat before the restore (R4, R8). */
export interface TreeScan {
  readonly bytes: number;
  /** Entries that are no regular file, folder or link: the command or session that left one failed. */
  readonly strays: readonly string[];
  /** Entries named `.git`, of any type, at any depth. */
  readonly nested: readonly string[];
}

/** A command's run: its record, its kept output and what it left in the tree. */
export interface CommandOutcome {
  readonly record: CommandRecord;
  readonly output: Buffer;
  readonly scan: TreeScan;
  /** True when the command is a failed one: it left a stray entry or a `.git` (R4). */
  readonly failed: boolean;
  /** True when everything under /repo passed 16 GiB at its end (R8). */
  readonly overSize: boolean;
}

/** Where the director keeps its record, its snapshot and the file of changed paths; the image's unless a test names its own. */
export interface RecordPaths {
  readonly record: string;
  readonly installed: string;
  /** The file of the paths changed against the base, in a folder of root's that uid 1001 can read (R13). */
  readonly changed: string;
}

/** The image's record and snapshot, root's, which uid 1001 can neither read nor write (R13, R21, R36). */
export const DIRECTOR_RECORDS: RecordPaths = {
  record: '/director/record',
  installed: '/director/installed',
  changed: '/changed/paths',
};

/** What the commands are run with: the task's spawn, kill and clock (folder-task.ts), git's runner and the places. */
export interface CommandDeps extends TaskDeps {
  readonly run: Run;
  readonly director: DirectorPaths;
  readonly records: RecordPaths;
  /** 16 GiB unless a test names a smaller bound (R8). */
  readonly workspaceMaxBytes?: number;
}

/** The process folder kill's own run uses: uid 1001 can write /tmp. */
const KILL_TASK = { taskDir: '/tmp' };

/** Exclusive create, no link followed. */
const EXCLUSIVE = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;

/** A record file's mode, and its folder's: root's alone. */
const RECORD_FILE_MODE = 0o600;
const RECORD_DIR_MODE = 0o700;

/** The digits of a record's sequence number: `007-test.json`. */
const SEQ_DIGITS = 3;

/** The output kept so far, at most COMMAND_OUTPUT_MAX_BYTES, and how many bytes came. */
class Kept {
  private chunks: Buffer[] = [];
  private kept = 0;
  bytes = 0;

  add(chunk: Buffer | string): void {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    this.bytes += buffer.length;
    const room = COMMAND_OUTPUT_MAX_BYTES - this.kept;
    if (room <= 0) return;
    const part = buffer.subarray(0, room);
    this.chunks.push(part);
    this.kept += part.length;
  }

  get output(): Buffer {
    return Buffer.concat(this.chunks);
  }
}

/** Reads a stream to its end into `kept`: the pipe is drained whatever is kept, so the command never blocks on it. */
async function drain(stream: AsyncIterable<Buffer | string>, kept: Kept): Promise<void> {
  for await (const chunk of stream) kept.add(chunk);
}

/**
 * Scans `root` by lstat (R4, R8): the bytes its regular files and links hold, every entry that is no regular file,
 * folder or link, and every entry named `.git`. No link is followed and no stray entry is opened.
 */
export function scanTree(root: string): TreeScan {
  const strays: string[] = [];
  const visit = (dir: string, prefix: string): number =>
    readdirSync(dir)
      .sort(byCodeUnit)
      .reduce((bytes, name) => {
        const full = join(dir, name);
        const relative = prefix === '' ? name : `${prefix}/${name}`;
        const stat = lstatSync(full);
        if (stat.isDirectory()) return bytes + visit(full, relative);
        if (stat.isFile() || stat.isSymbolicLink()) return bytes + stat.size;
        strays.push(relative);
        return bytes;
      }, 0);
  const bytes = visit(root, '');
  return { bytes, strays, nested: findNestedGit(root) };
}

/** Writes `data` to a new file at `path`, root's, mode 0600, no link followed. */
async function writeNew(path: string, data: string | Buffer): Promise<void> {
  const file = await open(path, EXCLUSIVE, RECORD_FILE_MODE);
  try {
    await file.writeFile(data);
  } finally {
    await file.close();
  }
}

/** A command's end: its exit, its signal, and whether its bound killed it. */
interface CommandEnd {
  readonly end: { readonly code: number | null; readonly signal: string | null };
  readonly boundHit: boolean;
}

/** What `within` gives when its bound passed before the work settled. */
const PAST = Symbol('past');

/** The work's value when it settles within `ms` on the deps' timer, PAST when the timer fires first. */
async function within<T>(deps: TaskDeps, work: Promise<T>, ms: number): Promise<T | typeof PAST> {
  let cancel = (): void => undefined;
  const past = new Promise<typeof PAST>((resolve) => {
    cancel = deps.timer(ms, () => {
      resolve(PAST);
    });
  });
  try {
    return await Promise.race([work, past]);
  } finally {
    cancel();
  }
}

/**
 * Waits for a command of record's output and exit, bounded whole (R13; the review's R1-RELIABILITY-001). At the bound
 * the command is killed and then every process of uid 1001 (`kill -9 -1`), so a grandchild holding the pipes, or a
 * daemon the command left on them, cannot keep the director waiting; the wait after that kill is bounded too. When the
 * pipes stay open past it, the kill is confirmed (TaskProcessesLeft names a process that outlived it), and failing
 * that the command fails loudly: its output is never read on past its bound.
 */
async function boundedRun(
  deps: CommandDeps,
  task: Task<typeof KILL_TASK>,
  child: TaskChild,
  kept: Kept,
  command: CommandOfRecord,
  seq: number,
): Promise<CommandEnd> {
  const state = { exited: false };
  const ended = child.exited.then((end) => {
    state.exited = true;
    return end;
  });
  const whole = Promise.all([drain(child.stdout, kept), drain(child.stderr, kept), ended]).then(([, , end]) => end);
  const first = await within(deps, whole, command.timeoutMs);
  if (first !== PAST) return { end: first, boundHit: false };
  const boundHit = !state.exited;
  if (boundHit) child.kill();
  await task.run('kill', ['-9', '-1'], KILL_CONFIRM_MS);
  const after = await within(deps, whole, KILL_CONFIRM_MS);
  if (after !== PAST) return { end: after, boundHit };
  deps.log.warn('director.output_unclosed', { seq, command: command.key, boundMs: command.timeoutMs });
  await task.killAndConfirm();
  throw new Error(
    `the output of command ${command.key} (${command.argv.join(' ')}) did not close within ${String(KILL_CONFIRM_MS)} ms of the kill of every uid-1001 process`,
  );
}

/**
 * Writes the paths HEAD changed against `base` to the file of changed paths, replacing the last one (R13). A path
 * holding a newline cannot be written one a line, so it fails loudly, naming it.
 */
async function writeChangedPaths(deps: CommandDeps, base: string): Promise<void> {
  const diff = ['diff', '-z', '--name-only', '--no-renames', base, 'HEAD'];
  const paths = (await runGit(deps.run, deps.director, diff)).stdout.split('\0').filter((p) => p !== '');
  const broken = paths.find((p) => p.includes('\n'));
  if (broken !== undefined)
    throw new Error(
      `the changed path ${JSON.stringify(broken)} holds a newline, so the file of changed paths cannot hold it`,
    );
  await rm(deps.records.changed, { force: true });
  const file = await open(deps.records.changed, EXCLUSIVE, CHANGED_FILE_MODE);
  try {
    await file.writeFile(paths.map((p) => `${p}\n`).join(''));
  } finally {
    await file.close();
  }
}

/**
 * Runs one command of record (R13) and keeps its record: `seq` numbers it among the run's commands, and `base` is the
 * commit the file of changed paths is taken against. Throws TaskProcessesLeft when a process of uid 1001 outlives the
 * kill; the restore is the caller's (restoreTree).
 */
export async function runCommandOfRecord(
  deps: CommandDeps,
  command: CommandOfRecord,
  seq: number,
  base: string,
): Promise<CommandOutcome> {
  await writeChangedPaths(deps, base);
  const started = deps.now();
  const child = deps.spawn('/bin/sh', ['-c', ULIMIT_LINE, 'sh', ...command.argv], {
    uid: TASK_UID,
    gid: TASK_UID,
    cwd: deps.director.workTree,
    env: { ...COMMAND_ENVIRONMENT, [CHANGED_PATHS_VARIABLE]: deps.records.changed },
  });
  const kept = new Kept();
  const task = new Task(deps, KILL_TASK);
  const { end, boundHit } = await boundedRun(deps, task, child, kept, command, seq);
  await task.killAndConfirm();
  const record: CommandRecord = {
    seq,
    key: command.key,
    argv: [...command.argv],
    exit: end.code,
    signal: end.signal,
    boundHit,
    durationMs: deps.now() - started,
    outputBytes: kept.bytes,
    outputTruncated: kept.bytes > COMMAND_OUTPUT_MAX_BYTES,
  };
  const output = kept.output;
  const dir = join(deps.records.record, 'commands');
  await mkdir(dir, { recursive: true, mode: RECORD_DIR_MODE });
  const name = `${String(seq).padStart(SEQ_DIGITS, '0')}-${command.key}`;
  await writeNew(join(dir, `${name}.json`), `${JSON.stringify(record)}\n`);
  await writeNew(join(dir, `${name}.out`), output);
  deps.log.info('director.command', {
    seq,
    command: command.key,
    argv: [...command.argv],
    exit: end.code,
    signal: end.signal,
    boundHit,
    durationMs: record.durationMs,
    outputBytes: kept.bytes,
    output: output.toString('utf8'),
  });
  const scan = scanTree(deps.director.workTree);
  return {
    record,
    output,
    scan,
    failed: scan.strays.length > 0 || scan.nested.length > 0,
    overSize: scan.bytes > (deps.workspaceMaxBytes ?? WORKSPACE_MAX_BYTES),
  };
}

/** What a restore undid (R13, R14, R32): the stray and `.git` entries it removed and what became of the ignored paths. */
export interface Restored {
  readonly removed: readonly string[];
  readonly ignored: Equalized;
}

/** The most bytes of the diff a restore undid that its log keeps (R32). */
const RESTORE_DIFF_MAX_BYTES = 1_048_576;

/** `git diff --name-status -z --no-renames` read as [status, path] pairs: one path each, renames being off. */
function nameStatusPairs(z: string): readonly (readonly [string, string])[] {
  const parts = z.split('\0');
  const pairs: [string, string][] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) pairs.push([parts[i] ?? '', parts[i + 1] ?? '']);
  return pairs;
}

/** The untracked paths of `git status --porcelain=v1 -z --untracked-files=all`, each `?? <path>`. */
function untrackedPaths(z: string): readonly string[] {
  return z
    .split('\0')
    .filter((entry) => entry.startsWith('?? '))
    .map((entry) => entry.slice(3));
}

/**
 * Restores the tree to the last commit, or to `commit` when given (R13, R14, R20): every stray entry and every entry
 * named `.git` removed first, by rm, which follows no link, so no git call is made while one exists; then what the
 * restore undoes read for its log (R32: the `--name-status` list against the target, the untracked paths, and at most
 * 1 MiB of the diff); then `reset --hard`, `clean -ffd`, the ignored paths made equal to the snapshot, and `chown -R
 * 1001:1001 /repo`, without which uid 1001 cannot write a file git restored (Q11). Logged `director.restored` with
 * `reason`, why it was made.
 */
export async function restoreTree(
  deps: CommandDeps,
  snapshot: Snapshot,
  reason: string,
  commit?: string,
): Promise<Restored> {
  const root = deps.director.workTree;
  const scan = scanTree(root);
  const removed = [...scan.strays, ...scan.nested].sort(byCodeUnit);
  removed.forEach((path) => {
    rmSync(join(root, path), { recursive: true, force: true });
  });
  const target = commit ?? 'HEAD';
  // The list adds --no-ext-diff, --no-textconv and --ignore-submodules=all to every diff (R4).
  const diffArgs = ['diff', '--no-renames'];
  const nameStatus = nameStatusPairs(
    (await runGit(deps.run, deps.director, [...diffArgs, '-z', '--name-status', target])).stdout,
  );
  const untracked = untrackedPaths(
    (await runGit(deps.run, deps.director, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])).stdout,
  );
  const diff = Buffer.from((await runGit(deps.run, deps.director, [...diffArgs, '--binary', target])).stdout, 'utf8');
  await runGit(deps.run, deps.director, ['reset', '--hard', '--quiet', ...(commit === undefined ? [] : [commit])]);
  await runGit(deps.run, deps.director, ['clean', '-ffd', '--quiet']);
  const status = await runGit(deps.run, deps.director, ['status', '--porcelain=v1', '-z', '--ignored']);
  const ignored = equalize(root, deps.records.installed, snapshot, ignoredPaths(status.stdout));
  const chown = await deps.run({
    argv: ['chown', '-R', `${String(TASK_UID)}:${String(TASK_UID)}`, root],
    env: gitEnvironment(deps.director),
    timeoutMs: DIRECTOR_GIT_BOUND_MS,
  });
  if (chown.code !== 0) throw new Error(`chown -R of ${root} exited ${String(chown.code)}: ${chown.stderr.trim()}`);
  deps.log.info('director.restored', {
    reason,
    removed,
    ignored,
    nameStatus,
    untracked,
    diff: diff.subarray(0, RESTORE_DIFF_MAX_BYTES).toString('utf8'),
    diffBytes: diff.length,
    diffTruncated: diff.length > RESTORE_DIFF_MAX_BYTES,
  });
  return { removed, ignored };
}
