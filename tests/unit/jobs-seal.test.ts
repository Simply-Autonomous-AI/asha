// A job's output, sealed (docs/plans/archive/resource-scheduler.md R22, R35; A23's sealing half): renamed out of the job's
// folder, its files recorded with their sizes and sha256 sorted by path, and each cause of a failure named.

import { createHash } from 'node:crypto';
import { chmod, link, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { JobRecord } from '../../src/daemon/jobs/record.js';
import { JobRunner, type JobStart } from '../../src/daemon/jobs/runner.js';
import { readResult, sealOutput } from '../../src/daemon/jobs/seal.js';
import { JobStore } from '../../src/daemon/jobs/store.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { present } from '../../src/shared/assert-present.js';
import { FakeLauncher, RecordingLogger } from '../helpers/fakes.js';
import { machineScheduler } from '../helpers/scheduler.js';

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
/** The message JSON.parse throws for `text`, as this Node gives it. */
function jsonError(text: string): string {
  try {
    JSON.parse(text);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error(`${text} parses`);
}

// Removing a tree of 10,001 files beside writers that F_FULLFSYNC (a Rust downloader's sync_all does; the studio's
// gate at 04f02b51 ran beside one): 0.3 s alone on the dev Mac, 7.7-11.8 s beside two 1 MiB F_FULLFSYNC writers
// (2026-11-27, four runs), past vitest's 10,000 ms default. A bound of about 3x the slowest.
const REMOVE_MS = 36_000;
/** Writing and sealing 10,001 files beside the same writers: 1 s alone, at most 13.8 s there; about 3x the slowest. */
const TEN_THOUSAND_MS = 45_000;

let root: string;
let out: string;
let sealed: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'asha-seal-'));
  out = join(root, 'work', 'jobs', '9f3c2a7b1d4e5f60', 'out');
  sealed = join(root, 'jobs', 'training', '9f3c2a7b1d4e5f60', 'out');
  await mkdir(out, { recursive: true });
  await mkdir(join(root, 'jobs', 'training', '9f3c2a7b1d4e5f60'), { recursive: true });
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(root, { recursive: true, force: true });
}, REMOVE_MS);

