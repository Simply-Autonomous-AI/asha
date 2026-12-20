// The intake's steps, the pure half (docs/plans/archive/model-training-team.md R14, R35, R36; its build notes' unit 1, "The
// intake's proposal" and the answer forms' `intake`): the listing `inspect` wrote checked, the intake's ask and its
// answer read, the files fixed code judges by their class, the `intake` event and the places its files fill. The turns
// (`turns.ts`) do each step. The readings this file makes where the notes are silent are the plan's Answered 70, the
// lead's call under the owner's 2026-11-26 instruction: the order is unit 1's — the proposal accepted, then each
// `training-rows` and `evaluation-set` file judged by its own `import-rows` or `validate-evals` job, one a delivery, its
// job event naming it, then the one `intake` event with every file's verdict and the imported findings, all before the
// preparation freezes anything; the accepted proposal is a `consulted` event naming its file of the space `intake`; a
// block given a file whose sha256 is not the listing's fails `input changed: <path>`; a place of several files is
// given to its block as the job folder's `input/` and a place file of the space `intake`.

import type { ArgumentValue } from './arguments.js';
import type { Block } from './blocks.js';
import type { FormRead } from './consults.js';
import { judgeProposal, type FileClass, type IntakeContext, type ListedFile } from './intake.js';
import type { ConsultedEvent, IntakeEvent, IntakeFile, JobEvent, LedgerEvent } from './ledger.js';
import { inJob } from './prelude.js';
import type { SetKind, Spec } from './spec.js';

/** The listing's file among the outputs of `inspect` of `input/`, written into the space `intake` (Answered 52). */
export const LISTING = 'listing.json';
/** The specification as `inspect` reads it (the turns' SPEC_TARGET). */
const SPEC = '/roots/job/spec.json';
/** The member the intake is, and the one round it answers in (it runs once, R36). */
export const INTAKE = 'intake';
/** The failure reason's opening a block gives when a file of `input/` no longer has the listing's sha256 (R36). */
export const INPUT_CHANGED = 'input changed: ';
/** R36's bounds on the copies `inspect` makes: each file whole, at most this many bytes, and in all. */
const COPY_MOST = 262_144;
const COPIES_MOST = 4_194_304;

/** A file of the listing, with the copy `inspect` made of it in the space `intake`, if it made one. */
export interface Listed extends ListedFile {
  readonly copy: string | null;
}

type ReadsAs = ListedFile['readsAs'][number];
const READS: readonly ReadsAs[] = [
  'rows',
  'tool-gate-set',
  'loop-gate-set',
  'behaviour-set',
  'tools',
  'text',
  'image',
  'other',
];
/** The formats a copied file reads as: text or tools and nothing else (R36). */
const COPIED: readonly ReadsAs[] = ['text', 'tools'];

type Json = Readonly<Record<string, unknown>>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const isWhole = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0;

/**
 * A relative path of segments with no empty, `.` or `..` one: "listing/files/a.md" and "proposal.json", not
 * "../train/x", "/a" or "a//b". Tester:
 * https://regex101.com/?regex=%5E(%3F!.*(%3F%3A%5E%7C%2F)%5C.%5C.%3F(%3F%3A%2F%7C%24))%5BA-Za-z0-9._-%5D%2B(%3F%3A%2F%5BA-Za-z0-9._-%5D%2B)*%24&testString=listing%2Ffiles%2Fa.md%0Aproposal.json%0A..%2Ftrain%2Fx%0A%2Fa%0Aa%2F%2Fb%0Aa%2F.%2Fb
 */
