// A coding team member's session (docs/plans/archive/coding-team.md R12, R34; the build notes' "The member's session"): one
// headless opencode session per consult, as uid 1001 in /repo, with coding-agent R8's environment and R12's
// OPENCODE_PERMISSION, through coding-agent's shim within memberTask's call limit, bounded at its opencodeBoundMs.
// When it ends, however it ends, every process of uid 1001 is killed and confirmed gone (coding-agent R14); then its
// final text's last line is read as one of the member's forms, and a form naming a file takes
// /tmp/opencode-task/out/answer.json (answer.md for the coder's dispute) by lstat — out/ a folder and no link, the file
// a regular one of at most 1 MiB opened through no link, its real path in that same out/ — and writes it to
// /channel/<member>-<consult>.<json|md>, root's at 0444. Reuses folder-task.ts's runner, its
// opencode run and its kill. `answerConsult` is the member image's handler (images/coding-team-member/src/main.ts):
// the member its handle names, its recipe document from /workspace, the consult's number from the channel's files,
// the review round from the director's text and memberTask's bounds from the welcome.
//
// The lead's calls under the owner's 2026-11-26 instruction (docs/plans/archive/coding-team.md Answered 27): a failed session
// answers `session failed: <reason>`, no form, so the director counts it failed; opencode past its bound or exiting
// non-zero fails the session whatever it wrote; a BLOCKED line is answered as given, cut to 1,000 characters.

import { constants } from 'node:fs';
import { lstat, open, readdir, readFile, realpath } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { CALL_MAX_ANSWER_CHARS, LOOP_SILENCE_MARGIN_MS, type Delivery, type FolderTask } from '../shared/protocol.js';
import {
  PROMPT_MAX_BYTES,
  TASK_DIR,
  Task,
  runOpencode,
  taskFolders,
  type FolderTaskBounds,
  type TaskDeps,
} from './folder-task.js';
import type { AgentContext } from './index.js';
import type { ShimTask } from './loop-shim.js';

export type MemberName = 'analyst' | 'tester' | 'coder' | 'code-reviewer' | 'test-reviewer' | 'skeptic';

/** One member's forms (R12's table): the words that name a file and its extension, DONE, BLOCKED, and edit denial. */
interface MemberForms {
  readonly files: Readonly<Record<string, 'json' | 'md'>>;
  readonly done: boolean;
  readonly blocked: boolean;
  /** Its workspace is read-only, so its opencode's edit tools are denied (R9, R12). */
  readonly editDenied: boolean;
}

/** R12's table. */
export const MEMBER_FORMS: Readonly<Record<MemberName, MemberForms>> = {
  analyst: { files: { PROFILE: 'json' }, done: false, blocked: true, editDenied: true },
  tester: { files: { TESTS: 'json' }, done: false, blocked: true, editDenied: false },
  coder: { files: { DISPUTE: 'md' }, done: true, blocked: true, editDenied: false },
  'code-reviewer': { files: { FINDINGS: 'json' }, done: false, blocked: false, editDenied: true },
  'test-reviewer': { files: { FINDINGS: 'json' }, done: false, blocked: false, editDenied: true },
  skeptic: { files: { VERDICTS: 'json' }, done: false, blocked: false, editDenied: true },
};

/** The container's own places, which R12's OPENCODE_PERMISSION names whatever folders a test stands in with. */
const CONTAINER_TASK_DIR = TASK_DIR;
const CONTAINER_CHANNEL = '/channel';

/**
 * R12's OPENCODE_PERMISSION, exactly: every folder outside /repo denied but the answer folder and, in a review round's
 * consults, that round's inputs; `"edit": "deny"` for a member whose edit tools are denied.
 */
