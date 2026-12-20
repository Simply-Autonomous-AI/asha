// A40 (docs/plans/archive/applications.md, Version 1, R55): the applications' bundler over a fixture tree in a temporary
// folder — deterministic bundle ids, bundle.json's files the sha256 of each file written, the kit import rewritten,
// a specifier leaving ui/, a file of another kind and a bundle over 2 MB each refused naming what failed, and the
// shell's modules found by walking its imports; and (docs/plans/chat.md R25, design 5.14) the facts the website's
// application list is made from, `title`, `summary`, `teams` and an optional `stage`, written into bundle.json from the
// manifest alone and held to the rules of src/shared/application-facts.ts, the file the manifest's parse imports as
// well: every case of tests/fixtures/apps/facts-vectors.json is run through the bundler, and its own bundle.json is
// read by the daemon's loader; and (chat P2 T5d, R209) the optional `api: true` after `stage`, written only when the
// manifest has an `api`, so that a bundle of an application without one is byte for byte what it was, outside the
// bundle id as `stage` is, and read by the loader, which refuses any other value.

import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { AppsServer, appsFolders } from '../../src/daemon/apps/index.js';
import { visible } from '../../src/shared/visible.js';
import { BUNDLE_MAX_BYTES, bundleApps, bundleId, specifiers } from '../../tools/apps/bundle.mjs';
import { RecordingLogger } from '../helpers/fakes.js';

/** A filler byte, an ASCII space. */
const SPACE = 0x20;

const sha = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex');

let root: string;

function put(path: string, body: string | Buffer): void {
  const file = join(root, ...path.split('/'));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, body);
}

const MANIFEST = {
  id: 'app_fixture',
  kind: 'Application',
  version: '0.1.0',
  application: {
    slug: 'fixture',
    title: 'Fixture',
    summary: 'A fixture.',
    entry: 'app.js',
    teams: ['image_generation'],
    contract: { major: 1, minMinor: 0 },
  },
  files: {},
};

const APP_JS =
  "import { CONTRACT } from '../../../src/app-kit/contract.js';\nimport { view } from './view.js';\nexport const mount = () => [CONTRACT, view];\n";
const VIEW_JS = 'export const view = 1;\n';
const CONTRACT_JS = 'export const CONTRACT = { major: 1, minor: 0 };\n';
const CSS = '.asha-app { color: #eef3ff; }\n';
const SHELL_JS =
  "import { LocalHost } from './local-host.js';\nimport '../portal/session.js';\nconst u = new URL('ui/app.js', document.baseURI).href;\nawait import(u);\nexport { LocalHost };\n";
const HOST_JS = "import { DaemonClient } from '../portal/client.js';\nexport class LocalHost { c = DaemonClient; }\n";
const CLIENT_JS = "import { Routes } from '../shared/protocol.js';\nexport const DaemonClient = Routes;\n";

function fixtureTree(): void {
  put('modules/app_fixture/module.json', JSON.stringify(MANIFEST));
  put('modules/app_fixture/static/app.css', CSS);
  put('dist/apps-build/modules/app_fixture/src/app.js', APP_JS);
  put('dist/apps-build/modules/app_fixture/src/view.js', VIEW_JS);
  put('dist/apps-build/src/app-kit/contract.js', CONTRACT_JS);
  put('dist/apps-build/src/app-shell/shell.js', SHELL_JS);
  put('dist/apps-build/src/app-shell/local-host.js', HOST_JS);
  put('dist/apps-build/src/portal/client.js', CLIENT_JS);
  put('dist/apps-build/src/portal/session.js', 'export {};\n');
  put('dist/apps-build/src/shared/protocol.js', 'export const Routes = {};\n');
  // A folder of another module, which is no application: left alone.
  put('modules/image_generation/module.json', '{}');
}

const folders = () => ({
  root,
  buildDir: join(root, 'dist', 'apps-build'),
  outDir: join(root, 'dist', 'apps'),
});

