// A40 (docs/plans/applications.md, Version 1, R55): the applications' bundler over a fixture tree in a temporary
// folder — deterministic bundle ids, bundle.json's files the sha256 of each file written, the kit import rewritten,
// a specifier leaving ui/, a file of another kind and a bundle over 2 MB each refused naming what failed, and the
// shell's modules found by walking its imports.

import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { BUNDLE_MAX_BYTES, bundleApps, bundleId, specifiers } from '../../tools/apps/bundle.mjs';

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
      { slug: 'fixture', version: '0.1.0', contract: { major: 1, minMinor: 0 }, entry: 'app.js', id, files },
    ]);
    expect(JSON.parse(bundleJson)).toEqual(first[0]);
    expect(Object.keys(JSON.parse(bundleJson) as object)).toEqual([
      'slug',
      'version',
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
