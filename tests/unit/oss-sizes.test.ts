// No file the public export ships is model weights or over 5 MB (docs/plans/archive/oss-release.md R16): `oss:check`'s own
// rule, `sizeProblems`, run here over every tracked file the manifest classifies shipped, so a file that would refuse
// the release's size check fails the unit tier first. `oss:check` of a036fc08 found two of the retired 3D Modeler's
// checker fixtures only at that step, on the studio (2026-11-28, PRINCIPLES §21). In a published clone every tracked
// file is shipped, so the test holds the public tree to the same rule.

import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { sizeProblems } from '../../tools/oss/check.mjs';
import { readManifest, shipped } from '../../tools/oss/manifest.mjs';

const ROOT = join(import.meta.dirname, '..', '..');
/** Room for `git ls-files -z` of the whole tree (about 10,000 paths at 2026-11-28). */
const LIST_BYTES = 64 * 1024 * 1024;
/** Fewer shipped files than this means the manifest or the listing broke, not that the tree shrank (2,453 at a036fc08). */
const FEWEST_SHIPPED = 1000;
const TRACKED = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8', maxBuffer: LIST_BYTES })
  .split('\0')
  .filter((f) => f !== '');

describe('the shipped tree against the release size check (oss-release R16)', () => {
  it('holds no file of model weights and none over 5 MB, as oss:check reads each', () => {
    const files = shipped(readManifest(ROOT), TRACKED).map((path) => ({
      path,
      bytes: statSync(join(ROOT, path)).size,
    }));
    expect(files.length).toBeGreaterThan(FEWEST_SHIPPED);
    expect(sizeProblems(files)).toEqual([]);
  });
});