const REWRITTEN =
  "import { CONTRACT } from './kit/contract.js';\nimport { view } from './view.js';\nexport const mount = () => [CONTRACT, view];\n";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'asha-apps-bundle-'));
  fixtureTree();
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('bundleApps (A40, R55)', () => {
  it('writes ui/, bundle.json and shell.json, the same bytes and bundle id twice', () => {
    const first = bundleApps(folders());
    const bundleJson = readFileSync(join(root, 'dist/apps/fixture/bundle.json'), 'utf8');
    const second = bundleApps(folders());
    expect(second).toEqual(first);
    expect(readFileSync(join(root, 'dist/apps/fixture/bundle.json'), 'utf8')).toBe(bundleJson);

    const files = {
      'app.css': sha(CSS),
      'app.js': sha(REWRITTEN),
      'kit/contract.js': sha(CONTRACT_JS),
      'view.js': sha(VIEW_JS),
    };
    const id = sha(
      `${sha(CSS)}  app.css\n${sha(REWRITTEN)}  app.js\n${sha(CONTRACT_JS)}  kit/contract.js\n${sha(VIEW_JS)}  view.js\n`,
    );
    expect(first).toEqual([
      {
        slug: 'fixture',
        version: '0.1.0',
        title: 'Fixture',
        summary: 'A fixture.',
        teams: ['image_generation'],
        contract: { major: 1, minMinor: 0 },
        entry: 'app.js',
        id,
        files,
      },
    ]);
    expect(JSON.parse(bundleJson)).toEqual(first[0]);
    expect(Object.keys(JSON.parse(bundleJson) as object)).toEqual([
      'slug',
      'version',
      'title',
      'summary',
      'teams',
      'contract',
      'entry',
      'id',
      'files',
    ]);
    expect(bundleId(files)).toBe(id);
    const written = Object.fromEntries(
      Object.keys(files).map((path) => [path, sha(readFileSync(join(root, 'dist/apps/fixture/ui', path)))]),
    );
    expect(written).toEqual(files);
    expect(readFileSync(join(root, 'dist/apps/fixture/ui/app.js'), 'utf8')).toBe(REWRITTEN);
    expect(JSON.parse(readFileSync(join(root, 'dist/apps/shell.json'), 'utf8'))).toEqual({
      modules: [
        'src/app-shell/local-host.js',
        'src/app-shell/shell.js',
        'src/portal/client.js',
        'src/portal/session.js',
        'src/shared/protocol.js',
      ],
    });
  });

  it('clears dist/apps first: a file left from an earlier build is gone', () => {
    put('dist/apps/fixture/ui/stale.js', 'x');
    bundleApps(folders());
    // Matches Node's "ENOENT: no such file or directory, open '…'"; rejects any other read failure.
    expect(() => readFileSync(join(root, 'dist/apps/fixture/ui/stale.js'))).toThrow(/^ENOENT/);
  });

  it('refuses a specifier that leaves ui/, naming the file and the specifier', () => {
    put(
      'dist/apps-build/modules/app_fixture/src/view.js',
      "import { x } from '../../../src/daemon/x.js';\nexport const view = x;\n",
    );
    expect(() => bundleApps(folders())).toThrow(
      `the application fixture's file ui/view.js imports "../../../src/daemon/x.js", which names no file of its bundle (only ../../../src/app-kit/ is rewritten, to ./kit/)`,
    );
  });

  it('refuses a bare specifier and a dynamic import leaving ui/', () => {
    put('dist/apps-build/modules/app_fixture/src/view.js', "import 'lodash';\nexport const view = 1;\n");
    expect(() => bundleApps(folders())).toThrow(`the application fixture's file ui/view.js imports "lodash"`);
    put('dist/apps-build/modules/app_fixture/src/view.js', "export const view = () => import('../x.js');\n");
    expect(() => bundleApps(folders())).toThrow(`the application fixture's file ui/view.js imports "../x.js"`);
  });

  it('refuses a static file that is not .js, .css or .svg', () => {
    put('modules/app_fixture/static/page.html', '<p>x</p>');
    expect(() => bundleApps(folders())).toThrow(
      "the application fixture's file static/page.html is not one of .js, .css, .svg",
    );
  });

  it('takes a bundle of exactly 2 MB and refuses one of 2 MB plus one byte', () => {
    const others = [APP_JS, VIEW_JS, CONTRACT_JS, CSS].reduce((sum, each) => sum + Buffer.byteLength(each), 0);
    const rewriteSaves = Buffer.byteLength(APP_JS) - Buffer.byteLength(REWRITTEN);
    const fill = BUNDLE_MAX_BYTES - others + rewriteSaves;
    put('modules/app_fixture/static/big.svg', Buffer.alloc(fill, SPACE));
    expect(bundleApps(folders())[0]?.files['big.svg']).toBe(sha(Buffer.alloc(fill, SPACE)));
    put('modules/app_fixture/static/big.svg', Buffer.alloc(fill + 1, SPACE));
    expect(() => bundleApps(folders())).toThrow(
      `the application fixture's bundle holds ${String(BUNDLE_MAX_BYTES + 1)} bytes, over ${String(BUNDLE_MAX_BYTES)} (2 MB)`,
    );
  });

  it('refuses a module src/ file in a sub-folder, an entry not in the bundle and a manifest of another kind', () => {
    put('dist/apps-build/modules/app_fixture/src/sub/x.js', 'export {};\n');
    expect(() => bundleApps(folders())).toThrow(
      "the application fixture's compiled file src/sub/x.js is in a sub-folder; a module's src/ is one level, so its kit import is ../../../src/app-kit/",
    );
    rmSync(join(root, 'dist/apps-build/modules/app_fixture/src/sub'), { recursive: true });
    put(
      'modules/app_fixture/module.json',
      JSON.stringify({ ...MANIFEST, application: { ...MANIFEST.application, entry: 'main.js' } }),
    );
    expect(() => bundleApps(folders())).toThrow("the application fixture's entry main.js is not a file of its bundle");
    put('modules/app_fixture/module.json', JSON.stringify({ ...MANIFEST, kind: 'TeamPack' }));
    expect(() => bundleApps(folders())).toThrow(
      `${join(root, 'modules/app_fixture/module.json')}: kind: must be "Application" for a modules/app_* folder`,
    );
  });

  it('refuses a shell module the build does not hold, naming it', () => {
    rmSync(join(root, 'dist/apps-build/src/portal/session.js'));
    expect(() => bundleApps(folders())).toThrow(
      `the shell's module src/portal/session.js is not in ${join(root, 'dist', 'apps-build')}`,
    );
  });
});

