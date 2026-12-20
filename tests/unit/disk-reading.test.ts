// The agent suite's disk reading from a file (tests/helpers/disk-reading.ts; docs/plans/archive/film-crew.md decision 63):
// absent, the listing's figures pass through; present, exactly its two figures; anything else rejects naming the file.
// writeDiskReading writes the file whole or removes it, and refuses figures no disk could have.

import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { DISK_READING_FILE, fileDiskReading, onSuiteHome, writeDiskReading } from '../helpers/disk-reading.js';

/** A space's request: the lab channel, the listing's 100 GB free of 200 GB. */
const REQUEST = { channel: 'lab', free: 100_000_000_000, volumeBytes: 200_000_000_000 };
const FULL = { free: 10_737_418_240, volumeBytes: 214_748_364_800 };

let home: string;
let path: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'asha-disk-reading-'));
  path = join(home, DISK_READING_FILE);
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe('fileDiskReading', () => {
  it('with no file, answers the listing’s figures', async () => {
    expect(await fileDiskReading(path)(REQUEST)).toEqual({ free: REQUEST.free, volumeBytes: REQUEST.volumeBytes });
  });

  it('with a file, answers exactly its figures, and reads it again at every call', async () => {
    const reading = fileDiskReading(path);
    await writeFile(path, JSON.stringify(FULL));
    expect(await reading(REQUEST)).toEqual(FULL);
    await rm(path);
    expect(await reading(REQUEST)).toEqual({ free: REQUEST.free, volumeBytes: REQUEST.volumeBytes });
  });

  // The accepting edges: a full disk (free 0, fx-k's kind of figure), the smallest disk, and a disk wholly free.
  it.each([[{ free: 0, volumeBytes: 1 }], [{ free: 2, volumeBytes: 2 }]])(
    'a file of %j answers exactly it',
    async (figures) => {
      await writeFile(path, JSON.stringify(figures));
      expect(await fileDiskReading(path)(REQUEST)).toEqual(figures);
    },
  );

  it('a file that is not JSON rejects naming the file and the parser’s own words', async () => {
    await writeFile(path, '{');
    const parser = ((): string => {
      try {
        JSON.parse('{');
        return 'parsed';
      } catch (error) {
        return (error as Error).message;
      }
    })();
    await expect(fileDiskReading(path)(REQUEST)).rejects.toEqual(new Error(`${path} is not JSON: ${parser}`));
  });

  it.each([
    ['[1, 2]', 'is not a JSON object'],
    ['null', 'is not a JSON object'],
    ['{"free": 1}', 'holds ["free"], not exactly free and volumeBytes'],
    [
      '{"free": 1, "volumeBytes": 2, "extra": 3}',
      'holds ["extra","free","volumeBytes"], not exactly free and volumeBytes',
    ],
    ['{"free": "1", "volumeBytes": 2}', 'free "1" and volumeBytes 2 must be safe integers'],
    ['{"free": 1, "volumeBytes": "2"}', 'free 1 and volumeBytes "2" must be safe integers'],
    ['{"free": 1, "volumeBytes": 2.5}', 'free 1 and volumeBytes 2.5 must be safe integers'],
    ['{"free": 0, "volumeBytes": 0}', 'volumeBytes 0 must be above 0'],
    ['{"free": 3, "volumeBytes": 2}', 'free 3 must be from 0 to volumeBytes 2'],
    ['{"free": -1, "volumeBytes": 2}', 'free -1 must be from 0 to volumeBytes 2'],
  ])('a file of %s rejects, naming the file and why', async (text, why) => {
    await writeFile(path, text);
    await expect(fileDiskReading(path)(REQUEST)).rejects.toEqual(new Error(`${path} ${why}`));
  });

  it('a file it cannot read for another reason rejects with that error', async () => {
    const folder = join(home, 'a-folder');
    await mkdir(folder);
    const rejected: unknown = await fileDiskReading(folder)(REQUEST).then(
      () => 'resolved',
      (error: unknown) => error,
    );
    expect([rejected instanceof Error, rejected]).toEqual([
      true,
      expect.objectContaining({
        code: 'EISDIR',
        syscall: 'read',
        message: 'EISDIR: illegal operation on a directory, read',
      }),
    ]);
  });
});

describe('writeDiskReading', () => {
  it('writes the figures whole, leaving no temp file, and removes the file when given none', async () => {
    writeDiskReading(home, FULL);
    expect([await readFile(path, 'utf8'), await readdir(home)]).toEqual([
      `${JSON.stringify(FULL)}\n`,
      [DISK_READING_FILE],
    ]);
    writeDiskReading(home, undefined);
    expect(await readdir(home)).toEqual([]);
    // Removing an absent file is no error.
    writeDiskReading(home, undefined);
    expect(await readdir(home)).toEqual([]);
  });

  it.each([[FULL], [{ free: 0, volumeBytes: 1 }], [{ free: 2, volumeBytes: 2 }]])(
    'what it writes, %j, fileDiskReading answers',
    async (figures) => {
      writeDiskReading(home, figures);
      expect(await fileDiskReading(path)(REQUEST)).toEqual(figures);
    },
  );

  it.each([
    [{ free: 3, volumeBytes: 2 }, 'free 3 must be from 0 to volumeBytes 2'],
    [{ free: 0.5, volumeBytes: 2 }, 'free 0.5 and volumeBytes 2 must be safe integers'],
    [{ free: 0, volumeBytes: -1 }, 'volumeBytes -1 must be above 0'],
    [{ free: 1, volumeBytes: 2.5 }, 'free 1 and volumeBytes 2.5 must be safe integers'],
  ])('refuses %j and writes nothing', async (figures, why) => {
    expect(() => {
      writeDiskReading(home, figures);
    }).toThrow(new Error(`the disk reading ${JSON.stringify(figures)} ${why}`));
    expect(await readdir(home)).toEqual([]);
  });
});

describe('onSuiteHome (the disk-reading daemon’s guard)', () => {
  it.each([
    ['/tmp/x/asha-agents-film-abc', '/tmp/x', true],
    ['/Users/u/asha-agents-film-abc', '/tmp/x', false],
    ['/tmp/x/deeper/asha-agents-film-abc', '/tmp/x', false],
    ['/tmp/x/asha-other-abc', '/tmp/x', false],
    ['/tmp/x/asha-agents-', '/tmp/x', false],
  ])('%s in %s: %s', (suiteHome, temp, on) => {
    expect(onSuiteHome(suiteHome, temp)).toBe(on);
  });
});
