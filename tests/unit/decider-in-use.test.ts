// The decision model's in-use files and the orphan sweep (docs/plans/archive/decider-tool.md R6, R7a), and the layout's
// presence check (R15a, layout.ts and contract.ts): the sweep stops a dead daemon's still-running decider, leaves a
// live daemon's file alone, rides out another home's sweep having taken a dead file first (the s2 review's
// R1-DESIGN-005), and the presence check names the missing parts, a link whose target is gone first. Every sweep test
// compares the whole record of what its sweep did to each double, each signal and log record at its fake-clock time.

import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { constants, tmpdir } from 'node:os';
import { join } from 'node:path';

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';

import {
  IN_USE_DIR,
  sweepDeciderOrphans,
  type InUseFs,
  type OrphanSweepProps,
} from '../../src/daemon/decider/in-use.js';
import { DeciderFailed, DeciderNotInstalled } from '../../src/daemon/decider/contract.js';
import {
  DECIDER_ID,
  deciderLayout,
  checkpointName,
  missingParts,
  nodePresenceFs,
  type DeciderLayout,
} from '../../src/daemon/decider/layout.js';
import { Definitions } from '../../src/daemon/definitions/index.js';
import type { LogFields, Logger, LogLevel } from '../../src/daemon/log.js';
import { FakeRunner, type RecordedCommand } from '../helpers/fakes.js';
import { byCodeUnit } from '../../src/shared/order.js';

const SOCKETS = '/tmp/asha-501';
/** A defined order for path lists (the repo's own ordering rule). */
const byName = (a: string, b: string): number => byCodeUnit(a, b);
const SOCKET = `${SOCKETS}/decider-aabbccddeeff/decider.sock`;
const SOCKET_DIR = `${SOCKETS}/decider-aabbccddeeff`;
/** The in-use folder of the sweep's model cache, `/models`. */
const IN_USE = `/models/${IN_USE_DIR}`;
const DECIDER_COMMAND = `python decider/launch.py ${SOCKET}`;

/** The `ps` call R7a specifies for one decider pid: its command, bounded at 2,000 ms. */
const psCall = (pid: string): RecordedCommand => ({
  command: 'ps',
  args: ['-ww', '-o', 'command=', '-p', pid],
  options: { timeoutMs: 2_000 },
});

interface TimedEntry {
  /** The fake clock's time of the record. */
  readonly at: number;
  readonly level: LogLevel;
  readonly event: string;
  readonly fields: LogFields;
}

/** A logger recording each record whole, at the fake clock's time (helper of the sweep). */
class TimedLogger implements Logger {
  readonly entries: TimedEntry[] = [];
  constructor(private readonly now: () => number) {}
  info(event: string, fields: LogFields = {}): void {
    this.entries.push({ at: this.now(), level: 'info', event, fields });
  }
  warn(event: string, fields: LogFields = {}): void {
    this.entries.push({ at: this.now(), level: 'warn', event, fields });
  }
  error(event: string, fields: LogFields & { readonly error: unknown }): void {
    this.entries.push({ at: this.now(), level: 'error', event, fields });
  }
}

/**
 * Every call a sweep made on its doubles, each list whole. The fake clock starts at 1,000 and moves only by the
 * sweep's own sleeps. The path lists and the runner's calls are sorted: the sweep handles its files at once, and
 * promises no order between them.
 */
interface SweepRecord {
  /** The folder of each listing. */
  readonly listed: readonly string[];
  /** Each file read. */
  readonly read: readonly string[];
  /** Each command run. */
  readonly runs: readonly RecordedCommand[];
  /** Each signal sent (or refused), at its time. */
  readonly signalled: readonly { readonly at: number; readonly pid: number; readonly signal: NodeJS.Signals }[];
  readonly removedFiles: readonly string[];
  readonly removedDirs: readonly string[];
  readonly log: readonly TimedEntry[];
}

/** A sweep that listed its in-use folder and did nothing else; each test spreads what its sweep did over it. */
const LISTED_ONLY: SweepRecord = {
  listed: [IN_USE],
  read: [],
  runs: [],
  signalled: [],
  removedFiles: [],
  removedDirs: [],
  log: [],
};

