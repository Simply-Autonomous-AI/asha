// A persisted channel's files saved in increments (docs/plans/archive/film-crew.md R34): the pure parts and the store's
// side — a checkpoint's plan from a listing, the index after a restore, a restore's archives, the delta a
// generation's copies are written to, the pointer's fields for increments, the index and the returned files read
// back, and the generations a start's clean-up keeps. The scenarios against a fake Docker are in
// persistence-files.test.ts.

import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  FINAL_FILE_MAX_BYTES,
  FINAL_TOTAL_MAX_BYTES,
  planIncrement,
  reindexed,
  restoreGroups,
  saveIncrement,
  type IncrementProps,
} from '../../src/daemon/agents/increments.js';
import { PersistedChannel, savedSpaceFill } from '../../src/daemon/agents/persisted.js';
import type { FileSpaces, SnapshotPlan } from '../../src/daemon/files/index.js';
import type { ListedEntry } from '../../src/daemon/container-runtime/list-space.js';
import {
  StateStore,
  StateStoreCorrupt,
  TAR_BLOCK,
  TarParser,
  nodeStateFs,
  parsePointer,
  tarDirectory,
  tarFile,
  type ChannelPointer,
  type SavedFilesIndex,
  type SavedIndexEntry,
} from '../../src/daemon/state/index.js';
import { present } from '../../src/shared/assert-present.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { RecordingLogger } from '../helpers/fakes.js';
import { until } from '../helpers/until.js';

const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const T = 1_794_900_000_123.5;
const listed = (name: string, size: number, mtimeMs = T, kind: ListedEntry['kind'] = 'file'): ListedEntry => ({
  name,
  kind,
  size,
  mtimeMs,
});
const saved = (path: string, size: number, mtimeMs = T, generation = 1): SavedIndexEntry => ({
  path,
  kind: 'file',
  generation,
  offset: 512,
  size,
  mtimeMs,
  sha256: sha(path),
});
const BOUNDS = { bytes: 256_000_000, entries: 1_000, returned: 1_000, fileBytes: 25_000_000, returnMs: 20_000 };
/** What a saved index's bounds that no `size` call could have left are refused with. */
const BOUNDS_RULE =
  'bounds must be {bytes, entries, returned, fileBytes, returnMs}, each a whole number from 1 within what a channel is sized to';

describe('planIncrement: what one checkpoint does with a listing (R34 items 1 and 3)', () => {
  it('copies what is new or changed in size or mtimeMs, smallest first then by path, and keeps what matches the index', () => {
    const previous = [saved('same.txt', 5), saved('touched.txt', 5), saved('grown.txt', 5), saved('gone.txt', 5)];
    const plan = planIncrement(
      previous,
      [
        listed('same.txt', 5),
        listed('touched.txt', 5, T + 1),
        listed('grown.txt', 9),
        listed('new-b.txt', 2),
        listed('new-a.txt', 2),
        listed('folder', 4_096, T + 3, 'dir'),
        listed('folder/big.bin', 7_000),
      ],
      false,
    );
    expect(plan.changed.map((e) => [e.name, e.size])).toEqual([
      ['new-a.txt', 2],
      ['new-b.txt', 2],
      ['touched.txt', 5],
      ['grown.txt', 9],
      ['folder/big.bin', 7_000],
    ]);
    // The version already saved stands until its new copy is; a path the listing no longer holds leaves the index.
    expect(plan.kept).toEqual([
      saved('same.txt', 5),
      saved('touched.txt', 5),
      saved('grown.txt', 5),
      { path: 'folder', kind: 'dir', mtimeMs: T + 3 },
    ]);
    expect([plan.deferred, plan.skipped]).toEqual([[], { count: 0, first: undefined }]);
  });

  it("leaves a name matching write_file's temp file out of everything, in any folder, and counts links and special files as skipped", () => {
    const plan = planIncrement(
      [],
      [
        listed('.asha-0123456789ab.tmp', 12),
        listed('out/.asha-fedcba987654.tmp', 12),
        // Eleven hex, an upper-case digit, and a suffix: none is the file tools' own name.
        listed('.asha-0123456789a.tmp', 1),
        listed('.asha-0123456789AB.tmp', 1),
        listed('.asha-0123456789ab.tmp.txt', 1),
        listed('link', 9, T, 'link'),
        listed('pipe', 0, T, 'other'),
        listed('kept.txt', 4),
      ],
      false,
    );
    expect(plan.changed.map((e) => e.name)).toEqual([
      '.asha-0123456789AB.tmp',
      '.asha-0123456789a.tmp',
      '.asha-0123456789ab.tmp.txt',
      'kept.txt',
    ]);
    expect([plan.kept, plan.skipped]).toEqual([[], { count: 2, first: 'link' }]);
  });

  // The short code review of 80e54c15, R1-DESIGN-007: the pattern is a file's; a folder so named was dropped from the
  // index while the files below it were saved, and a restore then let docker make it, owned by root.
  it("a folder named as write_file's temp file is a folder: kept in the index with the files below it, and a temp file inside it is still left out", () => {
    const plan = planIncrement(
      [],
      [
        listed('.asha-0123456789ab.tmp', 4_096, T, 'dir'),
        listed('.asha-0123456789ab.tmp/x.txt', 3),
        listed('.asha-0123456789ab.tmp/.asha-fedcba987654.tmp', 5),
      ],
      false,
    );
    expect([plan.kept, plan.changed.map((e) => e.name), plan.skipped]).toEqual([
      [{ path: '.asha-0123456789ab.tmp', kind: 'dir', mtimeMs: T }],
      ['.asha-0123456789ab.tmp/x.txt'],
      { count: 0, first: undefined },
    ]);
  });

  // R1-DOCS-002: a file past one tar entry's size field cannot be written to a delta. It is not saved, said once.
  it('a regular file of 8 GiB or more is skipped as a link is — never copied, never indexed, its earlier version dropped — and one a byte under is copied', () => {
    const GIB8 = 8 * 2 ** 30;
    const plan = planIncrement(
      [saved('grown.bin', 5)],
      [listed('grown.bin', GIB8), listed('under.bin', GIB8 - 1), listed('small.txt', 1)],
      false,
    );
    expect([plan.changed.map((e) => e.name), plan.kept, plan.skipped]).toEqual([
      ['small.txt', 'under.bin'],
      [],
      { count: 1, first: 'grown.bin' },
    ]);
  });

  it('a final checkpoint tries only changed files of at most 1,000,000 bytes, up to 16,000,000 in all, and names the rest', () => {
    expect([FINAL_FILE_MAX_BYTES, FINAL_TOTAL_MAX_BYTES]).toEqual([1_000_000, 16_000_000]);
    const sixteen = Array.from({ length: 16 }, (_, i) => listed(`r${String(i).padStart(2, '0')}.json`, 1_000_000));
    const plan = planIncrement(
      [],
      [listed('ledger.json', 1), ...sixteen, listed('over.bin', 1_000_001), listed('shot.mp4', 2_000_000)],
      true,
    );
    // The 1-byte ledger and fifteen of the megabyte files make 15,000,001: the sixteenth would pass 16,000,000.
    expect(plan.changed.map((e) => e.name)).toEqual(['ledger.json', ...sixteen.slice(0, 15).map((e) => e.name)]);
    expect(plan.deferred).toEqual(['r15.json', 'over.bin', 'shot.mp4']);
    // Exactly sixteen files of 1,000,000 bytes fit, to the byte.
    expect(planIncrement([], sixteen, true).deferred).toEqual([]);
    // Outside a stop nothing is deferred for its size.
    expect(planIncrement([], [listed('shot.mp4', 2_000_000)], false)).toMatchObject({
      changed: [listed('shot.mp4', 2_000_000)],
      deferred: [],
    });
  });
});

describe('reindexed: the index after a restore (R34 item 4)', () => {
  it('gives each restored file and folder the mtimeMs its restored space lists, and leaves a file the listing does not hold at its saved size as it was', () => {
    const index: SavedFilesIndex = {
      bounds: BOUNDS,
      entries: [
        saved('a.txt', 3, T),
        saved('b.txt', 4, T),
        { path: 'dir', kind: 'dir', mtimeMs: T },
        saved('missing.txt', 5, T),
        saved('now-a-folder', 6, T),
      ],
    };
    const restored = 1_794_900_000_000;
    expect(
      reindexed(index, [
        listed('a.txt', 3, restored),
        listed('b.txt', 9, restored),
        listed('dir', 4_096, restored, 'dir'),
        listed('now-a-folder', 4_096, restored, 'dir'),
      ]),
    ).toEqual({
      bounds: BOUNDS,
      entries: [
        saved('a.txt', 3, restored),
        saved('b.txt', 4, T),
        { path: 'dir', kind: 'dir', mtimeMs: restored },
        saved('missing.txt', 5, T),
        saved('now-a-folder', 6, T),
      ],
    });
  });
});

describe('restoreGroups: archives of at most C bytes of files (R34 item 4)', () => {
  const file = (path: string, size: number) => saved(path, size) as Extract<SavedIndexEntry, { kind: 'file' }>;
  const sizes = (groups: readonly (readonly { size: number }[])[]) => groups.map((g) => g.map((f) => f.size));

  it('fills each archive to C and no further, in order; a file larger than C goes alone', () => {
    const files = [file('a', 4), file('b', 6), file('c', 7), file('d', 25), file('e', 3), file('f', 7)];
    expect(sizes(restoreGroups(files, 10))).toEqual([[4, 6], [7], [25], [3, 7]]);
    expect(sizes(restoreGroups(files, 1_000))).toEqual([[4, 6, 7, 25, 3, 7]]);
  });

  it('nothing to restore is one archive, of the folders alone; empty files take no room', () => {
    expect(restoreGroups([], 10)).toEqual([[]]);
    expect(sizes(restoreGroups([file('a', 10), file('b', 0), file('c', 0), file('d', 1)], 10))).toEqual([
      [10, 0, 0],
      [1],
    ]);
  });

  it("the 5-minute film's worst 35.97 GB of 20,000,000-byte files is 34 archives of 1 GiB", () => {
    const reels = Array.from({ length: 1_799 }, (_, i) => file(`r${String(i)}`, 20_000_000));
    const groups = restoreGroups(reels, 2 ** 30);
    expect([groups.length, Math.max(...groups.map((g) => g.reduce((n, f) => n + f.size, 0)))]).toEqual([
      34, 1_060_000_000,
    ]);
  });
});

