// Which host pack a line of coldHostCache's answer is about (tests/helpers/host-packs.ts): `pack <id>'s …`, or the
// `fill it first: … path=modules/<id> --yes` that closes it. Shared by tests/unit/host-packs-helper.test.ts and its
// internal twin, which split that answer between the packs the public export ships and those it leaves out
// (docs/plans/archive/oss-release.md R12; tests/helpers/oss-tree.ts).

import { internalOnly } from './oss-tree.js';

/** The pack `line` names; a line of neither form throws, naming it. */
function packOf(line: string): string {
  const id = /^pack ([a-z][a-z0-9_]*)'s /.exec(line)?.[1] ?? / path=modules\/([a-z][a-z0-9_]*) --yes$/.exec(line)?.[1];
  if (id === undefined) throw new Error(`a cold-cache line naming no pack: ${line}`);
  return id;
}

/** Whether `line` is about a pack the export leaves out (`modules/<id>/`, by tools/oss/manifest.json). */
export const aboutInternalPack = (line: string): boolean => internalOnly(`modules/${packOf(line)}/`);