/** The fixture's manifest with `change` laid over its `application` object. */
function manifestWith(change: Record<string, unknown>): Record<string, unknown> {
  return { ...MANIFEST, application: { ...MANIFEST.application, ...change } };
}

const MANIFEST_FILE = (): string => join(root, 'modules/app_fixture/module.json');
const STAND_IN = { module: 'suite_app_stage', as: 'image_generation' };

/** One case of the shared file: a fact's value and the one problem its first refusal names, or null when it is taken. */
interface FactCase {
  readonly fact: 'title' | 'summary' | 'teams' | 'stage';
  readonly name: string;
  readonly value: unknown;
  readonly teams?: readonly string[];
  readonly problem: { readonly path: string; readonly detail: string } | null;
}

/** The cases the website's tests hold byte for byte (tests/fixtures/apps/facts-vectors.json). */
const FACT_CASES = (
  JSON.parse(readFileSync(join(import.meta.dirname, '..', 'fixtures', 'apps', 'facts-vectors.json'), 'utf8')) as {
    readonly cases: readonly FactCase[];
  }
).cases;

/** What a case changes in the manifest's `application` object: the bundle's `stage` is the manifest's `stageStandIn`. */
function changeOf(c: FactCase): Record<string, unknown> {
  return c.fact === 'stage' ? { teams: c.teams, stageStandIn: c.value } : { [c.fact]: c.value };
}

