// The archive that carries a recipe's documents into an agent's /workspace
// (docs/plans/archive/collaborating-agents.md R2): a POSIX ustar stream, fed to
// `docker cp -a - <container>:/workspace` between `docker create` and
// `docker start`. Written here rather than with a dependency (PRINCIPLES §7):
// regular files and the directories above them, nothing else — no links, no
// devices — each owned by the user the agent runs as, so its file tools can
// overwrite and append to them (R3), and each directory entry before its files.
// It also carries a folder member's base.bundle into /bundle (docs/plans/archive/coding-agent.md R12): one entry, root's at
// 0444, streamed from the daemon's own file. Its headers are the harness's one tar writer's (src/shared/tar-write.ts,
// docs/plans/archive/coding-team.md Answered 36), which holds every ustar field.

import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

import { ownedTarHeader, padOf, TAR_BLOCK, type TarOwner } from '../../shared/tar-write.js';

/** A file for the workspace: its path relative to /workspace, and its bytes. */
export interface WorkspaceFile {
  readonly path: string;
  readonly content: Uint8Array;
}

/** Who owns every entry: the uid and gid the agent's image runs as. */
export type ArchiveOwner = TarOwner;

const NAME_MAX = 100;

/**
 * The ustar archive of `files`, each directory on their paths first (mode 0755), then each file (mode 0644),
 * all owned by `owner` and dated `mtime` (seconds since the epoch). A path must be relative, plain, and at most
 * 100 bytes (the recipe schema's DOCUMENT_PATH already ensures it); anything else is a defect and throws.
 */
export function workspaceArchive(files: readonly WorkspaceFile[], owner: ArchiveOwner, mtime: number): Buffer {
  const blocks: Buffer[] = [];
  const dirs = new Set<string>();
  for (const file of files) {
    const parts = file.path.split('/');
    if (
      file.path.startsWith('/') ||
      parts.some((p) => p === '' || p === '.' || p === '..') ||
      Buffer.byteLength(file.path) > NAME_MAX
    ) {
      throw new Error(
        `workspace archive: "${file.path}" is not a plain relative path of at most ${String(NAME_MAX)} bytes`,
      );
    }
    for (let i = 1; i < parts.length; i += 1) {
      const dir = `${parts.slice(0, i).join('/')}/`;
      if (dirs.has(dir)) continue;
      dirs.add(dir);
      blocks.push(ownedTarHeader(dir, '5', 0o755, 0, mtime, owner));
    }
    blocks.push(ownedTarHeader(file.path, '0', 0o644, file.content.byteLength, mtime, owner));
    blocks.push(Buffer.from(file.content));
    const pad = padOf(file.content.byteLength);
    if (pad > 0) blocks.push(Buffer.alloc(pad));
  }
  // The end of the archive: two zero blocks.
  blocks.push(Buffer.alloc(2 * TAR_BLOCK));
  return Buffer.concat(blocks);
}

/** The bundle's name in the container's /bundle (R12). */
const BUNDLE_NAME = 'base.bundle';
/** Root, which owns /bundle/base.bundle. */
const ROOT: ArchiveOwner = { uid: 0, gid: 0 };
/** How much of the bundle is read at a time. */
const READ_CHUNK = 1_048_576;

/**
 * The ustar archive of one entry, `base.bundle`, owned by root at mode 0444 and dated `mtime`, its bytes streamed from
 * `path` (docs/plans/archive/coding-agent.md R12). `path` is opened without following a link and must be a regular file; a
 * file that ends before the size it had when opened throws, naming it, since its header has already been sent.
 */
export async function* bundleArchive(path: string, mtime: number): AsyncIterable<Uint8Array> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW).catch((error: unknown) => {
    // O_NOFOLLOW on a link is ELOOP: the link is refused as not a regular file, as a device or folder is below.
    if (error instanceof Error && 'code' in error && error.code === 'ELOOP')
      throw new Error(`bundle archive: ${path} is not a regular file`);
    throw error;
  });
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new Error(`bundle archive: ${path} is not a regular file`);
    const size = info.size;
    yield ownedTarHeader(BUNDLE_NAME, '0', 0o444, size, mtime, ROOT);
    let sent = 0;
    while (sent < size) {
      const buffer = Buffer.alloc(Math.min(READ_CHUNK, size - sent));
      const { bytesRead } = await file.read(buffer, 0, buffer.byteLength, sent);
      if (bytesRead === 0)
        throw new Error(`bundle archive: ${path} changed while it was read (${String(size)} bytes when opened)`);
      sent += bytesRead;
      yield buffer.subarray(0, bytesRead);
    }
    yield Buffer.alloc(padOf(size) + 2 * TAR_BLOCK);
  } finally {
    await file.close();
  }
}
