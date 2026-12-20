// The director's real ports (docs/plans/archive/coding-team.md R4, R12–R17, R21, R33): what protocol.ts's run is given in the
// container. Git through the director's list (git.ts), commands of record through runCommandOfRecord with the ignored
// paths equalized before and the tree restored after (R13), R14's session check, a member's consult awaited until its
// gather and its answer taken (Consults, takeAnswer), the record written by exclusive create under /director/record/,
// the result bundle and the record's pack in /result/, the copy-in and copy-out through the repository routes, and
// R36's install through the daemon's install route, its change read from git status and its bytes from the manifest.

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { constants, lstatSync, readFileSync } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, open, readdir, readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import type { AgentContext } from '../../../src/agent-sdk/index.js';
import { HarnessRequestError } from '../../../src/agent-sdk/index.js';
import type { FolderTaskHarness } from '../../../src/agent-sdk/folder-task.js';
import { RECORD_LAYOUT } from '../../../src/shared/coding-team-record.js';
import type { Delivery } from '../../../src/shared/protocol.js';
import { RECORD_ARCHIVE, type RepoRefusal } from '../../../src/shared/repo.js';
import type { InstallAnswer, InstallRequest } from '../../../src/shared/workspace.js';
import { takeAnswer, type Member, type TakenAnswer } from './answers.js';
import { restoreTree, runCommandOfRecord, type CommandDeps } from './commands.js';
import type { Consults } from './consults.js';
import { clone, runGit, type Run } from './git.js';
import type { DirectorPorts } from './protocol.js';
import { packRecord } from './record.js';
import { checkSession } from './sessions.js';
import { equalize, ignoredPaths, listManifest, NO_SNAPSHOT, takeSnapshot, type Snapshot } from './snapshot.js';

/**
 * The longest a member's consult may take (R27; the lead's calls under the owner's 2026-11-26 instruction, Answered 39
 * and 58): the six member recipes' largest `messageTimeoutMs`, 1,290,000 (R27's rule over step 11's DeepSeek records,
 * `opencodeBoundMs` 1,260,000, and `MEMBER_TASK_FIXED_MS` 30,000). `tests/unit/coding-team-pack.test.ts` "recipes"
 * holds it equal to the recipes', and holds the director's progress bound above the longest step it may start.
 */
export const CONSULT_BOUND_MS = 1_290_000;

/** The container's places: the channel's space, and /result, where the copy-out takes the bundle (coding-agent R12). */
const PLACES = { channel: '/channel', result: '/result' } as const;
/** A record file's mode and its folders', root's alone; the result bundle's, read-only. */
const RECORD_FILE_MODE = 0o600;
const RECORD_DIR_MODE = 0o700;
const BUNDLE_MODE = 0o400;
/** A rule file R15 keeps: a regular file of at most 1 MiB. */
const RULE_MAX_BYTES = 1_048_576;
/** The most a director git call may print: the diffs a round reviews (R19). */
const RUN_MAX_BUFFER = 268_435_456;
/** The nonce's bytes: 32 hex (R19). */
const NONCE_BYTES = 16;

/** Node's process layer for the director's own programs: the exact argv and environment, bounded, SIGKILL past it. */
export const nodeRun: Run = (call) =>
  new Promise((resolve, reject) => {
    const [program, ...args] = call.argv;
    if (program === undefined) {
      reject(new Error('the director ran an empty argument list'));
      return;
    }
    execFile(
      program,
      args,
      { env: { ...call.env }, timeout: call.timeoutMs, killSignal: 'SIGKILL', maxBuffer: RUN_MAX_BUFFER },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ code: 0, stdout, stderr });
          return;
        }
        if (typeof error.code === 'number' && error.killed !== true) {
          resolve({ code: error.code, stdout, stderr });
          return;
        }
        reject(
          new Error(`${call.argv.join(' ')} did not exit within ${String(call.timeoutMs)} ms or could not start`, {
            cause: error,
          }),
        );
      },
    );
  });

