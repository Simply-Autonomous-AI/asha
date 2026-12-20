// The model training pack's `train` environment, for the tests of the blocks that import its packages (`delta` first):
// a venv of the committed python/train/requirements.lock, built offline from the test wheel cache
// (tools/python-wheels/cache.mts; docs/plans/archive/model-training-team.md, Status mt6m) as the product builds a `host`
// environment's venv — HOST_PYTHONS' 3.13, `-m venv`, then pip with the lock's hashes and no dependencies — but with
// `--no-index --find-links` the cache, so no test reaches the network. The cache is the setup command's
// (`npm run wheels:fetch`); when it is not there, or not the lock's, the test fails naming that command, and never
// runs on a stand-in. The venv is built once per lock, in a staging folder promoted by one rename beside the wheels.

import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { HOST_PYTHONS, VENV_TIMEOUT_MS } from '../../src/daemon/python/venv.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { parseLock } from '../../src/shared/python-lock.js';
import {
  cacheDirOf,
  fetchCommand,
  lockSha256,
  MANIFEST,
  sameWheels,
  wheelsProblem,
  type WheelManifest,
} from '../../tools/python-wheels/cache.mjs';

const exec = promisify(execFile);

/** The `train` environment's folder, as the setup command is given it. */
const TRAIN_ENV = 'modules/model_training/python/train';
const TRAIN_LOCK = join(import.meta.dirname, '..', '..', TRAIN_ENV, 'requirements.lock');
/** The offline install of 32 wheels took about 20 s on the dev Mac (2026-11-29); bounded at 30 times that. */
const INSTALL_TIMEOUT_MS = 600_000;
/** The marker a built venv holds, written before its promotion. */
const COMPLETE = '.complete';

/** Each file of `dir` with its sha256. */
async function hashed(dir: string): Promise<Record<string, string>> {
  const files = (await readdir(dir)).sort(byCodeUnit);
  const pairs = await Promise.all(
    files.map(
      async (f) =>
        [
          f,
          createHash('sha256')
            .update(await readFile(join(dir, f)))
            .digest('hex'),
        ] as const,
    ),
  );
  return Object.fromEntries(pairs);
}

/** The cache's wheels folder, once the manifest and the wheels are the lock's; throws naming the setup command. */
async function checkedWheels(lockText: string, dir: string): Promise<string> {
  const setup = `run ${fetchCommand(TRAIN_ENV, '3.13')} once on this machine`;
  let manifest: WheelManifest;
  try {
    manifest = JSON.parse(await readFile(join(dir, MANIFEST), 'utf8')) as WheelManifest;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw new Error(`the train environment's wheel cache ${dir} is not there: ${setup}`, { cause: error });
    throw error;
  }
  const lock = parseLock(lockText);
  if (lock.problem !== undefined) throw new Error(`${TRAIN_LOCK}: ${lock.problem}`);
  const wheels = await hashed(join(dir, 'wheels'));
  let problem: string | undefined;
  if (manifest.lockSha256 !== lockSha256(lockText) || manifest.python !== '3.13')
    problem = 'its manifest is of another lock or Python';
  else if (!sameWheels(wheels, manifest.wheels)) problem = "its wheels are not its manifest's";
  else problem = wheelsProblem(lock.distributions, wheels);
  if (problem !== undefined)
    throw new Error(`the wheel cache ${dir} is not the lock's (${problem}): remove it and ${setup}`);
  return join(dir, 'wheels');
}

/** Builds the venv in a staging folder and promotes it, unless another worker promoted one first. */
async function built(dir: string, wheels: string): Promise<string> {
  const venv = join(dir, 'venv');
  const python = join(venv, 'bin', 'python');
  try {
    await readFile(join(venv, COMPLETE));
    return python;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const staging = join(dir, `.venv-${randomBytes(6).toString('hex')}`);
  try {
    await exec(HOST_PYTHONS['3.13'], ['-I', '-m', 'venv', staging], { timeout: VENV_TIMEOUT_MS });
    await exec(
      join(staging, 'bin', 'python'),
      [
        '-I',
        '-m',
        'pip',
        'install',
        '--isolated',
        '--disable-pip-version-check',
        '--no-index',
        '--find-links',
        wheels,
        '--require-hashes',
        '--no-deps',
        '-r',
        TRAIN_LOCK,
      ],
      { timeout: INSTALL_TIMEOUT_MS },
    );
    await writeFile(join(staging, COMPLETE), '');
    try {
      await rename(staging, venv);
    } catch (error) {
      // Another worker promoted its venv first: that one is used, this one removed below.
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOTEMPTY' && code !== 'EEXIST') throw error;
      await readFile(join(venv, COMPLETE));
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return python;
}

let made: Promise<string> | undefined;

/** The `train` environment's interpreter, built at the first call of a test process; give its caller a long bound. */
export function trainPython(): Promise<string> {
  made ??= (async () => {
    const lockText = await readFile(TRAIN_LOCK, 'utf8');
    const dir = cacheDirOf(lockText);
    return built(dir, await checkedWheels(lockText, dir));
  })();
  return made;
}

/** How long a test may wait for {@link trainPython}'s first build. */
export const TRAIN_PYTHON_TIMEOUT_MS = VENV_TIMEOUT_MS + INSTALL_TIMEOUT_MS;
