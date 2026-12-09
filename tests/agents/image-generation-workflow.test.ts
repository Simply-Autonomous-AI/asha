// The fixture Image Generation workflow, end to end (docs/plans/archive/workflows.md R3, R5; A6): `./asha --run-workflow
// name=image-generation-fx` on the gate's daemon — the suite pack's team (the scripted director, the real analyst,
// writer and critic, the container fixture's generate and edit) launched on a channel of the run's own, the workflow's prompt sent
// to its director, the reply's files saved under that channel's folder, the team stopped after. The build is asserted
// by assertBuild on the run's channel: the analyst's and the writer's consults carry exactly the workflow's prompt, so
// the run sent the workflow's own words, read as a new picture (image-generation R28); one generate, at most one edit, the critic's one look, the two files and the record. Then the
// image is the fixture's bytes, and no agent is left on the channel.

import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { present } from '../../src/shared/assert-present.js';
import { REPO, agentSuite, type AgentSuite } from './support.js';
import { assertBuild } from './image-generation-support.js';

const WORKFLOW = 'image-generation-fx';
const PACK = 'suite_image_generation';
/** One build's bound, as image-generation-fixture.test.ts sums it (the critic's 900 s since R48 (j); 5,465,000 until
 * 2026-12-08), plus the launch's and the stop's. */
const RUN_MS = 6_065_000 + 300_000;

let suite: AgentSuite;
let work: string;

beforeAll(async () => {
  suite = await agentSuite('image-generation-workflow', 'main');
  work = await mkdtemp(join(tmpdir(), 'asha-t2i-wf-'));
  const install = await suite.asha(['--install-module', `path=modules/${PACK}`, '--yes'], 900_000);
  expect(install.code, `${install.stdout}\n${install.stderr}`).toBe(0);
}, 960_000);

afterAll(async () => {
  await suite.finish();
  await rm(work, { recursive: true, force: true });
});

/** The run's channel, from its first stdout line (R3). */
function channelOf(stdout: string): string {
  const line = new RegExp(`^workflow ${WORKFLOW}: team ${PACK} on channel (${WORKFLOW}-[0-9a-f]{8})$`, 'm');
  return present(line.exec(stdout)?.[1], `the run names its channel: ${stdout.slice(0, 400)}`);
}

describe('the fixture Image Generation workflow (workflows R3, R5)', () => {
  it(
    't2i-wf-a: one run — its own channel, the workflow’s prompt to the director, the reply’s files, the team stopped',
    async (context) => {
      suite.begin(context, {
        id: 't2i-wf-a',
        title: 't2i-wf-a: ./asha --run-workflow name=image-generation-fx',
        agents: ['director-1', 'artist-1', 'analyst-1', 'writer-1', 'critic-1'],
        expectation:
          'The run launches the suite team on image-generation-fx-<8 hex>, sends the workflow’s prompt to director-1 as alice, saves the image and its record under asha-files/<channel>/, and stops the team.',
      });
      const definition = JSON.parse(await readFile(join(REPO, 'workflows', WORKFLOW, 'workflow.json'), 'utf8')) as {
        prompt: string;
      };
      const build = await assertBuild({
        suite,
        context,
        id: 't2i-wf-a',
        n: 1,
        args: ['--run-workflow', `name=${WORKFLOW}`, 'user=alice'],
        message: definition.prompt,
        timeoutMs: RUN_MS,
        work,
        pack: PACK,
        reading: { case: 'new' },
        channelOf,
      });
      const fixture = await readFile(join(REPO, 'modules', PACK, 'checks', 'fixture.png'));
      expect(createHash('sha256').update(build.png).digest('hex'), 'the image is the fixture’s').toBe(
        createHash('sha256').update(fixture).digest('hex'),
      );
      expect([build.rung, build.record['models']], 'the record is the fixture’s, on its default rung').toEqual([
        'fixture-default',
        [],
      ]);
      // The run stopped its team: the daemon lists no agent on the run's channel.
      const status = await suite.asha(['--status'], 30_000);
      expect(status.code, status.stderr).toBe(0);
      expect(status.stdout.includes(`channel=${build.channel}`), status.stdout).toBe(false);
    },
    RUN_MS + 60_000,
  );
});
