// The tree-reads record's two modes (tools/affected/tree-reads.mts): by default the unit config's setup file checks
// each test file's reads against tests/unit/tree-reads.json; with ASHA_TREE_READS=write (`npm run tree-reads`) it writes
// them, one file a test, for tests/helpers/tree-reads.reporter.ts to record.

import { join } from 'node:path';

/** The variable, and its one value. */
export const TREE_READS_VARIABLE = 'ASHA_TREE_READS';
export const TREE_READS_MODE = 'write';

/** The mode a run is in: `write`, or undefined to check. Any other value fails loudly. */
export function treeReadsMode(env: Readonly<Record<string, string | undefined>>): typeof TREE_READS_MODE | undefined {
  const value = env[TREE_READS_VARIABLE];
  if (value === undefined || value === '') return undefined;
  if (value === TREE_READS_MODE) return value;
  throw new Error(`tree reads: ${TREE_READS_VARIABLE} is ${value}; it is unset, or ${TREE_READS_MODE}`);
}

/** Where a test file's observed reads are written in write mode: the run's temporary folder, one file a test. */
export function observationFile(tmp: string, test: string): string {
  return join(tmp, 'asha-tree-reads', `${encodeURIComponent(test)}.json`);
}