export function opencodePermission(session: { readonly member: MemberName; readonly round: number | null }): string {
  const outside: Record<string, string> = { '*': 'deny', [`${CONTAINER_TASK_DIR}/out/*`]: 'allow' };
  if (session.round !== null) outside[`${CONTAINER_CHANNEL}/round-${String(session.round)}/*`] = 'allow';
  return JSON.stringify({
    external_directory: outside,
    ...(MEMBER_FORMS[session.member].editDenied ? { edit: 'deny' } : {}),
  });
}

/** The most bytes an answer file holds (R12). */
const ANSWER_MAX_BYTES = 1_048_576;
/** A channel answer file's mode: root's, read by all, written by none (R12). */
const ANSWER_MODE = 0o444;
/** The bound on each of the session's own small programs (mkdir, rm). */
const STEP_BOUND_MS = 120_000;

/** One consult a member answers. */
interface MemberConsult {
  readonly member: MemberName;
  /** Its number among this member's consults, naming its channel file. */
  readonly consult: number;
  /** The review round whose inputs it may read, or null outside a review round. */
  readonly round: number | null;
  /** The member's workflow or brief, its recipe document's text (R12). */
  readonly document: string;
  /** The consult's text. */
  readonly text: string;
  readonly traceparent: string;
}

/** The session's places; the container's unless a test names its own. */
interface MemberPaths {
  readonly repo: string;
  readonly taskDir: string;
  readonly channel: string;
}

/** What a session is run with: the task's processes, the model id, the shim's task, and its places. */
export interface MemberSessionDeps extends TaskDeps {
  readonly harness: { modelId(): Promise<string> };
  readonly shim: { startTask(task: ShimTask): void; endTask(): number };
  readonly memberPaths?: MemberPaths;
}

/** A session's bounds: memberTask's (R34) in place of folderTask's, with the welcome's silence bounds and window. */
type MemberBounds = Pick<
  FolderTaskBounds,
  'callLimit' | 'opencodeBoundMs' | 'headerTimeoutMs' | 'chunkTimeoutMs' | 'contextSize' | 'maxTokens'
>;

/** A session that failed (R12): its reason, answered as `session failed: <reason>`. */
class SessionFailed extends Error {}

/** The final text's last line, read as one of the member's forms: the answer line, or the file the form names. */
function readForm(
  member: MemberName,
  finalText: string,
): { readonly line: string } | { readonly word: string; readonly ext: 'json' | 'md' } {
  const forms = MEMBER_FORMS[member];
  const last = finalText.trimEnd().split('\n').pop()?.trim() ?? '';
  // Its own words only: "constructor" is no file form, though every object answers it.
  const ext = Object.hasOwn(forms.files, last) ? forms.files[last] : undefined;
  if (ext !== undefined) return { word: last, ext };
  if (forms.done && last === 'DONE') return { line: last };
  // BLOCKED and a reason: "BLOCKED: no database" matches, "BLOCKED:" and "BLOCKED  x" do not.
  if (forms.blocked && /^BLOCKED: \S/.test(last))
    return { line: Array.from(last).slice(0, CALL_MAX_ANSWER_CHARS).join('') };
  throw new SessionFailed(`its last line is no form of ${member}`);
}

/** No link followed, and a FIFO opened at once to be refused, never waited on. */
const READ_NO_FOLLOW = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
/** Exclusive create, no link followed. */
const EXCLUSIVE = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;

/** An error's code, as Node's fs gives it. */
const codeOf = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;

/**
 * R12: the answer folder `<taskDir>/out`, a folder and no link, by lstat. Read once every process of uid 1001 is
 * gone, so nothing swaps it between this check and the read.
 */
async function answerFolder(out: string): Promise<void> {
  let found;
  try {
    found = await lstat(out);
  } catch (error) {
    if (codeOf(error) === 'ENOENT') throw new SessionFailed('it wrote no answer file');
    throw error;
  }
  if (found.isSymbolicLink()) throw new SessionFailed('its answer folder is a link');
  if (!found.isDirectory()) throw new SessionFailed('its answer folder is not a folder');
}

