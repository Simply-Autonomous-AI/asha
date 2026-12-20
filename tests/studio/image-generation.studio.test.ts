// The Image Generation team's own eval, on the studio (docs/plans/archive/text-to-image.md R10; A10): the real team on four fixed
// subjects none of the prompts names elsewhere — a ceramic coffee mug, a toy sailboat, a garden snail, a desk lamp —
// each one message and one build, asserted by assertBuild (tests/agents/image-generation-support.ts): the analyst's
// reading first, each a new picture (image-generation R28), its `Read as:` line the reply's first; one generate per
// build, by the artist (R37), at most one edit, the critic's one look, the reply's two files. Then the owner's material:
// evals/image-generation/results/<commit>/sheet.png — the four previews (b<n>-preview.png, or b<n>e-preview.png after an
// edit) in a row, each labelled — and results.json, per subject the analyst's lines, the writer's prompt, the seed, the durations, the
// critic's verdict and whether it was edited. The results are written to a run-unique folder and promoted on success
// (PRINCIPLES §13); the owner judges the sheet (the method of the 3D modeler's R26 benchmark). Run on the studio:
// npm run eval:studio -- image-generation.studio

import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { REPO, agentSuite, type AgentSuite } from '../agents/support.js';
import { assertBuild, channelFile, expectShapedSize, type Build } from '../agents/image-generation-support.js';
import { writeSheet } from './sheet.js';

const SUBJECTS = ['a ceramic coffee mug', 'a toy sailboat', 'a garden snail', 'a desk lamp'] as const;
/** One build's bound (image-generation R37 (g) as amended 2026-12-07, the critic's by R48 (j)): the analyst's 300,000, the
 * writer's twelve turns at 300,000 (six, each perhaps asked again: docs/plans/archive/image-team-decides.md R12) and the critic's
 * six at 900,000 (the first and one per correction, up to five), the artist's six commands at
 * 1,800,000 and the 4,445,000 margin. */
const BUILD_MS = 24_545_000;

let suite: AgentSuite;
let work: string;
const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO, encoding: 'utf8' }).trim();
const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: REPO, encoding: 'utf8' }).trim() !== '';

interface Result {
  readonly subject: string;
  /** The generate rung that drew it (image-generation R14: the default, for these plain subjects). */
  readonly pipeline: string;
  /** The analyst's lines (image-generation R28), as the director carried them on. */
  readonly analysis: readonly string[];
  readonly seed: number;
  readonly prompt: string;
  readonly edited: boolean;
  readonly instruction: string | null;
  readonly verdict: string;
  readonly generate_s: number;
  readonly edit_s: number | null;
  readonly build_ms: number;
  readonly preview: string;
}
const results: Result[] = [];
const previews: Buffer[] = [];

beforeAll(async () => {
  suite = await agentSuite('image-generation-eval', 'main');
  work = await mkdtemp(join(tmpdir(), 'asha-t2i-eval-'));
  // No install first: the launch waits for the daemon's start to install the pack in this home (host-pack-auto-install
  // R3; A13), the venv and model found in the warm shared cache.
  const launch = await suite.asha(['--launch', 'team=image_generation'], 600_000);
  expect(launch.code, `${launch.stdout}\n${launch.stderr}`).toBe(0);
}, 4_300_000);

afterAll(async () => {
  await suite.finish();
  await rm(work, { recursive: true, force: true });
});

describe('the Image Generation team on four subjects (R10)', () => {
  for (const [i, subject] of SUBJECTS.entries()) {
    const n = i + 1;
    const id = `t2i-eval-${String(n)}`;
    it(
      `${subject}: one build, its records and its two files`,
      async (context) => {
        suite.begin(context, {
          id,
          title: `${id}: ${subject}`,
          agents: ['director-1', 'artist-1', 'analyst-1', 'writer-1', 'critic-1'],
          expectation:
            'One message, one build: the analyst’s reading (a new picture), the caption, the image, the critic’s look, at most one edit, two files.',
        });
        const build: Build = await assertBuild({
          suite,
          context,
          id,
          n,
          args: ['to=director-1', 'user=alice', `message=${subject}`],
          message: subject,
          timeoutMs: BUILD_MS,
          work,
          pack: 'image_generation',
          reading: { case: 'new' },
        });
        expectShapedSize(build, id);
        const b = `b${String(n)}`;
        // The first record holds the writer's prompt, whether or not an edit followed.
        const first = JSON.parse((await channelFile(suite, `${b}.json`)).toString('utf8')) as Record<string, unknown>;
        expect(
          [first['command'], first['pipeline']],
          `${subject}: the generate's record, its rung the reply's`,
        ).toEqual(['generate', build.rung]);
        const preview = `${build.name}-preview.png`;
        previews.push(await channelFile(suite, preview));
        results.push({
          subject,
          pipeline: build.rung,
          analysis: build.analysis,
          seed: n,
          prompt: String(first['prompt']),
          edited: build.edited,
          instruction: build.edited ? String(build.record['instruction']) : null,
          verdict: build.verdict,
          generate_s: Number(first['duration_s']),
          edit_s: build.edited ? Number(build.record['duration_s']) : null,
          build_ms: build.ms,
          preview,
        });
      },
      BUILD_MS + 60_000,
    );
  }

  it('writes the sheet and results.json under evals/image-generation/results/<commit>/, promoted on success', async () => {
    expect(results.map((r) => r.subject)).toEqual([...SUBJECTS]);
    const final = join(REPO, 'evals', 'image-generation', 'results', commit);
    const staging = `${final}.partial-${String(process.pid)}`;
    await mkdir(staging, { recursive: true });
    // The sheet: each preview at 512 px, side by side, its subject and verdict beneath.
    const labels = results.map((r) => {
      const outcome = r.edited ? `edited: ${r.instruction ?? ''}` : r.verdict;
      return `${r.subject} - ${outcome}`;
    });
    await writeSheet({
      out: join(staging, 'sheet.png'),
      dir: staging,
      previews,
      labels,
      columns: previews.length,
    });
    await writeFile(
      join(staging, 'results.json'),
      `${JSON.stringify({ commit, dirty, subjects: results }, null, 2)}\n`,
    );
    await rm(final, { recursive: true, force: true });
    await rename(staging, final);
  }, 120_000);
});
