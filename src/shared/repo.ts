// The repository routes' bodies and answers (docs/plans/archive/coding-agent.md R12, R20, R24): what a folder member asks the
// daemon for its copy-in and its copy-out, and what the daemon answers. The daemon and the agent SDK share them, so
// neither can read the other's words differently. Each route answers JSON once its work ends; an expected failure is a
// RepoRefusal with status 200 (PRINCIPLES §11: expected failures are data).

import { byCodeUnit } from './order.js';

/** The copy-in route's whole bound (R12): the preflight, the bundle, the scans and the copy into the container. */
export const COPY_IN_BOUND_MS = 600_000;
/** The copy-out route's whole bound (R20): the copy 120,000, the checks 360,000, R24's re-checks, fetch and merge 360,000. */
export const COPY_OUT_BOUND_MS = 840_000;
/** What the agent waits on each route beyond its bound (R14). */
export const ROUTE_MARGIN_MS = 30_000;
/** The most bytes a bundle may be, either way (R12, R14, R20). */
export const BUNDLE_MAX_BYTES = 1_073_741_824;

/** The copy-in's answer: the base (HEAD's sha) and the branch the bundle holds. */
export interface CopyInAnswer {
  readonly ok: true;
  readonly base: string;
  readonly branch: string;
}

/** How opencode ended, as the agent saw it (R25). */
export interface OpencodeEnd {
  readonly exit: number | null;
  readonly signal: string | null;
  readonly pastBound: boolean;
}

/** The copy-out's body (R20): whether /result/result.bundle holds a result, and how opencode ended. */
export interface CopyOutRequest {
  readonly bundle: boolean;
  readonly opencode: OpencodeEnd;
}

/**
 * A team's copy-out body (docs/plans/archive/coding-team.md R5): whether /result/result.bundle holds a result, the run's R17
 * line, and where the director packed its record (R21), which is always RECORD_ARCHIVE.
 */
export interface TeamCopyOutRequest {
  readonly bundle: boolean;
  readonly result: string;
  readonly record: string;
}

/** Where a team's director packs its record, root's at 0400 in its /result (coding-team R5, R21; Answered 37). */
export const RECORD_ARCHIVE = '/result/record.tar';

/** A path R23 flags, with why. */
export interface FlaggedPath {
  readonly path: string;
  readonly reason: string;
}

/** What became of a task's result (R24). */
export type Outcome =
  | { readonly kind: 'fast-forwarded'; readonly base: string; readonly tip: string; readonly commits: number }
  | {
      readonly kind: 'kept';
      readonly reason: string;
      readonly bundle: string;
      readonly nextStep: string;
      readonly flagged: readonly FlaggedPath[];
    }
  | { readonly kind: 'nothing-to-deliver' };

export interface CopyOutAnswer {
  readonly ok: true;
  readonly outcome: Outcome;
  /** A team's record folder on the host, `ASHA_HOME/coding-team-runs/<run id>/record/` (coding-team R21); a single agent's has none. */
  readonly record?: string;
}

/** An expected failure of either route: its reason in the requirement's words, and what git or the check said. */
export interface RepoRefusal {
  readonly ok: false;
  readonly reason: string;
  readonly detail: string;
  /** A team's copy-out refused after its record was kept: the record's folder on the host (coding-team R21). */
  readonly record?: string;
}

/** R24's sentence before the flagged paths. */
export const FLAGGED_SENTENCE = 'Read these before you apply it: another program may run them';

/** R24's sentence after a fast-forward, `<base>` filled in. */
export function reviewSentence(base: string): string {
  return `Review these commits before you run anything in the folder; \`git reset --keep ${base}\` undoes them.`;
}

/** The kept answer's lines: the flagged paths first, with R24's sentence, then the reason, the bundle and its next step. */
function keptText(outcome: Extract<Outcome, { readonly kind: 'kept' }>): string {
  const flagged =
    outcome.flagged.length === 0
      ? []
      : [`${FLAGGED_SENTENCE}:`, ...outcome.flagged.map((f) => `- ${f.path}: ${f.reason}`), ''];
  return [
    ...flagged,
    `Kept outside the repository: ${outcome.reason}.`,
    `The result: ${outcome.bundle}`,
    `Next step: ${outcome.nextStep}`,
  ].join('\n');
}

/** The answer's text, which the agent's reply carries (R24): which happened and why, the flagged paths first. */
export function outcomeText(outcome: Outcome): string {
  if (outcome.kind === 'nothing-to-deliver') return 'Nothing to deliver: the task left no commit.';
  if (outcome.kind === 'kept') return keptText(outcome);
  return [
    `Fast-forwarded the branch from ${outcome.base} to ${outcome.tip} (${String(outcome.commits)} commits).`,
    reviewSentence(outcome.base),
  ].join('\n');
}

const OPENCODE_KEYS = ['exit', 'signal', 'pastBound'];
const REQUEST_KEYS = ['bundle', 'opencode'];
const TEAM_REQUEST_KEYS = ['bundle', 'result', 'record'];

/** Whether `value` is a plain object holding exactly `keys`. */
function closedObject(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const own = Object.keys(value).sort(byCodeUnit);
  return own.length === keys.length && [...keys].sort(byCodeUnit).every((k, i) => own[i] === k);
}

/** The copy-out's body read from JSON, or why it is refused: a closed object of exactly R20's keys and types. */
export function parseCopyOutRequest(body: unknown): CopyOutRequest | { readonly problem: string } {
  if (!closedObject(body, REQUEST_KEYS)) return { problem: 'the body must be exactly {bundle, opencode}' };
  const { bundle, opencode } = body;
  if (typeof bundle !== 'boolean') return { problem: 'bundle must be true or false' };
  if (!closedObject(opencode, OPENCODE_KEYS)) return { problem: 'opencode must be exactly {exit, signal, pastBound}' };
  const { exit, signal, pastBound } = opencode;
  if (exit !== null && !(typeof exit === 'number' && Number.isInteger(exit)))
    return { problem: 'opencode.exit must be a whole number or null' };
  if (signal !== null && typeof signal !== 'string') return { problem: 'opencode.signal must be a string or null' };
  if (typeof pastBound !== 'boolean') return { problem: 'opencode.pastBound must be true or false' };
  return { bundle, opencode: { exit, signal, pastBound } };
}

/**
 * A team's copy-out body read from JSON (coding-team R5), or why it is refused: exactly {bundle, result, record}, the
 * result any string (whether it is accepted is the delivery's, by R17's forms), the record RECORD_ARCHIVE.
 */
export function parseTeamCopyOutRequest(body: unknown): TeamCopyOutRequest | { readonly problem: string } {
  if (!closedObject(body, TEAM_REQUEST_KEYS))
    return { problem: "a team's body must be exactly {bundle, result, record}" };
  const { bundle, result, record } = body;
  if (typeof bundle !== 'boolean') return { problem: 'bundle must be true or false' };
  if (typeof result !== 'string') return { problem: 'result must be a string' };
  if (record !== RECORD_ARCHIVE) return { problem: `record must be ${JSON.stringify(RECORD_ARCHIVE)}` };
  return { bundle, result, record };
}
