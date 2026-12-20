// The coding team's review rounds, the director's pure part (docs/plans/archive/coding-team.md R19, R20): each review's list
// of files, the check of a reviewer's findings.json and of the skeptic's verdicts, a consult checked and re-asked once
// with the round's inputs watched by sha256, the open set after a round, the fix sessions' plan and marks, round 3's
// last check, and the loop's result. The owner's answers of 2026-11-26 decide three rules here: each review answers
// for the files the run changed (coding-team-review-files (a)); a finding marked outside the delta counts only when it
// carries on an earlier one of the same workflow, file and gate (coding-team-same-finding (c)); and each changed
// source file meets the coverage bar on its own (coding-team-node-coverage (a), in coverage.ts). The measurements
// (R13), the consults themselves (R12) and the sessions with their checks (R14) are not here: the loop, runRounds at
// the end, writes each round's inputs and drives the rounds through ports it is given for them.

import { createHash } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { byCodeUnit } from '../../../src/shared/order.js';
import type { RunResult } from '../../../src/shared/coding-team-result.js';

/** The two review workflows (R18). */
export type Workflow = 'code-review' | 'unit-tests-review';

/** Each workflow's six gates, as its findings.json names them. */
const GATES: Readonly<Record<Workflow, readonly string[]>> = {
  'code-review': ['STATIC', 'COVERAGE', 'DESIGN', 'SECURITY', 'DOCS', 'RELIABILITY'],
  'unit-tests-review': ['COVERAGE', 'ASSERTIONS', 'MOCKS', 'LATENCY', 'SEMANTICS', 'RELIABILITY'],
};

const SEVERITIES = ['high', 'medium', 'low'] as const;
type Severity = (typeof SEVERITIES)[number];
const CELL_STATUSES = ['pass', 'fail', 'unchecked'];

/** The skeptic's words for a round's findings, and for round 3's last check (R19, R20). */
export const ROUND_VERDICTS = ['confirmed', 'refuted', 'duplicate'] as const;
export const LAST_CHECK_VERDICTS = ['fixed', 'not fixed'] as const;

/** The most rounds of a run, and the most fix sessions of a round (R20). */
const MAX_ROUNDS = 3;
const MAX_SESSIONS = 6;

/** git's -z name-status letters this list reads, each with its count of paths: a rename or copy has two. */
const PATHS: Readonly<Record<string, number>> = { A: 1, M: 1, D: 1, T: 1, R: 2, C: 2 };

/** A path without its trailing slashes: "/repo/" is "/repo". */
export function withoutTrailingSlashes(path: string): string {
  let end = path.length;
  while (end > 0 && path.charAt(end - 1) === '/') end -= 1;
  return path.slice(0, end);
}

/** Whether `path` lies under one of `dirs`, a profile's folders; '.' is the whole tree. */
export function under(path: string, dirs: readonly string[]): boolean {
  return dirs.some((dir) => {
    const d = withoutTrailingSlashes(dir);
    return d === '.' || d === '' || path === d || path.startsWith(`${d}/`);
  });
}

/**
 * One review's list of files: every file `git diff --name-status -z <base> <commit>` shows added or changed under
 * `dirs` — a rename's or a copy's new path, never a deleted one — in code-unit order (R19). Taken from the base, so
 * rounds 2 and 3 still list everything changed since it.
 */
export function reviewFiles(nameStatusZ: string, dirs: readonly string[]): string[] {
  const parts = nameStatusZ.split('\0');
  if (parts.at(-1) === '') parts.pop();
  const out = new Set<string>();
  let entry = 0;
  for (let i = 0; i < parts.length;) {
    entry += 1;
    const status = parts[i] ?? '';
    const letter = status.charAt(0);
    const width = PATHS[letter] ?? 0;
    if (width === 0)
      throw new Error(`the diff's name-status output is not well formed at entry ${String(entry)}: status "${status}"`);
    if (i + width >= parts.length) {
      throw new Error(
        `the diff's name-status output is not well formed at entry ${String(entry)}: "${status}" with no path`,
      );
    }
    const path = parts[i + width] ?? '';
    if (letter !== 'D' && under(path, dirs)) out.add(path);
    i += width + 1;
  }
  return [...out].sort(byCodeUnit);
}

/** A finding of a review, as the loop reads it. */
interface ReviewFinding {
  readonly id: string;
  readonly gate: string;
  readonly severity: Severity;
  /** The file whose cell it fails, or '' for a check of the review as a whole. */
  readonly row: string;
  /** The file the defect lives in, which a fix session is given. */
  readonly location: string;
  readonly outsideDelta: boolean;
}

/** An accepted findings.json: the files it answered, whether no cell is unchecked, and its findings. */
export interface Review {
  readonly workflow: Workflow;
  readonly files: readonly string[];
  readonly complete: boolean;
  readonly findings: readonly ReviewFinding[];
}

export type FindingsCheck =
  { readonly kind: 'accepted'; readonly review: Review } | { readonly kind: 'refused'; readonly reason: string };

/** What a findings.json must match: its workflow, the round's nonce, the reviewed commit and the review's list. */
export interface FindingsExpected {
  readonly workflow: Workflow;
  readonly nonce: string;
  readonly commit: string;
  readonly files: readonly string[];
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A refusal carrying its reason, thrown inside a check and caught at its edge. */
class Refusal extends Error {}

function parsedObject(text: string, what: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // A model's answer that is not JSON is expected data, refused with its reason (R19).
    throw new Refusal(`the ${what} is not JSON`);
  }
}

/** A file's cells, each {gate, status} with a status of pass, fail or unchecked. */
function cellsOf(file: string, checks: readonly unknown[]): { gate: string; status: string }[] {
  return checks.map((check) => {
    if (!isObject(check) || typeof check.gate !== 'string' || typeof check.status !== 'string') {
      throw new Refusal(`the findings file's "${file}" has a cell that is not {gate, status}`);
    }
    if (!CELL_STATUSES.includes(check.status)) {
      throw new Refusal(
        `the findings file's "${file}" cell ${check.gate} has status "${check.status}", not pass, fail or unchecked`,
      );
    }
    return { gate: check.gate, status: check.status };
  });
}

