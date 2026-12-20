// The intake's proposal, judged by rule (docs/plans/archive/model-training-team.md R35, R36; its build notes "The intake's
// proposal"): the listing `inspect` wrote, the proposal the intake wrote, and the director's decision — the proposal
// refused naming its fault, or accepted with each finding imported or listed with the rule it failed. The record has
// no field of free text; any key outside its shape refuses it. What fixed code then finds of each file by its class
// (`import-rows`, `validate-evals`) is the director's, after this.

import { MEASURES, type IntakeSlot, type SetKind } from './spec.js';
import { findingKey, inVocabulary, type Finding, type Kind } from './vocabulary.js';

/** What the harness's listing says a file reads as (R36). */
type ReadsAs = 'rows' | 'tool-gate-set' | 'loop-gate-set' | 'behaviour-set' | 'tools' | 'text' | 'image' | 'other';

const CLASSES = [
  'training-rows',
  'evaluation-set',
  'update-instruction',
  'target-system-prompt',
  'target-tool-set',
  'target-workflow',
  'findings',
  'notes',
  'branding',
  'unused',
] as const;
export type FileClass = (typeof CLASSES)[number];

const REASONS = [
  'rows-in-training-form',
  'recorded-turns-with-reply',
  'items-with-expected-behaviour',
  'decision-positions',
  'system-prompt',
  'tool-definitions',
  'workflow-description',
  'update-instruction',
  'earlier-ledger-or-report',
  'prose-notes',
  'image-or-card-text',
  'duplicate-of-another-file',
  'not-text',
  'not-recognised',
] as const;

/** At most this many findings are imported (R35). */
const IMPORTED_MAX = 256;

/** One file of `listing.json`, as `inspect` read it. */
export interface ListedFile {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly lines: number;
  readonly readsAs: readonly ReadsAs[];
}

interface ProposedFile {
  readonly path: string;
  readonly sha256: string;
  readonly class: FileClass;
  readonly slot: string | null;
}

/** An imported finding's ledger record: its id, its key and its source, and no number and no text (R35). */
interface ImportedFinding {
  readonly id: string;
  readonly key: string;
  readonly source: { readonly path: string; readonly sha256: string };
}

/**
 * What the strategist is given of an imported finding (R35): its id, which a pre-registration's `actsOn` names, and its
 * key, marked imported; never its source, and no number or text, which it has none of.
 */
export function importedLine(finding: ImportedFinding): string {
  return `imported finding ${finding.id} ${finding.key} (imported, not measured)`;
}

interface RejectedFinding {
  readonly path: string;
  readonly index: number;
  readonly rule: string;
}

export type IntakeDecision =
  | {
      readonly ok: true;
      readonly files: readonly ProposedFile[];
      readonly imported: readonly ImportedFinding[];
      readonly rejected: readonly RejectedFinding[];
    }
  | { readonly ok: false; readonly fault: string };

/** What the proposal is judged against: the listing, the slots left to the intake, and the specification's sets. */
export interface IntakeContext {
  readonly listing: readonly ListedFile[];
  readonly slots: readonly IntakeSlot[];
  /** Every set id the specification names, supplied or written, with its kind (`behaviour` for a written one). */
  readonly sets: ReadonlyMap<string, SetKind>;
}

const SET_READS: Readonly<Record<SetKind, ReadsAs>> = {
  'tool-gate': 'tool-gate-set',
  'loop-gate': 'loop-gate-set',
  behaviour: 'behaviour-set',
};
const SET_FORMATS: readonly ReadsAs[] = ['tool-gate-set', 'loop-gate-set', 'behaviour-set'];
const PROSE: readonly FileClass[] = [
  'update-instruction',
  'target-system-prompt',
  'target-workflow',
  'findings',
  'notes',
];
const NO_SLOT: readonly FileClass[] = ['findings', 'branding', 'unused'];

class Fault extends Error {}

type Json = Readonly<Record<string, unknown>>;

function closed(value: unknown, where: string, keys: readonly string[]): Json {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Fault(`${where} is not an object`);
  const record = value as Json;
  const stray = Object.keys(record).find((k) => !keys.includes(k));
  if (stray !== undefined) throw new Fault(`${where} holds the key ${stray}, which the record has not`);
  return record;
}