/**
 * R12: the answer file `<taskDir>/out/<name>`, a regular file of at most 1 MiB opened through no link, whose real path
 * is that name in the task's own answer folder (a task folder swapped for a link is refused), its bytes.
 */
async function takeAnswer(taskDir: string, name: string): Promise<Buffer> {
  const out = join(taskDir, 'out');
  await answerFolder(out);
  const path = join(out, name);
  let file;
  try {
    file = await open(path, READ_NO_FOLLOW);
  } catch (error) {
    const code = codeOf(error);
    if (code === 'ENOENT') throw new SessionFailed('it wrote no answer file');
    if (code === 'ELOOP') throw new SessionFailed('its answer file is not a regular file');
    throw error;
  }
  try {
    const found = await file.stat();
    if (!found.isFile()) throw new SessionFailed('its answer file is not a regular file');
    if (found.size > ANSWER_MAX_BYTES)
      throw new SessionFailed(`its answer file is over ${ANSWER_MAX_BYTES.toLocaleString('en-US')} bytes`);
    const own = join(await realpath(dirname(taskDir)), basename(taskDir), 'out', name);
    if ((await realpath(path)) !== own) throw new SessionFailed('its answer file is not in its own answer folder');
    return await file.readFile();
  } finally {
    await file.close();
  }
}

/** R12: the answer's bytes to the channel file, root's at 0444, never over another: one there already fails the session. */
async function publish(path: string, bytes: Buffer): Promise<void> {
  let file;
  try {
    file = await open(path, EXCLUSIVE, ANSWER_MODE);
  } catch (error) {
    if (codeOf(error) === 'EEXIST') throw new SessionFailed('its channel file is there already');
    throw error;
  }
  try {
    await file.writeFile(bytes);
  } finally {
    await file.close();
  }
}

/**
 * One consult's session (R12, R34, the build notes' six steps): the model id, the task's folders and its answer
 * folder as uid 1001, opencode in /repo bounded at opencodeBoundMs, every uid-1001 process killed and confirmed gone,
 * the form read and its file taken, the task's folder removed. Returns the consult's answer: the form's line, or
 * `session failed: <reason>`. Throws TaskProcessesLeft when a process of uid 1001 will not stop.
 */