const RELATIVE = /^(?!.*(?:^|\/)\.\.?(?:\/|$))[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
/**
 * A sha256 in hex, 64 lower-case digits: "aaaa…a" (64 a) matches; "AAAA…" and 63 digits do not. Tester:
 * https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B64%7D%24&testString=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa%0AAAAA
 */
const SHA256 = /^[0-9a-f]{64}$/;

/** Why one entry of the listing is not of its form, or null; `copies` the bytes copied before it. */
function listedFault(entry: unknown, copies: number): string | null {
  if (!isObject(entry)) return 'an entry is not an object';
  const keys = ['path', 'bytes', 'sha256', 'lines', 'readsAs', 'copy'];
  const stray = Object.keys(entry).find((k) => !keys.includes(k));
  if (stray !== undefined) return `an entry holds the key ${stray}`;
  const { path, bytes, sha256, lines, readsAs, copy } = entry;
  if (typeof path !== 'string' || !path.startsWith('input/') || !RELATIVE.test(path))
    return `${JSON.stringify(path)} is not a path of input/`;
  if (!isWhole(bytes) || !isWhole(lines)) return `${path}'s bytes or lines are not whole numbers`;
  if (typeof sha256 !== 'string' || !SHA256.test(sha256)) return `${path}'s sha256 is not 64 hex digits`;
  if (!Array.isArray(readsAs) || readsAs.length === 0 || !readsAs.every((r) => READS.includes(r as ReadsAs)))
    return `${path}'s readsAs is not a list of the formats`;
  const copiable = (readsAs as readonly ReadsAs[]).every((r) => COPIED.includes(r));
  const fits = bytes <= COPY_MOST && copies + bytes <= COPIES_MOST;
  if (copy === undefined || copy === null)
    return copiable && fits ? `${path} reads as ${readsAs.join(', ')} alone and has no copy` : null;
  if (!copiable) return `${path} reads as ${readsAs.join(', ')} and has a copy`;
  if (!fits) return `${path} has a copy past the bounds of 262,144 bytes a file and 4,194,304 in all`;
  return typeof copy === 'string' && copy.startsWith('files/') && RELATIVE.test(copy)
    ? null
    : `${path}'s copy ${JSON.stringify(copy)} is not a path of files/`;
}

/**
 * The listing `inspect` wrote into the space `intake` (R36), checked: every file of `input/` once, in path order, with
 * its size, sha256, count of lines and formats; a copy for each file that reads as `text` or `tools` and as nothing
 * else, whole, within 262,144 bytes a file and 4,194,304 in all, and for no other. Its `slots` and `sets`, which the
 * notes' example shows, are the specification's and are not read here.
 */
export function parseListing(value: unknown): FormRead<readonly Listed[]> {
  if (!isObject(value) || !Array.isArray(value.files)) return { ok: false, fault: 'it has no list of files' };
  const stray = Object.keys(value).find((k) => !['files', 'slots', 'sets'].includes(k));
  if (stray !== undefined) return { ok: false, fault: `it holds the key ${stray}` };
  const read = (value.files as readonly unknown[]).reduce<
    { readonly files: readonly Listed[]; readonly copies: number } | { readonly fault: string }
  >(
    (so, entry) => {
      if ('fault' in so) return so;
      const fault = listedFault(entry, so.copies);
      if (fault !== null) return { fault };
      const file = listedOf(entry as Json);
      const last = so.files.at(-1);
      if (last !== undefined && last.path >= file.path)
        return { fault: `${file.path} is not after ${last.path} in path order` };
      return { files: [...so.files, file], copies: so.copies + (file.copy === null ? 0 : file.bytes) };
    },
    { files: [], copies: 0 },
  );
  return 'fault' in read ? { ok: false, fault: read.fault } : { ok: true, value: read.files };
}

/** One entry of the listing, once `listedFault` has found it of its form. */
const listedOf = (e: Json): Listed => ({
  path: e.path as string,
  bytes: e.bytes as number,
  sha256: e.sha256 as string,
  lines: e.lines as number,
  readsAs: e.readsAs as readonly ReadsAs[],
  copy: (e.copy as string | null | undefined) ?? null,
});

/** What the proposal is judged against (R36): the listing, the slots left to the intake and every set id named. */
export function intakeContext(spec: Spec, listing: readonly Listed[]): IntakeContext {
  const sets = new Map<string, SetKind>([
    ...spec.evals.supplied.map((s) => [s.id, s.kind] as const),
    ...spec.evals.write.map((w) => [w.id, 'behaviour' as const] as const),
  ]);
  return { listing, slots: spec.intake, sets };
}

/**
 * The intake's ask (the notes' team table), after its tag line: where the listing and the copies are, each slot left
 * to it — `slot <class> <slot>`, an evaluation set's with its kind — and each set id the specification names with its
 * kind, then the form of its answer.
 */
export function intakeAsk(spec: Spec): readonly string[] {
  const context = intakeContext(spec, []);
  return [
    'Sort the files of input/: the listing is /spaces/intake/listing/listing.json, the copies of the files that read as text or tools alone beside it.',
    ...spec.intake.map((s) => [`slot ${s.class} ${s.slot}`, ...(s.kind === null ? [] : [s.kind])].join(' ')),
    ...[...context.sets].map(([id, kind]) => `set ${id} ${kind}`),
    'Write your proposal to a file of the space intake and answer INTAKE <file>.',
  ];
}

/**
 * The intake's answer form (the notes' answer forms): its last line `INTAKE <file of the space intake>`, the file a
 * relative path there with no `.` or `..` segment. "INTAKE proposal.json" gives "proposal.json". Tester:
 * https://regex101.com/?regex=%5EINTAKE%20(%5CS%2B)%24&testString=INTAKE%20proposal.json%0AINTAKE%0AINTAKE%20a%20b
 */
const ANSWER = /^INTAKE (\S+)$/;

export function parseIntakeAnswer(text: string): FormRead<string> {
  const last = text.trimEnd().split('\n').at(-1)?.trim() ?? '';
  const got = ANSWER.exec(last);
  if (got === null) return { ok: false, fault: 'the last line is not INTAKE <file of the space intake>' };
  const name = got[1] as string;
  return RELATIVE.test(name)
    ? { ok: true, value: name }
    : { ok: false, fault: `${name} is not a file of the space intake` };
}

/** The proposal the intake accepted, as the director judged it (R35, R36), with each file's reason code. */
export interface Accepted {
  readonly files: readonly (Omit<IntakeFile, 'class'> & { readonly class: FileClass; readonly reason: string })[];
  readonly imported: Extract<ReturnType<typeof judgeProposal>, { ok: true }>['imported'];
  readonly rejected: Extract<ReturnType<typeof judgeProposal>, { ok: true }>['rejected'];
}

/**
 * The proposal file's text read and judged (R36): `null` when the space `intake` holds no such file, which is an answer
 * out of its form, as is a file that is not JSON or a proposal `judgeProposal` refuses, naming the fault. Its files in
 * the listing's order, which is path order.
 */
export function readProposal(name: string, text: string | null, context: IntakeContext): FormRead<Accepted> {
  if (text === null) return { ok: false, fault: `the space intake holds no file ${name}` };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, fault: `${name} is not JSON` };
  }
  const decision = judgeProposal(raw, context);
  if (!decision.ok) return { ok: false, fault: decision.fault };
  // judgeProposal has checked every file's reason against the closed list; it is kept for a file of class `unused`.
  const reasons = new Map(
    ((raw as Json).files as readonly Json[]).map((f) => [f.path as string, f.reason as string] as const),
  );
  const order = new Map(context.listing.map((l, i) => [l.path, i] as const));
  const files = decision.files
    .map((f) => ({
      path: f.path,
      sha256: f.sha256,
      class: f.class,
      slot: f.slot,
      reason: reasons.get(f.path) as string,
    }))
    .toSorted((a, b) => (order.get(a.path) as number) - (order.get(b.path) as number));
  return { ok: true, value: { files, imported: decision.imported, rejected: decision.rejected } };
}

