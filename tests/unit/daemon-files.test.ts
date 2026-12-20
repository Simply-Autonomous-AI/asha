// The daemon's files and home (docs/plans/archive/control-api-auth.md R2, A3): a new home is
// 0700, an existing one keeps its mode; daemon.json is written 0600 by create-and-rename
// with a fresh credential at every start, and removed at stop. Also the helpers behind it.

import { chmod, mkdir, mkdtemp, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { Server } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { startDaemon, stopDaemon } from '../../src/daemon/compose.js';
import { writePrivateFile, writePrivateFileSync } from '../../src/daemon/private-file/index.js';
import { ExecCommandRunner } from '../../src/daemon/process/index.js';
import { RefusalLog, type Refusal } from '../../src/daemon/refusal-log/index.js';
import { createDaemonServer, type DaemonServerProps } from '../../src/daemon/server.js';
import { present } from '../../src/shared/assert-present.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { ensureHome, harnessPaths } from '../../src/shared/paths.js';
import {
  FakeModelServer,
  FakeRuntime,
  FakeStore,
  REAL_STATE,
  FAKE_VM,
  TEST_LIFETIME,
  fixtureRoot,
  NO_BOOT_ENSURE,
  FAKE_PROCESSES,
  NO_DATASET_HOST,
} from '../helpers/daemon-fakes.js';
import { ManualSchedule, RecordingLogger } from '../helpers/fakes.js';
import { portalStub } from '../helpers/portal-folders.js';

// randomBytes is the real one, recorded, so a test can hand writePrivateFile its temporary's name (8 bytes) and know it,
// and read what a start drew from it: its credential and its runId (control-api-auth R2; agent-files R10).
const crypto = vi.hoisted(() => ({ real: undefined as unknown as typeof import('node:crypto').randomBytes }));
vi.mock('node:crypto', async (original) => {
  const actual = await original<typeof import('node:crypto')>();
  crypto.real = actual.randomBytes;
  return { ...actual, randomBytes: vi.fn(actual.randomBytes) };
});

/** The hex of each draw of `size` bytes from node:crypto's randomBytes since the last start (or mockClear), in order. */
function drawn(size: number): string[] {
  const { calls, results } = vi.mocked(randomBytes).mock;
  return calls.flatMap((call, i) => (call[0] === size ? [(results[i]?.value as Buffer).toString('hex')] : []));
}

/**
 * Scripts every 4-byte draw from here, in turn, to the next of `hex` (each 8 hex); every other draw stays the real one.
 * A start draws 4 bytes twice: daemon.lock's own file name first (pid-lock.ts), then the runId (compose.ts).
 */
function scriptFourByteDraws(hex: string[]): void {
  const queue = [...hex];
  vi.mocked(randomBytes).mockImplementation((size: number) =>
    size === 4 ? Buffer.from(present(queue.shift(), 'a scripted 4-byte draw'), 'hex') : crypto.real(size),
  );
}

afterEach(() => {
  vi.mocked(randomBytes).mockImplementation(crypto.real);
});

/**
 * Each double's record after a whole start and stop that went as ever: the runtime's calls; the model servers swept
 * once and stopped once, none served, leased, held, unloaded or stopped idle; no model fetched; no timer left armed
 * (the lifetime's model check, armed at the start, cancelled by the stop); no warning or error.
 */
const AS_EVER = [['reclaim', 'pruneImages', 'reclaim'], 1, 1, [], [], [], 0, [], [], [], [], []];

/** What a start arms on its schedule (TEST_LIFETIME's): the lifetime's model check, every LIFETIME_CHECK_MS. */
const ARMED = [60_000];

/** A path's permission bits, as `ls` would show them in octal: '0600'. */
const mode = async (path: string) => `0${((await stat(path)).mode & 0o777).toString(8)}`;

/** A whole run's record, in AS_EVER's order: every double's interactions, the timers still armed, every warning or error. */
const record = (run: {
  runtime: FakeRuntime;
  modelServer: FakeModelServer;
  store: FakeStore;
  schedule: ManualSchedule;
  logger: RecordingLogger;
}) => [
  run.runtime.calls,
  run.modelServer.reclaimed,
  run.modelServer.stopped,
  run.modelServer.served,
  run.modelServer.leased,
  run.modelServer.holds,
  run.modelServer.held,
  run.modelServer.unloadCalls,
  run.modelServer.stoppedIdle,
  run.store.ensured,
  run.schedule.pending(),
  run.logger.entries.filter((e) => e.level !== 'info'),
];

/**
 * Records each listen of a net.Server (the control server is one) into `order` with its port and host, as it is
 * called, then listens as ever; the returned function puts listen back.
 */
function recordListens(order: string[]): () => void {
  const realListen = Object.getOwnPropertyDescriptor(Server.prototype, 'listen')?.value as (
    this: Server,
    ...args: unknown[]
  ) => Server;
  const listen = vi.spyOn(Server.prototype, 'listen').mockImplementation(function (this: Server, ...args: unknown[]) {
    order.push(`listen ${String(args[0])} ${String(args[1])}`);
    return realListen.apply(this, args);
  });
  return () => {
    listen.mockRestore();
  };
}

/** A started daemon of `home`; its randomBytes draws (`drawn`) are this start's alone. */
async function start(home: string, reclaimVolumes = 0, modelServer = new FakeModelServer('http://127.0.0.1:1')) {
  const logger = new RecordingLogger();
  const runtime = new FakeRuntime('127.0.0.1');
  const store = new FakeStore();
  const schedule = new ManualSchedule();
  // What the start's reclaim reports removed: a dead run's volumes (agent-files R10a).
  runtime.reclaimVolumes = reclaimVolumes;
  vi.mocked(randomBytes).mockClear();
  const daemon = await startDaemon({
    paths: harnessPaths({ ASHA_HOME: home }),
    root: await fixtureRoot(),
    version: 't',
    build: 't',
    pid: process.pid,
    logger,
    dependencies: {
      ...FAKE_PROCESSES,
      runtime,
      modelServer,
      store,
      ...REAL_STATE,
      ...FAKE_VM,
      fetch,
      datasetHost: NO_DATASET_HOST,
    },
    heartbeatMs: 1_000,
    chatTimeoutMs: 1_000,
    schedule: schedule.schedule,
    lifetime: TEST_LIFETIME,
    portal: await portalStub(),
  });
  return { daemon, logger, runtime, modelServer, store, schedule };
}

describe('the daemon home and daemon.json (A3)', () => {
  it('creates a new home 0700, and writes daemon.json 0600 with a fresh credential that the daemon accepts', async () => {
    const home = join(await mkdtemp(join(tmpdir(), 'asha-files-')), 'new', 'home');

    const run = await start(home);
    const { daemon, runtime, modelServer } = run;
    try {
      expect(await mode(home)).toBe('0700');
      const file = join(home, 'daemon.json');
      expect(await mode(file)).toBe('0600');
      const content = JSON.parse(await readFile(file, 'utf8')) as { pid: number; port: number; credential: string };
      expect(Object.keys(content).sort(byCodeUnit)).toEqual(['credential', 'pid', 'port']);
      expect(content.pid).toBe(process.pid);
      expect(content.port).toBe(daemon.port);
      // The credential is the start's first 32-byte draw from node:crypto's CSPRNG (R2: at least 128 bits), as hex; the
      // second is the relay's own credential (docs/plans/chat.md R4), which daemon.json does not hold: it is written
      // nowhere. The third, and the start's only other, is the key the website's proofs answer an unknown proof under
      // (apps/direct-proof.ts; chat part 2, T10), held in memory alone.
      const [credential, relay, unknownProof] = drawn(32);
      expect(drawn(32)).toEqual([content.credential, relay, unknownProof]);
      expect(content.credential).toMatch(/^[0-9a-f]{64}$/);
      expect(relay).toMatch(/^[0-9a-f]{64}$/);
      expect(relay).not.toBe(credential);
      expect(unknownProof).toMatch(/^[0-9a-f]{64}$/);
      expect(new Set([credential, relay, unknownProof]).size).toBe(3);
      expect(await readFile(file, 'utf8')).not.toContain(present(relay, "the relay's credential"));
      expect(await readFile(file, 'utf8')).not.toContain(present(unknownProof, "the proofs' key"));
      // Both are accepted, each as itself: the relay's on the control API's routes, as the control credential is.
      for (const bearer of [content.credential, present(relay, "the relay's credential")]) {
        const answer = await fetch(`http://127.0.0.1:${String(daemon.port)}/v1/health`, {
          headers: { authorization: `Bearer ${bearer}` },
        });
        expect(answer.status).toBe(200);
      }
      // What a dead daemon of this home left in the runtime is reclaimed before anything else, then its model servers;
      // then asha's old image versions are pruned (debt-paydown-2 R1).
      expect(runtime.calls).toEqual(['reclaim', 'pruneImages']);
      expect(modelServer.reclaimed).toBe(1);
      expect(run.schedule.pending()).toEqual(ARMED);
    } finally {
      await daemon.stop();
    }
    await expect(stat(join(home, 'daemon.json'))).rejects.toThrow('ENOENT');
    // The stop's reclaim, and the model servers stopped once; no model fetched, no timer left, no warning or error.
    expect(record(run)).toEqual(AS_EVER);
  });

  it("keeps an existing home's mode, replaces a stale 0644 daemon.json, ignores a leftover temporary file, and changes the credential at every start", async () => {
    const home = await mkdtemp(join(tmpdir(), 'asha-files-'));
    await chmod(home, 0o755);
    const file = join(home, 'daemon.json');
    await writeFile(file, JSON.stringify({ pid: 1, port: 1 }), { mode: 0o644 });
    await chmod(file, 0o644);
    const leftover = join(home, '.daemon.json.99999.0123456789abcdef.tmp');
    await writeFile(leftover, 'half');

    // The whole replaced file: this daemon's pid and port, and a fresh credential, the start's one 32-byte draw —
    // nothing of the stale { pid: 1, port: 1 } kept.
    const first = await start(home);
    expect(first.schedule.pending()).toEqual(ARMED);
    const one = JSON.parse(await readFile(file, 'utf8')) as { credential: string };
    const [credential] = drawn(32);
    expect(one).toStrictEqual({ pid: process.pid, port: first.daemon.port, credential });
    expect(await mode(file)).toBe('0600');
    expect(await mode(home)).toBe('0755');
    await first.daemon.stop();
    await expect(stat(file)).rejects.toThrow('ENOENT');

    const second = await start(home);
    const two = JSON.parse(await readFile(file, 'utf8')) as { credential: string };
    expect(two).toStrictEqual({ pid: process.pid, port: second.daemon.port, credential: drawn(32)[0] });
    await second.daemon.stop();

    // Each run asked its runtime for the start's reclaim, the prune and the stop's reclaim, swept its model servers once
    // and stopped them once, fetched no model — and logged no warning or error.
    expect([record(first), record(second)]).toEqual([AS_EVER, AS_EVER]);

    expect(two.credential).not.toBe(one.credential);
    expect(await readFile(leftover, 'utf8')).toBe('half');
    // No temporary file of its own is left behind.
    expect((await readdir(home)).filter((f) => f.endsWith('.tmp'))).toEqual([
      '.daemon.json.99999.0123456789abcdef.tmp',
    ]);
  });

  it('the server cannot be created without the credential: it exists before listen', () => {
    const props = {} as Omit<DaemonServerProps, 'credential'>;
    // @ts-expect-error — `credential` is a required prop of createDaemonServer (checked by the typecheck step).
    const make = () => createDaemonServer(props);
    expect(make).toBeTypeOf('function');
  });
});

describe('ensureHome and homeId', () => {
  it('creates missing parents too, and leaves an existing home as it is', async () => {
    const base = await mkdtemp(join(tmpdir(), 'asha-home-'));
    const paths = harnessPaths({ ASHA_HOME: join(base, 'a', 'b') });
    await ensureHome(paths);
    expect(await mode(paths.home)).toBe('0700');
    await chmod(paths.home, 0o750);
    await ensureHome(paths);
    expect(await mode(paths.home)).toBe('0750');
  });

  it('is the first 8 hex characters of the sha256 of the absolute home, and names model-server.key', () => {
    // Literals, from `printf '<home>' | shasum -a 256` (2026-10-23): sha256('/x/y') is 62b0ea75…, and
    // sha256('/opt/asha') is 83849c58….
    expect(harnessPaths({ ASHA_HOME: '/x/y' }).homeId).toBe('62b0ea75');
    expect(harnessPaths({ ASHA_HOME: '/opt/asha' }).homeId).toBe('83849c58');
    // A relative home is hashed as its absolute spelling, never as written.
    expect(harnessPaths({ ASHA_HOME: 'relative/home' }).homeId).toBe(
      harnessPaths({ ASHA_HOME: resolve('relative/home') }).homeId,
    );
    expect(harnessPaths({ ASHA_HOME: '/x/y' }).modelServerKey).toBe('/x/y/model-server.key');
  });
});

/**
 * A failed rename of writePrivateFile's temporary over `target`, a folder that holds an entry: the temporary named by
 * the 8 bytes `hex`, and rename(2)'s error for a file renamed over a folder, EISDIR ("new is a directory, but old is
 * not a directory", darwin's `man 2 rename`; the gate runs on macos-15), with the fields Node 22.13.1 gives it — read
 * from `rename` and `renameSync` over a non-empty folder on this Mac, 2026-10-23.
 */
function renamedOverFolder(target: string, hex: string): Error {
  const temp = join(dirname(target), `.${basename(target)}.${String(process.pid)}.${hex}.tmp`);
  return Object.assign(new Error(`EISDIR: illegal operation on a directory, rename '${temp}' -> '${target}'`), {
    errno: -21,
    code: 'EISDIR',
    syscall: 'rename',
    path: temp,
    dest: target,
  });
}

/** Hands writePrivateFile's next randomBytes draw `hex`, forgetting every draw before it. */
function nextDraw(hex: string): void {
  vi.mocked(randomBytes).mockClear();
  vi.mocked(randomBytes).mockReturnValueOnce(Buffer.from(hex, 'hex') as never);
}

describe('writePrivateFile', () => {
  it('writes 0600 over a 0644 file by rename, leaving no temporary file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'asha-private-'));
    const target = join(dir, 'secret');
    await writeFile(target, 'old', { mode: 0o644 });
    await writePrivateFile(target, 'new\n');
    expect(await readFile(target, 'utf8')).toBe('new\n');
    expect(await mode(target)).toBe('0600');
    expect(await readdir(dir)).toEqual(['secret']);
  });

  it('fails loudly, leaving no temporary file, when the rename cannot happen', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'asha-private-'));
    await mkdir(join(dir, 'secret', 'inside'), { recursive: true });
    nextDraw('0123456789abcdef');
    await expect(writePrivateFile(join(dir, 'secret'), 'x')).rejects.toStrictEqual(
      renamedOverFolder(join(dir, 'secret'), '0123456789abcdef'),
    );
    expect(vi.mocked(randomBytes).mock.calls).toEqual([[8]]);
    expect(await readdir(dir)).toEqual(['secret']);
  });
});

