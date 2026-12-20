// The coding image's task (docs/plans/archive/coding-agent.md R8, R9, R12's clone, R14, R16's agent records, R21's busy reply,
// R25's agent half): R8's environment and `OPENCODE_CONFIG_CONTENT`, R9's refusal to start when /channel or
// /workspace is writable by others, and the task loop, `runFolderTask`, the build notes' nine steps, every program of a
// task spawned as uid 1001 and the SDK itself running no git. The task's folders are under /tmp/opencode-task/, inside
// the agent's own container: the owner's answer to record `coding-agent-task-folder`, 2026-11-26, is that the linter's
// rules for paths do not apply to paths inside an agent's container (eslint.config.mjs).
//
// The values are v1.19.4's, as the probe ran them (evals/probes/coding-agent-2026-11-25/runner-image.mjs).

import { constants } from 'node:fs';
import { lstat, open, readdir, readFile, rm, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';

import { DEFAULT_MAX_TOKENS, type Delivery, type PostRequest } from '../shared/protocol.js';
import {
  BUNDLE_MAX_BYTES,
  outcomeText,
  type CopyInAnswer,
  type CopyOutAnswer,
  type CopyOutRequest,
  type RepoRefusal,
  type TeamCopyOutRequest,
} from '../shared/repo.js';
import type { AgentLog } from './log.js';
import { SHIM_PORT, type ShimTask } from './loop-shim.js';

/** The provider name opencode is given (R8): the only one `enabled_providers` admits. */
const PROVIDER = 'asha';

/** opencode's API key for the shim: a fixed placeholder, never the run's token, which the shim alone holds. */
const SHIM_API_KEY = 'unused';

/** What a task's opencode configuration is made from (R8). */
export interface OpencodeConfigInput {
  /** `data[0].id` of `GET /agent/v1/models`, read at the task's start. */
  readonly modelId: string;
  /** opencode's headerTimeout: the welcome's firstChunkBoundMs plus LOOP_SILENCE_MARGIN_MS (folderTaskBounds). */
  readonly headerTimeoutMs: number;
  /** opencode's chunkTimeout: the welcome's idleBoundMs plus LOOP_SILENCE_MARGIN_MS. */
  readonly chunkTimeoutMs: number;
  /** The welcome's contextSize. */
  readonly contextSize: number;
  /** The welcome's maxTokens, absent when the recipe names none. */
  readonly maxTokens?: number;
}

/**
 * `OPENCODE_CONFIG_CONTENT` (R8): the provider `asha` at the shim, its one model named as both `model` and
 * `small_model`, with `tool_call` true and its limits from the welcome. Its whole-call `timeout` is off, and its two
 * silence timeouts are the model's own bounds with the margin (R8 as amended 2026-11-26 for the owner's record
 * `model-ladder-call-timeout`, (a)).
 */
export function opencodeConfigContent(input: OpencodeConfigInput): string {
  const model = `${PROVIDER}/${input.modelId}`;
  return JSON.stringify({
    $schema: 'https://opencode.ai/config.json',
    provider: {
      [PROVIDER]: {
        npm: '@ai-sdk/openai-compatible',
        name: PROVIDER,
        options: {
          baseURL: `http://127.0.0.1:${String(SHIM_PORT)}/v1`,
          apiKey: SHIM_API_KEY,
          timeout: false,
          headerTimeout: input.headerTimeoutMs,
          chunkTimeout: input.chunkTimeoutMs,
        },
        models: {
          [input.modelId]: {
            name: input.modelId,
            tool_call: true,
            // The window as limit.input, so opencode keeps COMPACTION_RESERVED_TOKENS free when it compacts, not
            // the whole output figure, which may be near the window (model-ladder R28 (b)).
            limit: { context: input.contextSize, input: input.contextSize, output: outputFigure(input) },
          },
        },
      },
    },
    model,
    small_model: model,
    compaction: { reserved: COMPACTION_RESERVED_TOKENS },
  });
}

/** A path R9 says no other user may write is writable by others: the coding agent does not start. */
export class WritableByOthers extends Error {
  constructor(
    readonly path: string,
    mode: number,
  ) {
    super(
      `${path} is writable by others (mode ${(mode & 0o7777).toString(8).padStart(4, '0')}): the coding agent does not start (docs/plans/archive/coding-agent.md R9)`,
    );
    this.name = 'WritableByOthers';
  }
}

/** The permission bit for "others may write". */
const OTHERS_WRITE = 0o002;

/** Throws WritableByOthers naming the first of `paths` others may write (R9: `/channel`, `/workspace`). */
export async function refuseWritableByOthers(
  paths: readonly string[],
  modeOf: (path: string) => Promise<number> = async (path) => (await stat(path)).mode,
): Promise<void> {
  for (const path of paths) {
    const mode = await modeOf(path);
    if ((mode & OTHERS_WRITE) !== 0) throw new WritableByOthers(path, mode);
  }
}

/** The task's own folder, made and removed as uid 1001 for each task (R8, R14). */
export const TASK_DIR = '/tmp/opencode-task';
/** Its four folders, made as uid 1001 with `mkdir -p` and these as separate arguments (the build notes' step 4). */
export const TASK_FOLDERS = taskFolders(TASK_DIR);

/** The four folders of a task's folder, in that order. */
export function taskFolders(taskDir: string): readonly [string, string, string, string] {
  return [`${taskDir}/data`, `${taskDir}/state`, `${taskDir}/cache`, `${taskDir}/tmp`];
}

/** The committer and author of every commit a task makes (R8). */
const GIT_NAME = 'asha coding agent';
const GIT_EMAIL = 'coding-agent@asha.invalid';

/**
 * R8's environment of every program a task runs as uid 1001, exactly: nothing of the SDK's own environment, which
 * alone holds the token (R9). `PATH` is the probe's (runner-image.mjs), opencode's folder first. A fresh object each
 * call, so no spawn's change reaches another.
 */
export function taskEnvironment(taskDir: string = TASK_DIR): Record<string, string> {
  const [data, state, cache, tmp] = taskFolders(taskDir);
  return {
    PATH: '/opt/opencode/bin:/usr/local/bin:/usr/bin:/bin',
    HOME: '/home/opencode',
    XDG_CONFIG_HOME: '/home/opencode/.config',
    XDG_DATA_HOME: data,
    XDG_STATE_HOME: state,
    XDG_CACHE_HOME: cache,
    TMPDIR: tmp,
    SHELL: '/bin/bash',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: GIT_NAME,
    GIT_COMMITTER_NAME: GIT_NAME,
    GIT_AUTHOR_EMAIL: GIT_EMAIL,
    GIT_COMMITTER_EMAIL: GIT_EMAIL,
    OPENCODE_DISABLE_PROJECT_CONFIG: '1',
    OPENCODE_DISABLE_CLAUDE_CODE: '1',
    OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_DISABLE_LSP_DOWNLOAD: '1',
    // npm asks the registry for its own manifest on every run unless told not to (model-ladder E2's run2).
    npm_config_update_notifier: 'false',
  };
}

/**
 * opencode's own environment (R8): the task's, and for this task alone `OPENCODE_CONFIG_CONTENT` and
 * `OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX`, the output figure, without which opencode asks each call for at most 32,000
 * (model-ladder R28 (b); opencode v1.19.4 `packages/opencode/src/provider/transform.ts` lines 18 and 1481–1483).
 */
export function opencodeEnvironment(input: OpencodeConfigInput, taskDir: string = TASK_DIR): Record<string, string> {
  return {
    ...taskEnvironment(taskDir),
    OPENCODE_CONFIG_CONTENT: opencodeConfigContent(input),
    OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX: String(outputFigure(input)),
  };
}

/** The most tokens one call may write (R8): the welcome's maxTokens — a laddered rung's output figure — or the default. */
function outputFigure(input: OpencodeConfigInput): number {
  return input.maxTokens ?? DEFAULT_MAX_TOKENS;
}

/**
 * opencode's `compaction.reserved` (coding-agent's figures; model-ladder R28 (c)): the room it leaves before it
 * compacts, three times the longest answer any of model-ladder E2's sessions wrote, 4,096 tokens (its run3, the output
 * figure the probe ran at), so 12,288; written by model-ladder's step 7.
 */
export const COMPACTION_RESERVED_TOKENS = 12_288;

/** The uid and gid every program of a task runs as (R9). */
export const TASK_UID = 1001;
/** How long the kill's confirmation polls `/proc` for a process of the task's uid (R14). */
export const KILL_CONFIRM_MS = 10_000;
/** The poll's interval (the build notes' step 6). */
const KILL_POLL_MS = 100;
/** The longest message one opencode prompt takes, in bytes (R14). */
export const PROMPT_MAX_BYTES = 100_000;
/** The most bytes of opencode's output a task logs (R16). */
const OUTPUT_LOG_MAX_BYTES = 1_048_576;
/** The clone's bound (R14). */
const CLONE_BOUND_MS = 120_000;
/** The record step's bound: the commit, the result bundle and the second kill (R14). */
const RECORD_BOUND_MS = 240_000;
/** opencode, as the image installs it (the build notes' Dockerfile). */
const OPENCODE = '/opt/opencode/bin/opencode';

/** R14's and R21's replies, in their words. */
const PROMPT_TOO_LONG = `the task is longer than one opencode prompt may be (${PROMPT_MAX_BYTES.toLocaleString('en-US')} bytes)`;
const NOT_STOPPED = "could not stop the task's processes; nothing delivered";
/** R21's reply to a message that arrives while a task runs. */
export function busyText(inHand: Pick<Delivery, 'deliveryId'>): string {
  return `busy: a task is running (${inHand.deliveryId}); send this again when it has answered`;
}

/** The container's places the task uses; a test names its own. */
export interface FolderTaskPaths {
  /** `/work`: the clone, owned by the task's uid. */
  readonly work: string;
  /** `/bundle/base.bundle`: the copy-in, root's at 0444. */
  readonly bundle: string;
  /** `/result`: root's at 0700, where root puts `result.bundle` for the copy-out. */
  readonly result: string;
  /** `/tmp/opencode-task`. */
  readonly taskDir: string;
}

const CONTAINER_PATHS: FolderTaskPaths = {
  work: '/work',
  bundle: '/bundle/base.bundle',
  result: '/result',
  taskDir: TASK_DIR,
};

/** How a program a task spawns is run: as the task's uid, in `cwd`, with exactly `env`, standard input closed. */
export interface TaskSpawnOptions {
  readonly uid: number;
  readonly gid: number;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}

/** A program a task spawned: its output, its end and its kill (SIGKILL). */
export interface TaskChild {
  readonly stdout: AsyncIterable<Buffer | string>;
  readonly stderr: AsyncIterable<Buffer | string>;
  readonly exited: Promise<{ readonly code: number | null; readonly signal: string | null }>;
  kill(): void;
}

/** The daemon's half, through the harness (R12, R20, R8's model id). */
export interface FolderTaskHarness {
  copyIn(traceparent: string): Promise<CopyInAnswer | RepoRefusal>;
  /** A single agent's body, or a workspace team's director's (docs/plans/archive/coding-team.md R5), whose answer names its record. */
  copyOut(request: CopyOutRequest | TeamCopyOutRequest, traceparent: string): Promise<CopyOutAnswer | RepoRefusal>;
  /** `data[0].id` of `GET /agent/v1/models`. */
  modelId(): Promise<string>;
}

/** What the loop is given, injected so A14 runs without a container (the build notes' step by step). */
export interface FolderTaskDeps {
  readonly spawn: (command: string, args: readonly string[], options: TaskSpawnOptions) => TaskChild;
  readonly harness: FolderTaskHarness;
  readonly shim: { startTask(task: ShimTask): void; endTask(): number };
  /** The pids of the task's uid still running (`processesOf`). */
  readonly processesLeft: () => Promise<readonly string[]>;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
  /** Calls `fire` after `ms`; returns its cancel. */
  readonly timer: (ms: number, fire: () => void) => () => void;
  readonly log: AgentLog;
  /** The container's places unless a test names its own. */
  readonly paths?: FolderTaskPaths;
  /** 1001 unless a test runs as its own uid. */
  readonly taskUid?: number;
  /** How root's reset reads `/work/.git` without following a link: `lstat` unless a test stands in for the owner. */
  readonly lstat?: (path: string) => Promise<{ isDirectory(): boolean; readonly uid: number }>;
}

/**
 * What a task's processes are run with, the harness and the shim aside: the part of FolderTaskDeps a coding team
 * member's session reuses too (docs/plans/archive/coding-team.md R12, R34).
 */
export type TaskDeps = Omit<FolderTaskDeps, 'harness' | 'shim'>;

/** The task's bounds, from the welcome (R4, R8, R14). */
export interface FolderTaskBounds {
  readonly callLimit: number;
  readonly opencodeBoundMs: number;
  /** The shim's and opencode's two silence bounds (R6, R8). */
  readonly headerTimeoutMs: number;
  readonly chunkTimeoutMs: number;
  readonly contextSize: number;
  readonly maxTokens?: number;
}

/**
 * The pids under `proc` whose `status` names `uid` as its real uid (R14's confirmation). `read` is `readFile` but in
 * a test, which cannot end a process between a file's open and its read.
 */
export async function processesOf(
  uid: number,
  proc = '/proc',
  read: (path: string) => Promise<string> = (path) => readFile(path, 'utf8'),
): Promise<readonly string[]> {
  const pids = (await readdir(proc)).filter((d) => /^\d+$/.test(d));
  const left: string[] = [];
  for (const pid of pids) {
    let status: string;
    try {
      status = await read(join(proc, pid, 'status'));
    } catch (error) {
      // A process that ended between the listing and the read has left: ENOENT when it was gone at the open, ESRCH
      // when Linux opened its status and it ended before the read (a29 run 3, the studio, 2026-11-27).
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ESRCH') continue;
      throw error;
    }
    if (new RegExp(`^Uid:\\s+${String(uid)}\\s`, 'm').test(status)) left.push(pid);
  }
  return left;
}

/** One program's run to its end: its exit and its output, killed at `boundMs`. */
interface Ran {
  readonly code: number | null;
  readonly signal: string | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly pastBound: boolean;
}

/** A refusal of the record step (R14), in its reason's words. */
class RecordFailed extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'RecordFailed';
  }
}

