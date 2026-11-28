// Every TeamPack the tree ships loads as the daemon's start installs it (PRINCIPLES §21; the escaped defect of
// 92f28d5c). Tree modules install at every daemon start (src/daemon/modules/auto-install.ts), and an install's pack
// check loads the pack's team with the daemon's own loader (checkPack in src/daemon/modules/install.ts:
// loadTeam(dirname(source), id)). modules/coding_team/ was committed with a module.json and recipes still missing
// M1's messageTimeoutMs, so every daemon start refused it: `member "analyst": recipe "analyst.json": missing field
// messageTimeoutMs`, 43 of 46 agent suite files failed on the studio. This test makes the same load, for every pack
// folder the daemon reads, so a pack that does not load fails check:quick instead.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { loadPackRoots } from '../../src/daemon/definitions/packs.js';
import { loadTeam } from '../../src/daemon/definitions/teams.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { MANIFEST_FILE } from '../../src/shared/modules.js';

const ROOT = join(import.meta.dirname, '..', '..');

/** Every folder under modules/ whose module.json says TeamPack, read apart from the daemon's loader, in code-unit order. */
function teamPackFolders(): string[] {
  const modules = join(ROOT, 'modules');
  return readdirSync(modules, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(modules, entry.name, MANIFEST_FILE)))
    .filter(
      (entry) =>
        (JSON.parse(readFileSync(join(modules, entry.name, MANIFEST_FILE), 'utf8')) as { kind?: unknown }).kind ===
        'TeamPack',
    )
    .map((entry) => entry.name)
    .sort(byCodeUnit);
}

describe("every TeamPack under modules/ loads as the daemon's start installs it (§21, 92f28d5c)", () => {
  it('reads the same pack folders the daemon does', async () => {
    const packs = await loadPackRoots(ROOT, new Map());
    expect(packs.map((pack) => pack.id).sort(byCodeUnit)).toStrictEqual(teamPackFolders());
  });

  it("loads each one's team and recipes with the install's own call, refusing none", async () => {
    const packs = await loadPackRoots(ROOT, new Map());
    const outcomes = await Promise.all(
      packs.map((pack) =>
        loadTeam(dirname(pack.dir), pack.id).then(
          () => undefined,
          (error: unknown) => `${pack.id}: ${(error as Error).message}`,
        ),
      ),
    );
    expect(outcomes.filter((outcome) => outcome !== undefined)).toStrictEqual([]);
  });
});
