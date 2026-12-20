// The entries a laddered environment's server is given (docs/plans/archive/image-generation.md R6; A5's pure half), each a
// copy of the repository's image_generation pack's HiDream entry under another id. Shipped with the image_generation
// pack from 0.2.11 (docs/plans/archive/oss-release.md R2, R12; until then an internal twin, its template the pack the export
// left out); the rest of the ladder's cases are in ladder.test.ts.

import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { servedHostEntries } from '../../src/daemon/modules/host-catalogue.js';
import { parsed, writePackTeam, type Raw } from '../helpers/laddered-pack.js';

const REPO = join(import.meta.dirname, '..', '..');

describe("the pack's own team and the server's entries (R6; A5)", () => {
  let dir: string;

  beforeEach(async () => {
    dir = join(await mkdtemp(join(tmpdir(), 'asha-ladder-')), 'pack_test');
    await mkdir(join(dir, 'catalogue'), { recursive: true });
    await writePackTeam(dir);
  });

  afterEach(async () => {
    await rm(join(dir, '..'), { recursive: true, force: true });
  });

  it("a laddered environment's server is given the fitting rungs' entries and the unladdered ones; an unladdered environment every one, its budget never asked", async () => {
    const o1 = JSON.parse(
      await readFile(join(REPO, 'modules', 'image_generation', 'catalogue', 'hidream-o1-image.json'), 'utf8'),
    ) as Raw;
    for (const id of ['m-small', 'm-mid', 'm-shared', 'm-big', 'm-esmall', 'm-unladdered'])
      await writeFile(join(dir, 'catalogue', `${id}.json`), JSON.stringify({ ...o1, id, serve: { env: 'o1' } }));
    await copyFile(join(REPO, 'catalogue', 'qwen3-8b-q4_k_m.json'), join(dir, 'catalogue', 'chat.json'));
    const asked: number[] = [];
    const budget = (gib: number) => () => {
      asked.push(gib);
      return Promise.resolve(gib);
    };
    const served = async (gib: number) =>
      (await servedHostEntries(dir, parsed(), 'o1', budget(gib), REPO)).map((e) => e.id);
    expect(await served(18.1)).toEqual(['m-esmall', 'm-small', 'm-unladdered']);
    expect(await served(378.1)).toEqual(['m-big', 'm-esmall', 'm-mid', 'm-shared', 'm-small', 'm-unladdered']);
    expect(asked).toEqual([18.1, 378.1]);
    const other = await servedHostEntries(dir, parsed(), 'other', budget(0), REPO);
    expect([other, asked]).toEqual([[], [18.1, 378.1]]);
  });
});
