// A21 (docs/plans/archive/resource-scheduler.md R32, its build notes' "The suite, turn by turn"): the jobs routes through ./asha,
// the daemon, a real job process of the suite pack's signed host bundle (modules/suite_jobs), and the pack's scripted
// member, runner, on the test-only image images/suite-jobs, which makes no model call. Two scenarios on one channel:
//
// - jobs-a: "run the job" — the runner starts the pack's 20-second `count` job, writes its ledger, and in its own next
//   unit waits in two long-polls (10,000 ms, then 240,000), collects the job's `out` folder into /channel/out, hashes the
//   collected count.txt, discards the job and replies with what it saw; the digest is the record's `outputs` entry.
// - jobs-b: "run the long job" — the 120-second `checkpointed` job, a checkpoint every 10 steps. Once its record shows
//   step 30 and the ledger is saved, the daemon is killed (SIGKILL): a `--stop` would drain the member, whose wait is the
//   delivery in hand, so the job would end `succeeded` at attempt 1 (stopDaemon in src/daemon/compose.ts; the lead's call,
//   the plan's Answered 20). The team is launched again on the channel: the start's sweep sets the record `interrupted`
//   (R26), the daemon restores the channel's files and posts `continue` to the runner (film-crew R29a), which reads its
//   ledger, resumes the job (R27) and finishes it; the job ends `succeeded` at attempt 2, its log showing it began from
//   a checkpoint, not from step 0.
//
// It loads the recipe's model (qwen3-8b-q4_k_m, never called), so it runs on the studio, by
// `evals/probes/resource-scheduler-2026-11-27/lock.sh a21 <records>`; every wait is bounded and nothing is retried.

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, type TestContext } from 'vitest';

import { parseJobRecord, type JobRecord } from '../../src/daemon/jobs/record.js';
import { pythonWorkDir } from '../../src/daemon/python/server.js';
import { present } from '../../src/shared/assert-present.js';
import { daemonLog, docker, killDaemonAt, relaunchLog, waitFor } from './persistence-support.js';
import { agentSuite, containerOf, type AgentSuite } from './support.js';
import { withStops } from './suite-bounds.js';

const CHANNEL = 'jobs';
const TEAM = 'suite_jobs';
const RUNNER = 'runner-1';
/** A launch's bound, as the other suites': a cold one downloads the model. */
const LAUNCH_MS = 900_000;
/**
 * One message's run: the start's 115,000 ms (R32), the two long-polls (10,000 + 240,000 ms, which the SDK bounds at
 * 255,000), the collect's 615,000 and the rest, under the runner's two deliveries' 4,565,000 ms each (R34's least over its where grant).
 */
const TURN_MS = 700_000;
/** The long job's record reaching step 30: the start, the bundle's check and 30 one-second steps, three times over. */
const STEP_MS = 180_000;
/** The relaunch's resumed job ending: the resume's start, at most 90 steps of a second, the collect and the discard. */
const RESUMED_MS = 600_000;
/** The step the long job's record must show before the kill: three of its checkpoints written. */
const KILL_AT_STEP = 30;
/** The ledger's last write after the record's discard: the runner's next two file calls. */
const LEDGER_MS = 60_000;

let suite: AgentSuite;

beforeAll(async () => {
  suite = await agentSuite('suite-jobs', CHANNEL);
});

afterAll(async () => {
  await suite.finish();
});

/** The job records of this channel, read whole from the home (R18). */
function records(): JobRecord[] {
  const dir = join(suite.home, 'jobs', CHANNEL);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).map((id) =>
    parseJobRecord(`${id}/job.json`, readFileSync(join(dir, id, 'job.json'), 'utf8')),
  );
}

/** The one record of `command` on this channel; any other count throws. */
function recordOf(command: string): JobRecord {
  const found = records().filter((r) => r.command === command);
  if (found.length !== 1) throw new Error(`expected one ${command} job on ${CHANNEL}, found ${String(found.length)}`);
  return present(found[0], `the ${command} job`);
}

/** The record's sealed output entry for count.txt, collected into /channel/out. */
function countOutput(record: JobRecord): { path: string; size: number; sha256: string } {
  expect(record.outputs?.map((o) => o.path)).toEqual(['channel/out/count.txt', 'result.json']);
  return present(record.outputs?.[0], "the record's count.txt output");
}

