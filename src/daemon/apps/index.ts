// The applications the daemon serves (docs/plans/archive/applications.md, Version 1, R56): every modules/app_*/ of its tree
// whose manifest parses and whose built bundle, dist/apps/<slug>/, agrees with its bundle.json, read once at the start
// and served from the one listener, as the portal's files are, under the portal's policy: the shell page at
// `/apps/<slug>/`, each bundle file at `/apps/<slug>/ui/<path>`, and the shell's modules at `/apps/shell/<path>`. None of
// it holds a credential or anything from a channel: every byte of data goes through `/v1`, behind the control credential.
// An application whose file is missing or changed is not served, is logged naming the file, and has the state
// `files changed`; a tree built without the apps step (no dist/apps/) is logged once and serves no application. Neither
// stops the daemon.

import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { MANIFEST_FILE, parseAnyModuleManifest, type ApplicationDeclaration } from '../../shared/modules.js';
import { byCodeUnit } from '../../shared/order.js';
import type { AppState, AppSummary } from '../../shared/protocol.js';
import type { Logger } from '../log.js';
import { portalContentType } from '../portal/index.js';

/**
 * How the page names its theme to the bundle (R84, R115): this attribute, `dark`, on the element the bundle is mounted
 * in, there before `mount` because it is in the page as served. The same two values as `THEME_ATTRIBUTE` of
 * `src/app-kit/colours.ts`, which this Node program does not import, and as the website's host sets;
 * tests/unit/app-kit-shell-page.test.ts holds them together.
 */
export const SHELL_THEME_ATTRIBUTE = 'data-asha-theme';
export const SHELL_THEME = 'dark';

/** The company's name beside the logo in the top bar, as the website's console writes it. */
export const SHELL_BRAND = 'SimplyAutonomous.AI';

/**
 * Text as HTML text or a double-quoted attribute's value: `Tom & "Jerry" <b>` gives
 * `Tom &amp; &quot;Jerry&quot; &lt;b&gt;`. A manifest's title may hold any character but a control one.
 */
