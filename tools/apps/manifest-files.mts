// The `files` map of an application module's manifest (docs/plans/applications.md, Version 1, "The module and the
// build"): the sha256 of every file under the module's folder but module.json itself, by path relative to the folder
// with `/` separators, in code-unit order, as every module's manifest lists its committed files. `manifestFiles` is
// the one computation; run as a script it rewrites the map of modules/app_image_generation/module.json in place,
// keeping its other keys and their order, and tests/unit/apps-manifest-files.test.ts holds the committed map to it.
//
// Run from the repo root: node --experimental-strip-types --import ./tools/demos/register.mjs tools/apps/manifest-files.mts

import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { byCodeUnit } from '../../src/shared/order.js';

/** The manifest's own file, which its map never lists. */
const MANIFEST = 'module.json';

/** The application module whose map the script rewrites. */
export const APP_MODULE = join('modules', 'app_image_generation');

/** Every file under `dir` but module.json, by relative path, each with its sha256, sorted by code unit. */
export function manifestFiles(dir: string): Record<string, string> {
  const paths = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((each) => each.isFile())
    .map((each) => relative(dir, join(each.parentPath, each.name)).split(sep).join('/'))
    .filter((path) => path !== MANIFEST)
    .sort(byCodeUnit);
  const files: Record<string, string> = {};
  for (const path of paths)
    files[path] = createHash('sha256')
      .update(readFileSync(join(dir, ...path.split('/'))))
      .digest('hex');
  return files;
}

/** The manifest at `dir` with its `files` replaced by {@link manifestFiles}, every other key kept in its place. */
export function rewriteManifest(dir: string): void {
  const file = join(dir, MANIFEST);
  const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw) || !Object.hasOwn(raw, 'files'))
    throw new Error(`${file} is not a manifest object with a files map`);
  const next = { ...(raw as Record<string, unknown>), files: manifestFiles(dir) };
  writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  rewriteManifest(join(dirname(fileURLToPath(import.meta.url)), '..', '..', APP_MODULE));
}
