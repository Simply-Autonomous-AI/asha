// The applications' bundler, the last step of `npm run build` after `tsc -p tsconfig.apps.json`
// (docs/plans/archive/applications.md, Version 1, "The module and the build", R55). For each modules/app_<x>/ of the tree it
// assembles dist/apps/<slug>/ui/: the module's compiled src/*.js at ui/, the kit's compiled src/app-kit/**/*.js at
// ui/kit/, and the module's static/* at ui/. The one import prefix `../../../src/app-kit/` is rewritten to `./kit/`;
// any other specifier that names no file of the bundle (a bare one, or a relative one leaving ui/) fails the build,
// naming the file and the specifier. A bundle holds only .js, .css and .svg files and at most 2 MB. It then writes
// dist/apps/<slug>/bundle.json, `{ slug, version, title, summary, teams, contract, entry, stage?, api?, id, files }`, `id` being the
// bundle id of the plan's §1: the sha256 of the sorted `<sha256>  <path>\n` lines of ui/'s files, and dist/apps/shell.json, the daemon's shell
// modules found by walking the static imports of the compiled src/app-shell/shell.js. dist/apps/ is cleared first, and
// every list is sorted by code unit, so one tree always gives the same bytes and the same bundle ids.
//
// The manifest is read for the fields the bundler needs and checked for them here (kind Application, its
// `application.slug`, `entry` and `contract`, and its `version`); the whole manifest is the daemon's parse
// (parseAnyModuleManifest, R54), which the unit suite runs over the tree. The facts the website's application list is
// made from (docs/plans/chat.md R25, design 5.14), `title`, `summary`, `teams` and the manifest's `stageStandIn`, which
// bundle.json carries as `stage` and only when the manifest has it, are read from the manifest alone and held to the
// rules the parse imports as well, src/shared/application-facts.ts (the bundler runs as stripped types, so it cannot
// import modules.ts, whose reader is a class with a parameter property; that file is plain functions). The keys of the
// `application` object are held to the parse's list too, so a key it would refuse, a typo, is refused here. `api`, which
// bundle.json carries as `api: true` after `stage` and only when the manifest has an `api` (R209: the website's index
// says whether an application opens for a person a server is shared with), is a fact of the manifest like `stage`: outside
// the bundle id, which stays the hash of ui/ alone (R132), so a bundle of an application without an API is byte for byte
// what it was. The bundler takes the manifest's `api` for no more than its being there (its members are the parse's), and
// refuses a value that is no object rather than write `true` for it. A refusal is printed as the parse prints its own:
// with every invisible or direction-changing character written out (`visible`), since it quotes the value it refuses.
//
// A test application is bundled only on request (docs/plans/chat.md, chat P2 T5c; R69, R99, R138 (4), R180): `bundle.mts
// --fixture <folder of tests/fixtures/apps>`, which `npm run build:fixture-app -- <folder>` runs after compiling the kit
// and the test applications' pages with tsconfig.apps-fixtures.json, makes that one application's
// dist-fixtures/apps/<slug>/{ui/,bundle.json}: the same bundle, the same id and the same checks as an application of
// modules/, from tests/fixtures/apps/<folder>/ and its compiled page in dist-fixtures/build/. Its folder is outside
// dist/, which `npm run build` clears and a release holds whole, so a release holds none of it and the default build,
// which reads modules/app_* alone and never tests/, makes no more and no less than it did, whichever of the two ran
// first. A test application's page sits five folders below the root (tests/fixtures/apps/<folder>/src/), so its kit
// import, where a page imports a value of the kit, is `../../../../../src/app-kit/`; each place has its one prefix,
// derived from where its pages are, and the other's is refused like any specifier that leaves ui/. The folder an import
// takes (`npm run apps:import -- dist-fixtures/apps`) holds that one application: a request clears it, once its name is
// known to be a folder of tests/fixtures/apps/ (a name that is none is refused with the earlier bundle left as it was).
// The npm script is the route: it clears the compiled pages and compiles them before it bundles, as `--fixture` alone
// does not, so `bundle.mts --fixture <folder>` run by hand bundles whatever dist-fixtures/build/ holds, a compile that
// may be older than the page's source (the review of T5c, M-1). The placement on a stage build recomputes every file's
// hash and the id from bundle.json before it copies one (tools/stage-e2e/place-test-app.mts).
//
// Run from the repo root: node --experimental-strip-types --import ./tools/demos/register.mjs tools/apps/bundle.mts

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  APPLICATION_KEYS,
  APPLICATION_OPTIONAL,
  APP_SUMMARY_MAX,
  APP_TITLE_MAX,
  appTextProblem,
  closedProblem,
  stageStandInProblem,
  teamsProblem,
  type FactProblem,
} from '../../src/shared/application-facts.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { visible } from '../../src/shared/visible.js';

