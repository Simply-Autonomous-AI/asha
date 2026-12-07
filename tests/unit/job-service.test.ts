// The jobs routes' answers apart from the server (docs/plans/archive/resource-scheduler.md R24, R25, R30): the caller's
// channel and grant, the wait's bound, the cancel's wait for the end, and an unreadable record.

import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { JobRecordUnreadable, type JobRecord } from '../../src/daemon/jobs/record.js';
import { present } from '../../src/shared/assert-present.js';
import { publicJob, type JobDiscarded, type JobStart, type JobStarted } from '../../src/daemon/jobs/runner.js';
import { JobService, boundedJobStart, type JobCaller, type PreparedJob } from '../../src/daemon/jobs/service.js';
import { JobStore, type JobFolders } from '../../src/daemon/jobs/store.js';
import { RecordingLogger } from '../helpers/fakes.js';
import { skipOffMacOS } from '../helpers/host-platform.js';

const ID = '9f3c2a7b1d4e5f60';
const RECORD: JobRecord = {
  schema: 1,
  id: ID,
  channel: 'training',
  module: 'model_training',
  env: 'train',
  command: 'train',
  startedBy: { recipe: 'director', handle: 'director-1' },
  argumentsSha256: 'c'.repeat(64),
  peakGiB: 330,
  gpu: true,
  floorGiB: 24,
  timeoutMs: 600_000,
  attempt: 1,
  daemon: 'd-1',
  pid: 41_234,
  pidStartedAt: 'Thu Nov 26 10:00:00 2026',
  state: 'running',
  stopAsked: null,
  startedAt: '2026-11-26T10:00:00.000Z',
  endedAt: null,
  progress: { step: 3, of: 10, at: '2026-11-26T10:05:00.000Z' },
  result: null,
  failure: null,
  outputs: null,
  discarded: false,
};

/** A runner that answers RECORD for channel `training` and records each call. */
class FakeRunner {
  calls: string[] = [];
  record: JobRecord | undefined = RECORD;
  after: JobRecord | undefined = { ...RECORD, state: 'cancelled', stopAsked: 'cancel' };
  thrown: Error | undefined;
  /** Jobs beside ID's, by id, each found in its own channel. */
  others = new Map<string, JobRecord>();
  find(channel: string, id: string): Promise<JobRecord | undefined> {
    this.calls.push(`find ${channel} ${id}`);
    if (this.thrown !== undefined) return Promise.reject(this.thrown);
    const other = this.others.get(id);
    if (other !== undefined) return Promise.resolve(channel === other.channel ? other : undefined);
    return Promise.resolve(channel === this.record?.channel && id === ID ? this.record : undefined);
  }
  findAny(id: string): Promise<JobRecord | undefined> {
    this.calls.push(`findAny ${id}`);
    if (this.thrown !== undefined) return Promise.reject(this.thrown);
    return Promise.resolve(id === ID ? this.record : undefined);
  }
  wait(channel: string, id: string, ms: number): Promise<JobRecord | undefined> {
    this.calls.push(`wait ${channel} ${id} ${String(ms)}`);
    return Promise.resolve(this.after);
  }
  cancel(id: string): boolean {
    this.calls.push(`cancel ${id}`);
    return true;
  }
  discard(channel: string, id: string): Promise<JobDiscarded> {
    this.calls.push(`discard ${channel} ${id}`);
    return Promise.resolve({ ok: true });
  }
  /** Each start's or resume's JobStart, its args made at once in `folders`. */
  starts: { start: JobStart; resume?: string }[] = [];
  folders: JobFolders = { dir: '/none', in: '/none/in', out: '/none/out', work: '/none/work' };
  argsMade: string[] = [];
  start(start: JobStart): Promise<JobStarted> {
    this.starts.push({ start });
    return this.made(start);
  }
  resume(start: JobStart, id: string): Promise<JobStarted> {
    this.starts.push({ start, resume: id });
    return this.made(start);
  }
  /** What a start answers once its args are made. */
  answer: JobStarted = { ok: true, job: 'bbbbbbbbbbbbbbbb', state: 'starting' };
  private async made(start: JobStart): Promise<JobStarted> {
    this.argsMade.push(await start.args(this.folders, new AbortController().signal));
    return this.answer;
  }
}

