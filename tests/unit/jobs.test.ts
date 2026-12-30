// Jobs (docs/plans/archive/resource-scheduler.md R16–R23, R26–R28, R31; A14, A15, A16, A19, A20): the record, its states and
// its store; the runner's start, states, bounds, exit, log and stops (A14's runner half, A15); the watchdog (A16),
// two of its cases through the scheduler itself; R31's disk check (A20's disk half); the resume (A19); the start's
// sweep (R26, A18's unit half).

import { createHash } from 'node:crypto';
import { WriteStream } from 'node:fs';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// R15's copy is a byte copy, never a clone (Answered 13): every copy and clone call of Node's file system is watched,
// passing through to the real one, and A14's case asserts none was made.
const clones = vi.hoisted(() => {
  const calls: string[] = [];
  const watched =
    <A extends unknown[], R>(name: string, fn: (...args: A) => R) =>
    (...args: A): R => {
      calls.push(name);
      return fn(...args);
    };
  return { calls, watched };
});
// A12: every path the code under test hands Node's file system — to create, read, remove, rename, copy or link — is
// recorded while `paths.on` is set, so a test can list them against its home: the first argument of every function,
// and the second of those that take two paths (the review of 6db51e04, R1-SEM-006: a rename's destination went unseen).
const paths = vi.hoisted(() => {
  const state = { on: false, seen: [] as string[] };
  /** The functions whose second argument is a path too; every other function's second is data, flags or a mode. */
  const twoPaths = new Set(['rename', 'copyFile', 'cp', 'link', 'symlink']);
  /** A path as Node's file system takes one: a string, a file: URL or a Buffer. */
  const pathOf = (value: unknown): string | undefined => {
    if (typeof value === 'string' || value instanceof URL) return String(value);
    return Buffer.isBuffer(value) ? value.toString('utf8') : undefined;
  };
  /** Each function of a file-system module, recording each of its path arguments. */
  const recording = <M extends object>(module: M): M =>
    Object.fromEntries(
      Object.entries(module).map(([name, value]) => [
        name,
        typeof value === 'function' && /^[a-z]/.test(name)
          ? (...args: unknown[]): unknown => {
              if (state.on)
                for (const arg of twoPaths.has(name) ? args.slice(0, 2) : args.slice(0, 1)) {
                  const path = pathOf(arg);
                  if (path !== undefined) state.seen.push(path);
                }
              return (value as (...a: unknown[]) => unknown)(...args);
            }
          : value,
      ]),
    ) as M;
  return { state, recording };
});
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = paths.recording(await importOriginal<typeof import('node:fs/promises')>());
  return { ...real, copyFile: clones.watched('copyFile', real.copyFile), cp: clones.watched('cp', real.cp) };
});
vi.mock('node:fs', async (importOriginal) => {
  const real = paths.recording(await importOriginal<typeof import('node:fs')>());
  return {
    ...real,
    copyFile: clones.watched('copyFile', real.copyFile),
    copyFileSync: clones.watched('copyFileSync', real.copyFileSync),
    cp: clones.watched('cp', real.cp),
    cpSync: clones.watched('cpSync', real.cpSync),
  };
});

import {
  JOB_STATES,
  JobRecordUnreadable,
  allowedTransition,
  newJobId,
  parseJobRecord,
  serializeJobRecord,
  type JobRecord,
  type JobState,
} from '../../src/daemon/jobs/record.js';
import {
  JobRunner,
  PUBLIC_JOB_FIELDS,
  psIdentity,
  publicJob,
  type JobRunnerProps,
  type JobStart,
} from '../../src/daemon/jobs/runner.js';
import { JobStore, type JobFolders } from '../../src/daemon/jobs/store.js';
import { copyIntoJob } from '../../src/daemon/jobs/folder.js';
import { PythonServer } from '../../src/daemon/python/server.js';
import { machineScheduler } from '../helpers/scheduler.js';
import { JobService, boundedJobStart, type JobCaller, type PreparedJob } from '../../src/daemon/jobs/service.js';
import { PluginRunner } from '../../src/daemon/modules/plugins.js';
import { DEFAULT_CHANNEL_BOUNDS } from '../../src/shared/allowance.js';
import { canonicalJson } from '../../src/shared/jcs.js';
import { parseModuleManifest } from '../../src/shared/modules.js';
import { ReadFailed, type MemoryReading, type ProcessSample } from '../../src/daemon/resources/reader.js';
import {
  Scheduler,
  type Admission,
  type AdmitRequest,
  type BesideFree,
  type Refusal,
} from '../../src/daemon/resources/scheduler.js';
import { TenantMatcher } from '../../src/daemon/resources/tenants.js';
import { FakeLauncher, FakeRunner, type FakeProcess, RecordingLogger } from '../helpers/fakes.js';
import { skipOffMacOS } from '../helpers/host-platform.js';
import { present } from '../../src/shared/assert-present.js';

/** The build notes' record, as JSON text. */
const NOTES_RECORD = `{
  "schema": 1,
  "id": "9f3c2a7b1d4e5f60",
  "channel": "training",
  "module": "model_training",
  "env": "train",
  "command": "train",
  "startedBy": {"recipe": "director", "handle": "director-1"},
  "argumentsSha256": "${'a'.repeat(64)}",
  "peakGiB": 330.0,
  "gpu": true,
  "floorGiB": 24,
  "timeoutMs": 64800000,
  "attempt": 1,
  "daemon": "d-1",
  "pid": 41234,
  "pidStartedAt": "Wed Nov 25 17:06:02 2026",
  "state": "running",
  "stopAsked": null,
  "startedAt": "2026-11-25T23:40:00.000Z",
  "endedAt": null,
  "progress": {"step": 40, "of": 150, "at": "2026-11-26T01:02:03.000Z"},
  "result": null,
  "failure": null,
  "outputs": null,
  "discarded": false
}`;

const notesRecord = (): JobRecord => parseJobRecord('job.json', NOTES_RECORD);

/** The build notes' state table, as its pairs (R19). */
const TABLE: readonly (readonly [JobState, JobState])[] = [
  ['starting', 'running'],
  ['starting', 'failed'],
  ['running', 'succeeded'],
  ['running', 'failed'],
  ...(['starting', 'running'] as const).flatMap((from) =>
    (['timed_out', 'stopped_low_memory', 'failed', 'cancelled', 'interrupted'] as const).map(
      (to) => [from, to] as const,
    ),
  ),
  ...(['failed', 'timed_out', 'stopped_low_memory', 'cancelled', 'interrupted'] as const).map(
    (from) => [from, 'starting'] as const,
  ),
];

describe('states (R19, A15): the transition function', () => {
  it('accepts every pair of the state table and refuses every other of the 64', () => {
    const allowed = new Set(TABLE.map(([from, to]) => `${from}>${to}`));
    const pairs = JOB_STATES.flatMap((from) => JOB_STATES.map((to) => [from, to] as const));
    expect(pairs).toHaveLength(64);
    expect(allowed.size).toBe(17);
    expect(pairs.filter(([from, to]) => allowedTransition(from, to)).map(([f, t]) => `${f}>${t}`)).toEqual(
      pairs.map(([f, t]) => `${f}>${t}`).filter((p) => allowed.has(p)),
    );
  });
});

describe('the record (R18): its schema', () => {
  it("parses the build notes' record and writes it back in their key order", () => {
    const record = notesRecord();
    expect(record.progress).toEqual({ step: 40, of: 150, at: '2026-11-26T01:02:03.000Z' });
    expect(record.startedBy).toEqual({ recipe: 'director', handle: 'director-1' });
    expect(parseJobRecord('job.json', serializeJobRecord(record))).toEqual(record);
    expect(Object.keys(JSON.parse(serializeJobRecord(record)) as object)).toEqual(
      Object.keys(JSON.parse(NOTES_RECORD) as object),
    );
  });

  it('parses a failed record with its failure and a succeeded one with its outputs', () => {
    const failed = {
      ...(JSON.parse(NOTES_RECORD) as object),
      state: 'failed',
      failure: { exitCode: 1, signal: null, stderrTail: 'x', reason: 'exit 1' },
    };
    expect(parseJobRecord('f', JSON.stringify(failed)).failure).toEqual({
      exitCode: 1,
      signal: null,
      stderrTail: 'x',
      reason: 'exit 1',
    });
    const outputs = [{ path: 'a.bin', size: 3, sha256: 'b'.repeat(64) }];
    const succeeded = { ...(JSON.parse(NOTES_RECORD) as object), state: 'succeeded', result: { loss: 0.1 }, outputs };
    expect(parseJobRecord('f', JSON.stringify(succeeded))).toEqual({
      ...notesRecord(),
      state: 'succeeded',
      result: { loss: 0.1 },
      outputs,
    });
  });

  it.each([
    ['not JSON', '{', 'job record f is unreadable: it is not JSON'],
    ['a list', '[]', 'job record f is unreadable: it is not an object'],
    ['an unknown key', { extra: 1 }, 'job record f is unreadable: extra is not a field of a job record'],
    ['schema 2', { schema: 2 }, 'job record f is unreadable: schema is not 1'],
    ['an id of 15', { id: '9f3c2a7b1d4e5f6' }, 'job record f is unreadable: id does not match'],
    ['an unknown state', { state: 'paused' }, 'job record f is unreadable: state is not one of starting, running'],
    ['an unknown stop', { stopAsked: 'whim' }, 'job record f is unreadable: stopAsked is not one of timeout'],
    ['attempt 0', { attempt: 0 }, 'job record f is unreadable: attempt is not an integer of at least 1'],
    [
      'a progress of two keys',
      { progress: { step: 1, of: 2 } },
      'job record f is unreadable: progress is not an object of step, of, at',
    ],
    [
      'an output sha256 of 63',
      { outputs: [{ path: 'a', size: 1, sha256: 'b'.repeat(63) }] },
      'job record f is unreadable: outputs[0].sha256 does not match /^[0-9a-f]{64}$/',
    ],
  ])('refuses %s, naming the field', (_case, change, message) => {
    const text =
      typeof change === 'string' ? change : JSON.stringify({ ...(JSON.parse(NOTES_RECORD) as object), ...change });
    expect(() => parseJobRecord('f', text)).toThrow(JobRecordUnreadable);
    expect(() => parseJobRecord('f', text)).toThrow(message);
  });

  it('refuses a missing key, naming it', () => {
    const raw = JSON.parse(NOTES_RECORD) as Record<string, unknown>;
    const without = Object.fromEntries(Object.entries(raw).filter(([k]) => k !== 'discarded'));
    expect(() => parseJobRecord('f', JSON.stringify(without))).toThrow(
      'job record f is unreadable: discarded is missing',
    );
  });

  it('makes a job id of 16 lower-case hex characters from 8 random bytes', () => {
    const ids = [newJobId(), newJobId()];
    expect(ids.every((id) => /^[0-9a-f]{16}$/.test(id))).toBe(true);
    expect(newJobId((n) => Buffer.alloc(n, 0xab))).toBe('abababababababab');
  });
});

describe('the store (R18): records and folders on disk', () => {
  let home: string;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'asha-jobs-'));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it('writes the record at jobs/<channel>/<id>/job.json, 0600, and reads it back', async () => {
    const store = new JobStore({ home, logger: new RecordingLogger() });
    await store.write(notesRecord());
    const file = join(home, 'jobs', 'training', '9f3c2a7b1d4e5f60', 'job.json');
    expect(store.recordFile('training', '9f3c2a7b1d4e5f60')).toBe(file);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await readFile(file, 'utf8')).toBe(serializeJobRecord(notesRecord()));
    expect(await store.read('training', '9f3c2a7b1d4e5f60')).toEqual(notesRecord());
    expect(await store.all()).toEqual([notesRecord()]);
  });

  it("keeps a job's arguments beside its record, 0600, and reads them back only when their sha256 is the record's (R29)", async () => {
    const logger = new RecordingLogger();
    const store = new JobStore({ home, logger });
    const text = '{"data":"/roots/work/data"}';
    const record = { ...notesRecord(), argumentsSha256: createHash('sha256').update(text).digest('hex') };
    await store.write(record);
    await store.writeArguments(record, text);
    const file = join(home, 'jobs', 'training', '9f3c2a7b1d4e5f60', 'arguments.json');
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await store.readArguments(record)).toEqual({ data: '/roots/work/data' });
    await writeFile(file, '{"data":"/roots/work/other"}');
    await expect(store.readArguments(record)).rejects.toThrow(
      `job record ${file} is unreadable: not the arguments it was started with: their sha256 is ${createHash('sha256').update('{"data":"/roots/work/other"}').digest('hex')}, not ${record.argumentsSha256}`,
    );
    expect(logger.entries.map((e) => [e.event, e.level, e.fields['file']])).toEqual([
      ['job.record_unreadable', 'error', file],
    ]);
    await rm(file);
    await expect(store.readArguments(record)).rejects.toThrow(JobRecordUnreadable);
  });

  it('answers no record for an id it has not, or one that is not an id', async () => {
    const store = new JobStore({ home, logger: new RecordingLogger() });
    expect(await store.read('training', '0000000000000000')).toBeUndefined();
    expect(await store.read('training', '../x')).toBeUndefined();
    expect(await store.all()).toEqual([]);
  });

  it('logs a record that does not parse at error and throws it, never answering it absent', async () => {
    const logger = new RecordingLogger();
    const store = new JobStore({ home, logger });
    await store.write(notesRecord());
    const file = store.recordFile('training', '9f3c2a7b1d4e5f60');
    await writeFile(file, '{"schema": 1');
    await expect(store.read('training', '9f3c2a7b1d4e5f60')).rejects.toThrow(JobRecordUnreadable);
    expect(logger.entries.filter((e) => e.event === 'job.record_unreadable')).toEqual([
      expect.objectContaining({
        level: 'error',
        fields: {
          job: '9f3c2a7b1d4e5f60',
          file,
          error: expect.stringContaining(`job record ${file} is unreadable: it is not JSON`) as unknown,
        },
      }),
    ]);
  });

  it('logs a record it cannot open at error and throws it, never answering it absent', async () => {
    const logger = new RecordingLogger();
    const store = new JobStore({ home, logger });
    const file = store.recordFile('training', '9f3c2a7b1d4e5f60');
    await mkdir(file, { recursive: true });
    const message = 'EISDIR: illegal operation on a directory, read';
    await expect(store.read('training', '9f3c2a7b1d4e5f60')).rejects.toEqual(new JobRecordUnreadable(file, message));
    expect(logger.entries).toEqual([
      { level: 'error', event: 'job.record_unreadable', fields: { job: '9f3c2a7b1d4e5f60', file, error: message } },
    ]);
  });

  it('lists every record by channel then id, skipping a folder that holds none; throws a jobs/ it cannot list', async () => {
    const store = new JobStore({ home, logger: new RecordingLogger() });
    const other = { ...notesRecord(), channel: 'a-channel', id: '0000000000000001' };
    await store.write(notesRecord());
    await store.write(other);
    await mkdir(join(home, 'jobs', 'training', '1111111111111111'));
    await writeFile(join(home, 'jobs', 'stray-file'), '');
    expect(await store.all()).toEqual([other, notesRecord()]);
    await rm(join(home, 'jobs'), { recursive: true });
    await writeFile(join(home, 'jobs'), 'not a folder');
    await expect(store.all()).rejects.toThrow(`ENOTDIR: not a directory, scandir '${join(home, 'jobs')}'`);
  });

  it("makes the job's folder under its environment's work folder with in/, out/ and work/, each 0700", async () => {
    const store = new JobStore({ home, logger: new RecordingLogger() });
    const folders = store.folders('model_training', 'train', '9f3c2a7b1d4e5f60');
    const dir = join(home, 'python-work', 'model_training', 'train', 'jobs', '9f3c2a7b1d4e5f60');
    expect(folders).toEqual({ dir, in: join(dir, 'in'), out: join(dir, 'out'), work: join(dir, 'work') });
    await store.makeFolders(folders);
    for (const d of [folders.dir, folders.in, folders.out, folders.work])
      expect((await stat(d)).mode & 0o777).toBe(0o700);
  });
});

/** Every record write the runner began, and real turns of the event loop (setImmediate is not faked) after them. */
const writes: Promise<void>[] = [];
/** Every runner a test made: each start's preparation runs after its answer (R16), and is awaited here. */
const runners: JobRunner[] = [];
async function settle(preparations = true): Promise<void> {
  // Until no record write is pending and 50 turns pass with none begun: the writes are fsynced, so turns alone may not do.
  for (let quiet = 0; quiet < 50;) {
    const before = writes.length;
    await Promise.allSettled(writes);
    if (preparations) await Promise.all(runners.map((r) => r.prepared()));
    await new Promise((resolve) => setImmediate(resolve));
    quiet = writes.length === before ? quiet + 1 : 0;
  }
}

/**
 * A loaded disk closes a job's log late, and a job is ended only once its log is closed (R23), which settle() cannot
 * see: it counts record writes, not the log's. Every test of the runner has its log streams close this many ms of real
 * time late, so that a test reading an end (`running()`, a record kept in memory, the log) without waiting for it with
 * `jobs.wait()` fails every run, not once in a whole suite under load (record_unwritable, 2026-11-27, which read
 * `running()` true). The timer is Node's own, kept before the tests fake theirs.
 */
const LOG_CLOSE_DELAY_MS = 25;
const realSetTimeout = globalThis.setTimeout;
type StreamDestroy = (this: WriteStream, error: Error | null, done: (error?: Error | null) => void) => void;
/** How many delayed closes have finished since `delayLogClose` was last called. */
let logsClosed = 0;
/** Delays every file write stream's close by LOG_CLOSE_DELAY_MS; the returned function puts the real close back. */
function delayLogClose(): () => void {
  const stream = WriteStream.prototype as unknown as { _destroy: StreamDestroy };
  const real = stream._destroy;
  logsClosed = 0;
  stream._destroy = function (error, done): void {
    realSetTimeout(() => {
      real.call(this, error, (closeError) => {
        logsClosed += 1;
        done(closeError);
      });
    }, LOG_CLOSE_DELAY_MS);
  };
  return () => {
    stream._destroy = real;
  };
}

