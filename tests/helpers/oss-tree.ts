// Which tracked paths stay in the internal repository, by the public export's manifest (tools/oss/manifest.json;
// docs/plans/archive/oss-release.md R2, R12). A shipped test that walks the whole tree — every module, every team, every
// Dockerfile — asserts its exact table over the paths the export ships, and its internal twin (a `*-tree.test.ts`
// file the manifest excludes) asserts the exact table over the paths it leaves out, so that the published clone runs
// the shipped half on its own tree and this repository runs both: the union of the two is the one table they split.

import { join } from 'node:path';

import { classify, readManifest } from '../../tools/oss/manifest.mjs';

const MANIFEST = readManifest(join(import.meta.dirname, '..', '..'));

/**
 * Whether the export leaves `path` out: a path relative to the root, `/`-separated, a folder written with its
 * trailing `/` (`modules/image_generation/`). A path no entry classifies throws, naming it: the manifest's own test
 * refuses such a path, so a caller never sees one silently counted as shipped.
 */
export function internalOnly(path: string): boolean {
  const cls = classify(MANIFEST, path);
  if (cls === undefined) throw new Error(`${path} is in neither list of tools/oss/manifest.json`);
  return cls === 'exclude';
}

/** Whether the export ships `path` (as `internalOnly`, negated). */
export const shipsPublicly = (path: string): boolean => !internalOnly(path);
