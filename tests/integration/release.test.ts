// The release script (tools/release/pack.mts, `npm run release`) and the build's agent-packages step, run for real
// against a temporary git repository: the build, the tarball's contents, npm run's settings leaking into a child npm,
// the npm cache miss, a dev-marked lockfile entry, a stale package, the unpacked installation and a second release.
// Plan: docs/plans/archive/brew-install.md, R2, R11, R12; debt-paydown R10, R11. In the integration tier since 2026-11-04 (the
// unit-test review's R1-LAT-004): each case needs the real npm, git and tar, which a unit test would inject; the
// preconditions' refusals are unit-tested in-process in tests/unit/release.test.ts. The fixture, shared with
// tests/integration/release-tap.test.ts: tests/helpers/release-fixture.ts.

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { copyAgentPackages } from '../../src/daemon/images/index.js';
import { present } from '../../src/shared/assert-present.js';
import { byCodeUnit } from '../../src/shared/order.js';
import {
  ENTRIES,
  LEAKED_BY_NPM_RUN,
  VERSION,
  formula,
  git,
  useReleaseFixture,
  write,
} from '../helpers/release-fixture.js';

const { cache, repos, npmEnv, makeRepo, release } = useReleaseFixture();

describe('npm run release (tools/release/pack.mts)', () => {
  it("fails when the build left out the portal's compiled modules, naming what is missing (docs/plans/archive/portal.md R17)", () => {
    const repo = makeRepo();
    // A build that compiles everything but the page.
    const pkg = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')) as { scripts: { build: string } };
    pkg.scripts.build = pkg.scripts.build.replace(
      ";f.mkdirSync('dist/portal-build/src/portal',{recursive:true});f.writeFileSync('dist/portal-build/src/portal/app.js','built\\n')",
      '',
    );
    write(repo, 'package.json', `${JSON.stringify(pkg, null, 2)}\n`);
    git(repo, 'commit', '--quiet', '--all', '-m', 'no portal build');
    git(repo, 'tag', '-f', '-a', `v${VERSION}`, '-m', `v${VERSION}`);
    const result = release(repo);
    // Thrown by the check of the finished tarball, not refused (exit 1, as an uncaught Error leaves node): the build
    // ran, nothing was promoted to v<version>/ and no value printed, and the run directory stays as evidence, holding
    // the tarball alone.
    const releases = join(repo, 'build', 'release');
    const runs = readdirSync(releases);
    expect(runs).toEqual([expect.stringMatching(/^\.run-\d{8}T\d{9}Z-\d+$/)]);
    const runDir = join(releases, present(runs[0], 'the run directory'));
    expect({ status: result.status, stdout: result.stdout, run: readdirSync(runDir) }).toEqual({
      status: 1,
      stdout: '',
      run: [`asha-${VERSION}.tar.gz`],
    });
    // The rest of stderr is the build's output and the error's stack, which name this machine's paths.
    expect(result.stderr.split('\n')).toContain(
      `Error: the tarball in ${runDir} lacks the portal's dist/portal-build/src/portal/app.js`,
    );
  });

  it('builds, writes the tarball and both formulas, promotes the run directory, and prints the five values', () => {
    const repo = makeRepo();
    const commit = git(repo, 'rev-parse', 'HEAD');
    const result = release(repo);
    expect(result.stderr).not.toMatch(/^release:/m);
    expect(result.status).toBe(0);

    const out = join(repo, 'build', 'release', `v${VERSION}`);
    const tarball = join(out, `asha-${VERSION}.tar.gz`);
    const sha256 = createHash('sha256').update(readFileSync(tarball)).digest('hex');
    const url = `file://${tarball}`;
    // The public tap's formula pins the same tarball at its GitHub Release asset (oss-release R31 as amended 2026-11-27).
    const publicUrl = `https://github.com/Simply-Autonomous-AI/asha/releases/download/v${VERSION}/asha-${VERSION}.tar.gz`;
    expect(result.stdout).toBe(
      `version: ${VERSION}\ncommit: ${commit}\nsha256: ${sha256}\nurl: ${url}\npublic-url: ${publicUrl}\n`,
    );

    // The run directory was promoted: only v<version>/ remains, holding exactly the tarball, the local formula and the
    // public one at the tap repository's path.
    expect(readdirSync(join(repo, 'build', 'release'))).toEqual([`v${VERSION}`]);
    expect(readdirSync(out).sort(byCodeUnit)).toEqual([`asha-${VERSION}.tar.gz`, 'asha.rb', 'tap']);
    expect(readdirSync(join(out, 'tap'), { recursive: true }).map(String).sort(byCodeUnit)).toEqual([
      'Formula',
      'Formula/asha.rb',
    ]);

    // One top-level directory, holding exactly the entries of R2 as amended (ENTRIES), and the built code.
    const entries = execFileSync('tar', ['-tzf', tarball], { encoding: 'utf8' }).trim().split('\n');
    expect(entries.filter((entry) => !entry.startsWith(`asha-${VERSION}/`))).toEqual([]);
    const topLevel = new Set(
      entries
        .map((entry) => present(entry.split('/')[1], `${entry}: no path segment after the top directory`))
        .filter((name) => name !== ''),
    );
    expect([...topLevel].sort(byCodeUnit)).toEqual(ENTRIES);
    expect(entries).toContain(`asha-${VERSION}/dist/src/cli/main.js`);
    expect(entries).toContain(`asha-${VERSION}/images/agent/Dockerfile`);
    // Exactly the committed files and the build: ignored files in the checkout are left out.
    expect(entries.filter((entry) => !entry.endsWith('/')).sort(byCodeUnit)).toEqual(
      [
        'LICENSE',
        'README.md',
        'THIRD_PARTY_LICENSES.md',
        'asha',
        'catalogue/model.json',
        // The decision model's launcher (docs/plans/archive/decider-tool.md R3).
        'decider/launch.py',
        // What an installation stages agent images from (debt-paydown R11).
        'dist/agent-packages/node_modules/dep/index.js',
        'dist/agent-packages/node_modules/dep/package.json',
        'dist/agent-packages/node_modules/sub/lib.js',
        'dist/agent-packages/node_modules/sub/package.json',
        'dist/agent-packages/package-lock.json',
        'dist/agent-packages/package.json',
        'dist/images/agent/src/main.js',
        'dist/portal-build/src/portal/app.js',
        'dist/src/cli/main.js',
        // The engine records an installation reads (docs/plans/archive/model-builds.md R3).
        'engines/analysis-prompt.md',
        // What a shipped ladder's load reads (chat R269): its eval but results/, its rung's record and check, and the note.
        'evals/README.md',
        'evals/demo/eval.json',
        'evals/demo/results/checks/m.json',
        'evals/demo/results/m.json',
        'harness-images/module-base/Dockerfile',
        'images/agent/Dockerfile',
        // The model ladders an installation reads (docs/plans/archive/model-ladder.md, the lead's call (1) of 2026-11-26).
        'ladders/README.md',
        'ladders/demo.json',
        'modules/tavily/module.json',
        'node_modules/dep/index.js',
        'node_modules/dep/package.json',
        'node_modules/sub/lib.js',
        'node_modules/sub/package.json',
        'package-lock.json',
        'package.json',
        'portal/index.html',
        'recipes/hello.json',
        'teams/demo/team.json',
      ].map((file) => `asha-${VERSION}/${file}`),
    );

    // The packages are the registry's: not the checkout's edited file, and none of its stray files (listed above).
    const read = (file: string): string =>
      execFileSync('tar', ['-xOzf', tarball, `asha-${VERSION}/${file}`], { encoding: 'utf8' });
    expect(read('node_modules/dep/index.js')).toBe('module.exports = 1;\n');
    expect(read('node_modules/sub/lib.js')).toBe('module.exports = 2;\n');

    expect(readFileSync(join(out, 'asha.rb'), 'utf8')).toBe(formula({ url, sha256, commit }));
    expect(readFileSync(join(out, 'tap', 'Formula', 'asha.rb'), 'utf8')).toBe(
      formula({ url: publicUrl, sha256, commit }),
    );
  });

  // Debt D15: an installation stages agent images from its own node_modules and lockfile, so the release must hold
  // exactly what staging needs. Unpack it and run staging's own copy against it.
  it('unpacks to an installation that staging can copy the agent packages from', async () => {
    const repo = makeRepo();
    expect(release(repo).status).toBe(0);
    const unpacked = realpathSync(mkdtempSync(join(tmpdir(), 'asha-unpacked-')));
    repos.push(unpacked);
    execFileSync('tar', [
      '-xzf',
      join(repo, 'build', 'release', `v${VERSION}`, `asha-${VERSION}.tar.gz`),
      '-C',
      unpacked,
    ]);
    const installation = join(unpacked, `asha-${VERSION}`);
    const staged = join(unpacked, 'staged');
    // What an installation stages from (debt-paydown R11): dist/agent-packages/, shipped inside dist/.
    expect(await copyAgentPackages(join(installation, 'dist', 'agent-packages'), staged)).toEqual([
      'node_modules/dep',
      'node_modules/sub',
    ]);
    expect(readdirSync(join(staged, 'node_modules')).sort(byCodeUnit)).toEqual(['dep', 'sub']);
  });

  it("ships the lockfile's version of a package the checkout has installed at another", () => {
    const repo = makeRepo();
    write(repo, 'node_modules/sub/package.json', '{"name":"sub","version":"2.0.1"}\n');
    expect(release(repo).status).toBe(0);
    const tarball = join(repo, 'build', 'release', `v${VERSION}`, `asha-${VERSION}.tar.gz`);
    const shipped = execFileSync('tar', ['-xOzf', tarball, `asha-${VERSION}/node_modules/sub/package.json`], {
      encoding: 'utf8',
    });
    expect(shipped).toBe('{"name":"sub","version":"2.0.0"}\n');
  });

  // `npm run --silent release` (the documented command) and `npm run release --dry-run` pass npm_config_loglevel and
  // npm_config_dry_run to every npm the script starts, its build's included; the install must not inherit them
  // (adversarial review of d231ad0).
  for (const [label, extraEnv] of [
    ['', {}],
    [' under npm run --silent --dry-run', LEAKED_BY_NPM_RUN],
  ] as const) {
    it(`fails at its build, writing no release, when the npm cache lacks a locked package, naming npm ci as the fix${label}`, () => {
      const repo = makeRepo();
      const result = release(repo, cache.noSub, extraEnv);
      expect(result.status).toBe(1);
      expect(result.stdout).toBe('');
      // The build's agent-packages step refused (debt-paydown R10), so the build failed, and the release with it.
      expect(result.stderr.split('\n')).toContain(
        'build: the npm cache does not hold an intact copy of https://registry.invalid/sub/-/sub-2.0.0.tgz, which package-lock.json locks; run npm ci in the checkout, then retry',
      );
      expect(result.stderr).toMatch(/npm run build exited 1/);
      expect(existsSync(join(repo, 'build'))).toBe(false);
    });
  }

  it('releases under npm run --silent --dry-run, its agent packages from the build', () => {
    const repo = makeRepo();
    const result = release(repo, cache.full, LEAKED_BY_NPM_RUN);
    expect(result.stderr).not.toMatch(/^release:/m);
    expect(result.status).toBe(0);
    const tarball = join(repo, 'build', 'release', `v${VERSION}`, `asha-${VERSION}.tar.gz`);
    const shipped = execFileSync('tar', ['-tzf', tarball], { encoding: 'utf8' })
      .split('\n')
      .filter((entry) => entry.startsWith(`asha-${VERSION}/node_modules/`) && !entry.endsWith('/'));
    expect(shipped.toSorted(byCodeUnit)).toEqual(
      ['dep/index.js', 'dep/package.json', 'sub/lib.js', 'sub/package.json'].map(
        (file) => `asha-${VERSION}/node_modules/${file}`,
      ),
    );
  });

  it('fails at its build, writing no release, when the lockfile marks an agent package dev', () => {
    const repo = makeRepo();
    const lock = JSON.parse(readFileSync(join(repo, 'package-lock.json'), 'utf8')) as {
      packages: Record<string, { dev?: boolean }>;
    };
    present(lock.packages['node_modules/sub'], "lock.packages['node_modules/sub']").dev = true;
    write(repo, 'package-lock.json', `${JSON.stringify(lock, null, 2)}\n`);
    git(repo, 'commit', '--quiet', '-am', 'sub is dev');
    git(repo, 'tag', '-f', '-a', `v${VERSION}`, '-m', `v${VERSION}`);
    const result = release(repo);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr.split('\n')).toContain(
      'build: package-lock.json: node_modules/sub is marked dev, but an agent image needs it at run time',
    );
    expect(existsSync(join(repo, 'build'))).toBe(false);
  });

  // stageRelease's conversion of copyAgentPackages' AgentPackagesInvalid into a refusal (the cleanup review's
  // R2-SEM-126): a build whose dist/agent-packages/ holds a package at another version than the lockfile's.
  it("refuses an agent package the build left at another version than the lockfile's, removing its run directory", () => {
    const repo = makeRepo();
    write(
      repo,
      'stale-sub.js',
      'require(\'fs\').writeFileSync(\'dist/agent-packages/node_modules/sub/package.json\', \'{"name":"sub","version":"2.0.1"}\\n\');\n',
    );
    const pkg = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')) as { scripts: { build: string } };
    pkg.scripts.build = `${pkg.scripts.build} && node stale-sub.js`;
    write(repo, 'package.json', `${JSON.stringify(pkg, null, 2)}\n`);
    git(repo, 'add', '--all');
    git(repo, 'commit', '--quiet', '-m', 'the build leaves sub stale');
    git(repo, 'tag', '-f', '-a', `v${VERSION}`, '-m', `v${VERSION}`);
    const result = release(repo);
    expect({
      status: result.status,
      stdout: result.stdout,
      releases: readdirSync(join(repo, 'build', 'release')),
    }).toEqual({ status: 1, stdout: '', releases: [] });
    // The build's own output comes first on stderr; the refusal is its last line.
    expect(result.stderr.split('\n').slice(-2)).toEqual([
      'release: package-lock.json: node_modules/sub is installed at 2.0.1 but locked at 2.0.0; run npm ci',
      '',
    ]);
  });

  // docs/plans/chat.md R27, against the real git: an image with an API is released only with its document recorded as
  // `npm run api:check -- --record` leaves it, committed before the tag. The refusal comes before the build, so nothing
  // is built and nothing written.
  it('refuses an image with an API whose document is not recorded, before the build; releases it once recorded', () => {
    const repo = makeRepo();
    write(repo, 'images/counter/src/api.ts', 'export const api = {};\n');
    write(repo, 'images/counter/openapi.json', '{"openapi":"3.2.0","paths":{}}\n');
    // A test-only image with an API and no record is no reason to refuse: a release never ships it (R28).
    write(repo, 'images/suite-fixture/src/api.ts', 'export const api = {};\n');
    write(repo, 'images/suite-fixture/openapi.json', '{"openapi":"3.2.0","paths":{"/suite":{}}}\n');
    git(repo, 'add', '--all');
    git(repo, 'commit', '--quiet', '-m', 'an image with an API');
    git(repo, 'tag', '-f', '-a', `v${VERSION}`, '-m', `v${VERSION}`);

    const refused = release(repo);
    expect({ status: refused.status, stdout: refused.stdout, stderr: refused.stderr }).toEqual({
      status: 1,
      stdout: '',
      stderr: [
        "release: an image's API document is not as a release needs it (docs/plans/chat.md R27):",
        '  images/counter: images/counter/openapi.released.json is not committed',
        'run `npm run api:check -- --record`, commit what it writes, then tag that commit (docs/deployments/index.md#release)',
        '',
      ].join('\n'),
    });
    expect(existsSync(join(repo, 'build'))).toBe(false);
    expect(existsSync(join(repo, 'dist'))).toBe(false);

    // A record that differs is refused the same way.
    write(repo, 'images/counter/openapi.released.json', '{"openapi":"3.2.0","paths":{"/x":{}}}\n');
    git(repo, 'add', '--all');
    git(repo, 'commit', '--quiet', '-m', 'a stale record');
    git(repo, 'tag', '-f', '-a', `v${VERSION}`, '-m', `v${VERSION}`);
    expect(release(repo).stderr).toContain(
      '  images/counter: images/counter/openapi.released.json is not images/counter/openapi.json\n',
    );
    expect(existsSync(join(repo, 'build'))).toBe(false);

    // The record is the document, as data: key order and white space do not matter.
    write(repo, 'images/counter/openapi.released.json', '{ "paths": {}, "openapi": "3.2.0" }\n');
    git(repo, 'add', '--all');
    git(repo, 'commit', '--quiet', '-m', 'the record');
    git(repo, 'tag', '-f', '-a', `v${VERSION}`, '-m', `v${VERSION}`);
    const allowed = release(repo);
    expect(allowed.stderr).not.toMatch(/^release:/m);
    expect(allowed.status).toBe(0);
    expect(allowed.stdout).toMatch(/^version: 1\.2\.3\ncommit: [0-9a-f]{40}\n/);
  });

  // R69, R99, R180: a test application is in no release. The plant is the build leaving the application's bundle where a
  // release holds whole, dist/apps/, as a fixtures' request made into dist/ would; the plant out, the same release is cut.
  it("refuses a build that leaves a test application's bundle in dist/apps, naming it, and releases once the plant is taken out", () => {
    const repo = makeRepo();
    write(
      repo,
      'tests/fixtures/apps/probe/module.json',
      `${JSON.stringify({ id: 'app_suite_probe', kind: 'Application', application: { slug: 'probe', teams: ['suite_probe'] } })}\n`,
    );
    const pkg = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')) as { scripts: { build: string } };
    const clean = pkg.scripts.build;
    const plant =
      "const f=require('fs');f.mkdirSync('dist/apps/probe/ui',{recursive:true});f.writeFileSync('dist/apps/probe/bundle.json','{}\\n')";
    const commit = (build: string, message: string): void => {
      write(repo, 'package.json', `${JSON.stringify({ ...pkg, scripts: { build } }, null, 2)}\n`);
      git(repo, 'add', '--all');
      git(repo, 'commit', '--quiet', '-m', message);
      git(repo, 'tag', '-f', '-a', `v${VERSION}`, '-m', `v${VERSION}`);
    };

    commit(`node -e "${plant}" && ${clean}`, 'a build that leaves a test application in dist/apps');
    const planted = release(repo);
    const releases = join(repo, 'build', 'release');
    const runDir = join(releases, present(readdirSync(releases)[0], 'the run directory'));
    expect({ status: planted.status, stdout: planted.stdout }).toEqual({ status: 1, stdout: '' });
    const leaked = ['dist/apps/probe/', 'dist/apps/probe/ui/', 'dist/apps/probe/bundle.json'].map(
      (path) => `asha-${VERSION}/${path}`,
    );
    expect(planted.stderr.split('\n')).toContain(
      `Error: the tarball in ${runDir} holds a test application's files (R69, R99, R180): ${leaked.join(', ')}`,
    );
    expect(readdirSync(releases).filter((name) => name.startsWith('v'))).toEqual([]);

    rmSync(join(repo, 'dist'), { recursive: true });
    rmSync(releases, { recursive: true });
    commit(clean, 'the plant taken out');
    expect(release(repo).status).toBe(0);
  });

  it('refuses a second release of the same version, leaving the first untouched', () => {
    const repo = makeRepo();
    expect(release(repo).status).toBe(0);
    const out = join(repo, 'build', 'release', `v${VERSION}`);
    const before = readFileSync(join(out, `asha-${VERSION}.tar.gz`));

    const again = release(repo);
    expect(again.status).toBe(1);
    expect(again.stdout).toBe('');
    expect(again.stderr).toBe(`release: ${out} already exists; a release is never overwritten\n`);
    expect(readdirSync(join(repo, 'build', 'release'))).toEqual([`v${VERSION}`]);
    expect(readFileSync(join(out, `asha-${VERSION}.tar.gz`)).equals(before)).toBe(true);
  });
});