/** Settles until `done` holds, at most 10,000 ms of real time: an exit's result read and sealing are file IO. */
async function until(done: () => Promise<boolean>): Promise<void> {
  const end = performance.now() + 10_000;
  while (!(await done())) {
    if (performance.now() > end) throw new Error('not reached in 10,000 ms');
    await settle();
  }
}

const STARTED_AT = 'Wed Nov 25 17:06:02 2026';
const ID = '9f3c2a7b1d4e5f60';
/** The fake wall clock's time, as a record writes it. */
const T0 = '2026-11-26T10:00:00.000Z';
const GIB = 1_073_741_824;
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/** A scheduler that admits, or refuses with `refusal`, recording each request and each holder call. */
class FakeScheduler {
  readonly requests: AdmitRequest[] = [];
  readonly calls: string[] = [];
  refusal: string | undefined;
  /** What each freeBeside answers, in turn, the last again once they run out (R21). */
  beside: (BesideFree | Refusal | Error)[] = [
    { ok: true, freeGiB: 1_000, accountingGiB: 1_000, measuredGiB: 1_000, foreign: [] },
  ];
  besideCalls = 0;
  freeBeside(): Promise<BesideFree | Refusal> {
    const next = this.beside[Math.min(this.besideCalls, this.beside.length - 1)];
    this.besideCalls += 1;
    if (next === undefined) throw new Error('no figure scripted');
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  }
  admit(request: AdmitRequest): Promise<Admission> {
    this.requests.push(request);
    this.calls.push('admit');
    if (this.refusal !== undefined)
      return Promise.resolve({ ok: false, reason: 'insufficient_resources', detail: this.refusal });
    const calls = this.calls;
    return Promise.resolve({
      ok: true,
      holder: {
        setProcess: (pid: number, at: string) => calls.push(`setProcess ${String(pid)} ${at}`),
        resize: () => Promise.reject(new Error('not resized')),
        inUse: () => undefined,
        touch: () => undefined,
        stopping: () => calls.push('stopping'),
        release: () => calls.push('release'),
      },
    });
  }
}