function filesOf(value: Record<string, unknown>, workflow: Workflow): { files: string[]; complete: boolean } {
  const entries = value.files;
  if (!Array.isArray(entries)) throw new Refusal('the findings file has no list of files');
  const gates = GATES[workflow];
  const seen = new Set<string>();
  let complete = true;
  for (const [index, entry] of entries.entries()) {
    if (!isObject(entry) || typeof entry.file !== 'string' || !Array.isArray(entry.checks)) {
      throw new Refusal(`the findings file's files entry ${String(index + 1)} is not {file, checks}`);
    }
    const file = entry.file;
    if (seen.has(file)) throw new Refusal(`the findings file answers "${file}" twice`);
    seen.add(file);
    const cells = cellsOf(file, entry.checks as unknown[]);
    const answered = cells.map((c) => c.gate);
    const once =
      answered.length === gates.length && gates.every((gate) => answered.filter((g) => g === gate).length === 1);
    if (!once) {
      throw new Refusal(
        `the findings file's "${file}" answers ${answered.join(', ')}, not each of ${workflow}'s six gates once`,
      );
    }
    if (cells.some((c) => c.status === 'unchecked')) complete = false;
  }
  return { files: [...seen].sort(byCodeUnit), complete };
}

/** A review's findings, each id once: the skeptic's verdicts are keyed by id, so a second would share the first's. */
function findingsOf(value: Record<string, unknown>, workflow: Workflow): ReviewFinding[] {
  const entries = value.findings;
  if (!Array.isArray(entries)) throw new Refusal('the findings file has no list of findings');
  const ids = new Set<string>();
  return entries.map((entry: unknown, index): ReviewFinding => {
    const n = String(index + 1);
    if (
      !isObject(entry) ||
      typeof entry.id !== 'string' ||
      typeof entry.gate !== 'string' ||
      typeof entry.row !== 'string' ||
      typeof entry.location !== 'string' ||
      typeof entry.outsideDelta !== 'boolean'
    ) {
      throw new Refusal(`the findings file's finding ${n} is not {id, gate, severity, row, location, outsideDelta}`);
    }
    const severity = SEVERITIES.find((s) => s === entry.severity);
    if (severity === undefined) {
      throw new Refusal(
        `the findings file's finding ${n} has severity ${JSON.stringify(entry.severity)}, not high, medium or low`,
      );
    }
    if (!GATES[workflow].includes(entry.gate)) {
      throw new Refusal(`the findings file's finding ${n} has gate "${entry.gate}", not one of ${workflow}'s six`);
    }
    if (ids.has(entry.id)) throw new Refusal(`the findings file names finding ${JSON.stringify(entry.id)} twice`);
    ids.add(entry.id);
    return {
      id: entry.id,
      gate: entry.gate,
      severity,
      row: entry.row,
      location: entry.location,
      outsideDelta: entry.outsideDelta,
    };
  });
}

/**
 * A reviewer's findings.json, checked as R19 says: JSON of its workflow, the round's nonce, the reviewed commit, an
 * entry with one cell for each of its six gates for every listed file, and for any file it added of its own accord.
 * Refused with the reason the re-ask is given; accepted with the files it answered and whether it is complete.
 */
export function checkFindings(text: string, expected: FindingsExpected): FindingsCheck {
  try {
    const value = parsedObject(text, 'findings file');
    if (!isObject(value)) throw new Refusal('the findings file is not a JSON object');
    if (value.workflow !== expected.workflow) {
      throw new Refusal(`the findings file is ${JSON.stringify(value.workflow)}'s, not "${expected.workflow}"'s`);
    }
    if (value.nonce !== expected.nonce) throw new Refusal("the findings file's nonce is not the round's");
    if (value.commit !== expected.commit) {
      throw new Refusal(`the findings file names commit ${String(value.commit)}, not the reviewed ${expected.commit}`);
    }
    const findings = findingsOf(value, expected.workflow);
    const { files, complete } = filesOf(value, expected.workflow);
    const missing = expected.files.find((file) => !files.includes(file));
    if (missing !== undefined) throw new Refusal(`the findings file leaves out "${missing}", a file the run changed`);
    return { kind: 'accepted', review: { workflow: expected.workflow, files, complete, findings } };
  } catch (error) {
    if (error instanceof Refusal) return { kind: 'refused', reason: error.message };
    throw error;
  }
}

export type VerdictsCheck =
  | { readonly kind: 'accepted'; readonly verdicts: ReadonlyMap<string, string> }
  | { readonly kind: 'refused'; readonly reason: string };

/** One entry of the skeptic's list: {finding, verdict, reason}, each a string. */
function verdictEntry(raw: unknown, index: number): { finding: string; verdict: string } {
  if (
    !isObject(raw) ||
    typeof raw.finding !== 'string' ||
    typeof raw.verdict !== 'string' ||
    typeof raw.reason !== 'string'
  ) {
    throw new Refusal(`the verdicts file's entry ${String(index + 1)} is not {finding, verdict, reason}`);
  }
  return { finding: raw.finding, verdict: raw.verdict };
}

/** The skeptic's answer, checked: a list of {finding, verdict, reason} judging each asked id once, in `words`. */
export function checkVerdicts(text: string, ids: readonly string[], words: readonly string[]): VerdictsCheck {
  try {
    const value = parsedObject(text, 'verdicts file');
    if (!Array.isArray(value)) throw new Refusal('the verdicts file is not a JSON list');
    const verdicts = new Map<string, string>();
    for (const [index, raw] of (value as unknown[]).entries()) {
      const entry = verdictEntry(raw, index);
      if (!ids.includes(entry.finding))
        throw new Refusal(
          `the verdicts file judges "${entry.finding}", which was not asked; answer each id exactly as the consult lists it: ${ids.join(', ')}`,
        );
      if (verdicts.has(entry.finding)) throw new Refusal(`the verdicts file judges "${entry.finding}" twice`);
      if (!words.includes(entry.verdict)) {
        const listed = `${words.slice(0, -1).join(', ')} or ${words.at(-1) ?? ''}`;
        throw new Refusal(`the verdicts file's verdict on "${entry.finding}" is "${entry.verdict}", not ${listed}`);
      }
      verdicts.set(entry.finding, entry.verdict);
    }
    const missing = ids.find((id) => !verdicts.has(id));
    if (missing !== undefined) throw new Refusal(`the verdicts file gives no verdict for "${missing}"`);
    return { kind: 'accepted', verdicts };
  } catch (error) {
    if (error instanceof Refusal) return { kind: 'refused', reason: error.message };
    throw error;
  }
}