/** A sweep over a scripted in-use folder: no real filesystem, no real processes (helper of every sweep test). */
function sweep(options: {
  /** Each file's full path and its text. */
  readonly files?: Readonly<Record<string, string>>;
  readonly alive?: ReadonlySet<number>;
  /** A decider pid's command, ps exiting 0. */
  readonly ps?: Readonly<Record<string, string>>;
  /** A decider pid's ps exit code other than 0, printing nothing and `ps failed` on stderr. */
  readonly psCode?: Readonly<Record<string, number>>;
  /** Pids never dying (a hanging decider), even when signalled. */
  readonly undying?: readonly number[];
  /** Whether a SIGKILL ends even an undying pid (the decider dies at the kill, survives only the TERM). */
  readonly killDies?: boolean;
  /** The error a signal is refused with, after it is recorded. */
  readonly signalRefused?: Partial<Readonly<Record<NodeJS.Signals, NodeJS.ErrnoException>>>;
  /** Files listed but gone by the time they are read: another home's sweep took them. */
  readonly taken?: readonly string[];
  /** Each file removal waits for this before it is done (and recorded). */
  readonly removalsHeld?: Promise<void>;
}): { props: OrphanSweepProps; record: () => SweepRecord } {
  const clock = { t: 1_000 };
  const logger = new TimedLogger(() => clock.t);
  const listed: string[] = [];
  const read: string[] = [];
  const signalled: { at: number; pid: number; signal: NodeJS.Signals }[] = [];
  const removedFiles: string[] = [];
  const removedDirs: string[] = [];
  const files = new Map(Object.entries(options.files ?? {}));
  const alive = new Set(options.alive ?? []);
  const runner = new FakeRunner();
  for (const pid of new Set([...Object.keys(options.ps ?? {}), ...Object.keys(options.psCode ?? {})])) {
    const code = options.psCode?.[pid] ?? 0;
    runner.on(`ps -ww -o command= -p ${pid}`, {
      code,
      stdout: options.ps?.[pid] ?? '',
      stderr: code === 0 ? '' : 'ps failed',
    });
  }
  const fs: InUseFs = {
    list: (dir) => {
      listed.push(dir);
      return Promise.resolve([...files.keys()].map((k) => k.split('/').at(-1) ?? ''));
    },
    readText: (path) => {
      read.push(path);
      return Promise.resolve((options.taken ?? []).includes(path) ? null : (files.get(path) ?? null));
    },
    removeFile: async (path) => {
      await options.removalsHeld;
      removedFiles.push(path);
      files.delete(path);
    },
    removeDir: (path) => {
      removedDirs.push(path);
      return Promise.resolve();
    },
  };
  const props: OrphanSweepProps = {
    modelsDir: '/models',
    uid: 501,
    runner,
    signal: (pid, signal) => {
      signalled.push({ at: clock.t, pid, signal });
      const refusal = options.signalRefused?.[signal];
      if (refusal !== undefined) throw refusal;
      // A process that dies ends only once: after a SIGKILL even an otherwise-undying pid is gone.
      if (!(options.undying ?? []).includes(pid) || (signal === 'SIGKILL' && options.killDies)) alive.delete(pid);
    },
    isAlive: (pid) => alive.has(pid),
    sleep: (ms) => {
      clock.t += ms;
      return Promise.resolve();
    },
    now: () => clock.t,
    fs,
    logger,
  };
  const record = (): SweepRecord => ({
    listed: [...listed],
    read: read.toSorted(byName),
    runs: runner.calls.toSorted((a, b) => byName(a.args.join(' '), b.args.join(' '))),
    signalled: [...signalled],
    removedFiles: removedFiles.toSorted(byName),
    removedDirs: removedDirs.toSorted(byName),
    log: [...logger.entries],
  });
  return { props, record };
}

const file = (pid: number, content: string): Record<string, string> => ({
  [`${IN_USE}/${String(pid)}`]: content,
});

