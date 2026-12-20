// The one store and the one map of live replies of Chat's process (docs/plans/chat.md; part 3 tasks, T5b; R172): made by
// one opening, `openWorld(folder)`, which run.ts makes before the agent serves, over the persisted folder it is given
// (`/workspace` in the image, another folder for a test's child), a temporary folder of its own and each person's limit;
// never when this file loads. T8's routes and T18's loop take both from `world()`, which refuses before the opening.
//
// Loaded by `node --experimental-strip-types` (api.ts reaches it through the routes): `import type`, no enum, no parameter
// property; loading it loads no node:sqlite.

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { isSharedUser } from '../../../src/shared/shared-user.js';
import { Live } from './live.js';
import { openStore } from './store.js';
import type { Store } from './store.js';
import { OWNER_FILE_BYTES, SHARED_FILE_BYTES } from './types.js';

/** A person's limit (plan 1.3): a shared person's file 524,288 bytes, the owner's 7,340,032. */
export const limitOf = (user: string): number => (isSharedUser(user) ? SHARED_FILE_BYTES : OWNER_FILE_BYTES);

interface World {
  readonly store: Store;
  readonly live: Live;
}

let made: World | undefined;

/**
 * Opens the process's store over the persisted folder `folder` and makes its map of live replies: once, since a second
 * store over the same files would hold a second working copy of each person's. The store logs one JSON line a call on stdout.
 */
export function openWorld(folder: string): World {
  if (made !== undefined) throw new Error("Chat's store is open already: it is opened once, by runChat");
  made = {
    store: openStore({
      folder,
      temp: mkdtempSync(join(tmpdir(), 'chat-')),
      limitOf,
      log: (event, fields) => {
        process.stdout.write(`${JSON.stringify({ level: 'info', event, ...fields })}\n`);
      },
    }),
    live: new Live(),
  };
  return made;
}

/** The process's store and live replies; before `openWorld` a defect, which throws saying so. */
export function world(): World {
  if (made === undefined) throw new Error("Chat's store is not open: runChat opens it before the agent serves");
  return made;
}
