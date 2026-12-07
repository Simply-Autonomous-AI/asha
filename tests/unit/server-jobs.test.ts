// A17 (docs/plans/archive/resource-scheduler.md R24, R25, R32): the jobs routes end to end — the agent SDK's `context.jobs`
// client, over real HTTP, to the daemon's real server, its real JobService and a real JobRunner over a real JobStore
// in a scratch home, the job's process a fake one. The answer is R24's twelve public fields and nothing else; a wait
// of 240,000 ms answers `running` at its bound, and one on a job that ends answers at its end; `waitMs=240001` is a
// 400; another channel's agent is answered `job_unknown`; a cancel ends a running job `cancelled` and changes nothing
// of a succeeded one; the SDK gives a 240,000 ms wait's request 255,000 ms. The fake clock moves only the runner's and
// the service's timers (setTimeout): the sockets are real.

import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { jobsClient, type AgentJobs, type JobView } from '../../src/agent-sdk/jobs.js';
import { parseJobRecord, type JobRecord } from '../../src/daemon/jobs/record.js';
import { JobRunner, type JobStart } from '../../src/daemon/jobs/runner.js';
import { JobService, type JobCaller } from '../../src/daemon/jobs/service.js';
import { JobStore } from '../../src/daemon/jobs/store.js';
import type { Admission } from '../../src/daemon/resources/scheduler.js';
import { present } from '../../src/shared/assert-present.js';
import { Routes } from '../../src/shared/protocol.js';
import { FakeLauncher, RecordingLogger, type FakeProcess } from '../helpers/fakes.js';
import { serverHarness, type ServerHarness } from '../helpers/server-harness.js';
import { httpFetch } from '../helpers/http-fetch.js';

const ID = '9f3c2a7b1d4e5f60';
const T0 = '2026-11-26T10:00:00.000Z';
const STARTED_AT = 'Wed Nov 25 17:06:02 2026';
const GIB = 1_073_741_824;
/** The job's channel's agent, and an agent of another channel granted every command. */
const TOKEN = 'a'.repeat(64);
const OTHER = 'b'.repeat(64);
const NO_COLLECT: JobCaller['collect'] = () => Promise.reject(new Error('no collect in this test'));
const CALLERS: Record<string, JobCaller> = {
  [TOKEN]: { channel: 'training', granted: (m, c) => m === 'model_training' && c === 'train', collect: NO_COLLECT },
  [OTHER]: { channel: 'other', granted: () => true, collect: NO_COLLECT },
};

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/** Real event-loop turns (setImmediate is not faked) until `done` holds, at most 10,000 ms of real time. */
async function until(done: () => boolean | Promise<boolean>): Promise<void> {
  const end = performance.now() + 10_000;
  while (!(await done())) {
    if (performance.now() > end) throw new Error('not reached in 10,000 ms');
    await new Promise((resolve) => setImmediate(resolve));
  }
}