describe('the sealing (R35, A23)', () => {
  it("moves out/ to the job's record folder and records its three files, sorted by path", async () => {
    await mkdir(join(out, 'adapter'));
    await writeFile(join(out, 'result.json'), '{"loss": 0.5}');
    await writeFile(join(out, 'adapter', 'weights.bin'), 'wwww');
    await writeFile(join(out, 'Z.txt'), 'z');
    expect(await sealOutput({ out, sealed })).toEqual({
      ok: true,
      outputs: [
        { path: 'Z.txt', size: 1, sha256: sha('z') },
        { path: 'adapter/weights.bin', size: 4, sha256: sha('wwww') },
        { path: 'result.json', size: 13, sha256: sha('{"loss": 0.5}') },
      ],
      bytes: 18,
    });
    expect(await readdir(join(root, 'work', 'jobs', '9f3c2a7b1d4e5f60'))).toEqual([]);
    expect((await readdir(sealed)).sort(byCodeUnit)).toEqual(['Z.txt', 'adapter', 'result.json']);
  });

  it('fails a symbolic link in out/, naming it', async () => {
    await writeFile(join(out, 'result.json'), '{}');
    await symlink('/etc/hosts', join(out, 'hosts'));
    expect(await sealOutput({ out, sealed })).toEqual({
      ok: false,
      reason: `${join(sealed, 'hosts')} is not a regular file or a folder`,
    });
  });

  it('fails an out/ that is a symbolic link, never following it (R35)', async () => {
    const elsewhere = join(root, 'elsewhere');
    await mkdir(elsewhere);
    await writeFile(join(elsewhere, 'result.json'), '{}');
    await rm(out, { recursive: true });
    await symlink(elsewhere, out);
    expect(await sealOutput({ out, sealed })).toEqual({
      ok: false,
      reason: `${out} is not a folder: a sealed out/ is a folder, never a link (R35)`,
    });
    expect(await readdir(join(root, 'jobs', 'training', '9f3c2a7b1d4e5f60'))).toEqual([]);
  });

  it('fails a file with a second hard link, naming it: another name could change the sealed bytes (R35)', async () => {
    await writeFile(join(out, 'result.json'), '{}');
    await link(join(out, 'result.json'), join(root, 'outside-link'));
    expect(await sealOutput({ out, sealed })).toEqual({
      ok: false,
      reason: `${join(sealed, 'result.json')} has 2 links: a sealed file has one name (R35)`,
    });
  });

  it(
    'fails a 10,001st file, and seals 10,000',
    async () => {
      await Promise.all(Array.from({ length: 10_000 }, (_, i) => writeFile(join(out, `f${String(i)}`), '')));
      const ten = await sealOutput({ out, sealed, digest: () => Promise.resolve('0'.repeat(64)) });
      expect(ten.ok && ten.outputs.length).toBe(10_000);
      // The sealed 10,000 and one more are the 10,001: a tree of 10,001 files, not 20,001, to write and remove.
      await writeFile(join(sealed, 'f10000'), '');
      const sealedAgain = join(root, 'sealed-again');
      expect(await sealOutput({ out: sealed, sealed: sealedAgain })).toEqual({
        ok: false,
        reason: `${sealedAgain} holds more than 10000 files`,
      });
    },
    TEN_THOUSAND_MS,
  );

  it('fails a rename that fails, naming both paths', async () => {
    const nowhere = join(root, 'no-such', 'out');
    expect(await sealOutput({ out, sealed: nowhere })).toEqual({
      ok: false,
      reason: `${out} could not be renamed to ${nowhere}: ENOENT: no such file or directory, rename '${out}' -> '${nowhere}'`,
    });
  });

  it('fails an out/ that cannot be read, naming it', async () => {
    const missing = join(root, 'no-such-out');
    expect(await sealOutput({ out: missing, sealed })).toEqual({
      ok: false,
      reason: `${missing} could not be read: ENOENT: no such file or directory, lstat '${missing}'`,
    });
  });

  it('fails a sealing still unfinished at 1,800,000 ms, and not at 1,799,999', async () => {
    await writeFile(join(out, 'result.json'), '{}');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let digested = 0;
    const digesting = Promise.withResolvers<undefined>();
    const pending = sealOutput({
      out,
      sealed,
      digest: () => {
        digested += 1;
        digesting.resolve(undefined);
        return new Promise<string>(() => undefined);
      },
    });
    // The rename and the walk are real file work, of no length a count of turns could bound: wait for the call itself.
    await Promise.race([digesting.promise, pending]);
    expect(digested).toBe(1);
    let settled = false;
    void pending.then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(1_799_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual({ ok: false, reason: `the sealing of ${out} did not finish in 1800000 ms` });
  });
});

describe('the sealing stopped, and its other failures (R26, R35)', () => {
  it("answers a sealing the daemon's stop abandons at once, mid-digest, as stopped", async () => {
    await writeFile(join(out, 'result.json'), '{}');
    const stop = new AbortController();
    let digested = 0;
    const digesting = Promise.withResolvers<undefined>();
    const pending = sealOutput({
      out,
      sealed,
      signal: stop.signal,
      digest: () => {
        digested += 1;
        digesting.resolve(undefined);
        return new Promise<string>(() => undefined);
      },
    });
    await Promise.race([digesting.promise, pending]);
    expect(digested).toBe(1);
    stop.abort();
    expect(await pending).toEqual({ ok: false, reason: `the sealing of ${out} was stopped` });
  });

  it('answers a sealing asked after the stop as stopped, digesting nothing', async () => {
    await writeFile(join(out, 'result.json'), '{}');
    const digested: string[] = [];
    const stop = new AbortController();
    stop.abort();
    expect(
      await sealOutput({
        out,
        sealed,
        signal: stop.signal,
        digest: (path) => {
          digested.push(path);
          return Promise.resolve('e'.repeat(64));
        },
      }),
    ).toEqual({ ok: false, reason: `the sealing of ${out} was stopped` });
    expect(digested).toEqual([]);
  });

  it('fails a digest that fails, naming the sealed folder', async () => {
    await writeFile(join(out, 'result.json'), '{}');
    expect(await sealOutput({ out, sealed, digest: () => Promise.reject(new Error('EIO: i/o error, read')) })).toEqual({
      ok: false,
      reason: `${sealed} could not be digested: EIO: i/o error, read`,
    });
  });

  it('fails a folder of the sealed copy that cannot be read, naming the sealed folder', async () => {
    await mkdir(join(out, 'locked'));
    await chmod(join(out, 'locked'), 0o000);
    try {
      expect(await sealOutput({ out, sealed })).toEqual({
        ok: false,
        reason: `${sealed} could not be read: EACCES: permission denied, scandir '${join(sealed, 'locked')}'`,
      });
    } finally {
      await chmod(join(sealed, 'locked'), 0o700);
    }
  });
});

describe('the result (R22)', () => {
  it('reads a JSON object of at most 1 MiB', async () => {
    await writeFile(join(out, 'result.json'), '{"steps": 150}');
    expect(await readResult(out)).toEqual({ ok: true, result: { steps: 150 } });
    await writeFile(join(out, 'result.json'), `{"a": "${'x'.repeat(1_048_576 - 9)}"}`);
    expect((await readResult(out)).ok).toBe(true);
  });

  it.each([
    ['absent', null, 'was not written'],
    ['a list', '[1]', 'is not a JSON object'],
    ['not JSON', '{', `is not JSON: ${jsonError('{')}`],
    ['1 MiB and one byte', `{"a": "${'x'.repeat(1_048_576 - 8)}"}`, 'is 1048577 bytes, over 1048576'],
  ])('fails one %s, naming the file', async (_case, text, reason) => {
    if (text !== null) await writeFile(join(out, 'result.json'), text);
    expect(await readResult(out)).toEqual({ ok: false, reason: `${join(out, 'result.json')} ${reason}` });
  });

  it('fails a result.json that is a folder, and one in an out/ it cannot read, naming the file', async () => {
    const file = join(out, 'result.json');
    await mkdir(file);
    expect(await readResult(out)).toEqual({ ok: false, reason: `${file} is not a regular file` });
    await rm(file, { recursive: true });
    await chmod(out, 0o000);
    try {
      expect(await readResult(out)).toEqual({
        ok: false,
        reason: `${file} could not be read: EACCES: permission denied, lstat '${file}'`,
      });
    } finally {
      await chmod(out, 0o700);
    }
  });
});

/**
 * A job run to its exit through the runner (R22, R35; A23's "each ends the job failed"): a real JobStore in a temporary
 * home, a FakeLauncher, and the one Scheduler the daemon composes over a machine with 100 GiB free. Its process exits
 * 0 with what `prepare` left in its out/, and its sealing then fails: the job ends `failed`, its reason the sealing's.
 */
describe('a sealing that fails ends the job failed, naming the cause (R22, R35, A23)', () => {
  const ID = '9f3c2a7b1d4e5f60';
  const STARTED_AT = 'Wed Nov 25 17:06:02 2026';
  /** What `wait` is given: the job's end is its event, and an hour is not a bound any run reaches. */
  const AN_HOUR_MS = 3_600_000;
  /** The fake process of the job `ended` ran last. */
  let launchedPid: number | undefined;
  const T0 = '2026-11-26T10:00:00.000Z';
  let home: string;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'asha-seal-runner-'));
    await mkdir(join(home, 'logs'));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  }, REMOVE_MS);

  /** Runs the job until it ends: `prepare` writes its out/ and, given the sealed path, anything beside it. */
  async function ended(
    prepare: (out: string, sealedOut: string) => Promise<void>,
    digest?: (path: string) => Promise<string>,
    beforeEnd?: (over: Promise<unknown>) => Promise<void>,
  ): Promise<JobRecord> {
    const logger = new RecordingLogger();
    const launcher = new FakeLauncher();
    const real = machineScheduler();
    const store = new JobStore({ home, logger });
    const runner = new JobRunner({
      launcher,
      store,
      scheduler: real.scheduler,
      verify: () => Promise.resolve(),
      renderEntitlements: () => Promise.resolve('<plist/>'),
      freeBytes: () => Promise.resolve(1_000 * 1_073_741_824),
      startedAtOf: () => Promise.resolve(STARTED_AT),
      redactTail: (text) => text,
      servedRunFile: () => undefined,
      identify: () => Promise.resolve(undefined),
      orphans: { signal: () => undefined, isAlive: () => false, sleep: () => Promise.resolve(), now: () => 0 },
      logsDir: join(home, 'logs'),
      daemonId: 'd-1',
      now: () => Date.parse(T0),
      logger,
      newId: () => ID,
      ...(digest === undefined ? {} : { digest }),
    });
    const start: JobStart = {
      channel: 'training',
      startedBy: { recipe: 'director', handle: 'director-1' },
      environment: {
        pack: 'model_training',
        env: 'train',
        venv: '/models/python-abc',
        bundle: '/models/python-abc/Python-k.app',
        entry: '/packs/model_training/python/train/serve.py',
        bundleId: 'ai.asha.k.train',
        memoryGiB: 4,
        models: [],
      },
      jobEntry: '/packs/model_training/python/train/job.py',
      command: 'train',
      timeoutMs: 64_800_000,
      gpu: false,
      peakGiB: 2,
      floorGiB: 1,
      diskGiB: 1,
      resumable: false,
      args: () => Promise.resolve('{}\n'),
      argumentsSha256: 'c'.repeat(64),
      argumentsJson: '{}',
    };
    // The runner tells each change of the job's record (console-live-fields R4): the job leaves `starting` when it does,
    // not after a count of turns, and it ends when `wait` says so, not after a number of milliseconds.
    const left = Promise.withResolvers<JobRecord>();
    const unobserve = runner.observe((changed) => {
      if (changed.state !== 'starting') left.resolve(changed);
    });
    try {
      expect(await runner.start(start)).toEqual({ ok: true, job: ID, state: 'starting' });
      await runner.prepared();
      expect((await left.promise).state).toBe('running');
      const folders = store.folders('model_training', 'train', ID);
      await prepare(folders.out, join(store.recordDir('training', ID), 'out'));
      launchedPid = present(launcher.launched[0], 'the job').pid;
      present(launcher.launched[0], 'the job').exit(0);
      const over = runner.wait('training', ID, AN_HOUR_MS);
      await beforeEnd?.(over);
      return present(await over, 'record');
    } finally {
      unobserve();
      const stopped = runner.stopAll();
      launcher.launched.forEach((p) => {
        p.exit(null, 'SIGTERM');
      });
      await stopped;
      await real.scheduler.stop();
    }
  }

  /** The whole record a job of `ended` ends with, failed for `reason` after its exit 0 (the review of 6db51e04, R1-ASR-002). */
  const failedFor = (reason: string): JobRecord => ({
    schema: 1,
    id: ID,
    channel: 'training',
    module: 'model_training',
    env: 'train',
    command: 'train',
    startedBy: { recipe: 'director', handle: 'director-1' },
    argumentsSha256: 'c'.repeat(64),
    peakGiB: 2,
    gpu: false,
    floorGiB: 1,
    timeoutMs: 64_800_000,
    attempt: 1,
    daemon: 'd-1',
    // The pid the fake's watch names, its process's own + 50,000 (tests/helpers/fakes.ts), as the real one names it.
    pid: present(launchedPid, 'the job launched') + 50_000,
    pidStartedAt: STARTED_AT,
    state: 'failed',
    stopAsked: null,
    startedAt: T0,
    endedAt: T0,
    progress: null,
    result: null,
    failure: { exitCode: 0, signal: null, stderrTail: '', reason },
    outputs: null,
    discarded: false,
  });

  it('a symbolic link in out/', async () => {
    const sealedOut = join(home, 'jobs', 'training', ID, 'out');
    expect(
      await ended(async (out) => {
        await writeFile(join(out, 'result.json'), '{}');
        await symlink('/etc/hosts', join(out, 'hosts'));
      }),
    ).toEqual(failedFor(`${join(sealedOut, 'hosts')} is not a regular file or a folder`));
  });

  it(
    'a 10,001st file',
    async () => {
      const sealedOut = join(home, 'jobs', 'training', ID, 'out');
      expect(
        await ended(async (out) => {
          await writeFile(join(out, 'result.json'), '{}');
          await Promise.all(Array.from({ length: 10_000 }, (_, i) => writeFile(join(out, `f${String(i)}`), '')));
        }),
      ).toEqual(failedFor(`${sealedOut} holds more than 10000 files`));
    },
    TEN_THOUSAND_MS,
  );

  it('a rename that fails: the sealed place is taken by a folder that is not empty', async () => {
    const out = join(home, 'python-work', 'model_training', 'train', 'jobs', ID, 'out');
    const sealedOut = join(home, 'jobs', 'training', ID, 'out');
    expect(
      await ended(async (jobOut, taken) => {
        await writeFile(join(jobOut, 'result.json'), '{}');
        await mkdir(taken);
        await writeFile(join(taken, 'left'), 'x');
      }),
    ).toEqual(
      failedFor(
        `${out} could not be renamed to ${sealedOut}: ENOTEMPTY: directory not empty, rename '${out}' -> '${sealedOut}'`,
      ),
    );
  });

  it('a sealing still unfinished at 1,800,000 fake ms', async () => {
    let digested = 0;
    const digesting = Promise.withResolvers<undefined>();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const out = join(home, 'python-work', 'model_training', 'train', 'jobs', ID, 'out');
    expect(
      await ended(
        (jobOut) => writeFile(join(jobOut, 'result.json'), '{}'),
        () => {
          digested += 1;
          digesting.resolve(undefined);
          return new Promise<string>(() => undefined);
        },
        async (over) => {
          await Promise.race([digesting.promise, over]);
          expect(digested).toBe(1);
          await vi.advanceTimersByTimeAsync(1_800_000);
        },
      ),
    ).toEqual(failedFor(`the sealing of ${out} did not finish in 1800000 ms`));
  });
});
