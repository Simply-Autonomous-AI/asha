// Copies a fixture as a brand-new file for a test's temporary folder (the agent suites' uploads: image-generation-fixture
// and video-generation-fixture). Never copyFile: on APFS that is a clone and keeps the source's access time, so macOS's
// dirhelper (CLEAN_FILES_OLDER_THAN_DAYS 3) can delete the upload mid-run once the checked-in fixture is three days old.
// Reading the bytes and writing them gives the copy an access time of now, so dirhelper leaves it alone.

import { readFile, writeFile } from 'node:fs/promises';

/** Writes `source`'s bytes to `destination` as a new file, with the access and modification times of this run. */
export async function copyAsNewFile(source: string, destination: string): Promise<void> {
  await writeFile(destination, await readFile(source));
}
