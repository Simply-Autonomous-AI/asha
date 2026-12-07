// The daemon says it is stopping (docs/plans/archive/debt-paydown.md R14, A12; debt D21): its stop rewrites daemon.json with
// `stopping: true` before the control API starts answering 503, keeps it through the stop, and removes it as its last
// step, after daemon.lock is released. A write that fails is logged and the stop goes on as before R14.

import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { markStopping, removeOwnDaemonFile, startDaemon } from '../../src/daemon/compose.js';
import { harnessPaths } from '../../src/shared/paths.js';
import {
  FakeModelServer,
  FakeRuntime,
  FakeStore,
  REAL_STATE,
  FAKE_VM,
  TEST_LIFETIME,
  fixtureRoot,
  FAKE_PROCESSES,
  NO_DATASET_HOST,
} from '../helpers/daemon-fakes.js';
import { ManualSchedule, RecordingLogger } from '../helpers/fakes.js';
import { portalStub } from '../helpers/portal-folders.js';

/** Told of every file removal through node:fs/promises — `unlink` (the lock's release) and `rm` (daemon.json's) — while set. */
const removals = vi.hoisted(() => ({ seen: undefined as ((how: 'unlink' | 'rm', path: string) => void) | undefined }));

// The real unlink and rm, each removal told first: the stop's last two steps can then be seen in their order.
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>();
  return {
    ...actual,
    unlink: (path: Parameters<typeof actual.unlink>[0]) => {
      removals.seen?.('unlink', String(path));
      return actual.unlink(path);
    },
    rm: (path: Parameters<typeof actual.rm>[0], options?: Parameters<typeof actual.rm>[1]) => {
      removals.seen?.('rm', String(path));
      return actual.rm(path, options);
    },
  };
});

describe('markStopping (R14)', () => {
  it('writes the stopping file, then sets the flag', async () => {
    const order: string[] = [];
    const logger = new RecordingLogger();
    await markStopping({
      logger,
      write: () => {
        order.push('write');
      },
      remove: () => {
        order.push('remove');
        return Promise.resolve();
      },
      setStopping: () => {
        order.push('flag');
      },
    });
    expect([order, logger.entries]).toEqual([['write', 'flag'], []]);
  });

  it('a write that throws logs daemon.stopping_file_failed, sets the flag, and removes the file as before R14', async () => {
    const order: string[] = [];
    const logger = new RecordingLogger();
    const failure = Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    await markStopping({
      logger,
      write: () => {
        order.push('write');
        throw failure;
      },
      remove: () => {
        order.push('remove');
        return Promise.resolve();
      },
      setStopping: () => {
        order.push('flag');
      },
    });
    expect(order).toEqual(['write', 'flag', 'remove']);
    expect(logger.entries).toEqual([
      { level: 'error', event: 'daemon.stopping_file_failed', fields: { error: failure } },
    ]);
  });
});

describe('removeOwnDaemonFile (R14; completion review, finding 15)', () => {
  it("removes daemon.json while it is this daemon's, leaves a new daemon's, and takes a missing one as removed", async () => {
    const dir = await mkdtemp(join(tmpdir(), 'asha-own-'));
    const file = join(dir, 'daemon.json');
    await writeFile(file, JSON.stringify({ pid: 4242, port: 1, credential: 'c', stopping: true }));
    await removeOwnDaemonFile(file, 4242);
    await expect(stat(file)).rejects.toThrow('ENOENT');
    await removeOwnDaemonFile(file, 4242);
    await writeFile(file, JSON.stringify({ pid: 5151, port: 2, credential: 'd' }));
    await removeOwnDaemonFile(file, 4242);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ pid: 5151, port: 2, credential: 'd' });
  });

  it("removes a daemon.json that names no daemon's pid: not JSON, or JSON but no object (null among them: R2-COVERAGE-003), or an object without one", async () => {
    const dir = await mkdtemp(join(tmpdir(), 'asha-own-'));
    const file = join(dir, 'daemon.json');
    // What the folder holds after each removal: nothing.
    const left: [string, string[]][] = [];
    for (const content of ['{"pid": 4242', 'null', '5151', '"daemon"', '[5151]', '{"port": 1}']) {
      await writeFile(file, content);
      await removeOwnDaemonFile(file, 4242);
      left.push([content, await readdir(dir)]);
    }
    expect(left).toEqual([
      ['{"pid": 4242', []],
      ['null', []],
      ['5151', []],
      ['"daemon"', []],
      ['[5151]', []],
      ['{"port": 1}', []],
    ]);
  });

  it("fails with the read's error, and removes nothing, when daemon.json cannot be read for any reason but its absence", async () => {
    const dir = await mkdtemp(join(tmpdir(), 'asha-own-'));
    const file = join(dir, 'daemon.json');
    // A directory in its place: readFile fails EISDIR.
    await mkdir(file);
    const failure = (await removeOwnDaemonFile(file, 4242).then(
      () => undefined,
      (error: unknown) => error,
    )) as NodeJS.ErrnoException;
    expect([failure.message, failure.code, failure.syscall, (await stat(file)).isDirectory()]).toEqual([
      'EISDIR: illegal operation on a directory, read',
      'EISDIR',
      'read',
      true,
    ]);
  });
});