export async function runMemberSession(
  consult: MemberConsult,
  bounds: MemberBounds,
  deps: MemberSessionDeps,
): Promise<string> {
  const paths = deps.memberPaths ?? { repo: '/repo', taskDir: CONTAINER_TASK_DIR, channel: CONTAINER_CHANNEL };
  const task = new Task(deps, { taskDir: paths.taskDir });
  const id = `${consult.member}-${String(consult.consult)}`;
  const prompt = `${consult.document}\n\n${consult.text}`;
  if (Buffer.byteLength(prompt) > PROMPT_MAX_BYTES)
    return `session failed: its message is longer than one opencode prompt may be (${PROMPT_MAX_BYTES.toLocaleString('en-US')} bytes)`;
  const modelId = await deps.harness.modelId();
  const out = join(paths.taskDir, 'out');
  const made = await task.run('mkdir', ['-p', ...taskFolders(paths.taskDir), out], STEP_BOUND_MS);
  if (made.code !== 0 || made.pastBound)
    throw new Error(
      `the session's folders could not be made (exit ${String(made.code ?? made.signal)}): ${made.stderr.trim()}`,
    );
  deps.shim.startTask({
    callLimit: bounds.callLimit,
    headerTimeoutMs: bounds.headerTimeoutMs,
    chunkTimeoutMs: bounds.chunkTimeoutMs,
    traceparent: consult.traceparent,
  });
  const ran = await runOpencode(task, bounds, modelId, {
    id,
    prompt,
    cwd: paths.repo,
    env: { OPENCODE_PERMISSION: opencodePermission(consult) },
  }).then(
    (opencode) => ({ opencode }),
    (error: unknown) => ({ error }),
  );
  const calls = deps.shim.endTask();
  const removeTask = async (): Promise<void> => {
    const removed = await task.run('rm', ['-rf', paths.taskDir], STEP_BOUND_MS);
    if (removed.code !== 0 || removed.pastBound)
      throw new Error(
        `${paths.taskDir} could not be removed (exit ${String(removed.code ?? removed.signal)}): ${removed.stderr.trim()}`,
      );
  };
  if ('error' in ran) {
    // Logged before the cleanup, so a cleanup that throws in its place loses nothing; then thrown as it was.
    deps.log.error('opencode.failed', { delivery: id, calls, error: ran.error });
    await task.killAndConfirm();
    await removeTask();
    throw ran.error;
  }
  const { opencode } = ran;
  deps.log.info('opencode.exited', {
    delivery: id,
    exit: opencode.end.exit,
    signal: opencode.end.signal,
    durationMs: opencode.durationMs,
    calls,
  });
  await task.killAndConfirm();
  let answer: string;
  try {
    if (opencode.end.pastBound)
      throw new SessionFailed(`opencode ran past its bound of ${bounds.opencodeBoundMs.toLocaleString('en-US')} ms`);
    if (opencode.end.exit !== 0)
      throw new SessionFailed(`opencode exited ${String(opencode.end.exit ?? opencode.end.signal)}`);
    const form = readForm(consult.member, opencode.lastText);
    if ('line' in form) answer = form.line;
    else {
      const bytes = await takeAnswer(paths.taskDir, `answer.${form.ext}`);
      const file = join(paths.channel, `${id}.${form.ext}`);
      await publish(file, bytes);
      answer = `${form.word}: ${file}`;
    }
  } catch (error) {
    if (!(error instanceof SessionFailed)) {
      // Not a session's failure but the daemon's own (an answer folder it cannot read, a channel it cannot write): the
      // task's folder still goes (the evening review's R1-RELIABILITY-003), logged first so a cleanup that throws in
      // its place loses nothing, then thrown as it was.
      deps.log.error('answer.failed', { delivery: id, error });
      await removeTask();
      throw error;
    }
    answer = `session failed: ${error.message}`;
  }
  await removeTask();
  return answer;
}

/** Each member's recipe document under /workspace (the build notes' file tree; R12: `fullText` false). */
export const MEMBER_DOCUMENTS: Readonly<Record<MemberName, string>> = {
  analyst: 'briefs/analyst.md',
  tester: 'briefs/tester.md',
  coder: 'briefs/coder.md',
  'code-reviewer': 'workflows/code-review.md',
  'test-reviewer': 'workflows/unit-tests-review.md',
  skeptic: 'workflows/skeptic.md',
};

/** An agent's handle with its number: "code-reviewer-1" captures "code-reviewer". */
const NUMBERED_HANDLE = /^(.+)-\d+$/;

/**
 * The member an agent's handle names: its recipe id, the handle less its number. Any other is refused by name, so the
 * image launched under another recipe never runs a session.
 */
export function memberOf(handle: string): MemberName {
  const recipe = NUMBERED_HANDLE.exec(handle)?.[1];
  if (recipe !== undefined && Object.hasOwn(MEMBER_FORMS, recipe)) return recipe as MemberName;
  throw new Error(
    `the coding team's member image serves analyst, tester, coder, code-reviewer, test-reviewer and skeptic; this agent's handle "${handle}" names none (docs/plans/archive/coding-team.md R12)`,
  );
}

/** The line of a review round's consult that names its inputs (the director's reviewer and skeptic texts, R19). */
const ROUND_FOLDER_LINE = /^the round's folder: \/channel\/round-([1-9]\d*)\/$/m;

/** The review round whose inputs a consult may read (R12): the round its text's folder line names, or null. */
export function roundOf(text: string): number | null {
  const n = ROUND_FOLDER_LINE.exec(text)?.[1];
  return n === undefined ? null : Number(n);
}

