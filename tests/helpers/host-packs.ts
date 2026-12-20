// The repository's host packs as the gate's suites meet them (docs/plans/archive/host-pack-auto-install.md R10, R11): every
// test daemon's start installs them into its fresh home, which signs that home's own bundle into the shared venv. So a
// suite removes its home's bundles when it ends (R10) — and, whatever started a daemon, the run's globalSetup removes
// every bundle signed while it ran (bundlesNow, removeBundlesSince) — and the suites start only on a model cache that
// already holds each host pack's venv and models, so no test's daemon builds a venv or downloads 35 GB (R11).

import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';

import { isModelCached } from '../../src/daemon/model-store/index.js';
import { isHostPack } from '../../src/daemon/modules/auto-install.js';
import { servedHostEntries } from '../../src/daemon/modules/host-catalogue.js';
import { bundleIdFor, hostBundleOf } from '../../src/daemon/python/bundle.js';
import { present } from '../../src/shared/assert-present.js';
import { parseAnyModuleManifest, type TeamPackManifest } from '../../src/shared/modules.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { harnessPaths } from '../../src/shared/paths.js';

/**
 * The run's model cache and the homes whose bundles its teardown keeps, from the run's environment (the globalSetup's
 * derivation). The cache is the one every suite hands its daemons — `ASHA_MODELS_DIR`, else the default cache
 * (tests/agents/support.ts) — never `$ASHA_HOME/models`: `ASHA_HOME` names only a kept home,
 * beside the default home (the code review's R2-DESIGN-002: a run started with `ASHA_HOME` set checked, and swept, a
 * cache its daemons never used).
 */
export function runHostCache(env: NodeJS.ProcessEnv): { readonly modelsDir: string; readonly keepHomes: string[] } {
  return {
    modelsDir: harnessPaths({ ASHA_MODELS_DIR: env['ASHA_MODELS_DIR'] }).modelsDir,
    keepHomes: [...new Set([harnessPaths({ ASHA_HOME: env['ASHA_HOME'] }).home, harnessPaths({}).home])],
  };
}

/** One host environment of a tree pack: its pack's folder and manifest, the environment, and its venv in the cache. */
interface TreeHostEnv {
  readonly dir: string;
  readonly manifest: TeamPackManifest;
  readonly env: string;
  readonly venv: string;
}

/** A venv's folder name holds this many hex of its lock's sha256 (nonneural-3d-modeler R7). */
const VENV_HEX = 12;

/** Every `host` environment of the TeamPacks `<root>/modules/` ships, its venv as the install names it in `modelsDir`. */
async function treeHostEnvs(root: string, modelsDir: string): Promise<TreeHostEnv[]> {
  const modules = join(root, 'modules');
  let names: string[];
  try {
    names = await readdir(modules);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; // a root with no modules/ ships none
    throw error;
  }
  const perPack = await Promise.all(
    names.toSorted(byCodeUnit).map(async (name): Promise<TreeHostEnv[]> => {
      const file = join(modules, name, 'module.json');
      if (!(await exists(file))) return [];
      // Every kind, an Application among them, which ships no environment (docs/plans/archive/applications.md R54).
      const manifest = parseAnyModuleManifest(JSON.parse(await readFile(file, 'utf8')), file, name);
      if (manifest.kind !== 'TeamPack' || !isHostPack(manifest)) return [];
      return Promise.all(
        manifest.python
          .filter((e) => e.mode === 'host')
          .map(async (env) => {
            const lock = await readFile(join(modules, name, env.lock), 'utf8');
            const lockHex = createHash('sha256').update(lock).digest('hex').slice(0, VENV_HEX);
            return { dir: join(modules, name), manifest, env: env.id, venv: join(modelsDir, `python-${lockHex}`) };
          }),
      );
    }),
  );
  return perPack.flat();
}

/**
 * Removes what a suite's home left of the host packs (R10): its bundle in each shared venv, the bundle's entitlements
 * beside it, and the data of its sandbox container — `<containersRoot>/<id>/Data`, `~/Library/Containers` unless a test
 * names a scratch folder, since macOS's containermanagerd keeps the container's own metadata and refuses its removal.
 * Each removal is forced: a home that never signed one (its suite launched no host team before it ended) has nothing to
 * remove.
 */
export async function removeHomeBundles(
  root: string,
  home: string,
  modelsDir: string,
  containersRoot: string = join(homedir(), 'Library', 'Containers'),
): Promise<void> {
  await Promise.all(
    (await treeHostEnvs(root, modelsDir)).map(async ({ manifest, env, venv }) => {
      const { bundle, bundleId } = await hostBundleOf(venv, home, manifest.id, env);
      await rm(bundle, { recursive: true, force: true });
      await rm(`${bundle}.entitlements`, { force: true });
      await rm(join(containersRoot, bundleId, 'Data'), { recursive: true, force: true });
    }),
  );
}

