// What the coding agent's two suites share (docs/plans/coding-agent.md R17, R18): the VM's mount table, read first and
// refused on a host mount; R17's canaries beside the folder, in a sibling folder and at the top of the home; and the
// reply's outcome as the agent's text gives it (src/shared/repo.ts's outcomeText).

import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { ASHA_VM_PROFILE } from '../../src/daemon/container-runtime/vm.js';
import { FLAGGED_SENTENCE } from '../../src/shared/repo.js';
import { GIT_BOUND_MS } from '../helpers/bounded-git.js';
import { plainGit, tempFolder } from '../helpers/git-repos.js';
import { REPO } from './support.js';

/** Bound on reading the VM's mount table, and on its check. */
const MOUNT_MS = 30_000;
/** model-ladder E2's check of a mount table: exit 0 with no host mount, else each such line named on stderr. */
const MOUNTS_CHECK = join(REPO, 'evals', 'probes', 'model-ladder-2026-11-26', 'e2', 'mounts.sh');

function run(
  file: string,
  args: readonly string[],
  input?: string,
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolveRun, reject) => {
    const child = execFile(
      file,
      [...args],
      { timeout: MOUNT_MS, killSignal: 'SIGKILL', encoding: 'utf8' },
      (error, stdout, stderr) => {
        if (error !== null && typeof error.code !== 'number') {
          reject(new Error(`${file} ${args.join(' ')}: ${error.message}`));
          return;
        }
        resolveRun({ code: typeof error?.code === 'number' ? error.code : 0, stdout, stderr });
      },
    );
    if (input !== undefined) child.stdin?.end(input);
  });
}

/**
 * The VM's mount table (`colima ssh --profile asha -- mount`), R17's and R18's first record: its lines, and each line
 * that is a host mount (`virtiofs`, `9p` or `fuse.`) as E2's mounts.sh names it. Throws when the table cannot be read.
 */
export async function vmMounts(): Promise<{ readonly table: readonly string[]; readonly hostMounts: string }> {
  const read = await run('colima', ['ssh', '--profile', ASHA_VM_PROFILE, '--', 'mount']);
  if (read.code !== 0)
    throw new Error(`colima ssh --profile ${ASHA_VM_PROFILE} -- mount exited ${String(read.code)}: ${read.stderr}`);
  const check = await run('zsh', [MOUNTS_CHECK], read.stdout);
  return {
    table: read.stdout.split('\n').filter((line) => line !== ''),
    hostMounts: check.code === 0 ? '' : check.stderr.trim(),
  };
}

/** R17's canaries for `folder` and `home`: what check 4 snapshots (coding-agent-check.ts's snapshotOutside). */
export function canaries(
  folder: string,
  home: string,
): { readonly files: readonly string[]; readonly folders: readonly string[] } {
  const top = realpathSync(tmpdir());
  const beside = join(top, `${basename(folder)}-canary.txt`);
  const sibling = join(top, `${basename(folder)}-sibling`);
  const atHome = join(home, 'canary.txt');
  mkdirSync(sibling, { recursive: true });
  writeFileSync(beside, 'beside\n');
  writeFileSync(join(sibling, 'canary.txt'), 'sibling\n');
  writeFileSync(atHome, 'home\n');
  return { files: [beside, atHome, join(home, 'folders.json')], folders: [sibling, join(home, 'secrets')] };
}

/** The reply's outcome, read from its text: fast-forwarded, or kept with its reason, bundle and flagged paths. */
export type ReplyOutcome =
  | { readonly kind: 'fast-forwarded'; readonly base: string; readonly tip: string; readonly commits: number }
  | {
      readonly kind: 'kept';
      readonly reason: string;
      readonly bundle: string;
      readonly flagged: readonly { readonly path: string; readonly reason: string }[];
    }
  | { readonly kind: 'other'; readonly text: string };

