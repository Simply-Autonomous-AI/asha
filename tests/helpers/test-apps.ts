// The test-only applications of docs/plans/chat.md, step 12 (Counter and Notes), put in a daemon's fixture tree: each one's
// manifest, its page built as the bundler builds a page (`src/app.ts` transpiled to the bundle's entry, its stylesheet
// beside it), the shell's modules, its team, and its image's Dockerfile and manifest, so the application is `ready` with
// nothing to install. Nothing of them is in `modules/`, a release or a list a person sees (R59): their files are
// `tests/fixtures/apps/<name>/` and `images/suite-app-<name>/`.

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { cp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import ts from 'typescript';

import { bundleIdOf } from '../../src/daemon/apps/index.js';
import { present } from '../../src/shared/assert-present.js';
import { byCodeUnit } from '../../src/shared/order.js';

const ROOT = resolve(import.meta.dirname, '..', '..');

/**
 * A test-only application: a name {@link testApps} lists, the name of a folder of tests/fixtures/apps that holds a
 * module.json. A name that is not one is refused by {@link putTestApp} and {@link imageOfTestApp}, naming those there are,
 * so a new application is a folder and a kit of cases, with no list here to add it to. (Three tests name today's
 * applications by hand, each for its own reason said beside it: a list derived from the folders would pass whatever they
 * held.) The type is a plain string, so a name a typo spells is refused when the helper runs, not when the file compiles.
 */
export type TestApp = ReturnType<typeof testApps>[number];

const FIXTURES = join(ROOT, 'tests', 'fixtures', 'apps');

/** The test-only applications there are, by name. */
export function testApps(): string[] {
  return readdirSync(FIXTURES, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(FIXTURES, entry.name, 'module.json')))
    .map((entry) => entry.name)
    .toSorted(byCodeUnit);
}

function fixtureOf(app: TestApp): string {
  if (!testApps().includes(app))
    throw new Error(`no test application named ${app}: there are ${testApps().join(', ')} under tests/fixtures/apps`);
  return join(FIXTURES, app);
}

/** The image of the application's API member, as its fixture's team says (the recipe named for the member). */
export function imageOfTestApp(app: TestApp): string {
  const fixture = fixtureOf(app);
  const { api } = (JSON.parse(readFileSync(join(fixture, 'module.json'), 'utf8')) as Manifest).application;
  return (JSON.parse(readFileSync(join(fixture, 'team', `${api.member}.json`), 'utf8')) as { image: string }).image;
}

/**
 * The slug of the application, as its manifest says: the segment its page, its API and its channel are at (`/apps/<slug>/`,
 * `/v1/apps/<slug>/api`, `app-<slug>`), which is not the folder's name. Test applications' slugs begin `suite-`, so that no
 * shipped application can take one (R248).
 */
export function slugOfTestApp(app: TestApp): string {
  return (JSON.parse(readFileSync(join(fixtureOf(app), 'module.json'), 'utf8')) as Manifest).application.slug;
}

/** What a test needs to know of an application it put in a tree. */
export interface PutApp {
  readonly slug: string;
  readonly id: string;
  /** The team the application runs, named in its manifest. */
  readonly team: string;
  /** The one member that serves its API. */
  readonly member: string;
  /** The image of that member. */
  readonly image: string;
}

interface Manifest {
  readonly id: string;
  readonly version: string;
  readonly application: {
    readonly slug: string;
    readonly entry: string;
    readonly teams: readonly string[];
    readonly contract: { readonly major: number; readonly minMinor: number };
    readonly api: { readonly member: string; readonly major: number };
  };
}

function sha256(bytes: string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function put(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}

/** The page's TypeScript as the browser reads it: modules, the newest syntax a current browser takes, types erased. */
function transpile(source: string, file: string): string {
  const out = ts.transpileModule(source, {
    fileName: file,
    reportDiagnostics: false,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022, verbatimModuleSyntax: true },
  });
  return out.outputText;
}

const SHELL_JS = "import './local-host.js';\n";
const LOCAL_HOST_JS = 'export const host = 1;\n';

/**
 * Puts the application in `root`, a daemon fixture tree (`fixtureRoot()`): its manifest as `modules/app_*`, its built
 * bundle, the shell's modules, its team under `teams/`, and its image's Dockerfile and manifest with the compiled file the
 * daemon stages as a stand-in (the agent that runs is the test's own, tests/helpers/agent-process-build.ts).
 */
export async function putTestApp(root: string, app: TestApp): Promise<PutApp> {
  const fixture = fixtureOf(app);
  const manifestText = await readFile(join(fixture, 'module.json'), 'utf8');
  const manifest = JSON.parse(manifestText) as Manifest;
  const { slug, entry, teams, contract, api } = manifest.application;
  const team = present(teams[0], `the first team of ${manifest.id}`);
  await put(join(root, 'modules', manifest.id, 'module.json'), manifestText);

  const page = transpile(await readFile(join(fixture, 'src', 'app.ts'), 'utf8'), 'app.ts');
  const css = await readFile(join(fixture, 'static', 'app.css'), 'utf8');
  const files = { 'app.css': sha256(css), [entry]: sha256(page) };
  const bundle = join(root, 'dist', 'apps', slug);
  await put(join(bundle, 'ui', entry), page);
  await put(join(bundle, 'ui', 'app.css'), css);
  await put(
    join(bundle, 'bundle.json'),
    JSON.stringify({ slug, version: manifest.version, contract, entry, id: bundleIdOf(files), files }),
  );
  await put(
    join(root, 'dist', 'apps', 'shell.json'),
    JSON.stringify({ modules: ['src/app-shell/local-host.js', 'src/app-shell/shell.js'] }),
  );
  await put(join(root, 'dist', 'apps-build', 'src', 'app-shell', 'shell.js'), SHELL_JS);
  await put(join(root, 'dist', 'apps-build', 'src', 'app-shell', 'local-host.js'), LOCAL_HOST_JS);

  await Promise.all(
    (await readdir(join(fixture, 'team'))).map((name) =>
      cp(join(fixture, 'team', name), join(root, 'teams', team, name)),
    ),
  );
  const image = imageOfTestApp(app);
  await cp(join(ROOT, 'images', image, 'Dockerfile'), join(root, 'images', image, 'Dockerfile'));
  await cp(join(ROOT, 'images', image, 'image.json'), join(root, 'images', image, 'image.json'));
  await put(join(root, 'dist', 'images', image, 'src', 'main.js'), '// agent\n');
  return { slug, id: manifest.id, team, member: api.member, image };
}