/** The sha256 of each regular file in the round's inputs folder, by name (R19). Anything else there is refused. */
export async function inputDigests(dir: string): Promise<ReadonlyMap<string, string>> {
  const names = (await readdir(dir)).sort(byCodeUnit);
  const out = new Map<string, string>();
  for (const name of names) {
    const path = join(dir, name);
    if (!(await lstat(path)).isFile()) throw new Error(`the round's input "${name}" is not a regular file`);
    out.set(
      name,
      createHash('sha256')
        .update(await readFile(path))
        .digest('hex'),
    );
  }
  return out;
}

/**
 * A round's input not as the round recorded it (R19, R32): its name, the sha256 recorded (null for a file added since)
 * and the sha256 now (null for a file gone).
 */
export interface VoidedInput {
  readonly file: string;
  readonly recorded: string | null;
  readonly now: string | null;
}

/** The first input that differs from the digests the round recorded, or undefined when none does. */
function inputsChanged(
  recorded: ReadonlyMap<string, string>,
  now: ReadonlyMap<string, string>,
): VoidedInput | undefined {
  for (const [file, sha] of recorded) {
    const current = now.get(file);
    if (current !== sha) return { file, recorded: sha, now: current ?? null };
  }
  const added = [...now.keys()].find((name) => !recorded.has(name));
  return added === undefined ? undefined : { file: added, recorded: null, now: now.get(added) ?? null };
}

/** Why a consult was voided, in the words its re-ask is given. */
function voidReason(input: VoidedInput): string {
  return input.recorded === null
    ? `the round's input "${input.file}" was added since the round recorded its inputs`
    : `the round's input "${input.file}" changed since the round recorded it`;
}

/** One consult of a round: its answer accepted, or the round incomplete; with the re-asks it took (R19, R33). */
export type ConsultOutcome<T> =
  | { readonly kind: 'accepted'; readonly value: T; readonly reAsks: number }
  | { readonly kind: 'incomplete'; readonly reAsks: number; readonly reasons: readonly string[] };

export interface CheckedConsult<T> {
  /** Asks the member, given the reason its previous answer was refused or voided, or null the first time. */
  readonly ask: (refusal: string | null) => Promise<string>;
  readonly check: (
    text: string,
  ) => { readonly kind: 'accepted'; readonly review: T } | { readonly kind: 'refused'; readonly reason: string };
  /** The round's inputs folder, whose files must stay as the round recorded them. */
  readonly inputs: string;
  /** The sha256 of each file there, recorded when the round wrote it: every answer is checked against these (R19). */
  readonly digests: ReadonlyMap<string, string>;
  /** Told of each voided consult's input, for the log (R32). */
  readonly voided: (input: VoidedInput) => void;
}

/**
 * A consult checked as R19 says: the answer refused, or the consult voided because an input is not as the round
 * recorded it, is re-asked once with the reason; a second refusal or void makes the round INCOMPLETE, which is never a
 * pass. Each answer is checked against the recorded digests, never against a fresh reading taken before the ask, so an
 * input changed between consults, or left changed for the re-ask, voids it.
 */
export async function checkedConsult<T>(consult: CheckedConsult<T>): Promise<ConsultOutcome<T>> {
  const reasons: string[] = [];
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const text = await consult.ask(reasons.at(-1) ?? null);
    const voided = inputsChanged(consult.digests, await inputDigests(consult.inputs));
    if (voided !== undefined) consult.voided(voided);
    const checked =
      voided === undefined ? consult.check(text) : { kind: 'refused' as const, reason: voidReason(voided) };
    if (checked.kind === 'accepted') return { kind: 'accepted', value: checked.review, reAsks: attempt };
    reasons.push(checked.reason);
  }
  return { kind: 'incomplete', reAsks: 1, reasons };
}

/**
 * The key the skeptic judges a finding by, `<workflow>/<id>`: a finding is its review's (R20), and the two reviews
 * share the COVERAGE and RELIABILITY gates, so one id may stand in both for two findings.
 */
function findingKey(workflow: Workflow | 'director', id: string): string {
  return `${workflow}/${id}`;
}

/** A confirmed high or medium finding that is open, with what became of its fix session. */
export interface Open {
  /** The review it came from, or the director's own coverage finding. */
  readonly workflow: Workflow | 'director';
  readonly id: string;
  readonly gate: string;
  readonly severity: 'high' | 'medium';
  readonly row: string;
  readonly location: string;
  /** open: not yet handed to a session; fixed: its session left the tests green; the rest stay open (R20). */
  readonly state: 'open' | 'fixed' | 'fix-failed' | 'not-reached' | 'not-fixed';
  /** The director's words for its own finding. */
  readonly title?: string;
}

/** A finding listed in the record and counted among the result line's lows: a low, or one that does not count. */
interface Listed {
  readonly id: string;
  readonly severity: Severity;
}

export interface RoundInput {
  readonly round: number;
  /** Each review's accepted findings, or null for one that ended INCOMPLETE. */
  readonly reviews: Readonly<Record<Workflow, Review | null>>;
  /**
   * The skeptic's verdict on every finding of the round's reviews, by findingKey, or null when its consult ended
   * INCOMPLETE.
   */
  readonly verdicts: ReadonlyMap<string, string> | null;
  /** The director's own coverage findings of this round's measurement. */
  readonly director: readonly Open[];
  /** The open set the previous round ended with, after its fix sessions. */
  readonly previous: readonly Open[];
  /**
   * A tests-only run's test folders (R16), outside which a confirmed review finding is listed, never open, since no
   * session of that run may change a path there (A30 attempt 4, 2026-11-29); null on any other run.
   */
  readonly scope: readonly string[] | null;
  /**
   * From round 2, whether the round reviews the commit the previous round reviewed: its diff from the previous round
   * is empty, so every judged finding of its reviews lies in code unchanged since then, outside the delta, whatever
   * the reviewer marked (A30 unit 4, 2026-11-29); false in round 1.
   */
  readonly unchanged: boolean;
}

