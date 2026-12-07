// `treeDigest`, `HuggingFaceModelStore.ensure`: the cache checked again once the lock is held, a 200 with no body
// failing as `http_status`, a stat error other than a missing file rethrown, the stall bound on fake timers and not 1
// ms sooner, `LockHeld` while a live process holds the lock, and each error compared whole; a lock per cache folder, so
// another model downloads while one is held, both locks and both staging folders seen at once, and a sweep that spares
// a live pid's staging (host-pack-auto-install R9); a staging folder an older asha named swept only under the
// cache-wide `.lock`, taken without waiting and only when there is one — left, with the lock, while a live process
// holds it, cleared and taken when its holder is dead, and a failure to take it other than a live holder rejecting the
// ensure with that error, nothing swept (the code review's R1-DESIGN-002); progress at a file's start and each whole
// step, each file's marks counted afresh, and none to an ensure that shares another's download; a 2.5 GiB download on
// the store's own 1 GiB step reported at 0, 1 and 2 GiB, its staged file the one seam (A4); each report made as its
// bytes are received — the bytes written by then, and the files asked for, in each report (R3, the unit-test review's
// R1-SEM-001); the caller's stop rejecting with its reason, leaving nothing, and a stop given first fetching and
// logging nothing and releasing the lock (R3, R8); a second `ensure` of an entry whose download is in flight sharing
// it, the lock taken once and each file fetched once (an entry of the same files under another id and weights too, each
// given its own weights path), and a failed download's same error given to both, the next `ensure` downloading again
// (R2-SEM-088); and the resume folder, free space and a large download's events (`docs/plans/archive/model-builds.md`
// R15–R17, A16, A17, A18's store half): a part file continued by `Range` on a 206 and started again on any other
// answer, kept files hashed again, a continued file of another sha256 refused, the 30-day sweep, `insufficient_disk`
// before any request, the events and the rate file ; `installed`, a remote caller's check that downloads nothing
// (`cloud-connect-inference` R40)

import { createHash, type Hash } from 'node:crypto';
import { mkdirSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { Writable } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CatalogueEntry, CatalogueFile } from '../../src/daemon/definitions/index.js';
import {
  HuggingFaceModelStore,
  ModelCacheCorrupt,
  ModelDigestMismatch,
  ModelFetchFailed,
  treeDigest,
} from '../../src/daemon/model-store/index.js';
import { LockHeld } from '../../src/daemon/process/pid-lock.js';
import { present } from '../../src/shared/assert-present.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { FakeFetch, RecordingLogger } from '../helpers/fakes.js';

// Every createWriteStream call is recorded; a stream a test arms is what the next call returns, and every other call
// is the real one.
const armed = vi.hoisted(() => ({ stream: undefined as Writable | undefined, calls: [] as unknown[][] }));

vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  return {
    ...real,
    createWriteStream: (path: string, options: { flags: string; flush: boolean }) => {
      armed.calls.push(['createWriteStream', path, options]);
      const stream = armed.stream;
      if (stream === undefined) return real.createWriteStream(path, options);
      armed.stream = undefined;
      return stream;
    },
  };
});

// While a test records (`disk.on`), every fsync through a handle `open` returned, and every rename, in order — each
// still done for real.
const disk = vi.hoisted(() => ({ on: false, calls: [] as unknown[][] }));

// Every hard link asked for, each still made for real: in this store only the pid lock makes one, linking a file of its
// own to `.lock` to take it — so each is one attempt to take the cache's lock.
const links = vi.hoisted(() => ({ calls: [] as [string, string][] }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...real,
    open: async (...args: Parameters<typeof real.open>) => {
      const handle = await real.open(...args);
      if (!disk.on) return handle;
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        disk.calls.push(['sync', args[0]]);
        await sync();
      };
      return handle;
    },
    rename: async (from: string, to: string) => {
      if (disk.on) disk.calls.push(['rename', from, to]);
      await real.rename(from, to);
    },
    link: async (existing: string, path: string) => {
      links.calls.push([existing, path]);
      await real.link(existing, path);
    },
  };
});

afterEach(() => {
  armed.stream = undefined;
  armed.calls = [];
  disk.on = false;
  disk.calls = [];
  links.calls = [];
});

/** Every callback node has queued — its next ticks, the promises they settle, its immediates — has run. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

const BASE = 'https://hf.example';
const GIB = 1024 ** 3;
/** A volume with room for any fixture (R15). */
const PLENTY = 100 * GIB;
const NOW = Date.parse('2026-11-26T12:00:00Z');
const DAY_MS = 24 * 60 * 60 * 1000;
const REVISION = '23749fefcc72300e3a2ad315e1317431b06b590a';
const sha256 = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex');

const WEIGHTS = new TextEncoder().encode('GGUF fake weights \u0000\u0001\u0002 payload');
const CONFIG = new TextEncoder().encode('{"nested":true}\n');
const CONTENT: Readonly<Record<string, Uint8Array>> = { 'model.gguf': WEIGHTS, 'sub/x.json': CONFIG };

const fileOf = (path: string, data: Uint8Array): CatalogueFile => ({
  path,
  size: data.byteLength,
  sha256: sha256(data),
});

function entryWith(files: readonly CatalogueFile[]): CatalogueEntry {
  return {
    kind: 'chat',
    id: 'demo-model',
    repo: 'Org/Demo-GGUF',
    revision: REVISION,
    weights: 'model.gguf',
    files,
    license: { id: 'apache-2.0', source: 'https://example/LICENSE', verified: '2026-09-26' },
    serve: { contextSize: 2048, residentPeakGiB: 2 },
    chat: {},
    toolCallStart: '<tool_call>\n',
  };
}

const ENTRY = entryWith([fileOf('model.gguf', WEIGHTS), fileOf('sub/x.json', CONFIG)]);
const urlOf = (path: string) => `${BASE}/Org/Demo-GGUF/resolve/${REVISION}/${path}`;

/** Serves CONTENT by URL, the way the Hub's resolve endpoint does. */
const serveContent = (url: string): Response => {
  const path = url.slice(urlOf('').length);
  const data = CONTENT[path];
  return data === undefined ? new Response('not found', { status: 404 }) : new Response(data);
};

