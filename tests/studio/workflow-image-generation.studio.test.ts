// The real Image Generation workflow, on the studio (docs/plans/archive/workflows.md R3, R5; A7): `./asha --run-workflow
// name=image-generation` — the real team, its generate rung drawing in the pack's sandboxed host server — on a channel of
// the run's own, the team stopped after. Not in the gate: the team's launch is refused on the 48 GiB reference Mac
// (text-to-image R8). The build is asserted by assertBuild on the run's channel (the workflow's prompt in the analyst's
// and the writer's consults, read as a new picture (image-generation R28), one generate, at most one edit, the critic's one look, the two files, the record naming its rung's models,
// revisions and steps, the reply's first line `Read as: a new picture.` and its third naming the rung), then: the image is the size its record sampled, in
// the shape the writer chose. Run on the studio:
// npm run eval:studio -- workflow-image-generation

import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { present } from '../../src/shared/assert-present.js';
import { REPO, agentSuite, type AgentSuite } from '../agents/support.js';
import { assertBuild, expectShapedSize } from '../agents/image-generation-support.js';

const WORKFLOW = 'image-generation';
/** One build's bound (image-generation R37 (g) as amended 2026-12-07 and by R48 (j): the analyst's turn, twelve writer turns —
 * six, each perhaps asked again (docs/plans/archive/image-team-decides.md R12) — and six critic turns, six artist commands and the margin), with the launch's and the stop's room. */
const RUN_MS = 24_545_000 + 95_000;

let suite: AgentSuite;
let work: string;

beforeAll(async () => {
  suite = await agentSuite('workflow-image-generation', 'main');
  work = await mkdtemp(join(tmpdir(), 'asha-wf-t2i-'));
  // No install: the workflow's run is a launch, which waits for the daemon's start to install the pack in this home
  // (host-pack-auto-install R3; A13), the venv and model found in the warm shared cache.
}, 4_300_000);

afterAll(async () => {
  await suite.finish();
  await rm(work, { recursive: true, force: true });
});

describe('the real Image Generation workflow (workflows R3, R5)', () => {
  it(
    'wf-t2i-a: one run on its own channel returns the real model’s image at its sampled size and its record, the team stopped',
    async (context) => {
      suite.begin(context, {
        id: 'wf-t2i-a',
        title: 'wf-t2i-a: ./asha --run-workflow name=image-generation',
        agents: ['director-1', 'artist-1', 'analyst-1', 'writer-1', 'critic-1'],
        expectation:
          'The run launches the real team on image-generation-<8 hex>, the default generate rung draws the workflow’s teapot, the critic looks once, and the image and its record return; the team is stopped.',
      });
      const { prompt } = JSON.parse(await readFile(join(REPO, 'workflows', WORKFLOW, 'workflow.json'), 'utf8')) as {
        prompt: string;
      };
      const channelOf = (stdout: string): string =>
        present(
          /^workflow image-generation: team image_generation on channel (image-generation-[0-9a-f]{8})$/m.exec(
            stdout,
          )?.[1],
          `the run names its channel: ${stdout.slice(0, 400)}`,
        );
      const build = await assertBuild({
        suite,
        context,
        id: 'wf-t2i-a',
        n: 1,
        args: ['--run-workflow', `name=${WORKFLOW}`, 'user=alice'],
        message: prompt,
        timeoutMs: RUN_MS,
        work,
        pack: 'image_generation',
        reading: { case: 'new' },
        channelOf,
      });
      // assertBuild has held the record to its rung's models, revisions and steps (image-generation R10), and the
      // rung to the reply's third line (R15, R31).
      expectShapedSize(build, 'wf-t2i-a');
      const status = await suite.asha(['--status'], 30_000);
      expect(status.stdout.includes(`channel=${build.channel}`), status.stdout).toBe(false);
    },
    RUN_MS + 60_000,
  );
});
