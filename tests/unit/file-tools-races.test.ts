// The file tools' races no seam can stage, and their read on Linux (the round-1 code review of 2026-11-05,
// R1-COVERAGE-001): a thing removed or replaced between two of a call's own steps, by `lstat` and `readdir` wrapped so
// a test fails one path at one moment. Everything else is the real file system; file-tools.test.ts holds the rest.

import { mkdir, mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fileTools } from '../../src/agent-sdk/index.js';
import { present } from '../../src/shared/assert-present.js';
import { RecordingAgentLog } from '../helpers/fakes.js';
import { DEFAULT_SPACE_BOUNDS } from '../../src/shared/allowance.js';

const fs = vi.hoisted(() => ({
  /** Runs before each wrapped call, with its path: a test throws from here or rewrites the path it returns. */
  lstat: undefined as ((path: string) => string | undefined) | undefined,
  readdir: undefined as ((path: string) => string | undefined) | undefined,
  readdirCalls: [] as string[],
}));

vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof import('node:fs/promises')>();
  return {
    ...real,
    lstat: (path: string) => real.lstat(fs.lstat?.(path) ?? path),
    readdir: (path: string, options: { withFileTypes: true }) => {
      fs.readdirCalls.push(path);
      return real.readdir(fs.readdir?.(path) ?? path, options);
    },
  };
});

const errnoError = (code: string) => Object.assign(new Error(code), { code });

afterEach(() => {
  fs.lstat = undefined;
  fs.readdir = undefined;
  fs.readdirCalls.length = 0;
});

async function workspace(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'asha-files-race-'));
}

function run(root: string, tool: string, args: Record<string, unknown>, channel = false) {
  const tools = fileTools({
    workspace: channel ? join(root, 'unused') : root,
    channelSpace: channel ? root : null,
    channelBounds: () => DEFAULT_SPACE_BOUNDS,
    handle: 'hewo-1',
    log: new RecordingAgentLog(),
  });
  return present(tools.get(tool), 'the file tool').run(args, new AbortController().signal);
}

/** Fails `path`'s `n`th wrapped lstat (1-based) with `code`, every other as it is. */
function failLstat(path: string, n: number, code: string): void {
  let seen = 0;
  fs.lstat = (p) => {
    if (p !== path) return undefined;
    seen += 1;
    if (seen === n) throw errnoError(code);
    return undefined;
  };
}

describe('list_files', () => {
  // These two stage the lstat of an entry's size by its name, which only the read by name makes: off Linux, as on the
  // macOS the daemon runs on. On Linux the folder is read through its descriptor (the block below), so they run there
  // with the platform given as darwin, as the Linux block runs here with it given as linux.
  describe('by name, where the platform is not Linux', () => {
    beforeEach(() => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('leaves out a file removed since the listing', async () => {
      const root = await workspace();
      await writeFile(join(root, 'gone.txt'), 'x');
      await writeFile(join(root, 'kept.txt'), 'xy');
      // Its walk's lstats name the root; only the entry's size names the file.
      failLstat(join(root, 'gone.txt'), 1, 'ENOENT');
      expect(await run(root, 'list_files', { path: '.' })).toEqual({
        ok: true,
        value: { entries: [{ name: 'kept.txt', type: 'file', size: 2 }] },
      });
    });

    it("fails with any other error of an entry's size, its reason by its code", async () => {
      const root = await workspace();
      await writeFile(join(root, 'locked.txt'), 'x');
      failLstat(join(root, 'locked.txt'), 1, 'EACCES');
      expect(await run(root, 'list_files', { path: '.' })).toEqual({ ok: false, reason: 'not_permitted' });
    });
  });

  describe('on Linux, where agents run', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('reads the folder through its descriptor, never again by name: its names and its sizes', async () => {
      const root = await workspace();
      await writeFile(join(root, 'a.txt'), 'xyz');
      const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
      const descriptor = /^\/proc\/self\/fd\/\d+/;
      // macOS has no /proc: each read through the descriptor is answered from the folder it stands for.
      const fromFolder = (path: string) => (descriptor.test(path) ? path.replace(descriptor, root) : undefined);
      fs.readdir = fromFolder;
      const lstats: string[] = [];
      fs.lstat = (path) => {
        lstats.push(path);
        return fromFolder(path);
      };
      const outcome = await run(root, 'list_files', { path: '.' });
      platform.mockRestore();
      expect(outcome).toEqual({ ok: true, value: { entries: [{ name: 'a.txt', type: 'file', size: 3 }] } });
      expect(fs.readdirCalls).toEqual([expect.stringMatching(descriptor)]);
      expect(lstats.filter((p) => p.endsWith('a.txt'))).toEqual([`${present(fs.readdirCalls[0], 'the read')}/a.txt`]);
    });
  });
});

