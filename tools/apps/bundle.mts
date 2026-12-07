// The applications' bundler, the last step of `npm run build` after `tsc -p tsconfig.apps.json`
// (docs/plans/applications.md, Version 1, "The module and the build", R55). For each modules/app_<x>/ of the tree it
// assembles dist/apps/<slug>/ui/: the module's compiled src/*.js at ui/, the kit's compiled src/app-kit/**/*.js at
// ui/kit/, and the module's static/* at ui/. The one import prefix `../../../src/app-kit/` is rewritten to `./kit/`;
// any other specifier that names no file of the bundle (a bare one, or a relative one leaving ui/) fails the build,
// naming the file and the specifier. A bundle holds only .js, .css and .svg files and at most 2 MB. It then writes
// dist/apps/<slug>/bundle.json, `{ slug, version, contract, entry, id, files }`, `id` being the bundle id of the plan's
// §1: the sha256 of the sorted `<sha256>  <path>\n` lines of ui/'s files, and dist/apps/shell.json, the daemon's shell
// modules found by walking the static imports of the compiled src/app-shell/shell.js. dist/apps/ is cleared first, and
// every list is sorted by code unit, so one tree always gives the same bytes and the same bundle ids.
//
// The manifest is read for the fields the bundler needs and checked for them here (kind Application, its
// `application.slug`, `entry` and `contract`, and its `version`); the whole manifest is the daemon's parse
// (parseAnyModuleManifest, R54), which the unit suite runs over the tree.
//
// Run from the repo root: node --experimental-strip-types --import ./tools/demos/register.mjs tools/apps/bundle.mts

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { byCodeUnit } from '../../src/shared/order.js';

/** R55: the most bytes one bundle's files may hold together. */
export const BUNDLE_MAX_BYTES = 2 * 1024 * 1024;
/** R55 (R2): the only kinds of file a bundle holds. */
const BUNDLE_EXTENSIONS = ['.js', '.css', '.svg'] as const;
/** The one specifier prefix the bundler rewrites: the kit, as a module's top-level file imports it. */
const KIT_PREFIX = '../../../src/app-kit/';
const KIT_TARGET = './kit/';

/** Where the bundler reads and writes, all absolute. */
export interface BundleFolders {
  /** The tree: its modules/app_<x>/ folders. */
  readonly root: string;
  /** The apps project's output (`dist/apps-build`). */
  readonly buildDir: string;
  /** Where the bundles go (`dist/apps`), cleared first. */
  readonly outDir: string;
}

/** What `bundle.json` holds (R55). */
export interface BundleRecord {
  readonly slug: string;
  readonly version: string;
  readonly contract: { readonly major: number; readonly minMinor: number };
  readonly entry: string;
  readonly id: string;
  readonly files: Readonly<Record<string, string>>;
}

/** What `shell.json` holds: the shell's modules, by path under the apps build folder. */
interface ShellRecord {
  readonly modules: readonly string[];
}

/** One application's manifest, the fields the bundler needs. */
interface AppManifest {
  readonly slug: string;
  readonly version: string;
  readonly entry: string;
  readonly contract: { readonly major: number; readonly minMinor: number };
}

function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** The bundle id (docs/plans/applications.md §1): sha256 of `<sha256>  <path>\n` per file, sorted by path. */
export function bundleId(files: Readonly<Record<string, string>>): string {
  const lines = Object.keys(files)
    .sort(byCodeUnit)
    .map((path) => `${files[path] ?? ''}  ${path}\n`)
    .join('');
  return sha256(Buffer.from(lines, 'utf8'));
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function wholeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/** The manifest's fields the bundler needs, each checked; throws naming the file and the field. */
function readManifest(file: string): AppManifest {
  const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
  const fail = (field: string, detail: string): never => {
    throw new Error(`${file}: ${field}: ${detail}`);
  };
  if (!isRecord(raw)) return fail('', 'top level must be an object');
  if (raw['kind'] !== 'Application') return fail('kind', 'must be "Application" for a modules/app_* folder');
  const version = raw['version'];
  if (typeof version !== 'string' || version === '') return fail('version', 'must be a non-empty string');
  const app = raw['application'];
  if (!isRecord(app)) return fail('application', 'must be an object');
  const slug = app['slug'];
  if (typeof slug !== 'string' || !/^[a-z][a-z0-9-]{0,27}$/.test(slug))
    return fail('application.slug', 'must match ^[a-z][a-z0-9-]{0,27}$');
  const entry = app['entry'];
  if (typeof entry !== 'string' || !/^[A-Za-z0-9_-]+\.js$/.test(entry))
    return fail('application.entry', 'must be a .js file at the top of ui/');
  const contract = app['contract'];
  if (!isRecord(contract) || !wholeNumber(contract['major']) || !wholeNumber(contract['minMinor']))
    return fail('application.contract', 'must be { major, minMinor }, whole numbers from 0');
  return { slug, version, entry, contract: { major: contract['major'], minMinor: contract['minMinor'] } };
}

/** Every file under `dir`, by path relative to it with `/` separators, sorted; none when `dir` does not exist. */
function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((each) => each.isFile())
    .map((each) => relative(dir, join(each.parentPath, each.name)).split(sep).join('/'))
    .sort(byCodeUnit);
}