/** A home's bundle in a venv, as hostBundleOf names it: `Python-0123456789ab.app`, never `Python.app`; the key captured. */
const BUNDLE = /^Python-([0-9a-f]{12})\.app$/;

/** Every home's bundle in the venvs of the tree's host environments now: each bundle's absolute path. */
export async function bundlesNow(root: string, modelsDir: string): Promise<ReadonlySet<string>> {
  const perVenv = await Promise.all(
    (await treeHostEnvs(root, modelsDir)).map(async ({ venv }) => {
      let names: string[];
      try {
        names = await readdir(venv);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; // no venv: no bundle in it
        throw error;
      }
      return names.filter((name) => BUNDLE.test(name)).map((name) => join(venv, name));
    }),
  );
  return new Set(perVenv.flat());
}

/** What removeBundlesSince is given beyond the cache. */
interface SinceProps {
  /** The bundles there before the run began (bundlesNow's), left alone. */
  readonly before: ReadonlySet<string>;
  /** The folder of the sandbox containers: `~/Library/Containers` for a run, a scratch folder for a test. */
  readonly containersRoot: string;
  /** Homes whose bundles are never removed, though signed meanwhile: the user's own, which may be running. */
  readonly keepHomes: readonly string[];
}

/**
 * Removes every home's bundle signed in the shared venvs since `before` (R10), whatever started its daemon: the
 * bundle, its entitlements beside it, and its sandbox container's data — `<containersRoot>/<id>/Data`, the id
 * bundleIdFor's of the key in the bundle's name — except a kept home's. Returns the bundles it removed, in code-unit
 * order.
 */
export async function removeBundlesSince(root: string, modelsDir: string, props: SinceProps): Promise<string[]> {
  const kept = new Set(
    (
      await Promise.all(
        props.keepHomes.map(async (home) => {
          if (!(await exists(home))) return []; // a home never made signed no bundle
          return Promise.all(
            (await treeHostEnvs(root, modelsDir)).map(
              async ({ manifest, env, venv }) => (await hostBundleOf(venv, home, manifest.id, env)).bundle,
            ),
          );
        }),
      )
    ).flat(),
  );
  const signed = [...(await bundlesNow(root, modelsDir))]
    .filter((bundle) => !props.before.has(bundle) && !kept.has(bundle))
    .sort(byCodeUnit);
  await Promise.all(
    signed.map(async (bundle) => {
      const key = present(BUNDLE.exec(basename(bundle))?.[1], `the key in ${bundle}`);
      await rm(bundle, { recursive: true, force: true });
      await rm(`${bundle}.entitlements`, { force: true });
      await rm(join(props.containersRoot, bundleIdFor(key), 'Data'), { recursive: true, force: true });
    }),
  );
  return signed;
}

/**
 * What the model cache lacks of the tree's host packs (R11): each one's venv and each model its install takes on this
 * machine, whole — a laddered environment's fitting rungs' only, at `installBudgetGiB` (image-generation R6), as the
 * daemon's start downloads and serves them. Empty when it holds them all; else one line each, then the one command per
 * pack that fills the cache.
 */
export async function coldHostCache(
  root: string,
  modelsDir: string,
  installBudgetGiB: (packDir: string, manifest: TeamPackManifest) => Promise<number>,
): Promise<string[]> {
  const perEnv = await Promise.all(
    (await treeHostEnvs(root, modelsDir)).map(async ({ dir, manifest, env, venv }) => {
      const entries = await servedHostEntries(dir, manifest, env, () => installBudgetGiB(dir, manifest), root);
      const cached = await Promise.all(entries.map((entry) => isModelCached(modelsDir, entry)));
      const lines = [
        ...((await exists(venv)) ? [] : [`pack ${manifest.id}'s environment ${env} has no venv at ${venv}`]),
        ...entries
          .filter((_, i) => cached[i] !== true)
          .map((entry) => `pack ${manifest.id}'s model ${entry.id} is not whole in ${modelsDir}`),
      ];
      return { pack: manifest.id, lines };
    }),
  );
  const cold = perEnv.filter((e) => e.lines.length > 0);
  const packs = [...new Set(cold.map((e) => e.pack))];
  return [
    ...cold.flatMap((e) => e.lines),
    ...packs.map(
      (id) => `fill it first: ASHA_MODELS_DIR=${modelsDir} ./asha --install-module path=modules/${id} --yes`,
    ),
  ];
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}