/** R55: the most bytes one bundle's files may hold together. */
export const BUNDLE_MAX_BYTES = 2 * 1024 * 1024;
/** R55 (R2): the only kinds of file a bundle holds. */
const BUNDLE_EXTENSIONS = ['.js', '.css', '.svg'] as const;
/** What a bundle's kit import is rewritten to. */
const KIT_TARGET = './kit/';
/** The kit's compiled folder, from the apps project's root. */
const KIT_FOLDER = 'src/app-kit';
/** A test application's folders, from the root: its manifest and static files, and its compiled page in the fixtures' build. */
const FIXTURES = 'tests/fixtures/apps';
/** Where a test application's bundle is made, outside dist/ (R180): the compiled pages and the bundles. */
const FIXTURE_BUILD = 'dist-fixtures/build';
const FIXTURE_OUT = 'dist-fixtures/apps';

/** Where the bundler reads and writes, all absolute. */
export interface BundleFolders {
  /** The tree: its modules/app_<x>/ folders. */
  readonly root: string;
  /** The apps project's output (`dist/apps-build`). */
  readonly buildDir: string;
  /** Where the bundles go (`dist/apps`), cleared first. */
  readonly outDir: string;
}

/** Where one application's files are: in the tree, in the apps project's output, and the kit import its pages hold. */
interface Source {
  /** Its own folder of the tree: module.json and static/. */
  readonly dir: string;
  /** Its compiled src/, in the build. */
  readonly compiled: string;
  /** The kit import as a compiled page of this place writes it, the one prefix that is rewritten. */
  readonly kitPrefix: string;
}

/** The files of the application at `where`, a folder of the tree from its root (`modules/app_x`, `tests/fixtures/apps/x`). */
function sourceAt(folders: BundleFolders, where: string): Source {
  const parts = where.split('/');
  const kit = posix.relative(posix.join(where, 'src'), KIT_FOLDER);
  return {
    dir: join(folders.root, ...parts),
    compiled: join(folders.buildDir, ...parts, 'src'),
    kitPrefix: `${kit}/`,
  };
}

/** What `bundle.json` holds (R55; the list's facts, chat R25), the keys in this order. */
export interface BundleRecord {
  readonly slug: string;
  readonly version: string;
  /** 1 to 40 characters, from the manifest. */
  readonly title: string;
  /** 1 to 200 characters, from the manifest. */
  readonly summary: string;
  /** 1 to 8 module ids, from the manifest. */
  readonly teams: readonly string[];
  readonly contract: { readonly major: number; readonly minMinor: number };
  readonly entry: string;
  /** The manifest's `stageStandIn`: the module that stands in on the stage, and the module id it is placed as. Only when the manifest has it. */
  readonly stage?: { readonly module: string; readonly as: string };
  /** Only `true`, and only when the manifest has an `api` (R209): the application has an API of its own. Outside `id`. */
  readonly api?: true;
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
  readonly title: string;
  readonly summary: string;
  readonly teams: readonly string[];
  readonly entry: string;
  readonly contract: { readonly major: number; readonly minMinor: number };
  readonly stage?: { readonly module: string; readonly as: string };
  readonly api?: true;
}

function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** The bundle id (docs/plans/archive/applications.md §1): sha256 of `<sha256>  <path>\n` per file, sorted by path. */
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

/** Throws naming the manifest's file and the problem a shared rule found, if it found one. */
type Check = (problem: FactProblem | undefined) => void;

/** The facts the website's application list is made from (chat R25): `title`, `summary`, `teams` and, if any, `stage`. */
function appFacts(
  app: Readonly<Record<string, unknown>>,
  check: Check,
): Pick<AppManifest, 'title' | 'summary' | 'teams' | 'stage'> {
  check(appTextProblem(app['title'], 'application.title', APP_TITLE_MAX));
  check(appTextProblem(app['summary'], 'application.summary', APP_SUMMARY_MAX));
  check(teamsProblem(app['teams'], 'application.teams'));
  const teams = app['teams'] as string[];
  const facts = { title: app['title'] as string, summary: app['summary'] as string, teams };
  const stand = app['stageStandIn'];
  if (stand === undefined) return facts;
  check(stageStandInProblem(stand, 'application.stageStandIn', teams));
  const { module, as } = stand as { module: string; as: string };
  return { ...facts, stage: { module, as } };
}