export interface Settled {
  /** A review's consult or the skeptic's ended INCOMPLETE (R19): the run ends not accepted (R17). */
  readonly incomplete: boolean;
  readonly passes: boolean;
  readonly open: readonly Open[];
  readonly listed: readonly Listed[];
}

/** States of an earlier finding that carry an outside-the-delta finding on: its fix never reached, failed or undone. */
const UNFIXED = new Set<Open['state']>(['open', 'not-reached', 'fix-failed', 'not-fixed']);

/**
 * The code review's gates of the briefs' hard floor — an exploitable security hole, data loss, a swallowed error —
 * whose high is never outside the delta: an unchanged round's high there still counts.
 */
const HARD_FLOOR: Readonly<Record<Workflow, readonly string[]>> = {
  'code-review': ['SECURITY', 'RELIABILITY'],
  'unit-tests-review': [],
};

/** Whether a finding of round 2 or later is outside the delta: marked so, or in an unchanged round below the floor. */
function outsideDelta(workflow: Workflow, f: ReviewFinding, unchanged: boolean): boolean {
  const floor = f.severity === 'high' && HARD_FLOOR[workflow].includes(f.gate);
  return f.outsideDelta || (unchanged && !floor);
}

/**
 * The open set after a round (R20). An earlier finding stays open while no later review of its workflow answered
 * for its file (or the review ended incomplete), unless its session left the tests green: a fixed finding whose file
 * is on no later list — deleted, or put back to the base — closes, since no later review can judge it (the lead's
 * reading of R20 beside the owner's coding-team-same-finding (c), 2026-11-26); otherwise this round's review
 * replaces it. A confirmed high or medium of this round is open; from round 2, one marked outsideDelta only when the
 * previous round left open, unfixed, a finding of the same workflow, file and gate (the owner's
 * coding-team-same-finding (c)), and in a round reviewing the previous round's commit (`unchanged`) every one
 * below the hard floor is read as so marked; on a tests-only run, one outside the test folders (`scope`); and a review's own at the coverage gate, the director's alone (R20); the rest are listed. The director's coverage findings are its own measurement's,
 * never carried. A round whose review or skeptic consult ended INCOMPLETE is incomplete, which is never a pass; a
 * round passes when both reviews are complete and nothing is open.
 */
export function settleRound(input: RoundInput): Settled {
  const { verdicts } = input;
  if (verdicts === null) {
    return { incomplete: true, passes: false, open: [...input.previous, ...input.director], listed: [] };
  }
  const open: Open[] = [];
  const listed: Listed[] = [];
  for (const workflow of Object.keys(GATES) as Workflow[]) {
    const earlier = input.previous.filter((o) => o.workflow === workflow);
    const settled = settleReview(input, input.reviews[workflow], earlier, verdicts);
    open.push(...settled.open);
    listed.push(...settled.listed);
  }
  open.push(...input.director);
  const incomplete = Object.values(input.reviews).some((r) => r === null);
  const complete = Object.values(input.reviews).every((r) => r?.complete === true);
  return { incomplete, passes: complete && open.length === 0, open, listed };
}

/** One workflow's part of settleRound: its earlier findings carried or replaced, and its own confirmed ones sorted. */
function settleReview(
  input: Pick<RoundInput, 'round' | 'scope' | 'unchanged'>,
  reviewed: Review | null,
  earlier: readonly Open[],
  verdicts: ReadonlyMap<string, string>,
): { open: Open[]; listed: Listed[] } {
  const { round, scope, unchanged } = input;
  if (reviewed === null) return { open: [...earlier], listed: [] };
  const open = earlier.filter((o) => o.row !== '' && !reviewed.files.includes(o.row) && o.state !== 'fixed');
  const listed: Listed[] = [];
  for (const f of reviewed.findings) {
    const key = findingKey(reviewed.workflow, f.id);
    const verdict = verdicts.get(key);
    if (verdict === undefined) throw new Error(`the finding "${key}" has no verdict of the skeptic`);
    if (verdict !== 'confirmed') continue;
    const carries = earlier.some((o) => o.row === f.row && o.gate === f.gate && UNFIXED.has(o.state));
    const outOfScope = scope !== null && !under(f.location, scope);
    // A coverage finding is the director's own (R20): a review's, at the coverage gate, is listed, never open.
    if (
      f.severity === 'low' ||
      f.gate === 'COVERAGE' ||
      outOfScope ||
      (round > 1 && outsideDelta(reviewed.workflow, f, unchanged) && !carries)
    ) {
      listed.push({ id: f.id, severity: f.severity });
      continue;
    }
    const { id, gate, severity, row, location } = f;
    open.push({ workflow: reviewed.workflow, id, gate, severity, row, location, state: 'open' });
  }
  return { open, listed };
}

/** A fix session: one member given one file's open findings, highs first (R20). */
export interface Session {
  readonly member: 'coder' | 'tester';
  readonly file: string;
  readonly findings: readonly Open[];
}

export interface FixPlan {
  readonly sessions: readonly Session[];
  /**
   * The findings no session is given: past the sixth session, a coverage format no session can fix, or a finding in a
   * file no session may change (R14), which stays open or listed by its severity.
   */
  readonly unhanded: readonly Open[];
}

const isUnmeasurable = (o: Open): boolean => o.workflow === 'director' && o.severity === 'medium';

/**
 * The round's fix sessions: each open finding goes to the tester when it is the director's coverage finding or lies
 * under the profile's test folders, else to the coder; one session for each member and file, those holding a high
 * first and then by file; at most six. `coverage not measurable` goes to no session, nor does a finding in a file no
 * session may change (`protectedPaths`, R14: a rule file, a frozen file, evidence, an install input), which a session
 * would only fail (A30 attempt 2, 2026-11-29). On a tests-only run (R16), which changes no path outside the test
 * folders, the coder is given no finding (A30 attempt 3, 2026-11-29).
 */
