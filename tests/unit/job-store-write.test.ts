// A job's record folder is never seen without its record (docs/plans/archive/resource-scheduler.md R18). A21's jobs-b
// (2026-12-19) listed `jobs/<channel>/` while the daemon was writing a new job's first record and found its folder with
// no `job.json`: the store made the folder, then wrote the record into it. Here every call the store makes to Node's
// file system is checked, before and after it, against that rule.

import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const watch = vi.hoisted(() => {
  const state = { dir: undefined as string | undefined, seen: [] as string[] };
  /** The rule, read at once: the folder absent, or holding its record. */
  const check = (when: string): void => {
    const dir = state.dir;
    if (dir === undefined) return;
    if (existsSync(dir) && !existsSync(`${dir}/job.json`)) state.seen.push(when);
  };
  const watched = <M extends object>(module: M): M =>
    Object.fromEntries(
      Object.entries(module).map(([name, value]) => [
        name,
        // A function, not a class or constant: matches "rename"; rejects "FileHandle". Tester:
        // https://regex101.com/?regex=%5E%5Ba-z%5D&testString=rename%0AFileHandle
        typeof value === 'function' && /^[a-z]/.test(name)
          ? async (...args: unknown[]): Promise<unknown> => {
              check(`before ${name}`);
              try {
                return await (value as (...a: unknown[]) => Promise<unknown>)(...args);
              } finally {
                check(`after ${name}`);
              }
            }
          : value,
      ]),
    ) as M;
  return { state, watched };
});
vi.mock('node:fs/promises', async (importOriginal) =>
  watch.watched(await importOriginal<typeof import('node:fs/promises')>()),
);

import { parseJobRecord, serializeJobRecord, type JobRecord } from '../../src/daemon/jobs/record.js';
import { JobStore } from '../../src/daemon/jobs/store.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { RecordingLogger } from '../helpers/fakes.js';

const ID = '9f3c2a7b1d4e5f60';
/** A mode's permission bits, and the store's two modes (R18). */
const PERMISSIONS = 0o777;
const PRIVATE_DIR = 0o700;
const PRIVATE_FILE = 0o600;
/** A folder nothing can be renamed into. */
const READ_ONLY_DIR = 0o500;
/** The record's figures, as the build notes' example's. */
const PEAK_GIB = 330;
const FLOOR_GIB = 24;
const TIMEOUT_MS = 64_800_000;
const SHA256_HEX_LENGTH = 64;
const RECORD = parseJobRecord(
  'job.json',
  JSON.stringify({
    schema: 1,
    id: ID,
    channel: 'training',
    module: 'model_training',
    env: 'train',
    command: 'train',
    startedBy: { recipe: 'director', handle: 'director-1' },
    argumentsSha256: 'a'.repeat(SHA256_HEX_LENGTH),
    peakGiB: PEAK_GIB,
    gpu: true,
    floorGiB: FLOOR_GIB,
    timeoutMs: TIMEOUT_MS,
    attempt: 1,
    daemon: 'd-1',
    pid: null,
    pidStartedAt: null,
    state: 'starting',
    stopAsked: null,
    startedAt: '2026-11-25T23:40:00.000Z',
    endedAt: null,
    progress: null,
    result: null,
    failure: null,
    outputs: null,
    discarded: false,
  }),
);

describe('the store (R18): a job folder is never seen without its record', () => {
  let home: string;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'asha-job-store-'));
    watch.state.seen.length = 0;
  });
  afterEach(async () => {
    watch.state.dir = undefined;
    await rm(home, { recursive: true, force: true });
  });

  it('the first write: the folder appears with its record in it, 0700 and 0600, and staging/ keeps nothing', async () => {
    const store = new JobStore({ home, logger: new RecordingLogger() });
    const dir = store.recordDir('training', ID);
    watch.state.dir = dir;
    await store.write(RECORD);
    expect(watch.state.seen).toEqual([]);
    expect((await stat(dir)).mode & PERMISSIONS).toBe(PRIVATE_DIR);
    expect((await stat(join(dir, 'job.json'))).mode & PERMISSIONS).toBe(PRIVATE_FILE);
    expect(await readFile(join(dir, 'job.json'), 'utf8')).toBe(serializeJobRecord(RECORD));
    expect(await readdir(dir)).toEqual(['job.json']);
    expect(await readdir(join(home, 'staging'))).toEqual([]);
  });

  it('a later write replaces the record in its folder, which keeps what else it holds', async () => {
    const store = new JobStore({ home, logger: new RecordingLogger() });
    await store.write(RECORD);
    await store.writeArguments(RECORD, '{}');
    watch.state.dir = store.recordDir('training', ID);
    const running: JobRecord = { ...RECORD, state: 'running' };
    await store.write(running);
    expect(watch.state.seen).toEqual([]);
    expect(await store.read('training', ID)).toEqual(running);
    expect((await readdir(store.recordDir('training', ID))).sort(byCodeUnit)).toEqual(['arguments.json', 'job.json']);
    expect(await readdir(join(home, 'staging'))).toEqual([]);
  });

  it('a first write that fails leaves neither the folder nor anything staged, and throws what it threw', async () => {
    const store = new JobStore({ home, logger: new RecordingLogger() });
    // The channel's folder read-only: the record is staged, and its rename into place refused.
    const channelDir = join(home, 'jobs', 'training');
    await mkdir(channelDir, { recursive: true });
    await chmod(channelDir, READ_ONLY_DIR);
    try {
      // The rename's own error: matches "EACCES: permission denied, rename '/h/staging/.job-1' -> '/h/jobs/t/1'"; rejects
      // "ENOTDIR: not a directory, mkdir '/h/jobs/t'". Tester:
      // https://regex101.com/?regex=%5EEACCES%3A%20permission%20denied%2C%20rename%20%27&testString=EACCES%3A%20permission%20denied%2C%20rename%20%27%2Fh%2Fstaging%2F.job-1%27%20-%3E%20%27%2Fh%2Fjobs%2Ft%2F1%27%0AENOTDIR%3A%20not%20a%20directory%2C%20mkdir%20%27%2Fh%2Fjobs%2Ft%27
      await expect(store.write(RECORD)).rejects.toThrow(/^EACCES: permission denied, rename '/);
    } finally {
      await chmod(channelDir, PRIVATE_DIR);
    }
    expect(existsSync(store.recordDir('training', ID))).toBe(false);
    expect(await readdir(join(home, 'staging'))).toEqual([]);
  });
});