/** The manifest's fields the bundler needs, each checked; throws naming the file and the field. */
function readManifest(file: string): AppManifest {
  const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
  const fail = (field: string, detail: string): never => {
    throw new Error(visible(`${file}: ${field}: ${detail}`));
  };
  const check: Check = (problem) => {
    if (problem !== undefined) fail(problem.field, problem.detail);
  };
  if (!isRecord(raw)) return fail('', 'top level must be an object');
  if (raw['kind'] !== 'Application') return fail('kind', 'must be "Application" for a modules/app_* folder');
  const version = raw['version'];
  if (typeof version !== 'string' || version === '') return fail('version', 'must be a non-empty string');
  const app = raw['application'];
  check(closedProblem(app, 'application', APPLICATION_KEYS, APPLICATION_OPTIONAL));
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
  const facts = appFacts(app, check);
  const api = app['api'];
  if (api !== undefined && !isRecord(api)) return fail('application.api', 'must be an object');
  return {
    slug,
    version,
    entry,
    contract: { major: contract['major'], minMinor: contract['minMinor'] },
    ...facts,
    ...(api === undefined ? {} : { api: true as const }),
  };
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

/** The kit import rewritten in a page's top-level file: exactly `prefix`, in a quoted specifier. */
function rewriteKit(text: string, prefix: string): string {
  return text.replaceAll(`'${prefix}`, `'${KIT_TARGET}`).replaceAll(`"${prefix}`, `"${KIT_TARGET}`);
}

/**
 * Checks every specifier of every .js file of a bundle: each must be relative and name a file of the bundle. Throws
 * naming the file and the specifier.
 */
function checkSpecifiers(slug: string, ui: ReadonlyMap<string, Buffer>, kitPrefix: string): void {
  for (const [path, body] of ui) {
    if (extensionOf(path) !== '.js') continue;
    for (const specifier of specifiers(body.toString('utf8'))) {
      const isRelative = specifier.startsWith('./') || specifier.startsWith('../');
      const target = isRelative ? posix.normalize(posix.join(posix.dirname(path), specifier)) : undefined;
      if (target === undefined || target.startsWith('../') || !ui.has(target))
        throw new Error(
          `the application ${slug}'s file ui/${path} imports "${specifier}", which names no file of its bundle (only ${kitPrefix} is rewritten, to ${KIT_TARGET})`,
        );
    }
  }
}

/** One application's ui/ files, by path, as they are written. */
function assemble(folders: BundleFolders, source: Source, slug: string): Map<string, Buffer> {
  const ui = new Map<string, Buffer>();
  const add = (path: string, body: Buffer, from: string): void => {
    if (!(BUNDLE_EXTENSIONS as readonly string[]).includes(extensionOf(path)))
      throw new Error(`the application ${slug}'s file ${from} is not one of ${BUNDLE_EXTENSIONS.join(', ')}`);
    if (ui.has(path)) throw new Error(`the application ${slug}'s bundle holds ui/${path} twice (from ${from})`);
    ui.set(path, body);
  };
  for (const path of filesUnder(source.compiled).filter((each) => each.endsWith('.js'))) {
    if (path.includes('/'))
      throw new Error(
        `the application ${slug}'s compiled file src/${path} is in a sub-folder; a module's src/ is one level, so its kit import is ${source.kitPrefix}`,
      );
    const page = rewriteKit(readFileSync(join(source.compiled, path), 'utf8'), source.kitPrefix);
    add(path, Buffer.from(page, 'utf8'), `src/${path}`);
  }
  const kitBuild = join(folders.buildDir, ...KIT_FOLDER.split('/'));
  for (const path of filesUnder(kitBuild).filter((each) => each.endsWith('.js')))
    add(`kit/${path}`, readFileSync(join(kitBuild, path)), `src/app-kit/${path}`);
  const statics = join(source.dir, 'static');
  for (const path of filesUnder(statics)) add(path, readFileSync(join(statics, path)), `static/${path}`);
  return ui;
}

/** One application bundled into `outDir/<slug>/`: its record. */
function bundleOne(folders: BundleFolders, source: Source): BundleRecord {
  const manifest = readManifest(join(source.dir, 'module.json'));
  const { slug } = manifest;
  const ui = assemble(folders, source, slug);
  if (!ui.has(manifest.entry))
    throw new Error(`the application ${slug}'s entry ${manifest.entry} is not a file of its bundle`);
  checkSpecifiers(slug, ui, source.kitPrefix);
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
    title: manifest.title,
    summary: manifest.summary,
    teams: manifest.teams,
    contract: manifest.contract,
    entry: manifest.entry,
    ...(manifest.stage === undefined ? {} : { stage: manifest.stage }),
    ...(manifest.api === undefined ? {} : { api: manifest.api }),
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
  const records = appFolders.map((folder) => bundleOne(folders, sourceAt(folders, `modules/${folder}`)));
  const slugs = records.map((each) => each.slug);
  const twice = slugs.find((slug, index) => slugs.indexOf(slug) !== index);
  if (twice !== undefined) throw new Error(`two applications have the slug ${twice}`);
  const shell: ShellRecord = { modules: shellModules(folders.buildDir) };
  writeFileSync(join(folders.outDir, 'shell.json'), `${JSON.stringify(shell, null, 2)}\n`);
  return records;
}

/** A test application of tests/fixtures/apps: its folder's name there, and what its manifest names: slug, module id and teams. */
export interface FixtureApp {
  readonly folder: string;
  readonly slug: string;
  readonly id: string;
  readonly teams: readonly string[];
}

/** The names of a manifest, read alone: the list of test applications does not hold each manifest to the whole of its rules. */
function namesOf(file: string): Omit<FixtureApp, 'folder'> {
  const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
  const application = isRecord(raw) ? raw['application'] : undefined;
  const id = isRecord(raw) ? raw['id'] : undefined;
  const slug = isRecord(application) ? application['slug'] : undefined;
  const teams = isRecord(application) ? application['teams'] : undefined;
  if (
    typeof id !== 'string' ||
    typeof slug !== 'string' ||
    !Array.isArray(teams) ||
    !teams.every((team): team is string => typeof team === 'string')
  )
    throw new Error(
      visible(`${file}: id, application.slug and application.teams must be a string, a string and a list of strings`),
    );
  return { slug, id, teams };
}

/**
 * The test applications of the tree at `root`: each folder of tests/fixtures/apps/ that holds a module.json, by its
 * folder's name. None when the tree has no such folder (a release's checkout has it; a tree of another kind may not).
 */
export function fixtureApps(root: string): FixtureApp[] {
  const dir = join(root, ...FIXTURES.split('/'));
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((each) => each.isDirectory() && existsSync(join(dir, each.name, 'module.json')))
    .map((each) => ({ folder: each.name, ...namesOf(join(dir, each.name, 'module.json')) }))
    .sort((one, other) => byCodeUnit(one.folder, other.folder));
}

/**
 * One test application bundled into `dist-fixtures/apps/<slug>/` of the tree at `root` (R180): the folder of
 * tests/fixtures/apps/ named `folder`, its compiled page and the kit's from dist-fixtures/build/, its record. The
 * folder it writes in is cleared first, so it holds this one application, and is fixed: there is no place to give, so
 * there is none that can be in dist/. Refuses a name that is no folder of tests/fixtures/apps/ before it writes
 * anything.
 */
export function bundleFixture(root: string, folder: string): BundleRecord {
  const known = fixtureApps(root).map((each) => each.folder);
  if (!known.includes(folder))
    throw new Error(
      `no test application named ${folder}: there are ${known.length === 0 ? 'none' : known.join(', ')} under ${FIXTURES}`,
    );
  const folders: BundleFolders = {
    root,
    buildDir: join(root, ...FIXTURE_BUILD.split('/')),
    outDir: join(root, ...FIXTURE_OUT.split('/')),
  };
  rmSync(folders.outDir, { recursive: true, force: true });
  return bundleOne(folders, sourceAt(folders, `${FIXTURES}/${folder}`));
}

const USAGE = `usage: bundle.mts [--fixture <a folder of ${FIXTURES}>]`;

/**
 * The command line's work (`bundle.mts [--fixture <folder>]`) over the tree at `root`: with no words, every application
 * of modules/ into dist/apps/, as `npm run build` ends; with `--fixture <folder>`, that one test application into
 * dist-fixtures/apps/. The lines it prints say what was made. Throws its usage for any other words.
 */
export function bundleCommand(argv: readonly string[], root: string): string {
  if (argv.length === 0) {
    const outDir = join(root, 'dist', 'apps');
    const records = bundleApps({ root, buildDir: join(root, 'dist', 'apps-build'), outDir });
    return records.map((each) => `app ${each.slug} ${each.version}: bundle ${each.id}\n`).join('');
  }
  const [flag, folder, ...rest] = argv;
  if (flag !== '--fixture' || folder === undefined || rest.length > 0) throw new Error(USAGE);
  const record = bundleFixture(root, folder);
  return `fixture ${record.slug} ${record.version}: bundle ${record.id} in ${FIXTURE_OUT}/${record.slug}\n`;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.stdout.write(bundleCommand(process.argv.slice(2), join(dirname(fileURLToPath(import.meta.url)), '..', '..')));