export function planFixes(
  open: readonly Open[],
  testDirs: readonly string[],
  protectedPaths: readonly string[],
  testsOnly: boolean,
): FixPlan {
  const groups = new Map<string, { member: Session['member']; file: string; findings: Open[] }>();
  const unhanded: Open[] = [];
  for (const o of open) {
    if (isUnmeasurable(o) || protectedPaths.includes(o.location)) {
      unhanded.push(o);
      continue;
    }
    const member = o.workflow === 'director' || under(o.location, testDirs) ? 'tester' : 'coder';
    if (testsOnly && member === 'coder') {
      unhanded.push(o);
      continue;
    }
    const key = `${member}\0${o.location}`;
    const group = groups.get(key) ?? { member, file: o.location, findings: [] };
    group.findings.push(o);
    groups.set(key, group);
  }
  const hasHigh = (g: { findings: readonly Open[] }): boolean => g.findings.some((o) => o.severity === 'high');
  const ordered = [...groups.values()]
    .map((g) => ({
      ...g,
      findings: [...g.findings].sort((a, b) => Number(a.severity === 'medium') - Number(b.severity === 'medium')),
    }))
    .sort(
      (a, b) => Number(hasHigh(b)) - Number(hasHigh(a)) || byCodeUnit(a.file, b.file) || byCodeUnit(a.member, b.member),
    );
  const sessions = ordered.slice(0, MAX_SESSIONS);
  const late = ordered.slice(MAX_SESSIONS).flatMap((g) => g.findings);
  return { sessions, unhanded: [...late, ...unhanded] };
}

/** Each finding's state after the sessions ran: fixed when its session left the tests green, else fix-failed (R20). */
export function markFixes(plan: FixPlan, green: readonly boolean[]): Open[] {
  if (green.length !== plan.sessions.length) {
    throw new Error(`${String(plan.sessions.length)} sessions were planned and ${String(green.length)} outcomes given`);
  }
  const fixed = plan.sessions.flatMap((s, i) =>
    s.findings.map((o): Open => ({ ...o, state: green[i] === true ? 'fixed' : 'fix-failed' })),
  );
  return [...fixed, ...plan.unhanded.map((o): Open => ({ ...o, state: 'not-reached' }))];
}

/**
 * The open set after round 3's last check (R20), its verdicts by findingKey: a review's high its session fixed closes
 * when the skeptic answers `fixed` and becomes `not-fixed` otherwise; a high whose fix failed or was never reached
 * stays as it is; mediums stay open. The director's coverage findings are not the skeptic's and pass through as they
 * are: the director's next measurement judges them (lastCheck).
 */
export function afterLastCheck(open: readonly Open[], verdicts: ReadonlyMap<string, string>): Open[] {
  return open.flatMap((o): Open[] => {
    if (o.severity !== 'high' || o.workflow === 'director') return [o];
    const key = findingKey(o.workflow, o.id);
    const verdict = verdicts.get(key);
    if (verdict === undefined) throw new Error(`the high "${key}" has no verdict of the last check`);
    if (o.state !== 'fixed') return [o];
    return verdict === 'fixed' ? [] : [{ ...o, state: 'not-fixed' }];
  });
}

/** What follows a round: the run's result, or another round. */
export type LoopStep = RunResult | { readonly kind: 'next' };

/**
 * What the loop does after a round (R17, R20): end not accepted at an incomplete round, in any round (R19's
 * INCOMPLETE is never a pass); converge on a pass; go on to the next round; or, at round 3, end capped or with highs
 * open. The final full run of every command, which can still end the run, is the caller's.
 */
export function loopResult(state: { readonly round: number } & Settled): LoopStep {
  if (state.incomplete) return { kind: 'incomplete', round: state.round };
  if (state.passes) return { kind: 'converged', lows: state.listed.length };
  if (state.round < MAX_ROUNDS) return { kind: 'next' };
  const highs = state.open.filter((o) => o.severity === 'high').length;
  if (highs > 0) return { kind: 'highs-open', highs };
  return { kind: 'capped', mediums: state.open.length, lows: state.listed.length };
}

/** The members a round consults (R19). */
export type RoundMember = 'code-reviewer' | 'test-reviewer' | 'skeptic';

/** Each review's member and the profile's folders its list is taken from (R19). */
const REVIEWERS: readonly (readonly [Workflow, Exclude<RoundMember, 'skeptic'>, 'sourceDirs' | 'testDirs'])[] = [
  ['code-review', 'code-reviewer', 'sourceDirs'],
  ['unit-tests-review', 'test-reviewer', 'testDirs'],
];

/** One of the base's rule files: its path in the repository and its text as it stood at the base (R15, R19). */
interface RuleFile {
  readonly path: string;
  readonly text: string;
}

/** What the rounds are given once, before round 1. */
export interface RoundsSetup {
  /** The channel's root, `/channel`; each round's inputs go in its `round-<n>/`. */
  readonly channel: string;
  /** The accepted profile, as the analyst's file holds it, and the two lists of folders read from it (R15). */
  readonly profile: string;
  readonly sourceDirs: readonly string[];
  readonly testDirs: readonly string[];
  /** The base's rule files, kept at the baseline (R15). */
  readonly rules: readonly RuleFile[];
  /** The tester's new tests (R16 step 1), which the test reviewer is told; empty is `no new tests`, its to judge. */
  readonly newTests: readonly string[];
  /** A tests-only answer's reason (R16 step 2's check skipped), which the test reviewer is told and judges; else null. */
  readonly testsOnly: string | null;
  /** The files no session may change (R14), whose findings no fix session is given. */
  readonly protectedPaths: readonly string[];
}

/** The director's measurement of a round's commit (R13): the record's text and its coverage findings (R20). */
interface Measured {
  /** The reviewed commit: the work tree's commit when the round begins. */
  readonly commit: string;
  /** The measurements of record, as the reviewers read them. */
  readonly measurements: string;
  /** The director's own coverage findings of this measurement (coverageFindings). */
  readonly coverage: readonly Open[];
}

