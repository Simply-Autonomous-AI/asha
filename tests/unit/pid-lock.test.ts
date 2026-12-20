// The pid lock (src/daemon/process/pid-lock.ts): taken cleanly (the pid visible the moment the name is), refused
// while a live process holds it, cleared when its holder is dead — through the clear-sentinel, whose holder is
// waited for while alive and whose dead holder's sentinel is moved aside and checked. Error paths are driven
// through an in-memory PidLockFs (the injected fs is the documented seam, debt-paydown R19); the happy paths and
// the sentinel's release-and-return run against the real filesystem.

import type { ExecFileException } from 'node:child_process';
import { mkdtemp, readFile, readdir, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  LockHeld,
  acquirePidLock,
  type PidLockFs,
  isAlive,
  liveOf,
  startedAfterWritten,
} from '../../src/daemon/process/pid-lock.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { RecordingLogger } from '../helpers/fakes.js';

async function absent(path: string): Promise<boolean> {
  try {
    await stat(path);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
    throw error;
  }
}

/** An errno Error. */
const errno = (code: string, message = `${code}: denied`): Error => Object.assign(new Error(message), { code });

/** What fails, in addition to what the files themselves say. */
interface Faults {
  /** Every link throws this code, or all but `except` when `except` is set. */
  readonly linkFails?: { readonly all: string } | { readonly except: string; readonly code: string };
  /** Reading this path throws this code instead of what the files hold. */
  readonly readFails?: Readonly<Record<string, string>>;
  /** Reading the sentinel's holder throws this code, whatever the files hold. */
  readonly sentinelHolderReadFails?: string;
  /** The first read of this path throws ENOENT, whatever the files hold; later reads see them. */
  readonly vanishOnce?: string;
  /** The rename of the sentinel aside throws this code, once. */
  readonly renameAsideFails?: { readonly code: string; readonly whenHolding: string };
}

interface World {
  readonly files: Map<string, string>;
  readonly slept: number[];
}

/**
 * A files map plus fault injection, for the error paths the real filesystem cannot be driven into. Unlisted
 * operations are the node ones against the map, so a test's arrange step (writeFile) shares the map's state
 * only where it says `files` — the node fs still touches the real directory.
 */
function inMemoryPidLockFs(initial: Readonly<Record<string, string>>, faults: Faults = {}): PidLockFs & World {
  const files = new Map<string, string>(Object.entries(initial));
  const slept: number[] = [];
  let vanished = false;
  const fs: PidLockFs & World = {
    files,
    slept,
    writeNew: async (path, content) => {
      await Promise.resolve();
      if (files.has(path)) throw errno('EEXIST', `EEXIST: ${path}`);
      files.set(path, content);
    },
    link: async (existing, path) => {
      await Promise.resolve();
      if (faults.linkFails !== undefined) {
        if ('all' in faults.linkFails) throw errno(faults.linkFails.all);
        if (path !== faults.linkFails.except) throw errno(faults.linkFails.code);
      }
      if (!files.has(existing)) throw errno('ENOENT', `ENOENT: ${existing}`);
      if (files.has(path)) throw errno('EEXIST', `EEXIST: ${path}`);
      files.set(path, files.get(existing) ?? '');
    },
    read: async (path) => {
      await Promise.resolve();
      if (faults.readFails?.[path] !== undefined) throw errno(faults.readFails[path]);
      if (!files.has(path)) throw errno('ENOENT', `ENOENT: ${path}`);
      return files.get(path) ?? '';
    },
    unlink: async (path) => {
      await Promise.resolve();
      if (!files.delete(path)) throw errno('ENOENT', `ENOENT: ${path}`);
    },
    rename: async (from, to) => {
      await Promise.resolve();
      if (!files.has(from)) throw errno('ENOENT', `ENOENT: ${from}`);
      files.set(to, files.get(from) ?? '');
      files.delete(from);
    },
    sleep: async (ms) => {
      await Promise.resolve();
      slept.push(ms);
    },
    now: () => 0,
    // No process here started after its lock was written, unless a test says so (persistent-macos R14).
    startedAfter: () => Promise.resolve(false),
  };
  if (faults.sentinelHolderReadFails !== undefined || faults.vanishOnce !== undefined) {
    const plainRead = fs.read.bind(fs); // bound before the wrapping, which reassigns fs.read
    fs.read = async (path) => {
      if (path === `${file}.clear`) {
        if (faults.sentinelHolderReadFails !== undefined) throw errno(faults.sentinelHolderReadFails);
        if (faults.vanishOnce !== undefined && !vanished) {
          vanished = true;
          throw errno('ENOENT', `ENOENT: ${path}`);
        }
      }
      return plainRead(path);
    };
  }
  if (faults.renameAsideFails !== undefined) {
    const { renameAsideFails } = faults;
    const plainRename = fs.rename.bind(fs);
    fs.rename = async (from, to) => {
      if (to.startsWith(`${file}.clear.`) && files.get(from) === renameAsideFails.whenHolding) {
        throw errno(renameAsideFails.code);
      }
      return plainRename(from, to);
    };
  }
  return fs;
}