/** The task's uid's processes would not stop: the agent exits non-zero after its reply (R14). */
export class TaskProcessesLeft extends Error {
  constructor(pids: readonly string[]) {
    super(`processes of the task's uid were left after ${String(KILL_CONFIRM_MS)} ms: ${pids.join(', ')}`);
    this.name = 'TaskProcessesLeft';
  }
}

/** The loop's state for one delivery (or one coding team member's session, member-task.ts). */
export class Task<P extends { readonly taskDir: string } = FolderTaskPaths> {
  readonly uid: number;
  constructor(
    readonly deps: TaskDeps,
    readonly paths: P,
  ) {
    this.uid = deps.taskUid ?? TASK_UID;
  }

  /** The task's spawn options in `cwd`, with R8's environment and `extra`. */
  private options(cwd: string, extra: Readonly<Record<string, string>> = {}): TaskSpawnOptions {
    return { uid: this.uid, gid: this.uid, cwd, env: { ...taskEnvironment(this.paths.taskDir), ...extra } };
  }

  /** Runs one program as the task's uid to its end, killed at `boundMs`. */
  async run(command: string, args: readonly string[], boundMs: number, cwd = '/'): Promise<Ran> {
    const child = this.deps.spawn(command, args, this.options(cwd));
    return this.collect(child, boundMs);
  }

