// The integration tier's split for the public export (docs/plans/archive/oss-release.md R12): the cases that read a pack the
// export leaves out live in internal `*-tree` twins, which tools/oss/manifest.json excludes, beside shipped halves it
// ships. `oss:check` of a57acb06 met three such cases only in the studio's clone (2026-11-28, PRINCIPLES §21):
// portal-chat's returned video and python-sandbox's image_generation server. That no shipped integration test names a
// path into an excluded one is tests/unit/oss-test-reads.test.ts's, which also reads a name bound to a pack's id.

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
});
