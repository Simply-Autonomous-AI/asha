// A job's folder as the daemon touches it (docs/plans/archive/resource-scheduler.md R15, R18, R21, R27, R30; the short review
// of steps 3–6's R1-SECURITY-001). The folder is `<work>/jobs/<id>/`, and `<work>` is its environment's one read-write
// folder (R36): the environment's server and every job of it can write anything below `<work>`, swap `jobs/`, the job
// folder or any part of it for a symbolic link, at any time. The daemon is unsandboxed, so it follows no link there:
// every folder is opened by a path built on `<work>`'s realpath with darwin's O_NOFOLLOW_ANY, which fails on a link in
// any component; every file is created O_EXCL through the same flag; and each such path is checked, after its open,
// to be its own realpath, inside the job's folder. A link is refused as JobFolderRefused, naming the path.
//
// What a process can still do — swap a part for a link and back between a check and the path-based call after it
// (mkdir, rmdir, unlink: Node has no `*at` calls) — is registered in D223: at most an empty folder made, or one entry
// of a name the daemon listed in the job's own folder removed, elsewhere.

import { constants, type Stats } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rmdir, unlink, type FileHandle } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';

import type { JobFolders } from './store.js';

/**
 * darwin's `O_NOFOLLOW_ANY` (`#define O_NOFOLLOW_ANY 0x20000000`, `usr/include/sys/fcntl.h:159` of the macOS SDK, as
 * `modules/plugins.ts` cites it): an open fails ELOOP when any component of its path is a symbolic link. A job runs
 * only on macOS, as a host call does.
 */
const O_NOFOLLOW_ANY = 0x2000_0000;
/** A private folder's and file's modes (R18). */
const PRIVATE_DIR = 0o700;
const PRIVATE_FILE = 0o600;
/** The copy's read size: 1 MiB. */
const CHUNK = 1_048_576;

/** A daemon operation on a job's folder refused: a link, or something that is not a folder, where a folder must be. */
export class JobFolderRefused extends Error {
  constructor(
    readonly path: string,
    why: string,
  ) {
    super(`${path} ${why}: a job's folder is never followed through a link (R18)`);
    this.name = 'JobFolderRefused';
  }
}

/** One job's folder with its environment's work folder resolved: every path below is `root`'s, no link in it. */
interface Real {
  /** The realpath of the environment's work folder: the parts above it are the daemon's, never a sandbox's. */
  readonly root: string;
  /** `at` of the job's folders, rebuilt on `root`. */
  readonly of: (at: string) => string;
}

/** `folders` rebuilt on the realpath of their environment's work folder (`<work>/jobs/<id>/`'s grandparent). */
async function real(folders: JobFolders): Promise<Real> {
  const work = dirname(dirname(folders.dir));
  await mkdir(work, { recursive: true, mode: PRIVATE_DIR });
  const root = await realpath(work);
  return {
    root,
    of: (at) => {
      const rel = relative(work, at);
      if (rel === '' || rel.startsWith(`..${sep}`) || rel === '..' || isAbsolute(rel))
        throw new JobFolderRefused(at, `is not inside ${work}`);
      return join(root, rel);
    },
  };
}

/**
 * Opens `at`, below `root`, reached through no link (O_NOFOLLOW_ANY; O_NONBLOCK so a FIFO planted there never holds the
 * daemon), and checks it is its own realpath; undefined when it does not exist. ELOOP or ENOTDIR is a JobFolderRefused.
 */