  async collect(child: TaskChild, boundMs: number): Promise<Ran> {
    let pastBound = false;
    const cancel = this.deps.timer(boundMs, () => {
      pastBound = true;
      child.kill();
    });
    try {
      const [stdout, stderr, end] = await Promise.all([text(child.stdout), text(child.stderr), child.exited]);
      return { ...end, stdout, stderr, pastBound };
    } finally {
      cancel();
    }
  }

  /** git as the task's uid, its failure a RecordFailed naming the step. */
  async git(what: string, args: readonly string[], boundMs: number): Promise<string> {
    const ran = await this.run('git', args, boundMs);
    if (ran.pastBound) throw new RecordFailed(`git could not ${what} within ${String(boundMs)} ms`);
    if (ran.code !== 0)
      throw new RecordFailed(`git could not ${what} (exit ${String(ran.code ?? ran.signal)}): ${ran.stderr.trim()}`);
    return ran.stdout;
  }

  /**
   * `kill -9 -1` as the task's uid, then `/proc` polled until none is left (R14); throws when one is. The kill and its
   * confirmation share one deadline, KILL_CONFIRM_MS from `since` (now, or when an earlier kill of the same stop began),
   * so a stop takes at most the 10,000 ms R14's sum budgets it, a hung `kill` included.
   */
  async killAndConfirm(since = this.deps.now()): Promise<void> {
    const remaining = (): number => KILL_CONFIRM_MS - (this.deps.now() - since);
    if (remaining() > 0) await this.run('kill', ['-9', '-1'], remaining());
    let left = await this.deps.processesLeft();
    while (left.length > 0 && remaining() > 0) {
      await this.deps.sleep(Math.min(KILL_POLL_MS, remaining()));
      left = await this.deps.processesLeft();
    }
    if (left.length > 0) throw new TaskProcessesLeft(left);
  }
}

