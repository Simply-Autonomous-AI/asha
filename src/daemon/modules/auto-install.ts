// The daemon's start installs the repository tree's own modules (extension-modules R4 as amended; the owner's
// direction of 2026-10-28: running asha is simple — a team's launch never needs a manual `--install-module` first,
// and of 2026-10-29: the server's start installs them itself, docs/plans/archive/boot-module-ensure.md; and of 2026-11-04:
// "All such modules built into the asha server repo should install automatically when launching the server",
// docs/plans/archive/host-pack-auto-install.md). A TeamPack with a `host` environment is installed too — its venv built on the
// Mac and its models downloaded, 35 GB for the image_generation pack — but in a stage of its own (`which`), so a launch
// that does not need it never waits for it (R3 there), and never by the CLI's auto-start, which must not hold a
// command for a download (R2 there). It runs in two places, both under the starting daemon's daemon.lock, so no CLI
// install can run beside it (one refuses while a daemon of the home answers): the CLI's auto-start, before it spawns
// the daemon and before installed modules are loaded; and the daemon's boot, after daemon.json is written, whose
// result the daemon adopts into its installed map in place and whose launches wait for it (R1–R3 there). A tree
// module already installed with files identical to the tree's — and, for a host pack, its venv, this home's verified
// bundle and its models present (R7 there) — is left alone; one that differs is installed again, so an installed copy
// never shadows a stale version of what ships. Each module's install is its own: one that fails is logged and named
// in the result, and the rest are installed (R1 there); the stop's abort alone ends the ensure. The auto-start fails
// when any failed; the boot's ensure serves on, and a launch that grants a failed module is refused, carrying its
// failure (R5 there).

import { constants } from 'node:fs';
import { lstat, open, readdir, readlink, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

import { hasErrno } from '../../shared/errno.js';

import {
  MANIFEST_FILE,
  parseAnyModuleManifest,
  type ModuleManifest,
  type TeamPackManifest,
} from '../../shared/modules.js';
import type { Logger } from '../log.js';
import { byCodeUnit } from '../../shared/order.js';
import type { HarnessPaths } from '../../shared/paths.js';
import { installModule, readHandle, type InstallIo, type InstallProps, type PackRuntime } from './install.js';

/** Who ensures the tree's modules: the repository root, the home's paths, the log, and the install's runtime steps. */
export interface EnsureTreeModulesProps {
  /** The repository root: its `modules/` folders are what ships (pack-portability, answered 7). */
  readonly root: string;
  readonly paths: Pick<HarnessPaths, 'home' | 'modulesDir'>;
  readonly logger: Logger;
  /** The install's progress and warnings, and its confirmation — always yes: the daemon acts for the owner's standing direction. */
  readonly io: Pick<InstallIo, 'progress' | 'warn'>;
  /**
   * colima up and the VM's `uname -m`, as a launch's container_runtime phase (R28) — a thunk like the pack
   * runtime's, so an ensure with nothing to install composes neither.
   */
  readonly vm: InstallProps['vm'] | (() => InstallProps['vm']);
  /**
   * The pack environments' runtime steps (3d-modeler R2 (c)), composed only when a module is actually installed —
   * a thunk, so an ensure that finds everything current composes no runtime at all. Unused by a module without
   * environments.
   */
  readonly packRuntime?: PackRuntime | (() => PackRuntime);
  /** The installer itself, injected so a test can count and inspect the installs. */
  readonly install?: (props: InstallProps) => Promise<unknown>;
  /**
   * The daemon's stop, for the boot's ensure (boot-module-ensure R6 as amended; the code review's R5-DESIGN-001):
   * once aborted, the ensure installs no further module and an install in flight stages nothing — each rejects with
   * the signal's reason. Absent for the CLI's auto-start, which runs before any daemon to stop.
   */
  readonly signal?: AbortSignal;
  /**
   * Which tree modules this ensure installs (host-pack-auto-install R2, R3): `others`, every one but the host packs —
   * the CLI's auto-start, and the boot's first stage; `hosts`, the host packs alone — the boot's second stage; `all`,
   * both. A module left out is not looked at at all: no install, no log line.
   */
  readonly which: 'all' | 'others' | 'hosts';
  /**
   * What an installed host pack lacks to work in this home, undefined when nothing (host-pack-auto-install R7:
   * `hostPackMissing`, composed with the home's cache and codesign): asked only of a host pack whose installed tree is
   * the tree's, and when it answers, the pack is installed again.
   */
  readonly hostMissing?: (installedDir: string, manifest: TeamPackManifest) => Promise<string | undefined>;
}

/** A tree module whose install failed, and its error (host-pack-auto-install R1). */
interface FailedModule {
  readonly id: string;
  readonly error: Error;
}

/** What the start ensured, for the log: the module ids installed now, those already current, and those that failed. */
export interface EnsuredModules {
  readonly installed: readonly string[];
  readonly unchanged: readonly string[];
  readonly failed: readonly FailedModule[];
}

/**
 * Whether a module is a TeamPack with a `host` environment: the pack the boot installs in its second stage and the
 * auto-start leaves to it (host-pack-auto-install R2, R3), and the one that never acts as installed from the tree
 * (its venv and models are made by its install): the ensure here, the daemon's module sources (compose.ts) and the
 * workflows' listing ask this one predicate.
 */
export function isHostPack(manifest: ModuleManifest): boolean {
  return manifest.kind === 'TeamPack' && manifest.python.some((env) => env.mode === 'host');
}

/**
 * Whether `path` is a directory: false when it does not exist (a folder removed between the listing and this stat,
 * or a module not installed yet) or is something else; any other failure (EACCES, EIO) throws, failing the start
 * naming the path, as the listing and the manifest read beside it do.
 */
async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** The most of a tree module.json the start reads: the installer's own cap on a manifest. */
const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;

/**
 * The bytes of the regular file at `path`, or undefined when it is anything else (the code review's R5-DESIGN-005: a
 * plain readFile of a FIFO waited forever for a writer, holding daemon.lock or every launch). It is opened once without
 * following a link and without waiting on a FIFO, and fstat of that descriptor must say a regular file, so a path
 * swapped after its lstat is caught too: a link (ELOOP) or a socket (ENXIO, EOPNOTSUPP), which no open succeeds on,
 * is undefined as well. A regular file over `maxBytes` throws naming it; any other failure (EACCES, EIO) is rethrown.
 */
async function regularFileBytes(path: string, maxBytes = Number.POSITIVE_INFINITY): Promise<Buffer | undefined> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (hasErrno(error, 'ELOOP', 'ENXIO', 'EOPNOTSUPP')) return undefined;
    throw error;
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) return undefined;
    if (stats.size > maxBytes)
      throw new Error(`${path} is ${String(stats.size)} bytes, over the cap of ${String(maxBytes)} bytes`);
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