/** The intake's accepted proposal in the ledger: the `consulted` event of member `intake`, its file the proposal's. */
export const acceptedOf = (events: readonly LedgerEvent[]): ConsultedEvent | undefined =>
  events.find((e): e is ConsultedEvent => e.event === 'consulted' && e.member === INTAKE);

/** A file fixed code judges by its class before the `intake` event (R36): its path, sha256, block and slot. */
export interface Judge {
  readonly path: string;
  readonly sha256: string;
  readonly class: 'training-rows' | 'evaluation-set';
  readonly slot: string;
}

/** What a judge's job event is of: `intake:<path>`. */
export const judgeOf = (path: string): string => `intake:${path}`;

/** The files of an accepted proposal that a block judges (R36), in path order: rows by `import-rows`, sets by `validate-evals`. */
export function judgesOf(accepted: Accepted): readonly Judge[] {
  return accepted.files.flatMap((f): Judge[] =>
    f.class === 'training-rows' || f.class === 'evaluation-set'
      ? [{ path: f.path, sha256: f.sha256, class: f.class, slot: f.slot as string }]
      : [],
  );
}

/** The first judge with no job event of iteration 0 naming it, or null once each is judged. */
export function nextJudge(judges: readonly Judge[], events: readonly LedgerEvent[]): Judge | null {
  const judged = new Set(
    events.flatMap((e) => (e.event === 'job' && e.iteration === 0 && e.of !== undefined ? [e.of] : [])),
  );
  return judges.find((j) => !judged.has(judgeOf(j.path))) ?? null;
}

/**
 * A judge's block and arguments (R36, Answered 50): `import-rows` of the one file with its listing's sha256, or
 * `validate-evals` of it as version 0 of its slot's set, its dropped ids written to the eval side (and never collected:
 * a judge freezes nothing).
 */