/**
 * A temporary another writer holds at the name writePrivateFile draws next ('0123456789abcdef'), beside `target`, and
 * open(2)'s error for it under 'wx', EEXIST, with the fields Node gives it (a failed open: errno, code, syscall, path).
 */
async function heldTemporary(target: string): Promise<{ temp: string; refused: Error }> {
  const temp = join(dirname(target), `.${basename(target)}.${String(process.pid)}.0123456789abcdef.tmp`);
  await writeFile(temp, 'theirs');
  nextDraw('0123456789abcdef');
  const refused = Object.assign(new Error(`EEXIST: file already exists, open '${temp}'`), {
    errno: -17,
    code: 'EEXIST',
    syscall: 'open',
    path: temp,
  });
  return { temp, refused };
}

describe("a temporary another writer holds (control-api-auth R2: opened 'wx')", () => {
  it('writePrivateFile fails EEXIST on it, leaving it and the target as they were', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'asha-private-'));
    const target = join(dir, 'secret');
    await writeFile(target, 'old');
    const { temp, refused } = await heldTemporary(target);
    await expect(writePrivateFile(target, 'new\n')).rejects.toStrictEqual(refused);
    expect([await readFile(temp, 'utf8'), await readFile(target, 'utf8')]).toEqual(['theirs', 'old']);
    expect(vi.mocked(randomBytes).mock.calls).toEqual([[8]]);
  });

  it('writePrivateFileSync throws EEXIST on it, leaving it and the target as they were', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'asha-private-'));
    const target = join(dir, 'secret');
    await writeFile(target, 'old');
    const { temp, refused } = await heldTemporary(target);
    let thrown: unknown;
    try {
      writePrivateFileSync(target, 'new\n');
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toStrictEqual(refused);
    expect([await readFile(temp, 'utf8'), await readFile(target, 'utf8')]).toEqual(['theirs', 'old']);
    expect(vi.mocked(randomBytes).mock.calls).toEqual([[8]]);
  });
});

