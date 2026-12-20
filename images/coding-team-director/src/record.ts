// The director's record packed for the copy-out (docs/plans/archive/coding-team.md R21, R5; Answered 36 and 37): every folder
// and regular file under /director/record/, found by lstat and never through a link, written in code-unit order as one
// uncompressed tar by the harness's one tar writer (src/shared/tar-write.ts) at RECORD_ARCHIVE, root's at 0400, with
// exclusive create. Each entry's name must meet R21's names rule and the record must hold at most 10,000 entries and
// pack to a tar of at most 64 MiB, headers, padding and end included, the bounds the daemon reads it by: the director
// wrote every file of its record itself, so a name or an entry past them is the director's own defect and throws,
// before anything is written.

import { constants } from 'node:fs';
import { lstat, open, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { RECORD_MAX_BYTES, RECORD_MAX_ENTRIES, RECORD_NAME } from '../../../src/shared/coding-team-record.js';
import { byCodeUnit } from '../../../src/shared/order.js';
import { padOf, TAR_BLOCK, tarDirectory, tarEntryHeader } from '../../../src/shared/tar-write.js';

/** The archive's mode: root's, read-only. */
const ARCHIVE_MODE = 0o400;
/** Every entry's modification time: none, so the same record packs to the same bytes. */
const MTIME = 0;

/** One entry of the record, by its name relative to the record's folder. */
type Entry =
  | { readonly name: string; readonly type: 'directory' }
  | { readonly name: string; readonly type: 'file'; readonly size: number };

/** Every entry under `dir` by lstat, folders before what they hold, in code-unit order; anything else throws. */
async function entriesUnder(dir: string, prefix: string, out: Entry[]): Promise<void> {
  for (const name of (await readdir(dir)).sort(byCodeUnit)) {
    const relative = prefix === '' ? name : `${prefix}/${name}`;
    if (!RECORD_NAME.test(relative))
      throw new Error(`the director's record holds ${JSON.stringify(relative)}, which R21's names rule refuses`);
    const info = await lstat(join(dir, name));
    if (info.isDirectory()) {
      out.push({ name: relative, type: 'directory' });
      await entriesUnder(join(dir, name), relative, out);
    } else if (info.isFile()) out.push({ name: relative, type: 'file', size: info.size });
    else throw new Error(`the director's record holds ${JSON.stringify(relative)}, which is no regular file or folder`);
  }
}

/** An entry's header as the pack writes it. */
function headerOf(entry: Entry): Buffer {
  return entry.type === 'directory'
    ? tarDirectory(entry.name, MTIME)
    : tarEntryHeader(entry.name, 'file', entry.size, MTIME);
}

/** The record's entries, checked against R21's bounds, the tar's whole size among them, before anything is written. */
async function recordEntries(recordDir: string): Promise<readonly Entry[]> {
  const entries: Entry[] = [];
  await entriesUnder(recordDir, '', entries);
  if (entries.length > RECORD_MAX_ENTRIES)
    throw new Error(`the director's record holds ${String(entries.length)} entries, more than 10,000`);
  // The tar's own size, headers, padding and end included, is what the daemon bounds (src/daemon/repo/record.ts).
  const bytes = entries.reduce(
    (sum, e) => sum + headerOf(e).length + (e.type === 'file' ? e.size + padOf(e.size) : 0),
    0,
  );
  const tar = bytes + 2 * TAR_BLOCK;
  if (tar > RECORD_MAX_BYTES)
    throw new Error(`the director's record packs to ${String(tar)} bytes of tar, more than 64 MiB`);
  return entries;
}

/**
 * Packs `recordDir` into one tar at `archive` (R21), created exclusively at 0400: each folder, then each file's header,
 * bytes and padding, then the end marker. A file whose size changed since it was listed throws.
 */
export async function packRecord(recordDir: string, archive: string): Promise<void> {
  const entries = await recordEntries(recordDir);
  const out = await open(
    archive,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    ARCHIVE_MODE,
  );
  try {
    for (const entry of entries) {
      if (entry.type === 'directory') {
        await out.write(headerOf(entry));
        continue;
      }
      const content = await readFile(join(recordDir, entry.name));
      if (content.length !== entry.size)
        throw new Error(`the director's record file ${JSON.stringify(entry.name)} changed while it was packed`);
      await out.write(tarEntryHeader(entry.name, 'file', content.length, MTIME));
      await out.write(content);
      await out.write(Buffer.alloc(padOf(content.length)));
    }
    await out.write(Buffer.alloc(2 * TAR_BLOCK));
  } finally {
    await out.close();
  }
}