/** A stream's whole text. */
async function text(stream: AsyncIterable<Buffer | string>): Promise<string> {
  let out = '';
  for await (const chunk of stream) out += chunk.toString();
  return out;
}

/** Step 1: every entry of `/work` removed (root), then the folder confirmed empty; a leftover result removed. */
async function emptyWork(paths: FolderTaskPaths): Promise<void> {
  for (const entry of await readdir(paths.work)) await rm(join(paths.work, entry), { recursive: true, force: true });
  const left = await readdir(paths.work);
  if (left.length > 0) throw new Error(`${paths.work} is not empty after it was emptied: ${left.join(', ')}`);
  await rm(join(paths.result, 'result.bundle'), { force: true });
}

/** The git directory's settings R14 removes after opencode. */
const RESET_REMOVED = ['config.worktree', 'info/attributes', 'commondir', 'objects/info/alternates', 'hooks'] as const;
/** The only settings `/work/.git/config` holds after the reset (R14). */
const RESET_CONFIG = '[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n';
/** Exclusive create, no link followed. */
const EXCLUSIVE = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;

/** Step 7's reset, as root (R14): `/work/.git` a real folder of the task's uid, its config root's 0444, the rest gone. */
async function resetGitSettings(task: Task): Promise<void> {
  const git = join(task.paths.work, '.git');
  const found = await (task.deps.lstat ?? lstat)(git).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  });
  if (found === undefined || !found.isDirectory() || found.uid !== task.uid)
    throw new RecordFailed(`${git} is not a folder of uid ${String(task.uid)}`);
  await unlink(join(git, 'config')).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  });
  const config = await open(join(git, 'config'), EXCLUSIVE, 0o444);
  try {
    await config.writeFile(RESET_CONFIG);
  } finally {
    await config.close();
  }
  for (const path of RESET_REMOVED) await rm(join(git, path), { recursive: true, force: true });
}