describe('writePrivateFileSync (debt-paydown R14)', () => {
  it('writes 0600 over a 0644 file by rename, leaving no temporary file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'asha-private-'));
    const target = join(dir, 'secret');
    await writeFile(target, 'old', { mode: 0o644 });
    writePrivateFileSync(target, 'new\n');
    expect(await readFile(target, 'utf8')).toBe('new\n');
    expect(await mode(target)).toBe('0600');
    expect(await readdir(dir)).toEqual(['secret']);
  });

  it('fails loudly, leaving no temporary file, when the rename cannot happen', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'asha-private-'));
    await mkdir(join(dir, 'secret', 'inside'), { recursive: true });
    nextDraw('fedcba9876543210');
    let thrown: unknown;
    try {
      writePrivateFileSync(join(dir, 'secret'), 'x');
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toStrictEqual(renamedOverFolder(join(dir, 'secret'), 'fedcba9876543210'));
    expect(vi.mocked(randomBytes).mock.calls).toEqual([[8]]);
    expect(await readdir(dir)).toEqual(['secret']);
  });
});

describe('RefusalLog', () => {
  const refusal = { reason: 'credential_missing', api: 'v1', method: 'GET', path: '/v1/health' } as const;
  /** The one record RefusalLog writes, whole: the refusal's method, path, reason and API, and its count. */
  const refused = (r: Refusal, count: number) => ({
    level: 'warn',
    event: 'http.refused',
    fields: { method: r.method, path: r.path, reason: r.reason, api: r.api, count },
  });

  it('logs the first at once, counts the rest of the window, and keeps windows per reason and API', () => {
    const logger = new RecordingLogger();
    const clock = new ManualSchedule();
    const log = new RefusalLog({ logger, schedule: clock.schedule, windowMs: 1_000 });
    // The window's key is the reason and the API together: the same reason on another API, and another reason on the
    // same API, each open their own window (logged at once), as does a refusal differing in both.
    const counted = { ...refusal, path: '/v1/channel' } as const;
    const otherApi = { ...refusal, api: 'agent', path: '/agent/v1/channel' } as const;
    const otherReason = { ...refusal, reason: 'credential_invalid', path: '/v1/agents' } as const;
    const otherBoth = { ...refusal, api: 'other', reason: 'origin_forbidden', path: '/' } as const;

    log.record(refusal);
    log.record(counted);
    log.record(otherApi);
    log.record(otherReason);
    log.record(otherBoth);
    expect(logger.entries).toEqual([
      refused(refusal, 1),
      refused(otherApi, 1),
      refused(otherReason, 1),
      refused(otherBoth, 1),
    ]);
    expect(clock.pending()).toEqual([1_000, 1_000, 1_000, 1_000]);
    // The windows end: the one that counted logs its count, with the last refusal's method and path, and opens again;
    // the rest close for good. The reopened one then closes with nothing counted.
    clock.fire();
    expect(clock.pending()).toEqual([1_000]);
    clock.fire();
    expect(clock.pending()).toEqual([]);
    log.record(refusal);

    expect(logger.entries).toEqual([
      refused(refusal, 1),
      refused(otherApi, 1),
      refused(otherReason, 1),
      refused(otherBoth, 1),
      refused(counted, 1),
      refused(refusal, 1),
    ]);
  });

  // Completion review F4: a refusal right after a window that had refusals is not "after a quiet second", so it is
  // counted in a new window, not logged at once; otherwise a flood costs two records per key per window.
  it('keeps counting in a new window when refusals continue past a window that had some', () => {
    const logger = new RecordingLogger();
    const clock = new ManualSchedule();
    const log = new RefusalLog({ logger, schedule: clock.schedule, windowMs: 1_000 });
    const second = { ...refusal, method: 'POST', path: '/v1/channel' } as const;
    const third = { ...refusal, method: 'DELETE', path: '/v1/agents/hewo-1' } as const;
    const fourth = { ...refusal, method: 'PUT', path: '/v1/channel/space' } as const;
    log.record(refusal);
    log.record(second);
    clock.fire();
    expect(logger.entries).toEqual([refused(refusal, 1), refused(second, 1)]);
    expect(clock.pending()).toEqual([1_000]);

    // Counted in the new window, not logged at once; the window's record carries the last one's method and path.
    log.record(third);
    log.record(fourth);
    expect(logger.entries).toEqual([refused(refusal, 1), refused(second, 1)]);
    clock.fire();
    expect(logger.entries).toEqual([refused(refusal, 1), refused(second, 1), refused(fourth, 2)]);
    expect(clock.pending()).toEqual([1_000]);

    // A window with nothing counted closes for good: the next refusal is after a quiet window and is logged at once.
    clock.fire();
    expect(clock.pending()).toEqual([]);
    log.record(third);
    expect(logger.entries).toEqual([refused(refusal, 1), refused(second, 1), refused(fourth, 2), refused(third, 1)]);
  });

  it('flush logs pending counts and cancels every window', () => {
    const logger = new RecordingLogger();
    const clock = new ManualSchedule();
    const log = new RefusalLog({ logger, schedule: clock.schedule, windowMs: 1_000 });
    const second = { ...refusal, method: 'POST', path: '/v1/channel' } as const;
    const third = { ...refusal, method: 'DELETE', path: '/v1/agents/hewo-1' } as const;
    // A second key, its window holding nothing counted: flush cancels it and logs nothing for it.
    const quiet = { ...refusal, api: 'agent', reason: 'token_missing', path: '/agent/v1/messages' } as const;
    log.record(refusal);
    log.record(second);
    log.record(third);
    log.record(quiet);
    expect(clock.pending()).toEqual([1_000, 1_000]);
    log.flush();
    // The count of the window that had some, carrying the last one's method and path.
    expect(logger.entries).toEqual([refused(refusal, 1), refused(quiet, 1), refused(third, 2)]);
    expect(clock.pending()).toEqual([]);
    log.flush();
    expect(logger.entries).toEqual([refused(refusal, 1), refused(quiet, 1), refused(third, 2)]);
    // Every window is closed: the next refusal is logged at once.
    log.record(second);
    expect(logger.entries).toEqual([refused(refusal, 1), refused(quiet, 1), refused(third, 2), refused(second, 1)]);
  });
});