function htmlText(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

/**
 * The page an application's address serves (R56; Version 1.5, R115 to R118): the website console's frame without what
 * has no meaning on the server itself. The frame's stylesheet and the bundle's; the top bar, with the logo and the
 * company's name at the left as text and no link (docs/plans/chat.md, design 5.5: the page's tab holds no key of the
 * portal's, so it points there no more), and the application's title, the page's one `<h1>`, centred; the root the
 * bundle is mounted in, dark, naming the bundle's entry (a plain relative path, as parseAnyModuleManifest holds it,
 * so safe in an attribute); and the shell's script. No inline code and no inline style.
 */
export function shellHtml(entry: string, title: string): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="color-scheme" content="dark">
    <title>${htmlText(title)} — asha</title>
    <link rel="icon" href="/portal/static/favicon.svg" type="image/svg+xml">
    <link rel="stylesheet" href="/portal/static/app-shell.css">
    <link rel="stylesheet" href="ui/app.css">
  </head>
  <body>
    <header class="shell-bar">
      <div class="shell-brand"><img src="/portal/static/logo.svg" alt="" width="28" height="28"><span>${SHELL_BRAND}</span></div>
      <h1 class="shell-title">${htmlText(title)}</h1>
    </header>
    <main id="app" data-entry="${entry}" ${SHELL_THEME_ATTRIBUTE}="${SHELL_THEME}"></main>
    <script type="module" src="/apps/shell/src/app-shell/shell.js"></script>
  </body>
</html>
`;
}

/** The shell's own path segment: no application may take it as its slug. */
const SHELL_SEGMENT = 'shell';
/**
 * A sha256 as bundle.json writes it: 64 lower-case hex. Matches `"e3b0c442…b855"` (64 characters); rejects upper case and
 * 63 characters. https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B64%7D%24
 */
const SHA256 = /^[0-9a-f]{64}$/;
/**
 * A bundle or shell file's path: segments of letters, digits, dots, dashes and underscores, none `.` or `..` alone, ending
 * in `.js`, `.css` or `.svg`. Matches `"app.js"` and `"kit/stage.js"`; rejects `"../x.js"`, `"a//b.js"` and `"x.html"`.
 * https://regex101.com/?regex=%5E%28%3F%3A%5BA-Za-z0-9_-%5D%5BA-Za-z0-9._-%5D*%2F%29*%5BA-Za-z0-9_-%5D%5BA-Za-z0-9._-%5D*%5C.%28%3F%3Ajs%7Ccss%7Csvg%29%24&testString=kit%2Fstage.js
 */
const SERVED_PATH = /^(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*\.(?:js|css|svg)$/;

/** Where the daemon reads the applications at start (production: `<root>/modules`, `<root>/dist/apps`, `<root>/dist/apps-build`). */
export interface AppsFolders {
  readonly modulesDir: string;
  readonly bundlesDir: string;
  readonly buildDir: string;
}

/** The production folders, under a repo root or an installed release. */
export function appsFolders(root: string): AppsFolders {
  return {
    modulesDir: join(root, 'modules'),
    bundlesDir: join(root, 'dist', 'apps'),
    buildDir: join(root, 'dist', 'apps-build'),
  };
}

/** One served file: its bytes and its content type. */
export interface AppFile {
  readonly body: Buffer;
  readonly contentType: string;
}

/** One application as loaded at the start: its declaration, version, bundle id and whether its files agreed. */
export interface LoadedApp {
  readonly application: ApplicationDeclaration;
  readonly version: string;
  /** The bundle id its bundle.json states; '' when bundle.json could not be read. */
  readonly bundle: string;
  /** Its files agreed with bundle.json at the start: it is served. */
  readonly intact: boolean;
}

function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** The bundle id (docs/plans/archive/applications.md §1): sha256 of `<sha256>  <path>\n` per file, sorted by path. */
export function bundleIdOf(files: Readonly<Record<string, string>>): string {
  return sha256(
    Object.entries(files)
      .sort(([a], [b]) => byCodeUnit(a, b))
      .map(([path, hash]) => `${hash}  ${path}\n`)
      .join(''),
  );
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A file's bytes, or undefined when it does not exist; any other failure throws. */
async function readIfThere(path: string): Promise<Buffer | undefined> {
  try {
    return await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Why a bundle does not agree with its bundle.json, naming the file; undefined when it agrees. */
type Problem = { readonly file: string; readonly detail: string };

/** A bundle.json's `files` and `id`, checked for shape against the manifest's slug and entry. */
function bundleRecordProblem(
  record: unknown,
  app: ApplicationDeclaration,
  version: string,
):
  | { readonly ok: false; readonly detail: string }
  | { readonly ok: true; readonly id: string; readonly files: Readonly<Record<string, string>> } {
  const no = (detail: string) => ({ ok: false as const, detail });
  if (!isRecord(record)) return no('is not a JSON object');
  const { slug, entry, id, files } = record;
  if (slug !== app.slug) return no(`names the slug ${JSON.stringify(slug)}, not "${app.slug}"`);
  if (entry !== app.entry) return no(`names the entry ${JSON.stringify(entry)}, not "${app.entry}"`);
  if (record['version'] !== version)
    return no(`names the version ${JSON.stringify(record['version'])}, not "${version}"`);
  // R209: the bundler writes `api` only as `true`, when the manifest has an `api`; any other value is no record of its.
  if (Object.hasOwn(record, 'api') && record['api'] !== true)
    return no(`states the api ${JSON.stringify(record['api'])}, which is not true`);
  if (typeof id !== 'string' || !SHA256.test(id)) return no('holds no bundle id');
  if (!isRecord(files)) return no('holds no files');
  for (const [path, hash] of Object.entries(files))
    if (!SERVED_PATH.test(path) || typeof hash !== 'string' || !SHA256.test(hash))
      return no(`lists ${JSON.stringify(path)}, which is no bundle file and sha256`);
  const checked = files as Readonly<Record<string, string>>;
  if (!Object.hasOwn(checked, app.entry)) return no(`does not list its entry ${app.entry}`);
  if (bundleIdOf(checked) !== id) return no('states a bundle id its files do not give');
  return { ok: true, id, files: checked };
}

/** Every file under `dir`, relative with `/`, sorted; none when `dir` does not exist. */
async function filesUnder(dir: string, prefix = ''): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const out: string[] = [];
  for (const entry of entries) {
    if (entry.isDirectory()) out.push(...(await filesUnder(join(dir, entry.name), `${prefix}${entry.name}/`)));
    else out.push(`${prefix}${entry.name}`);
  }
  return out.sort(byCodeUnit);
}

/**
 * The served files of one application's bundle, by path under `ui/`, or the problem that keeps it from being served:
 * every listed file present with its sha256, and no file in `ui/` that bundle.json does not list.
 */
async function readBundle(
  dir: string,
  app: ApplicationDeclaration,
  version: string,
): Promise<
  { readonly id: string; readonly files: ReadonlyMap<string, AppFile> } | (Problem & { readonly id: string })
> {
  const recordFile = join(dir, 'bundle.json');
  const bytes = await readIfThere(recordFile);
  if (bytes === undefined) return { file: recordFile, detail: 'is missing', id: '' };
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString('utf8'));
  } catch {
    return { file: recordFile, detail: 'does not read as JSON', id: '' };
  }
  const record = bundleRecordProblem(raw, app, version);
  if (!record.ok) return { file: recordFile, detail: record.detail, id: '' };
  const served = new Map<string, AppFile>();
  for (const [path, hash] of Object.entries(record.files)) {
    const file = join(dir, 'ui', path);
    const body = await readIfThere(file);
    if (body === undefined) return { file, detail: 'is missing', id: record.id };
    if (sha256(body) !== hash) return { file, detail: `has sha256 ${sha256(body)}, not ${hash}`, id: record.id };
    served.set(path, { body, contentType: portalContentType(path) });
  }
  const extra = (await filesUnder(join(dir, 'ui'))).find((path) => !served.has(path));
  if (extra !== undefined) return { file: join(dir, 'ui', extra), detail: 'is not in bundle.json', id: record.id };
  return { id: record.id, files: served };
}

/** The shell's modules, from dist/apps/shell.json, read from the apps build folder; or the problem. */
async function readShell(folders: AppsFolders): Promise<ReadonlyMap<string, AppFile> | Problem> {
  const recordFile = join(folders.bundlesDir, 'shell.json');
  const bytes = await readIfThere(recordFile);
  if (bytes === undefined) return { file: recordFile, detail: 'is missing' };
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString('utf8'));
  } catch {
    return { file: recordFile, detail: 'does not read as JSON' };
  }
  const modules = isRecord(raw) ? raw['modules'] : undefined;
  if (!Array.isArray(modules) || !modules.every((each) => typeof each === 'string' && SERVED_PATH.test(each)))
    return { file: recordFile, detail: 'holds no list of module paths' };
  const served = new Map<string, AppFile>();
  for (const path of modules as string[]) {
    const file = join(folders.buildDir, path);
    const body = await readIfThere(file);
    if (body === undefined) return { file, detail: 'is missing' };
    served.set(path, { body, contentType: portalContentType(path) });
  }
  if (!served.has('src/app-shell/shell.js'))
    return { file: recordFile, detail: 'does not list src/app-shell/shell.js' };
  return served;
}

/** One application folder's manifest, or undefined for a folder that holds none or another kind. */
async function readManifest(
  folders: AppsFolders,
  name: string,
): Promise<{ readonly application: ApplicationDeclaration; readonly version: string } | undefined> {
  const file = join(folders.modulesDir, name, MANIFEST_FILE);
  const bytes = await readIfThere(file);
  if (bytes === undefined) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString('utf8'));
  } catch (error) {
    throw new Error(`${file} does not read as JSON: ${(error as Error).message}`, { cause: error });
  }
  const manifest = parseAnyModuleManifest(raw, file, name);
  return manifest.kind === 'Application' ? { application: manifest.application, version: manifest.version } : undefined;
}

/** The first problem of a bundle and the shell, the bundle's first; undefined when both were read. */
function problemOf(
  bundle: { readonly id: string; readonly files: ReadonlyMap<string, AppFile> } | (Problem & { readonly id: string }),
  shell: ReadonlyMap<string, AppFile> | Problem,
): (Problem & { readonly id: string }) | undefined {
  if ('detail' in bundle) return bundle;
  if ('detail' in shell) return { ...shell, id: bundle.id };
  return undefined;
}

/** Each folder's Application manifest, in folder order; one taking the shell's segment as its slug is logged and left out. */
async function readDeclared(
  folders: AppsFolders,
  names: readonly string[],
  logger: Logger,
): Promise<{ readonly application: ApplicationDeclaration; readonly version: string }[]> {
  const declared: { readonly application: ApplicationDeclaration; readonly version: string }[] = [];
  for (const name of names) {
    const manifest = await readManifest(folders, name);
    if (manifest === undefined) continue;
    if (manifest.application.slug === SHELL_SEGMENT) {
      logger.error('apps.refused', {
        module: name,
        error: new Error(`the application ${name} takes the slug "${SHELL_SEGMENT}", the shell's own path`),
      });
      continue;
    }
    declared.push(manifest);
  }
  return declared;
}