/** A file to lock, and the fixed taker pid. */
let file: string;
let logger: RecordingLogger;
let asked: number[];

const PID = 4242;

beforeEach(async () => {
  file = join(await mkdtemp(join(tmpdir(), 'asha-lock-')), '.lock');
  logger = new RecordingLogger();
  asked = [];
});

const alive = (answer: boolean) => (pid: number) => {
  asked.push(pid);
  return answer;
};

describe('acquirePidLock', () => {
  it('writes our own pid into a new lock file and asks nobody about liveness', async () => {
    await acquirePidLock({ file, pid: 4242, isAlive: alive(true), logger });

    expect(await readFile(file, 'utf8')).toBe('4242');
    expect(asked).toEqual([]);
    expect(logger.entries).toEqual([]);
  });

  it('leaves no file of its own beside the lock (the pid file it links into place), taken or refused', async () => {
    await writeFile(join(dirname(file), 'other'), 'x');
    await acquirePidLock({ file, pid: 4242, isAlive: alive(true), logger });
    expect((await readdir(dirname(file))).sort(byCodeUnit)).toEqual(['.lock', 'other']);
    expect((await stat(file)).nlink).toBe(1);
    expect(await readFile(file, 'utf8')).toBe('4242');

    // Refused, it leaves no file of its own either.
    await expect(acquirePidLock({ file, pid: 5151, isAlive: alive(true), logger })).rejects.toBeInstanceOf(LockHeld);
    expect((await readdir(dirname(file))).sort(byCodeUnit)).toEqual(['.lock', 'other']);
  });

  it('release leaves a lock another process has taken since, and says so', async () => {
    const release = await acquirePidLock({ file, pid: 4242, isAlive: alive(true), logger });
    await writeFile(file, '5151');
    await expect(release()).rejects.toThrow(
      `${file} holds "5151", not our pid 4242: another process took it; left in place`,
    );
    expect(await readFile(file, 'utf8')).toBe('5151');
  });

  it('release removes the lock file, after which it can be taken again', async () => {
    const release = await acquirePidLock({ file, pid: 4242, isAlive: alive(true), logger });
    await release();
    expect(await absent(file)).toBe(true);

    await acquirePidLock({ file, pid: 5151, isAlive: alive(true), logger });
    expect(await readFile(file, 'utf8')).toBe('5151');
  });

  it('throws LockHeld naming the holder when a live process holds it, leaving its file alone', async () => {
    await writeFile(file, '777');

    const error = await acquirePidLock({ file, pid: 4242, isAlive: alive(true), logger }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(LockHeld);
    expect((error as LockHeld).holderPid).toBe(777);
    expect((error as LockHeld).file).toBe(file);
    expect((error as Error).message).toBe(`${file} is held by live process 777`);
    expect(asked).toEqual([777]);
    expect(await readFile(file, 'utf8')).toBe('777');
    expect(logger.entries).toEqual([]);
  });

  it('clears a lock left by a dead process, warns, and retakes it with our pid', async () => {
    await writeFile(file, '777');

    await acquirePidLock({ file, pid: 4242, isAlive: alive(false), logger });

    expect(await readFile(file, 'utf8')).toBe('4242');
    expect(asked).toEqual([777]);
    expect(logger.entries).toEqual([{ level: 'warn', event: 'lock.stale_cleared', fields: { file, holder: 777 } }]);
  });

  it('treats an unreadable pid as stale without asking whether it is alive', async () => {
    await writeFile(file, '');

    await acquirePidLock({ file, pid: 4242, isAlive: alive(true), logger });

    expect(await readFile(file, 'utf8')).toBe('4242');
    expect(asked).toEqual([]);
    expect(logger.entries).toEqual([
      { level: 'warn', event: 'lock.stale_cleared', fields: { file, holder: Number.NaN } },
    ]);
  });
});

// After a power cut or a SIGKILL the lock file stays, and at the next boot its holder's number may be another program's
// (docs/plans/archive/persistent-macos.md R14, A14): a process that started after the lock was written never held it.
describe('a lock whose holder’s process id was used again', () => {
  it('is cleared, the reason logged, and taken', async () => {
    const asks: [number, string][] = [];
    const fs = inMemoryPidLockFs({ [file]: '777' });
    await acquirePidLock({
      file,
      pid: PID,
      isAlive: alive(true),
      logger,
      fs: {
        ...fs,
        startedAfter: (pid, path) => {
          asks.push([pid, path]);
          return Promise.resolve(true);
        },
      },
    });

    expect(fs.files.get(file)).toBe(String(PID));
    expect(asks).toEqual([[777, file]]);
    expect(logger.entries).toEqual([
      { level: 'warn', event: 'lock.stale_cleared', fields: { file, holder: 777, reason: 'pid_reused' } },
    ]);
  });

  it('is cleared past a clear-sentinel whose holder’s id was used again too, with no wait', async () => {
    const sentinel = `${file}.clear`;
    const fs = inMemoryPidLockFs({ [file]: '777', [sentinel]: '5151' });
    const asks: [number, string][] = [];
    await acquirePidLock({
      file,
      pid: PID,
      isAlive: alive(true),
      logger,
      fs: {
        ...fs,
        startedAfter: (pid, path) => {
          asks.push([pid, path]);
          return Promise.resolve(true);
        },
      },
    });

    expect(fs.files).toEqual(new Map([[file, String(PID)]]));
    expect(fs.slept).toEqual([]);
    expect(asks).toEqual([
      [777, file],
      [5151, sentinel],
    ]);
  });

  it('fails the take, and leaves the lock, when the process’s start cannot be read', async () => {
    const fs = inMemoryPidLockFs({ [file]: '777' });
    await expect(
      acquirePidLock({
        file,
        pid: PID,
        isAlive: alive(true),
        logger,
        fs: { ...fs, startedAfter: () => Promise.reject(new Error('ps failed')) },
      }),
    ).rejects.toThrow('ps failed');
    expect(fs.files).toEqual(new Map([[file, '777']]));
  });

  it('on the real filesystem and process table: this process holds a lock written now, and never one from 2020', async () => {
    await writeFile(file, String(process.pid));
    await expect(acquirePidLock({ file, pid: PID, isAlive, logger })).rejects.toBeInstanceOf(LockHeld);

    await utimes(file, new Date('2020-01-01T00:00:00Z'), new Date('2020-01-01T00:00:00Z'));
    await acquirePidLock({ file, pid: PID, isAlive, logger });
    expect(await readFile(file, 'utf8')).toBe(String(PID));
    expect(logger.entries).toEqual([
      { level: 'warn', event: 'lock.stale_cleared', fields: { file, holder: process.pid, reason: 'pid_reused' } },
    ]);
  });
});

describe('startedAfterWritten (ps against the file’s write time)', () => {
  /** ps answering `error`, `stdout` and `stderr`, each call recorded. */
  function ps(error: Partial<ExecFileException> | null, stdout: string, stderr = '') {
    const calls: unknown[] = [];
    const run: Parameters<typeof startedAfterWritten>[0] = (command, args, options, callback) => {
      calls.push([command, args, options]);
      callback(error as ExecFileException | null, stdout, stderr);
    };
    return { calls, run };
  }
  const WRITTEN = new Date('2026-12-11T03:05:12Z');
  beforeEach(async () => {
    await writeFile(file, '777');
    await utimes(file, WRITTEN, WRITTEN);
  });

  it.each([
    ['Fri Dec 11 03:05:18 2026\n', true, 'six seconds after'],
    ['Fri Dec 11 03:05:17 2026\n', false, 'five: a clock set back since its start'],
    ['Fri Dec 11 03:05:12 2026\n', false, 'the same second'],
    ['Wed Dec  2 23:59:59 2026    \n', false, 'days before, its day padded'],
  ])('%j: %s (%s)', async (stdout, expected) => {
    const { calls, run } = ps(null, stdout);
    expect(await startedAfterWritten(run)(777, file)).toBe(expected);
    expect(calls).toEqual([
      [
        '/bin/ps',
        ['-o', 'lstart=', '-p', '777'],
        { timeout: 2_000, killSignal: 'SIGKILL', env: { LC_ALL: 'C', TZ: 'UTC' } },
      ],
    ]);
  });

  it('a process gone by then did not start after it', async () => {
    expect(await startedAfterWritten(ps({ code: 1 }, '').run)(777, file)).toBe(false);
  });

  it.each([
    ['a timeout', { killed: true, code: undefined }, '', '', 'timed out after 2000 ms'],
    ['another exit', { code: 2 }, '', 'ps: bad\n', 'exit 2 ps: bad'],
    ['an exit 1 that printed', { code: 1 }, '', 'ps: no\n', 'exit 1 ps: no'],
    ['a text that is no time', null, 'soon\n', '', 'answered "soon"'],
  ])('%s rejects, naming ps and the process', async (_, error, stdout, stderr, reason) => {
    const { run } = ps(error, stdout, stderr);
    await expect(startedAfterWritten(run)(777, file)).rejects.toThrow(`ps -o lstart= -p 777 failed: ${reason}`);
  });
});

describe('acquirePidLock error paths (injected fs)', () => {
  beforeEach(async () => {
    file = join(await mkdtemp(join(tmpdir(), 'asha-lock-fs-')), '.lock');
    logger = new RecordingLogger();
    asked = [];
  });

  it('clears a stale lock past a stale clear-sentinel on the real filesystem', async () => {
    // A previous taker died holding both the lock and `<file>.clear`: the new taker must move the dead
    // sentinel aside, read it back unchanged, remove it, then clear the lock — through node's own fs
    // (its rename and sleep adapter lines included).
    await writeFile(file, '777');
    await writeFile(`${file}.clear`, '998');

    await acquirePidLock({ file, pid: PID, isAlive: alive(false), logger });

    expect(await readFile(file, 'utf8')).toBe(String(PID));
    expect(await absent(`${file}.clear`)).toBe(true);
    expect(logger.entries).toEqual([{ level: 'warn', event: 'lock.stale_cleared', fields: { file, holder: 777 } }]);
  });

  it('releases a clear-sentinel another taker has moved aside and put back, then leaves it removed', async () => {
    // releaseSentinel finds our sentinel gone (a competing taker has it moved aside for a moment), looks
    // again — it is back (put there by that taker's clearStale), so ours is removed only then.
    const sentinel = `${file}.clear`;
    await writeFile(file, '777');
    await writeFile(sentinel, String(PID));

    const release = await acquirePidLock({ file, pid: PID, isAlive: alive(false), logger });
    await release();

    expect(await absent(sentinel)).toBe(true);
  });

  it('waits for a live clearer through real node sleeps, then takes the lock', async () => {
    // A clearer holds `<file>.clear` and is alive at the first check (after which the test's flag releases it);
    // the taker — through the fs's own sleep adapter, a real 10 ms wait — then moves the now-dead sentinel
    // aside and clears.
    const sentinel = `${file}.clear`;
    await writeFile(file, '777');
    await writeFile(sentinel, '5151');
    let firstCheck = true;

    await acquirePidLock({
      file,
      pid: PID,
      isAlive: (pid) => {
        if (firstCheck && pid === 5151) {
          firstCheck = false;
          return true;
        }
        return pid === PID;
      },
      logger,
    });

    expect(await readFile(file, 'utf8')).toBe(String(PID));
    expect(await absent(sentinel)).toBe(true);
  });

  it('rethrows a link failure that is not EEXIST', async () => {
    const fs = inMemoryPidLockFs({ [file]: '' }, { linkFails: { all: 'EACCES' } });

    await expect(acquirePidLock({ file, pid: PID, isAlive: alive(false), logger, fs })).rejects.toThrow(
      'EACCES: denied',
    );
    expect(asked).toEqual([]);
  });

  it('treats the lock vanished between the failed link and its read as gone, and takes it on the retry', async () => {
    // Our link fails EEXIST on a lock whose holder releases it right after; the read then lands ENOENT (the
    // lock is gone from the map), the loop continues, and the second pass links the now-free name.
    const fs = inMemoryPidLockFs({ [file]: '777' }, {});
    let reads = 0;
    const plainRead = fs.read.bind(fs);
    fs.read = async (path) => {
      reads += 1;
      if (path === file && reads === 1) {
        fs.files.delete(file); // released since our link failed
        throw errno('ENOENT', `ENOENT: ${path}`);
      }
      return plainRead(path);
    };

    await acquirePidLock({ file, pid: PID, isAlive: alive(false), logger, fs });
    expect(fs.files.get(file)).toBe(String(PID));
    expect(asked).toEqual([]);
  });

  it('rethrows a lock-read failure that is not ENOENT', async () => {
    const fs = inMemoryPidLockFs({ [file]: '777' }, { readFails: { [file]: 'EACCES' } });

    await expect(acquirePidLock({ file, pid: PID, isAlive: alive(true), logger, fs })).rejects.toThrow(
      'EACCES: denied',
    );
  });

  it('rethrows a non-EEXIST failure to link the clear-sentinel', async () => {
    const sentinel = `${file}.clear`;
    const fs = inMemoryPidLockFs({ [file]: '777' }, { linkFails: { except: sentinel, code: 'EACCES' } });

    await expect(acquirePidLock({ file, pid: PID, isAlive: alive(false), logger, fs })).rejects.toThrow(
      'EACCES: denied',
    );
    expect(fs.files.get(sentinel)).toBeUndefined();
  });

  it('retries when the clear-sentinel is removed between the failed link and the holder read (ENOENT)', async () => {
    const sentinel = `${file}.clear`;
    const fs = inMemoryPidLockFs({ [file]: '777', [sentinel]: '998' }, { vanishOnce: sentinel });

    // The holder read of the sentinel lands ENOENT once, the loop retries, links the sentinel (998 is dead),
    // moves it aside, reads the stale lock — whose holder is dead too — and clears.
    await acquirePidLock({ file, pid: PID, isAlive: alive(false), logger, fs });

    expect(fs.files.get(file)).toBe(String(PID));
    expect(fs.files.get(sentinel)).toBeUndefined();
  });

  it('rethrows a sentinel-holder read failure that is not ENOENT', async () => {
    const fs = inMemoryPidLockFs(
      { [file]: '777', [`${file}.clear`]: '998' },
      {
        sentinelHolderReadFails: 'EACCES',
      },
    );

    await expect(acquirePidLock({ file, pid: PID, isAlive: alive(false), logger, fs })).rejects.toThrow(
      'EACCES: denied',
    );
  });

  it('waits while a live clearer holds the sentinel, polling, then clears once it is free', async () => {
    const sentinel = `${file}.clear`;
    let live = true;
    const fs = inMemoryPidLockFs({ [file]: '777', [sentinel]: '5151' }, {});

    // The sentinel's 5151 is alive only until the first poll; the stale lock's 777 and ours are decided plainly.
    await acquirePidLock({
      file,
      pid: PID,
      isAlive: (pid) => pid === PID || (pid === 5151 && live),
      logger,
      fs: {
        ...fs,
        sleep: async (ms) => {
          live = false;
          fs.slept.push(ms);
          await Promise.resolve();
        },
      },
    });

    expect(fs.files.get(file)).toBe(String(PID));
    expect(fs.files.get(sentinel)).toBeUndefined();
    expect(fs.slept).toEqual([10]);
  });

  it('gives up after 2 s of a live clearer holding the sentinel', async () => {
    const sentinel = `${file}.clear`;
    const fs = inMemoryPidLockFs({ [file]: '777', [sentinel]: '5151' }, {});
    let time = 0;

    // The stale lock's 777 is dead (so we go to clear it) but the sentinel's 5151 never dies: the wait runs to
    // its deadline, driven by the clock we advance in sleep.
    const error = await acquirePidLock({
      file,
      pid: PID,
      isAlive: (pid) => pid === 5151,
      logger,
      fs: {
        ...fs,
        sleep: async (ms) => {
          time += ms;
          await Promise.resolve();
        },
        now: () => time,
      },
    }).catch((e: unknown) => e);

    expect((error as Error).message).toBe(`${sentinel} has been held by live process 5151 for 2000 ms`);
  });

  it('renames a dead clearer’s sentinel aside when it differs from what we read, and links it back only when free', async () => {
    // A dead clearer's sentinel '998' is moved aside (rename ENOENT path covered too: the moved file is read
    // back under the aside name), read back unchanged, and released. The lock under it is cleared.
    const sentinel = `${file}.clear`;
    const fs = inMemoryPidLockFs({ [file]: '777', [sentinel]: '998' }, {});

    await acquirePidLock({ file, pid: PID, isAlive: alive(false), logger, fs });

    expect(fs.files.get(file)).toBe(String(PID));
    expect(fs.files.get(sentinel)).toBeUndefined();
  });

  it('rethrows a sentinel-holder read failure that is not ENOENT from release too', async () => {
    // releaseSentinel reads the sentinel to see whether it still holds our pid; a read failure that is not
    // ENOENT is not survivable there either.
    const sentinel = `${file}.clear`;
    const fs = inMemoryPidLockFs({ [file]: '777' }, {});
    const plainRead = fs.read.bind(fs);
    fs.read = async (path) => {
      if (path === sentinel) throw errno('EACCES', `EACCES: denied`);
      return plainRead(path);
    };

    await expect(acquirePidLock({ file, pid: PID, isAlive: alive(false), logger, fs })).rejects.toThrow(
      'EACCES: denied',
    );
  });

  it('waits out a sentinel vanished during its release until the deadline, then leaves it gone', async () => {
    // releaseSentinel finds the sentinel gone at its read; another taker has it moved aside for a moment. It
    // looks again, polling, until the wait's deadline — then gives up and leaves the sentinel as it stands.
    const sentinel = `${file}.clear`;
    const fs = inMemoryPidLockFs({ [file]: '777' }, {});
    let time = 0;
    const plainRead = fs.read.bind(fs);
    fs.read = async (path) => {
      if (path === sentinel) throw errno('ENOENT', `ENOENT: ${path}`);
      return plainRead(path);
    };
    const plainSleep = fs.sleep.bind(fs);
    fs.sleep = async (ms) => {
      time += ms;
      await plainSleep(ms);
    };
    fs.now = () => time;

    await acquirePidLock({ file, pid: PID, isAlive: alive(false), logger, fs });

    // The lock was cleared; the sentinel — unreadable for the whole wait, so never ours to remove — is left
    // as it stands, holding what we linked into it.
    expect(fs.files.get(file)).toBe(String(PID));
    expect(fs.files.get(sentinel)).toBe(String(PID));
    expect(time).toBeGreaterThanOrEqual(2000);
  });

  it('rethrows a failure to move a dead sentinel aside that is not ENOENT', async () => {
    // Dead holder read ('998'), the rename aside fails EACCES: not something to retry, so the error comes out.
    const sentinel = `${file}.clear`;
    const fs = inMemoryPidLockFs({ [file]: '777', [sentinel]: '998' }, {});
    const plainRename = fs.rename.bind(fs);
    fs.rename = async (from, to) => {
      if (from === sentinel && to.startsWith(`${file}.clear.`)) throw errno('EACCES', `EACCES: denied`);
      return plainRename(from, to);
    };

    await expect(acquirePidLock({ file, pid: PID, isAlive: alive(false), logger, fs })).rejects.toThrow(
      'EACCES: denied',
    );
  });

  it('rethrows a failure to link the clear-sentinel that is not EEXIST', async () => {
    // The sentinel's link fails EACCES: tryLinkSentinel rethrows instead of treating it as a held sentinel.
    const sentinel = `${file}.clear`;
    const fs = inMemoryPidLockFs({ [file]: '777' }, {});
    const plainLink = fs.link.bind(fs);
    fs.link = async (existing, path) => {
      if (path === sentinel) throw errno('EACCES', `EACCES: denied`);
      return plainLink(existing, path);
    };

    await expect(acquirePidLock({ file, pid: PID, isAlive: alive(false), logger, fs })).rejects.toThrow(
      'EACCES: denied',
    );
  });

  it('puts a sentinel back unchanged when what moved aside is not what we read, and still clears once', async () => {
    // We read '998' (dead); by the time the rename aside lands, the sentinel holds a live taker's '5151' in
    // place (planted here by the read): what moved is not what we read, so it is linked back — which now fails
    // EEXIST, swallowed, since the live taker's sentinel is linked. The loop then waits for it alive — no:
    // planted 5151 is decided dead by this test's isAlive, so it is moved aside and removed, and the lock clears.
    const sentinel = `${file}.clear`;
    const fs = inMemoryPidLockFs({ [file]: '777', [sentinel]: '998' }, {});
    let asideReads = 0;
    const plainRead = fs.read.bind(fs);
    fs.read = async (path) => {
      if (path.startsWith(`${file}.clear.`)) {
        asideReads += 1;
        if (asideReads === 1) {
          fs.files.set(sentinel, '5151');
          return '5151-aside';
        }
      }
      return plainRead(path);
    };

    await acquirePidLock({ file, pid: PID, isAlive: alive(false), logger, fs });

    expect(fs.files.get(file)).toBe(String(PID));
    expect(fs.files.get(sentinel)).toBeUndefined();
    expect(asideReads).toBeGreaterThanOrEqual(1);
  });

  it('rethrows a failure to link the moved sentinel back that is not EEXIST', async () => {
    // What moved aside is not what we read, so it is linked back — and that link fails EACCES, which is not
    // survivable there (only the EEXIST of another taker's sentinel is).
    const sentinel = `${file}.clear`;
    const fs = inMemoryPidLockFs({ [file]: '777', [sentinel]: '998' }, {});
    let asideReads = 0;
    const plainRead = fs.read.bind(fs);
    fs.read = async (path) => {
      if (path.startsWith(`${file}.clear.`)) {
        asideReads += 1;
        if (asideReads === 1) return '5151-aside'; // not what we read: link it back
      }
      return plainRead(path);
    };
    const plainLink = fs.link.bind(fs);
    fs.link = async (existing, path) => {
      if (existing.startsWith(`${file}.clear.`) && path === sentinel) {
        throw errno('EACCES', `EACCES: denied`);
      }
      return plainLink(existing, path);
    };

    await expect(acquirePidLock({ file, pid: PID, isAlive: alive(false), logger, fs })).rejects.toThrow(
      'EACCES: denied',
    );
  });

  it('rethrows a lock-read failure inside the sentinel that is not ENOENT', async () => {
    // Holding the clear-sentinel, clearStale re-reads the lock; a failure that is not ENOENT is not
    // "another clearer removed it", so it comes out of the taker.
    const fs = inMemoryPidLockFs({ [file]: '777' }, {});
    let lockReads = 0;
    const plainRead = fs.read.bind(fs);
    fs.read = async (path) => {
      if (path === file) {
        lockReads += 1;
        if (lockReads === 2) throw errno('EACCES', `EACCES: denied`); // clearStale's own read
      }
      return plainRead(path);
    };

    await expect(acquirePidLock({ file, pid: PID, isAlive: alive(false), logger, fs })).rejects.toThrow(
      'EACCES: denied',
    );
    expect(lockReads).toBe(2);
  });

  it('retries when the sentinel is gone by the time its dead holder is moved aside (rename ENOENT)', async () => {
    const sentinel = `${file}.clear`;
    const fs = inMemoryPidLockFs({ [file]: '777', [sentinel]: '998' }, {});
    // readSentinelHolder hands back '998', then another clearer removes the sentinel before our rename:
    // the rename lands ENOENT, moveAsideDeadSentinel returns, and the loop's next link takes the sentinel.
    let sentinelReads = 0;
    const plainRead = fs.read.bind(fs);
    fs.read = async (path) => {
      if (path === sentinel) {
        sentinelReads += 1;
        if (sentinelReads === 1) {
          fs.files.delete(sentinel);
          return '998'; // what we read, before it vanished
        }
      }
      return plainRead(path);
    };

    await acquirePidLock({ file, pid: PID, isAlive: alive(false), logger, fs });

    expect(fs.files.get(file)).toBe(String(PID));
    expect(fs.files.get(sentinel)).toBeUndefined();
  });
});

describe('releasePidLock through the release function (injected fs)', () => {
  beforeEach(async () => {
    file = join(await mkdtemp(join(tmpdir(), 'asha-lock-rel-')), '.lock');
    logger = new RecordingLogger();
    asked = [];
  });

  it('removes only a lock that still holds our pid', async () => {
    const fs = inMemoryPidLockFs({}, {});
    const files = fs.files;
    const release = await acquirePidLock({ file, pid: PID, isAlive: alive(true), logger, fs });
    expect(files.get(file)).toBe(String(PID));

    await release();

    expect(files.get(file)).toBeUndefined();
  });
});

describe('isAlive', () => {
  // Above macOS's and Linux's default pid_max, so no process can hold it.
  const UNUSED_PID = 2 ** 22 - 1;

  beforeAll(() => {
    let code: string | undefined;
    try {
      process.kill(UNUSED_PID, 0);
    } catch (error) {
      code = (error as NodeJS.ErrnoException).code;
    }
    // Precondition: if this fails, the pid below is in use and the test proves nothing.
    expect(code).toBe('ESRCH');
  });

  it('is true for this process', () => {
    expect(isAlive(process.pid)).toBe(true);
  });

  it('is false for a pid no process holds', () => {
    expect(isAlive(UNUSED_PID)).toBe(false);
  });

  it('is true for a live process of another user, and rethrows an errno it does not know', () => {
    expect(liveOf({ code: 'EPERM' })).toBe(true);
    expect(() => liveOf(errno('EACCES'))).toThrow('EACCES: denied');
    expect(liveOf({ code: 'ESRCH' })).toBe(false);
  });
});
