// A test application's bundle on request (docs/plans/chat.md, chat P2 T5c; R69, R99, R138 (4), R180): the bundler makes
// the bundle of one folder of tests/fixtures/apps/ into dist-fixtures/apps/<slug>/, a folder outside dist/ that git
// ignores and no release holds, asked for by a script of its own (`npm run build:fixture-app -- <folder>`) and never by
// `npm run build`. The three things that must hold, each with its test: nothing of a test application reaches dist/,
// the build's compiled pages or a release, whichever of the two builds ran first, on a synthetic tree and on a copy of
// the real one built with the real compiler; the same source gives the same bundle id, from any folder; and a bundle is
// held to the rules of every bundle (one kit prefix, no other specifier leaving ui/, 2 MB). The release's own check of
// a finished tarball is in tests/unit/release-checks.test.ts and the placement on a stage server in
// tests/unit/place-test-app-tree.test.ts.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';

import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  BUNDLE_MAX_BYTES,
  bundleApps,
  bundleCommand,
  bundleFixture,
  bundleId,
  fixtureApps,
  specifiers,
} from '../../tools/apps/bundle.mjs';
import { byCodeUnit } from '../../src/shared/order.js';
import { ENTRIES } from '../../tools/release/checks.mjs';

const REPO = resolve(import.meta.dirname, '..', '..');
const TSC = join(REPO, 'node_modules', 'typescript', 'bin', 'tsc');
/** The compiler runs over a small program: a few seconds, bounded far above that. */
const TOOL_BOUND_MS = 120_000;
/** A filler byte, an ASCII space. */
const SPACE = 0x20;
/** The indent of the JSON the bundler writes. */
const INDENT = 2;
/** The page contract's minor a test application with an API names: Counter's (the API arrived with 1.5). */
const CONTRACT_MINOR = 5;
/** The steps of the fixtures' script: clear its folder, compile, bundle. */
const FIXTURE_SCRIPT_STEPS = 3;
/** Fewer than the Dockerfiles of the images and the harness's images, of which there are more than this many. */
const FEWEST_DOCKERFILES = 5;

const sha = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex');
const text = (path: string): string => readFileSync(join(REPO, path), 'utf8');
const json = (path: string): Record<string, unknown> => JSON.parse(text(path)) as Record<string, unknown>;
/** Whether `body` holds any of `words`. */
const names = (body: string, words: readonly string[]): boolean => words.some((word) => body.includes(word));

const made: string[] = [];
afterEach(() => {
  made.splice(0).forEach((dir) => {
    rmSync(dir, { recursive: true, force: true });
  });
});

function temp(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `asha-fixture-bundle-${label}-`));
  made.push(dir);
  return dir;
}

/** Every file under `dir`: its path from there, `/` between the parts, and its sha256; none when `dir` is not there. */
function snapshot(dir: string): Record<string, string> {
  if (!existsSync(dir)) return {};
  return Object.fromEntries(
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((each) => each.isFile())
      .map((each): [string, string] => {
        const file = join(each.parentPath, each.name);
        return [relative(dir, file).split(sep).join('/'), sha(readFileSync(file))];
      }),
  );
}

/** The bundle.json an application of the tree holds. */
function recordAt(dir: string, folder: string, slug: string): { id: string; files: Record<string, string> } {
  return JSON.parse(readFileSync(join(dir, folder, slug, 'bundle.json'), 'utf8')) as {
    id: string;
    files: Record<string, string>;
  };
}

/** The default build's bundling step over the tree at `dir`, as `npm run build`'s last step is. */
function bundleDefault(dir: string): void {
  bundleApps({ root: dir, buildDir: join(dir, 'dist', 'apps-build'), outDir: join(dir, 'dist', 'apps') });
}

// ---------------------------------------------------------------------------------------------------------------------
// A synthetic tree: one application of the build, one test application, and what the compiler would have made of both.

let root: string;

function put(path: string, body: string | Buffer): void {
  const file = join(root, ...path.split('/'));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, body);
}