/** Whether fixed code read a file as rows or as an evaluation set: such a file never reaches a member as text (R14, R36). */
const readsAsRowsOrSet = (readsAs: readonly ReadsAs[]): boolean =>
  readsAs.some((r) => r === 'rows' || SET_FORMATS.includes(r));

/** Whether a class agrees with the formats fixed code read the file as (R36). */
function agrees(cls: FileClass, readsAs: readonly ReadsAs[], kind: SetKind | null): boolean {
  if (cls === 'training-rows') return readsAs.includes('rows') && !readsAs.some((r) => SET_FORMATS.includes(r));
  if (cls === 'evaluation-set') return kind !== null && readsAs.includes(SET_READS[kind]);
  if (cls === 'target-tool-set') return readsAs.includes('tools');
  if (PROSE.includes(cls)) return readsAs.includes('text') && !readsAsRowsOrSet(readsAs);
  if (cls === 'branding') return (readsAs.includes('image') || readsAs.includes('text')) && !readsAsRowsOrSet(readsAs);
  return true;
}

type Judged = { readonly ok: true; readonly finding: Finding } | { readonly ok: false; readonly rule: string };

const FINDING_KEYS: readonly string[] = ['kind', 'target', 'measure', 'set', 'direction'];

function findingRule(value: unknown, sets: ReadonlyMap<string, SetKind>): Judged {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { ok: false, rule: 'not an object' };
  const f = value as Json;
  const stray = Object.keys(f).find((k) => !FINDING_KEYS.includes(k));
  if (stray !== undefined) return { ok: false, rule: `holds the key ${stray}` };
  const { kind, target, measure, set, direction } = f;
  if (typeof kind !== 'string' || typeof target !== 'string' || !inVocabulary(kind, target))
    return { ok: false, rule: 'its kind and target are not of the vocabulary' };
  if (typeof measure !== 'string' || !MEASURES.has(measure))
    return { ok: false, rule: "its measure is not one of the engine's" };
  if (typeof set !== 'string' || !sets.has(set))
    return { ok: false, rule: 'its set is no set the specification names' };
  if (direction !== 'up' && direction !== 'down') return { ok: false, rule: 'its direction is neither up nor down' };
  return { ok: true, finding: { kind: kind as Kind, target, measure, set, direction: direction } };
}

interface Found {
  readonly path: string;
  readonly sha256: string;
  readonly index: number;
  readonly value: unknown;
}

function codeOf(value: unknown, list: readonly string[], path: string, what: string): string {
  if (typeof value !== 'string' || !list.includes(value))
    throw new Fault(`${path} has the ${what} ${String(value)}, which is not of the list`);
  return value;
}

/** The slot's kind, after checking the class may fill that slot (R36). */
function slotKind(cls: FileClass, slot: unknown, path: string, slots: readonly IntakeSlot[]): SetKind | null {
  if (NO_SLOT.includes(cls)) {
    if (slot !== null) throw new Fault(`${path} is of class ${cls}, which fills no slot`);
    return null;
  }
  const left = slots.find((s) => s.class === cls && s.slot === slot);
  if (left === undefined)
    throw new Fault(`${path} fills ${cls} ${String(slot)}, a slot the specification did not leave to the intake`);
  return left.kind;
}

/** One file of the proposal, judged against the listing; its findings, when it has them, set aside. */
function judgeFile(entry: unknown, context: IntakeContext, seen: Set<string>): { file: ProposedFile; found: Found[] } {
  const isFindings = typeof entry === 'object' && entry !== null && (entry as Json).class === 'findings';
  const keys = ['path', 'sha256', 'class', 'slot', 'reason', ...(isFindings ? ['findings'] : [])];
  const f = closed(entry, `file ${JSON.stringify((entry as Json | null)?.path ?? null)}`, keys);
  const { path, sha256, slot } = f;
  if (typeof path !== 'string') throw new Fault('a file has no path');
  const listed = context.listing.find((l) => l.path === path);
  if (listed === undefined) throw new Fault(`${path} is not a file of input/`);
  if (seen.has(path)) throw new Fault(`${path} is listed twice`);
  seen.add(path);
  if (sha256 !== listed.sha256) throw new Fault(`${path} is given another sha256 than the listing's`);
  const cls = codeOf(f.class, CLASSES, path, 'class') as FileClass;
  codeOf(f.reason, REASONS, path, 'reason');
  const kind = slotKind(cls, slot, path, context.slots);
  if (!agrees(cls, listed.readsAs, kind))
    throw new Fault(`${path} is classed ${cls} but reads as ${listed.readsAs.join(', ')}`);
  const file = { path, sha256: listed.sha256, class: cls, slot: slot as string | null };
  if (!isFindings) return { file, found: [] };
  if (!Array.isArray(f.findings)) throw new Fault(`${path} has no list of findings`);
  return {
    file,
    found: (f.findings as readonly unknown[]).map((value, index) => ({ path, sha256: listed.sha256, index, value })),
  };
}