describe('ExecCommandRunner standard input', () => {
  it('writes stdin to the command and closes it', async () => {
    const result = await new ExecCommandRunner().run('sh', ['-s'], {
      timeoutMs: 5_000,
      stdin: 'echo "from stdin: $((1 + 2))"\n',
    });
    expect(result).toEqual({ code: 0, stdout: 'from stdin: 3\n', stderr: '' });
  });

  it('returns a non-zero exit as data, with the script output', async () => {
    const result = await new ExecCommandRunner().run('sh', ['-s'], {
      timeoutMs: 5_000,
      stdin: 'echo oops >&2\nexit 3\n',
    });
    expect(result).toEqual({ code: 3, stdout: '', stderr: 'oops\n' });
  });
});

describe("the channel file spaces at a daemon's start and stop (agent-files R10, R10a; A8, A11)", () => {
  const filesRecords = (logger: RecordingLogger) => logger.entries.filter((e) => e.event.startsWith('files.'));

  /**
   * A whole start and stop's log, every record in order, with the 2 volumes reclaimed at the `start` or the `stop`, or
   * none: the port is the one the daemon answered, and the runId the start's last 4-byte draw (after daemon.lock's).
   */
  const wholeRun = (home: string, port: number, removedAt: 'start' | 'stop' | 'none', runId = drawn(4)[1]) => {
    return [
      ...(removedAt === 'start' ? [{ level: 'warn', event: 'files.stale_space_removed', fields: { volumes: 2 } }] : []),
      {
        level: 'info',
        event: 'daemon.started',
        fields: { pid: process.pid, port, version: 't', build: 't', home, runId },
      },
      { level: 'info', event: 'daemon.stop_requested', fields: { source: 'call' } },
      { level: 'info', event: 'daemon.stopping', fields: {} },
      ...(removedAt === 'stop' ? [{ level: 'info', event: 'files.space_removed', fields: { volumes: 2 } }] : []),
      { level: 'info', event: 'daemon.stopped', fields: {} },
    ];
  };

  it('two starts of one home draw different runIds, 8 hex each, logged on daemon.started', async () => {
    const home = await mkdtemp(join(tmpdir(), 'asha-run-'));
    // Each start's two 4-byte draws, scripted: daemon.lock's own file's, then the runId.
    scriptFourByteDraws(['a0a0a0a0', '0a1b2c3d', 'b0b0b0b0', '4e5f6071']);
    const runs = [];
    for (let i = 0; i < 2; i += 1) {
      const run = await start(home);
      const armed = run.schedule.pending();
      await run.daemon.stop();
      runs.push({ run, armed, fourByteDraws: drawn(4) });
    }
    // Each runId is that start's own draw from randomBytes, logged on its daemon.started: the whole log of each run, and
    // each run's doubles as ever.
    expect(runs.map(({ fourByteDraws }) => fourByteDraws)).toEqual([
      ['a0a0a0a0', '0a1b2c3d'],
      ['b0b0b0b0', '4e5f6071'],
    ]);
    expect(runs.map(({ run }) => run.logger.entries)).toEqual([
      wholeRun(home, present(runs[0], 'the first run').run.daemon.port, 'none', '0a1b2c3d'),
      wholeRun(home, present(runs[1], 'the second run').run.daemon.port, 'none', '4e5f6071'),
    ]);
    expect(runs.map(({ armed }) => armed)).toEqual([ARMED, ARMED]);
    expect(runs.map(({ run }) => record(run))).toEqual([AS_EVER, AS_EVER]);
  });

  it("a start whose reclaim removed 2 of a dead run's volumes logs files.stale_space_removed {volumes: 2} at warn; a stop removing none logs no files record", async () => {
    const home = await mkdtemp(join(tmpdir(), 'asha-run-'));
    const run = await start(home, 2);
    const { daemon, logger, runtime } = run;
    runtime.reclaimVolumes = 0;
    await daemon.stop();
    expect(logger.entries).toEqual(wholeRun(home, daemon.port, 'start'));
    // The reclaim ran once at the start, before the prune, and once at the stop; every other double as ever, the one
    // warning the stale spaces'.
    expect(record(run)).toEqual([...AS_EVER.slice(0, -1), [logger.entries[0]]]);
  });

  it('a start removing none logs no files record; a stop removing 2 logs files.space_removed {volumes: 2} at info', async () => {
    const home = await mkdtemp(join(tmpdir(), 'asha-run-'));
    const run = await start(home);
    const { daemon, logger, runtime } = run;
    expect(filesRecords(logger)).toEqual([]);
    runtime.reclaimVolumes = 2;
    await daemon.stop();
    expect(logger.entries).toEqual(wholeRun(home, daemon.port, 'stop'));
    expect(record(run)).toEqual(AS_EVER);
  });

  it("a stop whose reclaim failed on a volume logs daemon.reclaim_failed naming it, still waits for approved calls, stops the model servers, closes the traces, releases the lock and removes daemon.json, in the success path's order, then fails", async () => {
    const logger = new RecordingLogger();
    // Every double the stop is handed, recorded into one list: each step once, in order (the success path's order is
    // modules-approvals.test.ts's "the stop's order"). The model servers and the host executor's servers (3d-modeler R7)
    // are both asked to stop before the reclaim begins, and their stops are awaited only after the approved calls' wait.
    const order: string[] = [];
    const step = (name: string) => () => {
      order.push(name);
      return Promise.resolve();
    };
    const failure = new Error(
      'isolation reclaim failed: reclaim: volume asha-abcd1234-0123abcd-lab could not be removed: volume is in use',
    );
    const stopped = stopDaemon({
      bootEnsure: NO_BOOT_ENSURE,
      pythonServers: { stopAll: step('python servers') },
      jobs: { stopAll: step('jobs') },
      runModels: { releaseAll: () => undefined },
      scheduler: { stop: step('scheduler') },
      logger,
      beginStopping: step('stopping'),
      removeDaemonFile: step('daemon file'),
      supervisor: {
        stopAll: (reason) => step(`agents: ${reason}`)(),
        approvedSettled: (ms) => step(`approved ${String(ms)}`)(),
      },
      closeServer: step('server'),
      runtime: {
        reclaim: () => {
          order.push('reclaim');
          return Promise.reject(failure);
        },
      },
      moduleHost: {
        reclaimBegins: () => {
          order.push('reclaim begins');
        },
      },
      modelServer: { stopAll: step('model servers') },
      closeTraces: () => {
        order.push('traces');
      },
      release: step('lock'),
    });
    await expect(stopped).rejects.toBe(failure);
    expect(order).toEqual([
      'stopping',
      'agents: daemon stopping',
      'server',
      'jobs',
      'model servers',
      'python servers',
      'reclaim begins',
      'reclaim',
      'approved 1000',
      'scheduler',
      'traces',
      'lock',
      'daemon file',
    ]);
    // The whole log: no files.space_removed (nothing was reclaimed) and no daemon.stopped.
    expect(logger.entries).toEqual([
      { level: 'info', event: 'daemon.stopping', fields: {} },
      { level: 'error', event: 'daemon.reclaim_failed', fields: { error: failure } },
    ]);
  });
});

