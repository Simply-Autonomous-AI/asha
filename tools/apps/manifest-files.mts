// The `files` map of an application module's manifest (docs/plans/archive/applications.md, Version 1, "The module and the
// build"): the sha256 of every file under the module's folder but module.json itself, by path relative to the folder
// with `/` separators, in code-unit order, as every module's manifest lists its committed files. `manifestFiles` is
// the one computation; run as a script it rewrites the map of each application module in place, keeping its other
// keys and their order, and tests/unit/apps-manifest-files.test.ts holds every committed map to it. The application
// modules are found by their kind, so a new application needs no change here (docs/plans/chat.md R7); with module
// folders as arguments, each relative to the repo root or absolute, the script rewrites those alone.
//
// Run from the repo root: node --experimental-strip-types --import ./tools/demos/register.mjs tools/apps/manifest-files.mts [module folder ...]

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { byCodeUnit } from '../../src/shared/order.js';

/** The manifest's own file, which its map never lists. */
const MANIFEST = 'module.json';

/** The JSON of a manifest, or an error that names the file: a bare `SyntaxError` says nothing of which one. */
function readManifest(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`${file}: not readable as JSON (${error instanceof Error ? error.message : String(error)})`, {
      cause: error,
    });
  }
}

/** The folders under `root`'s modules/ whose manifest is of kind Application, as `modules/<name>`, in code-unit order. */
export function applicationModules(root: string): string[] {
  const base = join(root, 'modules');
  if (!existsSync(base)) return [];
  return readdirSync(base, { withFileTypes: true })
    .filter((each) => each.isDirectory() && existsSync(join(base, each.name, MANIFEST)))
    .map((each) => each.name)
    .sort(byCodeUnit)
    .filter((name) => (readManifest(join(base, name, MANIFEST)) as { kind?: unknown }).kind === 'Application')
    .map((name) => `modules/${name}`);
}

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
  const raw = readManifest(file);
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw) || !Object.hasOwn(raw, 'files'))
    throw new Error(`${file} is not a manifest object with a files map`);
  const next = { ...(raw as Record<string, unknown>), files: manifestFiles(dir) };
  writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`);
}

/**
 * The manifests of the module folders `named` (each joined to `root`, or absolute), or of every application module: all the
 * script does with its arguments, so that what is run on the command line is this call (the line below is its only code).
 */
export function rewriteModules(root: string, named: readonly string[]): void {
  (named.length > 0 ? named : applicationModules(root)).forEach((folder) => {
    rewriteManifest(resolve(root, folder));
  });
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href)
  rewriteModules(join(dirname(fileURLToPath(import.meta.url)), '..', '..'), process.argv.slice(2));
