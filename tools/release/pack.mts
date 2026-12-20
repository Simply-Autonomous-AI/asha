// Cuts a release of asha: `npm run release`, run in the repo root at a clean
// commit tagged v<version> (<version> from package.json). Builds, then writes
// the tarball of the built files and the Homebrew formula for it into a
// directory unique to this run, and promotes that directory to
// build/release/v<version>/ only once every file is written (PRINCIPLES §13).
// Prints version, commit, sha256, url and public-url; each formula carries the first three and its url (its
// version is the one Homebrew scans from the url's asha-<version>.tar.gz).
// Plan: docs/plans/archive/brew-install.md, R2, R11, R12; first of all, the local tap's trust (docs/plans/archive/debt-paydown-2.md R9).
// Its checks, each a plain function its tests call directly, are in checks.mts beside this script, and their order,
// with the child processes and reads injected, in preconditions.mts.
//
// The tarball holds one directory, asha-<version>/, with exactly the files an
// installation needs: the tracked ones as committed, plus the fresh build and
// the agent packages' runtime files from the build's clean offline `npm ci` of the committed
// lockfile (dist/agent-packages/, tools/agent-packages/build.mts); the formula (from asha.rb.in beside this script) points
// at it with a file:// url — the local tap installs from disk (R7). The public tap's formula, tap/Formula/asha.rb, is
// the same template pointing at the GitHub Release asset (formula.mts; the owner's answer console-public-tap-release
// (a), 2026-11-27, docs/plans/archive/oss-release.md R31 as amended).

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { registerTsHooks } from '../demos/ts-hooks-register.mjs';

// images/index.ts (dynamically imported below) and checks.mts, which imports order.ts, are imported by their .ts
// source, whose own relative imports name .js files (module nodenext): the same resolve hook the demo tools use
// (tools/demos/ts-hooks.mjs) is registered before either import, so a .js specifier with no .js file beside it
// resolves to its .ts file instead. A static top-level `import` is resolved before this runs, so checks.mts, too, is
// imported dynamically, below, and preconditions.mts, which imports it.
await registerTsHooks('../demos/ts-hooks.mjs', import.meta.url);

const { CHILD_BOUND_MS, ReleaseRefused, run, runGroupBounded, tarballProblem, testApplicationPaths } =
  await import('./checks.mjs');
const { fixtureApps } = await import('../apps/bundle.mjs');
const { HELD_BACK, heldBackPaths } = await import('./held-back.mjs');
const { checkPreconditions, releaseArchiveArgs } = await import('./preconditions.mjs');
const { PUBLIC_FORMULA, publicTarballUrl, renderFormula } = await import('./formula.mjs');

type HeldBackPaths = import('./held-back.mjs').HeldBackPaths;

/** The build compiles every image's source: a test-only image's compiled code under dist/images/ is left out too. */
const TEST_ONLY_IMAGE = /^suite-/;

/**
 * The agent packages come from the same function that stages an agent image, so a release holds exactly what its
 * installation stages (debt D15). Loaded from source by Node's type stripping, as this script is.
 */
type Images = typeof import('../../src/daemon/images/index.js');
const IMAGES_MODULE = pathToFileURL(
  join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'daemon', 'images', 'index.ts'),
).href;

const TEMPLATE = join(dirname(fileURLToPath(import.meta.url)), 'asha.rb.in');

/**
 * Builds the staged directory under `runDir`: the tracked entries as committed, the fresh build's dist/ (minus
 * test-only images), and the agent packages — the same function that stages an agent image (debt D15), from the
 * build's clean offline `npm ci` of the committed lockfile, never the checkout's node_modules (adversarial review,
 * 2026-09-27). Returns the staged directory.
 */
async function stageRelease(root: string, runDir: string, name: string, held: HeldBackPaths): Promise<string> {
  const stage = join(runDir, name);
  mkdirSync(stage, { recursive: true });
  // The tracked entries come from the commit itself, so an ignored file in the
  // checkout (a .DS_Store, a stray node_modules) never ships (PRINCIPLES §13).
  // dist/ is not tracked: npm run build above recreated it from scratch.
  const archive = join(runDir, 'source.tar');
  run(
    'git',
    releaseArchiveArgs(archive, held.held, (...args) => run('git', args, root)),
    root,
  );
  run('tar', ['-xf', archive, '-C', stage], root);
  rmSync(archive);
  cpSync(join(root, 'dist'), join(stage, 'dist'), { recursive: true, verbatimSymlinks: true });
  const builtImages = join(stage, 'dist', 'images');
  if (existsSync(builtImages))
    for (const entry of readdirSync(builtImages))
      if (TEST_ONLY_IMAGE.test(entry)) rmSync(join(builtImages, entry), { recursive: true });
  // What is held back (tools/release/held-back.mts) was built too: its compiled code and its bundle are left out.
  for (const path of held.dist) rmSync(join(stage, path), { recursive: true, force: true });

  const images = (await import(IMAGES_MODULE)) as Images;
  try {
    await images.copyAgentPackages(join(root, 'dist', 'agent-packages'), stage);
  } catch (error) {
    if (!(error instanceof images.AgentPackagesInvalid)) throw error;
    rmSync(runDir, { recursive: true });
    throw new ReleaseRefused(error.message);
  }
  return stage;
}

