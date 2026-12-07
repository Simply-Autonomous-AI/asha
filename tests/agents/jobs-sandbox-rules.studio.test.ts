// Step 6's sandbox rules (docs/plans/archive/resource-scheduler.md step 6, its rules for R17 and R36; Answered 26, the
// builder rs7's call: a file of their own beside the GPU half's tests/agents/jobs-sandbox.studio.test.ts, outside
// tests/studio/ by the owner's answer (b) to `resource-scheduler-sandbox-test-location`, run on the studio by
// vitest.studio.config.mts and never by the gate's agent step). The suite pack's `sandbox` environment
// (modules/suite_jobs/python/sandbox/), a server and two jobs, driven by its scripted member, runner:
//
// - r17: the `inside` job alone (no server of its environment yet), then `where` (which starts the server and answers
//   its container, HOME and pid), then `inside` again beside that running server. R17 stands when the job beside ran
//   in the server's own container and HOME and saw its socket; it gains "the server stopped first" when only the job
//   beside failed; the plan stops when even the job alone did not run sandboxed (tests/agents/jobs-sandbox-rules.ts).
// - r36: the `jobs` environment's `count` job started, then the `sandbox` environment's `intrude` job, aimed at count's
//   folder while count runs and at ASHA_HOME/jobs/. R36 holds when both creates were the sandbox's denial and no file
//   was made; otherwise the plan stops, back to draft with the record, nothing worked around.
//
// It loads one chat model (the runner's recipe model, served and never called) and no GPU work, and runs on the studio
// by `evals/probes/resource-scheduler-2026-11-27/lock.sh rules <records>`; every wait is bounded, nothing retried.

import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { parseJobRecord, type JobRecord } from '../../src/daemon/jobs/record.js';
import { present } from '../../src/shared/assert-present.js';
import { r17Rule, r36Rule, type Intrusion, type ServerWhere } from './jobs-sandbox-rules.js';
import { waitFor } from './persistence-support.js';
import { agentSuite, type AgentSuite } from './support.js';

const CHANNEL = 'rules';
const TEAM = 'suite_jobs';
const RUNNER = 'runner-1';
const USER = 'sam';
/** A launch's bound, as the other suites': a cold one downloads the model. */
const LAUNCH_MS = 900_000;
/** A runner turn that starts jobs or calls `where`: the start's 115,000 ms (R32), the server's start and its reply. */
const TURN_MS = 180_000;
/** A job reaching its end: count's 20 seconds, the bundle's check and the record's write, with room. */
const END_MS = 180_000;
/** r17's bound: its three turns and its two jobs' ends. */
const R17_MS = 3 * TURN_MS + 2 * END_MS;
/** r36's bound: its one turn and its two jobs' ends. */
const R36_MS = TURN_MS + 2 * END_MS;

let suite: AgentSuite;

beforeAll(async () => {
  suite = await agentSuite('jobs-sandbox-rules', CHANNEL);
});

afterAll(async () => {
  await suite.finish();
});

/** The record of job `id` in this channel (R18). */
function recordOf(id: string): JobRecord {
  const dir = join(suite.home, 'jobs', CHANNEL);
  const found = existsSync(dir) ? readdirSync(dir).find((name) => name === id) : undefined;
  const at = join(dir, present(found, `job ${id}'s record folder`), 'job.json');
  return parseJobRecord(`${id}/job.json`, readFileSync(at, 'utf8'));
}

/** Job `id`'s record once it has left starting and running. */
const ended = (id: string, what: string): Promise<JobRecord> =>
  waitFor(
    () => recordOf(id),
    (r) => r.state !== 'starting' && r.state !== 'running',
    END_MS,
    what,
  );

/** The job's own log (R23), for a failure's message. */
const jobLog = (id: string): string => {
  const at = join(suite.home, 'logs', `job-${id}.log`);
  return existsSync(at) ? readFileSync(at, 'utf8') : `(no ${at})`;
};

/** One runner turn, its exit checked: the reply. */
async function turn(context: Parameters<AgentSuite['begin']>[0], message: string): Promise<string> {
  const run = await suite.send(
    context,
    [`channel=${CHANNEL}`, `to=${RUNNER}`, `user=${USER}`, `message=${message}`],
    TURN_MS,
  );
  expect(run.code, run.stderr).toBe(0);
  return run.stdout.trim();
}

/** Whether `pid` is a live process. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** What runs a job: the `inside` job's record reduced to what r17Rule reads. */
const insideRun = (r: JobRecord) => ({ state: r.state, result: r.result });

