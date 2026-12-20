// The image-generation application in a daemon's fixture tree (docs/plans/archive/applications.md, Version 1), for the suites
// that serve it or launch it: the tree's own manifest, its bundle as built, the shell's modules, and a team named
// image_generation in the pack's place, so that the application is `ready` with nothing to install.

import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { bundleIdOf } from '../../src/daemon/apps/index.js';
import { FIXTURE_RECIPE, fixtureRoot } from './daemon-fakes.js';

const ROOT = join(import.meta.dirname, '..', '..');
export const APP_JS = "import { x } from './kit/x.js';\nexport function mount() { return x; }\n";
const KIT_JS = 'export const x = 1;\n';
const APP_CSS = '.asha-app { color: #eef3ff; }\n';
const SHELL_JS = "import './local-host.js';\n";
const LOCAL_HOST_JS = 'export const host = 1;\n';

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

const FILES = { 'app.css': sha256(APP_CSS), 'app.js': sha256(APP_JS), 'kit/x.js': sha256(KIT_JS) };
export const BUNDLE_ID = bundleIdOf(FILES);

async function put(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}

/**
 * The daemon's fixture tree with the tree's own app_image_generation manifest, its bundle built (by hand, as the
 * bundler lays it out: tests/unit/apps-bundle.test.ts holds the bundler to it), the shell's modules, and a team named
 * image_generation of one member on the fixture recipe, so that the application is `ready` with nothing to install.
 */
export async function appsRoot(): Promise<string> {
  const root = await fixtureRoot();
  await putApp(root);
  await put(
    join(root, 'teams', 'image_generation', 'team.json'),
    JSON.stringify({
      id: 'image_generation',
      description: 'A fixture team standing in for the image generation pack.',
      entry: 'director',
      members: [{ name: 'director', recipe: 'director.json' }],
    }),
  );
  await put(
    join(root, 'teams', 'image_generation', 'director.json'),
    JSON.stringify({ ...FIXTURE_RECIPE, id: 'director' }),
  );
  return root;
}

/** The application's manifest, built bundle and shell put in `root`, which holds a team named image_generation. */
export async function putApp(root: string): Promise<void> {
  await put(
    join(root, 'modules', 'app_image_generation', 'module.json'),
    await readFile(join(ROOT, 'modules', 'app_image_generation', 'module.json'), 'utf8'),
  );
  const app = join(root, 'dist', 'apps', 'image-generation');
  await put(join(app, 'ui', 'app.js'), APP_JS);
  await put(join(app, 'ui', 'app.css'), APP_CSS);
  await put(join(app, 'ui', 'kit', 'x.js'), KIT_JS);
  await put(
    join(app, 'bundle.json'),
    JSON.stringify({
      slug: 'image-generation',
      version: '0.1.0',
      contract: { major: 1, minMinor: 0 },
      entry: 'app.js',
      id: BUNDLE_ID,
      files: FILES,
    }),
  );
  await put(
    join(root, 'dist', 'apps', 'shell.json'),
    JSON.stringify({ modules: ['src/app-shell/local-host.js', 'src/app-shell/shell.js'] }),
  );
  await put(join(root, 'dist', 'apps-build', 'src', 'app-shell', 'shell.js'), SHELL_JS);
  await put(join(root, 'dist', 'apps-build', 'src', 'app-shell', 'local-host.js'), LOCAL_HOST_JS);
}

/** One application of a page test's tree: which of the tree's teams it starts, and whether that team is in the tree. */
export interface FixtureApp {
  readonly slug: string;
  readonly title: string;
  readonly summary: string;
  /** Whether its team is in the tree: an application whose team is not is listed as `team <id> not installed`. */
  readonly installed: boolean;
}

/** The team an application of `slug` starts, as the fixture names it. */
function fixtureTeamOf(slug: string): string {
  return `${slug}_team`;
}

/**
 * What a fixture application's page shows in place of the shell's work (the real shell trades a code and clears the
 * fragment; this is a stand-in that reports what the browser gave the tab, before any such code could change it): the
 * opener, the keys of the tab's session storage, the address's fragment and path, and the referrer, as JSON in the page's root.
 */
const REPORTING_SHELL_JS = `import './local-host.js';
document.getElementById('app').textContent = JSON.stringify({
  opener: window.opener === null ? 'none' : 'present',
  storage: Object.keys(window.sessionStorage),
  hash: window.location.hash,
  path: window.location.pathname,
  referrer: document.referrer,
});
`;

/**
 * Applications of other names than the tree's, each in `root` as the tree holds one: its manifest (the tree's own
 * application's, with its slug, title, summary and team), its bundle as `putApp` builds it, and its team when it has
 * one installed. The shell is the reporting one (REPORTING_SHELL_JS), shared by them all.
 */
export async function putFixtureApps(root: string, apps: readonly FixtureApp[]): Promise<void> {
  const real = JSON.parse(await readFile(join(ROOT, 'modules', 'app_image_generation', 'module.json'), 'utf8')) as {
    application: Record<string, unknown>;
  };
  // The tree's application names the stand-in of its own team, which is none of a fixture's teams: the manifest's reader
  // refuses that, so a fixture has none.
  const facts = Object.fromEntries(Object.entries(real.application).filter(([key]) => key !== 'stageStandIn'));
  await Promise.all(
    apps.map(async (app) => {
      const team = fixtureTeamOf(app.slug);
      await put(
        join(root, 'modules', `app_${app.slug}`, 'module.json'),
        JSON.stringify({
          ...real,
          id: `app_${app.slug}`,
          application: { ...facts, slug: app.slug, title: app.title, summary: app.summary, teams: [team] },
        }),
      );
      const dir = join(root, 'dist', 'apps', app.slug);
      await put(join(dir, 'ui', 'app.js'), APP_JS);
      await put(join(dir, 'ui', 'app.css'), APP_CSS);
      await put(join(dir, 'ui', 'kit', 'x.js'), KIT_JS);
      await put(
        join(dir, 'bundle.json'),
        JSON.stringify({
          slug: app.slug,
          version: '0.1.0',
          contract: { major: 1, minMinor: 0 },
          entry: 'app.js',
          id: BUNDLE_ID,
          files: FILES,
        }),
      );
      if (!app.installed) return;
      await put(
        join(root, 'teams', team, 'team.json'),
        JSON.stringify({
          id: team,
          description: 'A fixture team standing in for an application’s.',
          entry: 'director',
          members: [{ name: 'director', recipe: 'director.json' }],
        }),
      );
      await put(join(root, 'teams', team, 'director.json'), JSON.stringify({ ...FIXTURE_RECIPE, id: 'director' }));
    }),
  );
  await put(
    join(root, 'dist', 'apps', 'shell.json'),
    JSON.stringify({ modules: ['src/app-shell/local-host.js', 'src/app-shell/shell.js'] }),
  );
  await put(join(root, 'dist', 'apps-build', 'src', 'app-shell', 'shell.js'), REPORTING_SHELL_JS);
  await put(join(root, 'dist', 'apps-build', 'src', 'app-shell', 'local-host.js'), LOCAL_HOST_JS);
}
