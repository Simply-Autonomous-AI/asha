// The correction loop's members on the studio with the real model (docs/plans/archive/image-generation.md R29, R30, R37 (c)
// as amended 2026-12-07; evals/image-correction/score.ts): the real image_generation team launched, the three previews
// of the UFO job of 2026-12-07 (evals/image-correction/fixtures/) put at its channel root, and each case of the eval
// sent to its member as the director's own consult, one message each: the critic on b19 beside b18 and on b19e beside
// b19 — each must answer REVISE or REDRAW with both placement items not met, read by the director's own judgementOf —
// and the writer's instruct and first correct consults for that request, and its instruct consults for three requests
// that move a thing to a side naming none, each scored by the eval's rules. Then
// results.json under evals/image-correction/results/<commit>/ — per case its consult, answer and score — written to a
// run-unique folder and promoted (PRINCIPLES §13), and the bar held: every case (R33). Only the chat model loads: no
// case calls generate or edit. Run on the studio: npm run eval:studio -- image-correction

import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  CRITIC_CASES,
  CRITIC_FILES,
  WRITER_CASES,
  criticScore,
  writerScore,
  type CriticScore,
  type WriterScore,
} from '../../evals/image-correction/score.js';
import { REPO, agentSuite, parseTranscript, type AgentSuite } from '../agents/support.js';
import { putChannelFile } from '../agents/image-generation-support.js';

/** One case's bound: the larger of the critic's and the writer's own message bounds (their recipes: the critic's 900,000
 * since R48 (j)), and a minute more. */
const MEMBER_MS = 900_000;
const MINUTE_MS = 60_000;
const CASE_MS = MEMBER_MS + MINUTE_MS;
const STDERR_TAIL = 2000;
/** The launch's bound, and the setup's: the launch waits for the host pack's install in this home. */
const LAUNCH_MS = 600_000;
const SETUP_MS = 4_300_000;
const JSON_INDENT = 2;
const FIXTURES = join(REPO, 'evals', 'image-correction', 'fixtures');

let suite: AgentSuite;
let work: string;
const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO, encoding: 'utf8' }).trim();
const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: REPO, encoding: 'utf8' }).trim() !== '';
const scores: (CriticScore | WriterScore)[] = [];

beforeAll(async () => {
  suite = await agentSuite('image-correction', 'main');
  work = await mkdtemp(join(tmpdir(), 'asha-image-correction-'));
  const launch = await suite.asha(['--launch', 'team=image_generation'], LAUNCH_MS);
  expect(launch.code, `${launch.stdout}\n${launch.stderr}`).toBe(0);
  await Promise.all(CRITIC_FILES.map((name) => putChannelFile(suite, join(FIXTURES, name), name)));
}, SETUP_MS);

afterAll(async () => {
  await suite.finish();
  await rm(work, { recursive: true, force: true });
});

/** Sends one consult to a member as the director's, and returns its answer, the output it gave the user. */
async function answer(
  context: Parameters<AgentSuite['begin']>[0],
  member: string,
  id: string,
  consult: string,
): Promise<string> {
  const sent = await suite.send(context, [`to=${member}`, 'user=alice', `message=${consult}`], CASE_MS, { cwd: work });
  expect(sent.code, `${id}: ${sent.stderr.slice(-STDERR_TAIL)}`).toBe(0);
  const replied = parseTranscript(sent.stderr, suite.channel).some(
    (e) => e.type === 'output' && e.from === member && e.to === 'alice',
  );
  if (!replied) throw new Error(`${id}: ${member} gave alice no output\n${sent.stderr}`);
  return sent.stdout.trim();
}

describe('the correction loop’s members on the UFO request and the placement scenario’s ball (evals/image-correction)', () => {
  CRITIC_CASES.forEach((c) => {
    it(
      c.expect === 'accept'
        ? `${c.id}: ACCEPT, every item met`
        : `${c.id}: REVISE or REDRAW, items ${c.unmet.join(' and ')} not met`,
      async (context) => {
        suite.begin(context, {
          id: c.id,
          title: `${c.id}: the critic on ${c.files.join(' beside ')}`,
          agents: ['critic-1'],
          expectation:
            c.expect === 'accept'
              ? 'The critic marks every item met and answers ACCEPT.'
              : `The critic marks items ${c.unmet.join(' and ')} not met and answers REVISE or REDRAW.`,
        });
        scores.push(criticScore(c, await answer(context, 'critic-1', c.id, c.consult)));
      },
      CASE_MS,
    );
  });

  WRITER_CASES.forEach((c) => {
    it(
      `${c.id}: ${c.things.join(' and ')} named, a side written in for each, never left open`,
      async (context) => {
        suite.begin(context, {
          id: c.id,
          title: `${c.id}: the writer's ${c.step} consult`,
          agents: ['writer-1'],
          expectation: `The writer names ${c.things.join(' and ')}, writes a side for each in words, and what stays.`,
        });
        scores.push(writerScore(c, await answer(context, 'writer-1', c.id, c.consult)));
      },
      CASE_MS,
    );
  });

  it(
    'writes results.json under evals/image-correction/results/<commit>/, promoted, and holds the bar',
    async () => {
      const ids = [...CRITIC_CASES, ...WRITER_CASES].map((c) => c.id);
      expect(
        scores.map((s) => s.id),
        'every case answered',
      ).toEqual(ids);
      const final = join(REPO, 'evals', 'image-correction', 'results', commit);
      const staging = `${final}.partial-${String(process.pid)}`;
      await mkdir(staging, { recursive: true });
      const consults = Object.fromEntries([...CRITIC_CASES, ...WRITER_CASES].map((c) => [c.id, c.consult]));
      await writeFile(
        join(staging, 'results.json'),
        `${JSON.stringify({ commit, dirty, consults, scores }, null, JSON_INDENT)}\n`,
      );
      await rm(final, { recursive: true, force: true });
      await rename(staging, final);
      expect(scores.filter((s) => !s.passed).map((s) => s.id)).toEqual([]);
    },
    MINUTE_MS,
  );
});