/** Every static specifier of a compiled ES module: `import … from '…'`, `export … from '…'` and `import '…'`. tsc
 * writes each statement from the start of a line. The shell's walk reads these alone: its one dynamic import is a URL it
 * computes, never a module of its own. */
function staticSpecifiers(text: string): string[] {
  const staticForm = /^(?:import|export)\b[^;]*?\bfrom\s*(['"])(.*?)\1|^import\s*(['"])(.*?)\3/gms;
  return [...text.matchAll(staticForm)].map((match) => match[2] ?? match[4] ?? '');
}

/** Every specifier a compiled ES module names: its static ones and each dynamic `import('…')` of a string literal. */
export function specifiers(text: string): string[] {
  const dynamic = [...text.matchAll(/\bimport\s*\(\s*(['"])(.*?)\1\s*\)/g)].map((match) => match[2] ?? '');
  return [...staticSpecifiers(text), ...dynamic];
}

function extensionOf(path: string): string {
  const dot = path.lastIndexOf('.');
  return dot < 0 ? '' : path.slice(dot);
}

/** The kit import rewritten in a module's top-level file: exactly the prefix, in a quoted specifier. */
function rewriteKit(text: string): string {
  return text.replaceAll(`'${KIT_PREFIX}`, `'${KIT_TARGET}`).replaceAll(`"${KIT_PREFIX}`, `"${KIT_TARGET}`);
}

/**
 * Checks every specifier of every .js file of a bundle: each must be relative and name a file of the bundle. Throws
 * naming the file and the specifier.
 */
function checkSpecifiers(slug: string, ui: ReadonlyMap<string, Buffer>): void {
  for (const [path, body] of ui) {
    if (extensionOf(path) !== '.js') continue;
    for (const specifier of specifiers(body.toString('utf8'))) {
      const isRelative = specifier.startsWith('./') || specifier.startsWith('../');
      const target = isRelative ? posix.normalize(posix.join(posix.dirname(path), specifier)) : undefined;
      if (target === undefined || target.startsWith('../') || !ui.has(target))
        throw new Error(
          `the application ${slug}'s file ui/${path} imports "${specifier}", which names no file of its bundle (only ${KIT_PREFIX} is rewritten, to ${KIT_TARGET})`,
        );
    }
  }
}

/** One application's ui/ files, by path, as they are written. */
function assemble(folders: BundleFolders, folder: string, slug: string): Map<string, Buffer> {
  const ui = new Map<string, Buffer>();
  const add = (path: string, body: Buffer, from: string): void => {
    if (!(BUNDLE_EXTENSIONS as readonly string[]).includes(extensionOf(path)))
      throw new Error(`the application ${slug}'s file ${from} is not one of ${BUNDLE_EXTENSIONS.join(', ')}`);
    if (ui.has(path)) throw new Error(`the application ${slug}'s bundle holds ui/${path} twice (from ${from})`);
    ui.set(path, body);
  };
  const moduleBuild = join(folders.buildDir, 'modules', folder, 'src');
  for (const path of filesUnder(moduleBuild).filter((each) => each.endsWith('.js'))) {
    if (path.includes('/'))
      throw new Error(
        `the application ${slug}'s compiled file src/${path} is in a sub-folder; a module's src/ is one level, so its kit import is ${KIT_PREFIX}`,
      );
    add(path, Buffer.from(rewriteKit(readFileSync(join(moduleBuild, path), 'utf8')), 'utf8'), `src/${path}`);
  }
  const kitBuild = join(folders.buildDir, 'src', 'app-kit');
  for (const path of filesUnder(kitBuild).filter((each) => each.endsWith('.js')))
    add(`kit/${path}`, readFileSync(join(kitBuild, path)), `src/app-kit/${path}`);
  const statics = join(folders.root, 'modules', folder, 'static');
  for (const path of filesUnder(statics)) add(path, readFileSync(join(statics, path)), `static/${path}`);
  return ui;
}

/** One application bundled into `outDir/<slug>/`: its record. */
function bundleOne(folders: BundleFolders, folder: string): BundleRecord {
  const manifest = readManifest(join(folders.root, 'modules', folder, 'module.json'));
  const { slug } = manifest;
  const ui = assemble(folders, folder, slug);
  if (!ui.has(manifest.entry))
    throw new Error(`the application ${slug}'s entry ${manifest.entry} is not a file of its bundle`);
  checkSpecifiers(slug, ui);
  const total = [...ui.values()].reduce((sum, body) => sum + body.byteLength, 0);
  if (total > BUNDLE_MAX_BYTES)
    throw new Error(
      `the application ${slug}'s bundle holds ${String(total)} bytes, over ${String(BUNDLE_MAX_BYTES)} (2 MB)`,
    );
  const files: Record<string, string> = {};
  for (const path of [...ui.keys()].sort(byCodeUnit)) {
    const body = ui.get(path) ?? Buffer.alloc(0);
    const out = join(folders.outDir, slug, 'ui', ...path.split('/'));
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, body);
    files[path] = sha256(body);
  }
  const record: BundleRecord = {
    slug,
    version: manifest.version,
    contract: manifest.contract,
    entry: manifest.entry,
    id: bundleId(files),
    files,
  };
  writeFileSync(join(folders.outDir, slug, 'bundle.json'), `${JSON.stringify(record, null, 2)}\n`);
  return record;
}

/** The shell's modules: every file reached by the static imports of `src/app-shell/shell.js`, sorted. */
function shellModules(buildDir: string): string[] {
  const start = 'src/app-shell/shell.js';
  const seen = new Set<string>();
  const queue = [start];
  while (queue.length > 0) {
    const path = queue.pop() ?? start;
    if (seen.has(path)) continue;
    const file = join(buildDir, ...path.split('/'));
    if (!existsSync(file)) throw new Error(`the shell's module ${path} is not in ${buildDir}`);
    seen.add(path);
    for (const specifier of staticSpecifiers(readFileSync(file, 'utf8'))) {
      if (!specifier.startsWith('./') && !specifier.startsWith('../'))
        throw new Error(`the shell's module ${path} imports "${specifier}", which is not a relative path`);
      const target = posix.normalize(posix.join(posix.dirname(path), specifier));
      if (target.startsWith('../'))
        throw new Error(`the shell's module ${path} imports "${specifier}", outside ${buildDir}`);
      queue.push(target);
    }
  }
  return [...seen].sort(byCodeUnit);
}

/** Every application of the tree bundled, and the shell's list written: the bundles' records, sorted by slug. */
export function bundleApps(folders: BundleFolders): BundleRecord[] {
  rmSync(folders.outDir, { recursive: true, force: true });
  mkdirSync(folders.outDir, { recursive: true });
  const modulesDir = join(folders.root, 'modules');
  const appFolders = readdirSync(modulesDir, { withFileTypes: true })
    .filter((each) => each.isDirectory() && each.name.startsWith('app_'))
    .map((each) => each.name)
    .sort(byCodeUnit);
  const records = appFolders.map((folder) => bundleOne(folders, folder));
  const slugs = records.map((each) => each.slug);
  const twice = slugs.find((slug, index) => slugs.indexOf(slug) !== index);
  if (twice !== undefined) throw new Error(`two applications have the slug ${twice}`);
  const shell: ShellRecord = { modules: shellModules(folders.buildDir) };
  writeFileSync(join(folders.outDir, 'shell.json'), `${JSON.stringify(shell, null, 2)}\n`);
  return records;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const records = bundleApps({ root, buildDir: join(root, 'dist', 'apps-build'), outDir: join(root, 'dist', 'apps') });
  for (const each of records) process.stdout.write(`app ${each.slug} ${each.version}: bundle ${each.id}\n`);
}