export function judgeStart(
  judge: Judge,
  index: number,
  base: string,
): { readonly block: Block; readonly args: Readonly<Record<string, ArgumentValue>> } {
  if (judge.class === 'training-rows')
    return { block: 'import-rows', args: { rows: inJob(judge.path), sha256: judge.sha256, base } };
  return {
    block: 'validate-evals',
    args: {
      spec: SPEC,
      set: judge.slot,
      version: 0,
      draft: inJob(judge.path),
      sha256: judge.sha256,
      base,
      dropped: `space:eval/dropped/intake-${String(index + 1)}`,
    },
  };
}

/** What a judge's end means (R36): a file changed since the listing; one that does not read as its class; or another end. */
type JudgeEnd = 'changed' | 'unread' | 'other';

/**
 * A judge's end that is not a success, from `runBlock`'s result line and detail: its job failed with the reason
 * `input changed: <path>` (the run ends `stopped: specification changed`); failed with any other reason (the file does
 * not read as its class); or ended otherwise — a refusal, a bound, memory, a cancel — which ends the run as any block's.
 */
export function judgeEnd(result: string, detail: string, failedLine: string): JudgeEnd {
  if (result !== failedLine) return 'other';
  return detail.startsWith(INPUT_CHANGED) ? 'changed' : 'unread';
}

/** Where an applied file of each class goes (R36), as the `intake` event records it. */
function appliedTo(cls: FileClass, slot: string | null): string {
  const to: Readonly<Record<FileClass, string>> = {
    'training-rows': 'train',
    'evaluation-set': `set ${String(slot)}`,
    'update-instruction': `update ${String(slot)}`,
    'target-system-prompt': `target ${String(slot)}`,
    'target-tool-set': `target ${String(slot)}`,
    'target-workflow': `target ${String(slot)}`,
    findings: 'findings',
    notes: 'notes',
    branding: 'card',
    unused: '',
  };
  return to[cls];
}

/**
 * The one `intake` event (R36): every file of the accepted proposal by path and sha256, its class, slot and reason, and
 * where it was applied or, with its code, why not — the proposal's own reason for a file of class `unused`,
 * `does-not-read-as-<class>` for a judged file whose block failed, the code `unread` gives a file the director judged
 * itself (`unreadCode`) — and each finding left out with its rule (R35).
 */
export function intakeEventOf(
  at: string,
  accepted: Accepted,
  events: readonly LedgerEvent[],
  unread: ReadonlyMap<string, string> = new Map(),
): IntakeEvent {
  const judged = new Map(
    events.flatMap((e): [string, JobEvent][] =>
      e.event === 'job' && e.iteration === 0 && e.of !== undefined ? [[e.of, e]] : [],
    ),
  );
  const files = accepted.files.map((f): IntakeFile => {
    const { reason, ...file } = f;
    if (f.class === 'unused') return { ...file, reason, unused: reason };
    const code = unread.get(f.path);
    if (code !== undefined) return { ...file, reason, unused: code };
    const job = judged.get(judgeOf(f.path));
    if (job !== undefined && job.state !== 'succeeded')
      return { ...file, reason, unused: `does-not-read-as-${f.class}` };
    return { ...file, reason, applied: appliedTo(f.class, f.slot) };
  });
  return { event: 'intake', at, files, rejected: accepted.rejected };
}

/** The imported findings' events (R35), in the proposal's order, appended after the `intake` event. */
export function importedEvents(at: string, accepted: Accepted): readonly LedgerEvent[] {
  return accepted.imported.map((finding) => ({ event: 'imported' as const, at, finding }));
}

/** The run's `intake` event, if it has one. */
export const intakeOf = (events: readonly LedgerEvent[]): IntakeEvent | undefined =>
  events.find((e): e is IntakeEvent => e.event === 'intake');

/** The applied files of one place, a class in a slot, in path order (R36, the owner's Answered 24). */
export function placeOf(
  event: IntakeEvent,
  cls: FileClass,
  slot: string,
): readonly { readonly path: string; readonly sha256: string }[] {
  return event.files
    .filter((f) => f.applied !== undefined && f.class === cls && f.slot === slot)
    .map((f) => ({ path: f.path, sha256: f.sha256 }))
    .toSorted((a, b) => (a.path < b.path ? -1 : 1));
}