describe("bundle.json's facts (chat R25, design 5.14)", () => {
  it('has title, summary and teams from the manifest, and no stage when the manifest has no stageStandIn', () => {
    const [record] = bundleApps(folders());
    expect(record).toMatchObject({ title: 'Fixture', summary: 'A fixture.', teams: ['image_generation'] });
    expect('stage' in (record ?? {})).toBe(false);
    expect('stage' in (JSON.parse(readFileSync(join(root, 'dist/apps/fixture/bundle.json'), 'utf8')) as object)).toBe(
      false,
    );
  });

  it('writes stage { module, as } between entry and id when the manifest has a stageStandIn', () => {
    put('modules/app_fixture/module.json', JSON.stringify(manifestWith({ stageStandIn: STAND_IN })));
    const [record] = bundleApps(folders());
    expect(record?.stage).toEqual(STAND_IN);
    const written = JSON.parse(readFileSync(join(root, 'dist/apps/fixture/bundle.json'), 'utf8')) as object;
    expect(written).toEqual(record);
    expect(Object.keys(written)).toEqual([
      'slug',
      'version',
      'title',
      'summary',
      'teams',
      'contract',
      'entry',
      'stage',
      'id',
      'files',
    ]);
  });

  it("writes Image Generation's bundle.json from its own manifest: exactly these fields before its id and files", () => {
    const manifest = readFileSync(
      join(import.meta.dirname, '..', '..', 'modules', 'app_image_generation', 'module.json'),
    );
    rmSync(join(root, 'modules/app_fixture'), { recursive: true });
    put('modules/app_image_generation/module.json', manifest);
    put('dist/apps-build/modules/app_image_generation/src/app.js', 'export const mount = () => 1;\n');
    const [record] = bundleApps(folders());
    const written = JSON.parse(readFileSync(join(root, 'dist/apps/image-generation/bundle.json'), 'utf8')) as Record<
      string,
      unknown
    >;
    const { id, files, ...facts } = written;
    expect(typeof id).toBe('string');
    expect(Object.keys(files as object)).toEqual(['app.js', 'kit/contract.js']);
    expect(Object.keys(written)).toEqual([...Object.keys(facts), 'id', 'files']);
    expect(facts).toEqual({
      slug: 'image-generation',
      version: '0.1.0',
      title: 'Image Generation',
      summary: 'Generate images on your own server and see the images you have made before.',
      teams: ['image_generation'],
      contract: { major: 1, minMinor: 0 },
      entry: 'app.js',
      stage: { module: 'suite_app_stage', as: 'image_generation' },
    });
    expect(written).toEqual(record);
  });

  it.each(FACT_CASES)('$name', (c) => {
    put('modules/app_fixture/module.json', JSON.stringify(manifestWith(changeOf(c))));
    if (c.problem === null) {
      const [record] = bundleApps(folders());
      expect(record?.[c.fact]).toEqual(c.value);
      return;
    }
    const field = `application.${c.fact === 'stage' ? 'stageStandIn' : c.fact}${c.problem.path}`;
    expect(() => bundleApps(folders())).toThrow(visible(`${MANIFEST_FILE()}: ${field}: ${c.problem.detail}`));
  });

  it('prints a refused value with its invisible characters written out, as the manifest parse does: \\u202e and \\u009b', () => {
    put(
      'modules/app_fixture/module.json',
      JSON.stringify(manifestWith({ teams: ['x\u202ey'], stageStandIn: { module: 'a\u009bb', as: 'x' } })),
    );
    expect(() => bundleApps(folders())).toThrow(String.raw`application.teams[0]: "x\u202ey" does not match`);
    put(
      'modules/app_fixture/module.json',
      JSON.stringify(manifestWith({ stageStandIn: { module: 'a\u009bb', as: 'image_generation' } })),
    );
    const refusal = ((): string => {
      try {
        bundleApps(folders());
      } catch (error) {
        return (error as Error).message;
      }
      return '';
    })();
    expect(refusal).toContain(String.raw`application.stageStandIn.module: "a\u009bb" does not match`);
    expect(refusal).not.toMatch(/\p{Cc}/u);
  });

  it.each(['title', 'summary', 'teams'])('refuses a manifest with no %s, as the manifest parse does', (key) => {
    const application = Object.fromEntries(
      Object.entries(MANIFEST.application as Record<string, unknown>).filter(([name]) => name !== key),
    );
    put('modules/app_fixture/module.json', JSON.stringify({ ...MANIFEST, application }));
    expect(() => bundleApps(folders())).toThrow(`${MANIFEST_FILE()}: application.${key}: missing`);
  });

  it('refuses an application key it does not know, as the manifest parse does: a typo is no stage left out', () => {
    put('modules/app_fixture/module.json', JSON.stringify(manifestWith({ stageStandin: STAND_IN })));
    expect(() => bundleApps(folders())).toThrow(`${MANIFEST_FILE()}: application.stageStandin: unknown field`);
  });

  it('takes an application with an api, which the manifest parse takes', () => {
    put('modules/app_fixture/module.json', JSON.stringify(manifestWith({ api: { member: 'chat', major: 1 } })));
    expect(bundleApps(folders())[0]?.slug).toBe('fixture');
  });
});