/** The store's record folders under a home made per test, where a sealed output is put. */
let home = '/none';
const STORE = {
  recordDir: (channel: string, id: string) => join(home, 'jobs', channel, id),
  readArguments: (record: JobRecord) =>
    record.argumentsSha256 === 'c'.repeat(64)
      ? Promise.resolve({ out: '/channel/out' })
      : Promise.reject(new JobRecordUnreadable(`/h/jobs/${record.channel}/${record.id}/arguments.json`, 'not there')),
};

/** Each collect the caller was asked for: the job, its arguments and its sealed out/. */
let collected: unknown[] = [];
const caller = (granted = true, channel = 'training'): JobCaller => ({
  channel,
  granted: (module, command) => granted && module === 'model_training' && command === 'train',
  collect: (record, args, sealedOut) => {
    collected.push([record.id, args, sealedOut]);
    return Promise.resolve({ ok: true, paths: ['/channel/out'] });
  },
});
const unknown = { status: 200, body: { ok: false, reason: 'job_unknown', detail: `job ${ID} is unknown` } };

describe('the jobs routes, apart from the server (R24, R25, R30)', () => {
  it("status: the twelve public fields of a job of the caller's channel and grant, at once", async () => {
    const runner = new FakeRunner();
    expect(await new JobService({ runner, store: STORE }).status(caller(), ID, null)).toEqual({
      status: 200,
      body: publicJob(RECORD),
    });
    expect(runner.calls).toEqual([`find training ${ID}`, `find training ${ID}`]);
  });

  it("status: another channel's job, one whose command the recipe is not granted, and an unknown id are all job_unknown", async () => {
    const runner = new FakeRunner();
    const service = new JobService({ runner, store: STORE });
    expect(await service.status(caller(true, 'other'), ID, null)).toEqual(unknown);
    expect(await service.status(caller(false), ID, null)).toEqual(unknown);
    expect(await service.status(caller(), 'aaaaaaaaaaaaaaaa', null)).toEqual({
      status: 200,
      body: { ok: false, reason: 'job_unknown', detail: 'job aaaaaaaaaaaaaaaa is unknown' },
    });
    // Nothing waited for, cancelled or discarded for a job not the caller's.
    expect(await service.cancel(caller(false), ID)).toEqual(unknown);
    expect(await service.discard(caller(true, 'other'), ID)).toEqual(unknown);
    expect(runner.calls.filter((c) => !c.startsWith('find'))).toEqual([]);
  });

  it('status: waitMs of 1 and 240000 wait that long; 0, 240001, 05, 1.5 and words are a 400', async () => {
    const runner = new FakeRunner();
    runner.after = { ...RECORD, state: 'succeeded', result: { loss: 0.1 } };
    const service = new JobService({ runner, store: STORE });
    expect(await service.status(caller(), ID, '240000')).toEqual({ status: 200, body: publicJob(runner.after) });
    expect(await service.status(caller(), ID, '1')).toEqual({ status: 200, body: publicJob(runner.after) });
    expect(runner.calls.filter((c) => c.startsWith('wait'))).toEqual([
      `wait training ${ID} 240000`,
      `wait training ${ID} 1`,
    ]);
    for (const bad of ['0', '240001', '05', '1.5', 'soon', ''])
      expect(await service.status(caller(), ID, bad)).toEqual({
        status: 400,
        body: { error: 'waitMs must be a whole number of 1..240000', reason: 'bad_request' },
      });
  });

  it('cancel: asks the stop, then answers the job at once as it then is, waiting for nothing', async () => {
    const runner = new FakeRunner();
    expect(await new JobService({ runner, store: STORE }).cancel(caller(), ID)).toEqual({
      status: 200,
      body: publicJob(RECORD),
    });
    expect(runner.calls).toEqual([`find training ${ID}`, `cancel ${ID}`, `find training ${ID}`]);
  });

  it("discard: the runner answers it, for the caller's own job", async () => {
    const runner = new FakeRunner();
    expect(await new JobService({ runner, store: STORE }).discard(caller(), ID)).toEqual({
      status: 200,
      body: { ok: true },
    });
    expect(runner.calls).toEqual([`find training ${ID}`, `discard training ${ID}`]);
  });

  it("the control cancel: any channel's job, by its id; an unknown id job_unknown, nothing cancelled", async () => {
    const runner = new FakeRunner();
    runner.record = { ...RECORD, channel: 'elsewhere' };
    const service = new JobService({ runner, store: STORE });
    expect(await service.controlCancel(ID)).toEqual({ status: 200, body: publicJob(runner.record) });
    expect(runner.calls).toEqual([`findAny ${ID}`, `cancel ${ID}`, `findAny ${ID}`]);
    expect(await service.controlCancel('aaaaaaaaaaaaaaaa')).toEqual({
      status: 200,
      body: { ok: false, reason: 'job_unknown', detail: 'job aaaaaaaaaaaaaaaa is unknown' },
    });
    expect(runner.calls.filter((c) => c.startsWith('cancel'))).toEqual([`cancel ${ID}`]);
  });

  it('a record that does not parse is job_unreadable; any other failure is thrown', async () => {
    const runner = new FakeRunner();
    const service = new JobService({ runner, store: STORE });
    runner.thrown = new JobRecordUnreadable('/h/jobs/training/x/job.json', 'state is missing');
    const answer = {
      status: 200,
      body: { ok: false, reason: 'job_unreadable', detail: `job ${ID}'s record is unreadable` },
    };
    expect(await service.status(caller(), ID, null)).toEqual(answer);
    expect(await service.controlCancel(ID)).toEqual(answer);
    const failure = new Error('EIO: i/o error, read');
    runner.thrown = failure;
    await expect(service.status(caller(), ID, null)).rejects.toBe(failure);
    await expect(service.controlCancel(ID)).rejects.toBe(failure);
  });
});