/**
 * A place's files as its block's arguments (R36, Answered 24 and 70): one file by its path and the listing's sha256;
 * several by the job folder's `input/` and a place file of the space `intake`, `places/<class>-<slot>.json`, which
 * names each file and its sha256 in path order for the block to join — rows and items line by line — failing
 * `input changed: <path>` on a difference. `text` is the place file to write first, null for one file.
 */
export function placeArguments(
  files: readonly { readonly path: string; readonly sha256: string }[],
  argument: 'rows' | 'draft',
  cls: FileClass,
  slot: string,
): {
  readonly args: Readonly<Record<string, ArgumentValue>>;
  readonly name: string | null;
  readonly text: string | null;
} {
  const [only] = files;
  if (only === undefined) throw new Error(`no file of input/ was applied to ${cls} ${slot}`);
  if (files.length === 1)
    return { args: { [argument]: inJob(only.path), sha256: only.sha256 }, name: null, text: null };
  const name = `places/${cls}-${slot}.json`;
  return {
    args: { [argument]: inJob('input'), place: `space:intake/${name}` },
    name,
    text: `${JSON.stringify({ files })}\n`,
  };
}

/**
 * The classes whose files the eval side is given as text (R28, R31, R36): an update's instruction and a target's three
 * texts, each read from the copy `inspect` made in the space `intake`, never from the job folder (the director mounts
 * none).
 */
const TEXT_CLASSES: readonly FileClass[] = [
  'update-instruction',
  'target-system-prompt',
  'target-tool-set',
  'target-workflow',
];

/** The code of a branding file the specification's own `release.branding` leaves unused (Answered 76). */
const BRANDING_NAMED = 'branding-named-by-the-specification';

/** Whether `file` is one the director reads from its copy before the intake event (Answered 76). */
export const readsCopy = (file: { readonly class: FileClass }): boolean => TEXT_CLASSES.includes(file.class);

/**
 * A tool set's tools (R36: "a tool set must parse as tools"; the notes: "a JSON list of tools as an item carries
 * them"): a JSON list of objects, each with a `name` that is text; else null.
 */
export function toolsOf(text: string): readonly Json[] | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(raw)) return null;
  const tools = raw as readonly unknown[];
  return tools.every((t) => isObject(t) && typeof t.name === 'string') ? (tools as readonly Json[]) : null;
}

/**
 * Why the director leaves an accepted file unused before the intake event, or null (R36, Answered 76): a file of an
 * eval-side text class with no copy in the space `intake` (past the copy's bounds), or a tool set whose copy does not
 * parse as tools, is `does-not-read-as-<class>`; a branding file when the specification names its own branding is
 * `branding-named-by-the-specification`. `copy` is the copy's text, null when `inspect` made none.
 */
export function unreadCode(
  file: { readonly class: FileClass },
  copy: string | null,
  brandingNamed: boolean,
): string | null {
  if (file.class === 'branding') return brandingNamed ? BRANDING_NAMED : null;
  if (!readsCopy(file)) return null;
  const unread = `does-not-read-as-${file.class}`;
  if (copy === null) return unread;
  return file.class === 'target-tool-set' && toolsOf(copy) === null ? unread : null;
}

/**
 * A place's texts joined in path order (R36, the owner's Answered 24; Answered 76): one file as it is; several tool
 * sets as one JSON list of their tools in order; several prose files one after the other, each ended by a line break
 * when it has none. A tool set that does not parse is a defect here: it was judged before the intake event.
 */
export function joinPlace(cls: FileClass, texts: readonly string[]): string {
  const [only] = texts;
  if (only === undefined) throw new Error(`no text to join for ${cls}`);
  if (texts.length === 1) return only;
  if (cls === 'target-tool-set')
    return `${JSON.stringify(
      texts.flatMap((t) => {
        const tools = toolsOf(t);
        if (tools === null) throw new Error('a tool set of a place does not parse as tools');
        return tools;
      }),
    )}\n`;
  return texts.map((t) => (t.endsWith('\n') ? t : `${t}\n`)).join('');
}

/** The branding files the intake applied, in path order: the card's place (R18, R36; Answered 76). */
export function brandingOf(event: IntakeEvent): readonly { readonly path: string; readonly sha256: string }[] {
  return event.files
    .filter((f) => f.applied !== undefined && f.class === 'branding')
    .map((f) => ({ path: f.path, sha256: f.sha256 }))
    .toSorted((a, b) => (a.path < b.path ? -1 : 1));
}