/** The copy's read size. */
const COPY_CHUNK_BYTES = 1 << 20;

/** Step 7's copy, as root (R14): the task's result bundle, checked, to `/result/result.bundle` at 0400. */
async function copyResult(paths: FolderTaskPaths): Promise<void> {
  // lstat, so a link there is refused, never followed; the task's uid may have removed or replaced the folder.
  const dir = await lstat(paths.taskDir).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  });
  if (dir === undefined || !dir.isDirectory()) throw new RecordFailed(`${paths.taskDir} is not a folder`);
  let source;
  try {
    // O_NONBLOCK, so that a FIFO the task's uid left there opens at once, to be refused below, where a blocking open
    // would wait for a writer that never comes; a regular file's reads are unchanged by it.
    source = await open(
      join(paths.taskDir, 'result.bundle'),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOOP')
      throw new RecordFailed('the result bundle is not a regular file');
    throw error;
  }
  try {
    const found = await source.stat();
    if (!found.isFile() || found.size > BUNDLE_MAX_BYTES)
      throw new RecordFailed('the result bundle is not a regular file of at most 1 GiB');
    const target = await open(join(paths.result, 'result.bundle'), EXCLUSIVE, 0o400);
    try {
      const buffer = Buffer.alloc(COPY_CHUNK_BYTES);
      for (;;) {
        const { bytesRead } = await source.read(buffer, 0, buffer.length, null);
        if (bytesRead === 0) break;
        await target.write(buffer, 0, bytesRead);
      }
    } finally {
      await target.close();
    }
  } finally {
    await source.close();
  }
}

