// The pack's runtime steps (docs/plans/archive/nonneural-3d-modeler.md R2 (c), R5, R7), composed for whichever caller installs a pack:
// the wheels downloaded by hash on the host, the environment image built `--network=none` through the runtime, the
// download and the build skipped when colima already holds the tag; a host environment's venv, its signed bundle and
// its models. Composed once per install; used only by a pack that declares environments. Lived in the CLI's module
// commands first; the daemon's start installs the tree's own modules now (extension-modules R4 as amended), so the
// factory is here, beside the install it feeds, with its caller's identity passed explicitly.

import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { PIP_TIMEOUT_MS } from '../decider/install.js';
import { DECIDER_PYTHON } from '../decider/layout.js';
import { PrerequisiteMissing } from '../host-tools/index.js';
import { streamFile } from '../images/index.js';
import type { ContainerRuntime, EnsuredImage, ImageSpec } from '../container-runtime/index.js';
import type { CatalogueEntry } from '../definitions/index.js';
import type { Logger } from '../log.js';
import { HuggingFaceModelStore, volumeFreeBytes, type CachedModel } from '../model-store/index.js';
import { acquirePidLock, tail, type CommandRunner } from '../process/index.js';
import { kegOfVenv, writeAndSignBundle } from '../python/bundle.js';
import { wheelDownloadArgs } from '../python/env-image.js';
import { createVenvWithLock, HOST_PYTHONS } from '../python/venv.js';
import type { HarnessPaths } from '../../shared/paths.js';
import { byCodeUnit } from '../../shared/order.js';
import type { TeamPackManifest } from '../../shared/modules.js';
import { hostCatalogueEntries, packTeamResidents } from './host-catalogue.js';
import { ModuleImages } from './images.js';
import { InstallRefused, type PackRuntime } from './install.js';
import { ladderBudgetGiB, type MachineMemory } from './ladder.js';