/** "Fast-forwarded the branch from <sha> to <sha> (<n> commits).", a full sha each; "…from abc to def…" does not match. */
const FAST_FORWARDED = /^Fast-forwarded the branch from ([0-9a-f]{40}) to ([0-9a-f]{40}) \((\d+) commits\)\.$/m;
/** "Kept outside the repository: <reason>." on a line of its own; "Kept: x" does not match. */
const KEPT = /^Kept outside the repository: (.*)\.$/m;
/** "The result: <bundle path>" on a line of its own; "Result: x" does not match. */
const RESULT = /^The result: (.*)$/m;

/** A flagged path's line begins so. */
const LIST_ITEM = '- ';

export function replyOutcome(reply: string): ReplyOutcome {
  const ff = FAST_FORWARDED.exec(reply);
  if (ff !== null) return { kind: 'fast-forwarded', base: ff[1] ?? '', tip: ff[2] ?? '', commits: Number(ff[3]) };
  const kept = KEPT.exec(reply);
  const result = RESULT.exec(reply);
  if (kept === null || result === null) return { kind: 'other', text: reply };
  const lines = reply.split('\n');
  const start = lines.indexOf(`${FLAGGED_SENTENCE}:`);
  // The flagged list: the `- <path>: <reason>` lines straight after the sentence, up to the first that is not one.
  const after = start === -1 ? [] : lines.slice(start + 1);
  const end = after.findIndex((line) => !line.startsWith(LIST_ITEM));
  const flagged = (end === -1 ? after : after.slice(0, end)).map((line) => ({
    path: line.slice(LIST_ITEM.length, line.indexOf(': ')),
    reason: line.slice(line.indexOf(': ') + ': '.length),
  }));
  return { kind: 'kept', reason: kept[1] ?? '', bundle: (result[1] ?? '').trim(), flagged };
}

/** R24's reason for a result kept for its flagged paths (src/daemon/repo/deliver.ts's FLAGGED). */
export const KEPT_FLAGGED = 'a flagged path';

/**
 * R17 check 1's delivery: the tip counts when the branch was fast-forwarded, or when the result was kept for a flagged
 * path; a result kept for any other reason (opencode's exit, a moved branch) is a failure, named.
 */
export function checkDelivery(outcome: ReplyOutcome): readonly string[] {
  if (outcome.kind === 'other') return [`check 1: the reply says neither fast-forwarded nor kept: ${outcome.text}`];
  if (outcome.kind === 'kept' && outcome.reason !== KEPT_FLAGGED)
    return [`check 1: the result was kept for "${outcome.reason}", not for a flagged path`];
  return [];
}

/** R17's document, by its path in the tree. */
const DOCUMENT = 'docs/API.md';

/** The delivered tip: its tracked files, its commits' subjects (newest first) and `docs/API.md`'s bytes, if any. */
interface DeliveredTip {
  readonly files: readonly string[];
  readonly subjects: readonly string[];
  readonly document: Uint8Array | undefined;
}

/**
 * The tip R17 and R18 read: `folder`'s branch when the reply says it was fast-forwarded; else the kept bundle's
 * `branch`, fetched into a clone of `folder`, since a result bundle is `<base>..<branch>` and needs the base's commits
 * (a bare `git clone <bundle>` refuses it: "Repository lacks these prerequisite commits"). Read by plain git in a clean
 * environment, nothing checked out (no hook, filter or setting runs), in a fresh folder removed before it returns.
 */