/** One opencode session: its id (the delivery's, logged and its title), its one message, its folder and extra environment. */
export interface OpencodeSession {
  readonly id: string;
  readonly prompt: string;
  readonly cwd: string;
  /** Added to opencode's environment (a coding team member's OPENCODE_PERMISSION, coding-team R12). */
  readonly env?: Readonly<Record<string, string>>;
}

/** opencode's run (step 5): each line logged up to OUTPUT_LOG_MAX_BYTES, the last text event's text kept. */
export async function runOpencode(
  task: Task<{ readonly taskDir: string }>,
  bounds: Pick<
    FolderTaskBounds,
    'opencodeBoundMs' | 'headerTimeoutMs' | 'chunkTimeoutMs' | 'contextSize' | 'maxTokens'
  >,
  modelId: string,
  session: OpencodeSession,
): Promise<{
  readonly end: CopyOutRequest['opencode'];
  readonly lastText: string;
  readonly durationMs: number;
  /** When the bound's kill of every process of the task's uid began, if it ran: the first kill's deadline counts from it. */
  readonly killedAt?: number;
}> {
  const { deps, paths } = task;
  const delivery = { deliveryId: session.id };
  const base = opencodeEnvironment(
    {
      modelId,
      headerTimeoutMs: bounds.headerTimeoutMs,
      chunkTimeoutMs: bounds.chunkTimeoutMs,
      contextSize: bounds.contextSize,
      ...(bounds.maxTokens === undefined ? {} : { maxTokens: bounds.maxTokens }),
    },
    paths.taskDir,
  );
  const env = { ...base, ...session.env };
  const start = deps.now();
  const child = deps.spawn(OPENCODE, ['run', '--format', 'json', '--title', session.id, '--', session.prompt], {
    uid: task.uid,
    gid: task.uid,
    cwd: session.cwd,
    env,
  });
  let logged = 0;
  let truncated = false;
  let lastText = '';
  /** False once the bound has ended the read: a line that comes later is neither logged nor kept. */
  let reading = true;
  const lines = async (stream: AsyncIterable<Buffer | string>, name: 'stdout' | 'stderr'): Promise<void> => {
    let rest = '';
    const take = (line: string): void => {
      if (!reading) return;
      if (name === 'stdout') lastText = textOf(line) ?? lastText;
      logged += Buffer.byteLength(line) + 1;
      if (logged <= OUTPUT_LOG_MAX_BYTES)
        deps.log.info('opencode.output', { delivery: delivery.deliveryId, stream: name, line });
      else if (!truncated) {
        truncated = true;
        deps.log.warn('opencode.output_truncated', { delivery: delivery.deliveryId, maxBytes: OUTPUT_LOG_MAX_BYTES });
      }
    };
    for await (const chunk of stream) {
      const parts = (rest + chunk.toString()).split('\n');
      rest = parts.pop() ?? '';
      for (const line of parts) take(line);
    }
    if (rest !== '') take(rest);
  };
  // The bound ends the read of opencode's output as well as opencode: a process of the task's uid that holds opencode's
  // output open after it exits (the review's R1-RELIABILITY-001) cannot keep the task from its kill, copy-out and reply.
  let pastBound = false;
  let exited = false;
  const end = child.exited.then((ended) => {
    exited = true;
    return ended;
  });
  let deadline!: () => void;
  const passed = new Promise<'past'>(
    (resolve) =>
      (deadline = () => {
        resolve('past');
      }),
  );
  const cancel = deps.timer(bounds.opencodeBoundMs, () => {
    if (!exited) {
      pastBound = true;
      child.kill();
    }
    deadline();
  });
  try {
    const read = Promise.all([lines(child.stdout, 'stdout'), lines(child.stderr, 'stderr')]).then(
      () => 'read' as const,
    );
    let killedAt: number | undefined;
    if ((await Promise.race([read, passed])) === 'past') {
      reading = false;
      deps.log.warn('opencode.output_unclosed', { delivery: delivery.deliveryId, boundMs: bounds.opencodeBoundMs });
      // Every process of the task's uid, so that none keeps the output open; the confirmation is the next step's, inside
      // the same 10,000 ms (killAndConfirm's `since`).
      killedAt = deps.now();
      await task.run('kill', ['-9', '-1'], KILL_CONFIRM_MS);
    }
    const { code, signal } = await end;
    return {
      end: { exit: code, signal, pastBound },
      lastText,
      durationMs: deps.now() - start,
      ...(killedAt === undefined ? {} : { killedAt }),
    };
  } finally {
    cancel();
  }
}