/** Whether something is at the path, links not followed (helper of the host venv's steps). */
async function present_(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** A host venv's staging folder in the model cache: `.staging-python-<its creator's pid>-<12 hex>`. */
const VENV_STAGING = /^\.staging-python-(\d+)-[0-9a-f]{12}$/;
/** One named before the creator's pid was in the name (until 2026-11-03), whose install is over. */
const VENV_STAGING_PIDLESS = /^\.staging-python-[0-9a-f]{12}$/;

/**
 * Removes every host venv staging folder an install left when it was killed before its own removal ran — gigabytes
 * for a torch-class lock, which nothing else ever removes: the model store's sweep matches only its own downloads'
 * folders (the code review's R5-DESIGN-007). One is left behind only when its creator is dead: its pid is in its name,
 * and a folder whose pid is this process's or alive is another install's, still building. No lock is needed: a dead
 * creator writes nothing, and a removal racing another is idempotent. Each is logged `module.venv_staging_removed`.
 */
async function removeDeadVenvStagings(
  modelsDir: string,
  caller: Pick<PackRuntimeCaller, 'pid' | 'isAlive'>,
  logger: Logger,
): Promise<void> {
  let names: string[];
  try {
    names = await readdir(modelsDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; // no model cache yet: nothing left in it
    throw error;
  }
  names.sort(byCodeUnit);
  for (const name of names) {
    const named = VENV_STAGING.exec(name);
    const pid = named === null ? undefined : Number(named[1]);
    const dead = pid === undefined ? VENV_STAGING_PIDLESS.test(name) : pid !== caller.pid && !caller.isAlive(pid);
    if (!dead) continue;
    const path = join(modelsDir, name);
    await rm(path, { recursive: true, force: true });
    logger.warn('module.venv_staging_removed', { path });
  }
}

/**
 * packRuntime's adapters, given by its caller: the container runtime, the runner pip, python and codesign run
 * through, and the fetch the model cache downloads with.
 */
export interface PackAdapters {
  readonly runtime: ContainerRuntime;
  readonly runner: CommandRunner;
  readonly fetch: typeof fetch;
  /** Whether a host interpreter is installed (host-pack-auto-install R14): {@link interpreterPresent} in production. */
  readonly interpreterPresent: (path: string) => Promise<boolean>;
  /**
   * The machine's memory and colima's allocation (docs/plans/archive/image-generation.md R6), asked only by a pack whose host
   * environment has laddered commands: what its rungs' downloads are measured against.
   */
  readonly machine: () => Promise<MachineMemory>;
}

/** The real check of a host interpreter: something is at its path (Homebrew's link to the keg). */
export const interpreterPresent = (path: string): Promise<boolean> => present_(path);

/** Who the install acts for: the repository root the pack's images build from, this process's pid and liveness, and where its progress lines go. */
export interface PackRuntimeCaller {
  readonly root: string;
  readonly pid: number;
  readonly isAlive: (pid: number) => boolean;
  readonly progress: (line: string) => void;
  /**
   * The daemon's stop (host-pack-auto-install R8): pip and codesign are killed and a model download aborted when it
   * aborts, each rejecting with its reason. Absent for the CLI's install, which a person stops with ^C.
   */
  readonly signal?: AbortSignal;
}

/** Whole GiB, as a progress line shows a download (host-pack-auto-install R3). */
function gib(bytes: number): string {
  return (bytes / 1024 ** 3).toFixed(0);
}

/** The pack's runtime steps, as {@link installModule} consumes them (R2 (c)–(e)). */

export function packRuntime(
  caller: PackRuntimeCaller,
  { runtime, runner, fetch, interpreterPresent: hasInterpreter, machine }: PackAdapters,
  paths: HarnessPaths,
  logger: Logger,
): PackRuntime {
  return {
    images: new ModuleImages({ runtime, root: caller.root, stagingDir: paths.stagingDir, logger, read: streamFile }),
    ensureImage: (spec: ImageSpec): Promise<EnsuredImage> => runtime.ensureImage(spec),
    // colima must be running and the docker socket known before any docker call, as the daemon's install
    // ensures before its own (the first pack-env probe found the CLI's path skipping it).
    imagePresent: async (repository, digest) => {
      await runtime.ensureRunning();
      return runtime.imagePresent(repository, digest);
    },
    downloadWheels: async (lockPath, dir, python) => {
      caller.progress(`› container_runtime: ${await runtime.ensureRunning()}\n`);
      const arch = await runtime.vmArchitecture();
      const result = await runner.run(
        DECIDER_PYTHON,
        ['-m', 'pip', ...wheelDownloadArgs(lockPath, dir, python, arch)],
        {
          timeoutMs: PIP_TIMEOUT_MS,
        },
      );
      if (result.code !== 0) {
        const output = tail(`${result.stdout}\n${result.stderr}`);
        throw new InstallRefused(`✗ pip download for ${python} exited ${String(result.code)}:\n${output}`);
      }
    },
    // R2 (d), R7: the venv at <models>/python-<12 hex of the lock's sha256>, created when absent by this process —
    // staged, then promoted by one rename under the model cache's lock, held only around the rename.
    ensureHostVenv: async (lockText, python, envId) => {
      const lockSha256 = createHash('sha256').update(lockText).digest('hex');
      const venv = join(paths.modelsDir, `python-${lockSha256.slice(0, 12)}`);
      await removeDeadVenvStagings(paths.modelsDir, caller, logger);
      if (await present_(venv)) return { venv, found: true };
      // R14 there: the interpreter is a named prerequisite, checked before anything is staged — a missing one fails
      // the pack's install naming the brew command, which a launch's refusal carries (R5 there).
      const pythonBin = HOST_PYTHONS[python];
      if (!(await hasInterpreter(pythonBin)))
        throw new PrerequisiteMissing(`Python ${python} (${pythonBin})`, `brew install python@${python}`);
      const staging = join(paths.modelsDir, `.staging-python-${String(caller.pid)}-${randomBytes(6).toString('hex')}`);
      try {
        // recursive: a scratch home's first install runs before any daemon has made models/ (B18's flow).
        await mkdir(staging, { recursive: true, mode: 0o700 });
        const lockFile = join(staging, 'requirements.lock');
        await writeFile(lockFile, lockText, { flag: 'wx' });
        caller.progress(`› python ${envId}: building its venv\n`);
        await createVenvWithLock(runner, pythonBin, join(staging, 'venv'), lockFile, caller.signal);
        const release = await acquirePidLock({
          file: join(paths.modelsDir, '.lock'),
          pid: caller.pid,
          isAlive: caller.isAlive,
          logger,
        });
        try {
          if (!(await present_(venv))) {
            try {
              await rename(join(staging, 'venv'), venv);
            } catch (error) {
              if (!(await present_(venv))) throw error;
            }
          }
        } finally {
          await release();
        }
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
      return { venv, found: false };
    },
    // R7, B7: the shallow bundle built and signed ad hoc in the venv, the entitlements as the installer rendered them.
    signHostBundle: async ({ venv, bundle, bundleId, lockSha256, python, entitlements }) => {
      const keg = await kegOfVenv(venv);
      // This home's own bundle in the shared venv (host-pack-auto-install R10, paying D121): no other home's install
      // signs it, and one home's installs are serialized by its daemon.lock, so the sign takes no cache-wide lock.
      await writeAndSignBundle(runner, {
        bundle,
        frameworkPython: join(keg, 'Frameworks', 'Python.framework', 'Versions', python, 'bin', `python${python}`),
        bundleId,
        version: lockSha256.slice(0, 12),
        entitlements,
        ...(caller.signal === undefined ? {} : { signal: caller.signal }),
      });
    },
    // R7, step 8: the pack's catalogue entries naming the environment verified into the model cache,
    // their folders the entitlements admit — the same paths the daemon re-renders at every start.
    // image-generation R6: the memory a laddered environment's rungs could have beside the pack's own team.
    installBudgetGiB: async (packDir: string, manifest: TeamPackManifest) =>
      ladderBudgetGiB(await machine(), await packTeamResidents(packDir, manifest, caller.root, await machine())),
    ensureHostModels: async (catalogueDir, envId, wanted, declared) => {
      const store = new HuggingFaceModelStore({
        modelsDir: paths.modelsDir,
        baseUrl: 'https://huggingface.co',
        fetch,
        logger,
        stallTimeoutMs: 60_000,
        pid: caller.pid,
        isAlive: caller.isAlive,
        freeBytes: volumeFreeBytes,
        now: () => Date.now(),
        rateFile: join(paths.home, 'model-fetch-rate.json'),
      });
      const models: { id: string; dir: string; status: CachedModel['status'] }[] = [];
      const own: CatalogueEntry[] = (await hostCatalogueEntries(catalogueDir, envId)).filter((e) => wanted(e.id));
      // Then the environment's declared models (model-training-team Answered 93), each once.
      for (const parsed of [...own, ...declared.filter((d) => !own.some((e) => e.id === d.id))]) {
        const cached = await store.ensure(parsed, {
          ...(caller.signal === undefined ? {} : { signal: caller.signal }),
          progress: ({ model, path, received, total }) => {
            caller.progress(`› model ${model}: ${path} ${gib(received)} GiB of ${gib(total)} GiB\n`);
          },
        });
        // installModule logs each as module.model_verified, under the pack it installs.
        models.push({ id: parsed.id, dir: cached.dir, status: cached.status });
      }
      return models;
    },
  };
}