describe('the start, past the grant and the arguments (R15, R16)', () => {
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'asha-job-service-'));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  const START: PreparedJob['start'] = {
    channel: 'training',
    startedBy: { recipe: 'director', handle: 'director-1' },
    environment: {
      pack: 'model_training',
      env: 'train',
      venv: '/v',
      bundle: '/v/P.app',
      entry: '/e/serve.py',
      bundleId: 'b',
      memoryGiB: 4,
      models: [],
    },
    jobEntry: '/e/job.py',
    command: 'quantise',
    timeoutMs: 600_000,
    gpu: false,
    peakGiB: 10,
    floorGiB: 4,
    diskGiB: 10,
    resumable: false,
    argumentsSha256: 'd'.repeat(64),
    argumentsJson: '{}',
  };
  const SUCCEEDED: JobRecord = {
    ...RECORD,
    command: 'train',
    state: 'succeeded',
    endedAt: '2026-11-26T11:00:00.000Z',
    result: { loss: 0.1 },
    outputs: [
      { path: 'adapter/weights.bin', size: 5, sha256: 'e'.repeat(64) },
      { path: 'result.json', size: 2, sha256: 'f'.repeat(64) },
    ],
  };
  const prepared = (over: Partial<PreparedJob> = {}): PreparedJob => ({
    start: START,
    jobArguments: [{ name: 'adapter', id: ID, command: 'train' }],
    fill: (folders) => Promise.resolve({ data: join(folders.in, 'channel', 'data.jsonl') }),
    ...over,
  });
  async function seal(record: JobRecord, sizes: Record<string, string> = {}): Promise<void> {
    const out = join(home, 'jobs', record.channel, record.id, 'out');
    await mkdir(join(out, 'adapter'), { recursive: true });
    await writeFile(join(out, 'adapter', 'weights.bin'), sizes['weights'] ?? 'WWWWW');
    await writeFile(join(out, 'result.json'), '{}');
  }

  /** The new job's folders, made as the runner makes them before its args (R18). */
  async function newJob(): Promise<JobFolders> {
    const store = new JobStore({ home, logger: new RecordingLogger() });
    const folders = store.folders('model_training', 'quantise', 'bbbbbbbbbbbbbbbb');
    await store.makeFolders(folders);
    return folders;
  }

  it("a succeeded job argument's sealed output is copied into in/<argument>/, which is its value beside fill's", async () => {
    const runner = new FakeRunner();
    runner.record = SUCCEEDED;
    runner.folders = await newJob();
    await seal(SUCCEEDED);
    const answer = await new JobService({ runner, store: STORE }).start(prepared());
    expect(answer).toEqual({ status: 200, body: { ok: true, job: 'bbbbbbbbbbbbbbbb', state: 'starting' } });
    expect(runner.starts.map((s) => s.resume)).toEqual([undefined]);
    const into = join(runner.folders.in, 'adapter');
    expect(JSON.parse(present(runner.argsMade[0], 'args.json'))).toEqual({
      data: join(runner.folders.in, 'channel', 'data.jsonl'),
      adapter: into,
    });
    expect([await readdir(into), await readFile(join(into, 'adapter', 'weights.bin'), 'utf8')]).toEqual([
      ['adapter', 'result.json'],
      'WWWWW',
    ]);
  });

  it("a resume is the runner's resume of that job", async () => {
    const runner = new FakeRunner();
    await new JobService({ runner, store: STORE }).start(prepared({ jobArguments: [], resume: ID }));
    expect(runner.starts.map((s) => s.resume)).toEqual([ID]);
  });

  it.each([
    ['unknown', undefined],
    ['of another pack', { ...SUCCEEDED, module: 'other_pack' }],
    ['of another command', { ...SUCCEEDED, command: 'quantise' }],
    ['not succeeded', { ...SUCCEEDED, state: 'failed' as const }],
    ['discarded', { ...SUCCEEDED, discarded: true }],
  ])(
    'a job argument naming a job %s is refused invalid_arguments naming it, nothing started',
    async (_label, record) => {
      const runner = new FakeRunner();
      runner.record = record;
      expect(await new JobService({ runner, store: STORE }).start(prepared())).toEqual({
        status: 200,
        body: {
          ok: false,
          reason: 'invalid_arguments',
          detail: `argument adapter: ${ID} is not a succeeded train job of this channel that is not discarded (R15)`,
        },
      });
      expect(runner.starts).toEqual([]);
    },
  );

  it("a sealed file whose size is not its record's fails the copy, naming it: the job's args are not made", async () => {
    const runner = new FakeRunner();
    runner.record = SUCCEEDED;
    runner.folders = await newJob();
    await seal(SUCCEEDED, { weights: 'WWWWWWW' });
    await expect(new JobService({ runner, store: STORE }).start(prepared())).rejects.toThrow(
      `argument adapter: job ${ID}'s adapter/weights.bin is 7 bytes, and its record says 5`,
    );
  });

  /** A folder outside the job's, holding a file, which the copy may not touch. */
  async function outside(): Promise<string> {
    const dir = join(home, 'outside');
    await mkdir(dir);
    await writeFile(join(dir, 'LaunchAgent.plist'), 'mine');
    return dir;
  }
  const refusal = (path: string) =>
    `${path} is reached through a link: a job's folder is never followed through a link (R18)`;

  it.skipIf(skipOffMacOS('noFollowAny'))(
    'links: an in/<argument> linked to an outside folder is refused, nothing written there (R1-SECURITY-001)',
    async () => {
      const runner = new FakeRunner();
      runner.record = SUCCEEDED;
      runner.folders = await newJob();
      await seal(SUCCEEDED);
      const elsewhere = await outside();
      await symlink(elsewhere, join(runner.folders.in, 'adapter'));
      const real = join(await realpath(runner.folders.in), 'adapter');
      await expect(new JobService({ runner, store: STORE }).start(prepared())).rejects.toThrow(refusal(real));
      expect(await readdir(elsewhere)).toEqual(['LaunchAgent.plist']);
    },
  );

  it.skipIf(skipOffMacOS('noFollowAny'))(
    'links: an in/ swapped for a link to an outside folder is refused, nothing written there (R1-SECURITY-001)',
    async () => {
      const runner = new FakeRunner();
      runner.record = SUCCEEDED;
      runner.folders = await newJob();
      await seal(SUCCEEDED);
      const elsewhere = await outside();
      const real = await realpath(runner.folders.in);
      await rm(runner.folders.in, { recursive: true });
      await symlink(elsewhere, runner.folders.in);
      await expect(new JobService({ runner, store: STORE }).start(prepared())).rejects.toThrow(refusal(real));
      expect(await readdir(elsewhere)).toEqual(['LaunchAgent.plist']);
    },
  );

  it('the copy is bounded at 600,000 ms, stopped where it is when it passes, naming the argument (R15)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const runner = new FakeRunner();
      runner.record = SUCCEEDED;
      runner.folders = await newJob();
      let stopped: AbortSignal | undefined;
      // A copy that never ends of itself, as one of tens of GiB on a slow volume would not within its bound.
      const copy = (_f: JobFolders, _n: string, _s: string, _files: unknown, signal: AbortSignal): Promise<string> =>
        new Promise((_resolve, reject) => {
          stopped = signal;
          signal.addEventListener('abort', () => {
            reject(new Error('the copy saw its signal'));
          });
        });
      let failed: unknown;
      const started = new JobService({ runner, store: STORE, copy }).start(prepared()).catch((e: unknown) => {
        failed = e;
      });
      await vi.advanceTimersByTimeAsync(599_999);
      expect([failed, stopped?.aborted]).toEqual([undefined, false]);
      await vi.advanceTimersByTimeAsync(1);
      await started;
      expect(failed).toEqual(new Error(`argument adapter: the copy of job ${ID}'s output passed 600000 ms`));
      expect(stopped?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  describe('a jobs argument (R15a; Answered 18)', () => {
    const ID2 = '0000000000000002';
    const SECOND: JobRecord = { ...SUCCEEDED, id: ID2 };
    const listed = (over: Partial<PreparedJob> = {}): PreparedJob =>
      prepared({
        jobArguments: [
          { name: 'sets', id: ID, command: 'train', index: 0 },
          { name: 'sets', id: ID2, command: 'train', index: 1 },
        ],
        ...over,
      });

    it("each job's sealed output is copied into in/<argument>/<place>/, and the value is those folders in order", async () => {
      const runner = new FakeRunner();
      runner.record = SUCCEEDED;
      runner.others.set(ID2, SECOND);
      runner.folders = await newJob();
      await seal(SUCCEEDED);
      await seal(SECOND, { weights: 'VVVVV' });
      const answer = await new JobService({ runner, store: STORE }).start(listed());
      expect(answer).toEqual({ status: 200, body: { ok: true, job: 'bbbbbbbbbbbbbbbb', state: 'starting' } });
      const at = (i: number): string => join(runner.folders.in, 'sets', String(i));
      expect(JSON.parse(present(runner.argsMade[0], 'args.json'))).toEqual({
        data: join(runner.folders.in, 'channel', 'data.jsonl'),
        sets: [at(0), at(1)],
      });
      expect([
        await readdir(join(runner.folders.in, 'sets')),
        await readFile(join(at(0), 'adapter', 'weights.bin'), 'utf8'),
        await readFile(join(at(1), 'adapter', 'weights.bin'), 'utf8'),
      ]).toEqual([['0', '1'], 'WWWWW', 'VVVVV']);
    });

    it('a list of one is still a list', async () => {
      const runner = new FakeRunner();
      runner.record = SUCCEEDED;
      runner.folders = await newJob();
      await seal(SUCCEEDED);
      await new JobService({ runner, store: STORE }).start(
        prepared({ jobArguments: [{ name: 'sets', id: ID, command: 'train', index: 0 }] }),
      );
      expect((JSON.parse(present(runner.argsMade[0], 'args.json')) as Record<string, unknown>)['sets']).toEqual([
        join(runner.folders.in, 'sets', '0'),
      ]);
    });

    it('a job of the list that is not usable is refused invalid_arguments naming its place, nothing started', async () => {
      const runner = new FakeRunner();
      runner.record = SUCCEEDED;
      runner.others.set(ID2, { ...SECOND, discarded: true });
      expect(await new JobService({ runner, store: STORE }).start(listed())).toEqual({
        status: 200,
        body: {
          ok: false,
          reason: 'invalid_arguments',
          detail: `argument sets[1]: ${ID2} is not a succeeded train job of this channel that is not discarded (R15)`,
        },
      });
      expect(runner.starts).toEqual([]);
    });

    it("a copy of the list that fails names the argument's place", async () => {
      const runner = new FakeRunner();
      runner.record = SUCCEEDED;
      runner.others.set(ID2, SECOND);
      runner.folders = await newJob();
      await seal(SUCCEEDED);
      await seal(SECOND, { weights: 'VVVVVVV' });
      await expect(new JobService({ runner, store: STORE }).start(listed())).rejects.toThrow(
        `argument sets[1]: job ${ID2}'s adapter/weights.bin is 7 bytes, and its record says 5`,
      );
    });
  });

  it("a start the daemon's stop overtook is answered 503 stopping, as every route is once the daemon stops", async () => {
    const runner = new FakeRunner();
    runner.answer = {
      ok: false,
      reason: 'stopping',
      detail: 'job bbbbbbbbbbbbbbbb was not started: the daemon is stopping',
    };
    expect(await new JobService({ runner, store: STORE }).start(prepared({ jobArguments: [] }))).toEqual({
      status: 503,
      body: { error: 'job bbbbbbbbbbbbbbbb was not started: the daemon is stopping', reason: 'stopping' },
    });
  });
});