/** Writes `text` at `path`, its folders made first, by exclusive create with no link followed (R21). */
async function writeNew(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: RECORD_DIR_MODE });
  const out = await open(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    RECORD_FILE_MODE,
  );
  try {
    await out.writeFile(text);
  } finally {
    await out.close();
  }
}

/**
 * R15's evidence: line `line` (from 1) of the file at `path` under `root`, read by lstat as a regular file of at most
 * 1 MiB, or undefined when it is none or has no such line.
 */
export function evidenceLine(root: string, path: string, line: number): string | undefined {
  let info;
  try {
    info = lstatSync(join(root, path));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  if (!info.isFile() || info.size > RULE_MAX_BYTES || line < 1) return undefined;
  return readFileSync(join(root, path), 'utf8').split('\n')[line - 1];
}

/** A path's lstat, or undefined when it is not there. */
async function lstatOrNone(path: string): Promise<Awaited<ReturnType<typeof lstat>> | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** What the ports are made from: the delivery in hand, its context, the routes, the consults and the places. */
export interface PortsProps {
  readonly delivery: Delivery;
  readonly context: AgentContext;
  readonly harness: FolderTaskHarness;
  readonly consults: Pick<Consults, 'ask'>;
  /** R36's install route (folder-harness.ts workspaceInstall). */
  readonly install: (request: InstallRequest) => Promise<InstallAnswer | RepoRefusal>;
  readonly deps: CommandDeps;
  /** PLACES unless a test names its own. */
  readonly places?: { readonly channel: string; readonly result: string };
}

/** The director's ports for one run. */
export function directorPorts(props: PortsProps): DirectorPorts {
  const { deps, context, delivery } = props;
  const record = deps.records.record;
  const places = props.places ?? PLACES;
  const resultBundle = join(places.result, 'result.bundle');
  const root = deps.director.workTree;
  const git = (args: readonly string[]) => runGit(deps.run, deps.director, args);
  let snapshot: Snapshot = NO_SNAPSHOT;
  let seq = 0;
  let base = '';
  const ask = async (member: Member, text: string): Promise<TakenAnswer> => {
    const answer = await props.consults.ask(member, text);
    if (answer.outcome !== 'answered')
      return { kind: 'failed', reason: `the ${member}'s consult ended ${answer.outcome}: ${answer.detail}` };
    return takeAnswer({ member, text: answer.text, channelDir: places.channel, recordDir: record });
  };
  return {
    progress: async (step) => {
      await context.post({ conversation: delivery.message.conversation, kind: 'status', text: `step: ${step}` });
    },
    sizeAllowance: async () => {
      try {
        await context.size({ units: { run: 1 } });
        return true;
      } catch (error) {
        if (!(error instanceof HarnessRequestError)) throw error;
        deps.log.warn('director.size_refused', { error: error.message });
        return false;
      }
    },
    copyIn: async () => {
      const answer = await props.harness.copyIn(delivery.traceparent);
      if (answer.ok) base = answer.base;
      return answer;
    },
    clone: (branch) => clone(deps.run, branch, deps.director),
    ask,
    read: (copy) => readFile(copy, 'utf8'),
    evidence: (path, line) => evidenceLine(root, path, line),
    ruleFile: async (path) => {
      const info = await lstatOrNone(join(root, path));
      if (info?.isFile() !== true || info.size > RULE_MAX_BYTES) return undefined;
      return readFile(join(root, path), 'utf8');
    },
    // The step's manager, inputs and bound alone: its evidence is the director's (R36).
    install: (step) => props.install({ manager: step.manager, inputs: step.inputs, timeoutMs: step.timeoutMs }),
    installed: async () => {
      const changed = (await git(['status', '--porcelain=v1', '-z'])).stdout !== '';
      const ignored = ignoredPaths((await git(['status', '--porcelain=v1', '-z', '--ignored'])).stdout);
      return { changed, bytes: listManifest(root, ignored).bytes };
    },
    snapshot: async () => {
      const ignored = ignoredPaths((await git(['status', '--porcelain=v1', '-z', '--ignored'])).stdout);
      snapshot = takeSnapshot(root, deps.records.installed, ignored);
      return snapshot;
    },
    command: async (command) => {
      if (base === '') throw new Error(`command ${command.key} was asked for before the copy-in gave the base`);
      const ignored = ignoredPaths((await git(['status', '--porcelain=v1', '-z', '--ignored'])).stdout);
      equalize(root, deps.records.installed, snapshot, ignored);
      seq += 1;
      const outcome = await runCommandOfRecord(deps, command, seq, base);
      await restoreTree(deps, snapshot, `after command ${String(seq)} ${command.key}`);
      return {
        key: command.key,
        exit: outcome.record.exit,
        signal: outcome.record.signal,
        boundHit: outcome.record.boundHit,
        failed: outcome.failed,
        overSize: outcome.overSize,
        output: outcome.output.toString('utf8'),
      };
    },
    session: (rules) => checkSession(deps, rules),
    restore: async (reason, commit) => {
      await restoreTree(deps, snapshot, reason, commit);
    },
    head: async () => (await git(['rev-parse', 'HEAD'])).stdout.trim(),
    diffs: async (commit, previous) => {
      const diff = ['diff', '--no-ext-diff', '--no-textconv', '--binary'];
      return {
        nameStatusZ: (
          await git(['diff', '--no-ext-diff', '--no-textconv', '-z', '--name-status', '--no-renames', base, commit])
        ).stdout,
        fromBase: (await git([...diff, base, commit])).stdout,
        fromPrevious: previous === null ? null : (await git([...diff, previous, commit])).stdout,
      };
    },
    nonce: () => randomBytes(NONCE_BYTES).toString('hex'),
    voided: (input) => {
      deps.log.warn('director.consult_voided', { file: input.file, recorded: input.recorded, now: input.now });
    },
    channel: places.channel,
    write: (name, text) => writeNew(join(record, name), text),
    keepRound: async (round, log) => {
      const folder = join(places.channel, `round-${String(round)}`);
      const into = join(record, RECORD_LAYOUT.rounds, String(round));
      await mkdir(into, { recursive: true, mode: RECORD_DIR_MODE });
      const names = (await readdir(folder)).filter((n) => !n.startsWith('rule-'));
      await Promise.all(
        names.map(async (n) => {
          const info = await lstat(join(folder, n));
          if (!info.isFile()) throw new Error(`the round's folder holds ${n}, which is no regular file`);
          await copyFile(join(folder, n), join(into, n), constants.COPYFILE_EXCL);
        }),
      );
      await writeNew(join(into, 'log.json'), log);
    },
    bundle: async (from, branch) => {
      const tip = (await git(['rev-parse', `refs/heads/${branch}`])).stdout.trim();
      if (tip === from) return false;
      await git(['bundle', 'create', '-q', resultBundle, `${from}..refs/heads/${branch}`]);
      await chmod(resultBundle, BUNDLE_MODE);
      return true;
    },
    commits: async (from) => {
      const out = (await git(['log', '--reverse', '--format=%H%x00%s%x00', `${from}..HEAD`])).stdout;
      const parts = out.split('\0').map((p) => p.trim());
      return parts.flatMap((sha, i) => (i % 2 === 0 && sha !== '' ? [{ sha, subject: parts[i + 1] ?? '' }] : []));
    },
    pack: () => packRecord(record, join(places.result, basename(RECORD_ARCHIVE))),
    copyOut: (request) => props.harness.copyOut(request, delivery.traceparent),
    reply: async (text) => {
      await context.post({ conversation: delivery.message.conversation, kind: 'output', text });
    },
  };
}
