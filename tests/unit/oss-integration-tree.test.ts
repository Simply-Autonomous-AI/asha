// The integration tier's split for the public export (docs/plans/oss-release.md R12): the cases that read a pack the
// export leaves out live in internal `*-tree` twins, which tools/oss/manifest.json excludes, beside shipped halves it
// ships; and no shipped integration test names a path into an excluded pack. `oss:check` of a57acb06 met three such
// cases only in the studio's clone (2026-11-28, PRINCIPLES §21): portal-chat's returned video and python-sandbox's
// image_generation server.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { classify, readManifest } from '../../tools/oss/manifest.mjs';

const ROOT = join(import.meta.dirname, '..', '..');
const MANIFEST = readManifest(ROOT);

/** Each internal twin, with the shipped half it was split from. */
const SPLITS = [
  ['tests/integration/portal-chat-tree.test.ts', 'tests/integration/portal-chat.test.ts'],
  ['tests/integration/python-sandbox-tree.test.ts', 'tests/integration/python-sandbox.test.ts'],
] as const;

describe('the integration tier against the public export (oss-release R12)', () => {
  it('excludes each internal twin and ships the half it was split from', () => {
    expect(SPLITS.map(([twin, half]) => [classify(MANIFEST, twin), classify(MANIFEST, half)])).toEqual([
      ['exclude', 'ship'],
      ['exclude', 'ship'],
    ]);
  });

  it('no shipped integration test names a path into a pack the export leaves out', () => {
    // A whole pack's exclude entry: "modules/image_generation/" gives image_generation; "modules/a/b.bin" and
    // "tests/unit/x.test.ts" give nothing.
    const packs = MANIFEST.exclude
      .map((entry) => /^modules\/([^/]+)\/$/.exec(entry)?.[1])
      .filter((id): id is string => id !== undefined);
    expect(packs).toContain('image_generation');
    const files = execFileSync('git', ['ls-files', '--', 'tests/integration/*.test.ts'], {
      cwd: ROOT,
      encoding: 'utf8',
    })
      .split('\n')
      .filter((f) => f !== '' && classify(MANIFEST, f) === 'ship');
    const named = files.flatMap((file) =>
      readFileSync(join(ROOT, file), 'utf8')
        .split('\n')
        .flatMap((line, i) =>
          packs.some((id) => line.includes(`'modules', '${id}'`) || line.includes(`modules/${id}/`))
            ? [`${file}:${String(i + 1)}`]
            : [],
        ),
    );
    expect(named).toEqual([]);
  });
});
