// The model-training director at a daemon's stop (docs/plans/archive/model-training-team.md R4; A8 `resume`): `asha --stop`
// SIGTERMs every agent before it interrupts the jobs (src/daemon/compose.ts stopDaemon, resource-scheduler R26), so a
// director waiting on a job is still deciding while it drains. Its drain is its own, DIRECTOR_DRAIN_MS, sized to its
// one write a stop must let finish, a ledger line: at its bound the delivery is abandoned and the ledger is left as it
// was, for the relaunch to go on from (resume.ts). The studio gate at 6a7f76998 saw the old 2,225,000 ms drain let the
// director's own 600,000 ms bound cancel the held train job and end the run `stopped: time (train)`.
//
// (a) runs the image's own handler (wiring.ts directorHandler) in the real serveAgent, its process and client faked as
// the agent SDK's tests fake them, on the test's clock; (b) kills a child appending real ledger lines through the
// director's real `append` port and reads what it left with the real parseLedger.

import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ExportResultCode } from '@opentelemetry/core';
import type { SpanExporter } from '@opentelemetry/sdk-trace';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  AgentTelemetry,
  SIGTERM_EXIT_CODE,
  TRACE_LIMITS,
  serveAgent,
  type AgentProcess,
} from '../../src/agent-sdk/index.js';
import { ONLINE_STATUS } from '../../src/agent-sdk/channel.js';
import { AGENT_STOP_GRACE_MS, type Delivery, type PostRequest } from '../../src/shared/protocol.js';
import { traceIdFor } from '../../src/shared/trace-id.js';
import type { JobView } from '../../images/model-training-director/src/director.js';
import { ledgerLine, parseLedger, type LedgerEvent } from '../../images/model-training-director/src/ledger.js';
import { argumentsDigest } from '../../images/model-training-director/src/resume.js';
import { NEXT } from '../../images/model-training-director/src/turns.js';
import { Director, DIRECTOR_DRAIN_MS, directorHandler } from '../../images/model-training-director/src/wiring.js';
import { RecordingAgentLog } from '../helpers/fakes.js';
import { AT, BASE, FACTS, HOUR, id, sha, succeeded, T0, view } from '../helpers/model-training-turns.js';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SELF = 'director-1';
const ROWS_JOB = id(0xa6);
const EARLIER = id(0xe0);
const TRAIN_JOB = id(0x15);
/** The wait the director first asks of its held job: MAX_WAIT_MS (240,000), under its bound of 600,000. */
const FIRST_WAIT_MS = 240_000;