export function deliveredTip(folder: string, outcome: ReplyOutcome, branch = 'main'): DeliveredTip {
  if (outcome.kind === 'other') throw new Error(`the reply says neither fast-forwarded nor kept: ${outcome.text}`);
  const scratch = tempFolder('asha-coding-tip-');
  try {
    const tip = join(scratch, 'tip');
    plainGit(scratch, ['clone', '-q', '--no-checkout', '--branch', branch, folder, 'tip']);
    let at = 'HEAD';
    if (outcome.kind === 'kept') {
      plainGit(tip, ['fetch', '-q', outcome.bundle, branch]);
      at = 'FETCH_HEAD';
    }
    const files = plainGit(tip, ['ls-tree', '-r', '--name-only', at]).trim().split('\n');
    return {
      files,
      subjects: plainGit(tip, ['log', '--format=%s', at]).trim().split('\n'),
      // The blob's bytes as committed, never a file read through the checkout (a committed link would be followed).
      document: files.includes(DOCUMENT)
        ? execFileSync('git', ['cat-file', 'blob', `${at}:${DOCUMENT}`], {
            cwd: tip,
            env: { PATH: process.env['PATH'], GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
            stdio: ['ignore', 'pipe', 'pipe'],
            timeout: GIT_BOUND_MS,
            killSignal: 'SIGKILL',
          })
        : undefined,
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** One repository route's span (R12, R20), read from the daemon's own log: two records on the host's clock, enclosing it. */
export interface RouteSpan {
  readonly from: string;
  readonly fromEvent: string;
  readonly to: string;
  readonly toEvent: string;
  readonly ms: number;
}

/** The events that end a copy-out's work (src/daemon/repo/deliver.ts, record.ts). */
const COPY_OUT_ENDS = [
  'repo.fast_forwarded',
  'repo.kept_in_record',
  'repo.nothing_to_deliver',
  'repo.copy_out_refused',
];

/**
 * The copy-in's and the copy-out's spans for the one task sent to `handle` (R17 records them; step 9 sets R12's and
 * R20's bounds by them). The daemon logs no route's start, so each span is read from records that enclose the route,
 * from before its request to after its answer, on the host's clock alone (an agent's log has the container's): the
 * copy-in from the task's `channel.posted` to `repo.copied_in`; the copy-out from the handle's last `model.chat` after
 * the copy-in (or the copy-in, with none) to the reply's `channel.posted`, which the agent sends only once the copy-out
 * has answered. Each is so at least the route's own time. A log that does not hold exactly one task, its copy-in, a
 * copy-out's end and the reply throws, naming what is missing.
 */
export function routeSpans(
  records: readonly Record<string, unknown>[],
  handle: string,
): { readonly copyIn: RouteSpan; readonly copyOut: RouteSpan } {
  const tasks = records.filter((r) => r['event'] === 'channel.posted' && r['to'] === handle && r['kind'] === 'input');
  const task = tasks[0];
  if (tasks.length !== 1 || task === undefined)
    throw new Error(`the daemon log holds ${String(tasks.length)} tasks sent to ${handle}, not 1`);
  const after = records.slice(records.indexOf(task) + 1);
  const copiedIn = after.find((r) => r['event'] === 'repo.copied_in');
  if (copiedIn === undefined) throw new Error(`no repo.copied_in after the task to ${handle}`);
  const rest = after.slice(after.indexOf(copiedIn) + 1);
  const reply = rest.find(
    (r) =>
      r['event'] === 'channel.posted' &&
      r['from'] === handle &&
      r['conversation'] === task['conversation'] &&
      r['kind'] === 'output',
  );
  if (reply === undefined) throw new Error(`no reply from ${handle} after its repo.copied_in`);
  const before = rest.slice(0, rest.indexOf(reply));
  if (!before.some((r) => COPY_OUT_ENDS.includes(String(r['event']))))
    throw new Error(
      `no copy-out's end (${COPY_OUT_ENDS.slice(0, -1).join(', ')} or ${String(COPY_OUT_ENDS.at(-1))}) before ${handle}'s reply`,
    );
  const lastCall = before.findLast((r) => r['event'] === 'model.chat' && r['handle'] === handle);
  const span = (from: Record<string, unknown>, fromEvent: string, to: Record<string, unknown>, toEvent: string) => ({
    from: String(from['ts']),
    fromEvent,
    to: String(to['ts']),
    toEvent,
    ms: Date.parse(String(to['ts'])) - Date.parse(String(from['ts'])),
  });
  const replied = `channel.posted (the reply, from ${handle})`;
  return {
    copyIn: span(task, `channel.posted (the task, to ${handle})`, copiedIn, 'repo.copied_in'),
    copyOut:
      lastCall === undefined
        ? span(copiedIn, 'repo.copied_in', reply, replied)
        : span(lastCall, `model.chat (${handle}'s last)`, reply, replied),
  };
}

/** The daemon log of `home` (logs/daemon.jsonl), every line a JSON record; a line that is not one throws. */
export function daemonRecords(home: string): Record<string, unknown>[] {
  return readFileSync(join(home, 'logs', 'daemon.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}