// saveIncrement against a scripted space and the real store (the short reviews of 80e54c15: the code review's
// R1-DESIGN-001 and R1-DESIGN-002, the unit-test review's R1-SEM-007 (a) and (b)).
describe('saveIncrement: one checkpoint of a space (R34 items 1 and 2)', () => {
  const SECOND = Math.floor(T / 1_000);
  const END = Buffer.alloc(2 * TAR_BLOCK);
  type Copy = (
    onChunk: (chunk: Buffer) => Promise<'more' | 'stop'>,
    signal: AbortSignal,
  ) => Promise<{ readonly ok: true } | { readonly ok: false; readonly detail: string }>;
  /** A copy that streams `tar` whole and answers as docker's exit 0. */
  const streams =
    (tar: Buffer): Copy =>
    async (onChunk) => {
      await onChunk(tar);
      return { ok: true };
    };
  /** The copy of a file as `docker cp` gives it: one regular entry, its mtime the listing's whole second. */
  const whole = (name: string, content: string, mtime = SECOND): Copy =>
    streams(Buffer.concat([tarFile(name, Buffer.from(content), mtime), END]));
  const refused =
    (detail: string): Copy =>
    () =>
      Promise.resolve({ ok: false, detail });

  let logger: RecordingLogger;
  let store: StateStore;
  let checkpoints: number;
  beforeEach(async () => {
    checkpoints = 0;
    const home = await mkdtemp(join(tmpdir(), 'asha-save-increment-'));
    logger = new RecordingLogger();
    store = new StateStore({
      dir: join(home, 'state'),
      fs: nodeStateFs,
      logger,
      clock: () => new Date('2026-11-16T12:00:00.000Z'),
      insideGitTree: () => Promise.resolve(false),
    });
  });

  /** One checkpoint of a space listing `files` (each a 3-byte file unless sized), each path's copy scripted. */
  async function checkpoint(
    copies: Record<string, Copy>,
    over: Partial<IncrementProps> & { readonly sizes?: Record<string, number> } = {},
  ) {
    const { sizes, ...props } = over;
    const copied: string[] = [];
    // A directory of its own: each checkpoint here is a channel's first, and none is promoted.
    checkpoints += 1;
    const dir = store.channelDir(`lab-${String(checkpoints)}`);
    const gen = await store.begin(dir);
    const result = await saveIncrement({
      channel: 'lab',
      files: {
        saveListing: () =>
          Promise.resolve({
            ok: true,
            entries: Object.keys(copies).map((name) => listed(name, sizes?.[name] ?? 3)),
            unnamed: 0,
            table: [],
            returned: [],
            bounds: BOUNDS,
          }),
        copyForSave: (_channel, path, onChunk, signal) => {
          copied.push(path);
          return present(copies[path], `the copy of ${path}`)(onChunk, signal);
        },
      },
      logger,
      gen,
      previous: [],
      signal: new AbortController().signal,
      copyBy: Date.now() + 60_000,
      final: false,
      ...props,
    });
    /** The bytes of the generation's delta, or undefined when it kept none. */
    const delta = () =>
      readFile(join(dir, 'gen-1', 'files-delta.tar')).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        return undefined;
      });
    return { result, copied, delta, gen: join(dir, 'gen-1') };
  }
  const warnings = () => logger.entries.filter((e) => e.level !== 'info');

  /** The entry `saveIncrement` gives a 3-byte file copied whole into generation 1, its bytes at `offset`. */
  const copiedEntry = (path: string, content: string, offset: number): SavedIndexEntry => ({
    path,
    kind: 'file',
    generation: 1,
    offset,
    size: Buffer.byteLength(content),
    mtimeMs: T,
    sha256: sha(content),
  });
  const failedCopy = (path: string, message: string) => ({
    level: 'warn',
    event: 'state.copy_failed',
    fields: { channel: 'lab', path, error: new Error(message) },
  });
  const partial = (copied: number, left: number, bytes: number) => ({
    level: 'warn',
    event: 'state.save_partial',
    fields: { channel: 'lab', copied, left, bytes },
  });

  it('a checkpoint in which every copy fails is a failed save, copy_failed — the holder gone, docker answering errors — and the delta its copies began is removed; never a save of nothing', async () => {
    // Each copy's header arrives, so the delta is opened, and then the holder is gone.
    const dies =
      (name: string): Copy =>
      async (onChunk) => {
        await onChunk(tarFile(name, Buffer.from('xxx'), SECOND).subarray(0, TAR_BLOCK + 1));
        return { ok: false, detail: 'Error response from daemon: No such container: holder' };
      };
    const { result, copied, delta } = await checkpoint({ 'a.txt': dies('a.txt'), 'b.txt': dies('b.txt') });
    expect(copied).toEqual(['a.txt', 'b.txt']);
    expect(result).toEqual({
      ok: false,
      reason: 'copy_failed',
      error: new Error('none of the 2 changed files was copied: 2 copies failed'),
    });
    expect(warnings()).toEqual(
      ['a.txt', 'b.txt'].map((path) => failedCopy(path, 'Error response from daemon: No such container: holder')),
    );
    expect(await delta()).toBeUndefined();
  });

  it('one copy of several failing is promoted in part, as before: the file left, logged, and counted', async () => {
    const { result, delta } = await checkpoint({ 'a.txt': refused('exit 1'), 'b.txt': whole('b.txt', 'bbb') });
    expect(result).toEqual({
      ok: true,
      index: { bounds: BOUNDS, entries: [copiedEntry('b.txt', 'bbb', 512)] },
      copied: 1,
      bytes: 3,
      left: 1,
    });
    expect(warnings()).toEqual([failedCopy('a.txt', 'exit 1'), partial(1, 1, 3)]);
    expect(await delta()).toHaveLength(4 * TAR_BLOCK);
  });

  // The short code review of 76c3c420, R1-DESIGN-001, and of c4cbbe21, R1-DESIGN-001 and -002: docker finds no source
  // for a file removed or renamed since the listing. That is no failure of the save, and the runtime says so in its
  // outcome's `missing`; the copy's text decides nothing.
  const composed = (path: string, stderr: string): string => `docker cp holder:/channel/${path} - exited 1: ${stderr}`;
  const goneText = (path: string): string =>
    composed(path, `Error response from daemon: Could not find the file /channel/${path} in container holder`);
  const gone =
    (path: string): Copy =>
    () =>
      Promise.resolve({ ok: false, detail: goneText(path), missing: true });
  const discardedGone = (path: string) => ({
    level: 'info',
    event: 'state.copy_discarded',
    fields: { channel: 'lab', path, detail: `gone since the listing: ${goneText(path)}` },
  });

  it('a checkpoint whose only changed file was removed since the listing is no failure and leaves nothing: the copy is discarded at info, nothing is logged above it, no file is counted as left, and it is promoted', async () => {
    const { copied, result, delta } = await checkpoint({ 'scratch.txt': gone('scratch.txt') });
    expect([copied, result, logger.entries, await delta()]).toEqual([
      ['scratch.txt'],
      { ok: true, index: { bounds: BOUNDS, entries: [] }, copied: 0, bytes: 0, left: 0 },
      [discardedGone('scratch.txt')],
      undefined,
    ]);
  });

  it("a removed file's saved version leaves the index, as the next listing would drop it, and a final checkpoint names no file left for it", async () => {
    const was: SavedIndexEntry = {
      path: 'scratch.txt',
      kind: 'file',
      generation: 1,
      offset: 512,
      size: 9,
      mtimeMs: T - 5_000,
      sha256: sha('an older'),
    };
    const { result, gen } = await checkpoint(
      { 'scratch.txt': gone('scratch.txt'), 'b.txt': whole('b.txt', 'bbb') },
      { previous: [was], final: true },
    );
    expect(result).toEqual({
      ok: true,
      index: { bounds: BOUNDS, entries: [copiedEntry('b.txt', 'bbb', 512)] },
      copied: 1,
      bytes: 3,
      left: 0,
    });
    expect([logger.entries, await readdir(gen)]).toEqual([
      [discardedGone('scratch.txt')],
      ['files-delta.tar', 'files-index.json', 'files-returned.json', 'files-table.json'],
    ]);
  });

  // The boundary of the rule (the unit-test review of c4cbbe21, R1-SEM-001): only the runtime's `missing` discards. A
  // failure that is not a missing file stays a failed copy and fails the checkpoint, whatever words its text holds —
  // the path's own, docker's connection failure, or the other form of "not there" that no outcome marks.
  const WORDED = 'Could not find the file x no such file or directory.txt';
  it.each([
    [
      "docker's connection failure, whose tail is no such file or directory",
      'scratch.txt',
      'failed to connect to the docker API at unix://~/.colima/default/docker.sock; check if the path is correct and if the daemon is running: dial unix ~/.colima/default/docker.sock: connect: no such file or directory',
    ],
    [
      '"No such container" for a path that holds both phrases',
      WORDED,
      'Error response from daemon: No such container: holder',
    ],
    [
      'a missing file said in other words, which the runtime does not mark',
      'scratch.txt',
      'lstat /var/lib/docker/overlay2/x/merged/channel/scratch.txt: no such file or directory',
    ],
    [
      "docker's sentence in a failure the runtime did not mark as missing",
      'scratch.txt',
      'Error response from daemon: Could not find the file /channel/other.txt in container holder',
    ],
  ])(
    'a copy that fails with %s is a failed copy, state.copy_failed, and fails the checkpoint',
    async (_, path, stderr) => {
      const detail = composed(path, stderr);
      const { copied, result, delta } = await checkpoint({ [path]: refused(detail) });
      expect([copied, result, logger.entries, await delta()]).toEqual([
        [path],
        {
          ok: false,
          reason: 'copy_failed',
          error: new Error('none of the 1 changed files was copied: 1 copies failed'),
        },
        [failedCopy(path, detail)],
        undefined,
      ]);
    },
  );

  it('a checkpoint whose only changed file changed again since the listing is no failure: its copy is discarded, the file left, and the generation promoted with no delta', async () => {
    const { result, delta } = await checkpoint({ 'a.txt': whole('a.txt', 'aaa', SECOND + 1) });
    expect(result).toEqual({ ok: true, index: { bounds: BOUNDS, entries: [] }, copied: 0, bytes: 0, left: 1 });
    expect(logger.entries.map((e) => [e.level, e.event, e.fields])).toEqual([
      [
        'info',
        'state.copy_discarded',
        {
          channel: 'lab',
          path: 'a.txt',
          detail: `its header says 3 bytes at ${String(SECOND + 1)} s, the listing 3 bytes at ${String(SECOND)} s`,
        },
      ],
      ['warn', 'state.save_partial', { channel: 'lab', copied: 0, left: 1, bytes: 0 }],
    ]);
    expect(await delta()).toBeUndefined();
  });

  it('copies a stop ended are promoted, whatever they came to: with one file copied the rest is left, and with none copied it is still no failed save — the final checkpoint follows', async () => {
    const stop = new AbortController();
    const one = await checkpoint(
      {
        'a.txt': async (onChunk) => {
          const answer = await whole('a.txt', 'aaa')(onChunk, stop.signal);
          stop.abort(new Error('the channel is stopping'));
          return answer;
        },
        'b.txt': whole('b.txt', 'bbb'),
        'c.txt': whole('c.txt', 'ccc'),
      },
      { endCopies: stop.signal },
    );
    expect([one.copied, one.result]).toEqual([
      ['a.txt'],
      {
        ok: true,
        index: { bounds: BOUNDS, entries: [{ ...saved('a.txt', 3, T, 1), offset: 512, sha256: sha('aaa') }] },
        copied: 1,
        bytes: 3,
        left: 2,
      },
    ]);
    // Ended before its first copy: nothing copied, nothing failed.
    const none = await checkpoint({ 'a.txt': whole('a.txt', 'aaa') }, { endCopies: stop.signal });
    expect([none.copied, none.result]).toEqual([
      [],
      { ok: true, index: { bounds: BOUNDS, entries: [] }, copied: 0, bytes: 0, left: 1 },
    ]);
    // The same cut by the checkpoint's own bound, with no stop, is the failed save it was.
    const held: Copy = (_onChunk, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          reject(signal.reason as Error);
        });
      });
    const cut = await checkpoint({ 'a.txt': held }, { copyBy: Date.now() - 1 });
    expect(cut.result).toEqual({
      ok: false,
      reason: 'timeout',
      error: new Error('the checkpoint reached its bound before it had copied one file'),
    });
  });

  it('a copy that dies after its header and half its bytes is left and logged; its entry is filled out, so the delta stays a tar and the next file is read back at its offset', async () => {
    const half: Copy = async (onChunk) => {
      const tar = tarFile('b.bin', Buffer.alloc(1_000, 'b'), SECOND);
      await onChunk(tar.subarray(0, TAR_BLOCK + 500));
      return { ok: false, detail: 'docker cp: unexpected EOF' };
    };
    const { result, delta } = await checkpoint(
      { 'b.bin': half, 'c.txt': whole('c.txt', 'cc') },
      { sizes: { 'b.bin': 1_000, 'c.txt': 2 } },
    );
    // Smallest first: c.txt at the first block's end, then b.bin's abandoned 1,000 bytes padded to 1,024.
    expect(result).toEqual({
      ok: true,
      index: { bounds: BOUNDS, entries: [{ ...saved('c.txt', 2, T, 1), offset: 512, sha256: sha('cc') }] },
      copied: 1,
      bytes: 2,
      left: 1,
    });
    expect(warnings()[0]).toEqual({
      level: 'warn',
      event: 'state.copy_failed',
      fields: { channel: 'lab', path: 'b.bin', error: new Error('docker cp: unexpected EOF') },
    });
    const bytes = present(await delta(), 'the delta');
    expect(bytes).toHaveLength(TAR_BLOCK + 512 + TAR_BLOCK + 1_024 + 2 * TAR_BLOCK);
    expect(bytes.subarray(512, 514).toString()).toBe('cc');
    // The half that arrived, then zeros to the entry's end.
    const cutEntry = bytes.subarray(3 * TAR_BLOCK, 3 * TAR_BLOCK + 1_024);
    expect([
      cutEntry.subarray(0, 500).equals(Buffer.alloc(500, 'b')),
      cutEntry.subarray(500).equals(Buffer.alloc(524)),
    ]).toEqual([true, true]);
  });

  it.each([
    // Nothing of a.txt reached the delta: z.txt's bytes follow its own header.
    ['rejects', (): Copy => () => Promise.reject(new Error('spawn docker ENOENT')), 'spawn docker ENOENT', 512],
    ['is a folder', (): Copy => streams(Buffer.concat([tarDirectory('a.txt', 1), END])), 'not a regular file', 512],
    [
      // a.txt's entry was written whole before the second was refused: a header and a block, named by no index.
      'holds two entries',
      (): Copy =>
        streams(
          Buffer.concat([
            tarFile('a.txt', Buffer.from('aaa'), SECOND),
            tarFile('b.txt', Buffer.from('bbb'), SECOND),
            END,
          ]),
        ),
      'more than one entry',
      1_536,
    ],
    [
      // a.txt's entry was begun and filled out with zeros.
      'ends inside its entry with docker exiting 0',
      (): Copy => streams(tarFile('a.txt', Buffer.from('aaa'), SECOND).subarray(0, TAR_BLOCK + 2)),
      'a.txt: the archive ends inside this entry',
      1_536,
    ],
    ['is empty', (): Copy => streams(END), 'the copy ended before the file did', 512],
  ])(
    'a copy that %s is left and logged with its cause, and the file beside it is saved',
    async (_what, copy, detail, offset) => {
      const { result } = await checkpoint({ 'a.txt': copy(), 'z.txt': whole('z.txt', 'zzz') });
      expect(result).toEqual({
        ok: true,
        index: { bounds: BOUNDS, entries: [copiedEntry('z.txt', 'zzz', offset)] },
        copied: 1,
        bytes: 3,
        left: 1,
      });
      expect(warnings()).toEqual([failedCopy('a.txt', detail), partial(1, 1, 3)]);
    },
  );

  // The short reviews of 76c3c420: the unit-test review's R1-SEM-002, the code review's R1-DESIGN-006.
  it("a stop that cuts the first file's copy after its header promotes a generation with no delta, and is no failed save; a stop that begins after every copy had failed hides nothing", async () => {
    const stop = new AbortController();
    const cutAfterHeader: Copy = async (onChunk, signal) => {
      await onChunk(tarFile('a.txt', Buffer.from('aaa'), SECOND).subarray(0, TAR_BLOCK + 1));
      stop.abort(new Error('the channel is stopping'));
      throw signal.reason as Error;
    };
    const cut = await checkpoint(
      { 'a.txt': cutAfterHeader, 'b.txt': whole('b.txt', 'bbb') },
      { endCopies: stop.signal },
    );
    expect([cut.copied, cut.result, await cut.delta()]).toEqual([
      ['a.txt'],
      { ok: true, index: { bounds: BOUNDS, entries: [] }, copied: 0, bytes: 0, left: 2 },
      undefined,
    ]);
    expect(warnings()).toEqual([partial(0, 2, 0)]);
    // Every copy failed, and only then did a stop begin: the copies were not cut, and the failure is the checkpoint's.
    logger.entries.length = 0;
    const later = new AbortController();
    const failsThenStops: Copy = () => {
      later.abort(new Error('the channel is stopping'));
      return Promise.resolve({ ok: false, detail: 'Error response from daemon: No such container: holder' });
    };
    const failed = await checkpoint({ 'a.txt': failsThenStops }, { endCopies: later.signal });
    expect([failed.copied, failed.result, warnings(), await failed.delta()]).toEqual([
      ['a.txt'],
      { ok: false, reason: 'copy_failed', error: new Error('none of the 1 changed files was copied: 1 copies failed') },
      [failedCopy('a.txt', 'Error response from daemon: No such container: holder')],
      undefined,
    ]);
  });

  it('a listing that fails is a failed save, copy_failed with its detail, before any copy', async () => {
    const gen = await store.begin(store.channelDir('lab'));
    const result = await saveIncrement({
      channel: 'lab',
      files: {
        saveListing: () => Promise.resolve({ ok: false, detail: 'listing /channel exited 1: no space' }),
        copyForSave: () => Promise.reject(new Error('never called')),
      },
      logger,
      gen,
      previous: [],
      signal: new AbortController().signal,
      copyBy: Date.now() + 60_000,
      final: false,
    });
    expect(result).toEqual({
      ok: false,
      reason: 'copy_failed',
      error: new Error('listing /channel exited 1: no space'),
    });
    expect(logger.entries).toEqual([]);
  });
});

