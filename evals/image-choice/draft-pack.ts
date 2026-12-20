// The team the draft prompt is asked of (docs/plans/archive/image-team-decides.md step 8; tests/studio/image-choice.studio.test.ts):
// a copy of the suite pack, whose commands are fixtures, with the image pack's own writer and the drafted prompt. It has
// an id of its own: the daemon's start installs the tree's modules and replaces an installed copy that differs, so a
// changed copy under the suite pack's id would be gone before the launch (src/daemon/modules/auto-install.ts).

import { createHash } from 'node:crypto';
import { cp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const SUITE_PACK = 'suite_image_generation';
/** The copy's module and team id. */
export const DRAFT_PACK = 'suite_draft_image_generation';
const JSON_INDENT = 2;
const json = (value: unknown): string => `${JSON.stringify(value, null, JSON_INDENT)}\n`;

/** Makes the copy under `into` from the tree's `modules` folder, its writer answering from `prompt`; returns its folder. */
export async function draftPack(props: {
  readonly modules: string;
  readonly into: string;
  readonly prompt: string;
}): Promise<string> {
  const dir = join(props.into, DRAFT_PACK);
  await cp(join(props.modules, SUITE_PACK), dir, { recursive: true });
  const writer = JSON.parse(await readFile(join(props.modules, 'image_generation', 'writer.json'), 'utf8')) as object;
  await writeFile(join(dir, 'writer.json'), json({ ...writer, prompt: props.prompt }));
  // Its id in module.json and team.json, and the artist's grants of its commands.
  for (const name of ['module.json', 'team.json', 'artist.json']) {
    const text = await readFile(join(dir, name), 'utf8');
    await writeFile(join(dir, name), text.replaceAll(`"${SUITE_PACK}`, `"${DRAFT_PACK}`));
  }
  const manifest = JSON.parse(await readFile(join(dir, 'module.json'), 'utf8')) as { files: Record<string, string> };
  const files = await Promise.all(
    Object.keys(manifest.files).map(async (name) => {
      const bytes = await readFile(join(dir, name));
      return [name, createHash('sha256').update(bytes).digest('hex')] as const;
    }),
  );
  await writeFile(join(dir, 'module.json'), json({ ...manifest, files: Object.fromEntries(files) }));
  return dir;
}
