// The command a refusal tells the user to run (docs/plans/archive/host-pack-auto-install.md R5, D154's payoff): for a module the
// repository ships, its own folder, `modules/<id>`, relative to the root asha runs from — never a placeholder the user
// must fill in; for one it does not ship, the folder can only be described.

import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { MANIFEST_FILE } from '../../shared/modules.js';

/** `asha --install-module path=modules/<id> --yes` for a module the tree ships; else the folder, described. */
export function installCommand(id: string, treeIds: ReadonlySet<string>): string {
  return treeIds.has(id)
    ? `asha --install-module path=modules/${id} --yes`
    : `asha --install-module path=<the folder holding module ${id}> --yes`;
}

/**
 * The ids of the modules the repository tree ships: each folder of `<root>/modules/` holding a module.json (a module's
 * id is its folder's name, which the manifest's parse checks). A root with no modules/ ships none.
 */
export async function treeModuleIds(root: string): Promise<ReadonlySet<string>> {
  const dir = join(root, 'modules');
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Set();
    throw error;
  }
  const shipped = await Promise.all(
    names.map(async (name) => {
      try {
        return (await stat(join(dir, name, MANIFEST_FILE))).isFile() ? name : undefined;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR')
          return undefined;
        throw error;
      }
    }),
  );
  return new Set(shipped.filter((name): name is string => name !== undefined));
}