/** The first 256 findings that pass R35, a second with an earlier one's key dropped; the rest with their rule. */
function importAll(found: readonly Found[], sets: ReadonlyMap<string, SetKind>) {
  const imported: ImportedFinding[] = [];
  const rejected: RejectedFinding[] = [];
  const keys = new Set<string>();
  for (const { path, sha256, index, value } of found) {
    const judged = findingRule(value, sets);
    const key = judged.ok ? findingKey(judged.finding) : '';
    let rule: string | null = null;
    if (!judged.ok) rule = judged.rule;
    else if (keys.has(key)) rule = "its key is an earlier finding's";
    else if (imported.length === IMPORTED_MAX) rule = `beyond the first ${String(IMPORTED_MAX)}`;
    if (rule === null) {
      keys.add(key);
      imported.push({ id: `i-${String(imported.length + 1)}`, key, source: { path, sha256 } });
    } else rejected.push({ path, index, rule });
  }
  return { imported, rejected };
}

function judge(proposal: unknown, context: IntakeContext): IntakeDecision {
  const top = closed(proposal, 'the proposal', ['files']);
  if (!Array.isArray(top.files)) throw new Fault('the proposal has no list of files');
  const seen = new Set<string>();
  const judged = (top.files as readonly unknown[]).map((entry) => judgeFile(entry, context, seen));
  const missing = context.listing.find((f) => !seen.has(f.path));
  if (missing !== undefined) throw new Fault(`${missing.path} is left out`);
  return {
    ok: true,
    files: judged.map((j) => j.file),
    ...importAll(
      judged.flatMap((j) => j.found),
      context.sets,
    ),
  };
}

/** The director's decision on the intake's proposal (R35, R36): refused naming the fault, or accepted. */
export function judgeProposal(proposal: unknown, context: IntakeContext): IntakeDecision {
  try {
    return judge(proposal, context);
  } catch (error) {
    if (error instanceof Fault) return { ok: false, fault: error.message };
    throw error;
  }
}

/** A place of the job, one class in one slot, and the files that fill it in path order. */
export interface Place {
  readonly class: FileClass;
  readonly slot: string;
  readonly paths: readonly string[];
}

/**
 * Each slot left to the intake with the files that fill it, joined in path order before use (the owner, record
 * model-training-intake-two-files-one-slot, option c, 2026-11-26): any place may take several files. Slots in the
 * specification's order; a slot no file fills is left out, for `unfilledSlot`.
 */
export function placesOf(files: readonly ProposedFile[], slots: readonly IntakeSlot[]): readonly Place[] {
  return slots.flatMap((s) => {
    const paths = files
      .filter((f) => f.class === s.class && f.slot === s.slot)
      .map((f) => f.path)
      .toSorted((x, y) => (x < y ? -1 : 1));
    return paths.length === 0 ? [] : [{ class: s.class, slot: s.slot, paths }];
  });
}

/**
 * The first slot left to the intake that no applied file fills, or null (R36): the run then ends `stopped:
 * preparation (no input was found for <slot>)`. The notes are optional, so an unfilled `notes` slot is none.
 */
export function unfilledSlot(
  slots: readonly IntakeSlot[],
  applied: readonly { readonly class: FileClass; readonly slot: string | null }[],
): string | null {
  const open = slots.find((s) => s.class !== 'notes' && !applied.some((a) => a.class === s.class && a.slot === s.slot));
  return open === undefined ? null : open.slot;
}