export interface LoadAppsProps {
  readonly folders: AppsFolders;
  readonly logger: Logger;
}

/**
 * The applications the daemon serves and lists (R56, R58). Loaded once, at the start, by {@link AppsServer.load}; a
 * manifest that does not parse fails the start, as the tree's packs already do; every bundle problem is logged and
 * leaves that application unserved.
 */
export class AppsServer {
  private constructor(
    private readonly apps: readonly LoadedApp[],
    private readonly byPath: ReadonlyMap<string, AppFile>,
  ) {}

  /** No application: a daemon whose tree holds none (R8) answers every other route as before. */
  static none(): AppsServer {
    return new AppsServer([], new Map());
  }

  static async load(props: LoadAppsProps): Promise<AppsServer> {
    const { folders, logger } = props;
    const names = (
      await readdir(folders.modulesDir, { withFileTypes: true }).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
      })
    )
      .filter((entry) => entry.isDirectory() && entry.name.startsWith('app_'))
      .map((entry) => entry.name)
      .sort(byCodeUnit);
    const declared = await readDeclared(folders, names, logger);
    if (declared.length === 0) return AppsServer.none();
    if ((await filesUnder(folders.bundlesDir)).length === 0) {
      // A tree built without the apps step (or not built since this plan): the daemon serves no application, and starts.
      logger.warn('apps.not_built', {
        dir: folders.bundlesDir,
        detail: 'no application is served; npm run build assembles dist/apps/',
      });
      return AppsServer.none();
    }
    const shell = await readShell(folders);
    const byPath = new Map<string, AppFile>();
    const apps: LoadedApp[] = [];
    for (const { application, version } of declared) {
      const bundle = await readBundle(join(folders.bundlesDir, application.slug), application, version);
      const problem = problemOf(bundle, shell);
      if (problem !== undefined) {
        logger.error('apps.files_changed', {
          app: application.slug,
          file: problem.file,
          error: new Error(`the application ${application.slug}'s file ${problem.file} ${problem.detail}`),
        });
        apps.push({ application, version, bundle: problem.id, intact: false });
        continue;
      }
      if (!('files' in bundle) || 'detail' in shell) continue;
      byPath.set(`/apps/${application.slug}/`, {
        body: Buffer.from(shellHtml(application.entry, application.title), 'utf8'),
        contentType: 'text/html; charset=utf-8',
      });
      for (const [path, file] of bundle.files) byPath.set(`/apps/${application.slug}/ui/${path}`, file);
      for (const [path, file] of shell) byPath.set(`/apps/${SHELL_SEGMENT}/${path}`, file);
      apps.push({ application, version, bundle: bundle.id, intact: true });
    }
    return new AppsServer(apps, byPath);
  }

  /** The file a `GET` of `path` answers; undefined for any other path (404). */
  file(path: string): AppFile | undefined {
    return this.byPath.get(path);
  }

  /** Every loaded application, by slug order. */
  list(): readonly LoadedApp[] {
    return this.apps;
  }

  /** The application of `slug`, or undefined. */
  get(slug: string): LoadedApp | undefined {
    return this.apps.find((each) => each.application.slug === slug);
  }
}

/**
 * An application's state now (R58): `files changed` when its files did not agree at the start, else its first team the
 * daemon cannot find (`team <id> not installed`), else `ready`.
 */
export async function appState(app: LoadedApp, teamInstalled: (id: string) => Promise<boolean>): Promise<AppState> {
  if (!app.intact) return 'files changed';
  for (const team of app.application.teams) if (!(await teamInstalled(team))) return `team ${team} not installed`;
  return 'ready';
}

/** One application as `GET /v1/apps` lists it (R58), its state computed now. */
export async function appSummary(app: LoadedApp, teamInstalled: (id: string) => Promise<boolean>): Promise<AppSummary> {
  const { slug, title, summary, teams, contract, api } = app.application;
  return {
    slug,
    title,
    summary,
    version: app.version,
    bundle: app.bundle,
    contract,
    teams,
    // Only when it declares one: what tells `asha --app` the application always uses this Mac's account (chat R4).
    ...(api === undefined ? {} : { api }),
    state: await appState(app, teamInstalled),
  };
}
