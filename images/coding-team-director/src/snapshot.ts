// The coding team director's install snapshot and size sum (docs/plans/archive/coding-team.md R36, R4, R8). The install
// manifest lists every ignored path under /repo with its type and mode, a file's size and sha256 and a link's target,
// and one sha256 over that list; a folder's size is never in it, or a restored tree would never match (Q13). The
// snapshot is a copy of the ignored paths in /director/installed/; before every command of record, and after every
// member session and every command of record, the director makes the ignored paths equal to it: when the list's sha256
// differs, every ignored path is deleted and the snapshot copied back. Every walk here is by lstat: no symbolic link is
// followed, and anything but a regular file, a folder or a link is a stray entry, which fails the session or command
// that left it (R4). Wired into nothing yet: the director's protocol is this plan's step 7.

import { createHash } from 'node:crypto';
import { cpSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { byCodeUnit } from '../../../src/shared/order.js';

/** The most everything under /repo may hold at any step's end (R8): 16 GiB since the owner, 2026-11-28 (2 GiB before). */
export const WORKSPACE_MAX_BYTES = 17_179_869_184;

/** One entry of the manifest: a folder by its type and mode alone, a file with its size and sha256, a link its target. */
type ManifestEntry =
  | { readonly path: string; readonly type: 'dir'; readonly mode: number }
  | {
      readonly path: string;
      readonly type: 'file';
      readonly mode: number;
      readonly size: number;
      readonly sha256: string;
    }
  | { readonly path: string; readonly type: 'link'; readonly target: string };

/** The install manifest (R36): its entries sorted by path, one sha256 over them, and the bytes its files hold. */
export interface Manifest {
  readonly entries: readonly ManifestEntry[];
  readonly sha256: string;
  readonly bytes: number;
}

/** An entry that is no regular file, folder or link (a FIFO, a socket, a device): never read, and its step failed (R4). */
export class StrayEntry extends Error {
  constructor(readonly path: string) {
    super(`${path} is not a regular file, a folder or a symbolic link`);
    this.name = 'StrayEntry';
  }
}

/**
 * A path to restore lies under a parent that is no folder, a symbolic link above all: restoring it would delete or
 * write outside /repo, so nothing is restored and the step fails (R4; the review's R1-SECURITY-001).
 */
export class LinkedParent extends Error {
  constructor(
    readonly path: string,
    readonly parent: string,
  ) {
    super(`${path} lies under ${parent}, which is not a folder: nothing under /repo is restored through a link`);
    this.name = 'LinkedParent';
  }
}

/** The permission bits and the set-id and sticky bits of a mode, without its type. */
const MODE_BITS = 0o7777;

/** The prefix of an ignored entry in porcelain v1: `!! node_modules/`. */
const IGNORED_PREFIX = '!! ';

/**
 * The one trailing slash git gives an ignored folder: "node_modules/" loses it, "a/b" has none to lose
 * (https://regex101.com/?regex=%2F%24&testString=node_modules%2F).
 */
const TRAILING_SLASH = /\/$/;

/** Whether a porcelain v1 record's status names a rename or a copy, whose source is the next record. */
function carriesSource(record: string): boolean {
  const status = record.slice(0, 2);
  return status.includes('R') || status.includes('C');
}

/** The ignored paths of `git status --porcelain=v1 -z --ignored`'s output, each without a trailing slash, sorted. */
export function ignoredPaths(statusZ: string): readonly string[] {
  // Read in order: a rename's or copy's source is the record after it, which is no entry of its own.
  const read = statusZ.split('\0').reduce<{ readonly paths: readonly string[]; readonly skip: boolean }>(
    (state, record) => {
      if (state.skip) return { paths: state.paths, skip: false };
      if (record.startsWith(IGNORED_PREFIX))
        return {
          paths: [...state.paths, record.slice(IGNORED_PREFIX.length).replace(TRAILING_SLASH, '')],
          skip: false,
        };
      return { paths: state.paths, skip: carriesSource(record) };
    },
    { paths: [], skip: false },
  );
  return [...read.paths].sort(byCodeUnit);
}

/** A file's sha256, hex. */
function fileSha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/** The entries under `root/relative`, itself included, by lstat; throws StrayEntry for any other type. */
function walk(root: string, relative: string, into: ManifestEntry[]): void {
  const full = join(root, relative);
  const stat = lstatSync(full);
  if (stat.isSymbolicLink()) into.push({ path: relative, type: 'link', target: readlinkSync(full) });
  else if (stat.isFile())
    into.push({ path: relative, type: 'file', mode: stat.mode & MODE_BITS, size: stat.size, sha256: fileSha256(full) });
  else if (stat.isDirectory()) {
    into.push({ path: relative, type: 'dir', mode: stat.mode & MODE_BITS });
    readdirSync(full)
      .sort(byCodeUnit)
      .forEach((name) => {
        walk(root, `${relative}/${name}`, into);
      });
  } else throw new StrayEntry(relative);
}

/** Whether `path` names an entry, by lstat: a dangling link exists. */
function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** The manifest of `paths` under `root` (R36); a path that is gone is no entry. */
export function listManifest(root: string, paths: readonly string[]): Manifest {
  const entries: ManifestEntry[] = [];
  [...paths].sort(byCodeUnit).forEach((path) => {
    if (exists(join(root, path))) walk(root, path, entries);
  });
  entries.sort((a, b) => byCodeUnit(a.path, b.path));
  const bytes = entries.reduce((sum, e) => sum + (e.type === 'file' ? e.size : 0), 0);
  const sha256 = createHash('sha256').update(JSON.stringify(entries)).digest('hex');
  return { entries, sha256, bytes };
}

/** The snapshot of the install (R36): the ignored paths it was taken of and their manifest. */
export interface Snapshot {
  readonly paths: readonly string[];
  readonly manifest: Manifest;
}

/** The empty snapshot of a run with no install (R36). */
export const NO_SNAPSHOT: Snapshot = {
  paths: [],
  manifest: listManifest('/', []),
};

/** Copies `paths` from `from` to `to`, links as links (no link followed), the folders above each made first. */
function copyPaths(from: string, to: string, paths: readonly string[]): void {
  paths.forEach((path) => {
    mkdirSync(dirname(join(to, path)), { recursive: true });
    cpSync(join(from, path), join(to, path), {
      recursive: true,
      verbatimSymlinks: true,
      errorOnExist: true,
      force: false,
    });
  });
}

/** Removes each of `paths` under `root`, whatever it is; rm follows no link. */
function removeAll(root: string, paths: readonly string[]): void {
  paths.forEach((path) => {
    rmSync(join(root, path), { recursive: true, force: true });
  });
}

/** Removes every entry of `dir`, which stays; rm follows no link. */
function emptyFolder(dir: string): void {
  removeAll(dir, readdirSync(dir));
}

/**
 * Takes the snapshot (R36): the manifest of the ignored paths under `root`, then a copy of them in `snapshotDir`,
 * emptied first. Throws StrayEntry before anything is copied when an ignored path holds one.
 */
export function takeSnapshot(root: string, snapshotDir: string, paths: readonly string[]): Snapshot {
  const manifest = listManifest(root, paths);
  emptyFolder(snapshotDir);
  copyPaths(root, snapshotDir, paths);
  return { paths: [...paths].sort(byCodeUnit), manifest };
}

/**
 * Throws LinkedParent when a parent folder of any of `paths` under `root` is no folder, by lstat of each component in
 * turn: no link above a path is followed. A component that is gone ends the check, the folders above being made afresh.
 */
function refuseLinkedParents(root: string, paths: readonly string[]): void {
  paths.forEach((path) => {
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i += 1) {
      const parent = parts.slice(0, i).join('/');
      const full = join(root, parent);
      if (!exists(full)) return;
      if (!lstatSync(full).isDirectory()) throw new LinkedParent(path, parent);
    }
  });
}

/** What making the ignored paths equal to the snapshot did. */
export type Equalized = 'unchanged' | 'restored';

/**
 * Makes the ignored paths under `root` equal to the snapshot (R36): `ignoredNow` is git's list now. When their manifest's
 * sha256 is the snapshot's, nothing changes; otherwise, or when one holds a stray entry, every ignored path now is
 * deleted and the snapshot's paths are copied back. The copies are root's: the caller's restore ends with the chown.
 * Throws LinkedParent, deleting and writing nothing, when any of those paths lies under a parent that is no folder.
 */
export function equalize(
  root: string,
  snapshotDir: string,
  snapshot: Snapshot,
  ignoredNow: readonly string[],
): Equalized {
  refuseLinkedParents(root, [...ignoredNow, ...snapshot.paths]);
  let now: Manifest | undefined;
  try {
    now = listManifest(root, ignoredNow);
  } catch (error) {
    if (!(error instanceof StrayEntry)) throw error;
  }
  if (now?.sha256 === snapshot.manifest.sha256) return 'unchanged';
  removeAll(root, [...ignoredNow, ...snapshot.paths]);
  copyPaths(snapshotDir, root, snapshot.paths);
  return 'restored';
}