/** An errno error as a signal raises it. */
const errnoError = (message: string, code: string): NodeJS.ErrnoException =>
  Object.assign(new Error(message), { code });

describe('the orphan sweep (R7a)', () => {
  it("stops a dead daemon's decider, removes its file and its socket folder, and leaves a live daemon's file alone", async () => {
    const s = sweep({
      files: { ...file(101, ''), ...file(202, `2468 ${SOCKET}\n`), ...file(1357, `1357 ${SOCKET}\n`) },
      // Daemon pids: 202 dead (its decider 2468 still running), 1357 live. The file's name is the daemon's pid.
      alive: new Set([2468, 1357]),
      ps: { ['2468']: `/opt/homebrew/bin/python3.14 /repo/decider/launch.py /models/cp ${SOCKET}` },
    });
    expect(await sweepDeciderOrphans(s.props)).toEqual([1357]);
    expect(s.record()).toStrictEqual({
      ...LISTED_ONLY,
      read: [`${IN_USE}/101`, `${IN_USE}/202`],
      runs: [psCall('2468')],
      signalled: [{ at: 1_000, pid: 2468, signal: 'SIGTERM' }],
      removedFiles: [`${IN_USE}/101`, `${IN_USE}/202`],
      removedDirs: [SOCKET_DIR],
      log: [{ at: 1_000, level: 'info', event: 'decider.orphan_stopped', fields: { pid: 2468 } }],
    });
  });

  it('rides out another home having removed a dead file between the listing and the read (the s2 review R1-DESIGN-005)', async () => {
    const s = sweep({ files: file(202, `2468 ${SOCKET}\n`), taken: [`${IN_USE}/202`] });
    expect(await sweepDeciderOrphans(s.props)).toEqual([]);
    expect(s.record()).toStrictEqual({ ...LISTED_ONLY, read: [`${IN_USE}/202`] });
  });

  it('sends SIGKILL to a decider still alive 3,000 ms after SIGTERM, and logs a survivor 1,000 ms after SIGKILL', async () => {
    const hanging = sweep({
      files: file(202, `2468 ${SOCKET}\n`),
      alive: new Set([2468]),
      ps: { ['2468']: DECIDER_COMMAND },
      undying: [2468],
    });
    expect(await sweepDeciderOrphans(hanging.props)).toEqual([]);
    expect(hanging.record()).toStrictEqual({
      ...LISTED_ONLY,
      read: [`${IN_USE}/202`],
      runs: [psCall('2468')],
      signalled: [
        { at: 1_000, pid: 2468, signal: 'SIGTERM' },
        { at: 4_000, pid: 2468, signal: 'SIGKILL' },
      ],
      removedFiles: [`${IN_USE}/202`],
      removedDirs: [SOCKET_DIR],
      log: [
        {
          at: 5_000,
          level: 'error',
          event: 'decider.orphan_survived',
          fields: { pid: 2468, error: new Error('the decider pid 2468 is still alive 1,000 ms after SIGKILL') },
        },
      ],
    });
  });

  it.each([
    ['holds neither launch.py nor the socket (a reused pid)', 'nginx -g daemon off;'],
    [
      "holds launch.py with another decider's socket",
      `python decider/launch.py ${SOCKETS}/decider-ffffffffffff/decider.sock`,
    ],
    ['holds the socket without launch.py', `python other.py ${SOCKET}`],
  ])(
    'never signals a decider whose command %s: logs it skipped and removes the file and its socket folder',
    async (_case, command) => {
      const s = sweep({ files: file(202, `2468 ${SOCKET}\n`), alive: new Set([2468]), ps: { ['2468']: command } });
      expect(await sweepDeciderOrphans(s.props)).toEqual([]);
      expect(s.record()).toStrictEqual({
        ...LISTED_ONLY,
        read: [`${IN_USE}/202`],
        runs: [psCall('2468')],
        removedFiles: [`${IN_USE}/202`],
        removedDirs: [SOCKET_DIR],
        log: [{ at: 1_000, level: 'warn', event: 'decider.orphan_skipped', fields: { pid: 2468 } }],
      });
    },
  );

  it('skips a malformed file: logs it skipped naming the file, signals nothing, and removes it', async () => {
    const s = sweep({ files: file(203, 'not a pid and a socket\n') });
    expect(await sweepDeciderOrphans(s.props)).toEqual([]);
    expect(s.record()).toStrictEqual({
      ...LISTED_ONLY,
      read: [`${IN_USE}/203`],
      removedFiles: [`${IN_USE}/203`],
      log: [
        { at: 1_000, level: 'warn', event: 'decider.orphan_skipped', fields: { pid: null, file: `${IN_USE}/203` } },
      ],
    });
  });

  it("removes a dead file naming a socket outside this user's /tmp/asha-<uid>/decider-<12 hex>/decider.sock, never that socket's folder", async () => {
    const s = sweep({
      files: {
        // Another root, another user's socket folder, and a path that climbs out of a decider's folder.
        ...file(202, '2468 /etc/decider-aabbccddeeff/decider.sock\n'),
        ...file(203, '2468 /tmp/asha-502/decider-aabbccddeeff/decider.sock\n'),
        ...file(204, `2468 ${SOCKET_DIR}/../decider.sock\n`),
      },
    });
    expect(await sweepDeciderOrphans(s.props)).toEqual([]);
    expect(s.record()).toStrictEqual({
      ...LISTED_ONLY,
      read: [`${IN_USE}/202`, `${IN_USE}/203`, `${IN_USE}/204`],
      removedFiles: [`${IN_USE}/202`, `${IN_USE}/203`, `${IN_USE}/204`],
    });
  });

  it("fails the caller with ps's own error when ps itself fails, and keeps the file (R7a: nothing removed)", async () => {
    const s = sweep({ files: file(202, `2468 ${SOCKET}\n`), alive: new Set([2468]), psCode: { ['2468']: 2 } });
    // The one failure as it was: an Error, never wrapped in an AggregateError (toStrictEqual compares the class).
    await expect(sweepDeciderOrphans(s.props)).rejects.toStrictEqual(
      new Error('ps -ww -o command= -p 2468 exited 2: ps failed'),
    );
    expect(s.record()).toStrictEqual({ ...LISTED_ONLY, read: [`${IN_USE}/202`], runs: [psCall('2468')] });
  });

  it('handles every dead file to its end before it fails, and fails naming every failure, not the first alone (the s2 review R1-DESIGN-031)', async () => {
    // 204's removal, which needs no ps, ends only once the test lets it: after both ps failures.
    let finish!: () => void;
    const removalsHeld = new Promise<void>((resolve) => (finish = resolve));
    const s = sweep({
      files: { ...file(202, `2468 ${SOCKET}\n`), ...file(203, `2469 ${SOCKET}\n`), ...file(204, '') },
      alive: new Set([2468, 2469]),
      psCode: { ['2468']: 2, ['2469']: 3 },
      removalsHeld,
    });
    const swept = sweepDeciderOrphans(s.props).then(
      (live) => ({ resolved: live }),
      // What had been removed when the sweep failed.
      (error: unknown) => ({ error, removedFiles: s.record().removedFiles }),
    );
    for (let i = 0; i < 5; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
    finish();
    // toStrictEqual compares the class, the message and an AggregateError's inner errors.
    expect(await swept).toStrictEqual({
      error: new AggregateError(
        [
          new Error('ps -ww -o command= -p 2468 exited 2: ps failed'),
          new Error('ps -ww -o command= -p 2469 exited 3: ps failed'),
        ],
        `the orphan sweep failed on 2 in-use files: ${IN_USE}/202: ps -ww -o command= -p 2468 exited 2: ps failed; ${IN_USE}/203: ps -ww -o command= -p 2469 exited 3: ps failed`,
      ),
      removedFiles: [`${IN_USE}/204`],
    });
    expect(s.record()).toStrictEqual({
      ...LISTED_ONLY,
      read: [`${IN_USE}/202`, `${IN_USE}/203`, `${IN_USE}/204`],
      runs: [psCall('2468'), psCall('2469')],
      removedFiles: [`${IN_USE}/204`],
    });
  });

  it('rides out a decider that ended between the liveness check and the ps listing (ps exits 1, prints nothing)', async () => {
    const s = sweep({ files: file(202, `2468 ${SOCKET}\n`), alive: new Set([2468]), psCode: { ['2468']: 1 } });
    expect(await sweepDeciderOrphans(s.props)).toEqual([]);
    expect(s.record()).toStrictEqual({
      ...LISTED_ONLY,
      read: [`${IN_USE}/202`],
      runs: [psCall('2468')],
      removedFiles: [`${IN_USE}/202`],
      removedDirs: [SOCKET_DIR],
    });
  });

  it("takes a signal's ESRCH as the orphan having ended on its own: logs it stopped, sends no SIGKILL, and removes the file and its socket folder", async () => {
    const s = sweep({
      files: file(202, `2468 ${SOCKET}\n`),
      alive: new Set([2468]),
      ps: { ['2468']: DECIDER_COMMAND },
      // The sweep's own check counted the decider alive; by the time it signals, the process is gone (ESRCH).
      signalRefused: { SIGTERM: errnoError('no such process', 'ESRCH') },
    });
    expect(await sweepDeciderOrphans(s.props)).toEqual([]);
    expect(s.record()).toStrictEqual({
      ...LISTED_ONLY,
      read: [`${IN_USE}/202`],
      runs: [psCall('2468')],
      signalled: [{ at: 1_000, pid: 2468, signal: 'SIGTERM' }],
      removedFiles: [`${IN_USE}/202`],
      removedDirs: [SOCKET_DIR],
      log: [{ at: 1_000, level: 'info', event: 'decider.orphan_stopped', fields: { pid: 2468 } }],
    });
  });

  it("refuses to take anything but ESRCH for the orphan having ended: fails the sweep with the signal's own error, and keeps the file", async () => {
    const eperm = errnoError('not permitted', 'EPERM');
    const s = sweep({
      files: file(202, `2468 ${SOCKET}\n`),
      alive: new Set([2468]),
      ps: { ['2468']: DECIDER_COMMAND },
      signalRefused: { SIGTERM: eperm },
    });
    await expect(sweepDeciderOrphans(s.props)).rejects.toBe(eperm);
    expect(s.record()).toStrictEqual({
      ...LISTED_ONLY,
      read: [`${IN_USE}/202`],
      runs: [psCall('2468')],
      signalled: [{ at: 1_000, pid: 2468, signal: 'SIGTERM' }],
    });
  });

  it('stops a decider that ends only at the SIGKILL, sent 3,000 ms after SIGTERM, and logs it stopped then, without a survivor', async () => {
    const s = sweep({
      files: file(202, `2468 ${SOCKET}\n`),
      alive: new Set([2468]),
      ps: { ['2468']: DECIDER_COMMAND },
      undying: [2468],
      killDies: true,
    });
    expect(await sweepDeciderOrphans(s.props)).toEqual([]);
    expect(s.record()).toStrictEqual({
      ...LISTED_ONLY,
      read: [`${IN_USE}/202`],
      runs: [psCall('2468')],
      signalled: [
        { at: 1_000, pid: 2468, signal: 'SIGTERM' },
        { at: 4_000, pid: 2468, signal: 'SIGKILL' },
      ],
      removedFiles: [`${IN_USE}/202`],
      removedDirs: [SOCKET_DIR],
      log: [{ at: 4_000, level: 'info', event: 'decider.orphan_stopped', fields: { pid: 2468 } }],
    });
  });

  it("ignores file names that are not a daemon pid (a 0 the real liveness check calls alive, a notes.txt naming a live decider), and lists the shared cache's in-use folder", async () => {
    const s = sweep({
      files: {
        [`${IN_USE}/notes.txt`]: `2468 ${SOCKET}\n`,
        [`${IN_USE}/0`]: `2468 ${SOCKET}\n`,
        ...file(202, `2469 ${SOCKET}\n`),
      },
      // process.kill(0, 0) signals the caller's process group and succeeds: the real isAlive(0) answers true.
      alive: new Set([0, 2468]),
      ps: { ['2468']: DECIDER_COMMAND },
    });
    expect(await sweepDeciderOrphans(s.props)).toEqual([]);
    expect(s.record()).toStrictEqual({
      ...LISTED_ONLY,
      read: [`${IN_USE}/202`],
      removedFiles: [`${IN_USE}/202`],
      removedDirs: [SOCKET_DIR],
    });
  });
});

// ---------------------------------------------------------------- layout.ts and contract.ts (R15a)

/** A fresh temporary folder (helper of the nodePresenceFs test). */
function root2(): string {
  const dir = mkdtempSync(join(tmpdir(), 'asha-decider2-'));
  dirs.push(dir);
  return dir;
}

/** A layout of absent parts in a fresh temporary directory (helper of the presence tests). */
async function layout(): Promise<DeciderLayout> {
  const root = await mkdtemp(join(tmpdir(), 'asha-decider-'));
  dirs.push(root);
  const clock = 'a'.repeat(40);
  const adapterFile = { path: 'adapter.safetensors', size: 1, sha256: 'b'.repeat(64) };
  const baseFile = { path: 'base.safetensors', size: 1, sha256: 'd'.repeat(64) };
  return {
    modelsDir: root,
    adapter: {
      id: DECIDER_ID,
      kind: 'decider',
      repo: 'example/adapter',
      revision: clock,
      weights: 'adapter.safetensors',
      files: [adapterFile],
      base: 'base',
      license: { id: 'apache-2.0', source: 'LICENSE', verified: 'read at the revision' },
    },
    base: {
      id: 'base',
      kind: 'decider-base',
      repo: 'example/base',
      revision: clock,
      weights: 'base.safetensors',
      files: [baseFile],
      license: { id: 'apache-2.0', source: 'LICENSE', verified: 'read at the revision' },
    },
    adapterDir: join(root, 'sha256-adapter'),
    baseDir: join(root, 'sha256-base'),
    lockFile: join(root, 'requirements.lock'),
    lockSha256: 'e'.repeat(64),
    venvDir: join(root, 'python-abc'),
    python: join(root, 'python-abc', 'bin', 'python'),
    checkpointDir: join(root, 'decider-checkpoint-abc'),
    launcher: join(root, 'launch.py'),
  };
}

/** A node fs call's errno error, whole: the message libuv writes, its errno (negated, on Unix), code, syscall and path. */
const fsError = (code: 'EACCES' | 'ELOOP', description: string, syscall: string, path: string): NodeJS.ErrnoException =>
  Object.assign(new Error(`${code}: ${description}, ${syscall} '${path}'`), {
    errno: -constants.errno[code],
    code,
    syscall,
    path,
  });

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe('deciderLayout (R1–R3)', () => {
  it("names every part from the two catalogue entries and the root's lock, in the shared cache", async () => {
    const root = mkdtempSync(join(tmpdir(), 'asha-decider3-'));
    dirs.push(root);
    // An https: source (licence-agreement R8): each model's card in its own repository at its pinned revision (R1).
    const license = (repo: string, revision: string) => ({
      id: 'apache-2.0',
      source: `https://huggingface.co/${repo}/blob/${revision}/README.md`,
      verified: '2026-10-03',
    });
    const adapter = {
      kind: 'decider',
      id: DECIDER_ID,
      repo: 'example/adapter',
      revision: 'a'.repeat(40),
      weights: 'lora/adapter.safetensors',
      // Listed out of path order: the tree digest sorts them.
      files: [
        { path: 'lora/adapter.safetensors', size: 2, sha256: 'b'.repeat(64) },
        { path: 'head.safetensors', size: 1, sha256: 'a'.repeat(64) },
      ],
      license: license('example/adapter', 'a'.repeat(40)),
      base: 'fixture-base',
    };
    const base = {
      kind: 'decider-base',
      id: 'fixture-base',
      repo: 'example/base',
      revision: 'c'.repeat(40),
      weights: 'model.safetensors',
      files: [{ path: 'model.safetensors', size: 3, sha256: 'c'.repeat(64) }],
      license: license('example/base', 'c'.repeat(40)),
    };
    mkdirSync(join(root, 'catalogue'));
    mkdirSync(join(root, 'decider'));
    writeFileSync(join(root, 'catalogue', `${DECIDER_ID}.json`), JSON.stringify(adapter));
    writeFileSync(join(root, 'catalogue', 'fixture-base.json'), JSON.stringify(base));
    writeFileSync(join(root, 'decider', 'requirements.lock'), 'x\n');
    const models = mkdtempSync(join(tmpdir(), 'asha-decider3-models-'));
    dirs.push(models);
    // Each digest computed with `shasum -a 256` (2026-10-23): the lock's bytes "x\n"; the adapter's tree
    // "head.safetensors\0<64 a>\nlora/adapter.safetensors\0<64 b>\n"; the base's "model.safetensors\0<64 c>\n"; and
    // the checkpoint's "<adapter digest>\n<base digest>\n".
    expect(await deciderLayout({ root, modelsDir: models, definitions: new Definitions(root) })).toStrictEqual({
      modelsDir: models,
      adapter,
      base,
      adapterDir: join(models, 'sha256-6758c3dadee97f76dbb2e62d28266d6ef2221952f4bbeebfc21fd5f294bbbe5d'),
      baseDir: join(models, 'sha256-11d8ac2415072894bf51076b9e2ddacb9b7000946ca67e8d12c7d43c925e1fdd'),
      lockFile: join(root, 'decider', 'requirements.lock'),
      lockSha256: '73cb3858a687a8494ca3323053016282f3dad39d42cf62ca4e79dda2aac7d9ac',
      venvDir: join(models, 'python-73cb3858a687'),
      python: join(models, 'python-73cb3858a687', 'bin', 'python'),
      checkpointDir: join(models, 'decider-checkpoint-40a4d22386bd'),
      launcher: join(root, 'decider', 'launch.py'),
    });
  });
});

describe("the launch's presence check (R15a)", () => {
  it('names every missing part, in order, and nothing when all are present', async () => {
    const l = await layout();
    expect(await missingParts(l, nodePresenceFs)).toEqual([l.python, l.adapterDir, l.baseDir, l.checkpointDir]);
    for (const dir of [l.adapterDir, l.baseDir, l.checkpointDir]) await mkdir(dir, { recursive: true });
    await mkdir(join(l.venvDir, 'bin'), { recursive: true });
    await writeFile(join(l.venvDir, 'bin', 'python'), '');
    expect(await missingParts(l, nodePresenceFs)).toEqual([]);
  });

  it('names a link whose target is gone before the target, and a chain it stops following at depth', async () => {
    const l = await layout();
    await mkdir(join(l.venvDir, 'bin'), { recursive: true });
    await symlink(join(l.venvDir, 'bin', 'python3.14'), join(l.venvDir, 'bin', 'python'));
    await symlink('/nonexistent/python', join(l.venvDir, 'bin', 'python3.14'));
    expect(await missingParts(l, nodePresenceFs)).toEqual([
      `${join(l.venvDir, 'bin', 'python3.14')} -> /nonexistent/python`,
      l.adapterDir,
      l.baseDir,
      l.checkpointDir,
    ]);
  });

  it('nodePresenceFs answers false for a missing path, rejects with EACCES for a path under a folder it cannot search (lstat for present, stat for resolves), and answers null linkTarget for a plain file', async () => {
    const l = await layout();
    // A missing path is simply not present; a plain file's linkTarget is null.
    expect(await nodePresenceFs.present(join(l.venvDir, 'nope'))).toBe(false);
    expect(await nodePresenceFs.resolves(join(l.venvDir, 'nope'))).toBe(false);
    const dir = join(root2(), 'locked');
    await mkdir(dir);
    // A permission refusal holds only for a user that is not root: a root run fails here, saying so (the unit-test
    // review's R2-REL-003).
    expect(process.getuid?.(), 'this EACCES case needs a user that is not root').not.toBe(0);
    await chmod(dir, 0o000);
    const python = join(dir, 'python');
    // A path whose parent the process cannot search is an error, named as such — never taken for absent (§11).
    await expect(nodePresenceFs.present(python)).rejects.toStrictEqual(
      fsError('EACCES', 'permission denied', 'lstat', python),
    );
    await expect(nodePresenceFs.resolves(python)).rejects.toStrictEqual(
      fsError('EACCES', 'permission denied', 'stat', python),
    );
    await chmod(dir, 0o700);
    const plain = join(root2(), 'plain.txt');
    await writeFile(plain, 'x');
    expect(await nodePresenceFs.linkTarget(plain)).toBeNull();
  });

  it('a python that is a plain file resolves: the check is presence, not executability', async () => {
    const l = await layout();
    await mkdir(join(l.venvDir, 'bin'), { recursive: true });
    await writeFile(join(l.venvDir, 'bin', 'python'), 'not an executable');
    const missing = await missingParts(l, nodePresenceFs);
    expect(missing).toEqual([l.adapterDir, l.baseDir, l.checkpointDir]);
  });

  it("a link loop fails the check with stat's ELOOP on the python, never followed forever or taken for absent", async () => {
    const l = await layout();
    await mkdir(join(l.venvDir, 'bin'), { recursive: true });
    await symlink(join(l.venvDir, 'bin', 'a'), join(l.venvDir, 'bin', 'python'));
    await symlink(join(l.venvDir, 'bin', 'b'), join(l.venvDir, 'bin', 'a'));
    await symlink(join(l.venvDir, 'bin', 'a'), join(l.venvDir, 'bin', 'b'));
    // A chain that never ends is an error the launch fails on, named as such — never taken for absent (§11).
    await expect(missingParts(l, nodePresenceFs)).rejects.toStrictEqual(
      fsError('ELOOP', 'too many symbolic links encountered', 'stat', l.python),
    );
  });

  it('checkpointName is decider-checkpoint- and the first 12 hex of the sha256 of the two digests, each followed by a newline, adapter first', () => {
    // `shasum -a 256` (2026-10-23): "a\nb\n" is 911169ddaaf146af…, "b\na\n" is aea8a04c2f293417….
    expect(checkpointName('a', 'b')).toBe('decider-checkpoint-911169ddaaf1');
    expect(checkpointName('b', 'a')).toBe('decider-checkpoint-aea8a04c2f29');
  });
});

describe("the contract's failures (R8, R15a)", () => {
  it("DeciderNotInstalled's message is R15a's word for word, the missing paths joined by ', ', and it carries the recipe file, the recipe and the missing parts", () => {
    const one = new DeciderNotInstalled('recipes/r.yaml', 'decider-team', ['/models/python-abc']);
    expect({
      name: one.name,
      message: one.message,
      recipeFile: one.recipeFile,
      recipe: one.recipe,
      missing: one.missing,
    }).toStrictEqual({
      name: 'DeciderNotInstalled',
      message:
        'recipes/r.yaml: recipe decider-team selects decide, and the decision model is not installed (missing: /models/python-abc): run asha --install-decider',
      recipeFile: 'recipes/r.yaml',
      recipe: 'decider-team',
      missing: ['/models/python-abc'],
    });
    const two = new DeciderNotInstalled('recipes/r.yaml', 'decider-team', ['/models/python-abc', '/models/sha256-def']);
    expect(two.message).toBe(
      'recipes/r.yaml: recipe decider-team selects decide, and the decision model is not installed (missing: /models/python-abc, /models/sha256-def): run asha --install-decider',
    );
  });

  it('DeciderFailed carries its message and its cause, and is named as itself', () => {
    const cause = new Error('the socket refused the connection');
    const error = new DeciderFailed('the decision model did not start', { cause });
    expect({ name: error.name, message: error.message }).toStrictEqual({
      name: 'DeciderFailed',
      message: 'the decision model did not start',
    });
    expect(error.cause).toBe(cause);
  });
});