describe('the runner (R16, R17, R19, R20, R22, R23; A14, A15)', () => {
  let home: string;
  let launcher: FakeLauncher;
  let scheduler: FakeScheduler;
  let logger: RecordingLogger;
  let order: string[];
  let clock: number;
  /** The sweep's process table (R26): the pids alive, those that outlive every signal, and its own clock. */
  let alive: Set<number>;
  let stubborn: Set<number>;
  let orphanClock: number;
  let closeLogsAtOnce: () => void;

  beforeEach(async () => {
    alive = new Set();
    stubborn = new Set();
    orphanClock = 0;
    closeLogsAtOnce = delayLogClose();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    home = await mkdtemp(join(tmpdir(), 'asha-runner-'));
    await mkdir(join(home, 'logs'));
    launcher = new FakeLauncher();
    scheduler = new FakeScheduler();
    logger = new RecordingLogger();
    order = [];
    clock = Date.parse('2026-11-26T10:00:00.000Z');
  });
  afterEach(async () => {
    // Every preparation has ended before its home is removed: each test lets its own end (the rs4 review R1-LAT-001).
    closeLogsAtOnce();
    vi.useRealTimers();
    await settle();
    runners.length = 0;
    await rm(home, { recursive: true, force: true });
  });

  const env = {
    pack: 'model_training',
    env: 'train',
    venv: '/models/python-abc',
    bundle: '/models/python-abc/Python-k.app',
    entry: '/packs/model_training/python/train/serve.py',
    bundleId: 'ai.asha.k.train',
    memoryGiB: 4,
    models: [{ id: 'base-q8', folder: '/models/base-q8' }],
  };
  const start: JobStart = {
    channel: 'training',
    startedBy: { recipe: 'director', handle: 'director-1' },
    environment: env,
    jobEntry: '/packs/model_training/python/train/job.py',
    command: 'train',
    timeoutMs: 600_000,
    gpu: true,
    peakGiB: 330,
    floorGiB: 24,
    diskGiB: 100,
    resumable: true,
    args: (folders) => {
      order.push(`args ${folders.in}`);
      return Promise.resolve('{"data": "in/data"}\n');
    },
    argumentsSha256: 'c'.repeat(64),
    argumentsJson: '{"data":"/roots/work/data"}',
  };

  function runner(
    over: {
      logBytes?: number;
      verify?: () => Promise<void>;
      startedAtOf?: (pid: number) => Promise<string>;
      digest?: (path: string) => Promise<string>;
      freeBytes?: (path: string) => Promise<number>;
      scheduler?: JobRunnerProps['scheduler'];
      identify?: JobRunnerProps['identify'];
      servedRunFile?: JobRunnerProps['servedRunFile'];
      /** Awaited before each record write begins: a test holds a write past a bound with it. */
      beforeWrite?: (r: JobRecord) => Promise<void>;
      launcher?: JobRunnerProps['launcher'];
      newId?: () => string;
    } = {},
  ): JobRunner {
    const store = new JobStore({ home, logger });
    const made = new JobRunner({
      launcher: over.launcher ?? {
        launch: (command, args, options) => {
          order.push('launch');
          return launcher.launch(command, args, options);
        },
      },
      store: {
        get home() {
          return store.home;
        },
        recordDir: (c: string, i: string) => store.recordDir(c, i),
        recordFile: (c: string, i: string) => store.recordFile(c, i),
        folders: (p: string, e: string, i: string) => store.folders(p, e, i),
        makeFolders: (f: JobFolders) => store.makeFolders(f),
        read: (c: string, i: string) => store.read(c, i),
        all: () => store.all(),
        channels: () => store.channels(),
        writeArguments: (r: JobRecord, text: string) => store.writeArguments(r, text),
        write: (r: JobRecord) => {
          order.push(`record ${r.state}`);
          const before = over.beforeWrite;
          const written = before === undefined ? store.write(r) : before(r).then(() => store.write(r));
          writes.push(written);
          return written;
        },
      } as unknown as JobStore,
      scheduler: over.scheduler ?? {
        admit: (r) => {
          order.push('admit');
          return scheduler.admit(r);
        },
        freeBeside: () => scheduler.freeBeside(),
      },
      verify:
        over.verify ??
        (() => {
          order.push('verify');
          return Promise.resolve();
        }),
      renderEntitlements: () => Promise.resolve('<plist/>'),
      startedAtOf: over.startedAtOf ?? (() => Promise.resolve(STARTED_AT)),
      freeBytes:
        over.freeBytes ??
        ((path) => {
          order.push(`statfs ${path}`);
          return Promise.resolve(1_000 * GIB);
        }),
      redactTail: (text) => text.replaceAll('SECRET', '[redacted]'),
      servedRunFile: over.servedRunFile ?? (() => undefined),
      identify:
        over.identify ??
        ((pid) => {
          order.push(`identify ${String(pid)}`);
          return Promise.resolve(undefined);
        }),
      orphans: {
        signal: (pid, sig) => {
          order.push(`signal ${String(pid)} ${sig}`);
          if (!alive.has(pid)) throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
          if (!stubborn.has(pid)) alive.delete(pid);
        },
        isAlive: (pid) => alive.has(pid),
        sleep: (ms) => {
          orphanClock += ms;
          return Promise.resolve();
        },
        now: () => orphanClock,
      },
      logsDir: join(home, 'logs'),
      daemonId: 'd-1',
      now: () => clock,
      logger,
      newId: over.newId ?? (() => ID),
      ...(over.logBytes === undefined ? {} : { logBytes: over.logBytes }),
      ...(over.digest === undefined ? {} : { digest: over.digest }),
    });
    runners.push(made);
    return made;
  }

  /** The record the runner writes for \`start\`, as it is first written, with \`change\` over it. */
  const expected = (change: Partial<JobRecord>): JobRecord => ({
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
    pid: null,
    pidStartedAt: null,
    state: 'starting',
    stopAsked: null,
    startedAt: T0,
    endedAt: null,
    progress: null,
    result: null,
    failure: null,
    outputs: null,
    discarded: false,
    ...change,
  });
  /** The job's own pid, as the fake watch names it, and the fields a running record holds. */
  const jobPid = (): number => (proc().pid ?? 0) + 50_000;
  const running = (): Partial<JobRecord> => ({ pid: jobPid(), pidStartedAt: STARTED_AT, state: 'running' });
  const setProcess = (): string => `setProcess ${String(jobPid())} ${STARTED_AT}`;

  const record = async (): Promise<JobRecord> =>
    parseJobRecord('job.json', await readFile(join(home, 'jobs', 'training', ID, 'job.json'), 'utf8'));
  const proc = (): FakeProcess => {
    const p = launcher.launched[0];
    if (p === undefined) throw new Error('not launched');
    return p;
  };
  const states = (): unknown[] =>
    logger.entries.filter((e) => e.event === 'job.state').map((e) => [e.fields['from'], e.fields['to']]);

  it('start: a job whose command does not declare gpu is admitted without the GPU (R12)', async () => {
    expect(await runner().start({ ...start, gpu: false })).toEqual({ ok: true, job: ID, state: 'starting' });
    await settle();
    expect(scheduler.requests).toEqual([{ kind: 'job', name: `job ${ID}`, needGiB: 354 }]);
  });

  it('no server: a job of an environment that runs jobs alone is admitted at its peak plus floor alone and given one --model per hosted entry naming it (R14, R17, Answered 15 and 17, A30)', async () => {
    // As compose builds it (Answered 17): no serve entry and no memoryGiB, its hosted entries kept for its jobs.
    const jobOnly = {
      pack: env.pack,
      env: env.env,
      venv: env.venv,
      bundle: env.bundle,
      bundleId: env.bundleId,
      models: [
        { id: 'base-q8', folder: '/models/base-q8' },
        { id: 'tokenizer', folder: '/models/tokenizer' },
      ],
    };
    expect(await runner().start({ ...start, environment: jobOnly })).toEqual({ ok: true, job: ID, state: 'starting' });
    await settle();
    // The job's own peak plus its floor, and nothing for the environment, which holds nothing of its own.
    expect(scheduler.requests).toEqual([
      { kind: 'job', name: `job ${ID}`, needGiB: 354, gpu: { pack: 'model_training', command: 'train' } },
    ]);
    expect(proc().args.slice(-2)).toEqual(['--model base-q8=/models/base-q8', '--model tokenizer=/models/tokenizer']);
    expect(proc().args).toHaveLength(13);
  });

  it("start: admits, records, verifies, launches R17's argv, and keeps the pid the watch named", async () => {
    const jobs = runner();
    expect(await jobs.start(start)).toEqual({ ok: true, job: ID, state: 'starting' });
    await settle();
    const work = join(home, 'python-work', 'model_training', 'train');
    // args.json is made once the folders exist, after the record and before the bundle's check (R16).
    expect(order.slice(0, 6)).toEqual([
      `statfs ${work}`,
      'admit',
      'record starting',
      `args ${join(work, 'jobs', ID, 'in')}`,
      'verify',
      'launch',
    ]);
    expect(scheduler.requests).toEqual([
      { kind: 'job', name: `job ${ID}`, needGiB: 354, gpu: { pack: 'model_training', command: 'train' } },
    ]);
    const dir = join(home, 'python-work', 'model_training', 'train', 'jobs', ID);
    expect(proc().command).toBe('/models/python-abc/Python-k.app/Python');
    expect(proc().args).toEqual([
      '-I',
      '-B',
      '/packs/model_training/python/train/job.py',
      '--job',
      ID,
      '--command',
      'train',
      '--dir',
      dir,
      '--attempt',
      '1',
      '--model base-q8=/models/base-q8',
    ]);
    expect(proc().options).toEqual({
      cwd: dir,
      env: {
        PATH: '/models/python-abc/bin:/usr/bin:/bin',
        TMPDIR: join(home, 'python-work', 'model_training', 'train'),
        PYTHONNOUSERSITE: '1',
      },
      logFile: null,
      dieWithParent: true,
      onLine: expect.any(Function) as unknown,
    });
    expect(await record()).toEqual(expected(running()));
    expect(scheduler.calls).toEqual(['admit', setProcess()]);
    expect(await readFile(join(dir, 'args.json'), 'utf8')).toBe('{"data": "in/data"}\n');
    expect((await stat(join(dir, 'args.json'))).mode & 0o777).toBe(0o600);
    // The agent's own arguments, kept beside the record where no sandbox writes, for the collect (R29).
    const kept = join(home, 'jobs', 'training', ID, 'arguments.json');
    expect([await readFile(kept, 'utf8'), (await stat(kept)).mode & 0o777]).toEqual([
      '{"data":"/roots/work/data"}',
      0o600,
    ]);
    expect(jobs.running()).toBe(true);
    expect(states()).toEqual([
      [null, 'starting'],
      ['starting', 'running'],
    ]);
  });

  it('start: a refused admission (admit) writes nothing and launches nothing', async () => {
    scheduler.refusal = 'insufficient resources: job 9f3c2a7b1d4e5f60 needs 354 GiB and 40.0 GiB is free';
    expect(await runner().start(start)).toEqual({
      ok: false,
      reason: 'insufficient_resources',
      detail: 'insufficient resources: job 9f3c2a7b1d4e5f60 needs 354 GiB and 40.0 GiB is free',
    });
    expect(order).toEqual([`statfs ${join(home, 'python-work', 'model_training', 'train')}`, 'admit']);
    expect(launcher.launched).toEqual([]);
  });

  it("admit: a laddered call of a 60 GiB rung and a job of 50 + 10 sent together with 100 GiB free grant one and refuse the other with R7's detail (R6, R11, A6)", async () => {
    const real = machineScheduler();
    try {
      // The environment's own server, admitted at its memoryGiB of 4 by the same scheduler as the job.
      const python = new PythonServer({
        launcher,
        logger,
        ashaHome: home,
        userHome: join(home, 'user'),
        now: () => clock,
        setTimer: () => () => undefined,
        request: (_socket, method) =>
          Promise.resolve(
            method === 'GET'
              ? { status: 200, body: { ok: true, sandboxed: true } }
              : { status: 200, body: { exit_code: 0, stdout: '', stderr: '' } },
          ),
        renderEntitlements: () => Promise.resolve('<plist/>'),
        verify: () => Promise.resolve(),
        sampleMemory: () => Promise.resolve(undefined),
        scheduler: real.scheduler,
        startedAtOf: () => Promise.resolve(STARTED_AT),
      });
      await python.ensureStarted(env);
      expect(real.scheduler.heldGiB('model_training/train')).toBe(4);
      const [call, job] = await Promise.all([
        python.call(env, 'train', {}, join(home, 'call'), 1_000, undefined, 60).catch((e: unknown) => e),
        runner({ scheduler: real.scheduler }).start({ ...start, gpu: false, peakGiB: 50, floorGiB: 10 }),
      ]);
      // The rung's 56 more GiB decided first: the job's 60 no longer fit beside it.
      expect(call).toEqual({ exit_code: 0, stdout: '', stderr: '' });
      expect(job).toEqual({
        ok: false,
        reason: 'insufficient_resources',
        detail: `insufficient resources: job ${ID} needs 60 GiB and 40.0 GiB is free (168 GiB less the system's 4, colima's 64, model_training/train 60.0 GiB; 108.0 GiB measured available)`,
      });
      expect([real.scheduler.heldGiB('model_training/train'), real.scheduler.heldGiB(`job ${ID}`)]).toEqual([60, 0]);
      // The server's launch alone: no job process.
      expect(launcher.launched).toHaveLength(1);
    } finally {
      await real.scheduler.stop();
    }
  });

  describe('collect and the disk (R29–R31, A20): the disk check at the admission', () => {
    it('refuses a job needing 100 GiB of disk with 107 free, naming both, before its memory is asked', async () => {
      const work = join(home, 'python-work', 'model_training', 'train');
      const detail = `insufficient resources: train needs 100 GiB of disk and 107 GiB is free on ${work}`;
      expect(await runner({ freeBytes: () => Promise.resolve(107 * GIB) }).start(start)).toEqual({
        ok: false,
        reason: 'insufficient_resources',
        detail,
      });
      expect(scheduler.calls).toEqual([]);
      expect(order).toEqual([]);
      expect(logger.entries).toEqual([
        {
          level: 'warn',
          event: 'resources.refused',
          fields: { what: `job ${ID}`, needGiB: null, freeGiB: null, detail },
        },
      ]);
    });

    it("prints the free figure unrounded, as the model store's insufficient_disk prints its own", async () => {
      const work = join(home, 'python-work', 'model_training', 'train');
      expect(await runner({ freeBytes: () => Promise.resolve(107.25 * GIB) }).start(start)).toEqual({
        ok: false,
        reason: 'insufficient_resources',
        detail: `insufficient resources: train needs 100 GiB of disk and 107.25 GiB is free on ${work}`,
      });
    });

    it('admits a job needing 100 GiB of disk with 108 free, the 8 GiB margin kept', async () => {
      expect(await runner({ freeBytes: () => Promise.resolve(108 * GIB) }).start(start)).toEqual({
        ok: true,
        job: ID,
        state: 'starting',
      });
      expect(scheduler.requests).toEqual([
        { kind: 'job', name: `job ${ID}`, needGiB: 354, gpu: { pack: 'model_training', command: 'train' } },
      ]);
    });

    it("fails loudly when the volume's free space is not read in 5,000 ms, logged, asking nothing more", async () => {
      const work = join(home, 'python-work', 'model_training', 'train');
      const started = runner({ freeBytes: () => new Promise<number>(() => undefined) })
        .start(start)
        .catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(4_999);
      expect(logger.entries).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      const failure = new ReadFailed(`statfs ${work}`, 'did not answer within 5000 ms');
      expect(await started).toEqual(failure);
      expect(logger.entries).toEqual([
        { level: 'error', event: 'resources.read_failed', fields: { command: `statfs ${work}`, error: failure } },
      ]);
      expect(scheduler.calls).toEqual([]);
    });

    it("fails loudly when the volume's free space cannot be read, logged", async () => {
      const work = join(home, 'python-work', 'model_training', 'train');
      const cause = new Error(`ENOENT: no such file or directory, statfs '${work}'`);
      const failure = new ReadFailed(`statfs ${work}`, cause.message, { cause });
      await expect(runner({ freeBytes: () => Promise.reject(cause) }).start(start)).rejects.toEqual(failure);
      expect(logger.entries).toEqual([
        { level: 'error', event: 'resources.read_failed', fields: { command: `statfs ${work}`, error: failure } },
      ]);
    });
  });

  describe('start bound (R16, A28; Answered 12): the start answers once its record is written', () => {
    it('answers starting after the record and before the folders, the copies, the verify and the launch', async () => {
      const jobs = runner();
      const work = join(home, 'python-work', 'model_training', 'train');
      // A job argument's copy that takes 300,000 fake ms (R15), well past the answer's 100,000.
      let began = (): void => undefined;
      const copyBegan = new Promise<void>((resolve) => (began = resolve));
      const copying: JobStart = {
        ...start,
        args: (folders) => {
          order.push(`args ${folders.in}`);
          began();
          return new Promise((resolve) => {
            setTimeout(() => {
              order.push('copied');
              resolve('{"data": "in/data"}\n');
            }, 300_000);
          });
        },
      };
      const answered = jobs.start(copying).then((answer) => {
        order.push('answered');
        return answer;
      });
      expect(await answered).toEqual({ ok: true, job: ID, state: 'starting' });
      // The preparation is held by the copy's fake timer: its folders are made, by real IO, before the copy begins.
      await copyBegan;
      await settle(false);
      expect(order).toEqual([
        `statfs ${work}`,
        'admit',
        'record starting',
        'answered',
        `args ${join(work, 'jobs', ID, 'in')}`,
      ]);
      expect(await record()).toEqual(expected({}));
      await vi.advanceTimersByTimeAsync(299_999);
      await settle(false);
      expect([order.includes('verify'), launcher.launched.length, (await record()).state]).toEqual([
        false,
        0,
        'starting',
      ]);
      await vi.advanceTimersByTimeAsync(1);
      await until(async () => (await record()).state === 'running');
      expect(order.slice(4)).toEqual([
        `args ${join(work, 'jobs', ID, 'in')}`,
        'copied',
        'verify',
        'launch',
        'record running',
      ]);
      expect(await record()).toEqual(expected(running()));
      expect(states()).toEqual([
        [null, 'starting'],
        ['starting', 'running'],
      ]);
    });

    it('a launch that throws after the answer ends the job failed, the start already answered starting', async () => {
      const jobs = runner({
        launcher: {
          launch: () => {
            throw new Error('spawn EACCES');
          },
        },
      });
      expect(await jobs.start(start)).toEqual({ ok: true, job: ID, state: 'starting' });
      await until(async () => (await record()).state !== 'starting');
      expect((await record()).failure).toEqual({
        exitCode: null,
        signal: null,
        reason: 'the launch failed: spawn EACCES',
        stderrTail: '',
      });
      expect(scheduler.calls).toEqual(['admit', 'release']);
    });

    it('a record write not returned at 100,000 ms is answered timeout, logged, no holder kept; once written the job is failed', async () => {
      let release = (): void => undefined;
      const held = new Promise<void>((resolve) => (release = resolve));
      let first = true;
      const jobs = runner({
        beforeWrite: () => {
          if (!first) return Promise.resolve();
          first = false;
          return held;
        },
      });
      const service = new JobService({ runner: jobs, store: new JobStore({ home, logger }) });
      const prepared: PreparedJob = { start, jobArguments: [], fill: () => Promise.resolve({}) };
      const answer = boundedJobStart(logger, { module: 'model_training', command: 'train' }, (bound) =>
        service.start(prepared, bound),
      );
      await vi.advanceTimersByTimeAsync(99_999);
      expect([logger.events('error'), scheduler.calls]).toEqual([[], ['admit']]);
      await vi.advanceTimersByTimeAsync(1);
      const detail = 'the start of model_training/train was not answered in 100,000 ms';
      expect(await answer).toEqual({ status: 200, body: { ok: false, reason: 'timeout', detail } });
      expect(logger.entries.filter((e) => e.event === 'job.start_timeout')).toEqual([
        {
          level: 'error',
          event: 'job.start_timeout',
          fields: { job: ID, module: 'model_training', command: 'train', ms: 100_000, error: new Error(detail) },
        },
      ]);
      // The holder it was admitted is released at the bound, before its record is written.
      expect(scheduler.calls).toEqual(['admit', 'release']);
      release();
      await settle();
      expect(await record()).toEqual(
        expected({
          state: 'failed',
          endedAt: T0,
          failure: { exitCode: null, signal: null, reason: detail, stderrTail: '' },
        }),
      );
      expect(scheduler.calls).toEqual(['admit', 'release']);
      expect([launcher.launched, order.includes('verify'), jobs.running()]).toEqual([[], false, false]);
      expect(states()).toEqual([
        [null, 'starting'],
        ['starting', 'failed'],
      ]);
    });

    it('a disk reading the bound passes during is not followed by an admission (the rs4 review R1-DESIGN-001)', async () => {
      // The reading begins at 97,000 fake ms and returns at 101,000, within its own 5,000 but past the route's 100,000.
      const jobs = runner({
        freeBytes: async () => {
          order.push('statfs');
          await new Promise((resolve) => setTimeout(resolve, 4_000));
          return 1_000 * GIB;
        },
      });
      const service = new JobService({ runner: jobs, store: new JobStore({ home, logger }) });
      const prepared: PreparedJob = { start, jobArguments: [], fill: () => Promise.resolve({}) };
      let started: Promise<unknown> = Promise.resolve();
      const answer = boundedJobStart(logger, { module: 'model_training', command: 'train' }, async (bound) => {
        await new Promise((resolve) => setTimeout(resolve, 97_000));
        started = service.start(prepared, bound);
        return started as ReturnType<JobService['start']>;
      });
      await vi.advanceTimersByTimeAsync(100_000);
      expect((await answer).body).toEqual({
        ok: false,
        reason: 'timeout',
        detail: 'the start of model_training/train was not answered in 100,000 ms',
      });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await started).toEqual({
        status: 200,
        body: {
          ok: false,
          reason: 'timeout',
          detail: 'the start of model_training/train was not answered in 100,000 ms',
        },
      });
      await settle();
      expect([order, scheduler.calls, jobs.running()]).toEqual([['statfs'], [], false]);
    });

    it('an admission still out at 100,000 ms is released when it returns, and nothing is written', async () => {
      let admit = (): void => undefined;
      const late = new Promise<void>((resolve) => (admit = resolve));
      const jobs = runner({
        scheduler: {
          admit: async (r) => {
            await late;
            return scheduler.admit(r);
          },
          freeBeside: () => scheduler.freeBeside(),
        },
      });
      const service = new JobService({ runner: jobs, store: new JobStore({ home, logger }) });
      const prepared: PreparedJob = { start, jobArguments: [], fill: () => Promise.resolve({}) };
      const answer = boundedJobStart(logger, { module: 'model_training', command: 'train' }, (bound) =>
        service.start(prepared, bound),
      );
      await vi.advanceTimersByTimeAsync(100_000);
      expect((await answer).body).toEqual({
        ok: false,
        reason: 'timeout',
        detail: 'the start of model_training/train was not answered in 100,000 ms',
      });
      admit();
      await settle();
      expect(scheduler.calls).toEqual(['admit', 'release']);
      expect(order.filter((o) => o.startsWith('record'))).toEqual([]);
      expect(jobs.running()).toBe(false);
    });
  });

  describe('a stop during the preparation (R16, R20, R26; the rs4 review R1-RELIABILITY-002, R1-SEM-001)', () => {
    it('a cancel mid-copy stops the copy at once, ends the job cancelled only once the copy has stopped, and a resume then succeeds', async () => {
      const input = 'aaaaaaaaaaaaaaaa';
      await new JobStore({ home, logger: new RecordingLogger() }).write(
        expected({
          id: input,
          state: 'succeeded',
          endedAt: T0,
          result: {},
          outputs: [{ path: 'adapter.bin', size: 3, sha256: sha256('ADA') }],
        }),
      );
      await mkdir(join(home, 'jobs', 'training', input, 'out'));
      await writeFile(join(home, 'jobs', 'training', input, 'out', 'adapter.bin'), 'ADA');
      // Attempt 1's copy writes part of the file, then is held until its signal is aborted, and takes a while to stop.
      let began = (): void => undefined;
      const copying = new Promise<void>((resolve) => (began = resolve));
      let finishStopping = (): void => undefined;
      const stopping = new Promise<void>((resolve) => (finishStopping = resolve));
      const copies: string[] = [];
      const copy: typeof copyIntoJob = async (folders, name, sealed, files, signal, owner) => {
        if (copies.length > 0) {
          copies.push('real copy');
          return copyIntoJob(folders, name, sealed, files, signal, owner);
        }
        copies.push('held copy');
        await mkdir(join(folders.in, name));
        await writeFile(join(folders.in, name, 'adapter.bin'), 'A');
        began();
        await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => {
            resolve();
          });
        });
        copies.push(`aborted: ${(signal.reason as Error).message}`);
        await stopping;
        copies.push('stopped');
        throw signal.reason;
      };
      const jobs = runner();
      const service = new JobService({ runner: jobs, store: new JobStore({ home, logger }), copy });
      const prepared: PreparedJob = {
        start,
        jobArguments: [{ name: 'base', id: input, command: 'train' }],
        fill: () => Promise.resolve({}),
      };
      expect(await service.start(prepared)).toEqual({ status: 200, body: { ok: true, job: ID, state: 'starting' } });
      await copying;
      expect(jobs.cancel(ID)).toBe(true);
      await settle(false);
      // The copy was told at once; the job is not ended, nor its holder released, until the copy has stopped.
      expect(copies).toEqual(['held copy', `aborted: job ${ID} was stopped (cancel) while it was being prepared`]);
      expect([(await record()).state, (await record()).stopAsked, scheduler.calls]).toEqual([
        'starting',
        'cancel',
        ['admit', 'stopping'],
      ]);
      expect(jobs.running()).toBe(true);
      finishStopping();
      await settle();
      expect(copies).toEqual([
        'held copy',
        `aborted: job ${ID} was stopped (cancel) while it was being prepared`,
        'stopped',
      ]);
      expect(await record()).toEqual(expected({ state: 'cancelled', stopAsked: 'cancel', endedAt: T0 }));
      expect(scheduler.calls).toEqual(['admit', 'stopping', 'release']);
      expect([launcher.launched.length, order.includes('verify'), jobs.running()]).toEqual([0, false, false]);
      expect(states()).toEqual([
        [null, 'starting'],
        ['starting', 'cancelled'],
      ]);
      expect(logger.events('error')).toEqual([]);
      // The resume finds in/ emptied of attempt 1's part copy, and copies afresh.
      expect(await service.start({ ...prepared, resume: ID })).toEqual({
        status: 200,
        body: { ok: true, job: ID, state: 'starting' },
      });
      await settle();
      expect(copies.at(-1)).toBe('real copy');
      expect(await record()).toEqual(expected({ ...running(), attempt: 2 }));
      const folders = new JobStore({ home, logger }).folders('model_training', 'train', ID);
      expect([await readdir(folders.in), await readFile(join(folders.in, 'base', 'adapter.bin'), 'utf8')]).toEqual([
        ['base'],
        'ADA',
      ]);
    });

    it("the daemon's stop during the preparation ends the job interrupted once its arguments have stopped, launching nothing", async () => {
      let began = (): void => undefined;
      const preparing = new Promise<void>((resolve) => (began = resolve));
      let finishStopping = (): void => undefined;
      const stopped = new Promise<void>((resolve) => (finishStopping = resolve));
      const reasons: string[] = [];
      const held: JobStart = {
        ...start,
        args: async (_folders, signal) => {
          began();
          await new Promise<void>((resolve) => {
            signal.addEventListener('abort', () => {
              resolve();
            });
          });
          reasons.push((signal.reason as Error).message);
          await stopped;
          throw signal.reason;
        },
      };
      const jobs = runner();
      expect(await jobs.start(held)).toEqual({ ok: true, job: ID, state: 'starting' });
      await preparing;
      let allStopped = false;
      const stopAll = jobs.stopAll().then(() => {
        allStopped = true;
      });
      await settle(false);
      expect([reasons, allStopped, (await record()).state, scheduler.calls]).toEqual([
        [`job ${ID} was stopped (daemon_stop) while it was being prepared`],
        false,
        'starting',
        ['admit', 'stopping'],
      ]);
      finishStopping();
      await stopAll;
      await settle();
      expect(await record()).toEqual(expected({ state: 'interrupted', stopAsked: 'daemon_stop', endedAt: T0 }));
      expect(scheduler.calls).toEqual(['admit', 'stopping', 'release']);
      expect([launcher.launched.length, order.includes('verify'), jobs.running()]).toEqual([0, false, false]);
      expect(states()).toEqual([
        [null, 'starting'],
        ['starting', 'interrupted'],
      ]);
    });

    it('arguments that finish though a stop was asked meanwhile are not verified or launched; the job ends cancelled', async () => {
      let began = (): void => undefined;
      const preparing = new Promise<void>((resolve) => (began = resolve));
      let finish = (): void => undefined;
      const done = new Promise<void>((resolve) => (finish = resolve));
      const deaf: JobStart = {
        ...start,
        args: async () => {
          began();
          await done;
          return '{"data": "in/data"}\n';
        },
      };
      const jobs = runner();
      await jobs.start(deaf);
      await preparing;
      expect(jobs.cancel(ID)).toBe(true);
      finish();
      await settle();
      expect(await record()).toEqual(expected({ state: 'cancelled', stopAsked: 'cancel', endedAt: T0 }));
      expect([launcher.launched.length, order.includes('verify'), scheduler.calls]).toEqual([
        0,
        false,
        ['admit', 'stopping', 'release'],
      ]);
      // The evening review's R1-DEPTH-001: the states it passed through, and no error, the stop being the only cause.
      expect(states()).toEqual([
        [null, 'starting'],
        ['starting', 'cancelled'],
      ]);
      expect(logger.events('error')).toEqual([]);
    });

    it.skipIf(skipOffMacOS('noFollowAny'))(
      "a link planted in in/ met as a cancel arrives is still logged job.folder_refused; the job ends cancelled (the evening review's R1-RELIABILITY-001)",
      async () => {
        const input = 'aaaaaaaaaaaaaaaa';
        await new JobStore({ home, logger: new RecordingLogger() }).write(
          expected({
            id: input,
            state: 'succeeded',
            endedAt: T0,
            result: {},
            outputs: [{ path: 'adapter.bin', size: 3, sha256: sha256('ADA') }],
          }),
        );
        await mkdir(join(home, 'jobs', 'training', input, 'out'));
        await writeFile(join(home, 'jobs', 'training', input, 'out', 'adapter.bin'), 'ADA');
        const outside = await mkdtemp(join(tmpdir(), 'asha-runner-outside-'));
        const ref: { jobs?: JobRunner } = {};
        // The cancel arrives as the copy begins, and the copy then meets the link in in/: the link is what it reports.
        const copy: typeof copyIntoJob = async (folders, name, sealed, files, signal, owner) => {
          await symlink(outside, join(folders.in, name));
          expect(ref.jobs?.cancel(ID)).toBe(true);
          return copyIntoJob(folders, name, sealed, files, signal, owner);
        };
        const jobs = runner();
        ref.jobs = jobs;
        const service = new JobService({ runner: jobs, store: new JobStore({ home, logger }), copy });
        const prepared: PreparedJob = {
          start,
          jobArguments: [{ name: 'base', id: input, command: 'train' }],
          fill: () => Promise.resolve({}),
        };
        expect(await service.start(prepared)).toEqual({ status: 200, body: { ok: true, job: ID, state: 'starting' } });
        await settle();
        const folders = new JobStore({ home, logger }).folders('model_training', 'train', ID);
        const linked = join(await realpath(folders.in), 'base');
        expect(await record()).toEqual(expected({ state: 'cancelled', stopAsked: 'cancel', endedAt: T0 }));
        expect(logger.entries.filter((e) => e.level === 'error').map((e) => [e.event, e.fields])).toEqual([
          [
            'job.folder_refused',
            {
              job: ID,
              path: linked,
              error: `${linked} is reached through a link: a job's folder is never followed through a link (R18)`,
            },
          ],
        ]);
        expect([launcher.launched.length, order.includes('verify'), scheduler.calls, await readdir(outside)]).toEqual([
          0,
          false,
          ['admit', 'stopping', 'release'],
          [],
        ]);
        await rm(outside, { recursive: true, force: true });
      },
    );

    it("a failure that is not the stop's own, under a stop, is logged job.start_failed; the job ends cancelled (R1-RELIABILITY-001)", async () => {
      const full = new Error('ENOSPC: no space left on device, write');
      const ref: { jobs?: JobRunner } = {};
      const failing: JobStart = {
        ...start,
        args: () => {
          expect(ref.jobs?.cancel(ID)).toBe(true);
          return Promise.reject(full);
        },
      };
      const jobs = runner();
      ref.jobs = jobs;
      expect(await jobs.start(failing)).toEqual({ ok: true, job: ID, state: 'starting' });
      await settle();
      expect(await record()).toEqual(expected({ state: 'cancelled', stopAsked: 'cancel', endedAt: T0 }));
      expect(logger.entries.filter((e) => e.level === 'error').map((e) => [e.event, e.fields])).toEqual([
        ['job.start_failed', { job: ID, module: 'model_training', command: 'train', error: full }],
      ]);
      expect(states()).toEqual([
        [null, 'starting'],
        ['starting', 'cancelled'],
      ]);
    });

    it("the daemon's stop during the bundle check ends the job interrupted at once, within R26's 15,000 ms; a late failure of the check is logged (the evening review's R1-RELIABILITY-002)", async () => {
      let began = (): void => undefined;
      const verifying = new Promise<void>((resolve) => (began = resolve));
      const check: { fail?: (error: Error) => void } = {};
      // codesign's four calls take up to 40,000 ms and never see the stop.
      const jobs = runner({
        verify: () => {
          order.push('verify');
          began();
          return new Promise<void>((_resolve, reject) => (check.fail = reject));
        },
      });
      expect(await jobs.start(start)).toEqual({ ok: true, job: ID, state: 'starting' });
      await verifying;
      let allStopped = false;
      const stopAll = jobs.stopAll().then(() => {
        allStopped = true;
      });
      await settle(false);
      expect(allStopped).toBe(true);
      await stopAll;
      expect(await record()).toEqual(expected({ state: 'interrupted', stopAsked: 'daemon_stop', endedAt: T0 }));
      expect([launcher.launched.length, scheduler.calls, jobs.running()]).toEqual([
        0,
        ['admit', 'stopping', 'release'],
        false,
      ]);
      expect(logger.events('error')).toEqual([]);
      // The check it no longer waits for fails 40,000 ms later: logged, never dropped, and the job is not changed.
      const late = new Error('the bundle /models/python-abc/Python-k.app does not verify: codesign exited 1');
      await vi.advanceTimersByTimeAsync(40_000);
      check.fail?.(late);
      await settle();
      expect(logger.entries.filter((e) => e.level === 'error').map((e) => [e.event, e.fields])).toEqual([
        ['job.start_failed', { job: ID, module: 'model_training', command: 'train', error: late }],
      ]);
      expect((await record()).state).toBe('interrupted');
    });

    it("a cancel during the read set's unpack aborts the fill: the fill is given the stop's signal (R1-RELIABILITY-002)", async () => {
      const seen: string[] = [];
      const jobs = runner();
      const service = new JobService({ runner: jobs, store: new JobStore({ home, logger }) });
      const prepared: PreparedJob = {
        start,
        jobArguments: [],
        fill: (_folders, signal) => {
          expect(jobs.cancel(ID)).toBe(true);
          seen.push(`aborted ${String(signal.aborted)}: ${(signal.reason as Error).message}`);
          return Promise.reject(signal.reason as Error);
        },
      };
      expect(await service.start(prepared)).toEqual({ status: 200, body: { ok: true, job: ID, state: 'starting' } });
      await settle();
      expect(seen).toEqual([`aborted true: job ${ID} was stopped (cancel) while it was being prepared`]);
      expect(await record()).toEqual(expected({ state: 'cancelled', stopAsked: 'cancel', endedAt: T0 }));
      expect(logger.events('error')).toEqual([]);
    });
  });

  it("start: a canary token given as an argument's value is in args.json and in no record and no log line (A14)", async () => {
    const canary = 'CANARY-7f3e9a2b5c1d';
    const jobs = runner();
    const given: JobStart = {
      ...start,
      args: () => Promise.resolve(`${JSON.stringify({ data: 'in/data', note: canary })}\n`),
      argumentsSha256: sha256(`{"note":"${canary}"}`),
      argumentsJson: `{"note":"${canary}"}`,
    };
    expect(await jobs.start(given)).toEqual({ ok: true, job: ID, state: 'starting' });
    await until(async () => (await record()).state === 'running');
    const dir = join(home, 'python-work', 'model_training', 'train', 'jobs', ID);
    expect(await readFile(join(dir, 'args.json'), 'utf8')).toBe(`{"data":"in/data","note":"${canary}"}\n`);
    expect(await record()).toEqual(expected({ ...running(), argumentsSha256: sha256(`{"note":"${canary}"}`) }));
    expect(await readFile(join(home, 'jobs', 'training', ID, 'job.json'), 'utf8')).not.toContain(canary);
    expect(JSON.stringify(logger.entries)).not.toContain(canary);
    const line = (from: JobState | null, to: JobState) => ({
      level: 'info',
      event: 'job.state',
      fields: { job: ID, channel: 'training', module: 'model_training', command: 'train', attempt: 1, from, to },
    });
    expect(logger.entries).toEqual([line(null, 'starting'), line('starting', 'running')]);
  });

  it("start: a job argument's copy is a byte copy through descriptors, never copyFile, cp or a clone (R15, Answered 13)", async () => {
    const input = 'aaaaaaaaaaaaaaaa';
    const store = new JobStore({ home, logger });
    await store.write({
      ...expected({}),
      id: input,
      state: 'succeeded',
      endedAt: T0,
      result: {},
      outputs: [{ path: 'w/adapter.bin', size: 3, sha256: sha256('ADA') }],
    });
    await mkdir(join(home, 'jobs', 'training', input, 'out', 'w'), { recursive: true });
    await writeFile(join(home, 'jobs', 'training', input, 'out', 'w', 'adapter.bin'), 'ADA');
    const jobs = runner();
    const service = new JobService({ runner: jobs, store });
    clones.calls.length = 0;
    const prepared: PreparedJob = {
      start,
      jobArguments: [{ name: 'base', id: input, command: 'train' }],
      fill: () => Promise.resolve({}),
    };
    expect(await service.start(prepared)).toEqual({ status: 200, body: { ok: true, job: ID, state: 'starting' } });
    await until(async () => (await record()).state === 'running');
    const folders = store.folders('model_training', 'train', ID);
    expect(await readFile(join(folders.in, 'base', 'w', 'adapter.bin'), 'utf8')).toBe('ADA');
    expect(clones.calls).toEqual([]);
  });

  it('start: a record that cannot be written refuses job_unwritable and releases the holder', async () => {
    await writeFile(join(home, 'jobs'), 'not a folder');
    const answer = await runner().start(start);
    expect(answer).toEqual({
      ok: false,
      reason: 'job_unwritable',
      detail: `job ${ID}'s record ${join(home, 'jobs', 'training', ID, 'job.json')} could not be written`,
    });
    expect(scheduler.calls).toEqual(['admit', 'release']);
    expect(launcher.launched).toEqual([]);
    expect(logger.events('error')).toEqual(['job.record_unwritable']);
  });

  it('states: a bundle that does not verify ends the job failed, launching nothing', async () => {
    const jobs = runner({ verify: () => Promise.reject(new Error('the signature is not valid')) });
    expect(await jobs.start(start)).toEqual({ ok: true, job: ID, state: 'starting' });
    await settle();
    expect(launcher.launched).toEqual([]);
    expect(await record()).toEqual(
      expected({
        state: 'failed',
        endedAt: T0,
        failure: {
          exitCode: null,
          signal: null,
          reason: 'the job could not start: the signature is not valid',
          stderrTail: '',
        },
      }),
    );
    expect(scheduler.calls).toEqual(['admit', 'release']);
    expect(jobs.running()).toBe(false);
  });

  it("states: arguments that cannot be made (R15's copy, the read set) end the job failed, verifying and launching nothing", async () => {
    const jobs = runner();
    const refused = { ...start, args: () => Promise.reject(new Error('argument data: job aaaa… is gone')) };
    expect(await jobs.start(refused)).toEqual({ ok: true, job: ID, state: 'starting' });
    await settle();
    expect([launcher.launched, order.includes('verify')]).toEqual([[], false]);
    expect((await record()).failure).toEqual({
      exitCode: null,
      signal: null,
      reason: 'the job could not start: argument data: job aaaa… is gone',
      stderrTail: '',
    });
    expect(scheduler.calls).toEqual(['admit', 'release']);
  });

  it('states: no pid line after 60,000 fake ms ends the job failed and kills it', async () => {
    launcher.namesPid = false;
    const jobs = runner();
    await jobs.start(start);
    await settle();
    await vi.advanceTimersByTimeAsync(59_999);
    expect((await record()).state).toBe('starting');
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(proc().signals).toEqual(['SIGKILL']);
    expect(await record()).toEqual(
      expected({
        state: 'failed',
        endedAt: T0,
        failure: { exitCode: null, signal: null, reason: 'no pid was named in 60000 ms', stderrTail: '' },
      }),
    );
    expect(scheduler.calls).toEqual(['admit']);
    proc().exit(null, 'SIGKILL');
    await settle();
    expect(scheduler.calls).toEqual(['admit', 'release']);
  });

  it('states: a process that exits before its pid is named ends failed', async () => {
    launcher.namesPid = false;
    await runner().start(start);
    await settle();
    proc().exit(1);
    await settle();
    expect(await record()).toEqual(
      expected({
        state: 'failed',
        endedAt: T0,
        failure: { exitCode: 1, signal: null, reason: 'the process exited before its pid was named', stderrTail: '' },
      }),
    );
  });

  it('states: at its bound SIGTERM, SIGKILL 10,000 fake ms later, and timed_out though it then exits 0 with a result', async () => {
    await runner().start(start);
    await settle();
    await vi.advanceTimersByTimeAsync(600_000);
    await settle();
    expect(proc().signals).toEqual(['SIGTERM']);
    expect(await record()).toEqual(expected({ ...running(), stopAsked: 'timeout' }));
    expect(scheduler.calls).toEqual(['admit', setProcess(), 'stopping']);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(proc().signals).toEqual(['SIGTERM']);
    await vi.advanceTimersByTimeAsync(1);
    expect(proc().signals).toEqual(['SIGTERM', 'SIGKILL']);
    const dir = join(home, 'python-work', 'model_training', 'train', 'jobs', ID);
    await writeFile(join(dir, 'out', 'result.json'), '{}');
    proc().exit(0);
    await until(async () => (await record()).state !== 'running');
    expect(await record()).toEqual(expected({ ...running(), state: 'timed_out', stopAsked: 'timeout', endedAt: T0 }));
    expect(scheduler.calls).toEqual(['admit', setProcess(), 'stopping', 'release']);
  });

  it('states: a stop whose exit is not seen 5,000 ms after SIGKILL logs job.stop_failed and keeps the holder', async () => {
    const jobs = runner();
    await jobs.start(start);
    await settle();
    jobs.cancel(ID);
    await vi.advanceTimersByTimeAsync(15_000);
    await settle();
    expect(logger.entries.filter((e) => e.event === 'job.stop_failed')).toEqual([
      {
        level: 'error',
        event: 'job.stop_failed',
        fields: { job: ID, pid: jobPid(), error: new Error('its exit was not seen 15000 ms after SIGTERM') },
      },
    ]);
    expect(await record()).toEqual(expected({ ...running(), state: 'cancelled', stopAsked: 'cancel', endedAt: T0 }));
    expect(scheduler.calls).toEqual(['admit', setProcess(), 'stopping']);
  });

  it('stopping: a timed-out job whose process never exits keeps its holder and refuses a resume (R37, A25)', async () => {
    const jobs = runner({
      identify: (pid) =>
        Promise.resolve({ startedAt: STARTED_AT, args: `Python -I -B job.py --job ${ID} ${String(pid)}` }),
    });
    await jobs.start(start);
    await settle();
    // At its bound: SIGTERM, SIGKILL 10,000 ms later, and its exit still not seen 5,000 ms after that.
    await vi.advanceTimersByTimeAsync(600_000 + 15_000);
    await settle();
    expect(proc().signals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(logger.entries.filter((e) => e.event === 'job.stop_failed').map((e) => e.fields['job'])).toEqual([ID]);
    expect(await record()).toEqual(expected({ ...running(), state: 'timed_out', stopAsked: 'timeout', endedAt: T0 }));
    // Kept, stopping and never released, while its process may still hold the memory.
    expect(scheduler.calls).toEqual(['admit', setProcess(), 'stopping']);
    expect(await jobs.resume(start, ID)).toEqual({
      ok: false,
      reason: 'not_resumable',
      detail: `job ${ID}'s attempt 1 is still running as pid ${String(jobPid())}`,
    });
    expect([launcher.launched.length, scheduler.calls]).toEqual([1, ['admit', setProcess(), 'stopping']]);
  });

  it('states: exit 0 without result.json ends failed, naming the file', async () => {
    await runner().start(start);
    await settle();
    proc().exit(0);
    await until(async () => (await record()).state !== 'running');
    const dir = join(home, 'python-work', 'model_training', 'train', 'jobs', ID);
    expect(await record()).toEqual(
      expected({
        ...running(),
        state: 'failed',
        endedAt: T0,
        failure: {
          exitCode: 0,
          signal: null,
          reason: `${join(dir, 'out', 'result.json')} was not written`,
          stderrTail: '',
        },
      }),
    );
  });

  it('states: exit 0 with a result seals the output and ends succeeded, the holder released', async () => {
    await runner().start(start);
    await settle();
    const dir = join(home, 'python-work', 'model_training', 'train', 'jobs', ID);
    await writeFile(join(dir, 'out', 'result.json'), '{"loss": 0.25}');
    proc().exit(0);
    await until(async () => (await record()).state !== 'running');
    expect(await record()).toEqual(
      expected({
        ...running(),
        state: 'succeeded',
        endedAt: T0,
        result: { loss: 0.25 },
        outputs: [{ path: 'result.json', size: 14, sha256: sha256('{"loss": 0.25}') }],
      }),
    );
    expect(await readFile(join(home, 'jobs', 'training', ID, 'out', 'result.json'), 'utf8')).toBe('{"loss": 0.25}');
    expect(logger.entries.filter((e) => e.event === 'job.sealed')).toEqual([
      { level: 'info', event: 'job.sealed', fields: { job: ID, files: 1, bytes: 14, ms: 0 } },
    ]);
    expect(scheduler.calls).toEqual(['admit', setProcess(), 'release']);
  });

  it('seal: the job reads running until its last digest is written, then succeeded with each output (R22, R35, A23)', async () => {
    const digested: string[] = [];
    let finish!: () => void;
    const last = new Promise<void>((resolve) => (finish = resolve));
    await runner({
      digest: async (path) => {
        digested.push(path.slice(path.lastIndexOf('/') + 1));
        // The last file's digest waits for the test.
        if (path.endsWith('z.bin')) await last;
        return sha256(await readFile(path, 'utf8'));
      },
    }).start(start);
    await settle();
    const dir = join(home, 'python-work', 'model_training', 'train', 'jobs', ID);
    await writeFile(join(dir, 'out', 'result.json'), '{"loss": 0.25}');
    await writeFile(join(dir, 'out', 'z.bin'), 'zz');
    proc().exit(0);
    await until(() => Promise.resolve(digested.includes('z.bin')));
    await settle();
    // Moved out of the sandbox already, the last digest still out: the record still says running.
    expect([(await record()).state, (await record()).outputs]).toEqual(['running', null]);
    finish();
    await until(async () => (await record()).state !== 'running');
    expect([(await record()).state, (await record()).outputs]).toEqual([
      'succeeded',
      [
        { path: 'result.json', size: 14, sha256: sha256('{"loss": 0.25}') },
        { path: 'z.bin', size: 2, sha256: sha256('zz') },
      ],
    ]);
  });

  it('states: a stderr of 9,000 bytes is kept as its last 8,192, redacted', async () => {
    await runner().start(start);
    await settle();
    proc().emit('SECRET'.padEnd(4_499, 'a'));
    proc().emit('b'.repeat(4_499));
    proc().exit(1);
    await settle();
    const tail = (await record()).failure?.stderrTail ?? '';
    expect(Buffer.byteLength(tail)).toBe(8_192);
    expect(tail.endsWith(`${'b'.repeat(4_499)}\n`)).toBe(true);
    expect((await record()).failure?.reason).toBe('exited with code 1, signal null');
  });

  it('states: the log stops at its bound with the cut line', async () => {
    const jobs = runner({ logBytes: 100 });
    await jobs.start(start);
    await settle();
    proc().emit('x'.repeat(59));
    proc().emit('y'.repeat(59));
    proc().emit('z');
    proc().exit(1);
    await settle();
    // Ended only once its log is closed (R23); settle() counts record writes, not the log's.
    await jobs.wait('training', ID, 240_000);
    expect(await readFile(join(home, 'logs', `job-${ID}.log`), 'utf8')).toBe(
      `${'x'.repeat(59)}\n[the log was cut at 100 bytes]\n`,
    );
    expect((await stat(join(home, 'logs', `job-${ID}.log`))).mode & 0o777).toBe(0o600);
  });

  it('states: with no bound given the log is cut at 64 MiB, its 67,108,864th byte the last written (R23, A15)', async () => {
    const jobs = runner();
    await jobs.start(start);
    await settle();
    // 64 lines of exactly 1 MiB with their newline fill the bound; one more byte is over it.
    const mib = 'm'.repeat(1_048_575);
    for (let i = 0; i < 64; i += 1) proc().emit(mib);
    proc().emit('z');
    proc().emit('after the cut');
    proc().exit(1);
    await settle();
    const file = join(home, 'logs', `job-${ID}.log`);
    const cut = '[the log was cut at 67108864 bytes]\n';
    // Ended only once its log is closed (R23): settle() counts record writes, not the log's, and check:quick read
    // this log at 0 bytes under load (2026-11-27) before the runner waited for it.
    await jobs.wait('training', ID, 240_000);
    expect((await stat(file)).size).toBe(67_108_864 + cut.length);
    const text = await readFile(file, 'utf8');
    expect(text.slice(-(cut.length + 2))).toBe(`m\n${cut}`);
  }, 20_000);

  it('states: a job is ended only once its log is closed: wait() answers after the close, not at the exit (R23)', async () => {
    const jobs = runner();
    await jobs.start(start);
    await settle();
    proc().emit('train server: step 1/150');
    await settle();
    expect(logsClosed).toBe(0);
    proc().exit(1);
    await jobs.wait('training', ID, 240_000);
    expect([logsClosed, jobs.running()]).toEqual([1, false]);
  });

  it('states: a step line updates progress at most once a second', async () => {
    await runner().start(start);
    await settle();
    proc().emit('train server: step 1/150');
    await settle();
    proc().emit('train server: step 2/150');
    await settle();
    expect((await record()).progress).toEqual({ step: 1, of: 150, at: '2026-11-26T10:00:00.000Z' });
    clock += 1_000;
    proc().emit('train server: step 3/150');
    await settle();
    expect((await record()).progress).toEqual({ step: 3, of: 150, at: '2026-11-26T10:00:01.000Z' });
  });

  it('states: a watcher sees each change of the record, its progress and its end, until it stops watching (console-live-fields R4)', async () => {
    const jobs = runner();
    const seen: [string, unknown][] = [];
    const unwatch = jobs.observe((record) => seen.push([record.state, record.progress]));
    const failing = jobs.observe(() => {
      throw new Error('a watcher that fails');
    });
    await jobs.start(start);
    await settle();
    proc().emit('train server: step 1/150');
    await settle();
    failing();
    proc().exit(0);
    await jobs.wait('training', ID, 240_000);
    unwatch();
    proc().emit('train server: step 2/150');
    await settle();
    const progress = { step: 1, of: 150, at: '2026-11-26T10:00:00.000Z' };
    // Ended `failed`: its exit sealed no output this fake can read. Nothing after the unwatch is seen.
    expect(seen).toEqual([
      ['starting', null],
      ['running', null],
      ['running', progress],
      ['failed', progress],
    ]);
    // The failing watcher, told of three changes before it stopped watching, each logged with its job.
    expect(
      logger.entries
        .filter((each) => each.event === 'job.watcher_failed')
        .map((each) => [each.level, each.fields['job']]),
    ).toEqual([
      ['error', ID],
      ['error', ID],
      ['error', ID],
    ]);
  });

  it('states: a record write that fails while it runs stops it, ends it failed, record_unwritable', async () => {
    const jobs = runner();
    await jobs.start(start);
    await settle();
    await chmod(join(home, 'jobs', 'training', ID), 0o500);
    proc().emit('train server: step 1/150');
    await settle();
    await chmod(join(home, 'jobs', 'training', ID), 0o700);
    expect(logger.events('error')).toEqual(['job.record_unwritable']);
    expect(proc().signals).toEqual(['SIGTERM']);
    proc().exit(null, 'SIGTERM');
    await settle();
    // Ended only once its log is closed (R23); settle() counts record writes, not the log's.
    await jobs.wait('training', ID, 240_000);
    expect(states().at(-1)).toEqual(['running', 'failed']);
    // The disk still says running; the daemon keeps the end in memory until it stops (R18).
    expect(await record()).toEqual(expected(running()));
    expect(jobs.recordOf(ID)).toEqual(
      expected({
        ...running(),
        state: 'failed',
        stopAsked: 'record_unwritable',
        endedAt: T0,
        progress: { step: 1, of: 150, at: T0 },
        failure: {
          exitCode: null,
          signal: 'SIGTERM',
          reason: 'stopped: record_unwritable',
          stderrTail: 'train server: step 1/150\n',
        },
      }),
    );
    expect(jobs.running()).toBe(false);
  });

  it('states: a job that ended with its record written is not held in memory', async () => {
    const jobs = runner();
    await jobs.start(start);
    await settle();
    expect(jobs.recordOf(ID)).toEqual(expected(running()));
    proc().exit(1);
    await settle();
    expect(jobs.recordOf(ID)).toBeUndefined();
    expect(jobs.recordOf('0000000000000000')).toBeUndefined();
  });

  it('states: a pid whose start time cannot be read stops the job, logged job.stop_failed, and it ends failed', async () => {
    const failure = new Error('ps -o lstart= -p 40001: exited 1');
    const jobs = runner({ startedAtOf: () => Promise.reject(failure) });
    await jobs.start(start);
    await settle();
    expect(proc().signals).toEqual(['SIGTERM']);
    expect(logger.entries.filter((e) => e.event === 'job.stop_failed')).toEqual([
      { level: 'error', event: 'job.stop_failed', fields: { job: ID, pid: jobPid(), error: failure } },
    ]);
    proc().exit(null, 'SIGTERM');
    await settle();
    expect(await record()).toEqual(
      expected({
        state: 'failed',
        stopAsked: 'record_unwritable',
        endedAt: T0,
        failure: { exitCode: null, signal: 'SIGTERM', reason: 'stopped: record_unwritable', stderrTail: '' },
      }),
    );
    expect(scheduler.calls).toEqual(['admit', 'stopping', 'release']);
  });

  it('states: a log that cannot be written stops the job and ends it failed, log_unwritable, the error its reason', async () => {
    await chmod(join(home, 'logs'), 0o500);
    const jobs = runner();
    await jobs.start(start);
    await settle();
    proc().emit('train server: loading');
    const file = join(home, 'logs', `job-${ID}.log`);
    await until(async () => (await record()).stopAsked !== null);
    await chmod(join(home, 'logs'), 0o700);
    expect(proc().signals).toEqual(['SIGTERM']);
    proc().exit(null, 'SIGTERM');
    await until(async () => (await record()).state !== 'running');
    expect(logger.entries.filter((e) => e.event === 'job.log_unwritable')).toEqual([
      {
        level: 'error',
        event: 'job.log_unwritable',
        fields: {
          job: ID,
          file,
          error: expect.objectContaining({
            code: 'EACCES',
            message: `EACCES: permission denied, open '${file}'`,
          }) as unknown,
        },
      },
    ]);
    const reason = 'stopped: log_unwritable';
    expect(await record()).toEqual(
      expected({
        ...running(),
        state: 'failed',
        stopAsked: 'log_unwritable',
        endedAt: T0,
        failure: { exitCode: null, signal: 'SIGTERM', reason, stderrTail: 'train server: loading\n' },
      }),
    );
    expect(logger.entries.filter((e) => e.event === 'job.state' && e.fields['to'] === 'failed')).toEqual([
      {
        level: 'warn',
        event: 'job.state',
        fields: {
          job: ID,
          channel: 'training',
          module: 'model_training',
          command: 'train',
          attempt: 1,
          from: 'running',
          to: 'failed',
          exitCode: null,
          signal: 'SIGTERM',
          reason,
          accountingGiB: undefined,
          measuredGiB: undefined,
          floorGiB: undefined,
          foreign: undefined,
        },
      },
    ]);
    expect(scheduler.calls).toEqual(['admit', setProcess(), 'stopping', 'release']);
    expect(jobs.running()).toBe(false);
  });

  it("states: the daemon's stop during the sealing ends the job interrupted at once, signalling nothing", async () => {
    const digests: string[] = [];
    const jobs = runner({
      digest: (path) => {
        digests.push(path);
        return new Promise<string>(() => undefined);
      },
    });
    await jobs.start(start);
    await settle();
    const dir = join(home, 'python-work', 'model_training', 'train', 'jobs', ID);
    await writeFile(join(dir, 'out', 'result.json'), '{}');
    proc().exit(0);
    await until(() => Promise.resolve(digests.length === 1));
    let stopped = false;
    const stopping = jobs.stopAll().then(() => (stopped = true));
    await until(() => Promise.resolve(stopped));
    await stopping;
    expect(await record()).toEqual(
      expected({ ...running(), state: 'interrupted', stopAsked: 'daemon_stop', endedAt: T0 }),
    );
    expect(proc().signals).toEqual([]);
    expect(scheduler.calls).toEqual(['admit', setProcess(), 'release']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('states: a cancel asked after the exit was seen changes nothing: the exit is read and sealed (R19)', async () => {
    let digested: ((sha: string) => void) | undefined;
    const jobs = runner({ digest: () => new Promise<string>((resolve) => (digested = resolve)) });
    await jobs.start(start);
    await settle();
    const dir = join(home, 'python-work', 'model_training', 'train', 'jobs', ID);
    await writeFile(join(dir, 'out', 'result.json'), '{}');
    proc().exit(0);
    await until(() => Promise.resolve(digested !== undefined));
    expect(jobs.cancel(ID)).toBe(true);
    digested?.('d'.repeat(64));
    await until(async () => (await record()).state !== 'running');
    expect(await record()).toEqual(
      expected({
        ...running(),
        state: 'succeeded',
        endedAt: T0,
        result: {},
        outputs: [{ path: 'result.json', size: 2, sha256: 'd'.repeat(64) }],
      }),
    );
    expect(proc().signals).toEqual([]);
    expect(scheduler.calls).toEqual(['admit', setProcess(), 'release']);
  });

  it('cancel of a succeeded job changes nothing: its record, its process and its holder are as they were (R25, A17)', async () => {
    const jobs = runner();
    await jobs.start(start);
    await settle();
    await writeFile(join(home, 'python-work', 'model_training', 'train', 'jobs', ID, 'out', 'result.json'), '{}');
    proc().exit(0);
    await until(async () => (await record()).state !== 'running');
    const succeeded = expected({
      ...running(),
      state: 'succeeded',
      endedAt: T0,
      result: {},
      outputs: [{ path: 'result.json', size: 2, sha256: sha256('{}') }],
    });
    expect(await record()).toEqual(succeeded);
    const calls = [...scheduler.calls];
    expect(jobs.cancel(ID)).toBe(false);
    await settle();
    expect(await record()).toEqual(succeeded);
    expect(proc().signals).toEqual([]);
    expect(scheduler.calls).toEqual(calls);
    expect(logger.entries.filter((e) => e.event === 'job.state').map((e) => e.fields['to'])).toEqual([
      'starting',
      'running',
      'succeeded',
    ]);
  });

  it("cancel ends a running job cancelled; the daemon's stop ends one interrupted; neither once ended", async () => {
    const jobs = runner();
    await jobs.start(start);
    await settle();
    expect(jobs.cancel(ID)).toBe(true);
    proc().exit(null, 'SIGTERM');
    await settle();
    expect(await record()).toEqual(expected({ ...running(), state: 'cancelled', stopAsked: 'cancel', endedAt: T0 }));
    expect(jobs.cancel(ID)).toBe(false);
    expect(jobs.running()).toBe(false);
    expect(await record()).toEqual(expected({ ...running(), state: 'cancelled', stopAsked: 'cancel', endedAt: T0 }));
    await rm(join(home, 'jobs'), { recursive: true });
    const again = runner();
    await again.start(start);
    await settle();
    const stopping = again.stopAll();
    launcher.launched[1]?.exit(null, 'SIGTERM');
    await stopping;
    const second = (launcher.launched[1]?.pid ?? 0) + 50_000;
    expect(await record()).toEqual(
      expected({ ...running(), pid: second, state: 'interrupted', stopAsked: 'daemon_stop', endedAt: T0 }),
    );
  });

  /** Writes `record` to the home's store as an earlier daemon left it. */
  const leave = async (change: Partial<JobRecord>): Promise<JobRecord> => {
    const left = expected({ daemon: 'd-0', ...change });
    await new JobStore({ home, logger: new RecordingLogger() }).write(left);
    return left;
  };
  const interruptedLeft = {
    pid: 41_234,
    pidStartedAt: STARTED_AT,
    state: 'interrupted',
    stopAsked: 'daemon_stop',
    endedAt: T0,
  } as const;

  it('resume: an interrupted resumable job starts attempt 2 with work/ kept, out/ empty and the partly sealed copy gone', async () => {
    await leave(interruptedLeft);
    const folders = new JobStore({ home, logger }).folders('model_training', 'train', ID);
    await new JobStore({ home, logger }).makeFolders(folders);
    await writeFile(join(folders.work, 'checkpoint-40'), 'ck');
    await writeFile(join(folders.out, 'partial.bin'), 'p');
    // The daemon's stop came during the sealing (R26): a partly sealed copy is left beside the record.
    const sealed = join(home, 'jobs', 'training', ID, 'out');
    await mkdir(sealed);
    await writeFile(join(sealed, 'result.json'), '{"old": true}');
    const jobs = runner();
    expect(await jobs.resume(start, ID)).toEqual({ ok: true, job: ID, state: 'starting' });
    await settle();
    expect(order.slice(0, 7)).toEqual([
      'identify 41234',
      `statfs ${join(home, 'python-work', 'model_training', 'train')}`,
      'admit',
      'record starting',
      `args ${folders.in}`,
      'verify',
      'launch',
    ]);
    expect(scheduler.requests).toEqual([
      { kind: 'job', name: `job ${ID}`, needGiB: 354, gpu: { pack: 'model_training', command: 'train' } },
    ]);
    expect(proc().args.slice(9, 11)).toEqual(['--attempt', '2']);
    expect(await readdir(folders.work)).toEqual(['checkpoint-40']);
    expect(await readdir(folders.out)).toEqual([]);
    await expect(stat(sealed)).rejects.toThrow('ENOENT');
    expect(await record()).toEqual(expected({ ...running(), attempt: 2 }));
    expect(states()).toEqual([
      ['interrupted', 'starting'],
      ['starting', 'running'],
    ]);
    // The new attempt seals as any job does: the old copy's place is free.
    await writeFile(join(folders.out, 'result.json'), '{"loss": 0.2}');
    proc().exit(0);
    await until(async () => (await record()).state !== 'running');
    expect(await record()).toEqual(
      expected({
        ...running(),
        attempt: 2,
        state: 'succeeded',
        endedAt: T0,
        result: { loss: 0.2 },
        outputs: [{ path: 'result.json', size: 13, sha256: sha256('{"loss": 0.2}') }],
      }),
    );
  });

  it('resume: each condition R27 names refuses not_resumable naming it, admitting and launching nothing', async () => {
    const cases: [Partial<JobRecord>, Partial<JobStart>, string][] = [
      [
        { ...interruptedLeft, state: 'succeeded', stopAsked: null },
        {},
        `job ${ID} is succeeded: only a job that did not succeed is resumed`,
      ],
      [
        { pid: 41_234, pidStartedAt: STARTED_AT, state: 'running' },
        {},
        `job ${ID} is running: only a job that has ended is resumed`,
      ],
      [interruptedLeft, { resumable: false }, `job ${ID}'s command train does not declare resumable: true`],
      [
        interruptedLeft,
        { argumentsSha256: 'd'.repeat(64) },
        `job ${ID} was started with other arguments: their sha256 is ${'c'.repeat(64)}, not ${'d'.repeat(64)}`,
      ],
      [{ ...interruptedLeft, attempt: 8 }, {}, `job ${ID} is at attempt 8, the last`],
      [{ ...interruptedLeft, discarded: true }, {}, `job ${ID} is discarded`],
      [{ ...interruptedLeft, command: 'fuse' }, {}, `job ${ID} is model_training/fuse, not model_training/train`],
    ];
    for (const [change, over, detail] of cases) {
      await rm(join(home, 'jobs'), { recursive: true, force: true });
      const left = await leave(change);
      order = [];
      expect(await runner().resume({ ...start, ...over }, ID)).toEqual({ ok: false, reason: 'not_resumable', detail });
      expect(order.filter((o) => !o.startsWith('identify'))).toEqual([]);
      expect(await record()).toEqual(left);
    }
    expect(launcher.launched).toEqual([]);
    expect(scheduler.requests).toEqual([]);
    expect(await runner().resume(start, '0000000000000000')).toEqual({
      ok: false,
      reason: 'not_resumable',
      detail: 'job 0000000000000000 is not a job of channel training',
    });
  });

  it("resume: refused while the previous attempt's pid and start time are still running", async () => {
    await leave(interruptedLeft);
    const jobs = runner({ identify: () => Promise.resolve({ startedAt: STARTED_AT, args: 'Python -I -B job.py' }) });
    expect(await jobs.resume(start, ID)).toEqual({
      ok: false,
      reason: 'not_resumable',
      detail: `job ${ID}'s attempt 1 is still running as pid 41234`,
    });
    // The same pid with another start time is another process: the job resumes.
    const again = runner({ identify: () => Promise.resolve({ startedAt: 'Thu Nov 26 09:00:00 2026', args: 'x' }) });
    expect(await again.resume(start, ID)).toEqual({ ok: true, job: ID, state: 'starting' });
    await settle();
    expect(launcher.launched).toHaveLength(1);
  });

  it('resume: a refused admission leaves the record and its folders as they were', async () => {
    const left = await leave(interruptedLeft);
    const folders = new JobStore({ home, logger }).folders('model_training', 'train', ID);
    await new JobStore({ home, logger }).makeFolders(folders);
    await writeFile(join(folders.out, 'partial.bin'), 'p');
    scheduler.refusal = 'insufficient resources: no';
    expect(await runner().resume(start, ID)).toEqual({
      ok: false,
      reason: 'insufficient_resources',
      detail: 'insufficient resources: no',
    });
    expect(await record()).toEqual(left);
    expect(await readdir(folders.out)).toEqual(['partial.bin']);
  });

  it('resume: two resumes of one job at once, the second refused, one attempt launched, which the daemon stop stops (R1-DESIGN-001)', async () => {
    await leave(interruptedLeft);
    const jobs = runner();
    const [first, second] = await Promise.all([jobs.resume(start, ID), jobs.resume(start, ID)]);
    expect([first, second]).toEqual([
      { ok: true, job: ID, state: 'starting' },
      { ok: false, reason: 'not_resumable', detail: `job ${ID} is being resumed already` },
    ]);
    await settle();
    expect([launcher.launched.length, scheduler.requests.length]).toEqual([1, 1]);
    // Answered, it is a running job: a third resume is refused by its state, as R27 says.
    expect(await jobs.resume(start, ID)).toEqual({
      ok: false,
      reason: 'not_resumable',
      detail: `job ${ID} is running: only a job that has ended is resumed`,
    });
    const stopped = jobs.stopAll();
    await settle();
    expect(proc().signals).toEqual(['SIGTERM']);
    proc().exit(null, 'SIGTERM');
    await stopped;
    expect((await record()).state).toBe('interrupted');
    expect(scheduler.calls.filter((c) => c === 'release')).toEqual(['release']);
  });

  it('resume: in/ is emptied before the arguments are made again, work/ kept (R1-SEMANTIC-001)', async () => {
    await leave(interruptedLeft);
    const folders = new JobStore({ home, logger }).folders('model_training', 'train', ID);
    await new JobStore({ home, logger }).makeFolders(folders);
    await mkdir(join(folders.in, 'channel'));
    await writeFile(join(folders.in, 'channel', 'data.jsonl'), '{}');
    await writeFile(join(folders.work, 'checkpoint-40'), 'ck');
    const seen: string[][] = [];
    const jobs = runner();
    const resumed = {
      ...start,
      args: async (f: JobFolders) => {
        seen.push(await readdir(f.in));
        return '{}\n';
      },
    };
    expect(await jobs.resume(resumed, ID)).toEqual({ ok: true, job: ID, state: 'starting' });
    await settle();
    expect([seen, await readdir(folders.work), launcher.launched.length]).toEqual([[[]], ['checkpoint-40'], 1]);
  });

  it("resume with real arguments: a read path and a job argument's copy made again for attempt 2 (R1-SEMANTIC-001)", async () => {
    // A succeeded train job whose sealed output the new job is given (R15).
    const input = 'aaaaaaaaaaaaaaaa';
    await leave({
      id: input,
      state: 'succeeded',
      endedAt: T0,
      result: {},
      outputs: [{ path: 'adapter.bin', size: 3, sha256: sha256('ADA') }],
    });
    await mkdir(join(home, 'jobs', 'training', input, 'out'));
    await writeFile(join(home, 'jobs', 'training', input, 'out', 'adapter.bin'), 'ADA');
    const jobs = runner();
    const service = new JobService({ runner: jobs, store: new JobStore({ home, logger }) });
    // The read set's fill creates each file O_EXCL, as PluginRunner's unpack does.
    const fill = async (f: JobFolders) => {
      await mkdir(join(f.in, 'channel'));
      await writeFile(join(f.in, 'channel', 'data.jsonl'), '{"x": 1}', { flag: 'wx' });
      return { data: join(f.in, 'channel', 'data.jsonl') };
    };
    const prepared = {
      start: { ...start, command: 'train' },
      jobArguments: [{ name: 'base', id: input, command: 'train' }],
      fill,
    };
    expect(await service.start(prepared)).toEqual({ status: 200, body: { ok: true, job: ID, state: 'starting' } });
    await settle();
    jobs.cancel(ID);
    proc().exit(null, 'SIGTERM');
    await until(async () => (await record()).state === 'cancelled');
    expect(await service.start({ ...prepared, resume: ID })).toEqual({
      status: 200,
      body: { ok: true, job: ID, state: 'starting' },
    });
    await settle();
    expect((await record()).failure).toBeNull();
    expect([(await record()).attempt, (await record()).state, launcher.launched.length]).toEqual([2, 'running', 2]);
    const folders = new JobStore({ home, logger }).folders('model_training', 'train', ID);
    expect(JSON.parse(await readFile(join(folders.dir, 'args.json'), 'utf8'))).toEqual({
      data: join(folders.in, 'channel', 'data.jsonl'),
      base: join(folders.in, 'base'),
    });
    expect(await readFile(join(folders.in, 'base', 'adapter.bin'), 'utf8')).toBe('ADA');
  });

  /** A folder outside the job's, holding a file, which no daemon operation on the job's folder may touch. */
  const outsideFolder = async (): Promise<string> => {
    const outside = join(home, 'outside');
    await mkdir(join(outside, 'out'), { recursive: true });
    await writeFile(join(outside, 'out', 'thesis.docx'), 'mine');
    return outside;
  };
  const untouched = async (outside: string): Promise<unknown> => [
    await readdir(outside),
    await readdir(join(outside, 'out')),
    await readFile(join(outside, 'out', 'thesis.docx'), 'utf8'),
  ];
  const refusedLine = (path: string, why: string) => ({
    level: 'error',
    event: 'job.folder_refused',
    fields: { job: ID, path, error: `${path} ${why}: a job's folder is never followed through a link (R18)` },
  });
  const realJobDir = async (): Promise<string> =>
    join(await realpath(home), 'python-work', 'model_training', 'train', 'jobs', ID);

  it.skipIf(skipOffMacOS('noFollowAny'))(
    'links: a job folder swapped for a link to an outside folder is refused at the resume, logged, the outside folder untouched (R1-SECURITY-001)',
    async () => {
      await leave(interruptedLeft);
      const outside = await outsideFolder();
      const jobsDir = join(home, 'python-work', 'model_training', 'train', 'jobs');
      await mkdir(jobsDir, { recursive: true });
      await symlink(outside, join(jobsDir, ID));
      expect(await runner().resume(start, ID)).toEqual({ ok: true, job: ID, state: 'starting' });
      await settle();
      const dir = await realJobDir();
      expect((await record()).state).toBe('failed');
      expect((await record()).failure?.reason).toBe(
        `the job could not start: ${dir} is reached through a link: a job's folder is never followed through a link (R18)`,
      );
      expect(logger.entries.filter((e) => e.event === 'job.folder_refused')).toEqual([
        refusedLine(dir, 'is reached through a link'),
      ]);
      expect(await untouched(outside)).toEqual([['out'], ['thesis.docx'], 'mine']);
      expect(launcher.launched).toEqual([]);
    },
  );

  it.skipIf(skipOffMacOS('noFollowAny'))(
    'links: an out/ swapped for a link is refused at the resume, logged, the folder it names untouched (R1-SECURITY-001)',
    async () => {
      await leave(interruptedLeft);
      const outside = await outsideFolder();
      const folders = new JobStore({ home, logger }).folders('model_training', 'train', ID);
      await new JobStore({ home, logger }).makeFolders(folders);
      await rm(folders.out, { recursive: true });
      await symlink(join(outside, 'out'), folders.out);
      expect(await runner().resume(start, ID)).toEqual({ ok: true, job: ID, state: 'starting' });
      await settle();
      const out = join(await realJobDir(), 'out');
      expect((await record()).state).toBe('failed');
      expect(logger.entries.filter((e) => e.event === 'job.folder_refused')).toEqual([
        refusedLine(out, 'is reached through a link'),
      ]);
      expect(await untouched(outside)).toEqual([['out'], ['thesis.docx'], 'mine']);
      expect(launcher.launched).toEqual([]);
    },
  );

  it('links: a link inside out/ is removed as itself at the resume, never followed; the folder it names untouched', async () => {
    await leave(interruptedLeft);
    const outside = await outsideFolder();
    const folders = new JobStore({ home, logger }).folders('model_training', 'train', ID);
    await new JobStore({ home, logger }).makeFolders(folders);
    await mkdir(join(folders.out, 'sub'));
    await symlink(join(outside, 'out'), join(folders.out, 'sub', 'linked'));
    await symlink(join(outside, 'out', 'thesis.docx'), join(folders.out, 'file-link'));
    expect(await runner().resume(start, ID)).toEqual({ ok: true, job: ID, state: 'starting' });
    await settle();
    expect([(await record()).state, await readdir(folders.out)]).toEqual(['running', []]);
    expect(await untouched(outside)).toEqual([['out'], ['thesis.docx'], 'mine']);
  });

  it.skipIf(skipOffMacOS('noFollowAny'))(
    'links: a discard of a job whose folder was swapped for a link is refused, logged, the outside folder untouched',
    async () => {
      await leave(interruptedLeft);
      const outside = await outsideFolder();
      const jobsDir = join(home, 'python-work', 'model_training', 'train', 'jobs');
      await mkdir(jobsDir, { recursive: true });
      await symlink(outside, join(jobsDir, ID));
      const dir = await realJobDir();
      expect(await runner().discard('training', ID)).toEqual({
        ok: false,
        reason: 'invalid_arguments',
        detail: `${dir} is reached through a link: a job's folder is never followed through a link (R18)`,
      });
      expect(logger.entries.filter((e) => e.event === 'job.folder_refused')).toEqual([
        refusedLine(dir, 'is reached through a link'),
      ]);
      expect(await untouched(outside)).toEqual([['out'], ['thesis.docx'], 'mine']);
      expect((await record()).discarded).toBe(false);
    },
  );

  it("start: one still being admitted when the daemon's stop begins is refused stopping, its holder released, nothing launched", async () => {
    let grant: (() => void) | undefined;
    const jobs = runner({
      scheduler: {
        admit: async (r) => {
          await new Promise<void>((resolve) => (grant = resolve));
          return scheduler.admit(r);
        },
        freeBeside: () => scheduler.freeBeside(),
      },
    });
    const starting = jobs.start(start);
    await vi.waitFor(() => {
      expect(grant).toBeDefined();
    });
    await jobs.stopAll();
    present(grant, 'the admission')();
    expect(await starting).toEqual({
      ok: false,
      reason: 'stopping',
      detail: `job ${ID} was not started: the daemon is stopping`,
    });
    expect([launcher.launched, scheduler.calls]).toEqual([[], ['admit', 'release']]);
    await expect(stat(join(home, 'jobs', 'training', ID, 'job.json'))).rejects.toThrow('ENOENT');
  });

  /** R24's twelve public fields of `r`, in its order. */
  const publicOf = (r: JobRecord): Record<string, unknown> => ({
    id: r.id,
    module: r.module,
    command: r.command,
    state: r.state,
    attempt: r.attempt,
    progress: r.progress,
    startedAt: r.startedAt,
    endedAt: r.endedAt,
    result: r.result,
    failure: r.failure,
    outputs: r.outputs,
    discarded: r.discarded,
  });

  it('find: a running job and an ended one are answered for their own channel only; an unknown id is undefined', async () => {
    const jobs = runner();
    await jobs.start(start);
    await settle();
    expect(publicJob(present(await jobs.find('training', ID), 'the running job'))).toEqual(
      publicOf(expected(running())),
    );
    expect(Object.keys(publicJob(expected({})))).toEqual(PUBLIC_JOB_FIELDS);
    expect(await jobs.find('other', ID)).toBeUndefined();
    const ended = await leave({ id: 'aaaaaaaaaaaaaaaa', ...interruptedLeft });
    expect(await jobs.find('training', 'aaaaaaaaaaaaaaaa')).toEqual(ended);
    expect(await jobs.find('other', 'aaaaaaaaaaaaaaaa')).toBeUndefined();
    expect(await jobs.find('training', 'bbbbbbbbbbbbbbbb')).toBeUndefined();
    expect(await jobs.find('training', '../../etc')).toBeUndefined();
  });

  it('findAny: a job of any channel by its id, held or on disk; an id no channel holds is undefined', async () => {
    const jobs = runner();
    await jobs.start(start);
    await settle();
    expect(await jobs.findAny(ID)).toEqual(expected(running()));
    const elsewhere = await leave({ id: 'aaaaaaaaaaaaaaaa', channel: 'other', ...interruptedLeft });
    expect(await jobs.findAny('aaaaaaaaaaaaaaaa')).toEqual(elsewhere);
    expect(await jobs.findAny('bbbbbbbbbbbbbbbb')).toBeUndefined();
  });

  it('wait: answers when the job ends, before its bound, and an ended job at once, leaving no timer', async () => {
    const jobs = runner();
    await jobs.start(start);
    await settle();
    let answered: JobRecord | undefined;
    const waiting = jobs.wait('training', ID, 240_000).then((r) => (answered = r));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(answered).toBeUndefined();
    await writeFile(join(home, 'python-work', 'model_training', 'train', 'jobs', ID, 'out', 'result.json'), '{}');
    proc().exit(0);
    await until(async () => (await record()).state !== 'running');
    await waiting;
    expect(answered?.state).toBe('succeeded');
    // Ended: answered at once, no timer left.
    expect((await jobs.wait('training', ID, 240_000))?.state).toBe('succeeded');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('wait: a running job waited on for 240,000 ms is answered running at 240,000 ms, not at 239,999; one that ends is answered with no time passing (R24, A17)', async () => {
    const jobs = runner();
    await jobs.start(start);
    await settle();
    let answered: JobRecord | undefined;
    const waiting = jobs.wait('training', ID, 240_000).then((r) => (answered = r));
    await vi.advanceTimersByTimeAsync(239_999);
    expect(answered).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await waiting;
    expect(answered).toEqual(expected(running()));
    let ended: JobRecord | undefined;
    const second = jobs.wait('training', ID, 240_000).then((r) => (ended = r));
    proc().exit(1);
    await until(async () => (await record()).state !== 'running');
    await second;
    // Answered on the end itself: no fake time advanced since the exit.
    expect([ended, vi.getTimerCount()]).toEqual([
      expected({
        ...running(),
        state: 'failed',
        endedAt: T0,
        failure: { exitCode: 1, signal: null, stderrTail: '', reason: 'exited with code 1, signal null' },
      }),
      0,
    ]);
  });

  it('wait: a running job is answered at its bound, as it is, with its timer cleared; an unknown one at once', async () => {
    const jobs = runner();
    await jobs.start(start);
    await settle();
    let answered: JobRecord | undefined;
    const waiting = jobs.wait('training', ID, 5_000).then((r) => (answered = r));
    await vi.advanceTimersByTimeAsync(4_999);
    expect(answered).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await waiting;
    expect(answered).toEqual(expected(running()));
    expect(await jobs.wait('other', ID, 5_000)).toBeUndefined();
    expect(await jobs.wait('training', 'bbbbbbbbbbbbbbbb', 5_000)).toBeUndefined();
    proc().exit(1);
    await until(async () => (await record()).state !== 'running');
    expect(vi.getTimerCount()).toBe(0);
  });

  describe('collect, discard and reset (R15, R29, R30; A20)', () => {
    /**
     * The pack the job's caller collects through, as the supervisor's jobCaller does (PluginRunner.collectJob): one
     * host environment `train` and its job command `train`, whose `out` is a write path and `base` an earlier job.
     */
    const PACK = parseModuleManifest(
      {
        id: 'model_training',
        kind: 'TeamPack',
        version: '0.1.0',
        licence: { id: 'Apache-2.0', url: 'https://example.com/license', read: '2026-10-25' },
        hosts: [],
        secrets: [],
        cost: { model: 'local' },
        python: [
          {
            id: 'train',
            mode: 'host',
            python: '3.13',
            lock: 'python/train/requirements.lock',
            licences: 'python/train/licences.json',
            memoryGiB: 4,
            serve: { entry: 'python/train/serve.py' },
            job: { entry: 'python/train/job.py' },
          },
        ],
        commands: [
          {
            name: 'train',
            description: 'Trains into the output path.',
            classes: [],
            timeoutMs: 600_000,
            env: 'train',
            prefix: [],
            job: { gpu: true, resumable: true, diskGiB: 100, floorGiB: 24, peakGiB: 330 },
            arguments: {
              out: { type: 'path', mode: 'write', description: 'The output path.' },
              base: { type: 'job', command: 'train', description: 'An earlier run.' },
            },
            required: ['out'],
          },
        ],
        files: {
          'team.json': sha256('{}'),
          'python/train/requirements.lock': sha256('lock'),
          'python/train/licences.json': sha256('[]'),
          'python/train/serve.py': sha256('serve'),
          'python/train/job.py': sha256('job'),
        },
      },
      'module.json',
    );
    const TRAIN = present(PACK.kind === 'TeamPack' ? PACK.commands[0] : undefined, 'the train command');
    /** Each write-back into a file space, by its team space (undefined for the channel's) and its tar's names. */
    let spaceWrites: { readonly space: string | undefined; readonly names: readonly string[] }[];
    let plugins: PluginRunner;
    let work: string;

    beforeEach(async () => {
      // Its realpath: the write-back opens each sealed file following no link at any component (O_NOFOLLOW_ANY), and
      // tmpdir() is a link on macOS, as the host call's tests make theirs (plugins-host.test.ts).
      home = await realpath(home);
      spaceWrites = [];
      work = join(home, 'work');
      await mkdir(work, { recursive: true });
      plugins = new PluginRunner({
        runtime: {
          pluginContainer: () => ({
            create: () => Promise.reject(new Error('a host job creates no container')),
            copyIn: () => Promise.reject(new Error('a host job creates no container')),
            run: () => Promise.reject(new Error('a host job creates no container')),
            copyOut: () => Promise.reject(new Error('a host job creates no container')),
            remove: () => Promise.resolve(undefined),
          }),
        },
        imagePresent: () => Promise.resolve(true),
        pythonServer: { call: () => Promise.reject(new Error('a job is never a host call')) },
        pythonHostEnv: () => Promise.resolve(env),
        installCommand: (id) => `asha --install-module path=modules/${id} --yes`,
        slot: () => Promise.resolve(undefined),
        files: {
          boundsOf: () => DEFAULT_CHANNEL_BOUNDS,
          readForPlugin: () => Promise.reject(new Error('no space read in these tests')),
          writeFromPlugin: async (_channel, _adds, archive, _signal, teamSpace) => {
            const parts: Buffer[] = [];
            for await (const chunk of archive()) parts.push(Buffer.from(chunk));
            spaceWrites.push({ space: teamSpace, names: tarNames(Buffer.concat(parts)) });
            return { ok: true };
          },
        },
        storedSecrets: () => Promise.resolve([]),
        logger,
        ashaHome: home,
        modelsDir: join(home, 'models'),
        checkout: join(home, 'checkout'),
        userHome: home,
        stagingDir: join(home, 'staging'),
        newId: () => 'c'.repeat(32),
        now: () => clock,
        setTimer: (fire, ms) => {
          const timer = setTimeout(fire, ms);
          return () => {
            clearTimeout(timer);
          };
        },
        afterChecks: () => Promise.resolve(),
      });
    });

    /** The plugin request of a member of `spaces` for TRAIN with `args`, as the supervisor builds it. */
    const request = (args: Readonly<Record<string, unknown>>, spaces: readonly string[] = []) => ({
      agent: 'agent-1',
      channel: 'training',
      plugin: { manifest: PACK, dir: join(home, 'checkout', 'modules', 'model_training') },
      command: TRAIN,
      arguments: args,
      roots: [{ name: 'work', host: work, mode: 'read-write' as const }],
      spaces,
      consequential: false,
      abandon: new AbortController().signal,
    });
    /** The job service over `jobs`, and a caller of the training channel, a member of `spaces`, granted TRAIN. */
    const service = (jobs: JobRunner, spaces: readonly string[] = []) => ({
      jobs: new JobService({ runner: jobs, store: new JobStore({ home, logger }) }),
      caller: {
        channel: 'training',
        granted: (m: string, c: string) => m === 'model_training' && c === 'train',
        collect: (record: JobRecord, args: Readonly<Record<string, unknown>>, sealedOut: string) =>
          plugins.collectJob({ ...request(args, spaces), sealedOut, outputs: record.outputs ?? [] }),
      } satisfies JobCaller,
    });
    /** The job's folder, where its process writes. */
    const folder = (id = ID): string => join(home, 'python-work', 'model_training', 'train', 'jobs', id);
    /**
     * Job `id` started with the agent's `args`, its out/ given `files` (each path a size in bytes, or its text), its
     * process exited `code`: on 0 the job is sealed and `succeeded`.
     */
    async function ran(
      jobs: JobRunner,
      args: Readonly<Record<string, unknown>>,
      files: Readonly<Record<string, string | number>>,
      code = 0,
    ): Promise<JobRecord> {
      const argumentsJson = canonicalJson(args);
      await jobs.start({ ...start, argumentsJson, argumentsSha256: sha256(argumentsJson) });
      await settle();
      const launched = present(launcher.launched[launcher.launched.length - 1], 'the job launched');
      for (const [path, content] of Object.entries({ 'result.json': '{}', ...files })) {
        const file = join(folder(), 'out', path);
        await mkdir(join(file, '..'), { recursive: true });
        if (typeof content === 'string') await writeFile(file, content);
        else {
          await writeFile(file, '');
          await truncate(file, content);
        }
      }
      launched.exit(code);
      await until(async () => (await record()).state !== 'running');
      return record();
    }

    it("collect: a succeeded job's write path is written into the channel's space from the sealed output, and a file no write path names is not copied, still sealed", async () => {
      const jobs = runner();
      const { jobs: service_, caller } = service(jobs);
      const done = await ran(
        jobs,
        { out: '/channel/out' },
        {
          'channel/out/r.txt': 'RR',
          'roots/work/adapter/weights.bin': 'WWWW',
        },
      );
      expect([done.state, done.outputs?.map((o) => [o.path, o.size])]).toEqual([
        'succeeded',
        [
          ['channel/out/r.txt', 2],
          ['result.json', 2],
          ['roots/work/adapter/weights.bin', 4],
        ],
      ]);
      expect(await service_.collect(caller, ID)).toEqual({ status: 200, body: { ok: true, paths: ['/channel/out'] } });
      expect(spaceWrites).toEqual([{ space: undefined, names: ['channel/out', 'channel/out/r.txt'] }]);
      const sealed = join(home, 'jobs', 'training', ID, 'out');
      expect(await readFile(join(sealed, 'roots', 'work', 'adapter', 'weights.bin'), 'utf8')).toBe('WWWW');
      expect(await readFile(join(sealed, 'channel', 'out', 'r.txt'), 'utf8')).toBe('RR');
    });

    it('collect: a write path space:heldout/t.jsonl is collected there for a member of heldout, and refused naming heldout for one who is not', async () => {
      const jobs = runner();
      const admitted = service(jobs, ['heldout']);
      const refused = service(jobs, ['train']);
      // A write path names a folder, as every host call's does (the write-back reads a folder back): here the folder
      // t.jsonl of the space heldout. The job is started by a member of heldout, its path checked against its spaces.
      expect(await plugins.jobArguments(request({ out: 'space:heldout/t.jsonl' }, ['heldout']))).toMatchObject({
        ok: true,
      });
      await ran(
        jobs,
        { out: 'space:heldout/t.jsonl' },
        {
          'spaces/heldout/t.jsonl/rows.jsonl': '{"x": 1}\n',
        },
      );
      expect(await refused.jobs.collect(refused.caller, ID)).toEqual({
        status: 200,
        body: {
          ok: false,
          reason: 'invalid_arguments',
          detail: 'argument out: names the space heldout, and its caller is not a member of it',
        },
      });
      expect(spaceWrites).toEqual([]);
      expect(await admitted.jobs.collect(admitted.caller, ID)).toEqual({
        status: 200,
        body: { ok: true, paths: ['/spaces/heldout/t.jsonl'] },
      });
      expect(spaceWrites).toEqual([{ space: 'heldout', names: ['channel/t.jsonl', 'channel/t.jsonl/rows.jsonl'] }]);
    });

    it('collect: a job started with a write path of /tmp/x or ../x is refused at its start, nothing started', async () => {
      const answers = [];
      for (const out of ['/tmp/x', '../x']) answers.push(await plugins.jobArguments(request({ out })));
      expect(answers).toEqual([
        {
          ok: false,
          reason: 'invalid_arguments',
          detail: 'path_refused: argument out: /tmp/x is outside the allowed roots (/channel, /roots/<name>)',
        },
        {
          ok: false,
          reason: 'invalid_arguments',
          detail: 'argument out must be an absolute path in /channel or /roots/<name>',
        },
      ]);
      expect(launcher.launched).toEqual([]);
    });

    it('collect: write paths holding 4 GiB and one byte are refused naming the total, and nothing is copied', async () => {
      // The sealing's digest is the test's: the sparse file is never read whole.
      const jobs = runner({ digest: () => Promise.resolve('d'.repeat(64)) });
      const { jobs: service_, caller } = service(jobs);
      await ran(jobs, { out: '/channel/out' }, { 'channel/out/big.bin': 4 * GIB + 1 });
      expect(await service_.collect(caller, ID)).toEqual({
        status: 200,
        body: {
          ok: false,
          reason: 'output_too_large',
          detail: 'the write paths hold 4294967297 bytes, over the 4294967296 one collect copies (R29)',
        },
      });
      expect(spaceWrites).toEqual([]);
    });

    it('collect: of a failed job and of a discarded one is refused invalid_arguments, nothing copied', async () => {
      const failing = runner();
      const failed = service(failing);
      await ran(failing, { out: '/channel/out' }, { 'channel/out/r.txt': 'RR' }, 1);
      expect(await failed.jobs.collect(failed.caller, ID)).toEqual({
        status: 200,
        body: {
          ok: false,
          reason: 'invalid_arguments',
          detail: `job ${ID} is failed: only a succeeded job is collected`,
        },
      });
      await rm(join(home, 'jobs'), { recursive: true });
      await rm(folder(), { recursive: true });
      const jobs = runner();
      const discarded = service(jobs);
      await ran(jobs, { out: '/channel/out' }, { 'channel/out/r.txt': 'RR' });
      expect(await jobs.discard('training', ID)).toEqual({ ok: true });
      expect(await discarded.jobs.collect(discarded.caller, ID)).toEqual({
        status: 200,
        body: { ok: false, reason: 'invalid_arguments', detail: `job ${ID} is discarded` },
      });
      expect(spaceWrites).toEqual([]);
    });

    it("collect: a job given a discarded job's output still reads its own copy", async () => {
      const second = 'aaaaaaaaaaaaaaaa';
      const ids = [ID, second];
      const jobs = runner({ newId: () => present(ids.shift(), 'an id') });
      const { jobs: service_ } = service(jobs);
      await ran(jobs, { out: '/channel/out' }, { 'model/adapter.bin': 'ADAPTER' });
      const started = await service_.start({
        start: { ...start, argumentsJson: '{}', argumentsSha256: sha256('{}') },
        jobArguments: [{ name: 'base', id: ID, command: 'train' }],
        fill: () => Promise.resolve({}),
      });
      expect(started).toEqual({ status: 200, body: { ok: true, job: second, state: 'starting' } });
      await settle();
      const copy = join(folder(second), 'in', 'base', 'model', 'adapter.bin');
      expect(await readFile(copy, 'utf8')).toBe('ADAPTER');
      expect(await jobs.discard('training', ID)).toEqual({ ok: true });
      await expect(stat(join(home, 'jobs', 'training', ID, 'out'))).rejects.toThrow('ENOENT');
      expect(await readFile(copy, 'utf8')).toBe('ADAPTER');
      expect(JSON.parse(await readFile(join(folder(second), 'args.json'), 'utf8'))).toEqual({
        base: join(folder(second), 'in', 'base'),
      });
    });

    it('discard: a job whose file the model server holds is refused naming that model, its folder and output kept (R30, R39)', async () => {
      const asked: string[] = [];
      const jobs = runner({
        servedRunFile: (id) => {
          asked.push(id);
          return `job ${id}/model-q8_0.gguf`;
        },
      });
      await jobs.start(start);
      await settle();
      const folder = join(home, 'python-work', 'model_training', 'train', 'jobs', ID);
      await writeFile(join(folder, 'out', 'model-q8_0.gguf'), 'GGUF');
      await writeFile(join(folder, 'out', 'result.json'), '{}');
      proc().exit(0);
      await until(async () => (await record()).state !== 'running');
      expect(await jobs.discard('training', ID)).toEqual({
        ok: false,
        reason: 'invalid_arguments',
        detail: `job ${ID}'s file is served as the model job ${ID}/model-q8_0.gguf: stop it first`,
      });
      expect([(await record()).state, (await record()).failure]).toEqual(['succeeded', null]);
      expect(asked).toEqual([ID]);
      expect(await readdir(join(home, 'jobs', 'training', ID, 'out'))).toEqual(['model-q8_0.gguf', 'result.json']);
      expect((await record()).discarded).toBe(false);
      expect(logger.entries.filter((e) => e.event === 'job.discarded')).toEqual([]);
    });

    it('discard: a running job is refused, naming its state; an ended one loses its folder and sealed output, its record kept discarded', async () => {
      const jobs = runner();
      await jobs.start(start);
      await settle();
      expect(await jobs.discard('training', ID)).toEqual({
        ok: false,
        reason: 'invalid_arguments',
        detail: `job ${ID} is running: cancel it first`,
      });
      const folder = join(home, 'python-work', 'model_training', 'train', 'jobs', ID);
      await writeFile(join(folder, 'out', 'result.json'), '{"loss": 0.25}');
      await writeFile(join(folder, 'work', 'checkpoint'), 'c');
      proc().exit(0);
      await until(async () => (await record()).state !== 'running');
      const sealed = join(home, 'jobs', 'training', ID, 'out');
      expect(await readdir(sealed)).toEqual(['result.json']);
      const before = await record();
      expect(await jobs.discard('other', ID)).toEqual({
        ok: false,
        reason: 'job_unknown',
        detail: `job ${ID} is unknown`,
      });
      expect(await jobs.discard('training', ID)).toEqual({ ok: true });
      await expect(stat(folder)).rejects.toThrow('ENOENT');
      await expect(stat(sealed)).rejects.toThrow('ENOENT');
      expect(await record()).toEqual({ ...before, discarded: true });
      expect(logger.entries.filter((e) => e.event === 'job.discarded')).toEqual([
        { level: 'info', event: 'job.discarded', fields: { job: ID, channel: 'training' } },
      ]);
      // A second discard changes nothing and is answered ok; the job is still found, discarded.
      expect(await jobs.discard('training', ID)).toEqual({ ok: true });
      expect((await jobs.find('training', ID))?.discarded).toBe(true);
      expect(logger.entries.filter((e) => e.event === 'job.discarded')).toHaveLength(1);
    });

    it("reset: a channel's job records, folders and sealed outputs removed with their bytes; refused naming a running job, nothing removed (R30)", async () => {
      const jobs = runner();
      await jobs.start(start);
      await settle();
      const refused = `job ${ID} of channel training is running: cancel it first (asha --cancel-job id=${ID})`;
      expect(await jobs.reset({ channel: 'training' })).toEqual({ ok: false, detail: refused });
      expect(await jobs.reset({ all: true })).toEqual({ ok: false, detail: refused });
      const folder = join(home, 'python-work', 'model_training', 'train', 'jobs', ID);
      await writeFile(join(folder, 'out', 'result.json'), '{"loss": 0.25}');
      proc().exit(0);
      await until(async () => (await record()).state !== 'running');
      // Another channel's reset removes nothing of this one's.
      expect(await jobs.reset({ channel: 'other' })).toEqual({ ok: true, removed: [] });
      const recordDir = join(home, 'jobs', 'training', ID);
      const log = join(home, 'logs', `job-${ID}.log`);
      await writeFile(log, 'step 1 of 2\n');
      // Every byte it held: args.json (20), arguments.json (27), the sealed result.json (14), job.json (864), the log (12).
      expect(await jobs.reset({ channel: 'training' })).toEqual({
        ok: true,
        removed: [{ channel: 'training', id: ID, bytes: 20 + 27 + 14 + 864 + 12 }],
      });
      await expect(stat(folder)).rejects.toThrow('ENOENT');
      await expect(stat(recordDir)).rejects.toThrow('ENOENT');
      await expect(stat(log)).rejects.toThrow('ENOENT');
      expect(await jobs.find('training', ID)).toBeUndefined();
      expect(logger.entries.filter((e) => e.event === 'job.removed').map((e) => e.fields)).toEqual([
        { job: ID, channel: 'training' },
      ]);
    });

    it("reset: refused naming the model while a job's file is served, nothing removed; `all` removes every channel's jobs (R30, R39)", async () => {
      const other = 'aaaaaaaaaaaaaaaa';
      await leave(interruptedLeft);
      const left = await leave({ ...interruptedLeft, id: other, channel: 'second' });
      let served: string | undefined = `job ${other}/model-q8_0.gguf`;
      const jobs = runner({ servedRunFile: (id) => (id === other ? served : undefined) });
      expect(await jobs.reset({ all: true })).toEqual({
        ok: false,
        detail: `job ${other}'s file is served as the model job ${other}/model-q8_0.gguf: stop it first`,
      });
      expect(await jobs.find('second', other)).toEqual(left);
      served = undefined;
      const answer = await jobs.reset({ all: true });
      expect(answer.ok && answer.removed.map((r) => [r.channel, r.id])).toEqual([
        ['second', other],
        ['training', ID],
      ]);
      expect([await jobs.find('second', other), await jobs.find('training', ID)]).toEqual([undefined, undefined]);
    });

    it("reset: a job being resumed is refused, and a resume of a job the reset is removing is refused (R27, R30; the late review's R1-RELIABILITY-001)", async () => {
      const other = 'aaaaaaaaaaaaaaaa';
      await leave(interruptedLeft);
      // The resume waits at its first check, the identity of the last attempt's pid.
      let identified!: () => void;
      const identifying = new Promise<void>((resolve) => (identified = resolve));
      const jobs = runner({
        identify: async () => {
          await identifying;
          return undefined;
        },
      });
      const resuming = jobs.resume(start, ID);
      expect(await jobs.reset({ channel: 'training' })).toEqual({
        ok: false,
        detail: `job ${ID} of channel training is being resumed: cancel it first (asha --cancel-job id=${ID})`,
      });
      identified();
      expect(await resuming).toEqual({ ok: true, job: ID, state: 'starting' });
      await settle();
      proc().exit(1);
      await until(async () => (await record()).state !== 'running');
      // Now the reset runs, and a resume asked while it removes the first job is refused for the second, never begun.
      await leave({ ...interruptedLeft, id: other });
      let resumedDuring: Promise<unknown> | undefined;
      const info = logger.info.bind(logger);
      logger.info = (event, fields) => {
        info(event, fields);
        if (event === 'job.removed' && resumedDuring === undefined)
          resumedDuring = jobs.resume(start, fields?.['job'] === ID ? other : ID);
      };
      const answer = await jobs.reset({ channel: 'training' });
      expect(answer.ok && answer.removed.map((r) => r.id)).toEqual([ID, other]);
      const removedFirst = answer.ok ? answer.removed[0]?.id : undefined;
      const second = removedFirst === ID ? other : ID;
      expect(await resumedDuring).toEqual({
        ok: false,
        reason: 'not_resumable',
        detail: `job ${second} is being removed by a reset`,
      });
      expect(launcher.launched).toHaveLength(1);
      expect([await jobs.find('training', ID), await jobs.find('training', other)]).toEqual([undefined, undefined]);
    });

    it("reset: a record whose module or env does not match its pattern is refused, nothing removed (the late review's R1-SECURITY-001)", async () => {
      for (const [field, value] of [
        ['module', '../../etc'],
        ['env', 'train/../../x'],
      ] as const) {
        await rm(join(home, 'jobs'), { recursive: true, force: true });
        await leave({ ...interruptedLeft, [field]: value });
        const jobs = runner();
        expect(await jobs.reset({ channel: 'training' })).toEqual({
          ok: false,
          detail: `job ${ID}'s record names the ${field} ${JSON.stringify(value)}, which does not match /^[a-z][a-z0-9_]{0,31}$/: nothing is removed`,
        });
        expect((await jobs.find('training', ID))?.[field]).toBe(value);
      }
    });
  });

  const orphanArgs = (id: string): string =>
    `/models/python-abc/Python-k.app/Python -I -B /packs/job.py --job ${id} --command train --dir /x --attempt 1`;

  it('sweep: a record left starting or running is set interrupted, its own process stopped, another left alone', async () => {
    const other = 'aaaaaaaaaaaaaaaa';
    const third = 'bbbbbbbbbbbbbbbb';
    const fourth = 'cccccccccccccccc';
    await leave({ pid: 41_234, pidStartedAt: STARTED_AT, state: 'running' });
    await leave({ id: other, pid: 41_235, pidStartedAt: STARTED_AT, state: 'running' });
    await leave({ id: third, state: 'starting' });
    await leave({ id: fourth, pid: 41_237, pidStartedAt: STARTED_AT, state: 'running' });
    await leave({ id: 'dddddddddddddddd', pid: 41_238, pidStartedAt: STARTED_AT, state: 'succeeded', endedAt: T0 });
    alive = new Set([41_234, 41_235, 41_237, 41_238]);
    const table = new Map([
      [41_234, { startedAt: STARTED_AT, args: orphanArgs(ID) }],
      // The pid and its start time, but its arguments name another job.
      [41_235, { startedAt: STARTED_AT, args: orphanArgs(fourth) }],
      // The pid, its arguments, but another start time: a later process given the pid.
      [41_237, { startedAt: 'Thu Nov 26 09:00:00 2026', args: orphanArgs(fourth) }],
    ]);
    const jobs = runner({
      identify: (pid) => {
        order.push(`identify ${String(pid)}`);
        return Promise.resolve(table.get(pid));
      },
    });
    await jobs.sweep();
    const read = async (id: string): Promise<JobRecord> =>
      parseJobRecord('job.json', await readFile(join(home, 'jobs', 'training', id, 'job.json'), 'utf8'));
    expect(await read(ID)).toEqual(
      expected({ daemon: 'd-0', pid: 41_234, pidStartedAt: STARTED_AT, state: 'interrupted', endedAt: T0 }),
    );
    expect(await read(other)).toEqual(
      expected({ id: other, daemon: 'd-0', pid: 41_235, pidStartedAt: STARTED_AT, state: 'interrupted', endedAt: T0 }),
    );
    expect(await read(third)).toEqual(expected({ id: third, daemon: 'd-0', state: 'interrupted', endedAt: T0 }));
    expect((await read('dddddddddddddddd')).state).toBe('succeeded');
    expect(order.filter((o) => o.startsWith('identify') || o.startsWith('signal'))).toEqual([
      'identify 41234',
      'signal 41234 SIGTERM',
      'identify 41235',
      'identify 41237',
    ]);
    expect(alive).toEqual(new Set([41_235, 41_237, 41_238]));
    expect(logger.entries.filter((e) => e.event.startsWith('job.') && e.event !== 'job.state')).toEqual([
      { level: 'warn', event: 'job.interrupted_found', fields: { job: ID, channel: 'training', daemon: 'd-0' } },
      { level: 'warn', event: 'job.orphan_stopped', fields: { job: ID, pid: 41_234 } },
      { level: 'warn', event: 'job.interrupted_found', fields: { job: other, channel: 'training', daemon: 'd-0' } },
      { level: 'warn', event: 'job.interrupted_found', fields: { job: third, channel: 'training', daemon: 'd-0' } },
      { level: 'warn', event: 'job.interrupted_found', fields: { job: fourth, channel: 'training', daemon: 'd-0' } },
    ]);
    expect(states()).toEqual([
      ['running', 'interrupted'],
      ['running', 'interrupted'],
      ['starting', 'interrupted'],
      ['running', 'interrupted'],
    ]);
  });

  it('sweep: an orphan that outlives SIGTERM is sent SIGKILL after 3,000 ms, and one that outlives that is logged', async () => {
    await leave({ pid: 41_234, pidStartedAt: STARTED_AT, state: 'running' });
    alive = new Set([41_234]);
    stubborn = new Set([41_234]);
    const jobs = runner({ identify: () => Promise.resolve({ startedAt: STARTED_AT, args: orphanArgs(ID) }) });
    await jobs.sweep();
    expect(order.filter((o) => o.startsWith('signal'))).toEqual(['signal 41234 SIGTERM', 'signal 41234 SIGKILL']);
    expect(orphanClock).toBe(4_000);
    expect(logger.entries.filter((e) => e.event === 'job.stop_failed')).toEqual([
      {
        level: 'error',
        event: 'job.stop_failed',
        fields: { job: ID, pid: 41_234, error: new Error('it was alive 1,000 ms after SIGKILL') },
      },
    ]);
    expect(logger.events('warn')).not.toContain('job.orphan_stopped');
  });

  it('sweep: an orphan that ends during its grace, its pid taken since, is never sent SIGKILL', async () => {
    await leave({ pid: 41_234, pidStartedAt: STARTED_AT, state: 'running' });
    alive = new Set([41_234]);
    stubborn = new Set([41_234]);
    let reads = 0;
    const jobs = runner({
      identify: () => {
        reads += 1;
        // Read again before SIGKILL: by then the pid is another process's.
        return Promise.resolve(reads === 1 ? { startedAt: STARTED_AT, args: orphanArgs(ID) } : undefined);
      },
    });
    await jobs.sweep();
    expect(order.filter((o) => o.startsWith('signal'))).toEqual(['signal 41234 SIGTERM']);
    expect(logger.entries.filter((e) => e.event === 'job.orphan_stopped')).toEqual([
      { level: 'warn', event: 'job.orphan_stopped', fields: { job: ID, pid: 41_234 } },
    ]);
  });

  const figure = (freeGiB: number): BesideFree => ({
    ok: true,
    freeGiB,
    accountingGiB: freeGiB,
    measuredGiB: freeGiB + 50,
    foreign: [
      { name: 'owner-deepseek', GiB: 210 },
      { name: 'llama-server', GiB: 40 },
      { name: 'Python', GiB: 3 },
      { name: 'Safari', GiB: 1.5 },
    ],
  });

  it('floor: read every 2,000 ms; below floorGiB 20 at 30, 25, 19 it is stopped at the third, its out/ emptied', async () => {
    scheduler.beside = [figure(30), figure(25), figure(19)];
    await runner().start({ ...start, floorGiB: 20 });
    await settle();
    const dir = join(home, 'python-work', 'model_training', 'train', 'jobs', ID);
    await writeFile(join(dir, 'out', 'partial.bin'), 'x');
    await vi.advanceTimersByTimeAsync(4_000);
    await settle();
    expect(scheduler.besideCalls).toBe(2);
    expect(proc().signals).toEqual([]);
    await vi.advanceTimersByTimeAsync(2_000);
    await settle();
    expect(scheduler.besideCalls).toBe(3);
    expect(proc().signals).toEqual(['SIGTERM']);
    expect((await record()).stopAsked).toBe('low_memory');
    proc().exit(null, 'SIGTERM');
    await until(async () => (await record()).state !== 'running');
    expect(await record()).toEqual(
      expected({ ...running(), floorGiB: 20, state: 'stopped_low_memory', stopAsked: 'low_memory', endedAt: T0 }),
    );
    expect(await readdir(join(dir, 'out'))).toEqual([]);
    const line = logger.entries.find((e) => e.event === 'job.state' && e.fields['to'] === 'stopped_low_memory');
    expect(line).toEqual({
      level: 'warn',
      event: 'job.state',
      fields: {
        job: ID,
        channel: 'training',
        module: 'model_training',
        command: 'train',
        attempt: 1,
        from: 'running',
        to: 'stopped_low_memory',
        exitCode: null,
        signal: 'SIGTERM',
        accountingGiB: 19,
        measuredGiB: 69,
        floorGiB: 20,
        foreign: [
          { name: 'owner-deepseek', GiB: 210 },
          { name: 'llama-server', GiB: 40 },
          { name: 'Python', GiB: 3 },
        ],
      },
    });
  });

  it.skipIf(skipOffMacOS('noFollowAny'))(
    "floor: a void attempt's out/ swapped for a link is not emptied through it, logged job.folder_refused (R1-SECURITY-001)",
    async () => {
      const outside = join(home, 'outside');
      await mkdir(outside);
      await writeFile(join(outside, 'thesis.docx'), 'mine');
      scheduler.beside = [figure(19)];
      await runner().start({ ...start, floorGiB: 20 });
      await settle();
      const dir = join(home, 'python-work', 'model_training', 'train', 'jobs', ID);
      await rm(join(dir, 'out'), { recursive: true });
      await symlink(outside, join(dir, 'out'));
      await vi.advanceTimersByTimeAsync(2_000);
      await settle();
      expect(proc().signals).toEqual(['SIGTERM']);
      proc().exit(null, 'SIGTERM');
      await until(async () => (await record()).state !== 'running');
      expect((await record()).state).toBe('stopped_low_memory');
      const out = join(await realpath(home), 'python-work', 'model_training', 'train', 'jobs', ID, 'out');
      expect(logger.entries.filter((e) => e.event === 'job.folder_refused')).toEqual([
        {
          level: 'error',
          event: 'job.folder_refused',
          fields: {
            job: ID,
            path: out,
            error: `${out} is reached through a link: a job's folder is never followed through a link (R18)`,
          },
        },
      ]);
      expect(await readdir(outside)).toEqual(['thesis.docx']);
    },
  );

  it('floor: three failed readings running stop it, the reason the unreadable memory; two do not', async () => {
    const unread: Refusal = {
      ok: false,
      reason: 'insufficient_resources',
      detail: "insufficient resources: the machine's memory could not be read (vm_stat timed out)",
    };
    scheduler.beside = [unread, unread, figure(30), unread, new Error('ps failed'), unread];
    await runner().start(start);
    await settle();
    await vi.advanceTimersByTimeAsync(10_000);
    await settle();
    expect(proc().signals).toEqual([]);
    await vi.advanceTimersByTimeAsync(2_000);
    await settle();
    expect(proc().signals).toEqual(['SIGTERM']);
    proc().exit(null, 'SIGTERM');
    await until(async () => (await record()).state !== 'running');
    expect((await record()).state).toBe('stopped_low_memory');
    const line = logger.entries.find((e) => e.event === 'job.state' && e.fields['to'] === 'stopped_low_memory');
    expect(line?.fields['reason']).toBe("the machine's memory could not be read");
  });

  /**
   * The scheduler itself, on a 512 GiB machine with colima at 64: the job's process, a child of the daemon, holds 130
   * GiB and vm_stat's anonymous pages hold 130 in every reading; `foreign` are the other processes in it.
   */
  function realScheduler(foreign: ProcessSample[]): Scheduler {
    const daemonPid = 500;
    const read = (): Promise<MemoryReading> =>
      Promise.resolve({
        at: 0,
        totalGiB: 512,
        pageBytes: 16_384,
        wiredGiB: 0,
        anonymousGiB: 130,
        compressorGiB: 0,
        processes: [
          ...(launcher.launched.length === 0
            ? []
            : [{ pid: jobPid(), ppid: daemonPid, rssGiB: 130, startedAt: STARTED_AT, ucomm: 'Python' }]),
          ...foreign,
        ],
      });
    return new Scheduler({
      reader: { read, readManaged: read },
      vmProcesses: { pids: () => Promise.resolve(new Set()), ownPids: () => Promise.resolve(new Set()) },
      vmAllocations: () => Promise.resolve({ allocatedGiB: 64, otherVmsGiB: 0 }),
      tenants: () => Promise.resolve([]),
      tenantMatcher: new TenantMatcher(new FakeRunner(), logger),
      evictors: { model: { evict: () => Promise.resolve(true) }, environment: { evict: () => Promise.resolve(true) } },
      daemonPid,
      now: () => clock,
      logger,
    });
  }

  it('gpu: a second GPU job is refused naming the first, and is admitted once the first has ended; neither the runner nor the scheduler names a file outside the home (R12, A12)', async () => {
    const SECOND = 'aaaaaaaaaaaaaaaa';
    const THIRD = 'bbbbbbbbbbbbbbbb';
    const ids = [ID, SECOND, THIRD];
    const jobs = runner({ scheduler: realScheduler([]), newId: () => present(ids.shift(), 'an id') });
    // From here every path handed to the file system, by the runner, the scheduler or this test, is listed.
    paths.state.seen.length = 0;
    paths.state.on = true;
    expect(await jobs.start(start)).toEqual({ ok: true, job: ID, state: 'starting' });
    await settle();
    const small = { ...start, peakGiB: 10, floorGiB: 1 };
    expect(await jobs.start(small)).toEqual({
      ok: false,
      reason: 'insufficient_resources',
      detail: `insufficient resources: the GPU is held by job ${ID} (model_training/train)`,
    });
    proc().exit(1);
    await until(async () => (await record()).state !== 'running');
    expect((await record()).state).toBe('failed');
    expect(await jobs.start(small)).toEqual({ ok: true, job: THIRD, state: 'starting' });
    await settle();
    expect(launcher.launched).toHaveLength(2);
    paths.state.on = false;
    // No lock file and nothing of the machine's: every path created, read or removed while the two jobs were decided
    // is in the home, and the record folders of the three ids among them.
    const seen = [...new Set(paths.state.seen)];
    const real = await realpath(home);
    expect(seen.filter((path) => !path.startsWith(`${home}/`) && !path.startsWith(`${real}/`))).toEqual([]);
    expect(seen.some((path) => path.startsWith(join(home, 'jobs', 'training', ID)))).toBe(true);
    expect(seen.some((path) => path.startsWith(join(home, 'jobs', 'training', THIRD)))).toBe(true);
    expect(seen.filter((path) => path.includes(SECOND))).toEqual([]);
  });

  it("floor: with vm_stat's reading constant, a foreign process appearing at 300 GiB RSS stops the job at that reading", async () => {
    const foreign: ProcessSample[] = [];
    const real = realScheduler(foreign);
    await runner({ scheduler: real }).start({ ...start, floorGiB: 20 });
    await settle();
    // Beside the job: (a) 512 - 4 - 64 - 130 = 314; (b) 512 - 130 = 382.
    await vi.advanceTimersByTimeAsync(2_000);
    await settle();
    expect(proc().signals).toEqual([]);
    foreign.push({ pid: 900, ppid: 1, rssGiB: 300, startedAt: STARTED_AT, ucomm: 'llama-server' });
    await vi.advanceTimersByTimeAsync(2_000);
    await settle();
    expect(proc().signals).toEqual(['SIGTERM']);
    expect((await record()).stopAsked).toBe('low_memory');
    proc().exit(null, 'SIGTERM');
    await until(async () => (await record()).state !== 'running');
    expect(await record()).toEqual(
      expected({ ...running(), floorGiB: 20, state: 'stopped_low_memory', stopAsked: 'low_memory', endedAt: T0 }),
    );
    expect(logger.entries.filter((e) => e.event === 'job.state' && e.fields['to'] === 'stopped_low_memory')).toEqual([
      {
        level: 'warn',
        event: 'job.state',
        fields: {
          job: ID,
          channel: 'training',
          module: 'model_training',
          command: 'train',
          attempt: 1,
          from: 'running',
          to: 'stopped_low_memory',
          exitCode: null,
          signal: 'SIGTERM',
          reason: undefined,
          // (a) 314 - 300 = 14, under the floor of 20.
          accountingGiB: 14,
          measuredGiB: 382,
          floorGiB: 20,
          foreign: [{ name: 'llama-server', GiB: 300 }],
        },
      },
    ]);
  });

  it('floor: an asha model admitted beside the job does not stop it', async () => {
    const real = realScheduler([]);
    const jobs = runner({ scheduler: real });
    await jobs.start({ ...start, floorGiB: 20 });
    await settle();
    // R2's figure counts the job's promise: (a) 444 - 350 = 94, so a 41 GiB model is admitted.
    const model = await real.admit({ kind: 'model', name: 'qwen3-30b', needGiB: 41 });
    expect(model.ok).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    await settle();
    // Beside the job the model, with no process yet, holds nothing: (a) stays 314.
    expect(await real.freeBeside()).toEqual({
      ok: true,
      freeGiB: 314,
      accountingGiB: 314,
      measuredGiB: 382,
      foreign: [],
    });
    expect(proc().signals).toEqual([]);
    expect((await record()).stopAsked).toBeNull();
    jobs.cancel(ID);
    proc().exit(null, 'SIGTERM');
    await settle();
  });

  it('floor: a tick whose reading has not returned when the next is due is skipped, not queued', async () => {
    let answer: ((value: BesideFree) => void) | undefined;
    const slow = new Promise<BesideFree>((resolve) => (answer = resolve));
    const jobs = runner();
    scheduler.freeBeside = () => {
      scheduler.besideCalls += 1;
      return slow;
    };
    await jobs.start(start);
    await settle();
    await vi.advanceTimersByTimeAsync(8_000);
    expect(scheduler.besideCalls).toBe(1);
    answer?.(figure(500));
    await settle();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(scheduler.besideCalls).toBe(2);
    jobs.cancel(ID);
    proc().exit(null, 'SIGTERM');
    await settle();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(scheduler.besideCalls).toBe(2);
  });
});

describe("a process's identity (R26, R27): ps for one pid", () => {
  it('reads its start time and its arguments, each bounded at 5,000 ms, with no shell', async () => {
    const runner = new FakeRunner()
      .on('ps -o lstart= -p 41234', { code: 0, stdout: 'Wed Nov 25 17:06:02 2026\n', stderr: '' })
      .on('ps -o args= -p 41234', { code: 0, stdout: '/b/Python -I -B job.py --job 9f3c2a7b1d4e5f60\n', stderr: '' });
    expect(await psIdentity(runner)(41_234)).toEqual({
      startedAt: 'Wed Nov 25 17:06:02 2026',
      args: '/b/Python -I -B job.py --job 9f3c2a7b1d4e5f60',
    });
    expect(runner.calls).toEqual([
      { command: 'ps', args: ['-o', 'lstart=', '-p', '41234'], options: { timeoutMs: 5_000 } },
      { command: 'ps', args: ['-o', 'args=', '-p', '41234'], options: { timeoutMs: 5_000 } },
    ]);
  });

  it('answers no process for a quiet exit 1, and throws any other answer', async () => {
    const gone = new FakeRunner().on('ps -o lstart= -p 7', { code: 1, stdout: '', stderr: '' });
    expect(await psIdentity(gone)(7)).toBeUndefined();
    expect(gone.calls).toHaveLength(1);
    const loud = new FakeRunner().on('ps -o lstart= -p 7', { code: 1, stdout: '', stderr: 'ps: bad option' });
    await expect(psIdentity(loud)(7)).rejects.toThrow('ps -o lstart= -p 7: exited 1: ps: bad option');
    const empty = new FakeRunner().on('ps -o lstart= -p 7', { code: 0, stdout: '\n', stderr: '' });
    await expect(psIdentity(empty)(7)).rejects.toThrow('ps -o lstart= -p 7: printed nothing');
    // Gone between the two reads: no process.
    const between = new FakeRunner()
      .on('ps -o lstart= -p 7', { code: 0, stdout: 'Wed Nov 25 17:06:02 2026\n', stderr: '' })
      .on('ps -o args= -p 7', { code: 1, stdout: '', stderr: '' });
    expect(await psIdentity(between)(7)).toBeUndefined();
  });
});

/** The entry names of a tar, in order, padding and data skipped. */
function tarNames(tar: Buffer): string[] {
  const names: string[] = [];
  for (let at = 0; at + 512 <= tar.length;) {
    const header = tar.subarray(at, at + 512);
    if (header.every((b) => b === 0)) break;
    const raw = header.subarray(0, 100).toString('utf8');
    names.push(raw.slice(0, raw.indexOf('\0') === -1 ? 100 : raw.indexOf('\0')).replace(/\/$/, ''));
    const size = parseInt(header.subarray(124, 136).toString('ascii').replace(/\0/g, '').trim() || '0', 8);
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return names;
}
