// The gate's handling of the repository's host packs (docs/plans/host-pack-auto-install.md R10, R11), over the real
// tree and a scratch model cache: what a cold cache lacks, named with the one command that fills it, and nothing for a
// warm one, for the packs the public export ships; the run's cache and kept homes; and no venv, no bundle. The
// image_generation and video_generation packs' lines of that answer, and a suite home's bundle removed from the shared
// venv (image_generation's), are in the internal host-packs-helper-tree.test.ts (docs/plans/oss-release.md R12).

import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { aboutInternalPack } from '../helpers/cold-cache-lines.js';
import { bundlesNow, coldHostCache, runHostCache } from '../helpers/host-packs.js';
import { internalOnly } from '../helpers/oss-tree.js';

const REPO = join(import.meta.dirname, '..', '..');
/** The jobs suite's pack: its jobs and sandbox environments share one lock that pins nothing, gpu's and ladder's one that pins MLX; no model (resource-scheduler A21, step 6). */
const JOBS_PACK = join(REPO, 'modules', 'suite_jobs');
/** A venv's folder name holds this many hex of its lock's sha256 (nonneural-3d-modeler R7). */
const VENV_HEX = 12;

let scratch: string;
let modelsDir: string;
let jobsVenv: string;
let gpuVenv: string;

/** The venv folder a lock's environment gets in the scratch cache. */
async function venvOf(lockFile: string): Promise<string> {
  const lock = await readFile(lockFile, 'utf8');
  return join(modelsDir, `python-${createHash('sha256').update(lock).digest('hex').slice(0, VENV_HEX)}`);
}

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'asha-host-packs-'));
  modelsDir = join(scratch, 'models');
  await mkdir(modelsDir);
  jobsVenv = await venvOf(join(JOBS_PACK, 'python', 'jobs', 'requirements.lock'));
  // Step 6's GPU job's environment, its MLX lock its own (resource-scheduler step 6).
  gpuVenv = await venvOf(join(JOBS_PACK, 'python', 'gpu', 'requirements.lock'));
});

afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

describe("runHostCache: the run's cache and kept homes (R10, R11; the code review's R2-DESIGN-002)", () => {
  const defaultHome = join(homedir(), '.simplyautonomous', 'harness');

  it('takes the default cache with ASHA_HOME set and ASHA_MODELS_DIR not, as the suites do; ASHA_HOME is only kept', () => {
    expect(runHostCache({ ASHA_HOME: '/h/own' })).toEqual({
      modelsDir: join(defaultHome, 'models'),
      keepHomes: ['/h/own', defaultHome],
    });
  });

  it('takes ASHA_MODELS_DIR when it is set, with or without ASHA_HOME; the default home kept once', () => {
    expect(runHostCache({ ASHA_HOME: '/h/own', ASHA_MODELS_DIR: '/m/cache' })).toEqual({
      modelsDir: '/m/cache',
      keepHomes: ['/h/own', defaultHome],
    });
    expect(runHostCache({ ASHA_MODELS_DIR: '/m/cache' })).toEqual({ modelsDir: '/m/cache', keepHomes: [defaultHome] });
    expect(runHostCache({})).toEqual({ modelsDir: join(defaultHome, 'models'), keepHomes: [defaultHome] });
  });
});

/** A budget every rung fits, as on the studio: the install takes every entry. */
const ALL = (): Promise<number> => Promise.resolve(1000);

/** The lines of a cold-cache answer about the packs the export ships. */
const shippedLines = (lines: readonly string[]): string[] => lines.filter((line) => !aboutInternalPack(line));

describe('coldHostCache (R11)', () => {
  it("names only the entries a 30 GiB install budget's fitting rungs load (image-generation R6)", async () => {
    const budgets: string[] = [];
    const cold = await coldHostCache(REPO, modelsDir, (packDir, manifest) => {
      budgets.push(`${packDir} ${manifest.id}`);
      return Promise.resolve(30);
    });
    // Only the laddered packs are asked a budget; of those the export ships, suite_jobs alone, since its ladder
    // environment (step 6's laddered call, Answered 28), whose rungs load no model.
    expect(budgets.filter((b) => !internalOnly(`modules/${b.slice(b.lastIndexOf(' ') + 1)}/`))).toEqual([
      `${JOBS_PACK} suite_jobs`,
    ]);
    expect(shippedLines(cold)).toEqual([
      `pack suite_jobs's environment jobs has no venv at ${jobsVenv}`,
      `pack suite_jobs's environment gpu has no venv at ${gpuVenv}`,
      // The sandbox environment's lock is the jobs environment's, byte for byte, so the one venv (step 6).
      `pack suite_jobs's environment sandbox has no venv at ${jobsVenv}`,
      // The ladder environment's lock is the gpu environment's, byte for byte, so gpu's venv (Answered 29).
      `pack suite_jobs's environment ladder has no venv at ${gpuVenv}`,
      // The model training twin's job-only environment shares suite_jobs' lock, so the one venv (Answered 61).
      `pack suite_model_training's environment twin has no venv at ${jobsVenv}`,
      `fill it first: ASHA_MODELS_DIR=${modelsDir} ./asha --install-module path=modules/suite_jobs --yes`,
      `fill it first: ASHA_MODELS_DIR=${modelsDir} ./asha --install-module path=modules/suite_model_training --yes`,
    ]);
  });

  it('names the venv and each model a cold cache lacks, then the command that fills it; nothing once warm', async () => {
    expect(shippedLines(await coldHostCache(REPO, modelsDir, ALL))).toEqual([
      `pack suite_jobs's environment jobs has no venv at ${jobsVenv}`,
      `pack suite_jobs's environment gpu has no venv at ${gpuVenv}`,
      // The sandbox environment's lock is the jobs environment's, byte for byte, so the one venv (step 6).
      `pack suite_jobs's environment sandbox has no venv at ${jobsVenv}`,
      // The ladder environment's lock is the gpu environment's, byte for byte, so gpu's venv (Answered 29).
      `pack suite_jobs's environment ladder has no venv at ${gpuVenv}`,
      // The model training twin's job-only environment shares suite_jobs' lock, so the one venv (Answered 61).
      `pack suite_model_training's environment twin has no venv at ${jobsVenv}`,
      `fill it first: ASHA_MODELS_DIR=${modelsDir} ./asha --install-module path=modules/suite_jobs --yes`,
      `fill it first: ASHA_MODELS_DIR=${modelsDir} ./asha --install-module path=modules/suite_model_training --yes`,
    ]);
    await mkdir(jobsVenv);
    await mkdir(gpuVenv);
    expect(shippedLines(await coldHostCache(REPO, modelsDir, ALL))).toEqual([]);
  });
});

describe("bundlesNow and removeBundlesSince: the run teardown (R10; the code review's R1-DESIGN-003)", () => {
  it('bundlesNow: no venv is no bundle', async () => {
    expect(await bundlesNow(REPO, modelsDir)).toEqual(new Set());
  });
});