/** A `{"type":"text","part":{"text":…}}` event's text, or undefined. */
function textOf(line: string): string | undefined {
  try {
    const event = JSON.parse(line) as { type?: unknown; part?: { text?: unknown } } | null;
    return event?.type === 'text' && typeof event.part?.text === 'string' ? event.part.text : undefined;
  } catch {
    // Not JSON: opencode's own line, logged and not an event.
    return undefined;
  }
}

/** A refusal's words for the reply: its reason, and what git or the check said when it said anything. */
function refusalText(refusal: RepoRefusal): string {
  return refusal.detail === '' ? refusal.reason : `${refusal.reason}\n${refusal.detail}`;
}

/** The reply's parts joined: the non-empty ones, a blank line apart. */
function joined(...parts: readonly string[]): string {
  return parts.filter((p) => p !== '').join('\n\n');
}

/**
 * One delivery's task (R14), the build notes' nine steps: `/work` emptied; the copy-in and the clone as the task's
 * uid; the model id; the task's folders; one opencode session, bounded; every process of the task's uid killed and
 * confirmed gone; root's reset of `/work/.git`'s settings; the commit of what is uncommitted, the result bundle and a
 * second kill; root's checked copy to `/result`; the copy-out; the reply; the task's folder removed. A refusal of the
 * copy-in is the reply, and nothing runs. Processes that will not stop are replied and thrown: the agent exits
 * non-zero, with no copy-out.
 */
export async function runFolderTask(
  delivery: Delivery,
  context: { readonly post: (request: PostRequest) => Promise<unknown> },
  bounds: FolderTaskBounds,
  deps: FolderTaskDeps,
): Promise<void> {
  const reply = async (body: string): Promise<void> => {
    await context.post({ conversation: delivery.message.conversation, kind: 'output', text: body });
  };
  if (Buffer.byteLength(delivery.message.text) > PROMPT_MAX_BYTES) {
    await reply(PROMPT_TOO_LONG);
    return;
  }
  const task = new Task(deps, deps.paths ?? CONTAINER_PATHS);
  const { paths } = task;
  await emptyWork(paths);
  const copied = await deps.harness.copyIn(delivery.traceparent);
  if (!copied.ok) {
    await reply(refusalText(copied));
    return;
  }
  const clone = await task.run(
    'git',
    ['clone', '--single-branch', '--branch', copied.branch, '--no-tags', paths.bundle, paths.work],
    CLONE_BOUND_MS,
  );
  if (clone.code !== 0 || clone.pastBound)
    throw new Error(
      `the clone of ${paths.bundle} failed (exit ${String(clone.code ?? clone.signal)}): ${clone.stderr.trim()}`,
    );
  const remote = await task.run('git', ['-C', paths.work, 'remote', 'remove', 'origin'], CLONE_BOUND_MS);
  if (remote.code !== 0 || remote.pastBound)
    throw new Error(
      `the clone's remote could not be removed (exit ${String(remote.code ?? remote.signal)}): ${remote.stderr.trim()}`,
    );
  const modelId = await deps.harness.modelId();
  const made = await task.run('mkdir', ['-p', ...taskFolders(paths.taskDir)], CLONE_BOUND_MS);
  if (made.code !== 0 || made.pastBound)
    throw new Error(
      `the task's folders could not be made (exit ${String(made.code ?? made.signal)}): ${made.stderr.trim()}`,
    );

  deps.shim.startTask({
    callLimit: bounds.callLimit,
    headerTimeoutMs: bounds.headerTimeoutMs,
    chunkTimeoutMs: bounds.chunkTimeoutMs,
    traceparent: delivery.traceparent,
  });
  let opencode: Awaited<ReturnType<typeof runOpencode>>;
  let calls: number;
  try {
    opencode = await runOpencode(task, bounds, modelId, {
      id: delivery.deliveryId,
      prompt: delivery.message.text,
      cwd: paths.work,
    });
  } finally {
    calls = deps.shim.endTask();
  }
  deps.log.info('opencode.exited', {
    delivery: delivery.deliveryId,
    exit: opencode.end.exit,
    signal: opencode.end.signal,
    durationMs: opencode.durationMs,
    calls,
  });
  await stopOrReply(task, reply, opencode.killedAt);

  const recorded = await recordChanges(task, copied, reply);
  const bundle = recorded.tip !== copied.base && recorded.reason === '';

  const answer = await deps.harness.copyOut({ bundle, opencode: opencode.end }, delivery.traceparent);
  await reply(
    joined(recorded.reason, opencode.lastText, answer.ok ? outcomeText(answer.outcome) : refusalText(answer)),
  );
  const removed = await task.run('rm', ['-rf', paths.taskDir], CLONE_BOUND_MS);
  if (removed.code !== 0 || removed.pastBound)
    throw new Error(
      `${paths.taskDir} could not be removed (exit ${String(removed.code ?? removed.signal)}): ${removed.stderr.trim()}`,
    );
}

