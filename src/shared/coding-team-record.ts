// The coding team's run record and reply (docs/plans/archive/coding-team.md R21, R5; the lead's call, Answered 37): where the
// director packs its record, the names every entry of it must have, the files in it the daemon reads, and the reply's
// form. The director packs /director/record/ as one uncompressed tar at src/shared/repo.ts's RECORD_ARCHIVE, which its copy-out request
// names and the daemon takes through copyOut (src/daemon/repo/record.ts). Shared, because the director's image may
// import only src/shared and src/agent-sdk, and the daemon reads by the same names.

import { dirname } from 'node:path';

import { outcomeText, type Outcome } from './repo.js';

/** The most the record's tar may hold, and the most its entries' sizes may sum to (R21). */
export const RECORD_MAX_BYTES = 64 * 1024 * 1024;
/** The most entries the record's tar may hold (R21). */
export const RECORD_MAX_ENTRIES = 10_000;

/**
 * R21's names rule for every entry of the record: lower-case letters, digits, `.`, `_` and `-`, in components that
 * begin with a letter or a digit, joined by `/`. "rounds/1/findings-code-review.json" matches; "../x", "/etc/x",
 * ".hidden", "rules/AGENTS.md" and "a//b" do not.
 */
export const RECORD_NAME = /^[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*)*$/;

/**
 * The record's layout, relative to its folder (R21: "the task, the profile, the install's output and manifest, every
 * command of record with its exit code and output, each round's inputs, findings.json and verdicts"). A name a file of
 * the repository gives (a rule file's) never names an entry: it is stored under its number, and `rules/index.json`
 * maps each number to its path and sha256.
 */
export const RECORD_LAYOUT = {
  /** The run's task, the first user message, as given. */
  task: 'task.txt',
  /** The run's R17 line. */
  result: 'result.txt',
  /** The accepted profile (R15), which the daemon reads for R6's flagged paths. */
  profile: 'profile.json',
  /** The install manifest (R36), `{entries: []}` with no install, which the daemon reads for R5's install check. */
  manifest: 'install/manifest.json',
  /** Each install stage's answer, `install/<stage>.json` (exit, duration, output). */
  install: 'install',
  /** Every command of record, `commands/<nnn>-<key>.json` and `.out` (R13, commands.ts). */
  commands: 'commands',
  /** The base's rule files, `rules/<n>.txt`, and `rules/index.json` (R15, R19). */
  rules: 'rules',
  /** Every answer file a member named, `answers/<member>-<n>.json` or `.md`, copied on receipt (R12). */
  answers: 'answers',
  /** Each round's record, `rounds/<n>/`: its inputs, each review's findings.json, the skeptic's verdicts and log.json. */
  rounds: 'rounds',
  /** Each member session's record, `sessions/<nnn>-<member>.json` (R14, R16). */
  sessions: 'sessions',
} as const;

/**
 * A finding the run lists, with its file and line (R21): a medium or a low, or a high a reviewer marked outside the
 * delta that carried on no earlier finding, listed with its severity and counted among the lows (R20).
 */
export interface ListedFinding {
  readonly severity: 'high' | 'medium' | 'low';
  /** The file its row names, or '' for a finding of its review as a whole. */
  readonly file: string;
  /** Its line, or null when the finding gives none. */
  readonly line: number | null;
  readonly title: string;
}

/** A commit the director made, by its sha and its message's first line. */
export interface TeamCommit {
  readonly sha: string;
  readonly subject: string;
}

/** What the team's reply carries (R21). */
export interface TeamReply {
  /** R17's line, or `not accepted: copy-out refused: <reason>` when the daemon refused the copy-out. */
  readonly result: string;
  readonly commits: readonly TeamCommit[];
  /** What the copy-out did with the result (its flagged paths among it), or null when it was refused. */
  readonly outcome: Outcome | null;
  readonly findings: readonly ListedFinding[];
  /** The record's folder on the host, `ASHA_HOME/coding-team-runs/<run id>/record/`, or null when none was kept. */
  readonly record: string | null;
}

/** The sentence a kept result's reply carries: the run's folder is the user's to delete (R21). */
function yoursToDelete(runFolder: string): string {
  return `This run's folder, ${runFolder}, holds the result: it is yours to delete; asha never deletes it.`;
}

/** Where a finding is: its file and line, its file alone, or its review as a whole. */
function place(finding: ListedFinding): string {
  if (finding.file === '') return 'the review as a whole';
  return finding.line === null ? finding.file : `${finding.file}:${String(finding.line)}`;
}

/** The team's reply's text (R21): the result line, the commits, the copy-out's outcome, the findings and the report. */
export function teamReplyText(reply: TeamReply): string {
  const commits =
    reply.commits.length === 0
      ? ['Commits made: none.']
      : ['Commits made:', ...reply.commits.map((c) => `- ${c.sha} ${c.subject}`)];
  const findings =
    reply.findings.length === 0
      ? ['Findings listed: none.']
      : ['Findings listed:', ...reply.findings.map((f) => `- ${f.severity} ${place(f)}: ${f.title}`)];
  const kept = reply.outcome?.kind === 'kept' && reply.record !== null ? [yoursToDelete(dirname(reply.record))] : [];
  const report = reply.record === null ? [] : [`The report: ${reply.record}/report.html`];
  return [
    reply.result,
    '',
    ...commits,
    ...(reply.outcome === null ? [] : ['', outcomeText(reply.outcome), ...kept]),
    '',
    ...findings,
    ...(report.length === 0 ? [] : ['', ...report]),
  ].join('\n');
}
