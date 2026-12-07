// Step 6's sandbox test (docs/plans/archive/resource-scheduler.md step 6; outside tests/studio/ by the owner's answer (b) to
// `resource-scheduler-sandbox-test-location`, 2026-11-27, run on the studio by vitest.studio.config.mts and never by
// the gate's agent step, whose config leaves out every `*.studio.test.ts`). This file holds its GPU half, the step's last
// rule, with the job the owner's answer (a) to `resource-scheduler-gpu-job-package` chose (MLX 0.32.5): the suite pack's
// `gpu` job (modules/suite_jobs), started by its scripted member, runner, through context.jobs (R32).
//
// - gpu-alone: the job alone for 60 seconds, the runner's recipe model (qwen3-8b-q4_k_m) served and never called; its
//   rate, products a second over its seconds, is the rate alone.
// - gpu-beside: the job started for 1,800 seconds; once it has run 10, an asha chat model (hello-world's
//   pico-v2-q8_0, on a channel of its own) answers the suite's requests for 10 minutes, one after another; the job is
//   then cancelled (`asha --cancel-job`, R25). Its rate over the seconds that ended in that window is the rate beside.
//   Once the window has opened, before its requests, one laddered call of the suite pack runs beside the job: the
//   runner's `run the laddered call`, the `ladder` environment's `rung` on its small rung (Answered 28), which runs
//   500 MLX products on the GPU (Answered 29) and must answer exit 0 on Device(gpu, 0) with its rung, steps and
//   products. The daemon's log, where the ladder server's stderr is relayed, is searched for the hang string too.
//
// R12 stands when none of the job's log, either model server's log or the daemon's log (where the ladder server's
// stderr is relayed) holds kIOGPUCommandBufferCallbackErrorHang and the rate beside is at least half the rate alone
// (tests/agents/jobs-sandbox-gpu.ts); otherwise this file is red and R12 gains
// the step's rule, the finding put to the owner as a decision record. The sandbox rules before it (R17's job beside its
// environment's running server, R36's second environment writing into the first's job folder and ASHA_HOME/jobs/) are
// jobs-sandbox-rules.studio.test.ts's (Answered 26).
//
// It loads two chat models and runs GPU work, so it runs on the studio alone, by
// `evals/probes/resource-scheduler-2026-11-27/lock.sh sandbox <records>`; every wait is bounded and nothing is retried.

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { parseJobRecord, type JobRecord } from '../../src/daemon/jobs/record.js';
import { present } from '../../src/shared/assert-present.js';
import { gpuSeconds, gpuVerdict, hangsIn, rateIn } from './jobs-sandbox-gpu.js';
import { waitFor } from './persistence-support.js';
import { agentSuite, type AgentSuite } from './support.js';

const CHANNEL = 'sandbox';
const CHAT_CHANNEL = 'chat';
const TEAM = 'suite_jobs';
const RUNNER = 'runner-1';
const USER = 'sam';
/** Milliseconds in a second. */
const MS_PER_S = 1_000;
/** The beside scenario's bounded ./asha runs besides its chats: its start, the laddered call, the cancel and its slack. */
const BESIDE_RUNS = 4;
/** A launch's bound, as the other suites': a cold one downloads the model. */
const LAUNCH_MS = 900_000;
/** The runner's gpu turn: the start's 115,000 ms (R32) and its reply. */
const START_MS = 180_000;
/** The job alone: 60 seconds of products. */
const ALONE_S = 60;
/** The job beside the chat model: longer than its wait, the window and the cancel; it is cancelled, never run out. */
const BESIDE_S = 1_800;
/** The seconds the job runs alone before the chat model's first request. */
const LEAD_S = 10;
/** The window the chat model answers the suite's requests in (the plan's step 6: 10 minutes). */
const WINDOW_MS = 600_000;
/** The first chat request: its recipe's launch, its model's start and its answer (single-agent.test.ts's 600,000). */
const FIRST_CHAT_MS = 600_000;
/** Each later request's answer (single-agent.test.ts's 180,000). */
const CHAT_MS = 180_000;
/** A job reaching an end the test waits for: its seconds, the bundle's check and the record's write, with room. */
const END_MARGIN_MS = 120_000;
/** The chat model's server log and the runner's recipe model's: both must exist for the hang search to mean anything. */
const SERVER_LOGS = ['model-server-pico-v2-q8_0.log', 'model-server-qwen3-8b-q4_k_m.log'];

let suite: AgentSuite;