const roots: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function tempDir(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

const PREREG: LedgerEvent = {
  event: 'preregistration',
  at: AT,
  iteration: 1,
  parent: 0,
  kind: 'recipe',
  target: 'rank',
  value: 32,
  actsOn: null,
  predictions: {},
  sweep: null,
  text: 'Wider.',
  trained: { ...FACTS.defaults, recipe: { ...FACTS.defaults.recipe, rank: 32 } },
};

/**
 * A ledger at iteration 1's train step, with an earlier train job that succeeded: R3b's bound on the next is then the
 * director's own, its least, 600,000 ms, as the twin's second train job had in A8.
 */
const AT_TRAIN: readonly LedgerEvent[] = [
  { event: 'launch', at: AT, spec: { sha256: sha('e') }, stallIterations: 5, ceiling: null, budget: null },
  { event: 'thresholds', at: AT, values: {} },
  { event: 'job', at: AT, iteration: 0, block: 'import-rows', job: ROWS_JOB, state: 'succeeded' },
  { event: 'job', at: AT, iteration: 0, block: 'train', job: EARLIER, state: 'succeeded' },
  PREREG,
  { event: 'job', at: AT, iteration: 1, block: 'inspect', job: id(0xb0), state: 'succeeded' },
];

/**
 * The daemon's job routes as the director's context answers them: `wait` held for its whole `waitMs` on the test's
 * clock, the job running all the while (the daemon's stop interrupts it only after the director has exited).
 */
class HeldJobs {
  readonly calls: string[] = [];
  readonly #views = new Map<string, JobView>([
    [ROWS_JOB, succeeded(ROWS_JOB, 'import_rows', { result: { tokens: 880_000 } })],
    // Its hour for 880,000,000,000 tokens makes 2.5 times the 880,000 of the next a few ms: the bound's floor rules.
    [EARLIER, succeeded(EARLIER, 'train', { result: { tokens: 880_000_000_000 } })],
  ]);
  readonly #waiting: (() => void)[] = [];

  /** Resolves once the director is waiting on its train job. */
  waiting(): Promise<void> {
    return new Promise((resolve) => this.#waiting.push(resolve));
  }

  start(body: { readonly command: string }) {
    this.calls.push(`start ${body.command}`);
    this.#views.set(TRAIN_JOB, view(TRAIN_JOB, body.command, 'running', Date.now()));
    return Promise.resolve({ ok: true as const, job: TRAIN_JOB, state: 'starting' as const });
  }
  status(job: string) {
    this.calls.push(`status ${job}`);
    return Promise.resolve(this.#known(job));
  }
  wait(job: string, waitMs: number) {
    this.calls.push(`wait ${job} ${String(waitMs)}`);
    for (const wake of this.#waiting.splice(0)) wake();
    return new Promise((resolve) =>
      setTimeout(() => {
        resolve(this.#known(job));
      }, waitMs),
    );
  }
  cancel(job: string) {
    this.calls.push(`cancel ${job}`);
    const known = this.#known(job);
    if ('ok' in known) return Promise.resolve(known);
    const cancelled: JobView = { ...known, state: 'cancelled', endedAt: new Date(Date.now()).toISOString() };
    this.#views.set(job, cancelled);
    return Promise.resolve(cancelled);
  }
  collect(job: string) {
    this.calls.push(`collect ${job}`);
    return Promise.resolve({ ok: false as const, reason: 'job_unknown', detail: `no collect in this test: ${job}` });
  }
  discard(job: string) {
    this.calls.push(`discard ${job}`);
    return Promise.resolve({ ok: true as const });
  }
  #known(job: string): JobView | { readonly ok: false; readonly reason: string; readonly detail: string } {
    return this.#views.get(job) ?? { ok: false, reason: 'job_unknown', detail: `no job ${job}` };
  }
}

const answering: SpanExporter = {
  export: (_spans, done) => {
    done({ code: ExportResultCode.SUCCESS });
  },
  shutdown: () => Promise.resolve(),
};

describe('the model-training director at a daemon stop (R4, A8 resume)', () => {
  it("drains for 15,000 ms, its own figure, not AGENT_DRAIN_MS: with the span flush after it, inside the daemon's grace", () => {
    expect(DIRECTOR_DRAIN_MS).toBe(15_000);
    expect(DIRECTOR_DRAIN_MS + TRACE_LIMITS.flushTimeoutMs).toBeLessThan(AGENT_STOP_GRACE_MS);
  });

  it('stopped while waiting on its train job, it is abandoned at its drain bound: the ledger byte for byte as it was, no cancel, no result and no post', async () => {
    // The test's clock from the start: the director's (Date.now), its waits' and serveAgent's drain bound are one clock.
    vi.useFakeTimers({ now: T0 + 2 * HOUR });
    const channel = await tempDir('asha-director-stop-');
    await writeFile(join(channel, 'ledger.jsonl'), AT_TRAIN.map(ledgerLine).join(''));
    const jobs = new HeldJobs();
    const waiting = jobs.waiting();
    const posts: PostRequest[] = [];
    const acks: string[] = [];
    const exits: number[] = [];
    let exited!: () => void;
    const exit = new Promise<void>((resolve) => (exited = resolve));
    let terminate!: () => void;
    const proc: AgentProcess = {
      onTerminate: (listener) => {
        terminate = listener;
        return () => undefined;
      },
      exit: (code) => {
        exits.push(code);
        exited();
      },
    };
    const next: Delivery = {
      deliveryId: 'd1',
      traceparent: `00-${traceIdFor('c1')}-00000000000000aa-01`,
      message: {
        id: 'm1',
        channel: 'resume',
        from: SELF,
        to: SELF,
        kind: 'internal',
        text: NEXT,
        at: AT,
        conversation: 'c1',
        user: 'u',
      },
    };
    // A live channel stream: the one hand-off, then nothing until the process ends.
    async function* deliveries(): AsyncIterable<Delivery> {
      yield next;
      await exit;
    }
    const fail = (what: string) => () => Promise.reject(new Error(`${what}: not used in this test`));
    const client = {
      requestTimeoutMs: 1_000,
      jobs,
      open: () =>
        Promise.resolve({
          handle: SELF,
          channel: 'resume',
          run: '0123abcd',
          tools: [],
          prompt: '',
          guidance: [],
          modules: [],
          bounds: () => {
            throw new Error('bounds: not used in this test');
          },
          deliveries: deliveries(),
        }),
      post: (request: PostRequest) => {
        posts.push(request);
        return Promise.resolve({ id: `m${String(posts.length + 1)}` });
      },
      ack: (delivery: string) => {
        acks.push(delivery);
        return Promise.resolve();
      },
      chat: fail('chat'),
      consult: fail('consult'),
      answerCall: fail('answerCall'),
      roster: fail('roster'),
      size: fail('size'),
      space: fail('space'),
      resume: fail('resume'),
      blackboardRead: fail('blackboardRead'),
      blackboardPost: fail('blackboardPost'),
      postFiles: fail('postFiles'),
      moduleCall: fail('moduleCall'),
    };
    const log = new RecordingAgentLog();
    // After its exit (a real process's end) its stream ends, which this in-process agent may see as an error.
    const serving = serveAgent({
      client: client as unknown as Parameters<typeof serveAgent>[0]['client'],
      telemetry: new AgentTelemetry({
        exporter: answering,
        writeLine: () => undefined,
        maxQueueSize: TRACE_LIMITS.maxQueueSize,
        maxExportBatchSize: TRACE_LIMITS.maxExportBatchSize,
      }),
      name: 'model-training-director',
      handler: directorHandler({
        director: new Director(),
        facts: () => Promise.resolve(FACTS),
        paths: { channel, spaces: await tempDir('asha-director-spaces-') },
        runModels: { post: fail('runModels.post'), delete: fail('runModels.delete') },
        datasets: { search: fail('datasets.search'), stage: fail('datasets.stage') },
        clock: () => Date.now(),
      }),
      process: proc,
      imageTools: {
        manifest: { tools: [], answerTools: [], keepsMemory: false, eraseUser: false, stateSchema: null },
        handlers: {},
      },
      workspace: await tempDir('asha-director-ws-'),
      channelSpace: null,
      log,
      drainMs: DIRECTOR_DRAIN_MS,
    }).then(
      () => 'returned',
      (error: unknown) => error,
    );
    await waiting;
    const recipe = join(channel, 'recipes', 'iteration-1.json');
    const digest = argumentsDigest({ base: BASE, set: ROWS_JOB, recipe });
    const atStop = await readFile(join(channel, 'ledger.jsonl'), 'utf8');
    // The train job's start is the ledger's last line: what the relaunch adopts and resumes (resume.ts).
    expect(atStop).toBe(
      [
        ...AT_TRAIN,
        {
          event: 'started' as const,
          at: new Date(T0 + 2 * HOUR).toISOString(),
          block: 'train',
          job: TRAIN_JOB,
          arguments: digest,
        },
      ]
        .map(ledgerLine)
        .join(''),
    );
    // The set's tokens, then R3b's bound from the earlier train job, then the start and the first wait.
    const held = [
      `status ${ROWS_JOB}`,
      `status ${EARLIER}`,
      'start train',
      `wait ${TRAIN_JOB} ${String(FIRST_WAIT_MS)}`,
    ];
    expect(jobs.calls).toEqual(held);

    terminate();
    await vi.advanceTimersByTimeAsync(DIRECTOR_DRAIN_MS - 1);
    expect(exits).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await exit;
    expect(exits).toEqual([SIGTERM_EXIT_CODE]);
    // Abandoned mid-wait: nothing more asked of the job, nothing appended, nothing said, the delivery not acked.
    expect(jobs.calls).toEqual(held);
    expect(await readFile(join(channel, 'ledger.jsonl'), 'utf8')).toBe(atStop);
    // Its one post is its arrival's (serveAgent's ONLINE_STATUS): no `stopped: time (train)`, no hand-off.
    expect(posts).toEqual([{ kind: 'status', text: ONLINE_STATUS }]);
    expect(acks).toEqual([]);
    expect(log.entries).toStrictEqual([
      { level: 'info', event: 'agent.draining', fields: { work: ['delivery d1'], drainMs: DIRECTOR_DRAIN_MS } },
      {
        level: 'error',
        event: 'agent.drain_incomplete',
        fields: {
          unfinished: ['delivery d1'],
          drainMs: DIRECTOR_DRAIN_MS,
          error: new Error(`stopping with work unfinished after ${String(DIRECTOR_DRAIN_MS)} ms: delivery d1`),
        },
      },
    ]);
    // The process is gone, and the handler with it: serveAgent is left awaiting the abandoned delivery.
    expect(await Promise.race([serving, Promise.resolve('pending')])).toBe('pending');
  });
});

/**
 * A child that appends `event` to `<channel>/ledger.jsonl` through the director's own `append` port (wiring.ts
 * turnPorts), for ever, under Node's type transform; it ends only by `how`: SIGKILL from outside, as the daemon's
 * kill past its grace ends a container, or its own `process.exit(143)` mid-append, as serveAgent's drain bound does.
 */
const APPENDER = `
const [channel, eventJson, how] = process.argv.slice(1);
const { turnPorts } = await import('./images/model-training-director/src/wiring.ts');
const ports = turnPorts({
  delivery: { message: { conversation: 'c1' } },
  context: {},
  paths: { channel, spaces: channel },
  runModels: {},
  datasets: {},
  clock: () => Date.now(),
});
const event = JSON.parse(eventJson);
await ports.append(event);
// serveAgent's drain bound is a timer: it fires between the loop's awaits, with an append's write in the thread pool.
if (how === 'exit') setTimeout(() => process.exit(143), 200);
for (;;) await ports.append(event);
`;

/** The largest line a member's answer can make: a pre-registration whose text is CALL_MAX_ANSWER_CHARS of 3 bytes each. */
const LARGE: LedgerEvent = { ...PREREG, text: '€'.repeat(1_000) };
/** Lines the child must have written before it is killed: the kill lands among appends, never before the first. */
const BEFORE_KILL = 200;
const KILLS = 10;

async function appendThenStop(how: 'kill' | 'exit'): Promise<{ readonly text: string; readonly code: number | null }> {
  const channel = await tempDir('asha-ledger-kill-');
  const child = spawn(
    process.execPath,
    [
      // As a demo tool runs (tools/demos/register.mjs): the director's modules hold a parameter property.
      '--experimental-transform-types',
      '--disable-warning=ExperimentalWarning',
      '--import',
      './tools/demos/register.mjs',
      '--input-type=module',
      '-e',
      APPENDER,
      channel,
      JSON.stringify(LARGE),
      how,
    ],
    { cwd: REPO, stdio: ['ignore', 'ignore', 'pipe'] },
  );
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  const ended = new Promise<number | null>((resolve) =>
    child.on('exit', (code) => {
      resolve(code);
    }),
  );
  const line = Buffer.byteLength(ledgerLine(LARGE));
  if (how === 'kill') {
    // Polled on the real clock, bounded: the child's start under the type transform takes about a second.
    const deadline = Date.now() + 30_000;
    for (;;) {
      const size = await stat(join(channel, 'ledger.jsonl')).then(
        (s) => s.size,
        () => 0,
      );
      if (size >= BEFORE_KILL * line) break;
      if (child.exitCode !== null) throw new Error(`the appender exited ${String(child.exitCode)} first: ${stderr}`);
      if (Date.now() > deadline) throw new Error(`the appender wrote ${String(size)} bytes in 30 s: ${stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    child.kill('SIGKILL');
  }
  const code = await ended;
  expect(stderr).toBe('');
  return { text: await readFile(join(channel, 'ledger.jsonl'), 'utf8'), code };
}

describe('a stop during a ledger append (R4, R17: the ledger the relaunch reads)', () => {
  it.each(['kill', 'exit'] as const)(
    'leaves whole lines only when the appender is stopped by %s mid-append: every line parses, the file ends with its newline',
    async (how) => {
      for (let k = 0; k < KILLS; k += 1) {
        const { text, code } = await appendThenStop(how);
        expect(code).toBe(how === 'kill' ? null : SIGTERM_EXIT_CODE);
        const events = parseLedger(text);
        expect(events.length).toBeGreaterThanOrEqual(how === 'kill' ? BEFORE_KILL : 1);
        expect(text).toBe(ledgerLine(LARGE).repeat(events.length));
        for (const event of events) expect(event).toEqual(LARGE);
      }
    },
    120_000,
  );
});