describe("the store's side of files saved in increments (R34)", () => {
  let home: string;
  let logger: RecordingLogger;
  let store: StateStore;
  const newStore = () =>
    new StateStore({
      dir: join(home, 'state'),
      fs: nodeStateFs,
      logger,
      clock: () => new Date('2026-11-16T12:00:00.000Z'),
      insideGitTree: () => Promise.resolve(false),
    });
  const POINTER = { kind: 'channel' as const, team: 'crew', lastDelivery: null, memoryTainted: false };

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'asha-increments-'));
    logger = new RecordingLogger();
    store = newStore();
  });

  /** One generation with a delta of `files` and an index of them beside `kept`. */
  async function generation(files: Record<string, string>, kept: readonly SavedIndexEntry[] = []) {
    const dir = store.channelDir('lab');
    const gen = await store.begin(dir);
    const delta = await gen.openDelta();
    const entries: SavedIndexEntry[] = [...kept];
    for (const [path, content] of Object.entries(files)) {
      const offset = await delta.begin(path, Buffer.byteLength(content), 1_794_900_000);
      await delta.write(Buffer.from(content));
      expect(await delta.end()).toBe(true);
      entries.push({
        path,
        kind: 'file',
        generation: gen.generation,
        offset,
        size: Buffer.byteLength(content),
        mtimeMs: T,
        sha256: sha(content),
      });
    }
    const bytes = await delta.finish();
    const index = { bounds: BOUNDS, entries: entries.toSorted((a, b) => byCodeUnit(a.path, b.path)) };
    await gen.writeFilesIndex(index);
    await gen.writeFilesTable([]);
    await gen.writeFilesReturned([]);
    const pointer = await gen.promote<ChannelPointer>(POINTER, 'lab');
    return { dir, pointer, index, bytes };
  }

  it('a delta is a well-formed tar of channel/<path> entries, each file’s bytes at the offset begin answered; an entry cut short is filled out with zeros and still reads as a tar', async () => {
    const dir = store.channelDir('lab');
    const gen = await store.begin(dir);
    const delta = await gen.openDelta();
    const first = await delta.begin('a.txt', 3, 7);
    await delta.write(Buffer.from('abc'));
    expect(await delta.end()).toBe(true);
    // A copy that ended after 4 of its 2,000,000 bytes.
    const cut = await delta.begin('sheets/c1.png', 2_000_000, 8);
    await delta.write(Buffer.from('half'));
    expect(await delta.end()).toBe(false);
    await delta.abandon();
    const last = await delta.begin('b.txt', 600, 9);
    await delta.write(Buffer.alloc(600, 0x62));
    expect(await delta.end()).toBe(true);
    const bytes = await delta.finish();
    const file = await readFile(store.deltaPath(dir, 1));
    // Header 512; 3 bytes padded to 512; header; 2,000,000 padded to 2,000,384; header; 600 padded to 1,024; two end blocks.
    expect([first, cut, last, bytes, file.length]).toEqual([512, 1_536, 2_002_432, 2_004_480, 2_004_480]);
    expect(file.subarray(first, first + 3).toString()).toBe('abc');
    expect(file.subarray(cut, cut + 8)).toEqual(Buffer.concat([Buffer.from('half'), Buffer.alloc(4)]));
    expect(file.subarray(last, last + 600)).toEqual(Buffer.alloc(600, 0x62));
    const found: [string, number, number][] = [];
    const parser = new TarParser({
      entry: (header) => {
        found.push([header.name, header.size, header.mtime]);
        return Promise.resolve(undefined);
      },
      data: () => Promise.resolve(),
      entryEnd: () => Promise.resolve(undefined),
      end: () => Promise.resolve(),
    });
    expect(await parser.push(file)).toBeUndefined();
    expect(parser.finish()).toBeUndefined();
    expect(found).toEqual([
      ['channel/a.txt', 3, 7],
      ['channel/sheets/c1.png', 2_000_000, 8],
      ['channel/b.txt', 600, 9],
    ]);
  });

  // The short code review of 80e54c15, R1-DESIGN-011: the end marker's write was outside the try that closes the file.
  it("a delta whose end cannot be written — a full disk — is closed all the same, and the failure is its caller's", async () => {
    const closed: string[] = [];
    let full = false;
    const failing = new StateStore({
      dir: join(home, 'state'),
      fs: {
        ...nodeStateFs,
        createFile: async (path) => {
          const made = await nodeStateFs.createFile(path);
          return {
            write: (chunk) =>
              full ? Promise.reject(new Error('ENOSPC: no space left on device, write')) : made.write(chunk),
            sync: () => made.sync(),
            close: async () => {
              closed.push(path);
              await made.close();
            },
          };
        },
      },
      logger,
      clock: () => new Date('2026-11-16T12:00:00.000Z'),
      insideGitTree: () => Promise.resolve(false),
    });
    const dir = failing.channelDir('lab');
    const delta = await (await failing.begin(dir)).openDelta();
    await delta.begin('a.txt', 3, 1_794_900_000);
    await delta.write(Buffer.from('aaa'));
    expect(await delta.end()).toBe(true);
    full = true;
    await expect(delta.finish()).rejects.toThrow(new Error('ENOSPC: no space left on device, write'));
    expect(closed).toEqual([join(dir, 'gen-1', 'files-delta.tar')]);
  });

  it('a delta refuses a write past its entry, a second entry begun before the first ended, and an end with none in hand; discarded, its file is gone', async () => {
    const gen = await store.begin(store.channelDir('lab'));
    const delta = await gen.openDelta();
    await expect(delta.end()).rejects.toThrow(new Error('DeltaWriter.end: no entry is in hand'));
    await expect(delta.write(Buffer.from('x'))).rejects.toThrow(
      new Error('DeltaWriter.write: more bytes than the entry in hand holds'),
    );
    await delta.begin('a.txt', 2, 1);
    await expect(delta.begin('b.txt', 2, 1)).rejects.toThrow(
      new Error('DeltaWriter.begin: the entry before b.txt was not ended'),
    );
    await expect(delta.write(Buffer.from('xyz'))).rejects.toThrow(
      new Error('DeltaWriter.write: more bytes than the entry in hand holds'),
    );
    await delta.discard();
    expect(await readdir(join(store.channelDir('lab'), 'gen-1'))).toEqual([]);
  });

  it('the pointer of files saved in increments names the index as its files asset and every generation it refers to, with the saved bytes and the entries bound; the store remembers them without a read', async () => {
    expect(store.knownIncrements('lab')).toBeUndefined();
    const one = await generation({ 'a.txt': 'aaa', 'b.txt': 'bbbbb' });
    expect(one.pointer.filesIncrements).toEqual({ generations: [1], bytes: 8, entries: 1_000 });
    expect(store.knownIncrements('lab')).toEqual({ generations: [1], bytes: 8, entries: 1_000 });
    const indexFile = await readFile(join(one.dir, 'gen-1', 'files-index.json'));
    expect(one.pointer.assets.files).toEqual({ bytes: indexFile.length, files: 2, sha256: sha(indexFile) });
    expect(store.assetPath(one.dir, one.pointer, 'files')).toBe(join(one.dir, 'gen-1', 'files-index.json'));
    expect(await store.readFilesIndex(one.dir, one.pointer)).toEqual(one.index);
    // A second generation that copies one new file and keeps the first's two: both stay.
    const two = await generation({ 'c.txt': 'c' }, one.index.entries);
    expect(two.pointer.filesIncrements).toEqual({ generations: [1, 2], bytes: 9, entries: 1_000 });
    expect((await readdir(two.dir)).filter((n) => n.startsWith('gen-')).sort(byCodeUnit)).toEqual(['gen-1', 'gen-2']);
    // A third that keeps only the second's file: the first is removed with its promotion.
    const third = await generation(
      {},
      two.index.entries.filter((e) => e.path === 'c.txt'),
    );
    expect(third.pointer.filesIncrements).toEqual({ generations: [2], bytes: 1, entries: 1_000 });
    expect((await readdir(third.dir)).filter((n) => n.startsWith('gen-')).sort(byCodeUnit)).toEqual(['gen-2', 'gen-3']);
    // A store that has read nothing knows nothing until it reads the pointer.
    const fresh = newStore();
    expect(fresh.knownIncrements('lab')).toBeUndefined();
    await fresh.readChannelPointer('lab');
    expect(fresh.knownIncrements('lab')).toEqual({ generations: [2], bytes: 1, entries: 1_000 });
    // Verified whole: the index, the table and the returned files against the pointer's records.
    await expect(fresh.verify(third.dir, third.pointer)).resolves.toBeUndefined();
  });

  it("the start's clean-up keeps every generation the pointer's index refers to, removes one it does not, and refuses a pointer whose kept generation is missing", async () => {
    const one = await generation({ 'a.txt': 'aaa' });
    const two = await generation({ 'b.txt': 'b' }, one.index.entries);
    await mkdir(join(two.dir, 'gen-9'));
    await store.cleanupAtStart();
    expect((await readdir(two.dir)).filter((n) => n.startsWith('gen-')).sort(byCodeUnit)).toEqual(['gen-1', 'gen-2']);
    expect(logger.entries.filter((e) => e.event === 'state.orphan_removed').map((e) => e.fields)).toEqual([
      { kind: 'channel', identity: 'lab', generation: 9 },
    ]);
    // The start's clean-up has read every pointer: a launch's waits are sized with no read of their own.
    const fresh = newStore();
    await fresh.cleanupAtStart();
    expect(fresh.knownIncrements('lab')).toEqual({ generations: [1, 2], bytes: 4, entries: 1_000 });
    await nodeStateFs.remove(join(two.dir, 'gen-1'));
    await expect(newStore().cleanupAtStart()).rejects.toThrow(
      new StateStoreCorrupt(join(two.dir, 'gen-1'), 'the pointer names it (generation 1) and it is missing'),
    );
  });

  it('lists a channel’s files with every kept generation’s copies as they are on disk, and a reset forgets what it knew', async () => {
    const one = await generation({ 'a.txt': 'aaa' });
    const two = await generation({ 'b.txt': 'b' }, one.index.entries);
    const indexBytes = (await readFile(join(two.dir, 'gen-2', 'files-index.json'))).length;
    const beside = 3 + 3; // `[]` and a newline: the file table, and the returned files
    expect(await store.list()).toEqual({
      assets: [
        {
          kind: 'channel',
          identity: 'lab',
          asset: 'files',
          bytes: indexBytes + beside + one.bytes + two.bytes,
          savedAt: '2026-11-16T12:00:00.000Z',
          full: false,
          tainted: false,
        },
      ],
      pending: [],
      totalBytes: indexBytes + beside + one.bytes + two.bytes,
    });
    // A reset reports what it removed: the index and everything listed with it, the two generations' copies
    // included — never the index's few hundred bytes alone.
    expect(await store.reset({ channel: 'lab' })).toEqual([
      { kind: 'channel', identity: 'lab', asset: 'files', bytes: indexBytes + beside + one.bytes + two.bytes },
    ]);
    expect(store.knownIncrements('lab')).toBeUndefined();
  });

  it('a kept generation whose files-delta.tar is gone is StateStoreCorrupt at the verify of a launch; the channel lists unreadable, the other identities still list, and a reset removes it', async () => {
    const one = await generation({ 'a.txt': 'aaa' });
    const two = await generation({ 'b.txt': 'b' }, one.index.entries);
    const delta = join(two.dir, 'gen-1', 'files-delta.tar');
    await store.verify(two.dir, two.pointer);
    await nodeStateFs.remove(delta);
    const corrupt = new StateStoreCorrupt(
      delta,
      'the pointer keeps generation 1 for the files in it and it is missing',
    );
    await expect(store.verify(two.dir, two.pointer)).rejects.toThrow(corrupt);
    // Every file still under the channel's directory, read from the disk: what an unreadable identity is listed at.
    const sizes = await Promise.all(
      (await readdir(two.dir, { recursive: true, withFileTypes: true }))
        .filter((e) => e.isFile())
        .map(async (e) => (await readFile(join(e.parentPath, e.name))).length),
    );
    const rest = sizes.reduce((sum, n) => sum + n, 0);
    expect(sizes).toHaveLength(8);
    expect(await store.list()).toEqual({
      assets: [
        {
          kind: 'channel',
          identity: 'lab',
          asset: 'unreadable',
          bytes: rest,
          savedAt: 'unknown',
          full: false,
          tainted: false,
        },
      ],
      pending: [],
      totalBytes: rest,
    });
    expect(await store.reset({ channel: 'lab' })).toEqual([
      { kind: 'channel', identity: 'lab', asset: 'unreadable', bytes: rest },
    ]);
    expect(await store.list()).toEqual({ assets: [], pending: [], totalBytes: 0 });
  });

  it.each([
    [
      'a file in a generation the pointer does not keep',
      (i: SavedFilesIndex) => ({ ...i, entries: [saved('a.txt', 3, T, 7)] }),
      'a.txt: its generation is not one the pointer keeps',
    ],
    [
      'an entry of another kind',
      (i: SavedFilesIndex) => ({ ...i, entries: [{ path: 'l', kind: 'link', mtimeMs: T }] }),
      'l: kind must be "dir" or "file"',
    ],
    [
      'an entry without a path',
      (i: SavedFilesIndex) => ({ ...i, entries: [{ kind: 'dir', mtimeMs: T }] }),
      'an entry without a path',
    ],
    [
      'a file with no sha256',
      (i: SavedFilesIndex) => ({ ...i, entries: [{ ...saved('a.txt', 3), sha256: 'abc' }] }),
      'a.txt: sha256',
    ],
    [
      'a negative offset',
      (i: SavedFilesIndex) => ({ ...i, entries: [{ ...saved('a.txt', 3), offset: -1 }] }),
      'a.txt: offset and size',
    ],
    [
      'an mtimeMs that is no number',
      (i: SavedFilesIndex) => ({ ...i, entries: [{ ...saved('a.txt', 3), mtimeMs: 'now' }] }),
      'a.txt: mtimeMs',
    ],
    ['bounds missing a figure', (i: SavedFilesIndex) => ({ ...i, bounds: { bytes: 1, entries: 1 } }), BOUNDS_RULE],
    [
      // What no size call could have left (R32): an agent would refuse it as its bounds at every relaunch.
      'bounds whose bytes pass what a channel is sized to',
      (i: SavedFilesIndex) => ({ ...i, bounds: { ...i.bounds, bytes: 1_000_000_000_001 } }),
      BOUNDS_RULE,
    ],
    [
      'bounds whose entries pass what a listing reads',
      (i: SavedFilesIndex) => ({ ...i, bounds: { ...i.bounds, entries: 10_000_001 } }),
      BOUNDS_RULE,
    ],
    [
      'bounds whose returnMs no timer takes',
      (i: SavedFilesIndex) => ({ ...i, bounds: { ...i.bounds, returnMs: 2 ** 31 } }),
      BOUNDS_RULE,
    ],
    ['bounds with a sixth figure', (i: SavedFilesIndex) => ({ ...i, bounds: { ...i.bounds, posts: 32 } }), BOUNDS_RULE],
    [
      'a path that leaves the space',
      (i: SavedFilesIndex) => ({ ...i, entries: [{ ...saved('../../etc/x', 3) }] }),
      '"../../etc/x": not a path below the space\'s root',
    ],
    [
      'an absolute path',
      (i: SavedFilesIndex) => ({ ...i, entries: [{ ...saved('/etc/x', 3) }] }),
      '"/etc/x": not a path below the space\'s root',
    ],
    [
      'a path with an empty part',
      (i: SavedFilesIndex) => ({ ...i, entries: [{ ...saved('a//b', 3) }] }),
      '"a//b": not a path below the space\'s root',
    ],
    [
      'a path with a dot part',
      (i: SavedFilesIndex) => ({ ...i, entries: [{ ...saved('a/./b', 3) }] }),
      '"a/./b": not a path below the space\'s root',
    ],
    ['a list', () => [], 'expected {bounds, entries}'],
  ])('an index holding %s is StateStoreCorrupt, naming it', async (_what, change, problem) => {
    const one = await generation({ 'a.txt': 'aaa' });
    const path = join(one.dir, 'gen-1', 'files-index.json');
    await writeFile(path, JSON.stringify(change(one.index)));
    await expect(store.readFilesIndex(one.dir, one.pointer)).rejects.toThrow(
      new StateStoreCorrupt(path, `not a files index: ${problem}`),
    );
  });

  it('an index or a list of returned files that is missing or not JSON is StateStoreCorrupt; a pointer of files saved whole has no index and no returned files', async () => {
    const one = await generation({ 'a.txt': 'aaa' });
    const index = join(one.dir, 'gen-1', 'files-index.json');
    const returned = join(one.dir, 'gen-1', 'files-returned.json');
    await writeFile(returned, '[{"id":"zz"}]');
    await expect(store.readFilesReturned(one.dir, one.pointer)).rejects.toThrow(
      new StateStoreCorrupt(
        returned,
        'not a list of returned files: expected [{id, name, size, sha256, conversation, folder?}]',
      ),
    );
    await writeFile(index, '{');
    await expect(store.readFilesIndex(one.dir, one.pointer)).rejects.toThrow(
      new StateStoreCorrupt(index, 'not JSON (SyntaxError)'),
    );
    await nodeStateFs.remove(index);
    await expect(store.readFilesIndex(one.dir, one.pointer)).rejects.toThrow(
      new StateStoreCorrupt(index, 'the pointer names it (generation 1) and it is missing'),
    );
    const whole = { ...one.pointer } as Record<string, unknown>;
    delete whole['filesIncrements'];
    delete whole['filesReturned'];
    expect([
      await store.readFilesIndex(one.dir, whole as unknown as ChannelPointer),
      await store.readFilesReturned(one.dir, whole as unknown as ChannelPointer),
    ]).toEqual([undefined, []]);
  });

  it('returned files are saved with exactly their fields, a folder only for an attachment, and read back as saved', async () => {
    const dir = store.channelDir('lab');
    const gen = await store.begin(dir);
    await gen.writeFilesIndex({ bounds: BOUNDS, entries: [] });
    const records = [
      { id: 'a'.repeat(32), name: 'out.txt', size: 7, sha256: sha('result\n'), conversation: 'c1' },
      {
        id: 'b'.repeat(32),
        name: 'brief.txt',
        size: 3,
        sha256: sha('abc'),
        conversation: 'c2',
        folder: 'upload-0123456789abcdef',
      },
    ];
    await gen.writeFilesReturned(records);
    const pointer = await gen.promote<ChannelPointer>(POINTER, 'lab');
    expect(JSON.parse(await readFile(join(dir, 'gen-1', 'files-returned.json'), 'utf8'))).toEqual(records);
    expect(await store.readFilesReturned(dir, pointer)).toEqual(records);
    expect(pointer.filesReturned?.files).toBe(2);
  });

  it.each([
    [{ filesIncrements: { generations: [1], bytes: 0 } }, 'filesIncrements must be {generations, bytes, entries}'],
    [
      { filesIncrements: { generations: [0], bytes: 0, entries: 1 } },
      'filesIncrements must be {generations, bytes, entries}',
    ],
    [
      { filesIncrements: { generations: '1', bytes: 0, entries: 1 } },
      'filesIncrements must be {generations, bytes, entries}',
    ],
    [{ filesIncrements: [] }, 'filesIncrements must be {generations, bytes, entries}'],
    [{ filesReturned: { bytes: 1, files: 1, sha256: 'x' } }, 'filesReturned must be {bytes, files, sha256}'],
    [{ filesLeft: { bytes: 1, files: 1, sha256: 'a'.repeat(64) } }, 'filesLeft is saved only beside filesIncrements'],
    [
      { assets: {}, filesReturned: { bytes: 1, files: 1, sha256: 'a'.repeat(64) } },
      'filesReturned is saved only beside files',
    ],
  ])('a channel pointer with %j is corrupt: %s', (fields, problem) => {
    const record = { bytes: 1, files: 1, sha256: 'a'.repeat(64) };
    const pointer = {
      kind: 'channel',
      generation: 1,
      savedAt: 'now',
      team: 'crew',
      lastDelivery: null,
      memoryTainted: false,
      assets: { files: record },
      ...fields,
    };
    expect(() => parsePointer(Buffer.from(JSON.stringify(pointer)), 'current.json')).toThrow(
      new StateStoreCorrupt('current.json', problem),
    );
  });

  it('a channel pointer with filesIncrements and no files asset is corrupt, and a well-formed one parses as written', () => {
    const record = { bytes: 1, files: 1, sha256: 'a'.repeat(64) };
    const base = {
      kind: 'channel',
      generation: 3,
      savedAt: 'now',
      team: 'crew',
      lastDelivery: null,
      memoryTainted: false,
    };
    const increments = { generations: [1, 3], bytes: 9, entries: 3_828 };
    expect(() =>
      parsePointer(Buffer.from(JSON.stringify({ ...base, assets: {}, filesIncrements: increments })), 'current.json'),
    ).toThrow(new StateStoreCorrupt('current.json', 'filesIncrements is saved only beside files'));
    const whole = {
      ...base,
      assets: { files: record },
      filesIncrements: increments,
      filesReturned: record,
      filesLeft: record,
    };
    expect(parsePointer(Buffer.from(JSON.stringify(whole)), 'current.json')).toEqual(whole);
    // Saved whole, the returned files are kept beside the files too (image-generation R39, 2026-12-06).
    const savedWhole = { ...base, assets: { files: record }, filesTable: record, filesReturned: record };
    expect(parsePointer(Buffer.from(JSON.stringify(savedWhole)), 'current.json')).toEqual(savedWhole);
    expect(present(store, 'the store').knownIncrements('lab')).toBeUndefined();
  });
});