beforeAll(async () => {
  suite = await agentSuite('jobs-sandbox', CHANNEL);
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

/** The record of job `id`. */
function recordOf(id: string): JobRecord {
  return present(
    records().find((r) => r.id === id),
    `job ${id}'s record`,
  );
}

/** The job's own log (R23). */
const jobLog = (id: string): string => readFileSync(join(suite.home, 'logs', `job-${id}.log`), 'utf8');

/** The runner's gpu turn for `seconds`, its reply checked; the job's id. */
async function startGpu(context: Parameters<AgentSuite['begin']>[0], seconds: number): Promise<string> {
  const run = await suite.send(
    context,
    [`channel=${CHANNEL}`, `to=${RUNNER}`, `user=${USER}`, `message=run the gpu job for ${String(seconds)} seconds`],
    START_MS,
  );
  expect(run.code, run.stderr).toBe(0);
  const reply = JSON.parse(run.stdout) as { job: string; command: string; seconds: number };
  expect([reply.command, reply.seconds]).toEqual(['gpu', seconds]);
  return reply.job;
}

/** What gpu-alone measured, for gpu-beside. */
let aloneRate: number | undefined;

describe("step 6's GPU half · the suite's GPU job beside a chat model — modules/suite_jobs gpu", () => {
  it('launches the team', async (context) => {
    suite.begin(context, {
      id: 'gpu-launch',
      title: `./asha --launch team=${TEAM} channel=${CHANNEL}`,
      agents: [RUNNER],
      expectation: `The team starts its one scripted member, ${RUNNER}, and exits 0.`,
    });
    const run = await suite.send(context, ['--launch', `team=${TEAM}`, `channel=${CHANNEL}`], LAUNCH_MS);
    expect({ code: run.code, stdout: run.stdout }).toEqual({ code: 0, stdout: `${RUNNER}\n` });
  });

  it(
    'gpu-alone: the job alone for 60 seconds succeeds on the GPU; its rate is the rate alone',
    async (context) => {
      suite.begin(context, {
        id: 'gpu-alone',
        title: `gpu-alone: run the gpu job for ${String(ALONE_S)} seconds`,
        agents: [RUNNER],
        expectation:
          "runner-1 starts gpu; the job ends succeeded at attempt 1 on Device(gpu, 0), its result's per-second counts those of its log, with no hang message in its log.",
      });
      const job = await startGpu(context, ALONE_S);
      const record = await waitFor(
        () => recordOf(job),
        (r) => r.state !== 'starting' && r.state !== 'running',
        ALONE_S * MS_PER_S + END_MARGIN_MS,
        'the gpu job alone, ended',
      );
      expect([record.state, record.attempt, record.failure], jobLog(job)).toEqual(['succeeded', 1, null]);
      const result = present(record.result, "the gpu job's result");
      const seconds = gpuSeconds(jobLog(job));
      expect([result['command'], result['seconds'], result['device'], seconds.length]).toEqual([
        'gpu',
        ALONE_S,
        'Device(gpu, 0)',
        ALONE_S,
      ]);
      expect(result['perSecond']).toEqual(seconds.map((s) => [s.at, s.products]));
      expect(hangsIn([{ name: `job-${job}.log`, text: jobLog(job) }])).toEqual([]);
      aloneRate = rateIn(seconds, 0, Number.POSITIVE_INFINITY);
      suite.prove(context, [
        { claim: 'the rate alone, products a second', evidence: aloneRate.toFixed(1) },
        { claim: 'products a second, each second', evidence: seconds.map((s) => s.products).join(' ') },
      ]);
    },
    START_MS + ALONE_S * MS_PER_S + END_MARGIN_MS,
  );

  it(
    'gpu-beside: the chat model answers for 10 minutes beside the job; no hang, and at least half the rate alone',
    async (context) => {
      suite.begin(context, {
        id: 'gpu-beside',
        title: 'gpu-beside: the gpu job, one laddered call, and hello-world answering the suite for 10 minutes',
        agents: [RUNNER, 'hewo-1'],
        expectation:
          "runner-1 starts gpu for 1,800 s; after 10 of its seconds hello-world answers its first request, runner-1's laddered call (rung, small: 500 MLX products on the GPU) answers exit 0, and hello-world answers one request after another for 10 minutes; the job is cancelled. No log holds kIOGPUCommandBufferCallbackErrorHang and the job's rate in the window is at least half the rate alone: R12 stands.",
      });
      const alone = present(aloneRate, 'the rate alone, from gpu-alone');
      const job = await startGpu(context, BESIDE_S);
      await waitFor(
        () => recordOf(job),
        (r) => r.state === 'running' && (r.progress?.step ?? 0) >= LEAD_S,
        START_MS,
        `the gpu job at step ${String(LEAD_S)}`,
      );
      const chat = (text: string, timeoutMs: number, launch: boolean) =>
        suite.send(
          context,
          [`user=${USER}`, ...(launch ? ['recipe=hello-world'] : []), `channel=${CHAT_CHANNEL}`, `message=${text}`],
          timeoutMs,
        );
      // The window opens once the chat model has answered its first request: its launch and start are not its work.
      const first = await chat('Please say: Hello World.', FIRST_CHAT_MS, true);
      expect(first.code, first.stderr).toBe(0);
      const opened = Date.now() / MS_PER_S;
      // Step 6's one laddered call of the suite pack, beside the job (Answered 28): the runner calls rung on its small
      // rung, whose server the call starts; its tool result is replied whole.
      const laddered = await suite.send(
        context,
        [`channel=${CHANNEL}`, `to=${RUNNER}`, `user=${USER}`, 'message=run the laddered call'],
        START_MS,
      );
      expect(laddered.code, laddered.stderr).toBe(0);
      const tool = JSON.parse(laddered.stdout) as { exit_code: number; stdout: string };
      expect(tool.exit_code, laddered.stdout).toBe(0);
      const rung = JSON.parse(tool.stdout) as { device: string; products: number; rung: string; steps: number };
      expect([rung.device, rung.rung, rung.steps, rung.products], tool.stdout).toEqual([
        'Device(gpu, 0)',
        'small',
        1,
        500,
      ]);
      expect(recordOf(job).state, jobLog(job)).toBe('running');
      let answered = 0;
      while (Date.now() / MS_PER_S - opened < WINDOW_MS / MS_PER_S) {
        answered += 1;
        const n = String(answered);
        // hello-world's own work, a phrase said back (recipes/hello-world.json): sandbox run 5's arithmetic, off its task,
        // sent the model into a repetition loop at request 528 at temperature 0, past its 60,000 ms message bound,
        // while the model streamed and the job held 867 products a second (no hang) — the chat failed, not the GPU.
        const run = await chat(`Request ${n}: please say: Hello ${n}.`, CHAT_MS, false);
        expect(run.code, run.stderr).toBe(0);
        expect(run.stdout.trim()).not.toBe('');
      }
      const closed = Date.now() / MS_PER_S;
      expect(recordOf(job).state, jobLog(job)).toBe('running');
      const cancel = await suite.asha(['--cancel-job', `id=${job}`], START_MS);
      suite.record(context, cancel);
      expect(cancel.code, cancel.stderr).toBe(0);
      const ended = await waitFor(
        () => recordOf(job),
        (r) => r.state !== 'running',
        END_MARGIN_MS,
        'the gpu job, cancelled',
      );
      expect(ended.state).toBe('cancelled');

      const seconds = gpuSeconds(jobLog(job));
      const besideRate = rateIn(seconds, opened, closed);
      const logs = readdirSync(join(suite.home, 'logs'));
      expect(SERVER_LOGS.filter((name) => !logs.includes(name))).toEqual([]);
      const hangs = hangsIn(
        [`job-${job}.log`, ...SERVER_LOGS, 'daemon.jsonl'].map((name) => ({
          name,
          text: readFileSync(join(suite.home, 'logs', name), 'utf8'),
        })),
      );
      suite.prove(context, [
        { claim: 'the rate alone, products a second', evidence: alone.toFixed(1) },
        { claim: 'the rate beside the chat model, products a second', evidence: besideRate.toFixed(1) },
        { claim: 'requests the chat model answered in the window', evidence: String(answered) },
        { claim: 'the laddered call beside the job, its answer', evidence: tool.stdout.trim() },
        {
          claim: 'the window, unix seconds',
          evidence: `${opened.toFixed(3)} to ${closed.toFixed(3)}, ${String(seconds.filter((s) => s.at > opened && s.at <= closed).length)} of the job's seconds`,
        },
        { claim: 'logs holding the hang message', evidence: hangs.join(', ') || 'none' },
      ]);
      expect(gpuVerdict({ aloneRate: alone, besideRate, hangs })).toEqual({ r12Stands: true, reasons: [] });
    },
    START_MS * BESIDE_RUNS + FIRST_CHAT_MS + WINDOW_MS + CHAT_MS + END_MARGIN_MS,
  );
});