describe('the collect (R29)', () => {
  beforeEach(() => {
    collected = [];
    home = '/h';
  });
  const done: JobRecord = { ...RECORD, state: 'succeeded', outputs: [] };

  it("a succeeded job not discarded is the caller's collect of its arguments from its sealed out/; a second copies again", async () => {
    const runner = new FakeRunner();
    runner.record = done;
    const service = new JobService({ runner, store: STORE });
    expect(await service.collect(caller(), ID)).toEqual({ status: 200, body: { ok: true, paths: ['/channel/out'] } });
    expect(await service.collect(caller(), ID)).toEqual({ status: 200, body: { ok: true, paths: ['/channel/out'] } });
    const asked = [ID, { out: '/channel/out' }, `/h/jobs/training/${ID}/out`];
    expect(collected).toEqual([asked, asked]);
  });

  it('a job not succeeded, or discarded, is invalid_arguments naming its state, nothing collected', async () => {
    const answers = await Promise.all(
      [RECORD, { ...done, discarded: true }].map((record) => {
        const runner = new FakeRunner();
        runner.record = record;
        return new JobService({ runner, store: STORE }).collect(caller(), ID);
      }),
    );
    expect(answers).toEqual([
      {
        status: 200,
        body: {
          ok: false,
          reason: 'invalid_arguments',
          detail: `job ${ID} is running: only a succeeded job is collected`,
        },
      },
      { status: 200, body: { ok: false, reason: 'invalid_arguments', detail: `job ${ID} is discarded` } },
    ]);
    expect(collected).toEqual([]);
  });

  it("another channel's job is job_unknown; arguments that cannot be read back are job_unreadable", async () => {
    const runner = new FakeRunner();
    runner.record = done;
    const service = new JobService({ runner, store: STORE });
    expect(await service.collect(caller(true, 'other'), ID)).toEqual(unknown);
    runner.record = { ...done, argumentsSha256: 'e'.repeat(64) };
    expect(await service.collect(caller(), ID)).toEqual({
      status: 200,
      body: { ok: false, reason: 'job_unreadable', detail: `job ${ID}'s record is unreadable` },
    });
    expect(collected).toEqual([]);
  });
});

