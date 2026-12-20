// A placement the team must honour, on the real team, on the studio (docs/plans/archive/image-generation.md R48, A73): the
// real image_generation team draws "a red ball in the bottom-left corner of an empty white room" (build 1), then is
// asked of the picture it returned "move the ball to the right side" (build 2). Each build is asserted by assertBuild
// (tests/agents/image-generation-support.ts) — the analyst's reading, the writer's, the artist's every command and
// correction, the critic's look after every one, the reply's files and lines — and passes only when the critic's last
// verdict is ACCEPT and the deterministic measure agrees: the red region's centroid in the headline picture
// (tests/studio/centroid.ts) left of 0.4 of the width and below 0.55 of the height for build 1, right of 0.6 of the
// width for build 2. The thresholds were set before any run. Then results.json and the two headline previews under
// evals/image-correction/results/<commit>-placement/, written to a run-unique folder and promoted (PRINCIPLES §13).
// Run on the studio, under its GPU lock: npm run eval:studio -- image-placement

import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { present } from '../../src/shared/assert-present.js';
import { REPO, agentSuite, type AgentSuite } from '../agents/support.js';
import { assertBuild, channelFile, type Build, type Reading } from '../agents/image-generation-support.js';
import { redRegion, type RedRegion } from './centroid.js';

const PACK = 'image_generation';
const BALL = 'a red ball in the bottom-left corner of an empty white room';
const MOVE = 'move the ball to the right side';
/** Where the red region must be: build 1's bottom-left, build 2's right side, as fractions of the picture. */
const LEFT_OF = 0.4;
const BELOW = 0.55;
const RIGHT_OF = 0.6;
/** One build's bound (image-generation R37 (g) as amended 2026-12-07, R48 (g)), and a minute's reads. */
const BUILD_MS = 24_545_000;
const READS_MS = 60_000;
const CASE_MS = BUILD_MS + READS_MS;
/** The launch's bound, and the setup's: the launch waits for the host pack's install in this home. */
const LAUNCH_MS = 600_000;
const SETUP_MS = 4_300_000;
const JSON_INDENT = 2;
/** The two builds' numbers. */
const [BALL_N, MOVE_N] = [1, 2] as const;
const AGENTS = ['director-1', 'artist-1', 'analyst-1', 'writer-1', 'critic-1'];

let suite: AgentSuite;
let work: string;
const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO, encoding: 'utf8' }).trim();
const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: REPO, encoding: 'utf8' }).trim() !== '';
const builds: Build[] = [];
const regions: RedRegion[] = [];

beforeAll(async () => {
  suite = await agentSuite('image-placement', 'main');
  work = await mkdtemp(join(tmpdir(), 'asha-image-placement-'));
  const launch = await suite.asha(['--launch', `team=${PACK}`], LAUNCH_MS);
  expect(launch.code, `${launch.stdout}\n${launch.stderr}`).toBe(0);
}, SETUP_MS);

afterAll(async () => {
  await suite.finish();
  await rm(work, { recursive: true, force: true });
});

/** One build, asserted whole; then the critic's last verdict ACCEPT and the red region measured in its headline. */
async function placed(
  context: Parameters<AgentSuite['begin']>[0],
  id: string,
  n: number,
  message: string,
  reading: Reading,
): Promise<{ readonly build: Build; readonly region: RedRegion }> {
  const build = await assertBuild({
    suite,
    context,
    id,
    n,
    args: ['to=director-1', 'user=alice', `message=${message}`],
    message,
    timeoutMs: BUILD_MS,
    work,
    pack: PACK,
    reading,
  });
  builds.push(build);
  const headline = join(work, `${id}-${build.name}.png`);
  await writeFile(headline, build.png);
  const measured = redRegion(headline);
  if (!measured.ok) throw new Error(`${id}: ${measured.why}`);
  regions.push(measured.region);
  expect(
    build.verdict,
    `${id}: the critic's last verdict, after ${String(build.corrections.length)} correction(s)`,
  ).toBe('ACCEPT');
  return { build, region: measured.region };
}

describe('a placement honoured, then moved (image-generation R48, A73)', () => {
  it(
    `placement-a: "${BALL}" — ACCEPT, the red region in the bottom-left`,
    async (context) => {
      suite.begin(context, {
        id: 'placement-a',
        title: `placement-a: ${BALL}`,
        agents: AGENTS,
        expectation: `The critic accepts a picture whose red ball is in the bottom-left; its centroid left of ${String(LEFT_OF)} and below ${String(BELOW)}.`,
      });
      const { region } = await placed(context, 'placement-a', BALL_N, BALL, { case: 'new' });
      expect([region.x < LEFT_OF, region.y > BELOW], `placement-a: the centroid ${JSON.stringify(region)}`).toEqual([
        true,
        true,
      ]);
    },
    CASE_MS,
  );

  it(
    `placement-b: "${MOVE}" — ACCEPT, the red region on the right`,
    async (context) => {
      suite.begin(context, {
        id: 'placement-b',
        title: `placement-b: ${MOVE}`,
        agents: AGENTS,
        expectation: `The critic accepts a picture whose ball is on the right; its centroid right of ${String(RIGHT_OF)}.`,
      });
      const first = present(builds[0], 'placement-a, built before');
      const { region } = await placed(context, 'placement-b', MOVE_N, MOVE, {
        case: 'edit-build',
        image: `/channel/${first.name}.png`,
      });
      expect(region.x > RIGHT_OF, `placement-b: the centroid ${JSON.stringify(region)}`).toBe(true);
    },
    CASE_MS,
  );

  it(
    'writes results.json and the headline previews under evals/image-correction/results/<commit>-placement/',
    async () => {
      const final = join(REPO, 'evals', 'image-correction', 'results', `${commit}-placement`);
      const staging = `${final}.partial-${String(process.pid)}`;
      await mkdir(staging, { recursive: true });
      await Promise.all(
        builds.map(async (b) => {
          await writeFile(join(staging, `${b.name}-preview.png`), await channelFile(suite, `${b.name}-preview.png`));
        }),
      );
      const rows = builds.map((b, i) => ({
        name: b.name,
        corrections: b.corrections,
        verdict: b.verdict,
        region: regions[i],
        reply: b.reply,
        ms: b.ms,
      }));
      await writeFile(
        join(staging, 'results.json'),
        `${JSON.stringify({ commit, dirty, builds: rows }, null, JSON_INDENT)}\n`,
      );
      await rm(final, { recursive: true, force: true });
      await rename(staging, final);
      expect(rows.map((r) => r.verdict)).toEqual(['ACCEPT', 'ACCEPT']);
    },
    READS_MS,
  );
});