/** The runner's message, as alice. */
const message = (text: string): string[] => [`channel=${CHANNEL}`, `to=${RUNNER}`, 'user=alice', `message=${text}`];

/** The ledger the runner keeps in the channel's files, read from its running container. */
async function ledger(): Promise<Record<string, unknown> | null> {
  const container = containerOf(suite.home, CHANNEL, RUNNER);
  const text = await docker(['exec', container, 'cat', '/channel/jobs.json']).catch((error: unknown) => {
    // cat's own words for a file that is not there: matches "cat: can't open '/channel/jobs.json': No such file or
    // directory"; rejects "Error response from daemon: No such container: 4f1c". Tester:
    // https://regex101.com/?regex=No%20such%20file%20or%20directory&testString=cat%3A%20can%27t%20open%20%27%2Fchannel%2Fjobs.json%27%3A%20No%20such%20file%20or%20directory%0AError%20response%20from%20daemon%3A%20No%20such%20container%3A%204f1c
    if (error instanceof Error && /No such file or directory/.test(error.message)) return null;
    throw error;
  });
  return text === null ? null : (JSON.parse(text) as Record<string, unknown>);
}

/** Polls `read` every second until `done` holds, at most `timeoutMs`; throws naming `what` past it. */
async function eventually<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs: number, what: string) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`not within ${String(timeoutMs)} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
}

/** The job's events of `event` in `log`, by its id. */
const eventsOf = (log: readonly Record<string, unknown>[], event: string, job: string) =>
  log.filter((r) => r['event'] === event && r['job'] === job);

describe('A21 · a scripted member runs, waits for, collects, discards and resumes a job — modules/suite_jobs', () => {
  it('launches the team', async (context) => {
    suite.begin(context, {
      id: 'jobs-launch',
      title: `./asha --launch team=${TEAM} channel=${CHANNEL}`,
      agents: [RUNNER],
      expectation: `The team starts its one scripted member, ${RUNNER}, and exits 0.`,
    });
    const run = await suite.send(context, ['--launch', `team=${TEAM}`, `channel=${CHANNEL}`], LAUNCH_MS);
    expect({ code: run.code, stdout: run.stdout }).toEqual({ code: 0, stdout: `${RUNNER}\n` });
  });

  it('jobs-a: the 20-second job started, waited for in two long-polls, collected and discarded', async (context) => {
    suite.begin(context, {
      id: 'jobs-a',
      title: 'jobs-a: run the job',
      agents: [RUNNER],
      expectation:
        "runner-1 starts count, waits 10,000 ms (running) and 240,000 ms (succeeded), collects /channel/out, discards the job and replies the collected count.txt's sha256, which equals the record's outputs entry; the record is kept, discarded, its folders gone.",
    });
    const run = await suite.send(context, message('run the job'), TURN_MS);
    expect(run.code, run.stderr).toBe(0);
    const record = recordOf('count');
    const output = countOutput(record);
    expect(JSON.parse(run.stdout)).toEqual({
      job: record.id,
      command: 'count',
      attempt: 1,
      waits: ['running', 'succeeded'],
      collected: ['/channel/out'],
      sha256: output.sha256,
    });
    expect([record.state, record.attempt, record.discarded, record.stopAsked, record.result]).toEqual([
      'succeeded',
      1,
      true,
      null,
      { attempt: 1, command: 'count', resumedFrom: 0, steps: 20 },
    ]);
    // The discard removed the job's folder and its sealed output, and kept the record (R30).
    expect([
      existsSync(join(pythonWorkDir(suite.home, TEAM, 'jobs'), 'jobs', record.id)),
      existsSync(join(suite.home, 'jobs', CHANNEL, record.id, 'out')),
    ]).toEqual([false, false]);
    const log = daemonLog(suite.home);
    expect(eventsOf(log, 'job.state', record.id).map((r) => r['to'])).toEqual(['starting', 'running', 'succeeded']);
    expect(
      [eventsOf(log, 'job.collected', record.id), eventsOf(log, 'job.discarded', record.id)].map((e) => e.length),
    ).toEqual([1, 1]);
    expect(await ledger()).toEqual({
      job: record.id,
      command: 'count',
      attempt: 1,
      state: 'succeeded',
      sha256: output.sha256,
    });
  });

  it(
    'jobs-b: the daemon killed mid-job; the relaunch posts continue, and the runner resumes the job to attempt 2',
    async (context: TestContext) => {
      suite.begin(context, {
        id: 'jobs-b',
        title: 'jobs-b: run the long job, the daemon killed at step 30, the team launched again',
        agents: [RUNNER],
        expectation:
          'checkpointed starts; once its record shows step 30 and the ledger is saved the daemon is killed; the relaunch sets the record interrupted, restores the files and posts continue to runner-1, which resumes the job from its last checkpoint; it ends succeeded at attempt 2, its log showing attempt 2 resumed from that checkpoint.',
      });
      // Not send(): the run ends with its daemon killed, so it is recorded as it ends, whatever it printed.
      const sent = suite.asha(message('run the long job'), TURN_MS);
      const started = await waitFor(
        () => records().filter((r) => r.command === 'checkpointed'),
        (found) => (found[0]?.progress?.step ?? 0) >= KILL_AT_STEP,
        STEP_MS,
        `the checkpointed job's record at step ${String(KILL_AT_STEP)}`,
      );
      const job = present(started[0], 'the checkpointed job').id;
      // The ledger was written in the start's delivery, whose ack the channel's checkpoint follows: a promotion after
      // the wait's unit was released — the last release to the runner, this scenario's by now — holds it.
      await waitFor(
        () => {
          const log = daemonLog(suite.home);
          const released = log.findLastIndex(
            (r) => r['event'] === 'channel.self_delivery_released' && r['handle'] === RUNNER,
          );
          return released >= 0 && log.slice(released).some((r) => r['event'] === 'state.promoted');
        },
        (saved) => saved,
        STEP_MS,
        "the channel's checkpoint after the start's ack",
      );
      await killDaemonAt(suite.home, () => true, 10_000, 'the daemon, to kill it');
      // The killed daemon's log as it ended: the relaunch's records are those after it. Not from its daemon.started,
      // which the start's job sweep (job.interrupted_found) precedes (A21's run 1, relaunchLog).
      const killedLength = daemonLog(suite.home).length;
      suite.record(context, await sent);

      const relaunched = await suite.send(context, ['--launch', `team=${TEAM}`, `channel=${CHANNEL}`], LAUNCH_MS);
      expect({ code: relaunched.code, stdout: relaunched.stdout }).toEqual({ code: 0, stdout: `${RUNNER}\n` });
      const record = await eventually(
        () => Promise.resolve(recordOf('checkpointed')),
        (r) => r.state === 'succeeded' && r.discarded,
        RESUMED_MS,
        'the resumed job succeeded and discarded',
      );
      const output = countOutput(record);
      const result = present(record.result, "the resumed job's result");
      const from = result['resumedFrom'];
      expect([record.id, record.attempt, result['attempt'], result['steps']]).toEqual([job, 2, 2, 120]);
      expect(typeof from === 'number' && from >= KILL_AT_STEP && from < 120 && from % 10 === 0, String(from)).toBe(
        true,
      );
      const jobLog = readFileSync(join(suite.home, 'logs', `job-${job}.log`), 'utf8');
      // An attempt's first line (job.py): matches "job 9f3c2a7b1d4e5f60 attempt 2: resumed from step 30"; rejects
      // "jobs server: step 3/120". Tester:
      // https://regex101.com/?regex=%20attempt%20%5Cd%3A%20&testString=job%209f3c2a7b1d4e5f60%20attempt%202%3A%20resumed%20from%20step%2030%0Ajobs%20server%3A%20step%203%2F120
      expect(jobLog.split('\n').filter((l) => / attempt \d: /.test(l))).toEqual([
        `job ${job} attempt 1: began at step 0`,
        `job ${job} attempt 2: resumed from step ${String(from)}`,
      ]);
      const after = relaunchLog(daemonLog(suite.home), killedLength);
      expect(eventsOf(after, 'job.interrupted_found', job).map((r) => r['channel'])).toEqual([CHANNEL]);
      expect(
        after.filter((r) => r['event'] === 'team.resumed').map((r) => [r['channel'], r['team'], r['member']]),
      ).toEqual([[CHANNEL, TEAM, 'runner']]);
      const kept = await eventually(ledger, (l) => l?.['state'] === 'succeeded', LEDGER_MS, 'the ledger, succeeded');
      expect(kept).toEqual({ job, command: 'checkpointed', attempt: 2, state: 'succeeded', sha256: output.sha256 });
    },
    withStops(1) + LAUNCH_MS,
  );
});
