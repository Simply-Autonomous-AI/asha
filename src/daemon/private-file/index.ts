// Writing a secret to a file only this user can read (PRINCIPLES §13: a name
// nobody else holds, promoted on success). The content is written in full to
// a new file opened `wx` with mode 0600 under a unique name beside the target,
// then renamed over the target — so neither a stale file's mode (a file left
// by a killed daemon may be 0644) nor a half-written file is ever seen.

import { randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { open, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

/**
 * A failed write whose temporary could not be removed either: the write's own error is its `cause`, the removal's
 * is `cleanup`, so neither replaces the other (PRINCIPLES §11).
 */
export class TemporaryNotRemoved extends Error {
  constructor(
    readonly temp: string,
    readonly cleanup: unknown,
    options: { readonly cause: unknown },
  ) {
    // Node's fs rejects with Errors only: both are read as such.
    super(
      `${(options.cause as Error).message}; and the temporary ${temp} could not be removed: ${(cleanup as Error).message}`,
      options,
    );
    this.name = 'TemporaryNotRemoved';
  }
}

/**
 * A write whose rename succeeded but whose directory's sync then failed: `target` holds the new content, and only
 * the rename's durability is in doubt. A caller that acts on whether the rename happened (the state store's pointer,
 * agent-persistence R4) reads this, never a plain rejection, as "renamed". The sync's own error is the `cause`.
 */
export class ReplacedNotSynced extends Error {
  constructor(
    readonly target: string,
    options: { readonly cause: unknown },
  ) {
    // Node's fs throws Errors only: the sync's is read as such.
    super(`${target} was replaced, but syncing its directory failed: ${(options.cause as Error).message}`, options);
    this.name = 'ReplacedNotSynced';
  }
}

/** Syncs a file's directory after a rename into it, so the rename itself survives a crash (a directory, opened for reading, takes fsyncSync on darwin and linux). */
function fsyncDir(dir: string): void {
  const fd = openSync(dir, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** The directory sync after a rename into it: its failure is ReplacedNotSynced, the target already replaced. */
function syncAfterRename(target: string): void {
  try {
    fsyncDir(dirname(target));
  } catch (error) {
    throw new ReplacedNotSynced(target, { cause: error });
  }
}

/**
 * Writes `content` to `target` as a new 0600 file: in full to a unique temporary beside it (opened `wx`), fsynced,
 * then renamed over it, the directory synced after the rename. A failure before the rename removes the temporary and
 * rethrows the failure itself, or, when the removal fails too, TemporaryNotRemoved carrying both; a failure of the
 * directory's sync after it is ReplacedNotSynced (the target already holds the new content, R2-DESIGN-040).
 */
export async function writePrivateFile(target: string, content: string): Promise<void> {
  const temp = join(
    dirname(target),
    `.${basename(target)}.${String(process.pid)}.${randomBytes(8).toString('hex')}.tmp`,
  );
  const handle = await open(temp, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(content);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, target);
  } catch (error) {
    // The temporary file must not outlive a failed write; the original error is what the caller sees — as the cause
    // of TemporaryNotRemoved when the removal fails too.
    try {
      await rm(temp, { force: true });
    } catch (cleanup) {
      throw new TemporaryNotRemoved(temp, cleanup, { cause: error });
    }
    throw error;
  }
  syncAfterRename(target);
}

/**
 * writePrivateFile, synchronously: for a write that nothing may interleave with, such as the stop's daemon.json, which
 * must say `stopping` before the control API answers 503 within the same turn of the event loop (debt-paydown R14).
 * As the async form: wx, 0600, the file fsynced, atomic rename, the directory synced after it, no temp left.
 */
export function writePrivateFileSync(target: string, content: string): void {
  const temp = join(
    dirname(target),
    `.${basename(target)}.${String(process.pid)}.${randomBytes(8).toString('hex')}.tmp`,
  );
  const fd = openSync(temp, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, content);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, target);
  } catch (error) {
    try {
      rmSync(temp, { force: true });
    } catch (cleanup) {
      throw new TemporaryNotRemoved(temp, cleanup, { cause: error });
    }
    throw error;
  }
  syncAfterRename(target);
}