const MODULE_MANIFEST = {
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

/** A test application with an API, as Counter is: its page sits five folders below the root. */
const PROBE_MANIFEST = {
  id: 'app_suite_probe',
  kind: 'Application',
  version: '0.2.0',
  application: {
    slug: 'probe',
    title: 'Probe',
    summary: 'Test only: a probe.',
    entry: 'app.js',
    teams: ['suite_probe'],
    contract: { major: 1, minMinor: CONTRACT_MINOR },
    api: { member: 'probe', major: 1 },
  },
  files: {},
};

const KIT_JS = 'export const CONTRACT = { major: 1, minor: 5 };\n';
const CSS = '.asha-app { color: #eef3ff; }\n';
/** The test application's own stylesheet: not the application's, so that a copy of it in dist/ is its page and nothing else. */
const PROBE_CSS = '.asha-probe { color: #101820; }\n';
const MODULE_APP_JS =
  "import { CONTRACT } from '../../../src/app-kit/contract.js';\nexport const mount = () => CONTRACT;\n";
const PROBE_APP_JS =
  "import { CONTRACT } from '../../../../../src/app-kit/contract.js';\nexport const mount = () => [CONTRACT, 'probe'];\n";
const PROBE_APP_REWRITTEN =
  "import { CONTRACT } from './kit/contract.js';\nexport const mount = () => [CONTRACT, 'probe'];\n";
const PROBE_COMPILED = 'dist-fixtures/build/tests/fixtures/apps/probe/src';

function tree(): void {
  // The default build: an application of modules/, compiled into dist/apps-build/, and the shell it is served by.
  put('modules/app_fixture/module.json', JSON.stringify(MODULE_MANIFEST));
  put('modules/app_fixture/static/app.css', CSS);
  put('dist/apps-build/modules/app_fixture/src/app.js', MODULE_APP_JS);
  put('dist/apps-build/src/app-kit/contract.js', KIT_JS);
  put('dist/apps-build/src/app-shell/shell.js', 'export {};\n');
  // The fixtures' build: a test application, compiled with the kit into dist-fixtures/build/.
  put('tests/fixtures/apps/probe/module.json', JSON.stringify(PROBE_MANIFEST));
  put('tests/fixtures/apps/probe/static/app.css', PROBE_CSS);
  put(`${PROBE_COMPILED}/app.js`, PROBE_APP_JS);
  put('dist-fixtures/build/src/app-kit/contract.js', KIT_JS);
}

beforeEach(() => {
  root = temp('tree');
  tree();
});

const USAGE = 'usage: bundle.mts [--fixture <a folder of tests/fixtures/apps>]';

describe("a test application's bundle on request (chat P2 T5c, R180)", () => {
  it('writes dist-fixtures/apps/<slug>/ui/ and bundle.json in the newer form, the kit import of its five-folder path become ./kit/', () => {
    const record = bundleFixture(root, 'probe');
    const files = { 'app.css': sha(PROBE_CSS), 'app.js': sha(PROBE_APP_REWRITTEN), 'kit/contract.js': sha(KIT_JS) };
    expect(record).toEqual({
      slug: 'probe',
      version: '0.2.0',
      title: 'Probe',
      summary: 'Test only: a probe.',
      teams: ['suite_probe'],
      contract: { major: 1, minMinor: CONTRACT_MINOR },
      entry: 'app.js',
      api: true,
      id: bundleId(files),
      files,
    });
    const written = readFileSync(join(root, 'dist-fixtures/apps/probe/bundle.json'), 'utf8');
    expect(written).toBe(`${JSON.stringify(record, null, INDENT)}\n`);
    expect(Object.keys(JSON.parse(written) as object)).toEqual([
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
    expect(snapshot(join(root, 'dist-fixtures/apps/probe/ui'))).toEqual(files);
    expect(readFileSync(join(root, 'dist-fixtures/apps/probe/ui/app.js'), 'utf8')).toBe(PROBE_APP_REWRITTEN);
  });

  it('leaves the folder holding the one application asked for: an earlier request is gone, and nothing else is written', () => {
    put('dist-fixtures/apps/earlier/bundle.json', '{}');
    put('dist-fixtures/apps/probe/ui/stale.js', 'x');
    bundleFixture(root, 'probe');
    expect(readdirSync(join(root, 'dist-fixtures/apps'))).toEqual(['probe']);
    expect(existsSync(join(root, 'dist-fixtures/apps/probe/ui/stale.js'))).toBe(false);
    expect(readdirSync(join(root, 'dist-fixtures/apps/probe')).sort(byCodeUnit)).toEqual(['bundle.json', 'ui']);
  });

  it('gives the same bytes and the same bundle id twice, and from a tree of another name (the same source, the same id)', () => {
    const first = bundleFixture(root, 'probe');
    const bytes = snapshot(join(root, 'dist-fixtures/apps'));
    expect(bundleFixture(root, 'probe')).toEqual(first);
    expect(snapshot(join(root, 'dist-fixtures/apps'))).toEqual(bytes);
    const elsewhere = temp('elsewhere');
    cpSync(root, elsewhere, { recursive: true });
    rmSync(join(elsewhere, 'dist-fixtures', 'apps'), { recursive: true });
    expect(bundleFixture(elsewhere, 'probe')).toEqual(first);
    expect(snapshot(join(elsewhere, 'dist-fixtures/apps'))).toEqual(bytes);
  });

  it.each(['app_fixture', 'fixture', '..', '../probe', 'probe/..', '', 'stray.ts', 'no-manifest', 'Probe'])(
    'takes the name of a folder of tests/fixtures/apps and no other: %j is refused, naming those there are, and nothing is written',
    (name) => {
      put('tests/fixtures/apps/stray.ts', 'export {};\n');
      put('tests/fixtures/apps/no-manifest/src/app.ts', 'export {};\n');
      expect(() => bundleFixture(root, name)).toThrow(
        `no test application named ${name}: there are probe under tests/fixtures/apps`,
      );
      expect(existsSync(join(root, 'dist-fixtures/apps'))).toBe(false);
    },
  );

  it.each([['no-such-folder'], ['..'], ['']])(
    'keeps the bundle of an earlier request when the name asked for is no test application (%j): the bundle folder is cleared only once the name is known',
    (name) => {
      bundleFixture(root, 'probe');
      const earlier = snapshot(join(root, 'dist-fixtures/apps'));
      expect(Object.keys(earlier)).toContain('probe/bundle.json');
      expect(() => bundleFixture(root, name)).toThrow('no test application named');
      expect(() => bundleCommand(['--fixture'], root)).toThrow(USAGE);
      expect(snapshot(join(root, 'dist-fixtures/apps'))).toEqual(earlier);
    },
  );

  it('lists the test applications by folder, slug, module id and teams, and none when the tree has no tests/fixtures/apps', () => {
    put('tests/fixtures/apps/other/module.json', JSON.stringify({ ...PROBE_MANIFEST, id: 'app_suite_other' }));
    expect(fixtureApps(root)).toEqual([
      { folder: 'other', slug: 'probe', id: 'app_suite_other', teams: ['suite_probe'] },
      { folder: 'probe', slug: 'probe', id: 'app_suite_probe', teams: ['suite_probe'] },
    ]);
    expect(fixtureApps(temp('empty'))).toEqual([]);
  });

  it('refuses the kit import of a module in a test application, and the test application import in a module: each place has its one prefix', () => {
    put(`${PROBE_COMPILED}/app.js`, MODULE_APP_JS);
    expect(() => bundleFixture(root, 'probe')).toThrow(
      `the application probe's file ui/app.js imports "../../../src/app-kit/contract.js", which names no file of its bundle (only ../../../../../src/app-kit/ is rewritten, to ./kit/)`,
    );
    put('dist/apps-build/modules/app_fixture/src/app.js', PROBE_APP_JS);
    expect(() => {
      bundleDefault(root);
    }).toThrow(
      `the application fixture's file ui/app.js imports "../../../../../src/app-kit/contract.js", which names no file of its bundle (only ../../../src/app-kit/ is rewritten, to ./kit/)`,
    );
  });

  it('refuses any other specifier that leaves ui/, a relative one, a bare one, a dynamic one, and a file in a sub-folder, as the build does', () => {
    put(`${PROBE_COMPILED}/app.js`, "import { x } from '../../../../../src/daemon/x.js';\nexport const v = x;\n");
    expect(() => bundleFixture(root, 'probe')).toThrow(
      `the application probe's file ui/app.js imports "../../../../../src/daemon/x.js", which names no file of its bundle (only ../../../../../src/app-kit/ is rewritten, to ./kit/)`,
    );
    put(`${PROBE_COMPILED}/app.js`, "import 'lodash';\nexport const v = 1;\n");
    expect(() => bundleFixture(root, 'probe')).toThrow(`the application probe's file ui/app.js imports "lodash"`);
    put(`${PROBE_COMPILED}/app.js`, "export const v = () => import('../x.js');\n");
    expect(() => bundleFixture(root, 'probe')).toThrow(`the application probe's file ui/app.js imports "../x.js"`);
    put(`${PROBE_COMPILED}/app.js`, PROBE_APP_JS);
    put(`${PROBE_COMPILED}/sub/x.js`, 'export {};\n');
    expect(() => bundleFixture(root, 'probe')).toThrow(
      "the application probe's compiled file src/sub/x.js is in a sub-folder; a module's src/ is one level, so its kit import is ../../../../../src/app-kit/",
    );
  });

  it('takes a bundle of exactly 2 MB, refuses 2 MB and one byte, and refuses a file that is not .js, .css or .svg', () => {
    const others = [PROBE_APP_JS, KIT_JS, PROBE_CSS].reduce((sum, each) => sum + Buffer.byteLength(each), 0);
    const saved = Buffer.byteLength(PROBE_APP_JS) - Buffer.byteLength(PROBE_APP_REWRITTEN);
    const fill = BUNDLE_MAX_BYTES - others + saved;
    put('tests/fixtures/apps/probe/static/big.svg', Buffer.alloc(fill, SPACE));
    expect(bundleFixture(root, 'probe').files['big.svg']).toBe(sha(Buffer.alloc(fill, SPACE)));
    put('tests/fixtures/apps/probe/static/big.svg', Buffer.alloc(fill + 1, SPACE));
    expect(() => bundleFixture(root, 'probe')).toThrow(
      `the application probe's bundle holds ${String(BUNDLE_MAX_BYTES + 1)} bytes, over ${String(BUNDLE_MAX_BYTES)} (2 MB)`,
    );
    put('tests/fixtures/apps/probe/static/big.svg', 'x');
    put('tests/fixtures/apps/probe/static/page.html', '<p>x</p>');
    expect(() => bundleFixture(root, 'probe')).toThrow(
      "the application probe's file static/page.html is not one of .js, .css, .svg",
    );
  });

  // The review of T5c, P1: a kit import in double quotes was left as it was (and refused by the specifier check) with no test
  // to say so. TypeScript keeps the quotes a source has, so a page may carry either.
  it('rewrites the kit import in either quote, in a test application and in a module', () => {
    put(`${PROBE_COMPILED}/app.js`, PROBE_APP_JS.replaceAll("'", '"'));
    bundleFixture(root, 'probe');
    expect(readFileSync(join(root, 'dist-fixtures/apps/probe/ui/app.js'), 'utf8')).toBe(
      PROBE_APP_REWRITTEN.replaceAll("'", '"'),
    );
    put('dist/apps-build/modules/app_fixture/src/app.js', MODULE_APP_JS.replaceAll("'", '"'));
    bundleDefault(root);
    expect(readFileSync(join(root, 'dist/apps/fixture/ui/app.js'), 'utf8')).toBe(
      'import { CONTRACT } from "./kit/contract.js";\nexport const mount = () => CONTRACT;\n',
    );
  });

  it('is asked for by `bundle.mts --fixture <folder>` and says what it made', () => {
    const line = bundleCommand(['--fixture', 'probe'], root);
    expect(line).toBe(
      `fixture probe 0.2.0: bundle ${recordAt(root, 'dist-fixtures/apps', 'probe').id} in dist-fixtures/apps/probe\n`,
    );
  });

  it.each([['--fixture'], ['probe'], ['--fixture', 'probe', 'extra'], ['--fixtures', 'probe'], ['']])(
    'refuses the words %j with its usage, and writes nothing',
    (...words) => {
      expect(() => bundleCommand(words, root)).toThrow(USAGE);
      expect(existsSync(join(root, 'dist-fixtures/apps'))).toBe(false);
      expect(existsSync(join(root, 'dist/apps'))).toBe(false);
    },
  );

  it('builds the applications of modules/ when it is given no words, as before, and never a test application', () => {
    const line = bundleCommand([], root);
    expect(line).toBe(`app fixture 0.1.0: bundle ${recordAt(root, 'dist/apps', 'fixture').id}\n`);
    expect(readdirSync(join(root, 'dist/apps')).sort(byCodeUnit)).toEqual(['fixture', 'shell.json']);
    expect(existsSync(join(root, 'dist-fixtures/apps'))).toBe(false);
  });
});

describe('nothing of a test application reaches dist/, in either order of the two builds (R69, R99)', () => {
  it('leaves dist/ byte for byte what the default build made and dist-fixtures/ what the request made, whichever ran first', () => {
    const fixtureFirst = temp('fixture-first');
    cpSync(root, fixtureFirst, { recursive: true });

    bundleDefault(root);
    const defaultAlone = snapshot(join(root, 'dist'));
    expect(readdirSync(join(root, 'dist/apps')).sort(byCodeUnit)).toEqual(['fixture', 'shell.json']);
    bundleFixture(root, 'probe');

    bundleFixture(fixtureFirst, 'probe');
    const requestAlone = snapshot(join(fixtureFirst, 'dist-fixtures'));
    bundleDefault(fixtureFirst);

    expect(snapshot(join(root, 'dist'))).toEqual(defaultAlone);
    expect(snapshot(join(fixtureFirst, 'dist'))).toEqual(defaultAlone);
    expect(snapshot(join(root, 'dist-fixtures'))).toEqual(requestAlone);
    expect(snapshot(join(fixtureFirst, 'dist-fixtures'))).toEqual(requestAlone);
  });

  // The review of T5c, P19: the tests compared one build with another, so a change in how the default build writes its own
  // files (here shell.json, unindented) passed them. These bytes are what the build wrote before this change, pinned.
  it("writes the default build's own files as it always has: shell.json and bundle.json with two-space indents and a final newline", () => {
    bundleDefault(root);
    expect(readFileSync(join(root, 'dist/apps/shell.json'), 'utf8')).toBe(
      '{\n  "modules": [\n    "src/app-shell/shell.js"\n  ]\n}\n',
    );
    const written = readFileSync(join(root, 'dist/apps/fixture/bundle.json'), 'utf8');
    expect(written).toBe(`${JSON.stringify(JSON.parse(written), null, INDENT)}\n`);
    expect(Object.keys(JSON.parse(written) as object)).toEqual([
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
  });

  it('holds no file of the test application in dist/: no path of its name, none of its page, none that names it', () => {
    bundleFixture(root, 'probe');
    bundleDefault(root);
    const dist = snapshot(join(root, 'dist'));
    const own = Object.entries(snapshot(join(root, 'dist-fixtures', 'apps', 'probe', 'ui'))).filter(
      ([path]) => !path.startsWith('kit/'),
    );
    expect(own.map(([path]) => path)).toEqual(['app.css', 'app.js']);
    expect(Object.keys(dist).filter((path) => names(path, ['probe', 'tests/fixtures', 'dist-fixtures']))).toEqual([]);
    own.forEach(([path, hash]) => {
      expect(Object.values(dist), path).not.toContain(hash);
    });
    Object.keys(dist).forEach((path) => {
      expect(names(readFileSync(join(root, 'dist', path), 'utf8'), ['app_suite_probe', 'suite_probe']), path).toBe(
        false,
      );
    });
  });
});

interface Project {
  readonly include?: readonly string[];
  readonly compilerOptions: { readonly outDir?: string };
}

describe('a test application takes no name of a shipped one (the review of T5c, M-2; R248)', () => {
  // The release refuses the paths a test application's names make; a shipped application with one of them would stop
  // every release with a message that blames a test application, so the clash is found here, the day it is made.
  const entries = (dir: string): string[] => readdirSync(join(REPO, dir)).sort(byCodeUnit);
  const applicationOf = (folder: string): { slug: string } =>
    (json(`modules/${folder}/module.json`)['application'] ?? {}) as { slug: string };

  // R248: the website keys what Prod leaves out by slug (`only: 'beta'`), so a shipped application taking a test application's
  // slug would either publish the test page or hide the shipped one. The prefix makes that structural, as the ids, teams and
  // images already carry it: a test application's slug begins `suite-` and a shipped one's never does.
  it('has slugs that begin suite-, and no application of modules/ has one that does', () => {
    const tests = fixtureApps(REPO);
    expect(tests.length).toBeGreaterThan(1);
    expect(tests.map((each) => each.slug).filter((slug) => !slug.startsWith('suite-'))).toEqual([]);
    const shipped = entries('modules')
      .filter((folder) => folder.startsWith('app_'))
      .map((folder) => applicationOf(folder).slug);
    expect(shipped.length).toBeGreaterThan(0);
    expect(shipped.filter((slug) => slug.startsWith('suite-'))).toEqual([]);
  });

  it('shares no slug with an application of modules/, no module id with a folder of modules/ and no team with a folder of teams/', () => {
    const tests = fixtureApps(REPO);
    expect(tests.length).toBeGreaterThan(1);
    const shippedSlugs = entries('modules')
      .filter((folder) => folder.startsWith('app_'))
      .map((folder) => applicationOf(folder).slug);
    expect(shippedSlugs.length).toBeGreaterThan(0);
    expect(tests.map((each) => each.slug).filter((slug) => shippedSlugs.includes(slug))).toEqual([]);
    expect(tests.map((each) => each.id).filter((id) => entries('modules').includes(id))).toEqual([]);
    expect(tests.flatMap((each) => each.teams).filter((team) => entries('teams').includes(team))).toEqual([]);
  });
});

describe('the configuration keeps a test application out of the build, and the folder out of git and the release', () => {
  const scripts = (): Record<string, string> => json('package.json')['scripts'] as Record<string, string>;
  /** A tsconfig, which holds comments: read as the compiler reads it. */
  const project = (path: string): Project =>
    ts.readConfigFile(join(REPO, path), (file) => ts.sys.readFile(file)).config as Project;

  it('compiles the test applications with a project of their own into dist-fixtures/build; the build compiles none of them', () => {
    const own = project('tsconfig.apps-fixtures.json');
    expect(own.compilerOptions.outDir).toBe('dist-fixtures/build');
    expect(own.include).toEqual(['src/app-kit/**/*.ts', 'tests/fixtures/apps/*/src/**/*.ts']);
    ['tsconfig.build.json', 'tsconfig.portal.json', 'tsconfig.apps.json'].forEach((path) => {
      const { include = [], compilerOptions } = project(path);
      const outDir = compilerOptions.outDir ?? 'dist';
      expect(
        include.filter((glob) => names(glob, ['tests', 'fixtures'])),
        path,
      ).toEqual([]);
      expect(outDir === 'dist' || outDir.startsWith('dist/'), path).toBe(true);
    });
  });

  it('is built by a script of its own that clears only its own compiled pages, and `npm run build` never runs it', () => {
    const own = scripts()['build:fixture-app'] ?? '';
    const steps = own.split(' && ');
    // The bundle folder is cleared by the bundler, once the name is known to be a test application's (the review of T5c, M-3).
    expect(steps[0]).toBe('rm -rf dist-fixtures/build');
    expect(steps[1]).toBe('tsc -p tsconfig.apps-fixtures.json');
    expect(own.endsWith(' tools/apps/bundle.mts --fixture')).toBe(true);
    expect(steps).toHaveLength(FIXTURE_SCRIPT_STEPS);
    const build = scripts()['build'] ?? '';
    expect(build.startsWith('rm -rf dist && ')).toBe(true);
    expect(build).not.toContain('fixture');
    expect(build).toContain('tsc -p tsconfig.apps.json');
    expect(scripts()['typecheck']).toContain('-p tsconfig.apps-fixtures.json');
  });

  it('is ignored by git, left to the linter, and no entry of a release', () => {
    const ignores = text('.gitignore').split('\n');
    expect(ignores).toContain('dist-fixtures/');
    expect(ignores.filter((line) => line.startsWith('!') && line.includes('dist-fixtures'))).toEqual([]);
    expect(text('eslint.config.mjs')).toContain("'dist-fixtures/**'");
    expect((ENTRIES as readonly string[]).filter((entry) => entry.includes('fixtures'))).toEqual([]);
  });

  it('is held out of every image a release ships: no Dockerfile copies a bundle folder', () => {
    const dockerfiles = (dir: string): string[] =>
      readdirSync(join(REPO, dir), { recursive: true, withFileTypes: true })
        .filter((each) => each.isFile() && each.name === 'Dockerfile')
        .map((each) => relative(REPO, join(each.parentPath, each.name)));
    const found = [...dockerfiles('images'), ...dockerfiles('harness-images')];
    expect(found.length).toBeGreaterThan(FEWEST_DOCKERFILES);
    found.forEach((path) => {
      expect(names(text(path), ['dist-fixtures', 'dist/apps', 'apps-build']), path).toBe(false);
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The real tree, built with the real compiler in copies of it: what `npm run build` and `npm run build:fixture-app` do.

/** A copy of what the two builds read: the sources (`package.json` says they are modules), the applications, the test applications and the two projects. */
function mirror(label: string): string {
  const dir = temp(label);
  ['package.json', 'src', 'tsconfig.apps.json', 'tsconfig.apps-fixtures.json', 'tests/fixtures/apps'].forEach(
    (path) => {
      cpSync(join(REPO, path), join(dir, path), { recursive: true });
    },
  );
  readdirSync(join(REPO, 'modules'))
    .filter((each) => each.startsWith('app_'))
    .forEach((name) => {
      cpSync(join(REPO, 'modules', name), join(dir, 'modules', name), { recursive: true });
    });
  return dir;
}

function compile(dir: string, project: string): void {
  const run = spawnSync(process.execPath, [TSC, '-p', join(dir, project)], {
    cwd: dir,
    encoding: 'utf8',
    timeout: TOOL_BOUND_MS,
  });
  expect(`${run.stdout}${run.stderr}`.trim(), project).toBe('');
  expect(run.status, project).toBe(0);
}

/** `npm run build`'s steps for the applications: dist/ cleared, the pages compiled, the bundles assembled. */
function buildDefault(dir: string): string {
  rmSync(join(dir, 'dist'), { recursive: true, force: true });
  compile(dir, 'tsconfig.apps.json');
  return bundleCommand([], dir);
}

/**
 * `npm run build:fixture-app -- <names>`: the script of package.json followed step by step as it is written there, so that
 * a change of its steps is a change of what these tests build: a `rm -rf`, the real compiler for a `tsc -p`, and the
 * bundler's command line for the step that runs tools/apps/bundle.mts, given `names` as npm gives them. Returns its line.
 */
function buildFixture(dir: string, ...names: string[]): string {
  const script = (json('package.json')['scripts'] as Record<string, string>)['build:fixture-app'] ?? '';
  let said = '';
  script.split(' && ').forEach((step) => {
    const words = step.split(' ');
    if (step.startsWith('rm -rf ')) {
      words.slice(2).forEach((path) => {
        rmSync(join(dir, path), { recursive: true, force: true });
      });
    } else if (step.startsWith('tsc -p ')) {
      compile(dir, words[2] ?? '');
    } else if (step.includes(' tools/apps/bundle.mts ')) {
      said = bundleCommand([...words.slice(words.indexOf('tools/apps/bundle.mts') + 1), ...names], dir);
    } else {
      throw new Error(`the script's step ${step} is not one these tests know how to follow`);
    }
  });
  return said;
}

describe('the real tree: Counter and the default build, built with the real compiler', () => {
  it(
    "makes Counter's bundle from its manifest: the newer bundle.json with api, a page with no import, the same id from two folders",
    { timeout: TOOL_BOUND_MS },
    () => {
      const manifest = json('tests/fixtures/apps/counter/module.json');
      const application = manifest['application'] as { teams: string[]; summary: string; contract: object };
      const one = mirror('one');
      const two = mirror('two-elsewhere');
      const line = buildFixture(one, 'counter');
      expect(buildFixture(two, 'counter')).toBe(line);
      const bundle = join(one, 'dist-fixtures', 'apps', 'suite-counter');
      const written = readFileSync(join(bundle, 'bundle.json'), 'utf8');
      expect(readFileSync(join(two, 'dist-fixtures', 'apps', 'suite-counter', 'bundle.json'), 'utf8')).toBe(written);
      expect(snapshot(join(two, 'dist-fixtures', 'apps'))).toEqual(snapshot(join(one, 'dist-fixtures', 'apps')));
      const record = recordAt(one, 'dist-fixtures/apps', 'suite-counter');
      expect(Object.keys(record)).toEqual([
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
      expect(record).toMatchObject({
        slug: 'suite-counter',
        version: manifest['version'],
        title: 'Counter',
        summary: application.summary,
        teams: application.teams,
        contract: application.contract,
        entry: 'app.js',
        api: true,
      });
      expect(record.id).toBe(bundleId(record.files));
      expect(line).toBe(
        `fixture suite-counter ${String(manifest['version'])}: bundle ${record.id} in dist-fixtures/apps/suite-counter\n`,
      );
      expect(Object.keys(record.files)).toEqual(expect.arrayContaining(['app.css', 'app.js', 'kit/contract.js']));
      expect(snapshot(join(bundle, 'ui'))).toEqual(record.files);
      // Counter's page imports types alone, which the compiler erases: no kit import is left to rewrite.
      expect(specifiers(readFileSync(join(bundle, 'ui', 'app.js'), 'utf8'))).toEqual([]);
      expect(readdirSync(join(one, 'dist-fixtures')).sort(byCodeUnit)).toEqual(['apps', 'build']);
      expect(existsSync(join(one, 'dist'))).toBe(false);
    },
  );

  it(
    'a request for a name that is no test application, or for none, leaves the bundle of the earlier request as it was, whole',
    { timeout: TOOL_BOUND_MS },
    () => {
      const dir = mirror('refused');
      buildFixture(dir, 'counter');
      const earlier = snapshot(join(dir, 'dist-fixtures', 'apps'));
      expect(Object.keys(earlier)).toContain('suite-counter/bundle.json');
      const known = fixtureApps(REPO)
        .map((each) => each.folder)
        .join(', ');
      expect(() => buildFixture(dir, 'no-such-folder')).toThrow(
        `no test application named no-such-folder: there are ${known} under tests/fixtures/apps`,
      );
      expect(() => buildFixture(dir)).toThrow(USAGE);
      expect(snapshot(join(dir, 'dist-fixtures', 'apps'))).toEqual(earlier);
    },
  );

  it(
    "leaves the default build's dist/ the same whichever build runs first, and holds nothing of Counter",
    { timeout: TOOL_BOUND_MS },
    () => {
      const defaultFirst = mirror('default-first');
      const printed = buildDefault(defaultFirst);
      const defaultAlone = snapshot(join(defaultFirst, 'dist'));
      const slugs = readdirSync(join(defaultFirst, 'dist', 'apps'), { withFileTypes: true })
        .filter((each) => each.isDirectory())
        .map((each) => each.name);
      expect(slugs).toContain('image-generation');
      expect(slugs).not.toContain('suite-counter');
      expect(slugs).not.toContain('suite-notes');
      buildFixture(defaultFirst, 'counter');
      expect(snapshot(join(defaultFirst, 'dist'))).toEqual(defaultAlone);
      const requestAlone = snapshot(join(defaultFirst, 'dist-fixtures'));

      const fixtureFirst = mirror('fixture-first');
      buildFixture(fixtureFirst, 'counter');
      expect(snapshot(join(fixtureFirst, 'dist-fixtures'))).toEqual(requestAlone);
      expect(buildDefault(fixtureFirst)).toBe(printed);
      expect(snapshot(join(fixtureFirst, 'dist'))).toEqual(defaultAlone);
      expect(snapshot(join(fixtureFirst, 'dist-fixtures'))).toEqual(requestAlone);

      // And what dist/ holds does not name the test application: no path, no copy of its page, no word of its manifest.
      const counter = snapshot(join(fixtureFirst, 'dist-fixtures', 'apps', 'suite-counter', 'ui'));
      expect(Object.keys(defaultAlone).filter((path) => names(path, ['counter', 'notes', 'tests/fixtures']))).toEqual(
        [],
      );
      ['app.js', 'app.css'].forEach((path) => {
        expect(Object.values(defaultAlone), path).not.toContain(counter[path]);
      });
      Object.keys(defaultAlone).forEach((path) => {
        const body = readFileSync(join(fixtureFirst, 'dist', path), 'utf8');
        expect(names(body, ['app_suite_counter', 'suite_counter', 'suite-app-counter']), path).toBe(false);
      });
    },
  );
});