/** What the manifest's `application.api` holds (chat R6): the team member that serves it and its major. */
const API = { member: 'chat', major: 1 };

/** The fixture's bundle.json as the bundler wrote it before `api` existed, byte for byte (R209: it must stay so). */
const FIXTURE_WITHOUT_API = `{
  "slug": "fixture",
  "version": "0.1.0",
  "title": "Fixture",
  "summary": "A fixture.",
  "teams": [
    "image_generation"
  ],
  "contract": {
    "major": 1,
    "minMinor": 0
  },
  "entry": "app.js",
  "id": "2afe403526fc7a54832b9fbdf173d9593f1c40f8552a29c8593f178341593b38",
  "files": {
    "app.css": "089788a45ed0cde27e63dc25ee8b5434c67c449b1f1a47ae9a6e37638d0a531e",
    "app.js": "50e92258ca004a1492e4053bb6dc37da66e3e652fe9993f2af66a743f40c51fb",
    "kit/contract.js": "d65cddbd0ba6a0469230c5a8f067f178749794fbe58d9a2f8204d6bee27397f2",
    "view.js": "b75495122862821d5d10eda150eda834e22ac4a3e3bb8892b8ed260d0c6b05b2"
  }
}
`;
/** The same with a `stageStandIn`, the shape of Image Generation's. */
const FIXTURE_WITH_STAGE_ONLY = `{
  "slug": "fixture",
  "version": "0.1.0",
  "title": "Fixture",
  "summary": "A fixture.",
  "teams": [
    "image_generation"
  ],
  "contract": {
    "major": 1,
    "minMinor": 0
  },
  "entry": "app.js",
  "stage": {
    "module": "suite_app_stage",
    "as": "image_generation"
  },
  "id": "2afe403526fc7a54832b9fbdf173d9593f1c40f8552a29c8593f178341593b38",
  "files": {
    "app.css": "089788a45ed0cde27e63dc25ee8b5434c67c449b1f1a47ae9a6e37638d0a531e",
    "app.js": "50e92258ca004a1492e4053bb6dc37da66e3e652fe9993f2af66a743f40c51fb",
    "kit/contract.js": "d65cddbd0ba6a0469230c5a8f067f178749794fbe58d9a2f8204d6bee27397f2",
    "view.js": "b75495122862821d5d10eda150eda834e22ac4a3e3bb8892b8ed260d0c6b05b2"
  }
}
`;

function bundleJsonText(): string {
  return readFileSync(join(root, 'dist/apps/fixture/bundle.json'), 'utf8');
}

