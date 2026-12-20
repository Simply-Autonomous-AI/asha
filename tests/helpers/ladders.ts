// A model ladder written into a test's tree (docs/plans/archive/model-ladder.md R1, R3, R14): its rungs' catalogue entries,
// copied from the tree's tiny-model entry with the peaks given, an eval of one case run once, a passing record for
// each rung that has passed, written through the shared writer, and `ladders/<id>.json` naming them.

import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { parseCatalogueEntry } from '../../src/daemon/definitions/index.js';
import { entryIdentity } from '../../src/daemon/definitions/ladders.js';
import { sha256Hex, writeEvalRecord } from '../../src/shared/eval-record.js';

/** The llama.cpp a fixture rung passed with: what the daemon fakes' `llamaServerVersion` answers. */
const LADDER_LLAMA = 'version: 0.7.0 (build 1, commit 0)';

/** One rung of a fixture ladder: its model, the resident peak its entry records, and whether it has passed. */
export interface FixtureRung {
  readonly model: string;
  readonly peakGiB: number;
  readonly passed: boolean;
  /** More `serve` keys for its entry (a window, an output figure), over the 8,192-token window and the peak. */
  readonly serve?: Readonly<Record<string, unknown>>;
}

/**
 * Writes ladder `id` (eval `evals/<id>-team`, one case, one repeat) into `root`, its rungs' entries modelled on
 * `catalogue/tiny-model.json`; returns the ladder's file.
 */
export async function writeFixtureLadder(root: string, id: string, rungs: readonly FixtureRung[]): Promise<string> {
  const base = JSON.parse(await readFile(join(root, 'catalogue', 'tiny-model.json'), 'utf8')) as object;
  const evalPath = `evals/${id}-team`;
  await mkdir(join(root, evalPath), { recursive: true });
  await writeFile(join(root, evalPath, 'eval.json'), JSON.stringify({ recipes: [], cases: 1, repeats: 1 }));
  const written = [];
  for (const rung of rungs) {
    const file = join(root, 'catalogue', `${rung.model}.json`);
    await writeFile(
      file,
      JSON.stringify({
        ...base,
        id: rung.model,
        serve: { contextSize: 8_192, residentPeakGiB: rung.peakGiB, ...rung.serve },
      }),
    );
    if (!rung.passed) {
      written.push({ model: rung.model, passed: null });
      continue;
    }
    const entry = parseCatalogueEntry(JSON.parse(await readFile(file, 'utf8')), file);
    const record = await writeEvalRecord({
      root,
      evalPath,
      entry: await entryIdentity({ file, entry }),
      llamaServer: LADDER_LLAMA,
      machine: { memoryGiB: 48, colimaGiB: 9 },
      tree: { commit: 'c'.repeat(40), dirty: false },
      allowDirty: false,
      ranAt: new Date('2026-11-26T00:00:00.000Z'),
      runs: [{ case: 'case-1', repeat: 1, passed: true, ms: 1 }],
    });
    written.push({
      model: rung.model,
      passed: { file: `${evalPath}/results/${rung.model}.json`, sha256: sha256Hex(await readFile(record.file)) },
    });
  }
  await mkdir(join(root, 'ladders'), { recursive: true });
  const ladderFile = join(root, 'ladders', `${id}.json`);
  await writeFile(
    ladderFile,
    JSON.stringify({
      id,
      description: 'A fixture ladder.',
      eval: evalPath,
      evalRuns: 1,
      minContextSize: 8192,
      rungs: written,
    }),
  );
  return ladderFile;
}

/** The model-ladder fixture tree: three rungs (big-model, mid-model, small-model), none passed, and its coder recipe. */
const LADDER_FIXTURE = join(import.meta.dirname, '..', 'fixtures', 'ladders');

/**
 * A demo tree holding team `laddered`, whose one member names ladder coding, the fixture's catalogue and ladder copied
 * in; returns the demo that names it (docs/plans/archive/model-ladder.md R12).
 */
export async function writeLadderedDemoTree(root: string): Promise<{
  readonly pattern: string;
  readonly team: string;
  readonly page: string;
  readonly suite: string;
}> {
  await cp(join(LADDER_FIXTURE, 'catalogue'), join(root, 'catalogue'), { recursive: true });
  await cp(join(LADDER_FIXTURE, 'ladders'), join(root, 'ladders'), { recursive: true });
  const dir = join(root, 'teams', 'laddered');
  await mkdir(dir, { recursive: true });
  await cp(join(LADDER_FIXTURE, 'recipes', 'coder.json'), join(dir, 'coder.json'));
  await writeFile(
    join(dir, 'team.json'),
    JSON.stringify({
      id: 'laddered',
      description: 'A team on a model ladder.',
      entry: 'coder',
      members: [{ name: 'coder', recipe: 'coder.json' }],
    }),
  );
  return {
    pattern: 'P1',
    team: 'laddered',
    page: 'docs/patterns/p01-laddered.md',
    suite: 'tests/agents/p01-laddered.test.ts',
  };
}