/** The round's diffs from the director's git (R4, R19). */
interface RoundDiffs {
  /** `git diff --name-status -z <base> <commit>`, read by reviewFiles. */
  readonly nameStatusZ: string;
  /** The diff from the base to the reviewed commit. */
  readonly fromBase: string;
  /** From round 2, the diff from the previous round's commit; null in round 1. */
  readonly fromPrevious: string | null;
}

/** A port's answer: its value, or the run's end, which the port decides (a member's BLOCKED, a budget reached). */
type Ported<T> = { readonly kind: 'value'; readonly value: T } | { readonly kind: 'end'; readonly result: RunResult };

/** What the rounds drive and do not do themselves. */
export interface RoundsPorts {
  /** R13: every profiled command of record at the work tree's commit. */
  readonly measure: (round: number) => Promise<Measured>;
  /** The round's diffs: from the base, and from `previous`, the previous round's commit, when it is not null. */
  readonly diffs: (commit: string, previous: string | null) => Promise<RoundDiffs>;
  /** A fresh 32-hex nonce for the round (R19). */
  readonly nonce: () => string;
  /** R12: consults `member` with `text` and gives the text of the file its answer names. */
  readonly consult: (member: RoundMember, text: string) => Promise<Ported<string>>;
  /** R14: runs one fix session with its checks, then the test command; whether it left the tests green. */
  readonly fix: (session: Session, round: number) => Promise<Ported<boolean>>;
  /** R32: a consult voided because one of the round's inputs is not as recorded, logged with both sha256. */
  readonly voided: (input: VoidedInput) => void;
}

/**
 * The names of a round's files in its folder (R19); a rule file's is `rule-<n>-<its base name>`. The two findings
 * files are the reviews' accepted answers, written once both are in, for the skeptic to read.
 */
const INPUT_NAMES = {
  profile: 'profile.json',
  measurements: 'measurements.json',
  fromBase: 'diff-from-base.patch',
  fromPrevious: 'diff-from-previous.patch',
  lists: { 'code-review': 'files-code-review.json', 'unit-tests-review': 'files-unit-tests-review.json' },
  findings: { 'code-review': 'findings-code-review.json', 'unit-tests-review': 'findings-unit-tests-review.json' },
} as const;

/** A rule file's name in the round's folder: its number from 1 and its base name, anything else replaced by `_`. */
function ruleName(index: number, path: string): string {
  const base = path.slice(path.lastIndexOf('/') + 1).replaceAll(/[^A-Za-z0-9._-]/gu, '_');
  return `rule-${String(index + 1)}-${base}`;
}

/** A round's inputs as written: the folder, each rule file's path and name there, and every file's sha256. */
export interface RoundInputs {
  readonly folder: string;
  readonly rules: readonly (readonly [string, string])[];
  readonly digests: ReadonlyMap<string, string>;
}

/** What a round's folder holds but the profile and the rule files, which are the run's. */
export interface InputsContent {
  readonly round: number;
  readonly measurements: string;
  readonly diffs: RoundDiffs;
  readonly lists: Readonly<Record<Workflow, readonly string[]>>;
}

/** Writes one file of a round's folder: exclusive create, read-only to every member. */
const writeInput = (folder: string, name: string, text: string): Promise<void> =>
  writeFile(join(folder, name), text, { flag: 'wx', mode: 0o444 });

/**
 * Writes a round's inputs to `<channel>/round-<n>/` (R19): the profile, the measurements of record, the base's rule
 * files, the diff from the base, from round 2 the diff from the previous round, and each review's list of files, one
 * JSON list. The folder must not exist; each file's sha256 is returned for the record and the consults' watch.
 */
export async function writeRoundInputs(setup: RoundsSetup, content: InputsContent): Promise<RoundInputs> {
  const folder = join(setup.channel, `round-${String(content.round)}`);
  await mkdir(folder, { mode: 0o755 });
  const rules = setup.rules.map((rule, i) => [rule.path, ruleName(i, rule.path)] as const);
  const files: [string, string][] = [
    [INPUT_NAMES.profile, setup.profile],
    [INPUT_NAMES.measurements, content.measurements],
    ...setup.rules.map((rule, i): [string, string] => [ruleName(i, rule.path), rule.text]),
    [INPUT_NAMES.fromBase, content.diffs.fromBase],
    ...REVIEWERS.map(([w]): [string, string] => [INPUT_NAMES.lists[w], `${JSON.stringify(content.lists[w])}\n`]),
  ];
  if (content.diffs.fromPrevious !== null) files.push([INPUT_NAMES.fromPrevious, content.diffs.fromPrevious]);
  for (const [name, text] of files) await writeInput(folder, name, text);
  return { folder, rules, digests: await inputDigests(folder) };
}

/** The line that re-asks a refused or voided answer, after a blank line. */
const reAsked = (refusal: string | null): string[] =>
  refusal === null ? [] : ['', `Your previous answer was refused: ${refusal}. Answer again.`];

/**
 * The test reviewer's line naming the tester's new tests, or R16's `no new tests`, and a tests-only answer's reason,
 * for it to judge (R18).
 */
const newTestsLine = (tests: readonly string[], testsOnly: string | null): string =>
  `the tester's new tests: ${tests.length === 0 ? 'no new tests' : tests.join(', ')}${
    testsOnly === null ? '' : ` (tests only: ${testsOnly})`
  }`;

/** What a reviewer's consult says (R19): its workflow, the round, the nonce, the commit and where each input is. */
function reviewerText(
  workflow: Workflow,
  round: number,
  nonce: string,
  commit: string,
  inputs: RoundInputs,
  refusal: string | null,
  testsLine: string,
): string {
  const rules = inputs.rules.map(([path, name]) => `${name} (${path})`).join(', ');
  return [
    `workflow: ${workflow}`,
    `round: ${String(round)}`,
    `nonce: ${nonce}`,
    `commit: ${commit}`,
    `the round's folder: ${inputs.folder}/`,
    `the profile: ${INPUT_NAMES.profile}`,
    `the measurements of record: ${INPUT_NAMES.measurements}`,
    `the base's rule files: ${rules === '' ? 'none' : rules}`,
    `the diff from the base: ${INPUT_NAMES.fromBase}`,
    `the list of files: ${INPUT_NAMES.lists[workflow]}`,
    ...(round > 1 ? [`the diff from the previous round: ${INPUT_NAMES.fromPrevious}`] : []),
    ...(workflow === 'unit-tests-review' ? [testsLine] : []),
    ...reAsked(refusal),
  ].join('\n');
}

