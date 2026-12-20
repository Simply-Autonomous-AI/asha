// The channel file spaces (docs/plans/archive/agent-files.md R3a, R6, R10–R15; A3, A4, A5, A6, A8, A12), against a fake
// Docker that keeps each volume's entries and applies the tars it is given (tests/helpers/daemon-fakes.ts), and an
// injected clock (vitest's fake timers) for every bound.

import { createHash } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ChannelFileSpaces,
  DRAIN_MAX_BYTES,
  DOWNLOAD_BOUND_CAP_MS,
  downloadBoundMs,
  FileSpaceRemoveFailed,
  FileSpaceUnavailable,
  SPACE_LOCK_WAIT_MS,
  SpaceBusy,
  measureCalls,
  RETURN_LOCK_WAIT_MS,
  spaceFillLongestMs,
  spaceLockWaitMs,
  SpaceHoldsFiles,
  SpaceNotMade,
  UPLOAD_DISK_HEADROOM_BYTES,
  UPLOAD_LOCK_WAIT_MS,
  WRITE_BACK_FINISH_MS,
  drainBounds,
  uploadCopyMs,
  type DownloadSink,
  type DrainOutcome,
  type SnapshotPlan,
  type SpaceFill,
  type UploadResult,
} from '../../src/daemon/files/index.js';
import { TarParser, padOf, tarDirectory, tarEntryHeader, tarFile, type TarHeader } from '../../src/daemon/state/tar.js';
import type { DockerOutcome, ListSpaceRun } from '../../src/daemon/container-runtime/index.js';
import { present } from '../../src/shared/assert-present.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { FakeRuntime, applyTar, type FakeEntry, type FakeVolume } from '../helpers/daemon-fakes.js';
import { RecordingLogger } from '../helpers/fakes.js';
import {
  DEFAULT_CHANNEL_BOUNDS,
  RESTORE_ARCHIVE_BYTES,
  RETURNED_MAX_RECORDS,
  sizedFigures,
} from '../../src/shared/allowance.js';
import { FILM_ALLOWANCE, ONE_MINUTE_UNITS } from '../helpers/allowance.js';

const HOME = 'abcd1234';
const RUN = '0123abcd';
const VOLUME = `asha-${HOME}-${RUN}-lab`;
const HOLDER = `${VOLUME}-files`;
const IMAGE = `asha-image-x:${'a'.repeat(64)}`;
/** The fixed clock's time, as every file-table record holds it. */
const TIME = '2026-09-30T12:00:00.000Z';
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

/** randomFrom's count `n` once its given draws are spent: `bytes` bytes of hex. */
const draw = (n: number, bytes: number): string => n.toString(16).padStart(bytes * 2, '0');

/** Random hex drawn in order from `draws`, then counting up: a test can make the first folder drawn a taken one. */
function randomFrom(draws: string[]) {
  let n = 0;
  return (bytes: number): string => draws.shift() ?? draw(n++, bytes);
}

/**
 * The first upload's folder and id on a ready() space: randomFrom's counts 1 and 2, the space's label having drawn 0
 * (create()'s first draw).
 */
const FIRST_FOLDER = 'upload-0000000000000001';
const FIRST_ID = '00000000000000000000000000000002';

/**
 * A measurement of the ready() space (docs/plans/archive/film-crew.md R32b): one page of its listing — a root one-shot on its
 * volume that reads metadata only — and never a copy of /channel.
 */
const MEASURE = `listSpace ${VOLUME} "" 10000`;

/**
 * One page of a listing as LIST_SPACE_SCRIPT prints it (R32b): each of `lines` — an entry's
 * `<type> <size> <mtimeMs> <name>` — then nothing vanished, nothing unnamed, a disk's free bytes and size, and `end`,
 * every line ended by a NUL.
 */
/** The free bytes of asha's VM disk a faked listing reports: 100 GB, past any upload's headroom here. */
const FREE = 100_000_000_000;
const page = (...lines: string[]): string =>
  [...lines, 'vanished 0', 'unnamed 0 0', `free ${String(FREE)} ${String(FREE * 2)}`, 'end']
    .map((line) => `${line}\0`)
    .join('');

/** How a listing's one-shot ended, scripted: exit 0 with an empty standard output and standard error unless given. */
const listed = (run: { code?: number; stdout?: string; stderr?: string }): ListSpaceRun => ({
  kind: 'exited',
  code: run.code ?? 0,
  stdout: run.stdout ?? '',
  overflow: false,
  stderr: run.stderr ?? '',
});

/** A ready() space's own record, the first in its log. */
const CREATED = { level: 'info', event: 'files.space_created', fields: { channel: 'lab', volume: VOLUME } };

/** The drain that every refusal met after the body began to be read carries (docs/plans/archive/portal.md R8b). */
const DRAIN = expect.any(Function) as (closed: Promise<void>) => Promise<DrainOutcome>;

/** The no_space refusal's detail, for an upload to a channel with no space in this daemon run. */
const NO_SPACE = 'channel lab has no file space in this daemon run: make it ready first (POST /v1/channel/space)';

/** An upload's files.refused record on channel lab: never a user; `name` null when the refusal names no file. */
const refusedRecord = (reason: string, detail: string, name: string | null = null) => ({
  level: 'error',
  event: 'files.refused',
  fields: { channel: 'lab', reason, name, error: new Error(detail) },
});

/** An accepted upload's docker calls on a ready() space: its measurement, then its one copy, which exits 0 (R3a). */
const UPLOAD_CALLS = [
  MEASURE,
  `copyIn ${HOLDER}`,
  `copyIn ${HOLDER} input ended, end blocks present`,
  `copyIn ${HOLDER} exit 0`,
];

/** A ready() space's creation calls, for channel `channel` (R10): the volume, its label, the holder, the root, its owner. */
const creationCalls = (channel: string) => {
  const volume = `asha-${HOME}-${RUN}-${channel}`;
  return [
    `createVolume ${volume}`,
    `volumeLabel ${volume} asha.space`,
    `createHolder ${volume}-files ${IMAGE} ${volume}`,
    `copyIn ${volume}-files`,
    `copyIn ${volume}-files input ended, end blocks present`,
    `copyIn ${volume}-files exit 0`,
    `copyOut ${volume}-files /channel`,
  ];
};

/**
 * An accepted upload's whole answer: its folder and its id randomFrom's counts `folder` and `id`, each file by its
 * final name, at `/channel/upload-<16 hex>/<name>` (R3a).
 */
function accepted(folder: number, id: number, files: readonly (readonly [string, Buffer])[]): UploadResult {
  return {
    ok: true,
    answer: {
      upload: draw(id, 16),
      files: files.map(([name, content]) => ({
        name,
        path: `/channel/upload-${draw(folder, 8)}/${name}`,
        size: content.length,
        sha256: sha(content),
      })),
    },
  };
}

async function setup(options: { draws?: string[] } = {}) {
  await Promise.resolve();
  const runtime = new FakeRuntime();
  const logger = new RecordingLogger();
  const spaces = new ChannelFileSpaces({
    runtime,
    logger,
    homeId: HOME,
    runId: RUN,
    randomHex: randomFrom(options.draws ?? []),
    clock: () => new Date('2026-09-30T12:00:00.000Z'),
    ownSecrets: () => [],
  });
  return { runtime, logger, spaces };
}

/** One upload of `a.txt`, a byte, by alice to channel lab. */
function uploadOne(spaces: ChannelFileSpaces) {
  return spaces.upload({
    channel: 'lab',
    user: 'alice',
    body: body([{ name: 'a.txt', content: Buffer.from('a') }]).iterable,
  });
}

async function ready(options: { draws?: string[] } = {}) {
  const t = await setup(options);
  await t.spaces.ensure('lab', IMAGE);
  t.runtime.calls.length = 0;
  t.runtime.copyIns.length = 0;
  return t;
}

/** An upload's body: the manifest line, then the files' bytes, in chunks; `cut` bytes of the files left off the end. */
function body(
  files: { name: string; content: Buffer; size?: number; sha256?: string }[],
  options: { cut?: number; extra?: Buffer; manifest?: string } = {},
) {
  const manifest =
    options.manifest ??
    JSON.stringify(
      files.map((f) => ({ name: f.name, size: f.size ?? f.content.length, sha256: f.sha256 ?? sha(f.content) })),
    );
  let data = Buffer.concat([...files.map((f) => f.content), options.extra ?? Buffer.alloc(0)]);
  if (options.cut !== undefined) data = data.subarray(0, data.length - options.cut);
  const all = Buffer.concat([Buffer.from(`${manifest}\n`), data]);
  const reads = { count: 0 };
  return {
    reads,
    iterable: {
      async *[Symbol.asyncIterator]() {
        await Promise.resolve();
        for (let i = 0; i < all.length; i += 1000) {
          reads.count += 1;
          yield all.subarray(i, i + 1000);
        }
      },
    } as AsyncIterable<Uint8Array>,
  };
}

/** A body that sends its manifest and `first` bytes, then nothing more (a stalled client). */
function stalledBody(manifest: string, first: Buffer): AsyncIterable<Uint8Array> {
  return {
    async *[Symbol.asyncIterator]() {
      yield Buffer.concat([Buffer.from(`${manifest}\n`), first]);
      await new Promise(() => undefined);
    },
  };
}

/** A body that sends exactly these chunks, then ends. */
function sends(...parts: (string | Buffer)[]): AsyncIterable<Uint8Array> {
  return {
    async *[Symbol.asyncIterator]() {
      await Promise.resolve();
      for (const part of parts) yield typeof part === 'string' ? Buffer.from(part, 'utf8') : part;
    },
  };
}

/** A refused upload's drain, which every refusal met after the body began to be read carries (docs/plans/archive/portal.md R8b). */
function drainOf(result: UploadResult): (closed: Promise<void>) => Promise<DrainOutcome> {
  if (result.ok || result.drain === undefined) throw new Error(`no drain: ${JSON.stringify(result)}`);
  return result.drain;
}

/** A promise's outcome, read once the fake clock has run: whether it settled, and with what. */
function watch<T>(promise: Promise<T>): { settled: boolean; value?: T; error?: unknown } {
  const state: { settled: boolean; value?: T; error?: unknown } = { settled: false };
  void promise.then(
    (value) => {
      state.settled = true;
      state.value = value;
    },
    (error: unknown) => {
      state.settled = true;
      state.error = error;
    },
  );
  return state;
}

/** A docker call that runs `ms` of the fake clock, or is killed — rejecting with its reason — once `signal` aborts. */
const takes = (ms: number, signal?: AbortSignal) =>
  new Promise<undefined>((resolve, reject) => {
    const timer = setTimeout(() => {
      resolve(undefined);
    }, ms);
    if (signal?.aborted === true) reject(signal.reason as Error);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(signal.reason as Error);
      },
      { once: true },
    );
  });

/** A docker call that never answers: only `signal` aborting ends it, rejecting with its reason. */
const hangs = (signal?: AbortSignal) =>
  new Promise<never>((_resolve, reject) => {
    if (signal?.aborted === true) reject(signal.reason as Error);
    signal?.addEventListener(
      'abort',
      () => {
        reject(signal.reason as Error);
      },
      { once: true },
    );
  });

/** One call a download made on its sink, in order: `begin` with its file, or `write` with its chunk's length. */
type SinkCall = readonly ['begin', { readonly name: string; readonly size: number }] | readonly ['write', number];

/** A download's sink that records every call on it in order, and the bytes written. */
function recordingSink(): { sink: DownloadSink; calls: SinkCall[]; bytes: Buffer[] } {
  const calls: SinkCall[] = [];
  const bytes: Buffer[] = [];
  const sink: DownloadSink = {
    begin: (file) => {
      calls.push(['begin', { name: file.name, size: file.size }]);
    },
    write: (chunk) => {
      calls.push(['write', chunk.length]);
      bytes.push(Buffer.from(chunk));
      return Promise.resolve();
    },
  };
  return { sink, calls, bytes };
}

/** The entries of a tar the fake was given: name, type, owner, mode, size. */
function tarEntries(bytes: Buffer): { name: string; type: string; owner: string; mode: string; size: number }[] {
  const out: { name: string; type: string; owner: string; mode: string; size: number }[] = [];
  for (let at = 0; at + 512 <= bytes.length;) {
    const h = bytes.subarray(at, at + 512);
    if (h.every((b) => b === 0)) break;
    const field = (o: number, l: number) => {
      const s = h.subarray(o, o + l).toString('utf8');
      const nul = s.indexOf('\0');
      return nul === -1 ? s : s.slice(0, nul);
    };
    const oct = (o: number, l: number) => parseInt(field(o, l).trim() || '0', 8);
    const size = oct(124, 12);
    out.push({
      name: field(0, 100),
      type: field(156, 1),
      owner: `${String(oct(108, 8))}:${String(oct(116, 8))}`,
      mode: oct(100, 8).toString(8),
      size,
    });
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}

const file = (content: string | Buffer, owner = '1000:1000'): FakeEntry => ({
  type: 'file',
  // Narrowed per branch, not Buffer.from(content) directly: newer @types/node's generic Buffer<T> overloads no
  // longer resolve across a string | Buffer union in one call. The explicit 'utf8' is Buffer.from(string)'s own
  // default, named only so the two branches aren't identical text.
  content: typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content),
  owner,
  mode: 0o644,
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('creating a space (R10, A3)', () => {
  it('runs the volume, its label read-back, the holder, the root tar and the owner read-back, in that order, logging files.space_created; a second ensure, and two at once, create nothing more', async () => {
    const { runtime, spaces, logger } = await setup({ draws: ['5'.repeat(32)] });
    expect(await spaces.ensure('lab', IMAGE)).toBe(VOLUME);
    expect(runtime.calls).toEqual([
      `createVolume ${VOLUME}`,
      `volumeLabel ${VOLUME} asha.space`,
      `createHolder ${HOLDER} ${IMAGE} ${VOLUME}`,
      `copyIn ${HOLDER}`,
      `copyIn ${HOLDER} input ended, end blocks present`,
      `copyIn ${HOLDER} exit 0`,
      `copyOut ${HOLDER} /channel`,
    ]);
    expect(present(runtime.volumes.get(VOLUME), 'the lab volume').labels).toEqual({
      'asha.home': HOME,
      'asha.space': '5'.repeat(32),
    });
    expect(runtime.holders.get(HOLDER)).toEqual({
      name: HOLDER,
      image: IMAGE,
      volume: VOLUME,
      labels: { 'asha.home': HOME, 'asha.space': '5'.repeat(32) },
    });
    // The root's tar: the one `channel/` directory, 1000:1000, 0755.
    expect(tarEntries(present(runtime.copyIns[0], 'the first copyIn').bytes)).toEqual([
      { name: 'channel/', type: '5', owner: '1000:1000', mode: '755', size: 0 },
    ]);
    expect(present(runtime.volumes.get(VOLUME), 'the lab volume').rootOwner).toBe('1000:1000');
    expect(logger.entries).toEqual([
      { level: 'info', event: 'files.space_created', fields: { channel: 'lab', volume: VOLUME } },
    ]);
    // A second ensure, and a concurrent one, create nothing more. (No other holder can take the lock of a space not
    // yet made; a creation's wait for it is the lock-wait test of 'failures that leave nothing behind'.)
    runtime.calls.length = 0;
    await Promise.all([spaces.ensure('lab', IMAGE), spaces.ensure('lab', IMAGE)]);
    expect([runtime.calls, logger.entries.length]).toEqual([[], 1]);
  });

  it('a root read back as 0:0 removes the holder and the volume, logs files.space_create_failed and fails naming the space', async () => {
    const { runtime, spaces, logger } = await setup();
    // docker cp exits 0 but leaves the root root's: the read-back must refuse it.
    runtime.onCopyIn = () => Promise.resolve({ kind: 'exited', code: 0, stderr: '' });
    const error = await spaces.ensure('lab', IMAGE).catch((e: unknown) => e);
    const owner = new FileSpaceUnavailable(
      'lab',
      'owner',
      "the space's root is owned 0:0, not 1000:1000: no agent could write it",
    );
    expect(error).toStrictEqual(owner);
    expect(runtime.calls).toEqual([
      `createVolume ${VOLUME}`,
      `volumeLabel ${VOLUME} asha.space`,
      `createHolder ${HOLDER} ${IMAGE} ${VOLUME}`,
      `copyIn ${HOLDER}`,
      `copyIn ${HOLDER} input ended, end blocks present`,
      `copyIn ${HOLDER} exit 0`,
      `copyOut ${HOLDER} /channel`,
      `removeContainer ${HOLDER}`,
      `removeVolume ${VOLUME}`,
    ]);
    expect([runtime.volumes.size, runtime.holders.size]).toEqual([0, 0]);
    expect(logger.entries).toEqual([
      {
        level: 'error',
        event: 'files.space_create_failed',
        fields: { channel: 'lab', volume: VOLUME, step: 'owner', error: owner, cleanup: [] },
      },
    ]);
    expect(spaces.exists('lab')).toBe(false);
  });

  it.each([
    [
      'fails',
      (runtime: FakeRuntime): void => {
        runtime.onCopy = () =>
          Promise.resolve({ ok: false, detail: 'docker cp exited 1: Error response from daemon: boom' });
      },
      'reading the root back failed: docker cp exited 1: Error response from daemon: boom',
    ],
    [
      'gives less than a tar header',
      (runtime: FakeRuntime): void => {
        runtime.copyOut = async (name, path, onChunk) => {
          runtime.calls.push(`copyOut ${name} ${path}`);
          await onChunk(Buffer.alloc(100));
          return { ok: true };
        };
      },
      'reading the root back gave no tar header',
    ],
  ])(
    'a root read-back (R10 step 4) that %s removes the holder and the volume, logs files.space_create_failed step owner, and fails with its error as the cause',
    async (_label, script, detail) => {
      const { runtime, spaces, logger } = await setup();
      script(runtime);
      const error = await spaces.ensure('lab', IMAGE).catch((e: unknown) => e);
      expect(error).toStrictEqual(new FileSpaceUnavailable('lab', 'owner', detail, { cause: new Error(detail) }));
      expect(runtime.calls).toEqual([
        `createVolume ${VOLUME}`,
        `volumeLabel ${VOLUME} asha.space`,
        `createHolder ${HOLDER} ${IMAGE} ${VOLUME}`,
        `copyIn ${HOLDER}`,
        `copyIn ${HOLDER} input ended, end blocks present`,
        `copyIn ${HOLDER} exit 0`,
        `copyOut ${HOLDER} /channel`,
        `removeContainer ${HOLDER}`,
        `removeVolume ${VOLUME}`,
      ]);
      expect(logger.entries).toEqual([
        {
          level: 'error',
          event: 'files.space_create_failed',
          fields: { channel: 'lab', volume: VOLUME, step: 'owner', error: new Error(detail), cleanup: [] },
        },
      ]);
      expect([spaces.exists('lab'), runtime.volumes.size, runtime.holders.size]).toEqual([false, 0, 0]);
    },
  );

  it('a volume whose asha.space label reads back other than the value drawn fails with step volume_taken, makes no holder and removes no volume', async () => {
    const { runtime, spaces, logger } = await setup({ draws: ['1'.repeat(32)] });
    const old = {
      labels: { 'asha.home': 'ffff0000', 'asha.space': '9'.repeat(32) },
      rootOwner: '1000:1000',
      entries: new Map([['old.txt', file("a crashed run's attachment")]]),
    };
    runtime.volumes.set(VOLUME, old);
    const error = await spaces.ensure('lab', IMAGE).catch((e: unknown) => e);
    const taken = new FileSpaceUnavailable(
      'lab',
      'volume_taken',
      `volume ${VOLUME} already existed (its asha.space label is not the one this creation drew); it is left for the reclaim`,
    );
    expect(error).toStrictEqual(taken);
    expect(runtime.calls).toEqual([`createVolume ${VOLUME}`, `volumeLabel ${VOLUME} asha.space`]);
    expect([...runtime.volumes]).toEqual([[VOLUME, old]]);
    expect(logger.entries).toEqual([
      {
        level: 'error',
        event: 'files.space_create_failed',
        fields: { channel: 'lab', volume: VOLUME, step: 'volume_taken', error: taken, cleanup: [] },
      },
    ]);
  });

  it('any other failed step removes what was made and logs files.space_create_failed with the docker error', async () => {
    const { runtime, spaces, logger } = await setup();
    const unable = new Error('docker create asha-…-files failed:\nUnable to find image');
    runtime.failSpace.holder = unable;
    const error = await spaces.ensure('lab', IMAGE).catch((e: unknown) => e);
    expect(error).toStrictEqual(
      new FileSpaceUnavailable('lab', 'holder', 'docker create asha-…-files failed:\nUnable to find image', {
        cause: unable,
      }),
    );
    expect((error as Error).cause).toBe(unable);
    // The volume was made, the holder was not: only the volume is removed.
    expect(runtime.calls).toEqual([
      `createVolume ${VOLUME}`,
      `volumeLabel ${VOLUME} asha.space`,
      `createHolder ${HOLDER} ${IMAGE} ${VOLUME}`,
      `removeVolume ${VOLUME}`,
    ]);
    expect([runtime.volumes.size, runtime.holders.size, spaces.exists('lab')]).toEqual([0, 0, false]);
    expect(logger.entries).toEqual([
      {
        level: 'error',
        event: 'files.space_create_failed',
        fields: { channel: 'lab', volume: VOLUME, step: 'holder', error: unable, cleanup: [] },
      },
    ]);
    expect(present(logger.entries[0], 'the failure record').fields['error']).toBe(unable);
  });

  it.each([
    [
      'passes its bound',
      { kind: 'timeout' } satisfies DockerOutcome,
      'timeout',
      'docker cp did not finish within its bound',
    ],
    [
      'exits 1',
      { kind: 'exited', code: 1, stderr: 'Error: no space left on device' } satisfies DockerOutcome,
      '1',
      'docker cp exited 1: Error: no space left on device',
    ],
  ])(
    'a root tar whose copy %s removes the holder and the volume, logs files.space_create_failed step root, and fails naming the step',
    async (_label, outcome, exit, detail) => {
      const { runtime, spaces, logger } = await setup();
      runtime.onCopyIn = () => Promise.resolve(outcome);
      const error = await spaces.ensure('lab', IMAGE).catch((e: unknown) => e);
      expect(error).toStrictEqual(new FileSpaceUnavailable('lab', 'root', detail));
      expect(runtime.calls).toEqual([
        `createVolume ${VOLUME}`,
        `volumeLabel ${VOLUME} asha.space`,
        `createHolder ${HOLDER} ${IMAGE} ${VOLUME}`,
        `copyIn ${HOLDER}`,
        `copyIn ${HOLDER} input ended, end blocks present`,
        `copyIn ${HOLDER} exit ${exit}`,
        `removeContainer ${HOLDER}`,
        `removeVolume ${VOLUME}`,
      ]);
      expect(
        logger.entries.map((e) => [e.level, e.event, { ...e.fields, error: (e.fields['error'] as Error).message }]),
      ).toEqual([
        [
          'error',
          'files.space_create_failed',
          {
            channel: 'lab',
            volume: VOLUME,
            step: 'root',
            error: `the file space of channel lab could not be created (root): ${detail}`,
            cleanup: [],
          },
        ],
      ]);
      expect([spaces.exists('lab'), spaces.volumeOf('lab'), runtime.volumes.size, runtime.holders.size]).toEqual([
        false,
        undefined,
        0,
        0,
      ]);
    },
  );

  it('a failed creation whose removals of the holder and of the volume fail too names both in its cleanup, and still fails with its own step’s error', async () => {
    const { runtime, spaces, logger } = await setup();
    runtime.onCopyIn = () => Promise.resolve({ kind: 'exited', code: 1, stderr: 'Error: no space left on device' });
    runtime.removeContainer = (name) => {
      runtime.calls.push(`removeContainer ${name}`);
      return Promise.reject(new Error(`docker rm ${name} failed: the daemon is busy`));
    };
    runtime.removeVolume = (name) => {
      runtime.calls.push(`removeVolume ${name}`);
      return Promise.reject(new Error(`docker volume rm ${name} failed: volume is in use`));
    };
    const error = await spaces.ensure('lab', IMAGE).catch((e: unknown) => e);
    const root = new FileSpaceUnavailable('lab', 'root', 'docker cp exited 1: Error: no space left on device');
    expect(error).toStrictEqual(root);
    // The holder's removal failing still removes the volume.
    expect(runtime.calls).toEqual([
      `createVolume ${VOLUME}`,
      `volumeLabel ${VOLUME} asha.space`,
      `createHolder ${HOLDER} ${IMAGE} ${VOLUME}`,
      `copyIn ${HOLDER}`,
      `copyIn ${HOLDER} input ended, end blocks present`,
      `copyIn ${HOLDER} exit 1`,
      `removeContainer ${HOLDER}`,
      `removeVolume ${VOLUME}`,
    ]);
    expect(logger.entries).toEqual([
      {
        level: 'error',
        event: 'files.space_create_failed',
        fields: {
          channel: 'lab',
          volume: VOLUME,
          step: 'root',
          error: root,
          cleanup: [
            `holder: docker rm ${HOLDER} failed: the daemon is busy`,
            `volume: docker volume rm ${VOLUME} failed: volume is in use`,
          ],
        },
      },
    ]);
    // What could not be removed is left for the reclaim; the space is not made.
    expect([spaces.exists('lab'), runtime.volumes.has(VOLUME), runtime.holders.has(HOLDER)]).toEqual([
      false,
      true,
      true,
    ]);
  });

  it('refuses a channel name that NAME_PATTERN does not match before any docker call, logging nothing', async () => {
    const { runtime, spaces, logger } = await setup();
    await expect(spaces.ensure('Bad Name', IMAGE)).rejects.toStrictEqual(
      new Error('ensure: "Bad Name" is not a channel name'),
    );
    expect([runtime.calls, logger.entries, spaces.exists('Bad Name')]).toEqual([[], [], false]);
  });

  it('refuses a home id or a run id that is not 8 hex characters; volumeOf names a space’s volume, and none for a channel without one', async () => {
    const { runtime, spaces } = await ready();
    const make = (homeId: string, runId: string) => () =>
      new ChannelFileSpaces({
        runtime,
        logger: new RecordingLogger(),
        homeId,
        runId,
        clock: () => new Date(0),
        ownSecrets: () => [],
      });
    expect(make('ABCD1234', RUN)).toThrow(new Error('homeId must be 8 hex characters, not "ABCD1234"'));
    expect(make(HOME, 'x; rm -rf /')).toThrow(new Error('runId must be 8 hex characters, not "x; rm -rf /"'));
    expect([spaces.volumeOf('lab'), spaces.volumeOf('other')]).toEqual([VOLUME, undefined]);
  });
});

describe("a team's private space (docs/plans/archive/model-training-team.md R29)", () => {
  const TRAIN = `${VOLUME}.train`;
  const TRAIN_BOUNDS = { name: 'train', bytes: 4_294_967_296, entries: 10_000 };

  it('makes its volume as a channel space is made, labelled with the home and the channel, owned 1000:1000; a second ensure, and two at once, make nothing more', async () => {
    const t = await ready({ draws: ['5'.repeat(32), '6'.repeat(32)] });
    expect(await t.spaces.ensurePrivate('lab', TRAIN_BOUNDS, IMAGE)).toBe(TRAIN);
    expect(t.runtime.calls).toEqual([
      `createVolume ${TRAIN}`,
      `volumeLabel ${TRAIN} asha.space`,
      `createHolder ${TRAIN}-files ${IMAGE} ${TRAIN}`,
      `copyIn ${TRAIN}-files`,
      `copyIn ${TRAIN}-files input ended, end blocks present`,
      `copyIn ${TRAIN}-files exit 0`,
      `copyOut ${TRAIN}-files /channel`,
    ]);
    const labels = { 'asha.home': HOME, 'asha.space': '6'.repeat(32), 'asha.channel': 'lab' };
    expect(present(t.runtime.volumes.get(TRAIN), 'the train volume').labels).toEqual(labels);
    expect(present(t.runtime.holders.get(`${TRAIN}-files`), 'its holder').labels).toEqual(labels);
    expect(present(t.runtime.volumes.get(TRAIN), 'the train volume').rootOwner).toBe('1000:1000');
    expect(t.logger.entries).toEqual([
      CREATED,
      { level: 'info', event: 'files.space_created', fields: { channel: 'lab', space: 'train', volume: TRAIN } },
    ]);
    expect(t.spaces.privateBounds('lab', 'train')).toEqual({ bytes: 4_294_967_296, entries: 10_000 });
    t.runtime.calls.length = 0;
    expect(
      await Promise.all([
        t.spaces.ensurePrivate('lab', TRAIN_BOUNDS, IMAGE),
        t.spaces.ensurePrivate('lab', TRAIN_BOUNDS, IMAGE),
      ]),
    ).toEqual([TRAIN, TRAIN]);
    expect([t.runtime.calls, t.logger.entries.length]).toEqual([[], 2]);
  });

  it('a root read back as 0:0 removes its holder and volume, logs files.space_create_failed naming the space, and fails; the channel space is kept', async () => {
    const t = await ready();
    t.runtime.onCopyIn = () => Promise.resolve({ kind: 'exited', code: 0, stderr: '' });
    const error = await t.spaces.ensurePrivate('lab', TRAIN_BOUNDS, IMAGE).catch((e: unknown) => e);
    expect(error).toStrictEqual(
      new FileSpaceUnavailable('lab', 'owner', "the space's root is owned 0:0, not 1000:1000: no agent could write it"),
    );
    expect(t.runtime.calls.slice(-2)).toEqual([`removeContainer ${TRAIN}-files`, `removeVolume ${TRAIN}`]);
    expect([[...t.runtime.volumes.keys()], [...t.runtime.holders.keys()]]).toEqual([[VOLUME], [HOLDER]]);
    expect(t.logger.entries.at(-1)).toEqual({
      level: 'error',
      event: 'files.space_create_failed',
      fields: { channel: 'lab', space: 'train', volume: TRAIN, step: 'owner', error, cleanup: [] },
    });
    expect(t.spaces.privateBounds('lab', 'train')).toBeUndefined();
  });

  it('refuses a name its team could not declare, and a channel with no space, before any docker call', async () => {
    const t = await ready();
    await expect(t.spaces.ensurePrivate('lab', { ...TRAIN_BOUNDS, name: 'Train' }, IMAGE)).rejects.toThrow(
      'ensurePrivate: "Train" is not a space name',
    );
    await expect(t.spaces.ensurePrivate('other', TRAIN_BOUNDS, IMAGE)).rejects.toThrow(
      'ensurePrivate: channel other has no space: its own space is made first',
    );
    expect(t.runtime.calls).toEqual([]);
  });

  it("is removed with the channel's space, after it, holder then volume, each logged files.space_removed", async () => {
    const t = await ready();
    await t.spaces.ensurePrivate('lab', TRAIN_BOUNDS, IMAGE);
    await t.spaces.ensurePrivate('lab', { name: 'eval', bytes: 1, entries: 1 }, IMAGE);
    t.runtime.calls.length = 0;
    await t.spaces.remove('lab');
    expect(t.runtime.calls).toEqual([
      `removeContainer ${HOLDER}`,
      `removeVolume ${VOLUME}`,
      `removeContainer ${TRAIN}-files`,
      `removeVolume ${TRAIN}`,
      `removeContainer ${VOLUME}.eval-files`,
      `removeVolume ${VOLUME}.eval`,
    ]);
    expect([t.runtime.volumes.size, t.runtime.holders.size, t.spaces.privateBounds('lab', 'train')]).toEqual([
      0,
      0,
      undefined,
    ]);
    expect(t.logger.entries.slice(-3)).toEqual([
      { level: 'info', event: 'files.space_removed', fields: { channel: 'lab', volume: VOLUME } },
      { level: 'info', event: 'files.space_removed', fields: { channel: 'lab', space: 'train', volume: TRAIN } },
      {
        level: 'info',
        event: 'files.space_removed',
        fields: { channel: 'lab', space: 'eval', volume: `${VOLUME}.eval` },
      },
    ]);
  });
});

describe("a team space saved and restored with the channel's files (model-training-team R29)", () => {
  const TRAIN = `${VOLUME}.train`;
  const TRAIN_HOLDER = `${TRAIN}-files`;
  const TRAIN_SPEC = { name: 'train', bytes: 4_294_967_296, entries: 10_000 };
  const live = () => new AbortController().signal;
  /** Each chunk of a copy kept, every one asked for. */
  const into =
    (chunks: Buffer[]) =>
    async (chunk: Buffer): Promise<'more'> => {
      await Promise.resolve();
      chunks.push(chunk);
      return 'more';
    };
  const saved = (): SpaceFill => ({
    archive: async function* () {
      await Promise.resolve();
      yield Buffer.concat([
        tarDirectory('channel/', 1),
        tarFile('channel/rows.jsonl', Buffer.from('row\n'), 1),
        Buffer.alloc(1024),
      ]);
    },
    table: [],
    // A saved index's bounds: the space keeps team.json's.
    bounds: { bytes: 7, entries: 2, returned: 1_000, fileBytes: 25_000_000, returnMs: 20_000 },
  });

  it("is made from its saved files, its bounds still team.json's, and nothing of them reaches the channel's space", async () => {
    const t = await ready();
    t.runtime.calls.length = 0;
    expect(t.spaces.privateExists('lab', 'train')).toBe(false);
    expect(await t.spaces.ensurePrivate('lab', TRAIN_SPEC, IMAGE, saved())).toBe(TRAIN);
    expect(t.spaces.privateExists('lab', 'train')).toBe(true);
    expect(t.spaces.privateExists('lab', 'eval')).toBe(false);
    expect(t.runtime.calls).toEqual([
      `createVolume ${TRAIN}`,
      `volumeLabel ${TRAIN} asha.space`,
      `createHolder ${TRAIN_HOLDER} ${IMAGE} ${TRAIN}`,
      `copyIn ${TRAIN_HOLDER}`,
      `copyIn ${TRAIN_HOLDER} input ended, end blocks present`,
      `copyIn ${TRAIN_HOLDER} exit 0`,
      `copyOut ${TRAIN_HOLDER} /channel`,
    ]);
    expect([
      Object.fromEntries(present(t.runtime.volumes.get(TRAIN), 'the train volume').entries),
      [...present(t.runtime.volumes.get(VOLUME), 'the lab volume').entries.keys()],
    ]).toEqual([{ 'rows.jsonl': file('row\n') }, []]);
    expect(t.spaces.boundsOf('lab', 'train')).toEqual({
      ...DEFAULT_CHANNEL_BOUNDS,
      bytes: 4_294_967_296,
      entries: 10_000,
    });
  });

  it('a fill for a space already made goes into it while it is empty, and is refused SpaceHoldsFiles once it holds an entry', async () => {
    const t = await ready();
    await t.spaces.ensurePrivate('lab', TRAIN_SPEC, IMAGE);
    expect(await t.spaces.ensurePrivate('lab', TRAIN_SPEC, IMAGE, saved())).toBe(TRAIN);
    expect(Object.keys(Object.fromEntries(present(t.runtime.volumes.get(TRAIN), 'train').entries))).toEqual([
      'rows.jsonl',
    ]);
    // Filled into, it keeps team.json's bounds too, never the saved index's.
    expect([t.spaces.boundsOf('lab', 'train').bytes, t.spaces.boundsOf('lab', 'train').entries]).toEqual([
      4_294_967_296, 10_000,
    ]);
    await expect(t.spaces.ensurePrivate('lab', TRAIN_SPEC, IMAGE, saved())).rejects.toThrow(new SpaceHoldsFiles('lab'));
    expect(await t.spaces.fillIfEmpty('lab', saved(), 'train')).toBe(false);
    await expect(t.spaces.fillIfEmpty('lab', saved(), 'eval')).rejects.toThrow('channel lab has no space eval');
  });

  it("is snapshotted, listed and copied for a save from its own holder, never the channel's", async () => {
    const t = await ready();
    await t.spaces.ensurePrivate('lab', TRAIN_SPEC, IMAGE, saved());
    t.runtime.calls.length = 0;
    const chunks: Buffer[] = [];
    const snapshot = await t.spaces.snapshot('lab', () => into(chunks), live(), 'train');
    expect(snapshot).toEqual({ ok: true });
    expect(tarEntries(Buffer.concat(chunks)).map((e) => [e.name, e.size])).toEqual([
      ['channel/', 0],
      ['channel/rows.jsonl', 4],
    ]);
    const listing = await t.spaces.saveListing('lab', live(), 'train');
    expect(listing.ok && listing.entries.map((e) => [e.name, e.kind, e.size])).toEqual([['rows.jsonl', 'file', 4]]);
    expect(listing.ok && [listing.table, listing.returned, listing.bounds.entries]).toEqual([[], [], 10_000]);
    const one: Buffer[] = [];
    expect(await t.spaces.copyForSave('lab', 'rows.jsonl', into(one), live(), 'train')).toEqual({ ok: true });
    expect(await t.spaces.copyForSave('lab', 'rows.jsonl', into(one), live(), 'eval')).toEqual({
      ok: false,
      detail: 'channel lab has no space eval',
    });
    expect(t.runtime.calls).toEqual([
      `copyOut ${TRAIN_HOLDER} /channel`,
      `listSpace ${TRAIN} "" 10000`,
      `copyOut ${TRAIN_HOLDER} /channel/rows.jsonl`,
    ]);
    await expect(t.spaces.snapshot('lab', () => into([]), live(), 'eval')).rejects.toThrow(
      'channel lab has no space eval',
    );
  });
});

describe('removing a space (docs/plans/archive/portal-demo-stop.md R2)', () => {
  it('removes the holder, then the volume, under the lock; forgets the space; logs files.space_removed; and a later ensure makes a new one', async () => {
    const t = await ready();

    await t.spaces.remove('lab');

    expect(t.runtime.calls).toEqual([`removeContainer ${HOLDER}`, `removeVolume ${VOLUME}`]);
    expect([t.spaces.exists('lab'), t.runtime.volumes.size, t.runtime.holders.size]).toEqual([false, 0, 0]);
    const removed = { level: 'info', event: 'files.space_removed', fields: { channel: 'lab', volume: VOLUME } };
    expect(t.logger.entries).toEqual([CREATED, removed]);
    await t.spaces.ensure('lab', IMAGE);
    expect(t.spaces.exists('lab')).toBe(true);
    expect(t.runtime.calls.slice(2)).toEqual([
      `createVolume ${VOLUME}`,
      `volumeLabel ${VOLUME} asha.space`,
      `createHolder ${HOLDER} ${IMAGE} ${VOLUME}`,
      `copyIn ${HOLDER}`,
      `copyIn ${HOLDER} input ended, end blocks present`,
      `copyIn ${HOLDER} exit 0`,
      `copyOut ${HOLDER} /channel`,
    ]);
    expect(t.logger.entries).toEqual([CREATED, removed, CREATED]);
  });

  it("kills its upload in flight (no rollback) and removes at once, a later upload refused 409 no_space; another channel's upload goes on", async () => {
    const t = await ready();
    const other = `asha-${HOME}-${RUN}-other`;
    await t.spaces.ensure('other', IMAGE);
    t.runtime.calls.length = 0;
    let killedFor = '';
    t.runtime.onCopyIn = async (name, _i, signal) =>
      name === HOLDER
        ? new Promise((_, reject) =>
            signal?.addEventListener(
              'abort',
              () => {
                killedFor = name;
                reject(signal.reason as Error);
              },
              { once: true },
            ),
          )
        : undefined;
    const inFlight = t.spaces.upload({
      channel: 'lab',
      user: 'u',
      body: body([{ name: 'a', content: Buffer.from('a') }]).iterable,
    });
    await vi.advanceTimersByTimeAsync(10);

    const removing = t.spaces.remove('lab');
    expect(await inFlight).toEqual({
      ok: false,
      status: 503,
      reason: 'stopping',
      detail: 'channel lab is stopping; the copy was killed',
      drain: DRAIN,
    });
    await removing;

    expect(killedFor).toBe(HOLDER);
    expect(t.runtime.rollbacks).toEqual([]);
    expect(t.spaces.exists('lab')).toBe(false);
    expect(
      await t.spaces.upload({
        channel: 'lab',
        user: 'u',
        body: body([{ name: 'b', content: Buffer.from('b') }]).iterable,
      }),
    ).toEqual({ ok: false, status: 409, reason: 'no_space', detail: NO_SPACE, drain: DRAIN });
    // The other channel's upload: its folder and id randomFrom's counts 3 and 4, after the two labels and lab's folder.
    expect(
      await t.spaces.upload({
        channel: 'other',
        user: 'u',
        body: body([{ name: 'c', content: Buffer.from('c') }]).iterable,
      }),
    ).toEqual(accepted(3, 4, [['c', Buffer.from('c')]]));
    expect(t.runtime.calls).toEqual([
      MEASURE,
      `copyIn ${HOLDER}`,
      `copyIn ${HOLDER} input ended, end blocks present`,
      `removeContainer ${HOLDER}`,
      `removeVolume ${VOLUME}`,
      `listSpace ${other} "" 10000`,
      `copyIn ${other}-files`,
      `copyIn ${other}-files input ended, end blocks present`,
      `copyIn ${other}-files exit 0`,
    ]);
    expect([...t.runtime.volumes.keys()]).toEqual([other]);
    expect(Object.fromEntries(present(t.runtime.volumes.get(other), 'the other volume').entries)).toEqual({
      'upload-0000000000000003': { type: 'dir', owner: '1000:1000' },
      'upload-0000000000000003/c': file('c'),
    });
    expect(t.logger.entries).toEqual([
      CREATED,
      { level: 'info', event: 'files.space_created', fields: { channel: 'other', volume: other } },
      refusedRecord('stopping', 'channel lab is stopping; the copy was killed'),
      { level: 'info', event: 'files.space_removed', fields: { channel: 'lab', volume: VOLUME } },
      refusedRecord('no_space', NO_SPACE),
    ]);
  });

  it("a removal waiting for the lock refuses a new upload 503 stopping, 'channel lab is stopping'; under the lock it clears the unused uploads' expiries and forgets the returned files, so a later space's download of one is unknown", async () => {
    const t = await ready();
    present(t.runtime.volumes.get(VOLUME), 'the lab volume').entries.set('out.txt', file('result\n'));
    const returnedId = draw(1, 16);
    expect(
      await t.spaces.returnFiles({
        channel: 'lab',
        conversation: 'c1',
        user: 'alice',
        handle: 'hewo-1',
        paths: ['/channel/out.txt'],
      }),
    ).toEqual({ ok: true, files: [{ id: returnedId, name: 'out.txt', size: 7, sha256: sha('result\n') }] });
    // withTimeout's own hold on the return's bound runs out, so the one timer the upload below leaves is its expiry.
    await vi.advanceTimersByTimeAsync(21_000);
    expect(
      await t.spaces.upload({
        channel: 'lab',
        user: 'alice',
        body: body([{ name: 'a.txt', content: Buffer.from('a') }]).iterable,
      }),
    ).toEqual(accepted(2, 3, [['a.txt', Buffer.from('a')]]));
    expect(vi.getTimerCount()).toBe(1);
    // A snapshot holds the lock until its copy out is let go.
    let release!: () => void;
    t.runtime.onCopy = () =>
      new Promise((resolve) => {
        release = () => {
          resolve(undefined);
        };
      });
    const snapshot = t.spaces.snapshot('lab', () => () => Promise.resolve('more'), new AbortController().signal);
    await vi.advanceTimersByTimeAsync(0);
    const removing = watch(t.spaces.remove('lab'));
    expect(
      await t.spaces.upload({
        channel: 'lab',
        user: 'bob',
        body: body([{ name: 'b.txt', content: Buffer.from('b') }]).iterable,
      }),
    ).toEqual({ ok: false, status: 503, reason: 'stopping', detail: 'channel lab is stopping', drain: DRAIN });
    expect(removing.settled).toBe(false);
    release();
    expect(await snapshot).toEqual({ ok: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(removing).toEqual({ settled: true, value: undefined });
    // The expiry is cleared: no timer is left to fire for the removed space.
    expect(vi.getTimerCount()).toBe(0);
    t.runtime.onCopy = () => Promise.resolve(undefined);
    await t.spaces.ensure('lab', IMAGE);
    const { sink, calls } = recordingSink();
    expect(await t.spaces.download(returnedId, sink)).toEqual({
      ok: false,
      reason: 'unknown',
      rule: `no returned file ${returnedId}`,
    });
    expect(calls).toEqual([]);
    expect(t.runtime.calls).toEqual([
      `copyOut ${HOLDER} /channel/out.txt`,
      MEASURE,
      `copyIn ${HOLDER}`,
      `copyIn ${HOLDER} input ended, end blocks present`,
      `copyIn ${HOLDER} exit 0`,
      `copyOut ${HOLDER} /channel`,
      `removeContainer ${HOLDER}`,
      `removeVolume ${VOLUME}`,
      `createVolume ${VOLUME}`,
      `volumeLabel ${VOLUME} asha.space`,
      `createHolder ${HOLDER} ${IMAGE} ${VOLUME}`,
      `copyIn ${HOLDER}`,
      `copyIn ${HOLDER} input ended, end blocks present`,
      `copyIn ${HOLDER} exit 0`,
      `copyOut ${HOLDER} /channel`,
    ]);
    expect(t.logger.entries).toEqual([
      CREATED,
      {
        level: 'info',
        event: 'files.returned',
        fields: { user: 'alice', channel: 'lab', handle: 'hewo-1', name: 'out.txt', size: 7, sha256: sha('result\n') },
      },
      refusedRecord('stopping', 'channel lab is stopping'),
      { level: 'info', event: 'files.space_removed', fields: { channel: 'lab', volume: VOLUME } },
      CREATED,
    ]);
  });

  it('refuses a channel with no space, removing nothing', async () => {
    const t = await setup();

    await expect(t.spaces.remove('lab')).rejects.toStrictEqual(new Error('channel lab has no file space'));
    expect([t.runtime.calls, t.logger.entries]).toEqual([[], []]);
  });

  it('a failed removal logs files.space_remove_failed and throws FileSpaceRemoveFailed, the volume left for the reclaim', async () => {
    const t = await ready();
    const inUse = new Error('docker volume rm exited 1: volume is in use');
    t.runtime.removeVolume = (name) => {
      t.runtime.calls.push(`removeVolume ${name}`);
      return Promise.reject(inUse);
    };

    const error = await t.spaces.remove('lab').catch((e: unknown) => e);
    expect(error).toStrictEqual(
      new FileSpaceRemoveFailed('lab', 'docker volume rm exited 1: volume is in use', { cause: inUse }),
    );
    expect((error as Error).cause).toBe(inUse);
    expect(t.runtime.calls).toEqual([`removeContainer ${HOLDER}`, `removeVolume ${VOLUME}`]);
    // The holder is gone and the space forgotten; the volume is left, for the reclaim.
    expect([[...t.runtime.volumes.keys()], t.runtime.holders.size, t.spaces.exists('lab')]).toEqual([
      [VOLUME],
      0,
      false,
    ]);
    expect(t.logger.entries).toEqual([
      CREATED,
      { level: 'error', event: 'files.space_remove_failed', fields: { channel: 'lab', volume: VOLUME, error: inUse } },
    ]);
  });
});

describe('an upload (R3a, A4)', () => {
  it('copies one tar: the folder and each file, all 1000:1000, folder 0755 and files 0644, into upload-<16 hex>; answers path, size and sha256; claim gives the same', async () => {
    const { runtime, spaces, logger } = await ready();
    const a = Buffer.from('alpha\n');
    const b = Buffer.alloc(1500, 7);
    const result = await spaces.upload({
      channel: 'lab',
      user: 'alice',
      body: body([
        { name: 'a.txt', content: a },
        { name: 'a.txt', content: b },
      ]).iterable,
    });
    // The folder is the first draw after the space's label, the upload id the next.
    const folder = FIRST_FOLDER;
    expect(result).toEqual({
      ok: true,
      answer: {
        upload: FIRST_ID,
        files: [
          { name: 'a.txt', path: `/channel/${folder}/a.txt`, size: 6, sha256: sha(a) },
          { name: 'a-2.txt', path: `/channel/${folder}/a-2.txt`, size: 1500, sha256: sha(b) },
        ],
      },
    });
    expect(tarEntries(present(runtime.copyIns[0], 'the first copyIn').bytes)).toEqual([
      { name: `channel/${folder}/`, type: '5', owner: '1000:1000', mode: '755', size: 0 },
      { name: `channel/${folder}/a.txt`, type: '0', owner: '1000:1000', mode: '644', size: 6 },
      { name: `channel/${folder}/a-2.txt`, type: '0', owner: '1000:1000', mode: '644', size: 1500 },
    ]);
    expect(present(runtime.copyIns[0], 'the first copyIn').endBlocks).toBe(true);
    // The volume holds the folder and each file's bytes exactly: the copy's data, which tarEntries does not read.
    expect(Object.fromEntries(present(runtime.volumes.get(VOLUME), 'the lab volume').entries)).toEqual({
      [folder]: { type: 'dir', owner: '1000:1000' },
      [`${folder}/a.txt`]: { type: 'file', content: a, owner: '1000:1000', mode: 0o644 },
      [`${folder}/a-2.txt`]: { type: 'file', content: b, owner: '1000:1000', mode: 0o644 },
    });
    expect(spaces.claim('lab', FIRST_ID)).toEqual({
      ok: true,
      attachments: [
        { path: `/channel/${folder}/a.txt`, size: 6, sha256: sha(a) },
        { path: `/channel/${folder}/a-2.txt`, size: 1500, sha256: sha(b) },
      ],
    });
    // One measurement and one copy; the upload and its claim log nothing.
    expect([runtime.calls, runtime.copyIns.length, logger.entries]).toEqual([UPLOAD_CALLS, 1, [CREATED]]);
  });

  it('redraws the folder while the measurement shows an entry of that name', async () => {
    // The space's label takes the first draw (create()'s first), so the upload's first folder is the taken one.
    const { runtime, spaces, logger } = await ready({
      draws: ['5'.repeat(32), 'aaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb'],
    });
    const volume = present(runtime.volumes.get(VOLUME), 'the lab volume');
    expect(volume.labels).toEqual({ 'asha.home': HOME, 'asha.space': '5'.repeat(32) });
    volume.entries.set('upload-aaaaaaaaaaaaaaaa', { type: 'dir', owner: '1000:1000' });
    const result = await spaces.upload({
      channel: 'lab',
      user: 'alice',
      body: body([{ name: 'n.txt', content: Buffer.from('n') }]).iterable,
    });
    // The id: randomFrom's count 0, its draws spent.
    expect(result).toEqual({
      ok: true,
      answer: {
        upload: '0'.repeat(32),
        files: [{ name: 'n.txt', path: '/channel/upload-bbbbbbbbbbbbbbbb/n.txt', size: 1, sha256: sha('n') }],
      },
    });
    expect(tarEntries(present(runtime.copyIns[0], 'the copy').bytes)).toEqual([
      { name: 'channel/upload-bbbbbbbbbbbbbbbb/', type: '5', owner: '1000:1000', mode: '755', size: 0 },
      { name: 'channel/upload-bbbbbbbbbbbbbbbb/n.txt', type: '0', owner: '1000:1000', mode: '644', size: 1 },
    ]);
    // The taken folder is untouched beside the new one.
    expect(Object.fromEntries(volume.entries)).toEqual({
      'upload-aaaaaaaaaaaaaaaa': { type: 'dir', owner: '1000:1000' },
      'upload-bbbbbbbbbbbbbbbb': { type: 'dir', owner: '1000:1000' },
      'upload-bbbbbbbbbbbbbbbb/n.txt': file('n'),
    });
    // The redraw is the measurement's: one measurement, one copy, nothing logged.
    expect([runtime.calls, logger.entries]).toEqual([UPLOAD_CALLS, [CREATED]]);
  });

  it('a file of 0 bytes and one of 512, a multiple of the block, take no padding: each header, then its data block-aligned, then the end blocks (P8 B2)', async () => {
    const { runtime, spaces, logger } = await ready();
    const empty = Buffer.alloc(0);
    const block = Buffer.alloc(512, 9);
    expect(
      await spaces.upload({
        channel: 'lab',
        user: 'alice',
        body: body([
          { name: 'empty.txt', content: empty },
          { name: 'block.bin', content: block },
        ]).iterable,
      }),
    ).toEqual(
      accepted(1, 2, [
        ['empty.txt', empty],
        ['block.bin', block],
      ]),
    );
    const copied = present(runtime.copyIns[0], 'the copy');
    // The folder's header, empty.txt's header, block.bin's header and its one block of data, and the two end blocks.
    expect([copied.bytes.length, copied.endBlocks]).toEqual([6 * 512, true]);
    expect(tarEntries(copied.bytes)).toEqual([
      { name: `channel/${FIRST_FOLDER}/`, type: '5', owner: '1000:1000', mode: '755', size: 0 },
      { name: `channel/${FIRST_FOLDER}/empty.txt`, type: '0', owner: '1000:1000', mode: '644', size: 0 },
      { name: `channel/${FIRST_FOLDER}/block.bin`, type: '0', owner: '1000:1000', mode: '644', size: 512 },
    ]);
    expect(copied.bytes.subarray(3 * 512, 4 * 512).equals(block)).toBe(true);
    expect(Object.fromEntries(present(runtime.volumes.get(VOLUME), 'the lab volume').entries)).toEqual({
      [FIRST_FOLDER]: { type: 'dir', owner: '1000:1000' },
      [`${FIRST_FOLDER}/empty.txt`]: file(empty),
      [`${FIRST_FOLDER}/block.bin`]: file(block),
    });
    expect([runtime.calls, logger.entries]).toEqual([UPLOAD_CALLS, [CREATED]]);
  });

  it("a body whose reading fails inside a file (the client hung up): 400 body_short naming the file and the failure, docker cp's input ended without end blocks, rolled back", async () => {
    const { runtime, spaces, logger } = await ready();
    const content = Buffer.from('twenty bytes of text');
    const manifest = JSON.stringify([{ name: 'a.txt', size: content.length, sha256: sha(content) }]);
    const result = await spaces.upload({
      channel: 'lab',
      user: 'alice',
      body: {
        async *[Symbol.asyncIterator]() {
          await Promise.resolve();
          yield Buffer.from(`${manifest}\n`);
          yield content.subarray(0, 8);
          throw new Error('aborted');
        },
      },
    });
    const detail = 'the body ended inside a.txt (aborted)';
    expect(result).toEqual({ ok: false, status: 400, reason: 'body_short', detail, drain: DRAIN });
    const copied = present(runtime.copyIns[0], 'the copy');
    // The folder's header, a.txt's header and the 8 bytes that came, then nothing.
    expect([copied.bytes.length, copied.endBlocks, tarEntries(copied.bytes)]).toEqual([
      512 + 512 + 8,
      false,
      [
        { name: `channel/${FIRST_FOLDER}/`, type: '5', owner: '1000:1000', mode: '755', size: 0 },
        { name: `channel/${FIRST_FOLDER}/a.txt`, type: '0', owner: '1000:1000', mode: '644', size: 20 },
      ],
    ]);
    expect(runtime.rollbacks).toEqual([{ volume: VOLUME, image: IMAGE, folder: FIRST_FOLDER }]);
    expect(runtime.calls).toEqual([
      MEASURE,
      `copyIn ${HOLDER}`,
      `copyIn ${HOLDER} input ended, end blocks absent`,
      `copyIn ${HOLDER} exit 0`,
      `rollback ${VOLUME} ${FIRST_FOLDER}`,
    ]);
    expect(logger.entries).toEqual([CREATED, refusedRecord('body_short', detail, 'a.txt')]);
  });

  it.each([
    [
      'a listing that exits 1',
      listed({ code: 1, stderr: 'docker: Error response from daemon: boom' }),
      'listing the space exited 1: docker: Error response from daemon: boom',
    ],
    [
      'a page holding a line that is no entry',
      listed({ stdout: page('etc/passwd') }),
      'the listing holds a line that is no entry: "etc/passwd"',
    ],
  ])('a measurement that meets %s: 500 measure_failed saying so, nothing copied', async (_label, run, why) => {
    const { runtime, spaces, logger } = await ready();
    runtime.onListSpace = () => Promise.resolve(run);
    const detail = `measuring the space failed: ${why}`;
    expect(
      await spaces.upload({
        channel: 'lab',
        user: 'alice',
        body: body([{ name: 'a.txt', content: Buffer.from('a') }]).iterable,
      }),
    ).toEqual({ ok: false, status: 500, reason: 'measure_failed', detail, drain: DRAIN });
    expect([runtime.calls, runtime.copyIns, runtime.rollbacks]).toEqual([[MEASURE], [], []]);
    expect(logger.entries).toEqual([CREATED, refusedRecord('measure_failed', detail)]);
  });

  it.each([
    ['a short body', { cut: 3 }, 'body_short', 'the body ended inside b.txt', 'b.txt'],
    [
      'a second file whose sha256 differs',
      { badSecond: true },
      'sha256_mismatch',
      "b.txt's bytes do not have the sha256 its manifest names",
      'b.txt',
    ],
    [
      'a body longer than its manifest',
      { extra: Buffer.from('more') },
      'body_long',
      'the body holds more bytes than its manifest names',
      null,
    ],
  ] as const)(
    "%s: 400 %s, docker cp's input ended without end blocks and its exit (0) awaited, then exactly one rollback of the folder",
    async (_label, how, reason, detail, name) => {
      const { runtime, spaces, logger } = await ready();
      const files = [
        { name: 'a.txt', content: Buffer.from('first file\n') },
        {
          name: 'b.txt',
          content: Buffer.from('second file\n'),
          ...('badSecond' in how ? { sha256: 'f'.repeat(64) } : {}),
        },
      ];
      const result = await spaces.upload({
        channel: 'lab',
        user: 'alice',
        body: body(files, {
          ...('cut' in how ? { cut: how.cut } : {}),
          ...('extra' in how ? { extra: how.extra } : {}),
        }).iterable,
      });
      expect(result).toEqual({ ok: false, status: 400, reason, detail, drain: DRAIN });
      expect(runtime.rollbacks).toEqual([{ volume: VOLUME, image: IMAGE, folder: FIRST_FOLDER }]);
      expect(runtime.calls).toEqual([
        MEASURE,
        `copyIn ${HOLDER}`,
        `copyIn ${HOLDER} input ended, end blocks absent`,
        `copyIn ${HOLDER} exit 0`,
        `rollback ${VOLUME} ${FIRST_FOLDER}`,
      ]);
      expect([...present(runtime.volumes.get(VOLUME), 'the lab volume').entries.keys()]).toEqual([]);
      expect(logger.entries).toEqual([CREATED, refusedRecord(reason, detail, name)]);
    },
  );

  it('a body that stalls 30 s: 400 body_stalled, input ended without end blocks, rolled back', async () => {
    const { runtime, spaces, logger } = await ready();
    const pending = spaces.upload({
      channel: 'lab',
      user: 'alice',
      body: stalledBody(JSON.stringify([{ name: 'a.txt', size: 100, sha256: 'a'.repeat(64) }]), Buffer.alloc(10)),
    });
    await vi.advanceTimersByTimeAsync(29_999);
    expect([runtime.rollbacks, runtime.calls]).toEqual([[], [MEASURE, `copyIn ${HOLDER}`]]);
    await vi.advanceTimersByTimeAsync(1);
    const detail = 'no body bytes for 30000 ms';
    expect(await pending).toEqual({ ok: false, status: 400, reason: 'body_stalled', detail, drain: DRAIN });
    const copied = present(runtime.copyIns[0], 'the first copyIn');
    expect([tarEntries(copied.bytes), copied.endBlocks]).toEqual([
      [
        { name: `channel/${FIRST_FOLDER}/`, type: '5', owner: '1000:1000', mode: '755', size: 0 },
        { name: `channel/${FIRST_FOLDER}/a.txt`, type: '0', owner: '1000:1000', mode: '644', size: 100 },
      ],
      false,
    ]);
    expect(runtime.rollbacks).toEqual([{ volume: VOLUME, image: IMAGE, folder: FIRST_FOLDER }]);
    expect(runtime.calls).toEqual([
      MEASURE,
      `copyIn ${HOLDER}`,
      `copyIn ${HOLDER} input ended, end blocks absent`,
      `copyIn ${HOLDER} exit 0`,
      `rollback ${VOLUME} ${FIRST_FOLDER}`,
    ]);
    expect(logger.entries).toEqual([CREATED, refusedRecord('body_stalled', detail, 'a.txt')]);
  });

  it("a body that stalls 30 s after its files' last byte, before it ends: 400 body_stalled naming no file, the file copied whole without end blocks, rolled back", async () => {
    const { runtime, spaces, logger } = await ready();
    const content = Buffer.from('ten bytes!');
    const pending = spaces.upload({
      channel: 'lab',
      user: 'alice',
      body: stalledBody(JSON.stringify([{ name: 'a.txt', size: content.length, sha256: sha(content) }]), content),
    });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(runtime.rollbacks).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual({
      ok: false,
      status: 400,
      reason: 'body_stalled',
      detail: 'no body bytes for 30000 ms',
      drain: DRAIN,
    });
    const folder = FIRST_FOLDER;
    expect(runtime.rollbacks).toEqual([{ volume: VOLUME, image: IMAGE, folder }]);
    const copied = present(runtime.copyIns[0], 'the first copyIn');
    expect([tarEntries(copied.bytes), copied.endBlocks]).toEqual([
      [
        { name: `channel/${folder}/`, type: '5', owner: '1000:1000', mode: '755', size: 0 },
        { name: `channel/${folder}/a.txt`, type: '0', owner: '1000:1000', mode: '644', size: 10 },
      ],
      false,
    ]);
    // The file whole: the folder's header, a.txt's header, its 10 bytes and their 502 bytes of padding, and no more.
    expect([copied.bytes.length, copied.bytes.subarray(1024, 1034), copied.bytes.subarray(1034)]).toEqual([
      1536,
      content,
      Buffer.alloc(502),
    ]);
    expect(runtime.calls).toEqual([
      MEASURE,
      `copyIn ${HOLDER}`,
      `copyIn ${HOLDER} input ended, end blocks absent`,
      `copyIn ${HOLDER} exit 0`,
      `rollback ${VOLUME} ${folder}`,
    ]);
    expect(logger.entries).toEqual([CREATED, refusedRecord('body_stalled', 'no body bytes for 30000 ms')]);
  });

  it.each([
    ['a manifest line that is not JSON', () => sends('[{"name":"a.txt",\n'), 'the manifest line is not JSON'],
    [
      'a manifest line with no newline in its first 8 KiB',
      () => sends(...Array.from({ length: 10 }, () => 'x'.repeat(1_000)), '\n'),
      'the manifest line is over 8192 bytes',
    ],
    [
      'a body that ends before its manifest line does',
      () => sends('[{"name":"a.txt"'),
      'the body ended before its manifest line did',
    ],
  ])('%s: 400 bad_manifest, saying so, nothing measured or copied', async (_label, sent, detail) => {
    const { runtime, spaces, logger } = await ready();
    expect(await spaces.upload({ channel: 'lab', user: 'alice', body: sent() })).toEqual({
      ok: false,
      status: 400,
      reason: 'bad_manifest',
      detail,
      drain: DRAIN,
    });
    expect(runtime.calls).toEqual([]);
    expect(logger.entries).toEqual([CREATED, refusedRecord('bad_manifest', detail)]);
  });

  it('a body that stalls 30 s inside its manifest line: 400 body_stalled, nothing measured or copied', async () => {
    const { runtime, spaces, logger } = await ready();
    const pending = watch(
      spaces.upload({
        channel: 'lab',
        user: 'alice',
        body: {
          async *[Symbol.asyncIterator]() {
            yield Buffer.from('[{"name":"a.txt"');
            await new Promise(() => undefined);
          },
        },
      }),
    );
    await vi.advanceTimersByTimeAsync(29_999);
    expect(pending.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(pending).toEqual({
      settled: true,
      value: { ok: false, status: 400, reason: 'body_stalled', detail: 'no body bytes for 30000 ms', drain: DRAIN },
    });
    expect(runtime.calls).toEqual([]);
    expect(logger.entries).toEqual([CREATED, refusedRecord('body_stalled', 'no body bytes for 30000 ms')]);
  });

  it("the daemon's stop during an upload's measurement: 503 stopping, nothing copied or rolled back", async () => {
    const { runtime, spaces, logger } = await ready();
    runtime.onListSpace = () =>
      new Promise((resolve) =>
        setTimeout(() => {
          resolve(undefined);
        }, 1_000),
      );
    const pending = spaces.upload({
      channel: 'lab',
      user: 'alice',
      body: body([{ name: 'a.txt', content: Buffer.from('a') }]).iterable,
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(runtime.calls).toEqual([MEASURE]);
    spaces.stop();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await pending).toEqual({
      ok: false,
      status: 503,
      reason: 'stopping',
      detail: 'the daemon is stopping',
      drain: DRAIN,
    });
    expect([runtime.copyIns, runtime.rollbacks]).toEqual([[], []]);
    // The measurement alone, then nothing.
    expect(runtime.calls).toEqual([MEASURE]);
    expect(logger.entries).toEqual([CREATED, refusedRecord('stopping', 'the daemon is stopping')]);
  });

  it('a measurement whose listing throws (not the stop) fails the upload with that error, loudly, and releases the lock', async () => {
    const { runtime, spaces, logger } = await ready();
    const spawn = new Error('spawn docker EAGAIN');
    runtime.onListSpace = () => Promise.reject(spawn);
    const failed = await spaces
      .upload({ channel: 'lab', user: 'alice', body: body([{ name: 'a.txt', content: Buffer.from('a') }]).iterable })
      .catch((e: unknown) => e);
    expect(failed).toBe(spawn);
    expect([runtime.copyIns, runtime.rollbacks]).toEqual([[], []]);
    runtime.onListSpace = () => Promise.resolve(undefined);
    const next = await spaces.upload({
      channel: 'lab',
      user: 'alice',
      body: body([{ name: 'b.txt', content: Buffer.from('b') }]).iterable,
    });
    // The failed upload drew nothing: its measurement threw before its folder was drawn.
    expect(next).toEqual(accepted(1, 2, [['b.txt', Buffer.from('b')]]));
    // The thrown error is the caller's to log (the route's): the unit logs nothing of it.
    expect([runtime.calls, logger.entries]).toEqual([[MEASURE, ...UPLOAD_CALLS], [CREATED]]);
  });

  it('docker cp exiting 1: 500 copy_failed, files.copy_failed reason exit, rolled back', async () => {
    const { runtime, spaces, logger } = await ready();
    runtime.onCopyIn = () =>
      Promise.resolve({ kind: 'exited', code: 1, stderr: 'Error: cannot overwrite non-directory' });
    const result = await spaces.upload({
      channel: 'lab',
      user: 'alice',
      body: body([{ name: 'a.txt', content: Buffer.from('x') }]).iterable,
    });
    // A refusal after the body began to be read carries its drain (docs/plans/archive/portal.md R8b).
    expect(result).toEqual({
      ok: false,
      status: 500,
      reason: 'copy_failed',
      detail: 'the copy into the space failed: docker cp exited 1',
      drain: DRAIN,
    });
    expect(runtime.rollbacks).toEqual([{ volume: VOLUME, image: IMAGE, folder: FIRST_FOLDER }]);
    expect(runtime.calls).toEqual([
      MEASURE,
      `copyIn ${HOLDER}`,
      `copyIn ${HOLDER} input ended, end blocks present`,
      `copyIn ${HOLDER} exit 1`,
      `rollback ${VOLUME} ${FIRST_FOLDER}`,
    ]);
    expect(logger.entries).toEqual([
      CREATED,
      {
        level: 'error',
        event: 'files.copy_failed',
        fields: {
          channel: 'lab',
          volume: VOLUME,
          folder: FIRST_FOLDER,
          reason: 'exit',
          error: new Error('docker cp exited 1: Error: cannot overwrite non-directory'),
        },
      },
      refusedRecord('copy_failed', 'the copy into the space failed: docker cp exited 1'),
    ]);
  });

  it('docker cp past its bound (killed): 503 copy_timeout, files.copy_failed reason timeout, rolled back, and no later measurement', async () => {
    const { runtime, spaces, logger } = await ready();
    runtime.onCopyIn = () => Promise.resolve({ kind: 'timeout' });
    const result = await spaces.upload({
      channel: 'lab',
      user: 'alice',
      body: body([{ name: 'a.txt', content: Buffer.from('x') }]).iterable,
    });
    const detail = 'the copy into the space did not finish within its bound';
    expect(result).toEqual({ ok: false, status: 503, reason: 'copy_timeout', detail, drain: DRAIN });
    expect(logger.entries).toEqual([
      CREATED,
      {
        level: 'error',
        event: 'files.copy_failed',
        fields: {
          channel: 'lab',
          volume: VOLUME,
          folder: FIRST_FOLDER,
          reason: 'timeout',
          error: new Error('docker cp did not finish within its bound, and was killed'),
        },
      },
      refusedRecord('copy_timeout', detail),
    ]);
    const calls = [
      MEASURE,
      `copyIn ${HOLDER}`,
      `copyIn ${HOLDER} input ended, end blocks present`,
      `copyIn ${HOLDER} exit timeout`,
      `rollback ${VOLUME} ${FIRST_FOLDER}`,
    ];
    expect([runtime.calls, runtime.rollbacks]).toEqual([
      calls,
      [{ volume: VOLUME, image: IMAGE, folder: FIRST_FOLDER }],
    ]);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(runtime.calls).toEqual(calls);
  });

  it.each([
    [
      'exits 1',
      { kind: 'exited', code: 1, stderr: "rm: can't remove" } satisfies DockerOutcome,
      "the rollback exited 1: rm: can't remove",
    ],
    [
      'passes its 60 s',
      { kind: 'timeout' } satisfies DockerOutcome,
      'the rollback did not finish within its bound, and was killed',
    ],
  ])(
    'a rollback that %s: files.rollback_failed naming the folder, 500 rollback_failed, and it is not run again',
    async (_label, outcome, why) => {
      const { runtime, spaces, logger } = await ready();
      runtime.onCopyIn = () => Promise.resolve({ kind: 'exited', code: 1, stderr: 'boom' });
      runtime.onRollback = () => Promise.resolve(outcome);
      const result = await spaces.upload({
        channel: 'lab',
        user: 'alice',
        body: body([{ name: 'a.txt', content: Buffer.from('x') }]).iterable,
      });
      const detail = `the failed copy's folder ${FIRST_FOLDER} could not be removed`;
      expect(result).toEqual({ ok: false, status: 500, reason: 'rollback_failed', detail, drain: DRAIN });
      expect(logger.entries).toEqual([
        CREATED,
        {
          level: 'error',
          event: 'files.copy_failed',
          fields: {
            channel: 'lab',
            volume: VOLUME,
            folder: FIRST_FOLDER,
            reason: 'exit',
            error: new Error('docker cp exited 1: boom'),
          },
        },
        {
          level: 'error',
          event: 'files.rollback_failed',
          fields: { channel: 'lab', volume: VOLUME, folder: FIRST_FOLDER, error: new Error(why) },
        },
        refusedRecord('rollback_failed', detail),
      ]);
      await vi.advanceTimersByTimeAsync(700_000);
      expect(runtime.rollbacks).toEqual([{ volume: VOLUME, image: IMAGE, folder: FIRST_FOLDER }]);
      expect(runtime.calls).toEqual([
        MEASURE,
        `copyIn ${HOLDER}`,
        `copyIn ${HOLDER} input ended, end blocks present`,
        `copyIn ${HOLDER} exit 1`,
        `rollback ${VOLUME} ${FIRST_FOLDER}`,
      ]);
    },
  );

  // Each manifest is followed by 20,000 file bytes, sent in reads of 1,000 bytes; `reads` is exactly the reads that
  // held the manifest's line — its bytes and its newline — never one more.
  it.each([
    [
      'a manifest line over 8 KiB',
      JSON.stringify([{ name: 'x'.repeat(200), size: 1, sha256: 'a'.repeat(64) }]).padEnd(8 * 1024 + 10, ' '),
      'the manifest line is over 8192 bytes',
      null,
      // 8,202 characters and the newline, at byte 8,202: the ninth read.
      9,
    ],
    ['0 files', '[]', 'the manifest is a list of 1 to 10 files', null, 1],
    [
      '11 files',
      JSON.stringify(
        Array.from({ length: 11 }, (_, i) => ({ name: `f${String(i)}`, size: 1, sha256: 'a'.repeat(64) })),
      ),
      'the manifest is a list of 1 to 10 files',
      null,
      // Ten entries of 98 characters, one of 99, ten commas and the brackets: 1,091, the newline at byte 1,091.
      2,
    ],
    [
      'a name with a slash',
      JSON.stringify([{ name: '../x', size: 1, sha256: 'a'.repeat(64) }]),
      'the name is "." or "..", or holds "/", NUL or another control character',
      '../x',
      1,
    ],
    [
      'a size that is not a whole number',
      JSON.stringify([{ name: 'x', size: 1.5, sha256: 'a'.repeat(64) }]),
      "x's size is not a whole number of bytes from 0",
      'x',
      1,
    ],
    [
      'a size past the safe integers',
      JSON.stringify([{ name: 'x', size: 2 ** 53, sha256: 'a'.repeat(64) }]),
      "x's size is not a whole number of bytes from 0",
      'x',
      1,
    ],
    [
      'a bad sha256',
      JSON.stringify([{ name: 'x', size: 1, sha256: 'A'.repeat(64) }]),
      "x's sha256 is not 64 lowercase hex characters",
      'x',
      1,
    ],
    [
      'an extra field',
      JSON.stringify([{ name: 'x', size: 1, sha256: 'a'.repeat(64), mode: 1 }]),
      'each file of the manifest is exactly {name, size, sha256}',
      null,
      1,
    ],
  ])(
    '%s: 400 bad_manifest before any file byte is read, nothing measured or copied',
    async (_label, manifest, detail, name, reads) => {
      const { runtime, spaces, logger } = await ready();
      const sent = body([{ name: 'x', content: Buffer.alloc(20_000) }], { manifest });
      const result = await spaces.upload({ channel: 'lab', user: 'alice', body: sent.iterable });
      expect(result).toEqual({ ok: false, status: 400, reason: 'bad_manifest', detail, drain: DRAIN });
      expect(runtime.calls).toEqual([]);
      expect(sent.reads.count).toBe(reads);
      expect(logger.entries).toEqual([CREATED, refusedRecord('bad_manifest', detail, name)]);
    },
  );

  it('a manifest line of exactly 8 KiB with its newline is read, its last byte the newline, arriving in a chunk of its own; one byte longer is over: 400 bad_manifest', async () => {
    const { runtime, spaces, logger } = await ready();
    const content = Buffer.from('a');
    const line = (length: number) =>
      JSON.stringify([{ name: 'a.txt', size: 1, sha256: sha(content) }]).padEnd(length, ' ');
    // 8,191 characters with no newline yet, then the newline and the file: 8,192 bytes of line, the bound.
    expect(
      await spaces.upload({ channel: 'lab', user: 'alice', body: sends(line(8_191), Buffer.from('\na')) }),
    ).toEqual(accepted(1, 2, [['a.txt', content]]));
    // 8,192 characters and the newline: 8,193 bytes.
    const over = body([{ name: 'a.txt', content }], { manifest: line(8_192) });
    expect(await spaces.upload({ channel: 'lab', user: 'alice', body: over.iterable })).toEqual({
      ok: false,
      status: 400,
      reason: 'bad_manifest',
      detail: 'the manifest line is over 8192 bytes',
      drain: DRAIN,
    });
    expect(runtime.calls).toEqual(UPLOAD_CALLS);
    expect(logger.entries).toEqual([CREATED, refusedRecord('bad_manifest', 'the manifest line is over 8192 bytes')]);
  });

  it('a channel with no space: 409 no_space, and none is created', async () => {
    const { runtime, spaces, logger } = await setup();
    expect(
      await spaces.upload({
        channel: 'lab',
        user: 'alice',
        body: body([{ name: 'a', content: Buffer.from('a') }]).iterable,
      }),
    ).toEqual({ ok: false, status: 409, reason: 'no_space', detail: NO_SPACE, drain: DRAIN });
    expect([runtime.calls, runtime.volumes.size]).toEqual([[], 0]);
    expect(logger.entries).toEqual([refusedRecord('no_space', NO_SPACE)]);
  });

  it("two concurrent uploads are serialised: the second measures after the first's copy", async () => {
    const { runtime, spaces, logger } = await ready();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    runtime.onCopyIn = async (_n, input) =>
      input.bytes.includes(Buffer.from('first')) ? (await held, undefined) : undefined;
    const first = spaces.upload({
      channel: 'lab',
      user: 'alice',
      body: body([{ name: 'a', content: Buffer.from('first') }]).iterable,
    });
    const second = spaces.upload({
      channel: 'lab',
      user: 'bob',
      body: body([{ name: 'b', content: Buffer.from('second') }]).iterable,
    });
    await vi.advanceTimersByTimeAsync(10);
    // The first holds the lock in its copy; the second has not measured.
    expect(runtime.calls).toEqual([MEASURE, `copyIn ${HOLDER}`, `copyIn ${HOLDER} input ended, end blocks present`]);
    release();
    expect(await first).toEqual(accepted(1, 2, [['a', Buffer.from('first')]]));
    expect(await second).toEqual(accepted(3, 4, [['b', Buffer.from('second')]]));
    expect(runtime.calls).toEqual([
      MEASURE,
      `copyIn ${HOLDER}`,
      `copyIn ${HOLDER} input ended, end blocks present`,
      `copyIn ${HOLDER} exit 0`,
      MEASURE,
      `copyIn ${HOLDER}`,
      `copyIn ${HOLDER} input ended, end blocks present`,
      `copyIn ${HOLDER} exit 0`,
    ]);
    expect(logger.entries).toEqual([CREATED]);
  });

  it('an upload that waits 60 s for the lock: 503 space_busy, copying nothing', async () => {
    const { runtime, spaces, logger } = await ready();
    runtime.onCopyIn = async () => new Promise(() => undefined);
    void spaces.upload({
      channel: 'lab',
      user: 'alice',
      body: body([{ name: 'a', content: Buffer.from('a') }]).iterable,
    });
    const second = watch(
      spaces.upload({
        channel: 'lab',
        user: 'bob',
        body: body([{ name: 'b', content: Buffer.from('b') }]).iterable,
      }),
    );
    await vi.advanceTimersByTimeAsync(UPLOAD_LOCK_WAIT_MS - 1);
    expect(second.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(second).toEqual({
      settled: true,
      value: {
        ok: false,
        status: 503,
        reason: 'space_busy',
        detail: 'the space of channel lab was busy for 60000 ms',
        drain: DRAIN,
      },
    });
    // The first upload's measurement and copy alone: the second measured and copied nothing.
    expect(runtime.calls).toEqual([MEASURE, `copyIn ${HOLDER}`, `copyIn ${HOLDER} input ended, end blocks present`]);
    expect(logger.entries).toEqual([
      CREATED,
      refusedRecord('space_busy', 'the space of channel lab was busy for 60000 ms'),
    ]);
  });

  it('the 101st unused upload on one channel: 429 too_many_uploads, copying nothing', async () => {
    const { runtime, spaces, logger } = await ready();
    // The i-th upload's folder and id: randomFrom's counts 1 + 2i and 2 + 2i.
    for (let i = 0; i < 100; i++)
      expect(
        await spaces.upload({
          channel: 'lab',
          user: 'u',
          body: body([{ name: `f${String(i)}`, content: Buffer.from('x') }]).iterable,
        }),
      ).toEqual(accepted(1 + 2 * i, 2 + 2 * i, [[`f${String(i)}`, Buffer.from('x')]]));
    expect(
      await spaces.upload({
        channel: 'lab',
        user: 'u',
        body: body([{ name: 'x', content: Buffer.from('x') }]).iterable,
      }),
    ).toEqual({
      ok: false,
      status: 429,
      reason: 'too_many_uploads',
      detail: 'channel lab holds 100 uploads no message has used',
      drain: DRAIN,
    });
    // The 100 accepted uploads' measurements and copies, and nothing of the 101st.
    expect(runtime.calls).toEqual(Array.from({ length: 100 }, () => UPLOAD_CALLS).flat());
    expect(logger.entries).toEqual([
      CREATED,
      refusedRecord('too_many_uploads', 'channel lab holds 100 uploads no message has used'),
    ]);
  });

  it('an upload unused for 600 s is rolled back, not a millisecond before, its file-table records dropped and files.upload_rolled_back logged; a used one is kept', async () => {
    const { runtime, spaces, logger } = await ready();
    const unused = await spaces.upload({
      channel: 'lab',
      user: 'alice',
      body: body([{ name: 'a.txt', content: Buffer.from('a') }]).iterable,
    });
    const used = await spaces.upload({
      channel: 'lab',
      user: 'alice',
      body: body([{ name: 'b.txt', content: Buffer.from('b') }]).iterable,
    });
    expect([unused, used]).toEqual([
      accepted(1, 2, [['a.txt', Buffer.from('a')]]),
      accepted(3, 4, [['b.txt', Buffer.from('b')]]),
    ]);
    const unusedRecord = {
      path: `/channel/${FIRST_FOLDER}/a.txt`,
      size: 1,
      sha256: sha('a'),
      user: 'alice',
      time: TIME,
    };
    const usedRecord = {
      path: '/channel/upload-0000000000000003/b.txt',
      size: 1,
      sha256: sha('b'),
      user: 'alice',
      time: TIME,
    };
    expect(spaces.claim('lab', draw(4, 16))).toEqual({
      ok: true,
      attachments: [{ path: '/channel/upload-0000000000000003/b.txt', size: 1, sha256: sha('b') }],
    });
    spaces.used('lab', draw(4, 16), { user: 'alice', agents: ['hewo-1'] });
    expect(spaces.table('lab')).toEqual([unusedRecord, usedRecord]);
    // A millisecond short of 600 s the unused upload is kept: no rollback, its records in the table, its expiry pending.
    await vi.advanceTimersByTimeAsync(599_999);
    expect([runtime.rollbacks, spaces.table('lab'), vi.getTimerCount()]).toEqual([[], [unusedRecord, usedRecord], 1]);
    await vi.advanceTimersByTimeAsync(1);
    expect(runtime.rollbacks).toEqual([{ volume: VOLUME, image: IMAGE, folder: FIRST_FOLDER }]);
    expect(spaces.table('lab')).toEqual([usedRecord]);
    expect(spaces.claim('lab', FIRST_ID)).toEqual({
      ok: false,
      detail: `attachments ${FIRST_ID} is unknown, expired or already used`,
    });
    expect(runtime.calls).toEqual([...UPLOAD_CALLS, ...UPLOAD_CALLS, `rollback ${VOLUME} ${FIRST_FOLDER}`]);
    expect(logger.entries).toEqual([
      CREATED,
      {
        level: 'info',
        event: 'files.attached',
        fields: { user: 'alice', channel: 'lab', agents: ['hewo-1'], name: 'b.txt', size: 1, sha256: sha('b') },
      },
      {
        level: 'info',
        event: 'files.upload_rolled_back',
        fields: { channel: 'lab', folder: FIRST_FOLDER, why: 'expired' },
      },
    ]);
  });

  it('a claimed upload does not expire while its conversation brings an agent online: past 601 s it is not rolled back, and used() then keeps it (completion review, finding 1)', async () => {
    const { runtime, spaces, logger } = await ready();
    const up = await spaces.upload({
      channel: 'lab',
      user: 'alice',
      body: body([{ name: 'a.txt', content: Buffer.from('a') }]).iterable,
    });
    if (!up.ok) throw new Error(up.detail);
    const attachment = { path: `/channel/${FIRST_FOLDER}/a.txt`, size: 1, sha256: sha('a') };
    expect(spaces.claim('lab', FIRST_ID)).toEqual({ ok: true, attachments: [attachment] });
    await vi.advanceTimersByTimeAsync(601_000);
    expect(runtime.rollbacks).toEqual([]);
    spaces.used('lab', FIRST_ID, { user: 'alice', agents: ['hewo-1'] });
    expect(spaces.table('lab')).toEqual([{ ...attachment, user: 'alice', time: TIME }]);
    expect(runtime.calls).toEqual(UPLOAD_CALLS);
    expect(logger.entries).toEqual([
      CREATED,
      {
        level: 'info',
        event: 'files.attached',
        fields: { user: 'alice', channel: 'lab', agents: ['hewo-1'], name: 'a.txt', size: 1, sha256: sha('a') },
      },
    ]);
  });

  it('a claimed upload is refused when used again, on another channel, or unknown; a refused conversation rolls it back', async () => {
    const { runtime, spaces, logger } = await ready();
    await spaces.ensure('other', IMAGE);
    const up = await spaces.upload({
      channel: 'lab',
      user: 'alice',
      body: body([{ name: 'a.txt', content: Buffer.from('a') }]).iterable,
    });
    // Its folder and id: randomFrom's counts 2 and 3, after the two spaces' labels.
    const id = draw(3, 16);
    expect(up).toEqual(accepted(2, 3, [['a.txt', Buffer.from('a')]]));
    expect(spaces.claim('other', id)).toEqual({
      ok: false,
      detail: `attachments ${id} was uploaded to another channel`,
    });
    expect(spaces.claim('lab', 'f'.repeat(32))).toEqual({
      ok: false,
      detail: `attachments ${'f'.repeat(32)} is unknown, expired or already used`,
    });
    expect(spaces.claim('lab', id)).toEqual({
      ok: true,
      attachments: [{ path: '/channel/upload-0000000000000002/a.txt', size: 1, sha256: sha('a') }],
    });
    expect(spaces.claim('lab', id)).toEqual({
      ok: false,
      detail: `attachments ${id} is already used`,
    });
    spaces.refused('lab', id);
    await vi.advanceTimersByTimeAsync(10);
    expect(runtime.rollbacks).toEqual([{ volume: VOLUME, image: IMAGE, folder: 'upload-0000000000000002' }]);
    expect(spaces.table('lab')).toEqual([]);
    expect(runtime.calls).toEqual([
      ...creationCalls('other'),
      ...UPLOAD_CALLS,
      `rollback ${VOLUME} upload-0000000000000002`,
    ]);
    expect(logger.entries).toEqual([
      CREATED,
      {
        level: 'info',
        event: 'files.space_created',
        fields: { channel: 'other', volume: `asha-${HOME}-${RUN}-other` },
      },
      {
        level: 'info',
        event: 'files.upload_rolled_back',
        fields: { channel: 'lab', folder: 'upload-0000000000000002', why: 'refused' },
      },
    ]);
  });

  it('used() of an upload never claimed, or unknown, is a defect: it throws naming it, logs nothing, and leaves the upload claimable', async () => {
    const { runtime, spaces, logger } = await ready();
    const up = await spaces.upload({
      channel: 'lab',
      user: 'alice',
      body: body([{ name: 'a.txt', content: Buffer.from('a') }]).iterable,
    });
    if (!up.ok) throw new Error(up.detail);
    const by = { user: 'alice', agents: ['hewo-1'] };
    expect(() => {
      spaces.used('lab', up.answer.upload, by);
    }).toThrow(new Error(`used: upload ${up.answer.upload} was not claimed on channel lab`));
    expect(() => {
      spaces.used('lab', 'f'.repeat(32), by);
    }).toThrow(new Error(`used: upload ${'f'.repeat(32)} was not claimed on channel lab`));
    expect(logger.entries).toEqual([CREATED]);
    expect(spaces.claim('lab', FIRST_ID)).toEqual({
      ok: true,
      attachments: [{ path: `/channel/${FIRST_FOLDER}/a.txt`, size: 1, sha256: sha('a') }],
    });
    expect(runtime.calls).toEqual(UPLOAD_CALLS);
  });

  it('with the space at 998 entries, 2 files make 1,001 with their folder: 413 space_entries; 1 file is accepted', async () => {
    const { runtime, spaces, logger } = await ready();
    const entries = present(runtime.volumes.get(VOLUME), 'the lab volume').entries;
    for (let i = 0; i < 998; i++)
      entries.set(
        `e${String(i)}`,
        i % 2 === 0 ? { type: 'dir', owner: '1000:1000' } : { type: 'link', target: '/etc' },
      );
    expect(
      await spaces.upload({
        channel: 'lab',
        user: 'u',
        body: body([
          { name: 'a', content: Buffer.from('a') },
          { name: 'b', content: Buffer.from('b') },
        ]).iterable,
      }),
    ).toEqual({
      ok: false,
      status: 413,
      reason: 'space_entries',
      detail: 'the space would hold 1001 entries, over its bound of 1000',
      drain: DRAIN,
    });
    // The refused upload drew nothing: the bound is checked before its folder is drawn.
    expect(
      await spaces.upload({
        channel: 'lab',
        user: 'u',
        body: body([{ name: 'a', content: Buffer.from('a') }]).iterable,
      }),
    ).toEqual(accepted(1, 2, [['a', Buffer.from('a')]]));
    // The refused upload's measurement alone, then the accepted one's measurement and copy.
    expect(runtime.calls).toEqual([MEASURE, ...UPLOAD_CALLS]);
    expect(logger.entries).toEqual([
      CREATED,
      refusedRecord('space_entries', 'the space would hold 1001 entries, over its bound of 1000'),
    ]);
  });

  it("an upload past the space's 256,000,000 bytes raises the space to hold it, logged; one that would leave asha's VM disk under a gigabyte free is 413 space_bytes, in plain words (2026-12-07)", async () => {
    const { runtime, spaces, logger } = await ready();
    // Each measurement's listing, scripted: one file of 255,999,995 bytes, which a listing names by its size alone, so
    // no file of that size is held; the disk 1 GiB and 6 bytes free, then a byte less.
    let free = 1_073_741_830;
    runtime.onListSpace = () =>
      Promise.resolve(
        listed({
          stdout: ['file 255999995 1 big', 'vanished 0', 'unnamed 0 0', `free ${String(free)} 2000000000000`, 'end']
            .map((line) => `${line}\0`)
            .join(''),
        }),
      );
    expect(
      await spaces.upload({
        channel: 'lab',
        user: 'u',
        body: body([{ name: 'a', content: Buffer.alloc(6) }]).iterable,
      }),
    ).toEqual(accepted(1, 2, [['a', Buffer.alloc(6)]]));
    expect(spaces.boundsOf('lab').bytes).toBe(256_000_001);
    free -= 1;
    const detail =
      "asha's VM disk has 1.07 GB free, and taking this 0.00 GB upload needs 1.07 GB: free some space in it and try again";
    expect(
      await spaces.upload({
        channel: 'lab',
        user: 'u',
        body: body([{ name: 'a', content: Buffer.alloc(6) }]).iterable,
      }),
    ).toEqual({ ok: false, status: 413, reason: 'space_bytes', detail, drain: DRAIN });
    expect(runtime.calls).toEqual([
      MEASURE,
      `copyIn ${HOLDER}`,
      `copyIn ${HOLDER} input ended, end blocks present`,
      `copyIn ${HOLDER} exit 0`,
      MEASURE,
    ]);
    // The space's own copy at docker's bound, then the upload's: 60 s and its 6 bytes at half a megabyte a second.
    expect(runtime.copyInBounds).toEqual([undefined, 60_001]);
    expect(logger.entries).toEqual([
      CREATED,
      {
        level: 'info',
        event: 'files.bounds_raised',
        fields: { channel: 'lab', from: 256_000_000, to: 256_000_001, by: 'upload' },
      },
      refusedRecord('space_bytes', detail),
    ]);
  });

  it('holding the lock through a measurement, a copy and a rollback of 59 s each, after waiting 59 s for it, is answered within 240 s', async () => {
    const { runtime, spaces, logger } = await ready();
    const slow = <T>(value: T): Promise<T> =>
      new Promise((r) =>
        setTimeout(() => {
          r(value);
        }, 59_000),
      );
    let first = true;
    runtime.onCopyIn = async (_n, input) => {
      if (input.bytes.includes(Buffer.from('holder of the lock'))) return slow(undefined);
      return slow({ kind: 'exited', code: 1, stderr: 'fails, so a rollback runs' });
    };
    runtime.onListSpace = async () => {
      if (first) {
        first = false;
        return undefined;
      }
      return slow(undefined);
    };
    runtime.onRollback = async () => slow(undefined);
    void spaces.upload({
      channel: 'lab',
      user: 'u',
      body: body([{ name: 'h', content: Buffer.from('holder of the lock') }]).iterable,
    });
    await vi.advanceTimersByTimeAsync(1);
    const start = Date.now();
    let answered: number | undefined;
    const timed = spaces
      .upload({ channel: 'lab', user: 'u', body: body([{ name: 't', content: Buffer.from('timed') }]).iterable })
      .then((r) => {
        answered = Date.now() - start;
        return r;
      });
    await vi.advanceTimersByTimeAsync(240_000);
    expect(await timed).toEqual({
      ok: false,
      status: 500,
      reason: 'copy_failed',
      detail: 'the copy into the space failed: docker cp exited 1',
      drain: DRAIN,
    });
    // The holder's copy ends 59 s after it began, 1 ms before this upload did; then this one's measurement, copy and
    // rollback take 59 s each.
    expect(answered).toBe(59_000 - 1 + 3 * 59_000);
    // The holder's measurement and copy, which succeeds; then this one's measurement, its failed copy and rollback.
    expect(runtime.calls).toEqual([
      ...UPLOAD_CALLS,
      MEASURE,
      `copyIn ${HOLDER}`,
      `copyIn ${HOLDER} input ended, end blocks present`,
      `copyIn ${HOLDER} exit 1`,
      `rollback ${VOLUME} upload-0000000000000003`,
    ]);
    expect(logger.entries).toEqual([
      CREATED,
      {
        level: 'error',
        event: 'files.copy_failed',
        fields: {
          channel: 'lab',
          volume: VOLUME,
          folder: 'upload-0000000000000003',
          reason: 'exit',
          error: new Error('docker cp exited 1: fails, so a rollback runs'),
        },
      },
      refusedRecord('copy_failed', 'the copy into the space failed: docker cp exited 1'),
    ]);
  });
});

describe("a refused upload's drain (docs/plans/archive/portal.md R8b)", () => {
  const MANIFEST = JSON.stringify([{ name: 'a.txt', size: 100, sha256: 'a'.repeat(64) }]);
  /** The upload refused 409 no_space (no space was made), with its drain. */
  async function refused(sent: AsyncIterable<Uint8Array>) {
    const t = await setup();
    const result = await t.spaces.upload({ channel: 'lab', user: 'alice', body: sent });
    expect(result).toEqual({ ok: false, status: 409, reason: 'no_space', detail: NO_SPACE, drain: DRAIN });
    return { ...t, drain: drainOf(result) };
  }
  /** The refusal's own record, the first of the log: each test's whole log is it and the drain's. */
  const REFUSED = refusedRecord('no_space', NO_SPACE);

  it('a body that sends nothing for 30 s after its refusal: the drain ends stalled, logged files.body_drained at warn', async () => {
    const { logger, drain } = await refused(stalledBody(MANIFEST, Buffer.alloc(0)));
    let outcome: DrainOutcome | undefined;
    void drain(new Promise(() => undefined)).then((o) => (outcome = o));
    await vi.advanceTimersByTimeAsync(29_999);
    expect(outcome).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome).toBe('stalled');
    expect(logger.entries).toEqual([
      REFUSED,
      {
        level: 'warn',
        event: 'files.body_drained',
        fields: { channel: 'lab', status: 409, bytes: 0, outcome: 'stalled' },
      },
    ]);
  });

  it('a body that keeps sending past DRAIN_MAX_BYTES read in all: the drain ends over_bound once the body read passes it, logged at warn', async () => {
    expect(DRAIN_MAX_BYTES).toBe(250_008_192);
    // One shared MiB, sent again and again: nothing of that size is held.
    const mib = Buffer.alloc(1024 * 1024);
    const { logger, drain } = await refused({
      async *[Symbol.asyncIterator]() {
        await Promise.resolve();
        yield Buffer.from(`${MANIFEST}\n`);
        for (let i = 0; i < 300; i += 1) yield mib;
      },
    });
    expect(await drain(new Promise(() => undefined))).toBe('over_bound');
    // The manifest's line is 106 bytes: with 238 MiB after it the body read is 249,561,194 bytes, within the bound;
    // the 239th MiB passes it. The drain counts what it read itself.
    expect(logger.entries).toEqual([
      REFUSED,
      {
        level: 'warn',
        event: 'files.body_drained',
        fields: { channel: 'lab', status: 409, bytes: 239 * 1024 * 1024, outcome: 'over_bound' },
      },
    ]);
  });

  it('a refusal after the upload itself pulled more than DRAIN_MAX_BYTES: the drain ends over_bound at once, reading nothing more', async () => {
    // One read: the manifest's line, then file bytes to DRAIN_MAX_BYTES + 1 in all, which the refusal leaves unread.
    const first = Buffer.alloc(DRAIN_MAX_BYTES + 1);
    first.write(`${MANIFEST}\n`, 'utf8');
    let after = 0;
    const { logger, drain } = await refused({
      async *[Symbol.asyncIterator]() {
        await Promise.resolve();
        yield first;
        for (;;) {
          after += 1;
          yield Buffer.from('x');
        }
      },
    });
    expect(await drain(new Promise(() => undefined))).toBe('over_bound');
    expect(after).toBe(0);
    expect(logger.entries).toEqual([
      REFUSED,
      {
        level: 'warn',
        event: 'files.body_drained',
        fields: { channel: 'lab', status: 409, bytes: 0, outcome: 'over_bound' },
      },
    ]);
  });

  it.each([
    [false, 'hung_up'],
    [true, 'closed'],
  ] as const)(
    'a body whose reading fails after more bytes (the daemon stopped: %s): the drain counts them and ends %s, logged at warn',
    async (stopping, outcome) => {
      const { spaces, logger, drain } = await refused({
        async *[Symbol.asyncIterator]() {
          await Promise.resolve();
          yield Buffer.from(`${MANIFEST}\n`);
          yield Buffer.alloc(500, 1);
          throw new Error('aborted');
        },
      });
      if (stopping) spaces.stop();
      expect(await drain(new Promise(() => undefined))).toBe(outcome);
      expect(logger.entries).toEqual([
        REFUSED,
        { level: 'warn', event: 'files.body_drained', fields: { channel: 'lab', status: 409, bytes: 500, outcome } },
      ]);
    },
  );

  it.each([
    [false, 'hung_up'],
    [true, 'closed'],
  ] as const)(
    'a connection that closes while the drain waits (the daemon stopped: %s): it ends %s, logged at warn',
    async (stopping, outcome) => {
      const { spaces, logger, drain } = await refused(stalledBody(MANIFEST, Buffer.alloc(0)));
      let close!: () => void;
      const draining = drain(new Promise<void>((resolve) => (close = resolve)));
      await vi.advanceTimersByTimeAsync(10);
      if (stopping) spaces.stop();
      close();
      expect(await draining).toBe(outcome);
      expect(logger.entries).toEqual([
        REFUSED,
        { level: 'warn', event: 'files.body_drained', fields: { channel: 'lab', status: 409, bytes: 0, outcome } },
      ]);
    },
  );

  it("sizes a drain by the bytes its manifest names, and an upload's copy by its own (2026-12-07: no largest upload)", () => {
    expect([0, 300_000_000].map(drainBounds)).toEqual([
      { maxTotal: 250_008_192, maxMs: 60_000 },
      { maxTotal: 300_008_192, maxMs: 660_000 },
    ]);
    expect([0, 1, 200_000_000].map(uploadCopyMs)).toEqual([60_000, 60_001, 460_000]);
    expect(UPLOAD_DISK_HEADROOM_BYTES).toBe(1_073_741_824);
  });

  it('a body that keeps sending a byte every 25 s: the drain ends over_time at 60 s and its 100 named bytes at half a megabyte a second (60,001 ms), having read 2 bytes', async () => {
    const { logger, drain } = await refused({
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(`${MANIFEST}\n`);
        for (let i = 0; i < 10; i += 1) {
          await new Promise((resolve) => setTimeout(resolve, 25_000));
          yield Buffer.from('x');
        }
      },
    });
    let outcome: DrainOutcome | undefined;
    void drain(new Promise(() => undefined)).then((o) => (outcome = o));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(outcome).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome).toBe('over_time');
    expect(logger.entries).toEqual([
      REFUSED,
      {
        level: 'warn',
        event: 'files.body_drained',
        fields: { channel: 'lab', status: 409, bytes: 2, outcome: 'over_time' },
      },
    ]);
  });
});

describe('the stop (R3a, A4)', () => {
  it('aborts an upload in flight (its copy killed, no rollback), answers a new one 503, and keeps no space busy', async () => {
    const { runtime, spaces, logger } = await ready();
    runtime.onCopyIn = async (_n, _i, signal) =>
      new Promise((_, reject) =>
        signal?.addEventListener(
          'abort',
          () => {
            reject(signal.reason as Error);
          },
          { once: true },
        ),
      );
    const inFlight = spaces.upload({
      channel: 'lab',
      user: 'u',
      body: body([{ name: 'a', content: Buffer.from('a') }]).iterable,
    });
    await vi.advanceTimersByTimeAsync(10);
    spaces.stop();
    expect(await inFlight).toEqual({
      ok: false,
      status: 503,
      reason: 'stopping',
      detail: 'the daemon is stopping; the copy was killed',
      drain: DRAIN,
    });
    expect(runtime.rollbacks).toEqual([]);
    // Refused before its body is read: no drain.
    expect(
      await spaces.upload({
        channel: 'lab',
        user: 'u',
        body: body([{ name: 'b', content: Buffer.from('b') }]).iterable,
      }),
    ).toEqual({ ok: false, status: 503, reason: 'stopping', detail: 'the daemon is stopping' });
    // The final checkpoint takes the lock at once.
    const snap = await spaces.snapshot('lab', () => () => Promise.resolve('more'), new AbortController().signal);
    expect(snap).toEqual({ ok: true });
    expect(runtime.calls).toEqual([
      MEASURE,
      `copyIn ${HOLDER}`,
      `copyIn ${HOLDER} input ended, end blocks present`,
      `copyOut ${HOLDER} /channel`,
    ]);
    expect(logger.entries).toEqual([
      CREATED,
      refusedRecord('stopping', 'the daemon is stopping; the copy was killed'),
      refusedRecord('stopping', 'the daemon is stopping'),
    ]);
  });

  it("cancels an unused upload's pending expiry — no rollback when its 600 s pass — and kills a rollback one-shot running for an expiry", async () => {
    const { runtime, spaces, logger } = await ready();
    const a = await spaces.upload({
      channel: 'lab',
      user: 'u',
      body: body([{ name: 'a', content: Buffer.from('a') }]).iterable,
    });
    expect(a).toEqual(accepted(1, 2, [['a', Buffer.from('a')]]));
    // The upload's expiry is the one timer pending.
    expect(vi.getTimerCount()).toBe(1);
    spaces.stop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(700_000);
    // An expiry that ran would have dropped the upload's records and its id, though the stop ends its rollback:
    // both are as they were, and the upload is still claimable.
    const attachment = { path: `/channel/${FIRST_FOLDER}/a`, size: 1, sha256: sha('a') };
    expect([runtime.rollbacks, spaces.table('lab'), spaces.claim('lab', FIRST_ID)]).toEqual([
      [],
      [{ ...attachment, user: 'u', time: TIME }],
      { ok: true, attachments: [attachment] },
    ]);
    expect(runtime.calls).toEqual([
      MEASURE,
      `copyIn ${HOLDER}`,
      `copyIn ${HOLDER} input ended, end blocks present`,
      `copyIn ${HOLDER} exit 0`,
    ]);
    expect(logger.entries).toEqual([CREATED]);

    const t = await ready();
    const b = await t.spaces.upload({
      channel: 'lab',
      user: 'u',
      body: body([{ name: 'b', content: Buffer.from('b') }]).iterable,
    });
    expect(b).toEqual(accepted(1, 2, [['b', Buffer.from('b')]]));
    let killed = false;
    t.runtime.onRollback = async (_spec, signal) =>
      new Promise((_, reject) =>
        signal?.addEventListener(
          'abort',
          () => {
            killed = true;
            reject(signal.reason as Error);
          },
          { once: true },
        ),
      );
    await vi.advanceTimersByTimeAsync(600_000);
    expect(t.runtime.rollbacks).toEqual([{ volume: VOLUME, image: IMAGE, folder: FIRST_FOLDER }]);
    t.spaces.stop();
    await vi.advanceTimersByTimeAsync(10);
    expect(killed).toBe(true);
    expect(t.logger.entries).toEqual([
      CREATED,
      {
        level: 'warn',
        event: 'files.rollback_abandoned',
        fields: { channel: 'lab', volume: VOLUME, folder: FIRST_FOLDER },
      },
    ]);
    expect(t.runtime.calls).toEqual([
      MEASURE,
      `copyIn ${HOLDER}`,
      `copyIn ${HOLDER} input ended, end blocks present`,
      `copyIn ${HOLDER} exit 0`,
      `rollback ${VOLUME} ${FIRST_FOLDER}`,
    ]);
  });
});

describe('the file table (R6, A5)', () => {
  it('records each uploaded file with exactly path, size, sha256, user and time; the 1,001st record drops the oldest', async () => {
    const { runtime, spaces, logger } = await ready();
    const first = await spaces.upload({
      channel: 'lab',
      user: 'alice',
      body: body([{ name: 'a.txt', content: Buffer.from('a') }]).iterable,
    });
    expect(first).toEqual(accepted(1, 2, [['a.txt', Buffer.from('a')]]));
    const firstAttachment = { path: `/channel/${FIRST_FOLDER}/a.txt`, size: 1, sha256: sha('a') };
    expect(spaces.table('lab')).toEqual([{ ...firstAttachment, user: 'alice', time: TIME }]);
    expect(spaces.claim('lab', FIRST_ID)).toEqual({ ok: true, attachments: [firstAttachment] });
    spaces.used('lab', FIRST_ID, { user: 'alice', agents: [] });
    for (let i = 0; i < RETURNED_MAX_RECORDS / 10; i++) {
      const files = Array.from({ length: 10 }, (_, j) => ({ name: `f${String(j)}`, content: Buffer.from(String(i)) }));
      const up = await spaces.upload({ channel: 'lab', user: 'bob', body: body(files).iterable });
      expect(up).toEqual(
        accepted(
          3 + 2 * i,
          4 + 2 * i,
          files.map((f) => [f.name, f.content] as const),
        ),
      );
      expect(spaces.claim('lab', draw(4 + 2 * i, 16))).toEqual({
        ok: true,
        attachments: files.map((f) => ({
          path: `/channel/upload-${draw(3 + 2 * i, 8)}/${f.name}`,
          size: f.content.length,
          sha256: sha(f.content),
        })),
      });
      spaces.used('lab', draw(4 + 2 * i, 16), { user: 'bob', agents: [] });
      // An agent deletes the files; their records stay (the table is the attachments' record, not the space's listing).
      present(runtime.volumes.get(VOLUME), 'the lab volume').entries.clear();
    }
    // The 1,000 newest, in order: bob's i-th upload in the folder of randomFrom's count 3 + 2i, after alice's (1, 2),
    // its ten files each holding String(i). Alice's record, the oldest, is dropped.
    expect(spaces.table('lab')).toEqual(
      Array.from({ length: RETURNED_MAX_RECORDS / 10 }, (_, i) =>
        Array.from({ length: 10 }, (_, j) => ({
          path: `/channel/upload-${draw(3 + 2 * i, 8)}/f${String(j)}`,
          size: String(i).length,
          sha256: sha(String(i)),
          user: 'bob',
          time: TIME,
        })),
      ).flat(),
    );
    expect([spaces.table('lab')[0], spaces.table('lab')[RETURNED_MAX_RECORDS - 1]]).toEqual([
      { path: '/channel/upload-0000000000000003/f0', size: 1, sha256: sha('0'), user: 'bob', time: TIME },
      { path: '/channel/upload-00000000000000c9/f9', size: 2, sha256: sha('99'), user: 'bob', time: TIME },
    ]);
    // 101 uploads, each one measurement and one copy; one files.attached per used file, 1,001 in all.
    expect(runtime.calls).toEqual(Array.from({ length: 1 + RETURNED_MAX_RECORDS / 10 }, () => UPLOAD_CALLS).flat());
    const attached = (user: string, name: string, content: string) => ({
      level: 'info',
      event: 'files.attached',
      fields: { user, channel: 'lab', agents: [], name, size: content.length, sha256: sha(content) },
    });
    expect(logger.entries).toEqual([
      CREATED,
      attached('alice', 'a.txt', 'a'),
      ...Array.from({ length: RETURNED_MAX_RECORDS / 10 }, (_, i) =>
        Array.from({ length: 10 }, (_, j) => attached('bob', `f${String(j)}`, String(i))),
      ).flat(),
    ]);
  }, 30_000);

  it('used() logs one files.attached per file with exactly user, channel, agents, name, size, sha256', async () => {
    const { runtime, spaces, logger } = await ready();
    const up = await spaces.upload({
      channel: 'lab',
      user: 'alice',
      body: body([
        { name: 'a.txt', content: Buffer.from('a') },
        { name: 'b.txt', content: Buffer.from('bb') },
      ]).iterable,
    });
    if (!up.ok) throw new Error(up.detail);
    spaces.claim('lab', up.answer.upload);
    spaces.used('lab', up.answer.upload, { user: 'alice', agents: ['hewo-1', 'hewo-2'] });
    // The space's creation, then one record per file: the upload and its claim log nothing.
    expect(logger.entries).toEqual([
      CREATED,
      {
        level: 'info',
        event: 'files.attached',
        fields: {
          user: 'alice',
          channel: 'lab',
          agents: ['hewo-1', 'hewo-2'],
          name: 'a.txt',
          size: 1,
          sha256: sha('a'),
        },
      },
      {
        level: 'info',
        event: 'files.attached',
        fields: {
          user: 'alice',
          channel: 'lab',
          agents: ['hewo-1', 'hewo-2'],
          name: 'b.txt',
          size: 2,
          sha256: sha('bb'),
        },
      },
    ]);
    expect(runtime.calls).toEqual(UPLOAD_CALLS);
  });
});

/** What a refused download of lab's out.txt logs, naming the rule. */
const refusedDownload = (rule: string) => ({
  level: 'error',
  event: 'files.refused',
  fields: { channel: 'lab', reason: 'download_refused', name: 'out.txt', error: new Error(rule) },
});

describe('returning files (R12, R12a, A6)', () => {
  const ret = (spaces: ChannelFileSpaces, paths: string[]) =>
    spaces.returnFiles({ channel: 'lab', conversation: 'c1', user: 'alice', handle: 'hewo-1', paths });

  it('copies out a top-level file and an attachment by its folder, records each for download, and logs files.returned', async () => {
    const { runtime, spaces, logger } = await ready();
    const entries = present(runtime.volumes.get(VOLUME), 'the lab volume').entries;
    entries.set('out.txt', file('result\n'));
    entries.set('upload-0123456789abcdef', { type: 'dir', owner: '1000:1000' });
    entries.set('upload-0123456789abcdef/report.pdf', file(Buffer.alloc(1_000_000, 3)));
    entries.set('upload-0123456789abcdef/other.txt', file('other'));
    const report = Buffer.alloc(1_000_000, 3);
    const result = await ret(spaces, ['/channel/out.txt', '/channel/upload-0123456789abcdef/report.pdf']);
    // Each record's id: randomFrom's counts 1 and 2, after the space's label.
    const reportId = draw(2, 16);
    expect(result).toEqual({
      ok: true,
      files: [
        { id: draw(1, 16), name: 'out.txt', size: 7, sha256: sha('result\n') },
        { id: reportId, name: 'report.pdf', size: 1_000_000, sha256: sha(report) },
      ],
    });
    expect(runtime.calls).toEqual([
      `copyOut ${HOLDER} /channel/out.txt`,
      `copyOut ${HOLDER} /channel/upload-0123456789abcdef`,
    ]);
    const logged = [
      CREATED,
      {
        level: 'info',
        event: 'files.returned',
        fields: { user: 'alice', channel: 'lab', handle: 'hewo-1', name: 'out.txt', size: 7, sha256: sha('result\n') },
      },
      {
        level: 'info',
        event: 'files.returned',
        fields: {
          user: 'alice',
          channel: 'lab',
          handle: 'hewo-1',
          name: 'report.pdf',
          size: 1_000_000,
          sha256: sha(report),
        },
      },
    ];
    expect(logger.entries).toEqual(logged);
    const { sink, calls, bytes } = recordingSink();
    expect(await spaces.download(reportId, sink)).toEqual({ ok: true });
    // begin once, with the record's name and size (the route's Content-Length), before any byte. The fake gives the
    // folder's tar in 4,096-byte chunks, and report.pdf's data begins at byte 2,048 (the folder's header, other.txt's
    // header and its one block, report.pdf's header): 2,048 bytes, 243 chunks of 4,096, then 2,624. Each write holds
    // back the last byte so far, written alone once the sha256 is the record's (R12a).
    expect(calls).toEqual([
      ['begin', { name: 'report.pdf', size: 1_000_000 }],
      ['write', 2_047],
      ...Array.from({ length: 243 }, () => ['write', 4_096]),
      ['write', 2_624],
      ['write', 1],
    ]);
    expect(Buffer.concat(bytes).equals(report)).toBe(true);
    // The copy is bounded by the file's own size, not docker's fixed 60 s (A12 of 2026-11-30: a 150 MB return could
    // never finish in 60 s through a 10 Mbit/s upload, which paces the copy).
    expect(runtime.copyOutBounds.at(-1)).toBe(`/channel/upload-0123456789abcdef ${String(downloadBoundMs(1_000_000))}`);
    // out.txt's record downloads too: its tar's one chunk, its 7 bytes but the last written, then the last.
    const out = recordingSink();
    expect(await spaces.download(draw(1, 16), out.sink)).toEqual({ ok: true });
    expect([out.calls, Buffer.concat(out.bytes).toString()]).toEqual([
      [
        ['begin', { name: 'out.txt', size: 7 }],
        ['write', 6],
        ['write', 1],
      ],
      'result\n',
    ]);
    // Each download copies its own file out again.
    expect(runtime.calls).toEqual([
      `copyOut ${HOLDER} /channel/out.txt`,
      `copyOut ${HOLDER} /channel/upload-0123456789abcdef`,
      `copyOut ${HOLDER} /channel/upload-0123456789abcdef`,
      `copyOut ${HOLDER} /channel/out.txt`,
    ]);
    expect(logger.entries).toEqual(logged);
  });

  it('answers within 20 s of its start, the lock’s wait and every copy counted: a copy out still running then is refused “no answer within 20000 ms” (R12)', async () => {
    // withTimeout's bound is AbortSignal.timeout's, which the fake clock does not drive: here the fake clock does.
    const timeouts = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
      const bound = new AbortController();
      setTimeout(() => {
        bound.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
      }, ms);
      return bound.signal;
    });
    const { runtime, spaces, logger } = await ready();
    const entries = present(runtime.volumes.get(VOLUME), 'the lab volume').entries;
    entries.set('a.txt', file('a'));
    entries.set('b.txt', file('b'));
    const copyOut = runtime.copyOut.bind(runtime);
    // A snapshot's copy out holds the lock for 8 s; a.txt's copy out takes 10 s; b.txt's never answers on its own.
    const takesMs: Record<string, number> = { '/channel': 8_000, '/channel/a.txt': 10_000 };
    runtime.copyOut = async (name, path, onChunk, signal) => {
      if (path === '/channel/b.txt') {
        runtime.calls.push(`copyOut ${name} ${path}`);
        return hangs(signal);
      }
      await takes(present(takesMs[path], `how long ${path} takes`), signal);
      return copyOut(name, path, onChunk, signal);
    };
    const snapshot = watch(spaces.snapshot('lab', () => () => Promise.resolve('more'), new AbortController().signal));
    await vi.advanceTimersByTimeAsync(0);
    const returning = watch(ret(spaces, ['/channel/a.txt', '/channel/b.txt']));
    await vi.advanceTimersByTimeAsync(8_000);
    // The lock is the return's after 8 s of its 20.
    expect([snapshot, returning.settled]).toEqual([{ settled: true, value: { ok: true } }, false]);
    await vi.advanceTimersByTimeAsync(11_999);
    expect(returning.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(returning).toEqual({
      settled: true,
      value: { ok: false, file: '/channel/b.txt', rule: 'no answer within 20000 ms' },
    });
    expect(timeouts.mock.calls).toEqual([[20_000]]);
    expect(runtime.calls).toEqual([
      `copyOut ${HOLDER} /channel`,
      `copyOut ${HOLDER} /channel/a.txt`,
      `copyOut ${HOLDER} /channel/b.txt`,
    ]);
    expect(logger.entries).toEqual([
      CREATED,
      {
        level: 'error',
        event: 'files.refused',
        fields: {
          channel: 'lab',
          reason: 'file_refused',
          name: 'b.txt',
          error: new Error('no answer within 20000 ms'),
        },
      },
    ]);
  });

  it('refuses the whole reply for a link, a folder replaced by a link, another folder, a linked folder, a subfolder, a dot name, outside paths, 25,000,001 bytes, and 0 or 11 files', async () => {
    const { runtime, spaces, logger } = await ready();
    const entries = present(runtime.volumes.get(VOLUME), 'the lab volume').entries;
    entries.set('ok.txt', file('fine'));
    entries.set('p', { type: 'link', target: '/etc/hosts' });
    entries.set('upload-aaaaaaaaaaaaaaaa', { type: 'link', target: '/etc' });
    entries.set('other', { type: 'dir', owner: '1000:1000' });
    entries.set('other/x.txt', file('x'));
    entries.set('d', { type: 'link', target: '/etc' });
    entries.set('sub', { type: 'dir', owner: '1000:1000' });
    entries.set('sub/x.txt', file('x'));
    entries.set('.hidden', file('h'));
    entries.set('big', file(Buffer.alloc(25_000_001)));
    // An attachment's folder in which an agent planted a link: the folder's other entries pass the same entry rules.
    entries.set('upload-cccccccccccccccc', { type: 'dir', owner: '1000:1000' });
    entries.set('upload-cccccccccccccccc/report.pdf', file('pdf'));
    entries.set('upload-cccccccccccccccc/evil', { type: 'link', target: '/etc' });
    const link = 'a link, a hard link or a special file is never returned';
    const notAnUpload = "a file in a folder that is not an upload's (/channel/upload-<16 hex>/<name>)";
    // The paths, the one refused, its name as files.refused gives it, and the rule it breaks.
    const cases: [string[], string, string, string][] = [
      [
        ['/channel/upload-cccccccccccccccc/report.pdf'],
        '/channel/upload-cccccccccccccccc/report.pdf',
        'report.pdf',
        `upload-cccccccccccccccc/evil: ${link}`,
      ],
      [['/channel/ok.txt', '/channel/p'], '/channel/p', 'p', `p: ${link}`],
      [
        ['/channel/upload-aaaaaaaaaaaaaaaa/passwd'],
        '/channel/upload-aaaaaaaaaaaaaaaa/passwd',
        'passwd',
        `upload-aaaaaaaaaaaaaaaa: ${link}`,
      ],
      [['/channel/other/x.txt'], '/channel/other/x.txt', 'x.txt', notAnUpload],
      [['/channel/d/passwd'], '/channel/d/passwd', 'passwd', notAnUpload],
      [['/channel/sub/x.txt'], '/channel/sub/x.txt', 'x.txt', notAnUpload],
      [['/channel/.hidden'], '/channel/.hidden', '.hidden', 'a returned name may not begin with ".", or a folder'],
      [['/etc/passwd'], '/etc/passwd', 'passwd', 'not a path in /channel'],
      [['/workspace/x'], '/workspace/x', 'x', 'not a path in /channel'],
      [['/channel/big'], '/channel/big', 'big', 'big: over 25000000 bytes'],
      [
        Array.from({ length: 11 }, () => '/channel/ok.txt'),
        '/channel/ok.txt',
        'ok.txt',
        'a reply returns 1 to 10 files, not 11',
      ],
      // A reply naming no file names none in its refusal either.
      [[], '', '', 'a reply returns 1 to 10 files, not 0'],
    ];
    for (const [paths, refused, , rule] of cases)
      expect(await ret(spaces, paths), paths.join(' ')).toEqual({ ok: false, file: refused, rule });
    // One files.refused per reply, with no user; nothing returned.
    expect(logger.entries).toEqual([
      CREATED,
      ...cases.map(([, , name, rule]) => ({
        level: 'error',
        event: 'files.refused',
        fields: { channel: 'lab', reason: 'file_refused', name, error: new Error(rule) },
      })),
    ]);
    // Only the paths that pass the path rules are copied out.
    expect(runtime.calls).toEqual([
      `copyOut ${HOLDER} /channel/upload-cccccccccccccccc`,
      `copyOut ${HOLDER} /channel/ok.txt`,
      `copyOut ${HOLDER} /channel/p`,
      `copyOut ${HOLDER} /channel/upload-aaaaaaaaaaaaaaaa`,
      `copyOut ${HOLDER} /channel/big`,
    ]);
  });

  it('a return that waits 10 s for the lock fails file_refused, copying nothing', async () => {
    const { runtime, spaces, logger } = await ready();
    present(runtime.volumes.get(VOLUME), 'the lab volume').entries.set('out.txt', file('x'));
    runtime.onCopyIn = async () => new Promise(() => undefined);
    void spaces.upload({ channel: 'lab', user: 'u', body: body([{ name: 'a', content: Buffer.from('a') }]).iterable });
    await vi.advanceTimersByTimeAsync(5);
    const returned = watch(ret(spaces, ['/channel/out.txt']));
    await vi.advanceTimersByTimeAsync(9_999);
    expect(returned.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(returned).toEqual({
      settled: true,
      value: { ok: false, file: '/channel/out.txt', rule: 'the space was busy for 10000 ms' },
    });
    // The upload's measurement and copy alone.
    expect(runtime.calls).toEqual([MEASURE, `copyIn ${HOLDER}`, `copyIn ${HOLDER} input ended, end blocks present`]);
    // file_refused is the log's: the answer carries no reason.
    expect(logger.entries).toEqual([
      CREATED,
      {
        level: 'error',
        event: 'files.refused',
        fields: {
          channel: 'lab',
          reason: 'file_refused',
          name: 'out.txt',
          error: new Error('the space was busy for 10000 ms'),
        },
      },
    ]);
  });

  it('refuses a return to a channel with no space, and a new one once the daemon stops, copying nothing', async () => {
    const { runtime, spaces, logger } = await ready();
    present(runtime.volumes.get(VOLUME), 'the lab volume').entries.set('out.txt', file('x'));
    expect(
      await spaces.returnFiles({
        channel: 'other',
        conversation: 'c1',
        user: 'alice',
        handle: 'hewo-1',
        paths: ['/channel/out.txt'],
      }),
    ).toEqual({ ok: false, file: '/channel/out.txt', rule: 'channel other has no file space' });
    spaces.stop();
    expect(await ret(spaces, ['/channel/out.txt'])).toEqual({
      ok: false,
      file: '/channel/out.txt',
      rule: 'the daemon is stopping',
    });
    expect(runtime.calls).toEqual([]);
    expect(logger.entries).toEqual([
      CREATED,
      {
        level: 'error',
        event: 'files.refused',
        fields: {
          channel: 'other',
          reason: 'file_refused',
          name: 'out.txt',
          error: new Error('channel other has no file space'),
        },
      },
      {
        level: 'error',
        event: 'files.refused',
        fields: { channel: 'lab', reason: 'file_refused', name: 'out.txt', error: new Error('the daemon is stopping') },
      },
    ]);
  });

  it("refuses a file not in the space, a copy that fails otherwise (naming its error), a folder named as a file, a path more than one folder deep, an upload's folder that is not a folder, an attachment its folder does not hold, and an attachment's name R13 refuses", async () => {
    const { runtime, spaces, logger } = await ready();
    const entries = present(runtime.volumes.get(VOLUME), 'the lab volume').entries;
    entries.set('denied.txt', file('x'));
    entries.set('results', { type: 'dir', owner: '1000:1000' });
    entries.set('results/r.txt', file('r'));
    entries.set('upload-dddddddddddddddd', file('a file where a folder should be'));
    entries.set('upload-ffffffffffffffff', { type: 'dir', owner: '1000:1000' });
    entries.set('upload-ffffffffffffffff/other.pdf', file('other'));
    const denied = `docker cp ${HOLDER}:/channel/denied.txt - exited 1: Error response from daemon: permission denied`;
    runtime.onCopy = (_name, path) =>
      Promise.resolve(path === '/channel/denied.txt' ? { ok: false, detail: denied } : undefined);
    const cases: [string, string][] = [
      ['/channel/missing.txt', 'no such file in the space'],
      ['/channel/denied.txt', denied],
      ['/channel/results', 'results: not a regular file'],
      ['/channel/upload-dddddddddddddddd/x/y.txt', 'a path more than one folder deep'],
      ['/channel/upload-dddddddddddddddd/report.pdf', "upload-dddddddddddddddd: the upload's folder is not a folder"],
      // The folder holds other.pdf alone: its copy ends with no entry of that name.
      ['/channel/upload-ffffffffffffffff/missing.pdf', 'no such file in the space'],
      ['/channel/upload-ffffffffffffffff/.hidden', 'a returned name may not begin with "."'],
    ];
    for (const [path, rule] of cases) expect(await ret(spaces, [path]), path).toEqual({ ok: false, file: path, rule });
    expect(runtime.calls).toEqual([
      `copyOut ${HOLDER} /channel/missing.txt`,
      `copyOut ${HOLDER} /channel/denied.txt`,
      `copyOut ${HOLDER} /channel/results`,
      `copyOut ${HOLDER} /channel/upload-dddddddddddddddd`,
      `copyOut ${HOLDER} /channel/upload-ffffffffffffffff`,
    ]);
    const refusal = (name: string, rule: string) => ({
      level: 'error',
      event: 'files.refused',
      fields: { channel: 'lab', reason: 'file_refused', name, error: new Error(rule) },
    });
    expect(logger.entries).toEqual([
      CREATED,
      refusal('missing.txt', 'no such file in the space'),
      refusal('denied.txt', denied),
      refusal('results', 'results: not a regular file'),
      refusal('y.txt', 'a path more than one folder deep'),
      refusal('report.pdf', "upload-dddddddddddddddd: the upload's folder is not a folder"),
      refusal('missing.pdf', 'no such file in the space'),
      refusal('.hidden', 'a returned name may not begin with "."'),
    ]);
  });

  it("refuses a copy out that holds a second entry beside a top-level file, or two entries of the attachment's name in its folder", async () => {
    const { runtime, spaces, logger } = await ready();
    const folder = 'upload-eeeeeeeeeeeeeeee';
    const tars: Record<string, Buffer> = {
      '/channel/out.txt': Buffer.concat([
        tarFile('out.txt', Buffer.from('one'), 1),
        tarFile('extra.txt', Buffer.from('two'), 1),
        Buffer.alloc(1024),
      ]),
      [`/channel/${folder}`]: Buffer.concat([
        tarDirectory(folder, 1),
        tarFile(`${folder}/r.pdf`, Buffer.from('one'), 1),
        tarFile(`${folder}/r.pdf`, Buffer.from('two'), 1),
        Buffer.alloc(1024),
      ]),
    };
    runtime.copyOut = async (name, path, onChunk) => {
      runtime.calls.push(`copyOut ${name} ${path}`);
      await onChunk(present(tars[path], `the tar of ${path}`));
      return { ok: true };
    };
    expect(await ret(spaces, ['/channel/out.txt'])).toEqual({
      ok: false,
      file: '/channel/out.txt',
      rule: 'extra.txt: more than one entry',
    });
    expect(await ret(spaces, [`/channel/${folder}/r.pdf`])).toEqual({
      ok: false,
      file: `/channel/${folder}/r.pdf`,
      rule: `${folder}/r.pdf: more than one entry of that name`,
    });
    expect(runtime.calls).toEqual([`copyOut ${HOLDER} /channel/out.txt`, `copyOut ${HOLDER} /channel/${folder}`]);
    // Each refusal names the file the reply named; its error, the entry and the rule.
    expect(logger.entries).toEqual([
      CREATED,
      {
        level: 'error',
        event: 'files.refused',
        fields: {
          channel: 'lab',
          reason: 'file_refused',
          name: 'out.txt',
          error: new Error('extra.txt: more than one entry'),
        },
      },
      {
        level: 'error',
        event: 'files.refused',
        fields: {
          channel: 'lab',
          reason: 'file_refused',
          name: 'r.pdf',
          error: new Error(`${folder}/r.pdf: more than one entry of that name`),
        },
      },
    ]);
  });

  it("the daemon's stop during a return's copy out refuses it 'the daemon is stopping'; a copy out that throws otherwise fails the return loudly, its lock released", async () => {
    const { runtime, spaces, logger } = await ready();
    present(runtime.volumes.get(VOLUME), 'the lab volume').entries.set('out.txt', file('x'));
    runtime.onCopy = () =>
      new Promise((resolve) =>
        setTimeout(() => {
          resolve(undefined);
        }, 1_000),
      );
    const returning = ret(spaces, ['/channel/out.txt']);
    await vi.advanceTimersByTimeAsync(10);
    expect(runtime.calls).toEqual([`copyOut ${HOLDER} /channel/out.txt`]);
    spaces.stop();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await returning).toEqual({ ok: false, file: '/channel/out.txt', rule: 'the daemon is stopping' });
    expect([runtime.calls, logger.entries]).toEqual([
      [`copyOut ${HOLDER} /channel/out.txt`],
      [
        CREATED,
        {
          level: 'error',
          event: 'files.refused',
          fields: {
            channel: 'lab',
            reason: 'file_refused',
            name: 'out.txt',
            error: new Error('the daemon is stopping'),
          },
        },
      ],
    ]);

    const t = await ready();
    present(t.runtime.volumes.get(VOLUME), 'the lab volume').entries.set('out.txt', file('x'));
    const copyOut = t.runtime.copyOut.bind(t.runtime);
    const spawn = new Error('spawn docker EAGAIN');
    t.runtime.copyOut = (name, path) => {
      t.runtime.calls.push(`copyOut ${name} ${path}`);
      return Promise.reject(spawn);
    };
    expect(await ret(t.spaces, ['/channel/out.txt']).catch((e: unknown) => e)).toBe(spawn);
    t.runtime.copyOut = copyOut;
    // The lock was released: the next return takes it. The failed one drew no id.
    expect(await ret(t.spaces, ['/channel/out.txt'])).toEqual({
      ok: true,
      files: [{ id: draw(1, 16), name: 'out.txt', size: 1, sha256: sha('x') }],
    });
    // The thrown error is the caller's to log: the unit logs only the return that succeeded.
    expect([t.runtime.calls, t.logger.entries]).toEqual([
      [`copyOut ${HOLDER} /channel/out.txt`, `copyOut ${HOLDER} /channel/out.txt`],
      [
        CREATED,
        {
          level: 'info',
          event: 'files.returned',
          fields: { user: 'alice', channel: 'lab', handle: 'hewo-1', name: 'out.txt', size: 1, sha256: sha('x') },
        },
      ],
    ]);
  });

  it("a return waiting for the lock when the daemon stops is refused 'the daemon is stopping', copying nothing", async () => {
    const { runtime, spaces, logger } = await ready();
    present(runtime.volumes.get(VOLUME), 'the lab volume').entries.set('out.txt', file('x'));
    // A snapshot holds the lock: its copy out never answers.
    runtime.onCopy = () => new Promise(() => undefined);
    void spaces.snapshot('lab', () => () => Promise.resolve('more'), new AbortController().signal);
    await vi.advanceTimersByTimeAsync(0);
    const returning = ret(spaces, ['/channel/out.txt']);
    await vi.advanceTimersByTimeAsync(10);
    spaces.stop();
    expect(await returning).toEqual({ ok: false, file: '/channel/out.txt', rule: 'the daemon is stopping' });
    expect(runtime.calls).toEqual([`copyOut ${HOLDER} /channel`]);
    expect(logger.entries).toEqual([
      CREATED,
      {
        level: 'error',
        event: 'files.refused',
        fields: { channel: 'lab', reason: 'file_refused', name: 'out.txt', error: new Error('the daemon is stopping') },
      },
    ]);
  });

  it('a download of a file changed after the reply ends one byte short, refused; an unknown id and the 1,001st-oldest are unknown', async () => {
    const { runtime, spaces, logger } = await ready();
    const entries = present(runtime.volumes.get(VOLUME), 'the lab volume').entries;
    entries.set('out.txt', file('original'));
    const returned = (id: string, content: string) => ({
      ok: true,
      files: [{ id, name: 'out.txt', size: content.length, sha256: sha(content) }],
    });
    const returnedRecord = (content: string) => ({
      level: 'info',
      event: 'files.returned',
      fields: {
        user: 'alice',
        channel: 'lab',
        handle: 'hewo-1',
        name: 'out.txt',
        size: content.length,
        sha256: sha(content),
      },
    });
    // The record's id: randomFrom's count 1, after the space's label.
    const firstId = draw(1, 16);
    expect(await ret(spaces, ['/channel/out.txt'])).toEqual(returned(firstId, 'original'));
    entries.set('out.txt', file('changed!'));
    const changed = recordingSink();
    const rule = `the file changed since the reply: 8 bytes, sha256 ${sha('changed!')}`;
    expect(await spaces.download(firstId, changed.sink)).toEqual({ ok: false, reason: 'refused', rule });
    // begin with the record's name and size, then every byte but the last: the sha256 differs, so it is held back.
    expect(changed.calls).toEqual([
      ['begin', { name: 'out.txt', size: 8 }],
      ['write', 7],
    ]);
    expect(Buffer.concat(changed.bytes).toString()).toBe('changed');
    const refusedDownload = {
      level: 'error',
      event: 'files.refused',
      fields: { channel: 'lab', reason: 'download_refused', name: 'out.txt', error: new Error(rule) },
    };
    expect(logger.entries).toEqual([CREATED, returnedRecord('original'), refusedDownload]);
    const unknown = recordingSink();
    expect(await spaces.download('0'.repeat(32), unknown.sink)).toEqual({
      ok: false,
      reason: 'unknown',
      rule: `no returned file ${'0'.repeat(32)}`,
    });
    expect(unknown.calls).toEqual([]);
    // The i-th later return's id: randomFrom's count 2 + i.
    for (let i = 0; i < RETURNED_MAX_RECORDS; i++)
      expect(await ret(spaces, ['/channel/out.txt'])).toEqual(returned(draw(2 + i, 16), 'changed!'));
    const dropped = recordingSink();
    expect(await spaces.download(firstId, dropped.sink)).toEqual({
      ok: false,
      reason: 'unknown',
      rule: `no returned file ${firstId}`,
    });
    expect(dropped.calls).toEqual([]);
    expect(logger.entries).toEqual([
      CREATED,
      returnedRecord('original'),
      refusedDownload,
      ...Array.from({ length: RETURNED_MAX_RECORDS }, () => returnedRecord('changed!')),
    ]);
    // The first return, its download, and the 1,000 later returns each copied out.txt out; the unknown and the
    // dropped ids copied nothing.
    expect(runtime.calls).toEqual(
      Array.from({ length: 2 + RETURNED_MAX_RECORDS }, () => `copyOut ${HOLDER} /channel/out.txt`),
    );
  }, 30_000);

  it('returns and downloads a file of 0 bytes: its record 0 bytes and the empty sha256, its sink begun and given nothing', async () => {
    const { runtime, spaces, logger } = await ready();
    present(runtime.volumes.get(VOLUME), 'the lab volume').entries.set('empty.txt', file(''));
    // The record's id: randomFrom's count 1, after the space's label.
    const id = draw(1, 16);
    expect(await ret(spaces, ['/channel/empty.txt'])).toEqual({
      ok: true,
      files: [{ id, name: 'empty.txt', size: 0, sha256: sha('') }],
    });
    const { sink, calls, bytes } = recordingSink();
    expect(await spaces.download(id, sink)).toEqual({ ok: true });
    // begin, from the file's entry, with no byte to hold back or write.
    expect([calls, bytes]).toEqual([[['begin', { name: 'empty.txt', size: 0 }]], []]);
    expect(runtime.calls).toEqual([`copyOut ${HOLDER} /channel/empty.txt`, `copyOut ${HOLDER} /channel/empty.txt`]);
    expect(logger.entries).toEqual([
      CREATED,
      {
        level: 'info',
        event: 'files.returned',
        fields: { user: 'alice', channel: 'lab', handle: 'hewo-1', name: 'empty.txt', size: 0, sha256: sha('') },
      },
    ]);
  });

  it('a download its reader ends during the copy is refused “the reader ended the download”, its sink given nothing more; one the daemon’s stop ends is refused “the daemon is stopping”', async () => {
    const { runtime, spaces, logger } = await ready();
    const content = Buffer.alloc(10_000, 5);
    present(runtime.volumes.get(VOLUME), 'the lab volume').entries.set('out.txt', file(content));
    const id = draw(1, 16);
    expect(await ret(spaces, ['/channel/out.txt'])).toEqual({
      ok: true,
      files: [{ id, name: 'out.txt', size: 10_000, sha256: sha(content) }],
    });
    // The reader hangs up as the first chunk is written (the route's abort): the copy out stops before the next.
    const reader = new AbortController();
    const hungUp = recordingSink();
    const sink: DownloadSink = {
      begin: (file) => {
        hungUp.sink.begin(file);
      },
      write: async (chunk) => {
        await hungUp.sink.write(chunk);
        reader.abort(new Error('the reader hung up'));
      },
    };
    expect(await spaces.download(id, sink, reader.signal)).toEqual({
      ok: false,
      reason: 'refused',
      rule: 'the reader ended the download',
    });
    // The fake's first chunk of 4,096 bytes: the header, then 3,584 bytes of data, all but the last written.
    expect(hungUp.calls).toEqual([
      ['begin', { name: 'out.txt', size: 10_000 }],
      ['write', 3_583],
    ]);
    // The daemon's stop during a download's copy out, before its first chunk.
    runtime.onCopy = () =>
      new Promise((resolve) =>
        setTimeout(() => {
          resolve(undefined);
        }, 1_000),
      );
    const stopped = recordingSink();
    const downloading = watch(spaces.download(id, stopped.sink));
    await vi.advanceTimersByTimeAsync(10);
    spaces.stop();
    await vi.advanceTimersByTimeAsync(1_000);
    expect([downloading, stopped.calls]).toEqual([
      { settled: true, value: { ok: false, reason: 'refused', rule: 'the daemon is stopping' } },
      [],
    ]);
    expect(runtime.calls).toEqual([
      `copyOut ${HOLDER} /channel/out.txt`,
      `copyOut ${HOLDER} /channel/out.txt`,
      `copyOut ${HOLDER} /channel/out.txt`,
    ]);
    expect(logger.entries).toEqual([
      CREATED,
      {
        level: 'info',
        event: 'files.returned',
        fields: {
          user: 'alice',
          channel: 'lab',
          handle: 'hewo-1',
          name: 'out.txt',
          size: 10_000,
          sha256: sha(content),
        },
      },
      // The reader's own end, once it was given bytes, is ordinary (debt Y14): an event of its own, and no error.
      {
        level: 'info',
        event: 'files.download_ended',
        fields: { channel: 'lab', name: 'out.txt', sent: 3_583, size: 10_000 },
      },
      refusedDownload('the daemon is stopping'),
    ]);
  });

  it('a reader that gives up before it is given a byte, and a copy that fails as the reader leaves, are errors: the daemon did not serve the file', async () => {
    const { runtime, spaces, logger } = await ready();
    present(runtime.volumes.get(VOLUME), 'the lab volume').entries.set('out.txt', file(Buffer.alloc(10_000, 5)));
    const id = draw(1, 16);
    expect(await ret(spaces, ['/channel/out.txt'])).toMatchObject({ ok: true });
    const before = logger.entries.length;
    // docker never answers the copy, and the reader's own bound ends its wait.
    const waited = new AbortController();
    runtime.onCopying = () => {
      waited.abort(new Error('the reader hung up'));
    };
    const nothing = recordingSink();
    expect(await spaces.download(id, nothing.sink, waited.signal)).toEqual({
      ok: false,
      reason: 'refused',
      rule: 'the reader ended the download',
    });
    expect(nothing.calls).toEqual([]);
    expect(logger.entries.slice(before)).toEqual([refusedDownload('the reader ended the download')]);
    // The copy itself fails while a reader given bytes is already gone: its own failure is what is logged.
    runtime.onCopying = () => undefined;
    const gone = new AbortController();
    const cut = recordingSink();
    const failing: DownloadSink = {
      begin: () => undefined,
      write: async (chunk) => {
        await cut.sink.write(chunk);
        gone.abort(new Error('the reader hung up'));
        throw new Error('docker cp was killed by SIGKILL');
      },
    };
    expect(await spaces.download(id, failing, gone.signal)).toMatchObject({ ok: false, reason: 'refused' });
    expect(cut.calls).toEqual([['write', 3_583]]);
    expect(logger.entries.slice(before + 1)).toEqual([refusedDownload('docker cp was killed by SIGKILL')]);
  });

  it("a return's copy out holds the channel's lock: an upload behind it measures only once the copy is done", async () => {
    const { runtime, spaces, logger } = await ready();
    present(runtime.volumes.get(VOLUME), 'the lab volume').entries.set('out.txt', file('result\n'));
    let release!: () => void;
    runtime.onCopy = (_name, path) =>
      path === '/channel/out.txt'
        ? new Promise((resolve) => {
            release = () => {
              resolve(undefined);
            };
          })
        : Promise.resolve(undefined);
    const returning = watch(ret(spaces, ['/channel/out.txt']));
    await vi.advanceTimersByTimeAsync(0);
    const uploading = watch(
      spaces.upload({
        channel: 'lab',
        user: 'alice',
        body: body([{ name: 'a.txt', content: Buffer.from('a') }]).iterable,
      }),
    );
    await vi.advanceTimersByTimeAsync(5_000);
    // The copy out holds the lock: the upload waits, unmeasured.
    expect([returning.settled, uploading.settled, runtime.calls]).toEqual([
      false,
      false,
      [`copyOut ${HOLDER} /channel/out.txt`],
    ]);
    release();
    await vi.advanceTimersByTimeAsync(0);
    // The return's record draws its id (count 1) as it releases the lock; the upload's folder and id follow (2, 3).
    expect([returning, uploading]).toEqual([
      {
        settled: true,
        value: { ok: true, files: [{ id: draw(1, 16), name: 'out.txt', size: 7, sha256: sha('result\n') }] },
      },
      { settled: true, value: accepted(2, 3, [['a.txt', Buffer.from('a')]]) },
    ]);
    expect(runtime.calls).toEqual([`copyOut ${HOLDER} /channel/out.txt`, ...UPLOAD_CALLS]);
    expect(logger.entries).toEqual([
      CREATED,
      {
        level: 'info',
        event: 'files.returned',
        fields: { user: 'alice', channel: 'lab', handle: 'hewo-1', name: 'out.txt', size: 7, sha256: sha('result\n') },
      },
    ]);
  });
});

describe("a persisted channel's snapshot (R15, A12)", () => {
  /** The entry names of a snapshot's copy, in order, as its push reads them. */
  function namesOf(): { names: string[]; parser: TarParser } {
    const names: string[] = [];
    const parser = new TarParser({
      entry: (h: TarHeader) => {
        names.push(h.name);
        return Promise.resolve(undefined);
      },
      data: () => Promise.resolve(),
      entryEnd: () => Promise.resolve(undefined),
      end: () => Promise.resolve(),
    });
    return { names, parser };
  }

  it('leaves out the folder and records of every upload no posted message named — answered but unused, failed, rollback failed, aborted — and keeps a used one', async () => {
    const { runtime, spaces, logger } = await ready();
    const volume = present(runtime.volumes.get(VOLUME), 'the lab volume');
    const send = (name: string, content: string) =>
      spaces.upload({ channel: 'lab', user: 'alice', body: body([{ name, content: Buffer.from(content) }]).iterable });
    // Folders and ids are randomFrom's counts in order, after the space's label: a failed upload draws no id.
    expect(await send('kept.txt', 'kept')).toEqual(accepted(1, 2, [['kept.txt', Buffer.from('kept')]]));
    expect(await send('unused.txt', 'u')).toEqual(accepted(3, 4, [['unused.txt', Buffer.from('u')]]));
    expect(spaces.claim('lab', draw(2, 16))).toEqual({
      ok: true,
      attachments: [{ path: '/channel/upload-0000000000000001/kept.txt', size: 4, sha256: sha('kept') }],
    });
    spaces.used('lab', draw(2, 16), { user: 'alice', agents: [] });
    // Each failed copy extracts its folder, as Docker would, before it fails.
    runtime.onCopyIn = async (_n, input) => {
      await applyTar(volume, input.bytes);
      return { kind: 'exited', code: 1, stderr: 'failed after extracting' };
    };
    // A failed copy rolled back: its folder is gone.
    expect(await send('clean.txt', 'c')).toEqual({
      ok: false,
      status: 500,
      reason: 'copy_failed',
      detail: 'the copy into the space failed: docker cp exited 1',
      drain: DRAIN,
    });
    // A failed copy whose rollback failed too: its folder stays in the space.
    runtime.onRollback = () => Promise.resolve({ kind: 'exited', code: 1, stderr: 'cannot' });
    expect(await send('failed.txt', 'f')).toEqual({
      ok: false,
      status: 500,
      reason: 'rollback_failed',
      detail: "the failed copy's folder upload-0000000000000006 could not be removed",
      drain: DRAIN,
    });
    runtime.onRollback = () => Promise.resolve(undefined);
    // A copy the daemon's stop kills once it has extracted its folder: no rollback, the folder stays.
    runtime.onCopyIn = async (_n, input, signal) => {
      await applyTar(volume, input.bytes);
      return hangs(signal);
    };
    const aborted = send('aborted.txt', 'a');
    await vi.advanceTimersByTimeAsync(10);
    spaces.stop();
    expect(await aborted).toEqual({
      ok: false,
      status: 503,
      reason: 'stopping',
      detail: 'the daemon is stopping; the copy was killed',
      drain: DRAIN,
    });
    expect(runtime.rollbacks).toEqual([
      { volume: VOLUME, image: IMAGE, folder: 'upload-0000000000000005' },
      { volume: VOLUME, image: IMAGE, folder: 'upload-0000000000000006' },
    ]);
    const { names, parser } = namesOf();
    let plan: SnapshotPlan | undefined;
    const snap = await spaces.snapshot(
      'lab',
      (given) => {
        plan = given;
        return async (chunk) => (await parser.push(chunk), 'more');
      },
      new AbortController().signal,
    );
    expect(snap).toEqual({ ok: true });
    const taken = present(plan, 'the snapshot plan');
    // The copy holds every folder the space still has: the used one, the unused one, the rollback-failed one and the
    // aborted one. The cleanly rolled back folder 5 is gone.
    expect(names).toEqual([
      'channel/',
      'channel/upload-0000000000000001/',
      'channel/upload-0000000000000001/kept.txt',
      'channel/upload-0000000000000003/',
      'channel/upload-0000000000000003/unused.txt',
      'channel/upload-0000000000000006/',
      'channel/upload-0000000000000006/failed.txt',
      'channel/upload-0000000000000007/',
      'channel/upload-0000000000000007/aborted.txt',
    ]);
    // The save reads past everything of an upload no message named; the root and the used upload's entries are kept.
    expect(names.filter((n) => !taken.skip(n))).toEqual([
      'channel/',
      'channel/upload-0000000000000001/',
      'channel/upload-0000000000000001/kept.txt',
    ]);
    // The rolled-back folder is left out too, should any of it remain.
    expect(taken.skip('channel/upload-0000000000000005/clean.txt')).toBe(true);
    expect(taken.table).toEqual([
      { path: '/channel/upload-0000000000000001/kept.txt', size: 4, sha256: sha('kept'), user: 'alice', time: TIME },
    ]);
    const copied = (exit: string) => [
      MEASURE,
      `copyIn ${HOLDER}`,
      `copyIn ${HOLDER} input ended, end blocks present`,
      ...(exit === '' ? [] : [`copyIn ${HOLDER} exit ${exit}`]),
    ];
    expect(runtime.calls).toEqual([
      ...copied('0'),
      ...copied('0'),
      ...copied('1'),
      `rollback ${VOLUME} upload-0000000000000005`,
      ...copied('1'),
      `rollback ${VOLUME} upload-0000000000000006`,
      ...copied(''),
      `copyOut ${HOLDER} /channel`,
    ]);
    const copyFailed = (folder: string) => ({
      level: 'error',
      event: 'files.copy_failed',
      fields: {
        channel: 'lab',
        volume: VOLUME,
        folder,
        reason: 'exit',
        error: new Error('docker cp exited 1: failed after extracting'),
      },
    });
    expect(logger.entries).toEqual([
      CREATED,
      {
        level: 'info',
        event: 'files.attached',
        fields: { user: 'alice', channel: 'lab', agents: [], name: 'kept.txt', size: 4, sha256: sha('kept') },
      },
      copyFailed('upload-0000000000000005'),
      refusedRecord('copy_failed', 'the copy into the space failed: docker cp exited 1'),
      copyFailed('upload-0000000000000006'),
      {
        level: 'error',
        event: 'files.rollback_failed',
        fields: {
          channel: 'lab',
          volume: VOLUME,
          folder: 'upload-0000000000000006',
          error: new Error('the rollback exited 1: cannot'),
        },
      },
      refusedRecord('rollback_failed', "the failed copy's folder upload-0000000000000006 could not be removed"),
      refusedRecord('stopping', 'the daemon is stopping; the copy was killed'),
    ]);
  });

  it("a snapshot whose signal ends while it waits for the lock is refused, 'the checkpoint ended before the space was free', copying nothing; one whose copy out fails is refused with the copy's detail", async () => {
    const { runtime, spaces, logger } = await ready();
    // An upload holds the lock: its copy never answers.
    runtime.onCopyIn = async () => new Promise(() => undefined);
    void spaces.upload({ channel: 'lab', user: 'u', body: body([{ name: 'a', content: Buffer.from('a') }]).iterable });
    await vi.advanceTimersByTimeAsync(5);
    const checkpoint = new AbortController();
    const started: SnapshotPlan[] = [];
    const waiting = watch(
      spaces.snapshot(
        'lab',
        (given) => {
          started.push(given);
          return () => Promise.resolve('more');
        },
        checkpoint.signal,
      ),
    );
    await vi.advanceTimersByTimeAsync(10);
    expect(waiting.settled).toBe(false);
    checkpoint.abort(new Error('the checkpoint was cancelled'));
    await vi.advanceTimersByTimeAsync(0);
    expect(waiting).toEqual({
      settled: true,
      value: { ok: false, detail: 'the checkpoint ended before the space was free' },
    });
    expect([started, runtime.calls]).toEqual([
      [],
      [MEASURE, `copyIn ${HOLDER}`, `copyIn ${HOLDER} input ended, end blocks present`],
    ]);
    // A snapshot's refusal is its caller's to log (state.save_failed): the unit logs nothing of it.
    expect(logger.entries).toEqual([CREATED]);

    const t = await ready();
    const detail = `docker cp ${HOLDER}:/channel - exited 1: Error response from daemon: No such container`;
    t.runtime.onCopy = () => Promise.resolve({ ok: false, detail });
    expect(await t.spaces.snapshot('lab', () => () => Promise.resolve('more'), new AbortController().signal)).toEqual({
      ok: false,
      detail,
    });
    expect([t.runtime.calls, t.logger.entries]).toEqual([[`copyOut ${HOLDER} /channel`], [CREATED]]);
  });
});

describe('a fill given to a space that exists or is being made (R15; completion review, finding 2)', () => {
  const kept = {
    path: '/channel/kept.txt',
    size: 4,
    sha256: sha(Buffer.from('kept')),
    user: 'alice',
    time: '2026-09-30T00:00:00.000Z',
  };
  /** The saved files' tar: the root and kept.txt. */
  const FILL_TAR = Buffer.concat([
    tarDirectory('channel/', 1),
    tarFile('channel/kept.txt', Buffer.from('kept'), 1),
    Buffer.alloc(1024),
  ]);
  const fill = (): SpaceFill => ({
    archive: async function* () {
      await Promise.resolve();
      yield FILL_TAR;
    },
    table: [kept],
  });
  /** A fill's measurement of the space, then its copy of FILL_TAR. */
  const FILL_CALLS = [
    MEASURE,
    `copyIn ${HOLDER}`,
    `copyIn ${HOLDER} input ended, end blocks present`,
    `copyIn ${HOLDER} exit 0`,
  ];

  it('an existing empty space is filled from it, its table restored', async () => {
    const { runtime, spaces, logger } = await ready();
    expect(await spaces.ensure('lab', IMAGE, fill())).toBe(VOLUME);
    expect(runtime.copyIns).toEqual([{ name: HOLDER, bytes: FILL_TAR, endBlocks: true }]);
    expect(runtime.calls).toEqual(FILL_CALLS);
    expect(Object.fromEntries(present(runtime.volumes.get(VOLUME), 'the lab volume').entries)).toEqual({
      'kept.txt': file('kept'),
    });
    expect(spaces.table('lab')).toEqual([kept]);
    // A fill that succeeds logs nothing.
    expect(logger.entries).toEqual([CREATED]);
  });

  it('a space being created by another call is filled once that creation ends', async () => {
    const { runtime, spaces, logger } = await setup();
    const plain = spaces.ensure('lab', IMAGE);
    const filled = spaces.ensure('lab', IMAGE, fill());
    expect([await filled, await plain]).toEqual([VOLUME, VOLUME]);
    // The creation's root, then the fill.
    const [root, filledFrom, ...more] = runtime.copyIns;
    expect([root?.name, tarEntries(present(root, 'the root copy').bytes), root?.endBlocks, more]).toEqual([
      HOLDER,
      [{ name: 'channel/', type: '5', owner: '1000:1000', mode: '755', size: 0 }],
      true,
      [],
    ]);
    expect(filledFrom).toEqual({ name: HOLDER, bytes: FILL_TAR, endBlocks: true });
    expect(runtime.calls).toEqual([
      `createVolume ${VOLUME}`,
      `volumeLabel ${VOLUME} asha.space`,
      `createHolder ${HOLDER} ${IMAGE} ${VOLUME}`,
      `copyIn ${HOLDER}`,
      `copyIn ${HOLDER} input ended, end blocks present`,
      `copyIn ${HOLDER} exit 0`,
      `copyOut ${HOLDER} /channel`,
      ...FILL_CALLS,
    ]);
    expect(spaces.table('lab')).toEqual([kept]);
    // One creation between the two ensures: files.space_created once.
    expect(logger.entries).toEqual([CREATED]);
  });

  it('an existing space that holds a file refuses it, SpaceHoldsFiles, copying nothing: never dropped silently', async () => {
    const { runtime, spaces, logger } = await ready();
    expect(
      await spaces.upload({
        channel: 'lab',
        user: 'alice',
        body: body([{ name: 'a.txt', content: Buffer.from('a') }]).iterable,
      }),
    ).toEqual(accepted(1, 2, [['a.txt', Buffer.from('a')]]));
    runtime.copyIns.length = 0;
    runtime.calls.length = 0;
    const error = await spaces.ensure('lab', IMAGE, fill()).catch((e: unknown) => e);
    expect(error).toStrictEqual(new SpaceHoldsFiles('lab'));
    expect((error as Error).message).toBe(
      "channel lab's file space already holds files this run put there; the saved files are not filled into it",
    );
    // Measured, and nothing copied.
    expect([runtime.calls, runtime.copyIns]).toEqual([[MEASURE], []]);
    expect(spaces.table('lab')).toEqual([
      { path: `/channel/${FIRST_FOLDER}/a.txt`, size: 1, sha256: sha('a'), user: 'alice', time: TIME },
    ]);
    // SpaceHoldsFiles is thrown to the caller, which logs it: the unit logs nothing of it.
    expect(logger.entries).toEqual([CREATED]);
  });
});

describe('failures that leave nothing behind, and bounded lock waits (R3a, R10, R12a, R15; the R1 code review)', () => {
  const saved = (): SpaceFill => ({
    archive: async function* () {
      await Promise.resolve();
      yield Buffer.concat([
        tarDirectory('channel/', 1),
        tarFile('channel/a.txt', Buffer.from('aaaa'), 1),
        tarFile('channel/b.txt', Buffer.from('bbbb'), 1),
        Buffer.alloc(1024),
      ]);
    },
    table: [],
  });
  const upload = (spaces: ChannelFileSpaces, name = 'a.txt') =>
    spaces.upload({ channel: 'lab', user: 'alice', body: body([{ name, content: Buffer.from('x') }]).iterable });
  const ret = (spaces: ChannelFileSpaces, paths: string[]) =>
    spaces.returnFiles({ channel: 'lab', conversation: 'c1', user: 'alice', handle: 'hewo-1', paths });
  /** A fill's or an upload's measurement and its copy, which exits `exit` (none when the copy rejects or hangs). */
  const copyCalls = (exit?: string) => [
    MEASURE,
    `copyIn ${HOLDER}`,
    `copyIn ${HOLDER} input ended, end blocks present`,
    ...(exit === undefined ? [] : [`copyIn ${HOLDER} exit ${exit}`]),
  ];
  /** A failed fill's files.space_create_failed. */
  const fillFailed = (error: Error, cleanup: string[]) => ({
    level: 'error',
    event: 'files.space_create_failed',
    fields: { channel: 'lab', volume: VOLUME, step: 'fill', error, cleanup },
  });
  const LOCK_BUSY = `the space's lock was busy past ${String(SPACE_LOCK_WAIT_MS)} ms`;

  it('a fill into an existing space that fails after extracting part of the saved files empties the space again, logs files.space_create_failed with its cleanup, and a later fill is accepted (R1-DESIGN-005, R1-DOCS-025)', async () => {
    const { runtime, spaces, logger } = await ready();
    runtime.onCopyIn = async (name, input) => {
      await applyTar(runtime.spaceOf(name), input.bytes);
      return { kind: 'exited', code: 1, stderr: 'Error: no space left on device' };
    };
    const detail = 'docker cp exited 1: Error: no space left on device';
    const error = await spaces.fillIfEmpty('lab', saved()).catch((e: unknown) => e);
    expect(error).toStrictEqual(new FileSpaceUnavailable('lab', 'fill', detail));
    expect(await spaces.usage('lab')).toEqual({
      bytes: 0,
      entries: 0,
      free: 100_000_000_000,
      volumeBytes: 200_000_000_000,
    });
    expect(runtime.calls).toEqual([...copyCalls('1'), `emptySpace ${VOLUME}`, MEASURE]);
    expect(logger.entries).toEqual([CREATED, fillFailed(new Error(detail), [])]);
    runtime.onCopyIn = () => Promise.resolve(undefined);
    expect(await spaces.fillIfEmpty('lab', saved())).toBe(true);
    expect(await spaces.usage('lab')).toEqual({
      bytes: 8,
      entries: 2,
      free: 100_000_000_000,
      volumeBytes: 200_000_000_000,
    });
    expect(Object.fromEntries(present(runtime.volumes.get(VOLUME), 'the lab volume').entries)).toEqual({
      'a.txt': file('aaaa'),
      'b.txt': file('bbbb'),
    });
    expect(runtime.calls.slice(6)).toEqual([...copyCalls('0'), MEASURE]);
    expect(logger.entries).toEqual([CREATED, fillFailed(new Error(detail), [])]);
  });

  it("a failed fill whose emptying fails too names it in files.space_create_failed's cleanup", async () => {
    const { runtime, spaces, logger } = await ready();
    runtime.onCopyIn = () => Promise.resolve({ kind: 'exited', code: 1, stderr: 'boom' });
    runtime.onEmptySpace = () => Promise.resolve({ kind: 'exited', code: 1, stderr: 'rm: cannot remove' });
    const error = await spaces.fillIfEmpty('lab', saved()).catch((e: unknown) => e);
    expect(error).toStrictEqual(new FileSpaceUnavailable('lab', 'fill', 'docker cp exited 1: boom'));
    expect(runtime.calls).toEqual([...copyCalls('1'), `emptySpace ${VOLUME}`]);
    expect(logger.entries).toEqual([
      CREATED,
      fillFailed(new Error('docker cp exited 1: boom'), ['space: emptying it exited 1: rm: cannot remove']),
    ]);
  });

  it('a fill whose copy rejects empties the space and fails step fill with the rejection as its cause; an emptying that rejects too is named in the cleanup', async () => {
    const { runtime, spaces, logger } = await ready();
    const killed = new Error('docker cp - holder:/ was killed by SIGTERM');
    runtime.onCopyIn = () => Promise.reject(killed);
    runtime.onEmptySpace = () => Promise.reject(new Error('spawn docker EAGAIN'));
    const error = await spaces.fillIfEmpty('lab', saved()).catch((e: unknown) => e);
    expect(error).toStrictEqual(new FileSpaceUnavailable('lab', 'fill', killed.message, { cause: killed }));
    expect((error as Error).cause).toBe(killed);
    expect(runtime.calls).toEqual([...copyCalls(), `emptySpace ${VOLUME}`]);
    expect(logger.entries).toEqual([CREATED, fillFailed(killed, ['space: emptying it failed: spawn docker EAGAIN'])]);
    expect(present(logger.entries[1], 'the failure').fields['error']).toBe(killed);
    expect(spaces.table('lab')).toEqual([]);
  });

  it("an unused upload's expiry waits for the lock at most 60 s: past it, its records already dropped, files.rollback_failed names its folder and no rollback runs; one the daemon's stop ends logs nothing", async () => {
    const t = await ready();
    expect(await upload(t.spaces)).toEqual(accepted(1, 2, [['a.txt', Buffer.from('x')]]));
    // A snapshot holds the lock: its copy out never answers.
    t.runtime.onCopy = () => new Promise(() => undefined);
    void t.spaces.snapshot('lab', () => () => Promise.resolve('more'), new AbortController().signal);
    await vi.advanceTimersByTimeAsync(600_000);
    expect([t.spaces.table('lab'), t.logger.entries]).toEqual([[], [CREATED]]);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(t.logger.entries).toEqual([CREATED]);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.logger.entries).toEqual([
      CREATED,
      {
        level: 'error',
        event: 'files.rollback_failed',
        fields: {
          channel: 'lab',
          volume: VOLUME,
          folder: FIRST_FOLDER,
          error: new Error('the lock was busy past 60000 ms'),
        },
      },
    ]);
    expect([t.runtime.rollbacks, t.runtime.calls]).toEqual([[], [...copyCalls('0'), `copyOut ${HOLDER} /channel`]]);
    expect(t.spaces.claim('lab', FIRST_ID)).toEqual({
      ok: false,
      detail: `attachments ${FIRST_ID} is unknown, expired or already used`,
    });

    const s = await ready();
    expect(await upload(s.spaces)).toEqual(accepted(1, 2, [['a.txt', Buffer.from('x')]]));
    s.runtime.onCopy = () => new Promise(() => undefined);
    void s.spaces.snapshot('lab', () => () => Promise.resolve('more'), new AbortController().signal);
    await vi.advanceTimersByTimeAsync(600_000);
    s.spaces.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect([s.runtime.rollbacks, s.runtime.calls, s.logger.entries]).toEqual([
      [],
      [...copyCalls('0'), `copyOut ${HOLDER} /channel`],
      [CREATED],
    ]);
  });

  it('a copy that rejects for any reason but the stop is rolled back, logged files.copy_failed, and answered 500 copy_failed; a snapshot leaves its folder out (R1-DESIGN-006)', async () => {
    const { runtime, spaces, logger } = await ready();
    const killed = new Error('docker cp - holder:/ was killed by SIGTERM');
    runtime.onCopyIn = async (name, input) => {
      await applyTar(runtime.spaceOf(name), input.bytes);
      throw killed;
    };
    const detail = 'the copy into the space failed: docker cp - holder:/ was killed by SIGTERM';
    expect(await upload(spaces)).toEqual({ ok: false, status: 500, reason: 'copy_failed', detail, drain: DRAIN });
    expect(runtime.rollbacks).toEqual([{ volume: VOLUME, image: IMAGE, folder: FIRST_FOLDER }]);
    expect(logger.entries).toEqual([
      CREATED,
      {
        level: 'error',
        event: 'files.copy_failed',
        fields: { channel: 'lab', volume: VOLUME, folder: FIRST_FOLDER, reason: 'error', error: killed },
      },
      refusedRecord('copy_failed', detail),
    ]);
    expect(await spaces.usage('lab')).toEqual({
      bytes: 0,
      entries: 0,
      free: 100_000_000_000,
      volumeBytes: 200_000_000_000,
    });
    let plan: SnapshotPlan | undefined;
    expect(
      await spaces.snapshot(
        'lab',
        (taken) => {
          plan = taken;
          return () => Promise.resolve('more');
        },
        new AbortController().signal,
      ),
    ).toEqual({ ok: true });
    const taken = present(plan, 'the snapshot plan');
    expect([taken.skip(`channel/${FIRST_FOLDER}`), taken.skip(`channel/${FIRST_FOLDER}/a.txt`), taken.table]).toEqual([
      true,
      true,
      [],
    ]);
    expect(runtime.calls).toEqual([
      ...copyCalls(),
      `rollback ${VOLUME} ${FIRST_FOLDER}`,
      MEASURE,
      `copyOut ${HOLDER} /channel`,
    ]);
  });

  it('a rollback that rejects is files.rollback_failed naming channel, volume and folder, and the upload answers 500 rollback_failed; so is an expiry’s (R14; R1-DOCS-008)', async () => {
    const { runtime, spaces, logger } = await ready();
    runtime.onCopyIn = () => Promise.resolve({ kind: 'exited', code: 1, stderr: 'x' });
    const spawn = new Error('spawn docker EAGAIN');
    runtime.onRollback = () => Promise.reject(spawn);
    const detail = `the failed copy's folder ${FIRST_FOLDER} could not be removed`;
    expect(await upload(spaces)).toEqual({ ok: false, status: 500, reason: 'rollback_failed', detail, drain: DRAIN });
    const rollbackFailed = (folder: string) => ({
      level: 'error',
      event: 'files.rollback_failed',
      fields: { channel: 'lab', volume: VOLUME, folder, error: spawn },
    });
    const refusal = [
      CREATED,
      {
        level: 'error',
        event: 'files.copy_failed',
        fields: {
          channel: 'lab',
          volume: VOLUME,
          folder: FIRST_FOLDER,
          reason: 'exit',
          error: new Error('docker cp exited 1: x'),
        },
      },
      rollbackFailed(FIRST_FOLDER),
      refusedRecord('rollback_failed', detail),
    ];
    expect(logger.entries).toEqual(refusal);
    // An unused upload's expiry, its rollback rejecting: the same record, once. Its folder and id: randomFrom's counts
    // 2 and 3, the failed upload having drawn no id.
    runtime.onCopyIn = () => Promise.resolve(undefined);
    expect(await upload(spaces, 'b.txt')).toEqual(accepted(2, 3, [['b.txt', Buffer.from('x')]]));
    await vi.advanceTimersByTimeAsync(600_001);
    expect(logger.entries).toEqual([...refusal, rollbackFailed('upload-0000000000000002')]);
    expect(runtime.rollbacks).toEqual([
      { volume: VOLUME, image: IMAGE, folder: FIRST_FOLDER },
      { volume: VOLUME, image: IMAGE, folder: 'upload-0000000000000002' },
    ]);
    expect(runtime.calls).toEqual([
      ...copyCalls('1'),
      `rollback ${VOLUME} ${FIRST_FOLDER}`,
      ...copyCalls('0'),
      `rollback ${VOLUME} upload-0000000000000002`,
    ]);
  });

  it('the 100-unused bound is checked again under the lock: two uploads arriving together at 99 leave 100, the second answered 429, copying nothing (R1-RELIABILITY-005)', async () => {
    const { runtime, spaces, logger } = await ready();
    // The i-th upload's folder and id: randomFrom's counts 1 + 2i and 2 + 2i.
    for (let i = 0; i < 99; i++)
      expect(await upload(spaces, `f${String(i)}`)).toEqual(
        accepted(1 + 2 * i, 2 + 2 * i, [[`f${String(i)}`, Buffer.from('x')]]),
      );
    const calls = runtime.calls.length;
    const [first, second] = await Promise.all([upload(spaces, 'x'), upload(spaces, 'y')]);
    expect(first).toEqual(accepted(199, 200, [['x', Buffer.from('x')]]));
    expect(second).toEqual({
      ok: false,
      status: 429,
      reason: 'too_many_uploads',
      detail: 'channel lab holds 100 uploads no message has used',
      drain: DRAIN,
    });
    // The first's measurement and copy alone: the second, refused under the lock, measured and copied nothing.
    expect(runtime.calls.slice(calls)).toEqual(copyCalls('0'));
    expect(logger.entries).toEqual([
      CREATED,
      refusedRecord('too_many_uploads', 'channel lab holds 100 uploads no message has used'),
    ]);
  });

  it('a returned file that grew since the reply is refused before any byte is sent: its sink never begun (R12a; R1-DOCS-009)', async () => {
    const { runtime, spaces, logger } = await ready();
    const entries = present(runtime.volumes.get(VOLUME), 'the lab volume').entries;
    entries.set('out.txt', file('original'));
    // The record's id: randomFrom's count 1, after the space's label.
    const id = draw(1, 16);
    expect(await ret(spaces, ['/channel/out.txt'])).toEqual({
      ok: true,
      files: [{ id, name: 'out.txt', size: 8, sha256: sha('original') }],
    });
    entries.set('out.txt', file('original and grown since'));
    const { sink, calls } = recordingSink();
    const rule = 'out.txt: the file changed since the reply: 24 bytes, not 8';
    expect(await spaces.download(id, sink)).toEqual({ ok: false, reason: 'refused', rule });
    expect(calls).toEqual([]);
    // The return's copy out, then the download's, of the file the record names.
    expect(runtime.calls).toEqual([`copyOut ${HOLDER} /channel/out.txt`, `copyOut ${HOLDER} /channel/out.txt`]);
    expect(logger.entries).toEqual([
      CREATED,
      {
        level: 'info',
        event: 'files.returned',
        fields: {
          user: 'alice',
          channel: 'lab',
          handle: 'hewo-1',
          name: 'out.txt',
          size: 8,
          sha256: sha('original'),
        },
      },
      {
        level: 'error',
        event: 'files.refused',
        fields: { channel: 'lab', reason: 'download_refused', name: 'out.txt', error: new Error(rule) },
      },
    ]);
  });

  it('a fill waits for the lock at most SPACE_LOCK_WAIT_MS, failing step lock; so does a removal, even during the daemon’s stop, which removes spaces itself (R1-DESIGN-004)', async () => {
    const { runtime, spaces, logger } = await ready();
    // A snapshot holds the lock: its copy out never answers.
    runtime.onCopy = () => new Promise(() => undefined);
    void spaces.snapshot('lab', () => () => Promise.resolve('more'), new AbortController().signal);
    await vi.advanceTimersByTimeAsync(0);
    const filling = watch(spaces.fillIfEmpty('lab', saved()));
    await vi.advanceTimersByTimeAsync(SPACE_LOCK_WAIT_MS - 1);
    expect(filling.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(filling.settled).toBe(true);
    expect(filling.error).toStrictEqual(new FileSpaceUnavailable('lab', 'lock', LOCK_BUSY));
    const fillLog = {
      level: 'error',
      event: 'files.space_create_failed',
      fields: { channel: 'lab', volume: VOLUME, step: 'lock', error: new Error(LOCK_BUSY), cleanup: [] },
    };
    expect(logger.entries).toEqual([CREATED, fillLog]);
    const removing = watch(spaces.remove('lab'));
    await vi.advanceTimersByTimeAsync(0);
    spaces.stop();
    await vi.advanceTimersByTimeAsync(SPACE_LOCK_WAIT_MS - 1);
    expect(removing.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(removing.settled).toBe(true);
    expect(removing.error).toStrictEqual(new FileSpaceRemoveFailed('lab', LOCK_BUSY));
    expect(logger.entries).toEqual([
      CREATED,
      fillLog,
      {
        level: 'error',
        event: 'files.space_remove_failed',
        fields: { channel: 'lab', volume: VOLUME, error: new Error(LOCK_BUSY) },
      },
    ]);
    // The snapshot's copy out alone: nothing copied in, nothing removed.
    expect([runtime.calls, runtime.copyIns, spaces.exists('lab')]).toEqual([[`copyOut ${HOLDER} /channel`], [], true]);
  });

  it('a creation waits for the lock at most SPACE_LOCK_WAIT_MS, failing step lock with nothing made (R1-DESIGN-004)', async () => {
    const { runtime, spaces, logger } = await ready();
    // A removal holds the lock: its holder's removal never answers.
    runtime.removeContainer = (name) => {
      runtime.calls.push(`removeContainer ${name}`);
      return new Promise(() => undefined);
    };
    void spaces.remove('lab');
    await vi.advanceTimersByTimeAsync(0);
    const creating = watch(spaces.ensure('lab', IMAGE));
    await vi.advanceTimersByTimeAsync(SPACE_LOCK_WAIT_MS - 1);
    expect(creating.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const busy = new FileSpaceUnavailable('lab', 'lock', LOCK_BUSY);
    expect([creating.settled, creating.error]).toStrictEqual([true, busy]);
    expect(logger.entries).toEqual([
      CREATED,
      {
        level: 'error',
        event: 'files.space_create_failed',
        fields: { channel: 'lab', volume: VOLUME, step: 'lock', error: busy, cleanup: [] },
      },
    ]);
    // The removal's own call alone: no volume or holder made.
    expect(runtime.calls).toEqual([`removeContainer ${HOLDER}`]);
  });
});

describe("a command plugin call's read of the space and its write-back (extension-modules R30; agent-files R11, R13)", () => {
  const live = () => new AbortController().signal;
  const into = (chunks: Buffer[]) => (chunk: Buffer) => {
    chunks.push(chunk);
    return Promise.resolve('more' as const);
  };
  /** A plugin's write-back of one file: its tar, as the call's copy-out read it. */
  const written = (name: string, content: string) => () =>
    sends(Buffer.concat([tarFile(`channel/${name}`, Buffer.from(content), 1), Buffer.alloc(1024)]));
  /** The staging folder of a test's first write-back: the second draw of randomFrom, after the space's label. */
  const FOLDER = 'plugin-0000000000000001';
  /**
   * A plugin's write-back of folders and files, built as plugins.ts's finishSpaceWrite builds it: the folders, then
   * each file with its data, by tarEntryHeader (a ustar prefix, or a pax header, for a long name), mtime 1.
   */
  const writtenTree = (dirs: readonly string[], files: readonly (readonly [string, string])[]) => () =>
    sends(
      Buffer.concat([
        ...dirs.map((d) => tarEntryHeader(`channel/${d}`, 'directory', 0, 1)),
        ...files.flatMap(([name, content]) => [
          tarEntryHeader(`channel/${name}`, 'file', Buffer.byteLength(content), 1),
          Buffer.from(content),
          Buffer.alloc(padOf(Buffer.byteLength(content))),
        ]),
        Buffer.alloc(1024),
      ]),
    );
  /** A tar's headers as TarParser reads them: pax records and the ustar prefix applied. */
  async function headersOf(bytes: Buffer): Promise<TarHeader[]> {
    const out: TarHeader[] = [];
    const parser = new TarParser({
      entry: (header) => {
        out.push(header);
        return Promise.resolve(undefined);
      },
      data: () => Promise.resolve(),
      entryEnd: () => Promise.resolve(undefined),
      end: () => Promise.resolve(),
    });
    expect(await parser.push(bytes)).toBeUndefined();
    expect(parser.finish()).toBeUndefined();
    return out;
  }
  /** A snapshot holding the channel's lock: its copy out never answers. */
  async function holdLock(t: Awaited<ReturnType<typeof ready>>) {
    t.runtime.onCopy = () => new Promise(() => undefined);
    void t.spaces.snapshot('lab', () => () => Promise.resolve('more'), live());
    await vi.advanceTimersByTimeAsync(0);
  }
  /** A write-back's failure once its staging folder could not be removed (the cleanup review's R1-DESIGN-011). */
  const RETRIED = `its staging folder ${FOLDER} could not be removed, and is retried before the space is next written, read whole or saved`;
  /** A copy of the whole space refused while a moved write-back's staging folder is left (R1-DESIGN-011). */
  const SECOND_NAMES = `the staging folder ${FOLDER} of a write-back could not be removed: its files are second names of the written ones, which a copy of the space would hold as hard links`;
  /** The rollback one-shot's failure the tests script, and its record. */
  const RM_FAILS = { kind: 'exited', code: 1, stderr: "rm: can't remove" } satisfies DockerOutcome;
  const rollbackFailed = (error: Error, folder = FOLDER) => ({
    level: 'error',
    event: 'files.rollback_failed',
    fields: { channel: 'lab', volume: VOLUME, folder, error },
  });
  const RM_ERROR = new Error("the rollback exited 1: rm: can't remove");
  /**
   * A write-back of out.txt ("result\n") whose staging folder's removal fails, so the folder is left with its file a
   * second name of out.txt; the removal keeps failing until a test scripts otherwise. The runtime's and the log's
   * records are cleared after it.
   */
  async function leaveFolder(t: Awaited<ReturnType<typeof ready>>): Promise<FakeVolume> {
    t.runtime.onRollback = () => Promise.resolve(RM_FAILS);
    expect(
      await t.spaces.writeFromPlugin('lab', { entries: 1, bytes: 7 }, written('out.txt', 'result\n'), live()),
    ).toEqual({ ok: false, reason: 'failed', detail: `the files are in place, but ${RETRIED}` });
    t.runtime.calls.length = 0;
    t.runtime.copyIns.length = 0;
    t.runtime.rollbacks.length = 0;
    t.logger.entries.length = 0;
    return present(t.runtime.volumes.get(VOLUME), 'the lab volume');
  }
  /** A space's held entries, by name. */
  const holding = (...entries: [string, FakeEntry][]) => new Map(entries);
  /** Each entry of a tar the fake gave, by name and type. */
  const namesOf = (chunks: readonly Buffer[]) => tarEntries(Buffer.concat(chunks)).map((e) => [e.name, e.type]);
  /** A write-back's docker calls when it lands: measured, staged, moved, then `folder` removed by the rollback one-shot. */
  const writeCalls = (folder = FOLDER) => [
    MEASURE,
    `copyIn ${HOLDER}`,
    `copyIn ${HOLDER} input ended, end blocks present`,
    `copyIn ${HOLDER} exit 0`,
    `copyIn ${HOLDER}`,
    `copyIn ${HOLDER} input ended, end blocks present`,
    `copyIn ${HOLDER} exit 0`,
    `rollback ${VOLUME} ${folder}`,
  ];

  it("reads a path of the space, or all of it, by docker cp <holder>:/channel/<rel> -, each chunk to the call, under the channel's lock", async () => {
    const { runtime, spaces, logger } = await ready();
    present(runtime.volumes.get(VOLUME), 'the lab volume').entries.set('in.txt', file('input\n'));
    const one: Buffer[] = [];
    expect(await spaces.readForPlugin('lab', 'in.txt', into(one), live())).toEqual({ ok: true });
    const all: Buffer[] = [];
    expect(await spaces.readForPlugin('lab', '', into(all), live())).toEqual({ ok: true });
    expect([tarEntries(Buffer.concat(one)), tarEntries(Buffer.concat(all))]).toEqual([
      [{ name: 'in.txt', type: '0', owner: '1000:1000', mode: '644', size: 6 }],
      [
        { name: 'channel/', type: '5', owner: '1000:1000', mode: '755', size: 0 },
        { name: 'channel/in.txt', type: '0', owner: '1000:1000', mode: '644', size: 6 },
      ],
    ]);
    // Each chunk exactly as docker cp gave it, the file's bytes included: the fake's one chunk of each tar. A file's
    // header carries its mtime in whole seconds, truncated: the fake's 1,794,821,865,009.8357 ms (film-crew R34).
    const data = [Buffer.from('input\n'), Buffer.alloc(padOf(6))];
    expect([one, all]).toEqual([
      [Buffer.concat([tarEntryHeader('in.txt', 'file', 6, 1_794_821_865), ...data, Buffer.alloc(1024)])],
      [
        Buffer.concat([
          tarEntryHeader('channel', 'directory', 0, 0),
          tarEntryHeader('channel/in.txt', 'file', 6, 1_794_821_865),
          ...data,
          Buffer.alloc(1024),
        ]),
      ],
    ]);
    expect(runtime.calls).toEqual([`copyOut ${HOLDER} /channel/in.txt`, `copyOut ${HOLDER} /channel`]);
    // The read holds the lock through its copy: an upload behind a read in progress measures only once it is done.
    let release!: () => void;
    runtime.onCopy = (_name, path) =>
      path === '/channel/in.txt'
        ? new Promise((resolve) => {
            release = () => {
              resolve(undefined);
            };
          })
        : Promise.resolve(undefined);
    const reading = watch(spaces.readForPlugin('lab', 'in.txt', into([]), live()));
    await vi.advanceTimersByTimeAsync(0);
    const uploading = watch(
      spaces.upload({
        channel: 'lab',
        user: 'alice',
        body: body([{ name: 'a.txt', content: Buffer.from('a') }]).iterable,
      }),
    );
    await vi.advanceTimersByTimeAsync(5_000);
    expect([reading.settled, uploading.settled, runtime.calls.slice(2)]).toEqual([
      false,
      false,
      [`copyOut ${HOLDER} /channel/in.txt`],
    ]);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect([reading, uploading]).toEqual([
      { settled: true, value: { ok: true } },
      { settled: true, value: accepted(1, 2, [['a.txt', Buffer.from('a')]]) },
    ]);
    expect(runtime.calls.slice(2)).toEqual([`copyOut ${HOLDER} /channel/in.txt`, ...UPLOAD_CALLS]);
    expect(logger.entries).toEqual([CREATED]);
  });

  it('a read answers a channel with no space, a lock busy for 10 s, and a call ended or a daemon stopped while it waits, copying nothing', async () => {
    const t = await ready();
    expect(await t.spaces.readForPlugin('other', 'x', into([]), live())).toEqual({
      ok: false,
      detail: 'channel other has no file space',
    });
    await holdLock(t);
    const busy = watch(t.spaces.readForPlugin('lab', 'x', into([]), live()));
    await vi.advanceTimersByTimeAsync(RETURN_LOCK_WAIT_MS - 1);
    expect(busy.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(busy).toEqual({ settled: true, value: { ok: false, detail: 'the space was busy for 10000 ms' } });
    const call = new AbortController();
    const ended = t.spaces.readForPlugin('lab', 'x', into([]), call.signal);
    const stopped = t.spaces.readForPlugin('lab', 'x', into([]), live());
    await vi.advanceTimersByTimeAsync(10);
    call.abort(new Error('the call passed its bound'));
    expect(await ended).toEqual({ ok: false, detail: 'the call ended before the space was free' });
    t.spaces.stop();
    expect(await stopped).toEqual({ ok: false, detail: 'the call ended before the space was free' });
    // The snapshot's copy out alone; a refused read is its call's to report, and the unit logs nothing of it.
    expect([t.runtime.calls, t.logger.entries]).toEqual([[`copyOut ${HOLDER} /channel`], [CREATED]]);
  });

  it('writes a plugin’s tar back into the space all-or-nothing: measured, staged into its own folder, each file linked into its place, then the folder removed, so the space holds exactly the written names (R3a as uploads are; the s2 review R1-DESIGN-003)', async () => {
    const { runtime, spaces, logger } = await ready();
    const volume = present(runtime.volumes.get(VOLUME), 'the lab volume');
    let atRemoval: Map<string, FakeEntry> | undefined;
    runtime.onRollback = () => {
      atRemoval = new Map(volume.entries);
      return Promise.resolve(undefined);
    };
    expect(
      await spaces.writeFromPlugin('lab', { entries: 1, bytes: 7 }, written('out.txt', 'result\n'), live()),
    ).toEqual({ ok: true });
    // Exactly the written name: no staging folder is left.
    expect(Object.fromEntries(volume.entries)).toEqual({ 'out.txt': file('result\n') });
    // Measured, staged, moved, the folder removed by the rollback one-shot.
    expect(runtime.calls).toEqual([
      MEASURE,
      `copyIn ${HOLDER}`,
      `copyIn ${HOLDER} input ended, end blocks present`,
      `copyIn ${HOLDER} exit 0`,
      `copyIn ${HOLDER}`,
      `copyIn ${HOLDER} input ended, end blocks present`,
      `copyIn ${HOLDER} exit 0`,
      `rollback ${VOLUME} ${FOLDER}`,
    ]);
    expect(runtime.rollbacks).toEqual([{ volume: VOLUME, image: IMAGE, folder: FOLDER }]);
    // The staging copy: the file as written, under the folder; the move: one hard link, its mode and mtime the
    // file's own (docker applies a link entry's to the file it links), and no bytes.
    expect(await headersOf(present(runtime.copyIns[0], 'the staging copy').bytes)).toEqual([
      { name: `channel/${FOLDER}/out.txt`, type: '0', size: 7, mode: 0o644, mtime: 1 },
    ]);
    expect(await headersOf(present(runtime.copyIns[1], 'the move').bytes)).toEqual([
      { name: 'channel/out.txt', type: '1', size: 0, mode: 0o644, mtime: 1, linkname: `channel/${FOLDER}/out.txt` },
    ]);
    // Before the removal the file had two names, one file at both (docker makes the folder itself, owned 0:0).
    const before = present(atRemoval, 'the space when the folder was removed');
    expect([...before.keys()]).toEqual([FOLDER, `${FOLDER}/out.txt`, 'out.txt']);
    expect(before.get(FOLDER)).toEqual({ type: 'dir', owner: '0:0' });
    expect(before.get('out.txt')).toBe(before.get(`${FOLDER}/out.txt`));
    expect(logger.entries).toEqual([CREATED]);
  });

  it.each([
    [
      'a file name that needs the ustar prefix field',
      ['d'.repeat(60)],
      [[`${'d'.repeat(60)}/${'f'.repeat(60)}`, 'long\n']] as [string, string][],
    ],
    [
      'a path over 255 bytes, which only a pax record holds',
      ['d'.repeat(200)],
      [[`${'d'.repeat(200)}/${'f'.repeat(60)}`, 'longer\n']] as [string, string][],
    ],
    [
      'a name of 80 bytes, which ustar holds until the staging folder is prefixed',
      [],
      [['n'.repeat(80), 'eighty\n']] as [string, string][],
    ],
  ])('a write-back of %s is written whole, at exactly its name, the folder removed', async (_label, dirs, files) => {
    const { runtime, spaces, logger } = await ready();
    const adds = { entries: dirs.length + files.length, bytes: 0 };
    expect(await spaces.writeFromPlugin('lab', adds, writtenTree(dirs, files), live())).toEqual({ ok: true });
    expect(Object.fromEntries(present(runtime.volumes.get(VOLUME), 'the lab volume').entries)).toEqual(
      Object.fromEntries([
        ...dirs.map((d) => [d, { type: 'dir', owner: '1000:1000' }] as const),
        ...files.map(([n, c]) => [n, file(c)] as const),
      ]),
    );
    expect([runtime.calls, logger.entries]).toEqual([writeCalls(), [CREATED]]);
  });

  it('a write-back of a folder makes the folder in place and links its files into it: a folder is never linked', async () => {
    const { runtime, spaces, logger } = await ready();
    const volume = present(runtime.volumes.get(VOLUME), 'the lab volume');
    volume.entries.set('held.txt', file('held\n'));
    const tree = writtenTree(
      ['out', 'out/sub'],
      [
        ['out/a.txt', 'a\n'],
        ['out/sub/b.txt', 'b\n'],
      ],
    );
    expect(await spaces.writeFromPlugin('lab', { entries: 4, bytes: 4 }, tree, live())).toEqual({ ok: true });
    expect(Object.fromEntries(volume.entries)).toEqual({
      'held.txt': file('held\n'),
      out: { type: 'dir', owner: '1000:1000' },
      'out/sub': { type: 'dir', owner: '1000:1000' },
      'out/a.txt': file('a\n'),
      'out/sub/b.txt': file('b\n'),
    });
    expect(await headersOf(present(runtime.copyIns[1], 'the move').bytes)).toEqual([
      { name: 'channel/out/', type: '5', size: 0, mode: 0o755, mtime: 1 },
      { name: 'channel/out/sub/', type: '5', size: 0, mode: 0o755, mtime: 1 },
      { name: 'channel/out/a.txt', type: '1', size: 0, mode: 0o644, mtime: 1, linkname: `channel/${FOLDER}/out/a.txt` },
      {
        name: 'channel/out/sub/b.txt',
        type: '1',
        size: 0,
        mode: 0o644,
        mtime: 1,
        linkname: `channel/${FOLDER}/out/sub/b.txt`,
      },
    ]);
    expect([runtime.calls, logger.entries]).toEqual([writeCalls(), [CREATED]]);
  });

  it('a write-back over a held file replaces it with the written one', async () => {
    const { runtime, spaces, logger } = await ready();
    const volume = present(runtime.volumes.get(VOLUME), 'the lab volume');
    volume.entries.set('out.txt', file('old\n'));
    expect(await spaces.writeFromPlugin('lab', { entries: 1, bytes: 4 }, written('out.txt', 'new\n'), live())).toEqual({
      ok: true,
    });
    expect(Object.fromEntries(volume.entries)).toEqual({ 'out.txt': file('new\n') });
    expect([runtime.calls, logger.entries]).toEqual([writeCalls(), [CREATED]]);
  });

  it('a write-back whose staged copy and its folder, beside everything the space holds — the files it replaces included, held beside it until the move — would pass the space’s 1,000 entries or 256,000,000 bytes is refused space_full, copying nothing; one that reaches a bound exactly is copied (R11)', async () => {
    const { runtime, spaces, logger } = await ready();
    const entries = present(runtime.volumes.get(VOLUME), 'the lab volume').entries;
    entries.set('kept', { type: 'dir', owner: '1000:1000' });
    entries.set('kept/five', file('12345'));
    const write = (adds: { entries: number; bytes: number }) =>
      spaces.writeFromPlugin('lab', adds, written('w.txt', 'w'), live());
    // The two held entries, the staging folder and 998 written: 1,001.
    expect(await write({ entries: 998, bytes: 1 })).toEqual({
      ok: false,
      reason: 'space_full',
      detail: 'the space would hold 1001 entries, over its bound of 1000',
    });
    expect(await write({ entries: 1, bytes: 255_999_996 })).toEqual({
      ok: false,
      reason: 'space_full',
      detail: 'the space would hold 256000001 bytes, over its bound of 256000000',
    });
    expect(runtime.copyIns).toEqual([]);
    expect(await write({ entries: 997, bytes: 255_999_995 })).toEqual({ ok: true });
    // Measured three times; the third staged, moved, its folder removed.
    expect(runtime.calls).toEqual([
      MEASURE,
      MEASURE,
      MEASURE,
      `copyIn ${HOLDER}`,
      `copyIn ${HOLDER} input ended, end blocks present`,
      `copyIn ${HOLDER} exit 0`,
      `copyIn ${HOLDER}`,
      `copyIn ${HOLDER} input ended, end blocks present`,
      `copyIn ${HOLDER} exit 0`,
      `rollback ${VOLUME} ${FOLDER}`,
    ]);
    // Now the space holds w.txt too, of 1 byte: 3 entries, 6 bytes. A write-back that replaces it is counted beside
    // it, since the space holds both until the move: 3 + 1 + 997 entries, 6 + 255,999,995 bytes, each one past its
    // bound, though either would reach it exactly were the replaced file left out.
    runtime.calls.length = 0;
    expect(await write({ entries: 997, bytes: 1 })).toEqual({
      ok: false,
      reason: 'space_full',
      detail: 'the space would hold 1001 entries, over its bound of 1000',
    });
    expect(await write({ entries: 1, bytes: 255_999_995 })).toEqual({
      ok: false,
      reason: 'space_full',
      detail: 'the space would hold 256000001 bytes, over its bound of 256000000',
    });
    // Measured twice, nothing copied: the held w.txt is as it was.
    expect([runtime.calls, runtime.copyIns.length, entries.get('w.txt')]).toEqual([[MEASURE, MEASURE], 2, file('w')]);
    expect(logger.entries).toEqual([CREATED]);
  });

  // docs/plans/archive/image-generation.md R40 (the short review of 2026-12-06, R1-DESIGN-001): at the space's bound a channel
  // whose team evicts its oldest files keeps the newest picture — the oldest build's files and their returned ids go.
  describe('a channel whose team evicts its oldest files (image-generation R40)', () => {
    /** At the root: build 1 (mtime 1,000–1,001), build 2 (2,000), its critic's edit 2e (2,500), a temp file (0). */
    /** A regular file as file() makes it, its listed mtime `mtimeMs`. */
    const aged = (content: Buffer, mtimeMs: number): FakeEntry => ({
      type: 'file',
      content,
      owner: '1000:1000',
      mode: 0o644,
      mtimeMs,
    });
    const held = (): [string, FakeEntry][] => [
      ['b1.png', aged(Buffer.alloc(100, 1), 1_000)],
      ['b1-preview.png', aged(Buffer.alloc(50, 2), 1_000)],
      ['b1.json', aged(Buffer.alloc(10, 3), 1_001)],
      ['b2.png', aged(Buffer.alloc(100, 4), 2_000)],
      ['b2.json', aged(Buffer.alloc(10, 5), 2_000)],
      ['b2e.png', aged(Buffer.alloc(100, 6), 2_500)],
      ['.asha-0123456789ab.tmp', aged(Buffer.alloc(5, 7), 0)],
    ];
    /** What `held` holds: 375 bytes in 7 entries. */
    const HELD_BYTES = 375;
    /** The returned ids, randomFrom's draws 1 to 3 after the space's label: b1.png, b1.json, b2.png. */
    const [B1_PNG, B1_JSON, B2_PNG] = [draw(1, 16), draw(2, 16), draw(3, 16)];

    async function evicting(evicts = true) {
      const t = await ready();
      const entries = present(t.runtime.volumes.get(VOLUME), 'the lab volume').entries;
      for (const [name, entry] of held()) entries.set(name, entry);
      const returned = await t.spaces.returnFiles({
        channel: 'lab',
        conversation: 'c1',
        user: 'alice',
        handle: 'hewo-1',
        paths: ['/channel/b1.png', '/channel/b1.json', '/channel/b2.png'],
      });
      expect(returned.ok && returned.files.map((f) => f.id)).toEqual([B1_PNG, B1_JSON, B2_PNG]);
      if (evicts) t.spaces.evictOldest('lab');
      t.runtime.calls.length = 0;
      t.logger.entries.length = 0;
      return { ...t, entries };
    }

    /** A download's outcome alone. */
    const outcome = (t: Awaited<ReturnType<typeof evicting>>, id: string) =>
      t.spaces.download(id, { begin: () => undefined, write: () => Promise.resolve() });

    /** A ready space whose team evicts, its root holding `files` — each name, size and listed mtime — none returned. */
    async function rooted(files: readonly (readonly [string, number, number])[]) {
      const t = await ready();
      const entries = present(t.runtime.volumes.get(VOLUME), 'the lab volume').entries;
      for (const [name, size, mtimeMs] of files) entries.set(name, aged(Buffer.alloc(size, 1), mtimeMs));
      t.spaces.evictOldest('lab');
      t.runtime.calls.length = 0;
      t.logger.entries.length = 0;
      return { ...t, entries };
    }
    /** A one-file write-back's figures beside `held` bytes: `over` bytes past the space's 256,000,000. */
    const past = (held: number, over: number) => ({ entries: 1, bytes: 256_000_000 - held + over });
    /** The removals a test's calls hold, in order. */
    const removals = (t: { runtime: FakeRuntime }) => t.runtime.calls.filter((c) => c.startsWith('removeFiles'));
    /** The root's names now, in code-unit order. */
    const rootNames = (t: { entries: Map<string, FakeEntry> }) =>
      [...t.entries.keys()].filter((name) => !name.includes('/')).sort(byCodeUnit);

    it("a write-back 60 bytes past the bound removes build 1's three files, drops b1.png's and b1.json's ids and writes the new picture; build 2, its edit and the temp file are kept", async () => {
      const t = await evicting();
      const adds = { entries: 1, bytes: 256_000_000 - HELD_BYTES + 60 };
      expect(await t.spaces.writeFromPlugin('lab', adds, written('b3.png', 'new'), live())).toEqual({ ok: true });
      expect([...t.entries.keys()].sort(byCodeUnit)).toEqual([
        '.asha-0123456789ab.tmp',
        'b2.json',
        'b2.png',
        'b2e.png',
        'b3.png',
      ]);
      // Removed only once the write is staged whole and checked, just before it is moved into place (low 3).
      expect(t.runtime.calls).toEqual([
        MEASURE,
        `copyIn ${HOLDER}`,
        `copyIn ${HOLDER} input ended, end blocks present`,
        `copyIn ${HOLDER} exit 0`,
        `removeFiles ${VOLUME} b1-preview.png b1.json b1.png`,
        `copyIn ${HOLDER}`,
        `copyIn ${HOLDER} input ended, end blocks present`,
        `copyIn ${HOLDER} exit 0`,
        // The staging folder: the draw after the three returned ids.
        `rollback ${VOLUME} plugin-${draw(4, 8)}`,
      ]);
      expect(t.logger.entries).toEqual([
        {
          level: 'info',
          event: 'files.evicted',
          fields: {
            channel: 'lab',
            names: ['b1-preview.png', 'b1.json', 'b1.png'],
            bytes: 160,
            returned: [B1_PNG, B1_JSON],
          },
        },
      ]);
      // An evicted id is unknown — the route's 404 not_found, the website's "gone" — and b2.png still downloads.
      expect(await outcome(t, B1_PNG)).toEqual({ ok: false, reason: 'unknown', rule: `no returned file ${B1_PNG}` });
      expect(await outcome(t, B1_JSON)).toEqual({ ok: false, reason: 'unknown', rule: `no returned file ${B1_JSON}` });
      expect(await outcome(t, B2_PNG)).toEqual({ ok: true });
    });

    it('past the entries bound alone, the oldest group whole is evicted, never part of one', async () => {
      const t = await evicting();
      // 7 held + the staging folder + 993 written: 1,001, one past; build 1 is evicted whole, three entries.
      expect(
        await t.spaces.writeFromPlugin('lab', { entries: 993, bytes: 3 }, written('b3.png', 'new'), live()),
      ).toEqual({ ok: true });
      expect(removals(t)).toEqual([`removeFiles ${VOLUME} b1-preview.png b1.json b1.png`]);
    });

    it('when every group would not make room, nothing is evicted and the write-back is refused space_full as before; nor is anything on a channel whose team does not evict', async () => {
      for (const t of [await evicting(), await evicting(false)]) {
        const over = 256_000_000;
        expect(
          await t.spaces.writeFromPlugin('lab', { entries: 1, bytes: over }, written('b3.png', 'new'), live()),
        ).toEqual({
          ok: false,
          reason: 'space_full',
          detail: `the space would hold ${String(over + HELD_BYTES)} bytes, over its bound of 256000000`,
        });
        expect([t.runtime.calls, t.logger.entries, t.entries.size]).toEqual([[MEASURE], [], 7]);
      }
      const t = await evicting(false);
      const adds = { entries: 1, bytes: 256_000_000 - HELD_BYTES + 60 };
      expect(await t.spaces.writeFromPlugin('lab', adds, written('b3.png', 'new'), live())).toEqual({
        ok: false,
        reason: 'space_full',
        detail: 'the space would hold 256000060 bytes, over its bound of 256000000',
      });
      expect(await outcome(t, B1_PNG)).toEqual({ ok: true });
    });

    it('an upload past the bound evicts likewise, once its copy has exited 0', async () => {
      const t = await evicting();
      // 7 held, 992 more in a folder no group holds, the upload's folder and its file: 1,001, one past.
      for (let i = 0; i < 992; i += 1) t.entries.set(`keep/${String(i)}`, file('k'));
      const answer = await t.spaces.upload({
        channel: 'lab',
        user: 'alice',
        body: body([{ name: 'a.txt', content: Buffer.from('a') }]).iterable,
      });
      expect(answer.ok).toBe(true);
      expect(t.runtime.calls).toEqual([...UPLOAD_CALLS, `removeFiles ${VOLUME} b1-preview.png b1.json b1.png`]);
      expect([t.entries.has('b1.png'), t.entries.has(`upload-${draw(4, 8)}/a.txt`)]).toEqual([false, true]);
    });

    it('a removal that fails is logged files.evict_failed and refuses the write-back failed, its staging rolled back and every record kept', async () => {
      const t = await evicting();
      t.runtime.onRemoveFiles = () => Promise.resolve({ kind: 'exited', code: 1, stderr: 'rm: read-only' });
      const adds = { entries: 1, bytes: 256_000_000 - HELD_BYTES + 60 };
      const detail = 'evicting 3 files failed: exit 1: rm: read-only';
      expect(await t.spaces.writeFromPlugin('lab', adds, written('b3.png', 'new'), live())).toEqual({
        ok: false,
        reason: 'failed',
        detail,
      });
      expect(t.logger.entries).toEqual([
        {
          level: 'error',
          event: 'files.evict_failed',
          fields: {
            channel: 'lab',
            names: ['b1-preview.png', 'b1.json', 'b1.png'],
            removed: [],
            returned: [],
            error: new Error(detail),
          },
        },
      ]);
      // The space listed again after the failure, and the staged write undone: nothing moved into place.
      expect(t.runtime.calls.slice(4)).toEqual([
        `removeFiles ${VOLUME} b1-preview.png b1.json b1.png`,
        MEASURE,
        `rollback ${VOLUME} plugin-${draw(4, 8)}`,
      ]);
      expect(rootNames(t)).toEqual([
        '.asha-0123456789ab.tmp',
        'b1-preview.png',
        'b1.json',
        'b1.png',
        'b2.json',
        'b2.png',
        'b2e.png',
      ]);
      expect(await outcome(t, B1_PNG)).toEqual({ ok: true });
      t.runtime.onRemoveFiles = () => Promise.resolve({ kind: 'timeout' });
      expect(await t.spaces.writeFromPlugin('lab', adds, written('b3.png', 'new'), live())).toEqual({
        ok: false,
        reason: 'failed',
        detail: 'evicting 3 files failed: timed out',
      });
    });

    // The round-2 short review of 2026-12-06 (.qa/reviews/2026-12-06-short-review-round2-persist-table.md):
    // R2-ASSERT-001's eight rules, each by a case that fails without it, and the lows that change what a user gets.

    it('a build is as old as its newest file: b3, an old b3.json beside a fresh b3.png, outlives b4, newer than b3.json but older than b3.png (R2-ASSERT-001 item 1)', async () => {
      const t = await rooted([
        ['b3.json', 10, 100],
        ['b3.png', 10, 3_000],
        ['b4.png', 10, 2_000],
      ]);
      expect(await t.spaces.writeFromPlugin('lab', past(30, 1), written('b5.png', 'new'), live())).toEqual({
        ok: true,
      });
      expect(removals(t)).toEqual([`removeFiles ${VOLUME} b4.png`]);
      expect(rootNames(t)).toEqual(['b3.json', 'b3.png', 'b5.png']);
    });

    it('builds of one age go in build order, each run of digits by its value: b9 before b10 (low 6; R2-ASSERT-001 item 2)', async () => {
      const t = await rooted([
        ['b10.png', 10, 2_000],
        ['b9.png', 10, 2_000],
      ]);
      expect(await t.spaces.writeFromPlugin('lab', past(20, 1), written('b11.png', 'new'), live())).toEqual({
        ok: true,
      });
      expect(removals(t)).toEqual([`removeFiles ${VOLUME} b9.png`]);
      expect(rootNames(t)).toEqual(['b10.png', 'b11.png']);
      // Runs of one length by their digits, b12 before b13; one value written two ways by code unit, b07 before b7.
      for (const [pair, first] of [
        [['b13.png', 'b12.png'], 'b12.png'],
        [['b7.png', 'b07.png'], 'b07.png'],
      ] as const) {
        const u = await rooted(pair.map((name) => [name, 10, 2_000] as const));
        expect(await u.spaces.writeFromPlugin('lab', past(20, 1), written('c1.png', 'new'), live())).toEqual({
          ok: true,
        });
        expect(removals(u)).toEqual([`removeFiles ${VOLUME} ${first}`]);
      }
    });

    it('takes as many builds as both bounds need: 4 entries past, or 200 bytes past, takes builds 1 and 2 (R2-ASSERT-001 item 3)', async () => {
      // 7 held + the staging folder + 996 written: 1,004, four past; build 1 frees three entries, build 2 two more.
      const byEntries = await evicting();
      expect(
        await byEntries.spaces.writeFromPlugin('lab', { entries: 996, bytes: 3 }, written('b3.png', 'new'), live()),
      ).toEqual({ ok: true });
      // Build 1 frees 160 bytes, build 2 110 more.
      const byBytes = await evicting();
      expect(
        await byBytes.spaces.writeFromPlugin('lab', past(HELD_BYTES, 200), written('b3.png', 'new'), live()),
      ).toEqual({ ok: true });
      for (const t of [byEntries, byBytes]) {
        expect(removals(t)).toEqual([`removeFiles ${VOLUME} b1-preview.png b1.json b1.png b2.json b2.png`]);
        expect(rootNames(t)).toEqual(['.asha-0123456789ab.tmp', 'b2e.png', 'b3.png']);
      }
    });

    it('a name beginning with "-" is never evicted, though it is the oldest (R2-ASSERT-001 item 4)', async () => {
      const t = await rooted([
        ['-x.png', 5, 0],
        ['b1.png', 10, 1_000],
        ['b2.png', 10, 2_000],
      ]);
      expect(await t.spaces.writeFromPlugin('lab', past(25, 1), written('b3.png', 'new'), live())).toEqual({
        ok: true,
      });
      expect(removals(t)).toEqual([`removeFiles ${VOLUME} b1.png`]);
      expect(rootNames(t)).toEqual(['-x.png', 'b2.png', 'b3.png']);
    });

    it("an attachment named as an evicted root file keeps its returned id: only the root file's is dropped (R2-ASSERT-001 item 5)", async () => {
      const t = await evicting();
      t.entries.set('upload-0123456789abcdef', { type: 'dir', owner: '1000:1000' });
      t.entries.set('upload-0123456789abcdef/b1.png', file('attached'));
      const returned = await t.spaces.returnFiles({
        channel: 'lab',
        conversation: 'c1',
        user: 'alice',
        handle: 'hewo-1',
        paths: ['/channel/upload-0123456789abcdef/b1.png'],
      });
      const attached = draw(4, 16);
      expect(returned.ok && returned.files.map((f) => f.id)).toEqual([attached]);
      // 9 entries and 383 bytes held now.
      expect(await t.spaces.writeFromPlugin('lab', past(HELD_BYTES + 8, 60), written('b3.png', 'new'), live())).toEqual(
        { ok: true },
      );
      expect(removals(t)).toEqual([`removeFiles ${VOLUME} b1-preview.png b1.json b1.png`]);
      expect(await outcome(t, attached)).toEqual({ ok: true });
      expect(await outcome(t, B1_PNG)).toEqual({ ok: false, reason: 'unknown', rule: `no returned file ${B1_PNG}` });
    });

    it('a channel stopped and made again evicts nothing until its team is launched again (R2-ASSERT-001 item 7)', async () => {
      const t = await evicting();
      await t.spaces.remove('lab');
      await t.spaces.ensure('lab', IMAGE);
      const entries = present(t.runtime.volumes.get(VOLUME), 'the lab volume, made again').entries;
      for (const [name, entry] of held()) entries.set(name, entry);
      t.runtime.calls.length = 0;
      expect(await t.spaces.writeFromPlugin('lab', past(HELD_BYTES, 60), written('b3.png', 'new'), live())).toEqual({
        ok: false,
        reason: 'space_full',
        detail: 'the space would hold 256000060 bytes, over its bound of 256000000',
      });
      expect(removals(t)).toEqual([]);
    });

    it('an upload whose eviction fails is refused measure_failed, its copied folder rolled back and every build kept (R2-ASSERT-001 item 8; low 3)', async () => {
      const t = await evicting();
      for (let i = 0; i < 992; i += 1) t.entries.set(`keep/${String(i)}`, file('k'));
      t.runtime.onRemoveFiles = () => Promise.resolve({ kind: 'exited', code: 1, stderr: 'rm: read-only' });
      const answer = await uploadOne(t.spaces);
      expect(!answer.ok && [answer.reason, answer.detail]).toEqual([
        'measure_failed',
        'evicting 3 files failed: exit 1: rm: read-only',
      ]);
      // Evicted only once the copy had exited 0; that copy undone when the eviction failed.
      expect(t.runtime.rollbacks).toEqual([{ volume: VOLUME, image: IMAGE, folder: `upload-${draw(4, 8)}` }]);
      expect([t.entries.has(`upload-${draw(4, 8)}/a.txt`), t.entries.has('b1.png')]).toEqual([false, true]);
      expect(await outcome(t, B1_PNG)).toEqual({ ok: true });
    });

    it('a write that fails after it was planned evicts nothing: a write-back whose staging copy fails, an upload whose copy fails (low 3)', async () => {
      const t = await evicting();
      t.runtime.onCopyIn = () => Promise.resolve({ kind: 'exited', code: 1, stderr: 'cannot overwrite' });
      expect(await t.spaces.writeFromPlugin('lab', past(HELD_BYTES, 60), written('b3.png', 'new'), live())).toEqual({
        ok: false,
        reason: 'failed',
        detail: 'the copy into the space failed: docker cp exited 1: cannot overwrite',
      });
      for (let i = 0; i < 992; i += 1) t.entries.set(`keep/${String(i)}`, file('k'));
      const answer = await uploadOne(t.spaces);
      expect(!answer.ok && answer.reason).toBe('copy_failed');
      expect(removals(t)).toEqual([]);
      expect(rootNames(t)).toEqual([
        '.asha-0123456789ab.tmp',
        'b1-preview.png',
        'b1.json',
        'b1.png',
        'b2.json',
        'b2.png',
        'b2e.png',
      ]);
      expect(await outcome(t, B1_PNG)).toEqual({ ok: true });
    });

    it('a write-back never evicts the build its call read: an edit of b1, the oldest, takes build 2 instead (low 11)', async () => {
      const t = await evicting();
      expect(
        await t.spaces.writeFromPlugin('lab', past(HELD_BYTES, 60), written('b3.png', 'new'), live(), undefined, [
          'b1.png',
        ]),
      ).toEqual({ ok: true });
      expect(removals(t)).toEqual([`removeFiles ${VOLUME} b2.json b2.png`]);
      expect(await outcome(t, B1_PNG)).toEqual({ ok: true });
      expect(await outcome(t, B2_PNG)).toEqual({ ok: false, reason: 'unknown', rule: `no returned file ${B2_PNG}` });
    });

    it('a download racing an eviction answers unknown — the route\'s 404, the website\'s "gone" — and logs no refusal (low 4)', async () => {
      const t = await evicting();
      let raced: unknown;
      t.runtime.onRemoveFiles = async () => {
        // The files are gone while the removal runs; a download of one of them is read now.
        for (const name of ['b1.png', 'b1-preview.png', 'b1.json']) t.entries.delete(name);
        raced = await outcome(t, B1_PNG);
        return undefined;
      };
      expect(await t.spaces.writeFromPlugin('lab', past(HELD_BYTES, 60), written('b3.png', 'new'), live())).toEqual({
        ok: true,
      });
      expect(raced).toEqual({ ok: false, reason: 'unknown', rule: `no returned file ${B1_PNG}` });
      expect(t.logger.entries.map((e) => e.event)).toEqual(['files.evicted']);
    });

    it("a removal that fails part-way drops the records of the files it did remove, and keeps the others' (low 5)", async () => {
      const t = await evicting();
      t.runtime.onRemoveFiles = () => {
        t.entries.delete('b1.png');
        return Promise.resolve({ kind: 'exited', code: 1, stderr: 'rm: b1.json: read-only' });
      };
      const detail = 'evicting 3 files failed: exit 1: rm: b1.json: read-only';
      expect(await t.spaces.writeFromPlugin('lab', past(HELD_BYTES, 60), written('b3.png', 'new'), live())).toEqual({
        ok: false,
        reason: 'failed',
        detail,
      });
      expect(t.logger.entries).toEqual([
        {
          level: 'error',
          event: 'files.evict_failed',
          fields: {
            channel: 'lab',
            names: ['b1-preview.png', 'b1.json', 'b1.png'],
            removed: ['b1.png'],
            returned: [B1_PNG],
            error: new Error(detail),
          },
        },
      ]);
      expect(await outcome(t, B1_PNG)).toEqual({ ok: false, reason: 'unknown', rule: `no returned file ${B1_PNG}` });
      expect(await outcome(t, B1_JSON)).toEqual({ ok: true });
    });

    it("a team space of an evicting channel evicts nothing: only the channel's own space does (low 2)", async () => {
      const t = await ready();
      await t.spaces.ensurePrivate('lab', { name: 'eval', bytes: 1_000, entries: 100 }, IMAGE);
      present(t.runtime.volumes.get(`${VOLUME}.eval`), 'the eval volume').entries.set(
        'b1.png',
        aged(Buffer.alloc(500, 1), 1_000),
      );
      t.spaces.evictOldest('lab');
      t.runtime.calls.length = 0;
      expect(
        await t.spaces.writeFromPlugin('lab', { entries: 1, bytes: 600 }, written('b2.png', 'x'), live(), 'eval'),
      ).toEqual({ ok: false, reason: 'space_full', detail: 'the space would hold 1100 bytes, over its bound of 1000' });
      expect(removals(t)).toEqual([]);
    });

    // The round-3 short review of 2026-12-06 (.qa/reviews/2026-12-06-short-review-round3-persist-table.md): lows 1, 2,
    // 3 and 7, each a case that fails without the code it names.

    it('a delete that waited out an eviction of its file answers unknown, removing nothing more (the short review UT-M2)', async () => {
      const t = await evicting();
      let waited: ReturnType<typeof watch<unknown>> | undefined;
      t.runtime.onRemoveFiles = async () => {
        // The eviction holds the space's lock while its rm runs: a delete of b1.png asked now waits for it.
        waited = watch(t.spaces.deleteReturned(B1_PNG));
        await vi.advanceTimersByTimeAsync(5);
        expect(waited.settled).toBe(false);
        return undefined;
      };
      expect(await t.spaces.writeFromPlugin('lab', past(HELD_BYTES, 60), written('b3.png', 'new'), live())).toEqual({
        ok: true,
      });
      await vi.advanceTimersByTimeAsync(5);
      expect(waited).toEqual({
        settled: true,
        value: { ok: false, reason: 'unknown', rule: `no returned file ${B1_PNG}` },
      });
      expect(removals(t)).toEqual([`removeFiles ${VOLUME} b1-preview.png b1.json b1.png`]);
      expect(t.logger.entries.map((e) => e.event)).toEqual(['files.evicted']);
    });

    it('a download that finds its file gone once the eviction has finished answers unknown and logs no refusal (round-3 low 1)', async () => {
      const t = await evicting();
      let raced = false;
      t.runtime.onCopy = async (_name, path) => {
        if (path !== '/channel/b1.png' || raced) return undefined;
        raced = true;
        // The whole eviction runs while this copy is under way: b1's files removed, its records dropped.
        expect(await t.spaces.writeFromPlugin('lab', past(HELD_BYTES, 60), written('b3.png', 'new'), live())).toEqual({
          ok: true,
        });
        return undefined;
      };
      expect(await outcome(t, B1_PNG)).toEqual({ ok: false, reason: 'unknown', rule: `no returned file ${B1_PNG}` });
      expect(t.logger.entries.map((e) => e.event)).toEqual(['files.evicted']);
    });

    it('a returned file gone with no eviction is refused, logged files.refused, never answered unknown (round-3 low 2)', async () => {
      const t = await evicting();
      t.entries.delete('b2.png');
      expect(await outcome(t, B2_PNG)).toEqual({ ok: false, reason: 'refused', rule: 'no such file in the space' });
      expect(t.logger.entries).toEqual([
        {
          level: 'error',
          event: 'files.refused',
          fields: {
            channel: 'lab',
            reason: 'download_refused',
            name: 'b2.png',
            error: new Error('no such file in the space'),
          },
        },
      ]);
    });

    it('a download refused for another reason while its file is being evicted stays refused (round-3 low 2)', async () => {
      const t = await evicting();
      let raced: unknown;
      t.runtime.onRemoveFiles = async () => {
        // b1.png is still there while the removal runs, but no longer the file returned: one byte longer.
        t.entries.set('b1.png', aged(Buffer.alloc(101, 1), 1_000));
        raced = await outcome(t, B1_PNG);
        return undefined;
      };
      expect(await t.spaces.writeFromPlugin('lab', past(HELD_BYTES, 60), written('b3.png', 'new'), live())).toEqual({
        ok: true,
      });
      expect(raced).toEqual({
        ok: false,
        reason: 'refused',
        rule: 'b1.png: the file changed since the reply: 101 bytes, not 100',
      });
      expect(t.logger.entries.map((e) => e.event)).toEqual(['files.refused', 'files.evicted']);
    });

    it('a removal whose client fails is logged files.evict_failed and refuses the write-back failed, every record kept (round-3 low 3)', async () => {
      const t = await evicting();
      t.runtime.onRemoveFiles = () => Promise.reject(new Error('the docker client exited'));
      const detail = 'evicting 3 files failed: the docker client exited';
      expect(await t.spaces.writeFromPlugin('lab', past(HELD_BYTES, 60), written('b3.png', 'new'), live())).toEqual({
        ok: false,
        reason: 'failed',
        detail,
      });
      expect(t.logger.entries).toEqual([
        {
          level: 'error',
          event: 'files.evict_failed',
          fields: {
            channel: 'lab',
            names: ['b1-preview.png', 'b1.json', 'b1.png'],
            removed: [],
            returned: [],
            error: new Error(detail),
          },
        },
      ]);
      expect(await outcome(t, B1_PNG)).toEqual({ ok: true });
    });

    // Each pair is listed in code-unit order, the first named first; the build order takes `first`. Where the two
    // differ, a comparator that answered 0 would keep the listing's order and fail.
    it.each([
      // A non-digit run by code unit, though shorter: b1 (run "b") before b# (run "b#"), listed b# first.
      [['b#.png', 'b1.png'], 'b1.png'],
      // A non-digit run by code unit, though longer: ab1 before b1.
      [['ab1.png', 'b1.png'], 'ab1.png'],
      // Digit runs of one length by their digits, not as written: b12 before b013, listed b013 first.
      [['b013.png', 'b12.png'], 'b12.png'],
      // Every run alike as far as the shorter goes: the shorter first, b before b1.
      [['b.png', 'b1.png'], 'b.png'],
    ] as const)('builds of one age %j: %s is evicted first (round-3 low 7)', async (pair, first) => {
      const t = await rooted(pair.map((name) => [name, 10, 2_000] as const));
      expect(await t.spaces.writeFromPlugin('lab', past(20, 1), written('c1.png', 'new'), live())).toEqual({
        ok: true,
      });
      expect(removals(t)).toEqual([`removeFiles ${VOLUME} ${first}`]);
    });
  });

  it('a write-back whose staging copy exits non-zero answers failed and leaves the held names as they were, the staging folder rolled back (agent-files R3a; the s2 review R1-DESIGN-003)', async () => {
    const { runtime, spaces, logger } = await ready();
    const volume = present(runtime.volumes.get(VOLUME), 'the lab volume');
    volume.entries.set('held.txt', file('held\n'));
    // The staging copy fails partway: Docker has extracted the folder and its file, then exits 1.
    let extracted: string[] = [];
    runtime.onCopyIn = async (_name, input) => {
      await applyTar(volume, input.bytes);
      extracted = [...volume.entries.keys()];
      return { kind: 'exited', code: 1, stderr: 'cannot overwrite' };
    };
    expect(await spaces.writeFromPlugin('lab', { entries: 1, bytes: 7 }, written('w.txt', 'w'), live())).toEqual({
      ok: false,
      reason: 'failed',
      detail: 'the copy into the space failed: docker cp exited 1: cannot overwrite',
    });
    expect(extracted).toEqual(['held.txt', FOLDER, `${FOLDER}/w.txt`]);
    // The staging folder rolled back: nothing of the write is in the space; the held name untouched.
    expect(runtime.rollbacks).toEqual([{ volume: VOLUME, image: IMAGE, folder: FOLDER }]);
    expect(Object.fromEntries(volume.entries)).toEqual({ 'held.txt': file('held\n') });
    expect(runtime.calls).toEqual([
      MEASURE,
      `copyIn ${HOLDER}`,
      `copyIn ${HOLDER} input ended, end blocks present`,
      `copyIn ${HOLDER} exit 1`,
      `rollback ${VOLUME} ${FOLDER}`,
    ]);
    expect(logger.entries).toEqual([CREATED]);
  });

  it('a write-back redraws its staging folder while the measurement shows an entry of that name', async () => {
    // The space's label takes the first draw, so the write-back's first folder is the taken one.
    const { runtime, spaces, logger } = await ready({
      draws: ['5'.repeat(32), 'aaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb'],
    });
    const volume = present(runtime.volumes.get(VOLUME), 'the lab volume');
    volume.entries.set('plugin-aaaaaaaaaaaaaaaa', { type: 'dir', owner: '1000:1000' });
    expect(
      await spaces.writeFromPlugin('lab', { entries: 1, bytes: 7 }, written('out.txt', 'result\n'), live()),
    ).toEqual({ ok: true });
    expect(await headersOf(present(runtime.copyIns[0], 'the staging copy').bytes)).toEqual([
      { name: 'channel/plugin-bbbbbbbbbbbbbbbb/out.txt', type: '0', size: 7, mode: 0o644, mtime: 1 },
    ]);
    expect(runtime.rollbacks).toEqual([{ volume: VOLUME, image: IMAGE, folder: 'plugin-bbbbbbbbbbbbbbbb' }]);
    // The taken folder is untouched; the staging one is gone.
    expect(Object.fromEntries(volume.entries)).toEqual({
      'plugin-aaaaaaaaaaaaaaaa': { type: 'dir', owner: '1000:1000' },
      'out.txt': file('result\n'),
    });
    // The redraw is the measurement's: one measurement, and the redrawn folder's staging, move and removal.
    expect([runtime.calls, logger.entries]).toEqual([writeCalls('plugin-bbbbbbbbbbbbbbbb'), [CREATED]]);
  });

  it.each([
    [
      'the call’s end',
      (end: AbortController): void => {
        end.abort(new Error('the call passed its bound'));
      },
      'the call passed its bound',
      [] as string[],
      [] as unknown[],
      true,
    ],
    [
      'the daemon’s stop',
      (_end: AbortController, spaces: ChannelFileSpaces): void => {
        spaces.stop();
      },
      'the daemon is stopping',
      [] as string[],
      // The stop kills the rollback too: what the killed copy left goes with the volume at the stop's reclaim.
      [
        {
          level: 'warn',
          event: 'files.rollback_abandoned',
          fields: { channel: 'lab', volume: VOLUME, folder: FOLDER },
        },
      ],
      true,
    ],
    [
      'the channel’s removal',
      (_end: AbortController, spaces: ChannelFileSpaces): void => {
        void spaces.remove('lab');
      },
      'channel lab is stopping',
      [`removeContainer ${HOLDER}`, `removeVolume ${VOLUME}`],
      [
        {
          level: 'warn',
          event: 'files.rollback_abandoned',
          fields: { channel: 'lab', volume: VOLUME, folder: FOLDER },
        },
        { level: 'info', event: 'files.space_removed', fields: { channel: 'lab', volume: VOLUME } },
      ],
      false,
    ],
  ])(
    '%s reaches the staging copy as its signal and kills it: nothing is staged or moved, the folder’s rollback runs — killed in turn by the stop or the removal, files.rollback_abandoned — and the end rejects the write (the cleanup review’s R1-DESIGN-008)',
    async (_label, ending, reason, after, logged, kept) => {
      const { runtime, spaces, logger } = await ready();
      const volume = present(runtime.volumes.get(VOLUME), 'the lab volume');
      volume.entries.set('held.txt', file('held\n'));
      const before = logger.entries.length;
      const signals: (AbortSignal | undefined)[] = [];
      // docker cp of the staging tar never answers on its own: only the signal it was given ends it.
      runtime.onCopyIn = (_name, _input, signal) => {
        signals.push(signal);
        return hangs(signal);
      };
      const end = new AbortController();
      const writing = watch(spaces.writeFromPlugin('lab', { entries: 1, bytes: 1 }, written('w.txt', 'w'), end.signal));
      await vi.advanceTimersByTimeAsync(0);
      expect([writing.settled, signals.map((s) => s?.aborted)]).toEqual([false, [false]]);
      ending(end, spaces);
      await vi.advanceTimersByTimeAsync(0);
      expect([writing, signals.map((s) => s?.aborted)]).toEqual([{ settled: true, error: new Error(reason) }, [true]]);
      expect(runtime.calls).toEqual([
        MEASURE,
        `copyIn ${HOLDER}`,
        `copyIn ${HOLDER} input ended, end blocks present`,
        `rollback ${VOLUME} ${FOLDER}`,
        ...after,
      ]);
      expect(logger.entries.slice(before)).toEqual(logged);
      expect(runtime.volumes.has(VOLUME)).toBe(kept);
      expect(Object.fromEntries(volume.entries)).toEqual({ 'held.txt': file('held\n') });
    },
  );

  it.each([
    [
      'the call',
      (end: AbortController): void => {
        end.abort(new Error('the call passed its bound'));
      },
      'the call passed its bound',
      // Its rollback runs: the space is exactly as it was.
      {},
      [] as unknown[],
    ],
    [
      'the daemon',
      (_end: AbortController, spaces: ChannelFileSpaces): void => {
        spaces.stop();
      },
      'the daemon is stopping',
      // The stop kills the rollback (files.rollback_abandoned): the folder is left for the stop's reclaim, out of the
      // final snapshot; nothing of it is moved.
      { [FOLDER]: { type: 'dir', owner: '0:0' }, [`${FOLDER}/w.txt`]: file('w') },
      [
        {
          level: 'warn',
          event: 'files.rollback_abandoned',
          fields: { channel: 'lab', volume: VOLUME, folder: FOLDER },
        },
      ],
    ],
  ])(
    '%s ended while the staging copy ran, which then exited 0: nothing is moved, the folder’s rollback runs — the call’s leaves the space as it was, the stop kills it and leaves the staged folder to its reclaim — and the end rejects the write, every held name as it was (the deadline check; the s2 review R1-DESIGN-003)',
    async (_label, ending, reason, left, logged) => {
      const { runtime, spaces, logger } = await ready();
      const volume = present(runtime.volumes.get(VOLUME), 'the lab volume');
      volume.entries.set('w.txt', file('held\n'));
      const end = new AbortController();
      runtime.onCopyIn = () => {
        ending(end, spaces);
        return Promise.resolve(undefined);
      };
      const error = await spaces
        .writeFromPlugin('lab', { entries: 1, bytes: 1 }, written('w.txt', 'w'), end.signal)
        .catch((e: unknown) => e);
      expect(error).toStrictEqual(new Error(reason));
      expect(Object.fromEntries(volume.entries)).toEqual({ 'w.txt': file('held\n'), ...left });
      expect(runtime.calls).toEqual([
        MEASURE,
        `copyIn ${HOLDER}`,
        `copyIn ${HOLDER} input ended, end blocks present`,
        `copyIn ${HOLDER} exit 0`,
        `rollback ${VOLUME} ${FOLDER}`,
      ]);
      expect(logger.entries).toEqual([CREATED, ...logged]);
    },
  );

  it('the call ending once its files are being moved into place kills neither the move nor the folder’s removal: the write lands whole', async () => {
    const { runtime, spaces, logger } = await ready();
    const volume = present(runtime.volumes.get(VOLUME), 'the lab volume');
    const end = new AbortController();
    runtime.onCopyIn = (_name, input) => {
      // The move's tar: a link entry, its own.
      if (input.bytes[156] === '1'.charCodeAt(0)) end.abort(new Error('the call passed its bound'));
      return Promise.resolve(undefined);
    };
    expect(
      await spaces.writeFromPlugin('lab', { entries: 1, bytes: 7 }, written('out.txt', 'result\n'), end.signal),
    ).toEqual({ ok: true });
    expect(end.signal.aborted).toBe(true);
    expect(Object.fromEntries(volume.entries)).toEqual({ 'out.txt': file('result\n') });
    expect(runtime.rollbacks).toEqual([{ volume: VOLUME, image: IMAGE, folder: FOLDER }]);
    expect([runtime.calls, logger.entries]).toEqual([writeCalls(), [CREATED]]);
  });

  it.each([
    [
      'a folder where it writes a file, after a held file it would replace',
      holding(['a.txt', file('old\n')], ['out', { type: 'dir', owner: '1000:1000' }]),
      writtenTree(
        [],
        [
          ['a.txt', 'new\n'],
          ['out', 'x\n'],
        ],
      ),
      'the space holds a folder at out, where the command wrote a file; nothing was moved',
    ],
    [
      'a file where it writes a folder',
      holding(['out', file('old\n')]),
      writtenTree(['out'], [['out/a.txt', 'a\n']]),
      'the space holds a non-folder at out, where the command wrote a folder; nothing was moved',
    ],
    [
      'a symbolic link where it writes a folder',
      holding(['l', { type: 'link', target: '/etc' }]),
      writtenTree(['l'], [['l/x', 'x\n']]),
      'the space holds a non-folder at l, where the command wrote a folder; nothing was moved',
    ],
    [
      'a file above an entry it writes, the tar naming no folder for it',
      holding(['f', file('old\n')]),
      written('f/x', 'x\n'),
      'the space holds a non-folder at f, which f/x is below; nothing was moved',
    ],
  ])(
    'a write-back whose place the space holds as the other kind — %s — is refused before anything moves: the space exactly as it was, the folder rolled back (the cleanup review’s R1-DESIGN-009)',
    async (_label, held, tree, detail) => {
      const { runtime, spaces, logger } = await ready();
      const volume = present(runtime.volumes.get(VOLUME), 'the lab volume');
      for (const [name, entry] of held) volume.entries.set(name, entry);
      const before = logger.entries.length;
      expect(await spaces.writeFromPlugin('lab', { entries: 2, bytes: 2 }, tree, live())).toEqual({
        ok: false,
        reason: 'failed',
        detail,
      });
      expect(Object.fromEntries(volume.entries)).toEqual(Object.fromEntries(held));
      // Measured, staged, the folder rolled back: no move.
      expect(runtime.calls).toEqual([
        MEASURE,
        `copyIn ${HOLDER}`,
        `copyIn ${HOLDER} input ended, end blocks present`,
        `copyIn ${HOLDER} exit 0`,
        `rollback ${VOLUME} ${FOLDER}`,
      ]);
      expect(logger.entries.slice(before)).toEqual([]);
    },
  );

  it('a write-back into a folder the space holds keeps the folder and what it holds, and writes below it', async () => {
    const { runtime, spaces, logger } = await ready();
    const volume = present(runtime.volumes.get(VOLUME), 'the lab volume');
    volume.entries.set('out', { type: 'dir', owner: '1000:1000' });
    volume.entries.set('out/old.txt', file('old\n'));
    expect(
      await spaces.writeFromPlugin(
        'lab',
        { entries: 2, bytes: 2 },
        writtenTree(['out'], [['out/a.txt', 'a\n']]),
        live(),
      ),
    ).toEqual({ ok: true });
    expect(Object.fromEntries(volume.entries)).toEqual({
      out: { type: 'dir', owner: '1000:1000' },
      'out/old.txt': file('old\n'),
      'out/a.txt': file('a\n'),
    });
    expect([runtime.calls, logger.entries]).toEqual([writeCalls(), [CREATED]]);
  });

  /** A tar of `entries` in exactly this order: a folder by its name alone, a file by its name and content. */
  const inOrder = (entries: readonly (readonly [string] | readonly [string, string])[]) => () =>
    sends(
      Buffer.concat([
        ...entries.flatMap(([name, content]) =>
          content === undefined
            ? [tarEntryHeader(`channel/${name}`, 'directory', 0, 1)]
            : [
                tarEntryHeader(`channel/${name}`, 'file', Buffer.byteLength(content), 1),
                Buffer.from(content),
                Buffer.alloc(padOf(Buffer.byteLength(content))),
              ],
        ),
        Buffer.alloc(1024),
      ]),
    );

  it.each([
    [
      'a folder where the write puts a file',
      ['b', { type: 'dir', owner: '1000:1000' }] as const,
      inOrder([
        ['a.txt', 'new\n'],
        ['b', 'b\n'],
      ]),
      'cannot overwrite directory "/channel/b" with non-directory "/"',
    ],
    [
      'a file where the write puts a folder',
      ['d', file('agent\n')] as const,
      inOrder([['a.txt', 'new\n'], ['d'], ['d/x', 'x\n']]),
      'cannot overwrite non-directory "/channel/d" with directory "/"',
    ],
    [
      'a file where the write’s file needs a folder the tar does not name',
      ['d', file('agent\n')] as const,
      inOrder([
        ['a.txt', 'new\n'],
        ['d/x', 'x\n'],
      ]),
      `link /channel/${FOLDER}/d/x /channel/d/x: not a directory`,
    ],
  ])(
    'a move docker refuses part-way — an agent, which never takes the lock, made %s since the measurement — cannot be undone: what it moved first stays, the agent’s entry is kept, the folder is removed, and the call answers failed saying so (the residual of the cleanup review’s R1-DESIGN-009; the fake refusing as docker does, leftover 4)',
    async (_label, [name, made], tree, refusal) => {
      const { runtime, spaces, logger } = await ready();
      const volume = present(runtime.volumes.get(VOLUME), 'the lab volume');
      volume.entries.set('a.txt', file('old\n'));
      const before = logger.entries.length;
      runtime.onCopyIn = () => {
        // Once the space is measured and the tar staged, the agent makes its entry.
        if (runtime.copyIns.length === 1) volume.entries.set(name, made);
        return Promise.resolve(undefined);
      };
      expect(await spaces.writeFromPlugin('lab', { entries: 3, bytes: 6 }, tree, live())).toEqual({
        ok: false,
        reason: 'failed',
        detail: `moving the staged files into place failed: docker cp exited 1: Error response from daemon: ${refusal}; whatever it moved before it stopped stays in place`,
      });
      // a.txt was moved before docker refused the agent's place: it holds the write, one name; the folder is gone.
      expect(Object.fromEntries(volume.entries)).toEqual({ 'a.txt': file('new\n'), [name]: made });
      expect(runtime.calls).toEqual([
        MEASURE,
        `copyIn ${HOLDER}`,
        `copyIn ${HOLDER} input ended, end blocks present`,
        `copyIn ${HOLDER} exit 0`,
        `copyIn ${HOLDER}`,
        `copyIn ${HOLDER} input ended, end blocks present`,
        `copyIn ${HOLDER} exit 1`,
        `rollback ${VOLUME} ${FOLDER}`,
      ]);
      expect(logger.entries.slice(before)).toEqual([]);
    },
  );

  it('a write-back whose move’s docker cp client rejects answers failed, saying what it moved may stay, and removes the staging folder (the cleanup review’s R1-DESIGN-010)', async () => {
    const { runtime, spaces, logger } = await ready();
    const volume = present(runtime.volumes.get(VOLUME), 'the lab volume');
    const before = logger.entries.length;
    runtime.onCopyIn = () =>
      runtime.copyIns.length === 2 ? Promise.reject(new Error('spawn docker EAGAIN')) : Promise.resolve(undefined);
    expect(
      await spaces.writeFromPlugin('lab', { entries: 1, bytes: 7 }, written('out.txt', 'result\n'), live()),
    ).toEqual({
      ok: false,
      reason: 'failed',
      detail:
        'moving the staged files into place failed: spawn docker EAGAIN; whatever it moved before it stopped stays in place',
    });
    expect(Object.fromEntries(volume.entries)).toEqual({});
    expect(runtime.calls).toEqual([
      MEASURE,
      `copyIn ${HOLDER}`,
      `copyIn ${HOLDER} input ended, end blocks present`,
      `copyIn ${HOLDER} exit 0`,
      `copyIn ${HOLDER}`,
      `copyIn ${HOLDER} input ended, end blocks present`,
      `rollback ${VOLUME} ${FOLDER}`,
    ]);
    expect(logger.entries.slice(before)).toEqual([]);
  });

  it('a write-back’s move and its folder’s removal share one bound, WRITE_BACK_FINISH_MS, which the call’s end does not shorten: a move that never answers is killed at it, its folder kept for a retry and logged files.rollback_failed, and the call answered failed (the cleanup review’s R1-DESIGN-008, R1-DOCS-004)', async () => {
    const { runtime, spaces, logger } = await ready();
    const volume = present(runtime.volumes.get(VOLUME), 'the lab volume');
    const before = logger.entries.length;
    const end = new AbortController();
    runtime.onCopyIn = (_name, _input, signal) => {
      if (runtime.copyIns.length === 1) return Promise.resolve(undefined);
      // The call ends as its move begins.
      end.abort(new Error('the call passed its bound'));
      return hangs(signal);
    };
    const writing = watch(
      spaces.writeFromPlugin('lab', { entries: 1, bytes: 7 }, written('out.txt', 'result\n'), end.signal),
    );
    await vi.advanceTimersByTimeAsync(WRITE_BACK_FINISH_MS - 1);
    expect(writing.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const bound = new Error("the write-back's finish passed its bound of 60000 ms");
    expect(writing).toEqual({
      settled: true,
      value: {
        ok: false,
        reason: 'failed',
        detail: `moving the staged files into place failed: ${bound.message}; whatever it moved before it stopped stays in place; ${RETRIED}`,
      },
    });
    // The removal began with the bound already passed: killed at once, the folder left with its staged file.
    expect(logger.entries.slice(before)).toEqual([rollbackFailed(bound)]);
    expect(Object.fromEntries(volume.entries)).toEqual({
      [FOLDER]: { type: 'dir', owner: '0:0' },
      [`${FOLDER}/out.txt`]: file('result\n'),
    });
    expect(runtime.calls).toEqual([
      MEASURE,
      `copyIn ${HOLDER}`,
      `copyIn ${HOLDER} input ended, end blocks present`,
      `copyIn ${HOLDER} exit 0`,
      `copyIn ${HOLDER}`,
      `copyIn ${HOLDER} input ended, end blocks present`,
      `rollback ${VOLUME} ${FOLDER}`,
    ]);
  });

  it('a write-back whose staging folder cannot be removed once its files are in place answers failed, saying they are, logs files.rollback_failed naming the folder, and keeps the folder — its file a second name of the written one — for a retry (the cleanup review’s R1-DESIGN-011)', async () => {
    const { runtime, spaces, logger } = await ready();
    const volume = present(runtime.volumes.get(VOLUME), 'the lab volume');
    runtime.onRollback = () => Promise.resolve(RM_FAILS);
    const before = logger.entries.length;
    expect(
      await spaces.writeFromPlugin('lab', { entries: 1, bytes: 7 }, written('out.txt', 'result\n'), live()),
    ).toEqual({ ok: false, reason: 'failed', detail: `the files are in place, but ${RETRIED}` });
    expect(logger.entries.slice(before)).toEqual([rollbackFailed(RM_ERROR)]);
    expect([...volume.entries.keys()]).toEqual([FOLDER, `${FOLDER}/out.txt`, 'out.txt']);
    expect(volume.entries.get('out.txt')).toBe(volume.entries.get(`${FOLDER}/out.txt`));
    // Measured, staged, moved, and the folder's removal tried once.
    expect(runtime.calls).toEqual(writeCalls());
  });

  it('a snapshot retries a left staging folder’s removal first: while it fails, the snapshot is refused naming the folder, copying nothing; once it succeeds, the copy holds each written file once and no hard link (the cleanup review’s R1-DESIGN-011)', async () => {
    const t = await ready();
    await leaveFolder(t);
    const chunks: Buffer[] = [];
    let plan: SnapshotPlan | undefined;
    const take = () =>
      t.spaces.snapshot(
        'lab',
        (given) => {
          plan = given;
          return into(chunks);
        },
        live(),
      );
    expect(await take()).toEqual({ ok: false, detail: SECOND_NAMES });
    expect([t.runtime.calls, plan, t.logger.entries]).toEqual([
      [`rollback ${VOLUME} ${FOLDER}`],
      undefined,
      [rollbackFailed(RM_ERROR)],
    ]);
    t.runtime.onRollback = () => Promise.resolve(undefined);
    t.runtime.calls.length = 0;
    expect(await take()).toEqual({ ok: true });
    expect(t.runtime.calls).toEqual([`rollback ${VOLUME} ${FOLDER}`, `copyOut ${HOLDER} /channel`]);
    expect(namesOf(chunks)).toEqual([
      ['channel/', '5'],
      ['channel/out.txt', '0'],
    ]);
    // The folder is gone, so no snapshot need leave it out.
    expect([`channel/${FOLDER}`, 'channel/out.txt'].map(present(plan, 'the snapshot plan').skip)).toEqual([
      false,
      false,
    ]);
  });

  it('a write-back retries a left staging folder’s removal first: while it fails, the write is refused, nothing measured or copied; once it succeeds, the write proceeds (the cleanup review’s R1-DESIGN-011)', async () => {
    const t = await ready();
    const volume = await leaveFolder(t);
    const again = () =>
      t.spaces.writeFromPlugin('lab', { entries: 1, bytes: 7 }, written('out.txt', 'second\n'), live());
    expect(await again()).toEqual({
      ok: false,
      reason: 'failed',
      detail: `the staging folder ${FOLDER} an earlier write-back left in the space could not be removed`,
    });
    expect([t.runtime.calls, t.logger.entries]).toEqual([[`rollback ${VOLUME} ${FOLDER}`], [rollbackFailed(RM_ERROR)]]);
    t.runtime.onRollback = () => Promise.resolve(undefined);
    t.runtime.calls.length = 0;
    expect(await again()).toEqual({ ok: true });
    expect(t.runtime.calls).toEqual([
      `rollback ${VOLUME} ${FOLDER}`,
      MEASURE,
      `copyIn ${HOLDER}`,
      `copyIn ${HOLDER} input ended, end blocks present`,
      `copyIn ${HOLDER} exit 0`,
      `copyIn ${HOLDER}`,
      `copyIn ${HOLDER} input ended, end blocks present`,
      `copyIn ${HOLDER} exit 0`,
      `rollback ${VOLUME} plugin-0000000000000002`,
    ]);
    expect(Object.fromEntries(volume.entries)).toEqual({ 'out.txt': file('second\n') });
  });

  it('the call’s end kills a left staging folder’s retried removal, logged files.rollback_failed, the folder kept; the end rejects the write, nothing measured (the cleanup review’s R1-DESIGN-008, R1-DESIGN-011)', async () => {
    const t = await ready();
    const volume = await leaveFolder(t);
    t.runtime.onRollback = (_spec, signal) => hangs(signal);
    const end = new AbortController();
    const writing = watch(t.spaces.writeFromPlugin('lab', { entries: 1, bytes: 1 }, written('w.txt', 'w'), end.signal));
    await vi.advanceTimersByTimeAsync(0);
    expect(writing.settled).toBe(false);
    const reason = new Error('the call passed its bound');
    end.abort(reason);
    await vi.advanceTimersByTimeAsync(0);
    expect([writing, t.runtime.calls, t.logger.entries]).toEqual([
      { settled: true, error: reason },
      [`rollback ${VOLUME} ${FOLDER}`],
      [rollbackFailed(reason)],
    ]);
    expect([...volume.entries.keys()]).toEqual([FOLDER, `${FOLDER}/out.txt`, 'out.txt']);
  });

  it('a read of the whole space retries a left staging folder’s removal first and is refused while it fails; a read below the root is neither refused nor retries (the cleanup review’s R1-DESIGN-011)', async () => {
    const t = await ready();
    await leaveFolder(t);
    expect(await t.spaces.readForPlugin('lab', '', into([]), live())).toEqual({ ok: false, detail: SECOND_NAMES });
    const one: Buffer[] = [];
    expect(await t.spaces.readForPlugin('lab', 'out.txt', into(one), live())).toEqual({ ok: true });
    expect(namesOf(one)).toEqual([['out.txt', '0']]);
    expect([t.runtime.calls, t.logger.entries]).toEqual([
      [`rollback ${VOLUME} ${FOLDER}`, `copyOut ${HOLDER} /channel/out.txt`],
      [rollbackFailed(RM_ERROR)],
    ]);
    t.runtime.onRollback = () => Promise.resolve(undefined);
    t.runtime.calls.length = 0;
    const all: Buffer[] = [];
    expect(await t.spaces.readForPlugin('lab', '', into(all), live())).toEqual({ ok: true });
    expect([t.runtime.calls, namesOf(all)]).toEqual([
      [`rollback ${VOLUME} ${FOLDER}`, `copyOut ${HOLDER} /channel`],
      [
        ['channel/', '5'],
        ['channel/out.txt', '0'],
      ],
    ]);
  });

  it('a staging folder left before its move — a failed staging copy whose rollback failed — holds no second name: a snapshot retries its removal and, while that fails, still copies, leaving the folder out (the cleanup review’s R1-DESIGN-011)', async () => {
    const { runtime, spaces, logger } = await ready();
    const volume = present(runtime.volumes.get(VOLUME), 'the lab volume');
    // The staging copy extracts its file, then exits 1.
    runtime.onCopyIn = async (_name, input) => {
      await applyTar(volume, input.bytes);
      return { kind: 'exited', code: 1, stderr: 'x' } satisfies DockerOutcome;
    };
    runtime.onRollback = () => Promise.resolve(RM_FAILS);
    const before = logger.entries.length;
    expect(await spaces.writeFromPlugin('lab', { entries: 1, bytes: 1 }, written('w.txt', 'w'), live())).toEqual({
      ok: false,
      reason: 'failed',
      detail: `the copy into the space failed: docker cp exited 1: x; ${RETRIED}`,
    });
    const chunks: Buffer[] = [];
    let plan: SnapshotPlan | undefined;
    expect(
      await spaces.snapshot(
        'lab',
        (given) => {
          plan = given;
          return into(chunks);
        },
        live(),
      ),
    ).toEqual({ ok: true });
    expect([`channel/${FOLDER}`, `channel/${FOLDER}/w.txt`].map(present(plan, 'the snapshot plan').skip)).toEqual([
      true,
      true,
    ]);
    expect(namesOf(chunks)).toEqual([
      ['channel/', '5'],
      [`channel/${FOLDER}/`, '5'],
      [`channel/${FOLDER}/w.txt`, '0'],
    ]);
    expect(runtime.calls).toEqual([
      MEASURE,
      `copyIn ${HOLDER}`,
      `copyIn ${HOLDER} input ended, end blocks present`,
      `copyIn ${HOLDER} exit 1`,
      `rollback ${VOLUME} ${FOLDER}`,
      `rollback ${VOLUME} ${FOLDER}`,
      `copyOut ${HOLDER} /channel`,
    ]);
    expect(logger.entries.slice(before)).toEqual([rollbackFailed(RM_ERROR), rollbackFailed(RM_ERROR)]);
  });

  it('the daemon’s stop kills a write-back’s move and its folder’s removal (files.rollback_abandoned), what it moved standing; the final snapshot removes the folder before it copies, so it holds no hard link (the cleanup review’s R1-DESIGN-011)', async () => {
    const { runtime, spaces, logger } = await ready();
    const volume = present(runtime.volumes.get(VOLUME), 'the lab volume');
    runtime.onCopyIn = async (_name, input, signal) => {
      if (runtime.copyIns.length === 1) return undefined;
      // The move extracts its link, then the daemon stops before docker cp exits.
      await applyTar(volume, input.bytes);
      spaces.stop();
      return hangs(signal);
    };
    const before = logger.entries.length;
    expect(
      await spaces.writeFromPlugin('lab', { entries: 1, bytes: 7 }, written('out.txt', 'result\n'), live()),
    ).toEqual({
      ok: false,
      reason: 'failed',
      detail: `moving the staged files into place failed: the daemon is stopping; whatever it moved before it stopped stays in place; ${RETRIED}`,
    });
    expect(logger.entries.slice(before)).toEqual([
      { level: 'warn', event: 'files.rollback_abandoned', fields: { channel: 'lab', volume: VOLUME, folder: FOLDER } },
    ]);
    const chunks: Buffer[] = [];
    expect(await spaces.snapshot('lab', () => into(chunks), live())).toEqual({ ok: true });
    expect(Object.fromEntries(volume.entries)).toEqual({ 'out.txt': file('result\n') });
    expect(namesOf(chunks)).toEqual([
      ['channel/', '5'],
      ['channel/out.txt', '0'],
    ]);
    expect(runtime.calls).toEqual([
      MEASURE,
      `copyIn ${HOLDER}`,
      `copyIn ${HOLDER} input ended, end blocks present`,
      `copyIn ${HOLDER} exit 0`,
      `copyIn ${HOLDER}`,
      `copyIn ${HOLDER} input ended, end blocks present`,
      `rollback ${VOLUME} ${FOLDER}`,
      `rollback ${VOLUME} ${FOLDER}`,
      `copyOut ${HOLDER} /channel`,
    ]);
  });

  // Pinned here, a test the public copy ships (docs/plans/archive/oss-release.md R12): the two cases above, an upload and a
  // plugin's read each refused space_busy, wait exactly these figures, and film-crew R23's join timeout counts each.
  it('UPLOAD_LOCK_WAIT_MS is 60 s and RETURN_LOCK_WAIT_MS 10 s: how long an upload or a write-back, and a return or a plugin’s read, waits for its channel’s lock before space_busy (agent-files R3a, R12)', () => {
    expect([UPLOAD_LOCK_WAIT_MS, RETURN_LOCK_WAIT_MS]).toEqual([60_000, 10_000]);
  });

  it('SPACE_LOCK_WAIT_MS is 300 s and WRITE_BACK_FINISH_MS 60 s: past the longest holder — a write-back whose left folder’s removal, measurement and staging copy each run to the 60 s docker bound and whose finish runs to its own — so a fill queued behind it gets the lock (the cleanup review’s R1-DESIGN-007)', async () => {
    expect([SPACE_LOCK_WAIT_MS, WRITE_BACK_FINISH_MS]).toEqual([300_000, 60_000]);
    const t = await ready();
    await leaveFolder(t);
    const start = Date.now();
    const at: [number, string][] = [];
    t.runtime.onRollback = (spec, signal) => {
      at.push([Date.now() - start, `rollback ${spec.folder}`]);
      return takes(60_000, signal);
    };
    t.runtime.onListSpace = (spec) => {
      at.push([Date.now() - start, `listSpace ${JSON.stringify(spec.after)}`]);
      return takes(60_000);
    };
    t.runtime.onCopyIn = (_name, _input, signal) => {
      at.push([Date.now() - start, `copyIn ${String(t.runtime.copyIns.length)}`]);
      // The staging copy runs to its bound and exits 0; the move never answers.
      return t.runtime.copyIns.length === 1 ? takes(60_000, signal) : hangs(signal);
    };
    const writing = watch(t.spaces.writeFromPlugin('lab', { entries: 1, bytes: 1 }, written('w.txt', 'w'), live()));
    await vi.advanceTimersByTimeAsync(0);
    const fill: SpaceFill = {
      archive: () => sends(Buffer.concat([tarDirectory('channel/', 1), Buffer.alloc(1024)])),
      table: [],
    };
    const filling = watch(t.spaces.fillIfEmpty('lab', fill));
    await vi.advanceTimersByTimeAsync(240_000);
    expect(writing).toEqual({
      settled: true,
      value: {
        ok: false,
        reason: 'failed',
        detail: `moving the staged files into place failed: the write-back's finish passed its bound of 60000 ms; whatever it moved before it stopped stays in place; its staging folder plugin-0000000000000002 could not be removed, and is retried before the space is next written, read whole or saved`,
      },
    });
    await vi.advanceTimersByTimeAsync(60_000);
    // The fill had the lock at 240 s and measured a space that holds files: nothing filled, no lock failure.
    expect(filling).toEqual({ settled: true, value: false });
    expect(at).toEqual([
      [0, `rollback ${FOLDER}`],
      [60_000, 'listSpace ""'],
      [120_000, 'copyIn 1'],
      [180_000, 'copyIn 2'],
      [240_000, 'rollback plugin-0000000000000002'],
      [240_000, 'listSpace ""'],
    ]);
    // The left folder's retried removal succeeds (after leaveFolder cleared the log); the finish's bound kills the move,
    // and the new folder's removal, given the spent bound, fails at once: files.rollback_failed names it.
    expect(t.logger.entries).toEqual([
      rollbackFailed(new Error("the write-back's finish passed its bound of 60000 ms"), 'plugin-0000000000000002'),
    ]);
  });

  /** A symbolic link's entry, `channel/l`: tarFile's header with its type made `2` and its checksum recomputed. */
  function symlinkEntry(): Buffer {
    const link = Buffer.from(tarFile('channel/l', Buffer.alloc(0), 1));
    link.write('2', 156, 1, 'ascii');
    link.write('        ', 148, 8, 'ascii');
    let sum = 0;
    for (const byte of link) sum += byte;
    link.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
    return link;
  }

  it.each([
    [
      'an entry not under channel/',
      [tarFile('etc/passwd', Buffer.from('root'), 1), Buffer.alloc(1024)],
      'etc/passwd: not under channel/, which the write rules guarantee',
    ],
    [
      'the space’s root itself',
      [tarDirectory('channel', 1), Buffer.alloc(1024)],
      'channel/: not under channel/, which the write rules guarantee',
    ],
    [
      'a .. part',
      [tarFile('channel/../x', Buffer.from('x'), 1), Buffer.alloc(1024)],
      'channel/../x: not under channel/, which the write rules guarantee',
    ],
    [
      'a link',
      [symlinkEntry(), Buffer.alloc(1024)],
      'channel/l: not a folder or a regular file, which the write rules guarantee',
    ],
    [
      'no end marker',
      [tarFile('channel/x', Buffer.from('x'), 1)],
      "(the archive's end): the archive ends before its end marker",
    ],
  ])(
    'a write-back tar with %s — which plugins.ts never writes — fails loudly, the staging folder rolled back',
    async (_label, blocks, why) => {
      const { runtime, spaces, logger } = await ready();
      const error = await spaces
        .writeFromPlugin('lab', { entries: 1, bytes: 1 }, () => sends(Buffer.concat(blocks)), live())
        .catch((e: unknown) => e);
      expect(error).toStrictEqual(new Error(`the write-back tar does not stage: ${why}`));
      expect(Object.fromEntries(present(runtime.volumes.get(VOLUME), 'the lab volume').entries)).toEqual({});
      expect(runtime.rollbacks).toEqual([{ volume: VOLUME, image: IMAGE, folder: FOLDER }]);
      // Measured, the staging copy rejected as it read the tar (no exit), the folder rolled back; the error is the
      // call's to report, and the unit logs nothing of it.
      expect([runtime.calls, logger.entries]).toEqual([
        [MEASURE, `copyIn ${HOLDER}`, `rollback ${VOLUME} ${FOLDER}`],
        [CREATED],
      ]);
    },
  );

  it.each([
    [
      'passes its bound',
      { kind: 'timeout' } satisfies DockerOutcome,
      'timeout',
      'the copy into the space did not finish within its bound',
    ],
    [
      'exits 1',
      { kind: 'exited', code: 1, stderr: 'Error: cannot overwrite non-directory' } satisfies DockerOutcome,
      '1',
      'the copy into the space failed: docker cp exited 1: Error: cannot overwrite non-directory',
    ],
  ])(
    'a write-back whose copy %s fails, saying so, the staging folder rolled back',
    async (_label, outcome, exit, detail) => {
      const { runtime, spaces, logger } = await ready();
      const volume = present(runtime.volumes.get(VOLUME), 'the lab volume');
      // Docker extracts the staging folder, then the copy fails.
      runtime.onCopyIn = async (_name, input) => {
        await applyTar(volume, input.bytes);
        return outcome;
      };
      expect(await spaces.writeFromPlugin('lab', { entries: 1, bytes: 1 }, written('w.txt', 'w'), live())).toEqual({
        ok: false,
        reason: 'failed',
        detail,
      });
      expect(runtime.copyIns.map((c) => [c.name, c.endBlocks])).toEqual([[HOLDER, true]]);
      expect(await headersOf(present(runtime.copyIns[0], 'the staging copy').bytes)).toEqual([
        { name: `channel/${FOLDER}/w.txt`, type: '0', size: 1, mode: 0o644, mtime: 1 },
      ]);
      expect(runtime.rollbacks).toEqual([{ volume: VOLUME, image: IMAGE, folder: FOLDER }]);
      expect(runtime.calls).toEqual([
        MEASURE,
        `copyIn ${HOLDER}`,
        `copyIn ${HOLDER} input ended, end blocks present`,
        `copyIn ${HOLDER} exit ${exit}`,
        `rollback ${VOLUME} ${FOLDER}`,
      ]);
      expect(Object.fromEntries(volume.entries)).toEqual({});
      expect(logger.entries).toEqual([CREATED]);
    },
  );

  it('a write-back whose measurement meets a page holding a line that is no entry fails, naming it, copying nothing', async () => {
    const { runtime, spaces, logger } = await ready();
    runtime.onListSpace = () => Promise.resolve(listed({ stdout: page('etc/passwd') }));
    expect(await spaces.writeFromPlugin('lab', { entries: 1, bytes: 1 }, written('w.txt', 'w'), live())).toEqual({
      ok: false,
      reason: 'failed',
      detail: 'measuring the space failed: the listing holds a line that is no entry: "etc/passwd"',
    });
    expect([runtime.calls, runtime.copyIns]).toEqual([[MEASURE], []]);
    // A refused write-back is its call's to report: the unit logs nothing of it.
    expect(logger.entries).toEqual([CREATED]);
  });

  it('a write-back answers a channel with no space, a lock busy for 60 s, and a call ended while it waits, copying nothing', async () => {
    const t = await ready();
    expect(await t.spaces.writeFromPlugin('other', { entries: 1, bytes: 1 }, written('w.txt', 'w'), live())).toEqual({
      ok: false,
      reason: 'failed',
      detail: 'channel other has no file space',
    });
    await holdLock(t);
    const busy = watch(t.spaces.writeFromPlugin('lab', { entries: 1, bytes: 1 }, written('w.txt', 'w'), live()));
    await vi.advanceTimersByTimeAsync(59_999);
    expect(busy.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(busy).toEqual({
      settled: true,
      value: { ok: false, reason: 'failed', detail: 'the space was busy for 60000 ms' },
    });
    const call = new AbortController();
    const ended = t.spaces.writeFromPlugin('lab', { entries: 1, bytes: 1 }, written('w.txt', 'w'), call.signal);
    await vi.advanceTimersByTimeAsync(10);
    call.abort(new Error('the call passed its bound'));
    expect(await ended).toEqual({ ok: false, reason: 'failed', detail: 'the call ended before the space was free' });
    expect([t.runtime.calls, t.runtime.copyIns, t.logger.entries]).toEqual([
      [`copyOut ${HOLDER} /channel`],
      [],
      [CREATED],
    ]);
  });

  // model-training-team R29: a private space is read and written back by the channel space's rules, in its own holder
  // and within its own bounds; its state of its own, so a write-back's staging and measure never touch the channel's.
  describe('of a private space (model-training-team R29)', () => {
    const EVAL = `${VOLUME}.eval`;
    const EVAL_HOLDER = `${EVAL}-files`;

    it("writes back into the private space's own holder, measured against its own bounds, and reads it there", async () => {
      const t = await ready();
      await t.spaces.ensurePrivate('lab', { name: 'eval', bytes: 100, entries: 3 }, IMAGE);
      t.runtime.calls.length = 0;
      t.runtime.copyIns.length = 0;
      expect(
        await t.spaces.writeFromPlugin('lab', { entries: 1, bytes: 7 }, written('out.txt', 'result\n'), live(), 'eval'),
      ).toEqual({ ok: true });
      const evalVolume = present(t.runtime.volumes.get(EVAL), 'the eval volume');
      expect([
        Object.fromEntries(evalVolume.entries),
        [...present(t.runtime.volumes.get(VOLUME), 'the lab volume').entries.keys()],
      ]).toEqual([{ 'out.txt': file('result\n') }, []]);
      expect(t.runtime.calls.filter((c) => !c.startsWith('rollback'))).toEqual([
        `listSpace ${EVAL} "" 10000`,
        `copyIn ${EVAL_HOLDER}`,
        `copyIn ${EVAL_HOLDER} input ended, end blocks present`,
        `copyIn ${EVAL_HOLDER} exit 0`,
        `copyIn ${EVAL_HOLDER}`,
        `copyIn ${EVAL_HOLDER} input ended, end blocks present`,
        `copyIn ${EVAL_HOLDER} exit 0`,
      ]);
      expect(t.runtime.calls.filter((c) => c.startsWith('rollback'))).toEqual([
        expect.stringMatching(new RegExp(`^rollback ${EVAL} plugin-[0-9a-f]{16}$`)),
      ]);
      // Its own bounds, 3 entries: the root, out.txt and two more would be 4.
      expect(
        await t.spaces.writeFromPlugin('lab', { entries: 2, bytes: 2 }, written('w.txt', 'w'), live(), 'eval'),
      ).toEqual({ ok: false, reason: 'space_full', detail: 'the space would hold 4 entries, over its bound of 3' });
      // The refused write left the space as it was.
      expect(Object.fromEntries(evalVolume.entries)).toEqual({ 'out.txt': file('result\n') });
      t.runtime.calls.length = 0;
      const one: Buffer[] = [];
      expect(await t.spaces.readForPlugin('lab', 'out.txt', into(one), live(), 'eval')).toEqual({ ok: true });
      expect(tarEntries(Buffer.concat(one)).map((e) => [e.name, e.size])).toEqual([['out.txt', 7]]);
      expect(t.runtime.calls).toEqual([`copyOut ${EVAL_HOLDER} /channel/out.txt`]);
    });

    it("the channel's removal kills a write-back in flight into its private space before awaiting their lock, then removes both", async () => {
      const t = await ready();
      await t.spaces.ensurePrivate('lab', { name: 'eval', bytes: 100, entries: 3 }, IMAGE);
      t.runtime.calls.length = 0;
      let killedFor = '';
      t.runtime.onCopyIn = async (name, _i, signal) =>
        name === EVAL_HOLDER
          ? hangs(signal).catch((error: unknown) => {
              killedFor = name;
              throw error;
            })
          : undefined;
      const writing = watch(
        t.spaces.writeFromPlugin('lab', { entries: 1, bytes: 1 }, written('w.txt', 'w'), live(), 'eval'),
      );
      await vi.advanceTimersByTimeAsync(10);
      expect(writing.settled).toBe(false);
      const removing = watch(t.spaces.remove('lab'));
      await vi.advanceTimersByTimeAsync(0);
      expect([writing, removing, killedFor]).toEqual([
        { settled: true, error: new Error('channel lab is stopping') },
        { settled: true },
        EVAL_HOLDER,
      ]);
      // Killed in its staging copy, its staging folder abandoned to the removal, and both spaces removed.
      expect(t.runtime.calls).toEqual([
        `listSpace ${EVAL} "" 10000`,
        `copyIn ${EVAL_HOLDER}`,
        `copyIn ${EVAL_HOLDER} input ended, end blocks present`,
        `rollback ${EVAL} plugin-0000000000000002`,
        `removeContainer ${HOLDER}`,
        `removeVolume ${VOLUME}`,
        `removeContainer ${EVAL_HOLDER}`,
        `removeVolume ${EVAL}`,
      ]);
      expect(t.logger.entries.slice(2)).toEqual([
        {
          level: 'warn',
          event: 'files.rollback_abandoned',
          fields: { channel: 'lab', volume: EVAL, folder: 'plugin-0000000000000002' },
        },
        { level: 'info', event: 'files.space_removed', fields: { channel: 'lab', volume: VOLUME } },
        { level: 'info', event: 'files.space_removed', fields: { channel: 'lab', space: 'eval', volume: EVAL } },
      ]);
    });

    it('answers a space the channel has not made, reading and writing nothing; its bounds are refused SpaceNotMade, naming it', async () => {
      const t = await ready();
      expect(() => t.spaces.boundsOf('lab', 'eval')).toThrow(new SpaceNotMade('lab', 'eval'));
      expect([new SpaceNotMade('lab', 'eval').message, new SpaceNotMade('lab', 'eval').name]).toEqual([
        'channel lab has no space eval',
        'SpaceNotMade',
      ]);
      expect(await t.spaces.readForPlugin('lab', 'x', into([]), live(), 'eval')).toEqual({
        ok: false,
        detail: 'channel lab has no space eval',
      });
      expect(
        await t.spaces.writeFromPlugin('lab', { entries: 1, bytes: 1 }, written('w.txt', 'w'), live(), 'eval'),
      ).toEqual({ ok: false, reason: 'failed', detail: 'channel lab has no space eval' });
      expect(t.runtime.calls).toEqual([]);
    });
  });
});

describe('a space measured by listing it, page by page, never by copying it (docs/plans/archive/film-crew.md R32b)', () => {
  const live = () => new AbortController().signal;
  /** A plugin's write-back of one file: its tar, as the call's copy-out read it. */
  const written = (name: string, content: string) => () =>
    sends(Buffer.concat([tarFile(`channel/${name}`, Buffer.from(content), 1), Buffer.alloc(1024)]));
  /** A page with its own last four lines, where {@link page} gives the usual ones. */
  const lines = (...all: string[]): string => all.map((line) => `${line}\0`).join('');

  /** The entries and regular files' bytes of the fake holder's /channel as its tar gives them: the measure R32b replaced. */
  async function tarMeasure(runtime: FakeRuntime): Promise<{ entries: number; bytes: number }> {
    const counted = { entries: 0, bytes: 0 };
    const parser = new TarParser({
      entry: (header: TarHeader) => {
        // The root itself is no entry of the space.
        if (header.name.replace(/\/$/, '') !== 'channel') {
          counted.entries += 1;
          if (header.type === '0') counted.bytes += header.size;
        }
        return Promise.resolve(undefined);
      },
      data: () => Promise.resolve(),
      entryEnd: () => Promise.resolve(undefined),
      end: () => Promise.resolve(),
    });
    await runtime.copyOut(HOLDER, '/channel', async (chunk) => {
      expect(await parser.push(chunk)).toBeUndefined();
      return 'more';
    });
    expect(parser.finish()).toBeUndefined();
    return counted;
  }

  it('a listing of 25,001 entries of files and folders takes three pages, each after the last name of the one before, and its counts equal the tar measure’s on the same tree', async () => {
    const { spaces, runtime, logger } = await ready();
    const volume = present(runtime.volumes.get(VOLUME), 'the lab volume');
    // 250 folders of 99 files each, and one file at the root: 250 + 24,750 + 1 entries, sizes 0 to 6 bytes.
    let bytes = 0;
    for (let d = 0; d < 250; d += 1) {
      const folder = `d${String(d).padStart(3, '0')}`;
      volume.entries.set(folder, { type: 'dir', owner: '1000:1000' });
      for (let f = 0; f < 99; f += 1) {
        const size = (d + f) % 7;
        bytes += size;
        volume.entries.set(`${folder}/f${String(f).padStart(2, '0')}.txt`, file('x'.repeat(size)));
      }
    }
    volume.entries.set('z-last.txt', file('last'));
    bytes += 4;
    expect(volume.entries.size).toBe(25_001);
    const names = [...volume.entries.keys()].sort(byCodeUnit);
    expect(await spaces.usage('lab')).toEqual({
      bytes,
      entries: 25_001,
      free: 100_000_000_000,
      volumeBytes: 200_000_000_000,
    });
    expect(runtime.calls).toEqual([
      MEASURE,
      `listSpace ${VOLUME} ${JSON.stringify(names[9_999])} 10000`,
      `listSpace ${VOLUME} ${JSON.stringify(names[19_999])} 10000`,
    ]);
    // The same tree, measured as it used to be: a tar of all of /channel, every entry and every regular file's bytes.
    runtime.calls.length = 0;
    expect(await tarMeasure(runtime)).toEqual({ bytes, entries: 25_001 });
    expect(runtime.calls).toEqual([`copyOut ${HOLDER} /channel`]);
    expect(logger.entries).toEqual([CREATED]);
  });

  it('a write-back into a space faked at 10 GB is refused space_full from its listing alone: no copy of /channel is made', async () => {
    const { spaces, runtime } = await ready();
    runtime.onListSpace = () =>
      Promise.resolve(listed({ stdout: page('dir 4096 1 reels', 'file 10000000000 1 reels/part-1.mp4') }));
    expect(
      await spaces.writeFromPlugin('lab', { entries: 1, bytes: 7 }, written('out.txt', 'result\n'), live()),
    ).toEqual({
      ok: false,
      reason: 'space_full',
      detail: 'the space would hold 10000000007 bytes, over its bound of 256000000',
    });
    expect([runtime.calls, runtime.copyIns, runtime.rollbacks]).toEqual([[MEASURE], [], []]);
  });

  it('counts a link, a FIFO, a folder and a temp file as entries, and only regular files as bytes', async () => {
    const { spaces, runtime } = await ready();
    const volume = present(runtime.volumes.get(VOLUME), 'the lab volume');
    volume.entries.set('out', { type: 'dir', owner: '1000:1000' });
    volume.entries.set('out/a.txt', file('aaaa'));
    volume.entries.set('link', { type: 'link', target: 'out/a.txt' });
    volume.entries.set('pipe', { type: 'fifo' });
    volume.entries.set('.asha-0123456789ab.tmp', file('half-written'));
    // A link's own size (its target's length, 9) and a folder's (4096) are no bytes of the space: 4 + 12.
    expect(await spaces.usage('lab')).toEqual({
      bytes: 16,
      entries: 5,
      free: 100_000_000_000,
      volumeBytes: 200_000_000_000,
    });
  });

  it('logs files.listing_vanished at info with the count of every page, and files.listing_unnamed at warn with the last walk’s count and bytes, which the measure counts', async () => {
    const { spaces, runtime, logger } = await ready();
    const pages = [
      lines('file 3 1 a.txt', 'file 4 1 b.txt', 'vanished 2', 'unnamed 9 900', 'free 1 2', 'more'),
      lines('file 5 1 c.txt', 'vanished 1', 'unnamed 2 70', 'free 31457476608 210778099712', 'end'),
    ];
    runtime.onListSpace = () => Promise.resolve(listed({ stdout: present(pages.shift(), 'a scripted page') }));
    // Three named files (12 bytes) and the last walk's two unnamed entries (70 bytes): each walk reads the whole
    // space, so the first page's unnamed figure is not added to the last's.
    expect(await spaces.usage('lab')).toEqual({
      bytes: 82,
      entries: 5,
      free: 31_457_476_608,
      volumeBytes: 210_778_099_712,
    });
    expect(runtime.calls).toEqual([MEASURE, `listSpace ${VOLUME} "b.txt" 10000`]);
    expect(logger.entries).toEqual([
      CREATED,
      { level: 'info', event: 'files.listing_vanished', fields: { channel: 'lab', count: 3 } },
      { level: 'warn', event: 'files.listing_unnamed', fields: { channel: 'lab', count: 2, bytes: 70 } },
    ]);
  });

  it.each([
    ['its bound passed', { kind: 'timeout' } as const, 'listing the space did not finish within its bound'],
    [
      'a page over its capture',
      { kind: 'exited', code: 0, stdout: page('file 1 1 a'), overflow: true, stderr: '' } as const,
      'a page of the listing passed 42000000 bytes',
    ],
    [
      'a page that says more follow and lists nothing',
      listed({ stdout: lines('vanished 0', 'unnamed 0 0', 'free 1 2', 'more') }),
      'a page of the listing said more follow and listed nothing',
    ],
    [
      'a page cut short',
      listed({ stdout: page('file 1 1 a').slice(0, -1) }),
      'the listing does not end with a NUL: it was cut short',
    ],
  ])('a listing that ends with %s fails the measure, saying so, and nothing is copied', async (_, run, detail) => {
    const { spaces, runtime } = await ready();
    runtime.onListSpace = () => Promise.resolve(run);
    await expect(spaces.usage('lab')).rejects.toThrow(
      new Error(`measuring the space of channel lab failed: ${detail}`),
    );
    expect(runtime.calls).toEqual([MEASURE]);
    // The lock is free again: the next measurement runs.
    runtime.onListSpace = () => Promise.resolve(undefined);
    expect(await spaces.usage('lab')).toEqual({
      bytes: 0,
      entries: 0,
      free: 100_000_000_000,
      volumeBytes: 200_000_000_000,
    });
  });

  it('a listing that never reaches its end stops at 1,000 pages and fails the measure: no wait without a bound', async () => {
    const { spaces, runtime } = await ready();
    let n = 0;
    runtime.onListSpace = () => {
      n += 1;
      return Promise.resolve(
        listed({
          stdout: lines(`file 1 1 f${String(n).padStart(6, '0')}`, 'vanished 0', 'unnamed 0 0', 'free 1 2', 'more'),
        }),
      );
    };
    await expect(spaces.usage('lab')).rejects.toThrow(
      new Error('measuring the space of channel lab failed: the listing did not end within 1000 pages'),
    );
    expect(runtime.calls).toHaveLength(1_000);
    expect(runtime.calls.at(-1)).toBe(`listSpace ${VOLUME} "f000999" 10000`);
  });
});

// docs/plans/archive/film-crew.md R32 (A7): what a space may hold is its own figure, which an allowance's `size` call raises
// and nothing lowers, at each of the daemon's sites — an upload's and a write-back's measure, the returned files and
// the file table, the largest returned file and the bound on answering a return — and the lock's waits follow the
// entries bound, a docker call a page of a measurement (debt D186).
describe("a space's bounds, raised by an allowance (docs/plans/archive/film-crew.md R32)", () => {
  const live = () => new AbortController().signal;
  const ret = (spaces: ChannelFileSpaces, paths: string[]) =>
    spaces.returnFiles({ channel: 'lab', conversation: 'c1', user: 'alice', handle: 'editor-1', paths });
  const written = (name: string, content: string) => () =>
    sends(Buffer.concat([tarFile(`channel/${name}`, Buffer.from(content), 1), Buffer.alloc(1024)]));
  /** An upload of one file, `a.txt` holding `a`. */
  /** A 1-minute film's figures (Appendix A), with a part of four reels as its largest returned file. */
  const SIZED = { bytes: 3_523_400_000, entries: 3_828, returned: 1_486, fileBytes: 80_000_000 };
  const DEFAULTS = { bytes: 256_000_000, entries: 1_000, returned: 1_000, fileBytes: 25_000_000, returnMs: 20_000 };

  it('are the defaults for a channel with no space and for a space no call has sized; a raise sets each figure and the return bound of the largest file', async () => {
    const { spaces } = await ready();
    expect([spaces.boundsOf('nowhere'), spaces.boundsOf('lab'), spaces.recordsHeld('lab')]).toEqual([
      DEFAULTS,
      DEFAULTS,
      0,
    ]);
    // 80,000,000 bytes at half of 240,000,000 bytes a second is 666.7 ms more than the 20 s.
    expect(spaces.raise('lab', SIZED)).toEqual({ ...SIZED, returnMs: 20_667 });
    expect(spaces.boundsOf('lab')).toEqual({ ...SIZED, returnMs: 20_667 });
    expect(() => spaces.raise('nowhere', SIZED)).toThrow(new Error('channel nowhere has no file space'));
    expect(() => spaces.recordsHeld('nowhere')).toThrow(new Error('channel nowhere has no file space'));
  });

  it('never lowers a figure: a raise with smaller figures leaves all five; the first raise of any figure sets the return bound of a 25,000,000-byte file, 20,209 ms', async () => {
    const { spaces } = await ready();
    expect(spaces.raise('lab', { ...DEFAULTS, bytes: 300_000_000 })).toEqual({
      ...DEFAULTS,
      bytes: 300_000_000,
      returnMs: 20_209,
    });
    spaces.raise('lab', SIZED);
    expect(spaces.raise('lab', { bytes: 1, entries: 1, returned: 1, fileBytes: 1 })).toEqual({
      ...SIZED,
      returnMs: 20_667,
    });
    expect(spaces.raise('lab', { ...SIZED, entries: 3_829 })).toEqual({ ...SIZED, entries: 3_829, returnMs: 20_667 });
  });

  it('an upload into a space holding 1,000 entries is refused space_entries until a raise, then accepted; one past the raised entries is refused naming the new bound', async () => {
    const { spaces, runtime } = await ready();
    const lines = Array.from({ length: 1_000 }, (_, i) => `file 1 1 f${String(i).padStart(4, '0')}`);
    runtime.onListSpace = () => Promise.resolve(listed({ stdout: page(...lines) }));
    const upload = () => uploadOne(spaces);
    expect(await upload()).toEqual({
      ok: false,
      status: 413,
      reason: 'space_entries',
      detail: 'the space would hold 1002 entries, over its bound of 1000',
      drain: DRAIN,
    });
    spaces.raise('lab', { ...DEFAULTS, entries: 1_002 });
    expect(await upload()).toEqual(accepted(1, 2, [['a.txt', Buffer.from('a')]]));
    spaces.raise('lab', { ...DEFAULTS, entries: 1_002 });
    // The second upload's folder and file would be entries 1,001 to 1,002 of the faked listing's 1,000: it still
    // lists 1,000, so a third with two files is the one that passes 1,002.
    const two = spaces.upload({
      channel: 'lab',
      user: 'alice',
      body: body([
        { name: 'b.txt', content: Buffer.from('b') },
        { name: 'c.txt', content: Buffer.from('c') },
      ]).iterable,
    });
    expect(await two).toEqual({
      ok: false,
      status: 413,
      reason: 'space_entries',
      detail: 'the space would hold 1003 entries, over its bound of 1002',
      drain: DRAIN,
    });
  });

  it('an upload into a space holding 256,000,000 bytes is taken with no raise, the space raised by the upload itself (2026-12-07)', async () => {
    const { spaces, runtime } = await ready();
    runtime.onListSpace = () => Promise.resolve(listed({ stdout: page('file 256000000 1 reel-1.mp4') }));
    expect(await uploadOne(spaces)).toEqual(accepted(1, 2, [['a.txt', Buffer.from('a')]]));
    expect(spaces.boundsOf('lab').bytes).toBe(256_000_001);
  });

  it('a write-back into a space faked at 10 GB is admitted once the bytes are raised past it, and refused space_full naming the raised bound one byte over', async () => {
    const { spaces, runtime } = await ready({ draws: [draw(7, 8)] });
    runtime.onListSpace = () =>
      Promise.resolve(listed({ stdout: page('dir 4096 1 reels', 'file 10000000000 1 reels/part-1.mp4') }));
    spaces.raise('lab', { ...SIZED, bytes: 10_000_000_007 });
    expect(
      await spaces.writeFromPlugin('lab', { entries: 1, bytes: 8 }, written('out.txt', 'result\n'), live()),
    ).toEqual({
      ok: false,
      reason: 'space_full',
      detail: 'the space would hold 10000000008 bytes, over its bound of 10000000007',
    });
    expect(
      await spaces.writeFromPlugin('lab', { entries: 3_826, bytes: 7 }, written('out.txt', 'result\n'), live()),
    ).toEqual({
      ok: false,
      reason: 'space_full',
      detail: 'the space would hold 3829 entries, over its bound of 3828',
    });
    expect(
      await spaces.writeFromPlugin('lab', { entries: 1, bytes: 7 }, written('out.txt', 'result\n'), live()),
    ).toEqual({ ok: true });
    // Its file is in place, written by the staging copy and the move, and nothing was copied out of /channel.
    expect(present(runtime.volumes.get(VOLUME), 'the lab volume').entries.get('out.txt')).toEqual(file('result\n'));
    expect(runtime.calls.filter((call) => call.startsWith('copyOut'))).toEqual([]);
  });

  it('a returned file over 25,000,000 bytes is refused until the largest file is raised, then returned and downloaded whole; one over the raised figure is refused naming it', async () => {
    const { spaces, runtime } = await ready();
    const entries = present(runtime.volumes.get(VOLUME), 'the lab volume').entries;
    const part = Buffer.alloc(30_000_000, 7);
    entries.set('f1-part1.mp4', file(part));
    entries.set('f1-part2.mp4', file(Buffer.alloc(30_000_001, 7)));
    expect(await ret(spaces, ['/channel/f1-part1.mp4'])).toEqual({
      ok: false,
      file: '/channel/f1-part1.mp4',
      rule: 'f1-part1.mp4: over 25000000 bytes',
    });
    spaces.raise('lab', { ...DEFAULTS, fileBytes: 30_000_000 });
    const id = draw(1, 16);
    expect(await ret(spaces, ['/channel/f1-part1.mp4'])).toEqual({
      ok: true,
      files: [{ id, name: 'f1-part1.mp4', size: 30_000_000, sha256: sha(part) }],
    });
    expect(await ret(spaces, ['/channel/f1-part2.mp4'])).toEqual({
      ok: false,
      file: '/channel/f1-part2.mp4',
      rule: 'f1-part2.mp4: over 30000000 bytes',
    });
    const { sink, calls, bytes } = recordingSink();
    expect(await spaces.download(id, sink)).toEqual({ ok: true });
    expect(calls[0]).toEqual(['begin', { name: 'f1-part1.mp4', size: 30_000_000 }]);
    expect(sha(Buffer.concat(bytes))).toBe(sha(part));
    expect(spaces.recordsHeld('lab')).toBe(1);
  }, 30_000);

  it('a return is answered within the raised bound, not the 20 s: a copy out still running at 20,667 ms is refused “no answer within 20667 ms”', async () => {
    vi.useFakeTimers();
    try {
      const timeouts = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
        const bound = new AbortController();
        setTimeout(() => {
          bound.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
        }, ms);
        return bound.signal;
      });
      const { spaces, runtime } = await ready();
      spaces.raise('lab', SIZED);
      runtime.copyOut = (name, path, _onChunk, signal) => {
        runtime.calls.push(`copyOut ${name} ${path}`);
        return hangs(signal);
      };
      const returning = watch(ret(spaces, ['/channel/f1-part1.mp4']));
      await vi.advanceTimersByTimeAsync(20_666);
      expect(returning.settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(returning).toEqual({
        settled: true,
        value: { ok: false, file: '/channel/f1-part1.mp4', rule: 'no answer within 20667 ms' },
      });
      expect(timeouts.mock.calls).toEqual([[20_667]]);
      expect(runtime.calls).toEqual([`copyOut ${HOLDER} /channel/f1-part1.mp4`]);
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  it('keeps as many returned files as its returned figure: the 1,001st drops the first at the default, and none once the figure is raised', async () => {
    const { spaces, runtime } = await ready();
    present(runtime.volumes.get(VOLUME), 'the lab volume').entries.set('out.txt', file('result\n'));
    const ids: string[] = [];
    const again = async (): Promise<void> => {
      const returned = await ret(spaces, ['/channel/out.txt']);
      if (!returned.ok) throw new Error(returned.rule);
      ids.push(present(returned.files[0], 'the returned file').id);
    };
    for (let i = 0; i < 1_001; i += 1) await again();
    expect(spaces.recordsHeld('lab')).toBe(1_000);
    const { sink } = recordingSink();
    expect(await spaces.download(present(ids[0], 'the first id'), sink)).toEqual({
      ok: false,
      reason: 'unknown',
      rule: `no returned file ${present(ids[0], 'the first id')}`,
    });
    expect(await spaces.download(present(ids[1], 'the second id'), sink)).toEqual({ ok: true });
    spaces.raise('lab', { ...DEFAULTS, returned: 1_002 });
    await again();
    await again();
    // 1,002 kept: the second of all is still the oldest.
    expect(spaces.recordsHeld('lab')).toBe(1_002);
    expect(await spaces.download(present(ids[1], 'the second id'), sink)).toEqual({ ok: true });
  }, 30_000);

  it('the lock’s waits follow the entries bound, a docker call a page of a measurement: 1 page to 10,000 entries, 3 for 28,408 (debt D186)', () => {
    expect([1, 1_000, 10_000, 10_001, 20_000, 28_408, 30_001].map(measureCalls)).toEqual([1, 1, 1, 2, 2, 3, 4]);
    // (2 + pages) docker calls of 60 s and the write-back's finish of 60 s, then a minute to spare.
    expect([1_000, 10_000, 10_001, 28_408].map(spaceLockWaitMs)).toEqual([300_000, 300_000, 360_000, 420_000]);
    // The lock's wait, then the fill's own (2 + pages) docker calls.
    expect([1_000, 10_001, 28_408].map((entries) => spaceFillLongestMs(entries, 0))).toEqual([
      480_000, 600_000, 720_000,
    ]);
    // A space saved in increments: a docker call more for each archive its saved bytes restore in, and the pages of
    // the re-index's listing after them (film-crew R34 item 4). An archive closes when the next file does not fit its
    // C bytes (1 GiB), so a restore makes at most 2 × ceil(bytes / C) + 1 — 3 for a byte and for C, 5 for C + 1, 69
    // for the 5-minute film's worst 35.97 GB — and the listing of 28,408 entries is 3 calls more.
    const C = 2 ** 30;
    expect(RESTORE_ARCHIVE_BYTES).toBe(C);
    expect([1, C, C + 1, 35_970_000_000].map((bytes) => spaceFillLongestMs(28_408, bytes) - 720_000)).toEqual([
      (3 + 3) * 60_000,
      (3 + 3) * 60_000,
      (5 + 3) * 60_000,
      (69 + 3) * 60_000,
    ]);
    expect(SPACE_LOCK_WAIT_MS).toBe(spaceLockWaitMs(1_000));
  });

  it('a fill waiting behind a write-back that holds the lock 330 s — a left staging folder removed, three pages listed, the copy and the move — is answered: it waits the 420 s of its space’s raised entries, not 300 s', async () => {
    vi.useFakeTimers();
    try {
      const { spaces, runtime } = await ready({ draws: [draw(7, 8), draw(8, 8)] });
      spaces.raise('lab', { ...DEFAULTS, entries: 28_408 });
      // An earlier write-back whose staging folder's removal failed: the next one removes it first.
      runtime.onRollback = () => Promise.resolve({ kind: 'exited', code: 1, stderr: 'rm: busy' });
      expect(await spaces.writeFromPlugin('lab', { entries: 1, bytes: 1 }, written('v.txt', 'v'), live())).toEqual({
        ok: false,
        reason: 'failed',
        detail:
          'the files are in place, but its staging folder plugin-0000000000000008 could not be removed, and is retried before the space is next written, read whole or saved',
      });
      // The next write-back: that removal takes 60 s, each of its listing's three pages 60 s, its staging copy 60 s
      // and its move 30 s.
      let rollbacks = 0;
      runtime.onRollback = async (_spec, signal) => {
        rollbacks += 1;
        if (rollbacks === 1) await takes(60_000, signal);
        return undefined;
      };
      let pages = 0;
      runtime.onListSpace = async (_spec, signal) => {
        pages += 1;
        // The fill's own measurement, once the lock is its: the fake's listing of the space, at once.
        if (pages > 3) return undefined;
        await takes(60_000, signal);
        return listed({
          stdout: [`file 1 1 f${String(pages)}`, 'vanished 0', 'unnamed 0 0', 'free 1 2', pages < 3 ? 'more' : 'end']
            .map((line) => `${line}\0`)
            .join(''),
        });
      };
      let copies = 0;
      runtime.onCopyIn = async (_name, _input, signal) => {
        copies += 1;
        await takes(copies === 1 ? 60_000 : 30_000, signal);
        return undefined;
      };
      const writing = watch(spaces.writeFromPlugin('lab', { entries: 1, bytes: 1 }, written('w.txt', 'w'), live()));
      await vi.advanceTimersByTimeAsync(0);
      const fill: SpaceFill = {
        archive: () => sends(Buffer.concat([tarDirectory('channel/', 1), Buffer.alloc(1024)])),
        table: [],
      };
      const filling = watch(spaces.fillIfEmpty('lab', fill));
      // Past the 300 s a space of 1,000 entries waits, the write-back still holds the lock and the fill still waits.
      await vi.advanceTimersByTimeAsync(300_000);
      expect([writing.settled, filling.settled, pages]).toEqual([false, false, 3]);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(writing).toEqual({ settled: true, value: { ok: true } });
      // The lock is the fill's: its own measurement finds the files the write-backs placed, so it fills nothing.
      await vi.advanceTimersByTimeAsync(0);
      expect([filling, pages]).toEqual([{ settled: true, value: false }, 4]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a fill into a space of 28,408 entries gives up at 420 s, failing step lock and saying its own wait', async () => {
    vi.useFakeTimers();
    try {
      const { spaces, runtime } = await ready();
      spaces.raise('lab', { ...DEFAULTS, entries: 28_408 });
      runtime.onListSpace = (_spec, signal) => hangs(signal);
      const holding = watch(spaces.usage('lab'));
      await vi.advanceTimersByTimeAsync(0);
      const fill: SpaceFill = { archive: () => sends(Buffer.alloc(1024)), table: [] };
      const filling = watch(spaces.fillIfEmpty('lab', fill));
      await vi.advanceTimersByTimeAsync(419_999);
      expect(filling.settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(filling).toEqual({
        settled: true,
        error: new FileSpaceUnavailable('lab', 'lock', "the space's lock was busy past 420000 ms"),
      });
      spaces.stop();
      await vi.advanceTimersByTimeAsync(0);
      expect(holding.settled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  // docs/plans/archive/film-crew.md R32a (A7): under an allowance no returned file and no file-table record is dropped.
  const again = async (spaces: ChannelFileSpaces, ids: string[], times: number): Promise<void> => {
    for (let i = 0; i < times; i += 1) {
      const returned = await ret(spaces, ['/channel/out.txt']);
      if (!returned.ok) throw new Error(returned.rule);
      ids.push(present(returned.files[0], 'the returned file').id);
    }
  };
  const fullOf = (held: number, figure: number, adding: number, what = 'returned files'): string =>
    `channel lab keeps ${String(held)} ${what} of the ${String(figure)} its allowance gives, and none is dropped: ${String(adding)} more would pass it`;

  it('the first file posted by a production sized for a 1-minute film still downloads after its last and after three revisions that each called size; a post past the figure is refused returned_full, and nothing is dropped', async () => {
    const { spaces, runtime, logger } = await ready();
    present(runtime.volumes.get(VOLUME), 'the lab volume').entries.set('out.txt', file('result\n'));
    spaces.allow('lab');
    // What `size` does (AgentSupervisor.size): the figures from what is held, the base and the counted units.
    const size = (units: Record<string, number>): number =>
      spaces.raise('lab', {
        ...sizedFigures({
          allowance: FILM_ALLOWANCE,
          counts: units,
          held: { posts: 0, bytes: 0, entries: 1, returned: spaces.recordsHeld('lab') },
          current: { ...spaces.boundsOf('lab'), posts: 32 },
        }),
      }).returned;
    // The 1-minute film: 486 returned at worst, within the 1,000 every channel keeps.
    expect(size(ONE_MINUTE_UNITS)).toBe(1_000);
    const ids: string[] = [];
    await again(spaces, ids, 1_000);
    expect(await ret(spaces, ['/channel/out.txt'])).toEqual({
      ok: false,
      file: '/channel/out.txt',
      rule: fullOf(1_000, 1_000, 1),
      reason: 'returned_full',
    });
    // Three revisions, each a shot remade with its merge, its reel and its part: 2 + 12 + 3 + 2 + 1 more each time.
    const revision = { shot: 1, merge: 1, reel: 1, part: 1 };
    const figures: number[] = [];
    for (let r = 0; r < 3; r += 1) {
      figures.push(size(revision));
      await again(spaces, ids, 20);
    }
    expect(figures).toEqual([1_020, 1_040, 1_060]);
    expect([spaces.recordsHeld('lab'), ids.length, new Set(ids).size]).toEqual([1_060, 1_060, 1_060]);
    // The first file of the production, the 1,001st that the default would have dropped it for, and the last.
    for (const id of [ids[0], ids[1_000], ids[1_059]]) {
      const { sink, bytes } = recordingSink();
      expect(await spaces.download(present(id, 'a returned id'), sink)).toEqual({ ok: true });
      expect(Buffer.concat(bytes).toString()).toBe('result\n');
    }
    expect(await ret(spaces, ['/channel/out.txt', '/channel/out.txt'])).toEqual({
      ok: false,
      file: '/channel/out.txt',
      rule: fullOf(1_060, 1_060, 2),
      reason: 'returned_full',
    });
    expect(logger.entries.filter((e) => e.level === 'error')).toEqual([
      {
        level: 'error',
        event: 'files.refused',
        fields: {
          channel: 'lab',
          reason: 'returned_full',
          name: 'out.txt',
          error: new Error(fullOf(1_000, 1_000, 1)),
        },
      },
      {
        level: 'error',
        event: 'files.refused',
        fields: {
          channel: 'lab',
          reason: 'returned_full',
          name: 'out.txt',
          error: new Error(fullOf(1_060, 1_060, 2)),
        },
      },
    ]);
  }, 30_000);

  it('a reply that exactly fills the figure is kept whole, and the refusal of the next copies nothing out of the space', async () => {
    const { spaces, runtime } = await ready();
    present(runtime.volumes.get(VOLUME), 'the lab volume').entries.set('out.txt', file('x'));
    spaces.allow('lab');
    const ids: string[] = [];
    await again(spaces, ids, 998);
    expect((await ret(spaces, ['/channel/out.txt', '/channel/out.txt'])).ok).toBe(true);
    expect(spaces.recordsHeld('lab')).toBe(1_000);
    runtime.calls.length = 0;
    expect(await ret(spaces, ['/channel/out.txt'])).toEqual({
      ok: false,
      file: '/channel/out.txt',
      rule: fullOf(1_000, 1_000, 1),
      reason: 'returned_full',
    });
    expect(runtime.calls).toEqual([]);
  }, 30_000);

  it('an upload whose records would take the file table past the figure is refused 413 returned_full before the space is measured, its records kept; a raise admits it', async () => {
    const { spaces, runtime } = await ready();
    spaces.allow('lab');
    spaces.raise('lab', { ...DEFAULTS, entries: 100_000 });
    const ten = () =>
      spaces.upload({
        channel: 'lab',
        user: 'bob',
        body: body(Array.from({ length: 10 }, (_, j) => ({ name: `f${String(j)}`, content: Buffer.from('x') })))
          .iterable,
      });
    for (let i = 0; i < 100; i += 1) {
      const up = await ten();
      if (!up.ok) throw new Error(up.detail);
      expect(spaces.claim('lab', up.answer.upload).ok).toBe(true);
      spaces.used('lab', up.answer.upload, { user: 'bob', agents: [] });
    }
    const first = spaces.table('lab')[0];
    expect(spaces.table('lab')).toHaveLength(1_000);
    runtime.calls.length = 0;
    expect(await uploadOne(spaces)).toEqual({
      ok: false,
      reason: 'returned_full',
      status: 413,
      detail: fullOf(1_000, 1_000, 1, 'file-table records'),
      drain: DRAIN,
    });
    // Nothing measured, nothing copied, and the oldest record is still the table's first.
    expect([runtime.calls, spaces.table('lab')[0], spaces.table('lab').length]).toEqual([[], first, 1_000]);
    spaces.raise('lab', { ...DEFAULTS, returned: 1_001 });
    expect((await uploadOne(spaces)).ok).toBe(true);
    expect([spaces.table('lab')[0], spaces.table('lab').length]).toEqual([first, 1_001]);
  }, 30_000);

  it('a channel whose allowance is taken back, and one whose space is removed and made again, keep their newest 1,000 as before', async () => {
    const { spaces, runtime } = await ready();
    const setOut = () => present(runtime.volumes.get(VOLUME), 'the lab volume').entries.set('out.txt', file('x'));
    setOut();
    spaces.allow('lab');
    spaces.disallow('lab');
    const ids: string[] = [];
    await again(spaces, ids, 1_001);
    expect(spaces.recordsHeld('lab')).toBe(1_000);
    // Allowed again, then its space removed: the next space on the channel is under no allowance.
    spaces.allow('lab');
    await spaces.remove('lab');
    await spaces.ensure('lab', IMAGE);
    setOut();
    const later: string[] = [];
    await again(spaces, later, 1_001);
    expect(spaces.recordsHeld('lab')).toBe(1_000);
    const { sink } = recordingSink();
    expect(await spaces.download(present(later[0], 'the first id'), sink)).toEqual({
      ok: false,
      reason: 'unknown',
      rule: `no returned file ${present(later[0], 'the first id')}`,
    });
  }, 30_000);
});

// A checkpoint's own two calls on the file spaces (docs/plans/archive/film-crew.md R34 item 1), and the usage a `size` reads
// (R32): the short unit-test review of 80e54c15, R1-SEM-006, and the code review's R1-RELIABILITY-003.
describe("a checkpoint's listing and copies, without a lock held across them (film-crew R34 item 1)", () => {
  const live = () => new AbortController().signal;
  const ret = (spaces: ChannelFileSpaces, paths: string[]) =>
    spaces.returnFiles({ channel: 'lab', conversation: 'c1', user: 'alice', handle: 'hewo-1', paths });
  const DEFAULTS = { bytes: 256_000_000, entries: 1_000, returned: 1_000, fileBytes: 25_000_000, returnMs: 20_000 };

  it('lists a space of 25,001 entries in three pages, each after the last name of the one before, every entry once in order — and releases the lock between pages: a return asked during the second page is made before the third', async () => {
    const { spaces, runtime } = await ready();
    const volume = present(runtime.volumes.get(VOLUME), 'the lab volume');
    for (let i = 0; i < 25_000; i += 1) volume.entries.set(`f${String(i).padStart(5, '0')}.txt`, file('x'));
    volume.entries.set('out.txt', file('result\n'));
    const names = [...volume.entries.keys()].sort(byCodeUnit);
    let pages = 0;
    let returning: ReturnType<typeof ret> | undefined;
    runtime.onListSpace = () => {
      pages += 1;
      if (pages === 2) returning = ret(spaces, ['/channel/out.txt']);
      return Promise.resolve(undefined);
    };
    const listing = await spaces.saveListing('lab', live());
    if (!listing.ok) throw new Error(listing.detail);
    expect(listing.entries.map((e) => e.name)).toEqual(names);
    // The return was made while the listing went on: its record is among the listing's own returned files.
    const returned = await present(returning, 'the return asked during page two');
    if (!returned.ok) throw new Error(returned.rule);
    expect([listing.unnamed, listing.table, listing.returned, listing.bounds]).toEqual([
      0,
      [],
      [{ ...present(returned.files[0], 'the returned file'), conversation: 'c1' }],
      DEFAULTS,
    ]);
    // The return's copy between the second page and the third: the lock was the return's as soon as a page ended.
    expect(runtime.calls).toEqual([
      MEASURE,
      `listSpace ${VOLUME} ${JSON.stringify(names[9_999])} 10000`,
      `copyOut ${HOLDER} /channel/out.txt`,
      `listSpace ${VOLUME} ${JSON.stringify(names[19_999])} 10000`,
    ]);
  });

  it('a page of the listing that fails is the listing failed, with its detail; so is a space that is not there', async () => {
    const { spaces, runtime } = await ready();
    runtime.onListSpace = () => Promise.resolve(listed({ code: 1, stderr: 'ls: /channel: I/O error' }));
    expect(await spaces.saveListing('lab', live())).toEqual({
      ok: false,
      detail: 'listing the space exited 1: ls: /channel: I/O error',
    });
    await expect(spaces.saveListing('nope', live())).rejects.toThrow(new Error('channel nope has no file space'));
  });

  it("leaves out the folder of an upload no posted message named, with its entries and its file-table record, and keeps a used upload's", async () => {
    const { spaces, runtime } = await ready();
    present(runtime.volumes.get(VOLUME), 'the lab volume').entries.set('out.txt', file('result\n'));
    const unused = await uploadOne(spaces);
    const used = await uploadOne(spaces);
    if (!unused.ok || !used.ok) throw new Error('an upload was refused');
    expect(spaces.claim('lab', used.answer.upload).ok).toBe(true);
    spaces.used('lab', used.answer.upload, { user: 'alice', agents: [] });
    const kept = present(used.answer.files[0], "the used upload's file").path.slice('/channel/'.length);
    const listing = await spaces.saveListing('lab', live());
    if (!listing.ok) throw new Error(listing.detail);
    expect(listing.entries.map((e) => [e.kind, e.name])).toEqual([
      ['file', 'out.txt'],
      ['dir', present(kept.split('/')[0], 'its folder')],
      ['file', kept],
    ]);
    expect(listing.table.map((r) => r.path)).toEqual([`/channel/${kept}`]);
  });

  it("copies one file by its own docker cp while the space's lock is held by another, and refuses a channel with no space", async () => {
    vi.useFakeTimers();
    try {
      const { spaces, runtime } = await ready();
      present(runtime.volumes.get(VOLUME), 'the lab volume').entries.set('a.txt', file('aaa'));
      // A measurement that never ends holds the lock.
      runtime.onListSpace = (_spec, signal) => hangs(signal);
      const holding = watch(spaces.usage('lab'));
      await vi.advanceTimersByTimeAsync(0);
      runtime.calls.length = 0;
      const chunks: Buffer[] = [];
      const copied = await spaces.copyForSave(
        'lab',
        'a.txt',
        (chunk) => {
          chunks.push(chunk);
          return Promise.resolve('more');
        },
        live(),
      );
      expect([copied, runtime.calls, holding.settled]).toEqual([
        { ok: true },
        [`copyOut ${HOLDER} /channel/a.txt`],
        false,
      ]);
      expect(Buffer.concat(chunks).subarray(512, 515).toString()).toBe('aaa');
      expect(await spaces.copyForSave('nope', 'a.txt', () => Promise.resolve('more'), live())).toEqual({
        ok: false,
        detail: 'channel nope has no file space',
      });
      // A second reading of the usage waits its 60 s for the lock and is then busy: data for its caller, no defect.
      const second = watch(spaces.usage('lab'));
      await vi.advanceTimersByTimeAsync(59_999);
      expect(second.settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(second).toEqual({ settled: true, error: new SpaceBusy('lab', 60_000) });
      expect([(second.error as SpaceBusy).channel, (second.error as SpaceBusy).waitedMs]).toEqual(['lab', 60_000]);
      spaces.stop();
      await vi.advanceTimersByTimeAsync(0);
      expect(holding.settled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a fill whose second archive fails takes back the bounds and the returned files it had put in place: the space is as before, and a restored id downloads nothing', async () => {
    const { spaces, runtime } = await ready();
    const before = spaces.boundsOf('lab');
    let copies = 0;
    runtime.onCopyIn = async (name, input) => {
      copies += 1;
      if (copies === 1) {
        await applyTar(runtime.spaceOf(name), input.bytes);
        return undefined;
      }
      return { kind: 'exited', code: 1, stderr: 'Error: no space left on device' };
    };
    const said: string[] = [];
    const id = 'a'.repeat(32);
    const fill: SpaceFill = {
      archive: () =>
        sends(
          Buffer.concat([
            tarDirectory('channel/', 1),
            tarFile('channel/a.txt', Buffer.from('aaa'), 1),
            Buffer.alloc(1024),
          ]),
        ),
      rest: [() => sends(Buffer.concat([tarFile('channel/b.txt', Buffer.from('bbb'), 1), Buffer.alloc(1024)]))],
      table: [],
      bounds: { bytes: 3_523_400_000, entries: 3_828, returned: 1_486, fileBytes: 80_000_000, returnMs: 20_667 },
      returned: [
        { id, name: 'a.txt', size: 3, sha256: createHash('sha256').update('aaa').digest('hex'), conversation: 'c1' },
      ],
      onArchive: (i, n) => said.push(`${String(i)}/${String(n)}`),
    };
    const error = await spaces.fillIfEmpty('lab', fill).catch((e: unknown) => e);
    expect(error).toStrictEqual(
      new FileSpaceUnavailable('lab', 'fill', 'docker cp exited 1: Error: no space left on device'),
    );
    expect(said).toEqual(['1/2', '2/2']);
    expect([spaces.boundsOf('lab'), spaces.recordsHeld('lab')]).toEqual([before, 0]);
    const { sink } = recordingSink();
    expect(await spaces.download(id, sink)).toEqual({ ok: false, reason: 'unknown', rule: `no returned file ${id}` });
    expect(await spaces.usage('lab')).toEqual({
      bytes: 0,
      entries: 0,
      free: 100_000_000_000,
      volumeBytes: 200_000_000_000,
    });
  });
});

describe("a download's bound (A12, 2026-11-30)", () => {
  it('is a minute, plus the file at half a megabyte a second, capped at four hours, which 5 GiB fits inside', () => {
    expect(downloadBoundMs(1_000)).toBe(60_002);
    expect(downloadBoundMs(150_000_000)).toBe(360_000);
    expect(downloadBoundMs(5_368_709_120)).toBe(10_797_419);
    expect(DOWNLOAD_BOUND_CAP_MS).toBe(14_400_000);
    expect(downloadBoundMs(5_368_709_120)).toBeLessThan(DOWNLOAD_BOUND_CAP_MS);
    expect(downloadBoundMs(100_000_000_000)).toBe(DOWNLOAD_BOUND_CAP_MS);
    // Docker's fixed bound, which the A12 run hit: too short for the 150 MB file at the rate the upload allowed.
    expect(downloadBoundMs(150_000_000)).toBeGreaterThan(60_000);
  });

  it('refuses a size that is not a whole number of bytes', () => {
    expect(() => downloadBoundMs(-1)).toThrow('a file size');
    expect(() => downloadBoundMs(1.5)).toThrow('a file size');
  });
});

describe('a returned file deleted (docs/plans/archive/files-delete-rename.md R15, R16, R20; A7)', () => {
  const ret = (spaces: ChannelFileSpaces, paths: string[]) =>
    spaces.returnFiles({ channel: 'lab', conversation: 'c1', user: 'alice', handle: 'hewo-1', paths });
  const fetched = async (spaces: ChannelFileSpaces, id: string) => spaces.download(id, recordingSink().sink);
  const unknown = (id: string) => ({ ok: false, reason: 'unknown', rule: `no returned file ${id}` });
  const deletedLog = (name: string, ids: string[], bytes: string) => ({
    level: 'info',
    event: 'files.deleted',
    fields: { channel: 'lab', name, ids, bytes },
  });

  it('removes a root file returned twice by one rm, drops both ids and keeps another file; a second delete is unknown', async () => {
    const { runtime, spaces, logger } = await ready();
    const entries = present(runtime.volumes.get(VOLUME), 'the lab volume').entries;
    entries.set('b1.png', file('one'));
    entries.set('b2.png', file('two!'));
    await ret(spaces, ['/channel/b1.png']);
    await ret(spaces, ['/channel/b1.png', '/channel/b2.png']);
    const [x, y, z] = [draw(1, 16), draw(2, 16), draw(3, 16)];
    runtime.calls.length = 0;
    logger.entries.length = 0;
    expect(await spaces.deleteReturned(x)).toEqual({
      ok: true,
      channel: 'lab',
      ids: [x, y],
      path: 'b1.png',
      size: 3,
      sha256: sha('one'),
      bytes: 'removed',
    });
    expect(runtime.calls).toEqual([MEASURE, `removeFiles ${VOLUME} b1.png`]);
    expect(entries.has('b1.png')).toBe(false);
    expect(logger.entries).toEqual([deletedLog('b1.png', [x, y], 'removed')]);
    expect(await fetched(spaces, x)).toEqual(unknown(x));
    expect(await fetched(spaces, y)).toEqual(unknown(y));
    expect(await fetched(spaces, z)).toEqual({ ok: true });
    expect(await spaces.deleteReturned(x)).toEqual({ ok: false, reason: 'unknown', rule: `no returned file ${x}` });
    expect(await spaces.deleteReturned('../x')).toEqual({
      ok: false,
      reason: 'unknown',
      rule: 'no returned file ../x',
    });
  });

  it('keeps a file written again since: only the records of the deleted sha256 go, and the newer one downloads', async () => {
    const { runtime, spaces, logger } = await ready();
    const entries = present(runtime.volumes.get(VOLUME), 'the lab volume').entries;
    entries.set('report.md', file('old'));
    await ret(spaces, ['/channel/report.md']);
    entries.set('report.md', file('new text'));
    await ret(spaces, ['/channel/report.md']);
    const [p, q] = [draw(1, 16), draw(2, 16)];
    runtime.calls.length = 0;
    logger.entries.length = 0;
    expect(await spaces.deleteReturned(p)).toEqual({
      ok: true,
      channel: 'lab',
      ids: [p],
      path: 'report.md',
      size: 3,
      sha256: sha('old'),
      bytes: 'kept',
    });
    expect(runtime.calls).toEqual([]);
    expect(logger.entries).toEqual([deletedLog('report.md', [p], 'kept')]);
    expect(await fetched(spaces, p)).toEqual(unknown(p));
    expect(await fetched(spaces, q)).toEqual({ ok: true });
  });

  it('keeps a root file whose listed size is not the record’s: it was written again and never returned since', async () => {
    const { runtime, spaces } = await ready();
    const entries = present(runtime.volumes.get(VOLUME), 'the lab volume').entries;
    entries.set('b1.png', file('one'));
    await ret(spaces, ['/channel/b1.png']);
    entries.set('b1.png', file('a newer build'));
    runtime.calls.length = 0;
    const x = draw(1, 16);
    expect(await spaces.deleteReturned(x)).toEqual({
      ok: true,
      channel: 'lab',
      ids: [x],
      path: 'b1.png',
      size: 3,
      sha256: sha('one'),
      bytes: 'kept',
    });
    expect(runtime.calls).toEqual([MEASURE]);
    expect(entries.has('b1.png')).toBe(true);
  });

  it("removes a returned attachment by its upload's folder, and its file-table record with it", async () => {
    const { runtime, spaces, logger } = await ready();
    const uploaded = await spaces.upload({
      channel: 'lab',
      user: 'alice',
      body: body([{ name: 'a.png', content: Buffer.from('pic') }]).iterable,
    });
    expect(uploaded.ok).toBe(true);
    expect(spaces.table('lab').map((r) => r.path)).toEqual([`/channel/${FIRST_FOLDER}/a.png`]);
    await ret(spaces, [`/channel/${FIRST_FOLDER}/a.png`]);
    const x = draw(3, 16);
    runtime.calls.length = 0;
    logger.entries.length = 0;
    expect(await spaces.deleteReturned(x)).toEqual({
      ok: true,
      channel: 'lab',
      ids: [x],
      path: `${FIRST_FOLDER}/a.png`,
      size: 3,
      sha256: sha('pic'),
      bytes: 'removed',
    });
    expect(runtime.calls).toEqual([`removeFiles ${VOLUME} ${FIRST_FOLDER}/a.png`]);
    expect(spaces.table('lab')).toEqual([]);
    expect(logger.entries).toEqual([deletedLog('a.png', [x], 'removed')]);
  });

  it('a removal that exits 1 drops no record, answers failed and logs files.delete_failed', async () => {
    const { runtime, spaces, logger } = await ready();
    present(runtime.volumes.get(VOLUME), 'the lab volume').entries.set('b1.png', file('one'));
    await ret(spaces, ['/channel/b1.png']);
    const x = draw(1, 16);
    runtime.onRemoveFiles = () => Promise.resolve({ kind: 'exited', code: 1, stderr: 'rm: read-only' });
    logger.entries.length = 0;
    const why = 'the removal of b1.png failed: exit 1: rm: read-only';
    expect(await spaces.deleteReturned(x)).toEqual({ ok: false, reason: 'failed', rule: why });
    expect(logger.entries).toEqual([
      {
        level: 'error',
        event: 'files.delete_failed',
        fields: { channel: 'lab', name: 'b1.png', ids: [x], error: new Error(why) },
      },
    ]);
    expect(await fetched(spaces, x)).toEqual({ ok: true });
  });

  it('a listing that fails answers failed, removing and dropping nothing', async () => {
    const { runtime, spaces, logger } = await ready();
    present(runtime.volumes.get(VOLUME), 'the lab volume').entries.set('b1.png', file('one'));
    await ret(spaces, ['/channel/b1.png']);
    const x = draw(1, 16);
    runtime.onListSpace = () => Promise.resolve(listed({ code: 1, stderr: 'no such volume' }));
    runtime.calls.length = 0;
    logger.entries.length = 0;
    const result = await spaces.deleteReturned(x);
    const why =
      'the removal of b1.png failed: the space could not be listed: listing the space exited 1: no such volume';
    expect(result).toEqual({ ok: false, reason: 'failed', rule: why });
    expect(runtime.calls).toEqual([MEASURE]);
    expect(logger.entries).toEqual([
      {
        level: 'error',
        event: 'files.delete_failed',
        fields: { channel: 'lab', name: 'b1.png', ids: [x], error: new Error(why) },
      },
    ]);
    expect(await fetched(spaces, x)).toEqual({ ok: true });
  });

  it('two deletes of one id at once: the first removes, the second waits for the lock and answers unknown (the short review UT-M2)', async () => {
    const { runtime, spaces, logger } = await ready();
    const entries = present(runtime.volumes.get(VOLUME), 'the lab volume').entries;
    entries.set('b1.png', file('one'));
    await ret(spaces, ['/channel/b1.png']);
    const x = draw(1, 16);
    let release: () => void = () => undefined;
    // The first delete holds the lock at its rm until released; the fake then removes the file.
    runtime.onRemoveFiles = () =>
      new Promise((resolve) => {
        release = () => {
          resolve(undefined);
        };
      });
    runtime.calls.length = 0;
    logger.entries.length = 0;
    const first = watch(spaces.deleteReturned(x));
    await vi.advanceTimersByTimeAsync(5);
    const second = watch(spaces.deleteReturned(x));
    await vi.advanceTimersByTimeAsync(5);
    expect([first.settled, second.settled]).toEqual([false, false]);
    release();
    await vi.advanceTimersByTimeAsync(5);
    expect([first, second]).toEqual([
      {
        settled: true,
        value: { ok: true, channel: 'lab', ids: [x], path: 'b1.png', size: 3, sha256: sha('one'), bytes: 'removed' },
      },
      { settled: true, value: unknown(x) },
    ]);
    expect(runtime.calls.filter((c) => c.startsWith('removeFiles'))).toEqual([`removeFiles ${VOLUME} b1.png`]);
    expect(logger.entries).toEqual([deletedLog('b1.png', [x], 'removed')]);
  });

  it('waits RETURN_LOCK_WAIT_MS for a held lock, then answers busy, removing nothing', async () => {
    const { runtime, spaces } = await ready();
    present(runtime.volumes.get(VOLUME), 'the lab volume').entries.set('b1.png', file('one'));
    await ret(spaces, ['/channel/b1.png']);
    const x = draw(1, 16);
    runtime.onCopyIn = async () => new Promise(() => undefined);
    void spaces.upload({ channel: 'lab', user: 'u', body: body([{ name: 'a', content: Buffer.from('a') }]).iterable });
    await vi.advanceTimersByTimeAsync(5);
    runtime.calls.length = 0;
    const deleted = watch(spaces.deleteReturned(x));
    await vi.advanceTimersByTimeAsync(RETURN_LOCK_WAIT_MS - 1);
    expect(deleted.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(deleted).toEqual({
      settled: true,
      value: { ok: false, reason: 'busy', rule: 'the space was busy for 10000 ms' },
    });
    expect(runtime.calls.filter((c) => c.startsWith('removeFiles') || c.startsWith('listSpace'))).toEqual([]);
  });
});

describe("a fill's deleted returned files (docs/plans/archive/files-delete-rename.md R17; A10)", () => {
  const archive = () =>
    sends(
      Buffer.concat([
        tarDirectory('channel/', 1),
        tarFile('channel/b1.png', Buffer.from('one'), 1),
        tarFile('channel/b2.png', Buffer.from('two'), 1),
        Buffer.alloc(1024),
      ]),
    );
  const deleted = [
    { path: 'b1.png', size: 3 },
    // Written again since at another size: kept, as R16 keeps it.
    { path: 'b2.png', size: 99 },
  ];
  const steps = (runtime: FakeRuntime) =>
    runtime.calls.filter((c) => /^(listSpace|removeFiles|copyIn \S+$)/.test(c)).map((c) => c.split(' ')[0]);

  it('into an empty space: removes b1.png once the archive is in, never before, and keeps b2.png at another size', async () => {
    const { spaces, runtime, logger } = await ready();
    logger.entries.length = 0;
    expect(await spaces.fillIfEmpty('lab', { archive, table: [], deleted })).toBe(true);
    expect(steps(runtime)).toEqual(['listSpace', 'copyIn', 'listSpace', 'removeFiles']);
    expect(runtime.calls.filter((c) => c.startsWith('removeFiles'))).toEqual([`removeFiles ${VOLUME} b1.png`]);
    const entries = present(runtime.volumes.get(VOLUME), 'the lab volume').entries;
    expect([entries.has('b1.png'), entries.has('b2.png')]).toEqual([false, true]);
    expect(logger.entries).toEqual([
      { level: 'info', event: 'files.fill_deleted', fields: { channel: 'lab', names: ['b1.png'] } },
    ]);
  });

  it('into a new space: the same, before the space is made known; a removal that fails fails the fill', async () => {
    const t = await setup();
    expect(await t.spaces.ensure('lab', IMAGE, { archive, table: [], deleted })).toBe(VOLUME);
    expect(t.runtime.calls.filter((c) => c.startsWith('removeFiles'))).toEqual([`removeFiles ${VOLUME} b1.png`]);
    const u = await setup();
    u.runtime.onRemoveFiles = () => Promise.resolve({ kind: 'exited', code: 1, stderr: 'rm: read-only' });
    const error = await u.spaces.ensure('lab', IMAGE, { archive, table: [], deleted }).catch((e: unknown) => e);
    expect(error).toStrictEqual(
      new FileSpaceUnavailable('lab', 'fill', 'removing its deleted files exited 1: rm: read-only'),
    );
    expect(u.spaces.exists('lab')).toBe(false);
  });

  it('removes nothing and lists nothing more for a fill with none', async () => {
    const { spaces, runtime } = await ready();
    expect(await spaces.fillIfEmpty('lab', { archive, table: [] })).toBe(true);
    expect(steps(runtime)).toEqual(['listSpace', 'copyIn']);
  });
});
