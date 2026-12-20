// `npm run wheels:fetch -- <environment folder> --python <3.13|3.14>`: the setup command of the test wheel cache
// (cache.mts; docs/plans/archive/model-training-team.md, Status mt6m), run by hand once per machine and again whenever the
// environment's lock changes — never by a suite, since it reaches the network (PyPI). It downloads every wheel the
// folder's requirements.lock pins, binary only and by hash, for this Mac and that Python, with pip from a throwaway venv
// of the Homebrew interpreter the harness builds pack venvs from (HOST_PYTHONS), into a staging folder beside the cache;
// checks that the wheels are exactly the lock's (wheelsProblem); writes the manifest; and promotes the folder by one
// rename. A cache already there is checked and kept. Each child is bounded; any failure exits 1, naming it.

import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

import { HOST_PYTHONS, PIP_TIMEOUT_MS, VENV_TIMEOUT_MS } from '../../src/daemon/python/venv.js';
import { parseLock } from '../../src/shared/python-lock.js';
import {
  cacheDirOf,
  lockSha256,
  MANIFEST,
  sameWheels,
  WHEELS_ROOT,
  wheelsProblem,
  type WheelManifest,
} from './cache.mjs';

/** A failure of the command, its message the line it prints. */
class Failure extends Error {}

/** Stops with `message`: thrown, so that the staging folder's removal runs, then printed with exit 1. */
function fail(message: string): never {
  throw new Failure(message);
}

/** How much of a failed child's output a failure quotes, in characters. */
const OUTPUT_TAIL = 2000;

/** Runs one child, bounded; a non-zero exit, a signal or the bound fails the command with the tail of its output. */
function run(command: string, args: readonly string[], timeoutMs: number): void {
  const r = spawnSync(command, args, { encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.error !== undefined) fail(`${basename(command)} ${args[0] ?? ''}: ${r.error.message}`);
  if (r.status !== 0)
    fail(
      `${basename(command)} ${args.join(' ')} exited ${String(r.status)} (signal ${String(r.signal)}): ${(r.stdout + r.stderr).slice(-OUTPUT_TAIL)}`,
    );
}

/** Each file of `dir` with its sha256. */
function hashed(dir: string): Record<string, string> {
  return Object.fromEntries(
    readdirSync(dir).map((f) => [
      f,
      createHash('sha256')
        .update(readFileSync(join(dir, f)))
        .digest('hex'),
    ]),
  );
}

/** The command, from its arguments. */
function main(): void {
  const [envArg, flag, pythonArg, ...rest] = process.argv.slice(2);
  if (envArg === undefined || flag !== '--python' || (pythonArg !== '3.13' && pythonArg !== '3.14') || rest.length > 0)
    fail('usage: npm run wheels:fetch -- <environment folder> --python <3.13|3.14>');
  const python: '3.13' | '3.14' = pythonArg;
  const lockPath = resolve(envArg, 'requirements.lock');
  const lockText = readFileSync(lockPath, 'utf8');
  const lock = parseLock(lockText);
  if (lock.problem !== undefined) fail(`${lockPath}: ${lock.problem}`);
  const distributions = lock.distributions;
  const final = cacheDirOf(lockText);

  /** The problem with a promoted folder, or undefined when its wheels are the lock's and its manifest says so. */
  function folderProblem(dir: string): string | undefined {
    const manifest = JSON.parse(readFileSync(join(dir, MANIFEST), 'utf8')) as WheelManifest;
    if (manifest.lockSha256 !== lockSha256(lockText) || manifest.python !== python)
      return `its manifest is of another lock or Python`;
    const wheels = hashed(join(dir, 'wheels'));
    if (!sameWheels(wheels, manifest.wheels)) return `its wheels are not its manifest's`;
    return wheelsProblem(distributions, wheels);
  }

  let present = false;
  try {
    readdirSync(final);
    present = true;
  } catch (error) {
    // No cache yet, fetched below; any other failure to read the folder is the command's.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (present) {
    const problem = folderProblem(final);
    if (problem !== undefined) fail(`the cache ${final} is there but ${problem}: remove it and run this again`);
    process.stdout.write(`wheels:fetch: ${final} holds the lock's ${String(distributions.length)} wheels\n`);
    return;
  }

  mkdirSync(WHEELS_ROOT, { recursive: true });
  const staging = join(WHEELS_ROOT, `.staging-${randomBytes(6).toString('hex')}`);
  try {
    run(HOST_PYTHONS[python], ['-I', '-m', 'venv', join(staging, 'pip')], VENV_TIMEOUT_MS);
    run(
      join(staging, 'pip', 'bin', 'python'),
      [
        '-I',
        '-m',
        'pip',
        'download',
        '--isolated',
        '--disable-pip-version-check',
        '--require-hashes',
        '--no-deps',
        '--only-binary=:all:',
        '-r',
        lockPath,
        '-d',
        join(staging, 'wheels'),
      ],
      PIP_TIMEOUT_MS,
    );
    rmSync(join(staging, 'pip'), { recursive: true });
    const wheels = hashed(join(staging, 'wheels'));
    const problem = wheelsProblem(distributions, wheels);
    if (problem !== undefined) fail(`the download is not the lock's: ${problem}`);
    const manifest: WheelManifest = { lockSha256: lockSha256(lockText), python, wheels };
    writeFileSync(join(staging, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
    renameSync(staging, final);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  process.stdout.write(`wheels:fetch: ${final} now holds the lock's ${String(distributions.length)} wheels\n`);
}

try {
  main();
} catch (error) {
  if (!(error instanceof Failure)) throw error;
  process.stderr.write(`wheels:fetch: ${error.message}\n`);
  process.exitCode = 1;
}