describe("npm run build's agent-packages step (tools/agent-packages/build.mts; debt-paydown R10, R11, A9)", () => {
  /** Runs the fixture's `npm run build`, with npm's environment as a caller's npm run leaves it. */
  function build(
    repo: string,
    npmCache: string,
    extraEnv: NodeJS.ProcessEnv = {},
  ): { status: number | null; stderr: string } {
    const result = spawnSync('npm', ['run', 'build'], {
      cwd: repo,
      env: npmEnv(npmCache, extraEnv),
      encoding: 'utf8',
      timeout: 60_000,
    });
    if (result.error) throw result.error;
    return { status: result.status, stderr: result.stderr };
  }
  const filesUnder = (dir: string): string[] =>
    execFileSync('find', ['.', '-type', 'f'], { cwd: dir, encoding: 'utf8' }).trim().split('\n').sort(byCodeUnit);

  it('fills dist/agent-packages from a clean install: the locked packages as published, their lockfile beside them, no install folder left', () => {
    const repo = makeRepo();
    const result = build(repo, cache.full);
    expect(result.status, result.stderr).toBe(0);
    const out = join(repo, 'dist', 'agent-packages');
    expect(readdirSync(join(repo, 'dist')).sort(byCodeUnit)).toEqual([
      'agent-packages',
      'images',
      'portal-build',
      'src',
    ]);
    expect(filesUnder(out)).toEqual([
      './node_modules/dep/index.js',
      './node_modules/dep/package.json',
      './node_modules/sub/lib.js',
      './node_modules/sub/package.json',
      './package-lock.json',
      './package.json',
    ]);
    // The registry's file, not the checkout's edited one; the checkout's .DS_Store and .env are not there (listed above).
    expect(readFileSync(join(out, 'node_modules', 'dep', 'index.js'), 'utf8')).toBe('module.exports = 1;\n');
    expect(readFileSync(join(out, 'package-lock.json'), 'utf8')).toBe(
      readFileSync(join(repo, 'package-lock.json'), 'utf8'),
    );
  });

  // Moved here from the release's tests (debt-paydown R11): `npm run --silent build --dry-run` passes
  // npm_config_dry_run and npm_config_loglevel to the step's npm ci, which must not inherit them.
  it('installs the agent packages under npm run --silent --dry-run', () => {
    const repo = makeRepo();
    const result = build(repo, cache.full, LEAKED_BY_NPM_RUN);
    expect(result.status, result.stderr).toBe(0);
    expect(filesUnder(join(repo, 'dist', 'agent-packages', 'node_modules'))).toEqual([
      './dep/index.js',
      './dep/package.json',
      './sub/lib.js',
      './sub/package.json',
    ]);
  });

  it('fails the build when the npm cache lacks a locked package, naming it and npm ci as the fix', () => {
    const repo = makeRepo();
    const result = build(repo, cache.noSub);
    expect(result.status).toBe(1);
    expect(result.stderr.split('\n')).toContain(
      'build: the npm cache does not hold an intact copy of https://registry.invalid/sub/-/sub-2.0.0.tgz, which package-lock.json locks; run npm ci in the checkout, then retry',
    );
    expect(existsSync(join(repo, 'dist', 'agent-packages'))).toBe(false);
  });
});

describe("the release fixture's npm (tests/helpers/release-fixture.ts; the 3d-modeler code review, R2-DESIGN-007)", () => {
  it('reaches no registry for its update check: no check stamped in either cache, and the notifier off in its environment', () => {
    const env = npmEnv(cache.full);
    expect([
      existsSync(join(cache.full, '_update-notifier-last-checked')),
      existsSync(join(cache.noSub, '_update-notifier-last-checked')),
      [env['npm_config_update_notifier'], env['npm_config_fund'], env['npm_config_audit']],
    ]).toEqual([false, false, ['false', 'false', 'false']]);
  });
});