describe('treeDigest', () => {
  const a = { path: 'a.gguf', size: 1, sha256: 'a'.repeat(64) };
  const b = { path: 'b/c.json', size: 2, sha256: 'b'.repeat(64) };

  it('is sha256 over the path-sorted `path\\0sha256\\n` lines', () => {
    const expected = sha256(`a.gguf\0${'a'.repeat(64)}\nb/c.json\0${'b'.repeat(64)}\n`);
    expect(treeDigest([a, b])).toBe(expected);
    expect(treeDigest([a, b])).toMatch(/^[0-9a-f]{64}$/);
  });

  it('does not depend on the order files are listed in', () => {
    expect(treeDigest([b, a])).toBe(treeDigest([a, b]));
  });

  it('changes when any file sha256 or path changes', () => {
    const base = treeDigest([a, b]);
    expect(treeDigest([{ ...a, sha256: `${'a'.repeat(63)}0` }, b])).not.toBe(base);
    expect(treeDigest([a, { ...b, sha256: `0${'b'.repeat(63)}` }])).not.toBe(base);
    expect(treeDigest([{ ...a, path: 'a2.gguf' }, b])).not.toBe(base);
  });
});
describe('HuggingFaceModelStore.ensure', () => {
  let modelsDir: string;
  let logger: RecordingLogger;
  let aliveAsked: number[];

  beforeEach(async () => {
    modelsDir = join(await mkdtemp(join(tmpdir(), 'asha-models-')), 'models');
    logger = new RecordingLogger();
    aliveAsked = [];
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function store(
    fake: FakeFetch,
    overrides: {
      stallTimeoutMs?: number;
      alive?: boolean;
      isAlive?: (pid: number) => boolean;
      progressStepBytes?: number;
      freeBytes?: (path: string) => Promise<number>;
      now?: () => number;
      largeDownloadBytes?: number;
      progressUnitBytes?: number;
      pid?: number;
      hashPart?: (path: string) => Promise<Hash>;
    } = {},
  ) {
    return new HuggingFaceModelStore({
      modelsDir,
      baseUrl: BASE,
      fetch: fake.fetch,
      logger,
      stallTimeoutMs: overrides.stallTimeoutMs ?? 5_000,
      pid: overrides.pid ?? 4242,
      isAlive: (pid) => {
        aliveAsked.push(pid);
        return overrides.isAlive?.(pid) ?? overrides.alive ?? false;
      },
      ...(overrides.progressStepBytes === undefined ? {} : { progressStepBytes: overrides.progressStepBytes }),
      ...(overrides.hashPart === undefined ? {} : { hashPart: overrides.hashPart }),
      freeBytes: overrides.freeBytes ?? (() => Promise.resolve(PLENTY)),
      now: overrides.now ?? (() => NOW),
      rateFile: join(dirname(modelsDir), 'model-fetch-rate.json'),
      ...(overrides.largeDownloadBytes === undefined ? {} : { largeDownloadBytes: overrides.largeDownloadBytes }),
      ...(overrides.progressUnitBytes === undefined ? {} : { progressUnitBytes: overrides.progressUnitBytes }),
    });
  }

  const finalDir = (entry: CatalogueEntry = ENTRY) => join(modelsDir, `sha256-${treeDigest(entry.files)}`);
  /** The entry's folder's own download lock (host-pack-auto-install R9): `.lock-<the cache folder>`. */
  const lockOf = (entry: CatalogueEntry = ENTRY) => join(modelsDir, `.lock-sha256-${treeDigest(entry.files)}`);
  /** The entry's resume folder's name (model-builds R16): `.resume-<the cache folder>`. */
  const resumeName = (entry: CatalogueEntry = ENTRY) => `.resume-sha256-${treeDigest(entry.files)}`;
  const resumeOf = (entry: CatalogueEntry = ENTRY) => join(modelsDir, resumeName(entry));
  /** Every file the entry's resume folder holds, by its path there, sorted. */
  async function resumeFiles(entry: CatalogueEntry = ENTRY): Promise<string[]> {
    const dir = resumeOf(entry);
    const found = await readdir(dir, { recursive: true, withFileTypes: true });
    return found
      .filter((e) => e.isFile())
      .map((e) => join(e.parentPath, e.name).slice(dir.length + 1))
      .sort(byCodeUnit);
  }

  /** The entry's folder, as a download promotes it: every file at its path, `content` its bytes. */
  async function cache(content: Readonly<Record<string, Uint8Array>> = CONTENT): Promise<void> {
    for (const [path, data] of Object.entries(content)) {
      await mkdir(dirname(join(finalDir(), path)), { recursive: true });
      await writeFile(join(finalDir(), path), data);
    }
  }

  /** The record a download of `path` logs as it begins. */
  const downloading = (path: string, size: number) => ({
    level: 'info',
    event: 'model.file_downloading',
    fields: { model: 'demo-model', path, size },
  });
  /** Every double's record in one value: each request's URL and redirect mode, every log record, each pid asked about. */
  const calls = (fake: FakeFetch) => ({
    fetched: fake.requests.map((r) => [r.url, r.init?.redirect]),
    log: logger.entries,
    alive: aliveAsked,
  });

  it('returns a cached directory without fetching anything', async () => {
    await cache();
    const fake = new FakeFetch(serveContent);

    const result = await store(fake).ensure(ENTRY);

    expect(result).toEqual({ dir: finalDir(), weightsPath: join(finalDir(), 'model.gguf'), status: 'cached' });
    expect(calls(fake)).toEqual({
      fetched: [],
      log: [{ level: 'info', event: 'model.cache_hit', fields: { model: 'demo-model', dir: finalDir() } }],
      alive: [],
    });
  });

  describe("installed (cloud-connect-inference R40): a remote caller's check, which downloads nothing", () => {
    it('answers a cached folder as ensure would, fetching nothing, taking no lock', async () => {
      await cache();
      const fake = new FakeFetch(serveContent);
      expect(await store(fake).installed(ENTRY)).toEqual({
        dir: finalDir(),
        weightsPath: join(finalDir(), 'model.gguf'),
        status: 'cached',
      });
      expect(calls(fake)).toEqual({
        fetched: [],
        log: [{ level: 'info', event: 'model.cache_hit', fields: { model: 'demo-model', dir: finalDir() } }],
        alive: [],
      });
    });

    it('answers undefined for a model not in the cache, fetching nothing and making no folder', async () => {
      const fake = new FakeFetch(serveContent);
      expect(await store(fake).installed(ENTRY)).toBeUndefined();
      expect(calls(fake)).toEqual({ fetched: [], log: [], alive: [] });
      await expect(readdir(modelsDir)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('throws ModelCacheCorrupt for a folder cut short, as ensure does, removing nothing', async () => {
      await cache({ 'model.gguf': WEIGHTS });
      const fake = new FakeFetch(serveContent);
      await expect(store(fake).installed(ENTRY)).rejects.toEqual(
        new ModelCacheCorrupt(finalDir(), 'sub/x.json', CONFIG.byteLength, undefined),
      );
      expect(fake.requests).toEqual([]);
      expect(await readdir(finalDir())).toEqual(['model.gguf']);
    });
  });

  it('downloads every file from its pinned URL into sha256-<tree digest>/<path>', async () => {
    const fake = new FakeFetch(serveContent);

    const result = await store(fake).ensure(ENTRY);

    expect(result).toEqual({ dir: finalDir(), weightsPath: join(finalDir(), 'model.gguf'), status: 'downloaded' });
    expect(fake.requests.map((r) => r.url)).toEqual([urlOf('model.gguf'), urlOf('sub/x.json')]);
    expect(fake.requests.map((r) => r.init?.redirect)).toEqual(['follow', 'follow']);
    expect(fake.requests.every((r) => r.init?.signal instanceof AbortSignal)).toBe(true);
    expect(new Uint8Array(await readFile(join(finalDir(), 'model.gguf')))).toEqual(WEIGHTS);
    expect(new Uint8Array(await readFile(join(finalDir(), 'sub', 'x.json')))).toEqual(CONFIG);
    // Promoted, staging gone, lock released: only the final directory remains.
    expect(await readdir(modelsDir)).toEqual([`sha256-${treeDigest(ENTRY.files)}`]);
    expect(logger.entries).toEqual([
      {
        level: 'info',
        event: 'model.file_downloading',
        fields: { model: 'demo-model', path: 'model.gguf', size: WEIGHTS.byteLength },
      },
      {
        level: 'info',
        event: 'model.file_downloading',
        fields: { model: 'demo-model', path: 'sub/x.json', size: CONFIG.byteLength },
      },
      { level: 'info', event: 'model.downloaded', fields: { model: 'demo-model', dir: finalDir() } },
    ]);
    expect(aliveAsked).toEqual([]);
  });

  // R2-DESIGN-016: a cache hit checks every file is there at its pinned size (a stat each), never re-hashing the weights.
  describe('refuses a cached folder whose files are not all there at their pinned sizes: ModelCacheCorrupt, nothing fetched, nothing removed', () => {
    it.each([
      ['missing', { 'model.gguf': WEIGHTS }, undefined, 'missing'],
      ['cut short', { 'model.gguf': WEIGHTS, 'sub/x.json': CONFIG.subarray(1) }, CONFIG.byteLength - 1, '15 bytes'],
    ])('a file %s', async (_, content, actual, found) => {
      await cache(content);
      const fake = new FakeFetch(serveContent);

      const error = await store(fake)
        .ensure(ENTRY)
        .catch((e: unknown) => e);

      expect(error).toEqual(new ModelCacheCorrupt(finalDir(), 'sub/x.json', CONFIG.byteLength, actual));
      expect(error).toMatchObject({ dir: finalDir(), path: 'sub/x.json', expected: 16, actual });
      expect((error as Error).message).toBe(
        `${join(finalDir(), 'sub', 'x.json')}: ${found}, pinned size is 16: the cached model is incomplete; remove ${finalDir()} and it is downloaded again`,
      );
      expect([fake.requests, await readdir(modelsDir), logger.entries, aliveAsked]).toEqual([
        [],
        [`sha256-${treeDigest(ENTRY.files)}`],
        [],
        [],
      ]);
    });
  });

  // §11: a stat that fails for any reason but "not there" is not taken as "not cached".
  it.each([
    [
      'of the cached folder (the models folder is a file)',
      async (): Promise<string> => {
        await mkdir(dirname(modelsDir), { recursive: true });
        await writeFile(modelsDir, 'not a folder');
        return finalDir();
      },
    ],
    [
      "of a cached folder's file (its folder is a file)",
      async (): Promise<string> => {
        await mkdir(finalDir(), { recursive: true });
        await writeFile(join(finalDir(), 'model.gguf'), WEIGHTS);
        await writeFile(join(finalDir(), 'sub'), 'not a folder');
        return join(finalDir(), 'sub', 'x.json');
      },
    ],
  ])('rethrows a stat that fails other than ENOENT — %s — as it is, fetching nothing', async (_, arrange) => {
    const path = await arrange();
    const fake = new FakeFetch(serveContent);

    const error = await store(fake)
      .ensure(ENTRY)
      .catch((e: unknown) => e);

    const { code, syscall, message } = error as NodeJS.ErrnoException;
    expect([error instanceof Error, code, syscall, (error as NodeJS.ErrnoException).path, message]).toEqual([
      true,
      'ENOTDIR',
      'stat',
      path,
      `ENOTDIR: not a directory, stat '${path}'`,
    ]);
    expect(calls(fake)).toEqual({ fetched: [], log: [], alive: [] });
  });

  it('syncs each staged file as it closes, every staging folder before the rename, and the models folder after it (R2-DESIGN-016)', async () => {
    disk.on = true;
    const fake = new FakeFetch(serveContent);

    await store(fake).ensure(ENTRY);

    const staging = dirname(present(armed.calls[0], 'the first call')[1] as string);
    expect({ in: dirname(staging), name: basename(staging) }).toEqual({ in: modelsDir, name: resumeName() });
    // Each file to its part file (model-builds R16), renamed to its path once verified.
    expect(armed.calls).toEqual([
      ['createWriteStream', join(staging, 'model.gguf.part'), { flags: 'w', flush: true }],
      ['createWriteStream', join(staging, 'sub', 'x.json.part'), { flags: 'w', flush: true }],
    ]);
    expect(disk.calls).toEqual([
      ['rename', join(staging, 'model.gguf.part'), join(staging, 'model.gguf')],
      ['rename', join(staging, 'sub', 'x.json.part'), join(staging, 'sub', 'x.json')],
      ['sync', join(staging, 'sub')],
      ['sync', staging],
      ['rename', staging, finalDir()],
      ['sync', modelsDir],
    ]);
    expect(calls(fake)).toEqual({
      fetched: [
        [urlOf('model.gguf'), 'follow'],
        [urlOf('sub/x.json'), 'follow'],
      ],
      log: [
        downloading('model.gguf', WEIGHTS.byteLength),
        downloading('sub/x.json', CONFIG.byteLength),
        { level: 'info', event: 'model.downloaded', fields: { model: 'demo-model', dir: finalDir() } },
      ],
      alive: [],
    });
  });

  it("removes, under the lock, every staging folder a killed download left — a dead pid's, or one named before R9 — each logged at warn, and never a live download's (R2-DESIGN-015; host-pack-auto-install R9)", async () => {
    // As a download killed with SIGKILL leaves them: its lock, its holder dead, and its staging folder, part-written.
    await mkdir(join(modelsDir, '.staging-0123456789ab', 'sub'), { recursive: true });
    await writeFile(join(modelsDir, '.staging-0123456789ab', 'model.gguf'), WEIGHTS.subarray(0, 8));
    await mkdir(join(modelsDir, '.staging-ffffffffffff'));
    // As R9 names them: one of a dead pid (swept), one of a live pid — another model's download in flight under its
    // own folder's lock (left alone).
    const otherFolder = `sha256-${'c'.repeat(64)}`;
    await mkdir(join(modelsDir, `.staging-777-${otherFolder}-0123456789ab`));
    await writeFile(lockOf(), '999');
    // Not a download's: the decider's staging folder, written without the lock, and names that only look alike.
    const others = [
      `.staging-888-${otherFolder}-0123456789ab`,
      '.staging-0123456789a',
      '.staging-0123456789abc',
      '.staging-ABCDEF012345',
      '.staging-decider-0123456789ab',
      'python-0123456789ab',
    ];
    for (const name of others) await mkdir(join(modelsDir, name), { recursive: true });
    const fake = new FakeFetch(serveContent);

    await expect(store(fake, { isAlive: (pid) => pid === 888 }).ensure(ENTRY)).resolves.toEqual({
      dir: finalDir(),
      weightsPath: join(finalDir(), 'model.gguf'),
      status: 'downloaded',
    });

    expect((await readdir(modelsDir)).sort(byCodeUnit)).toEqual(
      [...others, `sha256-${treeDigest(ENTRY.files)}`].sort(byCodeUnit),
    );
    expect(logger.entries).toEqual([
      { level: 'warn', event: 'lock.stale_cleared', fields: { file: lockOf(), holder: 999 } },
      {
        level: 'warn',
        event: 'model.staging_removed',
        fields: { path: join(modelsDir, '.staging-0123456789ab') },
      },
      {
        level: 'warn',
        event: 'model.staging_removed',
        fields: { path: join(modelsDir, `.staging-777-${otherFolder}-0123456789ab`) },
      },
      {
        level: 'warn',
        event: 'model.staging_removed',
        fields: { path: join(modelsDir, '.staging-ffffffffffff') },
      },
      {
        level: 'info',
        event: 'model.file_downloading',
        fields: { model: 'demo-model', path: 'model.gguf', size: WEIGHTS.byteLength },
      },
      {
        level: 'info',
        event: 'model.file_downloading',
        fields: { model: 'demo-model', path: 'sub/x.json', size: CONFIG.byteLength },
      },
      { level: 'info', event: 'model.downloaded', fields: { model: 'demo-model', dir: finalDir() } },
    ]);
    expect(aliveAsked).toEqual([999, 777, 888]);
    expect(calls(fake).fetched).toEqual([
      [urlOf('model.gguf'), 'follow'],
      [urlOf('sub/x.json'), 'follow'],
    ]);
  });

  describe("a staging folder named before R9 is an older asha's, written under the cache-wide `.lock`: swept only while that lock is taken (R1-DESIGN-002)", () => {
    const legacyLock = () => join(modelsDir, '.lock');
    const deadNew = () => `.staging-777-sha256-${'c'.repeat(64)}-0123456789ab`;
    /** Every hard link asked for, by the file it takes: the pid lock links a file of its own to the lock's path. */
    const linkedTo = () => links.calls.map(([, to]) => to);

    it("an older asha's live download holding `.lock`: its staging folder and lock are left as they are, a dead new-style one still swept", async () => {
      await mkdir(join(modelsDir, '.staging-0123456789ab'), { recursive: true });
      await writeFile(join(modelsDir, '.staging-0123456789ab', 'model.gguf'), WEIGHTS.subarray(0, 8));
      await mkdir(join(modelsDir, deadNew()));
      await writeFile(legacyLock(), '555');
      const fake = new FakeFetch(serveContent);

      await expect(store(fake, { isAlive: (pid) => pid === 555 }).ensure(ENTRY)).resolves.toEqual({
        dir: finalDir(),
        weightsPath: join(finalDir(), 'model.gguf'),
        status: 'downloaded',
      });

      expect((await readdir(modelsDir)).sort(byCodeUnit)).toEqual(
        ['.lock', '.staging-0123456789ab', `sha256-${treeDigest(ENTRY.files)}`].sort(byCodeUnit),
      );
      expect(new Uint8Array(await readFile(join(modelsDir, '.staging-0123456789ab', 'model.gguf')))).toEqual(
        WEIGHTS.subarray(0, 8),
      );
      expect(await readFile(legacyLock(), 'utf8')).toBe('555');
      expect(linkedTo()).toEqual([lockOf(), legacyLock()]);
      expect(calls(fake)).toEqual({
        fetched: [
          [urlOf('model.gguf'), 'follow'],
          [urlOf('sub/x.json'), 'follow'],
        ],
        log: [
          { level: 'warn', event: 'model.staging_removed', fields: { path: join(modelsDir, deadNew()) } },
          downloading('model.gguf', WEIGHTS.byteLength),
          downloading('sub/x.json', CONFIG.byteLength),
          { level: 'info', event: 'model.downloaded', fields: { model: 'demo-model', dir: finalDir() } },
        ],
        alive: [555, 777],
      });
    });

    it('`.lock` free: taken, the older staging folder swept under it, and released', async () => {
      await mkdir(join(modelsDir, '.staging-0123456789ab'), { recursive: true });
      const fake = new FakeFetch(serveContent);

      await expect(store(fake).ensure(ENTRY)).resolves.toEqual({
        dir: finalDir(),
        weightsPath: join(finalDir(), 'model.gguf'),
        status: 'downloaded',
      });

      expect(await readdir(modelsDir)).toEqual([`sha256-${treeDigest(ENTRY.files)}`]);
      expect(linkedTo()).toEqual([lockOf(), legacyLock()]);
      expect(calls(fake)).toEqual({
        fetched: [
          [urlOf('model.gguf'), 'follow'],
          [urlOf('sub/x.json'), 'follow'],
        ],
        log: [
          { level: 'warn', event: 'model.staging_removed', fields: { path: join(modelsDir, '.staging-0123456789ab') } },
          downloading('model.gguf', WEIGHTS.byteLength),
          downloading('sub/x.json', CONFIG.byteLength),
          { level: 'info', event: 'model.downloaded', fields: { model: 'demo-model', dir: finalDir() } },
        ],
        alive: [],
      });
    });

    it('`.lock` left by a dead holder: cleared, taken, the older staging folder swept under it, and released', async () => {
      await mkdir(join(modelsDir, '.staging-0123456789ab'), { recursive: true });
      await writeFile(legacyLock(), '555');
      const fake = new FakeFetch(serveContent);

      await expect(store(fake).ensure(ENTRY)).resolves.toEqual({
        dir: finalDir(),
        weightsPath: join(finalDir(), 'model.gguf'),
        status: 'downloaded',
      });

      // The stale `.lock` cleared under its sentinel, then taken, and released: nothing of it is left.
      expect(await readdir(modelsDir)).toEqual([`sha256-${treeDigest(ENTRY.files)}`]);
      expect(linkedTo()).toEqual([lockOf(), legacyLock(), `${legacyLock()}.clear`, legacyLock()]);
      expect(calls(fake)).toEqual({
        fetched: [
          [urlOf('model.gguf'), 'follow'],
          [urlOf('sub/x.json'), 'follow'],
        ],
        log: [
          { level: 'warn', event: 'lock.stale_cleared', fields: { file: legacyLock(), holder: 555 } },
          { level: 'warn', event: 'model.staging_removed', fields: { path: join(modelsDir, '.staging-0123456789ab') } },
          downloading('model.gguf', WEIGHTS.byteLength),
          downloading('sub/x.json', CONFIG.byteLength),
          { level: 'info', event: 'model.downloaded', fields: { model: 'demo-model', dir: finalDir() } },
        ],
        alive: [555],
      });
    });

    it('`.lock` that cannot be taken for a reason but a live holder: the ensure fails with that error, nothing swept or fetched, its own lock released', async () => {
      await mkdir(join(modelsDir, '.staging-0123456789ab'), { recursive: true });
      await mkdir(join(modelsDir, deadNew()));
      // A folder where `.lock` belongs: the link fails EEXIST, and the pid lock's read of it fails EISDIR.
      await mkdir(legacyLock());
      const fake = new FakeFetch(serveContent);

      const error = await store(fake)
        .ensure(ENTRY)
        .then(
          () => undefined,
          (e: unknown) => e as NodeJS.ErrnoException,
        );

      // The read's own error, whole: never swallowed into "leave the old folders", never wrapped.
      expect([error?.constructor, error?.code, error?.syscall, error?.message]).toEqual([
        Error,
        'EISDIR',
        'read',
        'EISDIR: illegal operation on a directory, read',
      ]);
      // Every staging folder as it was, the dead new-style one too: the sweep never began. The entry's own lock and
      // the pid lock's own file are gone.
      expect((await readdir(modelsDir)).sort(byCodeUnit)).toEqual(
        ['.lock', '.staging-0123456789ab', deadNew()].sort(byCodeUnit),
      );
      expect(linkedTo()).toEqual([lockOf(), legacyLock()]);
      expect(calls(fake)).toEqual({ fetched: [], log: [], alive: [] });
    });

    it('no older staging folder: `.lock` is never taken', async () => {
      await mkdir(join(modelsDir, deadNew()), { recursive: true });
      const fake = new FakeFetch(serveContent);

      await store(fake).ensure(ENTRY);

      expect(linkedTo()).toEqual([lockOf()]);
      expect(await readdir(modelsDir)).toEqual([`sha256-${treeDigest(ENTRY.files)}`]);
    });
  });

  it('checks the cache again once it holds the lock: a folder promoted while it took a dead holder’s lock is served as cached, nothing fetched', async () => {
    await mkdir(modelsDir, { recursive: true });
    await writeFile(lockOf(), '999');
    const fake = new FakeFetch(serveContent);
    // Asked about the holder while it takes the lock, after its first look at the cache: the folder appears just then,
    // as another process's download, promoted between the two looks, would leave it.
    const promotedMeanwhile = (): boolean => {
      for (const [path, data] of Object.entries(CONTENT)) {
        mkdirSync(dirname(join(finalDir(), path)), { recursive: true });
        writeFileSync(join(finalDir(), path), data);
      }
      return false;
    };

    const result = await store(fake, { isAlive: promotedMeanwhile }).ensure(ENTRY);

    expect(result).toEqual({ dir: finalDir(), weightsPath: join(finalDir(), 'model.gguf'), status: 'cached' });
    // The lock released: only the folder remains.
    expect(await readdir(modelsDir)).toEqual([`sha256-${treeDigest(ENTRY.files)}`]);
    expect(calls(fake)).toEqual({
      fetched: [],
      log: [
        { level: 'warn', event: 'lock.stale_cleared', fields: { file: lockOf(), holder: 999 } },
        { level: 'info', event: 'model.cache_hit', fields: { model: 'demo-model', dir: finalDir() } },
      ],
      alive: [999],
    });
  });

  it('then serves the second ensure from the cache with no further fetches', async () => {
    const fake = new FakeFetch(serveContent);
    const s = store(fake);
    await s.ensure(ENTRY);
    await expect(s.ensure(ENTRY)).resolves.toEqual({
      dir: finalDir(),
      weightsPath: join(finalDir(), 'model.gguf'),
      status: 'cached',
    });
    expect(calls(fake)).toEqual({
      fetched: [
        [urlOf('model.gguf'), 'follow'],
        [urlOf('sub/x.json'), 'follow'],
      ],
      log: [
        downloading('model.gguf', WEIGHTS.byteLength),
        downloading('sub/x.json', CONFIG.byteLength),
        { level: 'info', event: 'model.downloaded', fields: { model: 'demo-model', dir: finalDir() } },
        { level: 'info', event: 'model.cache_hit', fields: { model: 'demo-model', dir: finalDir() } },
      ],
      alive: [],
    });
  });

  describe('a second ensure of the entry while its first is in flight shares that call, never taking the lock (debt D3)', () => {
    /**
     * A fetch whose first request is held until the test releases it with a response, every later one served as the
     * Hub serves CONTENT; `requested` settles once that first request is made, by an ensure then holding the lock.
     */
    function heldFirst(): { fake: FakeFetch; requested: Promise<void>; release: (response: Response) => void } {
      let made!: () => void;
      const requested = new Promise<void>((resolve) => (made = resolve));
      let release!: (response: Response) => void;
      const held = new Promise<Response>((resolve) => (release = resolve));
      let count = 0;
      const fake = new FakeFetch((url) => {
        count += 1;
        if (count > 1) return serveContent(url);
        made();
        return held;
      });
      return { fake, requested, release };
    }

    /** Each attempt to take the lock: the pid lock's link from its own file beside `.lock`, named for pid 4242. */
    const lockTakes = () => links.calls.map(([from, to]) => ({ in: dirname(from), from: basename(from), to }));
    const aLockTake = () => ({
      in: modelsDir,
      from: expect.stringMatching(/^\.lock-sha256-[0-9a-f]{64}\.4242\.[0-9a-f]{8}$/) as string,
      to: lockOf(),
    });
    const downloaded = () => ({ dir: finalDir(), weightsPath: join(finalDir(), 'model.gguf'), status: 'downloaded' });
    /** As in one daemon: the lock names the store's own pid, and that pid is live. */
    const oneDaemon = { isAlive: (pid: number) => pid === 4242 };

    it('each file fetched once in all, the lock taken once, and both given the same CachedModel', async () => {
      const { fake, requested, release } = heldFirst();
      const s = store(fake, oneDaemon);

      const first = s.ensure(ENTRY);
      await requested;
      const second = s.ensure(ENTRY);
      release(new Response(WEIGHTS));

      expect(await Promise.allSettled([first, second])).toStrictEqual([
        { status: 'fulfilled', value: downloaded() },
        { status: 'fulfilled', value: downloaded() },
      ]);
      expect(lockTakes()).toEqual([aLockTake()]);
      // Promoted, the lock released: only the folder remains.
      expect(await readdir(modelsDir)).toEqual([`sha256-${treeDigest(ENTRY.files)}`]);
      expect(calls(fake)).toEqual({
        fetched: [
          [urlOf('model.gguf'), 'follow'],
          [urlOf('sub/x.json'), 'follow'],
        ],
        log: [
          downloading('model.gguf', WEIGHTS.byteLength),
          downloading('sub/x.json', CONFIG.byteLength),
          { level: 'info', event: 'model.downloaded', fields: { model: 'demo-model', dir: finalDir() } },
        ],
        alive: [],
      });
    });

    it('an entry of another id and weights but the same files is the same download, shared, each given its own weights path', async () => {
      const { fake, requested, release } = heldFirst();
      const s = store(fake, oneDaemon);
      const other: CatalogueEntry = { ...ENTRY, id: 'other-model', weights: 'sub/x.json' };

      const first = s.ensure(ENTRY);
      await requested;
      const second = s.ensure(other);
      release(new Response(WEIGHTS));

      expect(await Promise.allSettled([first, second])).toStrictEqual([
        { status: 'fulfilled', value: downloaded() },
        {
          status: 'fulfilled',
          value: { dir: finalDir(), weightsPath: join(finalDir(), 'sub', 'x.json'), status: 'downloaded' },
        },
      ]);
      expect(lockTakes()).toEqual([aLockTake()]);
      expect(calls(fake)).toEqual({
        fetched: [
          [urlOf('model.gguf'), 'follow'],
          [urlOf('sub/x.json'), 'follow'],
        ],
        log: [
          downloading('model.gguf', WEIGHTS.byteLength),
          downloading('sub/x.json', CONFIG.byteLength),
          { level: 'info', event: 'model.downloaded', fields: { model: 'demo-model', dir: finalDir() } },
        ],
        alive: [],
      });
    });

    it("a failed download's error given to both, the same error; once it settles the next ensure downloads again", async () => {
      const { fake, requested, release } = heldFirst();
      const s = store(fake, oneDaemon);

      const first = s.ensure(ENTRY);
      await requested;
      const second = s.ensure(ENTRY);
      // One byte short of the pinned size.
      release(new Response(WEIGHTS.subarray(1)));

      const settled = await Promise.allSettled([first, second]);
      const detail = `received ${String(WEIGHTS.byteLength - 1)} bytes, pinned size is ${String(WEIGHTS.byteLength)}`;
      expect(settled).toStrictEqual([
        { status: 'rejected', reason: new ModelFetchFailed(urlOf('model.gguf'), 'size_mismatch', detail) },
        { status: 'rejected', reason: new ModelFetchFailed(urlOf('model.gguf'), 'size_mismatch', detail) },
      ]);
      const [a, b] = settled as PromiseRejectedResult[];
      expect(present(b, 'the second').reason).toBe(present(a, 'the first').reason);
      // No lock left; the resume folder keeps the part file the body cut short (model-builds R16).
      expect(await readdir(modelsDir)).toEqual([resumeName()]);
      expect(await resumeFiles()).toEqual(['model.gguf.part']);

      // Settled, it is shared no longer: the next ensure takes the lock again and downloads afresh.
      await expect(s.ensure(ENTRY)).resolves.toStrictEqual(downloaded());
      expect(lockTakes()).toEqual([aLockTake(), aLockTake()]);
      expect(await readdir(modelsDir)).toEqual([`sha256-${treeDigest(ENTRY.files)}`]);
      expect(calls(fake)).toEqual({
        fetched: [
          [urlOf('model.gguf'), 'follow'],
          [urlOf('model.gguf'), 'follow'],
          [urlOf('sub/x.json'), 'follow'],
        ],
        log: [
          downloading('model.gguf', WEIGHTS.byteLength),
          downloading('model.gguf', WEIGHTS.byteLength),
          downloading('sub/x.json', CONFIG.byteLength),
          { level: 'info', event: 'model.downloaded', fields: { model: 'demo-model', dir: finalDir() } },
        ],
        alive: [],
      });
    });
  });

  it('throws ModelDigestMismatch on a wrong sha256 and leaves no final dir or lock; the resume folder keeps the verified file, not the wrong one', async () => {
    const wrong = 'f'.repeat(64);
    const entry = entryWith([fileOf('model.gguf', WEIGHTS), { ...fileOf('sub/x.json', CONFIG), sha256: wrong }]);
    const fake = new FakeFetch(serveContent);

    const error = await store(fake)
      .ensure(entry)
      .catch((e: unknown) => e);

    expect(error).toStrictEqual(new ModelDigestMismatch('sub/x.json', wrong, sha256(CONFIG)));
    expect((error as Error).message).toBe(`sub/x.json: sha256 ${sha256(CONFIG)} does not match the pinned ${wrong}`);
    expect(await readdir(modelsDir)).toEqual([resumeName(entry)]);
    expect(await resumeFiles(entry)).toEqual(['model.gguf']);
    expect(calls(fake)).toEqual({
      fetched: [
        [urlOf('model.gguf'), 'follow'],
        [urlOf('sub/x.json'), 'follow'],
      ],
      log: [downloading('model.gguf', WEIGHTS.byteLength), downloading('sub/x.json', CONFIG.byteLength)],
      alive: [],
    });
  });

  it('throws ModelFetchFailed size_mismatch when the byte count differs from the pin', async () => {
    const entry = entryWith([{ ...fileOf('model.gguf', WEIGHTS), size: WEIGHTS.byteLength + 1 }]);
    const fake = new FakeFetch(serveContent);

    const error = await store(fake)
      .ensure(entry)
      .catch((e: unknown) => e);

    const detail = `received ${String(WEIGHTS.byteLength)} bytes, pinned size is ${String(WEIGHTS.byteLength + 1)}`;
    expect(error).toStrictEqual(new ModelFetchFailed(urlOf('model.gguf'), 'size_mismatch', detail));
    expect((error as Error).message).toBe(`downloading ${urlOf('model.gguf')} failed (size_mismatch): ${detail}`);
    // A body that ended short is kept to be continued (model-builds R16).
    expect(await readdir(modelsDir)).toEqual([resumeName(entry)]);
    expect(await resumeFiles(entry)).toEqual(['model.gguf.part']);
    expect(calls(fake)).toEqual({
      fetched: [[urlOf('model.gguf'), 'follow']],
      log: [downloading('model.gguf', WEIGHTS.byteLength + 1)],
      alive: [],
    });
  });

  it('stops a body longer than the pinned size at the chunk that passes it: size_mismatch, nothing past it written, the body cancelled (R2-SECURITY-005)', async () => {
    const written: Buffer[] = [];
    armed.stream = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        written.push(chunk);
        callback();
      },
    });
    // Eight bytes a read, pulled only when read (no read-ahead): three chunks, then the end — never reached.
    const pulls: number[] = [];
    const cancels: unknown[] = [];
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulls.push(pulls.length + 1);
          if (pulls.length > 3) controller.close();
          else controller.enqueue(WEIGHTS.subarray(0, 8));
        },
        cancel(reason) {
          cancels.push(reason);
        },
      },
      { highWaterMark: 0 },
    );
    const entry = entryWith([{ ...fileOf('model.gguf', WEIGHTS), size: 10 }]);
    const fake = new FakeFetch(() => new Response(body));

    const error = await store(fake)
      .ensure(entry)
      .catch((e: unknown) => e);

    expect(error).toEqual(
      new ModelFetchFailed(
        urlOf('model.gguf'),
        'size_mismatch',
        'received 16 bytes, past the pinned size 10: stopped, nothing past it written',
      ),
    );
    expect((error as Error).message).toBe(
      `downloading ${urlOf('model.gguf')} failed (size_mismatch): received 16 bytes, past the pinned size 10: stopped, nothing past it written`,
    );
    expect([written, pulls, cancels]).toEqual([[Buffer.from(WEIGHTS.subarray(0, 8))], [1, 2], [undefined]]);
    // Its part file cannot be the pinned file's: deleted, the resume folder kept (model-builds R16).
    expect(await readdir(modelsDir)).toEqual([resumeName(entry)]);
    expect(await resumeFiles(entry)).toEqual([]);
    expect(calls(fake)).toEqual({
      fetched: [[urlOf('model.gguf'), 'follow']],
      log: [downloading('model.gguf', 10)],
      alive: [],
    });
  });

  it.each([
    ['a 404', () => new Response('Entry not found', { status: 404 }), 'HTTP 404'],
    ['a 200 with no body', () => new Response(null, { status: 200 }), 'HTTP 200'],
  ])('throws ModelFetchFailed http_status on %s', async (_, respond, detail) => {
    const fake = new FakeFetch(respond);

    const error = await store(fake)
      .ensure(ENTRY)
      .catch((e: unknown) => e);

    expect(error).toStrictEqual(new ModelFetchFailed(urlOf('model.gguf'), 'http_status', detail));
    expect((error as Error).message).toBe(`downloading ${urlOf('model.gguf')} failed (http_status): ${detail}`);
    expect(await readdir(modelsDir)).toEqual([resumeName()]);
    expect(await resumeFiles()).toEqual([]);
    expect(calls(fake)).toEqual({
      fetched: [[urlOf('model.gguf'), 'follow']],
      log: [downloading('model.gguf', WEIGHTS.byteLength)],
      alive: [],
    });
  });

  it('throws ModelFetchFailed network when the connection fails', async () => {
    const cause = new TypeError('fetch failed');
    const fake = new FakeFetch(() => Promise.reject(cause));

    const error = await store(fake)
      .ensure(ENTRY)
      .catch((e: unknown) => e);

    expect(error).toStrictEqual(new ModelFetchFailed(urlOf('model.gguf'), 'network', 'fetch failed', { cause }));
    expect((error as Error).message).toBe(`downloading ${urlOf('model.gguf')} failed (network): fetch failed`);
    expect((error as Error).cause).toBe(cause);
    expect(await readdir(modelsDir)).toEqual([resumeName()]);
    expect(await resumeFiles()).toEqual([]);
    expect(calls(fake)).toEqual({
      fetched: [[urlOf('model.gguf'), 'follow']],
      log: [downloading('model.gguf', WEIGHTS.byteLength)],
      alive: [],
    });
  });

  it('throws ModelFetchFailed stalled when the body delivers no bytes for stallTimeoutMs after its last chunk, not 1 ms sooner', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const first = new Uint8Array([1, 2, 3, 4, 5]);
    let aborted: unknown;
    let silent!: () => void;
    const awaitingMore = new Promise<void>((resolve) => (silent = resolve));
    // One chunk, read as it is asked for; then, asked for more once it is written and its stall timer armed again,
    // silence. Aborting the request errors the body, as the real fetch does.
    const fake = new FakeFetch((_url, init) => {
      const signal = present(present(init, 'fetch init').signal, 'abort signal');
      let reads = 0;
      const body = new ReadableStream<Uint8Array>(
        {
          start(controller) {
            signal.addEventListener(
              'abort',
              () => {
                aborted = signal.reason;
                controller.error(signal.reason);
              },
              { once: true },
            );
          },
          pull(controller) {
            reads += 1;
            if (reads === 1) controller.enqueue(first);
            else silent();
          },
        },
        { highWaterMark: 0 },
      );
      return new Response(body);
    });

    const pending = store(fake, { stallTimeoutMs: 50 })
      .ensure(ENTRY)
      .catch((e: unknown) => e);
    await awaitingMore;
    const signal = present(present(fake.requests[0], 'the request').init?.signal, 'its signal');
    expect([vi.getTimerCount(), signal.aborted]).toEqual([1, false]);
    await vi.advanceTimersByTimeAsync(49);
    expect([vi.getTimerCount(), signal.aborted]).toEqual([1, false]);
    await vi.advanceTimersByTimeAsync(1);
    expect([vi.getTimerCount(), signal.aborted]).toEqual([0, true]);
    const error = await pending;

    expect(error).toStrictEqual(
      new ModelFetchFailed(urlOf('model.gguf'), 'stalled', 'no bytes for 50 ms after 5 bytes', { cause: aborted }),
    );
    expect((error as Error).message).toBe(
      `downloading ${urlOf('model.gguf')} failed (stalled): no bytes for 50 ms after 5 bytes`,
    );
    expect((error as Error).cause).toBe(aborted);
    // The five bytes it had are kept, to be continued (model-builds R16).
    expect(await readdir(modelsDir)).toEqual([resumeName()]);
    expect(await resumeFiles()).toEqual(['model.gguf.part']);
    expect(new Uint8Array(await readFile(join(resumeOf(), 'model.gguf.part')))).toEqual(first);
    expect(calls(fake)).toEqual({
      fetched: [[urlOf('model.gguf'), 'follow']],
      log: [downloading('model.gguf', WEIGHTS.byteLength)],
      alive: [],
    });
  });

  describe('a staged file that cannot be written fails the download as ModelFetchFailed write, never an uncaught error', () => {
    const disk = () => Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });

    /**
     * The weights in two chunks, the second two turns of the event loop after the body is first read from: by then a
     * write of the first that failed in an immediate has failed, and its 'error' has been emitted.
     */
    const twoChunks = (): Response =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(WEIGHTS.subarray(0, 8));
          },
          async pull(controller) {
            await settle();
            await settle();
            controller.enqueue(WEIGHTS.subarray(8));
            controller.close();
          },
        }),
      );

    /** The staged file's path, as the one recorded call opened it: its staging folder's name is random. */
    function stagedPath(): string {
      expect(armed.calls).toEqual([['createWriteStream', expect.any(String), { flags: 'w', flush: true }]]);
      const path = present(armed.calls[0], 'the call')[1] as string;
      expect(path).toBe(join(resumeOf(), 'model.gguf.part'));
      return path;
    }

    /** What every failed write leaves: the second file never fetched, one record, no holder asked about, the resume folder alone. */
    const onlyTheFirstFetched = () => [
      { fetched: [[urlOf('model.gguf'), 'follow']], log: [downloading('model.gguf', WEIGHTS.byteLength)], alive: [] },
      [resumeName()],
    ];

    async function failedDownload(stream: Writable, failure: Error) {
      armed.stream = stream;
      const fake = new FakeFetch(twoChunks);
      const error = await store(fake)
        .ensure(ENTRY)
        .catch((e: unknown) => e);
      expect(error).toEqual(
        new ModelFetchFailed(urlOf('model.gguf'), 'write', `${stagedPath()}: ${failure.message}`, { cause: failure }),
      );
      expect((error as Error).message).toBe(
        `downloading ${urlOf('model.gguf')} failed (write): ${stagedPath()}: ENOSPC: no space left on device, write`,
      );
      // The second file is never fetched, and no lock is left; the resume folder is (model-builds R16).
      expect([calls(fake), await readdir(modelsDir)]).toEqual(onlyTheFirstFetched());
    }

    it('a write that fails between chunks: the next write finds the stream failed, and waits for no drain', async () => {
      const failure = disk();
      await failedDownload(
        new Writable({
          // Room for both chunks: the first write answers true, and fails only after the loop has moved on.
          write(_chunk, _encoding, callback) {
            setImmediate(() => {
              callback(failure);
            });
          },
        }),
        failure,
      );
    });

    /** A stream whose every write fails in an immediate, with room for every chunk: no write waits for a drain. */
    const failingRoomy = (failure: Error): Writable =>
      new Writable({
        write(_chunk, _encoding, callback) {
          setImmediate(() => {
            callback(failure);
          });
        },
      });

    it("a write that fails while the network read fails too: ModelFetchFailed write naming both, and both kept in its cause (debt D83's X4)", async () => {
      const failure = disk();
      const network = new TypeError('terminated');
      armed.stream = failingRoomy(failure);
      // The first chunk, then — once its write has failed — the connection ends with an error.
      const fake = new FakeFetch(
        () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(WEIGHTS.subarray(0, 8));
              },
              async pull(controller) {
                await settle();
                await settle();
                controller.error(network);
              },
            }),
          ),
      );
      const error = await store(fake)
        .ensure(ENTRY)
        .catch((e: unknown) => e);
      const staged = stagedPath();
      expect(error).toEqual(
        new ModelFetchFailed(
          urlOf('model.gguf'),
          'write',
          `${staged}: ENOSPC: no space left on device, write; and the download failed too: terminated`,
          { cause: new AggregateError([failure, network], "the staged file's write and the download both failed") },
        ),
      );
      expect(((error as Error).cause as AggregateError).errors).toEqual([failure, network]);
      expect(((error as Error).cause as AggregateError).errors[1]).toBe(network);
      expect([calls(fake), await readdir(modelsDir)]).toEqual(onlyTheFirstFetched());
    });

    it("a write that fails while the download stalls: ModelFetchFailed write naming the stall too, and both kept in its cause (debt D83's X4)", async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const failure = disk();
        armed.stream = failingRoomy(failure);
        let aborted: unknown;
        // The first chunk, then silence until the stall's abort, which errors the body as the real fetch does.
        const fake = new FakeFetch((_url, init) => {
          const signal = present(present(init, 'fetch init').signal, 'abort signal');
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(WEIGHTS.subarray(0, 8));
                signal.addEventListener(
                  'abort',
                  () => {
                    aborted = signal.reason;
                    controller.error(signal.reason);
                  },
                  { once: true },
                );
              },
            }),
          );
        });
        const pending = store(fake)
          .ensure(ENTRY)
          .catch((e: unknown) => e);
        // The first chunk's write fails in an immediate while the body is silent; then the stall bound passes.
        while (armed.calls.length === 0) await settle();
        for (let i = 0; i < 5; i += 1) await settle();
        expect(vi.getTimerCount()).toBe(1);
        vi.advanceTimersByTime(5_000);
        const error = await pending;
        const staged = stagedPath();
        expect(error).toEqual(
          new ModelFetchFailed(
            urlOf('model.gguf'),
            'write',
            `${staged}: ENOSPC: no space left on device, write; and the download stalled: no bytes for 5000 ms after 8 bytes`,
            {
              cause: new AggregateError([failure, aborted], "the staged file's write and the download both failed"),
            },
          ),
        );
        expect(((error as Error).cause as AggregateError).errors).toEqual([failure, aborted]);
        expect([calls(fake), await readdir(modelsDir)]).toEqual(onlyTheFirstFetched());
      } finally {
        vi.useRealTimers();
      }
    });

    it('a write that fails while the download waits for the stream to drain', async () => {
      const failure = disk();
      await failedDownload(
        new Writable({
          // Full at once: the first write answers false, and the download waits for a drain that never comes.
          highWaterMark: 1,
          write(_chunk, _encoding, callback) {
            setImmediate(() => {
              callback(failure);
            });
          },
        }),
        failure,
      );
    });
  });

  it("refuses with LockHeld, fetching nothing and logging nothing, while a live process holds the folder's own lock (debt D3, as R9 narrows it)", async () => {
    await mkdir(modelsDir, { recursive: true });
    await writeFile(lockOf(), '999');
    const fake = new FakeFetch(serveContent);

    const error = await store(fake, { alive: true })
      .ensure(ENTRY)
      .catch((e: unknown) => e);

    expect(error).toStrictEqual(new LockHeld(lockOf(), 999));
    expect((error as Error).message).toBe(`${lockOf()} is held by live process 999`);
    expect(calls(fake)).toEqual({ fetched: [], log: [], alive: [999] });
    expect(await readFile(lockOf(), 'utf8')).toBe('999');
    expect(await readdir(modelsDir)).toEqual([basename(lockOf())]);
  });

  describe("host-pack-auto-install R9, R3, R8: one lock per folder, progress, and the caller's stop", () => {
    const OTHER = new TextEncoder().encode('another model entirely');
    const OTHER_ENTRY: CatalogueEntry = {
      ...entryWith([fileOf('other.gguf', OTHER)]),
      id: 'other-model',
      weights: 'other.gguf',
    };

    /** The resume folder this store writes `entry`'s download in (model-builds R16). */
    const stagingOf = (entry: CatalogueEntry) => resumeName(entry);
    const downloadedLog = (model: string, dir: string) => ({
      level: 'info',
      event: 'model.downloaded',
      fields: { model, dir },
    });

    it("another model downloads while one's download is held, under a lock of its own, and the held one's staging folder is left in place (A10)", async () => {
      let made!: () => void;
      const requested = new Promise<void>((resolve) => (made = resolve));
      let release!: (response: Response) => void;
      const held = new Promise<Response>((resolve) => (release = resolve));
      let seenDuringOther: string[] = [];
      const fake = new FakeFetch((url) => {
        if (url === urlOf('model.gguf')) {
          made();
          return held;
        }
        if (url === urlOf('other.gguf')) {
          // Both downloads in flight at once: each holds its own folder's lock and writes its own staging folder.
          seenDuringOther = readdirSync(modelsDir).sort(byCodeUnit);
          return new Response(OTHER);
        }
        return serveContent(url);
      });
      // One store, as in one daemon: its own pid is alive, so a sweep would have to spare its own live staging.
      const s = store(fake, { isAlive: (pid) => pid === 4242 });
      const first = s.ensure(ENTRY);
      await requested;
      expect((await readdir(modelsDir)).sort(byCodeUnit)).toEqual([basename(lockOf()), stagingOf(ENTRY)]);
      const stagingBefore = (await readdir(modelsDir)).filter((n) => n.startsWith('.resume-'));

      await expect(s.ensure(OTHER_ENTRY)).resolves.toEqual({
        dir: finalDir(OTHER_ENTRY),
        weightsPath: join(finalDir(OTHER_ENTRY), 'other.gguf'),
        status: 'downloaded',
      });
      expect(seenDuringOther).toEqual(
        [basename(lockOf()), basename(lockOf(OTHER_ENTRY)), stagingOf(ENTRY), stagingOf(OTHER_ENTRY)].sort(byCodeUnit),
      );
      // The held download's staging folder survived the other's sweep, and its lock is still held.
      expect((await readdir(modelsDir)).sort(byCodeUnit)).toEqual(
        [basename(lockOf()), basename(finalDir(OTHER_ENTRY)), ...stagingBefore].sort(byCodeUnit),
      );

      release(new Response(WEIGHTS));
      await expect(first).resolves.toEqual({
        dir: finalDir(),
        weightsPath: join(finalDir(), 'model.gguf'),
        status: 'downloaded',
      });
      expect((await readdir(modelsDir)).sort(byCodeUnit)).toEqual(
        [basename(finalDir()), basename(finalDir(OTHER_ENTRY))].sort(byCodeUnit),
      );
      expect(calls(fake)).toEqual({
        fetched: [
          [urlOf('model.gguf'), 'follow'],
          [urlOf('other.gguf'), 'follow'],
          [urlOf('sub/x.json'), 'follow'],
        ],
        log: [
          downloading('model.gguf', WEIGHTS.byteLength),
          {
            level: 'info',
            event: 'model.file_downloading',
            fields: { model: 'other-model', path: 'other.gguf', size: 22 },
          },
          downloadedLog('other-model', finalDir(OTHER_ENTRY)),
          downloading('sub/x.json', CONFIG.byteLength),
          downloadedLog('demo-model', finalDir()),
        ],
        // The held resume folder is new, so the other's sweep asked about no lock's holder (model-builds R16).
        alive: [],
      });
    });

    it("reports progress at a file's start and at every whole step it receives: 2.5 steps are 0, 1 and 2 (A4)", async () => {
      const big = new Uint8Array(10).fill(7);
      const entry: CatalogueEntry = { ...entryWith([fileOf('big.gguf', big)]), id: 'big-model', weights: 'big.gguf' };
      // Three chunks — 3, 3 and 4 bytes — so the marks are crossed inside chunks, the second crossing two at once.
      const fake = new FakeFetch(
        () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(big.subarray(0, 3));
                controller.enqueue(big.subarray(3, 6));
                controller.enqueue(big.subarray(6, 10));
                controller.close();
              },
            }),
          ),
      );
      const reports: unknown[] = [];
      await store(fake, { progressStepBytes: 4 }).ensure(entry, { progress: (p) => reports.push(p) });
      expect(reports).toEqual([
        { model: 'big-model', path: 'big.gguf', received: 0, total: 10 },
        { model: 'big-model', path: 'big.gguf', received: 4, total: 10 },
        { model: 'big-model', path: 'big.gguf', received: 8, total: 10 },
      ]);
      expect(calls(fake)).toEqual({
        fetched: [[urlOf('big.gguf'), 'follow']],
        log: [
          {
            level: 'info',
            event: 'model.file_downloading',
            fields: { model: 'big-model', path: 'big.gguf', size: 10 },
          },
          downloadedLog('big-model', finalDir(entry)),
        ],
        alive: [],
      });
    });

    it("reports a 2.5 GiB file's progress at 0, 1 and 2 GiB with the store's own step, no step given (A4)", async () => {
      const CHUNK = new Uint8Array(64 * 1024 * 1024).fill(7);
      const SIZE = 2.5 * 1024 ** 3;
      // 40 chunks of 64 MiB, each byte 7: its sha256, pinned from `head -c 2684354560 /dev/zero | tr '\000' '\007' |
      // shasum -a 256` (2026-11-04), so the store's own check passes and the file is promoted.
      const entry: CatalogueEntry = {
        ...entryWith([
          { path: 'big.gguf', size: SIZE, sha256: 'fdd49c3be0bf406442c4e1ec2352ee66240c32b48fa230265bda398aa5ae6c63' },
        ]),
        id: 'big-model',
        weights: 'big.gguf',
      };
      let sent = 0;
      // One 64 MiB buffer enqueued again and again: 2.5 GiB streamed, never held.
      const fake = new FakeFetch(
        () =>
          new Response(
            new ReadableStream<Uint8Array>({
              pull(controller) {
                controller.enqueue(CHUNK);
                sent += CHUNK.byteLength;
                if (sent === SIZE) controller.close();
              },
            }),
          ),
      );
      // The staged file is the one seam: a stream that counts what it is given and keeps none of it, so 2.5 GiB is
      // never written to the disk. Everything else — the loop, the size check, the sha256, the promotion — is the store's.
      let written = 0;
      armed.stream = new Writable({
        write(chunk: Buffer, _encoding, done) {
          written += chunk.byteLength;
          done();
        },
        // An empty part file at its path, so that the store's rename of it, once verified, has one to rename.
        final(done) {
          writeFileSync(join(resumeOf(entry), 'big.gguf.part'), '');
          done();
        },
      });
      const reports: unknown[] = [];
      // No progressStepBytes: the store's default step. Each report carries what had been written when it was made:
      // a report is sent as its GiB is received (R3), not held until the file ends.
      const cached = await store(fake).ensure(entry, { progress: (p) => reports.push({ ...p, writtenThen: written }) });
      expect({ cached, written, reports }).toEqual({
        cached: { dir: finalDir(entry), weightsPath: join(finalDir(entry), 'big.gguf'), status: 'downloaded' },
        written: SIZE,
        reports: [
          { model: 'big-model', path: 'big.gguf', received: 0, total: SIZE, writtenThen: 0 },
          { model: 'big-model', path: 'big.gguf', received: 1024 ** 3, total: SIZE, writtenThen: 1024 ** 3 },
          { model: 'big-model', path: 'big.gguf', received: 2 * 1024 ** 3, total: SIZE, writtenThen: 2 * 1024 ** 3 },
        ],
      });
      expect(armed.calls).toEqual([
        ['createWriteStream', join(resumeOf(entry), 'big.gguf.part'), { flags: 'w', flush: true }],
      ]);
      expect(calls(fake)).toEqual({
        fetched: [[urlOf('big.gguf'), 'follow']],
        log: [
          {
            level: 'info',
            event: 'model.file_downloading',
            fields: { model: 'big-model', path: 'big.gguf', size: SIZE },
          },
          downloadedLog('big-model', finalDir(entry)),
        ],
        alive: [],
      });
    });

    it("reports each file's progress from 0 at its own start, its marks counted afresh (R3)", async () => {
      const fake = new FakeFetch(serveContent);
      const reports: unknown[] = [];
      // Each report carries how many files had been asked for when it was made: a file's 0 comes as it starts, before
      // it is asked for, and its marks while it is downloaded, before the next is asked for (R3).
      await store(fake, { progressStepBytes: 10 }).ensure(ENTRY, {
        progress: (p) => reports.push({ ...p, fetchedThen: fake.requests.length }),
      });
      // model.gguf is 29 bytes and sub/x.json 16: each one's marks are 0 and every whole 10 bytes of its own.
      expect(reports).toEqual([
        { model: 'demo-model', path: 'model.gguf', received: 0, total: 29, fetchedThen: 0 },
        { model: 'demo-model', path: 'model.gguf', received: 10, total: 29, fetchedThen: 1 },
        { model: 'demo-model', path: 'model.gguf', received: 20, total: 29, fetchedThen: 1 },
        { model: 'demo-model', path: 'sub/x.json', received: 0, total: 16, fetchedThen: 1 },
        { model: 'demo-model', path: 'sub/x.json', received: 10, total: 16, fetchedThen: 2 },
      ]);
      expect(calls(fake)).toEqual({
        fetched: [
          [urlOf('model.gguf'), 'follow'],
          [urlOf('sub/x.json'), 'follow'],
        ],
        log: [
          downloading('model.gguf', WEIGHTS.byteLength),
          downloading('sub/x.json', CONFIG.byteLength),
          downloadedLog('demo-model', finalDir()),
        ],
        alive: [],
      });
    });

    it("an ensure that shares another's download is told nothing; the one downloading is told all", async () => {
      let made!: () => void;
      const requested = new Promise<void>((resolve) => (made = resolve));
      let release!: (response: Response) => void;
      const held = new Promise<Response>((resolve) => (release = resolve));
      const fake = new FakeFetch((url) => {
        if (url !== urlOf('model.gguf')) return serveContent(url);
        made();
        return held;
      });
      const s = store(fake, { progressStepBytes: 1024 });
      const firstReports: unknown[] = [];
      const secondReports: unknown[] = [];

      const first = s.ensure(ENTRY, { progress: (p) => firstReports.push(p) });
      await requested;
      const second = s.ensure(ENTRY, { progress: (p) => secondReports.push(p) });
      release(new Response(WEIGHTS));
      await Promise.all([first, second]);

      expect(firstReports).toEqual([
        { model: 'demo-model', path: 'model.gguf', received: 0, total: 29 },
        { model: 'demo-model', path: 'sub/x.json', received: 0, total: 16 },
      ]);
      expect(secondReports).toEqual([]);
      expect(calls(fake)).toEqual({
        fetched: [
          [urlOf('model.gguf'), 'follow'],
          [urlOf('sub/x.json'), 'follow'],
        ],
        log: [
          downloading('model.gguf', WEIGHTS.byteLength),
          downloading('sub/x.json', CONFIG.byteLength),
          downloadedLog('demo-model', finalDir()),
        ],
        alive: [],
      });
    });

    it("the caller's stop aborts the download in flight with the stop's reason, leaving no cache folder or lock, the resume folder kept (A9's store part)", async () => {
      let made!: () => void;
      const requested = new Promise<void>((resolve) => (made = resolve));
      const fake = new FakeFetch((_url, init) => {
        made();
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('aborted', 'AbortError'));
          });
        });
      });
      const stop = new AbortController();
      const ensuring = store(fake)
        .ensure(ENTRY, { signal: stop.signal })
        .catch((e: unknown) => e);
      await requested;
      const reason = new Error('the daemon is stopping');
      stop.abort(reason);
      expect(await ensuring).toBe(reason);
      // The resume folder is left, so that the next launch fetches only what is missing (model-builds R17).
      expect(await readdir(modelsDir)).toEqual([resumeName()]);
      expect(calls(fake)).toEqual({
        fetched: [[urlOf('model.gguf'), 'follow']],
        log: [downloading('model.gguf', WEIGHTS.byteLength)],
        alive: [],
      });
    });

    it('a stop given before the ensure begins fetches nothing, logs nothing and releases the lock it took', async () => {
      const fake = new FakeFetch(serveContent);
      const stop = new AbortController();
      const reason = new Error('stopped first');
      stop.abort(reason);
      await expect(store(fake).ensure(ENTRY, { signal: stop.signal })).rejects.toBe(reason);
      expect(links.calls.map(([, to]) => to)).toEqual([lockOf()]);
      expect(await readdir(modelsDir)).toEqual([]);
      expect(calls(fake)).toEqual({ fetched: [], log: [], alive: [] });
    });
  });

  describe('model-builds R15–R17: free space, the resume folder, a large download', () => {
    const bytes = (n: number, fill: number) => new Uint8Array(n).fill(fill);
    const A = bytes(1024, 1);
    const B = bytes(1024, 2);
    const C = bytes(512, 3);
    const THREE = entryWith([fileOf('a.gguf', A), fileOf('b.bin', B), fileOf('c.bin', C)]);
    const THREE_CONTENT: Readonly<Record<string, Uint8Array>> = { 'a.gguf': A, 'b.bin': B, 'c.bin': C };
    const THREE_ENTRY: CatalogueEntry = { ...THREE, weights: 'a.gguf' };
    const serveThree = (url: string): Response => {
      const data = THREE_CONTENT[url.slice(urlOf('').length)];
      return data === undefined ? new Response('not found', { status: 404 }) : new Response(data);
    };
    /** The resume folder holding `content` at its paths, as an earlier attempt left it. */
    async function leave(content: Readonly<Record<string, Uint8Array>>): Promise<void> {
      for (const [path, data] of Object.entries(content)) {
        await mkdir(dirname(join(resumeOf(THREE_ENTRY), path)), { recursive: true });
        await writeFile(join(resumeOf(THREE_ENTRY), path), data);
      }
    }
    const MARGIN = 8 * GIB;
    const rangeOf = (init: RequestInit | undefined): string | undefined =>
      (init?.headers as Record<string, string> | undefined)?.['Range'];

    it('free space: a reading 1 byte under the need plus 8 GiB is ModelFetchFailed insufficient_disk naming both, and nothing is fetched', async () => {
      const asked: string[] = [];
      const fake = new FakeFetch(serveThree);
      const need = 2560;
      const error = await store(fake, {
        freeBytes: (path) => {
          asked.push(path);
          return Promise.resolve(need + MARGIN - 1);
        },
      })
        .ensure(THREE_ENTRY)
        .catch((e: unknown) => e);
      const detail = `insufficient_disk: 2560 bytes still to fetch and ${String(need + MARGIN - 1)} bytes free on the volume of ${modelsDir}; ${String(need + MARGIN)} are needed, 8 GiB beyond the download`;
      expect(error).toStrictEqual(
        new ModelFetchFailed(`${BASE}/Org/Demo-GGUF/resolve/${REVISION}`, 'insufficient_disk', detail),
      );
      expect((error as Error).message).toBe(
        `downloading ${BASE}/Org/Demo-GGUF/resolve/${REVISION} failed (insufficient_disk): ${detail}`,
      );
      expect([asked, fake.requests, await readdir(modelsDir)]).toEqual([[modelsDir], [], []]);
    });

    it('free space: at the need plus 8 GiB the download runs', async () => {
      const fake = new FakeFetch(serveThree);
      const result = await store(fake, { freeBytes: () => Promise.resolve(2560 + MARGIN) }).ensure(THREE_ENTRY);
      expect(result.status).toBe('downloaded');
      expect(fake.requests).toHaveLength(3);
    });

    it('free space: with two of three files kept, the need is the third less its part file', async () => {
      await leave({ 'a.gguf': A, 'b.bin': B, 'c.bin.part': C.subarray(0, 100) });
      const refused = await store(new FakeFetch(serveThree), { freeBytes: () => Promise.resolve(412 + MARGIN - 1) })
        .ensure(THREE_ENTRY)
        .catch((e: unknown) => (e as Error).message);
      expect(refused).toContain('insufficient_disk: 412 bytes still to fetch');
      const fake = new FakeFetch(serveThree);
      const result = await store(fake, { freeBytes: () => Promise.resolve(412 + MARGIN) }).ensure(THREE_ENTRY);
      expect(result.status).toBe('downloaded');
      expect(fake.requests.map((r) => r.url)).toEqual([urlOf('c.bin')]);
    });

    it('resume: a failure in the third of three keeps the first two and its part file; another pid sweeps and keeps the folder, and continues the part by a 206', async () => {
      const first = new FakeFetch((url) => {
        if (url !== urlOf('c.bin')) return serveThree(url);
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(C.subarray(0, 200));
            },
            pull(controller) {
              controller.error(new TypeError('the connection was reset'));
            },
          }),
        );
      });
      const failed = await store(first)
        .ensure(THREE_ENTRY)
        .catch((e: unknown) => e);
      expect(failed).toBeInstanceOf(ModelFetchFailed);
      expect((failed as ModelFetchFailed).reason).toBe('network');
      expect(await resumeFiles(THREE_ENTRY)).toEqual(['a.gguf', 'b.bin', 'c.bin.part']);
      expect(new Uint8Array(await readFile(join(resumeOf(THREE_ENTRY), 'c.bin.part')))).toEqual(C.subarray(0, 200));

      // Another daemon, the first's pid dead: its sweep keeps the resume folder, and it fetches only the rest of c.bin.
      const second = new FakeFetch(
        () => new Response(C.subarray(200), { status: 206, headers: { 'content-range': 'bytes 200-511/512' } }),
      );
      const result = await store(second, { pid: 5151, isAlive: (pid) => pid === 5151 }).ensure(THREE_ENTRY);
      expect(result).toEqual({
        dir: finalDir(THREE_ENTRY),
        weightsPath: join(finalDir(THREE_ENTRY), 'a.gguf'),
        status: 'downloaded',
      });
      expect(second.requests.map((r) => [r.url, rangeOf(r.init)])).toEqual([[urlOf('c.bin'), 'bytes=200-']]);
      expect(new Uint8Array(await readFile(join(finalDir(THREE_ENTRY), 'c.bin')))).toEqual(C);
      // The cache folder appears once, whole; the resume folder is what became it.
      expect(await readdir(modelsDir)).toEqual([basename(finalDir(THREE_ENTRY))]);
    });

    it('resume: hashing a part file is no part of the stall bound: a hash taking 61 s of a 60 s bound, and the file still continued', async () => {
      await leave({ 'a.gguf': A, 'b.bin': B, 'c.bin.part': C.subarray(0, 200) });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        // A body that ends when the request's signal aborts, as fetch's does: a stall's abort would cut it. Pulled only
        // when read (highWaterMark 0), so nothing is queued before the hash.
        const fake = new FakeFetch((_url, init) => {
          const signal = present(init?.signal ?? undefined, "the request's signal");
          const body = new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                if (signal.aborted) controller.error(signal.reason);
                else {
                  controller.enqueue(C.subarray(200));
                  controller.close();
                }
              },
            },
            { highWaterMark: 0 },
          );
          return new Response(body, { status: 206, headers: { 'content-range': 'bytes 200-511/512' } });
        });
        const hashed: string[] = [];
        const result = await store(fake, {
          stallTimeoutMs: 60_000,
          // The injected clock moves 61 s while the part is read: a stall timer armed before the hash would fire.
          hashPart: async (path) => {
            hashed.push(basename(path));
            await vi.advanceTimersByTimeAsync(61_000);
            return createHash('sha256').update(await readFile(path));
          },
        }).ensure(THREE_ENTRY);
        expect([result.status, hashed, fake.requests.map((r) => rangeOf(r.init))]).toEqual([
          'downloaded',
          ['c.bin.part'],
          ['bytes=200-'],
        ]);
        expect(new Uint8Array(await readFile(join(finalDir(THREE_ENTRY), 'c.bin')))).toEqual(C);
      } finally {
        vi.useRealTimers();
      }
    });

    it('resume: a 200 to the ranged request starts the file from its first byte; any other answer asks again without a range', async () => {
      await leave({ 'a.gguf': A, 'b.bin': B, 'c.bin.part': C.subarray(0, 200) });
      const fake = new FakeFetch(() => new Response(C));
      await store(fake).ensure(THREE_ENTRY);
      expect(fake.requests.map((r) => [r.url, rangeOf(r.init)])).toEqual([[urlOf('c.bin'), 'bytes=200-']]);
      expect(new Uint8Array(await readFile(join(finalDir(THREE_ENTRY), 'c.bin')))).toEqual(C);

      await rm(modelsDir, { recursive: true });
      await leave({ 'a.gguf': A, 'b.bin': B, 'c.bin.part': C.subarray(0, 200) });
      // A 206 whose range does not begin at the part's size is not a continuation either.
      const answers = [
        new Response(C.subarray(100), { status: 206, headers: { 'content-range': 'bytes 100-511/512' } }),
        new Response(C),
      ];
      const asked = new FakeFetch(() => present(answers.shift(), 'an answer'));
      await store(asked).ensure(THREE_ENTRY);
      expect(asked.requests.map((r) => [r.url, rangeOf(r.init)])).toEqual([
        [urlOf('c.bin'), 'bytes=200-'],
        [urlOf('c.bin'), undefined],
      ]);
      expect(new Uint8Array(await readFile(join(finalDir(THREE_ENTRY), 'c.bin')))).toEqual(C);
    });

    it('resume: a part file longer than the pinned size is deleted and the file fetched from its first byte, with no range', async () => {
      await leave({ 'a.gguf': A, 'b.bin': B, 'c.bin.part': bytes(600, 3) });
      const fake = new FakeFetch(serveThree);
      await store(fake).ensure(THREE_ENTRY);
      expect(fake.requests.map((r) => [r.url, rangeOf(r.init)])).toEqual([[urlOf('c.bin'), undefined]]);
      expect(new Uint8Array(await readFile(join(finalDir(THREE_ENTRY), 'c.bin')))).toEqual(C);
    });

    it('resume: a body past the pinned size deletes the part file it began, so that the next attempt starts afresh', async () => {
      const error = await store(
        new FakeFetch((url) => (url.endsWith('c.bin') ? new Response(bytes(600, 3)) : serveThree(url))),
      )
        .ensure(THREE_ENTRY)
        .catch((e: unknown) => e);
      expect((error as ModelFetchFailed).reason).toBe('size_mismatch');
      expect(await resumeFiles(THREE_ENTRY)).toEqual(['a.gguf', 'b.bin']);
    });

    it('resume: a kept file altered by one byte is fetched again and logged model.resume_file_corrupt', async () => {
      const altered = new Uint8Array(B);
      altered[0] = 9;
      await leave({ 'a.gguf': A, 'b.bin': altered, 'c.bin': C });
      const fake = new FakeFetch(serveThree);
      await store(fake).ensure(THREE_ENTRY);
      expect(fake.requests.map((r) => r.url)).toEqual([urlOf('b.bin')]);
      expect(logger.entries.filter((e) => e.event === 'model.resume_file_corrupt')).toEqual([
        {
          level: 'warn',
          event: 'model.resume_file_corrupt',
          fields: { model: 'demo-model', path: 'b.bin', size: 1024 },
        },
      ]);
      expect(new Uint8Array(await readFile(join(finalDir(THREE_ENTRY), 'b.bin')))).toEqual(B);
    });

    it('resume: a continued part file whose whole has another sha256 is deleted and fails the attempt, with no second request', async () => {
      await leave({ 'a.gguf': A, 'b.bin': B, 'c.bin.part': bytes(200, 7) });
      const fake = new FakeFetch(
        () => new Response(C.subarray(200), { status: 206, headers: { 'content-range': 'bytes 200-511/512' } }),
      );
      const error = await store(fake)
        .ensure(THREE_ENTRY)
        .catch((e: unknown) => e);
      const actual = sha256(new Uint8Array([...bytes(200, 7), ...C.subarray(200)]));
      expect(error).toStrictEqual(
        new ModelFetchFailed(
          urlOf('c.bin'),
          'resumed_digest_mismatch',
          `c.bin continued from byte 200 has sha256 ${actual}, not the pinned ${sha256(C)}: its part file is deleted`,
        ),
      );
      expect(fake.requests).toHaveLength(1);
      expect(await resumeFiles(THREE_ENTRY)).toEqual(['a.gguf', 'b.bin']);
    });

    it('resume: a resume folder older than 30 days with a free lock is removed and logged; at 30 days, or with a live holder, it is kept', async () => {
      const OLD = entryWith([fileOf('old.gguf', C)]);
      const oldResume = resumeOf(OLD);
      const plant = async (ageMs: number): Promise<void> => {
        await mkdir(oldResume, { recursive: true });
        await writeFile(join(oldResume, 'old.gguf.part'), C.subarray(0, 300));
        const at = new Date(NOW - ageMs);
        await utimes(join(oldResume, 'old.gguf.part'), at, at);
        await utimes(oldResume, at, at);
      };
      await plant(30 * DAY_MS);
      await store(new FakeFetch(serveContent)).ensure(ENTRY);
      expect((await readdir(modelsDir)).sort(byCodeUnit)).toEqual(
        [resumeName(OLD), basename(finalDir())].sort(byCodeUnit),
      );

      await rm(finalDir(), { recursive: true });
      await plant(30 * DAY_MS + 1);
      await writeFile(lockOf(OLD), '999');
      await store(new FakeFetch(serveContent), { isAlive: (pid) => pid === 999 }).ensure(ENTRY);
      expect(await readdir(oldResume)).toEqual(['old.gguf.part']);

      await rm(finalDir(), { recursive: true });
      await store(new FakeFetch(serveContent)).ensure(ENTRY);
      expect((await readdir(modelsDir)).sort(byCodeUnit)).toEqual([basename(finalDir())]);
      expect(logger.entries.filter((e) => e.event === 'model.resume_removed')).toEqual([
        { level: 'warn', event: 'model.resume_removed', fields: { path: oldResume, bytes: 300 } },
      ]);
    });

    describe('resume: the 30-day sweep at an ensure served from the cache (R16: "at the next ensure of any entry")', () => {
      const OLD = entryWith([fileOf('old.gguf', C)]);
      const plantOld = async (ageMs: number): Promise<void> => {
        await mkdir(resumeOf(OLD), { recursive: true });
        await writeFile(join(resumeOf(OLD), 'old.gguf.part'), C.subarray(0, 300));
        const at = new Date(NOW - ageMs);
        await utimes(join(resumeOf(OLD), 'old.gguf.part'), at, at);
        await utimes(resumeOf(OLD), at, at);
      };

      /** The record a cache hit of ENTRY logs. */
      const hit = () => ({ level: 'info', event: 'model.cache_hit', fields: { model: 'demo-model', dir: finalDir() } });

      it('a cached entry: a resume folder older than 30 days with a free lock is removed and logged, nothing fetched; at 30 days it is kept', async () => {
        await cache();
        await plantOld(30 * DAY_MS);
        const kept = new FakeFetch(serveContent);
        expect((await store(kept).ensure(ENTRY)).status).toBe('cached');
        expect((await readdir(modelsDir)).sort(byCodeUnit)).toEqual(
          [resumeName(OLD), basename(finalDir())].sort(byCodeUnit),
        );

        await plantOld(30 * DAY_MS + 1);
        const fake = new FakeFetch(serveContent);
        expect((await store(fake).ensure(ENTRY)).status).toBe('cached');
        expect([fake.requests, kept.requests, await readdir(modelsDir)]).toEqual([[], [], [basename(finalDir())]]);
        // Both ensures' cache hits, then the one removal; no lock is held, so no pid is asked about.
        expect(calls(fake)).toEqual({
          fetched: [],
          log: [
            hit(),
            hit(),
            { level: 'warn', event: 'model.resume_removed', fields: { path: resumeOf(OLD), bytes: 300 } },
          ],
          alive: [],
        });
        expect(links.calls.map(([, lock]) => lock)).toEqual([lockOf(OLD)]);
      });

      it('a cached entry: an old resume folder whose lock a live process holds is kept, and the ensure is still served', async () => {
        await cache();
        await plantOld(31 * DAY_MS);
        await writeFile(lockOf(OLD), '999');
        const fake = new FakeFetch(serveContent);
        const result = await store(fake, { isAlive: (pid) => pid === 999 }).ensure(ENTRY);
        expect(result.status).toBe('cached');
        expect(calls(fake)).toEqual({ fetched: [], log: [hit()], alive: [999] });
        expect(links.calls.map(([, lock]) => lock)).toEqual([lockOf(OLD)]);
        expect([await readdir(resumeOf(OLD)), await readFile(lockOf(OLD), 'utf8')]).toEqual([['old.gguf.part'], '999']);
        expect((await readdir(modelsDir)).sort(byCodeUnit)).toEqual(
          [basename(lockOf(OLD)), resumeName(OLD), basename(finalDir())].sort(byCodeUnit),
        );
      });

      it('a resume folder gone between the listing and its scan (a dangling name) is no stale folder: the ensure is served, nothing removed', async () => {
        await cache();
        await symlink(join(modelsDir, 'gone'), resumeOf(OLD));
        const fake = new FakeFetch(serveContent);
        const result = await store(fake).ensure(ENTRY);
        expect(result.status).toBe('cached');
        expect(calls(fake)).toEqual({ fetched: [], log: [hit()], alive: [] });
        expect(links.calls).toEqual([]);
        expect((await readdir(modelsDir)).sort(byCodeUnit)).toEqual(
          [resumeName(OLD), basename(finalDir())].sort(byCodeUnit),
        );
      });

      it('a resume folder that cannot be read, other than as gone (here: no folder at all), fails the cached ensure with that error: nothing removed, no lock taken', async () => {
        await cache();
        await writeFile(resumeOf(OLD), 'not a folder');
        const fake = new FakeFetch(serveContent);
        const error = await store(fake)
          .ensure(ENTRY)
          .catch((e: unknown) => e);
        expect(error).toBeInstanceOf(Error);
        expect(error).toMatchObject({
          code: 'ENOTDIR',
          syscall: 'scandir',
          path: resumeOf(OLD),
          message: `ENOTDIR: not a directory, scandir '${resumeOf(OLD)}'`,
        });
        expect(calls(fake)).toEqual({ fetched: [], log: [hit()], alive: [] });
        expect(links.calls).toEqual([]);
        expect(await readFile(resumeOf(OLD), 'utf8')).toBe('not a folder');
      });

      it('a lock that cannot be taken, other than as held by a live process (here: a folder in its place), fails the cached ensure with that error: the resume folder is kept', async () => {
        await cache();
        await plantOld(31 * DAY_MS);
        // A directory in the lock's place: the link finds it there (EEXIST) and reading it as a pid fails EISDIR.
        await mkdir(lockOf(OLD));
        const fake = new FakeFetch(serveContent);
        const error = await store(fake)
          .ensure(ENTRY)
          .catch((e: unknown) => e);
        expect(error).toBeInstanceOf(Error);
        expect(error).toMatchObject({
          code: 'EISDIR',
          syscall: 'read',
          message: 'EISDIR: illegal operation on a directory, read',
        });
        expect(calls(fake)).toEqual({ fetched: [], log: [hit()], alive: [] });
        expect(links.calls.map(([, lock]) => lock)).toEqual([lockOf(OLD)]);
        expect(await readdir(resumeOf(OLD))).toEqual(['old.gguf.part']);
      });

      it('a resume folder used again while its lock was being taken is kept: its age is read again under the lock', async () => {
        await cache();
        await plantOld(31 * DAY_MS);
        // A lock a dead holder left: the take asks whether it lives, and in that moment the folder is written to.
        await writeFile(lockOf(OLD), '777');
        const touched = new Date(NOW - DAY_MS);
        const fake = new FakeFetch(serveContent);
        const result = await store(fake, {
          isAlive: (pid) => {
            if (pid === 777) {
              writeFileSync(join(resumeOf(OLD), 'fresh.part'), 'x');
              utimesSync(join(resumeOf(OLD), 'fresh.part'), touched, touched);
            }
            return false;
          },
        }).ensure(ENTRY);
        expect(result.status).toBe('cached');
        expect(calls(fake)).toEqual({
          fetched: [],
          log: [hit(), { level: 'warn', event: 'lock.stale_cleared', fields: { file: lockOf(OLD), holder: 777 } }],
          alive: [777],
        });
        // The take, the dead holder's lock cleared through its `.clear` link, and the take again.
        expect(links.calls.map(([, lock]) => lock)).toEqual([lockOf(OLD), `${lockOf(OLD)}.clear`, lockOf(OLD)]);
        expect((await readdir(resumeOf(OLD))).sort(byCodeUnit)).toEqual(['fresh.part', 'old.gguf.part']);
        expect((await readdir(modelsDir)).sort(byCodeUnit)).toEqual(
          [resumeName(OLD), basename(finalDir())].sort(byCodeUnit),
        );
      });
    });

    it('large download: at largeDownloadBytes, one line before the first byte, then one at each whole progressUnitBytes; under it, none', async () => {
      const events: [string, number][] = [];
      const fake = new FakeFetch(serveThree);
      await store(fake, { largeDownloadBytes: 2048, progressUnitBytes: 1024 }).ensure(THREE_ENTRY, {
        events: (detail) => events.push([detail, fake.requests.length]),
      });
      expect(events).toEqual([
        ['demo-model: downloading 0.0 GiB in 3 files; 100.0 GiB free; no estimate yet', 0],
        ['demo-model: 0.0 of 0.0 GiB', 1],
        ['demo-model: 0.0 of 0.0 GiB', 2],
      ]);

      const small = entryWith([fileOf('a.gguf', A), fileOf('b.bin', B.subarray(1))]);
      const none: string[] = [];
      await store(new FakeFetch((url) => new Response(url.endsWith('a.gguf') ? A : B.subarray(1))), {
        largeDownloadBytes: 2048,
        progressUnitBytes: 1024,
      }).ensure({ ...small, weights: 'a.gguf' }, { events: (detail) => none.push(detail) });
      expect(none).toEqual([]);
    });

    it('large download: the figures, non-zero, to one decimal under a GiB unit — 104 MiB and 52 MiB in units of 52 MiB', async () => {
      const MIB = 1024 * 1024;
      const big = Buffer.alloc(104 * MIB, 7);
      const small = Buffer.alloc(52 * MIB, 9);
      const entry = { ...entryWith([fileOf('a.gguf', big), fileOf('b.bin', small)]), weights: 'a.gguf' };
      const events: string[] = [];
      await store(new FakeFetch((url) => new Response(url.endsWith('a.gguf') ? big : small)), {
        largeDownloadBytes: 1,
        progressUnitBytes: 52 * MIB,
      }).ensure(entry, { events: (detail) => events.push(detail) });
      // 156 MiB is 0.152 GiB; 52, 104 and 156 MiB are 0.051, 0.102 and 0.152.
      expect(events).toEqual([
        'demo-model: downloading 0.2 GiB in 2 files; 100.0 GiB free; no estimate yet',
        'demo-model: 0.1 of 0.2 GiB',
        'demo-model: 0.1 of 0.2 GiB',
        'demo-model: 0.2 of 0.2 GiB',
      ]);
    });

    it('large download: the estimate from the rate file, rounded to the minute; whole GiB with the default unit; a rate file that does not parse is logged and no estimate', async () => {
      const rateFile = join(dirname(modelsDir), 'model-fetch-rate.json');
      await mkdir(dirname(modelsDir), { recursive: true });
      const first = async (rate: string | undefined, unit?: number): Promise<string | undefined> => {
        await rm(modelsDir, { recursive: true, force: true });
        if (rate === undefined) await rm(rateFile, { force: true });
        else await writeFile(rateFile, rate);
        const events: string[] = [];
        await store(new FakeFetch(serveThree), {
          largeDownloadBytes: 1,
          ...(unit === undefined ? {} : { progressUnitBytes: unit }),
        }).ensure(THREE_ENTRY, { events: (detail) => events.push(detail) });
        return events[0];
      };
      expect(await first('{"bytesPerSecond":1024,"at":"2026-11-26T11:00:00.000Z"}', 1024)).toBe(
        'demo-model: downloading 0.0 GiB in 3 files; 100.0 GiB free; about 0 h 0 min',
      );
      // 2,560 bytes at 1 a second: 42.7 minutes.
      expect(await first('{"bytesPerSecond":1,"at":"2026-11-26T11:00:00.000Z"}', 1024)).toBe(
        'demo-model: downloading 0.0 GiB in 3 files; 100.0 GiB free; about 0 h 43 min',
      );
      expect(await first(undefined)).toBe('demo-model: downloading 0 GiB in 3 files; 100 GiB free; no estimate yet');
      expect(await first('not json', 1024)).toBe(
        'demo-model: downloading 0.0 GiB in 3 files; 100.0 GiB free; no estimate yet',
      );
      expect(logger.entries.filter((e) => e.event === 'model.fetch_rate_unreadable')).toHaveLength(1);
    });

    it('large download: a file of 64 MiB or more records its rate through a temporary file and a rename; a smaller one records none', async () => {
      const BIG = new Uint8Array(64 * 1024 * 1024).fill(5);
      const big: CatalogueEntry = { ...entryWith([fileOf('big.gguf', BIG)]), weights: 'big.gguf' };
      const rateFile = join(dirname(modelsDir), 'model-fetch-rate.json');
      let t = NOW;
      // Files under 64 MiB, a clock that moves: no rate recorded.
      await store(new FakeFetch(serveThree), { now: () => (t += 1000) }).ensure(THREE_ENTRY);
      expect(await readdir(dirname(modelsDir))).toEqual(['models']);
      t = NOW;
      disk.on = true;
      await store(new FakeFetch(() => new Response(BIG)), { now: () => (t += 1000) }).ensure(big);
      expect(JSON.parse(await readFile(rateFile, 'utf8'))).toEqual({
        bytesPerSecond: 64 * 1024 * 1024,
        at: '2026-11-26T12:00:03.000Z',
      });
      const renamed = disk.calls.filter((c) => c[0] === 'rename' && c[2] === rateFile);
      expect(renamed).toEqual([
        ['rename', expect.stringMatching(/model-fetch-rate\.json\.4242-[0-9a-f]{12}$/), rateFile],
      ]);
    });

    it('large download: a launch stopped after the first file, started again, fetches the other two', async () => {
      const stop = new AbortController();
      const first = new FakeFetch((url, init) => {
        if (url === urlOf('a.gguf')) return serveThree(url);
        stop.abort(new Error('the launch was stopped'));
        return Promise.reject(present(init?.signal, 'its signal').reason as Error);
      });
      await expect(store(first).ensure(THREE_ENTRY, { signal: stop.signal })).rejects.toThrow('the launch was stopped');
      expect(await resumeFiles(THREE_ENTRY)).toEqual(['a.gguf']);
      const again = new FakeFetch(serveThree);
      await store(again).ensure(THREE_ENTRY);
      expect(again.requests.map((r) => r.url)).toEqual([urlOf('b.bin'), urlOf('c.bin')]);
    });
  });
});