/** What the skeptic's consult says (R19, R20): its kind, the round's folder, the reviews' answers and the ids. */
function skepticText(
  kind: 'findings' | 'last-check',
  round: number,
  folder: string,
  ids: readonly string[],
  refusal: string | null,
): string {
  const asked = kind === 'findings' ? "a round's findings" : "round 3's last check";
  const answers = REVIEWERS.map(([w]) => INPUT_NAMES.findings[w]).join(', ');
  return [
    `${asked}: round ${String(round)}`,
    `the round's folder: ${folder}/`,
    `the reviews' answers: ${answers}`,
    `the ids you answer: ${ids.join(', ')}`,
    ...reAsked(refusal),
  ].join('\n');
}

/** A round as the record keeps it (R21): its commit, nonce, inputs' sha256, every answer, the settled round, fixes. */
interface RoundLog {
  readonly round: number;
  readonly commit: string;
  readonly nonce: string;
  readonly digests: ReadonlyMap<string, string>;
  /** Each answer of the round, accepted or refused, in the order given: the member and its text. */
  readonly answers: readonly (readonly [RoundMember, string])[];
  /** The round settled, or null when it ended before. */
  readonly settled: Settled | null;
  /** Each fix session's outcome in order: whether it left the tests green. */
  readonly fixes: readonly boolean[];
  /** Round 3's measurement after its fix sessions, taken to judge the director's coverage findings, or null (R20). */
  readonly remeasured: Measured | null;
}

/** The rounds' end: the run's result, every round's record, and the consults made, re-asks among them (R33). */
export interface RoundsOutcome {
  readonly result: RunResult;
  readonly rounds: readonly RoundLog[];
  readonly consults: number;
}

/** Thrown inside a consult whose port ended the run, and caught at consultThrough's edge. */
class RoundsEnded extends Error {
  readonly result: RunResult;
  constructor(result: RunResult) {
    super('a port ended the run');
    this.result = result;
  }
}

/** A round's running record and the run's consult count. */
interface Tally {
  answers: [RoundMember, string][];
  fixes: boolean[];
  consults: number;
}

/** A check's answer in checkedConsult's shape. */
type Checked<T> =
  { readonly kind: 'accepted'; readonly review: T } | { readonly kind: 'refused'; readonly reason: string };

/** The skeptic's verdicts checked in checkedConsult's shape. */
const verdictsCheck =
  (ids: readonly string[], words: readonly string[]) =>
  (text: string): Checked<ReadonlyMap<string, string>> => {
    const checked = checkVerdicts(text, ids, words);
    return checked.kind === 'accepted' ? { kind: 'accepted', review: checked.verdicts } : checked;
  };

/**
 * One checked consult through the port (R19): each ask counted and its answer kept; a port's end thrown as
 * RoundsEnded; INCOMPLETE thrown as the round's result, which is never a pass.
 */
async function consultThrough<T>(
  ports: RoundsPorts,
  tally: Tally,
  consult: {
    member: RoundMember;
    round: number;
    folder: string;
    digests: ReadonlyMap<string, string>;
    text: (refusal: string | null) => string;
  },
  check: (text: string) => Checked<T>,
): Promise<T> {
  const outcome = await checkedConsult<T>({
    inputs: consult.folder,
    digests: consult.digests,
    voided: ports.voided,
    check,
    ask: async (refusal) => {
      tally.consults += 1;
      const answer = await ports.consult(consult.member, consult.text(refusal));
      if (answer.kind === 'end') throw new RoundsEnded(answer.result);
      tally.answers.push([consult.member, answer.value]);
      return answer.value;
    },
  });
  if (outcome.kind === 'incomplete') throw new RoundsEnded({ kind: 'incomplete', round: consult.round });
  return outcome.value;
}

/**
 * A round's reviews: both reviewers consulted and checked against the inputs' recorded digests, then their accepted
 * answers written for the skeptic; with the digests the skeptic's consults are checked against, the answers' added.
 */
async function roundReviews(
  ports: RoundsPorts,
  tally: Tally,
  round: {
    round: number;
    nonce: string;
    commit: string;
    inputs: RoundInputs;
    lists: InputsContent['lists'];
    testsLine: string;
  },
): Promise<{ reviews: Record<Workflow, Review>; watched: ReadonlyMap<string, string> }> {
  const reviews: Partial<Record<Workflow, Review>> = {};
  const texts: Partial<Record<Workflow, string>> = {};
  for (const [workflow, member] of REVIEWERS) {
    const expected = { workflow, nonce: round.nonce, commit: round.commit, files: round.lists[workflow] };
    const text = (refusal: string | null): string =>
      reviewerText(workflow, round.round, round.nonce, round.commit, round.inputs, refusal, round.testsLine);
    reviews[workflow] = await consultThrough(
      ports,
      tally,
      { member, round: round.round, folder: round.inputs.folder, digests: round.inputs.digests, text },
      (answer) => {
        texts[workflow] = answer;
        const checked = checkFindings(answer, expected);
        return checked.kind === 'accepted' ? { kind: 'accepted', review: checked.review } : checked;
      },
    );
  }
  const watched = new Map(round.inputs.digests);
  for (const [workflow] of REVIEWERS) {
    const text = texts[workflow] ?? '';
    await writeInput(round.inputs.folder, INPUT_NAMES.findings[workflow], text);
    watched.set(INPUT_NAMES.findings[workflow], createHash('sha256').update(text).digest('hex'));
  }
  return { reviews: reviews as Record<Workflow, Review>, watched };
}

/** What a round is given: its number, the previous round's open set and commit. */
interface RoundContext {
  readonly round: number;
  readonly previous: readonly Open[];
  readonly previousCommit: string | null;
}

/** A round's measurement and nonce, taken before anything can end it, and what it settled to. */
interface RoundRun {
  readonly measured: Measured;
  readonly nonce: string;
  digests: ReadonlyMap<string, string>;
  settled: Settled | null;
  remeasured: Measured | null;
}

