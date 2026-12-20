// Chat's one-shot per-person erase (docs/plans/chat.md; part 3 tasks, 1.7, T5b; R114, R126 O13): run as
// `erase-user --channel <c> --user <u>` over the persisted folder (T7 extracts the saved copy there), it deletes that
// person's file and its copy in flight and opens no database, so every other file stays the same file and the daemon's
// check of the erase (`subsetProblem`) holds. The memory image's erase is its pattern (images/memory/src/memory/persisted.ts).

import { lstat, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { NAME_PATTERN } from '../../../src/shared/protocol.js';
import { fileOf } from './store.js';

/** What was erased: the files and their bytes. */
interface Erased {
  readonly files: number;
  readonly bytes: number;
}

/** Arguments the erase mode does not take: exit 2. */
class EraseUsage extends Error {
  override readonly name = 'EraseUsage';
}

/** The erase mode's arguments: exactly `erase-user --channel <c> --user <u>`; otherwise EraseUsage, saying what is wrong. */
function parseEraseArgs(argv: readonly string[]): { readonly channel: string; readonly user: string } {
  const [mode, channelFlag, channel, userFlag, user, ...rest] = argv;
  if (mode !== 'erase-user' || channelFlag !== '--channel' || userFlag !== '--user' || rest.length > 0)
    throw new EraseUsage('usage: erase-user --channel <channel> --user <user>');
  if (channel === undefined || !NAME_PATTERN.test(channel)) throw new EraseUsage('the channel is not a channel name');
  if (user === undefined || !NAME_PATTERN.test(user)) throw new EraseUsage('the user is not a user ID');
  return { channel, user };
}

/**
 * Deletes the person's file, its `.partial` and that copy's `-journal` from `root`, counting each regular file and its
 * bytes, reading none. A file that is not there is nothing to erase (0 and 0, also for a `root` that is not there); a name
 * that is there and is not a regular file, or any failure to delete, rejects.
 */
export async function eraseUser(root: string, user: string): Promise<Erased> {
  let files = 0;
  let bytes = 0;
  for (const name of [`${fileOf(user)}.partial`, `${fileOf(user)}.partial-journal`, fileOf(user)]) {
    const path = join(root, name);
    let size: number;
    try {
      const found = await lstat(path);
      if (!found.isFile()) throw new Error(`${name} is not a file`);
      size = found.size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    await rm(path);
    files += 1;
    bytes += size;
  }
  return { files, bytes };
}

/**
 * The erase mode, whole: exactly one line on stdout, `{"erased":{"files":n,"bytes":b}}`, and exit 0; 2 for arguments it
 * does not take; 1 for any other failure. A failure is one JSON line on stderr naming the file, never the user.
 */
export async function runEraseMode(
  argv: readonly string[],
  io: { readonly root: string; readonly stdout: (text: string) => void; readonly stderr: (text: string) => void },
): Promise<number> {
  let args: { readonly channel: string; readonly user: string };
  try {
    args = parseEraseArgs(argv);
  } catch (error) {
    if (!(error instanceof EraseUsage)) throw error;
    io.stderr(`${JSON.stringify({ level: 'error', event: 'chat.erase_failed', error: error.message })}\n`);
    return 2;
  }
  try {
    const erased = await eraseUser(io.root, args.user);
    io.stdout(`${JSON.stringify({ erased: { files: erased.files, bytes: erased.bytes } })}\n`);
    return 0;
  } catch (error) {
    io.stderr(
      `${JSON.stringify({ level: 'error', event: 'chat.erase_failed', file: fileOf(args.user), error: error instanceof Error ? error.message : String(error) })}\n`,
    );
    return 1;
  }
}
