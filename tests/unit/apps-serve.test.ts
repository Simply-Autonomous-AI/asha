// The applications' serving (docs/plans/archive/applications.md, Version 1, R56; A41): the loader over a fixture dist/apps and
// the daemon's server answering its paths under the portal's policy, byte for byte, 404 for anything else; one byte
// changed leaves the application unserved, logged naming the file, `files changed` in `GET /v1/apps`, and the portal
// still served; and (chat P2 T5d, R209) the bundle.json's optional `api`, which only `true` is.

import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { describe, expect, it, onTestFinished } from 'vitest';

import { AppsServer, appsFolders, bundleIdOf, shellHtml } from '../../src/daemon/apps/index.js';
import { AppRuns } from '../../src/daemon/apps/run.js';
import { PORTAL_CSP } from '../../src/daemon/portal/index.js';
import { RecordingLogger } from '../helpers/fakes.js';
import { serverHarness } from '../helpers/server-harness.js';

const APP_JS = "import { x } from './kit/x.js';\nexport function mount() { return x; }\n";
const KIT_JS = 'export const x = 1;\n';
const APP_CSS = '.asha-app { color: #eef3ff; }\n';
const SHELL_JS = "import './local-host.js';\n";
const LOCAL_HOST_JS = 'export const host = 1;\n';

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

async function put(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}

/** A tree with one application, `fixture`, built: its manifest, its bundle and the shell's two modules. */
async function fixtureTree(change: { readonly kit?: string; readonly api?: unknown } = {}): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'asha-apps-serve-'));
  onTestFinished(async () => {
    const { rm } = await import('node:fs/promises');
    await rm(root, { recursive: true, force: true });
  });
  await put(
    join(root, 'modules', 'app_fixture', 'module.json'),
    JSON.stringify({
      id: 'app_fixture',
      kind: 'Application',
      version: '0.1.0',
      licence: { id: 'Apache-2.0', url: 'https://www.apache.org/licenses/LICENSE-2.0.txt', read: '2026-12-03' },
      application: {
        slug: 'fixture',
        title: 'Fixture',
        summary: 'A fixture.',
        entry: 'app.js',
        teams: ['fixture_team'],
        contract: { major: 1, minMinor: 0 },
      },
      files: {},
    }),
  );
  const files = { 'app.css': sha256(APP_CSS), 'app.js': sha256(APP_JS), 'kit/x.js': sha256(KIT_JS) };
  const ui = join(root, 'dist', 'apps', 'fixture', 'ui');
  await put(join(ui, 'app.js'), APP_JS);
  await put(join(ui, 'app.css'), APP_CSS);
  await put(join(ui, 'kit', 'x.js'), change.kit ?? KIT_JS);
  await put(
    join(root, 'dist', 'apps', 'fixture', 'bundle.json'),
    JSON.stringify({
      slug: 'fixture',
      version: '0.1.0',
      contract: { major: 1, minMinor: 0 },
      entry: 'app.js',
      ...('api' in change ? { api: change.api } : {}),
      id: bundleIdOf(files),
      files,
    }),
  );
  await put(
    join(root, 'dist', 'apps', 'shell.json'),
    JSON.stringify({ modules: ['src/app-shell/local-host.js', 'src/app-shell/shell.js'] }),
  );
  await put(join(root, 'dist', 'apps-build', 'src', 'app-shell', 'shell.js'), SHELL_JS);
  await put(join(root, 'dist', 'apps-build', 'src', 'app-shell', 'local-host.js'), LOCAL_HOST_JS);
  return root;
}

/** The server over the tree's applications, its routes' logic reading a team that is installed. */
async function serve(root: string) {
  const logger = new RecordingLogger();
  const apps = await AppsServer.load({ folders: appsFolders(root), logger });
  const appRuns = new AppRuns({
    apps: () => apps.list(),
    teamInstalled: (id) => Promise.resolve(id === 'fixture_team'),
    roster: () => Promise.reject(new Error('no roster read')),
    online: () => [],
    history: () => Promise.reject(new Error('no history read')),
    launch: () => Promise.reject(new Error('no launch')),
    stopping: () => undefined,
    version: '9.9.9',
    build: 'build-1',
  });
  const h = await serverHarness({}, { apps, appRuns });
  onTestFinished(() => h.close());
  return { h, logger };
}

const BUNDLE_ID = bundleIdOf({ 'app.css': sha256(APP_CSS), 'app.js': sha256(APP_JS), 'kit/x.js': sha256(KIT_JS) });

