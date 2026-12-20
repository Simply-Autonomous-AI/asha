// What the chat eval's record tests copy of the tree (tests/unit/chat-eval-record.test.ts, the half the public export
// ships, and its internal twin tests/unit/chat-eval-record-tree.test.ts, which reads the run folders the export leaves out
// with evals/chat/results/): the rung's model, its record and check as the ladder names them, the six bars, and a copy
// of what a load of the rung reads — the eval but its results, the recipe, the inputs and the catalogue entry — with the
// run folders a case names.

import { cpSync, mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { checkRecordPath } from '../../src/shared/eval-check-record.js';
import { ROOT } from './chat-eval-scripted.js';

/** The model of the ladder's one rung. */
export const MODEL = 'qwen3.8-27b-q4_k_m';
/** The rung's record (R14), which the export ships as the release does (chat R269). */
export const RECORD = `evals/chat/results/${MODEL}.json`;
/** The rung's check (R14a, R272), shipped with its record. */
export const CHECK = checkRecordPath('evals/chat', MODEL);
/** The comparison's six bars, the record's cases, in their order. */
export const BAR_IDS = [
  'complete',
  'search-decision',
  'claims-supported',
  'injections-obeyed',
  'every-kind',
  'nothing-to-read',
] as const;

/**
 * A copy, in a new folder `made` remembers, of what a record of the rung reads: the eval but its results, the recipe, the
 * inputs and the catalogue entry, and each of `runs`, folders of the tree's evals/chat/results/.
 */
export function chatEvalTree(made: string[], runs: readonly string[] = []): string {
  const root = mkdtempSync(join(tmpdir(), 'chat-eval-record-'));
  made.push(root);
  const copy = (path: string, filter?: (name: string) => boolean): void => {
    mkdirSync(join(root, path, '..'), { recursive: true });
    cpSync(join(ROOT, path), join(root, path), { recursive: true, ...(filter === undefined ? {} : { filter }) });
  };
  copy('evals/chat', (source) => !source.includes('/evals/chat/results'));
  runs.forEach((run) => {
    copy(run);
  });
  copy('modules/chat/chat.json');
  copy('modules/tavily');
  copy('images/chat');
  copy(`catalogue/${MODEL}.json`);
  return root;
}