/**
 * The consult's number (R12's `/channel/<member>-<n>`): one past the highest of this member's answer files in the
 * channel, so a restarted member never writes over one it published.
 */
export async function nextConsult(channel: string, member: MemberName): Promise<number> {
  const own = new RegExp(`^${member}-(\\d+)\\.(?:json|md)$`);
  let highest = 0;
  for (const name of await readdir(channel)) {
    const n = own.exec(name)?.[1];
    if (n !== undefined) highest = Math.max(highest, Number(n));
  }
  return highest + 1;
}

/** What a member session's bounds are read from: the welcome's memberTask, silence bounds and window (R34). */
type BoundsContext = Pick<AgentContext, 'firstChunkBoundMs' | 'idleBoundMs' | 'contextSize' | 'maxTokens'> & {
  readonly memberTask?: FolderTask;
};

/**
 * A session's bounds from the agent's context (R34): its recipe's `memberTask` in place of `folderTask`, its model's
 * two silence bounds, each plus LOOP_SILENCE_MARGIN_MS, and its model's `contextSize`; one absent is a defect of the
 * launch, and throws.
 */
export function memberTaskBounds(context: BoundsContext): MemberBounds {
  const { memberTask, firstChunkBoundMs, idleBoundMs, contextSize, maxTokens } = context;
  if (
    memberTask === undefined ||
    firstChunkBoundMs === undefined ||
    idleBoundMs === undefined ||
    contextSize === undefined
  )
    throw new Error(
      `a member session needs the welcome's memberTask, firstChunkBoundMs, idleBoundMs and contextSize; it gave ${JSON.stringify({ memberTask, firstChunkBoundMs, idleBoundMs, contextSize })}`,
    );
  return {
    callLimit: memberTask.callLimit,
    opencodeBoundMs: memberTask.opencodeBoundMs,
    headerTimeoutMs: firstChunkBoundMs + LOOP_SILENCE_MARGIN_MS,
    chunkTimeoutMs: idleBoundMs + LOOP_SILENCE_MARGIN_MS,
    contextSize,
    maxTokens,
  };
}

/** What the handler is given of the agent's context. */
export type ConsultContext = BoundsContext & Pick<AgentContext, 'handle' | 'post' | 'answerCall' | 'log'>;

/**
 * The member image's handler (R12, R34): a consult — a call question, the only delivery a member serves — is one
 * session, its document the member's recipe document under `workspace`, its answer the session's line through the
 * call's answer route (an answer to a call already closed logged `call.answer_late`); any other delivery is answered
 * that the member answers only the director's consults, and runs nothing.
 */
export async function answerConsult(
  delivery: Delivery,
  context: ConsultContext,
  deps: MemberSessionDeps & { readonly workspace: string },
): Promise<void> {
  const member = memberOf(context.handle);
  const { message } = delivery;
  if (message.call?.role !== 'question') {
    await context.post({
      conversation: message.conversation,
      kind: 'output',
      text: `${member} answers only the director's consults (docs/plans/archive/coding-team.md R12)`,
    });
    return;
  }
  const bounds = memberTaskBounds(context);
  const document = await readFile(join(deps.workspace, MEMBER_DOCUMENTS[member]), 'utf8');
  const channel = deps.memberPaths?.channel ?? CONTAINER_CHANNEL;
  const answer = await runMemberSession(
    {
      member,
      consult: await nextConsult(channel, member),
      round: roundOf(message.text),
      document,
      text: message.text,
      traceparent: delivery.traceparent,
    },
    bounds,
    deps,
  );
  const result = await context.answerCall({ delivery: delivery.deliveryId, text: answer });
  if (!result.ok)
    context.log.warn('call.answer_late', {
      conversation: message.conversation,
      delivery: delivery.deliveryId,
      reason: result.reason,
    });
}