describe("a real daemon's stop (R14)", () => {
  it('holds daemon.json with stopping: true through the stop, then removes it after the lock', async () => {
    const home = await mkdtemp(join(tmpdir(), 'asha-stopping-'));
    const paths = harnessPaths({ ASHA_HOME: home });
    const runtime = new FakeRuntime('127.0.0.1');
    const modelServer = new FakeModelServer('http://127.0.0.1:1');
    const store = new FakeStore();
    const logger = new RecordingLogger();
    const schedule = new ManualSchedule();
    const daemon = await startDaemon({
      paths,
      root: await fixtureRoot(),
      version: 't',
      build: 't',
      pid: process.pid,
      logger,
      dependencies: {
        ...FAKE_PROCESSES,
        datasetHost: NO_DATASET_HOST,
        runtime,
        modelServer,
        store,
        ...REAL_STATE,
        ...FAKE_VM,
        fetch,
      },
      heartbeatMs: 1_000,
      chatTimeoutMs: 1_000,
      schedule: schedule.schedule,
      lifetime: TEST_LIFETIME,
      portal: await portalStub(),
    });
    // The start armed one timer: the lifetime's model check, every LIFETIME_CHECK_MS (TEST_LIFETIME's).
    expect(schedule.pending()).toEqual([60_000]);
    const running = JSON.parse(await readFile(paths.daemonFile, 'utf8')) as Record<string, unknown>;
    // The stop's reclaim is held, so the file can be read mid-stop.
    let releaseReclaim!: () => void;
    const held = new Promise<void>((resolve) => (releaseReclaim = resolve));
    let reached!: () => void;
    const atReclaim = new Promise<void>((resolve) => (reached = resolve));
    const reclaim = runtime.reclaim.bind(runtime);
    runtime.reclaim = async () => {
      reached();
      await held;
      return reclaim();
    };
    const stopped = daemon.stop();
    await atReclaim;
    // The stop cleared the lifetime's check as it began (compose.ts's requestStop): nothing of the daemon's armed.
    expect(schedule.pending()).toEqual([]);
    expect(JSON.parse(await readFile(paths.daemonFile, 'utf8'))).toEqual({ ...running, stopping: true });
    expect(((await stat(paths.daemonFile)).mode & 0o777).toString(8)).toBe('600');
    await stat(paths.daemonLock);
    // From here, each removal of daemon.lock or daemon.json, in order, with whether the other was still there then.
    const removed: [string, string, boolean][] = [];
    const otherOf = new Map([
      [paths.daemonLock, paths.daemonFile],
      [paths.daemonFile, paths.daemonLock],
    ]);
    removals.seen = (how, path) => {
      const other = otherOf.get(path);
      if (other !== undefined) removed.push([how, path, existsSync(other)]);
    };
    try {
      releaseReclaim();
      await stopped;
    } finally {
      removals.seen = undefined;
    }
    // The lock was released (its file unlinked) while daemon.json was still there; then daemon.json was removed, the
    // lock already gone: the file goes last (R14).
    expect(removed).toEqual([
      ['unlink', paths.daemonLock, true],
      ['rm', paths.daemonFile, false],
    ]);
    await expect(stat(paths.daemonFile)).rejects.toThrow('ENOENT');
    await expect(stat(paths.daemonLock)).rejects.toThrow('ENOENT');
    // Nothing armed after the stop either: the portal's and the refusals' logs, flushed by it, schedule nothing.
    expect(schedule.pending()).toEqual([]);
    // The whole log, in order: the port is the one it answered, the runId 8 random hex (its form alone is knowable).
    expect(logger.entries).toEqual([
      {
        level: 'info',
        event: 'daemon.started',
        fields: {
          pid: process.pid,
          port: daemon.port,
          version: 't',
          build: 't',
          home,
          runId: expect.stringMatching(/^[0-9a-f]{8}$/) as unknown,
        },
      },
      { level: 'info', event: 'daemon.stop_requested', fields: { source: 'call' } },
      { level: 'info', event: 'daemon.stopping', fields: {} },
      { level: 'info', event: 'daemon.stopped', fields: {} },
    ]);
    // The fakes: the runtime reclaimed at the start (before the prune) and once at the stop; the model servers were
    // swept once and stopped once, and nothing was served, leased, held, unloaded or ensured.
    expect({
      calls: runtime.calls,
      reclaims: runtime.reclaims,
      starts: runtime.starts,
      reclaimed: modelServer.reclaimed,
      stopped: modelServer.stopped,
      served: modelServer.served,
      leased: modelServer.leased,
      holds: modelServer.holds,
      unloadCalls: modelServer.unloadCalls,
      stoppedIdle: modelServer.stoppedIdle,
      ensured: store.ensured,
    }).toEqual({
      calls: ['reclaim', 'pruneImages', 'reclaim'],
      reclaims: 2,
      starts: [],
      reclaimed: 1,
      stopped: 1,
      served: [],
      leased: [],
      holds: [],
      unloadCalls: [],
      stoppedIdle: [],
      ensured: [],
    });
  });
});