describe('the applications served (R56, A41)', () => {
  it('serves the shell at /apps/fixture/ as text/html with the portal policy, holding no 64-hex string', async () => {
    const { h, logger } = await serve(await fixtureTree());
    const response = await fetch(`${h.base}/apps/fixture/`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(response.headers.get('content-security-policy')).toBe(PORTAL_CSP);
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(response.headers.get('cache-control')).toBe('no-store');
    const html = await response.text();
    expect(html).toBe(shellHtml('app.js', 'Fixture'));
    expect(html).toContain('<main id="app" data-entry="app.js" data-asha-theme="dark"></main>');
    expect(html).toContain('<h1 class="shell-title">Fixture</h1>');
    expect(/[0-9a-f]{64}/.test(html)).toBe(false);
    expect(html).not.toContain('<script>');
    expect(logger.entries).toEqual([]);
  });

  it('serves each listed file and each shell module byte for byte, with its type', async () => {
    const { h } = await serve(await fixtureTree());
    const cases: readonly (readonly [string, string, string])[] = [
      ['/apps/fixture/ui/app.js', APP_JS, 'text/javascript; charset=utf-8'],
      ['/apps/fixture/ui/kit/x.js', KIT_JS, 'text/javascript; charset=utf-8'],
      ['/apps/fixture/ui/app.css', APP_CSS, 'text/css; charset=utf-8'],
      ['/apps/shell/src/app-shell/shell.js', SHELL_JS, 'text/javascript; charset=utf-8'],
      ['/apps/shell/src/app-shell/local-host.js', LOCAL_HOST_JS, 'text/javascript; charset=utf-8'],
    ];
    for (const [path, body, type] of cases) {
      const response = await fetch(`${h.base}${path}`);
      expect({
        path,
        status: response.status,
        type: response.headers.get('content-type'),
        body: await response.text(),
      }).toEqual({
        path,
        status: 200,
        type,
        body,
      });
      expect(response.headers.get('content-security-policy')).toBe(PORTAL_CSP);
    }
  });

  it('answers 404 with the policy for any other path and for a method other than GET', async () => {
    const { h } = await serve(await fixtureTree());
    for (const path of [
      '/apps/fixture/ui/nope.js',
      '/apps/other/',
      '/apps/fixture',
      '/apps/',
      '/apps/shell/src/x.js',
    ]) {
      const response = await fetch(`${h.base}${path}`);
      expect({ path, status: response.status }).toEqual({ path, status: 404 });
      expect(response.headers.get('content-security-policy')).toBe(PORTAL_CSP);
    }
    expect((await fetch(`${h.base}/apps/fixture/`, { method: 'POST' })).status).toBe(404);
  });

  it('refuses a foreign Host on an application path, as the portal does', async () => {
    const { h } = await serve(await fixtureTree());
    const { request } = await import('node:http');
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = request(`${h.base}/apps/fixture/`, { headers: { host: 'evil.example:80' } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on('error', reject);
      req.end();
    });
    expect(status).toBe(403);
  });

  it('lists the application ready in GET /v1/apps, with its bundle id', async () => {
    const { h } = await serve(await fixtureTree());
    const response = await h.request('/v1/apps');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      contract: { major: 1, minor: 6 },
      capabilities: [
        'api.call',
        'channels.say',
        'channels.watch',
        'files.attach',
        'files.view',
        'licences.agree',
        'modules.setup',
        'run.launch',
      ],
      version: '9.9.9',
      build: 'build-1',
      apps: [
        {
          slug: 'fixture',
          title: 'Fixture',
          summary: 'A fixture.',
          version: '0.1.0',
          bundle: BUNDLE_ID,
          contract: { major: 1, minMinor: 0 },
          teams: ['fixture_team'],
          state: 'ready',
        },
      ],
    });
  });

  it('with one byte of one file changed: its addresses 404, files changed, one record naming the file, / still 200', async () => {
    const root = await fixtureTree({ kit: 'export const x = 2;\n' });
    const { h, logger } = await serve(root);
    for (const path of ['/apps/fixture/', '/apps/fixture/ui/app.js', '/apps/fixture/ui/kit/x.js'])
      expect({ path, status: (await fetch(`${h.base}${path}`)).status }).toEqual({ path, status: 404 });
    const listed = (await (await h.request('/v1/apps')).json()) as { apps: { state: string; bundle: string }[] };
    expect(listed.apps.map((each) => [each.state, each.bundle])).toEqual([['files changed', BUNDLE_ID]]);
    const file = join(root, 'dist', 'apps', 'fixture', 'ui', 'kit', 'x.js');
    expect(logger.entries.map((each) => [each.level, each.event, each.fields['app'], each.fields['file']])).toEqual([
      ['error', 'apps.files_changed', 'fixture', file],
    ]);
    expect((await fetch(`${h.base}/`)).status).toBe(200);
  });

  it('a file in ui/ that bundle.json does not list leaves the application unserved', async () => {
    const root = await fixtureTree();
    await put(join(root, 'dist', 'apps', 'fixture', 'ui', 'extra.js'), 'export {};\n');
    const { h, logger } = await serve(root);
    expect((await fetch(`${h.base}/apps/fixture/`)).status).toBe(404);
    expect(logger.entries.map((each) => [each.event, each.fields['file']])).toEqual([
      ['apps.files_changed', join(root, 'dist', 'apps', 'fixture', 'ui', 'extra.js')],
    ]);
  });

  it('a team not installed is the state team <id> not installed, its files still served', async () => {
    const root = await fixtureTree();
    const logger = new RecordingLogger();
    const apps = await AppsServer.load({ folders: appsFolders(root), logger });
    const runs = new AppRuns({
      apps: () => apps.list(),
      teamInstalled: () => Promise.resolve(false),
      roster: () => Promise.reject(new Error('no roster read')),
      online: () => [],
      history: () => Promise.reject(new Error('no history read')),
      launch: () => Promise.reject(new Error('no launch')),
      stopping: () => undefined,
      version: '9.9.9',
      build: 'build-1',
    });
    expect((await runs.list()).apps.map((each) => each.state)).toEqual(['team fixture_team not installed']);
    expect(apps.file('/apps/fixture/')?.contentType).toBe('text/html; charset=utf-8');
  });

  it('a tree built without the apps step is logged once and serves no application', async () => {
    const root = await fixtureTree();
    const { rm } = await import('node:fs/promises');
    await rm(join(root, 'dist'), { recursive: true });
    const logger = new RecordingLogger();
    const apps = await AppsServer.load({ folders: appsFolders(root), logger });
    expect(apps.list()).toEqual([]);
    expect(apps.file('/apps/fixture/')).toBeUndefined();
    expect(logger.entries).toEqual([
      {
        level: 'warn',
        event: 'apps.not_built',
        fields: {
          dir: join(root, 'dist', 'apps'),
          detail: 'no application is served; npm run build assembles dist/apps/',
        },
      },
    ]);
  });

  it('a tree with no application loads none and logs nothing', async () => {
    const root = await mkdtemp(join(tmpdir(), 'asha-apps-none-'));
    const logger = new RecordingLogger();
    const apps = await AppsServer.load({ folders: appsFolders(root), logger });
    expect([apps.list(), logger.entries]).toEqual([[], []]);
  });

  it('a bundle.json with api: true is served, as one without an api is (R209)', async () => {
    const { h, logger } = await serve(await fixtureTree({ api: true }));
    expect((await fetch(`${h.base}/apps/fixture/`)).status).toBe(200);
    const listed = (await (await h.request('/v1/apps')).json()) as { apps: { bundle: string }[] };
    expect(listed.apps.map((each) => each.bundle)).toEqual([BUNDLE_ID]);
    expect(logger.entries).toEqual([]);
  });

  it.each([
    { written: 'false', api: false },
    { written: 'null', api: null },
    { written: '0', api: 0 },
    { written: '1', api: 1 },
    { written: '"true"', api: 'true' },
    { written: '[true]', api: [true] },
    { written: '{}', api: {} },
  ])('a bundle.json with api: $written is files changed, naming it and what it holds (R209)', async ({ api }) => {
    const root = await fixtureTree({ api });
    const { h, logger } = await serve(root);
    expect((await fetch(`${h.base}/apps/fixture/`)).status).toBe(404);
    const listed = (await (await h.request('/v1/apps')).json()) as { apps: { state: string; bundle: string }[] };
    expect(listed.apps.map((each) => [each.state, each.bundle])).toEqual([['files changed', '']]);
    const file = join(root, 'dist', 'apps', 'fixture', 'bundle.json');
    expect(logger.entries.map((each) => [each.level, each.event, each.fields['app'], each.fields['file']])).toEqual([
      ['error', 'apps.files_changed', 'fixture', file],
    ]);
    expect(String(logger.entries[0]?.fields['error'])).toBe(
      `Error: the application fixture's file ${file} states the api ${JSON.stringify(api)}, which is not true`,
    );
  });

  it('a missing bundle.json is files changed, naming it', async () => {
    const root = await fixtureTree();
    const { rm } = await import('node:fs/promises');
    await rm(join(root, 'dist', 'apps', 'fixture', 'bundle.json'));
    const logger = new RecordingLogger();
    const apps = await AppsServer.load({ folders: appsFolders(root), logger });
    expect(apps.list().map((each) => [each.intact, each.bundle])).toEqual([[false, '']]);
    expect(logger.entries.map((each) => each.fields['file'])).toEqual([
      join(root, 'dist', 'apps', 'fixture', 'bundle.json'),
    ]);
  });
});