/**
 * One round (R19, R20): its diffs and inputs, both reviews and the skeptic's verdicts, the round settled, and, when it
 * neither passes nor ends the run, its fix sessions; at round 3, the last check. The run's result, or the open set
 * the next round starts from. A port's end, or an INCOMPLETE consult, is thrown as RoundsEnded.
 */
async function playRound(
  setup: RoundsSetup,
  ports: RoundsPorts,
  tally: Tally,
  context: RoundContext,
  run: RoundRun,
): Promise<RunResult | readonly Open[]> {
  const { round } = context;
  const { commit } = run.measured;
  const diffs = await ports.diffs(commit, context.previousCommit);
  const lists = {
    'code-review': reviewFiles(diffs.nameStatusZ, setup.sourceDirs),
    'unit-tests-review': reviewFiles(diffs.nameStatusZ, setup.testDirs),
  };
  const inputs = await writeRoundInputs(setup, { round, measurements: run.measured.measurements, diffs, lists });
  run.digests = inputs.digests;
  const { reviews, watched } = await roundReviews(ports, tally, {
    round,
    nonce: run.nonce,
    commit,
    inputs,
    lists,
    testsLine: newTestsLine(setup.newTests, setup.testsOnly),
  });
  const ids = Object.values(reviews).flatMap((r) => r.findings.map((f) => findingKey(r.workflow, f.id)));
  const text = (refusal: string | null): string => skepticText('findings', round, inputs.folder, ids, refusal);
  const verdicts =
    ids.length === 0
      ? new Map<string, string>()
      : await consultThrough(
          ports,
          tally,
          { member: 'skeptic', round, folder: inputs.folder, digests: watched, text },
          verdictsCheck(ids, ROUND_VERDICTS),
        );
  const settled = settleRound({
    round,
    reviews,
    verdicts,
    director: run.measured.coverage,
    previous: context.previous,
    scope: setup.testsOnly === null ? null : setup.testDirs,
    unchanged: context.previousCommit === commit,
  });
  run.settled = settled;
  const step = loopResult({ round, ...settled });
  if (step.kind !== 'next' && (round < MAX_ROUNDS || settled.passes)) return step;
  const plan = planFixes(settled.open, setup.testDirs, setup.protectedPaths, setup.testsOnly !== null);
  for (const session of plan.sessions) {
    const fixed = await ports.fix(session, round);
    if (fixed.kind === 'end') throw new RoundsEnded(fixed.result);
    tally.fixes.push(fixed.value);
  }
  const open = markFixes(plan, tally.fixes);
  if (round < MAX_ROUNDS) return open;
  return lastCheck(ports, tally, run, { round, folder: inputs.folder, digests: watched, open, settled });
}

/**
 * The review rounds (R19, R20): at most three, each measured, its inputs written and watched, both reviewers and then
 * the skeptic consulted and checked, the round settled, and, when it neither passes nor ends the run, its fix
 * sessions run in order; after round 3's sessions, the skeptic's last check of its reviews' highs, and the director's
 * measurement again when one of its coverage findings is open. Ends with R17's result —
 * converged, capped, highs open, a round incomplete — or the one a port ended the run with. The final full run of
 * every command, which can still end the run, is the caller's.
 */
export async function runRounds(setup: RoundsSetup, ports: RoundsPorts): Promise<RoundsOutcome> {
  const rounds: RoundLog[] = [];
  const tally: Tally = { answers: [], fixes: [], consults: 0 };
  let context: RoundContext = { round: 1, previous: [], previousCommit: null };
  for (;;) {
    tally.answers = [];
    tally.fixes = [];
    const measured = await ports.measure(context.round);
    const run: RoundRun = { measured, nonce: ports.nonce(), digests: new Map(), settled: null, remeasured: null };
    let played: RunResult | readonly Open[];
    try {
      played = await playRound(setup, ports, tally, context, run);
    } catch (error) {
      if (!(error instanceof RoundsEnded)) throw error;
      played = error.result;
    }
    const { round } = context;
    const { nonce, digests, settled, remeasured } = run;
    rounds.push({
      round,
      commit: measured.commit,
      nonce,
      digests,
      answers: tally.answers,
      settled,
      fixes: tally.fixes,
      remeasured,
    });
    if (!Array.isArray(played)) return { result: played as RunResult, rounds, consults: tally.consults };
    context = { round: round + 1, previous: played, previousCommit: measured.commit };
  }
}

/**
 * Round 3's end (R20): the skeptic's last check of every open high of the reviews, then the result — highs open, or
 * capped with the mediums still open and the round's listed findings counted as lows. A coverage finding is the
 * director's and the skeptic does not judge it: when one is open after the sessions, the director measures again and
 * that measurement's coverage findings take the place of the round's, so a file still below the bar stays open.
 */
async function lastCheck(
  ports: RoundsPorts,
  tally: Tally,
  run: RoundRun,
  last: {
    round: number;
    folder: string;
    digests: ReadonlyMap<string, string>;
    open: readonly Open[];
    settled: Settled;
  },
): Promise<RunResult> {
  const highs = last.open
    .filter((o) => o.severity === 'high' && o.workflow !== 'director')
    .map((o) => findingKey(o.workflow, o.id));
  let open = last.open;
  if (highs.length > 0) {
    const verdicts = await consultThrough(
      ports,
      tally,
      {
        member: 'skeptic',
        round: last.round,
        folder: last.folder,
        digests: last.digests,
        text: (refusal) => skepticText('last-check', last.round, last.folder, highs, refusal),
      },
      verdictsCheck(highs, LAST_CHECK_VERDICTS),
    );
    open = afterLastCheck(open, verdicts);
  }
  if (open.some((o) => o.workflow === 'director')) {
    const remeasured = await ports.measure(last.round);
    run.remeasured = remeasured;
    open = [...open.filter((o) => o.workflow !== 'director'), ...remeasured.coverage];
  }
  const step = loopResult({ round: last.round, incomplete: false, passes: false, open, listed: last.settled.listed });
  if (step.kind === 'next') throw new Error(`round ${String(last.round)} is the last round`);
  return step;
}