describe("bundle.json's api (chat P2 T5d, R209)", () => {
  it('writes api: true between stage and id when the manifest has an api and a stageStandIn', () => {
    put('modules/app_fixture/module.json', JSON.stringify(manifestWith({ api: API, stageStandIn: STAND_IN })));
    const [record] = bundleApps(folders());
    expect(record?.api).toBe(true);
    const text = bundleJsonText();
    expect(JSON.parse(text)).toEqual(record);
    expect(Object.keys(JSON.parse(text) as object)).toEqual([
      'slug',
      'version',
      'title',
      'summary',
      'teams',
      'contract',
      'entry',
      'stage',
      'api',
      'id',
      'files',
    ]);
    expect(text).toContain('\n  },\n  "api": true,\n  "id": "');
  });

  it('writes api: true between entry and id when the manifest has an api and no stageStandIn', () => {
    put('modules/app_fixture/module.json', JSON.stringify(manifestWith({ api: API })));
    const [record] = bundleApps(folders());
    expect(record?.api).toBe(true);
    expect(Object.keys(JSON.parse(bundleJsonText()) as object)).toEqual([
      'slug',
      'version',
      'title',
      'summary',
      'teams',
      'contract',
      'entry',
      'api',
      'id',
      'files',
    ]);
    expect(bundleJsonText()).toContain('\n  "entry": "app.js",\n  "api": true,\n  "id": "');
  });

  it('writes nothing when the manifest has no api: the bundle.json is byte for byte what it was', () => {
    bundleApps(folders());
    expect(bundleJsonText()).toBe(FIXTURE_WITHOUT_API);
    put('modules/app_fixture/module.json', JSON.stringify(manifestWith({ stageStandIn: STAND_IN })));
    bundleApps(folders());
    expect(bundleJsonText()).toBe(FIXTURE_WITH_STAGE_ONLY);
  });

  it('keeps the api out of the bundle id, as the stage is: the same ui/ gives the same id and files', () => {
    const [plain] = bundleApps(folders());
    put('modules/app_fixture/module.json', JSON.stringify(manifestWith({ api: API })));
    const [withApi] = bundleApps(folders());
    put('modules/app_fixture/module.json', JSON.stringify(manifestWith({ api: API, stageStandIn: STAND_IN })));
    const [withBoth] = bundleApps(folders());
    expect(withApi?.id).toBe(plain?.id);
    expect(withBoth?.id).toBe(plain?.id);
    expect(withApi?.files).toEqual(plain?.files);
    expect(withBoth?.files).toEqual(plain?.files);
  });

  it.each([{ api: null }, { api: false }, { api: true }, { api: 0 }, { api: 'chat' }, { api: [] }])(
    'refuses $api, which is no api declaration, rather than write api: true for it',
    ({ api }) => {
      put('modules/app_fixture/module.json', JSON.stringify(manifestWith({ api })));
      expect(() => bundleApps(folders())).toThrow(`${MANIFEST_FILE()}: application.api: must be an object`);
    },
  );
});

describe("the daemon's loader reads the bundler's own bundle.json (chat R25)", () => {
  it('serves the application whole: the facts and the stage beside the fields it reads leave it intact', async () => {
    put(
      'modules/app_fixture/module.json',
      JSON.stringify({
        ...manifestWith({ stageStandIn: STAND_IN }),
        licence: { id: 'Apache-2.0', url: 'https://www.apache.org/licenses/LICENSE-2.0.txt', read: '2026-12-03' },
        files: { 'src/app.ts': 'a'.repeat(64) },
      }),
    );
    const [record] = bundleApps(folders());
    expect(record?.stage).toEqual(STAND_IN);
    const logger = new RecordingLogger();
    const [loaded, ...others] = (await AppsServer.load({ folders: appsFolders(root), logger })).list();
    expect(others).toEqual([]);
    expect(loaded).toMatchObject({ bundle: record?.id, intact: true, version: '0.1.0' });
    expect(loaded?.application.stageStandIn).toEqual(STAND_IN);
    expect(logger.events('error')).toEqual([]);
  });

  it('serves an application with an api whole: api: true beside the fields it reads leaves it intact (R209)', async () => {
    put(
      'modules/app_fixture/module.json',
      JSON.stringify({
        ...manifestWith({ api: API, stageStandIn: STAND_IN }),
        licence: { id: 'Apache-2.0', url: 'https://www.apache.org/licenses/LICENSE-2.0.txt', read: '2026-12-03' },
        files: { 'src/app.ts': 'a'.repeat(64) },
      }),
    );
    const [record] = bundleApps(folders());
    expect(record?.api).toBe(true);
    const logger = new RecordingLogger();
    const [loaded, ...others] = (await AppsServer.load({ folders: appsFolders(root), logger })).list();
    expect(others).toEqual([]);
    expect(loaded).toMatchObject({ bundle: record?.id, intact: true, version: '0.1.0' });
    expect(loaded?.application.api).toEqual(API);
    expect(logger.events('error')).toEqual([]);
  });
});

describe('specifiers', () => {
  it('reads static imports, re-exports, side-effect imports and literal dynamic imports, multi-line ones too', () => {
    const text = [
      "import { a } from './a.js';",
      'import {',
      '  b,',
      '  c,',
      "} from '../b.js';",
      'export { d } from "./d.js";',
      "export * from './e.js';",
      "import './f.css.js';",
      'export const g = 1;',
      "const h = await import('./h.js');",
      "const notOne = 'from \\'./x.js\\'';",
    ].join('\n');
    expect(specifiers(text)).toEqual(['./a.js', '../b.js', './d.js', './e.js', './f.css.js', './h.js']);
  });
});
