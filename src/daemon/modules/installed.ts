// Loading the installed modules at the daemon's start (docs/plans/archive/extension-modules.md R2, R3, R18a, R38): only
// manifests are read, never a module's code. With no ASHA_HOME/modules/, nothing more is read, refused or created. An
// entry whose name begins with `.` — an install's `.staging-*`, an upgrade's `.replaced-*` — is never loaded; a
// `.replaced-<id>-*` with no `<id>/` beside it is logged at error, `module.upgrade_interrupted`, naming the repair. A
// manifest that fails validation fails the start, naming the module and the field; so do metered modules' approved
// caps that sum to more than the owner's $50 a month (R18a).

import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { present } from '../../shared/assert-present.js';
import { MANIFEST_FILE, ManifestInvalid, parseModuleManifest, type ModuleManifest } from '../../shared/modules.js';
import { byCodeUnit } from '../../shared/order.js';
import type { Logger } from '../log.js';
import type { InstalledModule } from './images.js';

/**
 * The owner's approved cap over the metered modules together, in USD a month (R18a: "$50 a month for the two reference
 * modules together", `tavily` and `bedrock`, $25 each). A command plugin's cost model is external-unmetered, and R18a
 * says it "is not covered by this approval": its cap is approved apart, with its own estimate and its vendor-side
 * limit (R18c), so it is outside this sum (the cleanup unit-test review's R2-SEM-100: every approved cap was summed).
 */
export const APPROVED_CAP_TOTAL_USD = 50;

/** Metered modules' approved caps over the owner's total (R18a). */
export class CapsOverApproval extends Error {
  constructor(readonly total: number) {
    super(
      `the installed metered modules' approved caps (cost.approved.capUsd) sum to ${String(total)} USD a month, over the ${String(APPROVED_CAP_TOTAL_USD)} the owner approved for them (docs/plans/archive/extension-modules.md R18a)`,
    );
    this.name = 'CapsOverApproval';
  }
}

/** An installed module's manifest from its text: ManifestInvalid naming the module when it is not JSON or not valid. */
function installedManifest(dir: string, name: string, text: string): ModuleManifest {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    // Named, so the failed start says which module (R2; review of 2026-10-02, B-27).
    throw new ManifestInvalid(
      name,
      MANIFEST_FILE,
      `${join(dir, MANIFEST_FILE)} does not read as JSON (${(error as Error).message})`,
    );
  }
  return parseModuleManifest(raw, join(dir, MANIFEST_FILE), name);
}

/**
 * An installed module's manifest, or undefined for a tree module's stale copy, logged: an older tree's copy — on
 * 2026-11-05 a rung's `seconds`, renamed `benchmarkSeconds` — failed every start until it was removed by hand, and the
 * start's ensure reinstalls it from the tree (whyInstall: its files differ). Any other module's failure is thrown.
 */
async function currentManifest(
  dir: string,
  name: string,
  logger: Logger,
  treeIds: ReadonlySet<string>,
): Promise<ModuleManifest | undefined> {
  try {
    return installedManifest(dir, name, await readFile(join(dir, MANIFEST_FILE), 'utf8'));
  } catch (error) {
    if (!(error instanceof ManifestInvalid) || !treeIds.has(name)) throw error;
    logger.warn('module.installed_stale', {
      module: name,
      reason: error.message,
      remedy: "the start installs the repository's copy over it",
    });
    return undefined;
  }
}

export async function loadInstalledModules(
  modulesDir: string,
  logger: Logger,
  /** The command that installs a module again (host-pack-auto-install R5): {@link installCommand}, the tree's ids bound. */
  installCommand: (id: string) => string,
  /**
   * The repository tree's module ids ({@link treeModuleIds}): an installed copy of one whose manifest no longer parses is
   * left out, logged `module.installed_stale`, because the start's ensure installs the tree's copy over it.
   */
  treeIds: ReadonlySet<string>,
): Promise<ReadonlyMap<string, InstalledModule>> {
  let names: string[];
  try {
    names = await readdir(modulesDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Map();
    throw error;
  }
  const installed = new Map<string, InstalledModule>();
  for (const name of names.toSorted(byCodeUnit)) {
    const replaced = /^\.replaced-([a-z][a-z0-9_]{0,31})-[0-9a-f]+$/.exec(name);
    if (replaced !== null && !names.includes(present(replaced[1], 'the upgrade-interrupted id capture'))) {
      const id = present(replaced[1], 'the upgrade-interrupted id capture');
      logger.error('module.upgrade_interrupted', {
        module: id,
        leftover: name,
        error: new Error(
          `an upgrade of module ${id} was interrupted, and it is not installed now; repair it by installing it again: ${installCommand(id)}`,
        ),
      });
    }
    if (name.startsWith('.')) continue;
    const dir = join(modulesDir, name);
    const manifest = await currentManifest(dir, name, logger, treeIds);
    if (manifest === undefined) continue;
    installed.set(name, { manifest, dir });
  }
  const total = [...installed.values()].reduce(
    (sum, m) =>
      sum +
      (m.manifest.cost.model === 'metered' && m.manifest.cost.approved !== undefined
        ? m.manifest.cost.approved.capUsd
        : 0),
    0,
  );
  if (total > APPROVED_CAP_TOTAL_USD) throw new CapsOverApproval(total);
  if (installed.size > 0) logger.info('modules.loaded', { modules: [...installed.keys()] });
  return installed;
}