/**
 * A tree module's module.json, parsed as JSON (helper of {@link treeModules}): undefined when there is none; throws
 * when it is not a regular file, is over {@link MAX_MANIFEST_BYTES} or does not read as JSON.
 */
async function treeManifest(file: string): Promise<{ readonly raw: unknown } | undefined> {
  let bytes: Buffer | undefined;
  try {
    bytes = await regularFileBytes(file, MAX_MANIFEST_BYTES);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  if (bytes === undefined) throw new Error(`${file} is not a regular file`);
  try {
    return { raw: JSON.parse(bytes.toString('utf8')) };
  } catch (error) {
    // The same wrap the tree pack loader gives the same file: the start fails naming it.
    throw new Error(`${file} does not read as JSON: ${(error as Error).message}`, { cause: error });
  }
}

/**
 * Every module the repository tree ships that the ensure can install from the tree alone, in folder order: the
 * TeamPacks and ToolModules. A CommandTool is skipped — its install needs a release archive by design (R28), which
 * the tree does not carry — and so is a ModelProvider, whose install may want keys its user sets; both stay
 * explicit `--install-module` work. A folder without a module.json is no module (the tree pack loader's rule) and
 * is skipped; one that does not parse throws — the start fails, as it already does when the definitions load the
 * same file.
 */
async function treeModules(root: string): Promise<{ readonly dir: string; readonly manifest: ModuleManifest }[]> {
  const dir = join(root, 'modules');
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; // a root with no modules/ ships none
    throw error;
  }
  names.sort(byCodeUnit);
  const out: { dir: string; manifest: ModuleManifest }[] = [];
  for (const name of names) {
    const moduleDir = join(dir, name);
    if (!(await isDirectory(moduleDir))) continue;
    const file = join(moduleDir, MANIFEST_FILE);
    const read = await treeManifest(file);
    if (read === undefined) continue; // a folder with no module.json is no module
    // Every folder parses, an Application too (docs/plans/archive/applications.md R54), which is served, never installed.
    const manifest = parseAnyModuleManifest(read.raw, file, name);
    if (manifest.kind !== 'TeamPack' && manifest.kind !== 'ToolModule') continue;
    out.push({ dir: moduleDir, manifest });
  }
  return out;
}

/**
 * Whether two module directories hold the same entries with the same bytes, compared by relative path: a regular
 * file by its sha256, a link by its target, never followed, and anything else — a FIFO, a socket, a device — by what
 * it is, never opened for reading, so each differs from a plain file. An entry that cannot be read (EACCES, EIO)
 * fails the ensure with that error, naming its path.
 */
