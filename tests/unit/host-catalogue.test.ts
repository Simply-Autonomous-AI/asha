// packTeamResidents over a scratch tree whose pack's team names a model ladder (docs/plans/archive/model-ladder.md R10; A10).
// A laddered member's rung is chosen beside the pack's host environments its members grant, as the team's launch
// chooses it (docs/plans/archive/image-generation.md R48 (l); A77).
// The cases over the repository's own image_generation pack — its catalogue entries, hostPackMissing (host-pack-auto-
// install R7) and isModelCached — are in the internal host-catalogue-tree.test.ts, as the published tree does not hold
// the pack (docs/plans/archive/oss-release.md R12).

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { packTeamResidents } from '../../src/daemon/modules/host-catalogue.js';
import { writeFixtureLadder } from '../helpers/ladders.js';
import type { TeamPackManifest } from '../../src/shared/modules.js';

describe('packTeamResidents: a member naming a model ladder (docs/plans/archive/model-ladder.md R10; A10)', () => {
  const GIB = 2 ** 30;
  const machine = { hwMemsizeBytes: 96 * GIB, colimaGiB: 9, otherVmsGiB: 0 };
  const manifest = { id: 'pack_x', kind: 'TeamPack', files: {} } as unknown as TeamPackManifest;
  const base = {
    image: 'default-image',
    description: 'x',
    prompt: 'p',
    startupTimeoutMs: 1000,
    messageTimeoutMs: 2000,
    chat: { temperature: 0 },
    tools: [],
  };

  /** A tree with tiny-model and ladder coding (rungs as given), and pack_x whose team's members name what is given. */
  async function tree(
    rungs: readonly { model: string; peakGiB: number; passed: boolean }[],
    members: readonly (readonly [string, Record<string, string>])[],
  ) {
    const root = await mkdtemp(join(tmpdir(), 'asha-residents-'));
    const small = JSON.parse(
      await readFile(join(import.meta.dirname, '..', 'fixtures', 'ladders', 'catalogue', 'small-model.json'), 'utf8'),
    ) as object;
    await mkdir(join(root, 'catalogue'));
    await writeFile(join(root, 'catalogue', 'tiny-model.json'), JSON.stringify({ ...small, id: 'tiny-model' }));
    await writeFixtureLadder(root, 'coding', rungs);
    const dir = join(root, 'modules', 'pack_x');
    await mkdir(dir, { recursive: true });
    for (const [name, named] of members)
      await writeFile(join(dir, `${name}.json`), JSON.stringify({ ...base, id: name, ...named }));
    await writeFile(
      join(dir, 'team.json'),
      JSON.stringify({
        id: 'pack_x',
        description: 'A team.',
        entry: members[0]?.[0],
        members: members.map(([name]) => ({ name, recipe: `${name}.json` })),
      }),
    );
    return { root, dir };
  }

  it("counts a laddered member at the rung the choice gives beside the pack's fixed models", async () => {
    // 96 GiB, a VM of 9: 83 less tiny-model's 20 leaves 63, which mid-model's 41 fits and big-model's 70 does not.
    const t = await tree(
      [
        { model: 'big-model', peakGiB: 70, passed: true },
        { model: 'mid-model', peakGiB: 41, passed: true },
      ],
      [
        ['lead', { model: 'tiny-model' }],
        ['coder', { modelLadder: 'coding' }],
      ],
    );
    expect(await packTeamResidents(t.dir, manifest, t.root, machine)).toEqual([
      { name: 'tiny-model', peakGiB: 20 },
      { name: 'mid-model', peakGiB: 41 },
    ]);
    await rm(t.root, { recursive: true, force: true });
  });

  it("counts a host environment a member grants beside the fixed models when choosing, as the team's launch does (image-generation R48 (l))", async () => {
    // 96 GiB, a VM of 9: 83 less tiny-model's 20 and the granted environment's 30 leaves 33, which mid-model's 41 does
    // not fit and small-model's 20 does; counting the fixed model alone would leave 63 and take mid-model, which the
    // launch — holding the environment too — would not.
    const t = await tree(
      [
        { model: 'mid-model', peakGiB: 41, passed: true },
        { model: 'small-model', peakGiB: 20, passed: true },
      ],
      [
        ['lead', { model: 'tiny-model', modules: ['pack_x/draw'] } as unknown as Record<string, string>],
        ['coder', { modelLadder: 'coding' }],
      ],
    );
    const withEnv = {
      ...manifest,
      commands: [{ name: 'draw', env: 'paint' }],
      python: [{ id: 'paint', mode: 'host', memoryGiB: 30 }],
    } as unknown as TeamPackManifest;
    expect(await packTeamResidents(t.dir, withEnv, t.root, machine)).toEqual([
      { name: 'tiny-model', peakGiB: 20 },
      { name: 'small-model', peakGiB: 20 },
    ]);
    await rm(t.root, { recursive: true, force: true });
  });

  it('chooses two ladders in the order the team first names them, each beside the rungs chosen before it, as the launch does (model-ladder R4)', async () => {
    // 96 GiB, a VM of 9: 83. coding first: a1's 50 fits; then other beside it has 33, so b2's 20, not b1's 50. The
    // other order would give b1 and a2.
    const t = await tree(
      [
        { model: 'a1', peakGiB: 50, passed: true },
        { model: 'a2', peakGiB: 20, passed: true },
      ],
      [
        ['coder', { modelLadder: 'coding' }],
        ['reviewer', { modelLadder: 'other' }],
      ],
    );
    await writeFixtureLadder(t.root, 'other', [
      { model: 'b1', peakGiB: 50, passed: true },
      { model: 'b2', peakGiB: 20, passed: true },
    ]);
    expect(await packTeamResidents(t.dir, manifest, t.root, machine)).toEqual([
      { name: 'a1', peakGiB: 50 },
      { name: 'b2', peakGiB: 20 },
    ]);
    await rm(t.root, { recursive: true, force: true });
  });

  it('on a 48 GiB machine counts small-model at 20 GiB, once, for two laddered members', async () => {
    const t = await tree(
      [
        { model: 'big-model', peakGiB: 340, passed: true },
        { model: 'mid-model', peakGiB: 41, passed: true },
        { model: 'small-model', peakGiB: 20, passed: true },
      ],
      [
        ['coder', { modelLadder: 'coding' }],
        ['reviewer', { modelLadder: 'coding' }],
      ],
    );
    expect(await packTeamResidents(t.dir, manifest, t.root, { ...machine, hwMemsizeBytes: 48 * GIB })).toEqual([
      { name: 'small-model', peakGiB: 20 },
    ]);
    await rm(t.root, { recursive: true, force: true });
  });

  it('counts the rung of least peak, candidates included, when the choice gives none; throws given no machine', async () => {
    const t = await tree(
      [
        { model: 'big-model', peakGiB: 70, passed: false },
        { model: 'small-model', peakGiB: 30, passed: false },
      ],
      [['coder', { modelLadder: 'coding' }]],
    );
    expect(await packTeamResidents(t.dir, manifest, t.root, machine)).toEqual([{ name: 'small-model', peakGiB: 30 }]);
    await expect(packTeamResidents(t.dir, manifest, t.root)).rejects.toThrow(
      "packTeamResidents: pack pack_x's team names model ladder coding, and no machine was given",
    );
    await rm(t.root, { recursive: true, force: true });
  });
});