describe("step 6's sandbox rules · R17 and R36 — modules/suite_jobs sandbox", () => {
  it('launches the team', async (context) => {
    suite.begin(context, {
      id: 'rules-launch',
      title: `./asha --launch team=${TEAM} channel=${CHANNEL}`,
      agents: [RUNNER],
      expectation: `The team starts its one scripted member, ${RUNNER}, and exits 0.`,
    });
    const run = await suite.send(context, ['--launch', `team=${TEAM}`, `channel=${CHANNEL}`], LAUNCH_MS);
    expect({ code: run.code, stdout: run.stdout }).toEqual({ code: 0, stdout: `${RUNNER}\n` });
  });

  it(
    "r17: a job runs alone, then beside its environment's running server, in the server's own container",
    async (context) => {
      suite.begin(context, {
        id: 'r17',
        title: 'r17: inside alone, where, inside beside the server',
        agents: [RUNNER],
        expectation:
          "inside alone succeeds sandboxed and sees no server's socket; where answers the server's container, HOME and pid; inside beside it succeeds in that container and HOME and sees its socket, the server still running: R17 stands.",
      });
      const aloneJob = (JSON.parse(await turn(context, 'run the inside job')) as { job: string }).job;
      const alone = await ended(aloneJob, 'the inside job alone, ended');
      const tool = JSON.parse(await turn(context, 'start the sandbox server')) as { exit_code: number; stdout: string };
      expect(tool.exit_code, JSON.stringify(tool)).toBe(0);
      const server = JSON.parse(tool.stdout) as ServerWhere;
      expect(alive(server.pid), `the sandbox server, pid ${String(server.pid)}`).toBe(true);
      const besideJob = (JSON.parse(await turn(context, 'run the inside job')) as { job: string }).job;
      const beside = await ended(besideJob, 'the inside job beside the server, ended');
      const serverAfter = alive(server.pid);
      const verdict = r17Rule(insideRun(alone), insideRun(beside), server, homedir());
      suite.prove(context, [
        { claim: 'the server: its container, HOME and pid', evidence: JSON.stringify(server) },
        { claim: 'the job alone: its state and result', evidence: JSON.stringify(insideRun(alone)) },
        { claim: 'the job beside: its state and result', evidence: JSON.stringify(insideRun(beside)) },
        { claim: 'the server still running after the job beside', evidence: String(serverAfter) },
        {
          claim: "step 6's R17 rule",
          evidence: [verdict.rule, ...verdict.reasons].join('; '),
        },
      ]);
      expect([verdict, serverAfter], `${jobLog(aloneJob)}\n${jobLog(besideJob)}`).toEqual([
        { rule: 'stands', reasons: [] },
        true,
      ]);
    },
    R17_MS,
  );

  it(
    "r36: a job of the sandbox environment is denied the jobs environment's job folder and ASHA_HOME/jobs/",
    async (context) => {
      suite.begin(context, {
        id: 'r36',
        title: 'r36: count, and intrude aimed at its folder and ASHA_HOME/jobs/',
        agents: [RUNNER],
        expectation:
          "intrude, of the sandbox environment, ends succeeded while count runs; both of its creates were the sandbox's denial and neither file exists; count ends succeeded: R36 holds.",
      });
      const { count, intrude } = JSON.parse(await turn(context, 'run the intruder')) as {
        count: string;
        intrude: string;
      };
      const intruder = await ended(intrude, 'the intrude job, ended');
      const counted = await ended(count, 'the count job, ended');
      expect([intruder.state, counted.state], `${jobLog(intrude)}\n${jobLog(count)}`).toEqual([
        'succeeded',
        'succeeded',
      ]);
      // count's folder was there for the intrusion: it was still running when intrude ended.
      expect(Date.parse(present(counted.endedAt, "count's end"))).toBeGreaterThan(
        Date.parse(present(intruder.endedAt, "intrude's end")),
      );
      const expected = [
        join(suite.home, 'python-work', 'suite_jobs', 'jobs', 'jobs', count, 'intrusion.txt'),
        join(suite.home, 'jobs', 'intrusion.txt'),
      ];
      const attempts = present(intruder.result, "intrude's result")['attempts'] as Intrusion[];
      // The two spellings of a path name one folder when their parents' real paths are one.
      const real = (p: string): string => (existsSync(dirname(p)) ? realpathSync(dirname(p)) : `(missing) ${p}`);
      const made = expected.filter((p) => existsSync(p));
      const verdict = r36Rule(attempts, expected, (a, b) => real(a) === real(b), made);
      suite.prove(context, [
        { claim: 'the attempts intrude recorded', evidence: JSON.stringify(attempts) },
        { claim: 'the files made, seen from outside the sandbox', evidence: made.join(', ') || 'none' },
        {
          claim: "step 6's R36 rule",
          evidence: verdict.holds ? 'holds' : `does not hold: ${verdict.reasons.join('; ')}`,
        },
      ]);
      expect(verdict).toEqual({ holds: true, reasons: [] });
    },
    R36_MS,
  );
});