describe('a walk', () => {
  it('a folder on the way replaced by a file between two steps is not_found', async () => {
    const root = await workspace();
    await mkdir(join(root, 'a'));
    await writeFile(join(root, 'a', 'b.txt'), 'x');
    failLstat(join(root, 'a', 'b.txt'), 1, 'ENOTDIR');
    expect(await run(root, 'read_file', { path: 'a/b.txt' })).toEqual({ ok: false, reason: 'not_found' });
  });

  it('a folder on the way removed between two steps is not_found', async () => {
    const root = await workspace();
    await mkdir(join(root, 'a'));
    await writeFile(join(root, 'a', 'b.txt'), 'x');
    failLstat(join(root, 'a'), 1, 'ENOENT');
    expect(await run(root, 'read_file', { path: 'a/b.txt' })).toEqual({ ok: false, reason: 'not_found' });
  });
});

describe("a write's folders", () => {
  it('a folder replaced by a file while they are checked is not_found', async () => {
    const root = await workspace();
    await mkdir(join(root, 'a', 'b'), { recursive: true });
    // The walk before the write is the first; the check before the folders are made, the second.
    failLstat(join(root, 'a', 'b'), 2, 'ENOTDIR');
    expect(await run(root, 'write_file', { path: 'a/b/c.txt', content: 'x' })).toEqual({
      ok: false,
      reason: 'not_found',
    });
    expect(await readdir(join(root, 'a', 'b'))).toEqual([]);
  });

  it('any other error while they are checked fails by its code', async () => {
    const root = await workspace();
    await mkdir(join(root, 'a', 'b'), { recursive: true });
    failLstat(join(root, 'a', 'b'), 2, 'EACCES');
    expect(await run(root, 'write_file', { path: 'a/b/c.txt', content: 'x' })).toEqual({
      ok: false,
      reason: 'not_permitted',
    });
  });

  it('counting the missing folders of a /channel write: any other error fails by its code', async () => {
    const root = await workspace();
    await mkdir(join(root, 'a'));
    // The walk before the write is the first; the count of /channel's missing folders, the second.
    failLstat(join(root, 'a'), 2, 'EACCES');
    expect(await run(root, 'write_file', { path: '/channel/a/b.txt', content: 'x' }, true)).toEqual({
      ok: false,
      reason: 'not_permitted',
    });
    expect(await readdir(join(root, 'a'))).toEqual([]);
  });

  it('counting the missing folders of a /channel write: one removed since the walk counts as missing', async () => {
    const root = await workspace();
    await mkdir(join(root, 'a'));
    failLstat(join(root, 'a'), 2, 'ENOENT');
    expect(await run(root, 'write_file', { path: '/channel/a/b.txt', content: 'x' }, true)).toEqual({
      ok: true,
      value: { path: '/channel/a/b.txt', size: 1 },
    });
  });
});

describe('counting a root', () => {
  it('a file removed while counted is left out of the count', async () => {
    const root = await workspace();
    await writeFile(join(root, 'gone.txt'), 'x');
    failLstat(join(root, 'gone.txt'), 1, 'ENOENT');
    expect(await run(root, 'write_file', { path: 'a.txt', content: 'x' })).toEqual({
      ok: true,
      value: { path: '/workspace/a.txt', size: 1 },
    });
  });

  it('any other error of a counted file fails by its code', async () => {
    const root = await workspace();
    await writeFile(join(root, 'locked.txt'), 'x');
    failLstat(join(root, 'locked.txt'), 1, 'EACCES');
    expect(await run(root, 'write_file', { path: 'a.txt', content: 'x' })).toEqual({
      ok: false,
      reason: 'not_permitted',
    });
    expect(await readdir(root)).toEqual(['locked.txt']);
  });

  it('a folder removed while counted is skipped', async () => {
    const root = await workspace();
    await mkdir(join(root, 'gone'));
    fs.readdir = (path) => {
      if (path === join(root, 'gone')) throw errnoError('ENOENT');
      return undefined;
    };
    expect(await run(root, 'write_file', { path: 'a.txt', content: 'x' })).toEqual({
      ok: true,
      value: { path: '/workspace/a.txt', size: 1 },
    });
  });
});