/** The finished tarball itself, not only the steps that built it, as tarballProblem (checks.mts) decides. */
function verifyTarball(
  runDir: string,
  tarballName: string,
  name: string,
  held: HeldBackPaths,
  testApps: readonly string[],
): void {
  const problem = tarballProblem(run('tar', ['-tzf', tarballName], runDir).trim().split('\n'), name, held, testApps);
  if (problem !== undefined) throw new Error(`the tarball in ${runDir} ${problem}`);
}

/** A file of the tree under `root`, or undefined when it is not there: what heldBackPaths reads a held module's slug from. */
function readIfThere(root: string, path: string): string | undefined {
  try {
    return readFileSync(join(root, path), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function release(root: string): Promise<string> {
  // Tap trust, a clean tree, the tag at HEAD, the decisions, the notices, the engines and no release already written,
  // in that order (preconditions.mts): each refuses, writing nothing.
  const { version, commit, releases, out } = checkPreconditions(root, {
    spawn: spawnSync,
    readFile: (path) => readFileSync(path, 'utf8'),
    exists: existsSync,
  });
  // What the build makes for what is held back, named before the build so that a held module's manifest that cannot be
  // read stops the release before it spends the build.
  const held = heldBackPaths(HELD_BACK, (path) => readIfThere(root, path));
  // And what the test applications of tests/fixtures/apps/ would own in a tree (R69, R99, R180), read from their manifests
  // before the build too: the finished tarball is refused if it holds any of it.
  const testApps = testApplicationPaths(fixtureApps(root));

  // Build output goes to stderr: stdout carries only the four values. Bounded as a whole: at the bound npm and every
  // process its script started are killed, never npm alone (R3-RELIABILITY-001).
  const build = await runGroupBounded('npm', ['run', 'build'], root, CHILD_BOUND_MS).catch((error: unknown) => {
    throw new Error('npm run build could not run', { cause: error });
  });
  if (build.timedOut)
    throw new Error(`npm run build did not finish within ${String(CHILD_BOUND_MS)} ms; its process group was killed`);
  if (build.code !== 0) throw new Error(`npm run build exited ${String(build.code ?? build.signal)}`);

  const runDir = join(releases, `.run-${new Date().toISOString().replace(/[-:.]/g, '')}-${String(process.pid)}`);
  const name = `asha-${version}`;
  const stage = await stageRelease(root, runDir, name, held);

  const tarballName = `${name}.tar.gz`;
  // COPYFILE_DISABLE: macOS tar would otherwise add ._* files for extended attributes.
  run('tar', ['-czf', tarballName, name], runDir, { ...process.env, COPYFILE_DISABLE: '1' });
  rmSync(stage, { recursive: true });

  verifyTarball(runDir, tarballName, name, held, testApps);

  const sha256 = createHash('sha256')
    .update(readFileSync(join(runDir, tarballName)))
    .digest('hex');
  const url = pathToFileURL(join(out, tarballName)).href;
  const publicUrl = publicTarballUrl(version);
  const template = readFileSync(TEMPLATE, 'utf8');
  writeFileSync(join(runDir, 'asha.rb'), renderFormula(template, { version, commit, sha256, url }, TEMPLATE));
  const publicFormula = join(runDir, PUBLIC_FORMULA);
  mkdirSync(dirname(publicFormula), { recursive: true });
  writeFileSync(publicFormula, renderFormula(template, { version, commit, sha256, url: publicUrl }, TEMPLATE));

  // A release that appeared meanwhile is not overwritten; the run directory stays as evidence.
  if (existsSync(out)) throw new Error(`${out} appeared during the run; this run's files are in ${runDir}`);
  renameSync(runDir, out);
  return `version: ${version}\ncommit: ${commit}\nsha256: ${sha256}\nurl: ${url}\npublic-url: ${publicUrl}\n`;
}

try {
  process.stdout.write(await release(process.cwd()));
} catch (error) {
  if (!(error instanceof ReleaseRefused)) throw error;
  process.stderr.write(`release: ${error.message}\n`);
  process.exitCode = 1;
}