describe("the start's orphan sweep (debt-paydown R13, A10; D13)", () => {
  it('runs after the runtime reclaim and before the server listens; a sweep that throws logs daemon.orphan_sweep_failed, releases the lock, and fails the start, the server never listening', async () => {
    const home = await mkdtemp(join(tmpdir(), 'asha-sweep-'));
    const order: string[] = [];
    const failure = new Error('ps -axww -o pid=,ppid=,command= exited 1: ps: illegal option');
    const modelServer = new FakeModelServer('http://127.0.0.1:1');
    modelServer.reclaimOrphansWith = () => {
      order.push('sweep');
      return Promise.reject(failure);
    };
    const logger = new RecordingLogger();
    const runtime = new FakeRuntime('127.0.0.1');
    const reclaim = runtime.reclaim.bind(runtime);
    runtime.reclaim = async () => {
      order.push('runtime reclaim');
      return reclaim();
    };
    const store = new FakeStore();
    const schedule = new ManualSchedule();
    // Any listen, the control server's among them, is put in `order` as it is called.
    const restoreListen = recordListens(order);
    try {
      const started = startDaemon({
        paths: harnessPaths({ ASHA_HOME: home }),
        root: await fixtureRoot(),
        version: 't',
        build: 't',
        pid: process.pid,
        logger,
        dependencies: {
          ...FAKE_PROCESSES,
          runtime,
          modelServer,
          store,
          ...REAL_STATE,
          ...FAKE_VM,
          fetch,
          datasetHost: NO_DATASET_HOST,
        },
        heartbeatMs: 1_000,
        chatTimeoutMs: 1_000,
        schedule: schedule.schedule,
        lifetime: TEST_LIFETIME,
        portal: await portalStub(),
      });
      await expect(started).rejects.toBe(failure);
    } finally {
      restoreListen();
    }
    // The sweep came after the runtime's reclaim, and the start failed there: no listen at all.
    expect(order).toEqual(['runtime reclaim', 'sweep']);
    // Nothing fetched, and nothing armed: the lifetime starts only once the daemon has.
    expect([store.ensured, schedule.pending()]).toEqual([[], []]);
    // The start stopped at the sweep: the runtime was asked for its reclaim alone (no prune after it), and the model
    // servers for the sweep alone — none served, leased, held, unloaded or stopped.
    expect(runtime.calls).toEqual(['reclaim']);
    expect({
      reclaimed: modelServer.reclaimed,
      served: modelServer.served,
      leased: modelServer.leased,
      holds: modelServer.holds,
      unloadCalls: modelServer.unloadCalls,
      held: modelServer.held,
      stoppedIdle: modelServer.stoppedIdle,
      stopped: modelServer.stopped,
    }).toEqual({
      reclaimed: 1,
      served: [],
      leased: [],
      holds: [],
      held: 0,
      unloadCalls: [],
      stoppedIdle: [],
      stopped: 0,
    });
    expect(logger.entries).toEqual([
      { level: 'error', event: 'daemon.orphan_sweep_failed', fields: { error: failure } },
    ]);
    // It never listened: no daemon.json; and the lock is free: the next start takes it.
    await expect(stat(join(home, 'daemon.json'))).rejects.toThrow('ENOENT');
    await expect(stat(join(home, 'daemon.lock'))).rejects.toThrow('ENOENT');
    const next = await start(home);
    expect(next.modelServer.reclaimed).toBe(1);
    await next.daemon.stop();
    expect(record(next)).toEqual(AS_EVER);
  });
});