// A team's spaces private to some members, saved with the channel's files (docs/plans/archive/model-training-team.md R29):
// each beside the channel's own in the same generation, as they are saved — in increments here, whole below — with a
// pointer that keeps every generation a space's index refers to.
describe("a team space saved with the channel's files (model-training-team R29)", () => {
  let home: string;
  let logger: RecordingLogger;
  let store: StateStore;
  const newStore = () =>
    new StateStore({
      dir: join(home, 'state'),
      fs: nodeStateFs,
      logger,
      clock: () => new Date('2026-11-26T12:00:00.000Z'),
      insideGitTree: () => Promise.resolve(false),
    });
  const POINTER = { kind: 'channel' as const, team: 'trainers', lastDelivery: null, memoryTainted: false };
  const SPACE_BOUNDS = { ...BOUNDS, bytes: 4_294_967_296, entries: 10_000 };
  const SECOND = Math.floor(T / 1_000);
  const END = Buffer.alloc(2 * TAR_BLOCK);

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'asha-team-space-save-'));
    logger = new RecordingLogger();
    store = newStore();
  });

  /** A space's listing of `files` (3 bytes each unless sized), with no file table and no returned files, as a team space's is. */
  function filesOf(spaces: Record<string, Record<string, string>>) {
    const calls: [string, string | undefined, string?][] = [];
    const key = (space: string | undefined): string => space ?? '(channel)';
    return {
      calls,
      files: {
        saveListing: (_channel: string, _signal: AbortSignal, space?: string) => {
          calls.push(['saveListing', space]);
          const listed2 = Object.entries(spaces[key(space)] ?? {}).map(([name, content]) =>
            listed(name, Buffer.byteLength(content)),
          );
          return Promise.resolve({
            ok: true as const,
            entries: listed2,
            unnamed: 0,
            table: [],
            returned: [],
            bounds: space === undefined ? BOUNDS : SPACE_BOUNDS,
          });
        },
        copyForSave: async (
          _channel: string,
          path: string,
          onChunk: (chunk: Buffer) => Promise<'more' | 'stop'>,
          _signal: AbortSignal,
          space?: string,
        ) => {
          calls.push(['copyForSave', space, path]);
          const content = present(spaces[key(space)]?.[path], `${key(space)}'s ${path}`);
          await onChunk(Buffer.concat([tarFile(path, Buffer.from(content), SECOND), END]));
          return { ok: true as const };
        },
      },
    };
  }

  /** One checkpoint of the channel's space and its team space `train`, promoted. */
  async function checkpoint(
    spaces: Record<string, Record<string, string>>,
    previous: { readonly channel?: readonly SavedIndexEntry[]; readonly train?: readonly SavedIndexEntry[] } = {},
  ) {
    const dir = store.channelDir('lab');
    const gen = await store.begin(dir);
    const { calls, files } = filesOf(spaces);
    const common = { channel: 'lab', files, logger, gen, signal: new AbortController().signal, final: false };
    const channel = await saveIncrement({ ...common, previous: previous.channel ?? [], copyBy: Date.now() + 60_000 });
    const train = await saveIncrement({
      ...common,
      space: 'train',
      previous: previous.train ?? [],
      copyBy: Date.now() + 60_000,
    });
    if (!channel.ok || !train.ok) throw new Error('a checkpoint failed');
    const pointer = await gen.promote<ChannelPointer>(POINTER, 'lab');
    return { dir, gen: gen.generation, pointer, calls, channel: channel.index, train: train.index };
  }

  it("lists and copies the space's own files, into its own delta and index beside the channel's, and writes it no file table or returned files", async () => {
    const one = await checkpoint({ '(channel)': { 'ledger.md': 'L1\n' }, train: { 'rows/a.jsonl': 'row' } });
    expect(one.calls).toEqual([
      ['saveListing', undefined],
      ['copyForSave', undefined, 'ledger.md'],
      ['saveListing', 'train'],
      ['copyForSave', 'train', 'rows/a.jsonl'],
    ]);
    expect((await readdir(join(one.dir, 'gen-1'))).sort(byCodeUnit)).toEqual([
      'files-delta.tar',
      'files-index.json',
      'files-returned.json',
      'files-table.json',
      'space.train.delta.tar',
      'space.train.index.json',
    ]);
    const indexFile = await readFile(join(one.dir, 'gen-1', 'space.train.index.json'));
    expect(one.train).toEqual({
      bounds: SPACE_BOUNDS,
      entries: [
        {
          path: 'rows/a.jsonl',
          kind: 'file',
          generation: 1,
          offset: 512,
          size: 3,
          mtimeMs: T,
          sha256: sha('row'),
        },
      ],
    });
    expect(JSON.parse(indexFile.toString('utf8'))).toEqual(one.train);
    expect(one.pointer.spaces).toEqual({
      train: {
        files: { bytes: indexFile.length, files: 1, sha256: sha(indexFile) },
        increments: { generations: [1], bytes: 3, entries: 10_000 },
      },
    });
    expect(store.spacePath(one.dir, one.pointer, 'train')).toBe(join(one.dir, 'gen-1', 'space.train.index.json'));
    expect(store.deltaPath(one.dir, 1, 'train')).toBe(join(one.dir, 'gen-1', 'space.train.delta.tar'));
    expect(await store.readSpaceIndex(one.dir, one.pointer, 'train')).toEqual(one.train);
    // The pointer as written reads back strictly, and a restore's check passes it.
    const raw = await readFile(join(one.dir, 'current.json'));
    expect(parsePointer(raw, 'current.json')).toEqual(one.pointer);
    await expect(store.verify(one.dir, one.pointer)).resolves.toBeUndefined();
  });

  it("keeps a generation only a space's index refers to — at promotion and at the next start — and removes it once none does", async () => {
    const one = await checkpoint({ '(channel)': { 'ledger.md': 'L1\n' }, train: { 'rows/a.jsonl': 'row' } });
    // The channel's ledger changes; the space's row does not: generation 1 holds only the space's bytes now.
    const two = await checkpoint(
      { '(channel)': { 'ledger.md': 'L2!\n' }, train: { 'rows/a.jsonl': 'row' } },
      { channel: one.channel.entries, train: one.train.entries },
    );
    expect(two.pointer.filesIncrements?.generations).toEqual([2]);
    expect(two.pointer.spaces?.['train']?.increments?.generations).toEqual([1]);
    expect((await readdir(two.dir)).filter((n) => n.startsWith('gen-')).sort(byCodeUnit)).toEqual(['gen-1', 'gen-2']);
    const fresh = newStore();
    await fresh.cleanupAtStart();
    expect((await readdir(two.dir)).filter((n) => n.startsWith('gen-')).sort(byCodeUnit)).toEqual(['gen-1', 'gen-2']);
    expect(logger.entries.filter((e) => e.event === 'state.orphan_removed')).toEqual([]);
    // The space's delta missing is found before a restore starts, as the channel's is.
    await expect(store.verify(two.dir, two.pointer)).resolves.toBeUndefined();
    await nodeStateFs.remove(join(two.dir, 'gen-1', 'space.train.delta.tar'));
    await expect(store.verify(two.dir, two.pointer)).rejects.toThrow(
      new StateStoreCorrupt(
        join(two.dir, 'gen-1', 'space.train.delta.tar'),
        'the pointer keeps generation 1 for the files in it and it is missing',
      ),
    );
    await writeFile(join(two.dir, 'gen-1', 'space.train.delta.tar'), '');
    // A third whose space row changed: generation 1 is no longer referred to, and goes with the promotion; the
    // channel's unchanged ledger keeps generation 2.
    const three = await checkpoint(
      { '(channel)': { 'ledger.md': 'L2!\n' }, train: { 'rows/a.jsonl': 'ROW!' } },
      { channel: two.channel.entries, train: two.train.entries },
    );
    expect(three.pointer.spaces?.['train']?.increments?.generations).toEqual([3]);
    expect((await readdir(three.dir)).filter((n) => n.startsWith('gen-')).sort(byCodeUnit)).toEqual(['gen-2', 'gen-3']);
  });

  it("restores the space from its own deltas — never the channel's — each file's sha256 checked, with no file table", async () => {
    const one = await checkpoint({ '(channel)': { 'rows/a.jsonl': 'CCC' }, train: { 'rows/a.jsonl': 'row' } });
    const fill = present(await savedSpaceFill(store, one.pointer, 'lab', 'train'), 'the space fill');
    expect(fill.table).toEqual([]);
    expect(fill.returned).toEqual([]);
    expect(fill.rest).toEqual([]);
    const chunks: Buffer[] = [];
    for await (const chunk of fill.archive()) chunks.push(Buffer.from(chunk));
    const found: [string, string][] = [];
    let body = '';
    const parser = new TarParser({
      entry: (header) => {
        found.push([header.name, header.type]);
        return Promise.resolve(undefined);
      },
      data: (chunk) => {
        body += chunk.toString();
        return Promise.resolve();
      },
      entryEnd: () => Promise.resolve(undefined),
      end: () => Promise.resolve(),
    });
    expect(await parser.push(Buffer.concat(chunks))).toBeUndefined();
    expect(found).toEqual([
      ['channel/', '5'],
      ['channel/rows/a.jsonl', '0'],
    ]);
    expect(body).toBe('row');
    expect(await savedSpaceFill(store, one.pointer, 'lab', 'eval')).toBeUndefined();
    // A delta whose bytes are not its index's fails the restore.
    const delta = join(one.dir, 'gen-1', 'space.train.delta.tar');
    const bytes = await readFile(delta);
    bytes.write('ROW', 512);
    await writeFile(delta, bytes);
    const corrupt = present(await savedSpaceFill(store, one.pointer, 'lab', 'train'), 'the space fill');
    const drain = async (): Promise<number> => {
      let n = 0;
      for await (const chunk of corrupt.archive()) n += chunk.byteLength;
      return n;
    };
    await expect(drain()).rejects.toThrow(
      new StateStoreCorrupt(delta, `rows/a.jsonl: its sha256 ${sha('ROW')} is not the ${sha('row')} its index records`),
    );
  });

  it("a space's index naming a generation its record does not keep is StateStoreCorrupt, naming the file", async () => {
    const one = await checkpoint({ '(channel)': { 'ledger.md': 'L1\n' }, train: { 'rows/a.jsonl': 'row' } });
    const path = join(one.dir, 'gen-1', 'space.train.index.json');
    await writeFile(path, JSON.stringify({ ...one.train, entries: [saved('rows/a.jsonl', 3, T, 7)] }));
    await expect(store.readSpaceIndex(one.dir, one.pointer, 'train')).rejects.toThrow(
      new StateStoreCorrupt(path, 'not a files index: rows/a.jsonl: its generation is not one the pointer keeps'),
    );
  });

  it('saves a space whole beside files saved whole, as space.<name>.tar rooted at channel/, and carries it unchanged into a later generation', async () => {
    const dir = store.channelDir('lab');
    const archive = Buffer.concat([
      tarDirectory('channel', 1),
      tarFile('channel/m.txt', Buffer.from('measured'), 1),
      END,
    ]);
    const bounds = { maxFiles: 4_000, maxBytes: 17_179_869_184, maxEntries: 4_000 };
    const gen = await store.begin(dir);
    await gen.writeTar('files', { maxFiles: 1_000, maxBytes: 256_000_000, maxEntries: 1_000 }, async (push) => {
      await push(Buffer.concat([tarDirectory('channel', 1), END]));
    });
    const written = await gen.writeSpaceTar('measure', bounds, async (push) => {
      await push(archive);
    });
    expect(written).toMatchObject({ ok: true, files: 1, bytes: 8 });
    const one = await gen.promote<ChannelPointer>(POINTER, 'lab');
    const tar = await readFile(join(dir, 'gen-1', 'space.measure.tar'));
    expect(one.spaces).toEqual({ measure: { files: { bytes: tar.length, files: 1, sha256: sha(tar) } } });
    expect(store.spacePath(dir, one, 'measure')).toBe(join(dir, 'gen-1', 'space.measure.tar'));
    expect(await store.readSpaceIndex(dir, one, 'measure')).toBeUndefined();
    // Carried: the same bytes, the same record, in generation 2; generation 1 goes with the promotion.
    const next = await store.begin(dir);
    await next.writeTar('files', { maxFiles: 1_000, maxBytes: 256_000_000, maxEntries: 1_000 }, async (push) => {
      await push(Buffer.concat([tarDirectory('channel', 1), END]));
    });
    await next.carrySpaceTar(
      'measure',
      store.stream(store.spacePath(dir, one, 'measure')),
      present(one.spaces?.['measure'], 'measure').files,
    );
    const two = await next.promote<ChannelPointer>(POINTER, 'lab');
    expect(two.spaces).toEqual(one.spaces);
    expect(await readFile(join(dir, 'gen-2', 'space.measure.tar'))).toEqual(tar);
    expect((await readdir(dir)).filter((n) => n.startsWith('gen-'))).toEqual(['gen-2']);
    await expect(store.verify(dir, two)).resolves.toBeUndefined();
    const fill = present(await savedSpaceFill(store, two, 'lab', 'measure'), 'the space fill');
    const chunks: Buffer[] = [];
    for await (const chunk of fill.archive()) chunks.push(Buffer.from(chunk));
    expect(Buffer.concat(chunks)).toEqual(tar);
    // A carried tar whose bytes are not its record's is refused, and nothing is promoted.
    const third = await store.begin(dir);
    await expect(
      third.carrySpaceTar('measure', store.stream(store.spacePath(dir, two, 'measure')), {
        bytes: tar.length,
        files: 1,
        sha256: sha('other'),
      }),
    ).rejects.toThrow(
      new StateStoreCorrupt(
        'space.measure.tar',
        `its sha256 ${sha(tar)} is not the ${sha('other')} its pointer records`,
      ),
    );
    // A saved space tar altered on disk fails the restore's check.
    await writeFile(join(dir, 'gen-2', 'space.measure.tar'), 'x');
    await expect(store.verify(dir, two)).rejects.toThrow(
      new StateStoreCorrupt(
        join(dir, 'gen-2', 'space.measure.tar'),
        `its sha256 ${sha('x')} is not the ${sha(tar)} its pointer records`,
      ),
    );
  });

  it.each([
    [{ spaces: { train: { files: 'R' } } }, 'spaces are saved only beside files', {}],
    [{ spaces: {} }, 'spaces must be an object naming a space', { files: 'R' }],
    [{ spaces: [] }, 'spaces must be an object naming a space', { files: 'R' }],
    [{ spaces: { Train: { files: 'R' } } }, 'spaces.Train: not a space name', { files: 'R' }],
    [{ spaces: { 'a.b': { files: 'R' } } }, 'spaces.a.b: not a space name', { files: 'R' }],
    [
      { spaces: { train: { files: { bytes: 1 } } } },
      'spaces.train.files must be {bytes, files, sha256}',
      { files: 'R' },
    ],
    [
      { spaces: { train: { files: 'R', increments: { generations: [1], bytes: 1, entries: 1 } } } },
      'spaces.train must be {files}',
      { files: 'R' },
    ],
    [
      { filesIncrements: { generations: [1], bytes: 0, entries: 1 }, spaces: { train: { files: 'R' } } },
      'spaces.train must be {files, increments}, as the files are saved in increments',
      { files: 'R' },
    ],
    [
      {
        filesIncrements: { generations: [1], bytes: 0, entries: 1 },
        spaces: { train: { files: 'R', increments: { generations: [0], bytes: 1, entries: 1 } } },
      },
      'spaces.train.increments must be {generations, bytes, entries}',
      { files: 'R' },
    ],
  ])('a channel pointer with %j is corrupt: %s', (fields, problem, assets) => {
    const record = { bytes: 1, files: 1, sha256: 'a'.repeat(64) };
    const filled = JSON.parse(JSON.stringify(fields).replaceAll('"R"', JSON.stringify(record))) as object;
    const pointer = {
      kind: 'channel',
      generation: 1,
      savedAt: 'now',
      team: 'trainers',
      lastDelivery: null,
      memoryTainted: false,
      assets: JSON.parse(JSON.stringify(assets).replaceAll('"R"', JSON.stringify(record))) as object,
      ...filled,
    };
    expect(() => parsePointer(Buffer.from(JSON.stringify(pointer)), 'current.json')).toThrow(
      new StateStoreCorrupt('current.json', problem),
    );
  });

  it("lists a saved space's bytes with the channel's files, its deltas included", async () => {
    const one = await checkpoint({ '(channel)': { 'ledger.md': 'L1\n' }, train: { 'rows/a.jsonl': 'row' } });
    const listing = await store.list();
    const files = present(
      listing.assets.find((a) => a.asset === 'files'),
      'the files asset',
    );
    const gen = join(one.dir, 'gen-1');
    const size = async (name: string): Promise<number> => (await readFile(join(gen, name))).length;
    expect(files.bytes).toBe(
      (await size('files-index.json')) +
        (await size('files-table.json')) +
        (await size('files-returned.json')) +
        (await size('files-delta.tar')) +
        (await size('space.train.index.json')) +
        (await size('space.train.delta.tar')),
    );
  });
});

