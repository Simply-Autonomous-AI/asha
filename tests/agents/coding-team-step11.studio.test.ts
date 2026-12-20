// The coding team on a rung of its ladder, measured (docs/plans/archive/coding-team.md step 11, the owner's "smaller coding
// exercise … to test out the plumbing", Answered 11): three launches of the real pack on the demo repository's "fix the
// defect" task with `rung=coding:<CODING_TEAM_RUNG>`, on the studio alone, by vitest.studio.config.mts:
//   CODING_TEAM_RUNG=deepseek-v4.1-flash-1017-ud-q4_k_xl npx vitest run --config vitest.studio.config.mts \
//     tests/agents/coding-team-step11.studio.test.ts
// It measures; it does not judge the rung, which is R30's eval. Each run keeps, under
// tests/agents/results/coding-team-step11/run-<n>/, the reply, the run's score by evals/coding-team/score.ts (for the
// record, not asserted), its wall time and a copy of the run's record folder (R21); the suite's finish keeps the daemon
// log and every agent's log under tests/agents/results/logs/coding-team-step11/. The plan's step-11 report
// (evals/probes/coding-team-2026-11-28/report.mts) reads those: each member session's tokens, time and answer, the
// consult count and the result line. A run passes here when its task's command answered and its record was kept.

import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, type TestContext } from 'vitest';

import { CODING_TEAM_CASES, evalReadiness, recordFolder, scoreRun } from '../../evals/coding-team/score.js';
import { CLI_MS, LAUNCH_MS, STEP11_RUNS, caseMs, runMs } from './coding-team-eval-bounds.js';
import { DIRECTOR, TEAM, observe, packState, rig } from './coding-team-eval-support.js';
import { REPO, agentSuite, type AgentSuite } from './support.js';

const RUNG = process.env['CODING_TEAM_RUNG'];
const problems = evalReadiness(RUNG, packState());
if (problems.length > 0) throw new Error(`the coding team's step 11 cannot start:\n- ${problems.join('\n- ')}`);
const MODEL = RUNG ?? '';

const LADDER = 'coding';
const USER = 'sam';
/** Step 11's task: R30's case 2, "fix the defect". */
const TASK = CODING_TEAM_CASES.find((c) => c.id === 'sum-empty');
if (TASK === undefined) throw new Error("evals/coding-team/score.ts has no case 'sum-empty'");
const SUM_EMPTY = TASK;
/** Where each run's records go, beside the suite's results file. */
const OUT = join(REPO, 'tests', 'agents', 'results', 'coding-team-step11');
/** The records' JSON indent. */
const JSON_INDENT = 2;

let suite: AgentSuite;
const made: string[] = [];

beforeAll(async () => {
  rmSync(OUT, { recursive: true, force: true });
  mkdirSync(OUT, { recursive: true });
  suite = await agentSuite('coding-team-step11', 'ct-step11');
});

afterAll(async () => {
  await suite.finish();
  made.forEach((path) => {
    rmSync(path, { recursive: true, force: true });
  });
});

/** One run: a fresh repository set as the folder, the launch on the rung, the task, its records kept, the stop. */
async function measuredRun(context: TestContext, n: number): Promise<string[]> {
  const channel = `ct-step11-${String(n)}`;
  const dir = join(OUT, `run-${String(n)}`);
  mkdirSync(dir, { recursive: true });
  const r = await rig({
    suite,
    channel,
    made,
    setFolder: (folder) => ['--set-folder', `team=${TEAM}`, `path=${folder}`],
  });
  const launchStarted = Date.now();
  const launched = await suite.send(
    context,
    ['--launch', `team=${TEAM}`, `channel=${channel}`, `rung=${LADDER}:${MODEL}`, '--accept-all-licenses'],
    LAUNCH_MS,
  );
  const launchMs = Date.now() - launchStarted;
  writeFileSync(join(dir, 'launch.txt'), `${launched.stdout}\n--- stderr\n${launched.stderr}\n`);
  if (launched.code !== 0) return [`the launch exited ${String(launched.code)}: ${launched.stderr}`];
  const from = new Date().toISOString();
  const started = Date.now();
  const run = await suite.send(
    context,
    [`user=${USER}`, `channel=${channel}`, `to=${DIRECTOR}`, `message=${SUM_EMPTY.task}`],
    runMs(),
  );
  const wallMs = Date.now() - started;
  const to = new Date().toISOString();
  writeFileSync(join(dir, 'reply.txt'), `${run.stdout}\n--- stderr\n${run.stderr}\n`);
  const failures: string[] = [];
  if (run.code === 0) {
    const score = scoreRun(
      SUM_EMPTY.id,
      await observe({ rig: r, reply: run.stdout, home: suite.home, evalCase: SUM_EMPTY, from, to }),
    );
    const record = recordFolder(run.stdout);
    if (record !== null && existsSync(record)) cpSync(record, join(dir, 'record'), { recursive: true });
    else failures.push(`the reply names no record folder that exists: ${String(record)}`);
    writeFileSync(
      join(dir, 'run.json'),
      `${JSON.stringify({ channel, model: MODEL, from, to, launchMs, wallMs, result: run.stdout.split('\n')[0] ?? '', score }, null, JSON_INDENT)}\n`,
    );
  } else failures.push(`the task's command exited ${String(run.code)}: ${run.stderr}`);
  const stopped = await suite.asha(['--stop', `channel=${channel}`], CLI_MS);
  if (stopped.code !== 0) failures.push(`--stop channel=${channel} exited ${String(stopped.code)}: ${stopped.stderr}`);
  suite.prove(context, [{ claim: `step 11 run ${String(n)}`, evidence: failures.join('; ') || 'records kept' }]);
  return failures;
}

describe(`the coding team on ${MODEL}, measured (coding-team step 11)`, () => {
  Array.from({ length: STEP11_RUNS }, (_, i) => i + 1).forEach((n) => {
    it(
      `run ${String(n)}: "${SUM_EMPTY.task}"`,
      async (context) => {
        suite.begin(context, {
          id: `step11-${String(n)}`,
          title: `step 11 run ${String(n)}: "${SUM_EMPTY.task}"`,
          agents: [DIRECTOR],
          expectation: 'the task answered and its record kept; step 11 measures, R30 judges',
        });
        expect(await measuredRun(context, n)).toEqual([]);
      },
      caseMs(),
    );
  });
});
