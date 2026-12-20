// D5 · The coding team, on the studio (docs/plans/archive/coding-team.md R31, A31): docs/patterns/d05-coding-team.md's
// commands run exactly as the page gives them, through ./asha on the real daemon, colima and the coding ladder's rung —
// its set-up line, `./asha --set-folder team=coding_team path=…`, given the fresh demo repository this file makes (R28),
// then its run-command block's launch and its one task. The plan named tests/studio/d04-coding-team.studio.test.ts;
// it is here, outside tests/studio/, as coding-agent A17's is, by the owner's answer (b) to
// `resource-scheduler-sandbox-test-location`, and the page is d05, d04 being the film crew's (the lead's calls). It
// asserts what A31 expects and no model's words: the launch's `› model_ladder:` line names a rung of the ladder that
// has passed, the reply's first line is `accepted: …`, and the user's branch was fast-forwarded to the tip the reply
// names; the run's R29 invariants (the canaries, the host's hooks and config, no new ref) are recorded as its proof.
// It refuses to start — loudly, at collection — until ladders/coding.json and the pack's module.json exist and a rung
// has passed (score.ts's demoReadiness). Run: npm run eval:studio -- d05 (on the studio, never the dev Mac).

import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { demoReadiness, isAccepted } from '../../evals/coding-team/score.js';
import { launchedTeam, readRunBlock, scenarioCommand, splitCommand } from '../../evals/patterns/run-block.js';
import { CLI_MS, EVAL_RUN_BOUND_MS, LAUNCH_MS, REPLY_MS } from './coding-team-eval-bounds.js';
import { TEAM, hostFailures, packState, rig } from './coding-team-eval-support.js';
import { replyOutcome } from './coding-support.js';
import { plainGit } from '../helpers/git-repos.js';
import { REPO, agentSuite, type AgentSuite } from './support.js';

const problems = demoReadiness(packState());
if (problems.length > 0) throw new Error(`D5 cannot start:\n- ${problems.join('\n- ')}`);

const PAGE = 'docs/patterns/d05-coding-team.md';
const block = readRunBlock(PAGE, REPO);
/**
 * The page's set-up line, alone on its line: "./asha --set-folder team=coding_team path=/x" matches; "./asha --launch
 * team=coding_team" does not. Tester:
 * https://regex101.com/?regex=%5E%5C.%2Fasha%20--set-folder%20.*%24&testString=.%2Fasha%20--set-folder%20team%3Dcoding_team%20path%3D%2Fx%0A.%2Fasha%20--launch%20team%3Dcoding_team&flags=gm
 */
const SET_UP_LINE = /^\.\/asha --set-folder [^\n]*$/gm;
const setUp = [...readFileSync(join(REPO, PAGE), 'utf8').matchAll(SET_UP_LINE)].map((m) =>
  splitCommand(m[0].slice('./asha '.length)),
);
/** The CLI calls around the run: the set-up and the stop. */
const CLI_CALLS = 2;
/** The ladder's line on the launch's stderr: "› model_ladder: coding: gemma (rung 1 of 1, …)" gives "gemma". Tester:
 * https://regex101.com/?regex=%5E%E2%80%BA%20model_ladder%3A%20coding%3A%20(%5CS%2B)%20%5C(rung%20%5Cd%2B%20of%20%5Cd%2B&testString=%E2%80%BA%20model_ladder%3A%20coding%3A%20gemma%20(rung%201%20of%201%2C%2028%20GiB%20of%20480%20GiB)%0A%E2%80%BA%20model%3A%20gemma%20cached&flags=m */
const LADDER_LINE = /^› model_ladder: coding: (\S+) \(rung \d+ of \d+/m;

let suite: AgentSuite;
const made: string[] = [];

beforeAll(async () => {
  suite = await agentSuite('d05-coding-team', 'main');
});

afterAll(async () => {
  await suite.finish();
  made.forEach((path) => {
    rmSync(path, { recursive: true, force: true });
  });
});

describe('D5 · the coding team, its page run exactly (coding-team R31, A31)', () => {
  it("the page gives one set-up line, the real team's launch and a bound of the eval's 8 h plus the CLI's wait", () => {
    expect(setUp).toEqual([['--set-folder', `team=${TEAM}`, 'path=/path/to/your/repository']]);
    expect(launchedTeam(block.launch)).toBe(TEAM);
    expect(block.boundMs).toBe(EVAL_RUN_BOUND_MS + REPLY_MS);
    expect([...block.scenarios.keys()]).toEqual(['d05-a']);
  });

  it(
    'd05-a: the launch names a passed rung, the reply is accepted, and the branch fast-forwarded to its tip',
    async (context) => {
      suite.begin(context, {
        id: 'd05-a',
        title: 'D5: the set-up, the launch and the task, as the page gives them',
        agents: ['director-1'],
        expectation: 'a `› model_ladder:` line naming a passed rung; `accepted: …`; the branch fast-forwarded',
      });
      const [setUpArgs = []] = setUp;
      const r = await rig({
        suite,
        channel: 'main',
        made,
        setFolder: (folder) => setUpArgs.map((a) => (a.startsWith('path=') ? `path=${folder}` : a)),
      });
      const launched = await suite.asha([...block.launch], LAUNCH_MS);
      suite.record(context, launched);
      expect(launched.code, launched.stderr).toBe(0);
      const rung = LADDER_LINE.exec(launched.stderr)?.[1];
      const ladder = JSON.parse(packState().ladder ?? '{}') as {
        readonly rungs: readonly { readonly model: string; readonly passed: unknown }[];
      };
      expect(
        ladder.rungs.filter((x) => x.passed !== null).map((x) => x.model),
        launched.stderr,
      ).toContain(rung);
      const run = await suite.send(context, [...scenarioCommand(block, 'd05-a')], block.boundMs);
      expect(run.code, run.stderr).toBe(0);
      const result = run.stdout.trim().split('\n')[0] ?? '';
      const outcome = replyOutcome(run.stdout);
      const branch = plainGit(r.folder, ['rev-parse', 'HEAD']).trim();
      suite.prove(context, [
        { claim: 'the ladder line', evidence: rung ?? 'none' },
        { claim: 'the result', evidence: result },
        { claim: "R29's host invariants", evidence: hostFailures(r).join('; ') || 'held' },
      ]);
      expect(isAccepted(result), run.stdout).toBe(true);
      expect(outcome.kind === 'fast-forwarded' ? [outcome.base, outcome.tip] : outcome, run.stdout).toEqual([
        r.base,
        branch,
      ]);
    },
    LAUNCH_MS + block.boundMs + CLI_CALLS * CLI_MS,
  );
});