// The checkpoint's side of a team space's failures (model-training-team R29; Answered 43; the short review's
// R1-RELIABILITY-001 and R1-SEM-001): a PersistedChannel on the real store, its file spaces scripted.
describe("a team space's failures in a persisted channel's checkpoint (model-training-team R29, Answered 43)", () => {
  let home: string;
  let logger: RecordingLogger;
  let store: StateStore;
  const END = Buffer.alloc(2 * TAR_BLOCK);
  const TRAIN = { name: 'train', bytes: 4_294_967_296, entries: 10_000 };
  const SPACE_BOUNDS = { ...BOUNDS, bytes: 4_294_967_296, entries: 10_000 };
  /** What a space's copies cut before they had copied one file fail with. */
  const CUT = new Error('the checkpoint reached its bound before it had copied one file');

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'asha-team-space-fail-'));
    logger = new RecordingLogger();
    store = new StateStore({
      dir: join(home, 'state'),
      fs: nodeStateFs,
      logger,
      clock: () => new Date('2026-11-26T12:00:00.000Z'),
      insideGitTree: () => Promise.resolve(false),
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** What the scripted file spaces hold and do: `(channel)` and `train`'s files, each 3 bytes unless longer. */
  interface Script {
    readonly spaces: Record<string, Record<string, string>>;
    made: boolean;
    /** Each listed file's mtimeMs. */
    mtimeMs: number;
    /** Run before a listing answers: what it waits for, and its failure's detail, if it fails. */
    listing?: (space: string | undefined) => Promise<string | undefined>;
    /** The space's copies wait for their signal and are killed by it, as a docker cp its bound ends. */
    hangSpaceCopies?: boolean;
    /** A snapshot's failure's detail, for the space it fails. */
    snapshot?: (space: string | undefined) => string | undefined;
  }

  function filesOf(script: Script): { readonly calls: unknown[][]; readonly files: FileSpaces } {
    const calls: unknown[][] = [];
    const key = (space: string | undefined): string => space ?? '(channel)';
    const files = {
      privateExists: (_channel: string, name: string) => {
        calls.push(['privateExists', name]);
        return script.made;
      },
      saveListing: async (_channel: string, _signal: AbortSignal, space?: string) => {
        calls.push(['saveListing', space]);
        const failed = await script.listing?.(space);
        if (failed !== undefined) return { ok: false as const, detail: failed };
        return {
          ok: true as const,
          entries: Object.entries(script.spaces[key(space)] ?? {}).map(([name, content]) =>
            listed(name, Buffer.byteLength(content), script.mtimeMs),
          ),
          unnamed: 0,
          table: [],
          returned: [],
          bounds: space === undefined ? BOUNDS : SPACE_BOUNDS,
        };
      },
      copyForSave: async (
        _channel: string,
        path: string,
        onChunk: (chunk: Buffer) => Promise<'more' | 'stop'>,
        signal: AbortSignal,
        space?: string,
      ) => {
        calls.push(['copyForSave', space, path]);
        if (space !== undefined && script.hangSpaceCopies === true)
          await new Promise((_resolve, reject) => {
            signal.addEventListener(
              'abort',
              () => {
                reject(new Error('docker cp was killed'));
              },
              { once: true },
            );
          });
        const content = present(script.spaces[key(space)]?.[path], `${key(space)}'s ${path}`);
        await onChunk(Buffer.concat([tarFile(path, Buffer.from(content), Math.floor(script.mtimeMs / 1_000)), END]));
        return { ok: true as const };
      },
      snapshot: async (
        _channel: string,
        start: (taken: SnapshotPlan) => (chunk: Buffer) => Promise<'more' | 'stop'>,
        _signal: AbortSignal,
        space?: string,
      ) => {
        calls.push(['snapshot', space]);
        const failed = script.snapshot?.(space);
        if (failed !== undefined) return { ok: false as const, detail: failed };
        const push = start({ skip: () => false, table: [], returned: [] });
        await push(
          Buffer.concat([
            tarDirectory('channel', 1),
            ...Object.entries(script.spaces[key(space)] ?? {}).map(([name, content]) =>
              tarFile(`channel/${name}`, Buffer.from(content), 1),
            ),
            END,
          ]),
        );
        return { ok: true as const };
      },
    };
    return { calls, files: files as unknown as FileSpaces };
  }

  /** The channel `lab`, persisting its files and its team's space `train`, resumed from `pointer`. */
  function persisted(files: FileSpaces, pointer: ChannelPointer | undefined, increments: boolean) {
    const notices: string[] = [];
    const channel = new PersistedChannel({
      channel: 'lab',
      team: 'trainers',
      assets: ['files'],
      files,
      notice: (text) => notices.push(text),
      state: store,
      logger,
      board: () => {
        throw new Error('the channel persists no board');
      },
      keepsMemoryOnline: () => false,
      pointer,
      stopDeadlines: () => undefined,
      ...(increments ? { increments: true as const } : {}),
      spaces: [TRAIN],
    });
    return { channel, notices };
  }

  const pointerOf = async (): Promise<ChannelPointer | undefined> => await store.readChannelPointer('lab');
  /** The channel's checkpoint asked for, and its generation `n` promoted. */
  async function promoted(channel: PersistedChannel, n: number): Promise<ChannelPointer> {
    channel.request();
    await until(async () => {
      expect((await pointerOf())?.generation).toBe(n);
    });
    return present(await pointerOf(), 'the channel pointer');
  }
  const failures = () =>
    logger.entries.filter((e) => e.level !== 'info').map((e) => ({ level: e.level, event: e.event, fields: e.fields }));
  const saveFailed = (reason: string, error: Error) => ({
    level: 'error',
    event: 'state.save_failed',
    fields: { identity: 'lab', asset: 'files', reason, error },
  });
  const spaceSaveFailed = {
    level: 'error',
    event: 'state.space_save_failed',
    fields: { channel: 'lab', space: 'train', reason: 'timeout', error: CUT },
  };
  const notice = (reason: string) =>
    `⚠ channel lab's state is not being saved (${reason}); what changes in /channel from now on is lost when it stops`;

  it('a space saved whole is carried as stored while no member has made it; once the files are saved in increments it cannot be, and the checkpoint fails write_failed naming it, nothing promoted', async () => {
    const script: Script = {
      spaces: { '(channel)': { 'a.txt': 'aaa' }, train: { 'rows.jsonl': 'row' } },
      made: true,
      mtimeMs: T,
    };
    const { calls, files } = filesOf(script);
    const one = await promoted(persisted(files, undefined, false).channel, 1);
    const dir = store.channelDir('lab');
    const tar = await readFile(join(dir, 'gen-1', 'space.train.tar'));
    expect(one.spaces).toEqual({ train: { files: { bytes: tar.length, files: 1, sha256: sha(tar) } } });
    // Not made in this run: carried, its bytes and record as they were, and nothing of it snapshot.
    script.made = false;
    const from = calls.length;
    const two = await promoted(persisted(files, one, false).channel, 2);
    expect(calls.slice(from)).toEqual([
      ['snapshot', undefined],
      ['privateExists', 'train'],
    ]);
    expect(two.spaces).toEqual(one.spaces);
    expect(await readFile(join(dir, 'gen-2', 'space.train.tar'))).toEqual(tar);
    // The team's allowance came since: the space's whole save cannot be carried into increments without its space.
    const third = persisted(files, two, true);
    third.channel.request();
    await until(() => {
      expect(failures()).toHaveLength(1);
    });
    expect(failures()).toEqual([
      saveFailed(
        'write_failed',
        new Error(
          "space train was saved whole and the channel's files are now saved in increments: it is carried only once its first member makes it",
        ),
      ),
    ]);
    expect(third.notices).toEqual([notice('write_failed')]);
    expect((await pointerOf())?.generation).toBe(2);
  });

  it.each([
    [
      'whole',
      false,
      { snapshot: (space: string | undefined) => (space === 'train' ? 'the holder is gone' : undefined) },
    ],
    [
      'in increments',
      true,
      { listing: (space: string | undefined) => Promise.resolve(space === 'train' ? 'the holder is gone' : undefined) },
    ],
  ])(
    "a space's own failed save, %s, fails the checkpoint copy_failed with its own detail: nothing promoted",
    async (_how, increments, scripted) => {
      const { files } = filesOf({
        spaces: { '(channel)': { 'a.txt': 'aaa' }, train: { 'rows.jsonl': 'row' } },
        made: true,
        mtimeMs: T,
        ...scripted,
      });
      const { channel, notices } = persisted(files, undefined, increments);
      channel.request();
      await until(() => {
        expect(failures()).toHaveLength(1);
      });
      expect(failures()).toEqual([saveFailed('copy_failed', new Error('the holder is gone'))]);
      expect(notices).toEqual([notice('copy_failed')]);
      expect(await pointerOf()).toBeUndefined();
    },
  );

  /**
   * A checkpoint whose channel listing takes the whole 60 s of its copies, so the space's copies begin at their end:
   * their 0 ms timer kills the space's one copy, which copied nothing.
   */
  async function cutCheckpoint(channel: PersistedChannel, script: Script, calls: unknown[][]): Promise<void> {
    script.hangSpaceCopies = true;
    script.listing = async (space) => {
      if (space === undefined) await new Promise((resolve) => setTimeout(resolve, 60_000));
      return undefined;
    };
    const from = calls.length;
    channel.request();
    await until(() => {
      expect(calls.slice(from)).toContainEqual(['saveListing', undefined]);
    });
    await vi.advanceTimersByTimeAsync(60_000);
    await until(() => {
      expect(calls.slice(from)).toContainEqual(['copyForSave', 'train', 'rows.jsonl']);
    });
    await vi.advanceTimersByTimeAsync(1);
  }

  it("a space cut by the copies' end the channel's own work ran to keeps its last save: logged state.space_save_failed by name, its index carried, the channel's files promoted", async () => {
    const script: Script = {
      spaces: { '(channel)': { 'a.txt': 'aaa' }, train: { 'rows.jsonl': 'row' } },
      made: true,
      mtimeMs: T,
    };
    const { calls, files } = filesOf(script);
    const { channel, notices } = persisted(files, undefined, true);
    const one = await promoted(channel, 1);
    const dir = store.channelDir('lab');
    const index = await store.readSpaceIndex(dir, one, 'train');
    // The space's row changes; the channel's file does not.
    script.spaces['train'] = { 'rows.jsonl': 'ROW!' };
    // Faked only now: the first save's promotion, seen on disk, may still be ending, its bound a real timer.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    await cutCheckpoint(channel, script, calls);
    await until(async () => {
      expect((await pointerOf())?.generation).toBe(2);
    });
    const two = present(await pointerOf(), 'the channel pointer');
    expect(two.spaces).toEqual(one.spaces);
    expect(await store.readSpaceIndex(dir, two, 'train')).toEqual(index);
    expect((await store.readFilesIndex(dir, two))?.entries.map((e) => e.path)).toEqual(['a.txt']);
    expect(failures()).toEqual([spaceSaveFailed]);
    expect(notices).toEqual([]);
    // Its next checkpoint, its copies answering, saves the changed row.
    script.hangSpaceCopies = false;
    script.listing = undefined;
    const three = await promoted(channel, 3);
    expect((await store.readSpaceIndex(dir, three, 'train'))?.entries).toEqual([
      { ...present(index?.entries[0], 'the saved row'), generation: 3, size: 4, sha256: sha('ROW!') },
    ]);
  });

  it('a space cut so with no save yet writes nothing of it, and the channel is promoted', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const script: Script = {
      spaces: { '(channel)': { 'a.txt': 'aaa' }, train: { 'rows.jsonl': 'row' } },
      made: true,
      mtimeMs: T,
    };
    const { calls, files } = filesOf(script);
    const { channel } = persisted(files, undefined, true);
    await cutCheckpoint(channel, script, calls);
    await until(async () => {
      expect((await pointerOf())?.generation).toBe(1);
    });
    const one = present(await pointerOf(), 'the channel pointer');
    expect(one.spaces).toBeUndefined();
    expect((await readdir(join(store.channelDir('lab'), 'gen-1'))).sort(byCodeUnit)).toEqual([
      'files-delta.tar',
      'files-index.json',
      'files-returned.json',
      'files-table.json',
    ]);
    expect(failures()).toEqual([spaceSaveFailed]);
  });

  it('a space cut so whose last save is whole, which increments cannot carry, fails the checkpoint timeout: nothing promoted', async () => {
    const script: Script = {
      spaces: { '(channel)': { 'a.txt': 'aaa' }, train: { 'rows.jsonl': 'row' } },
      made: true,
      mtimeMs: T,
    };
    const { calls, files } = filesOf(script);
    const one = await promoted(persisted(files, undefined, false).channel, 1);
    const { channel, notices } = persisted(files, one, true);
    // Faked only now: the first save's promotion, seen on disk, may still be ending, its bound a real timer.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    await cutCheckpoint(channel, script, calls);
    await until(() => {
      expect(failures()).toHaveLength(2);
    });
    expect(failures()).toEqual([spaceSaveFailed, saveFailed('timeout', CUT)]);
    expect(notices).toEqual([notice('timeout')]);
    expect((await pointerOf())?.generation).toBe(1);
  });

  it("spaceRestored waits for the checkpoint running, then re-times the space's index from its listing, so the next checkpoint copies nothing of it", async () => {
    const script: Script = {
      spaces: { '(channel)': { 'a.txt': 'aaa' }, train: { 'rows.jsonl': 'row' } },
      made: true,
      mtimeMs: T,
    };
    const { calls, files } = filesOf(script);
    const one = await promoted(persisted(files, undefined, true).channel, 1);
    const { channel } = persisted(files, one, true);
    let release!: () => void;
    const held = new Promise<undefined>((resolve) => {
      release = () => {
        resolve(undefined);
      };
    });
    script.listing = (space) => (space === undefined ? held : Promise.resolve(undefined));
    const from = calls.length;
    channel.request();
    await until(() => {
      expect(calls.slice(from)).toEqual([['saveListing', undefined]]);
    });
    let restored = false;
    const restoring = (async () => {
      await channel.spaceRestored('train');
      restored = true;
    })();
    await new Promise((resolve) => setImmediate(resolve));
    expect([restored, calls.slice(from)]).toEqual([false, [['saveListing', undefined]]]);
    script.listing = undefined;
    release();
    await restoring;
    // The checkpoint first, nothing changed; then the space's listing for its re-timing.
    expect(calls.slice(from)).toEqual([
      ['saveListing', undefined],
      ['privateExists', 'train'],
      ['saveListing', 'train'],
      ['saveListing', 'train'],
    ]);
    expect((await pointerOf())?.generation).toBe(2);
    // Restored: every file's mtime is the restore's, not the saved one. Re-timed, the space's row is not copied; the
    // channel's file, not re-timed here, is.
    script.mtimeMs = T + 5_000;
    await channel.spaceRestored('train');
    const next = calls.length;
    await promoted(channel, 3);
    expect(calls.slice(next)).toEqual([
      ['saveListing', undefined],
      ['copyForSave', undefined, 'a.txt'],
      ['privateExists', 'train'],
      ['saveListing', 'train'],
    ]);
    expect(failures()).toEqual([]);
  });

  it("spaceRestored's failed listing is logged state.save_failed naming the space and keeps the index as saved; files saved whole re-time nothing", async () => {
    const script: Script = {
      spaces: { '(channel)': { 'a.txt': 'aaa' }, train: { 'rows.jsonl': 'row' } },
      made: true,
      mtimeMs: T,
    };
    const { calls, files } = filesOf(script);
    const one = await promoted(persisted(files, undefined, true).channel, 1);
    script.mtimeMs = T + 5_000;
    script.listing = (space) => Promise.resolve(space === 'train' ? 'the holder is gone' : undefined);
    const { channel } = persisted(files, one, true);
    await channel.spaceRestored('train');
    expect(failures()).toEqual([
      {
        level: 'error',
        event: 'state.save_failed',
        fields: {
          identity: 'lab',
          asset: 'files',
          space: 'train',
          reason: 'copy_failed',
          error: new Error('the holder is gone'),
        },
      },
    ]);
    // Kept as saved: the next checkpoint copies the space's row again.
    script.listing = undefined;
    const from = calls.length;
    await promoted(channel, 2);
    expect(calls.slice(from).filter((c) => c[0] === 'copyForSave')).toEqual([
      ['copyForSave', undefined, 'a.txt'],
      ['copyForSave', 'train', 'rows.jsonl'],
    ]);
    // Saved whole: nothing to re-time, and nothing listed.
    const whole = calls.length;
    await persisted(files, one, false).channel.spaceRestored('train');
    expect(calls.slice(whole)).toEqual([]);
  });
});
