// `npm run test:affected`'s reading of the repository (run.mts): what the committed ladders hash, each unit test's
// recorded reads of the tree (tests/unit/tree-reads.json), the unit tests that carry the whole-tree marker and which
// paths the public export leaves out (tools/oss/manifest.json), as
// select.mts's selection takes them. Its own file, so the unit test reads the real tree through it (the short review of
// 2026-12-06, R1-TEST-007).

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { classify, readManifest } from '../oss/manifest.mjs';
import { ladderInputs, type SelectionInputs } from './select.mjs';
import { TREE_READS_FILE, markedWholeTree, parseTreeReads } from './tree-reads.mjs';

/** The unit tests' folder, from the root. */
const UNIT = 'tests/unit';

/** What the selection reads besides the changed paths, from the repository at `root`. */
export function affectedInputs(root: string): Required<SelectionInputs> {
  const manifest = readManifest(root);
  const ladders = readdirSync(join(root, 'ladders')).filter((f) => f.endsWith('.json'));
  const tests = readdirSync(join(root, UNIT), { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.test.ts'))
    .map((file) => ({ path: `${UNIT}/${file}`, text: readFileSync(join(root, UNIT, file), 'utf8') }));
  return {
    ladderHashed: ladderInputs(ladders, (path) => readFileSync(join(root, path), 'utf8')),
    treeReads: parseTreeReads(readFileSync(join(root, TREE_READS_FILE), 'utf8')),
    marked: markedWholeTree(tests),
    leftOut: (path) => {
      const cls = classify(manifest, path);
      if (cls === undefined) throw new Error(`${path} is in neither list of tools/oss/manifest.json`);
      return cls === 'exclude';
    },
  };
}