describe("start bound (R16, A28; Answered 12): the start route's own 100,000 ms", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const NAMES = { module: 'model_training', command: 'train' };
  const DETAIL = 'the start of model_training/train was not answered in 100,000 ms';

  it('answers what the start answers within the bound, its timer cleared and nothing logged', async () => {
    const logger = new RecordingLogger();
    const answer = { status: 200 as const, body: { ok: true, job: ID, state: 'starting' } };
    expect(await boundedJobStart(logger, NAMES, () => Promise.resolve(answer))).toBe(answer);
    expect([vi.getTimerCount(), logger.entries]).toEqual([0, []]);
  });

  it('answers timeout at 100,000 ms from its call, the job null when none was named yet, the signal aborted with the detail', async () => {
    const logger = new RecordingLogger();
    let seen: AbortSignal | undefined;
    const answer = boundedJobStart(logger, NAMES, (bound) => {
      seen = bound.signal;
      return new Promise<never>(() => undefined);
    });
    await vi.advanceTimersByTimeAsync(99_999);
    expect([seen?.aborted, logger.entries]).toEqual([false, []]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await answer).toEqual({ status: 200, body: { ok: false, reason: 'timeout', detail: DETAIL } });
    expect([seen?.aborted, (seen?.reason as Error).message]).toEqual([true, DETAIL]);
    expect(logger.entries).toEqual([
      {
        level: 'error',
        event: 'job.start_timeout',
        fields: { job: null, module: 'model_training', command: 'train', ms: 100_000, error: new Error(DETAIL) },
      },
    ]);
  });

  it('a start that fails after the bound is logged job.start_failed, never dropped', async () => {
    const logger = new RecordingLogger();
    const failing: { reject: (error: Error) => void } = { reject: () => undefined };
    const answer = boundedJobStart(logger, NAMES, (bound) => {
      bound.named(ID);
      return new Promise<never>((_resolve, reject) => (failing.reject = reject));
    });
    await vi.advanceTimersByTimeAsync(100_000);
    expect((await answer).body).toEqual({ ok: false, reason: 'timeout', detail: DETAIL });
    const error = new Error('statfs failed');
    failing.reject(error);
    await vi.advanceTimersByTimeAsync(0);
    expect(logger.entries.map((e) => [e.level, e.event, e.fields])).toEqual([
      [
        'error',
        'job.start_timeout',
        { job: ID, module: 'model_training', command: 'train', ms: 100_000, error: new Error(DETAIL) },
      ],
      ['error', 'job.start_failed', { job: ID, module: 'model_training', command: 'train', error }],
    ]);
  });

  it('the service begins no runner start once the bound has passed', async () => {
    const runner = new FakeRunner();
    const controller = new AbortController();
    controller.abort(new Error(DETAIL));
    const prepared: PreparedJob = {
      start: {} as PreparedJob['start'],
      jobArguments: [],
      fill: () => Promise.resolve({}),
    };
    expect(
      await new JobService({ runner, store: STORE }).start(prepared, {
        signal: controller.signal,
        named: () => undefined,
      }),
    ).toEqual({ status: 200, body: { ok: false, reason: 'timeout', detail: DETAIL } });
    expect(runner.starts).toEqual([]);
  });
});
