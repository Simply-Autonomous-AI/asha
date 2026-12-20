// The coding team's eval, each run's score as soon as that run ends (docs/plans/archive/coding-team.md A30; the lead,
// 2026-11-28): vitest prints a case's pass or fail only when the whole file ends, about seven hours into the eval, so
// tests/agents/coding-team-eval.studio.test.ts appends one line a run to CODING_TEAM_EVAL_PROGRESS, flushed before the
// next run starts, which the studio's guard (evals/probes/coding-team-2026-11-28/studio/a30guard.sh) reads. Two lines:
// the director's reply's first line once the task's command returns, then the run's score. With
// CODING_TEAM_EVAL_STOP_ON_FAIL=1 every run after a failed one is skipped rather than launched (the lead's rule: at a
// failed run the attempt cannot score 15 of 15). Neither changes the results record or its 15-of-15 rule.
// tests/unit/coding-team-eval-progress.test.ts holds it.

import { closeSync, fsyncSync, openSync, writeSync } from 'node:fs';
import { isAbsolute } from 'node:path';

import type { CaseId, EvalCase, EvalSelection } from '../../evals/coding-team/score.js';

/** One planned run: the case and which repeat of it. */
export interface PlannedRun {
  readonly evalCase: EvalCase;
  readonly repeat: number;
}

/** The selection's runs in order: each selected case, in the eval's order, its repeats one after another. */
export function runPlan(selection: EvalSelection, cases: readonly EvalCase[]): PlannedRun[] {
  return cases
    .filter((c) => selection.cases.includes(c.id))
    .flatMap((evalCase) => Array.from({ length: selection.repeats }, (_, i) => ({ evalCase, repeat: i + 1 })));
}

/** The one case whose pass rule is a refusal (R30's case 5); every other case's starts with an accepted run. */
const REFUSAL_CASE: CaseId = 'contradiction';

/** A scored run's line: case, repeat, passed, failures, ms and the ISO time, in that order. */
export function scoredLine(run: {
  readonly case: CaseId;
  readonly repeat: number;
  readonly failures: readonly string[];
  readonly ms: number;
  readonly at: Date;
}): string {
  return `${JSON.stringify({
    case: run.case,
    repeat: run.repeat,
    passed: run.failures.length === 0,
    failures: run.failures,
    ms: run.ms,
    time: run.at.toISOString(),
  })}\n`;
}

/** The director's reply's line: its first line (R17's result line) and whether the case expects an accepted run. */
export function replyLine(run: {
  readonly case: CaseId;
  readonly repeat: number;
  readonly reply: string;
  readonly at: Date;
}): string {
  return `${JSON.stringify({
    case: run.case,
    repeat: run.repeat,
    reply: run.reply.trim().split('\n')[0] ?? '',
    acceptanceExpected: run.case !== REFUSAL_CASE,
    time: run.at.toISOString(),
  })}\n`;
}

/** Appends one line and flushes it to the disk before returning; any failure throws, naming the file. */
export function appendProgress(path: string, line: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'a');
    writeSync(fd, line);
    fsyncSync(fd);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? String(error);
    throw new Error(`the eval's progress line was not written to ${path}: ${code}`, { cause: error });
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** CODING_TEAM_EVAL_PROGRESS: the progress file, an absolute path; null when unset. Any other value throws. */
export function progressPath(env: Readonly<Record<string, string | undefined>>): string | null {
  const path = env['CODING_TEAM_EVAL_PROGRESS'];
  if (path === undefined) return null;
  if (!isAbsolute(path)) throw new Error(`CODING_TEAM_EVAL_PROGRESS is "${path}", not an absolute path`);
  return path;
}

/** CODING_TEAM_EVAL_STOP_ON_FAIL: on at "1", off when unset (the plan's criterion runs all 15); any other value throws. */
export function stopOnFail(env: Readonly<Record<string, string | undefined>>): boolean {
  const value = env['CODING_TEAM_EVAL_STOP_ON_FAIL'];
  if (value === undefined) return false;
  if (value !== '1') throw new Error(`CODING_TEAM_EVAL_STOP_ON_FAIL is "${value}", not 1 (unset leaves it off)`);
  return true;
}

/** A skipped run's note. */
export const SKIPPED = 'skipped: an earlier run failed';

/** Why the next run is skipped: stop-on-fail is on and a run has failed; else null, and it is launched. */
export function skipReason(stop: boolean, failed: readonly string[]): string | null {
  return stop && failed.length > 0 ? SKIPPED : null;
}