describe('the jobs routes through the SDK, the server, the service and the runner (R24, R25, R32; A17)', () => {
  let home: string;
  let launcher: FakeLauncher;
  let runner: JobRunner;
  let h: ServerHarness;
  let jobs: AgentJobs;
  let other: AgentJobs;
  let timeouts: MockInstance<typeof AbortSignal.timeout>;
  /** The fake timers held when each of the runner's waits was called, in order. */
  let waits: number[];

  const env = {
    pack: 'model_training',
    env: 'train',
    venv: '/models/python-abc',
    bundle: '/models/python-abc/Python-k.app',
    entry: '/packs/model_training/python/train/serve.py',
    bundleId: 'ai.asha.k.train',
    memoryGiB: 4,
    models: [],
  };
  const start: JobStart = {
    channel: 'training',
    startedBy: { recipe: 'director', handle: 'director-1' },
    environment: env,
    jobEntry: '/packs/model_training/python/train/job.py',
    command: 'train',
    timeoutMs: 600_000,
    gpu: false,
    peakGiB: 30,
    floorGiB: 4,
    diskGiB: 10,
    resumable: true,
    args: () => Promise.resolve('{}\n'),
    argumentsSha256: 'c'.repeat(64),
    argumentsJson: '{}',
  };

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    timeouts = vi.spyOn(AbortSignal, 'timeout');
    home = await mkdtemp(join(tmpdir(), 'asha-server-jobs-'));
    await mkdir(join(home, 'logs'));
    launcher = new FakeLauncher();
    const logger = new RecordingLogger();
    const store = new JobStore({ home, logger });
    const admitted: Admission = {
      ok: true,
      holder: {
        setProcess: () => undefined,
        resize: () => Promise.reject(new Error('not resized')),
        inUse: () => undefined,
        touch: () => undefined,
        stopping: () => undefined,
        release: () => undefined,
      },
    };
    runner = new JobRunner({
      launcher,
      store,
      scheduler: {
        admit: () => Promise.resolve(admitted),
        freeBeside: () =>
          Promise.resolve({ ok: true, freeGiB: 1_000, accountingGiB: 1_000, measuredGiB: 1_000, foreign: [] }),
      },
      verify: () => Promise.resolve(),
      renderEntitlements: () => Promise.resolve('<plist/>'),
      startedAtOf: () => Promise.resolve(STARTED_AT),
      freeBytes: () => Promise.resolve(1_000 * GIB),
      redactTail: (text) => text,
      servedRunFile: () => undefined,
      identify: () => Promise.resolve(undefined),
      orphans: {
        signal: () => undefined,
        isAlive: () => false,
        sleep: () => Promise.resolve(),
        now: () => 0,
      },
      logsDir: join(home, 'logs'),
      daemonId: 'd-1',
      now: () => Date.parse(T0),
      logger,
      newId: () => ID,
    });
    waits = [];
    const wait = runner.wait.bind(runner);
    vi.spyOn(runner, 'wait').mockImplementation((channel, id, ms) => {
      waits.push(vi.getTimerCount());
      return wait(channel, id, ms);
    });
    const service = new JobService({ runner, store });
    h = await serverHarness(
      {
        isAgentToken: (token) => token in CALLERS,
        jobCaller: (token) => present(CALLERS[token], 'a caller'),
      },
      { jobs: service },
    );
    const client = (agentToken: string) =>
      jobsClient({
        environment: { harnessUrl: h.base, agentToken },
        fetch: httpFetch,
        requestTimeoutMs: 10_000,
      });
    jobs = client(TOKEN);
    other = client(OTHER);
    await runner.start(start);
    await runner.prepared();
    await until(async () => (await record()).state === 'running');
  });

  afterEach(async () => {
    vi.useRealTimers();
    timeouts.mockRestore();
    await h.close();
    await rm(home, { recursive: true, force: true });
  });

  const proc = (): FakeProcess => present(launcher.launched[0], 'the job launched');
  const record = async (): Promise<JobRecord> =>
    parseJobRecord('job.json', await readFile(join(home, 'jobs', 'training', ID, 'job.json'), 'utf8'));
  /** The job's public fields as the route answers them, from its record. */
  const view = (change: Partial<JobView>): JobView => ({
    id: ID,
    module: 'model_training',
    command: 'train',
    state: 'running',
    attempt: 1,
    progress: null,
    startedAt: T0,
    endedAt: null,
    result: null,
    failure: null,
    outputs: null,
    discarded: false,
    ...change,
  });
  /**
   * Waits until the request has reached the runner and its wait has armed its timer: the runner's wait called, then one
   * timer more than when it was called. (The SDK arms a timer of its own as it sends, so the count alone says nothing.)
   */
  const waitArrived = async (): Promise<void> => {
    await until(() => waits.length > 0);
    const at = present(waits[0], 'the wait');
    await until(() => vi.getTimerCount() > at);
  };

  it("answers exactly R24's twelve public fields, in order, and nothing else of the record", async () => {
    const answer = await jobs.status(ID);
    expect(Object.keys(answer)).toEqual([
      'id',
      'module',
      'command',
      'state',
      'attempt',
      'progress',
      'startedAt',
      'endedAt',
      'result',
      'failure',
      'outputs',
      'discarded',
    ]);
    expect(answer).toEqual(view({}));
  });

  it('a wait of 240,000 ms answers running at its bound, not at 239,999 ms', async () => {
    let answered: unknown;
    const waiting = jobs.wait(ID, 240_000).then((a) => (answered = a));
    await waitArrived();
    await vi.advanceTimersByTimeAsync(239_999);
    // Real turns, so an answer already sent would have arrived.
    for (let turn = 0; turn < 50; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    expect(answered).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await waiting;
    expect(answered).toEqual(view({}));
  });

  it('a wait on a job that ends answers at its end, with no fake time passing, and well within 100 fake ms', async () => {
    let answered: unknown;
    const waiting = jobs.wait(ID, 240_000).then((a) => (answered = a));
    await waitArrived();
    expect(answered).toBeUndefined();
    proc().exit(1);
    await waiting;
    expect(answered).toEqual(
      view({
        state: 'failed',
        endedAt: T0,
        failure: { exitCode: 1, signal: null, stderrTail: '', reason: 'exited with code 1, signal null' },
      }),
    );
  });

  it('waitMs=240001 is a 400 bad_request, and the runner is not asked to wait', async () => {
    const before = vi.getTimerCount();
    const response = await httpFetch(`${h.base}${Routes.agentJobs}/${ID}?waitMs=240001`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect([response.status, await response.json()]).toEqual([
      400,
      { error: 'waitMs must be a whole number of 1..240000', reason: 'bad_request' },
    ]);
    expect(vi.getTimerCount()).toBe(before);
  });

  it('an agent of another channel is answered job_unknown by status, wait and cancel, and the job is untouched', async () => {
    const unknown = { ok: false, reason: 'job_unknown', detail: `job ${ID} is unknown` };
    expect([await other.status(ID), await other.wait(ID, 1_000), await other.cancel(ID)]).toEqual([
      unknown,
      unknown,
      unknown,
    ]);
    expect(proc().signals).toEqual([]);
    expect((await record()).state).toBe('running');
  });

  it('a cancel of a running job ends it cancelled: SIGTERM to it, and its record and answer cancelled once it exits', async () => {
    expect(await jobs.cancel(ID)).toEqual(view({}));
    expect(proc().signals).toEqual(['SIGTERM']);
    proc().exit(null, 'SIGTERM');
    await until(async () => (await record()).state !== 'running');
    expect(await jobs.status(ID)).toEqual(view({ state: 'cancelled', endedAt: T0 }));
    expect((await record()).stopAsked).toBe('cancel');
  });

  it('a cancel of a succeeded job changes nothing: the same answer, the record unchanged, no signal sent', async () => {
    await writeFile(join(home, 'python-work', 'model_training', 'train', 'jobs', ID, 'out', 'result.json'), '{}');
    proc().exit(0);
    await until(async () => (await record()).state === 'succeeded');
    const succeeded = await record();
    const expected = view({
      state: 'succeeded',
      endedAt: T0,
      result: {},
      outputs: [{ path: 'result.json', size: 2, sha256: sha256('{}') }],
    });
    expect(await jobs.cancel(ID)).toEqual(expected);
    expect(await jobs.status(ID)).toEqual(expected);
    expect(await record()).toEqual(succeeded);
    expect(proc().signals).toEqual([]);
  });

  it("the SDK's wait of 240,000 ms gives its request 255,000 ms", async () => {
    timeouts.mockClear();
    const waiting = jobs.wait(ID, 240_000);
    expect(timeouts.mock.calls).toEqual([[255_000]]);
    await waitArrived();
    await vi.advanceTimersByTimeAsync(240_000);
    expect(await waiting).toEqual(view({}));
  });
});