async function sameModuleTree(a: string, b: string): Promise<boolean> {
  const walk = async (dir: string, prefix: string): Promise<Map<string, string>> => {
    const out = new Map<string, string>();
    for (const name of await readdir(dir)) {
      const path = join(dir, name);
      const key = prefix + name;
      const s = await lstat(path);
      if (s.isDirectory()) {
        for (const [k, v] of await walk(path, `${key}/`)) out.set(k, v);
      } else if (s.isSymbolicLink()) {
        out.set(key, `link → ${await readlink(path)}`);
      } else {
        const bytes = s.isFile() ? await regularFileBytes(path) : undefined;
        out.set(key, bytes === undefined ? 'not a regular file' : createHash('sha256').update(bytes).digest('hex'));
      }
    }
    return out;
  };
  const [aFiles, bFiles] = [await walk(a, ''), await walk(b, '')];
  if (aFiles.size !== bFiles.size) return false;
  for (const [path, digest] of aFiles) if (bFiles.get(path) !== digest) return false;
  return true;
}

/**
 * Whether `target`, a module's installed folder, holds the same entries with the same bytes as `source` (sameModuleTree);
 * false when nothing is installed there. `--install-module` asks it before its summary (InstallProps.current).
 */
export async function sameInstalledCopy(source: string, target: string): Promise<boolean> {
  return (await isDirectory(target)) && (await sameModuleTree(source, target));
}

/**
 * Why a tree module is installed now, or undefined when its installed copy is current (helper of
 * {@link ensureTreeModules}): absent; its files differ from the tree's (a pull changed what ships); or, for a host
 * pack, what it lacks to work in this home (R7 there).
 */
async function whyInstall(
  props: EnsureTreeModulesProps,
  dir: string,
  manifest: ModuleManifest,
): Promise<string | undefined> {
  const target = join(props.paths.modulesDir, manifest.id);
  if (!(await isDirectory(target))) return `module ${manifest.id}: not installed; installing the repository's copy\n`;
  if (!(await sameModuleTree(dir, target)))
    return `module ${manifest.id}: the repository's copy changed; installing it again\n`;
  if (manifest.kind !== 'TeamPack' || !isHostPack(manifest) || props.hostMissing === undefined) return undefined;
  const missing = await props.hostMissing(target, manifest);
  return missing === undefined ? undefined : `module ${manifest.id}: ${missing}; installing it again\n`;
}

/**
 * Installs every tree module the home lacks, and reinstalls every one whose installed copy differs from the tree's
 * (a pull changed what ships) or, for a host pack, does not work (R7 there) — those `which` names. Each install is the
 * CLI's own pipeline — checks, summary, hashed staging, promotion — confirmed without asking (the daemon acts for the
 * owner's standing direction, never beside an answering daemon). A module whose install fails is logged
 * `module.install_failed` and named in `failed`, and the ensure goes on to the next (host-pack-auto-install R1); the
 * stop's abort is no module's failure, and ends the ensure, rethrown.
 */
export async function ensureTreeModules(props: EnsureTreeModulesProps): Promise<EnsuredModules> {
  const install = props.install ?? installModule;
  // The thunks resolve per install: an ensure that finds everything current composes no runtime at all.
  const packRuntimeOf = () => (typeof props.packRuntime === 'function' ? props.packRuntime() : props.packRuntime);
  const vmOf = () => (typeof props.vm === 'function' ? props.vm() : props.vm);
  const installed: string[] = [];
  const unchanged: string[] = [];
  const failed: FailedModule[] = [];
  for (const { dir, manifest } of await treeModules(props.root)) {
    props.signal?.throwIfAborted();
    const host = isHostPack(manifest);
    if ((props.which === 'others' && host) || (props.which === 'hosts' && !host)) continue;
    const id = manifest.id;
    try {
      const why = await whyInstall(props, dir, manifest);
      if (why === undefined) {
        unchanged.push(id);
        continue;
      }
      props.io.progress(why);
      await install({
        source: dir,
        archive: undefined,
        root: props.root,
        home: props.paths.home,
        modulesDir: props.paths.modulesDir,
        logger: props.logger,
        io: { ...props.io, confirm: () => Promise.resolve(true) },
        vm: vmOf(),
        insideGitTree: () => Promise.resolve(false),
        beforeStaging: () => {
          props.signal?.throwIfAborted();
          return Promise.resolve(undefined);
        },
        readArchive: readHandle,
        packRuntime: packRuntimeOf(),
      });
      installed.push(id);
    } catch (error) {
      // The stop's abort ends the ensure: it is no module's failure (R1 there; boot-module-ensure R6).
      if (props.signal?.aborted === true) throw error;
      const failure = error instanceof Error ? error : new Error(String(error));
      props.logger.error('module.install_failed', { id, error: failure });
      failed.push({ id, error: failure });
    }
  }
  return { installed, unchanged, failed };
}
