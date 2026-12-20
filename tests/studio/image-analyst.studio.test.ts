// The analyst's eval, on the studio with the real model (docs/plans/archive/image-generation.md R27, R28; A26): the real
// image_generation team launched, and each of evals/image-analyst/cases.json's cases — A26's 30, R32's of "another
// model" and R28's placement family (as amended 2026-12-07), each also scored by its ITEM lines — a channel's history (its
// builds' records, as the director's own recordLine gives them), its uploads, the message's attachments and the
// message — sent to analyst-1 as the director's own classify consult (analystAsk), one message each; its answer scored
// by evals/image-analyst/score.ts as the user gets it: the director's own reader, then its record-based corrections of
// a redo (R28 as amended after the first run, 2026-11-05); CASE exactly, IMAGE by its /channel path, BASE by its
// build, CHANGE by whether it is none, a redo's MODEL by whether it is other (R32), its REASON line ignored (R33). Then
// results.json under evals/image-analyst/results/<commit>/ — per case its consult, answer and score; the totals; the
// misses listed — written to a run-unique folder and promoted on success (PRINCIPLES §13), and the bar held: every case
// right, 41 of 41, and every parameter right (R33, the owner, 2026-11-05). Only the chat model loads: no case calls
// generate or edit. Run on the studio: npm run eval:studio -- image-analyst

import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { casesOf, consultOf, scoreOf, totalsOf, type Score } from '../../evals/image-analyst/score.js';
import { REPO, agentSuite, parseTranscript, type AgentSuite } from '../agents/support.js';

const CASES = casesOf(JSON.parse(await readFile(join(REPO, 'evals', 'image-analyst', 'cases.json'), 'utf8')));
/** One case's bound: the analyst's own message bound (modules/image_generation/analyst.json), and a minute more. */
const ANALYST_MS = 300_000;
const MINUTE_MS = 60_000;
const CASE_MS = ANALYST_MS + MINUTE_MS;
/** How much of a failed send's stderr a failure shows. */
const STDERR_TAIL = 2000;
/** The launch's bound, and the setup's: the launch waits for the host pack's install in this home. */
const LAUNCH_MS = 600_000;
const SETUP_MS = 4_300_000;
const JSON_INDENT = 2;

let suite: AgentSuite;
let work: string;
const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO, encoding: 'utf8' }).trim();
const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: REPO, encoding: 'utf8' }).trim() !== '';
const scores: Score[] = [];
/** An ambiguous case's reading, for its expectation. */
const ambiguity = (why: string | undefined): string => (why === undefined ? '' : ` (ambiguous: ${why})`);
const consults = new Map<string, string>();

beforeAll(async () => {
  suite = await agentSuite('image-analyst', 'main');
  work = await mkdtemp(join(tmpdir(), 'asha-image-analyst-'));
  // No install first: the launch waits for the daemon's start to install the pack in this home (host-pack-auto-install
  // R3; A13), the venv found in the warm shared cache.
  const launch = await suite.asha(['--launch', 'team=image_generation'], LAUNCH_MS);
  expect(launch.code, `${launch.stdout}\n${launch.stderr}`).toBe(0);
}, SETUP_MS);

afterAll(async () => {
  await suite.finish();
  await rm(work, { recursive: true, force: true });
});

describe('the analyst on the cases of evals/image-analyst/cases.json (image-generation A26, A29)', () => {
  CASES.forEach((c) => {
    it(
      `${c.id}: ${c.message}`,
      async (context) => {
        suite.begin(context, {
          id: `analyst-${c.id}`,
          title: `analyst-${c.id}: ${c.message}`,
          agents: ['analyst-1'],
          expectation: `The analyst answers the director's classify consult with the lines of ${c.expect.case}${ambiguity(c.ambiguous)}.`,
        });
        const consult = consultOf(c);
        consults.set(c.id, consult);
        const sent = await suite.send(context, ['to=analyst-1', 'user=alice', `message=${consult}`], CASE_MS, {
          cwd: work,
        });
        expect(sent.code, `${c.id}: ${sent.stderr.slice(-STDERR_TAIL)}`).toBe(0);
        // The analyst answers the user with an output: its line on stderr, its text on stdout (src/shared/lines.ts) —
        // the studio's first A26 run, 2026-11-05, looked for a posted message and found none in all 30.
        const replied = parseTranscript(sent.stderr, suite.channel).some(
          (e) => e.type === 'output' && e.from === 'analyst-1' && e.to === 'alice',
        );
        if (!replied) throw new Error(`${c.id}: the analyst gave alice no output\n${sent.stderr}`);
        // Scored, not asserted one by one: the bar is on the whole run (A26), held by the last test.
        scores.push(scoreOf(c, sent.stdout.trim()));
      },
      CASE_MS,
    );
  });

  it(
    'writes results.json under evals/image-analyst/results/<commit>/, promoted, and holds the bar',
    async () => {
      expect(
        scores.map((s) => s.id),
        'every case answered',
      ).toEqual(CASES.map((c) => c.id));
      const totals = totalsOf(scores);
      const final = join(REPO, 'evals', 'image-analyst', 'results', commit);
      const staging = `${final}.partial-${String(process.pid)}`;
      await mkdir(staging, { recursive: true });
      const results = CASES.map((c, i) => ({ ...c, consult: consults.get(c.id), score: scores[i] }));
      await writeFile(
        join(staging, 'results.json'),
        `${JSON.stringify({ commit, dirty, bar: totals.bar, totals, cases: results }, null, JSON_INDENT)}\n`,
      );
      await rm(final, { recursive: true, force: true });
      await rename(staging, final);
      expect(
        totals.misses,
        `the analyst: CASE right on ${String(totals.caseRight)} of ${String(totals.cases)}, the bar every case`,
      ).toEqual([]);
      expect(totals.passed).toBe(true);
    },
    MINUTE_MS,
  );
});