/**
 * Steps 7 and 8 (R14): root's reset, then as the task's uid the commit of what is uncommitted and the result bundle,
 * within RECORD_BOUND_MS; the second kill, whether or not a git step failed; then root's checked copy. A failure is
 * the reply's first part, "could not record the task's changes: <the reason>", and leaves no bundle.
 */
async function recordChanges(
  task: Task,
  copied: CopyInAnswer,
  reply: (body: string) => Promise<void>,
): Promise<{ readonly tip: string; readonly reason: string }> {
  const { deps, paths } = task;
  const failure = (error: unknown): string => {
    if (!(error instanceof RecordFailed)) throw error;
    return `could not record the task's changes: ${error.message}`;
  };
  let tip = copied.base;
  let reason = '';
  try {
    await resetGitSettings(task);
    const deadline = deps.now() + RECORD_BOUND_MS;
    const left = (): number => Math.max(0, deadline - deps.now());
    const o = ['-C', paths.work, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'];
    const status = await task.git(
      'read the status',
      [...o, 'status', '--porcelain=v2', '--untracked-files=all'],
      left(),
    );
    if (status.trim() !== '') {
      await task.git('add the changes', [...o, 'add', '-A'], left());
      await task.git(
        'commit the changes',
        [...o, 'commit', '-q', '-m', 'asha: changes the task left uncommitted'],
        left(),
      );
    }
    tip = (await task.git('read the tip', [...o, 'rev-parse', 'HEAD'], left())).trim();
    if (tip !== copied.base) {
      await task.git(
        'bundle the result',
        [...o, 'bundle', 'create', join(paths.taskDir, 'result.bundle'), `${copied.base}..${copied.branch}`],
        left(),
      );
    }
  } catch (error) {
    reason = failure(error);
  }
  // The second kill, whether or not a git step failed (R14): what a failed step's program left is stopped too.
  await stopOrReply(task, reply);
  if (reason === '' && tip !== copied.base) {
    try {
      await copyResult(paths);
    } catch (error) {
      reason = failure(error);
    }
  }
  return { tip, reason };
}

/** The kill and its confirmation; when a process is left, the reply R14 gives, then the throw that ends the agent. */
async function stopOrReply(task: Task, reply: (body: string) => Promise<void>, since?: number): Promise<void> {
  try {
    await task.killAndConfirm(since);
  } catch (error) {
    if (error instanceof TaskProcessesLeft) await reply(NOT_STOPPED);
    throw error;
  }
}