describe("the start's image prune (debt-paydown-2 R1, A2)", () => {
  /**
   * Starts a daemon whose runtime and model server record, into one list, the order of the start's steps, with the
   * control server's listen itself among them.
   */
  async function orderedStart(onPrune: () => Promise<void>) {
    const home = await mkdtemp(join(tmpdir(), 'asha-prune-'));
    const order: string[] = [];
    const logger = new RecordingLogger();
    const runtime = new FakeRuntime('127.0.0.1');
    const modelServer = new FakeModelServer('http://127.0.0.1:1');
    const store = new FakeStore();
    const reclaim = runtime.reclaim.bind(runtime);
    runtime.reclaim = async () => {
      order.push('runtime reclaim');
      return reclaim();
    };
    modelServer.reclaimOrphansWith = () => {
      order.push('orphan sweep');
      return Promise.resolve(0);
    };
    runtime.onPrune = async () => {
      order.push('prune');
      await onPrune();
    };
    const schedule = new ManualSchedule();
    // The listen, as it is called (the control server is a net.Server): recorded with its port and host, then done.
    const restoreListen = recordListens(order);
    vi.mocked(randomBytes).mockClear();
    let daemon: Awaited<ReturnType<typeof startDaemon>>;
    try {
      daemon = await startDaemon({
        paths: harnessPaths({ ASHA_HOME: home }),
        root: await fixtureRoot(),
        version: 't',
        build: 't',
        pid: process.pid,
        logger,
        dependencies: {
          ...FAKE_PROCESSES,
          runtime,
          modelServer,
          store,
          ...REAL_STATE,
          ...FAKE_VM,
          fetch,
          datasetHost: NO_DATASET_HOST,
        },
        heartbeatMs: 1_000,
        chatTimeoutMs: 1_000,
        schedule: schedule.schedule,
        lifetime: TEST_LIFETIME,
        portal: await portalStub(),
      });
    } finally {
      restoreListen();
    }
    order.push('started');
    return { daemon, order, logger, runtime, modelServer, store, schedule, home };
  }

  it('runs once, after the runtime reclaim and the orphan sweep and before the server listens', async () => {
    const run = await orderedStart(() => Promise.resolve());
    // The listen on an OS-picked port of loopback alone (control-api-auth's threat model).
    expect(run.order).toEqual(['runtime reclaim', 'orphan sweep', 'prune', 'listen 0 127.0.0.1', 'started']);
    expect([run.runtime.calls, run.schedule.pending()]).toEqual([['reclaim', 'pruneImages'], ARMED]);
    await run.daemon.stop();
    expect(record(run)).toEqual(AS_EVER);
  });

  it('a prune that throws is logged image.prune_failed at error, and the start still reaches daemon.started', async () => {
    const failure = new Error('the prune broke');
    const run = await orderedStart(() => Promise.reject(failure));
    expect(run.order).toEqual(['runtime reclaim', 'orphan sweep', 'prune', 'listen 0 127.0.0.1', 'started']);
    expect([run.runtime.calls, run.schedule.pending()]).toEqual([['reclaim', 'pruneImages'], ARMED]);
    await run.daemon.stop();
    // The whole log: the prune's failure, then the start and the stop as ever; the runId the start's own draw.
    expect(run.logger.entries).toEqual([
      { level: 'error', event: 'image.prune_failed', fields: { removed: [], error: failure } },
      {
        level: 'info',
        event: 'daemon.started',
        fields: {
          pid: process.pid,
          port: run.daemon.port,
          version: 't',
          build: 't',
          home: run.home,
          runId: drawn(4)[1],
        },
      },
      { level: 'info', event: 'daemon.stop_requested', fields: { source: 'call' } },
      { level: 'info', event: 'daemon.stopping', fields: {} },
      { level: 'info', event: 'daemon.stopped', fields: {} },
    ]);
    // The doubles as ever, the one error the prune's.
    expect(record(run)).toEqual([...AS_EVER.slice(0, -1), [run.logger.entries[0]]]);
  });
});
