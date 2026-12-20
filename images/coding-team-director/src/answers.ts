// A member's answer as the director takes it (docs/plans/archive/coding-team.md R12, R16, R17): its last line read as one of
// the member's forms, and the file a form names copied into /director/record/answers/ on receipt, with its sha256, the
// director reading only that copy afterwards. A form names the file its member's SDK wrote,
// `/channel/<member>-<n>.json` (`.md` for the coder's dispute): a path elsewhere, another member's file, a link, a file
// that is not regular or one over 1 MiB is a failed session, as a last line that is no form of the member is.

import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile } from 'node:fs/promises';
import { join } from 'node:path';

/** The members a director consults, by their team names (R12's table). */
export type Member = 'analyst' | 'tester' | 'coder' | 'code-reviewer' | 'test-reviewer' | 'skeptic';

/** Each member's forms (R12's table): those naming a file, those that do not. */
const FORMS: Readonly<Record<Member, { readonly files: readonly string[]; readonly words: readonly string[] }>> = {
  analyst: { files: ['PROFILE'], words: ['BLOCKED'] },
  tester: { files: ['TESTS'], words: ['BLOCKED'] },
  coder: { files: ['DISPUTE'], words: ['DONE', 'BLOCKED'] },
  'code-reviewer': { files: ['FINDINGS'], words: [] },
  'test-reviewer': { files: ['FINDINGS'], words: [] },
  skeptic: { files: ['VERDICTS'], words: [] },
};

/** The most an answer file may hold (R12). */
export const ANSWER_MAX_BYTES = 1_048_576;
/** The copies' folder under the record (src/shared/coding-team-record.ts RECORD_LAYOUT.answers). */
const ANSWERS = 'answers';
/** A copy's mode: root's to read, nobody's to change. */
const COPY_MODE = 0o400;
/** The record's answers/ folder, the director's alone (ports.ts's and commands.ts's record folders' mode). */
const ANSWERS_DIR_MODE = 0o700;
/** How much of a refused line or path a reason shows. */
const SHOWN = 200;
/** `BLOCKED: <reason>`: matches "BLOCKED: no test runner"; rejects "BLOCKED:" and "blocked: x". */
const BLOCKED_LINE = /^BLOCKED: (.+)$/u;
/** A form naming a file, `<WORD>: <path>`: matches "FINDINGS: /channel/x.json"; rejects "DONE" and "Findings: x". */
const FILE_FORM = /^([A-Z]+): (.+)$/u;

/** A member's answer taken: a form with its file's copy, a word form, or a failed session with why. */
export type TakenAnswer =
  | {
      readonly kind: 'file';
      readonly form: string;
      /** The copy in the record, which every later read uses. */
      readonly copy: string;
      readonly sha256: string;
    }
  | { readonly kind: 'done' }
  | { readonly kind: 'blocked'; readonly reason: string }
  | { readonly kind: 'failed'; readonly reason: string };

/** The answer's last line, its trailing whitespace dropped. */
function lastLine(text: string): string {
  return (text.trimEnd().split('\n').at(-1) ?? '').trimEnd();
}

/**
 * The file a member's SDK names: `/channel/<member>-<n>.<ext>`, n from 1, with no other folder. For the analyst and
 * PROFILE it matches "/channel/analyst-3.json" and rejects "/channel/coder-3.json", "/channel/analyst-0.json" and
 * "/channel/x/analyst-3.json".
 */
function answerFile(member: Member, form: string): RegExp {
  const ext = form === 'DISPUTE' ? 'md' : 'json';
  return new RegExp(`^/channel/(${member}-[1-9][0-9]*\\.${ext})$`, 'u');
}

/**
 * Takes `member`'s answer `text`: its last line must be one of the member's forms; a form naming a file has that file
 * copied, by lstat, a regular file of at most 1 MiB, into `<recordDir>/answers/<name>` with exclusive create at 0400,
 * from `channelDir` (the container's /channel). Anything else is a failed session, with its reason.
 */
export async function takeAnswer(props: {
  readonly member: Member;
  readonly text: string;
  readonly channelDir: string;
  readonly recordDir: string;
}): Promise<TakenAnswer> {
  // The record's answers/ folder, made here: nothing else makes it (coding-team A29's second studio run, 2026-11-28,
  // failed every member's first answer ENOENT on its exclusive create).
  await mkdir(join(props.recordDir, ANSWERS), { recursive: true, mode: ANSWERS_DIR_MODE });
  const line = lastLine(props.text);
  const forms = FORMS[props.member];
  if (line === 'DONE' && forms.words.includes('DONE')) return { kind: 'done' };
  const blocked = BLOCKED_LINE.exec(line);
  if (blocked !== null && forms.words.includes('BLOCKED')) return { kind: 'blocked', reason: String(blocked[1]) };
  const named = FILE_FORM.exec(line);
  const form = named?.[1] ?? '';
  if (named === null || !forms.files.includes(form))
    return { kind: 'failed', reason: `the last line is no form of the ${props.member}: ${line.slice(0, SHOWN)}` };
  const file = answerFile(props.member, form).exec(String(named[2]))?.[1];
  if (file === undefined)
    return {
      kind: 'failed',
      reason: `${form} names ${String(named[2]).slice(0, SHOWN)}, not a file the ${props.member}'s SDK wrote`,
    };
  const source = join(props.channelDir, file);
  const info = await lstat(source).catch(() => undefined);
  if (info?.isFile() !== true) return { kind: 'failed', reason: `${form} names ${file}, which is not a regular file` };
  if (info.size > ANSWER_MAX_BYTES)
    return { kind: 'failed', reason: `${form} names ${file}, which is over ${String(ANSWER_MAX_BYTES)} bytes` };
  const handle = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW);
  let bytes: Buffer;
  try {
    bytes = await handle.readFile();
  } finally {
    await handle.close();
  }
  if (bytes.byteLength > ANSWER_MAX_BYTES)
    return { kind: 'failed', reason: `${form} names ${file}, which is over ${String(ANSWER_MAX_BYTES)} bytes` };
  const copy = join(props.recordDir, ANSWERS, file);
  const out = await open(
    copy,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    COPY_MODE,
  );
  try {
    await out.writeFile(bytes);
  } finally {
    await out.close();
  }
  return { kind: 'file', form, copy, sha256: createHash('sha256').update(bytes).digest('hex') };
}

/** The copy an answer named, as taken at receipt (R12): what every later step reads. */
export function readAnswer(answer: Extract<TakenAnswer, { kind: 'file' }>): Promise<string> {
  return readFile(answer.copy, 'utf8');
}