async function openUnfollowed(root: string, at: string, flags = constants.O_RDONLY): Promise<FileHandle | undefined> {
  let handle: FileHandle;
  try {
    handle = await open(at, flags | O_NOFOLLOW_ANY | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return undefined;
    if (code === 'ELOOP') throw new JobFolderRefused(at, 'is reached through a link');
    if (code === 'ENOTDIR') throw new JobFolderRefused(at, 'is reached through something that is not a folder');
    throw error;
  }
  try {
    const resolved = await realpath(at);
    if (resolved !== at || !resolved.startsWith(`${root}${sep}`))
      throw new JobFolderRefused(at, `resolves to ${resolved}, outside the job's own folder`);
  } catch (error) {
    await handle.close();
    throw error;
  }
  return handle;
}

/** `at`'s own stat, reached through no link, or undefined when it does not exist. */
async function statUnfollowed(root: string, at: string): Promise<Stats | undefined> {
  const handle = await openUnfollowed(root, at);
  if (handle === undefined) return undefined;
  try {
    return await handle.stat();
  } finally {
    await handle.close();
  }
}

/** Checks `at` is a folder reached through no link; undefined when it does not exist. */
async function folderUnfollowed(root: string, at: string): Promise<true | undefined> {
  const info = await statUnfollowed(root, at);
  if (info === undefined) return undefined;
  if (!info.isDirectory()) throw new JobFolderRefused(at, 'is not a folder');
  return true;
}

/**
 * Makes the folder `at`, 0700 whatever the umask: its parent checked first, then `at` itself after the mkdir, its mode
 * set through that descriptor. `exclusive` refuses one that is there already.
 */
async function makeFolder(root: string, at: string, exclusive: boolean): Promise<void> {
  if (dirname(at) !== root && (await folderUnfollowed(root, dirname(at))) === undefined)
    throw new JobFolderRefused(dirname(at), 'does not exist');
  try {
    await mkdir(at, { mode: PRIVATE_DIR });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    // A link there is refused as one; anything else there, when it must be new, as being there.
    if (exclusive && (await statUnfollowed(root, at)) !== undefined) throw new JobFolderRefused(at, 'is there already');
  }
  const handle = await openUnfollowed(root, at, constants.O_RDONLY | constants.O_DIRECTORY);
  if (handle === undefined) throw new JobFolderRefused(at, 'was removed as it was made');
  try {
    await handle.chmod(PRIVATE_DIR);
  } finally {
    await handle.close();
  }
}

/**
 * Removes everything in the folder `at`, keeping it, following no link: a link in it is unlinked as itself, never
 * followed; a folder in it is emptied the same way and removed; the folder's own path checked before each removal.
 */
async function emptyIn(root: string, at: string): Promise<void> {
  if ((await folderUnfollowed(root, at)) === undefined) return;
  for (const name of await readdir(at)) {
    const entry = join(at, name);
    await folderUnfollowed(root, at);
    const info = await lstat(entry);
    if (info.isDirectory()) {
      await emptyIn(root, entry);
      await folderUnfollowed(root, at);
      await rmdir(entry);
    } else await unlink(entry);
  }
}

/** The job's folders made, each 0700 (R18): `jobs/`, the job's folder, `in/`, `out/`, `work/`; an existing one kept. */
export async function makeJobFolders(folders: JobFolders): Promise<void> {
  const { root, of } = await real(folders);
  for (const at of [dirname(folders.dir), folders.dir, folders.in, folders.out, folders.work])
    await makeFolder(root, of(at), false);
}

/** Empties the folder `at` of the job's folders, keeping it (R21's void `out/`, R27's new attempt's `in/` and `out/`). */
export async function emptyJobFolder(folders: JobFolders, at: string): Promise<void> {
  const { root, of } = await real(folders);
  await emptyIn(root, of(at));
}

/** Removes the job's folder (R30); one already gone is no error. */
export async function removeJobFolder(folders: JobFolders): Promise<void> {
  const { root, of } = await real(folders);
  const dir = of(folders.dir);
  if ((await folderUnfollowed(root, dir)) === undefined) return;
  await emptyIn(root, dir);
  await folderUnfollowed(root, dirname(dir));
  await rmdir(dir);
}

/** One sealed file to copy (R15): its path in the sealed `out/`, `/`-separated, and the size its record holds. */
interface SealedFile {
  readonly path: string;
  readonly size: number;
}

/**
 * R15's copy into `<in>/<name>/`, made fresh (one there already is refused), each folder above it in `name` made where
 * it is not there (`sets/0` of a `jobs` argument, R15a): each file of `sealed` created O_EXCL
 * through no link and filled through that descriptor, its size then checked against the record, every folder on its
 * way made as above. `signal` abandons the copy where it is (its bound). Answers the folder, as the job is given it;
 * `owner` leads a size's mismatch (`job <id>'s`).
 */
export async function copyIntoJob(
  folders: JobFolders,
  name: string,
  sealed: string,
  files: readonly SealedFile[],
  signal: AbortSignal,
  owner: string,
): Promise<string> {
  const { root, of } = await real(folders);
  const into = join(folders.in, name);
  const above = name.split('/');
  for (let depth = 1; depth < above.length; depth += 1)
    await makeFolder(root, of(join(folders.in, ...above.slice(0, depth))), false);
  await makeFolder(root, of(into), true);
  for (const file of files) {
    signal.throwIfAborted();
    const parts = file.path.split('/');
    for (let depth = 1; depth < parts.length; depth += 1)
      await makeFolder(root, of(join(into, ...parts.slice(0, depth))), false);
    const to = of(join(into, ...parts));
    const target = await openUnfollowed(root, to, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL).catch(
      (error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new JobFolderRefused(to, 'is there already');
        throw error;
      },
    );
    if (target === undefined) throw new JobFolderRefused(to, 'could not be made');
    try {
      await target.chmod(PRIVATE_FILE);
      // The sealed copy is the daemon's own (R35), outside every sandbox: opened O_NOFOLLOW all the same.
      const source = await open(join(sealed, ...parts), constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        await copyBytes(source, target, signal);
      } finally {
        await source.close();
      }
      const size = (await target.stat()).size;
      if (size !== file.size)
        throw new Error(`${owner} ${file.path} is ${String(size)} bytes, and its record says ${String(file.size)}`);
    } finally {
      await target.close();
    }
  }
  return into;
}

/** Every byte of `source` written to `target`, through their descriptors; `signal` checked before each read. */
async function copyBytes(source: FileHandle, target: FileHandle, signal: AbortSignal): Promise<void> {
  const buffer = Buffer.allocUnsafe(CHUNK);
  for (;;) {
    signal.throwIfAborted();
    const { bytesRead } = await source.read(buffer, 0, CHUNK, null);
    if (bytesRead === 0) return;
    for (let written = 0; written < bytesRead;)
      written += (await target.write(buffer, written, bytesRead - written)).bytesWritten;
  }
}

/**
 * A file of a job's sealed output by its recorded path (resource-scheduler R39): `path`, `/`-separated, under the
 * realpath of `sealed`, reached through no link (O_NOFOLLOW_ANY) and a regular file. No byte of it is read: nothing
 * sandboxed can have written it (R35). Answers its path, as a server is started on it; a link, something that is not a
 * file, or a path that is not plain and relative is refused as JobFolderRefused naming it.
 */
export async function sealedFileUnfollowed(sealed: string, path: string): Promise<string> {
  const { at, handle } = await sealedOpened(sealed, path);
  try {
    if (!(await handle.stat()).isFile()) throw new JobFolderRefused(at, 'is not a file');
  } finally {
    await handle.close();
  }
  return at;
}

/**
 * A file of a job's sealed output opened for reading by sealedFileUnfollowed's rules, non-blocking: for the run-model
 * route's read of its GGUF header (model-training-team R33 (4), (5)), the one read of a sealed file's bytes. The
 * caller closes it, and checks that it is a regular file.
 */
export async function openSealedFile(sealed: string, path: string): Promise<FileHandle> {
  return (await sealedOpened(sealed, path)).handle;
}

async function sealedOpened(
  sealed: string,
  path: string,
): Promise<{ readonly at: string; readonly handle: FileHandle }> {
  const parts = path.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..'))
    throw new JobFolderRefused(path, 'is not a plain relative path');
  const root = await realpath(sealed);
  const at = join(root, ...parts);
  const handle = await openUnfollowed(root, at);
  if (handle === undefined) throw new JobFolderRefused(at, 'does not exist');
  return { at, handle };
}
