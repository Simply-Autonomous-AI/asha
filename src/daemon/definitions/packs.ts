// The team packs the daemon resolves definitions from (docs/plans/archive/nonneural-3d-modeler.md R3): the repository tree's
// modules/<id>/ folders whose module.json is a TeamPack — the packs ship in the repository (the owner's answer to
// `pack-portability`, answered 7) — and every installed TeamPack under ASHA_HOME/modules/<id>/, which shadows the
// tree's copy of the same id. Only manifests are read, never a pack's code; a broken one fails the start, naming the
// file.

import { readFileSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { MANIFEST_FILE, parseAnyModuleManifest, type ModuleManifest } from '../../shared/modules.js';
import type { InstalledModule } from '../modules/images.js';
import { packEngineTools, type Engine, type PackEngineTools, type TreeReader } from './engines.js';
import type { Logger } from '../log.js';
import { DefinitionError, readEngines } from './index.js';

/** One pack's root: its id, its manifest, and the folder that holds its team.json, recipes, images, catalogue and python/. */
export interface PackRoot {
  readonly id: string;
  readonly manifest: ModuleManifest;
  readonly dir: string;
}

/** The tree's modules/ folder's sub-folders, each with its name; none when the tree ships no modules/ folder. */
async function treeModuleFolders(root: string): Promise<{ name: string }[]> {
  try {
    return (await readdir(join(root, 'modules'), { withFileTypes: true }))
      .filter((e) => e.isDirectory())
      .map((e) => ({ name: e.name }));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

/** One tree folder's pack root, or undefined when it is no module, an installed-shadowed one, or no TeamPack. */
async function treePack(
  root: string,
  name: string,
  installed: ReadonlyMap<string, InstalledModule>,
): Promise<PackRoot | undefined> {
  if (installed.has(name)) return undefined; // the installed copy of the same id shadows the tree's (R3)
  const dir = join(root, 'modules', name);
  const file = join(dir, MANIFEST_FILE);
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; // a folder with no module.json is no module
    throw new Error(`${file} does not read as JSON: ${(error as Error).message}`, { cause: error });
  }
  // Every folder parses, an Application too (docs/plans/archive/applications.md R54), which defines no team.
  const manifest = parseAnyModuleManifest(raw, file, name);
  return manifest.kind === 'TeamPack' ? { id: manifest.id, manifest, dir } : undefined;
}

/**
 * Every pack root the daemon resolves definitions from: the tree's modules/<id>/ folders whose module.json is a
 * TeamPack — the packs ship in the repository (the owner's answer to `pack-portability`, answered 7) — and every
 * installed TeamPack under ASHA_HOME/modules/<id>/, which shadows the tree's copy of the same id (R3: the installed
 * one is the one --install-module staged, with its images and venvs; installed from the tree, the same pack would
 * otherwise define its team twice). A name in two different roots still fails the lookup, naming both files. Only
 * manifests are read, never a pack's code; a broken one fails the start, naming the file.
 */
export async function loadPackRoots(
  root: string,
  installed: ReadonlyMap<string, InstalledModule>,
): Promise<readonly PackRoot[]> {
  const packs: PackRoot[] = [];
  for (const { name } of await treeModuleFolders(root)) {
    const pack = await treePack(root, name, installed);
    if (pack !== undefined) packs.push(pack);
  }
  for (const [id, module] of installed)
    if (module.manifest.kind === 'TeamPack') packs.push({ id, manifest: module.manifest, dir: module.dir });
  return packs;
}

/**
 * The packs a checked load kept, the error of each it refused, by pack id (docs/plans/archive/model-builds.md R27), and the
 * harness's engines it read to check them — the one read of the root's engines/ (R3), which the definitions are given.
 */
export interface CheckedPackRoots {
  readonly packs: readonly PackRoot[];
  readonly refused: ReadonlyMap<string, DefinitionError>;
  readonly engines: ReadonlyMap<string, Engine>;
}

/**
 * {@link loadPackRoots}, each pack's engines then checked as its definitions are loaded (docs/plans/archive/model-builds.md
 * R27): its own engine files, and the engine of each of its engineTool arguments against the engines this root ships.
 * A pack that fails the check fails its own load alone — it is left out of `packs`, so a launch of its team finds no
 * such team, and kept in `refused` with the DefinitionError naming the file, so its module is left out of the
 * grantable ones too ({@link withoutRefused}) and a grant of it is refused naming the error — logged at error as
 * `pack.engine_refused`; the other packs load (the short reviews' R1-RELIABILITY-001 of each round). Any other error
 * is thrown, as the load's own are.
 */
export async function loadCheckedPackRoots(
  root: string,
  installed: ReadonlyMap<string, InstalledModule>,
  logger: Logger,
): Promise<CheckedPackRoots> {
  const all = await loadPackRoots(root, installed);
  const harness = await readEngines(root);
  const refused = new Map<string, DefinitionError>();
  const packs = all.filter((pack) => {
    try {
      packEnginesOf(pack, harness);
      return true;
    } catch (error) {
      if (!(error instanceof DefinitionError)) throw error;
      logger.error('pack.engine_refused', { pack: pack.id, error });
      refused.set(pack.id, error);
      return false;
    }
  });
  return { packs, refused, engines: harness };
}

/** `modules` without each pack a checked load refused, so none of them is granted or called (R27, as above). */
export function withoutRefused<T>(
  modules: ReadonlyMap<string, T>,
  refused: ReadonlyMap<string, DefinitionError>,
): Map<string, T> {
  return new Map([...modules].filter(([id]) => !refused.has(id)));
}

/** A pack's own files, by their path in it (the engine files and their records); undefined for one that is not there. */
export function packReader(dir: string): TreeReader {
  return (path) => {
    try {
      return readFileSync(join(dir, path), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  };
}

/**
 * The engine of each `engineTool` argument of the pack's commands (docs/plans/archive/model-builds.md R26, R27), its own
 * engines read from its folder; `harness` is the engines the root ships. Throws DefinitionError as packEngineTools does.
 */
function packEnginesOf(pack: PackRoot, harness: ReadonlyMap<string, Engine>): PackEngineTools {
  if (pack.manifest.kind !== 'TeamPack') throw new Error(`pack ${pack.id} is a ${pack.manifest.kind}, not a TeamPack`);
  return packEngineTools(pack.manifest, pack.dir, packReader(pack.dir), harness);
}
